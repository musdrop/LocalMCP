// Audit log, diff preview, and spilled command-output helpers for LocalMCP workspace tools.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
