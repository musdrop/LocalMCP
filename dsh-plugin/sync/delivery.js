import { randomUUID } from 'node:crypto';
import { hashText, mergeContextReceipts, normalizeForHash } from './envelope.js';
import { commitCompletedDshTurn, findBindingOwnerByChatId, MAX_LEDGER_ENTRIES, normalizeLedger } from './ledger.js';
import { extractGeminiChatId } from '../chat-identity.js';
import { matchesSubmittedPrompt, promptDigest } from './prompt-match.js';
export { matchesSubmittedPrompt } from './prompt-match.js';

const digest = text => hashText(normalizeForHash(text));
// Block boundaries differ between the browser and DSH tool steps. The compact
// proof is scoped to a message identity; it is never used for deduplication.
const proof = text => hashText(String(text || '').replace(/\s+/gu, ''));
// Before Gemini assigns a container ID, Angular can render a temporary
// `[id^="user-query-content"]` value like `user-query-content-undefined`
// or plain `undefined`. Upgrading that placeholder to the real stable ID
// is the SAME user turn, not a second question.
const isProvisionalUserId = id => {
  const s = String(id || '').trim();
  return !s || /^(?:undefined|null|user-query-content-(?:undefined|null)?)$/iu.test(s);
};

// After explicit human review, anchor only the contiguous physical sends that
// can be proved to belong to this interrupted operation. Do not import their
// envelopes as native user questions, or credit the unconfirmed context.
const MAX_DEFERRED_DELIVERIES = 16;
// Give a freshly rendered question time to acquire a real ID, even if the
// user immediately unlocks it. Age alone never releases a delivery.
const PROVISIONAL_GRACE_MS = 60_000;

function isConfirmedAttempt(attempt, isEarlier = false) {
  if (isEarlier) return true;
  if (!attempt || typeof attempt !== 'object') return false;
  if (attempt.acknowledged === true) return true;
  if (String(attempt.userHash || '').trim()) return true;
  if (attempt.checkpoint && typeof attempt.checkpoint === 'object') return true;
  const cid = String(attempt.containerId || '').trim();
  if (cid && !isProvisionalUserId(cid)) return true;
  return false;
}

// Only store the IDs and digests actually included in this physical request.
// A late confirmation must not replace a newer system hash or context anchor.
function receiptDelta(receipt, includeSystem = true) {
  if (!receipt) return undefined;
  const delta = {};
  for (const key of ['includedMessageIds', 'deliveredPairs', 'deliveredContextHashes', 'clippedSyncMessageIds',
    'clippedInjectionMessageIds', 'clippedPairs', 'clippedContextHashes', 'summaryMessageIds',
    'clippedSummaryMessageIds', 'omittedSyncMessageIds', 'partialInjections']) {
    if (Array.isArray(receipt[key]) && receipt[key].length) delta[key] = receipt[key];
  }
  if (includeSystem && (receipt.systemIncluded || receipt.systemSectionHashes || receipt.systemShed)) {
    for (const key of ['systemIncluded', 'systemShed', 'systemHash', 'systemFullConfirmed', 'systemClipped', 'systemClippedHash',
      'systemPendingHash', 'systemPartial', 'systemSentChars', 'systemDeliveryStatus',
      'systemSectionHashes', 'systemExplicitHash']) {
      if (receipt[key] !== undefined) delta[key] = receipt[key];
    }
  }
  return Object.keys(delta).length ? delta : undefined;
}

// A delayed acknowledgement can advance only the state it was built from.
// The fingerprint covers the anchor and exact cursor, including A → B → A.
function receiptBase(receipt) {
  return hashText(JSON.stringify(receipt || null));
}

function restoreDeliveryReceipt(current, attempt) {
  const incoming = attempt.checkpoint?.contextReceipt || attempt.proposedContext;
  if (!incoming) return current;
  if (attempt.receiptBase ? attempt.receiptBase === receiptBase(current) : !current) {
    return mergeContextReceipts(current, incoming);
  }
  if (!current) return current; // A fork cleared the original baseline.
  // Older records lack a baseline. Recover proven message IDs, never a
  // superseded system state or anchor. Prefer the current partial offsets.
  const evidence = receiptDelta(incoming, false);
  return evidence ? mergeContextReceipts(evidence, current) : current;
}

function toDeferredEvidence(attempt) {
  if (!attempt || typeof attempt !== 'object') return null;
  const promptHash = String(attempt.promptHash || '').trim();
  const userHash = String(attempt.userHash || '').trim();
  const containerId = String(attempt.containerId || '').trim();
  const validContainerId = containerId && !isProvisionalUserId(containerId) ? containerId : '';
  if (!promptHash && !userHash && !validContainerId) return null;
  const id = String(attempt.id || attempt.deliveryId || '').trim();
  const baselineId = String(attempt.baselineId || '').trim();
  const baselineCount = Number.isInteger(attempt.baselineCount) && attempt.baselineCount >= 0
    ? attempt.baselineCount : undefined;
  return {
    ...(id ? { id } : {}),
    at: Number.isFinite(attempt.at) ? attempt.at : Date.now(),
    ...(promptHash ? { promptHash } : {}),
    ...(userHash ? { userHash } : {}),
    ...(attempt.mention ? { mention: String(attempt.mention) } : {}),
    ...(attempt.attachments ? { attachments: true } : {}),
    ...(Number.isInteger(attempt.attachmentCount) ? { attachmentCount: attempt.attachmentCount } : {}),
    ...(validContainerId ? { containerId: validContainerId } : {}),
    ...(baselineId ? { baselineId } : {}),
    ...(baselineCount !== undefined ? { baselineCount } : {}),
    ...(attempt.userMessageId ? { userMessageId: String(attempt.userMessageId) } : {}),
    ...(attempt.proposedContext ? { proposedContext: attempt.proposedContext } : {}),
    ...(attempt.receiptBase ? { receiptBase: attempt.receiptBase } : {}),
    deferred: true,
    deferredAt: Date.now(),
  };
}

function appendDeferredEvidence(existingList, item) {
  const base = Array.isArray(existingList) ? existingList.filter((x) => x && typeof x === 'object') : [];
  if (!item) return base.slice(-MAX_DEFERRED_DELIVERIES);
  const keyOf = (x) => String(x.id || x.deliveryId || '').trim()
    || [x.promptHash || '', x.userHash || '', x.containerId || ''].join(':');
  const key = keyOf(item);
  const deduped = key && key !== '::' ? base.filter((x) => keyOf(x) !== key) : base;
  return [...deduped, item].slice(-MAX_DEFERRED_DELIVERIES);
}

export function reviewDelivery(binding) {
  const pending = binding.pendingDelivery;
  if (isConfirmedAttempt(pending) || pending.earlier?.length) {
    return { pendingDelivery: undefined, reviewedDelivery: { ...pending, reviewedAt: Date.now() } };
  }
  const late = appendDeferredEvidence(binding.lateDeliveries, toDeferredEvidence(pending));
  return { pendingDelivery: undefined, lateDeliveries: late.length ? late : undefined };
}

// A provisional echo can disappear on reload before Gemini assigns a real
// container. Only a previously reviewed, single send can take this path.
// The visible count may grow as older history loads. Its last stable ID and
// the absolute, reconciled ledger position must still be the original tail.
export function canDeferReviewedEcho(binding, rec, page) {
  const r = binding.reviewedDelivery;
  // Old bindings have only the send time. Newly reviewed slow requests get
  // the same grace period even when the original send was hours ago.
  const reviewedAt = r?.reviewedAt ?? r?.at;
  if (!r?.id || r.acknowledged !== true || !r.userHash || !r.promptHash || !r.userMessageId
    || !isProvisionalUserId(r.containerId) || isProvisionalUserId(r.baselineId)
    || r.checkpoint || r.earlier?.length || r.preToolTextHash || binding.pendingDelivery
    || !Number.isFinite(r.at) || r.at <= 0 || !Number.isFinite(reviewedAt) || reviewedAt < r.at
    || Date.now() - reviewedAt < PROVISIONAL_GRACE_MS
    || binding.parkedInputs?.some(p => p.id === r.userMessageId)) return false;
  const { turns } = page;
  const { anchor, watermark } = rec;
  if (page.hasDraft || page.editing || page.busy || page.status || rec.gap || rec.incomplete || rec.historyEdited
    || rec.newWebTurns.length || anchor?.mode !== 'container' || anchor.webIndex !== turns.length - 1
    || anchor.webTurnIdx !== watermark.webTurnCount - 1 || turns.at(-1)?.containerId !== r.baselineId
    || !Number.isInteger(r.baselineCount) || r.baselineCount < 1 || turns.length < r.baselineCount
    || anchor.matchedCount < Math.min(r.baselineCount, MAX_LEDGER_ENTRIES)) return false;
  if (binding.syncLedger.entries.some(e => e.deliveryId === r.id || e.userHash === r.userHash)) return false;
  return !turns.some(t => digest(t.userText) === r.userHash || matchesSubmittedPrompt(
    t.userText, r.promptHash, r.mention, r.attachments,
    { plain: t.userPlainText, count: t.userAttachmentCount, expected: r.attachmentCount },
  ));
}

export function canTrackReply(binding, sid, hostTurnCancelled) {
  const pending = binding?.pendingDelivery;
  return Boolean(pending?.id && pending.acknowledged && pending.userHash && !pending.checkpoint && !pending.cancelled
    && extractGeminiChatId(binding.chatUrl) && (pending.stoppedWaiting || !hostTurnCancelled?.(sid, binding)));
}

export function canRecoverReply(binding, sid, canRecoverInterrupted, hostTurnCancelled) {
  if (!canTrackReply(binding, sid, hostTurnCancelled)) return false;
  const pending = binding.pendingDelivery;
  if (!pending.interrupted) return true;
  return Boolean(pending.userMessageId && !pending.earlier?.length && !isProvisionalUserId(pending.containerId)
    && canRecoverInterrupted?.(sid, binding));
}

function attemptMatchesPageTurn(attempt, page, candidate, { checkBaseline = false } = {}) {
  if (!attempt || !page || !candidate) return false;
  // Deliveries that ran before the provisional-ID fix may still carry the
  // temporary Angular ID. A stable page container proves the same turn when
  // the saved user hash already matches; never let that placeholder block
  // settlement forever.
  const attemptContainerId = String(attempt.containerId || '').trim();
  const pageContainerId = String(page.containerId || '').trim();
  if (
    attemptContainerId && pageContainerId && attemptContainerId !== pageContainerId
    && !isProvisionalUserId(attemptContainerId) && !isProvisionalUserId(pageContainerId)
  ) {
    return false;
  }
  if (checkBaseline) {
    const baselineId = String(attempt.baselineId || '').trim();
    if (
      baselineId && pageContainerId && baselineId === pageContainerId
      && !isProvisionalUserId(baselineId) && !isProvisionalUserId(pageContainerId)
    ) {
      return false;
    }
    if (
      Number.isInteger(attempt.baselineCount) && Number.isInteger(candidate.webTurnIdx)
      && candidate.webTurnIdx < attempt.baselineCount
    ) {
      return false;
    }
  }
  if (Number.isInteger(attempt.attachmentCount) && Number.isInteger(page.userAttachmentCount)
    && attempt.attachmentCount !== page.userAttachmentCount) return false;
  if (attempt.userHash) return digest(page.userText) === attempt.userHash;
  return matchesSubmittedPrompt(page.userText, attempt.promptHash, attempt.mention, attempt.attachments, {
    plain: page.userPlainText, count: page.userAttachmentCount, expected: attempt.attachmentCount,
  });
}

// Progress and final recovery use identical occurrence checks. Only the final
// reader requires a settled, non-empty answer, and it may find an older turn.
export function findDeliveryTurn(pending, page) {
  if (page?.status || page?.editing || !Array.isArray(page?.turns)) return null;
  const candidates = page.turns.filter((turn, i) => {
    if (isProvisionalUserId(turn.containerId) || turn.containerId === pending.baselineId) return false;
    if (isProvisionalUserId(pending.containerId)) {
      const followsBaseline = pending.baselineCount === 0 ? (turn.index ?? i) === 0
        : !isProvisionalUserId(pending.baselineId) && page.turns[i - 1]?.containerId === pending.baselineId;
      if (!followsBaseline) return false;
    }
    return attemptMatchesPageTurn(pending, turn, turn);
  });
  if (candidates.length !== 1) return null;
  const [turn] = candidates;
  if (Number.isInteger(pending.attachmentCount) && pending.attachmentCount !== (turn.userAttachmentCount ?? 0)) return null;
  return turn;
}

export function findRecoverableReply(pending, page) {
  if (page?.busy) return null;
  const turn = findDeliveryTurn(pending, page);
  if (!turn) return null;
  if (turn.terminal || turn.recycledText || turn.streaming || turn.incomplete || !turn.assistantText?.trim()) return null;
  if (pending.preToolTextHash && pending.preToolTextHash === digest(turn.assistantText)) return null;
  return turn;
}

export function settleReviewedDelivery(store, sid, binding, rec, webTurns, {
  deferUnconfirmed = false, verifiedMissingEcho = false, preview = false,
} = {}) {
  const reviewed = binding.reviewedDelivery;
  const existingDeferred = Array.isArray(binding.lateDeliveries)
    ? binding.lateDeliveries.filter((x) => x && typeof x === 'object')
    : [];
  if (!reviewed && existingDeferred.length === 0) return binding;

  const newWebTurns = Array.isArray(rec?.newWebTurns) ? rec.newWebTurns : [];
  const pages = Array.isArray(webTurns) ? webTurns : [];
  const findPage = (candidate) => candidate && pages.find((t, j) => (t.index ?? j) === candidate.index);

  const ledger = normalizeLedger(binding.syncLedger);
  if (verifiedMissingEcho && reviewed && !preview && !newWebTurns.length) {
    // No acknowledgment, receipt or ledger update. Preserve the original
    // proof for a late arrival, with an absolute lower bound on its slot.
    const evidence = toDeferredEvidence({ ...reviewed, baselineCount: ledger.watermark.webTurnCount });
    return store.set(sid, { reviewedDelivery: undefined, lateDeliveries: appendDeferredEvidence(existingDeferred, evidence) });
  }
  const entries = [];
  let restoredReceipt = binding.contextReceipt || null;
  let nextReviewed = reviewed;
  let nextDeferred = existingDeferred.slice();
  let cursor = 0;
  let mutated = false;

  const anchorEntry = (attempt, candidate, page) => {
    entries.push({ origin: 'dsh', completion: 'interrupted', deliveryId: attempt.id || attempt.deliveryId,
      userHash: digest(page.userText), assistantHash: digest(page.assistantText), containerId: page.containerId,
      webTurnIdx: candidate.webTurnIdx, syncedAt: Date.now() });
    // The prompt provably reached the page (hash matched). Preserve the
    // context receipt captured at finish time so later sends do not resend
    // the same cross-model block merely because this send was reviewed later.
    restoredReceipt = restoreDeliveryReceipt(restoredReceipt, attempt);
    mutated = true;
  };

  if (reviewed) {
    const earlier = Array.isArray(reviewed.earlier) ? reviewed.earlier : [];
    const attempts = [...earlier, reviewed];
    for (const [i, attempt] of attempts.entries()) {
      const isEarlier = i < earlier.length;
      const candidate = newWebTurns[cursor];
      const page = findPage(candidate);
      if (page && attemptMatchesPageTurn(attempt, page, candidate, { checkBaseline: !isEarlier })) {
        anchorEntry(attempt, candidate, page);
        cursor += 1;
        continue;
      }
      if (!isConfirmedAttempt(attempt, isEarlier) && deferUnconfirmed) {
        // Explicit human unlock released an unconfirmed attempt (every earlier
        // multi-turn sub-turn, if any, has already been anchored above). Keep
        // bounded late-arrival evidence so a late send is claimed as DSH rather
        // than imported as a web turn, without blocking future turns forever.
        nextDeferred = appendDeferredEvidence(nextDeferred, toDeferredEvidence(attempt));
        nextReviewed = undefined;
        mutated = true;
        break;
      }
      // Confirmed attempt, multi-turn earlier sub-turn, or strict direct call:
      // keep the review record fenced until it is anchored on the page.
      return null;
    }
    if (cursor === attempts.length) {
      nextReviewed = undefined;
      mutated = true;
    }
  }

  // Match deferred late-arrival records against the contiguous prefix of
  // remaining new web turns so late sends are claimed as DSH-originated.
  while (cursor < newWebTurns.length && nextDeferred.length > 0) {
    const candidate = newWebTurns[cursor];
    const page = findPage(candidate);
    if (!page) break;
    const matchIdx = nextDeferred.findIndex((attempt) => (
      attemptMatchesPageTurn(attempt, page, candidate, { checkBaseline: true })
    ));
    if (matchIdx < 0) break;
    const [matchedAttempt] = nextDeferred.splice(matchIdx, 1);
    anchorEntry(matchedAttempt, candidate, page);
    cursor += 1;
  }

  if (mutated) {
    ledger.entries = [...ledger.entries, ...entries].slice(-MAX_LEDGER_ENTRIES);
    if (entries.length) ledger.watermark.webTurnCount = entries.at(-1).webTurnIdx + 1;
    const patch = {
      syncLedger: ledger,
      reviewedDelivery: nextReviewed,
      lateDeliveries: nextDeferred.length > 0 ? nextDeferred.slice(-MAX_DEFERRED_DELIVERIES) : undefined,
      ...(restoredReceipt ? { contextReceipt: restoredReceipt } : {}),
    };
    return preview ? { ...binding, ...patch } : store.set(sid, patch);
  }
  return binding;
}

// A late click can land *between* two native turns. Claim each proof once,
// without moving either cursor until the host has flushed the native batch.
export function planWebPull(binding, candidates, pages) {
  const remaining = [...(binding.lateDeliveries || [])];
  if (!remaining.length || !candidates.length) return { batch: candidates };
  const byIndex = new Map(pages.map((p, i) => [p.index ?? i, p]));
  const claims = new Map();
  let restoredReceipt;
  const batch = candidates.filter(candidate => {
    const page = byIndex.get(candidate.index);
    if (!page) throw new Error('无法核对网页轮次，已暂停同步。');
    const match = remaining.findIndex(attempt => attemptMatchesPageTurn(attempt, page, candidate, { checkBaseline: true }));
    if (match < 0) return true;
    const [attempt] = remaining.splice(match, 1);
    if (attempt.proposedContext) restoredReceipt = restoreDeliveryReceipt(restoredReceipt || binding.contextReceipt, attempt);
    claims.set(candidate.webTurnIdx, { origin: 'dsh', completion: 'interrupted', deliveryId: attempt.id || attempt.deliveryId,
      userHash: digest(page.userText), assistantHash: digest(page.assistantText), containerId: page.containerId,
      webTurnIdx: candidate.webTurnIdx });
    return false;
  });
  return { batch, late: claims.size ? { claims, remaining, restoredReceipt } : null };
}
const transitions = {
  preparing: ['sending'], sending: ['acknowledged'], acknowledged: ['generating'],
  generating: ['tools', 'sending', 'committing'], tools: ['generating', 'sending'],
  committing: ['completed'],
};

// Pending records are a send fence, not a retry queue. Never save the prompt,
// attachment paths, or system instructions. Only the caller can clear uncertainty.
export function createDeliveryJournal({ store, readDsh, flushSession, status, onCommitted }) {
  function advance(turn, phase) {
    const from = turn.phase || 'preparing';
    if (from === phase) return;
    if (!transitions[from]?.includes(phase)) throw new Error(`Invalid Gemini delivery transition: ${from} → ${phase}`);
    turn.phase = phase;
    status(turn.sessionId, phase === 'completed' ? 'in_sync' : ['tools', 'acknowledged'].includes(phase) ? 'generating' : phase);
  }

  function prepare(turn, prompt, baseline) {
    const sid = turn.sessionId;
    const binding = store.get(sid);
    if (turn.disposed || (binding?.chatUrl || '') !== (turn.binding?.chatUrl || '') && !turn.deliveryId) throw new Error('绑定已经变化。');
    if (binding?.pendingDelivery && binding.pendingDelivery.id !== turn.deliveryId) throw new Error('上次投递结果尚未确认。');
    if (turn.deliveryId && binding?.pendingDelivery?.id !== turn.deliveryId) throw new Error('投递已取消。');
    const promptHash = promptDigest(prompt);
    // Called once before insertion and again as the final beforeSubmit guard.
    if (turn.phase === 'sending' && turn.deliveryId && binding?.pendingDelivery?.id === turn.deliveryId) {
      if (binding.pendingDelivery.promptHash !== promptHash) throw new Error('待发送正文已改变，无法复用投递记录。');
      return;
    }
    const entry = {
      id: randomUUID(), at: Date.now(), tabId: turn.tab.id, promptHash,
      ...(turn.hostTurn && { hostTurn: turn.hostTurn }),
      ...(turn.toolRoute && { toolRoute: turn.toolRoute }),
      mention: turn.mentionName, attachments: Number.isInteger(turn.uploadedCount) ? turn.uploadedCount > 0 : prompt.includes('<dsh-images '),
      attachmentCount: turn.uploadedCount,
      proposedContext: receiptDelta(turn.contextReceipt),
      receiptBase: receiptBase(binding?.contextReceipt),
      earlier: turn.drainedSubTurns?.map(t => ({ userHash: t.userHash, containerId: t.containerId, deliveryId: t.deliveryId })),
      userMessageId: turn.contextReceipt?.targetMessageIds?.at(-1) || '',
      baselineId: baseline.lastUserId || '', baselineCount: turn.baselineUserCount,
    };
    if (!store.set(sid, { pendingDelivery: entry })) throw new Error('无法保存本轮投递记录。');
    turn.deliveryId = entry.id;
    turn.baselineLastUserId = entry.baselineId;
    turn.ackUserId = '';
    advance(turn, 'sending');
  }

  function observe(turn, snap) {
    const sameTurnCount = !(snap.userQueryCount > turn.ackUserCount);
    const sameTurnText = !snap.lastUserText || digest(snap.lastUserText) === turn.webUserHash;
    const idChanged = Boolean(turn.ackUserId && snap.lastUserId && turn.ackUserId !== snap.lastUserId);
    const idUpgrade = Boolean(
      turn.phase !== 'sending'
      && isProvisionalUserId(turn.ackUserId)
      && !isProvisionalUserId(snap.lastUserId)
      && sameTurnCount
      && sameTurnText,
    );
    if (turn.phase !== 'sending' && (!sameTurnCount || !sameTurnText || (idChanged && !idUpgrade))) {
      throw new Error('网页出现另一条提问，已停止接收以防错配。');
    }
    if (idUpgrade) {
      turn.ackUserId = snap.lastUserId;
      const pending = store.get(turn.sessionId)?.pendingDelivery;
      if (pending && pending.id === turn.deliveryId && !pending.checkpoint) {
        store.set(turn.sessionId, { pendingDelivery: { ...pending, containerId: snap.lastUserId } });
      }
    }
    if (turn.phase !== 'sending') return true;
    const entry = store.get(turn.sessionId)?.pendingDelivery;
    if (!entry || entry.id !== turn.deliveryId || turn.disposed) throw new Error('投递已失效。');
    if (entry.baselineId && snap.lastUserId === entry.baselineId) return false;
    if (snap.userQueryCount > entry.baselineCount + 1) throw new Error('网页出现多条新提问，无法确认本轮投递。');
    const advanced = snap.userQueryCount > entry.baselineCount || (entry.baselineId && snap.lastUserId && snap.lastUserId !== entry.baselineId);
    if (!advanced || !snap.lastUserText) return false;
    if (!matchesSubmittedPrompt(snap.lastUserText, entry.promptHash, entry.mention, entry.attachments, {
      plain: snap.lastUserPlainText, count: snap.lastUserAttachmentCount, expected: entry.attachmentCount,
    })) {
      if (!snap.hasNew) return false;
      throw new Error('网页最新提问与已发送内容不一致，已暂停接收。');
    }
    const chatId = extractGeminiChatId(snap.href);
    if (!chatId) return false;
    if (turn.expectedChatId && chatId !== turn.expectedChatId) throw new Error('网页目标已改变。');
    if (findBindingOwnerByChatId(store, chatId, turn.sessionId)) throw new Error('网页会话已被占用。');
    turn.expectedChatId = chatId;
    turn.ackUserId = isProvisionalUserId(snap.lastUserId) ? '' : snap.lastUserId;
    turn.ackUserCount = snap.userQueryCount;
    turn.webUserHash = digest(snap.lastUserText);
    store.set(turn.sessionId, {
      chatUrl: turn.binding?.chatUrl || snap.href, tabId: turn.tab.id, alias: turn.sessionAlias || turn.binding?.alias || '',
      pendingDelivery: { ...entry, proposedContext: undefined, acknowledged: true, containerId: turn.ackUserId || '', userHash: turn.webUserHash },
      // The web page visibly contains our submitted user prompt, therefore the
      // cross-model context embedded in that prompt is already delivered.
      // Persist its receipt now instead of waiting for assistant capture:
      // reply recovery failures must never cause the same huge context block
      // to be sent again on the next turn.
      ...(turn.contextReceipt && typeof turn.contextReceipt === 'object'
        ? { contextReceipt: turn.contextReceipt, resendAfterFork: undefined,
            ...(turn.contextReceipt.systemFullConfirmed ? { lastSystemHash: turn.contextReceipt.systemHash } : {}) }
        : {}),
    });
    advance(turn, 'acknowledged');
    advance(turn, 'generating');
    return true;
  }

  function commit(sid, receipt) {
    if (store.get(sid)?.pendingDelivery?.id !== receipt.deliveryId) return false;
    const binding = commitCompletedDshTurn(store, sid, receipt);
    status(sid, 'in_sync');
    onCommitted?.(sid, binding);
    return true;
  }

  function finish(turn, fields) {
    const { streamedTexts = [], ...finishFields } = fields || {};
    const sid = turn.sessionId;
    const entry = store.get(sid)?.pendingDelivery;
    if (!entry?.acknowledged || entry.id !== turn.deliveryId || turn.disposed) throw new Error('网页未确认本轮消息。');
    advance(turn, 'committing');
    const receipt = { ...finishFields, userHash: turn.webUserHash, deliveryId: entry.id, userMessageId: entry.userMessageId, contextReceipt: turn.contextReceipt };
    if (!flushSession) {
      if (commit(sid, receipt)) advance(turn, 'completed');
      return;
    }
    // The adapter finishes BEFORE DSH appends assistant/message. Persist only
    // evidence here. turn-stopping (or the next reconciliation after a restart)
    // compares it to the actual Host transcript and waits for the Host checkpoint.
    const { binding, latestUserText, finalText, extraEntries, ...meta } = receipt;
    const alternateProofs = [...new Set([proof(finalText), ...(Array.isArray(streamedTexts) ? streamedTexts : []).map(proof)].filter(Boolean))];
    const checkpoint = { ...meta, assistantHash: digest(finalText), proof: proof(finalText), alternateProofs,
      extraEntries: (extraEntries || []).map(({ userText, assistantText, ...extra }) => ({ ...extra, assistantHash: digest(assistantText) })) };
    store.set(sid, { pendingDelivery: { ...entry, checkpoint } });
  }

  async function recover(sid, binding = store.get(sid)) {
    const checkpoint = binding?.pendingDelivery?.checkpoint;
    if (!checkpoint || !flushSession) return false;
    const turns = await readDsh(sid);
    const injection = checkpoint.contextReceipt?.deliveryKind === 'injection';
    const match = !injection && checkpoint.userMessageId
      ? turns.findLast(t => t.userMessageId === checkpoint.userMessageId || t.userMessageIds?.includes(checkpoint.userMessageId))
      : turns.at(-1);
    if (!match || !match.assistantMessageIds?.length || !match.assistantText) return false;
    if (match.assistantMessageIds.at(-1) === checkpoint.previousAssistantId) return false;
    const proofCandidates = [
      checkpoint.proof,
      ...(Array.isArray(checkpoint.alternateProofs) ? checkpoint.alternateProofs : []),
    ].filter(Boolean);
    if (proofCandidates.length === 0 || !proofCandidates.some((candidate) => digestSuffixMatches(match.assistantText, candidate))) return false;
    await flushSession(sid);
    return commit(sid, { ...checkpoint, dshPairCount: turns.indexOf(match) + 1, assistantMessageIds: match.assistantMessageIds });
  }

  function interrupt(turn) {
    const pending = store.get(turn.sessionId)?.pendingDelivery;
    if (pending && pending.id === turn.deliveryId && !pending.checkpoint) {
      // The Host can dispose the stream before its final yield resumes. A
      // local stop or timeout leaves the confirmed page turn recoverable.
      const localEnd = turn.stoppedWaiting || turn.timedOut;
      const cancelled = turn.webStopped || (!localEnd && turn.signal?.aborted);
      const interrupted = Boolean(cancelled || (!localEnd && turn.disposed));
      const beforeTool = !cancelled && (turn.awaitingPostToolText || turn.pendingToolCalls?.length)
        && turn.lastText && !pending.preToolTextHash;
      if (interrupted || beforeTool || turn.stoppedWaiting) {
        store.set(turn.sessionId, { pendingDelivery: { ...pending, ...(interrupted && { interrupted }),
          ...(turn.stoppedWaiting && { stoppedWaiting: true }),
          ...(cancelled && { cancelled: true }), ...(beforeTool && { preToolTextHash: digest(turn.lastText) }) } });
      }
      status(turn.sessionId, interrupted ? 'interrupted' : 'delivery_unknown');
    }
  }
  function cancelUnsent(turn) {
    const pending = store.get(turn.sessionId)?.pendingDelivery;
    if (turn.phase !== 'sending' || !pending || pending.id !== turn.deliveryId || isConfirmedAttempt(pending)) return;
    // A deterministic failure of a tool follow-up says nothing about its
    // already acknowledged predecessors. Keep those for the next history scan.
    const earlier = pending.earlier || [];
    const last = earlier.at(-1);
    if (turn.previousDelivery?.acknowledged && last?.deliveryId === turn.previousDelivery.id) {
      store.set(turn.sessionId, { pendingDelivery: turn.previousDelivery });
      turn.deliveryId = last.deliveryId;
      turn.phase = 'generating';
      status(turn.sessionId, 'delivery_unknown');
      return;
    }
    store.set(turn.sessionId, { pendingDelivery: undefined, ...(last ? {
      reviewedDelivery: { ...last, id: last.deliveryId, acknowledged: true, earlier: earlier.slice(0, -1) },
    } : {}) });
    turn.deliveryId = '';
    status(turn.sessionId, last ? 'unknown' : 'in_sync');
  }
  return { prepare, observe, finish, recover, commit, interrupt, cancelUnsent, advance };
}

function digestSuffixMatches(text, expected) {
  if (proof(text) === expected) return true;
  // DSH joins multiple tool steps with blank lines, while a Gemini response
  // may span them. Check bounded suffixes without persisting the underlying prose.
  const chunks = text.split('\n\n');
  return chunks.slice(-12).some((_, i, tail) => proof(tail.slice(i).join('\n\n')) === expected);
}
