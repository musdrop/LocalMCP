// Zero-regex LLM request classification, streaming text delta alignment,
// and user-configurable auxiliary API model routing for DSH plugins.

import { extractMessageText } from '../sync/envelope.js';

export const MAIN_REQUEST_PURPOSES = new Set([
  'main',
  'agent',
  'agent-loop',
  'conversation',
  'chat',
]);

const MODEL_LIST_TIMEOUT_MS = 3000;

export function isDeepFrozenLoopRequest(options) {
  return Boolean(
    options &&
    typeof options === 'object' &&
    Object.isFrozen(options) &&
    Array.isArray(options.messages) &&
    Object.isFrozen(options.messages),
  );
}

/**
 * Pure structural classification of an LLM stream request (zero prompt-text regexes).
 * Distinguishes main bound-session conversations from plugin/background auxiliary calls
 * using DSH native request metadata (sessionId, purpose, AgentLoop freeze/host signal).
 */
export function classifyLlmRequest(options, { isMainRequest = null, isContinuation = false } = {}) {
  const purpose = typeof (options && options.purpose) === 'string' ? options.purpose.trim() : '';
  if (isContinuation) {
    return { kind: 'main', reason: 'tool_continuation', purpose };
  }
  const sessionId = options && options.sessionId ? String(options.sessionId) : '';
  if (!sessionId) {
    return { kind: 'auxiliary', reason: 'no_session_id', purpose };
  }
  if (purpose && !MAIN_REQUEST_PURPOSES.has(purpose.toLowerCase())) {
    return { kind: 'auxiliary', reason: `purpose:${purpose}`, purpose };
  }
  if (typeof isMainRequest === 'function') {
    const verdict = isMainRequest(options);
    if (verdict === false) {
      return { kind: 'auxiliary', reason: 'host_classified', purpose };
    }
    if (verdict === true) {
      return { kind: 'main', reason: 'host_classified', purpose };
    }
  }
  return { kind: 'main', reason: 'default', purpose };
}

// An auxiliary request must never take over a bound conversation.
export async function* streamAuxiliary(options, classification, { routing, routeAuxiliary, auxiliaryTabFallback, runTab }) {
  const mode = typeof routing?.mode === 'string' ? routing.mode : 'auto';
  if ((mode === 'auto' || mode === 'model') && routeAuxiliary) {
    try {
      const stream = await routeAuxiliary(options, classification, routing || { mode });
      if (typeof stream?.[Symbol.asyncIterator] === 'function') {
        yield* stream;
        return;
      }
    } catch { /* continue with the selected fallback */ }
  }
  const messages = Array.isArray(options?.messages) ? options.messages : [];
  if (/title/i.test(classification.purpose)) {
    const text = synthesizeLocalSessionTitle(messages);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } else if (mode === 'tab' || (mode === 'auto' && auxiliaryTabFallback)) {
    yield* runTab(options, messages, options?.signal);
  } else {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'provider_error',
      message: '未检测到可用的其他 API 模型。为避免干扰当前 Gemini 网页对话，已跳过后台辅助请求。' } } };
  }
}

export function synthesizeLocalSessionTitle(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let raw = '';
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m && m.role === 'user') {
      raw = extractMessageText(m);
      if (raw) break;
    }
  }
  if (!raw) return '新会话';
  const lines = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let candidate = '';
  for (const line of lines) {
    const stripped = line
      .replace(/^(?:user|message|prompt|input|用户|消息|内容)\s*[:：]\s*/i, '')
      .replace(/^["'「『《【]+|["'」』》】]+$/g, '')
      .trim();
    if (!stripped) continue;
    candidate = stripped;
    break;
  }
  const clean = (candidate || lines[0] || '新会话')
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '新会话';
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean;
}

export function computeStreamingTextDelta(emittedText, nextText) {
  const emitted = String(emittedText || '');
  const next = String(nextText || '');
  if (!next || next === emitted) return '';
  if (!emitted) return next;
  if (next.startsWith(emitted)) return next.slice(emitted.length);
  let common = 0;
  const maxCheck = Math.min(emitted.length, next.length);
  while (common < maxCheck && emitted.charCodeAt(common) === next.charCodeAt(common)) {
    common += 1;
  }
  // Tail-anchor match: when Gemini retroactively inserts Markdown formatting (e.g. **bold** or `code`)
  // earlier in the response during streaming, locate the tail of `emitted` inside `next` so we emit
  // only the exact non-overlapping continuation and never duplicate characters or freeze mid-stream.
  const minAnchor = common >= 4 ? 3 : 8;
  const maxAnchor = Math.min(32, emitted.length);
  const searchStart = Math.max(0, emitted.length - maxAnchor - 32);
  const maxShiftPos = emitted.length + Math.max(64, Math.floor(emitted.length * 0.25));
  for (let len = maxAnchor; len >= minAnchor; len -= 1) {
    const anchor = emitted.slice(emitted.length - len);
    const pos = next.indexOf(anchor, searchStart);
    if (pos !== -1 && pos <= maxShiftPos) {
      const after = pos + len;
      return after < next.length ? next.slice(after) : '';
    }
  }
  return '';
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise),
    timeoutPromise,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isContentBearingChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  return chunk.type === 'block-start'
    || chunk.type === 'text-delta'
    || chunk.type === 'reasoning-delta'
    || chunk.type === 'tool-call-delta';
}

/**
 * Host-side auxiliary model router: discovers non-CDP API models in DSH, persists user routing
 * preferences (`auto` / `model` / `tab` / `off`), and transparently shunts auxiliary plugin calls.
 */
export function createAuxiliaryModelRouter({
  ctx,
  bindingStore,
  providerId,
  defaultTabFallback = false,
  catalogTtlMs = 60000,
  providerTimeoutMs = MODEL_LIST_TIMEOUT_MS,
} = {}) {
  let fallbackCatalogCache = null;
  let fallbackCatalogAt = 0;

  const invalidateCatalog = () => {
    fallbackCatalogCache = null;
    fallbackCatalogAt = 0;
  };

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('llm/adapters-updated', invalidateCatalog);
    ctx.on('llm/models-updated', invalidateCatalog);
  }

  function getConfig() {
    const raw = bindingStore && typeof bindingStore.getMeta === 'function'
      ? bindingStore.getMeta('auxRouting')
      : null;
    if (raw && typeof raw === 'object') {
      const mode = ['auto', 'model', 'tab', 'off'].includes(raw.mode) ? raw.mode : 'auto';
      return {
        mode,
        provider: typeof raw.provider === 'string' ? raw.provider : '',
        model: typeof raw.model === 'string' ? raw.model : '',
      };
    }
    return {
      mode: defaultTabFallback ? 'tab' : 'auto',
      provider: '',
      model: '',
    };
  }

  function setConfig(next) {
    const mode = next && ['auto', 'model', 'tab', 'off'].includes(next.mode) ? next.mode : 'auto';
    const saved = {
      mode,
      provider: mode === 'model' && typeof next.provider === 'string' ? next.provider.trim() : '',
      model: mode === 'model' && typeof next.model === 'string' ? next.model.trim() : '',
    };
    if (bindingStore && typeof bindingStore.setMeta === 'function') {
      bindingStore.setMeta('auxRouting', saved);
    }
    return saved;
  }

  async function listAvailableModels(llm) {
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return [];
    const now = Date.now();
    let catalog = fallbackCatalogCache;
    if (!catalog || (now - fallbackCatalogAt) > catalogTtlMs) {
      catalog = new Map();
      let providers = [];
      try {
        providers = llm.listProviders() || [];
      } catch (_) {
        providers = [];
      }
      const targetProviders = providers.filter((p) => p && p.id && p.id !== providerId);
      const results = await Promise.allSettled(
        targetProviders.map(async (p) => {
          const models = await withTimeout(
            llm.listModels(p.id),
            providerTimeoutMs,
            `listModels timed out for provider "${p.id}"`,
          );
          return { id: p.id, models: Array.isArray(models) ? models : [] };
        }),
      );
      for (let i = 0; i < targetProviders.length; i += 1) {
        const pid = targetProviders[i].id;
        const r = results[i];
        if (r && r.status === 'fulfilled') {
          catalog.set(pid, r.value.models);
        } else {
          catalog.set(pid, null);
        }
      }
      fallbackCatalogCache = catalog;
      fallbackCatalogAt = now;
    }
    const out = [];
    for (const [pid, models] of catalog.entries()) {
      if (!Array.isArray(models)) continue;
      for (const m of models) {
        if (!m || !m.id) continue;
        out.push({
          provider: pid,
          model: m.id,
          label: m.name ? `${pid} · ${m.name}` : `${pid} / ${m.id}`,
        });
      }
    }
    return out;
  }

  async function resolveCandidates(llm, auxRouting = null) {
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return [];
    await listAvailableModels(llm);
    const catalog = fallbackCatalogCache || new Map();

    const candidates = [];
    const seenKeys = new Set();
    const pushCandidate = (provider, model) => {
      if (!provider || !model || provider === providerId) return;
      const key = `${provider}::${model}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      candidates.push({ provider, model });
    };

    if (auxRouting && auxRouting.mode === 'model' && auxRouting.provider && auxRouting.model) {
      const pinnedModels = catalog.get(auxRouting.provider);
      const catalogLoadedForPinned = Array.isArray(pinnedModels);
      const pinnedExists = catalogLoadedForPinned && pinnedModels.some((m) => m && m.id === auxRouting.model);
      const catalogHadAnySuccess = Array.from(catalog.values()).some((v) => Array.isArray(v));
      if (pinnedExists) {
        pushCandidate(auxRouting.provider, auxRouting.model);
        return candidates;
      }
      // An unavailable directory is inconclusive. A successful listing that
      // omits the pinned provider is evidence that it has been removed.
      if (!catalogHadAnySuccess || pinnedModels === null) {
        pushCandidate(auxRouting.provider, auxRouting.model);
      }
      // Fall through to append auto fallbacks so auxiliary tasks keep working if the pinned provider/model was removed.
    }

    try {
      const auxSvc = ctx && (typeof ctx.get === 'function' ? ctx.get('auxiliaryModel') : ctx.auxiliaryModel);
      if (auxSvc && typeof auxSvc.previewAutomatic === 'function') {
        const picked = auxSvc.previewAutomatic(catalog);
        if (picked && typeof picked === 'object' && picked.provider && picked.model) {
          pushCandidate(picked.provider, picked.model);
        }
      }
    } catch (_) { /* optional */ }

    for (const [pid, models] of catalog.entries()) {
      if (Array.isArray(models) && models.length > 0 && models[0] && models[0].id) {
        pushCandidate(pid, models[0].id);
      }
    }
    return candidates;
  }

  async function routeAuxiliary(options, _classification, auxRouting) {
    const llm = ctx && (typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm);
    if (!llm || typeof llm.stream !== 'function') return null;
    const candidates = await resolveCandidates(llm, auxRouting);
    if (candidates.length === 0) return null;

    return (async function* () {
      let lastErrorChunk = null;
      for (const cand of candidates) {
        let yieldedContent = false;
        let failedBeforeContent = false;
        const fallbackOptions = {
          ...options,
          provider: cand.provider,
          model: cand.model,
        };
        delete fallbackOptions.reasoningEffort;
        try {
          for await (const chunk of llm.stream(fallbackOptions)) {
            if (!yieldedContent && chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
              lastErrorChunk = chunk;
              failedBeforeContent = true;
              break;
            }
            if (isContentBearingChunk(chunk)) {
              yieldedContent = true;
            }
            yield chunk;
          }
          if (!failedBeforeContent) return;
        } catch (err) {
          if (yieldedContent) {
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
            return;
          }
          lastErrorChunk = {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'provider_error',
                message: (err && err.message) || String(err),
              },
            },
          };
        }
      }
      if (lastErrorChunk) {
        yield lastErrorChunk;
      }
    })();
  }

  return {
    getConfig,
    setConfig,
    listAvailableModels,
    resolveCandidates,
    routeAuxiliary,
    invalidateCatalog,
  };
}
