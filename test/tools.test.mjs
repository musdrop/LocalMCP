import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createWorkspaceTools,
  resolveSafePath,
  checkCommandBlocked,
  makeToolError,
} from '../src/tools.mjs';

let base;
let ws;
let ws2;
let outside;
let stateDir;

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-tools-test-'));
  ws = path.join(base, 'workspace');
  ws2 = path.join(base, 'workspace-two');
  outside = path.join(base, 'outside');
  stateDir = path.join(base, 'state');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n\nhello localmcp\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'export const answer = 42;\n// TODO: improve\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'brackets.txt'), 'value [a] literal\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'index.js'), 'hello localmcp should be skipped\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.git', 'config'), 'hello localmcp should be skipped\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'binary.bin'), Buffer.from([0, 1, 2, 3, 104, 101, 108, 108, 111]));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET-OUTSIDE-WORKSPACE\n', 'utf8');
  fs.writeFileSync(path.join(ws2, 'README2.md'), '# Workspace Two\n\nhello second workspace\n', 'utf8');
});

after(() => {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('createWorkspaceTools validates workspace and mode', () => {
  assert.throws(() => createWorkspaceTools({ workspaceDir: path.join(base, 'nope') }), /does not exist/);
  assert.throws(() => createWorkspaceTools({ workspaceDir: ws, mode: 'admin' }), /Invalid mode/);
  assert.throws(() => createWorkspaceTools({ workspaceDir: path.join(ws, 'README.md') }), /not a directory/);
});

test('readonly mode advertises only read tools and blocks mutations', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });
  assert.deepEqual(tools.listTools().map((t) => t.name), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info']);

  const info = await tools.execute('workspace_info', {});
  assert.equal(info.result.mode, 'readonly');
  assert.equal(info.result.allowWrite, false);
  assert.equal(info.result.allowShell, false);

  const read = await tools.execute('read_file', { path: 'README.md' });
  assert.equal(read.result.ok, true);
  assert.match(read.result.content, /1: # Demo/);

  await assert.rejects(
    () => tools.execute('write_file', { path: 'new.txt', content: 'x' }),
    (e) => e.code === 'READ_ONLY_MODE'
  );
  await assert.rejects(
    () => tools.execute('edit_file', { path: 'README.md', target: 'Demo', replacement: 'Changed' }),
    (e) => e.code === 'READ_ONLY_MODE'
  );
  await assert.rejects(
    () => tools.execute('run_command', { command: 'echo hi' }),
    (e) => e.code === 'SHELL_DISABLED'
  );
  await assert.rejects(
    () => tools.execute('nope', {}),
    (e) => e.code === 'UNKNOWN_TOOL' && e.rpcCode === -32602
  );
});

test('path sandbox rejects traversal, absolute outside paths and symlink escape', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir });

  await assert.rejects(() => tools.execute('read_file', { path: '../outside/secret.txt' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  await assert.rejects(() => tools.execute('read_file', { path: path.join(outside, 'secret.txt') }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  await assert.rejects(() => tools.execute('write_file', { path: '../outside/pwned.txt', content: 'no' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  await assert.rejects(() => tools.execute('read_file', { path: 'bad\u0000name' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(fs.existsSync(path.join(outside, 'pwned.txt')), false);

  assert.throws(() => resolveSafePath(ws, '../outside'), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');

  // Symlink / junction escape (skipped if the platform refuses to create links for this user).
  const linkPath = path.join(ws, 'escape-link');
  let linked = false;
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch (_) { linked = false; }
  if (linked) {
    await assert.rejects(() => tools.execute('read_file', { path: 'escape-link/secret.txt' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
    fs.unlinkSync(linkPath);
  }
});

test('write mode writes and edits files, logs an audit diff and has no shell tool', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  assert.deepEqual(tools.listTools().map((t) => t.name), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'workspace_info']);

  const w = await tools.execute('write_file', { path: 'nested/dir/hello.txt', content: 'hello world\nsecond line\n' });
  assert.equal(w.result.ok, true);
  assert.equal(w.result.bytesWritten, 24);
  assert.equal(fs.readFileSync(path.join(ws, 'nested/dir/hello.txt'), 'utf8'), 'hello world\nsecond line\n');

  const e = await tools.execute('edit_file', { path: 'nested/dir/hello.txt', target: 'world', replacement: 'LocalMCP' });
  assert.equal(e.result.ok, true);
  assert.equal(e.result.matchCount, 1);
  assert.match(fs.readFileSync(path.join(ws, 'nested/dir/hello.txt'), 'utf8'), /hello LocalMCP/);

  await assert.rejects(
    () => tools.execute('edit_file', { path: 'nested/dir/hello.txt', target: 'missing-text', replacement: 'x' }),
    (err) => err.code === 'TARGET_NOT_FOUND'
  );
});

test('write mode hides run_command and refuses to execute it', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  assert.equal(tools.allowShell, false);
  await assert.rejects(
    () => tools.execute('run_command', { command: 'echo nope' }),
    (err) => err.code === 'SHELL_DISABLED'
  );
});

test('full mode runs commands in the workspace and blocks destructive patterns', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'full', stateDir });
  const names = tools.listTools().map((t) => t.name);
  assert.ok(names.includes('run_command'));
  assert.equal(tools.allowShell, true);

  const r = await tools.execute('run_command', { command: 'echo localmcp-cmd-ok' });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.exitCode, 0);
  assert.match(r.result.stdout, /localmcp-cmd-ok/);

  await assert.rejects(
    () => tools.execute('run_command', { command: 'echo x', cwd: '../outside' }),
    (e) => e.code === 'PATH_OUTSIDE_WORKSPACE'
  );
  await assert.rejects(
    () => tools.execute('run_command', { command: 'rm -rf /' }),
    (e) => e.code === 'COMMAND_BLOCKED'
  );
  assert.ok(checkCommandBlocked('shutdown -h now'));
  assert.equal(checkCommandBlocked('echo shutdown is a word'), null);
  assert.equal(checkCommandBlocked('npm run format'), null);
});

test('list_dir and search_files walk the workspace with skips and caps', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });

  const list = await tools.execute('list_dir', { path: '.', depth: 2 });
  const listed = list.result.entries.map((e) => e.path);
  assert.ok(listed.includes('README.md'));
  assert.ok(listed.includes('src/'));
  assert.ok(listed.includes('src/app.js'));
  assert.ok(!listed.some((p) => p.startsWith('node_modules')));
  assert.ok(!listed.some((p) => p.startsWith('.git')));

  const search = await tools.execute('search_files', { pattern: 'TODO: improve' });
  assert.equal(search.result.ok, true);
  assert.equal(search.result.matches.length, 1);
  assert.equal(search.result.matches[0].path, 'src/app.js');

  const skipped = await tools.execute('search_files', { pattern: 'should be skipped' });
  assert.equal(skipped.result.matches.length, 0);

  const literal = await tools.execute('search_files', { pattern: '[' });
  assert.ok(literal.result.matches.some((m) => m.path === 'src/brackets.txt'));

  const binary = await tools.execute('search_files', { pattern: 'hello' });
  assert.ok(!binary.result.matches.some((m) => m.path === 'binary.bin'));

  const limited = await tools.execute('search_files', { pattern: 'hello', maxResults: 1 });
  assert.equal(limited.result.matches.length, 1);
  assert.equal(limited.result.truncated, true);
});

test('read_file enforces ranges and rejects binary / missing files', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });
  const r = await tools.execute('read_file', { path: 'README.md', startLine: 1, endLine: 1 });
  assert.equal(r.result.content, '1: # Demo');
  assert.equal(r.result.endLine, 1);

  const range = await tools.execute('read_file', { path: 'README.md', startLine: 2, endLine: 3 });
  assert.equal(range.result.content, '2: \n3: hello localmcp');

  await assert.rejects(() => tools.execute('read_file', { path: 'binary.bin' }), (e) => e.code === 'BINARY_FILE');
  await assert.rejects(() => tools.execute('read_file', { path: 'missing.txt' }), (e) => e.code === 'FILE_NOT_FOUND');
});

test('audit log records calls with diff preview', () => {
  const auditFile = path.join(stateDir, 'mcp-audit.jsonl');
  assert.equal(fs.existsSync(auditFile), true);
  const entries = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const writeEntry = entries.find((e) => e.tool === 'write_file' && e.ok === true && e.mode === 'write');
  assert.ok(writeEntry);
  assert.match(writeEntry.diffPreview, /\+hello world/);
  const roEntry = entries.find((e) => e.tool === 'write_file' && e.ok === false);
  assert.ok(roEntry);
  assert.equal(roEntry.errorCode, 'READ_ONLY_MODE');
});

test('setMode hot-swaps the permission mode and tool list immediately', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'readonly', stateDir });
  assert.deepEqual(tools.listTools().map((t) => t.name), ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info']);

  assert.equal(tools.setMode('write'), 'write');
  assert.equal(tools.mode, 'write');
  assert.equal(tools.allowWrite, true);
  assert.equal(tools.allowShell, false);
  assert.ok(tools.listTools().some((t) => t.name === 'write_file'));
  assert.ok(!tools.listTools().some((t) => t.name === 'run_command'));
  const w = await tools.execute('write_file', { path: 'mode-hot/w.txt', content: 'hot switch works\n' });
  assert.equal(w.result.ok, true);

  assert.equal(tools.setMode('full'), 'full');
  assert.equal(tools.allowShell, true);
  assert.ok(tools.listTools().some((t) => t.name === 'run_command'));
  const run = await tools.execute('run_command', { command: 'echo hot-mode-full' });
  assert.equal(run.result.ok, true);
  assert.match(run.result.stdout, /hot-mode-full/);

  assert.equal(tools.setMode('readonly'), 'readonly');
  assert.ok(!tools.listTools().some((t) => t.name === 'write_file'));
  await assert.rejects(() => tools.execute('write_file', { path: 'mode-hot/w2.txt', content: 'no' }), (e) => e.code === 'READ_ONLY_MODE');
  await assert.rejects(() => tools.execute('run_command', { command: 'echo nope' }), (e) => e.code === 'SHELL_DISABLED');
  assert.throws(() => tools.setMode('everything'), /Invalid mode/);
  assert.equal(tools.mode, 'readonly');
});

test('setWorkspace hot-swaps the sandbox root and validates the target directory', async () => {
  const tools = createWorkspaceTools({ workspaceDir: ws, mode: 'write', stateDir });
  assert.equal(tools.root, srvRoot(ws));
  assert.equal(tools.initialRoot, srvRoot(ws));
  const first = await tools.execute('read_file', { path: 'README.md' });
  assert.match(first.result.content, /# Demo/);

  // invalid targets are rejected and leave the current root untouched
  assert.throws(() => tools.setWorkspace(path.join(base, 'does-not-exist')), (e) => e.code === 'WORKSPACE_NOT_FOUND');
  assert.throws(() => tools.setWorkspace(path.join(ws, 'README.md')), (e) => e.code === 'WORKSPACE_NOT_A_DIRECTORY');
  assert.throws(() => tools.setWorkspace('relative/path'), (e) => e.code === 'INVALID_WORKSPACE');
  assert.equal(tools.root, srvRoot(ws));

  assert.equal(tools.setWorkspace(ws2), srvRoot(ws2));
  assert.equal(tools.root, srvRoot(ws2));
  assert.equal(tools.initialRoot, srvRoot(ws));
  assert.equal(tools.mode, 'write'); // mode is preserved across workspace switches

  const info = await tools.execute('workspace_info', {});
  assert.equal(info.result.workspaceRoot, srvRoot(ws2));
  const second = await tools.execute('read_file', { path: 'README2.md' });
  assert.match(second.result.content, /hello second workspace/);
  const listed = await tools.execute('list_dir', { path: '.', depth: 1 });
  assert.ok(listed.result.entries.some((e) => e.path === 'README2.md'));
  assert.ok(!listed.result.entries.some((e) => e.path === 'README.md'));

  // the old root and outside paths are now outside the sandbox
  await assert.rejects(() => tools.execute('read_file', { path: path.join(ws, 'README.md') }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  await assert.rejects(() => tools.execute('read_file', { path: '../outside/secret.txt' }), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE');
  const w = await tools.execute('write_file', { path: 'SUB/new.txt', content: 'written in ws2\n' });
  assert.equal(w.result.ok, true);
  assert.equal(fs.readFileSync(path.join(ws2, 'SUB', 'new.txt'), 'utf8'), 'written in ws2\n');

  // audit entries record the workspace root used for each call
  const entries = fs.readFileSync(path.join(stateDir, 'mcp-audit.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const ws2Write = entries.find((e) => e.tool === 'write_file' && e.workspace === srvRoot(ws2) && e.ok === true && e.argsSummary.includes('SUB/new.txt'));
  assert.ok(ws2Write);
});

function srvRoot(dir) {
  return fs.realpathSync(dir);
}
