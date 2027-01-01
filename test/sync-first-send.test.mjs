import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createGeminiBindingStore, createGeminiCdpLlmAdapter, GEMINI_CDP_PROVIDER_ID, selectMatchingGeminiTab } from '../dsh-plugin/gemini-cdp-llm.js';
import { extractGeminiChatId } from '../dsh-plugin/chat-identity.js';
import { createAdmissionGate } from '../dsh-plugin/host/admission.js';

const blank = 'https://gemini.google.com/app';

// Run the actual detached navigation observer against a per-document event
// target. Only the history slot and per-tab session storage survive a reload.
function loadDocument(p, type = 'navigate', entry = p.id) {
  const win = new EventTarget();
  const timing = { type, name: p.url };
  const timeOrigin = p.documentId;
  const navigation = new EventTarget();
  navigation.currentEntry = { key: entry };
  navigation.entries = () => [navigation.currentEntry];
  win.navigation = navigation;
  win.location = { href: p.url };
  win.performance = { timeOrigin, now: () => Date.now() - timeOrigin, getEntriesByType: k => k === 'navigation' ? [timing] : [] };
  win.sessionStorage = { getItem: k => p.storage.get(k) ?? null, setItem: (k, v) => p.storage.set(k, v), removeItem: k => p.storage.delete(k) };
  p.win = win;
}

function navigate(p, url, { type = 'push', committedOnly = false } = {}) {
  const nav = p.win.navigation;
  if (!committedOnly) nav?.dispatchEvent(Object.assign(new Event('navigate'), { navigationType: type, destination: { url } }));
  p.url = p.win.location.href = url;
  if (nav && type === 'push') nav.currentEntry = { key: `new-${nav.currentEntry.key}` };
  nav?.dispatchEvent(new Event('currententrychange'));
}

function reload(p, { type = 'reload', entry = p.win.navigation.currentEntry.key, persisted = false } = {}) {
  p.documentId = Date.now();
  p.win.navigation.dispatchEvent(Object.assign(new Event('navigate'), { navigationType: type, destination: { url: p.url } }));
  p.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
  loadDocument(p, type, entry);
}

// A page can accept keystrokes well before its model control is interactive.
// Only the browser is simulated. Exercise the real picker, submission and journal.
function browser(t, { ws = false, browserEndpoint = true, onCreate, onWaiting, onProbe, onClose, dropReply, isTabSessionBusy, useDefaults = false, readyTimeoutMs = 180, modelMenuTimeoutMs = 35 } = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  const runtime = { cdpUrl: ws ? 'ws://127.0.0.1:9333/devtools/browser/one' : 'http://127.0.0.1:9333' };
  const tabs = [], sent = [], inputs = [], checks = [], closed = [], focused = [];
  const loaded = [], forcedReloads = [];
  const prompts = new Map();
  let sequence = 0;
  function create(url) {
    const id = `page-${++sequence}`;
    const page = { id, targetId: id, type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:9333/devtools/page/${id}`,
      documentId: Date.now(), storage: new Map(), ready: false, menu: false, opens: 0, typed: '', baseline: {}, prompt: prompts.get(url)?.at(-1) };
    loadDocument(page);
    tabs.push(page);
    if (sequence > 1) onCreate?.(page);
    return page;
  }
  function close(id) {
    const i = tabs.findIndex(tab => tab.id === id);
    if (i < 0 || tabs[i].refuseClose) return false;
    closed.push(id);
    tabs.splice(i, 1);
    return true;
  }
  const other = create(blank);
  other.ready = true;
  const visiblePages = () => tabs.filter(p => !p.noPage);
  function activate(id) {
    focused.push(id);
    tabs.find(p => p.id === id || p.shell?.targetId === id)?.onActivate?.();
  }
  const fetchImpl = async url => {
    if (url.endsWith('/json/list')) return { ok: true, json: async () => visiblePages() };
    if (url.endsWith('/json/version')) {
      if (browserEndpoint instanceof Error) throw browserEndpoint;
      return { ok: browserEndpoint, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/one' }) };
    }
    if (url.includes('/json/activate/')) {
      activate(url.split('/').at(-1));
      return { ok: true };
    }
    if (url.includes('/json/new?')) return { ok: true, json: async () => create(decodeURIComponent(url.split('?')[1])) };
    if (url.includes('/json/close/')) {
      await onClose?.();
      return { ok: close(url.split('/').at(-1)) };
    }
    throw Error(`Unexpected request ${url}`);
  };
  function evaluate(p, x) {
    if (x.includes('function watchTab(')) {
      return vm.runInNewContext(x, { window: p.win, performance: p.win.performance, URL });
    }
    if (x.includes('ready: inputFound')) p.beforeBaseline?.();
    const base = { ok: true, href: p.url, chatId: extractGeminiChatId(p.url) };
    const questions = prompts.get(p.url) || (p.prompt ? [p.prompt] : []);
    const count = questions.length;
    const last = { lastUserId: count ? `u${count}` : '', lastUserText: p.prompt || '', userQueryCount: count };
    if (x.includes('const background =')) onProbe?.(p);
    if (x.includes('const pairNodesInDocOrder')) return { ...base, busy: false, editing: false,
      turns: p.history ?? questions.map((userText, i) => ({ containerId: `u${i + 1}`, userText, assistantText: 'ok' })) };
    if (x.includes('ready: inputFound')) return { ...base, ...last, ready: true, readyState: 'complete', responseCount: count,
      tabTaken: p.win[Symbol.for('__localmcp_tab_navigation_v1')]?.taken,
      documentId: p.documentId, busy: false, hasDraft: false, editing: false, needsLogin: false, background: true, ...p.baseline };
    if (x.includes('alreadyOpen') && x.includes('openedMenu')) {
      p.opens++;
      if (!p.ready) return { found: false };
      if (p.menu) return { found: true, alreadyOpen: true };
      if (p.opens > (p.ignoreClicks || 0)) p.menu = true;
      return { found: true, openedMenu: true };
    }
    if (x.includes('hasModelRows')) {
      const menu = { menu: p.menu, menuCount: Number(p.menu), background: p.baseline.hidden === true };
      if (!p.menu) return { ...menu, options: [] };
      if (p.skeleton) return { ...menu, hasModelRows: true, options: [] };
      return { ...menu, options: [{ label: p.label || 'Helium', selected: true }] };
    }
    if (x.includes('alreadySelected') && !x.includes('sendSels')) return { found: p.ready, alreadySelected: p.ready, currentText: 'Helium' };
    if (x.includes('at-mentions-menu-redesign-panel')) return { selected: true, text: 'LocalMCP' };
    if (x.includes('sendSels')) {
      sent.push(p.id);
      p.prompt = p.typed;
      p.typed = '';
      if (p.url === blank) navigate(p, `${blank}/chat-${p.id}`);
      prompts.set(p.url, [...questions, p.prompt]);
      return { ...base, clicked: true, selector: 'button.send-button' };
    }
    // The default polling interval installs a reader once, then calls it by key.
    if (x.includes('baselineIdSet') || x.includes('__localmcpReaderMissing')) {
      return { ...base, ...last, containerId: last.lastUserId, count, hasNew: true, busy: false, text: 'ok' };
    }
    if (x.includes('textMatches')) return { ...base, inputFound: true, textMatches: true, hasDraft: true, textLength: p.typed.length };
    return base;
  }
  class Socket extends EventTarget {
    constructor(url) { super(); this.id = url.split('/').at(-1); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    close() { this.dispatchEvent(new Event('close')); }
    send(raw) {
      const { id, method, params, sessionId } = JSON.parse(raw);
      const p = tabs.find(tab => tab.id === (sessionId || this.id));
      let result = {};
      if (method === 'Target.getTargets') {
        const shells = params.filter?.some(entry => entry.type === 'tab') ? tabs.map(t => t.shell).filter(Boolean) : [];
        result = { targetInfos: [...visiblePages(), ...shells] };
      }
      if (method === 'Target.loadTarget') {
        loaded.push(params.targetId);
        const target = tabs.find(t => t.shell?.targetId === params.targetId);
        if (!target?.onLoad) throw Error('Target.loadTarget not supported');
        target.onLoad();
      }
      if (method === 'Page.reload') forcedReloads.push(p.id);
      if (method === 'Target.createTarget') result = { targetId: create(params.url).id };
      if (method === 'Target.closeTarget') result = { success: close(params.targetId) };
      if (method === 'Target.attachToTarget') result = { sessionId: params.targetId };
      if (method === 'Target.activateTarget') activate(params.targetId);
      if (method === 'Page.bringToFront') focused.push(p.id);
      if (method === 'Page.setWebLifecycleState') {
        assert.equal(params.state, 'active');
        p.wakes = (p.wakes || 0) + 1;
        p.onThaw?.();
        if (p.stalled === 'frozen') p.stalled = false;
        if (p.stalledReply === 'frozen') p.stalledReply = false;
      }
      if (method === 'Runtime.evaluate') {
        if (p.stalled && params.expression.includes('ready: inputFound')) return;
        if (p.stalledReply && params.expression.includes('baselineIdSet')) return;
        if (params.expression.includes('baselineIdSet') && dropReply?.(p)) {
          queueMicrotask(() => this.close());
          return;
        }
        result = { result: { value: evaluate(p, params.expression) } };
        if (p.dropClickReply && params.expression.includes('sendSels')) return;
      }
      if (method === 'Input.dispatchKeyEvent' && params.key === 'Escape') p.menu = false;
      if (method === 'Input.insertText') { inputs.push(p.id); p.typed += params.text; }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
    }
  }
  function loadAdapter() {
    const adapter = createGeminiCdpLlmAdapter({ bindingStore: store, WebSocketImpl: Socket, fetchImpl, isMainRequest: () => true,
      getRuntimeSettings: () => runtime, isTabSessionBusy, stableMs: 10, maxWaitMs: 1500,
      onWebTurnsPulled() { throw Error('Unexpected import during send'); },
      ...(!useDefaults && { pollIntervalMs: 5, readyTimeoutMs, modelMenuTimeoutMs }),
      onSelectionResult(sid, _, result) {
        checks.push([sid, result.status]);
        if (result.status === 'checking') onWaiting?.(tabs.at(-1));
      } });
    t.after(async () => { await adapter.disposeAllActiveTurns(); adapter.closeBrowserConnection(); });
    return adapter;
  }
  const adapter = loadAdapter();
  async function send(sid = 'new', signal = AbortSignal.timeout(3500)) {
    let result;
    const messages = [{ id: 'q1', role: 'user', content: [{ type: 'text', text: 'test' }] }];
    if (store.get(sid)?.chatUrl) messages.push({ id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { id: 'q2', role: 'user', content: [{ type: 'text', text: 'second question' }] });
    for await (const chunk of adapter.stream({ provider: GEMINI_CDP_PROVIDER_ID, sessionId: sid, signal, model: 'web:Helium', messages })) {
      if (chunk.type === 'finish') result = chunk.reason;
    }
    return result;
  }
  return { tabs, send, sent, inputs, adapter, store, runtime, checks, create, closed, focused, loaded, forcedReloads, loadAdapter };
}

// Let the actual transport fire its timeout without waiting ten seconds for
// each missing CDP reply. The fake WebSocket itself has no open event handle.
function shortenCdpTimers(t) {
  const delay = globalThis.setTimeout;
  const keepAlive = delay(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => delay(fn, [2500, 10000].includes(ms) ? 40 : ms, ...args));
}

test('a lost CDP reply after the send click preserves the original delivery and blocks another click', async t => {
  shortenCdpTimers(t);
  const h = browser(t, { onCreate(p) { p.ready = true; }, modelMenuTimeoutMs: 150 });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  p.dropClickReply = true;
  const reason = await h.send();
  assert.equal(reason.kind, 'error');
  assert.equal(reason.failure.code, 'CDP_EVALUATE_TIMEOUT');
  assert.equal(reason.failure.retryable, false);
  const pending = h.store.get('new').pendingDelivery;
  assert.equal(pending.userMessageId, 'q2');
  assert.equal(h.adapter.getSyncState('new').syncStatus, 'delivery_unknown');
  p.dropClickReply = false;
  assert.equal((await h.send()).kind, 'error');
  assert.equal(h.store.get('new').pendingDelivery.id, pending.id);
  assert.deepEqual(h.sent, [p.id, p.id]);
  assert.equal(p.wakes, undefined);
});

test('a stalled response reader may resume once and never submits an already sent question again', async t => {
  shortenCdpTimers(t);
  for (const stall of ['frozen', 'discarded']) {
    const h = browser(t, { ws: true, onCreate(p) { p.ready = true; }, modelMenuTimeoutMs: 150 });
    assert.equal((await h.send()).kind, 'stop');
    const p = h.tabs[1];
    p.stalledReply = stall;
    const reason = await h.send();
    if (stall === 'frozen') assert.equal(reason.kind, 'stop');
    else {
      assert.equal(reason.kind, 'error');
      assert.equal(reason.failure.code, 'CDP_EVALUATE_TIMEOUT');
      assert.equal(reason.failure.retryable, false);
      assert.ok(h.store.get('new').pendingDelivery);
    }
    assert.equal(p.wakes, 1);
    assert.deepEqual(h.focused, []);
    assert.deepEqual(h.sent, [p.id, p.id]);
  }
});

test('a frozen bound tab resumes on the same target with no foreground activation or repeat submission', async t => {
  shortenCdpTimers(t);
  const h = browser(t, { ws: true, onCreate(p) { p.ready = true; }, modelMenuTimeoutMs: 150 });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  p.stalled = 'frozen';
  const result = await h.adapter.syncSessionFromWeb('new', { mode: 'preflight', signal: AbortSignal.timeout(9000) });
  assert.equal(result.status, 'in_sync');
  assert.equal(result.resumedTab, true);
  assert.equal(p.wakes, 1);
  assert.equal(h.tabs.length, 2);
  assert.deepEqual(h.focused, []);
  assert.deepEqual(h.sent, [p.id]);
  assert.equal((await h.send()).kind, 'stop');
  assert.deepEqual(h.sent, [p.id, p.id]);
});

async function boundBrowser(t, options) {
  const h = browser(t, { ...options, onCreate(p) { p.ready = true; }, modelMenuTimeoutMs: 150 });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1], original = p.id;
  const selection = { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium' };
  const queue = [];
  const agent = { id: 'new', status: 'idle', model: { current: () => selection }, wake() { assert.fail('unexpected queue wake'); },
    inbox: { nextTurn: queue, nextStep: [], splice(key, i, n, items) { this[key === 'next-turn' ? 'nextTurn' : 'nextStep'].splice(i, n, ...items); } } };
  const gate = createAdmissionGate({ bindingStore: h.store, getAgent: () => agent, adapter: h.adapter });
  t.after(() => gate.dispose());
  const prompt = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second question' }] });
  const admit = (signal = AbortSignal.timeout(7000)) => gate.admit({ agent, messages: [prompt('q2')], modelSelection: selection, step: 1, signal },
    () => h.adapter.recheckSelectionForStep('new', selection, signal));
  function discard(noPage = true) {
    p.noPage = noPage;
    p.stalled = 'discarded';
    p.parentId = `tab-${original}`;
    p.shell = { targetId: p.parentId, type: 'tab', url: p.url, subtype: 'unloaded' };
  }
  function restore(newId = false) {
    if (p.shell) delete p.shell.subtype;
    if (newId) {
      p.id = p.targetId = `${original}-restored`;
      p.webSocketDebuggerUrl = `ws://127.0.0.1:9333/devtools/page/${p.id}`;
    }
    p.stalled = p.noPage = false;
    reload(p);
  }
  return { ...h, p, original, gate, queue, prompt, admit, restore, discard };
}

for (const ws of [false, true]) {
  const link = ws ? 'browser WS' : 'HTTP';
  test(`unloaded tab over ${link} loads in the background, reconnects to its new page and admits one send`, async t => {
    shortenCdpTimers(t);
    const h = await boundBrowser(t, { ws });
    const { p, original } = h;
    h.discard();
    for (const mode of ['auto_pull', 'peek', 'pull']) assert.equal((await h.adapter.syncSessionFromWeb('new', { mode })).status, 'tab_not_open');
    assert.deepEqual(h.loaded, []);
    p.onLoad = () => {
      // The command returns before a page target or its conversation exists.
      setTimeout(() => {
        h.restore(true);
        let probes = 0;
        p.beforeBaseline = () => {
          p.baseline.readyState = ++probes < 2 ? 'loading' : 'complete';
          p.history = probes < 3 ? [] : undefined;
        };
      }, 15);
    };
    assert.equal(await h.admit(), true);
    assert.deepEqual(h.loaded, [p.parentId]);
    assert.notEqual(original, p.id);
    assert.equal((await h.send()).kind, 'stop');
    assert.deepEqual(h.sent, [original, p.id]);
    assert.equal(h.store.get('new').tabId, p.id);
    assert.equal(h.tabs.length, 2);
    assert.deepEqual(h.focused, []);
    assert.deepEqual(h.forcedReloads, []);
    assert.deepEqual(h.closed, []);
  });

  test(`stalled original page over ${link} activates once on admission, rechecks the document and sends once`, async t => {
    shortenCdpTimers(t);
    const h = await boundBrowser(t, { ws });
    const { p, original } = h;
    p.stalled = 'activate';
    const before = p.win;
    for (const mode of ['auto_pull', 'peek', 'pull']) assert.equal((await h.adapter.syncSessionFromWeb('new', { mode })).status, 'tab_unresponsive');
    assert.deepEqual(h.focused, []);
    p.onActivate = () => h.restore();
    assert.equal(await h.admit(), true);
    assert.notEqual(p.win, before);
    assert.deepEqual(h.focused, [original]);
    assert.equal((await h.send()).kind, 'stop');
    assert.deepEqual(h.sent, [original, original]);
    assert.deepEqual(h.forcedReloads, []);
    assert.equal(h.tabs.length, 2);
  });
}

test('an unloaded tab with a stale page target can load without foreground activation', async t => {
  shortenCdpTimers(t);
  const h = await boundBrowser(t, { ws: true });
  h.discard(false);
  h.p.onLoad = () => h.restore(true);
  const result = await h.adapter.syncSessionFromWeb('new', { mode: 'preflight' });
  assert.equal(result.status, 'in_sync');
  assert.equal(result.resumedTab, true);
  assert.deepEqual(h.loaded, [h.p.parentId]);
  assert.deepEqual(h.focused, []);
  assert.deepEqual(h.sent, [h.original]);
});

test('failed browser discovery cannot turn a discarded tab into a duplicate chat', async t => {
  const h = await boundBrowser(t, { browserEndpoint: new Error('connection reset') });
  h.discard();
  assert.equal(await h.admit(), false);
  assert.equal(h.tabs.length, 2);
  assert.deepEqual(h.focused, []);
  assert.deepEqual(h.sent, [h.original]);
  assert.equal(h.gate.retryQueue('new').retryQueueCount, 1);
});

test('a thaw followed by an editing block still protects retries that arrived while waiting', async t => {
  shortenCdpTimers(t);
  const h = await boundBrowser(t, {});
  h.p.stalled = 'frozen';
  h.p.onThaw = () => {
    h.queue.push(h.prompt('retry'));
    h.p.baseline.editing = true;
  };
  assert.equal(await h.admit(), false);
  assert.equal(h.adapter.getSyncState('new').syncStatus, 'draft');
  assert.equal(h.gate.retryQueue('new').retryQueueCount, 2);
  assert.deepEqual(h.queue.map(m => m.id), ['q2', 'retry']);
  assert.deepEqual(h.focused, []);
  assert.deepEqual(h.sent, [h.original]);
});

test('activation can acknowledge before Chrome replaces the stale page under its original tab', async t => {
  shortenCdpTimers(t);
  const h = await boundBrowser(t, {});
  h.discard(false);
  delete h.p.shell.subtype; // No unloaded signal on older Chrome.
  h.p.onActivate = () => setTimeout(() => h.restore(true), 15);
  assert.equal(await h.admit(), true);
  assert.notEqual(h.p.id, h.original);
  assert.equal((await h.send()).kind, 'stop');
  assert.deepEqual(h.sent, [h.original, h.p.id]);
  assert.deepEqual(h.focused, [h.original]);
  assert.deepEqual(h.forcedReloads, []);
});

test('a hidden empty document gets a chance to populate, then a single activation recovers the original chat', async t => {
  const h = await boundBrowser(t, {});
  const { p } = h;
  const empty = { hidden: true, responseCount: 0, userQueryCount: 0 };
  p.baseline = empty;
  let reads = 0;
  p.beforeBaseline = () => { if (++reads === 2) p.baseline = {}; };
  assert.equal((await h.adapter.syncSessionFromWeb('new', { mode: 'preflight' })).status, 'in_sync');
  assert.deepEqual(h.focused, []);
  p.baseline = empty;
  p.onActivate = () => { h.restore(); p.baseline = {}; };
  assert.equal(await h.admit(), true);
  assert.deepEqual(h.focused, [h.original]);
  assert.deepEqual(h.forcedReloads, []);
  assert.deepEqual(h.sent, [h.original]);
});

test('Open chat activates the existing unloaded tab and a changed account after load cannot pass admission', async t => {
  const h = await boundBrowser(t, { ws: true });
  h.discard();
  h.p.onActivate = () => h.restore();
  assert.equal((await h.adapter.focusBoundTab('new')).focused, true);
  assert.deepEqual(h.focused, [h.p.parentId]);
  assert.deepEqual(h.loaded, []);
  assert.equal(h.tabs.length, 2);
  h.discard();
  h.p.onLoad = () => {
    h.restore();
    h.p.baseline.href = h.p.url.replace('/app/', '/u/2/app/');
  };
  assert.equal(await h.admit(), false);
  assert.equal(h.adapter.getSyncState('new').syncStatus, 'unavailable');
  assert.deepEqual(h.loaded, [h.p.parentId]);
  assert.deepEqual(h.focused, [h.p.parentId]);
  assert.deepEqual(h.sent, [h.original]);
  assert.deepEqual(h.forcedReloads, []);
});

test('unloaded tab activation on older Chrome preserves drafts and concurrent retries', async t => {
  shortenCdpTimers(t);
  const h = await boundBrowser(t, {});
  h.discard();
  h.p.onActivate = () => { h.restore(true); h.p.baseline.hasDraft = true; };
  const result = await h.adapter.syncSessionFromWeb('new', { mode: 'preflight' });
  assert.equal(result.status, 'draft');
  assert.equal(result.resumedTab, true);
  assert.deepEqual(h.loaded, [h.p.parentId]);
  assert.deepEqual(h.focused, [h.p.parentId]);
  assert.deepEqual(h.forcedReloads, []);
  assert.deepEqual(h.sent, [h.original]);

  const other = await boundBrowser(t, { browserEndpoint: false });
  other.p.stalled = 'activate';
  other.p.onActivate = () => { other.restore(); other.queue.push(other.prompt('retry')); };
  assert.equal(await other.admit(), false);
  assert.deepEqual(other.focused, [other.original]);
  assert.deepEqual(other.queue.map(m => m.id), ['q2', 'retry']);
  assert.equal(other.gate.retryQueue('new').retryQueueCount, 2);
  assert.deepEqual(other.sent, [other.original]);
});

test('recovery refuses ambiguous unloaded tabs, a changed account, a changed binding or cancellation', async t => {
  shortenCdpTimers(t);
  const h = await boundBrowser(t, { ws: true });
  const { p } = h;
  h.discard();
  const copy = h.create(p.url);
  copy.noPage = true;
  copy.shell = { ...p.shell, targetId: 'another-tab' };
  const check = signal => h.adapter.syncSessionFromWeb('new', { mode: 'preflight', signal });
  assert.equal((await check()).status, 'tab_navigated');
  assert.equal(h.tabs.length, 3);
  h.tabs.pop();
  h.restore();
  delete p.shell;
  const url = p.url;
  p.stalled = 'activate';
  p.onThaw = () => { p.url = url.replace('/app/', '/u/1/app/'); };
  assert.equal((await check()).status, 'tab_navigated');
  p.url = url;
  const controller = new AbortController();
  p.onThaw = () => controller.abort();
  await assert.rejects(check(controller.signal), { name: 'AbortError' });
  p.onThaw = () => h.store.set('new', { chatUrl: `${blank}/different` });
  assert.equal((await check()).status, 'tab_navigated');
  assert.deepEqual(h.focused, []);
  assert.deepEqual(h.loaded, []);
  assert.deepEqual(h.forcedReloads, []);
  assert.deepEqual(h.sent, [h.original]);
});

test('unresponsive page, three attempts, page recovery and user review produce only one new web turn', async t => {
  shortenCdpTimers(t);
  const h = browser(t, { onCreate(p) { p.ready = true; }, modelMenuTimeoutMs: 150 });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  const modelSelection = { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium' };
  const queue = [];
  let wakes = 0;
  const agent = { id: 'new', status: 'idle', model: { current: () => modelSelection }, wake() { wakes++; },
    inbox: { nextTurn: queue, nextStep: [], splice(key, i, n, items) {
      assert.equal(key, 'next-turn');
      queue.splice(i, n, ...items);
    } } };
  const gate = createAdmissionGate({ bindingStore: h.store, getAgent: () => agent, adapter: h.adapter });
  t.after(() => gate.dispose());
  const claim = () => gate.admit({ agent, messages: [queue.shift()], modelSelection, step: 1, signal: AbortSignal.timeout(12000) });
  const enqueue = id => queue.push({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id === 'q2' ? 'second question' : 'test again' }] });
  p.stalled = 'discarded';
  enqueue('retry-1');
  assert.equal(await claim(), false);
  assert.equal(h.adapter.getSyncState('new').syncStatus, 'tab_unresponsive');
  assert.match(h.adapter.getSyncState('new').syncMessage, /无响应/);
  assert.equal(p.wakes, 1);
  enqueue('retry-2');
  assert.equal(await claim(), false);
  p.stalled = false;
  enqueue('q2');
  assert.equal(await claim(), false);
  assert.equal(gate.retryQueue('new').retryQueueCount, 3);
  assert.deepEqual(queue.map(m => m.id), ['retry-1', 'retry-2', 'q2']);
  const ok = await h.adapter.syncSessionFromWeb('new', { mode: 'pull' });
  assert.equal(ok.status, 'in_sync');
  gate.resume('new', ok, { manual: true });
  assert.equal(wakes, 0);
  assert.deepEqual(h.sent, [p.id]);
  queue.splice(0, 2); // User removes redundant retries in the native queue.
  const { retryQueueToken } = gate.retryQueue('new');
  assert.ok(retryQueueToken);
  assert.equal(gate.resume('new', ok, { manual: true, retryToken: retryQueueToken }), true);
  assert.equal(wakes, 1);
  assert.equal(await claim(), true);
  assert.equal((await h.send()).kind, 'stop');
  assert.deepEqual(h.sent, [p.id, p.id]);
  assert.deepEqual(h.focused, [p.id], 'one foreground attempt, no repeated focus on subsequent queue changes');
  assert.deepEqual(h.forcedReloads, []);
  assert.equal(gate.queued('new'), false);
  assert.equal(queue.length, 0);
});

test('bound send leaves a foreground picker untouched, then recovers in the background and submits exactly once', async t => {
  const h = browser(t, { onCreate(p) { p.ready = true; }, modelMenuTimeoutMs: 150 });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  p.menu = true;
  p.baseline.hidden = false;
  assert.match((await h.send()).failure.message, /Esc/);
  assert.equal(p.menu, true);
  assert.deepEqual(h.sent, [p.id]);
  assert.equal(h.store.get('new').pendingDelivery, undefined);
  p.baseline.hidden = true;
  const result = await h.send();
  assert.equal(result.kind, 'stop', JSON.stringify(result));
  assert.equal(p.menu, false);
  assert.deepEqual(h.sent, [p.id, p.id]);
  assert.deepEqual(h.focused, []);
});

for (const phase of ['button', 'overlay', 'empty menu', 'partial model list']) {
  test(`first send waits for the ${phase} to become usable and sends once`, async t => {
    const h = browser(t, {
      readyTimeoutMs: 1500,
      onCreate(p) {
        p.ready = phase !== 'button';
        p.ignoreClicks = phase === 'overlay' ? 2 : 0;
        p.skeleton = phase === 'empty menu';
        if (phase === 'partial model list') p.label = 'Auto';
      },
      onWaiting(p) {
        assert.deepEqual(h.inputs, []);
        p.ready = true;
        p.skeleton = false;
        p.label = 'Helium';
      },
    });
    const result = await h.send();
    const p = h.tabs[1];
    assert.equal(result.kind, 'stop', JSON.stringify(result));
    assert.deepEqual(h.checks, [['new', 'checking'], ['new', 'ok']]);
    if (phase === 'overlay') assert.equal(p.opens, 3);
    assert.deepEqual(h.sent, [p.id]);
    assert.equal(h.store.get('new').chatUrl, p.url);
    assert.equal(h.tabs.length, 2);
    assert.equal(h.tabs[0].opens, 0);
  });
}

test('default first-send timings tolerate a three-second gap between editor and model button', async t => {
  const h = browser(t, { useDefaults: true, onCreate(p) {
    const timer = setTimeout(() => { p.ready = true; }, 3000);
    t.after(() => clearTimeout(timer));
  } });
  const result = await h.send('new', AbortSignal.timeout(10000));
  assert.equal(result.kind, 'stop', JSON.stringify(result));
  assert.deepEqual(h.checks, [['new', 'checking'], ['new', 'ok']]);
  assert.deepEqual(h.sent, [h.tabs[1].id]);
  assert.equal(h.tabs.length, 2);
});

test('a stable list without the requested model reports it as missing and never falls back', async t => {
  const h = browser(t, { onCreate(p) { p.ready = true; p.label = 'Neon'; } });
  const result = await h.send();
  assert.equal(result.failure.code, 'MODEL_UNAVAILABLE');
  assert.deepEqual(h.checks.at(-1), ['new', 'model_missing']);
  assert.deepEqual(h.inputs, []);
  assert.deepEqual(h.sent, []);
  assert.equal(h.store.get('new'), null);
});

test('a draft typed during startup prevents opening the late menu or writing to the page', async t => {
  const h = browser(t, { onWaiting(p) { p.ready = true; p.baseline.hasDraft = true; } });
  const result = await h.send();
  assert.match(result.failure.message, /草稿/);
  assert.deepEqual(h.checks.at(-1), ['new', 'busy']);
  assert.equal(h.tabs[1].opens, 1, 'only the initial lookup before the button appeared');
  assert.deepEqual(h.inputs, []);
  assert.equal(h.store.get('new'), null);
});

for (const ws of [false, true]) {
  test(`a failed first check can reuse only its session's empty tab over ${ws ? 'browser WS' : 'HTTP'}`, async t => {
    const h = browser(t, { ws });
    const failed = await h.send();
    assert.equal(failed.failure.code, 'MODEL_SELECTION_UNVERIFIED');
    assert.equal(failed.failure.retryable, false);
    assert.match(failed.failure.message, /未发送/);
    assert.doesNotMatch(failed.failure.message, /刷新模型/);
    assert.deepEqual(h.checks.at(-1), ['new', 'loading_timeout']);
    assert.deepEqual(h.inputs, []);
    assert.equal(h.store.get('new'), null);
    await h.adapter.disposeActiveTurn('new'); // DSH idle cleanup
    const first = h.tabs[1];
    first.ready = true;
    if (!ws) assert.equal((await h.adapter.refreshModelCatalog({ sessionId: 'new' })).verified, true);
    assert.equal(h.store.get('new'), null, 'refresh cannot bind a page');
    assert.equal((await h.send('other')).kind, 'error');
    assert.equal(h.tabs.length, 3);
    const retry = await h.send();
    assert.equal(retry.kind, 'stop', JSON.stringify(retry));
    assert.deepEqual(h.sent, [first.id]);
    assert.equal(h.tabs.length, 3);
    assert.equal(h.store.get('new').tabId, first.id);
  });
}

test('the session stops reusing its unsubmitted page after five minutes', async t => {
  const h = browser(t, { onCreate(p) { p.ready = p.id === 'page-3'; } });
  assert.equal((await h.send()).failure.code, 'MODEL_SELECTION_UNVERIFIED');
  h.tabs[1].ready = true;
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 301000);
  assert.equal((await h.send()).kind, 'stop');
  assert.deepEqual(h.sent, ['page-3']);
});

test('a changed, occupied, abandoned or reassigned first tab never receives the retry', async t => {
  const h = browser(t, { readyTimeoutMs: 65, modelMenuTimeoutMs: 20 });
  for (const change of [
    p => { p.baseline.hasDraft = true; }, p => { p.baseline.userQueryCount = 1; }, p => { p.documentId++; },
    p => { p.baseline.editing = true; }, p => { p.baseline.responseCount = 1; },
    p => { p.url = `${blank}/different`; }, p => { p.url = 'https://gemini.google.com/u/1/app'; },
    p => { h.store.set('owner', { tabId: p.id, chatUrl: `${blank}/another` }); },
    p => { h.store.set('owner', { pendingDelivery: { tabId: p.id } }); },
    () => h.adapter.clearSyncState('new'), () => { h.runtime.cdpUrl = 'http://127.0.0.1:9444'; },
  ]) {
    h.adapter.clearSyncState('new');
    assert.equal((await h.send()).kind, 'error');
    const p = h.tabs.at(-1);
    p.ready = true;
    const opens = p.opens;
    change(p);
    assert.equal((await h.send()).kind, 'error');
    assert.equal(p.opens, opens, change.toString());
    assert.equal(h.store.get('new'), null);
    assert.deepEqual(h.inputs, []);
  }
});

test('a cancelled wait leaves no input, binding or delayed submission', async t => {
  const h = browser(t, { readyTimeoutMs: 1000 });
  const controller = new AbortController();
  const pending = h.send('new', controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.equal((await pending).kind, 'aborted');
  h.tabs[1].ready = true;
  assert.equal(h.adapter.hasActiveTurn('new'), false);
  assert.equal(h.store.get('new'), null);
  assert.deepEqual(h.inputs, []);
});

test('clearing the session while acquiring a page cancels the owner and waiting starts without inserting text', async t => {
  let reset = true;
  const h = browser(t, { onCreate(page) {
    page.ready = true;
    if (reset) h.adapter.removeBinding('new');
  } });
  const results = await Promise.all([h.send(), h.send()]);
  assert.deepEqual(results.map(r => r.kind), ['aborted', 'aborted']);
  assert.equal(h.adapter.isBrowserBusy(), false);
  assert.deepEqual(h.inputs, []);
  assert.deepEqual(h.sent, []);
  assert.equal(h.store.get('new'), null);
  reset = false;
  assert.equal((await h.send()).kind, 'stop');
  assert.equal(h.sent.length, 1);
});

test('a model check that finishes after unbind cannot publish a result for the replacement session', async t => {
  let disposed;
  // A shared browser socket can still return an evaluation after detaching a target.
  const h = browser(t, { ws: true, onWaiting(page) {
    page.ready = true;
    h.adapter.removeBinding('new');
    disposed = h.adapter.disposeActiveTurn('new');
  } });
  assert.equal((await h.send()).kind, 'aborted');
  await disposed;
  assert.deepEqual(h.checks, [['new', 'checking']]);
  assert.equal(h.store.get('new'), null);
  assert.deepEqual(h.inputs, []);
  assert.deepEqual(h.sent, []);
});

test('tab selection checks the chat and account before trusting an original or managed target ID', () => {
  const chatUrl = `${blank}/original`;
  const bound = { chatUrl, tabId: 'original' };
  const copy = { id: 'copy', url: chatUrl };
  const original = { targetId: bound.tabId, url: `${chatUrl}?hl=zh` };
  const other = { id: 'other', url: `${blank}/another` };
  const account = { ...original, url: chatUrl.replace('/app', '/u/1/app') };
  assert.equal(selectMatchingGeminiTab([copy, original], bound), original);
  assert.equal(selectMatchingGeminiTab([copy, other, account], bound, t => t !== copy), copy);
  assert.equal(selectMatchingGeminiTab([account], bound), null);
  assert.equal(selectMatchingGeminiTab([copy, original], { ...bound, chatUrl: account.url }, () => true), null);
  assert.equal(selectMatchingGeminiTab([original, copy], bound, t => t === copy), copy);
});

function advanceTime(t) {
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  return seconds => { offset += seconds * 1000; };
}

for (const ws of [false, true]) {
  const mode = ws ? 'browser WS' : 'HTTP';
  test(`reconnecting over ${mode} skips the original ID after an account switch without resending`, async t => {
    const reads = [];
    let disconnect = false;
    const h = browser(t, { ws, onCreate(p) { p.ready = true; }, dropReply(p) {
      reads.push(p.id);
      if (!disconnect) return false;
      disconnect = false;
      h.create(p.url); // Same chat in a second tab on the original account.
      navigate(p, p.url.replace('/app', '/u/2/app'));
      return true;
    } });
    assert.equal((await h.send()).kind, 'stop');
    const b = h.store.get('new');
    reads.length = 0;
    disconnect = true;
    const result = await h.send();
    assert.equal(result.kind, 'stop', JSON.stringify(result));
    assert.equal(reads[0], b.tabId);
    assert.ok(reads.length > 1 && reads.slice(1).every(id => id === h.tabs[2].id));
    assert.deepEqual(h.sent, [b.tabId, b.tabId]);
    assert.equal(h.store.get('new').chatUrl, b.chatUrl);
    assert.equal(h.tabs.length, 3);
  });

  test(`managed tabs over ${mode} verify a normal reload and count idle time from the new document`, async t => {
    const advance = advanceTime(t);
    const h = browser(t, { ws, onCreate(p) { p.ready = true; } });
    assert.equal((await h.send()).kind, 'stop');
    const [manual, p] = h.tabs;
    const original = h.store.get('new');
    const owned = () => h.store.getMeta('managedGeminiTabsV1').owned;
    advance(590);
    reload(p);
    assert.equal(p.storage.size, 1);
    assert.doesNotMatch([...p.storage.values()].join(''), /https?:|gemini|test|chat-page-/);
    advance(11);
    p.baseline = { background: false, readyState: 'loading' };
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    assert.equal(p.storage.size, 0);
    assert.equal(owned()[0].doc, p.documentId);
    assert.equal(h.store.get('new').chatUrl, original.chatUrl);
    p.baseline = {};
    advance(580);
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    advance(10);
    p.baseline.hasDraft = true;
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    p.baseline = {};
    p.history = [{ containerId: 'u1', userText: p.prompt, assistantText: 'different' }];
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    delete p.history;
    assert.equal(await h.adapter.collectIdleTabs(), 1);
    assert.deepEqual(h.closed, [original.tabId]);
    assert.deepEqual(h.tabs, [manual]);
    assert.deepEqual(h.store.get('new'), original);
  });

  test(`managed tabs over ${mode} remember fast SPA switches even after returning and reloading`, async t => {
    const advance = advanceTime(t);
    // The reused page has no startup grace. Allow a delayed polling tick
    // while the picker collects stable samples on a busy CI runner.
    const h = browser(t, { ws, modelMenuTimeoutMs: 150, onCreate(p) { p.ready = true; } });
    for (const sid of ['returned', 'reloaded', 'account', 'new-chat', 'off-site']) {
      assert.equal((await h.send(sid)).kind, 'stop');
      const p = h.tabs.at(-1);
      const chat = p.url;
      const elsewhere = { 'new-chat': blank, 'off-site': 'https://example.org/', account: chat.replace('/app', '/u/2/app') };
      navigate(p, elsewhere[sid] || `${blank}/other-thread`, { type: 'replace', committedOnly: sid === 'returned' });
      navigate(p, chat, { type: 'traverse' });
      if (sid === 'reloaded') { advance(1); reload(p); }
      assert.equal(p.storage.size, 0);
      assert.equal(h.store.get(sid).chatUrl, chat);
    }
    advance(601);
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
    const returned = await h.send('returned');
    assert.equal(returned.kind, 'stop', `a single matching page remains usable without being re-adopted: ${JSON.stringify(returned)}`);
    assert.equal((await h.adapter.syncSessionFromWeb('reloaded', { mode: 'auto_pull' })).status, 'in_sync');
    advance(601);
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    assert.deepEqual(h.closed, []);
    assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
  });

  test(`duplicate tabs over ${mode} prefer the automatically reopened page for sync, focus, model checks and sending`, async t => {
    const advance = advanceTime(t);
    const h = browser(t, { ws, onCreate(p) { p.ready = true; } });
    assert.equal((await h.send()).kind, 'stop');
    const original = h.store.get('new');
    advance(601);
    assert.equal(await h.adapter.collectIdleTabs(), 1);
    const preflight = () => h.adapter.syncSessionFromWeb('new', { mode: 'preflight' });
    assert.equal((await preflight()).status, 'in_sync');
    const restored = h.tabs.at(-1);
    assert.notEqual(restored.id, original.tabId);
    const manual = h.create(original.chatUrl);
    h.tabs.unshift(h.tabs.pop());
    manual.baseline.hasDraft = true;
    assert.equal((await preflight()).status, 'in_sync');
    await h.adapter.focusBoundTab('new');
    assert.deepEqual(h.focused, [restored.id]);
    assert.equal((await h.adapter.refreshModelCatalog({ sessionId: 'new' })).verified, true);
    assert.ok(restored.opens > 0);
    manual.baseline = {};
    restored.baseline.hasDraft = true;
    assert.match((await h.send()).failure.message, /草稿/);
    assert.deepEqual(h.sent, [original.tabId]);
    restored.baseline = {};
    const sent = await h.send();
    assert.equal(sent.kind, 'stop', JSON.stringify(sent));
    assert.deepEqual(h.sent, [original.tabId, restored.id]);
    assert.equal(manual.opens, 0);
    advance(601);
    assert.equal(await h.adapter.collectIdleTabs(), 1);
    assert.deepEqual(h.closed, [original.tabId, restored.id]);
    assert.ok(h.tabs.includes(manual));
    assert.equal(Object.getOwnPropertySymbols(manual.win).some(key => Symbol.keyFor(key) === '__localmcp_tab_navigation_v1'), false);
  });

  test(`managed tabs over ${mode} protect first-send retries for five minutes and skip manual tabs`, async t => {
    const advance = advanceTime(t);
    const h = browser(t, { ws });
    assert.equal((await h.send()).kind, 'error');
    const [manual, automatic] = h.tabs;
    advance(299);
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    advance(2);
    automatic.baseline.hasDraft = true;
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    automatic.baseline.hasDraft = false;
    assert.equal(await h.adapter.collectIdleTabs(), 1);
    assert.deepEqual(h.tabs, [manual]);
    assert.deepEqual(h.closed, [automatic.id]);
    assert.equal(h.store.get('new'), null);
    assert.deepEqual(h.sent, []);
  });

  test(`managed tabs over ${mode} keep bindings, stay closed on polls and reopen on preflight`, async t => {
    const advance = advanceTime(t);
    const h = browser(t, { ws, onCreate(p) { p.ready = true; } });
    assert.equal((await h.send()).kind, 'stop');
    const b = h.store.get('new');
    const sync = mode => h.adapter.syncSessionFromWeb('new', { mode });
    advance(599);
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    advance(2);
    assert.equal(await h.adapter.collectIdleTabs(), 1);
    assert.deepEqual(h.closed, [b.tabId]);
    assert.deepEqual(h.store.get('new'), b);
    for (const mode of ['auto_pull', 'peek']) assert.equal((await sync(mode)).status, 'unchanged');
    assert.equal(h.tabs.length, 1);
    assert.equal((await sync('preflight')).status, 'in_sync');
    const reopened = h.tabs[1];
    assert.equal(reopened.url, b.chatUrl);
    assert.notEqual(reopened.id, b.tabId);
    advance(601);
    assert.equal(await h.adapter.collectIdleTabs(), 1);
    assert.deepEqual(h.closed, [b.tabId, reopened.id]);
    assert.equal((await h.adapter.focusBoundTab('new')).focused, true);
    assert.equal(h.tabs[1].url, b.chatUrl);
    advance(601);
    assert.equal(await h.adapter.collectIdleTabs(), 0, 'explicitly opened pages are not owned');
    assert.deepEqual(h.sent, [b.tabId]);
  });
}

test('a switch and return before the first editor appears protects the tab and cancels submission', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) {
    p.ready = true;
    p.baseline.ready = false;
    let reads = 0;
    p.beforeBaseline = () => {
      if (++reads !== 2) return;
      navigate(p, `${blank}/user-chat`);
      navigate(p, blank);
      p.baseline.ready = true;
    };
  } });
  assert.match((await h.send()).failure.message, /加载时已变化/);
  assert.deepEqual(h.inputs, []);
  assert.equal(h.tabs[1].opens, 0);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
});

test('a fast switch back to an unsent blank page revokes both retry and cleanup', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { readyTimeoutMs: 65, modelMenuTimeoutMs: 20 });
  assert.equal((await h.send()).kind, 'error');
  const p = h.tabs.at(-1);
  const opens = p.opens;
  p.ready = true;
  navigate(p, `${blank}/different`);
  navigate(p, blank, { type: 'traverse' });
  assert.match((await h.send()).failure.message, /已变化/);
  assert.equal(p.opens, opens);
  assert.deepEqual(h.inputs, []);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
});

test('a user returning to the old tab after preflight cannot displace its replacement', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) { p.ready = true; } });
  assert.equal((await h.send()).kind, 'stop');
  const old = h.tabs[1];
  const chat = old.url;
  navigate(old, `${blank}/elsewhere`);
  assert.equal((await h.adapter.syncSessionFromWeb('new', { mode: 'preflight' })).status, 'in_sync');
  const replacement = h.tabs[2];
  assert.equal(replacement.url, chat);
  assert.equal(old.url, `${blank}/elsewhere`);
  navigate(old, chat);
  assert.equal((await h.send()).kind, 'stop');
  assert.deepEqual(h.sent, [old.id, replacement.id]);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 1);
  assert.deepEqual(h.closed, [replacement.id]);
});

test('missing navigation evidence protects the tab and a retry can start fresh', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { readyTimeoutMs: 65, modelMenuTimeoutMs: 20, onCreate(p) {
    p.ready = p.id !== 'page-2';
    delete p.win.navigation;
  } });
  assert.equal((await h.send()).kind, 'error');
  assert.equal((await h.send()).kind, 'stop');
  assert.deepEqual(h.sent, ['page-3']);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(h.closed, []);
});

test('manual takeover between the two cleanup probes permanently revokes ownership', async t => {
  const advance = advanceTime(t);
  let probes = 0;
  const h = browser(t, { onCreate(p) { p.ready = true; }, onProbe(p) {
    if (++probes !== 2) return;
    const chat = p.url;
    navigate(p, `${blank}/another`);
    navigate(p, chat);
  } });
  assert.equal((await h.send()).kind, 'stop');
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.equal(probes, 2);
  assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
  assert.equal(await h.loadAdapter().collectIdleTabs(), 0);
  assert.deepEqual(h.closed, []);
});

test('passive sync recognizes a reload without continually postponing cleanup', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) { p.ready = true; } });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  advance(400);
  reload(p);
  const poll = () => h.adapter.syncSessionFromWeb('new', { mode: 'auto_pull' });
  assert.equal((await poll()).status, 'in_sync');
  assert.equal(h.store.getMeta('managedGeminiTabsV1').owned[0].doc, p.documentId);
  advance(400);
  await poll();
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  advance(201);
  assert.equal(await h.loadAdapter().collectIdleTabs(), 1);
  assert.deepEqual(h.closed, [p.id]);
});

test('a new document without continuous reload evidence is never reclaimed', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) { p.ready = true; } });
  for (const sid of ['navigate', 'back_forward', 'key', 'storage', 'stale', 'retired', 'cache', 'redirect', 'history']) {
    assert.equal((await h.send(sid)).kind, 'stop');
    const p = h.tabs.at(-1);
    advance(10);
    if (sid === 'retired') h.adapter.retireSessionTabs(sid);
    if (sid === 'storage') p.win.sessionStorage.setItem = () => { throw Error('denied'); };
    reload(p, { type: ['navigate', 'back_forward'].includes(sid) ? sid : 'reload',
      entry: sid === 'key' ? 'other-slot' : undefined, persisted: sid === 'cache' });
    if (sid === 'redirect') p.win.performance.getEntriesByType('navigation')[0].redirectCount = 1;
    if (sid === 'history') p.win.navigation.entries = () => [p.win.navigation.currentEntry, { key: 'elsewhere' }];
    if (sid === 'stale') { advance(5); reload(p); }
  }
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(h.closed, []);
});

test('managed tabs wait for a cold picker after preflight and send the follow-up once to the original chat', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { readyTimeoutMs: 1500, onCreate(p) { p.ready = p.url === blank; }, onWaiting(p) { p.ready = true; } });
  assert.equal((await h.send()).kind, 'stop');
  const first = h.store.get('new');
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 1);
  assert.equal((await h.adapter.syncSessionFromWeb('new', { mode: 'preflight' })).status, 'in_sync');
  const restored = h.tabs[1];
  assert.equal(restored.ready, false);
  const result = await h.send();
  assert.equal(result.kind, 'stop', JSON.stringify(result));
  assert.deepEqual(h.sent, [first.tabId, restored.id]);
  assert.equal(h.tabs.length, 2);
  assert.equal(restored.url, first.chatUrl);
  assert.match(restored.prompt, /second question/);
  const second = h.store.get('new');
  assert.equal(second.chatUrl, first.chatUrl);
  assert.equal(second.tabId, restored.id);
  assert.equal(second.syncLedger.watermark.webTurnCount, 2);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 1);
});

test('managed tabs use the least recently used safe page after one minute over the soft limit', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) { p.ready = true; } });
  h.runtime.maxManagedTabs = 1;
  assert.equal((await h.send('one')).kind, 'stop');
  advance(5);
  assert.equal((await h.send('two')).kind, 'stop');
  const [manual, first, second] = h.tabs;
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  advance(65);
  h.runtime.tabIdleMinutes = 0;
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  h.runtime.tabIdleMinutes = 10;
  assert.equal(await h.adapter.collectIdleTabs(), 1);
  assert.deepEqual(h.closed, [first.id]);
  h.tabs.splice(h.tabs.indexOf(manual), 1);
  advance(601);
  assert.equal(await h.adapter.collectIdleTabs(), 0, 'keep the last Gemini page');
  assert.deepEqual(h.tabs, [second]);
});

test('managed tabs recheck the live page, delivery and history before close and retry failed closes', async t => {
  const advance = advanceTime(t);
  let busy = false, probes = 0, interrupt = () => {};
  const h = browser(t, { onCreate(p) { p.ready = true; }, isTabSessionBusy: () => busy,
    onProbe(p) { if (++probes === 2) interrupt(p); } });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  advance(601);
  for (const flags of [{ background: false }, { hiddenForMs: 70000 }, { hasDraft: true }, { attachmentCount: 1 },
    { editing: true }, { busy: true }, { ready: false }, { readyState: 'loading' }, { needsLogin: true }]) {
    p.baseline = flags;
    assert.equal(await h.adapter.collectIdleTabs(), 0, JSON.stringify(flags));
  }
  p.baseline = {};
  const original = { containerId: 'u1', userText: p.prompt, assistantText: 'ok' };
  for (const turns of [[], [{ ...original, assistantText: 'edited' }], [{ ...original, assistantText: '' }],
    [original, { containerId: 'u2', userText: 'more', assistantText: 'new reply' }]]) {
    p.history = turns;
    assert.equal(await h.adapter.collectIdleTabs(), 0, 'unconfirmed web history');
  }
  delete p.history;
  for (const key of ['pendingDelivery', 'reviewedDelivery', 'admissionCheckPending', 'parkedInputs', 'lateDeliveries']) {
    h.store.set('new', { [key]: ['parkedInputs', 'lateDeliveries'].includes(key) ? [{ id: 'q2' }] : { tabId: p.id } });
    assert.equal(await h.adapter.collectIdleTabs(), 0, key);
    h.store.set('new', { [key]: undefined });
  }
  h.store.set('other', { pendingDelivery: { tabId: p.id } });
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  h.store.delete('other');
  for (const change of [() => { busy = true; }, () => { p.baseline.hasDraft = true; }, () => { p.baseline.background = false; },
    () => { p.baseline.responseTextHeads = ['changing']; }, () => { h.runtime.tabIdleMinutes = 0; }]) {
    probes = 0;
    interrupt = change;
    assert.equal(await h.adapter.collectIdleTabs(), 0);
    assert.equal(probes, 2);
    busy = false;
    p.baseline = {};
    h.runtime.tabIdleMinutes = 10;
  }
  p.refuseClose = true;
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  p.refuseClose = false;
  assert.equal(await h.adapter.collectIdleTabs(), 1);
  assert.deepEqual(h.closed, [p.id]);
});

test('managed tabs retain ownership across reloads without adopting legacy bindings or user-opened copies', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) { p.ready = true; } });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  const legacy = h.create(`${blank}/legacy`);
  h.store.set('legacy', { ...h.store.get('new'), tabId: legacy.id, chatUrl: legacy.url });
  legacy.prompt = p.prompt;
  const meta = JSON.stringify(h.store.getMeta('managedGeminiTabsV1'));
  assert.doesNotMatch(meta, /https?:|ws:|gemini\.google|devtools|test|chat-page-/);
  advance(601);
  const reloaded = h.loadAdapter();
  assert.equal(await reloaded.collectIdleTabs(), 1);
  assert.deepEqual(h.closed, [p.id]);
  const restored = h.loadAdapter();
  const poll = () => restored.syncSessionFromWeb('new', { mode: 'auto_pull' });
  assert.equal((await poll()).status, 'unchanged');
  const manual = h.create(p.url);
  assert.equal((await poll()).status, 'in_sync');
  advance(601);
  assert.equal(await restored.collectIdleTabs(), 0);
  h.tabs.splice(h.tabs.indexOf(manual), 1);
  assert.equal((await poll()).status, 'tab_not_open', 'manual closure must not be reported as automatic');
});

test('managed tabs abandon refreshed, redirected or reassigned targets without closing them', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { readyTimeoutMs: 65, modelMenuTimeoutMs: 20 });
  for (const sid of ['refreshed', 'redirected', 'endpoint', 'gone']) assert.equal((await h.send(sid)).kind, 'error');
  const [, refreshed, redirected, endpoint] = h.tabs;
  advance(301);
  refreshed.documentId++;
  redirected.url = 'https://gemini.google.com/u/1/app';
  endpoint.webSocketDebuggerUrl += '-replacement';
  h.tabs.pop();
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, []);
  assert.deepEqual(h.closed, []);
});

test('managed tabs honor foreground use, browser source changes and the old ledger after unbinding', async t => {
  const advance = advanceTime(t);
  const h = browser(t, { onCreate(p) { p.ready = true; } });
  assert.equal((await h.send()).kind, 'stop');
  const p = h.tabs[1];
  advance(601);
  assert.equal((await h.adapter.focusBoundTab('new')).focused, true);
  advance(65);
  assert.equal(await h.adapter.collectIdleTabs(), 0, 'focusing resets the idle interval');
  h.adapter.retireSessionTabs('new');
  h.adapter.clearSyncState('new');
  h.store.delete('new');
  assert.deepEqual(h.store.getMeta('managedGeminiTabsV1').owned, [], 'retired evidence stays in memory');
  h.runtime.chromeProfileDir = 'changed';
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  delete h.runtime.chromeProfileDir;
  p.history = [{ containerId: 'u1', userText: p.prompt, assistantText: 'edited' }];
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  delete p.history;
  assert.equal(await h.adapter.collectIdleTabs(), 1);
  assert.deepEqual(h.closed, [p.id]);
  assert.equal(h.store.get('new'), null);
});

test('managed tabs serialize overlapping checks and wait for an issued close before reopening', async t => {
  const advance = advanceTime(t);
  let closing, release;
  const started = new Promise(resolve => { closing = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const h = browser(t, { onCreate(p) { p.ready = true; }, onClose() { closing(); return gate; } });
  assert.equal((await h.send()).kind, 'stop');
  advance(601);
  const check = h.adapter.collectIdleTabs();
  assert.equal(h.adapter.collectIdleTabs(), check);
  await started;
  const preflight = h.adapter.syncSessionFromWeb('new', { mode: 'preflight' });
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.equal(await check, 1);
  assert.equal((await preflight).status, 'in_sync');
  assert.equal(h.tabs.length, 2);
  assert.equal(h.tabs[1].url, h.store.get('new').chatUrl);
  assert.deepEqual(h.closed, ['page-2']);
});

test('tab cleanup timer is offset from sync and unloading cancels an in-flight inspection', async t => {
  const advance = advanceTime(t);
  let stop;
  const h = browser(t, { onProbe() { stop(); } });
  assert.equal((await h.send()).kind, 'error');
  advance(301);
  const timers = [];
  const nativeTimeout = globalThis.setTimeout;
  const clear = t.mock.method(globalThis, 'clearTimeout');
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = nativeTimeout(fn, ms, ...args);
    // CDP has its own 30-second connection timeout. Only follow this task's callback.
    if (ms === 7000 || fn === timers[0]?.fn) timers.push({ fn, ms, timer });
    return timer;
  });
  stop = h.adapter.startTabCleanup();
  t.after(() => { stop(); for (const item of timers) clearTimeout(item.timer); });
  assert.equal(timers[0].timer.hasRef(), false);
  clearTimeout(timers[0].timer);
  timers[0].fn();
  assert.equal(await h.adapter.collectIdleTabs(), 0);
  assert.deepEqual(timers.map(item => item.ms), [7000, 30000]);
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === timers[1].timer));
  assert.deepEqual(h.closed, []);
});
