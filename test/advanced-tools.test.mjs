import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceTools } from '../src/tools.mjs';

let base;
let ws;
let stateDir;

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-advanced-tools-'));
  ws = path.join(base, 'workspace');
  // State directory inside the workspace: verifies that tokens/OAuth/audit/runtime
  // files stay protected even when the workspace root contains them.
  stateDir = path.join(ws, '.localmcp');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'certs'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.ssh'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(ws, 'README.md'), '# Advanced Tools\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'export const value = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'app copy.js'), 'export const other = 2;\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET_TOKEN=super-secret\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env.example'), 'SECRET_TOKEN=replace-me\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env.local'), 'SECRET_LOCAL=yes\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.git', 'config'), '[remote "origin"] url = https://token@example.com/repo.git\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.ssh', 'id_rsa'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'certs', 'server.pem'), '-----BEGIN CERTIFICATE-----\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'certs', 'public.txt'), 'certificate notes\n', 'utf8');
  fs.writeFileSync(path.join(stateDir, 'owner-token.txt'), 'state-secret-owner-token\n', 'utf8');
});

after(() => {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('sensitive paths are blocked by default for read/write/edit/search/list/info/find', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir });

  for (const p of ['.env', '.env.local', '.git/config', '.ssh/id_rsa', 'certs/server.pem', '.localmcp/owner-token.txt']) {
    await assert.rejects(() => tools.execute('read_file', { path: p }), (e) => e.code === 'SENSITIVE_PATH');
  }
  // Templates and public files are still readable.
  const example = await tools.execute('read_file', { path: '.env.example' });
  assert.match(example.result.content, /replace-me/);
  const note = await tools.execute('read_file', { path: 'certs/public.txt' });
  assert.match(note.result.content, /certificate notes/);

  await assert.rejects(() => tools.execute('write_file', { path: '.env', content: 'changed' }), (e) => e.code === 'SENSITIVE_PATH');
  await assert.rejects(() => tools.execute('write_file', { path: '.localmcp/new.txt', content: 'x' }), (e) => e.code === 'SENSITIVE_PATH');
  await assert.rejects(() => tools.execute('edit_file', { path: '.env', target: 'super-secret', replacement: 'x' }), (e) => e.code === 'SENSITIVE_PATH');
  await assert.rejects(() => tools.execute('get_file_info', { path: '.env' }), (e) => e.code === 'SENSITIVE_PATH');

  const listed = await tools.execute('list_dir', { path: '.', depth: 3 });
  const paths = listed.result.entries.map((e) => e.path);
  assert.ok(paths.includes('.env.example'));
  assert.ok(!paths.includes('.env'));
  assert.ok(!paths.includes('.env.local'));
  assert.ok(!paths.some((p) => p.startsWith('.git') || p.startsWith('.ssh')));
  assert.ok(!paths.includes('certs/server.pem'));
  assert.ok(paths.includes('certs/public.txt'));
  assert.ok(!paths.some((p) => p.startsWith('.localmcp')));

  const search = await tools.execute('search_files', { pattern: 'super-secret|state-secret-owner-token|PRIVATE KEY|token@example' });
  assert.equal(search.result.matches.length, 0, 'search must not leak sensitive files');

  const found = await tools.execute('find_files', { pattern: '**/*' });
  assert.ok(!found.result.matches.some((p) => p.includes('.env') && !p.endsWith('.env.example')));
  assert.ok(!found.result.matches.some((p) => p.startsWith('.git/') || p.startsWith('.ssh/') || p === 'certs/server.pem' || p.startsWith('.localmcp/')));

  const info = await tools.execute('workspace_info', {});
  assert.equal(info.result.sensitivePathsProtected, true);
  assert.equal(tools.sensitiveFilter, true);
});

test('--allow-sensitive disables the whole privacy filter, including the LocalMCP state directory', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir, allowSensitive: true });
  const env = await tools.execute('read_file', { path: '.env' });
  assert.match(env.result.content, /super-secret/);
  const git = await tools.execute('read_file', { path: '.git/config' });
  assert.match(git.result.content, /token@example/);

  // Explicit opt-out also exposes the state directory (tokens/owner-token/runtime).
  const stateToken = await tools.execute('read_file', { path: '.localmcp/owner-token.txt' });
  assert.match(stateToken.result.content, /state-secret-owner-token/);
  const writeState = await tools.execute('write_file', { path: '.localmcp/evil.txt', content: 'x' });
  assert.equal(writeState.result.ok, true);
  fs.unlinkSync(path.join(ws, '.localmcp', 'evil.txt'));
  const listed = await tools.execute('list_dir', { path: '.', depth: 3 });
  assert.ok(listed.result.entries.some((e) => e.path.startsWith('.localmcp')));
  assert.equal(tools.sensitiveFilter, false);
});

test('find_files supports globs, substrings and caps; get_file_info returns metadata and SHA-256', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });

  const js = await tools.execute('find_files', { pattern: '**/*.js' });
  assert.deepEqual([...js.result.matches].sort(), ['src/app copy.js', 'src/app.js'].sort());

  const md = await tools.execute('find_files', { pattern: '*.md' });
  assert.deepEqual(md.result.matches, ['README.md']);

  const nestedMd = await tools.execute('find_files', { pattern: '**/*.md' });
  assert.ok(nestedMd.result.matches.includes('README.md'));

  const sub = await tools.execute('find_files', { pattern: 'app', path: 'src' });
  assert.deepEqual([...sub.result.matches].sort(), ['src/app copy.js', 'src/app.js'].sort());

  const limited = await tools.execute('find_files', { pattern: '**/*.js', maxResults: 1 });
  assert.equal(limited.result.matches.length, 1);
  assert.equal(limited.result.truncated, true);

  const content = fs.readFileSync(path.join(ws, 'src', 'app.js'));
  const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
  const info = await tools.execute('get_file_info', { path: 'src/app.js' });
  assert.equal(info.result.type, 'file');
  assert.equal(info.result.size, content.length);
  assert.equal(info.result.sha256, expectedHash);
  assert.ok(info.result.mtimeMs > 0);

  const dirInfo = await tools.execute('get_file_info', { path: 'src' });
  assert.equal(dirInfo.result.type, 'directory');
  await assert.rejects(() => tools.execute('get_file_info', { path: 'missing.txt' }), (e) => e.code === 'FILE_NOT_FOUND');
});

test('apply_patch validates all changes first and supports create/replace/delete with SHA-256 baselines', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  assert.ok(tools.listTools().some((t) => t.name === 'apply_patch'));

  // create + replace across files, validated together
  let r = await tools.execute('apply_patch', {
    changes: [
      { type: 'create', path: 'patched/new.txt', content: 'hello\nworld\n' },
      { type: 'create', path: 'patched/second.txt', content: 'second\n' },
    ],
  });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.count, 2);
  assert.equal(fs.readFileSync(path.join(ws, 'patched/new.txt'), 'utf8'), 'hello\nworld\n');

  const shaNew = crypto.createHash('sha256').update(fs.readFileSync(path.join(ws, 'patched/new.txt'))).digest('hex');

  // stale baseline is rejected and nothing changes
  await assert.rejects(
    () => tools.execute('apply_patch', {
      changes: [{ type: 'replace', path: 'patched/new.txt', oldText: 'world', newText: 'there', expectedSha256: '0'.repeat(64) }],
    }),
    (e) => e.code === 'SHA256_MISMATCH'
  );
  assert.equal(fs.readFileSync(path.join(ws, 'patched/new.txt'), 'utf8'), 'hello\nworld\n');

  // ambiguous oldText rejected; valid baseline replace works
  await assert.rejects(
    () => tools.execute('apply_patch', {
      changes: [{ type: 'replace', path: 'patched/new.txt', oldText: 'l', newText: 'L' }],
    }),
    (e) => e.code === 'PATCH_TARGET_AMBIGUOUS'
  );
  r = await tools.execute('apply_patch', {
    changes: [{ type: 'replace', path: 'patched/new.txt', oldText: 'world', newText: 'LocalMCP', expectedSha256: shaNew }],
  });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.applied[0].beforeSha256, shaNew);
  assert.equal(fs.readFileSync(path.join(ws, 'patched/new.txt'), 'utf8'), 'hello\nLocalMCP\n');

  // all-or-nothing validation: a later invalid change prevents earlier valid ones from applying
  await assert.rejects(
    () => tools.execute('apply_patch', {
      changes: [
        { type: 'replace', path: 'patched/new.txt', oldText: 'hello', newText: 'HELLO' },
        { type: 'replace', path: 'patched/second.txt', oldText: 'does-not-exist', newText: 'x' },
      ],
    }),
    (e) => e.code === 'PATCH_TARGET_NOT_FOUND'
  );
  assert.equal(fs.readFileSync(path.join(ws, 'patched/new.txt'), 'utf8'), 'hello\nLocalMCP\n');

  // duplicate paths rejected
  await assert.rejects(
    () => tools.execute('apply_patch', {
      changes: [
        { type: 'replace', path: 'patched/second.txt', oldText: 'second', newText: 'one' },
        { type: 'delete', path: 'patched/second.txt' },
      ],
    }),
    (e) => e.code === 'DUPLICATE_PATCH_PATH'
  );

  // delete with baseline hash
  const shaSecond = crypto.createHash('sha256').update(fs.readFileSync(path.join(ws, 'patched/second.txt'))).digest('hex');
  r = await tools.execute('apply_patch', {
    changes: [{ type: 'delete', path: 'patched/second.txt', expectedSha256: shaSecond }],
  });
  assert.equal(r.result.ok, true);
  assert.equal(fs.existsSync(path.join(ws, 'patched/second.txt')), false);

  // sensitive files and state directory cannot be patched
  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'replace', path: '.env', oldText: 'super-secret', newText: 'x' }] }),
    (e) => e.code === 'SENSITIVE_PATH'
  );
  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'delete', path: '.localmcp/owner-token.txt' }] }),
    (e) => e.code === 'SENSITIVE_PATH'
  );

  // audit diff preview is populated for apply_patch
  const auditLines = fs.readFileSync(path.join(stateDir, 'mcp-audit.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const patchEntry = auditLines.reverse().find((e) => e.tool === 'apply_patch' && e.ok === true);
  assert.ok(patchEntry);
  assert.match(patchEntry.argsSummary, /changes=/);
  assert.ok(patchEntry.diffPreview && patchEntry.diffPreview.length > 0);
});

test('apply_patch rolls back already-applied changes when a later filesystem write fails', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  fs.writeFileSync(path.join(ws, 'rollback.txt'), 'original\n', 'utf8');

  const realRename = fs.renameSync;
  let renameCalls = 0;
  fs.renameSync = (...args) => {
    renameCalls += 1;
    if (renameCalls === 2) throw new Error('simulated disk failure');
    return realRename(...args);
  };
  try {
    await assert.rejects(
      () => tools.execute('apply_patch', {
        changes: [
          { type: 'replace', path: 'rollback.txt', oldText: 'original', newText: 'changed' },
          { type: 'create', path: 'rollback-new.txt', content: 'new file\n' },
        ],
      }),
      (e) => e.code === 'PATCH_APPLY_FAILED'
    );
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(fs.readFileSync(path.join(ws, 'rollback.txt'), 'utf8'), 'original\n');
  assert.equal(fs.existsSync(path.join(ws, 'rollback-new.txt')), false);
});

test('apply_patch is hidden and rejected in readonly mode', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });
  assert.ok(!tools.listTools().some((t) => t.name === 'apply_patch'));
  await assert.rejects(
    () => tools.execute('apply_patch', { changes: [{ type: 'create', path: 'x.txt', content: 'x' }] }),
    (e) => e.code === 'READ_ONLY_MODE'
  );
});

test('write_file and edit_file support expectedSha256 optimistic locks', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  const p = 'optimistic.txt';
  await tools.execute('write_file', { path: p, content: 'v1\n' });
  const sha1 = crypto.createHash('sha256').update('v1\n').digest('hex');

  await assert.rejects(
    () => tools.execute('write_file', { path: p, content: 'v2\n', expectedSha256: 'f'.repeat(64) }),
    (e) => e.code === 'SHA256_MISMATCH'
  );
  assert.equal(fs.readFileSync(path.join(ws, p), 'utf8'), 'v1\n');

  const w = await tools.execute('write_file', { path: p, content: 'v2\n', expectedSha256: sha1 });
  assert.equal(w.result.ok, true);
  const sha2 = crypto.createHash('sha256').update('v2\n').digest('hex');

  await assert.rejects(
    () => tools.execute('edit_file', { path: p, target: 'v2', replacement: 'v3', expectedSha256: sha1 }),
    (e) => e.code === 'SHA256_MISMATCH'
  );
  const e = await tools.execute('edit_file', { path: p, target: 'v2', replacement: 'v3', expectedSha256: sha2 });
  assert.equal(e.result.ok, true);
  assert.equal(fs.readFileSync(path.join(ws, p), 'utf8'), 'v3\n');

  await assert.rejects(
    () => tools.execute('write_file', { path: 'brand-new-with-hash.txt', content: 'x', expectedSha256: sha2 }),
    (err) => err.code === 'SHA256_MISMATCH'
  );
  assert.equal(fs.existsSync(path.join(ws, 'brand-new-with-hash.txt')), false);
});

test('sensitive aliases with trailing dot/space or NTFS stream suffix are blocked', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir });
  // On POSIX these are odd-but-valid names; we still normalize before matching.
  // On Windows the path syntax guard rejects the stream/trailing-dot forms.
  await assert.rejects(
    () => tools.execute('read_file', { path: '.env::$data' }),
    (e) => e.code === 'SENSITIVE_PATH' || e.code === 'PATH_OUTSIDE_WORKSPACE'
  );
  if (process.platform === 'win32') {
    await assert.rejects(() => tools.execute('read_file', { path: '.env ' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE' || e.code === 'SENSITIVE_PATH');
    await assert.rejects(() => tools.execute('read_file', { path: 'CON.txt' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
    await assert.rejects(() => tools.execute('read_file', { path: 'sub./file.txt' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  }
});

test('edit_file requires a unique match by default, supports replaceAll, CRLF normalization and suggestions', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });

  await tools.execute('write_file', { path: 'edit/multi.txt', content: 'foo bar\nfoo baz\n' });
  await assert.rejects(
    () => tools.execute('edit_file', { path: 'edit/multi.txt', target: 'foo', replacement: 'X' }),
    (e) => e.code === 'TARGET_NOT_UNIQUE' && /occurs 2 times/.test(e.message) && /match at line 1/.test(e.message) && /match at line 2/.test(e.message)
  );
  assert.equal(fs.readFileSync(path.join(ws, 'edit/multi.txt'), 'utf8'), 'foo bar\nfoo baz\n');

  let r = await tools.execute('edit_file', { path: 'edit/multi.txt', target: 'foo', replacement: 'X', replaceAll: true });
  assert.equal(r.result.matchCount, 2);
  assert.equal(r.result.replaceAll, true);
  assert.equal(fs.readFileSync(path.join(ws, 'edit/multi.txt'), 'utf8'), 'X bar\nX baz\n');

  await tools.execute('write_file', { path: 'edit/unique.txt', content: 'alpha\nbeta\ngamma\n' });
  r = await tools.execute('edit_file', { path: 'edit/unique.txt', target: 'alpha\nbeta', replacement: 'alpha\nBETA' });
  assert.equal(r.result.matchCount, 1);
  assert.equal(fs.readFileSync(path.join(ws, 'edit/unique.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');

  await assert.rejects(
    () => tools.execute('edit_file', { path: 'edit/unique.txt', target: 'alpha\ndelta', replacement: 'x' }),
    (e) => e.code === 'TARGET_NOT_FOUND' && /Closest lines/.test(e.message) && /line 1/.test(e.message)
  );

  // LF-only target text matches a CRLF file and the CRLF line endings are preserved.
  fs.writeFileSync(path.join(ws, 'edit', 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n', 'utf8');
  r = await tools.execute('edit_file', { path: 'edit/crlf.txt', target: 'one\ntwo', replacement: 'ONE\nTWO' });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.eolNormalized, true);
  assert.equal(fs.readFileSync(path.join(ws, 'edit/crlf.txt'), 'utf8'), 'ONE\r\nTWO\r\nthree\r\n');
});

test('read_file truncates extremely long lines and note/list tools expose honest annotations', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir });
  fs.writeFileSync(path.join(ws, 'longline.txt'), 'short\n' + 'x'.repeat(5000) + '\nlast\n', 'utf8');
  const r = await tools.execute('read_file', { path: 'longline.txt' });
  assert.match(r.result.content, /^1: short/m);
  assert.match(r.result.content, /2: x{2000}\.\.\. \[line truncated, 5000 chars total\]/);
  assert.match(r.result.content, /3: last/);
  assert.ok(r.result.content.length < 3000);

  const defs = Object.fromEntries(tools.listTools().map((t) => [t.name, t]));
  assert.equal(defs.read_file.annotations.readOnlyHint, true);
  assert.equal(defs.list_dir.annotations.readOnlyHint, true);
  assert.equal(defs.write_file.annotations.readOnlyHint, false);
  assert.equal(defs.write_file.annotations.destructiveHint, true);
  assert.equal(defs.edit_file.annotations.readOnlyHint, false);
  assert.equal(defs.apply_patch.annotations.destructiveHint, true);
  assert.equal(defs.run_command.annotations.destructiveHint, true);
  assert.equal(defs.run_command.annotations.openWorldHint, true);
});

test('search_files supports include/exclude/caseSensitive/literal/filesOnly filters', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });
  fs.mkdirSync(path.join(ws, 'search', 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'search', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'search', 'src', 'a.js'), 'const Needle = 1;\nconst needle = 2;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'search', 'src', 'b.txt'), 'needle text\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'search', 'dist', 'c.js'), 'needle built\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'search', 'literal.txt'), 'axb\na.b\n', 'utf8');

  // default case-sensitive: lowercase only (3 hits), no Needle
  let r = await tools.execute('search_files', { pattern: 'needle', path: 'search' });
  assert.equal(r.result.totalReturned, 3);
  assert.ok(!r.result.matches.some((m) => m.text.includes('Needle')));

  // case-insensitive: all 4
  r = await tools.execute('search_files', { pattern: 'needle', path: 'search', caseSensitive: false });
  assert.equal(r.result.totalReturned, 4);

  // include/exclude over workspace-relative paths
  r = await tools.execute('search_files', { pattern: 'needle', path: '.', include: ['search/**/*.js'], exclude: ['search/dist/**'] });
  assert.deepEqual(r.result.matches.map((m) => `${m.path}:${m.line}`), ['search/src/a.js:2']);

  r = await tools.execute('search_files', { pattern: 'NEEDLE', path: '.', include: ['search/**/*.js'], caseSensitive: false, filesOnly: true });
  assert.deepEqual(r.result.files, ['search/dist/c.js', 'search/src/a.js']);
  assert.equal(r.result.totalReturned, 2);

  // literal vs regex
  r = await tools.execute('search_files', { pattern: 'a.b', path: 'search/literal.txt' });
  assert.equal(r.result.matches.length, 2);
  r = await tools.execute('search_files', { pattern: 'a.b', path: 'search/literal.txt', literal: true });
  assert.equal(r.result.matches.length, 1);
  assert.equal(r.result.matches[0].line, 2);
});

test('search_files runs in a worker and times out catastrophic regexes without blocking the event loop', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });
  fs.writeFileSync(path.join(ws, 'search', 'redos.txt'), 'a'.repeat(30) + 'b\n', 'utf8');
  const started = Date.now();
  let ticks = 0;
  const interval = setInterval(() => { ticks += 1; }, 20);
  try {
    await assert.rejects(
      () => tools.execute('search_files', { pattern: '(a+)+$', path: 'search/redos.txt', timeoutMs: 200 }),
      (e) => e.code === 'SEARCH_TIMEOUT'
    );
  } finally {
    clearInterval(interval);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 150 && elapsed < 1500, `expected timeout near 200ms, took ${elapsed}ms`);
  assert.ok(ticks >= 2, 'main event loop must keep ticking while the search worker runs');
});

test('sandboxDisabled allows arbitrary local paths and can be toggled at runtime; sensitive filter stays independent', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  const outsideFile = path.join(base, 'outside-sandbox-check.txt');
  fs.writeFileSync(outsideFile, 'outside content\n', 'utf8');
  const outsideDir = path.join(base, 'outside-env');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, '.env'), 'OUTSIDE_SECRET=1\n', 'utf8');

  await assert.rejects(() => tools.execute('read_file', { path: outsideFile }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');

  tools.setSandboxDisabled(true);
  assert.equal(tools.sandboxDisabled, true);
  let r = await tools.execute('read_file', { path: outsideFile });
  assert.match(r.result.content, /outside content/);
  const outsideNew = path.join(base, 'outside-created.txt');
  r = await tools.execute('write_file', { path: outsideNew, content: 'created outside\n' });
  assert.equal(r.result.ok, true);
  assert.equal(fs.readFileSync(outsideNew, 'utf8'), 'created outside\n');

  // Privacy filter is a separate layer and still blocks sensitive names while sandbox is off.
  await assert.rejects(() => tools.execute('read_file', { path: path.join(outsideDir, '.env') }), (e) => e.code === 'SENSITIVE_PATH');
  tools.setAllowSensitive(true);
  r = await tools.execute('read_file', { path: path.join(outsideDir, '.env') });
  assert.match(r.result.content, /OUTSIDE_SECRET/);

  tools.setSandboxDisabled(false);
  tools.setAllowSensitive(false);
  assert.equal(tools.sandboxDisabled, false);
  assert.equal(tools.allowSensitive, false);
  await assert.rejects(() => tools.execute('read_file', { path: outsideFile }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  await assert.rejects(() => tools.execute('read_file', { path: path.join(outsideDir, '.env') }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
});
