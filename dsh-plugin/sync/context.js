// System prompt extraction (options.system + DSH 0.4 role='system' section folding),
// atomic logical turn grouping for cross-model sync, receipt-based incremental selection,
// and cumulative contextReceipt merging.

import {
  GEMINI_CDP_PROVIDER_ID,
  clipHeadTail,
  escapeAttr,
  escapeXmlTagContent,
  hashText,
  isWebSyncAssistantMessageId,
  isWebSyncUserMessageId,
  normalizeForHash,
  textBoundary,
} from './messages.js';

export const MAX_PROMPT_CHARS = 120000;
export const MAX_SYSTEM_CHARS = 24000;
export const MAX_SYNC_TURNS = 40;
export const MAX_SYNC_CHARS = 48000;
export const MAX_SYNC_ITEM_CHARS = 4000;
export const MAX_SYNC_CHECKPOINT_CHARS = 8000;

export const MAX_RECEIPT_MESSAGE_IDS = 500;
export const MAX_RECEIPT_PAIRS = 200;
export const MAX_RECEIPT_CONTEXT_HASHES = 300;
export const MAX_RECEIPT_PARTIALS = 32;
export const MAX_PARTIAL_CHUNKS = 4;
export const MAX_RUNTIME_ITEM_CHARS = 24000;
export const MAX_SYSTEM_SECTION_COUNT = 128;
const MAX_SYSTEM_SECTION_NAME_CHARS = 160;
const RESERVED_SYSTEM_SECTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidSystemSectionName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_SYSTEM_SECTION_NAME_CHARS) return false;
  if (/[\x00-\x1f\x7f\u2028\u2029]/.test(trimmed)) return false;
  if (RESERVED_SYSTEM_SECTION_KEYS.has(trimmed)) return false;
  return true;
}

function normalizeSystemSectionHashes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > MAX_SYSTEM_SECTION_COUNT) return null;
  const out = {};
  for (const [key, val] of entries) {
    if (!isValidSystemSectionName(key)) return null;
    const name = key.trim();
    if (Object.prototype.hasOwnProperty.call(out, name)) return null;
    const h = typeof val === 'string' ? val.trim() : '';
    if (!h || h.length > 64) return null;
    out[name] = h;
  }
  return out;
}

// Escaping can expand one character to five. Keep the rendered text and
// its receipt together when a smaller chunk is needed to fit the request.
export function fitRenderedSlice(min, max, render, fits) {
  let best;
  while (min <= max) {
    const cap = Math.floor((min + max) / 2);
    const trial = render(cap);
    if (fits(trial)) {
      best = trial;
      min = cap + 1;
    } else {
      max = cap - 1;
    }
  }
  return best;
}

function normalizePartialEntry(p) {
  if (!p || typeof p !== 'object') return null;
  const id = typeof p.id === 'string' ? p.id.trim() : '';
  const hash = typeof p.hash === 'string' ? p.hash.trim() : '';
  const total = Number.isInteger(p.total) && p.total > 0 ? p.total : 0;
  const next = Number.isInteger(p.next) && p.next >= 0 ? p.next : -1;
  const end = Number.isInteger(p.end) && p.end > 0 ? p.end : 0;
  const steps = Number.isInteger(p.steps) && p.steps > 0 ? p.steps : 1;
  if (!hash || !total || next < 0 || next >= end || end > total) return null;
  return {
    ...(id ? { id } : {}),
    hash,
    total,
    next,
    end,
    steps,
  };
}

function partialKeyOf(p) {
  if (!p) return '';
  return p.id ? `id:${p.id}` : `h:${p.hash}`;
}

function mergePartialEntries(prevList, nextList, { deliveredIds, deliveredCtxHashes, completedKeys } = {}) {
  const map = new Map();
  const add = (raw) => {
    const entry = normalizePartialEntry(raw);
    if (!entry) return;
    if (entry.id && deliveredIds && deliveredIds.has(entry.id)) return;
    if (!entry.id && deliveredCtxHashes && deliveredCtxHashes.has(entry.hash)) return;
    const key = partialKeyOf(entry);
    if (completedKeys && completedKeys.has(key)) return;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, entry);
    } else if (existing.hash === entry.hash && existing.total === entry.total) {
      // Monotonically advance offset when resuming the same oversized text.
      if (entry.next >= existing.next || entry.steps > existing.steps) {
        map.set(key, {
          ...existing,
          next: Math.max(existing.next, entry.next),
          end: Math.min(existing.end, entry.end),
          steps: Math.max(existing.steps, entry.steps),
        });
      }
    } else {
      // Content changed under the same ID: replace with newer partial state.
      map.set(key, entry);
    }
  };
  for (const p of Array.isArray(prevList) ? prevList : []) add(p);
  for (const p of Array.isArray(nextList) ? nextList : []) add(p);
  const out = [...map.values()].filter((e) => e.next < e.end);
  return out.length > MAX_RECEIPT_PARTIALS ? out.slice(out.length - MAX_RECEIPT_PARTIALS) : out;
}

/**
 * Compute the next slice to emit for an oversized text using bounded range state
 * (`{ id?, hash, total, next, end, steps }`) without ever persisting raw text.
 */
export function computePartialDeliverySlice(text, cap, prevPartial = null, {
  id = '',
  hash = '',
  maxChunks = MAX_PARTIAL_CHUNKS,
} = {}) {
  const raw = String(text || '').trim();
  const total = raw.length;
  if (!raw || cap <= 0 || total === 0) {
    return { text: '', clipped: false, isContinuation: false, isComplete: false, nextPartial: null, exhausted: false };
  }
  const effectiveHash = hash || hashText(normalizeForHash(raw));
  const hasMatchingPartial = Boolean(
    prevPartial
    && typeof prevPartial === 'object'
    && prevPartial.hash === effectiveHash
    && prevPartial.total === total
    && Number.isInteger(prevPartial.next)
    && Number.isInteger(prevPartial.end)
    && prevPartial.next >= 0
    && prevPartial.next < prevPartial.end
    && prevPartial.end <= total,
  );
  if (hasMatchingPartial) {
    const steps = Number.isInteger(prevPartial.steps) && prevPartial.steps > 0 ? prevPartial.steps : 1;
    const chunkEnd = textBoundary(raw, Math.min(prevPartial.end, prevPartial.next + cap));
    const chunk = raw.slice(prevPartial.next, chunkEnd);
    if (chunkEnd >= prevPartial.end) {
      return {
        text: chunk,
        clipped: false,
        isContinuation: true,
        isComplete: true,
        nextPartial: null,
        exhausted: false,
      };
    }
    if (steps + 1 >= maxChunks) {
      return {
        text: chunk,
        clipped: true,
        isContinuation: true,
        isComplete: false,
        nextPartial: null,
        exhausted: true,
      };
    }
    return {
      text: chunk,
      clipped: true,
      isContinuation: true,
      isComplete: false,
      nextPartial: {
        ...(id ? { id } : {}),
        hash: effectiveHash,
        total,
        next: chunkEnd,
        end: prevPartial.end,
        steps: steps + 1,
      },
      exhausted: false,
    };
  }
  if (total <= cap) {
    return { text: raw, clipped: false, isContinuation: false, isComplete: true, nextPartial: null, exhausted: false };
  }
  // First pass: emit head + tail immediately so both context start and conclusion are visible.
  const headLen = textBoundary(raw, Math.floor(cap * 0.65));
  const markerReserve = 48;
  const tailLen = Math.max(0, cap - headLen - markerReserve);
  const tailStart = textBoundary(raw, total - tailLen);
  if (tailStart <= headLen) {
    return { text: raw, clipped: false, isContinuation: false, isComplete: true, nextPartial: null, exhausted: false };
  }
  const head = raw.slice(0, headLen);
  const tail = raw.slice(tailStart);
  return {
    text: `${head}\n\n...[truncated: ${total} chars total]...\n\n${tail}`,
    clipped: true,
    isContinuation: false,
    isComplete: false,
    nextPartial: {
      ...(id ? { id } : {}),
      hash: effectiveHash,
      total,
      next: headLen,
      end: tailStart,
      steps: 1,
    },
    exhausted: false,
  };
}

// These short references are display-only. Receipts always match full digests.
export function fragmentAttrs(hash, id, slice, cursor) {
  if (!slice?.isContinuation && !slice?.nextPartial) return '';
  const ref = Number.parseInt(hashText(JSON.stringify([id || '', hash])).slice(0, 10), 16).toString(36);
  const part = slice.isContinuation ? cursor.steps + 1 : 1;
  return ` ref="${ref}" part="${part}"${slice.exhausted ? ' incomplete="true"' : ''}`;
}

export function fragmentBody(raw, slice) {
  const gap = !slice.isContinuation && slice.nextPartial;
  return gap ? `${escapeXmlTagContent(raw.slice(0, gap.next))}<gap/>${escapeXmlTagContent(raw.slice(gap.end))}`
    : escapeXmlTagContent(slice.text);
}

function readSystemMessageText(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function getSystemContentAt(msg, index) {
  if (typeof msg.content === 'string') return index === 0 ? msg.content : null;
  const block = Array.isArray(msg.content) && msg.content[index];
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : null;
}

/**
 * Extract the effective system prompt from both one-shot `options.system` and
 * DSH 0.4.0-rc.1 loop-built `role: 'system'` messages (supporting `source.sections`,
 * `source.reset`, `source.complete`, and legacy whole-prompt messages).
 *
 * Returns `{ text, hash, consumedRawIndices, source }` where `consumedRawIndices`
 * lists message indexes folded into the system slot so they are never duplicated in
 * `<dsh-history>`.
 */
export function extractEffectiveSystemPrompt({ system = '', messages = [] } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const consumedRawIndices = new Set();
  const sectionMap = new Map();
  let wholePromptText = '';
  let hasStructuredSections = false;
  let seenNonSystem = false;

  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role !== 'system') {
      if (m.role === 'user' || m.role === 'assistant' || m.role === 'tool') {
        seenNonSystem = true;
      }
      continue;
    }

    const src = m.source && typeof m.source === 'object' ? m.source : null;
    const isSystemPromptSource = Boolean(src && src.kind === 'system-prompt');
    const hasSections = Boolean(isSystemPromptSource && Array.isArray(src.sections));
    const isLeading = !seenNonSystem;

    // Ad-hoc mid-conversation system message without `system-prompt` attribution stays
    // in conversation history as context rather than replacing the effective system prompt.
    if (!isSystemPromptSource && !isLeading) continue;

    consumedRawIndices.add(i);

    if (hasSections) {
      hasStructuredSections = true;
      if (src.reset === true || src.complete === true) {
        sectionMap.clear();
        wholePromptText = '';
      }
      if (!src.reset && src.sections.length === 0) continue;
      for (const sec of src.sections) {
        if (!sec || typeof sec !== 'object' || typeof sec.name !== 'string') continue;
        const name = sec.name.trim();
        if (sec.state === 'retired') {
          sectionMap.delete(name);
        } else if (sec.state === 'active' && Number.isInteger(sec.contentIndex)) {
          const text = getSystemContentAt(m, sec.contentIndex);
          if (text === null) continue;
          sectionMap.set(name, {
            name,
            order: Number.isFinite(sec.order) ? sec.order : 0,
            text,
          });
        }
      }
    } else {
      const msgText = readSystemMessageText(m);
      if (src && src.reset === true) {
        sectionMap.clear();
        hasStructuredSections = false;
        wholePromptText = msgText;
      } else if (msgText) {
        if (isSystemPromptSource) {
          // Per dsh-system-prompt/projection.ts: a system-prompt message without
          // `source.sections` carries a whole prompt that supersedes earlier state.
          sectionMap.clear();
          hasStructuredSections = false;
          wholePromptText = msgText;
        } else {
          // Leading sourceless system messages concatenate cleanly.
          wholePromptText = [wholePromptText, msgText].filter(Boolean).join('\n\n');
        }
      } else if (isSystemPromptSource) {
        sectionMap.clear();
        hasStructuredSections = false;
        wholePromptText = '';
      }
    }
  }

  let messagesSystem = '';
  const structuredSections = [];
  let structuredValid = Boolean(hasStructuredSections && !wholePromptText.trim());
  let sectionHashes = structuredValid ? {} : null;
  if (hasStructuredSections && sectionMap.size > 0) {
    const ordered = [...sectionMap.values()].sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
    });
    messagesSystem = [wholePromptText.trim(), ...ordered.map(s => s.text.trim())]
      .filter(Boolean)
      .join('\n\n');
    if (structuredValid) {
      for (const s of ordered) {
        const trimmedText = String(s.text || '').trim();
        if (!trimmedText) continue;
        if (!isValidSystemSectionName(s.name)) {
          structuredValid = false;
          break;
        }
        const cleanName = s.name.trim();
        if (Object.prototype.hasOwnProperty.call(sectionHashes, cleanName)) {
          structuredValid = false;
          break;
        }
        const secHash = hashText(trimmedText);
        structuredSections.push({
          name: cleanName,
          order: s.order,
          text: trimmedText,
          hash: secHash,
        });
        sectionHashes[cleanName] = secHash;
        if (structuredSections.length > MAX_SYSTEM_SECTION_COUNT) {
          structuredValid = false;
          break;
        }
      }
      if (!structuredValid) {
        structuredSections.length = 0;
        sectionHashes = null;
      }
    }
  } else {
    messagesSystem = wholePromptText.trim();
  }

  // Some callers supply the identical prompt via both API surfaces. Only
  // collapse an exact match, never substrings or whitespace-normalized code.
  const supplied = typeof system === 'string' ? system.trim() : '';
  const explicitSystem = supplied === messagesSystem ? '' : supplied;
  const explicitSystemHash = explicitSystem ? hashText(explicitSystem) : '';
  const combined = [explicitSystem, messagesSystem].filter(Boolean).join('\n\n').trim();
  const source = supplied && messagesSystem
    ? 'options+messages'
    : (explicitSystem ? 'options' : (messagesSystem ? 'messages' : 'none'));

  return {
    text: combined,
    hash: hashText(combined),
    consumedRawIndices,
    source,
    systemMessageCount: consumedRawIndices.size,
    hasStructuredSections: structuredValid,
    sections: structuredValid ? structuredSections : [],
    sectionHashes: structuredValid ? sectionHashes : null,
    explicitSystem,
    explicitSystemHash,
  };
}

// Cursors address prose, never serialized XML. An empty operation occupies one
// indivisible slot so a remove-only patch is also a deliverable payload.
function makePayload(parts, mode, systemHash) {
  const payloadText = parts.map(p => p.text || '\uFFFC').join('');
  const xml = renderSystemRange(parts, 0, payloadText.length);
  return { parts, payloadText, payloadHash: hashText(`${mode}:${systemHash}:${xml}`), xml };
}

function renderSystemRange(parts, from, to, gap = null) {
  const lines = [];
  let pos = 0;
  let marked = false;
  for (const { tag, name, text } of parts) {
    const start = pos;
    pos += text?.length || 1;
    if (pos <= from || start >= to) continue;
    if (gap && !marked && start >= gap.next) {
      lines.push('<gap/>');
      marked = true;
    }
    if (gap && start >= gap.next && pos <= gap.end) continue;
    if (!text) {
      lines.push(tag === 'remove' ? `<remove name="${escapeAttr(name)}"/>` : '<clear/>');
      continue;
    }
    const cut = (a, b) => escapeXmlTagContent(text.slice(Math.max(0, a - start), Math.min(text.length, b - start)));
    let body;
    if (gap && start < gap.next && pos > gap.next) {
      body = cut(start, gap.next) + '<gap/>' + (pos > gap.end ? cut(gap.end, pos) : '');
      marked = true;
    } else {
      body = cut(gap && start < gap.end && pos > gap.end ? gap.end : from, to);
    }
    lines.push(tag ? `<${tag} name="${escapeAttr(name)}">${body}</${tag}>` : body);
  }
  return lines.join('\n');
}

export function renderSystemSlice(plan, slice, cursor) {
  if (slice.isContinuation) return renderSystemRange(plan.parts, cursor.next, cursor.next + slice.text.length);
  if (!slice.nextPartial) return plan.xml;
  return renderSystemRange(plan.parts, 0, plan.payloadText.length, slice.nextPartial);
}

function deltaParts({ added = [], updated = [], retired = [] }) {
  const active = [...updated, ...added].sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return [
    ...retired.map(name => ({ tag: 'remove', name })),
    ...active.map(({ name, text }) => ({ tag: 'set', name, text })),
  ];
}

export function formatSystemContextDelta(changes = {}) {
  return renderSystemRange(deltaParts(changes), 0, Infinity);
}

/**
 * Decide whether `<dsh-system>` should be omitted, sent as a full
 * prompt, or sent as a section-level incremental delta. Always falls back to
 * full delivery when baseline metadata is missing, incompatible, or larger
 * than the full prompt itself.
 */
export function planSystemContextDelivery(effectiveSystem, confirmedState, { isFirstBoundMessage = false } = {}) {
  const normalizedSystem = String((effectiveSystem && effectiveSystem.text) || '');
  const computedSystemHash = String((effectiveSystem && effectiveSystem.hash) || '');
  const hasStructured = Boolean(effectiveSystem && effectiveSystem.hasStructuredSections && effectiveSystem.sectionHashes);
  const currSections = hasStructured && Array.isArray(effectiveSystem.sections) ? effectiveSystem.sections : [];
  const currSectionHashes = hasStructured ? effectiveSystem.sectionHashes : null;
  const currExplicitHash = String((effectiveSystem && effectiveSystem.explicitSystemHash) || '');

  const lastSystemHash = String((confirmedState && confirmedState.lastSystemHash) || '');
  const lastSystemClippedHash = String((confirmedState && confirmedState.lastSystemClippedHash) || '');
  const lastSystemSectionHashes = (confirmedState && confirmedState.lastSystemSectionHashes) || null;
  const lastSystemExplicitHash = String((confirmedState && confirmedState.lastSystemExplicitHash) || '');
  const resendAfterFork = Boolean(confirmedState && confirmedState.resendAfterFork);

  const none = {
    shouldInclude: false, strategy: 'none', alreadyDeliveredFull: false, alreadyDeliveredClipped: false,
    payloadText: '', payloadHash: '', targetSectionHashes: currSectionHashes, targetExplicitHash: currExplicitHash,
    backfillSectionHashes: null, backfillExplicitHash: '',
  };
  const fresh = isFirstBoundMessage || resendAfterFork;
  const partial = fresh ? null : confirmedState?.lastSystemPartial;
  const interrupted = !fresh && Boolean(partial || lastSystemClippedHash);
  const previousNames = Object.keys(lastSystemSectionHashes || {});
  const currentNames = currSections.map(s => s.name);
  const projectedKeys = Object.keys(currSectionHashes || {});
  const sameLayout = !lastSystemSectionHashes || !currSectionHashes || (
    currExplicitHash === lastSystemExplicitHash && previousNames.length === currentNames.length
    && previousNames.every((name, i) => name === projectedKeys[i]
      && lastSystemSectionHashes[name] === currSectionHashes[name]));
  // No input is distinct from an explicit instruction to retire all sections.
  if (!normalizedSystem && !hasStructured) return none;
  if (!fresh && !interrupted && computedSystemHash === lastSystemHash && sameLayout
    && (computedSystemHash || lastSystemSectionHashes)) {
    return { ...none, alreadyDeliveredFull: true,
      backfillSectionHashes: currSectionHashes, backfillExplicitHash: currExplicitHash };
  }
  if (!fresh && computedSystemHash && computedSystemHash === lastSystemClippedHash) {
    return { ...none, alreadyDeliveredClipped: true };
  }

  const fullParts = hasStructured && currSections.length
    ? [...(effectiveSystem.explicitSystem ? [{ text: effectiveSystem.explicitSystem }] : []),
        ...currSections.map(({ name, text }) => ({ tag: 'section', name, text }))]
    : [normalizedSystem ? { text: normalizedSystem } : { tag: 'clear' }];
  if (!normalizedSystem && (fresh || (!lastSystemHash && !interrupted))) return none;
  const full = { ...none, shouldInclude: true, strategy: 'full', ...makePayload(fullParts, 'full', computedSystemHash) };
  if (fresh) return full;
  if (partial?.hash === full.payloadHash) return full;

  // Attempt incremental section delta when both previous and current states
  // are structured, caller explicit system did not change, and no fork reset occurred.
  if (
    currSectionHashes !== null
    && lastSystemSectionHashes !== null
    && (previousNames.length > 0 || currExplicitHash)
    && currExplicitHash === lastSystemExplicitHash
  ) {
    // Receipt keys preserve projection order except for integer-like JS keys.
    // A reordered instruction may change priority even if its text is identical.
    const common = previousNames.filter(name => Object.hasOwn(currSectionHashes, name));
    const shared = currentNames.filter(name => Object.hasOwn(lastSystemSectionHashes, name));
    if (common.some((name, i) => name !== shared[i] || /^\d+$/.test(name))) return full;
    const added = [];
    const updated = [];
    const unchanged = [];
    for (const sec of currSections) {
      if (!Object.prototype.hasOwnProperty.call(lastSystemSectionHashes, sec.name)) {
        added.push(sec);
      } else if (lastSystemSectionHashes[sec.name] !== sec.hash) {
        updated.push(sec);
      } else {
        unchanged.push(sec);
      }
    }
    const retired = previousNames
      .filter((name) => !Object.prototype.hasOwnProperty.call(currSectionHashes, name))
      .sort();

    const hasSectionChanges = added.length > 0 || updated.length > 0 || retired.length > 0;
    const allRetiredOnly = unchanged.length === 0 && added.length === 0 && updated.length === 0 && retired.length > 0;
    if (hasSectionChanges && (unchanged.length > 0 || allRetiredOnly || currExplicitHash)) {
      const delta = makePayload(deltaParts({ added, updated, retired }), 'patch', computedSystemHash);
      if (allRetiredOnly || delta.xml.length < full.xml.length) {
        // An interrupted update may already have replaced text on the page.
        // A different delta against the old baseline would miss the rollback.
        if (!interrupted || partial?.hash === delta.payloadHash) {
          return { ...none, shouldInclude: true, strategy: 'delta', ...delta };
        }
      }
    }
  }

  return full;
}

function uniqueBounded(arr, limit) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(arr) ? arr : []) {
    const v = String(raw || '').trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out.length > limit ? out.slice(out.length - limit) : out;
}

function uniquePairsBounded(arr, limit) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(arr) ? arr : []) {
    if (!p || typeof p !== 'object') continue;
    const userHash = String(p.userHash || '').trim();
    const assistantHash = String(p.assistantHash || '').trim();
    if (!userHash || !assistantHash) continue;
    const key = `${userHash}:${assistantHash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      userHash,
      assistantHash,
      ...(p.userMessageId ? { userMessageId: String(p.userMessageId) } : {}),
      ...(Array.isArray(p.assistantMessageIds) && p.assistantMessageIds.length > 0
        ? { assistantMessageIds: p.assistantMessageIds.map(String).filter(Boolean) }
        : {}),
    });
  }
  return out.length > limit ? out.slice(out.length - limit) : out;
}

/**
 * Read known confirmed message IDs, complete Q&A pair hashes, and context hashes
 * from `binding.contextReceipt` (V2 primary truth) and `binding.syncLedger` (legacy fallback).
 */
export function readConfirmedContextState(binding) {
  const receipt = (binding && binding.contextReceipt && typeof binding.contextReceipt === 'object')
    ? binding.contextReceipt
    : null;
  const hasReceipt = Boolean(receipt && receipt.version >= 2);
  const confirmedMessageIds = new Set();
  const confirmedPairHashes = new Set();
  const confirmedContextHashes = new Set();
  const clippedMessageIds = new Set();
  const clippedPairHashes = new Set();
  const clippedContextHashes = new Set();
  const summaryMessageIds = new Set();
  const clippedSummaryMessageIds = new Set();
  const partialInjectionsByKey = new Map();
  const dshLedgerMessageIds = new Set();
  const legacyUserHashes = new Set();
  const legacyAssistantHashes = new Set();

  if (receipt) {
    const msgIds = [
      ...(Array.isArray(receipt.mergedDeliveredMessageIds) ? receipt.mergedDeliveredMessageIds : []),
      ...(Array.isArray(receipt.includedMessageIds) ? receipt.includedMessageIds : []),
    ];
    for (const id of msgIds) {
      const s = String(id || '').trim();
      if (s) confirmedMessageIds.add(s);
    }
    const pairs = [
      ...(Array.isArray(receipt.mergedDeliveredPairs) ? receipt.mergedDeliveredPairs : []),
      ...(Array.isArray(receipt.deliveredPairs) ? receipt.deliveredPairs : []),
    ];
    for (const p of pairs) {
      if (p && p.userHash && p.assistantHash) {
        confirmedPairHashes.add(`${p.userHash}:${p.assistantHash}`);
      }
      if (p && p.userMessageId) confirmedMessageIds.add(String(p.userMessageId));
      if (p && Array.isArray(p.assistantMessageIds)) {
        for (const aid of p.assistantMessageIds) {
          if (aid) confirmedMessageIds.add(String(aid));
        }
      }
    }
    const ctxHashes = [
      ...(Array.isArray(receipt.mergedDeliveredContextHashes) ? receipt.mergedDeliveredContextHashes : []),
      ...(Array.isArray(receipt.deliveredContextHashes) ? receipt.deliveredContextHashes : []),
    ];
    for (const h of ctxHashes) {
      const s = String(h || '').trim();
      if (s) confirmedContextHashes.add(s);
    }

    const cIds = [
      ...(Array.isArray(receipt.mergedClippedMessageIds) ? receipt.mergedClippedMessageIds : []),
      ...(Array.isArray(receipt.clippedSyncMessageIds) ? receipt.clippedSyncMessageIds : []),
      ...(Array.isArray(receipt.clippedInjectionMessageIds) ? receipt.clippedInjectionMessageIds : []),
    ];
    for (const id of cIds) {
      const s = String(id || '').trim();
      if (s && !confirmedMessageIds.has(s)) clippedMessageIds.add(s);
    }
    const cPairs = [
      ...(Array.isArray(receipt.mergedClippedPairs) ? receipt.mergedClippedPairs : []),
      ...(Array.isArray(receipt.clippedPairs) ? receipt.clippedPairs : []),
    ];
    for (const p of cPairs) {
      if (p && p.userHash && p.assistantHash) {
        const key = `${p.userHash}:${p.assistantHash}`;
        if (!confirmedPairHashes.has(key)) clippedPairHashes.add(key);
      }
    }
    const cCtxHashes = [
      ...(Array.isArray(receipt.mergedClippedContextHashes) ? receipt.mergedClippedContextHashes : []),
      ...(Array.isArray(receipt.clippedContextHashes) ? receipt.clippedContextHashes : []),
    ];
    for (const h of cCtxHashes) {
      const s = String(h || '').trim();
      if (s && !confirmedContextHashes.has(s)) clippedContextHashes.add(s);
    }
    const sIds = [
      ...(Array.isArray(receipt.mergedSummaryMessageIds) ? receipt.mergedSummaryMessageIds : []),
      ...(Array.isArray(receipt.summaryMessageIds) ? receipt.summaryMessageIds : []),
    ];
    for (const id of sIds) {
      const s = String(id || '').trim();
      if (s) summaryMessageIds.add(s);
    }
    const csIds = [
      ...(Array.isArray(receipt.mergedClippedSummaryMessageIds) ? receipt.mergedClippedSummaryMessageIds : []),
      ...(Array.isArray(receipt.clippedSummaryMessageIds) ? receipt.clippedSummaryMessageIds : []),
    ];
    for (const id of csIds) {
      const s = String(id || '').trim();
      if (s && !summaryMessageIds.has(s)) clippedSummaryMessageIds.add(s);
    }
    if (Array.isArray(receipt.partialInjections)) {
      for (const raw of receipt.partialInjections) {
        const entry = normalizePartialEntry(raw);
        if (!entry) continue;
        if (entry.id && confirmedMessageIds.has(entry.id)) continue;
        if (!entry.id && confirmedContextHashes.has(entry.hash)) continue;
        partialInjectionsByKey.set(partialKeyOf(entry), entry);
      }
    }
  }

  if (binding && binding.syncLedger && Array.isArray(binding.syncLedger.entries)) {
    for (const e of binding.syncLedger.entries) {
      if (!e || typeof e !== 'object') continue;
      if (e.userHash && e.assistantHash) {
        confirmedPairHashes.add(`${e.userHash}:${e.assistantHash}`);
      }
      if (e.userHash) legacyUserHashes.add(e.userHash);
      if (e.assistantHash) legacyAssistantHashes.add(e.assistantHash);
      // An injection-only delivery may use the notification ID to locate its
      // physical question even when the page has received just the first chunk.
      if (e.userMessageId && !partialInjectionsByKey.has(`id:${e.userMessageId}`) && !clippedMessageIds.has(e.userMessageId)) {
        confirmedMessageIds.add(String(e.userMessageId));
      }
      if (e.priorUserMessageId) confirmedMessageIds.add(String(e.priorUserMessageId));
      for (const id of e.priorAssistantMessageIds || []) if (id) confirmedMessageIds.add(String(id));
      if (Array.isArray(e.assistantMessageIds)) {
        for (const aid of e.assistantMessageIds) {
          if (aid) confirmedMessageIds.add(String(aid));
        }
      }
      // Track message IDs associated with DSH-origin ledger entries so recovered
      // `websync_a_*` assistant replies are never misclassified as web imports.
      if (e.origin === 'dsh') {
        if (e.userMessageId) dshLedgerMessageIds.add(String(e.userMessageId));
        if (Array.isArray(e.assistantMessageIds)) {
          for (const aid of e.assistantMessageIds) {
            if (aid) dshLedgerMessageIds.add(String(aid));
          }
        }
      }
      const priorIsWeb = e.previousOrigin === 'web'
        || (typeof e.priorUserMessageId === 'string' && isWebSyncUserMessageId(e.priorUserMessageId));
      if (!priorIsWeb) {
        if (e.priorUserMessageId) dshLedgerMessageIds.add(String(e.priorUserMessageId));
        for (const pid of e.priorAssistantMessageIds || []) {
          if (pid) dshLedgerMessageIds.add(String(pid));
        }
      }
    }
  }

  // An explicit empty hash in a current receipt also covers a fork whose
  // first prompt had no room for instructions. Never revive the old branch.
  const hasSystemHash = typeof receipt?.systemHash === 'string' && (hasReceipt || receipt.systemHash
    || receipt.systemFullConfirmed || (receipt.systemSectionHashes && !Object.keys(receipt.systemSectionHashes).length));
  const legacySystemHash = typeof binding?.lastSystemHash === 'string' ? binding.lastSystemHash : '';
  const lastSystemHash = binding?.resendAfterFork ? '' : (hasSystemHash ? receipt.systemHash : legacySystemHash);
  const lastSystemClippedHash = (receipt && typeof receipt.systemClippedHash === 'string')
    ? receipt.systemClippedHash
    : '';
  const lastSystemPendingHash = (receipt && typeof receipt.systemPendingHash === 'string')
    ? receipt.systemPendingHash
    : '';
  const lastSystemSentChars = (receipt && Number.isInteger(receipt.systemSentChars) && receipt.systemSentChars >= 0)
    ? receipt.systemSentChars
    : 0;
  const lastSystemPartial = (receipt && receipt.systemPartial)
    ? normalizePartialEntry({ ...receipt.systemPartial, id: '' })
    : null;
  const rawExplicitHash = (receipt && typeof receipt.systemExplicitHash === 'string')
    ? receipt.systemExplicitHash.trim()
    : '';
  const rawSectionHashes = (receipt && receipt.systemSectionHashes !== undefined)
    ? normalizeSystemSectionHashes(receipt.systemSectionHashes)
    : null;
  const sectionHashesConsistent = Boolean(
    rawSectionHashes
    && (lastSystemHash
      ? (Object.keys(rawSectionHashes).length > 0 || Boolean(rawExplicitHash))
      : (Object.keys(rawSectionHashes).length === 0 && !rawExplicitHash)),
  );
  const lastSystemSectionHashes = sectionHashesConsistent ? rawSectionHashes : null;
  const lastSystemExplicitHash = sectionHashesConsistent ? rawExplicitHash : '';

  return {
    receipt,
    hasReceipt,
    confirmedMessageIds,
    confirmedPairHashes,
    confirmedContextHashes,
    clippedMessageIds,
    clippedPairHashes,
    clippedContextHashes,
    summaryMessageIds,
    clippedSummaryMessageIds,
    partialInjectionsByKey,
    dshLedgerMessageIds,
    legacyUserHashes,
    legacyAssistantHashes,
    lastSystemHash,
    lastSystemClippedHash,
    lastSystemPendingHash,
    lastSystemSentChars,
    lastSystemPartial,
    lastSystemSectionHashes,
    lastSystemExplicitHash,
    lastAnchorMessageId: (receipt && typeof receipt.lastAnchorMessageId === 'string')
      ? receipt.lastAnchorMessageId
      : '',
    resendAfterFork: Boolean(binding && binding.resendAfterFork === true),
  };
}

/**
 * Determine whether a non-human context/injection item was already confirmed delivered
 * in FULL in the current bound conversation. Prefers stable message ID when present;
 * falls back to content hash only when the item has no message ID.
 */
export function isInjectionItemConfirmed(item, state) {
  if (getItemPartialState(item, state)) return false;
  if (!item || !state || item.isHumanUser) return false;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (id) return state.confirmedMessageIds.has(id);
  const h = item.hash || item.contentHash || hashText(normalizeForHash(item.text));
  return Boolean(h && state.confirmedContextHashes.has(h));
}

export function getItemPartialState(item, state) {
  if (!item || !state || !state.partialInjectionsByKey || state.partialInjectionsByKey.size === 0) return null;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (id) {
    return state.partialInjectionsByKey.get(`id:${id}`) || null;
  }
  const h = item.hash || item.contentHash || hashText(normalizeForHash(item.plainText || item.text));
  if (h) {
    return state.partialInjectionsByKey.get(`h:${h}`) || null;
  }
  return null;
}

/**
 * Determine whether a non-human context/injection item was already delivered as a
 * bounded clipped excerpt (NOT full confirmation, and NOT actively awaiting a
 * middle-segment continuation).
 */
export function isInjectionItemClipped(item, state) {
  if (!item || !state || item.isHumanUser) return false;
  if (getItemPartialState(item, state)) return false;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (id) return Boolean(state.clippedMessageIds && state.clippedMessageIds.has(id));
  const h = item.hash || item.contentHash || hashText(normalizeForHash(item.plainText || item.text));
  return Boolean(h && state.clippedContextHashes && state.clippedContextHashes.has(h));
}

/**
 * True if a non-human item was already delivered either in full or as an excerpt
 * at its full item cap (prevents infinite resend of oversized items).
 */
export function isInjectionItemHandled(item, state) {
  return isInjectionItemConfirmed(item, state) || isInjectionItemClipped(item, state);
}

function getDeliverableText(m) {
  if (!m || typeof m !== 'object') return '';
  if (m.role === 'tool') return '';
  if (m.role === 'assistant' || m.role === 'user') {
    const raw = typeof m.plainText === 'string' ? m.plainText : m.text;
    return typeof raw === 'string' ? raw : '';
  }
  return typeof m.text === 'string' ? m.text : '';
}

function isMessageIdConfirmedOrClipped(id, state, { acceptClipped = false } = {}) {
  if (!id || !state) return false;
  if (state.confirmedMessageIds.has(id)) return true;
  if (acceptClipped && state.clippedMessageIds && state.clippedMessageIds.has(id)) return true;
  return false;
}

function areGroupExtrasConfirmed(group, state, { acceptClipped = false } = {}) {
  if (!group || !Array.isArray(group.extraMessages) || group.extraMessages.length === 0) {
    return true;
  }
  return group.extraMessages.every((m) => (
    acceptClipped ? isInjectionItemHandled(m, state) : isInjectionItemConfirmed(m, state)
  ));
}

/**
 * Group prior syncable messages into atomic logical sync units so filtering,
 * compaction recovery, and budget trimming never orphan a user question or split a Q&A pair.
 *
 * Group kinds:
 * - `'qa'`: a genuine human user message together with any subsequent assistant/tool/context
 *   messages belonging to that turn (until the next genuine human user message).
 * - `'context'`: standalone developer / system / active notice / compaction checkpoint item.
 * - `'assistant_only'`: orphan assistant message before the first human user message.
 */
export function groupMessagesIntoLogicalTurns(priorTurns, {
  consumedSystemIndices = null,
  dshLedgerMessageIds = null,
} = {}) {
  const groups = [];
  let current = null;

  const finalize = (g) => {
    if (!g || g.messages.length === 0) return;
    // Separate actually deliverable prose/context from non-deliverable entries
    // (tool results, tool-call-only assistant steps, attachment-only empty prose)
    // so confirmation, anchoring, pair receipts, and omitted-ID tracking always
    // match what `<dsh-history>` can actually transmit.
    const deliverableMessages = g.messages.filter((m) => Boolean(getDeliverableText(m)));
    const extraMessages = deliverableMessages.filter(
      (m) => !(m.role === 'user' && m.isHumanUser) && m.role !== 'assistant',
    );
    const conversationalMessages = deliverableMessages.filter(
      (m) => (m.role === 'user' && m.isHumanUser) || m.role === 'assistant',
    );

    const ids = deliverableMessages.map((m) => m.id).filter(Boolean);
    const conversationalIds = conversationalMessages.map((m) => m.id).filter(Boolean);
    const userMsg = g.messages.find((m) => m.role === 'user' && m.isHumanUser) || null;
    const assistantMsgs = g.messages.filter((m) => m.role === 'assistant');
    const deliverableUserMsg = deliverableMessages.find((m) => m.role === 'user' && m.isHumanUser) || null;
    const deliverableAssistantMsgs = deliverableMessages.filter((m) => m.role === 'assistant');
    const hasGeminiAssistant = deliverableAssistantMsgs.some(
      (m) => m.provider === GEMINI_CDP_PROVIDER_ID,
    );
    const hasAssistant = deliverableAssistantMsgs.length > 0;
    const nonGeminiAssistantMsgs = deliverableAssistantMsgs.filter(
      (m) => m.provider !== GEMINI_CDP_PROVIDER_ID,
    );
    // Do NOT treat a recovered reply (`websync_a_*`) as a web import when it is
    // paired with a local DSH user message or linked to an `origin: 'dsh'` ledger entry.
    const hasLocalUser = Boolean(userMsg && !isWebSyncUserMessageId(userMsg.id));
    const hasDshLedgerLink = Boolean(
      dshLedgerMessageIds && dshLedgerMessageIds.size > 0
      && g.messages.some((m) => m.id && dshLedgerMessageIds.has(m.id)),
    );
    const isWebSync = Boolean(
      (userMsg && isWebSyncUserMessageId(userMsg.id))
      || (
        !hasLocalUser
        && !hasDshLedgerLink
        && assistantMsgs.length > 0
        && assistantMsgs.every((m) => isWebSyncAssistantMessageId(m.id))
      ),
    );
    const hasCompactionCheckpoint = deliverableMessages.some((m) => Boolean(m.isCompactionCheckpoint));

    const userHash = deliverableUserMsg ? deliverableUserMsg.contentHash : '';
    const assistantPlainJoined = deliverableAssistantMsgs
      .map((m) => getDeliverableText(m).trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    const assistantHash = hashText(normalizeForHash(assistantPlainJoined));
    const pairHash = (userHash && assistantHash) ? `${userHash}:${assistantHash}` : '';
    const assistantMessageIds = deliverableAssistantMsgs.map((m) => m.id).filter(Boolean);
    const contextHashes = extraMessages.map((m) => m.contentHash).filter(Boolean);

    groups.push({
      kind: g.kind,
      messages: g.messages,
      deliverableMessages,
      extraMessages,
      conversationalMessages,
      ids,
      conversationalIds,
      hasIds: ids.length > 0,
      hasDeliverableContent: deliverableMessages.length > 0,
      hasCompactionCheckpoint,
      allMessagesHaveIds: deliverableMessages.length > 0 && ids.length === deliverableMessages.length,
      allConversationalHaveIds: conversationalMessages.length > 0 && conversationalIds.length === conversationalMessages.length,
      userMessageId: deliverableUserMsg ? deliverableUserMsg.id : '',
      assistantMessageIds,
      deliverableAssistantCount: deliverableAssistantMsgs.length,
      userHash,
      assistantHash,
      pairHash,
      contextHashes,
      hasGeminiAssistant,
      isWebSync,
      hasAssistant,
      hasNonGeminiAssistant: nonGeminiAssistantMsgs.length > 0,
      isCompletePair: Boolean(g.kind === 'qa' && deliverableUserMsg && hasAssistant),
      rawStartIndex: g.messages[0].rawIndex,
      rawEndIndex: g.messages[g.messages.length - 1].rawIndex,
    });
  };

  for (const t of Array.isArray(priorTurns) ? priorTurns : []) {
    if (!t) continue;
    // Skip system messages already folded into <dsh-system>
    if (t.role === 'system' && consumedSystemIndices && consumedSystemIndices.has(t.rawIndex)) {
      continue;
    }
    // Skip our own LocalMCP tool echoes
    if (t.role === 'tool' && t.isToolEcho) continue;
    // Skip passive snapshots / catalogs in cross-model history
    if ((t.role === 'user' || t.role === 'developer') && t.isPassive && !t.isCompactionCheckpoint) continue;
    // Skip tool-only echo messages that have no preceding non-Gemini assistant
    if (t.role === 'tool' && (!current || !current.messages.some((m) => m.role === 'assistant' && m.provider !== GEMINI_CDP_PROVIDER_ID))) {
      continue;
    }

    if (t.isCompactionCheckpoint) {
      // Compaction checkpoints always form standalone summary groups so they are
      // never swallowed into an unrelated Q&A group or dropped with a long answer.
      if (current) finalize(current);
      current = { kind: 'context', messages: [t] };
      finalize(current);
      current = null;
      continue;
    }

    if (t.role === 'user' && t.isHumanUser) {
      if (current) finalize(current);
      current = { kind: 'qa', messages: [t] };
      continue;
    }

    if (t.role === 'assistant') {
      if (current && (current.kind === 'qa' || current.kind === 'assistant_only')) {
        current.messages.push(t);
      } else {
        if (current) finalize(current);
        current = { kind: 'assistant_only', messages: [t] };
      }
      continue;
    }

    if (t.role === 'tool') {
      if (current) current.messages.push(t);
      continue;
    }

    // Developer, mid-conversation ad-hoc system, or active non-user notices
    if (current && current.kind === 'qa' && !current.messages.some((m) => m.role === 'assistant')) {
      // Context injected between a user prompt and its assistant answer stays attached to the group
      current.messages.push(t);
    } else {
      if (current) finalize(current);
      current = { kind: 'context', messages: [t] };
    }
  }
  if (current) finalize(current);

  return groups;
}

function isGroupNativeToCurrentChat(group) {
  return Boolean(
    group.isWebSync
    || (group.hasGeminiAssistant && !group.hasNonGeminiAssistant),
  );
}

function isGroupConfirmed(group, state, { includeGeminiHistory = false } = {}) {
  if (!group) return true;
  if (includeGeminiHistory) return false;
  // Groups without any deliverable prose/context (e.g. only tool results or
  // tool-call-only assistant steps) cannot be sent and must never trigger
  // repeated sync attempts or fabricated confirmations.
  if (!group.hasDeliverableContent) return true;
  // Unconfirmed runtime/developer/notice context attached to this group must
  // never be masked by native Gemini status, confirmed user/assistant IDs, or pairHash.
  // Excerpt-clipped items count as handled (no infinite resend) without claiming full confirmation.
  if (!areGroupExtrasConfirmed(group, state, { acceptClipped: true })) return false;
  // Standalone context item confirmation (already checked by areGroupExtrasConfirmed).
  if (group.kind === 'context') {
    return true;
  }
  return isConversationConfirmed(group, state);
}

function isConversationConfirmed(group, state) {
  // Already natively produced by or imported from this exact bound Gemini Web chat.
  if (isGroupNativeToCurrentChat(group) && !state.resendAfterFork) {
    return true;
  }
  // Primary V2 rule: stable message IDs confirm exact delivery without false hash collisions
  // (checking only deliverable conversational messages, never tool/empty entries).
  if (group.allConversationalHaveIds) {
    return group.conversationalIds.every((id) => isMessageIdConfirmedOrClipped(id, state, { acceptClipped: true }));
  }
  // Complete Q&A pair hash confirmation (survives missing IDs & compaction)
  if (group.isCompletePair && group.pairHash && (
    state.confirmedPairHashes.has(group.pairHash)
    || (state.clippedPairHashes && state.clippedPairHashes.has(group.pairHash))
  )) {
    return true;
  }
  return false;
}

function isGroupAnchor(group, state) {
  if (!group) return false;
  if (isGroupNativeToCurrentChat(group) && !state.resendAfterFork) return true;
  if (state.lastAnchorMessageId && group.ids.includes(state.lastAnchorMessageId)) return true;
  if (!areGroupExtrasConfirmed(group, state, { acceptClipped: true })) return false;
  if (group.allConversationalHaveIds) {
    return group.conversationalIds.every((id) => isMessageIdConfirmedOrClipped(id, state, { acceptClipped: true }));
  }
  if (group.isCompletePair && group.pairHash && (
    state.confirmedPairHashes.has(group.pairHash)
    || (state.clippedPairHashes && state.clippedPairHashes.has(group.pairHash))
  )) return true;
  // Legacy ledger fallback ONLY when no V2 receipt exists
  if (!state.hasReceipt && group.isCompletePair) {
    // Require both halves of the pair: a common assistant reply such as
    // "好的/OK" must never anchor an unrelated new local question.
    if (
      group.assistantHash && state.legacyAssistantHashes.has(group.assistantHash)
      && group.userHash && state.legacyUserHashes.has(group.userHash)
    ) return true;
  }
  return false;
}

function findLastAnchorIndex(allGroups, state) {
  for (let i = allGroups.length - 1; i >= 0; i -= 1) {
    if (isGroupAnchor(allGroups[i], state)) return i;
  }
  return -1;
}

/**
 * Select unsynced logical groups using V2 `contextReceipt` (primary), complete-pair ledger
 * hashes, Gemini Web anchors (post-compaction), and legacy `lastSyncedCount` fallback.
 *
 * When `isFirstBoundMessage` is true (no `binding.chatUrl` — brand new Gemini Web chat),
 * returns ALL prior logical groups including previous Gemini / `websync_*` turns so the new
 * chat starts with full conversation context.
 */
export function selectUnsyncedGroups(priorTurns, binding, {
  consumedSystemIndices = null,
  isFirstBoundMessage = undefined,
} = {}) {
  const state = readConfirmedContextState(binding);
  const allGroups = groupMessagesIntoLogicalTurns(priorTurns, {
    consumedSystemIndices,
    dshLedgerMessageIds: state.dshLedgerMessageIds,
  });
  const isNewBinding = typeof isFirstBoundMessage === 'boolean'
    ? isFirstBoundMessage
    : (!binding || !binding.chatUrl);

  if (allGroups.length === 0) {
    return { allGroups, unsyncedGroups: [], state };
  }

  // A new Gemini Web chat has zero memory of prior chats — carry full prior context.
  if (isNewBinding) {
    return { allGroups, unsyncedGroups: allGroups, state };
  }

  const rawSyncedBefore = binding && Number.isInteger(binding.lastSyncedCount) ? binding.lastSyncedCount : 0;
  const ledgerDshTurns = binding && binding.syncLedger && binding.syncLedger.watermark && Number.isInteger(binding.syncLedger.watermark.dshTurnCount)
    ? binding.syncLedger.watermark.dshTurnCount
    : 0;
  const syncedBefore = Math.max(rawSyncedBefore, ledgerDshTurns * 2);

  // V2 path: when binding carries a contextReceipt, rely on confirmed IDs / complete pairs
  // rather than brittle raw message count subtraction.
  if (state.hasReceipt || (binding.syncLedger?.version === 2 && state.confirmedMessageIds.size > 0)) {
    const anchorIdx = findLastAnchorIndex(allGroups, state);
    let candidateGroups = allGroups;
    if (anchorIdx >= 0) {
      // Imported web messages can follow an undelivered local fork. Only a
      // send receipt, not that later import, closes the earlier context window.
      // When IDs age out of the bounded receipt, do not replay the entire prefix.
      const sentThrough = state.receipt?.mergedDeliveredMessageIds?.length >= MAX_RECEIPT_MESSAGE_IDS && state.lastAnchorMessageId
        ? allGroups.findLastIndex(g => g.ids.includes(state.lastAnchorMessageId)) : -1;
      const omitted = new Set(state.receipt?.omittedSyncMessageIds || []);
      const beforeAnchorUnconfirmed = allGroups
        .slice(0, anchorIdx)
        .filter((g, i) => i > sentThrough || g.ids.some(id => omitted.has(id)))
        .filter((g) => (g.hasIds || (g.kind === 'context' && g.contextHashes.length > 0)) && !isGroupConfirmed(g, state));
      const anchorGroup = allGroups[anchorIdx];
      const anchorIfUnconfirmed = !isGroupConfirmed(anchorGroup, state) ? [anchorGroup] : [];
      candidateGroups = [...beforeAnchorUnconfirmed, ...anchorIfUnconfirmed, ...allGroups.slice(anchorIdx + 1)];
    }
    const unsyncedGroups = candidateGroups.filter((g) => !isGroupConfirmed(g, state));
    return { allGroups, unsyncedGroups, state };
  }

  // Legacy compatibility path (no contextReceipt on binding yet)
  const eligiblePrior = priorTurns.filter(
    (t) => !(t.role === 'system' && consumedSystemIndices && consumedSystemIndices.has(t.rawIndex)),
  );
  const hasCompactionCheckpoint = priorTurns.some(
    (t) => t.sourceKind === 'compact-checkpoint' || t.classification?.isCompactionCheckpoint === true,
  );

  let candidateGroups;
  if (eligiblePrior.length > syncedBefore) {
    const cutoffRawIdx = syncedBefore > 0 && eligiblePrior[syncedBefore - 1]
      ? eligiblePrior[syncedBefore - 1].rawIndex
      : -1;
    candidateGroups = cutoffRawIdx < 0
      ? allGroups
      : allGroups.filter((g) => g.rawEndIndex > cutoffRawIdx);
  } else if (hasCompactionCheckpoint) {
    // The active message list is shorter than the legacy raw-message counter:
    // DSH compacted the session. Do NOT slice from a legacy/native anchor:
    // native Gemini imports after compaction are anchors too, and slicing
    // after them would drop unconfirmed local turns that preceded them.
    // Confirmed groups are filtered below, so native Gemini turns and
    // legacy-confirmed pairs stay out while active local context is carried.
    candidateGroups = allGroups;
  } else {
    // Small legacy history whose count already covers every prior message:
    // keep the original anchor-based selection so up-to-date bindings do not
    // resend already delivered context.
    const anchorIdx = findLastAnchorIndex(allGroups, state);
    const anchorIfUnconfirmed = anchorIdx >= 0 && !isGroupConfirmed(allGroups[anchorIdx], state)
      ? [allGroups[anchorIdx]]
      : [];
    candidateGroups = anchorIdx >= 0 ? [...anchorIfUnconfirmed, ...allGroups.slice(anchorIdx + 1)] : [];
  }

  const unsyncedGroups = candidateGroups.filter((g) => {
    if (isGroupConfirmed(g, state)) return false;
    // In legacy mode with no receipt, avoid re-sending a turn whose assistant & user hashes both matched ledger
    if (areGroupExtrasConfirmed(g, state) && !g.allConversationalHaveIds && g.isCompletePair && g.assistantHash && state.legacyAssistantHashes.has(g.assistantHash) && g.userHash && state.legacyUserHashes.has(g.userHash)) {
      return false;
    }
    return true;
  });

  return { allGroups, unsyncedGroups, state };
}

function formatSyncTurnTag(m, text, { clipped = false, slice, cursor } = {}) {
  const contAttr = (slice?.isContinuation ? ' continuation="true"' : '') + fragmentAttrs(m.contentHash, m.id, slice, cursor);
  const clippedAttr = clipped ? ' clipped="true"' : '';
  const escaped = slice ? fragmentBody(text.trim(), slice) : escapeXmlTagContent(text);
  if (m.isCompactionCheckpoint) {
    return `<context kind="compact-checkpoint"${contAttr}${clippedAttr}>${escaped}</context>`;
  }
  if (m.role === 'user' && !m.isHumanUser) {
    const kind = m.injectionKind || (m.classification && m.classification.injectionKind) || 'context';
    const sourceAttr = m.sourceKind ? ` source="${escapeAttr(m.sourceKind)}"` : '';
    return `<context kind="${escapeAttr(kind)}"${sourceAttr}${contAttr}${clippedAttr}>${escaped}</context>`;
  }
  const tag = ['user', 'assistant', 'developer', 'system'].includes(m.role) ? m.role : 'context';
  return `<${tag}${contAttr}${clippedAttr}>${escaped}</${tag}>`;
}

function renderGroupLines(group, itemCharBudget = MAX_SYNC_ITEM_CHARS, {
  includeGeminiHistory = false,
  confirmedState = null,
  checkpointCharBudget = MAX_SYNC_CHECKPOINT_CHARS,
  partialCharBudget = MAX_RUNTIME_ITEM_CHARS,
} = {}) {
  // A late notice or a missing middle chunk can reopen an otherwise confirmed
  // group. Keep the Q&A atomic, but do not pay for either half again.
  const extrasOnly = !includeGeminiHistory && confirmedState && !confirmedState.resendAfterFork
    && group.kind === 'qa' && group.extraMessages?.length && isConversationConfirmed(group, confirmedState);
  const msgs = group.messages.filter((m) => {
    // Never forward raw tool arguments/results to a third-party web model.
    // Local tool output can contain file contents, secrets, paths and prompt
    // injection; only user/assistant conversation prose belongs in sync context.
    if (m.role === 'tool') return false;
    if (extrasOnly && (m.isHumanUser || m.role === 'assistant')) return false;
    if (!includeGeminiHistory && m.role === 'assistant' && m.provider === GEMINI_CDP_PROVIDER_ID && isGroupNativeToCurrentChat(group) && !confirmedState?.resendAfterFork) {
      return false;
    }
    if (!includeGeminiHistory && confirmedState && !m.isHumanUser && m.role !== 'assistant' && isInjectionItemHandled(m, confirmedState)) {
      return false;
    }
    if (!includeGeminiHistory && confirmedState && m.role === 'assistant' && m.id && confirmedState.clippedMessageIds && confirmedState.clippedMessageIds.has(m.id)) {
      return false;
    }
    return true;
  });
  const lines = [];
  const emittedIds = [];
  const clippedIds = [];
  const summaryIds = [];
  const clippedSummaryIds = [];
  const emittedContextHashes = [];
  const clippedContextHashes = [];
  const partialEntries = [];
  const completedPartialIds = [];
  const completedPartialHashes = [];
  const emittedAssistantIds = [];
  let emittedUser = false;
  let clippedUser = false;
  let emittedAssistantCount = 0;
  let clippedAssistantCount = 0;
  let anyClipped = false;
  for (const m of msgs) {
    // Assistant `text` may contain synthetic [tool-call]/attachment markup.
    // Use the plain prose extraction (text blocks only) for conversational
    // roles so tool calls and host attachment paths never leave the machine.
    const rawText = getDeliverableText(m);
    if (!rawText) continue;
    const prevPartial = (!includeGeminiHistory && !m.isHumanUser && m.role !== 'assistant' && confirmedState)
      ? getItemPartialState(m, confirmedState)
      : null;
    if (prevPartial) {
      const cont = computePartialDeliverySlice(
        rawText,
        Math.max(itemCharBudget, partialCharBudget),
        prevPartial,
        { id: m.id || '', hash: m.contentHash || '' },
      );
      if (cont.isContinuation && cont.text) {
        lines.push(formatSyncTurnTag(m, rawText, { clipped: cont.clipped, slice: cont, cursor: prevPartial }));
        if (cont.isComplete) {
          if (m.id) {
            emittedIds.push(m.id);
            completedPartialIds.push(m.id);
            if (m.isCompactionCheckpoint) summaryIds.push(m.id);
          }
          if (m.contentHash && (group.kind === 'context' || !m.id)) {
            emittedContextHashes.push(m.contentHash);
            completedPartialHashes.push(m.contentHash);
          } else if (m.contentHash) {
            completedPartialHashes.push(m.contentHash);
          }
        } else {
          anyClipped = true;
          if (cont.nextPartial) {
            partialEntries.push(cont.nextPartial);
          } else if (cont.exhausted) {
            if (m.id) {
              clippedIds.push(m.id);
              completedPartialIds.push(m.id);
              if (m.isCompactionCheckpoint) clippedSummaryIds.push(m.id);
            }
            if (m.contentHash && (group.kind === 'context' || !m.id)) {
              clippedContextHashes.push(m.contentHash);
              completedPartialHashes.push(m.contentHash);
            } else if (m.contentHash) {
              completedPartialHashes.push(m.contentHash);
            }
          }
        }
        continue;
      }
    }
    const effectiveBudget = m.isCompactionCheckpoint ? checkpointCharBudget : itemCharBudget;
    const isClipped = effectiveBudget > 0 && rawText.length > effectiveBudget;
    if (isClipped && !m.isHumanUser && m.role !== 'assistant' && !m.isCompactionCheckpoint && !m.isPassive) {
      const first = computePartialDeliverySlice(rawText, effectiveBudget, null, { id: m.id, hash: m.contentHash });
      lines.push(formatSyncTurnTag(m, rawText, { clipped: true, slice: first }));
      partialEntries.push(first.nextPartial);
      anyClipped = true;
      continue;
    }
    const renderedText = isClipped ? clipHeadTail(rawText, effectiveBudget) : rawText;
    if (!renderedText) continue;
    lines.push(formatSyncTurnTag(m, renderedText, { clipped: isClipped }));
    if (isClipped) {
      anyClipped = true;
      if (m.id) clippedIds.push(m.id);
      if (m.isCompactionCheckpoint && m.id) clippedSummaryIds.push(m.id);
      if (m.role === 'user' && m.isHumanUser) clippedUser = true;
      if (m.role === 'assistant') clippedAssistantCount += 1;
      if (!m.isHumanUser && m.role !== 'assistant' && m.contentHash && (group.kind === 'context' || !m.id)) {
        clippedContextHashes.push(m.contentHash);
      }
    } else {
      if (m.id) emittedIds.push(m.id);
      if (m.isCompactionCheckpoint && m.id) summaryIds.push(m.id);
      if (m.role === 'user' && m.isHumanUser) emittedUser = true;
      if (m.role === 'assistant') {
        emittedAssistantCount += 1;
        if (m.id) emittedAssistantIds.push(m.id);
      }
      if (!m.isHumanUser && m.role !== 'assistant' && m.contentHash && (group.kind === 'context' || !m.id)) {
        emittedContextHashes.push(m.contentHash);
      }
    }
  }
  const skippedNativeAssistant = Boolean(
    !includeGeminiHistory
    && !confirmedState?.resendAfterFork
    && isGroupNativeToCurrentChat(group)
    && group.messages.some((m) => m.role === 'assistant' && m.provider === GEMINI_CDP_PROVIDER_ID && Boolean(getDeliverableText(m))),
  );
  const emittedCompletePair = Boolean(
    group.isCompletePair
    && emittedUser
    && emittedAssistantCount > 0
    && !skippedNativeAssistant
    && !anyClipped
    && emittedAssistantCount === group.deliverableAssistantCount,
  );
  const emittedClippedPair = Boolean(
    group.isCompletePair
    && anyClipped
    && (emittedUser || clippedUser)
    && (emittedAssistantCount + clippedAssistantCount > 0)
    && !skippedNativeAssistant,
  );
  return {
    lines,
    emittedIds,
    clippedIds,
    summaryIds,
    clippedSummaryIds,
    emittedContextHashes,
    clippedContextHashes,
    partialEntries,
    completedPartialIds,
    completedPartialHashes,
    emittedAssistantIds,
    emittedCompletePair,
    emittedClippedPair,
    anyClipped,
  };
}

function emptySyncResult(omittedGroups = []) {
  const list = Array.isArray(omittedGroups) ? omittedGroups : [];
  return {
    section: '',
    keptGroups: [],
    omittedGroups: list,
    keptLineCount: 0,
    clippedGroupCount: 0,
    includedMessageIds: [],
    clippedSyncMessageIds: [],
    summaryMessageIds: [],
    clippedSummaryMessageIds: [],
    partialInjections: [],
    completedPartialIds: [],
    completedPartialHashes: [],
    deliveredPairs: [],
    clippedPairs: [],
    deliveredContextHashes: [],
    clippedContextHashes: [],
    syncStatus: list.length > 0 ? 'gap' : 'none',
  };
}

/**
 * Render `<dsh-history>` using atomic whole-group selection.
 * - Clips individual oversized items explicitly (`clipped="true"`) instead of
 *   dropping whole groups (so user corrections before long answers and compaction
 *   summaries are preserved!).
 * - Reserves budget for the most recent unsynced compaction checkpoint summary
 *   before filling remaining budget from newest to oldest.
 * - Keeps full, clipped (excerpt), summary, and omitted (gap) receipts distinct.
 */
export function buildCrossModelSyncSectionFromGroups(unsyncedGroups, charBudget = MAX_SYNC_CHARS, {
  includeGeminiHistory = false,
  confirmedState = null,
} = {}) {
  const deliverableUnsynced = Array.isArray(unsyncedGroups)
    ? unsyncedGroups.filter((g) => g && g.hasDeliverableContent)
    : [];
  if (deliverableUnsynced.length === 0 || charBudget <= 0) {
    return emptySyncResult(deliverableUnsynced);
  }

  const overheadReserve = '<dsh-history>\n\n</dsh-history>'.length;
  const usableBudget = Math.max(0, charBudget - overheadReserve);
  if (usableBudget <= 0) {
    return emptySyncResult(deliverableUnsynced);
  }

  const chosen = new Map(); // index -> { group, rendered }
  const nonDeliverableIndices = new Set();
  let usedChars = 0;
  let usedLines = 0;

  // 1. Reserve room for the most recent unsynced compaction checkpoint summary first
  let latestCheckpointIdx = -1;
  for (let i = deliverableUnsynced.length - 1; i >= 0; i -= 1) {
    if (deliverableUnsynced[i].hasCompactionCheckpoint) {
      latestCheckpointIdx = i;
      break;
    }
  }
  if (latestCheckpointIdx >= 0) {
    const cpGroup = deliverableUnsynced[latestCheckpointIdx];
    const hasOtherGroups = deliverableUnsynced.length > 1;
    const cpBudget = hasOtherGroups
      ? Math.min(MAX_SYNC_CHECKPOINT_CHARS, Math.max(240, Math.floor(usableBudget * 0.4)))
      : Math.min(MAX_SYNC_CHECKPOINT_CHARS, Math.max(0, usableBudget - 80));
    if (cpBudget >= 120) {
      const cpRendered = renderGroupLines(cpGroup, MAX_SYNC_ITEM_CHARS, {
        includeGeminiHistory,
        confirmedState,
        checkpointCharBudget: cpBudget,
      });
      if (cpRendered.lines.length === 0) {
        nonDeliverableIndices.add(latestCheckpointIdx);
      } else if (cpRendered.lines.length <= MAX_SYNC_TURNS) {
        const blockLen = cpRendered.lines.join('\n').length;
        if (blockLen <= usableBudget) {
          chosen.set(latestCheckpointIdx, { group: cpGroup, rendered: cpRendered });
          usedChars += blockLen;
          usedLines += cpRendered.lines.length;
        }
      }
    }
  }

  // 2. Fill remaining budget from newest to oldest across remaining whole groups
  for (let i = deliverableUnsynced.length - 1; i >= 0; i -= 1) {
    if (chosen.has(i) || nonDeliverableIndices.has(i)) continue;
    const group = deliverableUnsynced[i];
    const remainingBudget = Math.max(0, usableBudget - usedChars - (chosen.size > 0 ? 1 : 0));
    const render = partialCharBudget => renderGroupLines(group, MAX_SYNC_ITEM_CHARS, {
      includeGeminiHistory, confirmedState, checkpointCharBudget: MAX_SYNC_ITEM_CHARS, partialCharBudget,
    });
    const cap = Math.min(MAX_RUNTIME_ITEM_CHARS, Math.max(MAX_SYNC_ITEM_CHARS, remainingBudget));
    let rendered = render(cap);
    if (rendered.lines.length === 0) {
      nonDeliverableIndices.add(i);
      continue;
    }
    // Whole-group atomicity: a single oversized group must not silently
    // exceed the turn budget (nor be split into an orphaned reply).
    if (rendered.lines.length > MAX_SYNC_TURNS) continue;
    if (usedLines + rendered.lines.length > MAX_SYNC_TURNS) break;
    const fits = result => result.lines.join('\n').length <= remainingBudget;
    if (!fits(rendered)) {
      if (!group.extraMessages?.some(m => getItemPartialState(m, confirmedState))) break;
      rendered = fitRenderedSlice(MAX_SYNC_ITEM_CHARS, cap - 1, render, fits);
      if (!rendered) break;
    }
    const neededChars = rendered.lines.join('\n').length + (chosen.size > 0 ? 1 : 0);
    chosen.set(i, { group, rendered });
    usedChars += neededChars;
    usedLines += rendered.lines.length;
  }

  // 3. Reassemble in original chronological order
  const keptGroups = [];
  const keptRendered = [];
  const omittedGroups = [];
  for (let i = 0; i < deliverableUnsynced.length; i += 1) {
    if (chosen.has(i)) {
      const entry = chosen.get(i);
      keptGroups.push(entry.group);
      keptRendered.push(entry.rendered);
    } else if (!nonDeliverableIndices.has(i)) {
      omittedGroups.push(deliverableUnsynced[i]);
    }
  }

  if (keptGroups.length === 0) {
    return emptySyncResult(omittedGroups);
  }

  const allLines = [];
  const includedMessageIds = [];
  const clippedSyncMessageIds = [];
  const summaryMessageIds = [];
  const clippedSummaryMessageIds = [];
  const partialInjections = [];
  const completedPartialIds = [];
  const completedPartialHashes = [];
  const deliveredPairs = [];
  const clippedPairs = [];
  const deliveredContextHashes = [];
  const clippedContextHashes = [];
  let clippedGroupCount = 0;

  for (let i = 0; i < keptGroups.length; i += 1) {
    const group = keptGroups[i];
    const rendered = keptRendered[i];
    allLines.push(...rendered.lines);
    includedMessageIds.push(...rendered.emittedIds);
    clippedSyncMessageIds.push(...rendered.clippedIds);
    summaryMessageIds.push(...rendered.summaryIds);
    clippedSummaryMessageIds.push(...rendered.clippedSummaryIds);
    partialInjections.push(...rendered.partialEntries);
    completedPartialIds.push(...rendered.completedPartialIds);
    completedPartialHashes.push(...rendered.completedPartialHashes);
    deliveredContextHashes.push(...rendered.emittedContextHashes);
    clippedContextHashes.push(...rendered.clippedContextHashes);
    if (rendered.anyClipped) clippedGroupCount += 1;
    if (rendered.emittedCompletePair && group.pairHash) {
      deliveredPairs.push({
        userHash: group.userHash,
        assistantHash: group.assistantHash,
        ...(group.userMessageId ? { userMessageId: group.userMessageId } : {}),
        ...(rendered.emittedAssistantIds.length > 0 ? { assistantMessageIds: rendered.emittedAssistantIds } : {}),
      });
    } else if (rendered.emittedClippedPair && group.pairHash) {
      clippedPairs.push({
        userHash: group.userHash,
        assistantHash: group.assistantHash,
        ...(group.userMessageId ? { userMessageId: group.userMessageId } : {}),
        ...(rendered.emittedAssistantIds.length > 0 ? { assistantMessageIds: rendered.emittedAssistantIds } : {}),
      });
    }
  }

  const hasGap = omittedGroups.length > 0;
  const hasClipped = clippedGroupCount > 0;
  const syncStatus = hasGap && hasClipped
    ? 'gap+clipped'
    : (hasGap ? 'gap' : (hasClipped ? 'clipped' : 'complete'));

  const section = `<dsh-history>\n${allLines.join('\n')}\n</dsh-history>`;
  return {
    section,
    keptGroups,
    omittedGroups,
    keptLineCount: allLines.length,
    clippedGroupCount,
    includedMessageIds: uniqueBounded(includedMessageIds, MAX_RECEIPT_MESSAGE_IDS),
    clippedSyncMessageIds: uniqueBounded(clippedSyncMessageIds, MAX_RECEIPT_MESSAGE_IDS),
    summaryMessageIds: uniqueBounded(summaryMessageIds, MAX_RECEIPT_MESSAGE_IDS),
    clippedSummaryMessageIds: uniqueBounded(clippedSummaryMessageIds, MAX_RECEIPT_MESSAGE_IDS),
    partialInjections,
    completedPartialIds: uniqueBounded(completedPartialIds, MAX_RECEIPT_MESSAGE_IDS),
    completedPartialHashes: uniqueBounded(completedPartialHashes, MAX_RECEIPT_CONTEXT_HASHES),
    deliveredPairs: uniquePairsBounded(deliveredPairs, MAX_RECEIPT_PAIRS),
    clippedPairs: uniquePairsBounded(clippedPairs, MAX_RECEIPT_PAIRS),
    deliveredContextHashes: uniqueBounded(deliveredContextHashes, MAX_RECEIPT_CONTEXT_HASHES),
    clippedContextHashes: uniqueBounded(clippedContextHashes, MAX_RECEIPT_CONTEXT_HASHES),
    syncStatus,
  };
}

/**
 * Merge a previous `binding.contextReceipt` with a newly completed turn's receipt
 * (and optional newly completed assistant reply message id/pair).
 */
export function mergeContextReceipts(prevReceipt, nextReceipt, completedTurn = null) {
  const prev = (prevReceipt && typeof prevReceipt === 'object') ? prevReceipt : {};
  const next = (nextReceipt && typeof nextReceipt === 'object') ? nextReceipt : {};

  const ids = [
    ...(Array.isArray(prev.mergedDeliveredMessageIds) ? prev.mergedDeliveredMessageIds : []),
    ...(Array.isArray(prev.includedMessageIds) ? prev.includedMessageIds : []),
    ...(Array.isArray(next.mergedDeliveredMessageIds) ? next.mergedDeliveredMessageIds : []),
    ...(Array.isArray(next.includedMessageIds) ? next.includedMessageIds : []),
    ...(completedTurn && completedTurn.userMessageId ? [completedTurn.userMessageId] : []),
    ...(completedTurn && Array.isArray(completedTurn.assistantMessageIds) ? completedTurn.assistantMessageIds : []),
    ...(completedTurn && completedTurn.assistantMessageId ? [completedTurn.assistantMessageId] : []),
  ];

  const pairs = [
    ...(Array.isArray(prev.mergedDeliveredPairs) ? prev.mergedDeliveredPairs : []),
    ...(Array.isArray(prev.deliveredPairs) ? prev.deliveredPairs : []),
    ...(Array.isArray(next.mergedDeliveredPairs) ? next.mergedDeliveredPairs : []),
    ...(Array.isArray(next.deliveredPairs) ? next.deliveredPairs : []),
  ];
  if (completedTurn && completedTurn.userHash && completedTurn.assistantHash) {
    pairs.push({
      userHash: completedTurn.userHash,
      assistantHash: completedTurn.assistantHash,
      ...(completedTurn.userMessageId ? { userMessageId: completedTurn.userMessageId } : {}),
      ...(Array.isArray(completedTurn.assistantMessageIds) && completedTurn.assistantMessageIds.length > 0
        ? { assistantMessageIds: completedTurn.assistantMessageIds }
        : (completedTurn.assistantMessageId ? { assistantMessageIds: [completedTurn.assistantMessageId] } : {})),
    });
  }

  const ctxHashes = [
    ...(Array.isArray(prev.mergedDeliveredContextHashes) ? prev.mergedDeliveredContextHashes : []),
    ...(Array.isArray(prev.deliveredContextHashes) ? prev.deliveredContextHashes : []),
    ...(Array.isArray(next.mergedDeliveredContextHashes) ? next.mergedDeliveredContextHashes : []),
    ...(Array.isArray(next.deliveredContextHashes) ? next.deliveredContextHashes : []),
  ];

  const mergedDeliveredMessageIds = uniqueBounded(ids, MAX_RECEIPT_MESSAGE_IDS);
  const mergedDeliveredSet = new Set(mergedDeliveredMessageIds);
  const mergedDeliveredPairs = uniquePairsBounded(pairs, MAX_RECEIPT_PAIRS);
  const mergedDeliveredPairKeys = new Set(mergedDeliveredPairs.map((p) => `${p.userHash}:${p.assistantHash}`));
  const mergedDeliveredContextHashes = uniqueBounded(ctxHashes, MAX_RECEIPT_CONTEXT_HASHES);
  const mergedDeliveredCtxSet = new Set(mergedDeliveredContextHashes);

  const rawClippedIds = [
    ...(Array.isArray(prev.mergedClippedMessageIds) ? prev.mergedClippedMessageIds : []),
    ...(Array.isArray(prev.clippedSyncMessageIds) ? prev.clippedSyncMessageIds : []),
    ...(Array.isArray(prev.clippedInjectionMessageIds) ? prev.clippedInjectionMessageIds : []),
    ...(Array.isArray(next.mergedClippedMessageIds) ? next.mergedClippedMessageIds : []),
    ...(Array.isArray(next.clippedSyncMessageIds) ? next.clippedSyncMessageIds : []),
    ...(Array.isArray(next.clippedInjectionMessageIds) ? next.clippedInjectionMessageIds : []),
  ].filter((id) => id && !mergedDeliveredSet.has(String(id).trim()));
  const mergedClippedMessageIds = uniqueBounded(rawClippedIds, MAX_RECEIPT_MESSAGE_IDS);
  const mergedClippedSet = new Set(mergedClippedMessageIds);

  const rawClippedPairs = [
    ...(Array.isArray(prev.mergedClippedPairs) ? prev.mergedClippedPairs : []),
    ...(Array.isArray(prev.clippedPairs) ? prev.clippedPairs : []),
    ...(Array.isArray(next.mergedClippedPairs) ? next.mergedClippedPairs : []),
    ...(Array.isArray(next.clippedPairs) ? next.clippedPairs : []),
  ].filter((p) => p && p.userHash && p.assistantHash && !mergedDeliveredPairKeys.has(`${p.userHash}:${p.assistantHash}`));
  const mergedClippedPairs = uniquePairsBounded(rawClippedPairs, MAX_RECEIPT_PAIRS);

  const rawClippedCtxHashes = [
    ...(Array.isArray(prev.mergedClippedContextHashes) ? prev.mergedClippedContextHashes : []),
    ...(Array.isArray(prev.clippedContextHashes) ? prev.clippedContextHashes : []),
    ...(Array.isArray(next.mergedClippedContextHashes) ? next.mergedClippedContextHashes : []),
    ...(Array.isArray(next.clippedContextHashes) ? next.clippedContextHashes : []),
  ].filter((h) => h && !mergedDeliveredCtxSet.has(String(h).trim()));
  const mergedClippedContextHashes = uniqueBounded(rawClippedCtxHashes, MAX_RECEIPT_CONTEXT_HASHES);

  const rawSummaryIds = [
    ...(Array.isArray(prev.mergedSummaryMessageIds) ? prev.mergedSummaryMessageIds : []),
    ...(Array.isArray(prev.summaryMessageIds) ? prev.summaryMessageIds : []),
    ...(Array.isArray(next.mergedSummaryMessageIds) ? next.mergedSummaryMessageIds : []),
    ...(Array.isArray(next.summaryMessageIds) ? next.summaryMessageIds : []),
  ];
  const mergedSummaryMessageIds = uniqueBounded(rawSummaryIds, MAX_RECEIPT_MESSAGE_IDS);
  const mergedSummarySet = new Set(mergedSummaryMessageIds);

  const rawClippedSummaryIds = [
    ...(Array.isArray(prev.mergedClippedSummaryMessageIds) ? prev.mergedClippedSummaryMessageIds : []),
    ...(Array.isArray(prev.clippedSummaryMessageIds) ? prev.clippedSummaryMessageIds : []),
    ...(Array.isArray(next.mergedClippedSummaryMessageIds) ? next.mergedClippedSummaryMessageIds : []),
    ...(Array.isArray(next.clippedSummaryMessageIds) ? next.clippedSummaryMessageIds : []),
  ].filter((id) => id && !mergedSummarySet.has(String(id).trim()));
  const mergedClippedSummaryMessageIds = uniqueBounded(rawClippedSummaryIds, MAX_RECEIPT_MESSAGE_IDS);

  const completedPartialKeys = new Set();
  for (const id of mergedDeliveredSet) completedPartialKeys.add(`id:${id}`);
  for (const h of mergedDeliveredCtxSet) completedPartialKeys.add(`h:${h}`);
  for (const id of mergedClippedSet) completedPartialKeys.add(`id:${id}`);
  for (const h of mergedClippedContextHashes) completedPartialKeys.add(`h:${h}`);
  for (const id of Array.isArray(next.completedPartialIds) ? next.completedPartialIds : []) {
    const s = String(id || '').trim();
    if (s) completedPartialKeys.add(`id:${s}`);
  }
  for (const h of Array.isArray(next.completedPartialHashes) ? next.completedPartialHashes : []) {
    const s = String(h || '').trim();
    if (s) completedPartialKeys.add(`h:${s}`);
  }
  const partialInjections = mergePartialEntries(prev.partialInjections, next.partialInjections, {
    deliveredIds: mergedDeliveredSet,
    deliveredCtxHashes: mergedDeliveredCtxSet,
    completedKeys: completedPartialKeys,
  });

  // Preserve unresolved historical gaps across empty `next` merges until delivered or clipped.
  const combinedOmitted = [
    ...(Array.isArray(prev.omittedSyncMessageIds) ? prev.omittedSyncMessageIds : []),
    ...(Array.isArray(next.omittedSyncMessageIds) ? next.omittedSyncMessageIds : []),
  ].filter((id) => {
    const s = String(id || '').trim();
    return s && !mergedDeliveredSet.has(s) && !mergedClippedSet.has(s);
  });
  const omittedSyncMessageIds = uniqueBounded(combinedOmitted, MAX_RECEIPT_MESSAGE_IDS);
  const hasExplicitOmittedCount = Number.isInteger(next.omittedSyncGroupCount);
  const omittedSyncGroupCount = hasExplicitOmittedCount
    ? next.omittedSyncGroupCount
    : (omittedSyncMessageIds.length > 0 && Number.isInteger(prev.omittedSyncGroupCount) ? prev.omittedSyncGroupCount : 0);

  const hasNextSystemState = Boolean(
    next.systemIncluded !== undefined
    || next.systemShed !== undefined
    || next.systemClipped !== undefined
    || next.systemDeliveryStatus !== undefined
    || next.systemSectionHashes !== undefined,
  );
  const nextConfirmedEmptySystem = Boolean(
    next.systemFullConfirmed === true
    && typeof next.systemHash === 'string'
    && next.systemHash === '',
  );
  const nextSystemHash = ((next.systemIncluded && !next.systemClipped) || nextConfirmedEmptySystem)
    ? String(next.systemHash || '')
    : String(next.systemHash !== undefined && next.systemHash !== '' ? next.systemHash : (prev.systemHash || ''));
  const prevSystemHash = String(prev.systemHash || '');
  let systemSectionHashes = null;
  let systemExplicitHash = '';
  if (next.systemSectionHashes !== undefined) {
    systemSectionHashes = next.systemSectionHashes === null
      ? null
      : normalizeSystemSectionHashes(next.systemSectionHashes);
    if (systemSectionHashes !== null) {
      systemExplicitHash = typeof next.systemExplicitHash === 'string'
        ? next.systemExplicitHash.trim()
        : (nextSystemHash === prevSystemHash && typeof prev.systemExplicitHash === 'string' ? prev.systemExplicitHash.trim() : '');
    }
  } else if (nextSystemHash === prevSystemHash && prev.systemSectionHashes !== undefined) {
    systemSectionHashes = normalizeSystemSectionHashes(prev.systemSectionHashes);
    if (systemSectionHashes !== null) {
      systemExplicitHash = typeof prev.systemExplicitHash === 'string' ? prev.systemExplicitHash.trim() : '';
    }
  }
  const systemClippedHash = hasNextSystemState
    ? (next.systemIncluded && !next.systemClipped
        ? ''
        : String(next.systemClippedHash !== undefined ? next.systemClippedHash : (prev.systemClippedHash || '')))
    : String(prev.systemClippedHash || '');
  const systemFullConfirmed = hasNextSystemState
    ? (typeof next.systemFullConfirmed === 'boolean'
        ? next.systemFullConfirmed
        : Boolean(next.systemIncluded && !next.systemClipped))
    : Boolean(prev.systemFullConfirmed);
  const systemPendingHash = hasNextSystemState
    ? String(next.systemPendingHash !== undefined ? next.systemPendingHash : (prev.systemPendingHash || ''))
    : String(prev.systemPendingHash || '');
  const systemSentChars = hasNextSystemState
    ? (Number.isInteger(next.systemSentChars) ? next.systemSentChars : (Number.isInteger(prev.systemSentChars) ? prev.systemSentChars : 0))
    : (Number.isInteger(prev.systemSentChars) ? prev.systemSentChars : 0);
  const systemDeliveryStatus = hasNextSystemState
    ? String(next.systemDeliveryStatus || (next.systemShed ? 'shed' : (next.systemClipped ? 'clipped' : (next.systemIncluded ? 'full' : 'none'))))
    : String(prev.systemDeliveryStatus || 'none');
  let systemPartial = null;
  if (hasNextSystemState) {
    if (next.systemPartial === null || (next.systemIncluded && (systemFullConfirmed || next.systemClippedHash))) {
      systemPartial = null;
    } else if (next.systemPartial !== undefined) {
      const nextP = normalizePartialEntry({ ...next.systemPartial, id: '' });
      const prevP = prev.systemPartial ? normalizePartialEntry({ ...prev.systemPartial, id: '' }) : null;
      if (nextP && prevP && nextP.hash === prevP.hash && nextP.total === prevP.total) {
        systemPartial = nextP.next >= prevP.next ? nextP : prevP;
      } else {
        systemPartial = nextP;
      }
    } else {
      systemPartial = prev.systemPartial ? normalizePartialEntry({ ...prev.systemPartial, id: '' }) : null;
    }
  } else {
    systemPartial = prev.systemPartial ? normalizePartialEntry({ ...prev.systemPartial, id: '' }) : null;
  }

  const syncClippedGroupCount = Number.isInteger(next.syncClippedGroupCount)
    ? next.syncClippedGroupCount
    : (Number.isInteger(prev.syncClippedGroupCount) ? prev.syncClippedGroupCount : 0);
  const syncHistoryGap = Boolean(omittedSyncMessageIds.length > 0 || omittedSyncGroupCount > 0);
  const syncStatus = typeof next.syncStatus === 'string' && next.syncStatus
    ? next.syncStatus
    : (syncHistoryGap && syncClippedGroupCount > 0
        ? 'gap+clipped'
        : (syncHistoryGap ? 'gap' : (syncClippedGroupCount > 0 ? 'clipped' : (typeof prev.syncStatus === 'string' && prev.syncStatus ? prev.syncStatus : 'none'))));

  const lastAnchorMessageId = (completedTurn && (completedTurn.assistantMessageId || (completedTurn.assistantMessageIds && completedTurn.assistantMessageIds.at(-1))))
    || next.lastAnchorMessageId
    || prev.lastAnchorMessageId
    || '';

  return {
    version: 2,
    systemHash: nextSystemHash,
    systemClippedHash,
    systemFullConfirmed,
    systemPendingHash,
    systemSentChars,
    systemDeliveryStatus,
    ...(systemPartial ? { systemPartial } : {}),
    ...(systemSectionHashes !== null ? { systemSectionHashes } : {}),
    ...(systemSectionHashes !== null && systemExplicitHash ? { systemExplicitHash } : {}),
    systemIncluded: Boolean(next.systemIncluded),
    systemShed: Boolean(next.systemShed),
    systemClipped: Boolean(next.systemClipped),
    deliveryKind: next.deliveryKind || prev.deliveryKind || 'user',
    includedMessageIds: uniqueBounded(next.includedMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    syncIncludedMessageIds: uniqueBounded(next.syncIncludedMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    clippedSyncMessageIds: uniqueBounded(next.clippedSyncMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    summaryMessageIds: uniqueBounded(next.summaryMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    clippedSummaryMessageIds: uniqueBounded(next.clippedSummaryMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    injectionIncludedMessageIds: uniqueBounded(next.injectionIncludedMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    clippedInjectionMessageIds: uniqueBounded(next.clippedInjectionMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    targetMessageIds: uniqueBounded(next.targetMessageIds || [], MAX_RECEIPT_MESSAGE_IDS),
    deliveredPairs: uniquePairsBounded(next.deliveredPairs || [], MAX_RECEIPT_PAIRS),
    clippedPairs: uniquePairsBounded(next.clippedPairs || [], MAX_RECEIPT_PAIRS),
    deliveredContextHashes: uniqueBounded(next.deliveredContextHashes || [], MAX_RECEIPT_CONTEXT_HASHES),
    clippedContextHashes: uniqueBounded(next.clippedContextHashes || [], MAX_RECEIPT_CONTEXT_HASHES),
    mergedDeliveredMessageIds,
    mergedDeliveredPairs,
    mergedDeliveredContextHashes,
    mergedClippedMessageIds,
    mergedClippedPairs,
    mergedClippedContextHashes,
    mergedSummaryMessageIds,
    mergedClippedSummaryMessageIds,
    ...(partialInjections.length > 0 ? { partialInjections } : {}),
    lastAnchorMessageId: String(lastAnchorMessageId || ''),
    syncGroupCount: Number.isInteger(next.syncGroupCount) ? next.syncGroupCount : 0,
    syncTurnCount: Number.isInteger(next.syncTurnCount) ? next.syncTurnCount : 0,
    syncClippedGroupCount,
    syncHistoryGap,
    syncStatus,
    omittedSyncGroupCount,
    omittedSyncMessageIds,
    injectionShed: Boolean(next.injectionShed),
    injectionClipped: Boolean(next.injectionClipped),
    userClipped: Boolean(next.userClipped),
    userTruncatedChars: Number.isInteger(next.userTruncatedChars) ? next.userTruncatedChars : 0,
    promptChars: Number.isInteger(next.promptChars) ? next.promptChars : 0,
    maxPromptChars: Number.isInteger(next.maxPromptChars) ? next.maxPromptChars : MAX_PROMPT_CHARS,
    mentionName: String(next.mentionName || ''),
    isFirstBoundMessage: Boolean(next.isFirstBoundMessage),
  };
}

export function buildContextReceipt({
  prevReceipt = null,
  systemHash = '',
  systemClippedHash = '',
  systemFullConfirmed = undefined,
  systemPendingHash = '',
  systemSentChars = 0,
  systemDeliveryStatus = undefined,
  systemPartial = undefined,
  systemSectionHashes = undefined,
  systemExplicitHash = undefined,
  systemIncluded = false,
  systemShed = false,
  systemClipped = false,
  deliveryKind = 'user',
  targetMessageIds = [],
  syncIncludedMessageIds = [],
  clippedSyncMessageIds = [],
  summaryMessageIds = [],
  clippedSummaryMessageIds = [],
  injectionIncludedMessageIds = [],
  clippedInjectionMessageIds = [],
  partialInjections = [],
  completedPartialIds = [],
  completedPartialHashes = [],
  deliveredPairs = [],
  clippedPairs = [],
  deliveredContextHashes = [],
  clippedContextHashes = [],
  syncGroupCount = 0,
  syncTurnCount = 0,
  syncClippedGroupCount = 0,
  syncStatus = undefined,
  omittedSyncGroupCount = 0,
  omittedSyncMessageIds = [],
  injectionShed = false,
  injectionClipped = false,
  userClipped = false,
  userTruncatedChars = 0,
  promptChars = 0,
  mentionName = '',
  isFirstBoundMessage = false,
} = {}) {
  const partialIdSet = new Set([
    ...partialInjections.map((p) => p && p.id).filter(Boolean),
    ...clippedSyncMessageIds,
    ...clippedInjectionMessageIds,
  ].map((id) => String(id || '').trim()).filter(Boolean));
  // Never promote a clipped or still-partial message ID into full `includedMessageIds`
  // even if it serves as the physical anchor in `targetMessageIds`.
  const fullTargetMessageIds = targetMessageIds.filter((id) => !partialIdSet.has(String(id || '').trim()));
  const includedMessageIds = uniqueBounded(
    [...syncIncludedMessageIds, ...injectionIncludedMessageIds, ...fullTargetMessageIds],
    MAX_RECEIPT_MESSAGE_IDS,
  );
  const lastAnchorMessageId = (
    targetMessageIds.length > 0
      ? targetMessageIds[targetMessageIds.length - 1]
      : (injectionIncludedMessageIds.length > 0
          ? injectionIncludedMessageIds[injectionIncludedMessageIds.length - 1]
          : (clippedInjectionMessageIds.length > 0
              ? clippedInjectionMessageIds[clippedInjectionMessageIds.length - 1]
              : (syncIncludedMessageIds.length > 0
                  ? syncIncludedMessageIds[syncIncludedMessageIds.length - 1]
                  : (clippedSyncMessageIds.length > 0 ? clippedSyncMessageIds[clippedSyncMessageIds.length - 1] : ''))))
  );

  return mergeContextReceipts(prevReceipt, {
    systemHash,
    systemClippedHash,
    systemFullConfirmed,
    systemPendingHash,
    systemSentChars,
    systemDeliveryStatus,
    systemPartial,
    systemSectionHashes,
    systemExplicitHash,
    systemIncluded,
    systemShed,
    systemClipped,
    deliveryKind,
    includedMessageIds,
    syncIncludedMessageIds,
    clippedSyncMessageIds,
    summaryMessageIds,
    clippedSummaryMessageIds,
    injectionIncludedMessageIds,
    clippedInjectionMessageIds,
    partialInjections,
    completedPartialIds,
    completedPartialHashes,
    targetMessageIds,
    deliveredPairs,
    clippedPairs,
    deliveredContextHashes,
    clippedContextHashes,
    lastAnchorMessageId,
    syncGroupCount,
    syncTurnCount,
    syncClippedGroupCount,
    syncStatus,
    omittedSyncGroupCount,
    omittedSyncMessageIds,
    injectionShed,
    injectionClipped,
    userClipped,
    userTruncatedChars,
    promptChars,
    maxPromptChars: MAX_PROMPT_CHARS,
    mentionName,
    isFirstBoundMessage,
  });
}

export { escapeAttr, escapeXmlTagContent, clipHeadTail };
