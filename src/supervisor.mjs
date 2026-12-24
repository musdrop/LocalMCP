// TunnelSupervisor — keeps a tunnel alive across process exits and failed provisions.
//
// Responsibilities:
//   - initial tunnel creation (auto: Cloudflare Quick, falling back to localhost.run SSH)
//   - exponential-backoff retries while no tunnel can be obtained
//   - periodic liveness checks of the active tunnel process; unexpected exit triggers
//     an immediate automatic reconnect
//   - manual reconnect and a live status snapshot for the CLI / admin panel
//
// URL caveat: Cloudflare Quick Tunnel and localhost.run assign a random hostname
// per connection. A reconnect therefore normally yields a NEW URL. Stable URLs
// require a Cloudflare Named Tunnel (--tunnel named + token + public URL).

import { TunnelManager, SshTunnelManager, TailscaleTunnelManager } from './tunnel.mjs';

function summarizeError(error) {
  if (!error) return null;
  if (typeof error === 'string') return error.slice(0, 500);
  const code = error.code || 'ERROR';
  const message = error.message || '';
  return `${code}: ${message}`.slice(0, 500);
}

export class TunnelSupervisor {
  constructor(options = {}) {
    this.stateDir = options.stateDir;
    this.log = options.log || (() => {});
    this.targetPort = options.targetPort;
    this.mcpToken = options.mcpToken || '';
    this.tunnelMode = String(options.tunnelMode || 'auto').toLowerCase();
    this.tunnelToken = options.tunnelToken || '';
    this.publicUrl = options.publicUrl || '';
    this.autoDownload = options.autoDownload !== false;
    this.sshBin = options.sshBin;
    this.tailscaleBin = options.tailscaleBin;
    this.onUrlChanged = typeof options.onUrlChanged === 'function' ? options.onUrlChanged : null;

    this.baseRetryMs = options.baseRetryMs ?? 2000;
    this.maxRetryMs = options.maxRetryMs ?? 60000;
    this.monitorIntervalMs = options.monitorIntervalMs ?? 1000;

    this.createCloudflaredManager = options.createCloudflaredManager
      || (({ stateDir, log }) => new TunnelManager({ stateDir, log }));
    this.createSshManager = options.createSshManager
      || (({ stateDir, log }) => new SshTunnelManager({ stateDir, log }));
    this.createTailscaleManager = options.createTailscaleManager
      || (({ stateDir, log }) => new TailscaleTunnelManager({ stateDir, log }));

    if (!['auto', 'quick', 'cloudflared', 'named', 'ssh', 'tailscale'].includes(this.tunnelMode)) {
      throw new Error(`Unknown tunnel mode: ${this.tunnelMode}`);
    }

    this.manager = null;
    this.phase = 'idle'; // idle | connecting | connected | reconnecting | stopped
    this.started = false;
    this.stopped = false;

    this.consecutiveFailures = 0;
    this.reconnectCount = 0;
    this.connectedSince = null;
    this.lastConnectedAt = null;
    this.lastDisconnectAt = null;
    this.lastError = null;
    this.nextRetryAt = null;
    this.fallbackFrom = [];

    this.lastProvider = null;
    this.lastMode = null;
    this.lastPublicBaseUrl = null;
    this.previousPublicBaseUrl = null;
    this.urlChangedAt = null;
    this.lastLogTail = [];

    this.timer = null;
    this.monitorTimer = null;
    this.connectPromise = null;
    this._disconnectHandling = false;
  }

  // ----- status -----------------------------------------------------------

  getStatus() {
    const connected = this.phase === 'connected'
      && !!this.manager
      && (typeof this.manager.isRunning !== 'function' || this.manager.isRunning() === true);
    const base = connected ? this.lastPublicBaseUrl : null;
    const managerLogs = connected && this.manager && Array.isArray(this.manager.recentLogs)
      ? this.manager.recentLogs
      : this.lastLogTail;
    return {
      enabled: true,
      state: this.phase,
      ok: connected,
      provider: this.lastProvider,
      mode: this.lastMode,
      publicBaseUrl: base,
      publicMcpUrl: base ? `${base}/mcp` : null,
      protectedResourceUrl: base ? `${base}/.well-known/oauth-protected-resource` : null,
      previousPublicBaseUrl: this.previousPublicBaseUrl,
      urlChangedAt: this.urlChangedAt,
      connectedSince: connected ? this.connectedSince : null,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectAt: this.lastDisconnectAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      reconnectCount: this.reconnectCount,
      nextRetryAt: this.nextRetryAt,
      fallbackFrom: this.fallbackFrom,
      recentLogs: (managerLogs || []).slice(-20),
    };
  }

  _captureLogs(manager) {
    if (manager && Array.isArray(manager.recentLogs) && manager.recentLogs.length) {
      this.lastLogTail = manager.recentLogs.slice(-20);
    }
  }

  // ----- lifecycle --------------------------------------------------------

  async startInitial() {
    if (this.started) return this.getStatus();
    this.started = true;
    this.phase = 'connecting';
    this._startMonitor();
    await this._connect(false, 'initial');
    return this.getStatus();
  }

  _startMonitor() {
    if (this.monitorTimer) return;
    this.monitorTimer = setInterval(() => this._checkHealth(), this.monitorIntervalMs);
    if (typeof this.monitorTimer.unref === 'function') this.monitorTimer.unref();
  }

  _stopMonitor() {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
  }

  _checkHealth() {
    if (this.stopped || this.phase !== 'connected') return;
    const mgr = this.manager;
    if (!mgr || (typeof mgr.isRunning === 'function' && !mgr.isRunning())) {
      this._onDisconnected('隧道进程已退出');
    }
  }

  // ----- attempt implementations ------------------------------------------

  async _attemptCloudflared(cloudMode) {
    if (this.stopped) return { ok: false, aborted: true };
    let manager;
    try {
      manager = this.createCloudflaredManager({ stateDir: this.stateDir, log: this.log });
    } catch (e) {
      return { ok: false, error: { code: 'TUNNEL_MANAGER_ERROR', message: String((e && e.message) || e) } };
    }
    this.manager = manager;
    if (this.stopped) { try { await manager.stop(); } catch (_) { /* ignore */ } return { ok: false, aborted: true }; }

    let outcome;
    try {
      outcome = await manager.start({
        targetPort: this.targetPort,
        mcpToken: this.mcpToken,
        tunnelToken: this.tunnelToken,
        tunnelPublicUrl: this.publicUrl,
        mode: cloudMode,
        autoDownload: this.autoDownload,
      });
    } catch (e) {
      outcome = { ok: false, error: { code: 'TUNNEL_START_ERROR', message: String((e && e.message) || e) } };
    }

    if (this.stopped) {
      try { await manager.stop(); } catch (_) { /* ignore */ }
      if (this.manager === manager) this.manager = null;
      return { ok: false, aborted: true };
    }

    if (outcome && outcome.ok) {
      return { ok: true, manager, data: outcome.data, provider: 'cloudflared' };
    }

    this._captureLogs(manager);
    if (this.manager === manager) this.manager = null;
    return {
      ok: false,
      error: (outcome && outcome.error) || { code: 'TUNNEL_START_FAILED', message: 'Failed to start tunnel' },
      logTail: manager.recentLogs ? manager.recentLogs.slice(-5) : [],
    };
  }

  async _attemptSsh() {
    if (this.stopped) return { ok: false, aborted: true };
    let manager;
    try {
      manager = this.createSshManager({ stateDir: this.stateDir, log: this.log });
    } catch (e) {
      return { ok: false, error: { code: 'SSH_MANAGER_ERROR', message: String((e && e.message) || e) } };
    }
    this.manager = manager;
    if (this.stopped) { try { await manager.stop(); } catch (_) { /* ignore */ } return { ok: false, aborted: true }; }

    let outcome;
    try {
      outcome = await manager.start({ targetPort: this.targetPort, sshBin: this.sshBin });
    } catch (e) {
      outcome = { ok: false, error: { code: 'SSH_START_ERROR', message: String((e && e.message) || e) } };
    }

    if (this.stopped) {
      try { await manager.stop(); } catch (_) { /* ignore */ }
      if (this.manager === manager) this.manager = null;
      return { ok: false, aborted: true };
    }

    if (outcome && outcome.ok) {
      return { ok: true, manager, data: outcome.data, provider: 'localhost.run' };
    }

    this._captureLogs(manager);
    if (this.manager === manager) this.manager = null;
    return {
      ok: false,
      error: (outcome && outcome.error) || { code: 'SSH_TUNNEL_START_FAILED', message: 'Failed to start SSH tunnel' },
      logTail: manager.recentLogs ? manager.recentLogs.slice(-5) : [],
    };
  }

  async _attemptTailscale() {
    if (this.stopped) return { ok: false, aborted: true };
    let manager;
    try {
      manager = this.createTailscaleManager({ stateDir: this.stateDir, log: this.log });
    } catch (e) {
      return { ok: false, error: { code: 'TAILSCALE_MANAGER_ERROR', message: String((e && e.message) || e) } };
    }
    this.manager = manager;
    if (this.stopped) { try { await manager.stop(); } catch (_) { /* ignore */ } return { ok: false, aborted: true }; }

    let outcome;
    try {
      outcome = await manager.start({ targetPort: this.targetPort, tailscaleBin: this.tailscaleBin, publicUrl: this.publicUrl });
    } catch (e) {
      outcome = { ok: false, error: { code: 'TAILSCALE_START_ERROR', message: String((e && e.message) || e) } };
    }

    if (this.stopped) {
      try { await manager.stop(); } catch (_) { /* ignore */ }
      if (this.manager === manager) this.manager = null;
      return { ok: false, aborted: true };
    }

    if (outcome && outcome.ok) {
      return { ok: true, manager, data: outcome.data, provider: 'tailscale-funnel' };
    }

    this._captureLogs(manager);
    if (this.manager === manager) this.manager = null;
    return {
      ok: false,
      error: (outcome && outcome.error) || { code: 'TAILSCALE_FUNNEL_FAILED', message: 'Failed to start Tailscale Funnel' },
      logTail: manager.recentLogs ? manager.recentLogs.slice(-5) : [],
    };
  }

  async _runAttemptChain() {
    const attempts = [];
    const record = (provider, result) => {
      const summary = summarizeError(result && result.error);
      if (summary) attempts.push({ provider, error: summary });
      return result;
    };

    if (this.tunnelMode === 'tailscale') {
      const r = await this._attemptTailscale();
      return r.ok ? { result: r, attempts } : { result: record('tailscale-funnel', r), attempts };
    }
    if (this.tunnelMode === 'ssh') {
      const r = await this._attemptSsh();
      return r.ok ? { result: r, attempts } : { result: record('localhost.run', r), attempts };
    }
    if (this.tunnelMode === 'named') {
      const r = await this._attemptCloudflared('named');
      return r.ok ? { result: r, attempts } : { result: record('cloudflared', r), attempts };
    }
    if (this.tunnelMode === 'quick' || this.tunnelMode === 'cloudflared') {
      const r = await this._attemptCloudflared('quick');
      return r.ok ? { result: r, attempts } : { result: record('cloudflared', r), attempts };
    }

    // auto
    if (this.tunnelToken) {
      const r = await this._attemptCloudflared('named');
      return r.ok ? { result: r, attempts } : { result: record('cloudflared', r), attempts };
    }
    let r = await this._attemptCloudflared('quick');
    if (r.ok) return { result: r, attempts };
    if (r.aborted || this.stopped) return { result: r, attempts };
    record('cloudflared', r);
    this.log(`[tunnel] Cloudflare Quick Tunnel 不可用，回退 localhost.run：${summarizeError(r.error)}`);
    r = await this._attemptSsh();
    if (r.ok) return { result: r, attempts };
    return { result: record('localhost.run', r), attempts };
  }

  // ----- connect / retry --------------------------------------------------

  _connect(isReconnect, reason) {
    if (this.stopped) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    const promise = (async () => {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      this.nextRetryAt = null;
      this._disconnectHandling = false;
      this.phase = isReconnect ? 'reconnecting' : 'connecting';
      if (isReconnect) this.connectedSince = null;

      let outcome;
      try {
        outcome = await this._runAttemptChain();
      } catch (e) {
        outcome = { result: { ok: false, error: { code: 'RECONNECT_ERROR', message: String((e && e.message) || e) } }, attempts: [] };
      }

      if (this.stopped) {
        // A late-arriving manager must never leak past stop().
        if (this.manager) {
          try { await this.manager.stop(); } catch (_) { /* ignore */ }
          this.manager = null;
        }
        return;
      }

      const result = outcome.result || { ok: false, error: { code: 'TUNNEL_START_FAILED', message: 'No tunnel result' } };
      const attempts = outcome.attempts || [];

      if (result.ok) {
        const data = result.data || {};
        const oldBase = this.lastPublicBaseUrl;
        this.lastProvider = result.provider;
        this.lastMode = data.mode || (result.provider === 'localhost.run' ? 'ssh' : null);
        this.lastPublicBaseUrl = data.publicBaseUrl || null;
        this.connectedSince = Date.now();
        this.lastConnectedAt = this.connectedSince;
        this.lastError = null;
        this.nextRetryAt = null;
        this.consecutiveFailures = 0;
        this.fallbackFrom = attempts;
        this.phase = 'connected';
        if (isReconnect) this.reconnectCount += 1;
        this.log(`[tunnel] 已连接 [${this.lastProvider}]：${this.lastPublicBaseUrl}${isReconnect ? `（重连 #${this.reconnectCount}${reason ? '：' + reason : ''}）` : ''}`);
        if (isReconnect && oldBase && this.lastPublicBaseUrl && oldBase !== this.lastPublicBaseUrl) {
          this.previousPublicBaseUrl = oldBase;
          this.urlChangedAt = Date.now();
          this.log('[tunnel] 随机隧道重连后域名已变化：请在网页 AI 的 Connector 设置中更新新的 MCP URL（管理面板可复制）。');
          if (this.onUrlChanged) {
            try { this.onUrlChanged({ previousBaseUrl: oldBase, publicBaseUrl: this.lastPublicBaseUrl, publicMcpUrl: `${this.lastPublicBaseUrl}/mcp`, changedAt: this.urlChangedAt }); } catch (_) { /* ignore */ }
          }
        }
        return;
      }

      if (result.aborted) return;

      this.lastError = summarizeError(result.error) || '隧道创建失败';
      this.consecutiveFailures += 1;
      this.fallbackFrom = attempts;
      this.phase = 'reconnecting';
      this._scheduleRetry();
    })();

    this.connectPromise = promise;
    promise.then(
      () => { if (this.connectPromise === promise) this.connectPromise = null; },
      () => { if (this.connectPromise === promise) this.connectPromise = null; }
    );
    return promise;
  }

  _scheduleRetry() {
    if (this.stopped || this.timer) return;
    const failures = Math.max(1, this.consecutiveFailures);
    const delay = Math.min(this.maxRetryMs, this.baseRetryMs * Math.pow(2, Math.min(failures - 1, 10)));
    this.nextRetryAt = Date.now() + delay;
    this.log(`[tunnel] ${delay}ms 后自动重试（连续失败 ${this.consecutiveFailures} 次）`);
    this.timer = setTimeout(() => {
      this.timer = null;
      this._connect(true, '自动重试').catch(() => {});
    }, delay);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  _onDisconnected(reason, manual = false) {
    if (this.stopped || this.phase !== 'connected' || this._disconnectHandling) return;
    this._disconnectHandling = true;
    const old = this.manager;
    this.manager = null;
    this.phase = 'reconnecting';
    this._captureLogs(old);
    this.connectedSince = null;
    this.lastDisconnectAt = Date.now();
    this.lastError = manual ? null : (reason || '隧道连接已断开');
    this.nextRetryAt = null;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.log(manual
      ? '[tunnel] 收到手动重连请求，正在重启隧道...'
      : `[tunnel] ${this.lastError}，准备自动重连...`);

    (async () => {
      try { if (old) await old.stop(); } catch (_) { /* ignore */ }
      this._disconnectHandling = false;
      if (this.stopped) { this.phase = 'stopped'; return; }
      try { await this._connect(true, manual ? '手动重连' : '断线自动重连'); } catch (_) { /* ignore */ }
    })();
  }

  /**
   * Requests an immediate reconnect (used by the admin panel).
   * Returns true when the request was accepted.
   */
  requestReconnect(reason = '手动重连') {
    if (this.stopped || !this.started) return false;
    if (this.phase === 'connected') {
      this._onDisconnected(reason, true);
      return true;
    }
    if (this._disconnectHandling || this.connectPromise || this.phase === 'connecting') return true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.nextRetryAt = null;
    this.lastDisconnectAt = Date.now();
    this.lastError = null;
    this._connect(true, reason).catch(() => {});
    return true;
  }

  async stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.nextRetryAt = null;
    this._stopMonitor();
    const mgr = this.manager;
    this.manager = null;
    if (mgr) {
      try { await mgr.stop(); } catch (_) { /* ignore */ }
    }
    if (this.connectPromise) {
      try { await this.connectPromise; } catch (_) { /* ignore */ }
    }
    if (this.manager) {
      try { await this.manager.stop(); } catch (_) { /* ignore */ }
      this.manager = null;
    }
    this.phase = 'stopped';
    this.connectedSince = null;
    this.nextRetryAt = null;
  }
}
