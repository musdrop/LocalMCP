import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdmissionGate } from '../dsh-plugin/host/admission.js';
import { createGeminiBindingStore } from '../dsh-plugin/sync/binding-store.js';
import { GEMINI_CDP_PROVIDER_ID } from '../dsh-plugin/sync/envelope.js';

const sid = 'admission-fixture';
const chatUrl = 'https://gemini.google.com/app/admission-1';
const otherChatUrl = 'https://gemini.google.com/app/admission-2';
const user = (text, id) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }], ...(id === undefined ? {} : { id }) });

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFixture({ initialChatUrl = chatUrl, syncImpl = async () => ({ ok: true, status: 'in_sync' }), confirmImpl = async () => true, logger } = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  if (initialChatUrl !== null) store.set(sid, { chatUrl: initialChatUrl });
  const state = { wakes: 0, syncCalls: [], confirmCalls: 0, wakeHook: null, currentAgent: null };
  const agent = {
    id: sid,
    status: 'idle',
    wake() {
      state.wakes += 1;
      if (state.wakeHook) state.wakeHook();
    },
    inbox: {
      nextTurn: [],
      nextStep: [],
      splice(target, index, count, items) {
        const key = target === 'next-turn' ? 'nextTurn' : 'nextStep';
        this[key].splice(index, count, ...items);
      },
    },
  };
  state.currentAgent = agent;
  const adapter = {
    syncSessionFromWeb: (id, opts) => {
      state.syncCalls.push({ id, mode: opts?.mode, signal: opts?.signal });
      return syncImpl(id, opts);
    },
    confirmSessionDelivery: async (id) => {
      state.confirmCalls += 1;
      return confirmImpl(id);
    },
  };
  const makeGate = () => createAdmissionGate({
    bindingStore: store,
    adapter,
    getAgent: (id) => (id === sid ? state.currentAgent : null),
    logger,
  });
  const gate = makeGate();
  const admit = (messages, { provider = GEMINI_CDP_PROVIDER_ID, step = 1, signal, targetAgent = agent, targetGate = gate } = {}) =>
    targetGate.admit({
      agent: targetAgent,
      messages: Array.isArray(messages) ? messages : [messages],
      step,
      signal,
      modelSelection: provider === undefined ? undefined : { provider },
    });
  return { store, state, agent, adapter, gate, makeGate, admit };
}

test('failed model verification parks before host validation and rechecks the exact reviewed input after reload', async () => {
  const f = createFixture();
  const modelSelection = { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium', reasoningEffort: 'low' };
  f.agent.model = { current: () => modelSelection };
  const msg = user('check', 'm1');
  const payload = { agent: f.agent, step: 1, messages: [msg], modelSelection };
  assert.equal(await f.gate.admit(payload, async () => ({ status: 'model_unverified', ok: false })), false);
  const token = f.gate.retryQueue(sid).retryQueueToken;
  assert.ok(token);
  assert.equal(f.agent.inbox.nextTurn[0], msg);
  f.gate.dispose();
  const gate = f.makeGate();
  const ok = { status: 'in_sync', ok: true };
  await gate.idle(f.agent);
  gate.resume(sid, ok);
  gate.resume(sid, ok, { manual: true });
  assert.equal(f.state.wakes, 0);
  for (const change of [{ model: 'web:Neon' }, { reasoningEffort: 'high' }, { provider: 'workbuddy' }]) {
    f.agent.model.current = () => ({ ...modelSelection, ...change });
    assert.notEqual(gate.retryQueue(sid).retryQueueToken, token);
    assert.equal(gate.resume(sid, ok, { manual: true, retryToken: token }), false);
  }
  f.agent.model.current = () => modelSelection;
  f.agent.inbox.nextTurn[0] = user('edited', 'm1');
  assert.equal(gate.resume(sid, ok, { manual: true, retryToken: token }), false);
  const updated = gate.retryQueue(sid).retryQueueToken;
  assert.notEqual(updated, token);
  f.agent.inbox.nextTurn.push(user('another', 'm2'));
  assert.equal(gate.resume(sid, ok, { manual: true, retryToken: updated }), false);
  assert.equal(f.state.wakes, 0);
  f.agent.inbox.nextTurn.pop();
  gate.resume(sid, ok, { manual: true, retryToken: updated });
  gate.resume(sid, ok, { manual: true, retryToken: updated });
  assert.equal(f.state.wakes, 1);
  assert.equal(await gate.admit({ ...payload, messages: [f.agent.inbox.nextTurn.shift()] }, async () => undefined), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
});

test('a returned claim can be reviewed again after cancellation or a failed pre-step, without a second wake', async () => {
  for (const failure of ['cancel', 'sync', 'verify', 'switch']) {
    let status = 'tab_unresponsive';
    const ready = { ok: true, status: 'in_sync' };
    const f = createFixture({ syncImpl: async () => {
      if (status === 'error') throw new Error('sync failed');
      return { status, ok: status === 'in_sync' };
    } });
    const selection = { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium' };
    f.agent.model = { current: () => selection };
    const msg = user('review me', 'review');
    assert.equal(await f.admit(msg), false);
    const resume = retryToken => f.gate.resume(sid, ready, { manual: true, retryToken });
    const token = f.gate.retryQueue(sid).retryQueueToken;
    assert.equal(resume(token), true);
    status = failure === 'sync' ? 'error' : 'in_sync';
    const payload = { agent: f.agent, messages: [f.agent.inbox.nextTurn.shift()], step: 1,
      modelSelection: failure === 'switch' ? { provider: 'other' } : selection,
      signal: failure === 'cancel' ? AbortSignal.abort(new Error('cancelled')) : undefined };
    await assert.rejects(f.gate.admit(payload, async () => { throw new Error('verification failed'); }),
      /cancelled|sync failed|verification failed|原定发送到 Gemini/);
    f.agent.inbox.nextTurn.push(msg); // AgentLoop returns the uncommitted claim on error.
    status = 'in_sync';
    await f.gate.idle(f.agent);
    f.gate.resume(sid, ready);
    resume(token);
    assert.equal(f.state.wakes, 1, failure);
    const fresh = f.gate.retryQueue(sid).retryQueueToken;
    assert.ok(fresh);
    assert.equal(resume(fresh), true, failure);
    resume(fresh);
    assert.equal(f.state.wakes, 2);
    assert.equal(await f.admit(f.agent.inbox.nextTurn.shift()), true);
    assert.equal(f.store.get(sid).parkedInputs, undefined);
  }
});

test('an automatic wake that throws before admission stays paused until manual sync', async () => {
  let status = 'web_ahead';
  const f = createFixture({ syncImpl: async () => {
    if (status === 'error') throw new Error('read failed');
    return { ok: true, status };
  } });
  f.agent.model = { current: () => ({ provider: GEMINI_CDP_PROVIDER_ID }) };
  const msg = user('first', 'head');
  assert.equal(await f.admit(msg), false);
  status = 'pulled';
  await f.gate.idle(f.agent);
  assert.equal(f.state.wakes, 1);
  status = 'error';
  await assert.rejects(f.admit(f.agent.inbox.nextTurn.shift()), /read failed/);
  f.agent.inbox.nextTurn.push(msg);
  status = 'in_sync';
  await f.gate.idle(f.agent);
  assert.equal(f.state.wakes, 1);
  assert.equal(f.gate.resume(sid, { status, ok: true }, { manual: true }), true);
  assert.equal(f.state.wakes, 2);
});

test('a review marked while running becomes visible at idle without moving runtime context', async () => {
  const f = createFixture({ syncImpl: async () => ({ status: 'web_busy', ok: false }) });
  f.agent.model = { current: () => ({ provider: GEMINI_CDP_PROVIDER_ID }) };
  const msg = user('review me', 'a');
  const context = { ...user('note', 'meta'), source: { kind: 'runtime-context' } };
  assert.equal(await f.admit([context, msg, user('last', 'b')]), false);
  f.agent.status = 'running';
  f.gate.resume(sid, { status: 'tab_unresponsive', ok: false });
  assert.deepEqual(f.agent.inbox.nextStep, [context, msg]);
  f.agent.inbox.nextTurn.shift();
  f.agent.status = 'idle';
  await f.gate.idle(f.agent);
  assert.deepEqual(f.agent.inbox.nextStep, [context]);
  assert.deepEqual(f.agent.inbox.nextTurn, [msg]);
  assert.ok(f.gate.retryQueue(sid).retryQueueToken);
  assert.equal(f.state.wakes, 0);
});

test('losing the tab during an idle import or a later poll pauses the original queue through reload', async () => {
  for (const initial of ['web_ahead', 'web_busy']) {
    let status = initial;
    const f = createFixture({ syncImpl: async () => ({ status, ok: status === 'pulled' }) });
    f.agent.model = { current: () => ({ provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium' }) };
    assert.equal(await f.admit(user('parked', 'old')), false);
    assert.deepEqual(f.gate.retryQueue(sid), {});
    f.agent.inbox.nextTurn.push(user('later', 'new'));
    status = 'tab_unresponsive';
    if (initial === 'web_ahead') await f.gate.idle(f.agent);
    else f.gate.resume(sid, { status, ok: false });
    assert.deepEqual(f.gate.retryQueue(sid), { retryQueueCount: 2 });
    assert.ok(f.store.get(sid).parkedInputs.every(p => p.reviewRetry && !p.auto));
    f.gate.dispose();
    const gate = f.makeGate();
    status = 'pulled';
    const ready = { status, ok: true };
    f.agent.inbox.nextTurn.shift();
    await gate.idle(f.agent);
    gate.resume(sid, ready);
    gate.resume(sid, ready, { manual: true });
    assert.equal(f.state.wakes, 0);
    const { retryQueueToken } = gate.retryQueue(sid);
    assert.ok(retryQueueToken);
    assert.equal(gate.resume(sid, ready, { manual: true, retryToken: retryQueueToken }), true);
    assert.equal(f.state.wakes, 1);
    gate.dispose();
  }
});

test('a second attempt while the picker wakes stays pending even if verification succeeds', async () => {
  const f = createFixture();
  const modelSelection = { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium', reasoningEffort: 'low' };
  const payload = { agent: f.agent, step: 1, messages: [user('first', 'a')], modelSelection };
  assert.equal(await f.gate.admit(payload, async () => {
    f.agent.inbox.nextTurn.push(user('second', 'b'));
    return { resumedTab: true };
  }), false);
  assert.deepEqual(f.gate.retryQueue(sid), { retryQueueCount: 2 });
  await assert.rejects(f.gate.admit({ ...payload, step: 2 }), /等待确认/);
});

test('recovered preflight keeps concurrent user retries visible with attachments, separate from system context', async () => {
  const d = createDeferred();
  const f = createFixture({ syncImpl: () => d.promise });
  const context = { ...user('note', 'meta'), source: { kind: 'runtime-context' } };
  const attachment = { ...user('attachment', 'a'), content: [{ type: 'image', image: { id: 'ref' } }] };
  const pending = f.admit([context, attachment]);
  f.agent.inbox.nextStep.push(user('steer', 'b'));
  f.agent.inbox.nextTurn.push(user('retry', 'c'));
  d.resolve({ status: 'in_sync', resumedTab: true, ok: true });
  assert.equal(await pending, false);
  assert.equal(f.gate.retryQueue(sid).retryQueueCount, 3);
  assert.deepEqual(f.agent.inbox.nextStep, [context]);
  assert.deepEqual(f.agent.inbox.nextTurn.map(m => m.id), ['a', 'c', 'b']);
  assert.equal(f.agent.inbox.nextTurn[0], attachment);
  assert.equal(JSON.stringify(f.store.get(sid)).includes('attachment'), false);
  const claimed = f.agent.inbox.nextTurn.shift();
  assert.equal(await f.admit(claimed), false);
  assert.equal(f.state.syncCalls.length, 1);
  assert.equal(f.agent.inbox.nextTurn.length, 3);
  f.agent.inbox.nextTurn.splice(0, 2);
  await assert.rejects(f.admit(f.agent.inbox.nextTurn[0], { provider: 'workbuddy' }), /原定发送到 Gemini/);
});

test('ordinary queued turns are unaffected by the retry review guard', async () => {
  const f = createFixture();
  f.agent.inbox.nextTurn.push(user('later', 'normal2'));
  assert.equal(await f.admit(user('first', 'normal1')), true);
  assert.deepEqual(f.gate.retryQueue(sid), {});
  assert.deepEqual(f.agent.inbox.nextTurn.map(m => m.id), ['normal2']);
});

test('resume keeps parked marker across wake so a subsequent model switch is still blocked until right target admits', async () => {
  let webStatus = 'web_ahead';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const msg = user('hello', 'm1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.agent.inbox.nextTurn[0], msg);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => [p.id, p.provider, p.chatUrl, p.auto]), [
    ['m1', GEMINI_CDP_PROVIDER_ID, chatUrl, true],
  ]);

  // Resume wakes the queued input, but MUST NOT clear parkedInputs before admit() succeeds.
  f.gate.resume(sid, { ok: true, status: 'pulled' });
  assert.equal(f.state.wakes, 1);
  assert.equal(f.store.get(sid).parkedInputs.length, 1);
  assert.equal(f.gate.queued(sid), true);

  // Calling resume again before pre-step must not double-wake.
  f.gate.resume(sid, { ok: true, status: 'pulled' });
  assert.equal(f.state.wakes, 1);

  // Simulate DSH popping nextTurn[0] before pre-step and user switching to workbuddy.
  f.agent.inbox.nextTurn.length = 0;
  webStatus = 'in_sync';
  await assert.rejects(
    () => f.admit(msg, { provider: 'workbuddy' }),
    /原定发送到 Gemini Web/,
  );
  // Protection must remain intact even after a blocked wrong-model attempt.
  assert.equal(f.store.get(sid).parkedInputs.length, 1);
  await assert.rejects(
    () => f.admit(msg, { provider: 'workbuddy' }),
    /原定发送到 Gemini Web/,
  );
  assert.equal(f.store.get(sid).parkedInputs.length, 1);

  // Switching back to Gemini Web admits and clears the marker.
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
  assert.equal(f.gate.queued(sid), false);
});

test('local provider hitting web_ahead is tagged with its real provider and survives reload accurately', async () => {
  let webStatus = 'web_ahead';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const msg = user('local question', 'local-1');

  assert.equal(await f.admit(msg, { provider: 'workbuddy' }), false);
  assert.equal(f.state.syncCalls.at(-1).mode, 'peek');
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => [p.id, p.provider, p.chatUrl, p.auto]), [
    ['local-1', 'workbuddy', chatUrl, true],
  ]);

  // Simulate plugin reload.
  const gate2 = f.makeGate();
  assert.equal(gate2.queued(sid), true);

  // Switching to Gemini Web or another local provider must be rejected with the real target name.
  await assert.rejects(
    () => f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate2 }),
    (err) => err.message.includes('workbuddy') && !err.message.includes('原定发送到 Gemini Web'),
  );
  await assert.rejects(
    () => f.admit(msg, { provider: 'other-local', targetGate: gate2 }),
    (err) => err.message.includes('workbuddy') && err.message.includes('other-local'),
  );
  assert.equal(f.store.get(sid).parkedInputs[0].provider, 'workbuddy');

  // Same local provider can proceed even when Chrome goes offline.
  webStatus = 'unavailable';
  assert.equal(await f.admit(msg, { provider: 'workbuddy', targetGate: gate2 }), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
  assert.equal(gate2.queued(sid), false);
});

test('local offline work stays allowed alongside a parked Gemini input without clearing it', async () => {
  let webStatus = 'unavailable';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const geminiMsg = user('for gemini', 'g1');
  const localMsg = user('for local', 'l1');

  assert.equal(await f.admit(geminiMsg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.store.get(sid).parkedInputs[0].auto, false);

  // Unrelated local message runs normally while Chrome is offline and must keep g1 protected.
  assert.equal(await f.admit(localMsg, { provider: 'workbuddy' }), true);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['g1']);
  assert.equal(f.gate.queued(sid), true);

  // Other non-web_ahead statuses also keep local work unblocked.
  for (const status of ['draft', 'web_busy', 'tab_not_open', 'diverged', 'delivery_unknown', 'delivery_unmatched']) {
    webStatus = status;
    assert.equal(await f.admit(user(`local ${status}`, `l-${status}`), { provider: 'workbuddy' }), true);
  }
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['g1']);
});

test('a background check resolving a reviewed delivery cannot wake a manually parked input, including after reload', async () => {
  const f = createFixture({ syncImpl: async () => ({ ok: false, status: 'delivery_unmatched' }) });
  f.agent.model = { current: () => ({ provider: GEMINI_CDP_PROVIDER_ID }) };
  const input = user('new input', 'next');
  assert.equal(await f.admit(input), false);
  assert.equal(f.store.get(sid).parkedInputs[0].auto, false);
  const result = { ok: true, status: 'dsh_ahead' };
  f.gate.resume(sid, result);
  f.gate.dispose();
  const reloaded = f.makeGate();
  await reloaded.idle(f.agent);
  reloaded.resume(sid, result);
  assert.equal(f.state.wakes, 0);
  assert.equal(f.agent.inbox.nextTurn[0], input);
  assert.equal(reloaded.queued(sid), true);
  reloaded.resume(sid, result, { manual: true });
  reloaded.resume(sid, result, { manual: true });
  assert.equal(f.state.wakes, 1);
  assert.equal(f.store.get(sid).parkedInputs[0].id, 'next');
  reloaded.dispose();
});

test('binding change blocks parked message even with same provider, and clears when unbound without conflict', async () => {
  let webStatus = 'draft';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const msg = user('bound', 'b1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.store.get(sid).parkedInputs[0].chatUrl, chatUrl);

  // Binding changed directly without gate.clear(): resume must not wake and admit must block.
  f.store.set(sid, { chatUrl: otherChatUrl });
  f.gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 0);
  assert.equal(f.store.get(sid).parkedInputs.length, 1);

  await assert.rejects(
    () => f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }),
    /会话绑定已变化/,
  );
  assert.equal(f.store.get(sid).parkedInputs.length, 1);

  // Restoring original binding lets the parked message be admitted and clears the marker.
  f.store.set(sid, { chatUrl });
  webStatus = 'in_sync';
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);

  // Pending-delivery-only session (empty chatUrl) clears matched parked entry once unbound cleanly.
  f.store.set(sid, { chatUrl: undefined, pendingDelivery: { id: 'p1' } });
  webStatus = 'web_ahead';
  const msg2 = user('pending', 'b2');
  assert.equal(await f.admit(msg2, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  f.store.set(sid, { pendingDelivery: undefined });
  assert.equal(await f.admit(msg2, { provider: GEMINI_CDP_PROVIDER_ID }), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
});

test('re-parking the same message deduplicates inbox and parkedInputs while updating auto flag', async () => {
  let webStatus = 'web_ahead';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const msg = user('retry me', 'dup-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.agent.inbox.nextTurn.length, 1);
  assert.equal(f.store.get(sid).parkedInputs.length, 1);
  assert.equal(f.store.get(sid).parkedInputs[0].auto, true);

  // Re-parking while still present in nextTurn must not duplicate it.
  webStatus = 'draft';
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.agent.inbox.nextTurn.length, 1);
  assert.equal(f.store.get(sid).parkedInputs.length, 1);
  assert.equal(f.store.get(sid).parkedInputs[0].auto, false);
});

test('replaced or cancelled queue head is never woken and keeps parked marker until admitted or cleared', async () => {
  let webStatus = 'web_ahead';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const original = user('orig', 'q1');
  const replacement = user('new', 'q2');

  assert.equal(await f.admit(original, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.state.syncCalls.length, 1);

  // Queue head replaced by q2: resume must not wake q2 and must not clear q1's parked entry.
  f.agent.inbox.nextTurn.splice(0, 1, replacement);
  f.gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 0);
  assert.equal(f.gate.queued(sid), false);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['q1']);

  // Admitting q2 on another provider succeeds (even with Chrome offline) and leaves q1 protected.
  webStatus = 'unavailable';
  assert.equal(await f.admit(replacement, { provider: 'workbuddy' }), true);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['q1']);

  // Cancelled queue head (empty inbox): idle() must not poll unnecessarily.
  webStatus = 'web_ahead';
  const msg3 = user('cancel me', 'q3');
  assert.equal(await f.admit(msg3, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  const callsBeforeIdle = f.state.syncCalls.length;
  f.agent.inbox.nextTurn.length = 0;
  await f.gate.idle(f.agent);
  assert.equal(f.state.syncCalls.length, callsBeforeIdle);
  assert.equal(f.gate.queued(sid), false);
  assert.equal(f.state.wakes, 0);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['q1', 'q3']);

  // Explicit clear drops both held and all parked entries.
  f.gate.clear(sid);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
  assert.equal(f.gate.queued(sid), false);
});

test('failed target persistence never releases any message to the host inbox', async () => {
  const f = createFixture({ syncImpl: async () => ({ status: 'web_ahead' }) });
  const batch = [user('context', 'one'), user('question', 'two')];
  f.store.set = () => { throw new Error('write failed'); };
  await assert.rejects(f.admit(batch), /write failed/);
  f.store.set = () => null;
  await assert.rejects(f.admit(batch), /未加入队列/);
  assert.equal(f.agent.inbox.nextTurn.length, 0);
  assert.equal(f.agent.inbox.nextStep.length, 0);
  f.gate.resume(sid, { ok: true, status: 'pulled' });
  assert.equal(f.state.wakes, 0);
});

test('batch of multiple messages protects every message id across step 1 and steering steps without dropping id-less items', async () => {
  let webStatus = 'web_ahead';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const m1 = user('first', 'batch-1');
  const mNoId = user('no id');
  const m2 = user('second', 'batch-2');

  assert.equal(await f.admit([m1, mNoId, m2], { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.agent.inbox.nextTurn.length, 1);
  assert.equal(f.agent.inbox.nextTurn[0].id, 'batch-2');
  assert.equal(f.agent.inbox.nextStep.length, 2);
  assert.equal(f.agent.inbox.nextStep[0].id, 'batch-1');
  assert.equal(f.agent.inbox.nextStep[1].id, undefined);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['batch-1', 'batch-2']);

  // Re-parking the same batch must not duplicate id'd messages.
  assert.equal(await f.admit([m1, m2], { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.agent.inbox.nextTurn.length, 1);
  assert.equal(f.agent.inbox.nextStep.length, 2);

  // Tail runs on step 1 with Gemini: only batch-2 clears; batch-1 stays protected!
  webStatus = 'in_sync';
  assert.equal(await f.admit(m2, { provider: GEMINI_CDP_PROVIDER_ID, step: 1 }), true);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['batch-1']);

  // If user switches to workbuddy before batch-1 runs on step 2, it must be blocked.
  await assert.rejects(
    () => f.admit(m1, { provider: 'workbuddy', step: 2 }),
    /原定发送到 Gemini Web/,
  );
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['batch-1']);

  // Running batch-1 on step 2 with Gemini clears it without calling syncSessionFromWeb.
  const callsBeforeStep2 = f.state.syncCalls.length;
  assert.equal(await f.admit(m1, { provider: GEMINI_CDP_PROVIDER_ID, step: 2 }), true);
  assert.equal(f.state.syncCalls.length, callsBeforeStep2);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
});

test('batch containing one conflicting parked message blocks the entire batch without clearing protection', async () => {
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: 'draft' }) });
  const parkedMsg = user('for gemini', 'mix-1');
  const freshMsg = user('fresh', 'mix-2');

  assert.equal(await f.admit(parkedMsg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  await assert.rejects(
    () => f.admit([freshMsg, parkedMsg], { provider: 'workbuddy' }),
    /原定发送到 Gemini Web/,
  );
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['mix-1']);
});

test('id-less tail message is held safely in nextTurn without installing an ambiguous held wake id', async () => {
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  const noId = user('anon');

  assert.equal(await f.admit(noId, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  assert.equal(f.agent.inbox.nextTurn[0], noId);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
  f.gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 0);
});

test('re-entrant wake re-park preserves new held entry and synchronous wake failure restores held', async () => {
  let webStatus = 'web_ahead';
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const msg = user('reenter', 're-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);

  // Synchronous throw inside wake() restores held and keeps parkedInputs.
  f.state.wakeHook = () => { throw new Error('wake boom'); };
  assert.throws(() => f.gate.resume(sid, { ok: true, status: 'pulled' }), /wake boom/);
  assert.equal(f.gate.queued(sid), true);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['re-1']);

  // Next resume works cleanly and if wake triggers a synchronous re-park, held is preserved.
  let reParked;
  f.state.wakeHook = () => {
    f.agent.inbox.nextTurn.length = 0;
    f.state.wakeHook = null;
    reParked = f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID });
  };
  f.gate.resume(sid, { ok: true, status: 'pulled' });
  assert.equal(await reParked, false);
  assert.equal(f.agent.inbox.nextTurn[0], msg);
  assert.equal(f.gate.queued(sid), true);
});

test('concurrent admit checks cannot bypass a fresh park or a clear() generation bump', async () => {
  const d1 = createDeferred();
  const d2 = createDeferred();
  let callIndex = 0;
  const f = createFixture({
    syncImpl: () => {
      callIndex += 1;
      if (callIndex === 1) return d1.promise;
      if (callIndex === 2) return d2.promise;
      return Promise.resolve({ ok: true, status: 'in_sync' });
    },
  });
  const msg = user('race', 'race-1');

  // Race A: gemini call finishes first and parks; concurrent workbuddy call gets stale in_sync.
  const pGemini = f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID });
  const pLocal = f.admit(msg, { provider: 'workbuddy' });
  d1.resolve({ ok: true, status: 'web_ahead' });
  assert.equal(await pGemini, false);
  d2.resolve({ ok: true, status: 'in_sync' });
  await assert.rejects(() => pLocal, /原定发送到 Gemini Web/);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => [p.id, p.provider]), [
    ['race-1', GEMINI_CDP_PROVIDER_ID],
  ]);

  // Race B: two concurrent checks for same provider; first parks, second gets stale in_sync.
  f.gate.clear(sid);
  const d3 = createDeferred();
  const d4 = createDeferred();
  let phase2 = 0;
  const f2 = createFixture({
    syncImpl: () => (++phase2 === 1 ? d3.promise : d4.promise),
  });
  const pFirst = f2.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID });
  const pSecond = f2.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID });
  d3.resolve({ ok: true, status: 'web_ahead' });
  assert.equal(await pFirst, false);
  d4.resolve({ ok: true, status: 'in_sync' });
  await assert.rejects(() => pSecond, /状态在检查期间发生变化/);
  assert.deepEqual(f2.store.get(sid).parkedInputs.map((p) => p.id), ['race-1']);

  // Race C: gate.clear(sid) during in-flight check invalidates stale result even if chatUrl is unchanged.
  const d5 = createDeferred();
  const f3 = createFixture({ syncImpl: () => d5.promise });
  const pInflight = f3.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID });
  f3.gate.clear(sid);
  d5.resolve({ ok: true, status: 'web_ahead' });
  await assert.rejects(() => pInflight, /会话绑定在检查期间发生变化/);
  assert.equal(f3.store.get(sid).parkedInputs, undefined);
  assert.equal(f3.gate.queued(sid), false);
});

test('aborted check, thrown sync, or missing inbox splice preserves existing parked protection', async () => {
  const ac = new AbortController();
  let failSync = false;
  let webStatus = 'draft';
  const f = createFixture({
    syncImpl: async () => {
      if (failSync) throw new Error('boom');
      return { ok: true, status: webStatus };
    },
  });
  const msg = user('protect me', 'prot-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  failSync = true;
  await assert.rejects(() => f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), /boom/);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['prot-1']);

  failSync = false;
  ac.abort(new Error('cancelled'));
  await assert.rejects(() => f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, signal: ac.signal }), /cancelled/);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['prot-1']);

  // Missing inbox.splice throws instead of dropping parked protection.
  const noInboxAgent = { id: sid, status: 'idle', wake() {} };
  f.state.currentAgent = noInboxAgent;
  await assert.rejects(
    () => f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetAgent: noInboxAgent }),
  );
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['prot-1']);
});

test('concurrent unrelated admit does not clobber another parked message or its held entry', async () => {
  const d1 = createDeferred();
  const d2 = createDeferred();
  let n = 0;
  const f = createFixture({ syncImpl: () => (++n === 1 ? d1.promise : d2.promise) });
  const m1 = user('gemini', 'u1');
  const m2 = user('local', 'u2');

  const p1 = f.admit(m1, { provider: GEMINI_CDP_PROVIDER_ID });
  const p2 = f.admit(m2, { provider: 'workbuddy' });
  d1.resolve({ ok: true, status: 'web_ahead' });
  assert.equal(await p1, false);
  d2.resolve({ ok: true, status: 'in_sync' });
  assert.equal(await p2, true);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['u1']);
  assert.equal(f.gate.queued(sid), true);
  f.gate.resume(sid, { ok: true, status: 'pulled' });
  assert.equal(f.state.wakes, 1);
});

test('legacy parked entry without provider defaults to Gemini Web; empty provider stays isolated', async () => {
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: 'in_sync' }) });
  f.store.set(sid, { parkedInputs: [{ id: 'legacy-1', chatUrl }] });
  await assert.rejects(
    () => f.admit(user('legacy', 'legacy-1'), { provider: 'workbuddy' }),
    /原定发送到 Gemini Web/,
  );
  assert.equal(await f.admit(user('legacy', 'legacy-1'), { provider: GEMINI_CDP_PROVIDER_ID }), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);

  // Empty provider recorded when modelSelection is omitted.
  const f2 = createFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  assert.equal(await f2.gate.admit({ agent: f2.agent, messages: [user('anon-prov', 'ep-1')], step: 1 }), false);
  assert.equal(f2.store.get(sid).parkedInputs[0].provider, '');
  await assert.rejects(
    () => f2.admit(user('anon-prov', 'ep-1'), { provider: GEMINI_CDP_PROVIDER_ID }),
    /原目标模型/,
  );
  await assert.rejects(
    () => f2.admit(user('anon-prov', 'ep-1'), { provider: 'workbuddy' }),
    /原目标模型/,
  );
});

test('dispose stops wakes and polls without erasing persisted parkedInputs', async () => {
  const f = createFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  const msg = user('persist', 'disp-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID }), false);
  f.gate.dispose();
  f.gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  await f.gate.idle(f.agent);
  assert.equal(f.state.wakes, 0);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['disp-1']);

  // Fresh gate after reload still enforces protection.
  const gate2 = f.makeGate();
  await assert.rejects(
    () => f.admit(msg, { provider: 'workbuddy', targetGate: gate2 }),
    /原定发送到 Gemini Web/,
  );
});

function createAgentWithModel(id, initialProvider = GEMINI_CDP_PROVIDER_ID, onWake = () => {}) {
  let provider = initialProvider;
  let throwOnModelRead = false;
  let customModelResult = undefined;
  let useCustomResult = false;
  const agent = {
    id,
    status: 'idle',
    model: {
      current() {
        if (throwOnModelRead) throw new Error('model read failed');
        if (useCustomResult) return customModelResult;
        return provider ? { provider, model: 'web:Gemini' } : undefined;
      },
    },
    wake() {
      onWake();
    },
    inbox: {
      nextTurn: [],
      nextStep: [],
      splice(target, index, count, items) {
        const key = target === 'next-turn' ? 'nextTurn' : 'nextStep';
        this[key].splice(index, count, ...items);
      },
    },
  };
  return {
    agent,
    setProvider(next) {
      useCustomResult = false;
      throwOnModelRead = false;
      provider = next;
    },
    setCustomModelResult(val) {
      useCustomResult = true;
      throwOnModelRead = false;
      customModelResult = val;
    },
    setThrowOnModelRead(flag) {
      throwOnModelRead = flag;
    },
  };
}

function createReloadFixture({
  initialChatUrl = chatUrl,
  initialProvider = GEMINI_CDP_PROVIDER_ID,
  syncImpl = async () => ({ ok: true, status: 'in_sync' }),
  confirmImpl = async () => true,
  logger,
} = {}) {
  const store = createGeminiBindingStore({ stateFile: null });
  if (initialChatUrl !== null) store.set(sid, { chatUrl: initialChatUrl });
  const state = { wakes: 0, syncCalls: [], wakeHook: null, currentAgent: null };
  const handle = createAgentWithModel(sid, initialProvider, () => {
    state.wakes += 1;
    if (state.wakeHook) state.wakeHook();
  });
  state.currentAgent = handle.agent;
  const adapter = {
    syncSessionFromWeb: (id, opts) => {
      state.syncCalls.push({ id, mode: opts?.mode, signal: opts?.signal });
      return syncImpl(id, opts);
    },
    confirmSessionDelivery: async () => confirmImpl(sid),
  };
  const makeGate = () => createAdmissionGate({
    bindingStore: store,
    adapter,
    getAgent: (id) => (id === sid ? state.currentAgent : null),
    logger,
  });
  const admit = (messages, { provider = initialProvider, step = 1, signal, targetAgent = state.currentAgent, targetGate } = {}) =>
    targetGate.admit({
      agent: targetAgent,
      messages: Array.isArray(messages) ? messages : [messages],
      step,
      signal,
      modelSelection: provider === undefined ? undefined : { provider },
    });
  return { store, state, handle, agent: handle.agent, adapter, makeGate, admit };
}

for (const blocked of ['incomplete', 'unavailable']) {
test(`reload rehydrates a manual queue after ${blocked}, preserves confirmation policy and prevents duplicate resume`, async () => {
  let webStatus = 'draft';
  const f = createReloadFixture({ syncImpl: async () => ({ ok: true, status: webStatus }) });
  const gate1 = f.makeGate();
  const msg = user('resume after reload', 'rl-manual-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate1 }), false);
  assert.equal(f.store.get(sid).parkedInputs[0].auto, false);

  // Plugin reload: held map is lost, durable parkedInputs & inbox remain.
  gate1.dispose();
  const gate2 = f.makeGate();
  assert.equal(gate2.queued(sid), true);

  // Manual-only policy must be preserved across reload: idle() and auto_pull resume do nothing.
  const callsBefore = f.state.syncCalls.length;
  await gate2.idle(f.agent);
  assert.equal(f.state.syncCalls.length, callsBefore);
  gate2.resume(sid, { ok: true, status: 'pulled' }, { manual: false });
  assert.equal(f.state.wakes, 0);

  // Non-ready manual results must not wake or consume the wake token.
  gate2.resume(sid, { ok: false, status: 'pulled' }, { manual: true });
  gate2.resume(sid, { ok: true, status: 'pulled', hasDraft: true }, { manual: true });
  gate2.resume(sid, { ok: true, status: 'diverged' }, { manual: true });
  gate2.resume(sid, { ok: false, status: blocked }, { manual: true });
  assert.equal(f.state.wakes, 0);

  const confirmation = () => {
    const { retryQueueToken } = gate2.retryQueue(sid);
    assert.equal(!!retryQueueToken, blocked === 'unavailable');
    return { manual: true, retryToken: retryQueueToken };
  };
  if (blocked === 'unavailable') {
    gate2.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
    assert.equal(f.state.wakes, 0, 'sync after a lost connection must wait for review');
  }
  // Ready manual resume rebuilds held and wakes once; repeated manual/auto calls do NOT double-wake.
  gate2.resume(sid, { ok: true, status: 'pulled' }, confirmation());
  assert.equal(f.state.wakes, 1);
  assert.equal(f.store.get(sid).parkedInputs.length, 1);
  assert.equal(gate2.queued(sid), true);
  gate2.resume(sid, { ok: true, status: 'pulled' }, confirmation());
  gate2.resume(sid, { ok: true, status: 'in_sync' }, confirmation());
  await gate2.idle(f.agent);
  assert.equal(f.state.wakes, 1);

  // If admit() re-parks the woken message, the fresh park clears woken and allows a future manual resume.
  f.agent.inbox.nextTurn.length = 0;
  webStatus = 'draft';
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate2 }), false);
  gate2.resume(sid, { ok: true, status: 'in_sync' }, confirmation());
  assert.equal(f.state.wakes, 2);

  // Finally admit under matching provider clears parkedInputs.
  f.agent.inbox.nextTurn.length = 0;
  webStatus = 'in_sync';
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate2 }), true);
  assert.equal(f.store.get(sid).parkedInputs, undefined);
  assert.equal(gate2.queued(sid), false);
});
}

test('reload rehydrates auto parked input cleanly and concurrent idle/resume wake at most once', async () => {
  const pullDeferred = createDeferred();
  let syncCalls = 0;
  const f = createReloadFixture({
    syncImpl: (_id, opts) => {
      syncCalls += 1;
      if (opts?.mode === 'preflight') return Promise.resolve({ ok: true, status: 'web_ahead' });
      return pullDeferred.promise;
    },
  });
  const gate1 = f.makeGate();
  const msg = user('auto after reload', 'rl-auto-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate1 }), false);
  assert.equal(f.store.get(sid).parkedInputs[0].auto, true);
  gate1.dispose();

  const gate2 = f.makeGate();
  const p1 = gate2.idle(f.agent);
  const p2 = gate2.idle(f.agent);
  // Only one pull should start for the rehydrated auto entry.
  assert.equal(syncCalls, 2);

  // A manual resume winning the race while idle pull is in flight wakes once; idle finishing must not double-wake.
  gate2.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 1);
  pullDeferred.resolve({ ok: true, status: 'pulled' });
  await Promise.all([p1, p2]);
  assert.equal(f.state.wakes, 1);

  // Test fresh reload where idle() itself completes and wakes once.
  const f2 = createReloadFixture({
    syncImpl: async (_id, opts) => ({ ok: true, status: opts?.mode === 'preflight' ? 'web_ahead' : 'pulled' }),
  });
  const gA = f2.makeGate();
  assert.equal(await f2.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gA }), false);
  gA.dispose();
  const gB = f2.makeGate();
  await Promise.all([gB.idle(f2.agent), gB.idle(f2.agent)]);
  assert.equal(f2.state.wakes, 1);
  await gB.idle(f2.agent);
  gB.resume(sid, { ok: true, status: 'pulled' }, { manual: false });
  assert.equal(f2.state.wakes, 1);
});

test('reload fails closed when provider, model interface, binding, queue head, idle status, or durable entry is invalid', async () => {
  const msg = user('guarded', 'neg-1');

  // 1. Provider mismatch blocks rehydration (Gemini parked vs workbuddy selected).
  const f1 = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  const g1 = f1.makeGate();
  assert.equal(await f1.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: g1 }), false);
  g1.dispose();
  const g1b = f1.makeGate();
  f1.handle.setProvider('workbuddy');
  const calls1 = f1.state.syncCalls.length;
  await g1b.idle(f1.agent);
  g1b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f1.state.syncCalls.length, calls1);
  assert.equal(f1.state.wakes, 0);

  // 2. Switching back to matching provider allows rehydration & single wake.
  f1.handle.setProvider(GEMINI_CDP_PROVIDER_ID);
  g1b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f1.state.wakes, 1);

  // 3. Missing / undefined / throwing / empty agent.model.current() fails closed.
  const f2 = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  const g2 = f2.makeGate();
  assert.equal(await f2.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: g2 }), false);
  g2.dispose();
  const g2b = f2.makeGate();
  f2.handle.setCustomModelResult(undefined);
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  f2.handle.setCustomModelResult({ provider: '' });
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  f2.handle.setThrowOnModelRead(true);
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  const noModelAgent = { ...f2.agent, model: undefined };
  f2.state.currentAgent = noModelAgent;
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  await g2b.idle(noModelAgent);
  assert.equal(f2.state.wakes, 0);

  // 4. Binding changed or unbound fails closed.
  f2.state.currentAgent = f2.agent;
  f2.handle.setProvider(GEMINI_CDP_PROVIDER_ID);
  f2.store.set(sid, { chatUrl: otherChatUrl });
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  f2.store.set(sid, { chatUrl: undefined });
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 0);

  // 5. Queue head replaced or busy (non-idle) fails closed.
  f2.store.set(sid, { chatUrl });
  f2.agent.status = 'running';
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 0);
  f2.agent.status = 'idle';
  f2.agent.inbox.nextTurn.splice(0, 1, user('other', 'other-1'));
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 0);

  // 6. Corrupted duplicate parkedInputs with conflicting providers fails closed.
  f2.agent.inbox.nextTurn.splice(0, 1, msg);
  f2.store.set(sid, {
    parkedInputs: [
      { id: 'neg-1', provider: GEMINI_CDP_PROVIDER_ID, chatUrl, auto: true, parkedAt: 1 },
      { id: 'neg-1', provider: 'workbuddy', chatUrl, auto: true, parkedAt: 2 },
    ],
  });
  await g2b.idle(f2.agent);
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 0);

  // 7. Empty recorded provider fails closed even if current model selection is absent.
  f2.store.set(sid, { parkedInputs: [{ id: 'neg-1', provider: '', chatUrl, auto: true, parkedAt: 3 }] });
  f2.handle.setCustomModelResult(undefined);
  await g2b.idle(f2.agent);
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 0);

  // 8. Legacy entry without provider defaults to Gemini Web and without auto stays manual-only.
  f2.store.set(sid, { parkedInputs: [{ id: 'neg-1', chatUrl }] });
  f2.handle.setProvider('workbuddy');
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 0);
  f2.handle.setProvider(GEMINI_CDP_PROVIDER_ID);
  await g2b.idle(f2.agent);
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: false });
  assert.equal(f2.state.wakes, 0);
  g2b.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f2.state.wakes, 1);
});

test('local provider parked on web_ahead rehydrates only for that local provider after reload', async () => {
  const f = createReloadFixture({
    initialProvider: 'workbuddy',
    syncImpl: async () => ({ ok: true, status: 'web_ahead' }),
  });
  const gate1 = f.makeGate();
  const msg = user('local reload', 'loc-rl-1');

  assert.equal(await f.admit(msg, { provider: 'workbuddy', targetGate: gate1 }), false);
  gate1.dispose();

  const gate2 = f.makeGate();
  f.handle.setProvider(GEMINI_CDP_PROVIDER_ID);
  gate2.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 0);

  f.handle.setProvider('workbuddy');
  gate2.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 1);
  gate2.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 1);
});

test('live held drops safely when model switches away mid-flight or before idle, and rehydrates on switch back', async () => {
  const pullDeferred = createDeferred();
  let call = 0;
  const f = createReloadFixture({
    syncImpl: () => {
      call += 1;
      if (call === 1) return Promise.resolve({ ok: true, status: 'web_ahead' });
      return pullDeferred.promise;
    },
  });
  const gate = f.makeGate();
  const msg = user('switch test', 'sw-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate }), false);

  // Start idle pull on Gemini, then switch model to workbuddy before pull resolves.
  const idlePromise = gate.idle(f.agent);
  f.handle.setProvider('workbuddy');
  pullDeferred.resolve({ ok: true, status: 'pulled' });
  await idlePromise;
  assert.equal(f.state.wakes, 0);

  // While on workbuddy, idle() does not poll again.
  const callsOnWrongModel = f.state.syncCalls.length;
  await gate.idle(f.agent);
  assert.equal(f.state.syncCalls.length, callsOnWrongModel);

  // Switching back to Gemini lets manual resume rehydrate and wake once.
  f.handle.setProvider(GEMINI_CDP_PROVIDER_ID);
  gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 1);
});

test('detach preserves durable parkedInputs across agent/disposed, handles delayed detach safely, and lets reopened agent rehydrate', async () => {
  const d1 = createDeferred();
  let mode = 'deferred';
  const f = createReloadFixture({
    syncImpl: () => (mode === 'deferred' ? d1.promise : Promise.resolve({ ok: true, status: mode })),
  });
  const gate = f.makeGate();
  const msg = user('survive dispose', 'det-1');

  // 1. In-flight admit is invalidated by detach(sid, agentA) without deleting existing parkedInputs.
  mode = 'draft';
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate }), false);
  const oldAgent = f.agent;
  mode = 'deferred';
  const pendingAdmit = f.admit(user('other', 'det-2'), { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate });
  gate.detach(sid, oldAgent);
  f.state.currentAgent = null;
  d1.resolve({ ok: true, status: 'web_ahead' });
  await assert.rejects(() => pendingAdmit, /会话绑定在检查期间发生变化/);
  assert.deepEqual(f.store.get(sid).parkedInputs.map((p) => p.id), ['det-1']);

  // 2. Reopen session with a new Agent instance carrying restored durable inbox.
  const reopened = createAgentWithModel(sid, GEMINI_CDP_PROVIDER_ID, () => { f.state.wakes += 1; });
  reopened.agent.inbox.nextTurn.push(msg);
  f.state.currentAgent = reopened.agent;
  assert.equal(gate.queued(sid), true);

  // Cross-model send on reopened agent is still blocked.
  await assert.rejects(
    () => f.admit(msg, { provider: 'workbuddy', targetAgent: reopened.agent, targetGate: gate }),
    /原定发送到 Gemini Web/,
  );

  // 3. Delayed detach for oldAgent while newAgent has an in-flight admit must NOT abort newAgent's check.
  const d2 = createDeferred();
  mode = 'deferred';
  f.adapter.syncSessionFromWeb = () => d2.promise;
  const newAdmit = f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetAgent: reopened.agent, targetGate: gate });
  gate.detach(sid, oldAgent);
  d2.resolve({ ok: true, status: 'draft' });
  assert.equal(await newAdmit, false);

  // Manual policy preserved; manual resume wakes reopened agent once.
  await gate.idle(reopened.agent);
  assert.equal(f.state.wakes, 0);
  gate.resume(sid, { ok: true, status: 'in_sync' }, { manual: true });
  assert.equal(f.state.wakes, 1);
});

test('failed clear suppresses repeated wakes across detach/reopen while keeping cross-model admit guard', async () => {
  const f = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  const gate = f.makeGate();
  const msg = user('cleanup fail', 'cf-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate }), false);
  const realSet = f.store.set.bind(f.store);
  f.store.set = () => { throw new Error('disk full'); };

  // clear() cannot persist removal, but must still suppress wake/rehydrate and UI queued state.
  gate.clear(sid);
  assert.equal(gate.queued(sid), false);
  await gate.idle(f.agent);
  gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 0);

  // Suppression must survive detach(sid, oldAgent) + reopen on a new agent.
  gate.detach(sid, f.agent);
  const reopened = createAgentWithModel(sid, GEMINI_CDP_PROVIDER_ID, () => { f.state.wakes += 1; });
  reopened.agent.inbox.nextTurn.push(msg);
  f.state.currentAgent = reopened.agent;
  assert.equal(gate.queued(sid), false);
  await gate.idle(reopened.agent);
  gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 0);

  // Durable target guard must still block wrong-model send in admit().
  await assert.rejects(
    () => f.admit(msg, { provider: 'workbuddy', targetAgent: reopened.agent, targetGate: gate }),
    /原定发送到 Gemini Web/,
  );

  // Once storage recovers and the message is re-parked, suppression clears normally.
  f.store.set = realSet;
  reopened.agent.inbox.nextTurn.length = 0;
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetAgent: reopened.agent, targetGate: gate }), false);
  assert.equal(gate.queued(sid), true);
  gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 1);
});

test('in-flight idle pull aborted by clear or dispose never wakes, and wake throw after reload restores held for retry', async () => {
  const pullDeferred = createDeferred();
  let call = 0;
  const f = createReloadFixture({
    syncImpl: () => {
      call += 1;
      return call === 1 ? Promise.resolve({ ok: true, status: 'web_ahead' }) : pullDeferred.promise;
    },
  });
  const gate1 = f.makeGate();
  const msg = user('clear during idle', 'ci-1');
  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate1 }), false);
  gate1.dispose();

  const gate2 = f.makeGate();
  const idleP = gate2.idle(f.agent);
  gate2.clear(sid);
  pullDeferred.resolve({ ok: true, status: 'pulled' });
  await idleP;
  assert.equal(f.state.wakes, 0);

  // Re-park, reload, then test synchronous wake throw restores held and clears woken so retry works.
  const f2 = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'draft' }) });
  const gA = f2.makeGate();
  assert.equal(await f2.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gA }), false);
  gA.dispose();
  const gB = f2.makeGate();
  f2.state.wakeHook = () => { throw new Error('transient wake error'); };
  assert.throws(() => gB.resume(sid, { ok: true, status: 'in_sync' }, { manual: true }), /transient wake error/);
  f2.state.wakeHook = null;
  gB.resume(sid, { ok: true, status: 'in_sync' }, { manual: true });
  assert.equal(f2.state.wakes, 2);

  // Re-entrant clear inside wake followed by throw must NOT restore held.
  const f3 = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'draft' }) });
  const gC = f3.makeGate();
  assert.equal(await f3.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gC }), false);
  f3.state.wakeHook = () => {
    gC.clear(sid);
    throw new Error('after clear');
  };
  assert.throws(() => gC.resume(sid, { ok: true, status: 'in_sync' }, { manual: true }), /after clear/);
  assert.equal(gC.queued(sid), false);
  f3.state.wakeHook = null;
  gC.resume(sid, { ok: true, status: 'in_sync' }, { manual: true });
  assert.equal(f3.state.wakes, 1);

  // dispose() during in-flight idle pull must never wake.
  const dDispose = createDeferred();
  let n = 0;
  const f4 = createReloadFixture({
    syncImpl: () => (++n === 1 ? Promise.resolve({ ok: true, status: 'web_ahead' }) : dDispose.promise),
  });
  const gD = f4.makeGate();
  assert.equal(await f4.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gD }), false);
  const idleDispose = gD.idle(f4.agent);
  gD.dispose();
  dDispose.resolve({ ok: true, status: 'pulled' });
  await idleDispose;
  assert.equal(f4.state.wakes, 0);
  assert.deepEqual(f4.store.get(sid).parkedInputs.map((p) => p.id), ['ci-1']);
});

test('replacing live agent directly without detach still drops stale held and rehydrates for the new agent', async () => {
  const f = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'web_ahead' }) });
  const gate = f.makeGate();
  const msg = user('swap agent', 'swap-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate }), false);
  const oldAgent = f.agent;
  const foreign = createAgentWithModel(sid, GEMINI_CDP_PROVIDER_ID, () => { f.state.wakes += 100; });
  // Foreign idle call while oldAgent is still live must NOT disturb oldAgent's held entry.
  await gate.idle(foreign.agent);
  assert.equal(f.state.wakes, 0);

  // Now genuinely replace getAgent(sid) with newAgent holding restored nextTurn[0].
  const newAgentHandle = createAgentWithModel(sid, GEMINI_CDP_PROVIDER_ID, () => { f.state.wakes += 1; });
  newAgentHandle.agent.inbox.nextTurn.push(msg);
  f.state.currentAgent = newAgentHandle.agent;
  assert.notEqual(oldAgent, newAgentHandle.agent);
  gate.resume(sid, { ok: true, status: 'pulled' }, { manual: true });
  assert.equal(f.state.wakes, 1);
});

test('queued(sid, binding) reuses pre-read binding without calling bindingStore.get and falls back when omitted', async () => {
  const f = createReloadFixture({ syncImpl: async () => ({ ok: true, status: 'draft' }) });
  const gate = f.makeGate();
  const msg = user('pre-read', 'pr-1');

  assert.equal(await f.admit(msg, { provider: GEMINI_CDP_PROVIDER_ID, targetGate: gate }), false);
  const snapshot = f.store.get(sid);

  let getCalls = 0;
  const realGet = f.store.get.bind(f.store);
  f.store.get = (id) => {
    getCalls += 1;
    return realGet(id);
  };

  // Passing pre-read binding (or explicit null) avoids bindingStore.get completely.
  assert.equal(gate.queued(sid, snapshot), true);
  assert.equal(gate.queued(sid, { chatUrl }), false);
  assert.equal(gate.queued(sid, null), false);
  assert.equal(getCalls, 0);

  // Omitting binding (or passing undefined) preserves original lookup behavior.
  assert.equal(gate.queued(sid), true);
  assert.equal(gate.queued(sid, undefined), true);
  assert.equal(getCalls, 2);

  // Failed-clear suppression still applies when a pre-read snapshot is passed.
  f.store.set = () => { throw new Error('disk full'); };
  gate.clear(sid);
  const beforeSuppressedCheck = getCalls;
  assert.equal(gate.queued(sid, snapshot), false);
  assert.equal(getCalls, beforeSuppressedCheck);
});
