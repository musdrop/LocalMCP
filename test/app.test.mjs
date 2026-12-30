import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startLocalMcp, resolveMode, VERSION } from '../src/app.mjs';
import { QUICK_URL_RE, SSH_URL_RE, normalizePublicUrl } from '../src/tunnel.mjs';
import { getRequestOrigin } from '../src/oauth.mjs';

test('resolveMode maps flags to permission modes', () => {
  assert.equal(resolveMode({}), 'readonly');
  assert.equal(resolveMode({ allowWrite: true }), 'write');
  assert.equal(resolveMode({ allowShell: true }), 'full');
  assert.equal(resolveMode({ allowWrite: true, allowShell: true }), 'full');
  assert.equal(resolveMode({ mode: 'write', allowShell: true }), 'write');
  assert.equal(resolveMode({ mode: 'full' }), 'full');
  assert.throws(() => resolveMode({ mode: 'everything' }), /Invalid mode/);
});

test('cloudflared quick-tunnel URL extraction and URL normalization', () => {
  const log = 'INF |  https://random-words-1234.trycloudflare.com  |';
  const m = log.match(QUICK_URL_RE);
  assert.ok(m);
  assert.equal(m[0], 'https://random-words-1234.trycloudflare.com');
  assert.equal(QUICK_URL_RE.test('https://example.com'), false);
  assert.equal(log.match(SSH_URL_RE), null);
  assert.equal('https://c1bfbd96b415d2.app.lhr.life tunneled'.match(SSH_URL_RE)[0], 'https://c1bfbd96b415d2.app.lhr.life');
  // The SSH banner advertises the account portal; it must never be mistaken for the tunnel URL.
  assert.equal('Get your own domain at https://admin.localhost.run'.match(SSH_URL_RE), null);
  assert.equal(normalizePublicUrl('https://mcp.example.com/'), 'https://mcp.example.com');
  assert.equal(normalizePublicUrl('ftp://nope.example.com'), '');
});

test('request origin is https for public tunnel hosts and http for loopback', () => {
  assert.equal(getRequestOrigin({ headers: { host: '127.0.0.1:8765' } }), 'http://127.0.0.1:8765');
  assert.equal(getRequestOrigin({ headers: { host: 'abc.app.lhr.life' } }), 'https://abc.app.lhr.life');
  assert.equal(getRequestOrigin({ headers: { host: 'abc.trycloudflare.com', 'x-forwarded-proto': 'https' } }), 'https://abc.trycloudflare.com');
  assert.equal(getRequestOrigin({ headers: { 'x-forwarded-host': 'mcp.example.com', 'x-forwarded-proto': 'https' } }), 'https://mcp.example.com');
});

test('startLocalMcp boots without a tunnel, persists the Owner Token and closes cleanly', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-app-test-'));
  const ws = path.join(base, 'workspace');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });

  const first = await startLocalMcp({
    workspaceDir: ws,
    stateDir,
    port: 0,
    mode: 'readonly',
    tunnel: 'none',
  });
  try {
    assert.equal(VERSION, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    assert.ok(first.info.port > 0);
    assert.equal(first.info.mode, 'readonly');
    assert.equal(first.tunnel.skipped, true);
    assert.match(first.info.ownerToken, /^[a-f0-9]{48}$/);
    assert.equal(fs.readFileSync(path.join(stateDir, 'owner-token.txt'), 'utf8').trim(), first.info.ownerToken);

    // local admin panel URL carries the per-process admin token only in the fragment
    assert.ok(first.info.dashboardUrl.startsWith(`${first.info.baseUrl}/panel#token=`));
    const adminToken = new URL(first.info.dashboardUrl).hash.replace(/^#token=/, '');
    assert.ok(adminToken.length >= 32);
    assert.equal(first.info.dashboardUrl.includes(adminToken), true);
    const panelRes = await fetch(first.info.dashboardUrl);
    assert.equal(panelRes.status, 200);
    assert.match(await panelRes.text(), /LocalMCP/);

    const statusRes = await fetch(`${first.info.baseUrl}/api/status`, { headers: { 'x-localmcp-admin': adminToken } });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.data.ownerToken, first.info.ownerToken);
    assert.equal(statusJson.data.mode, 'readonly');
    assert.equal(statusJson.data.tunnel.enabled, false);
    assert.equal(statusJson.data.tunnel.state, 'disabled');

    const noTunnelReconnect = await fetch(`${first.info.baseUrl}/api/tunnel/reconnect`, {
      method: 'POST',
      headers: { 'x-localmcp-admin': adminToken, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(noTunnelReconnect.status, 409);
    assert.equal((await noTunnelReconnect.json()).error.code, 'TUNNEL_DISABLED');

    const res = await fetch(first.info.healthUrl);
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.equal(health.mode, 'readonly');
    assert.deepEqual(health.tools, ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info']);

    // unauthenticated MCP call is rejected
    const unauth = await fetch(first.info.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauth.status, 401);
  } finally {
    await first.close();
  }

  // after close the port is no longer served
  await assert.rejects(() => fetch(first.info.healthUrl));

  // a second instance reuses the persisted Owner Token
  const second = await startLocalMcp({
    workspaceDir: ws,
    stateDir,
    port: 0,
    mode: 'readonly',
    tunnel: 'none',
  });
  try {
    assert.equal(second.info.ownerToken, first.info.ownerToken);
  } finally {
    await second.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
