// LocalMCP — Bounded SSE panel event stream handler.
//
// Replaces the inline `/api/events` handler in `src/admin.mjs` with explicit
// slow-consumer backpressure handling:
//   - Preserves original SSE headers, event framing, and `: ping` heartbeat.
//   - Allows an initial `status` snapshot larger than `highWaterMark` (or even
//     larger than `maxQueueBytes`) to be written directly; only stalls that fail
//     to drain within `drainTimeoutMs` or subsequent bursts exceeding the queue
//     limits trigger a slow-client disconnect.
//   - Cleans up timers, listeners, subscriptions, and counters idempotently on
//     close, error, abort, or exception.

export const SSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-store',
  Connection: 'keep-alive',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

export const DEFAULT_HEARTBEAT_MS = 20000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_QUEUE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_QUEUE_ITEMS = 256;

let activeConnections = 0;
let slowDisconnects = 0;

function positiveInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
}

function attach(target, event, handler) {
  if (target && typeof target.on === 'function') {
    target.on(event, handler);
  }
}

function detach(target, event, handler) {
  if (!target) return;
  if (typeof target.removeListener === 'function') {
    target.removeListener(event, handler);
  } else if (typeof target.off === 'function') {
    target.off(event, handler);
  }
}

function formatSseEvent(event, data) {
  const safeEvent = String(event ?? 'message').replace(/[\r\n]/g, '');
  let serialized;
  try {
    serialized = JSON.stringify(data);
  } catch (_) {
    return null;
  }
  if (serialized === undefined) serialized = 'null';
  return `event: ${safeEvent}\ndata: ${serialized}\n\n`;
}

export function panelEventStats() {
  return {
    connections: activeConnections,
    slowDisconnects,
  };
}

export function openPanelEvents(req, res, hostController, options = {}) {
  if (!req || !res || res.writableEnded || res.destroyed || req.destroyed) {
    return;
  }

  const heartbeatMs = positiveInt(options.heartbeatMs, DEFAULT_HEARTBEAT_MS);
  const drainTimeoutMs = positiveInt(options.drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS);
  const maxQueueBytes = positiveInt(options.maxQueueBytes, DEFAULT_MAX_QUEUE_BYTES);
  const maxQueueItems = positiveInt(options.maxQueueItems, DEFAULT_MAX_QUEUE_ITEMS);

  try {
    res.writeHead(200, SSE_HEADERS);
  } catch (_) {
    return;
  }

  activeConnections += 1;

  let closed = false;
  let waitingDrain = false;
  let drainTimer = null;
  let heartbeat = null;
  let unsubscribe = null;
  const queue = [];
  let queuedBytes = 0;

  const clearDrainTimer = () => {
    if (!drainTimer) return;
    clearTimeout(drainTimer);
    drainTimer = null;
  };

  const destroyResponse = () => {
    try {
      if (typeof res.destroy === 'function' && !res.destroyed) {
        res.destroy();
      } else if (typeof res.end === 'function' && !res.writableEnded) {
        res.end();
      }
    } catch (_) { /* ignore */ }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeConnections = Math.max(0, activeConnections - 1);
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    clearDrainTimer();
    queue.length = 0;
    queuedBytes = 0;
    waitingDrain = false;
    detach(req, 'close', onDisconnect);
    detach(req, 'aborted', onDisconnect);
    detach(req, 'error', onDisconnect);
    detach(res, 'close', onDisconnect);
    detach(res, 'error', onDisconnect);
    detach(res, 'drain', onDrain);
    if (typeof unsubscribe === 'function') {
      const fn = unsubscribe;
      unsubscribe = null;
      try { fn(); } catch (_) { /* ignore */ }
    }
  };

  const disconnectSlow = () => {
    if (closed) return;
    slowDisconnects += 1;
    cleanup();
    destroyResponse();
  };

  const onDisconnect = () => {
    cleanup();
  };

  const startDrainTimer = () => {
    if (drainTimer || closed) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      disconnectSlow();
    }, drainTimeoutMs);
    if (typeof drainTimer.unref === 'function') drainTimer.unref();
  };

  const writeNow = (frame) => {
    if (closed) return;
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    let ok;
    try {
      ok = res.write(frame);
    } catch (_) {
      cleanup();
      destroyResponse();
      return;
    }
    if (ok === false) {
      waitingDrain = true;
      startDrainTimer();
    }
  };

  const flushQueue = () => {
    while (!closed && !waitingDrain && queue.length > 0) {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      const item = queue.shift();
      queuedBytes = Math.max(0, queuedBytes - item.bytes);
      writeNow(item.frame);
    }
  };

  const onDrain = () => {
    if (closed) return;
    clearDrainTimer();
    waitingDrain = false;
    flushQueue();
  };

  const send = (event, data) => {
    if (closed) return;
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    const frame = formatSseEvent(event, data);
    if (frame === null) return;
    if (!waitingDrain && queue.length === 0) {
      writeNow(frame);
      return;
    }
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (queue.length >= maxQueueItems || queuedBytes + bytes > maxQueueBytes) {
      disconnectSlow();
      return;
    }
    queue.push({ frame, bytes });
    queuedBytes += bytes;
  };

  attach(req, 'close', onDisconnect);
  attach(req, 'aborted', onDisconnect);
  attach(req, 'error', onDisconnect);
  attach(res, 'close', onDisconnect);
  attach(res, 'error', onDisconnect);
  attach(res, 'drain', onDrain);

  if (!hostController || typeof hostController.getStatus !== 'function' || typeof hostController.subscribeEvents !== 'function') {
    cleanup();
    destroyResponse();
    return;
  }

  let initialStatus;
  try {
    initialStatus = hostController.getStatus();
  } catch (_) {
    cleanup();
    destroyResponse();
    return;
  }

  // Write the initial status frame directly so payloads larger than
  // `writableHighWaterMark` (or even `maxQueueBytes`) are still delivered.
  send('status', initialStatus);
  if (closed) return;

  try {
    const unsub = hostController.subscribeEvents((type, payload) => send(type, payload));
    if (typeof unsub === 'function') {
      if (closed) {
        try { unsub(); } catch (_) { /* ignore */ }
      } else {
        unsubscribe = unsub;
      }
    }
  } catch (_) {
    cleanup();
    destroyResponse();
    return;
  }

  if (closed) return;

  heartbeat = setInterval(() => {
    if (closed) return;
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    if (waitingDrain || queue.length > 0) return;
    writeNow(': ping\n\n');
  }, heartbeatMs);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
}
