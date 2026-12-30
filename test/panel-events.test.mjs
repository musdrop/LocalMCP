import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';

import { openPanelEvents, panelEventStats, SSE_HEADERS } from '../src/panel-events.mjs';
import { createExternalMcpKernel } from '../src/kernel.mjs';

function makeMockStream({ writeImpl, hasDestroy = true } = {}) {
  const req = new EventEmitter();
  req.destroyed = false;

  const res = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  res.headersSent = false;
  res.statusCode = null;
  res.headers = null;
  res.writes = [];
  res.endCalled = false;
  res.destroyCalled = false;

  res.writeHead = (code, headers) => {
    res.statusCode = code;
    res.headers = headers;
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.writes.push(chunk);
    if (writeImpl) return writeImpl(chunk, res);
    return true;
  };
  res.end = () => {
    res.endCalled = true;
    res.writableEnded = true;
  };
  if (hasDestroy) {
    res.destroy = () => {
      res.destroyCalled = true;
      res.destroyed = true;
      res.emit('close');
    };
  }
  return { req, res };
}

function makeController({ status = { ok: true }, onSubscribe } = {}) {
  const listeners = new Set();
  let unsubscribeCalls = 0;
  return {
    getStatus: typeof status === 'function' ? status : () => status,
    subscribeEvents: (fn) => {
      if (onSubscribe) onSubscribe(fn);
      listeners.add(fn);
      return () => {
        unsubscribeCalls += 1;
        listeners.delete(fn);
      };
    },
    emit: (type, payload) => {
      for (const fn of Array.from(listeners)) fn(type, payload);
    },
    get listenerCount() {
      return listeners.size;
    },
    get unsubscribeCalls() {
      return unsubscribeCalls;
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startMockMcpServer(handleToolCall) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const respond = (result) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    };
    const respondError = (code, message) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code, message } }));
    };
    if (body.method === 'initialize') {
      return respond({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-upstream', version: '1.0.0' },
      });
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (body.method === 'tools/list') {
      return respond({
        tools: [
          {
            name: 'echo',
            description: 'echo tool',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'fail_result',
            description: 'returns isError',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'fail_rpc',
            description: 'returns jsonrpc error',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'slow_a',
            description: 'delayed call A',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'slow_b',
            description: 'delayed call B',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    }
    if (body.method === 'tools/call') {
      return handleToolCall(body.params.name, body.params.arguments || {}, respond, respondError);
    }
    return respondError(-32601, `Unknown method: ${body.method}`);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('openPanelEvents preserves SSE headers, events, heartbeat, and cleans up over HTTP', async () => {
  const before = panelEventStats();
  const largePad = 'x'.repeat(64 * 1024); // > 16 KiB Node default highWaterMark
  const controller = makeController({ status: { mode: 'readonly', pad: largePad } });

  const server = http.createServer((req, res) => {
    openPanelEvents(req, res, controller, {
      heartbeatMs: 40,
      drainTimeoutMs: 2000,
      maxQueueBytes: 4096, // intentionally smaller than initial status
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    let received = '';
    let headers;
    const req = http.get(`http://127.0.0.1:${port}/api/events`, (res) => {
      headers = res.headers;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        received += chunk;
      });
    });

    const waitFor = async (predicate, label) => {
      for (let i = 0; i < 80; i += 1) {
        if (predicate()) return;
        await sleep(20);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    await waitFor(() => received.includes('"mode":"readonly"') && received.includes('\n\n'), 'initial large status');
    assert.equal(headers['content-type'], SSE_HEADERS['Content-Type']);
    assert.equal(headers['cache-control'], SSE_HEADERS['Cache-Control']);
    assert.equal(headers['x-content-type-options'], SSE_HEADERS['X-Content-Type-Options']);
    assert.equal(headers['referrer-policy'], SSE_HEADERS['Referrer-Policy']);
    assert.equal(panelEventStats().connections, before.connections + 1);
    assert.equal(received.includes(largePad), true);
    assert.match(received, /^event: status\ndata: /);

    controller.emit('activity', [{ auditId: 'a1', tool: 'echo' }]);
    await waitFor(() => received.includes('event: activity\ndata: [{"auditId":"a1","tool":"echo"}]\n\n'), 'activity event');
    await waitFor(() => received.includes(': ping\n\n'), 'heartbeat ping');

    assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects);

    req.destroy();
    await waitFor(() => controller.unsubscribeCalls === 1, 'unsubscribe on client close');
    assert.equal(controller.listenerCount, 0);
    assert.equal(panelEventStats().connections, before.connections);
    assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('openPanelEvents handles initial status exceeding highWaterMark and flushes queued events after drain', () => {
  const before = panelEventStats();
  const largePad = 'z'.repeat(48 * 1024);
  const controller = makeController({ status: { big: largePad } });
  let backpressureOnce = true;
  const { req, res } = makeMockStream({
    writeImpl: () => {
      if (backpressureOnce) {
        backpressureOnce = false;
        return false;
      }
      return true;
    },
  });

  openPanelEvents(req, res, controller, {
    heartbeatMs: 5000,
    drainTimeoutMs: 5000,
    maxQueueBytes: 1024, // smaller than initial status payload
    maxQueueItems: 4,
  });

  assert.equal(res.writes.length, 1);
  assert.match(res.writes[0], /^event: status\ndata: /);
  assert.equal(res.destroyCalled, false);
  assert.equal(panelEventStats().connections, before.connections + 1);
  assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects);

  // Follow-up events queue while waiting for drain.
  controller.emit('activity', [{ id: 1 }]);
  controller.emit('audit', { id: 'e1' });
  assert.equal(res.writes.length, 1);

  // Once the client drains, queued events flush in order.
  res.emit('drain');
  assert.equal(res.writes.length, 3);
  assert.equal(res.writes[1], 'event: activity\ndata: [{"id":1}]\n\n');
  assert.equal(res.writes[2], 'event: audit\ndata: {"id":"e1"}\n\n');
  assert.equal(res.destroyCalled, false);

  req.emit('close');
  req.emit('close'); // idempotent
  assert.equal(controller.unsubscribeCalls, 1);
  assert.equal(panelEventStats().connections, before.connections);
  assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects);
});

test('openPanelEvents disconnects slow client on drain timeout', async () => {
  const before = panelEventStats();
  const controller = makeController({ status: { ok: true } });
  const { req, res } = makeMockStream({ writeImpl: () => false });

  openPanelEvents(req, res, controller, {
    heartbeatMs: 5000,
    drainTimeoutMs: 40,
    maxQueueBytes: 1024 * 1024,
  });

  assert.equal(panelEventStats().connections, before.connections + 1);
  await sleep(100);

  assert.equal(res.destroyCalled, true);
  assert.equal(controller.unsubscribeCalls, 1);
  assert.equal(controller.listenerCount, 0);
  assert.equal(panelEventStats().connections, before.connections);
  assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects + 1);

  // Late events after disconnect are ignored.
  const writeCount = res.writes.length;
  controller.emit('status', { after: true });
  assert.equal(res.writes.length, writeCount);
});

test('openPanelEvents disconnects slow client when queued bytes or items exceed limit', () => {
  // Byte limit
  {
    const before = panelEventStats();
    const controller = makeController({ status: { ok: true } });
    const { req, res } = makeMockStream({ writeImpl: () => false });

    openPanelEvents(req, res, controller, {
      heartbeatMs: 5000,
      drainTimeoutMs: 5000,
      maxQueueBytes: 80,
      maxQueueItems: 100,
    });

    controller.emit('msg', { a: '12345' });
    assert.equal(res.destroyCalled, false);

    controller.emit('msg', { a: 'x'.repeat(100) });
    assert.equal(res.destroyCalled, true);
    assert.equal(controller.unsubscribeCalls, 1);
    assert.equal(panelEventStats().connections, before.connections);
    assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects + 1);
  }

  // Item limit
  {
    const before = panelEventStats();
    const controller = makeController({ status: { ok: true } });
    const { req, res } = makeMockStream({ writeImpl: () => false });

    openPanelEvents(req, res, controller, {
      heartbeatMs: 5000,
      drainTimeoutMs: 5000,
      maxQueueBytes: 1024 * 1024,
      maxQueueItems: 2,
    });

    controller.emit('msg', { i: 1 });
    controller.emit('msg', { i: 2 });
    assert.equal(res.destroyCalled, false);

    controller.emit('msg', { i: 3 });
    assert.equal(res.destroyCalled, true);
    assert.equal(controller.unsubscribeCalls, 1);
    assert.equal(panelEventStats().connections, before.connections);
    assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects + 1);
  }
});

test('openPanelEvents cleans up on write errors, controller throws, and skips unserializable events', () => {
  // Synchronous write error
  {
    const before = panelEventStats();
    const controller = makeController({ status: { ok: true } });
    const { req, res } = makeMockStream({
      writeImpl: () => { throw new Error('EPIPE'); },
    });
    openPanelEvents(req, res, controller, { heartbeatMs: 5000, drainTimeoutMs: 5000 });
    assert.equal(res.destroyCalled, true);
    assert.equal(controller.unsubscribeCalls, 0);
    assert.equal(panelEventStats().connections, before.connections);
    assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects);
  }

  // getStatus throws
  {
    const before = panelEventStats();
    const controller = makeController({
      status: () => { throw new Error('status boom'); },
    });
    const { req, res } = makeMockStream();
    openPanelEvents(req, res, controller);
    assert.equal(res.destroyCalled, true);
    assert.equal(controller.unsubscribeCalls, 0);
    assert.equal(panelEventStats().connections, before.connections);
  }

  // subscribeEvents throws
  {
    const before = panelEventStats();
    const controller = {
      getStatus: () => ({ ok: true }),
      subscribeEvents: () => { throw new Error('subscribe boom'); },
    };
    const { req, res } = makeMockStream();
    openPanelEvents(req, res, controller);
    assert.equal(res.destroyCalled, true);
    assert.equal(panelEventStats().connections, before.connections);
  }

  // Unserializable event skipped safely
  {
    const before = panelEventStats();
    const controller = makeController({ status: { ok: true } });
    const { req, res } = makeMockStream();
    openPanelEvents(req, res, controller);
    const circular = {};
    circular.self = circular;
    controller.emit('bad', circular);
    controller.emit('good', { ok: 2 });
    assert.equal(res.writes.length, 2);
    assert.equal(res.writes[1], 'event: good\ndata: {"ok":2}\n\n');
    res.emit('error', new Error('socket reset'));
    assert.equal(controller.unsubscribeCalls, 1);
    assert.equal(panelEventStats().connections, before.connections);
    assert.equal(panelEventStats().slowDisconnects, before.slowDisconnects);
  }

  // writeHead throws
  {
    const before = panelEventStats();
    const controller = makeController({ status: { ok: true } });
    const { req, res } = makeMockStream();
    res.writeHead = () => { throw new Error('headers sent'); };
    openPanelEvents(req, res, controller);
    assert.equal(controller.listenerCount, 0);
    assert.equal(panelEventStats().connections, before.connections);
  }
});

test('external kernel removes activeCalls before emitting call_end on success, isError, failure, and concurrent calls', async () => {
  let releaseA;
  let releaseB;
  const mock = await startMockMcpServer((name, _args, respond, respondError) => {
    if (name === 'echo') {
      return respond({ content: [{ type: 'text', text: 'ok' }] });
    }
    if (name === 'fail_result') {
      return respond({ isError: true, content: [{ type: 'text', text: 'upstream tool failed' }] });
    }
    if (name === 'fail_rpc') {
      return respondError(-32000, 'upstream rpc boom');
    }
    if (name === 'slow_a') {
      return new Promise((resolve) => {
        releaseA = () => {
          respond({ content: [{ type: 'text', text: 'A' }] });
          resolve();
        };
      });
    }
    if (name === 'slow_b') {
      return new Promise((resolve) => {
        releaseB = () => {
          respond({ content: [{ type: 'text', text: 'B' }] });
          resolve();
        };
      });
    }
    return respondError(-32602, `unknown tool ${name}`);
  });

  const events = [];
  let kernel;
  kernel = createExternalMcpKernel({
    kernel: {
      type: 'http',
      http: { url: mock.url, timeoutMs: 5000 },
      gateway: { readOnlyOnly: false, approvalMode: 'upstream' },
    },
    auditEnabled: false,
    onEvent: (evt) => {
      if (evt.type === 'call_start' || evt.type === 'call_end') {
        events.push({
          type: evt.type,
          tool: evt.type === 'call_start' ? evt.call.tool : evt.entry.tool,
          id: evt.type === 'call_start' ? evt.call.auditId : evt.entry.id,
          ok: evt.type === 'call_end' ? evt.entry.ok : undefined,
          errorCode: evt.type === 'call_end' ? evt.entry.errorCode : undefined,
          activeTools: kernel.listActiveCalls().map((c) => c.tool),
        });
      }
    },
  });

  try {
    await kernel.connect();

    // 1. Success path
    events.length = 0;
    const okRes = await kernel.execute('echo', {});
    assert.equal(okRes.mcpResult.isError, undefined);
    const okStart = events.find((e) => e.type === 'call_start');
    const okEnd = events.find((e) => e.type === 'call_end');
    assert.deepEqual(okStart.activeTools, ['echo']);
    assert.equal(okEnd.ok, true);
    assert.deepEqual(okEnd.activeTools, []);

    // 2. Upstream isError=true path
    events.length = 0;
    const errRes = await kernel.execute('fail_result', {});
    assert.equal(errRes.mcpResult.isError, true);
    const errEnd = events.find((e) => e.type === 'call_end');
    assert.equal(errEnd.ok, false);
    assert.equal(errEnd.errorCode, 'UPSTREAM_TOOL_ERROR');
    assert.deepEqual(errEnd.activeTools, []);

    // 3. Thrown JSON-RPC error path
    events.length = 0;
    await assert.rejects(() => kernel.execute('fail_rpc', {}));
    const rpcEnd = events.find((e) => e.type === 'call_end');
    assert.equal(rpcEnd.ok, false);
    assert.deepEqual(rpcEnd.activeTools, []);

    // 4. Local validation failure path (UNKNOWN_TOOL)
    events.length = 0;
    await assert.rejects(() => kernel.execute('does_not_exist', {}), /does_not_exist/);
    const unkEnd = events.find((e) => e.type === 'call_end');
    assert.equal(unkEnd.ok, false);
    assert.equal(unkEnd.errorCode, 'UNKNOWN_TOOL');
    assert.deepEqual(unkEnd.activeTools, []);

    // 5. Concurrent calls: finishing slow_a removes only slow_a before call_end
    events.length = 0;
    const pA = kernel.execute('slow_a', {});
    const pB = kernel.execute('slow_b', {});
    for (let i = 0; i < 50 && (!releaseA || !releaseB); i += 1) {
      await sleep(10);
    }
    assert.ok(releaseA && releaseB);
    releaseA();
    await pA;
    const endA = events.find((e) => e.type === 'call_end' && e.tool === 'slow_a');
    assert.deepEqual(endA.activeTools, ['slow_b']);
    releaseB();
    await pB;
    const endB = events.find((e) => e.type === 'call_end' && e.tool === 'slow_b');
    assert.deepEqual(endB.activeTools, []);
    assert.deepEqual(kernel.listActiveCalls(), []);
  } finally {
    await kernel.close();
    await mock.close();
  }
});
