import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdmissionGate, startActiveSync } from '../dsh-plugin/host/admission.js';
import { createWebTurnWriter } from '../dsh-plugin/host/web-turn-writer.js';
import { createSyncCoordinator } from '../dsh-plugin/sync/coordinator.js';
import { createDeliveryJournal, settleReviewedDelivery } from '../dsh-plugin/sync/delivery.js';
import { commitCompletedDshTurn, createGeminiBindingStore, reconcileSyncLedger } from '../dsh-plugin/sync/ledger.js';
import { buildFollowupEnvelope, buildGeminiOutboundPrompt, extractMidTurnInjections, formatImageDeliveryManifest, GEMINI_CDP_PROVIDER_ID, hashText, normalizeForHash } from '../dsh-plugin/sync/envelope.js';
import { createHistoryPort } from '../dsh-plugin/cdp/history.js';
import { importHost } from './helpers/import-agent.mjs';

const sid = 'fixture';
const chatUrl = 'https://gemini.google.com/app/fixture';
const web = (containerId, userText = 'A', assistantText = 'B') => ({ containerId, userText, assistantText });
const user = (text, id = 'user') => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }], id });
const reply = (text, id = 'reply', provider = GEMINI_CDP_PROVIDER_ID) => ({
  role: 'assistant', source: { kind: 'model', provider }, content: [{ type: 'text', text }], id,
});

// Only the DSH and browser boundaries are fakes. Admission, host writes,
// reconciliation, receipts, storage and the send fence are the shipped modules.
function harness() {
  const store = createGeminiBindingStore({ stateFile: null });
  store.set(sid, { chatUrl });
  const statuses = [];
  const page = { turns: [web('web1')] };
  const state = { wakes: 0, flushes: 0, fail: false };
  const flushSession = async () => { state.flushes++; if (state.fail) throw new Error('flush failed'); };
  const { ctx, agent, messages, events } = importHost(sid, { flush: flushSession, onWake: () => state.wakes++ });
  agent.model.current = () => ({ provider: GEMINI_CDP_PROVIDER_ID, model: 'web:test' });
  const getAgent = ctx.agents.get;
  const writer = createWebTurnWriter(ctx, { geminiBindingStore: store });
  const status = (_, name) => statuses.push(name);
  const readDsh = writer.getDshConversationTurns;
  const journal = () => createDeliveryJournal({ store, readDsh, flushSession, status });
  const { sync, token } = createSyncCoordinator({ store, readDsh, readWeb: async () => page, status, locks: new Map(),
    busy: (id, inspect) => !inspect && writer.isSessionTurnOpen(id), recover: journal().recover, writeDsh: writer.appendWebTurnsToDshSession });
  const gate = createAdmissionGate({ bindingStore: store, getAgent, adapter: { syncSessionFromWeb: sync, confirmSessionDelivery: journal().recover } });
  const admit = (input, provider = GEMINI_CDP_PROVIDER_ID) => gate.admit({ agent, messages: [input], step: 1, modelSelection: { provider } });
  const delivery = () => ({ sessionId: sid, tab: { id: 'tab' }, binding: store.get(sid), expectedChatId: 'app:fixture',
    baselineUserCount: 1, mentionName: 'LocalMCP', contextReceipt: { targetMessageIds: ['user'] } });
  return { state, messages, page, events, statuses, store, agent, gate, admit, journal, delivery, writer,
    token: () => token(sid), texts: () => messages.map(m => m.content[0].text), sync: (mode, syncToken) => sync(sid, { mode, syncToken }) };
}

test('web A/B before DSH C/D: hold the actual input, import only when idle, checkpoint before credit', async () => {
  const h = harness();
  const c = user('C');
  h.agent.status = 'running';
  assert.equal(await h.admit(c), false);
  assert.equal(h.agent.inbox.nextTurn[0], c);
  assert.deepEqual(h.events, []);
  h.agent.status = 'idle';
  await Promise.all([h.gate.idle(h.agent), h.gate.idle(h.agent)]);
  assert.equal(h.state.wakes, 1);
  assert.deepEqual(h.texts(), ['A', 'B']);
  assert.equal(h.state.flushes, 1);
  assert.equal(await h.admit(h.agent.inbox.nextTurn.shift()), true);
  h.messages.push(c);
  const prompt = buildGeminiOutboundPrompt({ messages: h.messages, binding: h.store.get(sid), sessionId: sid });
  assert.equal(prompt.promptText, 'C');
  const j = h.journal(), turn = h.delivery();
  turn.contextReceipt = prompt.contextReceipt;
  j.prepare(turn, prompt.promptText, { lastUserId: 'web1' });
  assert.equal(j.observe(turn, { lastUserId: 'web1', userQueryCount: 1, lastUserText: 'C', href: chatUrl }), false);
  const snap = { lastUserId: 'web2', userQueryCount: 2, lastUserText: '@LocalMCP C', href: chatUrl, hasNew: true };
  assert.equal(j.observe(turn, snap), true);
  assert.ok(h.store.get(sid).contextReceipt, 'context receipt must persist at user-turn acknowledgement, before reply capture');
  j.finish(turn, { chatUrl, finalText: 'D', containerId: 'web2', webTurnIdx: 1, extraEntries: [] });
  assert.equal(await j.recover(sid), false);
  assert.equal(h.store.get(sid).syncLedger.watermark.webTurnCount, 1);
  h.messages.push(reply('D'));
  h.page.turns.push(web('web2', snap.lastUserText, 'D'));
  h.state.fail = true;
  await assert.rejects(j.recover(sid), /flush failed/);
  assert.ok(h.store.get(sid).pendingDelivery.checkpoint);
  h.state.fail = false;
  assert.equal(await h.journal().recover(sid), true);
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.store.get(sid).syncLedger.entries.at(-1).assistantMessageIds[0], 'reply');
  assert.deepEqual(h.texts(), ['A', 'B', 'C', 'D']);
});

test('failed import flush and two idle retries do not duplicate identical exchanges', async () => {
  const h = harness();
  h.page.turns.push(web('web2'));
  h.state.fail = true;
  assert.equal((await h.sync('pull')).status, 'unavailable');
  assert.equal(h.store.get(sid).syncLedger, undefined);
  h.state.fail = false;
  const results = await Promise.all([h.sync('auto_pull'), h.sync('pull')]);
  assert.deepEqual(results.map(r => r.status), ['pulled', 'in_sync']);
  assert.deepEqual(h.texts(), ['A', 'B', 'A', 'B']);
  assert.equal(new Set(h.messages.map(m => m.id)).size, 4);
  assert.equal(h.store.get(sid).syncLedger.watermark.webTurnCount, 2);
});

test('gap, draft, cancelled queue and unavailable browser do not wake a different request', async () => {
  const h = harness();
  h.page.turns.push(web('hole', '', 'orphan'), web('tail'));
  assert.equal((await h.sync('pull')).status, 'incomplete');
  assert.deepEqual(h.events, []);
  h.page.turns.length = 1;
  h.page.hasDraft = true;
  assert.equal(await h.admit(user('C')), false);
  h.page.hasDraft = false;
  h.gate.resume(sid, await h.sync('auto_pull'));
  assert.equal(h.state.wakes, 0);
  h.agent.inbox.nextTurn.splice(0, 1, user('E', 'other'));
  h.gate.resume(sid, await h.sync('pull'), { manual: true });
  assert.equal(h.state.wakes, 0);
  h.page.status = 'unavailable';
  await assert.rejects(h.admit(user('C'), 'other-provider'), /已阻止发送/);
  assert.equal(await h.admit(user('C', 'local'), 'other-provider'), true);
  assert.equal(await h.admit(user('C')), false);
});

test('conflict, explicit merge, and revision preserve local context and original history', async () => {
  const h = harness();
  h.messages.push(user('local'), reply('other reply', 'other', 'other-provider'));
  for (const mode of ['auto_pull', 'pull', 'pull_only', 'preflight']) assert.equal((await h.sync(mode)).status, 'diverged');
  assert.deepEqual(h.events, []);
  assert.equal((await h.sync('merge')).pulledCount, 1);
  assert.equal((await h.sync('pull')).status, 'dsh_ahead');
  const out = buildGeminiOutboundPrompt({ messages: [...h.messages, user('next', 'next')], binding: h.store.get(sid), sessionId: sid });
  assert.match(out.promptText, /other reply/);
  h.page.turns[0].assistantText = 'B2';
  assert.equal((await h.sync('auto_pull')).status, 'history_edited');
  assert.equal((await h.sync('accept_revision')).status, 'dsh_ahead');
  assert.deepEqual(h.texts(), ['local', 'other reply', 'A', 'B']);
  assert.equal(h.store.get(sid).syncLedger.revisions.length, 1);
});

// One DSH question, two physical sends. The first response had no prose when
// read_image finished. The second carries the image and the saved final reply.
function completedImageFollowup() {
  const h = harness();
  const question = '@LocalMCP <dsh-bind>first</dsh-bind> inspect';
  const image = '@LocalMCP <dsh-bind>second</dsh-bind> ' + formatImageDeliveryManifest([{ name: 'fixture.png' }]);
  const commit = (idx, text, details) => commitCompletedDshTurn(h.store, sid, {
    chatUrl, webTurnIdx: idx, userHash: hashText(normalizeForHash(text)), userMessageId: 'user',
    containerId: `c${idx}`, deliveryId: `send${idx}`, ...details,
  });
  commit(0, question, { completion: 'tool_only', finalText: '' });
  commit(1, image, { finalText: 'final answer', assistantMessageIds: ['reply'], dshPairCount: 1 });
  h.messages.push(user('inspect'), reply('final answer'));
  h.page.turns = [web('c0', question, 'late tool commentary'),
    { ...web('c1', image, 'final answer'), userAttachmentCount: 1 }];
  return h;
}

test('a late tool reply before a verified image follow-up fills one hash and preserves the queue and final answer', async () => {
  const h = completedImageFollowup();
  const queued = user('next question', 'next');
  h.agent.inbox.nextTurn.push(queued);
  const before = h.store.set(sid, { admissionCheckPending: true,
    parkedInputs: [{ id: queued.id, provider: GEMINI_CDP_PROVIDER_ID, chatUrl, auto: false, parkedAt: 123 }],
    contextReceipt: { targetMessageIds: ['user'] } });
  await h.sync('peek');
  assert.deepEqual(h.store.get(sid), before, 'peek is read only');
  const result = await h.sync('auto_pull');
  assert.equal(result.status, 'in_sync');
  h.gate.resume(sid, result);
  assert.equal(h.state.wakes, 0, 'an old manual hold cannot silently send');
  const after = h.store.get(sid);
  const expected = structuredClone(before.syncLedger);
  expected.entries[0].assistantHash = hashText('late tool commentary');
  delete expected.entries[0].completion;
  assert.deepEqual(after.syncLedger, expected, 'only fill the missing fingerprint, never store the web body');
  assert.deepEqual(after.parkedInputs, before.parkedInputs);
  assert.deepEqual(after.contextReceipt, before.contextReceipt);
  assert.equal(after.admissionCheckPending, undefined);
  assert.deepEqual(h.agent.inbox.nextTurn, [queued]);
  assert.deepEqual(h.texts(), ['inspect', 'final answer']);
  assert.equal((await h.sync('before_send')).status, 'in_sync');
  assert.deepEqual(h.store.get(sid), after);
  assert.equal(await h.admit(h.agent.inbox.nextTurn.shift()), true);
  h.page.turns[0].assistantText = 'regenerated later';
  assert.equal((await h.sync('preflight')).status, 'history_edited', 'only the first fill is automatic');
  assert.deepEqual(h.events, []);
});

test('a late tool reply does not waive review for a different question, changed history or uncertain image delivery', async () => {
  const cases = {
    'different input': ([, last]) => { last.userMessageId = 'another'; },
    'same delivery': ([first, last]) => { last.deliveryId = first.deliveryId; },
    'already has a local answer': ([first]) => { first.assistantMessageIds = ['early']; },
    'no local confirmation': ([, last]) => { delete last.assistantMessageIds; },
    'different local answer': (entries, turns, h) => { h.messages[1] = reply('different'); },
    'different local answer id': (entries, turns, h) => { h.messages[1] = reply('final answer', 'other'); },
    'lost tool marker': ([first]) => { delete first.completion; },
    'changed wrapper': (_, [first]) => { first.userText = first.userText.replace('first', 'changed'); },
    'replaced container': (_, [first]) => { first.containerId = 'other'; },
    'changed final reply': (_, [, last]) => { last.assistantText = 'new final'; },
    'terminal marker': (_, [first]) => { first.terminal = 'failed'; },
    'recycled response': (_, [first]) => { first.recycledText = true; },
    'no attachment': (_, [, last]) => { last.userAttachmentCount = 0; },
    'no tool manifest': ([, e], [, last]) => { last.userText = 'ordinary upload'; e.userHash = hashText(last.userText); },
    'metadata only': ([, e], [, last]) => {
      last.userText = last.userText.replace('cdp-native-upload', 'metadata-only');
      e.userHash = hashText(normalizeForHash(last.userText));
    },
    'missing continuation': (_, turns) => { turns.pop(); },
    'not settled': (_, [, last]) => { last.streaming = true; },
    'unsettled tail': (_, turns) => { turns.push(web('tail', 'next', '')); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = completedImageFollowup();
    const { syncLedger } = h.store.get(sid);
    change(syncLedger.entries, h.page.turns, h);
    const before = h.store.set(sid, { syncLedger });
    const result = await h.sync('preflight');
    assert.ok(['history_edited', 'incomplete'].includes(result.status), `${name}: ${result.status}`);
    assert.deepEqual(h.store.get(sid), before, name);
    assert.deepEqual(h.events, [], name);
  }
});

test('late tool replies respect admission, native web additions and unrelated edits in the same scan', async () => {
  const h = completedImageFollowup();
  assert.equal((await h.sync('before_send')).status, 'in_sync');
  assert.equal(h.store.get(sid).admissionCheckPending, undefined);
  assert.equal(h.store.get(sid).syncLedger.entries[0].assistantHash, hashText('late tool commentary'));

  const other = completedImageFollowup();
  other.page.turns.push(web('tail', 'web question', 'web reply'));
  assert.equal((await other.sync('pull')).pulledCount, 1);
  assert.deepEqual(other.texts(), ['inspect', 'final answer', 'web question', 'web reply']);
  assert.equal((await other.sync('auto_pull')).status, 'in_sync');

  const mixed = completedImageFollowup();
  const before = commitCompletedDshTurn(mixed.store, sid, {
    chatUrl, webTurnIdx: 2, containerId: 'c2', deliveryId: 'send2', latestUserText: 'later', finalText: 'original',
  });
  mixed.page.turns.push(web('c2', 'later', 'edited'));
  assert.equal((await mixed.sync('pull')).status, 'history_edited');
  assert.deepEqual(mixed.store.get(sid), before);
});

test('late tool reply writes fail closed on stale snapshots and storage failures', async () => {
  const h = completedImageFollowup();
  const before = h.store.get(sid);
  assert.equal((await h.sync('pull', 'stale')).status, 'stale_confirmation');
  const scan = h.sync('preflight');
  const pending = h.store.set(sid, { pendingDelivery: { id: 'new-send' } });
  assert.equal((await scan).status, 'stale_confirmation');
  assert.deepEqual(h.store.get(sid), pending);
  h.store.set(sid, { pendingDelivery: undefined });
  const set = h.store.set;
  for (const fail of [() => null, () => { throw new Error('write failed'); }]) {
    h.store.set = fail;
    assert.equal((await h.sync('preflight')).status, 'unavailable');
    assert.deepEqual(h.store.get(sid).syncLedger, before.syncLedger);
  }
  h.store.set = set;
  assert.equal((await h.sync('preflight')).status, 'in_sync');
  assert.deepEqual(h.events, []);
});

test('confirmation is scoped to the observed text and pending delivery, not just status and counts', async () => {
  const h = harness();
  h.messages.push(user('local'), reply('local answer', 'other', 'other-provider'));
  assert.equal((await h.sync('pull')).status, 'diverged');
  const merge = h.token();
  h.page.turns[0].assistantText = 'C';
  assert.equal((await h.sync('merge', merge)).status, 'diverged');
  assert.deepEqual(h.events, []);
  assert.notEqual(h.token(), merge);
  assert.equal((await h.sync('merge', h.token())).pulledCount, 1);
  h.page.turns[0].assistantText = 'D';
  assert.equal((await h.sync('pull')).status, 'history_edited');
  const revision = h.token();
  h.page.turns[0].assistantText = 'E';
  assert.equal((await h.sync('accept_revision', revision)).status, 'history_edited');
  assert.equal(h.store.get(sid).syncLedger.revisions.length, 0);
  assert.equal((await h.sync('accept_revision', h.token())).status, 'dsh_ahead');
  assert.deepEqual(h.texts(), ['local', 'local answer', 'A', 'C']);
  h.store.set(sid, { pendingDelivery: { id: 'first' } });
  const unlock = h.token();
  h.store.set(sid, { pendingDelivery: { id: 'second' } });
  for (const mode of ['retry_delivery', 'rebind_fresh']) {
    assert.equal((await h.sync(mode, unlock)).status, 'stale_confirmation');
    assert.equal(h.store.get(sid).pendingDelivery.id, 'second');
  }
  assert.equal((await h.sync('retry_delivery', h.token())).status, 'delivery_cleared');
});

test('same web slot can cycle B → C → B → C without confusing a new revision with a retry', async () => {
  const h = harness();
  await h.sync('pull');
  h.page.turns[0].userText = '';
  assert.equal((await h.sync('pull')).status, 'incomplete');
  h.page.turns[0].userText = 'A';
  for (const answer of ['C', 'B', 'C']) {
    h.page.turns[0].assistantText = answer;
    assert.equal((await h.sync('pull')).status, 'history_edited');
    assert.equal((await h.sync('accept_revision', h.token())).status, 'in_sync');
    assert.equal((await h.sync('pull')).status, 'in_sync');
  }
  assert.equal(new Set(h.store.get(sid).syncLedger.revisions.map(r => r.revisionId)).size, 3);
  assert.deepEqual(h.texts(), ['A', 'B']);
});

test('new user evidence rejects a repeated baseline ID and multiple unaccounted arrivals', () => {
  const h = harness(), j = h.journal(), turn = h.delivery();
  j.prepare(turn, 'C', { lastUserId: 'web1' });
  const snap = { href: chatUrl, lastUserId: 'web1', userQueryCount: 2, lastUserText: 'C' };
  assert.equal(j.observe(turn, snap), false);
  assert.throws(() => j.observe(turn, { ...snap, lastUserId: 'web3', userQueryCount: 3 }), /多条/);
  assert.equal(turn.phase, 'sending');
});

test('provisional Gemini user ID upgrade stays the same turn; a real new question still stops reception', () => {
  const h = harness(), j = h.journal(), turn = h.delivery();
  j.prepare(turn, '@LocalMCP C', { lastUserId: 'web1' });
  const ackSnap = {
    href: chatUrl, lastUserId: 'user-query-content-undefined',
    userQueryCount: 2, lastUserText: '@LocalMCP C', hasNew: true,
  };
  assert.equal(j.observe(turn, ackSnap), true);
  assert.equal(turn.phase, 'generating');
  assert.equal(h.store.get(sid).pendingDelivery.containerId, '', 'never persist the temporary Angular placeholder ID');

  // Simulate an already-persisted placeholder ID from an in-flight delivery.
  turn.ackUserId = 'user-query-content-undefined';
  h.store.set(sid, { pendingDelivery: { ...h.store.get(sid).pendingDelivery, containerId: 'user-query-content-undefined' } });
  const stableSnap = { ...ackSnap, lastUserId: 'web-real-2', containerId: 'web-real-2' };
  assert.equal(j.observe(turn, stableSnap), true);
  assert.equal(turn.ackUserId, 'web-real-2');
  assert.equal(h.store.get(sid).pendingDelivery.containerId, 'web-real-2');
  assert.equal(j.observe(turn, stableSnap), true);

  assert.throws(() => j.observe(turn, { ...stableSnap, lastUserText: 'another question' }), /另一条提问/);
});

test('reviewed delivery with a saved provisional container ID settles against the stable page container', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const sidR = 'reviewed-legacy-temp';
  const reviewedTurn = {
    index: 1, containerId: 'stable-container-2', userText: 'LocalMCP  测试', assistantText: '已收到测试。',
  };
  const userHash = hashText(normalizeForHash(reviewedTurn.userText));
  const baseBinding = {
    chatUrl,
    syncLedger: {
      version: 2,
      watermark: { webTurnCount: 1, dshTurnCount: 0 },
      revisions: [],
      entries: [{
        webTurnIdx: 0, origin: 'web', containerId: 'web1',
        userHash: hashText(normalizeForHash('A')), assistantHash: hashText(normalizeForHash('B')),
      }],
    },
    reviewedDelivery: {
      id: 'delivery-legacy-temp', acknowledged: true,
      containerId: 'user-query-content-undefined', userHash,
      checkpoint: {
        proof: 'old-proof',
        contextReceipt: {
          version: 2, includedMessageIds: ['sync-u-1', 'sync-a-1'], targetMessageIds: ['u-1'],
          syncIncludedMessageIds: ['sync-u-1', 'sync-a-1'], deliveredPairs: [],
          lastAnchorMessageId: 'sync-u-1', systemHash: 'sys-1',
          mergedDeliveredMessageIds: ['older-delivered', 'sync-u-1', 'sync-a-1'],
        },
      },
    },
  };
  store.set(sidR, baseBinding);
  const webTurns = [web('web1', 'A', 'B'), reviewedTurn];
  const rec = reconcileSyncLedger({ ledger: store.get(sidR).syncLedger, webTurns, dshTurns: [] });
  assert.equal(rec.newWebTurns.length, 1);
  const settled = settleReviewedDelivery(store, sidR, store.get(sidR), rec, webTurns);
  assert.ok(settled, 'acknowledged delivery must settle, not stall as incomplete');
  assert.equal(settled.reviewedDelivery, undefined);
  assert.equal(settled.syncLedger.watermark.webTurnCount, 2);
  const added = settled.syncLedger.entries.at(-1);
  assert.equal(added.webTurnIdx, 1);
  assert.equal(added.containerId, 'stable-container-2');
  assert.equal(added.completion, 'interrupted');
  assert.ok(settled.contextReceipt, 'reviewed completion keeps the delivered context receipt');
  assert.ok(settled.contextReceipt.mergedDeliveredMessageIds.includes('sync-u-1'));
  assert.ok(settled.contextReceipt.mergedDeliveredMessageIds.includes('sync-a-1'));
  assert.ok(settled.contextReceipt.mergedDeliveredMessageIds.includes('older-delivered'));

  // A genuinely different stable container still refuses to anchor.
  store.set(sidR, baseBinding);
  const wrongContainer = { ...baseBinding.reviewedDelivery, containerId: 'another-real-container' };
  store.set(sidR, { reviewedDelivery: wrongContainer });
  assert.equal(settleReviewedDelivery(store, sidR, store.get(sidR), rec, webTurns), null);
});

test('reviewed delivery without a matching page turn remains fenced instead of being silently cleared', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const sidSlow = 'reviewed-slow';
  store.set(sidSlow, {
    chatUrl,
    syncLedger: { version: 2, watermark: { webTurnCount: 0, dshTurnCount: 0 }, revisions: [], entries: [] },
    reviewedDelivery: {
      id: 'slow-delivery', acknowledged: false, userHash: '',
      promptHash: hashText(normalizeForHash('C')), mention: 'LocalMCP', containerId: '',
    },
  });
  assert.equal(settleReviewedDelivery(store, sidSlow, store.get(sidSlow), { newWebTurns: [] }, []), null);
  assert.ok(store.get(sidSlow).reviewedDelivery, 'must keep waiting for the slow send to appear');
  const page = [{ index: 0, containerId: 'stable-slow', userText: 'LocalMCP  C', assistantText: 'D' }];
  const settled = settleReviewedDelivery(store, sidSlow, store.get(sidSlow), {
    newWebTurns: [{ webTurnIdx: 0, index: 0, containerId: 'stable-slow' }],
  }, page);
  assert.ok(settled);
  assert.equal(settled.reviewedDelivery, undefined);
  assert.equal(settled.syncLedger.watermark.webTurnCount, 1);
});

test('write-ahead delivery fence is idempotent for one prompt and can be cancelled when proven unsent', () => {
  const h = harness(), j = h.journal(), turn = h.delivery();
  j.prepare(turn, 'C', { lastUserId: 'web1' });
  const id = turn.deliveryId;
  assert.ok(id && h.store.get(sid).pendingDelivery);
  j.prepare(turn, 'C', { lastUserId: 'web1' });
  assert.equal(turn.deliveryId, id);
  assert.equal(h.store.get(sid).pendingDelivery.id, id);
  j.cancelUnsent(turn);
  assert.equal(h.store.get(sid).pendingDelivery, undefined);
  assert.equal(turn.deliveryId, '');
});

test('parked Gemini input survives reload metadata and refuses to execute under a local model', async () => {
  const store = createGeminiBindingStore({ stateFile: null });
  store.set(sid, { chatUrl });
  const input = user('C');
  const agent = {
    id: sid, status: 'idle', wake() {},
    inbox: { nextTurn: [], nextStep: [], splice(target, index, count, items) {
      this[target === 'next-turn' ? 'nextTurn' : 'nextStep'].splice(index, count, ...items);
    } },
  };
  const adapter = { syncSessionFromWeb: async () => ({ status: 'draft' }), confirmSessionDelivery: async () => false };
  const gate1 = createAdmissionGate({ bindingStore: store, getAgent: () => agent, adapter });
  assert.equal(await gate1.admit({ agent, messages: [input], step: 1, modelSelection: { provider: GEMINI_CDP_PROVIDER_ID } }), false);
  assert.equal(store.get(sid).parkedInputs[0].id, 'user');
  // Simulate plugin reload: a fresh gate has empty in-memory held map but disk metadata remains.
  const gate2 = createAdmissionGate({ bindingStore: store, getAgent: () => agent, adapter });
  await assert.rejects(
    () => gate2.admit({ agent, messages: [input], step: 1, modelSelection: { provider: 'workbuddy' } }),
    /原定发送到 Gemini Web/,
  );
  assert.equal(store.get(sid).parkedInputs?.[0]?.id, 'user');
});

test('completed delivery recovers when Gemini rewrote its final DOM answer after DSH kept the streamed text', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal(), turn = h.delivery();
  turn.contextReceipt = {
    version: 2, deliveryKind: 'user', includedMessageIds: ['sync-u', 'sync-a', 'target-user'],
    syncIncludedMessageIds: ['sync-u', 'sync-a'], targetMessageIds: ['target-user'],
    deliveredPairs: [], lastAnchorMessageId: 'sync-u', systemHash: 'sys-hash',
    mergedDeliveredMessageIds: ['sync-u', 'sync-a', 'target-user'], mergedDeliveredPairs: [], mergedDeliveredContextHashes: [],
  };
  h.messages.push(user('C', 'target-user'));
  j.prepare(turn, 'C', { lastUserId: 'web1' });
  j.observe(turn, { lastUserText: 'C', lastUserId: 'web2', userQueryCount: 2, href: chatUrl });
  j.finish(turn, {
    chatUrl, containerId: 'web2', webTurnIdx: 1, extraEntries: [],
    finalText: 'Shorter final DOM answer',
    streamedTexts: ['Longer streamed answer kept by the Host', 'Shorter final DOM answer'],
  });
  const pending = h.store.get(sid).pendingDelivery;
  assert.ok(pending.checkpoint.alternateProofs.length >= 2);
  assert.doesNotMatch(JSON.stringify(pending), /Longer streamed answer kept by the Host/);
  h.messages.push(reply('Longer streamed answer kept by the Host', 'assistant-streamed'));
  assert.equal(await h.journal().recover(sid), true);
  assert.equal(h.store.get(sid).pendingDelivery, undefined);
  assert.ok(h.store.get(sid).contextReceipt.mergedDeliveredMessageIds.includes('sync-u'));
  assert.ok(h.store.get(sid).contextReceipt.mergedDeliveredMessageIds.includes('sync-a'));
});

test('bounded receipts do not resurrect old exchanges or drop a budget omission or a later local fork', () => {
  const previous = [user('ancient', 'old'), reply('old reply', 'old-a', 'other'),
    user('skipped', 'omit'), reply('omitted reply', 'omit-a', 'other'), user('last sent', 'anchor'), reply('ok'),
    user('fork', 'new'), reply('local fork', 'new-a', 'other'), user('web', 'websync_u_1'), reply('web reply', 'websync_a_1')];
  const binding = { chatUrl, contextReceipt: { version: 2, lastAnchorMessageId: 'anchor', omittedSyncMessageIds: ['omit', 'omit-a'],
    mergedDeliveredMessageIds: Array.from({ length: 500 }, (_, n) => `prior-${n}`) } };
  const out = buildGeminiOutboundPrompt({ messages: [...previous, user('next', 'next')], binding, sessionId: sid });
  assert.doesNotMatch(out.promptText, /ancient/);
  assert.match(out.promptText, /omitted reply/);
  assert.match(out.promptText, /local fork/);
});

test('late busy web generation still requires a merge after the reply settles', async () => {
  const h = harness();
  h.messages.push(user('C'));
  h.page.status = 'web_busy';
  assert.equal((await h.sync('before_send')).status, 'web_busy');
  delete h.page.status;
  assert.equal((await h.sync('auto_pull')).status, 'diverged');
  assert.deepEqual(h.events, []);
  assert.equal((await h.sync('merge', h.token())).pulledCount, 1);
  assert.equal(h.store.get(sid).admissionCheckPending, undefined);
});

test('late change after admission persists a conflict rather than backfilling on idle', async () => {
  const h = harness();
  h.messages.push(user('C'));
  assert.equal((await h.sync('before_send')).status, 'diverged');
  assert.equal((await h.sync('auto_pull')).status, 'diverged');
  assert.deepEqual(h.texts(), ['C']);
  assert.equal((await h.sync('merge')).pulledCount, 1);
});

test('real writer recovered websync_a_ turn after a carried-in local exchange peeks in_sync and next web turn is web_ahead', async () => {
  const h = harness();
  // Carried-in local exchange present in DSH transcript before the recovered Gemini turn.
  h.messages.push(user('local Q', 'u-local'), reply('local A', 'a-local', 'other-provider'));
  h.messages.push(user('next Q', 'u-next'));
  h.store.set(sid, {
    pendingDelivery: {
      id: 'del-recover-combo',
      userMessageId: 'u-next',
      userHash: hashText(normalizeForHash('next Q')),
      containerId: 'web-rec-1',
    },
  });
  const written = await h.writer.appendRecoveredReply(sid, 'recovered A', {
    chatUrl, deliveryId: 'del-recover-combo', userMessageId: 'u-next',
  });
  assert.match(written.assistantMessageId, /^websync_a_/);
  commitCompletedDshTurn(h.store, sid, {
    chatUrl,
    tabId: 'tab',
    containerId: 'web-rec-1',
    webTurnIdx: 0,
    latestUserText: 'next Q',
    finalText: 'recovered A',
    deliveryId: 'del-recover-combo',
    userMessageId: 'u-next',
    assistantMessageIds: [written.assistantMessageId],
    dshPairCount: written.nextDshTurnCount,
    syncedCount: written.syncedCount,
  });
  h.page.turns = [web('web-rec-1', 'next Q', 'recovered A')];
  assert.equal((await h.sync('peek')).status, 'in_sync');
  assert.equal((await h.sync('pull')).status, 'in_sync');

  h.page.turns.push(web('web-next-2', 'follow Q', 'follow A'));
  assert.equal((await h.sync('peek')).status, 'web_ahead');
  assert.equal((await h.sync('auto_pull')).pulledCount, 1);
  assert.deepEqual(h.texts(), ['local Q', 'local A', 'next Q', 'recovered A', 'follow Q', 'follow A']);
});

test('same-container edit with tail truncation requires accept_revision confirmation in coordinator', async () => {
  const h = harness();
  h.page.turns = [web('c0', 'Q0', 'A0'), web('c1', 'Q1', 'A1'), web('c2', 'Q2', 'A2')];
  assert.equal((await h.sync('pull')).pulledCount, 3);

  // Ordinary tail missing stays incomplete.
  h.page.turns = [web('c0', 'Q0', 'A0'), web('c1', 'Q1', 'A1')];
  assert.equal((await h.sync('pull')).status, 'incomplete');
  assert.equal((await h.sync('accept_revision', h.token())).status, 'incomplete');

  // Same-container edit + missing tail enters history_edited and waits for valid accept_revision token.
  h.page.turns = [web('c0', 'Q0', 'A0'), web('c1', 'Q1-edit', 'A1-edit')];
  assert.equal((await h.sync('auto_pull')).status, 'history_edited');
  const staleTok = h.token();
  h.page.turns[1].assistantText = 'A1-edit-2';
  assert.equal((await h.sync('accept_revision', staleTok)).status, 'history_edited');
  assert.equal(h.store.get(sid).syncLedger.watermark.webTurnCount, 3);

  assert.equal((await h.sync('accept_revision', h.token())).status, 'in_sync');
  assert.equal(h.store.get(sid).syncLedger.watermark.webTurnCount, 2);
  assert.ok(h.store.get(sid).syncLedger.revisions.some((r) => r.kind === 'fork_superseded' && r.webTurnIdx === 2));
  assert.equal((await h.sync('pull')).status, 'in_sync');
});

test('withdrawn before_send conflict cleared by pull does not poison next web turn while preserving real conflicts', async () => {
  const h = harness();
  h.page.turns = [web('web0', 'A0', 'B0')];
  assert.equal((await h.sync('pull')).pulledCount, 1);

  // before_send observes W1 conflict and persists afterAdmission with conflict identity (no raw text).
  h.messages.push(user('C'));
  h.page.turns.push(web('web1', 'secret-web-q', 'secret-web-a'));
  const first = await h.sync('before_send');
  assert.equal(first.status, 'diverged');
  const div = h.store.get(sid).syncLedger.divergence;
  assert.equal(div.afterAdmission, true);
  assert.ok(typeof div.conflictId === 'string' && div.conflictId.length > 0);
  assert.doesNotMatch(JSON.stringify(div), /secret-web-/);

  // Real conflict still present => stays diverged.
  assert.equal((await h.sync('auto_pull')).status, 'diverged');

  // Replace W1 with W2 without an intervening pull => stays diverged and updates conflictId.
  h.page.turns = [web('web0', 'A0', 'B0'), web('web2', 'W2', 'B2')];
  assert.equal((await h.sync('auto_pull')).status, 'diverged');
  assert.notEqual(h.store.get(sid).syncLedger.divergence.conflictId, div.conflictId);

  // Withdraw conflicting web turn: peek stays read-only, stale pull refuses to clear, real pull clears.
  h.page.turns = [web('web0', 'A0', 'B0')];
  assert.equal((await h.sync('peek')).status, 'in_sync');
  assert.equal(h.store.get(sid).syncLedger.diverged, true);
  assert.equal((await h.sync('pull', 'stale-token')).status, 'stale_confirmation');
  assert.equal(h.store.get(sid).syncLedger.diverged, true);

  assert.equal((await h.sync('pull')).status, 'in_sync');
  assert.equal(h.store.get(sid).syncLedger.diverged, false);
  assert.equal(h.store.get(sid).syncLedger.divergence, null);

  // A brand-new web turn now pulls cleanly instead of hitting stale afterAdmission.
  h.page.turns.push(web('web3', 'W3', 'B3'));
  assert.equal((await h.sync('peek')).status, 'web_ahead');
  assert.equal((await h.sync('auto_pull')).pulledCount, 1);

  // Real DSH+web conflict is still detected after the stale flag was cleared.
  h.messages.push(user('local Q', 'u-local-real'), reply('local answer', 'a-local', 'other-provider'));
  h.page.turns.push(web('web4', 'W4', 'B4'));
  assert.equal((await h.sync('auto_pull')).status, 'diverged');
});

test('unknown outcome fences sends across restarts; explicit unlock never wakes or imports an envelope', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal(), turn = h.delivery();
  const prompt = '<dsh-system mode="full">private instruction</dsh-system>\nC';
  j.prepare(turn, prompt, { lastUserId: 'web1' });
  assert.throws(() => j.prepare(h.delivery(), prompt, {}), /未确认/);
  assert.throws(() => j.observe(turn, { lastUserText: `wrong ${prompt}`, userQueryCount: 2, hasNew: true, href: chatUrl }), /不一致/);
  j.interrupt(turn);
  assert.doesNotMatch(JSON.stringify(h.store.get(sid)), /private instruction/);
  assert.equal((await h.sync('auto_pull')).status, 'delivery_unknown');
  turn.disposed = true;
  j.interrupt(turn);
  assert.equal((await h.sync('preflight')).status, 'interrupted');
  h.page.turns.push(web('web2', prompt, 'partial'));
  assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.store.get(sid).syncLedger.entries.at(-1).completion, 'interrupted');
  assert.equal(h.state.wakes, 0);
  assert.deepEqual(h.texts(), ['A', 'B']);
});

test('tool continuation and physical follow-up confirm one logical response, without recording raw prompts', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal(), turn = h.delivery();
  h.messages.push(user('C'));
  j.prepare(turn, 'C', { lastUserId: 'web1' });
  j.observe(turn, { lastUserText: 'C', userQueryCount: 2, lastUserId: 'web2', href: chatUrl });
  j.advance(turn, 'tools');
  j.advance(turn, 'generating');
  turn.drainedSubTurns = [{ userHash: turn.webUserHash, assistantText: 'part', containerId: 'web2', deliveryId: turn.deliveryId, webTurnIdx: 1 }];
  turn.baselineUserCount = 2;
  j.prepare(turn, 'follow-up', { lastUserId: 'web2' });
  j.observe(turn, { lastUserText: 'follow-up', userQueryCount: 3, lastUserId: 'web3', href: chatUrl });
  j.finish(turn, { chatUrl, containerId: 'web3', webTurnIdx: 2, extraEntries: turn.drainedSubTurns, finalText: 'answer' });
  h.page.turns.push(web('web2', 'C', 'part'), web('web3', 'follow-up', 'answer'));
  h.messages.push(reply('part', 'step1'), reply('answer', 'step2'));
  assert.equal(await h.journal().recover(sid), true);
  const { syncLedger } = h.store.get(sid);
  assert.deepEqual(syncLedger.watermark, { webTurnCount: 3, dshTurnCount: 2 });
  assert.deepEqual(syncLedger.entries.at(-1).assistantMessageIds, ['step1', 'step2']);
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
});

test('tool-step user steering resolves attachments and commits against the latest user ID only', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal(), turn = h.delivery();
  h.messages.push(user('C'));
  const first = buildGeminiOutboundPrompt({ messages: h.messages, binding: turn.binding, sessionId: sid });
  turn.contextReceipt = first.contextReceipt;
  j.prepare(turn, first.promptText, { lastUserId: 'web1' });
  j.observe(turn, { lastUserText: 'C', userQueryCount: 2, lastUserId: 'web2', href: chatUrl });
  const extra = user('also check the screenshot', 'steer');
  extra.content.push({ type: 'image', attachment: { name: 'capture.png', attachmentId: 'image-id' } });
  const { active } = extractMidTurnInjections([extra, extra], 0, new Set(), new Set(), (kind, src) => `${kind}/${src.attachmentId}`);
  assert.equal(active.length, 1);
  assert.equal(active[0].images[0].hostPath, 'image/image-id');
  const next = buildFollowupEnvelope(first.contextReceipt, active);
  assert.match(next.promptText, /<dsh-steer>also check the screenshot/);
  assert.doesNotMatch(next.promptText, /<dsh-steer\b[^>]*\bid=|<dsh-notice\b/);
  assert.deepEqual(next.contextReceipt.targetMessageIds, ['user', 'steer']);
  turn.contextReceipt = next.contextReceipt;
  turn.baselineUserCount = 2;
  turn.drainedSubTurns = [{ userHash: turn.webUserHash, userMessageId: 'user', assistantText: 'answer', containerId: 'web2', deliveryId: turn.deliveryId, webTurnIdx: 1 }];
  j.prepare(turn, next.promptText, { lastUserId: 'web2' });
  j.observe(turn, { lastUserText: next.promptText, userQueryCount: 3, lastUserId: 'web3', href: chatUrl });
  j.finish(turn, { chatUrl, finalText: 'answer', containerId: 'web3', webTurnIdx: 2, extraEntries: turn.drainedSubTurns });
  h.messages.push(reply('answer', 'prior'), extra);
  assert.equal(await j.recover(sid), false);
  h.messages.push(reply('answer', 'after'));
  assert.equal(await j.recover(sid), true);
  assert.deepEqual(h.store.get(sid).syncLedger.entries.slice(-2).map(e => e.userMessageId), ['user', 'steer']);
  assert.ok(h.store.get(sid).contextReceipt.mergedDeliveredMessageIds.includes('steer'));
});

test('different bindings progress independently; polling is live-only, non-overlapping and disposable', async () => {
  const store = createGeminiBindingStore({ stateFile: null });
  for (const id of ['slow', 'fast']) store.set(id, { chatUrl: `${chatUrl}${id}` });
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const reads = [];
  const { sync } = createSyncCoordinator({ store, readDsh: () => [], busy: () => false, locks: new Map(), status() {},
    readWeb: async id => { reads.push(id); if (id === 'slow') await barrier; return { turns: [] }; } });
  const poll = startActiveSync({ listActive: () => ['slow', 'fast', 'closed'], isLive: id => id !== 'closed',
    sync: (id, signal) => sync(id, { mode: 'auto_pull', signal }) });
  const first = poll.tick();
  await poll.tick();
  assert.deepEqual(reads, ['slow', 'fast']);
  release();
  await first;
  poll.dispose();
  await poll.tick();
  assert.equal(reads.length, 2);
});

test('passive CDP port never launches a tab, refuses navigation and releases the handle', async () => {
  let released = 0;
  const read = createHistoryPort({ occupied: () => false, maxWaitMs: 100, pollIntervalMs: 5,
    acquire: async (_, __, opts) => {
      assert.equal(opts.existingOnly, true);
      return { client: { send: async () => ({ result: { value: { ready: true, href: `${chatUrl}other` } } }) },
        release: async () => { released++; } };
    } });
  assert.equal((await read(sid, { chatUrl }, { mode: 'auto_pull' })).status, 'tab_navigated');
  assert.equal(released, 1);
});

test('passive history distinguishes an edit, a cancelled edit and a late stop notice despite identical tail headers', async () => {
  const ready = { ready: true, href: chatUrl, userQueryCount: 1, responseCount: 1, lastUserId: 'web1' };
  let body = 'reply';
  const client = { send: async (_, { expression }) => ({ result: { value: expression.includes('ready: inputFound')
    ? ready : { href: chatUrl, turns: [web('web1', 'question', body)] } } }) };
  const read = createHistoryPort({ occupied: () => false, maxWaitMs: 500, pollIntervalMs: 1 });
  const poll = () => read(sid, { chatUrl }, { mode: 'auto_pull', target: { client } });
  assert.equal((await poll()).turns[0].assistantText, 'reply');
  assert.equal((await poll()).unchanged, true);
  ready.editing = true;
  assert.equal((await poll()).editing, true);
  ready.editing = false;
  assert.equal((await poll()).turns[0].assistantText, 'reply');
  ready.busy = true;
  assert.equal((await poll()).status, 'web_busy');
  ready.busy = false;
  body = '';
  assert.equal((await poll()).turns[0].assistantText, '');
  body = '[用户已停止生成]';
  assert.equal((await poll()).turns[0].assistantText, body);
});
