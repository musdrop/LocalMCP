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
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';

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
  'Workspace MCP is in read-only mode: write_file / edit_file / run_command are disabled';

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
    case 'write_file': {
      const bytes = typeof a.content === 'string' ? Buffer.byteLength(a.content, 'utf8') : 0;
      return truncStr(`path="${truncStr(a.path || '', 140)}" (${bytes} bytes)`, 240);
    }
    case 'edit_file':
      return truncStr(`path="${truncStr(a.path || '', 100)}" target="${truncStr(a.target || '', 70)}"`, 240);
    case 'get_file_info':
      return truncStr(`path="${truncStr(a.path || '', 140)}"`, 240);
    case 'apply_patch': {
      const changes = Array.isArray(a.changes) ? a.changes : [];
      const paths = changes.slice(0, 4).map((c) => truncStr((c && c.path) || '?', 70)).join(', ');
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
        matches.push({ path: rel, line: i + 1, text });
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
    if (bytesUsed + lineBytes > MAX_READ_OUTPUT_BYTES) {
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

  fs.mkdirSync(path.dirname(realPath), { recursive: true });
  // Re-verify after creating parent directories (defends against symlink tricks).
  const verified = resolveSafePath(rootReal, realPath, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(verified.realPath, relativePath, ctx || {});
  atomicWriteFile(verified.realPath, args.content);

  const afterSha256 = sha256Text(args.content);
  if (ctx && typeof ctx.setDiffPreview === 'function') {
    const diff = beforeContent !== null
      ? computeDiffPreview(relativePath, beforeContent, args.content)
      : computeDiffPreview(relativePath, prevStat ? `(${prevBuf ? 'non-UTF-8' : 'large'} file replaced; no text diff)` : null, args.content);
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
  };
}

export function toolEditFile(rootDir, args = {}, ctx = null) {
  if (typeof args.path !== 'string' || !args.path.trim()) throw makeToolError('INVALID_ARGS', 'path is required');
  if (typeof args.target !== 'string' || args.target.length === 0) throw makeToolError('INVALID_ARGS', 'target must be a non-empty string');
  if (typeof args.replacement !== 'string') throw makeToolError('INVALID_ARGS', 'replacement must be a string');

  const { realPath, relativePath, rootReal } = resolveSafePath(rootDir, args.path, { allowOutside: outsideAllowed(ctx) });
  assertNotSensitive(realPath, relativePath, ctx || {});

  let st;
  try { st = fs.statSync(realPath); } catch (_) { throw makeToolError('FILE_NOT_FOUND', `File not found: ${relativePath}`); }
  if (!st.isFile()) throw makeToolError('NOT_A_FILE', `Path is not a file: ${relativePath}`);

  const originalBuffer = fs.readFileSync(realPath);
  const beforeSha256 = sha256Buffer(originalBuffer);
  assertExpectedSha256(originalBuffer, normalizeExpectedSha256(args.expectedSha256, 'expectedSha256'), relativePath);
  const originalContent = decodeUtf8Strict(originalBuffer, relativePath);

  const replaceAll = args.replaceAll === true;
  const result = computeTextReplacement(originalContent, args.target, args.replacement, replaceAll);
  if (result.matchCount === 0) {
    const suggestion = closestLineSuggestions(originalContent, args.target);
    throw makeToolError(
      'TARGET_NOT_FOUND',
      `Target text not found in ${relativePath}.${suggestion ? ' Closest lines — ' + suggestion : ''}`
    );
  }
  if (result.matchCount > 1 && !replaceAll) {
    throw makeToolError(
      'TARGET_NOT_UNIQUE',
      `Target text occurs ${result.matchCount} times in ${relativePath}. Include more surrounding context so it matches exactly once, or set replaceAll: true. First matches:\n${describeOccurrencesAt(originalContent, result.matches, 2)}`
    );
  }

  const updated = result.updated;
  const afterSha256 = sha256Text(updated);
  const dryRun = args.dryRun === true;
  if (!result.noChange && !dryRun) {
    atomicWriteFile(realPath, updated);
  }

  if (ctx && typeof ctx.setDiffPreview === 'function') {
    ctx.setDiffPreview(computeDiffPreview(relativePath, originalContent, updated));
  }

  return {
    ok: true,
    workspaceRoot: rootReal,
    path: relativePath,
    matchCount: result.matchCount,
    replaced: result.matchCount,
    replaceAll,
    eolNormalized: result.eolNormalized,
    noChange: result.noChange,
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
    if (!['create', 'replace', 'delete'].includes(type)) {
      throw makeToolError('INVALID_ARGS', `changes[${idx}].type must be create | replace | delete`);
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
      if (typeof ch.oldText !== 'string' || ch.oldText.length === 0) {
        throw makeToolError('INVALID_ARGS', `changes[${idx}].oldText must be a non-empty string for replace`);
      }
      if (typeof ch.newText !== 'string') {
        throw makeToolError('INVALID_ARGS', `changes[${idx}].newText must be a string for replace`);
      }
      const rep = computeTextReplacement(beforeContent, ch.oldText, ch.newText, false);
      if (rep.matchCount === 0) {
        const suggestion = closestLineSuggestions(beforeContent, ch.oldText);
        throw makeToolError(
          'PATCH_TARGET_NOT_FOUND',
          `oldText not found in ${resolved.relativePath}.${suggestion ? ' Closest lines — ' + suggestion : ''}`
        );
      }
      if (rep.matchCount > 1) {
        throw makeToolError(
          'PATCH_TARGET_AMBIGUOUS',
          `oldText occurs ${rep.matchCount} times in ${resolved.relativePath}; include more surrounding context so it is unique.\n${describeOccurrencesAt(beforeContent, rep.matches, 2)}`
        );
      }
      newContent = rep.updated;
      eolNormalized = rep.eolNormalized;
      noChange = rep.noChange;
      totalStagedBytes += Buffer.byteLength(newContent, 'utf8') + beforeBuffer.length;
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
    const applied = [];
    try {
      for (const item of staged) {
        if (item.type === 'delete') {
          fs.unlinkSync(item.realPath);
          applied.push({ item, createdDirs: [] });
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
    } else {
      previewParts.push(item.binary
        ? `--- ${item.relativePath}\n+++ /dev/null\n (binary file deleted, ${item.beforeBuffer.length} bytes)`
        : computeDiffPreview(item.relativePath, item.beforeContent, ''));
    }
    summary.push({
      path: item.relativePath,
      type: item.type,
      beforeSha256: item.beforeBuffer ? sha256Buffer(item.beforeBuffer) : null,
      afterSha256: item.newContent !== null ? sha256Text(item.newContent) : null,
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
      if (ctx && ctx.stateDir) {
        try {
          const outputDir = path.join(path.resolve(ctx.stateDir), 'tool-output');
          fs.mkdirSync(outputDir, { recursive: true });
          const base = String(ctx.auditId || crypto.randomBytes(6).toString('hex'));
          stdoutPath = path.join(outputDir, `${base}.stdout.log`);
          stderrPath = path.join(outputDir, `${base}.stderr.log`);
          fs.writeFileSync(stdoutPath, stdoutInfo.spillBuffer);
          fs.writeFileSync(stderrPath, stderrInfo.spillBuffer);
        } catch (_) {
          stdoutPath = null;
          stderrPath = null;
        }
      }

      const exitCode = typeof code === 'number' ? code : (timedOut ? -1 : 1);
      resolve({
        ok: exitCode === 0 && !timedOut && !forced,
        workspaceRoot: rootReal,
        cwd: cwdReal,
        exitCode,
        signal: signal || null,
        timedOut,
        forceSettled: forced || undefined,
        stdout: stdoutInfo.text,
        stderr: stderrInfo.text,
        stdoutTruncated: stdoutInfo.truncated,
        stderrTruncated: stderrInfo.truncated,
        stdoutBytes: stdoutInfo.totalBytes,
        stderrBytes: stderrInfo.totalBytes,
        stdoutPath,
        stderrPath,
        outputSpillTruncated: stdoutInfo.spillTruncated || stderrInfo.spillTruncated,
        outputLengthNote: 'displayed output keeps at most 16KB head + 16KB tail per stream; full output (up to 2MB per stream) is written under the LocalMCP state directory tool-output/',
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
    description:
      'List files and directories inside the sandboxed workspace. Skips .git and node_modules, caps at 300 entries.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    description:
      'Search UTF-8 text files inside the workspace using a regex or literal substring pattern (runs in a worker thread with a timeout, default 3000ms). Supports include/exclude path globs, caseSensitive, literal, and filesOnly. Skips binary files, files >1MB, .git, node_modules and protected sensitive paths.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
        timeoutMs: { type: 'integer', minimum: 100, maximum: 15000, description: 'Search time budget in ms (default 3000, max 15000).' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_files',
    description:
      'Find files by path glob or substring (case-insensitive) in a worker thread with a timeout. Supports *, ** and ?. A pattern without "/" matches basenames at any depth ("*.md" == "**/*.md"); use "src/*.js" for a specific directory. Supports exclude/maxDepth, skips .git, node_modules and protected sensitive paths. Returns up to 500 matches.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    description:
      'Read lines from a text file inside the workspace (1-based inclusive line numbers, capped at 800 lines or 64KB; lines longer than 2000 characters are truncated with a marker). Returns raw-byte sha256, byteSize and validUtf8; feed sha256 into expectedSha256 before writing. truncated=true covers line/byte/range truncation and reports truncatedReason(s).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    name: 'get_file_info',
    description:
      'Return metadata for a workspace path: type (file/directory), size, mtime, and SHA-256 for files up to 20MB. Use the SHA-256 as expectedSha256 for replace/delete changes in apply_patch.',
    // (metadata fields include mode, modeOctal, hardLinks, birthtime, validUtf8 when readable)
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    name: 'write_file',
    description:
      'Create or overwrite a UTF-8 file inside the workspace (automatically creates parent directories). Only available in write/full mode. expectedSha256 is the raw-byte SHA-256 from read_file/get_file_info; overwriting an existing non-UTF-8/binary file requires it.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        content: { type: 'string', description: 'Full UTF-8 file content to write.' },
        expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file (from read_file/get_file_info) to guard against overwriting newer changes.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description:
      'Perform an exact string replacement in a valid UTF-8 file inside the workspace (non-UTF-8 files are refused with NOT_VALID_UTF8). target must match EXACTLY ONCE by default (TARGET_NOT_UNIQUE lists first matches); set replaceAll: true for every occurrence. LF targets match CRLF files while preserving each untouched line ending. Errors if target is not found and suggests closest lines. dryRun:true validates/diffs without writing; identical replacement returns noChange:true without touching disk. Only available in write/full mode.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        target: { type: 'string', minLength: 1, description: 'Exact existing text to replace.' },
        replacement: { type: 'string', description: 'Replacement text.' },
        replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default false).' },
        expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file (from read_file/get_file_info) to guard against stale edits.' },
        dryRun: { type: 'boolean', description: 'Validate and return diff/hashes without writing to disk.' },
      },
      required: ['path', 'target', 'replacement'],
      additionalProperties: false,
    },
  },
  {
    name: 'apply_patch',
    description:
      'Apply a structured multi-file patch in write/full mode: up to 50 create/replace/delete changes. All changes are validated first; replace requires oldText to occur exactly once (UTF-8 strict, LF targets match CRLF files while preserving EOLs); optional raw-byte expectedSha256 prevents stale writes (not allowed for create); failed applies are rolled back preserving file mode and cleaning created empty directories. dryRun:true returns planned hashes/diffs without writing. Total staged payload is capped at 64MB. Prefer this over many edit_file calls for multi-step edits.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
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
              type: { type: 'string', enum: ['create', 'replace', 'delete'] },
              path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
              content: { type: 'string', description: 'Full content for create.' },
              oldText: { type: 'string', minLength: 1, description: 'Exact text to replace (must occur exactly once) for replace.' },
              newText: { type: 'string', description: 'Replacement text for replace.' },
              expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file for replace/delete (not allowed for create).' },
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
    description:
      'Execute a shell command with the workspace as working directory (default timeout 30s, max 120s). Output shows at most 16KB head + 16KB tail per stream; complete output up to 2MB per stream is saved under the LocalMCP state directory tool-output/ and its paths are returned. On timeout the whole process tree is terminated (POSIX process group, Windows taskkill /T /F). Only available in full mode. Commands run with your user privileges: the working directory is constrained, the process is NOT sandboxed.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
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
    name: 'workspace_info',
    description: 'Return the workspace root, current permission mode, and available tools.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const TOOL_NAMES_BY_MODE = {
  readonly: ['list_dir', 'search_files', 'find_files', 'read_file', 'get_file_info', 'workspace_info'],
  write: ['list_dir', 'search_files', 'find_files', 'read_file', 'get_file_info', 'write_file', 'edit_file', 'apply_patch', 'workspace_info'],
  full: ['list_dir', 'search_files', 'find_files', 'read_file', 'get_file_info', 'write_file', 'edit_file', 'apply_patch', 'run_command', 'workspace_info'],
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
} = {}) {
  if (!MODES.includes(initialMode)) throw new Error(`Invalid mode: ${initialMode} (expected ${MODES.join(' | ')})`);
  let rootReal = resolveWorkspaceRoot(workspaceDir);
  const initialRoot = rootReal;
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
  let allowedNames = new Set();
  let advertised = [];

  function recomputeTools() {
    const byMode = TOOL_NAMES_BY_MODE[mode] || [];
    allowedNames = new Set(byMode.filter((name) => !disabledTools.has(name)));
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
    get_file_info: toolGetFileInfo,
    write_file: toolWriteFile,
    edit_file: toolEditFile,
    apply_patch: toolApplyPatch,
    run_command: toolRunCommand,
    workspace_info: () => ({
      ok: true,
      workspaceRoot: rootReal,
      mode,
      readOnly: mode === 'readonly',
      allowWrite,
      allowShell,
      sandboxDisabled,
      sandboxEnabled: !sandboxDisabled,
      sensitivePathsProtected: !allowSensitive,
      allowSensitive,
      stateDirProtected: !allowSensitive,
      platform: process.platform,
      tools: advertised.map((t) => t.name),
      limits: {
        readLines: MAX_READ_LINES,
        readBytes: MAX_READ_OUTPUT_BYTES,
        readLineChars: MAX_READ_LINE_CHARS,
        hashFileBytes: MAX_HASH_FILE_BYTES,
        patchChanges: MAX_PATCH_CHANGES,
        patchTotalBytes: MAX_PATCH_TOTAL_BYTES,
        commandDisplayBytesPerStream: MAX_CMD_OUTPUT_BYTES,
        commandSpillBytesPerStream: MAX_CMD_SPILL_BYTES,
        findEntries: MAX_FIND_ENTRIES,
        searchEntries: MAX_SEARCH_ENTRIES,
      },
    }),
  };

  function listTools() {
    return advertised.map((t) => ({ ...t }));
  }

  async function execute(name, args) {
    const startMs = Date.now();
    const auditId = crypto.randomBytes(6).toString('hex');
    const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
    const argsSummary = summarizeToolArgs(name, safeArgs);
    let diffPreview = null;
    const callRoot = rootReal;

    const recordAudit = ({ ok, exitCode = null, errorCode = null, errorMessage = null }) => {
      if (!auditEnabled) return;
      appendAuditEntry(stateDir, {
        id: auditId,
        ts: Date.now(),
        tool: String(name || ''),
        workspace: callRoot,
        mode,
        argsSummary,
        ok: !!ok,
        durationMs: Math.max(0, Date.now() - startMs),
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        diffPreview: diffPreview || null,
        errorCode: errorCode || null,
        errorMessage: errorMessage || null,
      }, maxAuditLines);
    };

    try {
      const handler = handlers[name];
      if (!handler || !allowedNames.has(name)) {
        if (handler && disabledTools.has(name)) {
          throw makeToolError('TOOL_DISABLED', `Tool "${name}" is disabled in LocalMCP configuration.`);
        }
        if (name === 'run_command' && !allowShell) {
          throw makeToolError('SHELL_DISABLED', 'run_command is disabled in this mode. Start the server with --allow-shell (full mode) to enable it.');
        }
        if ((name === 'write_file' || name === 'edit_file' || name === 'apply_patch') && !allowWrite) {
          throw makeToolError('READ_ONLY_MODE', READ_ONLY_ERROR_MESSAGE);
        }
        throw Object.assign(makeToolError('UNKNOWN_TOOL', `Unknown tool: ${name}`), { rpcCode: -32602 });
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
        setDiffPreview: (d) => { diffPreview = d; },
      });

      const ok = !(result && result.ok === false);
      recordAudit({ ok, exitCode: result && typeof result.exitCode === 'number' ? result.exitCode : null });
      return { result, workspace: { root: callRoot }, mode };
    } catch (err) {
      const errorCode = (err && (err.toolCode || err.code)) || 'TOOL_ERROR';
      const errorMessage = (err && err.message) || String(err);
      recordAudit({ ok: false, errorCode, errorMessage });
      log(`[tool] ${name} failed: ${errorCode}: ${errorMessage}`);
      throw err;
    }
  }

  return {
    get root() { return rootReal; },
    get initialRoot() { return initialRoot; },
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
