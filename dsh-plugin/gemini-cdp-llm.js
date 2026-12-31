// Native DSH LLM Adapter facade for Gemini Web (Chrome CDP).
// Composes modular layers:
//   - ./cdp/transport.js   : Chrome launcher, CDP transport/WS client, tab matching
//   - ./cdp/dom-scripts.js : Shared browser DOM preamble & Runtime.evaluate scripts
//   - ./cdp/composer.js    : Image upload staging, @-mention chips, chunked input + send
//   - ./sync/envelope.js   : Symmetric prompt envelope codec & mid-turn injection queue
//   - ./sync/ledger.js     : Single-source-of-truth binding store & SyncLedger IR
//   - ./llm/router.js      : Zero-regex request classifier, delta alignment & auxiliary routing

import crypto from 'node:crypto';
import path from 'node:path';
import { createHistoryPort, readReadyProbe, resumeBoundTab } from './cdp/history.js';
import { recoverBoundPage } from './cdp/tab-recovery.js';
import { createTabManager, FIRST_TAB_TTL_MS, tabSettings } from './cdp/managed-tabs.js';
import { GEMINI_THINKING_LEVELS } from './cdp/dom-selectors.js';
import { openModelProbe, syncModelPicker } from './cdp/model-picker.js';
import { createSyncCoordinator } from './sync/coordinator.js';
import { canRecoverReply, createDeliveryJournal } from './sync/delivery.js';
import { createDetachedMonitor } from './sync/detached.js';
import { submitBoundPrompt } from './llm/submit.js';
import { createReplyText } from './llm/reply-text.js';
import { createFollowupQueue, imageDrainReady, sameFollowupTarget } from './llm/followups.js';
import { createResponseReader, computeNextPollIntervalMs, DEFAULT_POLL_INTERVAL_MS } from './llm/response-poll.js';
import { beginPoll, discardFrame, observeReply, startReplyWait, waitSettings } from './llm/reply-wait.js';
import {
  GEMINI_CDP_MODEL_ID,
  GEMINI_WEB_MODEL_PREFIX,
  buildWebModelId,
  computeModelSource,
  createModelCatalog,
  normalizeAccountIndex,
  parseWebModelLabel,
} from './llm/model-catalog.js';

import {
  DEFAULT_CDP_URL,
  DEFAULT_DEDICATED_CDP_PORT,
  DEFAULT_DEDICATED_CDP_URL,
  GEMINI_APP_URL,
  assertLoopbackWsUrl,
  buildCdpSetupHint,
  createCdpClient,
  discoverDevToolsActivePort,
  evalJson,
  extractGeminiAccountIndex,
  extractGeminiChatId,
  fetchWithTimeout,
  findChromeExecutable,
  isGeminiBlankAppUrl,
  isGeminiChatUrl,
  isGeminiUrl,
  launchDedicatedChrome,
  listGeminiTabs,
  matchesGeminiAccount,
  normalizeCdpUrl,
  openHttpTab,
  resolveCdpTransport,
  resolveDedicatedChromeProfileDir,
  selectMatchingGeminiTab,
  sleep,
} from './cdp/transport.js';

import {
  buildCheckLoginStateScript,
  buildCheckUploadReadyScript,
  buildClickMentionOptionScript,
  buildClickModelOptionScript,
  buildClickSendScript,
  buildClickStopScript,
  buildDetectModelSwitcherScript,
  buildFindImageFileInputScript,
  buildFocusInputScript,
  buildOpenModelMenuScript,
  buildReadConversationTurnsScript,
  buildReadModelMenuOptionsScript,
  buildReadResponseScript,
  buildReadyAndBaselineScript,
} from './cdp/dom-scripts.js';

import {
  insertAndSendToComposer,
  insertMentionChipIfAvailable,
  prepareUploadFiles,
  uploadImagesToComposer,
} from './cdp/composer.js';

import {
  DEFAULT_MCP_MENTION_NAME,
  GEMINI_CDP_PROVIDER_ID,
  buildFollowupEnvelope,
  buildGeminiOutboundPrompt,
  collectSyncableMessages,
  escapeXmlTagContent,
  extractMidTurnInjections,
  formatImageDeliveryManifest,
  formatQueuedInjectionsPrompt,
  isPassiveSnapshotInjection,
  isSyntheticSystemUserMessage,
  isToolContinuationMessages,
  stripDshPromptWrappers,
  toolRouteHint,
} from './sync/envelope.js';

import {
  commitCompletedDshTurn,
  commitPulledWebTurns,
  createGeminiBindingStore,
  findBindingOwnerByChatId,
  reconcileSyncLedger,
  resolveBindingsFile,
} from './sync/ledger.js';

import {
  classifyLlmRequest,
  computeStreamingTextDelta,
  isDeepFrozenLoopRequest,
  synthesizeLocalSessionTitle,
} from './llm/router.js';

export {
  DEFAULT_CDP_URL,
  DEFAULT_DEDICATED_CDP_PORT,
  DEFAULT_DEDICATED_CDP_URL,
  DEFAULT_MCP_MENTION_NAME,
  GEMINI_APP_URL,
  GEMINI_CDP_PROVIDER_ID,
  assertLoopbackWsUrl,
  buildCdpSetupHint,
  buildCheckLoginStateScript,
  buildCheckUploadReadyScript,
  buildClickMentionOptionScript,
  buildClickModelOptionScript,
  buildDetectModelSwitcherScript,
  buildFindImageFileInputScript,
  buildFocusInputScript,
  buildGeminiOutboundPrompt,
  buildOpenModelMenuScript,
  buildReadConversationTurnsScript,
  buildReadModelMenuOptionsScript,
  buildReadResponseScript,
  buildReadyAndBaselineScript,
  classifyLlmRequest,
  commitCompletedDshTurn,
  commitPulledWebTurns,
  computeStreamingTextDelta,
  createCdpClient,
  createGeminiBindingStore,
  discoverDevToolsActivePort,
  escapeXmlTagContent,
  extractGeminiAccountIndex,
  extractGeminiChatId,
  extractMidTurnInjections,
  findBindingOwnerByChatId,
  findChromeExecutable,
  formatImageDeliveryManifest,
  formatQueuedInjectionsPrompt,
  insertAndSendToComposer,
  insertMentionChipIfAvailable,
  isDeepFrozenLoopRequest,
  isGeminiBlankAppUrl,
  isGeminiChatUrl,
  isGeminiUrl,
  isPassiveSnapshotInjection,
  isSyntheticSystemUserMessage,
  isToolContinuationMessages,
  launchDedicatedChrome,
  listGeminiTabs,
  normalizeCdpUrl,
  prepareUploadFiles,
  reconcileSyncLedger,
  resolveBindingsFile,
  resolveDedicatedChromeProfileDir,
  selectMatchingGeminiTab,
  stripDshPromptWrappers,
  synthesizeLocalSessionTitle,
  uploadImagesToComposer,
};

export {
  GEMINI_CDP_MODEL_ID,
  GEMINI_WEB_MODEL_PREFIX,
  buildWebModelId,
  parseWebModelLabel,
};

const REPLAY_CACHE_TTL_MS = 300000;
const DEFAULT_MODEL_DISCOVERY_TTL_MS = 30000;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const DEFAULT_STABLE_MS = 2000;
const HISTORY_WAIT_MS = 180000;
const DEFAULT_MENTION_TIMEOUT_MS = 1200;
const DEFAULT_MODEL_MENU_TIMEOUT_MS = 2200;
const MAX_INJECTION_DRAIN_COUNT = 6;
const MAX_PASSIVE_SESSION_INJECTIONS = 4;
const MAX_TURN_RECONNECTS = 3;

export function createGeminiCdpLlmAdapter({
  cdpUrl,
  bindingStore = createGeminiBindingStore(),
  ensureSessionExposed = null,
  isMainRequest = null,
  routeAuxiliary = null,
  getAuxiliaryRouting = null,
  onWebTurnsPulled = null,
  onReplyRecovered = null,
  canRecoverInterrupted = null,
  captureHostTurn = null,
  hostTurnCancelled = null,
  recoveredLocation = null,
  useDeliveryRoutes = false,
  flushSession = null,
  isSessionBusy = null,
  isTabSessionBusy = isSessionBusy,
  getDshConversationTurns = null,
  resolveAttachmentPath = null,
  onModelsUpdated = null,
  onSelectionResult = null,
  onBindingCommitted = null,
  onTabError = null,
  getRuntimeSettings = null,
  auxiliaryTabFallback = process.env.LOCALMCP_CDP_AUX_TAB === '1',
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  devToolsActivePortCandidates,
  mcpMentionName = DEFAULT_MCP_MENTION_NAME,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  stableMs = DEFAULT_STABLE_MS,
  postToolEmptyGraceMs,
  mentionTimeoutMs = DEFAULT_MENTION_TIMEOUT_MS,
  modelMenuTimeoutMs = DEFAULT_MODEL_MENU_TIMEOUT_MS,
  modelDiscoveryTtlMs = DEFAULT_MODEL_DISCOVERY_TTL_MS,
  maxWaitMs,
} = {}) {
  let sharedBrowserClient = null;
  let browserConnectPromise = null;
  let browserConnectWsUrl = '';
  let lastObservedNeedsLogin = false;

  const activeTurns = new Map();
  // Unsent first attempts are not bindings. Keep only a short-lived pointer
  // to a tab created by this session, never a prompt, draft or CDP handle.
  const firstTabs = new Map();
  const followups = createFollowupQueue();
  // This is evidence of the last actual mention selection, not a browser
  // connectivity test. Never open the picker just to populate a badge.
  const savedChecks = bindingStore.getMeta?.('connectorChecks');
  const connectorChecks = new Map((Array.isArray(savedChecks) ? savedChecks : []).slice(-16)
    .filter(row => /^[a-f0-9]{64}$/.test(row?.key) && ['ok', 'failed'].includes(row.status))
    .map(row => [row.key, row.status]));
  const connectorKey = (rt, account) => crypto.createHash('sha256').update(JSON.stringify([
    computeModelSource(rt), normalizeAccountIndex(account), rt.mcpMentionName.replace(/^@+/, ''),
  ])).digest('hex');
  function recordConnector(rt, url, status) {
    const key = connectorKey(rt, url);
    if (connectorChecks.get(key) === status) return;
    connectorChecks.delete(key);
    connectorChecks.set(key, status);
    if (connectorChecks.size > 16) connectorChecks.delete(connectorChecks.keys().next().value);
    try { bindingStore.setMeta?.('connectorChecks', Array.from(connectorChecks, ([key, status]) => ({ key, status }))); }
    catch { /* An optional indicator must never turn a completed click into a retry. */ }
  }
  const pendingSessionInjections = new Map();
  const sessionStartLocks = new Map();
  const sessionSyncLocks = new Map();
  let ephemeralQueueTail = Promise.resolve();
  const replayCache = new Map();

  let activeDiscoveryPromise = null;
  const activeDiscoveryPromises = new Map();
  const modelProbes = new Map();
  const stepChecks = new WeakMap();
  const probingTabKeys = new Set();
  const probingTabQueues = new Map();
  const modelCatalog = createModelCatalog({
    bindingStore,
    getRuntimeSettings: readRuntimeSettings,
    onModelsUpdated: (models, verifiedAccount, meta) => notifyModelsUpdated(models, verifiedAccount, meta),
  });
  let discoveredWebModels = modelCatalog.getRawModels();

  function readRuntimeSettings() {
    const dyn = typeof getRuntimeSettings === 'function' ? (getRuntimeSettings() || {}) : {};
    const minutes = waitSettings(dyn);
    const fallbackMention = (typeof mcpMentionName === 'string' && mcpMentionName.trim())
      ? mcpMentionName.trim()
      : DEFAULT_MCP_MENTION_NAME;
    return {
      ...tabSettings(dyn),
      waitPolicy: {
        maxWaitMs: maxWaitMs ?? minutes.replyTimeoutMinutes * 60000,
        postToolEmptyGraceMs: postToolEmptyGraceMs ?? minutes.postToolTimeoutMinutes * 60000,
        stableMs,
      },
      cdpUrl: (typeof dyn.cdpUrl === 'string' && dyn.cdpUrl.trim()) ? dyn.cdpUrl.trim() : cdpUrl,
      mcpMentionName: (typeof dyn.mcpMentionName === 'string' && dyn.mcpMentionName.trim())
        ? dyn.mcpMentionName.trim()
        : fallbackMention,
      chromeBin: (typeof dyn.chromeBin === 'string' && dyn.chromeBin.trim()) ? dyn.chromeBin.trim() : undefined,
      chromeProfileDir: (typeof dyn.chromeProfileDir === 'string' && dyn.chromeProfileDir.trim()) ? dyn.chromeProfileDir.trim() : undefined,
    };
  }

  function clearReplayEntriesForSession(sessionId, extraCallIds = null) {
    const sid = String(sessionId || '');
    if (sid) {
      for (const [callId, entry] of replayCache.entries()) {
        if (entry.sessionId === sid) {
          if (entry.timer) clearTimeout(entry.timer);
          replayCache.delete(callId);
        }
      }
    }
    if (extraCallIds && typeof extraCallIds[Symbol.iterator] === 'function') {
      for (const callId of extraCallIds) {
        const entry = replayCache.get(callId);
        if (entry) {
          if (entry.timer) clearTimeout(entry.timer);
          replayCache.delete(callId);
        }
      }
    }
  }

  async function disposeActiveTurn(sessionId, { clearReplay = true, external = true } = {}) {
    const sid = String(sessionId || '');
    if (!sid) return;
    const turn = activeTurns.get(sid);
    activeTurns.delete(sid);
    if (external && turn) pendingSessionInjections.delete(sid);
    if (clearReplay) {
      clearReplayEntriesForSession(sid, turn && turn.emittedToolCallIds);
    }
    if (turn) {
      turn.disposed = true;
      if (external) journal.interrupt(turn);
      const watched = detached.ensure(sid);
      if (watched) {
        // A bridge invocation may have arrived after the last native batch.
        // Already emitted cards contribute liveness but never a second row.
        for (const [echoId, meta] of turn.bridgeCalls || []) {
          if (meta.deliveryId === turn.deliveryId) detached.tool(sid, meta, turn.emittedToolCallIds.has(echoId));
        }
      }
      managedTabs.finish(sid, turn.tab?.id);
      const resolvers = turn.wakeResolvers.splice(0, turn.wakeResolvers.length);
      for (const fn of resolvers) {
        try { fn(); } catch (_) { /* ignore */ }
      }
      const handle = turn.targetHandle;
      turn.targetHandle = null;
      await turn.reader?.dispose(turn.client, turn.cdpSessionId);
      if (handle) {
        try { await handle.release(); } catch (_) { /* ignore */ }
      }
    }
  }

  function waitTurnTick(turn, ms, signal) {
    return new Promise((resolve) => {
      if ((signal && signal.aborted) || (turn && (turn.disposed || turn.stoppedWaiting || turn.pendingToolCalls.length > 0))) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', finish);
        if (turn) {
          const idx = turn.wakeResolvers.indexOf(finish);
          if (idx >= 0) turn.wakeResolvers.splice(idx, 1);
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', finish, { once: true });
    if (turn) turn.wakeResolvers.push(finish);
    });
  }

  function isCdpDisconnectError(err) {
    const msg = String((err && err.message) || err || '');
    return /CDP connection (?:is )?closed|CDP WebSocket (?:closed|error)|Session with given id not found|Target closed|Inspected target navigated or closed/i.test(msg);
  }

  function isTabBusyInActiveTurns(tab, excludeSessionId = '') {
    if (!tab) return false;
    const tid = String(tab.id || tab.targetId || '');
    const cid = extractGeminiChatId(tab.url);
    const exclude = String(excludeSessionId || '');
    for (const [sid, t] of activeTurns.entries()) {
      if (!t || t.disposed) continue;
      if (exclude && sid === exclude) continue;
      if (tid && t.tab && String(t.tab.id || '') === tid) return true;
      if (cid) {
        if (t.expectedChatId && t.expectedChatId === cid) return true;
        const latestCid = extractGeminiChatId(t.latestHref);
        if (latestCid && latestCid === cid) return true;
      }
    }
    return false;
  }

  async function reattachExistingTurnTarget(turn, signal) {
    if (!turn || turn.disposed || (signal && signal.aborted)) return false;
    const prevHandle = turn.targetHandle;
    turn.targetHandle = null;
    if (prevHandle) {
      try { await prevHandle.release(); } catch (_) { /* ignore */ }
    }
    if (turn.disposed || (signal && signal.aborted)) return false;
    const rt = readRuntimeSettings();
    const transport = await resolveCdpTransport({
      cdpUrl: rt.cdpUrl,
      chromeBin: rt.chromeBin,
      profileDir: rt.chromeProfileDir,
      fetchImpl,
      WebSocketImpl,
      devToolsActivePortCandidates,
      autoLaunchChrome: false,
      signal,
    });
    if (turn.disposed || (signal && signal.aborted)) return false;

    const wantedChatId = turn.expectedChatId
      || (turn.binding && turn.binding.chatUrl ? extractGeminiChatId(turn.binding.chatUrl) : null)
      || (turn.latestHref ? extractGeminiChatId(turn.latestHref) : null);
    const wantedTabId = turn.tab && turn.tab.id ? String(turn.tab.id) : '';
    const wantedUrl = turn.binding?.chatUrl || turn.latestHref;

    const pickExistingTab = (candidates) => {
      if (!Array.isArray(candidates) || candidates.length === 0) return null;
      if (wantedChatId) {
        if (extractGeminiChatId(wantedUrl) !== wantedChatId) return null;
        return managedTabs.select(candidates, { chatUrl: wantedUrl, tabId: wantedTabId }, turn.sessionId);
      }
      if (wantedTabId) {
        const byId = candidates.find((t) => t && (t.id === wantedTabId || t.targetId === wantedTabId));
        if (byId && isGeminiUrl(byId.url) && matchesGeminiAccount(byId.url, wantedUrl)) {
          const tabChatId = extractGeminiChatId(byId.url);
          if (tabChatId && turn.sessionId && findBindingOwnerByChatId(bindingStore, tabChatId, turn.sessionId)) {
            return null;
          }
          return byId;
        }
      }
      return null;
    };

    if (transport.mode === 'http') {
      const tabs = [];
      for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
        if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
        if (!isGeminiUrl(t.url)) continue;
        try {
          const wsUrl = assertLoopbackWsUrl(t.webSocketDebuggerUrl);
          tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl });
        } catch (_) { /* skip invalid */ }
      }
      const tab = pickExistingTab(tabs);
      if (!tab) return false;
      const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
      const nextHandle = {
        tab,
        client,
        cdpSessionId: undefined,
        openedExistingChat: true,
        release: async () => {
          try { client.close(); } catch (_) { /* ignore */ }
        },
      };
      if (turn.disposed || (signal && signal.aborted)) {
        try { await nextHandle.release(); } catch (_) { /* ignore */ }
        return false;
      }
      turn.tab = tab;
      turn.client = client;
      turn.cdpSessionId = undefined;
      turn.targetHandle = nextHandle;
      return true;
    }

    const browserClient = await getBrowserClient(transport.wsUrl, signal);
    const targetsRes = await browserClient.send('Target.getTargets', {}, undefined, { signal });
    const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
    const geminiPages = infos
      .filter((t) => t && t.type === 'page' && isGeminiUrl(t.url))
      .map((t) => ({
        id: String(t.targetId || ''),
        targetId: String(t.targetId || ''),
        title: String(t.title || ''),
        url: String(t.url || ''),
        wsUrl: transport.wsUrl,
      }));
    const chosen = pickExistingTab(geminiPages);
    if (!chosen || !chosen.id) return false;
    const attached = await browserClient.send('Target.attachToTarget', { targetId: chosen.id, flatten: true }, undefined, { signal });
    const cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
    if (!cdpSessionId) return false;
    const nextHandle = {
      tab: chosen,
      client: browserClient,
      cdpSessionId,
      openedExistingChat: true,
      release: async () => {
        try {
          await browserClient.send('Target.detachFromTarget', { sessionId: cdpSessionId });
        } catch (_) { /* ignore */ }
      },
    };
    if (turn.disposed || (signal && signal.aborted)) {
      try { await nextHandle.release(); } catch (_) { /* ignore */ }
      return false;
    }
    turn.tab = chosen;
    turn.client = browserClient;
    turn.cdpSessionId = cdpSessionId;
    turn.targetHandle = nextHandle;
    return true;
  }

  async function getBrowserClient(wsUrl, signal) {
    if (sharedBrowserClient && sharedBrowserClient.isOpen() && sharedBrowserClient.wsUrl === wsUrl) {
      return sharedBrowserClient;
    }
    if (browserConnectPromise && browserConnectWsUrl === wsUrl) {
      return browserConnectPromise;
    }
    if (sharedBrowserClient) {
      try { sharedBrowserClient.close(); } catch (_) { /* ignore */ }
      sharedBrowserClient = null;
    }
    const connectPromise = createCdpClient(wsUrl, { WebSocketImpl, signal })
      .then((client) => {
        sharedBrowserClient = client;
        return client;
      })
      .finally(() => {
        if (browserConnectPromise === connectPromise) {
          browserConnectPromise = null;
          browserConnectWsUrl = '';
        }
      });
    browserConnectPromise = connectPromise;
    browserConnectWsUrl = wsUrl;
    return connectPromise;
  }

  function takeFirstTab(sid, binding, rt) {
    const retry = firstTabs.get(sid);
    firstTabs.delete(sid);
    if (!retry || binding?.chatUrl || binding?.tabId || retry.expires <= Date.now()
        || retry.source !== computeModelSource(rt)) return null;
    return retry;
  }

  function rememberFirstTab(turn, page, rt) {
    if (!turn.sessionId || !turn.tab?.id || turn.disposed || turn.signal?.aborted || turn.deliveryId
        || !isGeminiBlankAppUrl(page.href) || !page.href.startsWith('https://gemini.google.com/')
        || !Number.isFinite(page.documentId) || page.userQueryCount !== 0 || page.responseCount !== 0
        || page.hasDraft || page.editing || page.busy || page.needsLogin || page.tabTaken) return;
    const now = Date.now();
    for (const [sid, retry] of firstTabs) if (retry.expires <= now) firstTabs.delete(sid);
    firstTabs.set(turn.sessionId, { tabId: turn.tab.id, href: page.href, documentId: page.documentId,
      source: computeModelSource(rt), wsUrl: turn.tab.wsUrl, expires: now + FIRST_TAB_TTL_MS });
  }

  async function recoverPage(sid, binding, rt, transport, browserClient, signal, { previous, focus = false } = {}) {
    const source = computeModelSource(rt);
    const tab = await recoverBoundPage({ transport, browserClient, fetchImpl, WebSocketImpl, binding, previous, signal, focus,
      waitMs: Math.min(4000, readyTimeoutMs),
      canUse(candidate) {
        const live = bindingStore.get(sid);
        return live?.chatUrl === binding.chatUrl && live.tabId === binding.tabId && live.createdAt === binding.createdAt
          && source === computeModelSource(readRuntimeSettings()) && (focus || !live.pendingDelivery)
          && !bindingStore.isTabClaimedByOther?.(sid, candidate.id, extractGeminiChatId(candidate.url))
          && !isTabBusyInActiveTurns(candidate, sid) && !isTabBeingProbed(candidate);
      } });
    if (tab?.activated) managedTabs.focused(tab.id, sid);
    return tab;
  }

  async function acquireTargetSession(binding, signal, { existingOnly = false, retryTab, sid, preflight = false, watchOnly = false } = {}) {
    await managedTabs.beforeUse();
    const rt = readRuntimeSettings();
    const transport = await resolveCdpTransport({
      cdpUrl: rt.cdpUrl,
      chromeBin: rt.chromeBin,
      profileDir: rt.chromeProfileDir,
      fetchImpl,
      WebSocketImpl,
      devToolsActivePortCandidates,
      ...(existingOnly ? { autoLaunchChrome: false } : {}),
      signal,
    });

    function selectTarget(tabs) {
      if (watchOnly) {
        const chat = extractGeminiChatId(binding?.chatUrl);
        const matches = tabs.filter(t => chat && extractGeminiChatId(t.url) === chat && matchesGeminiAccount(t.url, binding.chatUrl));
        const tab = matches.length === 1 && matches[0];
        if (!tab || isTabBeingProbed(tab) || isTabBusyInActiveTurns(tab)
          || bindingStore.isTabClaimedByOther?.(sid, tab.id, chat)) return null;
        return tab;
      }
      if (!retryTab) return managedTabs.select(tabs, binding, sid, transport.wsUrl);
      const tab = selectMatchingGeminiTab(tabs, retryTab);
      if (!tab || tab.url !== retryTab.href || (tab.wsUrl || transport.wsUrl) !== retryTab.wsUrl
          || isTabBusyInActiveTurns(tab) || isTabBeingProbed(tab)
          || bindingStore.list?.().some(b => b.tabId === retryTab.tabId || b.pendingDelivery?.tabId === retryTab.tabId)) return null;
      return tab;
    }

    const http = transport.mode === 'http';
    const tabs = [];
    let browserClient;
    if (http) {
      for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
        if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
        if (!isGeminiUrl(t.url)) continue;
        try {
          const wsUrl = assertLoopbackWsUrl(t.webSocketDebuggerUrl);
          tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl });
        } catch (_) { /* skip invalid non-loopback tab entry */ }
      }
    } else {
      browserClient = await getBrowserClient(transport.wsUrl, signal);
      const { targetInfos } = await browserClient.send('Target.getTargets', {}, undefined, { signal });
      for (const t of Array.isArray(targetInfos) ? targetInfos : []) {
        if (t?.type === 'page' && isGeminiUrl(t.url)) {
          tabs.push({ id: String(t.targetId), title: String(t.title || ''), url: t.url, wsUrl: transport.wsUrl });
        }
      }
    }

    async function restore(previous) {
      signal?.throwIfAborted();
      if (!http && !browserClient.isOpen()) browserClient = await getBrowserClient(transport.wsUrl, signal);
      return recoverPage(sid, binding, rt, transport, browserClient, signal, { previous });
    }
    let tab = selectTarget(tabs);
    if (!tab && (existingOnly || watchOnly)) return null;
    let resumedTab = false;
    if (!tab && binding?.chatUrl) {
      tab = await restore();
      resumedTab = !!tab;
    }
    const created = !tab;
    if (created) {
      signal?.throwIfAborted();
      const url = binding?.chatUrl || GEMINI_APP_URL;
      if (http) tab = await openHttpTab(transport.baseUrl, url, { fetchImpl, signal });
      else {
        const { targetId } = await browserClient.send('Target.createTarget', { url }, undefined, { signal });
        tab = { id: String(targetId || ''), title: 'Gemini', url, wsUrl: transport.wsUrl };
      }
    }

    async function connect(page, resumed) {
      signal?.throwIfAborted();
      let client = browserClient, cdpSessionId;
      if (http) client = await createCdpClient(page.wsUrl, { WebSocketImpl, signal });
      else {
        const attached = await client.send('Target.attachToTarget', { targetId: page.id, flatten: true }, undefined, { signal });
        if (!attached?.sessionId) throw new Error(`Failed to attach to Chrome target ${page.id}`);
        cdpSessionId = String(attached.sessionId);
      }
      // After recovery the only permitted reconnect is to a replacement
      // document under the same verified browser tab. No second activation.
      const reconnect = preflight && !created && binding?.chatUrl && (resumed ? page.tabTargetId : page.id === binding.tabId)
        ? async () => connect(await restore(page), true) : undefined;
      return {
        tab: page, client, cdpSessionId, created, resumedTab: resumed,
        reconnect,
        openedExistingChat: resumed || (created && isGeminiChatUrl(binding?.chatUrl)),
        reusedFirstTab: !created && retryTab,
        release: async () => {
          if (http) client.close();
          else await client.send('Target.detachFromTarget', { sessionId: cdpSessionId }, undefined, { timeoutMs: 1500 }).catch(() => {});
        },
      };
    }
    try {
      return await connect(tab, resumedTab);
    } catch (err) {
      if (created && tab.id) {
        if (http) await fetchWithTimeout(fetchImpl, `${transport.baseUrl}/json/close/${encodeURIComponent(tab.id)}`, { method: 'GET' }).catch(() => {});
        else await browserClient.send('Target.closeTarget', { targetId: tab.id }).catch(() => {});
      }
      signal?.throwIfAborted();
      if (preflight && !created && !resumedTab && binding?.chatUrl && tab.id === binding.tabId) return connect(await restore(tab), true);
      throw err;
    }
  }

  function tabLockKeys(tab) {
    const keys = [];
    const tid = String(tab?.id || tab?.targetId || '').trim();
    if (tid) keys.push(`id:${tid}`);
    const cid = extractGeminiChatId(tab?.url || tab?.href || '');
    if (cid) keys.push(`chat:${cid}`);
    return keys;
  }

  function isTabBeingProbed(tab) {
    return tabLockKeys(tab).some(k => probingTabKeys.has(k));
  }

  async function acquireTabProbeLease(tab, signal) {
    const keys = tabLockKeys(tab);
    if (!keys.length) return () => {};
    while (keys.some(k => probingTabQueues.has(k))) {
      signal?.throwIfAborted();
      const waits = keys.map(k => probingTabQueues.get(k)).filter(Boolean);
      await Promise.race(waits).catch(() => {});
    }
    signal?.throwIfAborted();
    let releaseFn;
    const promise = new Promise((resolve) => { releaseFn = resolve; });
    for (const k of keys) {
      probingTabQueues.set(k, promise);
      probingTabKeys.add(k);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of keys) {
        if (probingTabQueues.get(k) === promise) probingTabQueues.delete(k);
        probingTabKeys.delete(k);
      }
      releaseFn();
    };
  }

  function syncDiscoveredWebModelsRef() {
    discoveredWebModels = modelCatalog.getRawModels();
    return discoveredWebModels;
  }

  function currentModels(accountOrOptions) {
    if (accountOrOptions && typeof accountOrOptions === 'object') {
      const sid = accountOrOptions.sessionId ? String(accountOrOptions.sessionId) : '';
      const explicitAccount = accountOrOptions.account;
      const binding = sid ? (accountOrOptions.binding ?? bindingStore.get(sid)) : null;
      const account = (explicitAccount !== undefined && explicitAccount !== null && String(explicitAccount).trim() !== '')
        ? normalizeAccountIndex(explicitAccount)
        : (binding?.chatUrl ? normalizeAccountIndex(binding.chatUrl) : modelCatalog.activeAccount);
      if (sid) {
        const chatId = binding?.chatUrl ? (extractGeminiChatId(binding.chatUrl) || '') : '';
        const tabId = binding?.tabId ? String(binding.tabId) : '';
        return modelCatalog.getModels(account, { chatId, tabId, strictTab: true });
      }
      return modelCatalog.getModels(account);
    }
    return modelCatalog.getModels(accountOrOptions);
  }

  function resolveRequestedAccount({ account, sessionId } = {}) {
    if (account !== undefined && account !== null && String(account).trim() !== '') {
      return normalizeAccountIndex(account);
    }
    if (sessionId) {
      const binding = bindingStore.get(sessionId);
      if (binding?.chatUrl) return normalizeAccountIndex(binding.chatUrl);
    }
    return modelCatalog.activeAccount;
  }

  // A tool can arrive before the first DOM acknowledgement. Bind the read
  // to the emitted batch, including when the journal is still sending.
  function pendingContinuation(sid, account) {
    const turn = activeTurns.get(sid);
    if (!turn?.continuationId || turn.disposed || turn.stoppedWaiting || turn.signal?.aborted) return;
    const binding = bindingStore.get(sid);
    if (!turn.deliveryId || binding?.pendingDelivery?.id !== turn.deliveryId) return;
    if (binding.chatUrl && normalizeAccountIndex(binding.chatUrl) !== account) return;
    if (turn.expectedChatId && extractGeminiChatId(binding.chatUrl) !== turn.expectedChatId) return;
    return turn.continuationId;
  }

  function notifyModelsUpdated(models, verifiedAccount, meta) {
    if (typeof onModelsUpdated === 'function') {
      try {
        onModelsUpdated(models, verifiedAccount, meta);
      } catch (_) { /* non-fatal */ }
    }
  }

  function checkPicker(client, cdpSessionId, {
    temporary, pageUrl, setActiveAccount = false,
    sessionId = '', tabId = '', isOwn = undefined,
    ...settings
  }) {
    const account = normalizeAccountIndex(pageUrl || modelCatalog.activeAccount);
    const chatId = pageUrl ? (extractGeminiChatId(pageUrl) || '') : '';
    const token = modelCatalog.beginProbe(account);
    return syncModelPicker(client, cdpSessionId, {
      ...settings, timeoutMs: modelMenuTimeoutMs, pollIntervalMs,
      onSnapshot(options, current, meta) {
        if (settings.signal?.aborted) return;
        modelCatalog.saveSnapshot(token, options, current, {
          temporary,
          complete: meta?.complete !== false,
          setActiveAccount,
          chatId,
          tabId: tabId ? String(tabId) : '',
          sessionId: sessionId ? String(sessionId) : '',
          isOwn,
        });
        syncDiscoveredWebModelsRef();
      },
    });
  }

  function modelInfo(provider = GEMINI_CDP_PROVIDER_ID, id = GEMINI_CDP_MODEL_ID, account) {
    const webLabel = parseWebModelLabel(id);
    if (!webLabel) {
      return {
        provider,
        id: GEMINI_CDP_MODEL_ID,
        name: 'Gemini Web (跟随网页)',
        description: '保持 Gemini 网页端当前所选模型，自动 1:1 同步对话并桥接本机会话工具。',
        inputModalities: ['text', 'image'],
        badge: { text: { zh: '自动跟随', en: 'Auto' }, tone: 'neutral' },
      };
    }
    const list = account !== undefined ? modelCatalog.getRawModels(account) : discoveredWebModels;
    const found = list.find((m) => m.label.toLowerCase() === webLabel.toLowerCase());
    return {
      provider,
      id: buildWebModelId(found ? found.label : webLabel),
      name: `Gemini Web · ${found ? found.label : webLabel}`,
      description: (found && found.description)
        ? found.description
        : `自动切换 Gemini 网页端至 ${found ? found.label : webLabel}。`,
      inputModalities: ['text', 'image'],
      ...(found && found.selected ? { badge: { text: { zh: '网页当前', en: 'Current' }, tone: 'success' } } : {}),
    };
  }

  function orderInspectionCandidates(tabs, { binding = null, targetAccount = null, sid } = {}) {
    const eligible = [];
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      if (!tab || isTabBusyInActiveTurns(tab) || isTabBeingProbed(tab)) continue;
      const tabAccount = extractGeminiAccountIndex(tab.url) || '0';
      if (targetAccount !== null && tabAccount !== targetAccount) continue;
      eligible.push(tab);
    }
    if (!eligible.length) return [];

    const activeAccount = modelCatalog.activeAccount;
    const own = binding ? managedTabs.select(eligible, binding, sid) : null;
    const seen = new Set();
    const ordered = [];
    const push = (tab, isOwn = false) => {
      const key = String(tab.id || tab.targetId || tab.url || '');
      if (key && seen.has(key)) return;
      if (key) seen.add(key);
      ordered.push({ tab, isOwn });
    };

    if (own) push(own, true);
    for (const tab of eligible) {
      if ((extractGeminiAccountIndex(tab.url) || '0') === activeAccount) push(tab, false);
    }
    for (const tab of eligible) push(tab, false);
    return ordered;
  }

  async function listGeminiInspectionCandidates({
    signal,
    allowBrowserConnect = false,
    binding = null,
    sid,
    targetAccount = null,
  } = {}) {
    const rt = readRuntimeSettings();
    const transport = await resolveCdpTransport({
      cdpUrl: rt.cdpUrl,
      chromeBin: rt.chromeBin,
      profileDir: rt.chromeProfileDir,
      fetchImpl,
      WebSocketImpl,
      devToolsActivePortCandidates,
      autoLaunchChrome: false,
      signal,
    });
    if (transport.mode === 'http') {
      const tabs = [];
      for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
        if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
        if (!isGeminiUrl(t.url)) continue;
        try {
          const wsUrl = assertLoopbackWsUrl(t.webSocketDebuggerUrl);
          tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl });
        } catch (_) { /* skip invalid */ }
      }
      const candidates = orderInspectionCandidates(tabs, { binding, targetAccount, sid });
      return {
        tabs, candidates,
        async closeTab(tab) {
          const res = await fetchWithTimeout(fetchImpl, `${transport.baseUrl}/json/close/${encodeURIComponent(tab.id)}`, { method: 'GET' }, signal);
          return res.ok;
        },
        async openCandidate(candidate) {
          const client = await createCdpClient(candidate.tab.wsUrl, { WebSocketImpl, signal });
          return {
            tab: candidate.tab,
            client,
            cdpSessionId: undefined,
            isOwn: candidate.isOwn,
            release: async () => {
              try { client.close(); } catch (_) { /* ignore */ }
            },
          };
        },
      };
    }
    let browserClient = null;
    if (sharedBrowserClient && sharedBrowserClient.isOpen() && sharedBrowserClient.wsUrl === transport.wsUrl) {
      browserClient = sharedBrowserClient;
    } else if (allowBrowserConnect) {
      browserClient = await getBrowserClient(transport.wsUrl, signal);
    } else {
      return { candidates: [], openCandidate: async () => null };
    }
    const targetsRes = await browserClient.send('Target.getTargets', {}, undefined, { signal });
    const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
    const pages = infos
      .filter((t) => t && t.type === 'page' && isGeminiUrl(t.url))
      .map((t) => ({ id: String(t.targetId || ''), targetId: String(t.targetId || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl: transport.wsUrl }));
    const candidates = orderInspectionCandidates(pages, { binding, targetAccount, sid });
    return {
      tabs: pages, candidates,
      async closeTab(tab) {
        const res = await browserClient.send('Target.closeTarget', { targetId: tab.id }, undefined, { signal, timeoutMs: 1500 });
        return res?.success === true;
      },
      async openCandidate(candidate) {
        const attached = await browserClient.send('Target.attachToTarget', { targetId: String(candidate.tab.targetId), flatten: true }, undefined, { signal });
        const cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
        if (!cdpSessionId) return null;
        return {
          tab: candidate.tab,
          client: browserClient,
          cdpSessionId,
          isOwn: candidate.isOwn,
          release: async () => {
            try {
              await browserClient.send('Target.detachFromTarget', { sessionId: cdpSessionId });
            } catch (_) { /* ignore */ }
          },
        };
      },
    };
  }

  async function probeModelMenuOnPage(client, cdpSessionId, signal, {
    background = false,
    page,
    setActiveAccount = false,
    targetAccount = null,
    isOwn = undefined,
    sessionId = '',
    tabId = '',
    binding = null,
  } = {}) {
    try {
      page ??= await evalJson(client, buildReadyAndBaselineScript({ probe: true }), cdpSessionId, { signal, timeoutMs: 2500 });
      if (page?.needsLogin) return { verified: false, complete: false, needsLogin: true, account: '' };
      if (!page?.ready || page.busy || page.hasDraft || page.editing || (background && !page.hidden)) {
        return { verified: false, complete: false, account: '' };
      }
      const pageAccount = extractGeminiAccountIndex(page.href) || '0';
      if (targetAccount !== null && pageAccount !== targetAccount) {
        return { verified: false, complete: false, account: pageAccount };
      }
      if (background && modelCatalog.hasModels(modelCatalog.activeAccount) && pageAccount !== modelCatalog.activeAccount) {
        return { verified: false, complete: false, account: pageAccount };
      }
      const expectedChatId = extractGeminiChatId(page.href);
      if (!expectedChatId && !isGeminiBlankAppUrl(page.href)) {
        return { verified: false, complete: false, account: pageAccount };
      }
      if (isOwn && binding?.chatUrl) {
        const boundChatId = extractGeminiChatId(binding.chatUrl);
        if (boundChatId && expectedChatId !== boundChatId) {
          return { verified: false, complete: false, account: pageAccount };
        }
        const boundAccount = extractGeminiAccountIndex(binding.chatUrl) || '0';
        if (pageAccount !== boundAccount) {
          return { verified: false, complete: false, account: pageAccount };
        }
      }
      const snapshot = await checkPicker(client, cdpSessionId, {
        signal, page,
        inspectOnly: true,
        expectedChatId,
        pageUrl: page.href,
        setActiveAccount,
        sessionId,
        tabId,
        isOwn,
      });
      const verified = Array.isArray(snapshot.efforts);
      const complete = snapshot.complete !== false;
      const meta = {
        account: pageAccount,
        activeAccount: modelCatalog.activeAccount,
        complete,
        ...(expectedChatId ? { chatId: expectedChatId } : {}),
        ...(tabId ? { tabId: String(tabId) } : {}),
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
        ...(isOwn !== undefined ? { isOwn: Boolean(isOwn) } : {}),
        temporary: false,
        tabOnly: Boolean(sessionId && (expectedChatId || tabId)),
      };
      return { verified, complete, account: pageAccount, meta };
    } catch (_) {
      const loginState = await evalJson(client, buildCheckLoginStateScript(), cdpSessionId, { signal, timeoutMs: 1000 }).catch(() => null);
      if (loginState?.needsLogin || loginState?.ready) {
        return { verified: false, complete: false, needsLogin: Boolean(loginState.needsLogin), account: '' };
      }
      return { verified: false, complete: false, account: '' };
    }
  }

  function updateAggregateDiscoveryPromise() {
    if (!activeDiscoveryPromises.size) {
      activeDiscoveryPromise = null;
      return;
    }
    activeDiscoveryPromise = Promise.allSettled(Array.from(activeDiscoveryPromises.values()));
  }

  async function discoverWebModels({
    signal,
    force = false,
    allowBrowserConnect = false,
    background = false,
    sessionId = '',
    account = '',
  } = {}) {
    const sid = sessionId ? String(sessionId) : '';
    const binding = sid ? bindingStore.get(sid) : null;
    const targetAccount = (account !== undefined && account !== null && String(account).trim() !== '')
      ? normalizeAccountIndex(account)
      : (binding?.chatUrl ? normalizeAccountIndex(binding.chatUrl) : (background ? modelCatalog.activeAccount : null));
    const lookupAccount = targetAccount ?? modelCatalog.activeAccount;
    const discoveredAt = modelCatalog.getDiscoveredAt(lookupAccount);
    if (!force && discoveredAt > 0 && (Date.now() - discoveredAt) < modelDiscoveryTtlMs) {
      return { verified: false, complete: false, account: lookupAccount };
    }
    if ((background && modelProbes.size) || (activeTurns.size > 0 && (!force || background))) {
      return { verified: false, complete: false, account: lookupAccount };
    }
    const discoveryKey = `${background ? 'bg' : 'fg'}:${force ? 'force' : 'auto'}:${targetAccount ?? '*'}:${sid}`;
    if (activeDiscoveryPromises.has(discoveryKey)) {
      return activeDiscoveryPromises.get(discoveryKey);
    }
    const promise = (async () => {
      let sawNeedsLogin = false;
      try {
        await managedTabs.beforeUse();
        const { candidates, openCandidate } = await listGeminiInspectionCandidates({
          signal,
          allowBrowserConnect,
          binding,
          sid,
          targetAccount,
        });
        const pending = background ? bindingStore.list().filter(b => b.pendingDelivery) : [];
        for (const candidate of candidates) {
          if (signal?.aborted) break;
          if (pending.some(b => b.tabId === candidate.tab.id || (b.chatUrl &&
            extractGeminiChatId(b.chatUrl) === extractGeminiChatId(candidate.tab.url)))) continue;
          if (isTabBusyInActiveTurns(candidate.tab) || isTabBeingProbed(candidate.tab)) continue;
          let handle = null;
          let releaseLease = null;
          try {
            handle = await openCandidate(candidate);
            if (!handle) continue;
            if (isTabBusyInActiveTurns(handle.tab) || isTabBeingProbed(handle.tab)) continue;
            const keys = tabLockKeys(handle.tab);
            for (const k of keys) probingTabKeys.add(k);
            releaseLease = () => { for (const k of keys) probingTabKeys.delete(k); };
            const res = await probeModelMenuOnPage(handle.client, handle.cdpSessionId, signal, {
              background,
              setActiveAccount: !background,
              targetAccount,
              isOwn: sid ? Boolean(handle.isOwn) : undefined,
              sessionId: sid,
              tabId: handle.tab?.id || '',
              binding,
            });
            if (res.needsLogin) {
              sawNeedsLogin = true;
              continue;
            }
            if (res.verified) {
              lastObservedNeedsLogin = false;
              return { verified: true, complete: res.complete !== false, account: res.account || lookupAccount, meta: res.meta };
            }
          } catch (_) {
            if (signal?.aborted) break;
          } finally {
            if (releaseLease) releaseLease();
            if (handle) await handle.release().catch(() => {});
          }
        }
        if (sawNeedsLogin) lastObservedNeedsLogin = true;
        return { verified: false, complete: false, account: lookupAccount };
      } catch (_) {
        return { verified: false, complete: false, account: lookupAccount };
      } finally {
        activeDiscoveryPromises.delete(discoveryKey);
        updateAggregateDiscoveryPromise();
      }
    })();
    activeDiscoveryPromises.set(discoveryKey, promise);
    updateAggregateDiscoveryPromise();
    return promise;
  }

  async function applySelection(target, selection, expectedChatId, signal, page, startingUp = false) {
    const modelLabel = parseWebModelLabel(selection?.model);
    if (!modelLabel) {
      if (selection?.reasoningEffort !== undefined) throw Object.assign(new Error('请先选中具体的 Gemini 网页模型，再选择推理等级。'), {
        code: 'UNSUPPORTED_REASONING_EFFORT', submitted: false,
      });
      return undefined;
    }
    try {
      const { verified } = await checkPicker(target.client, target.cdpSessionId, {
        modelLabel, reasoningEffort: selection?.reasoningEffort, expectedChatId, signal,
        page, startupPage: startingUp ? page : undefined, startupTimeoutMs: startingUp ? readyTimeoutMs : 0,
        allowMenuRecovery: Boolean(target.sessionId && target.tab?.id && target.tab.id === target.binding?.tabId),
        onWaiting: () => onSelectionResult?.(target.sessionId, selection, { status: 'checking' }),
        temporary: !target.sessionId, pageUrl: target.latestHref || target.tab?.url,
        sessionId: target.sessionId || '', tabId: target.tab?.id || '', isOwn: target.sessionId ? true : undefined,
      });
      if (target.sessionId) onSelectionResult?.(target.sessionId, selection, { status: 'ok' });
      return verified;
    } catch (error) {
      if (target.sessionId && error?.status) onSelectionResult?.(target.sessionId, selection, { status: error.status, efforts: error.efforts });
      throw error;
    }
  }

  async function probeSelection(sid, selection, signal, beforeSend) {
    const modelLabel = parseWebModelLabel(selection.model);
    if (!modelLabel) return { status: 'ok' };
    const busy = () => activeTurns.has(sid) || sessionStartLocks.has(sid) || sessionSyncLocks.has(sid) || (!beforeSend && isSessionBusy?.(sid));
    if (busy()) return { status: 'busy', retryWhenIdle: !beforeSend };
    const binding = bindingStore.get(sid);
    if (binding?.pendingDelivery) return { status: 'busy' };
    const expectedChatId = binding?.chatUrl ? extractGeminiChatId(binding.chatUrl) : null;
    if (binding?.chatUrl && !expectedChatId) return { status: 'unverified' };
    let handle;
    let releaseLease = null;
    try {
      if (activeDiscoveryPromise) await activeDiscoveryPromise;
      signal.throwIfAborted();
      handle = binding?.chatUrl || binding?.tabId
        ? await acquireTargetSession(binding, signal, { existingOnly: true, sid })
        : await openModelProbe({ cdpUrl: readRuntimeSettings().cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, signal });
      if (!handle) return { status: 'unverified' };
      if (!handle.temporary) {
        releaseLease = await acquireTabProbeLease(handle.tab, signal);
      }
      const { client, cdpSessionId } = handle;
      const start = performance.now();
      let page;
      do {
        page = await readReadyProbe(handle, { binding, signal, wake: beforeSend });
        if (page?.ready || page?.needsLogin || !handle.temporary) break;
        await sleep(Math.min(pollIntervalMs, 120), signal);
      } while (performance.now() - start < readyTimeoutMs);
      if (!page?.ready || (expectedChatId ? extractGeminiChatId(page.href) !== expectedChatId : !isGeminiBlankAppUrl(page.href))) return { status: 'unverified' };
      if (binding?.chatUrl && !matchesGeminiAccount(page.href, binding.chatUrl)) return { status: 'unverified' };
      const latest = bindingStore.get(sid);
      if (busy() || isTabBusyInActiveTurns(handle.tab) || page.busy || page.hasDraft || page.editing || latest?.pendingDelivery
          || latest?.chatUrl !== binding?.chatUrl || latest?.tabId !== binding?.tabId) return { status: 'busy' };
      const { efforts } = await checkPicker(client, cdpSessionId, {
        signal, page, modelLabel, reasoningEffort: selection.reasoningEffort, expectedChatId, inspectOnly: true,
        allowMenuRecovery: Boolean(beforeSend && sid && handle.tab?.id && handle.tab.id === binding?.tabId),
        temporary: handle.temporary, pageUrl: page.href,
        sessionId: sid, tabId: handle.tab?.id || '', isOwn: handle.temporary ? false : true,
      });
      return { status: !efforts ? 'unverified' : efforts.length ? 'ok' : 'no_levels', efforts,
        ...(page.resumedTab && { resumedTab: true }) };
    } catch (err) {
      if (err?.code === 'CDP_EVALUATE_TIMEOUT') return { status: 'tab_unresponsive', message: err.message };
      return { status: err?.status || 'unverified', efforts: err?.efforts };
    } finally {
      if (releaseLease) releaseLease();
      if (handle) await handle.release().catch(() => {});
    }
  }

  function resetTurnStreamingState(turn, nextBaseline) {
    turn.baselineCount = Number(nextBaseline.responseCount) || 0;
    turn.baselineResponseIds = Array.isArray(nextBaseline.responseIds) ? nextBaseline.responseIds.filter(Boolean) : [];
    turn.baselineTextHeads = Array.isArray(nextBaseline.responseTextHeads) ? nextBaseline.responseTextHeads.filter(Boolean) : [];
    turn.baselineThoughtHeads = Array.isArray(nextBaseline.thoughtTextHeads) ? nextBaseline.thoughtTextHeads.filter(Boolean) : [];
    turn.baselineUserCount = Number(nextBaseline.userQueryCount) || 0;
    turn.reader ??= createResponseReader({ pollIntervalMs });
    turn.readerBaseline = { baselineCount: turn.baselineCount, baselineIds: turn.baselineResponseIds,
      baselineTextHeads: turn.baselineTextHeads, baselineThoughtHeads: turn.baselineThoughtHeads,
      baselineUserCount: turn.baselineUserCount, baselineLastUserId: nextBaseline.lastUserId };
    turn.reader.reset(turn.readerBaseline);
    turn.lastText = '';
    turn.emittedThoughts = '';
    turn.lastThoughts = '';
    turn.lastContainerId = '';
    turn.wait = null;
    turn.imageCalls.clear();
    turn.hadToolCalls = false;
    turn.awaitingPostToolText = false;
  }

  async function* runEphemeralTabAuxiliary(options, msgs, signal) {
    let releaseQueue;
    const prevQueue = ephemeralQueueTail;
    ephemeralQueueTail = new Promise((r) => { releaseQueue = r; });
    await prevQueue;
    let ephHandle = null;
    let open = false;
    const reply = createReplyText();
    let lastText = '';
    try {
      if (signal && signal.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Aborted.', code: 'ABORTED' } } };
        return;
      }
      const rt = readRuntimeSettings();
      const { promptText, outboundImages } = buildGeminiOutboundPrompt({
        messages: msgs,
        system: options && options.system,
        binding: null,
        sessionId: '',
        sessionAlias: '',
        sessionMeta: null,
        mcpMentionName: '',
        resolveAttachmentPath,
      });
      if (outboundImages.length) throw new Error('临时辅助请求无法上传图片，已停止发送。');
      const transport = await resolveCdpTransport({
        cdpUrl: rt.cdpUrl,
        chromeBin: rt.chromeBin,
        profileDir: rt.chromeProfileDir,
        fetchImpl,
        WebSocketImpl,
        devToolsActivePortCandidates,
        signal,
      });
      if (transport.mode === 'http') {
        const tab = await openHttpTab(transport.baseUrl, GEMINI_APP_URL, { fetchImpl, signal });
        let client;
        try {
          client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
        } catch (err) {
          if (tab && tab.id) {
            await fetchWithTimeout(fetchImpl, `${transport.baseUrl}/json/close/${encodeURIComponent(tab.id)}`, { method: 'GET' }).catch(() => {});
          }
          throw err;
        }
        ephHandle = {
          tab,
          client,
          cdpSessionId: undefined,
          release: async () => {
            try { client.close(); } catch (_) { /* ignore */ }
            try { await fetchWithTimeout(fetchImpl, `${transport.baseUrl}/json/close/${encodeURIComponent(tab.id)}`, { method: 'GET' }); } catch (_) { /* ignore */ }
          },
        };
      } else {
        const browserClient = await getBrowserClient(transport.wsUrl, signal);
        const created = await browserClient.send('Target.createTarget', { url: GEMINI_APP_URL, background: true }, undefined, { signal });
        const targetId = String((created && created.targetId) || '');
        let cdpSessionId;
        try {
          const attached = await browserClient.send('Target.attachToTarget', { targetId, flatten: true }, undefined, { signal });
          cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
          if (!cdpSessionId) {
            throw new Error(`Failed to attach to ephemeral target ${targetId}`);
          }
        } catch (err) {
          if (targetId) {
            await browserClient.send('Target.closeTarget', { targetId }).catch(() => {});
          }
          throw err;
        }
        ephHandle = {
          tab: { id: targetId, url: GEMINI_APP_URL, title: 'Gemini' },
          client: browserClient,
          cdpSessionId,
          release: async () => {
            try { if (cdpSessionId) await browserClient.send('Target.detachFromTarget', { sessionId: cdpSessionId }); } catch (_) { /* ignore */ }
            try { if (targetId) await browserClient.send('Target.closeTarget', { targetId }); } catch (_) { /* ignore */ }
          },
        };
      }
      const { client, cdpSessionId } = ephHandle;
      const readyDeadline = Date.now() + readyTimeoutMs;
      let readyState = null;
      while (Date.now() < readyDeadline) {
        if (signal && signal.aborted) break;
        readyState = await evalJson(client, buildReadyAndBaselineScript(), cdpSessionId);
        if (readyState && readyState.ready) {
          lastObservedNeedsLogin = false;
          break;
        }
        if (readyState && readyState.needsLogin) {
          lastObservedNeedsLogin = true;
        }
        await sleep(pollIntervalMs, signal);
      }
      if (signal && signal.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Aborted.', code: 'ABORTED' } } };
        return;
      }
      if (!readyState || !readyState.ready) {
        throw new Error(
          readyState && readyState.needsLogin
            ? 'Chrome 中的 Gemini 页面尚未登录 Google 账号。'
            : '临时 Gemini 辅助标签页输入框未就绪。',
        );
      }
      if (readyState.busy || readyState.hasDraft || !isGeminiBlankAppUrl(readyState.href)) throw new Error('临时网页状态已变化，已停止发送。');
      ephHandle.latestHref = readyState.href;
      const verifiedSelection = await applySelection(ephHandle, options, null, signal);
      const baselineCount = Number(readyState.responseCount) || 0;
      const baselineIds = Array.isArray(readyState.responseIds) ? readyState.responseIds.filter(Boolean) : [];
      const baselineTextHeads = Array.isArray(readyState.responseTextHeads) ? readyState.responseTextHeads.filter(Boolean) : [];
      const baselineThoughtHeads = Array.isArray(readyState.thoughtTextHeads) ? readyState.thoughtTextHeads.filter(Boolean) : [];
      const baselineUserCount = Number(readyState.userQueryCount) || 0;
      await insertAndSendToComposer(client, cdpSessionId, promptText, '', signal, {
        pollIntervalMs,
        mentionTimeoutMs,
        expectedChatId: null,
        baseline: readyState,
        verifiedSelection,
        confirmSubmission: true,
      });

      const wait = startReplyWait(readRuntimeSettings().waitPolicy);
      let completedNormally = false;
      while (true) {
        if (signal && signal.aborted) break;
        await sleep(pollIntervalMs, signal);
        if (signal && signal.aborted) break;
        const checking = beginPoll(wait);
        const snap = await evalJson(
          client,
          buildReadResponseScript(baselineCount, baselineIds, baselineTextHeads, baselineThoughtHeads, baselineUserCount,
            { baselineLastUserId: readyState.lastUserId, finalRead: checking || wait.fullRead }),
          cdpSessionId,
        );
        if (signal?.aborted) break;
        if (!snap) {
          discardFrame(wait);
          if (checking) break;
          continue;
        }
        if (snap.terminal || snap.editing) throw new Error('临时网页回答已停止、生成失败或正在编辑。');
        const { text: nextText, changed, settled, expired } = observeReply(wait, snap, { lastText, checking });
        if (expired) break;
        if (changed) {
          const delta = reply.observe(nextText);
          if (delta) {
            if (!open) {
              open = true;
              yield { type: 'block-start', index: 0, blockType: 'text' };
            }
            yield { type: 'text-delta', index: 0, text: delta };
          }
          lastText = nextText;
        } else if (settled) {
          completedNormally = true;
          break;
        }
      }

      if (signal && signal.aborted) {
        await evalJson(client, buildClickStopScript(), cdpSessionId).catch(() => {});
        if (open) {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.text } };
          open = false;
        }
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Aborted.', code: 'ABORTED' } } };
        return;
      }

      if (!completedNormally) {
        if (open) {
          yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.text } };
          open = false;
        }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: '临时 Gemini 辅助标签页回复超时。',
              code: 'CDP_TIMEOUT',
              retryable: false,
            },
          },
        };
        return;
      }

      if (open) {
        const { delta, text } = reply.finish();
        if (delta) yield { type: 'text-delta', index: 0, text: delta };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      } else if (lastText) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: lastText };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: lastText } };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    } catch (err) {
      if (open) {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.text } };
      }
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'provider_error',
            message: (err && err.message) || String(err),
          },
        },
      };
    } finally {
      if (ephHandle) await ephHandle.release().catch(() => {});
      releaseQueue();
    }
  }

  const syncStates = new Map();
  function setSyncState(sid, name, message = '', revisionCount) {
    if (name === 'unbound' || name === 'rebound_fresh') return syncStates.delete(sid);
    const prior = syncStates.get(sid);
    if (name === 'restore') {
      if (prior?.previous) syncStates.set(sid, prior.previous);
      else syncStates.delete(sid);
      return;
    }
    if (name === 'delivery_cleared' && bindingStore.get(sid)?.reviewedDelivery) name = 'delivery_unmatched';
    const ui = { tab_not_open: 'unavailable', tab_navigated: 'unavailable', delivery_cleared: 'unknown' };
    const transient = ['checking', 'importing', 'committing'].includes(name);
    const view = { syncStatus: ui[name] || name, syncMessage: message,
      ...(Number.isInteger(revisionCount) ? { revisionCount } : {}) };
    syncStates.set(sid, { view, previous: transient ? (prior?.previous || prior) : null });
  }
  const journal = createDeliveryJournal({ store: bindingStore, readDsh: getDshConversationTurns,
    flushSession, status: setSyncState, onCommitted: onBindingCommitted });

  // There is no assistant text for DSH to flush for this physical query. Save
  // its verified web position BEFORE starting a separate image delivery. A
  // failed upload or an uncertain second click must not orphan the empty turn.
  function anchorEmptyToolTurn(turn) {
    const sid = turn.sessionId;
    const b = bindingStore.get(sid);
    const pending = b?.pendingDelivery;
    if (!pending?.acknowledged || pending.checkpoint || pending.id !== turn.deliveryId
      || !turn.ackUserId || turn.ackUserId !== pending.containerId || turn.webUserHash !== pending.userHash
      || extractGeminiChatId(b.chatUrl) !== turn.expectedChatId) throw new Error('无法确认工具调用对应的网页提问。');
    if (!journal.commit(sid, {
      chatUrl: b.chatUrl, title: b.title, tabId: turn.tab.id, deliveryId: pending.id,
      completion: 'tool_only', containerId: pending.containerId, userHash: pending.userHash,
      userMessageId: pending.userMessageId, webTurnIdx: turn.baselineUserCount,
      dshPairCount: b.syncLedger?.watermark?.dshTurnCount || 0, syncedCount: b.lastSyncedCount || 0,
      contextReceipt: b.contextReceipt, extraEntries: turn.drainedSubTurns,
    })) throw new Error('工具调用的网页提问已变化。');
    turn.binding = bindingStore.get(sid);
    turn.drainedSubTurns = [];
    turn.deliveryId = '';
  }

  const managedTabs = createTabManager({
    store: bindingStore, runtime: readRuntimeSettings, inspect: listGeminiInspectionCandidates, onError: onTabError,
    onParked(sid) {
      if (['draft', 'web_busy', 'unavailable'].includes(syncStates.get(sid)?.view?.syncStatus)) syncStates.delete(sid);
    },
    busy(sid, tab, binding) {
      const status = syncStates.get(sid)?.view?.syncStatus;
      const retry = firstTabs.get(sid);
      if (retry && retry.expires <= Date.now()) firstTabs.delete(sid);
      return activeTurns.has(sid) || sessionStartLocks.has(sid) || sessionSyncLocks.has(sid) || isTabSessionBusy?.(sid)
        || modelProbes.has(sid) || activeDiscoveryPromise || isTabBusyInActiveTurns(tab) || isTabBeingProbed(tab)
        || (retry && retry.tabId === tab?.id && retry.expires > Date.now())
        || pendingSessionInjections.get(sid)?.length || followups.view(sid, binding).failedFollowup
        // Draft, busy and login indicators are rechecked on the live document.
        || (status && !['in_sync', 'dsh_ahead', 'unknown', 'draft', 'web_busy', 'unavailable'].includes(status));
    },
  });
  const readWeb = createHistoryPort({ acquire: acquireTargetSession, occupied: isTabBusyInActiveTurns,
    pollIntervalMs, maxWaitMs: maxWaitMs ?? HISTORY_WAIT_MS, managedTabs });
  const detached = createDetachedMonitor({ store: bindingStore, readWeb, stableMs, hostTurnCancelled, recoveredLocation,
    warn: onTabError, token: (sid, binding) => coordinator.token(sid, binding),
    active: sid => activeTurns.has(sid),
    blocked: sid => sessionStartLocks.has(sid) || sessionSyncLocks.has(sid) || modelProbes.has(sid),
  });
  const coordinator = createSyncCoordinator({
    store: bindingStore, status: setSyncState, locks: sessionSyncLocks, recover: journal.recover,
    readWeb, recoveryGuard: detached.recoveryGuard, hostTurnCancelled,
    writeReply: onReplyRecovered, stableMs, canRecoverInterrupted,
    commitReply(sid, receipt) {
      const toolActivity = detached.archive(sid, bindingStore.get(sid), receipt.assistantMessageIds[0]);
      return journal.commit(sid, { ...receipt, toolActivity });
    },
    readDsh: getDshConversationTurns || (() => []), writeDsh: onWebTurnsPulled,
    busy: (sid, inspect) => activeTurns.has(sid) || sessionStartLocks.has(sid) || (!inspect && isSessionBusy?.(sid)),
  });

  const adapter = {
    bindingStore,
    startReplyMonitor: detached.start,
    pollInterruptedReply: detached.poll,
    receiveReply: detached.receive,
    getCdpActivity: detached.details,
    startTabCleanup: managedTabs.start,
    collectIdleTabs: managedTabs.collect,
    async syncSessionFromWeb(sid, options = {}) {
      const prior = ['dsh_wins', 'rebind_fresh'].includes(options.mode) && bindingStore.get(sid);
      const result = await coordinator.sync(sid, options);
      if (['reply_recovered', 'delivery_cleared', 'rebound_fresh', 'unbound'].includes(result.status)) detached.clear(sid);
      if (prior && result.status === 'rebound_fresh') managedTabs.retire(sid, prior);
      return result;
    },
    retireSessionTabs(sid) { managedTabs.retire(sid, bindingStore.get(sid)); },
    clearSyncState(sid, { keepMonitor = false } = {}) {
      if (keepMonitor) detached.pause(sid);
      else detached.clear(sid);
      firstTabs.delete(sid);
      syncStates.delete(sid); coordinator.clear(sid); pendingSessionInjections.delete(sid); followups.clear(sid);
    },
    connectorStatus(pageUrl) {
      return connectorChecks.get(connectorKey(readRuntimeSettings(), pageUrl || modelCatalog.activeAccount)) || 'unknown';
    },
    updateFollowup(sid, id, mode) {
      return followups.update(sid, bindingStore.get(sid), id, mode,
        activeTurns.has(sid) || sessionStartLocks.has(sid) || sessionSyncLocks.has(sid) || isSessionBusy?.(sid));
    },
    async confirmSessionDelivery(sid) {
      if (!bindingStore.get(sid)?.pendingDelivery?.checkpoint) return false;
      try { return await journal.recover(sid); }
      finally { if (bindingStore.get(sid)?.pendingDelivery) setSyncState(sid, 'delivery_unknown'); }
    },
    getSyncState(sid, binding = bindingStore.get(sid)) {
      const followup = followups.view(sid, binding);
      const state = binding && syncStates.get(sid)?.view;
      const pending = binding?.pendingDelivery;
      const fallback = pending ? (pending.interrupted ? 'interrupted' : 'delivery_unknown')
        : binding?.reviewedDelivery ? 'delivery_unmatched'
        : binding?.syncLedger?.diverged ? 'diverged' : 'in_sync';
      const syncToken = coordinator.token(sid, binding);
      const turn = activeTurns.get(sid);
      const activity = detached.view(sid, binding);
      if (pending && (!turn || turn.stoppedWaiting)) return { ...followup, ...activity, syncToken, syncStatus: fallback,
        syncMessage: state?.syncMessage || '', canRecoverReply: canRecoverReply(binding, sid, canRecoverInterrupted)
          && (pending.stoppedWaiting || !hostTurnCancelled?.(sid, binding)) };
      const wait = turn?.wait;
      return { ...followup, ...activity, syncToken, revisionCount: binding?.syncLedger?.revisions?.length || 0, syncStatus: fallback, ...state,
        ...(wait && !turn.stoppedWaiting ? { responseWait: { id: wait.id, startedAt: wait.startedAt, stage: wait.stage } } : {}) };
    },
    stopWaiting(sid, waitId) {
      const turn = activeTurns.get(sid);
      if (!waitId || turn?.wait?.id !== waitId || turn.stoppedWaiting || turn.disposed || turn.pendingToolCalls.length) {
        return { ok: false, status: 'stale_confirmation', message: '等待状态已变化，请刷新后再试。' };
      }
      turn.stoppedWaiting = true;
      for (const wake of turn.wakeResolvers.splice(0)) wake();
      return { ok: true, status: 'wait_stopped' };
    },
    hasActiveTurn(sessionId) {
      return Boolean(sessionId && activeTurns.has(String(sessionId)));
    },
    isBrowserBusy() {
      return Boolean(activeTurns.size || sessionStartLocks.size || sessionSyncLocks.size || modelProbes.size);
    },
    getPendingImageCounts() {
      const counts = Object.create(null);
      for (const [sid, turn] of activeTurns.entries()) {
        if (turn && Array.isArray(turn.pendingImages) && turn.pendingImages.length > 0) {
          counts[sid] = turn.pendingImages.length;
        }
      }
      return { ...counts };
    },
    hasReplayResult(callId) {
      return Boolean(callId && replayCache.has(String(callId)));
    },
    consumeReplayResult(callId) {
      const key = String(callId || '');
      const entry = replayCache.get(key);
      if (!entry) return null;
      replayCache.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      return entry.resultPromise || entry.execResult;
    },
    recordExternalToolCall(sessionId, { name, arguments: argsObj, execResult, resultPromise,
      callId: bridgeId, deliveryId, startedAt } = {}) {
      const sid = String(sessionId || '');
      const turn = activeTurns.get(sid);
      if (!name || (!execResult && !resultPromise)) return null;
      if (!turn) {
        detached.tool(sid, { name, callId: bridgeId, deliveryId, startedAt, resultPromise, execResult });
        return null;
      }
      if (turn.stoppedWaiting || turn.disposed || (deliveryId && deliveryId !== turn.deliveryId)) return null;
      const callId = `lmcp_echo_${crypto.randomBytes(6).toString('hex')}`;
      if (bridgeId && deliveryId) {
        // Hold only safe metadata plus a boolean result while the native loop
        // owns the turn. No tool arguments or output enter detached storage.
        const status = Promise.resolve(resultPromise || execResult).then(r => ({ isError: !r || !!r.isError }), () => ({ isError: true }));
        const calls = turn.bridgeCalls ??= new Map();
        const meta = { callId: bridgeId, name, startedAt, deliveryId, resultPromise: status };
        calls.set(callId, meta);
        status.then(() => {
          meta.finishedAt = Date.now();
          if (turn.emittedToolCallIds.has(callId)) calls.delete(callId);
        });
      }
      let argumentsJson = '{}';
      try {
        argumentsJson = JSON.stringify(argsObj && typeof argsObj === 'object' ? argsObj : {});
      } catch (_) {
        argumentsJson = '{}';
      }
      const entry = {
        execResult: execResult || null,
        resultPromise: resultPromise || null,
        timer: null,
        sessionId: sid,
      };
      const schedulePostSettleExpiry = () => {
        if (replayCache.get(callId) !== entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (replayCache.get(callId) === entry) {
            replayCache.delete(callId);
          }
        }, REPLAY_CACHE_TTL_MS);
        if (typeof entry.timer.unref === 'function') entry.timer.unref();
      };
      if (resultPromise && typeof resultPromise.then === 'function') {
        turn.runningTools += 1;
        Promise.resolve(resultPromise)
          .catch(() => {})
          .finally(() => { turn.runningTools -= 1; schedulePostSettleExpiry(); });
      } else {
        schedulePostSettleExpiry();
      }
      replayCache.set(callId, entry);
      if (name === 'read_image') turn.imageCalls.add(callId);
      turn.pendingToolCalls.push({ callId, name: String(name), argumentsJson });
      const resolvers = turn.wakeResolvers.splice(0, turn.wakeResolvers.length);
      for (const fn of resolvers) {
        try { fn(); } catch (_) { /* ignore */ }
      }
      return callId;
    },
    queueTurnImageDelivery(sessionId, imageMeta = {}) {
      const sid = String(sessionId || '');
      const turn = activeTurns.get(sid);
      // A late tool result may arrive after cancellation or after a new
      // question started in the same session. Only its original turn owns it.
      if (!turn || turn.stoppedWaiting || turn.disposed || !turn.imageCalls.delete(imageMeta?.replayId)) {
        return { queued: false, position: 0 };
      }
      const imgPath = String(imageMeta.path || imageMeta.hostPath || '').trim();
      if (!imgPath) return { queued: false, position: 0 };
      if (!Array.isArray(turn.pendingImages)) turn.pendingImages = [];
      const existingIdx = turn.pendingImages.findIndex((it) => it && it.path === imgPath);
      if (existingIdx >= 0) {
        return { queued: true, position: existingIdx + 1, deduplicated: true };
      }
      if (turn.wait) turn.wait.imageIdleSince = null;
      if (!turn.pendingImages.length) turn.reader?.reset({ ...turn.readerBaseline, inspectDraft: true });
      turn.pendingImages.push({
        path: imgPath,
        name: String(imageMeta.name || path.basename(imgPath)).trim(),
        mimeType: String(imageMeta.mimeType || 'image/png').trim(),
        width: Number.isFinite(imageMeta.width) ? imageMeta.width : 0,
        height: Number.isFinite(imageMeta.height) ? imageMeta.height : 0,
        bytes: Number.isFinite(imageMeta.bytes) ? imageMeta.bytes : 0,
        callId: String(imageMeta.callId || '').trim(),
        source: String(imageMeta.source || 'read_image').trim(),
      });
      return { queued: true, position: turn.pendingImages.length, deduplicated: false };
    },
    async disposeActiveTurn(sessionId) {
      await disposeActiveTurn(sessionId, { clearReplay: true });
    },
    async disposeAllActiveTurns() {
      const ids = Array.from(activeTurns.keys());
      for (const sid of ids) {
        await disposeActiveTurn(sid, { clearReplay: true });
      }
      pendingSessionInjections.clear();
      firstTabs.clear();
      followups.dispose();
      for (const entry of replayCache.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      replayCache.clear();
      detached.stop();
    },
    closeBrowserConnection() {
      if (sharedBrowserClient) {
        try { sharedBrowserClient.close(); } catch (_) { /* ignore */ }
        sharedBrowserClient = null;
      }
    },
    providerInfo(provider = GEMINI_CDP_PROVIDER_ID) {
      return { id: provider, name: 'Gemini Web' };
    },
    providerRetryPolicy() {
      return {
        mode: 'normal',
        maxRetries: 0,
        retryableCodes: [],
        initialDelayMs: 500,
        maxDelayMs: 500,
        jitterRatio: 0,
      };
    },
    imageRequestPricing() {
      return undefined;
    },
    imageRequestTarget() {
      return { width: 1024, height: 1024, maxImageBytes: 4 * 1024 * 1024, imageTargetBytes: 1024 * 1024 };
    },
    async listModels(provider = GEMINI_CDP_PROVIDER_ID, signal, options = {}) {
      const account = options?.account || options?.sessionId ? resolveRequestedAccount(options) : undefined;
      await discoverWebModels({ signal, sessionId: options?.sessionId || '', account: options?.account || '' });
      const list = account !== undefined ? modelCatalog.getRawModels(account) : discoveredWebModels;
      return [
        modelInfo(provider, GEMINI_CDP_MODEL_ID, account),
        ...list.map((m) => modelInfo(provider, buildWebModelId(m.label), account)),
      ];
    },
    async probeModelSelection(sid, selection, signal = AbortSignal.timeout(12000), { beforeSend = false } = {}) {
      const previous = modelProbes.get(sid);
      const probe = Promise.resolve(previous).catch(() => {}).then(() => probeSelection(sid, selection, signal, beforeSend));
      modelProbes.set(sid, probe);
      try { return await probe; }
      finally { if (modelProbes.get(sid) === probe) modelProbes.delete(sid); }
    },
    async recheckSelectionForStep(sid, { model, reasoningEffort }, signal) {
      // DSH checks declared levels before it calls stream(). Revisit an
      // expired or unknown explicit choice while we still know the session.
      const account = resolveRequestedAccount({ sessionId: sid });
      const check = { sid, account, model, reasoningEffort };
      if (signal) stepChecks.set(signal, check);
      const label = parseWebModelLabel(model);
      if (!label || !GEMINI_THINKING_LEVELS.some(e => e.id === reasoningEffort)) return;
      if (activeTurns.has(sid)) {
        check.continuationId = pendingContinuation(sid, account);
        return;
      }
      if (modelProbes.has(sid)) await modelProbes.get(sid).catch(() => {});
      signal?.throwIfAborted();
      const current = currentModels(account).find(m => m.label === label);
      if (current?.reasoningEfforts?.includes(reasoningEffort)) {
        check.efforts = current.reasoningEfforts;
        if (account !== modelCatalog.activeAccount) {
          modelCatalog.activateAccount(account);
          syncDiscoveredWebModelsRef();
        }
        return;
      }
      const selection = { model, reasoningEffort };
      const deadline = AbortSignal.timeout(12000);
      const result = await adapter.probeModelSelection(sid, selection, signal ? AbortSignal.any([signal, deadline]) : deadline, { beforeSend: true });
      signal?.throwIfAborted();
      if (result.status === 'ok' && account !== modelCatalog.activeAccount) {
        modelCatalog.activateAccount(account);
        syncDiscoveredWebModelsRef();
      }
      onSelectionResult?.(sid, selection, result);
      if (result.status === 'ok') {
        check.efforts = result.efforts;
        if (result.resumedTab) return { resumedTab: true };
      } else if (!['model_missing', 'no_levels', 'effort_missing'].includes(result.status)) {
        // No live evidence is different from an observed list without this
        // level. Stop before the Host interprets an empty list as unsupported.
        check.error = result.message || '暂时无法核对 Gemini 网页模型和推理等级。请查看对应标签页，确认加载完成且没有草稿后重试。';
        const status = result.status === 'tab_unresponsive' ? result.status : 'model_unverified';
        setSyncState(sid, status, check.error);
        return { status, message: check.error, ok: false };
      }
    },
    currentModels,
    getModelCatalogAccount() {
      return modelCatalog.activeAccount;
    },
    resetModelSource() {
      if (modelCatalog.resetSource()) {
        firstTabs.clear();
        syncDiscoveredWebModelsRef();
      }
    },
    async refreshModelCatalog({ signal, background = false, sessionId = '', account = '' } = {}) {
      const prior = discoveredWebModels;
      const result = await discoverWebModels({ signal, force: true, allowBrowserConnect: true, background, sessionId, account });
      const resolvedAccount = result.account || resolveRequestedAccount({ account, sessionId });
      const models = sessionId ? currentModels({ sessionId, account: resolvedAccount }) : currentModels(resolvedAccount);
      const meta = result.meta || {
        account: resolvedAccount,
        activeAccount: modelCatalog.activeAccount,
        complete: false,
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
        temporary: false,
        tabOnly: Boolean(sessionId),
      };
      // An explicit refresh also invalidates the host's directory on failure.
      if (!background && prior === discoveredWebModels) {
        notifyModelsUpdated(models, undefined, { ...meta, complete: false });
      }
      return { models, verified: result.verified, complete: result.complete, account: resolvedAccount, meta };
    },
    async refreshWebModels(signal, options = {}) {
      const opts = signal && typeof signal === 'object' && !('aborted' in signal)
        ? signal
        : { ...options, signal };
      return (await this.refreshModelCatalog(opts)).models;
    },
    async focusAnyGeminiTab(signal) {
      await managedTabs.beforeUse(true);
      const rt = readRuntimeSettings();
      const transport = await resolveCdpTransport({
        cdpUrl: rt.cdpUrl,
        chromeBin: rt.chromeBin,
        profileDir: rt.chromeProfileDir,
        fetchImpl,
        WebSocketImpl,
        devToolsActivePortCandidates,
        autoLaunchChrome: false,
        signal,
      });
      if (transport.mode === 'http') {
        const pages = (Array.isArray(transport.rawTabs) ? transport.rawTabs : [])
          .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
        const target = pages.find((t) => isGeminiUrl(t.url)) || pages[0];
        if (!target) return { focused: false, reason: 'not_found' };
        const wsUrl = assertLoopbackWsUrl(target.webSocketDebuggerUrl);
        const client = await createCdpClient(wsUrl, { WebSocketImpl, signal });
        try {
          await client.send('Page.bringToFront', {}, undefined, { signal });
        } finally {
          try { client.close(); } catch (_) { /* ignore */ }
        }
        managedTabs.focused(target.id);
        return { focused: true, url: String(target.url || ''), title: String(target.title || '') };
      }
      const browserClient = await getBrowserClient(transport.wsUrl, signal);
      const targetsRes = await browserClient.send('Target.getTargets', {}, undefined, { signal });
      const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
      const pages = infos.filter((t) => t && t.type === 'page');
      const target = pages.find((t) => isGeminiUrl(t.url)) || pages[0];
      if (!target || !target.targetId) return { focused: false, reason: 'not_found' };
      await browserClient.send('Target.activateTarget', { targetId: String(target.targetId) }, undefined, { signal });
      managedTabs.focused(target.targetId);
      return { focused: true, url: String(target.url || ''), title: String(target.title || '') };
    },
    async focusBoundTab(sessionId, signal) {
      await managedTabs.beforeUse(true);
      const binding = sessionId ? bindingStore.get(sessionId) : null;
      if (!binding || (!binding.chatUrl && !binding.tabId)) {
        return { focused: false, reason: 'unbound' };
      }
      const rt = readRuntimeSettings();
      const transport = await resolveCdpTransport({
        cdpUrl: rt.cdpUrl,
        chromeBin: rt.chromeBin,
        profileDir: rt.chromeProfileDir,
        fetchImpl,
        WebSocketImpl,
        devToolsActivePortCandidates,
        autoLaunchChrome: false,
        signal,
      });
      if (transport.mode === 'http') {
        const tabs = [];
        for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
          if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
          if (!isGeminiUrl(t.url)) continue;
          try {
            const wsUrl = assertLoopbackWsUrl(t.webSocketDebuggerUrl);
            tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl });
          } catch (_) { /* skip invalid */ }
        }
        let tab = managedTabs.select(tabs, binding, sessionId);
        if (!tab && binding.chatUrl) {
          const restored = await recoverPage(sessionId, binding, rt, transport, null, signal, { focus: true });
          if (restored) return { focused: true, url: restored.url, title: restored.title };
          tab = await openHttpTab(transport.baseUrl, binding.chatUrl, { fetchImpl, signal });
        }
        if (!tab) return { focused: false, reason: 'not_found' };
        const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
        try {
          await client.send('Page.bringToFront', {}, undefined, { signal });
        } finally {
          try { client.close(); } catch (_) { /* ignore */ }
        }
        managedTabs.focused(tab.id, sessionId);
        return { focused: true, url: tab.url, title: tab.title };
      }
      const browserClient = await getBrowserClient(transport.wsUrl, signal);
      const targetsRes = await browserClient.send('Target.getTargets', {}, undefined, { signal });
      const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
      const geminiPages = infos.filter((t) => t && t.type === 'page' && isGeminiUrl(t.url));
      const chosen = managedTabs.select(geminiPages, binding, sessionId, transport.wsUrl);
      let targetId = chosen ? String(chosen.targetId) : '';
      const url = chosen ? String(chosen.url || '') : (binding.chatUrl || GEMINI_APP_URL);
      const title = chosen ? String(chosen.title || '') : (binding.title || 'Gemini');
      if (!targetId && binding.chatUrl) {
        const restored = await recoverPage(sessionId, binding, rt, transport, browserClient, signal, { focus: true });
        if (restored) return { focused: true, url: restored.url, title: restored.title };
        const created = await browserClient.send('Target.createTarget', { url: binding.chatUrl }, undefined, { signal });
        targetId = String((created && created.targetId) || '');
      }
      if (!targetId) return { focused: false, reason: 'not_found' };
      await browserClient.send('Target.activateTarget', { targetId }, undefined, { signal });
      managedTabs.focused(targetId, sessionId);
      return { focused: true, url, title };
    },
    async probeBrowserStatus({ signal } = {}) {
      const rt = readRuntimeSettings();
      const candidates = [];
      const primaryUrl = normalizeCdpUrl(rt.cdpUrl);
      if (!rt.cdpUrl && !process.env.LOCALMCP_CDP_URL && DEFAULT_DEDICATED_CDP_URL !== primaryUrl) {
        candidates.push(DEFAULT_DEDICATED_CDP_URL);
      }
      if (primaryUrl.startsWith('http://') || primaryUrl.startsWith('https://')) {
        candidates.push(primaryUrl);
      }
      for (const base of candidates) {
        try {
          const res = await fetchWithTimeout(fetchImpl, `${base}/json/list`, { method: 'GET' }, signal);
          if (!res.ok) continue;
          const rawTabs = await res.json();
          const pages = Array.isArray(rawTabs) ? rawTabs.filter((t) => t && t.type === 'page') : [];
          const geminiTabs = pages.filter((t) => isGeminiUrl(t.url));
          const urlNeedsLogin = pages.some((t) => typeof t.url === 'string' && /accounts\.google\.com/i.test(t.url)) && geminiTabs.length === 0;
          const needsLogin = urlNeedsLogin || (lastObservedNeedsLogin && geminiTabs.length > 0);
          return {
            connected: true,
            status: activeTurns.size > 0 ? 'busy' : (needsLogin ? 'needs_login' : 'connected'),
            mode: 'http',
            cdpUrl: base,
            tabCount: pages.length,
            geminiTabCount: geminiTabs.length,
            needsLogin,
            activeTurnSessionIds: Array.from(activeTurns.keys()),
          };
        } catch (_) { /* try next */ }
      }
      if (sharedBrowserClient && sharedBrowserClient.isOpen()) {
        return {
          connected: true,
          status: activeTurns.size > 0 ? 'busy' : (lastObservedNeedsLogin ? 'needs_login' : 'connected'),
          mode: 'browser-ws',
          cdpUrl: sharedBrowserClient.wsUrl,
          tabCount: 0,
          geminiTabCount: 0,
          needsLogin: lastObservedNeedsLogin,
          activeTurnSessionIds: Array.from(activeTurns.keys()),
        };
      }
      return {
        connected: false,
        status: 'disconnected',
        mode: 'none',
        cdpUrl: rt.cdpUrl || DEFAULT_DEDICATED_CDP_URL,
        tabCount: 0,
        geminiTabCount: 0,
        needsLogin: false,
        activeTurnSessionIds: Array.from(activeTurns.keys()),
      };
    },
    async resolveModel(provider = GEMINI_CDP_PROVIDER_ID, model = GEMINI_CDP_MODEL_ID, _signal, options = {}) {
      const label = parseWebModelLabel(model);
      const account = options?.account || options?.sessionId ? resolveRequestedAccount(options) : undefined;
      const observed = label && provider === GEMINI_CDP_PROVIDER_ID && currentModels(account).find(m => m.label === label);
      const efforts = GEMINI_THINKING_LEVELS.filter(e => Array.isArray(observed?.reasoningEfforts) && observed.reasoningEfforts.includes(e.id))
        .map(e => observed.effortLanguage === 'en' ? { id: e.id, name: e.id[0].toUpperCase() + e.id.slice(1) } : { ...e });
      return {
        ...modelInfo(provider, model || GEMINI_CDP_MODEL_ID, account),
        // Omitting defaultEffort gives DSH its native provider-default row.
        // That choice preserves the bound tab's level, even across sessions.
        ...(efforts.length ? { reasoning: { efforts } } : {}),
        context: { contextWindow: 1000000 },
        defaultMaxTokens: 8192,
      };
    },
    async prepareCall(provider = GEMINI_CDP_PROVIDER_ID, model = GEMINI_CDP_MODEL_ID, signal, options = {}) {
      const check = stepChecks.get(signal);
      const account = check?.account;
      const sameStep = provider === GEMINI_CDP_PROVIDER_ID && check?.model === model && !!check?.reasoningEffort
        && (!options?.sessionId || options.sessionId === check.sid)
        && ((!options?.account && !options?.sessionId) || resolveRequestedAccount(options) === account);
      if (sameStep && check.error) throw Object.assign(new Error(check.error), { submitted: false, code: 'MODEL_SELECTION_UNVERIFIED' });
      const resolved = await this.resolveModel(provider, model, signal,
        account && !options?.sessionId && !options?.account ? { account } : options);
      // A slow step can cross the cache TTL between pre-step and prepareCall.
      // Only use evidence collected for this exact signal, account and model.
      if (sameStep && !resolved.reasoning && check.efforts?.includes(check.reasoningEffort)) {
        resolved.reasoning = { efforts: GEMINI_THINKING_LEVELS.filter(e => check.efforts.includes(e.id)).map(e => ({ ...e })) };
      }
      // AgentLoop validates the latest selection on every step. A tool echo
      // resumes an existing reply with turn.selection, so the new control is
      // deferred until the next send. Never publish it in the model catalog.
      const continuation = sameStep && check.continuationId ? check : undefined;
      if (continuation && !signal.aborted && pendingContinuation(check.sid, account) === check.continuationId
        && !resolved.reasoning?.efforts.some(e => e.id === check.reasoningEffort)) {
        const effort = GEMINI_THINKING_LEVELS.find(e => e.id === check.reasoningEffort);
        resolved.reasoning = { efforts: [{ ...effort }] };
      }
      return {
        model: resolved,
        stream: (streamOptions) => this.stream(streamOptions, continuation),
      };
    },
    async *stream(options, continuation) {
      const signal = options && options.signal;
      const sessionId = options && options.sessionId ? String(options.sessionId) : '';
      const msgs = Array.isArray(options && options.messages) ? options.messages : [];
      const existingActiveTurn = sessionId ? activeTurns.get(sessionId) : null;
      const isContinuation = Boolean(existingActiveTurn && isToolContinuationMessages(msgs, existingActiveTurn));
      if (continuation && (!isContinuation || continuation !== stepChecks.get(signal) || signal.aborted
        || sessionId !== continuation.sid || options.model !== continuation.model
        || pendingContinuation(sessionId, continuation.account) !== continuation.continuationId
        || !msgs.some(m => m?.role === 'tool' && (m.toolCallId || m.source?.callId) === continuation.continuationId))) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'STALE_TOOL_CONTINUATION', retryable: false,
          message: '原网页工具步骤已变化，已停止续读，未发送新消息。' } } };
        return;
      }
      const hasTools = Array.isArray(options && options.tools) && options.tools.length > 0;
      const classification = classifyLlmRequest(options, { isMainRequest, isContinuation });

      if (classification.kind === 'auxiliary') {
        const storedRouting = typeof getAuxiliaryRouting === 'function'
          ? getAuxiliaryRouting()
          : (bindingStore && typeof bindingStore.getMeta === 'function' ? bindingStore.getMeta('auxRouting') : null);
        const auxMode = (storedRouting && typeof storedRouting.mode === 'string') ? storedRouting.mode : 'auto';
        const allowApiRoute = auxMode === 'auto' || auxMode === 'model';
        const allowTabFallback = auxMode === 'tab' || (auxMode === 'auto' && Boolean(auxiliaryTabFallback));

        if (allowApiRoute && typeof routeAuxiliary === 'function') {
          try {
            const routedStream = await routeAuxiliary(options, classification, storedRouting || { mode: 'auto' });
            if (routedStream && typeof routedStream[Symbol.asyncIterator] === 'function') {
              yield* routedStream;
              return;
            }
          } catch (_) { /* fall through */ }
        }

        if (classification.purpose && /title/i.test(classification.purpose)) {
          const title = synthesizeLocalSessionTitle(msgs);
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: title };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: title } };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }

        if (allowTabFallback) {
          yield* runEphemeralTabAuxiliary(options, msgs, signal);
          return;
        }

        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'provider_error',
              message: '未检测到可用的其他 API 模型。为避免干扰当前 Gemini 网页对话，已跳过后台辅助请求。',
            },
          },
        };
        return;
      }

      if (!isContinuation && !hasTools && activeTurns.has(sessionId)) {
        const existingTurn = activeTurns.get(sessionId);
        if (existingTurn && !(existingTurn.signal && existingTurn.signal.aborted)) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'provider_error',
                message: 'Gemini Web 正在回复，已拦截并发的无工具后台请求，以免中断当前对话。',
              },
            },
          };
          return;
        }
      }

      let turn = null;
      let ownsTurnForCleanup = true;
      let releaseStartLock = null;
      let nextBlockIndex = 0;
      let reasoningBlockOpen = false;
      let reasoningBlockIndex = -1;
      let stepThoughtsBuffer = '';
      let textBlockOpen = false;
      let textBlockIndex = -1;
      let reply = createReplyText(isContinuation ? existingActiveTurn.lastText : '');

      function* closeTextBlock() {
        if (!textBlockOpen) return;
        const { delta, text } = reply.finish();
        if (delta) yield { type: 'text-delta', index: textBlockIndex, text: delta };
        textBlockOpen = false;
        yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text } };
      }

      try {
        if (isContinuation) {
          turn = existingActiveTurn;
          if (turn.disposed) {
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: 'Turn disposed.', code: 'ABORTED' } },
            };
            return;
          }
          turn.continuationId = undefined;
          turn.signal = signal;
          // Tool approval/execution may legitimately take longer than one
          // response window; a continuation starts a fresh inactivity budget.
          turn.wait = startReplyWait(turn.waitPolicy, true);
          if (turn.phase === 'tools') journal.advance(turn, 'generating');
          const { active: newActiveInj, passive: newPassiveInj } = extractMidTurnInjections(
            msgs,
            turn.lastObservedMsgCount,
            turn.seenInjectionHashes,
            turn.seenInjectionIds,
            resolveAttachmentPath,
          );
          turn.lastObservedMsgCount = msgs.length;
          if (newActiveInj.length > 0) {
            turn.pendingInjections.push(...newActiveInj);
          }
          if (newPassiveInj.length > 0 && sessionId) {
            const prevPassive = pendingSessionInjections.get(sessionId) || [];
            pendingSessionInjections.set(sessionId, [...prevPassive, ...newPassiveInj].slice(-MAX_PASSIVE_SESSION_INJECTIONS));
          }
          const isOpen = turn.client && typeof turn.client.isOpen === 'function' ? turn.client.isOpen() : true;
          if (!isOpen && !turn.disposed && (Number(turn.reconnectCount) || 0) < MAX_TURN_RECONNECTS) {
            turn.reconnectCount = (Number(turn.reconnectCount) || 0) + 1;
            await reattachExistingTurnTarget(turn, signal).catch(() => false);
          }
        } else {
          while (sessionStartLocks.has(sessionId)) {
            try { await sessionStartLocks.get(sessionId); } catch (_) { /* ignore */ }
            if (signal && signal.aborted) {
              yield {
                type: 'finish',
                reason: {
                  kind: 'aborted',
                  failure: {
                    message: 'Aborted while waiting for session start lock.',
                    code: 'ABORTED',
                  },
                },
              };
              return;
            }
          }
          let resolveLock;
          const lockPromise = new Promise((r) => { resolveLock = r; });
          sessionStartLocks.set(sessionId, lockPromise);
          releaseStartLock = () => {
            if (sessionStartLocks.get(sessionId) === lockPromise) {
              sessionStartLocks.delete(sessionId);
            }
            resolveLock();
          };

          if (sessionId && activeTurns.has(sessionId)) throw new Error('当前会话仍有未完成的回复。');

          let sessionAlias = '';
          let sessionMeta = null;
          if (sessionId && typeof ensureSessionExposed === 'function') {
            try {
              const res = ensureSessionExposed(sessionId);
              if (res && typeof res.alias === 'string') sessionAlias = res.alias;
              if (res && typeof res === 'object') sessionMeta = res;
            } catch (_) { /* non-fatal */ }
          }

          // A manual pull may already have appended its batch and still be flushing it.
          // Do not take a stale binding snapshot while its ledger commit is pending.
          if (sessionSyncLocks.has(sessionId)) await sessionSyncLocks.get(sessionId);
          const rt = readRuntimeSettings();
          let binding = sessionId ? bindingStore.get(sessionId) : null;
          const queuedPassive = sessionId && pendingSessionInjections.has(sessionId)
            ? pendingSessionInjections.get(sessionId)
            : [];
          if (binding?.pendingDelivery) throw new Error('上次投递结果未确认，请先核对网页。');
          if (binding?.chatUrl && !isGeminiChatUrl(binding.chatUrl)) throw new Error('原绑定没有有效的网页对话标识，请检查后重新绑定。');

          if (activeDiscoveryPromise) await activeDiscoveryPromise;
          if (modelProbes.has(sessionId)) await modelProbes.get(sessionId).catch(() => {});
          const retryTab = takeFirstTab(sessionId, binding, rt);
          const targetHandle = await acquireTargetSession(binding, signal, { retryTab, sid: sessionId });
          const { tab, client, cdpSessionId } = targetHandle;
          turn = {
            sessionId,
            sessionAlias,
            signal,
            hasTools,
            binding,
            targetHandle,
            tab,
            client,
            cdpSessionId,
            baselineCount: 0,
            baselineResponseIds: [],
            baselineTextHeads: [],
            baselineThoughtHeads: [],
            baselineUserCount: 0,
            lastText: '',
            emittedThoughts: '',
            lastThoughts: '',
            lastContainerId: '',
            latestHref: tab.url,
            latestTitle: tab.title,
            expectedChatId: (binding && binding.chatUrl) ? extractGeminiChatId(binding.chatUrl) : null,
            wait: null,
            waitPolicy: rt.waitPolicy,
            onConnectorStatus: status => recordConnector(rt, turn.latestHref || tab.url, status),
            systemHash: binding?.lastSystemHash || '',
            runningTools: 0,
            pendingToolCalls: [],
            emittedToolCallIds: new Set(),
            lastObservedMsgCount: msgs.length,
            seenInjectionHashes: new Set(),
            seenInjectionIds: new Set(msgs.map(m => m.id).filter(Boolean)),
            pendingInjections: [],
            pendingImages: [],
            imageCalls: new Set(),
            injectionDrainCount: 0,
            drainedSubTurns: [],
            wakeResolvers: [],
            hadToolCalls: false,
            awaitingPostToolText: false,
            stoppedWaiting: false,
            disposed: false,
            reconnectCount: 0,
          };
          if (sessionId) activeTurns.set(sessionId, turn);

          const readyDeadline = Date.now() + Math.max(readyTimeoutMs, 60000);
          let readyState = null;
          let createdDoc, tracked;
          let settledHistoryChecks = 0;
          let prevHistCount = -1;
          while (Date.now() < readyDeadline) {
            if (turn.disposed || (signal && signal.aborted)) break;
            readyState = await readReadyProbe(targetHandle, { binding, signal, wake: !turn.triedResume });
            if (readyState?.resumedTab) turn.triedResume = true;
            // The sidebar can become interactive before the composer. Arm the
            // observer on the first expected document, never on a later return.
            if (targetHandle.created && createdDoc === undefined && Number.isFinite(readyState?.documentId)
                && (binding?.chatUrl ? readyState.href === binding.chatUrl : isGeminiBlankAppUrl(readyState.href))) {
              createdDoc = readyState.documentId;
              tracked = await managedTabs.observe(sessionId, targetHandle, readyState, binding, { signal });
            }
            if (readyState && readyState.ready && !readyState.busy) {
              lastObservedNeedsLogin = false;
              if (!targetHandle.openedExistingChat) break;
              const docDone = !readyState.readyState || readyState.readyState === 'complete';
              const curCount = Number(readyState.responseCount) || 0;
              if (docDone && curCount === prevHistCount && (curCount > 0 || settledHistoryChecks >= 2)) {
                break;
              }
              settledHistoryChecks = curCount === prevHistCount ? (settledHistoryChecks + 1) : 0;
              prevHistCount = curCount;
            } else if (readyState && readyState.needsLogin) {
              lastObservedNeedsLogin = true;
            }
            await sleep(pollIntervalMs, signal);
          }

          if (!targetHandle.created && readyState && !turn.disposed) {
            tracked = await managedTabs.observe(sessionId, targetHandle, readyState, binding, { signal });
          }
          if (turn.disposed || (signal && signal.aborted)) {
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: turn.disposed ? 'Turn disposed.' : 'Aborted before sending prompt.', code: 'ABORTED' } },
            };
            return;
          }
          if (!readyState || !readyState.ready) {
            if (readyState && readyState.needsLogin) {
              lastObservedNeedsLogin = true;
              throw new Error('Chrome 中的 Gemini 页面尚未登录 Google 账号，请先在 Chrome 登录 https://gemini.google.com 后重试。');
            }
            throw new Error('Gemini 网页输入框未就绪（请确认已在 Chrome 中登录 https://gemini.google.com）。');
          }
          if (readyState.busy) {
            throw new Error('对应的 Gemini 网页标签页正在生成回复，请等待完成后重试。');
          }
          if (createdDoc !== undefined && (readyState.tabTaken || (!binding?.chatUrl && readyState.documentId !== createdDoc))) {
            throw new Error('新打开的 Gemini 标签页在加载时已变化，消息未发送。请重试。');
          }

          turn.latestHref = readyState.href || tab.url;
          turn.latestTitle = readyState.title || tab.title;

          // Pre-send URL lock & cross-session uniqueness guard:
          // Never send a message into a tab that navigated to another chat or belongs to another DSH session.
          const readyChatId = extractGeminiChatId(turn.latestHref);
          if (turn.expectedChatId && (readyChatId !== turn.expectedChatId || !matchesGeminiAccount(turn.latestHref, binding.chatUrl))) {
            throw new Error(
              `检测到目标 Gemini 标签页当前位于其他对话（${turn.latestHref || '未知页面'}），而非本会话绑定的对话（${binding && binding.chatUrl ? binding.chatUrl : turn.expectedChatId}）。已拒绝发送以防止跨对话串线，请切回原对话或点击「新开网页对话」后重试。`,
            );
          }
          if (!turn.expectedChatId && readyChatId) {
            const existingOwner = findBindingOwnerByChatId(bindingStore, readyChatId, sessionId);
            if (existingOwner) {
              throw new Error(
                `检测到当前 Gemini 网页对话（${turn.latestHref}）已被另一个 DSH 会话（${existingOwner.alias || existingOwner.sessionId}）绑定，已拒绝发送以防止跨对话串线。`,
              );
            }
            throw new Error('新标签页已离开空白对话，未发送消息。');
          }

          if (readyState.hasDraft || readyState.editing) {
            throw new Error('网页存在未发送草稿或正在编辑，已暂停发送。' + (binding?.chatUrl ? '可点「打开对话」查看选中的标签页。' : ''));
          }
          const retry = targetHandle.reusedFirstTab;
          if (retry && (retry.href !== readyState.href || retry.documentId !== readyState.documentId
              || readyState.tabTaken !== false || readyState.userQueryCount !== 0 || readyState.responseCount !== 0 || readyState.needsLogin)) {
            throw new Error('上次预留的 Gemini 空白页已变化，未发送消息。再次重试会新开标签页。');
          }
          turn.selection = { model: options?.model, reasoningEffort: options?.reasoningEffort };
          const firstSend = !binding?.chatUrl && !binding?.tabId;
          // Preflight can reopen a reclaimed conversation and release its CDP
          // handle before stream() starts. The document can still be loading.
          const documentAge = Date.now() - readyState.documentId;
          const startingUp = firstSend || targetHandle.openedExistingChat || (documentAge >= 0 && documentAge < readyTimeoutMs);
          try {
            turn.verifiedSelection = await applySelection(turn, turn.selection, turn.expectedChatId, signal, readyState, startingUp);
          } catch (error) {
            if (firstSend && tracked && error?.submitted === false && ['loading_timeout', 'unverified'].includes(error.status)) {
              rememberFirstTab(turn, readyState, rt);
            }
            throw error;
          }
          if (!parseWebModelLabel(options?.model) && discoveredWebModels.length === 0) {
            await probeModelMenuOnPage(client, cdpSessionId, signal, { page: readyState });
          }
          // Check the full history *after* model selection: a rerender can
          // change old replies without changing the last container or count.
          if (binding?.chatUrl && onWebTurnsPulled) {
            const check = await coordinator.sync(sessionId, { mode: 'before_send', target: targetHandle, signal });
            if (check.status === 'tab_unresponsive') {
              throw Object.assign(new Error(check.message), { code: 'CDP_EVALUATE_TIMEOUT', submitted: false });
            }
            if (!['in_sync', 'dsh_ahead'].includes(check.status)) throw new Error(check.message || '同步尚未完成，已暂停发送。');
            // Preflight may just have proved delivery of a previously uncertain prompt.
            const settled = bindingStore.get(sessionId);
            if (settled?.chatUrl !== binding.chatUrl || settled.pendingDelivery) throw new Error('投递状态或绑定已变化，请核对后重试。');
            turn.binding = binding = settled;
          }
          turn.hostTurn = captureHostTurn?.(sessionId);
          if (useDeliveryRoutes && sessionId) turn.toolRoute = crypto.randomBytes(12).toString('hex');
          const outbound = buildGeminiOutboundPrompt({
            messages: msgs, system: options?.system, binding, sessionId, sessionAlias, sessionMeta,
            toolRoute: turn.toolRoute,
            mcpMentionName: rt.mcpMentionName, queuedPassiveInjections: queuedPassive, resolveAttachmentPath,
          });
          const { promptText, mentionName, outboundImages, systemHash, contextReceipt, retryId, retryImages, supplement } = followups.attach(sessionId, binding, outbound);
          turn.contextReceipt = contextReceipt;
          turn.systemHash = systemHash;
          turn.mentionName = mentionName;

          // Model switches can re-render the page. Do not silently accept a new tail.
          const preSendBaseline = await evalJson(client, buildReadyAndBaselineScript(), cdpSessionId);
          if (!preSendBaseline?.ready || preSendBaseline.busy || preSendBaseline.hasDraft || preSendBaseline.editing || turn.disposed
            || (preSendBaseline.tabTaken && !readyState.tabTaken)
            || (startingUp && (preSendBaseline.href !== readyState.href || preSendBaseline.documentId !== readyState.documentId))
            || extractGeminiChatId(preSendBaseline.href) !== turn.expectedChatId
            || (binding?.chatUrl && !matchesGeminiAccount(preSendBaseline.href, binding.chatUrl))
            || preSendBaseline.lastUserId !== readyState.lastUserId || preSendBaseline.responseCount !== readyState.responseCount
            || preSendBaseline.userQueryCount !== readyState.userQueryCount || preSendBaseline.lastUserText !== readyState.lastUserText) {
            if (!turn.disposed && binding?.chatUrl && onWebTurnsPulled) coordinator.holdAfterAdmission(sessionId, binding.chatUrl);
            throw new Error('发送前网页内容或标签页状态已变化，请核对后重试。');
          }
          resetTurnStreamingState(turn, preSendBaseline);

          try {
            await submitBoundPrompt(turn, preSendBaseline, journal, {
              promptText, images: outboundImages, retryImages, supplement, pollIntervalMs, mentionTimeoutMs,
            });
            followups.attempted(sessionId, retryId, true);
          } catch (error) {
            followups.attempted(sessionId, retryId, false, turn.deliveryId);
            throw error;
          }
          if (sessionId) pendingSessionInjections.delete(sessionId);
          turn.wait = startReplyWait(turn.waitPolicy);
          // Hold sessionStartLocks until after insertAndSendToComposer finishes so concurrent starts cannot interleave typing.
          if (releaseStartLock) {
            releaseStartLock();
            releaseStartLock = null;
          }
        }

        let consecutiveEvalErrors = 0;
        let completedNormally = false;
        while (true) {
          if (turn.disposed || turn.stoppedWaiting) {
            if (reasoningBlockOpen) {
              yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
              reasoningBlockOpen = false;
            }
            yield* closeTextBlock();
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: turn.stoppedWaiting ? '已停止等待，Gemini 网页仍可继续生成。' : 'Turn disposed.', code: 'ABORTED' } },
            };
            return;
          }
          if (signal && signal.aborted) {
            if (turn.expectedChatId && turn.phase !== 'sending') {
              await evalJson(turn.client, buildClickStopScript(turn.expectedChatId), turn.cdpSessionId).catch(() => {});
            }
            if (reasoningBlockOpen) {
              yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
              reasoningBlockOpen = false;
            }
            yield* closeTextBlock();
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: 'Aborted by user.', code: 'ABORTED' } },
            };
            return;
          }

          if (turn.pendingToolCalls.length > 0) {
            turn.wait = null;
            if (turn.phase === 'generating') journal.advance(turn, 'tools');
            if (reasoningBlockOpen) {
              yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
              reasoningBlockOpen = false;
              stepThoughtsBuffer = '';
            }
            yield* closeTextBlock();
            const batch = turn.pendingToolCalls.splice(0, turn.pendingToolCalls.length);
            turn.hadToolCalls = true;
            turn.awaitingPostToolText = true;
            for (const tc of batch) {
              if (turn.emittedToolCallIds) turn.emittedToolCallIds.add(tc.callId);
              if (turn.bridgeCalls?.get(tc.callId)?.finishedAt) turn.bridgeCalls.delete(tc.callId);
              const idx = nextBlockIndex++;
              yield { type: 'block-start', index: idx, blockType: 'tool-call' };
              yield {
                type: 'tool-call-delta',
                index: idx,
                id: tc.callId,
                name: tc.name,
                argumentsDelta: tc.argumentsJson,
              };
              yield {
                type: 'block-end',
                index: idx,
                block: { type: 'tool-call', id: tc.callId, name: tc.name, arguments: tc.argumentsJson },
              };
            }
            turn.continuationId = batch[0].callId;
            ownsTurnForCleanup = false;
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }

          const wait = turn.wait;
          const interval = computeNextPollIntervalMs({ stage: wait.stage, hasCandidate: !!wait.firstFrame,
            stableSince: turn.pendingImages.length ? wait.imageIdleSince : wait.stableSince,
            stableMs: wait.policy.stableMs, hasPendingImages: turn.pendingImages.length > 0,
            lastProgressAt: wait.lastProgressAt, deadline: wait.deadline, now: Date.now() }, { pollIntervalMs });
          await waitTurnTick(turn, interval, signal);
          if (turn.disposed || turn.stoppedWaiting || signal?.aborted || turn.pendingToolCalls.length) continue;

          const checking = beginPoll(turn.wait);
          let snap;
          try {
            snap = await turn.reader.read(turn.client, turn.cdpSessionId, { finalRead: checking || turn.wait.fullRead });
            consecutiveEvalErrors = 0;
          } catch (evalErr) {
            discardFrame(turn.wait);
            if (turn.disposed || turn.stoppedWaiting || signal?.aborted || turn.pendingToolCalls.length) {
              continue;
            }
            consecutiveEvalErrors += 1;
            if (evalErr?.code === 'CDP_EVALUATE_TIMEOUT') {
              // The question may already be delivered. Only resume reading
              // this turn, never restart the send on another target.
              if (turn.triedResume || !await resumeBoundTab(turn, turn.binding, signal)) throw evalErr;
              turn.triedResume = true;
              continue;
            }
            const clientOpen = turn.client && typeof turn.client.isOpen === 'function' ? turn.client.isOpen() : true;
            if (!clientOpen || isCdpDisconnectError(evalErr)) {
              const reconnectCount = Number(turn.reconnectCount) || 0;
              if (reconnectCount < MAX_TURN_RECONNECTS) {
                turn.reconnectCount = reconnectCount + 1;
                await sleep(Math.min(300, pollIntervalMs), signal);
                const reattached = await reattachExistingTurnTarget(turn, signal).catch(() => false);
                if (reattached) {
                  consecutiveEvalErrors = 0;
                  continue;
                }
              }
              throw evalErr;
            }
            if (consecutiveEvalErrors >= 3) {
              throw evalErr;
            }
            continue;
          }
          if (turn.disposed || turn.stoppedWaiting || signal?.aborted || turn.pendingToolCalls.length) continue;
          if (!snap) {
            discardFrame(turn.wait);
            if (checking) break;
            continue;
          }
          // Mid-turn tab navigation circuit breaker:
          // If the user switched the monitored Chrome tab to another Gemini chat (or a chat owned by
          // another DSH session) while this turn was waiting, immediately abort without reading that
          // chat's DOM, without clicking Stop on the page, and without overwriting this session's binding.
          if (snap.href) {
            const snapChatId = extractGeminiChatId(snap.href);
            let navigatedAway = false;
            let conflictOwner = null;
            if (turn.expectedChatId) {
              if (snapChatId !== turn.expectedChatId || !matchesGeminiAccount(snap.href, turn.binding?.chatUrl || turn.latestHref)) {
                navigatedAway = true;
              }
            } else if (snapChatId) {
              conflictOwner = findBindingOwnerByChatId(bindingStore, snapChatId, sessionId);
              if (conflictOwner) {
                navigatedAway = true;
              }
            }
            if (navigatedAway) {
              if (reasoningBlockOpen) {
                yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
                reasoningBlockOpen = false;
              }
              yield* closeTextBlock();
              const ownerHint = conflictOwner ? `（属于会话 ${conflictOwner.alias || conflictOwner.sessionId}）` : '';
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: 'CDP_TAB_NAVIGATED',
                    message: `检测到监听中的 Gemini 网页标签页已切换至其他对话（${snap.href}${ownerHint}），已立即中止读取并保留原会话绑定，避免串入其他对话内容。请切回原对话后重试。`,
                    retryable: false,
                  },
                },
              };
              return;
            }
          }
          if (snap.href) turn.latestHref = snap.href;
          if (snap.title) turn.latestTitle = snap.title;
          if (snap.pageError && !snap.terminal && !turn.lastText && !turn.hadToolCalls && !snap.busy) {
            throw new Error(`Gemini 网页端返回错误提示：${snap.pageError}`);
          }
          if (snap.editing) throw new Error('网页正在修改历史提问，已暂停接收。');
          if (!journal.observe(turn, snap)) {
            discardFrame(turn.wait);
            if (checking) break;
            continue;
          }
          if (snap.terminal === 'stopped' || snap.terminal === 'failed') {
            turn.webStopped = snap.terminal === 'stopped';
            throw new Error(turn.webStopped ? '网页已停止生成，请核对该轮记录。' : 'Gemini 网页生成失败，请核对该轮记录。');
          }
          if (snap.hasNew && snap.containerId) turn.lastContainerId = String(snap.containerId).trim();

          const nextThoughts = typeof snap.thoughts === 'string' ? snap.thoughts : '';
          const thinking = Boolean(nextThoughts && nextThoughts !== turn.lastThoughts && !textBlockOpen);
          const frame = observeReply(turn.wait, snap, { lastText: turn.lastText, afterTool: turn.awaitingPostToolText, thinking, checking });
          if (thinking) {
            const thoughtDelta = computeStreamingTextDelta(turn.emittedThoughts, nextThoughts);
            if (thoughtDelta) {
              if (!reasoningBlockOpen) {
                reasoningBlockOpen = true;
                reasoningBlockIndex = nextBlockIndex++;
                stepThoughtsBuffer = '';
                yield { type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' };
              }
              turn.emittedThoughts += thoughtDelta;
              stepThoughtsBuffer += thoughtDelta;
              yield { type: 'reasoning-delta', index: reasoningBlockIndex, text: thoughtDelta };
            }
            turn.lastThoughts = nextThoughts;
          }

          const nextText = frame.text;
          const wantsImages = turn.pendingImages.length > 0;
          if (wantsImages && !snap.busy && snap.hasDraft) {
            throw Object.assign(new Error('网页存在未发送草稿，已暂停补发图片。'), { code: 'DRAFT_EXISTS', submitted: false });
          }
          const imageReady = wantsImages && imageDrainReady(turn, snap, frame, thinking);
          if (checking && Date.now() >= wait.deadline && (wantsImages && !imageReady || turn.runningTools)
            && !turn.wait.firstFrame && !frame.changed && !snap.busy && !thinking) break;
          if (frame.changed) {
            turn.awaitingPostToolText = false;
            turn.lastText = nextText;
            const delta = reply.observe(nextText);
            if (delta) {
              if (reasoningBlockOpen) {
                yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
                reasoningBlockOpen = false;
                stepThoughtsBuffer = '';
              }
              if (!textBlockOpen) {
                textBlockOpen = true;
                textBlockIndex = nextBlockIndex++;
                yield { type: 'block-start', index: textBlockIndex, blockType: 'text' };
              }
              yield { type: 'text-delta', index: textBlockIndex, text: delta };
            }
          } else if (frame.settled || frame.expired || imageReady) {
            if ((wantsImages && !imageReady) || turn.runningTools) {
              if (frame.expired) break;
              if (turn.runningTools) wait.stableSince = null;
              continue;
            }
            if (imageReady || (!wantsImages && (frame.settled || (turn.awaitingPostToolText && snap.hasNew && !snap.recycledText)))) {
              const hasQueuedInjections = Boolean(turn.pendingInjections && turn.pendingInjections.length > 0);
              const hasQueuedImages = Boolean(turn.pendingImages && turn.pendingImages.length > 0);
              if (hasQueuedInjections || hasQueuedImages) {
                if (turn.injectionDrainCount >= MAX_INJECTION_DRAIN_COUNT) throw new Error('本轮补发次数已达上限，仍有未处理内容。');
                // Keep this batch until the web page acknowledges the new query.
                let nextBaseline = null;
                try {
                  nextBaseline = await evalJson(turn.client, buildReadyAndBaselineScript(), turn.cdpSessionId);
                } catch (drainErr) {
                  if (
                    !turn.disposed &&
                    !(signal && signal.aborted) &&
                    isCdpDisconnectError(drainErr) &&
                    (Number(turn.reconnectCount) || 0) < MAX_TURN_RECONNECTS
                  ) {
                    turn.reconnectCount = (Number(turn.reconnectCount) || 0) + 1;
                    const reattached = await reattachExistingTurnTarget(turn, signal).catch(() => false);
                    if (reattached) {
                      nextBaseline = await evalJson(turn.client, buildReadyAndBaselineScript(), turn.cdpSessionId).catch(() => null);
                    } else {
                      throw drainErr;
                    }
                  } else {
                    throw drainErr;
                  }
                }
                if (turn.disposed || turn.stoppedWaiting || signal?.aborted || turn.pendingToolCalls.length) continue;
                if (!sameFollowupTarget(turn, nextBaseline) || nextBaseline.hasDraft || nextBaseline.editing) {
                  throw new Error('补发前会话状态已改变，已暂停。');
                }
                if (nextBaseline.busy) {
                  discardFrame(turn.wait);
                  continue;
                }
                if (!nextBaseline.ready) throw new Error('网页输入框尚未就绪，已暂停补发。');
                if (!turn.runningTools) {
                  turn.verifiedSelection = await applySelection(turn, turn.selection, turn.expectedChatId, signal, nextBaseline);
                  if (turn.disposed || turn.stoppedWaiting || signal?.aborted || turn.pendingToolCalls.length || turn.runningTools) continue;
                  const queuedBatch = turn.pendingInjections.slice();
                  const queuedImages = turn.pendingImages.slice();
                  const passiveBatch = sessionId && pendingSessionInjections.has(sessionId)
                    ? pendingSessionInjections.get(sessionId)
                    : [];
                  const { promptText: injectionText, contextReceipt } = buildFollowupEnvelope(turn.contextReceipt, [...passiveBatch, ...queuedBatch]);
                  const userImages = queuedBatch.filter(item => item.isHumanUser).flatMap(item => item.images || []);
                  if (injectionText || queuedImages.length > 0 || userImages.length > 0) {
                    if (reasoningBlockOpen) {
                      yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
                      reasoningBlockOpen = false;
                      stepThoughtsBuffer = '';
                    }
                    yield* closeTextBlock();
                    if (turn.disposed || turn.stoppedWaiting || signal?.aborted || turn.pendingToolCalls.length || turn.runningTools) continue;
                    reply = createReplyText();
                    if (!turn.lastText && imageReady) anchorEmptyToolTurn(turn);
                    else turn.drainedSubTurns.push({
                      origin: 'dsh',
                      userHash: turn.webUserHash,
                      userMessageId: turn.contextReceipt.targetMessageIds.at(-1),
                      assistantText: turn.lastText,
                      webTurnIdx: turn.baselineUserCount,
                      containerId: turn.lastContainerId || turn.ackUserId,
                      deliveryId: turn.deliveryId,
                    });
                    turn.previousDelivery = bindingStore.get(sessionId)?.pendingDelivery;
                    resetTurnStreamingState(turn, nextBaseline);
                    turn.injectionDrainCount += 1;
                    turn.contextReceipt = contextReceipt;
                    let promptText = injectionText;
                    if (turn.toolRoute) {
                      turn.toolRoute = crypto.randomBytes(12).toString('hex');
                      const hint = toolRouteHint(turn.sessionAlias || sessionId, turn.toolRoute);
                      promptText = [`<dsh-bind>${hint}</dsh-bind>`, injectionText].filter(Boolean).join('\n\n');
                    }
                    await submitBoundPrompt(turn, nextBaseline, journal, {
                      promptText, images: userImages, toolImages: queuedImages, followup: true, pollIntervalMs, mentionTimeoutMs,
                    });
                    turn.previousDelivery = null;
                    turn.pendingInjections.splice(0, queuedBatch.length);
                    turn.pendingImages.splice(0, queuedImages.length);
                    if (sessionId) pendingSessionInjections.delete(sessionId);
                    turn.wait = startReplyWait(turn.waitPolicy);
                    continue;
                  }
                }
              }
            }
            completedNormally = frame.settled;
            break;
          }
        }

        turn.wait = null;
        if (!completedNormally) {
          turn.timedOut = true;
          if (reasoningBlockOpen) {
            yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
            reasoningBlockOpen = false;
          }
          yield* closeTextBlock();
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: canRecoverReply(bindingStore.get(sessionId)) ? '等待 Gemini 回复超时，网页已保留。稍后可在会话面板找回回复。' : '等待 Gemini 回复超时，网页已保留。请先核对原提问，勿重复发送。',
                code: 'CDP_TIMEOUT',
                retryable: false,
              },
            },
          };
          return;
        }

        const finalText = turn.lastText;
        if (!finalText) {
          throw new Error('等待 Gemini 网页端回复超时，未捕获到新回复内容。');
        }

        if (reasoningBlockOpen) {
          yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
          reasoningBlockOpen = false;
        }
        yield* closeTextBlock();

        if (sessionId) {
          const nextChatUrl = bindingStore.get(sessionId)?.chatUrl;
          if (!turn.expectedChatId || extractGeminiChatId(nextChatUrl) !== turn.expectedChatId) throw new Error('会话绑定已变化。');
          const syncableList = collectSyncableMessages(msgs);
          const syncedCount = syncableList.length + (finalText ? 1 : 0);
          const dshPairCount = typeof getDshConversationTurns === 'function'
            ? ((await Promise.resolve(getDshConversationTurns(sessionId)).catch(() => [])) || []).length + (finalText ? 1 : 0)
            : Math.ceil(syncedCount / 2);
          journal.finish(turn, {
            previousAssistantId: msgs.findLast(m => m.role === 'assistant')?.id,
            // A tool continuation may only occupy the last block. Never
            // accept a discarded preview as evidence for the final message.
            streamedTexts: reply.text ? [reply.text] : [],
            binding: turn.binding,
            chatUrl: nextChatUrl,
            tabId: turn.tab.id,
            title: turn.latestTitle,
            alias: turn.sessionAlias || (turn.binding && turn.binding.alias) || '',
            systemHash: turn.systemHash,
            finalText: finalText || '',
            webTurnIdx: turn.baselineUserCount,
            containerId: turn.lastContainerId || turn.ackUserId || '',
            extraEntries: turn.drainedSubTurns || [],
            dshPairCount,
            syncedCount,
          });
        }

        yield { type: 'finish', reason: { kind: 'stop' } };
      } catch (err) {
        if (err?.code === 'CDP_EVALUATE_TIMEOUT' && sessionId && !bindingStore.get(sessionId)?.pendingDelivery) {
          setSyncState(sessionId, 'tab_unresponsive', err.message);
        }
        if (err?.code === 'WEB_TURN_CHANGED' && turn?.binding?.chatUrl && onWebTurnsPulled) {
          coordinator.holdAfterAdmission(sessionId, turn.binding.chatUrl);
        }
        if (sharedBrowserClient && !sharedBrowserClient.isOpen()) {
          sharedBrowserClient = null;
        }
        if (reasoningBlockOpen) {
          yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
        }
        yield* closeTextBlock();
        if ((turn && turn.disposed) || (signal && signal.aborted)) {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: {
                message: (turn && turn.disposed) ? 'Turn disposed.' : 'Aborted.',
                code: 'ABORTED',
              },
            },
          };
          return;
        }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: (err && err.message) || String(err),
              code: err?.code || 'CDP_ERROR',
              ...(err?.submitted === false || ['SUBMIT_UNCONFIRMED', 'CDP_EVALUATE_TIMEOUT'].includes(err?.code) ? { retryable: false } : {}),
            },
          },
        };
      } finally {
        if (releaseStartLock) {
          releaseStartLock();
          releaseStartLock = null;
        }
        if (ownsTurnForCleanup && turn) {
          try {
            if (!turn.disposed && !signal?.aborted && !turn.stoppedWaiting && (turn.pendingImages.length || turn.pendingInjections.length)) {
              followups.retain(turn, bindingStore.get(sessionId));
            }
            journal.interrupt(turn);
          } finally {
            if (sessionId && activeTurns.get(sessionId) === turn) {
              await disposeActiveTurn(sessionId, { clearReplay: true, external: false });
            } else if (turn.targetHandle) {
              await turn.reader?.dispose(turn.client, turn.cdpSessionId);
              try { await turn.targetHandle.release(); } catch (_) { /* ignore */ }
            }
          }
        }
      }
    },
  };

  return adapter;
}
