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
