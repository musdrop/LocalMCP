// Gemini Web host: native DSH synchronization, model adapter and session tool bridge.
import path from 'node:path';

import { createBridgeRuntime } from './bridge/session-pool.js';
import { createWebTurnWriter } from './host/web-turn-writer.js';
import { createChromeProfileManager } from './host/chrome-profile.js';
import { clearInterruptedImports } from './host/import-turn.js';
import { createAdmissionGate, startActiveSync } from './host/admission.js';
import { watchModelSelections } from './host/model-selection.js';
import { effortName } from './cdp/model-picker.js';
import { tabSettings, validTabIdle, validTabLimit } from './cdp/managed-tabs.js';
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
import { DEFAULT_WAIT_MINUTES, validWaitMinutes, waitSettings } from './llm/reply-wait.js';

export { createBridgeRuntime, createWebTurnWriter };
export { BRIDGE_VERSION } from './mcp-server.js';
export const name = PACKAGE_NAME;
export const inject = ['agents', 'tools'];

function mapUiWebModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  return rawModels.map((m) => {
    const selected = Boolean(m && m.selected);
    const effort = selected && effortName(m.reasoningEffort) ? m.reasoningEffort : undefined;
    const item = {
      label: m && m.label,
      selected,
      description: (m && m.description) || '',
    };
    if (effort) item.reasoningEffort = effort;
    return item;
  });
}

function formatModelSelectionStatusZh(model) {
  if (!model || !model.selected) return '';
  const effort = effortName(model.reasoningEffort);
  return effort ? `（当前网页已选中 · ${effort}推理强度）` : '（当前网页已选中）';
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
    clearInterruptedImports(payload.agent);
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
    let checked = false;
    const verifySelection = () => {
      checked = true;
      return geminiAdapter.recheckSelectionForStep(sid, payload.modelSelection, payload.signal);
    };
    if (sid && !await gate.admit(payload, verifySelection)) return { kind: 'enter', messages: [] };
    if (sid && isTargetCdp) {
      if (!checked) await verifySelection();
      markStepActive(sid, payload.signal);
    }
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
  const chromeProfile = createChromeProfileManager({
    store: geminiBindingStore, defaultProfile: config.chromeProfileDir, logger: ctx.logger,
    isBusy: () => geminiAdapter.isBrowserBusy(), onChange: resetBrowserSource,
  });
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
      ...waitSettings(obj, config),
      ...tabSettings(obj, config),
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
      chromeProfileDir: chromeProfile.setting(),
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
  const { getDshConversationTurns, isSessionTurnOpen, appendWebTurnsToDshSession } = writer;
  ctx.effect(() => writer.dispose, 'gemini: web-turn-writer');
  const geminiAdapter = createGeminiCdpLlmAdapter({
    cdpUrl: config.cdpUrl,
    mcpMentionName: config.mcpMentionName,
    auxiliaryTabFallback: config.auxiliaryTabFallback,
    bindingStore: geminiBindingStore,
    getAuxiliaryRouting: getAuxRoutingConfig,
    getRuntimeSettings,
    onModelsUpdated: (models, verifiedAccount, meta) => {
      if (verifiedAccount) modelChecks.reconcile(models, verifiedAccount, meta);
      emitModelsUpdated();
    },
    onSelectionResult: (sid, selection, result) => modelChecks.record(sid, selection, result),
    onBindingCommitted: () => { runtime.refreshPool(); },
    onTabError: message => ctx.logger?.warn?.(`[gemini] ${message}`),
    flushSession: async sid => {
      const service = ctx.get?.('sessions') || ctx.sessions;
      const session = service?.get(sid);
      if (!session) throw new Error('会话已关闭。');
      await service.flush(session);
      if (service.get(sid) !== session) throw new Error('会话实例已改变。');
    },
    getDshConversationTurns,
    isSessionBusy: isSessionTurnOpen,
    // A detached session has no turn boundary to inspect. Its stored delivery
    // and sync guards still apply even after its agent leaves the registry.
    isTabSessionBusy: sid => !!ctx.agents.get(sid) && isSessionTurnOpen(sid),
    onWebTurnsPulled: appendWebTurnsToDshSession,
    onReplyRecovered: writer.appendRecoveredReply,
    canRecoverInterrupted: writer.canRecoverInterrupted,
    captureHostTurn: writer.captureHostTurn,
    hostTurnCancelled: writer.hostTurnCancelled,
    recoveredLocation: writer.recoveredLocation,
    useDeliveryRoutes: true,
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
  const modelChecks = watchModelSelections(ctx, geminiAdapter);
  ctx.effect(() => geminiAdapter.startTabCleanup(), 'gemini: idle tab cleanup');
  ctx.effect(() => geminiAdapter.startReplyMonitor(), 'gemini: interrupted replies');

  const gate = createAdmissionGate({ bindingStore: geminiBindingStore, adapter: geminiAdapter,
    getAgent: sid => ctx.agents.get(sid), logger: ctx.logger });
  const retryQueueWarning = '队列中还有等待确认的消息。请先在输入框上方发送或移除这些消息，再更换网页对话。';
  function hasWaitingRetries(sid) {
    const binding = geminiBindingStore.get(sid);
    if (!binding?.parkedInputs?.some(p => p?.reviewRetry)) return false;
    const agent = ctx.agents.get(sid);
    return !agent || agent.status !== 'idle' || !!gate.retryQueue(sid, binding).retryQueueCount;
  }
  function clearSessionSync(sid) {
    geminiAdapter.retireSessionTabs(sid);
    modelChecks.clear(sid);
    writer.clearSession(sid);
    gate.clear(sid);
    geminiAdapter.clearSyncState(sid);
  }
  const synchronize = async (sid, options) => {
    if (['rebind_fresh', 'dsh_wins'].includes(options.mode) && hasWaitingRetries(sid)) {
      return { ok: false, status: 'stale_confirmation', message: retryQueueWarning };
    }
    if (options.mode === 'pull' && !options.retryToken && gate.queued(sid)) {
      gate.protectWaitingInputs(sid, { status: geminiAdapter.getSyncState(sid).syncStatus });
    }
    const result = await geminiAdapter.syncSessionFromWeb(sid, options);
    if (result.status === 'rebound_fresh') gate.clear(sid);
    else if (result.status !== 'delivery_cleared' && options.mode !== 'recover_reply') {
      const resumed = gate.resume(sid, result, { manual: options.mode !== 'auto_pull', retryToken: options.retryToken });
      if (options.retryToken && result.ok && !resumed) {
        if (result.hasDraft) return { ...result, ok: false, status: 'draft' };
        return { ok: false, status: 'stale_confirmation', message: '队列或会话状态已变化，未发送。请重新核对。' };
      }
    }
    return result;
  };
  ctx.effect(() => {
    const poller = startActiveSync({
      listActive: () => runtime.buildBridgeState().exposedSessions.map(s => s.sessionId),
      isLive: sid => !!ctx.agents.get(sid) && !isSessionTurnOpen(sid) && !!geminiBindingStore.get(sid)?.chatUrl,
      sync: (sid, signal) => synchronize(sid, { mode: 'auto_pull', signal }),
    });
    return () => { poller.dispose(); gate.dispose(); };
  }, 'gemini: active binding reconciliation');

  // Also check immediately on entering a live session, without waiting a full poll interval.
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
      if (!current?.chatUrl || !ctx.agents.get(sid) || isSessionTurnOpen(sid)) return;
      Promise.resolve(synchronize(sid, { mode: 'auto_pull' }))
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
  runtime.setToolStartedListener(({ sessionId, toolName, args, resultPromise, callId, startedAt, deliveryId }) =>
    geminiAdapter.recordExternalToolCall(sessionId, {
      name: toolName, arguments: args, resultPromise, callId, startedAt, deliveryId,
    }));
  runtime.setImageReadListener((imageMeta) => {
    if (!imageMeta?.replayId) return { queued: false, position: 0 };
    return geminiAdapter.queueTurnImageDelivery(imageMeta.sessionId, imageMeta);
  });
  ctx.on('agent/turn-stopping', async (payload) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    if (sid) {
      clearStepActive(sid);
      await geminiAdapter.confirmSessionDelivery(sid).catch(err => ctx.logger?.warn?.(`[gemini] ${sid}: ${err.message}`));
      await geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('agent/status', ({ agent, status }) => {
    if (agent?.id && status === 'idle') {
      // The coordinator still owns the lock. Only its successful commit may
      // release parked input. Recovery must never wake a queued question.
      if (writer.isImporting(agent)) return;
      const sid = String(agent.id);
      clearStepActive(sid);
      geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      modelChecks.idle(sid);
      gate.idle(agent).catch(err => ctx.logger?.warn?.(err.message));
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('agent/error', (payload) => {
    const sid = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : '';
    if (sid) {
      clearStepActive(sid);
      // After step/start the submitted prompt belongs to the transcript and
      // delivery journal. Only review *other* attempts still in the inbox.
      if (payload.error?.code === 'CDP_EVALUATE_TIMEOUT' && ctx.agents.get(sid) === payload.agent) {
        try { gate.protectWaitingInputs(sid, { status: 'tab_unresponsive' }, { failedTurn: true }); }
        catch (error) { ctx.logger?.warn?.(`[gemini] ${sid}: ${error.message}`); }
      }
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('agent/disposed', ({ agent }) => {
    if (agent && agent.id) {
      const sid = String(agent.id);
      gate.detach(sid, agent);
      const live = ctx.agents.get(sid);
      if (live && live !== agent) return;
      runtime.handleAgentDisposed(agent);
      clearStepActive(sid);
      modelChecks.clear(sid);
      writer.clearSession(sid);
      geminiAdapter.clearSyncState(sid, { keepMonitor: true });
      geminiAdapter.disposeActiveTurn(sid).catch(() => {});
      runtime.releaseProvisionalSession(sid);
    }
  });
  ctx.on('workspace/session-deleted', (req) => {
    const ids = Array.isArray(req && req.sessionIds) ? req.sessionIds : [];
    for (const rawId of ids) {
      const sid = String(rawId || '').trim();
      if (!sid) continue;
      clearStepActive(sid);
      clearSessionSync(sid);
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
          if (hasWaitingRetries(sid)) return { kind: 'error', text: retryQueueWarning };
          clearSessionSync(sid);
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
            text: '工具随网页对话绑定自动接入。如需断开，请点击「新开网页对话」或运行 /gemini unbind 解除当前会话的绑定。',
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
              if (hasWaitingRetries(sid)) return { kind: 'error', text: retryQueueWarning };
              clearSessionSync(sid);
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
              const res = await synchronize(agent && agent.id, { mode: 'pull' });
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
                  text: `检测到双向分叉。网页端新增 ${div.webAheadCount ?? res.webAheadCount ?? 0} 轮，DSH 端新增 ${div.dshAheadCount ?? res.dshAheadCount ?? 0} 轮。请点击当前会话右上角的 Gemini 四芒星，核对后选择「追加网页分叉」或「另起新绑定」。`,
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
              const { models, verified } = await refreshModelCatalog(false, agent?.id || '');
              if (!verified && models.length) {
                return { kind: 'error', text: '暂时无法核实 Gemini 网页的模型和推理等级。保留上次读取的列表，请在网页空闲后刷新重试。' };
              }
              if (!models || models.length === 0) {
                return {
                  kind: 'success',
                  text: '未读取到网页模型列表，请确认已在 Chrome 打开 https://gemini.google.com/app 且已登录。仍可选择「Gemini Web (跟随网页)」。',
                };
              }
              const lines = models.map((m, idx) => `  ${idx + 1}. ${m.label}${formatModelSelectionStatusZh(m)}${m.description ? ` — ${m.description}` : ''}`);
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
            const modelNames = geminiAdapter.currentModels().map(m => m.label).filter(Boolean);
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

  function resetBrowserSource() {
    modelChecks.clearAll();
    geminiAdapter.resetModelSource();
    lastAutoModelRefreshAt = 0;
    cachedBrowserProbeAt = 0;
  }
  ctx.effect(() => {
    void chromeProfile.start();
    return chromeProfile.dispose;
  }, 'gemini: dedicated Chrome profile');

  async function refreshModelCatalog(background = false, sessionId = '') {
    lastAutoModelRefreshAt = Date.now();
    const result = await geminiAdapter.refreshModelCatalog({ background, sessionId });
    if (result.verified) modelChecks.reconcile(result.models, result.account, result.meta);
    return result;
  }

  function maybeAutoRefreshWebModels(browserInfo) {
    if (!browserInfo?.connected || browserInfo.needsLogin || browserInfo.activeTurnSessionIds?.length) return;
    if (autoModelRefreshInFlight) return;
    const now = Date.now();
    if ((now - lastAutoModelRefreshAt) < AUTO_MODEL_REFRESH_INTERVAL_MS) return;
    autoModelRefreshInFlight = refreshModelCatalog(true)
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

  async function buildUiStateAsync({ forceProbe = false, allowDiscovery = true } = {}) {
    const base = runtime.buildBridgeState();
    const exposureBySession = runtime.getExposureStates(base);
    const models = mapUiWebModels(geminiAdapter.currentModels());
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
          ...geminiAdapter.getSyncState(b.sessionId, b),
          connectorStatus: geminiAdapter.connectorStatus(b.chatUrl),
          webModel: mapUiWebModels(geminiAdapter.currentModels({ sessionId: b.sessionId, binding: b })).find(m => m.selected) || null,
          queuedInput: gate.queued(b.sessionId, b),
          ...gate.retryQueue(b.sessionId, b),
          chatUrl: b.chatUrl || '',
          title: b.title || '',
          alias: b.alias || '',
          updatedAt: b.updatedAt || '',
          diverged: realDiverged,
          divergence: realDiverged ? div : null,
          webTurnCount: (ledger && ledger.watermark && ledger.watermark.webTurnCount) || 0,
          dshTurnCount: (ledger && ledger.watermark && ledger.watermark.dshTurnCount) || 0,
          lastSyncedAt: (ledger && ledger.lastSyncedAt) || '',
          exposure: exposureBySession.get(b.sessionId) || { state: 'none', alias: '', lastActiveAt: null },
        };
      }
    }
    const browserInfo = await probeBrowserStatusCached(forceProbe);
    if (allowDiscovery) maybeAutoRefreshWebModels(browserInfo);
    const auxRouting = getAuxRoutingConfig();
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
    const availableAuxModels = llm ? await listAvailableAuxModels(llm).catch(() => []) : [];
    const autoCandidates = llm ? await resolveAuxiliaryFallbackCandidates(llm, { mode: 'auto' }).catch(() => []) : [];
    const autoTarget = autoCandidates[0] || null;
    const auxEffectiveTarget = auxRouting.mode === 'auto' ? autoTarget
      : auxRouting.mode === 'model' && llm ? (await resolveAuxiliaryFallbackCandidates(llm, auxRouting).catch(() => []))[0] || null : null;
    const runtimeSettings = getRuntimeSettings();
    return {
      ...base,
      cdp: {
        cdpUrl: browserInfo.cdpUrl || runtimeSettings.cdpUrl || DEFAULT_DEDICATED_CDP_URL,
        profileDir: chromeProfile.activePath(),
        profileMigration: chromeProfile.status(),
        browserStatus: browserInfo.status,
        browserInfo,
        modelCount: models.length,
        models,
        modelChecks: modelChecks.snapshot(),
        bindings,
        connectorStatus: geminiAdapter.connectorStatus(),
        auxRouting,
        auxEffectiveTarget,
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
    async refreshCdpModels(request) {
      const { models, verified } = await refreshModelCatalog(false, request?.sessionId || '');
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'refreshModels',
          modelCount: models.length,
          verified,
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
      if (hasWaitingRetries(sid)) throw new Error(retryQueueWarning);
      clearSessionSync(sid);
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
    getCdpActivity(request) {
      const sid = request?.sessionId;
      if (typeof sid !== 'string' || !sid || !ctx.agents.get(sid)) return { ok: false };
      return geminiAdapter.getCdpActivity(sid, request);
    }
    async syncCdpSession(request) {
      const sid = request && request.sessionId ? String(request.sessionId) : '';
      const mode = (request && typeof request.mode === 'string') ? request.mode : 'pull';
      const guarded = ['merge', 'accept_revision', 'retry_delivery', 'rebind_fresh', 'dsh_wins', 'recover_reply'].includes(mode);
      const receive = mode === 'resume_reply' || mode === 'pause_reply';
      const followup = ['arm_followup', 'disarm_followup', 'discard_followup'].includes(mode);
      if (!guarded && !receive && !followup && !['pull', 'pull_only', 'stop_waiting', 'resume_input'].includes(mode)) throw new Error('无效的同步操作。');
      let syncRes;
      if (receive) {
        syncRes = ctx.agents.get(sid) ? geminiAdapter.receiveReply(sid, mode, request.syncToken)
          : { ok: false, status: 'stale_confirmation' };
      } else if (mode === 'resume_input') {
        syncRes = request.waitId && gate.retryQueue(sid).retryQueueToken === request.waitId
          ? await synchronize(sid, { mode: 'pull', retryToken: request.waitId })
          : { ok: false, status: 'stale_confirmation', message: '队列已变化，未发送。请重新核对。' };
      } else if (followup) syncRes = geminiAdapter.updateFollowup(sid, request.waitId, mode);
      else if (mode === 'stop_waiting') syncRes = geminiAdapter.stopWaiting(sid, request.waitId);
      else syncRes = await synchronize(sid, { mode, syncToken: guarded ? (request.syncToken || '') : undefined });
      if (syncRes.status === 'rebound_fresh') writer.clearSession(sid);
      if (!receive) runtime.refreshPool();
      return {
        ...(await buildUiStateAsync({ forceProbe: !receive, allowDiscovery: !receive && mode !== 'recover_reply' })),
        cdpAction: {
          kind: 'sync',
          mode,
          ...syncRes,
        },
      };
    }
    async updateSettings(request) {
      const req = (request && typeof request === 'object' && !Array.isArray(request)) ? request : {};
      const prev = geminiBindingStore.getMeta('runtimeSettings');
      const next = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? { ...prev } : {};

      for (const key of Object.keys(DEFAULT_WAIT_MINUTES)) {
        if (!Object.hasOwn(req, key)) continue;
        if (!validWaitMinutes(req[key])) throw new Error('回复等待时间必须为 1–1440 之间的整数分钟。');
        next[key] = req[key];
      }
      if (Object.hasOwn(req, 'tabIdleMinutes')) {
        if (!validTabIdle(req.tabIdleMinutes)) throw new Error('标签页空闲时间必须为 0–1440 之间的整数分钟。');
        next.tabIdleMinutes = req.tabIdleMinutes;
      }
      if (Object.hasOwn(req, 'maxManagedTabs')) {
        if (!validTabLimit(req.maxManagedTabs)) throw new Error('标签页保留数量必须为 1–50 之间的整数。');
        next.maxManagedTabs = req.maxManagedTabs;
      }
      if (Object.prototype.hasOwnProperty.call(req, 'cdpUrl')) {
        next.cdpUrl = validateOptionalLoopbackCdpUrl(req.cdpUrl);
      }
      if (Object.prototype.hasOwnProperty.call(req, 'mcpMentionName')) {
        next.mcpMentionName = String(req.mcpMentionName ?? '').trim();
      }
      if (Object.prototype.hasOwnProperty.call(req, 'chromeBin')) {
        next.chromeBin = String(req.chromeBin ?? '').trim();
      }
      let changePort;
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
          changePort = () => editor.edit(entry, (cur) => ({ ...(cur && typeof cur === 'object' ? cur : {}), port: nextPort }));
        }
      }

      const previous = getRuntimeSettings();
      // Queue the move before a port edit can restart the plugin. The RPC does
      // not need to stay connected during a multi-gigabyte transfer.
      const profileMigration = Object.hasOwn(req, 'chromeProfileDir')
        ? await chromeProfile.save(req.chromeProfileDir, { background: true, expectedTarget: req.profileMigrationTarget }) : null;
      geminiBindingStore.setMeta('runtimeSettings', next);
      if (previous.cdpUrl !== getRuntimeSettings().cdpUrl) resetBrowserSource();
      cachedBrowserProbeAt = 0;
      if (changePort) await changePort();
      return {
        ...(await buildUiStateAsync({ forceProbe: true })),
        cdpAction: {
          kind: 'updateSettings',
          saved: true,
          restartPending: Boolean(changePort),
          profileMigration: profileMigration ? chromeProfile.status() : null,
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
