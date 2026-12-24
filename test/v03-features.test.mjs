import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createWorkspaceTools } from '../src/tools.mjs';
import { startLocalMcpHost } from '../src/host.mjs';
import { loadConfig } from '../src/config.mjs';
import { TunnelSupervisor } from '../src/supervisor.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'src', 'cli.mjs');

function runCli(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      timeout,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

// Minimal valid 1x1 PNG binary
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

function makePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}

test('read_many_files, read_media (image & svg), and search_files contextLines', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-v03-read-'));
  const ws = path.join(base, 'ws');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'a.txt'), 'line1\nline2\nMATCH_ME\nline4\nline5\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=123\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'logo.png'), PNG_1X1);
  fs.writeFileSync(path.join(ws, 'fake.png'), Buffer.from('not a png at all'));
  fs.writeFileSync(path.join(ws, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

  try {
    const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });

    // 1. read_many_files partial-tolerant batch + sensitive blocking
    const batch = await tools.execute('read_many_files', {
      files: [{ path: 'a.txt', startLine: 2, endLine: 4 }, { path: 'b.txt' }, { path: '.env' }, { path: 'nope.txt' }],
    });
    assert.equal(batch.result.ok, true);
    assert.equal(batch.result.succeeded, 2);
    assert.equal(batch.result.failed, 2);
    assert.match(batch.result.files[0].content, /3: MATCH_ME/);
    assert.ok(batch.result.files[0].sha256);
    assert.equal(batch.result.files[2].ok, false);
    assert.equal(batch.result.files[2].error.code, 'SENSITIVE_PATH');
    assert.equal(batch.result.files[3].error.code, 'FILE_NOT_FOUND');

    // 2. search_files with contextLines
    const search = await tools.execute('search_files', { pattern: 'MATCH_ME', contextLines: 2 });
    assert.equal(search.result.matches.length, 1);
    assert.deepEqual(search.result.matches[0].before, ['line1', 'line2']);
    assert.deepEqual(search.result.matches[0].after, ['line4', 'line5']);

    // 3. read_media PNG -> multimodal __mcpContent image block
    const img = await tools.execute('read_media', { path: 'logo.png' });
    assert.equal(img.result.mimeType, 'image/png');
    assert.ok(Array.isArray(img.result.__mcpContent));
    assert.equal(img.result.__mcpContent[1].type, 'image');
    assert.equal(img.result.__mcpContent[1].data, PNG_1X1.toString('base64'));

    // 4. read_media SVG -> text XML
    const svg = await tools.execute('read_media', { path: 'icon.svg' });
    assert.equal(svg.result.mimeType, 'image/svg+xml');
    assert.match(svg.result.content, /<svg/);

    // 5. fake magic bytes rejected
    await assert.rejects(() => tools.execute('read_media', { path: 'fake.png' }), (e) => e.code === 'INVALID_MEDIA');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('git_inspect works in readonly mode, redacts sensitive paths, and blocks flag injection', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-v03-git-'));
  const ws = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });

  const git = (...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', windowsHide: true });
  try {
    git('init');
    git('config', 'user.email', 'test@localmcp.dev');
    git('config', 'user.name', 'LocalMCP Test');
    fs.writeFileSync(path.join(ws, 'app.js'), 'const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'API_KEY=initial-secret\n', 'utf8');
    git('add', 'app.js', '.env');
    git('commit', '-m', 'Initial commit');

    fs.writeFileSync(path.join(ws, 'app.js'), 'const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'API_KEY=super-secret-leak\n', 'utf8');

    const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });

    // status hides .env and reports app.js
    const st = await tools.execute('git_inspect', { action: 'status' });
    assert.equal(st.result.ok, true);
    assert.ok(st.result.entries.some((e) => e.path === 'app.js'));
    assert.ok(!st.result.entries.some((e) => e.path === '.env'));
    assert.equal(st.result.redactedSensitive, 1);

    // diff redacts .env content while showing app.js diff
    const diff = await tools.execute('git_inspect', { action: 'diff' });
    assert.match(diff.result.output, /\+const v = 2;/);
    assert.equal(diff.result.output.includes('super-secret-leak'), false);
    assert.equal(diff.result.redactedSensitiveFiles, 1);

    // log & show work cleanly
    const logRes = await tools.execute('git_inspect', { action: 'log', limit: 5 });
    assert.equal(logRes.result.commits.length, 1);
    assert.equal(logRes.result.commits[0].subject, 'Initial commit');

    const showRes = await tools.execute('git_inspect', { action: 'show', ref: 'HEAD' });
    assert.match(showRes.result.output, /Initial commit/);
    assert.equal(showRes.result.output.includes('initial-secret'), false);

    // flag injection in ref rejected
    await assert.rejects(() => tools.execute('git_inspect', { action: 'log', ref: '--exec=calc' }), (e) => e.code === 'INVALID_ARGS');
    await assert.rejects(() => tools.execute('git_inspect', { action: 'diff', path: '.env' }), (e) => e.code === 'SENSITIVE_PATH');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('edit_file multi-hunk edits[], apply_patch move (text+binary) & multi-hunk replace, and read_command_output', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-v03-edit-'));
  const ws = path.join(base, 'ws');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'multi.js'), 'import a from "a";\n\nconst middle = 1;\n\nexport const tail = 2;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'asset.png'), PNG_1X1);

  try {
    const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir });

    // 1. edit_file with multiple non-adjacent edits[]
    const ed = await tools.execute('edit_file', {
      path: 'multi.js',
      edits: [
        { target: 'import a from "a";', replacement: 'import a from "a";\nimport b from "b";' },
        { target: 'export const tail = 2;', replacement: 'export const tail = 99;' },
      ],
    });
    assert.equal(ed.result.editsApplied, 2);
    const afterEdit = fs.readFileSync(path.join(ws, 'multi.js'), 'utf8');
    assert.match(afterEdit, /import b from "b";/);
    assert.match(afterEdit, /tail = 99/);

    // 2. apply_patch with multi-hunk replace + binary move
    const patched = await tools.execute('apply_patch', {
      changes: [
        {
          type: 'replace',
          path: 'multi.js',
          edits: [
            { oldText: 'const middle = 1;', newText: 'const middle = 42;' },
            { oldText: 'tail = 99', newText: 'tail = 100' },
          ],
        },
        {
          type: 'move',
          path: 'asset.png',
          toPath: 'images/renamed.png',
        },
      ],
    });
    assert.equal(patched.result.count, 2);
    assert.equal(fs.existsSync(path.join(ws, 'asset.png')), false);
    assert.deepEqual(fs.readFileSync(path.join(ws, 'images', 'renamed.png')), PNG_1X1);
    assert.match(fs.readFileSync(path.join(ws, 'multi.js'), 'utf8'), /middle = 42[\s\S]*tail = 100/);

    // 3. run_command truncated output -> read_command_output reads & searches middle lines cleanly!
    fs.writeFileSync(
      path.join(ws, 'emit-log.mjs'),
      'for (let i = 1; i <= 1500; i++) console.log("LOG_LINE_" + i + (i === 750 ? " NEEDLE_MIDDLE_ERROR" : " " + "x".repeat(30)));\n',
      'utf8'
    );
    const cmd = await tools.execute('run_command', { command: 'node emit-log.mjs' });
    assert.equal(cmd.result.ok, true, cmd.result.stderr || cmd.result.stdout);
    assert.equal(cmd.result.stdoutTruncated, true);
    assert.ok(cmd.result.outputId);

    const searched = await tools.execute('read_command_output', {
      outputId: cmd.result.outputId,
      stream: 'stdout',
      pattern: 'NEEDLE_MIDDLE_ERROR',
    });
    assert.equal(searched.result.matches.length, 1);
    assert.equal(searched.result.matches[0].line, 750);

    const ranged = await tools.execute('read_command_output', {
      outputId: cmd.result.outputId,
      stream: 'stdout',
      startLine: 749,
      endLine: 751,
    });
    assert.match(ranged.result.content, /750: LOG_LINE_750 NEEDLE_MIDDLE_ERROR/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Host v0.3: session-only high-risk guards, pause/kill-switch, snapshots rollback, local approval, OAuth one-click & per-client maxMode, dir browser, starter prompt, SSE', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-v03-host-'));
  const ws1 = path.join(base, 'ws1');
  const ws2 = path.join(base, 'ws2');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(path.join(ws1, 'subdir'), { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.writeFileSync(path.join(ws1, 'doc.txt'), 'original line\n', 'utf8');
  fs.writeFileSync(path.join(ws1, 'pic.png'), PNG_1X1);
  fs.writeFileSync(path.join(ws2, 'doc.txt'), 'workspace two doc\n', 'utf8');

  const host = await startLocalMcpHost({
    stateDir,
    workspaceDir: ws1,
    autoStartMcp: true,
    configOverrides: {
      panel: { port: 0 },
      mcp: { port: 0 },
      workspace: { mode: 'write' },
      publishing: { provider: 'none' },
    },
    saveOverrides: true,
  });

  const panelUrl = host.panelBaseUrl;
  const adminToken = host.adminToken;
  const mcpUrl = host.getStatus().mcp.endpointUrl;
  const mcpBase = host.getStatus().mcp.baseUrl;

  const adminApi = (method, p, body) => fetch(`${panelUrl}${p}`, {
    method,
    headers: {
      'x-localmcp-admin': adminToken,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const mcpRpc = (body, { token = host.ownerToken, sessionId } = {}) => fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });

  try {
    // 1. Session-only protection: disabling sandbox/sensitiveFilter works at runtime but NEVER persists to config.json!
    const protRes = await adminApi('POST', '/api/protection', { sandbox: false, sensitiveFilter: false, ttlMinutes: 30 });
    assert.equal(protRes.status, 200);
    const protData = (await protRes.json()).data;
    assert.equal(protData.sandboxEnabled, false);
    assert.equal(protData.sensitiveFilter, false);
    assert.ok(protData.elevationExpiresAt > Date.now());
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
    assert.equal(onDisk.workspace.sandbox, true, 'sandbox=false must never persist to config.json');
    assert.equal(onDisk.workspace.sensitiveFilter, true, 'sensitiveFilter=false must never persist to config.json');
    // Re-enable for rest of test
    await adminApi('POST', '/api/protection', { sandbox: true, sensitiveFilter: true });

    // 2. initialize returns dynamic instructions; read_media returns multimodal image block over MCP JSON-RPC
    const initRes = await mcpRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1' }, capabilities: {} } });
    const sid = initRes.headers.get('mcp-session-id');
    const initJson = await initRes.json();
    assert.match(initJson.result.instructions, /LocalMCP Workspace server/);
    assert.match(initJson.result.instructions, /read_many_files/);

    const imgRpc = await mcpRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_media', arguments: { path: 'pic.png' } } }, { sessionId: sid });
    const imgJson = await imgRpc.json();
    assert.equal(imgJson.result.content.length, 2);
    assert.equal(imgJson.result.content[1].type, 'image');
    assert.equal(imgJson.result.content[1].mimeType, 'image/png');

    // 3. Pre-write snapshot & one-click rollback (+ conflict check)
    const editRes = await mcpRpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'edit_file', arguments: { path: 'doc.txt', target: 'original line', replacement: 'ai modified line' } },
    }, { sessionId: sid });
    assert.equal((await editRes.json()).result.isError, undefined);
    assert.equal(fs.readFileSync(path.join(ws1, 'doc.txt'), 'utf8'), 'ai modified line\n');

    const snapsRes = await (await adminApi('GET', '/api/snapshots')).json();
    assert.equal(snapsRes.data.snapshots.length, 1);
    const snapId = snapsRes.data.snapshots[0].id;

    // External edit triggers 409 SNAPSHOT_CONFLICT
    fs.writeFileSync(path.join(ws1, 'doc.txt'), 'manual edit after AI\n', 'utf8');
    const conflictRes = await adminApi('POST', '/api/snapshots/restore', { snapshotId: snapId, force: false });
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).error.code, 'SNAPSHOT_CONFLICT');

    // Force restore reverts cleanly to original
    const restoreRes = await adminApi('POST', '/api/snapshots/restore', { snapshotId: snapId, force: true });
    assert.equal(restoreRes.status, 200);
    assert.equal(fs.readFileSync(path.join(ws1, 'doc.txt'), 'utf8'), 'original line\n');

    // 4. Pause & Resume keeps MCP listening while blocking tools/call
    assert.equal((await adminApi('POST', '/api/mcp/pause', {})).status, 200);
    const pausedCall = await (await mcpRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_dir', arguments: {} } }, { sessionId: sid })).json();
    assert.equal(pausedCall.result.isError, true);
    assert.match(pausedCall.result.content[0].text, /SERVER_PAUSED/);
    assert.equal((await adminApi('POST', '/api/mcp/resume', {})).status, 200);

    // 5. Workspace hot-switch injects notice into the next tool call
    assert.equal((await adminApi('POST', '/api/workspace', { workspace: ws2 })).status, 200);
    const afterSwitch = await (await mcpRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'doc.txt' } } }, { sessionId: sid })).json();
    assert.equal(afterSwitch.result.content.length, 2);
    assert.match(afterSwitch.result.content[0].text, /workspace root was switched/i);
    assert.match(afterSwitch.result.content[1].text, /workspace two doc/);
    // Switch back to ws1
    await adminApi('POST', '/api/workspace', { workspace: ws1 });

    // 6. Human-in-the-Loop local approval (deny with feedback + approve)
    await adminApi('POST', '/api/config', { workspace: { requireApproval: 'mutations', approvalTimeoutSec: 30 } });
    const pendingDenyPromise = mcpRpc({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'edit_file', arguments: { path: 'doc.txt', target: 'original line', replacement: 'bad change' } },
    }, { sessionId: sid });

    let approvals = [];
    for (let i = 0; i < 30; i++) {
      approvals = (await (await adminApi('GET', '/api/approvals')).json()).data.approvals;
      if (approvals.length > 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(approvals.length, 1);
    assert.match(approvals[0].diffPreview, /-original line/);
    assert.match(approvals[0].diffPreview, /\+bad change/);
    await adminApi('POST', '/api/approvals/resolve', { id: approvals[0].id, decision: 'deny', reason: '不要改成 bad' });
    const deniedJson = await (await pendingDenyPromise).json();
    assert.equal(deniedJson.result.isError, true);
    assert.match(deniedJson.result.content[0].text, /USER_REJECTED/);
    assert.match(deniedJson.result.content[0].text, /不要改成 bad/);
    assert.equal(fs.readFileSync(path.join(ws1, 'doc.txt'), 'utf8'), 'original line\n');

    // Now approve
    const pendingApprovePromise = mcpRpc({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'edit_file', arguments: { path: 'doc.txt', target: 'original line', replacement: 'approved line' } },
    }, { sessionId: sid });
    approvals = [];
    for (let i = 0; i < 30; i++) {
      approvals = (await (await adminApi('GET', '/api/approvals')).json()).data.approvals;
      if (approvals.length > 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(approvals.length, 1);
    await adminApi('POST', '/api/approvals/resolve', { id: approvals[0].id, decision: 'approve' });
    const approvedJson = await (await pendingApprovePromise).json();
    assert.equal(approvedJson.result.isError, undefined);
    assert.equal(fs.readFileSync(path.join(ws1, 'doc.txt'), 'utf8'), 'approved line\n');
    await adminApi('POST', '/api/config', { workspace: { requireApproval: 'off' } });

    // 7. OAuth bilingual consent + one-click panel approval + per-client maxMode & audit attribution
    const reg = await (await fetch(`${mcpBase}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude Web', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    })).json();
    const { verifier, challenge } = makePkce();
    const authUrl = new URL(`${mcpBase}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', reg.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://claude.ai/api/mcp/auth_callback');
    authUrl.searchParams.set('state', 'st-1');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const zhConsent = await fetch(authUrl, { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } });
    const zhHtml = await zhConsent.text();
    assert.match(zhHtml, /授权访问本地工作区/);
    const nonce = zhHtml.match(/name="nonce" value="([^"]+)"/)[1];

    const pendingList = (await (await adminApi('GET', '/api/oauth/pending')).json()).data.pending;
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0].nonce, nonce);

    // One-click approve from admin panel (zero Owner Token paste!)
    const resolveRes = await adminApi('POST', '/api/oauth/pending/resolve', { nonce, decision: 'approve' });
    assert.equal(resolveRes.status, 200);
    const pollStatus = await (await fetch(`${mcpBase}/oauth/authorize/status?nonce=${encodeURIComponent(nonce)}`)).json();
    assert.equal(pollStatus.status, 'completed');
    const cbUrl = new URL(pollStatus.redirectLocation);
    const authCode = cbUrl.searchParams.get('code');
    assert.ok(authCode);

    const tok = await (await fetch(`${mcpBase}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: verifier,
      }),
    })).json();
    assert.ok(tok.access_token);

    // Restrict Claude Web client to maxMode=readonly while global mode is write!
    await adminApi('POST', '/api/oauth/client-mode', { clientId: reg.client_id, maxMode: 'readonly' });
    const claudeTools = await (await mcpRpc({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, { token: tok.access_token })).json();
    assert.equal(claudeTools.result.tools.some((t) => t.name === 'write_file'), false);
    const claudeWrite = await (await mcpRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'write_file', arguments: { path: 'x.txt', content: 'no' } } }, { token: tok.access_token })).json();
    assert.equal(claudeWrite.result.isError, true);
    assert.match(claudeWrite.result.content[0].text, /READ_ONLY_MODE/);

    // Audit records Claude Web attribution!
    const audit = (await (await adminApi('GET', '/api/audit?limit=10')).json()).data.entries;
    assert.ok(audit.some((e) => e.clientName === 'Claude Web' && e.clientId === reg.client_id));

    // 8. Directory browser & Starter prompt & SSE stream
    const dirs = (await (await adminApi('GET', `/api/fs/dirs?path=${encodeURIComponent(ws1)}`)).json()).data;
    assert.ok(dirs.entries.some((d) => d.name === 'subdir'));

    const starter = (await (await adminApi('GET', '/api/starter-prompt')).json()).data;
    assert.match(starter.prompt, /LocalMCP/);
    assert.match(starter.prompt, /read_many_files/);

    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${panelUrl}/api/events`, {
      headers: { 'x-localmcp-admin': adminToken },
      signal: sseCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: status/);
    sseCtrl.abort();

    // 9. Kill Switch aborts in-flight command, pauses MCP, and drops mode to readonly
    await adminApi('POST', '/api/mode', { mode: 'full' });
    const longCmd = mcpRpc({
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'run_command', arguments: { command: 'node -e "setTimeout(() => console.log(1), 15000)"', timeoutMs: 20000 } },
    });
    // Wait briefly for command to register in activeCalls
    for (let i = 0; i < 30; i++) {
      const st = (await (await adminApi('GET', '/api/status')).json()).data;
      if (st.activeCalls && st.activeCalls.length > 0) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const killRes = await (await adminApi('POST', '/api/mcp/kill-switch', {})).json();
    assert.equal(killRes.data.status.mode, 'readonly');
    assert.equal(killRes.data.status.mcp.paused, true);
    const killedOut = await (await longCmd).json();
    assert.match(killedOut.result.content[0].text, /"aborted": true|"ok": false/);
  } finally {
    await host.close();
  }

  // Verify loadConfig after reboot always recovers sandbox=true & sensitiveFilter=true
  const loaded = loadConfig(stateDir);
  assert.equal(loaded.config.workspace.sandbox, true);
  assert.equal(loaded.config.workspace.sensitiveFilter, true);
  fs.rmSync(base, { recursive: true, force: true });
});

test('TunnelSupervisor supports tailscale mode and emits onUrlChanged on reconnect', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-v03-ts-'));
  let urlChangeEvent = null;
  let seq = 0;

  const sup = new TunnelSupervisor({
    stateDir: base,
    targetPort: 8766,
    tunnelMode: 'tailscale',
    monitorIntervalMs: 50,
    onUrlChanged: (evt) => { urlChangeEvent = evt; },
    createTailscaleManager: () => ({
      running: false,
      recentLogs: ['tailscale funnel ready'],
      isRunning() { return this.running; },
      async start() {
        seq++;
        this.running = true;
        return { ok: true, data: { mode: 'tailscale', publicBaseUrl: `https://node-${seq}.tailnet.ts.net` } };
      },
      async stop() { this.running = false; },
    }),
  });

  try {
    const first = await sup.startInitial();
    assert.equal(first.ok, true);
    assert.equal(first.provider, 'tailscale-funnel');
    assert.equal(first.publicMcpUrl, 'https://node-1.tailnet.ts.net/mcp');

    sup.requestReconnect('test-rotate');
    for (let i = 0; i < 40 && !urlChangeEvent; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(urlChangeEvent);
    assert.equal(urlChangeEvent.previousBaseUrl, 'https://node-1.tailnet.ts.net');
    assert.equal(urlChangeEvent.publicMcpUrl, 'https://node-2.tailnet.ts.net/mcp');
  } finally {
    await sup.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('CLI daemon start/status/logs/stop and pause/resume/kill/--ttl work end-to-end', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-v03-daemon-'));
  const ws = path.join(base, 'ws');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws, { recursive: true });

  try {
    let r = await runCli([
      'daemon', 'start',
      '--state-dir', stateDir,
      '--panel-port', '0',
      '--port', '0',
      '--workspace', ws,
      '--tunnel', 'none',
      '--save',
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /已在后台启动/);

    r = await runCli(['daemon', 'status', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /后台运行中/);

    r = await runCli(['mode', 'write', '--ttl', '15', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /临时放权/);

    r = await runCli(['pause', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /已暂停响应/);

    r = await runCli(['resume', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /已恢复响应/);

    r = await runCli(['kill', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /紧急熔断/);

    r = await runCli(['daemon', 'logs', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /LocalMCP/);

    r = await runCli(['daemon', 'stop', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /优雅关闭/);

    // Wait briefly for daemon shutdown cleanup
    await new Promise((resolve) => setTimeout(resolve, 400));
    const stAfter = await runCli(['daemon', 'status', '--state-dir', stateDir]);
    assert.match(stAfter.stdout, /未运行|无法连接/);
  } finally {
    // Ensure cleanup if anything remained
    await runCli(['daemon', 'stop', '--state-dir', stateDir]).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 250));
    fs.rmSync(base, { recursive: true, force: true });
  }
});
