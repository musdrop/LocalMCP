// DeepSeek Harness Host plugin: LocalMCP Session Bridge (v0.2.1 — Plan B).
// Single loopback Streamable HTTP MCP endpoint (/mcp) hosting an explicit multi-session
// shared pool:
//   - No fragile "auto-follow" mode; users explicitly add/remove any live DSH sessions.
//   - Real session metadata (short sessionId, cwd, optional execution host, title, lastActiveAt)
//     read purely from DSH core services with zero dependency on optional plugins.
//   - Built-in read-only `session_info` tool listing all exposed sessions.
//   - Transparent optional `dsh_session` routing parameter injected on every proxied tool
//     (and stripped before executing the underlying DSH tool) so Web AI can work across
//     multiple DSH sessions concurrently over ONE MCP connection without switching connectors.
//   - Minimal session context header prepended on first call or session/directory change.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BRIDGE_VERSION, createSessionMcpHttpServer } from './mcp-server.js';
import { BRIDGE_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from './rpc-contract.js';
import {
  buildSessionHandoff,
  buildSessionHandoffTool,
  buildSessionHistoryTool,
  buildSessionSyncTool,
  buildStaticInstructions,
  createHandoffStore,
  extractSessionHistory,
  getSandboxSummary,
  getSessionLatestSeq,
} from './handoff.js';

export const name = PACKAGE_NAME;
export const inject = ['agents', 'tools'];

const ALIAS_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u;
const SYNTHETIC_BRIDGE_TOOLS = new Set([
  'session_info',
  'session_handoff',
  'session_history',
  'session_sync',
]);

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
  'session_info',
  'session_handoff',
  'session_history',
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
  } catch (_) { /* best-effort */ }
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

const STATIC_DSH_SESSION_HINT = 'Optional target DSH session alias, shortId, or sessionId. Call session_info to list exposed sessions; omit to use the default exposed session.';

function projectDshToolToMcp(toolDef, { sessionHint = STATIC_DSH_SESSION_HINT } = {}) {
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
        description: sessionHint,
      },
    },
  };

  const desc = typeof toolDef.description === 'string' ? toolDef.description : '';

  return {
    name: toolDef.name,
    description: desc,
    inputSchema: injectedSchema,
    annotations: inferAnnotations(toolDef),
  };
}

function buildSessionInfoTool() {
  return {
    name: 'session_info',
    description: 'Inspect connected DeepSeek Harness (DSH) sessions (sessionId, shortId, alias, title, working directory, last active time, and exposed tool count). Pass dsh_session="<alias, shortId, or sessionId>" to any tool to target a specific exposed session concurrently over this single MCP connection.',
    inputSchema: {
      type: 'object',
      properties: {
        dsh_session: {
          type: 'string',
          description: 'Optional DSH session alias, shortId, or full sessionId to focus on. Omit to inspect the default session alongside all exposed sessions.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  };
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

/**
 * Core multi-session bridge runtime (exported for direct unit/e2e testing as well as Host plugin use).
 */
export function createBridgeRuntime(ctx, config = {}) {
  const port = Number.isInteger(config.port) && config.port >= 0 && config.port <= 65535
    ? config.port
    : 19876;
  const requireAuth = config.requireAuth !== false;
  const excludedSet = new Set(Array.isArray(config.excludedTools) ? config.excludedTools : ['plugin_manager']);
  const stateFileRec = config.ephemeralToken
    ? { file: null, token: String(config.token || crypto.randomBytes(24).toString('hex')) }
    : loadOrCreateBridgeState(config.stateFile, port);

  let token = config.token ? String(config.token) : stateFileRec.token;
  // Ordered map of explicitly exposed DSH sessions: sessionId -> { sessionId, alias, addedAt }
  const exposedMap = new Map();
  // Live per-session latest activity timestamps fed by DSH core session events
  const activityAtMap = new Map();
  let defaultSessionId = null;
  let catalogEpoch = 1;
  let serverError = null;
  const recentCalls = [];
  const MAX_RECENT_CALLS = 40;
  const handoffStateFile = config.handoffStateFile
    ? path.resolve(config.handoffStateFile)
    : (stateFileRec.file ? path.join(path.dirname(stateFileRec.file), 'localmcp-session-handoff.json') : null);
  const handoffStore = createHandoffStore({
    stateFile: handoffStateFile,
    initialSyncMode: config.syncMode || 'auto',
  });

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
      return defs.filter((d) => d && typeof d.name === 'string' && !excludedSet.has(d.name) && !SYNTHETIC_BRIDGE_TOOLS.has(d.name)).length;
    } catch (_) {
      return 0;
    }
  }

  function allocateAlias(info, preferredAlias, excludeSessionId = null) {
    const taken = new Set();
    for (const [sid, entry] of exposedMap.entries()) {
      if (sid !== excludeSessionId) taken.add(entry.alias.toLowerCase());
    }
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

  function pruneDeadExposed() {
    let changed = false;
    for (const sid of Array.from(exposedMap.keys())) {
      if (!ctx.agents.get(sid)) {
        exposedMap.delete(sid);
        changed = true;
      }
    }
    if (defaultSessionId && !exposedMap.has(defaultSessionId)) {
      const firstKey = exposedMap.keys().next().value || null;
      defaultSessionId = firstKey;
      changed = true;
    } else if (!defaultSessionId && exposedMap.size > 0) {
      defaultSessionId = exposedMap.keys().next().value || null;
      changed = true;
    }
    if (changed) bumpEpoch();
  }

  function getExposedRecords() {
    pruneDeadExposed();
    const out = [];
    for (const [sid, entry] of exposedMap.entries()) {
      const agent = ctx.agents.get(sid);
      if (!agent) continue;
      const info = describeAgent(agent);
      out.push({
        ...info,
        alias: entry.alias,
        addedAt: entry.addedAt,
        isDefault: sid === defaultSessionId,
        toolCount: countToolsForAgent(agent),
        agent,
      });
    }
    // Put default session first for predictable ordering
    out.sort((a, b) => (a.isDefault === b.isDefault ? a.addedAt - b.addedAt : (a.isDefault ? -1 : 1)));
    return out;
  }

  function resolveExposedTarget(selector) {
    const list = getExposedRecords();
    if (list.length === 0) return { record: null, list, error: null };
    const raw = String(selector || '').trim();
    if (!raw) {
      return { record: list.find((s) => s.isDefault) || list[0], list, error: null };
    }
    const lower = raw.toLowerCase();

    // 1. Exact alias match
    const byAlias = list.find((s) => s.alias.toLowerCase() === lower);
    if (byAlias) return { record: byAlias, list, error: null };

    // 2. Exact shortId match (accepts "#34b04c7d" or "34b04c7d")
    const cleanShort = lower.replace(/^#/, '');
    if (cleanShort.length >= 4) {
      const byShort = list.filter((s) => s.shortId === cleanShort || s.shortId.startsWith(cleanShort));
      if (byShort.length === 1) return { record: byShort[0], list, error: null };
      if (byShort.length > 1) {
        return {
          record: null,
          list,
          error: `Ambiguous dsh_session shortId "${raw}". Matches: ${byShort.map((s) => `${s.alias} (#${s.shortId}, ${s.sessionId})`).join(', ')}`,
        };
      }
    }

    // 3. Exact sessionId match
    const byId = list.find((s) => s.sessionId === raw || s.sessionId.toLowerCase() === lower);
    if (byId) return { record: byId, list, error: null };

    // 4. Unique sessionId prefix match (>= 4 chars)
    if (lower.length >= 4) {
      const prefixMatches = list.filter((s) => s.sessionId.toLowerCase().startsWith(lower));
      if (prefixMatches.length === 1) return { record: prefixMatches[0], list, error: null };
      if (prefixMatches.length > 1) {
        return {
          record: null,
          list,
          error: `Ambiguous dsh_session prefix "${raw}". Matches: ${prefixMatches.map((s) => `${s.alias} (${s.sessionId})`).join(', ')}`,
        };
      }
    }

    // 5. Exact directory / dirName match (only if unique)
    const dirMatches = list.filter((s) =>
      (s.cwd && s.cwd.toLowerCase() === lower)
      || (s.dirName && s.dirName.toLowerCase() === lower)
    );
    if (dirMatches.length === 1) return { record: dirMatches[0], list, error: null };

    const summary = list
      .map((s) => `- ${s.alias} (#${s.shortId})${s.isDefault ? ' (default)' : ''}: ${s.cwd || '(no cwd)'}${s.remoteHost ? ` [remote:${s.remoteHost}]` : ''} [id: ${s.sessionId}]`)
      .join('\n');
    return {
      record: null,
      list,
      error: `Exposed DSH session "${raw}" not found. Currently exposed sessions:\n${summary}`,
    };
  }

  function getProjectedTools() {
    const exposed = getExposedRecords();
    if (exposed.length === 0) return [];

    // Keep dsh_session descriptions static across session pool changes so MCP clients
    // do not see 50+ tool schema mutations and reset per-tool authorization state.
    const sessionHint = STATIC_DSH_SESSION_HINT;

    const mergedDefs = new Map(); // toolName -> { def, owners: string[] }
    for (const rec of exposed) {
      let defs = [];
      try {
        defs = ctx.tools.getAll(rec.agent) || [];
      } catch (err) {
        ctx.logger?.warn?.(`[localmcp-bridge] failed to list tools for agent ${rec.sessionId}: ${err && err.message ? err.message : String(err)}`);
      }
      for (const def of defs) {
        if (!def || typeof def.name !== 'string') continue;
        if (excludedSet.has(def.name) || SYNTHETIC_BRIDGE_TOOLS.has(def.name)) continue;
        const existing = mergedDefs.get(def.name);
        if (existing) {
          existing.owners.push(rec.alias);
        } else {
          mergedDefs.set(def.name, { def, owners: [rec.alias] });
        }
      }
    }

    const projected = [
      buildSessionInfoTool(),
      buildSessionHandoffTool(sessionHint),
      buildSessionHistoryTool(sessionHint),
      buildSessionSyncTool(sessionHint),
    ];
    for (const { def } of mergedDefs.values()) {
      projected.push(projectDshToolToMcp(def, { sessionHint }));
    }
    return projected;
  }

  function buildSessionNoticeLine(rec, exposedList) {
    const loc = rec.remoteHost ? ` (remote:${rec.remoteHost})` : '';
    const cwdPart = rec.cwd || '(unknown cwd)';
    if (exposedList.length > 1) {
      const aliases = exposedList.map((s) => `${s.alias} (#${s.shortId})`).join(', ');
      return `[DSH Session: ${rec.alias} (#${rec.shortId}) | cwd: ${cwdPart}${loc} | ${exposedList.length} exposed: ${aliases}; pass dsh_session to target another]`;
    }
    return `[DSH Session: ${rec.alias} (#${rec.shortId}) | cwd: ${cwdPart}${loc}]`;
  }

  const mcpServer = createSessionMcpHttpServer({
    port,
    token,
    requireAuth,
    getCatalogEpoch: () => catalogEpoch,
    getServerInfo: () => ({ name: 'DSH Session MCP', version: BRIDGE_VERSION }),
    // De-sessionized static collaboration protocol: avoids cross-session leakage & stale handshake snapshots.
    getInstructions: () => buildStaticInstructions(),
    getHealthMeta: () => {
      const exposed = getExposedRecords();
      const defaultRec = exposed.find((s) => s.isDefault) || exposed[0] || null;
      return {
        mode: 'multi-session-pool',
        exposedCount: exposed.length,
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
        toolCount: getProjectedTools().length,
      };
    },
    listTools: () => getProjectedTools(),
    executeTool: async (toolName, toolArgs, { signal, sessionState }) => {
      const argsObj = (toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs)) ? toolArgs : {};
      const rawTarget = typeof argsObj.dsh_session === 'string' ? argsObj.dsh_session.trim() : '';

      // 1. Built-in read-only `session_info`
      if (toolName === 'session_info') {
        const startedAt = Date.now();
        const callId = `localmcp_${crypto.randomBytes(6).toString('hex')}`;
        const { record, list, error } = resolveExposedTarget(rawTarget);
        if (list.length === 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: '当前没有已接入共享的 DSH 会话。请在 DSH 底部状态条点击「接入本会话」或输入 /localmcp bind。' }],
          };
        }
        if (error || !record) {
          return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
        }
        const defaultRec = list.find((s) => s.isDefault) || list[0];
        const formatSessionPayload = (s) => {
          const sb = getSandboxSummary(getService, s.agent);
          return {
            alias: s.alias,
            sessionId: s.sessionId,
            shortId: s.shortId,
            title: s.title || null,
            cwd: s.cwd || null,
            lastActiveAt: s.lastActiveAt ? new Date(s.lastActiveAt).toISOString() : null,
            ...(s.remoteHost ? { remoteHost: s.remoteHost } : {}),
            isDefault: s.isDefault,
            toolCount: s.toolCount,
            latest_seq: getSessionLatestSeq(s.agent),
            sandboxMode: sb ? sb.sandbox_mode : null,
          };
        };
        const payload = {
          mode: list.length > 1 ? 'multi-session' : 'single-session',
          defaultSession: defaultRec.alias,
          focused: formatSessionPayload(record),
          exposedSessions: list.map(formatSessionPayload),
          routingHint: list.length > 1
            ? 'Pass dsh_session="<alias, shortId, or sessionId>" on any tool call to target a specific exposed DSH session concurrently. Omit dsh_session to use the default session.'
            : 'Single session exposed. You can call tools directly without passing dsh_session.',
        };
        if (sessionState) {
          sessionState.lastContextKey = `${record.sessionId}|${record.cwd}|${record.remoteHost || 'local'}|${list.length}`;
        }
        recordCall({
          id: callId,
          sessionId: record.sessionId,
          sessionAlias: record.alias,
          tool: toolName,
          argsSummary: summarizeArgs(argsObj),
          startedAt,
          durationMs: Date.now() - startedAt,
          status: 'ok',
          error: null,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      }

      // 1b. Built-in read-only `session_handoff` (Phase 1)
      if (toolName === 'session_handoff') {
        const startedAt = Date.now();
        const callId = `localmcp_${crypto.randomBytes(6).toString('hex')}`;
        const { record, list, error } = resolveExposedTarget(rawTarget);
        if (list.length === 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: '当前没有已接入共享的 DSH 会话。请在 DSH 底部状态条点击「接入本会话」或输入 /localmcp bind。' }],
          };
        }
        if (error || !record) {
          return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
        }
        try {
          const payload = await buildSessionHandoff(getService, record, argsObj, { signal });
          if (sessionState) {
            sessionState.lastContextKey = `${record.sessionId}|${record.cwd}|${record.remoteHost || 'local'}|${list.length}`;
          }
          recordCall({
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(argsObj),
            startedAt,
            durationMs: Date.now() - startedAt,
            status: 'ok',
            error: null,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          };
        } catch (err) {
          const msg = (err && err.message) || String(err);
          recordCall({
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(argsObj),
            startedAt,
            durationMs: Date.now() - startedAt,
            status: 'error',
            error: msg,
          });
          return { isError: true, content: [{ type: 'text', text: msg }] };
        }
      }

      // 1c. Built-in read-only `session_history` (Phase 1)
      if (toolName === 'session_history') {
        const startedAt = Date.now();
        const callId = `localmcp_${crypto.randomBytes(6).toString('hex')}`;
        const { record, list, error } = resolveExposedTarget(rawTarget);
        if (list.length === 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: '当前没有已接入共享的 DSH 会话。请在 DSH 底部状态条点击「接入本会话」或输入 /localmcp bind。' }],
          };
        }
        if (error || !record) {
          return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
        }
        try {
          const payload = await extractSessionHistory(getService, record, argsObj);
          recordCall({
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(argsObj),
            startedAt,
            durationMs: Date.now() - startedAt,
            status: 'ok',
            error: null,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          };
        } catch (err) {
          const msg = (err && err.message) || String(err);
          recordCall({
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(argsObj),
            startedAt,
            durationMs: Date.now() - startedAt,
            status: 'error',
            error: msg,
          });
          return { isError: true, content: [{ type: 'text', text: msg }] };
        }
      }

      // 1d. Built-in write-back `session_sync` (Phase 2)
      if (toolName === 'session_sync') {
        const startedAt = Date.now();
        const callId = `localmcp_${crypto.randomBytes(6).toString('hex')}`;
        const { record, list, error } = resolveExposedTarget(rawTarget);
        if (list.length === 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: '当前没有已接入共享的 DSH 会话。请在 DSH 底部状态条点击「接入本会话」或输入 /localmcp bind。' }],
          };
        }
        if (error || !record) {
          return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
        }
        try {
          const payload = handoffStore.recordSync({
            sessionId: record.sessionId,
            alias: record.alias,
            summary: argsObj.summary,
            decisions: argsObj.decisions,
            modified_files: argsObj.modified_files,
            next_steps: argsObj.next_steps,
            source_client: argsObj.source_client || (sessionState && sessionState.clientName) || 'external-mcp',
            mode: argsObj.mode,
          });
          recordCall({
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(argsObj),
            startedAt,
            durationMs: Date.now() - startedAt,
            status: 'ok',
            error: null,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          };
        } catch (err) {
          const msg = (err && err.message) || String(err);
          recordCall({
            id: callId,
            sessionId: record.sessionId,
            sessionAlias: record.alias,
            tool: toolName,
            argsSummary: summarizeArgs(argsObj),
            startedAt,
            durationMs: Date.now() - startedAt,
            status: 'error',
            error: msg,
          });
          return { isError: true, content: [{ type: 'text', text: msg }] };
        }
      }

      // 2. Proxied DSH tool call
      if (excludedSet.has(toolName)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `工具 "${toolName}" 已被 DSH 会话桥接插件禁止对外暴露。` }],
        };
      }

      const { record, list, error } = resolveExposedTarget(rawTarget);
      if (list.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: '当前没有已接入共享的 DSH 会话。请在 DSH 底部状态条点击「接入本会话」或输入 /localmcp bind。' }],
        };
      }
      if (error || !record) {
        return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
      }

      // Verify target session owns the requested tool
      let targetHasTool = true;
      try {
        const targetDefs = ctx.tools.getAll(record.agent) || [];
        targetHasTool = targetDefs.some((d) => d && d.name === toolName);
      } catch (_) { targetHasTool = true; }

      if (!targetHasTool) {
        const owners = [];
        for (const s of list) {
          try {
            const defs = ctx.tools.getAll(s.agent) || [];
            if (defs.some((d) => d && d.name === toolName)) owners.push(s.alias);
          } catch (_) { /* ignore */ }
        }
        const hint = owners.length > 0
          ? `Available in exposed session(s): ${owners.join(', ')}. Retry with dsh_session="${owners[0]}".`
          : 'This tool is not available in any currently exposed DSH session.';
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
      const argsSummary = summarizeArgs(cleanArgs);
      const callRecord = {
        id: callId,
        sessionId: record.sessionId,
        sessionAlias: record.alias,
        tool: toolName,
        argsSummary,
        startedAt,
        durationMs: 0,
        status: 'running',
        error: null,
      };
      recordCall(callRecord);

      try {
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(cleanArgs),
          }],
          agent: record.agent,
          signal,
        });
        const first = batch && Array.isArray(batch.results) ? batch.results[0] : null;
        const execResult = first && first.result ? first.result : null;
        if (!execResult) {
          callRecord.durationMs = Date.now() - startedAt;
          callRecord.status = 'error';
          callRecord.error = 'Empty tool batch result';
          return { isError: true, content: [{ type: 'text', text: 'DSH tool executor returned no result.' }] };
        }

        const attachmentsSvc = getService('attachments');
        const mcpContent = await convertDshBlocksToMcpContent(execResult.content, attachmentsSvc, signal);

        // Prepend compact workspace header on first call or whenever session/cwd/host/pool changes
        const ctxKey = `${record.sessionId}|${record.cwd}|${record.remoteHost || 'local'}|${list.length}`;
        if (sessionState && sessionState.lastContextKey !== ctxKey) {
          mcpContent.unshift({ type: 'text', text: buildSessionNoticeLine(record, list) });
          sessionState.lastContextKey = ctxKey;
        }

        callRecord.durationMs = Date.now() - startedAt;
        callRecord.status = execResult.isError ? 'error' : 'ok';
        callRecord.error = execResult.isError && execResult.error ? execResult.error.message : null;
        handoffStore.recordToolActivity({
          sessionId: record.sessionId,
          alias: record.alias,
          toolName,
          cleanArgs,
          ok: !execResult.isError,
          error: callRecord.error,
        });
        return {
          content: mcpContent,
          ...(execResult.isError ? { isError: true } : {}),
        };
      } catch (err) {
        const msg = (err && err.message) || String(err);
        callRecord.durationMs = Date.now() - startedAt;
        callRecord.status = 'error';
        callRecord.error = msg;
        handoffStore.recordToolActivity({
          sessionId: record.sessionId,
          alias: record.alias,
          toolName,
          cleanArgs,
          ok: false,
          error: msg,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
        };
      }
    },
  });

  function buildBridgeState() {
    const exposed = getExposedRecords();
    const exposedIds = new Set(exposed.map((s) => s.sessionId));
    const defaultRec = exposed.find((s) => s.isDefault) || exposed[0] || null;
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
        exposed: exposedIds.has(info.sessionId),
      }));

    return {
      version: BRIDGE_VERSION,
      mode: 'multi-session-pool',
      listening: mcpServer.listening,
      port: mcpServer.port || port,
      url: mcpServer.url || `http://127.0.0.1:${port}/mcp`,
      requireAuth,
      tokenPreview: maskToken(token),
      defaultSessionId: defaultRec ? defaultRec.sessionId : null,
      defaultAlias: defaultRec ? defaultRec.alias : null,
      exposedCount: exposed.length,
      exposedSessions: exposed.map((s) => ({
        sessionId: s.sessionId,
        shortId: s.shortId,
        alias: s.alias,
        title: s.title,
        cwd: s.cwd,
        dirName: s.dirName,
        lastActiveAt: s.lastActiveAt,
        remoteHost: s.remoteHost,
        isDefault: s.isDefault,
        toolCount: s.toolCount,
        addedAt: s.addedAt,
      })),
      // Legacy summary fields for smooth UI/diagnostic compatibility
      activeSessionId: defaultRec ? defaultRec.sessionId : null,
      activeCwd: defaultRec ? defaultRec.cwd : '',
      toolCount: getProjectedTools().length,
      sessions: live,
      recentCalls: recentCalls.slice(0, 20),
      handoff: handoffStore.getSummary(),
      serverError,
    };
  }

  function exposeSession(sessionId, { makeDefault = false, alias = '' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    const agent = ctx.agents.get(sid);
    if (!agent) throw new Error(`未找到运行中的 DSH 会话：${sid}`);
    pruneDeadExposed();

    const info = describeAgent(agent);
    if (exposedMap.has(sid)) {
      const existing = exposedMap.get(sid);
      if (alias && alias.trim()) {
        existing.alias = allocateAlias(info, alias.trim(), sid);
      }
      if (makeDefault || !defaultSessionId) defaultSessionId = sid;
    } else {
      const assignedAlias = allocateAlias(info, alias.trim());
      exposedMap.set(sid, { sessionId: sid, alias: assignedAlias, addedAt: Date.now() });
      if (makeDefault || !defaultSessionId || exposedMap.size === 1) {
        defaultSessionId = sid;
      }
    }
    bumpEpoch();
    return buildBridgeState();
  }

  function removeSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    if (exposedMap.delete(sid)) {
      if (defaultSessionId === sid) {
        defaultSessionId = exposedMap.keys().next().value || null;
      }
      bumpEpoch();
    }
    return buildBridgeState();
  }

  function setDefaultSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    if (!exposedMap.has(sid)) {
      return exposeSession(sid, { makeDefault: true });
    }
    defaultSessionId = sid;
    bumpEpoch();
    return buildBridgeState();
  }

  function renameSessionAlias(sessionId, rawAlias) {
    const sid = String(sessionId || '').trim();
    const cleaned = String(rawAlias || '').trim();
    if (!sid || !exposedMap.has(sid)) throw new Error('该会话未接入共享池');
    if (!cleaned || !ALIAS_RE.test(cleaned)) {
      throw new Error('别名支持中英文、数字、下划线和短横线（1-32 字符，不能含空格）');
    }
    const lower = cleaned.toLowerCase();
    for (const [otherId, entry] of exposedMap.entries()) {
      if (otherId !== sid && entry.alias.toLowerCase() === lower) {
        throw new Error(`别名 "${cleaned}" 已被其他已共享会话占用`);
      }
    }
    exposedMap.get(sid).alias = cleaned;
    bumpEpoch();
    return buildBridgeState();
  }

  function clearExposed() {
    if (exposedMap.size > 0 || defaultSessionId) {
      exposedMap.clear();
      defaultSessionId = null;
      bumpEpoch();
    }
    return buildBridgeState();
  }

  function rotateToken() {
    token = crypto.randomBytes(24).toString('hex');
    mcpServer.setToken(token);
    if (stateFileRec.file) {
      saveBridgeState(stateFileRec.file, { token, port: mcpServer.port || port });
    }
    return { token, tokenPreview: maskToken(token), url: mcpServer.url || `http://127.0.0.1:${port}/mcp` };
  }

  function handleAgentDisposed(agent) {
    if (!agent) return;
    const id = String(agent.id);
    activityAtMap.delete(id);
    if (exposedMap.delete(id)) {
      if (defaultSessionId === id) {
        defaultSessionId = exposedMap.keys().next().value || null;
      }
      bumpEpoch();
    }
  }

  function recordSessionActivity(sessionId, updatedAt) {
    const sid = String(sessionId || '').trim();
    if (!sid || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return;
    const prev = activityAtMap.get(sid) || 0;
    if (updatedAt > prev) activityAtMap.set(sid, updatedAt);
  }

  function renderHandoffContext(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return '';
    const entry = exposedMap.get(sid);
    return handoffStore.renderContextForSession(sid, entry ? entry.alias : '');
  }

  function handleSessionEvent(sessionOrPayload, maybeEvent) {
    let session = sessionOrPayload;
    let event = maybeEvent;
    if (!event && sessionOrPayload && typeof sessionOrPayload === 'object' && sessionOrPayload.event) {
      session = sessionOrPayload.session;
      event = sessionOrPayload.event;
    }
    if (!session || !event || event.type !== 'turn/end') return false;
    const reason = event.data && event.data.reason;
    if (!reason || reason.kind !== 'completed') return false;
    const sid = session.id || session.sessionId;
    if (!sid) return false;
    return handoffStore.handleSessionTurnCompleted(sid);
  }

  function setSyncMode(mode) {
    handoffStore.setSyncMode(mode);
    return buildBridgeState();
  }

  function clearHandoff(sessionId) {
    if (sessionId && String(sessionId).trim()) {
      handoffStore.clearSession(String(sessionId).trim());
    } else {
      handoffStore.clearAll();
    }
    return buildBridgeState();
  }

  return {
    mcpServer,
    port,
    handoffStore,
    get token() { return token; },
    get serverError() { return serverError; },
    set serverError(val) { serverError = val; },
    stateFile: stateFileRec.file,
    bumpEpoch,
    buildBridgeState,
    exposeSession,
    removeSession,
    setDefaultSession,
    renameSessionAlias,
    clearExposed,
    rotateToken,
    clearRecentCalls: () => { recentCalls.length = 0; return buildBridgeState(); },
    setSyncMode,
    clearHandoff,
    renderHandoffContext,
    handleSessionEvent,
    handleAgentDisposed,
    recordSessionActivity,
    persistStateFile: (activePort) => {
      if (stateFileRec.file) saveBridgeState(stateFileRec.file, { token, port: activePort || port });
    },
  };
}

export function apply(ctx, config = {}) {
  const runtime = createBridgeRuntime(ctx, config);
  const { mcpServer } = runtime;

  // Lifecycle: start loopback HTTP server and tear down on plugin unload
  ctx.effect(() => {
    let disposed = false;
    mcpServer.start()
      .then((info) => {
        if (disposed) {
          mcpServer.close().catch(() => {});
          return;
        }
        runtime.serverError = null;
        runtime.persistStateFile(info.port);
        ctx.logger?.info?.(`[localmcp-bridge] DSH Session MCP listening on ${info.url}`);
      })
      .catch((err) => {
        runtime.serverError = (err && err.message) || String(err);
        ctx.logger?.warn?.(`[localmcp-bridge] failed to start MCP HTTP server on 127.0.0.1:${runtime.port}: ${runtime.serverError}`);
      });

    return () => {
      disposed = true;
      mcpServer.close().catch(() => {});
    };
  }, 'localmcp-bridge: http-server');

  // Observe live agent disposal & tool catalog changes
  ctx.on('agent/disposed', ({ agent }) => runtime.handleAgentDisposed(agent));
  ctx.on('tools/change', () => runtime.bumpEpoch());
  ctx.on('session/event', (session, event) => runtime.handleSessionEvent(session, event));
  ctx.on('api-session/activity', (sessionId, updatedAt) => runtime.recordSessionActivity(sessionId, updatedAt));
  ctx.on('api-session/added', (summary) => {
    if (summary && summary.sessionId && typeof summary.updatedAt === 'number') {
      runtime.recordSessionActivity(summary.sessionId, summary.updatedAt);
    }
  });

  // Phase 2: Register session-scoped dynamic context for Web -> DSH handoff write-back
  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => {
      const sp = scope.get('systemPrompt');
      if (!sp || typeof sp.context !== 'function') return () => {};
      return sp.context({
        name: 'localmcp-external-handoff',
        order: 900,
        text: (assembleCtx) => {
          const sid = assembleCtx && assembleCtx.session && assembleCtx.session.id;
          return runtime.renderHandoffContext(sid);
        },
      });
    }, 'localmcp-bridge: handoff-context');
  });

  // Slash command: /localmcp [status|bind|add|default|unbind|clear|token|rotate|sync]
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.commands.register({
      name: 'localmcp',
      description: '管理 LocalMCP 会话桥接共享池与上下文交接（status / bind / add / default / unbind / clear / token / rotate / sync）',
      input: { hint: '[status|bind|add|default|unbind|clear|token|rotate|sync]' },
      handler: ({ agent, rawInput }) => {
        const parts = String(rawInput || '').trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'status').toLowerCase();
        const extra = parts[1] || '';

        if (sub === 'bind' || sub === 'expose') {
          const st = runtime.exposeSession(agent.id, { makeDefault: true, alias: extra });
          const me = st.exposedSessions.find((s) => s.sessionId === String(agent.id));
          return {
            kind: 'success',
            text: `已将当前 DSH 会话接入共享池并设为默认（别名：${me ? me.alias : agent.id}${me && me.cwd ? ` · ${me.cwd}` : ''}），当前共共享 ${st.exposedCount} 个会话、暴露 ${st.toolCount} 个工具。\nMCP 地址：${st.url}`,
          };
        }
        if (sub === 'add') {
          const st = runtime.exposeSession(agent.id, { makeDefault: false, alias: extra });
          const me = st.exposedSessions.find((s) => s.sessionId === String(agent.id));
          return {
            kind: 'success',
            text: `已将当前 DSH 会话加入共享池（别名：${me ? me.alias : agent.id}，默认会话：${st.defaultAlias || '无'}，共 ${st.exposedCount} 个会话）。`,
          };
        }
        if (sub === 'default') {
          const st = runtime.setDefaultSession(agent.id);
          return {
            kind: 'success',
            text: `已将当前 DSH 会话设为默认目标（别名：${st.defaultAlias}）。`,
          };
        }
        if (sub === 'unbind' || sub === 'remove' || sub === 'stop' || sub === 'pause') {
          const st = runtime.removeSession(agent.id);
          return {
            kind: 'success',
            text: st.exposedCount > 0
              ? `已将当前会话移出共享池（剩余 ${st.exposedCount} 个共享会话，当前默认：${st.defaultAlias}）。`
              : '已移出当前会话，共享池已清空并暂停对外暴露。需要恢复时运行 /localmcp bind。',
          };
        }
        if (sub === 'clear') {
          runtime.clearExposed();
          return { kind: 'success', text: '已清空所有共享会话并暂停向外部 MCP 暴露工具。' };
        }
        if (sub === 'token') {
          return {
            kind: 'success',
            text: `LocalMCP 外部 HTTP 上游配置：\nMCP 地址：${mcpServer.url || `http://127.0.0.1:${runtime.port}/mcp`}\nBearer Token：${runtime.token}`,
          };
        }
        if (sub === 'rotate') {
          const res = runtime.rotateToken();
          return {
            kind: 'success',
            text: `已重新生成 Bearer Token（请同步更新 LocalMCP 中的上游 Token，或在 LocalMCP 后台点击「自动读取本机 DSH 桥接凭据」）：\n${res.token}`,
          };
        }
        if (sub === 'sync') {
          const action = extra.toLowerCase();
          if (action === 'auto' || action === 'manual' || action === 'off') {
            runtime.setSyncMode(action);
            return { kind: 'success', text: `已将外部交接上下文同步模式切换为：${action}` };
          }
          if (action === 'clear') {
            runtime.clearHandoff(agent && agent.id);
            return { kind: 'success', text: '已清空当前会话待注入的外部 MCP 交接缓冲。' };
          }
          if (action === 'preview') {
            const text = runtime.renderHandoffContext(agent && agent.id);
            return {
              kind: 'success',
              text: text || `当前会话暂无待注入的外部交接内容（同步模式：${runtime.handoffStore.syncMode}）。`,
            };
          }
          const sum = runtime.handoffStore.getSummary();
          return {
            kind: 'success',
            text: `外部交接同步模式：${sum.syncMode}（待注入交接单：${sum.pendingSyncs}，待注入活动记录：${sum.pendingActivities}）。\n用法：/localmcp sync [auto|manual|off|preview|clear]`,
          };
        }

        const st = runtime.buildBridgeState();
        const sessionLines = st.exposedSessions.length > 0
          ? st.exposedSessions.map((s) => `  - ${s.alias} (#${s.shortId})${s.isDefault ? '（默认）' : ''} · ${s.cwd || '(无目录)'}${s.remoteHost ? ` [远程:${s.remoteHost}]` : ''} · ${s.toolCount} 工具`)
          : ['  （暂无已接入会话，运行 /localmcp bind 接入当前会话）'];
        return {
          kind: 'success',
          text: [
            `LocalMCP 会话桥接（单 MCP 多会话池）：${st.listening ? '运行中' : `未监听（${st.serverError || '启动中'}）`}`,
            `MCP 地址：${st.url}`,
            `Bearer Token：${st.tokenPreview}（输入 /localmcp token 查看完整令牌）`,
            `已接入共享会话（${st.exposedCount}）：`,
            ...sessionLines,
            `上下文回写同步模式：${st.handoff.syncMode}（待注入：${st.handoff.pendingSyncs} 交接单 / ${st.handoff.pendingActivities} 活动）`,
            `对外暴露工具总数：${st.toolCount}`,
          ].join('\n'),
        };
      },
    }), 'localmcp-bridge: command');
  });

  // Zero-dependency Typert Remote Service for DSH Client UI
  class LocalMcpBridgeRemoteService {
    getState() { return runtime.buildBridgeState(); }
    getToken() { return { token: runtime.token, url: mcpServer.url || `http://127.0.0.1:${runtime.port}/mcp` }; }
    exposeSession(request) {
      return runtime.exposeSession(request && request.sessionId, {
        makeDefault: Boolean(request && request.makeDefault),
        alias: (request && request.alias) || '',
      });
    }
    removeSession(request) { return runtime.removeSession(request && request.sessionId); }
    setDefaultSession(request) { return runtime.setDefaultSession(request && request.sessionId); }
    renameSessionAlias(request) { return runtime.renameSessionAlias(request && request.sessionId, request && request.alias); }
    clearExposed() { return runtime.clearExposed(); }
    bindSession(request) { return runtime.exposeSession(request && request.sessionId, { makeDefault: true }); }
    unbind() { return runtime.clearExposed(); }
    rotateToken() { return runtime.rotateToken(); }
    clearRecentCalls() { return runtime.clearRecentCalls(); }
    setSyncMode(request) { return runtime.setSyncMode(request && request.mode); }
    clearHandoff(request) { return runtime.clearHandoff(request && request.sessionId); }
  }
  const remoteService = new LocalMcpBridgeRemoteService();
  remoteService.typertRemote = Object.freeze({
    service: remoteService,
    serviceKey: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
  });
  ctx.provide(REMOTE_SERVICE_NAME, remoteService);

  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const registrar = scope.get('typert');
      if (!registrar || typeof registrar.register !== 'function') return () => {};
      let disposer = null;
      let stopped = false;
      let timer = null;
      let attempts = 0;

      const tryRegister = () => {
        if (stopped) return;
        try {
          disposer = registrar.register({
            package: PACKAGE_NAME,
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: [...BRIDGE_REMOTE_INVOCATIONS],
          });
        } catch (err) {
          attempts += 1;
          if (attempts < 60 && !stopped) {
            timer = setTimeout(tryRegister, 150);
            if (typeof timer.unref === 'function') timer.unref();
          } else {
            ctx.logger?.warn?.(`[localmcp-bridge] typert registration failed: ${err && err.message ? err.message : String(err)}`);
          }
        }
      };

      tryRegister();
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (typeof disposer === 'function') disposer();
      };
    }, 'localmcp-bridge: typert');
  });
}
