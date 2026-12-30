import { createHash } from 'node:crypto';
import { computeModelSource } from '../llm/model-catalog.js';
import { reconcileSyncLedger } from '../sync/reconcile.js';
import { buildReadConversationTurnsScript, buildReadyAndBaselineScript, buildWatchTabScript } from './dom-scripts.js';
import { evalJson, extractGeminiAccountIndex, extractGeminiChatId, isGeminiBlankAppUrl, selectMatchingGeminiTab } from './transport.js';

const MINUTE = 60_000;
export const FIRST_TAB_TTL_MS = 5 * MINUTE;
const META = 'managedGeminiTabsV1';
const MAX_TRACKED = 256;
const fingerprint = value => createHash('sha256').update(value).digest('hex');
const account = url => extractGeminiAccountIndex(url) || '0';
export const validTabIdle = n => Number.isInteger(n) && n >= 0 && n <= 1440;
export const validTabLimit = n => Number.isInteger(n) && n >= 1 && n <= 50;

export function tabSettings(saved, fallback = {}) {
  return {
    tabIdleMinutes: validTabIdle(saved?.tabIdleMinutes) ? saved.tabIdleMinutes : validTabIdle(fallback.tabIdleMinutes) ? fallback.tabIdleMinutes : 10,
    maxManagedTabs: validTabLimit(saved?.maxManagedTabs) ? saved.maxManagedTabs : validTabLimit(fallback.maxManagedTabs) ? fallback.maxManagedTabs : 5,
  };
}

function protectedBinding(b) {
  return b?.pendingDelivery || b?.reviewedDelivery || b?.lateDeliveries?.length
    || b?.parkedInputs?.length || b?.admissionCheckPending || b?.syncLedger?.diverged;
}

// Only an automatic create followed by an observation of that document can
// establish ownership. A binding or a matching URL alone never grants it.
export function createTabManager({ store, runtime, inspect, busy, onParked, onError }) {
  const owned = new Map();
  const parked = new Map();
  const retired = new Map();
  let sweeping, closing, controller, focusUntil = 0, pendingSave = false;
  const saved = store.getMeta?.(META);
  for (const r of Array.isArray(saved?.owned) ? saved.owned.slice(-MAX_TRACKED) : []) {
    if (r?.id && r.sid && Number.isFinite(r.doc) && Number.isFinite(r.at) && typeof r.blank === 'boolean') owned.set(r.id, r);
  }
  for (const r of Array.isArray(saved?.parked) ? saved.parked : []) {
    if (r?.sid && r.url && r.source) parked.set(r.sid, r);
  }

  function save() {
    pendingSave = false;
    // Bound memory even if cleanup is disabled or a browser never returns.
    // Dropping an ownership record never closes the underlying tab.
    if (owned.size > MAX_TRACKED) {
      const oldest = [...owned.values()].sort((a, b) => a.at - b.at)[0];
      owned.delete(oldest.id);
      retired.delete(oldest.id);
    }
    // The session pool can also expire a binding independently of an unbind.
    for (const sid of parked.keys()) if (!store.has(sid)) parked.delete(sid);
    // Do not persist debugging endpoints, URL query strings, prompts or DOM data.
    try {
      store.setMeta?.(META, { owned: [...owned.values()].filter(r => !retired.has(r.id)), parked: [...parked.values()] });
    } catch { onError?.('无法保存标签页清理记录。'); }
  }

  function reopened(sid) {
    if (parked.delete(sid)) save();
  }

  function select(tabs, binding, sid, browserUrl) {
    return selectMatchingGeminiTab(tabs, binding, tab => {
      const r = owned.get(tab.id || tab.targetId);
      const endpoint = tab.wsUrl || browserUrl;
      return r && r.sid === sid && !r.blank && !retired.has(r.id) && endpoint
        && r.endpoint === fingerprint(endpoint) && r.source === computeModelSource(runtime()) && r.url === fingerprint(tab.url);
    });
  }

  function focused(id, sid) {
    const entry = owned.get(id);
    const wasParked = parked.delete(sid);
    if (entry) entry.at = Date.now();
    if (entry || wasParked) save();
  }

  async function watch(handle, page, previousDoc, signal) {
    const script = buildWatchTabScript(page, previousDoc);
    return await evalJson(handle.client, script, handle.cdpSessionId, { signal, timeoutMs: 1500 }).catch(() => false) === true;
  }

  function forget(r) {
    if (owned.get(r.id) !== r) return;
    owned.delete(r.id);
    retired.delete(r.id);
    if (sweeping) pendingSave = true;
    else save();
  }

  // Both normal page reads and cleanup can be the first observation after F5.
  // Renewing the document never authorizes a close in the same inspection.
  async function verifyDocument(r, handle, page, signal) {
    if (owned.get(r.id) !== r || signal?.aborted) return false;
    if (!page?.href || !Number.isFinite(page.documentId)) return false;
    if (page.tabTaken === true || fingerprint(page.href) !== r.url) {
      forget(r);
    } else if (page.documentId === r.doc) {
      if (page.tabTaken === false) return true;
      forget(r); // Missing observer, including a record from an older version.
    } else if (r.blank || retired.has(r.id) || store.get(r.sid)?.chatUrl !== page.href) {
      forget(r);
    } else {
      const verified = await watch(handle, page, r.doc, signal);
      if (signal?.aborted || owned.get(r.id) !== r || r.source !== computeModelSource(runtime())) return false;
      if (!verified || store.get(r.sid)?.chatUrl !== page.href) forget(r);
      else {
        const at = Math.max(r.at, Math.min(page.documentId, Date.now()));
        owned.set(r.id, { ...r, doc: page.documentId, at });
        save();
      }
    }
    return false;
  }

  async function observe(sid, handle, page, binding, { signal, passive = false } = {}) {
    const tab = handle?.tab;
    if (!sid || !tab?.id || !tab.wsUrl || !Number.isFinite(page?.documentId) || !page.href?.startsWith('https://gemini.google.com/')) return;
    const blank = isGeminiBlankAppUrl(page.href);
    if (!blank && page.href === binding?.chatUrl) reopened(sid);
    const old = owned.get(tab.id);
    if (!old && !handle.created) return;
    const source = computeModelSource(runtime());
    const endpoint = fingerprint(tab.wsUrl);
    if (old) {
      if (old.sid !== sid || old.source !== source || old.endpoint !== endpoint || retired.has(old.id)) return;
      const same = await verifyDocument(old, handle, page, signal);
      if (same && !passive) old.at = Date.now();
      return same;
    }
    if (binding?.chatUrl ? page.href !== binding.chatUrl || !extractGeminiChatId(page.href) : !blank) return;
    if (!await watch(handle, page, null, signal) || signal?.aborted || owned.has(tab.id) || source !== computeModelSource(runtime())) return;
    const url = fingerprint(page.href);
    if (!blank) {
      if (store.get(sid)?.chatUrl !== page.href) return;
      // The old tab was absent or showing another chat when we opened this
      // replacement. Returning to it must not restore its former priority.
      for (const r of owned.values()) {
        if (r.sid === sid && r.source === source && r.url === url && !retired.has(r.id)) owned.delete(r.id);
      }
    }
    owned.set(tab.id, { id: tab.id, sid, doc: page.documentId, blank, at: Date.now(),
      account: account(page.href), url, endpoint, source });
    save();
    return true;
  }

  function finish(sid, id) {
    const entry = owned.get(id);
    if (!entry || entry.sid !== sid) return;
    const b = store.get(sid);
    if (entry.blank && b?.tabId === id && extractGeminiChatId(b.chatUrl) && account(b.chatUrl) === entry.account) {
      entry.blank = false;
      entry.url = fingerprint(b.chatUrl);
      parked.delete(sid);
    }
    entry.at = Date.now();
    save();
  }

  function retire(sid, binding) {
    let changed = parked.delete(sid);
    for (const r of owned.values()) {
      if (r.sid !== sid || retired.has(r.id)) continue;
      // After an explicit unbind, retain only the old sync evidence in memory
      // until the old page is checked. Never consult a replacement chat's ledger.
      if (!protectedBinding(binding) && (r.blank || (binding?.chatUrl && r.url === fingerprint(binding.chatUrl)))) {
        retired.set(r.id, { syncLedger: binding?.syncLedger });
        owned.set(r.id, { ...r }); // Invalidate any inspection already in flight.
      } else owned.delete(r.id);
      changed = true;
    }
    if (changed) save();
  }

  function isParked(sid, binding) {
    const r = parked.get(sid);
    return Boolean(r && binding?.chatUrl && r.url === fingerprint(binding.chatUrl) && r.source === computeModelSource(runtime()));
  }

  function canInspect(r, tab) {
    if (owned.get(r.id) !== r || Date.now() < focusUntil) return false;
    const current = store.get(r.sid);
    if (protectedBinding(current) || busy(r.sid, tab, current)) return false;
    if (!r.blank && !retired.has(r.id) && current?.chatUrl !== tab.url) return false;
    return !store.isTabClaimedByOther(r.sid, r.id, extractGeminiChatId(tab.url));
  }

  async function checkPage(r, tab, handle, signal, idleMs) {
    const read = script => evalJson(handle.client, script, handle.cdpSessionId, { signal, timeoutMs: 2000 });
    const probe = buildReadyAndBaselineScript({ probe: true, forCleanup: true });
    const safe = p => p?.documentId === r.doc && p.href === tab.url && p.ready === true && p.readyState === 'complete'
      && p.background === true && (p.hiddenForMs == null || p.hiddenForMs >= idleMs)
      && p.busy === false && p.hasDraft === false && !p.attachmentCount && p.editing === false && p.needsLogin === false;
    const page = await read(probe);
    if (!await verifyDocument(r, handle, page, signal) || !safe(page)) return 'keep';
    if (r.blank) {
      if (page.userQueryCount !== 0 || page.responseCount !== 0) return 'keep';
    } else {
      const ledger = (retired.get(r.id) || store.get(r.sid))?.syncLedger;
      if (!ledger?.entries?.length || !page.userQueryCount) return 'keep';
      const history = await read(buildReadConversationTurnsScript());
      if (history?.href !== tab.url || history.busy !== false || history.editing !== false
          || !Array.isArray(history.turns) || history.turns.length < page.userQueryCount) return 'keep';
      const rec = reconcileSyncLedger({ ledger, webTurns: history.turns });
      if (!rec.anchor || rec.blockedReason || rec.status !== 'in_sync') return 'keep';
    }
    // A long history scan can overlap a foreground switch, edit, or new prompt.
    const last = await read(probe);
    return await verifyDocument(r, handle, last, signal) && safe(last)
      && page.userQueryCount === last.userQueryCount && page.responseCount === last.responseCount
      && page.lastUserId === last.lastUserId && page.lastUserText === last.lastUserText && page.lastContainerId === last.lastContainerId
      && JSON.stringify(page.responseTextHeads) === JSON.stringify(last.responseTextHeads) ? 'close' : 'keep';
  }

  async function sweep(signal) {
    const settings = runtime();
    const { tabIdleMinutes, maxManagedTabs } = tabSettings(settings);
    if (!owned.size || !tabIdleMinutes || signal.aborted) return 0;
    const source = computeModelSource(settings);
    const entries = [...owned.values()].filter(r => r.source === source).sort((a, b) => a.at - b.at);
    const idleMs = (r, count) => r.blank ? FIRST_TAB_TTL_MS
      : retired.has(r.id) || count > maxManagedTabs ? MINUTE : tabIdleMinutes * MINUTE;
    const due = (r, count) => Date.now() - r.at >= idleMs(r, count);
    if (!entries.some(r => due(r, entries.length))) return 0;
    const browser = await inspect({ signal });
    if (!browser.tabs || signal.aborted) return 0;
    const live = new Map(browser.tabs.map(tab => [tab.id, tab]));
    let closed = 0;
    const candidates = entries.filter(r => {
      const tab = live.get(r.id);
      if (tab && fingerprint(tab.wsUrl) === r.endpoint && fingerprint(tab.url) === r.url) return true;
      if (!busy(r.sid, tab, store.get(r.sid))) forget(r);
      return false;
    });
    let count = candidates.length;
    for (const r of candidates) {
      if (signal.aborted || live.size <= 1) break;
      const tab = live.get(r.id);
      if (!due(r, count) || !canInspect(r, tab)) continue;
      let handle;
      try {
        handle = await browser.openCandidate({ tab });
        if (!handle || !canInspect(r, tab)) continue;
        const result = await checkPage(r, tab, handle, signal, idleMs(r, count));
        const current = runtime();
        if (result !== 'close' || signal.aborted || !canInspect(r, tab) || !due(r, count)
            || computeModelSource(current) !== source || current.tabIdleMinutes !== settings.tabIdleMinutes
            || current.maxManagedTabs !== settings.maxManagedTabs) continue;
        closing = browser.closeTab(tab);
        if (!await closing || signal.aborted) continue;
        if (!r.blank && !retired.has(r.id) && store.get(r.sid)?.chatUrl === tab.url) {
          parked.set(r.sid, { sid: r.sid, url: r.url, source });
          onParked?.(r.sid);
        }
        live.delete(r.id);
        forget(r);
        closed++;
      } catch { /* Unreachable or unverified targets remain protected. */ }
      finally {
        if (!owned.has(r.id)) count--;
        closing = null;
        await handle?.release().catch(() => {});
      }
    }
    return closed;
  }

  function collect() {
    if (sweeping) return sweeping;
    controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    sweeping = sweep(signal).catch(() => 0).finally(() => {
      sweeping = null;
      if (pendingSave && !controller.signal.aborted) save();
    });
    return sweeping;
  }
  return {
    select, observe, finish, retire, isParked, reopened, focused, collect,
    async beforeUse(focus = false) {
      if (focus) focusUntil = Date.now() + 30_000;
      if (closing) await closing.catch(() => {});
    },
    start() {
      // Offset from the Host's 15-second sync poll so the same sessions do
      // not hold a sync lock on every cleanup tick.
      let timer = setTimeout(function tick() {
        timer = setTimeout(tick, 30_000);
        timer.unref?.();
        void collect();
      }, 7000);
      timer.unref?.();
      return () => { clearTimeout(timer); controller?.abort(); };
    },
  };
}
