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
import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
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

test('ADR-037 single-format wasm: plain default never falls back to .wasm.br, explicit preferBr selects ONLY .wasm.br', async () => {
  const plain = wasmBytes();
  const plainCalls = [];
  const plainLoader = createResourceLoader({
    fetchBytes: (url) => { plainCalls.push(url); return url === BR ? Promise.resolve(brotli(plain)) : Promise.reject(new Error('404 plain')); },
    decompressBrotli: zlibDecompress,
  });
  await assert.rejects(plainLoader.fetchWasm(PLAIN), (err) => err.code === CODES.WASM_FETCH_FAILED && err.details.url === PLAIN && !!err.cause);
  assert.deepEqual(plainCalls, [PLAIN]);

  const brCalls = [];
  const brLoader = createResourceLoader({
    fetchBytes: (url) => { brCalls.push(url); return url === BR ? Promise.resolve(brotli(plain)) : Promise.reject(new Error('404 plain')); },
    decompressBrotli: zlibDecompress,
  });
  const out = await brLoader.fetchWasm(PLAIN, { preferBr: true });
  assert.equal(out.source, 'br');
  assert.equal(out.url, BR);
  assert.deepEqual(out.bytes, plain);
  assert.deepEqual(brCalls, [BR]);

  const badBr = createResourceLoader({
    fetchBytes: (url) => Promise.resolve(url === PLAIN ? plain : new Uint8Array([1, 2, 3])),
    decompressBrotli: () => { throw new Error('corrupt br'); },
  });
  await assert.rejects(badBr.fetchWasm(PLAIN, { preferBr: true }), (err) => err.code === CODES.WASM_BR_DECOMPRESS_FAILED && err.details.url === BR);
});

test('ADR-037 standalone fetchWasmWithLoader / createWasmLoader single-format semantics + pending tracking', async () => {
  const plain = wasmBytes([3, 1]);
  const host = mockFetch({ [BR]: brotli(plain) });
  const out = await fetchWasmWithLoader(PLAIN, { preferBr: true, decompressBrotli: zlibDecompress }, host);
  assert.equal(out.source, 'br');
  assert.deepEqual(out.bytes, plain);
  assert.deepEqual(host.calls, [BR]);

  await assert.rejects(fetchWasmWithLoader(PLAIN, {}, {}), (err) => err.code === CODES.WASM_FETCH_FAILED);
  await assert.rejects(fetchWasmWithLoader('', {}, host), (err) => err.code === CODES.WASM_INVALID);

  const wasmLoader = createWasmLoader({ fetchBytes: mockFetch({ [PLAIN]: plain }).fetchBytes });
  assert.equal((await wasmLoader.fetchWasm(PLAIN)).source, 'plain');

  const brLoader = createResourceLoader({
    fetchBytes: mockFetch({ [BR]: brotli(plain) }).fetchBytes,
    decompressBrotli: zlibDecompress,
  });
  const p = brLoader.fetchWasm(BR);
  assert.equal(brLoader.getPending(), 1);
  await p;
  assert.deepEqual(await brLoader.whenReady(), { timedOut: false, pending: 0 });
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
    options: { precompiledRules: EMPTY_RULES, keyframes: [], fontAsset: m109TestFontAssetBytes() },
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
