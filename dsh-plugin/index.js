// Gemini Web host: native DSH synchronization, model adapter and session tool bridge.
import crypto from 'node:crypto';
import path from 'node:path';

import { createBridgeRuntime } from './bridge/session-pool.js';
import { hashText, isSyntheticSystemUserMessage, normalizeForHash } from './sync/envelope.js';
import { commitPulledWebTurns } from './sync/ledger.js';
import { BRIDGE_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from './rpc-contract.js';
import {
  DEFAULT_DEDICATED_CDP_URL,
  GEMINI_CDP_PROVIDER_ID,
  createGeminiBindingStore,
  createGeminiCdpLlmAdapter,
  isDeepFrozenLoopRequest,
  launchDedicatedChrome,
  listGeminiTabs,
  resolveDedicatedChromeProfileDir,
} from './gemini-cdp-llm.js';
import { createAuxiliaryModelRouter } from './llm/router.js';

export { createBridgeRuntime };
export { BRIDGE_VERSION } from './mcp-server.js';
export const name = PACKAGE_NAME;
export const inject = ['agents', 'tools'];

export function createWebTurnWriter(ctx, {
  geminiBindingStore,
  activeAgentSteps = new Map(),
  hasActiveTurn = () => false,
} = {}) {
  const writeLocks = new Map();
  const deferredWebTurns = new Map();
  const deferredMeta = new Map();
  const flushTimers = new Map();
  let disposed = false;

  function getLiveSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    try {
      const sessionsSvc = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions;
      if (sessionsSvc && typeof sessionsSvc.get === 'function') {
        const s = sessionsSvc.get(sid);
        if (s) return s;
      }
    } catch (_) { /* fallback below */ }
    try {
      const agent = ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(sid) : null;
      return (agent && agent.session) || null;
    } catch (_) {
      return null;
    }
  }

  function extractTextFromDshMessage(msg) {
    if (!msg) return '';
    if (typeof msg.content === 'string') return msg.content.trim();
    if (!Array.isArray(msg.content)) return '';
    return msg.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  function getDshConversationTurns(sessionId) {
    const session = getLiveSession(sessionId);
    if (!session || typeof session.deriveMessages !== 'function') return [];
    let messages = [];
    try {
      messages = session.deriveMessages() || [];
    } catch (_) {
      return [];
    }
    const pairs = [];
    let pendingUser = null;
    for (const m of messages) {
      if (!m) continue;
      if (m.role === 'user') {
        const text = extractTextFromDshMessage(m);
        if (!text || isSyntheticSystemUserMessage(text)) continue;
        if (pendingUser !== null) {
          pairs.push({ index: pairs.length, userText: pendingUser, assistantText: '' });
        }
        pendingUser = text;
      } else if (m.role === 'assistant') {
        const text = extractTextFromDshMessage(m);
        if (!text) continue;
        if (pendingUser !== null) {
          pairs.push({ index: pairs.length, userText: pendingUser, assistantText: text });
          pendingUser = null;
        } else if (pairs.length > 0) {
          pairs[pairs.length - 1].assistantText = `${pairs[pairs.length - 1].assistantText}\n\n${text}`.trim();
        }
      }
    }
    return pairs;
  }

  function readTurnBoundary(session) {
    try {
      return session && typeof ctx.agents?.turnBoundaryOf === 'function' ? ctx.agents.turnBoundaryOf(session) : {};
    } catch (err) {
      // A failed projection is not evidence of a closed turn.
      ctx.logger?.warn?.(`[gemini] Cannot verify turn boundary for ${session.id}: ${err.message}`);
      return null;
    }
  }

  function isSessionTurnOpen(sessionId, b = readTurnBoundary(getLiveSession(sessionId))) {
    const sid = String(sessionId || '').trim();
    return !b || b.openTurnStartSeq != null || b.lastStepBoundary?.kind === 'start'
      || (activeAgentSteps.get(sid) || 0) > 0 || hasActiveTurn(sid) || ctx.agents?.get?.(sid)?.status === 'running';
  }

  function enqueue(sid, turns) {
    const pending = deferredWebTurns.get(sid) || new Map();
    const before = pending.size;
    for (const t of turns) {
      const user = t.userHash || hashText(normalizeForHash(t.userText));
      const assistant = t.assistantHash || hashText(normalizeForHash(t.assistantText));
      const key = `${user}:${assistant}`;
      if (!pending.has(key)) pending.set(key, t);
    }
    deferredWebTurns.set(sid, pending);
    return pending.size - before;
  }

  function recordDeferredMeta(sid, meta) {
    if (!meta || !meta.rec) return;
    const prevMeta = deferredMeta.get(sid);
    if (prevMeta && prevMeta.rec) {
      const seen = new Set();
      const mergedNewWebTurns = [];
      for (const t of [...(prevMeta.rec.newWebTurns || []), ...(meta.rec.newWebTurns || [])]) {
        const key = `${t.userHash || ''}:${t.assistantHash || ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          mergedNewWebTurns.push(t);
        }
      }
      deferredMeta.set(sid, {
        rec: {
          ...meta.rec,
          newWebTurns: mergedNewWebTurns,
          webTurnCount: Math.max(prevMeta.rec.webTurnCount || 0, meta.rec.webTurnCount || 0),
          dshTurnCount: Math.max(prevMeta.rec.dshTurnCount || 0, meta.rec.dshTurnCount || 0),
        },
        mode: meta.mode || prevMeta.mode || 'pull_before_push',
        chatUrl: meta.chatUrl || prevMeta.chatUrl || '',
        binding: meta.binding || prevMeta.binding || null,
      });
    } else {
      deferredMeta.set(sid, {
        rec: meta.rec,
        mode: meta.mode || 'pull_before_push',
        chatUrl: meta.chatUrl || '',
        binding: meta.binding || null,
      });
    }
  }

  function advanceDeferredWatermark(sid, nextDshTurnCount, turns) {
    // pull_before_push already committed the web entries. Only advance DSH counters.
    const binding = geminiBindingStore?.get(sid);
    const ledger = binding?.syncLedger;
    if (!ledger) return;
    const dshTurnCount = Math.max(ledger.watermark?.dshTurnCount || 0, nextDshTurnCount);
    const addedMessages = turns.reduce((n, t) => n + Number(Boolean(t.userText)) + Number(Boolean(t.assistantText)), 0);
    geminiBindingStore.set(sid, {
      syncLedger: { ...ledger, watermark: { ...ledger.watermark, dshTurnCount } },
      ...(Number.isInteger(binding.lastSyncedCount) ? { lastSyncedCount: binding.lastSyncedCount + addedMessages } : {}),
    });
  }

  function buildTurnEvents(turns, lastTurn) {
    const events = [];
    for (const t of turns) {
      lastTurn += 1;
      events.push(['turn/start', { turn: lastTurn }]);
      if (t.userText) {
        events.push([
          'user/message',
          {
            id: `websync_u_${crypto.randomBytes(6).toString('hex')}`,
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: t.userText }],
          },
          { surfaceOp: 'append' },
        ]);
      }
      if (t.assistantText) {
        events.push(['step/start', { turn: lastTurn, step: 1 }]);
        events.push([
          'assistant/message',
          {
            turn: lastTurn,
            step: 1,
            message: {
              id: `websync_a_${crypto.randomBytes(6).toString('hex')}`,
              role: 'assistant',
              source: { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'gemini-web-sync' },
              content: [{ type: 'text', text: t.assistantText }],
            },
            stream: [],
          },
          { surfaceOp: 'append' },
        ]);
        events.push(['step/end', { turn: lastTurn, step: 1 }]);
      }
      events.push(['turn/end', { turn: lastTurn, reason: { kind: 'completed' } }]);
    }
    return events;
  }

  async function appendWebTurnsToDshSession(sessionId, webTurns, meta = {}) {
    const sid = String(sessionId || '').trim();
    const lock = writeLocks.get(sid) || { tail: Promise.resolve() };
    writeLocks.set(sid, lock);
    const write = lock.tail.then(async () => {
      if (disposed || writeLocks.get(sid) !== lock) throw new Error('DSH 会话已关闭。');
      // Read the pending queue under the same lock as normal pulls. Two idle signals
      // cannot consume the same batch, and a failed append leaves the queue intact.
      const queued = meta?.flushDeferred ? deferredWebTurns.get(sid) : null;
      const turns = queued ? [...queued.values()] : (Array.isArray(webTurns) ? webTurns : []).filter((t) => t && (t.userText || t.assistantText));
      if (!turns.length) {
        if (meta?.flushDeferred) deferredMeta.delete(sid);
        return { appendedCount: 0, nextDshTurnCount: getDshConversationTurns(sid).length };
      }
      const session = getLiveSession(sid);
      if (typeof session?.append !== 'function') throw new Error('未找到可写入的 DSH 会话。');
      // Session.append is synchronous. Commit all complete turns in one batch: no
      // awaits or partial pull commits between the final boundary check and append.
      const boundary = readTurnBoundary(session);
      if (isSessionTurnOpen(sid, boundary)) {
        const result = { appendedCount: 0, nextDshTurnCount: getDshConversationTurns(sid).length };
        if (meta?.deferIfOpen) {
          const deferredCount = enqueue(sid, turns);
          recordDeferredMeta(sid, meta);
          return { ...result, deferredCount };
        }
        return { ...result, deferredCount: 0, skippedBusy: true };
      }
      const lastTurn = Number.isInteger(boundary.lastTurn) ? boundary.lastTurn : getDshConversationTurns(sid).length;
      session.append(buildTurnEvents(turns, lastTurn));
      const nextDshTurnCount = getDshConversationTurns(sid).length;
      if (queued) {
        const metaRec = deferredMeta.get(sid);
        deferredWebTurns.delete(sid);
        deferredMeta.delete(sid);
        if (metaRec && metaRec.rec && geminiBindingStore) {
          const curBinding = geminiBindingStore.get(sid) || metaRec.binding;
          const prevWm = curBinding?.syncLedger?.watermark || {};
          const mergedWebTurnCount = Math.max(prevWm.webTurnCount || 0, metaRec.rec.webTurnCount || 0);
          const mergedDshTurnCount = Math.max(prevWm.dshTurnCount || 0, nextDshTurnCount || 0);
          commitPulledWebTurns(
            geminiBindingStore,
            sid,
            curBinding,
            { ...metaRec.rec, webTurnCount: mergedWebTurnCount },
            {
              mode: metaRec.mode || 'pull_before_push',
              shouldPull: true,
              pulledCount: turns.length,
              nextDshTurnCount: mergedDshTurnCount,
            },
          );
        } else {
          advanceDeferredWatermark(sid, nextDshTurnCount, turns);
        }
      }
      try {
        const sessionsSvc = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions;
        await sessionsSvc?.flush?.(session);
      } catch (err) {
        ctx.logger?.warn?.(`[gemini] Session ${sid} was appended but flush failed: ${err.message}`);
      }
      return { appendedCount: turns.length, nextDshTurnCount };
    });
    // A rejected write must not poison later writes for the same session.
    const tail = write.catch(() => {});
    lock.tail = tail;
    try {
      return await write;
    } finally {
      if (lock.tail === tail && writeLocks.get(sid) === lock) writeLocks.delete(sid);
    }
  }

  async function flushDeferredWebTurns(sid) {
    if (!deferredWebTurns.has(sid) || isSessionTurnOpen(sid)) {
      return { appendedCount: 0, nextDshTurnCount: getDshConversationTurns(sid).length };
    }
    return appendWebTurnsToDshSession(sid, [], { deferIfOpen: false, flushDeferred: true });
  }

  function scheduleFlushDeferredWebTurns(sid) {
    if (disposed || !deferredWebTurns.has(sid) || flushTimers.has(sid)) return;
    // turn-stopping runs before turn/end. If still busy, the next idle event retries.
    const timer = setTimeout(() => {
      flushTimers.delete(sid);
      flushDeferredWebTurns(sid).catch((err) => ctx.logger?.warn?.(`[gemini] Deferred write for ${sid} failed: ${err.message}`));
    }, 10);
    timer.unref?.();
    flushTimers.set(sid, timer);
  }

  function clearSession(sid) {
    clearTimeout(flushTimers.get(sid));
    flushTimers.delete(sid);
    deferredWebTurns.delete(sid);
    deferredMeta.delete(sid);
    writeLocks.delete(sid);
  }

  function dispose() {
    disposed = true;
    for (const timer of flushTimers.values()) clearTimeout(timer);
    flushTimers.clear();
    deferredWebTurns.clear();
    deferredMeta.clear();
    writeLocks.clear();
  }

  return {
    isSessionTurnOpen, getDshConversationTurns, appendWebTurnsToDshSession,
    flushDeferredWebTurns, scheduleFlushDeferredWebTurns, clearSession, dispose,
  };
}

export function apply(ctx, config = {}) {
  const runtime = createBridgeRuntime(ctx, config);
  const { mcpServer } = runtime;

  // Lifecycle: start loopback HTTP server and tear down on plugin unload
  ctx.effect(() => {
    let disposed = false;
    mcpServer.start()
      .then((info) => {
        if (disposed) {
          mcpServer.close().catch(() => {});
          return;
        }
        runtime.serverError = null;
        runtime.persistStateFile(info.port);
        ctx.logger?.info?.(`[localmcp-bridge] 会话工具桥接 MCP 已启动：${info.url}`);
      })
      .catch((err) => {
        runtime.serverError = (err && err.message) || String(err);
        ctx.logger?.warn?.(`[localmcp-bridge] failed to start MCP HTTP server on 127.0.0.1:${runtime.port}: ${runtime.serverError}`);
      });

    return () => {
      disposed = true;
      mcpServer.close().catch(() => {});
    };
  }, 'localmcp-bridge: http-server');

  // Observe live agent disposal & tool catalog changes
  ctx.on('tools/change', () => runtime.bumpEpoch());
  ctx.on('api-session/activity', (sessionId, updatedAt) => runtime.recordSessionActivity(sessionId, updatedAt));
  ctx.on('api-session/added', (summary) => {
    if (summary && summary.sessionId && typeof summary.updatedAt === 'number') {
      runtime.recordSessionActivity(summary.sessionId, summary.updatedAt);
    }
    if (summary && summary.sessionId) scheduleAutoPull(summary.sessionId, 1500);
  });
  ctx.on('agent/created', (payload) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    if (sid) scheduleAutoPull(sid, 1200);
  });

  // Zero-regex Host-level classification of main AgentLoop turns vs plugin auxiliary calls:
  // DSH deep-freezes AgentLoop GenerateOptions (`markAgentLoopRequest`) and fires `agent/pre-step`
  // strictly for main conversation steps; hand-built plugin calls (auto-title, Timeline, compaction,
  // translation, future hooks) are neither frozen nor originated from `agent/pre-step`.
  const activeAgentSteps = new Map();
  const stepAbortCleanups = new Map();
  let seenFrozenLoopRequest = false;
  const clearStepActive = (sid) => {
    if (!sid) return;
    activeAgentSteps.delete(sid);
    const cleanups = stepAbortCleanups.get(sid);
    if (cleanups) {
      stepAbortCleanups.delete(sid);
      for (const fn of cleanups) {
        try { fn(); } catch (_) { /* ignore */ }
      }
    }
  };
  const markStepActive = (sid, signal) => {
    if (!sid) return;
    activeAgentSteps.set(sid, (activeAgentSteps.get(sid) || 0) + 1);
    if (signal && typeof signal.addEventListener === 'function') {
      const onAbort = () => clearStepActive(sid);
      const cleanup = () => {
        if (typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };
      let cleanups = stepAbortCleanups.get(sid);
      if (!cleanups) {
        cleanups = new Set();
        stepAbortCleanups.set(sid, cleanups);
      }
      cleanups.add(cleanup);
      signal.addEventListener('abort', onAbort, { once: true });
    }
  };
  ctx.on('agent/pre-step', async (payload, next) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    const isTargetCdp = payload && payload.modelSelection && payload.modelSelection.provider === GEMINI_CDP_PROVIDER_ID;
    if (sid && isTargetCdp) markStepActive(sid, payload.signal);
    return next();
  });
  ctx.on('agent/request-finish', async (payload, next) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    if (sid) clearStepActive(sid);
    return next();
  });

  // Register native DSH LLM Adapter: Gemini Web (Chrome CDP)
  const geminiBindingsFile = config.geminiBindingsFile
    ? path.resolve(config.geminiBindingsFile)
    : (runtime.stateFile ? path.join(path.dirname(runtime.stateFile), 'localmcp-gemini-cdp-bindings.json') : undefined);
  const geminiBindingStore = createGeminiBindingStore({ stateFile: geminiBindingsFile });
  // Tool exposure is driven by Gemini Web chat bindings: attach the persistent binding store
  // to the session pool so active/dormant rows and MCP tools derive from it automatically.
  runtime.setBindingStore(geminiBindingStore);

  const emitModelsUpdated = () => {
    try {
      ctx.emit?.('llm/models-updated', GEMINI_CDP_PROVIDER_ID);
    } catch (_) { /* ignore */ }
  };

  function validateOptionalLoopbackCdpUrl(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return '';
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      throw new Error(`CDP 地址格式无效：${trimmed}`);
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
      throw new Error('CDP 地址仅支持 http / https / ws / wss 协议。');
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
      throw new Error(`出于安全考虑，CDP 地址仅允许本机回环地址（127.0.0.1 / localhost / [::1]），收到：${parsed.hostname}`);
    }
    return trimmed;
  }

  function getRuntimeSettings() {
    const saved = geminiBindingStore.getMeta('runtimeSettings');
    const obj = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
    return {
      cdpUrl: (typeof obj.cdpUrl === 'string' && obj.cdpUrl.trim())
        || (typeof config.cdpUrl === 'string' && config.cdpUrl.trim())
        || (typeof process.env.LOCALMCP_CDP_URL === 'string' && process.env.LOCALMCP_CDP_URL.trim())
        || '',
      mcpMentionName: (typeof obj.mcpMentionName === 'string' && obj.mcpMentionName.trim())
        || (typeof config.mcpMentionName === 'string' && config.mcpMentionName.trim())
        || '',
      chromeBin: (typeof obj.chromeBin === 'string' && obj.chromeBin.trim())
        || (typeof config.chromeBin === 'string' && config.chromeBin.trim())
        || (typeof process.env.LOCALMCP_CHROME_BIN === 'string' && process.env.LOCALMCP_CHROME_BIN.trim())
        || '',
      chromeProfileDir: (typeof obj.chromeProfileDir === 'string' && obj.chromeProfileDir.trim())
        || (typeof config.chromeProfileDir === 'string' && config.chromeProfileDir.trim())
        || (typeof process.env.LOCALMCP_CHROME_PROFILE_DIR === 'string' && process.env.LOCALMCP_CHROME_PROFILE_DIR.trim())
        || '',
      port: runtime.port,
    };
  }
  const auxRouter = createAuxiliaryModelRouter({
    ctx,
    bindingStore: geminiBindingStore,
    providerId: GEMINI_CDP_PROVIDER_ID,
    defaultTabFallback: Boolean(config.auxiliaryTabFallback),
  });
  const getAuxRoutingConfig = () => auxRouter.getConfig();
  const setAuxRoutingConfig = (next) => auxRouter.setConfig(next);
  const listAvailableAuxModels = (llm) => auxRouter.listAvailableModels(llm);
  const resolveAuxiliaryFallbackCandidates = (llm, auxRouting) => auxRouter.resolveCandidates(llm, auxRouting);
  const routeAuxiliaryToApiModel = (options, cls, auxRouting) => auxRouter.routeAuxiliary(options, cls, auxRouting);

  const writer = createWebTurnWriter(ctx, {
    geminiBindingStore,
    activeAgentSteps,
    hasActiveTurn: (sid) => geminiAdapter.hasActiveTurn(sid),
  });
  const { getDshConversationTurns, isSessionTurnOpen, appendWebTurnsToDshSession, scheduleFlushDeferredWebTurns } = writer;
  ctx.effect(() => writer.dispose, 'gemini: web-turn-writer');
  const geminiAdapter = createGeminiCdpLlmAdapter({
    cdpUrl: config.cdpUrl,
    mcpMentionName: config.mcpMentionName,
    auxiliaryTabFallback: config.auxiliaryTabFallback,
    bindingStore: geminiBindingStore,
    getAuxiliaryRouting: getAuxRoutingConfig,
    getRuntimeSettings,
    onModelsUpdated: emitModelsUpdated,
    onBindingCommitted: () => { runtime.refreshPool(); },
    getDshConversationTurns,
    isSessionBusy: isSessionTurnOpen,
    onWebTurnsPulled: appendWebTurnsToDshSession,
    resolveAttachmentPath: (kind, ref) => {
      if (!ref) return '';
      try {
        const attSvc = typeof ctx.get === 'function' ? ctx.get('attachments') : ctx.attachments;
        if (!attSvc) return '';
        if (kind === 'image' && typeof attSvc.imageHostPath === 'function') {
          return String(attSvc.imageHostPath(ref) || '');
        }
        if (kind === 'file' && typeof attSvc.fileHostPath === 'function') {
          return String(attSvc.fileHostPath(ref) || '');
        }
      } catch (_) { /* ignore */ }
      return '';
    },
    ensureSessionExposed: (sessionId) => runtime.ensureSessionExposed(sessionId),
    isMainRequest: (options) => {
      if (isDeepFrozenLoopRequest(options)) {
        seenFrozenLoopRequest = true;
        return true;
      }
      if (seenFrozenLoopRequest) return false;
      const sid = options && options.sessionId ? String(options.sessionId) : '';
      return Boolean(sid && (activeAgentSteps.get(sid) || 0) > 0);
    },
    routeAuxiliary: routeAuxiliaryToApiModel,
  });

  // When a bound session is entered again (agent created / session became visible), quietly pull
  // web-only conversation updates once. Diverged or busy sessions are left for explicit user action.
  const autoPullTimers = new Map();
  const autoPullAttemptAt = new Map();
  function scheduleAutoPull(sessionId, delayMs = 1500) {
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    let binding = null;
    try { binding = geminiBindingStore.get(sid); } catch (_) { binding = null; }
    if (!binding || !binding.chatUrl) return;
    if (geminiAdapter.hasActiveTurn(sid)) return;
    if (autoPullTimers.has(sid)) return;
    const now = Date.now();
    if ((now - (autoPullAttemptAt.get(sid) || 0)) < 5000) return;
    autoPullAttemptAt.set(sid, now);
    const timer = setTimeout(() => {
      autoPullTimers.delete(sid);
      let current = null;
      try { current = geminiBindingStore.get(sid); } catch (_) { current = null; }
      if (!current || !current.chatUrl || geminiAdapter.hasActiveTurn(sid)) return;
      Promise.resolve(geminiAdapter.syncSessionFromWeb(sid, { mode: 'auto_pull' }))
        .then((res) => {
          if (res && res.pulledCount > 0) {
            runtime.refreshPool();
            ctx.logger?.info?.(`[gemini] Auto-pulled ${res.pulledCount} web turn(s) for session ${sid}.`);
          }
        })
        .catch(() => { /* quiet background sync */ });
    }, delayMs);
    timer.unref?.();
    autoPullTimers.set(sid, timer);
  }
  ctx.effect(() => () => {
    for (const timer of autoPullTimers.values()) clearTimeout(timer);
    autoPullTimers.clear();
    autoPullAttemptAt.clear();
  }, 'gemini: auto-pull-on-return timers');

  // Real-time native echo/replay of MCP tool calls back into the active DSH Gemini Web CDP turn:
  // 1. The instant a proxied DSH tool starts via LocalMCP, notify geminiAdapter with its live
  //    resultPromise so DSH immediately renders a native "running" tool card.
  // 2. Short-circuit `tools/pre-execute` and `tools/execute` for those synthetic replay callIds
  //    (awaiting the live resultPromise) with zero double execution and zero duplicate prompts.
  runtime.setToolStartedListener(({ sessionId, toolName, args, resultPromise }) => {
    if (!geminiAdapter.hasActiveTurn(sessionId)) return;
    geminiAdapter.recordExternalToolCall(sessionId, {
      name: toolName,
      arguments: args,
      resultPromise,
    });
  });
  runtime.setImageReadListener((imageMeta) => {
    if (!imageMeta || !imageMeta.sessionId || !geminiAdapter.hasActiveTurn(imageMeta.sessionId)) {
      return { queued: false, position: 0 };
    }
    return geminiAdapter.queueTurnImageDelivery(imageMeta.sessionId, {
      ...imageMeta,
      path: imageMeta.path,
    });
  });
  ctx.on('agent/turn-stopping', (payload) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    if (sid) {
      clearStepActive(sid);
      geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      scheduleFlushDeferredWebTurns(sid);
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('agent/status', ({ agent, status }) => {
    if (agent?.id && status === 'idle') {
      const sid = String(agent.id);
      clearStepActive(sid);
      geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      scheduleFlushDeferredWebTurns(sid);
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('agent/error', (payload) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    if (sid) {
      clearStepActive(sid);
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('agent/disposed', ({ agent }) => {
    runtime.handleAgentDisposed(agent);
    if (agent && agent.id) {
      clearStepActive(String(agent.id));
      writer.clearSession(String(agent.id));
      geminiAdapter.disposeActiveTurn(agent.id).catch(() => {});
      runtime.releaseProvisionalSession(String(agent.id));
    }
  });
  ctx.on('workspace/session-deleted', (req) => {
    const ids = Array.isArray(req && req.sessionIds) ? req.sessionIds : [];
    for (const rawId of ids) {
      const sid = String(rawId || '').trim();
      if (!sid) continue;
      clearStepActive(sid);
      writer.clearSession(sid);
      geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      geminiBindingStore.delete(sid);
      try { runtime.removeSession(sid); } catch (_) { /* ignore */ }
    }
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec && exec.callId && geminiAdapter.hasReplayResult(exec.callId)) {
      return { kind: 'allow' };
    }
    return next();
  });
  ctx.on('tools/execute', async (exec, next) => {
    if (exec && exec.callId && geminiAdapter.hasReplayResult(exec.callId)) {
      const cached = geminiAdapter.consumeReplayResult(exec.callId);
      if (cached) return await cached;
    }
    return next();
  });

  ctx.inject(['llm'], (scope) => {
    scope.effect(() => {
      const llm = scope.get('llm');
      if (!llm || typeof llm.registerAdapter !== 'function') return () => {};
      const dispose = llm.registerAdapter([GEMINI_CDP_PROVIDER_ID], geminiAdapter);
      return () => {
        geminiAdapter.disposeAllActiveTurns().catch(() => {});
        geminiAdapter.closeBrowserConnection();
        if (typeof dispose === 'function') dispose();
      };
    }, 'localmcp-bridge: gemini-cdp-llm');
  });

  // /gemini and its legacy alias share the exact same handler.
  ctx.inject(['commands'], (scope) => {
    const connectorHint = '请将 Gemini Web 中的连接器命名为 LocalMCP。搭配 LocalMCP 网关时，可在网关后台自动导入本机桥接凭据。';
    const command = {
      name: 'gemini',
      description: '管理 DSH 原生 Gemini Web 会话与会话工具桥接 MCP（status / unbind / token / rotate / cdp）',
      input: { hint: '[status|unbind|token|rotate|cdp]' },
      handler: async ({ agent, rawInput }) => {
        const parts = String(rawInput || '').trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'status').toLowerCase();
        const extra = parts[1] || '';

        if (sub === 'bind' || sub === 'expose' || sub === 'add' || sub === 'default') {
          return {
            kind: 'success',
            text: '工具暴露已自动跟随「DSH 会话 ↔ Gemini 网页对话」绑定，无需手动接入、移出或设置默认目标。请在当前会话选择 Gemini Web 模型并发送消息；绑定成功后网页端即可调用本会话工具，后续切换其他模型也不受影响。使用 /gemini status 可查看活跃与休眠会话。',
          };
        }
        if (sub === 'unbind' || sub === 'remove' || sub === 'stop' || sub === 'pause') {
          const sid = agent && agent.id ? String(agent.id) : '';
          if (!sid) {
            return { kind: 'error', text: '无法确定当前 DSH 会话。' };
          }
          writer.clearSession(sid);
          await geminiAdapter.disposeActiveTurn(sid).catch(() => {});
          const removed = geminiBindingStore.delete(sid);
          runtime.refreshPool();
          return {
            kind: 'success',
            text: removed
              ? '已解除当前 DSH 会话与 Gemini 网页对话的绑定，对应工具已随绑定自动移出；下次使用 Gemini Web 发消息时会自动新建网页对话并重新接入。'
              : '当前 DSH 会话尚未绑定 Gemini 网页对话，没有需要移出的工具。',
          };
        }
        if (sub === 'clear') {
          return {
            kind: 'success',
            text: '工具暴露已自动跟随网页对话绑定，无需手动清空。如需断开，请点击「新网页对话」或运行 /gemini unbind 解除对应会话的绑定。',
          };
        }
        if (sub === 'token') {
          return {
            kind: 'success',
            text: `会话工具桥接 MCP 配置：\nMCP 地址：${mcpServer.url || `http://127.0.0.1:${runtime.port}/mcp`}\nBearer Token：${runtime.token}\n${connectorHint}`,
          };
        }
        if (sub === 'rotate') {
          const res = runtime.rotateToken();
          return {
            kind: 'success',
            text: `已重新生成会话工具桥接 MCP 的 Bearer Token，请同步更新凭据：\n${res.token}\n${connectorHint}`,
          };
        }
        if (sub === 'cdp') {
          if (extra.toLowerCase() === 'launch' || extra.toLowerCase() === 'browser') {
            try {
              const rt = getRuntimeSettings();
              const res = await launchDedicatedChrome({
                cdpUrl: rt.cdpUrl || undefined,
                profileDir: rt.chromeProfileDir || undefined,
                chromeBin: rt.chromeBin || undefined,
              });
              return {
                kind: 'success',
                text: res.alreadyRunning
                  ? `独立 CDP 调试浏览器已在运行（${res.cdpUrl}），固定配置目录：${res.profileDir}`
                  : `已启动独立 CDP 调试浏览器（${res.cdpUrl}），固定配置目录：${res.profileDir}\n首次使用请在弹出的浏览器窗口中登录一次 Google / Gemini，之后无需再次登录也不会再弹出「允许远程调试」确认框。`,
              };
            } catch (err) {
              return {
                kind: 'error',
                text: (err && err.message) || String(err),
              };
            }
          }
          if (extra.toLowerCase() === 'unbind') {
            const sid = agent && agent.id ? String(agent.id) : '';
            if (sid) {
              writer.clearSession(sid);
              await geminiAdapter.disposeActiveTurn(sid).catch(() => {});
            }
            const removed = geminiBindingStore.delete(agent && agent.id);
            runtime.refreshPool();
            return {
              kind: 'success',
              text: removed
                ? '已解除当前 DSH 会话与 Gemini 网页对话的绑定，下次使用 Gemini Web 发消息时将自动新建网页对话。'
                : '当前 DSH 会话尚未绑定网页端 Gemini 对话。',
            };
          }
          if (extra.toLowerCase() === 'sync') {
            try {
              const res = await geminiAdapter.syncSessionFromWeb(agent && agent.id, { mode: 'pull' });
              if (res.status === 'pulled' || (res.ok && res.pulledCount > 0)) {
                return {
                  kind: 'success',
                  text: `已从 Gemini 网页端拉取 ${res.pulledCount} 轮新回复并同步到当前 DSH 会话。`,
                };
              }
              if (res.status === 'diverged' || res.diverged) {
                const div = res.divergence || {};
                return {
                  kind: 'error',
                  text: `检测到双向分叉：网页端新增 ${div.webAheadCount ?? res.webAheadCount ?? 0} 轮，DSH 端新增 ${div.dshAheadCount ?? res.dshAheadCount ?? 0} 轮。请在插件设置面板中选择合并或重新绑定。`,
                };
              }
              if (res.status === 'busy' || res.status === 'web_busy') {
                return {
                  kind: 'error',
                  text: res.message || '当前会话或网页端正在生成回复，请完成后再同步。',
                };
              }
              if (res.status === 'in_sync' || res.status === 'dsh_ahead') {
                return {
                  kind: 'success',
                  text: res.status === 'dsh_ahead'
                    ? `当前已与网页端对齐（DSH 端领先 ${res.dshAheadCount || 0} 轮，下次发消息时将自动推送）。`
                    : '当前 DSH 会话与 Gemini 网页端已完全同步。',
                };
              }
              if (res.status === 'rebound_fresh') {
                if (agent && agent.id) writer.clearSession(String(agent.id));
                runtime.refreshPool();
                return { kind: 'success', text: '已重置当前会话的网页绑定。' };
              }
              return {
                kind: res.ok ? 'success' : 'error',
                text: res.message || `同步结果：${res.status || 'unknown'}`,
              };
            } catch (err) {
              return {
                kind: 'error',
                text: (err && err.message) || String(err),
              };
            }
          }
          if (extra.toLowerCase() === 'open' || extra.toLowerCase() === 'focus') {
            try {
              const focused = await geminiAdapter.focusBoundTab(agent && agent.id);
              if (!focused.focused) {
                return {
                  kind: 'success',
                  text: '当前 DSH 会话尚未绑定网页端 Gemini 对话（选中 Gemini Web 模型发一次消息后即可自动绑定）。',
                };
              }
              return {
                kind: 'success',
                text: `已在 Chrome 中切到当前绑定的 Gemini 标签页：${focused.title || 'Gemini'} — ${focused.url}`,
              };
            } catch (err) {
              return {
                kind: 'error',
                text: (err && err.message) || String(err),
              };
            }
          }
          if (extra.toLowerCase() === 'models' || extra.toLowerCase() === 'refresh') {
            try {
              const models = await geminiAdapter.refreshWebModels();
              emitModelsUpdated();
              if (!models || models.length === 0) {
                return {
                  kind: 'success',
                  text: '未读取到网页模型列表，请确认已在 Chrome 打开 https://gemini.google.com/app 且已登录。仍可选择「Gemini Web (跟随网页)」。',
                };
              }
              const lines = models.map((m, idx) => `  ${idx + 1}. ${m.label}${m.selected ? '（当前网页已选中）' : ''}${m.description ? ` — ${m.description}` : ''}`);
              return {
                kind: 'success',
                text: [
                  `已从 Chrome Gemini 网页端动态发现 ${models.length} 个模型（已同步至 DSH 模型选择器）：`,
                  ...lines,
                ].join('\n'),
              };
            } catch (err) {
              return {
                kind: 'error',
                text: (err && err.message) || String(err),
              };
            }
          }
          try {
            const rt = getRuntimeSettings();
            const res = await listGeminiTabs({ cdpUrl: (extra && extra !== 'status') ? extra : (rt.cdpUrl || undefined) });
            const binding = agent ? geminiBindingStore.get(agent.id) : null;
            const cachedModels = geminiBindingStore.getMeta('discoveredWebModels');
            const modelNames = Array.isArray(cachedModels && cachedModels.models)
              ? cachedModels.models.map((m) => m.label).filter(Boolean)
              : [];
            const bindLine = binding && binding.chatUrl
              ? `当前会话已绑定 Gemini 对话：${binding.chatUrl}（输入 /gemini cdp unbind 可解绑重开）`
              : '当前会话尚未绑定网页对话（在模型选择器选中 Gemini Web 发消息时会自动创建并绑定）。';
            const modelsLine = modelNames.length > 0
              ? `已发现的网页端模型（${modelNames.length}）：${modelNames.join('、')}（输入 /gemini cdp models 可强制刷新）`
              : '已发现的网页端模型：尚未扫描（打开 Gemini 网页后输入 /gemini cdp models 即可自动同步实际模型列表）';
            const tabLines = res.count > 0
              ? res.tabs.map((t, idx) => `  ${idx + 1}. ${t.title || '(无标题)'} — ${t.url}`)
              : ['  （当前无已打开的 Gemini 标签页，发消息时会自动新建）'];
            return {
              kind: 'success',
              text: [
                `本地 Chrome CDP 已连通（${res.cdpUrl}）`,
                `独立调试浏览器配置目录：${resolveDedicatedChromeProfileDir(rt.chromeProfileDir || undefined)}（输入 /gemini cdp launch 可手动启动）`,
                bindLine,
                modelsLine,
                `已打开的 Gemini 标签页（${res.count}）：`,
                ...tabLines,
              ].join('\n'),
            };
          } catch (err) {
            return {
              kind: 'error',
              text: (err && err.message) || String(err),
            };
          }
        }

        const st = runtime.buildBridgeState();
        const binding = agent ? geminiBindingStore.get(agent.id) : null;
        const sessionLines = st.exposedSessions.length > 0
          ? st.exposedSessions.map((s) => `  - ${s.alias} (#${s.shortId})${s.isDefault ? '（默认）' : ''} · ${s.cwd || '(无目录)'}${s.remoteHost ? ` [远程:${s.remoteHost}]` : ''} · ${s.toolCount} 工具`)
          : ['  （暂无活跃会话；选择 Gemini Web 模型发消息绑定后会自动出现）'];
        const dormantLine = st.dormantCount > 0
          ? [`休眠会话：${st.dormantCount} 个（仍可由网页端按历史绑定别名唤醒，不计入活跃列表）`]
          : [];
        return {
          kind: 'success',
          text: [
            `会话工具桥接 MCP：${st.listening ? '运行中' : `未监听（${st.serverError || '启动中'}）`}`,
            `MCP 地址：${st.url}`,
            `Bearer Token：${st.tokenPreview}（输入 /gemini token 查看完整令牌）`,
            `活跃会话（${st.exposedCount}）：`,
            ...sessionLines,
            ...dormantLine,
            `DSH 原生 Gemini Web 会话：${binding && binding.chatUrl ? binding.chatUrl : '未绑定（输入 /gemini cdp 检查浏览器连接）'}`,
            '工具暴露自动跟随网页对话绑定，无需手动接入或移出；切换其他模型不会断开。',
            `对外暴露工具总数：${st.toolCount}`,
          ].join('\n'),
        };
      },
    };
    scope.effect(() => scope.commands.register(command), 'gemini: command');
    scope.effect(() => scope.commands.register({
      ...command, name: 'localmcp', description: '/gemini 的兼容别名',
    }), 'localmcp-bridge: command alias');
  });

  // Zero-dependency Typert Remote Service for DSH Client UI
  const BROWSER_PROBE_TTL_MS = 2500;
  const AUTO_MODEL_REFRESH_INTERVAL_MS = 60_000;
  let cachedBrowserProbe = null;
  let cachedBrowserProbeAt = 0;
  let lastAutoModelRefreshAt = 0;
  let autoModelRefreshInFlight = null;

  function maybeAutoRefreshWebModels(browserInfo, models) {
    if (!browserInfo || !browserInfo.connected || browserInfo.needsLogin || models.length > 0) return;
    if (autoModelRefreshInFlight) return;
    const now = Date.now();
    if ((now - lastAutoModelRefreshAt) < AUTO_MODEL_REFRESH_INTERVAL_MS) return;
    lastAutoModelRefreshAt = now;
    autoModelRefreshInFlight = Promise.resolve()
      .then(() => geminiAdapter.refreshWebModels())
      .then(() => emitModelsUpdated())
      .catch(() => {})
      .finally(() => {
        autoModelRefreshInFlight = null;
      });
  }

  async function probeBrowserStatusCached(force = false) {
    const now = Date.now();
    if (!force && cachedBrowserProbe && (now - cachedBrowserProbeAt) < BROWSER_PROBE_TTL_MS) {
      return cachedBrowserProbe;
    }
    try {
      cachedBrowserProbe = await geminiAdapter.probeBrowserStatus();
    } catch (_) {
      cachedBrowserProbe = {
        connected: false,
        status: 'disconnected',
        mode: 'none',
        cdpUrl: getRuntimeSettings().cdpUrl || DEFAULT_DEDICATED_CDP_URL,
        tabCount: 0,
        geminiTabCount: 0,
        needsLogin: false,
        activeTurnSessionIds: [],
      };
    }
    cachedBrowserProbeAt = Date.now();
    return cachedBrowserProbe;
  }

  async function buildUiStateAsync({ forceProbe = false } = {}) {
    const base = runtime.buildBridgeState();
    const cachedModels = geminiBindingStore.getMeta('discoveredWebModels');
    const models = Array.isArray(cachedModels && cachedModels.models)
      ? cachedModels.models.map((m) => ({
          label: m.label,
          selected: Boolean(m.selected),
          description: m.description || '',
        }))
      : [];
    const bindings = {};
    for (const b of geminiBindingStore.list()) {
      if (b && b.sessionId) {
        const ledger = b.syncLedger || null;
        const div = (ledger && ledger.divergence) || null;
        const realDiverged = Boolean(
          ledger &&
          ledger.diverged &&
          div &&
          div.webAheadCount > 0 &&
          div.dshAheadCount > 0
        );
        bindings[b.sessionId] = {
          chatUrl: b.chatUrl || '',
          title: b.title || '',
          alias: b.alias || '',
          updatedAt: b.updatedAt || '',
          diverged: realDiverged,
          divergence: realDiverged ? div : null,
          webTurnCount: (ledger && ledger.watermark && ledger.watermark.webTurnCount) || 0,
          dshTurnCount: (ledger && ledger.watermark && ledger.watermark.dshTurnCount) || 0,
          lastSyncedAt: (ledger && ledger.lastSyncedAt) || '',
          exposure: runtime.getExposureState(b.sessionId),
        };
      }
    }
    const runtimeSettings = getRuntimeSettings();
    const browserInfo = await probeBrowserStatusCached(forceProbe);
    maybeAutoRefreshWebModels(browserInfo, models);
    const auxRouting = getAuxRoutingConfig();
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
    const availableAuxModels = llm ? await listAvailableAuxModels(llm).catch(() => []) : [];
    const autoCandidates = llm ? await resolveAuxiliaryFallbackCandidates(llm, { mode: 'auto' }).catch(() => []) : [];
    const autoTarget = autoCandidates[0] || null;
    return {
      ...base,
      cdp: {
        cdpUrl: browserInfo.cdpUrl || runtimeSettings.cdpUrl || DEFAULT_DEDICATED_CDP_URL,
        profileDir: runtimeSettings.chromeProfileDir || resolveDedicatedChromeProfileDir(),
        browserStatus: browserInfo.status,
        browserInfo,
        modelCount: models.length,
        models,
        bindings,
        auxRouting,
        availableAuxModels,
        autoAuxTarget: autoTarget ? `${autoTarget.provider} / ${autoTarget.model}` : '',
        runtimeSettings,
        canEditPort: Boolean(ctx.fiber?.entry && typeof ctx.get === 'function' && ctx.get('configEditor')),
        pendingImageCounts: typeof geminiAdapter.getPendingImageCounts === 'function'
          ? geminiAdapter.getPendingImageCounts()
          : {},
      },
    };
  }

  class LocalMcpBridgeRemoteService {
    async getState() { return buildUiStateAsync(); }
    getToken() { return { token: runtime.token, url: mcpServer.url || `http://127.0.0.1:${runtime.port}/mcp` }; }
    async exposeSession(request) {
      runtime.exposeSession(request && request.sessionId, {
        makeDefault: Boolean(request && request.makeDefault),
        alias: (request && request.alias) || '',
      });
      return buildUiStateAsync();
    }
    async removeSession(request) {
      runtime.removeSession(request && request.sessionId);
      return buildUiStateAsync();
    }
    async setDefaultSession(request) {
      runtime.setDefaultSession(request && request.sessionId);
      return buildUiStateAsync();
    }
    async renameSessionAlias(request) {
      runtime.renameSessionAlias(request && request.sessionId, request && request.alias);
      return buildUiStateAsync();
    }
    async clearExposed() {
      runtime.clearExposed();
      return buildUiStateAsync();
    }
    async bindSession(request) {
      runtime.exposeSession(request && request.sessionId, { makeDefault: true });
      return buildUiStateAsync();
    }
    async unbind() {
      runtime.clearExposed();
      return buildUiStateAsync();
    }
    rotateToken() { return runtime.rotateToken(); }
    async clearRecentCalls() {
      runtime.clearRecentCalls();
      return buildUiStateAsync();
    }
    async launchCdpBrowser() {
      const rt = getRuntimeSettings();
      const res = await launchDedicatedChrome({
        cdpUrl: rt.cdpUrl || undefined,
        profileDir: rt.chromeProfileDir || undefined,
        chromeBin: rt.chromeBin || undefined,
      });
      if (res.alreadyRunning && typeof geminiAdapter.focusAnyGeminiTab === 'function') {
        await geminiAdapter.focusAnyGeminiTab().catch(() => {});
      }
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'launch',
          alreadyRunning: Boolean(res.alreadyRunning),
          cdpUrl: res.cdpUrl,
          profileDir: res.profileDir,
        },
      };
    }
    async refreshCdpModels() {
      const models = await geminiAdapter.refreshWebModels();
      emitModelsUpdated();
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'refreshModels',
          modelCount: Array.isArray(models) ? models.length : 0,
        },
      };
    }
    async focusCdpTab(request) {
      const sid = request && request.sessionId ? String(request.sessionId) : '';
      const focused = await geminiAdapter.focusBoundTab(sid);
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'focusTab',
          focused: Boolean(focused && focused.focused),
          url: (focused && focused.url) || '',
          title: (focused && focused.title) || '',
        },
      };
    }
    async unbindCdpSession(request) {
      const sid = request && request.sessionId ? String(request.sessionId) : '';
      writer.clearSession(sid);
      if (sid) await geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      const removed = geminiBindingStore.delete(sid);
      if (sid) runtime.removeSession(sid);
      else runtime.refreshPool();
      return {
        ...(await buildUiStateAsync({ forceProbe: false })),
        cdpAction: {
          kind: 'unbind',
          removed: Boolean(removed),
        },
      };
    }
    async setAuxRouting(request) {
      const saved = setAuxRoutingConfig(request || {});
      return {
        ...(await buildUiStateAsync({ forceProbe: false })),
        cdpAction: {
          kind: 'auxRouting',
          auxRouting: saved,
        },
      };
    }
    async syncCdpSession(request) {
      const sid = request && request.sessionId ? String(request.sessionId) : '';
      const mode = (request && typeof request.mode === 'string') ? request.mode : 'pull';
      const syncRes = await geminiAdapter.syncSessionFromWeb(sid, { mode });
      if (syncRes.status === 'rebound_fresh') writer.clearSession(sid);
      runtime.refreshPool();
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'sync',
          ...syncRes,
        },
      };
    }
    async updateSettings(request) {
      const req = (request && typeof request === 'object' && !Array.isArray(request)) ? request : {};
      const prev = geminiBindingStore.getMeta('runtimeSettings');
      const next = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? { ...prev } : {};

      if (Object.prototype.hasOwnProperty.call(req, 'cdpUrl')) {
        next.cdpUrl = validateOptionalLoopbackCdpUrl(req.cdpUrl);
      }
      if (Object.prototype.hasOwnProperty.call(req, 'mcpMentionName')) {
        next.mcpMentionName = String(req.mcpMentionName ?? '').trim();
      }
      if (Object.prototype.hasOwnProperty.call(req, 'chromeBin')) {
        next.chromeBin = String(req.chromeBin ?? '').trim();
      }
      if (Object.prototype.hasOwnProperty.call(req, 'chromeProfileDir')) {
        next.chromeProfileDir = String(req.chromeProfileDir ?? '').trim();
      }

      let restartPending = false;
      if (Object.prototype.hasOwnProperty.call(req, 'port') && req.port !== undefined && req.port !== null) {
        const nextPort = Number(req.port);
        if (!Number.isInteger(nextPort) || (nextPort !== 0 && (nextPort < 1024 || nextPort > 65535))) {
          throw new Error('端口必须为 0（自动分配）或 1024–65535 之间的整数。');
        }
        if (nextPort !== runtime.port) {
          const entry = ctx.fiber?.entry;
          const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : null;
          if (!entry || !editor || typeof editor.edit !== 'function') {
            throw new Error('当前 DSH 运行环境不支持动态修改桥接端口（configEditor 不可用），请在配置文件中手动修改 port 后重启。');
          }
          await editor.edit(entry, (cur) => ({ ...(cur && typeof cur === 'object' ? cur : {}), port: nextPort }));
          restartPending = true;
        }
      }

      geminiBindingStore.setMeta('runtimeSettings', next);
      cachedBrowserProbeAt = 0;
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'updateSettings',
          saved: true,
          restartPending,
        },
      };
    }
  }
  const remoteService = new LocalMcpBridgeRemoteService();
  remoteService.typertRemote = Object.freeze({
    service: remoteService,
    serviceKey: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
  });
  ctx.provide(REMOTE_SERVICE_NAME, remoteService);

  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const registrar = scope.get('typert');
      if (!registrar || typeof registrar.register !== 'function') return () => {};
      let disposer = null;
      let stopped = false;
      let timer = null;
      let attempts = 0;

      const tryRegister = () => {
        if (stopped) return;
        try {
          disposer = registrar.register({
            package: PACKAGE_NAME,
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: [...BRIDGE_REMOTE_INVOCATIONS],
          });
        } catch (err) {
          attempts += 1;
          if (attempts < 60 && !stopped) {
            timer = setTimeout(tryRegister, 150);
            if (typeof timer.unref === 'function') timer.unref();
          } else {
            ctx.logger?.warn?.(`[localmcp-bridge] typert registration failed: ${err && err.message ? err.message : String(err)}`);
          }
        }
      };

      tryRegister();
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (typeof disposer === 'function') disposer();
      };
    }, 'localmcp-bridge: typert');
  });
}
