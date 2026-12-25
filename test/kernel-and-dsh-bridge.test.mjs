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

  // 1. Initialize & verify instructions list both exposed sessions
  const initRes = await rpcPost(mcpUrl, ownerToken, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-web-ai', version: '1.0' } },
  });
  assert.equal(initRes.status, 200);
  assert.match(initRes.json.result.instructions, /alphaapp/);
  assert.match(initRes.json.result.instructions, /gpu-box-beta-service/);

  // 2. tools/list contains session_info + union of tools with injected optional dsh_session param
  const listRes = await rpcPost(mcpUrl, ownerToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = listRes.json.result.tools;
  const infoTool = listed.find((x) => x.name === 'session_info');
  const readTool = listed.find((x) => x.name === 'read');
  const sshTool = listed.find((x) => x.name === 'ssh_only_tool');
  assert.ok(infoTool && infoTool.annotations.readOnlyHint === true);
  assert.ok(readTool && readTool.inputSchema.properties.dsh_session);
  assert.ok(sshTool && /gpu-box-beta-service/.test(sshTool.description));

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
