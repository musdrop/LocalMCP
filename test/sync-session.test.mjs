import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiCdpLlmAdapter, createGeminiBindingStore, GEMINI_CDP_PROVIDER_ID } from '../dsh-plugin/gemini-cdp-llm.js';
import { createSessionSync } from '../dsh-plugin/host/session-sync.js';
import { createSyncCoordinator } from '../dsh-plugin/sync/coordinator.js';
import { canResumeInput, canSend } from '../dsh-plugin/sync/policy.js';
import { bindingSummary, createSessionState } from '../dsh-plugin/sync/session-state.js';

const sid = 'fixture';
const chatUrl = 'https://gemini.google.com/app/fixture';
const provider = GEMINI_CDP_PROVIDER_ID;

function fixture(t) {
  const store = createGeminiBindingStore({ stateFile: null });
  const events = [];
  const agent = { id: sid, status: 'idle', model: { current: () => ({ provider }) },
    inbox: { nextTurn: [{ id: 'q', role: 'user', content: 'keep' }], nextStep: [] }, wake: () => events.push('wake') };
  const live = new Map([[sid, agent]]);
  store.set(sid, { chatUrl, parkedInputs: [{ id: 'q', chatUrl, provider, parkedAt: 1, auto: false }] });
  const adapter = createGeminiCdpLlmAdapter({ bindingStore: store,
    onBindingRemoved: id => sessions.bindingRemoved(id), fetchImpl() { assert.fail('unexpected browser request'); } });
  const sessions = createSessionSync({ adapter, getAgent: id => live.get(id),
    clearStepActive: () => events.push('steps'), modelChecks: { clear: () => events.push('model') },
    writer: { clearSession: () => events.push('writer'), isSessionTurnOpen: () => false },
    runtime: { forgetSession: () => events.push('forget'), handleAgentDisposed: () => events.push('detach'),
      buildBridgeState: () => ({ exposedSessions: [] }) },
  });
  t.after(sessions.start());
  return { adapter, store, sessions, agent, events, live };
}

test('only settled preflight results allow a send, a completed import only allows another preflight', () => {
  for (const status of ['in_sync', 'dsh_ahead', 'pulled', 'web_ahead', 'busy', 'interrupted', 'draft', 'reply_recovered', 'unknown']) {
    const result = { status, ok: true };
    assert.equal(canSend(result), ['in_sync', 'dsh_ahead'].includes(status));
    assert.equal(canResumeInput(result), ['in_sync', 'dsh_ahead', 'pulled'].includes(status));
    for (const blocked of [{ ...result, ok: false }, { ...result, hasDraft: true }]) {
      assert.equal(canSend(blocked), false);
      assert.equal(canResumeInput(blocked), false);
    }
  }
});

test('panel cannot invoke internal sync modes or apply a destructive decision without its current token', async t => {
  const { adapter, sessions, store, events } = fixture(t);
  for (const mode of ['preflight', 'peek', 'before_send', 'auto_pull', '__proto__', 'constructor']) {
    await assert.rejects(sessions.panelAction(sid, mode), /无效/);
  }
  for (const mode of ['rebind_fresh', 'merge', 'dsh_wins', 'accept_revision', 'retry_delivery', 'recover_reply']) {
    assert.equal((await sessions.panelAction(sid, mode)).status, 'stale_confirmation');
  }
  assert.deepEqual(events, []);
  assert.equal((await sessions.panelAction(sid, 'rebind_fresh', { syncToken: 'old' })).status, 'stale_confirmation');
  const deletion = t.mock.method(store, 'delete');
  const { syncToken } = adapter.getSyncState(sid);
  assert.equal((await sessions.panelAction(sid, 'rebind_fresh', { syncToken })).status, 'rebound_fresh');
  assert.equal(deletion.mock.callCount(), 1);
  assert.equal(store.get(sid), null);
  assert.deepEqual(events, ['steps', 'model', 'writer', 'forget']);
});

test('a retry parked while awaiting another sync stops a previously confirmed rebind', async t => {
  const { sessions, adapter, store } = fixture(t);
  let unlock;
  const locks = new Map([[sid, new Promise(resolve => { unlock = resolve; })]]);
  const coordinator = createSyncCoordinator({ store, locks, status() {}, busy: () => false });
  t.mock.method(adapter, 'syncSessionFromWeb', coordinator.sync);
  const result = sessions.panelAction(sid, 'dsh_wins', { syncToken: coordinator.token(sid) });
  store.set(sid, { parkedInputs: [{ ...store.get(sid).parkedInputs[0], reviewRetry: true }] });
  locks.delete(sid);
  unlock();
  assert.equal((await result).status, 'stale_confirmation');
  assert.equal(store.get(sid).chatUrl, chatUrl);
});

test('old callbacks, background pulls and detached agents cannot wake a manual input', async t => {
  const { sessions, adapter, agent, live, store, events } = fixture(t);
  const saved = store.get(sid);
  t.mock.method(adapter, 'syncSessionFromWeb', async () => ({ ok: true, status: 'in_sync' }));
  await sessions.synchronize(sid, { mode: 'auto_pull' });
  const pending = sessions.panelAction(sid, 'pull');
  live.set(sid, { ...agent });
  sessions.detach(agent);
  assert.equal((await pending).status, 'stale_confirmation');
  assert.deepEqual(events, []);
  sessions.detach(live.get(sid));
  assert.deepEqual(store.get(sid), saved);
  assert.deepEqual(events, ['steps', 'model', 'writer', 'detach']);
  await sessions.panelAction(sid, 'pull');
  await sessions.panelAction(sid, 'pull');
  assert.deepEqual(events.filter(e => e === 'wake'), ['wake']);
});

test('unbind does not drop guards on write failure or clear replacement state after asynchronous cleanup', async t => {
  const { sessions, adapter, store, events } = fixture(t);
  const saved = store.get(sid);
  const deletion = t.mock.method(store, 'delete', () => { throw new Error('disk full'); });
  await assert.rejects(sessions.unbind(sid), /disk full/);
  assert.deepEqual(store.get(sid), saved);
  assert.deepEqual(events, []);
  deletion.mock.restore();
  let release;
  t.mock.method(adapter, 'disposeActiveTurn', () => new Promise(resolve => { release = resolve; }));
  const pending = sessions.unbind(sid);
  assert.equal(store.get(sid), null);
  const fresh = store.set(sid, { chatUrl: `${chatUrl}2`, parkedInputs: saved.parkedInputs });
  release();
  assert.equal(await pending, true);
  assert.deepEqual(store.get(sid), fresh);
  assert.deepEqual(events, ['steps', 'model', 'writer', 'forget']);
});

test('a queued pull and a late web scan cannot update a replacement with the same session ID and chat URL', async t => {
  const { store } = fixture(t);
  const statuses = [];
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  let scans = 0;
  const coordinator = createSyncCoordinator({ store, locks: new Map(), busy: () => false,
    status: (_, name) => statuses.push(name), readWeb: () => { scans++; return promise; },
    readDsh: () => [], writeDsh: () => assert.fail('stale import'),
  });
  const old = coordinator.sync(sid);
  const queued = coordinator.sync(sid);
  coordinator.clear(sid);
  store.delete(sid);
  const replacement = store.set(sid, { chatUrl });
  resolve({ turns: [{ containerId: 'old', userText: 'Q', assistantText: 'A' }] });
  for (const pending of [old, queued]) assert.equal((await pending).status, 'stale_confirmation');
  assert.equal(scans, 1);
  assert.deepEqual(statuses, ['checking']);
  assert.deepEqual(store.get(sid), replacement);
  assert.equal((await coordinator.sync(sid, { mode: 'peek' })).status, 'web_ahead');
  assert.equal(scans, 2);
});

test('invalidated timers and manual pulls never follow a rebinding into a new queue', async t => {
  const { sessions, adapter, store, events } = fixture(t);
  const saved = store.get(sid);
  const sync = t.mock.method(adapter, 'syncSessionFromWeb', async () => ({ ok: true, status: 'in_sync' }));
  const timers = [];
  const timer = t.mock.method(globalThis, 'setTimeout', fn => { timers.push(fn); return { unref() {} }; });
  sessions.scheduleAutoPull(sid, 0);
  sessions.scheduleAutoPull(sid, 0);
  timer.mock.restore();
  assert.equal(timers.length, 1);
  const prior = sessions.panelAction(sid, 'pull');
  await sessions.unbind(sid);
  store.set(sid, saved);
  assert.equal((await prior).status, 'stale_confirmation');
  await timers[0]();
  assert.equal(sync.mock.callCount(), 1);
  assert.ok(!events.includes('wake'));
  await sessions.panelAction(sid, 'pull');
  assert.equal(events.at(-1), 'wake');
});

test('state projection restores settled results, keeps journal details private and checks host cancellation', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const state = createSessionState({ store, hostTurnCancelled: () => true });
  const binding = { chatUrl, syncLedger: { revisions: [{}] }, parkedInputs: [{ text: 'private' }] };
  for (const name of ['checking', 'importing', 'committing', 'restore']) state.set(sid, name);
  assert.equal(state.view(sid, binding).syncStatus, 'in_sync');
  state.set(sid, 'history_edited', '', 3);
  for (const name of ['checking', 'importing', 'restore']) state.set(sid, name);
  assert.equal(state.view(sid, binding).revisionCount, 3);
  binding.pendingDelivery = { id: 'd', userHash: 'hash', acknowledged: true, toolRoute: 'private' };
  assert.equal(state.view(sid, binding).canRecoverReply, false);
  binding.pendingDelivery.stoppedWaiting = true;
  assert.equal(state.view(sid, binding).canRecoverReply, true);
  assert.doesNotMatch(JSON.stringify({ ...bindingSummary(binding), ...state.view(sid, binding) }), /private/);
});
