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
  getItemPartialState,
  groupMessagesIntoLogicalTurns,
  isInjectionItemClipped,
  isInjectionItemConfirmed,
  isInjectionItemHandled,
  mergeContextReceipts,
  planSystemContextDelivery,
  readConfirmedContextState,
  selectUnsyncedGroups,
} from './context.js';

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
  quietWithUser = false,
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

  const hasHumanSteering = list.some(isHumanSteeringItem);
  const allHumanSteering = list.every(isHumanSteeringItem);
  const allPassive = list.every((it) => !isHumanSteeringItem(it) && it.isPassive === true);
  const nonUserAttr = allHumanSteering ? 'false' : 'true';
  const originAttr = allHumanSteering ? 'dsh-user-steering' : 'dsh-runtime';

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

  const body = list.map((it, idx) => {
    const role = it.role || 'system';
    const kind = it.kind || 'context';
    const isHumanItem = isHumanSteeringItem(it);
    const id = typeof it.id === 'string' ? it.id.trim() : '';
    const h = itemContentHash(it);
    const prevPartial = (!isHumanItem && confirmedState) ? getItemPartialState(it, confirmedState) : null;
    const shouldClipCap = (allowItemClip && !isHumanItem && maxItemChars > 0) ? maxItemChars : 0;

    let sliceMeta = null;
    const { rendered, clipped } = renderTextWithAttachments(it, {
      sessionAlias,
      maxTextChars: shouldClipCap,
      clipFn: (prose, cap) => {
        sliceMeta = computePartialDeliverySlice(prose, cap, prevPartial, { id, hash: h });
        return sliceMeta.text;
      },
    });
    // Also handle continuation when the message is resuming a previous partial whose
    // remaining middle fits inside `maxItemChars` (so `prose.length > cap` would be false
    // unless we check `prevPartial` directly).
    let finalRendered = rendered;
    let isContinuation = false;
    let isComplete = true;
    let isClipped = clipped;
    let isExhausted = false;
    let nextPartial = null;

    if (prevPartial && !sliceMeta) {
      const hasStructuredAttachments = Array.isArray(it.files) || Array.isArray(it.images);
      const hasPlainText = typeof it.plainText === 'string';
      const rawProse = ((hasPlainText || hasStructuredAttachments)
        ? String(hasPlainText ? it.plainText : '')
        : String(it.text || '')).trim();
      const cont = computePartialDeliverySlice(rawProse, shouldClipCap || MAX_RUNTIME_ITEM_CHARS, prevPartial, { id, hash: h });
      if (cont.isContinuation) {
        finalRendered = escapeXmlTagContent(cont.text);
        isContinuation = true;
        isComplete = cont.isComplete;
        isClipped = cont.clipped;
        isExhausted = cont.exhausted;
        nextPartial = cont.nextPartial;
      }
    } else if (sliceMeta) {
      isContinuation = sliceMeta.isContinuation;
      isComplete = sliceMeta.isComplete;
      isClipped = sliceMeta.clipped;
      isExhausted = sliceMeta.exhausted;
      nextPartial = sliceMeta.nextPartial;
    }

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

    const attrs = [
      `index="${idx + 1}"`,
      `role="${escapeAttr(role)}"`,
      `kind="${escapeAttr(kind)}"`,
    ];
    if (it.sourceKind) attrs.push(`source="${escapeAttr(it.sourceKind)}"`);
    if (id) attrs.push(`id="${escapeAttr(id)}"`);
    if (hasHumanSteering && !allHumanSteering) {
      attrs.push(`non_user="${isHumanItem ? 'false' : 'true'}"`);
    }
    if (isContinuation) attrs.push('continuation="true"');
    if (isClipped) attrs.push('clipped="true"');
    return `<item ${attrs.join(' ')}>\n${finalRendered}\n</item>`;
  }).join('\n');

  let headerNote;
  if (allHumanSteering) {
    headerNote = '说明: 以下为用户追加的补充输入，请优先结合处理；勿将标签或计数作为回答主题。';
  } else if (hasHumanSteering) {
    headerNote = '说明: 以下条目混有用户追加输入（non_user="false"）与运行通知/背景信息（non_user="true"，并非用户本人新输入的普通对话）。请优先回应用户追加输入，背景条目仅作静默参考，勿将标签或计数作为回答主题。';
  } else if (allPassive) {
    headerNote = quietWithUser
      ? '说明: 以下条目为附带于本轮用户提问之前的静默背景快照，并非用户本人新输入的普通对话，仅作参考，请直接回应下方用户提问，勿讨论标签或计数。'
      : '说明: 以下条目为静默背景上下文快照，并非用户本人新输入的普通对话，仅作参考，勿将标签或计数作为回答主题。';
  } else {
    headerNote = quietWithUser
      ? '说明: 以下条目为附带于本轮用户提问之前的 DSH 运行时通知/插件或子代理消息，并非用户本人新输入的普通对话。请结合任务静默参考，并以下方用户提问为主，勿将标签或计数作为回答主题。'
      : '说明: 以下条目为 DSH 运行时通知/插件或子代理消息，并非用户本人新输入的普通对话。请结合内容静默处理或回应，勿将标签或计数作为回答主题。';
  }

  return {
    text: [
      `<dsh-runtime-injection origin="${originAttr}" non_user="${nonUserAttr}" count="${list.length}">`,
      headerNote,
      body,
      '</dsh-runtime-injection>',
    ].join('\n'),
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
    const fields = [
      `index=${order}`,
      `name="${escapeAttr(name)}"`,
    ];
    if (p) fields.push(`path="${escapeAttr(p)}"`);
    if (img.width && img.height) fields.push(`size="${escapeAttr(`${img.width}x${img.height}`)}"`);
    if (img.mimeType) fields.push(`mime="${escapeAttr(img.mimeType)}"`);
    if (img.callId) fields.push(`call_id="${escapeAttr(img.callId)}"`);
    if (img.status && img.status !== 'uploaded') fields.push(`status="${escapeAttr(img.status)}"`);
    return `${order}. ${fields.join(' | ')}`;
  });

  const attrs = [
    `source="${escapeAttr(source)}"`,
    `count="${list.length}"`,
    `delivery="${escapeAttr(delivery)}"`,
    ...(nonUser ? ['non_user="true"'] : []),
  ].join(' ');

  const headerNote = source === 'read_image'
    ? (delivery === 'cdp-native-upload'
      ? `说明: 本消息由 DSH 桥接器自动触发，并非用户新发言。已针对上一轮 \`read_image\` 调用按顺序通过 CDP 原生上传 ${list.length} 张原图，上传顺序依次对应以下路径（请基于原图继续完成分析）：`
      : `说明: 本消息由 DSH 桥接器自动触发，并非用户新发言。以下为上一轮 \`read_image\` 请求的 ${list.length} 张图片清单（原图原生上传未成功，仅提供路径元数据）：`)
    : (delivery === 'cdp-native-upload'
      ? `说明: 用户本轮附带了 ${list.length} 张图片，已按顺序通过 CDP 原生上传至输入框，上传顺序依次对应以下条目：`
      : `说明: 用户本轮附带了 ${list.length} 张图片（CDP 原生上传未成功，以下为附件路径清单）：`);

  return [
    `<dsh-image-manifest ${attrs}>`,
    headerNote,
    ...lines,
    '</dsh-image-manifest>',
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
      const idAttr = t.id ? ` id="${escapeAttr(t.id)}"` : '';
      const kind = t.sourceKind === 'user-question-reply' ? 'user-question-reply' : 'steering';
      parts.push(`<dsh-user-steering kind="${kind}"${idAttr}>\n${body}\n</dsh-user-steering>`);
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

export function buildGeminiOutboundPrompt({
  messages = [],
  system = '',
  binding = null,
  sessionId = '',
  sessionAlias = '',
  sessionMeta = null,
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
    const injItems = filterUnconfirmedInjections([
      ...normalizedQueued,
      ...rawPostInjections.map(toInjectionItem),
    ]);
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
  const lastSystemHash = confirmedState.lastSystemHash;
  const lastSystemClippedHash = confirmedState.lastSystemClippedHash;
  const lastSystemSectionHashes = confirmedState.lastSystemSectionHashes;
  const lastSystemExplicitHash = confirmedState.lastSystemExplicitHash;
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
  // Verbose binding/isolation/alias block stays first-bound-only.
  if (isFirstBoundMessage && (sessionAlias || sessionId)) {
    const targetSession = sessionAlias || sessionId;
    const attrs = [`session="${escapeAttr(targetSession)}"`];
    if (sessionId && sessionId !== targetSession) attrs.push(`session_id="${escapeAttr(sessionId)}"`);
    if (sessionMeta && sessionMeta.cwd) attrs.push(`cwd="${escapeAttr(sessionMeta.cwd)}"`);
    if (sessionMeta && sessionMeta.remoteHost) attrs.push(`remote_host="${escapeAttr(sessionMeta.remoteHost)}"`);
    bindingSection = [
      `<dsh-session-binding ${attrs.join(' ')}>`,
      '- 隔离规则: 会话工具桥接通道可能同时挂载多个 DSH 会话，各会话工作区、终端与工具彼此独立，严禁跨会话操作。',
      `- 调用规范: 调用任意本机工具（文件、终端、Git、read_image 等）时，必须显式传入 dsh_session="${escapeAttr(targetSession)}"。`,
      '</dsh-session-binding>',
    ].join('\n');
  }

  const systemMode = isFirstBoundMessage ? 'initial' : 'update';
  let systemClipped = false;
  let systemShrunkForBudget = false;
  let systemShed = false;
  let systemSection = '';
  let systemSliceMeta = null;
  const prevSystemPartial = (!isFirstBoundMessage && confirmedState.lastSystemPartial)
    ? confirmedState.lastSystemPartial
    : null;
  function renderSystem(cap) {
    const slice = computePartialDeliverySlice(systemPayloadText, cap, prevSystemPartial, { hash: systemPayloadHash });
    const attrs = [`mode="${systemMode}"`];
    if (slice.isContinuation) attrs.push('continuation="true"');
    if (slice.clipped) attrs.push('clipped="true"');
    return { slice, section: `<dsh-system-context ${attrs.join(' ')}>\n${escapeXmlTagContent(slice.text)}\n</dsh-system-context>` };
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
  const { unsyncedGroups } = selectUnsyncedGroups(priorTurns, binding, {
    consumedSystemIndices: effectiveSystem.consumedRawIndices,
    isFirstBoundMessage,
  });
  let syncBuild = buildCrossModelSyncSectionFromGroups(unsyncedGroups, MAX_SYNC_CHARS, syncRenderOpts);
  let syncSection = syncBuild.section;

  // Piggyback queued passive injections + active trailing notices (only when deliveryKind === 'user',
  // because when deliveryKind === 'injection' they are already rendered as latestUserSection).
  const piggybackInjections = deliveryKind === 'user'
    ? [...normalizedQueued, ...trailingInjections].filter((it) => it && (it.text || it.plainText || (Array.isArray(it.files) && it.files.length > 0)))
    : [];
  const injectionOptions = {
    quietWithUser: deliveryKind === 'user', sessionAlias: targetAlias, confirmedState: syncRenderOpts.confirmedState,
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

    // 1. Shed/shrink <dsh-cross-model-sync> first using whole-group atomic trimming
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
      const fit = fitRenderedSlice(121, Math.min(MAX_SYSTEM_CHARS, avail), renderSystem, trial => trial.section.length <= avail);
      systemSection = fit?.section || '';
      systemSliceMeta = fit?.slice;
      systemShed = !fit;
      systemClipped = Boolean(fit?.slice.clipped);
      systemShrunkForBudget = Boolean(fit);
    }

    // 3. Shrink/shed piggyback <dsh-runtime-injection> cleanly by whole item before shedding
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
  let confirmedSystemHash = isFirstBoundMessage ? '' : lastSystemHash;
  let systemClippedHash = isFirstBoundMessage ? '' : lastSystemClippedHash;
  let systemFullConfirmed = Boolean(!isFirstBoundMessage && alreadyDeliveredSystemFull);
  let systemPendingHash = '';
  let systemSentChars = 0;
  let systemPartial = undefined;
  let confirmedSystemSectionHashes = isFirstBoundMessage
    ? null
    : (systemPlan.backfillSectionHashes !== null ? systemPlan.backfillSectionHashes : lastSystemSectionHashes);
  let confirmedSystemExplicitHash = isFirstBoundMessage
    ? ''
    : (systemPlan.backfillSectionHashes !== null ? systemPlan.backfillExplicitHash : lastSystemExplicitHash);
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
      confirmedSystemHash = isFirstBoundMessage ? '' : lastSystemHash;
      confirmedSystemSectionHashes = isFirstBoundMessage ? null : lastSystemSectionHashes;
      confirmedSystemExplicitHash = isFirstBoundMessage ? '' : lastSystemExplicitHash;
      systemClippedHash = isFirstBoundMessage ? '' : lastSystemClippedHash;
      systemFullConfirmed = false;
      systemPendingHash = systemPayloadHash;
      systemSentChars = systemSliceMeta.isContinuation ? systemSliceMeta.text.length
        : systemPayloadText.length - (systemSliceMeta.nextPartial.end - systemSliceMeta.nextPartial.next);
      systemPartial = systemSliceMeta.nextPartial;
      systemDeliveryStatus = systemShrunkForBudget ? 'shrunk' : 'clipped';
    } else if (systemActuallyIncluded && systemSliceMeta?.exhausted) {
      // Reached bounded chunk cap: stop auto-continuing without falsely claiming full delivery.
      confirmedSystemHash = isFirstBoundMessage ? '' : lastSystemHash;
      confirmedSystemSectionHashes = isFirstBoundMessage ? null : lastSystemSectionHashes;
      confirmedSystemExplicitHash = isFirstBoundMessage ? '' : lastSystemExplicitHash;
      systemClippedHash = computedSystemHash || systemPayloadHash;
      systemFullConfirmed = false;
      systemPendingHash = computedSystemHash || systemPayloadHash;
      systemSentChars = systemSliceMeta.text.length;
      systemPartial = null;
      systemDeliveryStatus = 'clipped';
    } else if (systemShed) {
      confirmedSystemHash = isFirstBoundMessage ? '' : lastSystemHash;
      confirmedSystemSectionHashes = isFirstBoundMessage ? null : lastSystemSectionHashes;
      confirmedSystemExplicitHash = isFirstBoundMessage ? '' : lastSystemExplicitHash;
      systemClippedHash = isFirstBoundMessage ? '' : lastSystemClippedHash;
      systemFullConfirmed = false;
      systemPendingHash = systemPayloadHash;
      systemSentChars = (confirmedState.lastSystemPendingHash === systemPayloadHash)
        ? confirmedState.lastSystemSentChars
        : 0;
      systemPartial = prevSystemPartial && prevSystemPartial.hash === systemPayloadHash ? prevSystemPartial : null;
      systemDeliveryStatus = 'shed';
    }
  }

  const omittedSyncMessageIds = syncBuild.omittedGroups
    .flatMap((g) => g.ids)
    .filter(Boolean);

  const contextReceipt = buildContextReceipt({
    prevReceipt: isFirstBoundMessage ? null : confirmedState.receipt,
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
