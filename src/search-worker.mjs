// Worker-thread entry for filesystem search tools (search_files / find_files).
// Runs synchronous scanning away from the HTTP/MCP event loop so a pathological
// regex or a very large workspace cannot freeze OAuth, tools, or the admin
// panel. The parent enforces a wall-clock timeout and terminates this worker.

import { parentPort, workerData } from 'node:worker_threads';
import { runSearchFiles, runFindFiles } from './tools.mjs';

try {
  const operation = workerData.operation || 'search_files';
  const fn = operation === 'find_files' ? runFindFiles : runSearchFiles;
  const result = fn(workerData.rootDir, workerData.args || {}, workerData.ctx || {});
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: {
      code: (err && (err.toolCode || err.code)) || 'TOOL_ERROR',
      message: (err && err.message) || String(err),
    },
  });
}
