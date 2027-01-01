import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_BINDING_EXPIRE_MS,
  DEFAULT_DORMANT_AFTER_MS,
  DEFAULT_MAX_ACTIVE_SESSIONS,
  createBridgeRuntime,
} from '../dsh-plugin/bridge/session-pool.js';
import { createGeminiBindingStore } from '../dsh-plugin/sync/binding-store.js';

function makeTempDir(prefix = 'localmcp-sync-pool-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAgent(id, { cwd = '/work/proj', title = '', lastActiveAt = null } = {}) {
  return {
    id,
    status: 'idle',
    session: {
      id,
      header: { cwd, title },
      deriveMessages: () => (
        lastActiveAt
          ? [{ role: 'user', timestamp: lastActiveAt, content: [{ type: 'text', text: 'hi' }] }]
          : []
      ),
    },
  };
}

function makePoolCtx(agents, { tools = [], onExecute = null } = {}) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  return {
    agents: {
      list: () => Array.from(byId.values()),
      get: (id) => byId.get(id),
      withInitiator: (_agent, fn) => fn(),
    },
    tools: {
      getAll: () => tools,
      execute: async (call, agent) => {
        if (onExecute) return onExecute(call, agent);
        return {
          results: [{
            result: {
              isError: false,
              content: [{ type: 'text', text: 'ok' }],
            },
          }],
        };
      },
    },
    get: () => undefined,
  };
}

async function rpcPost(url, token, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('getExposureStates: single list() pass with alias allocation, sorting, cap, dormant, expiration, and provisional semantics', () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const min = 60 * 1000;
  const hour = 60 * min;

  // 7 live bound sessions within 24h (so 5 active + 2 dormant by cap),
  // 1 live bound session idle > 24h (dormant by idle threshold),
  // 1 expired bound session (> 30 days, should be deleted),
  // 1 bound session whose agent is not live (excluded),
  // 1 provisional session with no binding yet (included as active when recent).
  const agents = [];
  for (let i = 1; i <= 7; i += 1) {
    agents.push(makeAgent(`sess-${i}`, { cwd: `/repo/alpha` }));
  }
  agents.push(makeAgent('sess-old', { cwd: '/repo/old' }));
  agents.push(makeAgent('sess-prov', { cwd: '/repo/prov' }));

  const rawStore = createGeminiBindingStore({ stateFile: null });
  // Seed sessions 1..7 with descending recency: sess-7 is newest, sess-1 is oldest among the 7.
  for (let i = 1; i <= 7; i += 1) {
    const patch = {
      chatUrl: `https://gemini.google.com/app/chat-${i}`,
      createdAt: now - (20 - i) * hour,
      lastActiveAt: now - (8 - i) * min,
    };
    // Leave sess-7 and sess-6 without aliases to verify collision-free allocation in one pass.
    if (i <= 5) patch.alias = `alias-${i}`;
    rawStore.set(`sess-${i}`, patch);
  }
  rawStore.set('sess-old', {
    chatUrl: 'https://gemini.google.com/app/chat-old',
    alias: 'alias-old',
    createdAt: now - 5 * 24 * hour,
    lastActiveAt: now - DEFAULT_DORMANT_AFTER_MS - hour,
  });
  rawStore.set('sess-expired', {
    chatUrl: 'https://gemini.google.com/app/chat-expired',
    alias: 'alias-expired',
    createdAt: now - 40 * 24 * hour,
    lastActiveAt: now - DEFAULT_BINDING_EXPIRE_MS - hour,
  });
  rawStore.set('sess-dead', {
    chatUrl: 'https://gemini.google.com/app/chat-dead',
    alias: 'alias-dead',
    createdAt: now - 2 * hour,
    lastActiveAt: now - 2 * min,
  });

  // Spy on bindingStore read/write methods to record exact performance counts.
  const counts = { list: 0, get: 0, set: 0, delete: 0 };
  const spiedStore = {
    ...rawStore,
    list: () => {
      counts.list += 1;
      return rawStore.list();
    },
    get: (sid) => {
      counts.get += 1;
      return rawStore.get(sid);
    },
    set: (sid, entry) => {
      counts.set += 1;
      return rawStore.set(sid, entry);
    },
    delete: (sid) => {
      counts.delete += 1;
      return rawStore.delete(sid);
    },
  };

  const ctx = makePoolCtx(agents);
  const runtime = createBridgeRuntime(ctx, {
    port: 0,
    ephemeralToken: true,
    bindingStore: spiedStore,
    now: () => now,
  });
  // Register a provisional entry (no binding in store yet) newer than sess-7.
  runtime.ensureSessionExposed('sess-prov', { alias: 'prov-one' });

  // Reset counters right before batch vs loop comparison.
  counts.list = 0;
  counts.get = 0;
  counts.set = 0;
  counts.delete = 0;

  const map = runtime.getExposureStates();
  assert.ok(map instanceof Map);
  // Single pass: exactly one list() call and zero get() calls even with provisional & missing-alias records.
  assert.equal(counts.list, 1, 'getExposureStates() must call bindingStore.list() exactly once');
  assert.equal(counts.get, 0, 'getExposureStates() must not call bindingStore.get() per provisional entry');

  // Verify expected ordering: active (capped at 5, newest first) then dormant (newest first).
  const orderedIds = Array.from(map.keys());
  assert.deepEqual(orderedIds, [
    'sess-prov',
    'sess-7',
    'sess-6',
    'sess-5',
    'sess-4',
    'sess-3',
    'sess-2',
    'sess-1',
    'sess-old',
  ]);
  const activeIds = orderedIds.filter((id) => map.get(id).state === 'active');
  const dormantIds = orderedIds.filter((id) => map.get(id).state === 'dormant');
  assert.equal(activeIds.length, DEFAULT_MAX_ACTIVE_SESSIONS);
  assert.deepEqual(activeIds, ['sess-prov', 'sess-7', 'sess-6', 'sess-5', 'sess-4']);
  assert.deepEqual(dormantIds, ['sess-3', 'sess-2', 'sess-1', 'sess-old']);

  // Excluded entries are not in the map; expired binding was removed from store.
  assert.equal(map.has('sess-expired'), false);
  assert.equal(rawStore.get('sess-expired'), null);
  assert.equal(map.has('sess-dead'), false);

  // Missing aliases were allocated without colliding with each other and persisted.
  const alias7 = map.get('sess-7').alias;
  const alias6 = map.get('sess-6').alias;
  assert.ok(alias7 && alias6);
  assert.notEqual(alias7.toLowerCase(), alias6.toLowerCase());
  assert.equal(rawStore.get('sess-7').alias, alias7);
  assert.equal(rawStore.get('sess-6').alias, alias6);

  // Mutating returned Map / entries must not corrupt internal pool state.
  map.get('sess-5').state = 'dormant';
  map.get('sess-5').alias = 'hacked';
  map.clear();
  const secondMap = runtime.getExposureStates();
  assert.equal(secondMap.get('sess-5').state, 'active');
  assert.equal(secondMap.get('sess-5').alias, 'alias-5');

  // Compare performance against looping getExposureState(sid) for every session.
  const allIds = [...orderedIds, 'sess-missing'];
  counts.list = 0;
  for (const sid of allIds) {
    const single = runtime.getExposureState(sid);
    const batched = secondMap.get(sid) || { state: 'none', alias: '', lastActiveAt: null };
    assert.deepEqual(single, batched);
  }
  assert.equal(counts.list, allIds.length, 'per-session loop calls list() once per session');
  assert.deepEqual(runtime.getExposureState(''), { state: 'none', alias: '', lastActiveAt: null });

  // Second batch pass with all aliases populated and expired binding gone does zero writes.
  counts.list = 0;
  counts.get = 0;
  counts.set = 0;
  counts.delete = 0;
  runtime.getExposureStates();
  assert.equal(counts.list, 1);
  assert.equal(counts.get, 0);
  assert.equal(counts.set, 0);
  assert.equal(counts.delete, 0);

  counts.list = 0;
  const snapshot = runtime.buildBridgeState();
  const exposures = runtime.getExposureStates(snapshot);
  const bindings = spiedStore.list();
  assert.equal(counts.list, 2, 'panel needs one pool build and one binding list, regardless of session count');
  assert.equal(counts.get, 0);
  for (const b of bindings) assert.deepEqual(exposures.get(b.sessionId), secondMap.get(b.sessionId));
});

test('getExposureStates: manual mode returns active exposed sessions in order', () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const a1 = makeAgent('m-1', { cwd: '/repo/one' });
  const a2 = makeAgent('m-2', { cwd: '/repo/two' });
  const runtime = createBridgeRuntime(makePoolCtx([a1, a2]), {
    port: 0,
    ephemeralToken: true,
    now: () => now,
  });
  runtime.exposeSession('m-1', { alias: 'first' });
  runtime.exposeSession('m-2', { alias: 'second', makeDefault: true });

  const map = runtime.getExposureStates();
  assert.deepEqual(Array.from(map.keys()), ['m-2', 'm-1']);
  assert.deepEqual(map.get('m-2'), { state: 'active', alias: 'second', lastActiveAt: now });
  assert.deepEqual(map.get('m-1'), { state: 'active', alias: 'first', lastActiveAt: now });
});

test('ensureSessionExposed: skips redundant bindingStore.set when lastActiveAt and alias are unchanged', () => {
  let currentNow = Date.UTC(2026, 11, 29, 12, 0, 0);
  const rawStore = createGeminiBindingStore({ stateFile: null });
  rawStore.set('sess-stable', {
    chatUrl: 'https://gemini.google.com/app/stable',
    alias: 'stable',
    lastActiveAt: currentNow,
  });

  let setCalls = 0;
  const spiedStore = {
    ...rawStore,
    set: (sid, entry) => {
      setCalls += 1;
      return rawStore.set(sid, entry);
    },
  };

  const runtime = createBridgeRuntime(makePoolCtx([makeAgent('sess-stable')]), {
    port: 0,
    ephemeralToken: true,
    bindingStore: spiedStore,
    now: () => currentNow,
  });

  runtime.ensureSessionExposed('sess-stable');
  assert.equal(setCalls, 0, 'no redundant write when lastActiveAt has not advanced and alias exists');

  currentNow += 5000;
  runtime.ensureSessionExposed('sess-stable');
  assert.equal(setCalls, 1, 'critical lastActiveAt advance writes immediately');
  assert.equal(rawStore.get('sess-stable').lastActiveAt, currentNow);
});

test('binding-store setMeta: skips unchanged disk writes and persists critical changes immediately', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bindings.json');
  const store = createGeminiBindingStore({ stateFile: file });

  let renameCount = 0;
  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (...args) => {
    renameCount += 1;
    return originalRename.apply(fs, args);
  });

  // 1. Deleting non-existent key does not write.
  assert.equal(store.setMeta('missing', undefined), false);
  assert.equal(renameCount, 0);

  // 2. Prototype pollution keys ignored without write.
  assert.equal(store.setMeta('__proto__', { bad: true }), false);
  assert.equal(store.setMeta('constructor', 'evil'), false);
  assert.equal(store.setMeta('prototype', 'evil'), false);
  assert.equal(renameCount, 0);

  // 3. Initial write happens immediately (no delay).
  assert.equal(store.setMeta('runtimeSettings', { cdpUrl: 'http://127.0.0.1:9333', retries: 3, flags: ['a', 'b'] }), true);
  assert.equal(renameCount, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).meta.runtimeSettings, {
    cdpUrl: 'http://127.0.0.1:9333',
    retries: 3,
    flags: ['a', 'b'],
  });

  // 4. Same value, different key order, and explicit undefined property produce 0 writes.
  assert.equal(store.setMeta('runtimeSettings', { retries: 3, flags: ['a', 'b'], cdpUrl: 'http://127.0.0.1:9333', extra: undefined }), false);
  assert.equal(renameCount, 1);

  // 5. Same primitive writes 0 times.
  assert.equal(store.setMeta('flag', true), true);
  assert.equal(renameCount, 2);
  assert.equal(store.setMeta('flag', true), false);
  assert.equal(renameCount, 2);

  // 6. Real change writes immediately.
  assert.equal(store.setMeta('runtimeSettings', { cdpUrl: 'http://127.0.0.1:9444', retries: 3, flags: ['a', 'b'] }), true);
  assert.equal(renameCount, 3);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).meta.runtimeSettings.cdpUrl, 'http://127.0.0.1:9444');

  // 7. Deleting existing key writes immediately; deleting again is a no-op.
  assert.equal(store.setMeta('flag', undefined), true);
  assert.equal(renameCount, 4);
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(file, 'utf8')).meta, 'flag'), false);
  assert.equal(store.setMeta('flag', undefined), false);
  assert.equal(renameCount, 4);
});

test('read_image delivery notice: queued:false truthfully reports no auto-upload, preserves replay and protocol', async (t) => {
  const agent = makeAgent('sess-img-1', { cwd: 'C:\\work' });
  const replayEvents = [];
  const runtime = createBridgeRuntime(
    makePoolCtx([agent], {
      tools: [
        {
          name: 'read_image',
          description: 'Read image file.',
          parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
        },
      ],
      onExecute: async () => ({
        results: [{
          result: {
            isError: false,
            content: [{ type: 'text', text: 'image-metadata-ok' }],
          },
        }],
      }),
    }),
    { port: 0, ephemeralToken: true },
  );
  runtime.setToolStartedListener((ev) => `replay-${replayEvents.push(ev)}`);
  runtime.exposeSession(agent.id, { alias: 'img-sess', makeDefault: true });

  const info = await runtime.mcpServer.start();
  t.after(() => runtime.mcpServer.close());

  // Tool description warns to end turn ONLY when status="queued".
  const listRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
  });
  const readImgTool = listRes.json.result.tools.find((tool) => tool.name === 'read_image');
  assert.ok(readImgTool);
  assert.doesNotMatch(readImgTool.description, /\[DSH Gemini Web Visual Delivery Protocol\]/);
  assert.match(readImgTool.description, /Gemini Web receives metadata first\./);
  assert.match(readImgTool.description, /status="queued"/);
  assert.match(readImgTool.description, /status="not-queued"/);
  assert.match(readImgTool.description, /<dsh-images source="read_image">/);
  assert.match(readImgTool.description, /For status="queued", end the turn for originals via <dsh-images source="read_image">\./);
  assert.match(readImgTool.description, /For status="not-queued", continue without waiting\./);

  // Case 1: queued: true -> concise queued notice with queue_position and manifest reference.
  let queuedReplayId;
  runtime.setImageReadListener(({ replayId }) => {
    queuedReplayId = replayId;
    return { queued: true, position: 2 };
  });
  const queuedRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: 'C:\\tmp\\shot"1.png' } },
  });
  assert.equal(queuedRes.status, 200);
  assert.ok(!queuedRes.json.result.isError);
  const queuedText = queuedRes.json.result.content.map((c) => c.text).join('\n');
  assert.match(queuedText, /image-metadata-ok/);
  assert.match(queuedText, /<dsh-image-delivery-notice status="queued" queue_position="2" delivery_timing="after-current-turn"/);
  assert.match(queuedText, /path="C:\\tmp\\shot&quot;1\.png"/);
  assert.match(queuedText, /<dsh-images source="read_image">/);
  assert.equal(replayEvents.length, 1);
  assert.equal(queuedReplayId, 'replay-1');
  assert.equal(replayEvents[0].toolName, 'read_image');
  assert.equal((await replayEvents[0].resultPromise).isError, false);

  // Case 2: queued: false -> truthful not-queued notice, no auto-upload, do not end turn waiting.
  runtime.setImageReadListener(() => ({ queued: false, position: 0 }));
  const notQueuedRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: 'C:\\tmp\\no-turn<2>.png' } },
  });
  assert.equal(notQueuedRes.status, 200);
  assert.ok(!notQueuedRes.json.result.isError);
  const notQueuedText = notQueuedRes.json.result.content.map((c) => c.text).join('\n');
  assert.match(notQueuedText, /image-metadata-ok/);
  assert.match(notQueuedText, /<dsh-image-delivery-notice status="not-queued" delivery_timing="none"/);
  assert.match(notQueuedText, /path="C:\\tmp\\no-turn&lt;2&gt;\.png"/);
  assert.match(notQueuedText, /不会自动上传/);
  assert.match(notQueuedText, /无需为此结束回复等待/);
  assert.doesNotMatch(notQueuedText, /请结束本轮/);
  assert.doesNotMatch(notQueuedText, /queue_position=/);
  // Original replay hook still fired and resolved cleanly.
  assert.equal(replayEvents.length, 2);
  assert.equal(replayEvents[1].args.file_path, 'C:\\tmp\\no-turn<2>.png');
  assert.equal((await replayEvents[1].resultPromise).content[0].text, 'image-metadata-ok');

  // Case 3: listener throws -> still truthfully reports not-queued without failing the tool call.
  runtime.setImageReadListener(() => { throw new Error('queue unavailable'); });
  const errListenerRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: 'C:\\tmp\\err.png' } },
  });
  assert.equal(errListenerRes.status, 200);
  assert.ok(!errListenerRes.json.result.isError);
  const errListenerText = errListenerRes.json.result.content.map((c) => c.text).join('\n');
  assert.match(errListenerText, /status="not-queued" delivery_timing="none"/);
  assert.match(errListenerText, /不会自动上传/);

  // Case 4: empty file_path with listener registered -> cannot resolve path, reports not-queued.
  runtime.setImageReadListener(() => ({ queued: true, position: 1 }));
  const emptyPathRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: '' } },
  });
  assert.equal(emptyPathRes.status, 200);
  assert.ok(!emptyPathRes.json.result.isError);
  const emptyPathText = emptyPathRes.json.result.content.map((c) => c.text).join('\n');
  assert.match(emptyPathText, /status="not-queued" delivery_timing="none"/);

  // Case 5: no listener registered -> no Gemini Web delivery notice injected.
  runtime.setImageReadListener(null);
  const noListenerRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: 'C:\\tmp\\plain.png' } },
  });
  assert.equal(noListenerRes.status, 200);
  const noListenerText = noListenerRes.json.result.content.map((c) => c.text).join('\n');
  assert.doesNotMatch(noListenerText, /<dsh-image-delivery-notice/);
  assert.equal(noListenerText, 'image-metadata-ok');
});

test('mode switch isolation: manual exposure/default never leaks into binding mode and provisional never leaks into manual mode', async (t) => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const manAgent = makeAgent('sess-man', { cwd: '/repo/shared-name' });
  const boundAgent = makeAgent('sess-bound', { cwd: '/repo/shared-name' });
  const provAgent = makeAgent('sess-prov', { cwd: '/repo/prov' });
  const callLog = [];

  const ctx = makePoolCtx([manAgent, boundAgent, provAgent], {
    tools: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: { p: { type: 'string' } } } }],
    onExecute: async ({ agent }) => {
      callLog.push(agent.id);
      return { results: [{ result: { isError: false, content: [{ type: 'text', text: agent.id }] } }] };
    },
  });
  const runtime = createBridgeRuntime(ctx, { port: 0, ephemeralToken: true, now: () => now });
  const info = await runtime.mcpServer.start();
  t.after(() => runtime.mcpServer.close());

  // Manual mode exposes sess-man with alias "shared-name" as default.
  const manualState = runtime.exposeSession(manAgent.id, { alias: 'shared-name', makeDefault: true });
  assert.equal(manualState.runtimeMode, 'manual');
  assert.equal(manualState.defaultSessionId, manAgent.id);

  // Switch to binding mode with a store containing sess-bound (no alias yet).
  const storeA = createGeminiBindingStore({ stateFile: null });
  storeA.set(boundAgent.id, {
    chatUrl: 'https://gemini.google.com/app/bound-1',
    lastActiveAt: now,
  });
  runtime.setBindingStore(storeA);

  const bindingState = runtime.buildBridgeState();
  assert.equal(bindingState.runtimeMode, 'binding');
  assert.equal(bindingState.boundCount, 1);
  assert.deepEqual(bindingState.exposedSessions.map((s) => s.sessionId), [boundAgent.id]);
  assert.equal(bindingState.defaultSessionId, boundAgent.id);
  assert.deepEqual(runtime.getExposureState(manAgent.id), { state: 'none', alias: '', lastActiveAt: null });
  // Manual alias must not collide with binding-mode alias allocation.
  assert.equal(storeA.get(boundAgent.id).alias, 'shared-name');

  // Tool call with alias "shared-name" routes to boundAgent, never manAgent; explicit manAgent fails closed.
  const aliasRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { p: '1', dsh_session: 'shared-name' } },
  });
  assert.equal(aliasRes.json.result.content[0].text, boundAgent.id);
  const manRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read', arguments: { p: '2', dsh_session: manAgent.id } },
  });
  assert.equal(manRes.json.result.isError, true);
  assert.deepEqual(callLog, [boundAgent.id]);

  // Register a provisional entry under storeA, then switch to storeB: provisional must clear.
  const prov = runtime.ensureSessionExposed(provAgent.id, { alias: 'prov-a' });
  assert.equal(prov.alias, 'prov-a');
  const storeB = createGeminiBindingStore({ stateFile: null });
  runtime.setBindingStore(storeB);
  assert.deepEqual(runtime.getExposureState(provAgent.id), { state: 'none', alias: '', lastActiveAt: null });
  assert.equal(runtime.buildBridgeState().boundCount, 0);

  // Register a provisional entry under storeB, then switch back to manual mode: neither prov nor old manual resurrects.
  runtime.ensureSessionExposed(provAgent.id, { alias: 'prov-b' });
  runtime.setBindingStore(null);
  const backManual = runtime.buildBridgeState();
  assert.equal(backManual.runtimeMode, 'manual');
  assert.equal(backManual.exposedCount, 0);
  assert.equal(backManual.defaultSessionId, null);
  assert.deepEqual(runtime.getExposureState(provAgent.id), { state: 'none', alias: '', lastActiveAt: null });
  assert.deepEqual(runtime.getExposureState(manAgent.id), { state: 'none', alias: '', lastActiveAt: null });
});

test('releaseProvisionalSession / refreshPool / handleAgentDisposed never delete non-expired persistent bindings', () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const agents = new Map([
    ['sess-bound', makeAgent('sess-bound', { cwd: '/repo/bound' })],
    ['sess-prov', makeAgent('sess-prov', { cwd: '/repo/prov' })],
  ]);
  const ctx = {
    agents: {
      list: () => Array.from(agents.values()),
      get: (id) => agents.get(id),
    },
    tools: { getAll: () => [] },
    get: () => undefined,
  };

  const rawStore = createGeminiBindingStore({ stateFile: null });
  rawStore.set('sess-bound', {
    chatUrl: 'https://gemini.google.com/app/persist',
    alias: 'persist',
    lastActiveAt: now,
  });
  let deleteCalls = 0;
  const spiedStore = {
    ...rawStore,
    delete: (sid) => {
      deleteCalls += 1;
      return rawStore.delete(sid);
    },
  };

  const runtime = createBridgeRuntime(ctx, {
    port: 0,
    ephemeralToken: true,
    bindingStore: spiedStore,
    now: () => now,
  });
  runtime.ensureSessionExposed('sess-prov', { alias: 'prov-temp' });

  // Calling releaseProvisionalSession on a bound session is a no-op; on provisional it clears only memory.
  assert.equal(runtime.releaseProvisionalSession('sess-bound'), false);
  assert.equal(runtime.releaseProvisionalSession('sess-prov'), true);
  assert.equal(deleteCalls, 0);
  assert.ok(rawStore.get('sess-bound'));
  assert.deepEqual(runtime.getExposureState('sess-prov'), { state: 'none', alias: '', lastActiveAt: null });

  // Disposing the bound agent and refreshing pool must leave the non-expired persistent binding intact.
  const boundAgent = agents.get('sess-bound');
  agents.delete('sess-bound');
  runtime.handleAgentDisposed(boundAgent);
  const afterDispose = runtime.refreshPool();
  assert.equal(afterDispose.boundCount, 0);
  assert.equal(deleteCalls, 0);
  assert.ok(rawStore.get('sess-bound'), 'non-expired persistent binding must survive handleAgentDisposed and refreshPool');

  // Re-attaching the live agent makes the binding callable again without re-binding.
  agents.set('sess-bound', boundAgent);
  assert.equal(runtime.refreshPool().boundCount, 1);

  // After caller deletes a binding directly, releaseProvisionalSession + refreshPool clears in-memory state immediately.
  rawStore.delete('sess-bound');
  runtime.releaseProvisionalSession('sess-bound');
  assert.equal(runtime.refreshPool().boundCount, 0);
  assert.deepEqual(runtime.getExposureState('sess-bound'), { state: 'none', alias: '', lastActiveAt: null });
});

test('dormant wake via route marker writes bindingStore.set once and static dsh_session hint stays exact', async (t) => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const route = 'a1b2c3d4e5f60718293a4b5c';
  const dormantAgent = makeAgent('sess-dorm', { cwd: '/repo/dorm' });
  const rawStore = createGeminiBindingStore({ stateFile: null });
  rawStore.set(dormantAgent.id, {
    chatUrl: 'https://gemini.google.com/app/dorm',
    alias: 'dorm',
    lastActiveAt: now - DEFAULT_DORMANT_AFTER_MS - 60_000,
    pendingDelivery: { id: 'deliv-1', toolRoute: route, cancelled: false },
  });
  let setCalls = 0;
  const spiedStore = {
    ...rawStore,
    set: (sid, patch) => {
      setCalls += 1;
      return rawStore.set(sid, patch);
    },
  };
  const runtime = createBridgeRuntime(
    makePoolCtx([dormantAgent], {
      tools: [{ name: 'read', description: 'Read.', parameters: { type: 'object', properties: { p: { type: 'string' } } } }],
    }),
    { port: 0, ephemeralToken: true, bindingStore: spiedStore, now: () => now },
  );
  const info = await runtime.mcpServer.start();
  t.after(() => runtime.mcpServer.close());

  const listRes = await rpcPost(info.url, runtime.token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const hint = listRes.json.result.tools[0].inputSchema.properties.dsh_session.description;
  assert.match(hint, /current dsh_session/i);
  assert.match(hint, /exactly/i);
  assert.match(hint, /old suffix/i);
  assert.match(hint, /one active session/i);

  setCalls = 0;
  const callRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'read', arguments: { p: 'wake', dsh_session: `dorm~lmcp~${route}` } },
  });
  assert.ok(!callRes.json.result.isError);
  assert.equal(setCalls, 1, 'waking a dormant binding via route marker must persist lastActiveAt only once');
  assert.equal(rawStore.get(dormantAgent.id).lastActiveAt, now);
});

test('standalone manual pool keeps expose / setDefault / renameAlias / remove / clear semantics intact', () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const a1 = makeAgent('m-1', { cwd: '/repo/alpha' });
  const a2 = makeAgent('m-2', { cwd: '/repo/beta' });
  const runtime = createBridgeRuntime(makePoolCtx([a1, a2]), {
    port: 0,
    ephemeralToken: true,
    now: () => now,
  });

  runtime.exposeSession('m-1', { alias: 'first' });
  runtime.setDefaultSession('m-2');
  assert.equal(runtime.buildBridgeState().defaultSessionId, 'm-2');
  assert.throws(() => runtime.renameSessionAlias('m-2', 'first'), /已被其他已共享会话占用/);
  runtime.renameSessionAlias('m-2', 'second');
  assert.equal(runtime.buildBridgeState().defaultAlias, 'second');
  const afterRemove = runtime.removeSession('m-2');
  assert.equal(afterRemove.defaultSessionId, 'm-1');
  assert.equal(afterRemove.exposedCount, 1);
  const afterClear = runtime.clearExposed();
  assert.equal(afterClear.exposedCount, 0);
  assert.equal(afterClear.defaultSessionId, null);
});
