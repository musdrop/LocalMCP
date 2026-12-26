// Shared constants, error constructor, and command-block guardrails for LocalMCP workspace tools.

export const MAX_READ_LINES = 800;
export const MAX_READ_OUTPUT_BYTES = 64 * 1024; // 64KB
export const MAX_READ_LINE_CHARS = 2000;
export const MAX_AUDIT_LINES = 200;
export const MAX_DIFF_PREVIEW_CHARS = 1600;
export const MAX_TOOL_OUTPUT_FILES = 100;
export const MAX_TOOL_OUTPUT_TOTAL_BYTES = 30 * 1024 * 1024; // 30MB
export const OUTPUT_ID_RE = /^[a-f0-9]{8,32}$/i;

export const BLOCKED_COMMAND_PATTERNS = [
  {
    re: /(?:^|&&|\|\||[;&|])\s*rm\s+(?:[^\n]*\s)?(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r)\s+(?:\/(?:\*|\s|$|["'])|~(?:\/|\s|$)|[a-z]:[\\/](?:\*|\s|$))/i,
    reason: 'Destructive root/home recursive delete (rm -rf)',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*rm\s+(?:\/(?:\*|\s)|~(?:\/|\s))\s*(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*)/i,
    reason: 'Destructive root/home recursive delete (rm -rf)',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*format(?:\.com|\.exe)?\s+/i,
    reason: 'Disk format command is blocked',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*(?:shutdown|reboot|poweroff|halt)(?:\.exe)?(?:\s|$)/i,
    reason: 'System power/shutdown command is blocked',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*(?:del|erase|rd|rmdir)(?:\.exe)?\s+[^\n]*[a-z]:\\(?:\*|\s|$|["'])/i,
    reason: 'Destructive root drive delete is blocked',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*mkfs(?:\.[a-z0-9_-]+)?\s+/i,
    reason: 'Filesystem formatting command (mkfs) is blocked',
  },
  {
    re: /(?:^|&&|\|\||[;&|])\s*dd\s+[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|disk)/i,
    reason: 'Raw block device write (dd) is blocked',
  },
  {
    re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Fork bomb is blocked',
  },
];

export function makeToolError(code, message) {
  const err = new Error(message);
  err.toolCode = code;
  err.code = code;
  return err;
}

export function clampInt(val, def, min, max) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function checkCommandBlocked(command) {
  for (const { re, reason } of BLOCKED_COMMAND_PATTERNS) {
    if (re.test(command)) return reason;
  }
  return null;
}

export function getBlockedCommandRules() {
  return BLOCKED_COMMAND_PATTERNS.map((p) => ({
    reason: p.reason,
    pattern: p.re.source,
  }));
}
