// DSH message extraction, source-based origin classification, logical turn collection,
// and mid-turn injection / tool-continuation predicates.
// Grounded in @deepseek-ai/dsh-llm (0.4.0-rc.1) MessageSourceMap & ContextForm vocabulary.

import crypto from 'node:crypto';

export const GEMINI_CDP_PROVIDER_ID = 'gemini-web-cdp';
export const DEFAULT_MCP_MENTION_NAME = 'LocalMCP';

export function normalizeForHash(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

export function hashText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export function escapeAttr(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeXmlTagContent(text) {
  // Strictly escape all markup-significant characters. Escaping only
  // closing </dsh-*> tags still let arbitrary text close <turn> or forge
  // role blocks inside the outbound sync envelope.
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function textBoundary(text, index) {
  return index > 0 && index < text.length && /[\uDC00-\uDFFF]/.test(text[index])
    && /[\uD800-\uDBFF]/.test(text[index - 1]) ? index - 1 : index;
}

export function clipHeadTail(text, maxChars) {
  const s = String(text || '').trim();
  if (!s || maxChars <= 0) return '';
  if (s.length <= maxChars) return s;
  if (maxChars < 80) return s.slice(0, textBoundary(s, maxChars));
  const headLen = textBoundary(s, Math.floor(maxChars * 0.65));
  const tailLen = Math.max(0, maxChars - headLen - 48);
  return `${s.slice(0, headLen)}\n\n...[truncated: ${s.length} chars total]...\n\n${s.slice(textBoundary(s, s.length - tailLen))}`;
}

// Known DSH 0.4.0-rc.1 MessageSourceMap kinds that are genuine human inputs.
export const HUMAN_USER_SOURCE_KINDS = new Set([
  'user',
  'user-question-reply',
]);

// Known DSH 0.4.0-rc.1 passive snapshot / catalog / environment metadata source kinds.
export const PASSIVE_SOURCE_KINDS = new Set([
  'runtime-context',
  'time-context',
  'model-selection',
  'working-directory',
  'tmux-context',
  'latest-reminder',
  'tool-registry',
  'skill-catalog',
  'agent-instructions',
  'plan-mode',
  'compact-checkpoint',
  'dsh-session-title-llm',
]);

// Known DSH 0.4.0-rc.1 active runtime notifications, inter-agent relays, and tool/host injections.
export const ACTIVE_INJECTION_SOURCE_KINDS = new Set([
  'agent-message',
  'subagent-settled',
  'team-message',
  'schedule',
  'tool-jobs',
  'tool-goal',
  'goal',
  'tool-todo',
  'todo-reminder',
  'repeat-tool-reminder',
  'user-approval',
  'action-cards',
  'session-auto-resume',
  'cordis-host-runner',
  'cua-held-inputs',
  'cua-activity',
  'timeline-priority',
  'ptc-mode',
  'plugin-reference',
  'session-reference',
  'skill-invocation',
]);

// ContextForm values that represent passive state snapshots / catalogs / instruction blocks.
export const PASSIVE_CONTEXT_FORMS = new Set([
  'snapshot',
  'catalog',
]);

// ContextForm values that represent active one-off notices or inter-agent relays.
export const ACTIVE_CONTEXT_FORMS = new Set([
  'notice',
  'relay',
]);

const ACTIVE_REMINDER_RE = /<skill_content\b|subagent|子代理|Agent\s+\S+\s+sent\s+a\s+message|defer(?:red)?\s+notice|task\s+notification|background\s+job|job\s+finished|scheduled\s+task/i;
const PASSIVE_SNAPSHOT_RE = /time[\s-]context|time\s+sampled|browser\s+time\s+zone|elapsed\s+since|current\s+working\s+directory|current\s+dsh\s+file\s+policy|current\s+deepseek\s+harness|current\s+model|model\s+changed|timeline\s+delegation|available_skills|session\s+snapshot|setting\s+snapshot|environment\s+snapshot|current\s+runtime\s+context/i;

export function resolveAttachmentMeta(kind, attachment, resolveAttachmentPath) {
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
  const mimeType = String(
    attachment.mediaType
    || attachment.mimeType
    || (kind === 'image' ? 'image/png' : 'application/octet-stream'),
  ).trim();
  const width = Number.isFinite(attachment.width) ? attachment.width : 0;
  const height = Number.isFinite(attachment.height) ? attachment.height : 0;
  const bytes = Number.isFinite(attachment.bytes) ? attachment.bytes : 0;
  return {
    name,
    hostPath,
    mimeType,
    width,
    height,
    bytes,
    attachmentId: String(attachment.attachmentId || ''),
  };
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

export function extractMessageFiles(msg, { resolveAttachmentPath = null } = {}) {
  if (!msg || !Array.isArray(msg.content)) return [];
  const files = [];
  for (const block of msg.content) {
    if (!block || typeof block !== 'object' || block.type !== 'file' || !block.attachment) continue;
    const meta = resolveAttachmentMeta('file', block.attachment, resolveAttachmentPath);
    if (meta) files.push(meta);
  }
  return files;
}

/**
 * Extract only plain text blocks from a DSH message (no synthetic tool-call / attachment tags).
 * Used for logical turn comparison so assistantText matches Gemini Web DOM prose hashes.
 */
export function extractPlainTextFromMessage(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function formatFileAttachmentTag(meta, { sessionAlias = '' } = {}) {
  const sessArg = sessionAlias ? `, dsh_session=${JSON.stringify(String(sessionAlias))}` : '';
  if (meta && meta.hostPath) {
    return `<dsh-file-attachment name="${escapeAttr(meta.name)}" path="${escapeAttr(meta.hostPath)}" hint="read(file_path=${escapeAttr(JSON.stringify(meta.hostPath))}${escapeAttr(sessArg)})" />`;
  }
  return `<dsh-file-attachment name="${escapeAttr((meta && meta.name) || 'file')}" />`;
}

export function formatImageAttachmentTag(meta) {
  const dims = (meta && meta.width && meta.height) ? ` size="${escapeAttr(`${meta.width}x${meta.height}`)}"` : '';
  if (meta && meta.hostPath) {
    return `<dsh-image-attachment name="${escapeAttr(meta.name)}"${dims} mime="${escapeAttr(meta.mimeType)}" path="${escapeAttr(meta.hostPath)}" />`;
  }
  return `<dsh-image-attachment name="${escapeAttr((meta && meta.name) || 'image')}"${dims} />`;
}

/**
 * Render message prose with single-layer-escaped attachment tags.
 * Raw prose is escaped via `escapeText` (so user/runtime text cannot inject XML tags),
 * while generated `<dsh-file-attachment />` / `<dsh-image-attachment />` tags are
 * attribute-escaped exactly once and never double-escaped.
 */
export function renderTextWithAttachments(item, {
  sessionAlias = '',
  omitNativeImageHints = false,
  escapeText = escapeXmlTagContent,
  maxTextChars = 0,
  clipFn = clipHeadTail,
} = {}) {
  if (!item || typeof item !== 'object') {
    return { rendered: '', clipped: false };
  }
  const hasStructuredAttachments = Array.isArray(item.files) || Array.isArray(item.images);
  const hasPlainText = typeof item.plainText === 'string';
  const rawProse = (hasPlainText || hasStructuredAttachments)
    ? String(hasPlainText ? item.plainText : '')
    : String(item.text || '');

  let prose = rawProse.trim();
  let clipped = false;
  if (maxTextChars > 0 && prose.length > maxTextChars) {
    prose = clipFn(prose, maxTextChars);
    clipped = true;
  }

  const parts = [];
  if (prose) {
    parts.push(typeof escapeText === 'function' ? escapeText(prose) : prose);
  }
  if (hasStructuredAttachments) {
    for (const meta of Array.isArray(item.files) ? item.files : []) {
      if (!meta) continue;
      parts.push(formatFileAttachmentTag(meta, { sessionAlias }));
    }
    if (!omitNativeImageHints) {
      for (const meta of Array.isArray(item.images) ? item.images : []) {
        if (!meta) continue;
        parts.push(formatImageAttachmentTag(meta));
      }
    }
  }
  return { rendered: parts.join('\n').trim(), clipped };
}

export function extractMessageText(msg, {
  resolveAttachmentPath = null,
  sessionAlias = '',
  omitNativeImageHints = false,
} = {}) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  const parts = [];
  for (const block of msg.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : '';
      const shortArgs = rawArgs.length > 240 ? `${rawArgs.slice(0, 240)}…` : rawArgs;
      parts.push(`[tool-call name="${escapeAttr(block.name)}" args=${escapeAttr(JSON.stringify(shortArgs))}]`);
    } else if (block.type === 'file' && block.attachment) {
      const meta = resolveAttachmentMeta('file', block.attachment, resolveAttachmentPath);
      parts.push(formatFileAttachmentTag(meta, { sessionAlias }));
    } else if (block.type === 'image' && block.attachment) {
      if (omitNativeImageHints) continue;
      const meta = resolveAttachmentMeta('image', block.attachment, resolveAttachmentPath);
      parts.push(formatImageAttachmentTag(meta));
    }
  }
  return parts.join('\n').trim();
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
  const s = String(text || '').trim();
  if (!s) return true;
  const blocks = [];
  const remainder = s
    .replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/gi, (_, inner) => {
      blocks.push(String(inner || '').trim());
      return '';
    })
    .replace(/^\[model changed:[^\]]*\]\s*/gim, () => {
      blocks.push('model changed');
      return '';
    })
    .replace(/^time-context\b[\s\S]*$/i, (m) => {
      blocks.push(m.trim());
      return '';
    })
    .replace(/^Time sampled while preparing turn\b[\s\S]*$/i, (m) => {
      blocks.push(m.trim());
      return '';
    })
    .trim();
  if (remainder.length > 0) return false;
  if (blocks.length === 0) return false;
  for (const b of blocks) {
    if (!b) continue;
    if (ACTIVE_REMINDER_RE.test(b)) return false;
    if (!PASSIVE_SNAPSHOT_RE.test(b)) return false;
  }
  return true;
}

/**
 * Strip DSH XML envelopes, attachment markers, and legacy bracket wrappers from text.
 */
export function stripDshPromptWrappers(rawText, { mcpMentionName = DEFAULT_MCP_MENTION_NAME } = {}) {
  let s = String(rawText || '').trim();
  if (!s) return '';
  const cleanMention = String(mcpMentionName || '').trim().replace(/^@+/, '');
  if (cleanMention) {
    const mentionRe = new RegExp(`^@${escapeRegex(cleanMention)}(?=\\s|$)\\s*`, 'iu');
    s = s.replace(mentionRe, '');
  }
  // Current standardized XML envelopes & attachment markers
  s = s.replace(/<dsh-session-binding\b[^>]*>[\s\S]*?<\/dsh-session-binding>\s*/gu, '');
  s = s.replace(/<dsh-system-context\b[^>]*>[\s\S]*?<\/dsh-system-context>\s*/gu, '');
  s = s.replace(/<dsh-cross-model-sync\b[^>]*>[\s\S]*?<\/dsh-cross-model-sync>\s*/gu, '');
  s = s.replace(/<dsh-runtime-injection\b[^>]*>[\s\S]*?<\/dsh-runtime-injection>\s*/gu, '');
  s = s.replace(/<dsh-user-steering\b[^>]*>[\s\S]*?<\/dsh-user-steering>\s*/gu, '');
  s = s.replace(/<dsh-image-manifest\b[^>]*>[\s\S]*?<\/dsh-image-manifest>\s*/gu, '');
  s = s.replace(/<dsh-file-attachment\b[^>]*\/?>\s*/gu, '');
  s = s.replace(/<dsh-image-attachment\b[^>]*\/?>\s*/gu, '');
  // Legacy bracket wrappers (retained for backward compatibility with existing Gemini Web history)
  s = s.replace(/^\[DSH 会话绑定:[^\n]*\]\s*/u, '');
  s = s.replace(/\[DSH 系统上下文(?:更新)?\][\s\S]*?\[DSH 系统上下文(?:更新)?结束\]\s*/gu, '');
  s = s.replace(/\[此前在其他模型中产生的上下文同步\][\s\S]*?\[上下文同步结束\]\s*/gu, '');
  s = s.replace(/\[DSH 会话过程上下文注入[\s\S]*?\[DSH 会话过程上下文注入结束\]\s*/gu, '');
  return s.trim();
}

export function buildAttachmentFingerprint(images = [], files = []) {
  const parts = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (!img) continue;
    parts.push(`img:${img.attachmentId || img.hostPath || img.name}:${img.width || 0}x${img.height || 0}:${img.bytes || 0}`);
  }
  for (const f of Array.isArray(files) ? files : []) {
    if (!f) continue;
    parts.push(`file:${f.attachmentId || f.hostPath || f.name}:${f.bytes || 0}`);
  }
  return parts.length > 0 ? hashText(parts.join('|')) : '';
}

export function isWebSyncUserMessageId(id) {
  return typeof id === 'string' && id.startsWith('websync_u_');
}

/**
 * NOTE: A `websync_a_*` prefix alone does NOT prove a turn is a web import.
 * Recovered replies written by `appendRecoveredReply` also carry `websync_a_*`
 * paired with a local DSH user message ID and an `origin: 'dsh'` ledger entry.
 */
export function isWebSyncAssistantMessageId(id) {
  return typeof id === 'string' && id.startsWith('websync_a_');
}

function makeOrigin(role, sourceKind, sourceForm, overrides = {}) {
  return {
    role,
    sourceKind,
    sourceForm,
    category: 'unknown',
    injectionKind: 'context',
    isHumanUser: false,
    isRuntimeInjection: false,
    isPassive: false,
    isActiveNotice: false,
    isToolEcho: false,
    isCompactionCheckpoint: false,
    isUnknownNonUserSource: false,
    ...overrides,
  };
}

/**
 * Structurally classify a DSH message using `role`, `id` (including `websync_u_*` imported
 * web user messages), `source.kind`, `source.form`, attachments, and text fallback (only
 * when neither `source` nor a `websync_u_*` identity is present).
 *
 * Follows DSH 0.4.0-rc.1 MessageSourceMap contract: any unknown non-'user' `source.kind`
 * on a user-role message is treated as producer-injected context, never a human prompt.
 */
export function classifyMessageOrigin(msg, {
  text = null,
  hasImages = null,
  hasFiles = null,
} = {}) {
  if (!msg || typeof msg !== 'object') {
    return makeOrigin('', '', '', { isPassive: true });
  }
  const role = typeof msg.role === 'string' ? msg.role : '';
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const source = msg.source && typeof msg.source === 'object' ? msg.source : null;
  const sourceKind = source && typeof source.kind === 'string' ? source.kind.trim() : '';
  const sourceForm = source && typeof source.form === 'string' ? source.form.trim() : '';
  const msgText = text === null ? extractPlainTextFromMessage(msg) : String(text || '');
  const imgPresent = hasImages === null
    ? (Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'image' && b.attachment))
    : Boolean(hasImages);
  const filePresent = hasFiles === null
    ? (Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'file' && b.attachment))
    : Boolean(hasFiles);
  const hasAttachments = imgPresent || filePresent;
  const toolCallId = String(msg.toolCallId || (source && source.callId) || '');

  if (role === 'system') {
    return makeOrigin(role, sourceKind, sourceForm, {
      category: 'system',
      isRuntimeInjection: sourceKind !== 'system-prompt',
    });
  }
  if (role === 'developer') {
    const isPassive = PASSIVE_CONTEXT_FORMS.has(sourceForm) || isPassiveSnapshotInjection(msgText);
    return makeOrigin(role, sourceKind, sourceForm, {
      category: 'developer',
      injectionKind: isPassive ? 'snapshot' : (ACTIVE_CONTEXT_FORMS.has(sourceForm) ? sourceForm : 'context'),
      isRuntimeInjection: true,
      isPassive,
      isActiveNotice: !isPassive && (
        ACTIVE_CONTEXT_FORMS.has(sourceForm)
        || ACTIVE_INJECTION_SOURCE_KINDS.has(sourceKind)
        || ACTIVE_REMINDER_RE.test(msgText)
      ),
    });
  }
  if (role === 'assistant') {
    return makeOrigin(role, sourceKind, sourceForm, {
      category: 'assistant',
      injectionKind: 'assistant',
    });
  }
  if (role === 'tool') {
    return makeOrigin(role, sourceKind, sourceForm, {
      category: 'tool',
      injectionKind: 'tool',
      isToolEcho: Boolean(toolCallId && toolCallId.startsWith('lmcp_echo_')),
    });
  }
  if (role === 'user') {
    // 1. Explicit human sources (user, user-rpc, sdk-user, user-question-reply)
    //    or real imported web user turns (websync_u_*): NEVER drop based on message text!
    if ((sourceKind && HUMAN_USER_SOURCE_KINDS.has(sourceKind)) || isWebSyncUserMessageId(id)) {
      const hasContent = Boolean(msgText.trim() || hasAttachments);
      return makeOrigin(role, sourceKind, sourceForm, {
        category: 'human_user',
        injectionKind: sourceKind === 'user-question-reply' ? 'user-question-reply' : 'steering',
        isHumanUser: hasContent,
        isPassive: !hasContent,
      });
    }

    // 2. Explicit non-user source on a user-role message (DSH producer injection)
    if (sourceKind) {
      const isCompactionCheckpoint = sourceKind === 'compact-checkpoint';
      const isKnownActive = ACTIVE_INJECTION_SOURCE_KINDS.has(sourceKind);
      const isKnownPassive = PASSIVE_SOURCE_KINDS.has(sourceKind);
      const isActiveForm = ACTIVE_CONTEXT_FORMS.has(sourceForm);
      const isPassiveForm = PASSIVE_CONTEXT_FORMS.has(sourceForm);
      const isPassive = !isActiveForm && !isKnownActive && (isPassiveForm || isKnownPassive);
      let injectionKind = 'context';
      if (sourceForm === 'relay' || sourceKind === 'agent-message' || sourceKind === 'team-message') {
        injectionKind = 'relay';
      } else if (sourceForm === 'notice' || sourceKind === 'subagent-settled' || sourceKind === 'tool-jobs' || sourceKind === 'schedule' || sourceKind === 'cua-activity' || sourceKind === 'cua-held-inputs' || sourceKind === 'timeline-priority') {
        injectionKind = 'notice';
      } else if (isCompactionCheckpoint) {
        injectionKind = 'compact-checkpoint';
      } else if (isPassive) {
        injectionKind = sourceForm === 'catalog' ? 'catalog' : 'snapshot';
      } else if (sourceForm === 'instructions' || sourceKind === 'skill-invocation' || sourceKind === 'agent-instructions') {
        injectionKind = 'instructions';
      }
      return makeOrigin(role, sourceKind, sourceForm, {
        category: isPassive ? 'passive_snapshot' : 'active_injection',
        injectionKind,
        isRuntimeInjection: true,
        isPassive,
        isActiveNotice: !isPassive,
        isCompactionCheckpoint,
        isUnknownNonUserSource: !isKnownActive && !isKnownPassive,
      });
    }

    // 3. No `source` metadata and not `websync_u_*` (legacy fixtures / hand-built requests):
    //    fall back to attachments & text markers
    if (!hasAttachments && (!msgText.trim() || isSyntheticSystemUserMessage(msgText))) {
      const passive = isPassiveSnapshotInjection(msgText);
      const hasActiveContent = Boolean(msgText.trim() && !passive);
      return makeOrigin(role, '', sourceForm, {
        category: hasActiveContent ? 'active_injection' : 'passive_snapshot',
        injectionKind: hasActiveContent ? 'notice' : 'snapshot',
        isRuntimeInjection: true,
        isPassive: !hasActiveContent,
        isActiveNotice: hasActiveContent,
      });
    }
    return makeOrigin(role, '', sourceForm, {
      category: 'human_user',
      injectionKind: 'steering',
      isHumanUser: true,
    });
  }

  return makeOrigin(role, sourceKind, sourceForm, { isPassive: true });
}

export function collectSyncableMessages(messages, options = {}) {
  const turns = [];
  const list = Array.isArray(messages) ? messages : [];
  const mcpMentionName = options.mcpMentionName || DEFAULT_MCP_MENTION_NAME;
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || !['user', 'assistant', 'developer', 'system', 'tool'].includes(m.role)) continue;
    const images = m.role === 'user' ? extractMessageImages(m, options) : [];
    const files = m.role === 'user' ? extractMessageFiles(m, options) : [];
    const text = extractMessageText(m, options);
    const plainText = extractPlainTextFromMessage(m);
    if (!text && images.length === 0 && files.length === 0) continue;
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    const provider = (m.source && typeof m.source.provider === 'string') ? m.source.provider : '';
    const model = (m.source && typeof m.source.model === 'string') ? m.source.model : '';
    const toolCallId = String(m.toolCallId || (m.source && m.source.callId) || '');
    const classification = classifyMessageOrigin(m, {
      text: plainText || text,
      hasImages: images.length > 0,
      hasFiles: files.length > 0,
    });
    const rawUserText = plainText || text;
    const normalizedText = m.role === 'user'
      ? (normalizeForHash(stripDshPromptWrappers(rawUserText, { mcpMentionName })) || normalizeForHash(rawUserText))
      : normalizeForHash(rawUserText);
    const contentHash = normalizedText
      ? hashText(normalizedText)
      : buildAttachmentFingerprint(images, files);
    const systemMeta = m.role === 'system'
      ? {
          kind: (m.source && typeof m.source.kind === 'string') ? m.source.kind : '',
          complete: Boolean(m.source && m.source.complete === true),
          reset: Boolean(m.source && m.source.reset === true),
          sections: (m.source && Array.isArray(m.source.sections)) ? m.source.sections : null,
        }
      : null;

    turns.push({
      role: m.role,
      text,
      plainText,
      images,
      files,
      provider,
      model,
      toolCallId,
      id,
      rawIndex: i,
      sourceKind: classification.sourceKind,
      sourceForm: classification.sourceForm,
      injectionKind: classification.injectionKind,
      classification,
      isHumanUser: classification.isHumanUser,
      isPassive: classification.isPassive,
      isActiveNotice: classification.isActiveNotice,
      isToolEcho: classification.isToolEcho,
      isCompactionCheckpoint: classification.isCompactionCheckpoint,
      contentHash,
      ...(systemMeta ? { systemMeta } : {}),
    });
  }
  return turns;
}

/**
 * Collect DSH logical conversation turns for host-side ledger & Web-to-DSH reconciliation.
 *
 * - Excludes system prompts, developer messages, tool results (including lmcp_echo_*),
 *   passive snapshots, compaction checkpoints, and active runtime notices/relays.
 * - Preserves genuine human user messages (including real appended/steering inputs).
 * - Joins multi-step assistant plain prose blocks within one turn and records all
 *   contributing stable message IDs.
 * - By default (`includeIncomplete: false`), ignores an unanswered trailing current user prompt.
 */
export function collectDshConversationTurns(messages, options = {}) {
  const {
    includeIncomplete = false,
    resolveAttachmentPath = null,
    mcpMentionName = DEFAULT_MCP_MENTION_NAME,
  } = options;
  const list = Array.isArray(messages) ? messages : [];
  const pairs = [];
  let pendingUser = null;

  const pushTurn = (userEntry, assistantEntry) => {
    const userText = userEntry ? userEntry.text : '';
    const assistantText = assistantEntry ? assistantEntry.text : '';
    const userMessageIds = userEntry ? [...userEntry.ids] : [];
    const assistantMessageIds = assistantEntry ? [...assistantEntry.ids] : [];
    const providers = assistantEntry ? [...assistantEntry.providers] : [];
    const images = userEntry ? userEntry.images : [];
    const files = userEntry ? userEntry.files : [];
    const cleanUserForHash = normalizeForHash(stripDshPromptWrappers(userText, { mcpMentionName }));
    const userHash = cleanUserForHash
      ? hashText(cleanUserForHash)
      : buildAttachmentFingerprint(images, files);
    const assistantHash = hashText(normalizeForHash(assistantText));

    pairs.push({
      index: pairs.length,
      userText,
      assistantText,
      userMessageId: userMessageIds[0] || '',
      userMessageIds,
      assistantMessageIds,
      provider: providers.length > 0 ? providers[providers.length - 1] : '',
      providers,
      userHash,
      assistantHash,
      hasAttachments: images.length > 0 || files.length > 0,
      attachments: { images, files },
      incomplete: !assistantText,
    });
  };

  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;

    const images = m.role === 'user' ? extractMessageImages(m, { resolveAttachmentPath }) : [];
    const files = m.role === 'user' ? extractMessageFiles(m, { resolveAttachmentPath }) : [];
    const plainText = extractPlainTextFromMessage(m);
    const id = typeof m.id === 'string' ? m.id.trim() : '';

    if (m.role === 'user') {
      const cls = classifyMessageOrigin(m, {
        text: plainText,
        hasImages: images.length > 0,
        hasFiles: files.length > 0,
      });
      if (!cls.isHumanUser) continue;
      if (!plainText && images.length === 0 && files.length === 0) continue;

      if (pendingUser !== null) {
        // Never silently drop an earlier genuine user message (e.g. steering/append before reply).
        pushTurn(pendingUser, null);
      }
      pendingUser = {
        text: plainText,
        ids: id ? [id] : [],
        images,
        files,
      };
    } else if (m.role === 'assistant') {
      if (!plainText) continue;
      const provider = (m.source && typeof m.source.provider === 'string') ? m.source.provider : '';
      if (pendingUser !== null) {
        pushTurn(pendingUser, {
          text: plainText,
          ids: id ? [id] : [],
          providers: provider ? [provider] : [],
        });
        pendingUser = null;
      } else if (pairs.length > 0) {
        const last = pairs[pairs.length - 1];
        last.assistantText = `${last.assistantText}\n\n${plainText}`.trim();
        last.assistantHash = hashText(normalizeForHash(last.assistantText));
        if (id && !last.assistantMessageIds.includes(id)) {
          last.assistantMessageIds.push(id);
        }
        if (provider) {
          last.provider = provider;
          if (!last.providers.includes(provider)) last.providers.push(provider);
        }
        last.incomplete = false;
      } else {
        // Leading assistant message (e.g. post-compaction tail without its original user prompt)
        pushTurn(null, {
          text: plainText,
          ids: id ? [id] : [],
          providers: provider ? [provider] : [],
        });
      }
    }
  }

  if (includeIncomplete && pendingUser !== null) {
    pushTurn(pendingUser, null);
  }

  return pairs;
}

export function extractMidTurnInjections(messages, fromIndex = 0, seenHashes = null, seenIds = null, resolveAttachmentPath = null) {
  const list = Array.isArray(messages) ? messages : [];
  const start = Math.max(0, Number(fromIndex) || 0);
  const active = [];
  const passive = [];
  for (let i = start; i < list.length; i += 1) {
    const m = list[i];
    if (!m || !['developer', 'system', 'user'].includes(m.role)) continue;
    const text = extractMessageText(m, { resolveAttachmentPath });
    const plainText = extractPlainTextFromMessage(m);
    const images = m.role === 'user' ? extractMessageImages(m, { resolveAttachmentPath }) : [];
    const files = m.role === 'user' ? extractMessageFiles(m, { resolveAttachmentPath }) : [];
    if (!text && images.length === 0 && files.length === 0) continue;

    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (seenIds && id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }

    const cls = classifyMessageOrigin(m, {
      text: plainText || text,
      hasImages: images.length > 0,
      hasFiles: files.length > 0,
    });
    const h = hashText(normalizeForHash(text)) || buildAttachmentFingerprint(images, files);
    // Dedup non-human items by hash; only hash-dedup human steering when no stable message id exists
    if (seenHashes && h && (!cls.isHumanUser || !id)) {
      if (seenHashes.has(h)) continue;
      seenHashes.add(h);
    }

    const kind = cls.isHumanUser
      ? (cls.sourceKind === 'user-question-reply' ? 'user-question-reply' : 'steering')
      : cls.injectionKind;

    const entry = {
      id,
      role: m.role,
      kind,
      sourceKind: cls.sourceKind,
      sourceForm: cls.sourceForm,
      text,
      plainText,
      hash: h,
      isPassive: cls.isPassive,
      isHumanUser: cls.isHumanUser,
      isActiveNotice: cls.isActiveNotice,
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
    };
    if (cls.isPassive) passive.push(entry);
    else active.push(entry);
  }
  return { active, passive };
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
    if (m.role === 'user') {
      const cls = classifyMessageOrigin(m);
      if (cls.isPassive || (!cls.isHumanUser && !cls.isActiveNotice)) continue;
    }
    return m.role === 'tool';
  }
  return false;
}

export function findLastGenuineUserIndex(turns) {
  let fallbackIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (!t || t.role !== 'user') continue;
    if (fallbackIdx === -1) fallbackIdx = i;
    const isHuman = typeof t.isHumanUser === 'boolean'
      ? t.isHumanUser
      : classifyMessageOrigin(t, {
          text: typeof t.text === 'string' ? t.text : null,
          hasImages: Array.isArray(t.images) && t.images.length > 0,
          hasFiles: Array.isArray(t.files) && t.files.length > 0,
        }).isHumanUser;
    if (isHuman) return i;
  }
  return fallbackIdx;
}
