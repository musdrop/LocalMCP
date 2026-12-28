// Loopback MCP session pool: publish real DSH tools and route each call to its owning agent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BRIDGE_VERSION, createSessionMcpHttpServer } from '../mcp-server.js';

const ALIAS_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u;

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

function escapeAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

// Keep the schema stable when sessions change so clients retain per-tool approvals.
const STATIC_DSH_SESSION_HINT = 'Optional target DSH session alias or ID (omit for default session).';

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
    ? `${desc ? `${desc}\n\n` : ''}[DSH Gemini Web Visual Delivery Protocol] Gemini Web receives metadata, not inline pixels. Call read_image for each image, then end this turn without guessing. Queued images upload via CDP after the current turn, in order, with a <dsh-image-manifest source="read_image"> path mapping.`
    : desc;

  return {
    name: toolDef.name,
    description: finalDesc,
    inputSchema: injectedSchema,
    annotations: inferAnnotations(toolDef),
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

    const mergedDefs = new Map();
    for (const rec of exposed) {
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

  const mcpServer = createSessionMcpHttpServer({
    port,
    token,
    requireAuth,
    getCatalogEpoch: () => catalogEpoch,
    getServerInfo: () => ({ name: 'LocalMCP', version: BRIDGE_VERSION }),
    getInstructions: () => '',
    getHealthMeta: ({ authenticated = true } = {}) => {
      const exposed = getExposedRecords();
      const base = {
        mode: 'multi-session-pool',
        exposedCount: exposed.length,
        toolCount: getProjectedTools().length,
      };
      if (!authenticated && requireAuth) {
        return base;
      }
      const defaultRec = exposed.find((s) => s.isDefault) || exposed[0] || null;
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
          content: [{ type: 'text', text: '当前没有已接入的 DSH 会话。请在 DSH 中选择 Gemini Web 模型发消息自动接入，或运行 /gemini bind。' }],
        };
      }
      if (error || !record) {
        return { isError: true, content: [{ type: 'text', text: error || 'Target session not found.' }] };
      }

      // Verify target session owns the requested tool (fail-closed on lookup errors)
      let targetHasTool = false;
      try {
        const targetDefs = ctx.tools.getAll(record.agent) || [];
        targetHasTool = targetDefs.some((d) => d && d.name === toolName);
      } catch (_) { targetHasTool = false; }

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
        const rawExecPromise = (ctx.agents && typeof ctx.agents.withInitiator === 'function')
          ? ctx.agents.withInitiator(record.agent, runExecute)
          : runExecute();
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
            const msg = (err && err.message) || String(err);
            return {
              isError: true,
              error: { message: msg },
              content: [{ type: 'text', text: msg }],
            };
          },
        );
        // Notify live native replay IMMEDIATELY at t=0ms so DSH renders a live "running" tool card
        // while the MCP tool executes, and updates to "completed" the instant replayPromise resolves.
        if (onToolStartedListener) {
          try {
            onToolStartedListener({
              sessionId: record.sessionId,
              sessionAlias: record.alias,
              toolName,
              args: cleanArgs,
              resultPromise: replayPromise,
            });
          } catch (_) { /* non-fatal replay hook */ }
        }

        const batch = await rawExecPromise;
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

        // Deferred native CDP image delivery for `read_image`:
        // Gemini Web's MCP client drops inline MCP image blocks, so queue the resolved local file
        // on the active CDP turn and notify the model of its exact queue order & delivery timing.
        if (toolName === 'read_image' && !execResult.isError && onImageReadListener) {
          try {
            const imgBlock = Array.isArray(execResult.content)
              ? execResult.content.find((b) => b && b.type === 'image' && b.attachment)
              : null;
            let resolvedPath = '';
            if (imgBlock && attachmentsSvc && typeof attachmentsSvc.imageHostPath === 'function') {
              try { resolvedPath = String(attachmentsSvc.imageHostPath(imgBlock.attachment) || '').trim(); } catch (_) { /* ignore */ }
            }
            const rawArgPath = typeof cleanArgs.file_path === 'string' ? cleanArgs.file_path.trim() : '';
            if (!resolvedPath && rawArgPath) {
              resolvedPath = path.isAbsolute(rawArgPath)
                ? rawArgPath
                : (record.cwd ? path.resolve(record.cwd, rawArgPath) : path.resolve(rawArgPath));
            }
            if (resolvedPath) {
              const att = (imgBlock && imgBlock.attachment) || {};
              const qRes = onImageReadListener({
                sessionId: record.sessionId,
                callId,
                path: resolvedPath,
                displayPath: rawArgPath || resolvedPath,
                name: String(att.name || basenameAny(rawArgPath || resolvedPath) || 'image').trim(),
                mimeType: String(att.mediaType || 'image/png').trim(),
                width: Number.isFinite(att.width) ? att.width : 0,
                height: Number.isFinite(att.height) ? att.height : 0,
                bytes: Number.isFinite(att.bytes) ? att.bytes : 0,
                source: 'read_image',
              });
              if (qRes && qRes.queued) {
                mcpContent.push({
                  type: 'text',
                  text: [
                    `<dsh-image-delivery-notice status="queued" queue_position="${qRes.position}" delivery_timing="after-current-turn" call_id="${escapeAttr(callId)}">`,
                    `path="${escapeAttr(rawArgPath || resolvedPath)}"`,
                    `说明: MCP 返回值在 Gemini Web 中无法直接呈现像素，本图片已按序加入本轮 CDP 原生上传队列（第 ${qRes.position} 张）。请先结束本轮回复（无需猜测图片内容），本轮结束后桥接器将自动按序上传全部已排队图片并附带 <dsh-image-manifest source="read_image"> 路径映射清单供你继续分析。`,
                    '</dsh-image-delivery-notice>',
                  ].join('\n'),
                });
              }
            }
          } catch (_) { /* non-fatal image queue hook */ }
        }

        if (list.length > 1 && !rawTarget) {
          mcpContent.unshift({
            type: 'text',
            text: `<dsh-routing-warning exposed_count="${list.length}" default_session="${escapeAttr(record.alias)}" short_id="${escapeAttr(record.shortId)}">已使用默认会话 ${record.alias}。请显式传入 dsh_session 指定目标会话。</dsh-routing-warning>`,
          });
        }

        callRecord.durationMs = Date.now() - startedAt;
        callRecord.status = execResult.isError ? 'error' : 'ok';
        callRecord.error = execResult.isError && execResult.error ? execResult.error.message : null;
        return {
          content: mcpContent,
          ...(execResult.isError ? { isError: true } : {}),
        };
      } catch (err) {
        const msg = (err && err.message) || String(err);
        callRecord.durationMs = Date.now() - startedAt;
        callRecord.status = 'error';
        callRecord.error = msg;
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

  return {
    mcpServer,
    port,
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
    handleAgentDisposed,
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
