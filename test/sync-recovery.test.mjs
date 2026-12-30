import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncCoordinator } from '../dsh-plugin/sync/coordinator.js';
import { createDeliveryJournal, settleReviewedDelivery } from '../dsh-plugin/sync/delivery.js';
import { createGeminiBindingStore, reconcileSyncLedger } from '../dsh-plugin/sync/ledger.js';
import { hashText, normalizeForHash } from '../dsh-plugin/sync/envelope.js';
import { matchesSubmittedPrompt, promptDigest } from '../dsh-plugin/sync/prompt-match.js';

const sid = 'recovery-fixture';
const chatUrl = 'https://gemini.google.com/app/recovery-fixture';
const web = (containerId, userText = 'A', assistantText = 'B') => ({ containerId, userText, assistantText });

function harness({ readPage } = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  store.set(sid, { chatUrl });
  const page = { turns: [web('web1')] };
  const dshTurns = [];
  const statuses = [];
  const writeCalls = [];
  let readDshCalls = 0;
  let storeSetCalls = 0;
  const rawSet = store.set.bind(store);
  store.set = (...args) => {
    storeSetCalls += 1;
    return rawSet(...args);
  };
  const status = (_, name, message) => statuses.push({ name, message });
  const readDsh = async () => {
    readDshCalls += 1;
    return dshTurns.slice();
  };
  const writeDsh = async (_, turns) => {
    writeCalls.push(turns);
    const written = turns.map(t => ({ ...t, userMessageId: `websync_u_${t.webTurnIdx}`, assistantMessageIds: [`websync_a_${t.webTurnIdx}`] }));
    dshTurns.push(...written);
    return { confirmedCount: written.length, turns: written, nextDshTurnCount: dshTurns.length };
  };
  const journal = () => createDeliveryJournal({ store, readDsh, status });
  const { sync, token } = createSyncCoordinator({
    store,
    readDsh,
    readWeb: async () => readPage ? readPage(page, store) : page,
    stableMs: 0,
    writeDsh,
    busy: () => false,
    status,
    locks: new Map(),
    recover: journal().recover,
  });
  const delivery = () => ({
    sessionId: sid,
    tab: { id: 'tab-1' },
    binding: store.get(sid),
    expectedChatId: 'app:recovery-fixture',
    baselineUserCount: 1,
    mentionName: 'LocalMCP',
    contextReceipt: { targetMessageIds: ['u1'] },
  });
  return {
    store,
    page,
    dshTurns,
    statuses,
    writeCalls,
    get readDshCalls() { return readDshCalls; },
    get storeSetCalls() { return storeSetCalls; },
    resetCounters() { readDshCalls = 0; storeSetCalls = 0; writeCalls.length = 0; },
    journal,
    delivery,
    token: () => token(sid),
    sync: (mode, syncToken) => sync(sid, { mode, syncToken }),
  };
}

test('unlocking an unconfirmed send with no new web turn unblocks preflight/pull and keeps bounded late evidence', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal();
  const turn = h.delivery();
  turn.drainedSubTurns = []; // matches real runtime empty array shape
  const prompt = '<dsh-system-context>private</dsh-system-context>\nHello';
  j.prepare(turn, prompt, { lastUserId: 'web1' });
  j.interrupt(turn);

  assert.equal((await h.sync('preflight')).status, 'delivery_unknown');
  assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');

  const afterUnlock = h.store.get(sid);
  assert.equal(afterUnlock.pendingDelivery, undefined);
  assert.equal(afterUnlock.reviewedDelivery, undefined);
  assert.equal(afterUnlock.lateDeliveries.length, 1);
  assert.equal(afterUnlock.lateDeliveries[0].promptHash, hashText(normalizeForHash(prompt)));
  assert.doesNotMatch(JSON.stringify(afterUnlock), /private/);

  h.resetCounters();
  assert.equal((await h.sync('preflight')).status, 'in_sync');
  assert.equal((await h.sync('pull')).status, 'in_sync');
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.storeSetCalls, 0, 'unmatched lateDeliveries must not cause redundant store writes');
  assert.equal(h.writeCalls.length, 0);
});

test('peek leaves admission and late evidence untouched, then pull credits only proven partial receipts', async () => {
  const h = harness();
  await h.sync('pull');
  h.store.set(sid, { admissionCheckPending: true });
  h.resetCounters();
  await h.sync('peek');
  assert.equal(h.storeSetCalls, 0);
  await h.sync('pull');
  const turn = h.delivery();
  const partial = { hash: 'notice-hash', id: 'notice', total: 30000, next: 15600, end: 21648, steps: 1 };
  turn.contextReceipt = { ...turn.contextReceipt, includedMessageIds: ['u1'], summaryMessageIds: ['brief'],
    partialInjections: [partial], clippedSyncMessageIds: ['long-answer'], omittedSyncMessageIds: ['old'],
    systemHash: 'older', systemIncluded: true, systemFullConfirmed: true };
  h.journal().prepare(turn, 'new text', { lastUserId: 'web1' });
  await h.sync('retry_delivery');
  h.store.set(sid, { contextReceipt: { systemIncluded: true, systemHash: 'newer', lastAnchorMessageId: 'newer-id' } });
  h.page.turns.push(web('web2', 'new text', 'answer'));
  h.resetCounters();
  await h.sync('peek');
  assert.equal(h.storeSetCalls, 0);
  assert.equal(h.store.get(sid).lateDeliveries.length, 1);
  await h.sync('pull');
  const receipt = h.store.get(sid).contextReceipt;
  assert.equal(receipt.systemHash, 'newer');
  assert.equal(receipt.lastAnchorMessageId, 'newer-id');
  assert.deepEqual(receipt.partialInjections, [partial]);
  assert.deepEqual(receipt.mergedClippedMessageIds, ['long-answer']);
  assert.deepEqual(receipt.mergedSummaryMessageIds, ['brief']);
  assert.deepEqual(receipt.omittedSyncMessageIds, ['old']);
  assert.deepEqual(receipt.mergedDeliveredMessageIds, ['u1']);
});

test('legacy stuck unconfirmed reviewedDelivery is automatically deferred out of blocking fence by coordinator', async () => {
  const h = harness();
  await h.sync('pull');
  h.resetCounters();
  const prompt = '<dsh-system-context>legacy</dsh-system-context>\nQ1';
  h.store.set(sid, {
    reviewedDelivery: {
      id: 'legacy-unconfirmed',
      acknowledged: false,
      userHash: '',
      containerId: '',
      promptHash: hashText(normalizeForHash(prompt)),
      mention: 'LocalMCP',
      baselineId: 'web1',
      baselineCount: 1,
    },
  });

  assert.equal((await h.sync('preflight')).status, 'in_sync');
  const binding = h.store.get(sid);
  assert.equal(binding.reviewedDelivery, undefined);
  assert.equal(binding.lateDeliveries.length, 1);
  assert.equal(binding.lateDeliveries[0].id, 'legacy-unconfirmed');

  // If the legacy send lands later, it is claimed as DSH without importing its envelope.
  h.page.turns.push(web('web2', `LocalMCP ${prompt}`, 'late answer'));
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.writeCalls.length, 0);
  assert.equal(h.store.get(sid).lateDeliveries, undefined);
  const lastEntry = h.store.get(sid).syncLedger.entries.at(-1);
  assert.equal(lastEntry.origin, 'dsh');
  assert.equal(lastEntry.completion, 'interrupted');
  assert.equal(lastEntry.deliveryId, 'legacy-unconfirmed');
  assert.equal(lastEntry.containerId, 'web2');
});

test('late arrival followed by a native web turn claims the late send as DSH and imports only the native turn', async () => {
  const h = harness();
  await h.sync('pull');
  h.resetCounters();
  const j = h.journal();
  const turn = h.delivery();
  const prompt = '<dsh-system-context>secret</dsh-system-context>\nFirst';
  j.prepare(turn, prompt, { lastUserId: 'web1' });
  assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');
  assert.equal((await h.sync('preflight')).status, 'in_sync');

  h.page.turns.push(
    web('web2', prompt, 'late reply'),
    web('web3', 'Native web question', 'Native reply'),
  );
  const res = await h.sync('pull');
  assert.equal(res.status, 'pulled');
  assert.equal(res.pulledCount, 1);
  assert.equal(h.writeCalls.length, 1);
  assert.equal(h.writeCalls[0].length, 1);
  assert.equal(h.writeCalls[0][0].containerId, 'web3');
  assert.equal(h.store.get(sid).lateDeliveries, undefined);
  const entries = h.store.get(sid).syncLedger.entries;
  assert.equal(entries[1].origin, 'dsh');
  assert.equal(entries[1].completion, 'interrupted');
  assert.equal(entries[1].containerId, 'web2');
  assert.equal(entries[2].origin, 'web');
  assert.equal(entries[2].containerId, 'web3');
});

test('out-of-order late arrival behind a native web turn refuses to import the DSH envelope', async () => {
  const h = harness();
  await h.sync('pull');
  h.resetCounters();
  const j = h.journal();
  const turn = h.delivery();
  turn.contextReceipt.includedMessageIds = ['old-user', 'old-answer'];
  const prompt = '<dsh-system-context>secret</dsh-system-context>\nLate';
  j.prepare(turn, prompt, { lastUserId: 'web1' });
  assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');
  assert.equal(h.store.get(sid).contextReceipt, undefined);
  h.store.set(sid, { contextReceipt: { lastAnchorMessageId: 'newer', includedMessageIds: ['newer'], systemHash: 'newer-system' } });

  h.page.turns.push(
    web('web2', 'Native web first', 'Native reply'),
    web('web3', prompt, 'Late reply'),
  );
  h.page.turns.push(web('web4', 'Another native question', 'OK'));
  assert.equal((await h.sync('peek')).webAheadCount, 2);
  assert.equal(h.store.get(sid).lateDeliveries.length, 1);
  assert.equal(h.store.get(sid).syncLedger.watermark.webTurnCount, 1);
  const result = await h.sync('pull');
  assert.equal(result.pulledCount, 2);
  assert.deepEqual(h.writeCalls[0].map(item => item.containerId), ['web2', 'web4']);
  assert.doesNotMatch(JSON.stringify(h.writeCalls), /secret/);
  const binding = h.store.get(sid);
  assert.equal(binding.lateDeliveries, undefined);
  assert.deepEqual(binding.syncLedger.entries.map(item => item.origin), ['web', 'web', 'dsh', 'web']);
  assert.equal(binding.syncLedger.entries[2].deliveryId, turn.deliveryId);
  assert.equal(binding.syncLedger.watermark.webTurnCount, 4);
  assert.equal(binding.syncLedger.watermark.dshTurnCount, 3);
  assert.deepEqual(binding.contextReceipt.mergedDeliveredMessageIds, ['old-user', 'old-answer', 'newer']);
  assert.equal(binding.contextReceipt.lastAnchorMessageId, 'newer');
  assert.equal(binding.contextReceipt.systemHash, 'newer-system');
  assert.equal((await h.sync('preflight')).status, 'in_sync');
  assert.equal(h.writeCalls.length, 1);
});

test('a cancelled follow-up cannot delete the previous acknowledged send, even for identical prompts', async () => {
  const h = harness();
  await h.sync('pull');
  h.resetCounters();
  const j = h.journal();
  const turn = h.delivery();
  j.prepare(turn, 'Same', { lastUserId: 'web1' });
  const first = turn.deliveryId;
  j.observe(turn, { lastUserText: 'Same', userQueryCount: 2, lastUserId: 'web2', href: chatUrl, hasNew: true });
  j.cancelUnsent(turn);
  assert.equal(h.store.get(sid).pendingDelivery.id, first);
  turn.drainedSubTurns = [{ userHash: turn.webUserHash, containerId: 'web2', deliveryId: first }];
  turn.baselineUserCount = 2;
  j.prepare(turn, 'Same', { lastUserId: 'web2' });
  assert.notEqual(turn.deliveryId, first);
  const second = turn.deliveryId;
  j.prepare(turn, 'Same', { lastUserId: 'web2' });
  assert.equal(turn.deliveryId, second);
  j.cancelUnsent(turn);
  assert.equal(h.store.get(sid).pendingDelivery, undefined);
  assert.equal(h.store.get(sid).reviewedDelivery.id, first);
  assert.equal((await h.sync('preflight')).status, 'delivery_unmatched');
  h.page.turns.push(web('web2', 'Same', 'Tool reply'));
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.store.get(sid).syncLedger.entries.at(-1).deliveryId, first);
  assert.equal(h.store.get(sid).lateDeliveries, undefined);
  assert.equal(h.writeCalls.length, 0);
});

test('image receipt checks exact count separately from literal question text and supports older image descriptions', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal();
  const turn = { ...h.delivery(), uploadedCount: 2 };
  const question = 'Compare [图片]';
  const plain = `LocalMCP ${question}`;
  j.prepare(turn, question, { lastUserId: 'web1' });
  const snap = { href: chatUrl, lastUserId: 'web2', userQueryCount: 2, lastUserText: `${plain}\n[图片]\n[图片: 2.png]`,
    lastUserPlainText: plain, lastUserAttachmentCount: 2, hasNew: true };
  assert.throws(() => j.observe(turn, { ...snap, lastUserAttachmentCount: 1 }), /不一致/);
  assert.throws(() => j.observe(turn, { ...snap, lastUserPlainText: 'LocalMCP Compare' }), /不一致/);
  assert.equal(j.observe(turn, snap), true);
  assert.equal(matchesSubmittedPrompt('LocalMCP Compare\n[图片]\n[附件: 2.png]', promptDigest('Compare'), 'LocalMCP', true, { expected: 2 }), true);
  assert.equal(matchesSubmittedPrompt('Compare', promptDigest('Compare'), '', true, { expected: 2 }), false);
  assert.equal(matchesSubmittedPrompt('Compare [图片]', promptDigest('Compare'), '', true, { plain: 'Compare [图片]', count: 0 }), false);
});

test('deferred evidence never falsely matches the baseline turn, an earlier index, or a different native turn', async () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const sidB = 'baseline-guard';
  store.set(sidB, {
    chatUrl,
    syncLedger: {
      version: 2,
      watermark: { webTurnCount: 0, dshTurnCount: 0 },
      revisions: [],
      entries: [],
    },
    lateDeliveries: [{
      id: 'd-old',
      promptHash: hashText(normalizeForHash('Hello')),
      mention: 'LocalMCP',
      baselineId: 'web1',
      baselineCount: 1,
      deferred: true,
    }],
  });

  // Same container ID as baselineId must be rejected.
  const sameBaseline = [{ index: 0, containerId: 'web1', userText: 'LocalMCP Hello', assistantText: 'B' }];
  assert.equal(
    settleReviewedDelivery(store, sidB, store.get(sidB), { newWebTurns: [{ webTurnIdx: 1, index: 0, containerId: 'web1' }] }, sameBaseline, { deferUnconfirmed: true }).lateDeliveries.length,
    1,
  );
  // webTurnIdx earlier than baselineCount must be rejected.
  const earlierIdx = [{ index: 0, containerId: 'web0', userText: 'LocalMCP Hello', assistantText: 'B' }];
  assert.equal(
    settleReviewedDelivery(store, sidB, store.get(sidB), { newWebTurns: [{ webTurnIdx: 0, index: 0, containerId: 'web0' }] }, earlierIdx, { deferUnconfirmed: true }).lateDeliveries.length,
    1,
  );
  // Different native turn must NOT be claimed as DSH.
  const different = [{ index: 0, containerId: 'web2', userText: 'Completely different', assistantText: 'B' }];
  const res = settleReviewedDelivery(store, sidB, store.get(sidB), { newWebTurns: [{ webTurnIdx: 1, index: 0, containerId: 'web2' }] }, different, { deferUnconfirmed: true });
  assert.equal(res.lateDeliveries.length, 1);
  assert.equal(res.syncLedger.entries.length, 0);
});

test('multi-turn tool follow-up preserves earlier confirmed sub-turns and unblocks only after they are anchored', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal();
  const turn = h.delivery();
  j.prepare(turn, 'First prompt', { lastUserId: 'web1' });
  j.observe(turn, { lastUserText: 'First prompt', userQueryCount: 2, lastUserId: 'web2', href: chatUrl, hasNew: true });
  j.advance(turn, 'tools');
  j.advance(turn, 'generating');
  turn.drainedSubTurns = [{
    userHash: turn.webUserHash,
    containerId: 'web2',
    deliveryId: turn.deliveryId,
  }];
  turn.baselineUserCount = 2;
  const followup = '<dsh-system-context>tool</dsh-system-context>\nFollow-up';
  j.prepare(turn, followup, { lastUserId: 'web2' });

  // Unlock while neither web2 nor follow-up is visible in page.turns yet.
  assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');
  assert.ok(h.store.get(sid).reviewedDelivery, 'must keep blocking fence when earlier drained sub-turn is unanchored');
  assert.equal((await h.sync('preflight')).status, 'delivery_unmatched');

  // Once the confirmed earlier sub-turn appears, anchor it and defer only the unconfirmed follow-up.
  h.resetCounters();
  h.page.turns.push(web('web2', 'First prompt', 'partial tool reply'));
  assert.equal((await h.sync('preflight')).status, 'in_sync');
  const settled = h.store.get(sid);
  assert.equal(settled.reviewedDelivery, undefined);
  assert.equal(settled.syncLedger.entries.at(-1).containerId, 'web2');
  assert.equal(settled.syncLedger.entries.at(-1).origin, 'dsh');
  assert.equal(settled.lateDeliveries.length, 1);
  assert.equal(settled.lateDeliveries[0].promptHash, hashText(normalizeForHash(followup)));

  // If the follow-up eventually arrives, claim it as DSH without importing its envelope.
  h.page.turns.push(web('web3', followup, 'final reply'));
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.writeCalls.length, 0);
  assert.equal(h.store.get(sid).lateDeliveries, undefined);
  assert.equal(h.store.get(sid).syncLedger.entries.at(-1).containerId, 'web3');
  assert.equal(h.store.get(sid).syncLedger.entries.at(-1).origin, 'dsh');
});

test('acknowledged delivery without a matching page turn stays fenced after retry_delivery', async () => {
  const h = harness();
  await h.sync('pull');
  const j = h.journal();
  const turn = h.delivery();
  j.prepare(turn, 'Acked prompt', { lastUserId: 'web1' });
  j.observe(turn, { lastUserText: 'Acked prompt', userQueryCount: 2, lastUserId: 'web2', href: chatUrl, hasNew: true });

  assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');
  assert.ok(h.store.get(sid).reviewedDelivery);
  assert.equal((await h.sync('preflight')).status, 'delivery_unmatched');
  assert.equal((await h.sync('pull')).status, 'delivery_unmatched');
  assert.ok(h.store.get(sid).reviewedDelivery);
});

async function reviewedEcho(options) {
  const h = harness(options);
  h.page.turns = Array.from({ length: 33 }, (_, i) => web(`web${i + 1}`, `Q${i + 1}`, `A${i + 1}`));
  assert.equal((await h.sync('pull')).pulledCount, 33);
  const j = h.journal();
  // The original send saw a shorter virtualized window ending at the same turn.
  const turn = { ...h.delivery(), baselineUserCount: 23, drainedSubTurns: [], uploadedCount: 0 };
  j.prepare(turn, 'Missing question', { lastUserId: 'web33' });
  j.observe(turn, { lastUserText: 'LocalMCP Missing question', userQueryCount: 24,
    lastUserId: 'user-query-content-undefined', href: chatUrl, hasNew: true });
  const pending = h.store.get(sid).pendingDelivery;
  assert.equal(pending.containerId, '');
  h.store.set(sid, { pendingDelivery: { ...pending, at: Date.now() - 8 * 3600000 } });
  assert.equal((await h.sync('preflight')).status, 'delivery_unknown');
  assert.equal((await h.sync('retry_delivery', h.token())).status, 'delivery_cleared');
  const reviewed = h.store.get(sid).reviewedDelivery;
  assert.ok(reviewed.reviewedAt > reviewed.at);
  // Reproduce legacy bindings persisted before a separate review timestamp existed.
  if (!options?.freshReview) delete reviewed.reviewedAt;
  h.store.set(sid, { reviewedDelivery: reviewed, parkedInputs: [{ id: 'next', chatUrl, auto: false }] });
  h.resetCounters();
  return h;
}

test('reviewed provisional echo missing from the verified tail is deferred once without advancing history or resending', async () => {
  for (const mode of ['preflight', 'pull', 'auto_pull']) {
    let reads = 0;
    const h = await reviewedEcho({ readPage: page => { reads++; return page; } });
    const before = h.store.get(sid);
    const peek = await h.sync('peek');
    assert.equal(peek.status, 'delivery_unmatched');
    assert.equal(peek.ok, false);
    assert.doesNotMatch(peek.message, /历史尚不完整|加载完整/);
    assert.equal(h.storeSetCalls, 0);
    reads = 0;
    assert.equal((await h.sync(mode)).status, 'in_sync');
    assert.equal(reads, 2);
    const after = h.store.get(sid);
    assert.equal(after.reviewedDelivery, undefined);
    assert.deepEqual(after.syncLedger, before.syncLedger);
    assert.deepEqual(after.contextReceipt, before.contextReceipt);
    assert.deepEqual(after.parkedInputs, before.parkedInputs);
    assert.equal(after.lateDeliveries.length, 1);
    const [late] = after.lateDeliveries;
    for (const key of ['id', 'userHash', 'promptHash', 'baselineId', 'userMessageId']) {
      assert.equal(late[key], before.reviewedDelivery[key]);
    }
    assert.equal(late.baselineCount, 33, 'late arrivals must follow the absolute ledger position');
    assert.doesNotMatch(JSON.stringify(late), /Missing question/);
    assert.equal((await h.sync('before_send')).status, 'in_sync');
    assert.equal(h.storeSetCalls, 1);
    h.page.turns.push(web('web34', 'LocalMCP Missing question', 'Late reply'));
    assert.equal((await h.sync('auto_pull')).status, 'in_sync');
    assert.equal(h.store.get(sid).syncLedger.entries.at(-1).deliveryId, late.id);
    assert.equal(h.store.get(sid).lateDeliveries, undefined);
    assert.equal(h.writeCalls.length, 0);
  }
});

test('defer only a reviewed single provisional echo with a complete anchored baseline and no contradictory evidence', async () => {
  const h = await reviewedEcho();
  const before = h.store.get(sid);
  const changeReview = patch => h.store.set(sid, { reviewedDelivery: { ...before.reviewedDelivery, ...patch } });
  for (const patch of [
    { at: Date.now() }, { at: undefined }, { containerId: 'real-web34' }, { baselineId: 'web32' },
    { baselineId: 'user-query-content-undefined' }, { baselineCount: 34 }, { checkpoint: { proof: 'proof' } },
    { earlier: [{ deliveryId: 'tool', userHash: 'tool' }] }, { promptHash: promptDigest('Q2') },
    { userHash: promptDigest('Q3') }, { userMessageId: 'next' },
  ]) {
    changeReview(patch);
    const result = await h.sync('pull');
    assert.equal(result.status, 'delivery_unmatched', JSON.stringify(patch));
    assert.ok(h.store.get(sid).reviewedDelivery);
    assert.equal(h.store.get(sid).lateDeliveries, undefined);
  }
  changeReview({});
  const turns = h.page.turns;
  for (const [page, expected] of [
    [{ turns: turns.slice(15) }, 'delivery_unmatched'],
    [{ turns: [...turns, web('other', 'Other question')] }, 'delivery_unmatched'],
    [{ turns: turns.slice(0, -1) }, 'incomplete'],
    [{ turns: turns.filter((_, i) => i !== 20) }, 'incomplete'],
    [{ turns: [...turns, web('web34', 'LocalMCP Missing question', '')] }, 'incomplete'],
    [{ turns: turns.with(-1, web('web33', 'Q33', 'Edited')) }, 'history_edited'],
    [{ turns, hasDraft: true }, 'draft'], [{ turns, editing: true }, 'draft'], [{ status: 'web_busy' }, 'web_busy'],
  ]) {
    Object.assign(h.page, { hasDraft: false, editing: false, turns, status: undefined }, page);
    assert.equal((await h.sync('preflight')).status, expected);
    assert.deepEqual(h.store.get(sid).reviewedDelivery, before.reviewedDelivery);
    assert.equal(h.store.get(sid).lateDeliveries, undefined);
  }
  assert.equal(h.writeCalls.length, 0);
});

test('a just-unlocked slow send stays fenced and a late match during verification is settled normally', async () => {
  let scans = 0;
  const h = await reviewedEcho({ freshReview: true, readPage: (page, store) => {
    if (store.get(sid).reviewedDelivery && ++scans === 2) page.turns.push(web('web34', 'LocalMCP Missing question', 'Late'));
    return structuredClone(page);
  } });
  assert.equal((await h.sync('auto_pull')).status, 'delivery_unmatched');
  assert.equal((await h.sync('retry_delivery', h.token())).status, 'delivery_unmatched');
  const r = h.store.get(sid).reviewedDelivery;
  assert.ok(r && !h.store.get(sid).lateDeliveries);
  h.store.set(sid, { reviewedDelivery: { ...r, reviewedAt: Date.now() - 120000 } });
  scans = 0;
  assert.equal((await h.sync('preflight')).status, 'in_sync');
  const settled = h.store.get(sid);
  assert.equal(scans, 2);
  assert.equal(settled.syncLedger.entries.at(-1).deliveryId, r.id);
  assert.equal(settled.reviewedDelivery, undefined);
  assert.equal(settled.lateDeliveries, undefined);
  assert.equal(h.writeCalls.length, 0);
});

test('a different attachment count cannot consume a deferred echo, including in the middle of a later batch', async () => {
  const h = await reviewedEcho();
  const reviewed = h.store.get(sid).reviewedDelivery;
  assert.equal((await h.sync('pull')).status, 'in_sync');
  h.page.turns.push(
    { ...web('web34', 'LocalMCP Missing question', 'New answer'), userAttachmentCount: 1 },
    { ...web('web35', 'LocalMCP Missing question', 'Old answer'), userAttachmentCount: 0 },
    web('web36', 'Native', 'Last reply'),
  );
  assert.equal((await h.sync('peek')).webAheadCount, 2);
  assert.equal(h.store.get(sid).lateDeliveries.length, 1);
  assert.equal((await h.sync('pull')).pulledCount, 2);
  assert.deepEqual(h.writeCalls[0].map(t => t.containerId), ['web34', 'web36']);
  assert.equal(h.store.get(sid).syncLedger.entries.at(-2).deliveryId, reviewed.id);
  assert.equal(h.store.get(sid).lateDeliveries, undefined);
});

test('recheck before deferring observes a new question, drafts, and replacement deliveries without consuming stale evidence', async () => {
  for (const [change, expected] of [
    [page => { page.hasDraft = true; }, 'draft'],
    [page => { page.status = 'web_busy'; }, 'web_busy'],
    [page => { page.status = 'tab_not_open'; }, 'tab_not_open'],
    [page => { page.turns.pop(); }, 'incomplete'],
    [page => { page.turns.shift(); }, 'delivery_unmatched'],
    [page => { page.turns.push(web('other', 'Other')); }, 'delivery_unmatched'],
    [(_, store) => store.set(sid, { reviewedDelivery: { id: 'replacement', acknowledged: true } }), 'stale_confirmation'],
    [(_, store) => store.set(sid, { reviewedDelivery: { ...store.get(sid).reviewedDelivery, containerId: 'real' } }), 'stale_confirmation'],
    [(_, store) => store.set(sid, { parkedInputs: [{ id: 'u1', chatUrl, auto: false }] }), 'stale_confirmation'],
  ]) {
    let reads = 0;
    const h = await reviewedEcho({ readPage: (page, store) => {
      if (store.get(sid).reviewedDelivery && ++reads === 2) change(page, store);
      return structuredClone(page);
    } });
    const get = h.store.get;
    h.store.get = key => ({ ...get(key), updatedAt: 'unchanged-in-same-millisecond' });
    assert.equal((await h.sync('pull')).status, expected);
    assert.equal(reads, 2);
    assert.ok(h.store.get(sid).reviewedDelivery);
    assert.equal(h.store.get(sid).lateDeliveries, undefined);
    assert.equal(h.writeCalls.length, 0);
  }
});

test('peek preserves an unmatched delivery alongside a draft, persistence failure keeps the old evidence', async () => {
  const h = await reviewedEcho();
  const before = h.store.get(sid);
  h.page.hasDraft = true;
  const peek = await h.sync('peek');
  assert.equal(peek.status, 'delivery_unmatched');
  assert.equal(peek.hasDraft, true);
  assert.equal((await h.sync('pull')).status, 'draft');
  h.page.hasDraft = false;
  h.store.set = () => { throw new Error('write failed'); };
  assert.equal((await h.sync('auto_pull')).status, 'unavailable');
  assert.deepEqual(h.store.get(sid), before);
  assert.equal(h.writeCalls.length, 0);
});

test('lateDeliveries retention is strictly bounded', async () => {
  const h = harness();
  await h.sync('pull');
  for (let i = 0; i < 20; i += 1) {
    const j = h.journal();
    const turn = h.delivery();
    j.prepare(turn, `prompt-${i}`, { lastUserId: 'web1' });
    assert.equal((await h.sync('retry_delivery')).status, 'delivery_cleared');
  }
  const late = h.store.get(sid).lateDeliveries;
  assert.ok(Array.isArray(late));
  assert.equal(late.length, 16);
  assert.equal(late.at(-1).promptHash, hashText(normalizeForHash('prompt-19')));
});

test('page.editing=true uniformly returns draft across all sync modes before revision, merge, ledger or pull', async () => {
  const h = harness();
  await h.sync('pull');
  // Seed a revision and a divergence scenario to prove neither is mutated during editing.
  h.dshTurns.push({
    index: 0,
    userText: 'Local',
    assistantText: 'Local reply',
    userHash: hashText(normalizeForHash('Local')),
    assistantHash: hashText(normalizeForHash('Local reply')),
    userMessageId: 'u-local',
    assistantMessageIds: ['a-local'],
  });
  h.page.turns[0].assistantText = 'Edited on web';
  h.page.editing = true;
  const beforeLedger = JSON.stringify(h.store.get(sid).syncLedger);
  h.resetCounters();

  for (const mode of ['peek', 'preflight', 'pull', 'auto_pull', 'merge', 'pull_only', 'accept_revision']) {
    const res = await h.sync(mode, h.token());
    assert.equal(res.status, 'draft', `mode=${mode} must return draft when page.editing=true`);
    assert.equal(res.ok, false);
    assert.equal(res.hasDraft, true);
    assert.equal(res.editing, true);
  }
  assert.equal(h.readDshCalls, 0, 'must return draft before reading DSH or mutating observations');
  assert.equal(h.writeCalls.length, 0);
  assert.equal(JSON.stringify(h.store.get(sid).syncLedger), beforeLedger);

  // Even if page.unchanged=true, editing still takes precedence.
  h.page.unchanged = true;
  assert.equal((await h.sync('auto_pull')).status, 'draft');
  delete h.page.unchanged;

  // before_send persists admissionCheckPending while editing.
  assert.equal((await h.sync('before_send')).status, 'draft');
  assert.equal(h.store.get(sid).admissionCheckPending, true);

  // Normal composer hasDraft keeps peek non-blocking while blocking preflight/pull when up to date.
  h.page.editing = false;
  h.page.turns[0].assistantText = 'B';
  h.store.set(sid, { admissionCheckPending: undefined });
  h.page.hasDraft = true;
  assert.equal((await h.sync('peek')).status, 'dsh_ahead');
  h.dshTurns.pop(); // Remove the independent local exchange from the divergence scenario.
  assert.equal((await h.sync('peek')).status, 'in_sync');
  assert.equal((await h.sync('preflight')).status, 'draft');
  assert.equal((await h.sync('pull')).status, 'draft');
});

test('settleReviewedDelivery handles unconfirmed and matched new turns when direct caller uses deferUnconfirmed', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const sidD = 'direct-defer';
  store.set(sidD, {
    chatUrl,
    syncLedger: { version: 2, watermark: { webTurnCount: 0, dshTurnCount: 0 }, revisions: [], entries: [] },
    reviewedDelivery: {
      id: 'u-del',
      acknowledged: false,
      userHash: '',
      promptHash: hashText(normalizeForHash('Hello')),
      mention: 'LocalMCP',
      containerId: '',
    },
  });
  const empty = reconcileSyncLedger({ ledger: store.get(sidD).syncLedger, webTurns: [], dshTurns: [] });
  const deferred = settleReviewedDelivery(store, sidD, store.get(sidD), empty, [], { deferUnconfirmed: true });
  assert.ok(deferred);
  assert.equal(deferred.reviewedDelivery, undefined);
  assert.equal(deferred.lateDeliveries.length, 1);

  const webTurns = [{ index: 0, containerId: 'c1', userText: 'LocalMCP Hello', assistantText: 'Hi' }];
  const rec = reconcileSyncLedger({ ledger: deferred.syncLedger, webTurns, dshTurns: [] });
  const settled = settleReviewedDelivery(store, sidD, deferred, rec, webTurns, { deferUnconfirmed: true });
  assert.ok(settled);
  assert.equal(settled.lateDeliveries, undefined);
  assert.equal(settled.syncLedger.watermark.webTurnCount, 1);
  assert.equal(settled.syncLedger.entries[0].origin, 'dsh');
});

test('admissionCheckPending afterAdmission conflict clears cleanly after web turn withdrawal and pull', async () => {
  const h = harness();
  await h.sync('pull');
  h.page.status = 'web_busy';
  assert.equal((await h.sync('before_send')).status, 'web_busy');
  delete h.page.status;

  h.page.turns.push(web('web2', 'Q2', 'A2'));
  const divRes = await h.sync('auto_pull');
  assert.equal(divRes.status, 'diverged');
  assert.equal(h.store.get(sid).syncLedger.divergence.afterAdmission, true);
  assert.ok(h.store.get(sid).syncLedger.divergence.conflictId);

  // Withdraw web2 and observe in_sync via auto_pull.
  h.page.turns.pop();
  h.resetCounters();
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.store.get(sid).admissionCheckPending, undefined);
  assert.equal(h.store.get(sid).syncLedger.diverged, false);
  assert.equal(h.store.get(sid).syncLedger.divergence, null);

  // Subsequent in_sync poll does zero store writes.
  h.resetCounters();
  assert.equal((await h.sync('auto_pull')).status, 'in_sync');
  assert.equal(h.storeSetCalls, 0);

  // New web turn pulls cleanly.
  h.page.turns.push(web('web3', 'Q3', 'A3'));
  assert.equal((await h.sync('auto_pull')).pulledCount, 1);
});
