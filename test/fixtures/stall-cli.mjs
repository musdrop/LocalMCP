// Only used by the isolated watchdog test. Block this worker's event loop
// after it has reported a known service state, leaving the parent responsive.
process.on('message', msg => {
  if (msg?.type === 'simulate-stall') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
});
await import('../../src/cli.mjs');
