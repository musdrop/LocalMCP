// LocalMCP Host — decoupled Control Plane (local-only Web Admin Panel) and
// Data Plane (start/stop/restartable MCP + OAuth server + optional tunnel).
//
// Security invariant:
//   - Control Plane ONLY binds to loopback (default 127.0.0.1:18765) and NEVER
//     handles MCP traffic.
//   - Data Plane ONLY serves /health, /.well-known/*, /oauth/*, /mcp and
//     /s/<token>/mcp, and NEVER mounts the admin panel or /api/*.
//   - Therefore forwarding the Data Plane port via external frpc/nginx/tunnel
//     physically cannot expose the management backend.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMonitor, createHttpServer } from './reliability.mjs';
import { panelEventStats } from './panel-events.mjs';
import crypto from 'node:crypto';

import {
  createWorkspaceServer,
  defaultStateDir,
  loadOrCreateOwnerToken,
  rotateOwnerToken as rotateOwnerTokenFile,
  SERVER_INFO,
  VERSION,
} from './server.mjs';
import { createOAuthManager } from './oauth.mjs';
import { createWorkspaceTools, getBlockedCommandRules, MODES, readSpilledCommandOutput } from './tools.mjs';
import { createExternalMcpKernel, probeExternalKernel } from './kernel.mjs';
import { TunnelSupervisor } from './supervisor.mjs';
import { findCommand, findInstalledCloudflared, detectTailscaleStatus } from './tunnel.mjs';
import { listSnapshots, restoreSnapshot } from './snapshots.mjs';
import {
  loadConfig,
  saveConfig,
  mergeConfigPatch,
  normalizeConfig,
  normalizePublicOrigin,
  classifyConfigChanges,
  sanitizeConfigForExport,
  buildFrpcToml,
  loadOrCreateAdminToken,
  rotateAdminToken as rotateAdminTokenFile,
  ALL_TOOL_NAMES,
} from './config.mjs';
import { writeRuntimeState, removeRuntimeState, runtimeStatePath } from './runtime.mjs';
import { createAdminPanel } from './admin.mjs';

export { VERSION, defaultStateDir };

const MAX_LOG_ENTRIES = 300;

function formatListenError(err, host, port, label) {
  if (err && err.code === 'EADDRINUSE') {
    return Object.assign(new Error(`${label}监听失败：端口 ${host}:${port} 已被占用，请在配置中更换端口或关闭占用进程。`), { code: 'EADDRINUSE' });
  }
  if (err && err.code === 'EACCES') {
    return Object.assign(new Error(`${label}监听失败：无权限绑定 ${host}:${port}。`), { code: 'EACCES' });
  }
  return err;
}

function resolveWorkspaceDirCheck(dir) {
  const p = path.resolve(String(dir || process.cwd()));
  let st;
  try { st = fs.statSync(p); } catch (_) {
    throw Object.assign(new Error(`工作区目录不存在: ${p}`), { code: 'WORKSPACE_NOT_FOUND' });
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`工作区路径不是目录: ${p}`), { code: 'WORKSPACE_NOT_A_DIRECTORY' });
  }
  try { return fs.realpathSync(p); } catch (_) { return p; }
}

function checkSensitiveWorkspaceRoot(dirPath, stateDir) {
  const resolved = path.resolve(dirPath || '');
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    return { sensitive: true, reason: '文件系统根目录范围过大，强烈建议选择具体项目子目录' };
  }
  const home = path.resolve(os.homedir());
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (norm(resolved) === norm(home)) {
    return { sensitive: true, reason: '用户主目录包含大量个人与凭据文件，建议选择具体项目目录' };
  }
  if (stateDir && norm(resolved) === norm(path.resolve(stateDir))) {
    return { sensitive: true, reason: '此目录为 LocalMCP 状态目录（包含令牌与配置），请勿作为工作区' };
  }
  const broad = process.platform === 'win32'
    ? ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\users']
    : ['/etc', '/usr', '/var', '/bin', '/sbin', '/system', '/library'];
  if (broad.includes(norm(resolved))) {
    return { sensitive: true, reason: '系统敏感目录，不建议暴露给网页 AI' };
  }
  return { sensitive: false, reason: null };
}

/**
 * Starts the LocalMCP Host:
 *   1. Loads (or initializes) <stateDir>/config.json and persistent tokens.
 *   2. Starts the local-only Control Plane (Web Admin Panel + Admin API).
 *   3. Optionally starts the MCP Data Plane immediately if autoStartMcp=true.
 */
export async function startLocalMcpHost(options = {}) {
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  fs.mkdirSync(stateDir, { recursive: true });
  const configPath = options.configPath ? path.resolve(options.configPath) : undefined;
  const externalLog = options.log || (() => {});
  const monitor = createMonitor(stateDir);
  const runtimeMetrics = () => ({ ...monitor.snapshot(), events: panelEventStats(), watchdog: !!options.onWatchState });

  const logs = [];
  function pushLog(source, level, ...args) {
    const message = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    const entry = { ts: Date.now(), source, level, message };
    if (level === 'error') monitor.record('host_error');
    logs.push(entry);
    if (logs.length > MAX_LOG_ENTRIES) logs.splice(0, logs.length - MAX_LOG_ENTRIES);
    externalLog(`[${source}] ${message}`);
  }

  const loaded = loadConfig(stateDir, {
    workspaceDir: options.workspaceDir || process.cwd(),
    configPath,
  });

  // Persist initial config.json on first boot so the user immediately has a
  // concrete local config file to inspect/edit, unless explicitly disabled.
  let config = loaded.config;
  let configFile = loaded.path;
  if (!loaded.exists && options.createConfigIfMissing !== false) {
    try {
      const saved = saveConfig(stateDir, config, { configPath });
      config = saved.config;
      configFile = saved.path;
    } catch (e) {
      pushLog('config', 'warn', `初始化配置文件失败: ${e.message}`);
    }
  }

  // Optional one-shot CLI overrides (do not overwrite disk unless saveOverrides=true).
  if (options.configOverrides && typeof options.configOverrides === 'object') {
    config = mergeConfigPatch(config, options.configOverrides, {
      workspaceDir: config.workspace.root,
    });
    if (options.saveOverrides === true) {
      const saved = saveConfig(stateDir, config, { configPath });
      config = saved.config;
      configFile = saved.path;
    }
  }

  let ownerToken = loadOrCreateOwnerToken(stateDir);
  let adminToken = options.adminToken
    || loadOrCreateAdminToken(stateDir, { persist: config.panel.persistAdminToken });

  // Standalone OAuth store helper used when MCP server is stopped so clients
  // can still be listed and revoked from the admin panel at any time.
  const offlineOAuth = createOAuthManager({
    stateDir,
    host: config.mcp.host,
    getPort: () => config.mcp.port || 8766,
    expectedToken: ownerToken,
    authEnabled: config.mcp.authEnabled,
    publicBaseUrl: config.publishing.publicBaseUrl,
    forcePublicOrigin: config.publishing.forcePublicOrigin,
    accessTokenTtlSec: config.oauth.accessTokenTtlSec,
    refreshTokenTtlSec: config.oauth.refreshTokenTtlSec,
    authCodeTtlSec: config.oauth.authCodeTtlSec,
  });

  // ----- Data Plane (MCP + OAuth + optional managed tunnel) state ----------
  let mcpState = 'stopped'; // stopped | starting | running | stopping | error
  let mcpServer = null;
  let mcpInfo = null;
  let mcpTools = null;
  const slotRuntimes = new Map(); // slotId -> { sig, slotConfig, tools }
  let supervisor = null;
  let mcpStartedAt = null;
  let mcpLastError = null;
  let appliedMcpConfig = null;
  let mcpOpPromise = null;

  // ----- Real-time SSE bus, temporary elevation TTL, approval queue --------
  const sseListeners = new Set();
  function broadcastEvent(type, payload) {
    for (const listener of sseListeners) {
      try { listener(type, payload); } catch (_) { /* ignore */ }
    }
  }

  let elevationTimer = null;
  let elevationExpiresAt = null;
  let elevationRevertMode = null;
  let lastTunnelUrlChange = null;
  // Status reads use only the last result. Probe on explicit diagnostics or
  // provider selection, coalescing checks for the same configured executable.
  let tailscaleCheck;
  const tailscaleBin = () => config.publishing.tailscale?.binPath || '';
  function checkTailscale(force = false) {
    const bin = tailscaleBin();
    if (tailscaleCheck?.bin === bin && (!tailscaleCheck.result || (!force && Date.now() - tailscaleCheck.at < 15000))) {
      return tailscaleCheck.pending;
    }
    const check = { bin };
    tailscaleCheck = check;
    check.pending = detectTailscaleStatus(bin).then(result => {
      check.at = Date.now();
      check.result = result;
      return result;
    }).catch(err => {
      if (tailscaleCheck === check) tailscaleCheck = null;
      throw err;
    });
    return check.pending;
  }

  function clearElevationTimer() {
    if (elevationTimer) {
      clearTimeout(elevationTimer);
      elevationTimer = null;
    }
    elevationExpiresAt = null;
    elevationRevertMode = null;
  }

  function scheduleElevationRevert(ttlMinutes, { revertMode = null } = {}) {
    const mins = Number(ttlMinutes);
    if (!Number.isFinite(mins) || mins <= 0) {
      clearElevationTimer();
      return;
    }
    const clamped = Math.min(24 * 60, Math.max(1, Math.trunc(mins)));
    if (elevationTimer) clearTimeout(elevationTimer);
    if (revertMode && !elevationRevertMode) elevationRevertMode = revertMode;
    elevationExpiresAt = Date.now() + clamped * 60 * 1000;
    elevationTimer = setTimeout(() => {
      const targetMode = elevationRevertMode || 'readonly';
      clearElevationTimer();
      const patch = {
        workspace: {
          sandbox: true,
          sensitiveFilter: true,
          ...(MODES.includes(targetMode) ? { mode: targetMode } : {}),
        },
      };
      updateConfig(patch, { persist: false });
      pushLog('security', 'warn', `临时放权已到期，已自动恢复安全保护并回退模式至 ${config.workspace.mode}`);
      broadcastEvent('status', buildFullStatus());
    }, clamped * 60 * 1000);
    if (typeof elevationTimer.unref === 'function') elevationTimer.unref();
  }

  const pendingApprovals = new Map();

  function listPendingApprovals() {
    const now = Date.now();
    return Array.from(pendingApprovals.values())
      .filter((p) => p.expiresAt > now)
      .map((p) => ({
        id: p.id,
        auditId: p.auditId,
        tool: p.tool,
        argsSummary: p.argsSummary,
        argsPreview: p.argsPreview || null,
        workspace: p.workspace,
        diffPreview: p.diffPreview || null,
        command: p.command || null,
        cwd: p.cwd || null,
        clientId: p.clientId || null,
        clientName: p.clientName || null,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
      }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  function requestToolApproval(reqInfo) {
    const isExt = mcpTools && mcpTools.kernelType && mcpTools.kernelType !== 'builtin';
    const timeoutSec = isExt
      ? ((config.kernel && config.kernel.gateway && config.kernel.gateway.approvalTimeoutSec) || 60)
      : ((config.workspace && config.workspace.approvalTimeoutSec) || 60);
    const id = crypto.randomBytes(8).toString('hex');
    const createdAt = Date.now();
    const expiresAt = createdAt + timeoutSec * 1000;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const rec = pendingApprovals.get(id);
        if (!rec) return;
        pendingApprovals.delete(id);
        pushLog('security', 'warn', `人工审批超时（${timeoutSec}s），已自动拒绝 ${reqInfo.tool}`);
        broadcastEvent('approvals', listPendingApprovals());
        resolve({ approved: false, reason: `Approval timed out after ${timeoutSec}s with no owner response` });
      }, timeoutSec * 1000);
      if (typeof timer.unref === 'function') timer.unref();

      pendingApprovals.set(id, {
        id,
        ...reqInfo,
        createdAt,
        expiresAt,
        timer,
        resolve,
      });
      pushLog('security', 'info', `等待本地面板人工审批：${reqInfo.tool} (${reqInfo.argsSummary})`);
      broadcastEvent('approvals', listPendingApprovals());
    });
  }

  function resolveToolApproval(id, { decision, reason = '' } = {}) {
    const key = typeof id === 'string' ? id.trim() : '';
    const rec = pendingApprovals.get(key);
    if (!rec) return { ok: false, code: 'APPROVAL_NOT_FOUND', message: '该审批请求不存在或已超时处理' };
    clearTimeout(rec.timer);
    pendingApprovals.delete(key);
    const approved = String(decision || '').trim().toLowerCase() === 'approve';
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
    pushLog('security', approved ? 'info' : 'warn', `本地面板${approved ? '已批准' : '已拒绝'} ${rec.tool}${cleanReason ? `（备注：${cleanReason}）` : ''}`);
    broadcastEvent('approvals', listPendingApprovals());
    rec.resolve({ approved, reason: cleanReason });
    return { ok: true, id: key, approved, tool: rec.tool };
  }

  function denyAllPendingApprovals(reason = 'Paused / Kill Switch activated by owner') {
    let count = 0;
    for (const [id, rec] of pendingApprovals.entries()) {
      clearTimeout(rec.timer);
      pendingApprovals.delete(id);
      rec.resolve({ approved: false, reason });
      count++;
    }
    if (count > 0) broadcastEvent('approvals', []);
    return count;
  }

  // ----- Control Plane (Panel HTTP server) state ---------------------------
  let panelServer = null;
  let panelPort = 0;
  let panelBaseUrl = '';
  let appliedPanelConfig = null;
  const hostStartedAt = Date.now();
  const runtimeFile = runtimeStatePath(stateDir);

  // A restart must not silently change the workspace, privileges, routing or
  // expose a service which the operator paused or which had pending changes.
  const configId = () => crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
  function notifyWatchdog() {
    if (!options.onWatchState) return;
    const running = mcpState === 'running' && !mcpServer?.paused && !computePendingChanges().pendingMcpRestart.length;
    options.onWatchState({ running, configId: running ? configId() : null });
  }

  function syncRuntimeFile() {
    if (!panelPort) return;
    notifyWatchdog();
    try {
      const tunnel = buildEffectiveTunnelStatus();
      writeRuntimeState(stateDir, {
        pid: process.pid,
        watchdogPid: options.onWatchState ? process.ppid : null,
        port: panelPort,
        adminPort: panelPort,
        adminBaseUrl: panelBaseUrl,
        baseUrl: panelBaseUrl,
        adminToken,
        mcpRunning: mcpState === 'running',
        mcpState,
        mcpPort: mcpInfo ? mcpInfo.port : null,
        mcpBaseUrl: mcpInfo ? mcpInfo.baseUrl : null,
        publicBaseUrl: tunnel.publicBaseUrl || null,
        publicMcpUrl: tunnel.publicMcpUrl || null,
        kernelType: (mcpTools && mcpTools.kernelType) || (config.kernel && config.kernel.type) || 'builtin',
        slotCount: slotRuntimes.size,
        configPath: configFile,
        startedAt: hostStartedAt,
        version: VERSION,
      });
    } catch (e) {
      pushLog('runtime', 'warn', `写入 runtime.json 失败: ${e.message}`);
    }
  }

  function getActiveOAuth() {
    return (mcpServer && mcpServer.oauth) ? mcpServer.oauth : offlineOAuth;
  }

  function buildEffectiveTunnelStatus() {
    const activeCfg = appliedMcpConfig || config;
    const provider = activeCfg.publishing.provider;
    const publicBase = normalizePublicOrigin(activeCfg.publishing.publicBaseUrl);

    if (provider === 'external') {
      const running = mcpState === 'running';
      return {
        enabled: true,
        managed: false,
        state: running ? (publicBase ? 'external' : 'unconfigured') : 'stopped',
        ok: Boolean(running && publicBase),
        skipped: false,
        provider: 'external',
        mode: 'external',
        publicBaseUrl: publicBase || null,
        publicMcpUrl: publicBase ? `${publicBase}/mcp` : null,
        protectedResourceUrl: publicBase ? `${publicBase}/.well-known/oauth-protected-resource` : null,
        forcePublicOrigin: activeCfg.publishing.forcePublicOrigin === true,
        connectedSince: running ? mcpStartedAt : null,
        lastError: running && !publicBase ? '尚未配置公网访问地址（例如 https://mcp.example.com）' : null,
        recentLogs: [],
      };
    }

    if (provider === 'none') {
      return {
        enabled: false,
        managed: false,
        state: 'disabled',
        ok: false,
        skipped: true,
        provider: null,
        mode: 'none',
        publicBaseUrl: null,
        publicMcpUrl: null,
        protectedResourceUrl: null,
        recentLogs: [],
      };
    }

    if (supervisor) {
      return {
        managed: true,
        ...supervisor.getStatus(),
      };
    }

    return {
      enabled: true,
      managed: true,
      state: mcpState === 'running' ? 'idle' : 'stopped',
      ok: false,
      skipped: false,
      provider,
      mode: provider,
      publicBaseUrl: publicBase || null,
      publicMcpUrl: publicBase ? `${publicBase}/mcp` : null,
      protectedResourceUrl: publicBase ? `${publicBase}/.well-known/oauth-protected-resource` : null,
      recentLogs: [],
    };
  }

  function computePendingChanges() {
    const pendingMcpRestart = (mcpState === 'running' && appliedMcpConfig)
      ? classifyConfigChanges(appliedMcpConfig, config).mcpRestart
      : [];
    const pendingPanelRestart = appliedPanelConfig
      ? classifyConfigChanges(appliedPanelConfig, config).panelRestart
      : [];
    return { pendingMcpRestart, pendingPanelRestart };
  }

  function previewToolCatalog() {
    if (mcpTools) return mcpTools.listAllToolCatalog();
    if (config.kernel && config.kernel.type !== 'builtin') {
      return [];
    }
    // Compute offline catalog matching current workspace config
    const temp = createWorkspaceTools({
      workspaceDir: (() => {
        try { return resolveWorkspaceDirCheck(config.workspace.root); } catch (_) { return process.cwd(); }
      })(),
      mode: config.workspace.mode,
      stateDir,
      allowSensitive: !config.workspace.sensitiveFilter,
      sandbox: config.workspace.sandbox,
      disabledTools: config.workspace.disabledTools,
      skipDirs: config.workspace.skipDirs,
      extraSensitivePatterns: config.workspace.extraSensitivePatterns,
      commandTimeoutMs: config.workspace.commandTimeoutMs,
      auditEnabled: config.logging.auditEnabled,
      maxAuditLines: config.logging.maxAuditLines,
    });
    return temp.listAllToolCatalog();
  }

  function slotConnectionSig(slotCfg) {
    const k = slotCfg.kernel || {};
    return JSON.stringify({
      type: k.type,
      workspaceRoot: k.workspaceRoot,
      http: k.http,
      stdio: k.stdio,
      serverName: k.gateway && k.gateway.serverName,
    });
  }

  function listAllActiveCalls() {
    const list = [];
    if (mcpTools && typeof mcpTools.listActiveCalls === 'function') {
      list.push(...mcpTools.listActiveCalls());
    }
    for (const [slotId, rt] of slotRuntimes.entries()) {
      if (rt && rt.tools && typeof rt.tools.listActiveCalls === 'function') {
        for (const c of rt.tools.listActiveCalls()) {
          list.push({ ...c, slotId, slotLabel: rt.slotConfig.label });
        }
      }
    }
    return list;
  }

  function buildKernelForSlot(slotCfg) {
    const k = slotCfg.kernel || {};
    const slotId = slotCfg.id;
    if (k.type === 'builtin') {
      const wsRoot = resolveWorkspaceDirCheck(k.workspaceRoot || config.workspace.root);
      return createWorkspaceTools({
        workspaceDir: wsRoot,
        mode: k.mode || 'readonly',
        stateDir,
        slotId,
        log: (...a) => pushLog(`slot:${slotId}`, 'info', ...a),
        allowSensitive: !config.workspace.sensitiveFilter,
        sandbox: config.workspace.sandbox,
        disabledTools: (k.gateway && k.gateway.disabledTools) || [],
        skipDirs: config.workspace.skipDirs,
        extraSensitivePatterns: config.workspace.extraSensitivePatterns,
        commandTimeoutMs: config.workspace.commandTimeoutMs,
        auditEnabled: config.logging.auditEnabled,
        maxAuditLines: config.logging.maxAuditLines,
        snapshotsEnabled: config.workspace.snapshotsEnabled !== false,
        maxSnapshots: config.workspace.maxSnapshots || 100,
        requireApproval: config.workspace.requireApproval || 'off',
        requestApproval: requestToolApproval,
        onEvent: (evt) => {
          if (!evt) return;
          if (evt.type === 'call_start' || evt.type === 'call_end') {
            broadcastEvent('activity', listAllActiveCalls());
            if (evt.type === 'call_end' && evt.entry) {
              broadcastEvent('audit', evt.entry);
            }
          } else if (evt.type === 'workspace_changed' || evt.type === 'mode_changed') {
            broadcastEvent('status', buildFullStatus());
          }
        },
      });
    }
    return createExternalMcpKernel({
      kernel: k,
      stateDir,
      slotId,
      log: (...a) => pushLog(`slot:${slotId}`, 'info', ...a),
      auditEnabled: config.logging.auditEnabled,
      maxAuditLines: config.logging.maxAuditLines,
      requestApproval: requestToolApproval,
      onEvent: (evt) => {
        if (!evt) return;
        if (evt.type === 'call_start' || evt.type === 'call_end') {
          broadcastEvent('activity', listAllActiveCalls());
          if (evt.type === 'call_end' && evt.entry) {
            broadcastEvent('audit', evt.entry);
          }
        } else if (evt.type === 'tools_changed' || evt.type === 'upstream_error') {
          broadcastEvent('status', buildFullStatus());
        }
      },
    });
  }

  async function closeAllSlotRuntimes() {
    const entries = Array.from(slotRuntimes.entries());
    slotRuntimes.clear();
    for (const [, rt] of entries) {
      if (!rt || !rt.tools) continue;
      try { rt.tools.abortAllCalls(); } catch (_) { /* ignore */ }
      if (typeof rt.tools.close === 'function') {
        try { await rt.tools.close(); } catch (_) { /* ignore */ }
      }
    }
  }

  async function syncSlotRuntimes({ connectExternal = true } = {}) {
    if (!mcpServer) return;
    const configured = Array.isArray(config.slots) ? config.slots : [];
    const activeMap = new Map();
    for (const s of configured) {
      if (s && s.enabled !== false) activeMap.set(s.id, s);
    }

    for (const [id, rt] of Array.from(slotRuntimes.entries())) {
      if (!activeMap.has(id)) {
        slotRuntimes.delete(id);
        try { rt.tools.abortAllCalls(); } catch (_) { /* ignore */ }
        if (typeof rt.tools.close === 'function') {
          try { await rt.tools.close(); } catch (_) { /* ignore */ }
        }
      }
    }

    for (const [id, slotCfg] of activeMap.entries()) {
      const sig = slotConnectionSig(slotCfg);
      const existing = slotRuntimes.get(id);
      if (existing && existing.sig === sig) {
        existing.slotConfig = slotCfg;
        const t = existing.tools;
        if (t.kernelType === 'builtin') {
          if (slotCfg.kernel.mode && t.mode !== slotCfg.kernel.mode) t.setMode(slotCfg.kernel.mode);
          t.setDisabledTools((slotCfg.kernel.gateway && slotCfg.kernel.gateway.disabledTools) || []);
          t.setAuditConfig({ enabled: config.logging.auditEnabled, maxLines: config.logging.maxAuditLines });
        } else if (typeof t.setGatewayConfig === 'function') {
          t.setGatewayConfig({
            readOnlyOnly: Boolean(slotCfg.kernel.gateway && slotCfg.kernel.gateway.readOnlyOnly),
            disabledTools: (slotCfg.kernel.gateway && slotCfg.kernel.gateway.disabledTools) || [],
            approvalMode: (slotCfg.kernel.gateway && slotCfg.kernel.gateway.approvalMode) || 'upstream',
            annotationMode: (slotCfg.kernel.gateway && slotCfg.kernel.gateway.annotationMode) || 'upstream',
            readOnlyHintTools: (slotCfg.kernel.gateway && slotCfg.kernel.gateway.readOnlyHintTools) || [],
            handler: requestToolApproval,
          });
          t.setAuditConfig({ enabled: config.logging.auditEnabled, maxLines: config.logging.maxAuditLines });
        }
        continue;
      }

      if (existing) {
        slotRuntimes.delete(id);
        try { existing.tools.abortAllCalls(); } catch (_) { /* ignore */ }
        if (typeof existing.tools.close === 'function') {
          try { await existing.tools.close(); } catch (_) { /* ignore */ }
        }
      }

      try {
        const kTools = buildKernelForSlot(slotCfg);
        slotRuntimes.set(id, { sig, slotConfig: slotCfg, tools: kTools });
        if (connectExternal && typeof kTools.connect === 'function') {
          try {
            await kTools.connect();
            const sum = kTools.getUpstreamSummary();
            pushLog(`slot:${id}`, 'info', `槽位 "${slotCfg.label}" (/r/${id}/mcp) 已连接上游（${sum.toolCount} 个工具）`);
          } catch (err) {
            pushLog(`slot:${id}`, 'warn', `槽位 "${slotCfg.label}" 暂未连上上游（稍后按需重连）：${err.message}`);
          }
        }
      } catch (err) {
        pushLog(`slot:${id}`, 'error', `槽位 "${slotCfg.label}" 初始化失败: ${err.message}`);
      }
    }
  }

  async function detectLocalDshBridge() {
    const dshHome = process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh');
    const bridgeFile = path.join(dshHome, 'localmcp-session-bridge.json');
    let token = '';
    let port = 19876;
    let fileFound = false;
    try {
      if (fs.existsSync(bridgeFile)) {
        const parsed = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.token === 'string' && parsed.token.trim()) {
            token = parsed.token.trim();
            fileFound = true;
          }
          if (Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535) {
            port = parsed.port;
          }
        }
      }
    } catch (_) { /* ignore */ }

    const baseUrl = `http://127.0.0.1:${port}`;
    let healthy = false;
    let health = null;
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        health = await res.json().catch(() => null);
        healthy = Boolean(health && health.ok);
      }
    } catch (_) { /* offline */ }

    return {
      found: fileFound || healthy,
      healthy,
      port,
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      token,
      health,
    };
  }

  function buildSlotsStatus(tunnel, mcp) {
    const list = Array.isArray(config.slots) ? config.slots : [];
    const pubBase = tunnel && tunnel.publicBaseUrl ? tunnel.publicBaseUrl.replace(/\/+$/, '') : '';
    const localBase = mcp && mcp.baseUrl ? mcp.baseUrl.replace(/\/+$/, '') : '';
    return list.map((slot) => {
      const rt = slotRuntimes.get(slot.id);
      const k = slot.kernel || {};
      const toolsObj = rt ? rt.tools : null;
      const catalog = toolsObj && typeof toolsObj.listAllToolCatalog === 'function' ? toolsObj.listAllToolCatalog() : [];
      const activeNames = catalog.filter((t) => t.active).map((t) => t.name);
      const upstream = toolsObj && typeof toolsObj.getUpstreamSummary === 'function' ? toolsObj.getUpstreamSummary() : null;
      const endpoint = k.type === 'builtin'
        ? (k.workspaceRoot || config.workspace.root)
        : (k.type === 'http'
            ? ((k.http && k.http.url) || '')
            : [k.stdio && k.stdio.command, ...((k.stdio && k.stdio.args) || [])].filter(Boolean).join(' '));
      return {
        id: slot.id,
        label: slot.label,
        enabled: slot.enabled !== false,
        kernelType: k.type || 'http',
        mode: k.type === 'builtin' ? (toolsObj ? toolsObj.mode : (k.mode || 'readonly')) : (k.gateway && k.gateway.readOnlyOnly ? 'readonly' : 'external'),
        workspaceRoot: k.type === 'builtin' ? (k.workspaceRoot || config.workspace.root) : '',
        endpoint,
        connected: !slot.enabled ? false : (mcpState === 'running' ? (k.type === 'builtin' ? Boolean(toolsObj) : Boolean(upstream && upstream.connected)) : false),
        serverInfo: upstream ? upstream.serverInfo : (k.type === 'builtin' ? SERVER_INFO : null),
        toolCount: upstream ? upstream.toolCount : catalog.length,
        activeToolCount: upstream ? upstream.activeToolCount : activeNames.length,
        readOnlyOnly: Boolean(k.gateway && k.gateway.readOnlyOnly),
        approvalMode: (k.gateway && k.gateway.approvalMode) || 'upstream',
        annotationMode: (k.gateway && k.gateway.annotationMode) || 'upstream',
        readOnlyHintTools: (k.gateway && k.gateway.readOnlyHintTools) || [],
        lastError: upstream ? upstream.lastError : null,
        routePath: `/r/${slot.id}/mcp`,
        localMcpUrl: localBase ? `${localBase}/r/${slot.id}/mcp` : null,
        publicMcpUrl: pubBase ? `${pubBase}/r/${slot.id}/mcp` : null,
        tools: activeNames,
        toolCatalog: catalog,
        recentStderr: (upstream && Array.isArray(upstream.recentStderr)) ? upstream.recentStderr : [],
        restartCount: (upstream && Number.isFinite(upstream.restartCount)) ? upstream.restartCount : 0,
      };
    });
  }

  function applyHotConfigToRunningMcp() {
    if (mcpTools) {
      if (!mcpTools.kernelType || mcpTools.kernelType === 'builtin') {
        if (mcpTools.mode !== config.workspace.mode) mcpTools.setMode(config.workspace.mode);
        try {
          const nextReal = resolveWorkspaceDirCheck(config.workspace.root);
          if (mcpTools.root !== nextReal) mcpTools.setWorkspace(nextReal);
        } catch (e) {
          pushLog('workspace', 'warn', `工作区路径热更新跳过: ${e.message}`);
        }
        mcpTools.setSandboxDisabled(!config.workspace.sandbox);
        mcpTools.setAllowSensitive(!config.workspace.sensitiveFilter);
        mcpTools.setDisabledTools(config.workspace.disabledTools);
        mcpTools.setSkipDirs(config.workspace.skipDirs);
        mcpTools.setExtraSensitivePatterns(config.workspace.extraSensitivePatterns);
        mcpTools.setCommandTimeoutMs(config.workspace.commandTimeoutMs);
        mcpTools.setAuditConfig({
          enabled: config.logging.auditEnabled,
          maxLines: config.logging.maxAuditLines,
        });
        mcpTools.setSnapshotConfig({
          enabled: config.workspace.snapshotsEnabled !== false,
          maxCount: config.workspace.maxSnapshots || 100,
        });
        mcpTools.setApprovalConfig({
          mode: config.workspace.requireApproval || 'off',
          handler: requestToolApproval,
        });
      } else {
        mcpTools.setGatewayConfig({
          readOnlyOnly: Boolean(config.kernel && config.kernel.gateway && config.kernel.gateway.readOnlyOnly),
          disabledTools: (config.kernel && config.kernel.gateway && config.kernel.gateway.disabledTools) || [],
          approvalMode: (config.kernel && config.kernel.gateway && config.kernel.gateway.approvalMode) || 'upstream',
          annotationMode: (config.kernel && config.kernel.gateway && config.kernel.gateway.annotationMode) || 'upstream',
          readOnlyHintTools: (config.kernel && config.kernel.gateway && config.kernel.gateway.readOnlyHintTools) || [],
          handler: requestToolApproval,
        });
        mcpTools.setAuditConfig({
          enabled: config.logging.auditEnabled,
          maxLines: config.logging.maxAuditLines,
        });
      }
    }
    const oauthPatch = {
      expectedToken: ownerToken,
      publicBaseUrl: config.publishing.publicBaseUrl,
      forcePublicOrigin: config.publishing.forcePublicOrigin,
      accessTokenTtlSec: config.oauth.accessTokenTtlSec,
      refreshTokenTtlSec: config.oauth.refreshTokenTtlSec,
      authCodeTtlSec: config.oauth.authCodeTtlSec,
    };
    offlineOAuth.updateOptions(oauthPatch);
    if (mcpServer) mcpServer.updateOAuthConfig(oauthPatch);
    if (mcpServer) {
      syncSlotRuntimes({ connectExternal: true })
        .then(() => {
          syncRuntimeFile();
          broadcastEvent('status', buildFullStatus());
        })
        .catch((err) => pushLog('slots', 'warn', `槽位热同步失败: ${err.message}`));
    }
  }

  async function _startMcpInternal() {
    if (mcpState === 'running' && mcpServer) return getMcpSnapshot();
    mcpState = 'starting';
    mcpLastError = null;
    syncRuntimeFile();

    const startConfigSnapshot = JSON.parse(JSON.stringify(config));
    const kernelType = (startConfigSnapshot.kernel && startConfigSnapshot.kernel.type) || 'builtin';
    let tools;
    if (kernelType === 'builtin') {
      let workspaceRoot;
      try {
        workspaceRoot = resolveWorkspaceDirCheck(config.workspace.root);
      } catch (err) {
        mcpState = 'error';
        mcpLastError = err.message;
        syncRuntimeFile();
        throw err;
      }
      tools = createWorkspaceTools({
        workspaceDir: workspaceRoot,
        mode: startConfigSnapshot.workspace.mode,
        stateDir,
        slotId: 'main',
        log: (...a) => pushLog('mcp', 'info', ...a),
        allowSensitive: !startConfigSnapshot.workspace.sensitiveFilter,
        sandbox: startConfigSnapshot.workspace.sandbox,
        disabledTools: startConfigSnapshot.workspace.disabledTools,
        skipDirs: startConfigSnapshot.workspace.skipDirs,
        extraSensitivePatterns: startConfigSnapshot.workspace.extraSensitivePatterns,
        commandTimeoutMs: startConfigSnapshot.workspace.commandTimeoutMs,
        auditEnabled: startConfigSnapshot.logging.auditEnabled,
        maxAuditLines: startConfigSnapshot.logging.maxAuditLines,
        snapshotsEnabled: startConfigSnapshot.workspace.snapshotsEnabled !== false,
        maxSnapshots: startConfigSnapshot.workspace.maxSnapshots || 100,
        requireApproval: startConfigSnapshot.workspace.requireApproval || 'off',
        requestApproval: requestToolApproval,
        onEvent: (evt) => {
          if (!evt) return;
          if (evt.type === 'call_start' || evt.type === 'call_end') {
            broadcastEvent('activity', listAllActiveCalls());
            if (evt.type === 'call_end' && evt.entry) {
              broadcastEvent('audit', evt.entry);
            }
          } else if (evt.type === 'workspace_changed' || evt.type === 'mode_changed') {
            broadcastEvent('status', buildFullStatus());
          }
        },
      });
    } else {
      if (kernelType === 'http' && !(startConfigSnapshot.kernel.http && startConfigSnapshot.kernel.http.url)) {
        const err = Object.assign(new Error('已选择外部 HTTP MCP 内核，但尚未填写上游 URL（例如 http://127.0.0.1:19876/mcp）。'), { code: 'KERNEL_NOT_CONFIGURED' });
        mcpState = 'error';
        mcpLastError = err.message;
        syncRuntimeFile();
        throw err;
      }
      if (kernelType === 'stdio' && !(startConfigSnapshot.kernel.stdio && startConfigSnapshot.kernel.stdio.command)) {
        const err = Object.assign(new Error('已选择外部 Stdio MCP 内核，但尚未填写启动命令（例如 dsh 或 node）。'), { code: 'KERNEL_NOT_CONFIGURED' });
        mcpState = 'error';
        mcpLastError = err.message;
        syncRuntimeFile();
        throw err;
      }
      tools = createExternalMcpKernel({
        kernel: startConfigSnapshot.kernel,
        stateDir,
        slotId: 'main',
        log: (...a) => pushLog('kernel', 'info', ...a),
        auditEnabled: startConfigSnapshot.logging.auditEnabled,
        maxAuditLines: startConfigSnapshot.logging.maxAuditLines,
        requestApproval: requestToolApproval,
        onEvent: (evt) => {
          if (!evt) return;
          if (evt.type === 'call_start' || evt.type === 'call_end') {
            broadcastEvent('activity', listAllActiveCalls());
            if (evt.type === 'call_end' && evt.entry) {
              broadcastEvent('audit', evt.entry);
            }
          } else if (evt.type === 'tools_changed' || evt.type === 'upstream_error') {
            broadcastEvent('status', buildFullStatus());
          }
        },
      });
      try {
        await tools.connect();
        const summary = tools.getUpstreamSummary();
        pushLog('kernel', 'info', `外部 ${kernelType.toUpperCase()} MCP 内核已连接：${summary.endpoint}（发现 ${summary.toolCount} 个工具）`);
      } catch (err) {
        pushLog('kernel', 'warn', `启动时暂未连上外部 ${kernelType.toUpperCase()} MCP（稍后将按需自动重连）：${err.message}`);
      }
    }

    const server = createWorkspaceServer({
      host: startConfigSnapshot.mcp.host,
      port: startConfigSnapshot.mcp.port,
      stateDir,
      workspaceDir: tools.root,
      mode: tools.mode,
      log: (...a) => pushLog('mcp', 'info', ...a),
      ownerToken,
      noAuth: !startConfigSnapshot.mcp.authEnabled,
      maxBodyBytes: startConfigSnapshot.mcp.maxBodyBytes,
      maxSessions: startConfigSnapshot.mcp.maxSessions,
      publicBaseUrl: startConfigSnapshot.publishing.publicBaseUrl,
      forcePublicOrigin: startConfigSnapshot.publishing.forcePublicOrigin,
      oauthConfig: startConfigSnapshot.oauth,
      onOAuthPendingChange: (pending) => {
        broadcastEvent('oauth_pending', pending);
      },
      tools,
      resolveSlotTools: (slotId) => {
        const rt = slotRuntimes.get(slotId);
        return rt ? rt.tools : null;
      },
      getSlotCount: () => slotRuntimes.size,
      // Data plane intentionally NEVER mounts the admin panel!
      admin: null,
    });

    monitor.track(server.server, 'mcp');
    let info;
    try {
      info = await server.start();
    } catch (err) {
      if (typeof tools.close === 'function') {
        try { await tools.close(); } catch (_) { /* ignore */ }
      }
      const wrapped = formatListenError(err, startConfigSnapshot.mcp.host, startConfigSnapshot.mcp.port, 'MCP 服务');
      mcpState = 'error';
      mcpLastError = wrapped.message;
      pushLog('mcp', 'error', wrapped.message);
      syncRuntimeFile();
      throw wrapped;
    }

    mcpServer = server;
    mcpTools = tools;
    mcpInfo = info;
    mcpStartedAt = Date.now();
    appliedMcpConfig = startConfigSnapshot;
    mcpState = 'running';
    await syncSlotRuntimes({ connectExternal: true });
    pushLog('mcp', 'info', kernelType === 'builtin'
      ? `MCP 服务已启动：${info.baseUrl}/mcp (内核=内置工作区, 模式=${tools.mode}, 工作区=${tools.root})`
      : `MCP 服务已启动：${info.baseUrl}/mcp (内核=外部 ${kernelType.toUpperCase()}, 上游=${tools.getUpstreamSummary().endpoint})`);

    const pub = startConfigSnapshot.publishing;
    if (['auto', 'quick', 'named', 'ssh', 'tailscale'].includes(pub.provider)) {
      supervisor = new TunnelSupervisor({
        stateDir,
        log: (...a) => pushLog('tunnel', 'info', ...a),
        targetPort: info.port,
        mcpToken: info.ownerToken || '',
        tunnelMode: pub.provider,
        tunnelToken: (pub.cloudflared && pub.cloudflared.tunnelToken) || process.env.LOCALMCP_TUNNEL_TOKEN || '',
        publicUrl: pub.publicBaseUrl || process.env.LOCALMCP_PUBLIC_URL || '',
        autoDownload: !(pub.cloudflared && pub.cloudflared.autoDownload === false),
        sshBin: (pub.ssh && pub.ssh.binPath) || undefined,
        tailscaleBin: (pub.tailscale && pub.tailscale.binPath) || undefined,
        onUrlChanged: (change) => {
          lastTunnelUrlChange = change;
          syncRuntimeFile();
          broadcastEvent('tunnel_url_changed', change);
          broadcastEvent('status', buildFullStatus());
        },
        createCloudflaredManager: options.createCloudflaredManager,
        createSshManager: options.createSshManager,
        createTailscaleManager: options.createTailscaleManager,
      });
      await supervisor.startInitial();
    } else {
      supervisor = null;
      if (pub.provider === 'external') {
        pushLog('publishing', 'info', pub.publicBaseUrl
          ? `外部穿透（FRP/反代）模式已就绪，公网地址：${pub.publicBaseUrl}/mcp`
          : '外部穿透（FRP/反代）模式已启用，请在「网络与公网发布」页面填写公网访问地址。');
      }
    }

    syncRuntimeFile();
    broadcastEvent('status', buildFullStatus());
    return getMcpSnapshot();
  }

  async function _stopMcpInternal() {
    if (mcpState === 'stopped' && !mcpServer && !supervisor) return getMcpSnapshot();
    mcpState = 'stopping';
    syncRuntimeFile();
    denyAllPendingApprovals('MCP server stopping');
    if (mcpTools) {
      try { mcpTools.abortAllCalls(); } catch (_) { /* ignore */ }
    }
    const sup = supervisor;
    const srv = mcpServer;
    const prevTools = mcpTools;
    supervisor = null;
    mcpServer = null;
    mcpTools = null;
    mcpInfo = null;
    mcpStartedAt = null;
    appliedMcpConfig = null;

    if (sup) {
      try { await sup.stop(); } catch (_) { /* ignore */ }
    }
    if (srv) {
      try { await srv.close(); } catch (_) { /* ignore */ }
    }
    if (prevTools && typeof prevTools.close === 'function') {
      try { await prevTools.close(); } catch (_) { /* ignore */ }
    }
    await closeAllSlotRuntimes();
    mcpState = 'stopped';
    pushLog('mcp', 'info', 'MCP 服务已停止');
    syncRuntimeFile();
    broadcastEvent('status', buildFullStatus());
    return getMcpSnapshot();
  }

  async function runSerializedMcpOp(fn) {
    if (mcpOpPromise) {
      try { await mcpOpPromise; } catch (_) { /* ignore previous error */ }
    }
    const p = fn();
    mcpOpPromise = p;
    try {
      return await p;
    } finally {
      if (mcpOpPromise === p) mcpOpPromise = null;
    }
  }

  const startMcp = () => runSerializedMcpOp(_startMcpInternal);
  const stopMcp = () => runSerializedMcpOp(_stopMcpInternal);
  const restartMcp = () => runSerializedMcpOp(async () => {
    await _stopMcpInternal();
    return _startMcpInternal();
  });

  function getMcpSnapshot() {
    return {
      state: mcpState,
      running: mcpState === 'running',
      paused: mcpServer ? mcpServer.paused : false,
      host: mcpInfo ? mcpInfo.host : config.mcp.host,
      port: mcpInfo ? mcpInfo.port : config.mcp.port,
      configuredPort: config.mcp.port,
      baseUrl: mcpInfo ? mcpInfo.baseUrl : null,
      endpointUrl: mcpInfo ? mcpInfo.endpointUrl : null,
      healthUrl: mcpInfo ? mcpInfo.healthUrl : null,
      oauthDiscoveryUrl: mcpInfo ? mcpInfo.oauthDiscoveryUrl : null,
      authEnabled: mcpServer ? mcpServer.authEnabled : config.mcp.authEnabled,
      activeSessions: mcpServer ? mcpServer.getSessionCount() : 0,
      startedAt: mcpStartedAt,
      lastError: mcpLastError,
    };
  }

  function updateConfig(patch, { persist = true } = {}) {
    const prev = config;
    const next = mergeConfigPatch(prev, patch, { workspaceDir: prev.workspace.root });
    // If workspace.root changed, verify the directory exists before committing.
    if (next.workspace.root !== prev.workspace.root) {
      next.workspace.root = resolveWorkspaceDirCheck(next.workspace.root);
    }
    if (persist) {
      const saved = saveConfig(stateDir, next, { configPath });
      config = saved.config;
      configFile = saved.path;
    } else {
      config = next;
    }
    const changes = classifyConfigChanges(prev, config);
    applyHotConfigToRunningMcp();
    pushLog('config', 'info', persist ? `配置已保存 (${configFile})` : '已更新运行时配置');
    syncRuntimeFile();
    return {
      config,
      configPath: configFile,
      changes,
      ...computePendingChanges(),
    };
  }

  function replaceConfig(fullConfig) {
    const prev = config;
    const normalized = normalizeConfig(fullConfig, { workspaceDir: prev.workspace.root, strict: true });
    if (normalized.workspace.root !== prev.workspace.root) {
      normalized.workspace.root = resolveWorkspaceDirCheck(normalized.workspace.root);
    }
    const saved = saveConfig(stateDir, normalized, { configPath });
    config = saved.config;
    configFile = saved.path;
    const changes = classifyConfigChanges(prev, config);
    applyHotConfigToRunningMcp();
    pushLog('config', 'info', '已导入并保存新配置');
    syncRuntimeFile();
    return {
      config,
      configPath: configFile,
      changes,
      ...computePendingChanges(),
    };
  }

  function rotateOwnerToken({ revokeOAuth = false } = {}) {
    ownerToken = rotateOwnerTokenFile(stateDir);
    offlineOAuth.updateOptions({ expectedToken: ownerToken });
    if (mcpServer) mcpServer.setOwnerToken(ownerToken);
    let revoked = null;
    if (revokeOAuth) {
      revoked = getActiveOAuth().revokeAll();
    }
    pushLog('security', 'warn', `Owner Token 已重新生成${revokeOAuth ? '（同时已吊销全部 OAuth 会话）' : ''}`);
    return { ownerToken, revoked };
  }

  function rotateAdminToken() {
    adminToken = rotateAdminTokenFile(stateDir, { persist: config.panel.persistAdminToken });
    if (admin) admin.setAdminToken(adminToken);
    syncRuntimeFile();
    pushLog('security', 'warn', '本地管理面板 Admin Token 已重新生成');
    return {
      adminToken,
      dashboardUrl: admin ? admin.buildPanelUrl(panelBaseUrl) : null,
    };
  }

  async function probePublicConnectivity(customUrl) {
    const target = normalizePublicOrigin(customUrl || config.publishing.publicBaseUrl, { strict: false });
    const checks = [];
    const add = (id, name, status, detail, extra = {}) => checks.push({ id, name, status, detail, ...extra });

    // 1. Local MCP health
    if (mcpState !== 'running' || !mcpInfo) {
      add('local', '本地 MCP 服务', 'FAIL', 'MCP 服务当前未启动，请先在后台点击「启动 MCP」。');
    } else {
      const t0 = Date.now();
      try {
        const res = await fetch(mcpInfo.healthUrl, { signal: AbortSignal.timeout(4000) });
        const ms = Date.now() - t0;
        if (res.ok) {
          const json = await res.json();
          add('local', '本地 MCP 服务', 'PASS', `${mcpInfo.healthUrl} 响应正常（${ms}ms，模式=${json.mode}）`, { latencyMs: ms });
        } else {
          add('local', '本地 MCP 服务', 'FAIL', `本地 /health 返回 HTTP ${res.status}`, { latencyMs: ms });
        }
      } catch (err) {
        add('local', '本地 MCP 服务', 'FAIL', `无法访问本地 MCP：${err.message}`);
      }
    }

    if (!target) {
      add('public_url', '公网访问地址', 'WARN', '尚未填写公网地址（如 https://mcp.example.com），跳过公网探测。');
      return { ok: false, targetUrl: null, checks };
    }

    // 2. Public /health
    let publicReachable = false;
    {
      const t0 = Date.now();
      try {
        const res = await fetch(`${target}/health`, { signal: AbortSignal.timeout(8000) });
        const ms = Date.now() - t0;
        if (res.ok) {
          const json = await res.json().catch(() => null);
          if (json && (json.product === 'localmcp' || json.name === SERVER_INFO.name || json.name === 'localmcp-workspace')) {
            publicReachable = true;
            add('public_health', '公网 /health 穿透连通性', 'PASS', `${target}/health 连通成功（${ms}ms，v${json.version}）`, { latencyMs: ms });
          } else {
            add('public_health', '公网 /health 穿透连通性', 'WARN', `HTTP 200 但响应不是 LocalMCP（请检查 frpc 本地端口是否指向 ${mcpInfo ? mcpInfo.port : config.mcp.port}）`, { latencyMs: ms });
          }
        } else {
          add('public_health', '公网 /health 穿透连通性', 'FAIL', `公网 /health 返回 HTTP ${res.status}（请检查 frpc / frps / 反向代理配置）`, { latencyMs: ms });
        }
      } catch (err) {
        add('public_health', '公网 /health 穿透连通性', 'FAIL', `无法连上 ${target}/health：${err.message}`);
      }
    }

    // 3. OAuth discovery origin verification
    if (publicReachable) {
      try {
        const res = await fetch(`${target}/.well-known/oauth-protected-resource`, { signal: AbortSignal.timeout(8000) });
        const json = res.ok ? await res.json().catch(() => null) : null;
        if (res.ok && json && json.resource === `${target}/mcp`) {
          add('oauth_origin', 'OAuth 公网元数据匹配', 'PASS', `resource 与 authorization_servers 均正确指向 ${target}`);
        } else {
          const actual = json ? (json.resource || JSON.stringify(json)) : `HTTP ${res.status}`;
          add('oauth_origin', 'OAuth 公网元数据匹配', 'FAIL', `元数据地址不匹配（实际返回: ${actual}）。请开启「公网请求强制使用配置地址」并重启 MCP。`);
        }
      } catch (err) {
        add('oauth_origin', 'OAuth 公网元数据匹配', 'FAIL', `读取 OAuth 元数据失败：${err.message}`);
      }

      // 4. Verify admin panel is NOT exposed publicly
      try {
        const res = await fetch(`${target}/panel`, { signal: AbortSignal.timeout(6000), redirect: 'manual' });
        if (res.status === 404) {
          add('panel_isolation', '管理后台公网隔离检查', 'PASS', `${target}/panel 返回 404，管理后台已物理隔离，未暴露公网。`);
        } else {
          add('panel_isolation', '管理后台公网隔离检查', 'FAIL', `警告：${target}/panel 返回 HTTP ${res.status}！请确认 frpc 只转发 MCP 端口，切勿转发管理面板端口 (${panelPort})。`);
        }
      } catch (err) {
        add('panel_isolation', '管理后台公网隔离检查', 'WARN', `管理面隔离检查请求异常：${err.message}`);
      }
    }

    const ok = checks.every((c) => c.status === 'PASS');
    return { ok, targetUrl: target, checkedAt: Date.now(), checks };
  }

  async function runDiagnostics() {
    const checks = [];
    const add = (name, status, detail) => checks.push({ name, status, detail });
    const major = Number(process.versions.node.split('.')[0]);
    add('node', major >= 20 ? 'PASS' : 'FAIL', `Node ${process.versions.node}（要求 >= 20）`);

    let wsOk = false;
    try { wsOk = (await fs.promises.stat(config.workspace.root)).isDirectory(); } catch (_) { wsOk = false; }
    add('workspace', wsOk ? 'PASS' : 'FAIL', `${config.workspace.root}${wsOk ? '' : '（不存在或不是目录）'}`);

    let stateOk = false;
    try { await fs.promises.access(stateDir, fs.constants.W_OK); stateOk = true; } catch (_) { stateOk = false; }
    add('stateDir', stateOk ? 'PASS' : 'FAIL', `${stateDir}${stateOk ? '（可写）' : '（不可写）'}`);

    const configExists = await fs.promises.access(configFile).then(() => true, () => false);
    add('config', configExists ? 'PASS' : 'WARN', `${configFile}`);
    add('panel', 'PASS', `运行中 ${panelBaseUrl}（仅本机回环监听）`);
    add('mcp', mcpState === 'running' ? 'PASS' : 'WARN', mcpState === 'running' && mcpInfo
      ? `运行中 ${mcpInfo.endpointUrl}（模式=${mcpTools.mode}）`
      : `当前未启动（状态=${mcpState}）`);

    const [cf, ssh, frpc, ts] = await Promise.all([
      findInstalledCloudflared(stateDir), findCommand('ssh'), findCommand('frpc'), checkTailscale(true),
    ]);
    add('cloudflared', cf ? 'PASS' : 'INFO', cf || '未安装（使用自建 FRP 时无需安装）');
    add('ssh', ssh ? 'PASS' : 'INFO', ssh || '未找到 ssh（使用自建 FRP 时无需使用）');
    add('frpc', frpc ? 'PASS' : 'INFO', frpc ? `系统已安装 frpc: ${frpc}（LocalMCP 不托管，由你自行运行）` : 'PATH 中未检测到 frpc（若你在别处运行 frpc 可忽略）');
    add('tailscale', ts.loggedIn ? 'PASS' : 'INFO', ts.installed
      ? (ts.loggedIn ? `已登录 ${ts.publicBaseUrl}（请确认已启用 Tailscale Funnel）` : `已安装 ${ts.binPath}（当前未登录或未启动）`)
      : '未安装 Tailscale（可选，用于 Tailscale Funnel）');
    const cfgKernelType = (config.kernel && config.kernel.type) || 'builtin';
    if (cfgKernelType === 'builtin') {
      const sensRoot = checkSensitiveWorkspaceRoot(config.workspace.root, stateDir);
      if (sensRoot.sensitive) {
        add('workspace_scope', 'WARN', sensRoot.reason);
      }
    } else {
      const summary = (mcpTools && typeof mcpTools.getUpstreamSummary === 'function')
        ? mcpTools.getUpstreamSummary()
        : null;
      if (summary) {
        add('external_kernel', summary.connected ? 'PASS' : 'WARN', summary.connected
          ? `外部 ${cfgKernelType.toUpperCase()} 内核在线：${summary.endpoint}（可用工具 ${summary.activeToolCount}/${summary.toolCount}）`
          : `外部 ${cfgKernelType.toUpperCase()} 内核未连通：${summary.lastError || summary.endpoint}`);
      } else {
        const ep = cfgKernelType === 'http'
          ? (config.kernel.http && config.kernel.http.url)
          : [config.kernel.stdio && config.kernel.stdio.command, ...((config.kernel.stdio && config.kernel.stdio.args) || [])].filter(Boolean).join(' ');
        add('external_kernel', ep ? 'INFO' : 'WARN', ep ? `已配置外部 ${cfgKernelType.toUpperCase()} 内核：${ep}（启动 MCP 后连接）` : `已选择外部 ${cfgKernelType.toUpperCase()} 内核，但尚未填写连接参数`);
      }
    }

    const metrics = runtimeMetrics();
    add('运行监测', metrics.delayMs >= 1000 ? 'WARN' : 'INFO',
      `常驻内存 ${Math.round(metrics.rss / 1048576)} MB，事件循环延迟 ${metrics.delayMs} ms，启动后峰值 ${metrics.peakDelayMs} ms，独立守护${metrics.watchdog ? '已启用' : '未启用'}`);
    for (const [label, data] of [['管理后台', metrics.panel], ['MCP', metrics.mcp]]) {
      add(label, 'INFO', `${data.connections} 个连接，${data.active} 个在途请求，最近耗时 ${data.lastMs} ms，最慢 ${data.maxMs} ms，累计慢请求 ${data.slow} 次，异常 ${data.errors} 次`);
    }
    add('实时推送', 'INFO', `${metrics.events.connections} 条实时连接，已断开 ${metrics.events.slowDisconnects} 条积压连接`);
    add('故障记录', metrics.log.errors || metrics.log.dropped ? 'WARN' : 'INFO', `状态目录下的 reliability.jsonl，写入失败 ${metrics.log.errors} 次，丢弃 ${metrics.log.dropped} 条`);
    return { checks, metrics, stateDir, configPath: configFile, checkedAt: Date.now() };
  }

  async function browseLocalDirs(requestedPath) {
    const isWin = process.platform === 'win32';
    const drives = [];
    if (isWin) {
      const paths = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`);
      const available = await Promise.all(paths.map(d => fs.promises.access(d).then(() => d, () => null)));
      drives.push(...available.filter(Boolean));
    }
    let current = typeof requestedPath === 'string' && requestedPath.trim()
      ? requestedPath.trim()
      : (mcpTools ? mcpTools.root : config.workspace.root);
    if (current === '~' || current.startsWith('~/') || current.startsWith('~\\')) {
      current = path.join(os.homedir(), current.slice(1));
    }
    current = path.resolve(current);
    let st;
    try { st = await fs.promises.stat(current); } catch (_) {
      throw Object.assign(new Error(`目录不存在: ${current}`), { code: 'DIR_NOT_FOUND' });
    }
    if (!st.isDirectory()) {
      current = path.dirname(current);
    }
    const parent = path.dirname(current);
    const entries = [];
    let dirents = [];
    try { dirents = await fs.promises.readdir(current, { withFileTypes: true }); } catch (err) {
      throw Object.assign(new Error(`无法读取目录 ${current}: ${err.message}`), { code: 'DIR_UNREADABLE' });
    }
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      const full = path.join(current, d.name);
      entries.push({ name: d.name, path: full, isGitRepo: false, hidden: d.name.startsWith('.') });
    }
    entries.sort((a, b) => {
      if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    const sens = checkSensitiveWorkspaceRoot(current, stateDir);
    const visible = entries.slice(0, 300);
    await Promise.all(visible.map(async entry => {
      try { await fs.promises.access(path.join(entry.path, '.git')); entry.isGitRepo = true; } catch { /* absent */ }
    }));
    return {
      current,
      parent: parent !== current ? parent : null,
      home: os.homedir(),
      drives,
      sensitiveWarning: sens.sensitive ? sens.reason : null,
      entries: visible,
      truncated: entries.length > 300,
    };
  }

  function buildStarterPrompt() {
    const activeKernelType = (mcpTools && mcpTools.kernelType) || (config.kernel && config.kernel.type) || 'builtin';
    const toolsList = previewToolCatalog().filter((t) => t.active).map((t) => t.name);
    if (activeKernelType !== 'builtin') {
      const up = (mcpTools && typeof mcpTools.getUpstreamSummary === 'function') ? mcpTools.getUpstreamSummary() : null;
      const upName = (up && up.serverInfo && up.serverInfo.name) || (up && up.endpoint) || `外部 ${activeKernelType.toUpperCase()} MCP`;
      const roOnly = Boolean(config.kernel && config.kernel.gateway && config.kernel.gateway.readOnlyOnly);
      const prompt = [
        `你已通过 LocalMCP 网关连接到我本机的外部 MCP 内核「${upName}」${roOnly ? '（当前网关开启了仅只读工具护栏）' : ''}。`,
        toolsList.length > 0 ? `当前可用工具（${toolsList.length} 个）：${toolsList.join(', ')}。` : '请先查询可用工具列表确认当前工具环境。',
        '',
        '请直接通过这些工具与我本机环境协作；若某个操作触发了本地人工审批，请等待我确认后再继续下一步。请先确认你已就绪，然后开始处理我下面的任务：',
      ].join('\n');
      return { prompt, workspaceName: upName, mode: roOnly ? 'readonly' : 'external', tools: toolsList };
    }
    const root = mcpTools ? mcpTools.root : config.workspace.root;
    const name = path.basename(root) || root;
    const activeMode = mcpTools ? mcpTools.mode : config.workspace.mode;
    const osName = process.platform === 'win32' ? 'Windows (cmd.exe)' : (process.platform === 'darwin' ? 'macOS (sh)' : 'Linux (sh)');
    const modeDesc = activeMode === 'full'
      ? '完整模式（可读写文件 + 执行命令）'
      : (activeMode === 'write' ? '可写模式（可读写与批量补丁修改文件，不可执行 Shell）' : '只读模式（仅浏览、搜索、读取与 Git 审查）');
    const prompt = [
      `你已通过 LocalMCP 连接到我本机的工作区「${name}」（系统：${osName}，当前权限：${modeDesc}）。`,
      `当前可用工具：${toolsList.join(', ')}。`,
      '',
      '请遵循以下协作规范直接调用工具开始工作（不需要让我手动复制粘贴代码）：',
      '1. 探索代码时，先用 list_dir / find_files / search_files（可传 contextLines）定位，再优先用 read_many_files 一次性批量读取多个相关文件，减少往返轮次；',
      '2. 需要查看本地未提交改动、历史提交或做 Code Review 时，直接调用 git_inspect；查看本地截图或设计稿请用 read_media；',
      ...(activeMode !== 'readonly'
        ? ['3. 修改文件前务必将 read_file / get_file_info 返回的 sha256 传入 expectedSha256；单文件多处改动请用 edit_file 的 edits[]，跨文件改动或重命名请优先用 apply_patch（支持 create/replace/delete/move）。']
        : ['3. 当前为只读模式，请专注代码分析、问题排查或给出清晰改动方案；若需要你直接改文件，提醒我在本地后台切至可写模式。']),
      ...(activeMode === 'full'
        ? ['4. 运行测试或构建命令后若输出被截断，请直接用返回的 outputId 调用 read_command_output 检索完整日志。']
        : []),
      '',
      '现在请先用 list_dir 了解项目结构，然后告诉我你已就绪，或者直接处理我下面的任务：',
    ].join('\n');
    return { prompt, workspaceName: name, mode: activeMode, tools: toolsList };
  }

  function buildFullStatus() {
    const tunnel = buildEffectiveTunnelStatus();
    const mcp = getMcpSnapshot();
    const { pendingMcpRestart, pendingPanelRestart } = computePendingChanges();
    const oauthInfo = getActiveOAuth().listClients();
    const toolCatalog = previewToolCatalog();
    const activeTools = toolCatalog.filter((t) => t.active).map((t) => t.name);
    const activeRoot = mcpTools ? mcpTools.root : config.workspace.root;
    const activeMode = mcpTools ? mcpTools.mode : config.workspace.mode;
    const activeKernelType = (mcpTools && mcpTools.kernelType) || (config.kernel && config.kernel.type) || 'builtin';
    const configuredKernelType = (config.kernel && config.kernel.type) || 'builtin';
    const kernelSummary = (mcpTools && typeof mcpTools.getUpstreamSummary === 'function')
      ? mcpTools.getUpstreamSummary()
      : {
          type: configuredKernelType,
          connected: configuredKernelType === 'builtin' ? (mcpState === 'running') : false,
          endpoint: configuredKernelType === 'http'
            ? ((config.kernel && config.kernel.http && config.kernel.http.url) || '')
            : (configuredKernelType === 'stdio'
                ? [config.kernel && config.kernel.stdio && config.kernel.stdio.command, ...((config.kernel && config.kernel.stdio && config.kernel.stdio.args) || [])].filter(Boolean).join(' ')
                : activeRoot),
          serverInfo: configuredKernelType === 'builtin' ? SERVER_INFO : null,
          toolCount: toolCatalog.length,
          activeToolCount: activeTools.length,
          readOnlyOnly: Boolean(config.kernel && config.kernel.gateway && config.kernel.gateway.readOnlyOnly),
          approvalMode: (config.kernel && config.kernel.gateway && config.kernel.gateway.approvalMode) || 'upstream',
          annotationMode: (config.kernel && config.kernel.gateway && config.kernel.gateway.annotationMode) || 'upstream',
          readOnlyHintTools: (config.kernel && config.kernel.gateway && config.kernel.gateway.readOnlyHintTools) || [],
          lastError: null,
          lastSyncedAt: null,
        };

    return {
      version: VERSION,
      hostStartedAt,
      pid: process.pid,
      stateDir,
      configPath: configFile,
      panelBaseUrl,
      panelPort,
      panelHost: config.panel.host,
      kernelType: activeKernelType,
      configuredKernelType,
      kernel: kernelSummary,
      // Backward-compatible top-level fields consumed by CLI & existing panel checks
      workspaceRoot: activeRoot,
      defaultWorkspaceRoot: mcpTools ? (mcpTools.initialRoot || activeRoot) : activeRoot,
      ownerToken,
      mode: activeMode,
      readOnly: activeMode === 'readonly',
      allowWrite: activeMode === 'write' || activeMode === 'full',
      allowShell: activeMode === 'full',
      sandboxEnabled: mcpTools ? !mcpTools.sandboxDisabled : config.workspace.sandbox,
      sandboxDisabled: mcpTools ? mcpTools.sandboxDisabled : !config.workspace.sandbox,
      sensitiveFilter: mcpTools ? mcpTools.sensitiveFilter : config.workspace.sensitiveFilter,
      allowSensitive: mcpTools ? mcpTools.allowSensitive : !config.workspace.sensitiveFilter,
      stateDirProtected: mcpTools ? !mcpTools.allowSensitive : config.workspace.sensitiveFilter,
      tools: activeTools,
      toolCatalog,
      localBaseUrl: mcp.baseUrl || '',
      localMcpUrl: mcp.endpointUrl,
      oauthDiscoveryUrl: mcp.oauthDiscoveryUrl,
      auditFile: path.join(stateDir, 'mcp-audit.jsonl'),
      tunnel,
      mcp,
      oauthSummary: oauthInfo.summary,
      pendingOAuth: getActiveOAuth().listPendingAuthorizations(),
      pendingApprovals: listPendingApprovals(),
      activeCalls: listAllActiveCalls(),
      slots: buildSlotsStatus(tunnel, mcp),
      elevationExpiresAt,
      workspaceWarning: checkSensitiveWorkspaceRoot(activeRoot, stateDir).reason,
      tailscale: (tailscaleCheck?.bin === tailscaleBin() && tailscaleCheck.result) || { installed: false, loggedIn: false, unchecked: true },
      metrics: runtimeMetrics(),
      tunnelUrlChanged: lastTunnelUrlChange,
      pendingMcpRestart,
      pendingPanelRestart,
      config,
      blockedCommandRules: getBlockedCommandRules(),
      allToolNames: ALL_TOOL_NAMES,
    };
  }

  const admin = createAdminPanel({
    stateDir,
    version: VERSION,
    adminToken,
    log: (...a) => pushLog('admin', 'info', ...a),
    // Host-level control callbacks
    hostController: {
      getStatus: buildFullStatus,
      getConfig: () => ({ config, configPath: configFile, ...computePendingChanges() }),
      reloadSlots: () => {
        // The CLI already saved the file. A second save here would persist launch overrides.
        const saved = loadConfig(stateDir, { configPath: configFile, workspaceDir: config.workspace.root });
        if (!saved.exists) throw new Error('配置文件不存在，已保留当前插槽');
        updateConfig({ slots: saved.config.slots }, { persist: false });
      },
      updateConfig: (patch) => updateConfig(patch, { persist: true }),
      replaceConfig: (full) => replaceConfig(full),
      exportConfig: () => sanitizeConfigForExport(config),
      resetConfig: () => replaceConfig({ workspace: { root: config.workspace.root } }),
      getFrpcToml: () => buildFrpcToml(config),
      startMcp,
      stopMcp,
      restartMcp,
      pauseMcp: () => {
        if (!mcpServer) throw Object.assign(new Error('MCP 服务当前未运行'), { code: 'MCP_NOT_RUNNING' });
        mcpServer.setPaused(true);
        notifyWatchdog();
        pushLog('mcp', 'warn', 'MCP 服务已暂停对外响应（隧道保持在线，公网地址不变）');
        broadcastEvent('status', buildFullStatus());
        return buildFullStatus();
      },
      resumeMcp: () => {
        if (!mcpServer) throw Object.assign(new Error('MCP 服务当前未运行'), { code: 'MCP_NOT_RUNNING' });
        mcpServer.setPaused(false);
        notifyWatchdog();
        pushLog('mcp', 'info', 'MCP 服务已恢复响应');
        broadcastEvent('status', buildFullStatus());
        return buildFullStatus();
      },
      killSwitch: () => {
        let aborted = mcpTools ? mcpTools.abortAllCalls() : 0;
        for (const rt of slotRuntimes.values()) {
          if (rt && rt.tools) aborted += rt.tools.abortAllCalls();
        }
        const denied = denyAllPendingApprovals('Kill Switch activated by owner');
        if (mcpServer) mcpServer.setPaused(true);
        notifyWatchdog();
        clearElevationTimer();
        const isExt = (mcpTools && mcpTools.kernelType && mcpTools.kernelType !== 'builtin') || (config.kernel && config.kernel.type !== 'builtin');
        const safeSlots = (config.slots || []).map((s) => ({
          ...s,
          kernel: {
            ...s.kernel,
            ...(s.kernel.type === 'builtin' ? { mode: 'readonly' } : {}),
            gateway: { ...(s.kernel.gateway || {}), readOnlyOnly: true },
          },
        }));
        if (isExt) {
          updateConfig({ kernel: { gateway: { readOnlyOnly: true } }, slots: safeSlots }, { persist: true });
        } else {
          updateConfig({ workspace: { mode: 'readonly', sandbox: true, sensitiveFilter: true }, slots: safeSlots }, { persist: true });
        }
        pushLog('security', 'warn', `已触发紧急熔断：暂停 MCP、中止 ${aborted} 个在途任务、拒绝 ${denied} 个待审批请求并降级至只读安全模式`);
        const st = buildFullStatus();
        broadcastEvent('status', st);
        return { aborted, denied, status: st };
      },
      detectDshBridge: () => detectLocalDshBridge(),
      refreshSlotTools: async (slotId) => {
        const id = String(slotId || '').trim().toLowerCase();
        const rt = slotRuntimes.get(id);
        if (!rt || !rt.tools || typeof rt.tools.refreshTools !== 'function') {
          throw Object.assign(new Error(`槽位 "${id}" 未运行外部 MCP 内核，无需刷新`), { code: 'SLOT_NOT_EXTERNAL' });
        }
        await rt.tools.refreshTools({ forceInit: false });
        const st = buildFullStatus();
        broadcastEvent('status', st);
        return { slots: st.slots };
      },
      testKernel: async (candidateKernel) => {
        const merged = candidateKernel && typeof candidateKernel === 'object'
          ? normalizeConfig({ kernel: candidateKernel }, { workspaceDir: config.workspace.root, strict: true }).kernel
          : config.kernel;
        return probeExternalKernel(merged);
      },
      refreshKernelTools: async () => {
        if (!mcpTools || typeof mcpTools.refreshTools !== 'function') {
          throw Object.assign(new Error('当前未运行外部 MCP 内核，无需刷新上游工具'), { code: 'NOT_EXTERNAL_KERNEL' });
        }
        await mcpTools.refreshTools({ forceInit: false });
        const st = buildFullStatus();
        broadcastEvent('status', st);
        return { kernel: st.kernel, toolCatalog: st.toolCatalog, tools: st.tools };
      },
      abortCall: (auditId) => {
        let ok = mcpTools ? mcpTools.abortCall(auditId) : false;
        if (!ok) {
          for (const rt of slotRuntimes.values()) {
            if (rt && rt.tools && rt.tools.abortCall(auditId)) { ok = true; break; }
          }
        }
        if (ok) {
          pushLog('security', 'warn', `已手动中止在途工具调用 ${auditId}`);
          broadcastEvent('activity', listAllActiveCalls());
        }
        return { aborted: ok, auditId };
      },
      setMode: (nextMode, { ttlMinutes } = {}) => {
        if (!MODES.includes(nextMode)) throw Object.assign(new Error('mode must be one of readonly | write | full'), { code: 'INVALID_MODE' });
        const prevMode = config.workspace.mode;
        const hasTtl = Number.isFinite(Number(ttlMinutes)) && Number(ttlMinutes) > 0 && nextMode !== 'readonly';
        updateConfig({ workspace: { mode: nextMode } }, { persist: !hasTtl });
        if (hasTtl) {
          scheduleElevationRevert(Number(ttlMinutes), { revertMode: prevMode === 'readonly' ? 'readonly' : 'readonly' });
          pushLog('security', 'warn', `已临时开启 ${nextMode} 模式（${Math.trunc(Number(ttlMinutes))} 分钟后自动回退至 readonly）`);
        } else if (nextMode === 'readonly' && config.workspace.sandbox && config.workspace.sensitiveFilter) {
          clearElevationTimer();
        }
        const st = buildFullStatus();
        broadcastEvent('status', st);
        return st;
      },
      setWorkspace: (nextWs) => {
        const real = resolveWorkspaceDirCheck(nextWs);
        const presets = Array.from(new Set([real, ...(config.workspace.presets || [])])).slice(0, 30);
        updateConfig({ workspace: { root: real, presets } }, { persist: true });
        const st = buildFullStatus();
        broadcastEvent('status', st);
        return st;
      },
      setProtection: ({ sandbox, sensitiveFilter, ttlMinutes }) => {
        const wsPatch = {};
        if (typeof sandbox === 'boolean') wsPatch.sandbox = sandbox;
        if (typeof sensitiveFilter === 'boolean') wsPatch.sensitiveFilter = sensitiveFilter;
        // Security invariant: disabling protections is strictly session-only (never persisted to config.json).
        updateConfig({ workspace: wsPatch }, { persist: false });
        const lowered = (wsPatch.sandbox === false) || (wsPatch.sensitiveFilter === false);
        if (lowered && Number.isFinite(Number(ttlMinutes)) && Number(ttlMinutes) > 0) {
          scheduleElevationRevert(Number(ttlMinutes), { revertMode: config.workspace.mode });
        } else if (config.workspace.sandbox && config.workspace.sensitiveFilter && config.workspace.mode === 'readonly') {
          clearElevationTimer();
        }
        const st = buildFullStatus();
        broadcastEvent('status', st);
        return st;
      },
      reconnectTunnel: () => (supervisor ? supervisor.requestReconnect() : false),
      listOAuthClients: () => getActiveOAuth().listClients(),
      setOAuthClientMaxMode: (clientId, maxMode) => {
        const res = getActiveOAuth().setClientMaxMode(clientId, maxMode);
        if (res.found) {
          pushLog('oauth', 'info', `已将客户端 ${res.client_name} 权限上限设为 ${res.maxMode || '跟随全局'}`);
          broadcastEvent('status', buildFullStatus());
        }
        return res;
      },
      listPendingOAuth: () => getActiveOAuth().listPendingAuthorizations(),
      resolvePendingOAuth: (nonce, decision) => {
        const res = getActiveOAuth().resolvePendingAuthorization(nonce, decision);
        if (res.ok) {
          pushLog('oauth', res.decision === 'approve' ? 'info' : 'warn', `本地面板已${res.decision === 'approve' ? '一键批准' : '拒绝'} ${res.clientName} 的 OAuth 授权请求`);
          broadcastEvent('oauth_pending', getActiveOAuth().listPendingAuthorizations());
          broadcastEvent('status', buildFullStatus());
        }
        return res;
      },
      revokeOAuthClient: (clientId) => {
        const res = getActiveOAuth().revokeClient(clientId);
        pushLog('oauth', 'warn', `已吊销客户端 ${clientId} (access=${res.accessTokens}, refresh=${res.refreshTokens})`);
        return res;
      },
      revokeAllOAuth: () => {
        const res = getActiveOAuth().revokeAll();
        pushLog('oauth', 'warn', `已吊销全部 OAuth 授权 (clients=${res.clients})`);
        return res;
      },
      listPendingApprovals,
      resolveToolApproval,
      getAuditCommandOutput: (auditId, stream) => readSpilledCommandOutput(stateDir, { outputId: auditId, stream: stream || 'stdout', startLine: 1, endLine: 800 }),
      listSnapshots: (limit = 50) => listSnapshots(stateDir, { limit }),
      restoreSnapshot: (snapshotId, { force = false } = {}) => {
        const res = restoreSnapshot(stateDir, snapshotId, { force });
        pushLog('workspace', 'warn', `已回滚写前快照 ${snapshotId}（恢复 ${res.restored.length} 个文件）`);
        broadcastEvent('status', buildFullStatus());
        return res;
      },
      browseLocalDirs,
      buildStarterPrompt,
      subscribeEvents: (fn) => {
        sseListeners.add(fn);
        return () => { sseListeners.delete(fn); };
      },
      requestShutdown: () => {
        options.onWatchState?.({ shutdown: true });
        pushLog('panel', 'info', '收到本机 CLI 关闭请求，正在优雅停止 LocalMCP ...');
        setTimeout(() => { close().then(() => process.exit(0)).catch(() => process.exit(0)); }, 120).unref();
        return { shuttingDown: true };
      },
      rotateOwnerToken,
      rotateAdminToken,
      probePublicConnectivity,
      runDiagnostics,
      checkTailscale,
      getLogs: (limit = 150) => logs.slice(-Math.max(1, Math.min(MAX_LOG_ENTRIES, limit))),
      clearLogs: () => { logs.length = 0; return { cleared: true }; },
    },
  });

  // Start Control Plane HTTP server (always loopback-only)
  const panelHost = config.panel.host || '127.0.0.1';
  const panelUrlHost = panelHost.includes(':') ? `[${panelHost}]` : panelHost;
  const configuredPanelPort = config.panel.port;

  panelServer = createHttpServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${panelUrlHost}:${panelPort || 80}`);
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'BAD_URL', message: 'Invalid request URL' } }));
      return;
    }
    const handled = await admin.handle(req, res, urlObj, method);
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    }
  });

  monitor.track(panelServer, 'panel');
  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(formatListenError(err, panelHost, configuredPanelPort, '管理面板'));
    panelServer.once('error', onErr);
    panelServer.listen(configuredPanelPort, panelHost, () => {
      panelServer.removeListener('error', onErr);
      const addr = panelServer.address();
      panelPort = (addr && typeof addr === 'object') ? addr.port : configuredPanelPort;
      panelBaseUrl = `http://${panelUrlHost}:${panelPort}`;
      appliedPanelConfig = JSON.parse(JSON.stringify(config));
      resolve();
    });
  });

  monitor.start();
  let closed = false;
  pushLog('panel', 'info', `管理后台已启动：${panelBaseUrl}/panel（仅本机回环监听）`);
  syncRuntimeFile();

  if (options.recoveryId && options.recoveryId !== configId()) {
    pushLog('panel', 'warn', '已恢复管理后台。MCP 此前未运行、已暂停或配置有变化，请核实后手动启动。');
  } else if (options.autoStartMcp === true || options.recoveryId) {
    try { await startMcp(); } catch (err) { await close(); throw err; }
  }

  async function close() {
    if (closed) return;
    closed = true;
    options.onWatchState?.({ shutdown: true });
    clearElevationTimer();
    denyAllPendingApprovals('Host closing');
    try { await stopMcp(); } catch (_) { /* ignore */ }
    await new Promise((resolve) => {
      if (!panelServer) { resolve(); return; }
      try { panelServer.close(() => resolve()); } catch (_) { resolve(); return; }
      try { if (typeof panelServer.closeAllConnections === 'function') panelServer.closeAllConnections(); } catch (_) { /* ignore */ }
      setTimeout(resolve, 1500).unref();
    });
    removeRuntimeState(stateDir, process.pid);
    await monitor.close();
  }

  return {
    version: VERSION,
    stateDir,
    configPath: configFile,
    runtimeFile,
    admin,
    get panelPort() { return panelPort; },
    get panelBaseUrl() { return panelBaseUrl; },
    get dashboardUrl() { return admin.buildPanelUrl(panelBaseUrl); },
    get ownerToken() { return ownerToken; },
    get adminToken() { return adminToken; },
    get config() { return config; },
    get mcpServer() { return mcpServer; },
    get tools() { return mcpTools; },
    get supervisor() { return supervisor; },
    getStatus: buildFullStatus,
    startMcp,
    stopMcp,
    restartMcp,
    updateConfig,
    replaceConfig,
    probePublicConnectivity,
    runDiagnostics,
    close,
  };
}
