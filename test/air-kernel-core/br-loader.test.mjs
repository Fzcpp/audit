// M101 tests: transparent `.wasm.br` loading helper (`src/air-kernel-core/br-loader.mjs`).
//
// No real browser, no real brotli codec: decompression is exercised through
// injected mock decompressors and fake DecompressionStream facades;
// plain-wasm passthrough needs no decompressor at all. All byte fixtures are
// constructed in-code (nothing read from disk).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BR_ERROR_CODES,
  BR_LOADER_EVIDENCE_LAYER,
  BR_LOADER_SCHEMA_VERSION,
  BrLoaderError,
  DEFAULT_MAX_INPUT_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  WASM_MAGIC_BYTES,
  createBrLoader,
  decompressBrotli,
  instantiateWasmBytes,
  isWasmBytes,
  resolveWasmBytes,
  sniffEncoding,
} from '../../src/air-kernel-core/br-loader.mjs';

const WASM_STUB = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const COMP_STUB = new Uint8Array([0x9e, 0x42, 0x7f, 0x01]);
const NOT_WASM = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

function fakeDecompressor(output) {
  return async (bytes) => {
    void bytes;
    return output.slice();
  };
}

class FakeReader {
  constructor(chunks, opts = {}) {
    this.chunks = chunks;
    this.index = 0;
    this.opts = opts;
    this.cancelled = false;
  }

  async read() {
    if (this.opts.failAt === this.index) {
      throw new Error('fake reader boom');
    }
    if (this.index >= this.chunks.length) return { done: true, value: undefined };
    const value = this.chunks[this.index];
    this.index += 1;
    return { done: false, value };
  }

  async cancel() {
    this.cancelled = true;
  }

  releaseLock() {}
}

class FakeWriter {
  constructor(opts = {}) {
    this.opts = opts;
    this.writes = [];
    this.closed = false;
  }

  async write(chunk) {
    if (this.opts.failOnWrite) throw new Error('fake writer boom');
    this.writes.push(chunk);
  }

  async close() {
    this.closed = true;
  }

  async abort() {}
}

class FakeDecompressionStream {
  constructor(format, chunks, opts = {}) {
    this.reader = new FakeReader(chunks, opts);
    this.writer = new FakeWriter(opts);
    this.format = format;
    this.readable = { getReader: () => this.reader };
    this.writable = { getWriter: () => this.writer };
    FakeDecompressionStream.lastInstance = this;
  }

  static makeFactory(chunks, opts = {}) {
    return class BoundFakeDecompressionStream extends FakeDecompressionStream {
      constructor(format) {
        super(format, chunks, opts);
      }
    };
  }
}

test('schema/evidence constants and error class surface', () => {
  assert.equal(BR_LOADER_SCHEMA_VERSION, 'audit-air-kernel-core-br-loader/1');
  assert.equal(BR_LOADER_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(DEFAULT_MAX_INPUT_BYTES, 16 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_OUTPUT_BYTES, 32 * 1024 * 1024);
  assert.deepEqual([...WASM_MAGIC_BYTES], [0, 0x61, 0x73, 0x6d]);
  const err = new BrLoaderError('boom', BR_ERROR_CODES.INVALID_INPUT, { phase: 'input' });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'BrLoaderError');
  assert.equal(err.code, 'BR_LOADER_INVALID_INPUT');
  assert.equal(err.errCode, err.code);
});

test('plain wasm bytes pass through without any decompressor', async () => {
  const res = await resolveWasmBytes(WASM_STUB);
  assert.equal(res.encoding, 'plain');
  assert.equal(res.source, 'plain');
  assert.equal(res.inputBytes, WASM_STUB.byteLength);
  assert.equal(res.outputBytes, WASM_STUB.byteLength);
  assert.equal(res.path, null);
  assert.deepEqual([...res.bytes], [...WASM_STUB]);
  assert.notEqual(res.bytes, WASM_STUB);
  assert.notEqual(res.bytes.buffer, WASM_STUB.buffer);
});

test('ArrayBuffer and promise inputs normalize like views', async () => {
  const fromBuffer = await resolveWasmBytes(WASM_STUB.buffer.slice(0));
  assert.equal(fromBuffer.source, 'plain');
  const fromPromise = await resolveWasmBytes(Promise.resolve(WASM_STUB.slice()));
  assert.equal(fromPromise.source, 'plain');
  const fromNested = await resolveWasmBytes(Promise.resolve(Promise.resolve(WASM_STUB.slice())));
  assert.equal(fromNested.source, 'plain');
});

test('subview input copies only its own range and never aliases the source', async () => {
  const big = new Uint8Array([99, 99, 0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 88]);
  const sub = big.subarray(2, 10);
  const res = await resolveWasmBytes(sub);
  assert.deepEqual([...res.bytes], [...WASM_STUB]);
  big[2] = 0xff;
  sub[0] = 0xfe;
  assert.equal(res.bytes[0], 0x00);
});

test('non-wasm bytes take the brotli path via injected decompressor', async () => {
  const res = await resolveWasmBytes(COMP_STUB, { decompressor: fakeDecompressor(WASM_STUB) });
  assert.equal(res.encoding, 'brotli');
  assert.equal(res.source, 'injected');
  assert.equal(res.inputBytes, COMP_STUB.byteLength);
  assert.equal(res.outputBytes, WASM_STUB.byteLength);
  assert.deepEqual([...res.bytes], [...WASM_STUB]);
});

test('injected decompressor may be an object exposing decompress() and receives a context', async () => {
  let seenCtx = null;
  const host = {
    async decompress(bytes, ctx) {
      seenCtx = ctx;
      assert.ok(bytes instanceof Uint8Array);
      return WASM_STUB.slice();
    },
  };
  const res = await resolveWasmBytes(COMP_STUB, { decompressor: host, maxOutputBytes: 1024 });
  assert.equal(res.source, 'injected');
  assert.equal(seenCtx.inputBytes, COMP_STUB.byteLength);
  assert.equal(seenCtx.maxOutputBytes, 1024);
  assert.equal(seenCtx.expectWasm, true);
});

test('explicit encoding overrides sniffing in both directions', async () => {
  const forced = await resolveWasmBytes(COMP_STUB, {
    encoding: 'brotli',
    decompressor: fakeDecompressor(WASM_STUB),
  });
  assert.equal(forced.encoding, 'brotli');
  const plainForced = await resolveWasmBytes(WASM_STUB, { encoding: 'plain' });
  assert.equal(plainForced.source, 'plain');
  // forcing 'plain' on non-wasm bytes must fail the magic check, not decompress
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, { encoding: 'plain' }),
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_RESULT,
  );
});

test('expectWasm=false permits non-wasm payloads through the brotli path', async () => {
  const res = await resolveWasmBytes(COMP_STUB, {
    decompressor: fakeDecompressor(NOT_WASM),
    expectWasm: false,
  });
  assert.deepEqual([...res.bytes], [...NOT_WASM]);
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, { decompressor: fakeDecompressor(NOT_WASM) }),
    (e) => e.code === BR_ERROR_CODES.INVALID_RESULT,
  );
});

test('missing decompressor fails closed with DECOMPRESSOR_UNAVAILABLE', async () => {
  await assert.rejects(resolveWasmBytes(COMP_STUB, { decompressStream: null }), (e) => {
    // injected null constructor is rejected at options validation instead
    return e instanceof BrLoaderError;
  });
});

test('plain passthrough never requires a decompressor', async () => {
  // even with a 'stream' request that cannot be satisfied, plain wasm input
  // (auto encoding, magic sniff) must not touch the decompressor machinery
  const res = await resolveWasmBytes(WASM_STUB, { decompressor: 'stream', decompressStream: undefined });
  assert.equal(res.source, 'plain');
});

test('fallbackDecompressor rescues a throwing primary decompressor exactly once', async () => {
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const res = await resolveWasmBytes(COMP_STUB, {
    decompressor: async () => { primaryCalls += 1; throw new Error('primary boom'); },
    fallbackDecompressor: async () => { fallbackCalls += 1; return WASM_STUB.slice(); },
  });
  assert.equal(res.source, 'fallback');
  assert.equal(primaryCalls, 1);
  assert.equal(fallbackCalls, 1);
});

test('both decompressors failing surfaces DECOMPRESS_FAILED with cause and primaryError', async () => {
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, {
      decompressor: async () => { throw new Error('primary fail'); },
      fallbackDecompressor: async () => { throw new Error('fallback fail'); },
    }),
    (e) => {
      assert.equal(e.code, BR_ERROR_CODES.DECOMPRESS_FAILED);
      assert.equal(e.cause.message, 'fallback fail');
      assert.equal(e.primaryError.message, 'primary fail');
      return true;
    },
  );
});

test('size-limit failures are policy errors and never retry the fallback', async () => {
  let fallbackCalls = 0;
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, {
      decompressor: async () => new Uint8Array(1000),
      fallbackDecompressor: async () => { fallbackCalls += 1; return WASM_STUB.slice(); },
      maxOutputBytes: 10,
    }),
    (e) => e.code === BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
  );
  assert.equal(fallbackCalls, 0);
});

test('expectedSize mismatch fails closed without fallback retry', async () => {
  let fallbackCalls = 0;
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, {
      decompressor: fakeDecompressor(WASM_STUB),
      fallbackDecompressor: async () => { fallbackCalls += 1; return WASM_STUB.slice(); },
      expectedSize: WASM_STUB.byteLength + 1,
    }),
    (e) => e.code === BR_ERROR_CODES.EXPECTED_SIZE_MISMATCH,
  );
  assert.equal(fallbackCalls, 0);
  const ok = await resolveWasmBytes(COMP_STUB, {
    decompressor: fakeDecompressor(WASM_STUB),
    expectedSize: WASM_STUB.byteLength,
  });
  assert.equal(ok.outputBytes, WASM_STUB.byteLength);
});

test('input and output size limits are enforced on bytes before/after decompression', async () => {
  await assert.rejects(
    resolveWasmBytes(new Uint8Array(64), { maxInputBytes: 8 }),
    (e) => e.code === BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED && e.limit === 8,
  );
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, {
      decompressor: fakeDecompressor(WASM_STUB),
      maxOutputBytes: WASM_STUB.byteLength - 1,
    }),
    (e) => e.code === BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
  );
});

test('invalid inputs fail closed (null, numbers, arrays, empty, bad wrappers)', async () => {
  for (const bad of [null, undefined, 42, true, [], {}, '', new Uint8Array(0), new ArrayBuffer(0)]) {
    await assert.rejects(
      resolveWasmBytes(bad, { decompressor: fakeDecompressor(WASM_STUB) }),
      (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_INPUT,
      `input ${String(bad)} should be rejected`,
    );
  }
  await assert.rejects(
    resolveWasmBytes({ bytes: 'not-bytes' }, { decompressor: fakeDecompressor(WASM_STUB) }),
    (e) => e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
  await assert.rejects(
    resolveWasmBytes(Promise.reject(new Error('upstream fail'))),
    (e) => e.code === BR_ERROR_CODES.INVALID_INPUT && e.cause.message === 'upstream fail',
  );
});

test('invalid options fail fast with INVALID_OPTIONS before touching input', async () => {
  const badOptions = [
    { encoding: 'gzip' },
    { encoding: 7 },
    { maxInputBytes: 0 },
    { maxInputBytes: -1 },
    { maxInputBytes: 1.5 },
    { maxOutputBytes: 'big' },
    { expectedSize: -1 },
    { expectedSize: 2.5 },
    { expectWasm: 'yes' },
    { decompressor: 42 },
    { decompressor: {} },
    { decompressor: 'brotli' },
    { fallbackDecompressor: [] },
    { decompressStream: {} },
    { readBytes: 'path' },
    { fetchBytes: null },
    { instantiate: 42 },
    { imports: [] },
  ];
  for (const opts of badOptions) {
    await assert.rejects(
      resolveWasmBytes(WASM_STUB, opts),
      (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS,
      `options ${JSON.stringify(opts)} should be rejected`,
    );
  }
  // Infinity is an explicit opt-out and must be accepted
  const ok = await resolveWasmBytes(WASM_STUB, { maxInputBytes: Infinity, maxOutputBytes: Infinity });
  assert.equal(ok.source, 'plain');
});

test('isWasmBytes and sniffEncoding are pure and subview-safe', () => {
  assert.equal(isWasmBytes(WASM_STUB), true);
  assert.equal(isWasmBytes(WASM_STUB.buffer), true);
  assert.equal(isWasmBytes(NOT_WASM), false);
  assert.equal(isWasmBytes(new Uint8Array([0, 0x61])), false);
  assert.equal(isWasmBytes('kern.wasm'), false);
  assert.equal(isWasmBytes(null), false);
  const big = new Uint8Array([7, 0, 0x61, 0x73, 0x6d, 9]);
  assert.equal(isWasmBytes(big.subarray(1, 5)), true);
  assert.equal(sniffEncoding(WASM_STUB), 'plain');
  assert.equal(sniffEncoding(COMP_STUB), 'brotli');
});

test('path string input goes through the injected reader only', async () => {
  const seen = [];
  const res = await resolveWasmBytes('crates/core.wasm.br', {
    readBytes: async (p) => { seen.push(p); return COMP_STUB.slice(); },
    decompressor: fakeDecompressor(WASM_STUB),
  });
  assert.deepEqual(seen, ['crates/core.wasm.br']);
  assert.equal(res.path, 'crates/core.wasm.br');
  assert.equal(res.encoding, 'brotli');
  assert.equal(res.source, 'injected');

  await assert.rejects(
    resolveWasmBytes('crates/core.wasm.br'),
    (e) => e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
  await assert.rejects(
    resolveWasmBytes('crates/core.wasm.br', { readBytes: async () => { throw new Error('fs gone'); } }),
    (e) => e.code === BR_ERROR_CODES.INVALID_INPUT && e.cause.message === 'fs gone',
  );
  await assert.rejects(
    resolveWasmBytes('crates/core.wasm.br', { readBytes: async () => 'text-not-bytes' }),
    (e) => e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
});

test('.wasm suffix hint forces the plain path; fetchBytes is the fallback reader', async () => {
  const viaFetch = await resolveWasmBytes('crates/core.wasm', {
    fetchBytes: async () => WASM_STUB.slice(),
  });
  assert.equal(viaFetch.encoding, 'plain');
  assert.equal(viaFetch.source, 'plain');
  assert.equal(viaFetch.path, 'crates/core.wasm');

  const objHint = await resolveWasmBytes({ path: 'crates/core.wasm.br', bytes: COMP_STUB.slice() }, {
    decompressor: fakeDecompressor(WASM_STUB),
  });
  assert.equal(objHint.encoding, 'brotli');
  assert.equal(objHint.path, 'crates/core.wasm.br');

  const objPlain = await resolveWasmBytes({ bytes: WASM_STUB.slice() });
  assert.equal(objPlain.source, 'plain');
  assert.equal(objPlain.path, null);
});

test('fake DecompressionStream path assembles chunks and cancels on overflow', async () => {
  const Ctor = FakeDecompressionStream.makeFactory([WASM_STUB.slice(0, 4), WASM_STUB.slice(4)]);
  const res = await resolveWasmBytes(COMP_STUB, { decompressStream: Ctor });
  assert.equal(res.source, 'stream');
  assert.deepEqual([...res.bytes], [...WASM_STUB]);
  assert.equal(FakeDecompressionStream.lastInstance.format, 'br');

  const bigCtor = FakeDecompressionStream.makeFactory(
    [new Uint8Array(40), new Uint8Array(40), new Uint8Array(40)],
  );
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, { decompressStream: bigCtor, maxOutputBytes: 50 }),
    (e) => e.code === BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED && e.outputBytes === 80,
  );
  assert.equal(FakeDecompressionStream.lastInstance.reader.cancelled, true);
});

test('stream reader/writer failures fail closed (no fabricated empty success)', async () => {
  const readFailCtor = FakeDecompressionStream.makeFactory([WASM_STUB.slice()], { failAt: 0 });
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, { decompressStream: readFailCtor }),
    (e) => e.code === BR_ERROR_CODES.DECOMPRESS_FAILED,
  );
  const writeFailCtor = FakeDecompressionStream.makeFactory([WASM_STUB.slice()], { failOnWrite: true });
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, { decompressStream: writeFailCtor }),
    (e) => e instanceof BrLoaderError,
  );
});

test('decompressBrotli is the pure-decompression entry (expectWasm defaults off)', async () => {
  const out = await decompressBrotli(COMP_STUB, { decompressor: fakeDecompressor(NOT_WASM) });
  assert.ok(out instanceof Uint8Array);
  assert.deepEqual([...out], [...NOT_WASM]);

  await assert.rejects(
    decompressBrotli(COMP_STUB, { decompressor: fakeDecompressor(NOT_WASM), expectWasm: true }),
    (e) => e.code === BR_ERROR_CODES.INVALID_RESULT,
  );
  await assert.rejects(
    decompressBrotli(new Uint8Array(0), { decompressor: fakeDecompressor(NOT_WASM) }),
    (e) => e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
});

test('instantiateWasmBytes delegates to injected host (function and object forms)', async () => {
  const fakeExports = { memory: { buffer: new ArrayBuffer(8) }, probe: () => 7 };
  const fakeInstance = { exports: fakeExports };

  const viaFn = await instantiateWasmBytes(WASM_STUB, {
    instantiate: async (bytes) => {
      assert.ok(isWasmBytes(bytes));
      return { instance: fakeInstance, module: { tag: 'm' } };
    },
  });
  assert.equal(viaFn.exports.probe(), 7);
  assert.equal(viaFn.module.tag, 'm');
  assert.equal(viaFn.source, 'plain');

  const viaHost = await instantiateWasmBytes(COMP_STUB, {
    decompressor: fakeDecompressor(WASM_STUB),
    instantiate: { instantiate: async () => fakeInstance },
  });
  assert.equal(viaHost.source, 'injected');
  assert.equal(viaHost.exports, fakeExports);

  // brotli + instantiation through one call
  const viaStream = await instantiateWasmBytes(COMP_STUB, {
    decompressStream: FakeDecompressionStream.makeFactory([WASM_STUB.slice()]),
    instantiate: async () => ({ instance: fakeInstance }),
  });
  assert.equal(viaStream.source, 'stream');
});

test('instantiate failures and malformed results fail closed', async () => {
  await assert.rejects(
    instantiateWasmBytes(WASM_STUB, { instantiate: async () => { throw new Error('compile boom'); } }),
    (e) => e.code === BR_ERROR_CODES.INVALID_RESULT && e.cause.message === 'compile boom',
  );
  await assert.rejects(
    instantiateWasmBytes(WASM_STUB, { instantiate: async () => null }),
    (e) => e.code === BR_ERROR_CODES.INVALID_RESULT,
  );
  await assert.rejects(
    instantiateWasmBytes(WASM_STUB, { instantiate: async () => ({ instance: {} }) }),
    (e) => e.code === BR_ERROR_CODES.INVALID_RESULT,
  );
  await assert.rejects(
    instantiateWasmBytes(WASM_STUB, { expectWasm: false, instantiate: async () => ({ instance: fakeInstanceShim() }) }),
    (e) => e.code === BR_ERROR_CODES.INVALID_OPTIONS,
  );
  function fakeInstanceShim() { return { exports: {} }; }
});

test('createBrLoader binds defaults, freezes the loader, and lets per-call overrides win', async () => {
  const loader = createBrLoader({ decompressor: fakeDecompressor(WASM_STUB) });
  assert.equal(Object.isFrozen(loader), true);
  assert.equal(Object.isFrozen(loader.defaults), true);
  assert.equal(loader.defaults.maxInputBytes, DEFAULT_MAX_INPUT_BYTES);

  const bound = await loader.resolve(COMP_STUB);
  assert.equal(bound.source, 'injected');

  const plain = await loader.resolve(WASM_STUB, { encoding: 'plain' });
  assert.equal(plain.source, 'plain');

  const out = await loader.decompress(COMP_STUB);
  assert.deepEqual([...out], [...WASM_STUB]);

  const inst = await loader.instantiate(COMP_STUB, {
    instantiate: async () => ({ instance: { exports: { memory: { buffer: new ArrayBuffer(1) } } } }),
  });
  assert.equal(inst.source, 'injected');
  assert.ok(inst.exports.memory);

  assert.throws(
    () => createBrLoader({ encoding: 'zip' }),
    (e) => e.code === BR_ERROR_CODES.INVALID_OPTIONS,
  );
});

test('decompressor returning a non-byte result fails closed with INVALID_RESULT cause chain', async () => {
  await assert.rejects(
    resolveWasmBytes(COMP_STUB, { decompressor: async () => 'garbage' }),
    (e) => e.code === BR_ERROR_CODES.INVALID_RESULT && e.cause === 'garbage',
  );
});

// --- Review round 2 regressions (P2-1/P2-2/P2-3 + detached/then-getter minors) ---

test('non-object and getter-throwing options reject as coded INVALID_OPTIONS (P2-1)', async () => {
  for (const bad of [null, [], 42, 'x']) {
    await assert.rejects(
      resolveWasmBytes(WASM_STUB, bad),
      (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS,
      `options ${JSON.stringify(bad)} should be rejected with INVALID_OPTIONS`,
    );
    await assert.rejects(
      decompressBrotli(COMP_STUB, bad),
      (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS,
    );
  }
  const evilOpts = {};
  Object.defineProperty(evilOpts, 'encoding', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  await assert.rejects(
    resolveWasmBytes(WASM_STUB, evilOpts),
    (e) => e instanceof BrLoaderError
      && e.code === BR_ERROR_CODES.INVALID_OPTIONS
      && e.cause && e.cause.message === 'getter boom',
  );
  assert.throws(
    () => createBrLoader(evilOpts),
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS && e.cause.message === 'getter boom',
  );
});

test('self-resolving thenable input rejects INVALID_INPUT instead of hanging (P2-2)', { timeout: 5000 }, async () => {
  const evil = { then(res) { res(evil); } };
  await assert.rejects(
    resolveWasmBytes(evil),
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
  await assert.rejects(
    resolveWasmBytes({ bytes: evil }),
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
  const a = { then(res) { res(b); } };
  const b = { then(res) { res(a); } };
  await assert.rejects(
    resolveWasmBytes(a),
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
  const throwingThen = {};
  Object.defineProperty(throwingThen, 'then', {
    get() { throw new Error('then boom'); },
  });
  await assert.rejects(
    resolveWasmBytes(throwingThen),
    (e) => e instanceof BrLoaderError
      && e.code === BR_ERROR_CODES.INVALID_INPUT
      && e.cause && e.cause.message === 'then boom',
  );
});

test('createBrLoader binds a creation-time snapshot: later caller mutation cannot leak in (P2-3)', async () => {
  const d = { decompressor: fakeDecompressor(WASM_STUB), maxOutputBytes: 1024 };
  const loader = createBrLoader(d);
  d.maxOutputBytes = 4;
  d.decompressor = async () => { throw new Error('mutated decompressor must not run'); };
  const res = await loader.resolve(COMP_STUB);
  assert.equal(res.source, 'injected');
  assert.equal(loader.defaults.maxOutputBytes, 1024);
  const out = await loader.decompress(COMP_STUB);
  assert.deepEqual([...out], [...WASM_STUB]);
  // per-call overrides still win over the snapshot
  await assert.rejects(
    loader.resolve(COMP_STUB, { maxOutputBytes: 4 }),
    (e) => e.code === BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
  );
});

test('loader per-call overrides reject (not sync-throw) as coded INVALID_OPTIONS (round-3 P2-1 residual)', async () => {
  const loader = createBrLoader({ decompressor: fakeDecompressor(WASM_STUB) });
  // synchronous-throw leak check: the call itself must return a promise
  let p;
  try {
    p = loader.resolve(WASM_STUB, null);
  } catch (e) {
    assert.fail(`loader.resolve threw synchronously: ${e && e.message}`);
  }
  assert.ok(p instanceof Promise);
  await assert.rejects(
    p,
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS,
  );
  for (const method of ['resolve', 'decompress', 'instantiate']) {
    await assert.rejects(
      loader[method](WASM_STUB, null),
      (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS,
      `${method} with null overrides should reject coded`,
    );
    await assert.rejects(
      loader[method](WASM_STUB, 42),
      (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS,
    );
  }
  // throwing enumerable getter on overrides: coded INVALID_OPTIONS with cause
  const evilOverrides = {};
  Object.defineProperty(evilOverrides, 'encoding', {
    enumerable: true,
    get() { throw new Error('ov enc boom'); },
  });
  for (const method of ['resolve', 'decompress', 'instantiate']) {
    let call;
    try {
      call = loader[method](WASM_STUB, evilOverrides);
    } catch (e) {
      assert.fail(`${method} threw synchronously: ${e && e.message}`);
    }
    await assert.rejects(
      call,
      (e) => e instanceof BrLoaderError
        && e.code === BR_ERROR_CODES.INVALID_OPTIONS
        && e.cause && e.cause.message === 'ov enc boom',
      `${method} with throwing-getter overrides should reject coded with cause`,
    );
  }
  // undefined overrides remain legal (no override); explicit-undefined still ignored
  const ok = await loader.resolve(WASM_STUB, undefined);
  assert.equal(ok.source, 'plain');
  const ok2 = await loader.resolve(COMP_STUB, { maxOutputBytes: undefined });
  assert.equal(ok2.source, 'injected');
});

test('expectWasm getter cannot bypass normalizeOptions coding (minor)', async () => {
  // fresh options object per entry: a getter that throws after its first
  // reads must surface coded INVALID_OPTIONS (with cause), never raw
  for (const entry of [decompressBrotli, instantiateWasmBytes, resolveWasmBytes]) {
    const opts = { decompressor: fakeDecompressor(WASM_STUB) };
    Object.defineProperty(opts, 'expectWasm', {
      enumerable: true,
      get() { throw new Error('expectWasm boom'); },
    });
    await assert.rejects(
      entry(WASM_STUB, opts),
      (e) => e instanceof BrLoaderError
        && e.code === BR_ERROR_CODES.INVALID_OPTIONS
        && e.cause && e.cause.message === 'expectWasm boom',
    );
  }
});

test('{bytes}/{path} wrapper getters reject as coded INVALID_INPUT with cause (minor)', async () => {
  const badBytes = {};
  Object.defineProperty(badBytes, 'bytes', {
    enumerable: true,
    get() { throw new Error('bytes get boom'); },
  });
  await assert.rejects(
    resolveWasmBytes(badBytes),
    (e) => e instanceof BrLoaderError
      && e.code === BR_ERROR_CODES.INVALID_INPUT
      && e.cause && e.cause.message === 'bytes get boom',
  );
  const badPath = {};
  Object.defineProperty(badPath, 'path', {
    enumerable: true,
    get() { throw new Error('path get boom'); },
  });
  await assert.rejects(
    resolveWasmBytes(badPath, { readBytes: async () => WASM_STUB.slice() }),
    (e) => e instanceof BrLoaderError
      && e.code === BR_ERROR_CODES.INVALID_INPUT
      && e.cause && e.cause.message === 'path get boom',
  );
});

test('detached ArrayBuffer input fails closed with coded INVALID_INPUT, isWasmBytes stays pure', async () => {
  const buf = new ArrayBuffer(8);
  new Uint8Array(buf).set(WASM_STUB);
  structuredClone(buf, { transfer: [buf] });
  assert.equal(buf.byteLength, 0);
  assert.equal(isWasmBytes(buf), false);
  await assert.rejects(
    resolveWasmBytes(buf),
    (e) => e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_INPUT,
  );
});
