// M129: optional unified audit_core.wasm loading path in air-web-boot
// (M132 real-assembly consumption: layout engine, font shaper, runtime deps).
// Pure Node with mocked fetchers/decompressors only: no browser, no network.
// The committed crates/audit-core/dist-v4/audit_core.wasm is the linked unified
// ABI v4 core (abi 4, caps 0x7ffe) and the M386 default core artifact, loaded
// for real by the real-assembly tests below. Stub-assembly capability-variant
// and compact brotli fixtures use a synthetic ABI v3 bridge module (export
// names derived from the core-loader v3 profile, never a hardcoded count) and
// the real dist-v3 core exports; boot accepts ABI [3, 4, 5] candidates.
// Brotli payloads are real (node:zlib) like M109.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

import {
  createAirGameBoot as createRealAirGameBoot,
  resolveCoreWasmUrl,
  resolveCoreWasmUrlCandidates,
} from '../../src/air-web-boot/index.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { CORE_FUNCTION_EXPORTS_V5 as CORE_FUNCTION_EXPORTS } from '../../src/air-kernel-core/core-loader.mjs';
import { AirFontShaper, createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { resolveRenderPlanKernel } from '../../src/air-runtime/index.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import {
  buildTestTtf,
  createFakeEnv,
  createMockGL2,
  createStubAssemblyFactory,
  readFontShaperWasm,
  readLayoutWasm,
} from './helpers.mjs';

const BASE = 'https://games.test/m129/index.html';
const CORE_PLAIN = 'https://games.test/m129/audit_core.wasm';
const CORE_BR = `${CORE_PLAIN}.br`;
const SIMPLE_HTML = '<html><body><p>m129</p></body></html>';
const EMPTY_RULES = { version: 1, rules: [] };
function m129FontAssetBytes() {
  return encodeFontAsset({
    unitsPerEm: 1000, fontSizePx: 1000, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40,
    xHeightUnits: 500, faceIndex: 0, fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x56], advancesUnits: [250, 620, 620], kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}
// W3.2: boots are always fail-closed prebaked; tests inject an empty baked
// rule table + inline keyframes so core-loading behavior is exercised.
function createAirGameBoot(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return createRealAirGameBoot(input);
  if (input.options !== undefined && input.options !== null
    && (typeof input.options !== 'object' || Array.isArray(input.options))) {
    return createRealAirGameBoot(input);
  }
  const options = input.options && typeof input.options === 'object' ? { ...input.options } : {};
  if (options.precompiledRules === undefined && options.prebake === undefined && options.precompiledRulesUrl === undefined) {
    options.precompiledRules = EMPTY_RULES;
    if (options.keyframes === undefined && options.keyframesUrl === undefined && options.keyframesOf === undefined) {
      options.keyframes = [];
    }
  }
  return createRealAirGameBoot({ ...input, options });
}

function readDist(rel) {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function brotli(bytes, quality = 1) {
  return brotliCompressSync(Buffer.from(bytes), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality },
  });
}

function zlibDecompress(bytes) {
  return new Uint8Array(brotliDecompressSync(Buffer.from(bytes)));
}

function uleb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function sleb(value) {
  const out = [];
  let v = value | 0;
  for (;;) {
    let byte = v & 0x7f;
    v >>= 7;
    const neg = (byte & 0x40) !== 0;
    if ((v === 0 && !neg) || (v === -1 && neg)) {
      out.push(byte);
      break;
    }
    byte |= 0x80;
    out.push(byte);
  }
  return out;
}

function wasmSection(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

// Synthetic ABI v3 bridge wasm: all v3 function exports return i32 constants
// (abi=3, capabilities=default 0x1ffe), one memory.
function buildBridgeWasm(capabilities = 0x1ffe) {
  const names = [...CORE_FUNCTION_EXPORTS];
  const typeSection = wasmSection(1, [1, 0x60, 0x00, 0x01, 0x7f]);
  const funcSection = wasmSection(3, [
    ...uleb(names.length),
    ...new Array(names.length).fill(0),
  ]);
  const memorySection = wasmSection(5, [1, 0x00, 17]);
  const exportsList = [
    ['memory', 0x02, 0],
    ...names.map((name, index) => [name, 0x00, index]),
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const exportPayload = [...uleb(exportsList.length)];
  for (const [name, kind, index] of exportsList) {
    const nameBytes = Array.from(Buffer.from(name, 'utf8'));
    exportPayload.push(...uleb(nameBytes.length), ...nameBytes, kind, ...uleb(index));
  }
  const exportSection = wasmSection(7, exportPayload);
  const bodies = names.map((name) => {
    let constant = 0;
    if (name === 'air_core_abi_version') constant = 3;
    else if (name === 'air_core_capabilities') constant = capabilities;
    const body = [0x00, 0x41, ...sleb(constant), 0x0b];
    return [...uleb(body.length), ...body];
  });
  const codeSection = wasmSection(10, [...uleb(bodies.length), ...bodies.flat()]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection, ...funcSection, ...memorySection, ...exportSection, ...codeSection,
  ]);
}

let graftCache = null;
function graftedCore(capabilities = 0x1ffe) {
  if (graftCache && graftCache.capabilities === capabilities) return graftCache.handle;
  const realExports = new WebAssembly.Instance(
    new WebAssembly.Module(readDist('crates/audit-core/dist-v3/audit_core.wasm')),
    {},
  ).exports;
  const graft = {};
  for (const key of Object.keys(realExports)) graft[key] = realExports[key];
  graft.air_core_abi_version = () => 3;
  graft.air_core_capabilities = () => capabilities;
  const handle = { exports: graft, memory: graft.memory, capabilities };
  graftCache = { capabilities, handle };
  return handle;
}

// Injected core-loader seam: boot re-validates injected handles against the
// ABI v3/v4/v5 export contract (candidate profiles [3, 4, 5]; the profile is
// selected from the handle's air_core_abi_version() probe).
function coreLoaderStub(capabilities = 0x1ffe) {
  let calls = 0;
  const fn = (coreOptions) => {
    calls += 1;
    assert.equal(coreOptions.loadBytes, undefined, 'base stub must not see loadBytes');
    assert.deepEqual(coreOptions.abi, [3, 4, 5], 'boot requests the ABI v3/v4/v5 core profile candidates');
    return graftedCore(capabilities);
  };
  fn.getCalls = () => calls;
  return fn;
}

function stubBoot(extra = {}) {
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      deps: { createAssembly: stubAssembly },
      ...(extra.options || {}),
    },
    fetchText: extra.fetchText,
    fetchBytes: extra.fetchBytes,
    ...(extra.input || {}),
  });
  return { boot, stubAssembly };
}

test('M129 candidate resolution mirrors the layout contract (default rel + override)', () => {
  assert.equal(
    resolveCoreWasmUrl('https://games.test/m129/index.html'),
    'https://games.test/crates/audit-core/dist-v4/audit_core.wasm',
    'root-relative candidate wins first for absolute bases',
  );
  const defaults = resolveCoreWasmUrlCandidates('https://games.test/m129/index.html');
  assert.deepEqual(defaults, [
    'https://games.test/crates/audit-core/dist-v4/audit_core.wasm',
    'https://games.test/m129/crates/audit-core/dist-v4/audit_core.wasm',
    '/crates/audit-core/dist-v4/audit_core.wasm',
    'crates/audit-core/dist-v4/audit_core.wasm',
  ]);
  const custom = resolveCoreWasmUrlCandidates(BASE, CORE_PLAIN);
  assert.deepEqual(custom, [CORE_PLAIN], 'explicit override resolves against bases only');
  const withHref = resolveCoreWasmUrlCandidates(BASE, null, 'https://games.test/m129/index.html');
  assert.deepEqual(withHref, defaults, 'duplicate env href is deduplicated');
  assert.equal(resolveCoreWasmUrlCandidates(null, CORE_PLAIN)[0], CORE_PLAIN);
});

test('M129 default stub-assembly boot without a core form: no core fetch, no assembly unifiedCore, diagnostics disabled', async () => {
  const calls = [];
  const { boot, stubAssembly } = stubBoot({
    fetchBytes: (url) => { calls.push(url); return Promise.reject(new Error(`unexpected fetch ${url}`)); },
  });
  try {
    await boot.init();
    assert.equal(boot.core, null);
    assert.equal(boot.unifiedCore, null);
    assert.deepEqual(calls, [], 'no wasm fetch happens without a core opt-in');
    const record = stubAssembly.instances[0].record;
    assert.equal('unifiedCore' in record.options, false, 'legacy assembly options carry no unifiedCore');
    for (const key of ['renderPlanKernel', 'renderPlanBridge', 'renderPlanCore', 'renderPlanKernelResolver']) {
      assert.equal(key in record.options, false, `legacy assembly options carry no ${key}`);
    }
    assert.deepEqual(boot.getDiagnostics().core, { enabled: false, source: null, url: null, capabilities: null, abiVersion: null });
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null, 'dispose keeps core null on the legacy path');
});

test('M129 URL opt-in fetches plain audit_core.wasm and exposes the validated handle', async () => {
  const bridgeBytes = buildBridgeWasm(0x1ffe);
  const calls = [];
  const stubAssembly = createStubAssemblyFactory();
  let seenCoreOptions = null;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => {
      calls.push(url);
      if (url === CORE_PLAIN) return Promise.resolve(bridgeBytes);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: {
        createAssembly: stubAssembly,
        loadCoreWasm: async (coreOptions) => {
          seenCoreOptions = coreOptions;
          const handle = graftedCore(0x1ffe);
          assert.ok(coreOptions.wasmBytes instanceof Uint8Array, 'fetched bytes reach the loader');
          assert.deepEqual(coreOptions.wasmBytes, bridgeBytes);
          return handle;
        },
      },
    },
  });
  try {
    await boot.init();
    assert.deepEqual(calls, [CORE_PLAIN]);
    assert.ok(seenCoreOptions, 'injected core loader was used');
    assert.equal(boot.core.exports, graftedCore(0x1ffe).exports, 'boot.core wraps the validated core exports');
    assert.equal(boot.unifiedCore, boot.core, 'unifiedCore aliases core');
    assert.equal(boot.core.capabilities, 0x1ffe);
    const record = stubAssembly.instances[0].record;
    assert.equal(record.options.unifiedCore, boot.core, 'assembly receives the handle verbatim');
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_PLAIN);
    assert.equal(diag.capabilities, 0x1ffe);
    assert.equal(diag.decompressedBytes, bridgeBytes.byteLength);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null, 'dispose drops the boot-owned core handle');
  assert.equal(boot.getDiagnostics().core.enabled, true, 'post-dispose diagnostics still report the load');
});

test('M129 URL opt-in falls back to .wasm.br after a plain 404 (M109 path)', async () => {
  const bridgeBytes = buildBridgeWasm(0x1ffe);
  const compressed = new Uint8Array(brotli(bridgeBytes));
  const { boot, stubAssembly } = stubBoot({
    fetchBytes: (url) => {
      if (url === CORE_BR) return Promise.resolve(compressed);
      return Promise.reject(new Error(`404 ${url}`));
    },
  });
  // Rebuild with core options (stubBoot only wires html/deps).
  boot.dispose();
  const stub2 = createStubAssemblyFactory();
  const boot2 = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => {
      if (url === CORE_BR) return Promise.resolve(compressed);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      decompressBrotli: zlibDecompress,
      deps: { createAssembly: stub2, loadCoreWasm: coreLoaderStub(0x1ffe) },
    },
  });
  try {
    await boot2.init();
    assert.equal(boot2.core.exports, graftedCore(0x1ffe).exports);
    const diag = boot2.getDiagnostics().core;
    assert.equal(diag.source, 'br');
    assert.equal(diag.url, CORE_BR);
    assert.equal(diag.compressedBytes, compressed.byteLength);
    assert.equal(diag.decompressedBytes, bridgeBytes.byteLength);
  } finally {
    boot2.dispose();
  }
});

test('M129 prebuilt coreWasm bytes load through the real core-loader contract', async () => {
  const handle = graftedCore(0x1ffe);
  // Layout namespace smoke: the grafted layout exports report ABI v2.
  assert.equal(handle.exports.air_layout_abi_version(), 2);
  const shaper = createFontShaper({ exports: handle.exports });
  assert.ok(shaper && typeof shaper.getAdvance === 'function', 'font namespace wraps the core exports');

  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      coreWasm: { exports: handle.exports },
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.exports, handle.exports);
    assert.equal(boot.core.memory, handle.memory);
    assert.equal(boot.core.capabilities, 0x1ffe);
    const diag = boot.getDiagnostics().core;
    assert.deepEqual(
      { enabled: diag.enabled, source: diag.source, url: diag.url, capabilities: diag.capabilities },
      { enabled: true, source: 'prebuilt', url: null, capabilities: 0x1ffe },
    );
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
  } finally {
    boot.dispose();
    shaper.dispose();
  }
});

test('M129 prebuilt unifiedCore handle validates and forwards to the assembly', async () => {
  const handle = graftedCore(0x1ffe);
  const { boot, stubAssembly } = stubBoot({
    options: { unifiedCore: { exports: handle.exports } },
  });
  try {
    await boot.init();
    assert.equal(boot.core.exports, handle.exports);
    assert.equal(boot.getDiagnostics().core.source, 'prebuilt');
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
  } finally {
    boot.dispose();
  }
});

test('M349 web-boot core validation: content-info trio is required; absent/partial trio fails closed, full 178-export v3 core loads', async () => {
  const CONTENT = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];
  const full = graftedCore(0x1ffe);
  for (const name of CONTENT) assert.equal(typeof full.exports[name], 'function', `real dist-v3 exports ${name}`);

  // Full 178-export v3 core loads through web boot.
  const ok = stubBoot({ options: { unifiedCore: { exports: full.exports } } });
  try {
    await ok.boot.init();
    assert.equal(ok.boot.core.capabilities, 0x1ffe);
    assert.equal(ok.boot.core.exports.air_core_abi_version(), 3);
    assert.equal(ok.stubAssembly.instances[0].record.options.unifiedCore, ok.boot.core);
  } finally {
    ok.boot.dispose();
  }

  // Trio absent (legacy 175-export base surface) fails closed before boot.
  const baseExports = { ...full.exports };
  for (const name of CONTENT) delete baseExports[name];
  assert.equal(Object.keys(baseExports).length, Object.keys(full.exports).length - 3);
  const base = stubBoot({ options: { unifiedCore: { exports: baseExports } } });
  try {
    await assert.rejects(base.boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.equal(err.details && err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT');
      assert.equal(err.cause && err.cause.missing.length, 3);
      return true;
    });
    assert.equal(base.boot.core, null);
    assert.equal(base.boot.state, 'failed');
  } finally {
    base.boot.dispose();
  }

  // Partial trio (1 or 2 present) fails closed before the assembly boots.
  for (const keep of [1, 2]) {
    const partialExports = { ...full.exports };
    for (const name of CONTENT.slice(keep)) delete partialExports[name];
    const partial = stubBoot({ options: { unifiedCore: { exports: partialExports } } });
    try {
      await assert.rejects(partial.boot.init(), (err) => {
        assert.equal(isAirWebBootError(err), true);
        assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
        assert.equal(err.details && err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT');
        assert.equal(err.cause && err.cause.missing.length, 3 - keep);
        return true;
      });
      assert.equal(partial.boot.core, null);
      assert.equal(partial.boot.state, 'failed');
    } finally {
      partial.boot.dispose();
    }
  }
});

test('M129 explicit coreWasmUrl with every candidate missing fails closed CORE_WASM_FETCH_FAILED', async () => {
  const { boot } = stubBoot({
    fetchBytes: () => Promise.reject(new Error('404 everywhere')),
    options: { coreWasmUrl: 'https://games.test/m129/missing.wasm' },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      assert.match(err.message, /missing\.wasm/);
      assert.equal(err.details.url, 'https://games.test/m129/missing.wasm');
      assert.ok(err.cause && /404 everywhere/.test(err.cause.message));
      return true;
    });
    assert.equal(boot.core, null);
    assert.equal(boot.state, 'failed');
  } finally {
    boot.dispose();
  }
});

test('M129 committed audit_core.wasm (default dist-v4) loads through the real core-loader contract', async () => {
  const coreBytes = readDist('crates/audit-core/dist-v4/audit_core.wasm');
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN ? Promise.resolve(coreBytes) : Promise.reject(new Error(`404 ${url}`))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.capabilities, 0x7ffe);
    assert.equal(boot.core.exports.air_core_abi_version(), 4);
    assert.equal(boot.core.exports.air_core_capabilities(), 0x7ffe);
    assert.ok(Object.keys(boot.core.exports).length >= CORE_FUNCTION_EXPORTS.length + 1, 'ABI v4 export surface (193 functions incl. content-info trio + 18 ABI v4 render exports + memory, plus linker globals)');
    assert.ok(boot.core.memory && typeof boot.core.memory.buffer.byteLength === 'number');
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_PLAIN);
    assert.equal(diag.capabilities, 0x7ffe);
    assert.equal(diag.abiVersion, 4);
    assert.equal(diag.decompressedBytes, coreBytes.byteLength);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null);
});

test('M418/M442/M518 committed audit_core.wasm dist-v5 (ABI v5 / caps 0x7ffffffe) loads through the real core-loader contract', async () => {
  const coreBytes = readDist('crates/audit-core/dist-v5/audit_core.wasm');
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN ? Promise.resolve(coreBytes) : Promise.reject(new Error(`404 ${url}`))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.capabilities, 0x7ffffffe);
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.equal(boot.core.exports.air_core_capabilities(), 0x7ffffffe);
    assert.ok(Object.keys(boot.core.exports).length >= 291, 'ABI v5 export surface (288 functions + memory + linker globals)');
    assert.ok(boot.core.memory && typeof boot.core.memory.buffer.byteLength === 'number');
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_PLAIN);
    assert.equal(diag.capabilities, 0x7ffffffe);
    assert.equal(diag.abiVersion, 5);
    assert.equal(diag.decompressedBytes, coreBytes.byteLength);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null);
});

test('M129 real core-loader rejects a module missing the ABI v3 export surface as CORE_WASM_LOAD_FAILED', async () => {
  const emptyModule = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const { boot } = stubBoot({
    fetchBytes: (url) => (url === CORE_PLAIN ? Promise.resolve(emptyModule) : Promise.reject(new Error(`404 ${url}`))),
    options: { coreWasmUrl: CORE_PLAIN },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.equal(err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT');
      assert.ok(err.cause && err.cause.name === 'CoreLoaderError');
      return true;
    });
    assert.equal(boot.core, null);
  } finally {
    boot.dispose();
  }
});

test('M129 boot forwards render-plan kernel sources and resolver verbatim to the assembly', async () => {
  const kernel = { __m129Kernel: true };
  const bridge = { __m129Bridge: true };
  const core = { __m129Core: true };
  const resolver = () => null;
  const { boot, stubAssembly } = stubBoot({
    options: {
      renderPlanKernel: kernel,
      renderPlanBridge: bridge,
      renderPlanCore: core,
      renderPlanKernelResolver: resolver,
    },
  });
  try {
    await boot.init();
    const record = stubAssembly.instances[0].record;
    assert.equal(record.options.renderPlanKernel, kernel);
    assert.equal(record.options.renderPlanBridge, bridge);
    assert.equal(record.options.renderPlanCore, core);
    assert.equal(record.options.renderPlanKernelResolver, resolver);
  } finally {
    boot.dispose();
  }
});

test('M233/M256 ABI v3 core handles must carry the complete 0x1ffe capability mask with no unknown/reserved bits', async () => {
  // Incomplete mask: valid subset (0x04 = STYLE only) passes core-loader's
  // known-mask check but fails the boot-owned required-mask check.
  const partial = graftedCore(0x04);
  const noLayout = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      unifiedCore: { exports: partial.exports },
      deps: {
        createAssembly: createStubAssemblyFactory(),
        loadCoreWasm: async () => partial,
      },
    },
  });
  try {
    await assert.rejects(noLayout.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0x04);
      assert.equal(err.details.required, 0x1ffe);
      assert.equal(err.details.known, 0x1ffe);
      assert.equal(err.details.missing, (0x1ffe & ~0x04) >>> 0);
      assert.equal(err.details.unknown, 0);
      return true;
    });
    assert.equal(noLayout.core, null);
  } finally {
    noLayout.dispose();
  }

  // Declared handle mask disagrees with air_core_capabilities() -> fail closed.
  const mismatch = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      unifiedCore: { exports: graftedCore(0x1ffe).exports },
      deps: {
        createAssembly: createStubAssemblyFactory(),
        loadCoreWasm: async () => ({
          exports: graftedCore(0x1ffe).exports,
          memory: graftedCore(0x1ffe).memory,
          capabilities: 0xfff,
        }),
      },
    },
  });
  try {
    await assert.rejects(mismatch.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0xfff);
      assert.equal(err.details.expected, 0x1ffe);
      return true;
    });
  } finally {
    mismatch.dispose();
  }

  // Unknown bits / reserved bit set: the core-loader rejects the mask itself
  // (CORE_LOADER_INVALID_CAPABILITIES), surfaced as CORE_WASM_LOAD_FAILED.
  for (const badCaps of [0x3ffe, 0xfff]) {
    const bad = graftedCore(badCaps);
    const boot = createAirGameBoot({
      env: createFakeEnv().env,
      options: {
        html: SIMPLE_HTML,
        coreWasm: { exports: bad.exports },
      },
    });
    try {
      await assert.rejects(boot.init(), (err) => {
        assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
        assert.equal(err.details.coreCode, 'CORE_LOADER_INVALID_CAPABILITIES');
        return true;
      });
      assert.equal(boot.core, null);
    } finally {
      boot.dispose();
    }
  }
});

test('M233 v1 ABI core is rejected fail-closed on the boot core path', async () => {
  const v1Bytes = readDist('crates/audit-core/dist/audit_core.wasm');
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      coreWasm: v1Bytes,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.equal(err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT');
      return true;
    });
    assert.equal(boot.core, null);
  } finally {
    boot.dispose();
  }
});

test('M256 old ABI v2 cores and masks fail closed on the boot core path', async () => {
  // (a) abi 2 probe on a full v3 export surface: core-loader ABI version mismatch.
  const abi2Exports = { ...graftedCore(0x1ffe).exports, air_core_abi_version: () => 2 };
  const abi2Boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: { html: SIMPLE_HTML, coreWasm: { exports: abi2Exports } },
  });
  try {
    await assert.rejects(abi2Boot.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.equal(err.details.coreCode, 'CORE_LOADER_ABI_VERSION_MISMATCH');
      return true;
    });
    assert.equal(abi2Boot.core, null);
  } finally {
    abi2Boot.dispose();
  }

  // (b) abi 3 but the old v2 known mask 0xffe (missing CAP_ARENA_HANDOFF 0x1000):
  // passes core-loader's known-mask check, rejected by the boot-owned 0x1ffe pin.
  const v2Caps = graftedCore(0xffe);
  const v2CapsBoot = createAirGameBoot({
    env: createFakeEnv().env,
    options: { html: SIMPLE_HTML, coreWasm: { exports: v2Caps.exports } },
  });
  try {
    await assert.rejects(v2CapsBoot.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0xffe);
      assert.equal(err.details.required, 0x1ffe);
      assert.equal(err.details.known, 0x1ffe);
      assert.equal(err.details.missing, 0x1000);
      return true;
    });
    assert.equal(v2CapsBoot.core, null);
  } finally {
    v2CapsBoot.dispose();
  }

  // (c) the committed dist-v2 artifact itself fails closed (missing v3 exports).
  const v2Bytes = readDist('crates/audit-core/dist-v2/audit_core.wasm');
  const v2Boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      coreWasm: v2Bytes,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await assert.rejects(v2Boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.equal(err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT');
      return true;
    });
    assert.equal(v2Boot.core, null);
  } finally {
    v2Boot.dispose();
  }
});

test('M129 injected loader returning a malformed handle fails closed CORE_WASM_LOAD_FAILED', async () => {
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN
      ? Promise.resolve(buildBridgeWasm(0x1ffe))
      : Promise.reject(new Error(`404 ${url}`))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        loadCoreWasm: async () => ({ capabilities: 0x1ffe }),
      },
    },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.match(err.message, /did not return a validated/);
      return true;
    });
  } finally {
    boot.dispose();
  }

  const throwing = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN
      ? Promise.resolve(buildBridgeWasm(0x1ffe))
      : Promise.reject(new Error(`404 ${url}`))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        loadCoreWasm: async () => { throw new Error('host core boom'); },
      },
    },
  });
  try {
    await assert.rejects(throwing.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
      assert.match(err.message, /host core boom/);
      assert.ok(err.cause && /host core boom/.test(err.cause.message));
      return true;
    });
  } finally {
    throwing.dispose();
  }
});

test('M129 factory validates core option shapes and mutual exclusion fail-closed', () => {
  const env = createFakeEnv().env;
  const expectInvalid = (opts) => {
    assert.throws(
      () => createAirGameBoot({ env, options: { html: SIMPLE_HTML, ...opts } }),
      (err) => err.name === 'AirWebBootError' && err.code === CODES.INVALID_OPTIONS,
    );
  };
  expectInvalid({ coreWasmUrl: 42 });
  expectInvalid({ coreWasmUrl: 'https://games.test/m129/audit_core.wasm', unifiedCore: {} });
  expectInvalid({ coreWasmUrl: 'https://games.test/m129/audit_core.wasm', coreWasm: new Uint8Array(8) });
  expectInvalid({ unifiedCore: {}, coreWasm: new Uint8Array(8) });
  expectInvalid({ unifiedCore: 'nope' });
  expectInvalid({ coreWasm: 42 });
  expectInvalid({ coreWasm: 'https://games.test/not-bytes.wasm' });
  expectInvalid({ loadCoreWasm: 'nope' });
  expectInvalid({ renderPlanKernelResolver: 'nope' });
  expectInvalid({ WebAssembly: 'nope' });
  expectInvalid({ deps: { loadCoreWasm: 7 } });
  expectInvalid({ deps: { WebAssembly: 7 } });
  // Valid shapes construct (and dispose) cleanly; empty URL means disabled.
  const off = createAirGameBoot({ env, options: { html: SIMPLE_HTML, coreWasmUrl: '' } });
  assert.equal(off.core, null);
  off.dispose();
  const prebuilt = createAirGameBoot({
    env,
    options: { html: SIMPLE_HTML, unifiedCore: { exports: graftedCore(0x1ffe).exports } },
  });
  prebuilt.dispose();
});

test('M129 core opt-in skips the legacy layout wasm fetch and the shaper gate', async () => {
  const layoutCalls = [];
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    fetchBytes: (url) => {
      layoutCalls.push(url);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: {
      html: SIMPLE_HTML,
      unifiedCore: { exports: graftedCore(0x1ffe).exports },
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.capabilities, 0x1ffe);
    assert.deepEqual(layoutCalls, [], 'no legacy layout/shaper bytes are fetched on the core path');
    const record = stubAssembly.instances[0].record;
    assert.equal('layoutWasmBytes' in record.options, false);
    assert.equal('shaperWasmBytes' in record.options, false);
    assert.equal(record.options.unifiedCore, boot.core);
  } finally {
    boot.dispose();
  }
});

test('M129 core path forwards explicit layout bytes alongside unifiedCore; legacy shaper bytes fail closed', async () => {
  const layoutBytes = readLayoutWasm();
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    layoutWasmBytes: layoutBytes,
    options: {
      html: SIMPLE_HTML,
      unifiedCore: { exports: graftedCore(0x1ffe).exports },
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    const record = stubAssembly.instances[0].record;
    assert.equal(record.options.unifiedCore, boot.core);
    assert.equal(record.options.layoutWasmBytes, layoutBytes, 'explicit layout bytes forward verbatim');
    assert.equal('shaperWasmBytes' in record.options, false, 'legacy shaper bytes are never forwarded');
  } finally {
    boot.dispose();
  }
  assert.throws(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      shaperWasmBytes: readFontShaperWasm(),
      options: { html: SIMPLE_HTML, unifiedCore: { exports: graftedCore(0x1ffe).exports } },
    }),
    (err) => err.name === 'AirWebBootError' && err.code === CODES.INVALID_OPTIONS && /shaperWasmBytes/.test(err.message),
  );
});

test('M132 real assembly core-only boot consumes unifiedCore in layout, font and runtime without legacy wasm', async () => {
  const coreInstance = new WebAssembly.Instance(
    new WebAssembly.Module(readDist('crates/audit-core/dist-v3/audit_core.wasm')),
  );
  const rawExports = coreInstance.exports;
  const coreCalls = { sessionNew: 0, setTree: 0 };
  const spyExports = {};
  for (const key of Object.keys(rawExports)) {
    const value = rawExports[key];
    if (key === 'air_layout_session_new') {
      spyExports[key] = (...args) => { coreCalls.sessionNew += 1; return value(...args); };
    } else if (key === 'air_layout_set_tree') {
      spyExports[key] = (...args) => { coreCalls.setTree += 1; return value(...args); };
    } else {
      spyExports[key] = value;
    }
  }
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const html = '<html><body><div id="box" style="width:120px;height:40px;font-family:TestSans;font-size:20px;background:#ff0000">A</div></body></html>';
  const resolverSources = [];
  const fetchCalls = [];
  clearDefaultLayoutWasmExports();
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      fetchBytes: (url) => {
        fetchCalls.push(url);
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      },
      options: {
        html,
        fontAsset: m129FontAssetBytes(),
        fontAssetFamily: 'TestSans',
        coreWasm: { exports: spyExports },
        renderPlanKernelResolver: (source) => {
          resolverSources.push(source);
          return resolveRenderPlanKernel(source);
        },
      },
    });
    await boot.init();
    assert.equal(boot.core.capabilities, 0x1ffe);
    assert.equal(boot.core.exports, spyExports);
    const handle = boot.runtimeHandle;
    assert.equal(handle.shaper instanceof AirFontShaper, true, 'font engine wraps the core exports as the shaper');
    assert.equal(handle.shaper.exports, spyExports, 'font shaper shares the boot-loaded core exports');
    const kernel = handle.runtime.renderPlanKernel;
    assert.ok(kernel, 'RENDER-capable core resolves the runtime render-plan kernel via the forwarded resolver');
    assert.equal(kernel.mode, 'unified-core');
    assert.equal(kernel.capabilities, 0x1ffe);
    assert.equal(kernel.coreAbiVersion, 3);
    assert.equal(resolverSources.length, 1);
    assert.equal(resolverSources[0].unifiedCore, boot.core, 'runtime resolver receives the boot core handle');
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'frame renders with the default layout wasm cleared (needsAutoLayoutWasm exemption)');
    assert.ok(frame.assembly.drawnGlyphs > 0, 'text glyphs drawn with the baked FontAsset metrics');
    assert.ok(coreCalls.sessionNew > 0 && coreCalls.setTree > 0, 'layout engine ran through the unified core exports');
    assert.ok(gl.state.draws.length >= 1);
    const box = handle.runtime.getLayoutBox(boot.doc.getElementById('box'));
    assert.ok(box && box.w === 120 && box.h === 40, `box laid out via core layout, got ${box && box.w}x${box && box.h}`);
    assert.deepEqual(fetchCalls, [], 'core-only real-assembly boot fetches no legacy layout/shaper wasm');
    assert.equal(boot.getDiagnostics().core.source, 'prebuilt');
    assert.equal(boot.getDiagnostics().core.capabilities, 0x1ffe);
  } finally {
    if (boot) boot.dispose();
    setDefaultLayoutWasmSource(readLayoutWasm());
  }
  assert.equal(boot.core, null, 'dispose drops the boot-owned core handle');
});

test('M132/M233/M256 real assembly core-only boot rejects a core lacking the full ABI v3 capability mask as CORE_WASM_INVALID', async () => {
  const rawExports = new WebAssembly.Instance(
    new WebAssembly.Module(readDist('crates/audit-core/dist-v3/audit_core.wasm')),
  ).exports;
  const layoutOnlyExports = {};
  for (const key of Object.keys(rawExports)) layoutOnlyExports[key] = rawExports[key];
  layoutOnlyExports.air_core_capabilities = () => 0x02;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      coreWasm: { exports: layoutOnlyExports },
    },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0x02);
      assert.equal(err.details.missing, (0x1ffe & ~0x02) >>> 0);
      return true;
    });
    assert.equal(boot.state, 'failed');
    assert.equal(boot.core, null, 'failed init releases the core handle');
  } finally {
    boot.dispose();
  }
});


test('M386 web-boot default core path resolves the committed ABI v4 dist-v4 core (abi 4, caps 0x7ffe, 193 functions)', async () => {
  const v4Bytes = readDist('crates/audit-core/dist-v4/audit_core.wasm');
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN ? Promise.resolve(v4Bytes) : Promise.reject(new Error('404 ' + url))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.exports.air_core_abi_version(), 4);
    assert.equal(boot.core.capabilities, 0x7ffe);
    assert.equal(boot.core.exports.air_core_capabilities(), 0x7ffe);
    assert.equal(typeof boot.core.exports.air_render_set_blend, 'function');
    assert.equal(typeof boot.core.exports.air_render_set_resources, 'function');
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_PLAIN);
    assert.equal(diag.capabilities, 0x7ffe);
    assert.equal(diag.abiVersion, 4);
    assert.equal(diag.decompressedBytes, v4Bytes.byteLength);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null);
});

test('M375 web-boot ABI v4 core requires the complete 0x7ffe capability mask (0x1ffe fails closed)', async () => {
  const v4Instance = new WebAssembly.Instance(
    new WebAssembly.Module(readDist('crates/audit-core/dist-v4/audit_core.wasm')),
  );
  const exportsObj = {};
  for (const key of Object.keys(v4Instance.exports)) exportsObj[key] = v4Instance.exports[key];
  exportsObj.air_core_capabilities = () => 0x1ffe;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: { html: SIMPLE_HTML, coreWasm: { exports: exportsObj } },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0x1ffe);
      assert.equal(err.details.required, 0x7ffe);
      assert.equal(err.details.known, 0x7ffe);
      assert.equal(err.details.missing, 0x6000);
      return true;
    });
    assert.equal(boot.core, null);
  } finally {
    boot.dispose();
  }
});

test('M375 web-boot rejects the retired ABI v3 dist-v3 core when validated against the ABI v4 profile (direct loadCoreWasm contract)', async () => {
  const { loadCoreWasm } = await import('../../src/air-kernel-core/core-loader.mjs');
  const v3Bytes = readDist('crates/audit-core/dist-v3/audit_core.wasm');
  assert.throws(
    () => loadCoreWasm({ wasmBytes: v3Bytes, abi: 4 }),
    (err) => err && err.code === 'CORE_LOADER_MISSING_EXPORT' && Array.isArray(err.missing) && err.missing.length === 18,
  );
});
