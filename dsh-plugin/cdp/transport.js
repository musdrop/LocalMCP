// Chrome DevTools Protocol (CDP) transport, dedicated browser launcher,
// WebSocket client, and Gemini tab matching (loopback-only, zero dependencies).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { extractGeminiChatId } from '../chat-identity.js';
export { extractGeminiChatId };

export const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
export const DEFAULT_DEDICATED_CDP_PORT = 9333;
export const DEFAULT_DEDICATED_CDP_URL = `http://127.0.0.1:${DEFAULT_DEDICATED_CDP_PORT}`;
export const GEMINI_APP_URL = 'https://gemini.google.com/app';

export const CDP_HTTP_TIMEOUT_MS = 3000;
export const CDP_WS_CONNECT_TIMEOUT_MS = 30000; // generous for Chrome 136+ "Allow remote debugging" prompt
export const CDP_CMD_TIMEOUT_MS = 10000;

const inFlightLaunches = new Map();
let movingProfile = false;
let profileGeneration = 0;

// The manual launch button and all implicit launches share this guard.
export async function withIdleChromeLauncher(move) {
  if (movingProfile || inFlightLaunches.size) return false;
  movingProfile = true;
  try { return await move(); }
  finally { movingProfile = false; profileGeneration++; }
}

export function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function assertLoopbackWsUrl(wsUrl) {
  const raw = String(wsUrl || '').trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new Error(`Invalid CDP WebSocket URL "${raw}".`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported CDP WebSocket protocol "${parsed.protocol}". Expected ws: or wss:.`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback CDP WebSocket host "${parsed.hostname}". Only localhost / 127.0.0.1 / ::1 is allowed.`);
  }
  return raw;
}

export function isLoopbackPortOpen(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) { /* ignore */ }
      resolve(open);
    };
    const socket = net.createConnection({ host: '127.0.0.1', port: p });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export function resolveDedicatedChromeProfileDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.LOCALMCP_CHROME_PROFILE_DIR) {
    return path.resolve(process.env.LOCALMCP_CHROME_PROFILE_DIR);
  }
  const home = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(os.homedir(), '.dsh');
  return path.join(home, 'localmcp-chrome-profile');
}

export function findChromeExecutable(overrideBin) {
  const explicit = String(overrideBin || process.env.LOCALMCP_CHROME_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pfx86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    );
  }
  for (const bin of candidates) {
    try {
      if (bin && fs.existsSync(bin)) return bin;
    } catch (_) { /* ignore */ }
  }
  return '';
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithTimeout(fetchImpl, url, options = {}, signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('CDP HTTP request timed out')), CDP_HTTP_TIMEOUT_MS);
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw signal.reason || new Error('Aborted');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetchImpl(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export function normalizeCdpUrl(rawUrl) {
  const input = String(rawUrl || process.env.LOCALMCP_CDP_URL || DEFAULT_CDP_URL).trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch (_) {
    throw new Error(`Invalid CDP URL "${input}". Expected loopback URL like http://127.0.0.1:9222.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported CDP URL protocol "${parsed.protocol}". Use http://127.0.0.1:<port> or ws://127.0.0.1:<port>/devtools/browser/...`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback CDP host "${parsed.hostname}". Only localhost / 127.0.0.1 / ::1 is allowed.`);
  }
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export async function launchDedicatedChrome({
  cdpUrl = DEFAULT_DEDICATED_CDP_URL,
  profileDir,
  chromeBin,
  startUrl = GEMINI_APP_URL,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  readyTimeoutMs = 10000,
  signal,
} = {}) {
  if (movingProfile) throw new Error('正在迁移独立浏览器配置，请稍后再启动。');
  const normalized = normalizeCdpUrl(cdpUrl);
  const existingLock = inFlightLaunches.get(normalized);
  if (existingLock) {
    return existingLock;
  }

  const launchPromise = (async () => {
    const parsed = new URL(normalized);
    const port = Number(parsed.port) || DEFAULT_DEDICATED_CDP_PORT;
    const resolvedProfileDir = resolveDedicatedChromeProfileDir(profileDir);

    try {
      const res = await fetchWithTimeout(fetchImpl, `${normalized}/json/list`, { method: 'GET' }, signal);
      if (res.ok) {
        const rawTabs = await res.json();
        return {
          launched: false,
          alreadyRunning: true,
          cdpUrl: normalized,
          port,
          profileDir: resolvedProfileDir,
          rawTabs,
        };
      }
    } catch (_) { /* not running yet */ }

    const exe = findChromeExecutable(chromeBin);
    if (!exe) {
      throw new Error(
        '未找到本机 Chrome / Edge 可执行文件，无法自动启动独立 CDP 调试浏览器。\n' +
        '请设置环境变量 LOCALMCP_CHROME_BIN 指向 chrome.exe，或手动启动 Chrome 并开启 --remote-debugging-port=9333。',
      );
    }

    fs.mkdirSync(resolvedProfileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${resolvedProfileDir}`,
      '--disk-cache-size=67108864',
      '--no-first-run',
      '--no-default-browser-check',
      startUrl,
    ];
    const child = spawnImpl(exe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    if (child && typeof child.unref === 'function') child.unref();

    const deadline = Date.now() + readyTimeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (signal && signal.aborted) break;
      await sleep(250, signal);
      try {
        const res = await fetchWithTimeout(fetchImpl, `${normalized}/json/list`, { method: 'GET' }, signal);
        if (res.ok) {
          const rawTabs = await res.json();
          return {
            launched: true,
            alreadyRunning: false,
            pid: child && child.pid,
            cdpUrl: normalized,
            port,
            profileDir: resolvedProfileDir,
            chromeBin: exe,
            rawTabs,
          };
        }
        lastErr = new Error(`HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
    }

    throw new Error(
      `已启动独立 CDP 浏览器（${exe}，配置目录：${resolvedProfileDir}），但等待 ${normalized}/json/list 就绪超时。` +
      (lastErr ? `（${lastErr.message || String(lastErr)}）` : ''),
    );
  })();

  inFlightLaunches.set(normalized, launchPromise);
  try {
    return await launchPromise;
  } finally {
    if (inFlightLaunches.get(normalized) === launchPromise) {
      inFlightLaunches.delete(normalized);
    }
  }
}

function getDefaultDevToolsActivePortCandidates() {
  const out = [];
  if (process.env.LOCALMCP_DEVTOOLS_ACTIVE_PORT) {
    out.push(process.env.LOCALMCP_DEVTOOLS_ACTIVE_PORT);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    out.push(path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'));
    out.push(path.join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort'));
    out.push(path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
    out.push(path.join(appSupport, 'Google', 'Chrome', 'DevToolsActivePort'));
    out.push(path.join(appSupport, 'Microsoft Edge', 'DevToolsActivePort'));
  } else {
    const cfg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    out.push(path.join(cfg, 'google-chrome', 'DevToolsActivePort'));
    out.push(path.join(cfg, 'chromium', 'DevToolsActivePort'));
    out.push(path.join(cfg, 'microsoft-edge', 'DevToolsActivePort'));
  }
  return out;
}

export function discoverDevToolsActivePort({ candidates } = {}) {
  const list = Array.isArray(candidates) ? candidates : getDefaultDevToolsActivePortCandidates();
  for (const filePath of list) {
    try {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length < 2) continue;
      const port = Number(lines[0]);
      const wsPath = lines[1];
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      if (!wsPath.startsWith('/')) continue;
      return {
        port,
        wsPath,
        wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
        filePath,
      };
    } catch (_) { /* try next */ }
  }
  return null;
}

export function isGeminiUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === 'gemini.google.com' || host.endsWith('.gemini.google.com');
  } catch (_) {
    return false;
  }
}

export function extractGeminiAccountIndex(urlStr) {
  if (!isGeminiUrl(urlStr)) return '';
  try {
    const u = new URL(urlStr);
    const m = u.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    return m ? m[1] : '';
  } catch (_) {
    return '';
  }
}

export function isGeminiBlankAppUrl(urlStr) {
  if (!isGeminiUrl(urlStr)) return false;
  try {
    const u = new URL(urlStr);
    return /^\/(?:(?:u\/\d+\/)?app)?\/?$/.test(u.pathname);
  } catch (_) {
    return false;
  }
}

export function isGeminiChatUrl(urlStr) {
  return Boolean(extractGeminiChatId(urlStr));
}

export function matchesGeminiAccount(url, boundUrl) {
  const pinned = extractGeminiAccountIndex(boundUrl);
  const actual = extractGeminiAccountIndex(url);
  // An unprefixed /app is the default account. An explicit /u/N must stay explicit.
  return pinned ? actual === pinned : !actual || actual === '0';
}

export function selectMatchingGeminiTab(tabs, binding, isManaged) {
  if (!binding || !Array.isArray(tabs) || tabs.length === 0) return null;
  const boundChatId = binding.chatUrl ? extractGeminiChatId(binding.chatUrl) : null;
  if (boundChatId) {
    const matches = tabs.filter(t => t && extractGeminiChatId(t.url) === boundChatId && matchesGeminiAccount(t.url, binding.chatUrl));
    const original = t => binding.tabId && (t.id === binding.tabId || t.targetId === binding.tabId);
    // Preflight may have recreated a parked chat before the next delivery
    // updates binding.tabId. Prefer that page over a user-opened duplicate.
    const managed = isManaged ? matches.filter(isManaged) : [];
    return managed.find(original) || managed[0] || matches.find(original) || matches[0] || null;
  }
  if (binding.chatUrl) return null;
  if (binding.tabId) {
    const byId = tabs.find((t) => t && (t.id === binding.tabId || t.targetId === binding.tabId));
    if (byId && isGeminiBlankAppUrl(byId.url)) {
      return byId;
    }
  }
  return null;
}

export function buildCdpSetupHint(cdpUrl = DEFAULT_CDP_URL) {
  let port = '9222';
  try { port = new URL(cdpUrl).port || '9222'; } catch (_) { /* ignore */ }
  return [
    `无法连接到本地 Chrome CDP（${cdpUrl}）。`,
    `请先开启 Chrome / Edge 远程调试端口：`,
    `  - Chrome 136+：地址栏打开 chrome://inspect/#remote-debugging 并开启远程调试（首次连接时请在 Chrome 弹窗点击「允许」）；`,
    `  - 或独立启动一个常驻 Chrome 窗口：chrome.exe --remote-debugging-port=${port} --user-data-dir="%LOCALAPPDATA%\\LocalMCP-Chrome-Profile"`,
  ].join('\n');
}

export function createCdpClient(wsUrl, {
  WebSocketImpl = globalThis.WebSocket,
  signal,
  connectTimeoutMs = CDP_WS_CONNECT_TIMEOUT_MS,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('Current Node.js runtime does not provide global WebSocket (Node >= 22 required).');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let closed = false;
    let nextId = 1;
    const pending = new Map();
    const ws = new WebSocketImpl(wsUrl);

    const openTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        closed = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        try { ws.close(); } catch (_) { /* ignore */ }
        reject(new Error(`CDP WebSocket connect timed out (${wsUrl}). If Chrome showed a remote-debugging consent dialog, click Allow and retry.`));
      }
    }, connectTimeoutMs);
    if (typeof openTimer.unref === 'function') openTimer.unref();

    function failAll(err) {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        if (typeof entry.cleanup === 'function') entry.cleanup();
        entry.reject(err);
      }
      pending.clear();
    }

    const onAbort = () => {
      const err = (signal && signal.reason) || new Error('Aborted');
      clearTimeout(openTimer);
      closed = true;
      try { ws.close(); } catch (_) { /* ignore */ }
      failAll(err);
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(openTimer);
        closed = true;
        try { ws.close(); } catch (_) { /* ignore */ }
        reject(signal.reason || new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      resolve({
        wsUrl,
        isOpen() {
          return !closed;
        },
        send(method, params = {}, sessionId = undefined, { signal: cmdSignal, timeoutMs: cmdTimeoutOverrideMs } = {}) {
          if (closed) {
            return Promise.reject(new Error('CDP connection is closed'));
          }
          if (cmdSignal && cmdSignal.aborted) {
            return Promise.reject(cmdSignal.reason || new Error(`CDP command "${method}" aborted`));
          }
          return new Promise((resCmd, rejCmd) => {
            const id = nextId++;
            const onCmdAbort = () => {
              const entry = pending.get(id);
              if (!entry) return;
              pending.delete(id);
              clearTimeout(entry.timer);
              if (typeof entry.cleanup === 'function') entry.cleanup();
              rejCmd((cmdSignal && cmdSignal.reason) || new Error(`CDP command "${method}" aborted`));
            };
            const cleanup = () => {
              if (cmdSignal) cmdSignal.removeEventListener('abort', onCmdAbort);
            };
            const cmdTimeoutMs = Number.isFinite(cmdTimeoutOverrideMs) && cmdTimeoutOverrideMs > 0
              ? cmdTimeoutOverrideMs
              : CDP_CMD_TIMEOUT_MS;
            const timer = setTimeout(() => {
              pending.delete(id);
              cleanup();
              const timeout = new Error(`CDP command "${method}" timed out`);
              if (method === 'Runtime.evaluate') {
                rejCmd(Object.assign(new Error('Gemini 网页标签页无响应，可能已休眠。请点「打开对话」，等网页加载完成后重新检查。', { cause: timeout }), {
                  code: 'CDP_EVALUATE_TIMEOUT',
                }));
              } else rejCmd(timeout);
            }, cmdTimeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
            if (cmdSignal) {
              cmdSignal.addEventListener('abort', onCmdAbort, { once: true });
            }
            pending.set(id, { resolve: resCmd, reject: rejCmd, timer, cleanup });
            try {
              const payload = sessionId
                ? { id, method, params, sessionId }
                : { id, method, params };
              ws.send(JSON.stringify(payload));
            } catch (err) {
              clearTimeout(timer);
              cleanup();
              pending.delete(id);
              rejCmd(err);
            }
          });
        },
        close() {
          closed = true;
          clearTimeout(openTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
          failAll(new Error('CDP connection closed'));
          try { ws.close(); } catch (_) { /* ignore */ }
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch (_) {
        return;
      }
      if (!msg || typeof msg.id !== 'number') return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (typeof entry.cleanup === 'function') entry.cleanup();
      if (msg.error) {
        entry.reject(new Error(`CDP error (${msg.error.code ?? 'unknown'}): ${msg.error.message || 'failed'}`));
      } else {
        entry.resolve(msg.result || {});
      }
    });

    ws.addEventListener('error', (ev) => {
      const err = new Error((ev && ev.message) || `CDP WebSocket error (${wsUrl})`);
      clearTimeout(openTimer);
      closed = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        failAll(err);
      }
    });

    ws.addEventListener('close', () => {
      clearTimeout(openTimer);
      closed = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      const err = new Error('CDP WebSocket closed');
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        failAll(err);
      }
    });
  });
}

export async function evalJson(client, expression, sessionId = undefined, options = undefined) {
  const res = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId, options);
  if (res && res.exceptionDetails) {
    const msg = (res.exceptionDetails.exception && res.exceptionDetails.exception.description)
      || res.exceptionDetails.text
      || 'Runtime.evaluate exception';
    throw new Error(msg);
  }
  return res && res.result ? res.result.value : undefined;
}

export async function resolveCdpTransport({
  cdpUrl,
  chromeBin,
  profileDir,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  devToolsActivePortCandidates,
  autoLaunchChrome = process.env.LOCALMCP_CDP_AUTO_LAUNCH !== '0',
  signal,
} = {}) {
  const generation = profileGeneration;
  const hasExplicitUrl = Boolean(cdpUrl || process.env.LOCALMCP_CDP_URL);
  const normalized = normalizeCdpUrl(cdpUrl);
  if (normalized.startsWith('ws://') || normalized.startsWith('wss://')) {
    return { mode: 'browser-ws', wsUrl: normalized, displayUrl: normalized };
  }

  const preferDedicated = Boolean(
    !hasExplicitUrl &&
    !devToolsActivePortCandidates &&
    process.env.LOCALMCP_CDP_USE_DEFAULT_CHROME !== '1',
  );

  const httpCandidates = [];
  if (preferDedicated && DEFAULT_DEDICATED_CDP_URL !== normalized) {
    httpCandidates.push(DEFAULT_DEDICATED_CDP_URL);
  }
  httpCandidates.push(normalized);

  let httpErr = null;
  for (const base of httpCandidates) {
    try {
      const res = await fetchWithTimeout(fetchImpl, `${base}/json/list`, { method: 'GET' }, signal);
      if (res.ok) {
        const rawTabs = await res.json();
        return { mode: 'http', baseUrl: base, displayUrl: base, rawTabs };
      }
      httpErr = new Error(`CDP /json/list returned HTTP ${res.status}`);
    } catch (err) {
      httpErr = err;
    }
  }

  const allowDedicatedAuto = Boolean(
    autoLaunchChrome &&
    fetchImpl === globalThis.fetch &&
    !devToolsActivePortCandidates &&
    process.env.LOCALMCP_CDP_USE_DEFAULT_CHROME !== '1',
  );
  if (allowDedicatedAuto && findChromeExecutable(chromeBin)) {
    if (generation !== profileGeneration) throw new Error('独立浏览器配置已变化，请重试。');
    const dedicatedUrl = hasExplicitUrl ? normalized : DEFAULT_DEDICATED_CDP_URL;
    const launched = await launchDedicatedChrome({
      cdpUrl: dedicatedUrl,
      chromeBin,
      profileDir,
      fetchImpl,
      signal,
    });
    return { mode: 'http', baseUrl: launched.cdpUrl, displayUrl: launched.cdpUrl, rawTabs: launched.rawTabs || [] };
  }

  const dap = discoverDevToolsActivePort({ candidates: devToolsActivePortCandidates });
  if (dap) {
    if (WebSocketImpl === globalThis.WebSocket) {
      const open = await isLoopbackPortOpen(dap.port, 1200);
      if (!open) {
        throw new Error(
          `检测到残留的 Chrome DevToolsActivePort 文件（${dap.filePath}，端口 ${dap.port}），但本机 127.0.0.1:${dap.port} 当前未监听。\n` +
          `请运行 /gemini cdp launch 启动独立调试浏览器（${DEFAULT_DEDICATED_CDP_URL}），或在 Chrome 打开 chrome://inspect/#remote-debugging 开启远程调试。`,
        );
      }
    }
    return { mode: 'browser-ws', wsUrl: dap.wsUrl, displayUrl: dap.wsUrl };
  }

  const detail = (httpErr && httpErr.message) || String(httpErr);
  throw new Error(`${buildCdpSetupHint(preferDedicated ? DEFAULT_DEDICATED_CDP_URL : normalized)}\n（底层错误：${detail}）`);
}

export async function listGeminiTabs({
  cdpUrl,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  devToolsActivePortCandidates,
  sharedBrowserClient = null,
  autoLaunchChrome = false,
  signal,
} = {}) {
  const transport = await resolveCdpTransport({
    cdpUrl,
    fetchImpl,
    WebSocketImpl,
    devToolsActivePortCandidates,
    autoLaunchChrome,
    signal,
  });

  if (transport.mode === 'http') {
    const tabs = [];
    for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
      if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
      if (!isGeminiUrl(t.url)) continue;
      const wsUrl = assertLoopbackWsUrl(t.webSocketDebuggerUrl);
      tabs.push({
        id: String(t.id || ''),
        title: String(t.title || ''),
        url: String(t.url || ''),
        wsUrl,
      });
    }
    return { ok: true, mode: 'http', cdpUrl: transport.displayUrl, count: tabs.length, tabs };
  }

  const ownsClient = !sharedBrowserClient || !sharedBrowserClient.isOpen() || sharedBrowserClient.wsUrl !== transport.wsUrl;
  const client = ownsClient
    ? await createCdpClient(transport.wsUrl, { WebSocketImpl, signal })
    : sharedBrowserClient;
  try {
    const res = await client.send('Target.getTargets', {}, undefined, { signal });
    const infos = Array.isArray(res && res.targetInfos) ? res.targetInfos : [];
    const tabs = [];
    for (const t of infos) {
      if (!t || t.type !== 'page') continue;
      if (!isGeminiUrl(t.url)) continue;
      tabs.push({
        id: String(t.targetId || ''),
        title: String(t.title || ''),
        url: String(t.url || ''),
        wsUrl: transport.wsUrl,
      });
    }
    return { ok: true, mode: 'browser-ws', cdpUrl: transport.displayUrl, count: tabs.length, tabs };
  } finally {
    if (ownsClient) client.close();
  }
}

export async function openHttpTab(baseUrl, targetUrl, { fetchImpl, signal }) {
  const endpoint = `${baseUrl}/json/new?${encodeURIComponent(targetUrl)}`;
  let res = await fetchWithTimeout(fetchImpl, endpoint, { method: 'PUT' }, signal);
  if (res.status === 405) {
    res = await fetchWithTimeout(fetchImpl, endpoint, { method: 'GET' }, signal);
  }
  if (!res.ok) throw new Error(`CDP /json/new returned HTTP ${res.status}`);
  const t = await res.json();
  if (!t || !t.webSocketDebuggerUrl) {
    throw new Error('CDP /json/new did not return webSocketDebuggerUrl');
  }
  const wsUrl = assertLoopbackWsUrl(t.webSocketDebuggerUrl);
  return {
    id: String(t.id || ''),
    title: String(t.title || ''),
    url: String(t.url || targetUrl),
    wsUrl,
  };
}
