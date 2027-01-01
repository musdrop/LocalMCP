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
import { createHistoryPort, readReadyProbe } from './cdp/history.js';
import { recoverBoundPage } from './cdp/tab-recovery.js';
import { createTabManager, FIRST_TAB_TTL_MS, tabSettings } from './cdp/managed-tabs.js';
import { GEMINI_THINKING_LEVELS } from './cdp/dom-selectors.js';
import { openModelProbe, syncModelPicker } from './cdp/model-picker.js';
import { createSyncCoordinator } from './sync/coordinator.js';
import { createSessionState } from './sync/session-state.js';
import { createDeliveryJournal } from './sync/delivery.js';
import { createDetachedMonitor } from './sync/detached.js';
import { createTurnSender, createWebTurn } from './llm/send-turn.js';
import { createReplyReceiver } from './llm/receive-reply.js';
import { createReplyText } from './llm/reply-text.js';
import { createFollowupQueue } from './llm/followups.js';
import { DEFAULT_POLL_INTERVAL_MS } from './llm/response-poll.js';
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
  buildGeminiOutboundPrompt,
  escapeXmlTagContent,
  extractMidTurnInjections,
  formatImageDeliveryManifest,
  formatQueuedInjectionsPrompt,
  isPassiveSnapshotInjection,
  isSyntheticSystemUserMessage,
  isToolContinuationMessages,
  stripDshPromptWrappers,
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
  streamAuxiliary,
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
const MAX_PASSIVE_SESSION_INJECTIONS = 4;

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
  onBindingRemoved = null,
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
  const turnBusy = sid => activeTurns.has(sid) || sessionStartLocks.has(sid);
  const sessionBusy = sid => turnBusy(sid) || sessionSyncLocks.has(sid);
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
    if (!turn) return;
    turn.disposed = true;
    try {
      if (external) journal.interrupt(turn);
      if (detached.ensure(sid)) {
        // A bridge invocation may have arrived after the last native batch.
        // Already emitted cards contribute liveness but never a second row.
        for (const [echoId, meta] of turn.bridgeCalls || []) {
          if (!meta.deliveryId || meta.deliveryId === turn.deliveryId) detached.tool(sid, meta, turn.emittedToolCallIds.has(echoId));
        }
      }
      managedTabs.finish(sid, turn.tab?.id);
    } finally {
      for (const fn of turn.wakeResolvers.splice(0)) {
        try { fn(); } catch (_) { /* ignore */ }
      }
      await releaseTarget(turn);
    }
  }

  async function releaseTarget(turn) {
    // Claim the handle before any await. The stream's finally block may run
    // concurrently with an external dispose while the page reader is closing.
    const handle = turn.targetHandle;
    turn.targetHandle = null;
    try {
      await turn.reader?.dispose(turn.client, turn.cdpSessionId);
    } finally {
      try { await handle?.release(); } catch { /* tab may already be closed */ }
    }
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
    // A response already in flight on the shared browser socket can arrive
    // after the target was detached and its session ID reused.
    const report = result => {
      if (target.sessionId && !target.disposed && !signal?.aborted) onSelectionResult?.(target.sessionId, selection, result);
    };
    try {
      const { verified } = await checkPicker(target.client, target.cdpSessionId, {
        modelLabel, reasoningEffort: selection?.reasoningEffort, expectedChatId, signal,
        page, startupPage: startingUp ? page : undefined, startupTimeoutMs: startingUp ? readyTimeoutMs : 0,
        allowMenuRecovery: Boolean(target.sessionId && target.tab?.id && target.tab.id === target.binding?.tabId),
        onWaiting: () => report({ status: 'checking' }),
        temporary: !target.sessionId, pageUrl: target.latestHref || target.tab?.url,
        sessionId: target.sessionId || '', tabId: target.tab?.id || '', isOwn: target.sessionId ? true : undefined,
      });
      report({ status: 'ok' });
      return verified;
    } catch (error) {
      if (error?.status) report({ status: error.status, efforts: error.efforts });
      throw error;
    }
  }

  async function probeSelection(sid, selection, signal, beforeSend) {
    const modelLabel = parseWebModelLabel(selection.model);
    if (!modelLabel) return { status: 'ok' };
    const busy = () => sessionBusy(sid) || (!beforeSend && isSessionBusy?.(sid));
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

  const sessionState = createSessionState({ store: bindingStore, canRecoverInterrupted, hostTurnCancelled });
  const setSyncState = sessionState.set;
  const journal = createDeliveryJournal({ store: bindingStore, readDsh: getDshConversationTurns,
    flushSession, status: setSyncState, onCommitted: onBindingCommitted });

  const managedTabs = createTabManager({
    store: bindingStore, runtime: readRuntimeSettings, inspect: listGeminiInspectionCandidates, onError: onTabError,
    onParked: sessionState.onParked,
    busy(sid, tab, binding) {
      const retry = firstTabs.get(sid);
      if (retry && retry.expires <= Date.now()) firstTabs.delete(sid);
      return sessionBusy(sid) || isTabSessionBusy?.(sid)
        || modelProbes.has(sid) || activeDiscoveryPromise || isTabBusyInActiveTurns(tab) || isTabBeingProbed(tab)
        || (retry && retry.tabId === tab?.id && retry.expires > Date.now())
        || pendingSessionInjections.get(sid)?.length || followups.view(sid, binding).failedFollowup
        || sessionState.blocksParking(sid);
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
    store: bindingStore, status: setSyncState, locks: sessionSyncLocks, recover: journal.recover, removeBinding,
    readWeb, recoveryGuard: detached.recoveryGuard, hostTurnCancelled,
    writeReply: onReplyRecovered, stableMs, canRecoverInterrupted,
    commitReply(sid, receipt) {
      const toolActivity = detached.archive(sid, bindingStore.get(sid), receipt.assistantMessageIds[0]);
      return journal.commit(sid, { ...receipt, toolActivity });
    },
    readDsh: getDshConversationTurns || (() => []), writeDsh: onWebTurnsPulled,
    busy: (sid, inspect) => turnBusy(sid) || (!inspect && isSessionBusy?.(sid)),
  });

  function clearSyncState(sid, { keepMonitor = false } = {}) {
    const start = sessionStartLocks.get(sid);
    if (start) start.cancelled = true;
    if (keepMonitor) detached.pause(sid);
    else detached.clear(sid);
    firstTabs.delete(sid);
    sessionState.clear(sid);
    coordinator.clear(sid);
    pendingSessionInjections.delete(sid);
    followups.clear(sid);
  }

  // Commit removal before clearing any guards. A failed disk write leaves
  // the old binding fully usable. Do not await CDP cleanup in this section.
  function removeBinding(sid, prior = bindingStore.get(sid)) {
    const removed = bindingStore.delete(sid);
    managedTabs.retire(sid, prior);
    clearSyncState(sid);
    onBindingRemoved?.(sid);
    return removed;
  }

  async function selectTurnModel(turn, page, initial) {
    const { client, cdpSessionId, selection, signal } = turn;
    try {
      turn.verifiedSelection = await applySelection(turn, selection, turn.expectedChatId, signal, page, initial?.startingUp);
    } catch (error) {
      if (initial?.firstSend && initial.tracked && !turn.disposed && error?.submitted === false
        && ['loading_timeout', 'unverified'].includes(error.status)) rememberFirstTab(turn, page, initial.rt);
      throw error;
    }
    if (initial && !turn.disposed && !signal?.aborted && !parseWebModelLabel(selection.model) && !discoveredWebModels.length) {
      await probeModelMenuOnPage(client, cdpSessionId, signal, { page });
    }
  }

  const { sendInitial, sendFollowup } = createTurnSender({
    bindingStore, journal, coordinator: onWebTurnsPulled ? coordinator : null, followups, pendingSessionInjections,
    page: { managedTabs, readyTimeoutMs, pollIntervalMs, setNeedsLogin(value) { lastObservedNeedsLogin = value; } },
    selectModel: selectTurnModel, resolveAttachmentPath, captureHostTurn, useDeliveryRoutes, mentionTimeoutMs,
  });
  const { receive, reconnect } = createReplyReceiver({
    bindingStore, journal, getDshConversationTurns, pollIntervalMs, reattach: reattachExistingTurnTarget, sendFollowup,
  });

  // Serialize acquisition through the actual composer submission. Registration
  // in activeTurns transfers ownership of the handle to the stream's finally.
  async function startTurn(turn, options, msgs) {
    const { sessionId: sid, signal } = turn;
    while (sessionStartLocks.has(sid)) {
      const previous = sessionStartLocks.get(sid);
      await previous.finished;
      if (previous.cancelled || signal?.aborted) {
        turn.disposed = true;
        throw new Error('Aborted while waiting for session start lock.');
      }
    }
    if (activeTurns.has(sid)) throw new Error('当前会话仍有未完成的回复。');
    let release;
    const start = { finished: new Promise(resolve => { release = resolve; }), cancelled: false };
    sessionStartLocks.set(sid, start);
    const checkCurrent = () => {
      if (start.cancelled || signal?.aborted) {
        turn.disposed = true;
        throw new Error('Aborted before sending prompt.');
      }
    };
    try {
      // A manual pull may still be flushing. Do not snapshot an old ledger.
      if (sessionSyncLocks.has(sid)) await sessionSyncLocks.get(sid);
      checkCurrent();
      const rt = readRuntimeSettings();
      // Exposure can allocate an alias or expire an inactive binding. Snapshot afterwards.
      let sessionMeta;
      try { sessionMeta = ensureSessionExposed?.(sid); } catch { /* optional for standalone adapters */ }
      const binding = bindingStore.get(sid);
      if (binding?.pendingDelivery) throw new Error('上次投递结果未确认，请先核对网页。');
      if (binding?.chatUrl && !isGeminiChatUrl(binding.chatUrl)) throw new Error('原绑定没有有效的网页对话标识，请检查后重新绑定。');
      if (activeDiscoveryPromise) await activeDiscoveryPromise;
      if (modelProbes.has(sid)) await modelProbes.get(sid).catch(() => {});
      checkCurrent();
      const retryTab = takeFirstTab(sid, binding, rt);
      const handle = await acquireTargetSession(binding, signal, { retryTab, sid });
      turn.targetHandle = handle;
      checkCurrent();
      Object.assign(turn, {
        binding, sessionAlias: typeof sessionMeta?.alias === 'string' ? sessionMeta.alias : '',
        tab: handle.tab, client: handle.client, cdpSessionId: handle.cdpSessionId,
        expectedChatId: binding?.chatUrl ? extractGeminiChatId(binding.chatUrl) : null,
        waitPolicy: rt.waitPolicy, onConnectorStatus: status => recordConnector(rt, turn.latestHref || handle.tab.url, status),
      });
      activeTurns.set(sid, turn);
      await sendInitial(turn, { options, msgs, sessionMeta, rt });
    } finally {
      sessionStartLocks.delete(sid);
      release();
    }
  }

  async function continueTurn(turn, signal, msgs) {
    if (turn.disposed) throw new Error('Turn disposed.');
    turn.continuationId = undefined;
    turn.signal = signal;
    // Approval time is outside the new response window.
    turn.wait = startReplyWait(turn.waitPolicy, true);
    if (turn.phase === 'tools') journal.advance(turn, 'generating');
    const { active, passive } = extractMidTurnInjections(msgs, turn.lastObservedMsgCount,
      turn.seenInjectionHashes, turn.seenInjectionIds, resolveAttachmentPath);
    turn.lastObservedMsgCount = msgs.length;
    turn.pendingInjections.push(...active);
    if (passive.length) {
      const previous = pendingSessionInjections.get(turn.sessionId) || [];
      pendingSessionInjections.set(turn.sessionId, [...previous, ...passive].slice(-MAX_PASSIVE_SESSION_INJECTIONS));
    }
    if (turn.client?.isOpen?.() === false) await reconnect(turn);
  }

  async function finishTurn(turn) {
    const { sessionId: sid } = turn;
    try {
      if (!turn.disposed && !turn.signal?.aborted && !turn.stoppedWaiting && (turn.pendingImages.length || turn.pendingInjections.length)) {
        followups.retain(turn, bindingStore.get(sid));
      }
      if (turn.deliveryId) journal.interrupt(turn);
    } finally {
      if (activeTurns.get(sid) === turn) await disposeActiveTurn(sid, { external: false });
      else if (turn.targetHandle) await releaseTarget(turn);
    }
  }

  const adapter = {
    bindingStore,
    startReplyMonitor: detached.start,
    pollInterruptedReply: detached.poll,
    receiveReply: detached.receive,
    getCdpActivity: detached.details,
    startTabCleanup: managedTabs.start,
    collectIdleTabs: managedTabs.collect,
    async syncSessionFromWeb(sid, options = {}) {
      const result = await coordinator.sync(sid, options);
      if (['reply_recovered', 'delivery_cleared', 'unbound'].includes(result.status) && !bindingStore.get(sid)?.pendingDelivery) {
        detached.clear(sid);
      }
      return result;
    },
    retireSessionTabs(sid) { managedTabs.retire(sid, bindingStore.get(sid)); },
    clearSyncState,
    removeBinding,
    connectorStatus(pageUrl) {
      return connectorChecks.get(connectorKey(readRuntimeSettings(), pageUrl || modelCatalog.activeAccount)) || 'unknown';
    },
    updateFollowup(sid, id, mode) {
      return followups.update(sid, bindingStore.get(sid), id, mode,
        sessionBusy(sid) || isSessionBusy?.(sid));
    },
    async confirmSessionDelivery(sid) {
      if (!bindingStore.get(sid)?.pendingDelivery?.checkpoint) return false;
      try { return await journal.recover(sid); }
      finally { if (bindingStore.get(sid)?.pendingDelivery) setSyncState(sid, 'delivery_unknown'); }
    },
    getSyncState(sid, binding = bindingStore.get(sid)) {
      return { ...followups.view(sid, binding), ...detached.view(sid, binding),
        syncToken: coordinator.token(sid, binding), ...sessionState.view(sid, binding, activeTurns.get(sid)) };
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
      if (bridgeId) {
        // Hold only safe metadata plus a boolean result while the native loop
        // owns the turn. No tool arguments or output enter detached storage.
        const status = Promise.resolve(resultPromise || execResult).then(r => ({ isError: !r || !!r.isError }), () => ({ isError: true }));
        const calls = turn.bridgeCalls ??= new Map();
        const meta = { callId: bridgeId, name, startedAt, deliveryId, resultPromise: status };
        calls.set(callId, meta);
        status.then(() => {
          meta.finishedAt = Date.now();
          if (!deliveryId || turn.emittedToolCallIds.has(callId)) calls.delete(callId);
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
      for (const start of sessionStartLocks.values()) start.cancelled = true;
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
        const routing = getAuxiliaryRouting ? getAuxiliaryRouting() : bindingStore.getMeta?.('auxRouting');
        yield* streamAuxiliary(options, classification, { routing, routeAuxiliary, auxiliaryTabFallback, runTab: runEphemeralTabAuxiliary });
        return;
      }
      if (!isContinuation && !hasTools && existingActiveTurn && !existingActiveTurn.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'provider_error',
          message: 'Gemini Web 正在回复，已拦截并发的无工具后台请求，以免中断当前对话。' } } };
        return;
      }

      const turn = isContinuation ? existingActiveTurn : createWebTurn(sessionId, signal, msgs);
      let handedOff = false;
      try {
        if (isContinuation) await continueTurn(turn, signal, msgs);
        else await startTurn(turn, options, msgs);
        yield* receive(turn, msgs, () => { handedOff = true; });
      } catch (err) {
        if (!turn.disposed && err?.code === 'CDP_EVALUATE_TIMEOUT' && sessionId && !bindingStore.get(sessionId)?.pendingDelivery) {
          setSyncState(sessionId, 'tab_unresponsive', err.message);
        }
        if (!turn.disposed && err?.code === 'WEB_TURN_CHANGED' && turn.binding?.chatUrl && onWebTurnsPulled) {
          coordinator.holdAfterAdmission(sessionId, turn.binding.chatUrl);
        }
        if (sharedBrowserClient && !sharedBrowserClient.isOpen()) {
          sharedBrowserClient = null;
        }
        const aborted = turn.disposed || signal?.aborted;
        const noRetry = err?.submitted === false || err?.retryable === false || ['SUBMIT_UNCONFIRMED', 'CDP_EVALUATE_TIMEOUT'].includes(err?.code);
        const failure = aborted ? { code: 'ABORTED', message: turn.disposed ? 'Turn disposed.' : 'Aborted.' }
          : { code: err?.code || 'CDP_ERROR', message: err?.message || String(err), ...(noRetry && { retryable: false }) };
        yield { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure } };
      } finally {
        if (!handedOff) await finishTurn(turn);
      }
    },
  };

  return adapter;
}
