import { GEMINI_CDP_PROVIDER_ID } from '../sync/envelope.js';
import { hashText } from '../sync/messages.js';

const unavailableChecks = new Set(['tab_unresponsive', 'unavailable', 'tab_not_open', 'tab_navigated', 'model_unverified']);
const isPrompt = m => m?.role === 'user' && (!m.source?.kind || ['user', 'retry'].includes(m.source.kind));

// The driver claims one next-turn item before pre-step. A new prompt can
// wake that earlier claim and would otherwise drain every retry as a turn.
function pendingPrompts(agent, claimed = []) {
  const inbox = agent?.inbox;
  const unique = new Map();
  for (const m of [...claimed, ...(inbox?.nextTurn || []), ...(inbox?.nextStep || [])]) {
    if (isPrompt(m) && validId(m.id)) unique.set(m.id, m);
  }
  return [...unique.values()];
}

// Only next-turn entries can be inspected in the queue above the composer.
// DSH enforces unique IDs across both lists, so move in the same order as
// native steering and restore the old position if insertion fails.
function showPendingPrompts(inbox, ids) {
  if (typeof inbox?.splice !== 'function') return;
  for (const message of [...(inbox.nextStep || [])]) {
    if (!isPrompt(message) || !ids.has(message.id)) continue;
    const index = inbox.nextStep.findIndex(item => item.id === message.id);
    if (index < 0) continue;
    inbox.splice('next-step', index, 1, []);
    try {
      if (!hasInboxId(inbox.nextTurn, message.id)) inbox.splice('next-turn', inbox.nextTurn.length, 0, [message]);
    } catch (error) {
      if (!hasInboxId(inbox.nextTurn, message.id)) inbox.splice('next-step', index, 0, [message]);
      throw error;
    }
  }
}

function normalizeProvider(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeChatUrl(value) {
  return typeof value === 'string' ? value : '';
}

function parkedProviderOf(entry) {
  if (typeof entry?.provider === 'string') return entry.provider.trim();
  return GEMINI_CDP_PROVIDER_ID;
}

function parkedChatUrlOf(entry) {
  return normalizeChatUrl(entry?.chatUrl);
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function extractMessageIds(messages) {
  const seen = new Set();
  const ids = [];
  for (const m of messages || []) {
    const id = validId(m?.id);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function hasInboxId(list, id) {
  if (!id || !Array.isArray(list)) return false;
  return list.some((m) => m && m.id === id);
}

function formatMismatchError(entry, currentProvider, currentChatUrl) {
  const expectedProvider = parkedProviderOf(entry);
  const expectedChatUrl = parkedChatUrlOf(entry);
  if (expectedProvider !== currentProvider) {
    if (expectedProvider === GEMINI_CDP_PROVIDER_ID) {
      return '这条输入原定发送到 Gemini Web，但当前模型不是 Gemini Web，已阻止发送。请切回 Gemini Web 后重新发送。';
    }
    const targetLabel = expectedProvider || '原目标模型';
    const currentLabel = currentProvider || '未知模型';
    return `这条输入原定发送到模型 ${targetLabel}，但当前模型是 ${currentLabel}，已阻止发送。请切回 ${targetLabel} 后重新发送。`;
  }
  if (expectedChatUrl !== currentChatUrl) {
    return '这条输入原定发送到另一条会话绑定，但当前会话绑定已变化，已阻止发送。请重新确认后再发送。';
  }
  return '这条输入的目标状态已变化，已阻止发送。';
}

function readAgentSelection(agent) {
  if (typeof agent?.model?.current !== 'function') return null;
  try {
    const selection = agent.model.current();
    return selection && typeof selection === 'object' ? selection : {};
  } catch {
    return null;
  }
}

function readAgentProvider(agent) {
  const selection = readAgentSelection(agent);
  return selection && normalizeProvider(selection.provider);
}

// The Host opens turn/start before pre-step. Do not nest a second turn there.
// Keep the original messages (including attachment IDs) in the durable inbox,
// finish the empty proposal, then import and wake ONLY that same queued input.
export function createAdmissionGate({ bindingStore, adapter, getAgent, logger }) {
  const held = new Map();
  const woken = new Map();
  const suppressedBySid = new Map();
  const generations = new Map();
  const parkSeqById = new Map();
  let parkSeq = 0;
  let closed = false;

  function generationOf(sid) {
    return generations.get(sid) || 0;
  }
  function bumpGeneration(sid) {
    generations.set(sid, generationOf(sid) + 1);
  }
  function parkSeqOf(sid, id) {
    if (!id) return 0;
    return parkSeqById.get(sid)?.get(id) || 0;
  }
  function recordParkSeq(sid, ids) {
    if (!ids.length) return;
    let map = parkSeqById.get(sid);
    if (!map) {
      map = new Map();
      parkSeqById.set(sid, map);
    }
    const seq = ++parkSeq;
    for (const id of ids) map.set(id, seq);
  }
  function clearParkSeq(sid, ids = null) {
    if (!ids) {
      parkSeqById.delete(sid);
      return;
    }
    const map = parkSeqById.get(sid);
    if (!map) return;
    for (const id of ids) map.delete(id);
    if (map.size === 0) parkSeqById.delete(sid);
  }
  function hasNewerPark(sid, ids, since) {
    const map = parkSeqById.get(sid);
    return !!map && ids.some(id => map.get(id) > since);
  }

  function suppressEntries(sid, entries) {
    if (!entries.length) return;
    let map = suppressedBySid.get(sid);
    if (!map) {
      map = new Map();
      suppressedBySid.set(sid, map);
    }
    for (const entry of entries) {
      const id = validId(entry?.id);
      if (!id) continue;
      map.set(id, { parkedAt: entry.parkedAt ?? null, parkSeq: parkSeqOf(sid, id) });
    }
    if (map.size === 0) suppressedBySid.delete(sid);
  }
  function clearSuppressed(sid, ids = null) {
    if (!ids) {
      suppressedBySid.delete(sid);
      return;
    }
    const map = suppressedBySid.get(sid);
    if (!map) return;
    for (const id of ids) map.delete(id);
    if (map.size === 0) suppressedBySid.delete(sid);
  }
  function isSuppressedEntry(sid, entry) {
    const id = validId(entry?.id);
    if (!id) return false;
    const sup = suppressedBySid.get(sid)?.get(id);
    if (!sup) return false;
    return sup.parkedAt === (entry.parkedAt ?? null) && sup.parkSeq === parkSeqOf(sid, id);
  }

  function clearWokenIfIds(sid, ids) {
    const current = woken.get(sid);
    if (!current || !ids.length) return;
    if (ids.includes(current.id)) woken.delete(sid);
  }
  function isAlreadyWoken(sid, agent, id, provider, chatUrl, parkedAt) {
    const current = woken.get(sid);
    if (!current) return false;
    return current.agent === agent
      && current.id === id
      && current.provider === provider
      && current.chatUrl === chatUrl
      && current.parkedAt === (parkedAt ?? null)
      && current.parkSeq === parkSeqOf(sid, id);
  }

  function currentChatUrlOf(sid) {
    return normalizeChatUrl(bindingStore.get(sid)?.chatUrl);
  }
  function matchesHeldProvider(waiting, { strict = false } = {}) {
    const currentProvider = readAgentProvider(waiting?.agent);
    if (currentProvider === null) return !strict;
    return Boolean(currentProvider) && Boolean(waiting?.provider) && currentProvider === waiting.provider;
  }
  function isHeldActive(sid, waiting) {
    if (!waiting || !waiting.id) return false;
    if (getAgent(sid) !== waiting.agent) return false;
    if (currentChatUrlOf(sid) !== waiting.chatUrl) return false;
    if (isSuppressedEntry(sid, waiting)) return false;
    return waiting.agent.inbox?.nextTurn?.[0]?.id === waiting.id;
  }

  function parkedList(sid, binding = undefined) {
    const record = binding === undefined ? bindingStore.get(sid) : binding;
    const list = record?.parkedInputs;
    return Array.isArray(list) ? list.filter((x) => x && validId(x.id)) : [];
  }
  function findUniqueParkedEntry(sid, id) {
    if (!id) return null;
    const matches = parkedList(sid).filter((p) => p.id === id);
    if (matches.length === 0) return null;
    const latest = matches.at(-1);
    const expectedProvider = parkedProviderOf(latest);
    const expectedChatUrl = parkedChatUrlOf(latest);
    // Fail closed if corrupted durable state holds conflicting targets for the same id.
    const hasConflict = matches.some(
      (p) => parkedProviderOf(p) !== expectedProvider || parkedChatUrlOf(p) !== expectedChatUrl,
    );
    if (hasConflict) return null;
    return { entry: latest, auto: matches.every((p) => p.auto === true) };
  }
  function rehydrate(sid, { expectedAgent = null, requireAuto = false, requireIdle = true } = {}) {
    if (closed || !sid) return null;
    const agent = getAgent(sid);
    if (!agent || (expectedAgent && agent !== expectedAgent)) return null;
    if (requireIdle && agent.status !== 'idle') return null;
    const headId = validId(agent.inbox?.nextTurn?.[0]?.id);
    if (!headId) return null;
    const matched = findUniqueParkedEntry(sid, headId);
    if (!matched) return null;
    const { entry, auto } = matched;
    if (requireAuto && !auto) return null;
    if (isSuppressedEntry(sid, entry)) return null;
    const binding = bindingStore.get(sid);
    if (!binding?.chatUrl && !binding?.pendingDelivery) return null;
    const bindingChatUrl = normalizeChatUrl(binding?.chatUrl);
    const expectedChatUrl = parkedChatUrlOf(entry);
    if (expectedChatUrl !== bindingChatUrl) return null;
    const expectedProvider = parkedProviderOf(entry);
    const currentProvider = readAgentProvider(agent);
    // Rebuilding held from durable state must verify the real DSH model selection.
    if (!expectedProvider || !currentProvider || currentProvider !== expectedProvider) return null;
    const parkedAt = entry.parkedAt ?? null;
    if (isAlreadyWoken(sid, agent, headId, expectedProvider, expectedChatUrl, parkedAt)) return null;
    return {
      agent,
      id: headId,
      provider: expectedProvider,
      chatUrl: expectedChatUrl,
      auto,
      parkedAt,
      running: false,
    };
  }
  function markParkedBatch(sid, entries) {
    const validEntries = entries.filter((e) => e && validId(e.id));
    if (validEntries.length === 0) return;
    const incomingIds = new Set(validEntries.map((e) => e.id));
    const list = parkedList(sid).filter((x) => !incomingIds.has(x.id));
    list.push(...validEntries);
    // The host can dequeue immediately after splice. Never expose an unguarded
    // input if the durable target cannot be written.
    if (!bindingStore.set(sid, { parkedInputs: list })) throw new Error('无法保存待发消息的目标，未加入队列。');
    const idList = [...incomingIds];
    recordParkSeq(sid, idList);
    clearSuppressed(sid, idList);
    clearWokenIfIds(sid, idList);
  }
  function clearParked(sid, ids = null) {
    const current = parkedList(sid);
    if (current.length === 0) {
      if (!ids) {
        clearParkSeq(sid, null);
        clearSuppressed(sid, null);
        woken.delete(sid);
      } else {
        const cleanIds = ids.filter(validId);
        clearParkSeq(sid, cleanIds);
        clearSuppressed(sid, cleanIds);
        clearWokenIfIds(sid, cleanIds);
      }
      return;
    }
    const drop = Array.isArray(ids) ? new Set(ids.filter(validId)) : null;
    if (drop && drop.size === 0) return;
    const droppedEntries = drop ? current.filter((x) => drop.has(x.id)) : current;
    const next = drop ? current.filter((x) => !drop.has(x.id)) : [];
    if (next.length === current.length) return;
    try {
      const saved = bindingStore.set(sid, { parkedInputs: next.length ? next : undefined });
      if (!saved) throw new Error('无法更新待发消息状态。');
      const droppedIds = drop ? [...drop] : null;
      clearParkSeq(sid, droppedIds);
      clearSuppressed(sid, droppedIds);
      if (!drop) woken.delete(sid);
      else clearWokenIfIds(sid, droppedIds);
    } catch (e) {
      // Suppress wake/rehydrate for entries that failed cleanup so retries never
      // wake them repeatedly, while leaving durable target guards for admit().
      suppressEntries(sid, droppedEntries);
      if (!drop) woken.delete(sid);
      else clearWokenIfIds(sid, [...drop]);
      logger?.warn?.(`[gemini] ${sid}: parked input cleanup failed: ${e.message}`);
    }
  }
  function findParkedState(sid, messageIds, targetProvider, bindingChatUrl) {
    if (messageIds.length === 0) return { matchedIds: [], conflict: null };
    const idSet = new Set(messageIds);
    const matched = parkedList(sid).filter((p) => idSet.has(p.id));
    const conflict = matched.find(
      (p) => parkedProviderOf(p) !== targetProvider || parkedChatUrlOf(p) !== bindingChatUrl,
    ) || null;
    return { matchedIds: matched.map((p) => p.id), conflict };
  }
  function clearMatchedHeld(sid, agent, targetProvider, bindingChatUrl, admittedIds) {
    if (admittedIds.length === 0) return;
    const currentHeld = held.get(sid);
    if (currentHeld && currentHeld.id
      && currentHeld.agent === agent
      && currentHeld.provider === targetProvider
      && currentHeld.chatUrl === bindingChatUrl
      && admittedIds.includes(currentHeld.id)) {
      held.delete(sid);
    }
    const currentWoken = woken.get(sid);
    if (currentWoken && currentWoken.id
      && currentWoken.agent === agent
      && currentWoken.provider === targetProvider
      && currentWoken.chatUrl === bindingChatUrl
      && admittedIds.includes(currentWoken.id)) {
      woken.delete(sid);
    }
  }

  function retryQueue(sid, binding = bindingStore.get(sid)) {
    if (closed || !binding?.parkedInputs?.some(p => p?.reviewRetry)) return {};
    const agent = getAgent(sid);
    const inputs = pendingPrompts(agent);
    const retry = binding.parkedInputs.find(p => p?.reviewRetry && inputs.some(m => m.id === p.id));
    if (!retry) return {};
    const selection = readAgentSelection(agent);
    const single = inputs.length === 1 && agent.inbox.nextTurn?.[0]?.id === retry.id
      && selection?.provider === GEMINI_CDP_PROVIDER_ID && parkedChatUrlOf(retry) === binding.chatUrl;
    return { retryQueueCount: inputs.length, ...(single ? {
      retryQueueToken: hashText(JSON.stringify([sid, binding.chatUrl, binding.createdAt, retry.parkedAt,
        retry.id, inputs[0].content, selection.model, selection.reasoningEffort])),
    } : {}) };
  }

  function showReviewedInputs(sid, agent) {
    if (!agent.inbox?.nextStep?.some(isPrompt)) return;
    const binding = bindingStore.get(sid);
    const ids = parkedList(sid, binding).filter(p => p.reviewRetry && p.chatUrl === binding?.chatUrl
      && parkedProviderOf(p) === GEMINI_CDP_PROVIDER_ID).map(p => p.id);
    if (ids.length) showPendingPrompts(agent.inbox, new Set(ids));
  }

  function protectWaitingInputs(sid, result, { failedTurn = false } = {}) {
    if (closed || (!unavailableChecks.has(result?.status) && !result?.resumedTab)) return;
    const binding = bindingStore.get(sid);
    if (!binding?.chatUrl || (!failedTurn && !binding.parkedInputs?.length)) return;
    const agent = getAgent(sid);
    const inputs = pendingPrompts(agent);
    if (!inputs.length || (result.resumedTab && !unavailableChecks.has(result.status) && inputs.length < 2)) return;
    const parked = parkedList(sid, binding);
    const waiting = parked.filter(p => parkedProviderOf(p) === GEMINI_CDP_PROVIDER_ID
      && p.chatUrl === binding.chatUrl && inputs.some(m => m.id === p.id));
    if (!failedTurn && !waiting.length) return;
    const entries = waiting.filter(p => !p.reviewRetry).map(p => ({ ...p, auto: false, reviewRetry: true }));
    if (readAgentProvider(agent) === GEMINI_CDP_PROVIDER_ID) {
      for (const { id } of inputs) {
        if (!parked.some(p => p.id === id)) entries.push({ id, provider: GEMINI_CDP_PROVIDER_ID,
          chatUrl: binding.chatUrl, parkedAt: Date.now(), auto: false, reviewRetry: true });
      }
    }
    if (entries.length) {
      markParkedBatch(sid, entries);
      held.delete(sid);
    }
    if (failedTurn || agent.status === 'idle') showReviewedInputs(sid, agent);
  }

  async function admit(payload, verifySelection) {
    const { agent, messages } = payload;
    if (closed || !agent || !messages?.length) return true;
    const sid = agent.id;
    const messageIds = extractMessageIds(messages);
    const wake = woken.get(sid);
    try {
      return await checkAdmission(payload, messageIds, verifySelection);
    } catch (error) {
      // AgentLoop returns uncommitted claims on error or cancellation. Retire
      // only this wake, so a late failure cannot release a newer attempt.
      if (wake?.agent === agent && messageIds.includes(wake.id) && woken.get(sid) === wake && getAgent(sid) === agent) {
        const entry = findUniqueParkedEntry(sid, wake.id)?.entry;
        if (entry && isAlreadyWoken(sid, agent, wake.id, parkedProviderOf(entry), parkedChatUrlOf(entry), entry.parkedAt)) {
          // Invalidate the previous confirmation even within one clock tick.
          // An automatic wake must not turn a failed check into a retry loop.
          const parkedAt = Math.max(Date.now(), (Number(entry.parkedAt) || 0) + 1);
          markParkedBatch(sid, [{ ...entry, parkedAt, auto: false }]);
        }
      }
      throw error;
    }
  }

  async function checkAdmission({ agent, messages, signal, step, modelSelection }, messageIds, verifySelection) {
    const sid = agent.id;
    const binding = bindingStore.get(sid);
    const bindingChatUrl = normalizeChatUrl(binding?.chatUrl);
    const targetProvider = normalizeProvider(modelSelection?.provider);
    const gemini = targetProvider === GEMINI_CDP_PROVIDER_ID;
    const gen = generationOf(sid);
    const parkSnap = parkSeq;
    signal?.throwIfAborted();

    // Check parked target/binding protection before any execution (including steering steps
    // and sessions whose binding URL changed or cleared without clearParked running).
    const initialParked = findParkedState(sid, messageIds, targetProvider, bindingChatUrl);
    if (initialParked.conflict) {
      throw new Error(formatMismatchError(initialParked.conflict, targetProvider, bindingChatUrl));
    }

    const retries = gemini ? parkedList(sid, binding).filter(p => p.reviewRetry) : [];
    const claimedRetry = retries.some(p => messageIds.includes(p.id));
    // A steering message can start another step without a turn-stopping event.
    if (step !== 1) {
      if (claimedRetry) throw new Error('这条消息还在等待确认，请在队列中核对后再发送。');
      if (binding?.pendingDelivery?.checkpoint) {
        await adapter.confirmSessionDelivery(sid);
        signal?.throwIfAborted();
        if (closed || generationOf(sid) !== gen || getAgent(sid) !== agent || currentChatUrlOf(sid) !== bindingChatUrl) {
          throw new Error('会话绑定在检查期间发生变化，输入未发送。');
        }
      }
      const afterStepParked = findParkedState(sid, messageIds, targetProvider, bindingChatUrl);
      if (afterStepParked.conflict) {
        throw new Error(formatMismatchError(afterStepParked.conflict, targetProvider, bindingChatUrl));
      }
      if (hasNewerPark(sid, messageIds, parkSnap)) {
        throw new Error('会话状态在检查期间发生变化，输入未发送。');
      }
      if (afterStepParked.matchedIds.length > 0) {
        clearMatchedHeld(sid, agent, targetProvider, bindingChatUrl, afterStepParked.matchedIds);
        clearParked(sid, afterStepParked.matchedIds);
      }
      return true;
    }

    if (!binding?.chatUrl && !binding?.pendingDelivery) {
      if (initialParked.matchedIds.length > 0) {
        clearMatchedHeld(sid, agent, targetProvider, bindingChatUrl, initialParked.matchedIds);
        clearParked(sid, initialParked.matchedIds);
      }
      return true;
    }
    signal?.throwIfAborted();
    const retry = claimedRetry || (messages.some(isPrompt) && retries.some(p =>
      hasInboxId(agent.inbox?.nextTurn, p.id) || hasInboxId(agent.inbox?.nextStep, p.id)));
    const multiple = () => pendingPrompts(agent, messages).length > 1;
    // When a second attempt wakes the failed head, avoid even probing the
    // picker. Keep the original messages visible for review in the Host queue.
    let result = retry && multiple() ? { status: 'review_inputs' }
      : await adapter.syncSessionFromWeb(sid, { mode: gemini ? 'preflight' : 'peek', signal });
    if (gemini && verifySelection && ['in_sync', 'dsh_ahead'].includes(result.status)) {
      signal?.throwIfAborted();
      if (closed || generationOf(sid) !== gen || getAgent(sid) !== agent || currentChatUrlOf(sid) !== bindingChatUrl) {
        throw new Error('会话绑定在检查期间发生变化，输入未发送。');
      }
      if ((retry || result.resumedTab) && multiple()) result = { status: 'review_inputs' };
      else {
        const checked = await verifySelection();
        if (checked?.ok === false) result = checked;
        else if (checked?.resumedTab) result = { ...result, resumedTab: true };
      }
    }
    signal?.throwIfAborted();
    if (closed || generationOf(sid) !== gen || getAgent(sid) !== agent || currentChatUrlOf(sid) !== bindingChatUrl) {
      throw new Error('会话绑定在检查期间发生变化，输入未发送。');
    }
    const afterParked = findParkedState(sid, messageIds, targetProvider, bindingChatUrl);
    if (afterParked.conflict) {
      throw new Error(formatMismatchError(afterParked.conflict, targetProvider, bindingChatUrl));
    }
    const reParkedConcurrently = hasNewerPark(sid, messageIds, parkSnap);
    if ((retry || result.resumedTab) && multiple()) result = { status: 'review_inputs' };

    // Local work on a different model must remain possible while Chrome is offline.
    // Its next exchange will be classified as DSH-only, not acknowledged as sent.
    if (result.status === 'in_sync' || result.status === 'dsh_ahead' || (!gemini && result.status !== 'web_ahead')) {
      if (reParkedConcurrently) {
        throw new Error('会话状态在检查期间发生变化，输入未发送。');
      }
      clearMatchedHeld(sid, agent, targetProvider, bindingChatUrl, messageIds);
      clearParked(sid, messageIds);
      return true;
    }
    if (reParkedConcurrently) {
      return false;
    }
    if (typeof agent.inbox?.splice !== 'function' || typeof agent.wake !== 'function') {
      throw new Error(result.message || '请先同步网页对话后再发送。');
    }
    if (gemini && (retry || unavailableChecks.has(result.status) || result.status === 'review_inputs') && messages.some(isPrompt)) {
      const inputs = pendingPrompts(agent, messages);
      const ids = extractMessageIds([...messages, ...inputs]);
      const guard = findParkedState(sid, ids, targetProvider, bindingChatUrl);
      if (guard.conflict) throw new Error(formatMismatchError(guard.conflict, targetProvider, bindingChatUrl));
      const parkedAt = Date.now();
      markParkedBatch(sid, ids.map(id => ({ id, provider: targetProvider, chatUrl: bindingChatUrl, auto: false, parkedAt,
        ...(inputs.some(m => m.id === id) ? { reviewRetry: true } : {}) })));
      // Only next-turn is visible/removable in DSH. Keep runtime context in
      // next-step, and preserve every human prompt with its original attachments.
      const context = messages.filter(m => !isPrompt(m) && !hasInboxId(agent.inbox.nextStep, m.id));
      if (context.length) agent.inbox.splice('next-step', 0, 0, context);
      const claimed = messages.filter(m => isPrompt(m) && !hasInboxId(agent.inbox.nextTurn, m.id));
      if (claimed.length) agent.inbox.splice('next-turn', 0, 0, claimed);
      showPendingPrompts(agent.inbox, new Set(ids));
      held.delete(sid);
      return false;
    }
    const tail = messages.at(-1);
    const tailId = validId(tail?.id);
    const existingStep = Array.isArray(agent.inbox?.nextStep) ? agent.inbox.nextStep : [];
    const seenBatchStep = new Set();
    const toPrependStep = messages.slice(0, -1).filter((m) => {
      const id = validId(m?.id);
      if (!id) return true;
      if (id === tailId || seenBatchStep.has(id) || hasInboxId(existingStep, id)) return false;
      seenBatchStep.add(id);
      return true;
    });
    const existingTurn = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn : [];
    const shouldPrependTail = !tailId || !hasInboxId(existingTurn, tailId);
    const isAuto = result.status === 'web_ahead';
    const parkedAt = Date.now();
    markParkedBatch(
      sid,
      messageIds.map((id) => ({ id, provider: targetProvider, chatUrl: bindingChatUrl, auto: isAuto, parkedAt })),
    );
    if (toPrependStep.length > 0) agent.inbox.splice('next-step', 0, 0, toPrependStep);
    if (shouldPrependTail) agent.inbox.splice('next-turn', 0, 0, [tail]);
    if (tailId) {
      held.set(sid, { agent, id: tailId, provider: targetProvider, chatUrl: bindingChatUrl, auto: isAuto, parkedAt, running: false });
    }
    return false;
  }

  function resume(sid, result, { manual = false, retryToken } = {}) {
    // Both idle imports and panel/background sync can encounter a stalled
    // tab after the original input was parked for an unrelated reason.
    protectWaitingInputs(sid, result);
    if (closed || !sid || !result?.ok || result.hasDraft || !['pulled', 'in_sync', 'dsh_ahead'].includes(result.status)) return;
    const review = retryQueue(sid);
    if (retryToken || review.retryQueueCount) {
      if (!manual || !retryToken || retryToken !== review.retryQueueToken) return false;
    }
    let waiting = held.get(sid);
    if (waiting) {
      if (!isHeldActive(sid, waiting) || !matchesHeldProvider(waiting, { strict: false })) {
        if (held.get(sid) === waiting) held.delete(sid);
        waiting = null;
      } else if ((!manual && !waiting.auto) || waiting.agent.status !== 'idle') {
        return;
      }
    }
    if (!waiting) {
      waiting = rehydrate(sid, { requireAuto: !manual, requireIdle: true });
    }
    if (!waiting || (!manual && !waiting.auto) || waiting.agent.status !== 'idle') return;
    if (isAlreadyWoken(sid, waiting.agent, waiting.id, waiting.provider, waiting.chatUrl, waiting.parkedAt)) {
      if (held.get(sid) === waiting) held.delete(sid);
      return;
    }
    // Keep parkedInputs until admit() actually accepts the message under the matching
    // target provider and binding; deleting held and recording woken first prevents
    // double-wake and re-entrancy clobber across reload/manual/auto retries.
    const gen = generationOf(sid);
    const wakeToken = {
      agent: waiting.agent,
      id: waiting.id,
      provider: waiting.provider,
      chatUrl: waiting.chatUrl,
      parkedAt: waiting.parkedAt ?? null,
      parkSeq: parkSeqOf(sid, waiting.id),
    };
    if (held.get(sid) === waiting) held.delete(sid);
    woken.set(sid, wakeToken);
    try {
      waiting.agent.wake();
      return true;
    } catch (error) {
      if (woken.get(sid) === wakeToken) woken.delete(sid);
      if (!closed && generationOf(sid) === gen && !held.has(sid) && isHeldActive(sid, waiting) && matchesHeldProvider(waiting, { strict: false })) {
        held.set(sid, waiting);
      }
      throw error;
    }
  }

  async function idle(agent) {
    const sid = agent?.id;
    if (!sid || closed) return;
    // A check during generation can mark a next-step input for review. Move
    // it only after the host has finished its active step and returned claims.
    if (agent.status === 'idle' && getAgent(sid) === agent) showReviewedInputs(sid, agent);
    let waiting = held.get(sid);
    if (waiting) {
      if (waiting.agent !== agent) {
        if (getAgent(sid) === waiting.agent) return;
        // Superseded agent instance: drop stale held entry so a resumed agent can rehydrate.
        held.delete(sid);
        waiting = null;
      } else if (!isHeldActive(sid, waiting) || !matchesHeldProvider(waiting, { strict: false })) {
        if (held.get(sid) === waiting) held.delete(sid);
        waiting = null;
      }
    }
    if (!waiting) {
      waiting = rehydrate(sid, { expectedAgent: agent, requireAuto: true, requireIdle: true });
      if (!waiting) return;
      held.set(sid, waiting);
    }
    if (!waiting.auto || waiting.running || waiting.agent !== agent || agent.status !== 'idle') return;
    const gen = generationOf(sid);
    waiting.running = true;
    try {
      const result = await adapter.syncSessionFromWeb(sid, { mode: 'pull' });
      if (!closed && held.get(sid) === waiting && generationOf(sid) === gen) resume(sid, result);
    } catch (error) { logger?.warn?.(`[gemini] ${sid}: ${error.message}`); }
    finally { waiting.running = false; }
  }
  const queued = (sid, binding = undefined) => {
    // A cancelled item retains its target guard in case the host retries it,
    // but it must not leave the UI showing a permanently queued request.
    const inbox = getAgent(sid)?.inbox;
    if (closed || !inbox) return false;
    const ids = new Set(parkedList(sid, binding).filter((entry) => !isSuppressedEntry(sid, entry)).map((entry) => entry.id));
    if (ids.size === 0) return false;
    return [inbox.nextTurn, inbox.nextStep].some(list => Array.isArray(list) && list.some(m => ids.has(m?.id)));
  };
  function detach(sid, agent) {
    if (!sid) return;
    const currentAgent = getAgent(sid);
    const waiting = held.get(sid);
    if (waiting && (!agent || waiting.agent === agent)) {
      held.delete(sid);
    }
    const lastWoken = woken.get(sid);
    if (lastWoken && (!agent || lastWoken.agent === agent)) {
      woken.delete(sid);
    }
    // Only invalidate in-flight checks when detaching the current agent (or when
    // none remains). A delayed agent/disposed for a replaced instance must not
    // abort the newer live agent's in-flight admit/idle. Keep parkSeqById intact
    // so any failed-clear suppression token stays valid across agent reopen.
    if (!agent || !currentAgent || currentAgent === agent) {
      bumpGeneration(sid);
    }
    // Keep durable parkedInputs (and any failed-clear suppressions) intact so a
    // resumed session still blocks cross-model sends and can rebuild held safely.
  }
  return {
    admit, idle, resume, queued, retryQueue, protectWaitingInputs, detach,
    clear: (sid) => {
      if (!sid) return;
      bumpGeneration(sid);
      held.delete(sid);
      woken.delete(sid);
      clearParked(sid);
    },
    dispose() {
      closed = true;
      held.clear();
      woken.clear();
      suppressedBySid.clear();
      generations.clear();
      parkSeqById.clear();
    },
  };
}

// Service only entered, active bindings. Polls never create tabs or launch Chrome.
export function startActiveSync({ listActive, isLive, sync, intervalMs = 15000 }) {
  let running = false;
  const abort = new AbortController();
  async function tick() {
    if (running || abort.signal.aborted) return;
    running = true;
    try {
      await Promise.allSettled(listActive().filter(isLive).map(sid => sync(sid, abort.signal)));
    } finally { running = false; }
  }
  const timer = setInterval(() => tick().catch(() => {}), intervalMs);
  timer.unref?.();
  return { tick, dispose() { clearInterval(timer); abort.abort(); } };
}
