// Pure-Node tests for the built-in RFC 6455 WebSocket client (M553 P1-1 regression).
// Uses a real loopback TCP/HTTP upgrade server (no Chrome, no third-party deps) to prove the
// Node 20 CDP WebSocket path works end-to-end with the unmodified `createCdpClient` from
// `tools/air-demo/run-headless.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

import {
  NodeBuiltinWebSocket,
  createNodeWebSocket,
  encodeClientFrame,
  resolveCdpWebSocketCtor,
  WS_READY_STATE,
} from '../../tools/air-sample-runner/ws-client.mjs';
import { createCdpClient } from '../../tools/air-demo/run-headless.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  return Buffer.concat([header, data]);
}

function readOneClientFrame(parser) {
  const buf = parser.buffer;
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = buf.readUInt32BE(2) * 0x100000000 + buf.readUInt32BE(6);
    offset = 10;
  }
  let mask = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    mask = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;
  let payload = buf.subarray(offset, offset + len);
  if (masked) {
    const unmasked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3];
    payload = unmasked;
  }
  parser.buffer = buf.subarray(offset + len);
  return { fin, opcode, masked, payload };
}

function startWsTestServer(options = {}) {
  const state = {
    handshakes: [],
    frames: [],
    pongs: [],
    sockets: [],
    closedFrames: 0,
  };
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    state.handshakes.push(req.headers);
    socket.on('error', () => {});
    if (options.badAccept) {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: invalid-accept\r\n\r\n');
      socket.end();
      return;
    }
    const accept = crypto.createHash('sha1')
      .update(String(req.headers['sec-websocket-key']) + WS_GUID)
      .digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));
    state.sockets.push(socket);
    const parser = { buffer: Buffer.alloc(0) };
    const send = (opcode, payload, fin = true) => socket.write(encodeServerFrame(opcode, payload, fin));
    socket.on('data', (chunk) => {
      parser.buffer = Buffer.concat([parser.buffer, chunk]);
      for (;;) {
        const frame = readOneClientFrame(parser);
        if (!frame) break;
        state.frames.push(frame);
        if (frame.opcode === 0x8) {
          state.closedFrames += 1;
          const body = Buffer.alloc(2);
          body.writeUInt16BE(1000, 0);
          try {
            send(0x8, body);
            socket.end();
          } catch {
            // Socket already gone.
          }
          continue;
        }
        if (frame.opcode === 0xa) {
          state.pongs.push(frame.payload.toString('utf8'));
          continue;
        }
        if (frame.opcode === 0x1) {
          const text = frame.payload.toString('utf8');
          if (typeof options.onText === 'function') options.onText(text, { socket, state, send });
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        state,
        server,
        wsUrl: (p = '/ws') => `ws://127.0.0.1:${port}${p}`,
        close: () => new Promise((r) => {
          for (const s of state.sockets) {
            try { s.destroy(); } catch { /* ignore */ }
          }
          server.close(() => r());
        }),
      });
    });
  });
}

function attachCollector(ws) {
  const events = [];
  ws.addEventListener('open', () => events.push({ type: 'open' }));
  ws.addEventListener('message', (ev) => events.push({ type: 'message', data: ev.data }));
  ws.addEventListener('error', (ev) => events.push({ type: 'error', message: ev.message }));
  ws.addEventListener('close', (ev) => events.push({ type: 'close', code: ev.code, reason: ev.reason }));
  return events;
}

async function waitFor(predicate, label = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('ws-client: handshake, masked client frames, fragmented server frames, ping/pong and close', async () => {
  const srv = await startWsTestServer({
    onText(text, { send }) {
      if (text === 'hello') {
        send(0x9, Buffer.from('hb'), true);
        send(0x1, Buffer.from('wo'), false);
        send(0x0, Buffer.from('rld'), true);
      } else if (text === 'big') {
        send(0x1, Buffer.from('x'.repeat(300)), true);
      }
    },
  });
  try {
    const ws = new NodeBuiltinWebSocket(srv.wsUrl('/devtools/page/1'));
    const events = attachCollector(ws);
    await waitFor(() => events.some((e) => e.type === 'open'), 'open');
    assert.equal(ws.readyState, WS_READY_STATE.OPEN);
    const handshake = srv.state.handshakes[0];
    assert.equal(handshake.upgrade.toLowerCase(), 'websocket');
    assert.equal(handshake['sec-websocket-version'], '13');
    assert.equal(Buffer.from(String(handshake['sec-websocket-key']), 'base64').length, 16);

    ws.send('hello');
    await waitFor(() => events.some((e) => e.type === 'message' && e.data === 'world'), 'fragmented message');
    await waitFor(() => srv.state.pongs.some((p) => p === 'hb'), 'pong for ping');

    ws.send('big');
    await waitFor(() => events.some((e) => e.type === 'message' && typeof e.data === 'string' && e.data.length === 300), '16-bit length message');

    assert.ok(srv.state.frames.length >= 2);
    for (const frame of srv.state.frames) assert.equal(frame.masked, true, 'client frames must be masked');

    ws.close(1000, 'bye');
    await waitFor(() => events.some((e) => e.type === 'close'), 'close event');
    assert.equal(ws.readyState, WS_READY_STATE.CLOSED);
    await waitFor(() => srv.state.closedFrames === 1, 'server close frame');
    assert.equal(events.filter((e) => e.type === 'close').length, 1);
  } finally {
    await srv.close();
  }
});

test('ws-client: createCdpClient works over NodeBuiltinWebSocket (Node 20 built-ins path)', async () => {
  const srv = await startWsTestServer({
    onText(text, { send }) {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (!msg || typeof msg.method !== 'string') return;
      const reply = (result) => send(0x1, Buffer.from(JSON.stringify({ id: msg.id, result })), true);
      if (msg.method === 'Target.getTargets') {
        reply({ targetInfos: [{ targetId: 'page-1', type: 'page' }] });
        send(0x1, Buffer.from(JSON.stringify({
          method: 'Runtime.consoleAPICalled',
          params: { type: 'error', args: [{ value: 'event over builtin ws' }] },
          sessionId: 'S1',
        })), true);
      } else if (msg.method === 'Target.attachToTarget') {
        reply({ sessionId: 'S1' });
      } else {
        reply({});
      }
    },
  });
  try {
    const client = createCdpClient(srv.wsUrl('/devtools/browser/fake'), {
      WebSocket: NodeBuiltinWebSocket,
      callTimeoutMs: 3000,
    });
    const events = [];
    client.on('Runtime.consoleAPICalled', (params) => events.push(params));
    await client.connect();
    const targets = await client.send('Target.getTargets');
    assert.deepEqual(targets.targetInfos, [{ targetId: 'page-1', type: 'page' }]);
    const attached = await client.send('Target.attachToTarget', { targetId: 'page-1', flatten: true });
    assert.equal(attached.sessionId, 'S1');
    await client.send('Runtime.enable', {}, 'S1');
    await waitFor(() => events.length === 1, 'CDP event listener');
    assert.equal(events[0].args[0].value, 'event over builtin ws');
    assert.ok(srv.state.frames.every((f) => f.masked === true));

    client.close();
    await waitFor(() => srv.state.closedFrames === 1, 'client close frame');
    await waitFor(() => srv.state.sockets.every((s) => s.destroyed || s.readableEnded || s.writableEnded !== undefined), 'socket shutdown');
  } finally {
    await srv.close();
  }
});

test('ws-client: resolveCdpWebSocketCtor prefers deps.WebSocket, then host global, then builtin', () => {
  class CustomWs {}
  class FakeGlobalWs {}
  assert.equal(resolveCdpWebSocketCtor({ WebSocket: CustomWs }, FakeGlobalWs), CustomWs);
  assert.equal(resolveCdpWebSocketCtor({}, FakeGlobalWs), FakeGlobalWs);
  assert.equal(resolveCdpWebSocketCtor({}, null), NodeBuiltinWebSocket);
  assert.equal(resolveCdpWebSocketCtor({ WebSocket: null }, null), NodeBuiltinWebSocket);
  assert.equal(typeof createNodeWebSocket, 'function');
});

test('ws-client: invalid URL, unsupported scheme, and refused connections emit error then close', async () => {
  for (const [url, pattern] of [
    ['wss://127.0.0.1:1/ws', /unsupported WebSocket scheme/],
    ['not a url', /invalid WebSocket URL/],
  ]) {
    const ws = new NodeBuiltinWebSocket(url);
    const events = attachCollector(ws);
    await waitFor(() => events.some((e) => e.type === 'close'), `close for ${url}`);
    const errorEvent = events.find((e) => e.type === 'error');
    assert.ok(errorEvent, `expected error event for ${url}`);
    assert.match(errorEvent.message, pattern);
    assert.equal(events.findIndex((e) => e.type === 'error') < events.findIndex((e) => e.type === 'close'), true);
    assert.equal(ws.readyState, WS_READY_STATE.CLOSED);
  }

  // Closed loopback port → connection refused emits error then close.
  const tmpServer = net.createServer();
  const port = await new Promise((resolve) => {
    tmpServer.listen(0, '127.0.0.1', () => resolve(tmpServer.address().port));
  });
  await new Promise((resolve) => tmpServer.close(resolve));
  const refused = new NodeBuiltinWebSocket(`ws://127.0.0.1:${port}/ws`);
  const refusedEvents = attachCollector(refused);
  await waitFor(() => refusedEvents.some((e) => e.type === 'close'), 'refused close');
  assert.ok(refusedEvents.some((e) => e.type === 'error'));
  assert.equal(refused.readyState, WS_READY_STATE.CLOSED);
});

test('ws-client: handshake with invalid Sec-WebSocket-Accept fails closed', async () => {
  const srv = await startWsTestServer({ badAccept: true });
  try {
    const ws = new NodeBuiltinWebSocket(srv.wsUrl('/devtools/page/1'));
    const events = attachCollector(ws);
    await waitFor(() => events.some((e) => e.type === 'close'), 'bad accept close');
    const errorEvent = events.find((e) => e.type === 'error');
    assert.ok(errorEvent);
    assert.match(errorEvent.message, /Sec-WebSocket-Accept/);
    assert.equal(ws.readyState, WS_READY_STATE.CLOSED);
  } finally {
    await srv.close();
  }
});

test('ws-client: encodeClientFrame masks payload for 7/16/64-bit lengths', () => {
  const mask = Buffer.from([1, 2, 3, 4]);
  const short = encodeClientFrame(0x1, Buffer.from('abc'), mask);
  assert.equal(short[0], 0x81);
  assert.equal(short[1], 0x80 | 3);
  assert.deepEqual([...short.subarray(2, 6)], [1, 2, 3, 4]);
  assert.deepEqual([...short.subarray(6)], [0x61 ^ 1, 0x62 ^ 2, 0x63 ^ 3]);

  const medium = encodeClientFrame(0x1, Buffer.alloc(200, 0x41), mask);
  assert.equal(medium[1], 0x80 | 126);
  assert.equal(medium.readUInt16BE(2), 200);
  assert.equal(medium.length, 4 + 4 + 200);

  const large = encodeClientFrame(0x1, Buffer.alloc(70000, 0x42), mask);
  assert.equal(large[1], 0x80 | 127);
  assert.equal(large.readUInt32BE(2), 0);
  assert.equal(large.readUInt32BE(6), 70000);
  assert.equal(large.length, 10 + 4 + 70000);
});
