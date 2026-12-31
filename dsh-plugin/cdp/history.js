import { evalJson, extractGeminiAccountIndex, extractGeminiChatId, matchesGeminiAccount, sleep } from './transport.js';
import { buildReadConversationTurnsScript, buildReadyAndBaselineScript, buildWatchReplyScript } from './dom-scripts.js';
import { createHash } from 'node:crypto';

const LOAD_TIMEOUT_MS = 15000;

function isEmptyBoundPage(ready, binding, expected) {
  if (!ready || ready.busy || ready.hasDraft || ready.editing || ready.attachmentCount) return false;
  if (ready.href === 'about:blank') return !ready.ready;
  return ready.hidden && ready.responseCount === 0 && ready.userQueryCount === 0
    && binding.syncLedger?.watermark?.webTurnCount > 0 && extractGeminiChatId(ready.href) === expected
    && matchesGeminiAccount(ready.href, binding.chatUrl);
}

// First try an in-place thaw. Browser-level recovery is reserved for the
// admission check before any text, attachments or clicks reach the page.
export async function resumeBoundTab({ client, cdpSessionId, tab }, binding, signal) {
  const expected = extractGeminiChatId(binding?.chatUrl);
  if (!expected || !tab?.id || tab.id !== binding.tabId || extractGeminiChatId(tab.url) !== expected
      || !matchesGeminiAccount(tab.url, binding.chatUrl)) return false;
  signal?.throwIfAborted();
  await client.send('Page.setWebLifecycleState', { state: 'active' }, cdpSessionId, { signal, timeoutMs: 1000 }).catch(() => {});
  signal?.throwIfAborted();
  return true;
}

// Only this read-only probe can be retried. An evaluation timeout does not
// cancel its script in Chrome, so a click or insertion must never be replayed.
export async function readReadyProbe(handle, { binding, signal, wake = false, timeoutMs = 2500 } = {}) {
  const { client, cdpSessionId } = handle;
  const expression = buildReadyAndBaselineScript({ probe: true });
  const read = () => evalJson(client, expression, cdpSessionId, { signal, timeoutMs });
  try { return await read(); }
  catch (error) {
    signal?.throwIfAborted();
    if (error?.code !== 'CDP_EVALUATE_TIMEOUT' || !wake || !await resumeBoundTab(handle, binding, signal)) throw error;
    const page = await read();
    if (handle.reconnect && page?.href === 'about:blank' && !page.ready) throw error;
    if (extractGeminiChatId(page?.href) !== extractGeminiChatId(binding.chatUrl) || !matchesGeminiAccount(page?.href, binding.chatUrl)) {
      throw Object.assign(new Error('标签页恢复后已切换对话或账号，已停止操作。'), { code: 'CHAT_ID_MISMATCH' });
    }
    return { ...page, resumedTab: true };
  }
}

// The only browser-facing port used by the reconciler. A passive check never
// creates a target. All snapshots are checked against the page, not the tab list.
export function createHistoryPort({ acquire, occupied, pollIntervalMs, maxWaitMs, managedTabs }) {
  const stamps = new Map();
  async function snapshot(sid, handle, binding, { signal, wait = false, passive = false, recovery = false, wake = false } = {}) {
    const expected = extractGeminiChatId(binding.chatUrl);
    const start = Date.now();
    const deadline = start + maxWaitMs;
    let previous = '';
    let observed = false;
    let resumedTab = !!handle.resumedTab;
    // A recovery followed by a draft, edit or busy state still matters to
    // admission: new attempts may have accumulated during the stalled read.
    const result = data => resumedTab ? { ...data, resumedTab: true } : data;
    do {
      signal?.throwIfAborted();
      const { client, cdpSessionId } = handle;
      let ready;
      try {
        ready = await readReadyProbe(handle, { binding, signal, wake: wake && !resumedTab,
          timeoutMs: handle.resumedTab ? 10000 : undefined });
      } catch (error) {
        signal?.throwIfAborted();
        // A new execution context can be committed while the first read is
        // in flight. Only repeat the read on the newly attached page.
        if (!handle.resumedTab || !/execution context was destroyed|cannot find context with specified id|inspected target navigated/i.test(error.message)) throw error;
        if (Date.now() - start >= LOAD_TIMEOUT_MS) return result({ status: 'unavailable' });
        await sleep(100, signal);
        continue;
      }
      resumedTab ||= !!ready?.resumedTab;
      if ((wait || !handle.created) && !observed && ready?.href === binding.chatUrl && Number.isFinite(ready.documentId)) {
        await managedTabs?.observe(sid, handle, ready, binding, { signal, passive: true });
        observed = true;
      }
      if (!ready?.ready || ready.busy || ready.editing || ready.hasDraft || binding.pendingDelivery || binding.reviewedDelivery) stamps.delete(expected);
      if (ready?.needsLogin) return result({ status: 'unavailable' });
      if (ready?.editing && expected && extractGeminiChatId(ready.href) === expected) return result({ editing: true, hasDraft: true });
      // Some discarded pages still answer on an empty initial document.
      // Allow a normal load to finish first. Never escalate a draft or reply.
      const empty = handle.reconnect && !handle.resumedTab && isEmptyBoundPage(ready, binding, expected);
      if (empty && ready.readyState === 'complete' && Date.now() - start >= Math.min(2000, maxWaitMs / 2)) return { reconnect: true };
      if (!empty && ready?.ready && !ready.busy && (!handle.openedExistingChat || ready.readyState === 'complete' || !ready.readyState)) {
        if (!expected || extractGeminiChatId(ready.href) !== expected || !matchesGeminiAccount(ready.href, binding.chatUrl)) return result({ status: 'tab_navigated' });
        managedTabs?.reopened(sid);
        // Background checks only: avoid parsing every Markdown panel on every tick.
        // Periodically force a full scan for edits before the visible tail.
        const stamp = passive && createHash('sha256').update(JSON.stringify([binding.updatedAt, ready.responseIds,
          ready.responseCount, ready.userQueryCount, ready.lastUserText, ready.lastUserId, ready.responseTextHeads, ready.hasDraft])).digest('hex');
        const cached = stamps.get(expected);
        if (passive && cached?.stamp === stamp && start - cached.at < 60000) return { unchanged: true };
        const page = await evalJson(client, buildReadConversationTurnsScript({ recovery }), cdpSessionId, { signal });
        if (extractGeminiChatId(page?.href) !== expected || !matchesGeminiAccount(page.href, binding.chatUrl)) return result({ status: 'tab_navigated' });
        if (page.editing || page.busy) stamps.delete(expected);
        if (page.editing) return result({ editing: true, hasDraft: true });
        if (!page.busy && Array.isArray(page.turns)) {
          const signature = JSON.stringify([ready.documentId, page.turns.length, page.turns.at(-1)]);
          if (!wait || (!handle.openedExistingChat && !resumedTab) || (page.turns.length && previous === signature)) {
            if (!page.turns.length) return result({ status: 'incomplete' });
            if (passive && !ready.hasDraft && !binding.pendingDelivery && !binding.reviewedDelivery
              && page.turns.every(t => t.userText?.trim() && t.assistantText?.trim())) {
              stamps.set(expected, { stamp, at: start });
              if (stamps.size > 10) stamps.delete(stamps.keys().next().value);
            }
            return result({ turns: page.turns, hasDraft: !!ready.hasDraft });
          }
          previous = signature;
        }
      }
      if (!wait || (!ready?.busy && Date.now() - start > LOAD_TIMEOUT_MS)) return result({ status: ready?.busy ? 'web_busy' : previous ? 'incomplete' : 'unavailable' });
      await sleep(Math.max(100, pollIntervalMs), signal);
    } while (Date.now() < deadline);
    return result({ status: previous ? 'incomplete' : 'web_busy' });
  }
  async function watchReply(sid, binding, { signal, target } = {}) {
    signal?.throwIfAborted();
    const expected = extractGeminiChatId(binding?.chatUrl);
    if (!expected) return { status: 'tab_navigated' };
    const expectedAccountIndex = extractGeminiAccountIndex(binding.chatUrl);
    let handle = target || null;
    try {
      if (!handle) {
        handle = await acquire(binding, signal, { existingOnly: true, watchOnly: true, sid, preflight: false });
      }
      signal?.throwIfAborted();
      if (!handle) return { status: 'tab_not_open' };
      if (!handle.client && typeof handle.status === 'string' && handle.status) return { status: handle.status };
      if (!handle.client || handle.created || handle.resumedTab) return { status: 'unavailable' };
      if (typeof handle.tab?.url === 'string' && handle.tab.url
          && (extractGeminiChatId(handle.tab.url) !== expected || !matchesGeminiAccount(handle.tab.url, binding.chatUrl))) {
        return { status: 'tab_navigated' };
      }
      if (!target && occupied(handle.tab, sid)) return { status: 'busy' };
      signal?.throwIfAborted();
      const page = await evalJson(
        handle.client,
        buildWatchReplyScript({ expectedChatId: expected, expectedAccountIndex }),
        handle.cdpSessionId,
        { signal, timeoutMs: 2500 },
      );
      signal?.throwIfAborted();
      if (!page || typeof page !== 'object') return { status: 'unavailable' };
      if (page.status === 'needs_login' || page.needsLogin === true) return { status: 'needs_login' };
      if (page.status === 'tab_navigated' || extractGeminiChatId(page.href) !== expected || !matchesGeminiAccount(page.href, binding.chatUrl)) {
        return { status: 'tab_navigated' };
      }
      if (page.status === 'editing' || page.editing === true) return { status: 'editing' };
      if (page.status === 'ambiguous' || page.status === 'duplicate') return { status: page.status };
      if (page.status === 'unavailable' || page.ready === false) return { status: 'unavailable' };
      if (!Array.isArray(page.turns) || page.turns.length === 0) return { status: 'incomplete' };
      return {
        busy: Boolean(page.busy),
        turns: page.turns,
        ...(Number.isSafeInteger(page.activity) && page.activity >= 0 ? { activity: page.activity } : {}),
      };
    } finally {
      if (!target && handle && typeof handle.release === 'function') await handle.release().catch(() => {});
    }
  }
  return async function read(sid, binding, { mode, signal, target }) {
    if (mode === 'watch_reply') return watchReply(sid, binding, { signal, target });
    const wait = mode === 'preflight';
    let handle = target || await acquire(binding, signal, { existingOnly: !wait, sid, preflight: wait,
      ...(mode === 'recover_reply' && { watchOnly: true }) });
    if (!handle && (mode === 'auto_pull' || mode === 'peek') && managedTabs?.isParked(sid, binding)) return { unchanged: true };
    if (!handle) return { status: 'tab_not_open' };
    const scan = async () => {
      if (!target && occupied(handle.tab, sid)) return { status: 'busy' };
      return snapshot(sid, handle, binding, { signal, wait, passive: mode === 'auto_pull', recovery: mode === 'recover_reply',
        wake: wait || mode === 'pull' || mode === 'before_send' });
    };
    try {
      // One wake attempt, then at most one read-only reattachment if Chrome
      // replaces the page after acknowledging the wake.
      for (let i = 0; i < 2 && !target && wait && handle.reconnect; i++) {
        try {
          const page = await scan();
          if (!page.reconnect) return page;
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.code !== 'CDP_EVALUATE_TIMEOUT' && !/CDP (?:connection|WebSocket) (?:is )?closed|Session with given id not found|Target closed/i.test(error.message)) throw error;
        }
        stamps.delete(extractGeminiChatId(binding.chatUrl));
        const previous = handle;
        handle = null;
        await previous.release().catch(() => {});
        signal?.throwIfAborted();
        handle = await previous.reconnect();
      }
      return await scan();
    } catch (error) {
      stamps.delete(extractGeminiChatId(binding.chatUrl));
      throw error;
    } finally {
      if (!target && handle) await handle.release().catch(() => {});
    }
  };
}
