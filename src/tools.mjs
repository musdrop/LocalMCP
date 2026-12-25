// Workspace tools for LocalMCP.
// Adapted from gemini-bridge remote-mcp/tools.mjs (MIT, Copyright (c) 2026 startGalway).
//
// Differences from the original:
//   - stateless: the workspace root and permission mode are fixed at startup
//   - three permission modes: readonly / write / full
//   - write_file, edit_file and run_command are not even advertised when disallowed

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';

import { savePreWriteSnapshot } from './snapshots.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_LIST_ENTRIES = 300;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024; // 1MB
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_READ_LINES = 800;
const MAX_READ_OUTPUT_BYTES = 64 * 1024; // 64KB
const MAX_READ_LINE_CHARS = 2000;
const MAX_CMD_OUTPUT_BYTES = 32 * 1024; // displayed head+tail per stream
const MAX_CMD_HALF_BYTES = 16 * 1024; // head and tail budget
const MAX_CMD_SPILL_BYTES = 2 * 1024 * 1024; // full output spill cap per stream
const MAX_SYMLINK_HOPS = 20;
const MAX_AUDIT_LINES = 200;
const MAX_DIFF_PREVIEW_CHARS = 1600;
const MAX_DIFF_SOURCE_BYTES = 1024 * 1024;
const MAX_HASH_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PATCH_CHANGES = 50;
const MAX_PATCH_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FIND_RESULTS = 500;
const MAX_FIND_ENTRIES = 100000;
const MAX_FIND_FILES = 50000;
const MAX_FIND_DEPTH = 32;
const MAX_SEARCH_FILES = 20000;
const MAX_SEARCH_ENTRIES = 100000;
const MAX_SEARCH_PATTERN_LENGTH = 256;
const MAX_READ_MANY_FILES = 20;
const DEFAULT_READ_MANY_BYTES = 128 * 1024;
const MAX_READ_MANY_BYTES = 192 * 1024;
const MAX_MEDIA_FILE_BYTES = 4 * 1024 * 1024; // 4MB
const MAX_GIT_OUTPUT_BYTES = 64 * 1024; // 64KB
const MAX_EDIT_MULTI_HUNKS = 30;
const MAX_TOOL_OUTPUT_FILES = 100;
const MAX_TOOL_OUTPUT_TOTAL_BYTES = 30 * 1024 * 1024; // 30MB
const OUTPUT_ID_RE = /^[a-f0-9]{8,32}$/i;
const GIT_REF_RE = /^[A-Za-z0-9._/@^~-]+$/;
const MEDIA_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};
const MODE_RANK = { readonly: 0, write: 1, full: 2 };
const APPROVAL_MODES = new Set(['off', 'shell', 'mutations']);

// Default sensitive-path protection (can be fully disabled with --allow-sensitive,
// including the LocalMCP state directory; opt-out is explicit and warned).
const SENSITIVE_DIR_NAMES = new Set([
  '.git', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.localmcp',
]);
const SENSITIVE_FILE_NAMES = new Set([
  '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.htpasswd',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
]);
const SENSITIVE_ENV_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const SENSITIVE_KEY_FILE_RE = /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\..*)?$/i;

export const MODES = ['readonly', 'write', 'full'];

export const READ_ONLY_ERROR_MESSAGE =
  'LocalMCP Workspace is in read-only mode: write_file / edit_file / apply_patch / run_command are disabled';

function makeSkipDirSet(ctx) {
  if (ctx && Array.isArray(ctx.skipDirs) && ctx.skipDirs.length > 0) {
    return new Set(ctx.skipDirs);
  }
  return SKIP_DIRS;
}

function matchExtraSensitivePattern(pattern, relativePath, segments, base) {
  const raw = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw) return false;
  const lowPat = raw.toLowerCase();
  const escaped = lowPat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.');
  let re;
  try { re = new RegExp(`^${escaped}$`, 'i'); } catch (_) { return false; }
  const rel = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (rel && re.test(rel)) return true;
  if (!lowPat.includes('/')) {
    if (base && re.test(base)) return true;
    for (const seg of segments) {
      if (re.test(seg)) return true;
    }
  }
  return false;
}

const BLOCKED_COMMAND_PATTERNS = [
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

function toPosixRel(relPath) {
  if (!relPath || relPath === '.') return '.';
  return relPath.split(path.sep).join('/');
}

function clampInt(val, def, min, max) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Path sandbox
// ---------------------------------------------------------------------------

function resolveCanonicalPath(targetPath, hops = 0) {
  if (hops > MAX_SYMLINK_HOPS) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Too many symbolic link levels');
  }

  let probe = path.resolve(targetPath);
  const suffixParts = [];

  while (true) {
    try {
      const realAncestor = fs.realpathSync(probe);
      return suffixParts.length
        ? path.join(realAncestor, ...suffixParts.reverse())
        : realAncestor;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        // Follow dangling symlinks so they cannot be used to escape the root.
        try {
          const lst = fs.lstatSync(probe);
          if (lst.isSymbolicLink()) {
            const linkTarget = fs.readlinkSync(probe);
            const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
            const nextTarget = suffixParts.length
              ? path.join(resolvedLink, ...suffixParts.reverse())
              : resolvedLink;
            return resolveCanonicalPath(nextTarget, hops + 1);
          }
        } catch (_) { /* truly does not exist; walk up */ }

        const parent = path.dirname(probe);
        if (parent === probe) {
          throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Path root does not exist: ${targetPath}`);
        }
        suffixParts.push(path.basename(probe));
        probe = parent;
        continue;
      }
      throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Cannot resolve path safely: ${err.code || err.message}`);
    }
  }
}

function isPathInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../')) return false;
  return true;
}

/**
 * Rejects Windows path forms that can bypass naive name checks or address
 * special filesystems (alternate data streams, trailing dot/space aliases,
 * reserved device names, \\?\ / \\.\ namespaces).
 */
function assertPathSyntaxAllowed(relOrAbsPath) {
  if (process.platform !== 'win32') return;
  let p = String(relOrAbsPath).trim();
  if (/^[\\/]{2}[?.][\\/]/.test(p)) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Windows device namespace paths (\\\\?\\ or \\\\.\\) are not allowed');
  }
  if (/^[a-zA-Z]:[\\/]/.test(p)) p = p.slice(2);
  else if (/^[a-zA-Z]:/.test(p)) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Drive-relative paths are not allowed: ${relOrAbsPath}`);
  }
  const segments = p.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg.includes(':')) {
      throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Path contains ':' (NTFS alternate data stream or invalid segment): ${relOrAbsPath}`);
    }
    if (/[ .]$/.test(seg)) {
      throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Path segment ends with a dot or space: ${relOrAbsPath}`);
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw makeToolError('PATH_OUTSIDE_WORKSPACE', `Windows reserved device name is not allowed: ${relOrAbsPath}`);
    }
  }
}

/**
 * Resolves relOrAbsPath against rootDir and guarantees it cannot escape rootDir
 * (including via `..`, drive switch, or symlinks / dangling symlinks).
 */
export function resolveSafePath(rootDir, relOrAbsPath = '.', options = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Workspace root is not configured');
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(rootDir));
  } catch (_) {
    rootReal = resolveCanonicalPath(path.resolve(rootDir));
  }

  if (relOrAbsPath === undefined || relOrAbsPath === null || relOrAbsPath === '' || relOrAbsPath === '.') {
    return { realPath: rootReal, relativePath: '.', rootReal };
  }

  if (typeof relOrAbsPath !== 'string') {
    throw makeToolError('INVALID_ARGS', 'path must be a string');
  }
  if (relOrAbsPath.includes('\0')) {
    throw makeToolError('PATH_OUTSIDE_WORKSPACE', 'Path contains NUL byte');
  }
  assertPathSyntaxAllowed(relOrAbsPath);

  const trimmed = relOrAbsPath.trim();
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(rootReal, trimmed);

  const targetReal = resolveCanonicalPath(candidate);

  if (!options.allowOutside && !isPathInsideRoot(rootReal, targetReal)) {
    throw makeToolError(
      'PATH_OUTSIDE_WORKSPACE',
      `Access denied: "${relOrAbsPath}" resolves outside workspace root "${rootReal}"`
    );
  }

  const rel = path.relative(rootReal, targetReal);
  return { realPath: targetReal, relativePath: toPosixRel(rel), rootReal };
}

function outsideAllowed(ctx) {
  return !!(ctx && ctx.sandboxDisabled === true);
}

export function checkCommandBlocked(command) {
  for (const { re, reason } of BLOCKED_COMMAND_PATTERNS) {
    if (re.test(command)) return reason;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sensitive-path guard, atomic writes, hashing and glob helpers
// ---------------------------------------------------------------------------

function isWithinDirectory(baseDir, targetPath) {
  if (!baseDir || !targetPath) return false;
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Returns a human reason if the path is protected, otherwise null.
 * `relativePath` is relative to the workspace root and uses forward slashes.
 */
export function sensitivePathReason(realPath, relativePath, ctx = {}) {
  // Explicit opt-out: --allow-sensitive disables the whole privacy filter,
  // including the LocalMCP state directory. Default remains fully protected.
  if (ctx.allowSensitive) return null;
  if (ctx.stateDirReal && realPath && isWithinDirectory(ctx.stateDirReal, realPath)) {
    return 'LocalMCP state directory (tokens, OAuth data, audit and runtime files)';
  }

  const segments = String(relativePath || '').split('/').filter(Boolean);
  for (const seg of segments) {
    const low = seg.toLowerCase();
    const normalized = low.split(':')[0].replace(/[ .]+$/g, '');
    if (SENSITIVE_DIR_NAMES.has(low) || SENSITIVE_DIR_NAMES.has(normalized)) return `sensitive directory "${seg}"`;
  }
  const rawBase = (segments[segments.length - 1] || '').toLowerCase();
  // Normalize trailing dots/spaces and NTFS stream suffixes before matching
  // (.env::$data / ".env " must not bypass the filter on any platform).
  const base = rawBase.split(':')[0].replace(/[ .]+$/g, '');
  if (!base) return null;
  if (SENSITIVE_FILE_NAMES.has(base)) return `sensitive file "${base}"`;
  if (/^\.env(?:\.|$)/i.test(base) && !SENSITIVE_ENV_EXAMPLE_RE.test(base)) return `environment file "${base}"`;
  if (SENSITIVE_KEY_FILE_RE.test(base)) return `key/secret file "${base}"`;
  if (Array.isArray(ctx.extraSensitivePatterns) && ctx.extraSensitivePatterns.length > 0) {
    for (const pat of ctx.extraSensitivePatterns) {
      if (matchExtraSensitivePattern(pat, relativePath, segments, base)) {
        return `custom sensitive pattern "${pat}"`;
      }
    }
  }
  return null;
}

function assertNotSensitive(realPath, relativePath, ctx = {}) {
  const reason = sensitivePathReason(realPath, relativePath, ctx);
  if (reason) {
    throw makeToolError(
      'SENSITIVE_PATH',
      `Access denied: "${relativePath}" is protected (${reason}). Start the server with --allow-sensitive (or disable the sensitive filter in the admin panel) to turn off this privacy filter; that also exposes the LocalMCP state directory and is unsafe.`
    );
  }
}

function atomicWriteFile(realPath, content, modeOverride) {
  const dir = path.dirname(realPath);
  let mode = modeOverride !== undefined && modeOverride !== null ? modeOverride : 0o644;
  if (modeOverride === undefined || modeOverride === null) {
    try {
      const st = fs.statSync(realPath);
      if (st.isFile()) mode = st.mode;
    } catch (_) { /* new file */ }
  }

  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(realPath)}.localmcp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode });
    fs.renameSync(tmpPath, realPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw err;
  }
}

// Strict UTF-8 decoding for edits: invalid byte sequences must never be
// silently replaced with U+FFFD and written back. ignoreBOM preserves a leading
// BOM as U+FEFF so re-encoding keeps the exact bytes.
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function tryDecodeUtf8Strict(buf) {
  try {
    return { ok: true, text: strictUtf8Decoder.decode(buf) };
  } catch (_) {
    return { ok: false, text: null };
  }
}

function decodeUtf8Strict(buf, relativePath) {
  const r = tryDecodeUtf8Strict(buf);
  if (!r.ok) {
    throw makeToolError(
      'NOT_VALID_UTF8',
      `File is not valid UTF-8 (binary or legacy encoding such as Latin-1/GBK/Shift-JIS/UTF-16); refusing to edit ${relativePath} to avoid corrupting its bytes. Convert it to UTF-8 explicitly, or inspect it read-only.`
    );
  }
  return r.text;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256Text(text) {
  return sha256Buffer(Buffer.from(text, 'utf8'));
}

function normalizeExpectedSha256(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value.trim())) {
    throw makeToolError('INVALID_ARGS', `${fieldName} must be a 64-character hex SHA-256 string`);
  }
  return value.trim().toLowerCase();
}

function assertExpectedSha256(actualContent, expected, relativePath) {
  if (!expected) return;
  const actual = Buffer.isBuffer(actualContent) ? sha256Buffer(actualContent) : sha256Text(String(actualContent));
  if (actual !== expected) {
    throw makeToolError(
      'SHA256_MISMATCH',
      `SHA-256 mismatch for ${relativePath}: expected ${expected}, actual ${actual}. expectedSha256 is the raw-byte SHA-256 returned by read_file/get_file_info; re-read the file and retry with a fresh baseline.`
    );
  }
}

function escapeRegexChar(c) {
  return /[.*+?^${}()|[\]\\]/.test(c) ? '\\' + c : c;
}

function globToRegExp(pattern) {
  let g = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
  // A pattern without a slash matches the basename at any depth (ripgrep /
  // gitignore-like intuition): "*.md" is equivalent to "**/*.md".
  if (g && !g.includes('/')) g = '**/' + g;
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += escapeRegexChar(c);
    }
  }
  return new RegExp('^' + out + '$', 'i');
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findAllOccurrences(haystack, needle) {
  const positions = [];
  if (!needle) return positions;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    positions.push(idx);
    from = idx + Math.max(1, needle.length);
  }
  return positions;
}

function describeOccurrencesAt(content, matches, limit = 2) {
  const lines = content.split(/\r?\n/);
  const blocks = [];
  for (const m of matches.slice(0, limit)) {
    const lineNo = content.slice(0, m.start).split(/\r?\n/).length;
    const targetLineCount = content.slice(m.start, m.end).split(/\r?\n/).length;
    const start = Math.max(0, lineNo - 2);
    const end = Math.min(lines.length, lineNo + targetLineCount + 1);
    const ctx = [];
    for (let i = start; i < end; i++) ctx.push(`${i + 1}: ${lines[i].length > 160 ? lines[i].slice(0, 160) + '...' : lines[i]}`);
    blocks.push(`match at line ${lineNo}:\n${ctx.join('\n')}`);
  }
  return blocks.join('\n---\n');
}

/**
 * Shared edit matcher for edit_file and apply_patch.
 * 1. Exact byte-preserving match on the original text first.
 * 2. If not found, normalize CRLF/CR to LF in both content and target, locate
 *    the match, map indices back to the original text, and convert newlines in
 *    the inserted replacement to the file's dominant EOL. Untouched lines keep
 *    their original endings (including mixed-EOL files).
 */
function computeTextReplacement(content, target, replacement, replaceAll = false) {
  let matches = findAllOccurrences(content, target).map((idx) => ({ start: idx, end: idx + target.length }));
  let eolNormalized = false;

  if (matches.length === 0) {
    const normalizedTarget = target.replace(/\r\n|\r/g, '\n');
    let norm = '';
    const map = [];
    for (let i = 0; i < content.length;) {
      const ch = content[i];
      if (ch === '\r') {
        norm += '\n';
        map.push(i);
        i += content[i + 1] === '\n' ? 2 : 1;
      } else {
        norm += ch;
        map.push(i);
        i += 1;
      }
    }
    map.push(content.length);
    const npos = findAllOccurrences(norm, normalizedTarget);
    if (npos.length) {
      matches = npos.map((s) => ({ start: map[s], end: map[s + normalizedTarget.length] }));
      eolNormalized = true;
    }
  }

  if (matches.length === 0) {
    return { updated: null, matchCount: 0, matches: [], eolNormalized: false, noChange: false };
  }
  if (matches.length > 1 && !replaceAll) {
    return { updated: null, matchCount: matches.length, matches, eolNormalized, noChange: false };
  }

  const crlfCount = (content.match(/\r\n/g) || []).length;
  const lfCount = (content.match(/\n/g) || []).length;
  const lfOnly = lfCount - crlfCount;
  const dominant = crlfCount > 0 && crlfCount >= lfOnly ? '\r\n' : '\n';
  const effectiveReplacement = eolNormalized
    ? replacement.replace(/\r\n|\r|\n/g, dominant)
    : replacement;

  let updated = content;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];
    updated = updated.slice(0, m.start) + effectiveReplacement + updated.slice(m.end);
  }
  return { updated, matchCount: matches.length, matches, eolNormalized, noChange: updated === content };
}

function closestLineSuggestions(content, target, limit = 2) {
  const probe = target.replace(/\r\n/g, '\n').trim().split('\n').find((l) => l.trim()) || target.trim();
  const tokens = [...new Set(probe.toLowerCase().split(/[^a-z0-9_\u4e00-\u9fff]+/).filter((t) => t.length >= 3))].slice(0, 24);
  const lines = content.split('\n');
  const scored = [];
  for (let i = 0; i < lines.length; i++) {
    const low = lines[i].toLowerCase();
    let score = 0;
    if (low.includes(probe.toLowerCase())) score += 10;
    for (const tok of tokens) if (low.includes(tok)) score += 1;
    if (score > 0) scored.push({ i, score, line: lines[i] });
  }
  if (!scored.length) return '';
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, limit).map((s) => {
    const text = s.line.trim();
    return `line ${s.i + 1}: "${text.length > 160 ? text.slice(0, 160) + '...' : text}"`;
  }).join('; ');
}

// ---------------------------------------------------------------------------
// Audit helpers
// ---------------------------------------------------------------------------

function splitDiffLines(text) {
  if (text === null || text === undefined || text === '') return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function capDiffPreview(text, maxChars = MAX_DIFF_PREVIEW_CHARS) {
  if (typeof text !== 'string') return null;
  if (text.length <= maxChars) return text;
  const suffix = '\n... [diff truncated]';
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

/**
 * Compact unified-style diff preview for the audit log.
 */
export function computeDiffPreview(relPath, beforeContent, afterContent, maxChars = MAX_DIFF_PREVIEW_CHARS) {
  const label = relPath || 'file';
  const afterLines = splitDiffLines(afterContent);

  if (beforeContent === null || beforeContent === undefined) {
    const out = ['--- /dev/null', `+++ ${label}`, `@@ -0,0 +1,${afterLines.length} @@`];
    for (const line of afterLines) {
      out.push(`+${line}`);
      if (out.join('\n').length > maxChars) break;
    }
    return capDiffPreview(out.join('\n'), maxChars);
  }

  if (beforeContent === afterContent) {
    return capDiffPreview(`--- ${label}\n+++ ${label}\n (no changes)`, maxChars);
  }

  const oldLines = splitDiffLines(beforeContent);
  const newLines = afterLines;

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < (oldLines.length - prefix) &&
    suffix < (newLines.length - prefix) &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  const ctxCount = 2;
  const ctxBeforeStart = Math.max(0, prefix - ctxCount);
  const ctxBefore = oldLines.slice(ctxBeforeStart, prefix);
  const ctxAfterEnd = Math.min(oldLines.length, oldLines.length - suffix + ctxCount);
  const ctxAfter = oldLines.slice(oldLines.length - suffix, ctxAfterEnd);

  const out = [
    `--- ${label}`,
    `+++ ${label}`,
    `@@ -${ctxBeforeStart + 1},${ctxBefore.length + oldMid.length + ctxAfter.length} +${ctxBeforeStart + 1},${ctxBefore.length + newMid.length + ctxAfter.length} @@`,
    ...ctxBefore.map((l) => ` ${l}`),
    ...oldMid.map((l) => `-${l}`),
    ...newMid.map((l) => `+${l}`),
    ...ctxAfter.map((l) => ` ${l}`),
  ];
  return capDiffPreview(out.join('\n'), maxChars);
}

function truncStr(val, maxLen) {
  const s = String(val ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 3)) + '...';
}

export function summarizeToolArgs(toolName, args = {}) {
  const a = (args && typeof args === 'object') ? args : {};
  switch (toolName) {
    case 'list_dir':
      return truncStr(`path="${truncStr(a.path || '.', 120)}" depth=${a.depth ?? 2}`, 240);
    case 'search_files':
      return truncStr(`pattern="${truncStr(a.pattern || '', 80)}" path="${truncStr(a.path || '.', 80)}"`, 240);
    case 'find_files':
      return truncStr(`pattern="${truncStr(a.pattern || '', 80)}" path="${truncStr(a.path || '.', 80)}"`, 240);
    case 'read_file': {
      const range = (a.startLine !== undefined || a.endLine !== undefined)
        ? ` lines=${a.startLine ?? 1}..${a.endLine ?? 'end'}`
        : '';
      return truncStr(`path="${truncStr(a.path || '', 140)}"${range}`, 240);
    }
    case 'read_many_files': {
      const files = Array.isArray(a.files) ? a.files : [];
      const names = files.slice(0, 4).map((f) => truncStr(typeof f === 'string' ? f : ((f && f.path) || '?'), 60)).join(', ');
      return truncStr(`files=${files.length} [${names}${files.length > 4 ? ', ...' : ''}]`, 240);
    }
    case 'read_media':
      return truncStr(`path="${truncStr(a.path || '', 140)}"`, 240);
    case 'git_inspect': {
      const extras = [];
      if (a.staged) extras.push('staged');
      if (a.ref) extras.push(`ref="${truncStr(a.ref, 40)}"`);
      if (a.path) extras.push(`path="${truncStr(a.path, 80)}"`);
      return truncStr(`action=${a.action || '?'}${extras.length ? ' ' + extras.join(' ') : ''}`, 240);
    }
    case 'read_command_output':
      return truncStr(`outputId=${truncStr(a.outputId || '', 32)} stream=${a.stream || 'stdout'}${a.pattern ? ` pattern="${truncStr(a.pattern, 60)}"` : ''}`, 240);
    case 'write_file': {
      const bytes = typeof a.content === 'string' ? Buffer.byteLength(a.content, 'utf8') : 0;
      return truncStr(`path="${truncStr(a.path || '', 140)}" (${bytes} bytes)`, 240);
    }
    case 'edit_file': {
      if (Array.isArray(a.edits) && a.edits.length > 0) {
        return truncStr(`path="${truncStr(a.path || '', 100)}" edits=${a.edits.length}`, 240);
      }
      return truncStr(`path="${truncStr(a.path || '', 100)}" target="${truncStr(a.target || '', 70)}"`, 240);
    }
    case 'get_file_info':
      return truncStr(`path="${truncStr(a.path || '', 140)}"`, 240);
    case 'apply_patch': {
      const changes = Array.isArray(a.changes) ? a.changes : [];
      const paths = changes.slice(0, 4).map((c) => {
        if (!c) return '?';
        return c.type === 'move' ? `${truncStr(c.path || '?', 35)}->${truncStr(c.toPath || '?', 35)}` : truncStr(c.path || '?', 70);
      }).join(', ');
      return truncStr(`changes=${changes.length} [${paths}${changes.length > 4 ? ', ...' : ''}]`, 240);
    }
    case 'run_command': {
      const cwdPart = a.cwd ? ` cwd="${truncStr(a.cwd, 60)}"` : '';
      return truncStr(`cmd="${truncStr(a.command || '', 140)}"${cwdPart}`, 240);
    }
    case 'workspace_info':
      return '{}';
    default:
      try {
        return truncStr(JSON.stringify(a), 180);
      } catch (_) {
        return '{}';
      }
  }
}

/**
 * Appends one JSON line to <stateDir>/mcp-audit.jsonl (best-effort, capped at 200 lines).
 */
export function appendAuditEntry(stateDir, entry, maxLines = MAX_AUDIT_LINES) {
  if (!stateDir || !entry || typeof entry !== 'object') return;
  try {
    const dir = path.resolve(stateDir);
    fs.mkdirSync(dir, { recursive: true });
    const auditFile = path.join(dir, 'mcp-audit.jsonl');
    let lines = [];
    if (fs.existsSync(auditFile)) {
      const existing = fs.readFileSync(auditFile, 'utf8');
      if (existing) lines = existing.split(/\r?\n/).filter((l) => l.trim().length > 0);
    }
    lines.push(JSON.stringify(entry));
    if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines);
    const tmpFile = `${auditFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpFile, lines.join('\n') + '\n', 'utf8');
      fs.renameSync(tmpFile, auditFile);
    } catch (_) {
      fs.writeFileSync(auditFile, lines.join('\n') + '\n', 'utf8');
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (__) { /* ignore */ }
    }
  } catch (_) {
    // Audit logging is best-effort and must never fail a tool call.
  }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export function toolListDir(rootDir, args = {}, ctx = {}) {
  const depth = clampInt(args.depth, 2, 1, 4);
  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path || '.', { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx);

  let st;
  try {
    st = fs.statSync(realPath);
  } catch (_) {
    throw makeToolError('NOT_FOUND', `Directory not found: ${relativePath}`);
  }
  if (!st.isDirectory()) throw makeToolError('NOT_A_DIRECTORY', `Not a directory: ${relativePath}`);

  const entries = [];
  let truncated = false;
  const visitedDirs = new Set([realPath]);
  const skipSet = makeSkipDirSet(ctx);

  function walk(dirPath, currentDepth) {
    if (currentDepth > depth || truncated) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }
    dirents.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const d of dirents) {
      if (truncated) return;
      if (skipSet.has(d.name)) continue;
      const full = path.join(dirPath, d.name);
      const rel = toPosixRel(path.relative(rootReal, full));
      if (sensitivePathReason(full, rel, ctx)) continue;
      if (d.isDirectory()) {
        if (entries.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
        entries.push({ path: rel + '/', type: 'directory' });
        if (!visitedDirs.has(full)) {
          visitedDirs.add(full);
          walk(full, currentDepth + 1);
        }
      } else {
        if (entries.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
        entries.push({ path: rel, type: d.isSymbolicLink() ? 'symlink' : 'file' });
      }
    }
  }

  walk(realPath, 1);
  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    depth,
    entries,
    truncated,
  };
}

function normalizeGlobList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  throw makeToolError('INVALID_ARGS', 'include/exclude must be a glob string or an array of glob strings');
}

/**
 * Synchronous, sandboxed content search. Request handlers run this inside a
 * worker thread with a timeout so catastrophic regex backtracking cannot stall
 * the HTTP/MCP event loop.
 */
export function runSearchFiles(rootDir, args = {}, ctx = {}) {
  if (typeof args.pattern !== 'string' || !args.pattern.length) {
    throw makeToolError('INVALID_ARGS', 'pattern is required');
  }
  if (args.pattern.length > MAX_SEARCH_PATTERN_LENGTH) {
    throw makeToolError('INVALID_ARGS', `pattern is too long (max ${MAX_SEARCH_PATTERN_LENGTH} characters)`);
  }
  const maxResults = clampInt(args.maxResults, 50, 1, 200);
  const caseSensitive = args.caseSensitive !== false; // default: true (historical behaviour)
  const literal = args.literal === true;
  const filesOnly = args.filesOnly === true;
  const contextLines = clampInt(args.contextLines, 0, 0, 5);
  const flags = caseSensitive ? '' : 'i';
  let re;
  if (literal) {
    re = new RegExp(escapeRegex(args.pattern), flags);
  } else {
    try {
      re = new RegExp(args.pattern, flags);
    } catch (_) {
      re = new RegExp(escapeRegex(args.pattern), flags);
    }
  }

  const includeRes = normalizeGlobList(args.include).map(globToRegExp);
  const excludeRes = normalizeGlobList(args.exclude).map(globToRegExp);
  const pathAllowed = (rel) => {
    if (includeRes.length && !includeRes.some((r) => r.test(rel))) return false;
    if (excludeRes.some((r) => r.test(rel))) return false;
    return true;
  };

  const target = resolveSafePath(rootDir, args.path || '.', { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(target.realPath, target.relativePath, ctx);

  const matches = [];
  const files = [];
  const seenFiles = new Set();
  let truncated = false;
  let scannedFiles = 0;
  let visitedEntries = 0;

  function scanFile(fileAbs, rootReal) {
    if (truncated) return;
    const rel = toPosixRel(path.relative(rootReal, fileAbs));
    if (!pathAllowed(rel)) return;
    if (scannedFiles >= MAX_SEARCH_FILES) { truncated = true; return; }
    let st;
    try { st = fs.statSync(fileAbs); } catch (_) { return; }
    if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return;
    let buf;
    try { buf = fs.readFileSync(fileAbs); } catch (_) { return; }
    if (isBinaryBuffer(buf)) return;
    scannedFiles++;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      // Keep the regex input bounded per line; this also limits backtracking work.
      const lineForMatch = lines[i].length > 8000 ? lines[i].slice(0, 8000) : lines[i];
      if (re.test(lineForMatch)) {
        if (filesOnly) {
          if (!seenFiles.has(rel)) {
            if (files.length >= maxResults) { truncated = true; return; }
            seenFiles.add(rel);
            files.push(rel);
          }
          return;
        }
        if (matches.length >= maxResults) { truncated = true; return; }
        const text = lines[i].length > 400 ? lines[i].slice(0, 400) + '...' : lines[i];
        const entry = { path: rel, line: i + 1, text };
        if (contextLines > 0) {
          const before = [];
          for (let b = Math.max(0, i - contextLines); b < i; b++) {
            before.push(lines[b].length > 400 ? lines[b].slice(0, 400) + '...' : lines[b]);
          }
          const after = [];
          for (let a = i + 1; a <= Math.min(lines.length - 1, i + contextLines); a++) {
            after.push(lines[a].length > 400 ? lines[a].slice(0, 400) + '...' : lines[a]);
          }
          entry.before = before;
          entry.after = after;
        }
        matches.push(entry);
      }
    }
  }

  const skipSet = makeSkipDirSet(ctx);
  function walk(dirAbs, rootReal) {
    if (truncated) return;
    let dirents;
    try { dirents = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (_) { return; }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (truncated) return;
      visitedEntries++;
      if (visitedEntries > MAX_SEARCH_ENTRIES) { truncated = true; return; }
      if (skipSet.has(d.name)) continue;
      const full = path.join(dirAbs, d.name);
      const rel = toPosixRel(path.relative(rootReal, full));
      if (sensitivePathReason(full, rel, ctx)) continue;
      if (d.isDirectory()) walk(full, rootReal);
      else if (d.isFile()) scanFile(full, rootReal);
    }
  }

  let st;
  try { st = fs.statSync(target.realPath); } catch (_) { throw makeToolError('NOT_FOUND', `Path not found: ${target.relativePath}`); }
  if (st.isDirectory()) walk(target.realPath, target.rootReal);
  else {
    const rel = target.relativePath;
    if (pathAllowed(rel)) {
      if (st.isFile()) scanFile(target.realPath, target.rootReal);
      else if (st.isDirectory()) walk(target.realPath, target.rootReal);
    }
  }

  return {
    ok: true,
    workspaceRoot: target.rootReal,
    pattern: args.pattern,
    literal,
    caseSensitive,
    filesOnly,
    ...(filesOnly ? { files } : { matches }),
    totalReturned: filesOnly ? files.length : matches.length,
    truncated,
    scannedFiles,
  };
}

// Backward-compatible synchronous name (used by direct callers/tests).
export const toolSearchFiles = runSearchFiles;

function runWorkerTool(operation, rootDir, args = {}, ctx = {}) {
  const isFind = operation === 'find_files';
  const timeoutMs = clampInt(args.timeoutMs, 3000, 100, 15000);
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('./search-worker.mjs', import.meta.url), {
        workerData: {
          operation,
          rootDir,
          args: { ...args, timeoutMs: undefined },
          ctx: {
            stateDirReal: ctx.stateDirReal || null,
            allowSensitive: ctx.allowSensitive === true,
            sandboxDisabled: ctx.sandboxDisabled === true,
            skipDirs: Array.isArray(ctx.skipDirs) ? ctx.skipDirs : null,
            extraSensitivePatterns: Array.isArray(ctx.extraSensitivePatterns) ? ctx.extraSensitivePatterns : null,
          },
        },
      });
    } catch (err) {
      reject(makeToolError(isFind ? 'FIND_WORKER_ERROR' : 'SEARCH_WORKER_ERROR', String((err && err.message) || err)));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { worker.terminate(); } catch (_) { /* ignore */ }
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, makeToolError(
        isFind ? 'FIND_TIMEOUT' : 'SEARCH_TIMEOUT',
        isFind
          ? `File search exceeded ${timeoutMs}ms budget (very large workspace or slow disk). Narrow path, add exclude/maxDepth filters, or raise timeoutMs.`
          : `Search exceeded ${timeoutMs}ms budget (possible catastrophic regex backtracking or a very large workspace). Simplify the pattern, add include/exclude filters, or use literal: true.`
      ));
    }, timeoutMs);
    if (ctx && typeof ctx.registerAbort === 'function') {
      ctx.registerAbort(() => {
        finish(reject, makeToolError('CALL_ABORTED', 'Search was aborted by the owner.'));
      });
    }
    worker.once('message', (msg) => {
      if (msg && msg.ok) finish(resolve, msg.result);
      else {
        const err = msg && msg.error ? msg.error : { code: 'TOOL_ERROR', message: 'Worker tool failed' };
        finish(reject, makeToolError(err.code || 'TOOL_ERROR', err.message || 'Worker tool failed'));
      }
    });
    worker.once('error', (err) => {
      finish(reject, makeToolError(isFind ? 'FIND_WORKER_ERROR' : 'SEARCH_WORKER_ERROR', String((err && err.message) || err)));
    });
    worker.once('exit', (code) => {
      if (!settled) finish(reject, makeToolError(isFind ? 'FIND_WORKER_EXIT' : 'SEARCH_WORKER_EXIT', `Worker exited before returning a result (code ${code})`));
    });
  });
}

function toolSearchFilesTimed(rootDir, args = {}, ctx = {}) {
  return runWorkerTool('search_files', rootDir, args, ctx);
}

function toolFindFilesTimed(rootDir, args = {}, ctx = {}) {
  return runWorkerTool('find_files', rootDir, args, ctx);
}

export function toolReadFile(rootDir, args = {}, ctx = {}) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }
  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx);

  let st;
  try { st = fs.statSync(realPath); } catch (_) { throw makeToolError('FILE_NOT_FOUND', `File not found: ${relativePath}`); }
  if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Path is not a file: ${relativePath}`);
  if (st.size > MAX_READ_FILE_BYTES) {
    throw makeToolError('FILE_TOO_LARGE', `File exceeds 10MB read limit: ${relativePath} (${st.size} bytes)`);
  }

  const buf = fs.readFileSync(realPath);
  if (isBinaryBuffer(buf)) throw makeToolError('BINARY_FILE', `File appears to be binary: ${relativePath}`);

  const decoded = tryDecodeUtf8Strict(buf);
  const validUtf8 = decoded.ok;
  const text = validUtf8 ? decoded.text : buf.toString('utf8');
  const allLines = text === '' ? [] : text.split(/\r?\n/);
  const totalLines = allLines.length;

  const startLine = clampInt(args.startLine, 1, 1, Math.max(1, totalLines));
  const requestedEnd = args.endLine !== undefined && args.endLine !== null
    ? clampInt(args.endLine, totalLines, startLine, Math.max(startLine, totalLines))
    : totalLines;
  const maxEnd = Math.min(totalLines, requestedEnd, startLine + MAX_READ_LINES - 1);
  const outputByteCap = Number.isFinite(Number(ctx && ctx._maxOutputBytes)) && Number(ctx._maxOutputBytes) > 0
    ? Math.min(MAX_READ_OUTPUT_BYTES, Math.trunc(Number(ctx._maxOutputBytes)))
    : MAX_READ_OUTPUT_BYTES;

  const outLines = [];
  let bytesUsed = 0;
  let truncatedByBytes = false;
  let truncatedLines = 0;
  let actualEnd = startLine - 1;

  for (let ln = startLine; ln <= maxEnd; ln++) {
    const rawLine = allLines[ln - 1] ?? '';
    let shownLine = rawLine;
    if (rawLine.length > MAX_READ_LINE_CHARS) {
      shownLine = rawLine.slice(0, MAX_READ_LINE_CHARS) + `... [line truncated, ${rawLine.length} chars total]`;
      truncatedLines += 1;
    }
    const formatted = `${ln}: ${shownLine}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0);
    if (bytesUsed + lineBytes > outputByteCap) {
      truncatedByBytes = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    actualEnd = ln;
  }

  const truncatedReasons = [];
  if (truncatedLines > 0) truncatedReasons.push('line_chars');
  if (maxEnd < requestedEnd) truncatedReasons.push('line_limit');
  if (truncatedByBytes) truncatedReasons.push('byte_limit');
  const truncated = truncatedReasons.length > 0;
  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    startLine: totalLines === 0 ? 0 : startLine,
    endLine: totalLines === 0 ? 0 : actualEnd,
    totalLines,
    byteSize: buf.length,
    validUtf8,
    ...(validUtf8 ? {} : { encodingWarning: 'File is not valid UTF-8; display uses replacement characters and the text must not be edited blindly.' }),
    sha256: sha256Buffer(buf),
    lineTruncated: truncatedLines > 0,
    truncatedLines,
    truncated,
    truncatedReason: truncated ? truncatedReasons.join('+') : null,
    truncatedReasons,
    content: outLines.join('\n'),
  };
}

export function toolReadManyFiles(rootDir, args = {}, ctx = {}) {
  const rawFiles = Array.isArray(args.files) ? args.files : null;
  if (!rawFiles || rawFiles.length === 0) {
    throw makeToolError('INVALID_ARGS', 'files must be a non-empty array (1 to 20 items)');
  }
  if (rawFiles.length > MAX_READ_MANY_FILES) {
    throw makeToolError('INVALID_ARGS', `Too many files requested (max ${MAX_READ_MANY_FILES})`);
  }
  const maxTotalBytes = clampInt(args.maxTotalBytes, DEFAULT_READ_MANY_BYTES, 4096, MAX_READ_MANY_BYTES);
  const results = [];
  let totalBytes = 0;
  let succeeded = 0;
  let failed = 0;
  let budgetTruncated = false;
  let resolvedRoot = rootDir;

  for (let i = 0; i < rawFiles.length; i++) {
    const entry = rawFiles[i];
    const item = typeof entry === 'string'
      ? { path: entry }
      : (entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null);
    if (!item || typeof item.path !== 'string' || !item.path.trim()) {
      failed++;
      results.push({ ok: false, path: '', error: { code: 'INVALID_ARGS', message: `files[${i}].path is required` } });
      continue;
    }
    const remaining = maxTotalBytes - totalBytes;
    if (remaining < 256) {
      budgetTruncated = true;
      failed++;
      results.push({
        ok: false,
        path: item.path,
        error: { code: 'BATCH_BYTE_BUDGET_EXCEEDED', message: `Shared byte budget (${maxTotalBytes} bytes) exhausted; read remaining files in a follow-up call.` },
      });
      continue;
    }
    try {
      const r = toolReadFile(rootDir, {
        path: item.path,
        startLine: item.startLine,
        endLine: item.endLine,
      }, { ...ctx, _maxOutputBytes: Math.min(MAX_READ_OUTPUT_BYTES, remaining) });
      resolvedRoot = r.workspaceRoot || resolvedRoot;
      totalBytes += Buffer.byteLength(r.content || '', 'utf8');
      if (r.truncatedReasons && r.truncatedReasons.includes('byte_limit') && remaining < MAX_READ_OUTPUT_BYTES) {
        budgetTruncated = true;
      }
      succeeded++;
      const { workspaceRoot: _ws, ...rest } = r;
      results.push(rest);
    } catch (err) {
      failed++;
      results.push({
        ok: false,
        path: item.path,
        error: {
          code: (err && (err.toolCode || err.code)) || 'TOOL_ERROR',
          message: (err && err.message) || String(err),
        },
      });
    }
  }

  return {
    ok: true,
    workspaceRoot: resolvedRoot,
    files: results,
    totalRequested: rawFiles.length,
    succeeded,
    failed,
    totalBytes,
    maxTotalBytes,
    budgetTruncated,
  };
}

function matchesMediaMagic(buf, mimeType) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (mimeType === 'image/png') {
    return buf.length >= 8
      && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  if (mimeType === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    const h = buf.subarray(0, 6).toString('ascii');
    return h === 'GIF87a' || h === 'GIF89a';
  }
  if (mimeType === 'image/webp') {
    return buf.length >= 12
      && buf.subarray(0, 4).toString('ascii') === 'RIFF'
      && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return true;
}

export function toolReadMedia(rootDir, args = {}, ctx = {}) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }
  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx);

  const ext = path.extname(realPath).toLowerCase();
  const mimeType = MEDIA_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw makeToolError('UNSUPPORTED_MEDIA', `Unsupported media format "${ext || '(none)'}". Supported: .png, .jpg, .jpeg, .webp, .gif, .svg`);
  }

  let st;
  try { st = fs.statSync(realPath); } catch (_) { throw makeToolError('FILE_NOT_FOUND', `File not found: ${relativePath}`); }
  if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Path is not a file: ${relativePath}`);
  if (st.size > MAX_MEDIA_FILE_BYTES) {
    throw makeToolError('FILE_TOO_LARGE', `Media file exceeds ${Math.round(MAX_MEDIA_FILE_BYTES / (1024 * 1024))}MB limit: ${relativePath} (${st.size} bytes)`);
  }

  const buf = fs.readFileSync(realPath);
  const sha256 = sha256Buffer(buf);

  if (mimeType === 'image/svg+xml') {
    const text = decodeUtf8Strict(buf, relativePath);
    const capped = text.length > MAX_READ_OUTPUT_BYTES ? text.slice(0, MAX_READ_OUTPUT_BYTES) + '\n... [svg truncated]' : text;
    return {
      ok: true,
      workspaceRoot: rootReal,
      path: relativePath,
      mimeType,
      byteSize: buf.length,
      sha256,
      content: capped,
      truncated: text.length > MAX_READ_OUTPUT_BYTES,
    };
  }

  if (!matchesMediaMagic(buf, mimeType)) {
    throw makeToolError('INVALID_MEDIA', `File header does not match ${mimeType}: ${relativePath}`);
  }

  const meta = {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    mimeType,
    byteSize: buf.length,
    sha256,
    encoding: 'base64',
  };
  const base64 = buf.toString('base64');
  return {
    ...meta,
    __mcpContent: [
      { type: 'text', text: JSON.stringify(meta, null, 2) },
      { type: 'image', data: base64, mimeType },
    ],
  };
}

function unquoteGitPath(p) {
  let s = String(p || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { s = JSON.parse(s); } catch (_) { s = s.slice(1, -1); }
  }
  return s.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isGitRelPathSensitive(rootReal, relPath, ctx) {
  if (ctx && ctx.allowSensitive) return false;
  const clean = unquoteGitPath(relPath);
  if (!clean) return false;
  const abs = path.resolve(rootReal, clean);
  return Boolean(sensitivePathReason(abs, clean, ctx));
}

function redactSensitiveDiffOutput(rawDiff, rootReal, ctx) {
  if (!rawDiff || (ctx && ctx.allowSensitive)) return { text: rawDiff, redactedFiles: 0 };
  const lines = rawDiff.split('\n');
  const out = [];
  let redactedFiles = 0;
  let skipping = false;

  for (const line of lines) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) {
      const pA = unquoteGitPath(m[1]);
      const pB = unquoteGitPath(m[2]);
      if (isGitRelPathSensitive(rootReal, pA, ctx) || isGitRelPathSensitive(rootReal, pB, ctx)) {
        skipping = true;
        redactedFiles++;
        out.push(`diff --git a/${pA} b/${pB}`);
        out.push('[redacted: sensitive path protected by LocalMCP]');
        continue;
      }
      skipping = false;
      out.push(line);
      continue;
    }
    if (!skipping) out.push(line);
  }
  return { text: out.join('\n'), redactedFiles };
}

function runGitExec(rootReal, gitArgs, ctx = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', gitArgs, {
      cwd: rootReal,
      shell: false,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') {
          reject(makeToolError('GIT_UNAVAILABLE', 'git executable is not installed or not in PATH'));
          return;
        }
        const msg = String(stderr || err.message || 'git command failed').trim();
        if (/not a git repository/i.test(msg)) {
          reject(makeToolError('NOT_A_GIT_REPO', `Workspace is not a git repository: ${rootReal}`));
          return;
        }
        reject(makeToolError('GIT_ERROR', msg.slice(0, 800)));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (ctx && typeof ctx.registerAbort === 'function') {
      ctx.registerAbort(() => {
        try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      });
    }
  });
}

export async function toolGitInspect(rootDir, args = {}, ctx = {}) {
  const action = String(args.action || '').trim().toLowerCase();
  if (!['status', 'diff', 'log', 'show'].includes(action)) {
    throw makeToolError('INVALID_ARGS', 'action must be one of: status | diff | log | show');
  }
  const rootReal = resolveWorkspaceRoot(rootDir);

  let targetRel = '';
  if (args.path !== undefined && args.path !== null && String(args.path).trim() !== '') {
    const resolved = resolveSafePath(rootReal, String(args.path), { allowOutside: false });
    assertNotSensitive(resolved.realPath, resolved.relativePath, ctx);
    targetRel = resolved.relativePath === '.' ? '' : resolved.relativePath;
  }

  let ref = '';
  if (args.ref !== undefined && args.ref !== null && String(args.ref).trim() !== '') {
    ref = String(args.ref).trim();
    if (ref.startsWith('-') || !GIT_REF_RE.test(ref) || ref.length > 128) {
      throw makeToolError('INVALID_ARGS', `Invalid git ref: ${ref}`);
    }
  }

  const statOnly = args.statOnly === true;
  const staged = args.staged === true;
  const limit = clampInt(args.limit, 15, 1, 50);

  if (action === 'status') {
    const gitArgs = ['status', '--porcelain=v1', '-b', '-uall'];
    if (targetRel) gitArgs.push('--', targetRel);
    const { stdout } = await runGitExec(rootReal, gitArgs, ctx);
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    let branch = '';
    const entries = [];
    let redactedSensitive = 0;
    for (const line of lines) {
      if (line.startsWith('## ')) {
        branch = line.slice(3).trim();
        continue;
      }
      const code = line.slice(0, 2);
      const rest = line.slice(3);
      const parts = rest.includes(' -> ') ? rest.split(' -> ') : [rest];
      const isSens = parts.some((p) => isGitRelPathSensitive(rootReal, p, ctx));
      if (isSens) {
        redactedSensitive++;
        continue;
      }
      entries.push({ status: code, path: unquoteGitPath(parts[parts.length - 1]), ...(parts.length > 1 ? { from: unquoteGitPath(parts[0]) } : {}) });
    }
    return {
      ok: true,
      workspaceRoot: rootReal,
      action: 'status',
      branch,
      clean: entries.length === 0 && redactedSensitive === 0,
      entries: entries.slice(0, 300),
      truncated: entries.length > 300,
      redactedSensitive,
    };
  }

  if (action === 'log') {
    const gitArgs = ['log', '-n', String(limit), '--date=iso-strict', '--format=%H%x09%h%x09%an%x09%ad%x09%s'];
    if (ref) gitArgs.push(ref);
    if (targetRel) gitArgs.push('--', targetRel);
    const { stdout } = await runGitExec(rootReal, gitArgs, ctx);
    const commits = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [hash, shortHash, author, date, ...subj] = line.split('\t');
      return { hash, shortHash, author, date, subject: subj.join('\t') };
    });
    return {
      ok: true,
      workspaceRoot: rootReal,
      action: 'log',
      ref: ref || 'HEAD',
      path: targetRel || '.',
      commits,
    };
  }

  if (action === 'diff') {
    const gitArgs = ['diff', '--no-color'];
    if (staged) gitArgs.push('--staged');
    if (statOnly) gitArgs.push('--stat');
    if (ref) gitArgs.push(ref);
    if (targetRel) gitArgs.push('--', targetRel);
    const { stdout } = await runGitExec(rootReal, gitArgs, ctx);
    const redacted = statOnly
      ? { text: stdout, redactedFiles: 0 }
      : redactSensitiveDiffOutput(stdout, rootReal, ctx);
    const truncated = Buffer.byteLength(redacted.text, 'utf8') > MAX_GIT_OUTPUT_BYTES;
    const output = truncated
      ? Buffer.from(redacted.text, 'utf8').subarray(0, MAX_GIT_OUTPUT_BYTES).toString('utf8') + '\n... [diff truncated at 64KB]'
      : redacted.text;
    return {
      ok: true,
      workspaceRoot: rootReal,
      action: 'diff',
      staged,
      statOnly,
      ref: ref || null,
      path: targetRel || '.',
      redactedSensitiveFiles: redacted.redactedFiles,
      truncated,
      output,
    };
  }

  // action === 'show'
  const showRef = ref || 'HEAD';
  const gitArgs = ['show', '--no-color', ...(statOnly ? ['--stat'] : []), showRef];
  if (targetRel) gitArgs.push('--', targetRel);
  const { stdout } = await runGitExec(rootReal, gitArgs, ctx);
  const redacted = statOnly
    ? { text: stdout, redactedFiles: 0 }
    : redactSensitiveDiffOutput(stdout, rootReal, ctx);
  const truncated = Buffer.byteLength(redacted.text, 'utf8') > MAX_GIT_OUTPUT_BYTES;
  const output = truncated
    ? Buffer.from(redacted.text, 'utf8').subarray(0, MAX_GIT_OUTPUT_BYTES).toString('utf8') + '\n... [show output truncated at 64KB]'
    : redacted.text;
  return {
    ok: true,
    workspaceRoot: rootReal,
    action: 'show',
    ref: showRef,
    statOnly,
    path: targetRel || '.',
    redactedSensitiveFiles: redacted.redactedFiles,
    truncated,
    output,
  };
}

export function cleanupToolOutputDir(stateDir, { maxFiles = MAX_TOOL_OUTPUT_FILES, maxTotalBytes = MAX_TOOL_OUTPUT_TOTAL_BYTES } = {}) {
  if (!stateDir) return;
  const dir = path.join(path.resolve(stateDir), 'tool-output');
  if (!fs.existsSync(dir)) return;
  try {
    const files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(stdout|stderr)\.log$/i.test(d.name))
      .map((d) => {
        const full = path.join(dir, d.name);
        const st = fs.statSync(full);
        return { full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first
    let totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    while (files.length > maxFiles || (totalBytes > maxTotalBytes && files.length > 2)) {
      const victim = files.pop();
      if (!victim) break;
      totalBytes -= victim.size;
      try { fs.unlinkSync(victim.full); } catch (_) { /* ignore */ }
    }
  } catch (_) { /* best-effort */ }
}

export function readSpilledCommandOutput(stateDir, { outputId, stream = 'stdout', startLine, endLine, pattern, maxMatches } = {}) {
  const id = typeof outputId === 'string' ? outputId.trim() : '';
  if (!OUTPUT_ID_RE.test(id)) {
    throw makeToolError('INVALID_ARGS', 'outputId must be a valid hex id returned by run_command');
  }
  const stName = String(stream || 'stdout').trim().toLowerCase();
  if (stName !== 'stdout' && stName !== 'stderr') {
    throw makeToolError('INVALID_ARGS', 'stream must be "stdout" or "stderr"');
  }
  if (!stateDir) {
    throw makeToolError('OUTPUT_NOT_AVAILABLE', 'State directory is not configured for spilled command outputs');
  }
  const filePath = path.join(path.resolve(stateDir), 'tool-output', `${id}.${stName}.log`);
  if (!fs.existsSync(filePath)) {
    throw makeToolError('OUTPUT_NOT_FOUND', `Saved ${stName} log not found for outputId "${id}" (it may have been cleaned up)`);
  }
  const buf = fs.readFileSync(filePath);
  const text = buf.toString('utf8');
  const allLines = text === '' ? [] : text.split(/\r?\n/);
  const totalLines = allLines.length;

  if (typeof pattern === 'string' && pattern.length > 0) {
    const cap = clampInt(maxMatches, 50, 1, 200);
    let re;
    try { re = new RegExp(pattern, 'i'); } catch (_) { re = new RegExp(escapeRegex(pattern), 'i'); }
    const matches = [];
    let truncated = false;
    for (let i = 0; i < allLines.length; i++) {
      const probe = allLines[i].length > 8000 ? allLines[i].slice(0, 8000) : allLines[i];
      if (re.test(probe)) {
        if (matches.length >= cap) { truncated = true; break; }
        matches.push({ line: i + 1, text: allLines[i].length > 400 ? allLines[i].slice(0, 400) + '...' : allLines[i] });
      }
    }
    return {
      ok: true,
      outputId: id,
      stream: stName,
      totalLines,
      byteSize: buf.length,
      pattern,
      matches,
      totalReturned: matches.length,
      truncated,
    };
  }

  const sLine = clampInt(startLine, 1, 1, Math.max(1, totalLines));
  const reqEnd = endLine !== undefined && endLine !== null
    ? clampInt(endLine, totalLines, sLine, Math.max(sLine, totalLines))
    : totalLines;
  const maxEnd = Math.min(totalLines, reqEnd, sLine + MAX_READ_LINES - 1);
  const outLines = [];
  let bytesUsed = 0;
  let truncatedByBytes = false;
  let actualEnd = sLine - 1;
  for (let ln = sLine; ln <= maxEnd; ln++) {
    const raw = allLines[ln - 1] ?? '';
    const shown = raw.length > MAX_READ_LINE_CHARS ? raw.slice(0, MAX_READ_LINE_CHARS) + '... [line truncated]' : raw;
    const formatted = `${ln}: ${shown}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0);
    if (bytesUsed + lineBytes > MAX_READ_OUTPUT_BYTES) {
      truncatedByBytes = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    actualEnd = ln;
  }
  return {
    ok: true,
    outputId: id,
    stream: stName,
    startLine: totalLines === 0 ? 0 : sLine,
    endLine: totalLines === 0 ? 0 : actualEnd,
    totalLines,
    byteSize: buf.length,
    truncated: truncatedByBytes || maxEnd < reqEnd,
    content: outLines.join('\n'),
  };
}

export function toolReadCommandOutput(_rootDir, args = {}, ctx = {}) {
  return readSpilledCommandOutput(ctx && ctx.stateDir, args);
}

export function toolWriteFile(rootDir, args = {}, ctx = null) {
  if (typeof args.path !== 'string' || !args.path.trim()) throw makeToolError('INVALID_ARGS', 'path is required');
  if (typeof args.content !== 'string') throw makeToolError('INVALID_ARGS', 'content must be a string');

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx || {});

  const expected = normalizeExpectedSha256(args.expectedSha256, 'expectedSha256');
  let beforeContent = null;
  let beforeSha256 = null;
  let prevBuf = null;
  let prevStat = null;
  try { prevStat = fs.statSync(realPath); } catch (err) {
    if (!err || !['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
  }

  if (prevStat) {
    if (!prevStat.isFile()) throw makeToolError('NOT_A_FILE', `Path exists and is not a regular file: ${relativePath}`);
    if (prevStat.size > MAX_HASH_FILE_BYTES) {
      if (expected) {
        throw makeToolError(
          'FILE_TOO_LARGE_FOR_SHA256',
          `expectedSha256 cannot be verified for ${relativePath}: file is ${prevStat.size} bytes, exceeding the ${MAX_HASH_FILE_BYTES}-byte hashing limit. Omit expectedSha256 or use a smaller file.`
        );
      }
    } else {
      prevBuf = fs.readFileSync(realPath);
      beforeSha256 = sha256Buffer(prevBuf);
    }

    if (expected) {
      if (!prevBuf) {
        throw makeToolError('FILE_TOO_LARGE_FOR_SHA256', `expectedSha256 cannot be verified for ${relativePath} (file exceeds the hashing limit)`);
      }
      assertExpectedSha256(prevBuf, expected, relativePath);
    }

    if (prevBuf) {
      const decoded = tryDecodeUtf8Strict(prevBuf);
      if (!decoded.ok && !expected) {
        throw makeToolError(
          'NOT_VALID_UTF8',
          `Refusing to overwrite ${relativePath}: existing file is not valid UTF-8 (or is binary), so write_file cannot safely replace it without an explicit raw-byte baseline. Provide expectedSha256 from get_file_info/read_file to confirm the overwrite.`
        );
      }
      if (decoded.ok && prevStat.size <= MAX_DIFF_SOURCE_BYTES) beforeContent = decoded.text;
    }
  }

  if (expected && !prevStat) {
    throw makeToolError(
      'SHA256_MISMATCH',
      `expectedSha256 was provided but ${relativePath} does not exist; expected an existing file with that raw-byte SHA-256.`
    );
  }

  const afterSha256 = sha256Text(args.content);
  const diff = beforeContent !== null
    ? computeDiffPreview(relativePath, beforeContent, args.content)
    : computeDiffPreview(relativePath, prevStat ? `(${prevBuf ? 'non-UTF-8' : 'large'} file replaced; no text diff)` : null, args.content);
  const dryRun = args.dryRun === true;

  if (!dryRun) {
    fs.mkdirSync(path.dirname(realPath), { recursive: true });
    // Re-verify after creating parent directories (defends against symlink tricks).
    const verified = resolveSafePath(rootReal, realPath, { allowOutside: outsideAllowed(ctx) });
    assertNotSensitive(verified.realPath, relativePath, ctx || {});
    if (ctx && typeof ctx.recordSnapshotItems === 'function') {
      ctx.recordSnapshotItems([{
        relativePath,
        realPath: verified.realPath,
        action: prevStat ? 'write' : 'create',
        existed: Boolean(prevStat),
        beforeBuffer: prevBuf,
        beforeMode: prevStat ? prevStat.mode : null,
        beforeSha256,
        afterSha256,
      }]);
    }
    atomicWriteFile(verified.realPath, args.content);
  }

  if (ctx && typeof ctx.setDiffPreview === 'function') {
    ctx.setDiffPreview(diff);
  }

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    bytesWritten: Buffer.byteLength(args.content, 'utf8'),
    beforeSha256,
    afterSha256,
    sha256: afterSha256,
    ...(dryRun ? { dryRun: true } : {}),
  };
}

export function toolEditFile(rootDir, args = {}, ctx = null) {
  if (typeof args.path !== 'string' || !args.path.trim()) throw makeToolError('INVALID_ARGS', 'path is required');
  const hasEditsArray = Array.isArray(args.edits);
  let editList;
  if (hasEditsArray) {
    if (args.edits.length === 0 || args.edits.length > MAX_EDIT_MULTI_HUNKS) {
      throw makeToolError('INVALID_ARGS', `edits must contain between 1 and ${MAX_EDIT_MULTI_HUNKS} items`);
    }
    editList = args.edits.map((e, i) => {
      if (!e || typeof e !== 'object' || Array.isArray(e)) throw makeToolError('INVALID_ARGS', `edits[${i}] must be an object`);
      if (typeof e.target !== 'string' || e.target.length === 0) throw makeToolError('INVALID_ARGS', `edits[${i}].target must be a non-empty string`);
      if (typeof e.replacement !== 'string') throw makeToolError('INVALID_ARGS', `edits[${i}].replacement must be a string`);
      return { target: e.target, replacement: e.replacement, replaceAll: e.replaceAll === true };
    });
  } else {
    if (typeof args.target !== 'string' || args.target.length === 0) throw makeToolError('INVALID_ARGS', 'target must be a non-empty string (or provide edits array)');
    if (typeof args.replacement !== 'string') throw makeToolError('INVALID_ARGS', 'replacement must be a string');
    editList = [{ target: args.target, replacement: args.replacement, replaceAll: args.replaceAll === true }];
  }

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx || {});

  let st;
  try { st = fs.statSync(realPath); } catch (_) { throw makeToolError('FILE_NOT_FOUND', `File not found: ${relativePath}`); }
  if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Path is not a file: ${relativePath}`);

  const originalBuffer = fs.readFileSync(realPath);
  const beforeSha256 = sha256Buffer(originalBuffer);
  assertExpectedSha256(originalBuffer, normalizeExpectedSha256(args.expectedSha256, 'expectedSha256'), relativePath);
  const originalContent = decodeUtf8Strict(originalBuffer, relativePath);

  let working = originalContent;
  let totalMatchCount = 0;
  let anyEolNormalized = false;
  for (let i = 0; i < editList.length; i++) {
    const item = editList[i];
    const prefix = hasEditsArray ? `edits[${i}]: ` : '';
    const res = computeTextReplacement(working, item.target, item.replacement, item.replaceAll);
    if (res.matchCount === 0) {
      const suggestion = closestLineSuggestions(working, item.target);
      throw makeToolError(
        'TARGET_NOT_FOUND',
        `${prefix}Target text not found in ${relativePath}.${suggestion ? ' Closest lines — ' + suggestion : ''}`
      );
    }
    if (res.matchCount > 1 && !item.replaceAll) {
      throw makeToolError(
        'TARGET_NOT_UNIQUE',
        `${prefix}Target text occurs ${res.matchCount} times in ${relativePath}. Include more surrounding context so it matches exactly once, or set replaceAll: true. First matches:\n${describeOccurrencesAt(working, res.matches, 2)}`
      );
    }
    working = res.updated;
    totalMatchCount += res.matchCount;
    if (res.eolNormalized) anyEolNormalized = true;
  }

  const updated = working;
  const noChange = updated === originalContent;
  const afterSha256 = sha256Text(updated);
  const dryRun = args.dryRun === true;
  if (!noChange && !dryRun) {
    if (ctx && typeof ctx.recordSnapshotItems === 'function') {
      ctx.recordSnapshotItems([{
        relativePath,
        realPath,
        action: 'edit',
        existed: true,
        beforeBuffer: originalBuffer,
        beforeMode: st.mode,
        beforeSha256,
        afterSha256,
      }]);
    }
    atomicWriteFile(realPath, updated);
  }

  if (ctx && typeof ctx.setDiffPreview === 'function') {
    ctx.setDiffPreview(computeDiffPreview(relativePath, originalContent, updated));
  }

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    matchCount: totalMatchCount,
    replaced: totalMatchCount,
    editsApplied: editList.length,
    replaceAll: hasEditsArray ? editList.some((e) => e.replaceAll) : editList[0].replaceAll,
    eolNormalized: anyEolNormalized,
    noChange,
    dryRun,
    beforeSha256,
    afterSha256,
    sha256: dryRun ? beforeSha256 : afterSha256,
  };
}

export function runFindFiles(rootDir, args = {}, ctx = {}) {
  if (typeof args.pattern !== 'string' || !args.pattern.trim()) {
    throw makeToolError('INVALID_ARGS', 'pattern is required');
  }
  const pattern = args.pattern.trim();
  const maxResults = clampInt(args.maxResults, 100, 1, MAX_FIND_RESULTS);
  const maxDepth = clampInt(args.maxDepth, MAX_FIND_DEPTH, 1, MAX_FIND_DEPTH);
  const excludeRes = normalizeGlobList(args.exclude).map(globToRegExp);
  const target = resolveSafePath(rootDir, args.path || '.', { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(target.realPath, target.relativePath, ctx);

  const hasWildcard = /[*?]/.test(pattern);
  const matcher = hasWildcard
    ? globToRegExp(pattern)
    : new RegExp(escapeRegex(pattern.replace(/\\/g, '/')), 'i');

  const matches = [];
  let truncated = false;
  let truncatedReason = null;
  let scannedFiles = 0;
  let visitedEntries = 0;

  function testFile(fileAbs, rootReal) {
    if (truncated) return;
    if (scannedFiles >= MAX_FIND_FILES) {
      truncated = true;
      truncatedReason = 'file_limit';
      return;
    }
    scannedFiles++;
    const rel = toPosixRel(path.relative(rootReal, fileAbs));
    if (!matcher.test(rel)) return;
    if (matches.length >= maxResults) {
      truncated = true;
      truncatedReason = 'result_limit';
      return;
    }
    matches.push(rel);
  }

  const skipSet = makeSkipDirSet(ctx);
  function walk(dirAbs, rootReal, depth) {
    if (truncated) return;
    if (depth > maxDepth) return;
    let dirents;
    try { dirents = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (_) { return; }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (truncated) return;
      visitedEntries++;
      if (visitedEntries > MAX_FIND_ENTRIES) {
        truncated = true;
        truncatedReason = 'entry_limit';
        return;
      }
      if (skipSet.has(d.name)) continue;
      const full = path.join(dirAbs, d.name);
      const rel = toPosixRel(path.relative(rootReal, full));
      if (sensitivePathReason(full, rel, ctx)) continue;
      if (excludeRes.some((r) => r.test(rel))) continue;
      if (d.isDirectory()) walk(full, rootReal, depth + 1);
      else if (d.isFile()) testFile(full, rootReal);
    }
  }

  let st;
  try { st = fs.statSync(target.realPath); } catch (_) { throw makeToolError('NOT_FOUND', `Path not found: ${target.relativePath}`); }
  if (st.isDirectory()) walk(target.realPath, target.rootReal, 1);
  else if (st.isFile()) testFile(target.realPath, target.rootReal);

  return {
    ok: true,
    workspaceRoot: target.rootReal,
    pattern,
    matches,
    totalReturned: matches.length,
    truncated,
    truncatedReason,
    scannedFiles,
    visitedEntries,
  };
}

// Backward-compatible synchronous name (direct callers/tests).
export const toolFindFiles = runFindFiles;

export function toolGetFileInfo(rootDir, args = {}, ctx = {}) {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw makeToolError('INVALID_ARGS', 'path is required');
  }
  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx);

  let st;
  try { st = fs.statSync(realPath); } catch (_) { throw makeToolError('FILE_NOT_FOUND', `Path not found: ${relativePath}`); }
  const info = {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    type: st.isDirectory() ? 'directory' : (st.isFile() ? 'file' : 'other'),
    size: st.size,
    mtimeMs: st.mtimeMs,
    mtime: new Date(st.mtimeMs).toISOString(),
    birthtimeMs: st.birthtimeMs,
    birthtime: new Date(st.birthtimeMs).toISOString(),
    mode: st.mode,
    modeOctal: (st.mode & 0o777).toString(8).padStart(3, '0'),
    hardLinks: st.nlink,
  };
  if (st.isFile()) {
    if (st.size <= MAX_HASH_FILE_BYTES) {
      try {
        const buf = fs.readFileSync(realPath);
        info.sha256 = sha256Buffer(buf);
        const binary = isBinaryBuffer(buf);
        info.binary = binary;
        const decoded = binary ? { ok: false } : tryDecodeUtf8Strict(buf);
        info.validUtf8 = decoded.ok;
        info.utf8Editable = decoded.ok;
        if (!decoded.ok) info.encodingWarning = 'File is not valid UTF-8 (or is binary); edit_file/apply_patch will refuse it.';
      } catch (_) { /* best-effort hash */ }
    } else {
      info.sha256Omitted = `file exceeds ${Math.round(MAX_HASH_FILE_BYTES / (1024 * 1024))}MB hashing limit`;
      info.sha256OmittedCode = 'FILE_TOO_LARGE_FOR_SHA256';
    }
  }
  return info;
}

/**
 * Structured multi-file patch:
 *   { changes: [
 *       { type: 'create', path, content },
 *       { type: 'replace', path, oldText, newText, expectedSha256? },
 *       { type: 'delete', path, expectedSha256? }
 *   ] }
 * All changes are validated before any mutation. `replace` requires exactly one
 * occurrence of oldText. Optional expectedSha256 guards against stale writes.
 * If a later filesystem write fails, already-applied changes are rolled back.
 */
export function toolApplyPatch(rootDir, args = {}, ctx = {}) {
  if (!Array.isArray(args.changes) || args.changes.length === 0) {
    throw makeToolError('INVALID_ARGS', 'changes must be a non-empty array');
  }
  if (args.changes.length > MAX_PATCH_CHANGES) {
    throw makeToolError('INVALID_ARGS', `Too many changes (max ${MAX_PATCH_CHANGES})`);
  }
  const dryRun = args.dryRun === true;
  const staged = [];
  const seenPaths = new Set();
  let totalStagedBytes = 0;

  for (let idx = 0; idx < args.changes.length; idx++) {
    const ch = args.changes[idx];
    if (!ch || typeof ch !== 'object' || Array.isArray(ch)) {
      throw makeToolError('INVALID_ARGS', `changes[${idx}] must be an object`);
    }
    const type = String(ch.type || '').trim().toLowerCase();
    if (!['create', 'replace', 'delete', 'move'].includes(type)) {
      throw makeToolError('INVALID_ARGS', `changes[${idx}].type must be create | replace | delete | move`);
    }
    if (typeof ch.path !== 'string' || !ch.path.trim()) {
      throw makeToolError('INVALID_ARGS', `changes[${idx}].path is required`);
    }

    const resolved = resolveSafePath(rootDir, ch.path, { allowOutside: outsideAllowed(ctx) });
    const dedupeKey = process.platform === 'win32' ? resolved.realPath.toLowerCase() : resolved.realPath;
    if (seenPaths.has(dedupeKey)) {
      throw makeToolError('DUPLICATE_PATCH_PATH', `Path appears more than once in changes: ${resolved.relativePath}`);
    }
    seenPaths.add(dedupeKey);
    assertNotSensitive(resolved.realPath, resolved.relativePath, ctx);

    let st = null;
    try {
      st = fs.statSync(resolved.realPath);
    } catch (err) {
      if (!err || !['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
    }

    const expectedField = `changes[${idx}].expectedSha256`;
    const expectedSha = normalizeExpectedSha256(ch.expectedSha256, expectedField);

    let beforeBuffer = null;
    let beforeContent = null;
    let binary = false;
    let beforeMode = null;
    let newContent = null;
    let eolNormalized = false;
    let noChange = false;
    let toRealPath = null;
    let toRelativePath = null;

    if (type === 'create') {
      if (expectedSha) throw makeToolError('INVALID_ARGS', `changes[${idx}].expectedSha256 is not valid for create (there is no existing file to hash)`);
      if (st) throw makeToolError('ALREADY_EXISTS', `File already exists: ${resolved.relativePath} (use replace or write_file)`);
      if (typeof ch.content !== 'string') throw makeToolError('INVALID_ARGS', `changes[${idx}].content must be a string for create`);
      newContent = ch.content;
      totalStagedBytes += Buffer.byteLength(newContent, 'utf8');
    } else if (type === 'replace') {
      if (!st) throw makeToolError('FILE_NOT_FOUND', `File not found: ${resolved.relativePath}`);
      if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Path is not a file: ${resolved.relativePath}`);
      if (st.size > MAX_READ_FILE_BYTES) throw makeToolError('FILE_TOO_LARGE', `File exceeds 10MB edit limit: ${resolved.relativePath}`);
      beforeMode = st.mode;
      beforeBuffer = fs.readFileSync(resolved.realPath);
      assertExpectedSha256(beforeBuffer, expectedSha, resolved.relativePath);
      beforeContent = decodeUtf8Strict(beforeBuffer, resolved.relativePath);
      binary = false;
      let hunks;
      if (Array.isArray(ch.edits)) {
        if (ch.edits.length === 0 || ch.edits.length > MAX_EDIT_MULTI_HUNKS) {
          throw makeToolError('INVALID_ARGS', `changes[${idx}].edits must contain 1 to ${MAX_EDIT_MULTI_HUNKS} hunks`);
        }
        hunks = ch.edits.map((h, hi) => {
          if (!h || typeof h !== 'object' || Array.isArray(h)) throw makeToolError('INVALID_ARGS', `changes[${idx}].edits[${hi}] must be an object`);
          if (typeof h.oldText !== 'string' || h.oldText.length === 0) throw makeToolError('INVALID_ARGS', `changes[${idx}].edits[${hi}].oldText must be a non-empty string`);
          if (typeof h.newText !== 'string') throw makeToolError('INVALID_ARGS', `changes[${idx}].edits[${hi}].newText must be a string`);
          return h;
        });
      } else {
        if (typeof ch.oldText !== 'string' || ch.oldText.length === 0) {
          throw makeToolError('INVALID_ARGS', `changes[${idx}].oldText must be a non-empty string for replace`);
        }
        if (typeof ch.newText !== 'string') {
          throw makeToolError('INVALID_ARGS', `changes[${idx}].newText must be a string for replace`);
        }
        hunks = [{ oldText: ch.oldText, newText: ch.newText }];
      }
      let working = beforeContent;
      for (let hi = 0; hi < hunks.length; hi++) {
        const rep = computeTextReplacement(working, hunks[hi].oldText, hunks[hi].newText, false);
        if (rep.matchCount === 0) {
          const suggestion = closestLineSuggestions(working, hunks[hi].oldText);
          throw makeToolError(
            'PATCH_TARGET_NOT_FOUND',
            `oldText not found in ${resolved.relativePath}.${suggestion ? ' Closest lines — ' + suggestion : ''}`
          );
        }
        if (rep.matchCount > 1) {
          throw makeToolError(
            'PATCH_TARGET_AMBIGUOUS',
            `oldText occurs ${rep.matchCount} times in ${resolved.relativePath}; include more surrounding context so it is unique.\n${describeOccurrencesAt(working, rep.matches, 2)}`
          );
        }
        working = rep.updated;
        if (rep.eolNormalized) eolNormalized = true;
      }
      newContent = working;
      noChange = newContent === beforeContent;
      totalStagedBytes += Buffer.byteLength(newContent, 'utf8') + beforeBuffer.length;
    } else if (type === 'move') {
      if (typeof ch.toPath !== 'string' || !ch.toPath.trim()) {
        throw makeToolError('INVALID_ARGS', `changes[${idx}].toPath is required for move`);
      }
      const resolvedTo = resolveSafePath(rootDir, ch.toPath, { allowOutside: outsideAllowed(ctx) });
      const toKey = process.platform === 'win32' ? resolvedTo.realPath.toLowerCase() : resolvedTo.realPath;
      if (seenPaths.has(toKey)) {
        throw makeToolError('DUPLICATE_PATCH_PATH', `Destination path conflicts with another path in changes: ${resolvedTo.relativePath}`);
      }
      seenPaths.add(toKey);
      assertNotSensitive(resolvedTo.realPath, resolvedTo.relativePath, ctx);
      if (!st) throw makeToolError('FILE_NOT_FOUND', `File not found: ${resolved.relativePath}`);
      if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Only files can be moved with apply_patch: ${resolved.relativePath}`);
      let toSt = null;
      try { toSt = fs.statSync(resolvedTo.realPath); } catch (err) {
        if (!err || !['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
      }
      if (toSt) throw makeToolError('ALREADY_EXISTS', `Destination path already exists: ${resolvedTo.relativePath}`);
      beforeMode = st.mode;
      beforeBuffer = fs.readFileSync(resolved.realPath);
      assertExpectedSha256(beforeBuffer, expectedSha, resolved.relativePath);
      binary = isBinaryBuffer(beforeBuffer);
      toRealPath = resolvedTo.realPath;
      toRelativePath = resolvedTo.relativePath;
      totalStagedBytes += beforeBuffer.length;
    } else { // delete
      if (!st) throw makeToolError('FILE_NOT_FOUND', `File not found: ${resolved.relativePath}`);
      if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Only files can be deleted with apply_patch: ${resolved.relativePath}`);
      beforeMode = st.mode;
      beforeBuffer = fs.readFileSync(resolved.realPath);
      assertExpectedSha256(beforeBuffer, expectedSha, resolved.relativePath);
      binary = isBinaryBuffer(beforeBuffer);
      const decoded = binary ? { ok: false, text: null } : tryDecodeUtf8Strict(beforeBuffer);
      beforeContent = decoded.ok ? decoded.text : null;
      totalStagedBytes += beforeBuffer.length;
    }

    if (totalStagedBytes > MAX_PATCH_TOTAL_BYTES) {
      throw makeToolError(
        'PATCH_TOO_LARGE',
        `Staged patch payload exceeds the ${Math.round(MAX_PATCH_TOTAL_BYTES / (1024 * 1024))}MB limit; split the patch into smaller apply_patch calls.`
      );
    }

    staged.push({
      index: idx,
      type,
      realPath: resolved.realPath,
      relativePath: resolved.relativePath,
      toRealPath,
      toRelativePath,
      beforeBuffer,
      beforeContent,
      beforeMode,
      binary,
      newContent,
      eolNormalized,
      noChange,
    });
  }

  function collectMissingDirs(dir) {
    const missing = [];
    let cur = path.resolve(dir);
    while (!fs.existsSync(cur)) {
      missing.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return missing;
  }

  // All validation passed — apply, rolling back on the first failure.
  if (!dryRun) {
    if (ctx && typeof ctx.recordSnapshotItems === 'function') {
      const snapItems = staged
        .filter((item) => !(item.type === 'replace' && item.noChange))
        .map((item) => ({
          relativePath: item.relativePath,
          realPath: item.realPath,
          action: item.type,
          toPath: item.toRelativePath || null,
          toRealPath: item.toRealPath || null,
          existed: item.type !== 'create',
          beforeBuffer: item.beforeBuffer,
          beforeMode: item.beforeMode,
          beforeSha256: item.beforeBuffer ? sha256Buffer(item.beforeBuffer) : null,
          afterSha256: item.type === 'move'
            ? (item.beforeBuffer ? sha256Buffer(item.beforeBuffer) : null)
            : (item.newContent !== null ? sha256Text(item.newContent) : null),
        }));
      if (snapItems.length) ctx.recordSnapshotItems(snapItems);
    }
    const applied = [];
    try {
      for (const item of staged) {
        if (item.type === 'delete') {
          fs.unlinkSync(item.realPath);
          applied.push({ item, createdDirs: [] });
        } else if (item.type === 'move') {
          const createdDirs = collectMissingDirs(path.dirname(item.toRealPath));
          try {
            fs.mkdirSync(path.dirname(item.toRealPath), { recursive: true });
            const verifiedTo = resolveSafePath(rootDir, item.toRealPath, { allowOutside: outsideAllowed(ctx) });
            assertNotSensitive(verifiedTo.realPath, item.toRelativePath, ctx);
            atomicWriteFile(verifiedTo.realPath, item.beforeBuffer, item.beforeMode);
            fs.unlinkSync(item.realPath);
          } catch (moveErr) {
            try { if (fs.existsSync(item.toRealPath)) fs.unlinkSync(item.toRealPath); } catch (_) { /* ignore */ }
            for (const d of createdDirs) {
              try { fs.rmdirSync(d); } catch (_) { /* ignore */ }
            }
            throw moveErr;
          }
          applied.push({ item, createdDirs });
        } else if (item.type === 'replace' && item.noChange) {
          applied.push({ item, createdDirs: [], skipped: true });
        } else {
          const createdDirs = collectMissingDirs(path.dirname(item.realPath));
          try {
            fs.mkdirSync(path.dirname(item.realPath), { recursive: true });
            const verified = resolveSafePath(rootDir, item.realPath, { allowOutside: outsideAllowed(ctx) });
            assertNotSensitive(verified.realPath, item.relativePath, ctx);
            atomicWriteFile(verified.realPath, item.newContent, item.type === 'replace' ? item.beforeMode : undefined);
          } catch (writeErr) {
            if (item.type === 'create') {
              try { fs.unlinkSync(item.realPath); } catch (_) { /* ignore */ }
              for (const d of createdDirs) {
                try { fs.rmdirSync(d); } catch (_) { /* only empty dirs are removed */ }
              }
            }
            throw writeErr;
          }
          applied.push({ item, createdDirs });
        }
      }
    } catch (err) {
      for (let i = applied.length - 1; i >= 0; i--) {
        const { item, createdDirs } = applied[i];
        try {
          if (item.type === 'create') {
            try { fs.unlinkSync(item.realPath); } catch (_) { /* ignore */ }
            for (const d of createdDirs) {
              try { fs.rmdirSync(d); } catch (_) { /* only empty dirs are removed */ }
            }
          } else if (item.type === 'move') {
            atomicWriteFile(item.realPath, item.beforeBuffer, item.beforeMode);
            try { if (fs.existsSync(item.toRealPath)) fs.unlinkSync(item.toRealPath); } catch (_) { /* ignore */ }
            for (const d of createdDirs) {
              try { fs.rmdirSync(d); } catch (_) { /* ignore */ }
            }
          } else if (item.type === 'delete') {
            atomicWriteFile(item.realPath, item.beforeBuffer, item.beforeMode);
          } else if (!item.noChange) {
            atomicWriteFile(item.realPath, item.beforeBuffer, item.beforeMode);
          }
        } catch (_) { /* best-effort rollback */ }
      }
      throw makeToolError('PATCH_APPLY_FAILED', `Failed to apply patch and rolled back applied changes: ${(err && err.message) || err}`);
    }
  }

  const previewParts = [];
  const summary = [];
  for (const item of staged) {
    if (item.type === 'replace' || item.type === 'create') {
      previewParts.push(computeDiffPreview(item.relativePath, item.beforeContent, item.newContent));
    } else if (item.type === 'move') {
      previewParts.push(`--- ${item.relativePath}\n+++ ${item.toRelativePath}\n (moved ${item.beforeBuffer.length} bytes)`);
    } else {
      previewParts.push(item.binary
        ? `--- ${item.relativePath}\n+++ /dev/null\n (binary file deleted, ${item.beforeBuffer.length} bytes)`
        : computeDiffPreview(item.relativePath, item.beforeContent, ''));
    }
    summary.push({
      path: item.relativePath,
      ...(item.toRelativePath ? { toPath: item.toRelativePath } : {}),
      type: item.type,
      beforeSha256: item.beforeBuffer ? sha256Buffer(item.beforeBuffer) : null,
      afterSha256: item.type === 'move'
        ? (item.beforeBuffer ? sha256Buffer(item.beforeBuffer) : null)
        : (item.newContent !== null ? sha256Text(item.newContent) : null),
      eolNormalized: item.eolNormalized,
      noChange: item.noChange,
    });
  }
  if (ctx && typeof ctx.setDiffPreview === 'function') {
    ctx.setDiffPreview(capDiffPreview(previewParts.join('\n\n'), MAX_DIFF_PREVIEW_CHARS));
  }

  return {
    ok: true,
    workspaceRoot: rootDir,
    dryRun,
    ...(dryRun ? { planned: summary, applied: [] } : { applied: summary }),
    count: summary.length,
  };
}

export function toolRunCommand(rootDir, args = {}, ctx = {}) {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) throw makeToolError('INVALID_ARGS', 'command is required and must be a non-empty string');

  const blockedReason = checkCommandBlocked(command);
  if (blockedReason) throw makeToolError('COMMAND_BLOCKED', `Command blocked by safety policy: ${blockedReason}`);

  const { realPath: cwdReal, relativePath: cwdRel, rootReal } = resolveSafePath(rootDir, args.cwd || '.', { allowOutside: outsideAllowed(ctx) });
  let st;
  try { st = fs.statSync(cwdReal); } catch (_) { throw makeToolError('NOT_FOUND', `Working directory not found: ${cwdRel}`); }
  if (!st.isDirectory()) throw makeToolError('NOT_A_DIRECTORY', `Working directory is not a directory: ${cwdRel}`);

  const defaultCmdTimeout = clampInt(ctx.commandTimeoutMs, 30000, 1000, 300000);
  const maxCmdTimeout = Math.max(120000, defaultCmdTimeout);
  const timeoutMs = clampInt(args.timeoutMs, defaultCmdTimeout, 1000, maxCmdTimeout);

  function makeCollector() {
    const spillChunks = [];
    let spillBytes = 0;
    let totalBytes = 0;
    let tail = Buffer.alloc(0);
    return {
      push(chunk) {
        totalBytes += chunk.length;
        if (spillBytes < MAX_CMD_SPILL_BYTES) {
          const take = Math.min(chunk.length, MAX_CMD_SPILL_BYTES - spillBytes);
          spillChunks.push(chunk.subarray(0, take));
          spillBytes += take;
        }
        tail = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        if (tail.length > MAX_CMD_HALF_BYTES) tail = tail.subarray(tail.length - MAX_CMD_HALF_BYTES);
      },
      finish() {
        const truncated = totalBytes > MAX_CMD_OUTPUT_BYTES;
        let text;
        if (!truncated) {
          text = Buffer.concat(spillChunks).toString('utf8');
        } else {
          const head = Buffer.concat(spillChunks).subarray(0, MAX_CMD_HALF_BYTES).toString('utf8');
          const tailText = tail.toString('utf8');
          const tailBytes = Buffer.byteLength(tailText, 'utf8');
          const omitted = Math.max(0, totalBytes - Math.min(MAX_CMD_HALF_BYTES, spillBytes) - tailBytes);
          text = head + `\n...[middle omitted: ${omitted} bytes; keeping head + tail]...\n` + tailText;
        }
        return {
          text,
          totalBytes,
          truncated,
          spillBuffer: Buffer.concat(spillChunks),
          spillTruncated: totalBytes > MAX_CMD_SPILL_BYTES,
        };
      },
    };
  }

  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];

    let child;
    try {
      child = spawn(shell, shellArgs, {
        cwd: cwdReal,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX: become a process-group leader so a timeout can terminate the
        // entire tree (shell + children), not just the direct shell process.
        detached: !isWin,
      });
    } catch (err) {
      reject(makeToolError('SPAWN_FAILED', `Failed to spawn command: ${err.message}`));
      return;
    }

    const stdoutCollector = makeCollector();
    const stderrCollector = makeCollector();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timeoutTimer = null;
    let killTimer = null;
    let settleTimer = null;

    child.stdout.on('data', (chunk) => stdoutCollector.push(chunk));
    child.stderr.on('data', (chunk) => stderrCollector.push(chunk));

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (settleTimer) clearTimeout(settleTimer);
      timeoutTimer = null;
      killTimer = null;
      settleTimer = null;
    };

    const finish = (code, signal, forced = false) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const stdoutInfo = stdoutCollector.finish();
      const stderrInfo = stderrCollector.finish();

      let stdoutPath = null;
      let stderrPath = null;
      let outputId = null;
      if (ctx && ctx.stateDir) {
        try {
          const outputDir = path.join(path.resolve(ctx.stateDir), 'tool-output');
          fs.mkdirSync(outputDir, { recursive: true });
          const base = String(ctx.auditId || crypto.randomBytes(6).toString('hex'));
          outputId = base;
          stdoutPath = path.join(outputDir, `${base}.stdout.log`);
          stderrPath = path.join(outputDir, `${base}.stderr.log`);
          fs.writeFileSync(stdoutPath, stdoutInfo.spillBuffer);
          fs.writeFileSync(stderrPath, stderrInfo.spillBuffer);
          cleanupToolOutputDir(ctx.stateDir);
          if (typeof ctx.setOutputId === 'function') ctx.setOutputId(outputId);
        } catch (_) {
          stdoutPath = null;
          stderrPath = null;
          outputId = null;
        }
      }

      const exitCode = typeof code === 'number' ? code : (timedOut || aborted ? -1 : 1);
      resolve({
        ok: exitCode === 0 && !timedOut && !aborted && !forced,
        workspaceRoot: rootReal,
        cwd: cwdReal,
        exitCode,
        signal: signal || null,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        forceSettled: forced || undefined,
        stdout: stdoutInfo.text,
        stderr: stderrInfo.text,
        stdoutTruncated: stdoutInfo.truncated,
        stderrTruncated: stderrInfo.truncated,
        stdoutBytes: stdoutInfo.totalBytes,
        stderrBytes: stderrInfo.totalBytes,
        outputId,
        stdoutPath,
        stderrPath,
        outputSpillTruncated: stdoutInfo.spillTruncated || stderrInfo.spillTruncated,
        outputLengthNote: 'displayed output keeps at most 16KB head + 16KB tail per stream; if truncated, call read_command_output with outputId to inspect or search the full log (up to 2MB per stream).',
      });
    };

    const killTree = () => {
      try {
        if (isWin && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else if (child.pid) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { try { child.kill('SIGTERM'); } catch (__) { /* ignore */ } }
          killTimer = setTimeout(() => {
            try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (__) { /* ignore */ } }
          }, 1500);
          killTimer.unref?.();
        }
      } catch (_) { /* ignore */ }
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree();
      // Even if a grandchild keeps stdout/stderr pipes open and `close` never
      // arrives, return a bounded timeout result.
      settleTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch (_) { /* ignore */ }
        try { child.stderr?.destroy(); } catch (_) { /* ignore */ }
        finish(-1, null, true);
      }, 4500);
      settleTimer.unref?.();
    }, timeoutMs);

    if (ctx && typeof ctx.registerAbort === 'function') {
      ctx.registerAbort(() => {
        if (settled) return;
        aborted = true;
        killTree();
        settleTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch (_) { /* ignore */ }
          try { child.stderr?.destroy(); } catch (_) { /* ignore */ }
          finish(-1, 'SIGKILL', true);
        }, 1500);
        settleTimer.unref?.();
      });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(makeToolError('SPAWN_FAILED', `Command execution error: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      finish(code, signal, false);
    });
  });
}

// ---------------------------------------------------------------------------
// MCP tool schemas
// ---------------------------------------------------------------------------

const TOOL_DEFS = [
  {
    name: 'list_dir',
    title: 'List Directory',
    description:
      'List files and directories inside the sandboxed workspace. Skips .git and node_modules, caps at 300 entries.',
    annotations: { title: 'List Directory', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or workspace-contained directory path (default ".").' },
        depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Maximum recursion depth (default 2, max 4).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    title: 'Search Files',
    description:
      'Search UTF-8 text files inside the workspace using a regex or literal substring pattern (runs in a worker thread with a timeout, default 3000ms). Supports include/exclude path globs, caseSensitive, literal, filesOnly, and contextLines (0-5 surrounding lines). Skips binary files, files >1MB, .git, node_modules and protected sensitive paths.',
    annotations: { title: 'Search Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Regular expression (or literal substring fallback) to search for.' },
        path: { type: 'string', description: 'Optional relative directory or file path to search within (default ".").' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matching lines to return (default 50, max 200).' },
        include: { type: 'array', items: { type: 'string' }, description: 'Optional glob filters on relative paths to include (e.g. ["src/**/*.js", "*.md"]).' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Optional glob filters on relative paths to exclude (e.g. ["dist/**", "*.lock"]).' },
        caseSensitive: { type: 'boolean', description: 'Case-sensitive matching (default true).' },
        literal: { type: 'boolean', description: 'Treat pattern as a literal string instead of a regular expression.' },
        filesOnly: { type: 'boolean', description: 'Return only matching file paths instead of line matches.' },
        contextLines: { type: 'integer', minimum: 0, maximum: 5, description: 'Include up to N lines of before/after context for each match (default 0).' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 15000, description: 'Search time budget in ms (default 3000, max 15000).' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_files',
    title: 'Find Files',
    description:
      'Find files by path glob or substring (case-insensitive) in a worker thread with a timeout. Supports *, ** and ?. A pattern without "/" matches basenames at any depth ("*.md" == "**/*.md"); use "src/*.js" for a specific directory. Supports exclude/maxDepth, skips .git, node_modules and protected sensitive paths. Returns up to 500 matches.',
    annotations: { title: 'Find Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Path glob (e.g. "src/**/*.js", "*.md") or plain substring when no wildcard is present.' },
        path: { type: 'string', description: 'Optional directory to search within (default ".").' },
        maxResults: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum number of file paths to return (default 100, max 500).' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Optional globs on relative paths to exclude (patterns without "/" match basenames at any depth).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 32, description: 'Maximum directory depth to traverse (default 32, max 32).' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 15000, description: 'Find timeout budget in ms (default 3000, max 15000).' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    title: 'Read File',
    description:
      'Read lines from a text file inside the workspace (1-based inclusive line numbers, capped at 800 lines or 64KB; lines longer than 2000 characters are truncated with a marker). Returns raw-byte sha256, byteSize and validUtf8; feed sha256 into expectedSha256 before writing. truncated=true covers line/byte/range truncation and reports truncatedReason(s).',
    annotations: { title: 'Read File', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        startLine: { type: 'integer', minimum: 1, description: '1-based start line number (default 1).' },
        endLine: { type: 'integer', minimum: 1, description: '1-based inclusive end line number.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_many_files',
    title: 'Read Multiple Files',
    description:
      'Batch-read up to 20 workspace text files in a single round-trip with a shared byte budget (default 128KB, max 192KB). Returns per-file line-numbered content and raw-byte sha256; individual errors do not fail the rest of the batch. Prefer this over repeated read_file calls when inspecting multiple files.',
    annotations: { title: 'Read Multiple Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'List of files (with optional line ranges) to read.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
              startLine: { type: 'integer', minimum: 1, description: 'Optional 1-based start line.' },
              endLine: { type: 'integer', minimum: 1, description: 'Optional 1-based inclusive end line.' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        maxTotalBytes: { type: 'integer', minimum: 4096, maximum: 196608, description: 'Shared byte budget across all files (default 131072, max 196608).' },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_media',
    title: 'Read Image / Media',
    description:
      'Read a local image/visual asset (.png, .jpg, .jpeg, .webp, .gif, .svg, up to 4MB) inside the workspace and return it as a multimodal image block (or UTF-8 XML for SVG) so Web AI can inspect screenshots, diagrams, and UI assets directly.',
    annotations: { title: 'Read Image / Media', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Image file path inside the workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_file_info',
    title: 'Get File Info',
    description:
      'Return metadata for a workspace path: type (file/directory), size, mtime, and SHA-256 for files up to 20MB. Use the SHA-256 as expectedSha256 for replace/delete changes in apply_patch.',
    // (metadata fields include mode, modeOctal, hardLinks, birthtime, validUtf8 when readable)
    annotations: { title: 'Get File Info', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File or directory path inside the workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'git_inspect',
    title: 'Inspect Git Repository',
    description:
      'Safely inspect Git repository state in readonly/write/full mode without exposing .git internals or requiring shell access. Supports fixed read-only actions: status (branch & modified files), diff (unstaged/staged diff), log (recent commits), and show (commit details). Sensitive file paths and their diffs are automatically redacted.',
    annotations: { title: 'Inspect Git Repository', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'show'], description: 'Read-only Git operation to run.' },
        staged: { type: 'boolean', description: 'For diff: inspect staged (--staged) changes instead of working tree changes.' },
        statOnly: { type: 'boolean', description: 'For diff/show: return compact --stat summary instead of full patch.' },
        ref: { type: 'string', description: 'Optional git ref/commit/range (e.g. "HEAD~1", "main..HEAD") for log, diff, or show.' },
        path: { type: 'string', description: 'Optional workspace-relative path to scope the inspection.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'For log: number of recent commits to return (default 15, max 50).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    title: 'Write File',
    description:
      'Create or overwrite a UTF-8 file inside the workspace (automatically creates parent directories). Only available in write/full mode. expectedSha256 is the raw-byte SHA-256 from read_file/get_file_info; overwriting an existing non-UTF-8/binary file requires it.',
    annotations: { title: 'Write File', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        content: { type: 'string', description: 'Full UTF-8 file content to write.' },
        expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file (from read_file/get_file_info) to guard against overwriting newer changes.' },
        dryRun: { type: 'boolean', description: 'Validate and preview diff without writing to disk.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    title: 'Edit File',
    description:
      'Perform one or more exact string replacements in a valid UTF-8 file inside the workspace (non-UTF-8 files are refused with NOT_VALID_UTF8). Supply either target+replacement OR edits:[{target,replacement,replaceAll?}] (up to 30 sequential hunks applied atomically). Each target must match EXACTLY ONCE by default; set replaceAll: true for every occurrence. LF targets match CRLF files while preserving each untouched line ending. dryRun:true validates/diffs without writing. Only available in write/full mode.',
    annotations: { title: 'Edit File', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        target: { type: 'string', minLength: 1, description: 'Exact existing text to replace (for single-hunk edit).' },
        replacement: { type: 'string', description: 'Replacement text (for single-hunk edit).' },
        replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default false).' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          description: 'Multiple sequential replacements in the same file (use instead of target/replacement).',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', minLength: 1, description: 'Exact existing text to replace.' },
              replacement: { type: 'string', description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace every occurrence of this hunk (default false).' },
            },
            required: ['target', 'replacement'],
            additionalProperties: false,
          },
        },
        expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file (from read_file/get_file_info) to guard against stale edits.' },
        dryRun: { type: 'boolean', description: 'Validate and return diff/hashes without writing to disk.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'apply_patch',
    title: 'Apply Multi-File Patch',
    description:
      'Apply a structured multi-file patch in write/full mode: up to 50 create/replace/delete/move changes. All changes are validated first; replace supports single oldText/newText OR edits:[{oldText,newText}] for multiple non-adjacent hunks in one file; move renames/relocates text or binary files atomically via toPath; optional raw-byte expectedSha256 prevents stale writes (not allowed for create); failed applies are rolled back automatically. dryRun:true validates without writing. Prefer this over many edit_file calls for multi-file edits.',
    annotations: { title: 'Apply Multi-File Patch', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['create', 'replace', 'delete', 'move'] },
              path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
              toPath: { type: 'string', minLength: 1, description: 'Destination path inside the workspace (required for move).' },
              content: { type: 'string', description: 'Full content for create.' },
              oldText: { type: 'string', minLength: 1, description: 'Exact text to replace (must occur exactly once) for replace.' },
              newText: { type: 'string', description: 'Replacement text for replace.' },
              edits: {
                type: 'array',
                minItems: 1,
                maxItems: 30,
                description: 'Multiple sequential {oldText, newText} hunks for a single replace entry.',
                items: {
                  type: 'object',
                  properties: {
                    oldText: { type: 'string', minLength: 1 },
                    newText: { type: 'string' },
                  },
                  required: ['oldText', 'newText'],
                  additionalProperties: false,
                },
              },
              expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file for replace/delete/move (not allowed for create).' },
            },
            required: ['type', 'path'],
            additionalProperties: false,
          },
        },
        dryRun: { type: 'boolean', description: 'Validate all changes and return planned hashes/diff preview without touching disk.' },
      },
      required: ['changes'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_command',
    title: 'Run Shell Command',
    description:
      'Execute a shell command with the workspace as working directory (default timeout 30s, max 120s). Output shows at most 16KB head + 16KB tail per stream; when truncated, pass the returned outputId to read_command_output to inspect or search the full log (up to 2MB per stream). On timeout the whole process tree is terminated. Only available in full mode. Commands run with your user privileges: the working directory is constrained, the process is NOT sandboxed.',
    annotations: { title: 'Run Shell Command', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional working directory inside the workspace (default ".").' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Command timeout in milliseconds (default 30000, max 120000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_command_output',
    title: 'Read Command Output',
    description:
      'Read or search the full spilled stdout/stderr log saved by a previous run_command call using its outputId. Solves sandbox restrictions on reading state-directory log paths directly. Only available in full mode.',
    annotations: { title: 'Read Command Output', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        outputId: { type: 'string', minLength: 8, description: 'The outputId returned by run_command.' },
        stream: { type: 'string', enum: ['stdout', 'stderr'], description: 'Which stream log to inspect (default "stdout").' },
        startLine: { type: 'integer', minimum: 1, description: '1-based start line (when reading a range).' },
        endLine: { type: 'integer', minimum: 1, description: '1-based inclusive end line.' },
        pattern: { type: 'string', description: 'Optional regex/text filter to search matching lines inside the full output.' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matching lines when pattern is specified (default 50).' },
      },
      required: ['outputId'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_info',
    title: 'Get Workspace Info',
    description: 'Return the workspace root, current permission mode, and available tools.',
    annotations: { title: 'Get Workspace Info', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const TOOL_NAMES_BY_MODE = {
  readonly: ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info'],
  write: ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'workspace_info'],
  full: ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'run_command', 'read_command_output', 'workspace_info'],
};

/**
 * Resolves and validates a workspace root directory (absolute or ~-prefixed).
 */
function resolveWorkspaceRoot(dir) {
  let raw = typeof dir === 'string' ? dir.trim() : '';
  if (!raw) throw makeToolError('INVALID_WORKSPACE', 'workspaceDir is required');
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    raw = path.join(os.homedir(), raw.slice(1));
  }
  if (!path.isAbsolute(raw)) {
    throw makeToolError('INVALID_WORKSPACE', `Workspace path must be absolute: ${raw}`);
  }
  const resolved = path.resolve(raw);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (_) {
    throw makeToolError('WORKSPACE_NOT_FOUND', `Workspace directory does not exist: ${resolved}`);
  }
  let st;
  try {
    st = fs.statSync(real);
  } catch (_) {
    throw makeToolError('WORKSPACE_NOT_FOUND', `Workspace directory does not exist: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw makeToolError('WORKSPACE_NOT_A_DIRECTORY', `Workspace path is not a directory: ${real}`);
  }
  return real;
}

/**
 * Creates the tool executor bound to a workspace root and a permission mode.
 * Both can be hot-swapped at runtime with setWorkspace() / setMode().
 */
export function createWorkspaceTools({
  workspaceDir,
  mode: initialMode = 'readonly',
  stateDir,
  log = () => {},
  allowSensitive: initialAllowSensitive = false,
  sandbox: initialSandbox = true,
  disabledTools: initialDisabledTools = [],
  skipDirs: initialSkipDirs = null,
  extraSensitivePatterns: initialExtraSensitive = [],
  commandTimeoutMs: initialCommandTimeoutMs = 30000,
  auditEnabled: initialAuditEnabled = true,
  maxAuditLines: initialMaxAuditLines = MAX_AUDIT_LINES,
  snapshotsEnabled: initialSnapshotsEnabled = true,
  maxSnapshots: initialMaxSnapshots = 100,
  requireApproval: initialRequireApproval = 'off',
  requestApproval: defaultRequestApproval = null,
  onEvent = null,
} = {}) {
  if (!MODES.includes(initialMode)) throw new Error(`Invalid mode: ${initialMode} (expected ${MODES.join(' | ')})`);
  let rootReal = resolveWorkspaceRoot(workspaceDir);
  const initialRoot = rootReal;
  let workspaceEpoch = 1;
  const stateDirReal = stateDir
    ? (() => {
        const resolved = path.resolve(stateDir);
        try { return fs.realpathSync(resolved); } catch (_) { return resolved; }
      })()
    : null;

  let mode = initialMode;
  let allowSensitive = initialAllowSensitive === true;
  let sandboxDisabled = initialSandbox === false;
  let allowWrite = mode === 'write' || mode === 'full';
  let allowShell = mode === 'full';
  let disabledTools = new Set(Array.isArray(initialDisabledTools) ? initialDisabledTools.map((x) => String(x || '').trim()).filter(Boolean) : []);
  let skipDirs = Array.isArray(initialSkipDirs) && initialSkipDirs.length > 0 ? [...initialSkipDirs] : Array.from(SKIP_DIRS);
  let extraSensitivePatterns = Array.isArray(initialExtraSensitive) ? [...initialExtraSensitive] : [];
  let commandTimeoutMs = clampInt(initialCommandTimeoutMs, 30000, 1000, 300000);
  let auditEnabled = initialAuditEnabled !== false;
  let maxAuditLines = clampInt(initialMaxAuditLines, MAX_AUDIT_LINES, 50, 50000);
  let snapshotsEnabled = initialSnapshotsEnabled !== false;
  let maxSnapshots = clampInt(initialMaxSnapshots, 100, 10, 1000);
  let requireApproval = APPROVAL_MODES.has(initialRequireApproval) ? initialRequireApproval : 'off';
  let approvalHook = typeof defaultRequestApproval === 'function' ? defaultRequestApproval : null;
  let allowedNames = new Set();
  let advertised = [];
  const activeCalls = new Map();

  function emitEvent(evt) {
    if (typeof onEvent === 'function') {
      try { onEvent(evt); } catch (_) { /* best-effort */ }
    }
  }

  function effectiveModeForCaller(caller) {
    const cap = caller && typeof caller.maxMode === 'string' && MODES.includes(caller.maxMode)
      ? caller.maxMode
      : null;
    if (!cap) return mode;
    return MODE_RANK[cap] < MODE_RANK[mode] ? cap : mode;
  }

  function allowedNamesForMode(effMode) {
    const byMode = TOOL_NAMES_BY_MODE[effMode] || [];
    return new Set(byMode.filter((name) => !disabledTools.has(name)));
  }

  function recomputeTools() {
    allowedNames = allowedNamesForMode(mode);
    advertised = TOOL_DEFS.filter((t) => allowedNames.has(t.name));
  }
  recomputeTools();

  /**
   * Hot-swaps the permission mode. Tool lists and execute() enforcement follow
   * immediately; existing MCP sessions see the new tools on their next tools/list.
   */
  function setMode(nextMode) {
    const m = String(nextMode || '').trim().toLowerCase();
    if (!MODES.includes(m)) throw new Error(`Invalid mode: ${nextMode} (expected ${MODES.join(' | ')})`);
    mode = m;
    allowWrite = mode === 'write' || mode === 'full';
    allowShell = mode === 'full';
    recomputeTools();
    log(`[mode] permission mode changed to ${mode}`);
    emitEvent({ type: 'mode_changed', mode });
    return mode;
  }

  /**
   * Hot-swaps the workspace root. All file/shell tools immediately use the new
   * root as their sandbox; paths in the old root become inaccessible.
   */
  function setWorkspace(nextDir) {
    const nextReal = resolveWorkspaceRoot(nextDir);
    const prev = rootReal;
    rootReal = nextReal;
    if (nextReal !== prev) {
      workspaceEpoch += 1;
      emitEvent({ type: 'workspace_changed', previousRoot: prev, root: nextReal, workspaceEpoch });
    }
    log(`[workspace] root changed: ${prev} -> ${nextReal}`);
    return rootReal;
  }

  /**
   * Runtime opt-out from the privacy (sensitive path) filter. Includes the
   * LocalMCP state directory; use only when the user explicitly asks for it.
   */
  function setAllowSensitive(next) {
    allowSensitive = next === true;
    log(`[security] sensitive path filter ${allowSensitive ? 'DISABLED (all sensitive paths and state directory exposed)' : 'enabled'}`);
    return allowSensitive;
  }

  /**
   * Runtime opt-out from workspace path confinement for file tools.
   * run_command was already outside the sandbox in full mode.
   */
  function setSandboxDisabled(next) {
    sandboxDisabled = next === true;
    log(`[security] workspace path sandbox ${sandboxDisabled ? 'DISABLED (file tools may access arbitrary local paths)' : 'enabled'}`);
    return sandboxDisabled;
  }

  function setDisabledTools(list) {
    disabledTools = new Set(Array.isArray(list) ? list.map((x) => String(x || '').trim()).filter(Boolean) : []);
    recomputeTools();
    return Array.from(disabledTools);
  }

  function setSkipDirs(list) {
    skipDirs = Array.isArray(list) && list.length > 0
      ? Array.from(new Set(list.map((x) => String(x || '').trim()).filter(Boolean)))
      : Array.from(SKIP_DIRS);
    return [...skipDirs];
  }

  function setExtraSensitivePatterns(list) {
    extraSensitivePatterns = Array.isArray(list)
      ? Array.from(new Set(list.map((x) => String(x || '').trim()).filter(Boolean)))
      : [];
    return [...extraSensitivePatterns];
  }

  function setCommandTimeoutMs(ms) {
    commandTimeoutMs = clampInt(ms, 30000, 1000, 300000);
    return commandTimeoutMs;
  }

  function setAuditConfig({ enabled, maxLines } = {}) {
    if (typeof enabled === 'boolean') auditEnabled = enabled;
    if (maxLines !== undefined) maxAuditLines = clampInt(maxLines, MAX_AUDIT_LINES, 50, 50000);
  }

  function setSnapshotConfig({ enabled, maxCount } = {}) {
    if (typeof enabled === 'boolean') snapshotsEnabled = enabled;
    if (maxCount !== undefined) maxSnapshots = clampInt(maxCount, 100, 10, 1000);
  }

  function setApprovalConfig({ mode: nextApprovalMode, handler } = {}) {
    if (typeof nextApprovalMode === 'string' && APPROVAL_MODES.has(nextApprovalMode)) {
      requireApproval = nextApprovalMode;
    }
    if (handler !== undefined) {
      approvalHook = typeof handler === 'function' ? handler : null;
    }
  }

  function listActiveCalls() {
    const now = Date.now();
    return Array.from(activeCalls.values()).map((c) => ({
      auditId: c.auditId,
      tool: c.tool,
      argsSummary: c.argsSummary,
      startedAt: c.startedAt,
      elapsedMs: Math.max(0, now - c.startedAt),
      clientId: c.clientId || null,
      clientName: c.clientName || null,
      canAbort: typeof c.abortFn === 'function',
    }));
  }

  function abortCall(auditId) {
    const rec = activeCalls.get(String(auditId || ''));
    if (!rec || typeof rec.abortFn !== 'function') return false;
    try { rec.abortFn(); } catch (_) { /* ignore */ }
    return true;
  }

  function abortAllCalls() {
    let count = 0;
    for (const rec of activeCalls.values()) {
      if (typeof rec.abortFn === 'function') {
        try { rec.abortFn(); count++; } catch (_) { /* ignore */ }
      }
    }
    return count;
  }

  function listAllToolCatalog() {
    const byMode = new Set(TOOL_NAMES_BY_MODE[mode] || []);
    return TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      minMode: TOOL_NAMES_BY_MODE.readonly.includes(t.name)
        ? 'readonly'
        : (TOOL_NAMES_BY_MODE.write.includes(t.name) ? 'write' : 'full'),
      allowedByMode: byMode.has(t.name),
      disabledByConfig: disabledTools.has(t.name),
      active: allowedNames.has(t.name),
    }));
  }

  const handlers = {
    list_dir: toolListDir,
    search_files: toolSearchFilesTimed,
    find_files: toolFindFilesTimed,
    read_file: toolReadFile,
    read_many_files: toolReadManyFiles,
    read_media: toolReadMedia,
    get_file_info: toolGetFileInfo,
    git_inspect: toolGitInspect,
    write_file: toolWriteFile,
    edit_file: toolEditFile,
    apply_patch: toolApplyPatch,
    run_command: toolRunCommand,
    read_command_output: toolReadCommandOutput,
    workspace_info: (_r, _a, ctx) => {
      const effMode = (ctx && ctx.effectiveMode) || mode;
      const effAllowed = allowedNamesForMode(effMode);
      return {
        ok: true,
        workspaceRoot: rootReal,
        mode: effMode,
        globalMode: mode,
        readOnly: effMode === 'readonly',
        allowWrite: effMode === 'write' || effMode === 'full',
        allowShell: effMode === 'full',
        sandboxDisabled,
        sandboxEnabled: !sandboxDisabled,
        sensitivePathsProtected: !allowSensitive,
        allowSensitive,
        stateDirProtected: !allowSensitive,
        requireApproval,
        snapshotsEnabled,
        platform: process.platform,
        tools: TOOL_DEFS.filter((t) => effAllowed.has(t.name)).map((t) => t.name),
        limits: {
          readLines: MAX_READ_LINES,
          readBytes: MAX_READ_OUTPUT_BYTES,
          readLineChars: MAX_READ_LINE_CHARS,
          readManyFiles: MAX_READ_MANY_FILES,
          readManyBytes: MAX_READ_MANY_BYTES,
          mediaFileBytes: MAX_MEDIA_FILE_BYTES,
          hashFileBytes: MAX_HASH_FILE_BYTES,
          patchChanges: MAX_PATCH_CHANGES,
          patchTotalBytes: MAX_PATCH_TOTAL_BYTES,
          commandDisplayBytesPerStream: MAX_CMD_OUTPUT_BYTES,
          commandSpillBytesPerStream: MAX_CMD_SPILL_BYTES,
          findEntries: MAX_FIND_ENTRIES,
          searchEntries: MAX_SEARCH_ENTRIES,
        },
      };
    },
  };

  function listTools(caller = null) {
    const effMode = effectiveModeForCaller(caller);
    if (effMode === mode) return advertised.map((t) => ({ ...t }));
    const effAllowed = allowedNamesForMode(effMode);
    return TOOL_DEFS.filter((t) => effAllowed.has(t.name)).map((t) => ({ ...t }));
  }

  async function execute(name, args, callCtx = {}) {
    const startMs = Date.now();
    const auditId = crypto.randomBytes(6).toString('hex');
    const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
    const argsSummary = summarizeToolArgs(name, safeArgs);
    let diffPreview = null;
    let outputId = null;
    let snapshotId = null;
    let pendingSnapshotItems = null;
    const callRoot = rootReal;
    const caller = (callCtx && callCtx.caller) || null;
    const effMode = effectiveModeForCaller(caller);
    const effAllowWrite = effMode === 'write' || effMode === 'full';
    const effAllowShell = effMode === 'full';
    const effAllowed = allowedNamesForMode(effMode);
    const clientId = (caller && caller.clientId) || null;
    const clientName = (caller && caller.clientName) || null;
    const authType = (caller && caller.type) || null;

    const recordAudit = ({ ok, exitCode = null, errorCode = null, errorMessage = null }) => {
      const entry = {
        id: auditId,
        ts: Date.now(),
        tool: String(name || ''),
        workspace: callRoot,
        mode: effMode,
        argsSummary,
        ok: !!ok,
        durationMs: Math.max(0, Date.now() - startMs),
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        diffPreview: diffPreview || null,
        snapshotId: snapshotId || null,
        outputId: outputId || null,
        clientId,
        clientName,
        authType,
        errorCode: errorCode || null,
        errorMessage: errorMessage || null,
      };
      if (auditEnabled) {
        appendAuditEntry(stateDir, entry, maxAuditLines);
      }
      emitEvent({ type: 'call_end', entry });
    };

    const activeRec = {
      auditId,
      tool: String(name || ''),
      argsSummary,
      startedAt: startMs,
      clientId,
      clientName,
      abortFn: null,
    };
    activeCalls.set(auditId, activeRec);
    emitEvent({ type: 'call_start', call: { auditId, tool: activeRec.tool, argsSummary, startedAt: startMs, clientId, clientName } });

    try {
      const handler = handlers[name];
      if (!handler || !effAllowed.has(name)) {
        if (handler && disabledTools.has(name)) {
          throw makeToolError('TOOL_DISABLED', `Tool "${name}" is disabled in LocalMCP configuration.`);
        }
        if ((name === 'run_command' || name === 'read_command_output') && !effAllowShell) {
          const cappedHint = caller && caller.maxMode && MODE_RANK[caller.maxMode] < MODE_RANK[mode]
            ? ` (client "${clientName || clientId}" is capped at maxMode=${caller.maxMode})`
            : '';
          throw makeToolError('SHELL_DISABLED', `${name} is disabled in this mode${cappedHint}. Start the server with --allow-shell (full mode) to enable it.`);
        }
        if ((name === 'write_file' || name === 'edit_file' || name === 'apply_patch') && !effAllowWrite) {
          const cappedHint = caller && caller.maxMode && MODE_RANK[caller.maxMode] < MODE_RANK[mode]
            ? ` (client "${clientName || clientId}" is capped at maxMode=${caller.maxMode})`
            : '';
          throw makeToolError('READ_ONLY_MODE', READ_ONLY_ERROR_MESSAGE + cappedHint);
        }
        throw Object.assign(makeToolError('UNKNOWN_TOOL', `Unknown tool: ${name}`), { rpcCode: -32602 });
      }

      const activeApprovalHook = (callCtx && typeof callCtx.requestApproval === 'function')
        ? callCtx.requestApproval
        : approvalHook;
      const needsApproval = Boolean(activeApprovalHook) && (
        (requireApproval === 'shell' && name === 'run_command')
        || (requireApproval === 'mutations' && (
          name === 'run_command'
          || ((name === 'write_file' || name === 'edit_file' || name === 'apply_patch') && safeArgs.dryRun !== true)
        ))
      );

      if (needsApproval) {
        let previewDiff = null;
        let previewCmd = null;
        let previewCwd = null;
        if (name === 'write_file' || name === 'edit_file' || name === 'apply_patch') {
          await handler(callRoot, { ...safeArgs, dryRun: true }, {
            stateDirReal,
            stateDir: stateDir ? path.resolve(stateDir) : null,
            auditId,
            allowSensitive,
            sandboxDisabled,
            skipDirs,
            extraSensitivePatterns,
            commandTimeoutMs,
            effectiveMode: effMode,
            setDiffPreview: (d) => { previewDiff = d; },
          });
        } else if (name === 'run_command') {
          const cmd = typeof safeArgs.command === 'string' ? safeArgs.command.trim() : '';
          if (!cmd) throw makeToolError('INVALID_ARGS', 'command is required and must be a non-empty string');
          const blockedReason = checkCommandBlocked(cmd);
          if (blockedReason) throw makeToolError('COMMAND_BLOCKED', `Command blocked by safety policy: ${blockedReason}`);
          const resolvedCwd = resolveSafePath(callRoot, safeArgs.cwd || '.', { allowOutside: sandboxDisabled });
          previewCmd = cmd;
          previewCwd = resolvedCwd.realPath;
        }
        const decision = await activeApprovalHook({
          auditId,
          tool: name,
          argsSummary,
          workspace: callRoot,
          diffPreview: previewDiff,
          command: previewCmd,
          cwd: previewCwd,
          clientId,
          clientName,
        });
        if (!decision || decision.approved !== true) {
          const note = decision && decision.reason ? `: ${decision.reason}` : '';
          throw makeToolError('USER_REJECTED', `Owner denied "${name}" in LocalMCP Admin Panel${note}`);
        }
      }

      const result = await handler(callRoot, safeArgs, {
        stateDirReal,
        stateDir: stateDir ? path.resolve(stateDir) : null,
        auditId,
        allowSensitive,
        sandboxDisabled,
        skipDirs,
        extraSensitivePatterns,
        commandTimeoutMs,
        effectiveMode: effMode,
        setDiffPreview: (d) => { diffPreview = d; },
        setOutputId: (id) => { outputId = id; },
        recordSnapshotItems: (items) => { pendingSnapshotItems = items; },
        registerAbort: (fn) => { activeRec.abortFn = typeof fn === 'function' ? fn : null; },
      });

      if (snapshotsEnabled && stateDir && Array.isArray(pendingSnapshotItems) && pendingSnapshotItems.length > 0) {
        const saved = savePreWriteSnapshot(stateDir, {
          id: auditId,
          tool: name,
          workspace: callRoot,
          argsSummary,
          clientName,
          diffPreview,
          items: pendingSnapshotItems,
          maxSnapshots,
        });
        if (saved) snapshotId = saved.id;
      }

      const ok = !(result && result.ok === false);
      recordAudit({ ok, exitCode: result && typeof result.exitCode === 'number' ? result.exitCode : null });
      return { result, workspace: { root: callRoot }, mode: effMode, auditId, snapshotId };
    } catch (err) {
      const errorCode = (err && (err.toolCode || err.code)) || 'TOOL_ERROR';
      const errorMessage = (err && err.message) || String(err);
      recordAudit({ ok: false, errorCode, errorMessage });
      log(`[tool] ${name} failed: ${errorCode}: ${errorMessage}`);
      throw err;
    } finally {
      activeCalls.delete(auditId);
    }
  }

  return {
    kernelType: 'builtin',
    get root() { return rootReal; },
    get initialRoot() { return initialRoot; },
    get workspaceEpoch() { return workspaceEpoch; },
    get mode() { return mode; },
    get allowWrite() { return allowWrite; },
    get allowShell() { return allowShell; },
    get allowSensitive() { return allowSensitive; },
    get sensitiveFilter() { return !allowSensitive; },
    get sandboxDisabled() { return sandboxDisabled; },
    get sandboxEnabled() { return !sandboxDisabled; },
    get disabledTools() { return Array.from(disabledTools); },
    get skipDirs() { return [...skipDirs]; },
    get extraSensitivePatterns() { return [...extraSensitivePatterns]; },
    get commandTimeoutMs() { return commandTimeoutMs; },
    get requireApproval() { return requireApproval; },
    get snapshotsEnabled() { return snapshotsEnabled; },
    stateDir: stateDir || null,
    setMode,
    setWorkspace,
    setAllowSensitive,
    setSandboxDisabled,
    setDisabledTools,
    setSkipDirs,
    setExtraSensitivePatterns,
    setCommandTimeoutMs,
    setAuditConfig,
    setSnapshotConfig,
    setApprovalConfig,
    listActiveCalls,
    abortCall,
    abortAllCalls,
    listAllToolCatalog,
    listTools,
    execute,
    auditFile: stateDir ? path.join(path.resolve(stateDir), 'mcp-audit.jsonl') : null,
  };
}

export function getBlockedCommandRules() {
  return BLOCKED_COMMAND_PATTERNS.map((p) => ({
    reason: p.reason,
    pattern: p.re.source,
  }));
}
