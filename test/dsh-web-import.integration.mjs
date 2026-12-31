// Real AgentLoop, in-memory sessions and one private JSONL test directory.
// No user profile, browser or network.
// Run with the DSH Node runtime, using DSH_INSTALL_DIR as the package anchor.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdmissionGate } from '../dsh-plugin/host/admission.js';
import { createWebTurnWriter } from '../dsh-plugin/host/web-turn-writer.js';
import { createSyncCoordinator } from '../dsh-plugin/sync/coordinator.js';
import { GEMINI_CDP_PROVIDER_ID } from '../dsh-plugin/sync/envelope.js';
import { createGeminiBindingStore } from '../dsh-plugin/sync/ledger.js';

const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve;
const load = name => import(pathToFileURL(resolve(`@deepseek-ai/${name}`)).href);
const { Context } = await load('cordis');
const { LlmAdapter } = await load('dsh-llm');
const { sessionFormatCatalog: catalog } = await load('dsh-session-format-catalog');
const { Session } = await load('dsh-session-store');
const ctx = new Context();
const temp = await realpath(tmpdir());
let testRoot;
const requests = [], failures = [], capturedTurns = new Map();
const chatUrl = 'https://gemini.google.com/app/offline';
const binding = { chatUrl };
let activeWriter = null;
const web = i => ({ userText: `web ${i}`, assistantText: `answer ${i}`, webTurnIdx: i });
const input = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] });

class LocalAdapter extends LlmAdapter {
  providerInfo(id) { return { id, name: 'Offline fixture' }; }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 65536 }, defaultMaxTokens: 1024 };
  }
  async *stream(options) {
    requests.push(options.messages);
    const lastUser = options.messages.findLast(m => m.source.kind === 'user')?.id;
    if (lastUser && activeWriter) {
      capturedTurns.set(`${options.sessionId}:${lastUser}`, activeWriter.captureHostTurn(options.sessionId));
    }
    if (options.model === 'web:Neon') {
      // Recreate the old adapter's missing levels on the second step.
      ctx.agents.get(options.sessionId).model.select({ provider: GEMINI_CDP_PROVIDER_ID, model: options.model, reasoningEffort: 'high' });
      const block = { type: 'tool-call', id: 'lmcp_echo_offline', name: 'offline_echo', arguments: '{}' };
      yield { type: 'block-start', index: 0, blockType: block.type };
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments };
      yield { type: 'block-end', index: 0, block };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    if (lastUser === 'interrupted') {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Fixture timeout', code: 'TIMEOUT' } } };
      return;
    }
    if (lastUser === 'cancelled') {
      ctx.agents.get(options.sessionId).cancel({ kind: 'user' });
      if (!options.signal?.aborted) {
        await new Promise(resolve => options.signal?.addEventListener('abort', resolve, { once: true }));
      }
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Cancelled', code: 'ABORTED' } } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'native answer' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'native answer' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function reopen(session) {
  const encode = value => JSON.parse(JSON.stringify(value));
  // Same default as the JSONL backend's toHeaderLine().
  const header = encode(catalog.encodeCurrentHeader({ ...session.header,
    delegationDepth: session.header.delegationDepth ?? 0 }, session.inheritedEventCount));
  const restore = catalog.createRestore(header, { recovery: 'strict', validation: 'current' });
  for (const event of await session.readEvents()) restore.decodeRow(encode(catalog.encodeCurrentEvent(event)));
  const log = restore.finish();
  const turns = log.events.filter(e => e.type === 'turn/start').map(e => e.data.turn);
  assert.deepEqual(turns, turns.map((_, i) => i + 1));
  assert.equal(log.events.filter(e => e.type === 'turn/end').length, turns.length);
  const data = await ctx.sessionData.create(log.header, { seed: log.events, inheritedEventCount: log.inheritedEventCount });
  try {
    const restored = Session.fromData(data, { mode: 'restore', projections: ctx.sessions.messageProjections });
    assert.deepEqual(restored.deriveMessages(), session.deriveMessages());
  } finally { await data.close(); }
  return turns.length;
}

try {
  for (const name of ['dsh-session-data-persisted', 'dsh-session-store', 'dsh-session-projection', 'dsh-agent',
    'dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-llm', 'dsh-agent-loop']) {
    const mod = await load(name);
    await ctx.plugin(mod.default ?? mod, {});
  }
  assert.equal(ctx.get('sessionPersistence'), undefined);
  ctx.llm.registerAdapter(['fixture', GEMINI_CDP_PROVIDER_ID], new LocalAdapter());
  ctx.on('agent/error', ({ error }) => failures.push(error));
  const admitted = [];
  ctx.on('agent/pre-step', (payload, next) => {
    admitted.push(...payload.messages.map(m => m.id));
    return next();
  });
  const writer = createWebTurnWriter(ctx, { geminiBindingStore: { get: () => binding } });
  activeWriter = writer;
  for (const blank of [false, true]) {
    const sessionId = blank ? 'web-first' : 'local-first';
    const handle = await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'local' } });
    const { agent } = handle;
    const send = async id => {
      const before = requests.length;
      agent.followup(input(id));
      await agent.whenIdle();
      if (id === 'interrupted') assert.equal(failures.shift()?.code, 'TIMEOUT');
      if (failures.length) throw failures[0];
      assert.equal(requests.length, before + 1);
    };
    try {
      if (!blank) await send('first');
      const initial = requests.length;
      for (const batch of [[web(1)], [web(2), web(3)]]) {
        const result = await writer.appendWebTurnsToDshSession(sessionId, batch, { chatUrl });
        assert.equal(result.appendedCount, batch.length);
        const replay = await writer.appendWebTurnsToDshSession(sessionId, batch, { chatUrl });
        assert.equal(replay.appendedCount, 0);
      }
      assert.equal(requests.length, initial);
      await send('next');
      await reopen(agent.session);
      assert.deepEqual(requests.at(-1).filter(m => m.id.startsWith('websync_')).map(m => m.content[0].text),
        ['web 1', 'answer 1', 'web 2', 'answer 2', 'web 3', 'answer 3']);
      await send('interrupted');
      const hostTurn = capturedTurns.get(`${sessionId}:interrupted`);
      assert.ok(hostTurn && Number.isSafeInteger(hostTurn.turn) && Number.isSafeInteger(hostTurn.startSeq));
      assert.equal(writer.captureHostTurn(sessionId), undefined);
      binding.pendingDelivery = { id: 'delivery', userMessageId: 'interrupted', hostTurn };
      assert.equal(writer.canRecoverInterrupted(sessionId, binding), true);
      assert.equal(writer.hostTurnCancelled(sessionId, binding), false);
      const restored = await writer.appendRecoveredReply(sessionId, 'late', {
        chatUrl, deliveryId: 'delivery', userMessageId: 'interrupted', isCurrent: () => true,
      });
      assert.ok(restored.assistantMessageId);
      assert.equal(writer.canRecoverInterrupted(sessionId, binding), true, 'can still confirm the saved answer after flush');
      const loc = writer.recoveredLocation(sessionId, restored.assistantMessageId);
      assert.ok(loc);
      assert.deepEqual(writer.recoveredLocation(sessionId, restored.assistantMessageId, loc), loc);
      assert.equal(agent.session.eventAt(loc.seq)?.type, 'assistant/message');
      assert.equal(agent.session.eventAt(loc.seq)?.data.message.id, restored.assistantMessageId);
      assert.equal(writer.recoveredLocation(sessionId, restored.assistantMessageId, { turn: loc.turn + 1, seq: loc.seq }), undefined);
      assert.equal(requests.length, initial + 2);
      await send('last');
      assert.equal(writer.canRecoverInterrupted(sessionId, binding), false, 'cannot recover after a later turn');
      delete binding.pendingDelivery;
      assert.equal(requests.at(-1).filter(m => m.id === restored.assistantMessageId).length, 1);
      assert.equal(agent.inbox.nextStep.length + agent.inbox.nextTurn.length, 0);
      const count = await reopen(agent.session);
      assert.equal(count, blank ? 6 : 7);
      console.log(`${sessionId}: ${count} continuous turns, restored exact messages, hostTurn + recoveredLocation verified, no extra requests`);
    } finally { await handle.dispose(); }
  }
  const cancelled = await ctx.agents.create({ sessionId: 'user-cancelled', agentOptions: { provider: 'fixture', model: 'local' } });
  try {
    const { agent } = cancelled;
    agent.followup(input('cancelled'));
    await agent.whenIdle();
    const hostTurn = capturedTurns.get(`${agent.id}:cancelled`);
    assert.ok(hostTurn);
    binding.pendingDelivery = { id: 'cancel-send', userMessageId: 'cancelled', interrupted: true, hostTurn };
    assert.equal(writer.canRecoverInterrupted(agent.id, binding), false);
    assert.equal(writer.hostTurnCancelled(agent.id, binding), true);
    assert.equal(await reopen(agent.session), 1);
    console.log('user-cancelled: rejected recovery and identified active user cancellation, strict restore passed');
  } finally { delete binding.pendingDelivery; await cancelled.dispose(); }
  const failed = await ctx.agents.create({ sessionId: 'legacy-effort', agentOptions: { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' } });
  try {
    const { agent } = failed;
    const before = requests.length;
    agent.followup(input('legacy-prompt'));
    await agent.whenIdle();
    assert.equal(failures.shift()?.code, 'UNSUPPORTED_REASONING_EFFORT');
    binding.pendingDelivery = { id: 'legacy-send', userMessageId: 'legacy-prompt', interrupted: true };
    assert.equal(writer.canRecoverInterrupted(agent.id, binding), true);
    const saved = await writer.appendRecoveredReply(agent.id, 'finished on web', {
      chatUrl, deliveryId: 'legacy-send', userMessageId: 'legacy-prompt',
    });
    assert.ok(saved.assistantMessageId);
    assert.equal(writer.canRecoverInterrupted(agent.id, binding), true, 'can still confirm the saved answer');
    const loc = writer.recoveredLocation(agent.id, saved.assistantMessageId);
    assert.ok(loc);
    assert.deepEqual(writer.recoveredLocation(agent.id, saved.assistantMessageId, loc), loc);
    assert.equal(requests.length, before + 1);
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(await reopen(agent.session), 2);
    console.log('Neon: identified failed effort check after a tool, recovered once with no replay, strict restore passed');
  } finally { delete binding.pendingDelivery; await failed.dispose(); }
  activeWriter = null;
  writer.dispose();

  // Exercise the real claim and pre-step waterfall with a queued question,
  // an interruption and a user who sends while prompt assembly is running.
  const sessionId = 'concurrent';
  const handle = await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'local' } });
  const { agent } = handle;
  const store = createGeminiBindingStore({ stateFile: null });
  store.set(sessionId, { chatUrl });
  const concurrent = createWebTurnWriter(ctx, { geminiBindingStore: store });
  const page = { turns: [web(1)] };
  const { sync } = createSyncCoordinator({ store, locks: new Map(), status() {}, busy: () => agent.status !== 'idle',
    readDsh: concurrent.getDshConversationTurns, writeDsh: concurrent.appendWebTurnsToDshSession, readWeb: async () => page });
  try {
    const initial = requests.length;
    const waiting = input('waiting'), steering = input('steering');
    agent.inbox.append('next-turn', waiting);
    agent.inbox.append('next-step', steering);
    assert.equal((await sync(sessionId)).status, 'pulled');
    assert.deepEqual(agent.inbox.nextTurn, [waiting]);
    assert.deepEqual(agent.inbox.nextStep, [steering]);
    assert.equal(requests.length, initial);
    agent.wake();
    await agent.whenIdle();
    assert.equal(requests.length, initial + 1);
    assert.deepEqual(requests.at(-1).filter(m => m.source.kind === 'user').slice(-2).map(m => m.id), ['steering', 'waiting']);

    page.turns.push(web(2));
    let interrupt = true;
    const off = agent.ctx.on('agent/inbox/claimed', ({ message }) => {
      if (message.source.kind !== 'localmcp-web-import') return;
      if (interrupt) agent.cancel({ kind: 'user' }, { keepInbox: true });
      else agent.followup(input('during-import'));
    });
    // This test deliberately has a local and a web exchange since the last sync.
    const pull = () => sync(sessionId, { mode: 'merge' });
    const stopped = await pull();
    assert.equal(stopped.status, 'unavailable', JSON.stringify(stopped));
    assert.equal(agent.inbox.hasPending, false);
    assert.equal(requests.length, initial + 1);
    assert.equal(store.get(sessionId).syncLedger.entries.length, 1);
    interrupt = false;
    const merged = await pull();
    off();
    assert.equal(merged.status, 'pulled', JSON.stringify(merged));
    await agent.whenIdle();
    if (failures.length) throw failures[0];
    assert.equal(requests.length, initial + 2);
    assert.equal(requests.at(-1).filter(m => m.id === 'during-import').length, 1);
    assert.equal(agent.inbox.hasPending, false);
    assert.equal(admitted.some(id => id.startsWith('websync_')), false);
    assert.equal(await reopen(agent.session), 5);
    console.log('concurrent: preserved queue, clean cancellation, one new follow-up, strict restore passed');

    // Driver convergence can replay a newly latched wake synchronously, before
    // an awaiter sees idle. Its first claim must not include the old marker.
    const offCancel = agent.ctx.on('agent/inbox/claimed', ({ message }) => {
      if (message.source.kind !== 'localmcp-web-import') return;
      offCancel();
      agent.cancel({ kind: 'user' }, { keepInbox: true });
      agent.followup(input('after-cancel'));
    });
    await assert.rejects(concurrent.appendWebTurnsToDshSession(sessionId, [web(3)], { chatUrl }));
    await agent.whenIdle();
    assert.equal(admitted.some(id => id.startsWith('websync_import_')), false);
    assert.equal(requests.length, initial + 3);
    assert.equal(requests.at(-1).at(-1).id, 'after-cancel');
    assert.equal(await reopen(agent.session), 7);
    console.log('cancel-wake: immediate follow-up did not consume a control message');
  } finally { concurrent.dispose(); await handle.dispose(); }

  // Same preflight -> parked input -> idle pull -> resume flow as the Host.
  const sid = 'admission';
  const held = await ctx.agents.create({ sessionId: sid, agentOptions: { provider: GEMINI_CDP_PROVIDER_ID, model: 'local' } });
  store.set(sid, { chatUrl });
  const loader = createWebTurnWriter(ctx, { geminiBindingStore: store });
  const { sync: doSync } = createSyncCoordinator({ store, locks: new Map(), status() {},
    busy: (id, inspect) => !inspect && loader.isSessionTurnOpen(id), readDsh: loader.getDshConversationTurns,
    writeDsh: loader.appendWebTurnsToDshSession, readWeb: async () => ({ turns: [web(1)] }) });
  const gate = createAdmissionGate({ bindingStore: store, getAgent: id => ctx.agents.get(id), adapter: { syncSessionFromWeb: doSync } });
  const idles = [];
  held.agent.ctx.on('agent/pre-step', async (payload, next) =>
    await gate.admit(payload) ? next() : { kind: 'enter', messages: [] });
  held.agent.ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && !loader.isImporting(agent)) idles.push(gate.idle(agent));
  });
  try {
    const initial = requests.length;
    held.agent.followup(input('after-web'));
    await held.agent.whenIdle();
    await Promise.all(idles);
    await held.agent.whenIdle();
    if (failures.length) throw failures[0];
    assert.equal(requests.length, initial + 1);
    assert.deepEqual(requests.at(-1).filter(m => ['user', 'assistant'].includes(m.role)).map(m => m.content[0].text),
      ['web 1', 'answer 1', 'after-web']);
    assert.equal(held.agent.inbox.hasPending, false);
    assert.equal(gate.queued(sid), false);
    assert.equal(await reopen(held.agent.session), 3);
    console.log('admission: parked input resumed once after web history, strict restore passed');
  } finally { gate.dispose(); loader.dispose(); await held.dispose(); }

  // Use a real AgentLoop claim, including a steer arriving while the tab is
  // silent. Neither a fresh follow-up nor a generic wake may drain this batch.
  const retrySid = 'offline-retries';
  const retryHandle = await ctx.agents.create({ sessionId: retrySid, agentOptions: { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium' } });
  const retryAgent = retryHandle.agent;
  store.set(retrySid, { chatUrl });
  const ready = { status: 'in_sync', ok: true };
  let stalled = true;
  const retryGate = createAdmissionGate({ bindingStore: store, getAgent: id => ctx.agents.get(id), adapter: {
    async syncSessionFromWeb() {
      if (!stalled) return ready;
      retryAgent.steer(input('second-try'));
      return { status: 'tab_unresponsive', ok: false };
    },
  } });
  retryAgent.ctx.on('agent/pre-step', async (payload, next) =>
    await retryGate.admit(payload) ? next() : { kind: 'enter', messages: [] });
  try {
    const initial = requests.length;
    retryAgent.followup(input('first-try'));
    await retryAgent.whenIdle();
    stalled = false;
    retryAgent.followup(input('keep-this'));
    await retryAgent.whenIdle();
    retryGate.resume(retrySid, ready, { manual: true });
    retryAgent.wake();
    await retryAgent.whenIdle();
    if (failures.length) throw failures[0];
    assert.equal(requests.length, initial);
    assert.deepEqual(retryAgent.inbox.nextTurn.map(m => m.id), ['first-try', 'second-try', 'keep-this']);
    assert.equal(retryAgent.inbox.nextStep.length, 0);
    assert.equal(retryAgent.inbox.remove('first-try'), true);
    assert.equal(retryAgent.inbox.remove('second-try'), true);
    const { retryQueueToken } = retryGate.retryQueue(retrySid);
    assert.ok(retryQueueToken);
    retryGate.resume(retrySid, ready, { manual: true });
    await retryAgent.whenIdle();
    assert.equal(requests.length, initial);
    assert.equal(retryGate.resume(retrySid, ready, { manual: true, retryToken: retryQueueToken }), true);
    await retryAgent.whenIdle();
    if (failures.length) throw failures[0];
    assert.equal(requests.length, initial + 1);
    assert.deepEqual(requests.at(-1).filter(m => m.source.kind === 'user').map(m => m.id), ['keep-this']);
    assert.equal(retryAgent.inbox.hasPending, false);
    assert.equal(await reopen(retryAgent.session), 4);
    console.log('offline retries: three attempts, only the selected prompt reached the adapter, strict restore passed');
  } finally { retryGate.dispose(); await retryHandle.dispose(); }

  // Also exercise the shipped compressed storage path and a new driver. A
  // second reopening verifies the first resumed driver's next turn number.
  testRoot = await mkdtemp(join(temp, 'localmcp-import-'));
  const backend = await load('dsh-session-persistence-jsonl');
  await ctx.plugin(backend.default ?? backend, { root: testRoot, compression: 'zstd' });
  assert.ok(ctx.get('sessionPersistence'));
  const durable = createWebTurnWriter(ctx, { geminiBindingStore: { get: () => binding } });
  const agentOptions = { provider: 'fixture', model: 'local' };
  let resumeSessionId, saved;
  const baseline = requests.length;
  for (let i = 0; i < 3; i++) {
    const live = i ? await ctx.agents.resume({ resumeSessionId, agentOptions }) : await ctx.agents.create({ agentOptions });
    try {
      const { agent } = live;
      resumeSessionId ??= agent.id;
      assert.equal(agent.id, resumeSessionId);
      if (i) assert.deepEqual(agent.session.deriveMessages(), saved);
      assert.equal(agent.inbox.hasPending, false);
      if (i === 2) break;
      const batch = i ? [web(3)] : [web(1), web(2)];
      await durable.appendWebTurnsToDshSession(agent.id, batch, { chatUrl });
      agent.followup(input(`disk-followup-${i}`));
      await agent.whenIdle();
      if (failures.length) throw failures[0];
      assert.equal(requests.length, baseline + i + 1);
      saved = agent.session.deriveMessages();
      assert.equal(saved.filter(m => m.id.startsWith('websync_')).length, i ? 6 : 4);
      assert.equal(ctx.agents.turnBoundaryOf(agent.session).lastTurn, (i + 1) * 2);
    } finally { await live.dispose(); }
  }
  durable.dispose();
  console.log('jsonl.zstd: closed and reopened twice through agents.resume, 4 continuous turns, identical messages');
} finally {
  try { await ctx.fiber.dispose(); }
  finally {
    if (testRoot) {
      assert.equal(dirname(await realpath(testRoot)), temp);
      await rm(testRoot, { recursive: true, maxRetries: 3 });
    }
  }
}
