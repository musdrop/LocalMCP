// Versioned, connection- and account-scoped Gemini Web model catalog.
// Keeps per-account model lists and per-model capability revisions separate so:
//   - parallel probes (e.g. Helium finishing after Neon) merge without loss;
//   - stale menu or capability observations never overwrite newer ones;
//   - unverified/ambiguous/empty snapshots never remove existing models;
//   - identical observations skip disk persistence entirely.

import crypto from 'node:crypto';
import { GEMINI_THINKING_LEVELS } from '../cdp/dom-selectors.js';
import { extractGeminiAccountIndex, isGeminiUrl } from '../cdp/transport.js';

export const GEMINI_CDP_MODEL_ID = 'gemini-web';
export const GEMINI_WEB_MODEL_PREFIX = 'web:';
export const EFFORT_CACHE_TTL_MS = 5 * 60_000;
const MAX_TAB_SELECTIONS = 128;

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

export function normalizeAccountIndex(accountOrUrl) {
  const raw = String(accountOrUrl ?? '').trim();
  if (!raw) return '0';
  if (isGeminiUrl(raw)) return extractGeminiAccountIndex(raw) || '0';
  return raw;
}

export function modelIdentityKey(label, modeId = '') {
  return `${String(label || '').replace(/\s+/g, ' ').trim().toLowerCase()}\0${String(modeId || '').trim()}`;
}

export function computeModelSource(runtimeSettings = {}) {
  // Keep the browser WebSocket URL and profile path out of the catalog.
  return crypto.createHash('sha256')
    .update(JSON.stringify([runtimeSettings.cdpUrl || '', runtimeSettings.chromeProfileDir || '']))
    .digest('hex');
}

export function normalizeDiscoveredModels(rawOptions) {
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

function cloneModel(model) {
  if (!model || typeof model !== 'object') return model;
  const copy = { ...model };
  if (Array.isArray(model.reasoningEfforts)) {
    copy.reasoningEfforts = [...model.reasoningEfforts];
  }
  return copy;
}

function cloneModels(models) {
  return Array.isArray(models) ? models.map(cloneModel) : [];
}

function filterEfforts(efforts) {
  return GEMINI_THINKING_LEVELS.map(e => e.id).filter(id => efforts.includes(id));
}

function modelSignature(models) {
  return JSON.stringify(
    models,
    (key, value) => (key === 'effortsCheckedAt' || key === 'updatedAt') ? undefined : value,
  );
}

function tabSelectionKey({ chatId = '', tabId = '' } = {}) {
  const cid = String(chatId || '').trim();
  if (cid) return `chat:${cid}`;
  const tid = String(tabId || '').trim();
  if (tid) return `tab:${tid}`;
  return '';
}

function createEmptyBucket() {
  return {
    models: [],
    discoveredAt: 0,
    updatedAt: '',
    listRevision: 0,
    selectionRevision: 0,
    effortRevisions: new Map(),
    tabSelections: new Map(), // tabSelectionKey -> { label, modeId?, reasoningEffort?, checkedAt, revision }
  };
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function copyPriorEffortFields(target, prior) {
  if (!prior?.reasoningEfforts) return;
  target.reasoningEfforts = [...prior.reasoningEfforts];
  if (prior.effortsCheckedAt !== undefined) target.effortsCheckedAt = prior.effortsCheckedAt;
  if (prior.effortLanguage) target.effortLanguage = prior.effortLanguage;
}

export function createModelCatalog({
  bindingStore = null,
  getRuntimeSettings = () => ({}),
  getActiveTurns = () => null,
  onModelsUpdated = null,
} = {}) {
  let source = computeModelSource(getRuntimeSettings());
  let sourceEpoch = 0;
  let nextRevision = 0;
  const accounts = new Map();
  let activeAccount = '0';

  function getOrCreateBucket(account) {
    const key = normalizeAccountIndex(account);
    let bucket = accounts.get(key);
    if (!bucket) {
      bucket = createEmptyBucket();
      accounts.set(key, bucket);
    }
    return bucket;
  }

  function buildPersistSignature() {
    const accountsObj = {};
    for (const [acc, bucket] of [...accounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!bucket.models.length && !bucket.tabSelections.size && acc !== activeAccount) continue;
      const tabSelections = {};
      for (const [tk, sel] of [...bucket.tabSelections.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        tabSelections[tk] = {
          label: sel.label,
          ...(sel.modeId ? { modeId: sel.modeId } : {}),
          ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
        };
      }
      accountsObj[acc] = { models: bucket.models, tabSelections };
    }
    return JSON.stringify(
      { source, account: activeAccount, accounts: accountsObj },
      (key, value) => (key === 'effortsCheckedAt' || key === 'updatedAt' || key === 'checkedAt' || key === 'revision') ? undefined : value,
    );
  }

  function buildPersistedPayload(timestamp = new Date().toISOString()) {
    const accountsObj = {};
    for (const [acc, bucket] of [...accounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!bucket.models.length && !bucket.tabSelections.size && acc !== activeAccount) continue;
      const tabSelections = {};
      for (const [tk, sel] of [...bucket.tabSelections.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        tabSelections[tk] = {
          label: sel.label,
          ...(sel.modeId ? { modeId: sel.modeId } : {}),
          ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
          ...(sel.checkedAt ? { checkedAt: sel.checkedAt } : {}),
        };
      }
      accountsObj[acc] = {
        models: cloneModels(bucket.models),
        ...(Object.keys(tabSelections).length ? { tabSelections } : {}),
        updatedAt: bucket.updatedAt || timestamp,
      };
    }
    return {
      source,
      account: activeAccount,
      models: cloneModels(accounts.get(activeAccount)?.models || []),
      accounts: accountsObj,
      updatedAt: timestamp,
    };
  }

  function hydrateFromStore() {
    const persisted = bindingStore && typeof bindingStore.getMeta === 'function'
      ? bindingStore.getMeta('discoveredWebModels')
      : null;
    if (!isPlainObject(persisted)) return;
    if (persisted.source && persisted.source !== source) return;
    const loadedAccount = normalizeAccountIndex(persisted.account);
    activeAccount = loadedAccount;
    if (isPlainObject(persisted.accounts)) {
      for (const [rawAcc, entry] of Object.entries(persisted.accounts)) {
        if (!isPlainObject(entry) || !Array.isArray(entry.models)) continue;
        const acc = normalizeAccountIndex(rawAcc);
        const bucket = getOrCreateBucket(acc);
        bucket.models = cloneModels(entry.models);
        bucket.updatedAt = typeof entry.updatedAt === 'string' ? entry.updatedAt : '';
        if (isPlainObject(entry.tabSelections)) {
          const recent = Object.entries(entry.tabSelections).sort((a, b) => (a[1]?.checkedAt || 0) - (b[1]?.checkedAt || 0));
          for (const [tk, sel] of recent.slice(-MAX_TAB_SELECTIONS)) {
            if (!isPlainObject(sel) || !sel.label) continue;
            bucket.tabSelections.set(tk, {
              label: String(sel.label),
              ...(sel.modeId ? { modeId: String(sel.modeId) } : {}),
              ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}),
              checkedAt: Number.isFinite(sel.checkedAt) ? sel.checkedAt : 0,
              revision: 0,
            });
          }
        }
      }
    } else if (Array.isArray(persisted.models)) {
      const bucket = getOrCreateBucket(loadedAccount);
      bucket.models = cloneModels(persisted.models);
      bucket.updatedAt = typeof persisted.updatedAt === 'string' ? persisted.updatedAt : '';
    }
  }

  hydrateFromStore();
  let lastPersistedSignature = buildPersistSignature();

  function persistIfChanged() {
    if (!bindingStore || typeof bindingStore.setMeta !== 'function') return false;
    const nextSig = buildPersistSignature();
    if (nextSig === lastPersistedSignature) return false;
    const payload = buildPersistedPayload();
    bindingStore.setMeta('discoveredWebModels', payload);
    lastPersistedSignature = nextSig;
    return true;
  }

  function notify(models, verifiedAccount, meta) {
    if (typeof onModelsUpdated !== 'function') return;
    try {
      onModelsUpdated(models, verifiedAccount, meta);
    } catch (_) { /* non-fatal */ }
  }

  function isProtectedByActiveTurn(modelLabel, account) {
    const turns = typeof getActiveTurns === 'function' ? getActiveTurns() : null;
    if (!turns || typeof turns.values !== 'function') return false;
    for (const turn of turns.values()) {
      if (!turn || turn.disposed) continue;
      if (turn.verifiedSelection?.modelLabel !== modelLabel || !turn.verifiedSelection.reasoningEffort) continue;
      if (normalizeAccountIndex(turn.account || turn.binding?.chatUrl || turn.latestHref) !== account) continue;
      return true;
    }
    return false;
  }

  function getModels(account = activeAccount, { chatId = '', tabId = '', strictTab = false } = {}) {
    const acc = normalizeAccountIndex(account);
    const bucket = accounts.get(acc);
    if (!bucket) return [];
    const now = Date.now();
    const tKey = tabSelectionKey({ chatId, tabId });
    const tabSel = strictTab ? (tKey ? bucket.tabSelections.get(tKey) : null) : null;
    return bucket.models.map((model) => {
      let entry = cloneModel(model);
      const hasEfforts = Boolean(entry.reasoningEfforts || entry.reasoningEffort);
      if (hasEfforts) {
        const age = now - entry.effortsCheckedAt;
        if (!(age >= 0 && age < EFFORT_CACHE_TTL_MS) && !isProtectedByActiveTurn(entry.label, acc)) {
          const { reasoningEffort, reasoningEfforts, effortLanguage, effortsCheckedAt, ...base } = entry;
          entry = base;
        }
      }
      if (strictTab) {
        const matchedTab = Boolean(
          tabSel
          && tabSel.label === entry.label
          && (!tabSel.modeId || !entry.modeId || tabSel.modeId === entry.modeId),
        );
        entry.selected = matchedTab;
        delete entry.reasoningEffort;
        if (matchedTab && now >= tabSel.checkedAt && now - tabSel.checkedAt < EFFORT_CACHE_TTL_MS
          && tabSel.reasoningEffort && entry.reasoningEfforts?.includes(tabSel.reasoningEffort)) {
          entry.reasoningEffort = tabSel.reasoningEffort;
        }
      }
      return entry;
    });
  }

  function getRawModels(account = activeAccount) {
    const bucket = accounts.get(normalizeAccountIndex(account));
    return bucket ? cloneModels(bucket.models) : [];
  }

  function hasModels(account = activeAccount) {
    const bucket = accounts.get(normalizeAccountIndex(account));
    return Boolean(bucket && bucket.models.length > 0);
  }

  function getDiscoveredAt(account = activeAccount) {
    return accounts.get(normalizeAccountIndex(account))?.discoveredAt || 0;
  }

  function beginProbe(account = activeAccount) {
    const currentSource = computeModelSource(getRuntimeSettings());
    if (currentSource !== source) resetSource();
    return {
      revision: ++nextRevision,
      source,
      sourceEpoch,
      account: normalizeAccountIndex(account),
    };
  }

  function isTokenStale(token) {
    if (!token) return true;
    return token.sourceEpoch !== sourceEpoch || token.source !== source;
  }

  function saveSnapshot(token, options, current, {
    temporary = false,
    complete = true,
    setActiveAccount = false,
    chatId = '',
    tabId = '',
    sessionId = '',
    isOwn = undefined,
  } = {}) {
    if (isTokenStale(token)) {
      return { stale: true, changed: false, persisted: false, models: getModels(activeAccount), account: activeAccount, complete: false };
    }
    const account = token.account;
    const bucket = getOrCreateBucket(account);
    const rawNormalized = normalizeDiscoveredModels(options);
    const listComplete = Boolean(complete && rawNormalized.length > 0);
    const prevVisible = getModels(account);
    const prevActiveAccount = activeAccount;
    const now = Date.now();
    const isoNow = new Date(now).toISOString();

    const isListNewer = listComplete && token.revision >= bucket.listRevision;
    const isSelectionAllowed = !temporary && token.revision >= bucket.selectionRevision;
    const tKey = !temporary ? tabSelectionKey({ chatId, tabId }) : '';

    if (isListNewer) {
      bucket.listRevision = token.revision;
      const nextEffortRevisions = new Map();
      for (const model of rawNormalized) {
        const key = modelIdentityKey(model.label, model.modeId);
        const prior = bucket.models.find(m => m.label === model.label && m.modeId === model.modeId);
        const priorEffortRev = bucket.effortRevisions.get(key) || 0;
        // An unselected model's capabilities are unknown until it has actually
        // been selected. Never copy another model's levels or the tab's default.
        const observed = current?.label === model.label && model.selected;
        if (observed && Array.isArray(current.efforts)) {
          if (token.revision >= priorEffortRev) {
            model.reasoningEfforts = filterEfforts(current.efforts);
            model.effortsCheckedAt = now;
            if (current.effortLanguage === 'en') model.effortLanguage = 'en';
            nextEffortRevisions.set(key, token.revision);
          } else if (prior?.reasoningEfforts) {
            copyPriorEffortFields(model, prior);
            nextEffortRevisions.set(key, priorEffortRev);
          }
        } else if (prior?.reasoningEfforts) {
          copyPriorEffortFields(model, prior);
          if (priorEffortRev) nextEffortRevisions.set(key, priorEffortRev);
        }

        // A disposable tab or stale probe has no standing as the current conversation.
        if (temporary || !isSelectionAllowed) {
          model.selected = Boolean(prior?.selected);
          if (model.selected && prior?.reasoningEffort && model.reasoningEfforts?.includes(prior.reasoningEffort)) {
            model.reasoningEffort = prior.reasoningEffort;
          }
        } else {
          const selectedId = current?.label === model.label
            ? (Array.isArray(current?.efforts) ? current?.reasoningEffort : prior?.selected ? prior?.reasoningEffort : undefined)
            : undefined;
          if (model.selected && selectedId && model.reasoningEfforts?.includes(selectedId)) {
            model.reasoningEffort = selectedId;
          }
        }
      }
      if (isSelectionAllowed && rawNormalized.filter(m => m.selected).length === 1) {
        bucket.selectionRevision = token.revision;
      }
      bucket.models = rawNormalized;
      bucket.effortRevisions = nextEffortRevisions;
      bucket.discoveredAt = now;
      bucket.updatedAt = isoNow;
    } else if (current?.label && Array.isArray(current.efforts)) {
      // Either the menu list is incomplete/ambiguous, OR an older parallel probe
      // (e.g. Helium finishing after Neon) is reporting verified efforts for its
      // own model. Merge ONLY that model's observed efforts without touching the
      // menu list or newer models' capabilities.
      const obsOpt = rawNormalized.find(o => o.label === current.label);
      const target = bucket.models.find(m => m.label === current.label && (!obsOpt || m.modeId === obsOpt.modeId));
      if (target) {
        const key = modelIdentityKey(target.label, target.modeId);
        const priorEffortRev = bucket.effortRevisions.get(key) || 0;
        if (token.revision >= priorEffortRev) {
          target.reasoningEfforts = filterEfforts(current.efforts);
          target.effortsCheckedAt = now;
          if (current.effortLanguage === 'en') target.effortLanguage = 'en';
          else delete target.effortLanguage;
          bucket.effortRevisions.set(key, token.revision);
          if (isSelectionAllowed && target.selected && current.reasoningEffort && target.reasoningEfforts.includes(current.reasoningEffort)) {
            target.reasoningEffort = current.reasoningEffort;
            bucket.selectionRevision = token.revision;
          } else if (target.reasoningEffort && !target.reasoningEfforts.includes(target.reasoningEffort)) {
            delete target.reasoningEffort;
          }
          if (listComplete) bucket.discoveredAt = Math.max(bucket.discoveredAt, now);
          bucket.updatedAt = isoNow;
        }
      }
    } else if (listComplete) {
      bucket.discoveredAt = Math.max(bucket.discoveredAt, now);
    }

    // Record real-tab selection evidence per (account, chatId|tabId) so session
    // panels show a checkmark ONLY when this session's real tab was observed.
    let tabSelectionChanged = false;
    if (tKey && listComplete) {
      const checkedList = rawNormalized.filter(m => m.selected);
      const observedLabel = current?.label || (checkedList.length === 1 ? checkedList[0].label : '');
      const observedOpt = observedLabel ? rawNormalized.find(m => m.label === observedLabel) : null;
      if (observedLabel && (!current?.label || checkedList.length === 0 || checkedList.some(m => m.label === observedLabel))) {
        const priorTab = bucket.tabSelections.get(tKey);
        if (!priorTab || token.revision >= (priorTab.revision || 0)) {
          const observedEffort = Array.isArray(current?.efforts)
            ? (current.reasoningEffort && filterEfforts(current.efforts).includes(current.reasoningEffort) ? current.reasoningEffort : undefined)
            : (priorTab?.label === observedLabel ? priorTab.reasoningEffort : undefined);
          const nextTab = {
            label: observedLabel,
            ...(observedOpt?.modeId ? { modeId: observedOpt.modeId } : {}),
            ...(observedEffort ? { reasoningEffort: observedEffort } : {}),
            checkedAt: Array.isArray(current?.efforts) ? now : priorTab?.checkedAt || 0,
            revision: token.revision,
          };
          tabSelectionChanged = !priorTab
            || priorTab.label !== nextTab.label
            || priorTab.modeId !== nextTab.modeId
            || priorTab.reasoningEffort !== nextTab.reasoningEffort;
          bucket.tabSelections.delete(tKey);
          bucket.tabSelections.set(tKey, nextTab);
          if (bucket.tabSelections.size > MAX_TAB_SELECTIONS) bucket.tabSelections.delete(bucket.tabSelections.keys().next().value);
        }
      }
    }

    if (listComplete && (setActiveAccount || !hasModels(activeAccount))) {
      activeAccount = account;
    }

    const activeAccountChanged = activeAccount !== prevActiveAccount;
    const persisted = persistIfChanged();
    const nextVisible = getModels(account);
    const visibleChanged = modelSignature(nextVisible) !== modelSignature(prevVisible);
    const notifyMeta = {
      account,
      activeAccount,
      complete: listComplete,
      ...(chatId ? { chatId: String(chatId) } : {}),
      ...(tabId ? { tabId: String(tabId) } : {}),
      ...(sessionId ? { sessionId: String(sessionId) } : {}),
      ...(isOwn !== undefined ? { isOwn: Boolean(isOwn) } : {}),
      temporary: Boolean(temporary),
      tabOnly: Boolean(sessionId && (chatId || tabId)),
    };

    if (visibleChanged || activeAccountChanged || tabSelectionChanged) {
      const verifiedAccount = !temporary && listComplete && Array.isArray(current?.efforts) ? account : undefined;
      const notifyModels = tKey ? getModels(account, { chatId, tabId, strictTab: true }) : nextVisible;
      notify(notifyModels, verifiedAccount, notifyMeta);
    }

    return {
      stale: false,
      changed: visibleChanged || activeAccountChanged || tabSelectionChanged,
      persisted,
      models: nextVisible,
      account,
      complete: listComplete,
      meta: notifyMeta,
    };
  }

  function activateAccount(account) {
    const acc = normalizeAccountIndex(account);
    if (acc === activeAccount) return false;
    activeAccount = acc;
    persistIfChanged();
    notify(getModels(activeAccount), undefined, { account: activeAccount, complete: hasModels(activeAccount), activeAccount });
    return true;
  }

  function resetSource() {
    const nextSource = computeModelSource(getRuntimeSettings());
    if (nextSource === source) return false;
    source = nextSource;
    sourceEpoch += 1;
    accounts.clear();
    activeAccount = '0';
    const payload = { source, account: '0', models: [], accounts: {}, updatedAt: new Date().toISOString() };
    if (bindingStore && typeof bindingStore.setMeta === 'function') {
      bindingStore.setMeta('discoveredWebModels', payload);
    }
    lastPersistedSignature = buildPersistSignature();
    notify([], undefined, { account: '0', complete: true, activeAccount: '0' });
    return true;
  }

  return {
    get source() { return source; },
    get sourceEpoch() { return sourceEpoch; },
    get activeAccount() { return activeAccount; },
    beginProbe,
    isTokenStale,
    saveSnapshot,
    getModels,
    getRawModels,
    hasModels,
    getDiscoveredAt,
    activateAccount,
    resetSource,
    notify,
  };
}
