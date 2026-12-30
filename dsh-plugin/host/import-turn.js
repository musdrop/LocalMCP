import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Only this empty, non-human control message goes through the inbox. Web text
// must never be a pending prompt (including after an interrupted import).
const source = 'localmcp-web-import';
const isTicket = m => m?.source?.kind === source && typeof m.id === 'string' && m.id.startsWith('websync_import_')
  && m.role === 'user' && Array.isArray(m.content) && m.content.length === 0;

export function clearInterruptedImports(agent) {
  const inbox = agent?.inbox;
  if (typeof inbox?.remove !== 'function') return;
  for (const item of [...(inbox.nextTurn || []), ...(inbox.nextStep || [])]) {
    if (isTicket(item)) inbox.remove(item.id);
  }
}

// A running driver normally drains new follow-ups and steering itself, but
// an empty first step stops it. Preserve that wake only for fresh human input.
// Existing parked prompts belong to the admission gate, including on recovery.
function captureNewInput(agent, selection, old) {
  const { inbox } = agent;
  const next = () => [...inbox.nextStep, ...inbox.nextTurn.slice(0, 1)];
  const batch = next();
  const users = batch.filter(m => m.source?.kind === 'user');
  if (!users.length || users.some(m => !m.id || old.has(m.id)) || old.has(inbox.nextTurn[0]?.id)) return;
  return () => {
    if (agent.status === 'idle' && isDeepStrictEqual(selection, agent.model.current())
        && isDeepStrictEqual(batch, next())) agent.wake();
  };
}

// AgentLoop owns turn/start and turn/end. An empty first pre-step closes the
// turn without preparing a model request or draining another queued prompt.
// Scope the interceptor to this Agent until its own turn settles, even if the
// plugin is unloaded during prompt assembly.
export async function runImportTurn(agent, boundaryOf, commit) {
  const { session, inbox, ctx } = agent;
  if ([ctx?.on, agent.runMaintenance, agent.wake, agent.model?.current, inbox?.prepend, inbox?.remove,
    inbox?.splice, session.readEvents, session.append].some(fn => typeof fn !== 'function')
      || !Array.isArray(inbox.nextTurn) || !Array.isArray(inbox.nextStep) || !session.surface?.nodes
      || !Number.isSafeInteger(session.surface.contentGeneration)) {
    throw new Error('当前 DSH 无法安全导入网页记录，已暂停写入。');
  }
  const selection = agent.model.current();
  if (!selection) throw new Error('请先为当前 DSH 会话选择模型再同步。');
  const existing = new Set([...inbox.nextStep, ...inbox.nextTurn].map(m => m.id));
  const ticket = { id: `websync_import_${randomUUID()}`, role: 'user', source: { kind: source }, content: [] };
  const ours = m => m?.id === ticket.id && isTicket(m);
  const removeTicket = () => {
    if (inbox.nextTurn.some(ours) || inbox.nextStep.some(ours)) inbox.remove(ticket.id);
  };
  const lastTurn = boundaryOf(session)?.lastTurn;
  const start = session.seq;
  if (!Number.isSafeInteger(lastTurn) || lastTurn < 0 || !Number.isSafeInteger(start) || start < 0) {
    throw new Error('无法确认 DSH 当前轮次，已暂停导入。');
  }
  let written, failure, finish, offStep, resumeInput;
  let active = false;
  const idle = new Promise(resolve => { finish = resolve; });
  const offStatus = ctx.on('agent/status', ({ agent: current, status }) => {
    if (current !== agent || status !== 'idle' || !active) return;
    active = false;
    // Abort can return the claim and replay a wake *synchronously* after idle.
    // The marker must leave the queue before the next driver takes its claim.
    try {
      removeTicket();
      if (written) resumeInput = captureNewInput(agent, selection, existing);
    } catch (error) { failure = error; }
    finish();
  }, { prepend: true });
  const intercept = async (payload, next) => {
    const { messages, turn, step, signal } = payload;
    if (!active || payload.agent !== agent) return next();
    // Do not pass a displaced ticket or a parked question to admission while
    // the coordinator holds the lock. Throwing returns the unopened claim.
    if (!ours(messages.at(-1))) throw new Error('导入前待发队列发生变化。');
    signal.throwIfAborted();
    // The driver claims all next-step input along with one next-turn item.
    // Return the original objects (including attachments) before step/start
    // settles the claim. A splice failure lets AgentLoop return the claim.
    const pending = messages.slice(0, -1).filter(m => !isTicket(m));
    if (pending.length) inbox.splice('next-step', 0, 0, pending);
    try {
      signal.throwIfAborted();
      const boundary = boundaryOf(session);
      if (written || step !== 1 || turn !== lastTurn + 1 || boundary?.lastTurn !== turn
          || !Number.isSafeInteger(boundary.openTurnStartSeq) || boundary.openTurnStartSeq < start
          || boundary.lastStepBoundary?.kind === 'start'
          || (boundary.lastStepStartSeq != null && boundary.lastStepStartSeq >= boundary.openTurnStartSeq)) {
        throw new Error('DSH 轮次已变化，已暂停导入。');
      }
      commit(turn);
      written = turn;
    } catch (error) { failure = error; }
    return { kind: 'enter', messages: [] };
  };
  try {
    offStep = ctx.on('agent/pre-step', intercept, { prepend: true });
    // Maintenance also reports public status idle. Claim it first so an
    // import cannot wake a parked input behind someone else's maintenance.
    await agent.runMaintenance(async signal => {
      signal.throwIfAborted();
      inbox.prepend('next-turn', ticket);
      signal.throwIfAborted();
      if (!ours(inbox.nextTurn[0])) throw new Error('导入前待发队列发生变化。');
      active = true;
      agent.wake();
    });
    // whenIdle() also waits for unrelated work started by an idle listener.
    // That work can itself be waiting for the current synchronization lock.
    if (active && agent.status === 'running') await idle;
    if (failure) throw failure;
    if (!written) throw new Error('DSH 未接受网页记录，未确认同步。');
    const end = (await session.readEvents(start)).find(e => e.type === 'turn/end' && e.data.turn === written);
    if (end?.data.reason?.kind !== 'completed') throw new Error('DSH 导入轮次未正常结束，请重新检查同步。');
    return resumeInput;
  } finally {
    offStep?.();
    offStatus();
    removeTicket();
  }
}
