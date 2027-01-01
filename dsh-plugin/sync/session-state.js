import { canRecoverReply } from './delivery.js';

const displayStatus = { tab_not_open: 'unavailable', tab_navigated: 'unavailable', delivery_cleared: 'unknown' };
const recheckOnPage = ['draft', 'web_busy', 'unavailable'];

// The journal owns delivery state. A live check may temporarily cover the
// last settled view, but must not hide an outstanding delivery after a stop.
export function createSessionState({ store, canRecoverInterrupted, hostTurnCancelled }) {
  const states = new Map();
  const clear = sid => states.delete(sid);

  function set(sid, name, message = '', revisionCount) {
    if (name === 'unbound' || name === 'rebound_fresh') return clear(sid);
    const prior = states.get(sid);
    if (name === 'restore') {
      if (prior?.settled) states.set(sid, { view: prior.settled, settled: prior.settled });
      else clear(sid);
      return;
    }
    if (name === 'delivery_cleared' && store.get(sid)?.reviewedDelivery) name = 'delivery_unmatched';
    const transient = ['checking', 'importing', 'committing'].includes(name);
    const view = { syncStatus: displayStatus[name] || name, syncMessage: message,
      ...(Number.isInteger(revisionCount) && { revisionCount }) };
    // A chain of transient stages must restore the last settled view, even
    // when there was no earlier view for this session.
    states.set(sid, { view, settled: transient ? prior?.settled : view });
  }

  function view(sid, binding, turn) {
    const state = binding && states.get(sid)?.view;
    const pending = binding?.pendingDelivery;
    const ledger = binding?.syncLedger;
    const syncStatus = pending ? (pending.interrupted ? 'interrupted' : 'delivery_unknown')
      : binding?.reviewedDelivery ? 'delivery_unmatched' : ledger?.diverged ? 'diverged' : 'in_sync';
    if (pending && (!turn || turn.stoppedWaiting)) return {
      syncStatus, syncMessage: state?.syncMessage || '',
      canRecoverReply: canRecoverReply(binding, sid, canRecoverInterrupted, hostTurnCancelled),
    };
    const wait = !turn?.stoppedWaiting && turn?.wait;
    return { revisionCount: ledger?.revisions?.length || 0, syncStatus, ...state,
      ...(wait && { responseWait: { id: wait.id, startedAt: wait.startedAt, stage: wait.stage } }) };
  }

  function onParked(sid) {
    if (recheckOnPage.includes(states.get(sid)?.view.syncStatus)) clear(sid);
  }
  function blocksParking(sid) {
    const status = states.get(sid)?.view.syncStatus;
    return !!status && !recheckOnPage.includes(status) && !['in_sync', 'dsh_ahead', 'unknown'].includes(status);
  }
  return { set, view, clear, onParked, blocksParking };
}

// Whitelist fields for the panel. Never include the delivery journal, queue
// contents, transcript or the tool routing suffix in a general state poll.
export function bindingSummary({ chatUrl, title, alias, updatedAt, syncLedger: ledger }) {
  const div = ledger?.divergence;
  const diverged = !!ledger?.diverged && div?.webAheadCount > 0 && div.dshAheadCount > 0;
  return {
    chatUrl: chatUrl || '', title: title || '', alias: alias || '', updatedAt: updatedAt || '',
    diverged, divergence: diverged ? div : null,
    webTurnCount: ledger?.watermark?.webTurnCount || 0, dshTurnCount: ledger?.watermark?.dshTurnCount || 0,
    lastSyncedAt: ledger?.lastSyncedAt || '',
  };
}
