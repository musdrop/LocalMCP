import {
  assertLoopbackWsUrl, createCdpClient, extractGeminiChatId, fetchWithTimeout,
  matchesGeminiAccount, sleep,
} from './transport.js';

function stalled(cause) {
  return Object.assign(new Error('Gemini 原标签页仍无响应，请打开对话检查网页状态。', { cause }), { code: 'CDP_EVALUATE_TIMEOUT' });
}

function changed() {
  return Object.assign(new Error('无法确认原标签页对应的账号和对话，已停止操作。'), { code: 'CHAT_ID_MISMATCH' });
}

// A page-only endpoint can activate a known page after a fresh /json/list.
// A failed probe cannot establish that a missing page's tab was closed.
async function openBrowserSocket(get, WebSocketImpl, signal, knownPage) {
  const version = await get('version').catch(error => {
    if (!knownPage) throw error;
    return null;
  });
  signal?.throwIfAborted();
  if (!version?.ok) {
    if (knownPage || [404, 405].includes(version?.status)) return null;
    throw stalled();
  }
  const { webSocketDebuggerUrl } = await version.json();
  if (!webSocketDebuggerUrl && knownPage) return null;
  const endpoint = assertLoopbackWsUrl(webSocketDebuggerUrl);
  return createCdpClient(endpoint, { WebSocketImpl, signal, connectTimeoutMs: 1500 }).catch(error => {
    if (!knownPage) throw error;
    return null;
  });
}

// Prefer the bound page and its explicit parent. With no parent metadata,
// only a unique matching tab may stand in for a missing page.
function identifyTargets(infos, boundId, previous, matches) {
  const original = infos.find(t => t.type === 'page' && t.targetId === boundId);
  const shells = infos.filter(t => t.type === 'tab' && matches(t));
  const candidates = infos.filter(t => t.type === 'page' && matches(t));
  if (!previous && !shells.length && !candidates.length) return null;
  const placeholder = original && (!original.url || original.url === 'about:blank')
    && shells.some(t => t.targetId === original.parentId && t.subtype === 'unloaded');
  if (original && !matches(original) && !placeholder) throw changed();
  if (previous && !original && (candidates.length || !shells.length)) throw changed();
  if (!original && candidates.length > 1) throw changed();
  const page = placeholder ? null : original || candidates[0];
  const shell = page?.parentId ? shells.find(t => t.targetId === page.parentId)
    : shells.length === 1 && candidates.length <= 1 ? shells[0] : null;
  if (!page && (!shell || candidates.length)) throw changed();
  if (page?.parentId && infos.some(t => t.targetId === page.parentId && !matches(t))) throw changed();
  return { page, shell };
}

function currentPage(infos, { page, shell }, matches) {
  const tabId = shell?.targetId;
  const tab = tabId && infos.find(t => t.type === 'tab' && t.targetId === tabId);
  if (tabId && !matches(tab)) throw changed();
  const children = infos.filter(t => t.type === 'page');
  let child = page && children.find(t => t.targetId === page.targetId);
  if (!child && tab) {
    const linked = children.filter(t => t.parentId === tabId && matches(t));
    const same = children.filter(matches);
    if (linked.length === 1) child = linked[0];
    else if (same.length === 1 && !same[0].parentId && infos.filter(t => t.type === 'tab' && matches(t)).length === 1) child = same[0];
  }
  if (child && (!matches(child) || (tabId && child.parentId && child.parentId !== tabId))) throw changed();
  return { child, unloaded: tab?.subtype === 'unloaded' };
}

// Chrome's tab target survives an in-place discard. The binding stores the
// *page* target ID, which can disappear or change when the tab loads again.
// Return null only on the missing-page path if there is no tab to restore.
export async function recoverBoundPage({ transport, browserClient, fetchImpl, WebSocketImpl,
  binding, previous, signal, canUse, focus = false, waitMs = 4000 }) {
  const chatId = extractGeminiChatId(binding?.chatUrl);
  if (!chatId) return null;
  const matches = t => !!t && extractGeminiChatId(t.url) === chatId && matchesGeminiAccount(t.url, binding.chatUrl);
  const parent = previous?.tabTargetId;
  if (previous && ((!parent && previous.id !== binding.tabId) || !matches(previous))) throw changed();
  const check = id => {
    signal?.throwIfAborted();
    if (!id || !canUse({ id, url: binding.chatUrl })) throw changed();
  };
  const http = transport.mode === 'http';
  const get = path => fetchWithTimeout(fetchImpl, `${transport.baseUrl}/json/${path}`, { redirect: 'error' }, signal);
  const pages = async () => {
    const res = await get('list');
    if (!res.ok) throw stalled();
    return (await res.json()).filter(t => t?.type === 'page').map(t => ({ ...t, targetId: t.id }));
  };
  let client = browserClient;
  const send = (method, params) => client.send(method, params, undefined, { signal, timeoutMs: 1500 });
  const list = async () => {
    signal?.throwIfAborted();
    if (!client) return pages();
    // The default filter excludes tab targets, including unloaded tabs.
    const { targetInfos } = await send('Target.getTargets', { filter: [{ type: 'tab' }, { type: 'page' }] });
    if (!Array.isArray(targetInfos)) throw stalled();
    return targetInfos;
  };
  async function resolvePage(loaded, activated, tabTargetId) {
    if (!loaded) throw stalled();
    const id = loaded.targetId;
    const result = http ? (await pages()).find(t => t.targetId === id) : loaded;
    if (!matches(result)) throw changed();
    check(id);
    const wsUrl = http ? assertLoopbackWsUrl(result.webSocketDebuggerUrl) : transport.wsUrl;
    return { id, url: result.url, title: result.title || '', wsUrl, activated, tabTargetId };
  }
  try {
    if (http) client = await openBrowserSocket(get, WebSocketImpl, signal, !!previous && !parent);
    let infos = await list();
    // Activation may acknowledge before the old page is detached. A second
    // lookup is strictly read-only and needs proof of a replacement child.
    if (parent) {
      const tab = infos.find(t => t.type === 'tab' && t.targetId === parent);
      if (!matches(tab)) throw changed();
      const children = infos.filter(t => t.type === 'page' && t.parentId === parent);
      if (tab.subtype === 'unloaded' || children.length !== 1 || children[0].targetId === previous.id) throw stalled();
      if (!matches(children[0])) throw changed();
      return await resolvePage(children[0], false);
    }
    const targets = identifyTargets(infos, binding.tabId, previous, matches);
    if (!targets) return null;
    const { page, shell } = targets;
    const tabId = shell?.targetId;
    check(page?.targetId || tabId);

    // Re-read target metadata before each escalation. Never activate a
    // lookalike page after a navigation, cancellation, or binding change.
    function current(snapshot) {
      const state = currentPage(snapshot, targets, matches);
      check(state.child?.targetId || tabId);
      return state;
    }
    const waitForPage = async () => {
      const until = performance.now() + waitMs;
      do {
        const { child, unloaded } = current(await list());
        if (child && !unloaded) return child;
        await sleep(120, signal);
      } while (performance.now() < until);
      return null;
    };

    let loaded = !previous && page && shell?.subtype !== 'unloaded' ? page : null;
    if (!focus && tabId && (shell.subtype === 'unloaded' || !page)) {
      // loadTarget never reloads an already live page. It returns before the
      // new document commits, and older Chrome versions may not implement it.
      const started = await send('Target.loadTarget', { targetId: tabId }).then(() => true, () => false);
      if (started) loaded = await waitForPage();
      if (!loaded) infos = await list();
    }
    let activated = false;
    if (focus || !loaded) {
      const { child, unloaded } = current(infos);
      if (!focus && child && !unloaded && (!page || shell?.subtype === 'unloaded')) loaded = child;
      else {
        const targetId = unloaded ? tabId : child?.targetId || tabId;
        if (client) await send('Target.activateTarget', { targetId });
        else if (!(await get(`activate/${encodeURIComponent(targetId)}`)).ok) throw stalled();
        activated = true;
        loaded = await waitForPage();
      }
    }
    return await resolvePage(loaded, activated, tabId);
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'CHAT_ID_MISMATCH' || error?.code === 'CDP_EVALUATE_TIMEOUT') throw error;
    throw stalled(error);
  } finally {
    if (http) client?.close();
  }
}
