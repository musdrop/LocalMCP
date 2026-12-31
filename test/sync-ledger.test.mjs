import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BINDING_STORE_VERSION,
  MAX_ENTRY_REVISIONS,
  MAX_LEDGER_REVISIONS,
  MAX_REVISION_TEXT_CHARS,
  SYNC_LEDGER_VERSION,
  acceptWebRevisions,
  commitCompletedDshTurn,
  commitPulledWebTurns,
  createGeminiBindingStore,
  findBindingOwnerByChatId,
  reconcileSyncLedger,
  redactSensitiveText,
} from '../dsh-plugin/sync/ledger.js';
import { hashText, normalizeForHash } from '../dsh-plugin/sync/envelope.js';

function makeTempDir(prefix = 'localmcp-sync-v2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEntry({
  idx,
  cid = '',
  u = '',
  a = '',
  origin = 'dsh',
  userHash = undefined,
  assistantHash = undefined,
  userMessageId = '',
  assistantMessageIds = [],
  deliveryId = '',
  syncedAt = 1000 + idx,
} = {}) {
  return {
    origin,
    userHash: userHash !== undefined ? userHash : hashText(normalizeForHash(u)),
    assistantHash: assistantHash !== undefined ? assistantHash : hashText(normalizeForHash(a)),
    webTurnIdx: idx,
    ...(cid ? { containerId: cid } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    ...(assistantMessageIds.length > 0 ? { assistantMessageIds } : {}),
    ...(deliveryId ? { deliveryId } : {}),
    syncedAt,
  };
}

test('binding-store: v1 read compatibility, v2 atomic write, clone isolation, and corrupt backup', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'bindings.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bindings: {
      'sess-1': {
        chatUrl: 'https://gemini.google.com/app/chatOne123',
        alias: 'one',
        lastSyncedCount: 2,
      },
    },
    meta: { schema: 'legacy' },
  }, null, 2));

  const store = createGeminiBindingStore({ stateFile: file });
  assert.equal(store.version, 1);
  assert.equal(store.getMeta('schema'), 'legacy');

  // Deep-clone isolation
  const got = store.get('sess-1');
  got.alias = 'mutated';
  got.nested = { bad: true };
  assert.equal(store.get('sess-1').alias, 'one');
  assert.equal(store.get('sess-1').nested, undefined);

  // Explicitly setting undefined deletes the field cleanly
  store.set('sess-1', { pendingDelivery: { id: 'del-1' } });
  assert.deepEqual(store.get('sess-1').pendingDelivery, { id: 'del-1' });
  store.set('sess-1', { pendingDelivery: undefined });
  assert.equal(Object.prototype.hasOwnProperty.call(store.get('sess-1'), 'pendingDelivery'), false);

  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.version, BINDING_STORE_VERSION);
  assert.equal(Object.prototype.hasOwnProperty.call(disk.bindings['sess-1'], 'pendingDelivery'), false);

  // No leftover .tmp files
  const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);

  // Prototype pollution keys ignored
  store.set('__proto__', { bad: true });
  store.setMeta('constructor', 'evil');
  assert.equal(store.get('__proto__'), null);
  assert.equal(store.getMeta('constructor'), null);

  // findBindingOwnerByChatId matches chatUrl and chatId fallback
  store.set('sess-2', { chatId: 'app:chatTwo456' });
  assert.equal(findBindingOwnerByChatId(store, 'app:chatOne123', 'sess-2')?.sessionId, 'sess-1');
  assert.equal(findBindingOwnerByChatId(store, 'app:chatTwo456', 'sess-1')?.sessionId, 'sess-2');
  assert.equal(findBindingOwnerByChatId(store, 'app:chatTwo456', 'sess-2'), null);

  // Corrupt JSON triggers backup on first write instead of silent overwrite
  const corruptFile = path.join(dir, 'corrupt.json');
  fs.writeFileSync(corruptFile, '{not valid json', 'utf8');
  const errors = [];
  const cStore = createGeminiBindingStore({ stateFile: corruptFile, onError: (err) => errors.push(err) });
  assert.equal(errors.length, 1);
  assert.ok(cStore.lastError instanceof Error);
  cStore.set('sess-recovered', { chatUrl: 'https://gemini.google.com/app/recovered1' });
  assert.ok(cStore.corruptBackupPath && fs.existsSync(cStore.corruptBackupPath));
  assert.equal(fs.readFileSync(cStore.corruptBackupPath, 'utf8'), '{not valid json');
  assert.equal(JSON.parse(fs.readFileSync(corruptFile, 'utf8')).version, BINDING_STORE_VERSION);
});

test('binding-store: failed persist rolls back in-memory state for set, delete, and setMeta', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetDir = path.join(dir, 'cannot-overwrite-dir');
  fs.mkdirSync(targetDir);
  const errors = [];
  const store = createGeminiBindingStore({ stateFile: targetDir, onError: (err) => errors.push(err) });

  assert.throws(() => store.set('sess-a', { chatUrl: 'https://gemini.google.com/app/a' }));
  assert.equal(store.get('sess-a'), null);
  assert.ok(store.lastError instanceof Error);
  assert.ok(errors.length >= 1);

  assert.throws(() => store.setMeta('k', 'v'));
  assert.equal(store.getMeta('k'), null);
});

test('reconcileSyncLedger: preserves duplicate turns by containerId and occurrence order without global dedup', () => {
  // 1. With distinct containerIds
  const ledgerCid = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 2, dshTurnCount: 2 },
    entries: [
      makeEntry({ idx: 0, cid: 'c0', u: '继续', a: '好的' }),
      makeEntry({ idx: 1, cid: 'c1', u: '改一下', a: '已改' }),
    ],
  };
  const recCid = reconcileSyncLedger({
    ledger: ledgerCid,
    webTurns: [
      { containerId: 'c0', userText: '继续', assistantText: '好的' },
      { containerId: 'c1', userText: '改一下', assistantText: '已改' },
      { containerId: 'c2', userText: '继续', assistantText: '好的' },
    ],
    dshTurns: [
      { userText: '继续', assistantText: '好的' },
      { userText: '改一下', assistantText: '已改' },
    ],
  });
  assert.equal(recCid.status, 'web_ahead');
  assert.equal(recCid.gap, false);
  assert.equal(recCid.historyEdited, false);
  assert.equal(recCid.incomplete, false);
  assert.equal(recCid.newWebTurns.length, 1);
  assert.equal(recCid.newWebTurns[0].containerId, 'c2');
  assert.equal(recCid.newWebTurns[0].webTurnIdx, 2);
  assert.equal(recCid.webTurnCount, 3);

  // 2. Without containerIds (contiguous occurrence order)
  const ledgerNoCid = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 2, dshTurnCount: 2 },
    entries: [
      makeEntry({ idx: 0, u: 'ok', a: 'yes' }),
      makeEntry({ idx: 1, u: 'next', a: 'done' }),
    ],
  };
  const recNoCid = reconcileSyncLedger({
    ledger: ledgerNoCid,
    webTurns: [
      { userText: 'ok', assistantText: 'yes' },
      { userText: 'next', assistantText: 'done' },
      { userText: 'ok', assistantText: 'yes' },
    ],
    dshTurns: [
      { userText: 'ok', assistantText: 'yes' },
      { userText: 'next', assistantText: 'done' },
    ],
  });
  assert.equal(recNoCid.status, 'web_ahead');
  assert.equal(recNoCid.newWebTurns.length, 1);
  assert.equal(recNoCid.newWebTurns[0].userText, 'ok');
  assert.equal(recNoCid.newWebTurns[0].webTurnIdx, 2);

  // 3. Duplicate text appearing in dshTurns must not silently swallow new web turn
  const recDshDup = reconcileSyncLedger({
    ledger: ledgerCid,
    webTurns: [
      { containerId: 'c1', userText: '改一下', assistantText: '已改' },
      { containerId: 'c2', userText: '继续', assistantText: '好的' },
    ],
    dshTurns: [
      { userText: '继续', assistantText: '好的' },
      { userText: '改一下', assistantText: '已改' },
      { userText: '继续', assistantText: '好的' },
    ],
  });
  assert.equal(recDshDup.status, 'diverged');
  assert.equal(recDshDup.newWebTurns.length, 1);
  assert.equal(recDshDup.newWebTurns[0].containerId, 'c2');
  assert.equal(recDshDup.newDshTurns.length, 1);
});

test('reconcileSyncLedger: distinguishes virtual-scroll head trim from head/middle/tail/reorder gaps', () => {
  const entries = Array.from({ length: 6 }, (_, i) => (
    makeEntry({ idx: i, cid: `resp-${i}`, u: `U${i}`, a: `A${i}` })
  ));
  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 6, dshTurnCount: 6 },
    entries,
  };
  const dsh = Array.from({ length: 6 }, (_, i) => ({ userText: `U${i}`, assistantText: `A${i}` }));

  // Normal head virtual scroll
  const scrolled = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'resp-4', userText: 'U4', assistantText: 'A4' },
      { containerId: 'resp-5', userText: 'U5', assistantText: 'A5' },
      { containerId: 'resp-6', userText: 'U6', assistantText: 'A6' },
    ],
    dshTurns: dsh,
  });
  assert.equal(scrolled.gap, false);
  assert.equal(scrolled.blocked, false);
  assert.equal(scrolled.newWebTurns.length, 1);
  assert.equal(scrolled.newWebTurns[0].webTurnIdx, 6);
  assert.equal(scrolled.webTurnCount, 7);

  // Gap past all known anchors
  const headGap = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'resp-8', userText: 'U8', assistantText: 'A8' },
      { containerId: 'resp-9', userText: 'U9', assistantText: 'A9' },
    ],
    dshTurns: dsh,
  });
  assert.equal(headGap.gap, true);
  assert.equal(headGap.blocked, true);
  assert.deepEqual(headGap.newWebTurns, []);
  assert.equal(headGap.webTurnCount, 6);

  // Middle gap (resp-3 vanished)
  const midGap = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'resp-2', userText: 'U2', assistantText: 'A2' },
      { containerId: 'resp-4', userText: 'U4', assistantText: 'A4' },
      { containerId: 'resp-5', userText: 'U5', assistantText: 'A5' },
      { containerId: 'resp-6', userText: 'U6', assistantText: 'A6' },
    ],
    dshTurns: dsh,
  });
  assert.equal(midGap.gap, true);
  assert.equal(midGap.blockedReason, 'middle_gap');
  assert.deepEqual(midGap.newWebTurns, []);

  // Tail missing (resp-5 absent without any edit)
  const tailGap = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'resp-3', userText: 'U3', assistantText: 'A3' },
      { containerId: 'resp-4', userText: 'U4', assistantText: 'A4' },
    ],
    dshTurns: dsh,
  });
  assert.equal(tailGap.gap, true);
  assert.equal(tailGap.blockedReason, 'tail_missing');
  assert.deepEqual(tailGap.newWebTurns, []);

  // Reordered containers
  const reordered = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'resp-5', userText: 'U5', assistantText: 'A5' },
      { containerId: 'resp-4', userText: 'U4', assistantText: 'A4' },
    ],
    dshTurns: dsh,
  });
  assert.equal(reordered.gap, true);
  assert.equal(reordered.blockedReason, 'reordered_containers');
  assert.deepEqual(reordered.newWebTurns, []);

  // Empty DOM with non-zero watermark
  const emptyDom = reconcileSyncLedger({ ledger, webTurns: [], dshTurns: dsh });
  assert.equal(emptyDom.gap, true);
  assert.deepEqual(emptyDom.newWebTurns, []);
});

test('reconcileSyncLedger: origin-aware wrapper stripping preserves native web content and ignores legacy wrappers', () => {
  const nativeMarkup = '@LocalMCP <dsh-system mode="full">example</dsh-system>\n我的原生网页消息';
  const wrappedDsh = '@LocalMCP <dsh-bind session="demo">rules</dsh-bind>\n\n来自DSH的问题';
  const wrappedOmittedOrigin = '@LocalMCP <dsh-bind session="x">rules</dsh-bind>\n\n旧DSH问题';

  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 3, dshTurnCount: 3 },
    entries: [
      makeEntry({ idx: 0, cid: 'c0', u: '来自DSH的问题', a: 'A0', origin: 'dsh' }),
      makeEntry({ idx: 1, cid: 'c1', u: '旧DSH问题', a: 'A1', origin: '' }), // v1 omitted origin
      makeEntry({ idx: 2, cid: 'c2', u: nativeMarkup, a: 'A2', origin: 'web' }),
    ],
  };
  delete ledger.entries[1].origin;

  const rec = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'c0', userText: wrappedDsh, assistantText: 'A0' },
      { containerId: 'c1', userText: wrappedOmittedOrigin, assistantText: 'A1' },
      { containerId: 'c2', userText: nativeMarkup, assistantText: 'A2' },
      { containerId: 'c3', userText: nativeMarkup, assistantText: 'A3' },
    ],
    dshTurns: [
      { userText: '来自DSH的问题', assistantText: 'A0' },
      { userText: '旧DSH问题', assistantText: 'A1' },
      { userText: nativeMarkup, assistantText: 'A2' },
    ],
  });
  assert.equal(rec.gap, false);
  assert.equal(rec.historyEdited, false);
  assert.equal(rec.newWebTurns.length, 1);
  assert.equal(rec.newWebTurns[0].origin, 'web');
  assert.equal(rec.newWebTurns[0].userText, nativeMarkup);

  // Modifying DSH-like markup inside a confirmed native web turn IS detected as an edit
  const editedNative = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'c0', userText: wrappedDsh, assistantText: 'A0' },
      { containerId: 'c1', userText: wrappedOmittedOrigin, assistantText: 'A1' },
      { containerId: 'c2', userText: '我的原生网页消息', assistantText: 'A2' },
    ],
    dshTurns: [
      { userText: '来自DSH的问题', assistantText: 'A0' },
      { userText: '旧DSH问题', assistantText: 'A1' },
      { userText: nativeMarkup, assistantText: 'A2' },
    ],
  });
  assert.equal(editedNative.historyEdited, true);
  assert.equal(editedNative.revisions.length, 1);
  assert.equal(editedNative.revisions[0].webTurnIdx, 2);

  // Legacy bracket wrapper is no longer parsed or stripped
  const legacyUnstripped = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'c0', userText: wrappedDsh, assistantText: 'A0' },
      { containerId: 'c1', userText: '@LocalMCP [DSH 会话绑定: x]\n\n旧DSH问题', assistantText: 'A1' },
      { containerId: 'c2', userText: nativeMarkup, assistantText: 'A2' },
    ],
    dshTurns: [
      { userText: '来自DSH的问题', assistantText: 'A0' },
      { userText: '旧DSH问题', assistantText: 'A1' },
      { userText: nativeMarkup, assistantText: 'A2' },
    ],
  });
  assert.equal(legacyUnstripped.historyEdited, true);
  assert.equal(legacyUnstripped.revisions.some((r) => r.webTurnIdx === 1), true);
});

test('reconcileSyncLedger: legacy DSH entries match a bare rendered mention chip without flagging edits', () => {
  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 1, dshTurnCount: 1 },
    entries: [makeEntry({ idx: 0, cid: 'c0', u: '旧DSH问题', a: 'A0', origin: 'dsh' })],
  };
  const rec = reconcileSyncLedger({
    ledger,
    webTurns: [{ containerId: 'c0', userText: 'LocalMCP  旧DSH问题', assistantText: 'A0' }],
    dshTurns: [{ userText: '旧DSH问题', assistantText: 'A0' }],
  });
  assert.equal(rec.historyEdited, false);
  assert.equal(rec.gap, false);
  assert.equal(rec.newWebTurns.length, 0);
  assert.equal(rec.status, 'in_sync');

  // A confirmed native web turn starting with that word is never stripped.
  const nativeEntry = makeEntry({ idx: 0, cid: 'c0', u: 'LocalMCP 本来就是普通网页文字', a: 'A0', origin: 'web' });
  const native = reconcileSyncLedger({
    ledger: { version: SYNC_LEDGER_VERSION, watermark: { webTurnCount: 1, dshTurnCount: 0 }, entries: [nativeEntry] },
    webTurns: [{ containerId: 'c0', userText: '本来就是普通网页文字', assistantText: 'A0' }],
    dshTurns: [],
  });
  assert.equal(native.historyEdited, true);
  assert.equal(native.revisions.length, 1);
});

test('acceptWebRevisions: duplicate legacy slot numbers converge on the canonical last entry', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const entries = [
    makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0', origin: 'web' }),
    makeEntry({ idx: 1, cid: 'c1-old', u: 'Q1', a: 'OLD', origin: 'dsh' }),
    makeEntry({ idx: 1, cid: 'c1-new', u: 'Q1', a: 'OLD', origin: 'web' }),
  ];
  store.set('legacy-dup', {
    chatUrl: 'https://gemini.google.com/app/legacy-dup',
    syncLedger: { version: 1, entries, watermark: { webTurnCount: 2, dshTurnCount: 2 }, revisions: [] },
  });
  const webTurns = [
    { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
    { containerId: 'c1-new', userText: 'Q1', assistantText: 'NEW' },
  ];
  const rec = reconcileSyncLedger({ ledger: store.get('legacy-dup').syncLedger, webTurns, dshTurns: [] });
  assert.equal(rec.historyEdited, true);
  assert.equal(rec.revisions.length, 1);
  assert.equal(rec.revisions[0].webTurnIdx, 1);
  assert.equal(rec.revisions[0].kind, 'assistant_regenerated');

  const accepted = acceptWebRevisions(store, 'legacy-dup', store.get('legacy-dup'), rec);
  assert.equal(accepted.acceptedCount, 1);
  const after = reconcileSyncLedger({ ledger: store.get('legacy-dup').syncLedger, webTurns, dshTurns: [] });
  assert.equal(after.historyEdited, false);
  assert.equal(after.revisions.length, 0);
  assert.equal(after.gap, false);
});

test('reconcileSyncLedger: regenerated assistant under the same user message ID is treated as new DSH context', () => {
  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 1, dshTurnCount: 1 },
    entries: [makeEntry({
      idx: 0, cid: 'c0', u: 'Q1', a: 'old answer', origin: 'dsh',
      userMessageId: 'u1', assistantMessageIds: ['a1'],
    })],
  };
  const rec = reconcileSyncLedger({
    ledger,
    webTurns: [{ containerId: 'c0', userText: 'Q1', assistantText: 'old answer' }],
    dshTurns: [{
      userText: 'Q1', assistantText: 'regenerated answer',
      userMessageId: 'u1', assistantMessageIds: ['a2'],
    }],
  });
  assert.equal(rec.historyEdited, false);
  assert.equal(rec.newDshTurns.length, 1);
  assert.equal(rec.newDshTurns[0].assistantText, 'regenerated answer');
});

test('reconcileSyncLedger: enforces contiguous confirmation and never skips incomplete half-turns', () => {
  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 1, dshTurnCount: 1 },
    entries: [makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0' })],
  };

  // Half-turn followed by complete turn must STOP at half-turn
  const midHalf = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1', assistantText: '' },
      { containerId: 'c2', userText: 'Q2', assistantText: 'A2' },
    ],
    dshTurns: [{ userText: 'Q0', assistantText: 'A0' }],
  });
  assert.equal(midHalf.incomplete, true);
  assert.deepEqual(midHalf.newWebTurns, []);
  assert.equal(midHalf.webTurnCount, 1);

  // Complete turn followed by trailing streaming turn commits only the complete turn
  const tailHalf = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
      { containerId: 'c2', userText: 'Q2', assistantText: 'partial', streaming: true },
    ],
    dshTurns: [{ userText: 'Q0', assistantText: 'A0' }],
  });
  assert.equal(tailHalf.incomplete, true);
  assert.equal(tailHalf.newWebTurns.length, 1);
  assert.equal(tailHalf.newWebTurns[0].containerId, 'c1');
  assert.equal(tailHalf.webTurnCount, 2);

  // History turn missing assistant text sets incomplete without overwriting revision
  const regenInFlight = reconcileSyncLedger({
    ledger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: '' },
      { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
    ],
    dshTurns: [{ userText: 'Q0', assistantText: 'A0' }],
  });
  assert.equal(regenInFlight.incomplete, true);
  assert.equal(regenInFlight.historyEdited, false);
  assert.deepEqual(regenInFlight.newWebTurns, []);
  assert.deepEqual(regenInFlight.revisions, []);

  // Assistant-only orphaned turn on fresh ledger
  const orphan = reconcileSyncLedger({
    ledger: null,
    webTurns: [
      { containerId: 'c0', userText: '', assistantText: 'orphan' },
      { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
    ],
    dshTurns: [],
  });
  assert.equal(orphan.incomplete, true);
  assert.deepEqual(orphan.newWebTurns, []);
  assert.equal(orphan.webTurnCount, 0);
});

test('acceptWebRevisions: confirms only current revisions, retains versions, preserves subsequent messages, and bounds secrets', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createGeminiBindingStore({ stateFile: path.join(dir, 'bindings.json') });
  store.set('sess-rev', {
    chatUrl: 'https://gemini.google.com/app/rev123',
    lastSyncedCount: 6,
    syncLedger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 3, dshTurnCount: 3 },
      entries: [
        makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] }),
        makeEntry({ idx: 1, cid: 'c1', u: 'Q1', a: 'A1', userMessageId: 'u-1', assistantMessageIds: ['a-1'] }),
        makeEntry({ idx: 2, cid: 'c2', u: 'Q2', a: 'A2', userMessageId: 'u-2', assistantMessageIds: ['a-2'] }),
      ],
      revisions: [],
      diverged: false,
      divergence: null,
    },
  });

  const secretKey = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  assert.ok(!redactSensitiveText(`key=${secretKey}`).includes(secretKey));
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  assert.ok(!redactSensitiveText(`auth ${jwt}`).includes(jwt));
  assert.ok(!redactSensitiveText('postgres://alice:supersecret@db.example:5432/app').includes('supersecret'));
  assert.ok(!redactSensitiveText('Cookie: session=abc123secret').includes('abc123secret'));

  const hugeEditedText = `edited Q1 with ${secretKey} ` + 'x'.repeat(MAX_REVISION_TEXT_CHARS + 500);
  const webTurns = [
    { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
    { containerId: 'c1-new', userText: hugeEditedText, assistantText: 'A1-new' },
    { containerId: 'c2-new', userText: 'Q2-fork', assistantText: 'A2-fork' },
    { containerId: 'c3-new', userText: 'Q3-brand-new', assistantText: 'A3-brand-new' },
  ];
  const dshTurns = [
    { userText: 'Q0', assistantText: 'A0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] },
    { userText: 'Q1', assistantText: 'A1', userMessageId: 'u-1', assistantMessageIds: ['a-1'] },
    { userText: 'Q2', assistantText: 'A2', userMessageId: 'u-2', assistantMessageIds: ['a-2'] },
  ];

  // Reconcile blocks auto-write and returns revisions (forked)
  const rec = reconcileSyncLedger({
    ledger: store.get('sess-rev').syncLedger,
    webTurns,
    dshTurns,
  });
  assert.equal(rec.historyEdited, true);
  assert.equal(rec.blocked, true);
  assert.deepEqual(rec.newWebTurns, []);
  assert.equal(rec.revisions.length, 2);
  assert.equal(rec.revisions[0].webTurnIdx, 1);
  assert.equal(rec.revisions[0].forked, true);
  assert.equal(rec.revisions[0].previous.userMessageId, 'u-1');
  assert.deepEqual(rec.revisions[0].previous.assistantMessageIds, ['a-1']);
  assert.equal(rec.revisions[0].current.truncated, true);
  assert.ok(!rec.revisions[0].current.userText.includes(secretKey));
  assert.ok(rec.revisions[0].current.userText.length <= MAX_REVISION_TEXT_CHARS + 64);

  // Accept revisions: watermark stays at 3 so c3-new is NOT lost!
  const acc = acceptWebRevisions(store, 'sess-rev', store.get('sess-rev'), rec);
  assert.equal(acc.acceptedCount, 2);
  assert.equal(acc.ledger.watermark.webTurnCount, 3);
  assert.equal(acc.ledger.watermark.dshTurnCount, 3);
  assert.equal(acc.ledger.revisions.length, 2);
  const updatedEntry1 = acc.ledger.entries.find((e) => e.webTurnIdx === 1);
  assert.equal(updatedEntry1.containerId, 'c1-new');
  assert.equal(updatedEntry1.priorUserMessageId, 'u-1');
  assert.equal(updatedEntry1.userMessageId, undefined);
  assert.equal(updatedEntry1.revisions.length, 1);

  // Idempotent second call does not duplicate revisions
  const accAgain = acceptWebRevisions(store, 'sess-rev', store.get('sess-rev'), rec);
  assert.equal(accAgain.acceptedCount, 0);
  assert.equal(accAgain.ledger.revisions.length, 2);

  // Next reconcile surfaces c3-new cleanly!
  const after = reconcileSyncLedger({
    ledger: store.get('sess-rev').syncLedger,
    webTurns,
    dshTurns,
  });
  assert.equal(after.historyEdited, false);
  assert.equal(after.gap, false);
  assert.equal(after.status, 'web_ahead');
  assert.equal(after.newWebTurns.length, 1);
  assert.equal(after.newWebTurns[0].containerId, 'c3-new');
  assert.equal(after.newWebTurns[0].webTurnIdx, 3);

  // Fork truncation (branch ends at turn 1, dropping turn 2)
  const truncRec = reconcileSyncLedger({
    ledger: store.get('sess-rev').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1-trunc', userText: 'Q1-trunc', assistantText: 'A1-trunc' },
    ],
    dshTurns,
  });
  assert.equal(truncRec.historyEdited, true);
  assert.equal(truncRec.revisions[0].forkTruncatedTo, 2);
  const truncAcc = acceptWebRevisions(store, 'sess-rev', store.get('sess-rev'), truncRec);
  assert.equal(truncAcc.ledger.watermark.webTurnCount, 2);
  assert.ok(truncAcc.ledger.revisions.some((r) => r.kind === 'fork_superseded' && r.webTurnIdx === 2));

  const postTrunc = reconcileSyncLedger({
    ledger: store.get('sess-rev').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1-trunc', userText: 'Q1-trunc', assistantText: 'A1-trunc' },
    ],
    dshTurns,
  });
  assert.equal(postTrunc.gap, false);
  assert.equal(postTrunc.historyEdited, false);
  assert.equal(postTrunc.status, 'in_sync');
  assert.deepEqual(postTrunc.newDshTurns, []);

  // Revision retention caps total revisions and per-entry revisions
  let cur = store.get('sess-rev');
  for (let i = 0; i < MAX_LEDGER_REVISIONS + 10; i += 1) {
    const revRec = {
      revisions: [{
        revisionId: `r-${i}`,
        webTurnIdx: 0,
        kind: 'assistant_regenerated',
        previous: cur.syncLedger.entries.find((e) => e.webTurnIdx === 0),
        current: { containerId: 'c0', origin: 'web', userHash: 'u0', assistantHash: `new-${i}`, userText: 'Q0', assistantText: `A-${i}` },
      }],
    };
    assert.equal(acceptWebRevisions(store, 'sess-rev', cur, revRec).acceptedCount, 1);
    cur = store.get('sess-rev');
  }
  assert.equal(cur.syncLedger.revisions.length, MAX_LEDGER_REVISIONS);
  assert.equal(cur.syncLedger.entries.find((e) => e.webTurnIdx === 0).revisions.length, MAX_ENTRY_REVISIONS);
});

test('acceptWebRevisions: editing a DSH-wrapped turn keeps wrapper-aware matching stable on next reconcile', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  store.set('sess-wrap', {
    chatUrl: 'https://gemini.google.com/app/wrap1',
    syncLedger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 1, dshTurnCount: 1 },
      entries: [makeEntry({ idx: 0, cid: 'c0', u: '原始问题', a: 'A0', origin: 'dsh' })],
      revisions: [],
    },
  });
  const editedWeb = [
    { containerId: 'c0', userText: '@LocalMCP <dsh-bind session="s">b</dsh-bind>\n\n编辑后问题', assistantText: 'A0' },
    { containerId: 'c1', userText: '后续新消息', assistantText: 'A1' },
  ];
  const rec1 = reconcileSyncLedger({
    ledger: store.get('sess-wrap').syncLedger,
    webTurns: editedWeb,
    dshTurns: [{ userText: '原始问题', assistantText: 'A0' }],
  });
  assert.equal(rec1.historyEdited, true);
  acceptWebRevisions(store, 'sess-wrap', store.get('sess-wrap'), rec1);

  const rec2 = reconcileSyncLedger({
    ledger: store.get('sess-wrap').syncLedger,
    webTurns: editedWeb,
    dshTurns: [{ userText: '原始问题', assistantText: 'A0' }],
  });
  assert.equal(rec2.historyEdited, false);
  assert.equal(rec2.newWebTurns.length, 1);
  assert.equal(rec2.newWebTurns[0].containerId, 'c1');
});

test('commitPulledWebTurns: commits only contiguous written turns and never marks undelivered DSH context as delivered', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  store.set('sess-pull', {
    chatUrl: 'https://gemini.google.com/app/pull1',
    lastSyncedCount: 2,
    pendingDelivery: { deliveryId: 'del-pending' },
    syncLedger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 1, dshTurnCount: 1 },
      entries: [makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0' })],
      revisions: [],
    },
  });

  const rec = reconcileSyncLedger({
    ledger: store.get('sess-pull').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
      { containerId: 'c2', userText: 'Q2', assistantText: 'A2' },
    ],
    dshTurns: [
      { userText: 'Q0', assistantText: 'A0', userMessageId: 'u0', assistantMessageIds: ['a0'] },
      { userText: 'DSH-only', assistantText: 'DSH-reply', userMessageId: 'u-dsh', assistantMessageIds: ['a-dsh'] },
    ],
  });
  assert.equal(rec.status, 'diverged');
  assert.equal(rec.newDshTurns.length, 1);
  assert.equal(rec.newDshTurns[0].userMessageId, 'u-dsh');
  assert.deepEqual(rec.newDshTurns[0].assistantMessageIds, ['a-dsh']);
  assert.equal(rec.newWebTurns.length, 2);

  // Non-contiguous committedTurns ([idx 0? no, idx 1, idx 3] -> skip idx 2) stops after idx 1
  const res1 = commitPulledWebTurns(store, 'sess-pull', store.get('sess-pull'), rec, {
    mode: 'merge',
    shouldPull: true,
    committedTurns: [
      { webTurnIdx: 1, userMessageId: 'pull-u1', assistantMessageIds: ['pull-a1'] },
      { webTurnIdx: 99, userMessageId: 'skip', assistantMessageIds: ['skip'] },
    ],
    nextDshTurnCount: 99,
  });
  assert.equal(res1.ledger.watermark.webTurnCount, 2);
  // Undelivered DSH turn MUST remain undelivered!
  assert.equal(res1.ledger.watermark.dshTurnCount, 1);
  assert.equal(res1.resolvedDiverged, true);
  assert.equal(res1.ledger.entries.at(-1).userMessageId, 'pull-u1');
  assert.deepEqual(res1.ledger.entries.at(-1).assistantMessageIds, ['pull-a1']);
  // Does not clear pendingDelivery
  assert.deepEqual(res1.binding.pendingDelivery, { deliveryId: 'del-pending' });

  // Idempotent retry of same turn does not duplicate entry or inflate lastSyncedCount
  const countBefore = store.get('sess-pull').lastSyncedCount;
  const resRetry = commitPulledWebTurns(store, 'sess-pull', store.get('sess-pull'), rec, {
    mode: 'merge',
    shouldPull: true,
    pulledCount: 1,
    nextDshTurnCount: 5,
  });
  assert.equal(resRetry.ledger.entries.length, 2);
  assert.equal(resRetry.binding.lastSyncedCount, countBefore);
  assert.equal(resRetry.ledger.watermark.dshTurnCount, 1);

  // Blocked rec (gap / historyEdited) must commit nothing
  const blockedRec = { ...rec, gap: true };
  const resBlocked = commitPulledWebTurns(store, 'sess-pull', store.get('sess-pull'), blockedRec, {
    mode: 'pull',
    shouldPull: true,
    pulledCount: 2,
  });
  assert.equal(resBlocked.ledger.watermark.webTurnCount, 2);
  assert.equal(resBlocked.ledger.entries.length, 2);
});

test('commitCompletedDshTurn: persists delivery metadata and contextReceipt, clears pendingDelivery, and is idempotent on deliveryId', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'bindings.json');
  const store = createGeminiBindingStore({ stateFile: file });
  store.set('sess-dsh', {
    chatUrl: 'https://gemini.google.com/app/dsh1',
    alias: 'dsh-alias',
    pendingDelivery: { deliveryId: 'del-42', startedAt: 123 },
    syncLedger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 1, dshTurnCount: 1 },
      entries: [makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0' })],
      revisions: [{ revisionId: 'rev-keep', webTurnIdx: 0, status: 'accepted' }],
    },
  });

  const receipt = { deliveredTurnCount: 2, cursor: 'u-42', at: '2026-12-29T00:00:00.000Z' };
  const committed = commitCompletedDshTurn(store, 'sess-dsh', {
    chatUrl: 'https://gemini.google.com/app/dsh1',
    tabId: 'tab-1',
    title: 'DSH Chat',
    latestUserText: 'Q1',
    finalText: 'A1',
    webTurnIdx: 1,
    containerId: 'c1',
    dshPairCount: 2,
    syncedCount: 4,
    deliveryId: 'del-42',
    userMessageId: 'u-42',
    assistantMessageIds: ['a-42-1', 'a-42-2'],
    contextReceipt: receipt,
  });

  // Mutating caller's receipt object must not affect stored binding
  receipt.cursor = 'mutated';

  assert.equal(committed.pendingDelivery, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(committed, 'pendingDelivery'), false);
  assert.equal(committed.contextReceipt.cursor, 'u-42');
  assert.equal(committed.syncLedger.watermark.webTurnCount, 2);
  assert.equal(committed.syncLedger.watermark.dshTurnCount, 2);
  assert.equal(committed.syncLedger.revisions.length, 1);
  const lastEntry = committed.syncLedger.entries.at(-1);
  assert.equal(lastEntry.deliveryId, 'del-42');
  assert.equal(lastEntry.userMessageId, 'u-42');
  assert.deepEqual(lastEntry.assistantMessageIds, ['a-42-1', 'a-42-2']);

  // Reload from disk confirms pendingDelivery cleared and contextReceipt persisted
  const reloaded = createGeminiBindingStore({ stateFile: file }).get('sess-dsh');
  assert.equal(Object.prototype.hasOwnProperty.call(reloaded, 'pendingDelivery'), false);
  assert.equal(reloaded.contextReceipt.cursor, 'u-42');

  // Repeating commit with the same deliveryId is idempotent
  const retried = commitCompletedDshTurn(store, 'sess-dsh', {
    chatUrl: 'https://gemini.google.com/app/dsh1',
    tabId: 'tab-1',
    title: 'DSH Chat',
    latestUserText: 'Q1',
    finalText: 'A1',
    webTurnIdx: 1,
    containerId: 'c1',
    dshPairCount: 3,
    syncedCount: 6,
    deliveryId: 'del-42',
    userMessageId: 'u-42',
    assistantMessageIds: ['a-42-1', 'a-42-2'],
  });
  assert.equal(retried.syncLedger.entries.length, 2);
  assert.equal(retried.syncLedger.watermark.webTurnCount, 2);
  assert.equal(retried.syncLedger.watermark.dshTurnCount, 2);

  // Precomputed userHash/assistantHash take precedence without persisting raw text
  const prehashed = commitCompletedDshTurn(store, 'sess-dsh', {
    chatUrl: 'https://gemini.google.com/app/dsh1',
    tabId: 'tab-1',
    title: 'DSH Chat',
    latestUserText: 'should-not-be-hashed-or-stored',
    finalText: 'secret-reply-not-stored',
    userHash: 'custom-u-hash',
    assistantHash: 'custom-a-hash',
    webTurnIdx: 2,
    containerId: 'c2',
    dshPairCount: 3,
    syncedCount: 6,
    deliveryId: 'del-43',
    userMessageId: 'u-43',
    assistantMessageIds: ['a-43'],
  });
  const preEntry = prehashed.syncLedger.entries.at(-1);
  assert.equal(preEntry.userHash, 'custom-u-hash');
  assert.equal(preEntry.assistantHash, 'custom-a-hash');
  assert.equal(preEntry.latestUserText, undefined);
  assert.equal(preEntry.finalText, undefined);
  assert.equal(preEntry.userText, undefined);
  assert.equal(preEntry.assistantText, undefined);
});

test('reconcileSyncLedger: newDshTurns skips websync_u_ and confirmed IDs, handles compaction and same-length ID replacement', () => {
  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 3, dshTurnCount: 3 },
    entries: [
      makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] }),
      makeEntry({ idx: 1, cid: 'c1', u: 'Q1', a: 'A1', userMessageId: 'u-1', assistantMessageIds: ['a-1'] }),
      makeEntry({ idx: 2, cid: 'c2', u: 'Q2', a: 'A2', userMessageId: 'u-2', assistantMessageIds: ['a-2'] }),
    ],
  };
  const web = [
    { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
    { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
    { containerId: 'c2', userText: 'Q2', assistantText: 'A2' },
  ];

  // 1. Skips websync_u_ imported turns while preserving undelivered DSH turns before them
  const withWebSync = reconcileSyncLedger({
    ledger: {
      ...ledger,
      watermark: { webTurnCount: 3, dshTurnCount: 2 },
      entries: ledger.entries.slice(0, 2),
    },
    webTurns: web.slice(0, 2),
    dshTurns: [
      { userText: 'Q0', assistantText: 'A0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] },
      { userText: 'Q1', assistantText: 'A1', userMessageId: 'u-1', assistantMessageIds: ['a-1'] },
      { userText: 'DSH-undelivered', assistantText: 'DSH-reply', userMessageId: 'u-new', assistantMessageIds: ['a-new'] },
      { userText: 'Pulled-from-web', assistantText: 'Web-reply', userMessageId: 'websync_u_abc', assistantMessageIds: ['websync_a_abc'] },
    ],
  });
  assert.deepEqual(withWebSync.newDshTurns.map((t) => t.userMessageId), ['u-new']);

  // 2. Post-compaction: dshTurns.length < watermark.dshTurnCount, anchored by surviving confirmed ID
  const compacted = reconcileSyncLedger({
    ledger,
    webTurns: web,
    dshTurns: [
      { userText: 'summary of 0..1', assistantText: 'ok', userMessageId: 'u-summary', assistantMessageIds: ['a-summary'] },
      { userText: 'Q2', assistantText: 'A2', userMessageId: 'u-2', assistantMessageIds: ['a-2'] },
      { userText: 'Q3-post-compact', assistantText: 'A3', userMessageId: 'u-3', assistantMessageIds: ['a-3'] },
    ],
  });
  assert.equal(compacted.status, 'dsh_ahead');
  assert.deepEqual(compacted.newDshTurns.map((t) => t.userMessageId), ['u-3']);

  // 3. Same length as watermark but new ID at tail
  const sameLenNewId = reconcileSyncLedger({
    ledger,
    webTurns: web,
    dshTurns: [
      { userText: 'Q0', assistantText: 'A0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] },
      { userText: 'Q1', assistantText: 'A1', userMessageId: 'u-1', assistantMessageIds: ['a-1'] },
      { userText: 'Q2-replaced', assistantText: 'A2-replaced', userMessageId: 'u-2-new', assistantMessageIds: ['a-2-new'] },
    ],
  });
  assert.equal(sameLenNewId.status, 'dsh_ahead');
  assert.deepEqual(sameLenNewId.newDshTurns.map((t) => t.userMessageId), ['u-2-new']);

  // 4. Compaction fallback when message IDs are absent (hash anchor)
  const noIdLedger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 3, dshTurnCount: 3 },
    entries: [
      makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0' }),
      makeEntry({ idx: 1, cid: 'c1', u: 'Q1', a: 'A1' }),
      makeEntry({ idx: 2, cid: 'c2', u: 'Q2', a: 'A2' }),
    ],
  };
  const compactedNoId = reconcileSyncLedger({
    ledger: noIdLedger,
    webTurns: web,
    dshTurns: [
      { userText: 'Q2', assistantText: 'A2' },
      { userText: 'Q3-after-compact', assistantText: 'A3' },
    ],
  });
  assert.equal(compactedNoId.status, 'dsh_ahead');
  assert.deepEqual(compactedNoId.newDshTurns.map((t) => t.userText), ['Q3-after-compact']);
});

test('reconcileSyncLedger: historical websync_a_ recovered DSH turns anchor by ledger origin and userMessageId', () => {
  const web = [
    { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
  ];
  const ledger = {
    version: SYNC_LEDGER_VERSION,
    watermark: { webTurnCount: 1, dshTurnCount: 2 },
    entries: [
      makeEntry({
        idx: 0,
        cid: 'c0',
        u: 'Q0',
        a: 'A0',
        origin: 'dsh',
        userMessageId: 'u-next',
        assistantMessageIds: ['websync_a_recovered1'],
        deliveryId: 'del-rec-1',
      }),
    ],
  };
  const dshTurns = [
    { userText: 'Local', assistantText: 'Local reply', userMessageId: 'u-local-0', assistantMessageIds: ['a-local-0'] },
    { userText: 'Q0', assistantText: 'A0', userMessageId: 'u-next', assistantMessageIds: ['websync_a_recovered1'] },
  ];

  // Recovered DSH turn must anchor and not expose the carried-in local turn as dsh_ahead.
  const inSync = reconcileSyncLedger({ ledger, webTurns: web, dshTurns });
  assert.equal(inSync.status, 'in_sync');
  assert.deepEqual(inSync.newDshTurns, []);

  // A subsequent web turn is web_ahead, not diverged.
  const webAhead = reconcileSyncLedger({
    ledger,
    webTurns: [...web, { containerId: 'c1', userText: 'Q1', assistantText: 'A1' }],
    dshTurns,
  });
  assert.equal(webAhead.status, 'web_ahead');
  assert.deepEqual(webAhead.newDshTurns, []);
  assert.equal(webAhead.newWebTurns.length, 1);

  // Regenerating the assistant reply for the same real userMessageId still counts as new DSH work.
  const regen = reconcileSyncLedger({
    ledger,
    webTurns: web,
    dshTurns: [
      dshTurns[0],
      { userText: 'Q0', assistantText: 'A0-regen', userMessageId: 'u-next', assistantMessageIds: ['a-regen'] },
    ],
  });
  assert.equal(regen.status, 'dsh_ahead');
  assert.ok(regen.newDshTurns.some((t) => t.userMessageId === 'u-next'));

  // Legacy origin-less websync_u_ entry and assistant-only websync_a_ record stay classified as web imports.
  const legacyWebEntry = makeEntry({
    idx: 1,
    cid: 'c1',
    u: 'W1',
    a: 'WA1',
    origin: 'web',
    userMessageId: 'websync_u_legacy',
    assistantMessageIds: ['websync_a_legacy'],
  });
  delete legacyWebEntry.origin;
  const legacyMixed = reconcileSyncLedger({
    ledger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 2, dshTurnCount: 1 },
      entries: [
        makeEntry({ idx: 0, cid: 'c0', u: 'D0', a: 'DA0', origin: 'dsh', userMessageId: 'u-0', assistantMessageIds: ['a-0'] }),
        legacyWebEntry,
      ],
    },
    webTurns: [
      { containerId: 'c0', userText: 'D0', assistantText: 'DA0' },
      { containerId: 'c1', userText: 'W1', assistantText: 'WA1' },
    ],
    dshTurns: [
      { userText: 'D0', assistantText: 'DA0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] },
      { userText: 'Undelivered', assistantText: 'Reply', userMessageId: 'u-undel', assistantMessageIds: ['a-undel'] },
      { userText: 'W1', assistantText: 'WA1', userMessageId: 'websync_u_legacy', assistantMessageIds: ['websync_a_legacy'] },
      { userText: 'W2', assistantText: 'WA2', assistantMessageIds: ['websync_a_only'] },
    ],
  });
  assert.deepEqual(legacyMixed.newDshTurns.map((t) => t.userMessageId), ['u-undel']);

  // Explicit origin='web' with a non-websync_u_ user ID is still treated as a web import.
  const explicitWeb = reconcileSyncLedger({
    ledger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 1, dshTurnCount: 0 },
      entries: [makeEntry({
        idx: 0, cid: 'c0', u: 'W0', a: 'WA0', origin: 'web',
        userMessageId: 'custom-web-u', assistantMessageIds: ['websync_a_custom'],
      })],
    },
    webTurns: web,
    dshTurns: [
      { userText: 'Undelivered', assistantText: 'Reply', userMessageId: 'u-undel', assistantMessageIds: ['a-undel'] },
      { userText: 'W0', assistantText: 'WA0', userMessageId: 'custom-web-u', assistantMessageIds: ['websync_a_custom'] },
    ],
  });
  assert.deepEqual(explicitWeb.newDshTurns.map((t) => t.userMessageId), ['u-undel']);
});

test('reconcileSyncLedger: same-container edit with tail truncation matches changed-ID semantics and rejects ordinary gaps', () => {
  const makeStore = () => {
    const store = createGeminiBindingStore({ stateFile: null });
    store.set('sess-same-trunc', {
      chatUrl: 'https://gemini.google.com/app/same-trunc',
      contextReceipt: { version: 2, targetMessageIds: ['u-1'] },
      syncLedger: {
        version: SYNC_LEDGER_VERSION,
        watermark: { webTurnCount: 3, dshTurnCount: 3 },
        entries: [
          makeEntry({ idx: 0, cid: 'c0', u: 'Q0', a: 'A0', origin: 'dsh', userMessageId: 'u-0', assistantMessageIds: ['a-0'] }),
          makeEntry({ idx: 1, cid: 'c1', u: 'Q1', a: 'A1', origin: 'dsh', userMessageId: 'u-1', assistantMessageIds: ['a-1'] }),
          makeEntry({ idx: 2, cid: 'c2', u: 'Q2', a: 'A2', origin: 'dsh', userMessageId: 'u-2', assistantMessageIds: ['a-2'] }),
        ],
        revisions: [],
      },
    });
    return store;
  };
  const dshTurns = [
    { userText: 'Q0', assistantText: 'A0', userMessageId: 'u-0', assistantMessageIds: ['a-0'] },
    { userText: 'Q1', assistantText: 'A1', userMessageId: 'u-1', assistantMessageIds: ['a-1'] },
    { userText: 'Q2', assistantText: 'A2', userMessageId: 'u-2', assistantMessageIds: ['a-2'] },
  ];

  // Same-container edit (user+assistant, user-only, assistant-only) + missing c2 => fork truncation requiring confirmation.
  for (const editedC1 of [
    { containerId: 'c1', userText: 'Q1-edit', assistantText: 'A1-edit' },
    { containerId: 'c1', userText: 'Q1-edit', assistantText: 'A1' },
    { containerId: 'c1', userText: 'Q1', assistantText: 'A1-regen' },
  ]) {
    const store = makeStore();
    const rec = reconcileSyncLedger({
      ledger: store.get('sess-same-trunc').syncLedger,
      webTurns: [{ containerId: 'c0', userText: 'Q0', assistantText: 'A0' }, editedC1],
      dshTurns,
    });
    assert.equal(rec.gap, false);
    assert.equal(rec.historyEdited, true);
    assert.equal(rec.blocked, true);
    assert.equal(rec.blockedReason, 'history_edited');
    assert.equal(rec.revisions.length, 1);
    assert.equal(rec.revisions[0].webTurnIdx, 1);
    assert.equal(rec.revisions[0].forked, true);
    assert.equal(rec.revisions[0].forkTruncatedTo, 2);
    assert.deepEqual(rec.newWebTurns, []);

    const acc = acceptWebRevisions(store, 'sess-same-trunc', store.get('sess-same-trunc'), rec);
    assert.equal(acc.ledger.watermark.webTurnCount, 2);
    assert.equal(acc.binding.resendAfterFork, true);
    assert.equal(acc.binding.contextReceipt, undefined);
    assert.ok(acc.ledger.revisions.some((r) => r.kind === 'fork_superseded' && r.webTurnIdx === 2));
  }

  // Ordinary tail missing (c1 untouched) must remain a tail_missing gap.
  const storeGap = makeStore();
  const ordinaryGap = reconcileSyncLedger({
    ledger: storeGap.get('sess-same-trunc').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
    ],
    dshTurns,
  });
  assert.equal(ordinaryGap.gap, true);
  assert.equal(ordinaryGap.blockedReason, 'tail_missing');
  assert.equal(ordinaryGap.historyEdited, false);

  // Earlier edit on c0 with untouched c1 and missing c2 must also remain a gap.
  const earlierEditGap = reconcileSyncLedger({
    ledger: storeGap.get('sess-same-trunc').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0-edit', assistantText: 'A0-edit' },
      { containerId: 'c1', userText: 'Q1', assistantText: 'A1' },
    ],
    dshTurns,
  });
  assert.equal(earlierEditGap.gap, true);
  assert.equal(earlierEditGap.blockedReason, 'tail_missing');

  // Same-container edit with incomplete assistant or incomplete prefix must stay incomplete without forkTruncatedTo.
  const incompleteEdit = reconcileSyncLedger({
    ledger: storeGap.get('sess-same-trunc').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1-edit', assistantText: '' },
    ],
    dshTurns,
  });
  assert.equal(incompleteEdit.incomplete, true);
  assert.equal(incompleteEdit.revisions.length, 0);

  const incompletePrefix = reconcileSyncLedger({
    ledger: storeGap.get('sess-same-trunc').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: '', streaming: true },
      { containerId: 'c1', userText: 'Q1-edit', assistantText: 'A1-edit' },
    ],
    dshTurns,
  });
  assert.equal(incompletePrefix.incomplete, true);
  assert.equal(incompletePrefix.revisions[0]?.forkTruncatedTo, undefined);

  // 4-turn ledger: same-container edit on c1 + replaced c2-new + missing c3 => forkTruncatedTo=3;
  // but exact container-less c2 + missing c3 stays tail_missing.
  const fourStore = createGeminiBindingStore({ stateFile: null });
  fourStore.set('s4', {
    chatUrl: 'https://gemini.google.com/app/s4',
    syncLedger: {
      version: SYNC_LEDGER_VERSION,
      watermark: { webTurnCount: 4, dshTurnCount: 4 },
      entries: [0, 1, 2, 3].map((i) => makeEntry({ idx: i, cid: `c${i}`, u: `Q${i}`, a: `A${i}` })),
      revisions: [],
    },
  });
  const replacedTail = reconcileSyncLedger({
    ledger: fourStore.get('s4').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1-edit', assistantText: 'A1-edit' },
      { containerId: 'c2-new', userText: 'Q2-new', assistantText: 'A2-new' },
    ],
    dshTurns,
  });
  assert.equal(replacedTail.gap, false);
  assert.equal(replacedTail.historyEdited, true);
  assert.equal(replacedTail.revisions[0].webTurnIdx, 1);
  assert.equal(replacedTail.revisions[0].forked, true);
  assert.equal(replacedTail.revisions[0].forkTruncatedTo, 3);

  const exactNoCidGap = reconcileSyncLedger({
    ledger: fourStore.get('s4').syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'A0' },
      { containerId: 'c1', userText: 'Q1-edit', assistantText: 'A1-edit' },
      { containerId: '', userText: 'Q2', assistantText: 'A2' },
    ],
    dshTurns,
  });
  assert.equal(exactNoCidGap.gap, true);
  assert.equal(exactNoCidGap.blockedReason, 'tail_missing');
});

test('ledger & reconcileSyncLedger: verified completion=tool_only empty reply is preserved and does not block subsequent turns', () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const q0Hash = hashText(normalizeForHash('Q0'));
  store.set('sess-tool-only', {
    chatUrl: 'https://gemini.google.com/app/tool-only',
    syncLedger: { version: SYNC_LEDGER_VERSION, watermark: { webTurnCount: 0, dshTurnCount: 0 }, entries: [], revisions: [] },
  });

  commitCompletedDshTurn(store, 'sess-tool-only', {
    chatUrl: 'https://gemini.google.com/app/tool-only',
    tabId: 'tab-1',
    containerId: 'c1',
    webTurnIdx: 1,
    latestUserText: 'follow-up',
    finalText: 'Final answer',
    deliveryId: 'del-tool-1',
    userMessageId: 'u-0',
    assistantMessageIds: ['a-0'],
    dshPairCount: 1,
    syncedCount: 2,
    extraEntries: [
      {
        origin: 'dsh',
        completion: 'tool_only',
        containerId: 'c0',
        deliveryId: 'del-tool-1',
        userHash: q0Hash,
        assistantText: '',
        webTurnIdx: 0,
      },
    ],
  });

  const committed = store.get('sess-tool-only');
  assert.equal(committed.syncLedger.entries[0].completion, 'tool_only');
  assert.equal(committed.syncLedger.entries[0].deliveryId, 'del-tool-1');
  assert.equal(committed.syncLedger.entries[0].containerId, 'c0');

  // Non-empty / missing-evidence extraEntries must not persist completion='tool_only'.
  const badStore = createGeminiBindingStore({ stateFile: null });
  commitCompletedDshTurn(badStore, 'sess-bad-tool', {
    chatUrl: 'https://gemini.google.com/app/bad-tool',
    containerId: 'c9',
    webTurnIdx: 3,
    latestUserText: 'end',
    finalText: 'ok',
    deliveryId: 'del-bad',
    extraEntries: [
      { origin: 'dsh', completion: 'tool_only', containerId: 'c0', deliveryId: 'd', userHash: q0Hash, assistantText: 'not empty', webTurnIdx: 0 },
      { origin: 'dsh', completion: 'tool_only', containerId: '', deliveryId: 'd', userHash: q0Hash, assistantText: '', webTurnIdx: 1 },
      { origin: 'dsh', completion: 'tool_only', containerId: 'c2', deliveryId: '', userHash: q0Hash, assistantText: '', webTurnIdx: 2 },
    ],
  });
  for (const entry of badStore.get('sess-bad-tool').syncLedger.entries) {
    assert.notEqual(entry.completion, 'tool_only');
  }

  // Top-level commitCompletedDshTurn completion='tool_only' writes the marker only for verified empty DSH turns.
  const mainStore = createGeminiBindingStore({ stateFile: null });
  commitCompletedDshTurn(mainStore, 'sess-main-tool', {
    chatUrl: 'https://gemini.google.com/app/main-tool',
    containerId: 'c0',
    webTurnIdx: 0,
    latestUserText: 'tool Q',
    finalText: '',
    deliveryId: 'del-main-tool',
    userMessageId: 'u-main',
    completion: 'tool_only',
  });
  assert.equal(mainStore.get('sess-main-tool').syncLedger.entries[0].completion, 'tool_only');

  commitCompletedDshTurn(mainStore, 'sess-main-tool-omitted', {
    chatUrl: 'https://gemini.google.com/app/main-tool-omitted',
    containerId: 'c0',
    webTurnIdx: 0,
    latestUserText: 'normal Q',
    finalText: 'normal A',
    deliveryId: 'del-main-normal',
  });
  assert.equal(mainStore.get('sess-main-tool-omitted').syncLedger.entries[0].completion, undefined);

  commitCompletedDshTurn(mainStore, 'sess-main-tool-nonempty', {
    chatUrl: 'https://gemini.google.com/app/main-tool-nonempty',
    containerId: 'c0',
    webTurnIdx: 0,
    latestUserText: 'tool Q',
    finalText: 'unexpected body',
    deliveryId: 'del-main-bad',
    completion: 'tool_only',
  });
  assert.equal(mainStore.get('sess-main-tool-nonempty').syncLedger.entries[0].completion, undefined);

  commitCompletedDshTurn(mainStore, 'sess-main-tool-other', {
    chatUrl: 'https://gemini.google.com/app/main-tool-other',
    containerId: 'c0',
    webTurnIdx: 0,
    latestUserText: 'tool Q',
    finalText: '',
    deliveryId: 'del-main-other',
    completion: 'interrupted',
  });
  assert.equal(mainStore.get('sess-main-tool-other').syncLedger.entries[0].completion, undefined);

  // Verified historical tool_only turn matches wrapped DSH prompt with empty assistantText and does not block c2.
  const dshTurns = [{ userText: 'follow-up', assistantText: 'Final answer', userMessageId: 'u-0', assistantMessageIds: ['a-0'] }];
  const ok = reconcileSyncLedger({
    ledger: committed.syncLedger,
    webTurns: [
      { containerId: 'c0', userText: '@LocalMCP <dsh-bind session="s">b</dsh-bind>\n\nQ0', assistantText: '' },
      { containerId: 'c1', userText: 'follow-up', assistantText: 'Final answer' },
      { containerId: 'c2', userText: 'next', assistantText: 'next answer' },
    ],
    dshTurns,
  });
  assert.equal(ok.incomplete, false);
  assert.equal(ok.gap, false);
  assert.equal(ok.historyEdited, false);
  assert.equal(ok.status, 'web_ahead');
  assert.equal(ok.newWebTurns.length, 1);
  assert.equal(ok.newWebTurns[0].containerId, 'c2');

  // All other empty answers continue blocking.
  for (const badTurn of [
    { containerId: 'c0', userText: 'Q0', assistantText: '', streaming: true },
    { containerId: 'c0', userText: 'Q0', assistantText: '', pending: true },
    { containerId: 'c0', userText: 'different-user', assistantText: '' },
    { containerId: 'wrong-c0', userText: 'Q0', assistantText: '' },
    { containerId: '', userText: 'Q0', assistantText: '' },
  ]) {
    const res = reconcileSyncLedger({
      ledger: committed.syncLedger,
      webTurns: [badTurn, { containerId: 'c1', userText: 'follow-up', assistantText: 'Final answer' }],
      dshTurns,
    });
    assert.equal(res.incomplete || res.historyEdited || res.gap, true);
    assert.deepEqual(res.newWebTurns, []);
  }

  // Empty tail turn not in ledger remains blocked.
  const tailEmpty = reconcileSyncLedger({
    ledger: committed.syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: '' },
      { containerId: 'c1', userText: 'follow-up', assistantText: 'Final answer' },
      { containerId: 'c2', userText: 'new-q', assistantText: '' },
    ],
    dshTurns,
  });
  assert.equal(tailEmpty.incomplete, true);
  assert.deepEqual(tailEmpty.newWebTurns, []);

  // If Gemini later populates text into a tool_only container, flag history_edited and drop the marker on accept.
  const lateText = reconcileSyncLedger({
    ledger: committed.syncLedger,
    webTurns: [
      { containerId: 'c0', userText: 'Q0', assistantText: 'late reply body' },
      { containerId: 'c1', userText: 'follow-up', assistantText: 'Final answer' },
    ],
    dshTurns,
  });
  assert.equal(lateText.historyEdited, true);
  const accepted = acceptWebRevisions(store, 'sess-tool-only', committed, lateText);
  assert.equal(accepted.ledger.entries.find((e) => e.webTurnIdx === 0).completion, undefined);

  // Unverified ledger entry (missing tool_only / deliveryId / web origin) stays blocked as incomplete.
  for (const mutate of [
    (e) => { delete e.completion; },
    (e) => { delete e.deliveryId; },
    (e) => { e.origin = 'web'; },
  ]) {
    const tampered = structuredClone(committed.syncLedger);
    mutate(tampered.entries[0]);
    const res = reconcileSyncLedger({
      ledger: tampered,
      webTurns: [
        { containerId: 'c0', userText: 'Q0', assistantText: '' },
        { containerId: 'c1', userText: 'follow-up', assistantText: 'Final answer' },
      ],
      dshTurns,
    });
    assert.equal(res.incomplete, true);
  }
});
