/**
 * Minimal RFC 6455 WebSocket client over Node built-ins (`node:net` + `node:crypto`) (M553).
 *
 * Node 20 does not expose `globalThis.WebSocket` without `--experimental-websocket`
 * (`lib/internal/process/pre_execution.js` gates it behind the flag), but `audit/package.json`
 * and the PR gate target Node >= 20. `createCdpClient` from `tools/air-demo/run-headless.mjs`
 * accepts an injected `options.WebSocket`; this module supplies a built-in-only implementation
 * with the subset of the browser WebSocket interface the CDP client uses:
 *   - `new NodeBuiltinWebSocket(url)` (only `ws://`; loopback DevTools endpoint)
 *   - `readyState` (0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED)
 *   - `addEventListener(type, fn[, options])` / `removeEventListener` for
 *     `open` / `message` (`{ data }`) / `error` (`{ message }`) / `close`
 *   - `send(string)` (masked client text frame) and `close(code?, reason?)`
 *
 * No third-party dependencies. Handshake validates `Sec-WebSocket-Accept`; incoming frames
 * support 7/16/64-bit lengths, fragmentation, ping (auto-pong), pong and close. Client frames
 * are always masked per RFC 6455 §5.3.
 */

import net from 'node:net';
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export const WS_READY_STATE = Object.freeze({
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
});

/**
 * Encode one masked client frame (RFC 6455 §5.3 client-to-server frames must be masked).
 */
export function encodeClientFrame(opcode, payload, maskKey) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
  const mask = maskKey || crypto.randomBytes(4);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(6);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(8);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(14);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ mask[i & 3];
  mask.copy(header, header.length - 4);
  return Buffer.concat([header, masked]);
}

export class NodeBuiltinWebSocket {
  constructor(url) {
    this.url = String(url);
    this.readyState = WS_READY_STATE.CONNECTING;
    this._listeners = new Map();
    this._socket = null;
    this._buffer = Buffer.alloc(0);
    this._handshakeComplete = false;
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._errorEmitted = false;
    this._peerCloseCode = 1006;
    this._peerCloseReason = '';
    this._closeTimer = null;

    let parsed;
    try {
      parsed = new URL(this.url);
    } catch {
      this._failAsync(new Error(`invalid WebSocket URL: ${this.url}`));
      return;
    }
    if (parsed.protocol !== 'ws:') {
      this._failAsync(new Error(`unsupported WebSocket scheme ${parsed.protocol} (only ws:// is supported)`));
      return;
    }
    const rawHost = parsed.hostname || '';
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    const port = parsed.port ? Number(parsed.port) : 80;
    const resource = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const key = crypto.randomBytes(16).toString('base64');
    this._expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

    let socket;
    try {
      socket = net.connect({ host, port });
    } catch (err) {
      this._failAsync(err);
      return;
    }
    this._socket = socket;
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    socket.on('connect', () => {
      const request = [
        `GET ${resource} HTTP/1.1`,
        `Host: ${parsed.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ].join('\r\n');
      try {
        socket.write(request + '\r\n\r\n');
      } catch (err) {
        this._fail(err);
      }
    });
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this._recordError(err));
    socket.on('close', () => this._onSocketClose());
  }

  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return;
    const key = String(type);
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    this._listeners.get(key).push({ fn, once: Boolean(options && options.once) });
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(String(type));
    if (!list) return;
    const next = list.filter((entry) => entry.fn !== fn);
    if (next.length === 0) this._listeners.delete(String(type));
    else this._listeners.set(String(type), next);
  }

  send(data) {
    if (this.readyState !== WS_READY_STATE.OPEN) throw new Error('WebSocket is not open');
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    if (!this._writeFrame(OP_TEXT, Buffer.from(text, 'utf8'))) throw new Error('WebSocket send failed');
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WS_READY_STATE.CLOSING || this.readyState === WS_READY_STATE.CLOSED) return;
    if (this.readyState === WS_READY_STATE.CONNECTING) {
      this.readyState = WS_READY_STATE.CLOSING;
      if (this._socket) {
        try { this._socket.destroy(); } catch { /* already gone */ }
        this._armCloseTimer();
      } else {
        this._finalize(1006, '');
      }
      return;
    }
    this.readyState = WS_READY_STATE.CLOSING;
    const closeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
    const reasonBytes = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
    const body = Buffer.allocUnsafe(2 + reasonBytes.length);
    body.writeUInt16BE(closeCode, 0);
    reasonBytes.copy(body, 2);
    this._writeFrame(OP_CLOSE, body);
    try { if (this._socket) this._socket.end(); } catch { /* ignore */ }
    this._armCloseTimer();
  }

  _armCloseTimer() {
    if (this._closeTimer) return;
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      try { if (this._socket) this._socket.destroy(); } catch { /* ignore */ }
      this._finalize(this._peerCloseCode, this._peerCloseReason);
    }, 1000);
    if (this._closeTimer && typeof this._closeTimer.unref === 'function') this._closeTimer.unref();
  }

  _emit(type, event) {
    const list = this._listeners.get(type);
    if (!list || list.length === 0) return;
    const copy = list.slice();
    for (const entry of copy) {
      if (entry.once) this.removeEventListener(type, entry.fn);
      try {
        entry.fn.call(this, event);
      } catch {
        // Listener isolation mirrors browser EventTarget semantics.
      }
    }
  }

  _recordError(err) {
    if (this._errorEmitted) return;
    this._errorEmitted = true;
    this._emit('error', {
      message: err && err.message ? String(err.message) : String(err),
      error: err || null,
    });
  }

  _fail(err) {
    this._recordError(err);
    if (this._socket) {
      try { this._socket.destroy(); } catch { /* ignore */ }
    }
    this._finalize(1006, '');
  }

  _failAsync(err) {
    queueMicrotask(() => this._fail(err));
  }

  _onSocketClose() {
    this._finalize(this._peerCloseCode, this._peerCloseReason);
  }

  _finalize(code, reason) {
    if (this.readyState === WS_READY_STATE.CLOSED) return;
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this.readyState = WS_READY_STATE.CLOSED;
    this._emit('close', {
      code: typeof code === 'number' ? code : 1006,
      reason: String(reason || ''),
      wasClean: code === 1000,
    });
  }

  _writeFrame(opcode, payload) {
    const socket = this._socket;
    if (!socket || socket.destroyed) return false;
    try {
      socket.write(encodeClientFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  _onData(chunk) {
    if (this.readyState === WS_READY_STATE.CLOSED) return;
    this._buffer = this._buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this._buffer, chunk]);
    if (!this._handshakeComplete) {
      const idx = this._buffer.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (this._buffer.length > 65536) this._fail(new Error('WebSocket handshake response too large'));
        return;
      }
      const head = this._buffer.subarray(0, idx).toString('latin1');
      this._buffer = this._buffer.subarray(idx + 4);
      const lines = head.split('\r\n');
      const statusLine = lines.shift() || '';
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
      if (!statusMatch || Number(statusMatch[1]) !== 101) {
        this._fail(new Error(`WebSocket handshake failed: ${statusLine || 'empty response'}`));
        return;
      }
      const headers = new Map();
      for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      if (headers.get('sec-websocket-accept') !== this._expectedAccept) {
        this._fail(new Error('WebSocket handshake failed: invalid Sec-WebSocket-Accept'));
        return;
      }
      this._handshakeComplete = true;
      this.readyState = WS_READY_STATE.OPEN;
      this._emit('open', {});
    }
    this._parseFrames();
  }

  _parseFrames() {
    while (this.readyState === WS_READY_STATE.OPEN || this.readyState === WS_READY_STATE.CLOSING) {
      const buf = this._buffer;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (rsv !== 0) {
        this._fail(new Error('WebSocket frame has reserved bits set'));
        return;
      }
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        len = hi * 0x100000000 + lo;
        offset = 10;
      }
      if (!Number.isSafeInteger(len) || len > MAX_MESSAGE_BYTES) {
        this._fail(new Error('WebSocket frame exceeds size limit'));
        return;
      }
      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return;
      let payload = buf.subarray(offset, offset + len);
      if (masked) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }
      this._buffer = buf.subarray(offset + len);
      this._handleFrame(fin, opcode, payload);
      if (this.readyState === WS_READY_STATE.CLOSED) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OP_PING) {
      this._writeFrame(OP_PONG, payload);
      return;
    }
    if (opcode === OP_PONG) return;
    if (opcode === OP_CLOSE) {
      let code = 1005;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this._peerCloseCode = code;
      this._peerCloseReason = reason;
      if (this.readyState === WS_READY_STATE.OPEN) {
        this.readyState = WS_READY_STATE.CLOSING;
        const body = Buffer.alloc(2);
        body.writeUInt16BE(1000, 0);
        this._writeFrame(OP_CLOSE, body);
      }
      try { if (this._socket) this._socket.end(); } catch { /* ignore */ }
      this._armCloseTimer();
      return;
    }
    if (opcode === OP_CONT) {
      if (!this._fragmentOpcode) {
        this._fail(new Error('WebSocket continuation frame without start frame'));
        return;
      }
      this._fragments.push(payload);
    } else if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (this._fragmentOpcode) {
        this._fail(new Error('WebSocket new data frame during fragmented message'));
        return;
      }
      this._fragmentOpcode = opcode;
      this._fragments = [payload];
    } else {
      this._fail(new Error(`WebSocket unsupported opcode ${opcode}`));
      return;
    }
    if (!fin) return;
    const full = this._fragments.length === 1 ? this._fragments[0] : Buffer.concat(this._fragments);
    const kind = this._fragmentOpcode;
    this._fragmentOpcode = 0;
    this._fragments = [];
    if (kind === OP_TEXT) this._emit('message', { data: full.toString('utf8') });
    else this._emit('message', { data: full });
  }
}

/**
 * Resolve the WebSocket constructor passed to `createCdpClient`. Precedence: injected
 * `deps.WebSocket` > host global `WebSocket` (Node >= 22) > built-in RFC 6455 client
 * (Node 20 without flags). `globalWebSocket` is injectable for tests.
 */
export function resolveCdpWebSocketCtor(deps = {}, globalWebSocket = globalThis.WebSocket) {
  if (deps && typeof deps.WebSocket === 'function') return deps.WebSocket;
  if (typeof globalWebSocket === 'function') return globalWebSocket;
  return NodeBuiltinWebSocket;
}

export function createNodeWebSocket(url) {
  return new NodeBuiltinWebSocket(url);
}

export default NodeBuiltinWebSocket;
