// Persistent 1:1 session binding store with atomic writes, corruption backup,
// deep-clone isolation, and v1 -> v2 schema compatibility.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { extractGeminiChatId } from '../chat-identity.js';

export const BINDING_STORE_VERSION = 2;

export function cloneValue(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch (_) {
      // Fall through to JSON clone for objects with non-cloneable properties.
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function stableSerialize(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (typeof value.toJSON === 'function') {
    return stableSerialize(value.toJSON());
  }
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        items.push('null');
      } else {
        items.push(stableSerialize(item));
      }
    }
    return `[${items.join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    parts.push(`${JSON.stringify(k)}:${stableSerialize(v)}`);
  }
  return `{${parts.join(',')}}`;
}

function metaValuesEqual(prev, next) {
  if (Object.is(prev, next)) return true;
  if (prev === null || next === null || typeof prev !== 'object' || typeof next !== 'object') {
    return false;
  }
  try {
    return stableSerialize(prev) === stableSerialize(next);
  } catch (_) {
    return false;
  }
}

function toNullProtoMap(raw) {
  const map = Object.create(null);
  if (!isPlainObject(raw)) return map;
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    map[key] = raw[key];
  }
  return map;
}

function isRetryableRenameError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/**
 * Find another DSH session that already owns the given canonical Gemini chatId.
 * Used to prevent two DSH sessions from ever binding to the same Gemini Web conversation.
 */
export function findBindingOwnerByChatId(bindingStore, chatId, excludeSessionId = '') {
  if (!bindingStore || typeof bindingStore.list !== 'function' || !chatId) return null;
  const exclude = String(excludeSessionId || '');
  const entries = bindingStore.list();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.sessionId) continue;
    if (exclude && String(entry.sessionId) === exclude) continue;
    const entryChatId = entry.chatUrl ? extractGeminiChatId(entry.chatUrl) : null;
    if (entryChatId && entryChatId === chatId) {
      return entry;
    }
    if (typeof entry.chatId === 'string' && entry.chatId && entry.chatId === chatId) {
      return entry;
    }
  }
  return null;
}

export function resolveBindingsFile(overrideFile) {
  if (overrideFile) return path.resolve(overrideFile);
  const home = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(os.homedir(), '.dsh');
  return path.join(home, 'localmcp-gemini-cdp-bindings.json');
}

function backupCorruptFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const backup = `${file}.corrupt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.bak`;
    fs.copyFileSync(file, backup);
    return backup;
  } catch (_) {
    return null;
  }
}

export function atomicWriteJsonFile(file, payload) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch (_) {
      // Some virtual filesystems do not support fsync; closing still flushes buffers.
    }
    fs.closeSync(fd);
    fd = null;

    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (err) {
        lastErr = err;
        if (!isRetryableRenameError(err) || attempt === 2) {
          throw err;
        }
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_closeErr) { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch (_unlinkErr) { /* ignore */ }
    throw err;
  }
}

export function createGeminiBindingStore({ stateFile, onError = null } = {}) {
  const file = stateFile === null ? null : resolveBindingsFile(stateFile);
  let bindings = Object.create(null);
  let meta = Object.create(null);
  let loadedVersion = BINDING_STORE_VERSION;
  let lastError = null;
  let corruptFilePendingBackup = false;
  let corruptBackupPath = null;
  let readFailure = null;

  function recordError(err) {
    lastError = err;
    if (typeof onError === 'function') {
      try { onError(err); } catch (_cbErr) { /* ignore callback failure */ }
    }
  }

  if (file) {
    try {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf8');
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
          throw new SyntaxError('Binding store root must be a JSON object.');
        }
        // Accept v1, v2, or legacy unversioned object carrying bindings/meta.
        if (parsed.version !== undefined && parsed.version !== 1 && parsed.version !== 2) {
          throw new Error(`Unsupported binding store version: ${String(parsed.version)}`);
        }
        loadedVersion = Number.isInteger(parsed.version) ? parsed.version : 1;
        const rawBindings = toNullProtoMap(parsed.bindings);
        for (const key of Object.keys(rawBindings)) {
          if (isPlainObject(rawBindings[key])) {
            bindings[key] = cloneValue(rawBindings[key]);
          }
        }
        meta = cloneValue(toNullProtoMap(parsed.meta));
      }
    } catch (err) {
      bindings = Object.create(null);
      meta = Object.create(null);
      if (err instanceof SyntaxError) {
        corruptFilePendingBackup = true;
      } else {
        readFailure = err;
      }
      recordError(err);
    }
  }

  function persist() {
    if (!file) return;
    if (readFailure) throw readFailure;
    if (corruptFilePendingBackup) {
      corruptBackupPath = backupCorruptFile(file);
      if (!corruptBackupPath) throw new Error('无法备份损坏的绑定记录，已拒绝覆盖。');
      corruptFilePendingBackup = false;
    }
    const payload = JSON.stringify(
      { version: BINDING_STORE_VERSION, bindings, meta },
      null,
      2,
    );
    try {
      atomicWriteJsonFile(file, payload);
      lastError = null;
    } catch (err) {
      recordError(err);
      throw err;
    }
  }

  return {
    file,
    get version() {
      return loadedVersion;
    },
    get lastError() {
      return lastError;
    },
    get corruptBackupPath() {
      return corruptBackupPath;
    },
    has(sessionId) {
      return Object.hasOwn(bindings, sessionId);
    },
    get(sessionId) {
      if (!sessionId) return null;
      const key = String(sessionId);
      if (!Object.prototype.hasOwnProperty.call(bindings, key)) return null;
      const entry = bindings[key];
      return entry ? cloneValue(entry) : null;
    },
    set(sessionId, entry) {
      if (!sessionId) return null;
      const key = String(sessionId);
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return null;
      const hadPrev = Object.prototype.hasOwnProperty.call(bindings, key);
      const prev = hadPrev ? bindings[key] : undefined;
      const patch = isPlainObject(entry) ? cloneValue(entry) : {};
      const next = {
        ...(hadPrev && isPlainObject(prev) ? cloneValue(prev) : {}),
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      // Strip explicitly undefined keys so in-memory view matches persisted JSON.
      for (const field of Object.keys(next)) {
        if (next[field] === undefined) {
          delete next[field];
        }
      }
      bindings[key] = next;
      try {
        persist();
      } catch (err) {
        if (hadPrev) bindings[key] = prev;
        else delete bindings[key];
        throw err;
      }
      return cloneValue(next);
    },
    delete(sessionId) {
      if (!sessionId) return false;
      const key = String(sessionId);
      if (!Object.prototype.hasOwnProperty.call(bindings, key)) return false;
      const prev = bindings[key];
      delete bindings[key];
      try {
        persist();
      } catch (err) {
        bindings[key] = prev;
        throw err;
      }
      return true;
    },
    list() {
      return Object.keys(bindings).map((sessionId) => ({
        sessionId,
        ...cloneValue(bindings[sessionId]),
      }));
    },
    // Cleanup rechecks ownership just before closing. Do not copy every
    // session's conversation ledger for each page on every pass.
    isTabClaimedByOther(sessionId, tabId, chatId) {
      return Object.keys(bindings).some(sid => {
        if (sid === sessionId) return false;
        const b = bindings[sid];
        return b.tabId === tabId || b.pendingDelivery?.tabId === tabId || b.reviewedDelivery?.tabId === tabId
          || (chatId && (b.chatId === chatId || extractGeminiChatId(b.chatUrl) === chatId));
      });
    },
    getMeta(key) {
      if (!key) return null;
      const k = String(key);
      return Object.prototype.hasOwnProperty.call(meta, k) ? cloneValue(meta[k]) : null;
    },
    setMeta(key, value) {
      if (!key) return false;
      const k = String(key);
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
      const hadPrev = Object.prototype.hasOwnProperty.call(meta, k);
      const prev = hadPrev ? meta[k] : undefined;
      if (value === undefined) {
        if (!hadPrev) return false;
        delete meta[k];
      } else {
        const next = cloneValue(value);
        if (hadPrev && metaValuesEqual(prev, next)) {
          return false;
        }
        meta[k] = next;
      }
      try {
        persist();
      } catch (err) {
        if (hadPrev) meta[k] = prev;
        else delete meta[k];
        throw err;
      }
      return true;
    },
  };
}
