// Audit log, diff preview, and spilled command-output helpers for LocalMCP workspace tools.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import {
  MAX_AUDIT_LINES,
  MAX_DIFF_PREVIEW_CHARS,
  MAX_READ_LINE_CHARS,
  MAX_READ_LINES,
  MAX_READ_OUTPUT_BYTES,
  MAX_TOOL_OUTPUT_FILES,
  MAX_TOOL_OUTPUT_TOTAL_BYTES,
  OUTPUT_ID_RE,
  clampInt,
  escapeRegex,
  makeToolError,
} from './common.mjs';

const AUDIT_CHUNK_BYTES = 64 * 1024;
const MAX_AUDIT_STATE_CACHE = 64;
const AUDIT_WORKER_IDLE_MS = 10_000;
const AUDIT_FILE_MODE = 0o600;
const auditFileStates = new Map(); // resolved auditFile -> { dev, ino, size, mtimeNs, ctimeNs, lineCount }

let auditWorker = null;
let auditIdleTimer = null;
let auditInFlight = null; // { id, batch }
let auditNextId = 1;
let auditConsecutiveFailures = 0;
const auditQueue = [];

function setAuditFileState(auditFile, state) {
  if (auditFileStates.has(auditFile)) auditFileStates.delete(auditFile);
  auditFileStates.set(auditFile, state);
  while (auditFileStates.size > MAX_AUDIT_STATE_CACHE) {
    const oldest = auditFileStates.keys().next().value;
    if (oldest === undefined) break;
    auditFileStates.delete(oldest);
  }
}

function statAuditFileSync(auditFile) {
  try {
    const st = fs.statSync(auditFile, { bigint: true });
    return st.isFile() ? st : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function sameAuditFileMeta(a, b) {
  return Boolean(
    a && b &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function normalizeAuditMaxLines(maxLines) {
  if (maxLines === undefined || maxLines === null) return MAX_AUDIT_LINES;
  const n = Number(maxLines);
  if (!Number.isFinite(n)) return MAX_AUDIT_LINES;
  return Math.max(0, Math.trunc(n));
}

function hasNonWhitespaceByte(buf, start, end) {
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d) return true;
  }
  return false;
}

function stripTrailingCr(buf) {
  return (buf.length > 0 && buf[buf.length - 1] === 0x0d) ? buf.subarray(0, buf.length - 1) : buf;
}

function assembleCarryLine(headSeg, carryParts) {
  if (carryParts.length === 0) return headSeg;
  const parts = headSeg && headSeg.length > 0 ? [headSeg] : [];
  for (let i = carryParts.length - 1; i >= 0; i--) parts.push(carryParts[i]);
  carryParts.length = 0;
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function cacheAuditStat(auditFile, lineCount, expectedSize = null, expectedStat = null) {
  try {
    const st = statAuditFileSync(auditFile);
    const matches = st && (expectedSize === null || st.size === expectedSize) &&
      (!expectedStat || (st.dev === expectedStat.dev && st.ino === expectedStat.ino));
    if (matches) {
      setAuditFileState(auditFile, {
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        lineCount,
      });
    } else {
      auditFileStates.delete(auditFile);
    }
  } catch (_) {
    auditFileStates.delete(auditFile);
  }
}

function readTailNonEmptyLinesSync(auditFile, maxKeep, stopAfter) {
  const fd = fs.openSync(auditFile, 'r');
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const fileSize = Number(st.size);
    if (!st.isFile() || fileSize <= 0) {
      return { lines: [], totalCount: 0, exceeded: false, endsWithNewline: true, stat: st };
    }
    const one = Buffer.allocUnsafe(1);
    const endsWithNewline = fs.readSync(fd, one, 0, 1, fileSize - 1) === 1 ? one[0] === 0x0a : true;

    const collected = [];
    let totalCount = 0;
    let exceeded = false;
    let pos = fileSize;
    const carryParts = [];
    let carryHasContent = false;
    const buf = Buffer.allocUnsafe(Math.min(AUDIT_CHUNK_BYTES, fileSize));

    const pushLine = (lineBuf) => {
      totalCount++;
      if (totalCount > stopAfter) {
        exceeded = true;
        return false;
      }
      if (collected.length < maxKeep) {
        collected.push(stripTrailingCr(lineBuf).toString('utf8'));
      }
      return true;
    };

    while (pos > 0) {
      const len = Math.min(buf.length, pos);
      const readPos = pos - len;
      const bytesRead = fs.readSync(fd, buf, 0, len, readPos);
      if (bytesRead <= 0) break;
      const chunk = buf.subarray(0, bytesRead);
      pos = readPos;

      let lineEnd = chunk.length;
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i] === 0x0a) {
          const seg = chunk.subarray(i + 1, lineEnd);
          if (carryParts.length > 0) {
            const hasContent = carryHasContent || hasNonWhitespaceByte(seg, 0, seg.length);
            const full = assembleCarryLine(seg, carryParts);
            carryHasContent = false;
            if (hasContent && !pushLine(full)) break;
          } else if (hasNonWhitespaceByte(seg, 0, seg.length)) {
            if (!pushLine(seg)) break;
          }
          lineEnd = i;
        }
      }
      if (exceeded) break;
      if (lineEnd > 0) {
        carryParts.push(Buffer.from(chunk.subarray(0, lineEnd)));
        if (!carryHasContent && hasNonWhitespaceByte(chunk, 0, lineEnd)) carryHasContent = true;
      }
    }

    if (!exceeded && carryHasContent) {
      pushLine(assembleCarryLine(null, carryParts));
    }

    collected.reverse();
    return { lines: collected, totalCount, exceeded, endsWithNewline, stat: st };
  } finally {
    fs.closeSync(fd);
  }
}

function writeAuditFileAtomicSync(auditFile, payload, lineCount) {
  const tmpFile = `${auditFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: AUDIT_FILE_MODE });
    fs.renameSync(tmpFile, auditFile);
  } catch (_) {
    fs.writeFileSync(auditFile, payload, { encoding: 'utf8', mode: AUDIT_FILE_MODE });
    try { fs.chmodSync(auditFile, AUDIT_FILE_MODE); } catch (__) { /* best-effort on Windows */ }
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (__) { /* ignore */ }
  }
  cacheAuditStat(auditFile, lineCount);
}

function appendPayloadSync(dir, auditFile, payload, st, newLineCount) {
  const prevSize = st ? st.size : 0n;
  const expectedSize = prevSize + BigInt(Buffer.byteLength(payload, 'utf8'));
  try {
    fs.appendFileSync(auditFile, payload, { encoding: 'utf8', mode: AUDIT_FILE_MODE });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(auditFile, payload, { encoding: 'utf8', mode: AUDIT_FILE_MODE });
    } else {
      throw err;
    }
  }
  cacheAuditStat(auditFile, newLineCount, expectedSize, st);
}

/**
 * Appends pre-serialized JSON lines to <stateDir>/mcp-audit.jsonl while strictly
 * capping the file at `maxLines`. Incremental appends are used until adding the
 * batch would exceed `maxLines`, at which point a single tail-read + atomic write
 * trims the file to the newest `maxLines` entries.
 */
export function appendAuditBatchSync(stateDir, serializedLines, maxLines = MAX_AUDIT_LINES) {
  if (!stateDir || !Array.isArray(serializedLines) || serializedLines.length === 0) return true;
  try {
    const cap = normalizeAuditMaxLines(maxLines);
    const dir = path.resolve(stateDir);
    const auditFile = path.join(dir, 'mcp-audit.jsonl');

    if (cap === 0) {
      fs.mkdirSync(dir, { recursive: true });
      writeAuditFileAtomicSync(auditFile, '', 0);
      return true;
    }

    if (serializedLines.length >= cap) {
      const kept = serializedLines.slice(serializedLines.length - cap);
      fs.mkdirSync(dir, { recursive: true });
      writeAuditFileAtomicSync(auditFile, kept.join('\n') + '\n', kept.length);
      return true;
    }

    const st = statAuditFileSync(auditFile);
    if (!st || st.size === 0n) {
      fs.mkdirSync(dir, { recursive: true });
      appendPayloadSync(dir, auditFile, serializedLines.join('\n') + '\n', st, serializedLines.length);
      return true;
    }

    const keepPrev = cap - serializedLines.length;
    const cached = auditFileStates.get(auditFile);
    if (sameAuditFileMeta(cached, st)) {
      if (cached.lineCount + serializedLines.length <= cap) {
        appendPayloadSync(dir, auditFile, serializedLines.join('\n') + '\n', st, cached.lineCount + serializedLines.length);
        return true;
      }
      const tail = readTailNonEmptyLinesSync(auditFile, keepPrev, keepPrev);
      const kept = tail.lines.concat(serializedLines);
      writeAuditFileAtomicSync(auditFile, kept.join('\n') + '\n', kept.length);
      return true;
    }

    // Unknown/externally changed file: single reverse scan up to keepPrev.
    const tail = readTailNonEmptyLinesSync(auditFile, keepPrev, keepPrev);
    if (!tail.exceeded) {
      const prefix = tail.endsWithNewline ? '' : '\n';
      appendPayloadSync(dir, auditFile, `${prefix}${serializedLines.join('\n')}\n`, st, tail.totalCount + serializedLines.length);
    } else {
      const kept = tail.lines.concat(serializedLines);
      writeAuditFileAtomicSync(auditFile, kept.join('\n') + '\n', kept.length);
    }
    return true;
  } catch (_) {
    auditFileStates.delete(path.join(path.resolve(stateDir), 'mcp-audit.jsonl'));
    return false;
  }
}

function clearAuditIdleTimer() {
  if (auditIdleTimer) {
    clearTimeout(auditIdleTimer);
    auditIdleTimer = null;
  }
}

function resolveBatch(batch) {
  if (!batch) return;
  for (const item of batch) {
    try { item.resolve(); } catch (_) { /* ignore */ }
  }
}

function drainAuditQueue() {
  while (auditQueue.length > 0) {
    try { auditQueue.shift().resolve(); } catch (_) { /* ignore */ }
  }
}

function scheduleAuditIdleCleanup() {
  clearAuditIdleTimer();
  if (!auditWorker) return;
  try { auditWorker.unref(); } catch (_) { /* ignore */ }
  auditIdleTimer = setTimeout(() => {
    auditIdleTimer = null;
    if (auditInFlight || auditQueue.length > 0 || !auditWorker) return;
    const w = auditWorker;
    auditWorker = null;
    try { w.terminate(); } catch (_) { /* ignore */ }
  }, AUDIT_WORKER_IDLE_MS);
  if (typeof auditIdleTimer.unref === 'function') auditIdleTimer.unref();
}

function ensureAuditWorker() {
  if (auditWorker) return auditWorker;
  const worker = new Worker(new URL('./log-writer.mjs', import.meta.url), {
    execArgv: [],
  });
  worker.unref();
  worker.on('message', (msg) => {
    if (worker !== auditWorker) return;
    if (!auditInFlight || (msg && msg.id !== auditInFlight.id)) return;
    const finished = auditInFlight.batch;
    auditInFlight = null;
    auditConsecutiveFailures = 0;
    resolveBatch(finished);
    if (auditQueue.length > 0) pumpAuditQueue();
    else scheduleAuditIdleCleanup();
  });
  const onWorkerGone = () => {
    if (worker !== auditWorker) return;
    clearAuditIdleTimer();
    auditWorker = null;
    if (auditInFlight) {
      const failed = auditInFlight.batch;
      auditInFlight = null;
      auditConsecutiveFailures++;
      resolveBatch(failed);
    }
    if (auditQueue.length > 0) {
      if (auditConsecutiveFailures >= 2) {
        auditConsecutiveFailures = 0;
        drainAuditQueue();
      } else {
        pumpAuditQueue();
      }
    }
  };
  worker.on('error', () => {
    onWorkerGone();
    try { worker.terminate(); } catch (_) { /* ignore */ }
  });
  worker.on('exit', onWorkerGone);
  auditWorker = worker;
  return worker;
}

function pumpAuditQueue() {
  if (auditInFlight || auditQueue.length === 0) return;
  clearAuditIdleTimer();
  let worker;
  try {
    worker = ensureAuditWorker();
  } catch (_) {
    auditWorker = null;
    drainAuditQueue();
    return;
  }
  const first = auditQueue[0];
  let end = 1;
  while (
    end < auditQueue.length &&
    auditQueue[end].auditFile === first.auditFile &&
    auditQueue[end].cap === first.cap
  ) {
    end++;
  }
  const batch = auditQueue.splice(0, end);
  const id = auditNextId++;
  auditInFlight = { id, batch };
  try {
    worker.ref();
    worker.postMessage({
      id,
      dir: first.dir,
      lines: batch.map((item) => item.line),
      maxLines: first.cap,
    });
  } catch (_) {
    auditInFlight = null;
    auditWorker = null;
    resolveBatch(batch);
    try { worker.terminate(); } catch (__) { /* ignore */ }
    if (auditQueue.length > 0) pumpAuditQueue();
  }
}

function splitDiffLines(text) {
  if (text === null || text === undefined || text === '') return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function capDiffPreview(text, maxChars = MAX_DIFF_PREVIEW_CHARS) {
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
 * Appends one JSON line to <stateDir>/mcp-audit.jsonl synchronously (best-effort).
 * Uses incremental appends while under `maxLines` and strictly trims to the
 * newest `maxLines` entries once the limit would be exceeded.
 */
export function appendAuditEntry(stateDir, entry, maxLines = MAX_AUDIT_LINES) {
  if (!stateDir || !entry || typeof entry !== 'object') return;
  try {
    const serialized = JSON.stringify(entry);
    if (serialized === undefined) return;
    appendAuditBatchSync(stateDir, [serialized], maxLines);
  } catch (_) {
    // Audit logging is best-effort and must never fail a tool call.
  }
}

/**
 * Appends one JSON line to <stateDir>/mcp-audit.jsonl via a dedicated serial
 * background Worker (best-effort, never rejects). Concurrent writes for the
 * same file and limit are coalesced into a single batch. Resolves only after
 * the entry is durable and readable on disk.
 */
export function appendAuditEntryAsync(stateDir, entry, maxLines = MAX_AUDIT_LINES) {
  if (!stateDir || !entry || typeof entry !== 'object') return Promise.resolve();
  let serialized;
  try {
    serialized = JSON.stringify(entry);
  } catch (_) {
    return Promise.resolve();
  }
  if (serialized === undefined) return Promise.resolve();
  const dir = path.resolve(stateDir);
  const auditFile = path.join(dir, 'mcp-audit.jsonl');
  const cap = normalizeAuditMaxLines(maxLines);
  return new Promise((resolve) => {
    auditQueue.push({ dir, auditFile, line: serialized, cap, resolve });
    pumpAuditQueue();
  });
}

/**
 * Reads up to `limit` newest matching audit entries from a JSONL file using
 * chunked reverse async I/O. Preserves filtering, reverse order, and missing-file
 * handling semantics from the admin API's legacy readAuditTail.
 */
export async function readAuditTailAsync(file, limit, filters = {}) {
  if (!file || typeof file !== 'string') return [];
  const numLimit = Number(limit);
  if (!Number.isFinite(numLimit) || numLimit <= 0) return [];
  const maxResults = Math.trunc(numLimit);
  if (maxResults <= 0) return [];

  const f = (filters && typeof filters === 'object') ? filters : {};
  const toolFilter = f.tool ? String(f.tool).trim().toLowerCase() : '';
  const okFilter = f.ok === 'true' ? true : (f.ok === 'false' ? false : null);
  const slotFilter = f.slot ? String(f.slot).trim().toLowerCase() : '';
  const qFilter = f.q ? String(f.q).trim().toLowerCase() : '';

  const matchLine = (lineBuf) => {
    const raw = lineBuf.toString('utf8');
    if (raw.trim().length === 0) return null;
    let item;
    try { item = JSON.parse(raw); } catch (_) { return null; }
    if (!item || typeof item !== 'object') return null;
    if (toolFilter && String(item.tool || '').toLowerCase() !== toolFilter) return null;
    if (slotFilter && String(item.slotId || 'main').toLowerCase() !== slotFilter) return null;
    if (okFilter !== null && Boolean(item.ok) !== okFilter) return null;
    if (qFilter) {
      const hay = `${item.tool || ''} ${item.slotId || 'main'} ${item.argsSummary || ''} ${item.errorCode || ''} ${item.errorMessage || ''} ${item.workspace || ''}`.toLowerCase();
      if (!hay.includes(qFilter)) return null;
    }
    return item;
  };

  let fh = null;
  try {
    fh = await fs.promises.open(file, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0) return [];

    const out = [];
    let pos = st.size;
    const carryParts = [];
    let carryHasContent = false;
    const buf = Buffer.allocUnsafe(Math.min(AUDIT_CHUNK_BYTES, st.size));

    while (pos > 0 && out.length < maxResults) {
      const len = Math.min(buf.length, pos);
      const readPos = pos - len;
      const { bytesRead } = await fh.read(buf, 0, len, readPos);
      if (bytesRead <= 0) break;

      const chunk = buf.subarray(0, bytesRead);
      const shrunkMidRead = bytesRead < len;
      pos = readPos;
      if (shrunkMidRead) {
        carryParts.length = 0;
        carryHasContent = false;
      }

      let lineEnd = chunk.length;
      for (let i = chunk.length - 1; i >= 0 && out.length < maxResults; i--) {
        if (chunk[i] === 0x0a) {
          const seg = chunk.subarray(i + 1, lineEnd);
          if (carryParts.length > 0) {
            const hasContent = carryHasContent || hasNonWhitespaceByte(seg, 0, seg.length);
            const full = assembleCarryLine(seg, carryParts);
            carryHasContent = false;
            if (hasContent) {
              const matched = matchLine(full);
              if (matched) out.push(matched);
            }
          } else if (hasNonWhitespaceByte(seg, 0, seg.length)) {
            const matched = matchLine(seg);
            if (matched) out.push(matched);
          }
          lineEnd = i;
        }
      }

      if (out.length >= maxResults) break;
      if (lineEnd > 0) {
        carryParts.push(Buffer.from(chunk.subarray(0, lineEnd)));
        if (!carryHasContent && hasNonWhitespaceByte(chunk, 0, lineEnd)) carryHasContent = true;
      }
    }

    if (out.length < maxResults && carryHasContent) {
      const matched = matchLine(assembleCarryLine(null, carryParts));
      if (matched) out.push(matched);
    }

    return out;
  } catch (_) {
    return [];
  } finally {
    if (fh) {
      try { await fh.close(); } catch (_) { /* ignore */ }
    }
  }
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
