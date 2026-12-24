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
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  createWorkspaceServer,
  defaultStateDir,
  loadOrCreateOwnerToken,
  rotateOwnerToken as rotateOwnerTokenFile,
  VERSION,
} from './server.mjs';
import { createOAuthManager } from './oauth.mjs';
import { createWorkspaceTools, getBlockedCommandRules, MODES } from './tools.mjs';
import { TunnelSupervisor } from './supervisor.mjs';
import { findInstalledCloudflared } from './tunnel.mjs';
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

function hasCommand(name) {
  const tool = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const r = spawnSync(tool, [name], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (r.status === 0 && r.stdout) {
      return r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null;
    }
  } catch (_) { /* not found */ }
  return null;
}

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

  const logs = [];
  function pushLog(source, level, ...args) {
    const message = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    const entry = { ts: Date.now(), source, level, message };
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
  let supervisor = null;
  let mcpStartedAt = null;
  let mcpLastError = null;
  let appliedMcpConfig = null;
  let mcpOpPromise = null;

  // ----- Control Plane (Panel HTTP server) state ---------------------------
  let panelServer = null;
  let panelPort = 0;
  let panelBaseUrl = '';
  let appliedPanelConfig = null;
  const hostStartedAt = Date.now();
  const runtimeFile = runtimeStatePath(stateDir);

  function syncRuntimeFile() {
    if (!panelPort) return;
    try {
      writeRuntimeState(stateDir, {
        pid: process.pid,
        port: panelPort,
        adminPort: panelPort,
        adminBaseUrl: panelBaseUrl,
        baseUrl: panelBaseUrl,
        adminToken,
        mcpRunning: mcpState === 'running',
        mcpState,
        mcpPort: mcpInfo ? mcpInfo.port : null,
        mcpBaseUrl: mcpInfo ? mcpInfo.baseUrl : null,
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

  function applyHotConfigToRunningMcp() {
    if (mcpTools) {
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
  }

  async function _startMcpInternal() {
    if (mcpState === 'running' && mcpServer) return getMcpSnapshot();
    mcpState = 'starting';
    mcpLastError = null;
    syncRuntimeFile();

    let workspaceRoot;
    try {
      workspaceRoot = resolveWorkspaceDirCheck(config.workspace.root);
    } catch (err) {
      mcpState = 'error';
      mcpLastError = err.message;
      syncRuntimeFile();
      throw err;
    }

    const startConfigSnapshot = JSON.parse(JSON.stringify(config));
    const tools = createWorkspaceTools({
      workspaceDir: workspaceRoot,
      mode: startConfigSnapshot.workspace.mode,
      stateDir,
      log: (...a) => pushLog('mcp', 'info', ...a),
      allowSensitive: !startConfigSnapshot.workspace.sensitiveFilter,
      sandbox: startConfigSnapshot.workspace.sandbox,
      disabledTools: startConfigSnapshot.workspace.disabledTools,
      skipDirs: startConfigSnapshot.workspace.skipDirs,
      extraSensitivePatterns: startConfigSnapshot.workspace.extraSensitivePatterns,
      commandTimeoutMs: startConfigSnapshot.workspace.commandTimeoutMs,
      auditEnabled: startConfigSnapshot.logging.auditEnabled,
      maxAuditLines: startConfigSnapshot.logging.maxAuditLines,
    });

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
      tools,
      // Data plane intentionally NEVER mounts the admin panel!
      admin: null,
    });

    let info;
    try {
      info = await server.start();
    } catch (err) {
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
    pushLog('mcp', 'info', `MCP 服务已启动：${info.baseUrl}/mcp (模式=${tools.mode}, 工作区=${tools.root})`);

    const pub = startConfigSnapshot.publishing;
    if (['auto', 'quick', 'named', 'ssh'].includes(pub.provider)) {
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
        createCloudflaredManager: options.createCloudflaredManager,
        createSshManager: options.createSshManager,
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
    return getMcpSnapshot();
  }

  async function _stopMcpInternal() {
    if (mcpState === 'stopped' && !mcpServer && !supervisor) return getMcpSnapshot();
    mcpState = 'stopping';
    syncRuntimeFile();
    const sup = supervisor;
    const srv = mcpServer;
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
    mcpState = 'stopped';
    pushLog('mcp', 'info', 'MCP 服务已停止');
    syncRuntimeFile();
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
    pushLog('config', 'info', `配置已保存 (${configFile})`);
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
          if (json && json.name === 'localmcp-workspace') {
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

  function runDiagnostics() {
    const checks = [];
    const add = (name, status, detail) => checks.push({ name, status, detail });
    const major = Number(process.versions.node.split('.')[0]);
    add('node', major >= 20 ? 'PASS' : 'FAIL', `Node ${process.versions.node}（要求 >= 20）`);

    let wsOk = false;
    try { wsOk = fs.statSync(config.workspace.root).isDirectory(); } catch (_) { wsOk = false; }
    add('workspace', wsOk ? 'PASS' : 'FAIL', `${config.workspace.root}${wsOk ? '' : '（不存在或不是目录）'}`);

    let stateOk = false;
    try { fs.accessSync(stateDir, fs.constants.W_OK); stateOk = true; } catch (_) { stateOk = false; }
    add('stateDir', stateOk ? 'PASS' : 'FAIL', `${stateDir}${stateOk ? '（可写）' : '（不可写）'}`);

    add('config', fs.existsSync(configFile) ? 'PASS' : 'WARN', `${configFile}`);
    add('panel', 'PASS', `运行中 ${panelBaseUrl}（仅本机回环监听）`);
    add('mcp', mcpState === 'running' ? 'PASS' : 'WARN', mcpState === 'running' && mcpInfo
      ? `运行中 ${mcpInfo.endpointUrl}（模式=${mcpTools.mode}）`
      : `当前未启动（状态=${mcpState}）`);

    const cf = findInstalledCloudflared(stateDir);
    add('cloudflared', cf ? 'PASS' : 'INFO', cf || '未安装（使用自建 FRP 时无需安装）');
    const ssh = hasCommand('ssh');
    add('ssh', ssh ? 'PASS' : 'INFO', ssh || '未找到 ssh（使用自建 FRP 时无需使用）');
    const frpc = hasCommand('frpc');
    add('frpc', frpc ? 'PASS' : 'INFO', frpc ? `系统已安装 frpc: ${frpc}（LocalMCP 不托管，由你自行运行）` : 'PATH 中未检测到 frpc（若你在别处运行 frpc 可忽略）');

    return { checks, stateDir, configPath: configFile, checkedAt: Date.now() };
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

    return {
      version: VERSION,
      hostStartedAt,
      pid: process.pid,
      stateDir,
      configPath: configFile,
      panelBaseUrl,
      panelPort,
      panelHost: config.panel.host,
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
      updateConfig: (patch) => updateConfig(patch, { persist: true }),
      replaceConfig: (full) => replaceConfig(full),
      exportConfig: () => sanitizeConfigForExport(config),
      resetConfig: () => replaceConfig({ workspace: { root: config.workspace.root } }),
      getFrpcToml: () => buildFrpcToml(config),
      startMcp,
      stopMcp,
      restartMcp,
      setMode: (nextMode) => {
        if (!MODES.includes(nextMode)) throw Object.assign(new Error('mode must be one of readonly | write | full'), { code: 'INVALID_MODE' });
        updateConfig({ workspace: { mode: nextMode } }, { persist: true });
        return buildFullStatus();
      },
      setWorkspace: (nextWs) => {
        const real = resolveWorkspaceDirCheck(nextWs);
        const presets = Array.from(new Set([real, ...(config.workspace.presets || [])])).slice(0, 30);
        updateConfig({ workspace: { root: real, presets } }, { persist: true });
        return buildFullStatus();
      },
      setProtection: ({ sandbox, sensitiveFilter }) => {
        const wsPatch = {};
        if (typeof sandbox === 'boolean') wsPatch.sandbox = sandbox;
        if (typeof sensitiveFilter === 'boolean') wsPatch.sensitiveFilter = sensitiveFilter;
        updateConfig({ workspace: wsPatch }, { persist: true });
        return buildFullStatus();
      },
      reconnectTunnel: () => (supervisor ? supervisor.requestReconnect() : false),
      listOAuthClients: () => getActiveOAuth().listClients(),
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
      rotateOwnerToken,
      rotateAdminToken,
      probePublicConnectivity,
      runDiagnostics,
      getLogs: (limit = 150) => logs.slice(-Math.max(1, Math.min(MAX_LOG_ENTRIES, limit))),
      clearLogs: () => { logs.length = 0; return { cleared: true }; },
    },
  });

  // Start Control Plane HTTP server (always loopback-only)
  const panelHost = config.panel.host || '127.0.0.1';
  const configuredPanelPort = config.panel.port;

  panelServer = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${panelHost}:${panelPort || 80}`);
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

  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(formatListenError(err, panelHost, configuredPanelPort, '管理面板'));
    panelServer.once('error', onErr);
    panelServer.listen(configuredPanelPort, panelHost, () => {
      panelServer.removeListener('error', onErr);
      const addr = panelServer.address();
      panelPort = (addr && typeof addr === 'object') ? addr.port : configuredPanelPort;
      panelBaseUrl = `http://${panelHost}:${panelPort}`;
      appliedPanelConfig = JSON.parse(JSON.stringify(config));
      resolve();
    });
  });

  const dashboardUrl = admin.buildPanelUrl(panelBaseUrl);
  pushLog('panel', 'info', `管理后台已启动：${panelBaseUrl}/panel（仅本机回环监听）`);
  syncRuntimeFile();

  if (options.autoStartMcp === true) {
    await startMcp();
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await stopMcp(); } catch (_) { /* ignore */ }
    await new Promise((resolve) => {
      if (!panelServer) { resolve(); return; }
      try { panelServer.close(() => resolve()); } catch (_) { resolve(); return; }
      try { if (typeof panelServer.closeAllConnections === 'function') panelServer.closeAllConnections(); } catch (_) { /* ignore */ }
      setTimeout(resolve, 1500).unref();
    });
    removeRuntimeState(stateDir, process.pid);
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
