import { randomUUID } from 'node:crypto';
import { buildFollowupEnvelope, formatImageDeliveryManifest, hashText, normalizeForHash } from '../sync/envelope.js';
import { extractGeminiChatId } from '../chat-identity.js';

// A tool-only reply need not have a model-response node. The user turn is
// stronger evidence: require its acknowledged ID, text, count and chat.
export function sameFollowupTarget(turn, page) {
  return Boolean(turn.expectedChatId && extractGeminiChatId(page?.href) === turn.expectedChatId
    && turn.ackUserId && page.lastUserId === turn.ackUserId && page.userQueryCount === turn.ackUserCount
    && page.lastUserText && hashText(normalizeForHash(page.lastUserText)) === turn.webUserHash);
}

export function imageDrainReady(turn, snap, frame, thinking) {
  const wait = turn.wait;
  if (!turn.pendingImages.length || !turn.hadToolCalls || turn.pendingToolCalls.length || turn.runningTools
    || turn.phase !== 'generating' || snap.busy || thinking || snap.recycledText || snap.editing || snap.hasDraft
    || snap.pageError || wait.firstFrame || !sameFollowupTarget(turn, snap)) {
    wait.imageIdleSince = null;
    return false;
  }
  // New prose uses the usual stability window. No new prose, including an
  // unchanged pre-tool message, has an independent idle window for images.
  if (frame.changed || wait.imageIdleSince == null) wait.imageIdleSince = Date.now();
  return !frame.changed && Date.now() - wait.imageIdleSince >= wait.policy.stableMs;
}

// Files and supplementary input stay in memory. Only a deliberate action can
// attach them to a future human request in the same binding. A possible click
// always stays behind the ordinary delivery journal's confirmation fence.
export function createFollowupQueue() {
  const failed = new Map();
  function get(sid, binding) {
    const entry = failed.get(sid);
    if (!entry) return null;
    if (binding?.chatUrl !== entry.url || (entry.uncertainId && binding.syncLedger?.entries?.some(e => e.deliveryId === entry.uncertainId))) {
      failed.delete(sid);
      return null;
    }
    return entry;
  }
  return {
    retain(turn, binding) {
      if (!binding?.chatUrl || extractGeminiChatId(binding.chatUrl) !== turn.expectedChatId
        || (!turn.pendingImages.length && !turn.pendingInjections.length)) return;
      const prior = get(turn.sessionId, binding);
      const images = new Map((prior?.images || []).map(image => [image.path, image]));
      for (const image of turn.pendingImages) images.set(image.path, image);
      const inputs = new Map((prior?.inputs || []).map(item => [item.id || item.hash, item]));
      for (const item of turn.pendingInjections) inputs.set(item.id || item.hash, item);
      failed.set(turn.sessionId, { id: randomUUID(), url: binding.chatUrl, armed: false,
        uncertainId: turn.phase === 'sending' ? turn.deliveryId : '', images: [...images.values()], inputs: [...inputs.values()] });
    },
    view(sid, binding) {
      const entry = get(sid, binding);
      if (!entry) return {};
      return { failedFollowup: { id: entry.id, armed: entry.armed, imageCount: entry.images.length, inputCount: entry.inputs.length,
        blocked: Boolean(binding.pendingDelivery || binding.reviewedDelivery) } };
    },
    update(sid, binding, id, mode, busy) {
      const entry = get(sid, binding);
      if (!entry || entry.id !== id || busy || !['arm_followup', 'disarm_followup', 'discard_followup'].includes(mode)
        || (mode === 'arm_followup' && (binding.pendingDelivery || binding.reviewedDelivery))) {
        return { ok: false, status: 'stale_confirmation', message: '会话状态已变化，请核对投递后重试。' };
      }
      if (mode === 'discard_followup') {
        failed.delete(sid);
        return { ok: true, status: 'followup_discarded' };
      }
      entry.armed = mode === 'arm_followup';
      return { ok: true, status: entry.armed ? 'followup_armed' : 'followup_disarmed' };
    },
    attach(sid, binding, outbound) {
      const entry = get(sid, binding);
      const current = outbound.contextReceipt;
      if (!entry?.armed || current.deliveryKind !== 'user' || binding.pendingDelivery || binding.reviewedDelivery) return outbound;
      entry.armed = false;
      const delivered = new Set([...(current.includedMessageIds || []), ...(current.mergedDeliveredMessageIds || [])]);
      const inputs = entry.inputs.filter(item => !item.id || !delivered.has(item.id));
      const extra = buildFollowupEnvelope(current, inputs);
      const paths = new Set(outbound.outboundImages.map(img => img.path || img.hostPath));
      const unseen = image => {
        const key = image.path || image.hostPath;
        if (paths.has(key)) return false;
        paths.add(key);
        return true;
      };
      const images = entry.images.filter(unseen);
      const userImages = entry.inputs.filter(i => i.isHumanUser).flatMap(i => i.images || []).filter(unseen);
      const offset = outbound.outboundImages.length;
      const supplement = [extra.promptText, formatImageDeliveryManifest(images, { offset }),
        formatImageDeliveryManifest(userImages, { source: 'user-attachment', offset: offset + images.length })].filter(Boolean).join('\n\n');
      return { ...outbound, retryId: entry.id, supplement, retryImages: [...images, ...userImages],
        contextReceipt: { ...extra.contextReceipt, targetMessageIds: current.targetMessageIds, deliveryKind: current.deliveryKind } };
    },
    attempted(sid, id, confirmed, uncertainId = '') {
      const entry = failed.get(sid);
      if (!id || entry?.id !== id) return;
      if (confirmed) failed.delete(sid);
      else { entry.armed = false; entry.uncertainId = uncertainId; }
    },
    clear(sid) { failed.delete(sid); },
    dispose() { failed.clear(); },
  };
}
