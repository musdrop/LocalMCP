import assert from 'node:assert/strict';

// The driver owns a counter separate from the log, just like ReactLoopAgent.
// Only the driver can start/end turns. A plugin batch contains step events.
export function importHost(id, { messages = [], lastTurn = 0, flush = async () => {}, onWake, beforeStep } = {}) {
  const listeners = new Map(), events = [], metas = [], writes = [];
  const boundary = { lastTurn, openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null };
  const record = (entry, meta) => { events.push(entry); metas.push(meta); };
  const materialize = i => events[i] && {
    type: events[i][0], data: events[i][1], seq: i,
    ...(metas[i]?.surfaceOp ? { surfaceOp: metas[i].surfaceOp } : {}),
  };
  const inbox = {
    nextTurn: [], nextStep: [],
    splice(target, index, count, items) {
      return this[target === 'next-turn' ? 'nextTurn' : 'nextStep'].splice(index, count, ...items);
    },
    prepend(target, msg) { this.splice(target, 0, 0, [msg]); },
    remove(key) {
      for (const queue of [this.nextTurn, this.nextStep]) {
        const i = queue.findIndex(m => m.id === key);
        if (i >= 0) { queue.splice(i, 1); return true; }
      }
      return false;
    },
  };
  const session = {
    id, deriveMessages: () => messages.slice(),
    get seq() { return events.length; },
    surface: { nodes: messages.length ? [0] : [], contentGeneration: 0 },
    eventAt: i => materialize(i),
    snapshotEvents: (start = 0, end = events.length) => {
      const out = [];
      for (let i = start; i < Math.min(end, events.length); i++) out.push(materialize(i));
      return out;
    },
    readEvents: async (start = 0, end = events.length) => session.snapshotEvents(start, end),
    append(batch) {
      assert.equal(agent.status, 'running');
      assert.notEqual(boundary.openTurnStartSeq, null);
      assert.ok(batch.every(([type]) => !type.startsWith('turn/')));
      writes.push(batch);
      for (const [type, data, meta] of batch) {
        if (type !== 'user/message') assert.equal(data.turn, lastTurn);
        if (type === 'step/start') boundary.lastStepStartSeq = events.length;
        if (type.startsWith('step/')) boundary.lastStepBoundary = { kind: type.slice(5), seq: events.length };
        if (type === 'user/message') messages.push(data);
        if (type === 'assistant/message') messages.push(data.message);
        if (type.endsWith('/message')) session.surface.nodes.push(events.length);
        record([type, data], meta);
      }
    },
  };
  let maintenance = false, latched = false;
  const agent = { id, session, inbox, status: 'idle',
    model: { current: () => ({ provider: 'fixture', model: 'local' }) },
    ctx: { on(name, fn) { assert.ok(!listeners.has(name)); listeners.set(name, fn); return () => listeners.delete(name); } },
    wake() { if (maintenance) latched = true; else onWake?.(); },
    async runMaintenance(task) {
      assert.equal(this.status, 'idle');
      assert.equal(maintenance, false);
      maintenance = true;
      const { signal } = new AbortController();
      try { await task(signal); } finally { maintenance = false; }
      if (!latched) return;
      latched = false;
      this.status = 'running';
      const turn = ++lastTurn;
      boundary.lastTurn = turn;
      boundary.openTurnStartSeq = events.length;
      record(['turn/start', { turn }]);
      const claimed = [...inbox.nextStep.splice(0), inbox.nextTurn.shift()];
      await beforeStep?.({ agent, claimed, boundary });
      const decision = await listeners.get('agent/pre-step')({ agent, messages: claimed, turn, step: 1, signal },
        () => assert.fail('an import must not reach model admission'));
      assert.deepEqual(decision, { kind: 'enter', messages: [] });
      record(['turn/end', { turn, reason: { kind: 'completed' } }]);
      boundary.openTurnStartSeq = null;
      this.status = 'idle';
      listeners.get('agent/status')({ agent, status: 'idle' });
    },
  };
  const ctx = {
    agents: { get: key => id === key ? agent : undefined, turnBoundaryOf: () => boundary },
    sessions: { get: key => id === key ? session : undefined, flush },
  };
  return { ctx, agent, messages, events, writes, boundary, listeners, metas };
}
