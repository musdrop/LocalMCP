import { evalJson, extractGeminiChatId, matchesGeminiAccount, sleep } from './transport.js';
import { buildReadConversationTurnsScript, buildReadyAndBaselineScript } from './dom-scripts.js';
import { createHash } from 'node:crypto';

// The only browser-facing port used by the reconciler. A passive check never
// creates a target. All snapshots are checked against the page, not the tab list.
export function createHistoryPort({ acquire, occupied, pollIntervalMs, maxWaitMs, managedTabs }) {
  const stamps = new Map();
  async function snapshot(sid, handle, binding, { signal, wait = false, passive = false, recovery = false } = {}) {
    const expected = extractGeminiChatId(binding.chatUrl);
    const start = Date.now();
    const deadline = start + maxWaitMs;
    let previous = '';
    let observed = false;
    do {
      signal?.throwIfAborted();
      const { client, cdpSessionId } = handle;
      const ready = await evalJson(client, buildReadyAndBaselineScript({ probe: true }), cdpSessionId);
      if ((wait || !handle.created) && !observed && ready?.href === binding.chatUrl && Number.isFinite(ready.documentId)) {
        await managedTabs?.observe(sid, handle, ready, binding, { signal, passive: true });
        observed = true;
      }
      if (!ready?.ready || ready.busy || ready.editing || ready.hasDraft || binding.pendingDelivery || binding.reviewedDelivery) stamps.delete(expected);
      if (ready?.needsLogin) return { status: 'unavailable' };
      if (ready?.editing && expected && extractGeminiChatId(ready.href) === expected) return { editing: true, hasDraft: true };
      if (ready?.ready && !ready.busy && (!handle.openedExistingChat || ready.readyState === 'complete' || !ready.readyState)) {
        if (!expected || extractGeminiChatId(ready.href) !== expected || !matchesGeminiAccount(ready.href, binding.chatUrl)) return { status: 'tab_navigated' };
        managedTabs?.reopened(sid);
        // Background checks only: avoid parsing every Markdown panel on every tick.
        // Periodically force a full scan for edits before the visible tail.
        const stamp = passive && createHash('sha256').update(JSON.stringify([binding.updatedAt, ready.responseIds,
          ready.responseCount, ready.userQueryCount, ready.lastUserText, ready.lastUserId, ready.responseTextHeads, ready.hasDraft])).digest('hex');
        const cached = stamps.get(expected);
        if (passive && cached?.stamp === stamp && start - cached.at < 60000) return { unchanged: true };
        const page = await evalJson(client, buildReadConversationTurnsScript({ recovery }), cdpSessionId);
        if (extractGeminiChatId(page?.href) !== expected || !matchesGeminiAccount(page.href, binding.chatUrl)) return { status: 'tab_navigated' };
        if (page.editing || page.busy) stamps.delete(expected);
        if (page.editing) return { editing: true, hasDraft: true };
        if (!page.busy && Array.isArray(page.turns)) {
          const signature = JSON.stringify([page.turns.length, page.turns.at(-1)]);
          if (!handle.openedExistingChat || !wait || (page.turns.length && previous === signature)) {
            if (!page.turns.length) return { status: 'incomplete' };
            if (passive && !ready.hasDraft && !binding.pendingDelivery && !binding.reviewedDelivery
              && page.turns.every(t => t.userText?.trim() && t.assistantText?.trim())) {
              stamps.set(expected, { stamp, at: start });
              if (stamps.size > 10) stamps.delete(stamps.keys().next().value);
            }
            return { turns: page.turns, hasDraft: !!ready.hasDraft };
          }
          previous = signature;
        }
      }
      if (!wait || (!ready?.busy && Date.now() - start > 15000)) return { status: ready?.busy ? 'web_busy' : previous ? 'incomplete' : 'unavailable' };
      await sleep(Math.max(100, pollIntervalMs), signal);
    } while (Date.now() < deadline);
    return { status: previous ? 'incomplete' : 'web_busy' };
  }
  return async function read(sid, binding, { mode, signal, target }) {
    const wait = mode === 'preflight';
    const handle = target || await acquire(binding, signal, { existingOnly: !wait, sid });
    if (!handle && (mode === 'auto_pull' || mode === 'peek') && managedTabs?.isParked(sid, binding)) return { unchanged: true };
    if (!handle) return { status: 'tab_not_open' };
    try {
      if (!target && occupied(handle.tab, sid)) return { status: 'busy' };
      return await snapshot(sid, handle, binding, { signal, wait, passive: mode === 'auto_pull', recovery: mode === 'recover_reply' });
    } finally {
      if (!target) await handle.release().catch(() => {});
    }
  };
}
