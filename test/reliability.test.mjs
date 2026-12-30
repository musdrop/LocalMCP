import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter, once } from 'node:events';
import { fork, spawn } from 'node:child_process';
import { startLocalMcpHost } from '../src/host.mjs';
import { createMonitor, createHttpServer } from '../src/reliability.mjs';
import { supervise, requestWatchdogStop } from '../src/watchdog.mjs';
import { readRuntimeState } from '../src/runtime.mjs';
import { adminApi } from '../src/client.mjs';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'localmcp-reliability-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('slow, rejected and stalled requests produce bounded, redacted incidents and leave the server usable', async t => {
  const dir = await temp(t);
  const file = join(dir, 'reliability.jsonl');
  await writeFile(file, 'x'.repeat(1024 * 1024));
  const monitor = createMonitor(dir, { slowMs: 25, tickMs: 10, lagMs: 20 });
  const server = createHttpServer(async (req, res) => {
    if (req.url.startsWith('/s/')) throw new Error('exception-secret');
    if (req.url.includes('slow')) await delay(60);
    res.end('healthy');
  });
  monitor.track(server, 'mcp');
  monitor.start();
  t.after(async () => { server.close(); server.closeAllConnections(); await monitor.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(base + '/s/route-secret/mcp', { headers: { authorization: 'header-secret' } });
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), /secret/);
  assert.equal(await (await fetch(base + '/slow?q=query-secret')).text(), 'healthy');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
  await delay(30);
  assert.equal((await fetch(base + '/health')).status, 200);
  await monitor.close();
  const data = monitor.snapshot();
  assert.equal(data.mcp.requests, 3);
  assert.equal(data.mcp.active, 0);
  assert.equal(data.mcp.errors, 1);
  assert.ok(data.mcp.slow >= 1 && data.peakDelayMs >= 20);
  const incidents = await readFile(file, 'utf8');
  assert.match(incidents, /mcp_failed/);
  assert.match(incidents, /mcp_slow/);
  assert.match(incidents, /event_loop_delay/);
  assert.doesNotMatch(incidents, /secret|authorization/);
  assert.equal((await readFile(file + '.1')).length, 1024 * 1024);
});

test('host reports both listeners privately, status never launches discovery, built-in completion releases activity', { timeout: 15000 }, async t => {
  const dir = await temp(t);
  const host = await startLocalMcpHost({ stateDir: dir, workspaceDir: dir, autoStartMcp: true,
    configOverrides: { panel: { port: 0 }, mcp: { port: 0 }, publishing: { provider: 'none' } } });
  t.after(() => host.close());
  const api = (path, opts = {}) => fetch(host.panelBaseUrl + path, { ...opts, headers: { 'x-localmcp-admin': host.adminToken } });
  const st = host.getStatus();
  assert.equal(st.tailscale.unchecked, true);
  assert.equal((await fetch(host.panelBaseUrl + '/api/tailscale')).status, 401);
  const health = await (await fetch(st.mcp.healthUrl)).json();
  assert.equal(health.metrics, undefined);
  const stream = await api('/api/events');
  const reader = stream.body.getReader();
  t.after(() => reader.cancel());
  const decoder = new TextDecoder();
  await reader.read();
  await host.tools.execute('workspace_info', {});
  let frames = '';
  while (!frames.includes('event: audit')) {
    const part = await reader.read();
    assert.equal(part.done, false);
    frames += decoder.decode(part.value);
  }
  assert.match(frames, /event: activity\ndata: \[\]\n/);
  const data = (await (await api('/api/status')).json()).data;
  assert.ok(data.metrics.panel.requests >= 3 && data.metrics.mcp.requests >= 1);
  assert.equal(data.metrics.events.connections, 1);
  assert.equal(data.tailscale.unchecked, true);
  await reader.cancel();
  const diagnostics = (await (await api('/api/diagnostics')).json()).data;
  assert.ok(diagnostics.metrics.rss > 0);
  assert.ok(diagnostics.checks.some(c => c.name === '运行监测'));
  assert.equal(host.getStatus().tailscale.unchecked, undefined);
});

async function waitFor(condition, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = condition();
    if (result) return result;
    await delay(25);
  }
  throw Error('test host did not reach expected state');
}

for (const action of ['running', 'pause', 'stop', 'kill-switch', 'stop-while-stalled', 'changed-config']) {
  test(`watchdog recovers a blocked CLI, preserving ${action} and honoring clean shutdown`, { timeout: 25000 }, async t => {
    const stateDir = await temp(t);
    const args = ['start', '--state-dir', stateDir, '--workspace', stateDir, '--port', '0', '--panel-port', '0', '--no-tunnel', '--watchdog'];
    const signals = new EventEmitter();
    const children = [];
    let running;
    const launch = recovery => {
      running = undefined;
      const child = fork(new URL('./fixtures/stall-cli.mjs', import.meta.url), args, {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
        env: { ...process.env, LOCALMCP_WATCH_CHILD: recovery || 'initial' },
      });
      children.push(child);
      child.on('message', msg => { if (msg.type === 'state') running = msg.running; });
      return child;
    };
    // Keep six missed heartbeats but allow for scheduler jitter in parallel test runs.
    const done = supervise({ stateDir, launch, signals, intervalMs: 300, misses: 6, restartLimit: 1, graceMs: 1000 });
    t.after(async () => { signals.emit('SIGTERM'); await done; });
    const first = await waitFor(() => running && readRuntimeState(stateDir));
    if (['pause', 'stop', 'kill-switch'].includes(action)) {
      await adminApi(first, 'POST', `/api/mcp/${action}`, {});
      await waitFor(() => running === false);
    }
    children[0].send({ type: 'simulate-stall' });
    if (action === 'stop-while-stalled') {
      await requestWatchdogStop(stateDir, first);
      await done;
      assert.equal(children.length, 1);
      assert.equal(readRuntimeState(stateDir), null);
      return;
    }
    if (action === 'changed-config') {
      const file = join(stateDir, 'config.json');
      const config = JSON.parse(await readFile(file, 'utf8'));
      config.workspace.mode = 'write';
      await writeFile(file, JSON.stringify(config));
    }
    const restored = await waitFor(() => {
      if (children.length < 2 || running !== (action === 'running')) return false;
      const rt = readRuntimeState(stateDir);
      return rt && rt.pid !== first.pid && (action !== 'running' || rt.mcpRunning) && rt;
    }, 12000);
    assert.equal(children.length, 2);
    const status = (await adminApi(restored, 'GET', '/api/status')).data;
    assert.equal(status.metrics.watchdog, true);
    assert.equal(status.mcp.running, action === 'running');
    assert.equal(status.mcp.running && status.mcp.healthUrl ? (await fetch(status.mcp.healthUrl)).status : 0, action === 'running' ? 200 : 0);
    await adminApi(restored, 'POST', '/api/host/shutdown', {});
    assert.equal(await done, 0);
    assert.equal(readRuntimeState(stateDir), null);
    assert.match(await readFile(join(stateDir, 'watchdog.jsonl'), 'utf8'), /unresponsive/);
  });
}

test('daemon --watchdog publishes its child PID, supports CLI status and shuts down without respawning', { timeout: 20000 }, async t => {
  const dir = await temp(t);
  const run = async (...args) => {
    const child = spawn(process.execPath, ['src/cli.mjs', ...args, '--state-dir', dir], { stdio: 'ignore', timeout: 12000 });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  };
  t.after(async () => { if (readRuntimeState(dir)) await run('daemon', 'stop'); });
  await run('daemon', 'start', '--panel-only', '--watchdog', '--workspace', dir, '--no-tunnel', '--panel-port', '0');
  const rt = readRuntimeState(dir);
  assert.ok(rt.watchdogPid && rt.watchdogPid !== rt.pid);
  await run('status', '--json');
  await run('daemon', 'stop');
  await waitFor(() => !readRuntimeState(dir));
  await waitFor(() => {
    try { process.kill(rt.watchdogPid, 0); return false; } catch { return true; }
  });
});

test('watchdog honors a stop request arriving immediately before an unexpected exit', async t => {
  const stateDir = await temp(t);
  const fake = new EventEmitter();
  fake.pid = 55555;
  let launches = 0;
  const done = supervise({ stateDir, launch: () => { launches++; return fake; }, intervalMs: 10000 });
  fake.emit('message', { type: 'state', running: true, configId: 'test' });
  await requestWatchdogStop(stateDir, { watchdogPid: process.pid, pid: fake.pid });
  fake.emit('exit', 1, null);
  await done;
  assert.equal(launches, 1);
});

test('watchdog limits repeated unexpected exits, does not retry failed startup', async t => {
  const stateDir = await temp(t);
  for (const ready of [true, false]) {
    let launches = 0;
    const launch = () => {
      launches++;
      const fake = new EventEmitter();
      fake.pid = 55555;
      queueMicrotask(() => {
        if (ready) fake.emit('message', { type: 'state', running: false });
        fake.emit('exit', 1, null);
      });
      return fake;
    };
    assert.equal(await supervise({ stateDir, launch, restartLimit: 2 }), 1);
    assert.equal(launches, ready ? 3 : 1);
  }
});
