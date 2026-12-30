// Opt-in browser smoke test. Supply a Chrome/Chromium executable as the only argument.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startLocalMcpHost } from '../src/host.mjs';

assert(process.argv[2], 'Supply a Chrome executable path');
const chrome = resolve(process.argv[2]);
await access(chrome);
const dir = await mkdtemp(join(tmpdir(), 'localmcp-headless-check-'));
let host, browser, call;
try {
  host = await startLocalMcpHost({ stateDir: join(dir, 'state'), workspaceDir: dir, autoStartMcp: false,
    configOverrides: { panel: { port: 0 }, mcp: { port: 0 }, publishing: { provider: 'none' } } });
  let attempts = 0, streams = 0, stream;
  const handle = host.admin.handle.bind(host.admin);
  host.admin.handle = (req, res, ...args) => {
    if (req.url === '/api/status' && ++attempts === 1) return true;
    if (req.url === '/api/events') { streams++; stream = res; }
    return handle(req, res, ...args);
  };
  browser = spawn(chrome, ['--headless=new', '--remote-debugging-pipe', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--no-default-browser-check', '--no-first-run',
    '--disable-sync', '--user-data-dir=' + join(dir, 'chrome'), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const callbacks = new Map();
  const errors = [];
  let index = 0, buf = '';
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    let mark;
    while ((mark = buf.indexOf('\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, mark));
      buf = buf.slice(mark + 1);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
      callbacks.get(msg.id)?.(msg);
    }
  });
  call = (method, params = {}, sessionId) => new Promise((accept, reject) => {
    const id = ++index;
    const timeout = setTimeout(() => reject(Error('timeout ' + method)), 4000);
    callbacks.set(id, msg => {
      clearTimeout(timeout);
      callbacks.delete(id);
      if (msg.error) reject(Error(method + ' ' + msg.error.code));
      else accept(msg.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => call(method, params, sessionId);
  await send('Runtime.enable');
  await send('Page.navigate', { url: host.panelBaseUrl + '/panel#/network&token=' + encodeURIComponent(host.adminToken) });
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const wait = async (condition, timeout = 5000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await delay(100);
    }
    const detail = await evaluate(`document.querySelector('#bootErrorState')?.innerText`);
    const auth = await evaluate(`!document.querySelector('#authGate')?.hidden`);
    throw Error(JSON.stringify({ detail, auth, attempts, streams, errors }));
  };
  const connected = () => host.getStatus().metrics.events.connections === 1;
  await wait(() => attempts === 1 && evaluate(`!!document.querySelector('#bootState')`));
  await wait(() => evaluate(`!!document.querySelector('#btnBootRetry')`), 10000);
  console.log('First request timed out and retry UI appeared');
  await wait(() => connected() && evaluate(`!!document.querySelector('#btnSaveNetwork') && !document.querySelector('#bootErrorState')`));
  assert.equal(attempts, 2);
  assert.equal(streams, 1);
  console.log('Network settings and live events recovered automatically');
  stream.end();
  await wait(() => streams >= 2 && connected());
  await evaluate(`location.hash = '#/settings'`);
  await wait(() => evaluate(`!!document.querySelector('#cfgMaxAudit')`));
  assert.deepEqual(errors, []);
  console.log('Event reconnection and navigation passed');
} finally {
  if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
    const exited = once(browser, 'exit');
    const kill = setTimeout(() => browser.kill(), 2500);
    await call('Browser.close').catch(() => {});
    await exited;
    clearTimeout(kill);
  }
  await host?.close();
  assert.equal(dirname(dir), resolve(tmpdir()));
  assert(basename(dir).startsWith('localmcp-headless-check-'));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
