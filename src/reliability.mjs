import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

// Never serialize request URLs (including secret MCP routes), headers, bodies,
// diagnostic commands or exception messages. Bound pending writes on a bad disk.
export function createIncidentLog(stateDir, name = 'reliability') {
  const file = path.join(stateDir, `${name}.jsonl`);
  let writing = null;
  let dropped = 0;
  let errors = 0;
  const queue = [];
  async function flush() {
    while (queue.length) {
      const batch = queue.splice(0).join('');
      try {
        const size = await fs.stat(file).then(s => s.size, e => {
          if (e.code !== 'ENOENT') throw e;
          return 0;
        });
        if (size + Buffer.byteLength(batch) > 1024 * 1024) await fs.rename(file, `${file}.1`);
        await fs.appendFile(file, batch, { mode: 0o600 });
      } catch { errors++; }
    }
    writing = null;
  }
  function record(event, fields = {}) {
    if (queue.length >= 128) { dropped++; return; }
    const entry = { ts: Date.now(), pid: process.pid, event };
    for (const [key, value] of Object.entries(fields)) {
      if (Number.isFinite(value)) entry[key] = value;
    }
    queue.push(JSON.stringify(entry) + '\n');
    if (!writing) writing = flush();
  }
  return { record, drain: () => writing, stats: () => ({ dropped, errors }) };
}

export function createMonitor(stateDir, { slowMs = 3000, tickMs = 1000, lagMs = 1000 } = {}) {
  const log = createIncidentLog(stateDir);
  const counters = () => ({ connections: 0, active: 0, requests: 0, slow: 0, errors: 0, lastMs: 0, maxMs: 0 });
  const planes = { panel: counters(), mcp: counters() };
  let last = performance.now();
  let delayMs = 0;
  let peakDelayMs = 0;
  let timer;
  function start() {
    last = performance.now();
    timer = setInterval(() => {
      const now = performance.now();
      delayMs = Math.max(0, Math.round(now - last - tickMs));
      peakDelayMs = Math.max(peakDelayMs, delayMs);
      last = now;
      if (delayMs >= lagMs) log.record('event_loop_delay', {
        delayMs, rss: process.memoryUsage.rss(), panelActive: planes.panel.active, mcpActive: planes.mcp.active,
      });
    }, tickMs);
    timer.unref();
  }
  function track(server, plane) {
    const counters = planes[plane];
    server.on('connection', socket => {
      counters.connections++;
      socket.once('close', () => { counters.connections--; });
    });
    server.prependListener('request', (req, res) => {
      const pathname = (req.url || '').split('?', 1)[0];
      const group = plane === 'mcp' ? (pathname === '/health' ? 'health' : 'mcp')
        : pathname === '/api/status' ? 'status' : pathname === '/api/events' ? 'events' : 'panel';
      const begin = performance.now();
      counters.requests++;
      counters.active++;
      let reported = false;
      const slow = () => {
        if (reported || group === 'events' && res.headersSent && res.statusCode === 200) return;
        reported = true;
        counters.slow++;
        log.record(`${group}_slow`, { durationMs: Math.round(performance.now() - begin), active: counters.active });
      };
      const timeout = setTimeout(slow, slowMs);
      timeout.unref();
      const finish = () => {
        clearTimeout(timeout);
        res.off('finish', finish);
        res.off('close', finish);
        counters.active--;
        if (group === 'events' && res.headersSent && res.statusCode === 200) return;
        const durationMs = Math.round(performance.now() - begin);
        counters.lastMs = durationMs;
        counters.maxMs = Math.max(durationMs, counters.maxMs);
        if (durationMs >= slowMs) slow();
        if (res.statusCode >= 500 || !res.writableFinished) {
          counters.errors++;
          log.record(`${group}_failed`, { durationMs, status: res.writableFinished ? res.statusCode : 0 });
        }
      };
      res.once('finish', finish);
      res.once('close', finish);
    });
  }
  return {
    start, track, record: log.record,
    snapshot() {
      const { rss, heapUsed } = process.memoryUsage();
      return { rss, heapUsed, delayMs, peakDelayMs, panel: { ...planes.panel }, mcp: { ...planes.mcp }, log: log.stats() };
    },
    async close() {
      clearInterval(timer);
      // A stalled disk must not prevent the host from shutting down.
      let deadline;
      await Promise.race([log.drain(), new Promise(resolve => { deadline = setTimeout(resolve, 1000); })]);
      clearTimeout(deadline);
    },
  };
}

// Node's HTTP server does not await async request listeners. Handle rejected
// requests here so an isolated error cannot take down both listeners.
export function createHttpServer(handler) {
  return http.createServer(async (req, res) => {
    try { await handler(req, res); }
    catch {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } }));
    }
  });
}
