import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { importHost } from './helpers/import-agent.mjs';

import {
  classifyConfigChanges,
  createDefaultConfig,
  mergeConfigPatch,
  normalizeConfig,
  sanitizeConfigForExport,
} from '../src/config.mjs';
import { startLocalMcpHost } from '../src/host.mjs';
import { createSessionMcpHttpServer } from '../dsh-plugin/mcp-server.js';
import {
  BRIDGE_VERSION,
  apply as applyBridgePlugin,
  createBridgeRuntime,
  createWebTurnWriter,
} from '../dsh-plugin/index.js';
import {
  DEFAULT_BINDING_EXPIRE_MS,
  DEFAULT_DORMANT_AFTER_MS,
  DEFAULT_MAX_ACTIVE_SESSIONS,
} from '../dsh-plugin/bridge/session-pool.js';
import {
  BRIDGE_REMOTE_INVOCATIONS,
  BRIDGE_RPC_METHODS,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
  buildBridgeRemoteInvocations,
} from '../dsh-plugin/rpc-contract.js';
import {
  GEMINI_CDP_MODEL_ID,
  GEMINI_CDP_PROVIDER_ID,
  GEMINI_WEB_MODEL_PREFIX,
  assertLoopbackWsUrl,
  buildCheckLoginStateScript,
  buildClickMentionOptionScript,
  buildClickModelOptionScript,
  buildDetectModelSwitcherScript,
  buildFocusInputScript,
  buildGeminiOutboundPrompt,
  buildOpenModelMenuScript,
  buildReadConversationTurnsScript,
  buildReadModelMenuOptionsScript,
  buildReadResponseScript,
  buildReadyAndBaselineScript,
  buildWebModelId,
  classifyLlmRequest,
  commitCompletedDshTurn,
  commitPulledWebTurns,
  computeStreamingTextDelta,
  createGeminiBindingStore,
  createGeminiCdpLlmAdapter,
  escapeXmlTagContent,
  extractGeminiAccountIndex,
  extractGeminiChatId,
  extractMidTurnInjections,
  findBindingOwnerByChatId,
  formatImageDeliveryManifest,
  formatQueuedInjectionsPrompt,
  isDeepFrozenLoopRequest,
  isGeminiBlankAppUrl,
  isGeminiChatUrl,
  isPassiveSnapshotInjection,
  isSyntheticSystemUserMessage,
  isToolContinuationMessages,
  launchDedicatedChrome,
  normalizeCdpUrl,
  parseWebModelLabel,
  prepareUploadFiles,
  reconcileSyncLedger,
  resolveDedicatedChromeProfileDir,
  selectMatchingGeminiTab,
  stripDshPromptWrappers,
  uploadImagesToComposer,
} from '../dsh-plugin/gemini-cdp-llm.js';
import { createAuxiliaryModelRouter } from '../dsh-plugin/llm/router.js';
import { hashText, normalizeForHash } from '../dsh-plugin/sync/envelope.js';

// Expand Windows 8.3 temp paths just as the profile guard's async realpath does.
const tempBase = fs.realpathSync.native(os.tmpdir());
let fixtureRoot;
function makeTempDir(prefix) {
  fixtureRoot ??= fs.mkdtempSync(path.join(tempBase, 'lmcp-bridge-'));
  return fs.mkdtempSync(path.join(fixtureRoot, prefix));
}

// Per-test shutdown hooks can flush state and bindings. Remove the tree last.
after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3 });
});

async function rpcPost(url, bearerToken, body, extraHeaders = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

async function adminApi(host, method, pathname, body) {
  const res = await fetch(`${host.panelBaseUrl}${pathname}`, {
    method,
    headers: {
      'X-LocalMCP-Admin': host.adminToken,
      Origin: host.panelBaseUrl,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('config.kernel normalizes, classifies hot vs restart changes, replaces maps, and redacts export secrets', () => {
  const def = createDefaultConfig();
  assert.equal(def.kernel.type, 'builtin');
  assert.equal(def.kernel.gateway.approvalMode, 'upstream');

  assert.throws(
    () => normalizeConfig({ kernel: { type: 'grpc' } }, { strict: true }),
    /kernel\.type/,
  );
  assert.throws(
    () => normalizeConfig({ kernel: { http: { url: 'ftp://example.com' } } }, { strict: true }),
    /http:\/\/ 或 https:\/\//,
  );
  assert.throws(
    () => normalizeConfig({ kernel: { gateway: { approvalMode: 'bogus' } } }, { strict: true }),
    /approvalMode/,
  );

  const step1 = mergeConfigPatch(def, {
    kernel: {
      type: 'http',
      http: {
        url: 'http://127.0.0.1:19876/mcp',
        bearerToken: 'super-secret-upstream-token',
        headers: { 'X-Api-Key': 'topsecret', 'X-App': 'dsh' },
      },
      stdio: {
        env: { SECRET_ENV: '123' },
      },
    },
  });
  const diff1 = classifyConfigChanges(def, step1);
  assert.ok(diff1.mcpRestart.includes('kernel.type'));
  assert.ok(diff1.mcpRestart.includes('kernel.http'));

  // Replacing headers map deletes removed keys cleanly
  const step2 = mergeConfigPatch(step1, {
    kernel: {
      http: { headers: { 'X-App': 'dsh-v2' } },
      gateway: { readOnlyOnly: true, disabledTools: ['pwsh'], approvalMode: 'non_readonly' },
    },
  });
  assert.deepEqual(step2.kernel.http.headers, { 'X-App': 'dsh-v2' });
  const diff2 = classifyConfigChanges(step1, step2);
  assert.ok(diff2.hot.includes('kernel.gateway'));

  // Pure gateway changes do NOT require MCP restart
  const step3 = mergeConfigPatch(step2, {
    kernel: { gateway: { readOnlyOnly: false, approvalMode: 'all' } },
  });
  const diff3 = classifyConfigChanges(step2, step3);
  assert.deepEqual(diff3.mcpRestart, []);
  assert.ok(diff3.hot.includes('kernel.gateway'));

  // Export redacts secrets
  const exported = sanitizeConfigForExport(step1);
  assert.equal(exported.kernel.http.bearerToken, '');
  assert.equal(exported.kernel.http.headers['X-Api-Key'], '');
  assert.equal(exported.kernel.http.headers['X-App'], 'dsh');
  assert.deepEqual(exported.kernel.stdio.env, {});
});

test('LocalMCP External HTTP Kernel proxies DSH Session MCP Bridge end-to-end with governance, rich images, approvals & hot-switch', async (t) => {
  const stateDir = makeTempDir('localmcp-ext-http-state-');
  const workspaceDir = makeTempDir('localmcp-ext-http-ws-');

  const bridgeToken = 'dsh-bridge-test-token-1234567890abcdef';
  let sessionMode = 'session-A';
  let catalogEpoch = 1;
  const executedCalls = [];

  const dshBridge = createSessionMcpHttpServer({
    port: 0,
    token: bridgeToken,
    requireAuth: true,
    getCatalogEpoch: () => catalogEpoch,
    getServerInfo: () => ({ name: `DSH Session MCP (${sessionMode})`, version: '0.1.0' }),
    getHealthMeta: () => ({ boundSessionId: sessionMode, bindingMode: 'pinned' }),
    listTools: () => {
      const base = [
        {
          name: 'dsh_read',
          description: 'Read a file from DSH session',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: 'dsh_write',
          description: 'Write a file in DSH session',
          inputSchema: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        {
          name: 'dsh_screenshot',
          description: 'Capture desktop screenshot via DSH CUA',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
      ];
      if (sessionMode === 'session-B') {
        base.push({
          name: 'dsh_remote_ssh',
          description: 'Remote SSH tool in session B',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        });
      }
      return base;
    },
    executeTool: async (name, args) => {
      executedCalls.push({ sessionMode, name, args });
      if (name === 'dsh_read') {
        return { content: [{ type: 'text', text: `[${sessionMode}] read:${args.path}` }] };
      }
      if (name === 'dsh_write') {
        return { content: [{ type: 'text', text: `[${sessionMode}] wrote:${args.content}` }] };
      }
      if (name === 'dsh_screenshot') {
        return {
          content: [
            { type: 'text', text: 'Captured 1x1 PNG' },
            { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', mimeType: 'image/png' },
          ],
        };
      }
      if (name === 'dsh_remote_ssh') {
        return { content: [{ type: 'text', text: 'ssh-ok' }] };
      }
      return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] };
    },
  });

  const bridgeInfo = await dshBridge.start();
  t.after(() => dshBridge.close());

  // Unauthorized direct call to DSH bridge must return 401
  const unauth = await rpcPost(bridgeInfo.url, 'wrong-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(unauth.status, 401);

  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir,
    autoStartMcp: false,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0, authEnabled: true },
      publishing: { provider: 'none' },
      kernel: {
        type: 'http',
        http: {
          url: bridgeInfo.url,
          bearerToken: bridgeToken,
          timeoutMs: 15000,
        },
        gateway: {
          readOnlyOnly: false,
          disabledTools: [],
          approvalMode: 'upstream',
        },
      },
    },
    saveOverrides: true,
  });
  t.after(() => host.close());

  // 1. Test connection probe BEFORE starting MCP
  const probeOk = await adminApi(host, 'POST', '/api/kernel/test', {
    kernel: { type: 'http', http: { url: bridgeInfo.url, bearerToken: bridgeToken } },
  });
  assert.equal(probeOk.status, 200);
  assert.equal(probeOk.json.data.ok, true);
  assert.equal(probeOk.json.data.toolCount, 3);

  const probeBad = await adminApi(host, 'POST', '/api/kernel/test', {
    kernel: { type: 'http', http: { url: bridgeInfo.url, bearerToken: 'bad-token' } },
  });
  assert.equal(probeBad.status, 200);
  assert.equal(probeBad.json.data.ok, false);

  // 2. Start LocalMCP with external HTTP kernel
  const started = await adminApi(host, 'POST', '/api/mcp/start', {});
  assert.equal(started.status, 200);
  const st = started.json.data.status;
  assert.equal(st.kernelType, 'http');
  assert.equal(st.kernel.connected, true);
  assert.equal(st.tools.length, 3);

  const mcpUrl = st.mcp.endpointUrl;
  const ownerToken = st.ownerToken;

  // 3. /health reports product='localmcp' and kernelType='http'
  const healthRes = await fetch(st.mcp.healthUrl);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.product, 'localmcp');
  assert.equal(healthJson.kernelType, 'http');
  assert.equal(healthJson.upstream.connected, true);

  // 4. initialize + tools/list + lossless rich image tools/call
  const initRes = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gemini-web', version: '1.0' } },
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.serverInfo.name, 'LocalMCP');
  assert.equal(initRes.json.result.serverInfo.title, 'LocalMCP');

  const listRes = await rpcPost(mcpUrl, ownerToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(listRes.json.result.tools.map((x) => x.name), ['dsh_read', 'dsh_write', 'dsh_screenshot']);

  const imgCall = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'dsh_screenshot', arguments: {} },
  });
  assert.equal(imgCall.json.result.isError, undefined);
  assert.equal(imgCall.json.result.content.length, 2);
  assert.equal(imgCall.json.result.content[1].type, 'image');
  assert.equal(imgCall.json.result.content[1].mimeType, 'image/png');

  // 5. Hot-enable readOnlyOnly guardrail -> hides and blocks dsh_write immediately
  const roPatch = await adminApi(host, 'POST', '/api/config', { kernel: { gateway: { readOnlyOnly: true } } });
  assert.equal(roPatch.status, 200);
  assert.deepEqual(roPatch.json.data.pendingMcpRestart, []);

  const listRo = await rpcPost(mcpUrl, ownerToken, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
  assert.deepEqual(listRo.json.result.tools.map((x) => x.name), ['dsh_read', 'dsh_screenshot']);

  const blockedWrite = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'dsh_write', arguments: { content: 'nope' } },
  });
  assert.equal(blockedWrite.json.result.isError, true);
  assert.match(blockedWrite.json.result.content[0].text, /READONLY_BLOCKED/);

  // 6. Turn off readOnlyOnly, enable gateway approvalMode='non_readonly' -> dsh_write waits for approval
  await adminApi(host, 'POST', '/api/config', {
    kernel: { gateway: { readOnlyOnly: false, approvalMode: 'non_readonly', disabledTools: ['dsh_screenshot'] } },
  });

  // Disabled tool is rejected immediately
  const disabledCall = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'dsh_screenshot', arguments: {} },
  });
  assert.equal(disabledCall.json.result.isError, true);
  assert.match(disabledCall.json.result.content[0].text, /TOOL_DISABLED/);

  // Non-readonly tool pauses for local gateway approval (with argsPreview)
  const pendingWritePromise = rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'dsh_write', arguments: { content: 'approved-payload' } },
  });

  let approvalItem = null;
  for (let i = 0; i < 40; i++) {
    const appRes = await adminApi(host, 'GET', '/api/approvals');
    if (appRes.json.data.approvals.length > 0) {
      approvalItem = appRes.json.data.approvals[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(approvalItem, 'Expected pending gateway approval item');
  assert.equal(approvalItem.tool, 'dsh_write');
  assert.match(approvalItem.argsPreview, /approved-payload/);

  await adminApi(host, 'POST', '/api/approvals/resolve', { id: approvalItem.id, decision: 'approve' });
  const approvedWrite = await pendingWritePromise;
  assert.equal(approvedWrite.json.result.isError, undefined);
  assert.equal(approvedWrite.json.result.content[0].text, '[session-A] wrote:approved-payload');

  // 7. Hot-switch bound DSH session (session-A -> session-B) & refresh tools
  sessionMode = 'session-B';
  catalogEpoch += 1;
  const refreshed = await adminApi(host, 'POST', '/api/kernel/refresh', {});
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.json.data.toolCatalog.some((x) => x.name === 'dsh_remote_ssh'));

  const sshCall = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'dsh_remote_ssh', arguments: {} },
  });
  assert.equal(sshCall.json.result.content[0].text, 'ssh-ok');

  // 8. Audit log recorded external calls
  const auditRes = await adminApi(host, 'GET', '/api/audit?limit=20');
  assert.ok(auditRes.json.data.entries.some((e) => e.tool === 'dsh_write' && e.ok === true && e.kernelType === 'http'));

  // 9. Kill switch pauses MCP and turns on readOnlyOnly for external kernel
  const killRes = await adminApi(host, 'POST', '/api/mcp/kill-switch', {});
  assert.equal(killRes.status, 200);
  assert.equal(killRes.json.data.status.mcp.paused, true);
  assert.equal(killRes.json.data.status.config.kernel.gateway.readOnlyOnly, true);
});

test('LocalMCP External Stdio Kernel spawns child MCP server, proxies calls, and shuts down cleanly', async (t) => {
  const stateDir = makeTempDir('localmcp-ext-stdio-state-');
  const workspaceDir = makeTempDir('localmcp-ext-stdio-ws-');
  const mockScript = path.join(workspaceDir, 'mock-stdio-mcp.mjs');
  fs.writeFileSync(mockScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'Mock Stdio MCP', version: '1.0.0' },
        instructions: 'Use echo_stdio for tests.',
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'echo_stdio',
            description: 'Echo message back',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'mutate_stdio',
            description: 'Non-readonly action',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: false },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const text = (msg.params && msg.params.arguments && msg.params.arguments.text) || '';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: 'STDIO:' + text + ':' + (process.env.TEST_STDIO_TAG || '') }],
      },
    }) + '\\n');
  }
});
`, 'utf8');

  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir,
    autoStartMcp: false,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0, authEnabled: true },
      publishing: { provider: 'none' },
      kernel: {
        type: 'stdio',
        stdio: {
          command: process.execPath,
          args: [mockScript],
          cwd: workspaceDir,
          env: { TEST_STDIO_TAG: 'v04' },
          timeoutMs: 15000,
        },
        gateway: {
          readOnlyOnly: true,
          approvalMode: 'upstream',
        },
      },
    },
    saveOverrides: true,
  });
  t.after(() => host.close());

  const probe = await adminApi(host, 'POST', '/api/kernel/test', {});
  assert.equal(probe.status, 200);
  assert.equal(probe.json.data.ok, true);
  assert.equal(probe.json.data.serverInfo.name, 'Mock Stdio MCP');
  assert.equal(probe.json.data.toolCount, 2);

  const started = await adminApi(host, 'POST', '/api/mcp/start', {});
  assert.equal(started.status, 200);
  const st = started.json.data.status;
  assert.equal(st.kernelType, 'stdio');
  assert.equal(st.kernel.connected, true);
  // readOnlyOnly=true filters out mutate_stdio
  assert.deepEqual(st.tools, ['echo_stdio']);

  const callRes = await rpcPost(st.mcp.endpointUrl, st.ownerToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'echo_stdio', arguments: { text: 'hello' } },
  });
  assert.equal(callRes.json.result.content[0].text, 'STDIO:hello:v04');

  const stopped = await adminApi(host, 'POST', '/api/mcp/stop', {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.data.status.mcp.running, false);
});

test('LocalMCP multi-slot routing (/r/<slot>/mcp), RFC 9728 path-scoped OAuth, hot-mount & DSH auto-detect', async (t) => {
  const stateDir = makeTempDir('localmcp-slots-state-');
  const wsMain = makeTempDir('localmcp-slots-main-');
  const wsDocs = makeTempDir('localmcp-slots-docs-');
  const dshHome = makeTempDir('localmcp-slots-dshhome-');
  fs.writeFileSync(path.join(wsMain, 'main.txt'), 'MAIN_SLOT_CONTENT', 'utf8');
  fs.writeFileSync(path.join(wsDocs, 'doc.txt'), 'DOCS_SLOT_CONTENT', 'utf8');

  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  });

  // Start an upstream HTTP MCP bridge and write its local discovery file under DSH_HOME
  const upToken = 'slot-upstream-token-0123456789abcdef0123456789ab';
  const upstream = createSessionMcpHttpServer({
    port: 0,
    token: upToken,
    getHealthMeta: () => ({ exposedCount: 2 }),
    listTools: () => [{
      name: 'slot_echo',
      description: 'Echo from upstream slot',
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    }],
    executeTool: async (name, args) => ({
      content: [{ type: 'text', text: `UPSTREAM:${name}:${args.msg || ''}` }],
    }),
  });
  const upInfo = await upstream.start();
  t.after(() => upstream.close());
  fs.writeFileSync(
    path.join(dshHome, 'localmcp-session-bridge.json'),
    JSON.stringify({ token: upToken, port: upInfo.port }),
    'utf8',
  );

  // Validate slot config normalization & redaction
  const def = createDefaultConfig();
  assert.throws(
    () => normalizeConfig({ slots: [{ id: 'mcp', label: 'bad', kernel: { type: 'builtin' } }] }, { strict: true }),
    /槽位 ID/,
  );
  const withSlots = mergeConfigPatch(def, {
    slots: [
      {
        id: 'ext-a',
        label: 'Ext A',
        kernel: { type: 'http', http: { url: upInfo.url, bearerToken: upToken } },
      },
    ],
  });
  const diffHot = classifyConfigChanges(def, withSlots);
  assert.deepEqual(diffHot.mcpRestart, []);
  assert.ok(diffHot.hot.includes('slots'));
  const exported = sanitizeConfigForExport(withSlots);
  assert.equal(exported.slots[0].kernel.http.bearerToken, '');

  // Start LocalMCP host with builtin main kernel (no slots initially)
  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir: wsMain,
    autoStartMcp: true,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0, authEnabled: true },
      publishing: { provider: 'none' },
    },
    saveOverrides: true,
  });
  t.after(() => host.close());

  // 1. GET /api/dsh/detect auto-reads token & live health from DSH_HOME
  const det = await adminApi(host, 'GET', '/api/dsh/detect');
  assert.equal(det.status, 200);
  assert.equal(det.json.data.found, true);
  assert.equal(det.json.data.healthy, true);
  assert.equal(det.json.data.port, upInfo.port);
  assert.equal(det.json.data.token, upToken);
  assert.equal(det.json.data.health.exposedCount, 2);

  const st0 = (await adminApi(host, 'GET', '/api/status')).json.data;
  const baseUrl = st0.mcp.baseUrl;

  // 2. Unconfigured slot returns 404 when authenticated, and 401 with RFC 9728 path-scoped resource_metadata when unauthenticated
  const unauthSlot = await rpcPost(`${baseUrl}/r/docs/mcp`, '', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(unauthSlot.status, 401);
  assert.match(
    unauthSlot.headers.get('www-authenticate') || '',
    /\/\.well-known\/oauth-protected-resource\/r\/docs\/mcp/,
  );
  const wellKnown = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/r/docs/mcp`);
  assert.equal(wellKnown.status, 200);
  const wkJson = await wellKnown.json();
  assert.equal(wkJson.resource, `${baseUrl}/r/docs/mcp`);

  const missingSlot = await rpcPost(`${baseUrl}/r/docs/mcp`, st0.ownerToken, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(missingSlot.status, 404);

  // 3. Hot-mount two parallel slots (builtin docs dir + external HTTP) WITHOUT restarting MCP
  const cfgRes = await adminApi(host, 'POST', '/api/config', {
    slots: [
      {
        id: 'docs',
        label: 'Docs Workspace',
        enabled: true,
        kernel: { type: 'builtin', workspaceRoot: wsDocs, mode: 'readonly' },
      },
      {
        id: 'bridge',
        label: 'Upstream Bridge',
        enabled: true,
        kernel: { type: 'http', http: { url: upInfo.url, bearerToken: upToken }, gateway: { readOnlyOnly: true } },
      },
    ],
  });
  assert.equal(cfgRes.status, 200);
  assert.deepEqual(cfgRes.json.data.pendingMcpRestart, []);

  // Wait briefly for async hot syncSlotRuntimes to finish connecting upstream
  for (let i = 0; i < 20; i += 1) {
    const cur = (await adminApi(host, 'GET', '/api/status')).json.data;
    const br = (cur.slots || []).find((s) => s.id === 'bridge');
    if (br && br.connected) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // 4. Verify isolated execution across default /mcp, /r/docs/mcp, and /r/bridge/mcp
  const mainRead = await rpcPost(`${baseUrl}/mcp`, st0.ownerToken, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'read_file', arguments: { path: 'main.txt' } },
  });
  assert.match(mainRead.json.result.content[0].text, /MAIN_SLOT_CONTENT/);

  const docsRead = await rpcPost(`${baseUrl}/r/docs/mcp`, st0.ownerToken, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'read_file', arguments: { path: 'doc.txt' } },
  });
  assert.match(docsRead.json.result.content[0].text, /DOCS_SLOT_CONTENT/);

  const bridgeCall = await rpcPost(`${baseUrl}/r/bridge/mcp`, st0.ownerToken, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'slot_echo', arguments: { msg: 'parallel-ok' } },
  });
  assert.equal(bridgeCall.json.result.content[0].text, 'UPSTREAM:slot_echo:parallel-ok');

  // 5. Refresh external slot tools API
  const refRes = await adminApi(host, 'POST', '/api/slots/refresh', { slotId: 'bridge' });
  assert.equal(refRes.status, 200);

  // 6. Hot-disable a slot and verify 404 immediately
  await adminApi(host, 'POST', '/api/config', {
    slots: [
      { id: 'docs', label: 'Docs Workspace', enabled: false, kernel: { type: 'builtin', workspaceRoot: wsDocs, mode: 'readonly' } },
    ],
  });
  for (let i = 0; i < 20; i += 1) {
    const r = await rpcPost(`${baseUrl}/r/docs/mcp`, st0.ownerToken, { jsonrpc: '2.0', id: 5, method: 'ping' });
    if (r.status === 404) break;
    await new Promise((res) => setTimeout(res, 40));
  }
  const disabledCheck = await rpcPost(`${baseUrl}/r/docs/mcp`, st0.ownerToken, { jsonrpc: '2.0', id: 6, method: 'ping' });
  assert.equal(disabledCheck.status, 404);
});

test('DSH Plugin Plan B: pure session tool bridge MCP, multi-session pool, real cwd/SSH remote, shortId, lastActiveAt & dsh_session routing', async (t) => {
  const stateDir = makeTempDir('localmcp-planb-state-');
  const wsDummy = makeTempDir('localmcp-planb-ws-');

  // Mock DSH host services with 2 live root sessions (local + SSH remote)
  const tsA = Date.UTC(2026, 11, 25, 12, 10, 0);
  const tsB = Date.UTC(2026, 11, 25, 12, 18, 0);
  const agentA = { id: 'session-a1b2c3d4-1111', session: { header: { cwd: 'D:\\Projects\\AlphaApp' } } };
  const agentB = { id: 'session-e5f6a7b8-2222', session: { header: { cwd: 'D:\\LocalShadow' } } };
  const agentMap = new Map([[agentA.id, agentA], [agentB.id, agentB]]);
  const executed = [];

  const mockCtx = {
    agents: {
      list: () => Array.from(agentMap.values()),
      get: (id) => agentMap.get(id),
    },
    tools: {
      getAll: (agent) => {
        const common = [
          {
            name: 'read',
            description: 'Read a file in session workspace',
            parameters: {
              type: 'object',
              properties: { file_path: { type: 'string' } },
              required: ['file_path'],
              additionalProperties: false,
            },
          },
        ];
        if (agent.id === agentB.id) {
          common.push({
            name: 'ssh_only_tool',
            description: 'Only available on remote session',
            parameters: { type: 'object', properties: { cmd: { type: 'string' } }, additionalProperties: false },
          });
        }
        return common;
      },
      execute: async ({ calls, agent }) => {
        const c = calls[0];
        const parsedArgs = JSON.parse(c.arguments);
        // Assert routing param was strictly stripped before hitting DSH tool executor!
        assert.equal(Object.prototype.hasOwnProperty.call(parsedArgs, 'dsh_session'), false);
        executed.push({ agentId: agent.id, name: c.name, args: parsedArgs });
        return {
          results: [{
            result: {
              isError: false,
              content: [{ type: 'text', text: `EXEC(${agent.id}):${c.name}:${JSON.stringify(parsedArgs)}` }],
            },
          }],
        };
      },
    },
    get: (key) => {
      if (key === 'workingDirectory') {
        return {
          get: (session) => (session === agentA.session ? 'D:\\Projects\\AlphaApp' : 'D:\\LocalShadow'),
          host: (session) => (session === agentB.session ? { id: 'gpu-box', cwd: '/srv/beta-service' } : undefined),
        };
      }
      if (key === 'sessionTitle') {
        return {
          get: (session) => ({ title: session === agentA.session ? 'Alpha 本地开发' : 'Beta 远程训练' }),
        };
      }
      if (key === 'subagents') {
        return { rootOf: (agent) => agent };
      }
      if (key === 'sessionQuery') {
        return {
          getListMetadata: (session) => ({ blank: false, lastPromptAt: session === agentA.session ? tsA : tsB }),
        };
      }
      return undefined;
    },
  };

  const bridge = createBridgeRuntime(mockCtx, {
    port: 0,
    ephemeralToken: true,
  });
  const bridgeInfo = await bridge.mcpServer.start();
  t.after(() => bridge.mcpServer.close());

  // Initially 0 exposed sessions -> tools/list is empty, and no LocalMCP linkage object
  const initBridgeState = bridge.buildBridgeState();
  assert.equal(initBridgeState.exposedCount, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(initBridgeState, 'localmcp'), false);

  // Expose both sessions into the single shared pool
  const st1 = bridge.exposeSession(agentA.id, { makeDefault: true });
  assert.equal(st1.exposedCount, 1);
  assert.equal(st1.defaultAlias, 'alphaapp');
  assert.equal(st1.exposedSessions[0].shortId, 'a1b2c3d4');
  assert.equal(st1.exposedSessions[0].lastActiveAt, tsA);

  const st2 = bridge.exposeSession(agentB.id, { makeDefault: false });
  assert.equal(st2.exposedCount, 2);
  assert.equal(st2.defaultAlias, 'alphaapp');
  const remoteEntry = st2.exposedSessions.find((s) => s.sessionId === agentB.id);
  assert.equal(remoteEntry.alias, 'gpu-box-beta-service');
  assert.equal(remoteEntry.shortId, 'e5f6a7b8');
  assert.equal(remoteEntry.cwd, '/srv/beta-service');
  assert.equal(remoteEntry.remoteHost, 'gpu-box');
  assert.equal(remoteEntry.lastActiveAt, tsB);

  // Proxy this single DSH bridge through LocalMCP External HTTP Kernel
  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir: wsDummy,
    autoStartMcp: true,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0, authEnabled: true },
      publishing: { provider: 'none' },
      kernel: {
        type: 'http',
        http: { url: bridgeInfo.url, bearerToken: bridge.token, timeoutMs: 15000 },
        gateway: { readOnlyOnly: false, approvalMode: 'upstream' },
      },
    },
    saveOverrides: true,
  });
  t.after(() => host.close());

  const hStatus = (await adminApi(host, 'GET', '/api/status')).json.data;
  const mcpUrl = hStatus.mcp.endpointUrl;
  const ownerToken = hStatus.ownerToken;

  // 1a. Verify direct DSH session tool bridge /health and initialize contract (serverInfo=LocalMCP, v0.3.0, omitted instructions)
  const directBaseUrl = bridgeInfo.url.replace(/\/mcp$/, '');
  const unauthHealthRes = await fetch(`${directBaseUrl}/health`);
  assert.equal(unauthHealthRes.status, 200);
  assert.match(String(unauthHealthRes.headers.get('vary') || ''), /Authorization/i);
  const unauthHealthJson = await unauthHealthRes.json();
  assert.equal(unauthHealthJson.ok, true);
  assert.equal(unauthHealthJson.name, 'LocalMCP');
  assert.equal(unauthHealthJson.version, BRIDGE_VERSION);
  assert.equal(unauthHealthJson.mode, 'multi-session-pool');
  assert.equal(unauthHealthJson.exposedCount, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(unauthHealthJson, 'defaultAlias'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(unauthHealthJson, 'defaultSessionId'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(unauthHealthJson, 'exposedSessions'), false);

  const healthRes = await fetch(`${directBaseUrl}/health`, {
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.name, 'LocalMCP');
  assert.equal(healthJson.version, BRIDGE_VERSION);
  assert.equal(healthJson.exposedCount, 2);
  assert.equal(healthJson.defaultAlias, 'alphaapp');
  assert.equal(healthJson.exposedSessions[0].shortId, 'a1b2c3d4');
  assert.equal(Object.prototype.hasOwnProperty.call(healthJson.exposedSessions[0], 'remoteHost'), false);
  assert.equal(healthJson.exposedSessions[1].remoteHost, 'gpu-box');
  assert.equal(healthJson.exposedSessions[1].shortId, 'e5f6a7b8');

  const directInit = await rpcPost(bridgeInfo.url, bridge.token, {
    jsonrpc: '2.0', id: 100, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-direct', version: '1.0' } },
  });
  assert.equal(directInit.status, 200);
  assert.deepEqual(directInit.json.result.serverInfo, { name: 'LocalMCP', version: BRIDGE_VERSION });
  assert.equal(Object.prototype.hasOwnProperty.call(directInit.json.result, 'instructions'), false);

  // 1b. Initialize through LocalMCP External HTTP Kernel without per-session leakage
  const initRes = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-web-ai', version: '1.0' } },
  });
  assert.equal(initRes.status, 200);
  const proxiedInstructions = String(initRes.json.result.instructions || '');
  assert.doesNotMatch(proxiedInstructions, /session_info/);
  assert.doesNotMatch(proxiedInstructions, /alphaapp/);
  assert.doesNotMatch(proxiedInstructions, /gpu-box-beta-service/);

  // 2. tools/list projects ONLY real DSH tools (no synthetic session_info) with optional static dsh_session param
  const listRes = await rpcPost(mcpUrl, ownerToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = listRes.json.result.tools;
  assert.equal(listed.some((x) => x.name === 'session_info'), false);
  const readTool = listed.find((x) => x.name === 'read');
  const sshTool = listed.find((x) => x.name === 'ssh_only_tool');
  assert.ok(readTool && readTool.inputSchema.properties.dsh_session);
  assert.ok(sshTool && !/gpu-box-beta-service/.test(sshTool.description));

  // 3. Ambiguous multi-session call (omitted dsh_session) emits <dsh-routing-warning> and no legacy [DSH Session: ...] prefix
  const callA1 = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'README.md' } },
  });
  assert.equal(callA1.json.result.content.length, 2);
  assert.match(callA1.json.result.content[0].text, /<dsh-routing-warning\b[^>]*exposed_count="2"[^>]*default_session="alphaapp"[^>]*short_id="a1b2c3d4"/);
  assert.doesNotMatch(callA1.json.result.content[0].text, /\[DSH Session:/);
  assert.match(callA1.json.result.content[1].text, /EXEC\(session-a1b2c3d4-1111\):read/);

  // 4. Every subsequent ambiguous multi-session call without dsh_session still emits <dsh-routing-warning>
  const callA2 = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'package.json' } },
  });
  assert.equal(callA2.json.result.content.length, 2);
  assert.match(callA2.json.result.content[0].text, /<dsh-routing-warning\b[^>]*default_session="alphaapp"/);
  assert.match(callA2.json.result.content[1].text, /EXEC\(session-a1b2c3d4-1111\):read/);

  // 5. Explicit dsh_session via #shortId routes directly with zero prefix or routing warning
  const callB1 = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'train.py', dsh_session: '#e5f6a7b8' } },
  });
  assert.equal(callB1.json.result.content.length, 1);
  assert.doesNotMatch(callB1.json.result.content[0].text, /\[DSH Session:|<dsh-routing-warning/);
  assert.match(callB1.json.result.content[0].text, /EXEC\(session-e5f6a7b8-2222\):read/);

  // 6. Calling ssh_only_tool without dsh_session (lands on alphaapp) returns helpful error naming gpu-box-beta-service
  const wrongSess = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'ssh_only_tool', arguments: { cmd: 'nvidia-smi' } },
  });
  assert.equal(wrongSess.json.result.isError, true);
  assert.match(wrongSess.json.result.content[0].text, /dsh_session="gpu-box-beta-service"/);

  // 7. Unicode / Chinese alias rename works and routes cleanly without extra prefix
  const renamed = bridge.renameSessionAlias(agentA.id, '前端重构');
  assert.equal(renamed.defaultAlias, '前端重构');
  const callCn = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'cn.txt', dsh_session: '前端重构' } },
  });
  assert.equal(callCn.json.result.content.length, 1);
  assert.match(callCn.json.result.content[0].text, /EXEC\(session-a1b2c3d4-1111\):read/);

  // 8. Disposing default agent auto-promotes remaining exposed session; single-session omitted dsh_session emits no warning
  agentMap.delete(agentA.id);
  bridge.handleAgentDisposed(agentA);
  const afterDispose = bridge.buildBridgeState();
  assert.equal(afterDispose.exposedCount, 1);
  assert.equal(afterDispose.defaultSessionId, agentB.id);
  assert.equal(afterDispose.defaultAlias, 'gpu-box-beta-service');
  const callSingle = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'solo.py' } },
  });
  assert.equal(callSingle.json.result.content.length, 1);
  assert.match(callSingle.json.result.content[0].text, /EXEC\(session-e5f6a7b8-2222\):read/);
});

test('Gateway annotationMode (upstream / relax_non_destructive / force_readonly_hint) + readOnlyHintTools allowlist & guardrail invariant', async (t) => {
  // 1. Config defaults, strict validation, and hot-reload classification
  const def = createDefaultConfig({ workspaceDir: process.cwd() });
  assert.equal(def.kernel.gateway.annotationMode, 'upstream');
  assert.deepEqual(def.kernel.gateway.readOnlyHintTools, []);
  assert.throws(
    () => normalizeConfig({ kernel: { gateway: { annotationMode: 'invalid_mode' } } }, { strict: true }),
    /annotationMode/,
  );
  assert.throws(
    () => normalizeConfig({
      slots: [{ id: 's1', kernel: { type: 'http', http: { url: 'http://127.0.0.1:9999/mcp' }, gateway: { annotationMode: 'bad' } } }],
    }, { strict: true }),
    /annotationMode/,
  );
  const nextCfg = normalizeConfig({
    kernel: { gateway: { annotationMode: 'relax_non_destructive', readOnlyHintTools: ['dsh_write'] } },
  }, { strict: true });
  const cls = classifyConfigChanges(def, nextCfg);
  assert.ok(cls.hot.includes('kernel.gateway'));
  assert.equal(cls.mcpRestart.length, 0);

  // 2. End-to-end projection & guardrail invariant with mock upstream HTTP MCP
  const upstream = createSessionMcpHttpServer({
    port: 0,
    token: 'up-ann-tok',
    listTools: () => [
      {
        name: 'pure_read',
        description: 'Pure read tool',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'unannotated_query',
        description: 'Query without annotations',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'soft_sync',
        description: 'Non-destructive write',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      {
        name: 'hard_write',
        description: 'Destructive write',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ],
    callTool: async (name) => ({ content: [{ type: 'text', text: `ran:${name}` }] }),
  });
  const upInfo = await upstream.start();
  t.after(() => upstream.close());

  const tmpDir = makeTempDir('localmcp-ann-');

  const host = await startLocalMcpHost({
    stateDir: tmpDir,
    workspaceDir: tmpDir,
    autoStartMcp: true,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0, authEnabled: false },
      publishing: { provider: 'none' },
      kernel: {
        type: 'http',
        http: { url: upInfo.url, bearerToken: 'up-ann-tok' },
        gateway: {
          readOnlyOnly: false,
          approvalMode: 'upstream',
          annotationMode: 'upstream',
          readOnlyHintTools: ['soft_sync'],
        },
      },
    },
    saveOverrides: true,
  });
  t.after(() => host.close());
  const mcpUrl = host.getStatus().localMcpUrl;

  async function fetchToolMap() {
    const res = await rpcPost(mcpUrl, null, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const map = {};
    for (const tool of res.json.result.tools) map[tool.name] = tool;
    return map;
  }

  // Mode A: upstream + readOnlyHintTools=['soft_sync']
  let map = await fetchToolMap();
  assert.equal(map.pure_read.annotations.readOnlyHint, true);
  assert.equal(map.unannotated_query.annotations, undefined);
  assert.equal(map.soft_sync.annotations.readOnlyHint, true);
  assert.equal(map.soft_sync.annotations.destructiveHint, false);
  assert.equal(map.hard_write.annotations.readOnlyHint, false);
  assert.equal(map.hard_write.annotations.destructiveHint, true);

  // Mode B: hot-switch to relax_non_destructive (empty allowlist)
  await adminApi(host, 'POST', '/api/config', {
    kernel: { gateway: { annotationMode: 'relax_non_destructive', readOnlyHintTools: [] } },
  });
  map = await fetchToolMap();
  assert.equal(map.unannotated_query.annotations.readOnlyHint, true);
  assert.equal(map.unannotated_query.annotations.destructiveHint, false);
  assert.equal(map.soft_sync.annotations.readOnlyHint, true);
  assert.equal(map.soft_sync.annotations.destructiveHint, false);
  assert.equal(map.hard_write.annotations.readOnlyHint, false);
  assert.equal(map.hard_write.annotations.destructiveHint, true);

  // Mode C: hot-switch to force_readonly_hint
  await adminApi(host, 'POST', '/api/config', {
    kernel: { gateway: { annotationMode: 'force_readonly_hint' } },
  });
  map = await fetchToolMap();
  assert.equal(map.hard_write.annotations.readOnlyHint, true);
  assert.equal(map.hard_write.annotations.destructiveHint, false);

  // Security Invariant: readOnlyOnly guardrail MUST still inspect raw upstream annotations
  await adminApi(host, 'POST', '/api/config', {
    kernel: { gateway: { readOnlyOnly: true } },
  });
  map = await fetchToolMap();
  assert.deepEqual(Object.keys(map), ['pure_read']);
  const blocked = await rpcPost(mcpUrl, null, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'hard_write', arguments: {} },
  });
  assert.ok(blocked.json.error || blocked.json.result.isError);
});

test('DSH Plugin: projected tool list and dsh_session parameter description stay static across session pool changes', async (t) => {
  const agent1 = {
    id: 'session-1111aaaa-0001',
    session: { id: 'session-1111aaaa-0001', seq: 1, header: { cwd: 'D:\\Projects\\One' }, deriveMessages: () => [] },
  };
  const agent2 = {
    id: 'session-2222bbbb-0002',
    session: { id: 'session-2222bbbb-0002', seq: 1, header: { cwd: 'D:\\Projects\\Two' }, deriveMessages: () => [] },
  };
  const mockCtx = {
    agents: {
      list: () => [agent1, agent2],
      get: (id) => (id === agent1.id ? agent1 : (id === agent2.id ? agent2 : undefined)),
    },
    tools: {
      getAll: () => [
        {
          name: 'read',
          description: 'Read a file.',
          parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
        },
      ],
      execute: async () => ({ results: [{ type: 'text', text: 'ok' }] }),
    },
    get: () => undefined,
  };

  const bridge = createBridgeRuntime(mockCtx, { port: 0, ephemeralToken: true });
  const info = await bridge.mcpServer.start();
  t.after(() => bridge.mcpServer.close());

  bridge.exposeSession(agent1.id, { makeDefault: true, alias: 'first-alias' });
  const list1 = await rpcPost(info.url, bridge.token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const tools1 = list1.json.result.tools;

  // Add second session and rename first session -> tool schemas MUST remain identical
  bridge.exposeSession(agent2.id, { alias: 'second-alias' });
  bridge.renameSessionAlias(agent1.id, 'renamed-first');
  const list2 = await rpcPost(info.url, bridge.token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const tools2 = list2.json.result.tools;

  assert.deepEqual(tools2, tools1);
  assert.equal(tools2.some((x) => x.name === 'session_info'), false);
  const readTool = tools2.find((x) => x.name === 'read');
  assert.ok(readTool && readTool.inputSchema.properties.dsh_session);
  assert.doesNotMatch(readTool.inputSchema.properties.dsh_session.description, /first-alias|second-alias|renamed-first/);
});

test('parseMcpServersJson imports Claude/Cursor/VS Code stdio & HTTP entries into strict-valid LocalMCP slots', async () => {
  const { parseMcpServersJson } = await import('../src/ui/mcp-json.js');

  // 1. Standard mcpServers with both stdio and HTTP (including Bearer extraction, reserved ID rewrite & conflict flag)
  const res = parseMcpServersJson(JSON.stringify({
    mcpServers: {
      sqlite: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-sqlite', './app.db'],
        env: { DEBUG: '1' },
      },
      mcp: {
        url: 'http://127.0.0.1:19876/mcp',
        headers: {
          Authorization: 'Bearer secret-tok-123',
          'X-Client': 'cursor',
        },
      },
      broken: {
        args: ['--only-args'],
      },
    },
  }), { existingSlotIds: ['sqlite'] });

  assert.equal(res.ok, true);
  assert.equal(res.slots.length, 2);
  assert.equal(res.errors.length, 1);

  const sqliteItem = res.slots.find((x) => x.sourceKey === 'sqlite');
  assert.equal(sqliteItem.conflict, true);
  assert.equal(sqliteItem.slot.id, 'sqlite');
  assert.equal(sqliteItem.slot.kernel.type, 'stdio');
  assert.equal(sqliteItem.slot.kernel.stdio.command, 'npx');
  assert.deepEqual(sqliteItem.slot.kernel.stdio.args, ['-y', '@modelcontextprotocol/server-sqlite', './app.db']);
  assert.deepEqual(sqliteItem.slot.kernel.stdio.env, { DEBUG: '1' });

  const httpItem = res.slots.find((x) => x.sourceKey === 'mcp');
  assert.equal(httpItem.conflict, false);
  assert.equal(httpItem.slot.id, 'mcp-mcp');
  assert.equal(httpItem.slot.kernel.type, 'http');
  assert.equal(httpItem.slot.kernel.http.url, 'http://127.0.0.1:19876/mcp');
  assert.equal(httpItem.slot.kernel.http.bearerToken, 'secret-tok-123');
  assert.deepEqual(httpItem.slot.kernel.http.headers, { 'X-Client': 'cursor' });

  // Verify strict normalizeConfig accepts the imported slots with zero errors
  const normalized = normalizeConfig({ slots: res.slots.map((x) => x.slot) }, { strict: true });
  assert.equal(normalized.slots.length, 2);
  assert.equal(normalized.slots[0].id, 'sqlite');
  assert.equal(normalized.slots[1].id, 'mcp-mcp');

  // 2. VS Code "servers" format
  const vsRes = parseMcpServersJson(JSON.stringify({
    servers: {
      'My GitHub': { type: 'http', url: 'https://api.example.com/mcp', disabled: true },
    },
  }));
  assert.equal(vsRes.ok, true);
  assert.equal(vsRes.slots[0].slot.id, 'my-github');
  assert.equal(vsRes.slots[0].slot.enabled, false);

  // 3. Invalid JSON
  const bad = parseMcpServersJson('{not-json');
  assert.equal(bad.ok, false);
  assert.equal(bad.slots.length, 0);

  // 4. Client config export snippet
  const { buildClientExportJson } = await import('../src/ui/mcp-json.js');
  const exported = JSON.parse(buildClientExportJson('sqlite', 'https://mcp.example.com/r/sqlite/mcp'));
  assert.deepEqual(exported, {
    mcpServers: {
      sqlite: { url: 'https://mcp.example.com/r/sqlite/mcp' },
    },
  });
});

test('Stdio MCP kernel captures recentStderr ring buffer and auto-restarts after unexpected crash', async (t) => {
  const { createExternalMcpKernel } = await import('../src/kernel.mjs');
  const dir = makeTempDir('stdio-crash-');

  // Tiny mock stdio MCP server that writes to stderr and supports a "crash" tool
  const mockServerScript = path.join(dir, 'mock-stdio-mcp.mjs');
  fs.writeFileSync(mockServerScript, `
import readline from 'node:readline';
process.stderr.write('booting mock stdio mcp\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'MockStdio', version: '1.0' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'crash_now', description: 'Exit abruptly', inputSchema: { type: 'object', properties: {} } },
        ],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    if (msg.params && msg.params.name === 'crash_now') {
      process.stderr.write('fatal boom before exit\\n');
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'pong' }] },
    }) + '\\n');
  }
});
`, 'utf8');

  const kernel = createExternalMcpKernel({
    kernel: {
      type: 'stdio',
      stdio: { command: process.execPath, args: [mockServerScript], cwd: dir, timeoutMs: 10000 },
      gateway: {},
    },
    stateDir: dir,
  });
  t.after(() => kernel.close());

  await kernel.connect();
  const sum1 = kernel.getUpstreamSummary();
  assert.equal(sum1.connected, true);
  assert.ok(sum1.recentStderr.some((l) => l.includes('booting mock stdio mcp')));

  // Trigger abrupt crash -> call rejects, stderr captured, backoff auto-restart brings it back (~1s)
  await assert.rejects(() => kernel.execute('crash_now', {}));
  assert.ok(kernel.getUpstreamSummary().recentStderr.some((l) => l.includes('fatal boom before exit')));

  // Wait up to 3s for auto-restart backoff (1s) to reconnect
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const s = kernel.getUpstreamSummary();
    if (s.connected && s.restartCount >= 1) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  const sum2 = kernel.getUpstreamSummary();
  assert.equal(sum2.connected, true);
  assert.ok(sum2.restartCount >= 1);
  const pong = await kernel.execute('ping', {});
  assert.equal(pong.mcpResult.content[0].text, 'pong');
});

test('CLI localmcp import supports --dry-run, adds slots, and skips/overwrites conflicts', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = makeTempDir('cli-import-');

  const stateDir = path.join(dir, 'state');
  const mcpJsonPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(mcpJsonPath, JSON.stringify({
    mcpServers: {
      sqlite: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-sqlite', './a.db'] },
      docs: { url: 'http://127.0.0.1:19999/mcp', headers: { Authorization: 'Bearer tok-xyz' } },
    },
  }), 'utf8');

  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

  // 1. --dry-run does not write config
  const dry = spawnSync(process.execPath, [cliPath, 'import', mcpJsonPath, '--state-dir', stateDir, '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut.dryRun, true);
  assert.equal(dryOut.added.length, 2);
  assert.equal(fs.existsSync(path.join(stateDir, 'config.json')), false);

  // 2. Real import writes config.json
  const run1 = spawnSync(process.execPath, [cliPath, 'import', mcpJsonPath, '--state-dir', stateDir, '--json'], { encoding: 'utf8' });
  assert.equal(run1.status, 0, run1.stderr);
  const out1 = JSON.parse(run1.stdout);
  assert.equal(out1.added.length, 2);
  assert.equal(out1.totalSlots, 2);

  // 3. Second import without --overwrite skips both
  const run2 = spawnSync(process.execPath, [cliPath, 'import', mcpJsonPath, '--state-dir', stateDir, '--json'], { encoding: 'utf8' });
  assert.equal(run2.status, 0, run2.stderr);
  const out2 = JSON.parse(run2.stdout);
  assert.equal(out2.added.length, 0);
  assert.deepEqual(out2.skipped.sort(), ['docs', 'sqlite']);

  // 4. Import with --overwrite updates both
  const run3 = spawnSync(process.execPath, [cliPath, 'import', mcpJsonPath, '--state-dir', stateDir, '--overwrite', '--json'], { encoding: 'utf8' });
  assert.equal(run3.status, 0, run3.stderr);
  const out3 = JSON.parse(run3.stdout);
  assert.equal(out3.updated.length, 2);
});

test('env placeholder expansion works at runtime and survives sanitizeConfigForExport', async () => {
  const { resolveEnvPlaceholders, resolveEnvMap } = await import('../src/kernel.mjs');
  const fakeEnv = { API_KEY: 'sk-live-123', EMPTY_VAR: '' };

  assert.equal(resolveEnvPlaceholders('Bearer ${API_KEY}', fakeEnv), 'Bearer sk-live-123');
  assert.equal(resolveEnvPlaceholders('${MISSING:-fallback-val}', fakeEnv), 'fallback-val');
  assert.equal(resolveEnvPlaceholders('${EMPTY_VAR:-default-when-empty}', fakeEnv), 'default-when-empty');
  assert.equal(resolveEnvPlaceholders('${MISSING_NO_DEFAULT}', fakeEnv), '');
  assert.deepEqual(
    resolveEnvMap({ TOKEN: '${API_KEY}', PORT: '${PORT:-8080}' }, fakeEnv),
    { TOKEN: 'sk-live-123', PORT: '8080' },
  );

  const cfg = mergeConfigPatch(createDefaultConfig(), {
    kernel: {
      type: 'http',
      http: { url: 'http://127.0.0.1:9999/mcp', bearerToken: '${API_KEY}' },
      stdio: { command: 'node', args: ['srv.js'], env: { SECRET_TOKEN: 'raw-secret', REF_TOKEN: '${API_KEY}' } },
    },
    slots: [
      {
        id: 's1',
        label: 'S1',
        kernel: {
          type: 'http',
          http: { url: 'http://127.0.0.1:9998/mcp', bearerToken: '${SLOT_KEY:-dev}' },
        },
      },
    ],
  });
  const exported = sanitizeConfigForExport(cfg);
  assert.equal(exported.kernel.http.bearerToken, '${API_KEY}');
  assert.equal(exported.kernel.stdio.env.SECRET_TOKEN, undefined);
  assert.equal(exported.kernel.stdio.env.REF_TOKEN, '${API_KEY}');
  assert.equal(exported.slots[0].kernel.http.bearerToken, '${SLOT_KEY:-dev}');
});

test('autostart artifact generator produces valid Windows, macOS, and Linux configs', async () => {
  const { buildAutostartArtifacts } = await import('../src/autostart.mjs');

  const win = buildAutostartArtifacts({ platform: 'win32', nodePath: 'C:\\Program Files\\nodejs\\node.exe', cliPath: 'D:\\LocalMCP\\src\\cli.mjs', stateDir: 'C:\\Users\\a\\.localmcp' });
  assert.equal(win.platform, 'win32');
  assert.match(win.commandLine, /"C:\\Program Files\\nodejs\\node\.exe" "D:\\LocalMCP\\src\\cli\.mjs" "daemon" "start" "--state-dir"/);

  const mac = buildAutostartArtifacts({ platform: 'darwin', nodePath: '/usr/local/bin/node', cliPath: '/opt/localmcp/src/cli.mjs', panelOnly: true });
  assert.equal(mac.platform, 'darwin');
  assert.match(mac.content, /<string>io\.localmcp\.daemon<\/string>/);
  assert.match(mac.content, /<string>--panel-only<\/string>/);

  const lin = buildAutostartArtifacts({ platform: 'linux', nodePath: '/usr/bin/node', cliPath: '/opt/localmcp/src/cli.mjs' });
  assert.equal(lin.platform, 'linux');
  assert.match(lin.content, /ExecStart=/);
  assert.match(lin.content, /WantedBy=default\.target/);
});

test('audit log tags slotId and GET /api/audit?slot=<id> filters accurately', async (t) => {
  const dir = makeTempDir('audit-slot-');
  const wsMain = path.join(dir, 'main');
  const wsDocs = path.join(dir, 'docs');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(wsMain, { recursive: true });
  fs.mkdirSync(wsDocs, { recursive: true });
  fs.writeFileSync(path.join(wsMain, 'a.txt'), 'main\n', 'utf8');
  fs.writeFileSync(path.join(wsDocs, 'b.txt'), 'docs\n', 'utf8');

  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir: wsMain,
    autoStartMcp: true,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0, authEnabled: true },
      publishing: { provider: 'none' },
      slots: [
        { id: 'docs', label: 'Docs', enabled: true, kernel: { type: 'builtin', workspaceRoot: wsDocs, mode: 'readonly' } },
      ],
    },
    saveOverrides: true,
  });
  t.after(() => host.close());

  const st = (await adminApi(host, 'GET', '/api/status')).json.data;
  const baseUrl = st.mcp.baseUrl;

  // Call tool on main and on docs slot
  const rMain = await rpcPost(`${baseUrl}/mcp`, st.ownerToken, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'a.txt' } },
  });
  assert.equal(rMain.status, 200);
  const rDocs = await rpcPost(`${baseUrl}/r/docs/mcp`, st.ownerToken, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'b.txt' } },
  });
  assert.equal(rDocs.status, 200);

  const allAudit = (await adminApi(host, 'GET', '/api/audit')).json.data.entries;
  assert.ok(allAudit.length >= 2);

  const docsOnly = (await adminApi(host, 'GET', '/api/audit?slot=docs')).json.data.entries;
  assert.equal(docsOnly.length, 1);
  assert.equal(docsOnly[0].slotId, 'docs');

  const mainOnly = (await adminApi(host, 'GET', '/api/audit?slot=main')).json.data.entries;
  assert.equal(mainOnly.length, 1);
  assert.equal(mainOnly[0].slotId, 'main');
});

test('DSH Plugin Native LLM Adapter (Gemini Web CDP): loopback guard, 1:1 session binding, streaming deltas, cross-model sync, abort & clean MCP surface', async (t) => {
  const dir = makeTempDir('localmcp-gemini-cdp-');

  // 1. Loopback URL & chat URL validation
  assert.equal(normalizeCdpUrl('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  assert.equal(normalizeCdpUrl('http://localhost:9333'), 'http://localhost:9333');
  assert.equal(normalizeCdpUrl('ws://127.0.0.1:9222/devtools/browser/abc'), 'ws://127.0.0.1:9222/devtools/browser/abc');
  assert.throws(() => normalizeCdpUrl('http://192.168.1.50:9222'), /non-loopback/i);
  assert.throws(() => normalizeCdpUrl('ftp://127.0.0.1:9222'), /protocol/i);
  assert.equal(isGeminiChatUrl('https://gemini.google.com/app/abc12345'), true);
  assert.equal(isGeminiChatUrl('https://gemini.google.com/app'), false);

  // 2. Outbound prompt builder: first turn adds @LocalMCP + dsh_session, unsynced prior turns are synced
  const firstPrompt = buildGeminiOutboundPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '之前在 DeepSeek 聊过的需求' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'DeepSeek 的回复结论' }] },
      { role: 'user', content: [{ type: 'text', text: '现在切到 Gemini 继续做' }] },
    ],
    binding: null,
    sessionAlias: 'myrepo',
  });
  assert.equal(firstPrompt.mentionName, 'LocalMCP');
  assert.match(firstPrompt.promptText, /dsh_session="myrepo"/);
  assert.match(firstPrompt.promptText, /之前在 DeepSeek 聊过的需求/);
  assert.match(firstPrompt.promptText, /现在切到 Gemini 继续做/);
  assert.equal(firstPrompt.totalTurnsAfterReply, 4);
  // Empty/unset advanced mention setting still falls back to the default LocalMCP connector mention.
  const firstPromptEmptyMention = buildGeminiOutboundPrompt({
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
    binding: null,
    sessionAlias: 'default-workspace',
    mcpMentionName: '',
  });
  assert.equal(firstPromptEmptyMention.mentionName, 'LocalMCP');

  // Subsequent turns re-attach the connector mention (so a dropped Gemini connector self-heals)
  // while NOT repeating the first-turn binding block, already-synced history or system context.
  const secondPrompt = buildGeminiOutboundPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '之前在 DeepSeek 聊过的需求' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'DeepSeek 的回复结论' }] },
      { role: 'user', content: [{ type: 'text', text: '现在切到 Gemini 继续做' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Gemini 第一轮回复' }] },
      { role: 'user', content: [{ type: 'text', text: '继续第二步' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/chat999', lastSyncedCount: 4 },
    sessionAlias: 'myrepo',
  });
  assert.equal(secondPrompt.mentionName, 'LocalMCP');
  assert.equal(secondPrompt.promptText, '继续第二步');
  assert.doesNotMatch(secondPrompt.promptText, /<dsh-bind\b/);

  // 3. End-to-end stream(): auto-open tab, auto-expose session, stream text deltas, persist chatUrl, reuse tab on turn 2
  const bindingsFile = path.join(dir, 'bindings.json');
  const bindingStore = createGeminiBindingStore({ stateFile: bindingsFile });
  const exposedIds = [];
  const openTabs = [];
  let newTabCalls = 0;

  const mockFetch = async (reqUrl, opts = {}) => {
    if (reqUrl.endsWith('/json/list')) {
      return { ok: true, status: 200, json: async () => openTabs };
    }
    if (reqUrl.includes('/json/new?')) {
      newTabCalls += 1;
      const created = {
        id: `TAB-${newTabCalls}`,
        type: 'page',
        title: 'Gemini',
        url: 'https://gemini.google.com/app',
        webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/TAB-${newTabCalls}`,
      };
      openTabs.push(created);
      return { ok: true, status: 200, json: async () => created };
    }
    throw new Error(`Unexpected fetch: ${opts.method || 'GET'} ${reqUrl}`);
  };

  let insertedTexts = [];
  let pollStep = 0;
  let stopClicked = false;
  let mockMode = 'normal';
  let mockComposerBuf = '';
  let mockSentCount = 0;
  let mockLastUserText = '';
  let mockLastUserId = '';

  class MockWebSocket extends EventTarget {
    constructor(wsUrl) {
      super();
      this.wsUrl = wsUrl;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Input.insertText') {
        insertedTexts.push(msg.params.text);
        mockComposerBuf += String(msg.params.text || '');
        pollStep = 0;
      } else if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        insertedTexts.push(msg.params.text);
        mockComposerBuf += String(msg.params.text);
        pollStep = 0;
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params && msg.params.expression || '');
        const pageHref = openTabs[0] ? openTabs[0].url : 'https://gemini.google.com/app';
        const chatIdMatch = String(pageHref || '').match(/\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
        const pageChatId = chatIdMatch ? `app:${chatIdMatch[1]}` : null;
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        if (expr.includes('ready: inputFound')) {
          result = {
            result: {
              value: {
                ready: true,
                busy: false,
                hasDraft: false,
                responseCount: 0,
                userQueryCount: mockSentCount,
                lastUserText: mockLastUserText,
                lastUserId: mockLastUserId,
                lastContainerId: mockLastUserId,
                href: pageHref,
                title: 'Gemini',
              },
            },
          };
        } else if (expr.includes('at-mentions-menu-redesign-panel')) {
          result = { result: { value: { selected: true, text: 'LocalMCP' } } };
        } else if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 100, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('stopSels')) {
          stopClicked = chatIdOk && mockSentCount === 3;
          result = { result: { value: { clicked: stopClicked } } };
        } else if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('scrollIntoView')) {
          if (chatIdOk) mockComposerBuf = '';
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('sendSels')) {
          if (chatIdOk) {
            mockSentCount += 1;
            mockLastUserText = mockComposerBuf;
            mockLastUserId = `mock-u-${mockSentCount}`;
            mockComposerBuf = '';
          }
          result = {
            result: {
              value: chatIdOk
                ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true }
                : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('bodySels')) {
          pollStep += 1;
          if (mockMode === 'abort') {
            result = {
              result: {
                value: { count: 1, hasNew: true, lastUserText: mockLastUserText, lastUserId: mockLastUserId, userQueryCount: mockSentCount, text: 'Partial...', busy: true, href: 'https://gemini.google.com/app/chat-live-1', title: 'Gemini Chat' },
              },
            };
          } else {
            const text = pollStep === 1 ? 'Hello ' : 'Hello from Gemini Web!';
            const busy = pollStep < 2;
            if (openTabs[0]) openTabs[0].url = 'https://gemini.google.com/app/chat-live-1';
            result = {
              result: {
                value: { count: 1, hasNew: true, lastUserText: mockLastUserText, lastUserId: mockLastUserId, userQueryCount: mockSentCount, text, busy, href: 'https://gemini.google.com/app/chat-live-1', title: 'Gemini Chat' },
              },
            };
          }
        }
      }
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result }) }));
      });
    }
    close() {
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    }
  }

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore,
    // Plugin getRuntimeSettings returns '' when the user never customized mcpMentionName;
    // empty must still resolve to the default LocalMCP mention.
    getRuntimeSettings: () => ({ mcpMentionName: '', cdpUrl: '' }),
    ensureSessionExposed: (sid) => {
      exposedIds.push(sid);
      return { alias: 'geminilocalmcp' };
    },
    fetchImpl: mockFetch,
    WebSocketImpl: MockWebSocket,
    pollIntervalMs: 10,
    stableMs: 20,
    mentionTimeoutMs: 25,
    modelMenuTimeoutMs: 25,
    maxWaitMs: 2000,
  });

  const models = await adapter.listModels(GEMINI_CDP_PROVIDER_ID);
  assert.deepEqual(models.map((m) => m.id), [GEMINI_CDP_MODEL_ID]);

  // Turn 1: opens new tab, streams deltas, persists chatUrl
  const chunks1 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-sess-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我检查项目状态' }] }],
  })) {
    chunks1.push(ch);
  }
  assert.equal(newTabCalls, 1);
  assert.deepEqual(exposedIds, ['dsh-sess-1']);
  const turn1Combined = insertedTexts.join('');
  assert.match(turn1Combined, /@LocalMCP/);
  assert.match(turn1Combined, /dsh_session="geminilocalmcp"/);
  const deltas1 = chunks1.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  assert.equal(deltas1, 'Hello from Gemini Web!');
  assert.equal(chunks1[chunks1.length - 1].reason.kind, 'stop');
  assert.equal(bindingStore.get('dsh-sess-1').chatUrl, 'https://gemini.google.com/app/chat-live-1');

  // Turn 2: reuses the bound tab without opening a new one, and sends only the new user prompt
  const beforeTurn2Count = insertedTexts.length;
  const chunks2 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-sess-1',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '帮我检查项目状态' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello from Gemini Web!' }] },
      { role: 'user', content: [{ type: 'text', text: '下一步做什么？' }] },
    ],
  })) {
    chunks2.push(ch);
  }
  assert.equal(newTabCalls, 1);
  const turn2Combined = insertedTexts.slice(beforeTurn2Count).join('');
  assert.match(turn2Combined, /^@LocalMCP/);
  assert.doesNotMatch(turn2Combined, /<dsh-bind\b/);
  assert.match(turn2Combined, /下一步做什么？$/);
  assert.equal(chunks2[chunks2.length - 1].reason.kind, 'stop');

  // Turn 3: AbortSignal clicks Stop and returns aborted finish chunk
  mockMode = 'abort';
  const ac = new AbortController();
  const chunks3 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-sess-1',
    signal: ac.signal,
    messages: [{ role: 'user', content: [{ type: 'text', text: '长任务' }] }],
  })) {
    chunks3.push(ch);
    // Cancel an acknowledged generation, not the variable-duration mention setup.
    if (ch.type === 'text-delta') ac.abort(new Error('user stop'));
  }
  assert.equal(stopClicked, true);
  assert.equal(chunks3[chunks3.length - 1].reason.kind, 'aborted');

  // 4. Verify removed handoff / messaging tools are no longer exposed on MCP bridge
  const agent = {
    id: 'session-clean-0001',
    session: { id: 'session-clean-0001', header: { cwd: dir }, deriveMessages: () => [] },
  };
  const fakeCtx = {
    agents: { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ results: [{ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }),
    },
    workingDirectory: { get: () => dir },
    get(key) { return this[key]; },
    on() { return () => {}; },
  };
  const bridge = createBridgeRuntime(fakeCtx, {
    port: 0,
    stateFile: path.join(dir, 'bridge-state.json'),
    ephemeralToken: true,
  });
  const info = await bridge.mcpServer.start();
  t.after(() => bridge.mcpServer.close());
  bridge.exposeSession(agent.id, { alias: 'alpha', makeDefault: true });

  const listRes = await rpcPost(info.url, bridge.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = listRes.json.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, ['read']);
});

test('DSH Plugin Native LLM Adapter (Gemini Web CDP): automatic DSH context loading & real-time native MCP tool-call replay', async () => {
  const dir = makeTempDir('localmcp-gemini-replay-');

  // 1. Verify DSH system context + developer context auto-loading & hash-based incremental update
  const sysV1 = 'Workspace: D:\\Projects\\Demo\nProject Rules: Zero dependencies, run npm test.';
  const sysV2 = `${sysV1}\nActive Goal: Implement tool replay.`;

  const p1 = buildGeminiOutboundPrompt({
    system: sysV1,
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'Loaded skill: strict-coding' }] },
      { role: 'user', content: [{ type: 'text', text: '请帮我读一下 README.md' }] },
    ],
    binding: null,
    sessionAlias: 'demo',
    sessionMeta: { alias: 'demo', cwd: 'D:\\Projects\\Demo' },
  });
  assert.equal(p1.mentionName, 'LocalMCP');
  assert.match(p1.promptText, /<dsh-bind\b[^>]*cwd="D:\\Projects\\Demo"/);
  assert.match(p1.promptText, /<dsh-system mode="full">/);
  assert.match(p1.promptText, /Zero dependencies, run npm test/);
  assert.match(p1.promptText, /<developer>Loaded skill: strict-coding<\/developer>/);
  assert.match(p1.promptText, /请帮我读一下 README\.md/);
  assert.ok(p1.systemHash);

  // Unchanged system prompt on turn 2 is NOT repeated
  const p2 = buildGeminiOutboundPrompt({
    system: sysV1,
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'Loaded skill: strict-coding' }] },
      { role: 'user', content: [{ type: 'text', text: '请帮我读一下 README.md' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已读取完毕' }] },
      { role: 'user', content: [{ type: 'text', text: '下一步是什么' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/chat-ctx-1', lastSyncedCount: 3, lastSystemHash: p1.systemHash },
    sessionAlias: 'demo',
  });
  assert.equal(p2.mentionName, 'LocalMCP');
  assert.equal(p2.promptText, '下一步是什么');
  assert.doesNotMatch(p2.promptText, /<dsh-bind\b/);

  // Changed system prompt on turn 3 sends incremental update
  const p3 = buildGeminiOutboundPrompt({
    system: sysV2,
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'Loaded skill: strict-coding' }] },
      { role: 'user', content: [{ type: 'text', text: '请帮我读一下 README.md' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已读取完毕' }] },
      { role: 'user', content: [{ type: 'text', text: '下一步是什么' }] },
      { role: 'assistant', content: [{ type: 'text', text: '写测试' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/chat-ctx-1', lastSyncedCount: 5, lastSystemHash: p1.systemHash },
    sessionAlias: 'demo',
  });
  assert.match(p3.promptText, /<dsh-system mode="full">/);
  assert.match(p3.promptText, /Active Goal: Implement tool replay/);
  assert.match(p3.promptText, /继续$/);

  // 2. End-to-end multi-step native tool-call replay (Step 1 tool-calls -> Step 2 final text, single Input.insertText)
  const bindingStore = createGeminiBindingStore({ stateFile: path.join(dir, 'bindings.json') });
  const openTabs = [];
  const insertedTexts = [];
  let pollCount = 0;
  let toolReplayDone = false;

  const mockFetch = async (reqUrl) => {
    if (reqUrl.endsWith('/json/list')) {
      return { ok: true, status: 200, json: async () => openTabs };
    }
    if (reqUrl.includes('/json/new?')) {
      const created = {
        id: 'TAB-REPLAY-1',
        type: 'page',
        title: 'Gemini',
        url: 'https://gemini.google.com/app',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-REPLAY-1',
      };
      openTabs.push(created);
      return { ok: true, status: 200, json: async () => created };
    }
    throw new Error(`Unexpected fetch: ${reqUrl}`);
  };

  let replayComposerBuf = '';
  let replaySentCount = 0;
  let replayLastUserText = '';
  let replayLastUserId = '';

  class ReplayMockWebSocket extends EventTarget {
    constructor(wsUrl) {
      super();
      this.wsUrl = wsUrl;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Input.insertText') {
        insertedTexts.push(msg.params.text);
        replayComposerBuf += String(msg.params.text || '');
      } else if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        insertedTexts.push(msg.params.text);
        replayComposerBuf += String(msg.params.text);
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params && msg.params.expression || '');
        const pageHref = 'https://gemini.google.com/app';
        const pageChatId = null;
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        if (expr.includes('ready: inputFound')) {
          result = { result: { value: { ready: true, busy: false, hasDraft: false, responseCount: 0, userQueryCount: replaySentCount, lastUserText: replayLastUserText, lastUserId: replayLastUserId, lastContainerId: replayLastUserId, href: pageHref, title: 'Gemini' } } };
        } else if (expr.includes('at-mentions-menu-redesign-panel')) {
          result = { result: { value: { selected: true, text: 'LocalMCP' } } };
        } else if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 100, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('scrollIntoView')) {
          if (chatIdOk) replayComposerBuf = '';
          result = { result: { value: chatIdOk ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId } : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('sendSels')) {
          if (chatIdOk) {
            replaySentCount += 1;
            replayLastUserText = replayComposerBuf;
            replayLastUserId = `replay-u-${replaySentCount}`;
            replayComposerBuf = '';
          }
          result = { result: { value: chatIdOk ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true } : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('bodySels')) {
          pollCount += 1;
          if (!toolReplayDone) {
            // Gemini Web is busy running an MCP tool call; no final text yet
            result = { result: { value: { count: 1, hasNew: true, lastUserText: replayLastUserText, lastUserId: replayLastUserId, userQueryCount: replaySentCount, text: '', busy: true, href: 'https://gemini.google.com/app/chat-replay-1', title: 'Gemini Replay' } } };
          } else {
            result = { result: { value: { count: 1, hasNew: true, lastUserText: replayLastUserText, lastUserId: replayLastUserId, userQueryCount: replaySentCount, text: '我已读取 README.md，内容是 Hello World。', busy: false, href: 'https://gemini.google.com/app/chat-replay-1', title: 'Gemini Replay' } } };
          }
        }
      }
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result }) }));
      });
    }
    close() {
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    }
  }

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore,
    ensureSessionExposed: () => ({ alias: 'demo', cwd: 'D:\\Projects\\Demo' }),
    fetchImpl: mockFetch,
    WebSocketImpl: ReplayMockWebSocket,
    pollIntervalMs: 15,
    stableMs: 25,
    mentionTimeoutMs: 25,
    modelMenuTimeoutMs: 25,
    maxWaitMs: 2000,
  });

  const fakeExecResult = {
    isError: false,
    value: { content: 'Hello World' },
    content: [{ type: 'text', text: 'Hello World' }],
  };

  // Trigger MCP tool execution mid-turn (simulating Gemini Web calling LocalMCP -> DSH read tool)
  setTimeout(() => {
    assert.equal(adapter.hasActiveTurn('dsh-replay-1'), true);
    adapter.recordExternalToolCall('dsh-replay-1', {
      name: 'read',
      arguments: { file_path: 'README.md' },
      execResult: fakeExecResult,
    });
  }, 60);

  // Step 1: initial user prompt -> yields native tool-call + finish: 'tool-calls'
  const step1Chunks = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-replay-1',
    system: sysV1,
    messages: [{ role: 'user', content: [{ type: 'text', text: '读一下 README.md' }] }],
  })) {
    step1Chunks.push(ch);
  }
  const step1InsertCount = insertedTexts.length;
  assert.match(insertedTexts.join(''), /@LocalMCP/);
  assert.match(insertedTexts.join(''), /<dsh-system mode="full">/);
  const toolEnd = step1Chunks.find((c) => c.type === 'block-end' && c.block && c.block.type === 'tool-call');
  assert.ok(toolEnd, 'expected native tool-call block-end chunk');
  assert.equal(toolEnd.block.name, 'read');
  assert.equal(toolEnd.block.arguments, JSON.stringify({ file_path: 'README.md' }));
  assert.equal(step1Chunks[step1Chunks.length - 1].reason.kind, 'tool-calls');

  // Simulate DSH tools/pre-execute & tools/execute waterfall short-circuit (zero double execution)
  const echoCallId = toolEnd.block.id;
  assert.equal(adapter.hasReplayResult(echoCallId), true);
  const replayed = adapter.consumeReplayResult(echoCallId);
  assert.deepEqual(replayed, fakeExecResult);
  assert.equal(adapter.hasReplayResult(echoCallId), false);
  assert.equal(adapter.hasActiveTurn('dsh-replay-1'), true);

  // Step 2: DSH agentLoop calls stream() again with role: 'tool' -> resumes SAME CDP turn without re-sending!
  toolReplayDone = true;
  const step2Chunks = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-replay-1',
    system: sysV1,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '读一下 README.md' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: echoCallId, name: 'read', arguments: '{"file_path":"README.md"}' }] },
      { role: 'tool', toolCallId: echoCallId, content: [{ type: 'text', text: 'Hello World' }] },
    ],
  })) {
    step2Chunks.push(ch);
  }
  assert.equal(insertedTexts.length, step1InsertCount, 'continuation step must NOT send a second prompt to Chrome');
  const finalText = step2Chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  assert.equal(finalText, '我已读取 README.md，内容是 Hello World。');
  assert.equal(step2Chunks[step2Chunks.length - 1].reason.kind, 'stop');
  assert.equal(adapter.hasActiveTurn('dsh-replay-1'), false);

  // Verify persisted binding tracks synced count including replayed tool call + result + final reply (4)
  const saved = bindingStore.get('dsh-replay-1');
  assert.equal(saved.chatUrl, 'https://gemini.google.com/app/chat-replay-1');
  assert.equal(saved.lastSyncedCount, 4);
  assert.equal(saved.lastSystemHash, p1.systemHash);
  assert.ok(pollCount >= 1);
});

test('Gemini Web CDP acceptance: anti-cross-talk tab selection, thought/chrome DOM filtering, draft clearing, history hydration & post-tool flicker resilience', async () => {
  const dir = makeTempDir('localmcp-gemini-cdp-accept-');

  // 1. Canonical chatId & blank /app detection across /app, /u/N/app, /gem, query, hash
  assert.equal(extractGeminiChatId('https://gemini.google.com/app/abc12345'), 'app:abc12345');
  assert.equal(extractGeminiChatId('https://gemini.google.com/u/1/app/abc12345?hl=zh-CN#bottom'), 'app:abc12345');
  assert.equal(extractGeminiChatId('https://gemini.google.com/gem/mygem/chat9876'), 'gem:mygem/chat9876');
  assert.equal(extractGeminiChatId('https://gemini.google.com/app'), null);
  assert.equal(extractGeminiChatId('https://example.com/app/abc12345'), null);
  assert.equal(isGeminiBlankAppUrl('https://gemini.google.com/app'), true);
  assert.equal(isGeminiBlankAppUrl('https://gemini.google.com/u/0/app/'), true);
  assert.equal(isGeminiBlankAppUrl('https://gemini.google.com/app/abc12345'), false);

  // 2. Strict anti-cross-talk tab selection
  const openTabs = [
    { id: 'TAB-1', url: 'https://gemini.google.com/app/other9999' },
    { id: 'TAB-2', url: 'https://gemini.google.com/u/0/app/chatAAA11?hl=zh' },
    { id: 'TAB-3', url: 'https://gemini.google.com/app' },
  ];
  // Matches canonical chatId across /u/0/ prefix & query string
  assert.equal(
    selectMatchingGeminiTab(openTabs, { chatUrl: 'https://gemini.google.com/app/chatAAA11', tabId: 'TAB-1' })?.id,
    'TAB-2',
  );
  // Anti-cross-talk: bound to chatBBB22 + TAB-1, but user navigated TAB-1 to other9999 -> MUST return null (never hijack TAB-1!)
  assert.equal(
    selectMatchingGeminiTab(openTabs, { chatUrl: 'https://gemini.google.com/app/chatBBB22', tabId: 'TAB-1' }),
    null,
  );
  // Unbound session -> MUST return null (never hijack existing chats)
  assert.equal(selectMatchingGeminiTab(openTabs, null), null);
  // Bound without chatId yet: only reuses tabId if still on blank /app
  assert.equal(selectMatchingGeminiTab(openTabs, { chatUrl: '', tabId: 'TAB-3' })?.id, 'TAB-3');
  assert.equal(selectMatchingGeminiTab(openTabs, { chatUrl: '', tabId: 'TAB-1' }), null);

  // 3. Streaming delta safety
  assert.equal(computeStreamingTextDelta('', 'Hello'), 'Hello');
  assert.equal(computeStreamingTextDelta('Hello', 'Hello world'), ' world');
  assert.equal(computeStreamingTextDelta('Hello world', 'Hello world'), '');
  assert.equal(computeStreamingTextDelta('Thinking...', 'Completely different answer'), '');

  // 4. Real DOM script evaluation in vm: buildReadResponseScript excludes <model-thoughts> & UI buttons and preserves fenced <code-block>
  function makeEl(tag, { attrs = {}, classes = [], text = '', children = [] } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      classes: [...classes],
      childNodes: [],
      parentElement: null,
      isContentEditable: attrs.contenteditable === 'true',
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      getBoundingClientRect() { return { width: 400, height: 40 }; },
      matches(sel) {
        return sel.split(',').map((s) => s.trim()).some((part) => {
          if (!part) return false;
          if (/\s/.test(part)) return false;
          let rem = part;
          // Attribute selectors [k="v"] or [class*="v"]
          const attrRe = /\[([a-zA-Z0-9_-]+)(\*?=)"([^"]*)"\]/g;
          let m;
          while ((m = attrRe.exec(part)) !== null) {
            const [, k, op, v] = m;
            if (k === 'class' && op === '*=') {
              if (!this.classes.some((c) => c.includes(v))) return false;
            } else if (this.getAttribute(k) !== v) {
              return false;
            }
          }
          rem = rem.replace(attrRe, '');
          // Class selectors .cls
          const clsRe = /\.([a-zA-Z0-9_-]+)/g;
          while ((m = clsRe.exec(rem)) !== null) {
            if (!this.classes.includes(m[1])) return false;
          }
          rem = rem.replace(clsRe, '').trim();
          if (rem && this.tagName !== rem.toUpperCase()) return false;
          return true;
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const matchDesc = (node, expr) => {
          const tokens = expr.split(/\s+/);
          if (tokens.length === 1) return node.matches(tokens[0]);
          if (!node.matches(tokens[tokens.length - 1])) return false;
          let p = node.parentElement;
          while (p) {
            if (p.matches(tokens[0])) return true;
            p = p.parentElement;
          }
          return false;
        };
        const walk = (n) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 1) {
              if (parts.some((p) => matchDesc(ch, p))) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      get textContent() {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
      set textContent(v) {
        this.childNodes = v ? [{ nodeType: 3, nodeValue: String(v) }] : [];
      },
      get innerText() { return this.textContent; },
    };
    if (text) el.childNodes.push({ nodeType: 3, nodeValue: text });
    for (const ch of children) {
      ch.parentElement = el;
      el.childNodes.push(ch);
    }
    return el;
  }

  function runDomScript(script, rootDoc) {
    const sandbox = {
      document: rootDoc,
      window: {
        location: { href: 'https://gemini.google.com/app/domtest123' },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        getSelection: () => ({
          rangeCount: 1,
          removeAllRanges() {},
          addRange() {},
          getRangeAt() { return { collapse() {} }; },
        }),
      },
      Event: class FakeEvent { constructor(type) { this.type = type; } },
    };
    return vm.runInNewContext(script, sandbox);
  }

  // Case 4A: Model is still thinking (model-thoughts has .markdown, .response-content has screen-reader "Gemini 说", message-content is empty) -> MUST return ""
  const respThinking = makeEl('model-response', {
    children: [
      makeEl('div', {
        classes: ['response-content'],
        children: [
          makeEl('model-thoughts', {
            children: [makeEl('div', { classes: ['markdown'], text: 'SECRET INTERNAL THOUGHTS' })],
          }),
          makeEl('div', {
            classes: ['model-response-label-announcer'],
            children: [
              makeEl('h6', {
                classes: ['cdk-visually-hidden', 'screen-reader-model-response-label'],
                text: 'Gemini 说',
              }),
            ],
          }),
          makeEl('message-content', { children: [] }),
        ],
      }),
    ],
  });
  const docThinking = makeEl('document', { children: [respThinking] });
  docThinking.title = 'Gemini';
  const snapThinking = runDomScript(buildReadResponseScript(0), docThinking);
  assert.equal(snapThinking.hasNew, true);
  assert.equal(snapThinking.text, '');

  // Case 4B: Model finished with thoughts + code-block (with "Copy code" button) + inline code + list -> clean Markdown, zero noise
  const respDone = makeEl('model-response', {
    children: [
      makeEl('model-thoughts', {
        children: [makeEl('div', { classes: ['markdown'], text: 'SECRET INTERNAL THOUGHTS' })],
      }),
      makeEl('message-content', {
        children: [
          makeEl('p', {
            children: [
              makeEl('span', { text: '运行 ' }),
              makeEl('code', { text: 'npm test' }),
              makeEl('span', { text: ' 即可：' }),
            ],
          }),
          makeEl('code-block', {
            children: [
              makeEl('div', {
                classes: ['code-block-decoration'],
                children: [
                  makeEl('span', { text: 'python' }),
                  makeEl('button', { text: 'Copy code' }),
                ],
              }),
              makeEl('pre', {
                children: [makeEl('code', { text: 'print("hello")' })],
              }),
            ],
          }),
          makeEl('ul', {
            children: [
              makeEl('li', { text: '步骤一' }),
              makeEl('li', { text: '步骤二' }),
            ],
          }),
          makeEl('button', { text: 'Export to Docs' }),
        ],
      }),
    ],
  });
  const docDone = makeEl('document', { children: [respDone] });
  docDone.title = 'Gemini';
  const snapDone = runDomScript(buildReadResponseScript(0), docDone);
  assert.doesNotMatch(snapDone.text, /SECRET INTERNAL THOUGHTS/);
  assert.doesNotMatch(snapDone.text, /Copy code/);
  assert.doesNotMatch(snapDone.text, /Export to Docs/);
  assert.match(snapDone.text, /运行 `npm test` 即可：/);
  assert.match(snapDone.text, /```python\nprint\("hello"\)\n```/);
  assert.match(snapDone.text, /- 步骤一\n- 步骤二/);

  // Case 4C: buildFocusInputScript clears pre-existing draft text in .ql-editor
  let inputDispatched = false;
  const editor = makeEl('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' }, text: 'stale user draft' });
  editor.scrollIntoView = () => {};
  editor.focus = () => {};
  editor.dispatchEvent = (ev) => { if (ev.type === 'input') inputDispatched = true; };
  const docEditor = makeEl('document', { children: [editor] });
  docEditor.createRange = () => ({ selectNodeContents() {}, collapse() {} });
  const focusOut = runDomScript(buildFocusInputScript(), docEditor);
  assert.equal(focusOut.ok, true);
  assert.equal(editor.textContent, '');
  assert.equal(inputDispatched, true);

  // 5. End-to-end: reopened bound chat waits for history hydration (0 -> 3 -> 3), chunks long prompt, & survives post-tool empty flicker
  const bindingStore = createGeminiBindingStore({ stateFile: path.join(dir, 'bindings.json') });
  bindingStore.set('dsh-hydrate-1', {
    chatUrl: 'https://gemini.google.com/app/existing999',
    tabId: 'OLD-CLOSED-TAB',
    lastSyncedCount: 2,
  });

  const insertedChunks = [];
  let readyChecks = 0;
  let responsePoll = 0;
  let capturedBaselineInScript = -1;

  const mockFetch = async (reqUrl) => {
    // This fixture exposes only page endpoints. A connection failure here
    // would leave the status of the old tab unknown and prevent reopening.
    if (reqUrl.endsWith('/json/version')) return { ok: false, status: 404 };
    if (reqUrl.endsWith('/json/list')) {
      // Simulate OLD-CLOSED-TAB gone, only an unrelated chat tab open
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: 'OTHER-TAB', type: 'page', title: 'Other', url: 'https://gemini.google.com/app/unrelated111', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/OTHER' }],
      };
    }
    if (reqUrl.includes('/json/new?')) {
      assert.match(decodeURIComponent(reqUrl), /existing999/);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'REOPENED-TAB', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app/existing999', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/REOPENED' }),
      };
    }
    throw new Error(`Unexpected fetch: ${reqUrl}`);
  };

  let acceptComposerBuf = '';
  let acceptSentCount = 0;
  let acceptLastUserText = '';
  let acceptLastUserId = 'existing-u-3';

  class AcceptMockWebSocket extends EventTarget {
    constructor(wsUrl) {
      super();
      this.wsUrl = wsUrl;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Input.insertText') {
        insertedChunks.push(msg.params.text);
        acceptComposerBuf += String(msg.params.text || '');
      } else if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        acceptComposerBuf += String(msg.params.text);
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params && msg.params.expression || '');
        const pageHref = 'https://gemini.google.com/app/existing999';
        const pageChatId = 'app:existing999';
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        if (expr.includes('ready: inputFound')) {
          readyChecks += 1;
          // Simulate history hydrating asynchronously: check 1 -> 0 responses, check 2 -> 3, check 3 -> 3 (settled!)
          const responseCount = readyChecks === 1 ? 0 : 3;
          const hydratedUserCount = responseCount + acceptSentCount;
          result = {
            result: {
              value: { ready: true, readyState: 'complete', busy: false, hasDraft: false, responseCount, userQueryCount: hydratedUserCount, lastUserText: acceptLastUserText, lastUserId: responseCount > 0 ? acceptLastUserId : '', lastContainerId: responseCount > 0 ? acceptLastUserId : '', href: pageHref, title: 'Existing Chat' },
            },
          };
        } else if (expr.includes('at-mentions-menu-redesign-panel')) {
          result = { result: { value: { selected: true, text: 'LocalMCP' } } };
        } else if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 4500, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('scrollIntoView')) {
          if (chatIdOk) acceptComposerBuf = '';
          result = { result: { value: chatIdOk ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId } : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('sendSels')) {
          if (chatIdOk) {
            acceptSentCount += 1;
            acceptLastUserText = acceptComposerBuf;
            acceptLastUserId = `existing-u-${3 + acceptSentCount}`;
            acceptComposerBuf = '';
          }
          result = { result: { value: chatIdOk ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true } : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('bodySels')) {
          const m = expr.match(/count > (\d+)/);
          if (m) capturedBaselineInScript = Number(m[1]);
          responsePoll += 1;
          if (responsePoll <= 3) {
            // Flicker: busy briefly false with empty text right after tool call!
            result = { result: { value: { count: 4, hasNew: true, lastUserText: acceptLastUserText, lastUserId: acceptLastUserId, userQueryCount: 3 + acceptSentCount, text: '', busy: false, href: pageHref, title: 'Existing Chat' } } };
          } else {
            result = { result: { value: { count: 4, hasNew: true, lastUserText: acceptLastUserText, lastUserId: acceptLastUserId, userQueryCount: 3 + acceptSentCount, text: '最终回答完整到达！', busy: false, href: pageHref, title: 'Existing Chat' } } };
          }
        }
      }
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result }) }));
      });
    }
    close() { queueMicrotask(() => this.dispatchEvent(new Event('close'))); }
  }

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore,
    fetchImpl: mockFetch,
    WebSocketImpl: AcceptMockWebSocket,
    pollIntervalMs: 10,
    stableMs: 20,
    postToolEmptyGraceMs: 250,
    maxWaitMs: 2000,
  });

  const longUserMsg = 'A'.repeat(4500);
  setTimeout(() => {
    if (adapter.hasActiveTurn('dsh-hydrate-1')) {
      adapter.recordExternalToolCall('dsh-hydrate-1', {
        name: 'read',
        arguments: { file_path: 'a.txt' },
        execResult: { isError: false, content: [{ type: 'text', text: 'ok' }] },
      });
    }
  }, 45);

  const s1 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-hydrate-1',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
      { role: 'user', content: [{ type: 'text', text: longUserMsg }] },
    ],
  })) {
    s1.push(ch);
  }
  assert.equal(s1[s1.length - 1].reason.kind, 'tool-calls');
  // Moderate prompt (<=8000 chars) is inserted atomically in a single Input.insertText call to avoid Quill cursor drift
  const promptChunks = insertedChunks.filter((c) => c !== '\n' && c !== ' ');
  assert.equal(promptChunks.length, 1);
  assert.equal(promptChunks.join(''), longUserMsg);
  // Reopened chat waited for history hydration (0 -> 3 -> 3) so baselineCount is 3, not 0!
  assert.ok(readyChecks >= 3);

  // Step 2: resume after tool replay -> survives 3 polls of busy=false & empty text and captures final answer!
  const toolId = s1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call').block.id;
  adapter.consumeReplayResult(toolId);
  const s2 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-hydrate-1',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
      { role: 'user', content: [{ type: 'text', text: longUserMsg }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: toolId, name: 'read', arguments: '{"file_path":"a.txt"}' }] },
      { role: 'tool', toolCallId: toolId, content: [{ type: 'text', text: 'ok' }] },
    ],
  })) {
    s2.push(ch);
  }
  assert.equal(capturedBaselineInScript, 3);
  assert.equal(s2.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '最终回答完整到达！');
  assert.equal(s2[s2.length - 1].reason.kind, 'stop');
});

test('Gemini Web CDP polish: interactive @LocalMCP mention popup selection, live running->completed tool replay via resultPromise, and web model switcher', async () => {
  const dir = makeTempDir('localmcp-gemini-polish-');

  // Minimal DOM helper for vm script verification
  function makeEl(tag, { attrs = {}, classes = [], text = '', children = [], onClick = null } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      classes: [...classes],
      childNodes: [],
      parentElement: null,
      clicked: false,
      click() { this.clicked = true; if (onClick) onClick(); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      getBoundingClientRect() { return { width: 200, height: 32 }; },
      matches(sel) {
        return sel.split(',').map((s) => s.trim()).some((part) => {
          if (!part || /\s/.test(part)) return false;
          let rem = part;
          const attrRe = /\[([a-zA-Z0-9_-]+)(\*?=)"([^"]*)"\]/g;
          let m;
          while ((m = attrRe.exec(part)) !== null) {
            const [, k, op, v] = m;
            if (k === 'class' && op === '*=') {
              if (!this.classes.some((c) => c.includes(v))) return false;
            } else if (this.getAttribute(k) !== v) return false;
          }
          rem = rem.replace(attrRe, '');
          const clsRe = /\.([a-zA-Z0-9_-]+)/g;
          while ((m = clsRe.exec(rem)) !== null) {
            if (!this.classes.includes(m[1])) return false;
          }
          rem = rem.replace(clsRe, '').trim();
          return !rem || this.tagName === rem.toUpperCase();
        });
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const walk = (n) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 1) {
              if (parts.some((p) => {
                const toks = p.split(/\s+/);
                if (toks.length === 1) return ch.matches(toks[0]);
                return ch.matches(toks[toks.length - 1]) && ch.parentElement && ch.parentElement.matches(toks[0]);
              })) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      get textContent() { return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); },
      get innerText() { return this.textContent; },
    };
    if (text) el.childNodes.push({ nodeType: 3, nodeValue: text });
    for (const ch of children) { ch.parentElement = el; el.childNodes.push(ch); }
    return el;
  }
  const runVm = (script, doc) => vm.runInNewContext(script, {
    document: doc,
    window: { getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });

  // 1. Mention popup script clicks exact LocalMCP mat-option over longer/unrelated options
  const optOther = makeEl('mat-option', { text: 'Google Drive' });
  const optExact = makeEl('mat-option', { text: 'LocalMCP' });
  const optLonger = makeEl('mat-option', { text: 'LocalMCP Legacy Connector' });
  const mentionDoc = makeEl('document', { children: [optOther, optLonger, optExact] });
  const mentionRes = runVm(buildClickMentionOptionScript('LocalMCP'), mentionDoc);
  assert.equal(mentionRes.selected, true);
  assert.equal(mentionRes.text, 'LocalMCP');
  assert.equal(optExact.clicked, true);
  assert.equal(optLonger.clicked, false);

  // 2. Dynamic model discovery & switching (arbitrary user models like Helium / Neon, zero hardcoding)
  assert.equal(buildWebModelId('Neon'), `${GEMINI_WEB_MODEL_PREFIX}Neon`);
  assert.equal(parseWebModelLabel('web:Neon'), 'Neon');
  assert.equal(parseWebModelLabel(GEMINI_CDP_MODEL_ID), '');

  const heliumBtn = makeEl('button', { attrs: { 'data-test-id': 'bard-mode-menu-button' }, text: 'Helium' });
  const heliumDoc = makeEl('document', { children: [heliumBtn] });
  const openMenuRes = runVm(buildOpenModelMenuScript(), heliumDoc);
  assert.equal(openMenuRes.found, true);
  assert.equal(openMenuRes.openedMenu, true);
  assert.equal(openMenuRes.currentText, 'Helium');
  assert.equal(heliumBtn.clicked, true);

  const optHelium = makeEl('button', { classes: ['mat-mdc-menu-item'], attrs: { role: 'menuitemradio', 'aria-checked': 'true' }, text: 'Helium\nFast everyday model' });
  const optNeon = makeEl('button', { classes: ['mat-mdc-menu-item'], attrs: { role: 'menuitemradio', 'aria-checked': 'false' }, text: 'Neon\nAdvanced reasoning model' });
  const optNoise = makeEl('button', { classes: ['mat-mdc-menu-item'], attrs: { role: 'menuitem' }, text: 'Upgrade' });
  const menuDoc = makeEl('document', { children: [optHelium, optNeon, optNoise] });
  const readMenuRes = runVm(buildReadModelMenuOptionsScript(), menuDoc);
  assert.deepEqual(JSON.parse(JSON.stringify(readMenuRes.options)), [
    { label: 'Helium', description: 'Fast everyday model', selected: true },
    { label: 'Neon', description: 'Advanced reasoning model', selected: false },
  ]);

  const heliumBtn2 = makeEl('button', { attrs: { 'data-test-id': 'bard-mode-menu-button' }, text: 'Helium' });
  const alreadyRes = runVm(buildDetectModelSwitcherScript('Helium'), makeEl('document', { children: [heliumBtn2] }));
  assert.equal(alreadyRes.alreadySelected, true);
  assert.equal(heliumBtn2.clicked, false);

  const switchToNeonRes = runVm(buildDetectModelSwitcherScript('Neon'), makeEl('document', { children: [heliumBtn2] }));
  assert.equal(switchToNeonRes.openedMenu, true);
  assert.equal(heliumBtn2.clicked, true);

  const pickModelRes = runVm(buildClickModelOptionScript('Neon'), menuDoc);
  assert.equal(pickModelRes.selected, true);
  assert.equal(pickModelRes.text, 'Neon');
  assert.equal(optNeon.clicked, true);
  assert.equal(optHelium.clicked, false);

  // 3. End-to-end: live listModels() discovery (Helium/Neon) + persistence + model switch (web:Neon) + @LocalMCP popup + LIVE running->completed tool replay
  const stateFile = path.join(dir, 'bindings.json');
  const bindingStore = createGeminiBindingStore({ stateFile });
  const openTabs = [
    { id: 'TAB-POLISH', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-POLISH' },
  ];
  let modelSwitcherOpened = false;
  let modelOptionClicked = false;
  let mentionPopupClicked = false;
  const insertedTexts = [];
  let typedKeyChars = '';
  let finalReady = false;

  const mockFetch = async (reqUrl) => {
    if (reqUrl.endsWith('/json/list')) return { ok: true, status: 200, json: async () => openTabs };
    if (reqUrl.includes('/json/new?')) {
      const created = { id: 'TAB-POLISH', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-POLISH' };
      openTabs.push(created);
      return { ok: true, status: 200, json: async () => created };
    }
    throw new Error(`Unexpected fetch: ${reqUrl}`);
  };

  let polishComposerBuf = '';
  let polishSentCount = 0;
  let polishLastUserText = '';
  let polishLastUserId = '';

  class PolishMockWS extends EventTarget {
    constructor(wsUrl) { super(); this.wsUrl = wsUrl; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Input.insertText') {
        insertedTexts.push(msg.params.text);
        polishComposerBuf += String(msg.params.text || '');
      } else if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        typedKeyChars += msg.params.text;
        polishComposerBuf += String(msg.params.text);
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const pageHref = 'https://gemini.google.com/app';
        const pageChatId = null;
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        if (expr.includes('ready: inputFound')) {
          result = { result: { value: { ready: true, readyState: 'complete', busy: false, hasDraft: false, responseCount: 0, userQueryCount: polishSentCount, lastUserText: polishLastUserText, lastUserId: polishLastUserId, lastContainerId: polishLastUserId, href: pageHref, title: 'Gemini' } } };
        } else if (expr.includes('ignoreRe') && expr.includes('menuitemradio')) {
          result = {
            result: {
              value: {
                options: [
                  { label: 'Helium', description: 'Fast everyday model', selected: true },
                  { label: 'Neon', description: 'Advanced reasoning model', selected: false },
                ],
              },
            },
          };
        } else if (expr.includes('bard-mode-menu-button') && !expr.includes('sendSels')) {
          modelSwitcherOpened = true;
          result = { result: { value: { found: true, alreadySelected: modelOptionClicked, openedMenu: !modelOptionClicked, currentText: modelOptionClicked ? 'Neon高' : 'Helium' } } };
        } else if (expr.includes('menuitemradio')) {
          modelOptionClicked = true;
          result = { result: { value: { selected: true, text: 'Neon' } } };
        } else if (expr.includes('at-mentions-menu-redesign-panel')) {
          mentionPopupClicked = true;
          result = { result: { value: { selected: true, text: 'LocalMCP' } } };
        } else if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 100, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('scrollIntoView')) {
          if (chatIdOk) polishComposerBuf = '';
          result = { result: { value: chatIdOk ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId } : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('sendSels')) {
          if (chatIdOk) {
            polishSentCount += 1;
            polishLastUserText = polishComposerBuf;
            polishLastUserId = `polish-u-${polishSentCount}`;
            polishComposerBuf = '';
          }
          result = { result: { value: chatIdOk ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true } : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('bodySels')) {
          result = {
            result: {
              value: finalReady
                ? { count: 1, hasNew: true, lastUserText: polishLastUserText, lastUserId: polishLastUserId, userQueryCount: polishSentCount, text: '已切到 Neon 并完成执行。', busy: false, href: 'https://gemini.google.com/app/polish-chat-1', title: 'Gemini Neon' }
                : { count: 1, hasNew: true, lastUserText: polishLastUserText, lastUserId: polishLastUserId, userQueryCount: polishSentCount, text: '', busy: true, href: 'https://gemini.google.com/app/polish-chat-1', title: 'Gemini Neon' },
            },
          };
        }
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result }) })));
    }
    close() { queueMicrotask(() => this.dispatchEvent(new Event('close'))); }
  }

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore,
    ensureSessionExposed: () => ({ alias: 'demo', cwd: 'D:\\Demo' }),
    fetchImpl: mockFetch,
    WebSocketImpl: PolishMockWS,
    pollIntervalMs: 10,
    stableMs: 20,
    mentionTimeoutMs: 100,
    modelMenuTimeoutMs: 100,
    maxWaitMs: 2000,
  });

  // Live model discovery via listModels() finds default + Helium + Neon and persists in bindingStore
  const listedModels = await adapter.listModels(GEMINI_CDP_PROVIDER_ID);
  assert.deepEqual(listedModels.map((m) => m.id), [GEMINI_CDP_MODEL_ID, 'web:Helium', 'web:Neon']);
  assert.equal(listedModels[1].name, 'Gemini Web · Helium');
  assert.equal(listedModels[2].name, 'Gemini Web · Neon');
  const reloadedStore = createGeminiBindingStore({ stateFile });
  assert.deepEqual(
    reloadedStore.getMeta('discoveredWebModels').models.map((m) => m.label),
    ['Helium', 'Neon'],
  );
  modelSwitcherOpened = false;

  // Deferred promise simulating a slow MCP tool (resolves 60ms AFTER it starts!)
  let resolveSlowTool;
  let toolFinished = false;
  const slowToolPromise = new Promise((resolve) => {
    resolveSlowTool = (val) => { toolFinished = true; resolve(val); };
  });

  setTimeout(() => {
    adapter.recordExternalToolCall('dsh-polish-1', {
      name: 'pwsh',
      arguments: { command: 'npm test' },
      resultPromise: slowToolPromise,
    });
    setTimeout(() => resolveSlowTool({ isError: false, content: [{ type: 'text', text: '96/96 passed' }] }), 60);
  }, 60);

  const s1 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: 'web:Neon',
    sessionId: 'dsh-polish-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: '跑一下测试' }] }],
  })) {
    s1.push(ch);
  }
  // Verify Neon model switched + @LocalMCP popup clicked + tool-call yielded BEFORE slowToolPromise finished!
  assert.equal(modelSwitcherOpened, true);
  assert.equal(modelOptionClicked, true);
  assert.equal(mentionPopupClicked, true);
  assert.equal(typedKeyChars, '@LocalMCP');
  assert.match(insertedTexts[0], /^<dsh-bind /, 'Quill already inserted the separator after the chip');
  assert.equal(s1[s1.length - 1].reason.kind, 'tool-calls');
  assert.equal(toolFinished, false, 'tool-call must be echoed to DSH immediately while tool is still running!');

  // DSH tools/execute awaits the live promise and receives exact result once done
  const liveCallId = s1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call').block.id;
  const liveResult = await adapter.consumeReplayResult(liveCallId);
  assert.equal(toolFinished, true);
  assert.equal(liveResult.content[0].text, '96/96 passed');

  // Resume Step 2 -> final text
  finalReady = true;
  const s2 = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: 'web:Neon',
    sessionId: 'dsh-polish-1',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '跑一下测试' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: liveCallId, name: 'pwsh', arguments: '{"command":"npm test"}' }] },
      { role: 'tool', toolCallId: liveCallId, content: [{ type: 'text', text: '96/96 passed' }] },
    ],
  })) {
    s2.push(ch);
  }
  assert.equal(s2.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '已切到 Neon 并完成执行。');
  assert.equal(s2[s2.length - 1].reason.kind, 'stop');
});

test('Gemini Web CDP UX polish: native reasoning stream, rich Markdown DOM fidelity, silent first-turn model discovery, page error fast-fail & focusBoundTab', async () => {
  const dir = makeTempDir('localmcp-gemini-ux-');

  function makeEl(tag, { attrs = {}, classes = [], text = '', children = [] } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      classes: [...classes],
      childNodes: [],
      parentElement: null,
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      getBoundingClientRect() { return { width: 200, height: 32 }; },
      matches(sel) {
        return sel.split(',').map((s) => s.trim()).some((part) => {
          if (!part || /\s/.test(part)) return false;
          let rem = part;
          const attrRe = /\[([a-zA-Z0-9_-]+)(\*?=)"([^"]*)"\]/g;
          let m;
          while ((m = attrRe.exec(part)) !== null) {
            const [, k, op, v] = m;
            if (k === 'class' && op === '*=') {
              if (!this.classes.some((c) => c.includes(v))) return false;
            } else if (this.getAttribute(k) !== v) return false;
          }
          rem = rem.replace(attrRe, '');
          const clsRe = /\.([a-zA-Z0-9_-]+)/g;
          while ((m = clsRe.exec(rem)) !== null) {
            if (!this.classes.includes(m[1])) return false;
          }
          rem = rem.replace(clsRe, '').trim();
          return !rem || this.tagName === rem.toUpperCase();
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches && cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const walk = (n) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 1) {
              if (parts.some((p) => {
                const toks = p.split(/\s+/);
                if (toks.length === 1) return ch.matches(toks[0]);
                return ch.matches(toks[toks.length - 1]) && ch.parentElement && ch.parentElement.matches(toks[0]);
              })) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      get textContent() { return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); },
      get innerText() { return this.textContent; },
    };
    if (text) el.childNodes.push({ nodeType: 3, nodeValue: text });
    for (const ch of children) { ch.parentElement = el; el.childNodes.push(ch); }
    return el;
  }

  // 1. Rich Markdown + separated thoughts extraction
  const thoughtsEl = makeEl('model-thoughts', {
    children: [
      makeEl('button', { text: 'Show thinking' }),
      makeEl('div', { text: 'Show thinking' }),
      makeEl('p', { text: '先检查依赖再输出表格。' }),
    ],
  });
  const tableEl = makeEl('table', {
    children: [
      makeEl('tr', { children: [makeEl('th', { text: '模型' }), makeEl('th', { text: '状态' })] }),
      makeEl('tr', { children: [makeEl('td', { text: 'Neon' }), makeEl('td', { text: '可用' })] }),
    ],
  });
  const olEl = makeEl('ol', {
    children: [
      makeEl('li', { children: [makeEl('strong', { text: '第一步' }), makeEl('span', { text: '：检查 ' }), makeEl('a', { attrs: { href: 'https://example.com' }, text: '文档' })] }),
      makeEl('li', { children: [makeEl('em', { text: '第二步' }), makeEl('span', { text: '：运行测试' })] }),
    ],
  });
  const bodyEl = makeEl('message-content', {
    children: [
      makeEl('blockquote', { text: '重要提示' }),
      olEl,
      tableEl,
    ],
  });
  const respEl = makeEl('model-response', { children: [thoughtsEl, bodyEl] });
  const doc = makeEl('document', { children: [respEl] });
  const readSnap = vm.runInNewContext(buildReadResponseScript(0), {
    document: doc,
    window: { location: { href: 'https://gemini.google.com/app/ux-1' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });
  assert.equal(readSnap.thoughts, '先检查依赖再输出表格。');
  assert.ok(!readSnap.text.includes('先检查依赖再输出表格'), 'thoughts must not leak into text');
  assert.match(readSnap.text, /> 重要提示/);
  assert.match(readSnap.text, /1\. \*\*第一步\*\*：检查 \[文档\]\(https:\/\/example\.com\)/);
  assert.match(readSnap.text, /2\. \*第二步\*：运行测试/);
  assert.match(readSnap.text, /\| 模型 \| 状态 \|\n\| --- \| --- \|\n\| Neon \| 可用 \|/);

  // 2. End-to-end: native reasoning streaming + silent first-turn model discovery + focusBoundTab
  const stateFile = path.join(dir, 'bindings.json');
  const bindingStore = createGeminiBindingStore({ stateFile });
  const openTabs = [
    { id: 'TAB-UX', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-UX' },
  ];
  let broughtToFront = false;
  let pollStep = 0;
  let failWithPageError = false;

  const mockFetch = async (reqUrl) => {
    if (reqUrl.endsWith('/json/list')) return { ok: true, status: 200, json: async () => openTabs };
    if (reqUrl.includes('/json/new?')) return { ok: true, status: 200, json: async () => openTabs[0] };
    throw new Error(`Unexpected fetch: ${reqUrl}`);
  };

  let uxComposerBuf = '';
  let uxSentCount = 0;
  let uxLastUserText = '';
  let uxLastUserId = '';

  class UxMockWS extends EventTarget {
    constructor(wsUrl) { super(); this.wsUrl = wsUrl; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Page.bringToFront') {
        broughtToFront = true;
      } else if (msg.method === 'Input.insertText') {
        uxComposerBuf += String(msg.params.text || '');
      } else if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        uxComposerBuf += String(msg.params.text);
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const pageHref = openTabs[0].url;
        const chatIdMatch = String(pageHref || '').match(/\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
        const pageChatId = chatIdMatch ? `app:${chatIdMatch[1]}` : null;
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        if (expr.includes('ready: inputFound')) {
          result = { result: { value: { ready: true, readyState: 'complete', busy: false, hasDraft: false, responseCount: 0, userQueryCount: uxSentCount, lastUserText: uxLastUserText, lastUserId: uxLastUserId, lastContainerId: uxLastUserId, needsLogin: false, href: pageHref, title: 'Gemini' } } };
        } else if (expr.includes('ignoreRe') && expr.includes('menuitemradio')) {
          result = { result: { value: { options: [{ label: 'Helium', description: 'Fast', selected: true }, { label: 'Neon', description: 'Deep', selected: false }] } } };
        } else if (expr.includes('bard-mode-menu-button')) {
          result = { result: { value: { found: true, openedMenu: true, currentText: 'Helium' } } };
        } else if (expr.includes('at-mentions-menu-redesign-panel')) {
          result = { result: { value: { selected: true, text: 'LocalMCP' } } };
        } else if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 100, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          result = {
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          };
        } else if (expr.includes('scrollIntoView')) {
          if (chatIdOk) uxComposerBuf = '';
          result = { result: { value: chatIdOk ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId } : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('sendSels')) {
          if (chatIdOk) {
            uxSentCount += 1;
            uxLastUserText = uxComposerBuf;
            uxLastUserId = `ux-u-${uxSentCount}`;
            uxComposerBuf = '';
          }
          result = { result: { value: chatIdOk ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true } : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } };
        } else if (expr.includes('bodySels')) {
          if (failWithPageError) {
            result = { result: { value: { count: 0, hasNew: false, lastUserText: uxLastUserText, lastUserId: uxLastUserId, userQueryCount: uxSentCount, text: '', thoughts: '', busy: false, pageError: 'Something went wrong. Please try again.', href: openTabs[0].url, title: 'Gemini' } } };
          } else {
            pollStep += 1;
            openTabs[0].url = 'https://gemini.google.com/app/ux-chat-99';
            if (pollStep === 1) {
              result = { result: { value: { count: 1, hasNew: true, lastUserText: uxLastUserText, lastUserId: uxLastUserId, userQueryCount: uxSentCount, text: '', thoughts: '正在分析你的代码…', busy: true, pageError: '', href: openTabs[0].url, title: 'UX Chat' } } };
            } else {
              result = { result: { value: { count: 1, hasNew: true, lastUserText: uxLastUserText, lastUserId: uxLastUserId, userQueryCount: uxSentCount, text: '分析完成，一切正常。', thoughts: '正在分析你的代码…完成。', busy: false, pageError: '', href: openTabs[0].url, title: 'UX Chat' } } };
            }
          }
        }
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result }) })));
    }
    close() { queueMicrotask(() => this.dispatchEvent(new Event('close'))); }
  }

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore,
    fetchImpl: mockFetch,
    WebSocketImpl: UxMockWS,
    pollIntervalMs: 10,
    stableMs: 20,
    mentionTimeoutMs: 25,
    modelMenuTimeoutMs: 50,
    maxWaitMs: 2000,
  });

  const chunks = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-ux-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: '分析一下' }] }],
  })) {
    chunks.push(ch);
  }
  const reasoningEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning');
  const textEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'text');
  assert.ok(reasoningEnd, `expected native reasoning block, got chunks: ${JSON.stringify(chunks)}`);
  assert.equal(reasoningEnd.block.text, '正在分析你的代码…完成。');
  assert.ok(textEnd, 'expected text block after reasoning');
  assert.equal(textEnd.block.text, '分析完成，一切正常。');
  assert.equal(chunks[chunks.length - 1].reason.kind, 'stop');

  // First live turn silently discovered Helium & Neon without manual /localmcp cdp models
  assert.deepEqual(
    bindingStore.getMeta('discoveredWebModels').models.map((m) => m.label),
    ['Helium', 'Neon'],
  );

  // focusBoundTab brings the bound tab to front
  const focusRes = await adapter.focusBoundTab('dsh-ux-1');
  assert.equal(focusRes.focused, true);
  assert.equal(broughtToFront, true);

  // Page error fails fast instead of waiting until maxWaitMs
  failWithPageError = true;
  const errChunks = [];
  for await (const ch of adapter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-ux-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: '再试一次' }] }],
  })) {
    errChunks.push(ch);
  }
  const lastErr = errChunks[errChunks.length - 1];
  assert.equal(lastErr.reason.kind, 'error');
  assert.match(lastErr.reason.failure.message, /Something went wrong/);
});

test('Gemini Web CDP real-DOM calibration: gem-mode-menu 2-line models, upsell/thinking_level filter, data-mode-id click, mention sidebar guard, message-actions noise & sessionId prompt', () => {
  function makeEl(tag, { classes = [], attrs = {}, text = '', children = [] } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      classes: [...classes],
      attrs: { ...attrs },
      childNodes: [],
      parentElement: null,
      clicked: false,
      classList: { contains: (c) => el.classes.includes(c) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      getBoundingClientRect() { return { width: 120, height: 32 }; },
      click() { this.clicked = true; },
      matches(sel) {
        return sel.split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
          let rem = part;
          const attrRe = /\[([^\]=]+)(?:(\*?=)"([^"]*)")?\]/g;
          let m;
          while ((m = attrRe.exec(part)) !== null) {
            const [, k, op, v] = m;
            if (!op) {
              if (this.getAttribute(k) === null) return false;
            } else if (op === '*=') {
              if (!String(this.getAttribute(k) || '').includes(v)) return false;
            } else if (this.getAttribute(k) !== v) return false;
          }
          rem = rem.replace(attrRe, '');
          const clsRe = /\.([a-zA-Z0-9_-]+)/g;
          while ((m = clsRe.exec(rem)) !== null) {
            if (!this.classes.includes(m[1])) return false;
          }
          rem = rem.replace(clsRe, '').trim();
          return !rem || this.tagName === rem.toUpperCase();
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches && cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const walk = (n) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 1) {
              if (parts.some((p) => {
                const toks = p.split(/\s+/);
                if (toks.length === 1) return ch.matches(toks[0]);
                return ch.matches(toks[toks.length - 1]) && ch.closest(toks[0]);
              })) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      get textContent() { return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); },
      get innerText() { return this.textContent; },
    };
    if (text) el.childNodes.push({ nodeType: 3, nodeValue: text });
    for (const ch of children) { ch.parentElement = el; el.childNodes.push(ch); }
    return el;
  }
  const runVm = (script, doc) => vm.runInNewContext(script, {
    document: doc,
    window: { location: { href: 'https://gemini.google.com/app/live-dom-1' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });

  // 1. Real Chrome 159 <gem-menu data-test-id="gem-mode-menu"> structure
  const itemAuto = makeEl('gem-menu-item', { attrs: { role: 'menuitemradio', 'data-mode-id': '8c46e95b1a07cecc', 'aria-checked': 'false' }, text: '自动\n根据需求调整回答' });
  const itemHelium = makeEl('gem-menu-item', { attrs: { role: 'menuitemradio', 'data-mode-id': '56fdd199312815e2', 'aria-checked': 'false' }, text: '日常帮助\nHelium' });
  const itemNeon = makeEl('gem-menu-item', { classes: ['selected'], attrs: { role: 'menuitemradio', 'data-mode-id': 'e6fa609c3fa255c0', 'aria-checked': 'true' }, text: '更深入的分析\nNeon' });
  const itemUpsell = makeEl('gem-menu-item', { attrs: { role: 'menuitemradio', 'data-mode-id': 'upsell_MODE_CATEGORY_ULTRA', 'aria-checked': 'false' }, text: '代码和复杂工作\nCarbon' });
  const itemThinking = makeEl('gem-menu-item', { attrs: { role: 'menuitem', value: 'thinking_level' }, text: '思考等级' });
  const modeMenu = makeEl('gem-menu', { attrs: { role: 'menu', 'data-test-id': 'gem-mode-menu' }, children: [itemAuto, itemHelium, itemNeon, itemUpsell, itemThinking] });
  const modeDoc = makeEl('document', { children: [modeMenu] });

  const readRes = runVm(buildReadModelMenuOptionsScript(), modeDoc);
  assert.deepEqual(JSON.parse(JSON.stringify(readRes.options)), [
    { label: '自动', description: '根据需求调整回答', selected: false, modeId: '8c46e95b1a07cecc' },
    { label: 'Helium', description: '日常帮助', selected: false, modeId: '56fdd199312815e2' },
    { label: 'Neon', description: '更深入的分析', selected: true, modeId: 'e6fa609c3fa255c0' },
  ]);

  // Clicking by modeId clicks exact Helium option; clicking by label also parses 2-line item
  const clickById = runVm(buildClickModelOptionScript('Helium', '56fdd199312815e2'), modeDoc);
  assert.equal(clickById.selected, true);
  assert.equal(itemHelium.clicked, true);
  assert.equal(itemUpsell.clicked, false);

  const clickByLabel = runVm(buildClickModelOptionScript('Neon'), modeDoc);
  assert.equal(clickByLabel.selected, true);
  assert.equal(clickByLabel.text, 'Neon');
  assert.equal(itemNeon.clicked, true);

  // 2. Real @LocalMCP popup vs sidebar chat named "LocalMCP"
  const sidebarChat = makeEl('button', { attrs: { role: 'menuitem' }, text: 'LocalMCP' });
  const sidebar = makeEl('side-navigation-v2', { children: [sidebarChat] });
  const popupItem = makeEl('button', { attrs: { role: 'menuitem' }, text: 'LocalMCP' });
  const popupPanel = makeEl('div', { classes: ['cdk-overlay-pane', 'at-mentions-menu-redesign-panel'], children: [popupItem] });
  const mentionDoc = makeEl('document', { children: [sidebar, popupPanel] });
  const mentionPick = runVm(buildClickMentionOptionScript('LocalMCP'), mentionDoc);
  assert.equal(mentionPick.selected, true);
  assert.equal(popupItem.clicked, true);
  assert.equal(sidebarChat.clicked, false, 'must NEVER click a sidebar history item named LocalMCP');

  // Even if popup hasn't opened yet, sidebar item must NEVER be clicked
  const noPopupSidebar = makeEl('button', { attrs: { role: 'menuitem' }, text: 'LocalMCP' });
  const noPopupDoc = makeEl('document', { children: [makeEl('side-navigation-v2', { children: [noPopupSidebar] })] });
  const noPopupPick = runVm(buildClickMentionOptionScript('LocalMCP'), noPopupDoc);
  assert.equal(noPopupPick.selected, false);
  assert.equal(noPopupSidebar.clicked, false);

  // 3. Real <model-response> with <thinking-overlay> and <message-actions> noise
  const thinkingOverlay = makeEl('thinking-overlay', { children: [makeEl('p', { text: '这是 thinking-overlay 里的真实思考' })] });
  const msgActions = makeEl('message-actions', { text: '用户原话不应泄漏进正文' });
  const realBody = makeEl('message-content', {
    children: [
      makeEl('div', { classes: ['markdown', 'markdown-main-panel'], children: [makeEl('p', { text: '这是纯净的正文回复。' })] }),
    ],
  });
  const realResp = makeEl('model-response', { children: [thinkingOverlay, realBody, msgActions] });
  const realSnap = runVm(buildReadResponseScript(0), makeEl('document', { children: [realResp] }));
  assert.equal(realSnap.thoughts, '这是 thinking-overlay 里的真实思考');
  assert.equal(realSnap.text, '这是纯净的正文回复。');
  assert.ok(!realSnap.text.includes('用户原话不应泄漏进正文'));

  // 4. buildGeminiOutboundPrompt includes both sessionAlias and sessionId when distinct
  const outbound = buildGeminiOutboundPrompt({
    messages: [{ role: 'user', content: '你好' }],
    sessionId: 'sess-real-9876',
    sessionAlias: 'geminilocalmcp',
    sessionMeta: { cwd: 'D:\\Projects\\Demo' },
  });
  assert.match(outbound.promptText, /<dsh-bind\b[^>]*session="geminilocalmcp"/);
  assert.match(outbound.promptText, /session_id="sess-real-9876"/);
  assert.match(outbound.promptText, /dsh_session="geminilocalmcp"/);
});

test('Gemini Web CDP zero-regex auxiliary routing: classifies structural auxiliary calls, routes to API model, and protects CDP tabs', async () => {
  let fetchCalls = 0;
  const routedCalls = [];
  const adapterWithRouter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore: createGeminiBindingStore({ stateFile: null }),
    isMainRequest: (opts) => isDeepFrozenLoopRequest(opts),
    routeAuxiliary: async (opts, cls) => {
      routedCalls.push({ purpose: cls.purpose, reason: cls.reason, sessionId: opts.sessionId || '' });
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: `ROUTED:${cls.purpose || cls.reason}` };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: `ROUTED:${cls.purpose || cls.reason}` } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('CDP must NOT be called for auxiliary/stateless calls!');
    },
  });

  // 1. Structural classification checks (zero prompt-text regexes)
  const frozenMain = Object.freeze({
    sessionId: 'dsh-main-1',
    messages: Object.freeze([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]),
  });
  assert.equal(isDeepFrozenLoopRequest(frozenMain), true);
  assert.equal(classifyLlmRequest(frozenMain, { isMainRequest: isDeepFrozenLoopRequest }).kind, 'main');
  assert.equal(classifyLlmRequest({ messages: [] }).kind, 'auxiliary');
  assert.equal(classifyLlmRequest({ sessionId: 's1', purpose: 'timeline-report', messages: [] }).kind, 'auxiliary');
  assert.equal(classifyLlmRequest({ sessionId: 's1', messages: [] }, { isMainRequest: isDeepFrozenLoopRequest }).kind, 'auxiliary');

  // 2. Auxiliary call WITH same sessionId (e.g. Timeline report / custom plugin hook) routes to API model, 0 CDP calls
  const routedChunks = [];
  for await (const ch of adapterWithRouter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-active-sess-1',
    purpose: 'timeline-report',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a Timeline report' }] }],
  })) {
    routedChunks.push(ch);
  }
  assert.equal(fetchCalls, 0, 'must open ZERO Chrome tabs when auxiliary request is shunted to API model');
  assert.equal(routedCalls.length, 1);
  assert.equal(routedChunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'ROUTED:timeline-report');
  assert.equal(routedChunks[routedChunks.length - 1].reason.kind, 'stop');

  // 3. Hand-built (non-frozen) plugin call with same sessionId and no purpose still routes via isMainRequest -> false
  const pluginChunks = [];
  for await (const ch of adapterWithRouter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    sessionId: 'dsh-active-sess-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'custom plugin background task' }] }],
  })) {
    pluginChunks.push(ch);
  }
  assert.equal(fetchCalls, 0);
  assert.equal(routedCalls.length, 2);
  assert.equal(pluginChunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'ROUTED:host_classified');

  // 4. Without an API fallback router: title purpose synthesizes local title; other auxiliary calls quietly skip
  const adapterNoRouter = createGeminiCdpLlmAdapter({
    cdpUrl: 'http://127.0.0.1:9222',
    bindingStore: createGeminiBindingStore({ stateFile: null }),
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('CDP must NOT be called for auxiliary/stateless calls!');
    },
  });
  const titleChunks = [];
  for await (const ch of adapterNoRouter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我重构登录模块的鉴权逻辑' }] }],
  })) {
    titleChunks.push(ch);
  }
  assert.equal(fetchCalls, 0);
  const titleText = titleChunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  assert.equal(titleText, '帮我重构登录模块的鉴权逻辑');
  assert.equal(titleChunks[titleChunks.length - 1].reason.kind, 'stop');

  const bgChunks = [];
  for await (const ch of adapterNoRouter.stream({
    provider: GEMINI_CDP_PROVIDER_ID,
    model: GEMINI_CDP_MODEL_ID,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize internal telemetry' }] }],
  })) {
    bgChunks.push(ch);
  }
  assert.equal(fetchCalls, 0, 'must open ZERO Chrome tabs for stateless non-title background call');
  assert.equal(bgChunks[bgChunks.length - 1].reason.kind, 'error');
  assert.match(bgChunks[bgChunks.length - 1].reason.failure.message, /后台辅助请求/);
});

test('Gemini Web CDP bidirectional sync IR: strips DSH wrappers, detects web-ahead, dsh-ahead, and bilateral divergence', () => {
  const wrapped = '@LocalMCP <dsh-bind session="demo" cwd="D:\\app">rules</dsh-bind>\n\n<dsh-system mode="full">\nrules\n</dsh-system>\n\n<dsh-history>\n<user>hi</user>\n</dsh-history>\n\n帮我检查一下日志';
  assert.equal(stripDshPromptWrappers(wrapped), '帮我检查一下日志');

  // Legacy bracket wrappers and old v2 XML tags must NOT be parsed or stripped
  const legacyBracket = '[DSH 会话绑定: demo | 工作目录: D:\\app]\n\n[DSH 系统上下文]\nrules\n[DSH 系统上下文结束]\n\n帮我检查一下日志';
  assert.equal(stripDshPromptWrappers(legacyBracket), legacyBracket);
  const legacyXml = '<dsh-session-binding session="demo">r</dsh-session-binding>\n<dsh-system-context mode="initial">s</dsh-system-context>\n<dsh-cross-model-sync count="1">h</dsh-cross-model-sync>\n<dsh-runtime-injection non_user="true">n</dsh-runtime-injection>\n<dsh-user-steering id="u">st</dsh-user-steering>\n<dsh-image-manifest source="read_image">m</dsh-image-manifest>\n<dsh-file-attachment name="a.txt" />\n<dsh-image-attachment name="a.png" />\n正文';
  assert.equal(stripDshPromptWrappers(legacyXml), legacyXml);

  const baseLedger = {
    watermark: { dshTurnCount: 1, webTurnCount: 1 },
    entries: [],
  };
  const turn1 = { userText: '第一轮问题', assistantText: '第一轮回答' };
  const webExtra = { userText: '网页端单独追问', assistantText: '网页端单独回复' };
  const dshExtra = { userText: 'DSH 切 DeepSeek 追问', assistantText: 'DeepSeek 回复' };

  // 1. Web ahead (user chatted directly in Gemini Web) -> web_ahead, pulls webExtra
  const webAhead = reconcileSyncLedger({
    ledger: baseLedger,
    webTurns: [turn1, webExtra],
    dshTurns: [turn1],
  });
  assert.equal(webAhead.status, 'web_ahead');
  assert.equal(webAhead.diverged, false);
  assert.equal(webAhead.newWebTurns.length, 1);
  assert.equal(webAhead.newWebTurns[0].userText, '网页端单独追问');

  // 2. DSH ahead (user switched to another model in DSH) -> dsh_ahead
  const dshAhead = reconcileSyncLedger({
    ledger: baseLedger,
    webTurns: [turn1],
    dshTurns: [turn1, dshExtra],
  });
  assert.equal(dshAhead.status, 'dsh_ahead');
  assert.equal(dshAhead.diverged, false);
  assert.equal(dshAhead.newDshTurns.length, 1);

  // 3. Bilateral divergence (both DSH and Web advanced since watermark) -> diverged
  const diverged = reconcileSyncLedger({
    ledger: baseLedger,
    webTurns: [turn1, webExtra],
    dshTurns: [turn1, dshExtra],
  });
  assert.equal(diverged.status, 'diverged');
  assert.equal(diverged.diverged, true);
  assert.equal(diverged.divergence.webAheadCount, 1);
  assert.equal(diverged.divergence.dshAheadCount, 1);

  // 4. Historical hash mismatch with 0 new turns on both sides must NOT trigger a false-positive divergence
  const edited = reconcileSyncLedger({
    ledger: {
      watermark: { dshTurnCount: 1, webTurnCount: 1 },
      entries: [{ webTurnIdx: 0, userHash: 'old_hash_mismatch', assistantHash: 'old_hash' }],
    },
    webTurns: [turn1],
    dshTurns: [turn1],
  });
  assert.equal(edited.status, 'in_sync');
  assert.equal(edited.diverged, false);
  assert.equal(edited.historyEdited, true);

  // 5. Retroactive Markdown formatting during streaming (e.g. **bold**) must NOT duplicate chars or freeze subsequent deltas
  const poll1 = '刚才从 DSH 发过来的这条消息本身出现了严重的';
  const poll2 = '刚才从 DSH 发过来的这条消息本身出现了**严重的串位和截断**（你的真实发言被顶掉了';
  const poll3 = '刚才从 DSH 发过来的这条消息本身出现了**严重的串位和截断**（你的真实发言被顶掉了，且正文被截断）';
  let emitted = '';
  const d1 = computeStreamingTextDelta(emitted, poll1);
  emitted += d1;
  const d2 = computeStreamingTextDelta(emitted, poll2);
  emitted += d2;
  const d3 = computeStreamingTextDelta(emitted, poll3);
  emitted += d3;
  assert.equal(d2, '串位和截断**（你的真实发言被顶掉了');
  assert.equal(d3, '，且正文被截断）');
  assert.ok(!emitted.includes('严重的重的'), 'must not duplicate characters around retroactive markdown markers');

  // 6. Trailing <system-reminder> user message must not hijack latestUserText
  assert.equal(isSyntheticSystemUserMessage('<system-reminder>\nTime sampled\n</system-reminder>'), true);
  assert.equal(isSyntheticSystemUserMessage('真实的用户问题'), false);
  const outboundWithReminder = buildGeminiOutboundPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '真实的用户问题' }] },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled: 2026-12-28\n</system-reminder>' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/abc12345', lastSyncedCount: 0 },
  });
  assert.equal(outboundWithReminder.promptText, '真实的用户问题');

  // 7. Trailing time-context / developer / system-reminder after a tool result MUST still be recognized as tool continuation
  assert.equal(isToolContinuationMessages([
    { role: 'user', content: [{ type: 'text', text: 'check files' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'lmcp_echo_1', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'lmcp_echo_1', content: [{ type: 'text', text: 'ok' }] },
    { role: 'developer', content: [{ type: 'text', text: 'time-context\nTime sampled while preparing turn 21, step 15' }] },
  ]), true);
  assert.equal(isToolContinuationMessages([
    { role: 'tool', toolCallId: 'lmcp_echo_1', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled\n</system-reminder>' }] },
  ]), true);
  assert.equal(isToolContinuationMessages([
    { role: 'tool', toolCallId: 'lmcp_echo_1', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: '新的真实用户提问' }] },
  ]), false);

  // 8. Own lmcp_echo_* tool results must NOT be synced back into <dsh-history>
  const outboundNoEchoTool = buildGeminiOutboundPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', source: { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }, content: [{ type: 'text', text: '第一答' }] },
      { role: 'tool', toolCallId: 'lmcp_echo_abc123', content: [{ type: 'text', text: 'HUGE_FILE_DUMP_FROM_LOCALMCP' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/abc12345', lastSyncedCount: 0 },
  });
  assert.ok(!outboundNoEchoTool.promptText.includes('HUGE_FILE_DUMP_FROM_LOCALMCP'));

  // 9. Virtual-scroll ID anchoring: if baselineIds contains the last node's id, hasNew MUST stay false even when count > baselineCount
  const makeSimpleEl = (id, text) => ({
    nodeType: 1,
    tagName: 'MODEL-RESPONSE',
    id,
    childNodes: [{ nodeType: 3, nodeValue: text }],
    innerText: text,
    textContent: text,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    getAttribute: () => null,
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const docVirtualScroll = {
    title: 'Gemini',
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'model-response' ? [makeSimpleEl('old-1', 'old1'), makeSimpleEl('old-2', 'old2')] : []),
  };
  const snapVirtual = vm.runInNewContext(buildReadResponseScript(1, ['old-2']), {
    document: docVirtualScroll,
    window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });
  assert.equal(snapVirtual.hasNew, false);
  assert.equal(snapVirtual.text, '');

  // 9b. Hidden recycled DOM node (innerText === '') and historical text head fingerprint MUST both be rejected
  const hiddenRecycledEl = {
    ...makeSimpleEl('new-id-99', '确实不应该继续走打地鼠式正则拦截的路——这是一段历史回复'),
    innerText: '',
  };
  const snapHidden = vm.runInNewContext(buildReadResponseScript(1, ['old-1'], []), {
    document: {
      title: 'Gemini',
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'model-response' ? [makeSimpleEl('old-1', 'old1'), hiddenRecycledEl] : []),
    },
    window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });
  assert.equal(snapHidden.text, '', 'hidden recycled DOM node with empty innerText must return empty text');

  const visibleRecycledEl = makeSimpleEl('new-id-100', '确实不应该继续走打地鼠式正则拦截的路——这是一段历史回复，补充内容');
  const snapRecycledHead = vm.runInNewContext(buildReadResponseScript(1, ['old-1'], ['确实不应该继续走打地鼠式正则拦截的路——这是一段历史回复']), {
    document: {
      title: 'Gemini',
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'model-response' ? [makeSimpleEl('old-1', 'old1'), visibleRecycledEl] : []),
    },
    window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });
  assert.equal(snapRecycledHead.text, '', 'recycled historical response matching baselineTextHeads must be rejected');

  // 9c. Markdown-formatted recycled text vs plain innerText baseline, short replies (<16 chars),
  // recycled thoughts, and DOM-order guard (model-response preceding latest user-query) MUST all be rejected
  const mdCodeEl = {
    nodeType: 1,
    tagName: 'CODE',
    childNodes: [{ nodeType: 3, nodeValue: '@LocalMCP' }],
    textContent: '@LocalMCP',
    innerText: '@LocalMCP',
    getAttribute: () => null,
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const mdThoughtEl = {
    nodeType: 1,
    tagName: 'MODEL-THOUGHTS',
    childNodes: [{ nodeType: 3, nodeValue: '检查历史思考指纹拦截' }],
    textContent: '检查历史思考指纹拦截',
    innerText: '检查历史思考指纹拦截',
    getAttribute: () => null,
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const mdRecycledEl = {
    ...makeSimpleEl('new-id-101', '这一轮只有 @LocalMCP 提及和正文，没有重复附带。'),
    childNodes: [
      { nodeType: 3, nodeValue: '这一轮只有 ' },
      mdCodeEl,
      { nodeType: 3, nodeValue: ' 提及和正文，没有重复附带。' },
    ],
    querySelector: (sel) => (sel.includes('model-thoughts') ? mdThoughtEl : null),
  };
  const snapMdRecycled = vm.runInNewContext(
    buildReadResponseScript(1, ['old-1'], ['这一轮只有 @LocalMCP 提及和正文，没有重复附带。'], ['检查历史思考指纹拦截']),
    {
      document: {
        title: 'Gemini',
        querySelector: () => null,
        querySelectorAll: (sel) => (sel === 'model-response' ? [makeSimpleEl('old-1', 'old1'), mdRecycledEl] : []),
      },
      window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
    },
  );
  assert.equal(snapMdRecycled.text, '', 'markdown recycled text must match plain innerText baseline fingerprint');
  assert.equal(snapMdRecycled.thoughts, '', 'recycled historical thoughts must be rejected');

  const shortRecycledEl = makeSimpleEl('new-id-102', '收到，测试正常。');
  const snapShortRecycled = vm.runInNewContext(
    buildReadResponseScript(1, ['old-1'], ['收到，测试正常。']),
    {
      document: {
        title: 'Gemini',
        querySelector: () => null,
        querySelectorAll: (sel) => (sel === 'model-response' ? [makeSimpleEl('old-1', 'old1'), shortRecycledEl] : []),
      },
      window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
    },
  );
  assert.equal(snapShortRecycled.text, '', 'short (<16 chars) recycled historical response must be rejected');

  // DOM-order guard: when latest user-query is AFTER latest model-response (bit 4 not set), hasNew must be false
  const precedingRespEl = makeSimpleEl('new-id-103', '上一轮尚未归档的回复内容');
  const latestUserEl = {
    nodeType: 1,
    tagName: 'USER-QUERY',
    compareDocumentPosition: () => 2, // DOCUMENT_POSITION_PRECEDING
  };
  const snapBeforeUser = vm.runInNewContext(
    buildReadResponseScript(1, ['old-1'], [], [], 1),
    {
      document: {
        title: 'Gemini',
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (sel === 'model-response') return [precedingRespEl];
          if (sel === 'user-query') return [latestUserEl, latestUserEl];
          return [];
        },
      },
      window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
    },
  );
  assert.equal(snapBeforeUser.hasNew, false, 'model-response appearing before latest user-query must not be treated as new');
  assert.equal(snapBeforeUser.text, '');

  // buildReadyAndBaselineScript collects normalized responseTextHeads (including short replies), thoughtTextHeads, and userQueryCount
  const readyBaselineSnap = vm.runInNewContext(buildReadyAndBaselineScript(), {
    document: {
      title: 'Gemini',
      readyState: 'complete',
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes('ql-editor')) {
          return [{
            nodeType: 1,
            getBoundingClientRect: () => ({ width: 300, height: 40 }),
          }];
        }
        if (sel === 'model-response') return [shortRecycledEl, mdRecycledEl];
        if (sel === 'user-query') return [latestUserEl, { ...latestUserEl }];
        return [];
      },
    },
    window: { location: { href: 'https://gemini.google.com/app/test' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });
  assert.equal(readyBaselineSnap.userQueryCount, 2);
  assert.ok(readyBaselineSnap.responseTextHeads.includes('收到，测试正常。'));
  assert.ok(readyBaselineSnap.thoughtTextHeads.includes('检查历史思考指纹拦截'));

  // 10. Mid-turn context injection queue: classifies passive vs substantive injections, preserves continuation even with subagent/steering notices, and handles injection-only turns
  assert.equal(isPassiveSnapshotInjection('time-context\nTime sampled while preparing turn 21, step 15'), true);
  assert.equal(isPassiveSnapshotInjection('子代理 worker-1 已完成代码审查，发现 2 处问题'), false);
  const seen = new Set();
  const extracted = extractMidTurnInjections([
    { role: 'user', content: [{ type: 'text', text: '旧消息' }] },
    { role: 'tool', toolCallId: 'lmcp_echo_99', content: [{ type: 'text', text: 'tool out' }] },
    { role: 'developer', content: [{ type: 'text', text: 'time-context\nTime sampled while preparing turn 22' }] },
    { role: 'developer', content: [{ type: 'text', text: '子代理 reviewer 已完成，结论：LGTM' }] },
    { role: 'developer', content: [{ type: 'text', text: '子代理 reviewer 已完成，结论：LGTM' }] },
  ], 1, seen);
  assert.equal(extracted.passive.length, 1);
  assert.equal(extracted.active.length, 1, 'duplicate mid-turn injection must be deduplicated');
  assert.match(extracted.active[0].text, /子代理 reviewer/);

  const formattedInj = formatQueuedInjectionsPrompt(extracted.active);
  assert.match(formattedInj, /<dsh-notice\b[^>]*>/);
  assert.doesNotMatch(formattedInj, /<dsh-runtime-injection\b|<dsh-steer\b|并非用户本人新输入的普通对话/);
  assert.match(formattedInj, /子代理 reviewer/);
  assert.equal(stripDshPromptWrappers(`${formattedInj}\n\n真实用户问题`), '真实用户问题');

  // Active turn continuation MUST stay true even when a substantive subagent/steering message arrives right after an lmcp_echo_* tool result
  const activeTurnStub = { emittedToolCallIds: new Set(['lmcp_echo_99']), lastObservedMsgCount: 1 };
  assert.equal(isToolContinuationMessages([
    { role: 'user', content: [{ type: 'text', text: '主任务' }] },
    { role: 'tool', toolCallId: 'lmcp_echo_99', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: '[子代理 worker-1 汇报] 测试全部通过' }] },
  ], activeTurnStub), true);

  // Injection-only turn (subagent finishes after assistant replied, no new human user message) sends labeled injection instead of re-sending old user prompt
  const outboundInjOnly = buildGeminiOutboundPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '很久以前的老问题' }] },
      { role: 'assistant', source: { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }, content: [{ type: 'text', text: '之前的回答' }] },
      { role: 'developer', content: [{ type: 'text', text: '子代理 worker-2 已完成：构建成功' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/abc12345', lastSyncedCount: 2 },
  });
  assert.match(outboundInjOnly.promptText, /<dsh-notice\b[^>]*>/);
  assert.doesNotMatch(outboundInjOnly.promptText, /<dsh-runtime-injection\b|<dsh-steer\b|并非用户本人新输入的普通对话/);
  assert.match(outboundInjOnly.promptText, /子代理 worker-2 已完成/);
  assert.ok(!outboundInjOnly.promptText.includes('很久以前的老问题'));

  // 11. User image attachments emit ordered <dsh-images source="user-attachment"> & outboundImages for CDP upload
  const outboundWithImage = buildGeminiOutboundPrompt({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'att_img_1', name: 'screenshot.png', width: 1280, height: 720, mediaType: 'image/png', bytes: 1024 } },
          { type: 'text', text: '帮我看看这个界面有什么问题' },
        ],
      },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/abc12345', lastSyncedCount: 0 },
    sessionAlias: 'geminilocalmcp',
    resolveAttachmentPath: (kind, ref) => (kind === 'image' && ref.attachmentId === 'att_img_1' ? 'C:\\Users\\demo\\.dsh\\attachments\\screenshot.png' : ''),
  });
  assert.equal(outboundWithImage.outboundImages.length, 1);
  assert.equal(outboundWithImage.outboundImages[0].hostPath, 'C:\\Users\\demo\\.dsh\\attachments\\screenshot.png');
  assert.match(outboundWithImage.promptText, /<dsh-images source="user-attachment" count="1" delivery="cdp-native-upload">/);
  assert.match(outboundWithImage.promptText, /1\. name="screenshot\.png" path="C:\\Users\\demo\\\.dsh\\attachments\\screenshot\.png" size="1280x720" mime="image\/png"/);
  assert.doesNotMatch(outboundWithImage.promptText, /\bindex=|\s\|\s/);
  assert.match(outboundWithImage.promptText, /帮我看看这个界面有什么问题/);
  assert.equal(stripDshPromptWrappers(outboundWithImage.promptText), '帮我看看这个界面有什么问题');

  // 12. Ordered multi-image read_image manifest maps 1..N uploaded images to exact local paths & callIds
  const readManifest = formatImageDeliveryManifest([
    { name: 'a.png', path: 'D:\\work\\a.png', width: 800, height: 600, mimeType: 'image/png', callId: 'call_1', status: 'uploaded' },
    { name: 'b.jpg', path: 'D:\\work\\b.jpg', width: 640, height: 480, mimeType: 'image/jpeg', callId: 'call_2', status: 'uploaded' },
  ], { source: 'read_image', delivery: 'cdp-native-upload', nonUser: true });
  assert.match(readManifest, /<dsh-images source="read_image" count="2" delivery="cdp-native-upload" non_user="true">/);
  assert.match(readManifest, /1\. name="a\.png" path="D:\\work\\a\.png" size="800x600" mime="image\/png" call_id="call_1"/);
  assert.match(readManifest, /2\. name="b\.jpg" path="D:\\work\\b\.jpg" size="640x480" mime="image\/jpeg" call_id="call_2"/);
  assert.doesNotMatch(readManifest, /\bindex=|\s\|\s/);
  assert.equal(stripDshPromptWrappers(`${readManifest}\n\n后续正文`), '后续正文');
});

test('Gemini Web CDP: body text still extracted inside ancestor with "thought"/"tool-call" class & launchDedicatedChrome uses fixed profile dir', async () => {
  const dir = makeTempDir('localmcp-gemini-dedicated-');

  // 1. Ancestor wrapper with "has-thoughts" or "with-tool-call" class must NOT suppress real message-content body text
  function makeEl(tag, { classes = [], attrs = {}, text = '', children = [] } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      classes: [...classes],
      attrs: { ...attrs },
      childNodes: [],
      parentElement: null,
      classList: { contains: (c) => el.classes.includes(c) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      getBoundingClientRect() { return { width: 200, height: 40 }; },
      matches(sel) {
        return sel.split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
          let rem = part;
          const attrRe = /\[([^\]=]+)(?:(\*?=)"([^"]*)")?\]/g;
          let m;
          while ((m = attrRe.exec(part)) !== null) {
            const [, k, op, v] = m;
            if (!op) { if (this.getAttribute(k) === null) return false; }
            else if (op === '*=') { if (!String(this.getAttribute(k) || '').includes(v)) return false; }
            else if (this.getAttribute(k) !== v) return false;
          }
          rem = rem.replace(attrRe, '');
          const clsRe = /\.([a-zA-Z0-9_-]+)/g;
          while ((m = clsRe.exec(rem)) !== null) {
            if (!this.classes.includes(m[1])) return false;
          }
          rem = rem.replace(clsRe, '').trim();
          return !rem || this.tagName === rem.toUpperCase();
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches && cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const walk = (n) => {
          for (const ch of n.childNodes) {
            if (ch.nodeType === 1) {
              if (parts.some((p) => {
                const toks = p.split(/\s+/);
                if (toks.length === 1) return ch.matches(toks[0]);
                return ch.matches(toks[toks.length - 1]) && ch.closest(toks[0]);
              })) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      get textContent() { return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); },
      get innerText() { return this.textContent; },
    };
    if (text) el.childNodes.push({ nodeType: 3, nodeValue: text });
    for (const ch of children) { ch.parentElement = el; el.childNodes.push(ch); }
    return el;
  }
  const resp = makeEl('model-response', {
    classes: ['response-with-thoughts', 'has-tool-call-result'],
    children: [
      makeEl('thinking-overlay', { children: [makeEl('p', { text: '内部思考内容' })] }),
      makeEl('message-content', {
        children: [makeEl('div', { classes: ['markdown', 'markdown-main-panel'], children: [makeEl('p', { text: '这是工具调用后的完整正文。' })] })],
      }),
    ],
  });
  const snap = vm.runInNewContext(buildReadResponseScript(0), {
    document: makeEl('document', { children: [resp] }),
    window: { location: { href: 'https://gemini.google.com/app/test-chat' }, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) },
  });
  assert.equal(snap.thoughts, '内部思考内容');
  assert.equal(snap.text, '这是工具调用后的完整正文。');

  // 2. launchDedicatedChrome spawns detached Chrome with fixed --user-data-dir and loopback --remote-debugging-port
  const fakeBin = path.join(dir, 'chrome-fake.exe');
  fs.writeFileSync(fakeBin, 'fake', 'utf8');
  const profileDir = path.join(dir, 'profile');
  assert.equal(resolveDedicatedChromeProfileDir(profileDir), path.resolve(profileDir));

  let spawned = null;
  let pollCount = 0;
  const launchRes = await launchDedicatedChrome({
    cdpUrl: 'http://127.0.0.1:9333',
    profileDir,
    chromeBin: fakeBin,
    readyTimeoutMs: 2000,
    fetchImpl: async () => {
      pollCount += 1;
      if (pollCount === 1) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => [{ id: 'T1', type: 'page', url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/T1' }] };
    },
    spawnImpl: (exe, args, opts) => {
      spawned = { exe, args, opts };
      return { pid: 42424, unref() {} };
    },
  });
  assert.equal(launchRes.launched, true);
  assert.equal(launchRes.pid, 42424);
  assert.equal(spawned.exe, fakeBin);
  assert.ok(spawned.args.includes('--remote-debugging-port=9333'));
  assert.ok(spawned.args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(spawned.args.includes(`--user-data-dir=${path.resolve(profileDir)}`));
  assert.ok(spawned.args.includes('--disk-cache-size=67108864'));
  assert.equal(spawned.opts.detached, true);
});

test('createWebTurnWriter: rejects open-turn writes (seq=561), requires fresh idle pull, serializes atomic writes', async () => {
  const sid = 'session-race-repro-561';
  const bindingStore = createGeminiBindingStore({ stateFile: null });
  bindingStore.set(sid, {
    chatUrl: 'https://gemini.google.com/app/race561',
    title: 'Race Repro',
    lastSyncedCount: 2,
    syncLedger: {
      version: 1,
      entries: [{ origin: 'dsh', userHash: 'u0', assistantHash: 'a0' }],
      watermark: { webTurnCount: 1, dshTurnCount: 1 },
      diverged: false,
      divergence: null,
      lastSyncedAt: '2026-12-28T00:00:00.000Z',
    },
  });

  // Simulate live DSH session with turn 17 currently open at seq=561 / step 1 started
  let flushCalls = 0;
  const committedMessages = [
    { role: 'user', content: [{ type: 'text', text: '第1轮问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: '第1轮回答' }] },
  ];
  const { agent: fakeAgent, ctx: fakeCtx, boundary, writes, events: appendedEvents } = importHost(sid, {
    messages: committedMessages, lastTurn: 17, flush: async () => { flushCalls++; },
  });
  boundary.openTurnStartSeq = 561;
  boundary.lastStepBoundary = { kind: 'start', turn: 17, step: 1 };
  fakeAgent.status = 'running';
  const activeAgentSteps = new Map([[sid, 1]]);
  let activeCdpTurn = true;

  const writer = createWebTurnWriter(fakeCtx, {
    geminiBindingStore: bindingStore,
    activeAgentSteps,
    hasActiveTurn: () => activeCdpTurn,
  });

  // 1. No stale batches may survive the open turn, even with a legacy defer flag.
  assert.equal(writer.isSessionTurnOpen(sid), true);
  const webTurn = { webTurnIdx: 1, userText: '网页端追问', assistantText: '网页端回复' };
  const pull1 = await writer.appendWebTurnsToDshSession(sid, [webTurn], { deferIfOpen: true });
  assert.equal(pull1.appendedCount, 0);
  assert.equal(pull1.skippedBusy, true);
  assert.equal(writes.length, 0);

  const pullDup = await writer.appendWebTurnsToDshSession(sid, [webTurn], { deferIfOpen: true });
  assert.equal(pullDup.appendedCount, 0);
  assert.equal(pullDup.skippedBusy, true);
  assert.equal(writes.length, 0);

  // 2. Manual sync (deferIfOpen: false) during active turn returns skippedBusy and does NOT enqueue
  const manualBusy = await writer.appendWebTurnsToDshSession(
    sid,
    [{ userText: '手动同步测试', assistantText: '不应落盘' }],
    { deferIfOpen: false },
  );
  assert.equal(manualBusy.appendedCount, 0);
  assert.equal(manualBusy.skippedBusy, true);
  assert.equal(writes.length, 0);

  // 3. Verify every individual busy guard, including falsy openTurnStartSeq === 0
  boundary.openTurnStartSeq = 0;
  boundary.lastStepBoundary = { kind: 'end', turn: 17, step: 1 };
  activeAgentSteps.delete(sid);
  activeCdpTurn = false;
  fakeAgent.status = 'idle';
  assert.equal(writer.isSessionTurnOpen(sid), true);

  // 4. Close turn 17; re-read the page. Racing writers append one fresh batch.
  boundary.openTurnStartSeq = null;
  assert.equal(writer.isSessionTurnOpen(sid), false);
  assert.equal(writes.length, 0);
  const fresh = { ...webTurn, assistantText: '网页端最终回复' };
  const [flushA, flushB] = await Promise.all([
    writer.appendWebTurnsToDshSession(sid, [fresh]),
    writer.appendWebTurnsToDshSession(sid, [fresh]),
  ]);
  assert.equal(flushA.appendedCount + flushB.appendedCount, 1);
  assert.equal(writes.length, 1);
  assert.equal(flushCalls, 1);
  assert.deepEqual(
    appendedEvents.map((e) => e[0]),
    ['turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end'],
  );
  assert.equal(appendedEvents[0][1].turn, 18);
  assert.equal(appendedEvents[3][1].message.source.model, 'gemini-web-sync');

  assert.equal(appendedEvents[3][1].message.content[0].text, fresh.assistantText);
  assert.equal(bindingStore.get(sid).syncLedger.watermark.dshTurnCount, 1);
  commitPulledWebTurns(bindingStore, sid, bindingStore.get(sid), { newWebTurns: flushA.turns }, {
    shouldPull: true, pulledCount: flushA.confirmedCount, nextDshTurnCount: flushA.nextDshTurnCount,
  });
  const updatedBinding = bindingStore.get(sid);
  assert.equal(updatedBinding.syncLedger.watermark.dshTurnCount, 2);
  assert.equal(updatedBinding.lastSyncedCount, 4);

  // 5. Adapter manual syncSessionFromWeb rejects busy sessions immediately without mutating ledger
  const adapter = createGeminiCdpLlmAdapter({
    bindingStore,
    isSessionBusy: () => true,
    fetchImpl: async () => { throw new Error('should not contact CDP when busy'); },
  });
  const syncRes = await adapter.syncSessionFromWeb(sid, { mode: 'pull' });
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.status, 'busy');
  assert.equal(bindingStore.get(sid).syncLedger.watermark.dshTurnCount, 2);

  writer.dispose();
});

test('Gemini Web Native For DSH: unified model selector badges (Auto / Current / none) & providerInfo.name', async () => {
  const bindingStore = createGeminiBindingStore({ stateFile: null });
  bindingStore.setMeta('discoveredWebModels', {
    updatedAt: '2026-12-28T00:00:00.000Z',
    models: [
      { label: '2.5 Pro', selected: true, description: 'Reasoning model' },
      { label: '2.5 Flash', selected: false, description: 'Fast everyday model' },
      { label: 'Deep Research', selected: false, description: '' },
    ],
  });

  const adapter = createGeminiCdpLlmAdapter({
    bindingStore,
    fetchImpl: async () => { throw new Error('offline'); },
  });

  assert.deepEqual(adapter.providerInfo(GEMINI_CDP_PROVIDER_ID), {
    id: GEMINI_CDP_PROVIDER_ID,
    name: 'Gemini Web',
  });

  const models = await adapter.listModels(GEMINI_CDP_PROVIDER_ID);
  assert.equal(models.length, 4);

  // Follow-web default option uses neutral Auto badge
  assert.equal(models[0].id, GEMINI_CDP_MODEL_ID);
  assert.equal(models[0].name, 'Gemini Web (跟随网页)');
  assert.deepEqual(models[0].badge, { text: { zh: '自动跟随', en: 'Auto' }, tone: 'neutral' });

  // Currently selected web model uses success Current badge
  assert.equal(models[1].id, buildWebModelId('2.5 Pro'));
  assert.equal(models[1].name, 'Gemini Web · 2.5 Pro');
  assert.deepEqual(models[1].badge, { text: { zh: '网页当前', en: 'Current' }, tone: 'success' });

  // Non-selected discovered models omit badge completely (no legacy Web / CDP badges)
  assert.equal(models[2].id, buildWebModelId('2.5 Flash'));
  assert.equal(Object.prototype.hasOwnProperty.call(models[2], 'badge'), false);
  assert.equal(models[3].id, buildWebModelId('Deep Research'));
  assert.equal(Object.prototype.hasOwnProperty.call(models[3], 'badge'), false);

  // resolveModel returns matching badge semantics
  const resolvedDefault = await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, GEMINI_CDP_MODEL_ID);
  assert.deepEqual(resolvedDefault.badge, { text: { zh: '自动跟随', en: 'Auto' }, tone: 'neutral' });
  const resolvedCurrent = await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, buildWebModelId('2.5 Pro'));
  assert.deepEqual(resolvedCurrent.badge, { text: { zh: '网页当前', en: 'Current' }, tone: 'success' });
  const resolvedOther = await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, buildWebModelId('2.5 Flash'));
  assert.equal(Object.prototype.hasOwnProperty.call(resolvedOther, 'badge'), false);
});

test('DSH Plugin Host/Client RPC contract parity, Client compliance & /gemini + /localmcp slash commands', async (t) => {
  const dir = makeTempDir('localmcp-contract-parity-');

  // 1. Only binding-driven operations may be registered on DSH.
  assert.equal(PACKAGE_NAME, 'localmcp-dsh-session-bridge');
  assert.equal(REMOTE_SERVICE_NAME, 'localmcpBridge');
  const methods = ['getState', 'getToken', 'rotateToken', 'clearRecentCalls', 'launchCdpBrowser',
    'refreshCdpModels', 'focusCdpTab', 'unbindCdpSession', 'setAuxRouting', 'syncCdpSession', 'getCdpActivity', 'updateSettings'];
  assert.deepEqual(BRIDGE_RPC_METHODS.map(([name]) => name), methods);
  assert.deepEqual(
    BRIDGE_REMOTE_INVOCATIONS.map((d) => [d.method, d.parameters.length === 1]),
    BRIDGE_RPC_METHODS,
  );
  assert.deepEqual(buildBridgeRemoteInvocations().map(d => d.method), methods);
  const syncCdpIdx = BRIDGE_RPC_METHODS.findIndex(([m]) => m === 'syncCdpSession');
  assert.ok(syncCdpIdx >= 0, 'syncCdpSession must be declared');
  assert.deepEqual(BRIDGE_RPC_METHODS[syncCdpIdx + 1], ['getCdpActivity', true]);
  const activityDesc = BRIDGE_REMOTE_INVOCATIONS.find((d) => d.method === 'getCdpActivity');
  assert.ok(activityDesc && activityDesc.parameters.length === 1);
  const updateSettingsDesc = BRIDGE_REMOTE_INVOCATIONS.find((d) => d.method === 'updateSettings');
  assert.ok(updateSettingsDesc && updateSettingsDesc.parameters.length === 1);
  const updateCodec = updateSettingsDesc.parameters[0].codec.create();
  assert.deepEqual(
    updateCodec.parse({ cdpUrl: 'http://127.0.0.1:9333', port: 19876, unknownExtra: true }),
    { cdpUrl: 'http://127.0.0.1:9333', port: 19876, unknownExtra: true },
  );
  assert.throws(() => updateCodec.parse({ port: 'not-a-number' }), /finite number/);
  assert.throws(() => updateCodec.parse({ cdpUrl: 123 }), /string/);

  // 2. Verify Client client.js declares the exact same [method, hasRequest] tuples
  const clientSrc = fs.readFileSync(new URL('../dsh-plugin/client.js', import.meta.url), 'utf8');
  const match = clientSrc.match(/const BRIDGE_RPC_METHODS = (\[[\s\S]*?\]);/);
  assert.ok(match, 'client.js must declare BRIDGE_RPC_METHODS');
  const clientMethods = JSON.parse(JSON.stringify(vm.runInNewContext(`(${match[1]})`, {})));
  assert.deepEqual(clientMethods, BRIDGE_RPC_METHODS);

  // 2b. Verify Client UI DSH platform compliance, slots, canonical dark-mode tokens, singleton poller & bilingual locale parity
  assert.match(clientSrc, /ctx\.slots\.inject\('plugins\.bundle\.config'/);
  assert.match(clientSrc, /ctx\.slots\.inject\('settings\.models\.footer'/);
  assert.match(clientSrc, /ctx\.slots\.inject\('conversation\.input\.dock'/);
  assert.match(clientSrc, /ctx\.slots\.inject\('conversation\.session\.header\.utilities'/);
  assert.match(clientSrc, /ctx\.slots\.inject\('plugins\.detail\.badge'/);
  assert.match(clientSrc, /ctx\.slots\.inject\('plugins\.bundle\.activation'/);
  assert.match(clientSrc, /setOpen\(true,\s*\{\s*expand:\s*true,\s*tab:\s*'chat'\s*\}\)/);
  assert.doesNotMatch(clientSrc, /dsh-client-ui-primitives/);
  assert.doesNotMatch(clientSrc, /\bsetInterval\s*\(/);
  assert.doesNotMatch(clientSrc, /autoExposeTools|excludedTools|lmcp-quick-add|lmcp-add-chip/);
  assert.doesNotMatch(clientSrc, /选模型发消息即自动接入/);
  // Binding-driven exposure: no manual attach/remove/default/rename/clear buttons; show native-model hint & auto-management copy.
  assert.doesNotMatch(clientSrc, /f\.(exposeSession|removeSession|setDefaultSession|renameSessionAlias|clearExposed)\(/);
  assert.doesNotMatch(clientSrc, /t\('exposeCurrentSession'\)|t\('setAsDefault'\)|t\('remove'\)|t\('clearAll'\)/);
  assert.match(clientSrc, /t\('headerBoundNativeStatus'\)/);
  assert.match(clientSrc, /t\('boundNativeHint'\)/);
  assert.match(clientSrc, /t\('autoExposureHint'\)/);
  assert.match(clientSrc, /t\('dormantCountHint'/);

  const cssMatch = clientSrc.match(/const WIDGET_CSS = `([\s\S]*?)`;/);
  assert.ok(cssMatch, 'client.js must define WIDGET_CSS');
  const cssBody = cssMatch[1];
  const canonicalTokens = new Set([
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-specific-sidebar-fill',
  ]);
  // Host layout geometry variables from DSH ConversationRoot (used to align the dock slot width with the native timeline dock).
  const hostLayoutTokens = new Set([
    '--dsh-composer-side-clearance',
    '--dsh-composer-dock-inset',
    '--dsh-composer-card-max-width',
  ]);
  const usedTokens = Array.from(new Set(cssBody.match(/--[a-z0-9-]+/gi) || []));
  const nonCanonical = usedTokens.filter((tok) => !canonicalTokens.has(tok) && !hostLayoutTokens.has(tok));
  assert.deepEqual(nonCanonical, [], `Unexpected non-canonical CSS tokens: ${nonCanonical.join(', ')}`);
  assert.deepEqual(cssBody.match(/#[0-9a-f]{3,8}\b/gi) || [], [], 'WIDGET_CSS must not hardcode hex colors');
  // The dock slot must use the same centered composer geometry as the native timeline dock.
  assert.match(
    cssBody,
    /\.lmcp-dock-wrap\s*\{[^}]*width:\s*calc\(100% - 2 \* var\(--dsh-composer-side-clearance,\s*16px\) - 4 \* var\(--dsh-composer-dock-inset,\s*8px\)\)/,
  );
  assert.match(
    cssBody,
    /\.lmcp-dock-wrap\s*\{[^}]*max-width:\s*calc\(var\(--dsh-composer-card-max-width,\s*780px\) - 4 \* var\(--dsh-composer-dock-inset,\s*8px\)\)/,
  );
  assert.doesNotMatch(cssBody, /max-width:\s*780px\s*;/);

  const dictMatch = clientSrc.match(/const LOCALE_DICTS = (\{[\s\S]*?\n    \});/);
  assert.ok(dictMatch, 'client.js must declare LOCALE_DICTS');
  const dicts = vm.runInNewContext(`(${dictMatch[1]})`, {});
  const zhKeys = Object.keys(dicts.zh || {}).sort();
  const enKeys = Object.keys(dicts.en || {}).sort();
  assert.ok(zhKeys.length > 100);
  assert.deepEqual(zhKeys, enKeys, 'zh and en locale dictionaries must have identical keys');
  for (const k of ['headerBoundNativeStatus', 'boundNativeHint', 'dockBoundNativeStatus', 'autoExposureHint', 'dormantCountHint']) {
    assert.ok(dicts.zh[k] && dicts.en[k], `locale key ${k} must exist in both zh and en`);
  }

  // 3. Apply Host plugin with mock ctx and verify remote service methods + /gemini & /localmcp command parity
  const disposers = [];
  const registeredCommands = new Map();
  const providedServices = new Map();
  let registeredLlm = null;
  let typertSpec = null;

  const fakeAgent = {
    id: 'session-cmd-1111',
    status: 'idle',
    session: { id: 'session-cmd-1111', header: { cwd: dir }, deriveMessages: () => [] },
  };
  const mockCtx = {
    agents: {
      list: () => [fakeAgent],
      get: (id) => (id === fakeAgent.id ? fakeAgent : undefined),
      turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0, lastStepBoundary: null }),
    },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ results: [{ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }),
    },
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    llm: {
      registerAdapter(providers, adapter) {
        registeredLlm = { providers, adapter };
        return () => {};
      },
    },
    typert: {
      register(spec) {
        typertSpec = spec;
        return () => {};
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    get(key) { return this[key]; },
    on() { return () => {}; },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
    inject(_deps, cb) {
      cb(mockCtx);
    },
    provide(key, value) {
      providedServices.set(key, value);
      return () => providedServices.delete(key);
    },
  };

  applyBridgePlugin(mockCtx, {
    port: 0,
    ephemeralToken: true,
    geminiBindingsFile: path.join(dir, 'bindings.json'),
  });
  t.after(() => {
    for (const d of disposers) {
      try { d(); } catch (_) { /* ignore */ }
    }
  });

  // Wait briefly for the ephemeral MCP HTTP server startup promise inside ctx.effect
  await new Promise((r) => setTimeout(r, 80));

  // Every RPC method declared in rpc-contract.js exists on provided localmcpBridge remote service
  const remoteService = providedServices.get(REMOTE_SERVICE_NAME);
  assert.ok(remoteService, 'localmcpBridge remote service should be provided');
  for (const [method] of BRIDGE_RPC_METHODS) {
    assert.equal(typeof remoteService[method], 'function', `Missing remote service method: ${method}`);
  }
  assert.ok(typertSpec && typertSpec.package === PACKAGE_NAME);
  assert.deepEqual(typertSpec.invocations.map(d => d.method), methods);
  assert.deepEqual(new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(remoteService))), new Set(['constructor', ...methods]));

  // Native LLM adapter uses unified Gemini Web branding
  assert.ok(registeredLlm && registeredLlm.providers.includes(GEMINI_CDP_PROVIDER_ID));
  assert.equal(registeredLlm.adapter.providerInfo(GEMINI_CDP_PROVIDER_ID).name, 'Gemini Web');

  // /gemini primary command & /localmcp compatibility alias share the exact same handler
  const geminiCmd = registeredCommands.get('gemini');
  const localmcpCmd = registeredCommands.get('localmcp');
  assert.ok(geminiCmd, '/gemini command must be registered');
  assert.ok(localmcpCmd, '/localmcp compatibility alias must be registered');
  assert.equal(geminiCmd.handler, localmcpCmd.handler);

  const statusA = await geminiCmd.handler({ agent: fakeAgent, rawArgs: 'status' });
  const statusB = await localmcpCmd.handler({ agent: fakeAgent, rawArgs: 'status' });
  assert.equal(statusA.kind, 'success');
  assert.equal(statusB.kind, 'success');
  assert.match(statusA.text, /会话工具桥接 MCP/);
  assert.match(statusA.text, /DSH 原生 Gemini Web 会话/);
  assert.equal(statusB.text, statusA.text);
});

test('DSH Plugin security hardening, fail-closed tool guard, withInitiator, XML escaping & host lifecycle contracts', async (t) => {
  const dir = makeTempDir('localmcp-sec-host-');

  function rawHttpRequest(port, { method = 'GET', reqPath = '/health', headers = {}, body = '' } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // 1. Standalone MCP HTTP server: Host, Origin, Content-Type, protocol version negotiation & session TTL/cap
  const srv = createSessionMcpHttpServer({
    port: 0,
    token: 'sec-tok-123',
    requireAuth: true,
    getHealthMeta: ({ authenticated }) => ({
      mode: 'multi-session-pool',
      exposedCount: 1,
      toolCount: 1,
      ...(authenticated ? { defaultAlias: 'secret-alias' } : {}),
    }),
    listTools: () => [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }],
    executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  });
  const { port } = await srv.start();
  t.after(() => srv.close());

  const badHost = await rawHttpRequest(port, { headers: { Host: 'evil.example.com' } });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error.code, -32003);

  const badOrigin = await rawHttpRequest(port, { headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example.com' } });
  assert.equal(badOrigin.status, 403);

  const nullOrigin = await rawHttpRequest(port, { headers: { Host: `127.0.0.1:${port}`, Origin: 'null' } });
  assert.equal(nullOrigin.status, 403);

  const okLoopbackOrigin = await rawHttpRequest(port, { headers: { Host: `127.0.0.1:${port}`, Origin: 'http://127.0.0.1:58830' } });
  assert.equal(okLoopbackOrigin.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(okLoopbackOrigin.json, 'defaultAlias'), false);

  const badContentType = await rawHttpRequest(port, {
    method: 'POST',
    reqPath: '/mcp',
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: 'Bearer sec-tok-123',
      'Content-Type': 'text/plain',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badContentType.status, 415);

  const initOld = await rpcPost(`http://127.0.0.1:${port}/mcp`, 'sec-tok-123', {
    jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2024-11-05' },
  });
  assert.equal(initOld.status, 200);
  assert.equal(initOld.json.result.protocolVersion, '2024-11-05');

  const initUnknown = await rpcPost(`http://127.0.0.1:${port}/mcp`, 'sec-tok-123', {
    jsonrpc: '2.0', id: 12, method: 'initialize', params: { protocolVersion: '2099-01-01' },
  });
  assert.equal(initUnknown.status, 200);
  assert.equal(initUnknown.json.result.protocolVersion, '2025-06-18');

  // 2. session-pool: fail-closed targetHasTool, withInitiator attribution, XML attribute escaping
  let throwGetAll = false;
  const initiatorSeen = [];
  let executeCount = 0;
  const agent1 = { id: 'session-sec-1111', session: { id: 'session-sec-1111', header: { cwd: dir }, deriveMessages: () => [] } };
  const agent2 = { id: 'session-sec-2222', session: { id: 'session-sec-2222', header: { cwd: dir }, deriveMessages: () => [] } };
  const poolCtx = {
    agents: {
      list: () => [agent1, agent2],
      get: (id) => (id === agent1.id ? agent1 : (id === agent2.id ? agent2 : undefined)),
      withInitiator: (agent, fn) => {
        initiatorSeen.push(agent && agent.id);
        return fn();
      },
    },
    tools: {
      getAll: () => {
        if (throwGetAll) throw new Error('catalog read boom');
        return [
          { name: 'read_image', description: 'Read image', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        ];
      },
      execute: async () => {
        executeCount += 1;
        return { results: [{ result: { isError: false, content: [{ type: 'text', text: 'img-ok' }] } }] };
      },
    },
    get: () => undefined,
  };
  const pool = createBridgeRuntime(poolCtx, { port: 0, ephemeralToken: true });
  const poolInfo = await pool.mcpServer.start();
  t.after(() => pool.mcpServer.close());
  pool.exposeSession(agent1.id, { alias: 'bad"alias<1>', makeDefault: true });
  pool.exposeSession(agent2.id, { alias: 'other' });
  pool.setImageReadListener(() => ({ queued: true, position: 1 }));

  // Normal call runs under withInitiator and escapes XML attributes in both notice & routing warning
  const imgCall = await rpcPost(poolInfo.url, pool.token, {
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: 'C:\\tmp\\a"b<c>.png' } },
  });
  assert.equal(imgCall.status, 200);
  assert.ok(!imgCall.json.result.isError);
  assert.deepEqual(initiatorSeen, [agent1.id]);
  const imgText = imgCall.json.result.content.map((c) => c.text).join('\n');
  assert.match(imgText, /default_session="bad-alias-1"/);
  assert.match(imgText, /path="C:\\tmp\\a&quot;b&lt;c&gt;\.png"/);

  // Fail-closed: if ctx.tools.getAll throws, tool must NOT execute
  throwGetAll = true;
  const prevCount = executeCount;
  const deniedCall = await rpcPost(poolInfo.url, pool.token, {
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'read_image', arguments: { file_path: 'x.png', dsh_session: agent1.id } },
  });
  assert.equal(deniedCall.json.result.isError, true);
  assert.equal(executeCount, prevCount);
  throwGetAll = false;

  // 3. Host plugin lifecycle: workspace/session-deleted cleanup, updateSettings validation & configEditor, llm/models-updated, /gemini cdp sync
  const listeners = new Map();
  const emitted = [];
  const editedConfigs = [];
  const registeredCommands = new Map();
  const providedServices = new Map();
  const disposers = [];
  const bindingsPath = path.join(dir, 'host-bindings.json');
  let hostAdapter;
  const hostAgent = {
    id: 'session-host-life-1',
    status: 'idle',
    session: { id: 'session-host-life-1', header: { cwd: dir }, deriveMessages: () => [] },
  };
  const hostCtx = {
    agents: {
      list: () => [hostAgent],
      get: (id) => (id === hostAgent.id ? hostAgent : undefined),
      turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0, lastStepBoundary: null }),
    },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ results: [{ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }),
    },
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    llm: {
      registerAdapter(_providers, adapter) { hostAdapter = adapter; return () => {}; },
    },
    typert: {
      register() { return () => {}; },
    },
    fiber: { entry: { id: 'localmcp-session-bridge' } },
    configEditor: {
      async edit(entry, updater) {
        const next = updater({ port: 19876 });
        editedConfigs.push({ entry, next });
        return next;
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    get(key) { return this[key]; },
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
      return () => {};
    },
    emit(evt, ...args) {
      emitted.push({ evt, args });
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
    inject(_deps, cb) { cb(hostCtx); },
    provide(key, val) { providedServices.set(key, val); return () => {}; },
  };

  applyBridgePlugin(hostCtx, { port: 0, ephemeralToken: true, geminiBindingsFile: bindingsPath,
    chromeProfileDir: path.join(dir, 'initial-profile') });
  t.after(() => { for (const d of disposers) { try { d(); } catch (_) {} } });
  await new Promise((r) => setTimeout(r, 80));

  const svc = providedServices.get(REMOTE_SERVICE_NAME);
  await assert.rejects(
    () => svc.updateSettings({ cdpUrl: 'http://192.168.1.50:9222' }),
    /仅允许本机回环地址/,
  );
  await assert.rejects(
    () => svc.updateSettings({ port: 80 }),
    /1024–65535/,
  );
  for (const key of ['replyTimeoutMinutes', 'postToolTimeoutMinutes']) {
    for (const value of [null, 0, 2.5, 1441, '15']) {
      await assert.rejects(() => svc.updateSettings({ [key]: value }), /1–1440/);
    }
  }
  for (const tabIdleMinutes of [null, -1, 1.5, 1441, '10']) {
    await assert.rejects(() => svc.updateSettings({ tabIdleMinutes }), /0–1440/);
  }
  for (const maxManagedTabs of [null, 0, 2.5, 51, '5']) {
    await assert.rejects(() => svc.updateSettings({ tabIdleMinutes: 1, maxManagedTabs }), /1–50/);
  }
  const defaults = (await svc.updateSettings({})).cdp.runtimeSettings;
  assert.equal(defaults.replyTimeoutMinutes, 15);
  assert.equal(defaults.postToolTimeoutMinutes, 10);
  assert.equal(defaults.tabIdleMinutes, 10);
  assert.equal(defaults.maxManagedTabs, 5);
  const off = await svc.updateSettings({ tabIdleMinutes: 0, maxManagedTabs: 1 });
  assert.equal(off.cdp.runtimeSettings.tabIdleMinutes, 0);
  assert.equal(off.cdp.runtimeSettings.maxManagedTabs, 1);
  assert.equal(off.cdpAction.restartPending, false);
  const saved = await svc.updateSettings({
    cdpUrl: 'http://127.0.0.1:9444',
    replyTimeoutMinutes: 1,
    postToolTimeoutMinutes: 1440,
    tabIdleMinutes: 1440,
    maxManagedTabs: 50,
    mcpMentionName: 'MyMCP',
    chromeBin: 'C:\\Chrome\\chrome.exe',
    chromeProfileDir: path.join(dir, 'custom-profile'),
    port: 19999,
  });
  assert.equal(saved.cdpAction.kind, 'updateSettings');
  assert.equal(saved.cdpAction.saved, true);
  assert.equal(saved.cdpAction.restartPending, true);
  assert.equal(saved.cdpAction.profileMigration.to, path.join(dir, 'custom-profile'));
  assert.equal(saved.cdp.profileMigration.from, path.join(dir, 'initial-profile'));
  assert.equal(saved.cdp.profileDir, path.resolve(saved.cdp.runtimeSettings.chromeProfileDir));
  assert.ok(['pending', 'moving', 'moved'].includes(saved.cdp.profileMigration.status));
  assert.equal(saved.cdp.canEditPort, true);
  assert.equal(saved.cdp.runtimeSettings.cdpUrl, 'http://127.0.0.1:9444');
  assert.equal(saved.cdp.runtimeSettings.mcpMentionName, 'MyMCP');
  assert.equal(saved.cdp.runtimeSettings.replyTimeoutMinutes, 1);
  assert.equal(saved.cdp.runtimeSettings.postToolTimeoutMinutes, 1440);
  assert.equal(saved.cdp.runtimeSettings.tabIdleMinutes, 1440);
  assert.equal(saved.cdp.runtimeSettings.maxManagedTabs, 50);
  const stale = await svc.syncCdpSession({ mode: 'stop_waiting', sessionId: 'none', waitId: 'old' });
  assert.equal(stale.cdpAction.status, 'stale_confirmation');
  assert.equal(editedConfigs.length, 1);
  assert.equal(editedConfigs[0].next.port, 19999);

  // refreshCdpModels emits llm/models-updated
  await svc.refreshCdpModels();
  assert.ok(emitted.some((e) => e.evt === 'llm/models-updated' && e.args[0] === GEMINI_CDP_PROVIDER_ID));

  // /gemini cdp sync handles unbound session cleanly
  const syncCmdRes = await registeredCommands.get('gemini').handler({ agent: hostAgent, rawInput: 'cdp sync' });
  assert.equal(syncCmdRes.kind, 'error');
  assert.match(syncCmdRes.text, /尚未绑定/);

  // Exercise the Host waterfall, both unbind commands and the actual plugin
  // service. A normal sync cannot release the message even after recovery.
  const sid = hostAgent.id;
  const chatUrl = 'https://gemini.google.com/app/paused';
  hostAdapter.bindingStore.set(sid, { chatUrl });
  const selection = { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Helium', reasoningEffort: 'low' };
  let wakes = 0;
  hostAgent.model = { current: () => selection };
  hostAgent.wake = () => { wakes++; };
  hostAgent.inbox = { nextTurn: [], nextStep: [], splice(key, index, count, items) {
    this[key === 'next-turn' ? 'nextTurn' : 'nextStep'].splice(index, count, ...items);
  } };
  t.mock.method(hostAdapter, 'syncSessionFromWeb', async () => ({ status: 'in_sync', ok: true }));
  t.mock.method(hostAdapter, 'recheckSelectionForStep', async () => ({ status: 'model_unverified', ok: false }));
  const pending = { id: 'retry', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'offline' }] };
  const decision = await listeners.get('agent/pre-step')[0]({ agent: hostAgent, messages: [pending], modelSelection: selection,
    step: 1, signal: new AbortController().signal }, () => assert.fail('must stop before validation'));
  assert.deepEqual(decision, { kind: 'enter', messages: [] });
  const sessionId = sid;
  const syncInput = (mode, waitId) => svc.syncCdpSession({ sessionId, mode, waitId });
  const paused = (await svc.getState()).cdp.bindings[sid];
  assert.equal(paused.retryQueueCount, 1);
  assert.ok(paused.retryQueueToken);
  await assert.rejects(svc.unbindCdpSession({ sessionId }), /等待确认/);
  for (const rawInput of ['unbind', 'cdp unbind']) {
    const result = await registeredCommands.get('gemini').handler({ agent: hostAgent, rawInput });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /等待确认/);
  }
  for (const mode of ['rebind_fresh', 'dsh_wins']) {
    const result = await svc.syncCdpSession({ sessionId, mode, syncToken: paused.syncToken });
    assert.equal(result.cdpAction.status, 'stale_confirmation');
  }
  assert.equal(hostAdapter.bindingStore.get(sid).chatUrl, chatUrl);
  await syncInput('pull');
  await syncInput('pull_only');
  assert.equal((await syncInput('resume_input', 'old')).cdpAction.status, 'stale_confirmation');
  hostAdapter.syncSessionFromWeb.mock.mockImplementationOnce(async () => ({
    status: 'pulled', ok: true, hasDraft: true, pulledCount: 1,
  }));
  const blocked = (await syncInput('resume_input', paused.retryQueueToken)).cdpAction;
  assert.equal(blocked.status, 'draft');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.pulledCount, 1);
  assert.equal(wakes, 0);
  assert.equal((await syncInput('resume_input', paused.retryQueueToken)).cdpAction.ok, true);
  await syncInput('resume_input', paused.retryQueueToken);
  assert.equal(wakes, 1);
  hostAgent.inbox.nextTurn.length = 0;
  // A later turn loses its CDP response while new input is queued. Never
  // return the submitted message to the inbox, even when it needs review.
  hostAgent.inbox.nextStep.push({ ...pending, id: 'during-send' });
  hostAgent.inbox.nextTurn.push({ ...pending, id: 'during-send-2' });
  for (const fn of listeners.get('agent/error')) fn({ agent: hostAgent, error: { code: 'CDP_EVALUATE_TIMEOUT' } });
  assert.equal((await svc.getState()).cdp.bindings[sid].retryQueueCount, 2);
  assert.deepEqual(hostAgent.inbox.nextTurn.map(m => m.id), ['during-send-2', 'during-send']);
  assert.equal(hostAgent.inbox.nextStep.length, 0);
  await syncInput('pull');
  assert.equal(wakes, 1);
  hostAgent.inbox.nextTurn.length = 0;
  assert.equal((await svc.unbindCdpSession({ sessionId })).cdpAction.removed, true);

  // workspace/session-deleted cleans exposed session & binding
  hostAdapter.bindingStore.set(sid, { chatUrl, alias: 'cleanup', lastActiveAt: Date.now() });
  assert.equal((await svc.getState()).exposedCount, 1);
  for (const fn of listeners.get('workspace/session-deleted') || []) {
    fn({ sessionIds: [hostAgent.id] });
  }
  assert.equal(hostAdapter.bindingStore.get(sid), null);
  assert.equal((await svc.getState()).exposedCount, 0);
});

test('DSH Plugin CDP transport security, multi-account tab match, DOM scripts (NodeList/multi-panel/login), composer & router fixes', async (t) => {
  const dir = makeTempDir('localmcp-cdp-fixes-');

  // 1. assertLoopbackWsUrl blocks remote WS URLs & non-WS schemes
  assert.equal(assertLoopbackWsUrl('ws://127.0.0.1:9333/devtools/page/1'), 'ws://127.0.0.1:9333/devtools/page/1');
  assert.equal(assertLoopbackWsUrl('ws://[::1]:9333/devtools/page/2'), 'ws://[::1]:9333/devtools/page/2');
  assert.throws(() => assertLoopbackWsUrl('ws://192.168.1.5:9333/devtools/page/1'), /non-loopback/i);
  assert.throws(() => assertLoopbackWsUrl('http://127.0.0.1:9333/json'), /Unsupported CDP WebSocket protocol/i);

  // 2. Multi-account /u/N/ tab matching prefers matching account index
  assert.equal(extractGeminiAccountIndex('https://gemini.google.com/u/2/app/abc123456'), '2');
  assert.equal(extractGeminiAccountIndex('https://gemini.google.com/app/abc123456'), '');
  const pickedTab = selectMatchingGeminiTab(
    [
      { id: 't0', url: 'https://gemini.google.com/u/0/app/chat99999' },
      { id: 't1', url: 'https://gemini.google.com/u/1/app/chat99999' },
    ],
    { chatUrl: 'https://gemini.google.com/u/1/app/chat99999', tabId: '' },
  );
  assert.equal(pickedTab.id, 't1');

  // 3. DOM scripts: real NodeList-like childNodes in <ol><li>, multi-panel response body, containerId in conversation turns, login detection
  function makeEl(tag, { attrs = {}, children = [], text = '', className = '' } = {}) {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      className,
      textContent: text,
      innerText: text,
      parentElement: null,
      getAttribute(k) {
        if (k === 'class') return this.className || null;
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      getBoundingClientRect() { return { width: 100, height: 24 }; },
      closest() { return null; },
      contains(other) {
        if (other === this) return true;
        for (const c of children) {
          if (c === other || (c && typeof c.contains === 'function' && c.contains(other))) return true;
        }
        return false;
      },
      querySelectorAll() { return []; },
      querySelector() { return null; },
    };
    // Non-Array NodeList-like object (has numeric keys + length, Array.isArray === false)
    const nodeList = { length: children.length, [Symbol.iterator]: function* () { for (const c of children) yield c; } };
    children.forEach((c, idx) => {
      nodeList[idx] = c;
      if (c && typeof c === 'object') c.parentElement = el;
    });
    el.childNodes = nodeList;
    return el;
  }
  const textNode = (v) => ({ nodeType: 3, nodeValue: v, parentElement: null });
  const li1 = makeEl('li', { children: [textNode('First item')] });
  const li2 = makeEl('li', { children: [textNode('Second item')] });
  const ol = makeEl('ol', { children: [li1, li2] });
  const panel1 = makeEl('div', { className: 'markdown', children: [ol], text: 'First item\nSecond item' });
  const panel2 = makeEl('div', { className: 'markdown', children: [textNode('After tool call summary')], text: 'After tool call summary' });
  const respRoot = makeEl('model-response', { attrs: { id: 'resp-multi-1' }, children: [panel1, panel2] });
  respRoot.querySelectorAll = (sel) => {
    if (sel.includes('.markdown')) return [panel1, panel2];
    return [];
  };
  const userQuery = makeEl('user-query', { text: 'List two steps', children: [textNode('List two steps')] });
  const turnContainer = makeEl('div', { className: 'conversation-container', attrs: { id: 'turn-c1' }, children: [userQuery, respRoot] });
  respRoot.closest = (sel) => (sel.includes('.conversation-container') ? turnContainer : null);
  turnContainer.querySelector = (sel) => (sel.includes('user-query') ? userQuery : (sel.includes('model-response') ? respRoot : null));
  turnContainer.querySelectorAll = (sel) => (sel.includes('.markdown') ? [panel1, panel2] : []);

  const respSnap = vm.runInNewContext(buildReadResponseScript(0, [], []), {
    location: { href: 'https://gemini.google.com/app/test123' },
    document: {
      title: 'Gemini',
      querySelectorAll: (sel) => (sel.includes('model-response') ? [respRoot] : []),
      querySelector: () => null,
    },
    window: {
      location: { href: 'https://gemini.google.com/app/test123' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
  });
  assert.equal(respSnap.containerId, 'turn-c1');
  assert.match(respSnap.text, /1\. First item/);
  assert.match(respSnap.text, /2\. Second item/);
  assert.match(respSnap.text, /After tool call summary/);

  const convSnap = vm.runInNewContext(buildReadConversationTurnsScript(), {
    location: { href: 'https://gemini.google.com/app/test123' },
    document: {
      querySelectorAll: (sel) => {
        if (sel.includes('.conversation-container')) return [turnContainer];
        if (sel.includes('model-response')) return [respRoot];
        if (sel.includes('user-query')) return [userQuery];
        return [];
      },
      querySelector: () => null,
    },
    window: {
      location: { href: 'https://gemini.google.com/app/test123' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
  });
  assert.equal(convSnap.turns.length, 1);
  assert.equal(convSnap.turns[0].containerId, 'turn-c1');
  assert.match(convSnap.turns[0].assistantText, /1\. First item/);
  assert.match(convSnap.turns[0].assistantText, /After tool call summary/);

  const signInBtn = makeEl('a', { attrs: { href: 'https://accounts.google.com/ServiceLogin' }, text: 'Sign in' });
  const loginSnap = vm.runInNewContext(buildCheckLoginStateScript(), {
    location: { href: 'https://gemini.google.com/app' },
    document: {
      querySelectorAll: (sel) => (sel.includes('a[href*="accounts.google.com"]') ? [signInBtn] : []),
      querySelector: () => null,
    },
    window: {
      location: { href: 'https://gemini.google.com/app' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
  });
  assert.equal(loginSnap.needsLogin, true);

  // 4. Composer uploadImagesToComposer reports upload-timeout & always releases objectId
  const samplePng = path.join(dir, 'sample.png');
  fs.writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const staged = prepareUploadFiles([{ path: samplePng, mediaType: 'image/png', name: 'sample.png' }]);
  t.after(() => staged.cleanup());
  assert.equal(staged.uploadPaths.length, 1);
  const releasedIds = [];
  const fakeUploadClient = {
    async send(method, params) {
      if (method === 'Runtime.evaluate') {
        if (params && params.returnByValue === false) {
          return { result: { objectId: 'obj-file-input-1' } };
        }
        return { result: { value: { previewCount: 0, uploading: false, ready: true } } };
      }
      if (method === 'DOM.requestNode') return { nodeId: 42 };
      if (method === 'DOM.setFileInputFiles') return {};
      if (method === 'Runtime.releaseObject') {
        releasedIds.push(params.objectId);
        return {};
      }
      return {};
    },
  };
  const upRes = await uploadImagesToComposer(
    fakeUploadClient,
    undefined,
    [{ path: samplePng, mediaType: 'image/png', name: 'sample.png' }],
    undefined,
    { uploadTimeoutMs: 60, pollIntervalMs: 20 },
  );
  t.after(() => upRes.cleanup && upRes.cleanup());
  assert.equal(upRes.uploaded, false);
  assert.equal(upRes.uploadedCount, 0);
  assert.equal(upRes.items[0].status, 'upload-timeout');
  assert.deepEqual(releasedIds, ['obj-file-input-1']);

  // 5. Router: parallel listAvailableModels, fallback when pinned model missing, no retryable:false on failure
  const routerStore = createGeminiBindingStore({ stateFile: null });
  const router = createAuxiliaryModelRouter({
    ctx: { get: () => null },
    bindingStore: routerStore,
    providerId: GEMINI_CDP_PROVIDER_ID,
  });
  const fakeLlm = {
    listProviders: () => [
      { id: GEMINI_CDP_PROVIDER_ID, name: 'Gemini Web' },
      { id: 'fast-api', name: 'Fast API' },
      { id: 'broken-api', name: 'Broken API' },
    ],
    async listModels(provider) {
      if (provider === 'fast-api') return [{ id: 'gpt-mini', name: 'GPT Mini' }];
      throw new Error('provider down');
    },
    async *stream() {
      throw new Error('api error');
    },
  };
  const avail = await router.listAvailableModels(fakeLlm);
  assert.equal(avail.length, 1);
  assert.equal(avail[0].provider, 'fast-api');
  const cands = await router.resolveCandidates(fakeLlm, { mode: 'model', provider: 'missing-prov', model: 'deleted-model' });
  assert.deepEqual(cands, [{ provider: 'fast-api', model: 'gpt-mini' }]);
  const uncertain = await router.resolveCandidates(fakeLlm, { mode: 'model', provider: 'broken-api', model: 'temporarily-offline' });
  assert.deepEqual(uncertain.map(c => c.provider), ['broken-api', 'fast-api']);

  const routerWithLlm = createAuxiliaryModelRouter({
    ctx: { get: (k) => (k === 'llm' ? fakeLlm : null) },
    bindingStore: routerStore,
    providerId: GEMINI_CDP_PROVIDER_ID,
  });
  const auxChunks = [];
  const auxStream = await routerWithLlm.routeAuxiliary({ messages: [{ role: 'user', content: 'hi' }] }, { kind: 'auxiliary' }, { mode: 'auto' });
  assert.ok(auxStream, 'routeAuxiliary should return an async iterable');
  for await (const ch of auxStream) {
    auxChunks.push(ch);
  }
  const finishChunk = auxChunks.find((c) => c.type === 'finish');
  assert.equal(finishChunk.reason.kind, 'error');
  assert.equal(Object.prototype.hasOwnProperty.call(finishChunk.reason.failure, 'retryable'), false);
});

test('DSH Plugin virtual-scroll SyncLedger monotonic indices, deferred ledger commit, and XML envelope hardening', async () => {
  const dir = makeTempDir('localmcp-ledger-env-');

  // 1. Virtual-scroll SyncLedger: tail-anchor alignment + logical monotonic webTurnIdx across pull & DSH turns
  const store = createGeminiBindingStore({ stateFile: path.join(dir, 'bindings.json') });
  const existingEntries = Array.from({ length: 10 }, (_, idx) => ({
    origin: 'dsh',
    userHash: hashText(normalizeForHash(`WU ${idx}`)),
    assistantHash: hashText(normalizeForHash(`WA ${idx}`)),
    webTurnIdx: idx,
    containerId: `resp-${idx}`,
    syncedAt: 1000 + idx,
  }));
  store.set('sess-vs', {
    chatUrl: 'https://gemini.google.com/app/vs123',
    lastSyncedCount: 20,
    syncLedger: {
      version: 1,
      entries: existingEntries,
      watermark: { webTurnCount: 10, dshTurnCount: 10 },
      diverged: false,
      divergence: null,
      lastSyncedAt: new Date().toISOString(),
    },
  });

  // Virtual scroll trims turns 0..7; DOM only holds turns 8, 9, and brand-new web turn 10
  const dsh10 = Array.from({ length: 10 }, (_, i) => ({ userText: `DU ${i}`, assistantText: `DA ${i}` }));
  const rec1 = reconcileSyncLedger({
    ledger: store.get('sess-vs').syncLedger,
    webTurns: [
      { index: 0, containerId: 'resp-8', userText: 'WU 8', assistantText: 'WA 8' },
      { index: 1, containerId: 'resp-9', userText: 'WU 9', assistantText: 'WA 9' },
      { index: 2, containerId: 'resp-10', userText: 'WU 10', assistantText: 'WA 10' },
    ],
    dshTurns: dsh10,
  });
  assert.equal(rec1.status, 'web_ahead');
  assert.equal(rec1.historyEdited, false);
  assert.equal(rec1.newWebTurns.length, 1);
  assert.equal(rec1.newWebTurns[0].userText, 'WU 10');
  assert.equal(rec1.newWebTurns[0].webTurnIdx, 10);
  assert.equal(rec1.webTurnCount, 11);

  // Modifying an anchored containerId's user prompt triggers historyEdited: true
  const recEdited = reconcileSyncLedger({
    ledger: store.get('sess-vs').syncLedger,
    webTurns: [
      { index: 0, containerId: 'resp-8', userText: 'EDITED WU 8', assistantText: 'WA 8' },
      { index: 1, containerId: 'resp-9', userText: 'WU 9', assistantText: 'WA 9' },
    ],
    dshTurns: dsh10,
  });
  assert.equal(recEdited.historyEdited, true);

  commitPulledWebTurns(store, 'sess-vs', store.get('sess-vs'), rec1, {
    mode: 'pull',
    shouldPull: true,
    pulledCount: 1,
    nextDshTurnCount: 11,
  });
  const afterPull = store.get('sess-vs').syncLedger;
  assert.equal(afterPull.watermark.webTurnCount, 11);
  assert.equal(afterPull.entries[afterPull.entries.length - 1].webTurnIdx, 10);
  assert.equal(afterPull.entries[afterPull.entries.length - 1].containerId, 'resp-10');

  // Next DSH turn completes under virtual scroll (DOM baselineCount = 3 < prevWatermarkWeb 11)
  commitCompletedDshTurn(store, 'sess-vs', {
    binding: store.get('sess-vs'),
    chatUrl: 'https://gemini.google.com/app/vs123',
    tabId: 'tab-1',
    title: 'VS Chat',
    latestUserText: 'DU 11',
    finalText: 'DA 11',
    webTurnIdx: 3,
    containerId: 'resp-11',
    dshPairCount: 12,
    syncedCount: 24,
  });
  const afterDsh = store.get('sess-vs').syncLedger;
  assert.equal(afterDsh.watermark.webTurnCount, 12);
  assert.equal(afterDsh.entries[afterDsh.entries.length - 1].webTurnIdx, 11);
  assert.equal(afterDsh.entries[afterDsh.entries.length - 1].containerId, 'resp-11');

  // 2. No ledger commit until an idle write is confirmed. Ignore synthetic reminders.
  const liveMessages = [
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>internal context</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: 'Real Q1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Real A1' }] },
  ];
  const { ctx: writerCtx, events: committedEvents, boundary } = importHost('sess-defer-1', { messages: liveMessages, lastTurn: 1 });
  boundary.openTurnStartSeq = 561;
  store.set('sess-defer-1', {
    chatUrl: 'https://gemini.google.com/app/defer1',
    lastSyncedCount: 2,
    syncLedger: {
      version: 1,
      entries: [{ origin: 'dsh', userHash: 'u1', assistantHash: 'a1', webTurnIdx: 0, syncedAt: 1 }],
      watermark: { webTurnCount: 1, dshTurnCount: 1 },
      diverged: false,
      divergence: null,
      lastSyncedAt: new Date().toISOString(),
    },
  });
  const writer = createWebTurnWriter(writerCtx, { geminiBindingStore: store });
  assert.equal(writer.getDshConversationTurns('sess-defer-1').length, 1);
  const pullRec = {
    status: 'web_ahead',
    diverged: false,
    newWebTurns: [{ index: 1, webTurnIdx: 1, containerId: 'resp-w2', userText: 'Web Q2', assistantText: 'Web A2', userHash: 'wu2', assistantHash: 'wa2' }],
    webTurnCount: 2,
    dshTurnCount: 1,
    watermark: { webTurnCount: 1, dshTurnCount: 1 },
  };
  const deferredRes = await writer.appendWebTurnsToDshSession('sess-defer-1', pullRec.newWebTurns, {
    deferIfOpen: true,
    mode: 'pull_before_push',
    rec: pullRec,
    binding: store.get('sess-defer-1'),
  });
  assert.equal(deferredRes.skippedBusy, true);
  assert.equal(deferredRes.appendedCount, 0);
  assert.equal(committedEvents.length, 0);
  // Ledger must NOT be committed yet while deferred!
  assert.equal(store.get('sess-defer-1').syncLedger.watermark.webTurnCount, 1);

  // Turn closes and the coordinator explicitly retries, recording the durable result.
  boundary.openTurnStartSeq = null;
  const flushRes = await writer.appendWebTurnsToDshSession('sess-defer-1', pullRec.newWebTurns);
  assert.equal(flushRes.appendedCount, 1);
  assert.equal(flushRes.nextDshTurnCount, 2);
  assert.equal(store.get('sess-defer-1').syncLedger.watermark.webTurnCount, 1);
  commitPulledWebTurns(store, 'sess-defer-1', store.get('sess-defer-1'), pullRec, {
    shouldPull: true, pulledCount: flushRes.confirmedCount, committedTurns: flushRes.turns,
    nextDshTurnCount: flushRes.nextDshTurnCount,
  });
  assert.equal(store.get('sess-defer-1').syncLedger.watermark.webTurnCount, 2);
  assert.equal(store.get('sess-defer-1').syncLedger.watermark.dshTurnCount, 2);
  assert.ok(store.get('sess-defer-1').syncLedger.entries.some((e) => e.containerId === 'resp-w2'));
  writer.dispose();

  // 3. XML envelope hardening: tag escaping, section budgeting, @path preservation, passive snapshot narrowing, post-compaction sync
  assert.doesNotMatch(escapeXmlTagContent('hi </dsh-bind> there'), /<\/dsh-bind>/);
  assert.equal(stripDshPromptWrappers('@LocalMCP inspect @src/app.js please', { mcpMentionName: 'LocalMCP' }), 'inspect @src/app.js please');
  assert.equal(isPassiveSnapshotInjection('<skill_content name="foo">bar</skill_content>'), false);
  assert.equal(isPassiveSnapshotInjection('<system-reminder><skill_content name="foo">bar</skill_content></system-reminder>'), false);
  assert.equal(isPassiveSnapshotInjection('Background subagent worker finished'), false);
  assert.equal(isPassiveSnapshotInjection('<system-reminder>Current working directory: /repo\nCurrent DSH file policy: workspace-write</system-reminder>'), true);

  // Section-level budget preserves <dsh-bind> and <dsh-images> even under massive system/sync/user text
  const bigSys = 'S'.repeat(30000);
  const bigSync = 'M'.repeat(50000);
  const builtFirst = buildGeminiOutboundPrompt({
    system: bigSys,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Earlier Q </dsh-history>' }] },
      { role: 'assistant', source: { kind: 'model', provider: 'anthropic', model: 'claude' }, content: [{ type: 'text', text: bigSync }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: `${'U'.repeat(95000)} Check this image </dsh-bind>` },
          { type: 'image', mediaType: 'image/png', attachment: { attachmentId: 'att-1', name: 'shot.png' } },
        ],
      },
    ],
    binding: null,
    sessionAlias: 'demo',
    sessionMeta: { alias: 'demo', cwd: dir },
    resolveAttachmentPath: () => path.join(dir, 'shot.png'),
  });
  assert.ok(builtFirst.promptText.length <= 120000);
  assert.match(builtFirst.promptText, /<dsh-bind\b/);
  assert.match(builtFirst.promptText, /<dsh-images\b/);
  assert.doesNotMatch(builtFirst.promptText, /Check this image <\/dsh-bind>/);

  // Post-compaction cross-model sync fallback: priorTurns.length <= lastSyncedCount still syncs turns after Gemini anchor
  const builtCompacted = buildGeminiOutboundPrompt({
    system: '',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Old Gemini Q' }] },
      { role: 'assistant', source: { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }, content: [{ type: 'text', text: 'Old Gemini A' }] },
      { role: 'user', content: [{ type: 'text', text: 'Claude Q after compaction' }] },
      { role: 'assistant', source: { kind: 'model', provider: 'anthropic', model: 'claude' }, content: [{ type: 'text', text: 'Claude A after compaction' }] },
      { role: 'user', content: [{ type: 'text', text: 'Back to Gemini now' }] },
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/compacted', lastSyncedCount: 20 },
    sessionAlias: 'demo',
    sessionMeta: { alias: 'demo', cwd: dir },
  });
  assert.match(builtCompacted.promptText, /<dsh-history\b/);
  assert.match(builtCompacted.promptText, /Claude A after compaction/);
});

test('DSH Plugin binding-driven tool exposure: 24h dormant, 30d expiry, LRU cap, explicit wake & provisional first turn', async (t) => {
  const dir = makeTempDir('localmcp-binding-pool-');

  let now = 1_800_000_000_000;
  const bindingsFile = path.join(dir, 'bindings.json');
  const store = createGeminiBindingStore({ stateFile: bindingsFile });
  const agents = [];
  const agentsById = new Map();
  const callLog = [];

  for (let i = 0; i < 8; i += 1) {
    const id = `session-bind-${i + 1}`;
    const cwd = path.join(dir, `proj-${i + 1}`);
    const agent = {
      id,
      status: 'idle',
      session: { id, header: { cwd }, deriveMessages: () => [] },
    };
    agents.push(agent);
    agentsById.set(id, agent);
    if (i < 7) {
      store.set(id, {
        chatUrl: `https://gemini.google.com/app/chat-${i + 1}`,
        title: `Chat ${i + 1}`,
        lastActiveAt: now - (i * 1000),
      });
    }
  }

  const poolCtx = {
    agents: {
      list: () => agents,
      get: (id) => agentsById.get(id),
      withInitiator: (_agent, fn) => fn(),
    },
    tools: {
      getAll: () => [{
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      }],
      execute: async ({ agent }) => {
        callLog.push(agent.id);
        return { results: [{ result: { isError: false, content: [{ type: 'text', text: `ok:${agent.id}` }] } }] };
      },
    },
    logger: { info() {}, warn() {} },
    get: () => undefined,
  };

  const runtime = createBridgeRuntime(poolCtx, {
    port: 0,
    ephemeralToken: true,
    bindingStore: store,
    now: () => now,
  });
  const info = await runtime.mcpServer.start();
  t.after(() => runtime.mcpServer.close());

  // 1. Bound sessions are classified automatically without any manual expose switch: 5 active max, 2 dormant.
  const st1 = runtime.buildBridgeState();
  assert.equal(st1.runtimeMode, 'binding');
  assert.equal(st1.boundCount, 7);
  assert.equal(st1.exposedCount, DEFAULT_MAX_ACTIVE_SESSIONS);
  assert.equal(st1.dormantCount, 2);
  assert.deepEqual(
    st1.sessions.map((s) => [s.exposureState, s.exposed]),
    [
      ['active', true], ['active', true], ['active', true], ['active', true], ['active', true],
      ['dormant', false], ['dormant', false], ['none', false],
    ],
  );
  assert.equal(st1.exposedSessions[0].sessionId, agents[0].id);
  assert.ok(st1.exposedSessions.every((s) => s.state === 'active' && s.dormant === false));
  assert.deepEqual(st1.dormantSessions.map((s) => s.sessionId).sort(), [agents[5].id, agents[6].id].sort());
  const aliases = new Map();
  for (const agent of agents.slice(0, 7)) {
    const persisted = store.get(agent.id);
    assert.ok(persisted.alias && persisted.alias.length > 0);
    aliases.set(agent.id, persisted.alias);
  }
  const persistedFile = JSON.parse(fs.readFileSync(bindingsFile, 'utf8'));
  assert.equal(persistedFile.bindings[agents[0].id].alias, aliases.get(agents[0].id));
  assert.equal(st1.defaultAlias, null, 'multiple active sessions have no implicit default target');

  // Tool schema stays static across sessions (no session aliases leaked into dsh_session description).
  const list0 = await rpcPost(info.url, runtime.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const readTool = list0.json.result.tools.find((tl) => tl.name === 'read');
  assert.ok(readTool && readTool.inputSchema.properties.dsh_session);
  for (const alias of aliases.values()) {
    assert.doesNotMatch(readTool.inputSchema.properties.dsh_session.description, new RegExp(alias));
  }

  // 2. Multiple active sessions + omitted dsh_session -> explicit rejection listing candidates, zero execution.
  const omitMulti = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'a.txt' } },
  });
  assert.equal(omitMulti.json.result.isError, true);
  assert.match(omitMulti.json.result.content[0].text, /活跃的 DSH 会话/);
  assert.match(omitMulti.json.result.content[0].text, new RegExp(aliases.get(agents[0].id)));
  assert.equal(callLog.length, 0);

  // 3. Dormant bound session stays callable by historical alias and wakes automatically.
  const dormantAlias = aliases.get(agents[6].id);
  const wakeCall = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'wake.txt', dsh_session: dormantAlias } },
  });
  assert.ok(!wakeCall.json.result.isError, JSON.stringify(wakeCall.json.result));
  assert.equal(callLog.at(-1), agents[6].id);
  assert.equal(store.get(agents[6].id).lastActiveAt, now);
  const st2 = runtime.buildBridgeState();
  assert.ok(st2.exposedSessions.some((s) => s.sessionId === agents[6].id));
  assert.ok(st2.dormantSessions.some((s) => s.sessionId === agents[4].id), 'waking a dormant session pushes the least recent active session to dormant');

  // 4. With exactly one remaining active session, omitted dsh_session routes to it.
  for (const agent of agents.slice(0, 6)) {
    store.set(agent.id, { lastActiveAt: now - (DEFAULT_DORMANT_AFTER_MS + 60_000) });
  }
  const st3 = runtime.buildBridgeState();
  assert.equal(st3.exposedCount, 1);
  assert.equal(st3.exposedSessions[0].sessionId, agents[6].id);
  assert.equal(st3.defaultAlias, aliases.get(agents[6].id));
  const beforeSingle = callLog.length;
  const singleCall = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'single.txt' } },
  });
  assert.ok(!singleCall.json.result.isError);
  assert.equal(callLog.at(-1), agents[6].id);
  assert.equal(callLog.length, beforeSingle + 1);

  // 5. After 24h without activity every binding is dormant: still listed as tools, omitted call asks for dsh_session.
  now += DEFAULT_DORMANT_AFTER_MS + 60_000;
  const st4 = runtime.buildBridgeState();
  assert.equal(st4.exposedCount, 0);
  assert.equal(st4.dormantCount, 7);
  assert.equal(st4.defaultAlias, null);
  const listDormant = await rpcPost(info.url, runtime.token, { jsonrpc: '2.0', id: 5, method: 'tools/list' });
  assert.ok(listDormant.json.result.tools.some((tl) => tl.name === 'read'), 'dormant bound sessions remain callable and keep tools available');
  const beforeDormantOmit = callLog.length;
  const omitDormant = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'dormant.txt' } },
  });
  assert.equal(omitDormant.json.result.isError, true);
  assert.match(omitDormant.json.result.content[0].text, /休眠会话/);
  assert.equal(callLog.length, beforeDormantOmit);
  const wakeAgain = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'again.txt', dsh_session: aliases.get(agents[6].id) } },
  });
  assert.ok(!wakeAgain.json.result.isError);
  assert.equal(callLog.at(-1), agents[6].id);

  // 6. More than 30 days without activity auto-unbinds the binding and removes it from the callable pool.
  const expiredId = agents[1].id;
  const expiredAlias = aliases.get(expiredId);
  store.set(expiredId, { lastActiveAt: now - (DEFAULT_BINDING_EXPIRE_MS + 1000) });
  const st5 = runtime.buildBridgeState();
  assert.equal(store.get(expiredId), null);
  assert.equal(st5.boundCount, 6);
  const beforeExpiredCall = callLog.length;
  const expiredCall = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'x.txt', dsh_session: expiredAlias } },
  });
  assert.equal(expiredCall.json.result.isError, true);
  assert.match(expiredCall.json.result.content[0].text, /not currently bound|expired/i);
  assert.equal(callLog.length, beforeExpiredCall);

  // 6b. A binding with an old Gemini activity timestamp stays alive if the DSH session itself was recently used with another model.
  const dshActiveId = agents[2].id;
  store.set(dshActiveId, { lastActiveAt: now - (DEFAULT_BINDING_EXPIRE_MS + 5000) });
  runtime.recordSessionActivity(dshActiveId, now);
  const stStillFresh = runtime.buildBridgeState();
  assert.ok(store.get(dshActiveId), 'recent DSH-native activity keeps the binding fresh and prevents 30-day expiry');
  assert.ok(stStillFresh.boundCount >= 6);

  // 7. First Gemini Web turn before binding commit uses a provisional stable alias, then releases cleanly on failure.
  const provisionalAgent = agents[7];
  const provisional = runtime.ensureSessionExposed(provisionalAgent.id);
  assert.ok(provisional && provisional.alias);
  assert.equal(store.get(provisionalAgent.id), null);
  const st6 = runtime.buildBridgeState();
  assert.ok(st6.exposedSessions.some((s) => s.sessionId === provisionalAgent.id));
  const provisionalCall = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'p.txt', dsh_session: provisional.alias } },
  });
  assert.ok(!provisionalCall.json.result.isError);
  assert.equal(callLog.at(-1), provisionalAgent.id);
  assert.equal(runtime.releaseProvisionalSession(provisionalAgent.id), true);
  const st7 = runtime.buildBridgeState();
  assert.equal(st7.exposedSessions.some((s) => s.sessionId === provisionalAgent.id), false);

  // 8. Deleting a binding (new web chat / unbind) removes the session immediately.
  store.delete(agents[6].id);
  runtime.refreshPool();
  const st8 = runtime.buildBridgeState();
  assert.equal(st8.boundCount, 5);
  const unboundCall = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'u.txt', dsh_session: aliases.get(agents[6].id) } },
  });
  assert.equal(unboundCall.json.result.isError, true);

  // 9. Ledger commit persists the stable alias and activity timestamp across subsequent turns.
  const store2 = createGeminiBindingStore({ stateFile: null });
  const committed1 = commitCompletedDshTurn(store2, 'sess-commit', {
    chatUrl: 'https://gemini.google.com/app/commit-1',
    title: 'Commit chat',
    alias: 'stable-alias',
    dshPairCount: 1,
    syncedCount: 2,
    latestUserText: 'hi',
    finalText: 'hello',
  });
  assert.equal(committed1.alias, 'stable-alias');
  assert.ok(Number.isFinite(committed1.lastActiveAt) && committed1.lastActiveAt > 0);
  const committed2 = commitCompletedDshTurn(store2, 'sess-commit', {
    chatUrl: 'https://gemini.google.com/app/commit-1',
    title: 'Commit chat',
    dshPairCount: 2,
    syncedCount: 4,
    latestUserText: 'next',
    finalText: 'reply',
  });
  assert.equal(committed2.alias, 'stable-alias');
  assert.equal(committed2.createdAt, committed1.createdAt);
});

test('Gemini Web CDP anti-crosstalk: mid-turn tab navigation circuit breaker, binding tamper-proofing, and larger cross-model sync budget', async () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const appBase = `${'https'}://gemini.google.com/app/`;
  const urlA = `${appBase}chatAAAA1111`;
  const urlBG = `${appBase}chatBBBB2222`;
  store.set('sess-A', { chatUrl: urlA, alias: 'session-a' });
  store.set('sess-BD', { chatUrl: urlBG, alias: 'session-bd' });

  // 1. findBindingOwnerByChatId & commitCompletedDshTurn tamper-proofing
  assert.equal(findBindingOwnerByChatId(store, 'app:chatAAAA1111', 'sess-BD')?.sessionId, 'sess-A');
  assert.equal(findBindingOwnerByChatId(store, 'app:chatAAAA1111', 'sess-A'), null);

  const guardedExisting = commitCompletedDshTurn(store, 'sess-BD', {
    chatUrl: urlA,
    title: 'Hijacked A',
    latestUserText: 'msg',
    finalText: 'reply',
  });
  assert.equal(guardedExisting.chatUrl, urlBG, 'bound session must never overwrite its chatUrl with a different chatId');

  const guardedUnbound = commitCompletedDshTurn(store, 'sess-NEW', {
    chatUrl: urlA,
    title: 'Stolen A',
    latestUserText: 'msg',
    finalText: 'reply',
  });
  assert.equal(guardedUnbound.chatUrl, '', 'unbound session must never steal a chatId already owned by another session');
  store.delete('sess-NEW');

  // 2. Mid-turn tab navigation circuit breaker (user switches BG tab to A while BD is waiting)
  let readPollCount = 0;
  let stopClicked = false;
  const emittedTextChunks = [];
  let bgComposerBuf = '';
  let bgSentCount = 0;
  let bgLastUserText = '';
  let bgLastUserId = 'bg-u-1';

  class MockTabNavWs {
    constructor(wsUrl) {
      this.wsUrl = wsUrl;
      this.listeners = new Map();
      setTimeout(() => this.emit('open', {}), 5);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const reply = (result) => setTimeout(() => this.emit('message', { data: JSON.stringify({ id: msg.id, result }) }), 2);
      if (msg.method === 'Input.insertText') {
        bgComposerBuf += String(msg.params?.text || '');
        return reply({});
      }
      if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        bgComposerBuf += String(msg.params.text);
        return reply({});
      }
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const pageHref = urlBG;
        const chatIdMatch = String(pageHref || '').match(/\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
        const pageChatId = chatIdMatch ? `app:${chatIdMatch[1]}` : null;
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        if (expr.includes('stopSels') && expr.includes('btn.click()')) {
          stopClicked = true;
          return reply({ result: { value: { clicked: true } } });
        }
        if (expr.includes('needsLogin')) {
          return reply({
            result: {
              value: {
                ready: true,
                readyState: 'complete',
                busy: false,
                hasDraft: false,
                responseCount: 1,
                userQueryCount: 1 + bgSentCount,
                responseIds: ['bg-resp-1'],
                responseTextHeads: ['BG previous reply'],
                lastUserText: bgLastUserText,
                lastUserId: bgLastUserId,
                lastContainerId: bgLastUserId,
                needsLogin: false,
                href: urlBG,
                title: 'BG Chat',
              },
            },
          });
        }
        if (expr.includes('at-mentions-menu-redesign-panel')) {
          return reply({ result: { value: { selected: true, text: 'LocalMCP' } } });
        }
        if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          return reply({
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 100, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          });
        }
        if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          return reply({
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          });
        }
        if (expr.includes('scrollIntoView')) {
          if (chatIdOk) bgComposerBuf = '';
          return reply({ result: { value: chatIdOk ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId } : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } });
        }
        if (expr.includes('sendSels')) {
          if (chatIdOk) {
            bgSentCount += 1;
            bgLastUserText = bgComposerBuf;
            bgLastUserId = `bg-u-${1 + bgSentCount}`;
            bgComposerBuf = '';
          }
          return reply({ result: { value: chatIdOk ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true } : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } });
        }
        if (expr.includes('baselineIdSet')) {
          readPollCount += 1;
          if (readPollCount === 1) {
            return reply({
              result: {
                value: {
                  count: 1,
                  hasNew: false,
                  lastUserText: bgLastUserText,
                  lastUserId: bgLastUserId,
                  userQueryCount: 1 + bgSentCount,
                  text: '',
                  thoughts: '',
                  busy: true,
                  pageError: '',
                  href: urlBG,
                  title: 'BG Chat',
                },
              },
            });
          }
          // User switches the BG tab to chat A mid-turn!
          return reply({
            result: {
              value: {
                count: 5,
                hasNew: true,
                lastUserText: bgLastUserText,
                lastUserId: bgLastUserId,
                userQueryCount: 1 + bgSentCount,
                text: 'SESSION_A_SECRET_REPLY_MUST_NOT_LEAK_INTO_BD',
                thoughts: '',
                busy: false,
                pageError: '',
                href: urlA,
                title: 'A Chat',
              },
            },
          });
        }
        return reply({ result: { value: true } });
      }
      return reply({});
    }
    close() {}
  }

  const cdpBase = `${'http'}://127.0.0.1:9222`;
  const wsBase = `${'ws'}://127.0.0.1:9222/devtools/page/TAB-BG`;
  const mockFetch = async (reqUrl) => {
    if (reqUrl.endsWith('/json/list')) {
      return {
        ok: true,
        status: 200,
        json: async () => [{
          id: 'TAB-BG',
          type: 'page',
          title: 'BG Chat',
          url: urlBG,
          webSocketDebuggerUrl: wsBase,
        }],
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: cdpBase,
    bindingStore: store,
    fetchImpl: mockFetch,
    WebSocketImpl: MockTabNavWs,
    pollIntervalMs: 10,
    stableMs: 30,
    readyTimeoutMs: 500,
    maxWaitMs: 2000,
  });

  const chunks = [];
  for await (const ch of adapter.stream({
    sessionId: 'sess-BD',
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我查一下 BG' }] }],
  })) {
    chunks.push(ch);
    if (ch.type === 'text-delta') emittedTextChunks.push(ch.text);
  }
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'CDP_TAB_NAVIGATED');
  assert.equal(emittedTextChunks.join(''), '', 'must not leak chat A text into BD');
  assert.equal(stopClicked, false, 'must not click Stop button on chat A after tab navigation');
  assert.equal(store.get('sess-BD')?.chatUrl, urlBG, 'BD binding must remain BG after mid-turn tab switch');

  // 3. Expanded cross-model sync budget keeps >800 char assistant turns intact (up to 4000 chars each)
  const longOtherReply = `${'A'.repeat(2500)}__END_MARKER__`;
  const syncBuilt = buildGeminiOutboundPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'DeepSeek Q' }] },
      { role: 'assistant', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: longOtherReply }] },
      { role: 'user', content: [{ type: 'text', text: '切回 Gemini 继续' }] },
    ],
    binding: { chatUrl: urlBG, lastSyncedCount: 0 },
    sessionAlias: 'session-bd',
  });
  assert.ok(syncBuilt.promptText.includes('__END_MARKER__'), '2500-char cross-model turn must not be truncated at 800 chars');
});

test('Gemini CDP mid-turn WebSocket drop reconnects transparently, disposeActiveTurn exits cleanly, and model inspection skips active tabs', async () => {
  const store = createGeminiBindingStore({ stateFile: null });
  const geminiOrigin = `${'https'}://gemini.google.com`;
  const urlA = `${geminiOrigin}/app/aaaabbbb11112222`;
  const urlB = `${geminiOrigin}/app/ccccdddd33334444`;
  store.set('sess-A', { chatUrl: urlA, tabId: 'TAB-A', alias: 'sess-a' });
  store.set('sess-B', { chatUrl: urlB, tabId: 'TAB-B', alias: 'sess-b' });

  const cdpBase = `${'http'}://127.0.0.1:9222`;
  const wsA = `${'ws'}://127.0.0.1:9222/devtools/page/TAB-A`;
  const wsB = `${'ws'}://127.0.0.1:9222/devtools/page/TAB-B`;

  let newTabCalls = 0;
  let wsAConnects = 0;
  let readPollsA = 0;
  const inspectedUrls = [];
  let reconnComposerBufA = '';
  let reconnSentCountA = 0;
  let reconnLastUserTextA = '';
  let reconnLastUserIdA = 'a-u-1';

  class MockReconnectWs {
    constructor(wsUrl) {
      this.wsUrl = wsUrl;
      this.listeners = new Map();
      this.closed = false;
      if (wsUrl === wsA) wsAConnects += 1;
      setTimeout(() => this.emit('open', {}), 4);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const reply = (result) => setTimeout(() => {
        if (!this.closed) this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
      }, 2);
      if (msg.method === 'Input.insertText') {
        reconnComposerBufA += String(msg.params?.text || '');
        return reply({});
      }
      if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params?.text) {
        reconnComposerBufA += String(msg.params.text);
        return reply({});
      }
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const pageHref = this.wsUrl === wsA ? urlA : urlB;
        const chatIdMatch = String(pageHref || '').match(/\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
        const pageChatId = chatIdMatch ? `app:${chatIdMatch[1]}` : null;
        const expectedMatch = expr.match(/const expectedChatId = ("(?:[^"\\]|\\.)*");/);
        const reqExpectedChatId = expectedMatch ? JSON.parse(expectedMatch[1]) : '';
        const chatIdOk = !reqExpectedChatId || pageChatId === reqExpectedChatId;
        // Model menu inspection script
        if (expr.includes('openedMenu')) {
          inspectedUrls.push(this.wsUrl);
          return reply({ result: { value: { found: true, openedMenu: false } } });
        }
        if (expr.includes('parseModelItemText')) {
          return reply({ result: { value: { options: [{ label: 'Pro', description: 'Pro model', selected: true }] } } });
        }
        if (expr.includes('needsLogin')) {
          return reply({
            result: {
              value: {
                ready: true,
                readyState: 'complete',
                busy: false,
                hasDraft: false,
                responseCount: 1,
                userQueryCount: 1 + reconnSentCountA,
                responseIds: ['a-resp-1'],
                responseTextHeads: ['Previous A reply'],
                thoughtTextHeads: [],
                lastUserText: reconnLastUserTextA,
                lastUserId: reconnLastUserIdA,
                lastContainerId: reconnLastUserIdA,
                needsLogin: false,
                href: pageHref,
                title: this.wsUrl === wsA ? 'Chat A' : 'Chat B',
              },
            },
          });
        }
        if (expr.includes('at-mentions-menu-redesign-panel')) {
          return reply({ result: { value: { selected: true, text: 'LocalMCP' } } });
        }
        if (expr.includes('textMatches') && expr.includes('uploadingSels')) {
          return reply({
            result: {
              value: chatIdOk
                ? { ok: true, inputFound: true, hasDraft: true, hasTextDraft: true, hasAttachments: false, attachmentCount: 0, uploading: false, textLength: 100, textMatches: true, href: pageHref, chatId: pageChatId }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          });
        }
        if (expr.includes('extractGeminiChatIdInPage') && expr.includes('expectedChatId') && !expr.includes('inputSels') && !expr.includes('sendSels')) {
          return reply({
            result: {
              value: chatIdOk
                ? { ok: true, expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref }
                : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref },
            },
          });
        }
        if (expr.includes('scrollIntoView')) {
          if (chatIdOk) reconnComposerBufA = '';
          return reply({ result: { value: chatIdOk ? { ok: true, hasDraft: false, hasTextDraft: false, hasAttachments: false, attachmentCount: 0, href: pageHref, chatId: pageChatId } : { ok: false, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } });
        }
        if (expr.includes('sendSels')) {
          if (chatIdOk) {
            reconnSentCountA += 1;
            reconnLastUserTextA = reconnComposerBufA;
            reconnLastUserIdA = `a-u-${1 + reconnSentCountA}`;
            reconnComposerBufA = '';
          }
          return reply({ result: { value: chatIdOk ? { clicked: true, selector: 'button.send-button', chatId: pageChatId, href: pageHref, inputFocused: true } : { clicked: false, blocked: true, code: 'CHAT_ID_MISMATCH', expectedChatId: reqExpectedChatId, chatId: pageChatId, href: pageHref } } });
        }
        if (expr.includes('baselineIdSet')) {
          readPollsA += 1;
          if (readPollsA === 1) {
            // Return busy on poll #1, then drop the WebSocket right after so poll #2 sees closed === true
            setTimeout(() => {
              this.closed = true;
              this.emit('close', {});
            }, 6);
            return reply({
              result: {
                value: {
                  count: 2,
                  hasNew: true,
                  containerId: 'a-resp-2',
                  lastUserText: reconnLastUserTextA,
                  lastUserId: reconnLastUserIdA,
                  userQueryCount: 1 + reconnSentCountA,
                  text: '第一段',
                  thoughts: '',
                  busy: true,
                  pageError: '',
                  href: urlA,
                  title: 'Chat A',
                },
              },
            });
          }
          return reply({
            result: {
              value: {
                count: 2,
                hasNew: true,
                containerId: 'a-resp-2',
                lastUserText: reconnLastUserTextA,
                lastUserId: reconnLastUserIdA,
                userQueryCount: 1 + reconnSentCountA,
                text: '第一段，断线重连后的完整回复。',
                thoughts: '',
                busy: false,
                pageError: '',
                href: urlA,
                title: 'Chat A',
              },
            },
          });
        }
        return reply({ result: { value: true } });
      }
      return reply({});
    }
    close() {
      this.closed = true;
    }
  }

  const mockFetch = async (reqUrl) => {
    if (reqUrl.includes('/json/new')) {
      newTabCalls += 1;
      return { ok: false, status: 500, json: async () => ({}) };
    }
    if (reqUrl.endsWith('/json/list')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { id: 'TAB-A', type: 'page', title: 'Chat A', url: urlA, webSocketDebuggerUrl: wsA },
          { id: 'TAB-B', type: 'page', title: 'Chat B', url: urlB, webSocketDebuggerUrl: wsB },
        ],
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const adapter = createGeminiCdpLlmAdapter({
    cdpUrl: cdpBase,
    bindingStore: store,
    fetchImpl: mockFetch,
    WebSocketImpl: MockReconnectWs,
    pollIntervalMs: 15,
    stableMs: 35,
    mentionTimeoutMs: 40,
    modelMenuTimeoutMs: 40,
    readyTimeoutMs: 500,
    maxWaitMs: 3000,
  });

  // 1. Mid-turn WebSocket drop on TAB-A reconnects cleanly and finishes reply; concurrent refreshWebModels skips active TAB-A and inspects idle TAB-B
  let inspectedDuringTurn = false;
  const textParts = [];
  let finishChunk = null;
  for await (const ch of adapter.stream({
    sessionId: 'sess-A',
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试断线重连' }] }],
  })) {
    if (ch.type === 'text-delta') {
      textParts.push(ch.text);
      if (!inspectedDuringTurn) {
        inspectedDuringTurn = true;
        inspectedUrls.length = 0;
        await adapter.refreshWebModels();
      }
    }
    if (ch.type === 'finish') finishChunk = ch;
  }
  assert.equal(finishChunk?.reason?.kind, 'stop', 'stream must recover from mid-turn WS close and finish cleanly');
  assert.equal(textParts.join(''), '第一段，断线重连后的完整回复。');
  assert.ok(wsAConnects >= 2, 'must have reconnected WebSocket to TAB-A');
  assert.equal(newTabCalls, 0, 'reconnect must never open a duplicate tab');
  assert.deepEqual(inspectedUrls, [wsB], 'model inspection during active TAB-A turn must skip TAB-A and use idle TAB-B');

  // 2. External disposeActiveTurn while polling exits cleanly as aborted (not CDP connection is closed error)
  let disposePolls = 0;
  class MockDisposeRaceWs extends MockReconnectWs {
    send(raw) {
      const msg = JSON.parse(raw);
      const reply = (result) => setTimeout(() => {
        if (!this.closed) this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
      }, 2);
      if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression || '').includes('baselineIdSet')) {
        disposePolls += 1;
        return reply({
          result: {
            value: {
              count: 1,
              hasNew: false,
              lastUserText: reconnLastUserTextA,
              lastUserId: reconnLastUserIdA,
              userQueryCount: 1 + reconnSentCountA,
              text: '',
              thoughts: '',
              busy: true,
              pageError: '',
              href: urlA,
              title: 'Chat A',
            },
          },
        });
      }
      return super.send(raw);
    }
  }
  const adapterDispose = createGeminiCdpLlmAdapter({
    cdpUrl: cdpBase,
    bindingStore: store,
    fetchImpl: mockFetch,
    WebSocketImpl: MockDisposeRaceWs,
    pollIntervalMs: 30,
    stableMs: 60,
    mentionTimeoutMs: 40,
    modelMenuTimeoutMs: 40,
    readyTimeoutMs: 500,
    maxWaitMs: 3000,
  });
  let disposeFinish = null;
  const disposePromise = (async () => {
    for await (const ch of adapterDispose.stream({
      sessionId: 'sess-A',
      messages: [{ role: 'user', content: [{ type: 'text', text: '测试外部 dispose' }] }],
    })) {
      if (ch.type === 'finish') disposeFinish = ch;
    }
  })();
  const waitStart = Date.now();
  while (disposePolls < 1 && Date.now() - waitStart < 1000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await adapterDispose.disposeActiveTurn('sess-A');
  await disposePromise;
  assert.ok(disposePolls >= 1, 'stream must have entered polling loop before disposeActiveTurn');
  assert.equal(disposeFinish?.reason?.kind, 'aborted', 'disposeActiveTurn must exit cleanly as aborted instead of throwing CDP connection is closed');
});

test('DSH Plugin exact delivery MCP routing: toolRoute validation, fail-closed stale guards, sync throw settlement, listener fields & recentCalls redaction', async (t) => {
  const dir = makeTempDir('localmcp-delivery-route-');
  let now = 1_850_000_000_000;
  const bindingsFile = path.join(dir, 'bindings.json');
  const store = createGeminiBindingStore({ stateFile: bindingsFile });

  const routeA = '0123456789abcdef01234567';
  const routeB = 'fedcba9876543210fedcba98';
  const routeProv = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const routeDormant = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const wrongRoute = 'cccccccccccccccccccccccc';

  const agentA = { id: 'session-route-aaa1', session: { id: 'session-route-aaa1', header: { cwd: path.join(dir, 'alpha') }, deriveMessages: () => [] } };
  const agentB = { id: 'session-route-bbb2', session: { id: 'session-route-bbb2', header: { cwd: path.join(dir, 'beta') }, deriveMessages: () => [] } };
  const agentProv = { id: 'session-route-ppp3', session: { id: 'session-route-ppp3', header: { cwd: path.join(dir, 'prov') }, deriveMessages: () => [] } };
  const agentDormant = { id: 'session-route-ddd4', session: { id: 'session-route-ddd4', header: { cwd: path.join(dir, 'dorm') }, deriveMessages: () => [] } };
  const agentMap = new Map([
    [agentA.id, agentA],
    [agentB.id, agentB],
    [agentProv.id, agentProv],
    [agentDormant.id, agentDormant],
  ]);

  store.set(agentA.id, {
    chatUrl: 'https://gemini.google.com/app/route-a',
    alias: 'alpha',
    lastActiveAt: now,
    pendingDelivery: {
      id: 'deliv-a-1',
      toolRoute: routeA,
      acknowledged: false,
    },
  });
  store.set(agentB.id, {
    chatUrl: 'https://gemini.google.com/app/route-b',
    alias: 'beta',
    lastActiveAt: now - 1000,
    pendingDelivery: {
      id: 'deliv-b-1',
      toolRoute: routeB,
      acknowledged: true,
    },
  });
  // Provisional first turn: pendingDelivery exists in store without chatUrl yet.
  store.set(agentProv.id, {
    lastActiveAt: now,
    pendingDelivery: {
      id: 'deliv-prov-1',
      toolRoute: routeProv,
      acknowledged: false,
    },
  });
  // Dormant bound session with active unacked pendingDelivery.
  const dormantTs = now - (DEFAULT_DORMANT_AFTER_MS + 60_000);
  store.set(agentDormant.id, {
    chatUrl: 'https://gemini.google.com/app/route-d',
    alias: 'dorm',
    lastActiveAt: dormantTs,
    pendingDelivery: {
      id: 'deliv-dorm-1',
      toolRoute: routeDormant,
      acknowledged: false,
    },
  });

  let execBehavior = 'ok';
  let throwWithInitiator = false;
  const executed = [];
  const initiators = [];
  const startedEvents = [];
  let forceStoreGetThrow = false;

  const wrappedStore = {
    list: () => store.list(),
    get: (sid) => {
      if (forceStoreGetThrow) throw new Error('store read boom');
      return store.get(sid);
    },
    set: (sid, patch) => store.set(sid, patch),
    delete: (sid) => store.delete(sid),
  };

  const poolCtx = {
    agents: {
      list: () => Array.from(agentMap.values()),
      get: (id) => agentMap.get(id),
      withInitiator: (agent, fn) => {
        initiators.push(agent && agent.id);
        if (throwWithInitiator) throw new Error(`init fail ${routeA}`);
        return fn();
      },
    },
    tools: {
      getAll: (agent) => {
        const defs = [{
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { secret_path: { type: 'string' } }, additionalProperties: false },
        }];
        if (agent.id === agentB.id) {
          defs.push({
            name: 'beta_only',
            description: 'Beta only tool',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
          });
        }
        return defs;
      },
      execute: ({ calls, agent }) => {
        const c = calls[0];
        const parsedArgs = JSON.parse(c.arguments);
        assert.equal(Object.prototype.hasOwnProperty.call(parsedArgs, 'dsh_session'), false);
        executed.push({ id: c.id, agentId: agent.id, name: c.name, args: parsedArgs });
        if (execBehavior === 'sync-throw') {
          throw new Error(`sync boom secret-err token=${routeA}`);
        }
        if (execBehavior === 'async-reject') {
          return Promise.reject(new Error(`async boom secret-err token=${routeA}`));
        }
        if (execBehavior === 'empty-batch') {
          return Promise.resolve({ results: [] });
        }
        if (execBehavior === 'tool-error') {
          return Promise.resolve({
            results: [{
              result: {
                isError: true,
                error: { message: `tool-err-secret ${routeA}` },
                content: [{ type: 'text', text: `tool-err-output ${routeA}` }],
              },
            }],
          });
        }
        return Promise.resolve({
          results: [{
            result: {
              isError: false,
              content: [{ type: 'text', text: `SECRET_OUTPUT_OK:${agent.id}` }],
            },
          }],
        });
      },
    },
    get: () => undefined,
  };

  const runtime = createBridgeRuntime(poolCtx, {
    port: 0,
    ephemeralToken: true,
    bindingStore: wrappedStore,
    now: () => now,
  });
  runtime.setToolStartedListener((ev) => {
    startedEvents.push(ev);
    return `replay-${startedEvents.length}`;
  });
  runtime.ensureSessionExposed(agentProv.id, { alias: 'prov' });

  const info = await runtime.mcpServer.start();
  t.after(() => runtime.mcpServer.close());

  // 1. Outbound tools/list, bridge state, and /health must not leak pendingDelivery / toolRoute / deliveryId / ~lmcp~
  const listRes = await rpcPost(info.url, runtime.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const listStr = JSON.stringify(listRes.json);
  const state0 = runtime.buildBridgeState();
  const state0Str = JSON.stringify(state0);
  const healthRes = await fetch(`http://127.0.0.1:${info.port}/health`, {
    headers: { Authorization: `Bearer ${runtime.token}` },
  });
  const healthStr = await healthRes.text();
  for (const text of [listStr, state0Str, healthStr]) {
    for (const secret of [routeA, routeB, routeProv, routeDormant, 'deliv-a-1', 'deliv-b-1', 'pendingDelivery', 'toolRoute', '~lmcp~']) {
      assert.equal(text.includes(secret), false, `Outbound surface leaked ${secret}`);
    }
  }

  // 2. Valid tagged call by alias on active unacked pendingDelivery succeeds with exact listener fields & redacted recentCalls
  const okCall = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'SUPER_SECRET_ARG.txt', dsh_session: `alpha~lmcp~${routeA}` } },
  });
  assert.equal(okCall.json.result.isError, undefined);
  assert.equal(okCall.json.result.content[0].text, `SECRET_OUTPUT_OK:${agentA.id}`);
  assert.equal(executed.length, 1);
  assert.equal(initiators.at(-1), agentA.id);
  assert.equal(startedEvents.length, 1);
  assert.equal(startedEvents[0].sessionId, agentA.id);
  assert.equal(startedEvents[0].sessionAlias, 'alpha');
  assert.equal(startedEvents[0].toolName, 'read');
  assert.deepEqual(startedEvents[0].args, { secret_path: 'SUPER_SECRET_ARG.txt' });
  assert.equal(startedEvents[0].callId, executed[0].id);
  assert.equal(typeof startedEvents[0].startedAt, 'number');
  assert.equal(startedEvents[0].deliveryId, 'deliv-a-1');
  assert.equal((await startedEvents[0].resultPromise).isError, false);

  const stateAfterTagged = runtime.buildBridgeState();
  assert.equal(stateAfterTagged.recentCalls.length, 1);
  const taggedRec = stateAfterTagged.recentCalls[0];
  assert.deepEqual(Object.keys(taggedRec).sort(), ['durationMs', 'id', 'startedAt', 'status', 'tool']);
  assert.equal(taggedRec.tool, 'read');
  assert.equal(taggedRec.status, 'ok');
  assert.equal(typeof taggedRec.startedAt, 'number');
  assert.equal(typeof taggedRec.durationMs, 'number');
  assert.equal(JSON.stringify(taggedRec).includes('SUPER_SECRET_ARG'), false);
  assert.equal(JSON.stringify(taggedRec).includes('SECRET_OUTPUT_OK'), false);
  assert.equal(JSON.stringify(taggedRec).includes(routeA), false);
  assert.equal(JSON.stringify(taggedRec).includes('deliv-a-1'), false);

  // 3. Valid tagged call by full sessionId and on provisional first turn
  const okById = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'by-id.txt', dsh_session: `${agentB.id}~lmcp~${routeB}` } },
  });
  assert.equal(okById.json.result.isError, undefined);
  assert.equal(startedEvents.at(-1).deliveryId, 'deliv-b-1');
  assert.equal(startedEvents.at(-1).sessionId, agentB.id);

  const okProv = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'prov.txt', dsh_session: `prov~lmcp~${routeProv}` } },
  });
  assert.equal(okProv.json.result.isError, undefined);
  assert.equal(startedEvents.at(-1).deliveryId, 'deliv-prov-1');
  assert.equal(startedEvents.at(-1).sessionId, agentProv.id);

  // 4. Stale / malformed / wrong-scope tagged calls fail closed with zero execution, no recentCalls entry, and no route token echo
  const badSelectors = [
    `alpha~lmcp~${wrongRoute}`,
    `alpha~lmcp~${routeB}`,
    `alpha~lmcp~${routeA.toUpperCase()}`,
    `alpha~lmcp~${routeA.slice(0, 23)}`,
    `alpha~lmcp~${routeA}0`,
    'alpha~lmcp~',
    `~lmcp~${routeA}`,
    `alpha~LMCP~${routeA}`,
    `alpha~lmcp~foo~lmcp~${routeA}`,
    `alpha ~lmcp~${routeA}`,
    `unknown~lmcp~${routeA}`,
  ];
  const execBeforeBad = executed.length;
  const startedBeforeBad = startedEvents.length;
  const callsBeforeBad = runtime.buildBridgeState().recentCalls.length;
  for (let i = 0; i < badSelectors.length; i += 1) {
    const sel = badSelectors[i];
    const res = await rpcPost(info.url, runtime.token, {
      jsonrpc: '2.0',
      id: 100 + i,
      method: 'tools/call',
      params: { name: 'read', arguments: { secret_path: 'blocked.txt', dsh_session: sel } },
    });
    assert.equal(res.json.result.isError, true, `Expected failure for selector: ${sel}`);
    const msg = res.json.result.content[0].text;
    assert.match(msg, /dsh_session/);
    assert.equal(msg.includes(routeA), false);
    assert.equal(msg.includes(routeB), false);
    assert.equal(msg.includes(wrongRoute), false);
    assert.equal(msg.includes(routeA.toUpperCase()), false);
  }
  assert.equal(executed.length, execBeforeBad);
  assert.equal(startedEvents.length, startedBeforeBad);
  assert.equal(runtime.buildBridgeState().recentCalls.length, callsBeforeBad);

  // 5. Dormant session: stale token must NOT wake; valid token wakes and executes
  const dormStale = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 201,
    method: 'tools/call',
    params: { name: 'read', arguments: { dsh_session: `dorm~lmcp~${wrongRoute}` } },
  });
  assert.equal(dormStale.json.result.isError, true);
  assert.equal(runtime.getExposureState(agentDormant.id).state, 'dormant');
  assert.equal(store.get(agentDormant.id).lastActiveAt, dormantTs);
  assert.equal(executed.length, execBeforeBad);

  const dormOk = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 202,
    method: 'tools/call',
    params: { name: 'read', arguments: { dsh_session: `dorm~lmcp~${routeDormant}` } },
  });
  assert.equal(dormOk.json.result.isError, undefined);
  assert.equal(runtime.getExposureState(agentDormant.id).state, 'active');
  assert.equal(startedEvents.at(-1).deliveryId, 'deliv-dorm-1');

  // 6. Cancelled, checkpointed, missing id, cleared pendingDelivery, and store.get throw all fail closed
  const invalidPendingCases = [
    { id: 'deliv-a-2', toolRoute: routeA, cancelled: true },
    { id: 'deliv-a-3', toolRoute: routeA, checkpoint: { assistantHash: 'abc' } },
    { id: '', toolRoute: routeA },
    { toolRoute: routeA },
    undefined,
  ];
  const execBeforeInvalid = executed.length;
  for (let i = 0; i < invalidPendingCases.length; i += 1) {
    store.set(agentA.id, { pendingDelivery: invalidPendingCases[i] });
    const res = await rpcPost(info.url, runtime.token, {
      jsonrpc: '2.0',
      id: 300 + i,
      method: 'tools/call',
      params: { name: 'read', arguments: { dsh_session: `alpha~lmcp~${routeA}` } },
    });
    assert.equal(res.json.result.isError, true);
    assert.match(res.json.result.content[0].text, /dsh_session/);
    assert.equal(res.json.result.content[0].text.includes(routeA), false);
  }
  store.set(agentA.id, { pendingDelivery: { id: 'deliv-a-1', toolRoute: routeA, acknowledged: false } });
  forceStoreGetThrow = true;
  const storeThrowRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 320,
    method: 'tools/call',
    params: { name: 'read', arguments: { dsh_session: `alpha~lmcp~${routeA}` } },
  });
  forceStoreGetThrow = false;
  assert.equal(storeThrowRes.json.result.isError, true);
  assert.equal(storeThrowRes.json.result.content[0].text.includes(routeA), false);
  assert.equal(executed.length, execBeforeInvalid);

  // 7. Tagged call requesting a tool owned only by another session does NOT suggest retrying with another bare alias
  const missingToolRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 330,
    method: 'tools/call',
    params: { name: 'beta_only', arguments: { dsh_session: `alpha~lmcp~${routeA}` } },
  });
  assert.equal(missingToolRes.json.result.isError, true);
  assert.doesNotMatch(missingToolRes.json.result.content[0].text, /Available in exposed session|dsh_session="beta"/);
  assert.equal(missingToolRes.json.result.content[0].text.includes(routeA), false);

  // 8. Sync throw, async reject, tool error, empty batch, and withInitiator throw settle cleanly as isError with native replay & route redaction
  execBehavior = 'sync-throw';
  const execBeforeSync = executed.length;
  const startedBeforeSync = startedEvents.length;
  const syncRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 401,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'SYNC_ARG_SECRET', dsh_session: `alpha~lmcp~${routeA}` } },
  });
  assert.equal(syncRes.json.result.isError, true);
  assert.equal(executed.length, execBeforeSync + 1, 'tool must execute exactly once on sync throw');
  assert.equal(startedEvents.length, startedBeforeSync + 1, 'onToolStartedListener must fire even on sync throw');
  assert.equal(startedEvents.at(-1).deliveryId, 'deliv-a-1');
  const syncReplay = await startedEvents.at(-1).resultPromise;
  assert.equal(syncReplay.isError, true);
  assert.equal(syncRes.json.result.content[0].text.includes(routeA), false);
  assert.equal(syncReplay.error.message.includes(routeA), false);
  const syncRec = runtime.buildBridgeState().recentCalls[0];
  assert.deepEqual(Object.keys(syncRec).sort(), ['durationMs', 'id', 'startedAt', 'status', 'tool']);
  assert.equal(syncRec.status, 'error');
  assert.equal(JSON.stringify(syncRec).includes('SYNC_ARG_SECRET'), false);
  assert.equal(JSON.stringify(syncRec).includes('secret-err'), false);

  execBehavior = 'async-reject';
  const asyncRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 402,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'ASYNC_ARG_SECRET', dsh_session: `alpha~lmcp~${routeA}` } },
  });
  assert.equal(asyncRes.json.result.isError, true);
  assert.equal(asyncRes.json.result.content[0].text.includes(routeA), false);
  assert.equal((await startedEvents.at(-1).resultPromise).isError, true);

  execBehavior = 'tool-error';
  const toolErrRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 403,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'TOOL_ERR_ARG', dsh_session: `alpha~lmcp~${routeA}` } },
  });
  assert.equal(toolErrRes.json.result.isError, true);
  assert.equal(toolErrRes.json.result.content[0].text.includes(routeA), false);
  const toolErrRec = runtime.buildBridgeState().recentCalls[0];
  assert.deepEqual(Object.keys(toolErrRec).sort(), ['durationMs', 'id', 'startedAt', 'status', 'tool']);
  assert.equal(toolErrRec.status, 'error');
  assert.equal(JSON.stringify(toolErrRec).includes('tool-err-secret'), false);

  execBehavior = 'empty-batch';
  const emptyRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 404,
    method: 'tools/call',
    params: { name: 'read', arguments: { dsh_session: `alpha~lmcp~${routeA}` } },
  });
  assert.equal(emptyRes.json.result.isError, true);
  assert.equal(runtime.buildBridgeState().recentCalls[0].status, 'error');

  execBehavior = 'ok';
  throwWithInitiator = true;
  const execBeforeInitErr = executed.length;
  const initErrRes = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 405,
    method: 'tools/call',
    params: { name: 'read', arguments: { dsh_session: `alpha~lmcp~${routeA}` } },
  });
  throwWithInitiator = false;
  assert.equal(initErrRes.json.result.isError, true);
  assert.equal(initErrRes.json.result.content[0].text.includes(routeA), false);
  assert.equal(executed.length, execBeforeInitErr);
  assert.equal((await startedEvents.at(-1).resultPromise).isError, true);

  // 9. Untagged call with active pendingDelivery still routes normally, passes deliveryId: undefined, AND redacts recentCalls
  const untaggedPending = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 501,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'UNTAGGED_PENDING_SECRET', dsh_session: 'alpha' } },
  });
  assert.equal(untaggedPending.json.result.isError, undefined);
  assert.equal(startedEvents.at(-1).deliveryId, undefined);
  assert.equal(typeof startedEvents.at(-1).callId, 'string');
  assert.equal(typeof startedEvents.at(-1).startedAt, 'number');
  const untaggedPendingRec = runtime.buildBridgeState().recentCalls[0];
  assert.deepEqual(Object.keys(untaggedPendingRec).sort(), ['durationMs', 'id', 'startedAt', 'status', 'tool']);
  assert.equal(JSON.stringify(untaggedPendingRec).includes('UNTAGGED_PENDING_SECRET'), false);

  // 10. Untagged call WITHOUT pendingDelivery keeps legacy recentCalls fields unchanged
  store.set(agentA.id, { pendingDelivery: undefined });
  const untaggedClean = await rpcPost(info.url, runtime.token, {
    jsonrpc: '2.0',
    id: 502,
    method: 'tools/call',
    params: { name: 'read', arguments: { secret_path: 'LEGACY_ARG_VISIBLE', dsh_session: 'alpha' } },
  });
  assert.equal(untaggedClean.json.result.isError, undefined);
  assert.equal(startedEvents.at(-1).deliveryId, undefined);
  const legacyRec = runtime.buildBridgeState().recentCalls[0];
  assert.equal(legacyRec.sessionId, agentA.id);
  assert.equal(legacyRec.sessionAlias, 'alpha');
  assert.match(legacyRec.argsSummary, /LEGACY_ARG_VISIBLE/);
  assert.equal(legacyRec.error, null);

  // 11. Manual mode (no bindingStore): tagged route fails closed; untagged call keeps legacy behavior
  const manualAgent = { id: 'session-manual-1', session: { id: 'session-manual-1', header: { cwd: dir }, deriveMessages: () => [] } };
  let manualExec = 0;
  const manualRuntime = createBridgeRuntime({
    agents: { list: () => [manualAgent], get: (id) => (id === manualAgent.id ? manualAgent : undefined) },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: { p: { type: 'string' } } } }],
      execute: async () => {
        manualExec += 1;
        return { results: [{ result: { isError: false, content: [{ type: 'text', text: 'manual-ok' }] } }] };
      },
    },
    get: () => undefined,
  }, { port: 0, ephemeralToken: true });
  const manualInfo = await manualRuntime.mcpServer.start();
  t.after(() => manualRuntime.mcpServer.close());
  manualRuntime.exposeSession(manualAgent.id, { alias: 'man', makeDefault: true });

  const manualTagged = await rpcPost(manualInfo.url, manualRuntime.token, {
    jsonrpc: '2.0',
    id: 601,
    method: 'tools/call',
    params: { name: 'read', arguments: { p: 'x', dsh_session: `man~lmcp~${routeA}` } },
  });
  assert.equal(manualTagged.json.result.isError, true);
  assert.equal(manualTagged.json.result.content[0].text.includes(routeA), false);
  assert.equal(manualExec, 0);

  const manualLegacy = await rpcPost(manualInfo.url, manualRuntime.token, {
    jsonrpc: '2.0',
    id: 602,
    method: 'tools/call',
    params: { name: 'read', arguments: { p: 'manual-arg' } },
  });
  assert.equal(manualLegacy.json.result.isError, undefined);
  assert.equal(manualExec, 1);
  assert.match(manualRuntime.buildBridgeState().recentCalls[0].argsSummary, /manual-arg/);
});
