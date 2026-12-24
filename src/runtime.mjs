// Runtime session descriptor for local CLI subcommands (status / use / mode / reconnect).
// Written with 0600 permissions in the state directory while a LocalMCP server is
// running, and removed on clean shutdown. It contains the per-process admin token
// so that local CLI commands can call the loopback-only admin API.

import fs from 'node:fs';
import path from 'node:path';

export function runtimeStatePath(stateDir) {
  return path.join(path.resolve(stateDir), 'runtime.json');
}

export function writeRuntimeState(stateDir, data) {
  const dir = path.resolve(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = runtimeStatePath(dir);
  const payload = JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

export function readRuntimeState(stateDir) {
  const file = runtimeStatePath(stateDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) return null;
    if (typeof parsed.adminToken !== 'string' || !parsed.adminToken) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

export function removeRuntimeState(stateDir, pid = process.pid) {
  try {
    const file = runtimeStatePath(stateDir);
    const current = readRuntimeState(stateDir);
    if (!current || current.pid === pid) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  } catch (_) { /* best-effort */ }
}
