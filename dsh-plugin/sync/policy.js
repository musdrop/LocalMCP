// Only operations marked public may come from the panel. Inspection runs
// inside an existing host step and must never append to its transcript.
const modes = {
  preflight: { inspect: true },
  peek: { inspect: true },
  before_send: { inspect: true },
  auto_pull: {},
  pull: { public: true },
  pull_only: { public: true },
  merge: { public: true, confirm: true },
  accept_revision: { public: true, confirm: true },
  retry_delivery: { public: true, confirm: true },
  recover_reply: { public: true, confirm: true },
  dsh_wins: { public: true, confirm: true, rebind: true },
  rebind_fresh: { public: true, confirm: true, rebind: true },
};

export function syncPolicy(mode) {
  return typeof mode === 'string' && Object.hasOwn(modes, mode) ? modes[mode] : null;
}

export function canSend(result) {
  return result?.ok !== false && !result?.hasDraft && (result?.status === 'in_sync' || result?.status === 'dsh_ahead');
}

// An import can wake a queued proposal, which must still pass preflight.
export function canResumeInput(result) {
  return !!result?.ok && !result.hasDraft && (result.status === 'pulled' || canSend(result));
}
