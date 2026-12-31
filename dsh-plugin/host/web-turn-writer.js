// Host boundary: no CDP, no model calls. Only write closed, ordered exchanges.
import { randomUUID } from 'node:crypto';
import { collectDshConversationTurns, collectSyncableMessages, GEMINI_CDP_PROVIDER_ID, hashText } from '../sync/envelope.js';
import { runImportTurn } from './import-turn.js';

function identify(turn, chatUrl, index) {
  const key = hashText(JSON.stringify([chatUrl, turn.containerId || '', turn.webTurnIdx ?? index,
    turn.userText, turn.assistantText]));
  return { ...turn, userMessageId: `websync_u_${key}`, assistantMessageIds: [`websync_a_${key}`] };
}

function recoveredMessageId(chatUrl, deliveryId) {
  return `websync_a_${hashText(JSON.stringify([chatUrl, deliveryId]))}`;
}

const isSeq = value => Number.isSafeInteger(value) && value >= 0;
const isPositiveTurn = value => Number.isSafeInteger(value) && value > 0;
const eventMatchesSeq = (event, seq) => Boolean(event) && (event.seq === undefined || event.seq === seq);
const isAbnormalTurnEnd = reason => reason?.kind === 'interrupted'
  || (reason?.kind === 'error' && Boolean(reason.error && typeof reason.error === 'object'));
const isActiveCancelReason = reason => reason?.kind === 'aborted'
  && ['user', 'parent', 'hook'].includes(reason.reason?.kind);
const hasOwnHostTurn = pending => Object.hasOwn(pending, 'hostTurn') && pending.hostTurn !== undefined;
const hasNonEmptyText = content => Array.isArray(content)
  && content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '');
const isStructuralTurnEvent = type => type.startsWith('step/') || type.startsWith('turn/')
  || type.startsWith('tool/') || type.startsWith('assistant/') || type.startsWith('llm/retry')
  || type === 'user/message' || type === 'system/message' || type === 'developer/message';

function readHostTurn(value) {
  if (!value || typeof value !== 'object') return null;
  const { turn, startSeq } = value;
  return isPositiveTurn(turn) && isSeq(startSeq) ? { turn, startSeq } : null;
}

function inspectHostTurn(session, { hostTurn, userMessageId }) {
  const binding = readHostTurn(hostTurn);
  if (!binding || !userMessageId || typeof session?.eventAt !== 'function') return null;
  const start = session.eventAt(binding.startSeq);
  if (start?.type !== 'turn/start' || start.data?.turn !== binding.turn
    || !eventMatchesSeq(start, binding.startSeq)) return null;
  const limit = isSeq(session.seq) ? session.seq : Infinity;
  let sawUser = false;
  for (let i = binding.startSeq + 1; i < limit; i++) {
    const event = session.eventAt(i);
    if (!event || !eventMatchesSeq(event, i)) return null;
    if (event.type === 'turn/start') return null;
    if (event.type === 'turn/end') {
      if (!sawUser || event.data?.turn !== binding.turn) return null;
      return { ...binding, end: event, endSeq: i };
    }
    if (event.type === 'user/message' && event.data?.id === userMessageId) sawUser = true;
  }
  return null;
}

function isRecoveredAssistantEvent(event, turn, assistantMessageId) {
  if (event?.type !== 'assistant/message' || event.data?.turn !== turn || event.data?.step !== 1) return false;
  if (event.data.interrupted === true) return false;
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false;
  const message = event.data.message;
  return message?.id === assistantMessageId && message.role === 'assistant'
    && message.source?.kind === 'model' && message.source?.provider === GEMINI_CDP_PROVIDER_ID
    && message.source?.model === 'gemini-web-sync' && hasNonEmptyText(message.content);
}

function readRecoveredLocation(value) {
  if (!value || typeof value !== 'object') return null;
  const { turn, seq } = value;
  return isPositiveTurn(turn) && isSeq(seq) ? { turn, seq } : null;
}

// O(1) verification around an archived { turn, seq } hint using eventAt().
function verifyRecoveredAt(session, assistantMessageId, location) {
  const hint = readRecoveredLocation(location);
  if (!hint || typeof assistantMessageId !== 'string' || !assistantMessageId.startsWith('websync_a_')
    || typeof session?.eventAt !== 'function') return null;
  const limit = isSeq(session.seq) ? session.seq : Infinity;
  if (hint.seq < 2 || hint.seq + 2 >= limit) return null;
  const msg = session.eventAt(hint.seq);
  const stepStart = session.eventAt(hint.seq - 1);
  const stepEnd = session.eventAt(hint.seq + 1);
  if (!eventMatchesSeq(msg, hint.seq) || !isRecoveredAssistantEvent(msg, hint.turn, assistantMessageId)) return null;
  if (!eventMatchesSeq(stepStart, hint.seq - 1) || stepStart.type !== 'step/start'
    || stepStart.data?.turn !== hint.turn || stepStart.data?.step !== 1) return null;
  if (!eventMatchesSeq(stepEnd, hint.seq + 1) || stepEnd.type !== 'step/end'
    || stepEnd.data?.turn !== hint.turn || stepEnd.data?.step !== 1) return null;
  let turnStartSeq = null;
  for (let i = hint.seq - 2; i >= 0; i--) {
    const event = session.eventAt(i);
    if (!event || !eventMatchesSeq(event, i)) return null;
    if (event.type === 'turn/start') {
      if (event.data?.turn !== hint.turn) return null;
      turnStartSeq = i;
      break;
    }
    if (isStructuralTurnEvent(event.type)) return null;
  }
  if (turnStartSeq === null) return null;
  let endSeq = null;
  for (let i = hint.seq + 2; i < limit; i++) {
    const event = session.eventAt(i);
    if (!event || !eventMatchesSeq(event, i)) return null;
    if (event.type === 'turn/end') {
      if (event.data?.turn !== hint.turn || event.data?.reason?.kind !== 'completed') return null;
      endSeq = i;
      break;
    }
    if (isStructuralTurnEvent(event.type)) return null;
  }
  if (endSeq === null) return null;
  return { turn: hint.turn, turnStartSeq, msgSeq: hint.seq, stepEndSeq: hint.seq + 1, endSeq };
}

function findRecoveredTurn(session, assistantMessageId) {
  if (!session || typeof assistantMessageId !== 'string' || !assistantMessageId.startsWith('websync_a_')
    || typeof session.eventAt !== 'function' || !isSeq(session.seq)) return null;
  let location = null;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq);
    if (!eventMatchesSeq(event, seq)) return null;
    if (event.type !== 'assistant/message' || event.data?.message?.id !== assistantMessageId) continue;
    if (location) return null;
    location = { turn: event.data.turn, seq };
  }
  return verifyRecoveredAt(session, assistantMessageId, location);
}

// One atomic batch, one host-owned turn, one closed step per exchange. A new
// Session needs the same protected empty system head as DSH's first step.
function buildSteps(turns, turn, empty) {
  return turns.flatMap((t, i) => {
    const position = { turn, step: i + 1 };
    const text = value => [{ type: 'text', text: value }];
    return [
      ['step/start', position],
      ...(empty && !i ? [['system/message', { ...position, message: {
        id: randomUUID(), role: 'system', source: { kind: 'system-prompt', sections: [] }, content: [],
      } }, { surfaceOp: 'append' }]] : []),
      ...(t.userMessageId ? [['user/message', { id: t.userMessageId, role: 'user', source: { kind: 'user' }, content: text(t.userText) }, { surfaceOp: 'append' }]] : []),
      ['assistant/message', { ...position, message: {
        id: t.assistantMessageIds[0], role: 'assistant',
        source: { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'gemini-web-sync' },
        content: text(t.assistantText),
      }, stream: [] }, { surfaceOp: 'append' }],
      ['step/end', position],
    ];
  });
}

export function createWebTurnWriter(ctx, { geminiBindingStore, activeAgentSteps = new Map(), hasActiveTurn = () => false } = {}) {
  const writes = new Map();
  let disposed = false;
  const sessions = () => ctx.get?.('sessions') || ctx.sessions;
  const live = sid => sessions()?.get(sid) || ctx.agents?.get(sid)?.session;
  const getDshConversationTurns = sid => collectDshConversationTurns(live(sid)?.deriveMessages() || []);
  function boundaryOf(session) {
    try { return session && ctx.agents.turnBoundaryOf(session); } catch { return null; }
  }
  function isSessionTurnOpen(sid, boundary = boundaryOf(live(sid))) {
    return !boundary || boundary.openTurnStartSeq != null || boundary.lastStepBoundary?.kind === 'start'
      || activeAgentSteps.has(sid) || hasActiveTurn(sid) || ctx.agents?.get(sid)?.status === 'running';
  }

  function captureHostTurn(sid) {
    if (disposed) return undefined;
    const session = live(sid);
    const boundary = boundaryOf(session);
    const turn = boundary?.lastTurn;
    const startSeq = boundary?.openTurnStartSeq;
    if (!isPositiveTurn(turn) || !isSeq(startSeq)) return undefined;
    if (typeof session?.eventAt === 'function') {
      const start = session.eventAt(startSeq);
      if (start?.type !== 'turn/start' || start.data?.turn !== turn || !eventMatchesSeq(start, startSeq)) {
        return undefined;
      }
    }
    return { turn, startSeq };
  }

  function hostTurnCancelled(sid, { pendingDelivery: pending } = {}) {
    if (disposed || !pending || !hasOwnHostTurn(pending)) return false;
    const session = live(sid);
    return isActiveCancelReason(inspectHostTurn(session, pending)?.end.data?.reason);
  }

  // Matches DSH conversation.chat.turnTail's owner { turn, seq } where seq is
  // the closing assistant/message event seq for a completed recovery import turn.
  // Passing an archived { turn, seq } enables O(1) verification via eventAt().
  function recoveredLocation(sid, assistantMessageId, location) {
    if (disposed) return undefined;
    const session = live(sid);
    const match = location === undefined
      ? findRecoveredTurn(session, assistantMessageId)
      : verifyRecoveredAt(session, assistantMessageId, location);
    return match ? { turn: match.turn, seq: match.msgSeq } : undefined;
  }

  // Older journals used the same interrupted flag for cancellation and a
  // failed AgentLoop step. Only the original Host turn can disambiguate it.
  function canRecoverInterrupted(sid, { chatUrl, pendingDelivery: pending } = {}) {
    const session = live(sid);
    const boundary = boundaryOf(session);
    if (!pending || !session?.eventAt || !session.snapshotEvents
      || boundary?.openTurnStartSeq != null) return false;
    if (hasOwnHostTurn(pending)) {
      const inspected = inspectHostTurn(session, pending);
      if (!inspected || !isAbnormalTurnEnd(inspected.end.data?.reason)) return false;
      if (boundary.lastTurn === inspected.turn) {
        return boundary.lastStepBoundary?.kind === 'end'
          && boundary.lastStepBoundary.seq > inspected.startSeq
          && boundary.lastStepBoundary.seq < inspected.endSeq;
      }
      // Allow retrying a failed flush after this exact recovery turn was appended.
      const recovered = chatUrl && pending.id
        ? findRecoveredTurn(session, recoveredMessageId(chatUrl, pending.id))
        : null;
      if (!recovered || boundary.lastTurn !== recovered.turn || recovered.turn !== inspected.turn + 1
        || boundary.lastStepBoundary?.kind !== 'end'
        || boundary.lastStepBoundary.seq !== recovered.stepEndSeq) return false;
      for (let i = inspected.endSeq + 1; i < recovered.turnStartSeq; i++) {
        const event = session.eventAt(i);
        if (!event || !eventMatchesSeq(event, i) || isStructuralTurnEvent(event.type)) return false;
      }
      return true;
    }
    if (boundary?.lastStepBoundary?.kind !== 'end') return false;
    const { seq } = boundary.lastStepBoundary;
    const last = session.eventAt(seq - 1);
    // A previous import may already have appended the answer before a failed flush.
    if (last?.type === 'assistant/message' && last.data.message.id === recoveredMessageId(chatUrl, pending.id)) return true;
    const end = session.snapshotEvents(seq).find(e => e.type === 'turn/end' && e.data.turn === boundary.lastTurn);
    const reason = end?.data.reason;
    if (reason?.kind !== 'error' || reason.error?.code !== 'UNSUPPORTED_REASONING_EFFORT') return false;
    let echo = false;
    for (let i = seq - 1; i >= 0; i--) {
      const event = session.eventAt(i);
      if (!event || event.type === 'turn/start') break;
      if (event.type === 'tool/result' && event.data.turn === boundary.lastTurn
        && event.data.message.toolCallId?.startsWith('lmcp_echo_')) echo = true;
      if (event.type === 'user/message' && event.data.id === pending.userMessageId) return echo;
    }
    return false;
  }

  async function write(sid, session, token, batch, { valid, chatUrl, signal }) {
    const agent = ctx.agents.get(sid);
    if (!agent || agent.session !== session || agent.status !== 'idle') throw new Error('请在已打开且空闲的 DSH 会话中同步。');
    if (typeof sessions()?.flush !== 'function') throw new Error('当前 DSH 无法确认历史写入，已暂停同步。');
    const generation = session.surface?.contentGeneration;
    const count = session.surface?.nodes?.length;
    const current = () => !disposed && ctx.agents.get(sid) === agent && live(sid) === session;
    const check = () => {
      signal?.throwIfAborted();
      if (writes.get(sid) !== token || !current() || !valid()) throw new Error('写入期间会话或绑定已改变。');
    };
    let resume;
    if (batch.length) {
      token.agent = agent;
      try {
        resume = await runImportTurn(agent, boundaryOf, turn => {
          check();
          if (activeAgentSteps.has(sid) || hasActiveTurn(sid)
              || session.surface.contentGeneration !== generation || session.surface.nodes.length !== count) {
            throw new Error('导入期间会话历史发生变化，未写入网页记录。');
          }
          session.append(buildSteps(batch, turn, count === 0));
        });
      } finally {
        delete token.agent;
      }
    }
    await sessions().flush(session);
    check();
    if (resume) return () => {
      // The ledger now owns the delivery, so check the binding, not the
      // (already cleared) pending delivery. A new prompt still goes via admit.
      try {
        if (!signal?.aborted && current() && geminiBindingStore?.get(sid)?.chatUrl === chatUrl) resume();
      } catch (error) {
        ctx.logger?.warn?.(`[gemini] ${sid} 同步已完成，未能唤醒新输入。${error.message}`);
      }
    };
  }

  async function appendRecoveredReply(sid, assistantText, { chatUrl, deliveryId, userMessageId, signal, isCurrent } = {}) {
    const session = live(sid);
    const boundary = boundaryOf(session);
    const token = {};
    const matchesDelivery = () => {
      const binding = geminiBindingStore?.get(sid);
      const pending = binding?.pendingDelivery;
      return !disposed && session && session === live(sid) && chatUrl && binding?.chatUrl === chatUrl
        && deliveryId && pending?.id === deliveryId && pending.userMessageId === userMessageId
        && (isCurrent === undefined || (typeof isCurrent === 'function' && isCurrent() === true));
    };
    if (!matchesDelivery() || !userMessageId || !assistantText?.trim()) throw new Error('原提问或绑定已改变。');
    if (writes.has(sid) || isSessionTurnOpen(sid, boundary)) return { skippedBusy: true };
    writes.set(sid, token);
    try {
      signal?.throwIfAborted();
      const messages = session.deriveMessages();
      const tail = collectDshConversationTurns(messages, { includeIncomplete: true }).at(-1);
      if (tail?.userMessageId !== userMessageId) return { previewOnly: true };
      const assistantMessageId = recoveredMessageId(chatUrl, deliveryId);
      const saved = messages.some(m => m.id === assistantMessageId);
      if (saved) {
        if (tail.assistantMessageIds.length !== 1 || tail.assistantMessageIds[0] !== assistantMessageId
          || tail.assistantText !== assistantText.trim()) return { previewOnly: true };
      } else if (!tail.incomplete) return { previewOnly: true };
      const batch = saved ? [] : [{ assistantMessageIds: [assistantMessageId], assistantText }];
      const resumeInput = await write(sid, session, token, batch, { valid: matchesDelivery, chatUrl, signal });
      const current = session.deriveMessages();
      const turns = collectDshConversationTurns(current, { includeIncomplete: true });
      const last = turns.at(-1);
      if (last?.userMessageId !== userMessageId || last.assistantMessageIds.at(-1) !== assistantMessageId
        || last.assistantText !== assistantText.trim()) throw new Error('无法确认已找回的回复。');
      return { assistantMessageId, nextDshTurnCount: turns.length, syncedCount: collectSyncableMessages(current).length, resumeInput };
    } finally {
      if (writes.get(sid) === token) writes.delete(sid);
    }
  }

  async function appendWebTurnsToDshSession(sid, batch, { chatUrl, signal } = {}) {
    if (!Array.isArray(batch) || batch.some(t => !t?.userText?.trim() || !t?.assistantText?.trim())) {
      throw new Error('网页问答不完整，未写入任何消息。');
    }
    const session = live(sid);
    const boundary = boundaryOf(session);
    const matchesBinding = () => !chatUrl || geminiBindingStore?.get(sid)?.chatUrl === chatUrl;
    if (disposed || !session || !matchesBinding()) throw new Error('会话或绑定已改变。');
    if (writes.has(sid) || isSessionTurnOpen(sid, boundary)) return { skippedBusy: true, appendedCount: 0 };
    const token = {};
    writes.set(sid, token);
    try {
      signal?.throwIfAborted();
      const turns = batch.map((t, i) => identify(t, chatUrl, i));
      const seen = new Set(session.deriveMessages().map(m => m.id));
      const fresh = [];
      for (const t of turns) {
        const user = seen.has(t.userMessageId);
        const assistant = seen.has(t.assistantMessageIds[0]);
        if (user !== assistant || (user && fresh.length)) throw new Error('检测到不连续的历史导入记录。');
        if (!user) fresh.push(t);
      }
      // A failed flush must not cause a second append on the next reconciliation.
      const resumeInput = await write(sid, session, token, fresh, { valid: matchesBinding, chatUrl, signal });
      const nextDshTurnCount = getDshConversationTurns(sid).length;
      return { appendedCount: fresh.length, confirmedCount: turns.length, turns, nextDshTurnCount, resumeInput };
    } finally {
      if (writes.get(sid) === token) writes.delete(sid);
    }
  }
  return {
    getDshConversationTurns, isSessionTurnOpen, appendWebTurnsToDshSession, appendRecoveredReply,
    canRecoverInterrupted, captureHostTurn, hostTurnCancelled, recoveredLocation,
    isImporting: agent => writes.get(agent.id)?.agent === agent,
    clearSession: sid => writes.delete(sid),
    dispose() { disposed = true; writes.clear(); },
  };
}
