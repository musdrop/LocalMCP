// Pure V2 SyncLedger reconciliation engine.
// Aligns Gemini Web DOM turns against committed ledger entries using:
//   1. Stable container IDs (highest priority, never collapses distinct IDs with equal text)
//   2. Anchored contiguous ranges and occurrence order (no global text deduplication)
//   3. Origin-aware wrapper stripping (never blindly strips unconfirmed native web content)
//   4. Contiguous confirmation (stops at gaps, history edits/forks, and incomplete half-turns)

import { hashText, hasUploadedToolImages, normalizeForHash, stripDshPromptWrappers } from './envelope.js';

export const SYNC_LEDGER_VERSION = 2;
export const MAX_LEDGER_ENTRIES = 200;
export const MAX_LEDGER_REVISIONS = 50;
export const MAX_ENTRY_REVISIONS = 10;
export const MAX_REVISION_TEXT_CHARS = 2000;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/gi,
  /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password)\s*[:=]\s*['"]?)([A-Za-z0-9._~+/=-]{16,})/gi,
];

export function redactSensitiveText(text) {
  let out = String(text ?? '');
  if (!out) return '';
  out = out.replace(SECRET_PATTERNS[0], '[REDACTED_PRIVATE_KEY]');
  out = out.replace(SECRET_PATTERNS[1], '[REDACTED_SECRET]');
  out = out.replace(SECRET_PATTERNS[2], '[REDACTED_TOKEN]');
  out = out.replace(SECRET_PATTERNS[3], '[REDACTED_AWS_KEY]');
  out = out.replace(SECRET_PATTERNS[4], '$1[REDACTED_TOKEN]');
  out = out.replace(SECRET_PATTERNS[5], '$1[REDACTED]');
  // Additional high-signal credential forms not covered by the original prefixes.
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
  out = out.replace(/(\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|mssql):\/\/[^:\s'"@]+:)([^@\s'"]+)(@)/gi, '$1[REDACTED]$3');
  out = out.replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED_COOKIE]');
  return out;
}

export function sanitizeRevisionText(text, maxChars = MAX_REVISION_TEXT_CHARS) {
  const raw = String(text ?? '');
  const redacted = redactSensitiveText(raw);
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_REVISION_TEXT_CHARS;
  if (redacted.length <= limit) {
    return {
      text: redacted,
      length: raw.length,
      truncated: false,
    };
  }
  const head = Math.floor(limit * 0.7);
  const tail = Math.max(0, limit - head - 32);
  const marker = `\n...[truncated:${redacted.length}]...\n`;
  return {
    text: tail > 0
      ? `${redacted.slice(0, head)}${marker}${redacted.slice(redacted.length - tail)}`
      : redacted.slice(0, limit),
    length: raw.length,
    truncated: true,
  };
}

export function sanitizeRevisionSnapshot(snapshot = {}) {
  const userInfo = sanitizeRevisionText(snapshot.userText || '');
  const assistantInfo = sanitizeRevisionText(snapshot.assistantText || '');
  const origUserLen = Number.isInteger(snapshot.userTextLength) ? snapshot.userTextLength : userInfo.length;
  const origAssistantLen = Number.isInteger(snapshot.assistantTextLength) ? snapshot.assistantTextLength : assistantInfo.length;
  const out = {
    containerId: String(snapshot.containerId || '').trim(),
    origin: snapshot.origin === 'dsh' ? 'dsh' : 'web',
    userHash: String(snapshot.userHash || ''),
    assistantHash: String(snapshot.assistantHash || ''),
    userText: userInfo.text,
    assistantText: assistantInfo.text,
    userTextLength: origUserLen,
    assistantTextLength: origAssistantLen,
    truncated: Boolean(snapshot.truncated || userInfo.truncated || assistantInfo.truncated),
  };
  if (snapshot.wrapperStripped) {
    out.wrapperStripped = true;
  }
  return out;
}

export function normalizeMessageIds(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = String(item || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function normalizeLedger(ledger = null) {
  const raw = ledger && typeof ledger === 'object' ? ledger : {};
  const rawWm = raw.watermark && typeof raw.watermark === 'object' ? raw.watermark : {};
  const watermark = {
    dshTurnCount: Number.isInteger(rawWm.dshTurnCount) && rawWm.dshTurnCount >= 0 ? rawWm.dshTurnCount : 0,
    webTurnCount: Number.isInteger(rawWm.webTurnCount) && rawWm.webTurnCount >= 0 ? rawWm.webTurnCount : 0,
  };
  const rawEntries = Array.isArray(raw.entries) ? raw.entries.filter((e) => e && typeof e === 'object') : [];
  const revisions = Array.isArray(raw.revisions)
    ? raw.revisions.filter((r) => r && typeof r === 'object').slice(-MAX_LEDGER_REVISIONS)
    : [];
  return {
    version: SYNC_LEDGER_VERSION,
    entries: rawEntries,
    watermark,
    revisions,
    diverged: Boolean(raw.diverged),
    divergence: raw.diverged && raw.divergence && typeof raw.divergence === 'object' ? { ...raw.divergence } : null,
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null,
  };
}

function buildCanonicalEntries(rawEntries) {
  const byIdx = new Map();
  for (let i = 0; i < rawEntries.length; i += 1) {
    const e = rawEntries[i];
    if (!e || typeof e !== 'object') continue;
    const idx = Number.isInteger(e.webTurnIdx) && e.webTurnIdx >= 0 ? e.webTurnIdx : i;
    const normalized = {
      ...e,
      webTurnIdx: idx,
      containerId: String(e.containerId || '').trim(),
      userHash: String(e.userHash || ''),
      assistantHash: String(e.assistantHash || ''),
      origin: e.origin === 'dsh' ? 'dsh' : (e.origin === 'web' ? 'web' : ''),
      ...(typeof e.deliveryId === 'string' && e.deliveryId.trim() ? { deliveryId: e.deliveryId.trim() } : {}),
    };
    byIdx.set(idx, normalized);
  }
  const sorted = [...byIdx.values()].sort((a, b) => a.webTurnIdx - b.webTurnIdx);
  return { sorted, byIdx };
}

function normalizeWebTurn(t, idx) {
  const rawUserText = String((t && t.userText) || '').trim();
  const strippedUserText = stripDshPromptWrappers(rawUserText);
  const assistantText = String((t && t.assistantText) || '').trim();
  const thoughts = String((t && t.thoughts) || '').trim();
  const containerId = String((t && t.containerId) || '').trim();
  const rawUserHash = hashText(normalizeForHash(rawUserText));
  const strippedUserHash = hashText(normalizeForHash(strippedUserText));
  // Older Gemini pages rendered an @mention as a bare mention chip label.
  // Legacy DSH-origin entries hashed the prompt without that rendered label.
  const mentionlessUserHash = hashText(normalizeForHash(strippedUserText.replace(/^@?LocalMCP\s+/i, '')));
  const assistantHash = hashText(normalizeForHash(assistantText));
  const explicitOrigin = t && t.origin === 'dsh' ? 'dsh' : (t && t.origin === 'web' ? 'web' : '');
  const explicitIncomplete = Boolean(t && (t.incomplete || t.streaming || t.pending));
  const empty = !rawUserText && !assistantText;
  const halfTurn = !empty && (!rawUserText || !assistantText);
  return {
    domPos: idx,
    index: Number.isInteger(t && t.index) ? t.index : idx,
    containerId,
    rawUserText,
    strippedUserText,
    assistantText,
    terminal: t?.terminal,
    recycledText: t?.recycledText,
    userAttachmentCount: t?.userAttachmentCount,
    thoughts,
    rawUserHash,
    strippedUserHash,
    mentionlessUserHash,
    assistantHash,
    hasWrapper: strippedUserText !== rawUserText,
    explicitOrigin,
    empty,
    explicitIncomplete,
    incomplete: explicitIncomplete || halfTurn,
  };
}

function normalizeDshTurn(t, idx) {
  const rawUserText = String((t && t.userText) || '').trim();
  const strippedUserText = stripDshPromptWrappers(rawUserText);
  const assistantText = String((t && t.assistantText) || '').trim();
  const userMessageId = String((t && t.userMessageId) || '').trim();
  const assistantMessageIds = normalizeMessageIds(t && t.assistantMessageIds);
  return {
    index: Number.isInteger(t && t.index) ? t.index : idx,
    userText: rawUserText,
    strippedUserText,
    assistantText,
    userHash: hashText(normalizeForHash(rawUserText)),
    strippedUserHash: hashText(normalizeForHash(strippedUserText)),
    assistantHash: hashText(normalizeForHash(assistantText)),
    hasWrapper: strippedUserText !== rawUserText,
    ...(userMessageId ? { userMessageId } : {}),
    ...(assistantMessageIds.length > 0 ? { assistantMessageIds } : {}),
  };
}

function compareUserToEntry(w, e) {
  if (w.explicitOrigin === 'dsh') {
    const matched = Boolean(
      (e.userHash && w.strippedUserHash === e.userHash)
      || (e.userHash && w.rawUserHash === e.userHash),
    );
    return { matched, usedOrigin: 'dsh', wrapperStripped: matched && w.hasWrapper && w.strippedUserHash === e.userHash };
  }
  if (e.origin === 'dsh') {
    if (e.userHash && w.strippedUserHash === e.userHash) {
      return { matched: true, usedOrigin: 'dsh', wrapperStripped: w.hasWrapper };
    }
    if (e.userHash && w.mentionlessUserHash === e.userHash) {
      return { matched: true, usedOrigin: 'dsh', wrapperStripped: true };
    }
    if (e.userHash && w.rawUserHash === e.userHash) {
      return { matched: true, usedOrigin: 'dsh', wrapperStripped: false };
    }
    return { matched: false, usedOrigin: w.hasWrapper ? 'dsh' : 'web', wrapperStripped: w.hasWrapper };
  }
  if (!e.origin) {
    // Legacy v1 ledger compatibility: omitted origin may represent a wrapped DSH turn.
    if (e.userHash && w.rawUserHash === e.userHash) {
      return { matched: true, usedOrigin: 'web', wrapperStripped: false };
    }
    if (w.hasWrapper && e.userHash && w.strippedUserHash === e.userHash) {
      return { matched: true, usedOrigin: 'dsh', wrapperStripped: true };
    }
    if (e.userHash && w.mentionlessUserHash === e.userHash) {
      return { matched: true, usedOrigin: 'dsh', wrapperStripped: true };
    }
    return { matched: false, usedOrigin: 'web', wrapperStripped: false };
  }
  // Confirmed native web turn: never strip DSH-like markup from user text.
  return {
    matched: Boolean(e.userHash && w.rawUserHash === e.userHash),
    usedOrigin: 'web',
    wrapperStripped: false,
  };
}

function compareWebToDshTurn(w, d) {
  const aMatch = w.assistantHash === d.assistantHash;
  if (!aMatch) return { matched: false, usedOrigin: 'web' };
  if (w.rawUserHash === d.userHash) {
    return { matched: true, usedOrigin: w.explicitOrigin || 'web' };
  }
  if (w.hasWrapper && (w.strippedUserHash === d.userHash || w.strippedUserHash === d.strippedUserHash)) {
    return { matched: true, usedOrigin: 'dsh' };
  }
  return { matched: false, usedOrigin: 'web' };
}

export function isVerifiedToolOnlyEntry(e) {
  return Boolean(
    e
    && e.origin === 'dsh'
    && e.completion === 'tool_only'
    && e.containerId
    && e.deliveryId
    && e.userHash
    && !e.assistantHash,
  );
}

function matchesVerifiedToolOnly(w, e) {
  if (!w || !isVerifiedToolOnlyEntry(e)) return false;
  if (w.empty || w.explicitIncomplete || w.assistantText) return false;
  if (!w.containerId || w.containerId !== e.containerId) return false;
  return compareUserToEntry(w, e).matched;
}

// read_image can finish before Gemini renders prose in the tool's bubble.
// Only a separately delivered, already committed image answer for this same
// DSH message can establish that the empty slot was an intermediate step.
function precedesConfirmedImageReply(entry, web, next, image, dshTurns) {
  if (!isVerifiedToolOnlyEntry(entry) || !entry.userMessageId || entry.assistantMessageIds?.length
    || web.terminal || web.recycledText || web.rawUserHash !== entry.userHash) return false;
  if (next?.origin !== 'dsh' || next.userMessageId !== entry.userMessageId || next.completion
    || !next.deliveryId || next.deliveryId === entry.deliveryId || !next.assistantHash
    || !Array.isArray(next.assistantMessageIds) || !next.assistantMessageIds.length) return false;
  if (!image || image.incomplete || image.terminal || image.recycledText || !image.containerId
    || image.containerId !== next.containerId || image.containerId === web.containerId
    || image.rawUserHash !== next.userHash || image.assistantHash !== next.assistantHash) return false;
  if (!hasUploadedToolImages(image.rawUserText, image.userAttachmentCount)) return false;
  return dshTurns.some(d => d.userMessageId === entry.userMessageId && d.assistantHash === next.assistantHash
    && next.assistantMessageIds.every(id => d.assistantMessageIds?.includes(id)));
}

function classifyMatch(w, e) {
  const bothHaveCid = Boolean(w.containerId && e.containerId);
  if (bothHaveCid && w.containerId !== e.containerId) {
    return 'container_mismatch';
  }
  const u = compareUserToEntry(w, e);
  const aMatch = w.assistantHash === (e.assistantHash || '');
  if (bothHaveCid && w.containerId === e.containerId) {
    if (matchesVerifiedToolOnly(w, e)) return 'exact_container';
    if (u.matched && aMatch) return 'exact_container';
    if (u.matched && !aMatch && !w.assistantText && e.assistantHash) return 'container_incomplete';
    if (u.matched && !aMatch) return 'container_assistant_edited';
    if (!u.matched && aMatch) return 'container_user_edited';
    return 'container_turn_edited';
  }
  if (u.matched && aMatch) return 'exact_pair';
  return 'no_match';
}

function isExactMatchKind(kind) {
  return kind === 'exact_container' || kind === 'exact_pair';
}

function findMatchingDshForEntry(entry, normalizedDsh) {
  if (!entry || !normalizedDsh.length) return null;
  const idx = entry.webTurnIdx;
  const candidate = normalizedDsh[idx];
  if (candidate && candidate.userHash === entry.userHash && candidate.assistantHash === entry.assistantHash) {
    return candidate;
  }
  if (entry.userHash && entry.assistantHash) {
    for (const d of normalizedDsh) {
      if ((d.userHash === entry.userHash || d.strippedUserHash === entry.userHash) && d.assistantHash === entry.assistantHash) {
        return d;
      }
    }
  }
  return null;
}

function buildRevisionRecord(webTurnIdx, prevEntry, w, {
  forked = false,
  forkTruncatedTo = null,
  normalizedDsh = [],
} = {}) {
  const u = compareUserToEntry(w, prevEntry);
  const aMatch = w.assistantHash === (prevEntry.assistantHash || '');
  const containerChanged = Boolean(
    w.containerId && prevEntry.containerId && w.containerId !== prevEntry.containerId,
  );
  let kind = 'turn_edited';
  if (!u.matched && !aMatch) kind = 'turn_edited';
  else if (!u.matched) kind = 'user_edited';
  else if (!aMatch) kind = 'assistant_regenerated';
  else if (containerChanged) kind = 'container_replaced';

  const useStripped = Boolean(prevEntry.origin === 'dsh' && w.hasWrapper);
  const curUserText = useStripped ? w.strippedUserText : w.rawUserText;
  const curUserHash = useStripped ? w.strippedUserHash : w.rawUserHash;
  const curOrigin = useStripped ? 'dsh' : (w.explicitOrigin === 'dsh' ? 'dsh' : 'web');

  const dshRef = (!prevEntry.userMessageId && (!prevEntry.assistantMessageIds || !prevEntry.assistantMessageIds.length))
    ? findMatchingDshForEntry(prevEntry, normalizedDsh)
    : null;
  const prevUserMsgId = prevEntry.userMessageId || (dshRef && dshRef.userMessageId) || '';
  const prevAssistantMsgIds = normalizeMessageIds(
    (Array.isArray(prevEntry.assistantMessageIds) && prevEntry.assistantMessageIds.length > 0)
      ? prevEntry.assistantMessageIds
      : (dshRef ? dshRef.assistantMessageIds : []),
  );

  const prevKey = `${prevEntry.containerId || '_'}:${prevEntry.userHash || '_'}:${prevEntry.assistantHash || '_'}`;
  const curKey = `${w.containerId || '_'}:${curUserHash || '_'}:${w.assistantHash || '_'}`;
  const revisionId = `${webTurnIdx}:${prevKey}->${curKey}`;

  const currentSnapshot = sanitizeRevisionSnapshot({
    containerId: w.containerId,
    origin: curOrigin,
    userHash: curUserHash,
    assistantHash: w.assistantHash,
    userText: curUserText,
    assistantText: w.assistantText,
    wrapperStripped: useStripped,
  });

  const rec = {
    revisionId,
    webTurnIdx,
    kind,
    origin: prevEntry.origin || 'unknown',
    forked: Boolean(forked),
    previous: {
      origin: prevEntry.origin || 'unknown',
      containerId: prevEntry.containerId || '',
      userHash: prevEntry.userHash || '',
      assistantHash: prevEntry.assistantHash || '',
      ...(prevUserMsgId ? { userMessageId: prevUserMsgId } : {}),
      ...(prevAssistantMsgIds.length > 0 ? { assistantMessageIds: prevAssistantMsgIds } : {}),
      syncedAt: Number.isFinite(prevEntry.syncedAt) ? prevEntry.syncedAt : null,
    },
    current: currentSnapshot,
    detectedAt: new Date().toISOString(),
  };
  if (Number.isInteger(forkTruncatedTo) && forkTruncatedTo >= 0) {
    rec.forkTruncatedTo = forkTruncatedTo;
  }
  return rec;
}

function buildNewWebTurn(w, webTurnIdx, { normalizedDsh = [], dshCursor = 0 } = {}) {
  let origin = w.explicitOrigin === 'dsh' ? 'dsh' : 'web';
  let userText = w.rawUserText;
  let userHash = w.rawUserHash;

  if (w.explicitOrigin === 'dsh' && w.hasWrapper) {
    userText = w.strippedUserText;
    userHash = w.strippedUserHash;
  } else if (w.explicitOrigin !== 'web' && w.hasWrapper) {
    // Only strip wrappers for an unmatched web turn if it genuinely matches the
    // next DSH-originated turn at the expected occurrence order (legacy/recovery compat).
    const dshCandidate = normalizedDsh[dshCursor];
    if (dshCandidate && (w.strippedUserHash === dshCandidate.userHash || w.strippedUserHash === dshCandidate.strippedUserHash) && w.assistantHash === dshCandidate.assistantHash) {
      origin = 'dsh';
      userText = w.strippedUserText;
      userHash = w.strippedUserHash;
    }
  }

  return {
    index: w.index,
    webTurnIdx,
    containerId: w.containerId,
    origin,
    userText,
    assistantText: w.assistantText,
    thoughts: w.thoughts,
    userHash,
    assistantHash: w.assistantHash,
  };
}

function findContainerMatches(normalizedWeb, canonicalEntries) {
  const entryPositionsByCid = new Map();
  for (let ei = 0; ei < canonicalEntries.length; ei += 1) {
    const cid = canonicalEntries[ei].containerId;
    if (!cid) continue;
    let list = entryPositionsByCid.get(cid);
    if (!list) {
      list = [];
      entryPositionsByCid.set(cid, list);
    }
    list.push(ei);
  }

  const matches = [];
  let lastMatchedEi = -1;
  let reordered = false;

  for (let wi = 0; wi < normalizedWeb.length; wi += 1) {
    const w = normalizedWeb[wi];
    if (!w.containerId) continue;
    const candidates = entryPositionsByCid.get(w.containerId);
    if (!candidates || candidates.length === 0) continue;

    let chosenEi = -1;
    for (const ei of candidates) {
      if (ei > lastMatchedEi) {
        chosenEi = ei;
        break;
      }
    }
    if (chosenEi === -1) {
      // Same containerId appeared earlier than a previous match -> DOM reordered or duplicated ID.
      reordered = true;
      break;
    }
    matches.push({ wi, ei: chosenEi });
    lastMatchedEi = chosenEi;
  }

  return { matches, reordered };
}

function findBestExactPairAnchor(normalizedWeb, canonicalEntries) {
  let best = null;
  for (let wi = 0; wi < normalizedWeb.length; wi += 1) {
    const w = normalizedWeb[wi];
    if (w.empty || w.incomplete) continue;
    for (let ei = 0; ei < canonicalEntries.length; ei += 1) {
      const e = canonicalEntries[ei];
      if (!isExactMatchKind(classifyMatch(w, e))) continue;
      let runLen = 1;
      while (
        wi + runLen < normalizedWeb.length
        && ei + runLen < canonicalEntries.length
      ) {
        const nw = normalizedWeb[wi + runLen];
        const ne = canonicalEntries[ei + runLen];
        if (nw.empty || ne.webTurnIdx !== e.webTurnIdx + runLen) break;
        if (!isExactMatchKind(classifyMatch(nw, ne))) break;
        runLen += 1;
      }
      const reachesTail = (ei + runLen === canonicalEntries.length);
      const candidate = { wi, ei, runLen, reachesTail };
      if (!best) {
        best = candidate;
      } else if (candidate.reachesTail && !best.reachesTail && candidate.wi === 0) {
        best = candidate;
      } else if (candidate.runLen > best.runLen && !(best.reachesTail && best.wi === 0 && !candidate.reachesTail)) {
        best = candidate;
      } else if (candidate.runLen === best.runLen) {
        // Tie-break duplicate identical turns toward the latest suffix (virtual scroll safety).
        if (candidate.ei > best.ei || (candidate.ei === best.ei && candidate.wi < best.wi)) {
          best = candidate;
        }
      }
    }
  }
  return best;
}

function collectConfirmedDshIds(canonicalEntries, ledgerRevisions = []) {
  const confirmedDshUserIds = new Set();
  const confirmedDshAssistantIds = new Set();
  const confirmedWebUserIds = new Set();
  const confirmedWebAssistantIds = new Set();

  for (const e of canonicalEntries) {
    if (!e || typeof e !== 'object') continue;
    const isWebEntry = e.origin === 'web'
      || (typeof e.userMessageId === 'string' && e.userMessageId.startsWith('websync_u_'));
    const targetUser = isWebEntry ? confirmedWebUserIds : confirmedDshUserIds;
    const targetAssistant = isWebEntry ? confirmedWebAssistantIds : confirmedDshAssistantIds;
    if (typeof e.userMessageId === 'string' && e.userMessageId) targetUser.add(e.userMessageId);
    if (Array.isArray(e.assistantMessageIds)) {
      for (const id of e.assistantMessageIds) {
        if (id) targetAssistant.add(id);
      }
    }
    // Original DSH message IDs preserved on accepted web revisions are already delivered.
    const priorWeb = e.previousOrigin === 'web' || e.priorUserMessageId?.startsWith('websync_u_');
    if (typeof e.priorUserMessageId === 'string' && e.priorUserMessageId) {
      (priorWeb ? confirmedWebUserIds : confirmedDshUserIds).add(e.priorUserMessageId);
    }
    if (Array.isArray(e.priorAssistantMessageIds)) {
      for (const id of e.priorAssistantMessageIds) {
        if (id) (priorWeb ? confirmedWebAssistantIds : confirmedDshAssistantIds).add(id);
      }
    }
  }

  for (const r of Array.isArray(ledgerRevisions) ? ledgerRevisions : []) {
    const prev = r && r.previous && typeof r.previous === 'object' ? r.previous : null;
    if (!prev || prev.origin === 'web' || (typeof prev.userMessageId === 'string' && prev.userMessageId.startsWith('websync_u_'))) continue;
    if (typeof prev.userMessageId === 'string' && prev.userMessageId) confirmedDshUserIds.add(prev.userMessageId);
    if (Array.isArray(prev.assistantMessageIds)) {
      for (const id of prev.assistantMessageIds) {
        if (id) confirmedDshAssistantIds.add(id);
      }
    }
  }

  return {
    confirmedDshUserIds,
    confirmedDshAssistantIds,
    confirmedWebUserIds,
    confirmedWebAssistantIds,
    hasConfirmedDshIds: confirmedDshUserIds.size > 0 || confirmedDshAssistantIds.size > 0,
  };
}

function matchIdSet(d, userIds, assistantIds) {
  if (d.userMessageId && userIds.has(d.userMessageId)) {
    // The user message ID is stable across regenerations; assistant content
    // must also match confirmed assistant IDs when both sides carry them.
    if (assistantIds.size === 0) return true;
    if (!Array.isArray(d.assistantMessageIds) || d.assistantMessageIds.length === 0) return true;
    return d.assistantMessageIds.every((id) => assistantIds.has(id));
  }
  if (Array.isArray(d.assistantMessageIds) && d.assistantMessageIds.length > 0) {
    return d.assistantMessageIds.every((id) => assistantIds.has(id));
  }
  return false;
}

function isImportedWebTurn(d, ids) {
  if (!d) return false;
  // Synthetic websync_u_ user IDs always denote web-to-DSH imports.
  if (typeof d.userMessageId === 'string' && d.userMessageId.startsWith('websync_u_')) return true;
  // Prefer ledger origin/ID classification over the assistant ID prefix because
  // recovered DSH replies attach websync_a_* to the real local userMessageId.
  if (matchIdSet(d, ids.confirmedWebUserIds, ids.confirmedWebAssistantIds)) return true;
  if (matchIdSet(d, ids.confirmedDshUserIds, ids.confirmedDshAssistantIds)) return false;
  // Legacy fallback only for assistant-only records without a userMessageId.
  return !d.userMessageId
    && Array.isArray(d.assistantMessageIds)
    && d.assistantMessageIds.length > 0
    && d.assistantMessageIds.every((id) => id.startsWith('websync_a_'));
}

function computeNewDshTurns(normalizedDsh, canonicalEntries, prevWatermarkDsh, ledgerRevisions = []) {
  if (normalizedDsh.length === 0) return [];
  const ids = collectConfirmedDshIds(canonicalEntries, ledgerRevisions);
  const isConfirmedDsh = (d) => matchIdSet(d, ids.confirmedDshUserIds, ids.confirmedDshAssistantIds);
  const isImportedWeb = (d) => isImportedWebTurn(d, ids);
  const hasDshTurnIds = normalizedDsh.some((d) => Boolean(d.userMessageId || (d.assistantMessageIds && d.assistantMessageIds.length > 0)));

  let candidates;
  if (ids.hasConfirmedDshIds && hasDshTurnIds) {
    let anchorIdx = -1;
    for (let i = normalizedDsh.length - 1; i >= 0; i -= 1) {
      if (!isImportedWeb(normalizedDsh[i]) && isConfirmedDsh(normalizedDsh[i])) {
        anchorIdx = i;
        break;
      }
    }
    candidates = anchorIdx >= 0 ? normalizedDsh.slice(anchorIdx + 1) : normalizedDsh;
  } else if (normalizedDsh.length < prevWatermarkDsh) {
    // Compaction fallback when message IDs are unavailable: anchor on the latest content match.
    let anchorIdx = -1;
    for (let i = normalizedDsh.length - 1; i >= 0; i -= 1) {
      const d = normalizedDsh[i];
      if (isImportedWeb(d)) continue;
      const matched = canonicalEntries.some((e) => (
        e.userHash && e.assistantHash
        && (d.userHash === e.userHash || d.strippedUserHash === e.userHash)
        && d.assistantHash === e.assistantHash
      ));
      if (matched) {
        anchorIdx = i;
        break;
      }
    }
    candidates = anchorIdx >= 0 ? normalizedDsh.slice(anchorIdx + 1) : [];
  } else {
    candidates = normalizedDsh.slice(Math.min(prevWatermarkDsh, normalizedDsh.length));
  }

  return candidates.filter((d) => !isImportedWeb(d) && !isConfirmedDsh(d));
}

export function reconcileSyncLedger({ ledger = null, webTurns = [], dshTurns = [] } = {}) {
  const normLedger = normalizeLedger(ledger);
  const prevWatermark = normLedger.watermark;
  const { sorted: canonicalEntries, byIdx: entryByIdx } = buildCanonicalEntries(normLedger.entries);

  const normalizedWeb = (Array.isArray(webTurns) ? webTurns : [])
    .map((t, idx) => normalizeWebTurn(t, idx));
  const normalizedDsh = (Array.isArray(dshTurns) ? dshTurns : [])
    .map((t, idx) => normalizeDshTurn(t, idx))
    .filter((t) => t.userText || t.assistantText);

  const newDshTurns = computeNewDshTurns(normalizedDsh, canonicalEntries, prevWatermark.dshTurnCount, normLedger.revisions);

  const W = normalizedWeb.length;
  const M = canonicalEntries.length;
  const minRetainedIdx = M > 0 ? canonicalEntries[0].webTurnIdx : 0;
  const maxEntryIdx = M > 0 ? canonicalEntries[M - 1].webTurnIdx : -1;
  const lastLedgerIdx = M > 0 ? Math.max(prevWatermark.webTurnCount - 1, maxEntryIdx) : (prevWatermark.webTurnCount - 1);

  let gap = false;
  let incomplete = false;
  let blockedReason = null;
  let anchor = null;
  const revisions = [];
  let tailStartWebIdx = 0;
  let nextWebTurnIdx = prevWatermark.webTurnCount;

  const finalizeResult = ({ newWebTurns = [], safeWebTurnCount = prevWatermark.webTurnCount }) => {
    const historyEdited = revisions.length > 0;
    const blocked = Boolean(gap || historyEdited);
    const exposedNewWeb = blocked ? [] : newWebTurns;
    const effectiveWebTurnCount = blocked ? prevWatermark.webTurnCount : Math.max(prevWatermark.webTurnCount, safeWebTurnCount);
    const resolvedBlockedReason = gap
      ? (blockedReason || 'gap')
      : (historyEdited ? 'history_edited' : (incomplete ? 'incomplete' : null));

    const diverged = Boolean(exposedNewWeb.length > 0 && newDshTurns.length > 0);
    let status = 'in_sync';
    if (diverged) status = 'diverged';
    else if (exposedNewWeb.length > 0) status = 'web_ahead';
    else if (newDshTurns.length > 0) status = 'dsh_ahead';

    return {
      status,
      diverged,
      historyEdited,
      incomplete,
      revisions,
      gap,
      blocked,
      blockedReason: resolvedBlockedReason,
      anchor,
      newWebTurns: exposedNewWeb,
      newDshTurns,
      webTurnCount: effectiveWebTurnCount,
      dshTurnCount: normalizedDsh.length,
      watermark: { ...prevWatermark },
      divergence: diverged
        ? {
            webAheadCount: exposedNewWeb.length,
            dshAheadCount: newDshTurns.length,
            historyEdited,
          }
        : null,
    };
  };

  function inspectSlot(wp, targetIdx, { allowForkTruncation = false, remainingWeb = 0, remainingLedger = 0 } = {}) {
    const w = normalizedWeb[wp];
    const prevE = entryByIdx.get(targetIdx);
    if (!prevE) {
      if (targetIdx >= minRetainedIdx && targetIdx <= lastLedgerIdx) {
        gap = true;
        blockedReason = blockedReason || 'sparse_ledger_gap';
      }
      return 'missing_entry';
    }
    if (matchesVerifiedToolOnly(w, prevE)) {
      return 'exact';
    }
    if (w.empty || w.incomplete) {
      incomplete = true;
      blockedReason = blockedReason || 'incomplete_history';
      return 'incomplete';
    }
    const kind = classifyMatch(w, prevE);
    if (isExactMatchKind(kind)) {
      return 'exact';
    }
    if (kind === 'container_incomplete' || (!w.assistantText && prevE.assistantHash && compareUserToEntry(w, prevE).matched)) {
      incomplete = true;
      blockedReason = blockedReason || 'incomplete_history';
      return 'incomplete';
    }
    const userChanged = !compareUserToEntry(w, prevE).matched;
    const isFork = Boolean(
      (userChanged && (remainingLedger > 1 || remainingWeb > remainingLedger))
      || (kind === 'container_mismatch' && remainingLedger > 1),
    );
    const forkTruncatedTo = (allowForkTruncation && remainingWeb < remainingLedger)
      ? (targetIdx + 1)
      : null;
    const revision = buildRevisionRecord(targetIdx, prevE, w, {
      forked: isFork,
      forkTruncatedTo,
      normalizedDsh,
    });
    if (kind === 'container_assistant_edited' && precedesConfirmedImageReply(
      prevE, w, entryByIdx.get(targetIdx + 1), normalizedWeb[wp + 1], normalizedDsh,
    )) revision.toolReply = true;
    revisions.push(revision);
    return 'revision';
  }

  function inspectAlignedBoundaries(firstWi, firstTargetIdx, lastWi, lastTargetIdx) {
    // Prefix before first anchored slot
    for (let k = 1; k <= firstWi; k += 1) {
      const wp = firstWi - k;
      const targetIdx = firstTargetIdx - k;
      if (targetIdx < 0) {
        gap = true;
        blockedReason = blockedReason || 'head_mismatch';
        return false;
      }
      if (!entryByIdx.has(targetIdx)) {
        if (targetIdx >= minRetainedIdx) {
          gap = true;
          blockedReason = blockedReason || 'sparse_ledger_gap';
          return false;
        }
        // Outside ledger retention window: stop verifying head without false gap.
        break;
      }
      inspectSlot(wp, targetIdx);
    }

    // Suffix after last anchored slot up to lastLedgerIdx
    const remainingLedger = lastLedgerIdx - lastTargetIdx;
    const remainingWeb = (W - 1) - lastWi;
    const lastRev = revisions.find((r) => r.webTurnIdx === lastTargetIdx);
    if (remainingLedger > 0) {
      if (remainingWeb === 0) {
        if (lastRev && !incomplete) {
          lastRev.forked = true;
          lastRev.forkTruncatedTo = lastTargetIdx + 1;
          return true;
        }
        gap = true;
        blockedReason = blockedReason || 'tail_missing';
        return false;
      }
      let sawRevisionInTail = Boolean(lastRev);
      let forkStartIdx = lastRev ? lastTargetIdx : -1;
      for (let k = 1; k <= remainingLedger; k += 1) {
        const wp = lastWi + k;
        const targetIdx = lastTargetIdx + k;
        if (wp >= W) {
          if (sawRevisionInTail && forkStartIdx >= 0 && !incomplete) {
            // Branch truncated after an edited turn: annotate truncation point on the first fork revision.
            const forkRev = revisions.find((r) => r.webTurnIdx === forkStartIdx);
            if (forkRev) {
              forkRev.forked = true;
              forkRev.forkTruncatedTo = targetIdx;
            }
            return true;
          }
          gap = true;
          blockedReason = blockedReason || 'tail_missing';
          return false;
        }
        const outcome = inspectSlot(wp, targetIdx, {
          allowForkTruncation: false,
          remainingWeb: remainingWeb - k + 1,
          remainingLedger: remainingLedger - k + 1,
        });
        if (outcome === 'revision') {
          if (!sawRevisionInTail) {
            sawRevisionInTail = true;
            forkStartIdx = targetIdx;
          }
        } else if (outcome === 'exact' || outcome === 'incomplete' || outcome === 'missing_entry') {
          sawRevisionInTail = false;
          forkStartIdx = -1;
        }
      }
      tailStartWebIdx = lastWi + remainingLedger + 1;
      nextWebTurnIdx = lastLedgerIdx + 1;
      return true;
    }

    tailStartWebIdx = lastWi + 1;
    nextWebTurnIdx = lastLedgerIdx + 1;
    return true;
  }

  // Case 0: Empty web DOM
  if (W === 0) {
    if (prevWatermark.webTurnCount > 0 || M > 0) {
      gap = true;
      blockedReason = 'empty_web_dom';
    }
    return finalizeResult({ newWebTurns: [], safeWebTurnCount: prevWatermark.webTurnCount });
  }

  // Case A: Fresh ledger
  if (M === 0 && prevWatermark.webTurnCount === 0) {
    tailStartWebIdx = 0;
    nextWebTurnIdx = 0;
    anchor = null;
  } else if (M === 0 && prevWatermark.webTurnCount > 0) {
    // Case B: Legacy v1 ledger with watermark > 0 but no retained entries.
    // Anchor only if the DOM prefix strictly matches dshTurns[0..watermark-1] in order.
    let prefixMatched = W >= prevWatermark.webTurnCount && normalizedDsh.length >= prevWatermark.webTurnCount;
    if (prefixMatched) {
      for (let i = 0; i < prevWatermark.webTurnCount; i += 1) {
        const w = normalizedWeb[i];
        const d = normalizedDsh[i];
        if (w.empty || w.incomplete || !compareWebToDshTurn(w, d).matched) {
          prefixMatched = false;
          break;
        }
      }
    }
    if (!prefixMatched) {
      gap = true;
      blockedReason = 'unanchored_legacy_watermark';
      return finalizeResult({ newWebTurns: [], safeWebTurnCount: prevWatermark.webTurnCount });
    }
    anchor = {
      webIndex: prevWatermark.webTurnCount - 1,
      webTurnIdx: prevWatermark.webTurnCount - 1,
      mode: 'legacy_dsh_prefix',
      matchedCount: prevWatermark.webTurnCount,
    };
    tailStartWebIdx = prevWatermark.webTurnCount;
    nextWebTurnIdx = prevWatermark.webTurnCount;
  } else {
    // Case C: Normal ledger with retained entries.
    const { matches: cidMatches, reordered } = findContainerMatches(normalizedWeb, canonicalEntries);
    if (reordered) {
      gap = true;
      blockedReason = 'reordered_containers';
      return finalizeResult({ newWebTurns: [], safeWebTurnCount: prevWatermark.webTurnCount });
    }

    if (cidMatches.length > 0) {
      // Pass 1: Container-ID anchored alignment.
      for (let m = 0; m < cidMatches.length; m += 1) {
        const { wi, ei } = cidMatches[m];
        const entryIdx = canonicalEntries[ei].webTurnIdx;
        inspectSlot(wi, entryIdx);
        if (m > 0) {
          const prev = cidMatches[m - 1];
          const prevEntryIdx = canonicalEntries[prev.ei].webTurnIdx;
          const webStep = wi - prev.wi;
          const ledgerStep = entryIdx - prevEntryIdx;
          if (webStep !== ledgerStep) {
            gap = true;
            blockedReason = 'middle_gap';
            return finalizeResult({ newWebTurns: [], safeWebTurnCount: prevWatermark.webTurnCount });
          }
          for (let k = 1; k < webStep; k += 1) {
            inspectSlot(prev.wi + k, prevEntryIdx + k);
          }
        }
      }
      const first = cidMatches[0];
      const last = cidMatches[cidMatches.length - 1];
      const firstTargetIdx = canonicalEntries[first.ei].webTurnIdx;
      const lastTargetIdx = canonicalEntries[last.ei].webTurnIdx;
      anchor = {
        webIndex: last.wi,
        webTurnIdx: lastTargetIdx,
        mode: 'container',
        matchedCount: cidMatches.length,
      };
      inspectAlignedBoundaries(first.wi, firstTargetIdx, last.wi, lastTargetIdx);
    } else {
      // Pass 2: Contiguous exact-pair alignment (for entries/DOM without matching container IDs).
      const pairAnchor = findBestExactPairAnchor(normalizedWeb, canonicalEntries);
      if (pairAnchor) {
        const firstWi = pairAnchor.wi;
        const firstTargetIdx = canonicalEntries[pairAnchor.ei].webTurnIdx;
        const lastWi = pairAnchor.wi + pairAnchor.runLen - 1;
        const lastTargetIdx = firstTargetIdx + pairAnchor.runLen - 1;
        anchor = {
          webIndex: lastWi,
          webTurnIdx: lastTargetIdx,
          mode: 'pair',
          matchedCount: pairAnchor.runLen,
        };
        inspectAlignedBoundaries(firstWi, firstTargetIdx, lastWi, lastTargetIdx);
      } else {
        // No container match and no exact pair match.
        // Only treat as an in-place edit when lengths align exactly AND at least one side
        // lacks container IDs (legacy v1 / container-less DOM) OR user hashes match (regeneration).
        const allHaveDistinctCids = normalizedWeb.every((w) => Boolean(w.containerId))
          && canonicalEntries.every((e) => Boolean(e.containerId));
        const sameLengthAsEntries = W === M && (lastLedgerIdx - minRetainedIdx + 1) === M;
        const anyUserHashMatches = sameLengthAsEntries && normalizedWeb.some((w, idx) => (
          !w.empty && compareUserToEntry(w, canonicalEntries[idx]).matched
        ));
        if (sameLengthAsEntries && (!allHaveDistinctCids || anyUserHashMatches)) {
          anchor = {
            webIndex: W - 1,
            webTurnIdx: lastLedgerIdx,
            mode: 'positional',
            matchedCount: M,
          };
          for (let i = 0; i < M; i += 1) {
            inspectSlot(i, canonicalEntries[i].webTurnIdx);
          }
          tailStartWebIdx = W;
          nextWebTurnIdx = lastLedgerIdx + 1;
        } else {
          gap = true;
          blockedReason = 'no_anchor';
          return finalizeResult({ newWebTurns: [], safeWebTurnCount: prevWatermark.webTurnCount });
        }
      }
    }
  }

  // If history itself is incomplete or edited or has a gap, do not emit tail turns for auto-write.
  if (gap || revisions.length > 0 || incomplete) {
    return finalizeResult({ newWebTurns: [], safeWebTurnCount: prevWatermark.webTurnCount });
  }

  // Walk contiguous tail strictly in order; stop at the first empty or incomplete half-turn.
  const newWebTurns = [];
  let confirmedCount = 0;
  for (let i = tailStartWebIdx; i < W; i += 1) {
    const w = normalizedWeb[i];
    if (w.empty || w.incomplete) {
      incomplete = true;
      break;
    }
    const assignedIdx = nextWebTurnIdx + confirmedCount;
    newWebTurns.push(buildNewWebTurn(w, assignedIdx, {
      normalizedDsh,
      dshCursor: prevWatermark.dshTurnCount + confirmedCount,
    }));
    confirmedCount += 1;
  }

  return finalizeResult({
    newWebTurns,
    safeWebTurnCount: nextWebTurnIdx + confirmedCount,
  });
}
