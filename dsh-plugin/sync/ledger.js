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
    const payload = JSON.stringify({ version: 1, bindings, meta }, null, 2);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (_) {
      try { fs.unlinkSync(tmp); } catch (_unlinkErr) { /* ignore */ }
      try {
        fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600 });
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
        containerId: String((t && t.containerId) || '').trim(),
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
  const entryByContainerId = new Map();
  const entryByPairHash = new Map();
  for (const e of prevEntries) {
    if (!e || typeof e !== 'object') continue;
    const cid = String(e.containerId || '').trim();
    if (cid) entryByContainerId.set(cid, e);
    if (e.userHash && e.assistantHash) {
      const key = `${e.userHash}:${e.assistantHash}`;
      knownHashes.add(key);
      entryByPairHash.set(key, e);
    }
  }
  for (const d of normalizedDsh) {
    if (d.userHash && d.assistantHash) knownHashes.add(`${d.userHash}:${d.assistantHash}`);
  }

  let historyEdited = false;
  for (const w of normalizedWeb) {
    if (!w.containerId) continue;
    const prev = entryByContainerId.get(w.containerId);
    if (prev && prev.userHash && w.userHash && prev.userHash !== w.userHash) {
      historyEdited = true;
      break;
    }
  }
  if (!historyEdited && normalizedWeb.length >= prevWatermark.webTurnCount) {
    const checkLimit = Math.min(prevWatermark.webTurnCount, normalizedWeb.length);
    for (let i = 0; i < checkLimit; i += 1) {
      const prev = prevEntries.find((e) => e && e.webTurnIdx === i);
      if (prev && prev.userHash && normalizedWeb[i].userHash && prev.userHash !== normalizedWeb[i].userHash) {
        historyEdited = true;
        break;
      }
    }
  }

  // Tail-anchor alignment: survive virtual-scroll DOM truncation at the head of the conversation.
  let anchorIdx = -1;
  let matchedEntry = null;
  for (let i = normalizedWeb.length - 1; i >= 0; i -= 1) {
    const w = normalizedWeb[i];
    if (w.containerId && entryByContainerId.has(w.containerId)) {
      anchorIdx = i;
      matchedEntry = entryByContainerId.get(w.containerId);
      break;
    }
    if (w.userHash && w.assistantHash) {
      const key = `${w.userHash}:${w.assistantHash}`;
      if (entryByPairHash.has(key)) {
        anchorIdx = i;
        matchedEntry = entryByPairHash.get(key);
        break;
      }
    }
  }

  let newWebTurns;
  let anchorBase;
  let totalTailCount = 0;
  if (anchorIdx >= 0) {
    const anchorWebIdx = matchedEntry && Number.isInteger(matchedEntry.webTurnIdx)
      ? matchedEntry.webTurnIdx
      : anchorIdx;
    anchorBase = anchorWebIdx + 1;
    const tail = normalizedWeb.slice(anchorIdx + 1);
    totalTailCount = tail.length;
    newWebTurns = tail
      .map((t, offset) => ({ ...t, webTurnIdx: anchorBase + offset }))
      .filter((t) => t.assistantText && !knownHashes.has(`${t.userHash}:${t.assistantHash}`));
  } else if (normalizedWeb.length > prevWatermark.webTurnCount) {
    anchorBase = prevWatermark.webTurnCount;
    const tail = normalizedWeb.slice(prevWatermark.webTurnCount);
    totalTailCount = tail.length;
    newWebTurns = tail
      .map((t, offset) => ({ ...t, webTurnIdx: anchorBase + offset }))
      .filter((t) => t.assistantText && !knownHashes.has(`${t.userHash}:${t.assistantHash}`));
  } else {
    anchorBase = prevWatermark.webTurnCount;
    newWebTurns = normalizedWeb
      .filter((t) => t.assistantText && !knownHashes.has(`${t.userHash}:${t.assistantHash}`))
      .map((t, offset) => ({ ...t, webTurnIdx: anchorBase + offset }));
    totalTailCount = newWebTurns.length;
  }

  const effectiveWebTurnCount = Math.max(
    prevWatermark.webTurnCount,
    normalizedWeb.length,
    anchorBase + totalTailCount,
  );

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
    webTurnCount: effectiveWebTurnCount,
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
  const prevWatermarkWeb = Number.isInteger(binding && binding.syncLedger && binding.syncLedger.watermark && binding.syncLedger.watermark.webTurnCount)
    ? binding.syncLedger.watermark.webTurnCount
    : (Number.isInteger(rec && rec.watermark && rec.watermark.webTurnCount) ? rec.watermark.webTurnCount : 0);
  const prevEntries = Array.isArray(binding && binding.syncLedger && binding.syncLedger.entries)
    ? binding.syncLedger.entries
    : [];
  const addedEntries = shouldPull
    ? rec.newWebTurns.map((t) => ({
        origin: 'web',
        userHash: t.userHash,
        assistantHash: t.assistantHash,
        webTurnIdx: Number.isInteger(t.webTurnIdx) ? t.webTurnIdx : t.index,
        ...(t.containerId ? { containerId: String(t.containerId).trim() } : {}),
        syncedAt: Date.now(),
      }))
    : [];
  const resolvedDiverged = (mode === 'merge' || mode === 'pull_only' || mode === 'pull_before_push' || (mode === 'pull' && !rec.diverged))
    ? false
    : rec.diverged;
  const nextWebTurnCount = shouldPull
    ? Math.max(prevWatermarkWeb, Number.isInteger(rec.webTurnCount) ? rec.webTurnCount : 0)
    : prevWatermarkWeb;
  const nextLedger = {
    version: 1,
    entries: [...prevEntries, ...addedEntries].slice(-200),
    watermark: {
      webTurnCount: nextWebTurnCount,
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
    lastActiveAt: Date.now(),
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
  alias = '',
  systemHash = '',
  latestUserText = '',
  finalText = '',
  webTurnIdx = 0,
  containerId = '',
  extraEntries = [],
  dshPairCount = 1,
  syncedCount = 2,
} = {}) {
  const curBinding = bindingStore.get(sessionId) || binding || {};
  const prevLedger = curBinding.syncLedger || {};
  const prevEntries = Array.isArray(prevLedger.entries) ? prevLedger.entries : [];
  const prevWatermarkWeb = Number.isInteger(prevLedger.watermark && prevLedger.watermark.webTurnCount)
    ? prevLedger.watermark.webTurnCount
    : 0;
  const now = Date.now();
  const nextAlias = typeof alias === 'string' && alias.trim() ? alias.trim() : '';
  const createdAt = Number.isFinite(curBinding.createdAt) && curBinding.createdAt > 0
    ? curBinding.createdAt
    : now;
  const rawExtras = (Array.isArray(extraEntries) ? extraEntries : [])
    .filter((e) => e && typeof e === 'object');
  const rawWebIdx = Number.isInteger(webTurnIdx) ? webTurnIdx : 0;
  const virtualScrolled = rawWebIdx < prevWatermarkWeb;
  const normalizedExtras = rawExtras
    .map((e, i) => {
      const idx = virtualScrolled
        ? (prevWatermarkWeb + i)
        : (Number.isInteger(e.webTurnIdx)
          ? Math.max(prevWatermarkWeb, e.webTurnIdx)
          : Math.max(prevWatermarkWeb, rawWebIdx - (rawExtras.length - i)));
      const uHash = e.userHash || hashText(normalizeForHash(stripDshPromptWrappers(e.userText || '')));
      const aHash = e.assistantHash || hashText(normalizeForHash(e.assistantText || ''));
      const cid = String(e.containerId || '').trim();
      return {
        origin: e.origin || 'dsh',
        userHash: uHash,
        assistantHash: aHash,
        webTurnIdx: idx,
        ...(cid ? { containerId: cid } : {}),
        syncedAt: Number.isFinite(e.syncedAt) ? e.syncedAt : now,
      };
    });
  const cleanCid = String(containerId || '').trim();
  const effectiveFinalWebIdx = virtualScrolled
    ? (prevWatermarkWeb + normalizedExtras.length)
    : Math.max(prevWatermarkWeb + normalizedExtras.length, rawWebIdx);
  const newEntry = {
    origin: 'dsh',
    userHash: hashText(normalizeForHash(stripDshPromptWrappers(latestUserText))),
    assistantHash: hashText(normalizeForHash(finalText)),
    webTurnIdx: effectiveFinalWebIdx,
    ...(cleanCid ? { containerId: cleanCid } : {}),
    syncedAt: now,
  };
  let maxWebIdx = effectiveFinalWebIdx;
  for (const e of normalizedExtras) {
    if (Number.isInteger(e.webTurnIdx) && e.webTurnIdx > maxWebIdx) maxWebIdx = e.webTurnIdx;
  }
  const nextWebTurnCount = Math.max(prevWatermarkWeb, maxWebIdx + 1);
  return bindingStore.set(sessionId, {
    chatUrl,
    tabId,
    title,
    ...(nextAlias ? { alias: nextAlias } : {}),
    createdAt,
    lastActiveAt: now,
    lastSyncedCount: syncedCount,
    ...(systemHash ? { lastSystemHash: systemHash } : {}),
    syncLedger: {
      version: 1,
      entries: [...prevEntries, ...normalizedExtras, newEntry].slice(-200),
      watermark: {
        webTurnCount: nextWebTurnCount,
        dshTurnCount: dshPairCount,
      },
      diverged: false,
      divergence: null,
      lastSyncedAt: new Date().toISOString(),
    },
  });
}
