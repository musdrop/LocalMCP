// Manual smoke test for a REAL Cloudflare Quick Tunnel (not part of `npm test`).
// Usage: node test/manual-tunnel-smoke.mjs
// It starts LocalMCP in readonly mode on an ephemeral port, creates an automatic
// tunnel (Cloudflare Quick, falling back to localhost.run SSH), checks the public
// endpoints, and closes everything again.

import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { startLocalMcp } from '../src/app.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceDir = path.join(root, 'src');
const stateDir = path.join(root, '.localmcp');

const result = await startLocalMcp({
  workspaceDir,
  stateDir,
  port: 0,
  mode: 'readonly',
  tunnel: 'auto',
  autoDownload: true,
  log: (...a) => console.log('[tunnel]', ...a),
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 60000, intervalMs = 300) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await fn()) return true; } catch (_) { /* retry */ }
    await sleep(intervalMs);
  }
  return false;
}

let failed = false;
try {
  console.log('\n--- startup result ---');
  console.log(JSON.stringify({ info: { ...result.info, ownerToken: '(redacted)' }, tunnel: result.tunnel }, null, 2));

  if (!result.tunnel.ok) {
    console.error('TUNNEL FAILED');
    failed = true;
  } else {
    const healthRes = await fetch(`${result.tunnel.publicBaseUrl}/health`);
    const health = await healthRes.json();
    console.log('public /health:', healthRes.status, JSON.stringify(health));
    if (healthRes.status !== 200 || health.ok !== true || health.workspaceRoot !== undefined) failed = true;

    const mcpRes = await fetch(result.tunnel.publicMcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    console.log('public POST /mcp without token:', mcpRes.status, 'WWW-Authenticate:', mcpRes.headers.get('www-authenticate'));
    if (mcpRes.status !== 401) failed = true;

    const authRes = await fetch(result.tunnel.publicMcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${result.info.ownerToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const authJson = await authRes.json();
    console.log('public POST /mcp with token:', authRes.status, 'tools:', (authJson.result?.tools || []).map((t) => t.name).join(', '));
    if (authRes.status !== 200 || !authJson.result?.tools?.length) failed = true;

    const discoRes = await fetch(`${result.tunnel.publicBaseUrl}/.well-known/oauth-protected-resource`);
    const disco = await discoRes.json();
    console.log('public OAuth discovery:', discoRes.status, JSON.stringify(disco));
    if (disco.resource !== `${result.tunnel.publicBaseUrl}/mcp`) failed = true;

    // Full OAuth authorization-code + PKCE flow THROUGH the public tunnel.
    const publicBase = result.tunnel.publicBaseUrl;
    const redirectUri = 'http://127.0.0.1:65530/callback';
    const regRes = await fetch(`${publicBase}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'LocalMCP smoke client', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    });
    const client = await regRes.json();
    console.log('public DCR:', regRes.status, client.client_id);
    if (regRes.status !== 201 || !client.client_id) failed = true;

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authorizeUrl = new URL(`${publicBase}/oauth/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', client.client_id);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('state', 'smoke-state');
    authorizeUrl.searchParams.set('scope', 'mcp:tools');
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');

    const pageRes = await fetch(authorizeUrl);
    const html = await pageRes.text();
    const nonce = (html.match(/name="nonce" value="([^"]+)"/) || [])[1];
    console.log('public consent page:', pageRes.status, 'nonce found:', Boolean(nonce));
    if (pageRes.status !== 200 || !nonce) failed = true;

    const form = new URLSearchParams({
      nonce: nonce || '',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      state: 'smoke-state',
      scope: 'mcp:tools',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      owner_token: result.info.ownerToken,
      decision: 'approve',
    });
    const approveRes = await fetch(`${publicBase}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: publicBase },
      body: form,
    });
    const location = approveRes.headers.get('location') || '';
    let code = null;
    try { code = location ? new URL(location).searchParams.get('code') : null; } catch (_) { code = null; }
    console.log('public consent approve:', approveRes.status, 'code:', Boolean(code));
    if (approveRes.status !== 302 || !code) {
      console.log('approve location:', location || '(none)');
      console.log('approve x-forwarded-proto/server response headers:', JSON.stringify(Object.fromEntries(approveRes.headers.entries())));
      console.log('approve body:', (await approveRes.text()).slice(0, 500));
      failed = true;
    }

    const tokenRes = await fetch(`${publicBase}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: code || '', redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier }),
    });
    const tokenJson = await tokenRes.json();
    console.log('public token exchange:', tokenRes.status, 'got access token:', Boolean(tokenJson.access_token));
    if (tokenRes.status !== 200 || !tokenJson.access_token) failed = true;

    if (tokenJson.access_token) {
      const callRes = await fetch(result.tunnel.publicMcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenJson.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'server.mjs', startLine: 1, endLine: 2 } } }),
      });
      const callJson = await callRes.json();
      const payload = JSON.parse(callJson.result?.content?.[0]?.text || '{}');
      console.log('public tools/call read_file with OAuth token:', callRes.status, 'ok:', payload.ok, 'path:', payload.path);
      if (callRes.status !== 200 || payload.ok !== true) failed = true;
    }

    // ---- Local admin panel: status + manual reconnect over the real supervisor ----
    const adminToken = new URL(result.info.dashboardUrl).hash.replace(/^#token=/, '');
    const panelRes = await fetch(result.info.dashboardUrl);
    const panelHtml = await panelRes.text();
    console.log('local admin panel:', panelRes.status, 'html has console:', panelHtml.includes('工作区隧道控制台'), 'html leaks admin token:', panelHtml.includes(adminToken));
    if (panelRes.status !== 200 || !panelHtml.includes('工作区隧道控制台')) failed = true;

    const adminStatusRes = await fetch(`${result.info.baseUrl}/api/status`, { headers: { 'x-localmcp-admin': adminToken } });
    const adminStatus = await adminStatusRes.json();
    console.log('admin /api/status:', adminStatusRes.status, 'mode:', adminStatus.data?.mode, 'tunnel.state:', adminStatus.data?.tunnel?.state, 'provider:', adminStatus.data?.tunnel?.provider);
    if (adminStatusRes.status !== 200 || adminStatus.data?.tunnel?.state !== 'connected') failed = true;

    const beforeReconnect = result.supervisor.getStatus();
    const recRes = await fetch(`${result.info.baseUrl}/api/tunnel/reconnect`, {
      method: 'POST',
      headers: { 'x-localmcp-admin': adminToken, 'content-type': 'application/json' },
      body: '{}',
    });
    const recJson = await recRes.json();
    console.log('admin reconnect request:', recRes.status, 'state:', recJson.data?.tunnel?.state);
    if (recRes.status !== 202) failed = true;

    const reconnected = await waitFor(() => {
      const s = result.supervisor.getStatus();
      return s.state === 'connected' && s.reconnectCount > beforeReconnect.reconnectCount;
    }, 60000, 300);
    const newStatus = result.supervisor.getStatus();
    console.log('auto/manual reconnect completed:', reconnected, 'new publicBaseUrl:', newStatus.publicBaseUrl, 'reconnectCount:', newStatus.reconnectCount, 'changed URL:', newStatus.publicBaseUrl !== beforeReconnect.publicBaseUrl);
    if (!reconnected || !newStatus.publicMcpUrl) {
      failed = true;
    } else {
      const newHealthRes = await fetch(`${newStatus.publicBaseUrl}/health`);
      console.log('new public /health:', newHealthRes.status);
      if (newHealthRes.status !== 200) failed = true;
      const newMcpRes = await fetch(newStatus.publicMcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${result.info.ownerToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
      });
      const newMcpJson = await newMcpRes.json();
      console.log('new public /mcp tools/list:', newMcpRes.status, 'tools:', (newMcpJson.result?.tools || []).map((t) => t.name).join(', '));
      if (newMcpRes.status !== 200 || !newMcpJson.result?.tools?.length) failed = true;
    }
  }
} finally {
  await result.close();
}

console.log(failed ? '\nSMOKE TEST FAILED' : '\nSMOKE TEST PASSED');
process.exit(failed ? 1 : 0);
