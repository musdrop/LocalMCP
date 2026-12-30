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
