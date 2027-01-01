// M109: fail-closed .wasm.br loading in the air-web-boot resource loader.
// Pure Node with mocked fetchers/decompressors only: no browser, no network,
// no ambient host globals. Brotli payloads are real (node:zlib) so the
// decompress paths exercise genuine round-trips; the DecompressionStream
// path uses an injected fake stream class (never a bare global).
import test from 'node:test';
import assert from 'node:assert/strict';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

import {
  createResourceLoader,
  createWasmLoader,
  decompressWasmBr,
  fetchWasmWithLoader,
  isWasmBrUrl,
  wasmBrUrl,
} from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakeEnv, createMockGL2, readCoreWasm } from './helpers.mjs';

const PLAIN = 'https://cdn.test/game/kernel.wasm';
const BR = 'https://cdn.test/game/kernel.wasm.br';
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
function m109TestFontAssetBytes() {
  return encodeFontAsset({
    unitsPerEm: 1000, fontSizePx: 1000, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40,
    xHeightUnits: 500, faceIndex: 0, fontHash: 0x0badf00d,
    codePoints: [0x20, 0x78], advancesUnits: [250, 620], kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function wasmBytes(payload = [0xaa, 0xbb]) {
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...payload]);
}

function brotli(bytes, quality = 1) {
  return brotliCompressSync(Buffer.from(bytes), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality },
  });
}

function zlibDecompress(bytes) {
  return new Uint8Array(brotliDecompressSync(Buffer.from(bytes)));
}

function okResponse(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
    text: () => Promise.resolve(''),
  };
}

function error404Response() {
  return {
    ok: false,
    status: 404,
    headers: { get: () => null },
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    text: () => Promise.resolve(''),
  };
}

// Mock fetchBytes over a url -> bytes | Error | response-like table.
function mockFetch(table) {
  const calls = [];
  const fetchBytes = (url) => {
    calls.push(url);
    const hit = table[url];
    if (hit === undefined) return Promise.reject(new Error(`404 ${url}`));
    if (hit instanceof Error) return Promise.reject(hit);
    return Promise.resolve(hit);
  };
  return { fetchBytes, calls };
}

class FakeDecompressionStream {
  constructor(format) {
    this.format = format;
    this.queue = [];
    this.closed = false;
    this.waiters = [];
    this.readable = {
      getReader: () => ({
        read: () => {
          if (this.queue.length > 0) return Promise.resolve({ done: false, value: this.queue.shift() });
          if (this.closed) return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => { this.waiters.push(resolve); });
        },
      }),
    };
    this.writable = {
      getWriter: () => ({
        write: (chunk) => {
          const out = zlibDecompress(chunk);
          this.queue.push(out);
          const waiter = this.waiters.shift();
          if (waiter) waiter({ done: false, value: this.queue.shift() });
          return Promise.resolve();
        },
        close: () => {
          this.closed = true;
          while (this.waiters.length > 0) this.waiters.shift()({ done: true, value: undefined });
          return Promise.resolve();
        },
      }),
    };
  }
}

test('M109 url helpers: wasmBrUrl appends .br (query/fragment preserved), isWasmBrUrl detects variants', () => {
  assert.equal(wasmBrUrl(PLAIN), BR);
  assert.equal(wasmBrUrl(BR), BR, 'already-brotli URL is unchanged');
  assert.equal(wasmBrUrl(`${PLAIN}?v=3`), `${BR}?v=3`);
  assert.equal(wasmBrUrl(`${PLAIN}#frag`), `${BR}#frag`);
  assert.equal(wasmBrUrl('https://cdn.test/game/kernel.txt'), null, 'non-wasm URL has no brotli variant');
  assert.equal(wasmBrUrl(''), '');
  assert.equal(isWasmBrUrl(BR), true);
  assert.equal(isWasmBrUrl(`${BR}?v=3`), true);
  assert.equal(isWasmBrUrl(PLAIN), false);
  assert.equal(isWasmBrUrl(42), false);
});

test('M109 plain wasm is preferred: brotli variant and decompressor are never touched on plain success', async () => {
  const plain = wasmBytes();
  const { fetchBytes, calls } = mockFetch({ [PLAIN]: plain, [BR]: brotli(plain) });
  let decompressCalls = 0;
  const loader = createResourceLoader({
    fetchBytes,
    decompressBrotli: (bytes) => { decompressCalls += 1; return zlibDecompress(bytes); },
  });
  const out = await loader.fetchWasm(PLAIN);
  assert.equal(out.source, 'plain');
  assert.equal(out.url, PLAIN);
  assert.deepEqual(out.bytes, plain);
  assert.equal(out.compressedBytes, plain.byteLength);
  assert.equal(out.decompressedBytes, plain.byteLength);
  assert.deepEqual(calls, [PLAIN], 'only the plain URL was fetched');
  assert.equal(decompressCalls, 0);
});

test('M109 plain 404 falls back to .wasm.br via the injected decompressBrotli function', async () => {
  const plain = wasmBytes([1, 2, 3]);
  const compressed = brotli(plain);
  const { fetchBytes, calls } = mockFetch({ [BR]: okResponse(new Uint8Array(compressed)) });
  const loader = createResourceLoader({ fetchBytes, decompressBrotli: zlibDecompress });
  const out = await loader.fetchWasm(PLAIN);
  assert.equal(out.source, 'br');
  assert.equal(out.url, BR);
  assert.deepEqual(out.bytes, plain);
  assert.equal(out.compressedBytes, compressed.length);
  assert.equal(out.decompressedBytes, plain.byteLength);
  assert.deepEqual(calls, [PLAIN, BR], 'plain probed first (404), then the brotli variant');

  // A `.wasm.br` URL input with a missing plain variant resolves via brotli too.
  const second = mockFetch({ [BR]: new Uint8Array(compressed) });
  const loader2 = createResourceLoader({ fetchBytes: second.fetchBytes, decompressBr: zlibDecompress });
  const out2 = await loader2.fetchWasm(BR);
  assert.equal(out2.source, 'br');
  assert.deepEqual(out2.bytes, plain);
});

test('M109 brotli fallback via an injected DecompressionStream (config and env forms)', async () => {
  const plain = wasmBytes([9, 9]);
  const compressed = brotli(plain);

  const viaConfig = mockFetch({ [BR]: new Uint8Array(compressed) });
  const loader = createResourceLoader({ fetchBytes: viaConfig.fetchBytes, DecompressionStream: FakeDecompressionStream });
  const out = await loader.fetchWasm(PLAIN);
  assert.equal(out.source, 'br');
  assert.deepEqual(out.bytes, plain);

  const viaEnv = mockFetch({ [BR]: new Uint8Array(compressed) });
  const envLoader = createResourceLoader({
    fetchBytes: viaEnv.fetchBytes,
    env: { DecompressionStream: FakeDecompressionStream },
  });
  const out2 = await envLoader.fetchWasm(PLAIN);
  assert.equal(out2.source, 'br');
  assert.deepEqual(out2.bytes, plain);
});

test('M109 unsupported brotli (no injected decompressor) fails closed typed, bare globals are never read', async () => {
  const plain = wasmBytes();
  const { fetchBytes } = mockFetch({ [BR]: brotli(plain) });
  const loader = createResourceLoader({ fetchBytes, wasmBr: true });
  await assert.rejects(loader.fetchWasm(PLAIN), (err) => {
    assert.equal(isAirWebBootError(err), true);
    assert.equal(err.code, CODES.WASM_BR_UNSUPPORTED);
    assert.equal(err.errorCode, CODES.WASM_BR_UNSUPPORTED);
    return true;
  });

  // Even with a usable bare global present, the loader must not read it:
  // decompression only ever flows through injected options.
  const saved = globalThis.DecompressionStream;
  globalThis.DecompressionStream = FakeDecompressionStream;
  try {
    const bare = createResourceLoader({ fetchBytes: mockFetch({ [BR]: brotli(plain) }).fetchBytes, wasmBr: true });
    await assert.rejects(
      bare.fetchWasm(PLAIN),
      (err) => err.code === CODES.WASM_BR_UNSUPPORTED,
      'ambient DecompressionStream global is ignored without injection',
    );
  } finally {
    if (saved === undefined) delete globalThis.DecompressionStream;
    else globalThis.DecompressionStream = saved;
  }

  // decompressWasmBr standalone: no function and no stream -> unsupported.
  await assert.rejects(
    decompressWasmBr(brotli(plain), {}),
    (err) => err.code === CODES.WASM_BR_UNSUPPORTED,
  );
  // A stream constructor that refuses 'brotli' is unsupported, not a crash.
  class RefusingStream {
    constructor() { throw new Error('brotli not supported'); }
  }
  await assert.rejects(
    decompressWasmBr(brotli(plain), { DecompressionStream: RefusingStream }),
    (err) => err.code === CODES.WASM_BR_UNSUPPORTED && /brotli not supported/.test(err.message),
  );
});

test('M109 decompression failures are typed WASM_BR_DECOMPRESS_FAILED (function throw, bad shape, stream failure)', async () => {
  const plain = wasmBytes();
  const compressed = brotli(plain);

  const throwing = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: compressed }).fetchBytes,
    decompressBrotli: () => { throw new Error('corrupt brotli'); },
  });
  await assert.rejects(throwing.fetchWasm(PLAIN), (err) => {
    assert.equal(err.code, CODES.WASM_BR_DECOMPRESS_FAILED);
    assert.match(err.message, /corrupt brotli/);
    assert.ok(err.cause && /corrupt brotli/.test(err.cause.message));
    assert.equal(err.details.url, BR);
    return true;
  });

  const badShape = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: compressed }).fetchBytes,
    decompressBrotli: () => 'not-bytes',
  });
  await assert.rejects(
    badShape.fetchWasm(PLAIN),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED,
  );

  await assert.rejects(
    decompressWasmBr(compressed, { decompressBrotli: () => { throw new Error('boom'); } }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED && /boom/.test(err.message),
  );
  await assert.rejects(
    decompressWasmBr('nope', { decompressBrotli: zlibDecompress }),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED,
  );

  class FailingStream {
    constructor() {
      this.readable = { getReader: () => ({ read: () => Promise.reject(new Error('stream broke')) }) };
      this.writable = { getWriter: () => ({ write: () => Promise.resolve(), close: () => Promise.resolve() }) };
    }
  }
  const viaStream = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: compressed }).fetchBytes,
    DecompressionStream: FailingStream,
  });
  await assert.rejects(
    viaStream.fetchWasm(PLAIN),
    (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED && /stream broke/.test(err.message),
  );
});

test('M109 without brotli opt-in a failed plain fetch is WASM_FETCH_FAILED and .wasm.br is never probed', async () => {
  const { fetchBytes, calls } = mockFetch({ [BR]: brotli(wasmBytes()) });
  const plainLoader = createResourceLoader({ fetchBytes });
  await assert.rejects(plainLoader.fetchWasm(PLAIN), (err) => {
    assert.equal(isAirWebBootError(err), true);
    assert.equal(err.code, CODES.WASM_FETCH_FAILED);
    assert.equal(err.details.url, PLAIN);
    assert.ok(err.cause && /404/.test(err.cause.message), 'plain cause is preserved');
    return true;
  });
  assert.deepEqual(calls, [PLAIN], 'no brotli probe without opt-in');

  // Non-ok Response-like plain fetch (404) takes the same typed path.
  const respFetch = mockFetch({ [PLAIN]: error404Response(), [BR]: brotli(wasmBytes()) });
  const respLoader = createResourceLoader({ fetchBytes: respFetch.fetchBytes });
  await assert.rejects(
    respLoader.fetchWasm(PLAIN),
    (err) => err.code === CODES.WASM_FETCH_FAILED && err.cause && err.cause.code === 'RESOURCE_FETCH_FAILED',
  );
  assert.deepEqual(respFetch.calls, [PLAIN]);
});

test('M109 brotli opt-in with both variants missing fails closed as WASM_FETCH_FAILED on the brotli URL', async () => {
  const { fetchBytes, calls } = mockFetch({});
  const loader = createResourceLoader({ fetchBytes, decompressBrotli: zlibDecompress });
  await assert.rejects(loader.fetchWasm(PLAIN), (err) => {
    assert.equal(err.code, CODES.WASM_FETCH_FAILED);
    assert.equal(err.details.url, BR);
    assert.ok(err.cause && err.cause.message.includes(BR));
    return true;
  });
  assert.deepEqual(calls, [PLAIN, BR]);
});

test('M109 meta.preferBr opts a single call into the brotli fallback', async () => {
  const plain = wasmBytes([5]);
  const { fetchBytes, calls } = mockFetch({ [BR]: brotli(plain) });
  const loader = createResourceLoader({ fetchBytes, decompressBrotli: zlibDecompress });
  const out = await loader.fetchWasm(PLAIN, { preferBr: true });
  assert.equal(out.source, 'br');
  assert.deepEqual(calls, [PLAIN, BR]);
});

test('M109 size limits: over-limit decompressed payload is WASM_TOO_LARGE, over-limit compressed/plain fail closed', async () => {
  // Highly compressible payload: the brotli form fits under the cap while the
  // decompressed form exceeds it, so the WASM_TOO_LARGE branch (not a
  // compressed-fetch failure) is what fires.
  const plain = wasmBytes(new Array(1024).fill(7));
  const compressed = brotli(plain);
  assert.ok(compressed.length <= 64, `fixture must compress under the cap (got ${compressed.length})`);

  const tooLargeOut = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: compressed }).fetchBytes,
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(tooLargeOut.fetchWasm(PLAIN, { maxBytes: 64 }), (err) => {
    assert.equal(err.code, CODES.WASM_TOO_LARGE);
    assert.equal(err.details.maxBytes, 64);
    assert.equal(err.details.byteLength, plain.byteLength);
    assert.equal(err.details.url, BR);
    return true;
  });

  // Compressed payload already over the cap: typed fetch failure whose cause
  // is the loader's RESOURCE_TOO_LARGE (never silently decompressed).
  const tooLargeIn = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: compressed }).fetchBytes,
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(tooLargeIn.fetchWasm(PLAIN, { maxBytes: 4 }), (err) => {
    assert.equal(err.code, CODES.WASM_FETCH_FAILED);
    assert.ok(err.cause && err.cause.code === 'RESOURCE_TOO_LARGE');
    return true;
  });

  // Plain payload over the cap (no brotli opt-in): typed fetch failure.
  const plainBig = createResourceLoader({ fetchBytes: mockFetch({ [PLAIN]: plain }).fetchBytes });
  await assert.rejects(plainBig.fetchWasm(PLAIN, { maxBytes: 16 }), (err) => {
    assert.equal(err.code, CODES.WASM_FETCH_FAILED);
    assert.ok(err.cause && err.cause.code === 'RESOURCE_TOO_LARGE');
    return true;
  });
});

test('M109 invalid wasm payloads fail closed as WASM_INVALID (plain, and after decompression)', async () => {
  const notWasm = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]);

  const plainBad = createResourceLoader({ fetchBytes: mockFetch({ [PLAIN]: notWasm }).fetchBytes });
  await assert.rejects(plainBad.fetchWasm(PLAIN), (err) => {
    assert.equal(err.code, CODES.WASM_INVALID);
    assert.equal(err.details.url, PLAIN);
    return true;
  });

  const brBad = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: brotli(notWasm) }).fetchBytes,
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(brBad.fetchWasm(PLAIN), (err) => {
    assert.equal(err.code, CODES.WASM_INVALID);
    assert.equal(err.details.url, BR);
    return true;
  });

  // Empty plain payload is invalid too (no invented bytes).
  const empty = createResourceLoader({ fetchBytes: mockFetch({ [PLAIN]: new Uint8Array(0) }).fetchBytes });
  await assert.rejects(empty.fetchWasm(PLAIN), (err) => err.code === CODES.WASM_INVALID);
});

test('M109 standalone fetchWasmWithLoader / createWasmLoader share the same fail-closed semantics', async () => {
  const plain = wasmBytes([3, 1]);
  const compressed = brotli(plain);

  const host = mockFetch({ [BR]: compressed });
  const out = await fetchWasmWithLoader(PLAIN, { decompressBrotli: zlibDecompress }, host);
  assert.equal(out.source, 'br');
  assert.deepEqual(out.bytes, plain);
  assert.deepEqual(host.calls, [PLAIN, BR]);

  await assert.rejects(
    fetchWasmWithLoader(PLAIN, {}, mockFetch({}).fetchBytes ? {} : {}),
    (err) => err.code === CODES.WASM_FETCH_FAILED && /no fetchBytes/.test(err.message),
  );
  await assert.rejects(
    fetchWasmWithLoader('', { decompressBrotli: zlibDecompress }, host),
    (err) => err.code === CODES.WASM_INVALID,
  );
  await assert.rejects(
    fetchWasmWithLoader(PLAIN, {}, mockFetch({}).fetchBytes ? { fetchBytes: mockFetch({}).fetchBytes } : {}),
    (err) => err.code === CODES.WASM_FETCH_FAILED,
  );

  const wasmLoader = createWasmLoader({ fetchBytes: mockFetch({ [PLAIN]: plain }).fetchBytes });
  const plainOut = await wasmLoader.fetchWasm(PLAIN);
  assert.equal(plainOut.source, 'plain');
  assert.deepEqual(plainOut.bytes, plain);

  const brLoader = createWasmLoader({
    fetchBytes: mockFetch({ [BR]: compressed }).fetchBytes,
    decompressBrotli: zlibDecompress,
  });
  const brOut = await brLoader.fetchWasm(PLAIN, { maxBytes: 1024 });
  assert.equal(brOut.source, 'br');
  assert.deepEqual(brOut.bytes, plain);
});

test('M109 loader.fetchWasm integrates with pending tracking (whenReady drains after fallback settles)', async () => {
  const plain = wasmBytes();
  const loader = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: brotli(plain) }).fetchBytes,
    decompressBrotli: zlibDecompress,
  });
  const pending = loader.fetchWasm(PLAIN);
  assert.equal(loader.getPending(), 1);
  const out = await pending;
  assert.equal(out.source, 'br');
  assert.deepEqual(await loader.whenReady(), { timedOut: false, pending: 0 });
  const stats = loader.getStats();
  assert.equal(stats.wasm, 1);
  assert.equal(stats.bytes, 2, 'plain + brotli variant fetches counted as bytes fetches');
});

test('M109 boot: unified core loads from .wasm.br when the plain candidate 404s (real assembly)', async () => {
  const html = '<html><body><div class="x">x</div></body></html>';
  const BASE = 'https://games.test/m109/index.html';
  const CORE_PLAIN = 'https://games.test/crates/audit-core/dist/audit_core.wasm';
  const CORE_BR = `${CORE_PLAIN}.br`;
  const coreBytes = readCoreWasm();
  const coreBr = brotli(coreBytes, 1);
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: (url) => (url === BASE ? Promise.resolve(html) : Promise.reject(new Error(`404 ${url}`))),
    fetchBytes: (url) => {
      calls.push(url);
      if (url === CORE_BR) return Promise.resolve(new Uint8Array(coreBr));
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: {
      decompressBrotli: zlibDecompress,
      wasmBr: true,
      precompiledRules: EMPTY_RULES,
      keyframes: [],
      fontAsset: m109TestFontAssetBytes(),
    },
  });
  try {
    await boot.init();
    assert.ok(calls.includes(CORE_PLAIN), 'plain core candidate probed first');
    assert.ok(calls.includes(CORE_BR), 'brotli core candidate fetched after plain 404');
    assert.ok(boot.core, 'unified core loaded from the decompressed .wasm.br payload');
    assert.equal(boot.getDiagnostics().core.source, 'br', 'core diagnostics report the brotli source');
    assert.ok(boot.runtimeHandle, 'real assembly created from the brotli-loaded unified core');
  } finally {
    boot.dispose();
  }
});

test('M109/M226 boot ignores legacy layoutWasmUrl (unified core only) and invalid unifiedCore fails closed', async () => {
  const html = '<html><body><p>x</p></body></html>';
  const BASE = 'https://games.test/m109/index.html';
  const LAYOUT_PLAIN = 'https://games.test/m109/audit_layout_kernel.wasm';
  const coreBytes = readCoreWasm();
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  // Terminal contract: the legacy standalone layout wasm URL key is an ignored
  // extra property — no standalone layout wasm is ever fetched and the unified
  // ABI 5 core remains the only wasm source.
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    layoutWasmUrl: LAYOUT_PLAIN,
    fetchText: (url) => (url === BASE ? Promise.resolve(html) : Promise.reject(new Error(`404 ${url}`))),
    fetchBytes: (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/crates/audit-core/dist/audit_core.wasm')) return Promise.resolve(coreBytes);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: { decompressBrotli: zlibDecompress, precompiledRules: EMPTY_RULES, keyframes: [], fontAsset: m109TestFontAssetBytes() },
  });
  try {
    await boot.init();
    assert.ok(boot.core, 'unified core loaded even with the legacy layoutWasmUrl key present');
    assert.equal(boot.core.capabilities, 0x7ffffffe, 'ABI 5 capabilities mask');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel')), false, 'legacy layoutWasmUrl never fetched');
    assert.equal(calls.some((url) => url === LAYOUT_PLAIN), false, 'explicit legacy URL never requested');
    const record = boot.runtimeHandle;
    assert.ok(record, 'real assembly created from the unified core');
    assert.equal(boot.render(16).rendered, true, 'kernel path renders');
  } finally {
    boot.dispose();
  }

  // Missing core candidates still fail closed (no silent standalone fallback).
  const missing = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: (url) => (url === BASE ? Promise.resolve(html) : Promise.reject(new Error(`404 ${url}`))),
    fetchBytes: (url) => Promise.reject(new Error(`404 ${url}`)),
    options: { decompressBrotli: zlibDecompress, precompiledRules: EMPTY_RULES, keyframes: [], fontAsset: m109TestFontAssetBytes() },
  });
  try {
    await assert.rejects(missing.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      return true;
    });
  } finally {
    missing.dispose();
  }

  // Negative fail-closed teeth: an invalid unifiedCore (non-ABI 5) is rejected.
  const badCore = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html,
      precompiledRules: EMPTY_RULES,
      keyframes: [],
      unifiedCore: { exports: { air_core_abi_version: () => 3, air_core_capabilities: () => 0x7ffffffe } },
    },
  });
  try {
    await assert.rejects(badCore.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, 'non-ABI 5 unifiedCore fails closed');
      assert.equal(badCore.core, null);
      return true;
    });
  } finally {
    badCore.dispose();
  }
});

test('M109 boot factory validates wasmBr/decompressor option shapes fail-closed', () => {
  const env = createFakeEnv().env;
  const expectInvalid = (input) => {
    assert.throws(
      () => createAirGameBoot(input),
      (err) => err.name === 'AirWebBootError' && err.code === CODES.INVALID_OPTIONS,
    );
  };
  expectInvalid({ env, baseUrl: 'https://games.test/m109/index.html', options: { decompressBrotli: 'nope' } });
  expectInvalid({ env, baseUrl: 'https://games.test/m109/index.html', decompressBrotli: 42 });
  expectInvalid({ env, baseUrl: 'https://games.test/m109/index.html', options: { decompressBr: {} } });
  expectInvalid({ env, baseUrl: 'https://games.test/m109/index.html', options: { wasmBr: 'yes' } });
  // Valid shapes construct (and dispose) cleanly.
  const ok = createAirGameBoot({
    env,
    baseUrl: 'https://games.test/m109/index.html',
    options: { wasmBr: true, decompressBrotli: zlibDecompress },
  });
  ok.dispose();
});
