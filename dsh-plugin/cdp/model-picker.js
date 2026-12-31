// The model menu is account-specific. Its thinking_level group describes only
// the checked model and can be replaced asynchronously after a model click.
import { assertLoopbackWsUrl, createCdpClient, evalJson, fetchWithTimeout, GEMINI_APP_URL, resolveCdpTransport, sleep } from './transport.js';
import { GEMINI_THINKING_LEVELS } from './dom-selectors.js';
import {
  buildClickModelOptionScript, buildCloseHiddenModelMenuScript, buildDetectModelSwitcherScript, buildOpenModelMenuScript,
  buildReadModelMenuOptionsScript, buildReadyAndBaselineScript, buildThinkingLevelScript, guardPickerPage,
} from './dom-scripts.js';

export const effortName = id => GEMINI_THINKING_LEVELS.find(level => level.id === id)?.name;

// New sessions have no tab to inspect. Only an explicit DSH model selection
// may use this short-lived background target. Never reuse an unrelated chat.
export async function openModelProbe({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, signal }) {
  const transport = await resolveCdpTransport({ cdpUrl, fetchImpl, WebSocketImpl, devToolsActivePortCandidates, autoLaunchChrome: false, signal });
  let wsUrl = transport.wsUrl;
  if (transport.mode === 'http') {
    const version = await fetchWithTimeout(fetchImpl, `${transport.baseUrl}/json/version`, {}, signal);
    if (!version.ok) throw new Error('浏览器未提供后台标签页连接。');
    wsUrl = (await version.json()).webSocketDebuggerUrl;
  }
  const client = await createCdpClient(assertLoopbackWsUrl(wsUrl), { WebSocketImpl, signal });
  let targetId;
  const release = async () => {
    if (targetId) await client.send('Target.closeTarget', { targetId }, undefined, { timeoutMs: 1500 }).catch(() => {});
    client.close();
  };
  try {
    signal?.throwIfAborted();
    // Keep the create reply even on cancellation so the target can be closed.
    ({ targetId } = await client.send('Target.createTarget', { url: GEMINI_APP_URL, background: true }, undefined, { timeoutMs: 5000 }));
    if (!targetId) throw new Error('未能创建后台标签页。');
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true }, undefined, { signal });
    if (!sessionId) throw new Error('无法连接后台标签页。');
    return { client, cdpSessionId: sessionId, release, temporary: true };
  } catch (error) {
    await release();
    throw error;
  }
}

function unavailable(status, message, efforts) {
  const code = status === 'model_missing' ? 'MODEL_UNAVAILABLE'
    : status === 'effort_missing' ? 'UNSUPPORTED_REASONING_EFFORT' : 'MODEL_SELECTION_UNVERIFIED';
  return Object.assign(new Error(message), { code, status, submitted: false, efforts });
}

export async function syncModelPicker(client, cdpSessionId, {
  modelLabel = '', reasoningEffort, expectedChatId, signal, timeoutMs = 2200, pollIntervalMs = 100,
  inspectOnly = false, onSnapshot = () => {}, startupTimeoutMs = 0, startupPage, onWaiting,
  page = startupPage, allowMenuRecovery = false,
} = {}) {
  const target = modelLabel.toLowerCase();
  const requested = reasoningEffort !== undefined;
  const effort = effortName(reasoningEffort);
  const tick = Math.max(1, Math.min(100, pollIntervalMs, timeoutMs / 6));
  const settle = Math.min(400, timeoutMs / 2);
  // A fresh /app can render the editor before the picker is wired up. Share
  // one startup allowance across the trigger, overlay and selected button.
  const started = performance.now();
  const startupUntil = startupTimeoutMs ? started + startupTimeoutMs : 0;
  const deadline = start => Math.max(start + timeoutMs, startupUntil);
  let notified = false;
  const evaluate = async script => {
    signal?.throwIfAborted();
    if (startupUntil && !notified && performance.now() - started >= timeoutMs) {
      notified = true;
      onWaiting?.();
    }
    const result = await evalJson(client, guardPickerPage(script, page), cdpSessionId, { signal, timeoutMs: Math.max(1000, timeoutMs) });
    if (result?.code === 'CHAT_ID_MISMATCH') throw unavailable('unverified', '核对模型时网页对话已变化，已停止操作。');
    return result;
  };
  const detect = label => evaluate(buildDetectModelSwitcherScript(label, { open: false, expectedChatId }));
  const unconfirmed = () => unavailable('unverified', `无法确认 Gemini 网页${target ? `模型「${modelLabel}」` : '模型'}${requested ? `的推理等级「${effort || reasoningEffort}」` : ''}。未发送消息，请在网页核对当前选择后重试。`);
  const notReady = () => startupUntil
    ? unavailable('loading_timeout', `Gemini 新标签页的模型菜单尚未就绪，无法确认模型「${modelLabel}」。消息未发送，请等网页加载完成后在本会话重试。`)
    : unconfirmed();
  let ownsMenu = false;
  let switched = false;
  let sawAmbiguous = false;
  const readMenu = buildReadModelMenuOptionsScript(expectedChatId);
  const menuBusy = () => unavailable('busy', '无法确认 Gemini 网页模型菜单已收起，消息未发送。请核对绑定页，必要时按 Esc 收起菜单后重试。');
  const closeWait = Math.min(320, Math.max(60, settle));

  // A menu can stay mounted during its exit animation. Never toggle the
  // trigger while it is closing, or the next check can reopen it.
  async function waitForClose(read, initial, signal) {
    let menu = initial;
    const until = performance.now() + closeWait;
    while (menu?.menu && performance.now() < until) {
      await sleep(Math.min(tick, 40), signal);
      menu = await read();
    }
    return menu;
  }

  // A toggle is safe only once. The page script checks the open popover and
  // its owner in the same evaluation as the click. Never fall back to Escape.
  async function closeFocusedMenu(run, selection) {
    if (!page?.hidden || page.tabTaken || !Number.isFinite(page.documentId)) return false;
    const result = await run(buildCloseHiddenModelMenuScript(expectedChatId, page, selection));
    if (!result?.toggled) return false;
    const read = () => run(readMenu);
    const after = await waitForClose(read, await read(), selection ? signal : undefined);
    return Boolean(after?.hidden && !after.menu && !after.code);
  }

  async function dismissMenu({ backgroundOnly = false } = {}) {
    // Cleanup must also run on cancellation. Keep the original document,
    // account and chat guards even after the request signal has aborted.
    const cleanupEval = script => evalJson(client, guardPickerPage(script, page), cdpSessionId, { timeoutMs: 800 });
    const read = () => cleanupEval(readMenu);
    let expanded = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (backgroundOnly || attempt) await checkIdleBeforeChange(backgroundOnly ? evaluate : cleanupEval);
      const menu = await read();
      if (!menu || menu.code || menu.menuCount > 1) return false;
      if (!menu.menu && !menu.options?.length) return true;
      if (page?.hidden && menu.background === false) {
        if (!menu.hidden || !ownsMenu || attempt || menu.menuCount !== 1) return false;
        return closeFocusedMenu(cleanupEval);
      }
      if (backgroundOnly && (!menu.background || menu.menuCount !== 1 || signal?.aborted)) return false;
      // On a visible page, retry only if Escape just collapsed the levels.
      if (attempt && (menu.menuCount !== 1 || (!menu.background && !(expanded && !menu.thinkingExpanded)))) return false;
      expanded = menu.thinkingExpanded;
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      }, cdpSessionId, { timeoutMs: 800 });
      if (!menu.menu) return true;
      const after = await waitForClose(read, await read());
      if (!after || after.code || (backgroundOnly && !after.background)) return false;
      if (!after.menu) return true;
    }
    return false;
  }
  const hasAmbiguous = m => Array.isArray(m?.ambiguous) && m.ambiguous.length > 0;
  const isMenuComplete = (m, opts) => (
    Array.isArray(opts)
    && opts.length > 0
    && !sawAmbiguous
    && !hasAmbiguous(m)
    && (!m?.menu || opts.filter(o => o.selected).length === 1)
  );

  async function checkIdleBeforeChange(run = evaluate) {
    const page = await run(buildReadyAndBaselineScript({ probe: true }));
    if (!page?.ready) throw unconfirmed();
    if (page.busy || page.hasDraft || page.editing || page.attachmentCount) throw unavailable('busy', 'Gemini 网页正在生成或有草稿，已暂停切换。');
    if (startupPage && (page.userQueryCount !== startupPage.userQueryCount || page.responseCount !== startupPage.responseCount)) {
      throw unavailable('unverified', '核对模型时网页内容已变化，消息未发送。');
    }
  }

  async function openMenu(waitForSelection = '') {
    const triggerDeadline = deadline(performance.now());
    let opened = await evaluate(buildOpenModelMenuScript(expectedChatId));
    while (opened?.found === false && performance.now() < triggerDeadline) {
      await sleep(tick, signal);
      if (startupPage) {
        if (!(await detect(modelLabel))?.found) continue;
        await checkIdleBeforeChange();
      }
      opened = await evaluate(buildOpenModelMenuScript(expectedChatId));
    }
    if (!opened?.found) throw notReady();
    if (!ownsMenu && opened.alreadyOpen) {
      const visible = await waitForClose(() => evaluate(readMenu), await evaluate(readMenu), signal);
      if (visible?.menu) {
        // Only a send to this exact idle, hidden chat may reuse a leftover
        // picker. Discovery and model previews leave it alone.
        if (!allowMenuRecovery || !target || !expectedChatId || !Number.isFinite(page?.documentId)
            || page.tabTaken || !page.hidden || visible.menuCount !== 1) throw menuBusy();
        if (inspectOnly || !visible.background) {
          // An already expanded picker can prove the current selection without
          // opening, expanding or choosing anything. Preflight only reads it.
          if (!visible.hidden || !visible.thinkingExpanded || hasAmbiguous(visible)) throw menuBusy();
          await checkIdleBeforeChange();
          const observed = await evaluate(buildThinkingLevelScript({ modelLabel, expectedChatId }));
          if (!observed?.reasoningEffort || (requested && observed.reasoningEffort !== reasoningEffort)) throw menuBusy();
          return { ...visible, options: observed.options, observed };
        }
        if (!await dismissMenu({ backgroundOnly: true })) throw menuBusy();
      }
      await checkIdleBeforeChange();
      opened = await evaluate(buildOpenModelMenuScript(expectedChatId));
      if (opened?.alreadyOpen) throw menuBusy();
      if (!opened?.found) throw notReady();
    }
    ownsMenu ||= Boolean(opened.openedMenu);
    const openedAt = performance.now();
    const menuDeadline = deadline(openedAt);
    let retryAt = openedAt + settle;
    let signature, stableSince;
    for (;;) {
      await sleep(tick, signal);
      const menu = await evaluate(readMenu);
      const now = performance.now();
      if (Array.isArray(menu?.options) && (menu.options.length || menu.hasModelRows)) {
        const next = JSON.stringify([menu.options, menu.hasThinkingLevels]);
        if (signature !== next) { signature = next; stableSince = now; }
        const selected = menu.options.filter(o => o.selected);
        const ready = !waitForSelection || (selected.length === 1 && selected[0].label.toLowerCase() === waitForSelection);
        const found = !target || menu.options.some(o => o.label.toLowerCase() === target);
        // Missing rows and level groups often render after the first frame.
        const delay = !found || !menu.options.length || (menu.menu && (!menu.hasThinkingLevels || selected.length !== 1))
          ? settle : menu.menu ? tick : 0;
        // A mounted shell or partial list is not proof that a model vanished.
        const loading = !menu.options.length || !found || (menu.menu && selected.length !== 1);
        if (ready && now - stableSince >= delay && (!loading || now >= startupUntil)) {
          if (startupUntil && !menu.options.length && !hasAmbiguous(menu)) throw notReady();
          return menu;
        }
      } else if (!menu?.menu && now >= retryAt && now < menuDeadline && ownsMenu) {
        // The trigger may be visible before it has a click handler. Only
        // re-open an absent overlay, never re-click a model or the send button.
        if (startupUntil) await checkIdleBeforeChange();
        await evaluate(buildOpenModelMenuScript(expectedChatId, { retry: true }));
        retryAt = now < startupUntil ? now + Math.max(250, timeoutMs) : Infinity;
      }
      if (now >= menuDeadline) break;
    }
    throw waitForSelection ? unconfirmed() : notReady();
  }

  async function readLevels(menu, label, afterClick = false) {
    if (!menu.hasThinkingLevels) return { efforts: [] };
    let expanded = false;
    let reopened = false;
    let signature, stableSince;
    const start = performance.now();
    do {
      const state = await evaluate(buildThinkingLevelScript({ modelLabel: label, expectedChatId, expand: !expanded }));
      expanded ||= Boolean(state?.expanded);
      const now = performance.now();
      const next = state?.efforts && JSON.stringify([state.efforts, state.reasoningEffort, state.options]);
      if (signature !== next) { signature = next; stableSince = now; }
      if (next) {
        const missing = !state.efforts.length || (requested && !state.efforts.includes(reasoningEffort));
        const delay = missing || (switched && !afterClick) ? settle : Math.min(settle, 2 * tick);
        if (now - stableSince >= delay && (!afterClick || state.reasoningEffort === reasoningEffort || missing)) return state;
      }
      if (afterClick && !state?.menu && !reopened) {
        // Selecting a level can close the menu, and the default level is often
        // invisible on the pill. Reopen and verify the checked radio itself.
        reopened = true;
        expanded = false;
        const fresh = await openMenu(label.toLowerCase());
        sawAmbiguous ||= hasAmbiguous(fresh);
        if (!fresh.hasThinkingLevels) return { options: fresh.options, efforts: [], menu: fresh };
        continue;
      }
      await sleep(tick, signal);
    } while (performance.now() - start < timeoutMs);
    return {};
  }

  async function waitForButton(label, checkEffort = false) {
    const until = deadline(performance.now());
    do {
      const pill = await detect(label);
      if (pill?.alreadySelected && (!checkEffort || !pill.reasoningEffort || pill.reasoningEffort === reasoningEffort)) return pill;
      await sleep(tick, signal);
    } while (performance.now() < until);
    throw unconfirmed();
  }

  let failed = false;
  try {
    let menu = await openMenu();
    sawAmbiguous ||= hasAmbiguous(menu);
    if (target) {
      const model = menu.options.find(o => o.label.toLowerCase() === target);
      if (!model) {
        if (!isMenuComplete(menu, menu.options)) throw unconfirmed();
        onSnapshot(menu.options, undefined, { complete: true });
        throw unavailable('model_missing', `Gemini 网页已不提供模型「${modelLabel}」。请在更新后的列表中重新选择模型。`);
      }
      const pill = await detect(modelLabel);
      if (!pill?.alreadySelected || (menu.menu && !model.selected)) {
        if (menu.observed) throw menuBusy();
        await checkIdleBeforeChange();
        const picked = await evaluate(buildClickModelOptionScript(model.label, model.modeId, expectedChatId));
        if (!picked?.selected) throw unconfirmed();
        switched = true;
        await waitForButton(modelLabel);
        // Legacy flat menus do not have a model-specific level section.
        if (menu.menu || menu.hasThinkingLevels) {
          menu = await openMenu(target);
          sawAmbiguous ||= hasAmbiguous(menu);
        } else menu = { ...menu, options: menu.options.map(o => ({ ...o, selected: o === model })) };
      }
    }
    const checked = menu.options.filter(o => o.selected);
    const label = checked.length === 1 ? checked[0].label : '';
    if (!label || (target && label.toLowerCase() !== target)) {
      if (isMenuComplete(menu, menu.options)) onSnapshot(menu.options, undefined, { complete: true });
      if (requested || target) throw unconfirmed();
      return {};
    }
    let state = menu.observed || await readLevels(menu, label);
    if (requested && !inspectOnly && effort && state.efforts?.includes(reasoningEffort) && state.reasoningEffort !== reasoningEffort) {
      await checkIdleBeforeChange();
      const result = await evaluate(buildThinkingLevelScript({ modelLabel: label, expectedChatId, select: reasoningEffort }));
      if (result?.clicked) {
        await sleep(tick, signal);
        state = await readLevels(menu, label, true);
      } else state = result || {};
    }
    // The group may also change in between reading the choices and clicking.
    // Publish only the final observation, including a newly empty group.
    const applied = requested && !inspectOnly && state.reasoningEffort === reasoningEffort;
    const pill = target || menu.menu ? await waitForButton(label, applied) : undefined;
    const conflicting = pill?.reasoningEffort && pill.reasoningEffort !== state.reasoningEffort;
    if (menu.observed) {
      if (conflicting) throw menuBusy();
      if (!inspectOnly && !await closeFocusedMenu(evaluate, menu.observed)) throw menuBusy();
    }
    const finalMenu = state.menu && typeof state.menu === 'object' ? state.menu : menu;
    const finalOptions = Array.isArray(state.options) && state.options.length ? state.options : menu.options;
    const complete = isMenuComplete(finalMenu, finalOptions)
      && (!Array.isArray(state.options) || state.options.length >= menu.options.length);
    onSnapshot(finalOptions, {
      label, efforts: state.efforts, reasoningEffort: conflicting ? undefined : state.reasoningEffort, effortLanguage: state.effortLanguage,
    }, { complete, ambiguous: hasAmbiguous(finalMenu) ? finalMenu.ambiguous : (sawAmbiguous ? menu.ambiguous : undefined) });
    if (!requested) return { efforts: state.efforts, complete, verified: target ? { modelLabel: label } : undefined };
    if (!state.efforts) throw unconfirmed();
    if (!effort || !state.efforts.includes(reasoningEffort)) {
      const choices = state.efforts.map(effortName).join('、');
      const hint = choices ? `可选等级为${choices}。` : '当前没有可选等级。';
      throw unavailable('effort_missing', `Gemini 网页模型「${label}」当前不提供推理等级「${effort || reasoningEffort}」。${hint}请重新选择或使用默认值。`, state.efforts);
    }
    if (inspectOnly) return { efforts: state.efforts, complete };
    if (!applied) throw unconfirmed();
    return { efforts: state.efforts, complete, verified: { modelLabel: label, reasoningEffort, currentText: pill.currentText } };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (ownsMenu) {
      const closed = await dismissMenu().catch(() => false);
      if (!failed && !closed) {
        signal?.throwIfAborted();
        throw menuBusy();
      }
    }
  }
}
