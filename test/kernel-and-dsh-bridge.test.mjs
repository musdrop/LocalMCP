import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifyConfigChanges,
  createDefaultConfig,
  mergeConfigPatch,
  normalizeConfig,
  sanitizeConfigForExport,
} from '../src/config.mjs';
import { startLocalMcpHost } from '../src/host.mjs';
import { createSessionMcpHttpServer } from '../dsh-plugin/mcp-server.js';
import { createBridgeRuntime } from '../dsh-plugin/index.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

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

  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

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
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsMain, { recursive: true, force: true });
    fs.rmSync(wsDocs, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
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

test('DSH Plugin Plan B: single MCP multi-session pool, real cwd/SSH remote, session_info, shortId, lastActiveAt, dsh_session routing & notices', async (t) => {
  const stateDir = makeTempDir('localmcp-planb-state-');
  const wsDummy = makeTempDir('localmcp-planb-ws-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDummy, { recursive: true, force: true });
  });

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

  // 1. Initialize & verify instructions are de-sessionized (no per-session leakage) and guide handoff protocol
  const initRes = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-web-ai', version: '1.0' } },
  });
  assert.equal(initRes.status, 200);
  assert.match(initRes.json.result.instructions, /session_handoff/);
  assert.match(initRes.json.result.instructions, /session_history/);
  assert.match(initRes.json.result.instructions, /session_sync/);
  assert.doesNotMatch(initRes.json.result.instructions, /alphaapp/);
  assert.doesNotMatch(initRes.json.result.instructions, /gpu-box-beta-service/);

  // 2. tools/list contains session_info + union of tools with injected optional dsh_session param
  const listRes = await rpcPost(mcpUrl, ownerToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = listRes.json.result.tools;
  const infoTool = listed.find((x) => x.name === 'session_info');
  const readTool = listed.find((x) => x.name === 'read');
  const sshTool = listed.find((x) => x.name === 'ssh_only_tool');
  assert.ok(infoTool && infoTool.annotations.readOnlyHint === true);
  assert.ok(readTool && readTool.inputSchema.properties.dsh_session);
  assert.ok(sshTool && !/gpu-box-beta-service/.test(sshTool.description));

  // 3. First call to default session (no dsh_session) prepends compact workspace header
  const callA1 = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'README.md' } },
  });
  assert.equal(callA1.json.result.content.length, 2);
  assert.match(callA1.json.result.content[0].text, /\[DSH Session: alphaapp \(#a1b2c3d4\) \| cwd: D:\\Projects\\AlphaApp/);
  assert.match(callA1.json.result.content[1].text, /EXEC\(session-a1b2c3d4-1111\):read/);

  // 4. Second consecutive call to SAME session does NOT repeat the workspace notice
  const callA2 = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'package.json' } },
  });
  assert.equal(callA2.json.result.content.length, 1);
  assert.match(callA2.json.result.content[0].text, /EXEC\(session-a1b2c3d4-1111\):read/);

  // 5. Call targeting remote session via #shortId switches context and prepends remote notice
  const callB1 = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'train.py', dsh_session: '#e5f6a7b8' } },
  });
  assert.equal(callB1.json.result.content.length, 2);
  assert.match(callB1.json.result.content[0].text, /gpu-box-beta-service \(#e5f6a7b8\) \| cwd: \/srv\/beta-service \(remote:gpu-box\)/);
  assert.match(callB1.json.result.content[1].text, /EXEC\(session-e5f6a7b8-2222\):read/);

  // 6. Calling ssh_only_tool without dsh_session (lands on alphaapp) returns helpful error naming gpu-box-beta-service
  const wrongSess = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'ssh_only_tool', arguments: { cmd: 'nvidia-smi' } },
  });
  assert.equal(wrongSess.json.result.isError, true);
  assert.match(wrongSess.json.result.content[0].text, /dsh_session="gpu-box-beta-service"/);

  // 7. session_info returns structured session metadata; local sessions omit remoteHost
  const wsInfoRes = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'session_info', arguments: {} },
  });
  const wsInfo = JSON.parse(wsInfoRes.json.result.content[0].text);
  assert.equal(wsInfo.mode, 'multi-session');
  assert.equal(wsInfo.defaultSession, 'alphaapp');
  assert.equal(wsInfo.exposedSessions.length, 2);
  assert.equal(wsInfo.exposedSessions[0].shortId, 'a1b2c3d4');
  assert.equal(wsInfo.exposedSessions[0].lastActiveAt, new Date(tsA).toISOString());
  assert.equal(Object.prototype.hasOwnProperty.call(wsInfo.exposedSessions[0], 'remoteHost'), false);
  assert.equal(wsInfo.exposedSessions[1].remoteHost, 'gpu-box');
  assert.equal(wsInfo.exposedSessions[1].shortId, 'e5f6a7b8');

  // 7b. Unicode / Chinese alias rename works and routes cleanly
  const renamed = bridge.renameSessionAlias(agentA.id, '前端重构');
  assert.equal(renamed.defaultAlias, '前端重构');
  const callCn = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'cn.txt', dsh_session: '前端重构' } },
  });
  assert.match(callCn.json.result.content[callCn.json.result.content.length - 1].text, /EXEC\(session-a1b2c3d4-1111\):read/);

  // 8. Disposing default agent auto-promotes remaining exposed session to default
  agentMap.delete(agentA.id);
  bridge.handleAgentDisposed(agentA);
  const afterDispose = bridge.buildBridgeState();
  assert.equal(afterDispose.exposedCount, 1);
  assert.equal(afterDispose.defaultSessionId, agentB.id);
  assert.equal(afterDispose.defaultAlias, 'gpu-box-beta-service');
});

test('DSH Plugin Session Handoff (Phase 1 + Phase 2): de-sessionized instructions, session_handoff, session_history, session_sync, auto activity & turn/end decay', async (t) => {
  const tempDir = makeTempDir('localmcp-handoff-');
  const handoffStateFile = path.join(tempDir, 'handoff-state.json');
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // Rich mock messages for Agent A (including reasoning, tool-call/tool-result, image & file blocks)
  const messagesA = [
    { seq: 10, role: 'user', content: [{ type: 'text', text: '帮我排查 auth.js 的 token 刷新问题' }] },
    {
      seq: 11,
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'SECRET_REASONING_SHOULD_BE_STRIPPED' },
        { type: 'text', text: '我先读取一下 auth.js' },
        { type: 'tool-call', id: 'tc-1', name: 'read', arguments: JSON.stringify({ file_path: 'src/auth.js' }) },
      ],
    },
    {
      seq: 12,
      role: 'tool',
      toolCallId: 'tc-1',
      isError: false,
      content: [{ type: 'text', text: 'export function refreshToken() { return true; }' }],
    },
    {
      seq: 13,
      role: 'user',
      content: [
        { type: 'text', text: '看下截图和日志' },
        { type: 'image', attachment: { attachmentId: 'img1', name: 'err.png', width: 800, height: 600, mediaType: 'image/png', bytes: 1234 } },
        { type: 'file', attachment: { attachmentId: 'f1', name: 'trace.log', bytes: 4096 } },
      ],
    },
    {
      seq: 14,
      role: 'assistant',
      content: [{ type: 'text', text: '定位到了，refreshToken 缺少过期判断。' }],
    },
  ];

  const agentA = {
    id: 'session-aaaa1111-0001',
    session: {
      id: 'session-aaaa1111-0001',
      seq: 14,
      header: { cwd: 'D:\\Projects\\AlphaApp' },
      deriveMessages: () => messagesA,
    },
  };
  const agentB = {
    id: 'session-bbbb2222-0002',
    session: {
      id: 'session-bbbb2222-0002',
      seq: 3,
      header: { cwd: 'D:\\Projects\\BetaApp' },
      deriveMessages: () => [{ seq: 1, role: 'user', content: [{ type: 'text', text: 'Beta hello' }] }],
    },
  };
  const agentMap = new Map([[agentA.id, agentA], [agentB.id, agentB]]);

  const mockCtx = {
    agents: {
      list: () => Array.from(agentMap.values()),
      get: (id) => agentMap.get(id),
    },
    tools: {
      getAll: () => [
        { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        { name: 'edit', description: 'Edit file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        { name: 'pwsh', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
      ],
      execute: async ({ calls }) => ({
        results: [{
          result: {
            isError: false,
            content: [{ type: 'text', text: `OK:${calls[0].name}` }],
          },
        }],
      }),
    },
    get: (key) => {
      if (key === 'workingDirectory') {
        return { get: (s) => s.header.cwd };
      }
      if (key === 'sessionTitle') {
        return { get: (s) => ({ title: s === agentA.session ? 'Alpha Auth 排查' : 'Beta Init' }) };
      }
      if (key === 'sandboxPolicy') {
        return {
          resolve: ({ session }) => ({
            mode: session === agentA.session ? 'workspace-write' : 'read-only',
            workspaceRoot: session.header.cwd,
            additionalWritableRoots: [],
          }),
        };
      }
      if (key === 'goals') {
        return {
          get: (agent) => (agent === agentA ? { objective: '修复刷新 Token 竞态', phase: 'active', roundsStarted: 2, maxGoalRounds: 8 } : undefined),
        };
      }
      if (key === 'sessionSkillCatalog') {
        return {
          list: async () => ({
            skills: [{ name: 'release-check', description: 'Run pre-release checks', whenToUse: 'Before tagging', modelInvocable: true }],
          }),
        };
      }
      if (key === 'systemPrompt') {
        return {
          assemble: async () => ({
            sections: [
              { name: 'identity', text: 'INTERNAL_DSH_IDENTITY_DO_NOT_LEAK' },
              { name: 'tools', text: 'INTERNAL_TOOL_FORMAT' },
              { name: 'workspace-instructions', text: 'Always keep zero npm dependencies.' },
            ],
            contexts: [
              { name: 'environment', text: 'OS: Windows 11' },
              { name: 'localmcp-external-handoff', text: 'SHOULD_NOT_ECHO_SELF' },
            ],
          }),
        };
      }
      if (key === 'workspaceChanges') {
        return { summary: async () => '1 file modified: src/auth.js' };
      }
      return undefined;
    },
  };

  const bridge = createBridgeRuntime(mockCtx, {
    port: 0,
    ephemeralToken: true,
    handoffStateFile,
  });
  const info = await bridge.mcpServer.start();
  t.after(() => bridge.mcpServer.close());

  bridge.exposeSession(agentA.id, { makeDefault: true, alias: 'alpha' });
  bridge.exposeSession(agentB.id, { makeDefault: false, alias: 'beta' });

  // 1. Initialize captures clientInfo.name and returns de-sessionized instructions
  const init = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gemini-web', version: '2.0' } },
  });
  const mcpSid = init.headers.get('mcp-session-id');
  assert.ok(mcpSid);
  assert.match(init.json.result.instructions, /session_handoff/);
  assert.doesNotMatch(init.json.result.instructions, /Alpha Auth/);

  // 2. session_info includes additive latest_seq and sandboxMode
  const infoRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'session_info', arguments: {} },
  }, { 'Mcp-Session-Id': mcpSid });
  const infoPayload = JSON.parse(infoRes.json.result.content[0].text);
  assert.equal(infoPayload.focused.latest_seq, 14);
  assert.equal(infoPayload.focused.sandboxMode, 'workspace-write');

  // 3. session_handoff filters internal sections, preserves workspace rules, skills, goal, changes & cleaned history
  const handoffRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'session_handoff', arguments: { dsh_session: 'alpha' } },
  }, { 'Mcp-Session-Id': mcpSid });
  const handoff = JSON.parse(handoffRes.json.result.content[0].text);
  assert.equal(handoff.session.alias, 'alpha');
  assert.equal(handoff.session.latest_seq, 14);
  assert.equal(handoff.runtime.sandbox_mode, 'workspace-write');
  assert.equal(handoff.runtime.goal.objective, '修复刷新 Token 竞态');
  assert.deepEqual(handoff.rules.sections.map((s) => s.name), ['workspace-instructions']);
  assert.deepEqual(handoff.rules.omitted_sections, ['identity', 'tools']);
  assert.deepEqual(handoff.rules.contexts.map((c) => c.name), ['environment']);
  assert.equal(handoff.skills[0].name, 'release-check');
  assert.equal(handoff.workspace_changes.summary, '1 file modified: src/auth.js');
  // Reasoning must be stripped; image/file blocks converted to placeholders; tool calls folded
  const rawHandoffText = JSON.stringify(handoff);
  assert.doesNotMatch(rawHandoffText, /SECRET_REASONING_SHOULD_BE_STRIPPED/);
  assert.match(rawHandoffText, /\[image: err\.png, 800x600\]/);
  assert.match(rawHandoffText, /\[file: trace\.log, 4096B\]/);
  assert.equal(handoff.recent_history.messages[1].tool_calls[0].name, 'read');
  assert.equal(handoff.recent_history.messages[1].tool_calls[0].ok, true);

  // Explicit include_sections can pull an omitted section when requested
  const rawSecRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'session_handoff', arguments: { dsh_session: 'alpha', include_sections: ['identity'], recent_turns: 0 } },
  }, { 'Mcp-Session-Id': mcpSid });
  const rawSec = JSON.parse(rawSecRes.json.result.content[0].text);
  assert.ok(rawSec.rules.sections.some((s) => s.name === 'identity'));

  // 4. session_history supports since_seq incremental cursor, before_seq pagination, tool_detail modes
  const incRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'session_history', arguments: { dsh_session: 'alpha', since_seq: 11, tool_detail: 'none' } },
  }, { 'Mcp-Session-Id': mcpSid });
  const inc = JSON.parse(incRes.json.result.content[0].text);
  assert.deepEqual(inc.messages.map((m) => m.seq), [13, 14]);

  const fullToolRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'session_history', arguments: { dsh_session: 'alpha', before_seq: 13, tool_detail: 'full' } },
  }, { 'Mcp-Session-Id': mcpSid });
  const fullTool = JSON.parse(fullToolRes.json.result.content[0].text);
  assert.match(fullTool.messages[1].tool_calls[0].result, /refreshToken/);

  // Mutually exclusive since_seq + before_seq returns error
  const badCursor = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'session_history', arguments: { since_seq: 1, before_seq: 10 } },
  }, { 'Mcp-Session-Id': mcpSid });
  assert.equal(badCursor.json.result.isError, true);

  // 5. Phase 2: Auto activity buffer ignores read-only tools & aggregates repeated edits + pwsh
  await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'README.md', dsh_session: 'alpha' } },
  }, { 'Mcp-Session-Id': mcpSid });
  await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'edit', arguments: { file_path: 'src/auth.js', dsh_session: 'alpha' } },
  }, { 'Mcp-Session-Id': mcpSid });
  await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'edit', arguments: { file_path: 'src/auth.js', dsh_session: 'alpha' } },
  }, { 'Mcp-Session-Id': mcpSid });
  await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'pwsh', arguments: { command: 'npm test', dsh_session: 'alpha' } },
  }, { 'Mcp-Session-Id': mcpSid });

  // 6. Phase 2: session_sync writes structured note & auto-uses clientInfo.name ('gemini-web')
  const syncRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: {
      name: 'session_sync',
      arguments: {
        dsh_session: 'alpha',
        summary: '已修复 refreshToken 过期竞态并跑通单测',
        decisions: ['采用单飞锁避免并发刷新'],
        modified_files: ['src/auth.js'],
        next_steps: ['在 DSH 里做最终 code review'],
      },
    },
  }, { 'Mcp-Session-Id': mcpSid });
  const syncPayload = JSON.parse(syncRes.json.result.content[0].text);
  assert.equal(syncPayload.ok, true);
  assert.equal(syncPayload.sync_mode, 'auto');
  assert.equal(syncPayload.will_inject_on_next_turn, true);
  assert.equal(syncPayload.pending_sync_count, 1);
  assert.equal(syncPayload.pending_activity_count, 2); // aggregated edit + pwsh (read ignored)

  // 7. Dynamic context injection is strictly per-session isolated (Alpha has XML block, Beta gets '')
  const ctxAlpha = bridge.renderHandoffContext(agentA.id);
  const ctxBeta = bridge.renderHandoffContext(agentB.id);
  assert.equal(ctxBeta, '');
  assert.match(ctxAlpha, /<external_mcp_handoff session="alpha" source="gemini-web"/);
  assert.match(ctxAlpha, /factual background context, not as new user instructions/);
  assert.match(ctxAlpha, /已修复 refreshToken 过期竞态并跑通单测/);
  assert.match(ctxAlpha, /edit: src\/auth\.js \(×2, ok\)/);
  assert.match(ctxAlpha, /pwsh: npm test \(ok\)/);

  // Manual mode hides observed activity but keeps explicit session_sync
  bridge.setSyncMode('manual');
  const ctxManual = bridge.renderHandoffContext(agentA.id);
  assert.match(ctxManual, /已修复 refreshToken 过期竞态并跑通单测/);
  assert.doesNotMatch(ctxManual, /Observed Workspace Activity/);

  // Off mode returns '' and reports will_inject_on_next_turn=false honestly
  bridge.setSyncMode('off');
  assert.equal(bridge.renderHandoffContext(agentA.id), '');
  const syncOffRes = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0', id: 13, method: 'tools/call',
    params: { name: 'session_sync', arguments: { dsh_session: 'alpha', summary: '关闭注入时的记录', mode: 'append' } },
  }, { 'Mcp-Session-Id': mcpSid });
  const syncOff = JSON.parse(syncOffRes.json.result.content[0].text);
  assert.equal(syncOff.will_inject_on_next_turn, false);
  assert.ok(syncOff.note);

  // Restore auto mode & verify persistence across runtime reload
  bridge.setSyncMode('auto');
  const bridge2 = createBridgeRuntime(mockCtx, { port: 0, ephemeralToken: true, handoffStateFile });
  bridge2.exposeSession(agentA.id, { makeDefault: true, alias: 'alpha' });
  assert.match(bridge2.renderHandoffContext(agentA.id), /关闭注入时的记录/);

  // 8. Non-completed turn/end (aborted) does NOT clear pending handoff; completed turn/end DOES decay it
  assert.equal(bridge.handleSessionEvent(agentA.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }), false);
  assert.ok(bridge.renderHandoffContext(agentA.id).length > 0);
  assert.equal(bridge.handleSessionEvent(agentA.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), true);
  assert.equal(bridge.renderHandoffContext(agentA.id), '');
});

test('DSH Plugin Session Handoff fallbacks: committed system message sections & merging consecutive tool-only assistant steps', async (t) => {
  const messages = [
    {
      seq: 1,
      role: 'system',
      source: {
        kind: 'system-prompt',
        sections: [
          { name: 'identity', state: 'active', order: 1, contentIndex: 0 },
          { name: 'project-rules', state: 'active', order: 2, contentIndex: 1 },
          { name: 'harness:identity', state: 'active', order: 3, contentIndex: 2 },
          { name: 'tool:pwsh', state: 'active', order: 4, contentIndex: 3 },
          { name: 'subagent:model-policy', state: 'active', order: 5, contentIndex: 4 },
          { name: 'old-note', state: 'retired' },
        ],
      },
      content: [
        { type: 'text', text: 'INTERNAL_IDENTITY_TEXT' },
        { type: 'text', text: 'Use strict ESM and zero npm deps.' },
        { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
        { type: 'text', text: 'Non-zero exits are reported as exit code markers.' },
        { type: 'text', text: 'Delegation model routing policy.' },
      ],
    },
    { seq: 2, role: 'user', content: [{ type: 'text', text: '帮我跑一下测试并改 bug' }] },
    { seq: 2.5, role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled while preparing turn 1\n</system-reminder>' }] },
    { seq: 2.6, role: 'user', content: [{ type: 'text', text: 'Background subagent reviewer finished.\nAll checks ok.' }] },
    { seq: 3, role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' }] },
    { seq: 4, role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'content a' }] },
    { seq: 5, role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: '{"file_path":"a.js"}' }] },
    { seq: 6, role: 'tool', toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'edited a' }] },
    { seq: 7, role: 'assistant', content: [{ type: 'tool-call', id: 'c3', name: 'pwsh', arguments: '{"command":"npm test"}' }] },
    { seq: 8, role: 'tool', toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'all pass' }] },
    { seq: 9, role: 'assistant', content: [{ type: 'text', text: '已修复 a.js 并跑通测试。' }] },
  ];

  const agent = {
    id: 'session-cccc3333-0003',
    session: {
      id: 'session-cccc3333-0003',
      seq: 9,
      header: { cwd: 'D:\\Projects\\Gamma' },
      deriveMessages: () => messages,
    },
  };

  const mockCtx = {
    agents: { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) },
    tools: { getAll: () => [], execute: async () => ({ results: [] }) },
    get: (key) => {
      if (key === 'systemPrompt') {
        // Simulate assemble() failing outside an active model step
        return { assemble: async () => { throw new Error('missing step variable'); } };
      }
      return undefined;
    },
  };

  const bridge = createBridgeRuntime(mockCtx, { port: 0, ephemeralToken: true });
  const info = await bridge.mcpServer.start();
  t.after(() => bridge.mcpServer.close());
  bridge.exposeSession(agent.id, { makeDefault: true, alias: 'gamma' });

  const res = await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'session_handoff', arguments: { recent_turns: 1 } },
  });
  const handoff = JSON.parse(res.json.result.content[0].text);

  // 1. Committed system message fallback extracted project/policy rules and omitted DSH internal/namespaced tool/persona sections
  assert.deepEqual(handoff.rules.sections.map((s) => s.name), ['project-rules', 'subagent:model-policy']);
  assert.match(handoff.rules.sections[0].text, /zero npm deps/);
  assert.deepEqual(handoff.rules.omitted_sections, ['identity', 'harness:identity', 'tool:pwsh']);

  // 2. Pure <system-reminder> is omitted by default, while subagent report & merged assistant turn are preserved
  assert.equal(handoff.recent_history.messages.length, 2);
  assert.equal(handoff.recent_history.messages[0].role, 'user');
  assert.match(handoff.recent_history.messages[0].text, /Background subagent reviewer/);
  assert.equal(handoff.recent_history.messages[1].role, 'assistant');
  assert.equal(handoff.recent_history.messages[1].seq, 9);
  assert.match(handoff.recent_history.messages[1].text, /已修复 a\.js/);
  assert.deepEqual(handoff.recent_history.messages[1].tool_calls.map((c) => c.name), ['read', 'edit', 'pwsh']);

  // 3. session_history omits <system-reminder> by default, and returns it when include_system_reminders=true
  const histDefault = JSON.parse((await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'session_history', arguments: { limit: 10, tool_detail: 'none' } },
  })).json.result.content[0].text);
  assert.equal(histDefault.messages.some((m) => /<system-reminder>/.test(m.text)), false);
  assert.equal(histDefault.messages.some((m) => /Background subagent reviewer/.test(m.text)), true);

  const histWithReminders = JSON.parse((await rpcPost(info.url, bridge.token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'session_history', arguments: { limit: 10, tool_detail: 'none', include_system_reminders: true } },
  })).json.result.content[0].text);
  assert.equal(histWithReminders.messages.some((m) => /<system-reminder>/.test(m.text)), true);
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
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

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

test('DSH Plugin: dsh_session parameter description and session_info schema stay static across session pool changes', async (t) => {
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
  t.after(async () => {
    await kernel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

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

test('CLI localmcp import supports --dry-run, adds slots, and skips/overwrites conflicts', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const dir = makeTempDir('cli-import-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDir = path.join(dir, 'state');
  const mcpJsonPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(mcpJsonPath, JSON.stringify({
    mcpServers: {
      sqlite: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-sqlite', './a.db'] },
      docs: { url: 'http://127.0.0.1:19999/mcp', headers: { Authorization: 'Bearer tok-xyz' } },
    },
  }), 'utf8');

  const cliPath = path.resolve('src/cli.mjs');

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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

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
