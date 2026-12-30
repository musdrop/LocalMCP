import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { buildReadResponseScript } from '../dsh-plugin/cdp/dom-scripts.js';
import {
  DEFAULT_POLL_INTERVAL_MS,
  computeNextPollIntervalMs,
  createResponseReader,
} from '../dsh-plugin/llm/response-poll.js';

const REGISTRY_SYMBOL_KEY = '__localmcp_poll_readers_v1';

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const s = sel.trim();
  if (!s) return false;
  if (s === '*') return true;
  if (s.includes(' ')) {
    const parts = s.split(/\s+/).filter(Boolean);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  const negMatches = [...s.matchAll(/:not\(([^)]+)\)/g)].map((m) => m[1].trim());
  if (negMatches.some((n) => matchesSimple(el, n))) return false;
  let rem = s.replace(/:not\(([^)]+)\)/g, '');
  const tagMatch = rem.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toUpperCase() !== tagMatch[0].toUpperCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*^]?=)"([^"]*)"(?:\s+i)?)?\]/g;
  let m;
  while ((m = attrRe.exec(rem)) !== null) {
    const [, name, op, val] = m;
    const raw = el.getAttribute(name);
    if (op === undefined) {
      if (raw == null) return false;
    } else if (raw == null) {
      return false;
    } else if (op === '=' && String(raw) !== val) {
      return false;
    } else if (op === '*=' && !String(raw).includes(val)) {
      return false;
    } else if (op === '^=' && !String(raw).startsWith(val)) {
      return false;
    }
  }
  rem = rem.replace(attrRe, '');
  const classes = [...rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((c) => c[1]);
  if (classes.some((c) => !el.classList.contains(c))) return false;
  return true;
}

function matchesSelectorList(el, selectorList) {
  return String(selectorList || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((s) => matchesSimple(el, s));
}

function makeEl(tag, { attrs = {}, classes = [], text = '', innerText, hidden = false, children = [] } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    classes: new Set(classes),
    children: [],
    childNodes: [],
    parentElement: null,
    hidden,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    getBoundingClientRect() { return hidden ? { width: 0, height: 0 } : { width: 100, height: 24 }; },
    matches(sel) { return matchesSelectorList(this, sel); },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelectorList(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSelectorList(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    get classList() {
      return { contains: (c) => el.classes.has(c) };
    },
    get textContent() {
      if (text) return text;
      return this.children.map((c) => c.textContent).join('');
    },
    get innerText() {
      if (innerText !== undefined) return innerText;
      if (hidden) return '';
      if (text) return text;
      return this.children.map((c) => c.innerText).join('');
    },
    compareDocumentPosition(other) {
      const all = [];
      let root = this;
      while (root.parentElement) root = root.parentElement;
      const walk = (n) => { all.push(n); for (const c of n.children) walk(c); };
      walk(root);
      const a = all.indexOf(this);
      const b = all.indexOf(other);
      if (a < b) return 4;
      if (a > b) return 2;
      return 0;
    },
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this;
        this.children.push(n);
        this.childNodes.push(n);
      }
    },
  };
  el.append(...children);
  if (text && !el.childNodes.length) {
    el.childNodes.push({ nodeType: 3, nodeValue: text, childNodes: [] });
  }
  return el;
}

function createVmPage({ href = 'https://gemini.google.com/app/polltest', title = 'Poll Test' } = {}) {
  const docEl = makeEl('html');
  const body = makeEl('body');
  docEl.append(body);
  const document = {
    title,
    documentElement: docEl,
    body,
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
  };
  const state = {
    href,
    document,
    context: null,
    calls: [],
    resetContext() {
      const windowObj = {
        location: { href: state.href },
        getComputedStyle: (el) => ({
          display: el?.hidden ? 'none' : 'block',
          visibility: el?.hidden ? 'hidden' : 'visible',
          opacity: el?.hidden ? '0' : '1',
        }),
      };
      state.context = vm.createContext({
        document,
        window: windowObj,
        getComputedStyle: windowObj.getComputedStyle,
        Node: { DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_PRECEDING: 2 },
        Set,
        Map,
        Symbol,
        Object,
        Array,
        String,
        Number,
        Boolean,
        JSON,
        RegExp,
        Math,
      });
      vm.runInContext('globalThis.location = window.location;', state.context);
    },
    setTurns(turns) {
      body.children = [];
      body.childNodes = [];
      for (const turn of turns) {
        const container = makeEl('div', { classes: ['conversation-container'] });
        container.append(makeEl('user-query', {
          attrs: turn.userId ? { id: turn.userId } : {},
          children: [makeEl('div', { classes: ['query-text'], text: turn.userText || '' })],
        }));
        if (turn.respId || turn.respText != null || turn.hiddenText != null || turn.thoughts) {
          const respChildren = [];
          if (turn.thoughts) respChildren.push(makeEl('model-thoughts', { text: turn.thoughts }));
          if (turn.respText != null) {
            respChildren.push(makeEl('message-content', {
              children: [makeEl('div', { classes: ['markdown'], text: turn.respText })],
            }));
          }
          if (turn.hiddenText != null) {
            respChildren.push(makeEl('message-content', {
              innerText: '',
              children: [makeEl('div', { classes: ['markdown'], text: turn.hiddenText, innerText: '' })],
            }));
          }
          if (turn.busy) {
            respChildren.push(makeEl('div', { classes: ['in-progress'], text: 'Generating...' }));
          }
          container.append(makeEl('model-response', {
            attrs: turn.respId ? { id: turn.respId } : {},
            children: respChildren,
          }));
        }
        body.append(container);
      }
    },
    makeClient(tag = 'c1') {
      return {
        tag,
        async send(method, params, sessionId) {
          assert.equal(method, 'Runtime.evaluate');
          const expression = String(params?.expression || '');
          const bytes = Buffer.byteLength(expression, 'utf8');
          state.calls.push({ tag, sessionId, bytes, expression });
          const value = vm.runInContext(expression, state.context);
          return { result: { value } };
        },
      };
    },
    registryKeys() {
      return vm.runInContext(
        `(() => { const r = globalThis[Symbol.for(${JSON.stringify(REGISTRY_SYMBOL_KEY)})]; return r ? Object.keys(r) : null; })()`,
        state.context,
      );
    },
    visibleGlobalKeys() {
      return vm.runInContext('Object.keys(globalThis)', state.context);
    },
  };
  state.resetContext();
  return state;
}

test('reuse reader matches full buildReadResponseScript output, preserves markers, and cuts bytes >95%', async () => {
  const page = createVmPage();
  const client = page.makeClient('c1');
  const baseline = {
    baselineCount: 1,
    baselineIds: ['resp-1'],
    baselineTextHeads: ['previous answer'],
    baselineThoughtHeads: [],
    baselineUserCount: 1,
    baselineLastUserId: 'user-1',
  };

  page.setTurns([
    { userId: 'user-1', userText: 'old q', respId: 'resp-1', respText: 'previous answer' },
    { userId: 'user-2', userText: 'new q', respId: 'resp-2', respText: 'stream part 1', hiddenText: 'HIDDEN FULL TAIL', thoughts: 'thinking...', busy: true },
  ]);

  const globalsBefore = new Set(page.visibleGlobalKeys());
  const reader = createResponseReader({ baseline, pollIntervalMs: DEFAULT_POLL_INTERVAL_MS });

  const first = await reader.read(client, 'sess-1', { finalRead: false });
  const freshFirst = vm.runInContext(
    buildReadResponseScript(
      baseline.baselineCount, baseline.baselineIds, baseline.baselineTextHeads,
      baseline.baselineThoughtHeads, baseline.baselineUserCount,
      { baselineLastUserId: baseline.baselineLastUserId, finalRead: false },
    ),
    page.context,
  );
  assert.deepEqual(first, freshFirst);
  assert.equal(first.text, 'stream part 1');
  assert.equal(first.busy, true);
  assert.ok(page.calls[0].expression.includes('baselineIdSet'));
  assert.ok(page.calls[0].expression.includes('skipEmptyInnerText'));

  const installBytes = page.calls[0].bytes;
  const fullScriptBytes = Buffer.byteLength(
    buildReadResponseScript(
      baseline.baselineCount, baseline.baselineIds, baseline.baselineTextHeads,
      baseline.baselineThoughtHeads, baseline.baselineUserCount,
      { baselineLastUserId: baseline.baselineLastUserId, finalRead: false },
    ),
    'utf8',
  );

  for (let i = 2; i <= 21; i += 1) {
    const nextText = `stream part ${i}`;
    page.setTurns([
      { userId: 'user-1', userText: 'old q', respId: 'resp-1', respText: 'previous answer' },
      { userId: 'user-2', userText: 'new q', respId: 'resp-2', respText: nextText, hiddenText: 'HIDDEN FULL TAIL', busy: i < 21 },
    ]);
    const snap = await reader.read(client, 'sess-1', { finalRead: false });
    assert.equal(snap.text, nextText);
    assert.equal(snap.busy, i < 21);
    assert.ok(page.calls.at(-1).bytes < 250);
  }

  // Final read must return complete hidden panel content identical to fresh full script.
  const finalSnap = await reader.read(client, 'sess-1', { finalRead: true });
  const freshFinal = vm.runInContext(
    buildReadResponseScript(
      baseline.baselineCount, baseline.baselineIds, baseline.baselineTextHeads,
      baseline.baselineThoughtHeads, baseline.baselineUserCount,
      { baselineLastUserId: baseline.baselineLastUserId, finalRead: true },
    ),
    page.context,
  );
  assert.deepEqual(finalSnap, freshFinal);
  assert.match(finalSnap.text, /stream part 21/);
  assert.match(finalSnap.text, /HIDDEN FULL TAIL/);

  const readCalls = page.calls;
  const shortCalls = readCalls.slice(1);
  const totalReuseBytes = readCalls.reduce((sum, c) => sum + c.bytes, 0);
  const totalLegacyBytes = fullScriptBytes * readCalls.length;
  const avgShortBytes = shortCalls.reduce((sum, c) => sum + c.bytes, 0) / shortCalls.length;

  assert.equal(readCalls.length, 22);
  assert.ok(avgShortBytes / fullScriptBytes < 0.05, `avgShortBytes=${avgShortBytes} fullScriptBytes=${fullScriptBytes}`);
  assert.ok(totalReuseBytes < totalLegacyBytes * 0.15, `totalReuseBytes=${totalReuseBytes} totalLegacyBytes=${totalLegacyBytes}`);
  assert.ok(installBytes > 1000 && installBytes < fullScriptBytes + 500);

  // No enumerable globalThis pollution.
  assert.deepEqual(page.visibleGlobalKeys().filter((k) => !globalsBefore.has(k)), []);
  assert.equal(page.registryKeys().length, 1);

  // Dispose removes reader key and empty registry completely.
  await reader.dispose(client, 'sess-1');
  assert.equal(page.registryKeys(), null);
  assert.equal(await reader.read(client, 'sess-1'), null);
});

test('reuse reader recovers from page reload, session change, client reconnect, and eval errors', async () => {
  const page = createVmPage();
  const c1 = page.makeClient('c1');
  page.setTurns([
    { userId: 'u1', userText: 'hi', respId: 'r1', respText: 'hello', hiddenText: 'EXTRA', busy: false },
  ]);

  const reader = createResponseReader({ baseline: {}, pollIntervalMs: 250 });
  assert.equal((await reader.read(c1, 's1')).text, 'hello');
  const installs = () => page.calls.filter((c) => c.expression.includes('baselineIdSet')).length;
  assert.equal(installs(), 1);

  // Page reload clears globalThis registry; next finalRead reinstalls and returns full content.
  page.resetContext();
  const afterReload = await reader.read(c1, 's1', { finalRead: true });
  assert.match(afterReload.text, /hello/);
  assert.match(afterReload.text, /EXTRA/);
  assert.equal(installs(), 2);

  // Session id change (reattach) reinstalls automatically.
  assert.equal((await reader.read(c1, 's2')).text, 'hello');
  assert.equal(installs(), 3);

  // Client replacement (reconnect) reinstalls automatically.
  const c2 = page.makeClient('c2');
  assert.equal((await reader.read(c2, 's2')).text, 'hello');
  assert.equal(installs(), 4);

  // Eval error during short call clears installed and next call reinstalls.
  let failShort = true;
  const flaky = {
    async send(method, params, sessionId) {
      const expr = String(params?.expression || '');
      if (failShort && expr.includes('__localmcpReaderMissing')) {
        failShort = false;
        throw new Error('Execution context was destroyed');
      }
      return c2.send(method, params, sessionId);
    },
  };
  await reader.read(flaky, 's2');
  assert.equal(installs(), 5);
  await assert.rejects(() => reader.read(flaky, 's2'), /Execution context was destroyed/);
  assert.equal((await reader.read(flaky, 's2')).text, 'hello');
  assert.equal(installs(), 6);

  await reader.dispose(flaky, 's2');
  assert.equal(page.registryKeys(), null);
});

test('reset overwrites same key without leaking history, and concurrent readers remain isolated', async () => {
  const page = createVmPage();
  const client = page.makeClient('c1');
  page.setTurns([
    { userId: 'u1', userText: 'q1', respId: 'r1', respText: 'a1' },
    { userId: 'u2', userText: 'q2', respId: 'r2', respText: 'a2' },
  ]);

  const r1 = createResponseReader({
    baseline: { baselineCount: 1, baselineIds: ['r1'], baselineUserCount: 1, baselineLastUserId: 'u1' },
  });
  const r2 = createResponseReader({
    baseline: { baselineCount: 2, baselineIds: ['r1', 'r2'], baselineUserCount: 2, baselineLastUserId: 'u2' },
  });

  assert.equal((await r1.read(client, 's1')).text, 'a2');
  assert.equal((await r2.read(client, 's1')).hasNew, false);
  assert.equal(page.registryKeys().length, 2);

  r1.reset({ baselineCount: 2, baselineIds: ['r1', 'r2'], baselineUserCount: 2, baselineLastUserId: 'u2' });
  assert.equal((await r1.read(client, 's1')).hasNew, false);
  assert.equal(page.registryKeys().length, 2);

  await r1.dispose(client, 's1');
  assert.equal(page.registryKeys().length, 1);
  assert.equal((await r2.read(client, 's1')).hasNew, false);
  await r2.dispose(client, 's1');
  assert.equal(page.registryKeys(), null);
});

test('dispose racing with in-flight install cleans up remote key and swallows closed-client errors', async () => {
  const page = createVmPage();
  const baseClient = page.makeClient('c1');
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowClient = {
    async send(method, params, sessionId) {
      if (String(params?.expression || '').includes('baselineIdSet')) {
        markStarted();
        await gate;
      }
      return baseClient.send(method, params, sessionId);
    },
  };

  page.setTurns([{ userId: 'u1', userText: 'q', respId: 'r1', respText: 'done' }]);
  const reader = createResponseReader({ baseline: {} });
  const pending = reader.read(slowClient, 's1');
  await started;
  const disposing = reader.dispose(slowClient, 's1');
  release();
  await pending;
  await disposing;
  assert.equal(page.registryKeys(), null);

  const closedReader = createResponseReader({ baseline: {} });
  await closedReader.dispose({ async send() { throw new Error('CDP closed'); } }, 's1');
});

test('non-default short test intervals use verbatim legacy buildReadResponseScript path', async () => {
  const page = createVmPage();
  const client = page.makeClient('c1');
  page.setTurns([
    { userId: 'u1', userText: 'q1', respId: 'r1', respText: 'visible', hiddenText: 'hidden' },
  ]);

  const reader = createResponseReader({ baseline: {}, pollIntervalMs: 2 });
  const s1 = await reader.read(client, 's1', { finalRead: false });
  const s2 = await reader.read(client, 's1', { finalRead: true });

  assert.equal(s1.text, 'visible');
  assert.match(s2.text, /hidden/);
  assert.equal(page.calls.length, 2);
  assert.ok(page.calls[0].expression.includes('baselineIdSet'));
  assert.ok(page.calls[0].expression.includes('const assistant = extractAssistantContent(last, { skipEmptyInnerText: true })'));
  assert.ok(page.calls[1].expression.includes('baselineIdSet'));
  assert.ok(page.calls[1].expression.includes('const assistant = extractAssistantContent(last, { skipEmptyInnerText: false })'));
  assert.equal(page.registryKeys(), null);
});

test('computeNextPollIntervalMs adapts cleanly using production state fields', () => {
  const base = { now: 100_000, lastProgressAt: 100_000, deadline: 200_000 };
  const snap = { ...base };
  const opts = { pollIntervalMs: 250 };
  assert.equal(computeNextPollIntervalMs(base, opts), 250);
  // Pure function check.
  assert.deepEqual(base, snap);
  assert.deepEqual(opts, { pollIntervalMs: 250 });

  // Fast states stay at 250ms even after long idle.
  const idle = { now: 200_000, lastProgressAt: 100_000, deadline: 300_000 };
  assert.equal(computeNextPollIntervalMs({ ...idle, hasCandidate: true }), 250);
  assert.equal(computeNextPollIntervalMs({ ...idle, hasPendingImages: true }), 250);
  assert.equal(computeNextPollIntervalMs({ ...idle, stableSince: 199_000, stableMs: 2000, stage: 'waiting' }), 250);
  assert.equal(computeNextPollIntervalMs({ ...idle, stage: 'checking' }), 250);

  // Backoff for waiting/generating with no progress.
  assert.equal(computeNextPollIntervalMs({ now: 101_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'generating' }), 250);
  assert.equal(computeNextPollIntervalMs({ now: 104_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'generating' }), 500);
  assert.equal(computeNextPollIntervalMs({ now: 112_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'generating' }), 1000);
  assert.equal(computeNextPollIntervalMs({ now: 135_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'waiting' }), 1500);
  assert.equal(computeNextPollIntervalMs({ now: 170_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'waiting' }), 2000);

  // Backoff for post-tool idle wait.
  assert.equal(computeNextPollIntervalMs({ now: 102_500, lastProgressAt: 100_000, deadline: 300_000, stage: 'after_tool' }), 500);
  assert.equal(computeNextPollIntervalMs({ now: 106_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'after_tool' }), 1000);
  assert.equal(computeNextPollIntervalMs({ now: 125_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'after_tool' }), 1500);
  assert.equal(computeNextPollIntervalMs({ now: 165_000, lastProgressAt: 100_000, deadline: 300_000, stage: 'after_tool' }), 2000);

  // Deadline and stability window clamping prevent overshooting expiry.
  assert.equal(computeNextPollIntervalMs({ now: 199_900, lastProgressAt: 100_000, deadline: 200_000, stage: 'waiting' }), 100);
  assert.equal(computeNextPollIntervalMs({ now: 200_000, lastProgressAt: 100_000, deadline: 200_000, stage: 'waiting' }), 0);
  assert.equal(computeNextPollIntervalMs({ now: 200_500, lastProgressAt: 100_000, deadline: 200_000, stage: 'waiting' }), 0);
  assert.equal(computeNextPollIntervalMs({ now: 101_920, lastProgressAt: 100_000, deadline: 200_000, stableSince: 100_000, stableMs: 2000, stage: 'waiting' }), 80);
  assert.equal(computeNextPollIntervalMs({ now: 102_000, lastProgressAt: 100_000, deadline: 200_000, stableSince: 100_000, stableMs: 2000, stage: 'waiting' }), 0);
  assert.equal(computeNextPollIntervalMs({ now: 102_000, lastProgressAt: 100_000, deadline: 200_000, stableSince: 100_000, stableMs: 2000, stage: 'generating' }), 250);

  // Preserve custom short test intervals without backoff.
  assert.equal(computeNextPollIntervalMs({ ...idle, stage: 'after_tool' }, { pollIntervalMs: 2 }), 2);
  assert.equal(computeNextPollIntervalMs({ ...idle, stage: 'waiting' }, { pollIntervalMs: 10 }), 10);
  assert.equal(computeNextPollIntervalMs({ ...idle, stage: 'generating' }, { pollIntervalMs: 30 }), 30);
});
