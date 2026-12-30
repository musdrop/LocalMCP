import { randomUUID } from 'node:crypto';
import { previewText } from './reply-text.js';

export const DEFAULT_WAIT_MINUTES = Object.freeze({ replyTimeoutMinutes: 15, postToolTimeoutMinutes: 10 });
export const validWaitMinutes = value => Number.isInteger(value) && value >= 1 && value <= 1440;

export function waitSettings(saved, fallback = {}) {
  const settings = {};
  for (const [key, minutes] of Object.entries(DEFAULT_WAIT_MINUTES)) {
    settings[key] = validWaitMinutes(saved?.[key]) ? saved[key] : validWaitMinutes(fallback[key]) ? fallback[key] : minutes;
  }
  return settings;
}

// Capture the policy once for the whole logical turn. Approval and tool
// execution run outside the wait, and each continuation has its own stop ID.
export function startReplyWait(policy, afterTool = false) {
  const startedAt = Date.now();
  return {
    id: randomUUID(), startedAt, policy, stage: afterTool ? 'after_tool' : 'waiting',
    deadline: startedAt + policy.maxWaitMs, idleAfterTool: false, fullRead: false,
    firstFrame: null, stableSince: null, lastProgressAt: startedAt,
  };
}

export function beginPoll(wait) {
  const checking = Date.now() >= wait.deadline;
  if (checking) wait.stage = 'checking';
  return checking;
}

export function discardFrame(wait) {
  wait.firstFrame = null;
  wait.stableSince = null;
  wait.imageIdleSince = null;
}

// Never advance the published text or its delta cursor on a single frame.
// Recycled components can briefly contain unrelated text in a brand new turn.
function confirmedText(wait, snap, lastText, afterTool) {
  const text = snap.hasNew && !snap.recycledText && typeof snap.text === 'string' ? snap.text : '';
  if (!text || (afterTool && text === lastText)) {
    wait.firstFrame = null;
    wait.stableSince = null;
    return '';
  }
  if (lastText && !afterTool) return text;
  const id = snap.containerId || snap.lastUserId || '';
  const prior = wait.firstFrame;
  if (prior && prior.id === id && (text.startsWith(prior.text)
    || (text.endsWith('\n```') && prior.text.endsWith('\n```') && text.startsWith(previewText(prior.text))))) {
    wait.firstFrame = null;
    return text;
  }
  wait.firstFrame = { id, text };
  return '';
}

// Call only after navigation and user-turn verification. A full read at the
// deadline is still subject to identity, recycling and first-frame checks.
export function observeReply(wait, snap, { lastText, afterTool = false, thinking = false, checking }) {
  const now = Date.now();
  const { maxWaitMs, postToolEmptyGraceMs, stableMs } = wait.policy;
  const hadCandidate = Boolean(wait.firstFrame);
  const text = confirmedText(wait, snap, lastText, afterTool);
  const changed = Boolean(text && text !== lastText);
  const generating = Boolean(snap.busy || thinking);
  const idleAfterTool = Boolean(afterTool && !generating && !changed);
  if (changed || thinking) wait.lastProgressAt = now;
  wait.stage = generating ? 'generating' : idleAfterTool ? 'after_tool' : 'waiting';
  if (generating || changed) {
    wait.deadline = now + maxWaitMs;
  } else if (idleAfterTool && !wait.idleAfterTool) {
    wait.deadline = now + postToolEmptyGraceMs;
  }
  wait.idleAfterTool = idleAfterTool;
  if (checking && (text || wait.firstFrame)) wait.fullRead = true;
  if (generating || !text) wait.stableSince = null;
  else if (changed) wait.stableSince = now;
  else wait.stableSince ??= now;
  const settled = wait.stableSince !== null && now - wait.stableSince >= stableMs;
  // One additional full read can confirm a candidate first seen at expiry.
  // Incompatible, flickering candidates cannot renew the inactivity budget.
  const confirming = wait.firstFrame && !hadCandidate;
  const expired = checking && now >= wait.deadline && !confirming && !text && !generating;
  return { text, changed, settled, expired };
}
