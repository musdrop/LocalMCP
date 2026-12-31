// A committed model/selection is the user's next choice. A catalog read or a
// restored view alone must never switch the model in a conversation.
import { GEMINI_CDP_PROVIDER_ID } from '../sync/envelope.js';
import { extractGeminiAccountIndex, extractGeminiChatId, isGeminiUrl } from '../cdp/transport.js';

export function watchModelSelections(ctx, adapter) {
  const checks = new Map();
  let disposed = false;

  function clear(sid) {
    const entry = checks.get(sid);
    if (!entry) return;
    checks.delete(sid);
    clearTimeout(entry.timer);
    entry.controller.abort();
  }

  function record(sid, selection, result) {
    if (disposed || !sid) return;
    let entry = checks.get(sid);
    // An option can disappear between a successful preview and the send,
    // including on a restored session for which there was no selection event.
    if (!entry && selection.model?.startsWith('web:')) {
      entry = { view: selection, controller: new AbortController() };
      checks.set(sid, entry);
    }
    if (!entry || entry.view.model !== selection.model || entry.view.reasoningEffort !== selection.reasoningEffort) return;
    clearTimeout(entry.timer);
    const { model, reasoningEffort } = selection;
    entry.view = { model, reasoningEffort, status: result.status, efforts: result.efforts };
    // Keep the choice until the next selection or disposal. A later menu
    // refresh can withdraw an option even after the preview has succeeded.
    entry.hidden = result.status === 'ok';
    entry.retryWhenIdle = result.retryWhenIdle === true;
    if (!entry.hidden && !['model_missing', 'effort_missing', 'deferred'].includes(result.status)) {
      entry.timer = setTimeout(() => { entry.hidden = true; }, 9000);
      entry.timer.unref?.();
    }
  }

  function select(sid, { provider, model, reasoningEffort } = {}) {
    clear(sid);
    if (disposed || !sid || provider !== GEMINI_CDP_PROVIDER_ID || !model?.startsWith('web:')) return;
    const selection = { model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) };
    const controller = new AbortController();
    const entry = { view: { ...selection, status: 'checking' }, controller };
    checks.set(sid, entry);
    if (adapter.hasActiveTurn?.(sid)) {
      record(sid, selection, { status: 'deferred', retryWhenIdle: true });
      return;
    }
    entry.timer = setTimeout(async () => {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
      let result;
      try { result = await adapter.probeModelSelection(sid, selection, signal); }
      catch { result = { status: 'unverified' }; }
      if (checks.get(sid) === entry) record(sid, selection, result);
    }, 180);
    entry.timer.unref?.();
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'model/selection') select(session.id, event.data);
  });
  ctx.on('session/disposed', session => clear(session.id));
  function clearAll() { for (const sid of checks.keys()) clear(sid); }
  ctx.effect(() => () => { disposed = true; clearAll(); }, 'gemini: model selection checks');

  return {
    clear, clearAll, record,
    snapshot: () => Object.fromEntries([...checks].filter(([, e]) => !e.hidden).map(([id, entry]) => [id, entry.view])),
    idle(sid) {
      const entry = checks.get(sid);
      if (entry?.retryWhenIdle) select(sid, { ...entry.view, provider: GEMINI_CDP_PROVIDER_ID });
    },
    reconcile(models, account, options = {}) {
      if (!Array.isArray(models)) return;
      const complete = options?.complete !== false && options?.verified !== false;
      const srcSessionId = options?.sessionId ? String(options.sessionId) : '';
      const srcChatId = options?.chatId ? String(options.chatId) : '';
      const srcTabId = options?.tabId ? String(options.tabId) : '';
      const tabOnly = Boolean(options?.tabOnly);
      const isTemporary = Boolean(options?.temporary);
      for (const [sid, { view }] of checks) {
        if (['checking', 'busy', 'deferred'].includes(view.status)) continue;
        const binding = adapter.bindingStore?.get?.(sid);
        if (account) {
          if (binding?.chatUrl && !isGeminiUrl(binding.chatUrl)) continue;
          if ((extractGeminiAccountIndex(binding?.chatUrl) || '0') !== account) continue;
        }
        const sidChatId = binding?.chatUrl ? extractGeminiChatId(binding.chatUrl) : '';
        const sidTabId = binding?.tabId ? String(binding.tabId) : '';
        // A disposable background tab or another tab on the same account must
        // never mutate this session's selection warning.
        if (isTemporary && (sidChatId || sidTabId)) continue;
        if (srcChatId && sidChatId && sidChatId !== srcChatId) continue;
        if (srcTabId && !sidChatId && sidTabId && sidTabId !== srcTabId) continue;
        if (options?.isOwn === false && (sidChatId || sidTabId)) continue;
        if ((srcChatId || srcTabId) && !sidChatId && !sidTabId && (tabOnly || (srcSessionId && srcSessionId !== sid))) continue;
        if (srcSessionId && sid !== srcSessionId && (tabOnly || srcChatId || srcTabId)) continue;
        const current = models.find(m => `web:${m.label}` === view.model);
        if (!current) {
          if (complete) record(sid, view, { status: 'model_missing' });
        } else if (!view.reasoningEffort) {
          if (view.status === 'model_missing' || (view.status === 'unverified' && current.selected && current.reasoningEfforts)) {
            record(sid, view, { status: 'ok' });
          }
        } else if (current.selected && current.reasoningEfforts) {
          if (current.reasoningEfforts.includes(view.reasoningEffort)) record(sid, view, { status: 'ok' });
          else record(sid, view, { status: 'effort_missing', efforts: current.reasoningEfforts });
        } else if (view.status === 'model_missing') {
          record(sid, view, { status: 'unverified' });
        }
      }
    },
  };
}
