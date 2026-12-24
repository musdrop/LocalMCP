// LocalMCP application bootstrap: HTTP MCP server + local admin panel + supervised tunnel.

import fs from 'node:fs';
import path from 'node:path';

import { createWorkspaceServer, defaultStateDir, loadOrCreateOwnerToken, VERSION } from './server.mjs';
import { TunnelSupervisor } from './supervisor.mjs';
import { createWorkspaceTools, MODES } from './tools.mjs';
import { createAdminPanel } from './admin.mjs';
import { writeRuntimeState, removeRuntimeState, runtimeStatePath } from './runtime.mjs';
import { startLocalMcpHost } from './host.mjs';

export { VERSION, defaultStateDir, startLocalMcpHost };

export function resolveMode({ mode, allowWrite = false, allowShell = false } = {}) {
  if (mode !== undefined && mode !== null && mode !== '') {
    const m = String(mode).trim().toLowerCase();
    if (!MODES.includes(m)) throw new Error(`Invalid mode: ${mode} (expected ${MODES.join(' | ')})`);
    return m;
  }
  if (allowShell) return 'full'; // shell can mutate files anyway
  if (allowWrite) return 'write';
  return 'readonly';
}

/**
 * Starts the workspace MCP server, the local admin panel and (by default) a
 * supervised automatic HTTPS tunnel with retry / reconnect.
 *
 * tunnel option:
 *   'auto' (default)  Cloudflare Quick Tunnel, falling back to localhost.run SSH;
 *                     retried with exponential backoff and auto-reconnected
 *   'quick'           Cloudflare Quick Tunnel only
 *   'named'           Cloudflare Named Tunnel (requires tunnelToken, optional publicUrl)
 *   'ssh'             localhost.run over SSH only
 *   'none' / false    local only
 *
 * Returns { info, tunnel, stateDir, dashboardUrl, server, tools, supervisor, admin,
 *           getTunnelStatus, reconnectTunnel, close }.
 */
export async function startLocalMcp(options = {}) {
  const log = options.log || (() => {});
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  fs.mkdirSync(stateDir, { recursive: true });

  const mode = resolveMode(options);
  const authEnabled = options.noAuth !== true;
  const ownerToken = authEnabled ? (options.ownerToken || loadOrCreateOwnerToken(stateDir)) : '';

  const tools = options.tools || createWorkspaceTools({
    workspaceDir: options.workspaceDir || process.cwd(),
    mode,
    stateDir,
    log,
    allowSensitive: options.allowSensitive === true,
    sandbox: options.sandbox !== false,
  });

  let localBaseUrl = '';
  let supervisor = null;
  let serverRef = null;

  const requestedTunnel = options.tunnel === undefined ? 'auto' : options.tunnel;
  const wantTunnel = requestedTunnel !== false && requestedTunnel !== 'none' && requestedTunnel !== 'off';
  const tunnelToken = options.tunnelToken || process.env.LOCALMCP_TUNNEL_TOKEN || '';
  const publicUrl = options.publicUrl || process.env.LOCALMCP_PUBLIC_URL || '';
  const tunnelMode = requestedTunnel === true ? 'auto' : String(requestedTunnel).toLowerCase();

  const getTunnelStatus = () => {
    if (supervisor) return supervisor.getStatus();
    return {
      enabled: false,
      state: 'disabled',
      ok: false,
      skipped: true,
      provider: null,
      mode: null,
      publicBaseUrl: null,
      publicMcpUrl: null,
      protectedResourceUrl: null,
      recentLogs: [],
    };
  };

  // The admin panel reads the live workspace root / mode from `tools`, so both
  // setMode() and setWorkspace() are reflected immediately.
  const admin = options.admin === false ? null : createAdminPanel({
    tools,
    stateDir,
    ownerToken,
    version: VERSION,
    getLocalBaseUrl: () => localBaseUrl,
    getTunnelStatus,
    reconnect: () => (supervisor ? supervisor.requestReconnect() : false),
    revokeAllOAuth: () => (serverRef ? serverRef.oauth.revokeAll() : null),
    log,
  });

  const server = createWorkspaceServer({
    host: options.host || '127.0.0.1',
    port: options.port !== undefined ? options.port : 0,
    stateDir,
    workspaceDir: tools.root,
    mode,
    log,
    ownerToken,
    noAuth: options.noAuth === true,
    tools,
    admin,
  });

  const info = await server.start();
  serverRef = server;
  localBaseUrl = info.baseUrl;
  const dashboardUrl = admin ? admin.buildPanelUrl(localBaseUrl) : null;
  const runtimeFile = runtimeStatePath(stateDir);
  if (admin) {
    try {
      writeRuntimeState(stateDir, {
        pid: process.pid,
        port: info.port,
        baseUrl: info.baseUrl,
        adminToken: admin.adminToken,
        startedAt: Date.now(),
        version: VERSION,
      });
    } catch (e) {
      log('[runtime] failed to write runtime.json:', String((e && e.message) || e));
    }
  }

  if (wantTunnel) {
    supervisor = new TunnelSupervisor({
      stateDir,
      log,
      targetPort: info.port,
      mcpToken: info.ownerToken || '',
      tunnelMode,
      tunnelToken,
      publicUrl,
      autoDownload: options.autoDownload !== false,
      sshBin: options.sshBin,
      baseRetryMs: options.baseRetryMs,
      maxRetryMs: options.maxRetryMs,
      monitorIntervalMs: options.monitorIntervalMs,
      createCloudflaredManager: options.createCloudflaredManager,
      createSshManager: options.createSshManager,
    });
    await supervisor.startInitial();
  }

  const tunnelSnapshot = getTunnelStatus();

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { if (supervisor) await supervisor.stop(); } catch (_) { /* ignore */ }
    await server.close();
    removeRuntimeState(stateDir, process.pid);
  }

  return {
    info: { ...info, ownerToken: authEnabled ? info.ownerToken : null, dashboardUrl },
    tunnel: tunnelSnapshot,
    stateDir,
    server,
    tools,
    supervisor,
    admin,
    dashboardUrl,
    runtimeFile,
    getTunnelStatus,
    reconnectTunnel: () => (supervisor ? supervisor.requestReconnect() : false),
    close,
  };
}
