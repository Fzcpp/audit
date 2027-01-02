// M279: live production `.wasm.br` decompression tests.
//
// The M101 dead `br-loader` helper in `air-kernel-core` was retired (zero
// non-test importers). Production brotli decompression lives in
// `src/air-web-boot/resources.mjs` as `decompressWasmBr` and consumed by
// `tools/browser-adapter/runtime/air-adapter.mjs`. These tests exercise that
// live helper (and the live wasm loader over it) against the committed
// `crates/audit-core/dist/audit_core.wasm.br` artifact read read-only from the
// repo, using real `node:zlib` brotli codecs plus injected web-stream facades.
// Every failure path is asserted fail-closed with typed
// `AIR_WEB_BOOT_WASM_*` errors. Evidence layer: Node-level unit tests only.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';

import {
  createWasmLoader,
  decompressWasmBr,
  fetchWasmWithLoader,
  isWasmBrUrl,
  wasmBrUrl,
} from '../../src/air-web-boot/resources.mjs';
import {
  AIR_WEB_BOOT_ERROR as CODES,
  isAirWebBootError,
} from '../../src/air-web-boot/errors.mjs';

const DIST_DIR = new URL('../../crates/audit-core/dist/', import.meta.url);
const CORE_WASM = new Uint8Array(fs.readFileSync(new URL('audit_core.wasm', DIST_DIR)));
const CORE_BR = new Uint8Array(fs.readFileSync(new URL('audit_core.wasm.br', DIST_DIR)));
const MANIFEST = JSON.parse(
  fs.readFileSync(new URL('wasm-core-pack.manifest.json', DIST_DIR), 'utf8'),
);
const MANIFEST_CORE = MANIFEST.files.find((entry) => entry.output === 'audit_core.wasm.br');
const WASM_STUB = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function zlibDecompress(bytes) {
  return new Uint8Array(brotliDecompressSync(Buffer.from(bytes)));
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function bytesEqual(a, b) {
  return Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;
}

function corruptCopy(bytes, offsets) {
  const copy = bytes.slice();
  for (const offset of offsets) copy[offset] ^= 0xff;
  return copy;
}

function makeZlibStreamClass(options = {}) {
  const { formats = [], chunkSize = 0, failRead = null, failWrite = null, badChunk = false } = options;
  return class ZlibDecompressionStream {
    constructor(format) {
      formats.push(format);
      this.chunks = [];
      this.done = false;
      this.readable = { getReader: () => ({ read: () => this.read() }) };
      this.writable = {
        getWriter: () => ({
          write: (chunk) => this.write(chunk),
          close: () => this.close(),
        }),
      };
    }

    write(chunk) {
      if (failWrite) {
        this.done = true;
        return Promise.reject(new Error(failWrite));
      }
      if (badChunk) {
        this.chunks.push('not-bytes');
        return Promise.resolve();
      }
      const out = zlibDecompress(chunk);
      if (chunkSize > 0) {
        for (let offset = 0; offset < out.byteLength; offset += chunkSize) {
          this.chunks.push(out.slice(offset, offset + chunkSize));
        }
      } else {
        this.chunks.push(out);
      }
      return Promise.resolve();
    }

    close() {
      this.done = true;
      return Promise.resolve();
    }

    read() {
      if (failRead) return Promise.reject(new Error(failRead));
      if (this.chunks.length > 0) return Promise.resolve({ done: false, value: this.chunks.shift() });
      if (this.done) return Promise.resolve({ done: true, value: undefined });
      return Promise.resolve({ done: false, value: undefined });
    }
  };
}

test('live export surface: decompressWasmBr is exported from air-web-boot index and the artifact fixtures are real', () => {
  assert.equal(typeof decompressWasmBr, 'function');
  assert.equal(typeof createWasmLoader, 'function');
  assert.equal(typeof fetchWasmWithLoader, 'function');
  assert.equal(MANIFEST_CORE.originalBytes, CORE_WASM.byteLength);
  assert.equal(MANIFEST_CORE.compressedBytes, CORE_BR.byteLength);
  assert.equal(sha256(CORE_WASM), MANIFEST_CORE.sha256);
  assert.equal(sha256(CORE_BR), MANIFEST_CORE.compressedSha256);
  assert.equal(CORE_WASM[0], 0x00);
  assert.equal(CORE_WASM[1], 0x61);
  assert.equal(CORE_WASM[2], 0x73);
  assert.equal(CORE_WASM[3], 0x6d);
  assert.equal(isWasmBrUrl('https://cdn.test/game/kernel.wasm.br'), true);
  assert.equal(isWasmBrUrl('https://cdn.test/game/kernel.wasm'), false);
  assert.equal(wasmBrUrl('https://cdn.test/game/kernel.wasm'), 'https://cdn.test/game/kernel.wasm.br');
});

test('real audit_core.wasm.br roundtrips byte-exact through injected brotli decompressor', async () => {
  const seen = [];
  const decompressBrotli = (bytes) => {
    seen.push(bytes);
    return zlibDecompress(bytes);
  };
  const out = await decompressWasmBr(CORE_BR, { decompressBrotli });
  assert.equal(seen.length, 1);
  assert.equal(seen[0] instanceof Uint8Array, true, 'decompressor receives a Uint8Array');
  assert.equal(seen[0] === CORE_BR, false, 'decompressor receives a copy, never the caller fixture');
  assert.equal(bytesEqual(seen[0], CORE_BR), true);
  assert.equal(out instanceof Uint8Array, true);
  assert.equal(out.byteLength, CORE_WASM.byteLength);
  assert.equal(out.byteLength, MANIFEST_CORE.originalBytes);
  assert.equal(sha256(out), MANIFEST_CORE.sha256);
  assert.equal(bytesEqual(out, CORE_WASM), true, 'decompressed bytes must equal the committed plain wasm');
  assert.notEqual(out, CORE_BR);
});

test('decompressBr alias works and decompressBrotli takes precedence when both are injected', async () => {
  const viaAlias = await decompressWasmBr(CORE_BR, { decompressBr: zlibDecompress });
  assert.equal(bytesEqual(viaAlias, CORE_WASM), true);

  let aliasCalls = 0;
  let primaryCalls = 0;
  const out = await decompressWasmBr(CORE_BR, {
    decompressBrotli: (bytes) => { primaryCalls += 1; return zlibDecompress(bytes); },
    decompressBr: (bytes) => { aliasCalls += 1; return zlibDecompress(bytes); },
  });
  assert.equal(bytesEqual(out, CORE_WASM), true);
  assert.equal(primaryCalls, 1);
  assert.equal(aliasCalls, 0);
});

test('ArrayBuffer and subview inputs decompress only their own byte range', async () => {
  const fromBuffer = await decompressWasmBr(
    CORE_BR.buffer.slice(CORE_BR.byteOffset, CORE_BR.byteOffset + CORE_BR.byteLength),
    { decompressBrotli: zlibDecompress },
  );
  assert.equal(bytesEqual(fromBuffer, CORE_WASM), true);

  const padded = new Uint8Array(CORE_BR.byteLength + 16);
  padded.set(CORE_BR, 7);
  const view = padded.subarray(7, 7 + CORE_BR.byteLength);
  const fromView = await decompressWasmBr(view, { decompressBrotli: zlibDecompress });
  assert.equal(bytesEqual(fromView, CORE_WASM), true);
});

test('output is a fresh copy: mutating the decompressor result cannot alias the returned bytes', async () => {
  const shared = CORE_WASM.slice();
  const out = await decompressWasmBr(CORE_BR, { decompressBrotli: () => shared });
  assert.equal(out === shared, false);
  assert.equal(out.buffer === shared.buffer, false);
  shared[0] = 0xff;
  assert.equal(out[0], 0x00);
  assert.equal(bytesEqual(out, CORE_WASM), true);
});

test('injected DecompressionStream path roundtrips the real artifact (stream chunks assembled in order)', async () => {
  const formats = [];
  const Ctor = makeZlibStreamClass({ formats, chunkSize: 65536 });
  const out = await decompressWasmBr(CORE_BR, { DecompressionStream: Ctor });
  assert.deepEqual(formats, ['brotli']);
  assert.equal(out instanceof Uint8Array, true);
  assert.equal(out.byteLength, CORE_WASM.byteLength);
  assert.equal(sha256(out), MANIFEST_CORE.sha256);
  assert.equal(bytesEqual(out, CORE_WASM), true);
});

test('host DecompressionStream global is only used when injected explicitly', async () => {
  let supported = true;
  try {
    new DecompressionStream('brotli');
  } catch {
    supported = false;
  }
  if (!supported) {
    await assert.rejects(
      decompressWasmBr(CORE_BR, { DecompressionStream }),
      (err) => isAirWebBootError(err) && err.code === CODES.WASM_BR_UNSUPPORTED,
    );
    return;
  }
  const out = await decompressWasmBr(CORE_BR, { DecompressionStream });
  assert.equal(out instanceof Uint8Array, true);
  assert.equal(bytesEqual(out, CORE_WASM), true);
});

test('corrupt and truncated real brotli payloads fail closed as WASM_BR_DECOMPRESS_FAILED', async () => {
  const corrupt = corruptCopy(CORE_BR, [100, Math.floor(CORE_BR.byteLength / 2), CORE_BR.byteLength - 50]);
  await assert.rejects(
    decompressWasmBr(corrupt, { decompressBrotli: zlibDecompress }),
    (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.WASM_BR_DECOMPRESS_FAILED);
      assert.equal(err.errorCode, CODES.WASM_BR_DECOMPRESS_FAILED);
      assert.match(err.message, /injected brotli decompressor failed/);
      assert.ok(err.cause, 'original zlib failure is preserved as cause');
      return true;
    },
  );

  const StreamCtor = makeZlibStreamClass();
  await assert.rejects(
    decompressWasmBr(corrupt, { DecompressionStream: StreamCtor }),
    (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.WASM_BR_DECOMPRESS_FAILED);
      assert.ok(err.cause, 'stream failure cause is preserved');
      return true;
    },
  );

  const truncated = CORE_BR.subarray(0, CORE_BR.byteLength - 1024);
  await assert.rejects(
    decompressWasmBr(truncated, { decompressBrotli: zlibDecompress }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED,
  );

  await assert.rejects(
    decompressWasmBr(new Uint8Array(0), { decompressBrotli: zlibDecompress }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED,
  );
});

test('missing decompressor fails closed as WASM_BR_UNSUPPORTED and never reads an ambient global', async () => {
  const saved = globalThis.DecompressionStream;
  globalThis.DecompressionStream = makeZlibStreamClass();
  try {
    await assert.rejects(
      decompressWasmBr(CORE_BR, {}),
      (err) => isAirWebBootError(err) && err.code === CODES.WASM_BR_UNSUPPORTED,
    );
    for (const badOptions of [null, undefined, 42, [], 'x']) {
      await assert.rejects(
        decompressWasmBr(CORE_BR, badOptions),
        (err) => err.code === CODES.WASM_BR_UNSUPPORTED,
        `options ${String(badOptions)} must not enable an ambient decompressor`,
      );
    }
  } finally {
    if (saved === undefined) delete globalThis.DecompressionStream;
    else globalThis.DecompressionStream = saved;
  }
});

test('injected decompressor failures and wrong-shaped results fail closed', async () => {
  await assert.rejects(
    decompressWasmBr(CORE_BR, { decompressBrotli: () => { throw new Error('corrupt brotli'); } }),
    (err) => {
      assert.equal(err.code, CODES.WASM_BR_DECOMPRESS_FAILED);
      assert.match(err.message, /corrupt brotli/);
      assert.ok(err.cause && /corrupt brotli/.test(err.cause.message));
      return true;
    },
  );
  await assert.rejects(
    decompressWasmBr(CORE_BR, { decompressBr: async () => { throw new Error('async boom'); } }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED
      && err.cause && err.cause.message === 'async boom',
  );
  for (const bad of ['not-bytes', null, undefined, 42, {}, true]) {
    await assert.rejects(
      decompressWasmBr(CORE_BR, { decompressBrotli: () => bad }),
      (err) => {
        assert.equal(err.code, CODES.WASM_BR_DECOMPRESS_FAILED);
        assert.match(err.message, /non-byte payload/);
        return true;
      },
      `decompressor result ${String(bad)} must be rejected`,
    );
  }
});

test('non-byte input payloads fail closed as WASM_BR_DECOMPRESS_FAILED', async () => {
  for (const bad of [null, undefined, 42, true, 'nope', {}, { bytes: WASM_STUB }]) {
    await assert.rejects(
      decompressWasmBr(bad, { decompressBrotli: zlibDecompress }),
      (err) => {
        assert.equal(isAirWebBootError(err), true);
        assert.equal(err.code, CODES.WASM_BR_DECOMPRESS_FAILED);
        return true;
      },
      `input ${String(bad)} must be rejected`,
    );
  }
});

test('DecompressionStream failures fail closed (constructor, missing surfaces, read, write, non-byte chunk)', async () => {
  class RefusingStream {
    constructor() { throw new Error('brotli not supported'); }
  }
  await assert.rejects(
    decompressWasmBr(CORE_BR, { DecompressionStream: RefusingStream }),
    (err) => {
      assert.equal(err.code, CODES.WASM_BR_UNSUPPORTED);
      assert.match(err.message, /brotli not supported/);
      return true;
    },
  );

  class SurfaceLessStream {
    constructor() { this.readable = {}; this.writable = {}; }
  }
  await assert.rejects(
    decompressWasmBr(CORE_BR, { DecompressionStream: SurfaceLessStream }),
    (err) => err.code === CODES.WASM_BR_UNSUPPORTED,
  );

  await assert.rejects(
    decompressWasmBr(CORE_BR, { DecompressionStream: makeZlibStreamClass({ failRead: 'stream broke' }) }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED
      && err.cause && /stream broke/.test(err.cause.message),
  );
  await assert.rejects(
    decompressWasmBr(CORE_BR, { DecompressionStream: makeZlibStreamClass({ failWrite: 'write broke' }) }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED
      && err.cause && /write broke/.test(err.cause.message),
  );
  await assert.rejects(
    decompressWasmBr(CORE_BR, { DecompressionStream: makeZlibStreamClass({ badChunk: true }) }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED
      && err.cause && /non-byte chunk/.test(err.cause.message),
  );
});

test('live wasm loader path ADR-037: plain 404 never switches to .br, explicit .br format still decodes real artifact and fails closed on corruption', async () => {
  const PLAIN = 'https://cdn.test/game/audit_core.wasm';
  const BR = 'https://cdn.test/game/audit_core.wasm.br';
  const calls = [];
  const fetchBytes = (url) => {
    calls.push(url);
    if (url === BR) return Promise.resolve(CORE_BR);
    return Promise.reject(new Error(`404 ${url}`));
  };
  const loader = createWasmLoader({ fetchBytes, decompressBrotli: zlibDecompress });
  await assert.rejects(
    loader.fetchWasm(PLAIN),
    (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.WASM_FETCH_FAILED);
      assert.equal(err.details.url, PLAIN);
      assert.ok(err.cause && /404/.test(err.cause.message), 'original fetch 404 cause preserved');
      return true;
    },
  );
  assert.deepEqual(calls, [PLAIN], 'plain 404 must never fall back to requesting .wasm.br');

  calls.length = 0;
  const out = await loader.fetchWasm(BR);
  assert.equal(out.source, 'br');
  assert.equal(out.url, BR);
  assert.equal(out.compressedBytes, CORE_BR.byteLength);
  assert.equal(out.decompressedBytes, CORE_WASM.byteLength);
  assert.equal(bytesEqual(out.bytes, CORE_WASM), true);
  assert.deepEqual(calls, [BR]);

  calls.length = 0;
  const standalone = await fetchWasmWithLoader(BR, { decompressBrotli: zlibDecompress }, { fetchBytes });
  assert.equal(standalone.source, 'br');
  assert.equal(bytesEqual(standalone.bytes, CORE_WASM), true);
  assert.deepEqual(calls, [BR]);

  calls.length = 0;
  const explicitBr = await loader.fetchWasm(PLAIN, { preferBr: true });
  assert.equal(explicitBr.source, 'br');
  assert.equal(explicitBr.url, BR);
  assert.equal(bytesEqual(explicitBr.bytes, CORE_WASM), true);
  assert.deepEqual(calls, [BR], 'explicit preferBr:true fetches only the brotli URL once without touching plain');

  const brFailCalls = [];
  const brFailLoader = createWasmLoader({
    fetchBytes: (url) => { brFailCalls.push(url); return Promise.reject(new Error('br 404 ' + url)); },
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(
    brFailLoader.fetchWasm(PLAIN, { preferBr: true }),
    (err) => err.code === CODES.WASM_FETCH_FAILED && err.details.url === BR,
  );
  assert.deepEqual(brFailCalls, [BR], 'explicit preferBr:true failure never falls back to plain .wasm');

  const corrupt = corruptCopy(CORE_BR, [200, CORE_BR.byteLength - 100]);
  const corruptLoader = createWasmLoader({
    fetchBytes: (url) => (url === BR ? Promise.resolve(corrupt) : Promise.reject(new Error('404'))),
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(
    corruptLoader.fetchWasm(BR),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED && err.details.url === BR,
  );

  const notWasm = new Uint8Array(brotliCompressSync(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])));
  const invalidLoader = createWasmLoader({
    fetchBytes: (url) => (url === BR ? Promise.resolve(notWasm) : Promise.reject(new Error('404'))),
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(
    invalidLoader.fetchWasm(BR),
    (err) => err.code === CODES.WASM_INVALID && err.details.url === BR,
  );
});
