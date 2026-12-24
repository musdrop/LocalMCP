// Pre-write file snapshots & one-click rollback for LocalMCP.
// Stores bounded, 0600-permission backups under <stateDir>/snapshots/<auditId>/
// before write_file, edit_file, or apply_patch mutates the workspace.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SNAPSHOT_ID_RE = /^[a-f0-9]{8,32}$/i;
const DEFAULT_MAX_SNAPSHOTS = 100;
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100MB
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB per file

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function atomicWrite(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

export function snapshotsRootDir(stateDir) {
  return path.join(path.resolve(stateDir), 'snapshots');
}

function dirSizeBytes(dir) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSizeBytes(full);
    else if (e.isFile()) {
      try { total += fs.statSync(full).size; } catch (_) { /* ignore */ }
    }
  }
  return total;
}

export function pruneSnapshots(stateDir, { maxSnapshots = DEFAULT_MAX_SNAPSHOTS, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const root = snapshotsRootDir(stateDir);
  if (!fs.existsSync(root)) return;
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && SNAPSHOT_ID_RE.test(d.name));
  } catch (_) {
    return;
  }
  const records = [];
  for (const d of dirs) {
    const full = path.join(root, d.name);
    let ts = 0;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(full, 'manifest.json'), 'utf8'));
      ts = Number(m && m.ts) || 0;
    } catch (_) {
      try { ts = fs.statSync(full).mtimeMs; } catch (__) { ts = 0; }
    }
    records.push({ name: d.name, full, ts, bytes: dirSizeBytes(full) });
  }
  // Newest first
  records.sort((a, b) => b.ts - a.ts);
  let totalBytes = records.reduce((acc, r) => acc + r.bytes, 0);
  while (records.length > maxSnapshots || (totalBytes > maxTotalBytes && records.length > 1)) {
    const victim = records.pop();
    if (!victim) break;
    totalBytes -= victim.bytes;
    try { fs.rmSync(victim.full, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

/**
 * Persists a pre-write snapshot for one tool mutation.
 * Best-effort: returns null when stateDir is missing or nothing could be stored.
 */
export function savePreWriteSnapshot(stateDir, {
  id,
  tool,
  workspace,
  argsSummary = '',
  clientName = null,
  diffPreview = null,
  items = [],
  maxSnapshots = DEFAULT_MAX_SNAPSHOTS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
} = {}) {
  if (!stateDir || !id || !SNAPSHOT_ID_RE.test(String(id)) || !Array.isArray(items) || items.length === 0) {
    return null;
  }
  try {
    const snapDir = path.join(snapshotsRootDir(stateDir), String(id));
    const blobsDir = path.join(snapDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });

    const files = [];
    let totalBytes = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || !item.realPath) continue;
      const existed = item.existed === true;
      let blobFile = null;
      let bytes = 0;
      let skippedLarge = false;

      if (existed && Buffer.isBuffer(item.beforeBuffer)) {
        if (item.beforeBuffer.length <= maxFileBytes) {
          blobFile = `${i}.bin`;
          atomicWrite(path.join(blobsDir, blobFile), item.beforeBuffer, 0o600);
          bytes = item.beforeBuffer.length;
          totalBytes += bytes;
        } else {
          skippedLarge = true;
          bytes = item.beforeBuffer.length;
        }
      }

      files.push({
        relativePath: item.relativePath || path.basename(item.realPath),
        realPath: item.realPath,
        action: item.action || 'write',
        toPath: item.toPath || null,
        toRealPath: item.toRealPath || null,
        existed,
        beforeMode: typeof item.beforeMode === 'number' ? item.beforeMode : null,
        beforeSha256: item.beforeSha256 || null,
        afterSha256: item.afterSha256 || null,
        blobFile,
        bytes,
        skippedLarge,
      });
    }

    if (files.length === 0) return null;

    const manifest = {
      id: String(id),
      ts: Date.now(),
      tool: String(tool || ''),
      workspace: String(workspace || ''),
      argsSummary: String(argsSummary || ''),
      clientName: clientName || null,
      diffPreview: diffPreview || null,
      totalBytes,
      restoredAt: null,
      files,
    };

    atomicWrite(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 0o600);
    pruneSnapshots(stateDir, { maxSnapshots, maxTotalBytes });

    return { id: manifest.id, ts: manifest.ts, fileCount: files.length, totalBytes };
  } catch (_) {
    return null;
  }
}

export function getSnapshot(stateDir, snapshotId) {
  if (!stateDir || !snapshotId || !SNAPSHOT_ID_RE.test(String(snapshotId))) return null;
  const manifestPath = path.join(snapshotsRootDir(stateDir), String(snapshotId), 'manifest.json');
  try {
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

export function listSnapshots(stateDir, { limit = 50 } = {}) {
  if (!stateDir) return [];
  const root = snapshotsRootDir(stateDir);
  if (!fs.existsSync(root)) return [];
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && SNAPSHOT_ID_RE.test(d.name));
  } catch (_) {
    return [];
  }
  const items = [];
  for (const d of dirs) {
    const manifest = getSnapshot(stateDir, d.name);
    if (!manifest) continue;
    items.push({
      id: manifest.id,
      ts: manifest.ts,
      tool: manifest.tool,
      workspace: manifest.workspace,
      argsSummary: manifest.argsSummary,
      clientName: manifest.clientName || null,
      diffPreview: manifest.diffPreview || null,
      totalBytes: manifest.totalBytes || 0,
      restoredAt: manifest.restoredAt || null,
      files: manifest.files.map((f) => ({
        relativePath: f.relativePath,
        action: f.action,
        toPath: f.toPath || null,
        existed: f.existed,
        bytes: f.bytes || 0,
        skippedLarge: f.skippedLarge === true,
      })),
    });
  }
  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return items.slice(0, Math.max(1, Math.min(200, limit)));
}

function makeErr(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/**
 * Restores all files recorded in a pre-write snapshot.
 * Unless force=true, checks whether any target file has been modified externally
 * since the snapshot was recorded and raises SNAPSHOT_CONFLICT with details.
 */
export function restoreSnapshot(stateDir, snapshotId, { force = false } = {}) {
  if (!stateDir || !snapshotId || !SNAPSHOT_ID_RE.test(String(snapshotId))) {
    throw makeErr('INVALID_SNAPSHOT_ID', '无效的快照 ID');
  }
  const snapDir = path.join(snapshotsRootDir(stateDir), String(snapshotId));
  const manifestPath = path.join(snapDir, 'manifest.json');
  const manifest = getSnapshot(stateDir, snapshotId);
  if (!manifest) {
    throw makeErr('SNAPSHOT_NOT_FOUND', `找不到快照 ${snapshotId}（可能已被自动清理）`);
  }

  // Validate blobs exist and check external modifications when !force.
  const conflicts = [];
  for (const f of manifest.files) {
    if (f.skippedLarge) {
      throw makeErr('SNAPSHOT_INCOMPLETE', `文件 ${f.relativePath} 超过单文件快照大小上限，未保存备份字节，无法自动回滚。`);
    }
    if (f.existed) {
      const blobPath = f.blobFile ? path.join(snapDir, 'blobs', f.blobFile) : '';
      if (!blobPath || !fs.existsSync(blobPath)) {
        throw makeErr('SNAPSHOT_CORRUPT', `快照缺少文件 ${f.relativePath} 的备份数据`);
      }
    }
    if (!force) {
      const checkPath = f.action === 'move' && f.toRealPath ? f.toRealPath : f.realPath;
      if (f.action === 'delete') {
        if (fs.existsSync(f.realPath)) {
          conflicts.push({ path: f.relativePath, reason: '文件在删除后已被重新创建' });
        }
      } else if (f.afterSha256) {
        if (!fs.existsSync(checkPath)) {
          conflicts.push({ path: f.toPath || f.relativePath, reason: '文件当前已不存在' });
        } else {
          try {
            const curSha = sha256Buffer(fs.readFileSync(checkPath));
            if (curSha !== f.afterSha256) {
              conflicts.push({ path: f.toPath || f.relativePath, reason: '文件在此次 AI 修改后又发生了新的变更' });
            }
          } catch (_) {
            conflicts.push({ path: f.toPath || f.relativePath, reason: '无法读取当前文件进行校验' });
          }
        }
      }
    }
  }

  if (conflicts.length > 0) {
    throw makeErr(
      'SNAPSHOT_CONFLICT',
      `检测到 ${conflicts.length} 个文件在 AI 修改后又有新改动（${conflicts.map((c) => c.path).join(', ')}）。如需强行覆盖恢复，请确认强制回滚。`,
      { conflicts }
    );
  }

  const restored = [];
  // Apply in reverse order
  for (let i = manifest.files.length - 1; i >= 0; i--) {
    const f = manifest.files[i];
    if (f.action === 'move') {
      const blobPath = f.blobFile ? path.join(snapDir, 'blobs', f.blobFile) : '';
      const buf = fs.readFileSync(blobPath);
      atomicWrite(f.realPath, buf, f.beforeMode ?? 0o644);
      if (f.toRealPath && f.toRealPath !== f.realPath && fs.existsSync(f.toRealPath)) {
        try { fs.unlinkSync(f.toRealPath); } catch (_) { /* ignore */ }
      }
      restored.push({ path: f.relativePath, action: 'restored_move', removedPath: f.toPath || null });
    } else if (!f.existed) {
      if (fs.existsSync(f.realPath)) {
        fs.unlinkSync(f.realPath);
      }
      restored.push({ path: f.relativePath, action: 'removed_created_file' });
    } else {
      const blobPath = path.join(snapDir, 'blobs', f.blobFile);
      const buf = fs.readFileSync(blobPath);
      atomicWrite(f.realPath, buf, f.beforeMode ?? 0o644);
      restored.push({ path: f.relativePath, action: 'restored_content', bytes: buf.length });
    }
  }

  manifest.restoredAt = Date.now();
  try {
    atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 0o600);
  } catch (_) { /* best-effort */ }

  return {
    ok: true,
    snapshotId: manifest.id,
    tool: manifest.tool,
    restoredAt: manifest.restoredAt,
    restored,
  };
}
