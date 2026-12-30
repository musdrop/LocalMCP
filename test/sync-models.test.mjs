import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  GEMINI_CDP_MODEL_ID,
  GEMINI_CDP_PROVIDER_ID,
  createGeminiBindingStore,
  createGeminiCdpLlmAdapter,
} from '../dsh-plugin/gemini-cdp-llm.js';
import { EFFORT_CACHE_TTL_MS, createModelCatalog } from '../dsh-plugin/llm/model-catalog.js';
import { syncModelPicker } from '../dsh-plugin/cdp/model-picker.js';
import { watchModelSelections } from '../dsh-plugin/host/model-selection.js';

function makeTempDir(prefix = 'localmcp-models-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeTabEnv({
  id,
  href = 'https://gemini.google.com/app/chat0',
  models = ['Auto', 'Helium', 'Neon'],
  selected = 'Auto',
  levels = { Auto: null, Helium: ['低', '中', '高'], Neon: ['Low', 'High'] },
  checked = { Helium: '中', Neon: 'High' },
  ambiguous = [],
  emptyMenu = false,
  selectedCountOverride = null,
  pageFlags = {},
  onOpenMenu = null,
  delayLevelReadMs = 0,
} = {}) {
  const state = {
    id,
    href,
    models: [...models],
    selected,
    levels: structuredClone(levels),
    checked: { ...checked },
    ambiguous: [...ambiguous],
    emptyMenu,
    selectedCountOverride,
    pageFlags: { ...pageFlags },
    menuOpen: false,
    expanded: false,
    opens: 0,
    clicks: [],
    escapes: 0,
    onOpenMenu,
    delayLevelReadMs,
  };

  const client = {
    async send(method, params) {
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Escape') {
        state.escapes += 1;
        state.menuOpen = false;
        state.expanded = false;
        return {};
      }
      if (method !== 'Runtime.evaluate') return {};
      const expr = String(params?.expression || '');

      // Readiness / baseline probe
      if (expr.includes('hasDraft') && expr.includes('editing') && !expr.includes('thinking_level')) {
        const value = {
          ready: !state.pageFlags.notReady && !state.pageFlags.needsLogin,
          needsLogin: Boolean(state.pageFlags.needsLogin),
          busy: Boolean(state.pageFlags.busy),
          hasDraft: Boolean(state.pageFlags.hasDraft),
          editing: Boolean(state.pageFlags.editing),
          hidden: state.pageFlags.hidden ?? true,
          href: state.href,
          title: `Tab ${state.id}`,
          responseCount: 1,
          userQueryCount: 1,
          lastUserId: 'u1',
          lastUserText: 'hi',
          responseIds: ['r1'],
          responseTextHeads: [],
          thoughtTextHeads: [],
        };
        return { result: { value } };
      }

      // Login state fallback
      if (expr.includes('detectNeedsLogin') && !expr.includes('hasDraft')) {
        return {
          result: {
            value: {
              ready: !state.pageFlags.notReady && !state.pageFlags.needsLogin,
              needsLogin: Boolean(state.pageFlags.needsLogin),
              href: state.href,
              title: `Tab ${state.id}`,
            },
          },
        };
      }

      // Open model menu
      if (expr.includes('openedMenu') && expr.includes('alreadyOpen')) {
        if (state.pageFlags.ignoreOpen) return { result: { value: { found: false, openedMenu: false } } };
        if (state.onOpenMenu) await state.onOpenMenu(state);
        state.opens += 1;
        if (state.menuOpen) return { result: { value: { found: true, openedMenu: false, alreadyOpen: true } } };
        state.menuOpen = true;
        return { result: { value: { found: true, openedMenu: true, currentText: state.selected } } };
      }

      // Read/click thinking level (check before readMenu since thinking level script embeds readMenu text)
      if (expr.includes('aria-expanded') && expr.includes('menuitemradio')) {
        if (state.delayLevelReadMs > 0) {
          await new Promise(r => setTimeout(r, state.delayLevelReadMs));
        }
        const levelNames = state.levels[state.selected];
        const menuOptions = buildMenuOptions();
        if (!Array.isArray(levelNames)) {
          return { result: { value: { menu: true, options: menuOptions } } };
        }
        const expandMatch = /const\s+expanded|expand/.test(expr) && expr.includes('state.expanded = true');
        const selectMatch = expr.match(/e\.id === "([^"]*)"/);
        const selectId = selectMatch ? selectMatch[1] : '';
        if (!state.expanded && expandMatch && !selectId) {
          state.expanded = true;
          return { result: { value: { menu: true, options: menuOptions, modelLabel: state.selected, expanded: true } } };
        }
        const toId = name => ({ '低': 'low', '中': 'medium', '高': 'high', low: 'low', medium: 'medium', high: 'high' }[String(name).toLowerCase()] || '');
        const efforts = levelNames.map(toId).filter(Boolean);
        const allEnglish = levelNames.length > 0 && levelNames.every(n => /^[a-z]+$/i.test(n));
        const curName = state.checked[state.selected] || levelNames[0];
        let reasoningEffort = efforts.length ? toId(curName) : undefined;
        let clicked = false;
        if (selectId && efforts.includes(selectId) && reasoningEffort !== selectId) {
          const pickedName = levelNames.find(n => toId(n) === selectId);
          state.checked[state.selected] = pickedName;
          state.clicks.push(pickedName);
          reasoningEffort = selectId;
          clicked = true;
        }
        return {
          result: {
            value: {
              menu: true,
              options: menuOptions,
              modelLabel: state.selected,
              efforts,
              ...(allEnglish ? { effortLanguage: 'en' } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
              ...(clicked ? { clicked: true } : {}),
            },
          },
        };
      }

      // Click model option
      if (expr.includes('const targetModeId')) {
        const labelMatch = expr.match(/const targetLower = "([^"]+)"/);
        const targetLower = labelMatch ? labelMatch[1] : '';
        const found = state.models.find(m => m.toLowerCase() === targetLower);
        if (!found) return { result: { value: { selected: false } } };
        state.selected = found;
        state.expanded = false;
        state.menuOpen = false;
        state.clicks.push(found);
        return { result: { value: { selected: true, label: found } } };
      }

      // Detect model switcher pill
      if (expr.includes('alreadySelected')) {
        const labelMatch = expr.match(/const targetLower = "([^"]*)"/);
        const targetLower = labelMatch ? labelMatch[1] : '';
        const levelNames = state.levels[state.selected];
        const toId = name => ({ '低': 'low', '中': 'medium', '高': 'high', low: 'low', medium: 'medium', high: 'high' }[String(name).toLowerCase()] || '');
        const pillEffort = Array.isArray(levelNames) && levelNames.length ? toId(state.checked[state.selected] || levelNames[0]) : undefined;
        return {
          result: {
            value: {
              found: true,
              alreadySelected: Boolean(targetLower && state.selected.toLowerCase() === targetLower),
              currentText: state.selected,
              ...(pillEffort ? { reasoningEffort: pillEffort } : {}),
            },
          },
        };
      }

      // Read model menu options
      if (expr.includes('hasModelRows') && expr.includes('hasThinkingLevels')) {
        if (!state.menuOpen) {
          return { result: { value: { options: [], menu: false, ambiguous: [], hasModelRows: false, hasThinkingLevels: false } } };
        }
        const options = buildMenuOptions();
        const hasThinkingLevels = Array.isArray(state.levels[state.selected]);
        return {
          result: {
            value: {
              options,
              menu: true,
              ambiguous: [...state.ambiguous],
              hasModelRows: true,
              hasThinkingLevels,
            },
          },
        };
      }

      return { result: { value: {} } };
    },
  };

  function buildMenuOptions() {
    if (state.emptyMenu) return [];
    const ambSet = new Set(state.ambiguous.map(s => s.toLowerCase()));
    const raw = state.models
      .filter(label => !ambSet.has(label.toLowerCase()))
      .map((label, idx) => ({
        label,
        description: `${label} model`,
        selected: state.selectedCountOverride === 0 ? false
          : state.selectedCountOverride === 2 ? idx < 2
            : label === state.selected,
      }));
    return raw;
  }

  return { state, client };
}

function makeMultiTabAdapter({ tabs, bindings = {}, runtime = { cdpUrl: 'http://127.0.0.1:9333' }, stateFile = null, onModelsUpdated, onSelectionResult } = {}) {
  const baseStore = createGeminiBindingStore({ stateFile });
  let setMetaCalls = 0;
  const bindingStore = {
    ...baseStore,
    setMeta(key, value) {
      setMetaCalls += 1;
      return baseStore.setMeta(key, value);
    },
    get setMetaCalls() { return setMetaCalls; },
    resetSetMetaCalls() { setMetaCalls = 0; },
  };
  for (const [sid, b] of Object.entries(bindings)) {
    bindingStore.set(sid, b);
  }
  const tabMap = new Map(tabs.map(t => [t.state.id, t]));
  const openedWsUrls = [];
  const tempTargets = new Map();
  let tempCounter = 0;

  const fetchImpl = async (url) => {
    if (url.endsWith('/json/version')) {
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/b' }) };
    }
    if (url.endsWith('/json/list')) {
      return {
        ok: true,
        json: async () => tabs.map(t => ({
          id: t.state.id,
          type: 'page',
          title: `Tab ${t.state.id}`,
          url: t.state.href,
          webSocketDebuggerUrl: `ws://127.0.0.1:9333/devtools/page/${t.state.id}`,
        })),
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  class MultiTabSocket extends EventTarget {
    constructor(wsUrl) {
      super();
      this.wsUrl = wsUrl;
      openedWsUrls.push(wsUrl);
      this.pageTab = wsUrl.includes('/devtools/page/')
        ? tabMap.get(wsUrl.split('/devtools/page/')[1])
        : null;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const { id, method, params, sessionId } = JSON.parse(raw);
      const reply = (msg) => queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...msg }) }));
      });
      if (method === 'Target.createTarget') {
        const targetId = `temp-${++tempCounter}`;
        const t = makeFakeTabEnv({ id: targetId, href: params?.url || 'https://gemini.google.com/app' });
        tempTargets.set(targetId, t);
        return reply({ result: { targetId } });
      }
      if (method === 'Target.attachToTarget') {
        return reply({ result: { sessionId: `sess-${params.targetId}` } });
      }
      if (method === 'Target.closeTarget') {
        tempTargets.delete(params.targetId);
        return reply({ result: { success: true } });
      }
      if (method === 'Target.detachFromTarget') {
        return reply({ result: { success: true } });
      }
      const target = sessionId
        ? tempTargets.get(sessionId.replace(/^sess-/, ''))
        : this.pageTab;
      if (!target) return reply({ error: { message: `No target for ${this.wsUrl} / ${sessionId}` } });
      target.client.send(method, params).then(
        result => reply({ result }),
        error => reply({ error: { message: error.message } }),
      );
    }
    close() { this.dispatchEvent(new Event('close')); }
  }

  const updates = [];
  const selectionResults = [];
  const adapter = createGeminiCdpLlmAdapter({
    bindingStore,
    getRuntimeSettings: () => runtime,
    fetchImpl,
    WebSocketImpl: MultiTabSocket,
    modelMenuTimeoutMs: 500,
    readyTimeoutMs: 600,
    pollIntervalMs: 5,
    onModelsUpdated: (models, verifiedAccount, meta) => {
      updates.push({ models: structuredClone(models), verifiedAccount, meta });
      onModelsUpdated?.(models, verifiedAccount, meta);
    },
    onSelectionResult: (sid, selection, result) => {
      selectionResults.push({ sid, selection, result });
      onSelectionResult?.(sid, selection, result);
    },
  });

  return { adapter, bindingStore, runtime, openedWsUrls, updates, selectionResults, tempTargets };
}

test('model catalog merges parallel out-of-order probes and rejects stale overwrites & source resets', () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, 'bindings.json');
  const runtime = { cdpUrl: 'http://127.0.0.1:9333', chromeProfileDir: 'p1' };
  const baseStore = createGeminiBindingStore({ stateFile });
  let writes = 0;
  const bindingStore = {
    ...baseStore,
    setMeta(k, v) {
      writes += 1;
      return baseStore.setMeta(k, v);
    },
  };
  const updates = [];
  const catalog = createModelCatalog({
    bindingStore,
    getRuntimeSettings: () => runtime,
    onModelsUpdated: (models, verifiedAccount, meta) => updates.push({ models: structuredClone(models), verifiedAccount, meta }),
  });

  const baseOptions = [
    { label: 'Auto', description: 'Auto', selected: true },
    { label: 'Helium', description: 'Helium', selected: false },
    { label: 'Neon', description: 'Neon', selected: false },
  ];

  // Initial menu discovery
  const initTok = catalog.beginProbe('0');
  catalog.saveSnapshot(initTok, baseOptions, { label: 'Auto', efforts: [] }, { complete: true });
  assert.equal(writes, 1);

  // Exact Helium-High-first / Neon-High-first-return race
  const tokHelium = catalog.beginProbe('0');
  const tokNeon = catalog.beginProbe('0');

  // Neon (higher revision) returns FIRST
  catalog.saveSnapshot(
    tokNeon,
    baseOptions.map(o => ({ ...o, selected: o.label === 'Neon' })),
    { label: 'Neon', efforts: ['low', 'high'], reasoningEffort: 'high', effortLanguage: 'en' },
    { complete: true },
  );
  // Helium (lower revision) returns SECOND — MUST keep Neon AND record Helium!
  catalog.saveSnapshot(
    tokHelium,
    baseOptions.map(o => ({ ...o, selected: o.label === 'Helium' })),
    { label: 'Helium', efforts: ['low', 'medium', 'high'], reasoningEffort: 'high' },
    { complete: true },
  );

  const models = catalog.getModels('0');
  const neon = models.find(m => m.label === 'Neon');
  const helium = models.find(m => m.label === 'Helium');
  assert.deepEqual(neon.reasoningEfforts, ['low', 'high']);
  assert.equal(neon.effortLanguage, 'en');
  assert.deepEqual(helium.reasoningEfforts, ['low', 'medium', 'high']);
  // Neon's newer selection wins over Helium's older probe
  assert.equal(neon.selected, true);
  assert.equal(helium.selected, false);

  // Stale probe for the SAME model (Helium) must NOT overwrite newer efforts
  const tokHeliumOld = catalog.beginProbe('0');
  const tokHeliumNew = catalog.beginProbe('0');
  catalog.saveSnapshot(
    tokHeliumNew,
    baseOptions.map(o => ({ ...o, selected: o.label === 'Helium' })),
    { label: 'Helium', efforts: ['low', 'high'], reasoningEffort: 'high' },
    { complete: true },
  );
  const writesBeforeStale = writes;
  catalog.saveSnapshot(
    tokHeliumOld,
    baseOptions.map(o => ({ ...o, selected: o.label === 'Helium' })),
    { label: 'Helium', efforts: ['low'], reasoningEffort: 'low' },
    { complete: true },
  );
  assert.deepEqual(catalog.getModels('0').find(m => m.label === 'Helium').reasoningEfforts, ['low', 'high']);
  assert.equal(writes, writesBeforeStale, 'stale same-model snapshot must not write disk');

  // Stale probe must NOT resurrect a model removed by a newer complete snapshot
  const tokOldWithHelium = catalog.beginProbe('0');
  const tokNewWithoutHelium = catalog.beginProbe('0');
  catalog.saveSnapshot(
    tokNewWithoutHelium,
    [{ label: 'Auto', selected: true }, { label: 'Neon', selected: false }],
    { label: 'Auto', efforts: [] },
    { complete: true },
  );
  catalog.saveSnapshot(
    tokOldWithHelium,
    baseOptions.map(o => ({ ...o, selected: o.label === 'Helium' })),
    { label: 'Helium', efforts: ['low', 'high'] },
    { complete: true },
  );
  assert.deepEqual(catalog.getModels('0').map(m => m.label), ['Auto', 'Neon']);

  // Incomplete/ambiguous snapshot must NOT remove existing models
  const tokPartial = catalog.beginProbe('0');
  const partialRes = catalog.saveSnapshot(
    tokPartial,
    [{ label: 'Auto', selected: true }],
    { label: 'Auto', efforts: [] },
    { complete: false },
  );
  assert.equal(partialRes.complete, false);
  assert.deepEqual(catalog.getModels('0').map(m => m.label), ['Auto', 'Neon']);

  // Unreadable effort observation (efforts: undefined) preserves prior verified efforts
  const tokUnreadable = catalog.beginProbe('0');
  catalog.saveSnapshot(
    tokUnreadable,
    [{ label: 'Auto', selected: false }, { label: 'Neon', selected: true }],
    { label: 'Neon', efforts: undefined },
    { complete: true },
  );
  assert.deepEqual(catalog.getModels('0').find(m => m.label === 'Neon').reasoningEfforts, ['low', 'high']);

  // Source reset invalidates in-flight probes from old connection/profile
  const tokBeforeReset = catalog.beginProbe('0');
  runtime.cdpUrl = 'http://127.0.0.1:9444';
  assert.equal(catalog.resetSource(), true);
  assert.equal(catalog.resetSource(), false, 'unchanged source reset must be a no-op');
  const staleAfterReset = catalog.saveSnapshot(
    tokBeforeReset,
    baseOptions,
    { label: 'Auto', efforts: [] },
    { complete: true },
  );
  assert.equal(staleAfterReset.stale, true);
  assert.deepEqual(catalog.getModels('0'), []);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('parallel adapter probes (Helium High sent first, Neon High returns first) keep efforts for BOTH in prepareCall', async () => {
  const tabH = makeFakeTabEnv({
    id: 'tab-h',
    href: 'https://gemini.google.com/app/chatH',
    selected: 'Helium',
    delayLevelReadMs: 80, // Helium returns SECOND
  });
  const tabN = makeFakeTabEnv({
    id: 'tab-n',
    href: 'https://gemini.google.com/app/chatN',
    selected: 'Neon',
    delayLevelReadMs: 5, // Neon returns FIRST
  });
  const { adapter } = makeMultiTabAdapter({
    tabs: [tabH, tabN],
    bindings: {
      'sess-h': { chatUrl: tabH.state.href, tabId: 'tab-h' },
      'sess-n': { chatUrl: tabN.state.href, tabId: 'tab-n' },
    },
  });

  // Start Helium first, then Neon immediately in parallel
  const pHelium = adapter.probeModelSelection('sess-h', { model: 'web:Helium', reasoningEffort: 'high' });
  const pNeon = adapter.probeModelSelection('sess-n', { model: 'web:Neon', reasoningEffort: 'high' });
  const [rHelium, rNeon] = await Promise.all([pHelium, pNeon]);

  assert.equal(rHelium.status, 'ok');
  assert.equal(rNeon.status, 'ok');

  const heliumCall = await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, 'web:Helium');
  const neonCall = await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, 'web:Neon');
  assert.deepEqual(heliumCall.model.reasoning?.efforts.map(e => e.id), ['low', 'medium', 'high']);
  assert.deepEqual(neonCall.model.reasoning?.efforts.map(e => e.id), ['low', 'high']);
});

test('model picker distinguishes ambiguous/empty/incomplete menus (unverified) from genuinely withdrawn models', async () => {
  const snapshots = [];

  // 1. Ambiguous target model -> unverified, no snapshot removing it
  const ambTab = makeFakeTabEnv({ id: 'amb', selected: 'Auto', ambiguous: ['Neon'] });
  await assert.rejects(
    syncModelPicker(ambTab.client, undefined, {
      modelLabel: 'Neon', timeoutMs: 260, pollIntervalMs: 5,
      onSnapshot: (opts, cur, meta) => snapshots.push({ opts, cur, meta }),
    }),
    { code: 'MODEL_SELECTION_UNVERIFIED', status: 'unverified', submitted: false },
  );
  assert.equal(snapshots.length, 0);

  // 2. Ambiguous sibling while looking up another missing model -> STILL unverified (not model_missing)
  await assert.rejects(
    syncModelPicker(ambTab.client, undefined, {
      modelLabel: 'Carbon', timeoutMs: 260, pollIntervalMs: 5,
      onSnapshot: (opts, cur, meta) => snapshots.push({ opts, cur, meta }),
    }),
    { code: 'MODEL_SELECTION_UNVERIFIED', status: 'unverified', submitted: false },
  );
  assert.equal(snapshots.length, 0);

  // 3. Ambiguous sibling while inspecting a valid selected model -> complete: false
  const okWithAmb = await syncModelPicker(ambTab.client, undefined, {
    modelLabel: 'Auto', inspectOnly: true, timeoutMs: 260, pollIntervalMs: 5,
    onSnapshot: (opts, cur, meta) => snapshots.push({ opts, cur, meta }),
  });
  assert.equal(okWithAmb.complete, false);
  assert.equal(snapshots.at(-1).meta.complete, false);

  // 4. Empty menu rows -> unverified, never wipes catalog
  snapshots.length = 0;
  const emptyTab = makeFakeTabEnv({ id: 'empty', emptyMenu: true });
  await assert.rejects(
    syncModelPicker(emptyTab.client, undefined, {
      modelLabel: 'Neon', timeoutMs: 260, pollIntervalMs: 5,
      onSnapshot: (opts, cur, meta) => snapshots.push({ opts, cur, meta }),
    }),
    { code: 'MODEL_SELECTION_UNVERIFIED', status: 'unverified', submitted: false },
  );
  assert.equal(snapshots.length, 0);

  // 5. Modern menu with 0 or 2 selected rows -> unverified
  for (const count of [0, 2]) {
    snapshots.length = 0;
    const badSel = makeFakeTabEnv({ id: `sel-${count}`, selectedCountOverride: count });
    await assert.rejects(
      syncModelPicker(badSel.client, undefined, {
        modelLabel: 'Carbon', timeoutMs: 260, pollIntervalMs: 5,
        onSnapshot: (opts, cur, meta) => snapshots.push({ opts, cur, meta }),
      }),
      { code: 'MODEL_SELECTION_UNVERIFIED', status: 'unverified', submitted: false },
    );
    assert.equal(snapshots.length, 0);
  }

  // 6. Genuinely complete menu with model absent -> model_missing
  snapshots.length = 0;
  const cleanTab = makeFakeTabEnv({ id: 'clean', models: ['Auto', 'Helium'], selected: 'Auto' });
  await assert.rejects(
    syncModelPicker(cleanTab.client, undefined, {
      modelLabel: 'Neon', timeoutMs: 260, pollIntervalMs: 5,
      onSnapshot: (opts, cur, meta) => snapshots.push({ opts, cur, meta }),
    }),
    { code: 'MODEL_UNAVAILABLE', status: 'model_missing', submitted: false },
  );
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].meta.complete, true);
  assert.deepEqual(snapshots[0].opts.map(o => o.label), ['Auto', 'Helium']);
});

test('refreshModelCatalog prefers sessionId own tab, skips drafts/busy/editing, and stays within the same account', async () => {
  const tabOwnDraft = makeFakeTabEnv({
    id: 'tab-own',
    href: 'https://gemini.google.com/app/chatOwn',
    pageFlags: { hasDraft: true },
  });
  const tabOtherAccount = makeFakeTabEnv({
    id: 'tab-u1',
    href: 'https://gemini.google.com/u/1/app/chatU1',
    models: ['Auto', 'AccountOneOnly'],
    selected: 'Auto',
  });
  const tabSameAccountIdle = makeFakeTabEnv({
    id: 'tab-idle0',
    href: 'https://gemini.google.com/app/chatIdle0',
    models: ['Auto', 'Helium', 'Neon'],
    selected: 'Helium',
  });

  const { adapter, openedWsUrls } = makeMultiTabAdapter({
    tabs: [tabOwnDraft, tabOtherAccount, tabSameAccountIdle],
    bindings: {
      'sess-a': { chatUrl: tabOwnDraft.state.href, tabId: 'tab-own' },
      'sess-u1': { chatUrl: tabOtherAccount.state.href, tabId: 'tab-u1' },
    },
  });

  // Own tab has draft -> skip it, skip /u/1/ tab, inspect idle same-account tab!
  const res1 = await adapter.refreshModelCatalog({ sessionId: 'sess-a' });
  assert.equal(res1.verified, true);
  assert.equal(res1.account, '0');
  assert.deepEqual(res1.models.map(m => m.label), ['Auto', 'Helium', 'Neon']);
  assert.ok(openedWsUrls.some(u => u.endsWith('/tab-own')));
  assert.ok(openedWsUrls.some(u => u.endsWith('/tab-idle0')));
  assert.ok(!openedWsUrls.some(u => u.endsWith('/tab-u1')), 'must never fall back to another account tab');

  // When own tab is idle and draft-free -> MUST prefer own tab first!
  openedWsUrls.length = 0;
  tabOwnDraft.state.pageFlags = {};
  tabOwnDraft.state.selected = 'Neon';
  const res2 = await adapter.refreshModelCatalog({ sessionId: 'sess-a' });
  assert.equal(res2.verified, true);
  assert.equal(res2.account, '0');
  assert.deepEqual(openedWsUrls, ['ws://127.0.0.1:9333/devtools/page/tab-own']);

  // Also test refreshWebModels({ sessionId }) when own tab is editing & busy
  openedWsUrls.length = 0;
  tabOwnDraft.state.pageFlags = { editing: true };
  tabSameAccountIdle.state.pageFlags = { busy: true };
  const res3 = await adapter.refreshModelCatalog({ sessionId: 'sess-a' });
  assert.equal(res3.verified, false);
  assert.equal(res3.account, '0');
  assert.ok(!openedWsUrls.some(u => u.endsWith('/tab-u1')), 'must not leak /u/1/ when all account 0 tabs are unavailable');

  // Refresh for sess-u1 refreshes account '1' without destroying account '0' cache
  openedWsUrls.length = 0;
  const resU1 = await adapter.refreshModelCatalog({ sessionId: 'sess-u1' });
  assert.equal(resU1.verified, true);
  assert.equal(resU1.account, '1');
  assert.deepEqual(resU1.models.map(m => m.label), ['Auto', 'AccountOneOnly']);
  assert.deepEqual(adapter.currentModels('0').map(m => m.label), ['Auto', 'Helium', 'Neon'], 'account 0 catalog must be preserved');
});

test('multi-account session warnings are isolated and unverified reconcile never marks models missing', async () => {
  const bindingStore = createGeminiBindingStore({ stateFile: null });
  bindingStore.set('s0', { chatUrl: 'https://gemini.google.com/app/chat0' });
  bindingStore.set('s1', { chatUrl: 'https://gemini.google.com/u/1/app/chat1' });
  bindingStore.set('s-bad', { chatUrl: 'https://example.com/not-gemini' });

  const observer = watchModelSelections(
    { on() {}, effect() {} },
    { bindingStore, probeModelSelection: async () => ({ status: 'ok' }) },
  );

  observer.record('s0', { model: 'web:Helium' }, { status: 'ok' });
  observer.record('s1', { model: 'web:Helium' }, { status: 'ok' });
  observer.record('s-bad', { model: 'web:Helium' }, { status: 'ok' });

  // Account 1 removes Helium -> ONLY s1 is warned; s0 and invalid URL binding stay untouched
  observer.reconcile([{ label: 'Auto', selected: true }], '1');
  assert.deepEqual(Object.keys(observer.snapshot()), ['s1']);
  assert.equal(observer.snapshot().s1.status, 'model_missing');

  // Incomplete/unverified reconcile for account 0 -> s0 must NOT be marked missing
  observer.reconcile([{ label: 'Auto', selected: true }], '0', { complete: false });
  assert.equal(observer.snapshot().s0, undefined);

  // Explicit complete reconcile for account 0 with Helium absent -> s0 warned
  observer.reconcile([{ label: 'Auto', selected: true }], '0', { complete: true });
  assert.equal(observer.snapshot().s0.status, 'model_missing');
  assert.equal(observer.snapshot()['s-bad'], undefined, 'non-Gemini chatUrl must be skipped in reconcile');
});

test('a different tab cannot renew a stale checked effort and tab evidence stays bounded', t => {
  const store = createGeminiBindingStore({ stateFile: null });
  const catalog = createModelCatalog({ bindingStore: store, getRuntimeSettings: () => ({}) });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const save = (chatId, reasoningEffort) => catalog.saveSnapshot(catalog.beginProbe('0'), [{ label: 'A', selected: true }],
    { label: 'A', efforts: ['low', 'high'], reasoningEffort }, { chatId });
  const current = chatId => catalog.getModels('0', { chatId, strictTab: true })[0];
  save('old', 'high');
  now += EFFORT_CACHE_TTL_MS + 1;
  save('recent', 'low');
  assert.equal(current('old').reasoningEffort, undefined);
  assert.equal(current('recent').reasoningEffort, 'low');
  for (let i = 0; i < 130; i++) save(`chat${i}`, 'high');
  assert.equal(current('old').selected, false);
  assert.equal(current('chat129').reasoningEffort, 'high');
  assert.equal(Object.keys(store.getMeta('discoveredWebModels').accounts['0'].tabSelections).length, 128);
});

test('host three-argument prepareCall uses the account of its own simultaneous step', async () => {
  const tabs = [0, 1].map(i => makeFakeTabEnv({ id: `tab${i}`, href: `https://gemini.google.com/u/${i}/app/account${i}`, selected: 'Neon' }));
  tabs[0].state.levels.Neon = ['High'];
  tabs[1].state.levels.Neon = ['Low'];
  tabs[1].state.checked.Neon = 'Low';
  const { adapter } = makeMultiTabAdapter({ tabs, bindings: Object.fromEntries(tabs.map((tab, i) => [`s${i}`, { chatUrl: tab.state.href, tabId: `tab${i}` }])) });
  const signals = tabs.map(() => AbortSignal.timeout(10000));
  const efforts = ['high', 'low'];
  await Promise.all(signals.map((signal, i) => adapter.recheckSelectionForStep(`s${i}`, { model: 'web:Neon', reasoningEffort: efforts[i] }, signal)));
  for (const [i, signal] of signals.entries()) {
    const { model } = await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, 'web:Neon', signal);
    assert.deepEqual(model.reasoning?.efforts.map(e => e.id), [efforts[i]]);
  }
});

test('unchanged probes and TTL-only refreshes avoid redundant disk writes', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'bindings.json');

  const tab = makeFakeTabEnv({
    id: 'tab-disk',
    href: 'https://gemini.google.com/app/chatDisk',
    selected: 'Neon',
  });
  const { adapter, bindingStore, updates } = makeMultiTabAdapter({
    tabs: [tab],
    bindings: { bound: { chatUrl: tab.state.href, tabId: 'tab-disk' } },
    stateFile,
  });

  bindingStore.resetSetMetaCalls();
  // 1. First probe writes once
  assert.equal((await adapter.probeModelSelection('bound', { model: 'web:Neon', reasoningEffort: 'high' })).status, 'ok');
  assert.equal(bindingStore.setMetaCalls, 1);

  // 2. Identical re-probe writes ZERO times and does not notify
  const updatesAfterFirst = updates.length;
  assert.equal((await adapter.probeModelSelection('bound', { model: 'web:Neon', reasoningEffort: 'high' })).status, 'ok');
  assert.equal(bindingStore.setMetaCalls, 1, 'identical probe must not write to disk');
  assert.equal(updates.length, updatesAfterFirst, 'identical probe must not notify listeners');

  // 3. Refresh with no change writes ZERO times and keeps updatedAt unchanged
  const updatedAtBefore = bindingStore.getMeta('discoveredWebModels').updatedAt;
  const refreshSame = await adapter.refreshModelCatalog({ sessionId: 'bound' });
  assert.equal(refreshSame.verified, true);
  assert.equal(bindingStore.setMetaCalls, 1, 'unchanged refresh must not write to disk');
  assert.equal(bindingStore.getMeta('discoveredWebModels').updatedAt, updatedAtBefore, 'updatedAt must not churn without content change');

  // 4. Ambiguous menu writes ZERO times
  tab.state.ambiguous = ['Neon'];
  const refreshAmb = await adapter.refreshModelCatalog({ sessionId: 'bound' });
  assert.equal(refreshAmb.verified, false);
  assert.equal(bindingStore.setMetaCalls, 1, 'ambiguous menu must not write to disk');
  tab.state.ambiguous = [];

  // 5. After effort TTL expires, re-probe restores efforts in memory & notifies, still without rewriting unchanged disk schema
  const baseNow = Date.now();
  t.mock.method(Date, 'now', () => baseNow + EFFORT_CACHE_TTL_MS + 1000);
  assert.equal((await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, 'web:Neon')).reasoning, undefined);
  assert.equal((await adapter.probeModelSelection('bound', { model: 'web:Neon', reasoningEffort: 'high' })).status, 'ok');
  assert.ok((await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, 'web:Neon')).reasoning?.efforts.length);
  assert.equal(bindingStore.setMetaCalls, 1, 'structurally identical TTL refresh must not rewrite disk');

  // 6. Genuine change (level withdrawn) writes once
  tab.state.levels.Neon = ['Low'];
  tab.state.checked.Neon = 'Low';
  const withdrawn = await adapter.probeModelSelection('bound', { model: 'web:Neon', reasoningEffort: 'high' });
  assert.equal(withdrawn.status, 'effort_missing');
  assert.equal(bindingStore.setMetaCalls, 2, 'genuine effort change must persist to disk');
});

test('unbound parallel probes on disposable background tabs keep efforts for both models without affecting active selection', async () => {
  const tab = makeFakeTabEnv({
    id: 'tab-main',
    href: 'https://gemini.google.com/app/main',
    selected: 'Auto',
  });
  const { adapter } = makeMultiTabAdapter({ tabs: [tab] });
  await adapter.listModels();

  const [rH, rN] = await Promise.all([
    adapter.probeModelSelection('new-h', { model: 'web:Helium', reasoningEffort: 'high' }),
    adapter.probeModelSelection('new-n', { model: 'web:Neon', reasoningEffort: 'low' }),
  ]);
  assert.equal(rH.status, 'ok');
  assert.equal(rN.status, 'ok');
  assert.equal(adapter.currentModels().find(m => m.selected).label, 'Auto');
  assert.deepEqual((await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, 'web:Helium')).model.reasoning?.efforts.map(e => e.id), ['low', 'medium', 'high']);
  assert.deepEqual((await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, 'web:Neon')).model.reasoning?.efforts.map(e => e.id), ['low', 'high']);
  assert.equal((await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, GEMINI_CDP_MODEL_ID)).reasoning, undefined);
});

test('same-account different tabs never mutate each other warnings and currentModels({sessionId}) requires real-tab selected evidence', async () => {
  const tabA = makeFakeTabEnv({ id: 'tab-a', href: 'https://gemini.google.com/app/chatA', selected: 'Neon' });
  const tabB = makeFakeTabEnv({ id: 'tab-b', href: 'https://gemini.google.com/app/chatB', selected: 'Helium' });
  const tabC = makeFakeTabEnv({ id: 'tab-c', href: 'https://gemini.google.com/app/chatC', selected: 'Auto', pageFlags: { hasDraft: true } });

  const { adapter, bindingStore } = makeMultiTabAdapter({
    tabs: [tabA, tabB, tabC],
    bindings: {
      'sess-a': { chatUrl: tabA.state.href, tabId: 'tab-a' },
      'sess-b': { chatUrl: tabB.state.href, tabId: 'tab-b' },
      'sess-c': { chatUrl: tabC.state.href, tabId: 'tab-c' },
    },
  });

  // 1. Probe sess-a (Neon) and sess-b (Helium) on their own real tabs, and sess-u on a disposable tab
  assert.equal((await adapter.probeModelSelection('sess-a', { model: 'web:Neon', reasoningEffort: 'high' })).status, 'ok');
  assert.equal((await adapter.probeModelSelection('sess-b', { model: 'web:Helium', reasoningEffort: 'medium' })).status, 'ok');
  assert.equal((await adapter.probeModelSelection('sess-u', { model: 'web:Neon', reasoningEffort: 'low' })).status, 'ok');

  const modelsA = adapter.currentModels({ sessionId: 'sess-a' });
  const modelsB = adapter.currentModels({ sessionId: 'sess-b' });
  const modelsC = adapter.currentModels({ sessionId: 'sess-c' });
  const modelsU = adapter.currentModels({ sessionId: 'sess-u' });

  assert.deepEqual(modelsA.filter(m => m.selected).map(m => m.label), ['Neon']);
  assert.equal(modelsA.find(m => m.selected).reasoningEffort, 'high');
  assert.deepEqual(modelsB.filter(m => m.selected).map(m => m.label), ['Helium']);
  assert.equal(modelsB.find(m => m.selected).reasoningEffort, 'medium');
  assert.deepEqual(modelsC.filter(m => m.selected), [], 'unprobed session tab must show no checkmark');
  assert.equal(modelsC.some(m => m.reasoningEffort), false);
  assert.deepEqual(modelsU.filter(m => m.selected), [], 'disposable background probe must not check unbound session');

  // Refresh for sess-c (draft on chatC) falls back to idle same-account tab -> NO checkmark leaked onto sess-c!
  const refreshC = await adapter.refreshModelCatalog({ sessionId: 'sess-c' });
  assert.equal(refreshC.verified, true);
  assert.equal(refreshC.meta.isOwn, false);
  assert.deepEqual(refreshC.models.filter(m => m.selected), [], 'fallback tab selection must not leak onto sess-c');

  // 2. watchModelSelections.reconcile isolates same-account different-tab warnings
  const observer = watchModelSelections(
    { on() {}, effect() {} },
    { bindingStore, probeModelSelection: async () => ({ status: 'ok' }) },
  );
  observer.record('sess-a', { model: 'web:Neon' }, { status: 'ok' });
  observer.record('sess-b', { model: 'web:Neon' }, { status: 'ok' });
  observer.record('sess-c', { model: 'web:Neon' }, { status: 'ok' });

  // Snapshot from tab-b removes Neon -> ONLY sess-b warned; sess-a and sess-c untouched
  observer.reconcile(
    [{ label: 'Auto', selected: true }],
    '0',
    { account: '0', chatId: 'app:chatB', tabId: 'tab-b', sessionId: 'sess-b', isOwn: true, tabOnly: true, complete: true },
  );
  assert.deepEqual(Object.keys(observer.snapshot()), ['sess-b']);
  assert.equal(observer.snapshot()['sess-b'].status, 'model_missing');

  // Fallback refresh for sess-c from another tab (isOwn: false) -> sess-c & sess-a stay untouched
  observer.reconcile(
    [{ label: 'Auto', selected: true }],
    '0',
    { account: '0', chatId: 'app:chatA', tabId: 'tab-a', sessionId: 'sess-c', isOwn: false, tabOnly: true, complete: true },
  );
  assert.deepEqual(Object.keys(observer.snapshot()), ['sess-b']);

  // Temporary tab snapshot -> never mutates bound sessions
  observer.reconcile(
    [{ label: 'Auto', selected: true }],
    '0',
    { account: '0', temporary: true, complete: true },
  );
  assert.deepEqual(Object.keys(observer.snapshot()), ['sess-b']);
});
