// Loopback-only Streamable HTTP MCP server for DSH Session Bridge.
// Zero external dependencies; designed to be unit-tested standalone or hosted inside DSH.

import crypto from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';

export const BRIDGE_VERSION = createRequire(import.meta.url)('./package.json').version;
const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;
const LOOPBACK_HOST_NAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string') return false;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return false;
  let host = '';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return false;
    host = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return false;
  } else {
    const colonIdx = raw.indexOf(':');
    if (colonIdx !== -1) {
      if (raw.indexOf(':', colonIdx + 1) !== -1) return false;
      host = raw.slice(0, colonIdx);
      if (!/^\d+$/.test(raw.slice(colonIdx + 1))) return false;
    } else {
      host = raw;
    }
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isLoopbackOriginHeader(originHeader) {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string') return false;
  const raw = originHeader.trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOOPBACK_HOST_NAMES.has(parsed.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      fn();
    };
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        finish(() => reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { statusCode: 413 })));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => {
      finish(() => {
        try {
          const text = Buffer.concat(chunks, total).toString('utf8').trim();
          resolve(text ? JSON.parse(text) : {});
        } catch (err) {
          reject(Object.assign(new Error(`Invalid JSON: ${err.message}`), { statusCode: 400 }));
        }
      });
    });
    req.once('error', (err) => finish(() => reject(err)));
  });
}

function writeJson(res, status, payload, extraHeaders = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function extractBearer(req) {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return '';
  const m = raw.match(/^\s*Bearer\s+(.+)\s*$/i);
  return m ? m[1].trim() : '';
}

export function createSessionMcpHttpServer(options = {}) {
  const requestedPort = Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535
    ? options.port
    : 19876;
  const requireAuth = options.requireAuth !== false;
  let token = String(options.token || '');

  const getServerInfo = typeof options.getServerInfo === 'function'
    ? options.getServerInfo
    : () => ({ name: 'LocalMCP', version: BRIDGE_VERSION });
  const getInstructions = typeof options.getInstructions === 'function'
    ? options.getInstructions
    : () => '';
  const getHealthMeta = typeof options.getHealthMeta === 'function'
    ? options.getHealthMeta
    : () => ({});
  const listTools = typeof options.listTools === 'function'
    ? options.listTools
    : () => [];
  const executeTool = typeof options.executeTool === 'function'
    ? options.executeTool
    : async () => ({ isError: true, content: [{ type: 'text', text: 'No tool executor configured' }] });
  const getCatalogEpoch = typeof options.getCatalogEpoch === 'function'
    ? options.getCatalogEpoch
    : () => 1;

  const sessions = new Map();
  const statelessSession = { createdAt: Date.now(), seenEpoch: getCatalogEpoch() };
  let server = null;
  let activePort = 0;

  function pruneExpiredSessions(now = Date.now()) {
    for (const [id, entry] of sessions.entries()) {
      const lastSeen = (entry && typeof entry.lastSeenAt === 'number') ? entry.lastSeenAt : ((entry && entry.createdAt) || 0);
      if ((now - lastSeen) > SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
  }

  function upsertSession(sid, entry) {
    const now = Date.now();
    pruneExpiredSessions(now);
    if (!sessions.has(sid)) {
      while (sessions.size >= MAX_SESSIONS) {
        let oldestId = null;
        let oldestSeen = Infinity;
        for (const [id, existing] of sessions.entries()) {
          const lastSeen = (existing && typeof existing.lastSeenAt === 'number') ? existing.lastSeenAt : ((existing && existing.createdAt) || 0);
          if (lastSeen < oldestSeen) {
            oldestSeen = lastSeen;
            oldestId = id;
          }
        }
        if (oldestId === null) break;
        sessions.delete(oldestId);
      }
    }
    const next = { ...entry, lastSeenAt: now };
    sessions.set(sid, next);
    return next;
  }

  function touchSession(sid) {
    if (!sid || !sessions.has(sid)) return null;
    const sess = sessions.get(sid);
    sess.lastSeenAt = Date.now();
    return sess;
  }

  function checkAuth(req) {
    if (!requireAuth) return true;
    const provided = extractBearer(req);
    return safeTokenEqual(provided, token);
  }

  async function handleRpc(req, res, msg, reqSessionId) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;
    const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};

    if (typeof method !== 'string' || !method) {
      writeJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method' } });
      return;
    }

    if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
      touchSession(reqSessionId);
      res.writeHead(202, reqSessionId ? { 'Mcp-Session-Id': reqSessionId } : {});
      res.end();
      return;
    }

    if (method === 'initialize') {
      const sid = reqSessionId || crypto.randomUUID();
      const clientName = (params.clientInfo && typeof params.clientInfo.name === 'string' && params.clientInfo.name.trim())
        ? params.clientInfo.name.trim()
        : '';
      upsertSession(sid, { createdAt: Date.now(), seenEpoch: getCatalogEpoch(), clientName });
      const instructions = getInstructions();
      const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : PROTOCOL_VERSION;
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: getServerInfo(),
          ...(typeof instructions === 'string' && instructions.trim() ? { instructions } : {}),
        },
      }, { 'Mcp-Session-Id': sid });
      return;
    }

    const sessionHeaders = reqSessionId ? { 'Mcp-Session-Id': reqSessionId } : {};
    touchSession(reqSessionId);

    if (method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} }, sessionHeaders);
      return;
    }

    if (method === 'tools/list') {
      const tools = await Promise.resolve(listTools());
      const curEpoch = getCatalogEpoch();
      if (reqSessionId && sessions.has(reqSessionId)) {
        sessions.get(reqSessionId).seenEpoch = curEpoch;
      }
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools } }, sessionHeaders);
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        writeJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool name is required' } }, sessionHeaders);
        return;
      }
      const toolArgs = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
        ? params.arguments
        : {};

      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort(new Error('Client disconnected'));
      };
      res.once('close', onClose);

      try {
        let sessObj = statelessSession;
        if (reqSessionId) {
          sessObj = sessions.has(reqSessionId)
            ? touchSession(reqSessionId)
            : upsertSession(reqSessionId, { createdAt: Date.now(), seenEpoch: getCatalogEpoch(), clientName: '' });
        }
        const result = await executeTool(toolName, toolArgs, {
          signal: ac.signal,
          sessionId: reqSessionId,
          sessionState: sessObj,
        });
        if (res.writableEnded || res.destroyed) return;

        const curEpoch = getCatalogEpoch();
        const sess = reqSessionId ? sessions.get(reqSessionId) : null;
        const listChanged = Boolean(sess && sess.seenEpoch !== curEpoch);
        const acceptsSse = String(req.headers.accept || '').toLowerCase().includes('text/event-stream');

        const responsePayload = JSON.stringify({ jsonrpc: '2.0', id, result });
        if (listChanged && acceptsSse) {
          sess.seenEpoch = curEpoch;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            ...sessionHeaders,
          });
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`);
          res.end(`event: message\ndata: ${responsePayload}\n\n`);
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(responsePayload, 'utf8'),
            'Cache-Control': 'no-store',
            ...sessionHeaders,
          });
          res.end(responsePayload);
        }
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: (err && err.message) || String(err) }],
          },
        }, sessionHeaders);
      } finally {
        res.off('close', onClose);
      }
      return;
    }

    if (!hasId) {
      res.writeHead(202, sessionHeaders);
      res.end();
      return;
    }
    writeJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }, sessionHeaders);
  }

  async function start() {
    if (server) return { host: '127.0.0.1', port: activePort, url: `http://127.0.0.1:${activePort}/mcp` };
    const httpServer = http.createServer(async (req, res) => {
      try {
        if (!isLoopbackHostHeader(req.headers.host)) {
          writeJson(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'Forbidden: non-loopback Host header' } });
          return;
        }
        if (!isLoopbackOriginHeader(req.headers.origin)) {
          writeJson(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'Forbidden: non-loopback Origin header' } });
          return;
        }

        const pathname = (req.url || '/').split('?')[0];
        const method = (req.method || 'GET').toUpperCase();

        if (pathname === '/health' || pathname === '/health/') {
          if (method !== 'GET') {
            writeJson(res, 405, { ok: false, error: 'Use GET /health' }, { Allow: 'GET', Vary: 'Authorization' });
            return;
          }
          const authenticated = !requireAuth || checkAuth(req);
          const meta = getHealthMeta({ authenticated }) || {};
          writeJson(res, 200, {
            ok: true,
            ...getServerInfo(),
            requireAuth,
            ...meta,
          }, { Vary: 'Authorization' });
          return;
        }

        if (pathname !== '/mcp' && pathname !== '/mcp/') {
          writeJson(res, 404, { ok: false, error: 'Not found' });
          return;
        }

        if (!checkAuth(req)) {
          writeJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: invalid or missing Bearer token' } }, {
            'WWW-Authenticate': 'Bearer realm="LocalMCP"',
          });
          return;
        }

        const reqSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';

        if (method === 'GET') {
          res.writeHead(405, { Allow: 'POST, DELETE' });
          res.end();
          return;
        }

        if (method === 'DELETE') {
          if (reqSessionId) sessions.delete(reqSessionId);
          res.writeHead(204);
          res.end();
          return;
        }

        if (method !== 'POST') {
          writeJson(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method not allowed' } }, { Allow: 'POST, DELETE' });
          return;
        }

        const contentType = req.headers['content-type'];
        if (contentType !== undefined && (typeof contentType !== 'string' || !contentType.toLowerCase().includes('application/json'))) {
          writeJson(res, 415, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Unsupported Media Type: expected application/json' } });
          return;
        }

        let parsed;
        try {
          parsed = await readJsonBody(req);
        } catch (err) {
          writeJson(res, (err && err.statusCode) || 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } });
          return;
        }

        await handleRpc(req, res, parsed, reqSessionId);
      } catch (err) {
        if (!res.headersSent) {
          writeJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: (err && err.message) || 'Internal error' } });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    // Disable Node's default 5-min requestTimeout so long DSH commands or human approvals never drop.
    httpServer.requestTimeout = 0;

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(requestedPort, '127.0.0.1', () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });

    server = httpServer;
    const addr = httpServer.address();
    activePort = (addr && typeof addr === 'object') ? addr.port : requestedPort;
    return {
      host: '127.0.0.1',
      port: activePort,
      url: `http://127.0.0.1:${activePort}/mcp`,
      healthUrl: `http://127.0.0.1:${activePort}/health`,
    };
  }

  async function close() {
    const srv = server;
    server = null;
    activePort = 0;
    sessions.clear();
    if (!srv) return;
    await new Promise((resolve) => {
      try { srv.close(() => resolve()); } catch (_) { resolve(); return; }
      try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch (_) { /* ignore */ }
      setTimeout(resolve, 400).unref();
    });
  }

  return {
    get port() { return activePort; },
    get url() { return activePort ? `http://127.0.0.1:${activePort}/mcp` : ''; },
    get listening() { return Boolean(server && activePort); },
    setToken(next) { token = String(next || ''); },
    start,
    close,
  };
}
