// Dedicated background worker for serial, non-blocking audit log appends.

import { parentPort } from 'node:worker_threads';

import { appendAuditBatchSync } from './audit.mjs';

if (parentPort) {
  parentPort.on('message', (msg) => {
    const id = msg && msg.id;
    let ok = false;
    try {
      if (msg && msg.dir && Array.isArray(msg.lines) && msg.lines.length > 0) {
        ok = appendAuditBatchSync(msg.dir, msg.lines, msg.maxLines);
      }
    } catch (_) {
      ok = false;
    }
    try {
      parentPort.postMessage({ id, ok });
    } catch (_) { /* parent exiting */ }
  });
}
