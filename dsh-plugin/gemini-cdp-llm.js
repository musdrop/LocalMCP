// Native DSH LLM Adapter facade for Gemini Web (Chrome CDP).
// Composes modular layers:
//   - ./cdp/transport.js   : Chrome launcher, CDP transport/WS client, tab matching
//   - ./cdp/dom-scripts.js : Shared browser DOM preamble & Runtime.evaluate scripts
//   - ./sync/envelope.js   : Symmetric prompt envelope codec & mid-turn injection queue
//   - ./sync/ledger.js     : Single-source-of-truth binding store & SyncLedger IR
//   - ./llm/router.js      : Zero-regex request classifier, delta alignment & auxiliary routing

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_CDP_URL,
  DEFAULT_DEDICATED_CDP_PORT,
  DEFAULT_DEDICATED_CDP_URL,
  GEMINI_APP_URL,
  buildCdpSetupHint,
  createCdpClient,
  discoverDevToolsActivePort,
  evalJson,
  extractGeminiChatId,
  fetchWithTimeout,
  findChromeExecutable,
  isGeminiBlankAppUrl,
  isGeminiChatUrl,
  isGeminiUrl,
  launchDedicatedChrome,
  listGeminiTabs,
  normalizeCdpUrl,
  openHttpTab,
  resolveCdpTransport,
  resolveDedicatedChromeProfileDir,
  selectMatchingGeminiTab,
  sleep,
} from './cdp/transport.js';

import {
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
  DEFAULT_MCP_MENTION_NAME,
  GEMINI_CDP_PROVIDER_ID,
  buildGeminiOutboundPrompt,
  collectSyncableMessages,
  extractMidTurnInjections,
  findLastGenuineUserIndex,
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
  buildCdpSetupHint,
  buildClickMentionOptionScript,
  buildClickModelOptionScript,
  buildDetectModelSwitcherScript,
  buildFindImageFileInputScript,
  buildCheckUploadReadyScript,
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
  extractGeminiChatId,
  extractMidTurnInjections,
  findChromeExecutable,
  formatImageDeliveryManifest,
  formatQueuedInjectionsPrompt,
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
  reconcileSyncLedger,
  resolveBindingsFile,
  resolveDedicatedChromeProfileDir,
  selectMatchingGeminiTab,
  stripDshPromptWrappers,
  synthesizeLocalSessionTitle,
};

export const GEMINI_CDP_MODEL_ID = 'gemini-web';
export const GEMINI_WEB_MODEL_PREFIX = 'web:';

export function buildWebModelId(label) {
  const clean = String(label || '').replace(/\s+/g, ' ').trim();
  return clean ? `${GEMINI_WEB_MODEL_PREFIX}${clean}` : GEMINI_CDP_MODEL_ID;
}

export function parseWebModelLabel(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw || raw === GEMINI_CDP_MODEL_ID) return '';
  if (raw.startsWith(GEMINI_WEB_MODEL_PREFIX)) {
    return raw.slice(GEMINI_WEB_MODEL_PREFIX.length).replace(/\s+/g, ' ').trim();
  }
  return '';
}

const REPLAY_CACHE_TTL_MS = 300000;
const DEFAULT_MODEL_DISCOVERY_TTL_MS = 30000;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_STABLE_MS = 1500;
const DEFAULT_MAX_WAIT_MS = 180000;
const DEFAULT_MENTION_TIMEOUT_MS = 1200;
const DEFAULT_MODEL_MENU_TIMEOUT_MS = 1000;
const IMAGE_EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const VALID_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function prepareUploadFiles(imageItems = []) {
  const list = Array.isArray(imageItems) ? imageItems.filter(Boolean) : [];
  const uploadPaths = [];
  const normalizedItems = [];
  let stagingDir = '';

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const rawPath = String(item.path || item.hostPath || '').trim();
    if (!rawPath) {
      normalizedItems.push({ ...item, status: 'missing-path' });
      continue;
    }
    let exists = false;
    try { exists = fs.existsSync(rawPath); } catch (_) { exists = false; }
    if (!exists) {
      normalizedItems.push({ ...item, path: rawPath, status: 'file-not-found' });
      continue;
    }
    const existingExt = path.extname(rawPath).toLowerCase();
    if (VALID_IMAGE_EXTS.has(existingExt)) {
      uploadPaths.push(rawPath);
      normalizedItems.push({ ...item, path: rawPath, status: 'uploaded' });
      continue;
    }
    // Content-addressed DSH attachment objects have no file extension; stage a temporary copy
    // with a proper image extension so Chrome's <input type="file"> assigns the right MIME type.
    const nameExt = path.extname(String(item.name || '')).toLowerCase();
    const ext = VALID_IMAGE_EXTS.has(nameExt)
      ? nameExt
      : (IMAGE_EXT_BY_MIME[String(item.mimeType || '').toLowerCase()] || '.png');
    const safeBase = path.basename(String(item.name || `image-${i + 1}`), nameExt)
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 40) || `image-${i + 1}`;
    try {
      if (!stagingDir) {
        stagingDir = path.join(os.tmpdir(), 'localmcp-cdp-uploads', crypto.randomBytes(6).toString('hex'));
        fs.mkdirSync(stagingDir, { recursive: true });
      }
      const stagedPath = path.join(stagingDir, `${String(i + 1).padStart(2, '0')}_${safeBase}${ext}`);
      fs.copyFileSync(rawPath, stagedPath);
      uploadPaths.push(stagedPath);
      normalizedItems.push({ ...item, path: rawPath, status: 'uploaded' });
    } catch (_) {
      normalizedItems.push({ ...item, path: rawPath, status: 'stage-failed' });
    }
  }

  const cleanup = () => {
    if (!stagingDir) return;
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  };
  return { uploadPaths, normalizedItems, cleanup };
}

export function createGeminiCdpLlmAdapter({
  cdpUrl,
  bindingStore = createGeminiBindingStore(),
  ensureSessionExposed = null,
  isMainRequest = null,
  routeAuxiliary = null,
  getAuxiliaryRouting = null,
  onWebTurnsPulled = null,
  isSessionBusy = null,
  getDshConversationTurns = null,
  resolveAttachmentPath = null,
  auxiliaryTabFallback = process.env.LOCALMCP_CDP_AUX_TAB === '1',
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  devToolsActivePortCandidates,
  mcpMentionName = DEFAULT_MCP_MENTION_NAME,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  stableMs = DEFAULT_STABLE_MS,
  postToolEmptyGraceMs = Math.max(DEFAULT_STABLE_MS * 6, 45000),
  mentionTimeoutMs = DEFAULT_MENTION_TIMEOUT_MS,
  modelMenuTimeoutMs = DEFAULT_MODEL_MENU_TIMEOUT_MS,
  modelDiscoveryTtlMs = DEFAULT_MODEL_DISCOVERY_TTL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
} = {}) {
  let sharedBrowserClient = null;
  const activeTurns = new Map();
  const pendingSessionInjections = new Map();
  const sessionStartLocks = new Map();
  const sessionSyncLocks = new Map();
  let ephemeralQueueTail = Promise.resolve();
  const replayCache = new Map();

  const persistedDiscovery = bindingStore && typeof bindingStore.getMeta === 'function'
    ? bindingStore.getMeta('discoveredWebModels')
    : null;
  let discoveredWebModels = Array.isArray(persistedDiscovery && persistedDiscovery.models)
    ? persistedDiscovery.models
    : [];
  let discoveredModelsAt = 0;
  let activeDiscoveryPromise = null;

  function clearReplayEntriesForSession(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return;
    for (const [callId, entry] of replayCache.entries()) {
      if (entry.sessionId === sid) {
        clearTimeout(entry.timer);
        replayCache.delete(callId);
      }
    }
  }

  async function disposeActiveTurn(sessionId, { clearReplay = true } = {}) {
    const sid = String(sessionId || '');
    if (!sid) return;
    const turn = activeTurns.get(sid);
    activeTurns.delete(sid);
    if (clearReplay) clearReplayEntriesForSession(sid);
    if (turn) {
      const resolvers = turn.wakeResolvers.splice(0, turn.wakeResolvers.length);
      for (const fn of resolvers) {
        try { fn(); } catch (_) { /* ignore */ }
      }
      if (turn.targetHandle) {
        try { await turn.targetHandle.release(); } catch (_) { /* ignore */ }
      }
    }
  }

  function waitTurnTick(turn, ms, signal) {
    return new Promise((resolve) => {
      if ((signal && signal.aborted) || (turn && turn.pendingToolCalls.length > 0)) {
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

  async function getBrowserClient(wsUrl, signal) {
    if (sharedBrowserClient && sharedBrowserClient.isOpen() && sharedBrowserClient.wsUrl === wsUrl) {
      return sharedBrowserClient;
    }
    if (sharedBrowserClient) {
      try { sharedBrowserClient.close(); } catch (_) { /* ignore */ }
      sharedBrowserClient = null;
    }
    sharedBrowserClient = await createCdpClient(wsUrl, { WebSocketImpl, signal });
    return sharedBrowserClient;
  }

  async function acquireTargetSession(binding, signal) {
    const transport = await resolveCdpTransport({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, signal });

    if (transport.mode === 'http') {
      const tabs = [];
      for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
        if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
        if (!isGeminiUrl(t.url)) continue;
        tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl: String(t.webSocketDebuggerUrl) });
      }
      let tab = selectMatchingGeminiTab(tabs, binding);
      let openedExistingChat = false;
      if (!tab) {
        const targetUrl = (binding && binding.chatUrl) ? binding.chatUrl : GEMINI_APP_URL;
        openedExistingChat = Boolean(binding && isGeminiChatUrl(binding.chatUrl));
        tab = await openHttpTab(transport.baseUrl, targetUrl, { fetchImpl, signal });
      }
      const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
      return {
        tab,
        client,
        cdpSessionId: undefined,
        openedExistingChat,
        release: async () => {
          try { client.close(); } catch (_) { /* ignore */ }
        },
      };
    }

    const browserClient = await getBrowserClient(transport.wsUrl, signal);
    const targetsRes = await browserClient.send('Target.getTargets', {});
    const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
    const geminiPages = infos.filter((t) => t && t.type === 'page' && isGeminiUrl(t.url));

    const chosen = selectMatchingGeminiTab(geminiPages, binding);
    let openedExistingChat = false;

    let tab;
    if (chosen) {
      tab = { id: String(chosen.targetId), title: String(chosen.title || ''), url: String(chosen.url || ''), wsUrl: transport.wsUrl };
    } else {
      const targetUrl = (binding && binding.chatUrl) ? binding.chatUrl : GEMINI_APP_URL;
      openedExistingChat = Boolean(binding && isGeminiChatUrl(binding.chatUrl));
      const created = await browserClient.send('Target.createTarget', { url: targetUrl });
      tab = { id: String((created && created.targetId) || ''), title: 'Gemini', url: targetUrl, wsUrl: transport.wsUrl };
    }

    const attached = await browserClient.send('Target.attachToTarget', { targetId: tab.id, flatten: true });
    const cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
    if (!cdpSessionId) {
      throw new Error(`Failed to attach to Chrome target ${tab.id}`);
    }

    return {
      tab,
      client: browserClient,
      cdpSessionId,
      openedExistingChat,
      release: async () => {
        try {
          await browserClient.send('Target.detachFromTarget', { sessionId: cdpSessionId });
        } catch (_) { /* ignore */ }
      },
    };
  }

  function normalizeDiscoveredModels(rawOptions) {
    if (!Array.isArray(rawOptions)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawOptions) {
      const label = String((item && item.label) || '').replace(/\s+/g, ' ').trim();
      if (!label) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        label,
        description: String((item && item.description) || '').replace(/\s+/g, ' ').trim().slice(0, 140),
        selected: Boolean(item && item.selected),
        ...(item && item.modeId ? { modeId: String(item.modeId).trim() } : {}),
      });
    }
    return out;
  }

  function saveDiscoveredModels(options) {
    const normalized = normalizeDiscoveredModels(options);
    if (normalized.length === 0) return discoveredWebModels;
    discoveredWebModels = normalized;
    discoveredModelsAt = Date.now();
    if (bindingStore && typeof bindingStore.setMeta === 'function') {
      bindingStore.setMeta('discoveredWebModels', {
        models: normalized,
        updatedAt: new Date().toISOString(),
      });
    }
    return discoveredWebModels;
  }

  function modelInfo(provider = GEMINI_CDP_PROVIDER_ID, id = GEMINI_CDP_MODEL_ID) {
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
    const found = discoveredWebModels.find((m) => m.label.toLowerCase() === webLabel.toLowerCase());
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

  async function acquireExistingGeminiPageForInspection({ signal, allowBrowserConnect = false } = {}) {
    const transport = await resolveCdpTransport({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, signal });
    if (transport.mode === 'http') {
      const tabs = [];
      for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
        if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
        if (!isGeminiUrl(t.url)) continue;
        tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl: String(t.webSocketDebuggerUrl) });
      }
      const tab = tabs[0];
      if (!tab) return null;
      const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
      return {
        client,
        cdpSessionId: undefined,
        release: async () => {
          try { client.close(); } catch (_) { /* ignore */ }
        },
      };
    }
    let browserClient = null;
    if (sharedBrowserClient && sharedBrowserClient.isOpen() && sharedBrowserClient.wsUrl === transport.wsUrl) {
      browserClient = sharedBrowserClient;
    } else if (allowBrowserConnect) {
      browserClient = await getBrowserClient(transport.wsUrl, signal);
    } else {
      return null;
    }
    const targetsRes = await browserClient.send('Target.getTargets', {});
    const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
    const page = infos.find((t) => t && t.type === 'page' && isGeminiUrl(t.url));
    if (!page) return null;
    const attached = await browserClient.send('Target.attachToTarget', { targetId: String(page.targetId), flatten: true });
    const cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
    if (!cdpSessionId) return null;
    return {
      client: browserClient,
      cdpSessionId,
      release: async () => {
        try {
          await browserClient.send('Target.detachFromTarget', { sessionId: cdpSessionId });
        } catch (_) { /* ignore */ }
      },
    };
  }

  async function probeModelMenuOnPage(client, cdpSessionId, signal) {
    let menuOpened = false;
    try {
      const openRes = await evalJson(client, buildOpenModelMenuScript(), cdpSessionId);
      if (!openRes || !openRes.found) return discoveredWebModels;
      menuOpened = Boolean(openRes.openedMenu);
      const deadline = Date.now() + modelMenuTimeoutMs;
      while (Date.now() < deadline) {
        if (signal && signal.aborted) break;
        await sleep(Math.min(100, pollIntervalMs), signal);
        const readRes = await evalJson(client, buildReadModelMenuOptionsScript(), cdpSessionId);
        if (readRes && Array.isArray(readRes.options) && readRes.options.length > 0) {
          return saveDiscoveredModels(readRes.options);
        }
      }
      return discoveredWebModels;
    } catch (_) {
      return discoveredWebModels;
    } finally {
      if (menuOpened) {
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        }, cdpSessionId).catch(() => {});
      }
    }
  }

  async function discoverWebModels({ signal, force = false, allowBrowserConnect = false } = {}) {
    if (!force && discoveredModelsAt > 0 && (Date.now() - discoveredModelsAt) < modelDiscoveryTtlMs) {
      return discoveredWebModels;
    }
    if (activeTurns.size > 0 && !force) {
      return discoveredWebModels;
    }
    if (activeDiscoveryPromise) {
      return activeDiscoveryPromise;
    }
    activeDiscoveryPromise = (async () => {
      let handle = null;
      try {
        handle = await acquireExistingGeminiPageForInspection({ signal, allowBrowserConnect });
        if (!handle) return discoveredWebModels;
        return await probeModelMenuOnPage(handle.client, handle.cdpSessionId, signal);
      } catch (_) {
        return discoveredWebModels;
      } finally {
        if (handle) await handle.release().catch(() => {});
        activeDiscoveryPromise = null;
      }
    })();
    return activeDiscoveryPromise;
  }

  async function switchGeminiWebModelIfNeeded(client, cdpSessionId, modelId, signal) {
    const targetLabel = parseWebModelLabel(modelId);
    if (!targetLabel) {
      return { switched: false, skipped: true };
    }
    let targetModeId = '';
    const cachedMatch = discoveredWebModels.find((m) => m.label.toLowerCase() === targetLabel.toLowerCase());
    if (cachedMatch && cachedMatch.modeId) targetModeId = cachedMatch.modeId;
    try {
      const detect = await evalJson(client, buildDetectModelSwitcherScript(targetLabel), cdpSessionId);
      if (!detect || !detect.found || detect.alreadySelected) {
        return { switched: false, alreadySelected: Boolean(detect && detect.alreadySelected) };
      }
      const menuDeadline = Date.now() + modelMenuTimeoutMs;
      while (Date.now() < menuDeadline) {
        if (signal && signal.aborted) break;
        await sleep(Math.min(100, pollIntervalMs), signal);
        const readRes = await evalJson(client, buildReadModelMenuOptionsScript(), cdpSessionId).catch(() => null);
        if (readRes && Array.isArray(readRes.options) && readRes.options.length > 0) {
          saveDiscoveredModels(readRes.options);
          const fresh = discoveredWebModels.find((m) => m.label.toLowerCase() === targetLabel.toLowerCase());
          if (fresh && fresh.modeId) targetModeId = fresh.modeId;
        }
        const picked = await evalJson(client, buildClickModelOptionScript(targetLabel, targetModeId), cdpSessionId);
        if (picked && picked.selected) {
          await sleep(Math.min(120, pollIntervalMs), signal);
          return { switched: true, label: picked.text };
        }
      }
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      }, cdpSessionId).catch(() => {});
      return { switched: false };
    } catch (_) {
      return { switched: false };
    }
  }

  async function insertMentionChipIfAvailable(client, cdpSessionId, mentionName, signal) {
    if (!mentionName) return { selected: false };
    const rawChars = `@${mentionName}`;
    for (let i = 0; i < rawChars.length; i += 1) {
      const ch = rawChars[i];
      const isAt = ch === '@';
      const isUpper = ch >= 'A' && ch <= 'Z';
      const isLetter = (ch >= 'a' && ch <= 'z') || isUpper;
      const isDigit = ch >= '0' && ch <= '9';
      const code = isAt
        ? 'Digit2'
        : (isLetter ? `Key${ch.toUpperCase()}` : (isDigit ? `Digit${ch}` : ''));
      const vk = isAt ? 50 : ch.toUpperCase().charCodeAt(0);
      const modifiers = (isAt || isUpper) ? 8 : 0;
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: ch,
        code,
        text: ch,
        unmodifiedText: ch,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      }, cdpSessionId);
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ch,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      }, cdpSessionId);
    }

    const deadline = Date.now() + mentionTimeoutMs;
    while (Date.now() < deadline) {
      if (signal && signal.aborted) break;
      await sleep(Math.min(100, pollIntervalMs), signal);
      const pickRes = await evalJson(client, buildClickMentionOptionScript(mentionName), cdpSessionId).catch(() => null);
      if (pickRes && pickRes.selected) {
        await sleep(Math.min(120, pollIntervalMs), signal);
        await client.send('Input.insertText', { text: ' ' }, cdpSessionId);
        return { selected: true, text: pickRes.text };
      }
    }
    await client.send('Input.insertText', { text: '\n' }, cdpSessionId);
    return { selected: false };
  }

  async function uploadImagesToComposer(targetClient, targetCdpSessionId, imageItems, signal) {
    const { uploadPaths, normalizedItems, cleanup } = prepareUploadFiles(imageItems);
    if (uploadPaths.length === 0) {
      return { uploaded: false, uploadedCount: 0, items: normalizedItems, cleanup };
    }
    try {
      const beforeSnap = await evalJson(targetClient, buildCheckUploadReadyScript(0), targetCdpSessionId).catch(() => null);
      const prevPreviewCount = (beforeSnap && Number(beforeSnap.previewCount)) || 0;
      await targetClient.send('DOM.enable', {}, targetCdpSessionId).catch(() => {});
      await targetClient.send('DOM.getDocument', { depth: 0 }, targetCdpSessionId);
      const evalRes = await targetClient.send('Runtime.evaluate', {
        expression: buildFindImageFileInputScript(),
        returnByValue: false,
      }, targetCdpSessionId);
      const objectId = evalRes && evalRes.result && evalRes.result.objectId;
      if (!objectId) {
        return {
          uploaded: false,
          uploadedCount: 0,
          items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'input-not-found' } : it)),
          cleanup,
        };
      }
      const reqRes = await targetClient.send('DOM.requestNode', { objectId }, targetCdpSessionId);
      const nodeId = reqRes && reqRes.nodeId;
      if (!nodeId) {
        return {
          uploaded: false,
          uploadedCount: 0,
          items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'node-not-found' } : it)),
          cleanup,
        };
      }
      await targetClient.send('DOM.setFileInputFiles', { nodeId, files: uploadPaths }, targetCdpSessionId);
      // Wait for Gemini Web uploader to attach previews and finish uploading
      const uploadDeadline = Date.now() + 8000;
      while (Date.now() < uploadDeadline) {
        if (signal && signal.aborted) break;
        await sleep(Math.min(200, pollIntervalMs), signal);
        const state = await evalJson(targetClient, buildCheckUploadReadyScript(prevPreviewCount), targetCdpSessionId).catch(() => null);
        if (state && state.ready && state.previewCount > prevPreviewCount) {
          break;
        }
      }
      return { uploaded: true, uploadedCount: uploadPaths.length, items: normalizedItems, cleanup };
    } catch (_) {
      return {
        uploaded: false,
        uploadedCount: 0,
        items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'upload-failed' } : it)),
        cleanup,
      };
    }
  }

  async function insertAndSendToComposer(targetClient, targetCdpSessionId, textToSend, mentionToAttach, signal) {
    const focusRes = await evalJson(targetClient, buildFocusInputScript(), targetCdpSessionId);
    if (!focusRes || !focusRes.ok) {
      throw new Error((focusRes && focusRes.error) || 'Failed to focus Gemini chat input.');
    }
    if (mentionToAttach) {
      await insertMentionChipIfAvailable(targetClient, targetCdpSessionId, mentionToAttach, signal);
    }
    const INSERT_CHUNK_SIZE = 32000;
    if (textToSend.length <= INSERT_CHUNK_SIZE) {
      await targetClient.send('Input.insertText', { text: textToSend }, targetCdpSessionId);
    } else {
      for (let off = 0; off < textToSend.length; off += INSERT_CHUNK_SIZE) {
        if (off > 0) {
          await evalJson(targetClient, `(() => {
            const el = document.activeElement;
            if (el && el.isContentEditable) {
              const sel = window.getSelection();
              if (sel) {
                const r = document.createRange();
                r.selectNodeContents(el);
                r.collapse(false);
                sel.removeAllRanges();
                sel.addRange(r);
              }
            }
            return true;
          })()`, targetCdpSessionId).catch(() => {});
        }
        await targetClient.send('Input.insertText', { text: textToSend.slice(off, off + INSERT_CHUNK_SIZE) }, targetCdpSessionId);
      }
    }
    await evalJson(targetClient, `(() => {
      const el = document.activeElement;
      if (el) el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`, targetCdpSessionId).catch(() => {});

    let clickRes = null;
    const sendDeadline = Date.now() + 1000;
    while (Date.now() < sendDeadline) {
      await sleep(Math.min(120, pollIntervalMs), signal);
      clickRes = await evalJson(targetClient, buildClickSendScript(), targetCdpSessionId);
      if (clickRes && clickRes.clicked) break;
    }
    if (!clickRes || !clickRes.clicked) {
      await targetClient.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      }, targetCdpSessionId);
      await targetClient.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      }, targetCdpSessionId);
    }
  }

  function resetTurnStreamingState(turn, nextBaseline) {
    turn.baselineCount = Number(nextBaseline.responseCount) || (turn.baselineCount + 1);
    turn.baselineResponseIds = Array.isArray(nextBaseline.responseIds) ? nextBaseline.responseIds.filter(Boolean) : [];
    turn.baselineTextHeads = Array.isArray(nextBaseline.responseTextHeads) ? nextBaseline.responseTextHeads.filter(Boolean) : [];
    turn.emittedText = '';
    turn.lastText = '';
    turn.emittedThoughts = '';
    turn.lastThoughts = '';
    turn.stableSince = null;
    turn.hadToolCalls = false;
  }

  async function pullWebTurnsBeforePush(sessionId, binding, client, cdpSessionId) {
    if (!sessionId || !binding || !binding.chatUrl || typeof onWebTurnsPulled !== 'function') return binding;
    try {
      const convSnap = await evalJson(client, buildReadConversationTurnsScript(), cdpSessionId);
      if (!convSnap || convSnap.busy || !Array.isArray(convSnap.turns) || convSnap.turns.length === 0) {
        return binding;
      }
      const dshTurns = typeof getDshConversationTurns === 'function' ? (await getDshConversationTurns(sessionId)) || [] : [];
      const rec = reconcileSyncLedger({
        ledger: binding.syncLedger || null,
        webTurns: convSnap.turns,
        dshTurns,
      });
      if (rec.newWebTurns.length === 0) return binding;
      const pullRes = await onWebTurnsPulled(sessionId, rec.newWebTurns, {
        chatUrl: binding.chatUrl, mode: 'pull_before_push', deferIfOpen: true,
      });
      if (pullRes?.skippedBusy) return binding;
      const pulledCount = (pullRes && Number.isInteger(pullRes.appendedCount)) ? pullRes.appendedCount : rec.newWebTurns.length;
      const nextDshTurnCount = (pullRes && Number.isInteger(pullRes.nextDshTurnCount))
        ? pullRes.nextDshTurnCount
        : (rec.dshTurnCount + pulledCount);
      const { binding: updated } = commitPulledWebTurns(bindingStore, sessionId, binding, rec, {
        mode: 'pull_before_push',
        shouldPull: true,
        pulledCount,
        nextDshTurnCount,
      });
      return updated || bindingStore.get(sessionId) || binding;
    } catch (_) {
      return binding;
    }
  }

  async function* runEphemeralTabAuxiliary(options, msgs, signal) {
    let releaseQueue;
    const prevQueue = ephemeralQueueTail;
    ephemeralQueueTail = new Promise((r) => { releaseQueue = r; });
    await prevQueue;
    let ephHandle = null;
    try {
      if (signal && signal.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Aborted.', code: 'ABORTED' } } };
        return;
      }
      const { promptText } = buildGeminiOutboundPrompt({
        messages: msgs,
        system: options && options.system,
        binding: null,
        sessionId: '',
        sessionAlias: '',
        sessionMeta: null,
        mcpMentionName: '',
        resolveAttachmentPath,
      });
      const transport = await resolveCdpTransport({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, signal });
      if (transport.mode === 'http') {
        const tab = await openHttpTab(transport.baseUrl, GEMINI_APP_URL, { fetchImpl, signal });
        const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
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
        const created = await browserClient.send('Target.createTarget', { url: GEMINI_APP_URL });
        const targetId = String((created && created.targetId) || '');
        const attached = await browserClient.send('Target.attachToTarget', { targetId, flatten: true });
        const cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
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
        if (readyState && readyState.ready) break;
        await sleep(pollIntervalMs, signal);
      }
      if (!readyState || !readyState.ready) {
        throw new Error('临时 Gemini 辅助标签页输入框未就绪。');
      }
      const baselineCount = Number(readyState.responseCount) || 0;
      const baselineIds = Array.isArray(readyState.responseIds) ? readyState.responseIds.filter(Boolean) : [];
      const baselineTextHeads = Array.isArray(readyState.responseTextHeads) ? readyState.responseTextHeads.filter(Boolean) : [];
      await insertAndSendToComposer(client, cdpSessionId, promptText, '', signal);

      const deadline = Date.now() + maxWaitMs;
      let emitted = '';
      let lastText = '';
      let stableSince = null;
      let open = false;
      while (Date.now() < deadline) {
        if (signal && signal.aborted) break;
        await sleep(pollIntervalMs, signal);
        const snap = await evalJson(client, buildReadResponseScript(baselineCount, baselineIds, baselineTextHeads), cdpSessionId);
        if (!snap) continue;
        const nextText = typeof snap.text === 'string' ? snap.text : '';
        if (nextText && nextText !== lastText) {
          let delta = computeStreamingTextDelta(emitted, nextText);
          if (!delta && emitted && !emitted.startsWith(nextText) && !snap.busy) {
            emitted = '';
            delta = nextText;
          }
          if (delta) {
            if (!open) {
              open = true;
              yield { type: 'block-start', index: 0, blockType: 'text' };
            }
            emitted += delta;
            yield { type: 'text-delta', index: 0, text: delta };
          }
          lastText = nextText;
          stableSince = null;
        } else if (snap.hasNew && !snap.busy && lastText) {
          if (stableSince === null) stableSince = Date.now();
          else if (Date.now() - stableSince >= stableMs) break;
        } else if (snap.busy) {
          stableSince = null;
        }
      }
      if (open) {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: lastText || emitted } };
      } else if (lastText) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: lastText };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: lastText } };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    } catch (err) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'provider_error',
            message: (err && err.message) || String(err),
            retryable: false,
          },
        },
      };
    } finally {
      if (ephHandle) await ephHandle.release().catch(() => {});
      releaseQueue();
    }
  }

  const adapter = {
    bindingStore,
    hasActiveTurn(sessionId) {
      return Boolean(sessionId && activeTurns.has(String(sessionId)));
    },
    hasReplayResult(callId) {
      return Boolean(callId && replayCache.has(String(callId)));
    },
    consumeReplayResult(callId) {
      const key = String(callId || '');
      const entry = replayCache.get(key);
      if (!entry) return null;
      replayCache.delete(key);
      clearTimeout(entry.timer);
      return entry.resultPromise || entry.execResult;
    },
    recordExternalToolCall(sessionId, { name, arguments: argsObj, execResult, resultPromise } = {}) {
      const sid = String(sessionId || '');
      const turn = activeTurns.get(sid);
      if (!turn || !name || (!execResult && !resultPromise)) return null;
      const callId = `lmcp_echo_${crypto.randomBytes(6).toString('hex')}`;
      let argumentsJson = '{}';
      try {
        argumentsJson = JSON.stringify(argsObj && typeof argsObj === 'object' ? argsObj : {});
      } catch (_) {
        argumentsJson = '{}';
      }
      const timer = setTimeout(() => {
        replayCache.delete(callId);
      }, REPLAY_CACHE_TTL_MS);
      if (typeof timer.unref === 'function') timer.unref();
      if (resultPromise && typeof resultPromise.catch === 'function') {
        resultPromise.catch(() => {});
      }
      replayCache.set(callId, {
        execResult: execResult || null,
        resultPromise: resultPromise || null,
        timer,
        sessionId: sid,
      });
      turn.pendingToolCalls.push({ callId, name: String(name), argumentsJson });
      turn.stableSince = null;
      turn.waitDeadline = Math.max(turn.waitDeadline, Date.now() + maxWaitMs);
      const resolvers = turn.wakeResolvers.splice(0, turn.wakeResolvers.length);
      for (const fn of resolvers) {
        try { fn(); } catch (_) { /* ignore */ }
      }
      return callId;
    },
    queueTurnImageDelivery(sessionId, imageMeta = {}) {
      const sid = String(sessionId || '');
      const turn = activeTurns.get(sid);
      if (!turn || !imageMeta) return { queued: false, position: 0 };
      const imgPath = String(imageMeta.path || imageMeta.hostPath || '').trim();
      if (!imgPath) return { queued: false, position: 0 };
      if (!Array.isArray(turn.pendingImages)) turn.pendingImages = [];
      const existingIdx = turn.pendingImages.findIndex((it) => it && it.path === imgPath);
      if (existingIdx >= 0) {
        return { queued: true, position: existingIdx + 1, deduplicated: true };
      }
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
      for (const entry of replayCache.values()) {
        clearTimeout(entry.timer);
      }
      replayCache.clear();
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
    async listModels(provider = GEMINI_CDP_PROVIDER_ID, signal) {
      await discoverWebModels({ signal });
      return [
        modelInfo(provider, GEMINI_CDP_MODEL_ID),
        ...discoveredWebModels.map((m) => modelInfo(provider, buildWebModelId(m.label))),
      ];
    },
    async refreshWebModels(signal) {
      return discoverWebModels({ signal, force: true, allowBrowserConnect: true });
    },
    async focusBoundTab(sessionId, signal) {
      const binding = sessionId ? bindingStore.get(sessionId) : null;
      if (!binding || (!binding.chatUrl && !binding.tabId)) {
        return { focused: false, reason: 'unbound' };
      }
      const transport = await resolveCdpTransport({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, signal });
      if (transport.mode === 'http') {
        const tabs = [];
        for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
          if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
          if (!isGeminiUrl(t.url)) continue;
          tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl: String(t.webSocketDebuggerUrl) });
        }
        let tab = selectMatchingGeminiTab(tabs, binding);
        if (!tab && binding.chatUrl) {
          tab = await openHttpTab(transport.baseUrl, binding.chatUrl, { fetchImpl, signal });
        }
        if (!tab) return { focused: false, reason: 'not_found' };
        const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
        try {
          await client.send('Page.bringToFront', {});
        } finally {
          try { client.close(); } catch (_) { /* ignore */ }
        }
        return { focused: true, url: tab.url, title: tab.title };
      }
      const browserClient = await getBrowserClient(transport.wsUrl, signal);
      const targetsRes = await browserClient.send('Target.getTargets', {});
      const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
      const geminiPages = infos.filter((t) => t && t.type === 'page' && isGeminiUrl(t.url));
      const chosen = selectMatchingGeminiTab(geminiPages, binding);
      let targetId = chosen ? String(chosen.targetId) : '';
      const url = chosen ? String(chosen.url || '') : (binding.chatUrl || GEMINI_APP_URL);
      const title = chosen ? String(chosen.title || '') : (binding.title || 'Gemini');
      if (!targetId && binding.chatUrl) {
        const created = await browserClient.send('Target.createTarget', { url: binding.chatUrl });
        targetId = String((created && created.targetId) || '');
      }
      if (!targetId) return { focused: false, reason: 'not_found' };
      await browserClient.send('Target.activateTarget', { targetId });
      return { focused: true, url, title };
    },
    async probeBrowserStatus({ signal } = {}) {
      const candidates = [];
      const primaryUrl = normalizeCdpUrl(cdpUrl);
      if (!cdpUrl && !process.env.LOCALMCP_CDP_URL && DEFAULT_DEDICATED_CDP_URL !== primaryUrl) {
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
          const needsLogin = pages.some((t) => typeof t.url === 'string' && /accounts\.google\.com/i.test(t.url)) && geminiTabs.length === 0;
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
          status: activeTurns.size > 0 ? 'busy' : 'connected',
          mode: 'browser-ws',
          cdpUrl: sharedBrowserClient.wsUrl,
          tabCount: 0,
          geminiTabCount: 0,
          needsLogin: false,
          activeTurnSessionIds: Array.from(activeTurns.keys()),
        };
      }
      return {
        connected: false,
        status: 'disconnected',
        mode: 'none',
        cdpUrl: cdpUrl || DEFAULT_DEDICATED_CDP_URL,
        tabCount: 0,
        geminiTabCount: 0,
        needsLogin: false,
        activeTurnSessionIds: Array.from(activeTurns.keys()),
      };
    },
    async syncSessionFromWeb(sessionId, { mode = 'pull', signal } = {}) {
      const sid = String(sessionId || '').trim();
      if (!sid) return { ok: false, status: 'invalid_session', pulledCount: 0 };
      const busy = { ok: false, status: 'busy', pulledCount: 0, message: '当前会话有进行中的回复，请等待本轮结束后再同步。' };
      const isBusy = () => activeTurns.has(sid) || sessionStartLocks.has(sid) || Boolean(isSessionBusy?.(sid));
      if (isBusy()) return busy;
      while (sessionSyncLocks.has(sid)) {
        await sessionSyncLocks.get(sid);
        if (isBusy()) return busy;
      }
      // Always read the binding after the previous sync has committed its watermark.
      if (mode === 'dsh_wins' || mode === 'rebind_fresh') {
        bindingStore.delete(sid);
        return { ok: true, status: 'rebound_fresh', pulledCount: 0, diverged: false };
      }
      const unbound = { ok: false, status: 'unbound', pulledCount: 0, message: '当前会话尚未绑定 Gemini 网页对话。' };
      const binding = bindingStore.get(sid);
      if (!binding?.chatUrl) return unbound;
      let releaseSync;
      const syncPromise = new Promise((r) => { releaseSync = r; });
      sessionSyncLocks.set(sid, syncPromise);
      let handle = null;
      try {
        const transport = await resolveCdpTransport({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, autoLaunchChrome: false, signal });
        if (transport.mode === 'http') {
          const tabs = [];
          for (const t of Array.isArray(transport.rawTabs) ? transport.rawTabs : []) {
            if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl || !isGeminiUrl(t.url)) continue;
            tabs.push({ id: String(t.id || ''), title: String(t.title || ''), url: String(t.url || ''), wsUrl: String(t.webSocketDebuggerUrl) });
          }
          const tab = selectMatchingGeminiTab(tabs, binding);
          if (!tab) return { ok: false, status: 'tab_not_open', pulledCount: 0, message: '对应的 Gemini 网页标签页当前未打开。' };
          const client = await createCdpClient(tab.wsUrl, { WebSocketImpl, signal });
          handle = { client, cdpSessionId: undefined, release: async () => { try { client.close(); } catch (_) {} } };
        } else {
          const browserClient = await getBrowserClient(transport.wsUrl, signal);
          const targetsRes = await browserClient.send('Target.getTargets', {});
          const infos = Array.isArray(targetsRes && targetsRes.targetInfos) ? targetsRes.targetInfos : [];
          const chosen = selectMatchingGeminiTab(infos.filter((t) => t && t.type === 'page' && isGeminiUrl(t.url)), binding);
          if (!chosen) return { ok: false, status: 'tab_not_open', pulledCount: 0, message: '对应的 Gemini 网页标签页当前未打开。' };
          const attached = await browserClient.send('Target.attachToTarget', { targetId: String(chosen.targetId), flatten: true });
          const cdpSessionId = attached && attached.sessionId ? String(attached.sessionId) : undefined;
          handle = {
            client: browserClient,
            cdpSessionId,
            release: async () => {
              try { if (cdpSessionId) await browserClient.send('Target.detachFromTarget', { sessionId: cdpSessionId }); } catch (_) {}
            },
          };
        }

        const snap = await evalJson(handle.client, buildReadConversationTurnsScript(), handle.cdpSessionId);
        if (!snap || snap.busy) {
          return { ok: false, status: 'web_busy', pulledCount: 0, message: 'Gemini 网页端正在生成回复，请完成后再同步。' };
        }
        const dshTurns = typeof getDshConversationTurns === 'function' ? (await getDshConversationTurns(sid)) || [] : [];
        if (isBusy()) return busy;
        // A deferred write may have advanced the DSH watermark during CDP I/O.
        const currentBinding = bindingStore.get(sid);
        if (currentBinding?.chatUrl !== binding.chatUrl) return unbound;
        const rec = reconcileSyncLedger({
          ledger: currentBinding.syncLedger || null,
          webTurns: snap.turns || [],
          dshTurns,
        });

        let pulledCount = 0;
        let nextDshTurnCount = rec.dshTurnCount;
        const shouldPull = rec.newWebTurns.length > 0 && (mode === 'merge' || mode === 'pull_only' || mode === 'pull' || !rec.diverged);
        if (shouldPull && typeof onWebTurnsPulled === 'function') {
          const pullRes = await onWebTurnsPulled(sid, rec.newWebTurns, { chatUrl: binding.chatUrl, mode });
          if (pullRes?.skippedBusy) return busy;
          if (bindingStore.get(sid)?.chatUrl !== binding.chatUrl) return unbound;
          pulledCount = (pullRes && Number.isInteger(pullRes.appendedCount)) ? pullRes.appendedCount : rec.newWebTurns.length;
          if (pullRes && Number.isInteger(pullRes.nextDshTurnCount)) {
            nextDshTurnCount = pullRes.nextDshTurnCount;
          } else {
            nextDshTurnCount += pulledCount;
          }
        }

        const { resolvedDiverged } = commitPulledWebTurns(bindingStore, sid, currentBinding, rec, {
          mode,
          shouldPull,
          pulledCount,
          nextDshTurnCount,
        });
        return {
          ok: true,
          status: resolvedDiverged ? 'diverged' : (pulledCount > 0 ? 'pulled' : rec.status),
          pulledCount,
          webAheadCount: rec.newWebTurns.length,
          dshAheadCount: rec.newDshTurns.length,
          diverged: resolvedDiverged,
          divergence: resolvedDiverged ? rec.divergence : null,
          chatUrl: binding.chatUrl,
        };
      } finally {
        if (handle) await handle.release().catch(() => {});
        if (sessionSyncLocks.get(sid) === syncPromise) sessionSyncLocks.delete(sid);
        releaseSync();
      }
    },
    async resolveModel(provider = GEMINI_CDP_PROVIDER_ID, model = GEMINI_CDP_MODEL_ID) {
      return {
        ...modelInfo(provider, model || GEMINI_CDP_MODEL_ID),
        context: { contextWindow: 1000000 },
        defaultMaxTokens: 8192,
      };
    },
    async prepareCall(provider = GEMINI_CDP_PROVIDER_ID, model = GEMINI_CDP_MODEL_ID, signal) {
      const resolved = await this.resolveModel(provider, model, signal);
      return {
        model: resolved,
        stream: (options) => this.stream(options),
      };
    },
    async *stream(options) {
      const signal = options && options.signal;
      const sessionId = options && options.sessionId ? String(options.sessionId) : '';
      const msgs = Array.isArray(options && options.messages) ? options.messages : [];
      const existingActiveTurn = sessionId ? activeTurns.get(sessionId) : null;
      const isContinuation = Boolean(existingActiveTurn && isToolContinuationMessages(msgs, existingActiveTurn));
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
              retryable: false,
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
                retryable: false,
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
      let stepTextBuffer = '';

      try {
        if (isContinuation) {
          turn = existingActiveTurn;
          const { active: newActiveInj, passive: newPassiveInj } = extractMidTurnInjections(
            msgs,
            turn.lastObservedMsgCount,
            turn.seenInjectionHashes,
          );
          turn.lastObservedMsgCount = msgs.length;
          if (newActiveInj.length > 0) {
            turn.pendingInjections.push(...newActiveInj);
          }
          if (newPassiveInj.length > 0 && sessionId) {
            pendingSessionInjections.set(sessionId, newPassiveInj.slice(-2));
          }
        } else {
          while (sessionStartLocks.has(sessionId)) {
            try { await sessionStartLocks.get(sessionId); } catch (_) { /* ignore */ }
            if (signal && signal.aborted) {
              yield { type: 'finish', reason: { kind: 'cancelled' } };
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

          if (sessionId && activeTurns.has(sessionId)) {
            await disposeActiveTurn(sessionId, { clearReplay: true });
          }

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
          const binding = sessionId ? bindingStore.get(sessionId) : null;
          const queuedPassive = sessionId && pendingSessionInjections.has(sessionId)
            ? pendingSessionInjections.get(sessionId)
            : [];
          if (sessionId) pendingSessionInjections.delete(sessionId);
          const { promptText, mentionName, outboundImages, systemHash } = buildGeminiOutboundPrompt({
            messages: msgs,
            system: options && options.system,
            binding,
            sessionId,
            sessionAlias,
            sessionMeta,
            mcpMentionName,
            queuedPassiveInjections: queuedPassive,
            resolveAttachmentPath,
          });

          const targetHandle = await acquireTargetSession(binding, signal);
          const { tab, client, cdpSessionId } = targetHandle;
          turn = {
            sessionId,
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
            emittedText: '',
            lastText: '',
            emittedThoughts: '',
            lastThoughts: '',
            latestHref: tab.url,
            latestTitle: tab.title,
            stableSince: null,
            waitDeadline: Date.now() + maxWaitMs,
            systemHash: systemHash || (binding && binding.lastSystemHash) || '',
            pendingToolCalls: [],
            emittedToolCallIds: new Set(),
            lastObservedMsgCount: msgs.length,
            seenInjectionHashes: new Set(),
            pendingInjections: [],
            pendingImages: [],
            injectionDrainCount: 0,
            wakeResolvers: [],
            hadToolCalls: false,
          };
          if (sessionId) activeTurns.set(sessionId, turn);
          if (releaseStartLock) {
            releaseStartLock();
            releaseStartLock = null;
          }

          const readyDeadline = Date.now() + Math.max(readyTimeoutMs, 60000);
          let readyState = null;
          let settledHistoryChecks = 0;
          let prevHistCount = -1;
          while (Date.now() < readyDeadline) {
            if (signal && signal.aborted) break;
            readyState = await evalJson(client, buildReadyAndBaselineScript(), cdpSessionId);
            if (readyState && readyState.ready && !readyState.busy) {
              if (!targetHandle.openedExistingChat) break;
              const docDone = !readyState.readyState || readyState.readyState === 'complete';
              const curCount = Number(readyState.responseCount) || 0;
              if (docDone && curCount === prevHistCount && (curCount > 0 || settledHistoryChecks >= 2)) {
                break;
              }
              settledHistoryChecks = curCount === prevHistCount ? (settledHistoryChecks + 1) : 0;
              prevHistCount = curCount;
            }
            await sleep(pollIntervalMs, signal);
          }

          if (signal && signal.aborted) {
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: 'Aborted before sending prompt.', code: 'ABORTED' } },
            };
            return;
          }
          if (!readyState || !readyState.ready) {
            if (readyState && readyState.needsLogin) {
              throw new Error('Chrome 中的 Gemini 页面尚未登录 Google 账号，请先在 Chrome 登录 https://gemini.google.com 后重试。');
            }
            throw new Error('Gemini 网页输入框未就绪（请确认已在 Chrome 中登录 https://gemini.google.com）。');
          }
          if (readyState.busy) {
            throw new Error('对应的 Gemini 网页标签页正在生成回复，请等待完成后重试。');
          }

          turn.baselineCount = Number(readyState.responseCount) || 0;
          turn.baselineResponseIds = Array.isArray(readyState.responseIds) ? readyState.responseIds.filter(Boolean) : [];
          turn.baselineTextHeads = Array.isArray(readyState.responseTextHeads) ? readyState.responseTextHeads.filter(Boolean) : [];
          turn.latestHref = readyState.href || tab.url;
          turn.latestTitle = readyState.title || tab.title;

          if (turn.baselineCount > 0) {
            turn.binding = await pullWebTurnsBeforePush(sessionId, binding, client, cdpSessionId);
          }

          const switchRes = await switchGeminiWebModelIfNeeded(client, cdpSessionId, options && options.model, signal);
          if (switchRes && switchRes.skipped && discoveredWebModels.length === 0) {
            await probeModelMenuOnPage(client, cdpSessionId, signal);
          }

          const effectiveMention = mentionName || (turn.baselineCount === 0 && isGeminiBlankAppUrl(turn.latestHref) && mcpMentionName ? mcpMentionName : '');
          let uploadCleanup = null;
          let finalPromptText = promptText;
          try {
            if (Array.isArray(outboundImages) && outboundImages.length > 0) {
              const upRes = await uploadImagesToComposer(client, cdpSessionId, outboundImages, signal);
              uploadCleanup = upRes.cleanup;
              if (!upRes.uploaded) {
                const fallbackManifest = formatImageDeliveryManifest(upRes.items, {
                  source: 'user-attachment',
                  delivery: 'path-only',
                  nonUser: false,
                });
                finalPromptText = finalPromptText.replace(/<dsh-image-manifest\b[^>]*>[\s\S]*?<\/dsh-image-manifest>/u, fallbackManifest);
              }
            }
            await insertAndSendToComposer(client, cdpSessionId, finalPromptText, effectiveMention, signal);
          } finally {
            if (typeof uploadCleanup === 'function') uploadCleanup();
          }
          turn.waitDeadline = Date.now() + maxWaitMs;
        }

        let consecutiveEvalErrors = 0;
        while (Date.now() < turn.waitDeadline) {
          if (signal && signal.aborted) {
            await evalJson(turn.client, buildClickStopScript(), turn.cdpSessionId).catch(() => {});
            if (reasoningBlockOpen) {
              yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
              reasoningBlockOpen = false;
            }
            if (textBlockOpen) {
              yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: stepTextBuffer } };
              textBlockOpen = false;
            }
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: 'Aborted by user.', code: 'ABORTED' } },
            };
            return;
          }

          if (turn.pendingToolCalls.length > 0) {
            if (reasoningBlockOpen) {
              yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
              reasoningBlockOpen = false;
              stepThoughtsBuffer = '';
            }
            if (textBlockOpen) {
              yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: stepTextBuffer } };
              textBlockOpen = false;
              stepTextBuffer = '';
            }
            const batch = turn.pendingToolCalls.splice(0, turn.pendingToolCalls.length);
            turn.hadToolCalls = true;
            for (const tc of batch) {
              if (turn.emittedToolCallIds) turn.emittedToolCallIds.add(tc.callId);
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
            ownsTurnForCleanup = false;
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }

          await waitTurnTick(turn, pollIntervalMs, signal);
          if ((signal && signal.aborted) || turn.pendingToolCalls.length > 0) continue;

          let snap;
          try {
            snap = await evalJson(turn.client, buildReadResponseScript(turn.baselineCount, turn.baselineResponseIds, turn.baselineTextHeads), turn.cdpSessionId);
            consecutiveEvalErrors = 0;
          } catch (evalErr) {
            consecutiveEvalErrors += 1;
            const clientOpen = turn.client && typeof turn.client.isOpen === 'function' ? turn.client.isOpen() : true;
            if (!clientOpen || consecutiveEvalErrors >= 3) {
              throw evalErr;
            }
            continue;
          }
          if (!snap) continue;
          if (snap.href) turn.latestHref = snap.href;
          if (snap.title) turn.latestTitle = snap.title;

          if (snap.pageError && !turn.lastText && !turn.hadToolCalls && !snap.busy) {
            throw new Error(`Gemini 网页端返回错误提示：${snap.pageError}`);
          }

          const nextThoughts = typeof snap.thoughts === 'string' ? snap.thoughts : '';
          if (nextThoughts && nextThoughts !== turn.lastThoughts && !textBlockOpen) {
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
            turn.stableSince = null;
          }

          const nextText = typeof snap.text === 'string' ? snap.text : '';
          if (nextText && nextText !== turn.lastText) {
            let delta = computeStreamingTextDelta(turn.emittedText, nextText);
            if (!delta && turn.emittedText && !turn.emittedText.startsWith(nextText) && (!textBlockOpen || !snap.busy)) {
              turn.emittedText = '';
              delta = nextText;
            }
            if (delta) {
              if (reasoningBlockOpen) {
                yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
                reasoningBlockOpen = false;
                stepThoughtsBuffer = '';
              }
              if (!textBlockOpen) {
                textBlockOpen = true;
                textBlockIndex = nextBlockIndex++;
                stepTextBuffer = '';
                yield { type: 'block-start', index: textBlockIndex, blockType: 'text' };
              }
              turn.emittedText += delta;
              stepTextBuffer += delta;
              yield { type: 'text-delta', index: textBlockIndex, text: delta };
            }
            turn.lastText = nextText;
            turn.stableSince = null;
          } else if (snap.hasNew && !snap.busy && (turn.lastText || turn.hadToolCalls) && turn.pendingToolCalls.length === 0) {
            const requiredStableMs = turn.lastText ? stableMs : postToolEmptyGraceMs;
            if (turn.stableSince === null) {
              turn.stableSince = Date.now();
            } else if (Date.now() - turn.stableSince >= requiredStableMs) {
              const hasQueuedInjections = Boolean(turn.pendingInjections && turn.pendingInjections.length > 0);
              const hasQueuedImages = Boolean(turn.pendingImages && turn.pendingImages.length > 0);
              if ((hasQueuedInjections || hasQueuedImages) && turn.injectionDrainCount < 3) {
                const queuedBatch = hasQueuedInjections ? turn.pendingInjections.splice(0, turn.pendingInjections.length) : [];
                const queuedImages = hasQueuedImages ? turn.pendingImages.splice(0, turn.pendingImages.length) : [];
                const passiveBatch = sessionId && pendingSessionInjections.has(sessionId)
                  ? pendingSessionInjections.get(sessionId)
                  : [];
                if (sessionId) pendingSessionInjections.delete(sessionId);
                const injectionText = formatQueuedInjectionsPrompt([...passiveBatch, ...queuedBatch]);
                if (injectionText || queuedImages.length > 0) {
                  if (reasoningBlockOpen) {
                    yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
                    reasoningBlockOpen = false;
                    stepThoughtsBuffer = '';
                  }
                  if (textBlockOpen) {
                    const settledText = turn.lastText || turn.emittedText;
                    const tailDelta = settledText ? computeStreamingTextDelta(turn.emittedText, settledText) : '';
                    if (tailDelta) {
                      turn.emittedText += tailDelta;
                      stepTextBuffer += tailDelta;
                      yield { type: 'text-delta', index: textBlockIndex, text: tailDelta };
                    }
                    const finalBlockText = (settledText && turn.emittedText === stepTextBuffer) ? settledText : stepTextBuffer;
                    yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: finalBlockText } };
                    textBlockOpen = false;
                    stepTextBuffer = '';
                  }
                  const nextBaseline = await evalJson(turn.client, buildReadyAndBaselineScript(), turn.cdpSessionId);
                  if (nextBaseline && nextBaseline.ready && !nextBaseline.busy) {
                    resetTurnStreamingState(turn, nextBaseline);
                    turn.injectionDrainCount += 1;
                    let drainUploadCleanup = null;
                    try {
                      let imageManifest = '';
                      if (queuedImages.length > 0) {
                        const upRes = await uploadImagesToComposer(turn.client, turn.cdpSessionId, queuedImages, signal);
                        drainUploadCleanup = upRes.cleanup;
                        imageManifest = formatImageDeliveryManifest(upRes.items, {
                          source: 'read_image',
                          delivery: upRes.uploaded ? 'cdp-native-upload' : 'path-only',
                          nonUser: true,
                        });
                      }
                      const followupPrompt = [injectionText, imageManifest].filter(Boolean).join('\n\n');
                      await insertAndSendToComposer(turn.client, turn.cdpSessionId, followupPrompt, '', signal);
                    } finally {
                      if (typeof drainUploadCleanup === 'function') drainUploadCleanup();
                    }
                    turn.waitDeadline = Date.now() + maxWaitMs;
                    continue;
                  }
                }
              }
              break;
            }
          } else if (snap.busy) {
            turn.stableSince = null;
          }
        }

        const finalText = turn.lastText || turn.emittedText;
        if (!finalText && !turn.hadToolCalls) {
          throw new Error('等待 Gemini 网页端回复超时，未捕获到新回复内容。');
        }

        if (reasoningBlockOpen) {
          yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
          reasoningBlockOpen = false;
        }
        if (textBlockOpen) {
          const tailDelta = finalText ? computeStreamingTextDelta(turn.emittedText, finalText) : '';
          if (tailDelta) {
            turn.emittedText += tailDelta;
            stepTextBuffer += tailDelta;
            yield { type: 'text-delta', index: textBlockIndex, text: tailDelta };
          }
          const finalBlockText = (finalText && turn.emittedText === stepTextBuffer) ? finalText : stepTextBuffer;
          yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: finalBlockText } };
          textBlockOpen = false;
        } else if (finalText && (!turn.emittedText || (finalText !== turn.emittedText && !turn.emittedText.startsWith(finalText)))) {
          textBlockIndex = nextBlockIndex++;
          yield { type: 'block-start', index: textBlockIndex, blockType: 'text' };
          turn.emittedText = finalText;
          yield { type: 'text-delta', index: textBlockIndex, text: finalText };
          yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: finalText } };
        }

        if (sessionId) {
          const nextChatUrl = isGeminiChatUrl(turn.latestHref)
            ? turn.latestHref
            : (turn.binding && turn.binding.chatUrl) || (isGeminiUrl(turn.latestHref) ? turn.latestHref : GEMINI_APP_URL);
          const syncableList = collectSyncableMessages(msgs);
          const syncedCount = syncableList.length + (finalText ? 1 : 0);
          const latestUserIdx = findLastGenuineUserIndex(syncableList);
          const latestUserText = latestUserIdx >= 0 ? syncableList[latestUserIdx].text : '';
          const dshPairCount = typeof getDshConversationTurns === 'function'
            ? ((await Promise.resolve(getDshConversationTurns(sessionId)).catch(() => [])) || []).length + (finalText ? 1 : 0)
            : Math.ceil(syncedCount / 2);
          commitCompletedDshTurn(bindingStore, sessionId, {
            binding: turn.binding,
            chatUrl: nextChatUrl,
            tabId: turn.tab.id,
            title: turn.latestTitle,
            systemHash: turn.systemHash,
            latestUserText,
            finalText: finalText || '',
            webTurnIdx: turn.baselineCount,
            dshPairCount,
            syncedCount,
          });
        }

        yield { type: 'finish', reason: { kind: 'stop' } };
      } catch (err) {
        if (sharedBrowserClient && !sharedBrowserClient.isOpen()) {
          sharedBrowserClient = null;
        }
        if (reasoningBlockOpen) {
          yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepThoughtsBuffer } };
        }
        if (textBlockOpen) {
          yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: stepTextBuffer } };
        }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: (err && err.message) || String(err),
              code: 'CDP_ERROR',
            },
          },
        };
      } finally {
        if (releaseStartLock) {
          releaseStartLock();
          releaseStartLock = null;
        }
        if (ownsTurnForCleanup && turn) {
          if (sessionId && activeTurns.get(sessionId) === turn) {
            await disposeActiveTurn(sessionId, { clearReplay: true });
          } else if (turn.targetHandle) {
            try { await turn.targetHandle.release(); } catch (_) { /* ignore */ }
          }
        }
      }
    },
  };

  return adapter;
}
