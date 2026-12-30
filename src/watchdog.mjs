import { fork } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createIncidentLog } from './reliability.mjs';
import { removeRuntimeState } from './runtime.mjs';

function stopFile(dir, parentPid, pid) {
  if (![parentPid, pid].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('无效的守护进程标识');
  return path.join(dir, `watchdog-${parentPid}-${pid}.stop`);
}

// The child may be unable to handle an authenticated shutdown during a stall.
// Address the supervisor/child pair in the private state directory instead of
// signalling a potentially reused PID from runtime.json.
export async function requestWatchdogStop(dir, runtime) {
  await fs.writeFile(stopFile(dir, runtime.watchdogPid, runtime.pid), '', { mode: 0o600, flag: 'wx' })
    .catch(err => { if (err.code !== 'EEXIST') throw err; });
}

// A separate process probes the host's event loop. No token, HTTP endpoint or
// PID from a stale runtime descriptor is needed to decide what may be killed.
export async function supervise({ stateDir, launch, intervalMs = 10000, misses = 6,
  restartLimit = 3, windowMs = 600000, graceMs = 5000, signals = process }) {
  const log = createIncidentLog(stateDir, 'watchdog');
  const restarts = [];
  let recovery = null;
  let stopping = false;
  let child;
  let deadline;
  function stop(notify = true) {
    if (stopping) return;
    stopping = true;
    if (notify && child?.connected) child.send({ type: 'stop' }, () => {});
    deadline = setTimeout(() => child?.kill('SIGKILL'), graceMs);
    deadline.unref();
  }
  const names = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of names) signals.on(name, stop);
  try {
    while (!stopping) {
      child = launch(recovery);
      const current = child;
      const marker = child.pid && stopFile(stateDir, process.pid, child.pid);
      let readingMarker;
      function checkStop() {
        if (!marker || readingMarker) return readingMarker;
        readingMarker = fs.unlink(marker).then(() => {
          if (current === child) stop();
        }, () => { /* No stop request. */ }).finally(() => { readingMarker = null; });
        return readingMarker;
      }
      let lastState = null;
      let sequence = 0;
      let missed = 0;
      let awaiting = false;
      let forced = false;
      let previous = Date.now();
      const check = () => {
        if (stopping || forced) return;
        void checkStop();
        const now = Date.now();
        // Suspend/resume and a stalled supervisor do not count as failures.
        if (now - previous > 2 * intervalMs) { missed = 0; awaiting = false; }
        previous = now;
        if (awaiting && ++missed >= misses) {
          forced = true;
          log.record('unresponsive', { child: child.pid, missed });
          child.kill('SIGKILL');
          return;
        }
        if (!awaiting) {
          awaiting = true;
          if (child.connected) child.send({ type: 'ping', sequence: ++sequence }, () => {});
        }
      };
      const timer = setInterval(check, intervalMs);
      const message = msg => {
        if (current !== child || forced) return;
        if (msg?.type === 'pong' && msg.sequence === sequence) { awaiting = false; missed = 0; }
        if (msg?.type === 'state') {
          if (msg.shutdown) stop(false);
          else lastState = msg;
        }
      };
      current.on('message', message);
      const outcome = await new Promise(resolve => {
        current.on('error', () => { if (!current.pid) resolve({ code: 1 }); });
        current.once('exit', (code, signal) => resolve({ code, signal }));
      });
      clearInterval(timer);
      current.off('message', message);
      if (current.pid) removeRuntimeState(stateDir, current.pid);
      // A stop may have landed between the final heartbeat and child exit.
      await readingMarker;
      await checkStop();
      child = null;
      if (stopping) return outcome.code || 0;
      if (!forced && (outcome.signal || outcome.code === 0)) return 0;
      // Do not loop on configuration failures, occupied ports or external stops.
      if (!forced && !lastState) return outcome.code || 1;
      const now = Date.now();
      while (restarts.length && now - restarts[0] >= windowMs) restarts.shift();
      if (restarts.length >= restartLimit) {
        log.record('restart_limit', { child: current.pid });
        console.error('LocalMCP 短时间内多次失去响应，已停止自动恢复，请检查守护日志。');
        return 1;
      }
      restarts.push(now);
      recovery = lastState?.running && lastState.configId ? lastState.configId : 'panel';
      log.record('restarting', { child: current.pid, attempt: restarts.length, exitCode: outcome.code });
      console.error('LocalMCP 服务异常，独立守护进程正在恢复。');
    }
    return 0;
  } finally {
    clearTimeout(deadline);
    for (const name of names) signals.off(name, stop);
    await log.drain();
  }
}

export function launchHost(cli, args, recovery) {
  return fork(cli, args, {
    execArgv: [], windowsHide: true,
    env: { ...process.env, LOCALMCP_WATCH_CHILD: recovery || 'initial' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
}

export function watchChannel(onStop) {
  function send(message) {
    if (process.connected) process.send(message, () => {});
  }
  process.on('message', msg => {
    if (msg?.type === 'ping') send({ type: 'pong', sequence: msg.sequence });
    if (msg?.type === 'stop') onStop();
  });
  process.once('disconnect', onStop);
  return state => send({ type: 'state', ...state });
}
