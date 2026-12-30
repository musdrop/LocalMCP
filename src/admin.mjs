// LocalMCP — local-only web management panel and admin API.
//
// Security model:
//   - panel + UI assets + API only answer DIRECT loopback requests (loopback socket,
//     loopback Host, and NO forwarding headers). Requests arriving through a proxy
//     or tunnel always receive 404.
//   - every /api/* request requires the admin token in the X-LocalMCP-Admin header
//     (in host mode the token is persisted at <stateDir>/admin-token.txt with 0600
//     permissions and can be rotated at any time from the panel).
//   - POST /api/* must be same-origin (when Origin is present), enforces Sec-Fetch-Site,
//     and never emits CORS headers.
//   - all dynamic values are rendered via textContent / input.value on the client.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MODES } from './tools.mjs';

const ADMIN_HEADER = 'x-localmcp-admin';
const MAX_BODY_BYTES = 256 * 1024;
const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'ui');

const UI_ASSET_MAP = new Map([
  ['/ui/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/ui/api.js', { file: 'api.js', type: 'application/javascript; charset=utf-8' }],
  ['/ui/kernel-form.js', { file: 'kernel-form.js', type: 'application/javascript; charset=utf-8' }],
  ['/ui/mcp-json.js', { file: 'mcp-json.js', type: 'application/javascript; charset=utf-8' }],
  ['/ui/app.js', { file: 'app.js', type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/overview.js', { file: path.join('views', 'overview.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/network.js', { file: path.join('views', 'network.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/workspace.js', { file: path.join('views', 'workspace.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/slots.js', { file: path.join('views', 'slots.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/security.js', { file: path.join('views', 'security.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/oauth.js', { file: path.join('views', 'oauth.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/logs.js', { file: path.join('views', 'logs.js'), type: 'application/javascript; charset=utf-8' }],
  ['/ui/views/settings.js', { file: path.join('views', 'settings.js'), type: 'application/javascript; charset=utf-8' }],
]);

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function writeJson(res, status, body, extra = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
  res.end(payload);
}

function writeEmpty(res, status, extra = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...extra });
  res.end();
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (err) => { if (!aborted) { aborted = true; reject(err); } });
  });
}

async function readJsonBody(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    writeJson(res, (err && err.statusCode) || 400, { ok: false, error: { code: 'BODY_ERROR', message: err.message } });
    return null;
  }
  try {
    const parsed = JSON.parse(raw.trim() || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'Request body must be a JSON object' } });
      return null;
    }
    return parsed;
  } catch (_) {
    writeJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: 'Body must be JSON' } });
    return null;
  }
}

function hostnameOfHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    return close >= 0 ? raw.slice(0, close + 1) : raw;
  }
  const idx = raw.lastIndexOf(':');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/**
 * True only for a direct loopback request that did not pass through any proxy/tunnel.
 */
export function isDirectLoopback(req) {
  const addr = String((req.socket && req.socket.remoteAddress) || '').toLowerCase();
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) return false;
  const h = req.headers || {};
  if (h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-forwarded-proto'] || h['forwarded']
    || h['cf-connecting-ip'] || h['x-real-ip']) return false;
  return isLoopbackHostname(hostnameOfHostHeader(h.host));
}

function isSameOrigin(req) {
  const rawOrigin = req.headers && req.headers.origin;
  if (!rawOrigin) return true;
  let o;
  try { o = new URL(String(rawOrigin)); } catch (_) { return false; }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  const host = String((req.headers && req.headers.host) || '').toLowerCase();
  return o.host.toLowerCase() === host;
}

function fetchSiteIsSafe(req) {
  const s = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
  return !s || s === 'same-origin' || s === 'none';
}

function readAuditTail(tools, stateDir, limit, filters = {}) {
  const file = (tools && tools.auditFile) || (stateDir ? path.join(stateDir, 'mcp-audit.jsonl') : null);
  if (!file) return [];
  try {
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
    const out = [];
    const toolFilter = filters.tool ? String(filters.tool).trim().toLowerCase() : '';
    const okFilter = filters.ok === 'true' ? true : (filters.ok === 'false' ? false : null);
    const slotFilter = filters.slot ? String(filters.slot).trim().toLowerCase() : '';
    const qFilter = filters.q ? String(filters.q).trim().toLowerCase() : '';

    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      let item;
      try { item = JSON.parse(lines[i]); } catch (_) { continue; }
      if (toolFilter && String(item.tool || '').toLowerCase() !== toolFilter) continue;
      if (slotFilter && String(item.slotId || 'main').toLowerCase() !== slotFilter) continue;
      if (okFilter !== null && Boolean(item.ok) !== okFilter) continue;
      if (qFilter) {
        const hay = `${item.tool || ''} ${item.slotId || 'main'} ${item.argsSummary || ''} ${item.errorCode || ''} ${item.errorMessage || ''} ${item.workspace || ''}`.toLowerCase();
        if (!hay.includes(qFilter)) continue;
      }
      out.push(item);
    }
    return out;
  } catch (_) {
    return [];
  }
}

function loadDashboardHtml() {
  const indexFile = path.join(UI_DIR, 'index.html');
  return {
    html: fs.readFileSync(indexFile, 'utf8'),
    csp: "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  };
}

/**
 * Creates the admin panel controller.
 * Supports two modes:
 *   1. Host mode (`options.hostController`): full decoupled control-plane backend
 *      with start/stop/restart MCP, persistent config.json, FRP diagnostics,
 *      granular OAuth client management, logs, and modular multi-view UI.
 *   2. Legacy embedded mode (`options.tools`): single-server backward-compatible
 *      mode used by existing unit tests and programmatic callers.
 */
export function createAdminPanel(options = {}) {
  const { tools, stateDir, ownerToken, version, log = () => {}, hostController = null } = options;
  const getLocalBaseUrl = options.getLocalBaseUrl || (() => '');
  const getTunnelStatus = options.getTunnelStatus || (() => ({ enabled: false, state: 'disabled', ok: false }));
  const reconnect = options.reconnect || (() => false);
  const revokeAllOAuth = options.revokeAllOAuth || (() => null);

  let currentAdminToken = options.adminToken || crypto.randomBytes(24).toString('base64url');

  function setAdminToken(next) {
    if (typeof next === 'string' && next.trim()) currentAdminToken = next.trim();
  }

  function buildPanelUrl(localBaseUrl) {
    return `${localBaseUrl}/panel#token=${currentAdminToken}`;
  }

  function buildStatus() {
    if (hostController) return hostController.getStatus();
    const localBaseUrl = getLocalBaseUrl() || '';
    let tunnel;
    try { tunnel = getTunnelStatus(); } catch (e) { tunnel = { enabled: false, state: 'error', ok: false, lastError: String((e && e.message) || e) }; }
    return {
      version,
      workspaceRoot: tools.root,
      defaultWorkspaceRoot: tools.initialRoot || tools.root,
      stateDir: stateDir ? path.resolve(stateDir) : null,
      ownerToken,
      mode: tools.mode,
      readOnly: tools.mode === 'readonly',
      allowWrite: tools.allowWrite,
      allowShell: tools.allowShell,
      sandboxEnabled: tools.sandboxDisabled !== true,
      sandboxDisabled: tools.sandboxDisabled === true,
      sensitiveFilter: tools.sensitiveFilter !== false,
      allowSensitive: tools.allowSensitive === true,
      stateDirProtected: tools.allowSensitive !== true,
      tools: tools.listTools().map((t) => t.name),
      localBaseUrl,
      localMcpUrl: localBaseUrl ? `${localBaseUrl}/mcp` : null,
      oauthDiscoveryUrl: localBaseUrl ? `${localBaseUrl}/.well-known/oauth-protected-resource` : null,
      auditFile: tools.auditFile || null,
      tunnel: tunnel || { enabled: false, state: 'disabled', ok: false },
    };
  }

  const PANEL_PATHS = new Set(['/', '/panel', '/panel/']);
  const API_PATHS = new Set([
    '/api/status',
    '/api/audit',
    '/api/mode',
    '/api/workspace',
    '/api/protection',
    '/api/tunnel/reconnect',
    '/api/tunnel/reconnect/',
    '/api/oauth/revoke-all',
    '/api/oauth/revoke-all/',
    // Host / control-plane endpoints
    '/api/mcp/start',
    '/api/mcp/stop',
    '/api/mcp/restart',
    '/api/mcp/pause',
    '/api/mcp/resume',
    '/api/mcp/kill-switch',
    '/api/kernel/test',
    '/api/kernel/refresh',
    '/api/slots/refresh',
    '/api/slots/reload',
    '/api/dsh/detect',
    '/api/activity/abort',
    '/api/events',
    '/api/approvals',
    '/api/approvals/resolve',
    '/api/config',
    '/api/config/import',
    '/api/config/export',
    '/api/config/reset',
    '/api/frp/config',
    '/api/publishing/probe',
    '/api/diagnostics',
    '/api/oauth/clients',
    '/api/oauth/client-mode',
    '/api/oauth/pending',
    '/api/oauth/pending/resolve',
    '/api/oauth/revoke-client',
    '/api/audit/output',
    '/api/snapshots',
    '/api/snapshots/restore',
    '/api/fs/dirs',
    '/api/starter-prompt',
    '/api/host/shutdown',
    '/api/tokens/rotate-owner',
    '/api/tokens/rotate-admin',
    '/api/logs',
    '/api/logs/clear',
  ]);

  function requireHost(res) {
    if (!hostController) {
      writeJson(res, 501, { ok: false, error: { code: 'HOST_MODE_REQUIRED', message: '该接口需要以独立管理后台模式启动 LocalMCP。' } });
      return false;
    }
    return true;
  }

  function requireMethod(req, res, expected) {
    if ((req.method || 'GET').toUpperCase() !== expected) {
      writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `Use ${expected}` } }, { Allow: expected });
      return false;
    }
    return true;
  }

  async function handle(req, res, urlObj, method) {
    const pathname = urlObj.pathname;
    const isPanel = PANEL_PATHS.has(pathname);
    const isUiAsset = pathname.startsWith('/ui/');
    const isFavicon = pathname === '/favicon.ico';
    const isApi = API_PATHS.has(pathname) || pathname.startsWith('/api/');
    if (!isPanel && !isUiAsset && !isFavicon && !isApi) return false;

    // Never expose admin surface through a tunnel / reverse proxy or from non-loopback.
    if (!isDirectLoopback(req)) {
      writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
      return true;
    }

    if (isFavicon) { writeEmpty(res, 204); return true; }

    if (isPanel) {
      if (!requireMethod(req, res, 'GET')) return true;
      const page = loadDashboardHtml();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(page.html, 'utf8'),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': page.csp,
      });
      res.end(page.html);
      return true;
    }

    if (isUiAsset) {
      if (!requireMethod(req, res, 'GET')) return true;
      const asset = UI_ASSET_MAP.get(pathname);
      if (!asset) {
        writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Asset not found' } });
        return true;
      }
      const absFile = path.join(UI_DIR, asset.file);
      let content;
      try {
        content = fs.readFileSync(absFile);
      } catch (_) {
        writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Asset missing on disk' } });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(content);
      return true;
    }

    // ---- /api/* ----
    if (!API_PATHS.has(pathname)) {
      writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown admin endpoint' } });
      return true;
    }

    if (method === 'OPTIONS') {
      writeJson(res, 403, { ok: false, error: { code: 'CORS_NOT_SUPPORTED', message: 'Cross-origin admin calls are not allowed' } });
      return true;
    }

    const supplied = req.headers && req.headers[ADMIN_HEADER];
    if (!safeTokenEqual(typeof supplied === 'string' ? supplied.trim() : '', currentAdminToken)) {
      writeJson(res, 401, { ok: false, error: { code: 'ADMIN_TOKEN_REQUIRED', message: 'Missing or invalid local admin token' } });
      return true;
    }

    if (method === 'POST' && (!isSameOrigin(req) || !fetchSiteIsSafe(req))) {
      writeJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin admin POST rejected' } });
      return true;
    }

    // ---- Status & Audit ----
    if (pathname === '/api/status') {
      if (!requireMethod(req, res, 'GET')) return true;
      writeJson(res, 200, { ok: true, data: buildStatus() });
      return true;
    }

    if (pathname === '/api/audit') {
      if (!requireMethod(req, res, 'GET')) return true;
      const rawLimit = Number(urlObj.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 50;
      const entries = readAuditTail(tools, stateDir, limit, {
        tool: urlObj.searchParams.get('tool') || '',
        ok: urlObj.searchParams.get('ok') || '',
        slot: urlObj.searchParams.get('slot') || '',
        q: urlObj.searchParams.get('q') || '',
      });
      writeJson(res, 200, { ok: true, data: { entries, count: entries.length } });
      return true;
    }

    if (pathname === '/api/events') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      const send = (event, data) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch (_) { /* ignore */ }
      };
      send('status', hostController.getStatus());
      const unsubscribe = hostController.subscribeEvents((type, payload) => send(type, payload));
      const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        try { res.write(': ping\n\n'); } catch (_) { /* ignore */ }
      }, 20000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      return true;
    }

    if (pathname === '/api/audit/output') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      const id = (urlObj.searchParams.get('id') || '').trim();
      const stream = (urlObj.searchParams.get('stream') || 'stdout').trim();
      try {
        const data = hostController.getAuditCommandOutput(id, stream);
        writeJson(res, 200, { ok: true, data });
      } catch (err) {
        writeJson(res, 404, { ok: false, error: { code: (err && err.code) || 'OUTPUT_NOT_FOUND', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/snapshots') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      const rawLimit = Number(urlObj.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.trunc(rawLimit)) : 50;
      const snapshots = hostController.listSnapshots(limit);
      writeJson(res, 200, { ok: true, data: { snapshots, count: snapshots.length } });
      return true;
    }

    if (pathname === '/api/snapshots/restore') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const snapshotId = typeof body.snapshotId === 'string' ? body.snapshotId.trim() : '';
      if (!snapshotId) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.snapshotId is required' } });
        return true;
      }
      try {
        const data = hostController.restoreSnapshot(snapshotId, { force: body.force === true });
        writeJson(res, 200, { ok: true, data });
      } catch (err) {
        const status = err && err.code === 'SNAPSHOT_CONFLICT' ? 409 : 400;
        writeJson(res, status, {
          ok: false,
          error: {
            code: (err && err.code) || 'SNAPSHOT_RESTORE_FAILED',
            message: (err && err.message) || String(err),
            ...(err && err.conflicts ? { conflicts: err.conflicts } : {}),
          },
        });
      }
      return true;
    }

    if (pathname === '/api/fs/dirs') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      const target = urlObj.searchParams.get('path') || '';
      try {
        const data = hostController.browseLocalDirs(target);
        writeJson(res, 200, { ok: true, data });
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: (err && err.code) || 'DIR_BROWSE_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/starter-prompt') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      writeJson(res, 200, { ok: true, data: hostController.buildStarterPrompt() });
      return true;
    }

    if (pathname === '/api/approvals') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      const items = hostController.listPendingApprovals();
      writeJson(res, 200, { ok: true, data: { approvals: items, count: items.length } });
      return true;
    }

    if (pathname === '/api/approvals/resolve') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const result = hostController.resolveToolApproval(body.id, { decision: body.decision, reason: body.reason });
      if (!result.ok) {
        writeJson(res, 404, { ok: false, error: { code: result.code || 'APPROVAL_NOT_FOUND', message: result.message || 'Not found' } });
        return true;
      }
      writeJson(res, 200, { ok: true, data: result });
      return true;
    }

    if (pathname === '/api/activity/abort') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (typeof body.auditId !== 'string' || !body.auditId.trim()) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.auditId is required' } });
        return true;
      }
      writeJson(res, 200, { ok: true, data: hostController.abortCall(body.auditId.trim()) });
      return true;
    }

    if (pathname === '/api/host/shutdown') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      writeJson(res, 200, { ok: true, data: hostController.requestShutdown() });
      return true;
    }

    // ---- MCP Lifecycle ----
    if (pathname === '/api/mcp/start') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const mcp = await hostController.startMcp();
        writeJson(res, 200, { ok: true, data: { mcp, status: hostController.getStatus() } });
      } catch (err) {
        writeJson(res, 409, { ok: false, error: { code: (err && err.code) || 'MCP_START_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/mcp/stop') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const mcp = await hostController.stopMcp();
        writeJson(res, 200, { ok: true, data: { mcp, status: hostController.getStatus() } });
      } catch (err) {
        writeJson(res, 500, { ok: false, error: { code: 'MCP_STOP_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/mcp/restart') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const mcp = await hostController.restartMcp();
        writeJson(res, 200, { ok: true, data: { mcp, status: hostController.getStatus() } });
      } catch (err) {
        writeJson(res, 409, { ok: false, error: { code: (err && err.code) || 'MCP_RESTART_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/kernel/test') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      try {
        const report = await hostController.testKernel(body.kernel || null);
        writeJson(res, 200, { ok: true, data: report });
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: (err && err.code) || 'KERNEL_TEST_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/kernel/refresh') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const result = await hostController.refreshKernelTools();
        writeJson(res, 200, { ok: true, data: result });
      } catch (err) {
        writeJson(res, 409, { ok: false, error: { code: (err && err.code) || 'KERNEL_REFRESH_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/slots/reload') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (body.configPath !== hostController.getConfig().configPath) {
        writeJson(res, 409, { ok: false, error: { code: 'CONFIG_MISMATCH', message: '运行中的实例使用另一份配置' } });
        return true;
      }
      try {
        hostController.reloadSlots();
        writeJson(res, 200, { ok: true });
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: err.code || 'INVALID_CONFIG', message: err.message } });
      }
      return true;
    }

    if (pathname === '/api/slots/refresh') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      try {
        const result = await hostController.refreshSlotTools(body.slotId);
        writeJson(res, 200, { ok: true, data: result });
      } catch (err) {
        writeJson(res, 409, { ok: false, error: { code: (err && err.code) || 'SLOT_REFRESH_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/dsh/detect') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      try {
        const report = await hostController.detectDshBridge();
        writeJson(res, 200, { ok: true, data: report });
      } catch (err) {
        writeJson(res, 500, { ok: false, error: { code: 'DSH_DETECT_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/mcp/pause') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const status = hostController.pauseMcp();
        writeJson(res, 200, { ok: true, data: { paused: true, status } });
      } catch (err) {
        writeJson(res, 409, { ok: false, error: { code: (err && err.code) || 'PAUSE_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/mcp/resume') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const status = hostController.resumeMcp();
        writeJson(res, 200, { ok: true, data: { paused: false, status } });
      } catch (err) {
        writeJson(res, 409, { ok: false, error: { code: (err && err.code) || 'RESUME_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/mcp/kill-switch') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      const result = hostController.killSwitch();
      writeJson(res, 200, { ok: true, data: result });
      return true;
    }

    // ---- Persistent Config ----
    if (pathname === '/api/config') {
      if (!requireHost(res)) return true;
      if (method === 'GET') {
        writeJson(res, 200, { ok: true, data: hostController.getConfig() });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        try {
          const result = hostController.updateConfig(body);
          writeJson(res, 200, { ok: true, data: { ...result, status: hostController.getStatus() } });
        } catch (err) {
          writeJson(res, 400, { ok: false, error: { code: (err && err.code) || 'INVALID_CONFIG', message: (err && err.message) || String(err) } });
        }
        return true;
      }
      writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET or POST' } }, { Allow: 'GET, POST' });
      return true;
    }

    if (pathname === '/api/config/import') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      try {
        const payload = (body.config && typeof body.config === 'object') ? body.config : body;
        const result = hostController.replaceConfig(payload);
        writeJson(res, 200, { ok: true, data: { ...result, status: hostController.getStatus() } });
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: (err && err.code) || 'INVALID_CONFIG', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/config/export') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      writeJson(res, 200, { ok: true, data: { config: hostController.exportConfig() } });
      return true;
    }

    if (pathname === '/api/config/reset') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      try {
        const result = hostController.resetConfig();
        writeJson(res, 200, { ok: true, data: { ...result, status: hostController.getStatus() } });
      } catch (err) {
        writeJson(res, 500, { ok: false, error: { code: 'CONFIG_RESET_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/frp/config') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      writeJson(res, 200, { ok: true, data: { toml: hostController.getFrpcToml() } });
      return true;
    }

    if (pathname === '/api/publishing/probe') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      try {
        const report = await hostController.probePublicConnectivity(typeof body.url === 'string' ? body.url : '');
        writeJson(res, 200, { ok: true, data: report });
      } catch (err) {
        writeJson(res, 500, { ok: false, error: { code: 'PROBE_FAILED', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/diagnostics') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      writeJson(res, 200, { ok: true, data: hostController.runDiagnostics() });
      return true;
    }

    // ---- Logs ----
    if (pathname === '/api/logs') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      const rawLimit = Number(urlObj.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(300, Math.max(1, Math.trunc(rawLimit))) : 150;
      const source = String(urlObj.searchParams.get('source') || '').trim().toLowerCase();
      let entries = hostController.getLogs(limit);
      if (source) entries = entries.filter((e) => String(e.source || '').toLowerCase() === source);
      writeJson(res, 200, { ok: true, data: { entries, count: entries.length } });
      return true;
    }

    if (pathname === '/api/logs/clear') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      writeJson(res, 200, { ok: true, data: hostController.clearLogs() });
      return true;
    }

    // ---- OAuth & Tokens ----
    if (pathname === '/api/oauth/clients') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      writeJson(res, 200, { ok: true, data: hostController.listOAuthClients() });
      return true;
    }

    if (pathname === '/api/oauth/client-mode') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (typeof body.clientId !== 'string' || !body.clientId.trim()) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.clientId is required' } });
        return true;
      }
      try {
        const result = hostController.setOAuthClientMaxMode(body.clientId.trim(), body.maxMode);
        writeJson(res, 200, { ok: true, data: result });
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: (err && err.code) || 'INVALID_MODE', message: (err && err.message) || String(err) } });
      }
      return true;
    }

    if (pathname === '/api/oauth/pending') {
      if (!requireMethod(req, res, 'GET') || !requireHost(res)) return true;
      const pending = hostController.listPendingOAuth();
      writeJson(res, 200, { ok: true, data: { pending, count: pending.length } });
      return true;
    }

    if (pathname === '/api/oauth/pending/resolve') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const result = hostController.resolvePendingOAuth(body.nonce, body.decision);
      if (!result.ok) {
        writeJson(res, 400, { ok: false, error: { code: result.code || 'OAUTH_RESOLVE_FAILED', message: result.message || 'Failed' } });
        return true;
      }
      writeJson(res, 200, { ok: true, data: result });
      return true;
    }

    if (pathname === '/api/oauth/revoke-client') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (typeof body.clientId !== 'string' || !body.clientId.trim()) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.clientId is required' } });
        return true;
      }
      const result = hostController.revokeOAuthClient(body.clientId.trim());
      writeJson(res, 200, { ok: true, data: result });
      return true;
    }

    if (pathname === '/api/oauth/revoke-all' || pathname === '/api/oauth/revoke-all/') {
      if (!requireMethod(req, res, 'POST')) return true;
      try { await readBody(req); } catch (_) { /* body ignored */ }
      let counts = null;
      try {
        counts = hostController ? hostController.revokeAllOAuth() : revokeAllOAuth();
      } catch (e) {
        writeJson(res, 500, { ok: false, error: { code: 'OAUTH_REVOKE_FAILED', message: String((e && e.message) || e) } });
        return true;
      }
      if (!counts) {
        writeJson(res, 409, { ok: false, error: { code: 'OAUTH_REVOKE_UNAVAILABLE', message: 'OAuth manager is not available' } });
        return true;
      }
      log('[admin] all OAuth clients and tokens revoked');
      writeJson(res, 200, { ok: true, data: { revoked: counts } });
      return true;
    }

    if (pathname === '/api/tokens/rotate-owner') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const result = hostController.rotateOwnerToken({ revokeOAuth: body.revokeOAuth === true });
      writeJson(res, 200, { ok: true, data: result });
      return true;
    }

    if (pathname === '/api/tokens/rotate-admin') {
      if (!requireMethod(req, res, 'POST') || !requireHost(res)) return true;
      try { await readBody(req); } catch (_) { /* ignore */ }
      const result = hostController.rotateAdminToken();
      writeJson(res, 200, { ok: true, data: result });
      return true;
    }

    // ---- Quick controls (compatible with both host and legacy modes) ----
    if (pathname === '/api/mode') {
      if (!requireMethod(req, res, 'POST')) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (typeof body.mode !== 'string') {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.mode must be one of readonly | write | full' } });
        return true;
      }
      const next = body.mode.trim().toLowerCase();
      if (!MODES.includes(next)) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_MODE', message: 'mode must be one of readonly | write | full' } });
        return true;
      }
      if (hostController) {
        const st = hostController.setMode(next, { ttlMinutes: body.ttlMinutes });
        writeJson(res, 200, {
          ok: true,
          data: {
            mode: st.mode,
            readOnly: st.readOnly,
            allowWrite: st.allowWrite,
            allowShell: st.allowShell,
            elevationExpiresAt: st.elevationExpiresAt || null,
            tools: st.tools,
          },
        });
        return true;
      }
      const prev = tools.mode;
      tools.setMode(next);
      log(`[admin] permission mode changed: ${prev} -> ${next}`);
      writeJson(res, 200, {
        ok: true,
        data: {
          mode: tools.mode,
          readOnly: tools.mode === 'readonly',
          allowWrite: tools.allowWrite,
          allowShell: tools.allowShell,
          tools: tools.listTools().map((t) => t.name),
        },
      });
      return true;
    }

    if (pathname === '/api/workspace') {
      if (!requireMethod(req, res, 'POST')) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      if (typeof body.workspace !== 'string' || !body.workspace.trim()) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.workspace must be a non-empty absolute directory path' } });
        return true;
      }
      if (hostController) {
        const prev = hostController.getStatus().workspaceRoot;
        try {
          const st = hostController.setWorkspace(body.workspace);
          writeJson(res, 200, {
            ok: true,
            data: {
              workspaceRoot: st.workspaceRoot,
              previousWorkspaceRoot: prev,
              defaultWorkspaceRoot: st.defaultWorkspaceRoot,
              mode: st.mode,
              tools: st.tools,
            },
          });
        } catch (err) {
          writeJson(res, 400, { ok: false, error: { code: (err && (err.toolCode || err.code)) || 'INVALID_WORKSPACE', message: (err && err.message) || 'Invalid workspace' } });
        }
        return true;
      }
      const prev = tools.root;
      try {
        tools.setWorkspace(body.workspace);
      } catch (err) {
        writeJson(res, 400, { ok: false, error: { code: (err && (err.toolCode || err.code)) || 'INVALID_WORKSPACE', message: (err && err.message) || 'Invalid workspace' } });
        return true;
      }
      log(`[admin] workspace changed: ${prev} -> ${tools.root}`);
      writeJson(res, 200, {
        ok: true,
        data: {
          workspaceRoot: tools.root,
          previousWorkspaceRoot: prev,
          defaultWorkspaceRoot: tools.initialRoot || tools.root,
          mode: tools.mode,
          tools: tools.listTools().map((t) => t.name),
        },
      });
      return true;
    }

    if (pathname === '/api/protection') {
      if (!requireMethod(req, res, 'POST')) return true;
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const hasSandbox = typeof body.sandbox === 'boolean';
      const hasSensitive = typeof body.sensitiveFilter === 'boolean';
      if (!hasSandbox && !hasSensitive) {
        writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.sandbox and/or body.sensitiveFilter must be boolean (true = protection on)' } });
        return true;
      }
      if ('sandbox' in body && !hasSandbox) { writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.sandbox must be boolean' } }); return true; }
      if ('sensitiveFilter' in body && !hasSensitive) { writeJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'body.sensitiveFilter must be boolean' } }); return true; }
      if (hostController) {
        const st = hostController.setProtection({
          sandbox: hasSandbox ? body.sandbox : undefined,
          sensitiveFilter: hasSensitive ? body.sensitiveFilter : undefined,
          ttlMinutes: body.ttlMinutes,
        });
        writeJson(res, 200, {
          ok: true,
          data: {
            sandboxEnabled: st.sandboxEnabled,
            sandboxDisabled: st.sandboxDisabled,
            sensitiveFilter: st.sensitiveFilter,
            allowSensitive: st.allowSensitive,
            stateDirProtected: st.stateDirProtected,
            elevationExpiresAt: st.elevationExpiresAt || null,
            mode: st.mode,
            tools: st.tools,
          },
        });
        return true;
      }
      if (typeof tools.setSandboxDisabled !== 'function' || typeof tools.setAllowSensitive !== 'function') {
        writeJson(res, 409, { ok: false, error: { code: 'PROTECTION_TOGGLE_UNAVAILABLE', message: 'Tool executor does not support runtime protection toggles' } });
        return true;
      }
      if (hasSandbox) tools.setSandboxDisabled(body.sandbox === false);
      if (hasSensitive) tools.setAllowSensitive(body.sensitiveFilter === false);
      log(`[admin] protection settings changed: sandboxEnabled=${tools.sandboxDisabled !== true}, sensitiveFilter=${tools.sensitiveFilter !== false}`);
      writeJson(res, 200, {
        ok: true,
        data: {
          sandboxEnabled: tools.sandboxDisabled !== true,
          sandboxDisabled: tools.sandboxDisabled === true,
          sensitiveFilter: tools.sensitiveFilter !== false,
          allowSensitive: tools.allowSensitive === true,
          stateDirProtected: tools.allowSensitive !== true,
          mode: tools.mode,
          tools: tools.listTools().map((t) => t.name),
        },
      });
      return true;
    }

    if (pathname === '/api/tunnel/reconnect' || pathname === '/api/tunnel/reconnect/') {
      if (!requireMethod(req, res, 'POST')) return true;
      try { await readBody(req); } catch (_) { /* body ignored */ }
      let accepted = false;
      try {
        accepted = (hostController ? hostController.reconnectTunnel() : reconnect()) === true;
      } catch (e) {
        writeJson(res, 500, { ok: false, error: { code: 'RECONNECT_FAILED', message: String((e && e.message) || e) } });
        return true;
      }
      if (!accepted) {
        writeJson(res, 409, { ok: false, error: { code: 'TUNNEL_DISABLED', message: 'Automatic tunnel is disabled (--no-tunnel / external FRP) or the supervisor has not started' } });
        return true;
      }
      log('[admin] manual tunnel reconnect requested');
      const tunnelSnap = hostController ? hostController.getStatus().tunnel : getTunnelStatus();
      writeJson(res, 202, { ok: true, data: { requested: true, tunnel: tunnelSnap } });
      return true;
    }

    writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown admin endpoint' } });
    return true;
  }

  return {
    get adminToken() { return currentAdminToken; },
    setAdminToken,
    handle,
    buildPanelUrl,
    buildStatus,
  };
}
