// Loopback MCP session pool: publish real DSH tools and route each call to its owning agent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BRIDGE_VERSION, createSessionMcpHttpServer } from '../mcp-server.js';
import { PROMPT_FORMAT_VERSION } from '../sync/envelope.js';
import { escapeAttr } from '../sync/messages.js';
import { createManualSessionPool } from './manual-pool.js';

const ALIAS_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u;
const DELIVERY_ROUTE_SEP = '~lmcp~';
const DELIVERY_ROUTE_TOKEN_RE = /^[0-9a-f]{24}$/;
const STALE_DELIVERY_ROUTE_ERROR = '该 dsh_session 投递路由标记已失效或不属于当前会话，工具未执行。请使用当前提问对应的 dsh_session。';

const READONLY_DSH_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'list_agents',
  'list_subagent_models',
  'get_goal',
  'timeline_read',
  'timeline_pull',
  'terminal_list',
  'terminal_read',
  'user_terminal_list',
  'user_terminal_read',
  'job_list',
  'job_output',
  'schedule_list',
  'schedule_view',
  'web_search',
  'web_fetch',
  'cordis_inspect',
  'rw_machines',
]);

const DESTRUCTIVE_DSH_TOOLS = new Set([
  'pwsh',
  'bash',
  'cua_run_code',
  'job_kill',
  'terminal_signal',
  'terminal_close',
  'plugin_manager',
  'schedule_edit',
]);

// Binding-driven exposure lifecycle defaults (agreed product contract):
// - active: bound to a Gemini Web chat with activity within 24h (capped to the most recent 5)
// - dormant: bound and still callable by explicit dsh_session, hidden from active lists, wakes on use
// - unbound: binding deleted explicitly or after 30 days without any activity
export const DEFAULT_DORMANT_AFTER_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BINDING_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ACTIVE_SESSIONS = 5;

function resolveBridgeStateFile(overrideFile) {
  if (overrideFile) return path.resolve(overrideFile);
  const home = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(os.homedir(), '.dsh');
  return path.join(home, 'localmcp-session-bridge.json');
}

function loadOrCreateBridgeState(overrideFile, port) {
  const file = resolveBridgeStateFile(overrideFile);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token.length >= 32) {
        return { file, token: parsed.token };
      }
    }
  } catch (_) { /* regenerate below */ }

  const token = crypto.randomBytes(24).toString('hex');
  saveBridgeState(file, { token, port });
  return { file, token };
}

function saveBridgeState(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const body = JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2) + '\n';
    fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (_) {
      fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (__) { /* ignore */ }
    }
    return true;
  } catch (_) { return false; }
}

function maskToken(tok) {
  const s = String(tok || '');
  if (!s) return '';
  if (s.length <= 12) return '••••••••';
  return `${s.slice(0, 6)}••••••••${s.slice(-4)}`;
}

function summarizeArgs(args) {
  try {
    const raw = JSON.stringify(args || {});
    return raw.length > 140 ? raw.slice(0, 137) + '...' : raw;
  } catch (_) {
    return '{}';
  }
}

function parseDeliveryRouteSelector(rawTarget) {
  const raw = typeof rawTarget === 'string' ? rawTarget : '';
  const lower = raw.toLowerCase();
  const sepIdx = lower.indexOf(DELIVERY_ROUTE_SEP);
  if (sepIdx === -1) {
    return { hasRouteMarker: false, selector: raw, routeToken: '', malformed: false };
  }
  // Only accept exact lowercase separator, non-empty base selector without outer whitespace,
  // and an exact 24-char lowercase hex route token.
  if (raw.slice(sepIdx, sepIdx + DELIVERY_ROUTE_SEP.length) !== DELIVERY_ROUTE_SEP) {
    return { hasRouteMarker: true, selector: '', routeToken: '', malformed: true };
  }
  const selector = raw.slice(0, sepIdx);
  const routeToken = raw.slice(sepIdx + DELIVERY_ROUTE_SEP.length);
  if (!selector || selector !== selector.trim() || !DELIVERY_ROUTE_TOKEN_RE.test(routeToken)) {
    return { hasRouteMarker: true, selector: '', routeToken: '', malformed: true };
  }
  return { hasRouteMarker: true, selector, routeToken, malformed: false };
}

function routeTokensEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (!DELIVERY_ROUTE_TOKEN_RE.test(expected) || !DELIVERY_ROUTE_TOKEN_RE.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'ascii'), Buffer.from(actual, 'ascii'));
}

function redactRouteToken(text, routeToken) {
  const msg = String(text ?? '');
  if (!routeToken) return msg;
  return msg.split(routeToken).join('[redacted]');
}

function basenameAny(p) {
  const s = String(p || '').replace(/[\\/]+$/, '');
  if (!s) return '';
  const parts = s.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : s;
}

function formatShortSessionId(sessionId) {
  const raw = String(sessionId || '').trim();
  if (!raw) return '';
  const stripped = raw.replace(/^session[-_]/i, '');
  const core = stripped || raw;
  return core.slice(0, 8).toLowerCase();
}

function slugifyAlias(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 24);
  if (cleaned && /^[a-z0-9]/.test(cleaned)) return cleaned;
  return fallback;
}

function inferAnnotations(toolDef) {
  const toolName = String((toolDef && toolDef.name) || '');
  const isReadOnly = READONLY_DSH_TOOLS.has(toolName)
    || Boolean(toolDef && typeof toolDef.isConcurrencySafe === 'function' && /^list_|^get_|^read/.test(toolName));
  const isDestructive = DESTRUCTIVE_DSH_TOOLS.has(toolName);
  return {
    readOnlyHint: isReadOnly,
    destructiveHint: isDestructive,
    openWorldHint: toolName === 'web_search' || toolName === 'web_fetch' || toolName === 'pwsh' || toolName === 'bash',
  };
}

// Keep the schema stable when sessions change so clients retain per-tool approvals.
const STATIC_DSH_SESSION_HINT = 'Copy current dsh_session exactly. Never reuse an old suffix. For direct web calls use alias or short/full ID. Omit only with one active session.';

function projectDshToolToMcp(toolDef) {
  const rawParams = (toolDef && toolDef.parameters && typeof toolDef.parameters === 'object')
    ? toolDef.parameters
    : { type: 'object', properties: {} };
  const baseProps = (rawParams.properties && typeof rawParams.properties === 'object')
    ? rawParams.properties
    : {};

  // Inject optional `dsh_session` routing parameter without mutating DSH's original schema.
  const injectedSchema = {
    ...rawParams,
    type: rawParams.type || 'object',
    properties: {
      ...baseProps,
      dsh_session: {
        type: 'string',
        description: STATIC_DSH_SESSION_HINT,
      },
    },
  };

  const desc = typeof toolDef.description === 'string' ? toolDef.description : '';
  const finalDesc = toolDef.name === 'read_image'
    ? `${desc ? `${desc}\n\n` : ''}Gemini Web receives metadata first. For status="queued", end the turn for originals via <dsh-images source="read_image">. For status="not-queued", continue without waiting.`
    : desc;

  return {
    name: toolDef.name,
    description: finalDesc,
    inputSchema: injectedSchema,
    annotations: inferAnnotations(toolDef),
  };
}

function buildImageDeliveryNotice({ queued, position = 0, callId, displayPath }) {
  const escapedCallId = escapeAttr(callId);
  const escapedPath = escapeAttr(displayPath || '');
  if (queued) {
    return [
      `<dsh-image-delivery-notice status="queued" queue_position="${position}" delivery_timing="after-current-turn" call_id="${escapedCallId}">`,
      `path="${escapedPath}"`,
      '请结束本轮，等待原图和 <dsh-images source="read_image">，勿猜测内容。',
      '</dsh-image-delivery-notice>',
    ].join('\n');
  }
  return [
    `<dsh-image-delivery-notice status="not-queued" delivery_timing="none" call_id="${escapedCallId}">`,
    `path="${escapedPath}"`,
    '本图片未加入自动上传队列，不会自动上传。无需为此结束回复等待；如需像素内容，请如实说明未收到图像后继续当前任务。',
    '</dsh-image-delivery-notice>',
  ].join('\n');
}

async function convertDshBlocksToMcpContent(blocks, attachmentsSvc, signal) {
  const out = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text });
    } else if (block.type === 'image' && block.attachment) {
      if (attachmentsSvc && typeof attachmentsSvc.readImage === 'function') {
        try {
          const stored = await attachmentsSvc.readImage(block.attachment, signal);
          if (stored && stored.data) {
            out.push({
              type: 'image',
              data: Buffer.from(stored.data).toString('base64'),
              mimeType: (stored.ref && stored.ref.mediaType) || block.attachment.mediaType || 'image/png',
            });
            continue;
          }
        } catch (_) { /* fall back to text metadata */ }
      }
      out.push({
        type: 'text',
        text: `[Image attachment: ${block.attachment.name || block.attachment.attachmentId || 'image'} (${block.attachment.mediaType || 'image'})]`,
      });
    } else {
      try {
        out.push({ type: 'text', text: JSON.stringify(block) });
      } catch (_) { /* skip unserializable */ }
    }
  }
  if (out.length === 0) {
    out.push({ type: 'text', text: '(empty tool result)' });
  }
  return out;
}

function normalizeBindingStore(store) {
  return (store && typeof store.list === 'function') ? store : null;
}

/**
 * Core multi-session bridge runtime (exported for direct unit/e2e testing as well as Host plugin use).
 */
export function createBridgeRuntime(ctx, config = {}) {
  const port = Number.isInteger(config.port) && config.port >= 0 && config.port <= 65535
    ? config.port
    : 19876;
  const requireAuth = config.requireAuth !== false;
  const excludedSet = new Set(Array.isArray(config.excludedTools) ? config.excludedTools : ['plugin_manager']);
  const dormantAfterMs = (typeof config.dormantAfterMs === 'number' && Number.isFinite(config.dormantAfterMs) && config.dormantAfterMs >= 0)
    ? config.dormantAfterMs
    : DEFAULT_DORMANT_AFTER_MS;
  const bindingExpireAfterMs = (typeof config.bindingExpireAfterMs === 'number' && Number.isFinite(config.bindingExpireAfterMs) && config.bindingExpireAfterMs >= 0)
    ? config.bindingExpireAfterMs
    : DEFAULT_BINDING_EXPIRE_MS;
  const maxActiveSessions = (Number.isInteger(config.maxActiveSessions) && config.maxActiveSessions > 0)
    ? config.maxActiveSessions
    : DEFAULT_MAX_ACTIVE_SESSIONS;
  const timeNow = typeof config.now === 'function' ? config.now : () => Date.now();
  let bindingStore = normalizeBindingStore(config.bindingStore);
  const stateFileRec = config.ephemeralToken
    ? { file: null, token: String(config.token || crypto.randomBytes(24).toString('hex')) }
    : loadOrCreateBridgeState(config.stateFile, port);

  let token = config.token ? String(config.token) : stateFileRec.token;
  // Binding-mode provisional entries ONLY: first Gemini Web turn before the chat
  // binding URL is committed. Bound sessions always come from bindingStore.
  // Standalone manual-mode sessions live exclusively in `manualPool` below so
  // manual authorizations and default targets can never leak across mode switches.
  const provisionalMap = new Map();
  let lastPoolSignature = '';
  // Live per-session latest activity timestamps fed by DSH core session events
  const activityAtMap = new Map();
  let catalogEpoch = 1;
  let serverError = null;
  const recentCalls = [];
  const MAX_RECENT_CALLS = 40;
  let onToolStartedListener = typeof config.onToolStarted === 'function' ? config.onToolStarted : null;
  let onImageReadListener = typeof config.onImageRead === 'function' ? config.onImageRead : null;

  function bumpEpoch() {
    catalogEpoch += 1;
  }

  function recordCall(rec) {
    recentCalls.unshift(rec);
    if (recentCalls.length > MAX_RECENT_CALLS) recentCalls.length = MAX_RECENT_CALLS;
  }

  function getService(key) {
    if (typeof ctx.get === 'function') {
      try { return ctx.get(key); } catch (_) { /* ignore */ }
    }
    return ctx[key];
  }

  function listLiveAgents() {
    try {
      const agents = ctx.agents.list();
      return Array.isArray(agents) ? agents : [];
    } catch (_) {
      return [];
    }
  }

  function isRootAgent(agent) {
    if (!agent) return false;
    try {
      const subagentsSvc = getService('subagents');
      if (subagentsSvc && typeof subagentsSvc.rootOf === 'function') {
        const root = subagentsSvc.rootOf(agent);
        if (root && root.id !== undefined) {
          return String(root.id) === String(agent.id);
        }
      }
    } catch (_) { /* fall back to header check */ }
    try {
      const header = agent.session && agent.session.header;
      if (header && header.parentSession) return false;
      if (header && header.meta && header.meta.parentSession) return false;
      return true;
    } catch (_) {
      return true;
    }
  }

  function describeAgent(agent) {
    const id = String(agent.id);
    const shortId = formatShortSessionId(id);
    let cwd = '';
    let localCwd = '';
    let remoteHost = null;
    let title = '';
    let lastActiveAt = null;

    try {
      const wdSvc = getService('workingDirectory');
      if (wdSvc && agent.session) {
        if (typeof wdSvc.host === 'function') {
          const hostSel = wdSvc.host(agent.session);
          if (hostSel && typeof hostSel === 'object') {
            if (hostSel.id) remoteHost = String(hostSel.id);
            if (typeof hostSel.cwd === 'string' && hostSel.cwd) cwd = hostSel.cwd;
          }
        }
        if (typeof wdSvc.get === 'function') {
          const got = wdSvc.get(agent.session);
          if (typeof got === 'string' && got) localCwd = got;
        }
      }
    } catch (_) { /* fallback below */ }

    if (!localCwd) {
      try {
        const header = agent.session && agent.session.header;
        if (header && typeof header.cwd === 'string' && header.cwd) localCwd = header.cwd;
        else if (header && header.meta && typeof header.meta.cwd === 'string' && header.meta.cwd) localCwd = header.meta.cwd;
      } catch (_) { /* ignore */ }
    }
    if (!cwd) cwd = localCwd;

    try {
      const titleSvc = getService('sessionTitle');
      if (titleSvc && typeof titleSvc.get === 'function' && agent.session) {
        const snap = titleSvc.get(agent.session);
        if (snap && typeof snap.title === 'string' && snap.title.trim()) {
          title = snap.title.trim();
        }
      }
    } catch (_) { /* ignore */ }

    if (!title) {
      try {
        const header = agent.session && agent.session.header;
        if (header && typeof header.title === 'string' && header.title.trim()) title = header.title.trim();
      } catch (_) { /* ignore */ }
    }

    // Last active time from DSH core sessionQuery.getListMetadata -> live event cache -> session header
    try {
      const querySvc = getService('sessionQuery');
      if (querySvc && typeof querySvc.getListMetadata === 'function' && agent.session) {
        const meta = querySvc.getListMetadata(agent.session);
        if (meta && typeof meta.lastPromptAt === 'number' && Number.isFinite(meta.lastPromptAt) && meta.lastPromptAt > 0) {
          lastActiveAt = meta.lastPromptAt;
        }
      }
    } catch (_) { /* optional */ }

    const trackedActivity = activityAtMap.get(id);
    if (typeof trackedActivity === 'number' && Number.isFinite(trackedActivity) && trackedActivity > (lastActiveAt || 0)) {
      lastActiveAt = trackedActivity;
    }

    if (!lastActiveAt) {
      try {
        const header = agent.session && agent.session.header;
        const cand = header && (header.updatedAt ?? header.createdAt ?? header.timestamp ?? header.time);
        if (typeof cand === 'number' && Number.isFinite(cand) && cand > 0) {
          lastActiveAt = cand;
        } else if (typeof cand === 'string' && cand) {
          const parsed = Date.parse(cand);
          if (Number.isFinite(parsed) && parsed > 0) lastActiveAt = parsed;
        }
      } catch (_) { /* ignore */ }
    }

    const dirName = basenameAny(cwd);
    return {
      sessionId: id,
      shortId,
      cwd,
      localCwd,
      dirName,
      remoteHost,
      title,
      lastActiveAt,
      isRoot: isRootAgent(agent),
    };
  }

  function countToolsForAgent(agent) {
    try {
      const defs = ctx.tools.getAll(agent) || [];
      return defs.filter((d) => d && typeof d.name === 'string' && !excludedSet.has(d.name)).length;
    } catch (_) {
      return 0;
    }
  }

  function toEpochMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
  }

  function collectBindingAliases(bindings, { excludeSessionId = null, deletedIds = null } = {}) {
    const taken = new Set();
    for (const [sid, entry] of provisionalMap.entries()) {
      if (sid !== excludeSessionId && entry && entry.alias) {
        taken.add(String(entry.alias).toLowerCase());
      }
    }
    for (const b of Array.isArray(bindings) ? bindings : []) {
      if (!b || !b.sessionId) continue;
      const sid = String(b.sessionId);
      if (sid === excludeSessionId || (deletedIds && deletedIds.has(sid))) continue;
      if (typeof b.alias === 'string' && b.alias.trim()) {
        taken.add(b.alias.trim().toLowerCase());
      }
    }
    return taken;
  }

  function listBindings() {
    try { return bindingStore.list() || []; } catch { return null; }
  }

  function allocateAlias(info, preferredAlias, taken = collectBindingAliases(listBindings(), { excludeSessionId: info.sessionId })) {
    const shortFallback = `s-${info.sessionId.slice(0, 6).toLowerCase().replace(/[^a-z0-9]/g, '') || 'dsh'}`;
    const rawPref = String(preferredAlias || '').trim();
    let base = rawPref && ALIAS_RE.test(rawPref)
      ? rawPref
      : (rawPref ? slugifyAlias(rawPref, '') : '');
    if (!base) {
      const dirSlug = slugifyAlias(info.dirName, '');
      if (info.remoteHost) {
        const hostSlug = slugifyAlias(info.remoteHost, 'remote');
        base = dirSlug ? `${hostSlug}-${dirSlug}`.slice(0, 26) : hostSlug;
      } else {
        base = dirSlug || shortFallback;
      }
    }
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; i <= 99; i += 1) {
      const cand = `${base.slice(0, 26)}-${i}`;
      if (!taken.has(cand.toLowerCase())) return cand;
    }
    return `${shortFallback}-${Date.now().toString(36).slice(-4)}`;
  }

  const manualPool = createManualSessionPool({
    getAgent: sid => ctx.agents.get(sid), describeAgent, allocateAlias, aliasRe: ALIAS_RE, now: timeNow, onChange: bumpEpoch,
  });

  function upsertProvisional(sid, info, preferredAlias, now) {
    let entry = provisionalMap.get(sid);
    if (!entry) {
      entry = {
        sessionId: sid,
        alias: allocateAlias(info, preferredAlias),
        addedAt: now,
        lastActiveAt: now,
      };
      provisionalMap.set(sid, entry);
      bumpEpoch();
    } else {
      entry.lastActiveAt = now;
    }
    return entry;
  }

  function deleteProvisional(sid) {
    if (!provisionalMap.delete(sid)) return false;
    bumpEpoch();
    return true;
  }

  function findRecordById(pool, sid) {
    return pool.callable.find((r) => r.sessionId === sid) || null;
  }

  function bindingActivityAt(binding, sid, agent) {
    const explicit = toEpochMs(binding && binding.lastActiveAt);
    const fallback = Math.max(
      toEpochMs(binding && binding.updatedAt),
      toEpochMs(binding && binding.syncLedger && binding.syncLedger.lastSyncedAt),
      activityAtMap.get(sid) || 0,
      agent ? (describeAgent(agent).lastActiveAt || 0) : 0,
    );
    return explicit ? Math.max(explicit, fallback) : fallback;
  }

  /**
   * Reconcile the binding-mode pool from bindingStore plus provisional entries.
   * Returns active (at most 5 most recent within 24h) and dormant bound records.
   */
  function refreshBindingPool() {
    const now = timeNow();
    let changed = false;
    const records = [];
    const snapshot = listBindings();
    const listFailed = !snapshot;
    const bindings = snapshot || [];

    const boundWithUrlIds = new Set();
    const deletedIds = new Set();
    let takenAliases = null;
    const ensureTakenAliases = () => {
      if (!takenAliases) takenAliases = collectBindingAliases(bindings, { deletedIds });
      return takenAliases;
    };

    for (const b of bindings) {
      if (!b || !b.sessionId) continue;
      const sid = String(b.sessionId);
      const agent = ctx.agents.get(sid);
      const info = agent ? describeAgent(agent) : null;
      const liveActivity = Math.max(activityAtMap.get(sid) || 0, info ? (info.lastActiveAt || 0) : 0);
      let lastActive = toEpochMs(b.lastActiveAt);
      let persistedPatch = null;
      if (!lastActive) {
        lastActive = Math.max(
          toEpochMs(b.updatedAt),
          toEpochMs(b.syncLedger && b.syncLedger.lastSyncedAt),
          liveActivity,
        );
        if (!lastActive) lastActive = now;
        persistedPatch = { ...(persistedPatch || {}), lastActiveAt: lastActive };
      } else if (liveActivity > lastActive) {
        // DSH-only activity (e.g. continued with a native model) still keeps the binding fresh.
        lastActive = liveActivity;
      }
      if (bindingExpireAfterMs > 0 && (now - lastActive) > bindingExpireAfterMs) {
        try {
          if (bindingStore.delete(sid)) {
            changed = true;
            deletedIds.add(sid);
          }
        } catch (_) { /* ignore persistence failure */ }
        continue;
      }
      // A send fence without an acknowledged chat is not a binding. The
      // provisional entry owns tool access only while its first turn is alive.
      if (b.chatUrl) boundWithUrlIds.add(sid);
      if (!agent || !info || !b.chatUrl) continue;
      let alias = typeof b.alias === 'string' && b.alias.trim() ? b.alias.trim() : '';
      if (!alias) {
        const taken = ensureTakenAliases();
        alias = allocateAlias(info, '', taken);
        taken.add(alias.toLowerCase());
        persistedPatch = { ...(persistedPatch || {}), alias };
      }
      let stored = b;
      if (persistedPatch) {
        try {
          stored = bindingStore.set(sid, persistedPatch) || { ...b, ...persistedPatch };
          changed = true;
        } catch (_) {
          stored = { ...b, ...persistedPatch };
        }
      }
      records.push({
        ...info,
        alias,
        addedAt: toEpochMs(b.createdAt) || toEpochMs(b.addedAt) || toEpochMs(b.updatedAt) || lastActive,
        lastActiveAt: lastActive,
        binding: stored,
        provisional: false,
        state: 'active',
        isDefault: false,
        agent,
      });
    }

    // Provisional entries in binding mode (first Gemini turn before chat URL commit).
    for (const [sid, entry] of Array.from(provisionalMap.entries())) {
      const agent = ctx.agents.get(sid);
      if (!agent) {
        provisionalMap.delete(sid);
        changed = true;
        continue;
      }
      let hasBinding = boundWithUrlIds.has(sid);
      if (!hasBinding && listFailed) {
        try {
          const b = bindingStore.get(sid);
          hasBinding = Boolean(b && b.chatUrl);
        } catch (_) { /* ignore */ }
      }
      if (hasBinding) {
        provisionalMap.delete(sid);
        changed = true;
        continue;
      }
      const info = describeAgent(agent);
      const lastActive = Math.max(
        toEpochMs(entry.lastActiveAt),
        toEpochMs(entry.addedAt),
        activityAtMap.get(sid) || 0,
        info.lastActiveAt || 0,
      );
      records.push({
        ...info,
        alias: entry.alias,
        addedAt: toEpochMs(entry.addedAt) || lastActive,
        lastActiveAt: lastActive,
        binding: null,
        provisional: true,
        state: 'active',
        isDefault: false,
        agent,
      });
    }

    // Most recent activity first; cap the active window so long-lived usage never accumulates unbounded active sessions.
    records.sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || (a.addedAt - b.addedAt));
    const active = [];
    const dormant = [];
    for (const rec of records) {
      const idleFor = now - rec.lastActiveAt;
      if (idleFor <= dormantAfterMs && active.length < maxActiveSessions) {
        rec.state = 'active';
        active.push(rec);
      } else {
        rec.state = 'dormant';
        dormant.push(rec);
      }
    }
    let defaultRec = null;
    for (const rec of active) rec.isDefault = false;
    for (const rec of dormant) rec.isDefault = false;
    if (active.length === 1) {
      active[0].isDefault = true;
      defaultRec = active[0];
    }

    const signature = [
      active.map((r) => `${r.sessionId}:${r.alias}:${r.provisional ? 'p' : 'b'}`).join('|'),
      dormant.map((r) => `${r.sessionId}:${r.alias}:${r.provisional ? 'p' : 'b'}`).join('|'),
    ].join('#');
    if (signature !== lastPoolSignature) {
      lastPoolSignature = signature;
      bumpEpoch();
      changed = true;
    }
    return { callable: [...active, ...dormant], active, dormant, defaultRec, changed };
  }

  function refreshActivePool() {
    return bindingStore ? refreshBindingPool() : manualPool.getPool();
  }

  function formatCandidateList(list) {
    return list
      .map((s) => `- ${s.alias} (#${s.shortId})${s.isDefault ? ' (default)' : ''}: ${s.cwd || '(no cwd)'}${s.remoteHost ? ` [remote:${s.remoteHost}]` : ''} [id: ${s.sessionId}]`)
      .join('\n');
  }

  function touchRecordActivity(record, t = timeNow(), { wake = false } = {}) {
    if (!record) return;
    const sid = String(record.sessionId);
    if (record.binding && (wake || toEpochMs(record.binding.lastActiveAt) < t)) {
      try {
        const updated = bindingStore.set(sid, { lastActiveAt: t });
        if (updated) record.binding = updated;
      } catch { /* best effort */ }
    } else if (provisionalMap.has(sid)) {
      provisionalMap.get(sid).lastActiveAt = t;
    }
    const prevActivity = activityAtMap.get(sid) || 0;
    if (t > prevActivity) activityAtMap.set(sid, t);
    record.lastActiveAt = t;
    if (wake) {
      record.state = 'active';
      record.woke = true;
      bumpEpoch();
    }
  }

  function getLiveBinding(sessionId) {
    if (!bindingStore || typeof bindingStore.get !== 'function') {
      return { ok: false, binding: null };
    }
    try {
      return { ok: true, binding: bindingStore.get(sessionId) || null };
    } catch (_) {
      return { ok: false, binding: null };
    }
  }

  function resolveExposedTarget(selector, { wake = true } = {}) {
    const pool = refreshActivePool();
    const list = pool.callable;
    const active = pool.active;
    if (list.length === 0) return { record: null, list, active, error: null };
    const raw = String(selector || '').trim();
    if (!raw) {
      if (!bindingStore) return { record: pool.defaultRec, list, active, error: null };
      if (active.length === 1) return { record: active[0], list, active, error: null };
      if (active.length === 0) {
        return {
          record: null,
          list,
          active,
          error: pool.dormant.length > 0
            ? `当前没有活跃的 DSH 会话；有 ${pool.dormant.length} 个休眠会话。请显式传入 dsh_session（历史绑定别名、短 ID 或完整会话 ID）以唤醒对应会话。`
            : '当前没有已绑定的 DSH 会话。',
        };
      }
      return {
        record: null,
        list,
        active,
        error: `当前有 ${active.length} 个活跃的 DSH 会话，省略 dsh_session 无法确定目标。请显式传入 dsh_session 指定目标会话。活跃会话：\n${formatCandidateList(active)}`,
      };
    }
    const lower = raw.toLowerCase();

    let found = null;
    // 1. Exact alias match
    const byAlias = list.find((s) => s.alias.toLowerCase() === lower);
    if (byAlias) found = byAlias;

    // 2. Exact shortId match (accepts "#34b04c7d" or "34b04c7d")
    const cleanShort = lower.replace(/^#/, '');
    if (!found && cleanShort.length >= 4) {
      const byShort = list.filter((s) => s.shortId === cleanShort || s.shortId.startsWith(cleanShort));
      if (byShort.length === 1) found = byShort[0];
      if (byShort.length > 1) {
        return {
          record: null,
          list,
          active,
          error: `Ambiguous dsh_session shortId "${raw}". Matches: ${byShort.map((s) => `${s.alias} (#${s.shortId}, ${s.sessionId})`).join(', ')}`,
        };
      }
    }

    // 3. Exact sessionId match
    if (!found) {
      const byId = list.find((s) => s.sessionId === raw || s.sessionId.toLowerCase() === lower);
      if (byId) found = byId;
    }

    // 4. Unique sessionId prefix match (>= 4 chars)
    if (!found && lower.length >= 4) {
      const prefixMatches = list.filter((s) => s.sessionId.toLowerCase().startsWith(lower));
      if (prefixMatches.length === 1) found = prefixMatches[0];
      if (prefixMatches.length > 1) {
        return {
          record: null,
          list,
          active,
          error: `Ambiguous dsh_session prefix "${raw}". Matches: ${prefixMatches.map((s) => `${s.alias} (${s.sessionId})`).join(', ')}`,
        };
      }
    }

    // 5. Exact directory / dirName match (only if unique)
    if (!found) {
      const dirMatches = list.filter((s) =>
        (s.cwd && s.cwd.toLowerCase() === lower)
        || (s.dirName && s.dirName.toLowerCase() === lower)
      );
      if (dirMatches.length === 1) found = dirMatches[0];
      else if (dirMatches.length > 1) {
        return {
          record: null,
          list,
          active,
          error: `dsh_session "${raw}" 匹配到多个同目录会话：\n${formatCandidateList(dirMatches)}`,
        };
      }
    }

    if (found) {
      // Dormant bound sessions stay callable by name and automatically wake on use.
      if (wake && found.state === 'dormant') touchRecordActivity(found, timeNow(), { wake: true });
      return { record: found, list, active, error: null };
    }

    const summary = formatCandidateList(list);
    return {
      record: null,
      list,
      active,
      error: bindingStore
        ? `DSH session "${raw}" is not currently bound to a Gemini Web chat (it may have been unbound or expired after 30 days of inactivity). Bound sessions:\n${summary}`
        : `Exposed DSH session "${raw}" not found. Currently exposed sessions:\n${summary}`,
    };
  }

  function getProjectedToolsFor(records) {
    const callable = Array.isArray(records) ? records : [];
    if (callable.length === 0) return [];

    const mergedDefs = new Map();
    for (const rec of callable) {
      let defs = [];
      try {
        defs = ctx.tools.getAll(rec.agent) || [];
      } catch (err) {
        ctx.logger?.warn?.(`[localmcp-bridge] failed to list tools for agent ${rec.sessionId}: ${err && err.message ? err.message : String(err)}`);
      }
      for (const def of defs) {
        if (!def || typeof def.name !== 'string') continue;
        if (excludedSet.has(def.name) || mergedDefs.has(def.name)) continue;
        mergedDefs.set(def.name, def);
      }
    }

    return Array.from(mergedDefs.values(), projectDshToolToMcp);
  }

  function getProjectedTools() {
    return getProjectedToolsFor(refreshActivePool().callable);
  }

  const mcpServer = createSessionMcpHttpServer({
    port,
    token,
    requireAuth,
    getCatalogEpoch: () => catalogEpoch,
    getServerInfo: () => ({ name: 'LocalMCP', version: BRIDGE_VERSION }),
    getInstructions: () => '',
    getHealthMeta: ({ authenticated = true } = {}) => {
      const pool = refreshActivePool();
      const exposed = pool.active;
      const base = {
        mode: 'multi-session-pool',
        promptFormatVersion: PROMPT_FORMAT_VERSION,
        exposedCount: exposed.length,
        dormantCount: pool.dormant.length,
        boundCount: pool.callable.length,
        toolCount: getProjectedToolsFor(pool.callable).length,
      };
      if (!authenticated && requireAuth) {
        return base;
      }
      const defaultRec = pool.defaultRec;
      return {
        ...base,
        defaultSessionId: defaultRec ? defaultRec.sessionId : null,
        defaultAlias: defaultRec ? defaultRec.alias : null,
        exposedSessions: exposed.map((s) => ({
          alias: s.alias,
          sessionId: s.sessionId,
          shortId: s.shortId,
          dirName: s.dirName,
          ...(s.remoteHost ? { remoteHost: s.remoteHost } : {}),
          isDefault: s.isDefault,
        })),
      };
    },
    listTools: () => getProjectedTools(),
    executeTool: async (toolName, toolArgs, { signal }) => {
      const argsObj = (toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs)) ? toolArgs : {};
      const rawTarget = typeof argsObj.dsh_session === 'string' ? argsObj.dsh_session.trim() : '';
      const parsedTarget = parseDeliveryRouteSelector(rawTarget);

      if (excludedSet.has(toolName)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `工具 "${toolName}" 已被 DSH 会话桥接插件禁止对外暴露。` }],
        };
      }

      let record = null;
      let list = [];
      let error = null;
      let matchedDeliveryId;
      let matchedRouteToken = '';
      let redactRecentCall = parsedTarget.hasRouteMarker;

      if (parsedTarget.hasRouteMarker) {
        if (parsedTarget.malformed || !bindingStore || typeof bindingStore.get !== 'function') {
          return { isError: true, content: [{ type: 'text', text: STALE_DELIVERY_ROUTE_ERROR }] };
        }
        const resolved = resolveExposedTarget(parsedTarget.selector, { wake: false });
        list = resolved.list;
        if (list.length === 0 || resolved.error || !resolved.record) {
          return { isError: true, content: [{ type: 'text', text: STALE_DELIVERY_ROUTE_ERROR }] };
        }
        const live = getLiveBinding(resolved.record.sessionId);
        const pending = live.ok && live.binding && typeof live.binding === 'object'
          ? live.binding.pendingDelivery
          : null;
        const validPending = Boolean(
          pending
          && typeof pending === 'object'
          && typeof pending.id === 'string'
          && pending.id.trim().length > 0
          && !pending.cancelled
          && !pending.checkpoint
          && routeTokensEqual(pending.toolRoute, parsedTarget.routeToken),
        );
        if (!validPending) {
          return { isError: true, content: [{ type: 'text', text: STALE_DELIVERY_ROUTE_ERROR }] };
        }
        record = resolved.record;
        matchedDeliveryId = pending.id;
        matchedRouteToken = pending.toolRoute;
        if (record.state === 'dormant') touchRecordActivity(record, timeNow(), { wake: true });
      } else {
        const resolved = resolveExposedTarget(rawTarget);
        record = resolved.record;
        list = resolved.list;
        error = resolved.error;
        if (list.length === 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: '当前没有已绑定且可用的 DSH 会话。请在 DSH 中选择 Gemini Web 模型并发送一条消息来绑定网页对话；绑定后工具会自动接入，无需手动开关。' }],
          };
        }
        if (error || !record) {
          return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
        }
        if (bindingStore) {
          const live = getLiveBinding(record.sessionId);
          redactRecentCall = Boolean(
            (record.binding && record.binding.pendingDelivery)
            || !live.ok
            || (live.binding && live.binding.pendingDelivery),
          );
        }
      }

      // Web-side tool use is real activity: refresh lastActiveAt so the session stays awake in the LRU window.
      if (bindingStore && !record.woke) {
        touchRecordActivity(record, timeNow());
      }

      // Verify target session owns the requested tool (fail-closed on lookup errors)
      let targetHasTool = false;
      try {
        const targetDefs = ctx.tools.getAll(record.agent) || [];
        targetHasTool = targetDefs.some((d) => d && d.name === toolName);
      } catch (_) { targetHasTool = false; }

      if (!targetHasTool) {
        if (parsedTarget.hasRouteMarker) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Tool "${toolName}" is not available in DSH session "${record.alias}". 请使用当前提问对应的 dsh_session。` }],
          };
        }
        const owners = [];
        for (const s of list) {
          try {
            const defs = ctx.tools.getAll(s.agent) || [];
            if (defs.some((d) => d && d.name === toolName)) owners.push(s.alias);
          } catch (_) { /* ignore */ }
        }
        const hint = owners.length > 0
          ? `Available in exposed session(s): ${owners.join(', ')}. Retry with dsh_session="${owners[0]}".`
          : 'This tool is not available in any currently bound DSH session.';
        return {
          isError: true,
          content: [{ type: 'text', text: `Tool "${toolName}" is not available in DSH session "${record.alias}". ${hint}` }],
        };
      }

      // Strip routing parameter so DSH's strict tool schema validator never rejects it
      const cleanArgs = { ...argsObj };
      delete cleanArgs.dsh_session;

      const callId = `localmcp_${crypto.randomBytes(6).toString('hex')}`;
      const startedAt = Date.now();
      const callRecord = redactRecentCall
        ? {
            id: callId,
            tool: toolName,
            startedAt,
            durationMs: 0,
            status: 'running',
          }
        : {
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(cleanArgs),
            startedAt,
            durationMs: 0,
            status: 'running',
            error: null,
          };
      recordCall(callRecord);

      try {
        const runExecute = () => ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(cleanArgs),
          }],
          agent: record.agent,
          signal,
        });
        let rawExecPromise;
        try {
          const rawResult = (ctx.agents && typeof ctx.agents.withInitiator === 'function')
            ? ctx.agents.withInitiator(record.agent, runExecute)
            : runExecute();
          rawExecPromise = Promise.resolve(rawResult);
        } catch (syncErr) {
          rawExecPromise = Promise.reject(syncErr);
        }
        const replayPromise = rawExecPromise.then(
          (batch) => {
            const first = batch && Array.isArray(batch.results) ? batch.results[0] : null;
            const res = first && first.result ? first.result : null;
            return res || {
              isError: true,
              error: { message: 'DSH tool executor returned no result.' },
              content: [{ type: 'text', text: 'DSH tool executor returned no result.' }],
            };
          },
          (err) => {
            const msg = redactRouteToken((err && err.message) || String(err), matchedRouteToken);
            return {
              isError: true,
              error: { message: msg },
              content: [{ type: 'text', text: msg }],
            };
          },
        );
        // Notify live native replay IMMEDIATELY at t=0ms so DSH renders a live "running" tool card
        // while the MCP tool executes, and updates to "completed" the instant replayPromise resolves.
        let replayId;
        if (onToolStartedListener) {
          try {
            replayId = onToolStartedListener({
              sessionId: record.sessionId,
              sessionAlias: record.alias,
              toolName,
              args: cleanArgs,
              resultPromise: replayPromise,
              callId,
              startedAt,
              deliveryId: matchedDeliveryId,
            });
          } catch (_) { /* non-fatal replay hook */ }
        }

        const batch = await rawExecPromise;
        const first = batch && Array.isArray(batch.results) ? batch.results[0] : null;
        const execResult = first && first.result ? first.result : null;
        if (!execResult) {
          callRecord.durationMs = Date.now() - startedAt;
          callRecord.status = 'error';
          if (!redactRecentCall) callRecord.error = 'Empty tool batch result';
          return { isError: true, content: [{ type: 'text', text: 'DSH tool executor returned no result.' }] };
        }

        const attachmentsSvc = getService('attachments');
        const mcpContent = await convertDshBlocksToMcpContent(execResult.content, attachmentsSvc, signal);
        if (execResult.isError && matchedRouteToken) {
          for (const block of mcpContent) {
            if (block && block.type === 'text' && typeof block.text === 'string') {
              block.text = redactRouteToken(block.text, matchedRouteToken);
            }
          }
        }

        // Deferred native CDP image delivery for `read_image`:
        // Gemini Web's MCP client drops inline MCP image blocks, so queue the resolved local file
        // on the active CDP turn and notify the model of its exact queue order & delivery timing.
        if (toolName === 'read_image' && !execResult.isError && onImageReadListener) {
          const rawArgPath = typeof cleanArgs.file_path === 'string' ? cleanArgs.file_path.trim() : '';
          let resolvedPath = '';
          let qRes = null;
          try {
            const imgBlock = Array.isArray(execResult.content)
              ? execResult.content.find((b) => b && b.type === 'image' && b.attachment)
              : null;
            if (imgBlock && attachmentsSvc && typeof attachmentsSvc.imageHostPath === 'function') {
              try { resolvedPath = String(attachmentsSvc.imageHostPath(imgBlock.attachment) || '').trim(); } catch (_) { /* ignore */ }
            }
            if (!resolvedPath && rawArgPath) {
              resolvedPath = path.isAbsolute(rawArgPath)
                ? rawArgPath
                : (record.cwd ? path.resolve(record.cwd, rawArgPath) : path.resolve(rawArgPath));
            }
            if (resolvedPath) {
              const att = (imgBlock && imgBlock.attachment) || {};
              qRes = onImageReadListener({
                sessionId: record.sessionId,
                callId,
                replayId,
                path: resolvedPath,
                displayPath: rawArgPath || resolvedPath,
                name: String(att.name || basenameAny(rawArgPath || resolvedPath) || 'image').trim(),
                mimeType: String(att.mediaType || 'image/png').trim(),
                width: Number.isFinite(att.width) ? att.width : 0,
                height: Number.isFinite(att.height) ? att.height : 0,
                bytes: Number.isFinite(att.bytes) ? att.bytes : 0,
                source: 'read_image',
              });
            }
          } catch (_) {
            qRes = null;
          }
          mcpContent.push({
            type: 'text',
            text: buildImageDeliveryNotice({
              queued: Boolean(qRes && qRes.queued),
              position: qRes && Number.isFinite(qRes.position) ? qRes.position : 0,
              callId,
              displayPath: rawArgPath || resolvedPath,
            }),
          });
        }

        if (list.length > 1 && !rawTarget) {
          mcpContent.unshift({
            type: 'text',
            text: `<dsh-routing-warning exposed_count="${list.length}" default_session="${escapeAttr(record.alias)}" short_id="${escapeAttr(record.shortId)}">已使用默认会话 ${record.alias}。请显式传入 dsh_session 指定目标会话。</dsh-routing-warning>`,
          });
        }

        callRecord.durationMs = Date.now() - startedAt;
        callRecord.status = execResult.isError ? 'error' : 'ok';
        if (!redactRecentCall) {
          callRecord.error = execResult.isError && execResult.error ? execResult.error.message : null;
        }
        return {
          content: mcpContent,
          ...(execResult.isError ? { isError: true } : {}),
        };
      } catch (err) {
        const msg = redactRouteToken((err && err.message) || String(err), matchedRouteToken);
        callRecord.durationMs = Date.now() - startedAt;
        callRecord.status = 'error';
        if (!redactRecentCall) callRecord.error = msg;
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
        };
      }
    },
  });

  function serializePoolRecord(s) {
    return {
      sessionId: s.sessionId,
      shortId: s.shortId,
      alias: s.alias,
      title: s.title,
      cwd: s.cwd,
      dirName: s.dirName,
      lastActiveAt: s.lastActiveAt,
      remoteHost: s.remoteHost,
      isDefault: s.isDefault,
      toolCount: countToolsForAgent(s.agent),
      addedAt: s.addedAt,
      state: s.state,
      dormant: s.state === 'dormant',
      provisional: Boolean(s.provisional),
    };
  }

  function buildBridgeState() {
    const pool = refreshActivePool();
    const exposed = pool.active;
    const dormant = pool.dormant;
    const defaultRec = pool.defaultRec;
    const stateBySession = new Map();
    for (const s of exposed) stateBySession.set(s.sessionId, 'active');
    for (const s of dormant) stateBySession.set(s.sessionId, 'dormant');
    const live = listLiveAgents()
      .map((a) => describeAgent(a))
      .map((info) => ({
        id: info.sessionId,
        shortId: info.shortId,
        cwd: info.cwd,
        dirName: info.dirName,
        title: info.title,
        lastActiveAt: info.lastActiveAt,
        remoteHost: info.remoteHost,
        isRoot: info.isRoot,
        exposed: stateBySession.get(info.sessionId) === 'active',
        bound: stateBySession.has(info.sessionId),
        exposureState: stateBySession.get(info.sessionId) || 'none',
      }));

    return {
      version: BRIDGE_VERSION,
      mode: 'multi-session-pool',
      runtimeMode: bindingStore ? 'binding' : 'manual',
      listening: mcpServer.listening,
      port: mcpServer.port || port,
      url: mcpServer.url || `http://127.0.0.1:${port}/mcp`,
      requireAuth,
      tokenPreview: maskToken(token),
      defaultSessionId: defaultRec ? defaultRec.sessionId : null,
      defaultAlias: defaultRec ? defaultRec.alias : null,
      exposedCount: exposed.length,
      dormantCount: dormant.length,
      boundCount: pool.callable.length,
      exposedSessions: exposed.map(serializePoolRecord),
      dormantSessions: dormant.map(serializePoolRecord),
      // Legacy summary fields for smooth UI/diagnostic compatibility
      activeSessionId: defaultRec ? defaultRec.sessionId : null,
      activeCwd: defaultRec ? defaultRec.cwd : '',
      toolCount: getProjectedToolsFor(pool.callable).length,
      sessions: live,
      recentCalls: recentCalls.slice(0, 20),
      serverError,
    };
  }

  /**
   * Binding-driven exposure entry point used at the start of every Gemini Web turn.
   * - Existing binding: touch activity and persist alias if missing; returns the bound record.
   * - No binding yet (first turn): create a provisional entry with a stable alias so the
   *   prompt's <dsh-bind> can route tool calls before the chat URL is committed.
   */
  function ensureSessionExposed(sessionId, { alias = '' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    if (!bindingStore) return manualPool.ensure(sid, { alias });

    const agent = ctx.agents.get(sid);
    if (!agent) return null;
    const now = timeNow();
    const info = describeAgent(agent);

    let binding = null;
    try { binding = bindingStore.get(sid); } catch (_) { binding = null; }
    if (binding && binding.chatUrl) {
      const activity = bindingActivityAt(binding, sid, agent);
      if (bindingExpireAfterMs > 0 && (now - activity) > bindingExpireAfterMs) {
        try { bindingStore.delete(sid); } catch (_) { /* ignore */ }
        binding = null;
        bumpEpoch();
      }
    }

    if (binding && binding.chatUrl) {
      const patch = {};
      if (toEpochMs(binding.lastActiveAt) < now) {
        patch.lastActiveAt = now;
      }
      let bindingAlias = typeof binding.alias === 'string' && binding.alias.trim() ? binding.alias.trim() : '';
      if (!bindingAlias) {
        bindingAlias = allocateAlias(info, alias);
        patch.alias = bindingAlias;
      }
      if (Object.keys(patch).length > 0) {
        try { bindingStore.set(sid, patch); } catch (_) { /* ignore persistence failure */ }
      }
      deleteProvisional(sid);
      const pool = refreshBindingPool();
      return findRecordById(pool, sid) || {
        ...info,
        alias: bindingAlias,
        addedAt: toEpochMs(binding.createdAt) || now,
        lastActiveAt: patch.lastActiveAt || toEpochMs(binding.lastActiveAt) || now,
        state: 'active',
        isDefault: false,
        binding: { ...binding, ...patch },
        agent,
      };
    }

    const entry = upsertProvisional(sid, info, String(alias || '').trim(), now);
    const pool = refreshBindingPool();
    return findRecordById(pool, sid) || {
      ...info,
      alias: entry.alias,
      addedAt: entry.addedAt,
      lastActiveAt: now,
      state: 'active',
      isDefault: false,
      binding: null,
      agent,
    };
  }

  function releaseProvisionalSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid || !bindingStore) return false;
    if (!deleteProvisional(sid)) return false;
    refreshBindingPool();
    return true;
  }

  function getExposureState(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { state: 'none', alias: '', lastActiveAt: null };
    const pool = refreshActivePool();
    const rec = findRecordById(pool, sid);
    if (!rec) return { state: 'none', alias: '', lastActiveAt: null };
    return { state: rec.state, alias: rec.alias, lastActiveAt: rec.lastActiveAt };
  }

  function getExposureStates(snapshot) {
    const records = snapshot
      ? [...snapshot.exposedSessions, ...snapshot.dormantSessions]
      : refreshActivePool().callable;
    const map = new Map();
    for (const rec of records) {
      map.set(rec.sessionId, {
        state: rec.state,
        alias: rec.alias,
        lastActiveAt: rec.lastActiveAt,
      });
    }
    return map;
  }

  function exposeSession(sessionId, { makeDefault = false, alias = '' } = {}) {
    if (bindingStore) {
      const sid = String(sessionId || '').trim();
      if (!sid) throw new Error('sessionId is required');
      if (!ctx.agents.get(sid)) throw new Error(`未找到运行中的 DSH 会话：${sid}`);
      // Binding-driven mode: manual exposure is only a provisional helper; tool exposure
      // automatically follows the Gemini Web chat binding.
      ensureSessionExposed(sid, { alias });
      return buildBridgeState();
    }

    manualPool.expose(sessionId, { makeDefault, alias });
    return buildBridgeState();
  }

  function removeSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    if (bindingStore) {
      let changed = provisionalMap.delete(sid);
      activityAtMap.delete(sid);
      try {
        if (bindingStore.delete(sid)) changed = true;
      } catch (_) { /* ignore */ }
      if (changed) {
        bumpEpoch();
        refreshBindingPool();
      }
      return buildBridgeState();
    }
    manualPool.remove(sid);
    return buildBridgeState();
  }

  function setDefaultSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    if (bindingStore) {
      // No manual default target: omitted dsh_session routes only when exactly one session is active.
      return buildBridgeState();
    }
    manualPool.setDefault(sid);
    return buildBridgeState();
  }

  function renameSessionAlias(sessionId, rawAlias) {
    if (bindingStore) {
      throw new Error('工具别名随网页对话绑定自动生成，不支持手动改名。如需重新绑定，请点击「新开网页对话」。');
    }
    manualPool.renameAlias(sessionId, rawAlias);
    return buildBridgeState();
  }

  function clearExposed() {
    if (bindingStore) {
      // Binding-driven mode: provisional entries only; bindings themselves are removed via unbind/lifecycle.
      if (provisionalMap.size > 0) {
        provisionalMap.clear();
        bumpEpoch();
        refreshBindingPool();
      }
      return buildBridgeState();
    }
    manualPool.clear();
    return buildBridgeState();
  }

  function rotateToken() {
    const nextToken = crypto.randomBytes(24).toString('hex');
    if (stateFileRec.file) {
      // Do not claim rotation succeeded if the credential could not be made
      // durable; otherwise a restart silently invalidates every connector.
      const saved = saveBridgeState(stateFileRec.file, { token: nextToken, port: mcpServer.port || port });
      if (!saved) throw new Error('无法持久化新的桥接令牌，已取消轮换，请检查状态目录写权限。');
    }
    token = nextToken;
    mcpServer.setToken(token);
    return { token, tokenPreview: maskToken(token), url: mcpServer.url || `http://127.0.0.1:${port}/mcp` };
  }

  function forgetSession(id) {
    if (!id) return;
    activityAtMap.delete(id);
    if (bindingStore) {
      deleteProvisional(id);
      refreshBindingPool();
      return;
    }
    manualPool.remove(id);
  }

  function setBindingStore(store) {
    const next = normalizeBindingStore(store);
    if (bindingStore !== next) {
      manualPool.clear();
      provisionalMap.clear();
      activityAtMap.clear();
      lastPoolSignature = '';
      bindingStore = next;
      bumpEpoch();
    }
    if (bindingStore) refreshBindingPool();
  }

  function recordSessionActivity(sessionId, updatedAt) {
    const sid = String(sessionId || '').trim();
    if (!sid || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return;
    const prev = activityAtMap.get(sid) || 0;
    if (updatedAt > prev) activityAtMap.set(sid, updatedAt);
  }

  return {
    mcpServer,
    port,
    get token() { return token; },
    get serverError() { return serverError; },
    set serverError(val) { serverError = val; },
    stateFile: stateFileRec.file,
    bumpEpoch,
    buildBridgeState,
    ensureSessionExposed,
    releaseProvisionalSession,
    refreshPool: buildBridgeState,
    getExposureState,
    getExposureStates,
    setBindingStore,
    exposeSession,
    removeSession,
    setDefaultSession,
    renameSessionAlias,
    clearExposed,
    rotateToken,
    clearRecentCalls: () => { recentCalls.length = 0; return buildBridgeState(); },
    forgetSession,
    handleAgentDisposed: agent => { if (agent?.id) forgetSession(String(agent.id)); },
    recordSessionActivity,
    setToolStartedListener: (fn) => {
      onToolStartedListener = typeof fn === 'function' ? fn : null;
    },
    setImageReadListener: (fn) => {
      onImageReadListener = typeof fn === 'function' ? fn : null;
    },
    persistStateFile: (activePort) => {
      if (stateFileRec.file) saveBridgeState(stateFileRec.file, { token, port: activePort || port });
    },
  };
}
