import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CLIENT_JS_PATH = new URL('../dsh-plugin/client.js', import.meta.url);

const ALL_SYNC_STATUSES = [
  'in_sync',
  'checking',
  'web_ahead',
  'dsh_ahead',
  'diverged',
  'history_edited',
  'incomplete',
  'delivery_unmatched',
  'web_busy',
  'unavailable',
  'delivery_unknown',
  'interrupted',
  'draft',
  'busy',
  'importing',
  'sending',
  'generating',
  'committing',
];

const TRANSIENT_STATUSES = ['checking', 'importing', 'sending', 'generating', 'committing', 'busy'];
const ATTENTION_STATUSES = ['diverged', 'history_edited', 'incomplete', 'delivery_unmatched', 'web_busy', 'unavailable', 'delivery_unknown', 'interrupted', 'draft'];
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Minimal synchronous React hooks runtime to mount and drive the real
 * dsh-plugin/client.js browser module inside Node without extra dependencies.
 */
function createMiniReact() {
  const Fragment = Symbol('Fragment');
  let activeInstance = null;

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (item) => {
      if (Array.isArray(item)) item.forEach(push);
      else if (item !== null && item !== undefined && item !== false && item !== true) flat.push(item);
    };
    children.forEach(push);
    return { type, props: { ...(props || {}), children: flat.length === 1 ? flat[0] : flat } };
  }

  function cloneElement(el, props, ...children) {
    if (!el || typeof el !== 'object') return el;
    const merged = { ...(el.props || {}), ...(props || {}) };
    if (children.length > 0) merged.children = children.length === 1 ? children[0] : children;
    return { ...el, props: merged };
  }

  function createContext(defaultValue) {
    const ctx = {
      _currentValue: defaultValue,
      Provider({ value, children }) {
        ctx._stack.push(ctx._currentValue);
        ctx._currentValue = value;
        return children;
      },
      _stack: [],
    };
    return ctx;
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function nextHook(kind) {
    const inst = activeInstance;
    if (!inst) throw new Error(`${kind} called outside render`);
    const idx = inst.hookIdx++;
    if (!inst.hooks[idx]) inst.hooks[idx] = { kind };
    return inst.hooks[idx];
  }

  const React = {
    Fragment,
    createElement,
    cloneElement,
    createContext,
    useState(init) {
      const hook = nextHook('state');
      if (!hook.initialized) {
        hook.value = typeof init === 'function' ? init() : init;
        hook.initialized = true;
      }
      const inst = activeInstance;
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(hook.value) : updater;
        if (!Object.is(next, hook.value)) {
          hook.value = next;
          inst.dirty = true;
        }
      };
      return [hook.value, setState];
    },
    useRef(init) {
      const hook = nextHook('ref');
      if (!hook.initialized) {
        hook.current = init;
        hook.initialized = true;
      }
      return hook;
    },
    useCallback(fn, deps) {
      const hook = nextHook('callback');
      if (!hook.initialized || depsChanged(hook.deps, deps)) {
        hook.fn = fn;
        hook.deps = deps;
        hook.initialized = true;
      }
      return hook.fn;
    },
    useMemo(fn, deps) {
      const hook = nextHook('memo');
      if (!hook.initialized || depsChanged(hook.deps, deps)) {
        hook.value = fn();
        hook.deps = deps;
        hook.initialized = true;
      }
      return hook.value;
    },
    useContext(context) {
      return context ? context._currentValue : undefined;
    },
    useEffect(fn, deps) {
      const hook = nextHook('effect');
      if (!hook.initialized || depsChanged(hook.deps, deps)) {
        activeInstance.pendingEffects.push({ hook, fn, deps });
        hook.initialized = true;
      }
    },
  };

  function createRoot(Component) {
    const instMap = new Map();
    let currentTree = null;
    let lastProps = null;

    function getOrCreateInst(key, fn) {
      let inst = instMap.get(key);
      if (!inst || inst.fn !== fn) {
        if (inst) {
          for (const h of inst.hooks) {
            if (h && typeof h.cleanup === 'function') h.cleanup();
          }
        }
        inst = { fn, hooks: [], hookIdx: 0, pendingEffects: [], dirty: false };
        instMap.set(key, inst);
      }
      return inst;
    }

    function expand(node, pathKey, usedKeys) {
      if (node === null || node === undefined || node === false || node === true) return null;
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) {
        return node.map((child, idx) => expand(child, `${pathKey}[${idx}]`, usedKeys)).filter((x) => x !== null);
      }
      if (node.type === Fragment) {
        return expand(node.props.children, `${pathKey}.F`, usedKeys);
      }
      if (typeof node.type === 'function') {
        const key = `${pathKey}:${node.type.name || 'anon'}`;
        usedKeys.add(key);
        const inst = getOrCreateInst(key, node.type);
        inst.hookIdx = 0;
        inst.pendingEffects = [];
        const prev = activeInstance;
        activeInstance = inst;
        let out;
        try {
          out = node.type(node.props);
        } finally {
          activeInstance = prev;
        }
        const expanded = expand(out, key, usedKeys);
        return expanded;
      }
      const children = expand(node.props.children, `${pathKey}.${node.type}`, usedKeys);
      return { tag: node.type, props: node.props, children };
    }

    function flushEffects() {
      let ran = false;
      for (const inst of instMap.values()) {
        const effects = inst.pendingEffects.splice(0);
        for (const eff of effects) {
          if (typeof eff.hook.cleanup === 'function') {
            eff.hook.cleanup();
            eff.hook.cleanup = null;
          }
          const cleanup = eff.fn();
          if (typeof cleanup === 'function') eff.hook.cleanup = cleanup;
          eff.hook.deps = eff.deps;
          ran = true;
        }
      }
      return ran;
    }

    function hasDirty() {
      for (const inst of instMap.values()) {
        if (inst.dirty) return true;
      }
      return false;
    }

    function render(props) {
      lastProps = props;
      let passes = 0;
      while (passes < 8) {
        passes += 1;
        for (const inst of instMap.values()) inst.dirty = false;
        const usedKeys = new Set();
        currentTree = expand(createElement(Component, lastProps), 'root', usedKeys);
        // Clean up unmounted component instances
        for (const [key, inst] of instMap.entries()) {
          if (!usedKeys.has(key)) {
            for (const h of inst.hooks) {
              if (h && typeof h.cleanup === 'function') h.cleanup();
            }
            instMap.delete(key);
          }
        }
        flushEffects();
        if (!hasDirty()) break;
      }
      return currentTree;
    }

    function unmount() {
      for (const inst of instMap.values()) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') h.cleanup();
        }
      }
      instMap.clear();
      currentTree = null;
    }

    return { render, rerender: () => render(lastProps), unmount, getTree: () => currentTree };
  }

  return { React, createRoot };
}

function collectNodes(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (typeof node === 'object' && node.tag) {
    out.push(node);
    collectNodes(node.children, out);
  }
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.children !== undefined) return textOf(node.children);
  return '';
}

function findButtons(tree, matcher) {
  return collectNodes(tree).filter((n) => {
    if (n.tag !== 'button') return false;
    const label = textOf(n);
    if (matcher instanceof RegExp) return matcher.test(label);
    return label.trim() === matcher;
  });
}

function createHarness({ lang = 'en', initialState = null, hasNav = true, syncHandler = null, activityHandler = null, updateSettingsHandler = null, now = null, modelsVerified } = {}) {
  const clientSrc = fs.readFileSync(CLIENT_JS_PATH, 'utf8');
  const { React, createRoot } = createMiniReact();

  let currentLang = lang;
  const localeListeners = new Set();
  const registeredSlots = new Map();
  const effectCleanups = [];
  const storage = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const styleEls = new Map();
  const scheduledTimeouts = [];
  const clearedTimeouts = [];
  let nextTimeoutId = 1;
  let pluginModule = null;
  let state = initialState;
  const rpcCalls = [];

  const remoteFace = {
    async getState() {
      rpcCalls.push({ method: 'getState' });
      return state;
    },
    async getToken() {
      rpcCalls.push({ method: 'getToken' });
      return { token: 'tok', url: 'http://127.0.0.1:19876/mcp' };
    },
    async syncCdpSession(req) {
      rpcCalls.push({ method: 'syncCdpSession', req });
      if (typeof syncHandler === 'function') {
        const res = await syncHandler(req, state);
        if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) state = res;
        return res;
      }
      return {
        ...state,
        cdpAction: { kind: 'sync', ok: true, status: 'in_sync', mode: req.mode, pulledCount: 0 },
      };
    },
    async getCdpActivity(req) {
      rpcCalls.push({ method: 'getCdpActivity', req });
      if (typeof activityHandler === 'function') {
        return activityHandler(req, state);
      }
      return { ok: true, phase: 'unknown', receiving: false, calls: [] };
    },
    async focusCdpTab(req) {
      rpcCalls.push({ method: 'focusCdpTab', req });
      return { ...state, cdpAction: { kind: 'focusTab', focused: true } };
    },
    async unbindCdpSession(req) {
      rpcCalls.push({ method: 'unbindCdpSession', req });
      return { ...state, cdpAction: { kind: 'unbind', removed: true } };
    },
    async refreshCdpModels(req) {
      rpcCalls.push({ method: 'refreshCdpModels', req });
      return { ...state, cdpAction: { kind: 'refreshModels', modelCount: 2, verified: modelsVerified } };
    },
    async launchCdpBrowser() {
      rpcCalls.push({ method: 'launchCdpBrowser' });
      return { ...state, cdpAction: { kind: 'launch', alreadyRunning: true } };
    },
    async setAuxRouting(req) {
      rpcCalls.push({ method: 'setAuxRouting', req });
      return { ...state, cdpAction: { kind: 'auxRouting', auxRouting: req } };
    },
    async updateSettings(req) {
      rpcCalls.push({ method: 'updateSettings', req });
      if (typeof updateSettingsHandler === 'function') {
        const res = await updateSettingsHandler(req, state);
        if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) state = res;
        return res;
      }
      return { ...state, cdpAction: { kind: 'updateSettings', saved: true } };
    },
    async rotateToken() {
      rpcCalls.push({ method: 'rotateToken' });
      return state;
    },
    async clearRecentCalls() {
      rpcCalls.push({ method: 'clearRecentCalls' });
      return state;
    },
  };

  let registeredDicts = null;
  const localeService = {
    getSnapshot: () => ({ locale: currentLang }),
    register(_ns, dicts) {
      registeredDicts = dicts;
      return () => {};
    },
    bind() {
      return (key, vars) => {
        const dict = (registeredDicts && registeredDicts[currentLang]) || (registeredDicts && registeredDicts.en) || {};
        const raw = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
        if (!vars) return raw;
        return String(raw).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
      };
    },
    subscribe(fn) {
      localeListeners.add(fn);
      return () => localeListeners.delete(fn);
    },
  };

  const pluginNavigation = hasNav
    ? { openBundle: (pkg) => rpcCalls.push({ method: 'openBundle', pkg }) }
    : null;

  const mockWindow = {
    __ModuleLoader__: {
      load(def) {
        pluginModule = def.factory((id) => {
          if (id === 'react') return React;
          throw new Error(`Unexpected require: ${id}`);
        });
      },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
    innerWidth: 1280,
    innerHeight: 800,
  };

  const mockDocument = {
    hidden: false,
    head: {
      appendChild(el) {
        if (el && el.id) styleEls.set(el.id, el);
      },
    },
    body: {
      appendChild() {},
    },
    getElementById: (id) => styleEls.get(id) || null,
    createElement: (tag) => {
      const el = {
        tag,
        id: '',
        textContent: '',
        remove() {
          if (this.id) styleEls.delete(this.id);
        },
      };
      return el;
    },
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
  };

  const FakeDate = typeof now === 'function'
    ? class extends Date {
        constructor(...args) {
          if (args.length === 0) super(now());
          else super(...args);
        }
        static now() {
          return now();
        }
      }
    : Date;

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    navigator: { language: lang },
    console,
    Date: FakeDate,
    Math,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Set,
    Map,
    Promise,
    Error,
    TypeError,
    JSON,
    RegExp,
    Symbol,
    setTimeout(fn, ms) {
      const id = nextTimeoutId++;
      scheduledTimeouts.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      clearedTimeouts.push(id);
      const entry = scheduledTimeouts.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(clientSrc, sandbox, { filename: 'dsh-plugin/client.js' });
  assert.ok(pluginModule && typeof pluginModule.apply === 'function');

  const services = {
    locale: localeService,
    'remote:localmcpBridge': remoteFace,
    remote: {
      $mount: async () => () => {},
    },
    pluginNavigation,
  };

  const mockCtx = {
    slots: {
      inject(_name, cb) {
        const d = cb();
        if (typeof d === 'function') effectCleanups.push(d);
      },
      register(meta, Comp) {
        registeredSlots.set(meta.name, { meta, Comp });
        return () => registeredSlots.delete(meta.name);
      },
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') effectCleanups.push(d);
    },
    inject(_deps, cb) {
      cb(mockCtx);
    },
    get(key) {
      return services[key] ?? null;
    },
  };

  pluginModule.apply(mockCtx);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  const setLang = (nextLang) => {
    currentLang = nextLang;
    for (const fn of localeListeners) fn();
  };

  const setState = (nextState) => {
    state = nextState;
  };

  const getDockOpenStorage = (sessionId) => {
    const raw = storage.get('localmcp-bridge:dock-open-by-session:v1');
    if (!raw) return false;
    return JSON.parse(raw)[sessionId] === true;
  };

  const setDockOpenStorage = (sessionId, open) => {
    const raw = storage.get('localmcp-bridge:dock-open-by-session:v1');
    const map = raw ? JSON.parse(raw) : {};
    if (open) map[sessionId] = true;
    else delete map[sessionId];
    storage.set('localmcp-bridge:dock-open-by-session:v1', JSON.stringify(map));
  };

  const plain = (val) => JSON.parse(JSON.stringify(val));

  const dispose = () => {
    for (const fn of effectCleanups.splice(0)) fn();
  };

  return {
    createRoot,
    registeredSlots,
    registeredDicts,
    rpcCalls,
    styleEls,
    docListeners,
    setDocumentHidden(hidden) {
      mockDocument.hidden = hidden;
      for (const listener of [...(docListeners.get('visibilitychange') || [])]) listener();
    },
    winListeners,
    scheduledTimeouts,
    clearedTimeouts,
    setLang,
    setState,
    flushMicrotasks,
    getDockOpenStorage,
    setDockOpenStorage,
    plain,
    dispose,
  };
}

function makeBaseState(sessionId, bindingOverrides = {}, cdpOverrides = {}) {
  return {
    listening: true,
    port: 19876,
    url: 'http://127.0.0.1:19876/mcp',
    toolCount: 3,
    dormantCount: 0,
    exposedSessions: [
      {
        sessionId,
        alias: 'demo-session',
        shortId: 's1',
        cwd: '/repo',
        toolCount: 3,
        lastActiveAt: Date.now() - 5000,
      },
    ],
    recentCalls: [],
    cdp: {
      cdpUrl: 'http://127.0.0.1:9333',
      browserStatus: 'connected',
      modelCount: 2,
      models: [
        { label: 'Gemini Flash', selected: true, description: '' },
        { label: 'Gemini Pro', selected: false, description: '' },
      ],
      bindings: {
        [sessionId]: {
          chatUrl: 'https://gemini.google.com/app/abc123',
          title: 'Demo Chat - Google Gemini',
          alias: 'demo-session',
          updatedAt: new Date().toISOString(),
          diverged: false,
          divergence: null,
          webTurnCount: 4,
          dshTurnCount: 4,
          lastSyncedAt: new Date(Date.now() - 15000).toISOString(),
          ...bindingOverrides,
        },
      },
      auxRouting: { mode: 'auto', provider: '', model: '' },
      availableAuxModels: [],
      pendingImageCounts: {},
      ...cdpOverrides,
    },
  };
}

function makeSlotProps(sessionId, provider = 'gemini-web-cdp') {
  return {
    sessionId,
    useProjection: (key) => (key === 'modelSelection' ? { current: { provider } } : null),
    useSession: (sel) => sel({ blank: false }),
  };
}

function getDisclosure(root) {
  const toggles = collectNodes(root.getTree()).filter((n) => n.tag === 'button' && n.props.className === 'lmcp-dock-toggle-btn');
  assert.equal(toggles.length, 1, 'The summary has exactly one disclosure');
  return toggles[0];
}

function getHeaderButton(root) {
  return collectNodes(root.getTree()).find((n) => n.tag === 'button');
}

async function mountDock(harness, sessionId, { expanded = true } = {}) {
  if (expanded) harness.setDockOpenStorage(sessionId, true);
  const { Comp: HeaderComp } = harness.registeredSlots.get('conversation.session.header.utilities');
  const { Comp: DockComp } = harness.registeredSlots.get('conversation.input.dock');

  const headerRoot = harness.createRoot(HeaderComp);
  const dockRoot = harness.createRoot(DockComp);

  const props = makeSlotProps(sessionId);
  headerRoot.render(props);
  dockRoot.render(props);
  await harness.flushMicrotasks();
  headerRoot.rerender();
  dockRoot.rerender();

  if (expanded) {
    getDisclosure(dockRoot).props.onClick();
    dockRoot.rerender();
  }

  return { headerRoot, dockRoot, props };
}

test('Sync V2 client.js contract: 7 slots, RPC parity, canonical CSS tokens, and zh/en locale parity', async () => {
  const clientSrc = fs.readFileSync(CLIENT_JS_PATH, 'utf8');
  const rpcContract = await import('../dsh-plugin/rpc-contract.js');

  const match = clientSrc.match(/const BRIDGE_RPC_METHODS = (\[[\s\S]*?\]);/);
  assert.ok(match);
  const clientMethods = JSON.parse(JSON.stringify(vm.runInNewContext(`(${match[1]})`, {})));
  assert.deepEqual(clientMethods, rpcContract.BRIDGE_RPC_METHODS);

  const cssMatch = clientSrc.match(/const WIDGET_CSS = `([\s\S]*?)`;/);
  assert.ok(cssMatch);
  const css = cssMatch[1];
  assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b/gi) || [], [], 'WIDGET_CSS must not hardcode hex colors');
  const canonical = new Set([
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-specific-sidebar-fill',
    '--dsh-composer-side-clearance',
    '--dsh-composer-dock-inset',
    '--dsh-composer-card-max-width',
  ]);
  const used = Array.from(new Set(css.match(/--[a-z0-9-]+/gi) || []));
  assert.deepEqual(used.filter((t) => !canonical.has(t)), []);

  const h = createHarness({ lang: 'en', initialState: makeBaseState('s1') });
  assert.equal(h.registeredSlots.size, 7);
  const zhKeys = Object.keys(h.registeredDicts.zh).sort();
  const enKeys = Object.keys(h.registeredDicts.en).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.ok(h.styleEls.has('localmcp-bridge-dock-css'));
  h.dispose();
  assert.equal(h.styleEls.has('localmcp-bridge-dock-css'), false, 'Style element must be removed on dispose');
});

test('A single native disclosure covers each summary while chat actions and the decorative arrow stay independent', async () => {
  const sid = 'sess-summary';
  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const h = createHarness({ lang, initialState: makeBaseState(sid, { syncStatus: 'in_sync' }) });
    const { dockRoot, headerRoot } = await mountDock(h, sid);
    const checkSummary = (expanded) => {
      const nodes = collectNodes(dockRoot.getTree());
      const summary = nodes.find(n => n.props.className?.split(' ').includes('lmcp-summary'));
      const toggle = getDisclosure(dockRoot);
      const arrows = collectNodes(summary).filter(n => n.props.className?.startsWith('lmcp-chevron-svg'));
      assert.equal(summary.props.onClick, undefined, 'No bubbling row handler');
      assert.equal(summary.props['data-expanded'], String(expanded));
      assert.equal(toggle.props.type, 'button');
      assert.equal(toggle.props['aria-expanded'], String(expanded));
      assert.equal(toggle.props.title, 'Demo Chat');
      assert.equal(arrows.length, 1);
      assert.equal(arrows[0].props['aria-hidden'], true);
      assert.equal(arrows[0].props.onClick, undefined);
      assert.equal(arrows[0].props.className.includes('is-open'), expanded);
      assert.equal(collectNodes(summary).some(n => n.tag === 'button' && collectNodes(n.children).some(c => c === arrows[0] || c.tag === 'button')), false);
      const panel = nodes.find(n => n.props.className === 'lmcp-panel');
      assert.equal(!!panel, expanded);
      assert.equal(toggle.props['aria-controls'], panel?.props.id);
      assert.equal(textOf(dockRoot.getTree()).split('Demo Chat').length, 2);
      assert.doesNotMatch(textOf(summary), /已连接|工具桥接正常|同步于|Connected|Tool bridge ready|web turns/i);
      return toggle;
    };
    checkSummary(true).props.onClick();
    dockRoot.rerender();
    checkSummary(false);
    findButtons(dockRoot.getTree(), zh ? '打开对话' : 'Open chat')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.deepEqual(h.plain(h.rpcCalls.filter(c => c.method === 'focusCdpTab').map(c => c.req)), [{ sessionId: sid }]);
    checkSummary(false).props.onClick();
    dockRoot.rerender();
    checkSummary(true);
    const hide = collectNodes(dockRoot.getTree()).find(n => n.props['aria-label'] === (zh ? '隐藏面板' : 'Hide panel'));
    hide.props.onClick();
    headerRoot.rerender();
    dockRoot.rerender();
    assert.equal(h.getDockOpenStorage(sid), false);
    assert.equal(getHeaderButton(headerRoot).props['aria-expanded'], 'false');
    assert.equal(collectNodes(dockRoot.getTree()).some(n => n.props.role === 'tabpanel'), false);
    const css = h.styleEls.get('localmcp-bridge-dock-css').textContent;
    assert.match(css, /\.lmcp-summary\[data-expanded="true"\]\s*\{[^}]*position:\s*relative/);
    assert.match(css, /\.lmcp-dock-card > :is\(\.lmcp-collapsed-notice, \.lmcp-config-notice-bar\) button,[^{]*\{[^}]*z-index:\s*2/);
    assert.match(css, /\.lmcp-dock-toggle-btn::after\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0[^}]*z-index:\s*1/);
    assert.match(css, /\.lmcp-summary button:not\(\.lmcp-dock-toggle-btn\)\s*\{[^}]*z-index:\s*2/);
    assert.match(css, /\.lmcp-summary \.lmcp-chevron-svg\s*\{[^}]*pointer-events:\s*none/);
    assert.match(css, /\.lmcp-dock-toggle-btn:focus-visible::after\s*\{[^}]*outline:/);
    assert.match(css, /@container \(max-width: 520px\)[\s\S]*?\.lmcp-open-chat svg/);
    assert.doesNotMatch(css, /\.lmcp-dock-toggle-btn:hover\s*\{|\.lmcp-wait-strip/);
    headerRoot.unmount(); dockRoot.unmount(); h.dispose();
  }
});

test('Keyboard disclosure restores focus, respects form controls and confirmations, and opens alerts on the chat tab', async () => {
  const sid = 'sess-keys';
  for (const status of ['in_sync', 'draft', 'history_edited', 'web_ahead']) {
    const h = createHarness({ initialState: makeBaseState(sid, { syncStatus: status }) });
    const { dockRoot, headerRoot } = await mountDock(h, sid);
    const nodes = () => collectNodes(dockRoot.getTree());
    const escape = (inInput = false) => {
      let handled = false;
      nodes().find(n => n.tag === 'section').props.onKeyDown({
        key: 'Escape', target: { closest: () => inInput }, preventDefault() { handled = true; }, stopPropagation() {},
      });
      dockRoot.rerender();
      assert.equal(handled, !inInput);
    };
    escape(true);
    assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'true');
    if (status === 'in_sync') {
      findButtons(dockRoot.getTree(), 'New web chat')[0].props.onClick();
      dockRoot.rerender();
      assert.equal(findButtons(dockRoot.getTree(), 'Confirm new chat?').length, 1);
      escape();
      assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'true');
      assert.equal(findButtons(dockRoot.getTree(), 'Confirm new chat?').length, 0);
    }
    let focused;
    nodes().find(n => n.props.role === 'tablist').props.onKeyDown({
      key: 'ArrowRight', preventDefault() {},
      currentTarget: { querySelectorAll: () => [0, 1].map(i => ({ focus() { focused = i; } })) },
    });
    dockRoot.rerender();
    assert.equal(focused, 1);
    const selectedTab = () => nodes().find(n => n.props.role === 'tab' && n.props['aria-selected'] === 'true');
    assert.match(selectedTab().props.id, /-sessions$/);
    let focusCount = 0;
    getDisclosure(dockRoot).props.ref.current = { focus() { focusCount++; } };
    escape();
    assert.equal(focusCount, 1);
    assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'false');
    getDisclosure(dockRoot).props.onClick({ detail: 0 });
    dockRoot.rerender();
    assert.match(selectedTab().props.id, status === 'in_sync' ? /-sessions$/ : /-chat$/);
    assert.equal(focusCount, 2);
    dockRoot.rerender();
    assert.equal(focusCount, 2, 'Later renders must not steal focus');
    if (status === 'in_sync') {
      getHeaderButton(headerRoot).props.onClick();
      headerRoot.rerender(); dockRoot.rerender();
      assert.equal(dockRoot.getTree(), null);
      getHeaderButton(headerRoot).props.onClick();
      headerRoot.rerender(); dockRoot.rerender();
      assert.match(selectedTab().props.id, /-chat$/, 'The header opens the current chat even after hiding Sessions');
    }
    assert.equal(h.rpcCalls.some(c => ['syncCdpSession', 'unbindCdpSession'].includes(c.method)), false);
    dockRoot.unmount(); headerRoot.unmount(); h.dispose();
  }
});

test('All syncStatus states render cleanly in EN without leaking Chinese syncMessage', async () => {
  const sid = 'sess-all-statuses';
  for (const status of ALL_SYNC_STATUSES) {
    const state = makeBaseState(sid, {
      syncStatus: status,
      diverged: status === 'diverged',
      divergence: status === 'diverged' ? { dshAheadCount: 2, webAheadCount: 3 } : (status === 'web_ahead' ? { webAheadCount: 2, dshAheadCount: 0 } : null),
      revisionCount: status === 'history_edited' ? 2 : 0,
      syncMessage: '服务端中文诊断消息不应出现在英文界面',
    });

    const h = createHarness({ lang: 'en', initialState: state });
    const { headerRoot, dockRoot } = await mountDock(h, sid, { expanded: true });

    const dockText = textOf(dockRoot.getTree());
    const headerBtn = collectNodes(headerRoot.getTree()).find((n) => n.tag === 'button');
    assert.ok(headerBtn, `Header button must render for ${status}`);
    assert.ok(!CJK_RE.test(headerBtn.props['aria-label']), `EN header leaked CJK for ${status}: ${headerBtn.props['aria-label']}`);
    assert.ok(!CJK_RE.test(dockText), `EN dock leaked CJK for ${status}: ${dockText}`);

    // Verify transient states render progressbar & disable sync/refresh/new chat
    if (TRANSIENT_STATUSES.includes(status)) {
      const progress = collectNodes(dockRoot.getTree()).find((n) => n.props?.role === 'progressbar');
      assert.ok(progress, `Progressbar expected for transient status ${status}`);
      const syncBtn = findButtons(dockRoot.getTree(), 'Sync web chat')[0];
      assert.equal(syncBtn?.props.disabled, true, `Sync button must be disabled during ${status}`);
      const fastTimer = h.scheduledTimeouts.find((t) => !t.cleared && t.ms === 2500);
      assert.ok(fastTimer, `Expected 2500ms fast polling during transient status ${status}`);
    }

    // Verify header dot class priority
    const dot = collectNodes(headerRoot.getTree()).find((n) => typeof n.props?.className === 'string' && n.props.className.startsWith('lmcp-header-dot'));
    assert.ok(dot, `Header dot expected for bound session in ${status}`);
    if (status === 'unavailable') assert.match(dot.props.className, /\berr\b/);
    else if (ATTENTION_STATUSES.includes(status)) assert.match(dot.props.className, /\bwarn\b/);
    else if (TRANSIENT_STATUSES.includes(status)) assert.match(dot.props.className, /\bbusy\b/);
    else if (status === 'web_ahead') assert.match(dot.props.className, /\baccent\b/);

    // Switch to zh and confirm localized zh label appears AND zh syncMessage is preserved when appropriate
    h.setLang('zh');
    dockRoot.rerender();
    const zhText = textOf(dockRoot.getTree());
    assert.ok(CJK_RE.test(zhText), `ZH dock should render Chinese text for ${status}`);

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }
});

test('Collapsed dock stays hidden when in_sync, shows slim strips for attention/web_ahead/err', async () => {
  const sid = 'sess-collapsed';

  // in_sync -> null
  {
    const h = createHarness({ lang: 'en', initialState: makeBaseState(sid, { syncStatus: 'in_sync' }) });
    const { dockRoot } = await mountDock(h, sid, { expanded: false });
    assert.equal(dockRoot.getTree(), null);
    dockRoot.unmount();
    h.dispose();
  }

  // web_ahead -> safe 1-click Pull strip
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {
        syncStatus: 'web_ahead',
        divergence: { webAheadCount: 2, dshAheadCount: 0 },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: false });
    const text = textOf(dockRoot.getTree());
    assert.match(text, /2 new Gemini Web turn/);
    const pullBtn = findButtons(dockRoot.getTree(), 'Pull')[0];
    assert.ok(pullBtn);
    pullBtn.props.onClick();
    await h.flushMicrotasks();
    const syncCall = h.rpcCalls.find((c) => c.method === 'syncCdpSession');
    assert.deepEqual(h.plain(syncCall?.req), { sessionId: sid, mode: 'pull' });
    dockRoot.unmount();
    h.dispose();
  }

  // web_ahead collapsed pull throwing Chinese error -> shows EN error strip without leaking Chinese
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'web_ahead' }),
      syncHandler: async () => {
        throw new Error('网络异常，无法拉取');
      },
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: false });
    findButtons(dockRoot.getTree(), 'Pull')[0].props.onClick();
    await h.flushMicrotasks();
    // Wait for notice state after pull resolves
    h.setState(makeBaseState(sid, { syncStatus: 'in_sync' }));
    dockRoot.rerender();
    const text = textOf(dockRoot.getTree());
    assert.ok(!CJK_RE.test(text), `Collapsed error leaked CJK: ${text}`);
    dockRoot.unmount();
    h.dispose();
  }

  // delivery_unknown / history_edited / diverged / unavailable / incomplete / interrupted -> role="alert" strip
  for (const st of ATTENTION_STATUSES) {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, { syncStatus: st, revisionCount: st === 'history_edited' ? 3 : 0 }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: false });
    const alertNode = collectNodes(dockRoot.getTree()).find((n) => n.props?.role === 'alert');
    assert.ok(alertNode, `Collapsed alert strip must appear for ${st}`);
    if (st === 'unavailable') assert.match(alertNode.props.className, /err-strip/);
    else assert.match(alertNode.props.className, /warn-strip/);
    if (st === 'history_edited') assert.match(textOf(alertNode), /3/);
    if (st === 'history_edited') {
      assert.equal(findButtons(dockRoot.getTree(), '处理分叉').length, 0, 'history_edited button must not say 处理分叉');
      assert.ok(findButtons(dockRoot.getTree(), '核对')[0]);
    }
    if (st === 'draft') {
      assert.match(textOf(alertNode), /草稿/);
      assert.ok(findButtons(dockRoot.getTree(), '去处理')[0]);
    }
    dockRoot.unmount();
    h.dispose();
  }
});

test('Confirmation protects merge, retry_delivery, rebind_fresh, and unbind; accepting a reviewable web record applies in one click', async () => {
  const sid = 'sess-confirm';

  // diverged -> merge requires 2 clicks; Cancel aborts
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {
        syncStatus: 'diverged',
        diverged: true,
        divergence: { dshAheadCount: 1, webAheadCount: 2 },
      }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'in_sync' }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: req.mode === 'merge' ? 'merged' : 'rebound_fresh', pulledCount: 2 },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });

    const mergeBtn1 = findButtons(dockRoot.getTree(), 'Append web fork')[0];
    assert.ok(mergeBtn1);
    mergeBtn1.props.onClick();
    dockRoot.rerender();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').length, 0, 'First click must NOT send RPC');
    assert.ok(findButtons(dockRoot.getTree(), 'Confirm append fork?')[0]);

    // Cancel aborts confirmation cleanly
    findButtons(dockRoot.getTree(), 'Cancel')[0].props.onClick();
    dockRoot.rerender();
    assert.ok(findButtons(dockRoot.getTree(), 'Append web fork')[0]);

    // Re-arm and confirm
    findButtons(dockRoot.getTree(), 'Append web fork')[0].props.onClick();
    dockRoot.rerender();
    findButtons(dockRoot.getTree(), 'Confirm append fork?')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    const calls = h.rpcCalls.filter((c) => c.method === 'syncCdpSession');
    assert.deepEqual(h.plain(calls.map((c) => c.req)), [{ sessionId: sid, mode: 'merge' }]);
    assert.match(textOf(dockRoot.getTree()), /Appended 2 web turn/);
    dockRoot.unmount();
    h.dispose();
  }

  // history_edited -> accept_revision applies immediately and shows revisionCount
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {
        syncStatus: 'history_edited',
        revisionCount: 4,
      }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'in_sync' }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'revision_accepted', pulledCount: 0 },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    assert.match(textOf(dockRoot.getTree()), /4 处不同/);
    findButtons(dockRoot.getTree(), '确认更新')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'accept_revision' }],
    );
    assert.match(textOf(dockRoot.getTree()), /网页记录已确认，DSH 原历史已保留/);
    dockRoot.unmount();
    h.dispose();
  }

  // history_edited with revisionCount=0 does not display "(0)"
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'history_edited', revisionCount: 0 }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    assert.doesNotMatch(textOf(dockRoot.getTree()), /\(0 revision/);
    dockRoot.unmount();
    h.dispose();
  }

  // history_edited with queued input: one clear next step, no repeated warning or competing actions.
  for (const [lang, expectedTitle, sendLabel, compareLabel, hint] of [
    ['zh', /先核对网页记录（7 处不同）/, '确认并继续发送', '打开网页对照', /排队中的输入会在处理完成后自动发送/],
    ['en', /Review web record first \(7 differences\)/, 'Confirm and send', 'Compare on web', /Queued input pending/],
  ]) {
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, { syncStatus: 'history_edited', revisionCount: 7, queuedInput: true }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'in_sync' }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'revision_accepted', pulledCount: 0 },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    const tree = dockRoot.getTree();
    const text = textOf(tree);
    assert.match(text, expectedTitle);
    assert.match(text, hint);
    assert.equal(findButtons(tree, sendLabel).length, 1);
    assert.equal(findButtons(tree, lang === 'zh' ? '确认更新' : 'Confirm update').length, 0);
    assert.equal(findButtons(tree, lang === 'zh' ? '另起新绑定' : 'New binding').length, 0);
    assert.equal(findButtons(tree, lang === 'zh' ? '同步网页记录' : 'Sync web chat').length, 0);
    assert.ok(findButtons(tree, compareLabel)[0]);
    if (lang === 'en') assert.ok(!CJK_RE.test(text));
    findButtons(tree, sendLabel)[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'accept_revision' }],
    );
    dockRoot.unmount();
    h.dispose();
  }

  // delivery_unknown -> Check web chat is primary, retry_delivery requires 2 clicks & clarifies no auto-resend
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'delivery_unknown' }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'in_sync' }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'delivery_cleared', pulledCount: 0 },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    const openBtn = findButtons(dockRoot.getTree(), 'Check web chat')[0];
    assert.ok(openBtn && /\bprimary\b/.test(openBtn.props.className));

    findButtons(dockRoot.getTree(), 'Checked, unlock')[0].props.onClick();
    dockRoot.rerender();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').length, 0);
    findButtons(dockRoot.getTree(), 'Confirm checked (no resend)?')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'retry_delivery' }],
    );
    assert.match(textOf(dockRoot.getTree()), /not auto-resent/);
    dockRoot.unmount();
    h.dispose();
  }

  // rebind_fresh & newWebChat unbind require 2 clicks
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'diverged', diverged: true }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });

    findButtons(dockRoot.getTree(), 'New binding')[0].props.onClick();
    dockRoot.rerender();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').length, 0);
    findButtons(dockRoot.getTree(), 'Confirm new binding?')[0].props.onClick();
    await h.flushMicrotasks();
    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'rebind_fresh' }],
    );

    findButtons(dockRoot.getTree(), 'New web chat')[0].props.onClick();
    dockRoot.rerender();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'unbindCdpSession').length, 0);
    findButtons(dockRoot.getTree(), 'Confirm new chat?')[0].props.onClick();
    await h.flushMicrotasks();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'unbindCdpSession').length, 1);

    dockRoot.unmount();
    h.dispose();
  }
});

test('Armed confirmation disarms when switching sessions or syncStatus changes', async () => {
  const s1 = 'sess-a';
  const s2 = 'sess-b';
  const base = makeBaseState(s1, { syncStatus: 'diverged', diverged: true });
  base.cdp.bindings[s2] = {
    chatUrl: 'https://gemini.google.com/app/def456',
    title: 'Second Chat',
    syncStatus: 'diverged',
    diverged: true,
    webTurnCount: 2,
  };

  const h = createHarness({ lang: 'en', initialState: base });
  h.setDockOpenStorage(s1, true);
  h.setDockOpenStorage(s2, true);
  const { Comp: DockComp } = h.registeredSlots.get('conversation.input.dock');
  const root = h.createRoot(DockComp);

  root.render(makeSlotProps(s1));
  await h.flushMicrotasks();
  root.rerender();
  collectNodes(root.getTree()).find((n) => n.tag === 'button' && n.props.className === 'lmcp-dock-toggle-btn').props.onClick();
  root.rerender();

  // Arm merge on s1
  findButtons(root.getTree(), 'Append web fork')[0].props.onClick();
  root.rerender();
  assert.ok(findButtons(root.getTree(), 'Confirm append fork?')[0]);

  // Switch to s2 -> must be disarmed
  root.render(makeSlotProps(s2));
  await h.flushMicrotasks();
  root.rerender();
  assert.equal(findButtons(root.getTree(), 'Confirm append fork?').length, 0);
  assert.ok(findButtons(root.getTree(), 'Append web fork')[0]);

  root.unmount();
  h.dispose();
});

test('Legacy bindings (without syncStatus) and unknown future statuses remain compatible, and Sessions list shows sync badges', async () => {
  const s1 = 'sess-legacy';
  const s2 = 'sess-unknown';
  const s3 = 'sess-edited';
  const state = makeBaseState(s1, { diverged: true, divergence: { dshAheadCount: 1, webAheadCount: 1 } });
  delete state.cdp.bindings[s1].syncStatus;
  state.cdp.bindings[s2] = { chatUrl: '', syncStatus: 'future_sync_state_v9' };
  state.cdp.bindings[s3] = { chatUrl: 'https://gemini.google.com/app/xyz', syncStatus: 'history_edited', revisionCount: 1 };
  state.exposedSessions.push({ sessionId: s3, alias: 'edited-sess', shortId: 's3', cwd: '/repo', toolCount: 2, lastActiveAt: Date.now() });

  const h = createHarness({ lang: 'en', initialState: state });
  const { dockRoot } = await mountDock(h, s1, { expanded: true });
  assert.match(textOf(dockRoot.getTree()), /Diverged/, 'Legacy diverged:true should map to diverged');

  // Switch to Sessions tab and confirm Sync V2 badges appear
  findButtons(dockRoot.getTree(), /Sessions/)[0].props.onClick();
  dockRoot.rerender();
  const sessText = textOf(dockRoot.getTree());
  assert.match(sessText, /Diverged/);
  assert.match(sessText, /Review needed/);

  // Verify unknown future status does not crash
  h.setDockOpenStorage(s2, true);
  dockRoot.render(makeSlotProps(s2));
  await h.flushMicrotasks();
  dockRoot.rerender();
  assert.ok(dockRoot.getTree());

  // Verify incomplete, interrupted, and unavailable recovery callouts
  for (const [st, expectedBtn] of [
    ['incomplete', 'Recheck'],
    ['interrupted', 'Recheck'],
    ['unavailable', 'Launch browser'],
  ]) {
    const recState = makeBaseState(s1, { syncStatus: st }, { browserStatus: st === 'unavailable' ? 'disconnected' : 'connected' });
    const rh = createHarness({ lang: 'en', initialState: recState });
    const { dockRoot: rRoot } = await mountDock(rh, s1, { expanded: true });
    const btn = findButtons(rRoot.getTree(), expectedBtn)[0];
    assert.ok(btn, `Expected button "${expectedBtn}" for status ${st}`);
    if (st === 'interrupted') {
      assert.ok(findButtons(rRoot.getTree(), 'Checked, unlock')[0], 'interrupted must keep unlock action');
    }
    rRoot.unmount();
    rh.dispose();
  }

  // Verify RPC sync action.message with CJK is filtered in EN UI
  {
    const sh = createHarness({
      lang: 'en',
      initialState: makeBaseState(s1, { syncStatus: 'in_sync' }),
      syncHandler: async (req) => ({
        ...makeBaseState(s1, { syncStatus: 'incomplete' }),
        cdpAction: { kind: 'sync', ok: false, mode: req.mode, status: 'incomplete', message: '网页记录不完整' },
      }),
    });
    const { dockRoot: sRoot } = await mountDock(sh, s1, { expanded: true });
    findButtons(sRoot.getTree(), 'Sync web chat')[0].props.onClick();
    await sh.flushMicrotasks();
    sRoot.rerender();
    const out = textOf(sRoot.getTree());
    assert.ok(!CJK_RE.test(out), `RPC action.message CJK leaked into EN UI: ${out}`);
    assert.match(out, /incomplete/i);
    sRoot.unmount();
    sh.dispose();
  }

  // Verify EN RPC thrown Chinese error does not leak raw Chinese
  const errHarness = createHarness({
    lang: 'en',
    initialState: makeBaseState(s1, { syncStatus: 'in_sync' }),
    syncHandler: async () => {
      throw new Error('后端同步失败，请稍后重试');
    },
  });
  const { dockRoot: errRoot } = await mountDock(errHarness, s1, { expanded: true });
  findButtons(errRoot.getTree(), 'Sync web chat')[0].props.onClick();
  await errHarness.flushMicrotasks();
  errRoot.rerender();
  const errText = textOf(errRoot.getTree());
  assert.ok(!CJK_RE.test(errText), `Thrown Chinese error leaked into EN UI: ${errText}`);
  assert.match(errText, /Action failed/);

  dockRoot.unmount();
  errRoot.unmount();
  h.dispose();
  errHarness.dispose();
});

test('reviewed deliveries and active web replies have distinct rechecks, without a second unlock or a hidden send', async () => {
  const sid = 'reviewed-echo';
  for (const lang of ['zh', 'en']) {
    for (const syncStatus of ['delivery_unmatched', 'web_busy']) {
      const zh = lang === 'zh';
      const h = createHarness({ lang, initialState: makeBaseState(sid, { syncStatus, queuedInput: true }),
        syncHandler: async req => ({ ...makeBaseState(sid, { syncStatus, queuedInput: true }),
          cdpAction: { kind: 'sync', ok: false, mode: req.mode, status: syncStatus, message: '网页中文诊断' } }) });
      const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
      const reason = syncStatus === 'delivery_unmatched' ? /上次提问|previous question/i : /网页正在回复|Gemini Web is replying/;
      assert.match(textOf(dockRoot.getTree()), reason);
      findButtons(dockRoot.getTree(), zh ? '查看' : 'Inspect')[0].props.onClick();
      dockRoot.rerender();
      const tree = dockRoot.getTree();
      assert.match(textOf(tree), reason);
      assert.match(textOf(tree), /排队中的输入|queued input/i);
      assert.doesNotMatch(textOf(tree), /不完整|incomplete|同步网页记录|Sync web chat/i);
      assert.equal(findButtons(tree, /解除锁定|unlock/i).length, 0);
      if (syncStatus === 'delivery_unmatched') {
        assert.match(textOf(tree), /不会自动重发|won’t be resent/i);
        assert.equal(findButtons(tree, zh ? '打开网页检查' : 'Check web chat').length, 1);
      }
      const send = findButtons(tree, zh ? '检查并继续发送' : 'Recheck and send');
      assert.equal(send.length, 1);
      assert.equal(h.rpcCalls.filter(c => c.method === 'syncCdpSession').length, 0);
      send[0].props.onClick();
      await h.flushMicrotasks();
      dockRoot.rerender();
      assert.deepEqual(h.plain(h.rpcCalls.filter(c => c.method === 'syncCdpSession').map(c => c.req)), [{ sessionId: sid, mode: 'pull' }]);
      assert.match(textOf(dockRoot.getTree()), reason);
      assert.match(textOf(dockRoot.getTree()), syncStatus === 'delivery_unmatched'
        ? /本次检查仍未匹配|last check found no match/ : /网页回复尚未结束|reply is still in progress/);
      assert.doesNotMatch(textOf(dockRoot.getTree()), /网页中文诊断|不完整|incomplete/i);
      dockRoot.unmount();
      headerRoot.unmount();
      h.dispose();
    }
  }
});

test('a healthy background poll does not hide an input awaiting manual resume', async () => {
  for (const expanded of [false, true]) {
    const sid = 'queued-after-draft';
    const h = createHarness({ lang: 'en', initialState: makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true }) });
    const { dockRoot } = await mountDock(h, sid, { expanded });
    assert.match(textOf(dockRoot.getTree()), /Input is waiting/);
    assert.equal(findButtons(dockRoot.getTree(), 'Recheck and send').length, 1);
    assert.equal(findButtons(dockRoot.getTree(), 'Sync web chat').length, 0);
    dockRoot.unmount();
    h.dispose();
  }
});

test('Review fix ①: browserBusyHere scopes busy state to activeTurnSessionIds while refresh models stays global', async () => {
  const sid = 'sess-here';
  const other = 'sess-other';

  // Another session is active -> current session must NOT appear busy or disable sync buttons
  {
    const state = makeBaseState(
      sid,
      { syncStatus: 'diverged', diverged: true, divergence: { dshAheadCount: 1, webAheadCount: 1 } },
      { browserStatus: 'busy', browserInfo: { status: 'busy', activeTurnSessionIds: [other] } },
    );
    const h = createHarness({ lang: 'en', initialState: state });
    const { headerRoot, dockRoot } = await mountDock(h, sid, { expanded: true });

    assert.equal(findButtons(dockRoot.getTree(), 'Sync web chat')[0].props.disabled, false);
    assert.equal(findButtons(dockRoot.getTree(), 'Append web fork')[0].props.disabled, false);
    assert.equal(findButtons(dockRoot.getTree(), 'Refresh models')[0].props.disabled, true, 'Refresh models stays globally disabled while browser is busy');

    // Test healthy binding when another session is busy
    const healthyState = makeBaseState(
      sid,
      { syncStatus: 'in_sync' },
      { browserStatus: 'busy', browserInfo: { status: 'busy', activeTurnSessionIds: [other] } },
    );
    const hh = createHarness({ lang: 'en', initialState: healthyState });
    const { headerRoot: hHeader, dockRoot: hDock } = await mountDock(hh, sid, { expanded: true });
    const hDot = collectNodes(hHeader.getTree()).find((n) => typeof n.props?.className === 'string' && n.props.className.startsWith('lmcp-header-dot'));
    assert.doesNotMatch(hDot.props.className, /\bbusy\b/, 'Header dot must not pulse when another session is busy');
    assert.doesNotMatch(textOf(hDock.getTree()), /Generating on web|Browser busy/);
    assert.equal(findButtons(hDock.getTree(), 'Sync web chat')[0].props.disabled, false);
    assert.equal(findButtons(hDock.getTree(), 'Refresh models')[0].props.disabled, true);

    headerRoot.unmount();
    dockRoot.unmount();
    hHeader.unmount();
    hDock.unmount();
    h.dispose();
    hh.dispose();
  }

  // Current session IS in activeTurnSessionIds -> busy & sync disabled
  {
    const state = makeBaseState(
      sid,
      { syncStatus: 'in_sync' },
      { browserStatus: 'busy', browserInfo: { status: 'busy', activeTurnSessionIds: [sid] } },
    );
    const h = createHarness({ lang: 'en', initialState: state });
    const { headerRoot, dockRoot } = await mountDock(h, sid, { expanded: true });
    const dot = collectNodes(headerRoot.getTree()).find((n) => typeof n.props?.className === 'string' && n.props.className.startsWith('lmcp-header-dot'));
    assert.match(dot.props.className, /\bbusy\b/);
    assert.match(textOf(dockRoot.getTree()), /Generating on web/);
    assert.equal(findButtons(dockRoot.getTree(), 'Sync web chat')[0].props.disabled, true);
    assert.equal(findButtons(dockRoot.getTree(), 'Refresh models')[0].props.disabled, true);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }
});

test('Review fix ②: first delivery_unknown without chatUrl shows unconfirmed copy, opens dedicated browser, and never suggests sending directly', async () => {
  const sid = 'sess-first-unknown';
  const state = makeBaseState(sid, {
    chatUrl: '',
    title: '',
    syncStatus: 'delivery_unknown',
    syncToken: 'tok-first-1',
  });

  // Collapsed ZH
  {
    const h = createHarness({ lang: 'zh', initialState: state });
    const { dockRoot } = await mountDock(h, sid, { expanded: false });
    const text = textOf(dockRoot.getTree());
    assert.match(text, /首次投递尚未确认，请在独立浏览器核对最近对话/);
    assert.doesNotMatch(text, /已绑定网页对话/);
    dockRoot.unmount();
    h.dispose();
  }

  // Expanded ZH: primary button launches browser, 2-step unlock & rebind carry syncToken
  {
    const h = createHarness({ lang: 'zh', initialState: state });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    const text = textOf(dockRoot.getTree());
    assert.match(text, /首次投递尚未确认，请在独立浏览器核对最近对话/);
    assert.doesNotMatch(text, /已绑定网页对话|选 Gemini Web 模型发消息/);
    const openBrowserBtn = findButtons(dockRoot.getTree(), '打开独立浏览器')[0];
    assert.ok(openBrowserBtn && /\bprimary\b/.test(openBrowserBtn.props.className));
    openBrowserBtn.props.onClick();
    await h.flushMicrotasks();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'launchCdpBrowser').length, 1);

    findButtons(dockRoot.getTree(), '已检查，解除锁定')[0].props.onClick();
    dockRoot.rerender();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').length, 0);
    findButtons(dockRoot.getTree(), '确认已检查网页（不重发）？')[0].props.onClick();
    await h.flushMicrotasks();
    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'retry_delivery', syncToken: 'tok-first-1' }],
    );
    dockRoot.unmount();
    h.dispose();
  }
});

test('Review fix ③: draft is an attention blocker with Open web + Recheck actions and Sessions badge', async () => {
  const sid = 'sess-draft';
  const state = makeBaseState(sid, { syncStatus: 'draft', queuedInput: true });
  const h = createHarness({ lang: 'zh', initialState: state });
  const { headerRoot, dockRoot } = await mountDock(h, sid, { expanded: true });

  const dot = collectNodes(headerRoot.getTree()).find((n) => typeof n.props?.className === 'string' && n.props.className.startsWith('lmcp-header-dot'));
  assert.match(dot.props.className, /\bwarn\b/);

  const alertCallout = collectNodes(dockRoot.getTree()).find((n) => n.props?.role === 'alert');
  assert.ok(alertCallout, 'draft must render as alert callout');
  assert.match(textOf(alertCallout), /草稿/);
  assert.match(textOf(alertCallout), /附件/);
  assert.match(textOf(alertCallout), /取消编辑/);
  assert.match(textOf(alertCallout), /排队中的输入/);
  assert.ok(findButtons(dockRoot.getTree(), '打开网页')[0]);
  assert.ok(findButtons(dockRoot.getTree(), '重新检查')[0]);

  findButtons(dockRoot.getTree(), /会话/)[0].props.onClick();
  dockRoot.rerender();
  assert.match(textOf(dockRoot.getTree()), /网页草稿阻塞/);

  headerRoot.unmount();
  dockRoot.unmount();
  h.dispose();
});

test('tab_unresponsive and model_unverified prioritize wake/recheck actions, hide raw errors, and block resume_input', async () => {
  const rawSecret = 'RAW_TIMEOUT_AND_PROMPT_SECRET';
  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const sid = `sess-tab-${lang}`;
    const b = { syncStatus: 'tab_unresponsive', syncMessage: rawSecret, queuedInput: true, retryQueueCount: 1, retryQueueToken: 'rq-tok-1' };
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, b, { modelChecks: { [sid]: { model: 'web:Helium', reasoningEffort: 'low', status: 'effort_missing' } } }),
      syncHandler: async (req) => ({ ...makeBaseState(sid, b), cdpAction: { kind: 'sync', ok: false, mode: req.mode, status: 'tab_unresponsive', message: rawSecret } }),
    });
    const { headerRoot, dockRoot } = await mountDock(h, sid, { expanded: false });
    dockRoot.render({ ...makeSlotProps(sid), useProjection: k => k === 'modelSelection'
      ? { current: { provider: 'gemini-web-cdp', model: 'web:Helium', reasoningEffort: 'low' } } : null });
    assert.equal(collectNodes(dockRoot.getTree()).some(n => n.props?.['data-model-check-status'] === 'effort_missing'), false);
    assert.match(collectNodes(headerRoot.getTree()).find((n) => n.tag === 'button').props['aria-label'], zh ? /网页标签页无响应/ : /Web tab unresponsive/);
    const openCollapsed = findButtons(dockRoot.getTree(), zh ? '打开对话' : 'Open chat');
    assert.ok(openCollapsed.length === 1 && /\bprimary\b/.test(openCollapsed[0].props.className));
    assert.equal(findButtons(dockRoot.getTree(), zh ? '重新检查' : 'Recheck').length, 1);
    assert.equal(findButtons(dockRoot.getTree(), zh ? '检查并发送这条' : 'Check and send this one').length, 0);
    assert.equal(findButtons(dockRoot.getTree(), zh ? '检查并继续发送' : 'Recheck and send').length, 0);
    assert.ok(!JSON.stringify(dockRoot.getTree()).includes(rawSecret));
    openCollapsed[0].props.onClick();
    await h.flushMicrotasks();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'focusCdpTab').length, 1);
    findButtons(dockRoot.getTree(), zh ? '查看' : 'Inspect')[0].props.onClick();
    dockRoot.rerender();
    const tree = dockRoot.getTree();
    assert.ok(collectNodes(tree).find((n) => n.props?.['data-sync-status'] === 'tab_unresponsive'));
    assert.ok(!JSON.stringify(tree).includes(rawSecret));
    assert.equal(findButtons(tree, zh ? '检查并发送这条' : 'Check and send this one').length, 0);
    assert.equal(findButtons(tree, zh ? '同步网页记录' : 'Sync web chat').length, 0);
    assert.doesNotMatch(textOf(tree), /不可用|已无可选|unavailable|no longer offers/i);
    if (!zh) assert.ok(!CJK_RE.test(textOf(tree)));
    findButtons(tree, zh ? '重新检查' : 'Recheck')[0].props.onClick();
    await h.flushMicrotasks();
    assert.deepEqual(h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)), [{ sessionId: sid, mode: 'pull' }]);
    assert.ok(!JSON.stringify(dockRoot.getTree()).includes(rawSecret));
    dockRoot.unmount(); headerRoot.unmount(); h.dispose();

    const mh = createHarness({ lang, initialState: makeBaseState(sid, { syncStatus: 'model_unverified', syncMessage: rawSecret, queuedInput: true }) });
    const mm = await mountDock(mh, sid, { expanded: false });
    const refresh = findButtons(mm.dockRoot.getTree(), zh ? '刷新模型' : 'Refresh models');
    assert.equal(refresh.length, 1);
    assert.equal(findButtons(mm.dockRoot.getTree(), zh ? '重新检查' : 'Recheck').length, 0);
    refresh[0].props.onClick();
    await mh.flushMicrotasks();
    mm.dockRoot.rerender();
    assert.deepEqual(mh.plain(mh.rpcCalls.find(c => c.method === 'refreshCdpModels').req), { sessionId: sid });
    assert.equal(mh.rpcCalls.filter(c => c.method === 'syncCdpSession').length, 0);
    assert.equal(getDisclosure(mm.dockRoot).props['aria-expanded'], 'false');
    getDisclosure(mm.dockRoot).props.onClick();
    mm.dockRoot.rerender();
    const mtree = mm.dockRoot.getTree();
    assert.ok(collectNodes(mtree).find((n) => n.props?.['data-sync-status'] === 'model_unverified'));
    assert.ok(!JSON.stringify(mtree).includes(rawSecret));
    assert.equal(findButtons(mtree, zh ? '打开对话' : 'Open chat').length, 1);
    assert.equal(findButtons(mtree, zh ? '重新检查' : 'Recheck').length, 1);
    assert.equal(findButtons(mtree, zh ? '刷新模型' : 'Refresh models').length, 1);
    assert.equal(findButtons(mtree, zh ? '检查并继续发送' : 'Recheck and send').length, 0);
    assert.equal(findButtons(mtree, zh ? '检查并发送这条' : 'Check and send this one').length, 0);
    if (!zh) assert.ok(!CJK_RE.test(textOf(mtree)));
    mm.dockRoot.unmount(); mm.headerRoot.unmount(); mh.dispose();
  }
  // Blank unbound first send still surfaces tab_unresponsive
  const bh = createHarness({ lang: 'en', initialState: makeBaseState('sess-blank-sleep', { chatUrl: '', syncStatus: 'tab_unresponsive', retryQueueCount: 1, retryQueueToken: 't1' }) });
  const broot = bh.createRoot(bh.registeredSlots.get('conversation.input.dock').Comp);
  broot.render({ sessionId: 'sess-blank-sleep', useProjection: (k) => (k === 'modelSelection' ? { current: { provider: 'gemini-web-cdp', model: 'web:Helium', reasoningEffort: 'low' } } : null), useSession: (sel) => sel({ blank: true }) });
  await bh.flushMicrotasks(); broot.rerender();
  assert.equal(findButtons(broot.getTree(), 'Open browser').length, 1);
  assert.equal(findButtons(broot.getTree(), 'Check and send this one').length, 0);
  broot.unmount(); bh.dispose();
});

test('modelCheck tab_unresponsive avoids effort-missing copy and offers Open chat', async () => {
  const sid = 'sess-check-sleep';
  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, { syncStatus: 'in_sync', webModel: { id: 'web:Helium', label: 'Helium', selected: true, reasoningEffort: 'low' } },
        { modelChecks: { [sid]: { model: 'web:Helium', reasoningEffort: 'low', status: 'tab_unresponsive' } } }),
    });
    h.setDockOpenStorage(sid, true);
    const root = h.createRoot(h.registeredSlots.get('conversation.input.dock').Comp);
    root.render({ sessionId: sid, useProjection: (k) => (k === 'modelSelection' ? { current: { provider: 'gemini-web-cdp', model: 'web:Helium', reasoningEffort: 'low' } } : null), useSession: (sel) => sel({ blank: false }) });
    await h.flushMicrotasks(); root.rerender();
    collectNodes(root.getTree()).find((n) => n.tag === 'button' && n.props.className === 'lmcp-dock-toggle-btn').props.onClick();
    root.rerender();
    const node = collectNodes(root.getTree()).find((n) => n.props?.['data-model-check-status'] === 'tab_unresponsive');
    assert.ok(node && node.props.role === 'status');
    assert.doesNotMatch(textOf(node), /不可用|已无可选|unavailable|no longer offers/i);
    assert.equal(findButtons(node, zh ? '打开对话' : 'Open chat').length, 1);
    assert.equal(findButtons(node, zh ? '刷新模型' : 'Refresh models').length, 0);
    assert.match(textOf(collectNodes(root.getTree()).find((n) => n.props?.['data-model-summary'] === 'true')), zh ? /待复核/ : /Needs verification/);
    if (!zh) assert.ok(!CJK_RE.test(textOf(node)));
    root.unmount(); h.dispose();
  }
});

test('retryQueueCount gates mode=resume_input with waitId and keeps Recheck pull-only', async () => {
  const sid = 'sess-retry';
  const rawSecret = 'RAW_RETRY_SECRET';
  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh';
    const ph = createHarness({
      lang,
      initialState: makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true, retryQueueCount: 1, retryQueueToken: 'wait-tok-99', syncMessage: rawSecret }),
      syncHandler: async (req) => ({ ...makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true, retryQueueCount: 1, retryQueueToken: 'wait-tok-99' }), cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'in_sync' } }),
    });
    const pm = await mountDock(ph, sid, { expanded: true });
    assert.ok(!JSON.stringify(pm.dockRoot.getTree()).includes(rawSecret));
    assert.equal(findButtons(pm.dockRoot.getTree(), zh ? '新开网页对话' : 'New web chat')[0].props.disabled, true);
    pm.dockRoot.render({ ...pm.props, useProjection: key => key === 'modelSelection'
      ? { current: { provider: 'gemini-web-cdp' }, next: { provider: 'workbuddy' } } : null });
    assert.equal(findButtons(pm.dockRoot.getTree(), zh ? '检查并发送这条' : 'Check and send this one').length, 0);
    assert.match(textOf(pm.dockRoot.getTree()), zh ? /切回 Gemini Web/ : /Switch back to Gemini Web/);
    pm.dockRoot.render(pm.props);
    assert.match(textOf(pm.dockRoot.getTree()), zh ? /继续发送队列/ : /Resume queue/);
    assert.equal(findButtons(pm.dockRoot.getTree(), zh ? '检查并继续发送' : 'Recheck and send').length, 0);
    findButtons(pm.dockRoot.getTree(), zh ? '重新检查' : 'Recheck')[0].props.onClick();
    await ph.flushMicrotasks();
    findButtons(pm.dockRoot.getTree(), zh ? '检查并发送这条' : 'Check and send this one')[0].props.onClick();
    await ph.flushMicrotasks();
    assert.deepEqual(ph.plain(ph.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'pull' }, { sessionId: sid, mode: 'resume_input', waitId: 'wait-tok-99' }]);
    pm.dockRoot.unmount(); pm.headerRoot.unmount(); ph.dispose();

    for (const syncStatus of ['in_sync', 'web_ahead', 'history_edited', 'web_busy', 'tab_unresponsive']) {
      const mh = createHarness({
        lang,
        initialState: makeBaseState(sid, {
          syncStatus, revisionCount: syncStatus === 'history_edited' ? 2 : 0, queuedInput: true, retryQueueCount: 3, retryQueueToken: 'unused-tok', syncMessage: rawSecret,
          divergence: syncStatus === 'web_ahead' ? { webAheadCount: 1, dshAheadCount: 0 } : undefined,
        }),
      });
      const mm = await mountDock(mh, sid, { expanded: true });
      const txt = textOf(mm.dockRoot.getTree());
      assert.ok(!JSON.stringify(mm.dockRoot.getTree()).includes(rawSecret) && /3/.test(txt));
      assert.equal(findButtons(mm.dockRoot.getTree(), zh ? '检查并发送这条' : 'Check and send this one').length, 0);
      assert.equal(findButtons(mm.dockRoot.getTree(), zh ? '检查并继续发送' : 'Recheck and send').length, 0);
      assert.equal(findButtons(mm.dockRoot.getTree(), zh ? '确认并继续发送' : 'Confirm and send').length, 0);
      if (!zh) assert.ok(!CJK_RE.test(txt));
      mm.dockRoot.unmount(); mm.headerRoot.unmount(); mh.dispose();
    }
  }
  // Missing token, negative count, and wait_not_active error stay safe
  const nh = createHarness({ lang: 'en', initialState: makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true, retryQueueCount: 1, retryQueueToken: '' }) });
  const nm = await mountDock(nh, sid, { expanded: true });
  assert.equal(findButtons(nm.dockRoot.getTree(), 'Check and send this one').length, 0);
  assert.equal(findButtons(nm.dockRoot.getTree(), 'Recheck').length, 1);
  nm.dockRoot.unmount(); nm.headerRoot.unmount(); nh.dispose();

  const eh = createHarness({ lang: 'en', initialState: makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true, retryQueueCount: -2 }) });
  const em = await mountDock(eh, sid, { expanded: true });
  assert.equal(collectNodes(em.dockRoot.getTree()).find((n) => n.props?.['data-retry-queue-count']), undefined);
  em.dockRoot.unmount(); em.headerRoot.unmount(); eh.dispose();

  const fh = createHarness({
    lang: 'en',
    initialState: makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true, retryQueueCount: 1, retryQueueToken: 'stale-tok' }),
    syncHandler: async (req) => ({ ...makeBaseState(sid, { syncStatus: 'in_sync', queuedInput: true, retryQueueCount: 1, retryQueueToken: 'new-tok' }), cdpAction: { kind: 'sync', ok: false, mode: req.mode, code: 'wait_not_active', message: rawSecret } }),
  });
  const fm = await mountDock(fh, sid, { expanded: true });
  findButtons(fm.dockRoot.getTree(), 'Check and send this one')[0].props.onClick();
  await fh.flushMicrotasks();
  fm.dockRoot.rerender();
  assert.ok(!JSON.stringify(fm.dockRoot.getTree()).includes(rawSecret));
  assert.match(textOf(fm.dockRoot.getTree()), /no active wait|expired|not active/i);
  fm.dockRoot.unmount(); fm.headerRoot.unmount(); fh.dispose();
});

test('Advanced tab cleanup settings validate both languages, preserve edits on polls and disable the limit when off', async () => {
  const sid = 'sess-tab-cleanup-settings';

  const makeConfigState = (rtOverrides = {}) => makeBaseState(sid, {}, {
    runtimeSettings: {
      cdpUrl: 'http://127.0.0.1:9444',
      mcpMentionName: 'MyMCP',
      port: 19876,
      chromeBin: 'C:/Chrome/chrome.exe',
      chromeProfileDir: 'D:/profile',
      replyTimeoutMinutes: 15,
      postToolTimeoutMinutes: 10,
      ...rtOverrides,
    },
    canEditPort: true,
  });

  const getInputByLabel = (root, label) => collectNodes(root.getTree()).find(
    (n) => n.tag === 'input' && n.props?.['aria-label'] === label
  );
  const getSummaryTag = (root) => collectNodes(root.getTree()).find(
    (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-tab-cleanup-summary')
  );
  const getOffBadge = (root) => collectNodes(root.getTree()).find(
    (n) => n.props?.['data-tab-cleanup-state'] === 'off'
  );

  async function mount(lang, settings) {
    const h = createHarness({ lang, initialState: makeConfigState(settings) });
    const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
    const root = h.createRoot(ConfigComp);
    root.render({});
    await h.flushMicrotasks();
    root.rerender();
    return { h, root };
  }

  {
    const { h, root } = await mount('zh');
    assert.equal(getSummaryTag(root)?.props['data-tab-cleanup-summary'], 'active');
    assert.match(textOf(getSummaryTag(root)), /标签页清理 10 分钟 · 5 页/);
    assert.equal(getOffBadge(root), undefined);

    const zhText = textOf(root.getTree());
    assert.match(zhText, /标签页自动清理/);
    assert.match(zhText, /每 30 秒.*插件自动打开的后台空闲页/);
    assert.match(zhText, /刷新.*重新计时.*切回也会保留该页/);
    assert.match(zhText, /最久未用.*至少 1 分钟/);
    assert.match(zhText, /草稿.*暂时超限.*保留绑定.*原对话/);

    assert.equal(getInputByLabel(root, '后台空闲回收（分钟）')?.props.value, '10');
    assert.equal(getInputByLabel(root, '托管标签页软上限')?.props.value, '5');
    assert.equal(getInputByLabel(root, '托管标签页软上限')?.props.disabled, false);

    // Switch to EN and confirm zero CJK leak
    h.setLang('en');
    root.rerender();
    const enText = textOf(root.getTree());
    assert.ok(!CJK_RE.test(enText), `EN tab cleanup config leaked CJK: ${enText}`);
    assert.match(textOf(getSummaryTag(root)), /Tab cleanup 10m · 5 tabs/);
    assert.match(enText, /automatic tab cleanup/i);
    assert.match(enText, /Every 30 seconds.*idle background tabs.*automatically/);
    assert.match(enText, /verified reload restarts the timer.*even if you switch back/);
    assert.match(enText, /least recently used.*1 idle minute/);
    assert.match(enText, /drafts.*temporarily exceed the limit.*reopens the same chat/);

    // Independent validation for tabIdleMinutes (0–1440)
    h.setLang('zh');
    root.rerender();
    for (const badIdle of ['-1', '1441', '10.5', '', 'abc']) {
      getInputByLabel(root, '后台空闲回收（分钟）').props.onChange({ target: { value: badIdle } });
      root.rerender();
      findButtons(root.getTree(), '保存高级设置')[0].props.onClick();
      await h.flushMicrotasks();
      root.rerender();
      assert.equal(h.rpcCalls.filter((c) => c.method === 'updateSettings').length, 0, `Should block invalid tabIdleMinutes=${badIdle}`);
      assert.equal(getInputByLabel(root, '后台空闲回收（分钟）')?.props['aria-invalid'], 'true');
      assert.match(textOf(root.getTree()), /请输入 0–1440 的整数分钟/);
    }

    // Switching to EN re-localizes active tabIdleMinutes error without CJK leak
    h.setLang('en');
    root.rerender();
    const enIdleErr = textOf(root.getTree());
    assert.match(enIdleErr, /Enter an integer from 0 to 1440 minutes/);
    assert.ok(!CJK_RE.test(enIdleErr), `EN leaked CJK during tabIdleMinutes validation: ${enIdleErr}`);

    // Independent validation for maxManagedTabs (1–50)
    h.setLang('zh');
    root.rerender();
    getInputByLabel(root, '后台空闲回收（分钟）').props.onChange({ target: { value: '15' } });
    root.rerender();
    for (const badMax of ['0', '51', '2.5', '-1', '', 'xyz']) {
      getInputByLabel(root, '托管标签页软上限').props.onChange({ target: { value: badMax } });
      root.rerender();
      findButtons(root.getTree(), '保存高级设置')[0].props.onClick();
      await h.flushMicrotasks();
      root.rerender();
      assert.equal(h.rpcCalls.filter((c) => c.method === 'updateSettings').length, 0, `Should block invalid maxManagedTabs=${badMax}`);
      assert.equal(getInputByLabel(root, '托管标签页软上限')?.props['aria-invalid'], 'true');
      assert.match(textOf(root.getTree()), /请输入 1–50 的整数/);
    }

    // EN re-localization for maxManagedTabs error
    h.setLang('en');
    root.rerender();
    const enMaxErr = textOf(root.getTree());
    assert.match(enMaxErr, /Enter an integer from 1 to 50/);
    assert.ok(!CJK_RE.test(enMaxErr), `EN leaked CJK during maxManagedTabs validation: ${enMaxErr}`);

    // Setting tabIdleMinutes to 0 disables maxManagedTabs, clears its error, updates copy, and saves 0 without invalid maxManagedTabs
    getInputByLabel(root, 'Idle tab cleanup (minutes)').props.onChange({ target: { value: '0' } });
    root.rerender();
    const disabledMaxInput = getInputByLabel(root, 'Soft limit for managed tabs');
    assert.equal(disabledMaxInput?.props.disabled, true);
    assert.equal(disabledMaxInput?.props['aria-invalid'], undefined);
    assert.ok(getOffBadge(root), 'Expected Off badge when draft idle minutes is 0');
    const offDraftText = textOf(root.getTree());
    assert.match(offDraftText, /limit is inactive/);
    assert.doesNotMatch(offDraftText, /least recently used/);
    assert.ok(!CJK_RE.test(offDraftText));

    findButtons(root.getTree(), 'Save settings')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].req.tabIdleMinutes, 0);
    assert.equal(Object.hasOwn(calls[0].req, 'maxManagedTabs'), false);
    root.unmount();
    h.dispose();
  }

  // 2. Editing only maxManagedTabs sends only maxManagedTabs (not tabIdleMinutes), and valid boundaries work
  {
    const { h, root } = await mount('en', { tabIdleMinutes: 20, maxManagedTabs: 8 });

    assert.equal(getInputByLabel(root, 'Idle tab cleanup (minutes)')?.props.value, '20');
    assert.equal(getInputByLabel(root, 'Soft limit for managed tabs')?.props.value, '8');
    getInputByLabel(root, 'Soft limit for managed tabs').props.onChange({ target: { value: '50' } });
    root.rerender();
    findButtons(root.getTree(), 'Save settings')[0].props.onClick();
    await h.flushMicrotasks();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].req.maxManagedTabs, 50);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0].req, 'tabIdleMinutes'), false);
    root.unmount();
    h.dispose();
  }

  // 3. Saved tabIdleMinutes=0 renders summary off state and disabled maxManagedTabs in zh/en
  {
    const { h, root } = await mount('zh', { tabIdleMinutes: 0, maxManagedTabs: 12 });

    assert.equal(getSummaryTag(root)?.props['data-tab-cleanup-summary'], 'off');
    assert.match(textOf(getSummaryTag(root)), /标签页清理已关/);
    assert.equal(getInputByLabel(root, '后台空闲回收（分钟）')?.props.value, '0');
    assert.equal(getInputByLabel(root, '托管标签页软上限')?.props.value, '12');
    assert.equal(getInputByLabel(root, '托管标签页软上限')?.props.disabled, true);
    assert.match(textOf(root.getTree()), /数量限制不生效/);

    h.setLang('en');
    root.rerender();
    assert.match(textOf(getSummaryTag(root)), /Tab cleanup off/);
    assert.ok(!CJK_RE.test(textOf(root.getTree())));
    root.unmount();
    h.dispose();
  }

  // 4. Dirty edits and active validation errors survive background refresh polls
  {
    const { h, root } = await mount('en', { tabIdleMinutes: 10, maxManagedTabs: 5 });

    getInputByLabel(root, 'Idle tab cleanup (minutes)').props.onChange({ target: { value: '1440' } });
    getInputByLabel(root, 'Soft limit for managed tabs').props.onChange({ target: { value: '0' } });
    root.rerender();
    findButtons(root.getTree(), 'Save settings')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    assert.equal(getInputByLabel(root, 'Soft limit for managed tabs')?.props['aria-invalid'], 'true');

    // Simulate background state poll changing unrelated and tab settings
    h.setState(makeConfigState({ cdpUrl: 'http://127.0.0.1:9555', tabIdleMinutes: 30, maxManagedTabs: 9 }));
    const pollTimer = h.scheduledTimeouts.find((t) => !t.cleared && t.ms >= 2500);
    assert.ok(pollTimer, 'Expected background poll timer');
    pollTimer.fn();
    await h.flushMicrotasks();
    root.rerender();
    assert.equal(getInputByLabel(root, 'Idle tab cleanup (minutes)')?.props.value, '1440');
    assert.equal(getInputByLabel(root, 'Soft limit for managed tabs')?.props.value, '0');
    assert.equal(getInputByLabel(root, 'Soft limit for managed tabs')?.props['aria-invalid'], 'true');

    // Fix maxManagedTabs to lower boundary 1 and save both edited fields
    getInputByLabel(root, 'Soft limit for managed tabs').props.onChange({ target: { value: '1' } });
    root.rerender();
    findButtons(root.getTree(), 'Save settings')[0].props.onClick();
    await h.flushMicrotasks();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].req.cdpUrl, 'http://127.0.0.1:9555');
    assert.equal(calls[0].req.tabIdleMinutes, 1440);
    assert.equal(calls[0].req.maxManagedTabs, 1);
    root.unmount();
    h.dispose();
  }
});

test('Chrome profile directory migration renders all statuses, full-width wrapping CSS, active vs target separation, and updateSettings feedback in zh/en', async () => {
  const sid = 'sess-profile-migration';
  const activeDir = 'D:\\Profiles\\GeminiVeryLongCurrentActiveDirectoryPath\\UserData';
  const targetDir = 'E:\\MovedProfiles\\GeminiVeryLongTargetMigrationDirectoryPath\\UserData';
  const prevDir = 'C:\\OldProfiles\\GeminiLegacyDirectoryPath\\UserData';
  const localeKeys = [
    'settingsSavedProfilePending',
    'settingsSavedProfileMoving',
    'settingsSavedProfileFailed',
    'settingsSavedProfileMoved',
    'settingsSavedProfileMovedSaved',
    'settingsSavedProfileCleanup',
    'advProfileDirHint',
    'advProfileDirActive',
    'advProfileDirTarget',
    'advProfileDirSource',
    'advProfileDirRemaining',
    'advProfileDirDefaultTag',
    'advProfileSummaryPending',
    'advProfileSummaryMoving',
    'advProfileSummaryFailed',
    'advProfileSummaryCleanup',
    'advProfileMigrationPending',
    'advProfileMigrationMoving',
    'advProfileMigrationMovingLocked',
    'advProfileMigrationFailed',
    'advProfileMigrationMoved',
    'advProfileMigrationCleanupPending',
    'advProfileMigrationSkippedDetail',
    'advProfileMigrationErrorLabel',
    'advProfileMigrationErrorFallbackFailed',
    'advProfileMigrationErrorFallbackCleanup',
    'advProfileActionRetry',
    'advProfileActionCancel',
  ];

  const baseRuntime = {
    cdpUrl: 'http://127.0.0.1:9444',
    mcpMentionName: 'MyMCP',
    port: 19876,
    chromeBin: 'C:/Chrome/chrome.exe',
    chromeProfileDir: activeDir,
    replyTimeoutMinutes: 15,
    postToolTimeoutMinutes: 10,
  };

  const mountConfig = async (h) => {
    const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
    const root = h.createRoot(ConfigComp);
    root.render({});
    await h.flushMicrotasks();
    root.rerender();
    return root;
  };

  const getProfileInput = (root, lang) => collectNodes(root.getTree()).find(
    (n) => n.tag === 'input' && n.props?.['aria-label'] === (lang === 'zh' ? '浏览器配置目录' : 'Chrome profile directory')
  );

  // 0. CSS contract: full-width grid span and long path wrapping
  const clientSrc = fs.readFileSync(CLIENT_JS_PATH, 'utf8');
  const css = clientSrc.match(/const WIDGET_CSS = `([\s\S]*?)`;/)[1];
  assert.match(css, /\.lmcp-field-wide\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(css, /\.lmcp-field-wide \.lmcp-text-input\s*\{[^}]*max-width:\s*none/);
  assert.match(css, /\.lmcp-profile-path\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.lmcp-adv-status-tag\s*\{/);
  assert.match(css, /\.lmcp-profile-migration-actions\s*\{/);

  // 1. Locale parity & null migration shows active dir clearly without migration banner
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: null,
        runtimeSettings: baseRuntime,
        canEditPort: true,
      }),
    });
    for (const key of localeKeys) {
      const zhVal = h.registeredDicts.zh[key];
      const enVal = h.registeredDicts.en[key];
      assert.ok(typeof zhVal === 'string' && zhVal.length > 0, `Missing zh.${key}`);
      assert.ok(typeof enVal === 'string' && enVal.length > 0, `Missing en.${key}`);
      assert.ok(!/[:：;；]/.test(zhVal), `zh.${key} must not contain colon/semicolon: ${zhVal}`);
      assert.ok(!/[:：;；]/.test(enVal), `en.${key} must not contain colon/semicolon: ${enVal}`);
      assert.ok(!CJK_RE.test(enVal), `en.${key} leaked CJK: ${enVal}`);
    }
    const root = await mountConfig(h);
    const txt = textOf(root.getTree());
    assert.ok(txt.includes('当前生效'));
    assert.ok(txt.includes('须为本机绝对路径'));
    assert.ok(txt.includes('空或不存在'));
    assert.ok(txt.includes('留空恢复默认'));
    assert.ok(txt.includes(activeDir));
    assert.equal(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-status']), undefined);
    assert.equal(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary']), undefined);
    assert.equal(getProfileInput(root, 'zh')?.props.disabled, false);
    root.unmount();
    h.dispose();
  }

  // 2. pending: summary badge, polls at 2500ms, one-click Cancel sends path + profileMigrationTarget only and preserves unsaved timeout draft
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: { status: 'pending', from: activeDir, to: targetDir, requested: targetDir },
        runtimeSettings: baseRuntime,
        canEditPort: true,
      }),
      updateSettingsHandler: async (req) => ({
        ...makeBaseState(sid, {}, {
          profileDir: activeDir,
          profileMigration: null,
          runtimeSettings: { ...baseRuntime, chromeProfileDir: req.chromeProfileDir },
          canEditPort: true,
        }),
        cdpAction: { kind: 'updateSettings', saved: true, profileMigration: null },
      }),
    });
    const root = await mountConfig(h);
    const input = getProfileInput(root, 'zh');
    assert.equal(input?.props.value, targetDir);
    assert.equal(input?.props.disabled, false);
    assert.equal(
      textOf(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary'])),
      '待迁移'
    );
    const txt = textOf(root.getTree());
    assert.ok(txt.includes('当前生效') && txt.includes(activeDir));
    assert.ok(txt.includes('目标') && txt.includes(targetDir));
    assert.match(txt, /退出专用浏览器后自动迁移/);
    assert.ok(h.scheduledTimeouts.some((t) => !t.cleared && t.ms === 2500), 'pending migration should poll every 2500ms');

    // Toggle to EN before save to verify live relocalization of the pending migration panel
    h.setLang('en');
    root.rerender();
    assert.ok(!CJK_RE.test(textOf(root.getTree())));
    h.setLang('zh');
    root.rerender();

    // Edit another field (unsaved draft), then click one-click Cancel
    const replyInput = collectNodes(root.getTree()).find(
      (n) => n.tag === 'input' && n.props?.['aria-label'] === '回复超时（分钟）'
    );
    replyInput.props.onChange({ target: { value: '42' } });
    root.rerender();
    findButtons(root.getTree(), '取消迁移')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.deepEqual(h.plain(calls[0].req), {
      chromeProfileDir: activeDir,
      profileMigrationTarget: targetDir,
    });
    assert.equal(
      collectNodes(root.getTree()).find((n) => n.tag === 'input' && n.props?.['aria-label'] === '回复超时（分钟）')?.props.value,
      '42',
      'One-click cancel must preserve unsaved drafts for other fields'
    );
    assert.match(textOf(root.getTree()), /配置已保存并生效/);
    assert.equal(getProfileInput(root, 'zh')?.props.value, activeDir);
    root.unmount();
    h.dispose();
  }

  // 3. pending with default original profile (rtSettings.chromeProfileDir === '') and requested === target
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: { status: 'pending', from: activeDir, to: 'C:\\DefaultGeminiProfile', requested: '' },
        runtimeSettings: { ...baseRuntime, chromeProfileDir: '' },
      }),
    });
    const root = await mountConfig(h);
    const input = getProfileInput(root, 'en');
    assert.equal(input?.props.value, '');
    assert.equal(input?.props.placeholder, 'Default profile');
    const txt = textOf(root.getTree());
    assert.ok(txt.includes('Active') && txt.includes(activeDir));
    assert.ok(txt.includes('Target') && txt.includes('C:\\DefaultGeminiProfile (Default profile)'));
    assert.match(txt, /Migrates after the dedicated browser closes/);
    assert.equal(
      textOf(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary'])),
      'Pending'
    );
    assert.ok(!CJK_RE.test(txt));
    findButtons(root.getTree(), 'Cancel')[0].props.onClick();
    await h.flushMicrotasks();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.deepEqual(h.plain(calls[0].req), {
      chromeProfileDir: '',
      profileMigrationTarget: 'C:\\DefaultGeminiProfile',
    });
    root.unmount();
    h.dispose();
  }

  // 4. moving: input shows requested & is disabled, polls at 2500ms, saving other settings keeps requested pinned
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: { status: 'moving', from: activeDir, to: targetDir, requested: targetDir },
        runtimeSettings: baseRuntime,
      }),
      updateSettingsHandler: async (req) => ({
        ...makeBaseState(sid, {}, {
          profileDir: activeDir,
          profileMigration: { status: 'moving', from: activeDir, to: targetDir, requested: targetDir },
          runtimeSettings: { ...baseRuntime, replyTimeoutMinutes: req.replyTimeoutMinutes },
        }),
        cdpAction: {
          kind: 'updateSettings',
          saved: true,
          profileMigration: { status: 'moving', from: activeDir, to: targetDir, requested: targetDir },
        },
      }),
    });
    const root = await mountConfig(h);
    const input = getProfileInput(root, 'en');
    assert.equal(input?.props.value, targetDir);
    assert.equal(input?.props.disabled, true);
    assert.equal(
      textOf(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary'])),
      'Moving'
    );
    assert.ok(h.scheduledTimeouts.some((t) => !t.cleared && t.ms === 2500), 'moving migration should poll every 2500ms');
    const txt = textOf(root.getTree());
    assert.match(txt, /Migrating\. Switches when done/);
    assert.match(txt, /Path locked during migration/);
    assert.ok(!CJK_RE.test(txt));

    // Even if dirty before moving started, Save pins chromeProfileDir to requested
    const replyInput = collectNodes(root.getTree()).find(
      (n) => n.tag === 'input' && n.props?.['aria-label'] === 'Reply timeout (minutes)'
    );
    input.props.onChange({ target: { value: 'Z:\\ConcurrentAttempt' } });
    replyInput.props.onChange({ target: { value: '30' } });
    root.rerender();
    assert.equal(getProfileInput(root, 'en')?.props.value, targetDir);
    findButtons(root.getTree(), 'Save settings')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].req.chromeProfileDir, targetDir);
    assert.equal(calls[0].req.replyTimeoutMinutes, 30);
    assert.match(textOf(root.getTree()), /Profile migration in progress/);
    root.unmount();
    h.dispose();
  }

  // 5. failed: summary badge, EN actionable fallback for CJK error, one-click Retry & Cancel preserve other drafts
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: {
          status: 'failed',
          from: activeDir,
          to: targetDir,
          requested: targetDir,
          error: '磁盘空间不足，迁移失败',
        },
        runtimeSettings: baseRuntime,
      }),
    });
    const root = await mountConfig(h);
    const input = getProfileInput(root, 'en');
    assert.equal(input?.props.value, targetDir);
    assert.equal(input?.props.disabled, false);
    assert.equal(
      textOf(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary'])),
      'Failed'
    );
    const enText = textOf(root.getTree());
    assert.match(enText, /Migration failed\. Active directory unchanged/);
    assert.match(enText, /Check path permissions or disk space, then retry or cancel\./);
    assert.ok(!CJK_RE.test(enText), `EN failed migration leaked CJK error: ${enText}`);

    // Unsaved draft on reply timeout stays intact across Retry and Cancel
    const replyInput = collectNodes(root.getTree()).find(
      (n) => n.tag === 'input' && n.props?.['aria-label'] === 'Reply timeout (minutes)'
    );
    replyInput.props.onChange({ target: { value: '55' } });
    root.rerender();
    findButtons(root.getTree(), 'Retry')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    findButtons(root.getTree(), 'Cancel')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 2);
    assert.deepEqual(h.plain(calls[0].req), {
      chromeProfileDir: targetDir,
      profileMigrationTarget: targetDir,
    });
    assert.deepEqual(h.plain(calls[1].req), {
      chromeProfileDir: activeDir,
      profileMigrationTarget: targetDir,
    });
    assert.equal(
      collectNodes(root.getTree()).find((n) => n.tag === 'input' && n.props?.['aria-label'] === 'Reply timeout (minutes)')?.props.value,
      '55'
    );

    h.setLang('zh');
    root.rerender();
    const zhText = textOf(root.getTree());
    assert.match(zhText, /迁移失败，仍使用原目录/);
    assert.match(zhText, /原因 磁盘空间不足，迁移失败/);
    root.unmount();
    h.dispose();
  }

  // 6a. moved: no summary badge, binary MiB unit, no 2500ms poll
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, {
        profileDir: targetDir,
        profileMigration: {
          status: 'moved',
          from: prevDir,
          to: targetDir,
          requested: targetDir,
          skippedBytes: 25 * 1024 * 1024,
        },
        runtimeSettings: { ...baseRuntime, chromeProfileDir: targetDir },
      }),
    });
    const root = await mountConfig(h);
    assert.equal(getProfileInput(root, 'zh')?.props.value, targetDir);
    assert.equal(getProfileInput(root, 'zh')?.props.disabled, false);
    assert.equal(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary']), undefined);
    const zhText = textOf(root.getTree());
    assert.ok(zhText.includes('已迁移并生效'));
    assert.ok(zhText.includes(prevDir));
    assert.ok(zhText.includes('已跳过 25 MiB 可重建缓存'));
    assert.equal(h.scheduledTimeouts.some((t) => !t.cleared && t.ms === 2500), false, 'moved should not force 2500ms poll');

    h.setLang('en');
    root.rerender();
    const enText = textOf(root.getTree());
    assert.ok(enText.includes('Migrated and active'));
    assert.ok(enText.includes('Skipped 25 MiB rebuildable cache'));
    assert.ok(!CJK_RE.test(enText));
    root.unmount();
    h.dispose();
  }

  // 6b. cleanup_pending: summary badge, real remaining path + error, EN fallback, NO saved-space claim
  {
    const remainingDir = 'C:\\OldProfiles\\GeminiLegacyDirectoryPath\\UserData\\LockedSubdir';
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, {
        profileDir: targetDir,
        profileMigration: {
          status: 'cleanup_pending',
          from: prevDir,
          to: targetDir,
          requested: targetDir,
          remaining: remainingDir,
          error: '文件被其他进程占用',
          skippedBytes: 1536,
        },
        runtimeSettings: { ...baseRuntime, chromeProfileDir: targetDir },
      }),
    });
    const root = await mountConfig(h);
    assert.equal(
      textOf(collectNodes(root.getTree()).find((n) => n.props?.['data-profile-migration-summary'])),
      '待清理'
    );
    const zhText = textOf(root.getTree());
    assert.ok(zhText.includes('已迁移生效，旧目录待清理'));
    assert.ok(zhText.includes('待清理') && zhText.includes(remainingDir));
    assert.ok(zhText.includes('原因 文件被其他进程占用'));
    assert.doesNotMatch(zhText, /节省|已跳过/);
    assert.equal(h.scheduledTimeouts.some((t) => !t.cleared && t.ms === 2500), false, 'cleanup_pending should not force 2500ms poll');

    h.setLang('en');
    root.rerender();
    const enText = textOf(root.getTree());
    assert.ok(enText.includes('Migrated and active. Old directory pending cleanup'));
    assert.ok(enText.includes('Remaining') && enText.includes(remainingDir));
    assert.ok(enText.includes('Old directory could not be removed. Close apps using it and delete manually.'));
    assert.doesNotMatch(enText, /saved|Skipped/i);
    assert.ok(!CJK_RE.test(enText));
    root.unmount();
    h.dispose();
  }

  // 6c. Separate path draft prevents reverse migration when other fields are unsaved during background migration
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: { status: 'pending', from: activeDir, to: targetDir, requested: targetDir },
        runtimeSettings: baseRuntime,
        canEditPort: true,
      }),
    });
    const root = await mountConfig(h);
    // User edits timeout (otherDirty=true) and also touches profile dir back to activeDir (profileDirDirty=true)
    const replyInput = collectNodes(root.getTree()).find(
      (n) => n.tag === 'input' && n.props?.['aria-label'] === '回复超时（分钟）'
    );
    replyInput.props.onChange({ target: { value: '42' } });
    getProfileInput(root, 'zh').props.onChange({ target: { value: activeDir } });
    root.rerender();

    // Background poll reports migration completed to targetDir
    h.setState(makeBaseState(sid, {}, {
      profileDir: targetDir,
      profileMigration: { status: 'moved', from: activeDir, to: targetDir, requested: targetDir, skippedBytes: 4 * 1024 * 1024 },
      runtimeSettings: { ...baseRuntime, chromeProfileDir: targetDir },
      canEditPort: true,
    }));
    const pollTimer = h.scheduledTimeouts.find((t) => !t.cleared && t.ms === 2500);
    assert.ok(pollTimer, 'Expected 2500ms poll timer during pending migration');
    pollTimer.fn();
    await h.flushMicrotasks();
    root.rerender();

    // Input must reflect new targetDir (not stale activeDir) while preserving unsaved timeout 42
    assert.equal(getProfileInput(root, 'zh')?.props.value, targetDir);
    assert.equal(
      collectNodes(root.getTree()).find((n) => n.tag === 'input' && n.props?.['aria-label'] === '回复超时（分钟）')?.props.value,
      '42'
    );
    findButtons(root.getTree(), '保存高级设置')[0].props.onClick();
    await h.flushMicrotasks();
    const calls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].req.chromeProfileDir, targetDir, 'Must not send stale pre-migration path');
    assert.equal(calls[0].req.replyTimeoutMinutes, 42);
    root.unmount();
    h.dispose();
  }

  // 7. updateSettings cdpAction.profileMigration feedback for pending, failed, moved, cleanup_pending, and restartPending
  const feedbackCases = [
    [{ status: 'pending', from: activeDir, to: targetDir, requested: targetDir }, false, /已排队迁移，退出专用浏览器后开始/, /Migration queued until browser closes/],
    [{ status: 'failed', from: activeDir, to: targetDir, requested: targetDir, error: 'boom' }, false, /迁移失败，已保留原目录/, /migration failed\. Original directory kept/i],
    [{ status: 'moved', from: prevDir, to: targetDir, requested: targetDir, skippedBytes: 2 * 1024 * 1024 }, false, /配置目录已迁移（跳过 2 MiB 缓存）/, /Profile migrated \(skipped 2 MiB cache\)/],
    [{ status: 'cleanup_pending', from: prevDir, to: targetDir, requested: targetDir, skippedBytes: 1536 }, true, /已迁移，旧目录待清理 · 配置已保存，插件正在应用新端口/, /Migrated\. Old directory pending cleanup · Settings saved — applying new port/],
  ];
  for (const [mig, restartPending, zhRe, enRe] of feedbackCases) {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: null,
        runtimeSettings: baseRuntime,
        canEditPort: true,
      }),
      updateSettingsHandler: async () => ({
        ...makeBaseState(sid, {}, {
          profileDir: activeDir,
          profileMigration: mig,
          runtimeSettings: baseRuntime,
          canEditPort: true,
        }),
        cdpAction: { kind: 'updateSettings', saved: true, restartPending, profileMigration: mig },
      }),
    });
    const root = await mountConfig(h);
    findButtons(root.getTree(), '保存高级设置')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    assert.match(textOf(root.getTree()), zhRe);
    root.unmount();
    h.dispose();

    const hEn = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {}, {
        profileDir: activeDir,
        profileMigration: null,
        runtimeSettings: baseRuntime,
        canEditPort: true,
      }),
      updateSettingsHandler: async () => ({
        ...makeBaseState(sid, {}, {
          profileDir: activeDir,
          profileMigration: mig,
          runtimeSettings: baseRuntime,
          canEditPort: true,
        }),
        cdpAction: { kind: 'updateSettings', saved: true, restartPending, profileMigration: mig },
      }),
    });
    const rootEn = await mountConfig(hEn);
    findButtons(rootEn.getTree(), 'Save settings')[0].props.onClick();
    await hEn.flushMicrotasks();
    rootEn.rerender();
    const enOut = textOf(rootEn.getTree());
    assert.match(enOut, enRe);
    assert.ok(!CJK_RE.test(enOut));
    rootEn.unmount();
    hEn.dispose();
  }
});

test('Persistent dismissible failure notices stay visible on collapsed web_ahead/queued/wait branches and never leak across sessions', async () => {
  const sidA = 'sess-fail-a';
  const sidB = 'sess-fail-b';

  // 1) Collapsed web_ahead: failing Pull keeps web_ahead state, persists without auto-dismiss, and closes on × click
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sidA, {
        syncStatus: 'web_ahead',
        divergence: { webAheadCount: 2, dshAheadCount: 0 },
      }),
      syncHandler: async () => {
        throw new Error('拉取失败：连接中断');
      },
    });
    const { dockRoot } = await mountDock(h, sidA, { expanded: false });
    findButtons(dockRoot.getTree(), '拉取')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();

    let text = textOf(dockRoot.getTree());
    assert.match(text, /2 轮新的网页回复|2 轮新/);
    assert.ok(findButtons(dockRoot.getTree(), '拉取')[0], 'web_ahead Pull button must remain visible after failure');
    assert.match(text, /拉取失败：连接中断/);
    const dismissBtn = collectNodes(dockRoot.getTree()).find((n) => n.tag === 'button' && n.props?.['aria-label'] === '关闭提示');
    assert.ok(dismissBtn, 'Error notice must render dismiss button');
    const noticeAutoTimers = h.scheduledTimeouts.filter((t) => !t.cleared && t.ms === 3500);
    assert.equal(noticeAutoTimers.length, 0, 'Error notices must not schedule 3500ms auto-dismiss');

    dismissBtn.props.onClick();
    dockRoot.rerender();
    text = textOf(dockRoot.getTree());
    assert.doesNotMatch(text, /拉取失败：连接中断/);
    assert.ok(findButtons(dockRoot.getTree(), '拉取')[0], 'Dismissing notice must keep web_ahead strip intact');
    dockRoot.unmount();
    h.dispose();
  }

  // 2) Collapsed queuedInput waitingForCheck: failing Recheck and send keeps queue ready strip
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sidA, { syncStatus: 'in_sync', queuedInput: true }),
      syncHandler: async () => {
        throw new Error('Queue recheck failed');
      },
    });
    const { dockRoot } = await mountDock(h, sidA, { expanded: false });
    findButtons(dockRoot.getTree(), 'Recheck and send')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();

    const text = textOf(dockRoot.getTree());
    assert.match(text, /Input is waiting/);
    assert.match(text, /Queue recheck failed/);
    assert.ok(findButtons(dockRoot.getTree(), 'Recheck and send')[0]);
    assert.ok(collectNodes(dockRoot.getTree()).find((n) => n.tag === 'button' && n.props?.['aria-label'] === 'Dismiss notice'));
    assert.equal(h.scheduledTimeouts.filter((t) => !t.cleared && t.ms === 3500).length, 0);
    dockRoot.unmount();
    h.dispose();
  }

  // 3) Opening from the clock exposes Stop. A failure leaves the action available and the error dismissible.
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sidA, {
        syncStatus: 'generating',
        responseWait: { id: 'w-fail', startedAt: Date.now() - 4000, stage: 'generating' },
      }),
      syncHandler: async () => {
        throw new Error('Stop wait failed');
      },
    });
    const { dockRoot, headerRoot } = await mountDock(h, sidA, { expanded: false });
    assert.equal(dockRoot.getTree(), null);
    getHeaderButton(headerRoot).props.onClick();
    headerRoot.rerender();
    dockRoot.rerender();
    findButtons(dockRoot.getTree(), 'Stop waiting locally')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();

    assert.match(textOf(dockRoot.getTree()), /Generating/);
    assert.match(textOf(dockRoot.getTree()), /Stop wait failed/);
    assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'true');
    collectNodes(dockRoot.getTree()).find((n) => n.props?.['aria-label'] === 'Dismiss notice').props.onClick();
    dockRoot.rerender();
    assert.doesNotMatch(textOf(dockRoot.getTree()), /Stop wait failed/);
    assert.equal(findButtons(dockRoot.getTree(), 'Stop waiting locally')[0].props.disabled, false);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // 4) Cross-session isolation: immediate clear on switch + late rejection from session A ignored on session B
  {
    let rejectDelayed = null;
    let callCount = 0;
    const h = createHarness({
      lang: 'en',
      initialState: {
        ...makeBaseState(sidA, { syncStatus: 'web_ahead' }),
        cdp: {
          ...makeBaseState(sidA, { syncStatus: 'web_ahead' }).cdp,
          bindings: {
            [sidA]: {
              ...makeBaseState(sidA, { syncStatus: 'web_ahead' }).cdp.bindings[sidA],
              syncStatus: 'web_ahead',
            },
            [sidB]: {
              ...makeBaseState(sidB, { syncStatus: 'web_ahead' }).cdp.bindings[sidB],
              syncStatus: 'web_ahead',
            },
          },
        },
      },
      syncHandler: async () => {
        callCount += 1;
        if (callCount === 1) throw new Error('Error only for session A');
        return new Promise((_resolve, reject) => {
          rejectDelayed = reject;
        });
      },
    });
    const { Comp: DockComp } = h.registeredSlots.get('conversation.input.dock');
    const root = h.createRoot(DockComp);
    root.render(makeSlotProps(sidA));
    await h.flushMicrotasks();
    root.rerender();

    // Trigger immediate failure on A
    findButtons(root.getTree(), 'Pull')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    assert.match(textOf(root.getTree()), /Error only for session A/);

    // Switch to B -> A's error must disappear immediately
    root.render(makeSlotProps(sidB));
    await h.flushMicrotasks();
    root.rerender();
    assert.doesNotMatch(textOf(root.getTree()), /Error only for session A/);

    // Switch back to A, start delayed failing RPC, switch to B before it rejects
    root.render(makeSlotProps(sidA));
    await h.flushMicrotasks();
    root.rerender();
    findButtons(root.getTree(), 'Pull')[0].props.onClick();
    await h.flushMicrotasks();
    root.render(makeSlotProps(sidB));
    await h.flushMicrotasks();
    rejectDelayed(new Error('Late error from session A'));
    await h.flushMicrotasks();
    root.rerender();
    assert.doesNotMatch(textOf(root.getTree()), /Late error from session A/);

    root.unmount();
    h.dispose();
  }
});

test('Connector first-time onboarding reflects connectorStatus (unknown/failed/ok) and custom mention name in zh/en', async () => {
  const sid = 'sess-conn';
  const makeBlankProps = (sessionId) => ({
    sessionId,
    useProjection: (key) => (key === 'modelSelection' ? { current: { provider: 'gemini-web-cdp', model: 'web:Pro' } } : null),
    useSession: (sel) => sel({ blank: true }),
  });

  // Config page must clearly state LocalMCP is required for every main session turn
  for (const [status, lang, expectedBadge, expectedGuide] of [
    ['unknown', 'zh', /@MyBridge 待核实/, /每次主会话发送都必须关联 @MyBridge/],
    ['failed', 'zh', /@MyBridge 上次关联失败/, /上次主会话未能关联 @MyBridge/],
    ['ok', 'zh', /@MyBridge 已关联/, null],
    ['unknown', 'en', /@MyBridge unverified/, /Every main session turn must link @MyBridge/],
    ['failed', 'en', /@MyBridge link failed/, /Last main turn failed to link @MyBridge/],
    ['ok', 'en', /@MyBridge linked/, null],
  ]) {
    const state = makeBaseState(sid, { syncStatus: 'in_sync' }, {
      connectorStatus: status,
      runtimeSettings: { mcpMentionName: 'MyBridge' },
    });
    const h = createHarness({ lang, initialState: state });
    const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
    const configRoot = h.createRoot(ConfigComp);
    configRoot.render({});
    await h.flushMicrotasks();
    configRoot.rerender();
    const configText = textOf(configRoot.getTree());
    assert.match(configText, expectedBadge);
    if (lang === 'zh') {
      assert.match(configText, /每次主会话发送都必须在 Gemini 网页端关联 LocalMCP/);
      assert.doesNotMatch(configText, /只有让 Gemini 网页端调用本机 DSH 工具时才需要/);
    } else {
      assert.match(configText, /Every main session turn must link the LocalMCP connector/);
      assert.ok(!CJK_RE.test(configText), `EN config leaked CJK: ${configText}`);
    }
    configRoot.unmount();

    // Blank connected session with NO bindings: ok stays clean; unknown/failed shows connector guide with setup button
    const blankNoBindState = makeBaseState(sid, { syncStatus: 'in_sync' }, {
      connectorStatus: status,
      bindings: {},
      runtimeSettings: { mcpMentionName: 'MyBridge' },
    });
    const bh = createHarness({ lang, initialState: blankNoBindState });
    const { Comp: DockComp } = bh.registeredSlots.get('conversation.input.dock');
    const blankRoot = bh.createRoot(DockComp);
    blankRoot.render(makeBlankProps(sid));
    await bh.flushMicrotasks();
    blankRoot.rerender();
    if (status === 'ok') {
      assert.equal(blankRoot.getTree(), null, `Blank connected dock should stay clean when connectorStatus=ok (${lang})`);
    } else {
      const blankText = textOf(blankRoot.getTree());
      assert.match(blankText, expectedGuide);
      const setupBtn = findButtons(blankRoot.getTree(), lang === 'zh' ? '配置连接器' : 'Set up connector')[0];
      assert.ok(setupBtn, `Setup connector button expected for ${status}/${lang}`);
      setupBtn.props.onClick();
      assert.ok(bh.rpcCalls.some((c) => c.method === 'openBundle'));
      if (lang === 'en') assert.ok(!CJK_RE.test(blankText), `EN blank guide leaked CJK: ${blankText}`);
    }
    blankRoot.unmount();
    bh.dispose();

    // Blank connected session WITH existing binding: unknown stays clean; only explicit failed shows alert
    const blankWithBindRoot = h.createRoot(h.registeredSlots.get('conversation.input.dock').Comp);
    blankWithBindRoot.render(makeBlankProps('new-blank-sid'));
    await h.flushMicrotasks();
    blankWithBindRoot.rerender();
    if (status === 'failed') {
      const blankText = textOf(blankWithBindRoot.getTree());
      assert.match(blankText, expectedGuide);
      if (lang === 'en') assert.ok(!CJK_RE.test(blankText), `EN blank failed guide leaked CJK: ${blankText}`);
    } else {
      assert.equal(blankWithBindRoot.getTree(), null, `Blank connected dock with existing binding must stay quiet for ${status} (${lang})`);
    }
    blankWithBindRoot.unmount();

    // Expanded bound chat tab shows ConnectorGuidanceStrip ONLY on explicit failed
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    const guideNode = collectNodes(dockRoot.getTree()).find((n) => n.props?.['data-connector-guide'] === status);
    if (status === 'failed') assert.ok(guideNode, `Expanded bound dock should show connector guide for failed (${lang})`);
    else assert.equal(guideNode, undefined, `Expanded bound dock must stay quiet for ${status} (${lang})`);
    dockRoot.unmount();

    // Binding-level connectorStatus overrides global cdpInfo.connectorStatus
    const overrideStatus = status === 'failed' ? 'ok' : 'failed';
    const oh = createHarness({
      lang,
      initialState: makeBaseState(sid, { syncStatus: 'in_sync', connectorStatus: overrideStatus }, {
        connectorStatus: status,
        runtimeSettings: { mcpMentionName: 'MyBridge' },
      }),
    });
    const { dockRoot: overrideDock } = await mountDock(oh, sid, { expanded: true });
    const overrideGuide = collectNodes(overrideDock.getTree()).find((n) => n.props?.['data-connector-guide'] === overrideStatus);
    if (overrideStatus === 'failed') assert.ok(overrideGuide, `Binding connectorStatus=failed must override global ${status}`);
    else assert.equal(overrideGuide, undefined, `Binding connectorStatus=ok must override global failed`);
    overrideDock.unmount();
    oh.dispose();

    h.dispose();
  }
});

test('Auxiliary routing shows unavailable configured model and auxEffectiveTarget fallback in zh/en', async () => {
  const sid = 'sess-aux';
  const availableAuxModels = [
    { provider: 'openai', model: 'gpt-4o-mini', label: 'OpenAI / gpt-4o-mini' },
    { provider: 'anthropic', model: 'claude-haiku', label: 'Anthropic / claude-haiku' },
  ];

  // 1) Configured model missing + fallback present
  for (const lang of ['zh', 'en']) {
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, {}, {
        auxRouting: { mode: 'model', provider: 'old', model: 'deleted-model' },
        availableAuxModels,
        auxEffectiveTarget: { provider: 'openai', model: 'gpt-4o-mini' },
        autoAuxTarget: 'legacy / ignored',
      }),
    });
    const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
    const root = h.createRoot(ConfigComp);
    root.render({});
    await h.flushMicrotasks();
    root.rerender();

    const modelSelect = collectNodes(root.getTree()).find(
      (n) => n.tag === 'select' && n.props?.['aria-label'] === (lang === 'zh' ? '指定后台任务模型' : 'Auxiliary task model')
    );
    assert.equal(modelSelect?.props.value, 'old::deleted-model', 'Select must preserve unavailable configured value');
    const missingOption = collectNodes(modelSelect).find((n) => n.tag === 'option' && n.props?.value === 'old::deleted-model');
    assert.ok(missingOption && missingOption.props.disabled, 'Unavailable option must be rendered as disabled');
    const text = textOf(root.getTree());
    assert.match(text, lang === 'zh' ? /old \/ deleted-model.*已不可用.*openai \/ gpt-4o-mini/ : /old \/ deleted-model.*unavailable.*openai \/ gpt-4o-mini/);
    // Auto option prefers auxEffectiveTarget over legacy autoAuxTarget
    assert.match(text, /openai \/ gpt-4o-mini/);
    assert.doesNotMatch(text, /legacy \/ ignored/);
    if (lang === 'en') assert.ok(!CJK_RE.test(text), `EN aux fallback leaked CJK: ${text}`);
    root.unmount();
    h.dispose();
  }

  // 2) Configured model missing + NO fallback available
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {}, {
        auxRouting: { mode: 'model', provider: 'old', model: 'deleted-model' },
        availableAuxModels: [],
        auxEffectiveTarget: null,
      }),
    });
    const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
    const root = h.createRoot(ConfigComp);
    root.render({});
    await h.flushMicrotasks();
    root.rerender();
    const text = textOf(root.getTree());
    assert.match(text, /no fallback model is currently available/i);
    assert.ok(!CJK_RE.test(text));
    root.unmount();
    h.dispose();
  }

  // 3) Valid configured model matching effective target -> no fallback warning
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {}, {
        auxRouting: { mode: 'model', provider: 'openai', model: 'gpt-4o-mini' },
        availableAuxModels,
        auxEffectiveTarget: { provider: 'openai', model: 'gpt-4o-mini' },
      }),
    });
    const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
    const root = h.createRoot(ConfigComp);
    root.render({});
    await h.flushMicrotasks();
    root.rerender();
    assert.equal(collectNodes(root.getTree()).find((n) => n.props?.['data-aux-fallback']), undefined);
    root.unmount();
    h.dispose();
  }
});

test('ModelSelectionSummary distinguishes DSH selection vs unique last-read web model and avoids misleading ambiguous state', async () => {
  const sid = 'sess-model-summary';
  const makePropsWithModel = (sessionId, sel) => ({
    sessionId,
    useProjection: (key) => (key === 'modelSelection' ? sel : null),
    useSession: (s) => s({ blank: false }),
  });

  // One verified match needs just one model name and reasoning level.
  for (const lang of ['zh', 'en']) {
    const webModel = { label: 'Gemini Pro', selected: true, reasoningEffort: 'high' };
    const h = createHarness({ lang, initialState: makeBaseState(sid, { syncStatus: 'in_sync', webModel }) });
    const { dockRoot, headerRoot } = await mountDock(h, sid);
    dockRoot.render(makePropsWithModel(sid, {
      current: { provider: 'gemini-web-cdp', model: 'web:Gemini Pro', reasoningEffort: 'high' },
    }));
    const summary = collectNodes(dockRoot.getTree()).find(n => n.props['data-model-summary']);
    assert.match(textOf(summary), lang === 'zh' ? /模型（上次核对）Gemini Pro · 高推理强度/ : /Model at last checkGemini Pro · High reasoning/);
    assert.equal(textOf(summary).split('Gemini Pro').length, 2);
    dockRoot.unmount(); headerRoot.unmount(); h.dispose();
  }

  // 1) Mismatch clearly shown side by side
  {
    const state = makeBaseState(sid, { syncStatus: 'in_sync' }, {
      models: [
        { label: 'Gemini Flash', selected: true, reasoningEffort: 'low' },
        { label: 'Gemini Pro', selected: false },
      ],
      modelChecks: { [sid]: { model: 'web:Gemini Pro', reasoningEffort: 'high', status: 'unverified' } },
    });
    const h = createHarness({ lang: 'zh', initialState: state });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    dockRoot.render(makePropsWithModel(sid, {
      current: { provider: 'gemini-web-cdp', model: 'web:Gemini Pro', reasoningEffort: 'high' },
    }));
    await h.flushMicrotasks();
    dockRoot.rerender();

    const dshVal = collectNodes(dockRoot.getTree()).find((n) => n.props?.['data-dsh-selection']);
    const webVal = collectNodes(dockRoot.getTree()).find((n) => n.props?.['data-web-actual']);
    assert.equal(dshVal?.props['data-dsh-selection'], 'Gemini Pro · 高推理强度');
    assert.equal(webVal?.props['data-web-actual'], 'Gemini Flash · 低推理强度');
    assert.match(textOf(dockRoot.getTree()), /网页当前（上次读取）/);
    assert.match(textOf(dockRoot.getTree()), /待复核/);
    dockRoot.unmount();
    h.dispose();
  }

  // A session's tab evidence (including lack of evidence) always wins over
  // the last global refresh, which may have run in a different account.
  for (const webModel of [null, { label: 'Own tab', selected: true }]) {
    const state = makeBaseState(sid, { syncStatus: 'in_sync', webModel }, {
      models: [{ label: 'Other tab', selected: true }],
    });
    const h = createHarness({ lang: 'en', initialState: state });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    dockRoot.render(makePropsWithModel(sid, { current: { provider: 'gemini-web-cdp', model: 'web:Gemini Pro' } }));
    await h.flushMicrotasks();
    dockRoot.rerender();
    const actual = collectNodes(dockRoot.getTree()).find(n => n.props?.['data-web-actual']);
    assert.equal(actual?.props['data-web-actual'], webModel?.label || 'unverified');
    dockRoot.unmount();
    h.dispose();
  }

  // 2) Ambiguous (2 selected) -> Unverified in summary AND ModelsFooterCard omits misleading current label
  {
    const state = makeBaseState(sid, { syncStatus: 'in_sync' }, {
      models: [
        { label: 'Gemini Flash', selected: true },
        { label: 'Gemini Pro', selected: true },
      ],
    });
    const h = createHarness({ lang: 'en', initialState: state });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    dockRoot.render(makePropsWithModel(sid, {
      current: { provider: 'gemini-web-cdp', model: 'web:Gemini Pro' },
    }));
    await h.flushMicrotasks();
    dockRoot.rerender();

    const webVal = collectNodes(dockRoot.getTree()).find((n) => n.props?.['data-web-actual']);
    assert.equal(webVal?.props['data-web-actual'], 'unverified');
    assert.match(textOf(webVal), /Unverified/);

    const { Comp: FooterComp } = h.registeredSlots.get('settings.models.footer');
    const footerRoot = h.createRoot(FooterComp);
    footerRoot.render({});
    await h.flushMicrotasks();
    footerRoot.rerender();
    assert.doesNotMatch(textOf(footerRoot.getTree()), /web current:/i);
    footerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }
});

test('refreshCdpModels passes {sessionId} from session panel and {} from global cards', async () => {
  const sid = 'sess-refresh-scope';
  const h = createHarness({ lang: 'en', initialState: makeBaseState(sid, { syncStatus: 'in_sync' }) });

  const { dockRoot } = await mountDock(h, sid, { expanded: true });
  findButtons(dockRoot.getTree(), 'Refresh models')[0].props.onClick();
  await h.flushMicrotasks();
  dockRoot.unmount();

  const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
  const configRoot = h.createRoot(ConfigComp);
  configRoot.render({});
  await h.flushMicrotasks();
  configRoot.rerender();
  findButtons(configRoot.getTree(), 'Refresh models')[0].props.onClick();
  await h.flushMicrotasks();
  configRoot.unmount();

  const { Comp: FooterComp } = h.registeredSlots.get('settings.models.footer');
  const footerRoot = h.createRoot(FooterComp);
  footerRoot.render({});
  await h.flushMicrotasks();
  footerRoot.rerender();
  findButtons(footerRoot.getTree(), 'Refresh models')[0].props.onClick();
  await h.flushMicrotasks();
  footerRoot.unmount();

  const refreshCalls = h.rpcCalls.filter((c) => c.method === 'refreshCdpModels').map((c) => h.plain(c.req));
  assert.deepEqual(refreshCalls, [{ sessionId: sid }, {}, {}]);
  h.dispose();
});

test('failedFollowup controls render only when expanded, require verification when delivery is unverified, and arm/disarm/discard cleanly', async () => {
  const sid = 'sess-followup';

  // Collapsed dock does not add followup buttons
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {
        syncStatus: 'in_sync',
        failedFollowup: { id: 'ff-1', imageCount: 2, inputCount: 1, armed: false },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: false });
    assert.equal(dockRoot.getTree(), null);
    dockRoot.unmount();
    h.dispose();
  }

  // Expanded dock: arm -> disarm -> discard (2-step) + unverified disables arm
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {
        syncStatus: 'in_sync',
        failedFollowup: { id: 'ff-1', imageCount: 2, inputCount: 1, armed: false },
      }),
      syncHandler: async (req, cur) => {
        if (req.mode === 'arm_followup') {
          return {
            ...makeBaseState(sid, { syncStatus: 'in_sync', failedFollowup: { id: 'ff-1', imageCount: 2, inputCount: 1, armed: true } }),
            cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'followup_armed' },
          };
        }
        if (req.mode === 'disarm_followup') {
          return {
            ...makeBaseState(sid, { syncStatus: 'in_sync', failedFollowup: { id: 'ff-1', imageCount: 2, inputCount: 1, armed: false } }),
            cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'followup_disarmed' },
          };
        }
        if (req.mode === 'discard_followup') {
          return {
            ...makeBaseState(sid, { syncStatus: 'in_sync' }),
            cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'followup_discarded' },
          };
        }
        return cur;
      },
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    assert.match(textOf(dockRoot.getTree()), /1 条输入与 2 张图片未发送，不会自动发送/);
    assert.match(textOf(dockRoot.getTree()), /会话释放、解绑或重载插件后会清空/);

    findButtons(dockRoot.getTree(), '下次发送时附上')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.match(textOf(dockRoot.getTree()), /已设为下次发送时附上/);
    assert.match(textOf(dockRoot.getTree()), /已选中，将在你下次发送消息时一并附上/);

    findButtons(dockRoot.getTree(), '取消附上')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.match(textOf(dockRoot.getTree()), /已取消下次发送时附上/);

    // Discard requires 2 clicks
    findButtons(dockRoot.getTree(), '放弃补发')[0].props.onClick();
    dockRoot.rerender();
    assert.ok(findButtons(dockRoot.getTree(), '确认放弃？')[0]);
    findButtons(dockRoot.getTree(), '确认放弃？')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.match(textOf(dockRoot.getTree()), /已放弃未发送的补发内容/);
    assert.equal(collectNodes(dockRoot.getTree()).find((n) => n.props?.['data-failed-followup']), undefined);

    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [
        { sessionId: sid, mode: 'arm_followup', waitId: 'ff-1' },
        { sessionId: sid, mode: 'disarm_followup', waitId: 'ff-1' },
        { sessionId: sid, mode: 'discard_followup', waitId: 'ff-1' },
      ],
    );
    dockRoot.unmount();
    h.dispose();
  }

  // A journal fence can outlive the status banner of an unverified delivery.
  for (const blocked of [false, true]) {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {
        syncStatus: blocked ? 'in_sync' : 'delivery_unknown',
        failedFollowup: { id: 'ff-2', imageCount: 0, inputCount: 1, armed: false, blocked },
      }),
    });
    const { dockRoot } = await mountDock(h, sid, { expanded: true });
    const text = textOf(dockRoot.getTree());
    assert.match(text, /Previous delivery is unverified/);
    assert.match(text, /kept in memory/);
    assert.doesNotMatch(text, /were not sent|Unsent follow-up/);
    assert.equal(findButtons(dockRoot.getTree(), 'Attach on next send')[0]?.props.disabled, true);
    assert.ok(!CJK_RE.test(text), `EN followup callout leaked CJK: ${text}`);
    dockRoot.unmount();
    h.dispose();
  }
});

test('Model chips display reasoningEffort only for selected model with known level across both cards in zh/en', async () => {
  const sid = 'sess-effort';
  const cases = [
    { effort: 'low', zh: ' · 网页当前 · 低推理强度', en: ' · Web current · Low reasoning' },
    { effort: 'medium', zh: ' · 网页当前 · 中推理强度', en: ' · Web current · Medium reasoning' },
    { effort: 'high', zh: ' · 网页当前 · 高推理强度', en: ' · Web current · High reasoning' },
    { effort: undefined, zh: ' · 网页当前', en: ' · Web current' },
    { effort: 'xhigh', zh: ' · 网页当前', en: ' · Web current' },
    { effort: 'HIGH', zh: ' · 网页当前', en: ' · Web current' },
    { effort: '', zh: ' · 网页当前', en: ' · Web current' },
    { effort: null, zh: ' · 网页当前', en: ' · Web current' },
    { effort: 123, zh: ' · 网页当前', en: ' · Web current' },
    { effort: 'toString', zh: ' · 网页当前', en: ' · Web current' },
  ];

  for (const slotName of ['plugins.bundle.config', 'settings.models.footer']) {
    for (const lang of ['zh', 'en']) {
      for (const tc of cases) {
        const selectedModel = { label: 'Gemini Pro', selected: true, description: 'Pro model' };
        if (tc.effort !== undefined) selectedModel.reasoningEffort = tc.effort;
        const otherModel = { label: 'Gemini Flash', selected: false, description: 'Fast model', reasoningEffort: 'high' };
        const state = makeBaseState(sid, {}, {
          modelCount: 2,
          models: [selectedModel, otherModel],
        });
        const h = createHarness({ lang, initialState: state });
        const { Comp } = h.registeredSlots.get(slotName);
        const root = h.createRoot(Comp);
        root.render({});
        await h.flushMicrotasks();
        root.rerender();

        const chips = collectNodes(root.getTree()).filter(
          (n) => n.tag === 'span' && typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('lmcp-model-chip'),
        );
        assert.equal(chips.length, 2, `${slotName} (${lang}, effort=${String(tc.effort)}) should render 2 chips`);

        const proChip = chips.find((n) => textOf(n).startsWith('Gemini Pro'));
        const flashChip = chips.find((n) => textOf(n).startsWith('Gemini Flash'));
        assert.ok(proChip && flashChip);
        assert.match(proChip.props.className, /\bcurrent\b/);
        assert.equal(textOf(proChip), `Gemini Pro${tc[lang]}`);
        assert.doesNotMatch(flashChip.props.className, /\bcurrent\b/);
        assert.equal(textOf(flashChip), 'Gemini Flash');
        if (lang === 'en') {
          assert.ok(!CJK_RE.test(textOf(proChip)), `EN chip leaked CJK: ${textOf(proChip)}`);
        }

        root.unmount();
        h.dispose();
      }
    }
  }

  // Legacy cache with no reasoningEffort field on any model keeps old display and works cleanly
  for (const slotName of ['plugins.bundle.config', 'settings.models.footer']) {
    const state = makeBaseState(sid, {}, {
      modelCount: 2,
      models: [
        { label: 'Gemini Flash', selected: true, description: '' },
        { label: 'Gemini Pro', selected: false, description: '' },
      ],
    });
    const h = createHarness({ lang: 'zh', initialState: state });
    const { Comp } = h.registeredSlots.get(slotName);
    const root = h.createRoot(Comp);
    root.render({});
    await h.flushMicrotasks();
    root.rerender();

    const chips = collectNodes(root.getTree()).filter(
      (n) => n.tag === 'span' && typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('lmcp-model-chip'),
    );
    assert.equal(textOf(chips[0]), 'Gemini Flash · 网页当前');
    assert.equal(textOf(chips[1]), 'Gemini Pro');

    root.unmount();
    h.dispose();
  }
});

test('cdp.modelChecks renders exact-match status feedback across collapsed, expanded, and blank docks in zh/en without hiding alerts', async () => {
  const sid = 'sess-model-check';
  const makeCheckProps = (sessionId, modelSelection, blank = false) => ({
    sessionId,
    useProjection: (key) => (key === 'modelSelection' ? modelSelection : null),
    useSession: (sel) => sel({ blank }),
  });
  const findCheckNode = (tree) => collectNodes(tree).find(
    (n) => typeof n.props?.['data-model-check-status'] === 'string',
  );

  const statuses = [
    {
      entry: { model: 'web:Neon', reasoningEffort: 'high', status: 'checking' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } },
      role: 'status',
      zhMatch: /正在核对/,
      enMatch: /Verifying/,
      canRefresh: false,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'high', status: 'ok' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } },
      hidden: true,
    },
    {
      entry: { model: 'web:Neon', status: 'model_missing' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } },
      role: 'alert',
      zhMatch: /已不可用.*重新选择可用模型/,
      enMatch: /no longer available.*pick another model/,
      canRefresh: true,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'medium', status: 'effort_missing', efforts: ['low', 'high'] },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'medium' } },
      role: 'alert',
      zhMatch: /低推理强度、高推理强度/,
      enMatch: /Low reasoning, High reasoning/,
      canRefresh: true,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'high', status: 'effort_missing', efforts: [] },
      sel: { next: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } },
      role: 'alert',
      zhMatch: /已无可选推理等级.*跟随网页.*切回/,
      enMatch: /no longer offers reasoning levels.*Follow web.*switch back/,
      canRefresh: true,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'medium', status: 'effort_missing' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'medium' } },
      role: 'alert',
      zhMatch: /推理强度.*已不可用.*默认/,
      enMatch: /reasoning level.*no longer available.*default/,
      canRefresh: true,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'high', status: 'busy' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } },
      role: 'status',
      zhMatch: /正忙.*发送前会复核/,
      enMatch: /busy.*before sending/,
      canRefresh: false,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'high', status: 'deferred' },
      sel: { next: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } },
      role: 'status',
      zhMatch: /本轮沿用发送时的设置.*下一轮提问前会核对新选择/,
      enMatch: /original settings.*before the next question/,
      canRefresh: false,
    },
    {
      entry: { model: 'web:Helium', status: 'loading_timeout' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Helium' } },
      role: 'status',
      zhMatch: /模型菜单尚未就绪.*未发送.*本会话重试/,
      enMatch: /model menu.*not ready.*Nothing was sent.*retry in this session/,
      canRefresh: false,
    },
    {
      entry: { model: 'web:Neon', reasoningEffort: 'high', status: 'unverified' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } },
      role: 'status',
      zhMatch: /暂未确认.*刷新/,
      enMatch: /Could not verify.*refresh/,
      canRefresh: true,
    },
    {
      entry: { model: 'web:Neon', status: 'no_levels' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } },
      detailsOnly: true,
      role: 'status',
      zhMatch: /没有可选推理强度.*直接使用/,
      enMatch: /no selectable reasoning levels.*as-is/,
      canRefresh: false,
    },
    {
      entry: { model: 'web:Neon', status: 'future_unknown' },
      sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } },
      hidden: true,
    },
  ];

  for (const lang of ['zh', 'en']) {
    for (const tc of statuses) {
      const blank = tc.entry.status === 'loading_timeout';
      const state = makeBaseState(sid, { syncStatus: 'in_sync' }, {
        modelChecks: { [sid]: tc.entry }, ...(blank && { bindings: {}, connectorStatus: 'ok' }),
      });
      const h = createHarness({ lang, initialState: state });
      const { Comp: DockComp } = h.registeredSlots.get('conversation.input.dock');
      const root = h.createRoot(DockComp);
      root.render(makeCheckProps(sid, tc.sel, blank));
      await h.flushMicrotasks();
      root.rerender();

      if (tc.detailsOnly) {
        assert.equal(root.getTree(), null, 'Information requiring no action should never force a row');
        const header = h.createRoot(h.registeredSlots.get('conversation.session.header.utilities').Comp);
        header.render(makeCheckProps(sid, tc.sel, blank));
        getHeaderButton(header).props.onClick();
        root.rerender();
        header.unmount();
      }
      const node = findCheckNode(root.getTree());
      if (tc.hidden) {
        assert.equal(node, undefined, `${lang} status=${tc.entry.status} must not render`);
      } else {
        assert.ok(node, `${lang} status=${tc.entry.status} should render in the requested view`);
        assert.equal(node.props.role, tc.role);
        const txt = textOf(node);
        assert.match(txt, lang === 'zh' ? tc.zhMatch : tc.enMatch);
        if (lang === 'en') assert.ok(!CJK_RE.test(txt), `EN modelCheck leaked CJK: ${txt}`);
        const refreshLabel = lang === 'zh' ? '刷新模型' : 'Refresh models';
        const refreshBtns = findButtons(node, refreshLabel);
        assert.equal(refreshBtns.length, tc.canRefresh ? 1 : 0);
        if (tc.canRefresh) {
          refreshBtns[0].props.onClick();
          await h.flushMicrotasks();
          assert.equal(h.rpcCalls.filter((c) => c.method === 'refreshCdpModels').length, 1);
        }
      }

      root.unmount();
      h.dispose();
    }
  }

  // Selection precedence: next ?? current ?? lastUsed, and strict mismatch rejection
  {
    const state = makeBaseState(sid, { syncStatus: 'in_sync' }, {
      modelChecks: {
        [sid]: { model: 'web:Neon', reasoningEffort: 'high', status: 'model_missing' },
        'other-sid': { model: 'web:Pro', status: 'model_missing' },
      },
    });
    const h = createHarness({ lang: 'en', initialState: state });
    const { Comp: DockComp } = h.registeredSlots.get('conversation.input.dock');
    const root = h.createRoot(DockComp);

    const matchCases = [
      { sel: { lastUsed: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } }, show: true },
      { sel: { next: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' }, current: { provider: 'other', model: 'x' } }, show: true },
      { sel: { next: { provider: 'other', model: 'web:Neon', reasoningEffort: 'high' }, current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'high' } }, show: false },
      { sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon', reasoningEffort: 'low' } }, show: false },
      { sel: { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } }, show: false },
      { sel: { current: { provider: 'gemini-web-cdp', model: 'web:Pro' } }, show: false },
      { sel: null, show: false },
    ];
    for (const mc of matchCases) {
      root.render(makeCheckProps(sid, mc.sel, false));
      await h.flushMicrotasks();
      root.rerender();
      assert.equal(Boolean(findCheckNode(root.getTree())), mc.show, `sel=${JSON.stringify(mc.sel)}`);
    }
    // Legacy props without useProjection must not crash
    root.render({ sessionId: sid, useSession: (s) => s({ blank: false }) });
    await h.flushMicrotasks();
    root.rerender();
    assert.equal(findCheckNode(root.getTree()), undefined);

    root.unmount();
    h.dispose();
  }

  // Model actions coexist with onboarding, the header clock, sync alerts and the open dock.
  {
    const sel = { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } };
    const check = { [sid]: { model: 'web:Neon', status: 'model_missing' } };

    // 1) Blank session + disconnected browser
    const hBlank = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {}, { browserStatus: 'disconnected', modelChecks: check }),
    });
    const rBlank = hBlank.createRoot(hBlank.registeredSlots.get('conversation.input.dock').Comp);
    rBlank.render(makeCheckProps(sid, sel, true));
    await hBlank.flushMicrotasks();
    rBlank.rerender();
    const blankText = textOf(rBlank.getTree());
    assert.match(blankText, /启动独立浏览器并登录 Gemini/);
    assert.match(blankText, /所选模型在 Gemini 网页端已不可用/);
    rBlank.unmount();
    hBlank.dispose();

    // 2) Collapsed session + responseWait
    const hWait = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { responseWait: { id: 'w1', startedAt: Date.now() - 3000, stage: 'waiting' } }, { modelChecks: check }),
    });
    const { dockRoot: rWait, headerRoot: rHeader } = await mountDock(hWait, sid, { expanded: false });
    rWait.render(makeCheckProps(sid, sel, false));
    await hWait.flushMicrotasks();
    rWait.rerender();
    const waitText = textOf(rWait.getTree());
    assert.doesNotMatch(waitText, /Waiting for reply|Stop waiting/);
    assert.match(getHeaderButton(rHeader).props['aria-label'], /Waiting for reply/);
    assert.match(waitText, /Selected model is no longer available/);
    getDisclosure(rWait).props.onClick();
    rHeader.rerender();
    rWait.rerender();
    assert.match(textOf(rWait.getTree()), /Waiting for reply/);
    assert.equal(findButtons(rWait.getTree(), 'Refresh models').length, 1);
    assert.equal(collectNodes(rHeader.getTree()).filter(n => n.props.role === 'timer').length, 0);
    rHeader.unmount();
    rWait.unmount();
    hWait.dispose();

    // 3) Collapsed session + sync attention (diverged)
    const hDiv = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'diverged', diverged: true }, { modelChecks: check }),
    });
    const rDiv = hDiv.createRoot(hDiv.registeredSlots.get('conversation.input.dock').Comp);
    rDiv.render(makeCheckProps(sid, sel, false));
    await hDiv.flushMicrotasks();
    rDiv.rerender();
    const divText = textOf(rDiv.getTree());
    assert.match(divText, /diverged/i);
    assert.match(divText, /Selected model is no longer available/);
    rDiv.unmount();
    hDiv.dispose();

    // 4) Open dock bar + expanded panel
    const hOpen = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, { syncStatus: 'in_sync' }, { modelChecks: check }),
    });
    const { dockRoot: rOpen } = await mountDock(hOpen, sid, { expanded: true });
    rOpen.render(makeCheckProps(sid, sel, false));
    await hOpen.flushMicrotasks();
    rOpen.rerender();
    assert.ok(findCheckNode(rOpen.getTree()));
    assert.match(textOf(rOpen.getTree()), /所选模型在 Gemini 网页端已不可用/);
    rOpen.unmount();
    hOpen.dispose();
  }
});

test('successful refresh describes the list and target-tab check, a failed refresh keeps the cache warning', async () => {
  const sid = 'unverified-refresh';
  const selection = { provider: 'gemini-web-cdp', model: 'web:Neon' };
  for (const lang of ['zh', 'en']) for (const modelsVerified of [false, true]) {
    const h = createHarness({ lang, modelsVerified, initialState: makeBaseState(sid, {}, {
      bindings: {}, connectorStatus: 'ok',
      modelChecks: { [sid]: { model: selection.model, status: 'model_missing' } },
    }) });
    const root = h.createRoot(h.registeredSlots.get('conversation.input.dock').Comp);
    root.render({ sessionId: sid, useProjection: () => ({ next: selection }), useSession: fn => fn({ blank: true }) });
    await h.flushMicrotasks();
    root.rerender();
    findButtons(root.getTree(), lang === 'zh' ? '刷新模型' : 'Refresh models')[0].props.onClick();
    await h.flushMicrotasks();
    root.rerender();
    const text = textOf(root.getTree());
    if (modelsVerified) {
      assert.match(text, lang === 'zh' ? /已更新模型列表.*2.*目标标签页核对/ : /Model list updated.*2.*target tab before sending/);
    } else {
      assert.match(text, /保留上次读取的列表|Showing the previous list/);
      assert.doesNotMatch(text, /已更新模型列表|Model list updated/);
    }
    assert.match(text, /已不可用|no longer available/);
    root.unmount();
    h.dispose();
  }
});

test('Selection change schedules 400ms and 2000ms getState follow-ups without firing on mount, session switch, or after cleanup', async () => {
  const sid = 'sess-follow-poll';
  const makeProps = (sessionId, modelSelection) => ({
    sessionId,
    useProjection: (key) => (key === 'modelSelection' ? modelSelection : null),
    useSession: (sel) => sel({ blank: false }),
  });
  const followTimers = (h) => h.scheduledTimeouts.filter((t) => t.ms === 400 || t.ms === 2000);

  const h = createHarness({ lang: 'en', initialState: makeBaseState(sid, { syncStatus: 'in_sync' }) });
  const root = h.createRoot(h.registeredSlots.get('conversation.input.dock').Comp);

  // Initial mount must NOT schedule follow-up timers
  root.render(makeProps(sid, { current: { provider: 'gemini-web-cdp', model: 'web:Flash', reasoningEffort: 'low' } }));
  await h.flushMicrotasks();
  assert.equal(followTimers(h).length, 0);

  // Switching selection within the same session schedules 400ms + 2000ms timers
  root.render(makeProps(sid, { current: { provider: 'gemini-web-cdp', model: 'web:Pro', reasoningEffort: 'high' } }));
  await h.flushMicrotasks();
  const firstBatch = followTimers(h).filter((t) => !t.cleared);
  assert.deepEqual(firstBatch.map((t) => t.ms).sort((a, b) => a - b), [400, 2000]);

  // Changing again before they fire clears the first batch and schedules a new pair
  root.render(makeProps(sid, { current: { provider: 'gemini-web-cdp', model: 'web:Pro', reasoningEffort: 'medium' } }));
  await h.flushMicrotasks();
  assert.equal(firstBatch.every((t) => t.cleared), true);
  const secondBatch = followTimers(h).filter((t) => !t.cleared);
  assert.deepEqual(secondBatch.map((t) => t.ms).sort((a, b) => a - b), [400, 2000]);

  // Firing the 400ms timer calls getState; normal poll timer remains unaffected
  const beforeGetState = h.rpcCalls.filter((c) => c.method === 'getState').length;
  const t400 = secondBatch.find((t) => t.ms === 400);
  t400.fn();
  await h.flushMicrotasks();
  assert.equal(h.rpcCalls.filter((c) => c.method === 'getState').length, beforeGetState + 1);

  // Switching session clears previous timers and does NOT schedule new ones
  root.render(makeProps('sess-other', { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } }));
  await h.flushMicrotasks();
  assert.equal(secondBatch.find((t) => t.ms === 2000).cleared, true);
  assert.equal(followTimers(h).filter((t) => !t.cleared).length, 0);

  // Switching to a non-Gemini provider clears pending timers and schedules none
  root.render(makeProps('sess-other', { current: { provider: 'gemini-web-cdp', model: 'web:Pro' } }));
  await h.flushMicrotasks();
  const thirdBatch = followTimers(h).filter((t) => !t.cleared);
  assert.equal(thirdBatch.length, 2);
  root.render(makeProps('sess-other', { current: { provider: 'other-provider', model: 'm1' } }));
  await h.flushMicrotasks();
  assert.equal(thirdBatch.every((t) => t.cleared), true);
  assert.equal(followTimers(h).filter((t) => !t.cleared).length, 0);

  // Unmount clears active follow-up timers
  root.render(makeProps('sess-other', { current: { provider: 'gemini-web-cdp', model: 'web:Neon' } }));
  await h.flushMicrotasks();
  const fourthBatch = followTimers(h).filter((t) => !t.cleared);
  assert.equal(fourthBatch.length, 2);
  root.unmount();
  assert.equal(fourthBatch.every((t) => t.cleared), true);
  h.dispose();
});

test('Advanced timeout settings read defaults, validate 1–1440 independently, and save via updateSettings in zh/en', async () => {
  const sid = 'sess-timeout-settings';
  const newLocaleKeys = [
    'advReplyTimeout',
    'advReplyTimeoutHint',
    'advPostToolTimeout',
    'advPostToolTimeoutHint',
    'advTimeoutInvalid',
    'waitStageWaiting',
    'waitStageGenerating',
    'waitStageAfterTool',
    'waitStageChecking',
    'waitStopAction',
    'waitStopTip',
    'syncWaitStopped',
    'syncActionRecoverReply',
    'syncReplyRecovered',
    'syncReplyPending',
    'syncReplyPreview',
    'syncReplyPreviewTitle',
    'syncReplyPreviewHint',
    'syncReplyPreviewExpand',
    'syncReplyPreviewCollapse',
    'syncDescRecoverable',
    'syncAlertRecoverable',
    'syncErrStaleConfirmation',
    'syncErrWaitNotActive',
    'syncErrRecoveryUnavailable',
  ];

  // Legacy runtimeSettings omitting replyTimeoutMinutes / postToolTimeoutMinutes -> default 15 / 10
  const initialState = makeBaseState(sid, {}, {
    runtimeSettings: {
      cdpUrl: 'http://127.0.0.1:9444',
      mcpMentionName: 'MyMCP',
      port: 19876,
      chromeBin: 'C:/Chrome/chrome.exe',
      chromeProfileDir: 'D:/profile',
    },
    canEditPort: true,
  });
  const h = createHarness({ lang: 'zh', initialState });
  for (const key of newLocaleKeys) {
    const zhVal = h.registeredDicts.zh[key];
    const enVal = h.registeredDicts.en[key];
    assert.ok(typeof zhVal === 'string' && zhVal.length > 0, `Missing zh key ${key}`);
    assert.ok(typeof enVal === 'string' && enVal.length > 0, `Missing en key ${key}`);
    assert.ok(!/[:：;；]/.test(zhVal), `zh.${key} must not contain explanatory colon/semicolon: ${zhVal}`);
    assert.ok(!/[:：;；]/.test(enVal), `en.${key} must not contain explanatory colon/semicolon: ${enVal}`);
    assert.ok(!CJK_RE.test(enVal), `en.${key} leaked CJK: ${enVal}`);
  }

  const { Comp: ConfigComp } = h.registeredSlots.get('plugins.bundle.config');
  const configRoot = h.createRoot(ConfigComp);
  configRoot.render({});
  await h.flushMicrotasks();
  configRoot.rerender();

  const getInputByLabel = (label) => collectNodes(configRoot.getTree()).find(
    (n) => n.tag === 'input' && n.props?.['aria-label'] === label
  );

  let replyInput = getInputByLabel('回复超时（分钟）');
  let postToolInput = getInputByLabel('工具后超时（分钟）');
  assert.equal(replyInput?.props.value, '15');
  assert.equal(postToolInput?.props.value, '10');
  assert.match(textOf(configRoot.getTree()), /1 到 1440 之间的整数分钟，从下一轮生效/);
  assert.match(textOf(configRoot.getTree()), /网页正在生成或回复有进展时会继续等待/);
  assert.match(textOf(configRoot.getTree()), /网页空闲且没有新正文时开始计时/);

  // Independent invalid checks: 0, 1441, decimal, negative, empty, non-numeric
  for (const [badReply, badPostTool] of [
    ['0', '10'],
    ['15', '1441'],
    ['12.5', '10'],
    ['15', '-3'],
    ['', '10'],
    ['15', 'abc'],
  ]) {
    replyInput = getInputByLabel('回复超时（分钟）');
    postToolInput = getInputByLabel('工具后超时（分钟）');
    replyInput.props.onChange({ target: { value: badReply } });
    postToolInput.props.onChange({ target: { value: badPostTool } });
    configRoot.rerender();
    findButtons(configRoot.getTree(), '保存高级设置')[0].props.onClick();
    await h.flushMicrotasks();
    configRoot.rerender();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'updateSettings').length, 0, `Should block invalid (${badReply}, ${badPostTool})`);
    assert.match(textOf(configRoot.getTree()), /请输入 1–1440 的整数分钟/);
  }

  // Switch to EN: active validation errors re-localize without CJK leak
  h.setLang('en');
  configRoot.rerender();
  const enErrText = textOf(configRoot.getTree());
  assert.match(enErrText, /Enter an integer from 1 to 1440 minutes/);
  assert.ok(!CJK_RE.test(enErrText), `EN config page leaked CJK during validation: ${enErrText}`);

  // Save valid boundary integers while preserving all existing runtimeSettings fields
  getInputByLabel('Reply timeout (minutes)').props.onChange({ target: { value: '1' } });
  getInputByLabel('Post-tool timeout (minutes)').props.onChange({ target: { value: '1440' } });
  configRoot.rerender();
  findButtons(configRoot.getTree(), 'Save settings')[0].props.onClick();
  await h.flushMicrotasks();
  configRoot.rerender();

  const updateCalls = h.rpcCalls.filter((c) => c.method === 'updateSettings');
  assert.equal(updateCalls.length, 1);
  assert.deepEqual(h.plain(updateCalls[0].req), {
    cdpUrl: 'http://127.0.0.1:9444',
    mcpMentionName: 'MyMCP',
    chromeBin: 'C:/Chrome/chrome.exe',
    chromeProfileDir: 'D:/profile',
    replyTimeoutMinutes: 1,
    postToolTimeoutMinutes: 1440,
  });
  configRoot.unmount();
  h.dispose();

  // Custom saved values load properly from cdp.runtimeSettings
  const h2 = createHarness({
    lang: 'en',
    initialState: makeBaseState(sid, {}, {
      runtimeSettings: {
        cdpUrl: '',
        mcpMentionName: 'LocalMCP',
        port: 19876,
        chromeBin: '',
        chromeProfileDir: '',
        replyTimeoutMinutes: 45,
        postToolTimeoutMinutes: 20,
      },
    }),
  });
  const { Comp: ConfigComp2 } = h2.registeredSlots.get('plugins.bundle.config');
  const configRoot2 = h2.createRoot(ConfigComp2);
  configRoot2.render({});
  await h2.flushMicrotasks();
  configRoot2.rerender();
  assert.equal(
    collectNodes(configRoot2.getTree()).find((n) => n.tag === 'input' && n.props?.['aria-label'] === 'Reply timeout (minutes)')?.props.value,
    '45'
  );
  assert.equal(
    collectNodes(configRoot2.getTree()).find((n) => n.tag === 'input' && n.props?.['aria-label'] === 'Post-tool timeout (minutes)')?.props.value,
    '20'
  );
  configRoot2.unmount();
  h2.dispose();
});

test('The first reply can be in flight before the chat URL arrives without prompting the user to send again', async () => {
  const sid = 'sess-first-wait';
  const h = createHarness({ initialState: makeBaseState(sid, {
    chatUrl: '', syncStatus: 'generating', responseWait: { id: 'first', startedAt: Date.now(), stage: 'waiting' },
  }, { connectorStatus: 'unknown' }) });
  const { dockRoot, headerRoot } = await mountDock(h, sid);
  assert.match(textOf(dockRoot.getTree()), /Waiting for reply/);
  assert.equal(findButtons(dockRoot.getTree(), 'Stop waiting locally').length, 1);
  assert.doesNotMatch(textOf(dockRoot.getTree()), /your first message|not bound|@LocalMCP/i);
  assert.equal(collectNodes(dockRoot.getTree()).filter(n => n.props.role === 'progressbar').length, 0);
  dockRoot.unmount(); headerRoot.unmount(); h.dispose();
});

test('Active responseWait moves one clock between the header and summary, stops only this wait and cleans up timers', async () => {
  const sid = 'sess-wait';
  let fakeNow = 1_700_000_000_000;
  const stages = [
    ['waiting', 5000, '0:05', '0:06', 'Waiting for reply', '等待回复'],
    ['generating', 65_000, '1:05', '1:06', 'Generating', '正在生成'],
    ['after_tool', 3_723_000, '1:02:03', '1:02:04', 'Waiting after tool', '工具已返回，等待回复'],
    ['checking', 120_000, '2:00', '2:01', 'Checking reply', '检查回复'],
  ];

  for (const [stage, elapsedMs, expectedClock, nextClock, enStage, zhStage] of stages) {
    const h = createHarness({
      lang: 'en',
      now: () => fakeNow,
      initialState: makeBaseState(sid, {
        syncStatus: 'generating',
        responseWait: { id: `wait-${stage}`, startedAt: fakeNow - elapsedMs, stage },
      }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'interrupted' }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'wait_stopped' },
      }),
    });

    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
    assert.equal(dockRoot.getTree(), null, 'An ordinary wait should not add a composer row');
    const headerLabel = getHeaderButton(headerRoot).props['aria-label'];
    assert.ok(headerLabel.includes(enStage), `Missing EN stage ${enStage}: ${headerLabel}`);
    assert.match(headerLabel, /stop waiting locally/);
    assert.ok(!CJK_RE.test(headerLabel));
    assert.equal(textOf(headerRoot.getTree()), expectedClock);
    const timers = () => h.scheduledTimeouts.filter(t => !t.cleared && !t.fired && t.ms === 1000);
    const clocks = root => collectNodes(root.getTree()).filter(n => n.props.role === 'timer');
    assert.equal(clocks(headerRoot).length, 1);
    assert.equal(clocks(headerRoot)[0].props['aria-live'], 'off');

    // Fast polling active while waiting
    const fastTimer = h.scheduledTimeouts.find((t) => !t.cleared && t.ms === 2500);
    assert.ok(fastTimer, `Expected 2500ms polling during responseWait (${stage})`);

    // Advance 1-second tick timer and verify elapsed updates
    const requestCount = h.rpcCalls.length;
    const [tickTimer] = timers();
    assert.ok(tickTimer, `Expected 1000ms timer for ${stage}`);
    fakeNow += 1000;
    tickTimer.fired = true;
    tickTimer.fn();
    headerRoot.rerender();
    assert.equal(textOf(headerRoot.getTree()), nextClock);
    assert.equal(timers().length, 1);
    assert.equal(h.rpcCalls.length, requestCount, 'Ticks must not trigger RPCs');

    // Open directly into the current conversation. All actions stay on the same summary.
    h.setLang('zh');
    headerRoot.rerender();
    assert.ok(getHeaderButton(headerRoot).props['aria-label'].includes(zhStage));
    getHeaderButton(headerRoot).props.onClick();
    headerRoot.rerender();
    dockRoot.rerender();
    assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'true');
    assert.equal(clocks(headerRoot).length, 0);
    assert.equal(clocks(dockRoot).length, 1);
    assert.equal(timers().length, 1);
    const summary = collectNodes(dockRoot.getTree()).find(n => n.props['data-waiting'] === stage);
    assert.ok(textOf(summary).includes(zhStage + nextClock));
    assert.equal(textOf(dockRoot.getTree()).split(zhStage).length, 2);
    assert.doesNotMatch(textOf(dockRoot.getTree()), /工具桥接正常|已连接|同步网页记录|刷新模型|新开网页对话/);
    assert.equal(findButtons(summary, '打开对话').length, 1);
    const stopBtn = findButtons(summary, '停止本机等待')[0];
    assert.equal(stopBtn.props.disabled, false, 'Stop waiting must stay clickable while busy');
    assert.match(stopBtn.props['aria-description'], /仅停止本机接收/);
    assert.equal(stopBtn.props.title, undefined, 'Do not show a second tooltip');

    getDisclosure(dockRoot).props.onClick();
    dockRoot.rerender();
    assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'false');
    assert.equal(clocks(dockRoot).length, 1);
    assert.equal(timers().length, 1);
    h.setDocumentHidden(true);
    assert.equal(timers().length, 0);
    fakeNow += 60_000;
    h.setDocumentHidden(false);
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.notEqual(textOf(clocks(dockRoot)[0]), nextClock, 'The clock catches up on return');
    assert.equal(timers().length, 1);

    // Click Stop waiting -> sends exact RPC payload and shows receipt
    findButtons(dockRoot.getTree(), '停止本机等待')[0].props.onClick();
    await h.flushMicrotasks();
    headerRoot.rerender();
    dockRoot.rerender();
    assert.equal(getDisclosure(dockRoot).props['aria-expanded'], 'false');
    assert.equal(clocks(headerRoot).length + clocks(dockRoot).length, 0);
    const syncCall = h.rpcCalls.find((c) => c.method === 'syncCdpSession');
    assert.deepEqual(h.plain(syncCall?.req), {
      sessionId: sid,
      mode: 'stop_waiting',
      waitId: `wait-${stage}`,
    });
    assert.match(textOf(dockRoot.getTree()), /已停止本机接收，网页内容保留/);

    // All 1-second timers must be cleared once responseWait disappears
    const liveWaitTimers = h.scheduledTimeouts.filter((t) => !t.cleared && !t.fired && t.ms === 1000);
    assert.equal(liveWaitTimers.length, 0, 'Wait timer must be cleared after responseWait stops');

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // Unmounting while responseWait is active must also clear the 1-second timer
  const hUnmount = createHarness({
    lang: 'en',
    now: () => fakeNow,
    initialState: makeBaseState(sid, {
      syncStatus: 'in_sync',
      responseWait: { id: 'wait-unmount', startedAt: fakeNow - 2000, stage: 'waiting' },
    }),
  });
  const { dockRoot, headerRoot } = await mountDock(hUnmount, sid, { expanded: false });
  assert.ok(hUnmount.scheduledTimeouts.some((t) => !t.cleared && t.ms === 1000));
  // Also triggers 2500ms polling even if syncStatus is in_sync
  assert.ok(hUnmount.scheduledTimeouts.some((t) => !t.cleared && t.ms === 2500));
  dockRoot.unmount();
  headerRoot.unmount();
  assert.equal(hUnmount.scheduledTimeouts.filter((t) => !t.cleared && t.ms === 1000).length, 0);
  hUnmount.dispose();
});

test('canRecoverReply shows Recover reply primary action, handles recovered/pending/preview/stale_confirmation in zh/en', async () => {
  const sid = 'sess-recover';

  // 1. delivery_unknown + canRecoverReply=true -> reply_recovered (EN + ZH, keeps safe secondary actions, never suggests resending)
  for (const [lang, recoverLabel, unlockLabel, rebindLabel, openLabel, recoveredText] of [
    ['en', 'Recover reply', 'Checked, unlock', 'New binding', 'Check web chat', 'Reply recovered'],
    ['zh', '找回回复', '已检查，解除锁定', '另起新绑定', '打开网页检查', '已找回回复'],
  ]) {
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, {
        syncStatus: 'delivery_unknown',
        syncToken: 'rec-tok-1',
        canRecoverReply: true,
      }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'in_sync', canRecoverReply: false }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'reply_recovered', pulledCount: 1 },
      }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: true });
    const beforeText = textOf(dockRoot.getTree());
    assert.doesNotMatch(beforeText, /resend|重发/i);
    const recoverBtn = findButtons(dockRoot.getTree(), recoverLabel)[0];
    assert.ok(recoverBtn, `Missing ${recoverLabel}`);
    assert.match(recoverBtn.props.className, /\bprimary\b/);
    assert.ok(findButtons(dockRoot.getTree(), openLabel)[0], `Missing ${openLabel}`);
    assert.ok(findButtons(dockRoot.getTree(), unlockLabel)[0], `Missing ${unlockLabel}`);
    assert.ok(findButtons(dockRoot.getTree(), rebindLabel)[0], `Missing ${rebindLabel}`);
    if (lang === 'en') assert.ok(!CJK_RE.test(beforeText), `EN leaked CJK: ${beforeText}`);

    recoverBtn.props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'recover_reply', syncToken: 'rec-tok-1' }]
    );
    const afterText = textOf(dockRoot.getTree());
    assert.ok(afterText.includes(recoveredText), `Expected ${recoveredText} in ${afterText}`);
    if (lang === 'en') assert.ok(!CJK_RE.test(afterText), `EN leaked CJK after recover: ${afterText}`);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // 2. interrupted + canRecoverReply=true -> reply_pending
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {
        syncStatus: 'interrupted',
        syncToken: 'rec-tok-2',
        canRecoverReply: true,
      }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, { syncStatus: 'interrupted', syncToken: 'rec-tok-2', canRecoverReply: true }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'reply_pending' },
      }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: true });
    assert.ok(findButtons(dockRoot.getTree(), '重新检查')[0]);
    findButtons(dockRoot.getTree(), '找回回复')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.match(textOf(dockRoot.getTree()), /暂无可接收回复/);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // 3. reply_preview: collapsible plain-text preview (no HTML parsing), cleared on session/binding/syncToken change
  {
    const rawHtmlPayload = '<img src=x onerror=alert(1)> Late web reply line 1\nLine 2';
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {
        syncStatus: 'delivery_unknown',
        syncToken: 'prev-tok-1',
        canRecoverReply: true,
      }),
      syncHandler: async (req) => ({
        ...makeBaseState(sid, {
          syncStatus: 'delivery_unknown',
          syncToken: 'prev-tok-1',
          canRecoverReply: true,
        }),
        cdpAction: {
          kind: 'sync',
          ok: true,
          mode: req.mode,
          status: 'reply_preview',
          replyText: rawHtmlPayload,
        },
      }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: true });
    findButtons(dockRoot.getTree(), 'Recover reply')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();

    const previewNodes = collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre');
    assert.equal(previewNodes.length, 1, 'Expected single plain-text <pre> preview');
    assert.equal(textOf(previewNodes[0]), rawHtmlPayload);
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'img').length, 0, 'Must NOT parse HTML in preview');
    const previewText = textOf(dockRoot.getTree());
    assert.match(previewText, /This preview is read-only/);
    assert.ok(!CJK_RE.test(previewText), `EN preview leaked CJK: ${previewText}`);

    // Collapse and re-expand
    findButtons(dockRoot.getTree(), 'Hide preview')[0].props.onClick();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 0);
    findButtons(dockRoot.getTree(), 'Show preview')[0].props.onClick();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 1);

    // Token change clears preview
    h.setState(makeBaseState(sid, {
      syncStatus: 'delivery_unknown',
      syncToken: 'prev-tok-2',
      canRecoverReply: true,
    }));
    findButtons(dockRoot.getTree(), 'Refresh models')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 0, 'syncToken change must clear preview');

    // Re-open preview and verify session switch clears preview
    h.setState(makeBaseState(sid, {
      syncStatus: 'delivery_unknown',
      syncToken: 'prev-tok-1',
      canRecoverReply: true,
    }));
    findButtons(dockRoot.getTree(), 'Refresh models')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    findButtons(dockRoot.getTree(), 'Recover reply')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 1);
    dockRoot.render(makeSlotProps('sess-other'));
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 0, 'Session switch must clear preview');

    // Verify binding change clears preview
    dockRoot.render(makeSlotProps(sid));
    await h.flushMicrotasks();
    dockRoot.rerender();
    const reExpandBtn = collectNodes(dockRoot.getTree()).find(
      (n) => n.tag === 'button' && n.props.className === 'lmcp-dock-toggle-btn'
    );
    if (reExpandBtn) {
      reExpandBtn.props.onClick();
      dockRoot.rerender();
    }
    findButtons(dockRoot.getTree(), 'Recover reply')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 1);
    h.setState(makeBaseState(sid, {
      chatUrl: 'https://gemini.google.com/app/different',
      syncStatus: 'delivery_unknown',
      syncToken: 'prev-tok-1',
      canRecoverReply: true,
    }));
    findButtons(dockRoot.getTree(), 'Refresh models')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.tag === 'pre').length, 0, 'Binding change must clear preview');

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // A reply arriving after navigating away must never render under another session.
  {
    let resolveRequest;
    const pending = new Promise(resolve => { resolveRequest = resolve; });
    const original = makeBaseState(sid, { syncStatus: 'delivery_unknown', syncToken: 'request-key', canRecoverReply: true });
    const h = createHarness({ lang: 'en', initialState: original, syncHandler: () => pending });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: true });
    findButtons(dockRoot.getTree(), 'Recover reply')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.render(makeSlotProps('other-session'));
    resolveRequest({ ...original, cdpAction: { kind: 'sync', status: 'reply_preview', replyText: 'private late answer' } });
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.doesNotMatch(textOf(dockRoot.getTree()), /private late answer/);
    dockRoot.render(makeSlotProps(sid));
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.doesNotMatch(textOf(dockRoot.getTree()), /private late answer/);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // 4. stale_confirmation handled via both cdpAction ok:false and thrown RPC Error in zh/en
  for (const [mode, lang, expected] of [
    ['action', 'zh', '状态已变化，请重新查看后再操作'],
    ['action', 'en', 'State changed, please refresh and try again'],
    ['throw', 'zh', '状态已变化，请重新查看后再操作'],
    ['throw', 'en', 'State changed, please refresh and try again'],
  ]) {
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, {
        syncStatus: 'delivery_unknown',
        syncToken: 'stale-1',
        canRecoverReply: true,
      }),
      syncHandler: async () => {
        if (mode === 'throw') throw new Error('stale_confirmation');
        return {
          ...makeBaseState(sid, { syncStatus: 'delivery_unknown', syncToken: 'stale-2', canRecoverReply: true }),
          cdpAction: { kind: 'sync', ok: false, status: 'stale_confirmation', error: 'stale_confirmation', message: '旧状态冲突' },
        };
      },
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
    const recoverBtn = findButtons(dockRoot.getTree(), lang === 'zh' ? '找回回复' : 'Recover reply')[0];
    assert.ok(recoverBtn, 'Collapsed recoverable strip should offer Recover reply button');
    recoverBtn.props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    const text = textOf(dockRoot.getTree());
    assert.ok(text.includes(expected), `Expected ${expected} for ${mode}/${lang}: ${text}`);
    if (lang === 'en') assert.ok(!CJK_RE.test(text), `EN stale_confirmation leaked CJK: ${text}`);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }
});

test('Review fix ④: syncToken is passed on mutation modes, disarms stale confirmations on token change, and queuedInput renders bilingual guidance', async () => {
  const sid = 'sess-token';
  const baseState = makeBaseState(sid, {
    syncStatus: 'diverged',
    diverged: true,
    syncToken: 'batch-1',
    queuedInput: true,
    divergence: { dshAheadCount: 1, webAheadCount: 2 },
  });

  const h = createHarness({
    lang: 'en',
    initialState: baseState,
    syncHandler: async (req) => ({
      ...makeBaseState(sid, { syncStatus: 'in_sync' }),
      cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: 'merged', pulledCount: 2 },
    }),
  });
  const { dockRoot } = await mountDock(h, sid, { expanded: true });

  // Queued input guidance shown in EN
  assert.match(textOf(dockRoot.getTree()), /Queued input pending.*will not auto-send/i);

  // Arm merge with batch-1
  findButtons(dockRoot.getTree(), 'Append web fork')[0].props.onClick();
  dockRoot.rerender();
  assert.ok(findButtons(dockRoot.getTree(), 'Confirm append fork?')[0]);

  // Same syncStatus ('diverged') but new syncToken ('batch-2') -> MUST disarm confirmation
  h.setState(makeBaseState(sid, {
    syncStatus: 'diverged',
    diverged: true,
    syncToken: 'batch-2',
    queuedInput: true,
    divergence: { dshAheadCount: 2, webAheadCount: 3 },
  }));
  // Trigger refresh via Refresh button on Sessions tab? No, invoke store refresh via re-render + RPC
  findButtons(dockRoot.getTree(), 'Refresh models')[0].props.onClick();
  await h.flushMicrotasks();
  dockRoot.rerender();

  assert.equal(findButtons(dockRoot.getTree(), 'Confirm append fork?').length, 0, 'Token change must disarm pending confirmation');
  findButtons(dockRoot.getTree(), 'Append web fork')[0].props.onClick();
  dockRoot.rerender();
  findButtons(dockRoot.getTree(), 'Confirm append fork?')[0].props.onClick();
  await h.flushMicrotasks();
  assert.deepEqual(
    h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
    [{ sessionId: sid, mode: 'merge', syncToken: 'batch-2' }],
  );

  // accept_revision applies in one click and carries syncToken when present
  {
    const sh = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'history_edited', syncToken: 'rev-9', revisionCount: 2 }),
    });
    const { dockRoot: sr } = await mountDock(sh, sid, { expanded: true });
    findButtons(sr.getTree(), 'Confirm update')[0].props.onClick();
    await sh.flushMicrotasks();
    assert.deepEqual(
      sh.plain(sh.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'accept_revision', syncToken: 'rev-9' }],
    );
    sr.unmount();
    sh.dispose();
  }
  // rebind_fresh still uses two-step confirmation
  {
    const sh = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, { syncStatus: 'diverged', syncToken: 'div-7', diverged: true }),
    });
    const { dockRoot: sr } = await mountDock(sh, sid, { expanded: true });
    findButtons(sr.getTree(), 'New binding')[0].props.onClick();
    sr.rerender();
    findButtons(sr.getTree(), 'Confirm new binding?')[0].props.onClick();
    await sh.flushMicrotasks();
    assert.deepEqual(
      sh.plain(sh.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'rebind_fresh', syncToken: 'div-7' }],
    );
    sr.unmount();
    sh.dispose();
  }

  dockRoot.unmount();
  h.dispose();
});

test('Review fix ⑤: diverged with ok:false never reports Action failed, CSS supports scrollable panel & narrow wrapping', async () => {
  const sid = 'sess-div-warn';
  const h = createHarness({
    lang: 'en',
    initialState: makeBaseState(sid, { syncStatus: 'in_sync' }),
    syncHandler: async (req) => ({
      ...makeBaseState(sid, { syncStatus: 'diverged', diverged: true, divergence: { dshAheadCount: 1, webAheadCount: 1 } }),
      cdpAction: { kind: 'sync', ok: false, mode: req.mode, status: 'diverged', diverged: true, message: '分叉冲突' },
    }),
  });
  const { dockRoot } = await mountDock(h, sid, { expanded: true });
  findButtons(dockRoot.getTree(), 'Sync web chat')[0].props.onClick();
  await h.flushMicrotasks();
  dockRoot.rerender();
  const text = textOf(dockRoot.getTree());
  assert.doesNotMatch(text, /Action failed/);
  assert.match(text, /diverged/i);
  assert.ok(!CJK_RE.test(text));

  // Check panel max-height + scroll and narrow-screen button wrapping CSS
  const clientSrc = fs.readFileSync(CLIENT_JS_PATH, 'utf8');
  const css = clientSrc.match(/const WIDGET_CSS = `([\s\S]*?)`;/)[1];
  assert.match(css, /\.lmcp-panel\s*\{[^}]*max-height:\s*min\(60vh,\s*480px\)/);
  assert.match(css, /\.lmcp-panel\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.lmcp-diverge-actions \.lmcp-btn[\s\S]*?white-space:\s*normal/);
  assert.match(css, /@media \(max-width:\s*520px\)/);

  dockRoot.unmount();
  h.dispose();
});

test('Detached compact status row replaces duplicate alerts across phases in zh/en and isolates unverified activity', async () => {
  const sid = 'sess-detached';

  // working with named running tool + unverified count in zh and en
  for (const lang of ['zh', 'en']) {
    const h = createHarness({
      lang,
      initialState: makeBaseState(sid, {
        syncStatus: 'delivery_unknown',
        syncToken: 'det-tok-1',
        canRecoverReply: false,
        detached: {
          phase: 'working',
          receiving: false,
          running: 1,
          tool: 'pwsh',
          count: 1,
          failed: 0,
          unverified: 2,
        },
      }),
    });
    const { headerRoot, dockRoot } = await mountDock(h, sid, { expanded: false });
    const text = textOf(dockRoot.getTree());
    const headerBtn = collectNodes(headerRoot.getTree()).find((n) => n.tag === 'button');
    assert.ok(headerBtn);

    if (lang === 'zh') {
      assert.match(text, /网页仍在工作 · 正在执行 pwsh/);
      assert.match(text, /另有 2 项未核实活动/);
      assert.ok(findButtons(dockRoot.getTree(), '重新接收')[0]);
      assert.ok(findButtons(dockRoot.getTree(), '打开网页')[0]);
      assert.equal(findButtons(dockRoot.getTree(), /解锁/).length, 0);
      assert.match(headerBtn.props['aria-label'], /网页仍在工作/);
    } else {
      assert.match(text, /Web still working · Running pwsh/);
      assert.match(text, /Unverified calls · 2/);
      assert.ok(findButtons(dockRoot.getTree(), 'Resume receiving')[0]);
      assert.ok(findButtons(dockRoot.getTree(), 'Open web')[0]);
      assert.equal(findButtons(dockRoot.getTree(), /Unlock/).length, 0);
      assert.ok(!CJK_RE.test(text), `EN detached leaked CJK: ${text}`);
      assert.ok(!CJK_RE.test(headerBtn.props['aria-label']), `EN header leaked CJK: ${headerBtn.props['aria-label']}`);
    }
    const unv = collectNodes(dockRoot.getTree()).find((n) => n.props?.['data-detached-unverified'] === '2');
    assert.ok(unv, 'Unverified activity badge must be rendered separately');
    assert.match(unv.props.title, lang === 'zh' ? /来源未核实/ : /unverified/i);

    // Header dot should be busy for working
    const dot = collectNodes(headerRoot.getTree()).find((n) => typeof n.props?.className === 'string' && n.props.className.startsWith('lmcp-header-dot'));
    assert.match(dot.props.className, /\bbusy\b/);

    assert.equal(findButtons(dockRoot.getTree(), /pwsh/).length, 0, 'Status text belongs to the row disclosure');
    getDisclosure(dockRoot).props.onClick();
    dockRoot.rerender();
    assert.equal(h.rpcCalls.filter(c => c.method === 'getCdpActivity').length, 0);
    const toolButton = findButtons(dockRoot.getTree(), lang === 'zh' ? '工具详情' : 'Tool details')[0];
    assert.equal(toolButton.props['aria-haspopup'], 'dialog');
    toolButton.props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.ok(collectNodes(dockRoot.getTree()).some(n => n.props?.role === 'dialog'));
    assert.equal(h.rpcCalls.filter(c => c.method === 'syncCdpSession').length, 0);
    assert.equal(h.rpcCalls.filter(c => c.method === 'getCdpActivity').length, 1);

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // working with multiple tools running & receiving:true -> shows View progress, no duplicate Resume
  {
    const h = createHarness({
      lang: 'zh',
      initialState: makeBaseState(sid, {
        syncStatus: 'interrupted',
        syncToken: 'det-tok-2',
        detached: { phase: 'working', receiving: true, running: 3, count: 4, failed: 0 },
      }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: true });
    const rows = collectNodes(dockRoot.getTree()).filter((n) => n.props?.['data-detached-phase'] === 'working');
    assert.equal(rows.length, 1, 'Expanded dock must render only ONE detached status row');
    const text = textOf(dockRoot.getTree());
    assert.match(text, /正在接收回复 · 3 个工具执行中/);
    assert.ok(findButtons(dockRoot.getTree(), '查看接收进展')[0]);
    assert.equal(findButtons(dockRoot.getTree(), '重新接收').length, 0);
    assert.doesNotMatch(text, /上次同步或回复被中断/);
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // Ready: tool details live inside the panel. The summary keeps recovery and Open web.
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {
        syncStatus: 'delivery_unknown',
        syncToken: 'det-tok-ready',
        canRecoverReply: true,
        detached: { phase: 'ready', receiving: false, running: 0, count: 2, failed: 1 },
      }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
    const text = textOf(dockRoot.getTree());
    assert.match(text, /Reply ready · Tool calls · 2 · 1 failed/);
    assert.ok(findButtons(dockRoot.getTree(), 'Recover reply')[0]);
    assert.equal(findButtons(dockRoot.getTree(), /Tool calls|Tool details/).length, 0);
    assert.ok(findButtons(dockRoot.getTree(), 'Open web')[0]);
    getDisclosure(dockRoot).props.onClick();
    dockRoot.rerender();
    assert.equal(findButtons(dockRoot.getTree(), 'Tool details').length, 1);
    assert.ok(!CJK_RE.test(text));
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // unknown -> keeps safe manual Recheck + Open web + collapsed <details> fallback in expanded view
  {
    const h = createHarness({
      lang: 'en',
      initialState: makeBaseState(sid, {
        syncStatus: 'delivery_unknown',
        syncToken: 'det-tok-unk',
        canRecoverReply: false,
        detached: { phase: 'unknown', receiving: false, running: 0, count: 0, failed: 0 },
      }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: true });
    const text = textOf(dockRoot.getTree());
    assert.match(text, /Web status uncertain/);
    assert.ok(findButtons(dockRoot.getTree(), 'Recheck')[0]);
    assert.ok(findButtons(dockRoot.getTree(), 'Open web')[0]);
    const detailsEl = collectNodes(dockRoot.getTree()).find((n) => n.tag === 'details' && n.props?.className === 'lmcp-detached-more');
    assert.ok(detailsEl, 'unknown phase should keep legacy unlock/rebind inside collapsed <details>');
    assert.ok(findButtons(detailsEl, 'Unlock & resend')[0] || findButtons(detailsEl, /Unlock|resend|New binding/i)[0]);
    assert.ok(!CJK_RE.test(text));
    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // CSS narrow-screen coverage for detached row, modal, and activity items
  const clientSrc = fs.readFileSync(CLIENT_JS_PATH, 'utf8');
  const css = clientSrc.match(/const WIDGET_CSS = `([\s\S]*?)`;/)[1];
  assert.match(css, /\.lmcp-detached-row/);
  assert.match(css, /\.lmcp-modal-dialog\s*\{[^}]*width:\s*min\(640px,\s*calc\(100vw - 24px\)\)/);
  assert.match(css, /@media \(max-width:\s*520px\)[\s\S]*?\.lmcp-detached-row/);
  assert.match(css, /@media \(max-width:\s*520px\)[\s\S]*?\.lmcp-activity-item/);
  assert.match(css, /@media \(max-width:\s*520px\)[\s\S]*?\.lmcp-modal-dialog/);
});

test('Detached resume/pause modal polls getCdpActivity without overlap, guards session/token races, handles Escape and ready recovery', async () => {
  const sid = 'sess-det-modal';
  const base = makeBaseState(sid, {
    syncStatus: 'delivery_unknown',
    syncToken: 'tok-m1',
    canRecoverReply: true,
    detached: { phase: 'working', receiving: false, running: 1, tool: 'pwsh', count: 1, failed: 0, unverified: 1 },
  });

  // 1. Resume -> opens modal -> non-overlapping 1.5s polling -> chronological calls -> pause stops polling -> Escape closes
  {
    const activityResolvers = [];
    const h = createHarness({
      lang: 'en',
      initialState: base,
      syncHandler: async (req) => {
        if (req.mode === 'resume_reply') {
          return {
            ...makeBaseState(sid, {
              syncStatus: 'delivery_unknown',
              syncToken: 'tok-m1',
              canRecoverReply: true,
              detached: { phase: 'working', receiving: true, running: 1, tool: 'pwsh', count: 1, failed: 0, unverified: 1 },
            }),
            cdpAction: { kind: 'sync', ok: true, mode: 'resume_reply', status: 'reply_receiving', replyText: 'should-not-broadcast' },
          };
        }
        if (req.mode === 'pause_reply') {
          return {
            ...makeBaseState(sid, {
              syncStatus: 'delivery_unknown',
              syncToken: 'tok-m1',
              detached: { phase: 'working', receiving: false, running: 1, tool: 'pwsh', count: 1, failed: 0, unverified: 1 },
            }),
            cdpAction: { kind: 'sync', ok: true, mode: 'pause_reply', status: 'reply_paused' },
          };
        }
        if (req.mode === 'recover_reply') {
          return {
            ...makeBaseState(sid, { syncStatus: 'in_sync' }),
            cdpAction: { kind: 'sync', ok: true, mode: 'recover_reply', status: 'reply_recovered' },
          };
        }
        return base;
      },
      activityHandler: () => new Promise((resolve) => {
        activityResolvers.push(resolve);
      }),
    });

    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
    findButtons(dockRoot.getTree(), 'Resume receiving')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();

    assert.deepEqual(
      h.plain(h.rpcCalls.filter((c) => c.method === 'syncCdpSession').map((c) => c.req)),
      [{ sessionId: sid, mode: 'resume_reply', syncToken: 'tok-m1' }],
    );
    const dialog = collectNodes(dockRoot.getTree()).find((n) => n.props?.role === 'dialog' && n.props?.['aria-modal'] === 'true');
    assert.ok(dialog, 'Modal dialog must open after reply_receiving');
    assert.equal(h.rpcCalls.filter((c) => c.method === 'getCdpActivity').length, 1);
    assert.equal(
      h.scheduledTimeouts.filter((t) => !t.cleared && t.ms === 1500).length,
      0,
      'Must NOT schedule next poll while request is still in flight',
    );
    assert.doesNotMatch(textOf(dockRoot.getTree()), /should-not-broadcast/, 'Private replyText in syncCdpSession response must not leak');

    // Resolve first activity call with out-of-order startedAt to confirm chronological sorting
    activityResolvers[0]({
      ok: true,
      phase: 'working',
      receiving: true,
      replyText: 'Streaming answer...',
      calls: [
        { id: 'c2', name: 'edit', status: 'running', startedAt: 1700000010000 },
        { id: 'c1', name: 'read', status: 'success', startedAt: 1700000002000, durationMs: 320 },
      ],
      truncated: 3,
    });
    await h.flushMicrotasks();
    dockRoot.rerender();

    const modalText = textOf(dockRoot.getTree());
    assert.match(modalText, /Streaming answer\.\.\./);
    assert.match(modalText, /Earlier records omitted · 3/);
    const callNames = collectNodes(dockRoot.getTree())
      .filter((n) => n.props?.className === 'lmcp-activity-name')
      .map((n) => textOf(n));
    assert.deepEqual(callNames, ['read', 'edit']);
    assert.ok(!CJK_RE.test(modalText));

    const pollTimer = h.scheduledTimeouts.find((t) => !t.cleared && t.ms === 1500);
    assert.ok(pollTimer, 'Must schedule next 1500ms poll after first settles');

    // Fire next poll -> resolves as ready -> stops polling & shows Recover reply
    pollTimer.cleared = true;
    pollTimer.fn();
    await h.flushMicrotasks();
    assert.equal(h.rpcCalls.filter((c) => c.method === 'getCdpActivity').length, 2);
    activityResolvers[1]({
      ok: true,
      phase: 'ready',
      receiving: false,
      replyText: 'stale-non-receiving-text',
      calls: [
        { id: 'c1', name: 'read', status: 'success', startedAt: 1700000002000, durationMs: 320 },
      ],
    });
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(
      h.scheduledTimeouts.filter((t) => !t.cleared && t.ms === 1500).length,
      0,
      'Polling must stop when phase becomes ready',
    );
    assert.doesNotMatch(textOf(dockRoot.getTree()), /stale-non-receiving-text/, 'replyText must only display while receiving');
    const dialogNow = collectNodes(dockRoot.getTree()).find((n) => n.props?.role === 'dialog');
    assert.ok(findButtons(dialogNow, 'Recover reply')[0], 'Ready modal must offer Recover reply');

    // Pressing Escape closes modal and leaves web chat untouched
    const keyListeners = Array.from(h.winListeners.get('keydown') || []);
    assert.ok(keyListeners.length > 0, 'Modal must register Escape listener');
    let prevented = false;
    keyListeners[0]({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() {} });
    dockRoot.rerender();
    assert.equal(prevented, true);
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.props?.role === 'dialog').length, 0);
    assert.equal((h.winListeners.get('keydown') || new Set()).size, 0, 'Escape listener must clean up on close');

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }

  // 2. Session switch closes modal and ignores late in-flight response; pause_reply clears timer
  {
    let resolveLate = null;
    const h = createHarness({
      lang: 'zh',
      initialState: base,
      syncHandler: async (req) => ({
        ...makeBaseState(sid, {
          syncStatus: 'delivery_unknown',
          syncToken: 'tok-m1',
          detached: { phase: 'working', receiving: req.mode === 'resume_reply', running: 1, tool: 'pwsh', count: 1, failed: 0 },
        }),
        cdpAction: { kind: 'sync', ok: true, mode: req.mode, status: req.mode === 'resume_reply' ? 'reply_receiving' : 'reply_paused' },
      }),
      activityHandler: () => new Promise((resolve) => { resolveLate = resolve; }),
    });
    const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
    findButtons(dockRoot.getTree(), '重新接收')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.ok(collectNodes(dockRoot.getTree()).find((n) => n.props?.role === 'dialog'));

    // Pause receiving inside modal
    findButtons(dockRoot.getTree(), '暂停接收')[0].props.onClick();
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(
      h.rpcCalls.filter((c) => c.method === 'syncCdpSession' && c.req.mode === 'pause_reply').length,
      1,
    );
    assert.equal(h.scheduledTimeouts.filter((t) => !t.cleared && t.ms === 1500).length, 0);

    // Switch session while request was in flight
    dockRoot.render(makeSlotProps('other-session'));
    resolveLate({ ok: true, phase: 'working', receiving: true, replyText: 'SECRET-SESSION-DATA', calls: [] });
    await h.flushMicrotasks();
    dockRoot.rerender();
    assert.equal(collectNodes(dockRoot.getTree()).filter((n) => n.props?.role === 'dialog').length, 0);
    assert.doesNotMatch(textOf(dockRoot.getTree()), /SECRET-SESSION-DATA/);

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }
});

test('a ready reply with no safe insertion point remains preview-only even with a valid token', async () => {
  const sid = 'preview';
  const state = receiving => makeBaseState(sid, { syncStatus: 'interrupted', syncToken: 'cur', canRecoverReply: false,
    detached: { phase: 'ready', receiving, count: 0, running: 0 } });
  const h = createHarness({ lang: 'zh', initialState: state(false),
    syncHandler: async req => ({ ...state(true), cdpAction: { kind: 'sync', mode: req.mode, ok: true, status: 'reply_receiving' } }),
    activityHandler: async () => ({ ok: true, phase: 'ready', receiving: true, replyText: 'safe preview' }) });
  const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
  findButtons(dockRoot.getTree(), '预览回复')[0].props.onClick();
  await h.flushMicrotasks();
  dockRoot.rerender();
  assert.match(textOf(dockRoot.getTree()), /正在等待网页输出正文/);
  await h.flushMicrotasks();
  dockRoot.rerender();
  assert.match(textOf(dockRoot.getTree()), /仅供预览/);
  assert.match(textOf(dockRoot.getTree()), /safe preview/);
  assert.equal(findButtons(dockRoot.getTree(), '找回回复').length, 0);
  assert.deepEqual(h.rpcCalls.filter(c => c.method === 'syncCdpSession').map(c => c.req.mode), ['resume_reply']);
  headerRoot.unmount();
  dockRoot.unmount();
  h.dispose();
});

test('conversation.chat.turnTail matches by seq, stays collapsed without extra getState/timers, and lazily loads calls', async () => {
  const sid = 'sess-turn-tail';
  const state = makeBaseState(sid, {
    syncStatus: 'in_sync',
    recoveredTools: [
      { id: 'rec-1', seq: 42, turn: 3, assistantMessageId: 'msg-42', count: 2, failed: 1 },
    ],
  });

  const activityCalls = [];
  let pendingResolve = null;
  let shouldFail = false;

  const h = createHarness({
    lang: 'en',
    initialState: state,
    activityHandler: (req) => {
      activityCalls.push(req);
      if (shouldFail) return Promise.reject(new Error('网络错误'));
      if (pendingResolve === 'defer') {
        return new Promise((resolve) => { pendingResolve = resolve; });
      }
      return Promise.resolve({
        ok: true,
        phase: 'ready',
        receiving: false,
        calls: [
          { id: 't2', name: 'pwsh', status: 'failed', startedAt: 1700000020000, durationMs: 2400 },
          { id: 't1', name: 'grep', status: 'success', startedAt: 1700000005000, durationMs: 120 },
        ],
        truncated: 1,
      });
    },
  });

  // Mount header + dock once to populate shared bridgeStore
  const { dockRoot, headerRoot } = await mountDock(h, sid, { expanded: false });
  const getStateCountBefore = h.rpcCalls.filter((c) => c.method === 'getState').length;
  const activeTimersBefore = h.scheduledTimeouts.filter((t) => !t.cleared).length;

  const { Comp: TurnTailComp } = h.registeredSlots.get('conversation.chat.turnTail');
  assert.ok(TurnTailComp, 'conversation.chat.turnTail slot must be registered');

  const tailUnmatched1 = h.createRoot(TurnTailComp);
  const tailUnmatched2 = h.createRoot(TurnTailComp);
  const tailMatched = h.createRoot(TurnTailComp);

  tailUnmatched1.render({ sessionId: sid, turn: { turn: 1 }, seq: 10 });
  tailUnmatched2.render({ sessionId: sid, turn: { turn: 2 }, seq: 25 });
  tailMatched.render({ sessionId: sid, turn: { turn: 3 }, seq: 42 });
  await h.flushMicrotasks();

  // Zero extra getState calls, zero extra timers, zero getCdpActivity before expand!
  assert.equal(h.rpcCalls.filter((c) => c.method === 'getState').length, getStateCountBefore);
  assert.equal(h.scheduledTimeouts.filter((t) => !t.cleared).length, activeTimersBefore);
  assert.equal(activityCalls.length, 0);

  assert.equal(tailUnmatched1.getTree(), null);
  assert.equal(tailUnmatched2.getTree(), null);

  const toggleBtn = findButtons(tailMatched.getTree(), /Tool calls during interruption · 2 · 1 failed/)[0];
  assert.ok(toggleBtn, 'Matched turnTail must render collapsed toggle with count & failed');
  assert.equal(toggleBtn.props['aria-expanded'], 'false');
  assert.ok(!CJK_RE.test(textOf(tailMatched.getTree())));

  // First expand -> triggers getCdpActivity({ sessionId, id }) and shows sorted calls
  toggleBtn.props.onClick();
  await h.flushMicrotasks();
  tailMatched.rerender();

  assert.deepEqual(h.plain(activityCalls), [{ sessionId: sid, id: 'rec-1' }]);
  const names = collectNodes(tailMatched.getTree())
    .filter((n) => n.props?.className === 'lmcp-activity-name')
    .map((n) => textOf(n));
  assert.deepEqual(names, ['grep', 'pwsh']);
  assert.match(textOf(tailMatched.getTree()), /Earlier records omitted · 1/);
  assert.ok(!CJK_RE.test(textOf(tailMatched.getTree())));

  // Collapse & re-expand -> reuses cached calls (no duplicate RPC)
  findButtons(tailMatched.getTree(), /Tool calls during interruption/)[0].props.onClick();
  tailMatched.rerender();
  findButtons(tailMatched.getTree(), /Tool calls during interruption/)[0].props.onClick();
  await h.flushMicrotasks();
  tailMatched.rerender();
  assert.equal(activityCalls.length, 1);

  // Escape inside panel collapses it
  const panel = collectNodes(tailMatched.getTree()).find((n) => n.props?.role === 'region');
  assert.ok(panel);
  panel.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  tailMatched.rerender();
  assert.equal(findButtons(tailMatched.getTree(), /Tool calls during interruption/)[0].props['aria-expanded'], 'false');

  // Error -> localized fallback (no CJK leak in EN) + Retry button works
  shouldFail = true;
  const tailErr = h.createRoot(TurnTailComp);
  tailErr.render({ sessionId: sid, turn: { turn: 3 }, seq: 42 });
  findButtons(tailErr.getTree(), /Tool calls during interruption/)[0].props.onClick();
  await h.flushMicrotasks();
  tailErr.rerender();
  const errText = textOf(tailErr.getTree());
  assert.ok(!CJK_RE.test(errText), `EN turnTail error leaked CJK: ${errText}`);
  shouldFail = false;
  findButtons(tailErr.getTree(), 'Retry')[0].props.onClick();
  await h.flushMicrotasks();
  tailErr.rerender();
  assert.match(textOf(tailErr.getTree()), /grep/);

  tailErr.unmount();
  tailUnmatched1.unmount();
  tailUnmatched2.unmount();
  tailMatched.unmount();
  headerRoot.unmount();
  dockRoot.unmount();
  h.dispose();
});

test('Client architecture cleanup: 12 active RPC methods only and dead manual-session locale keys removed', async () => {
  const clientSrc = fs.readFileSync(CLIENT_JS_PATH, 'utf8');
  const match = clientSrc.match(/const BRIDGE_RPC_METHODS = (\[[\s\S]*?\]);/);
  assert.ok(match);
  const clientMethods = JSON.parse(JSON.stringify(vm.runInNewContext(`(${match[1]})`, {})));
  assert.deepEqual(clientMethods, [
    ['getState', false],
    ['getToken', false],
    ['rotateToken', false],
    ['clearRecentCalls', false],
    ['launchCdpBrowser', false],
    ['refreshCdpModels', true],
    ['focusCdpTab', true],
    ['unbindCdpSession', true],
    ['setAuxRouting', true],
    ['syncCdpSession', true],
    ['getCdpActivity', true],
    ['updateSettings', true],
  ]);
  const methodNames = new Set(clientMethods.map(([name]) => name));
  for (const removed of [
    'exposeSession',
    'removeSession',
    'setDefaultSession',
    'renameSessionAlias',
    'clearExposed',
    'bindSession',
    'unbind',
  ]) {
    assert.equal(methodNames.has(removed), false, `deprecated RPC ${removed} must not remain in client.js`);
  }

  const h = createHarness({ lang: 'en', initialState: makeBaseState('s-clean') });
  for (const deadKey of [
    'clearAll',
    'confirmClear',
    'exposeCurrentSession',
    'exposedCurrentNotice',
    'setAsDefault',
    'setDefaultNotice',
    'remove',
    'removeNotice',
    'clearExposedNotice',
  ]) {
    assert.equal(Object.hasOwn(h.registeredDicts.zh, deadKey), false, `zh dead key ${deadKey} should be removed`);
    assert.equal(Object.hasOwn(h.registeredDicts.en, deadKey), false, `en dead key ${deadKey} should be removed`);
  }
  assert.deepEqual(Object.keys(h.registeredDicts.zh).sort(), Object.keys(h.registeredDicts.en).sort());
  h.dispose();
});

test('Shared Header and Dock summary status priority preserves exact scoping and ordering', async () => {
  const sid = 'sess-status-parity';
  const cases = [
    {
      name: 'unavailable beats detached and login',
      binding: {
        syncStatus: 'unavailable',
        detached: { phase: 'working', runningTools: 1 },
        responseWait: { id: 'w1', stage: 'waiting', startedAt: Date.now() - 1000 },
      },
      extraState: { browserStatus: 'needs_login', activeTurnSessionIds: [sid] },
      headerDot: 'lmcp-header-dot err',
      dockDot: 'lmcp-dot err',
      headerRe: /Web chat unavailable/,
      dockRe: /Web chat unavailable/,
    },
    {
      name: 'detached beats attention and wait',
      binding: {
        syncStatus: 'diverged',
        detached: { phase: 'stalled' },
        responseWait: { id: 'w2', stage: 'generating', startedAt: Date.now() - 1000 },
      },
      extraState: { browserStatus: 'needs_login' },
      headerDot: 'lmcp-header-dot warn',
      dockDot: 'lmcp-dot warn',
      headerRe: /Web stalled/,
      dockRe: /Demo Chat/,
    },
    {
      name: 'browserBusyHere beats needs_login in Dock while Header scopes login to Gemini model',
      binding: { syncStatus: 'in_sync' },
      extraState: { browserStatus: 'needs_login', activeTurnSessionIds: [sid] },
      headerDot: 'lmcp-header-dot warn',
      dockDot: 'lmcp-dot pulse',
      headerRe: /Waiting for Gemini sign-in/,
      dockRe: /Generating on web/,
    },
    {
      name: 'non-Gemini model skips Header login dot while keeping native linked text when connected',
      binding: { syncStatus: 'in_sync' },
      extraState: { browserStatus: 'needs_login' },
      provider: 'other-provider',
      headerDot: 'lmcp-header-dot',
      dockDot: 'lmcp-dot warn',
      headerRe: /Web chat still linked/,
      dockRe: /Sign in to Google \/ Gemini/,
    },
  ];

  for (const tc of cases) {
    const base = makeBaseState(sid, tc.binding);
    base.cdp.browserStatus = tc.extraState.browserStatus || base.cdp.browserStatus;
    if (tc.extraState.activeTurnSessionIds) {
      base.cdp.browserInfo = { ...(base.cdp.browserInfo || {}), activeTurnSessionIds: tc.extraState.activeTurnSessionIds };
    }
    const h = createHarness({ lang: 'en', initialState: base });
    const provider = tc.provider || 'gemini-web-cdp';
    const props = makeSlotProps(sid, provider);
    const { Comp: HeaderComp } = h.registeredSlots.get('conversation.session.header.utilities');
    const { Comp: DockComp } = h.registeredSlots.get('conversation.input.dock');
    const headerRoot = h.createRoot(HeaderComp);
    const dockRoot = h.createRoot(DockComp);
    headerRoot.render(props);
    dockRoot.render(props);
    await h.flushMicrotasks();
    headerRoot.rerender();
    dockRoot.rerender();

    if (!h.getDockOpenStorage(sid)) {
      getHeaderButton(headerRoot).props.onClick();
      headerRoot.rerender();
      dockRoot.rerender();
    }

    const headerBtn = getHeaderButton(headerRoot);
    const headerDot = collectNodes(headerBtn).find((n) => n.props?.className?.startsWith('lmcp-header-dot'));
    assert.equal(headerDot?.props.className, tc.headerDot, tc.name);
    assert.match(headerBtn.props['aria-label'], tc.headerRe, tc.name);

    const dockSummary = collectNodes(dockRoot.getTree()).find((n) => n.props?.className?.includes('lmcp-dock-bar'));
    const dockDot = collectNodes(dockSummary).find((n) => n.props?.className?.startsWith('lmcp-dot'));
    assert.equal(dockDot?.props.className, tc.dockDot, tc.name);
    assert.match(textOf(dockSummary), tc.dockRe, tc.name);

    headerRoot.unmount();
    dockRoot.unmount();
    h.dispose();
  }
});

test('useDockSyncCommands ignores stale reply_preview responses after switching sessions', async () => {
  const sidA = 'sess-race-a';
  const sidB = 'sess-race-b';
  let resolveSync;
  const state = makeBaseState(sidA, {
    syncStatus: 'delivery_unknown',
    syncToken: 'tok-a',
    canRecoverReply: true,
  });
  state.cdp.bindings[sidB] = {
    chatUrl: 'https://gemini.google.com/app/chat-b',
    title: 'Other Chat',
    alias: 'chat-b',
    syncStatus: 'in_sync',
    syncToken: 'tok-b',
    webTurnCount: 1,
  };
  const h = createHarness({
    lang: 'en',
    initialState: state,
    syncHandler: () => new Promise((resolve) => { resolveSync = resolve; }),
  });
  const { dockRoot, headerRoot, props } = await mountDock(h, sidA, { expanded: true });

  findButtons(dockRoot.getTree(), 'Recover reply')[0].props.onClick();
  assert.ok(resolveSync, 'syncCdpSession should be in flight');

  // Switch to session B before session A's reply_preview resolves
  const propsB = { ...props, sessionId: sidB };
  dockRoot.render(propsB);
  await h.flushMicrotasks();
  dockRoot.rerender();

  resolveSync({
    ...state,
    cdpAction: { kind: 'sync', ok: true, mode: 'recover_reply', status: 'reply_preview', replyText: 'STALE_REPLY_FROM_A' },
  });
  await h.flushMicrotasks();
  dockRoot.rerender();

  assert.doesNotMatch(textOf(dockRoot.getTree()), /STALE_REPLY_FROM_A/);
  assert.equal(collectNodes(dockRoot.getTree()).some((n) => n.props?.className === 'lmcp-reply-preview'), false);

  headerRoot.unmount();
  dockRoot.unmount();
  h.dispose();
});
