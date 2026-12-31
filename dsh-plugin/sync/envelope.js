// Symmetric prompt envelope codec, structured injection formatter, outbound image extractor,
// and V2 receipt-aware prompt builder.
//
// Implementation is modularized across:
//   - ./messages.js : DSH 0.4 message extraction, source classification, logical turn collection
//   - ./context.js  : Effective system prompt folding, atomic cross-model sync grouping & receipts
//   - ./envelope.js : XML envelope formatters, symmetric wrapper stripping, buildGeminiOutboundPrompt

import path from 'node:path';

import {
  ACTIVE_INJECTION_SOURCE_KINDS,
  DEFAULT_MCP_MENTION_NAME,
  GEMINI_CDP_PROVIDER_ID,
  HUMAN_USER_SOURCE_KINDS,
  PASSIVE_SOURCE_KINDS,
  classifyMessageOrigin,
  clipHeadTail,
  collectDshConversationTurns,
  collectSyncableMessages,
  escapeAttr,
  escapeXmlTagContent,
  extractMessageFiles,
  extractMessageImages,
  extractMessageText,
  extractMidTurnInjections,
  extractPlainTextFromMessage,
  findLastGenuineUserIndex,
  formatFileAttachmentTag,
  formatImageAttachmentTag,
  hashText,
  isPassiveSnapshotInjection,
  isSyntheticSystemUserMessage,
  isToolContinuationMessages,
  isWebSyncAssistantMessageId,
  isWebSyncUserMessageId,
  normalizeForHash,
  renderTextWithAttachments,
  stripDshPromptWrappers,
} from './messages.js';

import {
  MAX_PARTIAL_CHUNKS,
  MAX_PROMPT_CHARS,
  MAX_RECEIPT_PARTIALS,
  MAX_RUNTIME_ITEM_CHARS,
  MAX_SYNC_CHARS,
  MAX_SYNC_CHECKPOINT_CHARS,
  MAX_SYNC_TURNS,
  MAX_SYSTEM_CHARS,
  MAX_SYSTEM_SECTION_COUNT,
  buildContextReceipt,
  buildCrossModelSyncSectionFromGroups,
  computePartialDeliverySlice,
  extractEffectiveSystemPrompt,
  fitRenderedSlice,
  formatSystemContextDelta,
  fragmentAttrs,
  fragmentBody,
  getItemPartialState,
  groupMessagesIntoLogicalTurns,
  isInjectionItemClipped,
  isInjectionItemConfirmed,
  isInjectionItemHandled,
  mergeContextReceipts,
  planSystemContextDelivery,
  readConfirmedContextState,
  renderSystemSlice,
  selectUnsyncedGroups,
} from './context.js';

// Independent of the binding-store and sync-ledger schema versions.
export const PROMPT_FORMAT_VERSION = 3;

export {
  ACTIVE_INJECTION_SOURCE_KINDS,
  DEFAULT_MCP_MENTION_NAME,
  GEMINI_CDP_PROVIDER_ID,
  HUMAN_USER_SOURCE_KINDS,
  MAX_PARTIAL_CHUNKS,
  MAX_PROMPT_CHARS,
  MAX_RECEIPT_PARTIALS,
  MAX_SYNC_CHARS,
  MAX_SYNC_CHECKPOINT_CHARS,
  MAX_SYNC_TURNS,
  MAX_SYSTEM_CHARS,
  MAX_SYSTEM_SECTION_COUNT,
  PASSIVE_SOURCE_KINDS,
  classifyMessageOrigin,
  clipHeadTail,
  collectDshConversationTurns,
  collectSyncableMessages,
  computePartialDeliverySlice,
  escapeXmlTagContent,
  extractEffectiveSystemPrompt,
  extractMessageFiles,
  extractMessageImages,
  extractMessageText,
  extractMidTurnInjections,
  extractPlainTextFromMessage,
  findLastGenuineUserIndex,
  formatFileAttachmentTag,
  formatImageAttachmentTag,
  formatSystemContextDelta,
  getItemPartialState,
  groupMessagesIntoLogicalTurns,
  hashText,
  isInjectionItemClipped,
  isInjectionItemConfirmed,
  isInjectionItemHandled,
  isPassiveSnapshotInjection,
  isSyntheticSystemUserMessage,
  isToolContinuationMessages,
  isWebSyncAssistantMessageId,
  isWebSyncUserMessageId,
  mergeContextReceipts,
  normalizeForHash,
  planSystemContextDelivery,
  readConfirmedContextState,
  renderTextWithAttachments,
  selectUnsyncedGroups,
  stripDshPromptWrappers,
};

export function buildFollowupEnvelope(receipt, items) {
  const prev = receipt && typeof receipt === 'object' ? receipt : {};
  const list = Array.isArray(items) ? items : [];
  const confirmedState = readConfirmedContextState({ contextReceipt: prev });
  const formatted = formatQueuedInjectionsResult(list, { confirmedState });
  const humanIds = list.filter((item) => item && item.isHumanUser).map((item) => item.id).filter(Boolean);
  const fullTargetIds = formatted.fullIds.filter((id) => humanIds.includes(id));
  const contextReceipt = mergeContextReceipts(prev, {
    ...prev,
    deliveryKind: humanIds.length ? 'user' : prev.deliveryKind,
    includedMessageIds: [...(Array.isArray(prev.includedMessageIds) ? prev.includedMessageIds : []), ...formatted.fullIds],
    targetMessageIds: [...(Array.isArray(prev.targetMessageIds) ? prev.targetMessageIds : []), ...fullTargetIds],
    injectionIncludedMessageIds: [...(Array.isArray(prev.injectionIncludedMessageIds) ? prev.injectionIncludedMessageIds : []), ...formatted.fullIds],
    clippedInjectionMessageIds: [...(Array.isArray(prev.clippedInjectionMessageIds) ? prev.clippedInjectionMessageIds : []), ...formatted.exhaustedIds],
    partialInjections: formatted.partialEntries,
    completedPartialIds: formatted.completedIds,
    completedPartialHashes: formatted.completedHashes,
    deliveredContextHashes: [...(Array.isArray(prev.deliveredContextHashes) ? prev.deliveredContextHashes : []), ...formatted.fullHashes],
    clippedContextHashes: [...(Array.isArray(prev.clippedContextHashes) ? prev.clippedContextHashes : []), ...formatted.exhaustedHashes],
    injectionClipped: Boolean(formatted.hasClipped),
    injectionShed: false,
  });
  return { promptText: formatted.text, contextReceipt };
}

function isHumanSteeringItem(it) {
  return Boolean(it && (it.kind === 'steering' || it.kind === 'user-question-reply' || it.isHumanUser === true));
}

function itemContentHash(it) {
  if (!it) return '';
  if (typeof it.hash === 'string' && it.hash) return it.hash;
  if (typeof it.contentHash === 'string' && it.contentHash) return it.contentHash;
  return hashText(normalizeForHash(it.plainText || it.text || ''));
}

// A runtime item can be present in both the host transcript and a queued
// follow-up. Never deduplicate human turns, attachments or distinct notices
// by prose. Only the latest explicitly identified clock snapshot is useful.
function compactRuntimeItems(items, later = []) {
  const seen = new Map();
  let clockSeen = false;
  const keep = it => {
    if (!it || isHumanSteeringItem(it) || it.role === 'assistant' || it.role === 'tool'
      || it.files?.length || it.images?.length || it.isCompactionCheckpoint) return true;
    if (it.isPassive && it.sourceKind === 'time-context' && it.sourceForm === 'snapshot') {
      if (clockSeen) return false;
      clockSeen = true;
    }
    if (!it.id || it.sourceKind === 'system-prompt') return true;
    const prev = seen.get(it.id);
    if (prev && prev.role === it.role && (prev.sourceKind || '') === (it.sourceKind || '')
      && (prev.plainText ?? prev.text) === (it.plainText ?? it.text)) return false;
    seen.set(it.id, it);
    return true;
  };
  for (const item of later) keep(item);
  return items.slice().reverse().filter(keep).reverse();
}

/**
 * Render mid-turn runtime context injections (subagent messages, developer/system notices,
 * passive snapshots, steering) and return exact full / partial / exhausted IDs and hashes.
 *
 * When a non-human item exceeds `maxItemChars`, emits head+tail on turn 1 and records a
 * compact `{ id?, hash, total, next, end, steps }` range cursor (zero raw text) so the
 * next turn genuinely delivers the missing middle segment (bounded at `MAX_PARTIAL_CHUNKS`).
 * Real user steering (`kind === 'steering'` or `'user-question-reply'`) is never clipped.
 */
export function formatQueuedInjectionsResult(items = [], options = {}) {
  items = compactRuntimeItems(Array.isArray(items) ? items : []);
  const { maxItemChars = MAX_RUNTIME_ITEM_CHARS, budget = MAX_PROMPT_CHARS } = options;
  const render = cap => renderInjections(items, { ...options, maxItemChars: cap });
  const result = render(maxItemChars);
  if (result.text.length <= budget || options.allowItemClip === false || !items.some(it => it && !isHumanSteeringItem(it))) return result;
  // If even the smallest excerpt cannot fit, let the caller defer the group
  // or reject the request. In particular, never trim real user steering.
  return fitRenderedSlice(121, Math.min(maxItemChars - 1, budget), render, trial => trial.text.length <= budget) || result;
}

function renderInjections(items, {
  maxItemChars,
  allowItemClip = true,
  sessionAlias = '',
  confirmedState = null,
} = {}) {
  const list = Array.isArray(items) ? items.filter((it) => it && (it.text || it.plainText || (Array.isArray(it.files) && it.files.length > 0) || (Array.isArray(it.images) && it.images.length > 0))) : [];
  if (list.length === 0) {
    return {
      text: '',
      fullIds: [],
      clippedIds: [],
      exhaustedIds: [],
      fullHashes: [],
      clippedHashes: [],
      exhaustedHashes: [],
      partialEntries: [],
      completedIds: [],
      completedHashes: [],
      hasClipped: false,
    };
  }

  const batch = list.length > 1 && list.every(it => !isHumanSteeringItem(it));

  const fullIds = [];
  const clippedIds = [];
  const exhaustedIds = [];
  const fullHashes = [];
  const clippedHashes = [];
  const exhaustedHashes = [];
  const partialEntries = [];
  const completedIds = [];
  const completedHashes = [];
  let hasClipped = false;

  const body = list.map(it => {
    const isHumanItem = isHumanSteeringItem(it);
    const id = typeof it.id === 'string' ? it.id.trim() : '';
    const h = itemContentHash(it);
    const prevPartial = (!isHumanItem && confirmedState) ? getItemPartialState(it, confirmedState) : null;
    const shouldClipCap = (allowItemClip && !isHumanItem && maxItemChars > 0) ? maxItemChars : 0;

    let sliceMeta;
    let fragment;
    const { rendered } = renderTextWithAttachments(it, {
      sessionAlias,
      escapeText(prose) {
        if (!prevPartial && (!shouldClipCap || prose.length <= shouldClipCap)) return escapeXmlTagContent(prose);
        // A larger budget may now fit all the text. A matching cursor still
        // takes precedence so only the missing middle is sent.
        sliceMeta = computePartialDeliverySlice(prose, shouldClipCap || MAX_RUNTIME_ITEM_CHARS, prevPartial, { id, hash: h });
        fragment = fragmentBody(prose, sliceMeta);
        return fragment;
      },
    });
    const { isContinuation, isComplete = true, clipped: isClipped, exhausted: isExhausted, nextPartial } = sliceMeta || {};
    // File and image references accompanied the first fragment.
    const finalRendered = isContinuation ? fragment : rendered;

    if (isComplete) {
      if (id) {
        fullIds.push(id);
        if (isContinuation) completedIds.push(id);
      }
      if (h) {
        fullHashes.push(h);
        if (isContinuation) completedHashes.push(h);
      }
    } else {
      hasClipped = true;
      if (id) clippedIds.push(id);
      if (h) clippedHashes.push(h);
      if (nextPartial) {
        partialEntries.push(nextPartial);
      } else if (isExhausted) {
        if (id) {
          exhaustedIds.push(id);
          completedIds.push(id);
        }
        if (h) {
          exhaustedHashes.push(h);
          completedHashes.push(h);
        }
      }
    }

    if (isHumanItem) return `<dsh-steer>${finalRendered}</dsh-steer>`;
    const tag = batch ? 'notice' : 'dsh-notice';
    let attrs = it.sourceKind ? ` source="${escapeAttr(it.sourceKind)}"` : '';
    if (it.isPassive) attrs += ' passive="true"';
    attrs += fragmentAttrs(h, id, sliceMeta, prevPartial);
    if (isContinuation) attrs += ' continuation="true"';
    if (isClipped) attrs += ' clipped="true"';
    return `<${tag}${attrs}>${finalRendered}</${tag}>`;
  }).join('\n');

  return {
    text: batch ? `<dsh-notices>\n${body}\n</dsh-notices>` : body,
    fullIds,
    clippedIds,
    exhaustedIds,
    fullHashes,
    clippedHashes,
    exhaustedHashes,
    partialEntries,
    completedIds,
    completedHashes,
    hasClipped,
  };
}

/**
 * Standardized structured envelope for mid-turn runtime context injections
 * (subagent messages, developer/system notices, passive snapshots, steering).
 */
export function formatQueuedInjectionsPrompt(items = [], opts = {}) {
  return formatQueuedInjectionsResult(items, opts).text;
}

/**
 * Standardized ordered manifest mapping CDP-uploaded images (1..N) to their exact local paths
 * and metadata, supporting both DSH user attachments and deferred `read_image` tool deliveries.
 */
export function formatImageDeliveryManifest(images = [], {
  source = 'read_image',
  delivery = 'cdp-native-upload',
  nonUser = source === 'read_image',
  offset = 0,
} = {}) {
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  if (list.length === 0) return '';
  const lines = list.map((img, idx) => {
    const order = offset + idx + 1;
    const p = String(img.path || img.hostPath || '').trim();
    const name = String(img.name || (p ? path.basename(p) : `image-${order}`)).trim();
    const fields = [`name="${escapeAttr(name)}"`];
    if (p) fields.push(`path="${escapeAttr(p)}"`);
    if (img.width && img.height) fields.push(`size="${escapeAttr(`${img.width}x${img.height}`)}"`);
    if (img.mimeType) fields.push(`mime="${escapeAttr(img.mimeType)}"`);
    if (img.callId) fields.push(`call_id="${escapeAttr(img.callId)}"`);
    if (img.status && img.status !== 'uploaded') fields.push(`status="${escapeAttr(img.status)}"`);
    return `${order}. ${fields.join(' ')}`;
  });

  const attrs = [
    `source="${escapeAttr(source)}"`,
    `count="${list.length}"`,
    `delivery="${escapeAttr(delivery)}"`,
    ...(nonUser ? ['non_user="true"'] : []),
  ].join(' ');

  const headerNote = source === 'read_image'
    ? (delivery === 'cdp-native-upload'
      ? '工具补发的原图按下列路径排序，请继续分析。'
      : '工具原图上传失败，仅提供路径和元数据。')
    : (delivery === 'cdp-native-upload'
      ? '用户附图按清单排序。'
      : '用户附图上传失败，仅有附件清单。');

  return [
    `<dsh-images ${attrs}>`,
    headerNote,
    ...lines,
    '</dsh-images>',
  ].join('\n');
}

function toInjectionItem(t) {
  const isHuman = Boolean(t.isHumanUser);
  const kind = isHuman
    ? (t.sourceKind === 'user-question-reply' ? 'user-question-reply' : 'steering')
    : ((t.classification && t.classification.injectionKind) || t.injectionKind || 'context');
  return {
    id: t.id || '',
    role: t.role,
    kind,
    sourceKind: t.sourceKind || '',
    sourceForm: t.sourceForm || '',
    text: t.text,
    ...(typeof t.plainText === 'string' ? { plainText: t.plainText } : {}),
    ...(Array.isArray(t.files) && t.files.length > 0 ? { files: t.files } : {}),
    ...(Array.isArray(t.images) && t.images.length > 0 ? { images: t.images } : {}),
    hash: t.contentHash || hashText(normalizeForHash(t.plainText || t.text)),
    isHumanUser: isHuman,
    isPassive: Boolean(t.isPassive),
  };
}

function renderPendingUserSection(userTurns, { sessionAlias = '' } = {}) {
  if (!Array.isArray(userTurns) || userTurns.length === 0) return '';
  const renderOne = (t) => renderTextWithAttachments(t, {
    sessionAlias,
    omitNativeImageHints: true,
  }).rendered;
  if (userTurns.length === 1) {
    return renderOne(userTurns[0]);
  }
  const parts = [];
  for (let i = 0; i < userTurns.length; i += 1) {
    const t = userTurns[i];
    if (!t) continue;
    const body = renderOne(t);
    if (!body) continue;
    if (i === 0) {
      parts.push(body);
    } else {
      parts.push(`<dsh-steer>${body}</dsh-steer>`);
    }
  }
  return parts.join('\n\n');
}

function isPreviousUserAlreadySynced(lastUserTurn, lastAssistantTurn, confirmedState, binding) {
  if (!lastUserTurn) return false;
  if (lastAssistantTurn && lastAssistantTurn.provider === GEMINI_CDP_PROVIDER_ID) return true;
  if (lastUserTurn.id && confirmedState.confirmedMessageIds.has(lastUserTurn.id)) return true;
  if (lastAssistantTurn && lastAssistantTurn.id && confirmedState.confirmedMessageIds.has(lastAssistantTurn.id)) return true;
  if (lastUserTurn.contentHash && lastAssistantTurn && lastAssistantTurn.contentHash) {
    const pairKey = `${lastUserTurn.contentHash}:${lastAssistantTurn.contentHash}`;
    if (confirmedState.confirmedPairHashes.has(pairKey)) return true;
  }
  // Presence of an assistant reply from another local model does NOT prove
  // this user turn was ever delivered to the bound Gemini Web chat.
  return false;
}

// Scope a bridge call to one physical submission. Keep the routing hint in
// the protocol wrapper so it never becomes part of an imported user question.
export function toolRouteHint(alias, route) {
  return `本轮本机工具必传 dsh_session="${escapeAttr(alias)}~lmcp~${route}"，勿沿用之前的值。`;
}

export function buildGeminiOutboundPrompt({
  messages = [],
  system = '',
  binding = null,
  sessionId = '',
  sessionAlias = '',
  sessionMeta = null,
  toolRoute = '',
  mcpMentionName = DEFAULT_MCP_MENTION_NAME,
  queuedPassiveInjections = [],
  resolveAttachmentPath = null,
  allowUserTruncation = false,
} = {}) {
  const targetAlias = sessionAlias || sessionId;
  const effectiveSystem = extractEffectiveSystemPrompt({ system, messages });
  const turns = collectSyncableMessages(messages, {
    resolveAttachmentPath,
    sessionAlias: targetAlias,
    omitNativeImageHints: true,
    mcpMentionName,
  });

  const isFirstBoundMessage = !binding || !binding.chatUrl;
  const confirmedState = readConfirmedContextState(binding);
  const lastUserIdx = findLastGenuineUserIndex(turns);
  let lastAssistantIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }

  const filterUnconfirmedInjections = (items) => (
    isFirstBoundMessage
      ? items
      : items.filter((it) => !isInjectionItemHandled(it, confirmedState))
  );

  // Classify post-assistant messages (skip system prompt messages folded into system slot)
  const postAssistantTurns = lastAssistantIdx >= 0
    ? turns.slice(lastAssistantIdx + 1).filter(
        (t) => !(t.role === 'system' && effectiveSystem.consumedRawIndices.has(t.rawIndex)),
      )
    : [];
  const postAssistantHumanUsers = postAssistantTurns.filter((t) => t.role === 'user' && t.isHumanUser);
  const postAssistantInjections = postAssistantTurns.filter(
    (t) => (t.role === 'developer' || t.role === 'system' || (t.role === 'user' && !t.isHumanUser)),
  );
  const normalizedQueued = filterUnconfirmedInjections(
    (Array.isArray(queuedPassiveInjections) ? queuedPassiveInjections : []).filter((it) => it && (it.text || it.plainText)),
  );

  let deliveryKind = 'user';
  let latestUserSection = '';
  let outboundImages = [];
  let priorTurns = [];
  let trailingInjections = [];
  let targetMessageIds = [];
  let targetInjections = [];

  const selectInjectionDelivery = (basePriorTurns, rawPostInjections) => {
    const injItems = compactRuntimeItems(filterUnconfirmedInjections([
      ...normalizedQueued,
      ...rawPostInjections.map(toInjectionItem),
    ]));
    if (injItems.length === 0) {
      throw new Error('No unconfirmed user message or runtime injection to deliver; refusing to resend.');
    }
    const activeItems = injItems.filter((it) => !it.isPassive);
    targetInjections = activeItems.length > 0 ? activeItems : injItems;
    deliveryKind = 'injection';
    priorTurns = basePriorTurns;
    targetMessageIds = targetInjections.map((it) => it.id).filter(Boolean);
  };

  if (postAssistantHumanUsers.length > 0 || (lastAssistantIdx === -1 && lastUserIdx !== -1 && turns[lastUserIdx].isHumanUser)) {
    // Normal human user turn (possibly with multiple unconfirmed steering appends after last assistant)
    const candidateUsers = lastAssistantIdx >= 0
      ? postAssistantHumanUsers
      : turns.filter((t) => t.role === 'user' && t.isHumanUser);

    // On a new binding, all candidate users in this window are unsent to the new chat;
    // on an existing binding, never fall back to resending already-confirmed user IDs.
    const unconfirmedUsers = isFirstBoundMessage
      ? candidateUsers
      : candidateUsers.filter((t) => !(t.id && confirmedState.confirmedMessageIds.has(t.id)));

    if (unconfirmedUsers.length === 0) {
      const lastConfirmedIdx = turns.indexOf(candidateUsers[candidateUsers.length - 1]);
      const trailingActive = turns.slice(lastConfirmedIdx + 1).filter((t) => {
        if (t.role === 'system' && effectiveSystem.consumedRawIndices.has(t.rawIndex)) return false;
        if (t.role === 'developer' || t.role === 'system') return !t.isPassive;
        if (t.role === 'user' && !t.isHumanUser) return !t.isPassive;
        return false;
      });
      const basePrior = turns.slice(0, lastConfirmedIdx + 1);
      const unconfirmedTrailing = filterUnconfirmedInjections(trailingActive.map(toInjectionItem));
      if (unconfirmedTrailing.length > 0 || normalizedQueued.length > 0) {
        selectInjectionDelivery(basePrior, trailingActive);
      } else {
        throw new Error('All user messages are already confirmed delivered; refusing to resend confirmed user turn.');
      }
    } else {
      const firstTargetIdx = turns.indexOf(unconfirmedUsers[0]);
      deliveryKind = 'user';
      latestUserSection = renderPendingUserSection(unconfirmedUsers, { sessionAlias: targetAlias });
      outboundImages = unconfirmedUsers.flatMap((t) => (Array.isArray(t.images) ? t.images : []));
      targetMessageIds = unconfirmedUsers.map((t) => t.id).filter(Boolean);
      priorTurns = turns.slice(0, firstTargetIdx);

      // Preserve unconfirmed active runtime notices / developer messages that arrived between or after target user message(s)
      const betweenAndAfter = turns
        .slice(firstTargetIdx + 1)
        .filter((t) => {
          if (unconfirmedUsers.includes(t)) return false;
          if (t.role === 'system' && effectiveSystem.consumedRawIndices.has(t.rawIndex)) return false;
          if (t.role === 'developer' || t.role === 'system') return !t.isPassive;
          // Keep active notices (subagent-settled, agent-message, skill-invocation, etc.);
          // do NOT pollute the user turn with trailing passive time-context snapshots.
          if (t.role === 'user' && !t.isHumanUser) return !t.isPassive;
          return false;
        });
      trailingInjections = filterUnconfirmedInjections(betweenAndAfter.map(toInjectionItem));
    }
  } else if (postAssistantInjections.length > 0 || (lastAssistantIdx >= 0 && normalizedQueued.length > 0)) {
    // Injection-only turn after the last assistant response: NEVER re-send the old user prompt!
    selectInjectionDelivery(turns.slice(0, lastAssistantIdx + 1), postAssistantInjections);
  } else if (lastUserIdx !== -1) {
    const lastUserTurn = turns[lastUserIdx];
    const lastAssistantTurn = lastAssistantIdx >= 0 ? turns[lastAssistantIdx] : null;
    if (lastAssistantTurn && isPreviousUserAlreadySynced(lastUserTurn, lastAssistantTurn, confirmedState, binding)) {
      throw new Error('No new user message or runtime injection after last assistant response; refusing to resend previous user turn.');
    }
    if (!lastUserTurn.isHumanUser) {
      selectInjectionDelivery(turns.slice(0, lastUserIdx), [lastUserTurn]);
    } else {
      deliveryKind = 'user';
      latestUserSection = renderPendingUserSection([lastUserTurn], { sessionAlias: targetAlias });
      outboundImages = Array.isArray(lastUserTurn.images) ? lastUserTurn.images : [];
      targetMessageIds = lastUserTurn.id ? [lastUserTurn.id] : [];
      priorTurns = turns.slice(0, lastUserIdx);
    }
  } else {
    throw new Error('No user message found in request.');
  }

  const computedSystemHash = effectiveSystem.hash;
  const resetSystem = isFirstBoundMessage || confirmedState.resendAfterFork;
  const lastSystemHash = resetSystem ? '' : confirmedState.lastSystemHash;
  const lastSystemClippedHash = resetSystem ? '' : confirmedState.lastSystemClippedHash;
  const lastSystemSectionHashes = resetSystem ? null : confirmedState.lastSystemSectionHashes;
  const lastSystemExplicitHash = resetSystem ? '' : confirmedState.lastSystemExplicitHash;
  const systemPlan = planSystemContextDelivery(effectiveSystem, confirmedState, { isFirstBoundMessage });
  const alreadyDeliveredSystemFull = systemPlan.alreadyDeliveredFull;
  const alreadyDeliveredSystemClipped = systemPlan.alreadyDeliveredClipped;
  const shouldIncludeSystem = systemPlan.shouldInclude;
  const systemPayloadText = systemPlan.payloadText;
  const systemPayloadHash = systemPlan.payloadHash;

  let mentionName = '';
  let bindingSection = '';
  // Re-attach the connector mention on every DSH-originated message: Gemini Web can silently
  // drop a connector between turns (or after a long idle period), so relying on the first
  // bound message alone makes tools disappear until the user re-@s.
  if (sessionAlias || sessionId) {
    const cleanMention = String(mcpMentionName || '').trim().replace(/^@+/, '') || DEFAULT_MCP_MENTION_NAME;
    if (cleanMention) mentionName = cleanMention;
  }
  // A fork may have removed the original protocol and isolation rules.
  if (resetSystem && (sessionAlias || sessionId)) {
    const targetSession = sessionAlias || sessionId;
    const attrs = [`session="${escapeAttr(targetSession)}"`];
    if (sessionId && sessionId !== targetSession) attrs.push(`session_id="${escapeAttr(sessionId)}"`);
    if (sessionMeta && sessionMeta.cwd) attrs.push(`cwd="${escapeAttr(sessionMeta.cwd)}"`);
    if (sessionMeta && sessionMeta.remoteHost) attrs.push(`remote_host="${escapeAttr(sessionMeta.remoteHost)}"`);
    bindingSection = [
      `<dsh-bind ${attrs.join(' ')}>`,
      toolRoute ? `严禁跨会话。${toolRouteHint(targetSession, toolRoute)}`
        : `严禁跨会话。本机工具必传 dsh_session="${escapeAttr(targetSession)}"。`,
      'dsh-system 的 full 替换全部，patch 仅增改 set 或删除 remove，continue 按 ref 和 part 补齐 gap。',
      'history 是历史，notice 是运行通知，passive 仅供参考，steer 是用户补充。',
      '</dsh-bind>',
    ].join('\n');
  } else if (toolRoute && targetAlias) {
    bindingSection = `<dsh-bind>${toolRouteHint(targetAlias, toolRoute)}</dsh-bind>`;
  }

  const systemMode = systemPlan.strategy === 'delta' ? 'patch' : 'full';
  let systemClipped = false;
  let systemShrunkForBudget = false;
  let systemShed = false;
  let systemSection = '';
  let systemSliceMeta = null;
  const prevSystemPartial = resetSystem ? null : confirmedState.lastSystemPartial;
  function renderSystem(cap) {
    const slice = computePartialDeliverySlice(systemPayloadText, cap, prevSystemPartial, { hash: systemPayloadHash });
    const mode = slice.isContinuation ? 'continue' : systemMode;
    const attrs = fragmentAttrs(systemPayloadHash, '', slice, prevSystemPartial);
    const body = renderSystemSlice(systemPlan, slice, prevSystemPartial);
    return { slice, section: `<dsh-system mode="${mode}"${attrs}>\n${body}\n</dsh-system>` };
  }
  if (shouldIncludeSystem) {
    ({ slice: systemSliceMeta, section: systemSection } = renderSystem(MAX_SYSTEM_CHARS));
    systemClipped = systemSliceMeta.clipped;
  }

  // Atomic logical-group selection for cross-model sync (new bindings carry full prior context)
  const syncRenderOpts = {
    includeGeminiHistory: isFirstBoundMessage,
    confirmedState: isFirstBoundMessage ? null : confirmedState,
  };
  const pendingItems = deliveryKind === 'user' ? [...normalizedQueued, ...trailingInjections] : targetInjections;
  // Legacy watermarks count raw transcript positions. Removing a duplicate
  // before applying that cutoff could silently skip the next unsent turn.
  const useRawCount = !isFirstBoundMessage && !confirmedState.hasReceipt
    && (binding?.lastSyncedCount > 0 || binding?.syncLedger?.watermark?.dshTurnCount > 0);
  const history = useRawCount ? priorTurns : compactRuntimeItems(priorTurns, pendingItems);
  const { unsyncedGroups } = selectUnsyncedGroups(history, binding, {
    consumedSystemIndices: effectiveSystem.consumedRawIndices,
    isFirstBoundMessage,
  });
  let syncBuild = buildCrossModelSyncSectionFromGroups(unsyncedGroups, MAX_SYNC_CHARS, syncRenderOpts);
  let syncSection = syncBuild.section;

  // Piggyback queued passive injections + active trailing notices (only when deliveryKind === 'user',
  // because when deliveryKind === 'injection' they are already rendered as latestUserSection).
  const piggybackInjections = deliveryKind === 'user'
    ? pendingItems.filter((it) => it && (it.text || it.plainText || it.files?.length || it.images?.length))
    : [];
  const injectionOptions = {
    sessionAlias: targetAlias, confirmedState: syncRenderOpts.confirmedState,
    budget: MAX_PROMPT_CHARS - (bindingSection ? bindingSection.length + 2 : 0),
  };
  let injectionResult = formatQueuedInjectionsResult(deliveryKind === 'user' ? piggybackInjections : targetInjections, injectionOptions);
  if (deliveryKind === 'injection') latestUserSection = injectionResult.text;
  let injectionSection = deliveryKind === 'user' ? injectionResult.text : '';
  let injectionShed = false;
  let injectionClipped = injectionResult.hasClipped;

  const imageManifestSection = outboundImages.length > 0
    ? formatImageDeliveryManifest(outboundImages, {
        source: 'user-attachment',
        delivery: 'cdp-native-upload',
        nonUser: false,
      })
    : '';

  let userSection = latestUserSection;
  let userClipped = false;
  let userTruncatedChars = 0;

  const assemble = () => [
    bindingSection,
    systemSection,
    syncSection,
    injectionSection,
    imageManifestSection,
    userSection,
  ].filter(Boolean).join('\n\n');

  let promptText = assemble();
  if (promptText.length > MAX_PROMPT_CHARS) {
    const excess = () => Math.max(0, assemble().length - MAX_PROMPT_CHARS);

    // 1. Shrink <dsh-history> using whole-group atomic trimming
    if (syncSection && excess() > 0) {
      const avail = syncSection.length - excess();
      syncBuild = avail > 120
        ? buildCrossModelSyncSectionFromGroups(unsyncedGroups, Math.max(0, avail - 16), syncRenderOpts)
        : buildCrossModelSyncSectionFromGroups(unsyncedGroups, 0, syncRenderOpts);
      syncSection = syncBuild.section;
    }

    // 2. Size the actual escaped section. Keep the cursor from that exact
    // slice, never from a larger draft that did not make it to the page.
    if (systemSection && excess() > 0) {
      const avail = systemSection.length - excess();
      let fit = fitRenderedSlice(121, Math.min(MAX_SYSTEM_CHARS, avail), renderSystem, trial => trial.section.length <= avail);
      // A near-full user turn must not use up the remaining continuation
      // attempts on tiny fragments that a normal turn could deliver at once.
      if (fit?.slice.isContinuation && !fit.slice.isComplete
        && (fit.slice.text.length < 1024 || (fit.slice.exhausted && !systemSliceMeta.exhausted))) fit = null;
      systemSection = fit?.section || '';
      systemSliceMeta = fit?.slice;
      systemShed = !fit;
      systemClipped = Boolean(fit?.slice.clipped);
      systemShrunkForBudget = Boolean(fit);
    }

    // 3. Shrink piggyback notices by whole item before shedding
    if (injectionSection && excess() > 0) {
      const avail = injectionSection.length - excess();
      let rebuilt = null;
      // Prefer keeping newest / human steering items whole; drop oldest non-human items first.
      const kept = [];
      for (let i = piggybackInjections.length - 1; i >= 0; i -= 1) {
        const candidate = [piggybackInjections[i], ...kept];
        const trial = formatQueuedInjectionsResult(candidate, { ...injectionOptions, budget: avail });
        if (trial.text.length <= avail) {
          kept.unshift(piggybackInjections[i]);
          rebuilt = trial;
        }
      }
      if (rebuilt && rebuilt.text) {
        injectionResult = rebuilt;
        injectionSection = rebuilt.text;
        injectionClipped = rebuilt.hasClipped || kept.length < piggybackInjections.length;
      } else {
        // Not even one whole item fits: shed cleanly so unconfirmed items can catch up later.
        injectionResult = formatQueuedInjectionsResult([]);
        injectionSection = '';
        injectionShed = true;
        injectionClipped = false;
      }
    }

    // 4. Do NOT silently truncate genuine user input! Only clip when caller explicitly opts in.
    if (userSection && excess() > 0) {
      if (!allowUserTruncation) {
        const needed = assemble().length;
        const err = new RangeError(
          `Outbound prompt exceeds MAX_PROMPT_CHARS (${needed} > ${MAX_PROMPT_CHARS}) even after shedding sync, system, and runtime injections; refusing to silently truncate user input.`,
        );
        err.code = 'USER_PROMPT_TOO_LONG';
        err.promptChars = needed;
        err.maxPromptChars = MAX_PROMPT_CHARS;
        throw err;
      }
      const origLen = userSection.length;
      const avail = Math.max(0, userSection.length - excess());
      userSection = avail > 0 ? clipHeadTail(userSection, avail) : '';
      userClipped = true;
      userTruncatedChars = Math.max(0, origLen - avail);
    }

    promptText = assemble();
  }

  const systemActuallyIncluded = Boolean(systemSection);
  let confirmedSystemHash = lastSystemHash;
  let systemClippedHash = lastSystemClippedHash;
  let systemFullConfirmed = alreadyDeliveredSystemFull;
  let systemPendingHash = '';
  let systemSentChars = 0;
  let systemPartial = prevSystemPartial;
  let confirmedSystemSectionHashes = systemPlan.backfillSectionHashes ?? lastSystemSectionHashes;
  let confirmedSystemExplicitHash = systemPlan.backfillSectionHashes !== null ? systemPlan.backfillExplicitHash : lastSystemExplicitHash;
  let systemDeliveryStatus = alreadyDeliveredSystemFull
    ? 'full'
    : (alreadyDeliveredSystemClipped ? 'clipped' : 'none');

  if (shouldIncludeSystem) {
    if (systemActuallyIncluded && systemSliceMeta?.isComplete) {
      // Full system prompt delivered (either in one turn or after completing its missing middle chunk).
      confirmedSystemHash = computedSystemHash;
      confirmedSystemSectionHashes = systemPlan.targetSectionHashes;
      confirmedSystemExplicitHash = systemPlan.targetExplicitHash;
      systemClippedHash = '';
      systemFullConfirmed = true;
      systemPendingHash = '';
      systemSentChars = 0;
      systemPartial = null;
      systemDeliveryStatus = 'full';
    } else if (systemActuallyIncluded && systemSliceMeta && systemSliceMeta.nextPartial) {
      // Partial system prompt delivered: keep range cursor for real middle-segment catch-up.
      systemClippedHash = '';
      systemFullConfirmed = false;
      systemPendingHash = systemPayloadHash;
      systemSentChars = systemPayloadText.length - (systemSliceMeta.nextPartial.end - systemSliceMeta.nextPartial.next);
      systemPartial = systemSliceMeta.nextPartial;
      systemDeliveryStatus = systemShrunkForBudget ? 'shrunk' : 'clipped';
    } else if (systemActuallyIncluded && systemSliceMeta?.exhausted) {
      // Reached bounded chunk cap: stop auto-continuing without falsely claiming full delivery.
      systemClippedHash = computedSystemHash || systemPayloadHash;
      systemFullConfirmed = false;
      systemPendingHash = computedSystemHash || systemPayloadHash;
      systemSentChars = systemSliceMeta.text.length + (prevSystemPartial
        ? prevSystemPartial.total - (prevSystemPartial.end - prevSystemPartial.next) : 0);
      systemPartial = null;
      systemDeliveryStatus = 'clipped';
    } else if (systemShed) {
      systemFullConfirmed = false;
      // Nothing was sent. The page still holds the last partial update.
      systemPendingHash = prevSystemPartial?.hash || systemPayloadHash;
      systemSentChars = prevSystemPartial ? confirmedState.lastSystemSentChars : 0;
      systemDeliveryStatus = 'shed';
    }
  } else if (!resetSystem && !alreadyDeliveredSystemFull) {
    systemSentChars = confirmedState.lastSystemSentChars;
    systemPendingHash = confirmedState.lastSystemPendingHash;
    if (!shouldIncludeSystem && !alreadyDeliveredSystemClipped) {
      systemFullConfirmed = confirmedState.receipt?.systemFullConfirmed === true;
      systemDeliveryStatus = confirmedState.receipt?.systemDeliveryStatus || 'none';
    }
  }

  const omittedSyncMessageIds = syncBuild.omittedGroups
    .flatMap((g) => g.ids)
    .filter(Boolean);

  const contextReceipt = buildContextReceipt({
    prevReceipt: resetSystem ? null : confirmedState.receipt,
    systemHash: confirmedSystemHash,
    systemClippedHash,
    systemFullConfirmed,
    systemPendingHash,
    systemSentChars,
    systemDeliveryStatus,
    systemPartial,
    systemSectionHashes: confirmedSystemSectionHashes,
    systemExplicitHash: confirmedSystemExplicitHash,
    systemIncluded: systemActuallyIncluded,
    systemShed,
    systemClipped,
    deliveryKind,
    targetMessageIds,
    syncIncludedMessageIds: syncBuild.includedMessageIds,
    clippedSyncMessageIds: syncBuild.clippedSyncMessageIds,
    summaryMessageIds: syncBuild.summaryMessageIds,
    clippedSummaryMessageIds: syncBuild.clippedSummaryMessageIds,
    injectionIncludedMessageIds: deliveryKind === 'user' ? injectionResult.fullIds : [],
    clippedInjectionMessageIds: injectionResult.exhaustedIds,
    partialInjections: [...syncBuild.partialInjections, ...injectionResult.partialEntries],
    completedPartialIds: [...syncBuild.completedPartialIds, ...injectionResult.completedIds],
    completedPartialHashes: [...syncBuild.completedPartialHashes, ...injectionResult.completedHashes],
    deliveredPairs: syncBuild.deliveredPairs,
    clippedPairs: syncBuild.clippedPairs,
    deliveredContextHashes: [...syncBuild.deliveredContextHashes, ...injectionResult.fullHashes],
    clippedContextHashes: [...syncBuild.clippedContextHashes, ...injectionResult.exhaustedHashes],
    syncGroupCount: syncBuild.keptGroups.length,
    syncTurnCount: syncBuild.keptLineCount,
    syncClippedGroupCount: syncBuild.clippedGroupCount,
    syncStatus: syncBuild.syncStatus,
    omittedSyncGroupCount: syncBuild.omittedGroups.length,
    omittedSyncMessageIds,
    injectionShed,
    injectionClipped,
    userClipped,
    userTruncatedChars,
    promptChars: promptText.length,
    mentionName,
    isFirstBoundMessage,
  });

  return {
    promptText,
    mentionName,
    outboundImages,
    totalTurnsAfterReply: turns.length + 1,
    isFirstBoundMessage,
    systemHash: confirmedSystemHash,
    contextReceipt,
  };
}
