import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceServer } from '../src/server.mjs';

let base;
let ws;
let stateDir;
let srv;
let info;
const ownerToken = 'a'.repeat(48);
const REDIRECT_URI = 'http://127.0.0.1:65530/callback';

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-server-test-'));
  ws = path.join(base, 'workspace');
  stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(ws, 'README.md'), '# LocalMCP Test Workspace\n\nhello from the test workspace\n', 'utf8');

  srv = createWorkspaceServer({
    workspaceDir: ws,
    stateDir,
    port: 0,
    mode: 'write',
    ownerToken,
  });
  info = await srv.start();
});

after(async () => {
  try { await srv.close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

async function rpc(body, { token = ownerToken, url = info.endpointUrl, headers = {} } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { /* non-JSON */ }
  return { res, status: res.status, headers: res.headers, text, json };
}

const initMsg = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' }, capabilities: {} } };

function toolErrorPayload(json) {
  assert.equal(json.result.isError, true);
  return JSON.parse(json.result.content[0].text);
}

test('health is public, leaks no workspace path, and sends no wildcard CORS', async () => {
  let res = await fetch(info.healthUrl);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  let json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.name, 'LocalMCP Workspace');
  assert.equal(json.title, 'LocalMCP Workspace');
  assert.equal(json.mode, 'write');
  assert.deepEqual(json.tools, ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'workspace_info']);
  assert.equal(json.workspaceRoot, undefined);

  res = await fetch(info.healthUrl, { headers: { authorization: `Bearer ${ownerToken}` } });
  json = await res.json();
  assert.equal(json.workspaceRoot, srv.tools.root);
});

test('MCP endpoint rejects unauthenticated requests and points to OAuth discovery', async () => {
  let r = await rpc(initMsg, { token: '' });
  assert.equal(r.status, 401);
  const www = r.headers.get('www-authenticate');
  assert.match(www || '', /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource"/);

  r = await rpc(initMsg, { token: 'definitely-not-the-token' });
  assert.equal(r.status, 401);

  const preflight = await fetch(info.endpointUrl, { method: 'OPTIONS' });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
});

test('MCP JSON-RPC handles initialize, tools/list, tools/call, notifications, batches and DELETE', async () => {
  const init = await rpc(initMsg);
  assert.equal(init.status, 200);
  const sid = init.headers.get('mcp-session-id');
  assert.ok(sid);
  assert.equal(init.json.result.protocolVersion, '2024-11-05');
  assert.equal(init.json.result.serverInfo.name, 'LocalMCP Workspace');
  assert.equal(init.json.result.serverInfo.title, 'LocalMCP Workspace');

  const note = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { headers: { 'mcp-session-id': sid } });
  assert.equal(note.status, 202);

  const listed = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { headers: { 'mcp-session-id': sid } });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.result.tools.map((t) => t.name), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'workspace_info']);

  const ping = await rpc({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(ping.json.result, {});

  // write a file
  let call = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'write_file', arguments: { path: 'notes/todo.txt', content: 'alpha\nbeta\n' } } });
  let payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(fs.readFileSync(path.join(ws, 'notes/todo.txt'), 'utf8'), 'alpha\nbeta\n');

  // edit it
  call = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'edit_file', arguments: { path: 'notes/todo.txt', target: 'beta', replacement: 'gamma' } } });
  payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.matchCount, 1);

  // read it back
  call = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'notes/todo.txt' } } });
  payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.content, '1: alpha\n2: gamma\n3: ');

  // search
  call = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search_files', arguments: { pattern: 'gamma' } } });
  payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.matches[0].path, 'notes/todo.txt');

  // tool-level error is returned as isError text, not JSON-RPC error
  call = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'read_file', arguments: { path: '../outside.txt' } } });
  const errPayload = toolErrorPayload(call.json);
  assert.equal(errPayload.error.code, 'PATH_OUTSIDE_WORKSPACE');

  // unknown tool -> JSON-RPC error
  call = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  assert.equal(call.json.error.code, -32602);

  // notifications without id and empty batch handling
  const noId = await rpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } });
  assert.equal(noId.status, 202);

  const batch = await rpc([{ jsonrpc: '2.0', id: 10, method: 'ping' }, { jsonrpc: '2.0', id: 11, method: 'tools/list' }]);
  assert.equal(batch.status, 200);
  assert.ok(Array.isArray(batch.json));
  assert.equal(batch.json.length, 2);

  const del = await fetch(info.endpointUrl, { method: 'DELETE', headers: { authorization: `Bearer ${ownerToken}`, 'mcp-session-id': sid } });
  assert.equal(del.status, 204);
});

test('static token works as Bearer, query parameter and secret path', async () => {
  const viaQuery = await rpc(initMsg, { token: '', url: `${info.endpointUrl}?token=${ownerToken}` });
  assert.equal(viaQuery.status, 200);

  const viaSecret = await rpc(initMsg, { token: '', url: info.secretPathUrl });
  assert.equal(viaSecret.status, 200);

  const wrongSecret = await rpc(initMsg, { token: '', url: `${info.baseUrl}/s/nope/mcp` });
  assert.equal(wrongSecret.status, 401);

  const viaHeader = await rpc(initMsg, { headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(viaHeader.status, 200);
});

// ---------------------------------------------------------------------------
// OAuth helpers
// ---------------------------------------------------------------------------

function makePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registerClient() {
  const res = await fetch(`${info.baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'LocalMCP Test Client',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const json = await res.json();
  return { res, json };
}

function buildAuthorizeUrl({ clientId, challenge, state = 'test-state' }) {
  const u = new URL(`${info.baseUrl}/oauth/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', REDIRECT_URI);
  u.searchParams.set('state', state);
  u.searchParams.set('scope', 'mcp:tools');
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u;
}

async function fetchConsentPage(authorizeUrl) {
  const res = await fetch(authorizeUrl);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const m = html.match(/name="nonce" value="([^"]+)"/);
  assert.ok(m, 'consent page should contain a nonce hidden field');
  return { res, html, nonce: m[1] };
}

async function postApprove({ nonce, clientId, challenge, ownerTokenValue, origin, decision = 'approve' }) {
  const body = new URLSearchParams({
    nonce,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: 'test-state',
    scope: 'mcp:tools',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    decision,
  });
  if (ownerTokenValue !== undefined) body.set('owner_token', ownerTokenValue);
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (origin) headers.origin = origin;
  return fetch(`${info.baseUrl}/oauth/authorize`, { method: 'POST', headers, body, redirect: 'manual' });
}

async function exchangeToken(params) {
  const res = await fetch(`${info.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* ignore */ }
  return { res, status: res.status, json, text };
}

async function approvedCode(clientId, verifier, challenge, origin = info.baseUrl) {
  const page = await fetchConsentPage(buildAuthorizeUrl({ clientId, challenge }));
  const approved = await postApprove({
    nonce: page.nonce,
    clientId,
    challenge,
    ownerTokenValue: ownerToken,
    origin,
  });
  assert.equal(approved.status, 302);
  const location = new URL(approved.headers.get('location'));
  assert.equal(location.origin + location.pathname, REDIRECT_URI);
  assert.equal(location.searchParams.get('state'), 'test-state');
  const code = location.searchParams.get('code');
  assert.ok(code);
  return code;
}

test('OAuth discovery documents expose the expected endpoints', async () => {
  let res = await fetch(`${info.baseUrl}/.well-known/oauth-protected-resource`);
  let json = await res.json();
  assert.equal(json.resource, `${info.baseUrl}/mcp`);
  assert.equal(json.resource_name, 'LocalMCP Workspace');
  assert.deepEqual(json.authorization_servers, [info.baseUrl]);
  assert.deepEqual(json.scopes_supported, ['mcp:tools']);

  res = await fetch(`${info.baseUrl}/.well-known/oauth-authorization-server`);
  json = await res.json();
  assert.equal(json.issuer, info.baseUrl);
  assert.equal(json.authorization_endpoint, `${info.baseUrl}/oauth/authorize`);
  assert.equal(json.token_endpoint, `${info.baseUrl}/oauth/token`);
  assert.equal(json.registration_endpoint, `${info.baseUrl}/oauth/register`);
  assert.deepEqual(json.grant_types_supported, ['authorization_code', 'refresh_token']);
});

test('OAuth consent always requires the Owner Token and rejects cross-origin POSTs', async () => {
  const { res: regRes, json: client } = await registerClient();
  assert.equal(regRes.status, 201);
  assert.match(client.client_id, /^gb_/);
  assert.equal(client.token_endpoint_auth_method, 'none');

  const { verifier, challenge } = makePkce();

  // 1) cross-origin approval must be rejected, even with the valid Owner Token
  let page = await fetchConsentPage(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  assert.match(page.html, /Workspace Owner Token/);
  assert.match(page.html, /\(Required\)/);
  let approved = await postApprove({
    nonce: page.nonce,
    clientId: client.client_id,
    challenge,
    ownerTokenValue: ownerToken,
    origin: 'https://evil.example',
  });
  assert.equal(approved.status, 403);
  assert.match(await approved.text(), /Cross-origin request rejected/);

  // 2) missing owner token on loopback must also be rejected
  page = await fetchConsentPage(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  approved = await postApprove({ nonce: page.nonce, clientId: client.client_id, challenge, origin: info.baseUrl });
  assert.equal(approved.status, 403);
  assert.match(await approved.text(), /OWNER_TOKEN_REQUIRED/);

  // 3) wrong owner token is rejected
  page = await fetchConsentPage(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  approved = await postApprove({
    nonce: page.nonce,
    clientId: client.client_id,
    challenge,
    ownerTokenValue: 'b'.repeat(48),
    origin: info.baseUrl,
  });
  assert.equal(approved.status, 403);

  // 4) valid same-origin approval yields a one-time code
  const code = await approvedCode(client.client_id, verifier, challenge);
  assert.ok(code);

  // 5) cross-origin token endpoint POST is rejected
  const cross = await fetch(`${info.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
    }),
  });
  assert.equal(cross.status, 403);
});

test('OAuth consent: wrong Owner Token keeps the nonce for retry, Approve is the Enter default', async () => {
  const { json: client } = await registerClient();
  const { verifier, challenge } = makePkce();
  const page = await fetchConsentPage(buildAuthorizeUrl({ clientId: client.client_id, challenge }));

  // Pressing Enter in the token field submits the first submit button in DOM order.
  assert.ok(page.html.indexOf('value="approve"') > -1);
  assert.ok(page.html.indexOf('value="approve"') < page.html.indexOf('value="deny"'), 'Approve must come before Deny so Enter does not deny');

  // 1) a typo must NOT burn the nonce
  let bad = await postApprove({
    nonce: page.nonce, clientId: client.client_id, challenge,
    ownerTokenValue: 'b'.repeat(48), origin: info.baseUrl,
  });
  assert.equal(bad.status, 403);
  const badHtml = await bad.text();
  assert.match(badHtml, /OWNER_TOKEN_REQUIRED/);
  assert.match(badHtml, /重新填写 Owner Token/);
  assert.match(badHtml, /href="http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?/);

  // 2) the same nonce still works with the correct token
  const ok = await postApprove({
    nonce: page.nonce, clientId: client.client_id, challenge,
    ownerTokenValue: ownerToken, origin: info.baseUrl,
  });
  assert.equal(ok.status, 302);
  const code = new URL(ok.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  const token = await exchangeToken({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, code_verifier: verifier,
  });
  assert.equal(token.status, 200);
});

test('OAuth consent: duplicate POST replays the same redirect; expired nonce gets a friendly HTML page', async () => {
  const { json: client } = await registerClient();
  const { verifier, challenge } = makePkce();
  const page = await fetchConsentPage(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  const first = await postApprove({
    nonce: page.nonce, clientId: client.client_id, challenge,
    ownerTokenValue: ownerToken, origin: info.baseUrl,
  });
  assert.equal(first.status, 302);
  const location = first.headers.get('location');
  assert.ok(location);

  // A browser retry or tunnel resend of the same POST must not show "Invalid or expired nonce".
  const second = await postApprove({
    nonce: page.nonce, clientId: client.client_id, challenge,
    ownerTokenValue: ownerToken, origin: info.baseUrl,
  });
  assert.equal(second.status, 302);
  assert.equal(second.headers.get('location'), location, 'duplicate POST returns the same redirect');

  // The authorization code itself is still single-use.
  const code = new URL(location).searchParams.get('code');
  const exchange = await exchangeToken({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, code_verifier: verifier,
  });
  assert.equal(exchange.status, 200);
  const replay = await exchangeToken({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, code_verifier: verifier,
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, 'invalid_grant');

  // Browser form POST with a dead nonce -> HTML page with a fresh retry link, not raw JSON.
  const form = new URLSearchParams({
    nonce: 'dead-nonce', client_id: client.client_id, redirect_uri: REDIRECT_URI,
    state: 'test-state', scope: 'mcp:tools', code_challenge: challenge,
    code_challenge_method: 'S256', decision: 'approve', owner_token: ownerToken,
  });
  const htmlRes = await fetch(`${info.baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
    body: form, redirect: 'manual',
  });
  assert.equal(htmlRes.status, 400);
  assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /授权页面已失效/);
  assert.match(html, /href="http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?response_type=code/);
  assert.match(html, /重新授权/);

  // Programmatic clients still get JSON.
  const jsonRes = await fetch(`${info.baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form, redirect: 'manual',
  });
  assert.equal(jsonRes.status, 400);
  const json = await jsonRes.json();
  assert.equal(json.error, 'invalid_request');
  assert.equal(json.error_description, 'Invalid or expired authorization nonce');
});

test('OAuth consent: nonce is invalidated after repeated wrong Owner Token attempts', async () => {
  const { json: client } = await registerClient();
  const { challenge } = makePkce();
  const page = await fetchConsentPage(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  for (let i = 0; i < 4; i++) {
    const res = await postApprove({
      nonce: page.nonce, clientId: client.client_id, challenge,
      ownerTokenValue: 'c'.repeat(48), origin: info.baseUrl,
    });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /重新填写 Owner Token/);
  }
  const fifth = await postApprove({
    nonce: page.nonce, clientId: client.client_id, challenge,
    ownerTokenValue: 'c'.repeat(48), origin: info.baseUrl,
  });
  assert.equal(fifth.status, 403);
  const fifthHtml = await fifth.text();
  assert.match(fifthHtml, /连续输错多次/);
  assert.equal(fifthHtml.includes('重新填写 Owner Token'), false);

  const late = await postApprove({
    nonce: page.nonce, clientId: client.client_id, challenge,
    ownerTokenValue: ownerToken, origin: info.baseUrl,
  });
  assert.equal(late.status, 400);
  assert.equal((await late.json()).error_description, 'Invalid or expired authorization nonce');
});

test('OAuth PKCE code exchange, refresh rotation, and reuse rejection', async () => {
  const { json: client } = await registerClient();
  const { verifier, challenge } = makePkce();
  const code = await approvedCode(client.client_id, verifier, challenge);

  // wrong verifier -> invalid_grant (and the code is consumed)
  const wrong = await exchangeToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: 'wrong-verifier',
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.error, 'invalid_grant');

  // fresh flow for the happy path
  const pkce2 = makePkce();
  const code2 = await approvedCode(client.client_id, pkce2.verifier, pkce2.challenge);
  const tokenRes = await exchangeToken({
    grant_type: 'authorization_code',
    code: code2,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: pkce2.verifier,
  });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.json.token_type, 'Bearer');
  assert.equal(tokenRes.json.expires_in, 86400);
  assert.equal(tokenRes.json.scope, 'mcp:tools');
  assert.match(tokenRes.json.access_token, /^gba_/);
  assert.match(tokenRes.json.refresh_token, /^gbr_/);

  // code replay rejected
  const replay = await exchangeToken({
    grant_type: 'authorization_code',
    code: code2,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: pkce2.verifier,
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, 'invalid_grant');

  // access token drives the MCP endpoint
  const accessToken = tokenRes.json.access_token;
  let call = await rpc(initMsg, { token: accessToken });
  assert.equal(call.status, 200);
  call = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { token: accessToken });
  assert.equal(call.status, 200);
  assert.ok(call.json.result.tools.some((t) => t.name === 'read_file'));

  // refresh rotates the refresh token
  const refreshed = await exchangeToken({
    grant_type: 'refresh_token',
    refresh_token: tokenRes.json.refresh_token,
    client_id: client.client_id,
  });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.json.refresh_token, tokenRes.json.refresh_token);
  assert.notEqual(refreshed.json.access_token, accessToken);

  const oldRefresh = await exchangeToken({
    grant_type: 'refresh_token',
    refresh_token: tokenRes.json.refresh_token,
    client_id: client.client_id,
  });
  assert.equal(oldRefresh.status, 400);
  assert.equal(oldRefresh.json.error, 'invalid_grant');

  call = await rpc(initMsg, { token: refreshed.json.access_token });
  assert.equal(call.status, 200);

  // fake bearer rejected
  call = await rpc(initMsg, { token: 'gba_fake' });
  assert.equal(call.status, 401);
});

test('OAuth authorize rejects unregistered redirect_uri and unknown clients', async () => {
  const { json: client } = await registerClient();
  const { challenge } = makePkce();

  const badRedirect = new URL(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  badRedirect.searchParams.set('redirect_uri', 'https://attacker.example/callback');
  let res = await fetch(badRedirect);
  assert.equal(res.status, 400);
  let json = await res.json();
  assert.equal(json.error, 'invalid_request');

  const unknown = new URL(buildAuthorizeUrl({ clientId: 'gb_does_not_exist', challenge }));
  res = await fetch(unknown);
  assert.equal(res.status, 400);
  json = await res.json();
  assert.equal(json.error, 'invalid_client');
});

test('readonly mode server hides mutating tools and enforces it on calls', async () => {
  const roState = path.join(base, 'state-ro');
  const ro = createWorkspaceServer({ workspaceDir: ws, stateDir: roState, port: 0, mode: 'readonly', ownerToken: 'c'.repeat(48) });
  const roInfo = await ro.start();
  try {
    const token = 'c'.repeat(48);
    let r = await fetch(roInfo.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    let json = await r.json();
    assert.deepEqual(json.result.tools.map((t) => t.name), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info']);

    r = await fetch(roInfo.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_file', arguments: { path: 'x.txt', content: 'no' } } }),
    });
    json = await r.json();
    const payload = toolErrorPayload(json);
    assert.equal(payload.error.code, 'READ_ONLY_MODE');
    assert.equal(fs.existsSync(path.join(ws, 'x.txt')), false);

    r = await fetch(roInfo.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_command', arguments: { command: 'echo nope' } } }),
    });
    json = await r.json();
    const payload2 = toolErrorPayload(json);
    assert.equal(payload2.error.code, 'SHELL_DISABLED');
  } finally {
    await ro.close();
  }
});

test('oauth.revokeAll invalidates every OAuth client, access token and refresh token (static Owner Token unaffected)', async () => {
  const { json: client } = await registerClient();
  const { verifier, challenge } = makePkce();
  const code = await approvedCode(client.client_id, verifier, challenge);
  const tok = await exchangeToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: verifier,
  });
  assert.equal(tok.status, 200);
  const access = tok.json.access_token;
  const refresh = tok.json.refresh_token;
  assert.equal((await rpc(initMsg, { token: access })).status, 200);

  const counts = srv.oauth.revokeAll();
  assert.ok(counts.clients >= 1);
  assert.ok(counts.accessTokens >= 1);
  assert.ok(counts.refreshTokens >= 1);

  assert.equal((await rpc(initMsg, { token: access })).status, 401);
  const ref = await exchangeToken({ grant_type: 'refresh_token', refresh_token: refresh, client_id: client.client_id });
  assert.equal(ref.status, 400);
  assert.equal(ref.json.error, 'invalid_grant');

  const authorizeRes = await fetch(buildAuthorizeUrl({ clientId: client.client_id, challenge }));
  assert.equal(authorizeRes.status, 400);
  assert.equal((await authorizeRes.json()).error, 'invalid_client');

  // The static Owner Token is not an OAuth token and stays valid.
  assert.equal((await rpc(initMsg, { token: ownerToken })).status, 200);
});

test('MCP 2026-07-28 minimal compatibility: server/discover, resultType, cache hints, annotations (legacy shape unchanged)', async () => {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'ModernTestClient', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };

  let r = await rpc({ jsonrpc: '2.0', id: 'discover-1', method: 'server/discover', params: { _meta: meta } });
  assert.equal(r.status, 200);
  const discovered = r.json.result;
  assert.equal(discovered.resultType, 'complete');
  assert.deepEqual(discovered.supportedVersions, ['2026-07-28']);
  assert.deepEqual(discovered.capabilities, { tools: {} });
  assert.equal(discovered._meta['io.modelcontextprotocol/serverInfo'].name, 'LocalMCP Workspace');
  assert.equal(discovered._meta['io.modelcontextprotocol/serverInfo'].title, 'LocalMCP Workspace');
  assert.equal(typeof discovered.ttlMs, 'number');
  assert.equal(discovered.cacheScope, 'private');

  r = await rpc({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list' }, { headers: { 'mcp-protocol-version': '2026-07-28' } });
  assert.equal(r.json.result.resultType, 'complete');
  assert.equal(r.json.result.ttlMs, 0);
  assert.equal(r.json.result.cacheScope, 'private');
  const defs = Object.fromEntries(r.json.result.tools.map((t) => [t.name, t]));
  assert.equal(defs.read_file.title, 'Read File');
  assert.equal(defs.read_file.annotations.title, 'Read File');
  assert.equal(defs.read_file.annotations.readOnlyHint, true);
  assert.equal(defs.write_file.annotations.readOnlyHint, false);
  assert.equal(defs.apply_patch.annotations.destructiveHint, true);

  r = await rpc({
    jsonrpc: '2.0',
    id: 'call-1',
    method: 'tools/call',
    params: { name: 'read_file', arguments: { path: 'README.md' }, _meta: meta },
  });
  assert.equal(r.json.result.resultType, 'complete');
  assert.equal(JSON.parse(r.json.result.content[0].text).ok, true);

  // Legacy clients keep the exact legacy result shapes (no new required fields).
  r = await rpc({ jsonrpc: '2.0', id: 'list-legacy', method: 'tools/list' });
  assert.equal(r.json.result.resultType, undefined);
  assert.equal(r.json.result.ttlMs, undefined);
  assert.ok(r.json.result.tools.every((t) => t.annotations && typeof t.annotations === 'object'));
  r = await rpc({ jsonrpc: '2.0', id: 'call-legacy', method: 'tools/call', params: { name: 'read_file', arguments: { path: 'README.md' } } });
  assert.equal(r.json.result.resultType, undefined);
  assert.equal(JSON.parse(r.json.result.content[0].text).ok, true);
});
