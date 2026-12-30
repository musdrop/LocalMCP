import { hashText, normalizeForHash } from './messages.js';

const ZERO_WIDTH_RE = /[\u200b\ufeff]/gu;
const LEGACY_ATTACHMENT_MARKER_RE = /\s*\[(?:图片|附件)(?:[:：][^\]]*)?\]/gu;

// Browser-rendered query bubbles flatten whitespace. The editable Quill
// document is verified separately, including indentation, before clicking.
export const promptDigest = text => hashText(normalizeForHash(String(text || '').replace(ZERO_WIDTH_RE, '')));

function stripLegacyAttachmentSuffix(actual, expected) {
  const matches = [];
  LEGACY_ATTACHMENT_MARKER_RE.lastIndex = 0;
  let m;
  while ((m = LEGACY_ATTACHMENT_MARKER_RE.exec(actual)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length });
  }
  if (matches.length === 0) {
    return (Number.isInteger(expected) && expected > 0) ? null : [];
  }
  // Require the matched markers to form a contiguous suffix at the very end.
  const trailing = [];
  let cursor = actual.length;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    if (matches[i].end !== cursor) break;
    trailing.unshift(matches[i]);
    cursor = matches[i].start;
  }
  if (trailing.length === 0) {
    return (Number.isInteger(expected) && expected > 0) ? null : [];
  }
  if (Number.isInteger(expected)) {
    if (expected < 0 || trailing.length < expected) return null;
    if (expected === 0) return [];
    const cutStart = trailing[trailing.length - expected].start;
    return [actual.slice(0, cutStart)];
  }
  return [actual.slice(0, trailing[0].start)];
}

export function matchesSubmittedPrompt(text, promptHash, mention, attachments = false, parts) {
  if (!promptHash) return false;
  const parsed = typeof parts?.plain === 'string' && Number.isInteger(parts.count);
  if (parsed && Number.isInteger(parts.expected) && parts.count !== parts.expected) return false;
  if (parsed && Boolean(attachments) !== (parts.count > 0)) return false;
  const actual = normalizeForHash(String(parsed ? parts.plain : (text ?? '')).replace(ZERO_WIDTH_RE, ''));
  const candidates = [actual];
  // Compatibility with an older reader that appended descriptions to the
  // question. Never strip literal text when the DOM supplied separate parts.
  if (attachments && !parsed) {
    const stripped = stripLegacyAttachmentSuffix(actual, parts?.expected);
    if (stripped === null) return false;
    candidates.push(...stripped);
  }
  const cleanMention = String(mention || '').trim().replace(/^@+/, '');
  return candidates.some(value => promptDigest(value) === promptHash || (!!cleanMention &&
    [cleanMention, `@${cleanMention}`].some(chip => value.startsWith(chip) && promptDigest(value.slice(chip.length)) === promptHash)));
}
