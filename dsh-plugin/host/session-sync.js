import { createAdmissionGate, startActiveSync } from './admission.js';
import { syncPolicy } from '../sync/policy.js';

const retryQueueWarning = '队列中还有等待确认的消息。请先在输入框上方发送或移除这些消息，再更换网页对话。';
const stale = message => ({ ok: false, status: 'stale_confirmation', message });

// All user-facing and automatic sync requests pass through the same queue
// checks. The coordinator serializes web reads and commits under its own lock.
export function createSessionSync({ adapter, runtime, writer, modelChecks, getAgent, clearStepActive, logger }) {
  const { bindingStore } = adapter;
  const gate = createAdmissionGate({ bindingStore, adapter, getAgent, logger });
  const scheduled = new Map();
  const abort = new AbortController();

  function canRebind(sid, binding = bindingStore.get(sid)) {
    if (!binding?.parkedInputs?.some(p => p?.reviewRetry)) return true;
    return getAgent(sid)?.status === 'idle' && !gate.retryQueue(sid, binding).retryQueueCount;
  }

  function clearLocal(sid) {
    clearTimeout(scheduled.get(sid)?.timer);
    scheduled.delete(sid);
    clearStepActive(sid);
    modelChecks.clear(sid);
    writer.clearSession(sid);
  }

  // Called synchronously once the adapter has committed deletion, including
  // rebind_fresh. The still-live host may reuse this ID during CDP teardown.
  function bindingRemoved(sid) {
    clearLocal(sid);
    gate.clear(sid);
    runtime.forgetSession(sid);
  }

  function detach(agent) {
    const sid = agent?.id;
    if (!sid) return;
    gate.detach(sid, agent);
    const live = getAgent(sid);
    if (live && live !== agent) return;
    clearLocal(sid);
    runtime.handleAgentDisposed(agent);
    adapter.clearSyncState(sid, { keepMonitor: true });
    adapter.disposeActiveTurn(sid).catch(() => {});
  }

  async function unbind(sid, { deleted = false } = {}) {
    if (!sid) return false;
    if (!deleted && !canRebind(sid)) throw new Error(retryQueueWarning);
    const removed = adapter.removeBinding(sid);
    await adapter.disposeActiveTurn(sid).catch(() => {});
    return removed;
  }

  async function synchronize(sid, options) {
    const { mode, retryToken } = options;
    const policy = syncPolicy(mode);
    const current = gate.track(sid);
    if (policy?.rebind) {
      if (!canRebind(sid)) return stale(retryQueueWarning);
      return adapter.syncSessionFromWeb(sid, { ...options, canRebind: (id, binding) => current() && canRebind(id, binding) });
    }
    if (mode === 'pull' && !retryToken && gate.queued(sid)) {
      gate.protectWaitingInputs(sid, { status: adapter.getSyncState(sid).syncStatus });
    }
    const result = await adapter.syncSessionFromWeb(sid, options);
    if (result.status === 'delivery_cleared' || mode === 'recover_reply') return result;
    if (!current()) return stale('会话状态已变化，请重新核对。');
    const resumed = gate.resume(sid, result, { manual: mode !== 'auto_pull', retryToken });
    if (!retryToken || !result.ok || resumed) return result;
    return result.hasDraft ? { ...result, ok: false, status: 'draft' } : stale('队列或会话状态已变化，未发送。请重新核对。');
  }

  async function panelAction(sid, mode, { syncToken, waitId } = {}) {
    switch (mode) {
      case 'resume_reply': case 'pause_reply':
        return getAgent(sid) ? adapter.receiveReply(sid, mode, syncToken) : stale();
      case 'resume_input':
        return waitId && gate.retryQueue(sid).retryQueueToken === waitId
          ? synchronize(sid, { mode: 'pull', retryToken: waitId }) : stale('队列已变化，未发送。请重新核对。');
      case 'stop_waiting': return adapter.stopWaiting(sid, waitId);
      case 'arm_followup': case 'disarm_followup': case 'discard_followup':
        return adapter.updateFollowup(sid, waitId, mode);
    }
    const policy = syncPolicy(mode);
    if (!policy?.public) throw new Error('无效的同步操作。');
    return synchronize(sid, { mode, syncToken: policy.confirm ? (syncToken || '') : undefined });
  }

  const isLive = sid => !!getAgent(sid) && !writer.isSessionTurnOpen(sid) && !!bindingStore.get(sid)?.chatUrl;
  const pull = (sid, signal) => synchronize(sid, { mode: 'auto_pull', signal });
  function start() {
    const poller = startActiveSync({ isLive, sync: pull,
      listActive: () => runtime.buildBridgeState().exposedSessions.map(s => s.sessionId) });
    return () => {
      abort.abort();
      poller.dispose();
      gate.dispose();
      for (const entry of scheduled.values()) clearTimeout(entry.timer);
      scheduled.clear();
    };
  }

  // Check once on entry, without waiting for the next regular poll. Never
  // let a delayed timer follow a replacement binding into another chat.
  function scheduleAutoPull(sid, delayMs = 1500) {
    const now = Date.now();
    const pending = scheduled.get(sid);
    if (!sid || abort.signal.aborted || pending?.timer || (pending && now - pending.at < 5000) || adapter.hasActiveTurn(sid)) return;
    const chatUrl = bindingStore.get(sid)?.chatUrl;
    if (!chatUrl) return;
    const entry = { at: now, timer: setTimeout(async () => {
      entry.timer = null;
      try {
        if (scheduled.get(sid) !== entry || !isLive(sid) || bindingStore.get(sid)?.chatUrl !== chatUrl) return;
        const result = await pull(sid, abort.signal);
        if (result.pulledCount > 0 && scheduled.get(sid) === entry) {
          runtime.refreshPool();
          logger?.info?.(`[gemini] Auto-pulled ${result.pulledCount} web turn(s) for session ${sid}.`);
        }
      } catch { /* quiet background sync */ }
    }, delayMs) };
    entry.timer.unref?.();
    scheduled.set(sid, entry);
  }
  return { gate, start, scheduleAutoPull, synchronize, panelAction, unbind, bindingRemoved, detach };
}
