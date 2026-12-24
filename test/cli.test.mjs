import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startLocalMcp } from '../src/app.mjs';
import { readRuntimeState } from '../src/runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'src', 'cli.mjs');

function runCli(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], {
      cwd: root,
      timeout,
      windowsHide: true,
      env: { ...process.env, LOCALMCP_HOME: path.join(os.tmpdir(), 'localmcp-cli-nohome') },
    }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

test('CLI status/mode/use/doctor/reconnect drive the running instance; runtime.json is cleaned on close', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'localmcp-cli-test-'));
  const ws1 = path.join(base, 'workspace-one');
  const ws2 = path.join(base, 'workspace-two');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.writeFileSync(path.join(ws1, 'README.md'), '# One\n', 'utf8');
  fs.writeFileSync(path.join(ws2, 'README.md'), '# Two\n', 'utf8');

  const app = await startLocalMcp({ workspaceDir: ws1, stateDir, port: 0, mode: 'readonly', tunnel: 'none' });
  try {
    // runtime.json is written with the per-process admin token and server port
    const runtime = readRuntimeState(stateDir);
    assert.ok(runtime);
    assert.equal(runtime.port, app.info.port);
    assert.equal(runtime.adminToken, app.admin.adminToken);
    assert.equal(runtime.pid, process.pid);
    const runtimeFile = path.join(stateDir, 'runtime.json');
    assert.equal(fs.existsSync(runtimeFile), true);
    // CLI runtime is only an API credential, never the Owner Token
    assert.equal(JSON.stringify(runtime).includes(app.info.ownerToken), false);

    let r = await runCli(['status', '--json', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    let status = JSON.parse(r.stdout);
    assert.equal(status.workspaceRoot, fs.realpathSync(ws1));
    assert.equal(status.mode, 'readonly');
    assert.ok(status.tools.includes('find_files'));
    assert.ok(status.tools.includes('get_file_info'));
    assert.ok(!status.tools.includes('write_file'));
    assert.equal(status.tunnel.enabled, false);
    assert.equal(status.ownerToken, app.info.ownerToken);
    assert.equal(status.runtime.port, app.info.port);

    r = await runCli(['mode', 'write', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /write/);
    assert.match(r.stdout, /apply_patch/);
    assert.equal(app.tools.mode, 'write');

    r = await runCli(['use', ws2, '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /workspace-two/);
    assert.equal(app.tools.root, fs.realpathSync(ws2));

    r = await runCli(['status', '--json', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    status = JSON.parse(r.stdout);
    assert.equal(status.workspaceRoot, fs.realpathSync(ws2));
    assert.equal(status.defaultWorkspaceRoot, fs.realpathSync(ws1));
    assert.equal(status.mode, 'write');
    assert.ok(status.tools.includes('apply_patch'));
    assert.ok(!status.tools.includes('run_command'));

    r = await runCli(['mode', 'full', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /run_command/);
    assert.match(r.stdout, /完整模式/);

    r = await runCli(['mode', 'bogus', '--state-dir', stateDir]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /用法: localmcp mode/);

    r = await runCli(['sandbox', 'off', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /路径沙箱已关闭/);
    assert.equal(app.tools.sandboxDisabled, true);

    r = await runCli(['sensitive', 'off', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /敏感路径过滤已关闭/);
    assert.match(r.stdout, /警告/);
    assert.equal(app.tools.allowSensitive, true);

    r = await runCli(['status', '--json', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    let protStatus = JSON.parse(r.stdout);
    assert.equal(protStatus.sandboxEnabled, false);
    assert.equal(protStatus.sensitiveFilter, false);
    assert.equal(protStatus.stateDirProtected, false);

    r = await runCli(['sandbox', 'on', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(app.tools.sandboxDisabled, false);
    r = await runCli(['sensitive', 'on', '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(app.tools.allowSensitive, false);
    r = await runCli(['sandbox', 'bogus', '--state-dir', stateDir]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /用法: localmcp sandbox/);

    r = await runCli(['reconnect', '--state-dir', stateDir]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /TUNNEL_DISABLED/);

    r = await runCli(['doctor', '--json', '--workspace', ws2, '--state-dir', stateDir]);
    assert.equal(r.code, 0, r.stderr);
    const doctor = JSON.parse(r.stdout);
    const byName = Object.fromEntries(doctor.checks.map((c) => [c.name, c]));
    assert.equal(byName.node.status, 'PASS');
    assert.equal(byName.workspace.status, 'PASS');
    assert.equal(byName.stateDir.status, 'PASS');
    assert.equal(byName.running.status, 'PASS');
    assert.match(byName.running.detail, /mode=full/);

    r = await runCli(['status', '--state-dir', stateDir]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /公网 MCP URL/);
    assert.match(r.stdout, /本地管理面板/);
  } finally {
    await app.close();
  }

  assert.equal(readRuntimeState(stateDir), null);
  assert.equal(fs.existsSync(path.join(stateDir, 'runtime.json')), false);

  const after = await runCli(['status', '--json', '--state-dir', stateDir]);
  assert.equal(after.code, 1);
  assert.match(after.stderr, /未找到运行中的 LocalMCP/);

  // doctor still works without a running instance and reports a warning, not a failure
  const doctorStopped = await runCli(['doctor', '--json', '--workspace', ws2, '--state-dir', stateDir]);
  assert.equal(doctorStopped.code, 0, doctorStopped.stderr);
  const parsed = JSON.parse(doctorStopped.stdout);
  const running = parsed.checks.find((c) => c.name === 'running');
  assert.equal(running.status, 'WARN');

  fs.rmSync(base, { recursive: true, force: true });
});
