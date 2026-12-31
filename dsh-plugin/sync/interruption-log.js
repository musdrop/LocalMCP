import { hashText } from './messages.js';

// No arguments, descriptions, output, exceptions or page text cross this
// boundary. A real bridge invocation has one id, independent of its echo id.
const MAX_DELIVERIES = 12;
const MAX_CALLS = 200;
const MAX_AGE = 30 * 86400_000;
const nameOf = name => typeof name === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(name) ? name : 'tool';
export const activityId = (sid, binding) => hashText(JSON.stringify([sid, binding.chatUrl, binding.pendingDelivery.id]));

function groups(binding) {
  if (!Array.isArray(binding?.toolActivity) || !binding.toolActivity.length) return [];
  const chat = hashText(binding.chatUrl);
  return binding.toolActivity.filter(g => g?.updatedAt > Date.now() - MAX_AGE
    && g.chat === chat && Array.isArray(g.calls)).slice(-MAX_DELIVERIES);
}

function publicCall(call, running) {
  const status = call.status === 'running' && running?.has(call.id) ? 'running'
    : ['success', 'failed'].includes(call.status) ? call.status : 'unknown';
  return { id: call.id, name: nameOf(call.name), status, startedAt: call.startedAt,
    ...(Number.isFinite(call.durationMs) && { durationMs: call.durationMs }) };
}

function summary(group) {
  return { count: group.calls.length + (group.truncated || 0),
    failed: group.calls.filter(c => c.status === 'failed').length + (group.droppedFailures || 0) };
}

export function createInterruptionLog({ store, recoveredLocation, warn }) {
  function save(sid, patch) {
    try { store.set(sid, patch); }
    catch { warn?.('中断期间的工具记录未能保存到本机。'); }
  }

  function prune(sid, binding) {
    if (!binding?.toolActivity?.length) return;
    const keep = groups(binding);
    if (keep.length !== binding.toolActivity.length) save(sid, { toolActivity: keep.length ? keep : undefined });
  }

  function load(sid, binding) {
    const id = activityId(sid, binding);
    const saved = groups(binding).find(g => g.id === id);
    // A promise that belonged to an earlier plugin instance cannot be
    // observed any more. Never infer success or keep it running forever.
    return { id, chat: hashText(binding.chatUrl), updatedAt: saved?.updatedAt || 0,
      truncated: saved?.truncated || 0, droppedFailures: saved?.droppedFailures || 0,
      calls: (saved?.calls || []).map(c => publicCall(c)) };
  }

  function record(sid, group, call, beforeToolHash) {
    const binding = store.get(sid);
    const pending = binding?.pendingDelivery;
    if (!pending || pending.cancelled || pending.checkpoint || activityId(sid, binding) !== group.id) return;
    if (call && !group.calls.some(c => c.id === call.id)) {
      group.calls.push(call);
      if (group.calls.length > MAX_CALLS) {
        const i = group.calls.findIndex(c => c.status !== 'running');
        const [old] = group.calls.splice(i < 0 ? 0 : i, 1);
        group.truncated++;
        if (old.status === 'failed') group.droppedFailures++;
      }
    }
    group.updatedAt = Date.now();
    const rest = groups(binding).filter(g => g.id !== group.id && g.assistantMessageId);
    save(sid, { toolActivity: [...rest, group].slice(-MAX_DELIVERIES),
      ...(beforeToolHash && { pendingDelivery: { ...pending, preToolTextHash: beforeToolHash } }) });
  }

  // Include the association in the very same atomic commit that clears the
  // delivery fence. A preview or failed flush must never move this record.
  function archive(sid, binding, assistantMessageId, group) {
    if (!group?.calls.length || activityId(sid, binding) !== group.id) return;
    const location = recoveredLocation?.(sid, assistantMessageId);
    if (!location) return;
    return [...groups(binding).filter(g => g.id !== group.id && g.assistantMessageId),
      { ...group, ...location, assistantMessageId, updatedAt: Date.now() }].slice(-MAX_DELIVERIES);
  }

  const history = (sid, binding) => groups(binding).filter(g => g.assistantMessageId
    && recoveredLocation?.(sid, g.assistantMessageId, { turn: g.turn, seq: g.seq })?.seq === g.seq);
  function list(sid, binding) {
    return history(sid, binding).map(g => ({ id: g.id, seq: g.seq, turn: g.turn,
      assistantMessageId: g.assistantMessageId, ...summary(g) }));
  }
  function details(group, running) {
    if (!group) return { ok: false };
    return { ok: true, calls: group.calls.map(c => publicCall(c, running)).sort((a, b) => a.startedAt - b.startedAt),
      truncated: group.truncated || 0 };
  }
  return { load, record, archive, list, summary, details, prune, nameOf,
    expired: group => !!group.updatedAt && group.updatedAt <= Date.now() - MAX_AGE,
    read: (sid, binding, id) => details(history(sid, binding).find(g => g.id === id)) };
}
