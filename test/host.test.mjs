import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startLocalMcpHost } from '../src/host.mjs';
import {
  normalizeConfig,
  buildFrpcToml,
  loadConfig,
  adminTokenFilePath,
} from '../src/config.mjs';
import { readRuntimeState } from '../src/runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'src', 'cli.mjs');

function runCli(args, envExtra = {}, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], {
      cwd: root,
      timeout,
      windowsHide: true,
      env: { ...process.env, ...envExtra },
    }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

test('config validation rejects non-loopback panel host, port collision, and bad public URL', () => {
  assert.throws(
    () => normalizeConfig({ panel: { host: '0.0.0.0' } }, { strict: true }),
    /回环地址/
  );
  assert.throws(
    () => normalizeConfig({ panel: { port: 9000 }, mcp: { port: 9000 } }, { strict: true }),
    /不能与 MCP 服务端口/
  );
  assert.throws(
    () => normalizeConfig({ publishing: { publicBaseUrl: 'ftp://mcp.example.com' } }, { strict: true }),
    /https:\/\/ 或 http:\/\//
  );

  const ok = normalizeConfig({
    mcp: { port: 8766 },
    publishing: {
      provider: 'external',
      publicBaseUrl: 'https://mcp.example.com/',
      frp: { serverAddr: 'frp.example.com', serverPort: 7000, customDomain: 'mcp.example.com' },
    },
  }, { strict: true });
  assert.equal(ok.publishing.publicBaseUrl, 'https://mcp.example.com');
  const toml = buildFrpcToml(ok);
  assert.match(toml, /serverAddr = "frp\.example\.com"/);
  assert.match(toml, /localPort = 8766/);
  assert.match(toml, /customDomains = \["mcp\.example\.com"\]/);
});

test('Host splits Control Plane and Data Plane, persists config & admin token, and locks FRP OAuth origin', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-host-test-'));
  const ws1 = path.join(base, 'ws1');
  const ws2 = path.join(base, 'ws2');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.writeFileSync(path.join(ws1, 'secret.custom'), 'top-secret', 'utf8');
  fs.writeFileSync(path.join(ws1, 'hello.txt'), 'hello world', 'utf8');
  fs.writeFileSync(path.join(ws2, 'two.txt'), 'workspace two', 'utf8');

  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir: ws1,
    autoStartMcp: false,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0 },
      publishing: {
        provider: 'external',
        publicBaseUrl: 'https://mcp.example.com',
        forcePublicOrigin: true,
      },
    },
    saveOverrides: true,
  });

  const panelUrl = host.panelBaseUrl;
  let token = host.adminToken;
  const api = (method, p, body) => fetch(`${panelUrl}${p}`, {
    method,
    headers: {
      'x-localmcp-admin': token,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  try {
    // 1. Panel-only boot: MCP is stopped, config.json and admin-token.txt are persisted
    assert.equal(fs.existsSync(path.join(stateDir, 'config.json')), true);
    assert.equal(fs.existsSync(adminTokenFilePath(stateDir)), true);
    assert.equal(fs.readFileSync(adminTokenFilePath(stateDir), 'utf8').trim(), token);

    const htmlRes = await fetch(`${panelUrl}/panel`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.match(await htmlRes.text(), /LocalMCP · 管理后台/);

    const jsRes = await fetch(`${panelUrl}/ui/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);

    // Control plane does not serve /mcp
    const mcpOnPanel = await fetch(`${panelUrl}/mcp`);
    assert.equal(mcpOnPanel.status, 404);

    let st = (await (await api('GET', '/api/status')).json()).data;
    assert.equal(st.mcp.running, false);
    assert.equal(st.mcp.state, 'stopped');
    assert.equal(st.config.publishing.publicBaseUrl, 'https://mcp.example.com');

    // 2. Start MCP from the panel API
    const startedRes = await api('POST', '/api/mcp/start', {});
    assert.equal(startedRes.status, 200);
    const started = (await startedRes.json()).data;
    assert.equal(started.mcp.running, true);
    assert.ok(started.mcp.port > 0);
    assert.notEqual(started.mcp.port, host.panelPort);

    const mcpBase = started.mcp.baseUrl;

    // 3. Physical isolation: Data Plane NEVER serves /panel, /api/status, or /ui/app.js
    assert.equal((await fetch(`${mcpBase}/panel`)).status, 404);
    assert.equal((await fetch(`${mcpBase}/api/status`)).status, 404);
    assert.equal((await fetch(`${mcpBase}/ui/app.js`)).status, 404);

    // 4. FRP OAuth Origin lock: even with loopback Host header, discovery locks to https://mcp.example.com
    const discRes = await fetch(`${mcpBase}/.well-known/oauth-protected-resource`);
    assert.equal(discRes.status, 200);
    const disc = await discRes.json();
    assert.equal(disc.resource, 'https://mcp.example.com/mcp');
    assert.deepEqual(disc.authorization_servers, ['https://mcp.example.com']);

    const asRes = await fetch(`${mcpBase}/.well-known/oauth-authorization-server`);
    const asMeta = await asRes.json();
    assert.equal(asMeta.issuer, 'https://mcp.example.com');
    assert.equal(asMeta.authorization_endpoint, 'https://mcp.example.com/oauth/authorize');

    // 5. Hot config updates: disabledTools + extraSensitivePatterns apply immediately without restart
    const hotRes = await api('POST', '/api/config', {
      workspace: {
        disabledTools: ['find_files'],
        extraSensitivePatterns: ['*.custom'],
      },
    });
    assert.equal(hotRes.status, 200);
    const hotData = (await hotRes.json()).data;
    assert.deepEqual(hotData.pendingMcpRestart, []);
    assert.equal(hotData.status.tools.includes('find_files'), false);

    // Reading custom sensitive file is rejected immediately
    const readBlocked = await fetch(`${mcpBase}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.ownerToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'secret.custom' } },
      }),
    });
    const readBlockedJson = await readBlocked.json();
    assert.equal(readBlockedJson.result.isError, true);
    assert.match(readBlockedJson.result.content[0].text, /SENSITIVE_PATH/);

    // 6. Cold config update flags pendingMcpRestart, and restarting MCP keeps panel online
    const coldRes = await api('POST', '/api/config', {
      mcp: { maxSessions: 120 },
    });
    assert.equal(coldRes.status, 200);
    const coldData = (await coldRes.json()).data;
    assert.ok(coldData.pendingMcpRestart.includes('mcp.maxSessions'));

    const restartedRes = await api('POST', '/api/mcp/restart', {});
    assert.equal(restartedRes.status, 200);
    const restarted = (await restartedRes.json()).data;
    assert.equal(restarted.mcp.running, true);
    assert.deepEqual(restarted.status.pendingMcpRestart, []);

    // 7. Register an OAuth client, list it and revoke it individually
    const regRes = await fetch(`${restarted.mcp.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Gemini FRP Test', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/test'] }),
    });
    assert.equal(regRes.status, 201);
    const regClient = await regRes.json();

    let clientsRes = await (await api('GET', '/api/oauth/clients')).json();
    assert.equal(clientsRes.data.clients.length, 1);
    assert.equal(clientsRes.data.clients[0].client_name, 'Gemini FRP Test');

    const revRes = await api('POST', '/api/oauth/revoke-client', { clientId: regClient.client_id });
    assert.equal(revRes.status, 200);
    assert.equal((await revRes.json()).data.found, true);

    clientsRes = await (await api('GET', '/api/oauth/clients')).json();
    assert.equal(clientsRes.data.clients.length, 0);

    // 8. Rotate persistent Admin Token and verify new token works immediately
    const oldToken = token;
    const rotRes = await api('POST', '/api/tokens/rotate-admin', {});
    assert.equal(rotRes.status, 200);
    const rotData = (await rotRes.json()).data;
    assert.notEqual(rotData.adminToken, oldToken);
    assert.equal(fs.readFileSync(adminTokenFilePath(stateDir), 'utf8').trim(), rotData.adminToken);
    // Old token is rejected
    assert.equal((await api('GET', '/api/status')).status, 401);
    token = rotData.adminToken;
    assert.equal((await api('GET', '/api/status')).status, 200);

    // 9. Stop MCP while panel stays alive
    const stopRes = await api('POST', '/api/mcp/stop', {});
    assert.equal(stopRes.status, 200);
    st = (await (await api('GET', '/api/status')).json()).data;
    assert.equal(st.mcp.running, false);
    assert.equal(st.mcp.state, 'stopped');
  } finally {
    await host.close();
  }

  // 10. Rebooting the host reuses both persisted config.json and persisted admin-token.txt
  const second = await startLocalMcpHost({ stateDir, workspaceDir: ws1, autoStartMcp: false });
  try {
    assert.equal(second.adminToken, token);
    const loaded = loadConfig(stateDir);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.publishing.publicBaseUrl, 'https://mcp.example.com');
    assert.deepEqual(loaded.config.workspace.disabledTools, ['find_files']);
  } finally {
    await second.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('CLI defaults to panel-only mode (MCP stopped) and supports localmcp mcp start/stop', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-cli-host-'));
  const ws = path.join(base, 'ws');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });

  const child = spawn(process.execPath, [
    cliPath,
    '--state-dir', stateDir,
    '--panel-port', '0',
    '--port', '0',
    '--workspace', ws,
    '--tunnel', 'none',
    '--save',
  ], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let runtime = null;
    for (let i = 0; i < 60 && !runtime; i++) {
      runtime = readRuntimeState(stateDir);
      if (!runtime) await sleep(100);
    }
    assert.ok(runtime, 'runtime.json should be written by panel-only CLI boot');
    assert.equal(runtime.mcpRunning, false);

    let r = await runCli(['status', '--json', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    let st = JSON.parse(r.stdout);
    assert.equal(st.mcp.running, false);
    assert.equal(st.mcp.state, 'stopped');

    r = await runCli(['mcp', 'start', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /MCP 服务已启动/);

    r = await runCli(['status', '--json', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    st = JSON.parse(r.stdout);
    assert.equal(st.mcp.running, true);
    assert.ok(st.mcp.port > 0);

    r = await runCli(['mcp', 'stop', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /MCP 服务已停止/);

    r = await runCli(['status', '--json', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    st = JSON.parse(r.stdout);
    assert.equal(st.mcp.running, false);
  } finally {
    try { child.kill('SIGTERM'); } catch (_) { /* ignore */ }
    await sleep(400);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch (_) { /* ignore */ }
  }
});
