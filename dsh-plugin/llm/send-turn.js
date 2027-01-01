// Preparation for the first question and any physical follow-ups. Neither
// path clicks the composer directly. submitBoundPrompt owns the write fence.
import { randomBytes } from 'node:crypto';
import { readReadyProbe } from '../cdp/history.js';
import { evalJson, extractGeminiChatId, isGeminiBlankAppUrl, matchesGeminiAccount, sleep } from '../cdp/transport.js';
import { buildReadyAndBaselineScript } from '../cdp/dom-scripts.js';
import { buildFollowupEnvelope, buildGeminiOutboundPrompt, formatToolBinding } from '../sync/envelope.js';
import { findBindingOwnerByChatId } from '../sync/ledger.js';
import { canSend } from '../sync/policy.js';
import { sameFollowupTarget } from './followups.js';
import { createResponseReader } from './response-poll.js';
import { discardFrame, startReplyWait } from './reply-wait.js';
import { submitBoundPrompt } from './submit.js';

const MAX_INJECTION_DRAIN_COUNT = 6;
const readBaseline = turn => evalJson(turn.client, buildReadyAndBaselineScript(), turn.cdpSessionId);
const newRoute = () => randomBytes(12).toString('hex');

export function createWebTurn(sessionId, signal, msgs) {
  return {
    sessionId, signal, runningTools: 0, pendingToolCalls: [], emittedToolCallIds: new Set(),
    lastObservedMsgCount: msgs.length, seenInjectionHashes: new Set(), seenInjectionIds: new Set(msgs.map(m => m.id).filter(Boolean)),
    pendingInjections: [], pendingImages: [], imageCalls: new Set(), injectionDrainCount: 0,
    drainedSubTurns: [], wakeResolvers: [], stoppedWaiting: false, disposed: false, reconnectCount: 0,
  };
}

function resetTurnStreamingState(turn, nextBaseline, pollIntervalMs) {
  turn.baselineUserCount = Number(nextBaseline.userQueryCount) || 0;
  turn.reader ??= createResponseReader({ pollIntervalMs });
  turn.readerBaseline = { baselineCount: nextBaseline.responseCount, baselineIds: nextBaseline.responseIds,
    baselineTextHeads: nextBaseline.responseTextHeads, baselineThoughtHeads: nextBaseline.thoughtTextHeads,
    baselineUserCount: turn.baselineUserCount, baselineLastUserId: nextBaseline.lastUserId };
  turn.reader.reset(turn.readerBaseline);
  turn.lastText = '';
  turn.emittedThoughts = '';
  turn.lastThoughts = '';
  turn.lastContainerId = '';
  turn.wait = null;
  turn.imageCalls.clear();
  turn.hadToolCalls = false;
  turn.awaitingPostToolText = false;
}

// There is no assistant text for DSH to flush for this physical query. Save
// its verified web position BEFORE starting a separate image delivery. A
// failed upload or an uncertain second click must not orphan the empty turn.
function anchorEmptyToolTurn(turn, bindingStore, journal) {
  const sid = turn.sessionId;
  const b = bindingStore.get(sid);
  const pending = b?.pendingDelivery;
  if (!pending?.acknowledged || pending.checkpoint || pending.id !== turn.deliveryId
    || !turn.ackUserId || turn.ackUserId !== pending.containerId || turn.webUserHash !== pending.userHash
    || extractGeminiChatId(b.chatUrl) !== turn.expectedChatId) throw new Error('无法确认工具调用对应的网页提问。');
  if (!journal.commit(sid, {
    chatUrl: b.chatUrl, title: b.title, tabId: turn.tab.id, deliveryId: pending.id,
    completion: 'tool_only', containerId: pending.containerId, userHash: pending.userHash,
    userMessageId: pending.userMessageId, webTurnIdx: turn.baselineUserCount,
    dshPairCount: b.syncLedger?.watermark?.dshTurnCount || 0, syncedCount: b.lastSyncedCount || 0,
    contextReceipt: b.contextReceipt, extraEntries: turn.drainedSubTurns,
  })) throw new Error('工具调用的网页提问已变化。');
  turn.binding = bindingStore.get(sid);
  turn.drainedSubTurns = [];
  turn.deliveryId = '';
}

async function waitForPage(turn, { managedTabs, readyTimeoutMs, pollIntervalMs, setNeedsLogin }) {
  const { sessionId, targetHandle, signal, binding } = turn;
  const readyDeadline = Date.now() + Math.max(readyTimeoutMs, 60000);
  let readyState = null;
  let createdDoc, tracked;
  let settledHistoryChecks = 0;
  let prevHistCount = -1;
  while (Date.now() < readyDeadline) {
    if (turn.disposed || (signal && signal.aborted)) break;
    readyState = await readReadyProbe(targetHandle, { binding, signal, wake: !turn.triedResume });
    if (turn.disposed || signal?.aborted) break;
    if (readyState?.resumedTab) turn.triedResume = true;
    // The sidebar can become interactive before the composer. Arm the
    // observer on the first expected document, never on a later return.
    if (targetHandle.created && createdDoc === undefined && Number.isFinite(readyState?.documentId)
        && (binding?.chatUrl ? readyState.href === binding.chatUrl : isGeminiBlankAppUrl(readyState.href))) {
      createdDoc = readyState.documentId;
      tracked = await managedTabs.observe(sessionId, targetHandle, readyState, binding, { signal });
    }
    if (readyState && readyState.ready && !readyState.busy) {
      setNeedsLogin(false);
      if (!targetHandle.openedExistingChat) break;
      const docDone = !readyState.readyState || readyState.readyState === 'complete';
      const curCount = Number(readyState.responseCount) || 0;
      if (docDone && curCount === prevHistCount && (curCount > 0 || settledHistoryChecks >= 2)) {
        break;
      }
      settledHistoryChecks = curCount === prevHistCount ? (settledHistoryChecks + 1) : 0;
      prevHistCount = curCount;
    } else if (readyState && readyState.needsLogin) {
      setNeedsLogin(true);
    }
    await sleep(pollIntervalMs, signal);
  }

  if (!targetHandle.created && readyState && !turn.disposed) {
    tracked = await managedTabs.observe(sessionId, targetHandle, readyState, binding, { signal });
  }
  if (turn.disposed || signal?.aborted) throw new Error('Aborted before sending prompt.');
  if (!readyState || !readyState.ready) {
    if (readyState && readyState.needsLogin) {
      setNeedsLogin(true);
      throw new Error('Chrome 中的 Gemini 页面尚未登录 Google 账号，请先在 Chrome 登录 https://gemini.google.com 后重试。');
    }
    throw new Error('Gemini 网页输入框未就绪（请确认已在 Chrome 中登录 https://gemini.google.com）。');
  }
  if (readyState.busy) {
    throw new Error('对应的 Gemini 网页标签页正在生成回复，请等待完成后重试。');
  }
  if (createdDoc !== undefined && (readyState.tabTaken || (!binding?.chatUrl && readyState.documentId !== createdDoc))) {
    throw new Error('新打开的 Gemini 标签页在加载时已变化，消息未发送。请重试。');
  }
  return { readyState, tracked };
}

function verifyTarget(turn, readyState, bindingStore) {
  const { sessionId, binding, targetHandle, tab } = turn;
  turn.latestHref = readyState.href || tab.url;
  turn.latestTitle = readyState.title || tab.title;

  // Pre-send URL lock & cross-session uniqueness guard:
  // Never send a message into a tab that navigated to another chat or belongs to another DSH session.
  const readyChatId = extractGeminiChatId(turn.latestHref);
  if (turn.expectedChatId && (readyChatId !== turn.expectedChatId || !matchesGeminiAccount(turn.latestHref, binding.chatUrl))) {
    throw new Error(
      `检测到目标 Gemini 标签页当前位于其他对话（${turn.latestHref || '未知页面'}），而非本会话绑定的对话（${binding && binding.chatUrl ? binding.chatUrl : turn.expectedChatId}）。已拒绝发送以防止跨对话串线，请切回原对话或点击「新开网页对话」后重试。`,
    );
  }
  if (!turn.expectedChatId && readyChatId) {
    const existingOwner = findBindingOwnerByChatId(bindingStore, readyChatId, sessionId);
    if (existingOwner) {
      throw new Error(
        `检测到当前 Gemini 网页对话（${turn.latestHref}）已被另一个 DSH 会话（${existingOwner.alias || existingOwner.sessionId}）绑定，已拒绝发送以防止跨对话串线。`,
      );
    }
    throw new Error('新标签页已离开空白对话，未发送消息。');
  }

  if (readyState.hasDraft || readyState.editing) {
    throw new Error('网页存在未发送草稿或正在编辑，已暂停发送。' + (binding?.chatUrl ? '可点「打开对话」查看选中的标签页。' : ''));
  }
  const retry = targetHandle.reusedFirstTab;
  if (retry && (retry.href !== readyState.href || retry.documentId !== readyState.documentId
      || readyState.tabTaken !== false || readyState.userQueryCount !== 0 || readyState.responseCount !== 0 || readyState.needsLogin)) {
    throw new Error('上次预留的 Gemini 空白页已变化，未发送消息。再次重试会新开标签页。');
  }
}

async function checkHistory(turn, coordinator, bindingStore) {
  const { sessionId, binding, targetHandle, signal } = turn;
  if (!binding?.chatUrl || !coordinator) return;
  const check = await coordinator.sync(sessionId, { mode: 'before_send', target: targetHandle, signal });
  if (check.status === 'tab_unresponsive') {
    throw Object.assign(new Error(check.message), { code: 'CDP_EVALUATE_TIMEOUT', submitted: false });
  }
  if (!canSend(check)) throw new Error(check.message || '同步尚未完成，已暂停发送。');
  // Preflight may just have proved delivery of a previously uncertain prompt.
  const settled = bindingStore.get(sessionId);
  if (settled?.chatUrl !== binding.chatUrl || settled.pendingDelivery) throw new Error('投递状态或绑定已变化，请核对后重试。');
  turn.binding = settled;
}

async function checkBaseline(turn, readyState, startingUp, coordinator) {
  const { sessionId, binding } = turn;
  // Model switches can re-render the page. Do not silently accept a new tail.
  const preSendBaseline = await readBaseline(turn);
  if (!preSendBaseline?.ready || preSendBaseline.busy || preSendBaseline.hasDraft || preSendBaseline.editing || turn.disposed
    || (preSendBaseline.tabTaken && !readyState.tabTaken)
    || (startingUp && (preSendBaseline.href !== readyState.href || preSendBaseline.documentId !== readyState.documentId))
    || extractGeminiChatId(preSendBaseline.href) !== turn.expectedChatId
    || (binding?.chatUrl && !matchesGeminiAccount(preSendBaseline.href, binding.chatUrl))
    || preSendBaseline.lastUserId !== readyState.lastUserId || preSendBaseline.responseCount !== readyState.responseCount
    || preSendBaseline.userQueryCount !== readyState.userQueryCount || preSendBaseline.lastUserText !== readyState.lastUserText) {
    if (!turn.disposed && binding?.chatUrl && coordinator) coordinator.holdAfterAdmission(sessionId, binding.chatUrl);
    throw new Error('发送前网页内容或标签页状态已变化，请核对后重试。');
  }
  return preSendBaseline;
}

export function createTurnSender({ bindingStore, journal, coordinator, followups, pendingSessionInjections,
  page, selectModel, resolveAttachmentPath, captureHostTurn, useDeliveryRoutes, mentionTimeoutMs }) {
  const { pollIntervalMs, readyTimeoutMs } = page;

  async function submit(turn, baseline, batch) {
    resetTurnStreamingState(turn, baseline, pollIntervalMs);
    await submitBoundPrompt(turn, baseline, journal, { ...batch, pollIntervalMs, mentionTimeoutMs });
    pendingSessionInjections.delete(turn.sessionId);
    turn.wait = startReplyWait(turn.waitPolicy);
  }

  async function sendInitial(turn, { options, msgs, sessionMeta, rt }) {
    const { sessionId, sessionAlias, targetHandle } = turn;
    const { readyState, tracked } = await waitForPage(turn, page);
    verifyTarget(turn, readyState, bindingStore);
    turn.selection = { model: options.model, reasoningEffort: options.reasoningEffort };
    const firstSend = !turn.binding?.chatUrl && !turn.binding?.tabId;
    const documentAge = Date.now() - readyState.documentId;
    const startingUp = firstSend || targetHandle.openedExistingChat || (documentAge >= 0 && documentAge < readyTimeoutMs);
    await selectModel(turn, readyState, { firstSend, startingUp, tracked, rt });
    if (turn.disposed || turn.signal?.aborted) throw new Error('Aborted before checking history.');
    // Selecting a model can rerender old replies even if the last ID is stable.
    await checkHistory(turn, coordinator, bindingStore);
    const { binding } = turn;
    turn.hostTurn = captureHostTurn?.(sessionId);
    if (useDeliveryRoutes) turn.toolRoute = newRoute();
    const outbound = buildGeminiOutboundPrompt({
      messages: msgs, system: options.system, binding, sessionId, sessionAlias, sessionMeta,
      toolRoute: turn.toolRoute, mcpMentionName: rt.mcpMentionName, resolveAttachmentPath,
      queuedPassiveInjections: pendingSessionInjections.get(sessionId) || [],
    });
    const batch = followups.attach(sessionId, binding, outbound);
    turn.contextReceipt = batch.contextReceipt;
    turn.systemHash = batch.systemHash;
    turn.mentionName = batch.mentionName;
    const baseline = await checkBaseline(turn, readyState, startingUp, coordinator);
    try {
      await submit(turn, baseline, { promptText: batch.promptText, images: batch.outboundImages,
        retryImages: batch.retryImages, supplement: batch.supplement });
      followups.attempted(sessionId, batch.retryId, true);
    } catch (error) {
      followups.attempted(sessionId, batch.retryId, false, turn.deliveryId);
      throw error;
    }
  }

  // Keep the queued batch until the page acknowledges this separate query.
  // A busy page or a newly arriving tool returns control to the read loop.
  async function* sendFollowup(turn, { imageReady, reconnect, blocks }) {
    const { sessionId } = turn;
    if (turn.injectionDrainCount >= MAX_INJECTION_DRAIN_COUNT) throw new Error('本轮补发次数已达上限，仍有未处理内容。');
    const interrupted = () => turn.disposed || turn.stoppedWaiting || turn.signal?.aborted || turn.pendingToolCalls.length || turn.runningTools;
    let nextBaseline;
    try { nextBaseline = await readBaseline(turn); }
    catch (error) {
      if (!await reconnect(turn, error)) throw error;
      nextBaseline = await readBaseline(turn).catch(() => null);
    }
    if (interrupted()) return true;
    if (!sameFollowupTarget(turn, nextBaseline) || nextBaseline.hasDraft || nextBaseline.editing) {
      throw new Error('补发前会话状态已改变，已暂停。');
    }
    if (nextBaseline.busy) {
      discardFrame(turn.wait);
      return true;
    }
    if (!nextBaseline.ready) throw new Error('网页输入框尚未就绪，已暂停补发。');
    await selectModel(turn, nextBaseline);
    if (interrupted()) return true;
    const queuedBatch = turn.pendingInjections.slice();
    const queuedImages = turn.pendingImages.slice();
    const passiveBatch = pendingSessionInjections.get(sessionId) || [];
    const { promptText: injectionText, contextReceipt } = buildFollowupEnvelope(turn.contextReceipt, [...passiveBatch, ...queuedBatch]);
    const userImages = queuedBatch.filter(item => item.isHumanUser).flatMap(item => item.images || []);
    if (!injectionText && !queuedImages.length && !userImages.length) return false;
    yield* blocks.close();
    if (interrupted()) return true;
    blocks.reset();
    if (!turn.lastText && imageReady) anchorEmptyToolTurn(turn, bindingStore, journal);
    else turn.drainedSubTurns.push({
      origin: 'dsh',
      userHash: turn.webUserHash,
      userMessageId: turn.contextReceipt.targetMessageIds.at(-1),
      assistantText: turn.lastText,
      webTurnIdx: turn.baselineUserCount,
      containerId: turn.lastContainerId || turn.ackUserId,
      deliveryId: turn.deliveryId,
    });
    turn.previousDelivery = bindingStore.get(sessionId)?.pendingDelivery;
    turn.injectionDrainCount += 1;
    turn.contextReceipt = contextReceipt;
    let promptText = injectionText;
    if (turn.toolRoute) {
      turn.toolRoute = newRoute();
      const hint = formatToolBinding(turn.sessionAlias || sessionId, turn.toolRoute);
      promptText = [hint, injectionText].filter(Boolean).join('\n\n');
    }
    await submit(turn, nextBaseline, { promptText, images: userImages, toolImages: queuedImages, followup: true });
    turn.previousDelivery = null;
    turn.pendingInjections.splice(0, queuedBatch.length);
    turn.pendingImages.splice(0, queuedImages.length);
    return true;
  }

  return { sendInitial, sendFollowup };
}
