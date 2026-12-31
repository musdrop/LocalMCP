import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearInterruptedImports } from '../dsh-plugin/host/import-turn.js';
import { createWebTurnWriter } from '../dsh-plugin/host/web-turn-writer.js';
import { createSyncCoordinator } from '../dsh-plugin/sync/coordinator.js';
import { createGeminiBindingStore } from '../dsh-plugin/sync/ledger.js';
import { importHost } from './helpers/import-agent.mjs';

const sid = 'import-test';
const chatUrl = 'https://gemini.google.com/app/import';
const web = n => ({ userText: `web question ${n}`, assistantText: `web reply ${n}`, containerId: `c${n}` });
const user = (id, kind = 'user') => ({ id, source: { kind }, role: 'user', content: [{ type: 'text', text: id }] });

function fixture(t, { beforeStep, flush, ...options } = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  store.set(sid, { chatUrl });
  const locks = new Map(), wakes = [];
  const host = importHost(sid, { ...options, beforeStep: step => beforeStep?.(step, h),
    flush: () => flush?.(h),
    onWake: () => wakes.push({ locked: locks.has(sid), count: store.get(sid)?.syncLedger?.entries.length }),
  });
  const writer = createWebTurnWriter(host.ctx, { geminiBindingStore: store });
  const { sync } = createSyncCoordinator({ store, locks, busy: () => writer.isSessionTurnOpen(sid), status() {},
    readWeb: async () => ({ turns: [web(1)] }), readDsh: writer.getDshConversationTurns, writeDsh: writer.appendWebTurnsToDshSession });
  const h = { ...host, writer, store, wakes, inbox: host.agent.inbox, sync: () => sync(sid, { mode: 'auto_pull' }),
    write: (opts = {}) => writer.appendWebTurnsToDshSession(sid, [web(1)], { chatUrl, ...opts }) };
  t.after(() => {
    assert.equal(host.listeners.size, 0);
    assert.equal(writer.isImporting(host.agent), false);
    assert.equal(locks.size, 0);
    assert.ok([...h.inbox.nextStep, ...h.inbox.nextTurn].every(m => m.source.kind !== 'localmcp-web-import'));
    writer.dispose();
  });
  return h;
}

test('one host turn per import, one step per pair, no ticket text or automatic release of parked input', async t => {
  const question = user('parked'), note = user('passive', 'context'), steer = user('steer');
  question.content.push({ type: 'image', attachmentId: 'image-1' });
  const h = fixture(t, { beforeStep({ agent, claimed }, { writer }) {
    assert.equal(writer.isImporting(agent), true);
    assert.deepEqual(claimed.slice(0, -1), [note, steer]);
    assert.equal(claimed.at(-1).source.kind, 'localmcp-web-import');
    assert.deepEqual(claimed.at(-1).content, []);
    assert.deepEqual(agent.inbox.nextTurn, [question]);
  }, flush({ agent, writer }) { assert.equal(writer.isImporting(agent), false); } });
  h.inbox.nextTurn.push(question);
  h.inbox.nextStep.push(note, steer);
  const batch = [web(1), web(2)];
  for (const expected of [2, 0]) {
    const written = await h.writer.appendWebTurnsToDshSession(sid, batch, { chatUrl });
    assert.equal(written.appendedCount, expected);
    assert.equal(written.confirmedCount, 2);
    assert.equal(written.resumeInput, undefined);
  }
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.events.map(([type]) => type), ['turn/start', 'step/start', 'system/message', 'user/message',
    'assistant/message', 'step/end', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end']);
  assert.deepEqual(h.events.filter(([type]) => type === 'step/start').map(([, p]) => p), [{ turn: 1, step: 1 }, { turn: 1, step: 2 }]);
  assert.deepEqual(h.messages.map(m => [m.role, m.content[0].text]), [
    ['user', 'web question 1'], ['assistant', 'web reply 1'], ['user', 'web question 2'], ['assistant', 'web reply 2']]);
  assert.deepEqual(h.inbox.nextStep, [note, steer]);
  assert.deepEqual(h.inbox.nextTurn, [question]);
  assert.deepEqual(h.wakes, []);
});

for (const target of ['nextTurn', 'nextStep']) {
  test(`a fresh ${target} user input resumes once after flush, ledger commit and lock release`, async t => {
    const h = fixture(t, { beforeStep: ({ agent }) => agent.inbox[target].push(user('new')),
      flush: ({ wakes, store }) => { assert.deepEqual(wakes, []); assert.equal(store.get(sid).syncLedger, undefined); } });
    assert.equal((await h.sync()).status, 'pulled');
    assert.deepEqual(h.wakes, [{ locked: false, count: 1 }]);
  });
}

for (const [name, change] of [
  ['withdrawn input', h => h.inbox.nextTurn.shift()],
  ['replaced input', h => { h.inbox.nextTurn[0] = user('different'); }],
  ['edited content', h => { h.inbox.nextTurn[0] = { ...user('new'), content: user('edited').content }; }],
  ['model switch', h => { h.agent.model.current = () => ({ provider: 'fixture', model: 'other' }); }],
]) {
  test(`${name} cancels the delayed wake`, async t => {
    const h = fixture(t, { beforeStep: ({ agent }) => agent.inbox.nextTurn.push(user('new')), flush: change });
    assert.equal((await h.sync()).status, 'pulled');
    assert.deepEqual(h.wakes, []);
  });
}

test('a notification or a new message behind parked input cannot release the queue', async t => {
  for (const parked of [false, true]) {
    const h = fixture(t, { beforeStep({ agent }) {
      agent.inbox.nextStep.push(user('notice', 'notification'));
      if (parked) agent.inbox.nextTurn.push(user('new'));
    } });
    if (parked) h.inbox.nextTurn.push(user('old'));
    assert.equal((await h.sync()).status, 'pulled');
    assert.deepEqual(h.wakes, []);
    assert.equal(h.inbox.nextStep[0].id, 'notice');
    if (parked) assert.deepEqual(h.inbox.nextTurn.map(m => m.id), ['old', 'new']);
  }
});

for (const [name, change] of [
  ['plugin disposal', h => h.writer.dispose()],
  ['session invalidation', h => h.writer.clearSession(sid)],
  ['agent replacement', h => { h.ctx.agents.get = () => ({ ...h.agent }); }],
  ['binding change', h => h.store.set(sid, { chatUrl: `${chatUrl}2` })],
  ['surface change', h => { h.agent.session.surface.contentGeneration++; }],
  ['wrong turn', h => { h.boundary.lastTurn++; }],
  ['existing step', h => { h.boundary.lastStepStartSeq = h.boundary.openTurnStartSeq; }],
]) {
  test(`${name} before pre-step leaves the web history and ledger untouched`, async t => {
    const h = fixture(t, { beforeStep: (_, state) => change(state) });
    assert.equal((await h.sync()).status, 'unavailable');
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.wakes, []);
    assert.equal(h.store.get(sid).syncLedger, undefined);
  });
}

test('an aborted import restores simultaneous input before closing the empty turn', async t => {
  const cancel = new AbortController();
  const h = fixture(t, { beforeStep: () => cancel.abort() });
  h.inbox.nextStep.push(user('waiting'));
  await assert.rejects(h.write({ signal: cancel.signal }), { name: 'AbortError' });
  assert.deepEqual(h.inbox.nextStep, [user('waiting')]);
  assert.deepEqual(h.events.map(e => e[0]), ['turn/start', 'turn/end']);
  assert.equal((await h.write()).appendedCount, 1);
  assert.equal(h.boundary.lastTurn, 2);
});

test('failure to verify the host turn end or flush does not acknowledge or repeat the batch', async t => {
  for (const failure of ['end', 'flush']) {
    let fail = true;
    const h = fixture(t, { flush() { if (fail && failure === 'flush') throw Error('disk full'); } });
    const read = h.agent.session.readEvents;
    if (failure === 'end') h.agent.session.readEvents = async () => [];
    assert.equal((await h.sync()).status, 'unavailable');
    assert.equal(h.store.get(sid).syncLedger, undefined);
    fail = false;
    h.agent.session.readEvents = read;
    assert.equal((await h.sync()).status, 'pulled');
    assert.equal(h.boundary.lastTurn, 1);
    assert.equal(h.writes.length, 1);
    assert.equal(h.store.get(sid).syncLedger.entries.length, 1);
  }
});

test('missing APIs, a busy maintenance phase, failed hook registration or wake never fall back to raw turn writes', async t => {
  for (const breakHost of [
    h => { delete h.agent.runMaintenance; }, h => { delete h.agent.session.readEvents; }, h => { delete h.ctx.sessions.flush; },
    h => { h.agent.model.current = () => undefined; },
    h => { h.agent.runMaintenance = () => { throw Error('busy'); }; },
    h => { const on = h.agent.ctx.on; h.agent.ctx.on = (name, fn) => {
      if (name === 'agent/pre-step') throw Error('disposed');
      return on(name, fn);
    }; },
    h => { h.agent.wake = () => { throw Error('wake failed'); }; },
  ]) {
    const h = fixture(t);
    breakHost(h);
    await assert.rejects(h.write());
    assert.deepEqual(h.events, []);
  }
});

test('restart cleanup removes only this plugin’s interrupted control messages', t => {
  const h = fixture(t);
  const item = id => ({ ...user(id, 'localmcp-web-import'), content: [] });
  const question = user('websync_import_human');
  h.inbox.nextTurn.push(item('websync_import_1'), question);
  h.inbox.nextStep.push(item('websync_import_2'), user('other', 'notification'));
  clearInterruptedImports(h.agent);
  assert.deepEqual(h.inbox.nextTurn, [question]);
  assert.deepEqual(h.inbox.nextStep, [user('other', 'notification')]);
});

test('installed DSH AgentLoop reopens V4 history after import, continue, recovery and cancellation', {
  skip: process.env.DSH_INSTALL_DIR ? false : 'DSH_INSTALL_DIR not set',
}, () => {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_TEST_CONTEXT;
  const script = fileURLToPath(new URL('./dsh-web-import.integration.mjs', import.meta.url));
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE || process.execPath, [script], {
    env, stdio: 'inherit', timeout: 30000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
});

function seedTurn(t, { endReason = { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } },
  userId = 'q1', assistantText, extraEvents = [], flush, beforeStep } = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  const h = importHost(sid, { lastTurn: 1, flush, beforeStep });
  const writer = createWebTurnWriter(h.ctx, { geminiBindingStore: store });
  t.after(() => writer.dispose());
  const push = (type, data, meta) => { h.events.push([type, data]); h.metas.push(meta); };
  const startSeq = h.events.length;
  h.boundary.openTurnStartSeq = startSeq;
  push('turn/start', { turn: 1 });
  const hostTurn = writer.captureHostTurn(sid);
  h.boundary.lastStepStartSeq = h.events.length;
  h.boundary.lastStepBoundary = { kind: 'start', seq: h.events.length };
  push('step/start', { turn: 1, step: 1 });
  const userMsg = user(userId);
  h.messages.push(userMsg);
  push('user/message', userMsg, { surfaceOp: 'append' });
  h.agent.session.surface.nodes.push(h.events.length - 1);
  if (assistantText) {
    const am = { id: 'native_a1', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'local' },
      content: [{ type: 'text', text: assistantText }] };
    h.messages.push(am);
    push('assistant/message', { turn: 1, step: 1, message: am, stream: [] }, { surfaceOp: 'append' });
    h.agent.session.surface.nodes.push(h.events.length - 1);
  }
  for (const [type, data, meta] of extraEvents) push(type, data, meta);
  h.boundary.lastStepBoundary = { kind: 'end', seq: h.events.length };
  push('step/end', { turn: 1, step: 1 });
  if (endReason) {
    push('turn/end', { turn: 1, reason: endReason });
    h.boundary.openTurnStartSeq = null;
  }
  return { ...h, writer, store, hostTurn, push };
}

test('captureHostTurn returns {turn,startSeq} only for a verified open turn', t => {
  const h = fixture(t);
  assert.equal(h.writer.captureHostTurn(sid), undefined);
  assert.equal(h.writer.captureHostTurn('missing'), undefined);
  h.events.push(['turn/start', { turn: 1 }]);
  h.metas.push(undefined);
  h.boundary.lastTurn = 1;
  h.boundary.openTurnStartSeq = 0;
  assert.deepEqual(h.writer.captureHostTurn(sid), { turn: 1, startSeq: 0 });
  h.events[0] = ['turn/start', { turn: 2 }];
  assert.equal(h.writer.captureHostTurn(sid), undefined);
  h.events[0] = ['turn/start', { turn: 1 }];
  h.writer.dispose();
  assert.equal(h.writer.captureHostTurn(sid), undefined);
});

test('hostTurn recovery accepts genuine abnormal turn/end and rejects cancels, wrong turns or missing evidence', t => {
  for (const reason of [
    { kind: 'error', error: { code: 'TIMEOUT', message: 'timeout' } },
    { kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } },
    { kind: 'interrupted' },
  ]) {
    const h = seedTurn(t, { endReason: reason });
    assert.deepEqual(h.hostTurn, { turn: 1, startSeq: 0 });
    assert.equal(h.writer.captureHostTurn(sid), undefined);
    const binding = { chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1', hostTurn: h.hostTurn } };
    assert.equal(h.writer.canRecoverInterrupted(sid, binding), true, JSON.stringify(reason));
    assert.equal(h.writer.hostTurnCancelled(sid, binding), false, JSON.stringify(reason));
    assert.equal(h.writer.canRecoverInterrupted(sid, { chatUrl, pendingDelivery: { ...binding.pendingDelivery, userMessageId: 'other' } }), false);
    assert.equal(h.writer.canRecoverInterrupted(sid, { chatUrl, pendingDelivery: { ...binding.pendingDelivery, hostTurn: { turn: 2, startSeq: 0 } } }), false);
    assert.equal(h.writer.canRecoverInterrupted(sid, { chatUrl, pendingDelivery: { ...binding.pendingDelivery, hostTurn: { turn: 1, startSeq: 1 } } }), false);
    for (const bad of [null, {}, { turn: 0, startSeq: 0 }, { turn: 1, startSeq: -1 }]) {
      assert.equal(h.writer.canRecoverInterrupted(sid, { chatUrl, pendingDelivery: { ...binding.pendingDelivery, hostTurn: bad } }), false);
    }
  }
  for (const [reason, expectCancelled] of [
    [{ kind: 'aborted', reason: { kind: 'user' } }, true],
    [{ kind: 'aborted', reason: { kind: 'parent' } }, true],
    [{ kind: 'aborted', reason: { kind: 'hook', reason: 'stop' } }, true],
    [{ kind: 'aborted', reason: { kind: 'disposed' } }, false],
    [{ kind: 'aborted', reason: { kind: 'legacy' } }, false],
    [{ kind: 'completed' }, false],
    [{ kind: 'blocked' }, false],
    [{ kind: 'max-tokens' }, false],
    [{ kind: 'forked' }, false],
    [{ kind: 'error' }, false],
    [null, false],
  ]) {
    const h = seedTurn(t, { endReason: reason });
    const binding = { chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1', hostTurn: h.hostTurn } };
    assert.equal(h.writer.canRecoverInterrupted(sid, binding), false, JSON.stringify(reason));
    assert.equal(h.writer.hostTurnCancelled(sid, binding), expectCancelled, JSON.stringify(reason));
  }
  // A later turn without a matching recovered import closes recovery eligibility.
  const moved = seedTurn(t);
  moved.boundary.lastTurn = 2;
  moved.push('turn/start', { turn: 2 });
  moved.push('turn/end', { turn: 2, reason: { kind: 'completed' } });
  assert.equal(moved.writer.canRecoverInterrupted(sid, {
    chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1', hostTurn: moved.hostTurn },
  }), false);
});

test('legacy records without hostTurn preserve UNSUPPORTED_REASONING_EFFORT + lmcp_echo_ boundary and flush retry', t => {
  const noEcho = seedTurn(t, { endReason: { kind: 'error', error: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'no' } } });
  assert.equal(noEcho.writer.canRecoverInterrupted(sid, {
    chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1' },
  }), false);
  const timeout = seedTurn(t, { endReason: { kind: 'error', error: { code: 'TIMEOUT', message: 't' } },
    extraEvents: [['tool/result', { turn: 1, message: { toolCallId: 'lmcp_echo_1' } }]] });
  assert.equal(timeout.writer.canRecoverInterrupted(sid, {
    chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1' },
  }), false);
  const legacyOk = seedTurn(t, { endReason: { kind: 'error', error: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'no' } },
    extraEvents: [['tool/result', { turn: 1, message: { toolCallId: 'lmcp_echo_1' } }]] });
  assert.equal(legacyOk.writer.canRecoverInterrupted(sid, {
    chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1' },
  }), true);
});

test('hostTurn recovery retries failed flush, verifies recoveredLocation in O(1), and handles preview-only cases', async t => {
  let failFlush = true;
  const h = seedTurn(t, { flush() { if (failFlush) throw Error('disk full'); } });
  const pending = { id: 'd1', userMessageId: 'q1', hostTurn: h.hostTurn };
  h.store.set(sid, { chatUrl, pendingDelivery: pending });
  await assert.rejects(h.writer.appendRecoveredReply(sid, 'late reply', {
    chatUrl, deliveryId: 'd1', userMessageId: 'q1',
  }), /disk full/);
  assert.equal(h.writer.canRecoverInterrupted(sid, { chatUrl, pendingDelivery: pending }), true);
  assert.equal(h.writer.canRecoverInterrupted(sid, { chatUrl, pendingDelivery: { ...pending, id: 'other' } }), false);
  failFlush = false;
  const retried = await h.writer.appendRecoveredReply(sid, 'late reply', {
    chatUrl, deliveryId: 'd1', userMessageId: 'q1',
  });
  assert.ok(retried.assistantMessageId.startsWith('websync_a_'));
  assert.equal(h.writes.length, 1);
  // Different text on an already-saved delivery returns previewOnly.
  assert.deepEqual(await h.writer.appendRecoveredReply(sid, 'different reply', {
    chatUrl, deliveryId: 'd1', userMessageId: 'q1',
  }), { previewOnly: true });
  // Full scan locates exact { turn, seq } matching the assistant/message event.
  const loc = h.writer.recoveredLocation(sid, retried.assistantMessageId);
  assert.deepEqual(loc, { turn: 2, seq: 7 });
  assert.equal(h.agent.session.eventAt(loc.seq).type, 'assistant/message');
  assert.equal(h.agent.session.eventAt(loc.seq).data.message.id, retried.assistantMessageId);
  // O(1) hint path must not call snapshotEvents().
  const origSnap = h.agent.session.snapshotEvents;
  h.agent.session.snapshotEvents = () => assert.fail('hinted recoveredLocation must be O(1)');
  try {
    assert.deepEqual(h.writer.recoveredLocation(sid, retried.assistantMessageId, loc), loc);
    assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId, { turn: 1, seq: loc.seq }), undefined);
    assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId, { turn: 2, seq: loc.seq + 1 }), undefined);
    assert.equal(h.writer.recoveredLocation(sid, 'native_a1', loc), undefined);
    assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId, { turn: 0, seq: -1 }), undefined);
  } finally {
    h.agent.session.snapshotEvents = origSnap;
  }
  // Reject non-append surfaceOp or non-completed turn/end.
  h.metas[loc.seq] = { surfaceOp: 'replace' };
  assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId, loc), undefined);
  assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId), undefined);
  h.metas[loc.seq] = { surfaceOp: 'append' };
  h.events[9] = ['turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'X', message: 'x' } } }];
  assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId, loc), undefined);
  assert.equal(h.writer.recoveredLocation(sid, retried.assistantMessageId), undefined);

  // Already-answered native turn only previews.
  const answered = seedTurn(t, { assistantText: 'already answered' });
  answered.store.set(sid, { chatUrl, pendingDelivery: { id: 'd2', userMessageId: 'q1', hostTurn: answered.hostTurn } });
  assert.deepEqual(await answered.writer.appendRecoveredReply(sid, 'late reply', {
    chatUrl, deliveryId: 'd2', userMessageId: 'q1',
  }), { previewOnly: true });
  assert.equal(answered.writes.length, 0);
});

test('appendRecoveredReply enforces isCurrent synchronously before writing and after flush', async t => {
  let current = true;
  const h = seedTurn(t, { beforeStep: () => { current = false; } });
  h.store.set(sid, { chatUrl, pendingDelivery: { id: 'd1', userMessageId: 'q1', hostTurn: h.hostTurn } });
  await assert.rejects(h.writer.appendRecoveredReply(sid, 'late', {
    chatUrl, deliveryId: 'd1', userMessageId: 'q1', isCurrent: () => false,
  }));
  assert.equal(h.writes.length, 0);
  await assert.rejects(h.writer.appendRecoveredReply(sid, 'late', {
    chatUrl, deliveryId: 'd1', userMessageId: 'q1', isCurrent: 'yes',
  }));
  assert.equal(h.writes.length, 0);
  await assert.rejects(h.writer.appendRecoveredReply(sid, 'late', {
    chatUrl, deliveryId: 'd1', userMessageId: 'q1', isCurrent: () => current,
  }));
  assert.equal(h.writes.length, 0);
  assert.equal(h.messages.some(m => m.id.startsWith('websync_a_')), false);

  let afterFlush = true;
  const h2 = seedTurn(t, { flush: () => { afterFlush = false; } });
  h2.store.set(sid, { chatUrl, pendingDelivery: { id: 'd2', userMessageId: 'q1', hostTurn: h2.hostTurn } });
  await assert.rejects(h2.writer.appendRecoveredReply(sid, 'late', {
    chatUrl, deliveryId: 'd2', userMessageId: 'q1', isCurrent: () => afterFlush,
  }));
});
