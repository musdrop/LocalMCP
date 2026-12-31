import { randomUUID } from 'node:crypto';
import { buildReadResponseScript } from '../cdp/dom-scripts.js';
import { evalJson } from '../cdp/transport.js';

export const DEFAULT_POLL_INTERVAL_MS = 250;

const MAX_POLL_INTERVAL_MS = 2000;
const REGISTRY_SYMBOL_KEY = '__localmcp_poll_readers_v1';
const MISSING_FLAG = '__localmcpReaderMissing';

function normalizeBaseline(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    baselineCount: Number(src.baselineCount) || 0,
    baselineIds: Array.isArray(src.baselineIds) ? src.baselineIds.filter(Boolean) : [],
    baselineTextHeads: Array.isArray(src.baselineTextHeads) ? src.baselineTextHeads.filter(Boolean) : [],
    baselineThoughtHeads: Array.isArray(src.baselineThoughtHeads) ? src.baselineThoughtHeads.filter(Boolean) : [],
    baselineUserCount: Number(src.baselineUserCount) || 0,
    baselineLastUserId: String(src.baselineLastUserId || '').trim(),
    inspectDraft: src.inspectDraft === true,
    allowIdenticalShortReply: src.allowIdenticalShortReply !== false,
  };
}

function buildInstallScript(key, readScriptSource, finalRead) {
  const sym = `Symbol.for(${JSON.stringify(REGISTRY_SYMBOL_KEY)})`;
  return `(() => {
    const __k = ${sym};
    const __r = globalThis[__k] || (globalThis[__k] = Object.create(null));
    const __f = ${readScriptSource};
    __r[${JSON.stringify(key)}] = __f;
    return __f(${finalRead ? 'true' : 'false'});
  })()`;
}

function buildCallScript(key, finalRead) {
  const sym = `Symbol.for(${JSON.stringify(REGISTRY_SYMBOL_KEY)})`;
  return `(()=>{const r=globalThis[${sym}]?.[${JSON.stringify(key)}];return typeof r==='function'?r(${finalRead ? 'true' : 'false'}):{${MISSING_FLAG}:true};})()`;
}

function buildReleaseScript(key) {
  const sym = `Symbol.for(${JSON.stringify(REGISTRY_SYMBOL_KEY)})`;
  return `(()=>{const s=${sym},m=globalThis[s];if(m){delete m[${JSON.stringify(key)}];if(!Object.keys(m).length)delete globalThis[s];}return true;})()`;
}

export function createResponseReader({
  baseline = {},
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  const key = `resp-reader-${randomUUID()}`;
  // Keep the standalone evaluation path for custom low-latency transports.
  const reuse = Number(pollIntervalMs) >= DEFAULT_POLL_INTERVAL_MS;

  let current = normalizeBaseline(baseline);
  let epoch = 0;
  let installed = false;
  let installedEpoch = -1;
  let installedClient = null;
  let installedSessionId = undefined;
  let disposed = false;

  function buildFullScript(finalRead, asReader = false) {
    return buildReadResponseScript(
      current.baselineCount,
      current.baselineIds,
      current.baselineTextHeads,
      current.baselineThoughtHeads,
      current.baselineUserCount,
      {
        baselineLastUserId: current.baselineLastUserId,
        inspectDraft: current.inspectDraft,
        allowIdenticalShortReply: current.allowIdenticalShortReply,
        asReader,
        finalRead: finalRead === true,
      },
    );
  }

  function clearInstalled() {
    installed = false;
    installedEpoch = -1;
    installedClient = null;
    installedSessionId = undefined;
  }

  async function releaseRemote(client, cdpSessionId) {
    if (!client || typeof client.send !== 'function') return;
    try {
      await evalJson(client, buildReleaseScript(key), cdpSessionId, { timeoutMs: 1000 });
    } catch (_) {
      // Closed tab/client already discarded its JS context.
    }
  }

  async function installAndRead(client, cdpSessionId, finalRead) {
    const runEpoch = epoch;
    const installScript = buildInstallScript(key, buildFullScript(false, true), finalRead);

    let result;
    try {
      result = await evalJson(client, installScript, cdpSessionId);
    } catch (err) {
      if (epoch === runEpoch) clearInstalled();
      throw err;
    }

    if (disposed) {
      await releaseRemote(client, cdpSessionId);
      return result;
    }

    if (epoch === runEpoch) {
      installed = true;
      installedEpoch = runEpoch;
      installedClient = client;
      installedSessionId = cdpSessionId;
    } else {
      clearInstalled();
    }
    return result;
  }

  return {
    async read(client, cdpSessionId, { finalRead = false } = {}) {
      if (disposed) return null;
      const wantFinal = finalRead === true;
      if (!reuse) {
        return evalJson(client, buildFullScript(wantFinal), cdpSessionId);
      }

      const canCallShort = (
        installed &&
        installedEpoch === epoch &&
        installedClient === client &&
        installedSessionId === cdpSessionId
      );
      if (!canCallShort) {
        return installAndRead(client, cdpSessionId, wantFinal);
      }

      const runEpoch = epoch;
      let result;
      try {
        result = await evalJson(client, buildCallScript(key, wantFinal), cdpSessionId);
      } catch (err) {
        if (epoch === runEpoch) clearInstalled();
        throw err;
      }

      if (result && typeof result === 'object' && result[MISSING_FLAG] === true) {
        clearInstalled();
        if (disposed) return null;
        return installAndRead(client, cdpSessionId, wantFinal);
      }
      return result;
    },

    reset(nextBaseline = {}) {
      current = normalizeBaseline(nextBaseline);
      epoch += 1;
      clearInstalled();
    },

    async dispose(client, cdpSessionId) {
      if (disposed) return;
      disposed = true;
      const targetClient = client !== undefined ? client : installedClient;
      const targetSessionId = client !== undefined ? cdpSessionId : installedSessionId;
      clearInstalled();
      if (reuse && targetClient) {
        await releaseRemote(targetClient, targetSessionId);
      }
    },
  };
}

/**
 * Pure adaptive poll interval calculator.
 * Production state: { stage, hasCandidate, stableSince, stableMs, hasPendingImages, lastProgressAt, deadline, now }.
 */
export function computeNextPollIntervalMs(state = {}, { pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const baseMs = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
    ? Number(pollIntervalMs)
    : DEFAULT_POLL_INTERVAL_MS;

  const hasClock = Number.isFinite(s.now);
  const deadlineRemainingMs = hasClock && Number.isFinite(s.deadline)
    ? Number(s.deadline) - Number(s.now)
    : Infinity;

  if (deadlineRemainingMs <= 0) return 0;

  // Preserve custom short test intervals without backoff.
  if (baseMs < DEFAULT_POLL_INTERVAL_MS) {
    return Math.max(1, Math.round(Math.min(baseMs, deadlineRemainingMs)));
  }

  const maxMs = Math.max(baseMs, MAX_POLL_INTERVAL_MS);
  const needsFast = Boolean(
    s.hasCandidate ||
    s.hasPendingImages ||
    s.stableSince != null ||
    s.stage === 'checking',
  );

  let interval = baseMs;
  if (!needsFast && hasClock && Number.isFinite(s.lastProgressAt)) {
    const idleMs = Math.max(0, Number(s.now) - Number(s.lastProgressAt));
    if (s.stage === 'after_tool') {
      if (idleMs >= 60_000) interval = 2000;
      else if (idleMs >= 20_000) interval = 1500;
      else if (idleMs >= 5_000) interval = 1000;
      else if (idleMs >= 2_000) interval = 500;
    } else {
      if (idleMs >= 60_000) interval = 2000;
      else if (idleMs >= 30_000) interval = 1500;
      else if (idleMs >= 10_000) interval = 1000;
      else if (idleMs >= 3_000) interval = 500;
    }
    interval = Math.max(baseMs, Math.min(maxMs, interval));
  }

  if (Number.isFinite(deadlineRemainingMs)) {
    interval = Math.min(interval, deadlineRemainingMs);
  }

  if (
    s.stage !== 'generating' &&
    s.stableSince != null &&
    Number.isFinite(s.stableMs) &&
    hasClock
  ) {
    const stableRemainingMs = Number(s.stableSince) + Number(s.stableMs) - Number(s.now);
    interval = Math.min(interval, Math.max(0, stableRemainingMs));
  }

  if (interval <= 0) return 0;
  return Math.max(1, Math.round(interval));
}
