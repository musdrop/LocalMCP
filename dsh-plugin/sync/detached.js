import { extractGeminiChatId } from '../chat-identity.js';
import { findDeliveryTurn, findRecoverableReply } from './delivery.js';
import { activityId, createInterruptionLog } from './interruption-log.js';
import { hashText, normalizeForHash } from './messages.js';

const TOOL_GRACE_MS = 5000;
const LONG_CALL_MS = 10 * 60_000;
const PREVIEW_LIMIT = 64000;

// This component owns no sender, tool executor, Agent or transcript writer.
// A user can opt into reading the live text. Only recover_reply can import it.
export function createDetachedMonitor({ store, readWeb, active, blocked, token, stableMs = 2000,
  hostTurnCancelled, recoveredLocation, warn }) {
  const sessions = new Map();
  const log = createInterruptionLog({ store, recoveredLocation, warn });
  let started = false;

  function pause(sid) {
    const s = sessions.get(sid);
    if (s) { s.receiving = false; s.preview = ''; }
  }

  function clear(sid) {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    clearTimeout(s.timer);
    s.controller?.abort();
    s.preview = '';
  }

  function eligible(sid, binding) {
    const p = binding?.pendingDelivery;
    return p?.id && p.acknowledged && p.userHash && !p.cancelled && !p.checkpoint
      && !binding.reviewedDelivery && extractGeminiChatId(binding.chatUrl) && !active(sid)
      && (p.stoppedWaiting || !hostTurnCancelled?.(sid, binding));
  }

  function current(s) {
    if (sessions.get(s.sid) !== s) return false;
    const b = store.get(s.sid);
    return eligible(s.sid, b) && s.token === token(s.sid, b) && activityId(s.sid, b) === s.log.id;
  }

  function schedule(s, delay) {
    if (!started || s.manualOnly || sessions.get(s.sid) !== s) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { void poll(s.sid).catch(() => {}); }, delay);
    s.timer.unref?.();
  }

  function ensure(sid, binding = store.get(sid)) {
    const previous = sessions.get(sid);
    if (!eligible(sid, binding)) { clear(sid); return; }
    const key = token(sid, binding);
    if (previous?.token === key) {
      if (!previous.running.size && log.expired(previous.log)) {
        log.prune(sid, binding);
        previous.log = log.load(sid, binding);
      }
      return previous;
    }
    clear(sid);
    const group = log.load(sid, binding);
    // Stop waiting disables all browser reads and logging. Keep only the
    // in-flight guard so an explicit recovery cannot race a real tool call.
    const s = { sid, token: key, log: group, phase: 'checking', receiving: false, preview: '',
      manualOnly: !!binding.pendingDelivery.stoppedWaiting,
      running: new Map(), unverified: new Set(), epoch: 0, toolAt: group.updatedAt,
      lastHash: '', candidate: '', changedAt: 0, lastProgress: Date.now() };
    sessions.set(sid, s);
    schedule(s, 100);
    return s;
  }

  function toolPhase(s) {
    if (s.running.size) {
      return Date.now() - s.lastProgress >= LONG_CALL_MS ? 'stalled' : 'working';
    }
    if (s.toolAt && Date.now() - s.toolAt < TOOL_GRACE_MS) return 'working';
  }

  function observe(s, p, page) {
    const turn = findDeliveryTurn(p, page);
    // A later web question can legitimately follow the original reply. It
    // must not contribute liveness, text or tool calls to the old question.
    if (page?.turns?.length) s.displaced = !turn || turn !== page.turns.at(-1) || !!turn.terminal;
    if (turn?.terminal === 'stopped') {
      // The web user stopped this exact response after the Host left. A
      // subsequent redraw without the stop marker must not revive it.
      const pending = store.get(s.sid)?.pendingDelivery;
      if (pending?.id === p.id) store.set(s.sid, { pendingDelivery: { ...pending, interrupted: true, cancelled: true } });
    }
    if (!turn || s.displaced || turn.recycledText) {
      s.phase = 'unknown';
      s.preview = s.candidate = s.lastHash = '';
      return;
    }
    const text = turn.assistantText || '';
    const normalized = normalizeForHash(text);
    const hash = hashText(normalized);
    const previous = s.lastHash;
    const changed = hash !== previous || (hash && page.activity !== s.activity);
    if (changed) s.lastProgress = Date.now();
    const continuous = previous && s.containerId === turn.containerId && (hash === previous
      || (normalized.length > s.lastLength && hashText(normalized.slice(0, s.lastLength)) === previous));
    s.lastHash = hash;
    s.lastLength = normalized.length;
    s.activity = page.activity;
    // Check the previous prefix without retaining text until the user opts in.
    if (s.receiving && continuous && hash && hash !== p.preToolTextHash) {
      s.preview = text.length > PREVIEW_LIMIT ? `…${text.slice(-PREVIEW_LIMIT)}` : text;
    } else s.preview = '';
    s.containerId = turn.containerId;
    const complete = !toolPhase(s) && findRecoverableReply(p, page);
    if (!complete) {
      s.candidate = '';
      s.phase = page.busy || turn.streaming || changed
        ? (Date.now() - s.lastProgress >= LONG_CALL_MS ? 'stalled' : 'working') : 'unknown';
      return;
    }
    const candidate = hashText(JSON.stringify([turn.containerId, text, page.activity]));
    if (s.candidate !== candidate) {
      s.candidate = candidate;
      s.changedAt = Date.now();
      s.phase = previous && changed ? 'working' : 'checking';
    } else if (Date.now() - s.changedAt >= stableMs) s.phase = 'ready';
  }

  async function poll(sid) {
    const binding = store.get(sid);
    const s = ensure(sid, binding);
    if (!s || s.manualOnly || s.controller) return;
    if (blocked(sid)) { schedule(s, 2000); return; }
    const epoch = s.epoch;
    const controller = s.controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    timeout.unref?.();
    try {
      const page = await readWeb(sid, binding, { mode: 'watch_reply', signal: controller.signal });
      controller.signal.throwIfAborted();
      if (current(s) && s.epoch === epoch) observe(s, binding.pendingDelivery, page);
    } catch {
      s.phase = 'unknown';
      s.candidate = s.preview = s.lastHash = '';
    } finally {
      clearTimeout(timeout);
      s.controller = null;
      if (current(s)) {
        const delay = s.phase === 'ready' ? 60_000 : s.phase === 'unknown' && !toolPhase(s) ? 15_000
          : s.receiving ? 1200 : 3000;
        schedule(s, delay);
      } else if (sessions.get(sid) === s) clear(sid);
    }
  }

  // Invocations without a per-delivery selector may come from another MCP
  // client. Only report their presence in memory, never their name or result.
  function tool(sid, { callId, name, startedAt, deliveryId, resultPromise, execResult, finishedAt }, echoed = false) {
    if (!/^localmcp_[0-9a-f]{12}$/.test(callId) || !Number.isFinite(startedAt)) return;
    const b = store.get(sid);
    const s = ensure(sid, b);
    if (!s || (deliveryId && deliveryId !== b.pendingDelivery.id)) return;
    const result = Promise.resolve(resultPromise || execResult);
    if (!deliveryId || !b.pendingDelivery.toolRoute || s.displaced) {
      if (s.unverified.has(callId)) return;
      s.epoch++;
      s.unverified.add(callId);
      const done = () => { s.unverified.delete(callId); schedule(s, 100); };
      result.then(done, done);
      schedule(s, 50);
      return;
    }
    if (s.running.has(callId) || s.log.calls.some(c => c.id === callId)) return;
    const call = { id: callId, name: log.nameOf(name), startedAt, status: 'running' };
    function touch() {
      s.epoch++;
      s.candidate = s.preview = '';
      s.phase = 'working';
      s.lastProgress = s.toolAt = Date.now();
      schedule(s, 100);
    }
    s.running.set(callId, call);
    touch();
    if (!s.manualOnly && !echoed) log.record(sid, s.log, call, s.lastHash);
    function finish(status) {
      if (!current(s) || !s.running.delete(callId)) return;
      call.durationMs = Math.max(0, (finishedAt ?? Date.now()) - startedAt);
      call.status = status;
      touch();
      if (!s.manualOnly && !echoed) log.record(sid, s.log);
    }
    result.then(r => finish(!r ? 'unknown' : r.isError ? 'failed' : 'success'), () => finish('failed')).catch(() => {});
  }

  function view(sid, binding) {
    const recoveredTools = log.list(sid, binding);
    const out = recoveredTools.length ? { recoveredTools } : {};
    const s = ensure(sid, binding);
    if (!s || s.manualOnly) return out;
    const running = s.running.size;
    out.detached = { phase: toolPhase(s) || s.phase, receiving: s.receiving, running,
      ...(running === 1 && { tool: s.running.values().next().value.name }),
      ...log.summary(s.log), unverified: s.unverified.size };
    return out;
  }

  function details(sid, { id, syncToken }) {
    const binding = store.get(sid);
    if (!binding || !!id === !!syncToken) return { ok: false };
    if (id) return log.read(sid, binding, id);
    const s = ensure(sid, binding);
    if (!s || s.manualOnly || s.token !== syncToken) return { ok: false };
    return { ...log.details(s.log, s.running), phase: toolPhase(s) || s.phase, receiving: s.receiving, unverified: s.unverified.size,
      ...(s.receiving && s.preview && { replyText: s.preview }) };
  }

  function receive(sid, mode, syncToken) {
    const s = ensure(sid);
    if (!s || s.manualOnly || s.token !== syncToken || !['resume_reply', 'pause_reply'].includes(mode)) {
      return { ok: false, status: 'stale_confirmation' };
    }
    if (mode === 'pause_reply') pause(sid);
    else {
      s.receiving = true;
      // The ready state can be a minute old. Re-read before presenting it.
      if (s.phase === 'ready' && !s.preview) s.phase = 'checking';
      schedule(s, 0);
    }
    return { ok: true, status: s.receiving ? 'reply_receiving' : 'reply_paused' };
  }

  function recoveryGuard(sid, binding) {
    const s = ensure(sid, binding);
    const epoch = s?.epoch;
    return () => !!s && current(s) && s.epoch === epoch && !s.unverified.size && !toolPhase(s);
  }
  function archive(sid, binding, messageId) {
    return log.archive(sid, binding, messageId, sessions.get(sid)?.log);
  }
  function stop() {
    started = false;
    for (const sid of sessions.keys()) clear(sid);
  }
  function start() {
    started = true;
    for (const b of store.list()) {
      log.prune(b.sessionId, b);
      if (b.pendingDelivery) {
        const s = ensure(b.sessionId);
        if (s && !s.timer && !s.controller) schedule(s, 100);
      }
    }
    return stop;
  }
  return { start, stop, clear, pause, ensure, poll, view, details, receive, tool, recoveryGuard, archive };
}
