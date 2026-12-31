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

  // Older journals used the same interrupted flag for cancellation and a
  // failed AgentLoop step. Only the original Host turn can disambiguate it.
  function canRecoverInterrupted(sid, { chatUrl, pendingDelivery: pending }) {
    const session = live(sid);
    const boundary = boundaryOf(session);
    if (!pending || !session?.eventAt || !session.snapshotEvents
      || boundary?.lastStepBoundary?.kind !== 'end' || boundary.openTurnStartSeq != null) return false;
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

  async function appendRecoveredReply(sid, assistantText, { chatUrl, deliveryId, userMessageId, signal }) {
    const session = live(sid);
    const boundary = boundaryOf(session);
    const token = {};
    const matchesDelivery = () => {
      const binding = geminiBindingStore?.get(sid);
      const pending = binding?.pendingDelivery;
      return !disposed && session && session === live(sid) && chatUrl && binding?.chatUrl === chatUrl
        && deliveryId && pending?.id === deliveryId && pending.userMessageId === userMessageId;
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
    getDshConversationTurns, isSessionTurnOpen, appendWebTurnsToDshSession, appendRecoveredReply, canRecoverInterrupted,
    isImporting: agent => writes.get(agent.id)?.agent === agent,
    clearSession: sid => writes.delete(sid),
    dispose() { disposed = true; writes.clear(); },
  };
}
