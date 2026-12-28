// Persistent 1:1 session binding store and shared bidirectional SyncLedger IR.
// All sync ledger commits flow through commitPulledWebTurns / commitCompletedDshTurn
// so watermark, entries, divergence, and legacy synced counts stay strictly consistent.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashText, normalizeForHash, stripDshPromptWrappers } from './envelope.js';

export function resolveBindingsFile(overrideFile) {
  if (overrideFile) return path.resolve(overrideFile);
  const home = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(os.homedir(), '.dsh');
  return path.join(home, 'localmcp-gemini-cdp-bindings.json');
}

export function createGeminiBindingStore({ stateFile } = {}) {
  const file = stateFile === null ? null : resolveBindingsFile(stateFile);
  let bindings = Object.create(null);
  let meta = Object.create(null);

  if (file) {
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && parsed.bindings && typeof parsed.bindings === 'object') {
          bindings = { ...parsed.bindings };
        }
        if (parsed && parsed.meta && typeof parsed.meta === 'object') {
          meta = { ...parsed.meta };
        }
      }
    } catch (_) {
      bindings = Object.create(null);
      meta = Object.create(null);
    }
  }

  function persist() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, bindings, meta }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (_) {
      try {
        fs.writeFileSync(file, JSON.stringify({ version: 1, bindings, meta }, null, 2), 'utf8');
      } catch (_err) { /* ignore persistence failure */ }
    }
  }

  return {
    file,
    get(sessionId) {
      if (!sessionId) return null;
      const entry = bindings[String(sessionId)];
      return entry ? { ...entry } : null;
    },
    set(sessionId, entry) {
      if (!sessionId) return null;
      const key = String(sessionId);
      const next = {
        ...(bindings[key] || {}),
        ...entry,
        updatedAt: new Date().toISOString(),
      };
      bindings[key] = next;
      persist();
      return { ...next };
    },
    delete(sessionId) {
      if (!sessionId) return false;
      const key = String(sessionId);
      if (!bindings[key]) return false;
      delete bindings[key];
      persist();
      return true;
    },
    list() {
      return Object.entries(bindings).map(([sessionId, entry]) => ({
        sessionId,
        ...entry,
      }));
    },
    getMeta(key) {
      if (!key) return null;
      return Object.prototype.hasOwnProperty.call(meta, String(key)) ? meta[String(key)] : null;
    },
    setMeta(key, value) {
      if (!key) return;
      meta[String(key)] = value;
      persist();
    },
  };
}

export function reconcileSyncLedger({ ledger = null, webTurns = [], dshTurns = [] } = {}) {
  const prevEntries = Array.isArray(ledger && ledger.entries) ? ledger.entries : [];
  const prevWatermark = (ledger && ledger.watermark && typeof ledger.watermark === 'object')
    ? {
        dshTurnCount: Number.isInteger(ledger.watermark.dshTurnCount) ? ledger.watermark.dshTurnCount : 0,
        webTurnCount: Number.isInteger(ledger.watermark.webTurnCount) ? ledger.watermark.webTurnCount : 0,
      }
    : { dshTurnCount: 0, webTurnCount: 0 };

  const normalizedWeb = (Array.isArray(webTurns) ? webTurns : [])
    .map((t, idx) => {
      const cleanUser = stripDshPromptWrappers(t && t.userText);
      const cleanAssistant = String((t && t.assistantText) || '').trim();
      return {
        index: Number.isInteger(t && t.index) ? t.index : idx,
        userText: cleanUser,
        assistantText: cleanAssistant,
        thoughts: String((t && t.thoughts) || '').trim(),
        userHash: hashText(normalizeForHash(cleanUser)),
        assistantHash: hashText(normalizeForHash(cleanAssistant)),
      };
    })
    .filter((t) => t.userText || t.assistantText);

  const normalizedDsh = (Array.isArray(dshTurns) ? dshTurns : [])
    .map((t, idx) => {
      const cleanUser = stripDshPromptWrappers(t && t.userText);
      const cleanAssistant = String((t && t.assistantText) || '').trim();
      return {
        index: Number.isInteger(t && t.index) ? t.index : idx,
        userText: cleanUser,
        assistantText: cleanAssistant,
        userHash: hashText(normalizeForHash(cleanUser)),
        assistantHash: hashText(normalizeForHash(cleanAssistant)),
      };
    })
    .filter((t) => t.userText || t.assistantText);

  const knownHashes = new Set();
  for (const e of prevEntries) {
    if (e && e.userHash && e.assistantHash) knownHashes.add(`${e.userHash}:${e.assistantHash}`);
  }
  for (const d of normalizedDsh) {
    if (d.userHash && d.assistantHash) knownHashes.add(`${d.userHash}:${d.assistantHash}`);
  }

  let historyEdited = false;
  const checkLimit = Math.min(prevWatermark.webTurnCount, normalizedWeb.length);
  for (let i = 0; i < checkLimit; i += 1) {
    const prev = prevEntries.find((e) => e && e.webTurnIdx === i);
    if (prev && prev.userHash && normalizedWeb[i].userHash && prev.userHash !== normalizedWeb[i].userHash) {
      historyEdited = true;
      break;
    }
  }

  const newWebTurns = normalizedWeb
    .slice(Math.min(prevWatermark.webTurnCount, normalizedWeb.length))
    .filter((t) => t.assistantText && !knownHashes.has(`${t.userHash}:${t.assistantHash}`));

  const newDshTurns = normalizedDsh.slice(Math.min(prevWatermark.dshTurnCount, normalizedDsh.length));

  // Only flag a true bilateral divergence when BOTH sides actually added new turns since the watermark.
  const diverged = Boolean(newWebTurns.length > 0 && newDshTurns.length > 0);
  let status = 'in_sync';
  if (diverged) status = 'diverged';
  else if (newWebTurns.length > 0) status = 'web_ahead';
  else if (newDshTurns.length > 0) status = 'dsh_ahead';

  return {
    status,
    diverged,
    historyEdited,
    newWebTurns,
    newDshTurns,
    webTurnCount: normalizedWeb.length,
    dshTurnCount: normalizedDsh.length,
    watermark: prevWatermark,
    divergence: diverged
      ? {
          webAheadCount: newWebTurns.length,
          dshAheadCount: newDshTurns.length,
          historyEdited,
        }
      : null,
  };
}

/**
 * Single commit point for web-to-DSH pull operations (manual sync, merge, or pull-before-push).
 */
export function commitPulledWebTurns(bindingStore, sessionId, binding, rec, {
  mode = 'pull',
  shouldPull = true,
  pulledCount = 0,
  nextDshTurnCount = rec.dshTurnCount,
} = {}) {
  const prevEntries = Array.isArray(binding && binding.syncLedger && binding.syncLedger.entries)
    ? binding.syncLedger.entries
    : [];
  const addedEntries = shouldPull
    ? rec.newWebTurns.map((t) => ({
        origin: 'web',
        userHash: t.userHash,
        assistantHash: t.assistantHash,
        webTurnIdx: t.index,
        syncedAt: Date.now(),
      }))
    : [];
  const resolvedDiverged = (mode === 'merge' || mode === 'pull_only' || mode === 'pull_before_push' || (mode === 'pull' && !rec.diverged))
    ? false
    : rec.diverged;
  const nextLedger = {
    version: 1,
    entries: [...prevEntries, ...addedEntries].slice(-200),
    watermark: {
      webTurnCount: shouldPull ? rec.webTurnCount : rec.watermark.webTurnCount,
      dshTurnCount: (mode === 'merge' || shouldPull) ? nextDshTurnCount : rec.watermark.dshTurnCount,
    },
    diverged: resolvedDiverged,
    divergence: resolvedDiverged ? rec.divergence : null,
    lastSyncedAt: new Date().toISOString(),
  };
  const nextSyncedCount = binding && binding.lastSyncedCount
    ? binding.lastSyncedCount + (pulledCount * 2)
    : (nextDshTurnCount * 2);
  const updated = bindingStore.set(sessionId, {
    syncLedger: nextLedger,
    ...(pulledCount > 0 ? { lastSyncedCount: nextSyncedCount } : {}),
  });
  return { binding: updated, ledger: nextLedger, resolvedDiverged };
}

/**
 * Single commit point after a DSH-initiated Gemini Web turn finishes cleanly.
 */
export function commitCompletedDshTurn(bindingStore, sessionId, {
  binding = null,
  chatUrl,
  tabId,
  title,
  systemHash = '',
  latestUserText = '',
  finalText = '',
  webTurnIdx = 0,
  dshPairCount = 1,
  syncedCount = 2,
} = {}) {
  const curBinding = bindingStore.get(sessionId) || binding || {};
  const prevLedger = curBinding.syncLedger || {};
  const prevEntries = Array.isArray(prevLedger.entries) ? prevLedger.entries : [];
  const newEntry = {
    origin: 'dsh',
    userHash: hashText(normalizeForHash(stripDshPromptWrappers(latestUserText))),
    assistantHash: hashText(normalizeForHash(finalText)),
    webTurnIdx,
    syncedAt: Date.now(),
  };
  return bindingStore.set(sessionId, {
    chatUrl,
    tabId,
    title,
    lastSyncedCount: syncedCount,
    ...(systemHash ? { lastSystemHash: systemHash } : {}),
    syncLedger: {
      version: 1,
      entries: [...prevEntries, newEntry].slice(-200),
      watermark: {
        webTurnCount: webTurnIdx + 1,
        dshTurnCount: dshPairCount,
      },
      diverged: false,
      divergence: null,
      lastSyncedAt: new Date().toISOString(),
    },
  });
}
