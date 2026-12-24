import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import { TunnelSupervisor } from '../src/supervisor.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 2000, intervalMs = 10) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      if (await fn()) return;
    } catch (e) { lastErr = e; }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out${lastErr ? ': ' + lastErr.message : ''}`);
}

/**
 * Controllable fake tunnel manager with the same surface used by TunnelSupervisor.
 */
class FakeManager {
  constructor(kind, planFn) {
    this.kind = kind;
    this.planFn = planFn;
    this.startCalls = 0;
    this.stopCalls = 0;
    this.alive = false;
    this.publicBaseUrl = null;
    this.mode = null;
    this.recentLogs = [];
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.pid = null;
  }

  isRunning() { return this.alive; }

  async start(opts = {}) {
    this.startCalls += 1;
    const plan = this.planFn(this, opts) || {};
    if (plan.fail) {
      this.recentLogs.push(`fake failure: ${plan.fail.code}`);
      return { ok: false, error: plan.fail };
    }
    this.alive = true;
    this.killed = false;
    this.publicBaseUrl = plan.url;
    this.mode = this.kind === 'ssh' ? 'ssh' : (opts.mode || 'quick');
    this.recentLogs.push(`fake connected: ${this.publicBaseUrl}`);
    return {
      ok: true,
      data: {
        mode: this.mode,
        provider: this.kind === 'ssh' ? 'localhost.run' : 'cloudflared',
        publicBaseUrl: this.publicBaseUrl,
        running: true,
      },
    };
  }

  async stop() {
    this.stopCalls += 1;
    this.alive = false;
  }

  simulateCrash() { this.alive = false; }
}

function harness(plans, opts = {}) {
  const state = { cloudManagers: [], sshManagers: [], counts: { cloudflared: 0, ssh: 0 } };
  const createCloudflaredManager = ({ stateDir, log }) => {
    const m = new FakeManager('cloudflared', (mgr, startOpts) => {
      state.counts.cloudflared += 1;
      return plans.cloudflared ? plans.cloudflared(state.counts.cloudflared, mgr, startOpts) : { fail: { code: 'NO_CLOUD_PLAN', message: 'no plan' } };
    });
    state.cloudManagers.push(m);
    return m;
  };
  const createSshManager = () => {
    const m = new FakeManager('ssh', () => {
      state.counts.ssh += 1;
      return plans.ssh ? plans.ssh(state.counts.ssh, m) : { fail: { code: 'NO_SSH_PLAN', message: 'no plan' } };
    });
    state.sshManagers.push(m);
    return m;
  };
  const supervisor = new TunnelSupervisor({
    stateDir: path.join(os.tmpdir(), 'localmcp-supervisor-fake-state'),
    log: opts.log || (() => {}),
    targetPort: 12345,
    mcpToken: 'fake-token',
    tunnelMode: opts.tunnelMode || 'auto',
    tunnelToken: opts.tunnelToken || '',
    publicUrl: '',
    baseRetryMs: opts.baseRetryMs ?? 20,
    maxRetryMs: opts.maxRetryMs ?? 60,
    monitorIntervalMs: opts.monitorIntervalMs ?? 10,
    createCloudflaredManager,
    createSshManager,
  });
  return { supervisor, state };
}

test('supervisor: connects via cloudflared and auto-reconnects after the process exits', async () => {
  const urls = ['https://one.trycloudflare.com', 'https://two.trycloudflare.com', 'https://three.trycloudflare.com'];
  const { supervisor, state } = harness({ cloudflared: (n) => ({ url: urls[Math.min(n - 1, urls.length - 1)] }) });
  try {
    const initial = await supervisor.startInitial();
    assert.equal(initial.ok, true);
    assert.equal(initial.state, 'connected');
    assert.equal(initial.provider, 'cloudflared');
    assert.equal(initial.mode, 'quick');
    assert.equal(initial.publicBaseUrl, urls[0]);
    assert.equal(initial.publicMcpUrl, `${urls[0]}/mcp`);
    assert.equal(initial.protectedResourceUrl, `${urls[0]}/.well-known/oauth-protected-resource`);
    assert.equal(initial.reconnectCount, 0);
    assert.equal(state.cloudManagers.length, 1);

    // Simulate an unexpected tunnel process death.
    state.cloudManagers[0].simulateCrash();
    await waitFor(() => supervisor.getStatus().state === 'connected' && supervisor.getStatus().reconnectCount === 1);

    const after = supervisor.getStatus();
    assert.equal(after.ok, true);
    assert.equal(after.publicBaseUrl, urls[1]);
    assert.equal(after.publicMcpUrl, `${urls[1]}/mcp`);
    assert.equal(after.reconnectCount, 1);
    assert.equal(after.consecutiveFailures, 0);
    assert.equal(after.lastError, null);
    assert.ok(after.lastDisconnectAt > 0);
    assert.equal(after.connectedSince >= after.lastDisconnectAt, true);
    assert.equal(state.cloudManagers.length, 2);
    assert.ok(state.cloudManagers[0].stopCalls >= 1, 'old manager should be stopped during reconnect');
    assert.ok(after.recentLogs.some((l) => String(l).includes('two.trycloudflare.com')));
  } finally {
    await supervisor.stop();
  }
  assert.equal(supervisor.getStatus().state, 'stopped');
  assert.equal(supervisor.getStatus().ok, false);
  const countAfterStop = state.cloudManagers.length;
  await sleep(80);
  assert.equal(state.cloudManagers.length, countAfterStop, 'no reconnects after stop()');
});

test('supervisor: auto mode falls back to localhost.run and reconnects the SSH tunnel', async () => {
  const { supervisor, state } = harness({
    cloudflared: (n) => ({ fail: { code: 'TUNNEL_START_FAILED', message: `quick tunnel 429 (#${n})` } }),
    ssh: (n) => ({ url: `https://ssh-${n}.app.lhr.life` }),
  });
  try {
    const initial = await supervisor.startInitial();
    assert.equal(initial.ok, true);
    assert.equal(initial.provider, 'localhost.run');
    assert.equal(initial.mode, 'ssh');
    assert.equal(initial.publicBaseUrl, 'https://ssh-1.app.lhr.life');
    assert.equal(initial.publicMcpUrl, 'https://ssh-1.app.lhr.life/mcp');
    assert.equal(state.cloudManagers.length, 1);
    assert.equal(state.sshManagers.length, 1);
    assert.ok(Array.isArray(initial.fallbackFrom));
    assert.ok(initial.fallbackFrom.some((f) => f.provider === 'cloudflared' && /TUNNEL_START_FAILED/.test(f.error)));

    state.sshManagers[0].simulateCrash();
    await waitFor(() => supervisor.getStatus().state === 'connected' && supervisor.getStatus().reconnectCount === 1 && state.sshManagers.length >= 2);

    const after = supervisor.getStatus();
    assert.equal(after.ok, true);
    assert.equal(after.provider, 'localhost.run');
    assert.equal(after.publicBaseUrl, 'https://ssh-2.app.lhr.life');
    assert.equal(after.reconnectCount, 1);
    assert.ok(state.cloudManagers.length >= 2, 'each reconnect attempt retries cloudflared first in auto mode');
  } finally {
    await supervisor.stop();
  }
});

test('supervisor: retries initial failures with backoff, then connects automatically', async () => {
  const { supervisor, state } = harness({
    cloudflared: (n) => (n <= 2
      ? { fail: { code: 'TUNNEL_START_FAILED', message: `try ${n}` } }
      : { url: 'https://recovered.trycloudflare.com' }),
  }, { tunnelMode: 'quick', baseRetryMs: 25, maxRetryMs: 50 });
  try {
    const t0 = Date.now();
    const initial = await supervisor.startInitial();
    assert.equal(initial.ok, false);
    assert.equal(initial.state, 'reconnecting');
    assert.equal(initial.consecutiveFailures, 1);
    assert.equal(initial.lastError, 'TUNNEL_START_FAILED: try 1');
    assert.ok(initial.nextRetryAt > 0);
    assert.equal(state.cloudManagers.length, 1);

    await waitFor(() => supervisor.getStatus().state === 'connected', 3000);
    const final = supervisor.getStatus();
    assert.equal(final.ok, true);
    assert.equal(final.publicBaseUrl, 'https://recovered.trycloudflare.com');
    assert.equal(final.consecutiveFailures, 0);
    assert.equal(final.lastError, null);
    assert.equal(final.nextRetryAt, null);
    assert.equal(state.cloudManagers.length, 3);
    assert.ok(final.reconnectCount >= 1);
    assert.ok(Date.now() - t0 >= 50, 'expected exponential backoff delays (25ms + 50ms) before the 3rd attempt');
  } finally {
    await supervisor.stop();
  }
});

test('supervisor: manual requestReconnect restarts a healthy tunnel immediately', async () => {
  const { supervisor, state } = harness({ cloudflared: (n) => ({ url: `https://m${n}.trycloudflare.com` }) }, { tunnelMode: 'quick' });
  try {
    await supervisor.startInitial();
    assert.equal(supervisor.getStatus().publicBaseUrl, 'https://m1.trycloudflare.com');

    assert.equal(supervisor.requestReconnect(), true);
    const immediate = supervisor.getStatus();
    assert.equal(immediate.state, 'reconnecting');
    assert.equal(immediate.ok, false);
    assert.equal(immediate.publicMcpUrl, null);

    await waitFor(() => supervisor.getStatus().state === 'connected' && supervisor.getStatus().reconnectCount === 1 && state.cloudManagers.length >= 2);
    const after = supervisor.getStatus();
    assert.equal(after.ok, true);
    assert.equal(after.publicBaseUrl, 'https://m2.trycloudflare.com');
    assert.equal(after.reconnectCount, 1);
    assert.ok(state.cloudManagers[0].stopCalls >= 1);
  } finally {
    await supervisor.stop();
  }
});

test('supervisor: stop cancels scheduled retries and refuses manual reconnect', async () => {
  const { supervisor, state } = harness({
    cloudflared: (n) => ({ fail: { code: 'TUNNEL_START_FAILED', message: `always fail ${n}` } }),
  }, { tunnelMode: 'quick', baseRetryMs: 200, maxRetryMs: 200 });

  const initial = await supervisor.startInitial();
  assert.equal(initial.ok, false);
  assert.equal(initial.state, 'reconnecting');
  assert.ok(initial.nextRetryAt > Date.now());

  await supervisor.stop();
  assert.equal(supervisor.getStatus().state, 'stopped');
  assert.equal(supervisor.requestReconnect(), false);
  const countAfterStop = state.cloudManagers.length;
  await sleep(350);
  assert.equal(state.cloudManagers.length, countAfterStop, 'pending retry timer must be cleared by stop()');
  assert.equal(supervisor.getStatus().state, 'stopped');
});
