import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { DOM_EXTRACT_CLEAN_TEXT_PREAMBLE } from '../dsh-plugin/cdp/dom-selectors.js';
import {
  createGeminiBindingStore, createGeminiCdpLlmAdapter, GEMINI_CDP_PROVIDER_ID, GEMINI_CDP_MODEL_ID,
} from '../dsh-plugin/gemini-cdp-llm.js';
import { createWebTurnWriter } from '../dsh-plugin/host/web-turn-writer.js';
import { createReplyBlocks } from '../dsh-plugin/llm/reply-text.js';
import { importHost } from './helpers/import-agent.mjs';
import { commitCompletedDshTurn, reconcileSyncLedger } from '../dsh-plugin/sync/ledger.js';
import { buildGeminiOutboundPrompt, stripDshPromptWrappers } from '../dsh-plugin/sync/envelope.js';

const sid = 'reply-qa';
const href = 'https://gemini.google.com/app/replyqa';
const chatId = 'app:replyqa';
const user = { id: 'human-1', role: 'user', content: [{ type: 'text', text: 'question' }] };
const testImage = fileURLToPath(new URL('../docs/panel.png', import.meta.url));

test('reply blocks close once and keep their indices through a follow-up and multiple tool calls', () => {
  const turn = { emittedThoughts: '', pendingToolCalls: [], emittedToolCallIds: new Set() };
  const blocks = createReplyBlocks(turn);
  const events = [...blocks.reason('checking'), ...blocks.answer('before'), ...blocks.close()];
  blocks.reset();
  events.push(...blocks.answer('after'));
  turn.pendingToolCalls.push(...['one', 'two'].map(callId => ({ callId, name: 'read', argumentsJson: '{}' })));
  events.push(...blocks.tools(), ...blocks.close());
  const started = events.filter(e => e.type === 'block-start');
  const ended = events.filter(e => e.type === 'block-end');
  assert.deepEqual(started.map(e => e.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(ended.map(e => [e.index, e.block.type]), started.map(e => [e.index, e.blockType]));
  assert.deepEqual(ended.map(e => e.block.text ?? e.block.id), ['checking', 'before', 'after', 'one', 'two']);
  assert.equal(turn.continuationId, 'one');
  assert.deepEqual([...turn.emittedToolCallIds], ['one', 'two']);
  assert.deepEqual(turn.pendingToolCalls, []);
});

// Only the simulated browser advances the clock. The adapter, delivery journal,
// first-frame checks and stream continuation are the production code paths.
function createBrowser(t, frames, { tool = false, settings = {}, ...opts } = {}) {
  const time = Date.now();
  const state = { ticks: 0, seconds: 0, stops: 0, sends: 0, opens: 0, fullReads: [], views: [], settings,
    history: [], writes: [], messages: [user], historyReads: 0, uploads: [], prompts: [], uploaded: 0, cleanups: 0 };
  t.mock.method(Date, 'now', () => time + state.seconds * 1000);
  const store = createGeminiBindingStore({ stateFile: null });
  store.set(sid, { chatUrl: href, tabId: 'tab' });
  const { ctx, writes, events, boundary } = importHost(sid, { lastTurn: 1, messages: state.messages, flush: async () => state.flush?.() });
  state.writes = writes;
  const writer = createWebTurnWriter(ctx, { geminiBindingStore: store, hasActiveTurn: () => state.running });
  t.after(() => writer.dispose());
  let typed = '', submitted = '', adapter;
  const fetchImpl = async url => {
    assert.ok(url.endsWith('/json/list'));
    const tab = { id: 'tab', type: 'page', url: href, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/tab' };
    return { ok: true, json: async () => state.duplicate ? [tab, { ...tab, id: 'duplicate' }] : [tab] };
  };
  function evaluate(x) {
    const base = { ok: true, href, chatId };
    const last = { lastUserId: `u${state.sends + 1}`, lastUserText: submitted || 'old', lastUserPlainText: submitted || 'old',
      lastUserAttachmentCount: state.lastAttachments || 0, userQueryCount: state.sends + 1 };
    if (x.includes('const pairNodesInDocOrder')) {
      state.historyReads++;
      state.beforeHistory?.(state.historyReads);
      return { ...base, turns: state.history, href: state.location || href, busy: !!state.generating, editing: !!state.editing };
    }
    if (x.includes('ready: inputFound')) return { ...base, ...last, ready: true, readyState: 'complete', busy: !!state.generating, hasDraft: false,
      responseCount: 1, responseIds: ['u1'], ...state.baselineOverride };
    if (x.includes('openedMenu') && x.includes('alreadyOpen')) {
      state.opens++;
      state.menu = true;
      return { ...base, found: true, openedMenu: true };
    }
    if (x.includes('hasModelRows') || x.includes('state.efforts')) {
      const options = state.menu ? [{ label: 'Neon', selected: true }] : [];
      return { ...base, menu: !!state.menu, menuCount: Number(!!state.menu), options, hasThinkingLevels: true,
        modelLabel: 'Neon', efforts: state.levels ?? ['low', 'medium', 'high'], reasoningEffort: 'low' };
    }
    if (x.includes('alreadySelected') && !x.includes('sendSels')) {
      return { ...base, found: true, alreadySelected: true, currentText: 'Neon', reasoningEffort: 'low' };
    }
    if (x.includes('at-mentions-menu-redesign-panel')) { typed = ''; return { selected: true, text: 'LocalMCP' }; }
    if (x.includes('attachmentCount: previewCount')) return { ...base, inputFound: true, ready: true, uploading: false, occupied: false, previewCount: state.uploaded };
    if (x.includes('sendSels')) {
      if (state.uploaded && state.blockClick) return { ...base, clicked: false, blocked: true, code: 'SUBMIT_BLOCKED' };
      submitted = typed;
      state.submitted = submitted;
      state.prompts.push(submitted);
      state.lastAttachments = state.uploaded;
      state.uploaded = 0;
      state.sends++;
      if (state.lastAttachments && state.unknownClick) return {};
      return { ...base, clicked: true, selector: 'button.send-button', inputFocused: true, verified: true };
    }
    if (x.includes('baselineIdSet')) {
      const frame = { ...last, href, containerId: last.lastUserId, count: last.userQueryCount, hasNew: true, busy: false, text: '' };
      if (tool) {
        const fire = tool;
        tool = false;
        if (typeof fire === 'function') fire(null, adapter, state);
        else adapter.recordExternalToolCall(sid, { name: 'read', arguments: {}, execResult: { isError: false, content: [] } });
        return { ...frame, busy: true };
      }
      const view = adapter.getSyncState(sid).responseWait;
      state.views.push(view);
      state.fullReads.push(x.includes('const assistant = extractAssistantContent(last, { skipEmptyInnerText: false })'));
      const step = frames[state.ticks++];
      if (!step) throw Error('Unexpected extra poll');
      const { at, callback, ...snapshot } = step;
      state.seconds = at;
      callback?.(view, adapter, state);
      return { ...frame, ...snapshot };
    }
    if (x.includes('const stopSels =')) { state.stops++; return { ...base, clicked: true }; }
    if (x.includes('textMatches') && x.includes("document.execCommand('delete', false)")) state.cleanups++;
    if (x.includes('textMatches') && state.badMention) return { ...base, ok: false, code: 'MENTION_MISMATCH', error: 'bad connector' };
    if (x.includes('textMatches')) return { ...base, inputFound: true, textMatches: true, mentionTool: 'custom_1', hasDraft: true,
      hasTextDraft: !!typed, hasAttachments: !!state.uploaded, attachmentCount: state.uploaded, uploading: false, textLength: typed.length };
    if (x.includes('scrollIntoView')) return { ...base, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0 };
    return base;
  }
  class Browser extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    close() { queueMicrotask(() => this.dispatchEvent(new Event('close'))); }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.method === 'Input.insertText') typed += m.params.text;
      if (m.method === 'Input.dispatchKeyEvent' && m.params.key === 'Escape') state.menu = false;
      let result = {};
      if (m.method === 'Runtime.evaluate') result = m.params.returnByValue === false
        ? { result: state.failUpload ? {} : { objectId: 'file' } } : { result: { value: evaluate(m.params.expression) } };
      if (m.method === 'DOM.requestNode') result = { nodeId: 42 };
      if (m.method === 'DOM.setFileInputFiles') {
        state.uploaded = m.params.files.length;
        state.uploads.push({ at: state.seconds, files: m.params.files, queued: adapter.getPendingImageCounts()[sid] });
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: m.id, result }) })));
    }
  }
  adapter = createGeminiCdpLlmAdapter({ cdpUrl: 'http://127.0.0.1:9222', bindingStore: store,
    getRuntimeSettings: () => state.settings, fetchImpl, WebSocketImpl: Browser, isMainRequest: () => true,
    pollIntervalMs: 2, modelMenuTimeoutMs: 1, onReplyRecovered: writer.appendRecoveredReply,
    canRecoverInterrupted: writer.canRecoverInterrupted, hostTurnCancelled: writer.hostTurnCancelled,
    recoveredLocation: writer.recoveredLocation, captureHostTurn: writer.captureHostTurn,
    getDshConversationTurns: writer.getDshConversationTurns, isSessionBusy: writer.isSessionTurnOpen, ...opts });
  t.after(() => adapter.disposeAllActiveTurns());
  async function run(signal = AbortSignal.timeout(5000), requestMessages = [user]) {
    const req = { provider: GEMINI_CDP_PROVIDER_ID, model: GEMINI_CDP_MODEL_ID, sessionId: sid, messages: requestMessages, signal };
    const chunks = [];
    for await (const ch of adapter.stream(req)) chunks.push(ch);
    if (chunks.at(-1)?.reason?.kind === 'tool-calls') {
      const id = chunks.find(ch => ch.block?.type === 'tool-call').block.id;
      adapter.consumeReplayResult(id);
      const messages = [...requestMessages, { role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'ok' }] }];
      for await (const ch of adapter.stream({ ...req, messages })) chunks.push(ch);
    }
    return { reason: chunks.at(-1)?.reason, text: chunks.filter(ch => ch.type === 'text-delta').map(ch => ch.text).join(''),
      blocks: chunks.filter(ch => ch.block?.type === 'text').map(ch => ch.block.text) };
  }
  return { state, run, adapter, store, events, boundary, writer };
}

function readImage(_, adapter, state) {
  const replayId = adapter.recordExternalToolCall(sid, { name: 'read_image', resultPromise: state.pendingTool, execResult: { content: [] } });
  state.queued = adapter.queueTurnImageDelivery(sid, { path: testImage, replayId });
}
const emptyTools = () => [0, 1, 2].map(at => ({ at, hasNew: false, containerId: 'u1' }));
const answer = start => [0, 1, 3].map(dt => ({ at: start + dt, text: 'seen' }));

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function pauseForTool(t, initial, frames = answer(601)) {
  const h = createBrowser(t, frames, { tool: true, modelMenuTimeoutMs: 1000 });
  const { adapter, state } = h;
  const signal = AbortSignal.timeout(8000);
  const req = { provider: GEMINI_CDP_PROVIDER_ID, sessionId: sid, signal, ...initial, messages: [user] };
  await adapter.recheckSelectionForStep(sid, initial, signal);
  const first = await adapter.prepareCall(req.provider, req.model, signal);
  const sent = await collect(first.stream(req));
  assert.equal(sent.at(-1).reason.kind, 'tool-calls', JSON.stringify(sent.at(-1)));
  const block = sent.find(ch => ch.block?.type === 'tool-call').block;
  adapter.consumeReplayResult(block.id);
  req.messages.push({ role: 'assistant', content: [block] },
    { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'ok' }] });
  if (initial.model === 'web:Neon') assert.deepEqual(adapter.currentModels()[0].reasoningEfforts, ['low', 'medium', 'high']);
  state.seconds = 600;
  return { ...h, req };
}

for (const initial of [{ model: 'web:Neon' }, { model: 'web:Neon', reasoningEffort: 'low' }, { model: GEMINI_CDP_MODEL_ID }]) {
  test(`Neon high selected mid-turn survives TTL only for the open tool continuation from ${initial.model} ${initial.reasoningEffort || 'default'}`, async t => {
    const { adapter, state, req, store } = await pauseForTool(t, initial);
    const { provider, signal } = req;
    const selection = Object.freeze({ model: 'web:Neon', reasoningEffort: 'high' });
    const opens = state.opens;
    await adapter.recheckSelectionForStep(sid, selection, signal);
    const prepare = (s = signal, options) => adapter.prepareCall(provider, selection.model, s, options);
    const prepared = await prepare();
    assert.ok(prepared.model.reasoning?.efforts.some(e => e.id === 'high'));
    assert.equal((await adapter.resolveModel(provider, selection.model)).reasoning, undefined);
    assert.equal((await prepare(new AbortController().signal)).model.reasoning, undefined);
    assert.equal((await prepare(signal, { sessionId: 'other' })).model.reasoning, undefined);
    assert.equal((await prepare(signal, { account: '1' })).model.reasoning, undefined);
    const next = { ...req, ...selection };
    const result = await collect(prepared.stream(next));
    assert.equal(result.at(-1).reason.kind, 'stop', JSON.stringify(result.at(-1)));
    assert.deepEqual(result.filter(ch => ch.block).map(ch => ch.block.text), ['seen']);
    assert.equal(store.get(sid).pendingDelivery, undefined);
    assert.equal((await prepare()).model.reasoning, undefined);
    assert.equal(state.opens, opens);
    assert.equal(state.sends, 1);
    assert.equal(state.stops, 0);
    state.levels = ['low'];
    const fresh = new AbortController().signal;
    await adapter.recheckSelectionForStep(sid, selection, fresh);
    assert.deepEqual((await prepare(fresh)).model.reasoning?.efforts.map(e => e.id), ['low']);
    assert.ok(state.opens > opens);
    assert.equal(state.sends, 1);
  });
}

test('consecutive tools keep one web request across multiple mid-turn changes and expired level checks', async t => {
  const frames = [{ at: 601, callback: (_, adapter) => adapter.recordExternalToolCall(sid, {
    name: 'read', arguments: {}, execResult: { content: [] },
  }) }, ...answer(1201)];
  const { adapter, state, req } = await pauseForTool(t, { model: 'web:Neon' }, frames);
  const { model, provider, signal } = req;
  const opens = state.opens;
  const prepare = async reasoningEffort => {
    await adapter.recheckSelectionForStep(sid, { model, reasoningEffort }, signal);
    return adapter.prepareCall(provider, model, signal);
  };
  const high = await prepare('high');
  const first = await collect(high.stream({ ...req, reasoningEffort: 'high' }));
  assert.equal(first.at(-1).reason.kind, 'tool-calls');
  const block = first.find(c => c.block?.type === 'tool-call').block;
  adapter.consumeReplayResult(block.id);
  req.messages.push({ role: 'assistant', content: [block] }, { role: 'tool', source: { callId: block.id }, content: [] });
  state.seconds = 1200;
  const medium = await prepare('medium');
  assert.deepEqual(medium.model.reasoning.efforts.map(e => e.id), ['medium']);
  assert.equal((await collect(high.stream(req))).at(-1).reason.failure.code, 'STALE_TOOL_CONTINUATION');
  const result = await collect(medium.stream({ ...req, reasoningEffort: 'medium' }));
  assert.equal(result.at(-1).reason.kind, 'stop');
  assert.equal(state.sends, 1);
  assert.equal(state.stops, 0);
  assert.equal(state.opens, opens);
});

test('a prepared continuation cannot start a new send, accept another tool or outlive its batch', async t => {
  const { adapter, state, req } = await pauseForTool(t, { model: GEMINI_CDP_MODEL_ID });
  const selection = { model: 'web:Neon', reasoningEffort: 'high' };
  const { provider, signal } = req;
  await adapter.recheckSelectionForStep(sid, { ...selection, reasoningEffort: 'unknown' }, signal);
  assert.equal((await adapter.prepareCall(provider, selection.model, signal)).model.reasoning, undefined);
  await adapter.recheckSelectionForStep(sid, selection, signal);
  const prepared = await adapter.prepareCall(provider, selection.model, signal);
  const attempt = async patch => (await collect(prepared.stream({ ...req, ...selection, ...patch }))).at(-1).reason;
  for (const patch of [{ sessionId: 'other' }, { model: 'web:Other' }, { messages: [user] }, { signal: new AbortController().signal },
    { messages: [user, { role: 'tool', toolCallId: 'unrelated' }] }]) {
    assert.equal((await attempt(patch)).failure.code, 'STALE_TOOL_CONTINUATION');
  }
  assert.equal((await attempt({})).kind, 'stop');
  assert.equal((await attempt({})).failure.code, 'STALE_TOOL_CONTINUATION');
  assert.equal(state.sends, 1);
  assert.equal(state.stops, 0);
});

test('a late image from a previous request cannot join the new question in the same session', async t => {
  const h = createBrowser(t, answer(0), { tool: (_, adapter, state) => {
    state.queued = adapter.queueTurnImageDelivery(sid, { path: testImage, replayId: 'lmcp_echo_old_turn' });
  } });
  const out = await h.run();
  assert.equal(out.reason.kind, 'stop');
  assert.deepEqual(h.state.queued, { queued: false, position: 0 });
  assert.equal(h.state.uploads.length, 0);
  assert.equal(h.state.sends, 1);
});

test('read_image without a new response node sends once after two idle seconds and anchors both physical questions', async t => {
  const h = createBrowser(t, [...emptyTools(), ...answer(3)], {
    tool: readImage, useDeliveryRoutes: true, ensureSessionExposed: () => ({ alias: 'repo' }),
  });
  const out = await h.run();
  assert.equal(out.reason.kind, 'stop', JSON.stringify(out));
  assert.deepEqual(out.blocks, ['seen']);
  assert.deepEqual(h.state.uploads, [{ at: 2, files: [testImage], queued: 1 }]);
  assert.equal(h.state.sends, 2);
  assert.match(h.state.prompts[1], /<dsh-images source="read_image"/);
  const routes = h.state.prompts.map(text => text.match(/dsh_session="repo~lmcp~([a-f0-9]{24})"/)?.[1]);
  assert.ok(routes.every(Boolean));
  assert.notEqual(routes[0], routes[1]);
  assert.deepEqual(h.state.prompts.map(text => stripDshPromptWrappers(text)), ['question', '']);
  const { syncLedger, pendingDelivery } = h.store.get(sid);
  assert.equal(pendingDelivery, undefined);
  assert.deepEqual(syncLedger.entries.map(e => [e.containerId, e.webTurnIdx, e.completion]), [['u2', 1, 'tool_only'], ['u3', 2, undefined]]);
  const rec = reconcileSyncLedger({ ledger: syncLedger, webTurns: [
    { containerId: 'u2', userText: h.state.prompts[0], assistantText: '' },
    { containerId: 'u3', userText: h.state.prompts[1], assistantText: 'seen' },
    { containerId: 'u4', userText: 'later', assistantText: 'native' },
  ] });
  assert.deepEqual(rec.newWebTurns.map(t => t.containerId), ['u4']);
  assert.equal(h.adapter.getSyncState(sid).failedFollowup, undefined);
});

test('unchanged pre-tool text, running tool and busy page delay image drain until a fresh idle window', async t => {
  let settle;
  const intro = 'checking';
  const h = createBrowser(t, [0, 1, 2, 3, 6, 7, 8, 9, 10, 11].map(at => ({ at, text: intro,
    busy: at === 8, callback: at === 2 ? readImage : at === 6 ? () => settle() : undefined })).concat(answer(12)));
  h.state.pendingTool = new Promise(resolve => { settle = resolve; });
  const out = await h.run();
  assert.deepEqual(out.blocks, [intro, 'seen'], JSON.stringify(out));
  assert.equal(h.state.uploads[0].at, 11);
  assert.equal(h.store.get(sid).syncLedger.entries[0].completion, undefined);
});

for (const [cause, frame] of [['draft', { hasDraft: true }], ['different user turn', { lastUserId: 'other' }], ['changed text', { lastUserText: 'changed' }]]) {
  test(`image delivery stops before upload on ${cause}`, async t => {
    const h = createBrowser(t, [{ at: 0 }, { at: 2, ...frame }], { tool: readImage });
    const out = await h.run();
    assert.equal(out.reason.kind, 'error');
    assert.equal(h.state.sends, 1);
    assert.equal(h.state.uploads.length, 0);
    const failed = h.adapter.getSyncState(sid).failedFollowup;
    assert.equal(failed.imageCount, 1);
    assert.equal(h.adapter.updateFollowup(sid, failed.id, 'arm_followup').ok, false);
    assert.equal(h.adapter.updateFollowup(sid, failed.id, 'discard_followup').ok, true);
    assert.equal(h.adapter.getSyncState(sid).failedFollowup, undefined);
  });
}

test('a failed image upload remains unarmed and is attached once to a deliberately selected future question', async t => {
  const h = createBrowser(t, [...emptyTools(), ...answer(3), ...answer(9)], { tool: readImage });
  h.state.failUpload = true;
  const out = await h.run();
  assert.equal(out.reason.failure?.code, 'ATTACHMENT_UPLOAD_FAILED', JSON.stringify(out));
  assert.equal(h.state.cleanups, 1);
  assert.equal(h.store.get(sid).pendingDelivery, undefined);
  assert.equal(h.store.get(sid).syncLedger.entries.at(-1).completion, 'tool_only');
  const failed = h.adapter.getSyncState(sid).failedFollowup;
  assert.equal(failed.armed, false);
  h.state.failUpload = false;
  const send = id => h.run(undefined, [{ id, role: 'user', content: [{ type: 'text', text: id }] }]);
  assert.equal((await send('ordinary')).reason.kind, 'stop');
  assert.equal(h.state.uploads.length, 0);
  assert.equal(h.adapter.updateFollowup(sid, 'stale', 'arm_followup').ok, false);
  for (const mode of ['arm_followup', 'disarm_followup', 'arm_followup']) assert.equal(h.adapter.updateFollowup(sid, failed.id, mode).ok, true);
  const retry = await send('please retry');
  assert.equal(retry.reason.kind, 'stop', JSON.stringify(retry));
  assert.equal(h.state.uploads.length, 1);
  assert.match(h.state.submitted, /read_image[\s\S]*please retry/);
  assert.equal(h.adapter.getSyncState(sid).failedFollowup, undefined);
});

test('an uncertain second click stays fenced and cannot be silently retried', async t => {
  const h = createBrowser(t, emptyTools(), { tool: readImage });
  h.state.unknownClick = true;
  const out = await h.run();
  assert.equal(out.reason.failure?.code, 'SUBMIT_UNCONFIRMED', JSON.stringify(out));
  const failed = h.adapter.getSyncState(sid).failedFollowup;
  assert.equal(failed.blocked, true);
  assert.equal(h.adapter.updateFollowup(sid, failed.id, 'arm_followup').ok, false);
  assert.ok(h.store.get(sid).pendingDelivery.id);
  assert.equal((await h.run()).reason.kind, 'error');
  assert.equal(h.state.sends, 2);
});

test('a deterministic block on a follow-up keeps the acknowledged nonempty predecessor recoverable', async t => {
  const h = createBrowser(t, [{ at: 0, text: 'intro' }, { at: 1, text: 'intro' }, { at: 2, callback: readImage },
    { at: 3, text: 'intro' }, { at: 5, text: 'intro' }]);
  h.state.blockClick = true;
  assert.equal((await h.run()).reason.failure?.code, 'SUBMIT_BLOCKED');
  const pending = h.store.get(sid).pendingDelivery;
  assert.equal(pending.acknowledged, true);
  assert.equal(pending.containerId, 'u2');
  assert.equal(h.state.sends, 1);
});

test('stable post-tool prose cannot bypass missing user identity or loop past the final read', async t => {
  const h = createBrowser(t, [0, 1, 4, 61, 62].map(at => ({ at, text: 'ready', lastUserId: '' })),
    { tool: readImage, settings: { replyTimeoutMinutes: 1 } });
  assert.equal((await h.run()).reason.failure?.code, 'CDP_TIMEOUT');
  assert.equal(h.state.uploads.length, 0);
  assert.equal(h.state.ticks, 5);
});

const extractText = runInNewContext(`${DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}\nextractCleanText`, { isNoiseEl: () => false });
const codeBlock = textContent => extractText({ nodeType: 1, tagName: 'DIV', childNodes: [{ nodeType: 1, tagName: 'PRE', textContent }] });

for (const lastBusy of [false, true]) {
  test(`growing a code block with the last line arriving while busy=${lastBusy} closes exactly once`, async t => {
    const first = codeBlock('print(1)');
    const final = codeBlock('print(1)\nprint(2)');
    const h = createBrowser(t, [{ at: 0, busy: true, text: first }, { at: 1, busy: true, text: first },
      { at: 2, busy: lastBusy, text: final }, { at: 3, text: final }, { at: 5, text: final }]);
    const out = await h.run();
    assert.equal(out.reason.kind, 'stop');
    assert.equal(out.text, final);
    assert.deepEqual(out.blocks, [final]);
  });
}

for (const [initial, final] of [['The answer was A.', 'Correction: the answer is B.'],
  ['删除这段文字', '删除'], ['运行工具', '运行**工具**'], ['| key | value |\n| --- | --- |', '| key | value | note |\n| --- | --- | --- |']]) {
  test(`a late rewrite of ${initial} replaces the block and cannot confirm the old preview`, async t => {
    const h = createBrowser(t, [{ at: 0, busy: true, text: initial }, { at: 1, busy: true, text: initial },
      { at: 2, busy: true, text: 'intermediate' }, { at: 3, text: final }, { at: 5, text: final }], { flushSession: async () => {} });
    const out = await h.run();
    assert.deepEqual(out.blocks, [final]);
    assert.equal(out.text, initial);
    const assistant = { role: 'assistant', id: 'a', content: [{ type: 'text', text: initial }] };
    h.state.messages.push(assistant);
    assert.equal(await h.adapter.confirmSessionDelivery(sid), false);
    assistant.content[0].text = final;
    assert.equal(await h.adapter.confirmSessionDelivery(sid), true);
  });
}

test('a replacement after tool replay only rewrites the current step', async t => {
  const intro = 'I will check.';
  const h = createBrowser(t, [{ at: 0, busy: true, text: intro }, { at: 1, busy: true, text: intro },
    { at: 2, callback: (_, a) => a.recordExternalToolCall(sid, { name: 'read', execResult: { content: [] } }) },
    { at: 3, text: intro + ' result A' }, { at: 4, text: intro + ' result A' },
    { at: 5, text: intro + ' result B' }, { at: 8, text: intro + ' result B' }]);
  assert.deepEqual((await h.run()).blocks, [intro, ' result B']);
});

for (const [intro, final, answer] of [
  ['可以，我查一下。', '可以', '可以'],
  ['正在核对配置。', '正在**核对**配置。\n\n配置已更新。', '\n\n配置已更新。'],
  ['检查 `config`。', '检查 config。\n\n已完成。', '\n\n已完成。'],
  ['第一点。', '另一个结论。\n\n第二点。', '另一个结论。\n\n第二点。'],
]) {
  test(`after a tool, preserve the final answer when the previous panel changes from ${intro}`, async t => {
    const h = createBrowser(t, [{ at: 0, busy: true, text: intro }, { at: 1, busy: true, text: intro },
      { at: 2, callback: (_, a) => a.recordExternalToolCall(sid, { name: 'read', execResult: { content: [] } }) },
      { at: 3, text: final }, { at: 4, text: final }, { at: 6, text: final }], { flushSession: async () => {} });
    const out = await h.run();
    assert.equal(out.reason.kind, 'stop');
    assert.deepEqual(out.blocks, [intro, answer]);
    h.state.messages.push({ id: 'a1', role: 'assistant', content: intro }, { id: 'a2', role: 'assistant', content: answer });
    assert.equal(await h.adapter.confirmSessionDelivery(sid), true);
  });
}

test('post-tool reply arriving five minutes later stays in the same browser turn', async t => {
  const h = createBrowser(t, [{ at: 0, busy: true }, { at: 35 }, { at: 80 }, { at: 250 },
    { at: 300, text: 'answer' }, { at: 301, text: 'answer' }, { at: 302, text: 'answer' }, { at: 304, text: 'answer' }], { tool: true });
  const out = await h.run();
  assert.equal(out.reason.kind, 'stop', JSON.stringify(out));
  assert.equal(out.text, 'answer');
  assert.equal(h.state.sends, 1);
  assert.ok(h.state.views.some(v => v?.stage === 'after_tool'));
  assert.equal(h.adapter.getSyncState(sid).responseWait, undefined);
});

test('a recycled transient first frame never reaches the stream or the final block', async t => {
  const h = createBrowser(t, [{ at: 0, busy: true, text: 'stale'.repeat(180) }, { at: 1, busy: true },
    { at: 2, text: 'unrelated' }, { at: 3, text: 'new' }, { at: 4, text: 'new answer' },
    { at: 5, text: 'new answer' }, { at: 7, text: 'new answer' }]);
  const out = await h.run();
  assert.equal(out.text, 'new answer');
  assert.deepEqual(out.blocks, ['new answer']);
});

test('busy snapshots extend the wait past 15 minutes, then an idle answer settles in two seconds', async t => {
  const h = createBrowser(t, [{ at: 899, busy: true }, { at: 1200, busy: true }, { at: 1900, busy: true },
    { at: 2000, text: 'ok' }, { at: 2001, text: 'ok' }, { at: 2002, text: 'ok' }, { at: 2003, text: 'ok' }]);
  const out = await h.run();
  assert.equal(out.text, 'ok');
  assert.equal(h.state.stops, 0);
  assert.equal(h.state.seconds, 2003);
});

test('idle timeout performs a final read, preserves the page and keeps the confirmed delivery recoverable', async t => {
  const h = createBrowser(t, [{ at: 0 }, { at: 899 }, { at: 900 }, { at: 901 }]);
  const out = await h.run();
  assert.equal(out.reason.failure.code, 'CDP_TIMEOUT');
  assert.equal(out.reason.failure.retryable, false);
  assert.equal(h.state.views.at(-1).stage, 'checking');
  assert.deepEqual(h.state.fullReads, [false, false, false, true]);
  assert.equal(h.state.seconds, 901);
  assert.equal(h.state.stops, 0);
  assert.equal(h.store.get(sid).pendingDelivery.acknowledged, true);
  assert.equal(h.adapter.getSyncState(sid).canRecoverReply, true);
});

test('last-chance full read still requires a confirmed, stable answer and respects per-turn settings', async t => {
  const h = createBrowser(t, [{ at: 0, callback: (_, __, s) => { s.settings.replyTimeoutMinutes = 20; } }, { at: 60 },
    { at: 61, text: 'late' }, { at: 62, text: 'late' }, { at: 63, text: 'late' }, { at: 66, text: 'late' }], { settings: { replyTimeoutMinutes: 1 } });
  assert.equal((await h.run()).text, 'late');
  assert.equal(h.state.views[2].stage, 'checking');
  assert.ok(h.state.fullReads.slice(2).every(Boolean));
  assert.equal(h.state.stops, 0);
});

test('tool idle time restarts after generation and can exceed the general inactivity window', async t => {
  const h = createBrowser(t, [{ at: 0 }, { at: 90, busy: true }, { at: 120 }, { at: 239 }, { at: 240 }, { at: 241 }],
    { tool: true, settings: { replyTimeoutMinutes: 1, postToolTimeoutMinutes: 2 } });
  const out = await h.run();
  assert.equal(out.reason.failure.code, 'CDP_TIMEOUT');
  assert.equal(h.state.seconds, 241);
  assert.deepEqual(h.state.fullReads, [false, false, false, false, false, true]);
  assert.equal(h.state.stops, 0);
  assert.equal(h.state.sends, 1);
});

test('a stop during CDP evaluation is scoped to this wait, preserves the page and discards the in-flight frame', async t => {
  const results = [];
  const h = createBrowser(t, [{ at: 0, text: 'candidate' }, { at: 1, text: 'candidate', callback(view, adapter) {
    results.push(adapter.stopWaiting('other', view.id), adapter.stopWaiting(sid, 'stale'),
      adapter.stopWaiting(sid, view.id), adapter.stopWaiting(sid, view.id));
  } }]);
  const out = await h.run();
  assert.equal(out.reason.kind, 'aborted');
  assert.equal(out.text, '');
  assert.deepEqual(results.map(r => r.status), ['stale_confirmation', 'stale_confirmation', 'wait_stopped', 'stale_confirmation']);
  assert.equal(h.state.stops, 0);
  assert.equal(h.adapter.getSyncState(sid).canRecoverReply, true);
});

test('the first frame after a tool must be consecutive, grow from the same container and survive a recycled frame', async t => {
  const h = createBrowser(t, [{ at: 0, text: 'old', containerId: 'old' }, { at: 1, text: 'old' },
    { at: 2, recycledText: true, text: 'old' }, { at: 3, text: 'old' }, { at: 4, text: 'real' },
    { at: 5, text: 'real text' }, { at: 6, text: 'real text' }, { at: 8, text: 'real text' }], { tool: true });
  const out = await h.run();
  assert.equal(out.text, 'real text');
  assert.equal(out.reason.kind, 'stop');
});

test('an immediate local stop retains the submission proof before the first reply poll completes', async t => {
  const h = createBrowser(t, [{ at: 0, callback: (view, adapter) => adapter.stopWaiting(sid, view.id) }], { useDeliveryRoutes: true });
  assert.equal((await h.run()).reason.kind, 'aborted');
  assert.equal(h.adapter.getSyncState(sid).canRecoverReply, true);
  assert.equal(h.store.get(sid).pendingDelivery.containerId, 'u2');
  assert.equal(h.adapter.getSyncState(sid).detached, undefined);
  assert.equal(h.state.stops, 0);
  const { syncToken } = h.adapter.getSyncState(sid);
  const reads = h.state.historyReads;
  const tool = startBridgeTool(h, 5);
  await h.adapter.pollInterruptedReply(sid);
  assert.equal(h.adapter.receiveReply(sid, 'resume_reply', syncToken).ok, false);
  assert.equal((await h.adapter.syncSessionFromWeb(sid, { mode: 'recover_reply', syncToken })).status, 'reply_pending');
  assert.equal(h.state.historyReads, reads);
  await tool.end();
  assert.equal(h.store.get(sid).toolActivity, undefined);
});

test('native cancellation still stops the confirmed web generation and cannot publish an in-flight reply', async t => {
  const controller = new AbortController();
  const h = createBrowser(t, [{ at: 0, busy: true, text: 'pending' },
    { at: 1, busy: true, text: 'pending reply', callback: () => controller.abort() }]);
  const out = await h.run(controller.signal);
  assert.equal(out.reason.kind, 'aborted');
  assert.equal(out.text, '');
  assert.equal(h.state.stops, 1);
  assert.equal(h.adapter.getSyncState(sid).canRecoverReply, false);
  assert.equal(h.adapter.getSyncState(sid).detached, undefined);
});

test('unchanged pre-tool text cannot finish a turn or renew the default ten-minute wait', async t => {
  const old = 'I will check';
  const h = createBrowser(t, [{ at: 0, text: old, busy: true }, { at: 1, text: old, busy: true },
    { at: 2, text: 'discard me', callback: (_, adapter) => adapter.recordExternalToolCall(sid, {
      name: 'read', arguments: {}, execResult: { isError: false, content: [] },
    }) }, { at: 3, text: old }, { at: 600, text: old }, { at: 603, text: old }, { at: 604, text: old }]);
  const out = await h.run();
  assert.equal(out.reason.failure?.code, 'CDP_TIMEOUT');
  assert.deepEqual(out.blocks, [old]);
  assert.equal(h.state.seconds, 604);
  assert.equal(h.state.stops, 0);
  assert.notEqual(h.state.views.at(-1).id, h.state.views[0].id);
  assert.equal(h.state.fullReads.at(-1), true);
  h.state.history = [{ containerId: 'u2', userText: h.state.submitted, assistantText: old }];
  const intent = { mode: 'recover_reply', syncToken: h.adapter.getSyncState(sid).syncToken };
  assert.equal((await h.adapter.syncSessionFromWeb(sid, intent)).status, 'reply_pending');
  assert.equal(h.state.writes.length, 0);
  assert.equal(JSON.stringify(h.store.get(sid)).includes(old), false);
});

async function timedOutBrowser(t, opts) {
  const h = createBrowser(t, [{ at: 0 }, { at: 900 }, { at: 901 }], { stableMs: 1, ...opts });
  commitCompletedDshTurn(h.store, sid, { chatUrl: href, tabId: 'tab', containerId: 'u1',
    latestUserText: 'old', finalText: 'old response', webTurnIdx: 0, deliveryId: 'old-send', dshPairCount: 0 });
  const out = await h.run();
  assert.equal(out.reason.failure?.code, 'CDP_TIMEOUT');
  const binding = h.store.get(sid);
  assert.equal(binding.pendingDelivery.userMessageId, user.id);
  h.state.history = [{ containerId: 'u1', userText: 'old', assistantText: 'old response' },
    { containerId: 'u2', userText: h.state.submitted, assistantText: 'now complete', userAttachmentCount: 0 }];
  const syncToken = h.adapter.getSyncState(sid).syncToken;
  const recover = (opts = {}) => h.adapter.syncSessionFromWeb(sid, { mode: 'recover_reply', syncToken, ...opts });
  return { ...h, binding, recover };
}

test('connector evidence survives reload and is isolated by account, browser source and mention name', async t => {
  const { adapter, state, store, run } = createBrowser(t, answer(0), { stableMs: 1 });
  const reloaded = () => createGeminiCdpLlmAdapter({ cdpUrl: 'http://127.0.0.1:9222', bindingStore: store,
    getRuntimeSettings: () => state.settings });
  assert.equal(adapter.connectorStatus(href), 'unknown');
  state.badMention = true;
  assert.equal((await run()).reason.failure.code, 'MENTION_MISMATCH');
  assert.equal(state.sends, 0);
  assert.equal(reloaded().connectorStatus(href), 'failed');
  state.badMention = false;
  assert.equal((await run()).reason.kind, 'stop');
  assert.equal(state.sends, 1);
  const next = reloaded();
  assert.equal(next.connectorStatus(href), 'ok');
  assert.equal(next.connectorStatus('https://gemini.google.com/u/1/app/other'), 'unknown');
  for (const settings of [{ cdpUrl: 'http://127.0.0.1:9777' }, { chromeProfileDir: 'changed' }, { mcpMentionName: 'AnotherBridge' }]) {
    state.settings = settings;
    assert.equal(next.connectorStatus(href), 'unknown');
  }
  state.settings = {};
  assert.equal(next.connectorStatus(), 'ok');
  assert.doesNotMatch(JSON.stringify(store.getMeta('connectorChecks')), /LocalMCP|gemini|9222|question/);
});

function startBridgeTool(h, i, overrides) {
  let resolve;
  const resultPromise = new Promise(r => { resolve = r; });
  const meta = { name: 'pwsh', arguments: { command: 'PRIVATE_INPUT' }, callId: `localmcp_${i.toString(16).padStart(12, '0')}`,
    deliveryId: h.store.get(sid).pendingDelivery.id, startedAt: Date.now(), resultPromise, ...overrides };
  const echo = h.adapter.recordExternalToolCall(sid, meta);
  return { meta, echo, async end(isError = false) {
    resolve({ isError, content: [{ type: 'text', text: 'PRIVATE_OUTPUT' }], error: { message: 'PRIVATE_ERROR' } });
    await resultPromise;
  } };
}

test('detached receive follows the original web turn, blocks premature recovery and archives only safe missing calls', async t => {
  const h = await timedOutBrowser(t, { useDeliveryRoutes: true, ensureSessionExposed: () => ({ alias: 'repo' }) });
  const { state, store, adapter, binding, recover, writer } = h;
  const pending = binding.pendingDelivery;
  assert.match(pending.toolRoute, /^[a-f0-9]{24}$/);
  assert.ok(state.submitted.includes(`dsh_session="repo~lmcp~${pending.toolRoute}"`));
  assert.equal(stripDshPromptWrappers(state.submitted), 'question');
  const view = () => adapter.getSyncState(sid);
  const { syncToken } = view();
  const details = () => adapter.getCdpActivity(sid, { syncToken });
  const tick = async (seconds = 2) => { state.seconds += seconds; await adapter.pollInterruptedReply(sid); };
  const tail = state.history[1];
  const original = tail.assistantText;
  const opens = state.opens;
  state.generating = true;
  tail.assistantText = 'PRIVATE_DRAFT';
  await tick();
  assert.equal(view().detached.phase, 'working');
  assert.equal(details().replyText, undefined);
  assert.equal(adapter.receiveReply(sid, 'resume_reply', 'stale').ok, false);
  assert.equal(adapter.receiveReply(sid, 'resume_reply', syncToken).status, 'reply_receiving');
  tail.assistantText += ' in progress';
  await tick();
  assert.equal(details().replyText, tail.assistantText);
  assert.equal(adapter.receiveReply(sid, 'pause_reply', syncToken).status, 'reply_paused');
  assert.equal(details().replyText, undefined);
  adapter.receiveReply(sid, 'resume_reply', syncToken);
  const one = startBridgeTool(h, 1);
  assert.equal(one.echo, null);
  assert.equal(adapter.recordExternalToolCall(sid, one.meta), null);
  assert.equal(view().detached.running, 1);
  assert.equal(view().detached.tool, 'pwsh');
  const two = startBridgeTool(h, 2, { name: 'read' });
  const other = startBridgeTool(h, 3, { deliveryId: 'foreign', name: 'foreign' });
  const unknown = startBridgeTool(h, 4, { deliveryId: undefined, name: 'unattributed' });
  assert.equal(view().detached.running, 2);
  assert.equal(view().detached.unverified, 1);
  assert.equal(view().detached.count, 2);
  assert.equal(details().calls.length, 2);
  assert.equal(adapter.getCdpActivity('foreign', { syncToken }).ok, false);
  assert.equal(adapter.getCdpActivity(sid, { syncToken: 'stale' }).ok, false);
  await Promise.all([unknown.end(), other.end(), two.end(true)]);
  state.generating = false;
  await tick(610);
  assert.equal(view().detached.phase, 'stalled');
  assert.equal((await recover()).status, 'reply_pending');
  await one.end();
  assert.equal(view().detached.failed, 1);
  assert.equal(view().detached.phase, 'working');
  assert.equal((await recover()).status, 'reply_pending');
  await tick(7);
  assert.equal((await recover()).status, 'reply_pending', 'text from before the tool is not an answer');
  tail.assistantText = original;
  await tick();
  assert.notEqual(view().detached.phase, 'ready');
  await tick();
  assert.equal(view().detached.phase, 'ready');
  assert.equal(details().replyText, original);
  assert.equal(state.writes.length, 0);
  assert.equal((await recover()).status, 'reply_recovered');
  assert.equal(state.sends, 1);
  assert.equal(state.opens, opens);
  assert.equal(state.stops, 0);
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(view().detached, undefined);
  assert.equal(details().ok, false);
  const [record] = view().recoveredTools;
  assert.equal(record.count, 2);
  assert.equal(record.failed, 1);
  assert.equal(h.events[record.seq][1].message.id, record.assistantMessageId);
  assert.equal(record.turn, 2);
  const next = createGeminiCdpLlmAdapter({ bindingStore: store, recoveredLocation: writer.recoveredLocation });
  const restored = next.getCdpActivity(sid, { id: record.id });
  assert.deepEqual(restored.calls.map(c => [c.name, c.status]), [['pwsh', 'success'], ['read', 'failed']]);
  assert.ok(restored.calls[0].durationMs >= 610000);
  assert.equal(next.getCdpActivity(sid, { id: 'another' }).ok, false);
  assert.equal(next.getCdpActivity('another', { id: record.id }).ok, false);
  const prompt = buildGeminiOutboundPrompt({ messages: [...state.messages, { ...user, id: 'again' }], sessionId: sid });
  assert.doesNotMatch(prompt.promptText, /pwsh|lmcp~|localmcp_|PRIVATE_/);
  assert.doesNotMatch(JSON.stringify([restored, store.get(sid), view()]), /PRIVATE_|foreign|unattributed|now complete/);
  state.seconds += 31 * 86400;
  assert.equal(next.getSyncState(sid).recoveredTools, undefined);
  assert.equal(next.getCdpActivity(sid, { id: record.id }).ok, false);
});

test('activity cannot cross a changed page, cancellation or stale delivery and a racing tool stops an import', async t => {
  const h = await timedOutBrowser(t, { useDeliveryRoutes: true });
  const { adapter, store, binding, state, recover } = h;
  const { syncToken } = adapter.getSyncState(sid);
  const activity = () => adapter.getCdpActivity(sid, { syncToken });
  adapter.receiveReply(sid, 'resume_reply', syncToken);
  await adapter.pollInterruptedReply(sid);
  state.seconds++;
  await adapter.pollInterruptedReply(sid);
  assert.equal(activity().phase, 'ready');
  assert.ok(activity().replyText);
  state.duplicate = true;
  await adapter.pollInterruptedReply(sid);
  assert.equal(activity().phase, 'unknown');
  assert.equal(activity().replyText, undefined);
  assert.equal((await recover()).status, 'tab_not_open');
  state.duplicate = false;
  state.history.push({ userText: 'another', containerId: 'u3', assistantText: 'foreign' });
  await adapter.pollInterruptedReply(sid);
  assert.equal(activity().replyText, undefined);
  const displaced = startBridgeTool(h, 1);
  assert.equal(activity().calls.length, 0);
  await displaced.end();
  state.history.pop();
  await adapter.pollInterruptedReply(sid);
  let tool;
  state.beforeHistory = () => { tool ??= startBridgeTool(h, 2); };
  assert.equal((await recover()).status, 'reply_pending');
  assert.equal(state.writes.length, 0);
  assert.equal(activity().calls[0].status, 'running');
  const next = createGeminiCdpLlmAdapter({ bindingStore: store });
  assert.equal(next.getCdpActivity(sid, { syncToken }).calls[0].status, 'unknown');
  store.set(sid, { pendingDelivery: { ...binding.pendingDelivery, cancelled: true } });
  assert.equal(activity().ok, false);
  assert.equal(adapter.receiveReply(sid, 'resume_reply', syncToken).ok, false);
  store.set(sid, { pendingDelivery: { ...binding.pendingDelivery, id: 'new' } });
  const after = store.get(sid);
  await tool.end();
  assert.deepEqual(store.get(sid), after);
  assert.equal(activity().ok, false);
  assert.equal(adapter.getSyncState(sid).detached.count, 0);
});

test('native cards stay native, while unreported calls survive Host disposal without tool replay', async t => {
  let first;
  const h = createBrowser(t, [], { useDeliveryRoutes: true, tool: () => { first = startBridgeTool(h, 10); } });
  const { adapter, state } = h;
  const req = { provider: GEMINI_CDP_PROVIDER_ID, model: GEMINI_CDP_MODEL_ID, sessionId: sid, messages: [user], signal: AbortSignal.timeout(5000) };
  const chunks = await collect(adapter.stream(req));
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
  assert.ok(chunks.some(c => c.block?.id === first.echo));
  const second = startBridgeTool(h, 11, { name: 'glob' });
  const untagged = startBridgeTool(h, 12, { name: 'unattributed', deliveryId: undefined });
  await adapter.disposeActiveTurn(sid);
  const view = () => adapter.getSyncState(sid);
  assert.equal(view().detached.running, 2);
  assert.equal(view().detached.count, 1);
  assert.equal(view().detached.unverified, 1);
  assert.doesNotMatch(JSON.stringify(h.store.get(sid)), /unattributed|PRIVATE_INPUT/);
  assert.equal(adapter.consumeReplayResult(second.echo), null);
  await first.end();
  adapter.clearSyncState(sid, { keepMonitor: true });
  assert.equal(view().detached.tool, 'glob');
  await second.end();
  assert.equal(view().detached.running, 0);
  assert.equal(view().detached.unverified, 1);
  await untagged.end();
  assert.equal(view().detached.unverified, 0);
  const calls = adapter.getCdpActivity(sid, { syncToken: view().syncToken }).calls;
  assert.deepEqual(calls.map(c => c.id), [second.meta.callId]);
  assert.equal(calls[0].status, 'success');
  assert.equal(state.sends, 1);
  assert.equal(state.stops, 0);
});

test('web cancellation is final and a changed preview must survive a second matching read', async t => {
  const { adapter, state, store, recover } = await timedOutBrowser(t);
  const { syncToken } = adapter.getSyncState(sid);
  const read = async () => {
    state.seconds += 3;
    await adapter.pollInterruptedReply(sid);
    return adapter.getCdpActivity(sid, { syncToken });
  };
  const tail = state.history[1];
  state.generating = true;
  adapter.receiveReply(sid, 'resume_reply', syncToken);
  assert.equal((await read()).replyText, undefined);
  tail.assistantText = 'rewrite';
  assert.equal((await read()).replyText, undefined);
  assert.equal((await read()).replyText, 'rewrite');
  state.editing = true;
  assert.equal((await read()).replyText, undefined);
  state.editing = false;
  state.generating = false;
  tail.terminal = 'stopped';
  assert.equal((await read()).ok, false);
  delete tail.terminal;
  assert.equal((await read()).ok, false);
  assert.equal(store.get(sid).pendingDelivery.cancelled, true);
  assert.equal((await recover()).status, 'stale_confirmation');
  assert.equal(state.writes.length, 0);
});

test('an automatic monitor can start after the first UI read and stops without a delayed import', async t => {
  const { adapter, state, binding, store } = await timedOutBrowser(t);
  const initialReads = state.historyReads;
  const firstRead = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('missing background read')), 3000);
    state.beforeHistory = () => { clearTimeout(timer); resolve(); };
  });
  const stop = adapter.startReplyMonitor();
  try {
    await firstRead;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(adapter.getSyncState(sid).detached.phase, 'checking');
    assert.equal(state.historyReads, initialReads + 1);
    assert.equal(state.writes.length, 0);
    assert.equal(state.sends, 1);
    assert.deepEqual(store.get(sid), binding);
  } finally { stop(); }
});

test('activity storage limits preserve failure totals and never persist calls with unverified origins', async t => {
  const h = await timedOutBrowser(t, { useDeliveryRoutes: true });
  const { adapter, store, state } = h;
  const { syncToken } = adapter.getSyncState(sid);
  for (let i = 1; i <= 204; i++) await startBridgeTool(h, i).end(i <= 5);
  const summary = adapter.getSyncState(sid).detached;
  const details = adapter.getCdpActivity(sid, { syncToken });
  assert.equal(summary.count, 204);
  assert.equal(summary.failed, 5);
  assert.equal(details.calls.length, 200);
  assert.equal(details.truncated, 4);
  assert.equal(details.calls[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(store.get(sid)), /PRIVATE_/);
  state.seconds += 31 * 86400;
  assert.equal(adapter.getSyncState(sid).detached.count, 0);
  assert.equal(store.get(sid).toolActivity, undefined);
});

test('a legacy interrupted delivery needs the original failed DSH effort check and tool echo for explicit recovery', async t => {
  const { adapter, store, binding, boundary, events, state } = await timedOutBrowser(t);
  const pending = { ...binding.pendingDelivery, interrupted: true };
  store.set(sid, { pendingDelivery: pending });
  const reason = { kind: 'error', error: { code: 'UNSUPPORTED_REASONING_EFFORT' } };
  const call = { toolCallId: 'lmcp_echo_fixture' };
  events.push(['turn/start', { turn: 1 }], ['user/message', user], ['tool/result', { turn: 1, message: call }],
    ['step/start', { turn: 1, step: 2 }], ['step/end', { turn: 1, step: 2 }], ['turn/end', { turn: 1, reason }]);
  boundary.lastStepBoundary = { kind: 'end', seq: 4 };
  const view = () => adapter.getSyncState(sid);
  const syncToken = view().syncToken;
  const recover = () => adapter.syncSessionFromWeb(sid, { mode: 'recover_reply', syncToken });
  assert.equal(view().canRecoverReply, true);
  assert.equal((await adapter.syncSessionFromWeb(sid, { mode: 'auto_pull' })).status, 'interrupted');
  for (const patch of [{ cancelled: true }, { userMessageId: 'another' }, { earlier: [{}] }, { containerId: 'undefined' }]) {
    store.set(sid, { pendingDelivery: { ...pending, ...patch } });
    assert.equal(view().canRecoverReply, false);
    assert.equal((await recover()).status, 'stale_confirmation');
  }
  store.set(sid, { pendingDelivery: pending });
  for (const event of [{ kind: 'aborted' }, { kind: 'error', error: { code: 'OTHER' } }]) {
    events.at(-1)[1].reason = event;
    assert.equal(view().canRecoverReply, false);
    assert.equal((await recover()).status, 'stale_confirmation');
  }
  events.at(-1)[1].reason = reason;
  call.toolCallId = 'other';
  assert.equal(view().canRecoverReply, false);
  call.toolCallId = 'lmcp_echo_fixture';
  assert.equal(state.historyReads, 0);
  state.history[1].terminal = 'stopped';
  assert.equal((await recover()).status, 'reply_pending');
  delete state.history[1].terminal;
  state.flush = () => { throw Error('interrupted flush'); };
  assert.equal((await recover()).status, 'unavailable');
  state.flush = undefined;
  assert.equal((await recover()).status, 'reply_recovered');
  assert.equal((await recover()).status, 'stale_confirmation');
  assert.equal(state.sends, 1);
  assert.equal(state.writes.length, 1);
  assert.equal(store.get(sid).pendingDelivery, undefined);
});

test('recovery appends only one assistant message, flushes, and commits exactly the acknowledged attempt', async t => {
  const { adapter, recover, store, binding, state } = await timedOutBrowser(t);
  assert.equal((await adapter.syncSessionFromWeb(sid, { mode: 'auto_pull' })).status, 'delivery_unknown');
  assert.equal((await recover({ syncToken: undefined })).status, 'stale_confirmation');
  assert.equal(state.historyReads, 0);
  const results = await Promise.all([recover(), recover()]);
  assert.deepEqual(results.map(r => r.status), ['reply_recovered', 'stale_confirmation'], JSON.stringify(results));
  assert.equal(state.historyReads, 2);
  assert.equal(state.sends, 1);
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.writes[0].map(e => e[0]), ['step/start', 'assistant/message', 'step/end']);
  assert.equal(state.messages[1].content[0].text, 'now complete');
  const after = store.get(sid);
  assert.equal(after.pendingDelivery, undefined);
  assert.equal(after.syncLedger.entries.at(-1).deliveryId, binding.pendingDelivery.id);
  assert.equal(after.syncLedger.entries.at(-1).userMessageId, user.id);
  assert.equal(after.syncLedger.entries.at(-1).assistantMessageIds[0], state.messages[1].id);
  assert.equal(after.syncLedger.watermark.webTurnCount, 2);
  assert.equal(after.syncLedger.watermark.dshTurnCount, 1);
  assert.deepEqual(after.contextReceipt, binding.contextReceipt);
  assert.equal(adapter.getSyncState(sid).syncStatus, 'in_sync');
  assert.equal(JSON.stringify(after).includes('now complete'), false);
});

test('failed disk flush is retryable without duplicating the recovered assistant message', async t => {
  const { recover, store, state } = await timedOutBrowser(t);
  state.flush = () => { throw Error('mock disk failure'); };
  assert.equal((await recover()).status, 'unavailable');
  assert.ok(store.get(sid).pendingDelivery);
  state.flush = undefined;
  assert.equal((await recover()).status, 'reply_recovered');
  assert.equal(state.writes.length, 1);
  assert.equal(state.sends, 1);
});

test('a later local question, an existing answer or a revised web anchor produces only a scoped preview', async t => {
  const { recover, store, binding, state, adapter } = await timedOutBrowser(t);
  for (const local of [{ ...user, id: 'later' }, { id: 'model', role: 'assistant', content: [{ type: 'text', text: 'other' }] }, null]) {
    if (local) state.messages.push(local);
    else state.history[0].assistantText = 'edited elsewhere';
    const result = await recover();
    assert.equal(result.status, 'reply_preview');
    assert.equal(result.replyText, 'now complete');
    if (local) state.messages.pop();
  }
  assert.deepEqual(store.get(sid), binding);
  assert.equal(state.writes.length, 0);
  assert.equal(state.sends, 1);
  assert.equal(JSON.stringify(adapter.getSyncState(sid)).includes('now complete'), false);
});

test('recovery rejects an unverified, moving, stopped, recycled, busy or displaced web answer', async t => {
  const { recover, store, state, binding } = await timedOutBrowser(t);
  const history = state.history;
  for (const patch of [{ containerId: 'wrong' }, { userText: 'different' }, { assistantText: '' }, { terminal: 'stopped' },
    { terminal: 'failed' }, { recycledText: true }, { userAttachmentCount: 1 }]) {
    state.history = [history[0], { ...history[1], ...patch }];
    const res = await recover();
    assert.equal(res.status, 'reply_pending');
    assert.ok(!res.replyText);
  }
  state.history = [...history, history[1]];
  assert.equal((await recover()).status, 'reply_pending');
  state.history = history;
  state.running = true;
  assert.equal((await recover()).status, 'busy');
  state.running = false;
  state.generating = true;
  assert.equal((await recover()).status, 'reply_pending');
  state.generating = false;
  state.location = 'https://gemini.google.com/app/other';
  assert.equal((await recover()).status, 'tab_navigated');
  state.location = href;
  state.historyReads = 0;
  state.beforeHistory = i => { if (i === 2) state.history[1].assistantText += ' changing'; };
  assert.equal((await recover()).status, 'reply_pending');
  assert.deepEqual(store.get(sid), binding);
  state.beforeHistory = () => store.set(sid, { pendingDelivery: { ...binding.pendingDelivery, id: 'new-delivery' } });
  assert.equal((await recover()).status, 'stale_confirmation');
  assert.equal(state.writes.length, 0);
  assert.equal(state.sends, 1);
});
