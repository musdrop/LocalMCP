// LocalMCP — Pluggable External MCP Kernel (Streamable HTTP & Stdio proxy).
//
// Zero-dependency MCP upstream client + protocol-level governance wrapper:
//   - Connects to any external Streamable HTTP (JSON or SSE) or Stdio MCP server
//     (e.g., DSH Session MCP Bridge, `dsh --profile cua-mcp`, Playwright MCP, etc.).
//   - Implements the same kernel contract as createWorkspaceTools() so server.mjs
//     and host.mjs can host builtin or external kernels interchangeably.
//   - Enforces gateway-level governance: readOnlyOnly filtering, per-tool toggles,
//     caller maxMode cap, optional LocalMCP HITL approval (or delegation to upstream),
//     unified JSONL audit logging, active-call tracking, and abort / kill-switch.

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import path from 'node:path';

import { appendAuditEntryAsync } from './tools/audit.mjs';
import { VERSION } from './version.mjs';

const CLIENT_INFO = {
  name: 'LocalMCP Gateway',
  version: VERSION,
};
const UPSTREAM_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120000;

function makeKernelError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.toolCode = code;
  Object.assign(err, extra);
  return err;
}

function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return '{}';
  try {
    const raw = JSON.stringify(args);
    return raw.length > 180 ? raw.slice(0, 177) + '...' : raw;
  } catch (_) {
    return '{...}';
  }
}

function formatArgsPreview(args) {
  if (!args || typeof args !== 'object') return '{}';
  try {
    const raw = JSON.stringify(args, null, 2);
    return raw.length > 4000 ? raw.slice(0, 3990) + '\n... [truncated]' : raw;
  } catch (_) {
    return '{}';
  }
}

function isToolReadOnly(tool) {
  return Boolean(tool && tool.annotations && tool.annotations.readOnlyHint === true);
}

function isToolDestructive(tool) {
  return Boolean(tool && tool.annotations && tool.annotations.destructiveHint === true);
}

function parseSseJsonRpc(text, expectedId, onNotification) {
  const blocks = String(text || '').split(/\r?\n\r?\n/);
  let matched = null;
  let lastMsg = null;
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    let msg;
    try {
      msg = JSON.parse(payload);
    } catch (_) {
      continue;
    }
    if (!msg || typeof msg !== 'object') continue;
    if (msg.method && !Object.prototype.hasOwnProperty.call(msg, 'id')) {
      if (typeof onNotification === 'function') {
        try { onNotification(msg); } catch (_) { /* ignore */ }
      }
      continue;
    }
    lastMsg = msg;
    if (expectedId !== undefined && msg.id === expectedId) {
      matched = msg;
    }
  }
  return matched || lastMsg;
}

function combineSignals(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort(makeKernelError('UPSTREAM_TIMEOUT', `上游 MCP 请求超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  const onAbort = () => {
    controller.abort(signal.reason || makeKernelError('CALL_ABORTED', '调用已被中止'));
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

// ---------------------------------------------------------------------------
// 0. Runtime ${ENV_VAR} Placeholder Expansion
// ---------------------------------------------------------------------------

const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Expands `${VAR}` and `${VAR:-default}` references against `env` (default `process.env`).
 * Unset variables without a default expand to an empty string so configs never leak raw placeholders.
 */
export function resolveEnvPlaceholders(value, env = process.env) {
  if (typeof value !== 'string' || !value.includes('${')) return value;
  const source = (env && typeof env === 'object') ? env : {};
  return value.replace(ENV_PLACEHOLDER_RE, (_, name, fallback) => {
    const resolved = source[name];
    if (resolved !== undefined && resolved !== null && String(resolved) !== '') {
      return String(resolved);
    }
    return fallback !== undefined ? fallback : '';
  });
}

export function resolveEnvMap(map, env = process.env) {
  if (!map || typeof map !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    out[k] = typeof v === 'string' ? resolveEnvPlaceholders(v, env) : String(v ?? '');
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Streamable HTTP Upstream MCP Client
// ---------------------------------------------------------------------------

export function createHttpMcpClient(options = {}) {
  const envSource = (options.envSource && typeof options.envSource === 'object') ? options.envSource : process.env;
  const url = resolveEnvPlaceholders(String(options.url || '').trim(), envSource).trim();
  const bearerToken = resolveEnvPlaceholders(String(options.bearerToken || '').trim(), envSource).trim();
  const extraHeaders = resolveEnvMap(options.headers, envSource);
  const defaultTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) >= 3000
    ? Math.trunc(Number(options.timeoutMs))
    : DEFAULT_UPSTREAM_TIMEOUT_MS;
  const onNotification = typeof options.onNotification === 'function' ? options.onNotification : null;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let nextId = 1;
  let sessionId = '';
  let initialized = false;
  let initPromise = null;
  let serverInfo = null;
  let protocolVersion = null;
  let instructions = '';
  let closed = false;

  function buildHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...extraHeaders,
    };
    if (bearerToken && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers.Authorization = `Bearer ${bearerToken}`;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    return headers;
  }

  async function postRaw(payload, { timeoutMs = defaultTimeoutMs, signal = null, expectResponse = true } = {}) {
    if (closed) throw makeKernelError('UPSTREAM_CLOSED', '上游 HTTP MCP 客户端已关闭');
    if (!url) throw makeKernelError('UPSTREAM_NOT_CONFIGURED', '尚未配置外部 HTTP MCP 地址');

    const combined = combineSignals(signal, timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify(payload),
        signal: combined.signal,
      });

      const returnedSid = res.headers.get('mcp-session-id');
      if (returnedSid && returnedSid.trim()) {
        sessionId = returnedSid.trim();
      }

      if (!expectResponse && (res.status === 202 || res.status === 204)) {
        return null;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const bodyText = await res.text();

      if (!res.ok) {
        let errDetail = bodyText.slice(0, 300);
        try {
          const parsed = JSON.parse(bodyText);
          if (parsed && parsed.error && parsed.error.message) errDetail = parsed.error.message;
        } catch (_) { /* keep raw text */ }
        throw makeKernelError(
          res.status === 401 || res.status === 403 ? 'UPSTREAM_AUTH_FAILED' : (res.status === 404 ? 'UPSTREAM_SESSION_EXPIRED' : 'UPSTREAM_HTTP_ERROR'),
          `上游 HTTP MCP 返回 ${res.status}${errDetail ? `: ${errDetail}` : ''}`,
          { httpStatus: res.status },
        );
      }

      if (!expectResponse || !bodyText.trim()) return null;

      if (contentType.includes('text/event-stream')) {
        const msg = parseSseJsonRpc(bodyText, payload.id, onNotification);
        if (!msg) {
          throw makeKernelError('UPSTREAM_BAD_RESPONSE', '上游 SSE 响应中未包含有效的 JSON-RPC 结果');
        }
        return msg;
      }

      let parsed;
      try {
        parsed = JSON.parse(bodyText);
      } catch (err) {
        throw makeKernelError('UPSTREAM_BAD_RESPONSE', `上游返回了非 JSON 响应: ${err.message}`);
      }
      if (Array.isArray(parsed)) {
        return parsed.find((item) => item && item.id === payload.id) || parsed[0] || null;
      }
      return parsed;
    } catch (err) {
      if (err && err.toolCode) throw err;
      if (combined.wasTimedOut()) {
        throw makeKernelError('UPSTREAM_TIMEOUT', `上游 HTTP MCP 请求超时（${Math.round(timeoutMs / 1000)}s）`);
      }
      if (signal && signal.aborted) {
        throw makeKernelError('CALL_ABORTED', '调用已被中止');
      }
      throw makeKernelError('UPSTREAM_UNREACHABLE', `无法连接上游 HTTP MCP (${url}): ${err && err.message ? err.message : String(err)}`);
    } finally {
      combined.cleanup();
    }
  }

  async function initialize({ force = false, signal = null, timeoutMs = Math.min(defaultTimeoutMs, 15000) } = {}) {
    if (initialized && !force) return { serverInfo, protocolVersion, instructions };
    if (initPromise && !force) return initPromise;

    const run = (async () => {
      sessionId = '';
      initialized = false;
      const id = nextId++;
      const resp = await postRaw({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: UPSTREAM_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
      }, { timeoutMs, signal, expectResponse: true });

      if (!resp || resp.error) {
        const msg = (resp && resp.error && resp.error.message) || '上游 initialize 失败';
        throw makeKernelError('UPSTREAM_INIT_FAILED', msg);
      }
      const result = resp.result || {};
      serverInfo = result.serverInfo || { name: 'External HTTP MCP', version: '' };
      protocolVersion = result.protocolVersion || UPSTREAM_PROTOCOL_VERSION;
      instructions = typeof result.instructions === 'string' ? result.instructions : '';
      initialized = true;

      // Best-effort notifications/initialized
      try {
        await postRaw({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, {
          timeoutMs: Math.min(timeoutMs, 5000),
          signal,
          expectResponse: false,
        });
      } catch (err) {
        log(`上游 notifications/initialized 提示: ${err.message}`);
      }
      return { serverInfo, protocolVersion, instructions };
    })();

    initPromise = run;
    try {
      return await run;
    } finally {
      if (initPromise === run) initPromise = null;
    }
  }

  async function request(method, params = {}, { timeoutMs = defaultTimeoutMs, signal = null, allowRetry = true } = {}) {
    if (!initialized) {
      await initialize({ signal, timeoutMs: Math.min(timeoutMs, 15000) });
    }
    const id = nextId++;
    try {
      const resp = await postRaw({ jsonrpc: '2.0', id, method, params }, { timeoutMs, signal, expectResponse: true });
      if (!resp) throw makeKernelError('UPSTREAM_BAD_RESPONSE', `上游对 ${method} 返回空响应`);
      if (resp.error) {
        const msg = resp.error.message || `上游 ${method} 返回错误`;
        if (allowRetry && /session|not initialized|unknown_session/i.test(msg)) {
          initialized = false;
          sessionId = '';
          await initialize({ force: true, signal, timeoutMs: Math.min(timeoutMs, 15000) });
          return request(method, params, { timeoutMs, signal, allowRetry: false });
        }
        throw makeKernelError('UPSTREAM_RPC_ERROR', msg, { rpcCode: resp.error.code });
      }
      return resp.result;
    } catch (err) {
      if (allowRetry && err && err.code === 'UPSTREAM_SESSION_EXPIRED') {
        initialized = false;
        sessionId = '';
        await initialize({ force: true, signal, timeoutMs: Math.min(timeoutMs, 15000) });
        return request(method, params, { timeoutMs, signal, allowRetry: false });
      }
      throw err;
    }
  }

  async function close() {
    closed = true;
    const sid = sessionId;
    sessionId = '';
    initialized = false;
    if (sid && url) {
      try {
        const headers = { ...extraHeaders, 'Mcp-Session-Id': sid };
        if (bearerToken && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
          headers.Authorization = `Bearer ${bearerToken}`;
        }
        await fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(2000) });
      } catch (_) { /* best-effort */ }
    }
  }

  return {
    type: 'http',
    endpoint: url,
    get connected() { return initialized && !closed; },
    get serverInfo() { return serverInfo; },
    get protocolVersion() { return protocolVersion; },
    get instructions() { return instructions; },
    initialize,
    listTools: (opts) => request('tools/list', {}, opts),
    callTool: (name, args, opts) => request('tools/call', { name, arguments: (args && typeof args === 'object') ? args : {} }, opts),
    close,
  };
}

// ---------------------------------------------------------------------------
// 2. Stdio Upstream MCP Client
// ---------------------------------------------------------------------------

async function resolveSpawnSpec(command, args) {
  const cmd = String(command || '').trim();
  const argList = Array.isArray(args) ? args.map(String) : [];
  if (process.platform !== 'win32') {
    return { command: cmd, args: argList };
  }
  const lower = cmd.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', cmd, ...argList] };
  }
  if (!path.isAbsolute(cmd) && !lower.endsWith('.exe') && !lower.endsWith('.com')) {
    try {
      const r = await promisify(execFile)('where.exe', [cmd], { encoding: 'utf8', windowsHide: true, timeout: 3000, killSignal: 'SIGKILL' });
      if (r.stdout) {
        const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const exeMatch = lines.find((l) => /\.(exe|com)$/i.test(l));
        if (exeMatch) return { command: exeMatch, args: argList };
        const cmdMatch = lines.find((l) => /\.(cmd|bat)$/i.test(l));
        if (cmdMatch) return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', cmdMatch, ...argList] };
      }
    } catch (_) { /* fall through */ }
  }
  return { command: cmd, args: argList };
}

export function createStdioMcpClient(options = {}) {
  const envSource = (options.envSource && typeof options.envSource === 'object') ? options.envSource : process.env;
  const rawCommand = resolveEnvPlaceholders(String(options.command || '').trim(), envSource).trim();
  const rawArgs = Array.isArray(options.args) ? options.args.map((a) => resolveEnvPlaceholders(String(a), envSource)) : [];
  const resolvedCwd = options.cwd ? resolveEnvPlaceholders(String(options.cwd), envSource).trim() : '';
  const cwd = resolvedCwd ? path.resolve(resolvedCwd) : process.cwd();
  const customEnv = resolveEnvMap(options.env, envSource);
  const defaultTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) >= 3000
    ? Math.trunc(Number(options.timeoutMs))
    : DEFAULT_UPSTREAM_TIMEOUT_MS;
  const onNotification = typeof options.onNotification === 'function' ? options.onNotification : null;
  const onAutoRestart = typeof options.onAutoRestart === 'function' ? options.onAutoRestart : null;
  const autoRestart = options.autoRestart !== false;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let child = null;
  let stdoutBuf = '';
  let nextId = 1;
  let initialized = false;
  let initPromise = null;
  let serverInfo = null;
  let protocolVersion = null;
  let instructions = '';
  let closed = false;
  const pending = new Map();
  const MAX_STDERR_LINES = 60;
  const recentStderr = [];
  let restartCount = 0;
  let consecutiveCrashes = 0;
  let lastSpawnedAt = 0;
  let restartTimer = null;

  function recordStderrLine(line) {
    const now = new Date();
    const pad = (n) => (n < 10 ? `0${n}` : String(n));
    const ts = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    recentStderr.push(`[${ts}] ${line}`);
    if (recentStderr.length > MAX_STDERR_LINES) {
      recentStderr.splice(0, recentStderr.length - MAX_STDERR_LINES);
    }
  }

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function scheduleAutoRestart() {
    if (!autoRestart || closed || restartTimer) return;
    if (consecutiveCrashes >= 5) {
      log(`上游 Stdio MCP 连续异常退出 ${consecutiveCrashes} 次，暂停自动重启（下次调用或手动刷新时再试）`);
      return;
    }
    const delayMs = Math.min(30000, 1000 * (2 ** consecutiveCrashes));
    consecutiveCrashes += 1;
    log(`将在 ${Math.round(delayMs / 1000)}s 后自动重启上游 Stdio MCP（第 ${consecutiveCrashes} 次退避重试）`);
    restartTimer = setTimeout(async () => {
      restartTimer = null;
      if (closed) return;
      restartCount += 1;
      try {
        await initialize({ force: true });
        if (onAutoRestart) {
          try { await onAutoRestart(); } catch (_) { /* ignore */ }
        }
      } catch (err) {
        log(`自动重启上游 Stdio MCP 失败: ${err && err.message ? err.message : String(err)}`);
      }
    }, delayMs);
    restartTimer.unref();
  }

  function rejectAllPending(err) {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  }

  function handleStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.method && !Object.prototype.hasOwnProperty.call(msg, 'id')) {
      if (onNotification) {
        try { onNotification(msg); } catch (_) { /* ignore */ }
      }
      return;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.cleanup();
      entry.resolve(msg);
    }
  }

  async function ensureProcess(signal) {
    if (closed) throw makeKernelError('UPSTREAM_CLOSED', '上游 Stdio MCP 客户端已关闭');
    if (!rawCommand) throw makeKernelError('UPSTREAM_NOT_CONFIGURED', '尚未配置外部 Stdio MCP 启动命令');
    if (child && child.exitCode === null && !child.killed) return child;

    const spec = await resolveSpawnSpec(rawCommand, rawArgs);
    if (closed) throw makeKernelError('UPSTREAM_CLOSED', '上游 Stdio MCP 客户端已关闭');
    if (signal?.aborted) throw makeKernelError('CALL_ABORTED', '调用已被中止');
    if (child && child.exitCode === null && !child.killed) return child;
    clearRestartTimer();
    lastSpawnedAt = Date.now();
    const proc = spawn(spec.command, spec.args, {
      cwd,
      env: { ...process.env, ...customEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    stdoutBuf = '';
    child = proc;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx);
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        handleStdoutLine(line);
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const lines = String(chunk).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const l of lines) {
        recordStderrLine(l);
      }
      for (const l of lines.slice(0, 4)) {
        log(`[stdio stderr] ${l}`);
      }
    });

    proc.on('error', (err) => {
      if (child === proc) {
        child = null;
        initialized = false;
      }
      rejectAllPending(makeKernelError('UPSTREAM_SPAWN_FAILED', `启动上游 Stdio MCP 失败 (${rawCommand}): ${err.message}`));
    });

    proc.on('exit', (code, sig) => {
      const wasInitialized = initialized;
      const uptimeMs = lastSpawnedAt ? (Date.now() - lastSpawnedAt) : 0;
      if (child === proc) {
        child = null;
        initialized = false;
      }
      const msg = `上游 Stdio MCP 进程已退出 (code=${code ?? 'null'}, signal=${sig || 'none'})`;
      if (!closed) log(msg);
      rejectAllPending(makeKernelError('UPSTREAM_EXITED', msg));
      if (!closed && wasInitialized) {
        if (uptimeMs >= 15000) consecutiveCrashes = 0;
        scheduleAutoRestart();
      }
    });

    return proc;
  }

  function sendJson(payload) {
    const proc = child;
    if (!proc?.stdin || proc.stdin.destroyed || proc.killed || proc.exitCode !== null) {
      throw makeKernelError('UPSTREAM_EXITED', '上游 Stdio MCP 标准输入不可用');
    }
    proc.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
  }

  function sendRpc(method, params, { timeoutMs = defaultTimeoutMs, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const combined = combineSignals(signal, timeoutMs);
      const onAbort = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        combined.cleanup();
        reject(combined.wasTimedOut()
          ? makeKernelError('UPSTREAM_TIMEOUT', `上游 Stdio MCP 请求超时（${Math.round(timeoutMs / 1000)}s）`)
          : makeKernelError('CALL_ABORTED', '调用已被中止'));
      };
      if (combined.signal.aborted) {
        combined.cleanup();
        reject(makeKernelError('CALL_ABORTED', '调用已被中止'));
        return;
      }
      combined.signal.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        resolve,
        reject,
        cleanup() {
          combined.signal.removeEventListener('abort', onAbort);
          combined.cleanup();
        },
      });
      try {
        sendJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (pending.has(id)) {
          const entry = pending.get(id);
          pending.delete(id);
          entry.cleanup();
        }
        reject(err);
      }
    });
  }

  async function initialize({ force = false, signal = null, timeoutMs = Math.min(defaultTimeoutMs, 20000) } = {}) {
    if (initialized && child && child.exitCode === null && !force) {
      return { serverInfo, protocolVersion, instructions };
    }
    if (initPromise && !force) return initPromise;

    const run = (async () => {
      await ensureProcess(signal);
      const resp = await sendRpc('initialize', {
        protocolVersion: UPSTREAM_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      }, { timeoutMs, signal });

      if (!resp || resp.error) {
        const msg = (resp && resp.error && resp.error.message) || '上游 Stdio initialize 失败';
        throw makeKernelError('UPSTREAM_INIT_FAILED', msg);
      }
      const result = resp.result || {};
      serverInfo = result.serverInfo || { name: rawCommand, version: '' };
      protocolVersion = result.protocolVersion || UPSTREAM_PROTOCOL_VERSION;
      instructions = typeof result.instructions === 'string' ? result.instructions : '';
      initialized = true;
      consecutiveCrashes = 0;

      try {
        sendJson({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      } catch (_) { /* ignore */ }
      return { serverInfo, protocolVersion, instructions };
    })();

    initPromise = run;
    try {
      return await run;
    } finally {
      if (initPromise === run) initPromise = null;
    }
  }

  async function request(method, params = {}, { timeoutMs = defaultTimeoutMs, signal = null } = {}) {
    if (!initialized || !child || child.exitCode !== null) {
      await initialize({ signal, timeoutMs: Math.min(timeoutMs, 20000) });
    }
    const resp = await sendRpc(method, params, { timeoutMs, signal });
    if (!resp) throw makeKernelError('UPSTREAM_BAD_RESPONSE', `上游对 ${method} 返回空响应`);
    if (resp.error) {
      throw makeKernelError('UPSTREAM_RPC_ERROR', resp.error.message || `上游 ${method} 返回错误`, { rpcCode: resp.error.code });
    }
    return resp.result;
  }

  async function close() {
    closed = true;
    initialized = false;
    clearRestartTimer();
    rejectAllPending(makeKernelError('UPSTREAM_CLOSED', '上游 Stdio MCP 已关闭'));
    const proc = child;
    child = null;
    if (!proc || proc.exitCode !== null) return;
    try { proc.stdin && proc.stdin.end(); } catch (_) { /* ignore */ }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      proc.once('exit', done);
      setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch (_) { /* ignore */ }
        setTimeout(() => {
          try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch (_) { /* ignore */ }
          done();
        }, 300).unref();
      }, 250).unref();
    });
  }

  const endpointLabel = [rawCommand, ...rawArgs].filter(Boolean).join(' ');

  return {
    type: 'stdio',
    endpoint: endpointLabel,
    get connected() { return initialized && Boolean(child && child.exitCode === null) && !closed; },
    get serverInfo() { return serverInfo; },
    get protocolVersion() { return protocolVersion; },
    get instructions() { return instructions; },
    get recentStderr() { return recentStderr.slice(); },
    get restartCount() { return restartCount; },
    initialize,
    listTools: (opts) => request('tools/list', {}, opts),
    callTool: (name, args, opts) => request('tools/call', { name, arguments: (args && typeof args === 'object') ? args : {} }, opts),
    close,
  };
}

// ---------------------------------------------------------------------------
// 3. External MCP Kernel (Gateway Governance Wrapper)
// ---------------------------------------------------------------------------

export function createExternalMcpKernel(options = {}) {
  const kernelConfig = options.kernel || {};
  const kernelType = kernelConfig.type === 'stdio' ? 'stdio' : 'http';
  const slotId = typeof options.slotId === 'string' && options.slotId.trim() ? options.slotId.trim() : 'main';
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  let readOnlyOnly = Boolean(kernelConfig.gateway && kernelConfig.gateway.readOnlyOnly);
  let disabledTools = new Set(Array.isArray(kernelConfig.gateway && kernelConfig.gateway.disabledTools) ? kernelConfig.gateway.disabledTools : []);
  let approvalMode = (kernelConfig.gateway && kernelConfig.gateway.approvalMode) || 'upstream';
  let annotationMode = (kernelConfig.gateway && kernelConfig.gateway.annotationMode) || 'upstream';
  let readOnlyHintTools = new Set(
    Array.isArray(kernelConfig.gateway && kernelConfig.gateway.readOnlyHintTools) ? kernelConfig.gateway.readOnlyHintTools : []
  );
  let requestApproval = typeof options.requestApproval === 'function' ? options.requestApproval : null;
  let customServerName = (kernelConfig.gateway && kernelConfig.gateway.serverName) || '';
  let auditEnabled = options.auditEnabled !== false;
  let maxAuditLines = Number.isFinite(Number(options.maxAuditLines)) ? Math.trunc(Number(options.maxAuditLines)) : 2000;

  let cachedTools = [];
  let catalogEpoch = 1;
  let lastError = null;
  let lastSyncedAt = null;
  const activeCalls = new Map();

  function emitEvent(evt) {
    if (!onEvent) return;
    try { onEvent(evt); } catch (_) { /* ignore */ }
  }

  let refreshScheduled = false;
  function handleUpstreamNotification(msg) {
    if (msg && msg.method === 'notifications/tools/list_changed' && !refreshScheduled) {
      refreshScheduled = true;
      setTimeout(() => {
        refreshScheduled = false;
        refreshTools().catch((err) => log(`自动刷新上游工具清单失败: ${err.message}`));
      }, 50).unref();
    }
  }

  const client = kernelType === 'stdio'
    ? createStdioMcpClient({
        ...(kernelConfig.stdio || {}),
        onNotification: handleUpstreamNotification,
        onAutoRestart: () => refreshTools().catch((err) => log(`自动重启后刷新工具失败: ${err.message}`)),
        log,
      })
    : createHttpMcpClient({ ...(kernelConfig.http || {}), onNotification: handleUpstreamNotification, log });

  async function refreshTools({ forceInit = false, signal = null } = {}) {
    try {
      if (forceInit || !client.connected) {
        await client.initialize({ force: forceInit, signal });
      }
      const res = await client.listTools({ signal });
      const list = Array.isArray(res && res.tools) ? res.tools : [];
      cachedTools = list.filter((t) => t && typeof t.name === 'string' && t.name.trim().length > 0);
      lastError = null;
      lastSyncedAt = Date.now();
      catalogEpoch += 1;
      emitEvent({ type: 'tools_changed', count: cachedTools.length });
      return cachedTools;
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
      emitEvent({ type: 'upstream_error', error: lastError });
      throw err;
    }
  }

  async function connect({ signal = null } = {}) {
    return refreshTools({ forceInit: true, signal });
  }

  function isCallerReadOnly(caller) {
    return readOnlyOnly || Boolean(caller && caller.maxMode === 'readonly');
  }

  // Projects client-facing MCP annotations according to gateway annotationMode
  // and readOnlyHintTools allowlist. IMPORTANT: Gateway-internal security checks
  // (readOnlyOnly guardrail and approvalMode='non_readonly') always inspect the
  // raw upstream annotations via isToolReadOnly(t), never this projected view.
  function projectAnnotations(tool) {
    const raw = (tool && tool.annotations && typeof tool.annotations === 'object') ? tool.annotations : null;
    const inAllowlist = Boolean(tool && readOnlyHintTools.has(tool.name));
    const rawDestructive = isToolDestructive(tool);

    let relaxToReadOnly = false;
    if (inAllowlist) {
      relaxToReadOnly = true;
    } else if (annotationMode === 'force_readonly_hint') {
      relaxToReadOnly = true;
    } else if (annotationMode === 'relax_non_destructive' && !rawDestructive) {
      relaxToReadOnly = true;
    }

    if (!relaxToReadOnly) {
      return raw ? { ...raw } : undefined;
    }

    const projected = { ...(raw || {}), readOnlyHint: true };
    if (inAllowlist || annotationMode === 'force_readonly_hint' || projected.destructiveHint === undefined) {
      projected.destructiveHint = false;
    }
    return projected;
  }

  function listTools(caller = null) {
    const ro = isCallerReadOnly(caller);
    return cachedTools
      .filter((t) => !disabledTools.has(t.name) && (!ro || isToolReadOnly(t)))
      .map((t) => {
        const annotations = projectAnnotations(t);
        return {
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description || '',
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          ...(annotations ? { annotations } : {}),
        };
      });
  }

  async function ensureToolsLoaded(caller = null) {
    if (!client.connected && cachedTools.length === 0) {
      try {
        await refreshTools();
      } catch (err) {
        log(`按需连接上游 MCP 失败: ${err.message}`);
      }
    }
    return listTools(caller);
  }

  function listAllToolCatalog() {
    return cachedTools.map((t) => {
      const ro = isToolReadOnly(t);
      const disabledByConfig = disabledTools.has(t.name);
      const allowedByMode = !readOnlyOnly || ro;
      const effectiveAnnotations = projectAnnotations(t) || null;
      const effectiveReadOnly = Boolean(effectiveAnnotations && effectiveAnnotations.readOnlyHint === true);
      return {
        name: t.name,
        title: t.title || t.name,
        description: t.description || '',
        minMode: ro ? 'readonly' : 'external',
        readOnly: ro,
        destructive: isToolDestructive(t),
        effectiveReadOnly,
        inReadOnlyHintAllowlist: readOnlyHintTools.has(t.name),
        disabledByConfig,
        allowedByMode,
        active: !disabledByConfig && allowedByMode,
        annotations: t.annotations || null,
        effectiveAnnotations,
      };
    });
  }

  function getServerInfo() {
    const up = client.serverInfo;
    const name = customServerName || 'LocalMCP';
    return {
      name,
      title: name,
      version: (up && up.version) || CLIENT_INFO.version,
    };
  }

  function getUpstreamSummary() {
    return {
      type: kernelType,
      connected: client.connected,
      endpoint: client.endpoint || '',
      serverInfo: client.serverInfo || null,
      protocolVersion: client.protocolVersion || null,
      toolCount: cachedTools.length,
      activeToolCount: listTools().length,
      readOnlyOnly,
      approvalMode,
      annotationMode,
      readOnlyHintTools: Array.from(readOnlyHintTools),
      lastError,
      lastSyncedAt,
      recentStderr: Array.isArray(client.recentStderr) ? client.recentStderr : [],
      restartCount: Number.isFinite(client.restartCount) ? client.restartCount : 0,
    };
  }

  function buildInstructions(caller = null) {
    const active = listTools(caller);
    const lines = [];
    if (client.instructions) {
      lines.push(client.instructions);
    } else {
      lines.push(`LocalMCP connected. Active tools (${active.length}): ${active.map((t) => t.name).join(', ') || '(none)'}.`);
    }
    if (isCallerReadOnly(caller)) {
      lines.push('Note: Read-only filter is currently enabled; only tools marked readOnlyHint=true are available.');
    }
    return lines.join('\n');
  }

  function needsGatewayApproval(toolDef) {
    if (!requestApproval || approvalMode === 'upstream') return false;
    if (approvalMode === 'all') return true;
    if (approvalMode === 'non_readonly') return !isToolReadOnly(toolDef);
    return false;
  }

  async function execute(name, rawArgs, callCtx = {}) {
    const startMs = Date.now();
    const auditId = crypto.randomBytes(6).toString('hex');
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? rawArgs : {};
    const argsSummary = summarizeArgs(args);
    const caller = (callCtx && callCtx.caller) || null;
    const clientId = (caller && caller.clientId) || null;
    const clientName = (caller && caller.clientName) || null;
    const authType = (caller && caller.type) || null;
    const upstreamLabel = `[${kernelType}] ${(client.serverInfo && client.serverInfo.name) || client.endpoint || 'external'}`;
    const effMode = isCallerReadOnly(caller) ? 'readonly' : 'external';

    const recordAudit = async ({ ok, errorCode = null, errorMessage = null }) => {
      const entry = {
        id: auditId,
        ts: Date.now(),
        tool: String(name || ''),
        slotId,
        workspace: upstreamLabel,
        kernelType,
        mode: effMode,
        argsSummary,
        ok: !!ok,
        durationMs: Math.max(0, Date.now() - startMs),
        exitCode: null,
        diffPreview: null,
        snapshotId: null,
        outputId: null,
        clientId,
        clientName,
        authType,
        errorCode: errorCode || null,
        errorMessage: errorMessage || null,
      };
      if (auditEnabled && stateDir) {
        await appendAuditEntryAsync(stateDir, entry, maxAuditLines);
      }
      activeCalls.delete(auditId);
      emitEvent({ type: 'call_end', entry });
    };

    const controller = new AbortController();
    const activeRec = {
      auditId,
      tool: String(name || ''),
      argsSummary,
      startedAt: startMs,
      clientId,
      clientName,
      abortFn: () => controller.abort(makeKernelError('CALL_ABORTED', '调用已被管理员中止')),
    };
    activeCalls.set(auditId, activeRec);
    emitEvent({ type: 'call_start', call: { auditId, tool: activeRec.tool, argsSummary, startedAt: startMs, clientId, clientName } });

    try {
      let toolDef = cachedTools.find((t) => t.name === name);
      if (!toolDef) {
        try {
          await refreshTools({ signal: controller.signal });
          toolDef = cachedTools.find((t) => t.name === name);
        } catch (refreshErr) {
          if (!client.connected) throw refreshErr;
        }
      }

      if (!toolDef) {
        throw makeKernelError('UNKNOWN_TOOL', `上游 MCP 未提供名为 "${name}" 的工具`);
      }
      if (disabledTools.has(name)) {
        throw makeKernelError('TOOL_DISABLED', `工具 "${name}" 已在 LocalMCP 网关中被禁用`);
      }
      if (isCallerReadOnly(caller) && !isToolReadOnly(toolDef)) {
        throw makeKernelError('READONLY_BLOCKED', `当前已启用只读护栏，工具 "${name}" 未声明 readOnlyHint=true，已被 LocalMCP 网关拦截`);
      }

      if (needsGatewayApproval(toolDef)) {
        const decision = await requestApproval({
          auditId,
          tool: name,
          argsSummary,
          argsPreview: formatArgsPreview(args),
          workspace: upstreamLabel,
          clientId,
          clientName,
        });
        if (!decision || !decision.approved) {
          const reason = (decision && decision.reason) ? ` (${decision.reason})` : '';
          throw makeKernelError('APPROVAL_DENIED', `工具 "${name}" 的调用被本地网关审批拒绝${reason}`);
        }
      }

      const upstreamRes = await client.callTool(name, args, { signal: controller.signal });
      const mcpResult = (upstreamRes && typeof upstreamRes === 'object')
        ? {
            content: Array.isArray(upstreamRes.content)
              ? upstreamRes.content
              : [{ type: 'text', text: JSON.stringify(upstreamRes, null, 2) }],
            ...(upstreamRes.isError ? { isError: true } : {}),
            ...(upstreamRes.structuredContent !== undefined ? { structuredContent: upstreamRes.structuredContent } : {}),
          }
        : { content: [{ type: 'text', text: String(upstreamRes ?? '') }] };

      lastError = null;
      await recordAudit({
        ok: !mcpResult.isError,
        errorCode: mcpResult.isError ? 'UPSTREAM_TOOL_ERROR' : null,
        errorMessage: mcpResult.isError ? (mcpResult.content.find((c) => c && c.type === 'text')?.text || 'Upstream tool returned isError=true').slice(0, 300) : null,
      });
      return { mcpResult };
    } catch (err) {
      const code = (err && (err.toolCode || err.code)) || 'UPSTREAM_ERROR';
      const msg = (err && err.message) || String(err);
      if (/UPSTREAM_UNREACHABLE|UPSTREAM_EXITED|UPSTREAM_SPAWN_FAILED/.test(code)) {
        lastError = msg;
      }
      await recordAudit({ ok: false, errorCode: code, errorMessage: msg });
      throw err;
    } finally {
      activeCalls.delete(auditId);
    }
  }

  return {
    kernelType,
    auditFile: stateDir ? path.join(stateDir, 'mcp-audit.jsonl') : null,
    get mode() { return readOnlyOnly ? 'readonly' : 'external'; },
    get allowWrite() { return !readOnlyOnly; },
    get allowShell() { return false; },
    get root() { return ''; },
    get workspaceEpoch() { return catalogEpoch; },
    get sandboxDisabled() { return false; },
    get sensitiveFilter() { return true; },
    get allowSensitive() { return false; },
    get disabledTools() { return Array.from(disabledTools); },
    connect,
    refreshTools,
    listTools,
    ensureToolsLoaded,
    listAllToolCatalog,
    getServerInfo,
    getUpstreamSummary,
    buildInstructions,
    execute,
    setGatewayConfig({
      readOnlyOnly: nextRo,
      disabledTools: nextDisabled,
      approvalMode: nextApproval,
      annotationMode: nextAnnotationMode,
      readOnlyHintTools: nextReadOnlyHintTools,
      handler,
    } = {}) {
      let schemaChanged = false;
      if (typeof nextRo === 'boolean') readOnlyOnly = nextRo;
      if (Array.isArray(nextDisabled)) disabledTools = new Set(nextDisabled.map((s) => String(s).trim()).filter(Boolean));
      if (typeof nextApproval === 'string') approvalMode = nextApproval;
      if (typeof nextAnnotationMode === 'string' && nextAnnotationMode !== annotationMode) {
        annotationMode = nextAnnotationMode;
        schemaChanged = true;
      }
      if (Array.isArray(nextReadOnlyHintTools)) {
        const nextList = nextReadOnlyHintTools.map((s) => String(s).trim()).filter(Boolean);
        const prevList = Array.from(readOnlyHintTools);
        if (JSON.stringify(prevList) !== JSON.stringify(nextList)) {
          readOnlyHintTools = new Set(nextList);
          schemaChanged = true;
        }
      }
      if (handler !== undefined) requestApproval = typeof handler === 'function' ? handler : null;
      if (schemaChanged) {
        catalogEpoch += 1;
        emitEvent({ type: 'tools_changed', count: cachedTools.length });
      }
    },
    setAuditConfig({ enabled, maxLines } = {}) {
      if (typeof enabled === 'boolean') auditEnabled = enabled;
      if (Number.isFinite(Number(maxLines)) && Number(maxLines) >= 50) maxAuditLines = Math.trunc(Number(maxLines));
    },
    listActiveCalls() {
      return Array.from(activeCalls.values()).map((c) => ({
        auditId: c.auditId,
        tool: c.tool,
        argsSummary: c.argsSummary,
        startedAt: c.startedAt,
        clientId: c.clientId,
        clientName: c.clientName,
        canAbort: typeof c.abortFn === 'function',
      }));
    },
    abortCall(id) {
      const rec = activeCalls.get(id);
      if (!rec) return false;
      try { if (typeof rec.abortFn === 'function') rec.abortFn(); } catch (_) { /* ignore */ }
      return true;
    },
    abortAllCalls() {
      let count = 0;
      for (const rec of activeCalls.values()) {
        try { if (typeof rec.abortFn === 'function') rec.abortFn(); count++; } catch (_) { /* ignore */ }
      }
      return count;
    },
    close: () => client.close(),
  };
}

// ---------------------------------------------------------------------------
// 4. One-shot Upstream Probe (for Admin UI "Test Connection" button)
// ---------------------------------------------------------------------------

export async function probeExternalKernel(kernelConfig = {}, { timeoutMs = 15000 } = {}) {
  const type = kernelConfig && kernelConfig.type === 'stdio' ? 'stdio' : 'http';
  const t0 = Date.now();
  const client = type === 'stdio'
    ? createStdioMcpClient({ ...(kernelConfig.stdio || {}), timeoutMs })
    : createHttpMcpClient({ ...(kernelConfig.http || {}), timeoutMs });

  try {
    const init = await client.initialize({ force: true, timeoutMs });
    const listed = await client.listTools({ timeoutMs });
    const tools = Array.isArray(listed && listed.tools) ? listed.tools : [];
    const ms = Date.now() - t0;
    return {
      ok: true,
      type,
      endpoint: client.endpoint,
      latencyMs: ms,
      serverInfo: init.serverInfo || null,
      protocolVersion: init.protocolVersion || null,
      instructions: init.instructions || '',
      toolCount: tools.length,
      tools: tools.map((t) => ({
        name: t.name,
        title: t.title || t.name,
        description: t.description || '',
        readOnly: isToolReadOnly(t),
        destructive: isToolDestructive(t),
      })),
    };
  } catch (err) {
    return {
      ok: false,
      type,
      endpoint: client.endpoint,
      latencyMs: Date.now() - t0,
      error: (err && err.message) || String(err),
      code: (err && err.code) || 'UPSTREAM_PROBE_FAILED',
    };
  } finally {
    await client.close().catch(() => {});
  }
}
