import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createGeminiBindingStore, createGeminiCdpLlmAdapter, GEMINI_CDP_PROVIDER_ID, selectMatchingGeminiTab } from '../dsh-plugin/gemini-cdp-llm.js';
import { extractGeminiChatId } from '../dsh-plugin/chat-identity.js';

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
function browser(t, { ws = false, onCreate, onWaiting, onProbe, onClose, dropReply, isTabSessionBusy, useDefaults = false, readyTimeoutMs = 180, modelMenuTimeoutMs = 35 } = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  const runtime = { cdpUrl: ws ? 'ws://127.0.0.1:9333/devtools/browser/one' : 'http://127.0.0.1:9333' };
  const tabs = [], sent = [], inputs = [], checks = [], closed = [], focused = [];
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
  const fetchImpl = async url => {
    if (url.endsWith('/json/list')) return { ok: true, json: async () => tabs };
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
    if (x.includes('ready: inputFound')) return { ...base, ...last, ready: true, readyState: 'complete', responseCount: count,
      tabTaken: p.win[Symbol.for('__localmcp_tab_navigation_v1')]?.taken,
      documentId: p.documentId, busy: false, hasDraft: false, editing: false, needsLogin: false, background: true, ...p.baseline };
    if (x.includes('const turns = []')) return { ...base, busy: false, editing: false,
      turns: p.history ?? questions.map((userText, i) => ({ containerId: `u${i + 1}`, userText, assistantText: 'ok' })) };
    if (x.includes('alreadyOpen') && x.includes('openedMenu')) {
      p.opens++;
      if (!p.ready) return { found: false };
      if (p.menu) return { found: true, alreadyOpen: true };
      if (p.opens > (p.ignoreClicks || 0)) p.menu = true;
      return { found: true, openedMenu: true };
    }
    if (x.includes('hasModelRows')) {
      if (!p.menu) return { menu: false, options: [] };
      if (p.skeleton) return { menu: true, hasModelRows: true, options: [] };
      return { menu: true, options: [{ label: p.label || 'Helium', selected: true }] };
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
      if (method === 'Target.getTargets') result = { targetInfos: tabs };
      if (method === 'Target.createTarget') result = { targetId: create(params.url).id };
      if (method === 'Target.closeTarget') result = { success: close(params.targetId) };
      if (method === 'Target.attachToTarget') result = { sessionId: params.targetId };
      if (method === 'Target.activateTarget') focused.push(params.targetId);
      if (method === 'Page.bringToFront') focused.push(p.id);
      if (method === 'Runtime.evaluate') {
        if (params.expression.includes('baselineIdSet') && dropReply?.(p)) {
          queueMicrotask(() => this.close());
          return;
        }
        result = { result: { value: evaluate(p, params.expression) } };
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
  return { tabs, send, sent, inputs, adapter, store, runtime, checks, create, closed, focused, loadAdapter };
}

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
    const h = browser(t, { ws, onCreate(p) { p.ready = true; } });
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
    assert.equal((await h.send('returned')).kind, 'stop', 'a single matching page remains usable without being re-adopted');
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
    assert.equal((await h.send()).kind, 'stop');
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
