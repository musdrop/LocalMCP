import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startLocalMcp } from '../src/app.mjs';
import { startLocalMcpHost } from '../src/host.mjs';
import { loadConfig, MAX_SLOTS } from '../src/config.mjs';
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

test('import keeps custom config paths isolated, previews without writing and rejects overflow atomically', async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'localmcp-import-'));
  const stateDir = path.join(dir, 'state');
  const active = path.join(dir, 'in use.json');
  const other = path.join(dir, 'other.json');
  const input = path.join(dir, 'servers.json');
  const run = (target, ...args) => runCli(['import', input, '--config', target, '--state-dir', stateDir, '--json', ...args]);
  const writeServers = (count) => fs.writeFileSync(input, JSON.stringify({
    servers: Object.fromEntries(Array.from({ length: count }, (_, i) => [`slot-${i}`, { url: `http://127.0.0.1:12345/${i}` }])),
  }));
  let host;
  try {
    host = await startLocalMcpHost({
      stateDir, workspaceDir: dir, configPath: active, autoStartMcp: false,
      configOverrides: { panel: { port: 0 }, publishing: { provider: 'none' }, workspace: { mode: 'write' } },
    });
    const before = fs.readFileSync(active, 'utf8');
    assert.equal(MAX_SLOTS, 16);
    writeServers(MAX_SLOTS);
    const preview = await run(other, '--dry-run');
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).configPath, other);
    assert.equal(fs.existsSync(other), false);
    const different = await run(other);
    assert.equal(different.code, 0, different.stderr);
    const result = JSON.parse(different.stdout);
    assert.equal(result.configPath, other);
    assert.equal(result.hotReloaded, false);
    assert.equal(result.added.length, MAX_SLOTS);
    assert.equal(result.totalSlots, MAX_SLOTS);
    assert.equal(loadConfig(stateDir, { configPath: other }).config.slots.length, MAX_SLOTS);
    assert.equal(fs.existsSync(path.join(stateDir, 'config.json')), false);
    assert.equal(fs.readFileSync(active, 'utf8'), before);
    assert.deepEqual(host.config.slots, []);
    const mismatch = await fetch(`${host.panelBaseUrl}/api/slots/reload`, {
      method: 'POST', headers: { 'x-localmcp-admin': host.adminToken, 'content-type': 'application/json' },
      body: JSON.stringify({ configPath: other }),
    });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).error.code, 'CONFIG_MISMATCH');
    assert.deepEqual(host.config.slots, []);

    const same = await run(active);
    assert.equal(same.code, 0, same.stderr);
    assert.equal(JSON.parse(same.stdout).hotReloaded, true);
    assert.equal(host.config.slots.length, MAX_SLOTS);
    assert.equal(host.config.workspace.mode, 'write');
    const saved = JSON.parse(fs.readFileSync(active, 'utf8'));
    assert.equal(saved.workspace.mode, 'readonly', 'a CLI import must not persist temporary workspace permissions');
    assert.deepEqual({ ...saved, slots: [] }, JSON.parse(before));
    const replace = await run(active, '--overwrite');
    assert.equal(replace.code, 0, replace.stderr);
    assert.equal(JSON.parse(replace.stdout).updated.length, MAX_SLOTS);
    const full = fs.readFileSync(active, 'utf8');
    for (const count of [1, MAX_SLOTS + 1]) {
      if (count === 1) fs.writeFileSync(input, JSON.stringify({ servers: { extra: { command: 'example' } } }));
      else writeServers(count);
      const failed = await run(active, '--overwrite');
      assert.equal(failed.code, 1);
      assert.match(failed.stderr, /最多支持 16/);
      assert.equal(fs.readFileSync(active, 'utf8'), full);
    }
    const oversized = [...host.config.slots, { id: 'extra' }];
    assert.throws(() => host.updateConfig({ slots: oversized }), /最多支持 16/);
    assert.equal(fs.readFileSync(active, 'utf8'), full);
    fs.writeFileSync(other, JSON.stringify({ slots: oversized }));
    assert.throws(() => loadConfig(stateDir, { configPath: other }), /最多支持 16/);
  } finally {
    await host?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
