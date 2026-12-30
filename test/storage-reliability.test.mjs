import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';

import { appendAuditEntry, appendAuditEntryAsync, readAuditTailAsync } from '../src/tools/audit.mjs';
import { createOAuthManager } from '../src/oauth.mjs';

const execFileAsync = promisify(execFile);

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-storage-test-'));
});

after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

function makeDir(name) {
  const dir = path.join(tmpRoot, `${name}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return [];
  return raw.split(/\r?\n/).filter((l) => l.trim().length > 0).map((l) => JSON.parse(l));
}

function countOAuthReads(filePath, fn) {
  const target = path.resolve(filePath);
  const orig = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function patchedReadFileSync(p, ...rest) {
    try {
      if (typeof p === 'string' && path.resolve(p) === target) reads++;
    } catch (_) { /* ignore */ }
    return orig.call(this, p, ...rest);
  };
  try {
    const result = fn();
    return { result, reads };
  } finally {
    fs.readFileSync = orig;
  }
}

async function startOAuthHttp(stateDir, ownerToken = 'owner-' + 'x'.repeat(32)) {
  let port = 0;
  const oauth = createOAuthManager({
    stateDir,
    host: '127.0.0.1',
    getPort: () => port,
    expectedToken: ownerToken,
  });
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const handled = await oauth.handleRequest(req, res, urlObj);
    if (!handled) {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    oauth,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    ownerToken,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function issueTokenViaOAuth(srv, { clientName = 'Test Client', authMethod = 'client_secret_post', redirectUri = 'http://127.0.0.1:65432/cb' } = {}) {
  const regRes = await fetch(`${srv.baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: authMethod,
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const verifier = crypto.randomBytes(24).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const authUrl = new URL('/oauth/authorize', srv.baseUrl);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', 'st1');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const getRes = await fetch(authUrl);
  assert.equal(getRes.status, 200);
  const html = await getRes.text();
  const nonceMatch = html.match(/name="nonce"\s+value="([^"]+)"/);
  assert.ok(nonceMatch);
  const nonce = nonceMatch[1];

  const postRes = await fetch(`${srv.baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      nonce,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      decision: 'approve',
      owner_token: srv.ownerToken,
    }),
  });
  assert.equal(postRes.status, 302);
  const loc = new URL(postRes.headers.get('location'));
  const code = loc.searchParams.get('code');
  assert.ok(code);

  const tokenParams = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
  });
  if (client.client_secret) tokenParams.set('client_secret', client.client_secret);

  const tokRes = await fetch(`${srv.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: tokenParams,
  });
  assert.equal(tokRes.status, 200);
  const tokens = await tokRes.json();
  return { client, tokens, nonce, redirectUri };
}

test('appendAuditEntry appends incrementally under maxLines and enforces strict cap with no slack', () => {
  const dir = makeDir('audit-append');
  const file = path.join(dir, 'mcp-audit.jsonl');

  appendAuditEntry(dir, { seq: 1, tool: 'read_file', ok: true }, 20);
  const firstStat = fs.statSync(file, { bigint: true });
  assert.equal(readJsonLines(file).length, 1);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  // Within maxLines (20), appends keep the exact same inode (no full temp+rename rewrite).
  for (let i = 2; i <= 20; i++) {
    appendAuditEntry(dir, { seq: i, tool: 'read_file', ok: true }, 20);
  }
  const atCapStat = fs.statSync(file, { bigint: true });
  assert.equal(atCapStat.ino, firstStat.ino);
  assert.equal(readJsonLines(file).length, 20);

  // Entry 21 immediately trims strictly to 20 newest lines (zero slack).
  appendAuditEntry(dir, { seq: 21, tool: 'read_file', ok: true }, 20);
  const entries = readJsonLines(file);
  assert.equal(entries.length, 20);
  assert.equal(entries[0].seq, 2);
  assert.equal(entries[19].seq, 21);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  // Small caps (maxLines=1 and maxLines=3) never exceed configured limit.
  const smallDir = makeDir('audit-small-cap');
  const smallFile = path.join(smallDir, 'mcp-audit.jsonl');
  for (let i = 1; i <= 6; i++) {
    appendAuditEntry(smallDir, { seq: i }, 3);
    const cur = readJsonLines(smallFile);
    assert.ok(cur.length <= 3, `expected <= 3 lines, got ${cur.length}`);
    assert.equal(cur[cur.length - 1].seq, i);
  }
  assert.deepEqual(readJsonLines(smallFile).map((e) => e.seq), [4, 5, 6]);

  appendAuditEntry(smallDir, { seq: 10 }, 1);
  assert.deepEqual(readJsonLines(smallFile).map((e) => e.seq), [10]);
});

test('appendAuditEntryAsync handles concurrency, strict cap, mixed sync/async, and invalid inputs', async () => {
  const dir = makeDir('audit-async');
  const file = path.join(dir, 'mcp-audit.jsonl');

  // Concurrent burst within maxLines must not lose any entry.
  await Promise.all(
    Array.from({ length: 25 }, (_, idx) => appendAuditEntryAsync(dir, { seq: idx + 1, tool: 'read_file' }, 30)),
  );
  let entries = readJsonLines(file);
  assert.equal(entries.length, 25);
  assert.deepEqual(entries.map((e) => e.seq), Array.from({ length: 25 }, (_, i) => i + 1));

  // Concurrent burst exceeding maxLines strictly enforces cap and keeps newest entries.
  const capDir = makeDir('audit-async-cap');
  const capFile = path.join(capDir, 'mcp-audit.jsonl');
  await Promise.all(
    Array.from({ length: 30 }, (_, idx) => appendAuditEntryAsync(capDir, { seq: idx + 1 }, 8)),
  );
  entries = readJsonLines(capFile);
  assert.equal(entries.length, 8);
  assert.deepEqual(entries.map((e) => e.seq), [23, 24, 25, 26, 27, 28, 29, 30]);

  // Mixed sync and async appends preserve entries and strict cap.
  appendAuditEntry(capDir, { seq: 31 }, 8);
  await appendAuditEntryAsync(capDir, { seq: 32 }, 8);
  entries = readJsonLines(capFile);
  assert.deepEqual(entries.map((e) => e.seq), [25, 26, 27, 28, 29, 30, 31, 32]);

  // Invalid / circular payloads resolve safely without throwing.
  const circular = {};
  circular.self = circular;
  await appendAuditEntryAsync(null, { seq: 1 });
  await appendAuditEntryAsync(capDir, null);
  await appendAuditEntryAsync(capDir, circular);
  assert.deepEqual(readJsonLines(capFile).map((e) => e.seq), [25, 26, 27, 28, 29, 30, 31, 32]);
});

test('appendAuditEntryAsync works under node --input-type=module, unrefs when idle, and restarts after worker error', async () => {
  const dir = makeDir('audit-worker-lifecycle');
  const file = path.join(dir, 'mcp-audit.jsonl');
  const auditUrl = pathToFileURL(path.resolve('src/tools/audit.mjs')).href;

  // Subprocess started with --input-type=module must sanitize execArgv and exit cleanly (unref'd).
  const script = `
    import { appendAuditEntryAsync } from ${JSON.stringify(auditUrl)};
    await appendAuditEntryAsync(${JSON.stringify(dir)}, { seq: 1, via: 'input-type-module' }, 5);
  `;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  let entries = readJsonLines(file);
  assert.deepEqual(entries.map((e) => e.seq), [1]);

  // Simulate unexpected worker crash once; pending call must not hang/reject and next write recovers.
  const origPost = Worker.prototype.postMessage;
  let injected = false;
  Worker.prototype.postMessage = function patchedPostMessage(...args) {
    if (!injected) {
      injected = true;
      setImmediate(() => this.emit('error', new Error('simulated worker crash')));
      return;
    }
    return origPost.apply(this, args);
  };
  try {
    await appendAuditEntryAsync(dir, { seq: 2, via: 'crashed' }, 5);
    await appendAuditEntryAsync(dir, { seq: 3, via: 'recovered' }, 5);
  } finally {
    Worker.prototype.postMessage = origPost;
  }
  entries = readJsonLines(file);
  assert.ok(entries.some((e) => e.seq === 1));
  assert.ok(entries.some((e) => e.seq === 3));
  assert.ok(entries.length <= 5);
});

test('appendAuditEntry handles missing trailing newline, external appends, CRLF, truncation, and edge args', () => {
  const dir = makeDir('audit-edge');
  const file = path.join(dir, 'mcp-audit.jsonl');

  // Existing file without trailing newline must not glue the appended entry onto line 1.
  fs.writeFileSync(file, JSON.stringify({ seq: 1, src: 'legacy' }), 'utf8');
  appendAuditEntry(dir, { seq: 2, src: 'append' }, 10);
  let entries = readJsonLines(file);
  assert.deepEqual(entries.map((e) => e.seq), [1, 2]);

  // Simulate another instance appending directly (with CRLF) between calls.
  fs.appendFileSync(file, JSON.stringify({ seq: 3, src: 'other' }) + '\r\n', 'utf8');
  appendAuditEntry(dir, { seq: 4, src: 'main' }, 10);
  entries = readJsonLines(file);
  assert.deepEqual(entries.map((e) => e.seq), [1, 2, 3, 4]);

  // External truncation/deletion recovers cleanly.
  fs.unlinkSync(file);
  appendAuditEntry(dir, { seq: 5, src: 'after-delete' }, 10);
  entries = readJsonLines(file);
  assert.deepEqual(entries.map((e) => e.seq), [5]);

  // External appends pushing past threshold trigger compaction without dropping recent external entries.
  for (let i = 6; i <= 16; i++) {
    fs.appendFileSync(file, JSON.stringify({ seq: i, src: 'ext' }) + '\n', 'utf8');
  }
  appendAuditEntry(dir, { seq: 17, src: 'trigger' }, 10);
  entries = readJsonLines(file);
  assert.equal(entries.length, 10);
  assert.equal(entries[0].seq, 8);
  assert.equal(entries[9].seq, 17);

  // maxLines=0 clears the file; invalid inputs are no-ops.
  appendAuditEntry(dir, { seq: 99 }, 0);
  assert.deepEqual(readJsonLines(file), []);
  appendAuditEntry(null, { seq: 1 });
  appendAuditEntry(dir, null);
});

test('readAuditTailAsync matches legacy reverse order, filters, and missing/malformed handling', async () => {
  const dir = makeDir('audit-tail');
  const file = path.join(dir, 'mcp-audit.jsonl');

  assert.deepEqual(await readAuditTailAsync(file, 10), []);
  assert.deepEqual(await readAuditTailAsync('', 10), []);
  assert.deepEqual(await readAuditTailAsync(file, 0), []);
  assert.deepEqual(await readAuditTailAsync(file, Number.NaN), []);

  const rows = [
    JSON.stringify({ seq: 1, tool: 'read_file', ok: true, argsSummary: 'README.md', workspace: '/ws/a' }),
    '',
    '   ',
    '{corrupt json line',
    'null',
    '42',
    JSON.stringify({ seq: 2, tool: 'write_file', ok: false, slotId: 'docs', errorCode: 'READ_ONLY_MODE', errorMessage: 'Denied write', workspace: '/ws/b' }),
    JSON.stringify({ seq: 3, tool: 'Read_File', ok: true, slotId: 'main', argsSummary: 'src/app.mjs', workspace: '/ws/a' }),
    JSON.stringify({ seq: 4, tool: 'run_command', ok: false, slotId: 'DOCS', errorCode: 'TIMEOUT', errorMessage: 'Timed out', workspace: '/ws/b' }),
  ];
  // Omit trailing newline intentionally to verify final line is still read.
  fs.writeFileSync(file, rows.join('\r\n'), 'utf8');

  const all = await readAuditTailAsync(file, 10);
  assert.deepEqual(all.map((e) => e.seq), [4, 3, 2, 1]);

  const limited = await readAuditTailAsync(file, 2);
  assert.deepEqual(limited.map((e) => e.seq), [4, 3]);

  const byTool = await readAuditTailAsync(file, 10, { tool: '  read_file  ' });
  assert.deepEqual(byTool.map((e) => e.seq), [3, 1]);

  const okTrue = await readAuditTailAsync(file, 10, { ok: 'true' });
  assert.deepEqual(okTrue.map((e) => e.seq), [3, 1]);

  const okFalse = await readAuditTailAsync(file, 10, { ok: 'false' });
  assert.deepEqual(okFalse.map((e) => e.seq), [4, 2]);

  // Boolean ok is ignored just like legacy readAuditTail (expects 'true'/'false' strings).
  const okBoolIgnored = await readAuditTailAsync(file, 10, { ok: true });
  assert.deepEqual(okBoolIgnored.map((e) => e.seq), [4, 3, 2, 1]);

  const slotMain = await readAuditTailAsync(file, 10, { slot: 'main' });
  assert.deepEqual(slotMain.map((e) => e.seq), [3, 1]);

  const slotDocs = await readAuditTailAsync(file, 10, { slot: 'docs' });
  assert.deepEqual(slotDocs.map((e) => e.seq), [4, 2]);

  const byQuery = await readAuditTailAsync(file, 10, { q: 'read_only_mode' });
  assert.deepEqual(byQuery.map((e) => e.seq), [2]);

  const byCombined = await readAuditTailAsync(file, 10, { slot: 'docs', ok: 'false', q: 'timed out' });
  assert.deepEqual(byCombined.map((e) => e.seq), [4]);
});

test('readAuditTailAsync and appendAuditEntry handle multi-chunk UTF-8 and >300KB single line linearly', async () => {
  const dir = makeDir('audit-tail-large');
  const file = path.join(dir, 'mcp-audit.jsonl');

  const lines = [];
  // Build > 190KB of JSONL with multi-byte UTF-8 text (Chinese + emoji).
  const payload = '中文路径🚀'.repeat(40);
  for (let i = 1; i <= 500; i++) {
    lines.push(JSON.stringify({ seq: i, tool: 'write_file', ok: true, argsSummary: `${i}:${payload}` }));
  }
  // Append one oversized line (> 300KB) spanning > 4 chunks to verify linear carry assembly.
  const hugeSummary = '巨型行✅'.repeat(25000);
  lines.push(JSON.stringify({ seq: 501, tool: 'write_file', ok: true, argsSummary: hugeSummary }));
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

  assert.ok(fs.statSync(file).size > 500 * 1024);

  const newest = await readAuditTailAsync(file, 3);
  assert.deepEqual(newest.map((e) => e.seq), [501, 500, 499]);
  assert.equal(newest[0].argsSummary, hugeSummary);
  assert.equal(newest[1].argsSummary, `500:${payload}`);

  const full = await readAuditTailAsync(file, 600);
  assert.equal(full.length, 501);
  assert.equal(full[500].seq, 1);
  assert.equal(full[500].argsSummary, `1:${payload}`);

  // Strict trim over the oversized line keeps exact intact content.
  appendAuditEntry(dir, { seq: 502, tool: 'read_file', ok: true }, 2);
  const trimmed = readJsonLines(file);
  assert.deepEqual(trimmed.map((e) => e.seq), [501, 502]);
  assert.equal(trimmed[0].argsSummary, hugeSummary);
});

test('oauth metadata cache avoids redundant reads, blocks prototype keys, and syncs across instances', async () => {
  const dir = makeDir('oauth-cache');
  const srvA = await startOAuthHttp(dir);
  const srvB = await startOAuthHttp(dir, srvA.ownerToken);

  try {
    const { client, tokens } = await issueTokenViaOAuth(srvA);
    const oauthFile = srvA.oauth.oauthFilePath;

    // Warm cache once (after saveStore it is already warm).
    const first = countOAuthReads(oauthFile, () => srvA.oauth.verifyAccessTokenInfo(tokens.access_token));
    assert.equal(first.result?.ok, true);
    assert.equal(first.result?.clientId, client.client_id);
    assert.equal(first.result?.maxMode, null);
    assert.equal(first.result?.client_secret, undefined);
    assert.equal(first.result?.token, undefined);

    // Repeated valid and invalid lookups must hit metadata cache without calling readFileSync.
    const burst = countOAuthReads(oauthFile, () => {
      for (let i = 0; i < 20; i++) {
        assert.equal(srvA.oauth.verifyAccessToken(tokens.access_token), true);
      }
      assert.equal(srvA.oauth.verifyAccessTokenInfo('gba_missing_token'), null);
      assert.equal(srvA.oauth.verifyAccessTokenInfo('__proto__'), null);
      assert.equal(srvA.oauth.verifyAccessTokenInfo('constructor'), null);
      assert.equal(srvA.oauth.verifyAccessTokenInfo('toString'), null);
    });
    assert.equal(burst.reads, 0);

    // listClients must never leak client_secret or tokens.
    const listed = srvA.oauth.listClients();
    assert.equal(listed.clients.length, 1);
    assert.equal(listed.clients[0].client_secret, undefined);
    assert.equal(JSON.stringify(listed).includes(tokens.access_token), false);
    assert.equal(JSON.stringify(listed).includes(tokens.refresh_token), false);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(oauthFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Cross-instance maxMode change is immediately visible on srvA.
    const modeRes = srvB.oauth.setClientMaxMode(client.client_id, 'readonly');
    assert.equal(modeRes.found, true);
    assert.equal(srvA.oauth.verifyAccessTokenInfo(tokens.access_token)?.maxMode, 'readonly');

    // Cross-instance maxMode reset to inherit (null) is immediately visible on srvA.
    srvB.oauth.setClientMaxMode(client.client_id, null);
    assert.equal(srvA.oauth.verifyAccessTokenInfo(tokens.access_token)?.maxMode, null);

    // Cross-instance revokeClient immediately invalidates cached token on srvA.
    const revoked = srvB.oauth.revokeClient(client.client_id);
    assert.equal(revoked.found, true);
    assert.equal(srvA.oauth.verifyAccessTokenInfo(tokens.access_token), null);

    // Cross-instance revokeAll immediately invalidates new tokens as well.
    const second = await issueTokenViaOAuth(srvB, { clientName: 'Client Two', authMethod: 'none' });
    assert.equal(srvA.oauth.verifyAccessToken(second.tokens.access_token), true);
    const revokedAll = srvB.oauth.revokeAll();
    assert.ok(revokedAll.clients >= 1);
    assert.equal(srvA.oauth.verifyAccessTokenInfo(second.tokens.access_token), null);
  } finally {
    await srvA.close();
    await srvB.close();
  }
});

test('oauth cache does not poison on corrupt/deleted files and prunes expired tokens on cache hit', async () => {
  const dir = makeDir('oauth-recovery');
  const srv = await startOAuthHttp(dir);
  try {
    const oauthFile = srv.oauth.oauthFilePath;
    const validToken = 'gba_test_valid_token';
    const shortToken = 'gba_test_short_token';
    const shortRefresh = 'gbr_test_short_refresh';
    const now = Date.now();

    const payload = {
      clients: {
        gb_test_client: {
          client_id: 'gb_test_client',
          client_id_issued_at: Math.floor(now / 1000),
          client_name: 'Recovery Test',
          redirect_uris: ['http://127.0.0.1:65432/cb'],
          token_endpoint_auth_method: 'none',
        },
      },
      accessTokens: {
        [validToken]: {
          token: validToken,
          client_id: 'gb_test_client',
          scope: 'mcp:tools',
          createdAt: now,
          expiresAt: now + 60_000,
        },
        [shortToken]: {
          token: shortToken,
          client_id: 'gb_test_client',
          scope: 'mcp:tools',
          createdAt: now,
          expiresAt: now + 80,
        },
      },
      refreshTokens: {
        [shortRefresh]: {
          token: shortRefresh,
          client_id: 'gb_test_client',
          scope: 'mcp:tools',
          createdAt: now,
          expiresAt: now + 80,
        },
      },
    };
    const writeAtomic = (content) => {
      const tmp = `${oauthFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, oauthFile);
    };

    writeAtomic(JSON.stringify(payload, null, 2) + '\n');
    assert.equal(srv.oauth.verifyAccessToken(validToken), true);
    assert.equal(srv.oauth.verifyAccessToken(shortToken), true);
    assert.equal(srv.oauth.listClients().summary.accessTokenCount, 2);
    assert.equal(srv.oauth.listClients().summary.refreshTokenCount, 1);

    // Wait for short-lived tokens to expire without modifying oauth.json on disk.
    await new Promise((r) => setTimeout(r, 130));
    const pruned = countOAuthReads(oauthFile, () => srv.oauth.listClients());
    assert.equal(pruned.reads, 0);
    assert.equal(pruned.result.summary.accessTokenCount, 1);
    assert.equal(pruned.result.summary.refreshTokenCount, 0);
    assert.equal(srv.oauth.verifyAccessToken(shortToken), false);
    assert.equal(srv.oauth.verifyAccessToken(validToken), true);

    // Corrupt file must fail closed AND must not poison the cache once restored.
    writeAtomic('{not valid json');
    assert.equal(srv.oauth.verifyAccessToken(validToken), false);
    writeAtomic(JSON.stringify(payload, null, 2) + '\n');
    assert.equal(srv.oauth.verifyAccessToken(validToken), true);

    // External deletion clears cached credentials immediately.
    fs.unlinkSync(oauthFile);
    assert.equal(srv.oauth.verifyAccessToken(validToken), false);
    assert.equal(srv.oauth.listClients().summary.clientCount, 0);
  } finally {
    await srv.close();
  }
});

test('oauth authorize routes detect cross-instance client registration and revocation', async () => {
  const dir = makeDir('oauth-authorize-sync');
  const srvA = await startOAuthHttp(dir);
  const srvB = await startOAuthHttp(dir, srvA.ownerToken);
  try {
    const redirectUri = 'http://127.0.0.1:65432/cb';
    const regRes = await fetch(`${srvB.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Cross Instance Client',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(regRes.status, 201);
    const client = await regRes.json();

    // srvA sees client registered on srvB immediately.
    const authUrl = new URL('/oauth/authorize', srvA.baseUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    const getRes = await fetch(authUrl);
    assert.equal(getRes.status, 200);
    const html = await getRes.text();
    const nonce = html.match(/name="nonce"\s+value="([^"]+)"/)?.[1];
    assert.ok(nonce);

    // Revoking on srvB invalidates pending POST /oauth/authorize on srvA immediately.
    srvB.oauth.revokeClient(client.client_id);
    const postRes = await fetch(`${srvA.baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        nonce,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        decision: 'approve',
        owner_token: srvA.ownerToken,
      }),
    });
    assert.equal(postRes.status, 400);
  } finally {
    await srvA.close();
    await srvB.close();
  }
});
