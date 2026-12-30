// LocalMCP - Streamable HTTP Workspace MCP server.
// Adapted from gemini-bridge remote-mcp/server.mjs (MIT, Copyright (c) 2026 startGalway).
//
// Routes:
//   GET  /health                            unauthenticated, no host paths
//   *    /.well-known/* , /oauth/*          OAuth 2.0 (DCR, consent, token, refresh)
//   POST /mcp                               JSON-RPC 2.0 (MCP), OAuth/Bearer protected
//   GET  /mcp                               transport metadata (or 405 for SSE probes)
//   DELETE /mcp                             session cleanup
//
// No wildcard CORS. OAuth consent uses the Owner Token or local admin approval.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createHttpServer } from './reliability.mjs';
import os from 'node:os';
import path from 'node:path';

import { createOAuthManager, getRequestOrigin } from './oauth.mjs';
import { createWorkspaceTools } from './tools.mjs';
import { VERSION } from './version.mjs';

export { VERSION };
export const PROTOCOL_VERSION = '2024-11-05';
export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const SUPPORTED_MODERN_VERSIONS = [MODERN_PROTOCOL_VERSION];
export const SERVER_INFO = {
  name: 'LocalMCP',
  title: 'LocalMCP',
  version: VERSION,
};

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4MB
const MAX_SESSIONS = 500;
const SECRET_MCP_PATH_RE = /^\/s\/([^/]+)\/mcp\/?$/;
const SLOT_MCP_PATH_RE = /^\/r\/([^/]+)\/mcp\/?$/;
const SECRET_SLOT_MCP_PATH_RE = /^\/s\/([^/]+)\/r\/([^/]+)\/mcp\/?$/;

export function defaultStateDir() {
  return process.env.LOCALMCP_HOME
    ? path.resolve(process.env.LOCALMCP_HOME)
    : path.join(os.homedir(), '.localmcp');
}

/**
 * Loads or creates the persistent Owner Token (<stateDir>/owner-token.txt).
 */
export function loadOrCreateOwnerToken(stateDir) {
  const dir = path.resolve(stateDir);
  const filePath = path.join(dir, 'owner-token.txt');
  try {
    if (fs.existsSync(filePath)) {
      const existing = fs.readFileSync(filePath, 'utf8').trim();
      if (/^[a-f0-9]{32,}$/i.test(existing)) return existing;
    }
  } catch (_) { /* regenerate below */ }

  const token = crypto.randomBytes(24).toString('hex'); // 192-bit hex token
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, token + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, filePath);
  } catch (_) {
    try { fs.writeFileSync(filePath, token + '\n', { encoding: 'utf8', mode: 0o600 }); } catch (__) { /* ignore */ }
  }
  return token;
}

export function rotateOwnerToken(stateDir) {
  const dir = path.resolve(stateDir);
  const filePath = path.join(dir, 'owner-token.txt');
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, token + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, filePath);
  } catch (_) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (__) { /* ignore */ }
    fs.writeFileSync(filePath, token + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  return token;
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function writeJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function writeEmpty(res, statusCode, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end();
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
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
    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return '';
  const m = auth.match(/^\s*Bearer\s+(.+?)\s*$/i);
  return m ? m[1] : '';
}

function toolTextResult(data, isError = false, modern = false) {
  if (!isError && data && typeof data === 'object' && Array.isArray(data.__mcpContent)) {
    const res = {
      content: data.__mcpContent.map((block) => ({ ...block })),
    };
    if (modern) res.resultType = 'complete';
    return res;
  }
  const res = {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
  if (isError) res.isError = true;
  if (modern) res.resultType = 'complete';
  return res;
}

function buildServerInstructions(tools, caller = null) {
  if (typeof tools.buildInstructions === 'function') {
    return tools.buildInstructions(caller);
  }
  const root = tools.root;
  const effTools = tools.listTools(caller).map((t) => t.name);
  const plat = process.platform === 'win32'
    ? 'Windows (win32; run_command executes via cmd.exe)'
    : (process.platform === 'darwin' ? 'macOS (darwin; run_command executes via sh)' : 'Linux (run_command executes via sh)');
  const lines = [
    `LocalMCP server connected to "${path.basename(root) || root}" (workspace root: ${root}; ${plat}).`,
    `Current mode: ${tools.mode}. Active tools (${effTools.length}): ${effTools.join(', ')}.`,
    'Best practices for Web AI:',
    '- Use read_many_files to read multiple files in one round-trip instead of repeated read_file calls.',
    '- Use git_inspect for read-only git status/diff/log/show without needing shell mode.',
    '- Use read_media to inspect local screenshots/images (.png/.jpg/.webp/.gif/.svg).',
    '- Pass sha256 from read_file/get_file_info as expectedSha256 before writing; use edit_file edits[] or apply_patch (supports create/replace/delete/move and multi-hunk edits) for multi-step changes.',
    '- If run_command output is truncated, call read_command_output with the returned outputId.',
  ];
  // Optional workspace hint file (.localmcp.md or AGENTS.md), capped at 1500 chars.
  for (const hintName of ['.localmcp.md', 'AGENTS.md']) {
    try {
      const hintPath = path.join(root, hintName);
      const st = fs.statSync(hintPath);
      if (st.isFile() && st.size > 0 && st.size <= 32 * 1024) {
        const raw = fs.readFileSync(hintPath, 'utf8').trim();
        if (raw) {
          lines.push('', `Workspace guide (${hintName}):`, raw.length > 1500 ? raw.slice(0, 1500) + '\n... [truncated]' : raw);
          break;
        }
      }
    } catch (_) { /* optional */ }
  }
  return lines.join('\n');
}

/**
 * Creates the Streamable HTTP Workspace MCP server (not yet listening).
 */
export function createWorkspaceServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const configuredPort = Number.isFinite(Number(options.port)) ? Number(options.port) : 0;
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const noAuth = options.noAuth === true;
  const authEnabled = !noAuth;
  let ownerToken = authEnabled
    ? (options.ownerToken || loadOrCreateOwnerToken(stateDir))
    : '';
  const maxBodyBytes = Number.isFinite(Number(options.maxBodyBytes)) && Number(options.maxBodyBytes) >= 64 * 1024
    ? Math.trunc(Number(options.maxBodyBytes))
    : MAX_BODY_BYTES;
  const maxSessions = Number.isFinite(Number(options.maxSessions)) && Number(options.maxSessions) >= 10
    ? Math.trunc(Number(options.maxSessions))
    : MAX_SESSIONS;

  let activePort = configuredPort;

  const tools = options.tools || createWorkspaceTools({
    workspaceDir: options.workspaceDir || process.cwd(),
    mode: options.mode || 'readonly',
    stateDir,
    log: options.log || (() => {}),
  });
  const resolveSlotTools = typeof options.resolveSlotTools === 'function' ? options.resolveSlotTools : null;
  const getSlotCount = typeof options.getSlotCount === 'function' ? options.getSlotCount : () => 0;
  const admin = options.admin || null;

  const oauth = createOAuthManager({
    stateDir,
    host,
    getPort: () => activePort,
    corsHeaders: {},
    expectedToken: ownerToken,
    authEnabled,
    publicBaseUrl: options.publicBaseUrl || '',
    forcePublicOrigin: options.forcePublicOrigin === true,
    accessTokenTtlSec: options.oauthConfig && options.oauthConfig.accessTokenTtlSec,
    refreshTokenTtlSec: options.oauthConfig && options.oauthConfig.refreshTokenTtlSec,
    authCodeTtlSec: options.oauthConfig && options.oauthConfig.authCodeTtlSec,
    onPendingChange: options.onOAuthPendingChange || null,
  });

  const sessions = new Map();
  const lastSeenEpochByCaller = new Map();
  let paused = options.paused === true;

  function resolveServerInfo(targetTools = tools) {
    if (targetTools && typeof targetTools.getServerInfo === 'function') {
      const info = targetTools.getServerInfo();
      if (info && info.name) return info;
    }
    return SERVER_INFO;
  }

  function createSession(targetTools = tools, slotId = null) {
    if (sessions.size >= maxSessions) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) sessions.delete(oldestKey);
    }
    const id = crypto.randomUUID();
    sessions.set(id, { createdAt: Date.now(), slotId: slotId || null, workspaceEpoch: (targetTools && targetTools.workspaceEpoch) || 1 });
    return id;
  }

  function resolveAuth(req, urlObj, routeType, pathToken) {
    if (!authEnabled) return { ok: true, type: 'anonymous', clientId: null, clientName: 'Anonymous (no-auth)', maxMode: null };
    if (routeType === 'secret') {
      return safeTokenEqual(pathToken, ownerToken)
        ? { ok: true, type: 'owner', clientId: 'owner-secret-path', clientName: 'Owner Token (Secret Path)', maxMode: null }
        : { ok: false };
    }

    const bearer = extractBearerToken(req);
    if (bearer) {
      if (safeTokenEqual(bearer, ownerToken)) {
        return { ok: true, type: 'owner', clientId: 'owner-bearer', clientName: 'Owner Token', maxMode: null };
      }
      const info = oauth.verifyAccessTokenInfo(bearer);
      if (info && info.ok) {
        return {
          ok: true,
          type: 'oauth',
          clientId: info.clientId,
          clientName: info.clientName,
          maxMode: info.maxMode || null,
        };
      }
    }
    const queryToken = urlObj.searchParams.get('token') || '';
    if (queryToken && safeTokenEqual(queryToken, ownerToken)) {
      return { ok: true, type: 'owner', clientId: 'owner-query', clientName: 'Owner Token (Query)', maxMode: null };
    }
    return { ok: false };
  }

  function isAuthorized(req, urlObj, routeType, pathToken) {
    return resolveAuth(req, urlObj, routeType, pathToken).ok;
  }

  async function processRpcMessage(msg, transport = {}) {
    const activeTools = transport.tools || tools;
    const activeSlotId = transport.slotId || null;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        response: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
        statusCode: 400,
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;

    if (typeof method !== 'string' || !method) {
      return {
        response: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } },
        statusCode: 400,
      };
    }

    if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
      return { response: null, statusCode: 202 };
    }

    // MCP 2026-07-28 stateless protocol: optional discovery lets modern clients
    // negotiate without the legacy initialize handshake. Legacy clients (no
    // modern _meta/header, not calling server/discover) keep the exact old
    // response shapes without resultType/ttlMs/cacheScope.
    const meta = (msg.params && typeof msg.params === 'object' && msg.params._meta && typeof msg.params._meta === 'object')
      ? msg.params._meta
      : null;
    const metaVersion = meta ? meta['io.modelcontextprotocol/protocolVersion'] : undefined;
    const modern = method === 'server/discover'
      || metaVersion === MODERN_PROTOCOL_VERSION
      || transport.protocolVersion === MODERN_PROTOCOL_VERSION;

    if (method === 'server/discover') {
      const srvInfo = resolveServerInfo(activeTools);
      return {
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            resultType: 'complete',
            supportedVersions: SUPPORTED_MODERN_VERSIONS,
            capabilities: { tools: {} },
            _meta: {
              'io.modelcontextprotocol/serverInfo': {
                name: srvInfo.name,
                title: srvInfo.title || srvInfo.name,
                version: srvInfo.version || VERSION,
              },
            },
            instructions: buildServerInstructions(activeTools, transport.auth || null),
            ttlMs: 3600000,
            cacheScope: 'private',
          },
        },
      };
    }

    if (method === 'initialize') {
      const sessionId = createSession(activeTools, activeSlotId);
      const srvInfo = resolveServerInfo(activeTools);
      return {
        sessionId,
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: srvInfo,
            instructions: buildServerInstructions(activeTools, transport.auth || null),
            ...(modern ? { resultType: 'complete' } : {}),
          },
        },
      };
    }

    if (method === 'ping') {
      return { statusCode: 200, response: { jsonrpc: '2.0', id, result: modern ? { resultType: 'complete' } : {} } };
    }

    if (method === 'tools/list') {
      const listedTools = typeof activeTools.ensureToolsLoaded === 'function'
        ? await activeTools.ensureToolsLoaded(transport.auth || null)
        : activeTools.listTools(transport.auth || null);
      return {
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: listedTools,
            // tools/list can change at any time via the local admin panel
            // (mode hot-switch), so modern clients must not cache it.
            ...(modern ? { resultType: 'complete', ttlMs: 0, cacheScope: 'private' } : {}),
          },
        },
      };
    }

    if (method === 'tools/call') {
      if (paused) {
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({
              ok: false,
              error: {
                code: 'SERVER_PAUSED',
                message: 'LocalMCP is temporarily paused by the owner in the local Admin Panel. Wait for the owner to resume before calling tools.',
              },
            }, true, modern),
          },
        };
      }
      const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};
      const toolName = params.name;
      if (typeof toolName !== 'string' || !toolName) {
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tool name is required' },
          },
        };
      }
      // Detect workspace root hot-switch since this session/caller last interacted.
      const isBuiltinKernel = !activeTools.kernelType || activeTools.kernelType === 'builtin';
      const curEpoch = activeTools.workspaceEpoch || 1;
      let workspaceSwitchNotice = '';
      if (isBuiltinKernel && activeTools.root) {
        const sid = transport.sessionId || '';
        if (sid && sessions.has(sid)) {
          const sess = sessions.get(sid);
          if (sess.workspaceEpoch && sess.workspaceEpoch !== curEpoch) {
            workspaceSwitchNotice = `[Notice: LocalMCP workspace root was switched by the owner to "${activeTools.root}". Verify file paths before making edits.]`;
          }
          sess.workspaceEpoch = curEpoch;
        } else {
          const callerKey = `${activeSlotId || 'default'}:${(transport.auth && transport.auth.clientId) || 'default'}`;
          const prevEpoch = lastSeenEpochByCaller.get(callerKey);
          if (prevEpoch && prevEpoch !== curEpoch) {
            workspaceSwitchNotice = `[Notice: LocalMCP workspace root was switched by the owner to "${activeTools.root}". Verify file paths before making edits.]`;
          }
          lastSeenEpochByCaller.set(callerKey, curEpoch);
        }
      }
      try {
        const execRes = await activeTools.execute(toolName, params.arguments, { caller: transport.auth || null });
        let mcpRes;
        if (execRes && execRes.mcpResult) {
          mcpRes = {
            ...execRes.mcpResult,
            ...(modern ? { resultType: 'complete' } : {}),
          };
        } else {
          mcpRes = toolTextResult(execRes ? execRes.result : null, false, modern);
        }
        if (workspaceSwitchNotice) {
          mcpRes.content = [{ type: 'text', text: workspaceSwitchNotice }, ...mcpRes.content];
        }
        return {
          statusCode: 200,
          response: { jsonrpc: '2.0', id, result: mcpRes },
        };
      } catch (err) {
        if (err && typeof err.rpcCode === 'number') {
          return {
            statusCode: 200,
            response: { jsonrpc: '2.0', id, error: { code: err.rpcCode, message: err.message } },
          };
        }
        const code = (err && (err.toolCode || err.code)) || 'TOOL_ERROR';
        const message = (err && err.message) || String(err);
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ ok: false, error: { code, message } }, true, modern),
          },
        };
      }
    }

    if (!hasId) return { response: null, statusCode: 202 };

    return {
      statusCode: 200,
      response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  const server = createHttpServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${host}:${activePort || 80}`);
    } catch (_) {
      writeJson(res, 400, { ok: false, error: { code: 'BAD_URL', message: 'Invalid request URL' } });
      return;
    }

    const pathname = urlObj.pathname;

    // Local-only management panel + admin API (when configured). Handles only
    // its own routes and answers 404 for anything arriving through a tunnel.
    if (admin && await admin.handle(req, res, urlObj, method)) return;

    // 1. Health endpoint: no auth, never leaks host paths.
    if (pathname === '/health' || pathname === '/health/') {
      if (method === 'OPTIONS') { writeEmpty(res, 204); return; }
      if (method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET /health' } }, { Allow: 'GET' });
        return;
      }
      const authed = isAuthorized(req, urlObj, 'standard', '');
      const srvInfo = resolveServerInfo();
      writeJson(res, 200, {
        ok: true,
        product: 'localmcp',
        kernelType: tools.kernelType || 'builtin',
        name: srvInfo.name,
        title: srvInfo.title || srvInfo.name,
        version: VERSION,
        authEnabled,
        oauthSupported: true,
        paused,
        mode: tools.mode,
        readOnly: tools.mode === 'readonly',
        allowWrite: tools.allowWrite,
        allowShell: tools.allowShell,
        tools: tools.listTools().map((t) => t.name),
        slotCount: getSlotCount(),
        ...(typeof tools.getUpstreamSummary === 'function' ? { upstream: tools.getUpstreamSummary() } : {}),
        ...(authed && tools.root ? { workspaceRoot: tools.root } : {}),
      });
      return;
    }

    // 2. OAuth 2.0 discovery & protocol endpoints.
    if (await oauth.handleRequest(req, res, urlObj)) return;

    // 3. Match MCP endpoints.
    let routeType = null;
    let pathToken = '';
    let slotId = null;
    if (pathname === '/mcp' || pathname === '/mcp/') {
      routeType = 'standard';
    } else {
      const m = pathname.match(SECRET_MCP_PATH_RE);
      if (m) {
        routeType = 'secret';
        try { pathToken = decodeURIComponent(m[1]); } catch (_) { pathToken = m[1]; }
      } else {
        const sm = pathname.match(SLOT_MCP_PATH_RE);
        if (sm) {
          routeType = 'standard';
          try { slotId = decodeURIComponent(sm[1]).trim().toLowerCase(); } catch (_) { slotId = sm[1].trim().toLowerCase(); }
        } else {
          const ssm = pathname.match(SECRET_SLOT_MCP_PATH_RE);
          if (ssm) {
            routeType = 'secret';
            try { pathToken = decodeURIComponent(ssm[1]); } catch (_) { pathToken = ssm[1]; }
            try { slotId = decodeURIComponent(ssm[2]).trim().toLowerCase(); } catch (_) { slotId = ssm[2].trim().toLowerCase(); }
          }
        }
      }
    }

    if (!routeType) {
      writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }

    if (method === 'OPTIONS') {
      // No wildcard CORS. Browser preflights simply fail; server-side MCP clients do not send them.
      writeJson(res, 403, { ok: false, error: { code: 'CORS_NOT_SUPPORTED', message: 'This MCP endpoint does not allow cross-origin browser calls' } });
      return;
    }

    const auth = resolveAuth(req, urlObj, routeType, pathToken);
    if (!auth.ok) {
      const origin = oauth.getOrigin(req);
      const metaPath = slotId
        ? `/.well-known/oauth-protected-resource/r/${encodeURIComponent(slotId)}/mcp`
        : '/.well-known/oauth-protected-resource';
      writeJson(
        res,
        401,
        { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing LocalMCP token' } },
        { 'WWW-Authenticate': `Bearer resource_metadata="${origin}${metaPath}"` }
      );
      return;
    }

    const activeTools = slotId ? (resolveSlotTools ? resolveSlotTools(slotId) : null) : tools;
    if (slotId && !activeTools) {
      writeJson(res, 404, { ok: false, error: { code: 'SLOT_NOT_FOUND', message: `Slot "${slotId}" is not configured or disabled` } });
      return;
    }

    if (method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid) sessions.delete(sid);
      writeEmpty(res, 204);
      return;
    }

    if (method === 'GET') {
      const accept = String(req.headers.accept || '').toLowerCase();
      if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
        writeJson(res, 405, {
          ok: false,
          error: { code: 'SSE_NOT_SUPPORTED', message: 'Standalone SSE stream not supported; use POST' },
        }, { Allow: 'POST, DELETE' });
        return;
      }
      writeJson(res, 200, {
        ok: true,
        transport: 'streamable-http',
        protocolVersion: PROTOCOL_VERSION,
        ...(slotId ? { slotId } : {}),
        serverInfo: resolveServerInfo(activeTools),
      });
      return;
    }

    if (method !== 'POST') {
      writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `Unsupported method: ${method}` } }, { Allow: 'GET, POST, DELETE' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readRequestBody(req, maxBodyBytes);
    } catch (err) {
      writeJson(res, (err && err.statusCode) || 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: err.message || 'Failed to read body' } });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch (_) {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } });
      return;
    }

    const reqSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
    const protocolVersionHeader = typeof req.headers['mcp-protocol-version'] === 'string'
      ? req.headers['mcp-protocol-version'].trim()
      : '';
    const transport = { protocolVersion: protocolVersionHeader, auth, sessionId: reqSessionId, tools: activeTools, slotId };

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } });
        return;
      }
      const responses = [];
      let assignedSessionId = reqSessionId;
      for (const item of parsed) {
        const outcome = await processRpcMessage(item, transport);
        if (outcome.sessionId) assignedSessionId = outcome.sessionId;
        if (outcome.response !== null) responses.push(outcome.response);
      }
      const extra = assignedSessionId ? { 'Mcp-Session-Id': assignedSessionId } : {};
      if (responses.length === 0) writeEmpty(res, 202, extra);
      else writeJson(res, 200, responses, extra);
      return;
    }

    const outcome = await processRpcMessage(parsed, transport);
    const sessionHeader = outcome.sessionId || reqSessionId;
    const extra = sessionHeader ? { 'Mcp-Session-Id': sessionHeader } : {};
    if (outcome.response === null) {
      writeEmpty(res, outcome.statusCode || 202, extra);
      return;
    }
    writeJson(res, outcome.statusCode || 200, outcome.response, extra);
  });

  let closed = false;

  const handle = {
    server,
    host,
    stateDir,
    tools,
    oauth,
    get port() { return activePort; },
    get ownerToken() { return ownerToken; },
    get paused() { return paused; },
    authEnabled,
    setPaused(next) {
      paused = next === true;
      return paused;
    },
    getSessionCount() { return sessions.size; },
    setOwnerToken(nextToken) {
      ownerToken = authEnabled && typeof nextToken === 'string' ? nextToken : '';
      oauth.updateOptions({ expectedToken: ownerToken });
    },
    updateOAuthConfig(patch) {
      oauth.updateOptions(patch);
    },
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(configuredPort, host, () => {
          server.removeListener('error', onError);
          const addr = server.address();
          activePort = (addr && typeof addr === 'object') ? addr.port : configuredPort;
          const baseUrl = `http://${host}:${activePort}`;
          resolve({
            host,
            port: activePort,
            baseUrl,
            healthUrl: `${baseUrl}/health`,
            endpointUrl: `${baseUrl}/mcp`,
            secretPathUrl: authEnabled ? `${baseUrl}/s/${ownerToken}/mcp` : `${baseUrl}/mcp`,
            oauthDiscoveryUrl: `${baseUrl}/.well-known/oauth-protected-resource`,
            authEnabled,
            ownerToken: authEnabled ? ownerToken : null,
            mode: tools.mode,
            readOnly: tools.mode === 'readonly',
            allowWrite: tools.allowWrite,
            allowShell: tools.allowShell,
            workspaceRoot: tools.root,
            stateDir,
            tools: tools.listTools().map((t) => t.name),
          });
        });
      });
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise((resolve) => {
        try { server.close(() => resolve()); } catch (_) { resolve(); return; }
        try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) { /* ignore */ }
        setTimeout(resolve, 1500).unref();
      });
    },
  };

  return handle;
}
