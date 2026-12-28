// Symmetric prompt envelope codec, structured injection formatter, and outbound image extractor.
// Every injected block uses explicit XML-style tags so LLMs can unambiguously distinguish
// DSH bridge metadata/injections from human user messages, and stripDshPromptWrappers()
// symmetrically removes both current XML envelopes and legacy bracket wrappers.

import crypto from 'node:crypto';
import path from 'node:path';

export const GEMINI_CDP_PROVIDER_ID = 'gemini-web-cdp';
export const DEFAULT_MCP_MENTION_NAME = 'LocalMCP';

export const MAX_PROMPT_CHARS = 28000;
export const MAX_SYSTEM_CHARS = 10000;
export const MAX_SYNC_TURNS = 12;
export const MAX_SYNC_CHARS = 6000;

export function normalizeForHash(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

export function hashText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

function escapeAttr(val) {
  return String(val || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function resolveAttachmentMeta(kind, attachment, resolveAttachmentPath) {
  if (!attachment || typeof attachment !== 'object') return null;
  const name = String(attachment.name || attachment.attachmentId || kind).trim();
  let hostPath = '';
  try {
    if (typeof resolveAttachmentPath === 'function') {
      hostPath = String(resolveAttachmentPath(kind, attachment) || '').trim();
    }
  } catch (_) { /* ignore */ }
  if (!hostPath && typeof attachment.hostPath === 'string') {
    hostPath = attachment.hostPath.trim();
  }
  const mimeType = String(attachment.mediaType || attachment.mimeType || (kind === 'image' ? 'image/png' : 'application/octet-stream')).trim();
  const width = Number.isFinite(attachment.width) ? attachment.width : 0;
  const height = Number.isFinite(attachment.height) ? attachment.height : 0;
  const bytes = Number.isFinite(attachment.bytes) ? attachment.bytes : 0;
  return { name, hostPath, mimeType, width, height, bytes, attachmentId: String(attachment.attachmentId || '') };
}

export function extractMessageImages(msg, { resolveAttachmentPath = null } = {}) {
  if (!msg || !Array.isArray(msg.content)) return [];
  const images = [];
  for (const block of msg.content) {
    if (!block || typeof block !== 'object' || block.type !== 'image' || !block.attachment) continue;
    const meta = resolveAttachmentMeta('image', block.attachment, resolveAttachmentPath);
    if (meta) images.push(meta);
  }
  return images;
}

export function extractMessageText(msg, { resolveAttachmentPath = null, sessionAlias = '', omitNativeImageHints = false } = {}) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  const parts = [];
  const sessArg = sessionAlias ? `, dsh_session=${JSON.stringify(String(sessionAlias))}` : '';
  for (const block of msg.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : '';
      const shortArgs = rawArgs.length > 240 ? `${rawArgs.slice(0, 240)}…` : rawArgs;
      parts.push(`[tool-call name="${block.name}" args=${JSON.stringify(shortArgs)}]`);
    } else if (block.type === 'file' && block.attachment) {
      const meta = resolveAttachmentMeta('file', block.attachment, resolveAttachmentPath);
      if (meta && meta.hostPath) {
        parts.push(`<dsh-file-attachment name="${escapeAttr(meta.name)}" path="${escapeAttr(meta.hostPath)}" hint="read(file_path=${escapeAttr(JSON.stringify(meta.hostPath))}${escapeAttr(sessArg)})" />`);
      } else {
        parts.push(`<dsh-file-attachment name="${escapeAttr((meta && meta.name) || 'file')}" />`);
      }
    } else if (block.type === 'image' && block.attachment) {
      if (omitNativeImageHints) continue;
      const meta = resolveAttachmentMeta('image', block.attachment, resolveAttachmentPath);
      const dims = (meta && meta.width && meta.height) ? ` size="${meta.width}x${meta.height}"` : '';
      if (meta && meta.hostPath) {
        parts.push(`<dsh-image-attachment name="${escapeAttr(meta.name)}"${dims} mime="${escapeAttr(meta.mimeType)}" path="${escapeAttr(meta.hostPath)}" />`);
      } else {
        parts.push(`<dsh-image-attachment name="${escapeAttr((meta && meta.name) || 'image')}"${dims} />`);
      }
    }
  }
  return parts.join('\n').trim();
}

export function clipHeadTail(text, maxChars) {
  const s = String(text || '').trim();
  if (!s || s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = Math.max(0, maxChars - headLen - 48);
  return `${s.slice(0, headLen)}\n\n...[truncated: ${s.length} chars total]...\n\n${s.slice(s.length - tailLen)}`;
}

export function collectSyncableMessages(messages, options = {}) {
  const turns = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !['user', 'assistant', 'developer', 'system', 'tool'].includes(m.role)) continue;
    const images = m.role === 'user' ? extractMessageImages(m, options) : [];
    const text = extractMessageText(m, options);
    if (!text && images.length === 0) continue;
    const provider = (m.source && typeof m.source.provider === 'string') ? m.source.provider : '';
    const toolCallId = String(m.toolCallId || (m.source && m.source.callId) || '');
    turns.push({ role: m.role, text, images, provider, toolCallId });
  }
  return turns;
}

export function isSyntheticSystemUserMessage(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  const stripped = s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/^\[model changed:[^\]]*\]\s*/gim, '')
    .replace(/^time-context\b[\s\S]*$/i, '')
    .replace(/^Time sampled while preparing turn\b[\s\S]*$/i, '')
    .trim();
  return stripped.length === 0;
}

export function isPassiveSnapshotInjection(text) {
  return isSyntheticSystemUserMessage(text);
}

export function extractMidTurnInjections(messages, fromIndex = 0, seenHashes = null) {
  const list = Array.isArray(messages) ? messages : [];
  const start = Math.max(0, Number(fromIndex) || 0);
  const active = [];
  const passive = [];
  for (let i = start; i < list.length; i += 1) {
    const m = list[i];
    if (!m || !['developer', 'system', 'user'].includes(m.role)) continue;
    const text = extractMessageText(m);
    if (!text) continue;
    const h = hashText(normalizeForHash(text));
    if (seenHashes && h) {
      if (seenHashes.has(h)) continue;
      seenHashes.add(h);
    }
    const isPassive = isPassiveSnapshotInjection(text);
    const entry = {
      role: m.role,
      kind: (m.role === 'user' && !isPassive) ? 'steering' : 'context',
      text,
      hash: h,
      isPassive,
    };
    if (isPassive) passive.push(entry);
    else active.push(entry);
  }
  return { active, passive };
}

/**
 * Standardized structured envelope for mid-turn runtime context injections
 * (subagent messages, developer/system notices, passive snapshots, steering).
 */
export function formatQueuedInjectionsPrompt(items = []) {
  const list = Array.isArray(items) ? items.filter((it) => it && it.text) : [];
  if (list.length === 0) return '';
  const body = list.map((it, idx) => {
    const role = it.role || 'system';
    const kind = it.kind || 'context';
    const clipped = it.text.length > 6000 ? clipHeadTail(it.text, 6000) : it.text;
    return `<item index="${idx + 1}" role="${escapeAttr(role)}" kind="${escapeAttr(kind)}">\n${clipped}\n</item>`;
  }).join('\n');
  return [
    `<dsh-runtime-injection origin="dsh-runtime" non_user="true" count="${list.length}">`,
    '说明: 以下条目由 DSH 系统/插件/子代理通信机制在会话过程中自动注入并队列补发，并非用户本人新输入的普通对话。请结合内容继续处理或回应。',
    body,
    '</dsh-runtime-injection>',
  ].join('\n');
}

/**
 * Standardized ordered manifest mapping CDP-uploaded images (1..N) to their exact local paths
 * and metadata, supporting both DSH user attachments and deferred `read_image` tool deliveries.
 */
export function formatImageDeliveryManifest(images = [], {
  source = 'read_image',
  delivery = 'cdp-native-upload',
  nonUser = source === 'read_image',
} = {}) {
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  if (list.length === 0) return '';
  const lines = list.map((img, idx) => {
    const order = idx + 1;
    const p = String(img.path || img.hostPath || '').trim();
    const name = String(img.name || (p ? path.basename(p) : `image-${order}`)).trim();
    const fields = [
      `index=${order}`,
      `name="${name}"`,
    ];
    if (p) fields.push(`path="${p}"`);
    if (img.width && img.height) fields.push(`size="${img.width}x${img.height}"`);
    if (img.mimeType) fields.push(`mime="${img.mimeType}"`);
    if (img.callId) fields.push(`call_id="${img.callId}"`);
    if (img.status && img.status !== 'uploaded') fields.push(`status="${img.status}"`);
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

export function stripDshPromptWrappers(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return '';
  s = s.replace(/^@[A-Za-z0-9_-]+\s*/u, '');
  // Current standardized XML envelopes
  s = s.replace(/<dsh-session-binding\b[^>]*>[\s\S]*?<\/dsh-session-binding>\s*/gu, '');
  s = s.replace(/<dsh-system-context\b[^>]*>[\s\S]*?<\/dsh-system-context>\s*/gu, '');
  s = s.replace(/<dsh-cross-model-sync\b[^>]*>[\s\S]*?<\/dsh-cross-model-sync>\s*/gu, '');
  s = s.replace(/<dsh-runtime-injection\b[^>]*>[\s\S]*?<\/dsh-runtime-injection>\s*/gu, '');
  s = s.replace(/<dsh-image-manifest\b[^>]*>[\s\S]*?<\/dsh-image-manifest>\s*/gu, '');
  // Legacy bracket wrappers (retained for backward compatibility with existing Gemini Web history)
  s = s.replace(/^\[DSH 会话绑定:[^\n]*\]\s*/u, '');
  s = s.replace(/\[DSH 系统上下文(?:更新)?\][\s\S]*?\[DSH 系统上下文(?:更新)?结束\]\s*/gu, '');
  s = s.replace(/\[此前在其他模型中产生的上下文同步\][\s\S]*?\[上下文同步结束\]\s*/gu, '');
  s = s.replace(/\[DSH 会话过程上下文注入[\s\S]*?\[DSH 会话过程上下文注入结束\]\s*/gu, '');
  return s.trim();
}

export function isToolContinuationMessages(messages, activeTurn = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (activeTurn && activeTurn.emittedToolCallIds && activeTurn.emittedToolCallIds.size > 0) {
    const start = Math.max(0, Number(activeTurn.lastObservedMsgCount) || 0);
    for (let i = list.length - 1; i >= start; i -= 1) {
      const m = list[i];
      if (!m || m.role !== 'tool') continue;
      const cid = String(m.toolCallId || (m.source && m.source.callId) || '');
      if (cid && activeTurn.emittedToolCallIds.has(cid)) {
        return true;
      }
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m) continue;
    if (m.role === 'developer' || m.role === 'system') continue;
    if (m.role === 'user' && isSyntheticSystemUserMessage(extractMessageText(m))) continue;
    return m.role === 'tool';
  }
  return false;
}

export function findLastGenuineUserIndex(turns) {
  let fallbackIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role !== 'user') continue;
    if (fallbackIdx === -1) fallbackIdx = i;
    const hasImages = Array.isArray(turns[i].images) && turns[i].images.length > 0;
    if (hasImages || !isSyntheticSystemUserMessage(turns[i].text)) {
      return i;
    }
  }
  return fallbackIdx;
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
} = {}) {
  const turns = collectSyncableMessages(messages, {
    resolveAttachmentPath,
    sessionAlias: sessionAlias || sessionId,
    omitNativeImageHints: true,
  });

  const lastUserIdx = findLastGenuineUserIndex(turns);
  let lastAssistantIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }

  let latestUserText = '';
  let outboundImages = [];
  let priorTurns = [];
  let trailingContextTurns = [];
  const postAssistantInjections = lastAssistantIdx >= 0
    ? turns.slice(lastAssistantIdx + 1).filter((t) => t.role === 'developer' || t.role === 'system' || t.role === 'user')
    : [];

  if (lastUserIdx !== -1 && lastUserIdx > lastAssistantIdx) {
    latestUserText = turns[lastUserIdx].text;
    outboundImages = Array.isArray(turns[lastUserIdx].images) ? turns[lastUserIdx].images : [];
    priorTurns = turns.slice(0, lastUserIdx);
    trailingContextTurns = turns.slice(lastUserIdx + 1).filter((t) => t.role === 'developer' || t.role === 'system');
  } else if (postAssistantInjections.length > 0) {
    priorTurns = turns.slice(0, lastAssistantIdx + 1);
    latestUserText = formatQueuedInjectionsPrompt(postAssistantInjections.map((t) => ({
      role: t.role,
      kind: (t.role === 'user' && !isPassiveSnapshotInjection(t.text)) ? 'steering' : 'context',
      text: t.text,
    })));
  } else if (lastUserIdx !== -1) {
    latestUserText = turns[lastUserIdx].text;
    outboundImages = Array.isArray(turns[lastUserIdx].images) ? turns[lastUserIdx].images : [];
    priorTurns = turns.slice(0, lastUserIdx);
    trailingContextTurns = turns.slice(lastUserIdx + 1).filter((t) => t.role === 'developer' || t.role === 'system');
  } else {
    throw new Error('No user message found in request.');
  }

  const isFirstBoundMessage = !binding || !binding.chatUrl;
  const rawSyncedBefore = binding && Number.isInteger(binding.lastSyncedCount) ? binding.lastSyncedCount : 0;
  const ledgerDshTurns = binding && binding.syncLedger && binding.syncLedger.watermark && Number.isInteger(binding.syncLedger.watermark.dshTurnCount)
    ? binding.syncLedger.watermark.dshTurnCount
    : 0;
  const syncedBefore = Math.max(rawSyncedBefore, ledgerDshTurns * 2);
  const knownLedgerHashes = new Set();
  if (binding && binding.syncLedger && Array.isArray(binding.syncLedger.entries)) {
    for (const e of binding.syncLedger.entries) {
      if (e && e.userHash) knownLedgerHashes.add(`u:${e.userHash}`);
      if (e && e.assistantHash) knownLedgerHashes.add(`a:${e.assistantHash}`);
    }
  }

  const normalizedSystem = typeof system === 'string' ? system.trim() : '';
  const systemHash = hashText(normalizedSystem);
  const lastSystemHash = binding && typeof binding.lastSystemHash === 'string' ? binding.lastSystemHash : '';
  const shouldIncludeSystem = Boolean(normalizedSystem && (isFirstBoundMessage || systemHash !== lastSystemHash));

  const sections = [];
  let mentionName = '';

  if (isFirstBoundMessage && (sessionAlias || sessionId)) {
    const targetSession = sessionAlias || sessionId;
    const attrs = [`session="${escapeAttr(targetSession)}"`];
    if (sessionId && sessionId !== targetSession) attrs.push(`session_id="${escapeAttr(sessionId)}"`);
    if (sessionMeta && sessionMeta.cwd) attrs.push(`cwd="${escapeAttr(sessionMeta.cwd)}"`);
    if (sessionMeta && sessionMeta.remoteHost) attrs.push(`remote_host="${escapeAttr(sessionMeta.remoteHost)}"`);
    const cleanMention = String(mcpMentionName || '').trim().replace(/^@+/, '');
    if (cleanMention) {
      mentionName = cleanMention;
    }
    sections.push([
      `<dsh-session-binding ${attrs.join(' ')}>`,
      '- 隔离规则: 会话工具桥接通道可能同时挂载多个 DSH 会话，各会话工作区、终端与工具彼此独立，严禁跨会话操作。',
      `- 调用规范: 调用任意本机工具（文件、终端、Git、read_image 等）时，必须显式传入 dsh_session="${targetSession}"。`,
      '</dsh-session-binding>',
    ].join('\n'));
  }

  if (shouldIncludeSystem) {
    const mode = isFirstBoundMessage ? 'initial' : 'update';
    sections.push(`<dsh-system-context mode="${mode}">\n${clipHeadTail(normalizedSystem, MAX_SYSTEM_CHARS)}\n</dsh-system-context>`);
  }

  const unsyncedList = [
    ...(priorTurns.length > syncedBefore ? priorTurns.slice(syncedBefore) : []).filter((t) => {
      if (t.role === 'tool' && t.toolCallId && t.toolCallId.startsWith('lmcp_echo_')) return false;
      if (t.role === 'user' && isSyntheticSystemUserMessage(t.text)) return false;
      if (t.role === 'assistant' && t.provider === GEMINI_CDP_PROVIDER_ID) return false;
      if (t.role === 'user' && knownLedgerHashes.has(`u:${hashText(normalizeForHash(stripDshPromptWrappers(t.text)))}`)) return false;
      if (t.role === 'assistant' && knownLedgerHashes.has(`a:${hashText(normalizeForHash(t.text))}`)) return false;
      return true;
    }),
  ];
  if (unsyncedList.length > 0) {
    const unsynced = unsyncedList.slice(-MAX_SYNC_TURNS);
    let used = 0;
    const lines = [];
    for (const t of unsynced) {
      const clipped = t.text.length > 800 ? `${t.text.slice(0, 800)}…` : t.text;
      const line = `<turn role="${escapeAttr(t.role)}">${clipped}</turn>`;
      if (used + line.length > MAX_SYNC_CHARS && lines.length > 0) break;
      lines.push(line);
      used += line.length;
    }
    if (lines.length > 0) {
      sections.push(`<dsh-cross-model-sync count="${lines.length}">\n${lines.join('\n')}\n</dsh-cross-model-sync>`);
    }
  }

  const piggybackInjections = [
    ...(Array.isArray(queuedPassiveInjections) ? queuedPassiveInjections : []),
    ...trailingContextTurns.map((t) => ({ role: t.role, kind: 'context', text: t.text })),
  ].filter((it) => it && it.text);
  if (piggybackInjections.length > 0) {
    sections.push(formatQueuedInjectionsPrompt(piggybackInjections));
  }

  if (outboundImages.length > 0) {
    sections.push(formatImageDeliveryManifest(outboundImages, {
      source: 'user-attachment',
      delivery: 'cdp-native-upload',
      nonUser: false,
    }));
  }

  if (latestUserText) {
    sections.push(latestUserText);
  }

  let promptText = sections.join('\n\n');
  if (promptText.length > MAX_PROMPT_CHARS) {
    const reserve = Math.min(latestUserText.length, Math.floor(MAX_PROMPT_CHARS * 0.6));
    const prefixBudget = Math.max(0, MAX_PROMPT_CHARS - reserve - 32);
    const prefix = sections.slice(0, -1).join('\n\n');
    const clippedPrefix = prefixBudget > 0 ? clipHeadTail(prefix, prefixBudget) : '';
    const clippedUser = latestUserText.length > MAX_PROMPT_CHARS
      ? latestUserText.slice(latestUserText.length - MAX_PROMPT_CHARS)
      : latestUserText;
    promptText = clippedPrefix ? `${clippedPrefix}\n\n${clippedUser}` : clippedUser;
  }

  return {
    promptText,
    mentionName,
    outboundImages,
    totalTurnsAfterReply: turns.length + 1,
    isFirstBoundMessage,
    systemHash,
  };
}
