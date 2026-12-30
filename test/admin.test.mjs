import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceTools } from '../src/tools.mjs';
import { createAdminPanel, isDirectLoopback } from '../src/admin.mjs';
import { createWorkspaceServer } from '../src/server.mjs';
import { fillDshBridge, formatKeyValueLines, parseKeyValueLines } from '../src/ui/kernel-form.js';

let base;
let ws1;
let ws2;
let stateDir;
let tools;
let admin;
let server;
let info;
let localBaseUrl = '';
const ownerToken = 'e'.repeat(48);
const ADMIN_TOKEN = 'A'.repeat(32);

let fakeTunnel;
let reconnectCalls = 0;
let reconnectResult = true;
let revokeCalls = 0;

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-admin-test-'));
  ws1 = path.join(base, 'workspace-one');
  ws2 = path.join(base, 'workspace-two');
  stateDir = path.join(base, 'state');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(ws1, 'README.md'), '# Workspace One\n\nhello admin panel\n', 'utf8');
  fs.writeFileSync(path.join(ws2, 'README2.md'), '# Workspace Two\n\nswitched by admin\n', 'utf8');

  fakeTunnel = {
    enabled: true,
    state: 'connected',
    ok: true,
    provider: 'cloudflared',
    mode: 'quick',
    publicBaseUrl: 'https://demo.trycloudflare.com',
    publicMcpUrl: 'https://demo.trycloudflare.com/mcp',
    protectedResourceUrl: 'https://demo.trycloudflare.com/.well-known/oauth-protected-resource',
    connectedSince: Date.now(),
    lastConnectedAt: Date.now(),
    lastDisconnectAt: null,
    lastError: null,
    consecutiveFailures: 0,
    reconnectCount: 0,
    nextRetryAt: null,
    fallbackFrom: [],
    recentLogs: ['tunnel ready'],
  };

  tools = createWorkspaceTools({ workspaceDir: ws1, mode: 'readonly', stateDir });

  admin = createAdminPanel({
    tools,
    stateDir,
    ownerToken,
    version: '0.1.0-test',
    getLocalBaseUrl: () => localBaseUrl,
    getTunnelStatus: () => fakeTunnel,
    reconnect: () => {
      reconnectCalls += 1;
      if (!reconnectResult) return false;
      fakeTunnel = { ...fakeTunnel, state: 'reconnecting', ok: false, publicBaseUrl: null, publicMcpUrl: null };
      return true;
    },
    revokeAllOAuth: () => {
      revokeCalls += 1;
      return { clients: 2, accessTokens: 3, refreshTokens: 2 };
    },
    adminToken: ADMIN_TOKEN,
    log: () => {},
  });

  server = createWorkspaceServer({
    workspaceDir: ws1,
    stateDir,
    port: 0,
    mode: 'readonly',
    ownerToken,
    tools,
    admin,
  });
  info = await server.start();
  localBaseUrl = info.baseUrl;
});

after(async () => {
  try { await server.close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

function api(pathname, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.token !== null) headers['x-localmcp-admin'] = opts.token || ADMIN_TOKEN;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${info.baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function mcpListTools() {
  const res = await fetch(info.endpointUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const json = await res.json();
  return json.result.tools.map((t) => t.name);
}

test('panel HTML is served only on loopback with strict headers and no embedded admin token', async () => {
  const res = await fetch(`${info.baseUrl}/panel`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/);
  assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const html = await res.text();
  assert.match(html, /LocalMCP/);
  assert.match(html, /src="\/ui\/app\.js"/);
  assert.match(res.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.equal(html.includes(ADMIN_TOKEN), false, 'admin token must not be embedded in HTML');

  const rootRes = await fetch(`${info.baseUrl}/`);
  assert.equal(rootRes.status, 200);
  assert.match(await rootRes.text(), /LocalMCP/);

  const token = admin.adminToken;
  assert.match(admin.buildPanelUrl(info.baseUrl), new RegExp(`^${info.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/panel#token=`));
  assert.ok(token.length >= 32);
});

test('the panel serves its entire module graph with CSP-compatible views', async () => {
  const assets = new Set(['/ui/app.js', '/ui/styles.css']);
  for (const asset of assets) {
    const res = await fetch(`${info.baseUrl}${asset}`);
    assert.equal(res.status, 200, asset);
    assert.match(res.headers.get('content-type'), asset.endsWith('.css') ? /text\/css/ : /javascript/);
    const source = await res.text();
    if (asset.endsWith('.css')) continue;
    assert.doesNotMatch(source, /\bstyle\s*:\s*['"`]/, asset);
    for (const [, relative] of source.matchAll(/\bfrom\s+['"](\.[^'"]+\.js)['"]/g)) {
      assets.add(new URL(relative, res.url).pathname);
    }
  }
  assert.ok(assets.has('/ui/kernel-form.js'));
  assert.ok(assets.has('/ui/mcp-json.js'));
});

test('DSH detection preserves existing credentials on failure or concurrent edits and replaces them together on success', async () => {
  const fields = {
    httpUrlInput: { value: 'https://example.org/mcp' }, httpTokenInput: { value: 'old-token' },
    httpHeadersInput: { value: 'X-Key: old-key' }, httpTimeoutInput: { value: '60000' },
    serverNameInput: { value: 'old-server' },
  };
  const before = structuredClone(fields);
  const valid = { mcpUrl: 'http://127.0.0.1:20123/mcp', port: 20123, token: 'new-token', healthy: true, health: { exposedCount: 2 } };
  const notices = [];
  const detect = (api) => fillDshBridge({ api, toast: (msg, level) => notices.push({ msg, level }) }, fields);
  for (const api of [
    async () => ({ ...valid, token: ' ' }), async () => ({ ...valid, port: 1234 }),
    async () => ({ ...valid, mcpUrl: 'https://example.org/mcp' }), async () => { throw new Error('offline'); },
  ]) {
    assert.equal(await detect(api), false);
    assert.deepEqual(fields, before);
  }
  const pending = detect(async () => valid);
  fields.httpHeadersInput.value = 'X-Key: user-edit';
  assert.equal(await pending, false);
  assert.equal(fields.httpHeadersInput.value, 'X-Key: user-edit');
  assert.equal(fields.httpUrlInput.value, before.httpUrlInput.value);
  assert.equal(await detect(async () => valid), true);
  assert.equal(notices.at(-1).level, 'ok');
  assert.match(notices.at(-1).msg, /2 个会话/);
  assert.equal(fields.httpUrlInput.value, valid.mcpUrl);
  assert.equal(fields.httpTokenInput.value, valid.token);
  assert.equal(fields.httpTimeoutInput.value, '180000');
  assert.deepEqual(parseKeyValueLines(fields.httpHeadersInput.value), {});
  assert.equal(fields.serverNameInput.value, '');
  assert.equal(await detect(async () => ({ ...valid, healthy: false })), true);
  assert.equal(notices.at(-1).level, 'warn');
  assert.doesNotMatch(JSON.stringify(notices), /old-key|old-token|new-token/);
  for (const sep of [':', '=']) {
    const pairs = { A: 'http://host:443', B: 'x=y' };
    assert.deepEqual(parseKeyValueLines(`# comment\n${formatKeyValueLines(pairs, sep)}`, sep), pairs);
  }
});

test('loopback detection rejects proxied, non-loopback and spoofed-Host requests', async () => {
  const mk = (remoteAddress, headers) => ({ socket: { remoteAddress }, headers });
  assert.equal(isDirectLoopback(mk('127.0.0.1', { host: '127.0.0.1:8765' })), true);
  assert.equal(isDirectLoopback(mk('::1', { host: '[::1]:8765' })), true);
  assert.equal(isDirectLoopback(mk('127.0.0.1', { host: 'localhost:8765' })), true);
  assert.equal(isDirectLoopback(mk('::ffff:127.0.0.1', { host: '127.0.0.1:8765' })), true);
  assert.equal(isDirectLoopback(mk('127.0.0.1', { host: 'evil.example' })), false);
  assert.equal(isDirectLoopback(mk('192.168.1.50', { host: '127.0.0.1:8765' })), false);
  assert.equal(isDirectLoopback(mk('127.0.0.1', { host: '127.0.0.1:8765', 'x-forwarded-for': '203.0.113.9' })), false);
  assert.equal(isDirectLoopback(mk('127.0.0.1', { host: '127.0.0.1:8765', 'cf-connecting-ip': '203.0.113.9' })), false);

  // Through-tunnel requests must not see the panel or API even with a valid admin token.
  let res = await fetch(`${info.baseUrl}/panel`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(res.status, 404);
  res = await fetch(`${info.baseUrl}/api/status`, { headers: { 'x-localmcp-admin': ADMIN_TOKEN, 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(res.status, 404);
  res = await fetch(`${info.baseUrl}/api/status`, { headers: { 'x-localmcp-admin': ADMIN_TOKEN, 'x-forwarded-proto': 'https' } });
  assert.equal(res.status, 404);
});

test('admin API requires the local admin token and reports live status', async () => {
  let res = await fetch(`${info.baseUrl}/api/status`);
  assert.equal(res.status, 401);
  let json = await res.json();
  assert.equal(json.error.code, 'ADMIN_TOKEN_REQUIRED');

  res = await fetch(`${info.baseUrl}/api/status`, { headers: { 'x-localmcp-admin': 'wrong-token' } });
  assert.equal(res.status, 401);

  res = await api('/api/status');
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.ok, true);
  const st = json.data;
  assert.equal(st.version, '0.1.0-test');
  assert.equal(st.workspaceRoot, fs.realpathSync(ws1));
  assert.equal(st.defaultWorkspaceRoot, fs.realpathSync(ws1));
  assert.equal(st.ownerToken, ownerToken);
  assert.equal(st.mode, 'readonly');
  assert.equal(st.readOnly, true);
  assert.equal(st.allowWrite, false);
  assert.equal(st.allowShell, false);
  assert.equal(st.sandboxEnabled, true);
  assert.equal(st.sandboxDisabled, false);
  assert.equal(st.sensitiveFilter, true);
  assert.equal(st.allowSensitive, false);
  assert.equal(st.stateDirProtected, true);
  assert.deepEqual(st.tools, ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info']);
  assert.equal(st.localMcpUrl, `${info.baseUrl}/mcp`);
  assert.equal(st.tunnel.publicMcpUrl, 'https://demo.trycloudflare.com/mcp');
  assert.equal(JSON.stringify(json).includes(ADMIN_TOKEN), false, 'status must not leak the admin token');

  // CORS preflight to the admin API is refused.
  res = await fetch(`${info.baseUrl}/api/status`, { method: 'OPTIONS' });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('admin API audit returns newest-first template-free tool records', async () => {
  await tools.execute('list_dir', { path: '.', depth: 1 });
  let res = await api('/api/audit?limit=10');
  assert.equal(res.status, 200);
  let json = await res.json();
  assert.ok(json.data.entries.length >= 1);
  assert.equal(json.data.entries[0].tool, 'list_dir');
  assert.equal(json.data.entries[0].ok, true);
  assert.equal(json.data.entries[0].workspace, fs.realpathSync(ws1));

  res = await api('/api/audit?limit=1');
  json = await res.json();
  assert.equal(json.data.entries.length, 1);

  res = await fetch(`${info.baseUrl}/api/audit?limit=10`);
  assert.equal(res.status, 401);
});

test('POST /api/mode hot-swaps permission modes, enforces origin checks and updates tools/list', async () => {
  assert.deepEqual(await mcpListTools(), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info']);

  // cross-origin and missing-token attempts do nothing
  let res = await fetch(`${info.baseUrl}/api/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-localmcp-admin': ADMIN_TOKEN, origin: 'https://evil.example' },
    body: JSON.stringify({ mode: 'write' }),
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'FORBIDDEN_ORIGIN');
  assert.equal(tools.mode, 'readonly');

  res = await fetch(`${info.baseUrl}/api/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'write' }) });
  assert.equal(res.status, 401);

  res = await api('/api/mode', { method: 'POST', body: { mode: 'write' } });
  assert.equal(res.status, 200);
  let json = await res.json();
  assert.equal(json.data.mode, 'write');
  assert.ok(json.data.tools.includes('write_file'));
  assert.ok(!json.data.tools.includes('run_command'));
  assert.equal(tools.mode, 'write');
  assert.deepEqual(await mcpListTools(), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'workspace_info']);

  res = await api('/api/mode', { method: 'POST', body: { mode: 'full' } });
  json = await res.json();
  assert.equal(json.data.mode, 'full');
  assert.equal(json.data.allowShell, true);
  assert.ok(json.data.tools.includes('run_command'));
  assert.deepEqual(await mcpListTools(), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'run_command', 'read_command_output', 'workspace_info']);
  const run = await tools.execute('run_command', { command: 'echo admin-mode-full' });
  assert.equal(run.result.ok, true);
  assert.match(run.result.stdout, /admin-mode-full/);

  res = await api('/api/mode', { method: 'POST', body: { mode: 'bogus' } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_MODE');
  assert.equal(tools.mode, 'full');

  res = await api('/api/mode', { method: 'POST', body: {}, headers: { origin: info.baseUrl, 'sec-fetch-site': 'cross-site' } });
  assert.equal(res.status, 403);

  res = await api('/api/mode');
  assert.equal(res.status, 405);

  // leave write mode for the workspace test
  res = await api('/api/mode', { method: 'POST', body: { mode: 'write' }, headers: { origin: info.baseUrl } });
  assert.equal(res.status, 200);
  assert.equal(tools.mode, 'write');
});

test('POST /api/workspace hot-swaps the sandbox root, keeps mode and supports restoring the default', async () => {
  assert.equal(tools.mode, 'write');

  let res = await api('/api/workspace', { method: 'POST', body: { workspace: ws2 }, headers: { origin: info.baseUrl } });
  assert.equal(res.status, 200);
  let json = await res.json();
  assert.equal(json.data.workspaceRoot, fs.realpathSync(ws2));
  assert.equal(json.data.previousWorkspaceRoot, fs.realpathSync(ws1));
  assert.equal(json.data.defaultWorkspaceRoot, fs.realpathSync(ws1));
  assert.equal(json.data.mode, 'write');
  assert.ok(json.data.tools.includes('write_file'));

  const read2 = await tools.execute('read_file', { path: 'README2.md' });
  assert.match(read2.result.content, /switched by admin/);
  await assert.rejects(
    () => tools.execute('read_file', { path: path.join(ws1, 'README.md') }),
    (e) => e.code === 'PATH_OUTSIDE_WORKSPACE'
  );

  res = await api('/api/status');
  json = await res.json();
  assert.equal(json.data.workspaceRoot, fs.realpathSync(ws2));
  assert.equal(json.data.defaultWorkspaceRoot, fs.realpathSync(ws1));
  assert.equal(json.data.mode, 'write');

  // Invalid targets are rejected without changing the root.
  res = await api('/api/workspace', { method: 'POST', body: { workspace: path.join(base, 'nope') } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'WORKSPACE_NOT_FOUND');
  assert.equal(tools.root, fs.realpathSync(ws2));

  res = await api('/api/workspace', { method: 'POST', body: { workspace: path.join(ws2, 'README2.md') } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'WORKSPACE_NOT_A_DIRECTORY');

  res = await api('/api/workspace', { method: 'POST', body: { workspace: 'relative/path' } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_WORKSPACE');

  res = await api('/api/workspace', { method: 'POST', body: {} });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_ARGS');

  res = await api('/api/workspace', { method: 'POST', body: { workspace: ws1 }, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(tools.root, fs.realpathSync(ws2));

  res = await api('/api/workspace');
  assert.equal(res.status, 405);

  // restore the initial workspace
  res = await api('/api/workspace', { method: 'POST', body: { workspace: tools.initialRoot } });
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.data.workspaceRoot, fs.realpathSync(ws1));
  assert.equal(json.data.mode, 'write');
  const read1 = await tools.execute('read_file', { path: 'README.md' });
  assert.match(read1.result.content, /hello admin panel/);
});

test('POST /api/tunnel/reconnect triggers reconnect only for authorized same-origin callers', async () => {
  let res = await fetch(`${info.baseUrl}/api/tunnel/reconnect`, { method: 'POST' });
  assert.equal(res.status, 401);

  res = await api('/api/tunnel/reconnect');
  assert.equal(res.status, 405);

  reconnectCalls = 0;
  res = await api('/api/tunnel/reconnect', { method: 'POST', body: {}, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(reconnectCalls, 0);

  res = await api('/api/tunnel/reconnect', { method: 'POST', body: {}, headers: { origin: info.baseUrl } });
  assert.equal(res.status, 202);
  let json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.data.requested, true);
  assert.equal(json.data.tunnel.state, 'reconnecting');
  assert.equal(reconnectCalls, 1);

  // disabled supervisor -> 409
  reconnectResult = false;
  res = await api('/api/tunnel/reconnect', { method: 'POST', body: {} });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, 'TUNNEL_DISABLED');
  reconnectResult = true;
});

test('POST /api/oauth/revoke-all is admin-protected, same-origin, and invokes the OAuth manager', async () => {
  let res = await fetch(`${info.baseUrl}/api/oauth/revoke-all`, { method: 'POST' });
  assert.equal(res.status, 401);

  revokeCalls = 0;
  res = await api('/api/oauth/revoke-all');
  assert.equal(res.status, 405);

  res = await api('/api/oauth/revoke-all', { method: 'POST', body: {}, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(revokeCalls, 0);

  res = await api('/api/oauth/revoke-all', { method: 'POST', body: {}, headers: { origin: info.baseUrl } });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.deepEqual(json.data.revoked, { clients: 2, accessTokens: 3, refreshTokens: 2 });
  assert.equal(revokeCalls, 1);
});

test('POST /api/protection toggles path sandbox and sensitive filter at runtime (admin + same-origin required)', async () => {
  let res = await fetch(`${info.baseUrl}/api/protection`, { method: 'POST' });
  assert.equal(res.status, 401);

  res = await api('/api/protection');
  assert.equal(res.status, 405);

  res = await api('/api/protection', { method: 'POST', body: {}, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(tools.sandboxDisabled, false);

  res = await api('/api/protection', { method: 'POST', body: {} });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_ARGS');

  res = await api('/api/protection', { method: 'POST', body: { sandbox: 'no' } });
  assert.equal(res.status, 400);

  res = await api('/api/protection', { method: 'POST', body: { sandbox: false, sensitiveFilter: false }, headers: { origin: info.baseUrl } });
  assert.equal(res.status, 200);
  let json = await res.json();
  assert.equal(json.data.sandboxEnabled, false);
  assert.equal(json.data.sandboxDisabled, true);
  assert.equal(json.data.sensitiveFilter, false);
  assert.equal(json.data.allowSensitive, true);
  assert.equal(json.data.stateDirProtected, false);
  assert.equal(tools.sandboxDisabled, true);
  assert.equal(tools.allowSensitive, true);

  res = await api('/api/status');
  json = await res.json();
  assert.equal(json.data.sandboxEnabled, false);
  assert.equal(json.data.sensitiveFilter, false);
  assert.equal(json.data.stateDirProtected, false);

  // restore safe defaults
  res = await api('/api/protection', { method: 'POST', body: { sandbox: true, sensitiveFilter: true } });
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.data.sandboxEnabled, true);
  assert.equal(json.data.sensitiveFilter, true);
  assert.equal(json.data.stateDirProtected, true);
  assert.equal(tools.sandboxDisabled, false);
  assert.equal(tools.allowSensitive, false);
});
