// DeepSeek Harness Host plugin: LocalMCP Session Bridge.
// Exposes an active DSH session's real toolset (ctx.tools.getAll + ctx.tools.execute)
// over a loopback-only Streamable HTTP MCP endpoint for LocalMCP Gateway.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import z from '@deepseek-ai/schemastery';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

import { BRIDGE_VERSION, createSessionMcpHttpServer } from './mcp-server.js';
import { BRIDGE_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from './rpc-contract.js';

export const name = PACKAGE_NAME;
export const inject = ['agents', 'tools'];

export const Config = z.object({
  port: z.number().int().min(0).max(65535).default(19876).description('Loopback HTTP port for the DSH Session MCP server (127.0.0.1 only).'),
  autoBindLatest: z.boolean().default(true).description('Automatically follow the latest live DSH session when not pinned to a specific session.'),
  requireAuth: z.boolean().default(true).description('Require Authorization: Bearer <token> on /mcp requests.'),
  excludedTools: z.array(z.string()).default(['plugin_manager']).description('DSH tool names excluded from external MCP exposure.'),
});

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

function resolveBridgeStateFile() {
  const home = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(os.homedir(), '.dsh');
  return path.join(home, 'localmcp-session-bridge.json');
}

function loadOrCreateBridgeState() {
  const file = resolveBridgeStateFile();
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token.length >= 32) {
        return { file, token: parsed.token };
      }
    }
  } catch (_) { /* regenerate below */ }

  const token = crypto.randomBytes(24).toString('hex');
  saveBridgeState(file, { token });
  return { file, token };
}

function saveBridgeState(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (_) {
      fs.writeFileSync(file, JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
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

function projectDshToolToMcp(toolDef) {
  const params = (toolDef && toolDef.parameters && typeof toolDef.parameters === 'object')
    ? toolDef.parameters
    : { type: 'object', properties: {} };
  return {
    name: toolDef.name,
    description: typeof toolDef.description === 'string' ? toolDef.description : '',
    inputSchema: params,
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

export function apply(ctx, config = {}) {
  const port = Number.isInteger(config.port) ? config.port : 19876;
  const requireAuth = config.requireAuth !== false;
  const excludedSet = new Set(Array.isArray(config.excludedTools) ? config.excludedTools : ['plugin_manager']);
  const stateFileRec = loadOrCreateBridgeState();

  let token = stateFileRec.token;
  let bindingMode = config.autoBindLatest === false ? 'unbound' : 'auto'; // 'pinned' | 'auto' | 'unbound'
  let pinnedSessionId = null;
  let latestActiveSessionId = null;
  let catalogEpoch = 1;
  let serverError = null;
  const recentCalls = [];
  const MAX_RECENT_CALLS = 40;

  function bumpEpoch() {
    catalogEpoch += 1;
  }

  function recordCall(rec) {
    recentCalls.unshift(rec);
    if (recentCalls.length > MAX_RECENT_CALLS) recentCalls.length = MAX_RECENT_CALLS;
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
    try {
      const meta = agent && agent.session && agent.session.header && agent.session.header.meta;
      return !(meta && meta.parentSession);
    } catch (_) {
      return true;
    }
  }

  function getAgentCwd(agent) {
    try {
      const meta = agent && agent.session && agent.session.header && agent.session.header.meta;
      return (meta && typeof meta.cwd === 'string') ? meta.cwd : '';
    } catch (_) {
      return '';
    }
  }

  function resolveTargetAgent() {
    if (bindingMode === 'unbound') return null;
    if (bindingMode === 'pinned') {
      if (!pinnedSessionId) return null;
      return ctx.agents.get(pinnedSessionId) || null;
    }
    // bindingMode === 'auto'
    if (latestActiveSessionId) {
      const direct = ctx.agents.get(latestActiveSessionId);
      if (direct) return direct;
    }
    const live = listLiveAgents();
    const roots = live.filter(isRootAgent);
    const chosen = (roots.length > 0 ? roots[roots.length - 1] : live[live.length - 1]) || null;
    if (chosen) latestActiveSessionId = String(chosen.id);
    return chosen;
  }

  function getToolsForTarget() {
    const agent = resolveTargetAgent();
    if (!agent) return [];
    try {
      const defs = ctx.tools.getAll(agent) || [];
      return defs
        .filter((def) => def && typeof def.name === 'string' && !excludedSet.has(def.name))
        .map(projectDshToolToMcp);
    } catch (err) {
      ctx.logger?.warn?.(`[localmcp-bridge] failed to list tools for agent ${agent.id}: ${err && err.message ? err.message : String(err)}`);
      return [];
    }
  }

  const mcpServer = createSessionMcpHttpServer({
    port,
    token,
    requireAuth,
    getCatalogEpoch: () => catalogEpoch,
    getServerInfo: () => {
      const agent = resolveTargetAgent();
      const suffix = agent ? ` (${String(agent.id).slice(0, 12)})` : '';
      return { name: `DSH Session MCP${suffix}`, version: BRIDGE_VERSION };
    },
    getInstructions: () => {
      const agent = resolveTargetAgent();
      if (!agent) {
        return 'DSH Session MCP Bridge is running, but no DSH session is currently bound. Open DeepSeek Harness and click "Bind this session" or run /localmcp bind.';
      }
      const cwd = getAgentCwd(agent);
      return [
        `Connected to live DeepSeek Harness session "${agent.id}"${cwd ? ` (cwd: ${cwd})` : ''}.`,
        'All tool calls execute inside this DSH session environment and obey DSH sandbox/approval rules.',
      ].join('\n');
    },
    getHealthMeta: () => {
      const agent = resolveTargetAgent();
      return {
        bindingMode,
        boundSessionId: agent ? String(agent.id) : null,
        pinnedSessionId,
        toolCount: getToolsForTarget().length,
      };
    },
    listTools: () => getToolsForTarget(),
    executeTool: async (toolName, toolArgs, { signal }) => {
      const agent = resolveTargetAgent();
      if (!agent) {
        return {
          isError: true,
          content: [{ type: 'text', text: '当前 DSH 会话桥接未绑定任何活跃会话。请在 DSH 中点击「绑定本会话」或输入 /localmcp bind。' }],
        };
      }
      if (excludedSet.has(toolName)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `工具 "${toolName}" 已被 DSH 会话桥接插件禁止对外暴露。` }],
        };
      }

      const callId = `localmcp_${crypto.randomBytes(6).toString('hex')}`;
      const startedAt = Date.now();
      const argsSummary = summarizeArgs(toolArgs);
      const record = {
        id: callId,
        sessionId: String(agent.id),
        tool: toolName,
        argsSummary,
        startedAt,
        durationMs: 0,
        status: 'running',
        error: null,
      };
      recordCall(record);

      try {
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(toolArgs || {}),
          }],
          agent,
          signal,
        });
        const first = batch && Array.isArray(batch.results) ? batch.results[0] : null;
        const execResult = first && first.result ? first.result : null;
        if (!execResult) {
          record.durationMs = Date.now() - startedAt;
          record.status = 'error';
          record.error = 'Empty tool batch result';
          return { isError: true, content: [{ type: 'text', text: 'DSH tool executor returned no result.' }] };
        }

        const attachmentsSvc = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined;
        const mcpContent = await convertDshBlocksToMcpContent(execResult.content, attachmentsSvc, signal);
        record.durationMs = Date.now() - startedAt;
        record.status = execResult.isError ? 'error' : 'ok';
        record.error = execResult.isError && execResult.error ? execResult.error.message : null;
        return {
          content: mcpContent,
          ...(execResult.isError ? { isError: true } : {}),
        };
      } catch (err) {
        const msg = (err && err.message) || String(err);
        record.durationMs = Date.now() - startedAt;
        record.status = 'error';
        record.error = msg;
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
        };
      }
    },
  });

  function buildBridgeState() {
    const target = resolveTargetAgent();
    const live = listLiveAgents().map((a) => ({
      id: String(a.id),
      cwd: getAgentCwd(a),
      isRoot: isRootAgent(a),
    }));
    return {
      version: BRIDGE_VERSION,
      listening: mcpServer.listening,
      port: mcpServer.port || port,
      url: mcpServer.url || `http://127.0.0.1:${port}/mcp`,
      requireAuth,
      tokenPreview: maskToken(token),
      bindingMode,
      pinnedSessionId,
      activeSessionId: target ? String(target.id) : null,
      activeCwd: target ? getAgentCwd(target) : '',
      toolCount: getToolsForTarget().length,
      sessions: live,
      recentCalls: recentCalls.slice(0, 20),
      serverError,
    };
  }

  function bindToSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    const agent = ctx.agents.get(sid);
    if (!agent) throw new Error(`未找到运行中的 DSH 会话：${sid}`);
    bindingMode = 'pinned';
    pinnedSessionId = sid;
    latestActiveSessionId = sid;
    bumpEpoch();
    return buildBridgeState();
  }

  function setAutoMode() {
    bindingMode = 'auto';
    pinnedSessionId = null;
    bumpEpoch();
    return buildBridgeState();
  }

  function unbindSession() {
    bindingMode = 'unbound';
    pinnedSessionId = null;
    bumpEpoch();
    return buildBridgeState();
  }

  function rotateToken() {
    token = crypto.randomBytes(24).toString('hex');
    mcpServer.setToken(token);
    saveBridgeState(stateFileRec.file, { token });
    return { token, tokenPreview: maskToken(token), url: mcpServer.url || `http://127.0.0.1:${port}/mcp` };
  }

  // Lifecycle: start loopback HTTP server and tear down on plugin unload
  ctx.effect(() => {
    let disposed = false;
    mcpServer.start()
      .then((info) => {
        if (disposed) {
          mcpServer.close().catch(() => {});
          return;
        }
        serverError = null;
        ctx.logger?.info?.(`[localmcp-bridge] DSH Session MCP listening on ${info.url}`);
      })
      .catch((err) => {
        serverError = (err && err.message) || String(err);
        ctx.logger?.warn?.(`[localmcp-bridge] failed to start MCP HTTP server on 127.0.0.1:${port}: ${serverError}`);
      });

    return () => {
      disposed = true;
      mcpServer.close().catch(() => {});
    };
  }, 'localmcp-bridge: http-server');

  // Observe live agent creation/disposal to track latest root session & notify catalog change
  ctx.on('agent/created', ({ agent }) => {
    if (agent && isRootAgent(agent)) {
      latestActiveSessionId = String(agent.id);
      if (bindingMode === 'auto') bumpEpoch();
    }
  });
  ctx.on('agent/disposed', ({ agent }) => {
    if (!agent) return;
    const id = String(agent.id);
    if (pinnedSessionId === id) {
      pinnedSessionId = null;
      if (bindingMode === 'pinned') bindingMode = 'unbound';
      bumpEpoch();
    }
    if (latestActiveSessionId === id) {
      latestActiveSessionId = null;
      if (bindingMode === 'auto') bumpEpoch();
    }
  });
  ctx.on('tools/change', () => bumpEpoch());

  // Slash command: /localmcp [status|bind|auto|unbind|token|rotate]
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.commands.register({
      name: 'localmcp',
      description: '管理 LocalMCP 会话桥接（status / bind / auto / unbind / token / rotate）',
      input: { hint: '[status|bind|auto|unbind|token|rotate]' },
      handler: ({ agent, rawInput }) => {
        const sub = String(rawInput || '').trim().toLowerCase() || 'status';
        if (sub === 'bind') {
          const st = bindToSession(agent.id);
          return {
            kind: 'success',
            text: `已将外部 MCP 绑定到当前 DSH 会话（${st.activeSessionId}），可用工具 ${st.toolCount} 个。\n本机上游地址：${st.url}`,
          };
        }
        if (sub === 'auto') {
          const st = setAutoMode();
          return {
            kind: 'success',
            text: `已切换为「自动跟随最新会话」模式（当前目标：${st.activeSessionId || '无'}，可用工具 ${st.toolCount} 个）。`,
          };
        }
        if (sub === 'unbind' || sub === 'stop' || sub === 'pause') {
          unbindSession();
          return { kind: 'success', text: '已解绑并暂停向外部 MCP 暴露工具。需要恢复时运行 /localmcp bind。' };
        }
        if (sub === 'token') {
          return {
            kind: 'success',
            text: `LocalMCP 外部 HTTP 上游配置：\nURL: ${mcpServer.url || `http://127.0.0.1:${port}/mcp`}\nBearer Token: ${token}`,
          };
        }
        if (sub === 'rotate') {
          const res = rotateToken();
          return {
            kind: 'success',
            text: `已重新生成 Bearer Token（请同步更新 LocalMCP 中的上游 Token）：\n${res.token}`,
          };
        }
        const st = buildBridgeState();
        return {
          kind: 'success',
          text: [
            `LocalMCP 会话桥接：${st.listening ? '运行中' : `未监听（${st.serverError || '启动中'}）`}`,
            `上游 MCP URL：${st.url}`,
            `Bearer Token：${st.tokenPreview}（输入 /localmcp token 查看完整令牌）`,
            `绑定模式：${st.bindingMode === 'pinned' ? '已锁定指定会话' : (st.bindingMode === 'auto' ? '自动跟随最新会话' : '已解绑暂停')}`,
            `当前目标会话：${st.activeSessionId || '无'}${st.activeCwd ? ` (${st.activeCwd})` : ''}`,
            `对外暴露工具数：${st.toolCount}`,
          ].join('\n'),
        };
      },
    }), 'localmcp-bridge: command');
  });

  // Typert Remote Service for DSH Client UI
  class LocalMcpBridgeRemoteService extends TypertRemoteService {
    constructor(hostCtx) {
      super(hostCtx, REMOTE_SERVICE_NAME);
    }
    getState() { return buildBridgeState(); }
    getToken() { return { token, url: mcpServer.url || `http://127.0.0.1:${port}/mcp` }; }
    bindSession(req) { return bindToSession(req && req.sessionId); }
    setAutoMode() { return setAutoMode(); }
    unbind() { return unbindSession(); }
    rotateToken() { return rotateToken(); }
    clearRecentCalls() { recentCalls.length = 0; return buildBridgeState(); }
  }

  ctx.plugin(LocalMcpBridgeRemoteService);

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
