// Only standalone consumers without a binding store can grant manual access.
// The default and aliases belong to this pool for the lifetime of that mode.
export function createManualSessionPool({ getAgent, describeAgent, allocateAlias, aliasRe, now, onChange }) {
  const entries = new Map();
  let defaultSessionId = null;

  function prune() {
    const size = entries.size;
    for (const sid of entries.keys()) if (!getAgent(sid)) entries.delete(sid);
    const previous = defaultSessionId;
    if (!entries.has(previous)) defaultSessionId = entries.keys().next().value || null;
    if (entries.size !== size || previous !== defaultSessionId) onChange();
  }

  function aliases(exclude) {
    const taken = new Set();
    for (const [sid, entry] of entries) {
      if (sid !== exclude) taken.add(entry.alias.toLowerCase());
    }
    return taken;
  }

  function describe(entry, agent, info, lastActiveAt) {
    return { ...info, alias: entry.alias, addedAt: entry.addedAt, lastActiveAt,
      state: 'active', isDefault: entry.sessionId === defaultSessionId, binding: null, agent };
  }

  function getPool() {
    prune();
    const active = [];
    for (const [sid, entry] of entries) {
      const agent = getAgent(sid);
      if (!agent) continue;
      const info = describeAgent(agent);
      active.push({ ...describe(entry, agent, info, info.lastActiveAt || entry.lastActiveAt), provisional: false });
    }
    active.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.addedAt - b.addedAt);
    return { callable: active, active, dormant: [], defaultRec: active[0] || null, changed: false };
  }

  function ensure(sid, { alias = '', makeDefault = false } = {}, explicit = false) {
    const agent = getAgent(sid);
    if (!agent) {
      if (explicit) throw new Error(`未找到运行中的 DSH 会话：${sid}`);
      return null;
    }
    if (explicit) prune();
    const info = describeAgent(agent);
    const t = now();
    const existing = entries.get(sid);
    const entry = existing || { sessionId: sid, addedAt: t };
    if (!existing || (explicit && String(alias || '').trim())) entry.alias = allocateAlias(info, alias, aliases(sid));
    entry.lastActiveAt = t;
    entries.set(sid, entry);
    if (explicit && (makeDefault || !defaultSessionId)) defaultSessionId = sid;
    if (!existing || explicit) onChange();
    return describe(entry, agent, info, t);
  }

  function expose(sessionId, options) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    ensure(sid, options, true);
  }

  function remove(sid) {
    if (!entries.delete(sid)) return;
    if (defaultSessionId === sid) defaultSessionId = entries.keys().next().value || null;
    onChange();
  }

  function setDefault(sid) {
    if (!entries.has(sid)) return expose(sid, { makeDefault: true });
    defaultSessionId = sid;
    onChange();
  }

  function renameAlias(sessionId, rawAlias) {
    const sid = String(sessionId || '').trim();
    const cleaned = String(rawAlias || '').trim();
    if (!entries.has(sid)) throw new Error('该会话未接入共享池');
    if (!aliasRe.test(cleaned)) throw new Error('别名支持中英文、数字、下划线和短横线（1-32 字符，不能含空格）');
    if (aliases(sid).has(cleaned.toLowerCase())) throw new Error(`别名 "${cleaned}" 已被其他已共享会话占用`);
    entries.get(sid).alias = cleaned;
    onChange();
  }

  function clear() {
    if (!entries.size && !defaultSessionId) return;
    entries.clear();
    defaultSessionId = null;
    onChange();
  }

  return { getPool, ensure, expose, remove, setDefault, renameAlias, clear };
}
