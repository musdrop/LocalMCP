import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.join(ROOT_DIR, 'src', 'ui');
const APP_URL = pathToFileURL(path.join(UI_DIR, 'app.js')).href;
const API_URL = pathToFileURL(path.join(UI_DIR, 'api.js')).href;

let caseCounter = 0;

function makeStatus(overrides = {}) {
  const base = {
    version: '0.4.0-test',
    panelPort: 8765,
    mode: 'readonly',
    workspaceRoot: 'C:\\demo-ws',
    defaultWorkspaceRoot: 'C:\\demo-ws',
    ownerToken: 't'.repeat(48),
    allToolNames: ['read_file', 'list_dir'],
    pendingMcpRestart: [],
    pendingPanelRestart: [],
    pendingOAuth: [],
    pendingApprovals: [],
    activeCalls: [],
    slots: [],
    tunnel: { enabled: false, state: 'disabled', ok: false, provider: 'none', recentLogs: [] },
    mcp: {
      running: true,
      paused: false,
      state: 'running',
      port: 8766,
      endpointUrl: 'http://127.0.0.1:8766/mcp',
    },
    config: {
      panel: { host: '127.0.0.1', port: 8765, persistAdminToken: true, autoOpenBrowser: false },
      mcp: { host: '127.0.0.1', port: 8766, authEnabled: true, maxBodyBytes: 4 * 1024 * 1024, maxSessions: 100 },
      kernel: {
        type: 'builtin',
        http: { url: '', bearerToken: '', headers: {}, timeoutMs: 120000 },
        stdio: { command: '', args: [], cwd: '', env: {}, timeoutMs: 120000 },
        gateway: { readOnlyOnly: false, approvalMode: 'none', approvalTimeoutSec: 60, annotationMode: 'warn', disabledTools: [], readOnlyHintTools: [] },
      },
      publishing: { provider: 'none', publicBaseUrl: '', forcePublicOrigin: false, cloudflared: { autoDownload: false, tunnelToken: '' }, ssh: { binary: 'ssh' }, tailscale: { binary: 'tailscale' } },
      workspace: { root: 'C:\\demo-ws', presets: [], disabledTools: [], skipDirs: [], commandTimeoutMs: 30000, requireApproval: 'none', approvalTimeoutSec: 60, snapshotsEnabled: true, maxSnapshots: 50, extraSensitivePatterns: [] },
      oauth: { accessTokenTtlSec: 3600, refreshTokenTtlSec: 86400, authCodeTtlSec: 120 },
      logging: { auditEnabled: true, maxAuditLines: 2000 },
    },
  };
  return { ...base, ...overrides };
}

function jsonResponse(data, status = 200) {
  const payload = JSON.stringify({ ok: status >= 200 && status < 300, data });
  return {
    ok: status >= 200 && status < 300,
    status,
    body: { cancel: async () => {} },
    text: async () => payload,
  };
}

function errorResponse(status, code, message) {
  const payload = JSON.stringify({ ok: false, error: { code, message } });
  return {
    ok: false,
    status,
    body: { cancel: async () => {} },
    text: async () => payload,
  };
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();

  function setTimeoutFn(fn, delay = 0, ...args) {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, { id, fn, args, due: now + ms, interval: null });
    return id;
  }

  function clearTimeoutFn(id) {
    timers.delete(id);
  }

  function setIntervalFn(fn, delay = 0, ...args) {
    const id = nextId++;
    const ms = Math.max(1, Number(delay) || 1);
    timers.set(id, { id, fn, args, due: now + ms, interval: ms });
    return id;
  }

  function clearIntervalFn(id) {
    timers.delete(id);
  }

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function advance(ms) {
    const target = now + ms;
    while (true) {
      await flushMicrotasks();
      let next = null;
      for (const t of timers.values()) {
        if (t.due <= target && (!next || t.due < next.due || (t.due === next.due && t.id < next.id))) {
          next = t;
        }
      }
      if (!next) break;
      now = next.due;
      if (next.interval !== null) {
        next.due = now + next.interval;
      } else {
        timers.delete(next.id);
      }
      next.fn(...next.args);
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  return {
    get now() { return now; },
    get activeCount() { return timers.size; },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    setInterval: setIntervalFn,
    clearInterval: clearIntervalFn,
    advance,
    flushMicrotasks,
    timers,
  };
}

function createFakeDom(initialHash = '#/overview') {
  class FakeEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      const set = this._listeners.get(type);
      if (set) set.delete(fn);
    }
    dispatchEvent(event) {
      if (!event.target) event.target = this;
      const set = this._listeners.get(event.type);
      if (set) {
        for (const fn of Array.from(set)) fn.call(this, event);
      }
      return true;
    }
  }

  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromAttr(val) {
      this._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
      this._el._className = Array.from(this._set).join(' ');
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._syncToAttr();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToAttr();
    }
    toggle(name, force) {
      const shouldAdd = force !== undefined ? Boolean(force) : !this._set.has(name);
      if (shouldAdd) this._set.add(name);
      else this._set.delete(name);
      this._syncToAttr();
      return shouldAdd;
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeNode extends FakeEventTarget {
    constructor(nodeType, tagName = '') {
      super();
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toUpperCase() : '';
      this.childNodes = [];
      this.parentNode = null;
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) {
        if (typeof n === 'string') {
          this.appendChild(new FakeTextNode(n));
        } else if (n) {
          this.appendChild(n);
        }
      }
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class FakeTextNode extends FakeNode {
    constructor(text) {
      super(3, '');
      this._text = String(text ?? '');
    }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v ?? ''); }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1, tagName);
      this._attrs = new Map();
      this._className = '';
      this.classList = new FakeClassList(this);
      this.dataset = {};
      this.hidden = false;
      this.disabled = false;
      this.readOnly = false;
      this.open = false;
      this._value = '';
      this.defaultValue = '';
      this.checked = false;
      this.defaultChecked = false;
      this.type = '';
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v ?? '');
      this.classList._syncFromAttr(this._className);
    }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.replaceChildren(new FakeTextNode(v));
    }
    setAttribute(k, v) {
      const str = String(v ?? '');
      this._attrs.set(k, str);
      if (k === 'class') this.className = str;
      else if (k === 'type') this.type = str;
      else if (k === 'hidden') this.hidden = true;
      else if (k === 'disabled') this.disabled = true;
      else if (k === 'readonly') this.readOnly = true;
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = str;
      }
    }
    getAttribute(k) {
      if (k === 'class') return this._className || null;
      if (this._attrs.has(k)) return this._attrs.get(k);
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (Object.prototype.hasOwnProperty.call(this.dataset, key)) return String(this.dataset[key]);
      }
      return null;
    }
    focus() {
      doc.activeElement = this;
    }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    showModal() { this.open = true; }
    close() { this.open = false; }
    click() {
      this.dispatchEvent({ type: 'click', target: this, stopPropagation() {}, preventDefault() {} });
    }
    dispatchEvent(event) {
      const evt = event || { type: '' };
      if (!evt.target) evt.target = this;
      let cur = this;
      while (cur) {
        if (typeof FakeEventTarget.prototype.dispatchEvent === 'function') {
          const set = cur._listeners && cur._listeners.get(evt.type);
          if (set) {
            for (const fn of Array.from(set)) fn.call(cur, evt);
          }
        }
        cur = cur.parentNode;
      }
      return true;
    }
    matches(selector) {
      const s = selector.trim();
      if (!s) return false;
      if (s.includes(',')) return s.split(',').some((part) => this.matches(part));
      const parts = s.split(/\s+/);
      const last = parts[parts.length - 1];
      if (!matchSimple(this, last)) return false;
      if (parts.length === 1) return true;
      let ancestor = this.parentNode;
      const prefix = parts.slice(0, -1).join(' ');
      while (ancestor) {
        if (ancestor.nodeType === 1 && ancestor.matches(prefix)) return true;
        ancestor = ancestor.parentNode;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(selector)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function matchSimple(el, sel) {
    let rest = sel;
    const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '#') {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/.exec(rest);
        if (!m) return false;
        const attrVal = el.getAttribute(m[1]);
        if (m[2] !== undefined) {
          if (attrVal !== m[2]) return false;
        } else {
          if (attrVal === null && !Object.prototype.hasOwnProperty.call(el.dataset, m[1].replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()))) {
            return false;
          }
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  const byId = new Map();
  const register = (tag, id, attrs = {}) => {
    const node = new FakeElement(tag);
    node.id = id;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'hidden') node.hidden = Boolean(v);
      else if (k === 'className') node.className = v;
      else node.setAttribute(k, v);
    }
    byId.set(id, node);
    return node;
  };

  const htmlEl = new FakeElement('html');
  const bodyEl = new FakeElement('body');
  htmlEl.appendChild(bodyEl);

  const doc = new FakeEventTarget();
  doc.hidden = false;
  doc.documentElement = htmlEl;
  doc.body = bodyEl;
  doc.activeElement = bodyEl;
  doc.createElement = (tag) => new FakeElement(tag);
  doc.createElementNS = (_, tag) => new FakeElement(tag);
  doc.createTextNode = (text) => new FakeTextNode(text);
  doc.getElementById = (id) => {
    const cached = byId.get(id);
    if (cached && bodyEl.contains(cached)) return cached;
    return bodyEl.querySelector(`#${id}`) || cached || null;
  };
  doc.querySelectorAll = (sel) => bodyEl.querySelectorAll(sel);
  doc.querySelector = (sel) => bodyEl.querySelector(sel);

  // Mount key elements matching src/ui/index.html
  const authGate = register('div', 'authGate', { hidden: true, className: 'auth-gate' });
  const authTokenInput = register('input', 'authTokenInput', { type: 'password' });
  const authGateError = register('div', 'authGateError', { hidden: true });
  const btnAuthSubmit = register('button', 'btnAuthSubmit');
  authGate.appendChild(authTokenInput);
  authGate.appendChild(authGateError);
  authGate.appendChild(btnAuthSubmit);
  bodyEl.appendChild(authGate);

  const sidebar = register('aside', 'sidebar', { className: 'sidebar' });
  const mainNav = register('nav', 'mainNav', { className: 'nav' });
  for (const route of ['overview', 'network', 'workspace', 'security', 'oauth', 'logs', 'settings']) {
    const a = new FakeElement('a');
    a.className = 'nav-item';
    a.setAttribute('data-route', route);
    a.setAttribute('data-icon', 'home');
    const slot = new FakeElement('span');
    slot.className = 'nav-icon';
    a.appendChild(slot);
    mainNav.appendChild(a);
  }
  sidebar.appendChild(mainNav);
  for (const id of ['sidebarVersion', 'miniStatusDot', 'miniStatusText', 'miniStatusSub']) {
    sidebar.appendChild(register('div', id));
  }
  bodyEl.appendChild(sidebar);

  for (const id of [
    'btnOpenNav', 'btnCloseNav', 'pageTitle', 'pageSubtitle',
    'globalMcpPill', 'btnGlobalStart', 'btnGlobalPause', 'btnGlobalRestart',
    'btnGlobalStop', 'btnGlobalKill', 'btnRefresh', 'btnTheme',
    'liveApprovalHost', 'liveActivityBar', 'tunnelChangedBanner',
    'tunnelChangedUrl', 'btnCopyChangedUrl', 'btnDismissChangedUrl',
    'pendingBanner', 'pendingBannerTitle', 'pendingBannerText', 'btnApplyRestart',
    'panelRestartBanner', 'connectionBanner', 'connectionBannerTitle',
    'connectionBannerText', 'btnConnRetry', 'btnConnReload',
    'viewRoot', 'toastRoot', 'confirmDialog', 'confirmTitle', 'confirmMessage',
    'btnConfirmCancel', 'btnConfirmOk', 'folderPickerDialog', 'dirPickerBody',
    'btnDirClose', 'btnDirCancel', 'btnDirSelect',
  ]) {
    const tag = id.startsWith('btn') ? 'button' : (id.endsWith('Dialog') ? 'dialog' : (id === 'viewRoot' ? 'main' : 'div'));
    const hidden = ['liveApprovalHost', 'liveActivityBar', 'tunnelChangedBanner', 'pendingBanner', 'panelRestartBanner', 'connectionBanner'].includes(id);
    bodyEl.appendChild(register(tag, id, { hidden }));
  }

  // Initial static bootState inside #viewRoot
  const bootState = register('section', 'bootState', { className: 'card boot-state' });
  byId.get('viewRoot').appendChild(bootState);

  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const win = new FakeEventTarget();
  const location = { hash: initialHash, pathname: '/panel' };
  const history = {
    replaceState: (_, __, nextUrl) => {
      const idx = String(nextUrl).indexOf('#');
      location.hash = idx >= 0 ? String(nextUrl).slice(idx) : '';
    },
  };
  const navigator = { onLine: true };

  return {
    Node: FakeNode,
    document: doc,
    window: win,
    location,
    history,
    localStorage,
    navigator,
    byId,
    CustomEvent: class FakeCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
  };
}

function createMockSseStream() {
  const encoder = new TextEncoder();
  const queue = [];
  let pendingResolve = null;
  let closed = false;
  let cancelCount = 0;

  const reader = {
    read: () => {
      if (closed) return Promise.resolve({ done: true, value: undefined });
      if (queue.length > 0) {
        const chunk = queue.shift();
        if (chunk === null) {
          closed = true;
          return Promise.resolve({ done: true, value: undefined });
        }
        return Promise.resolve({ done: false, value: encoder.encode(chunk) });
      }
      return new Promise((resolve) => {
        pendingResolve = resolve;
      });
    },
    cancel: async () => {
      cancelCount += 1;
      closed = true;
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        r({ done: true, value: undefined });
      }
    },
  };

  return {
    response: {
      ok: true,
      status: 200,
      body: {
        getReader: () => reader,
        cancel: () => reader.cancel(),
      },
    },
    push(text) {
      if (closed) return;
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        r({ done: false, value: encoder.encode(text) });
      } else {
        queue.push(text);
      }
    },
    end() {
      if (closed) return;
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        closed = true;
        r({ done: true, value: undefined });
      } else {
        queue.push(null);
      }
    },
    get cancelCount() { return cancelCount; },
    get closed() { return closed; },
  };
}

async function withHarness({ hash = '#/overview', token = 'admin-tok-test', fetchImpl }, fn) {
  const clock = createFakeClock();
  const dom = createFakeDom(hash);
  if (token) dom.localStorage.setItem('localmcp.admin.token', token);

  const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const saved = {
    Node: globalThis.Node,
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    history: globalThis.history,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    DateNow: Date.now,
  };

  globalThis.Node = dom.Node;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.location = dom.location;
  globalThis.history = dom.history;
  globalThis.localStorage = dom.localStorage;
  Object.defineProperty(globalThis, 'navigator', { value: dom.navigator, configurable: true, writable: true });
  globalThis.CustomEvent = dom.CustomEvent;
  globalThis.fetch = fetchImpl;
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.setInterval = clock.setInterval;
  globalThis.clearInterval = clock.clearInterval;
  Date.now = () => clock.now;

  const suffix = `?case=${++caseCounter}-${clock.now}`;
  try {
    const loadApp = () => import(`${APP_URL}${suffix}`);
    const loadApi = () => import(`${API_URL}${suffix}`);
    await fn({ clock, dom, loadApp, loadApi });
  } finally {
    // Release any timers/streams created by app.js before restoring globals.
    dom.window.dispatchEvent({ type: 'pagehide' });
    await clock.flushMicrotasks();

    globalThis.Node = saved.Node;
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    globalThis.location = saved.location;
    globalThis.history = saved.history;
    globalThis.localStorage = saved.localStorage;
    if (savedNavDesc) Object.defineProperty(globalThis, 'navigator', savedNavDesc);
    else delete globalThis.navigator;
    globalThis.CustomEvent = saved.CustomEvent;
    globalThis.fetch = saved.fetch;
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    globalThis.setInterval = saved.setInterval;
    globalThis.clearInterval = saved.clearInterval;
    Date.now = saved.DateNow;
  }
}

test('static index.html and styles.css provide CSP-safe boot loading and delayed reload fallback', () => {
  const html = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(UI_DIR, 'styles.css'), 'utf8');

  // Strict CSP compliance: no inline scripts, inline styles, or inline event handlers
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);

  // Static loading & reload fallback exist before app.js runs
  assert.match(html, /id="bootState"/);
  assert.match(html, /id="bootFallback"/);
  assert.match(html, /id="bootReloadLink"[^>]*href=""/);
  assert.match(html, /<noscript>/);
  assert.match(html, /id="connectionBanner"/);
  assert.match(html, /id="btnConnRetry"/);

  // CSS reveals fallback hint after delay without requiring JS
  assert.match(css, /\.boot-slow-hint[\s\S]*animation:\s*boot-reveal/);
  assert.match(css, /@keyframes\s+boot-reveal/);
});

test('apiRequest enforces 8s timeout covering hanging response body and cancels body stream', async () => {
  let bodyCanceled = false;
  let aborted = false;

  await withHarness({
    fetchImpl: async (_url, init) => {
      init.signal.addEventListener('abort', () => { aborted = true; });
      return {
        ok: true,
        status: 200,
        body: { cancel: async () => { bodyCanceled = true; } },
        text: () => new Promise(() => {}), // hangs forever after headers
      };
    },
  }, async ({ clock, loadApi }) => {
    const api = await loadApi();
    assert.equal(api.DEFAULT_REQUEST_TIMEOUT_MS, 8000);
    assert.equal(api.resolveRequestTimeoutMs('GET', '/api/status'), 8000);

    let caught = null;
    const req = api.apiRequest('GET', '/api/status').catch((err) => { caught = err; });
    await clock.advance(7999);
    assert.equal(caught, null);
    assert.equal(aborted, false);

    await clock.advance(1);
    await req;
    assert.ok(caught);
    assert.equal(caught.isTimeout, true);
    assert.equal(caught.code, 'REQUEST_TIMEOUT');
    assert.equal(caught.timeoutMs, 8000);
    assert.equal(aborted, true);
    assert.equal(bodyCanceled, true);
  });
});

test('long operations use dedicated timeouts and mutating timeout does not auto-retry or misreport cancellation', async () => {
  const calls = [];
  let startAbortCount = 0;

  await withHarness({
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method });
      if (url === '/api/status') {
        return jsonResponse(makeStatus());
      }
      if (url === '/api/events') {
        return createMockSseStream().response;
      }
      if (url === '/api/mcp/start') {
        init.signal.addEventListener('abort', () => { startAbortCount += 1; });
        return new Promise(() => {}); // simulate slow/hanging start
      }
      if (url === '/api/kernel/test') {
        // Completes at 20s (well above 8s default, within 45s dedicated timeout)
        return new Promise((resolve) => {
          setTimeout(() => resolve(jsonResponse({ ok: true, tools: ['a'] })), 20000);
        });
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApi, loadApp }) => {
    const api = await loadApi();
    assert.equal(api.resolveRequestTimeoutMs('POST', '/api/mcp/start'), 60000);
    assert.equal(api.resolveRequestTimeoutMs('POST', '/api/mcp/restart'), 60000);
    assert.equal(api.resolveRequestTimeoutMs('POST', '/api/mcp/stop'), 30000);
    assert.equal(api.resolveRequestTimeoutMs('POST', '/api/kernel/test'), 45000);
    assert.equal(api.resolveRequestTimeoutMs('POST', '/api/publishing/probe'), 30000);
    assert.equal(api.resolveRequestTimeoutMs('GET', '/api/diagnostics'), 30000);

    // Kernel test finishes at 20s without tripping 8s timeout
    let testResult = null;
    const testPromise = api.apiRequest('POST', '/api/kernel/test', { kernel: {} }).then((r) => { testResult = r; });
    await clock.advance(10000);
    assert.equal(testResult, null);
    await clock.advance(10000);
    await testPromise;
    assert.deepEqual(testResult, { ok: true, tools: ['a'] });

    // Start app and trigger MCP start that times out at 60s
    await loadApp();
    await clock.flushMicrotasks();
    calls.length = 0;

    dom.byId.get('btnGlobalStart').click();
    await clock.advance(30000);
    assert.equal(startAbortCount, 0, 'long start must not abort at 8s or 30s');

    await clock.advance(30000);
    await clock.flushMicrotasks();
    assert.equal(startAbortCount, 1);

    const startCalls = calls.filter((c) => c.url === '/api/mcp/start');
    assert.equal(startCalls.length, 1, 'mutating POST must NOT be retried after timeout');

    const statusSyncCalls = calls.filter((c) => c.url === '/api/status');
    assert.ok(statusSyncCalls.length >= 1, 'should safely sync GET /api/status after timeout');

    const toastText = dom.byId.get('toastRoot').textContent;
    assert.match(toastText, /服务端可能仍在执行/);
    assert.doesNotMatch(toastText, /启动 MCP失败/);
    assert.ok(dom.byId.get('toastRoot').querySelector('.toast.warn'));
  });
});

test('non-overview route recovers cleanly after initial /api/status failure', async () => {
  let statusAttempt = 0;
  let sseAttempts = 0;

  await withHarness({
    hash: '#/settings',
    fetchImpl: async (url) => {
      if (url === '/api/status') {
        statusAttempt += 1;
        if (statusAttempt === 1) {
          return errorResponse(503, 'TEMP_DOWN', '后台暂时不可用');
        }
        return jsonResponse(makeStatus());
      }
      if (url === '/api/diagnostics') {
        return jsonResponse({ checks: [] });
      }
      if (url === '/api/events') {
        sseAttempts += 1;
        return createMockSseStream().response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();

    assert.equal(statusAttempt, 1);
    assert.equal(dom.byId.get('pageTitle').textContent, '系统与配置');
    assert.ok(dom.document.getElementById('bootErrorState'), 'shows boot error state on initial failure');
    assert.ok(dom.document.getElementById('btnBootRetry'));
    assert.ok(dom.document.getElementById('btnBootReload'));

    // First retry runs after 2s backoff and renders the settings view (not stuck!)
    await clock.advance(1999);
    assert.equal(statusAttempt, 1);
    await clock.advance(1);
    await clock.flushMicrotasks();

    assert.equal(statusAttempt, 2);
    assert.equal(dom.document.getElementById('bootErrorState'), null);
    assert.ok(dom.document.getElementById('cfgPanelPort'), 'settings view must render after recovery');
    assert.equal(sseAttempts, 1, 'SSE should connect after recovery');
  });
});

test('incomplete status snapshots keep the retry screen and backoff until a valid snapshot arrives', async () => {
  let attempts = 0;
  await withHarness({
    hash: '#/settings',
    fetchImpl: async url => {
      if (url === '/api/status') return jsonResponse(++attempts < 3 ? {} : makeStatus());
      if (url === '/api/events') return createMockSseStream().response;
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();
    await clock.advance(2000);
    await clock.advance(3999);
    assert.equal(attempts, 2);
    assert.ok(dom.document.getElementById('btnBootRetry'));
    await clock.advance(1);
    assert.ok(dom.document.getElementById('cfgPanelPort'));
  });
});

test('exponential backoff retry caps at 30s and prevents overlapping status requests', async () => {
  const statusStartTimes = [];
  let inFlight = 0;
  let maxInFlight = 0;

  await withHarness({
    hash: '#/logs',
    fetchImpl: async (url) => {
      if (url === '/api/status') {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        statusStartTimes.push(Date.now());
        try {
          return errorResponse(500, 'BOOM', 'server error');
        } finally {
          inFlight -= 1;
        }
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();

    // Attempts should occur at t=0, +2s, +4s, +8s, +16s, +30s
    await clock.advance(2000);
    await clock.advance(4000);
    await clock.advance(8000);
    await clock.advance(16000);
    await clock.advance(30000);

    assert.equal(statusStartTimes.length, 6);
    const deltas = [];
    for (let i = 1; i < statusStartTimes.length; i++) {
      deltas.push(statusStartTimes[i] - statusStartTimes[i - 1]);
    }
    assert.deepEqual(deltas, [2000, 4000, 8000, 16000, 30000]);

    // Trigger rapid concurrent refreshes — must remain single-flight
    dom.byId.get('btnRefresh').click();
    dom.byId.get('btnRefresh').click();
    dom.byId.get('btnRefresh').click();
    await clock.flushMicrotasks();
    assert.equal(statusStartTimes.length, 7, 'rapid clicks must coalesce into single in-flight request');
    assert.equal(maxInFlight, 1);
  });
});

test('SSE 60s silence watchdog handles heartbeats, silent stream cleanup, hanging handshake, and stale races', async () => {
  const streams = [];
  let sseAttempt = 0;
  const abortFlags = [];

  await withHarness({
    fetchImpl: async (url, init) => {
      if (url === '/api/status') {
        return jsonResponse(makeStatus());
      }
      if (url === '/api/audit?limit=8') {
        return jsonResponse({ entries: [] });
      }
      if (url === '/api/events') {
        sseAttempt += 1;
        const flag = { attempt: sseAttempt, aborted: false };
        abortFlags.push(flag);
        init.signal.addEventListener('abort', () => { flag.aborted = true; });

        if (sseAttempt === 1) {
          // Healthy stream with 20s : ping heartbeats, then goes silent
          const s = createMockSseStream();
          streams.push(s);
          return s.response;
        }
        if (sseAttempt === 2) {
          // Hanging handshake — NEVER resolves headers
          return new Promise(() => {});
        }
        // Attempt 3: healthy stream
        const s = createMockSseStream();
        streams.push(s);
        return s.response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();
    assert.equal(sseAttempt, 1);

    // Send heartbeats every 20s for 100s — connection must stay alive
    for (let i = 0; i < 5; i++) {
      await clock.advance(20000);
      streams[0].push(': ping\n\n');
    }
    assert.equal(sseAttempt, 1, 'heartbeats must prevent silence disconnect');
    assert.equal(abortFlags[0].aborted, false);

    // Now go silent for 60s — stream 1 must abort, cancel reader, and schedule reconnect (2s)
    await clock.advance(59999);
    assert.equal(abortFlags[0].aborted, false);
    await clock.advance(1);
    assert.equal(abortFlags[0].aborted, true);
    assert.ok(streams[0].cancelCount >= 1);

    // Wait 2s backoff -> attempt 2 (hanging handshake)
    await clock.advance(2000);
    assert.equal(sseAttempt, 2);

    // Attempt 2 hangs for 60s -> must abort at 60s
    await clock.advance(59999);
    assert.equal(abortFlags[1].aborted, false);
    await clock.advance(1);
    assert.equal(abortFlags[1].aborted, true);

    // Wait 4s backoff (2nd consecutive failure after hanging handshake) -> attempt 3
    await clock.advance(4000);
    assert.equal(sseAttempt, 3);

    // Pushing into stale stream 1 must NOT update UI / dispatch events
    streams[0].push('event: tunnel_url_changed\ndata: {"publicMcpUrl":"https://stale.example","changedAt":999}\n\n');
    await clock.flushMicrotasks();
    assert.equal(dom.byId.get('tunnelChangedBanner').hidden, true, 'stale SSE stream must be ignored');

    // Pushing into active stream 3 DOES update UI
    streams[1].push('event: tunnel_url_changed\ndata: {"publicMcpUrl":"https://fresh.example","changedAt":1234}\n\n');
    await clock.flushMicrotasks();
    assert.equal(dom.byId.get('tunnelChangedBanner').hidden, false);
    assert.equal(dom.byId.get('tunnelChangedUrl').textContent, 'https://fresh.example');
  });
});

test('hidden page releases SSE and poll timers; visible, online, and pageshow immediately verify', async () => {
  const streams = [];
  let statusCalls = 0;
  let sseCalls = 0;

  await withHarness({
    fetchImpl: async (url) => {
      if (url === '/api/status') {
        statusCalls += 1;
        return jsonResponse(makeStatus());
      }
      if (url === '/api/audit?limit=8') {
        return jsonResponse({ entries: [] });
      }
      if (url === '/api/events') {
        sseCalls += 1;
        const s = createMockSseStream();
        streams.push(s);
        return s.response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();
    assert.equal(statusCalls, 1);
    assert.equal(sseCalls, 1);

    // Hide page -> SSE immediately released, no requests during hidden period
    dom.document.hidden = true;
    dom.document.dispatchEvent({ type: 'visibilitychange' });
    await clock.flushMicrotasks();
    assert.ok(streams[0].cancelCount >= 1);

    await clock.advance(120000);
    assert.equal(statusCalls, 1, 'no polling while hidden');
    assert.equal(sseCalls, 1, 'no SSE reconnect while hidden');

    // Return visible -> immediate verification & SSE reconnect
    dom.document.hidden = false;
    dom.document.dispatchEvent({ type: 'visibilitychange' });
    await clock.flushMicrotasks();
    assert.equal(statusCalls, 2);
    assert.equal(sseCalls, 2);

    // Even without Internet access a loopback-only panel remains usable.
    dom.navigator.onLine = false;
    dom.window.dispatchEvent({ type: 'offline' });
    await clock.flushMicrotasks();
    assert.ok(streams[1].cancelCount >= 1);
    assert.equal(statusCalls, 3);
    assert.equal(sseCalls, 3);

    dom.navigator.onLine = true;
    dom.window.dispatchEvent({ type: 'online' });
    await clock.flushMicrotasks();
    assert.equal(statusCalls, 4);
    assert.equal(sseCalls, 4);

    // pageshow (persisted BFCache restore) immediately verifies & forces clean SSE reconnect
    dom.window.dispatchEvent({ type: 'pageshow', persisted: true });
    await clock.flushMicrotasks();
    assert.equal(statusCalls, 5);
    assert.equal(sseCalls, 5);
    assert.ok(streams[3].cancelCount >= 1);
  });
});

test('background status and SSE updates do not overwrite active user edits or approval reason inputs', async () => {
  const streams = [];
  let running = true;

  await withHarness({
    hash: '#/settings',
    fetchImpl: async (url) => {
      if (url === '/api/status') {
        return jsonResponse(makeStatus({
          mcp: { running, paused: false, state: running ? 'running' : 'stopped', port: 8766 },
          pendingApprovals: [{
            id: 'apr-1',
            tool: 'run_command',
            argsSummary: 'echo hi',
            expiresAt: Date.now() + 60000,
          }],
        }));
      }
      if (url === '/api/diagnostics') {
        return jsonResponse({ checks: [] });
      }
      if (url === '/api/events') {
        const s = createMockSseStream();
        streams.push(s);
        return s.response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();

    // Edit panel port input in settings view
    const portInput = dom.document.getElementById('cfgPanelPort');
    assert.ok(portInput);
    portInput.value = '9999';
    portInput.dispatchEvent({ type: 'input', target: portInput });
    portInput.focus();

    // Also type into approval rejection reason input
    const reasonInput = dom.byId.get('liveApprovalHost').querySelector('input[data-approval-id="apr-1"]');
    assert.ok(reasonInput);
    reasonInput.value = '请不要执行这个命令';
    reasonInput.focus();
    reasonInput.setSelectionRange(2, 5);

    // Send SSE status + activity updates
    running = false;
    streams[0].push(`event: status\ndata: ${JSON.stringify(makeStatus({
      mcp: { running: false, paused: false, state: 'stopped', port: 8766 },
      pendingApprovals: [{
        id: 'apr-1',
        tool: 'run_command',
        argsSummary: 'echo hi',
        expiresAt: Date.now() + 55000,
      }],
    }))}\n\n`);
    streams[0].push('event: activity\ndata: [{"auditId":"a1","tool":"read_file","argsSummary":"README.md","canAbort":true}]\n\n');
    await clock.flushMicrotasks();

    // Background recovery via online event
    dom.window.dispatchEvent({ type: 'online' });
    await clock.flushMicrotasks();

    // User's settings edit must remain intact (exact same DOM node & value)
    assert.equal(dom.document.getElementById('cfgPanelPort'), portInput);
    assert.equal(portInput.value, '9999');

    // User's approval reason input & focus must remain preserved
    const afterReasonInput = dom.byId.get('liveApprovalHost').querySelector('input[data-approval-id="apr-1"]');
    assert.ok(afterReasonInput);
    assert.equal(afterReasonInput.value, '请不要执行这个命令');
    assert.equal(dom.document.activeElement, afterReasonInput);
    // Test overview route edit preservation too (running/paused SSE change must NOT wipe active edit)
    dom.location.hash = '#/overview';
    dom.window.dispatchEvent({ type: 'hashchange' });
    await clock.flushMicrotasks();
    const tokInput = dom.byId.get('viewRoot').querySelector('input');
    assert.ok(tokInput);
    tokInput.value = 'user-editing-value';
    tokInput.dispatchEvent({ type: 'input', target: tokInput });
    tokInput.focus();

    streams[0].push(`event: status\ndata: ${JSON.stringify(makeStatus({
      mcp: { running: true, paused: true, state: 'running', port: 8766 },
    }))}\n\n`);
    await clock.flushMicrotasks();
    assert.equal(dom.byId.get('viewRoot').querySelector('input'), tokInput, 'overview must not rerender over active user edit');
    assert.equal(tokInput.value, 'user-editing-value');
  });
});

test('late-resolving old SSE handshake cannot clobber newer active connection or trigger duplicate reconnects', async () => {
  let resolveStaleHandshake = null;
  let sseAttempt = 0;
  const streams = [];

  await withHarness({
    fetchImpl: async (url) => {
      if (url === '/api/status') return jsonResponse(makeStatus());
      if (url === '/api/audit?limit=8') return jsonResponse({ entries: [] });
      if (url === '/api/events') {
        sseAttempt += 1;
        if (sseAttempt === 1) {
          return new Promise((resolve) => { resolveStaleHandshake = resolve; });
        }
        const s = createMockSseStream();
        streams.push(s);
        return s.response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();
    assert.equal(sseAttempt, 1);

    // Trigger timeout on attempt 1 (60s hanging handshake)
    await clock.advance(60000);
    // Backoff 2s -> attempt 2 connects cleanly
    await clock.advance(2000);
    assert.equal(sseAttempt, 2);

    // Now the stale attempt 1 handshake finally resolves with a fake stream
    const staleStream = createMockSseStream();
    resolveStaleHandshake(staleStream.response);
    await clock.flushMicrotasks();
    assert.ok(staleStream.cancelCount >= 1, 'late-resolving stale handshake body must be canceled');

    // Attempt 2 must remain healthy and receive events with no extra reconnects
    streams[0].push('event: tunnel_url_changed\ndata: {"publicMcpUrl":"https://active-2.example","changedAt":555}\n\n');
    await clock.flushMicrotasks();
    assert.equal(dom.byId.get('tunnelChangedBanner').hidden, false);
    assert.equal(dom.byId.get('tunnelChangedUrl').textContent, 'https://active-2.example');
    assert.equal(sseAttempt, 2);
  });
});

test('a timeout during manual login gives feedback and allows another submission', async () => {
  let attempts = 0;
  await withHarness({
    fetchImpl: async url => {
      if (url === '/api/events') return createMockSseStream().response;
      if (url !== '/api/status') return jsonResponse({});
      attempts++;
      if (attempts === 1) return errorResponse(401, 'ADMIN_TOKEN_REQUIRED', 'Invalid token');
      if (attempts === 2) return new Promise(() => {});
      return jsonResponse(makeStatus());
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();
    dom.byId.get('authTokenInput').value = 'new-token';
    dom.byId.get('btnAuthSubmit').click();
    await clock.advance(8000);
    assert.match(dom.byId.get('authGateError').textContent, /超时/);
    await clock.advance(60000);
    assert.equal(attempts, 2);
    dom.byId.get('btnAuthSubmit').click();
    await clock.flushMicrotasks();
    assert.equal(dom.byId.get('authGate').hidden, true);
  });
});

test('HTTP 401 stops background retries and disconnects SSE until valid token is submitted', async () => {
  let statusCalls = 0;
  let validToken = 'good-token';

  await withHarness({
    token: 'bad-token',
    fetchImpl: async (url, init) => {
      if (url === '/api/status') {
        statusCalls += 1;
        if (init.headers['x-localmcp-admin'] !== validToken) {
          return errorResponse(401, 'ADMIN_TOKEN_REQUIRED', 'Invalid token');
        }
        return jsonResponse(makeStatus());
      }
      if (url === '/api/audit?limit=8') {
        return jsonResponse({ entries: [] });
      }
      if (url === '/api/events') {
        return createMockSseStream().response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    await loadApp();
    await clock.flushMicrotasks();

    assert.equal(dom.byId.get('authGate').hidden, false);
    assert.equal(statusCalls, 1);

    // Waiting must NOT spam retries on 401
    await clock.advance(60000);
    assert.equal(statusCalls, 1);

    // Submit valid token -> recovers immediately
    dom.byId.get('authTokenInput').value = validToken;
    dom.byId.get('btnAuthSubmit').click();
    await clock.flushMicrotasks();

    assert.equal(statusCalls, 2);
    assert.equal(dom.byId.get('authGate').hidden, true);
  });
});

function createSharedWebLocks() {
  const held = new Set();
  const requests = [];

  return {
    held,
    requests,
    request(name, options, callback) {
      requests.push({ name, mode: options && options.mode, ifAvailable: Boolean(options && options.ifAvailable) });
      if (!options || !options.ifAvailable) {
        return Promise.reject(new Error('Expected ifAvailable: true'));
      }
      if (held.has(name)) {
        return Promise.resolve().then(() => callback(null));
      }
      held.add(name);
      return Promise.resolve().then(() => callback({ name, mode: options.mode || 'exclusive' })).finally(() => {
        held.delete(name);
      });
    },
  };
}

const tabContextStorage = new AsyncLocalStorage();

function createTabProxy(prop, fallback) {
  return new Proxy({}, {
    get(_target, key) {
      const store = tabContextStorage.getStore();
      const obj = (store && store[prop]) || fallback;
      const val = Reflect.get(obj, key, obj);
      return typeof val === 'function' ? val.bind(obj) : val;
    },
    set(_target, key, value) {
      const store = tabContextStorage.getStore();
      const obj = (store && store[prop]) || fallback;
      return Reflect.set(obj, key, value, obj);
    },
    has(_target, key) {
      const store = tabContextStorage.getStore();
      const obj = (store && store[prop]) || fallback;
      return Reflect.has(obj, key);
    },
  });
}

async function withMultiTabGlobals(clock, fn) {
  const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const saved = {
    Node: globalThis.Node,
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    history: globalThis.history,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    DateNow: Date.now,
  };
  const fallbackDom = createFakeDom('#/overview');
  globalThis.Node = fallbackDom.Node;
  globalThis.document = createTabProxy('document', fallbackDom.document);
  globalThis.window = createTabProxy('window', fallbackDom.window);
  globalThis.location = createTabProxy('location', fallbackDom.location);
  globalThis.history = createTabProxy('history', fallbackDom.history);
  globalThis.localStorage = createTabProxy('localStorage', fallbackDom.localStorage);
  Object.defineProperty(globalThis, 'navigator', {
    value: createTabProxy('navigator', fallbackDom.navigator),
    configurable: true,
    writable: true,
  });
  globalThis.CustomEvent = fallbackDom.CustomEvent;
  globalThis.fetch = (...args) => {
    const store = tabContextStorage.getStore();
    if (!store || !store.fetch) return Promise.reject(new Error('No active tab fetch context'));
    return store.fetch(...args);
  };
  globalThis.setTimeout = (cb, delay, ...args) => {
    const store = tabContextStorage.getStore();
    return clock.setTimeout(() => {
      if (store) return tabContextStorage.run(store, () => cb(...args));
      return cb(...args);
    }, delay);
  };
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.setInterval = (cb, delay, ...args) => {
    const store = tabContextStorage.getStore();
    return clock.setInterval(() => {
      if (store) return tabContextStorage.run(store, () => cb(...args));
      return cb(...args);
    }, delay);
  };
  globalThis.clearInterval = clock.clearInterval;
  Date.now = () => clock.now;

  try {
    return await fn();
  } finally {
    globalThis.Node = saved.Node;
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    globalThis.location = saved.location;
    globalThis.history = saved.history;
    globalThis.localStorage = saved.localStorage;
    if (savedNavDesc) Object.defineProperty(globalThis, 'navigator', savedNavDesc);
    else delete globalThis.navigator;
    globalThis.CustomEvent = saved.CustomEvent;
    globalThis.fetch = saved.fetch;
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    globalThis.setInterval = saved.setInterval;
    globalThis.clearInterval = saved.clearInterval;
    Date.now = saved.DateNow;
  }
}

function createTabEnvironment({ hash = '#/overview', token = 'admin-tok-test', locks, fetchImpl }) {
  const dom = createFakeDom(hash);
  if (token) dom.localStorage.setItem('localmcp.admin.token', token);
  if (locks !== undefined) dom.navigator.locks = locks;
  const store = {
    document: dom.document,
    window: dom.window,
    location: dom.location,
    history: dom.history,
    localStorage: dom.localStorage,
    navigator: dom.navigator,
    fetch: fetchImpl,
  };
  return {
    dom,
    run(fn) {
      return tabContextStorage.run(store, fn);
    },
  };
}

test('/api/tailscale uses dedicated 15s timeout verified against admin.mjs routes', async () => {
  const adminSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'admin.mjs'), 'utf8');
  assert.match(adminSrc, /'\/api\/tailscale'/);

  await withHarness({
    fetchImpl: async () => new Promise(() => {}),
  }, async ({ clock, loadApi }) => {
    const api = await loadApi();
    assert.equal(api.resolveRequestTimeoutMs('GET', '/api/tailscale'), 15000);
    assert.equal(api.resolveRequestTimeoutMs('GET', '/api/tailscale/'), 15000);
    assert.equal(api.resolveRequestTimeoutMs('GET', '/api/tailscale?refresh=1'), 15000);

    let err = null;
    const req = api.apiRequest('GET', '/api/tailscale').catch((e) => { err = e; });
    await clock.advance(14999);
    assert.equal(err, null);
    await clock.advance(1);
    await req;
    assert.ok(err);
    assert.equal(err.isTimeout, true);
    assert.equal(err.timeoutMs, 15000);
  });
});

test('Web Locks (ifAvailable) caps same-origin SSE to 3 tabs, polls on 4th, and releases/retries cleanly', async () => {
  const clock = createFakeClock();
  const locks = createSharedWebLocks();
  const tabSseStreams = [[], [], [], []];
  const tabStatusCalls = [0, 0, 0, 0];
  const tabSseCalls = [0, 0, 0, 0];
  const tabs = [];

  for (let i = 0; i < 4; i++) {
    const tabIdx = i;
    const tab = createTabEnvironment({
      locks,
      fetchImpl: async (url) => {
        if (url === '/api/status') {
          tabStatusCalls[tabIdx] += 1;
          return jsonResponse(makeStatus());
        }
        if (url === '/api/audit?limit=8') return jsonResponse({ entries: [] });
        if (url === '/api/events') {
          tabSseCalls[tabIdx] += 1;
          const s = createMockSseStream();
          tabSseStreams[tabIdx].push(s);
          return s.response;
        }
        return jsonResponse({});
      },
    });
    tabs.push(tab);
  }

  await withMultiTabGlobals(clock, async () => {
    try {
      // Boot 4 visible tabs sharing the same Web Locks origin
      for (let i = 0; i < 4; i++) {
        const suffix = `?locks-tab=${i}-${++caseCounter}`;
        await tabs[i].run(async () => {
          await import(`${APP_URL}${suffix}`);
          await clock.flushMicrotasks();
        });
      }

      assert.equal(locks.held.size, 3, 'at most 3 exclusive SSE locks may be held');
      assert.deepEqual(tabSseCalls, [1, 1, 1, 0], 'tabs 1-3 use SSE, tab 4 stays in standby polling');
      assert.ok(locks.requests.every((r) => r.ifAvailable === true && r.mode === 'exclusive'));

      // Ordinary manual refreshes on tabs 1-3 must NOT acquire additional Web Locks
      const locksBeforeRefresh = locks.requests.length;
      await tabs[0].run(async () => {
        tabs[0].dom.byId.get('btnRefresh').click();
        await clock.flushMicrotasks();
      });
      assert.equal(locks.requests.length, locksBeforeRefresh, 'REST refresh must not re-acquire SSE lock');

      // Tab 4 falls back to 10s polling and does NOT stack SSE connections while slots stay busy
      const tab4StatusBefore = tabStatusCalls[3];
      await clock.advance(10000);
      assert.equal(tabStatusCalls[3], tab4StatusBefore + 1);
      assert.equal(tabSseCalls[3], 0);
      assert.equal(locks.held.size, 3);

      // Tab 4 visibility recovery when all 3 slots busy attempts each slot once (not twice)
      const locksBeforeRecovery = locks.requests.length;
      await tabs[3].run(async () => {
        tabs[3].dom.document.dispatchEvent({ type: 'visibilitychange' });
        await clock.flushMicrotasks();
      });
      assert.equal(locks.requests.length - locksBeforeRecovery, 3, 'standby recovery checks slots 0..2 only once');
      assert.equal(tabSseCalls[3], 0);

      // Tab 1 hides -> immediately releases slot 0
      await tabs[0].run(async () => {
        tabs[0].dom.document.hidden = true;
        tabs[0].dom.document.dispatchEvent({ type: 'visibilitychange' });
        await clock.flushMicrotasks();
      });
      assert.equal(locks.held.size, 2, 'hidden tab must immediately release its SSE lock');
      assert.equal(locks.held.has('localmcp.panel.sse.0'), false);

      // Next backup poll on tab 4 acquires freed slot 0 and upgrades to SSE!
      await clock.advance(10000);
      assert.equal(tabSseCalls[3], 1, 'tab 4 should upgrade to SSE once a slot is freed');
      assert.equal(locks.held.size, 3);
      assert.equal(locks.held.has('localmcp.panel.sse.0'), true);
    } finally {
      for (const tab of tabs) {
        await tab.run(async () => {
          tab.dom.window.dispatchEvent({ type: 'pagehide' });
          await clock.flushMicrotasks();
        });
      }
      assert.equal(locks.held.size, 0, 'all SSE locks must be released on pagehide');
    }
  });
});

test('Web Locks permission denied falls back cleanly to SSE without repeated lock errors', async () => {
  let lockCalls = 0;
  let sseCalls = 0;
  const deniedLocks = {
    request() {
      lockCalls += 1;
      return Promise.reject(Object.assign(new Error('SecurityError: locks denied'), { name: 'SecurityError' }));
    },
  };

  await withHarness({
    fetchImpl: async (url) => {
      if (url === '/api/status') return jsonResponse(makeStatus());
      if (url === '/api/audit?limit=8') return jsonResponse({ entries: [] });
      if (url === '/api/events') {
        sseCalls += 1;
        return createMockSseStream().response;
      }
      return jsonResponse({});
    },
  }, async ({ clock, dom, loadApp }) => {
    dom.navigator.locks = deniedLocks;
    await loadApp();
    await clock.flushMicrotasks();

    assert.equal(lockCalls, 1, 'denied lock request must only be attempted once');
    assert.equal(sseCalls, 1, 'must fall back to SSE when Web Locks permission is denied');

    // Force reconnect (pageshow persisted) must NOT spam denied lock permission again
    dom.window.dispatchEvent({ type: 'pageshow', persisted: true });
    await clock.flushMicrotasks();
    assert.equal(lockCalls, 1, 'should remember Web Locks unavailable after denial');
    assert.equal(sseCalls, 2);
  });
});

test('Web Locks are released on SSE silence timeout and HTTP 401', async () => {
  const clock = createFakeClock();
  const locks = createSharedWebLocks();
  let sseAttempt = 0;
  const tab = createTabEnvironment({
    locks,
    fetchImpl: async (url) => {
      if (url === '/api/status') return jsonResponse(makeStatus());
      if (url === '/api/audit?limit=8') return jsonResponse({ entries: [] });
      if (url === '/api/events') {
        sseAttempt += 1;
        if (sseAttempt === 1) return createMockSseStream().response; // goes silent for 60s
        return errorResponse(401, 'ADMIN_TOKEN_REQUIRED', 'Unauthorized');
      }
      return jsonResponse({});
    },
  });

  await withMultiTabGlobals(clock, async () => {
    try {
      await tab.run(async () => {
        await import(`${APP_URL}?locks-release-${++caseCounter}`);
        await clock.flushMicrotasks();
        assert.equal(locks.held.size, 1);

        // Silence 60s -> timeout releases lock and enters 2s backoff
        await clock.advance(60000);
        assert.equal(locks.held.size, 0, 'lock must be released on SSE silence timeout');

        // 2s later -> reconnect gets 401 -> lock released and never re-acquired
        await clock.advance(2000);
        assert.equal(sseAttempt, 2);
        assert.equal(locks.held.size, 0, 'lock must be released on HTTP 401');
        assert.equal(tab.dom.byId.get('authGate').hidden, false);
      });
    } finally {
      await tab.run(async () => {
        tab.dom.window.dispatchEvent({ type: 'pagehide' });
        await clock.flushMicrotasks();
      });
    }
  });
});
