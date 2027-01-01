import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { acceptWebRevisions, commitPulledWebTurns, planToolReplyFill, reconcileSyncLedger } from './ledger.js';
import { canDeferReviewedEcho, canRecoverReply, findRecoverableReply, planWebPull, reviewDelivery, settleReviewedDelivery } from './delivery.js';
import { hashText } from './messages.js';
import { syncPolicy } from './policy.js';

const messages = {
  unbound: '当前会话尚未绑定 Gemini 网页对话。',
  stale_confirmation: '待处理内容已变化，请重新检查后再确认。',
  incomplete: '暂时无法确认网页问答是否连续，已暂停同步。请核对网页记录后再检查。',
  unavailable: '无法确认网页状态，请检查登录和浏览器连接后再同步。',
  tab_unresponsive: 'Gemini 网页标签页无响应，可能已休眠。请点「打开对话」，等网页加载完成后重新检查。',
  tab_navigated: '无法确认原标签页对应的账号和对话，已暂停同步。',
  tab_not_open: '对应网页未打开。',
  draft: '网页有未发送的文字或附件，或正在编辑历史提问，请先在网页处理。',
  web_busy: '网页正在生成回复，请稍后同步。',
  busy: '当前会话有进行中的回复。',
  history_edited: '网页历史有修订，请先核对并确认版本。',
  diverged: '两端均有新增内容，请确认是否合并。',
  delivery_unknown: '上次投递结果未确认。请先检查网页，勿重复发送。',
  delivery_unmatched: '暂时无法将上次投递与网页提问对应，已暂停同步。请核对网页末尾的提问，勿重复发送。',
  interrupted: '上次投递已中断，请先核对网页记录。',
  web_ahead: '网页有新消息，请先同步。',
};

export function createSyncCoordinator({ store, readWeb, readDsh, writeDsh, busy, status, locks, recover, removeBinding = sid => store.delete(sid),
  writeReply, commitReply, canRecoverInterrupted, recoveryGuard, hostTurnCancelled, stableMs = 2000 }) {
  const observations = new Map();
  // The Host already accepted a local message. If the web tail is still
  // generating, persist that ordering constraint until it can be inspected.
  function holdAfterAdmission(sid, chatUrl) {
    const current = store.get(sid);
    if (current?.chatUrl === chatUrl && !current.admissionCheckPending) store.set(sid, { admissionCheckPending: true });
  }
  // Bind a UI confirmation to the exact observed batch, not merely its size.
  // Do not include timestamps refreshed by unrelated activity or a poll.
  const token = (sid, binding = store.get(sid)) => binding && hashText(JSON.stringify([
    sid, binding.chatUrl, binding.createdAt, binding.pendingDelivery?.id, binding.reviewedDelivery?.id,
    binding.syncLedger?.watermark, binding.syncLedger?.entries?.at(-1)?.deliveryId,
    binding.pendingDelivery ? [binding.pendingDelivery.containerId, binding.pendingDelivery.userHash,
      binding.pendingDelivery.userMessageId, binding.pendingDelivery.hostTurn, !!binding.pendingDelivery.interrupted,
       !!binding.pendingDelivery.cancelled, !!binding.pendingDelivery.stoppedWaiting, !!binding.pendingDelivery.checkpoint] : observations.get(sid)?.digest,
  ]));

  async function receiveLateReply(sid, binding, { signal, syncToken, guarded, report, committedImport }) {
    const pending = binding.pendingDelivery;
    const valid = () => syncToken && syncToken === token(sid)
      && canRecoverReply(store.get(sid), sid, canRecoverInterrupted, hostTurnCancelled);
    if (!valid()) return report('stale_confirmation');
    const isCurrent = recoveryGuard ? recoveryGuard(sid, binding) : () => true;
    if (!isCurrent()) return report('reply_pending');
    let first, page, reply;
    for (let i = 0; i < 2; i++) {
      if (i) await delay(stableMs, undefined, { signal });
      if (!valid()) return report('stale_confirmation');
      if (guarded()) return report('busy');
      if (!isCurrent()) return report('reply_pending');
      page = await readWeb(sid, binding, { mode: 'recover_reply', signal });
      signal?.throwIfAborted();
      if (!valid()) return report('stale_confirmation');
      if (guarded()) return report('busy');
      if (!isCurrent()) return report('reply_pending');
      if (page.status && !['web_busy', 'incomplete'].includes(page.status)) return report(page.status);
      reply = findRecoverableReply(pending, page);
      if (!reply || (first && (first.containerId !== reply.containerId || first.assistantText !== reply.assistantText))) {
        return report('reply_pending');
      }
      first = reply;
    }
    const preview = () => report('reply_preview', { replyText: reply.assistantText });
    if (!pending.userMessageId || pending.earlier?.length || !writeReply || !commitReply) return preview();
    const dshTurns = await readDsh(sid);
    signal?.throwIfAborted();
    if (!valid()) return report('stale_confirmation');
    if (!isCurrent()) return report('reply_pending');
    if (guarded()) return report('busy');
    const rec = reconcileSyncLedger({ ledger: binding.syncLedger, webTurns: page.turns, dshTurns });
    const next = rec.newWebTurns[0];
    if (rec.gap || rec.historyEdited || rec.incomplete || !next || next.containerId !== reply.containerId
      || next.assistantText !== reply.assistantText || binding.admissionCheckPending) return preview();

    // The host rechecks its unanswered tail immediately before appending. It
    // also recognizes a previous successful append whose disk flush failed.
    const written = await writeReply(sid, reply.assistantText, { signal, chatUrl: binding.chatUrl, isCurrent,
      userMessageId: pending.userMessageId, deliveryId: pending.id });
    signal?.throwIfAborted();
    if (!valid()) return report('stale_confirmation');
    if (!isCurrent()) return report('reply_pending');
    if (guarded() || written?.skippedBusy) return report('busy');
    if (!written?.assistantMessageId) return preview();
    const committed = commitReply(sid, {
      chatUrl: binding.chatUrl, tabId: binding.tabId, title: binding.title, deliveryId: pending.id,
      userMessageId: pending.userMessageId, assistantMessageIds: [written.assistantMessageId],
      userHash: pending.userHash, finalText: reply.assistantText, containerId: reply.containerId,
      webTurnIdx: next.webTurnIdx, dshPairCount: written.nextDshTurnCount, syncedCount: written.syncedCount,
      contextReceipt: binding.contextReceipt,
    });
    return committed ? committedImport(written, 'reply_recovered') : report('stale_confirmation');
  }
  async function sync(sid, { mode = 'pull', signal, target, syncToken, canRebind } = {}) {
    const policy = syncPolicy(mode);
    if (!sid || !policy) return { ok: false, status: 'invalid_session', pulledCount: 0 };
    const inspect = !!policy.inspect;
    // Clearing an agent invalidates both the current scan and any requests
    // waiting for it, even if the replacement reuses the same ID and URL.
    const observation = observations.get(sid) || {};
    observations.set(sid, observation);
    const isCurrent = () => observations.get(sid) === observation;
    const guarded = () => !isCurrent() || (mode !== 'before_send' && busy(sid, inspect));
    let transient = false;
    let resumedTab = false;
    const progress = name => { transient = true; status(sid, name); };
    const report = (name, data = {}) => {
      if (!isCurrent() && name !== 'rebound_fresh') {
        return { ok: false, status: 'stale_confirmation', message: messages.stale_confirmation, pulledCount: 0 };
      }
      const result = { ok: !messages[name],
        status: name, pulledCount: 0, ...(messages[name] ? { message: messages[name] } : {}), ...(resumedTab && { resumedTab }), ...data };
      if (name === 'unbound' || name === 'rebound_fresh') observations.delete(sid);
      if (name !== 'busy' && name !== 'stale_confirmation') {
        transient = false;
        const settled = result.hasDraft ? 'draft' : result.dshAheadCount ? 'dsh_ahead' : 'in_sync';
        const syncStatus = name === 'reply_recovered' ? 'in_sync'
          : ['reply_pending', 'reply_preview'].includes(name) ? 'delivery_unknown' : name;
        status(sid, name === 'pulled' ? settled : syncStatus, result.message, result.revisionCount);
      }
      return result;
    };
    if (guarded()) return report('busy');
    while (locks.has(sid)) {
      await locks.get(sid);
      if (guarded()) return report('busy');
    }
    let release, resumeInput;
    const committedImport = (written, name, data) => {
      const result = report(name, data);
      resumeInput = written.resumeInput;
      return result;
    };
    locks.set(sid, new Promise(r => { release = r; }));
    try {
      signal?.throwIfAborted();
      let binding = store.get(sid);
      if (!binding) return report('unbound');
      if (syncToken !== undefined && syncToken !== token(sid, binding)) return report('stale_confirmation');
      if (mode === 'recover_reply') {
        return await receiveLateReply(sid, binding, { signal, syncToken, guarded, report, committedImport });
      }
      if (policy.rebind) {
        // A queue may have been parked while this operation waited for the lock.
        if (canRebind && !canRebind(sid, binding)) return report('stale_confirmation');
        removeBinding(sid, binding);
        return report('rebound_fresh', { diverged: false });
      }
      if (mode === 'retry_delivery') {
        if (!binding.pendingDelivery && binding.reviewedDelivery) return report('delivery_unmatched');
        if (binding.pendingDelivery) {
          if (binding.chatUrl) store.set(sid, reviewDelivery(binding));
          else store.delete(sid);
        }
        return report('delivery_cleared');
      }
      if (binding.pendingDelivery) {
        const recovered = mode !== 'peek' && await recover?.(sid, binding);
        if (!isCurrent()) return report('stale_confirmation');
        if (!recovered) {
          const pending = binding.pendingDelivery;
          if (mode === 'pull' && binding.chatUrl) {
            // Read-only diagnostic. No unreviewed send can advance a cursor.
            const page = await readWeb(sid, binding, { mode, signal, target });
            if (store.get(sid)?.pendingDelivery?.id !== pending.id) return report('unbound');
            if (page.status) return report(pending.interrupted ? 'interrupted' : 'delivery_unknown', { message: messages[page.status] });
          }
          return report(pending.interrupted ? 'interrupted' : 'delivery_unknown');
        }
        binding = store.get(sid);
      }
      if (!binding?.chatUrl) return report('unbound');
      const current = () => isCurrent() && store.get(sid)?.chatUrl === binding.chatUrl;
      if (mode !== 'auto_pull') progress('checking');
      let page = await readWeb(sid, binding, { mode, signal, target });
      resumedTab = !!page.resumedTab;
      signal?.throwIfAborted();
      if (!current()) return report('unbound');
      if (guarded()) return report('busy');
      // A transient DOM echo is not proof that a turn still exists. Re-read
      // the same chat after settling. The second scan is also authoritative
      // for drafts, late arrivals, edits and gaps. Never open a tab to verify.
      let echoSnapshot;
      if (binding.reviewedDelivery && ['preflight', 'pull', 'auto_pull'].includes(mode)
        && Array.isArray(page.turns) && canDeferReviewedEcho(binding,
          reconcileSyncLedger({ ledger: binding.syncLedger, webTurns: page.turns }), page)) {
        echoSnapshot = hashText(JSON.stringify(page.turns));
        await delay(stableMs, undefined, { signal });
        if (!current()) return report('unbound');
        if (guarded()) return report('busy');
        page = await readWeb(sid, binding, { mode: mode === 'auto_pull' ? 'auto_pull' : 'pull', signal, target });
        resumedTab ||= !!page.resumedTab;
        signal?.throwIfAborted();
        if (!current()) return report('unbound');
        if (guarded()) return report('busy');
      }
      if (page.status || page.busy) {
        if (mode === 'before_send') holdAfterAdmission(sid, binding.chatUrl);
        return report(page.status || 'web_busy');
      }
      if (page.editing) {
        if (mode === 'before_send') holdAfterAdmission(sid, binding.chatUrl);
        return report('draft', { hasDraft: true, editing: true, message: '网页正在编辑历史消息，请先完成或取消编辑。' });
      }
      if (page.unchanged) return { ok: true, status: 'unchanged', pulledCount: 0 };
      const dshTurns = await readDsh(sid);
      signal?.throwIfAborted();
      if (!current()) return report('unbound');
      if (guarded()) return report('busy');
      const reconcile = (ledger = binding.syncLedger) => reconcileSyncLedger({ ledger, webTurns: page.turns, dshTurns });
      let rec = reconcile();
      const filled = mode !== 'peek' && planToolReplyFill(binding, rec);
      if (binding.reviewedDelivery || filled) {
        const live = store.get(sid);
        // Activity timestamps may change during the scan or share a millisecond
        // with another write. Check the records we actually intend to use.
        if (!live || live.pendingDelivery || ['createdAt', 'reviewedDelivery', 'lateDeliveries', 'syncLedger',
          'contextReceipt', 'parkedInputs', 'admissionCheckPending'].some(k => !isDeepStrictEqual(live[k], binding[k]))) {
          return report('stale_confirmation');
        }
        binding = live;
      }
      observation.digest = hashText(JSON.stringify([
        page.turns.map(t => [t.containerId, t.userText, t.assistantText]),
        dshTurns.map(t => [t.userMessageId, t.assistantMessageIds, t.userHash, t.assistantHash]),
      ]));
      const stale = syncToken !== undefined && syncToken !== token(sid, binding);
      if (filled && !stale) {
        rec = reconcile(filled);
        if (!rec.blocked && !rec.incomplete) {
          binding = store.set(sid, { syncLedger: filled });
          if (!binding) return report('unavailable');
        }
      }
      if (mode === 'before_send' && (rec.gap || rec.incomplete || rec.historyEdited)) holdAfterAdmission(sid, binding.chatUrl);
      if (rec.gap || rec.incomplete) return report('incomplete');
      if (rec.historyEdited && mode === 'accept_revision' && !stale) {
        acceptWebRevisions(store, sid, binding, rec);
        binding = store.get(sid);
        rec = reconcile();
      }
      if (rec.historyEdited) return report('history_edited', { revisionCount: rec.revisions.length });
      if (rec.gap || rec.incomplete) return report('incomplete');
      if (binding.reviewedDelivery || binding.lateDeliveries?.length) {
        if (binding.reviewedDelivery && page.hasDraft && mode !== 'peek') return report('draft', { hasDraft: true });
        const verifiedMissingEcho = !!echoSnapshot && !stale && echoSnapshot === hashText(JSON.stringify(page.turns))
          && canDeferReviewedEcho(binding, rec, page);
        binding = settleReviewedDelivery(store, sid, binding, rec, page.turns, {
          deferUnconfirmed: true, verifiedMissingEcho, preview: mode === 'peek',
        });
        if (!binding) return report('delivery_unmatched', { hasDraft: !!page.hasDraft });
        rec = reconcile();
        if (rec.gap || rec.incomplete) return report('incomplete');
        if (rec.historyEdited) return report('history_edited', { revisionCount: rec.revisions.length });
      }
      const { batch, late } = planWebPull(binding, rec.newWebTurns, page.turns);
      const counts = { webAheadCount: batch.length, dshAheadCount: rec.newDshTurns.length, hasDraft: !!page.hasDraft };
      // After admission the user message is already in the Host transcript. An
      // intervening web turn cannot safely be backfilled at the end on idle.
      const afterAdmissionConflict = Boolean(
        mode === 'before_send' || binding.admissionCheckPending || binding.syncLedger?.divergence?.afterAdmission,
      );
      if (rec.newWebTurns.length && afterAdmissionConflict) {
        const conflictTurns = batch.length ? batch : rec.newWebTurns;
        const conflictId = hashText(JSON.stringify(
          conflictTurns.map((t) => [t.containerId || '', t.webTurnIdx ?? '', t.userHash || '', t.assistantHash || '']),
        ));
        const lastDshUserId = dshTurns.at(-1)?.userMessageId || '';
        rec.diverged = true;
        rec.divergence = {
          webAheadCount: counts.webAheadCount,
          dshAheadCount: Math.max(1, counts.dshAheadCount),
          afterAdmission: true,
          conflictId,
          webTurnCount: binding.syncLedger?.watermark?.webTurnCount ?? 0,
          dshTurnCount: binding.syncLedger?.watermark?.dshTurnCount ?? 0,
          ...(lastDshUserId ? { dshTailUserMessageId: lastDshUserId } : {}),
        };
      }
      if (rec.diverged && (mode !== 'merge' || stale)) {
        if (mode !== 'peek' && (!binding.syncLedger?.diverged || JSON.stringify(rec.divergence) !== JSON.stringify(binding.syncLedger.divergence))) {
          commitPulledWebTurns(store, sid, binding, rec, { mode: 'auto_pull', shouldPull: false });
        }
        return report('diverged', { ...counts, diverged: true, divergence: rec.divergence });
      }
      if (stale) return report('stale_confirmation');
      if (!rec.newWebTurns.length) {
        if (mode !== 'peek' && binding.admissionCheckPending) {
          binding = store.set(sid, { admissionCheckPending: undefined }) || store.get(sid);
        }
        if (!inspect && (binding?.syncLedger?.diverged || binding?.syncLedger?.divergence)) {
          commitPulledWebTurns(store, sid, binding, rec, { mode, shouldPull: false });
        }
      }
      if (page.hasDraft && mode !== 'peek' && (inspect || !rec.newWebTurns.length)) return report('draft');
      if (!rec.newWebTurns.length) return report(rec.status, counts);
      // A proposal or a late send check may only observe. Never append behind the
      // user's newly admitted message. Re-read at idle rather than replaying stale DOM.
      if (inspect) return report('web_ahead', counts);
      if (guarded()) return report('busy');
      progress('importing');
      const written = await writeDsh(sid, batch, { chatUrl: binding.chatUrl, mode, signal });
      signal?.throwIfAborted();
      if (written?.skippedBusy) return report('busy');
      if (!current()) return report('unbound');
      const confirmed = written?.confirmedCount ?? written?.appendedCount;
      if (confirmed !== batch.length || (written.turns && written.turns.length !== confirmed)) return report('incomplete');
      progress('committing');
      const native = written.turns || batch;
      let i = 0;
      const newWebTurns = late ? rec.newWebTurns.map(t => late.claims.get(t.webTurnIdx) || native[i++]) : native;
      commitPulledWebTurns(store, sid, store.get(sid), { ...rec, newWebTurns }, {
        mode, shouldPull: true, pulledCount: newWebTurns.length, nextDshTurnCount: written.nextDshTurnCount, late,
      });
      return committedImport(written, 'pulled', { ...counts, pulledCount: confirmed, diverged: false, chatUrl: binding.chatUrl });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error?.code === 'CDP_EVALUATE_TIMEOUT') return report('tab_unresponsive');
      if (error?.code === 'CHAT_ID_MISMATCH') return report('tab_navigated');
      return report('unavailable', { message: error.message || messages.unavailable });
    } finally {
      if (transient && isCurrent()) status(sid, 'restore');
      locks.delete(sid);
      release();
      // A fresh input that arrived inside the import needs its own preflight.
      // Do not start it before the ledger commit or inside the sync lock.
      resumeInput?.();
    }
  }
  return { sync, token, holdAfterAdmission, clear: sid => observations.delete(sid) };
}
