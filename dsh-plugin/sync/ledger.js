// Persistent 1:1 session binding store and shared bidirectional SyncLedger IR (V2).
// All sync ledger commits flow through commitPulledWebTurns / acceptWebRevisions /
// commitCompletedDshTurn so watermarks, entries, revisions, context receipts,
// pending delivery state, and legacy synced counts stay strictly consistent.

import { hashText, normalizeForHash, stripDshPromptWrappers } from './envelope.js';
import { extractGeminiChatId } from '../chat-identity.js';
import {
  BINDING_STORE_VERSION,
  cloneValue,
  createGeminiBindingStore,
  findBindingOwnerByChatId,
  resolveBindingsFile,
} from './binding-store.js';
import {
  MAX_ENTRY_REVISIONS,
  MAX_LEDGER_ENTRIES,
  MAX_LEDGER_REVISIONS,
  MAX_REVISION_TEXT_CHARS,
  SYNC_LEDGER_VERSION,
  normalizeLedger,
  normalizeMessageIds,
  reconcileSyncLedger,
  redactSensitiveText,
  sanitizeRevisionSnapshot,
  sanitizeRevisionText,
} from './reconcile.js';

export {
  BINDING_STORE_VERSION,
  MAX_ENTRY_REVISIONS,
  MAX_LEDGER_ENTRIES,
  MAX_LEDGER_REVISIONS,
  MAX_REVISION_TEXT_CHARS,
  SYNC_LEDGER_VERSION,
  createGeminiBindingStore,
  findBindingOwnerByChatId,
  normalizeLedger,
  reconcileSyncLedger,
  redactSensitiveText,
  resolveBindingsFile,
  sanitizeRevisionSnapshot,
  sanitizeRevisionText,
};

const EMPTY_TEXT_HASH = hashText(normalizeForHash(''));

function isVerifiedToolOnlyPayload({ completion, origin, containerId, deliveryId, userHash, assistantHash }) {
  return completion === 'tool_only'
    && origin === 'dsh'
    && Boolean(containerId && deliveryId && userHash)
    && assistantHash === EMPTY_TEXT_HASH;
}

function entriesMatchIdempotently(existing, candidate) {
  if (!existing || !candidate) return false;
  if (!Number.isInteger(existing.webTurnIdx) || !Number.isInteger(candidate.webTurnIdx)) return false;
  if (existing.webTurnIdx !== candidate.webTurnIdx) return false;
  if ((existing.userHash || '') !== (candidate.userHash || '')) return false;
  if ((existing.assistantHash || '') !== (candidate.assistantHash || '')) return false;
  const exCid = String(existing.containerId || '').trim();
  const cCid = String(candidate.containerId || '').trim();
  if (exCid && cCid && exCid !== cCid) return false;
  return true;
}

function resolveCommittedPrefix(recNewWeb, { pulledCount = 0, committedTurns = null } = {}) {
  if (!Array.isArray(recNewWeb) || recNewWeb.length === 0) return [];
  if (Array.isArray(committedTurns)) {
    if (committedTurns.length === 0) return [];
    const byWebIdx = new Map();
    const byContainer = new Map();
    for (const ct of committedTurns) {
      if (!ct || typeof ct !== 'object') continue;
      if (Number.isInteger(ct.webTurnIdx) && !byWebIdx.has(ct.webTurnIdx)) {
        byWebIdx.set(ct.webTurnIdx, ct);
      }
      const cid = String(ct.containerId || '').trim();
      if (cid && !byContainer.has(cid)) {
        byContainer.set(cid, ct);
      }
    }
    const prefix = [];
    for (const turn of recNewWeb) {
      let match = null;
      if (Number.isInteger(turn.webTurnIdx) && byWebIdx.has(turn.webTurnIdx)) {
        match = byWebIdx.get(turn.webTurnIdx);
      } else if (turn.containerId && byContainer.has(String(turn.containerId).trim())) {
        match = byContainer.get(String(turn.containerId).trim());
      }
      // Strictly contiguous: stop at the first turn not confirmed written.
      if (!match) break;
      prefix.push({ turn, meta: match });
    }
    return prefix;
  }

  const limit = Number.isInteger(pulledCount) && pulledCount > 0
    ? Math.min(pulledCount, recNewWeb.length)
    : 0;
  return recNewWeb.slice(0, limit).map((turn) => ({ turn, meta: turn }));
}

/**
 * Single commit point for web-to-DSH pull operations (manual sync, merge, or pull-before-push).
 * Only commits the contiguously confirmed written turns and NEVER marks undelivered DSH turns
 * as delivered to Gemini Web.
 */
export function commitPulledWebTurns(bindingStore, sessionId, binding, rec, {
  mode = 'pull',
  shouldPull = true,
  pulledCount = 0,
  committedTurns = null,
  nextDshTurnCount = undefined,
  late = null,
} = {}) {
  const curBinding = (bindingStore && typeof bindingStore.get === 'function' ? bindingStore.get(sessionId) : null) || binding || {};
  const prevLedger = normalizeLedger(curBinding.syncLedger || null);
  const recWatermark = rec && rec.watermark && typeof rec.watermark === 'object' ? rec.watermark : prevLedger.watermark;
  const prevWatermarkWeb = Number.isInteger(prevLedger.watermark.webTurnCount)
    ? prevLedger.watermark.webTurnCount
    : (Number.isInteger(recWatermark.webTurnCount) ? recWatermark.webTurnCount : 0);
  const prevWatermarkDsh = Number.isInteger(prevLedger.watermark.dshTurnCount)
    ? prevLedger.watermark.dshTurnCount
    : (Number.isInteger(recWatermark.dshTurnCount) ? recWatermark.dshTurnCount : 0);

  const recNewWeb = Array.isArray(rec && rec.newWebTurns) ? rec.newWebTurns : [];
  const isBlocked = Boolean(rec && (rec.gap || rec.historyEdited));
  const confirmedPairs = (shouldPull && !isBlocked)
    ? resolveCommittedPrefix(recNewWeb, { pulledCount, committedTurns })
    : [];

  const nextEntries = prevLedger.entries.map((e) => ({ ...e }));
  const now = Date.now();
  let newlyAddedCount = 0;
  let maxConfirmedWebIdx = -1;

  for (const { turn, meta } of confirmedPairs) {
    const webTurnIdx = Number.isInteger(turn.webTurnIdx) ? turn.webTurnIdx : turn.index;
    const containerId = String(turn.containerId || '').trim();
    const userMessageId = String((meta && meta.userMessageId) || turn.userMessageId || '').trim();
    const assistantMessageIds = normalizeMessageIds(
      (meta && meta.assistantMessageIds) || turn.assistantMessageIds,
    );
    const candidate = {
      origin: turn.origin === 'dsh' ? 'dsh' : 'web',
      ...(late?.claims.has(webTurnIdx) ? { completion: 'interrupted', deliveryId: turn.deliveryId } : {}),
      userHash: String(turn.userHash || ''),
      assistantHash: String(turn.assistantHash || ''),
      webTurnIdx,
      ...(containerId ? { containerId } : {}),
      ...(userMessageId ? { userMessageId } : {}),
      ...(assistantMessageIds.length > 0 ? { assistantMessageIds } : {}),
      syncedAt: now,
    };
    if (Number.isInteger(webTurnIdx) && webTurnIdx > maxConfirmedWebIdx) {
      maxConfirmedWebIdx = webTurnIdx;
    }

    const existingPos = nextEntries.findIndex((e) => entriesMatchIdempotently(e, candidate));
    if (existingPos >= 0) {
      // Idempotent retry: preserve entry without duplicating, fill missing metadata if newly known.
      const existing = nextEntries[existingPos];
      nextEntries[existingPos] = {
        ...existing,
        ...(!existing.containerId && containerId ? { containerId } : {}),
        ...(!existing.userMessageId && userMessageId ? { userMessageId } : {}),
        ...((!Array.isArray(existing.assistantMessageIds) || existing.assistantMessageIds.length === 0) && assistantMessageIds.length > 0
          ? { assistantMessageIds }
          : {}),
      };
    } else {
      nextEntries.push(candidate);
      if (!late?.claims.has(webTurnIdx)) newlyAddedCount += 1;
    }
  }

  const nextWebTurnCount = confirmedPairs.length > 0 && maxConfirmedWebIdx >= 0
    ? Math.max(prevWatermarkWeb, maxConfirmedWebIdx + 1)
    : prevWatermarkWeb;

  // Never mark undelivered DSH context as delivered.
  // Only advance dshTurnCount for the web-originated turns that were actually appended
  // when there were NO pre-existing undelivered DSH turns.
  const hasUndeliveredDsh = Array.isArray(rec && rec.newDshTurns)
    ? rec.newDshTurns.length > 0
    : (Number.isInteger(rec && rec.dshTurnCount) && rec.dshTurnCount > prevWatermarkDsh);
  let nextWatermarkDsh = prevWatermarkDsh;
  if (newlyAddedCount > 0 && !hasUndeliveredDsh) {
    const upperBound = prevWatermarkDsh + newlyAddedCount;
    if (Number.isInteger(nextDshTurnCount) && nextDshTurnCount >= prevWatermarkDsh) {
      nextWatermarkDsh = Math.min(nextDshTurnCount, upperBound);
    } else {
      nextWatermarkDsh = upperBound;
    }
  }

  const remainingUncommittedWeb = Math.max(0, recNewWeb.length - confirmedPairs.length);
  const stillIncomplete = Boolean(rec && rec.incomplete);
  const recDiverged = Boolean(rec && rec.diverged);
  let resolvedDiverged = recDiverged;
  if (isBlocked) {
    resolvedDiverged = false;
  } else if (remainingUncommittedWeb > 0 && hasUndeliveredDsh) {
    resolvedDiverged = true;
  } else if (
    confirmedPairs.length === recNewWeb.length
    && !stillIncomplete
    && (mode === 'merge' || mode === 'pull_only' || mode === 'pull_before_push' || (mode === 'pull' && !recDiverged))
  ) {
    resolvedDiverged = false;
  }

  const nextLedger = {
    version: SYNC_LEDGER_VERSION,
    entries: nextEntries.slice(-MAX_LEDGER_ENTRIES),
    watermark: {
      webTurnCount: nextWebTurnCount,
      dshTurnCount: nextWatermarkDsh,
    },
    revisions: prevLedger.revisions.slice(-MAX_LEDGER_REVISIONS),
    diverged: resolvedDiverged,
    divergence: resolvedDiverged && rec ? (rec.divergence || null) : null,
    lastSyncedAt: new Date().toISOString(),
  };

  const nextSyncedCount = curBinding.lastSyncedCount
    ? curBinding.lastSyncedCount + (newlyAddedCount * 2)
    : (nextWatermarkDsh > 0 ? nextWatermarkDsh * 2 : newlyAddedCount * 2);

  const updated = bindingStore.set(sessionId, {
    syncLedger: nextLedger,
    ...(late && confirmedPairs.length === recNewWeb.length ? {
      lateDeliveries: late.remaining.length ? late.remaining : undefined,
      ...(late.restoredReceipt ? { contextReceipt: late.restoredReceipt } : {}),
    } : {}),
    ...(newlyAddedCount ? { admissionCheckPending: undefined } : {}),
    lastActiveAt: now,
    ...(newlyAddedCount > 0 ? { lastSyncedCount: nextSyncedCount } : {}),
  });
  return { binding: updated, ledger: nextLedger, resolvedDiverged };
}

/**
 * Accept only the revisions reported in rec.revisions while preserving prior version
 * traceability (bounded & redacted) and NEVER advancing past subsequent new web messages.
 */
export function acceptWebRevisions(bindingStore, sessionId, binding, rec) {
  const curBinding = (bindingStore && typeof bindingStore.get === 'function' ? bindingStore.get(sessionId) : null) || binding || {};
  const prevLedger = normalizeLedger(curBinding.syncLedger || null);
  const incoming = Array.isArray(rec && rec.revisions) ? rec.revisions : [];

  if (incoming.length === 0) {
    return {
      binding: curBinding,
      ledger: prevLedger,
      acceptedCount: 0,
      revisions: prevLedger.revisions,
    };
  }

  const now = Date.now();
  const acceptedAt = new Date(now).toISOString();
  const nextEntries = prevLedger.entries.map((e) => ({ ...e }));
  const nextRevisions = prevLedger.revisions.map((r) => ({ ...r }));
  const knownRevIds = new Set(
    nextRevisions
      .filter((r) => r && r.status === 'accepted' && r.revisionId)
      .map((r) => r.revisionId),
  );

  let acceptedCount = 0;
  let forkTruncatedTo = null;

  for (const rev of incoming) {
    if (!rev || typeof rev !== 'object') continue;
    if (!Number.isInteger(rev.webTurnIdx) || rev.webTurnIdx < 0) continue;
    if (!rev.current || typeof rev.current !== 'object') continue;

    // Reconciliation resolves duplicate legacy slot numbers to the LAST entry
    // (see buildCanonicalEntries). Update that same entry so accepting a
    // revision converges instead of repeatedly flagging the shadowed row.
    let existingPos = -1;
    for (let idx = nextEntries.length - 1; idx >= 0; idx -= 1) {
      const e = nextEntries[idx];
      if ((Number.isInteger(e.webTurnIdx) ? e.webTurnIdx : idx) === rev.webTurnIdx) {
        existingPos = idx;
        break;
      }
    }
    const existing = existingPos >= 0 ? nextEntries[existingPos] : null;
    const prevObj = rev.previous && typeof rev.previous === 'object' ? rev.previous : {};
    const curSnapshot = sanitizeRevisionSnapshot(rev.current);

    const prevKey = `${(existing && existing.containerId) || prevObj.containerId || '_'}:${(existing && existing.userHash) || prevObj.userHash || '_'}:${(existing && existing.assistantHash) || prevObj.assistantHash || '_'}`;
    const curKey = `${curSnapshot.containerId || '_'}:${curSnapshot.userHash || '_'}:${curSnapshot.assistantHash || '_'}`;
    // Idempotence is relative to the current slot. Switching B → C → B → C
    // is a real third change, not a retry of the first acceptance.
    if (prevKey === curKey) continue;
    if (existing && ['containerId', 'userHash', 'assistantHash'].some(key =>
      prevObj[key] !== undefined && prevObj[key] !== (existing[key] || ''))) continue;
    const transition = String(rev.revisionId || `${rev.webTurnIdx}:${prevKey}->${curKey}`);
    let revisionId = transition;
    for (let n = 2; knownRevIds.has(revisionId); n++) revisionId = `${transition}#${n}`;

    const prevUserMessageId = String(
      (existing && (existing.userMessageId || existing.priorUserMessageId))
      || prevObj.userMessageId
      || '',
    ).trim();
    const prevAssistantMessageIds = normalizeMessageIds(
      (existing && (
        (Array.isArray(existing.assistantMessageIds) && existing.assistantMessageIds.length > 0 && existing.assistantMessageIds)
        || (Array.isArray(existing.priorAssistantMessageIds) && existing.priorAssistantMessageIds.length > 0 && existing.priorAssistantMessageIds)
      )) || prevObj.assistantMessageIds,
    );

    const archivedRev = {
      revisionId,
      webTurnIdx: rev.webTurnIdx,
      kind: String(rev.kind || 'turn_edited'),
      forked: Boolean(rev.forked),
      status: 'accepted',
      acceptedAt,
      detectedAt: typeof rev.detectedAt === 'string' ? rev.detectedAt : acceptedAt,
      previous: {
        origin: (existing && existing.origin) || prevObj.origin || 'unknown',
        containerId: String((existing && existing.containerId) || prevObj.containerId || '').trim(),
        userHash: String((existing && existing.userHash) || prevObj.userHash || ''),
        assistantHash: String((existing && existing.assistantHash) || prevObj.assistantHash || ''),
        ...(prevUserMessageId ? { userMessageId: prevUserMessageId } : {}),
        ...(prevAssistantMessageIds.length > 0 ? { assistantMessageIds: prevAssistantMessageIds } : {}),
        syncedAt: (existing && Number.isFinite(existing.syncedAt))
          ? existing.syncedAt
          : (Number.isFinite(prevObj.syncedAt) ? prevObj.syncedAt : null),
      },
      current: curSnapshot,
    };

    const existingEntryRevs = (existing && Array.isArray(existing.revisions))
      ? existing.revisions.filter((r) => r && typeof r === 'object')
      : [];

    const nextEntry = {
      ...(existing ? { ...existing } : {}),
      origin: curSnapshot.origin || (existing && existing.origin) || 'web',
      previousOrigin: (existing && existing.origin) || prevObj.origin || 'unknown',
      userHash: curSnapshot.userHash,
      assistantHash: curSnapshot.assistantHash,
      webTurnIdx: rev.webTurnIdx,
      ...(curSnapshot.containerId ? { containerId: curSnapshot.containerId } : { containerId: '' }),
      ...(prevUserMessageId ? { priorUserMessageId: prevUserMessageId } : {}),
      ...(prevAssistantMessageIds.length > 0 ? { priorAssistantMessageIds: prevAssistantMessageIds } : {}),
      revisionId,
      revisionCount: ((existing && Number.isInteger(existing.revisionCount)) ? existing.revisionCount : 0) + 1,
      revisions: [...existingEntryRevs, archivedRev].slice(-MAX_ENTRY_REVISIONS),
      syncedAt: now,
    };
    // Avoid claiming the newly accepted Web revision text equals the old DSH message ID.
    delete nextEntry.userMessageId;
    delete nextEntry.assistantMessageIds;
    if (nextEntry.completion === 'tool_only') delete nextEntry.completion;

    if (existingPos >= 0) {
      nextEntries[existingPos] = nextEntry;
    } else {
      nextEntries.push(nextEntry);
    }

    nextRevisions.push(archivedRev);
    knownRevIds.add(revisionId);
    acceptedCount += 1;

    if (Number.isInteger(rev.forkTruncatedTo) && rev.forkTruncatedTo >= 0) {
      forkTruncatedTo = forkTruncatedTo === null
        ? rev.forkTruncatedTo
        : Math.min(forkTruncatedTo, rev.forkTruncatedTo);
    }
  }

  let nextWebTurnCount = prevLedger.watermark.webTurnCount;
  if (forkTruncatedTo !== null && forkTruncatedTo < prevLedger.watermark.webTurnCount) {
    // Branch strictly truncated confirmed tail turns: archive them as superseded revisions.
    for (let i = nextEntries.length - 1; i >= 0; i -= 1) {
      const e = nextEntries[i];
      if (!Number.isInteger(e.webTurnIdx) || e.webTurnIdx < forkTruncatedTo) continue;
      nextRevisions.push({
        revisionId: `${e.webTurnIdx}:superseded:${e.containerId || '_'}:${e.userHash || '_'}:${e.assistantHash || '_'}`,
        webTurnIdx: e.webTurnIdx,
        kind: 'fork_superseded',
        forked: true,
        status: 'accepted',
        acceptedAt,
        detectedAt: acceptedAt,
        previous: {
          origin: e.origin || 'unknown',
          containerId: String(e.containerId || '').trim(),
          userHash: String(e.userHash || ''),
          assistantHash: String(e.assistantHash || ''),
          ...(e.userMessageId ? { userMessageId: e.userMessageId } : {}),
          ...(Array.isArray(e.assistantMessageIds) && e.assistantMessageIds.length > 0
            ? { assistantMessageIds: [...e.assistantMessageIds] }
            : {}),
          syncedAt: Number.isFinite(e.syncedAt) ? e.syncedAt : null,
        },
        current: sanitizeRevisionSnapshot({
          containerId: '',
          origin: 'web',
          userHash: '',
          assistantHash: '',
          userText: '',
          assistantText: '',
        }),
      });
      nextEntries.splice(i, 1);
    }
    nextWebTurnCount = forkTruncatedTo;
  }

  nextEntries.sort((a, b) => (
    (Number.isInteger(a.webTurnIdx) ? a.webTurnIdx : 0) - (Number.isInteger(b.webTurnIdx) ? b.webTurnIdx : 0)
  ));

  const trimmedRevisions = nextRevisions.slice(-MAX_LEDGER_REVISIONS);
  const nextLedger = {
    version: SYNC_LEDGER_VERSION,
    entries: nextEntries.slice(-MAX_LEDGER_ENTRIES),
    watermark: {
      // Never advance webTurnCount past subsequent new web turns that have not been pulled yet.
      webTurnCount: nextWebTurnCount,
      dshTurnCount: prevLedger.watermark.dshTurnCount,
    },
    revisions: trimmedRevisions,
    diverged: false,
    divergence: null,
    lastSyncedAt: acceptedAt,
  };

  const truncatedFork = forkTruncatedTo !== null && forkTruncatedTo < prevLedger.watermark.webTurnCount;
  const updated = bindingStore.set(sessionId, {
    syncLedger: nextLedger,
    lastActiveAt: now,
    // A truncated web branch no longer contains turns after the fork point:
    // invalidate the outbound receipt and allow native Gemini groups from the
    // removed branch to be re-sent as cross-model context on the next turn.
    ...(truncatedFork ? { contextReceipt: undefined, lastSystemHash: '', resendAfterFork: true } : {}),
  });

  return {
    binding: updated,
    ledger: nextLedger,
    acceptedCount,
    revisions: trimmedRevisions,
  };
}

/**
 * Single commit point after a DSH-initiated Gemini Web turn finishes cleanly.
 * Supports deliveryId idempotency, DSH message ID linkage, contextReceipt persistence,
 * and unconditionally clears binding.pendingDelivery.
 */
export function commitCompletedDshTurn(bindingStore, sessionId, {
  binding = null,
  chatUrl,
  tabId,
  title,
  alias = '',
  systemHash = '',
  latestUserText = '',
  finalText = '',
  userHash = '',
  assistantHash = '',
  webTurnIdx = 0,
  containerId = '',
  extraEntries = [],
  dshPairCount = 1,
  syncedCount = 2,
  deliveryId = '',
  userMessageId = '',
  assistantMessageIds = [],
  contextReceipt = undefined,
  completion = '',
  toolActivity,
} = {}) {
  const curBinding = (bindingStore && typeof bindingStore.get === 'function' ? bindingStore.get(sessionId) : null) || binding || {};
  const prevLedger = normalizeLedger(curBinding.syncLedger || null);
  const prevEntries = prevLedger.entries;
  const prevWatermarkWeb = prevLedger.watermark.webTurnCount;
  const prevWatermarkDsh = prevLedger.watermark.dshTurnCount;
  const now = Date.now();
  const nextAlias = typeof alias === 'string' && alias.trim() ? alias.trim() : '';
  const createdAt = Number.isFinite(curBinding.createdAt) && curBinding.createdAt > 0
    ? curBinding.createdAt
    : now;

  const cleanDeliveryId = String(deliveryId || '').trim();
  const cleanUserMessageId = String(userMessageId || '').trim();
  const cleanAssistantMessageIds = normalizeMessageIds(assistantMessageIds);
  const duplicateDelivery = Boolean(
    cleanDeliveryId && prevEntries.some((e) => e && e.deliveryId === cleanDeliveryId),
  );
  // A late/duplicate recovery must not roll back newer binding fields (receipt,
  // watermark, title, pending state) with stale arguments from the old attempt.
  if (duplicateDelivery && curBinding && typeof curBinding === 'object' && Object.keys(curBinding).length > 0) {
    return curBinding;
  }

  // Binding tamper-proofing:
  // 1. Once a DSH session is bound to a canonical chatId, never overwrite chatUrl with a different chatId.
  // 2. For an unbound session, never steal a chatId already owned by another DSH session.
  const existingChatId = curBinding.chatUrl ? extractGeminiChatId(curBinding.chatUrl) : null;
  const candidateChatId = chatUrl ? extractGeminiChatId(chatUrl) : null;
  let safeChatUrl = chatUrl;
  if (existingChatId && candidateChatId !== existingChatId) {
    safeChatUrl = curBinding.chatUrl;
  } else if (!existingChatId && candidateChatId) {
    const otherOwner = findBindingOwnerByChatId(bindingStore, candidateChatId, sessionId);
    if (otherOwner) {
      safeChatUrl = curBinding.chatUrl || '';
    }
  }

  let nextEntries = prevEntries;
  let nextWebTurnCount = prevWatermarkWeb;
  let nextDshTurnCount = Number.isInteger(dshPairCount) && dshPairCount >= 0 ? dshPairCount : prevWatermarkDsh;

  if (!duplicateDelivery) {
    const rawExtras = (Array.isArray(extraEntries) ? extraEntries : [])
      .filter((e) => e && typeof e === 'object');
    const rawWebIdx = Number.isInteger(webTurnIdx) ? webTurnIdx : 0;
    const virtualScrolled = rawWebIdx < prevWatermarkWeb;
    const normalizedExtras = rawExtras
      .map((e, i) => {
        const idx = virtualScrolled
          ? (prevWatermarkWeb + i)
          : (Number.isInteger(e.webTurnIdx)
            ? Math.max(prevWatermarkWeb, e.webTurnIdx)
            : Math.max(prevWatermarkWeb, rawWebIdx - (rawExtras.length - i)));
        const uHash = e.userHash || hashText(normalizeForHash(stripDshPromptWrappers(e.userText || '')));
        const aHash = e.assistantHash || hashText(normalizeForHash(e.assistantText || ''));
        const cid = String(e.containerId || '').trim();
        const extraDeliveryId = String(e.deliveryId || '').trim();
        const extraUserMsgId = String(e.userMessageId || '').trim();
        const extraAssistantMsgIds = normalizeMessageIds(e.assistantMessageIds);
        const extraOrigin = e.origin || 'dsh';
        const verifiedToolOnly = isVerifiedToolOnlyPayload({
          completion: e.completion,
          origin: extraOrigin,
          containerId: cid,
          deliveryId: extraDeliveryId,
          userHash: uHash,
          assistantHash: aHash,
        });
        return {
          origin: extraOrigin,
          userHash: uHash,
          assistantHash: aHash,
          webTurnIdx: idx,
          ...(cid ? { containerId: cid } : {}),
          ...(extraDeliveryId ? { deliveryId: extraDeliveryId } : {}),
          ...(extraUserMsgId ? { userMessageId: extraUserMsgId } : {}),
          ...(extraAssistantMsgIds.length > 0 ? { assistantMessageIds: extraAssistantMsgIds } : {}),
          ...(verifiedToolOnly ? { completion: 'tool_only' } : {}),
          syncedAt: Number.isFinite(e.syncedAt) ? e.syncedAt : now,
        };
      });
    const cleanCid = String(containerId || '').trim();
    const effectiveFinalWebIdx = virtualScrolled
      ? (prevWatermarkWeb + normalizedExtras.length)
      : Math.max(prevWatermarkWeb + normalizedExtras.length, rawWebIdx);
    const cleanUserHash = String(userHash || '').trim()
      || hashText(normalizeForHash(stripDshPromptWrappers(latestUserText)));
    const cleanAssistantHash = String(assistantHash || '').trim()
      || hashText(normalizeForHash(finalText));
    const verifiedToolOnly = isVerifiedToolOnlyPayload({
      completion,
      origin: 'dsh',
      containerId: cleanCid,
      deliveryId: cleanDeliveryId,
      userHash: cleanUserHash,
      assistantHash: cleanAssistantHash,
    });
    const newEntry = {
      origin: 'dsh',
      userHash: cleanUserHash,
      assistantHash: cleanAssistantHash,
      webTurnIdx: effectiveFinalWebIdx,
      ...(cleanCid ? { containerId: cleanCid } : {}),
      ...(cleanDeliveryId ? { deliveryId: cleanDeliveryId } : {}),
      ...(cleanUserMessageId ? { userMessageId: cleanUserMessageId } : {}),
      ...(cleanAssistantMessageIds.length > 0 ? { assistantMessageIds: cleanAssistantMessageIds } : {}),
      ...(verifiedToolOnly ? { completion: 'tool_only' } : {}),
      syncedAt: now,
    };
    let maxWebIdx = effectiveFinalWebIdx;
    for (const e of normalizedExtras) {
      if (Number.isInteger(e.webTurnIdx) && e.webTurnIdx > maxWebIdx) maxWebIdx = e.webTurnIdx;
    }
    nextWebTurnCount = Math.max(prevWatermarkWeb, maxWebIdx + 1);
    nextEntries = [...prevEntries, ...normalizedExtras, newEntry].slice(-MAX_LEDGER_ENTRIES);
  } else {
    nextDshTurnCount = prevWatermarkDsh;
  }

  const patch = {
    chatUrl: safeChatUrl,
    tabId,
    title,
    ...(nextAlias ? { alias: nextAlias } : {}),
    createdAt,
    lastActiveAt: now,
    lastSyncedCount: syncedCount,
    ...(contextReceipt?.systemFullConfirmed && typeof contextReceipt.systemHash === 'string'
      ? { lastSystemHash: contextReceipt.systemHash } : (systemHash ? { lastSystemHash: systemHash } : {})),
    ...(contextReceipt !== undefined ? { contextReceipt: cloneValue(contextReceipt), resendAfterFork: undefined } : {}),
    ...(toolActivity && { toolActivity }),
    // Always clear pendingDelivery on completed turn commit.
    pendingDelivery: undefined,
    syncLedger: {
      version: SYNC_LEDGER_VERSION,
      entries: nextEntries,
      watermark: {
        webTurnCount: nextWebTurnCount,
        dshTurnCount: nextDshTurnCount,
      },
      revisions: prevLedger.revisions.slice(-MAX_LEDGER_REVISIONS),
      diverged: false,
      divergence: null,
      lastSyncedAt: new Date(now).toISOString(),
    },
  };

  return bindingStore.set(sessionId, patch);
}
