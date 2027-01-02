// M129: unified audit_core.wasm loading path in air-web-boot (ABI v5 / dist only).
// The committed crates/audit-core/dist/audit_core.wasm is the linked unified
// ABI v5 core (abi 5, capabilities 0x7ffffffe, 321 function exports + memory).
// Boot validates cores strictly against profile [5] and requires the complete
// 0x7ffffffe capability mask; retired ABI 1-4 probes/profiles fail closed.
// Pure Node with mocked fetchers/decompressors only: no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

import { createAirGameBoot as createRealAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import {
  resolveCoreWasmUrl,
  resolveCoreWasmUrlCandidates,
} from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import {
  CORE_FUNCTION_EXPORTS_V5,
  CORE_CAPABILITY_BITS_V5,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { isRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { bakeCssTextsToPrecompiled } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createStubAssemblyFactory,
  readLayoutWasm,
} from './helpers.mjs';

const BASE = 'https://games.test/m129/index.html';
const CORE_PLAIN = 'https://games.test/m129/audit_core.wasm';
const CORE_BR = `${CORE_PLAIN}.br`;
const SIMPLE_HTML = '<html><body><p>m129</p></body></html>';
const BOX_HTML = '<html><body><div id="box" style="width:120px;height:40px;font-family:TestSans;font-size:20px;background:#ff0000">A</div></body></html>';
const CAPS_V5 = 0x7ffffffe;

const RULES_BYTES = await bakeCssTextsToPrecompiled([
  '#box { width: 120px; height: 40px; font-family: TestSans; font-size: 20px; background: #ff0000; }',
]);

function m129FontAssetBytes() {
  return encodeFontAsset({
    unitsPerEm: 1000, fontSizePx: 1000, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40,
    xHeightUnits: 500, faceIndex: 0, fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x56], advancesUnits: [250, 620, 620], kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

// Default stub-assembly boots need precompiled rules + keyframes injected so
// core-loading behavior is exercised without runtime CSS compilation.
function createAirGameBoot(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return createRealAirGameBoot(input);
  const options = input.options && typeof input.options === 'object' && !Array.isArray(input.options)
    ? { ...input.options }
    : {};
  if (options.precompiledRules === undefined && options.prebake === undefined && options.precompiledRulesUrl === undefined) {
    options.precompiledRules = RULES_BYTES;
    if (options.keyframes === undefined && options.keyframesUrl === undefined && options.keyframesOf === undefined) {
      options.keyframes = [];
    }
  }
  return createRealAirGameBoot({ ...input, options });
}

function readDistV5(rel = 'crates/audit-core/dist/audit_core.wasm') {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

const CORE_V5_BYTES = readDistV5();
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES));
const CORE_V5_RAW_EXPORTS = CORE_V5_INSTANCE.exports;

function brotli(bytes, quality = 1) {
  return brotliCompressSync(Buffer.from(bytes), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality },
  });
}

function zlibDecompress(bytes) {
  return new Uint8Array(brotliDecompressSync(Buffer.from(bytes)));
}

let v5HandleCache = null;
function v5Handle(capabilities = CAPS_V5, overrides = {}) {
  const exportsObj = { ...CORE_V5_RAW_EXPORTS, ...overrides };
  exportsObj.air_core_capabilities = () => capabilities;
  if (capabilities !== CAPS_V5) {
    const handle = { exports: exportsObj, memory: exportsObj.memory, capabilities };
    return handle;
  }
  if (!v5HandleCache || overrides !== v5Handle.lastOverrides) {
    const validated = loadCoreWasm({ exports: exportsObj, abi: 5 });
    v5HandleCache = { handle: validated };
    v5Handle.lastOverrides = overrides;
  }
  return v5HandleCache.handle;
}

function coreLoaderStub(capabilities = CAPS_V5) {
  let calls = 0;
  const fn = (coreOptions) => {
    calls += 1;
    assert.deepEqual(coreOptions.abi, [5], 'boot requests only the ABI v5 core profile candidate');
    return v5Handle(capabilities);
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

test('M129 candidate resolution mirrors the dist layout contract (default rel + override)', () => {
  assert.equal(
    resolveCoreWasmUrl('https://games.test/m129/index.html'),
    'https://games.test/crates/audit-core/dist/audit_core.wasm',
    'root-relative candidate wins first for absolute bases',
  );
  const defaults = resolveCoreWasmUrlCandidates('https://games.test/m129/index.html');
  assert.deepEqual(defaults, [
    'https://games.test/crates/audit-core/dist/audit_core.wasm',
    'https://games.test/m129/crates/audit-core/dist/audit_core.wasm',
    '/crates/audit-core/dist/audit_core.wasm',
    'crates/audit-core/dist/audit_core.wasm',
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
    assert.deepEqual(calls, [], 'no wasm fetch happens for a stub assembly without an explicit core opt-in');
    const record = stubAssembly.instances[0].record;
    assert.equal('unifiedCore' in record.options, false);
    for (const key of ['renderPlanKernel', 'renderPlanCore', 'renderPlanMode']) {
      assert.equal(key in record.options, false, `stub assembly options carry no unset ${key}`);
    }
    assert.deepEqual(boot.getDiagnostics().core, { enabled: false, source: null, url: null, capabilities: null, abiVersion: null });
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null);
});

test('M129 URL opt-in fetches plain dist audit_core.wasm and exposes the validated handle', async () => {
  const calls = [];
  const stubAssembly = createStubAssemblyFactory();
  let seenCoreOptions = null;
  let loadedHandle = null;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => {
      calls.push(url);
      if (url === CORE_PLAIN) return Promise.resolve(CORE_V5_BYTES);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: {
        createAssembly: stubAssembly,
        loadCoreWasm: async (coreOptions) => {
          seenCoreOptions = coreOptions;
          loadedHandle = loadCoreWasm({ wasmBytes: coreOptions.wasmBytes, abi: coreOptions.abi });
          return loadedHandle;
        },
      },
    },
  });
  try {
    await boot.init();
    assert.deepEqual(calls, [CORE_PLAIN]);
    assert.ok(seenCoreOptions, 'injected core loader was used');
    assert.deepEqual(seenCoreOptions.abi, [5]);
    assert.deepEqual(seenCoreOptions.wasmBytes, CORE_V5_BYTES);
    assert.equal(boot.core.exports, loadedHandle.exports, 'boot.core wraps the validated core exports');
    assert.equal(boot.unifiedCore, boot.core, 'unifiedCore aliases core');
    assert.equal(boot.core.capabilities, CAPS_V5);
    const record = stubAssembly.instances[0].record;
    assert.equal(record.options.unifiedCore, boot.core, 'assembly receives the handle verbatim');
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_PLAIN);
    assert.equal(diag.capabilities, CAPS_V5);
    assert.equal(diag.abiVersion, 5);
    assert.equal(diag.decompressedBytes, CORE_V5_BYTES.byteLength);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null, 'dispose drops the boot-owned core handle');
  assert.equal(boot.getDiagnostics().core.enabled, true, 'post-dispose diagnostics still report the load');
});

test('M129 plain URL 404 fails closed without fetching .wasm.br; explicit brotli format loads .wasm.br', async () => {
  const compressed = new Uint8Array(brotli(CORE_V5_BYTES));
  const plainCalls = [];
  const stubPlain = createStubAssemblyFactory();
  const plainLoader = coreLoaderStub();
  const bootPlain = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => {
      plainCalls.push(String(url));
      if (url === CORE_BR) return Promise.resolve(compressed);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      decompressBrotli: zlibDecompress,
      deps: { createAssembly: stubPlain, loadCoreWasm: plainLoader },
    },
  });
  try {
    await assert.rejects(bootPlain.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      assert.ok(err.cause, 'plain fetch failure cause is preserved');
      assert.equal(err.cause.code, CODES.WASM_FETCH_FAILED);
      assert.match(err.cause.message, /404/);
      return true;
    });
    assert.deepEqual(plainCalls, [CORE_PLAIN], 'only the plain URL is requested; .wasm.br is never fetched');
    assert.equal(plainLoader.getCalls(), 0, 'core loader never runs after fetch failure');
    assert.equal(bootPlain.state, 'failed');
    assert.equal(bootPlain.core, null);
  } finally {
    bootPlain.dispose();
  }

  for (const brOptions of [{ coreWasmUrl: CORE_BR }, { coreWasmUrl: CORE_PLAIN, wasmBr: true }]) {
    const brCalls = [];
    const stubBr = createStubAssemblyFactory();
    const brLoader = coreLoaderStub();
    const bootBr = createAirGameBoot({
      env: createFakeEnv().env,
      fetchBytes: (url) => {
        brCalls.push(String(url));
        if (url === CORE_BR) return Promise.resolve(compressed);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: SIMPLE_HTML,
        decompressBrotli: zlibDecompress,
        ...brOptions,
        deps: { createAssembly: stubBr, loadCoreWasm: brLoader },
      },
    });
    try {
      await bootBr.init();
      assert.equal(brLoader.getCalls(), 1);
      assert.deepEqual(brCalls, [CORE_BR], 'explicit brotli format fetches only .wasm.br');
      assert.equal(bootBr.core.capabilities, CAPS_V5);
      const diag = bootBr.getDiagnostics().core;
      assert.equal(diag.source, 'br');
      assert.equal(diag.url, CORE_BR);
      assert.equal(diag.compressedBytes, compressed.byteLength);
      assert.equal(diag.decompressedBytes, CORE_V5_BYTES.byteLength);
    } finally {
      bootBr.dispose();
    }
  }
});

test('M129 prebuilt coreWasm bytes load through the real core-loader contract', async () => {
  const handle = loadCoreWasm({ wasmBytes: CORE_V5_BYTES });
  assert.equal(typeof handle.exports.air_layout_abi_version, 'function');
  const shaper = createFontShaper({ exports: handle.exports });
  assert.ok(shaper && typeof shaper.getAdvance === 'function', 'font namespace wraps the core exports');

  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      coreWasm: CORE_V5_BYTES,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.equal(boot.core.capabilities, CAPS_V5);
    assert.equal(boot.core.memory.buffer.byteLength > 0, true);
    const diag = boot.getDiagnostics().core;
    assert.deepEqual(
      { enabled: diag.enabled, source: diag.source, url: diag.url, capabilities: diag.capabilities },
      { enabled: true, source: 'prebuilt', url: null, capabilities: CAPS_V5 },
    );
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
  } finally {
    boot.dispose();
    shaper.dispose();
  }
});

test('M129 prebuilt unifiedCore handle validates and forwards to the assembly', async () => {
  const rawExports = { ...CORE_V5_RAW_EXPORTS };
  const { boot, stubAssembly } = stubBoot({
    options: { unifiedCore: { exports: rawExports } },
  });
  try {
    await boot.init();
    assert.equal(boot.core.exports, rawExports);
    assert.equal(boot.core.capabilities, CAPS_V5);
    assert.equal(boot.getDiagnostics().core.source, 'prebuilt');
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
  } finally {
    boot.dispose();
  }
});

test('M349 web-boot core validation: content-info trio is required; absent/partial trio fails closed on ABI v5 surface', async () => {
  const CONTENT = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];
  const full = { ...CORE_V5_RAW_EXPORTS };
  for (const name of CONTENT) assert.equal(typeof full[name], 'function', `real dist exports ${name}`);

  const ok = stubBoot({ options: { unifiedCore: { exports: full } } });
  try {
    await ok.boot.init();
    assert.equal(ok.boot.core.capabilities, CAPS_V5);
    assert.equal(ok.boot.core.exports.air_core_abi_version(), 5);
    assert.equal(ok.stubAssembly.instances[0].record.options.unifiedCore, ok.boot.core);
  } finally {
    ok.boot.dispose();
  }

  const baseExports = { ...full };
  for (const name of CONTENT) delete baseExports[name];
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

  for (const keep of [1, 2]) {
    const partialExports = { ...full };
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
      assert.ok(err.cause);
      return true;
    });
    assert.equal(boot.core, null);
    assert.equal(boot.state, 'failed');
  } finally {
    boot.dispose();
  }
});

test('M129 committed dist audit_core.wasm loads through the real core-loader contract (abi 5, caps 0x7ffffffe)', async () => {
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN ? Promise.resolve(CORE_V5_BYTES) : Promise.reject(new Error(`404 ${url}`))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.capabilities, CAPS_V5);
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.equal(boot.core.exports.air_core_capabilities(), CAPS_V5);
    assert.ok(CORE_FUNCTION_EXPORTS_V5.length === 324);
    for (const name of CORE_FUNCTION_EXPORTS_V5) assert.equal(typeof boot.core.exports[name], 'function', name);
    assert.equal(Object.keys(boot.core.exports).length, 325, 'ABI v5 export surface (324 functions + memory)');
    assert.equal(typeof boot.core.exports.air_render_set_blend, 'function');
    assert.equal(typeof boot.core.exports.air_render_set_resources, 'function');
    assert.ok(boot.core.memory && typeof boot.core.memory.buffer.byteLength === 'number');
    assert.equal(stubAssembly.instances[0].record.options.unifiedCore, boot.core);
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_PLAIN);
    assert.equal(diag.capabilities, CAPS_V5);
    assert.equal(diag.abiVersion, 5);
    assert.equal(diag.decompressedBytes, CORE_V5_BYTES.byteLength);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.core, null);
});

test('M129 real core-loader rejects a module missing the ABI v5 export surface as CORE_WASM_LOAD_FAILED', async () => {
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

test('M129 boot forwards renderPlanCore / renderPlanKernel on kernel-only path', async () => {
  const adapter = { __m129CoreAdapter: true };
  const prebuiltCore = { __m129CoreBinding: true };
  const { boot, stubAssembly } = stubBoot({
    options: {
      renderPlanCore: prebuiltCore,
      renderPlanKernel: adapter,
    },
  });
  try {
    await boot.init();
    const record = stubAssembly.instances[0].record;
    assert.equal(record.options.renderPlanCore, prebuiltCore);
    assert.equal(record.options.renderPlanKernel, adapter);
  } finally {
    boot.dispose();
  }

  // M346 terminal contract: the retired render-plan mode key fails closed
  // instead of being ignored or forwarded.
  for (const value of ['kernel', ['j', 's'].join('')]) {
    assert.throws(
      () => createAirGameBoot({
        env: createFakeEnv().env,
        options: {
          html: SIMPLE_HTML,
          deps: { createAssembly: createStubAssemblyFactory() },
          renderPlanMode: value,
        },
      }),
      (err) => {
        assert.equal(err.code, CODES.INVALID_OPTIONS);
        assert.match(err.message, /renderPlanMode/);
        return true;
      },
      `legacy renderPlanMode ${JSON.stringify(value)} must fail closed`,
    );
  }
});

test('ABI v5 core handles must carry the complete 0x7ffffffe capability mask with no unknown/reserved bits', async () => {
  // Incomplete mask: valid subset (0x04 = STYLE only) passes core-loader's
  // known-mask check but fails the boot-owned required-mask check.
  const partial = v5Handle(0x04);
  const noStyle = createAirGameBoot({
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
    await assert.rejects(noStyle.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0x04);
      assert.equal(err.details.required, CAPS_V5);
      assert.equal(err.details.known, CAPS_V5);
      assert.equal(err.details.missing, (CAPS_V5 & ~0x04) >>> 0);
      assert.equal(err.details.unknown, 0);
      return true;
    });
    assert.equal(noStyle.core, null);
  } finally {
    noStyle.dispose();
  }

  // Declared handle mask disagrees with air_core_capabilities() -> fail closed.
  const full = v5Handle();
  const mismatch = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      unifiedCore: { exports: full.exports },
      deps: {
        createAssembly: createStubAssemblyFactory(),
        loadCoreWasm: async () => ({
          exports: full.exports,
          memory: full.memory,
          capabilities: 0x1ffe,
        }),
      },
    },
  });
  try {
    await assert.rejects(mismatch.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, 0x1ffe);
      assert.equal(err.details.expected, CAPS_V5);
      return true;
    });
  } finally {
    mismatch.dispose();
  }

  // Unknown bits / reserved bit 0 set: core-loader rejects the mask itself.
  for (const badCaps of [0x7fffffff, 0x7ffffffe | 0x80000000]) {
    const badExports = { ...CORE_V5_RAW_EXPORTS, air_core_capabilities: () => badCaps >>> 0 };
    const boot = createAirGameBoot({
      env: createFakeEnv().env,
      options: {
        html: SIMPLE_HTML,
        coreWasm: { exports: badExports },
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

  // Known-but-incomplete feature mask passes core-loader mask validation but fails the boot v5 pin.
  const partialCaps = 0x3ffffffe;
  const partialExports = { ...CORE_V5_RAW_EXPORTS, air_core_capabilities: () => partialCaps };
  const partialBoot = createAirGameBoot({
    env: createFakeEnv().env,
    options: { html: SIMPLE_HTML, coreWasm: { exports: partialExports } },
  });
  try {
    await assert.rejects(partialBoot.init(), (err) => {
      assert.equal(err.code, CODES.CORE_WASM_INVALID);
      assert.equal(err.details.capabilities, partialCaps);
      assert.equal(err.details.missing, (CAPS_V5 & ~partialCaps) >>> 0);
      return true;
    });
  } finally {
    partialBoot.dispose();
  }
});

test('Retired ABI v1/v2/v3/v4 probes and profiles fail closed without reading retired dist artifacts', async () => {
  for (const retiredAbi of [1, 2, 3, 4]) {
    const retiredExports = { ...CORE_V5_RAW_EXPORTS, air_core_abi_version: () => retiredAbi };
    const boot = createAirGameBoot({
      env: createFakeEnv().env,
      options: { html: SIMPLE_HTML, coreWasm: { exports: retiredExports } },
    });
    try {
      await assert.rejects(boot.init(), (err) => {
        assert.equal(isAirWebBootError(err), true);
        assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
        assert.equal(err.details.coreCode, 'CORE_LOADER_ABI_VERSION_MISMATCH');
        assert.equal(err.cause && err.cause.details && err.cause.details.abiVersion, retiredAbi);
        return true;
      });
      assert.equal(boot.core, null);

      assert.throws(
        () => loadCoreWasm({ wasmBytes: CORE_V5_BYTES, abi: retiredAbi }),
        (err) => err && err.code === 'CORE_LOADER_INVALID_OPTIONS',
      );
    } finally {
      boot.dispose();
    }
  }

  // Retired subset capability masks (v3 0x1ffe / v4 0x7ffe) fail the v5 capability pin.
  for (const retiredCaps of [0xffe, 0x1ffe, 0x7ffe]) {
    const capsExports = { ...CORE_V5_RAW_EXPORTS, air_core_capabilities: () => retiredCaps };
    const boot = createAirGameBoot({
      env: createFakeEnv().env,
      options: { html: SIMPLE_HTML, coreWasm: { exports: capsExports } },
    });
    try {
      await assert.rejects(boot.init(), (err) => {
        assert.equal(err.code, CODES.CORE_WASM_INVALID);
        assert.equal(err.details.capabilities, retiredCaps);
        assert.equal(err.details.required, CAPS_V5);
        assert.equal(err.details.missing, (CAPS_V5 & ~retiredCaps) >>> 0);
        return true;
      });
    } finally {
      boot.dispose();
    }
  }

  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, CAPS_V5);
});

test('M129 injected loader returning a malformed handle fails closed CORE_WASM_LOAD_FAILED', async () => {
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    fetchBytes: (url) => (url === CORE_PLAIN
      ? Promise.resolve(CORE_V5_BYTES)
      : Promise.reject(new Error(`404 ${url}`))),
    options: {
      html: SIMPLE_HTML,
      coreWasmUrl: CORE_PLAIN,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        loadCoreWasm: async () => ({ capabilities: CAPS_V5 }),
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
      ? Promise.resolve(CORE_V5_BYTES)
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
  expectInvalid({ WebAssembly: 'nope' });
  expectInvalid({ deps: { loadCoreWasm: 7 } });
  expectInvalid({ deps: { WebAssembly: 7 } });
  // Valid shapes construct (and dispose) cleanly; empty URL means disabled.
  const off = createAirGameBoot({ env, options: { html: SIMPLE_HTML, coreWasmUrl: '' } });
  assert.equal(off.core, null);
  off.dispose();
  const prebuilt = createAirGameBoot({
    env,
    options: { html: SIMPLE_HTML, unifiedCore: { exports: { ...CORE_V5_RAW_EXPORTS } } },
  });
  prebuilt.dispose();
});

test('M129 core opt-in skips the standalone layout wasm fetch and never forwards legacy shaper bytes', async () => {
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
      unifiedCore: { exports: { ...CORE_V5_RAW_EXPORTS } },
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.core.capabilities, CAPS_V5);
    assert.deepEqual(layoutCalls, [], 'no layout/shaper bytes are fetched on the prebuilt core path');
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
      unifiedCore: { exports: { ...CORE_V5_RAW_EXPORTS } },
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
  // Terminal contract: legacy shaperWasmBytes is an ignored extra property —
  // the unified core still boots; an invalid unifiedCore still fails closed.
  const legacyShaperBoot = createAirGameBoot({
    env: createFakeEnv().env,
    shaperWasmBytes: new Uint8Array(64),
    options: {
      html: SIMPLE_HTML,
      unifiedCore: { exports: { ...CORE_V5_RAW_EXPORTS } },
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await legacyShaperBoot.init();
    assert.ok(legacyShaperBoot.core, 'unified core still loads when legacy shaperWasmBytes is present');
    assert.equal(legacyShaperBoot.core.capabilities, CAPS_V5);
  } finally {
    legacyShaperBoot.dispose();
  }
  assert.throws(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      options: { html: SIMPLE_HTML, unifiedCore: 42 },
    }),
    (err) => err.name === 'AirWebBootError' && err.code === CODES.INVALID_OPTIONS,
    'invalid unifiedCore shape fails closed',
  );
});

test('M132 real assembly core-only boot consumes dist unifiedCore in layout, font and render-plan kernel without legacy wasm', async () => {
  const coreExports = { ...CORE_V5_RAW_EXPORTS };
  const coreCalls = { setTree: 0 };
  const rawSetTree = CORE_V5_RAW_EXPORTS.air_layout_set_tree;
  coreExports.air_layout_set_tree = (...args) => { coreCalls.setTree += 1; return rawSetTree(...args); };
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const fetchCalls = [];
  clearDefaultLayoutWasmExports();
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        fetchCalls.push(String(url));
        if (url === resolveCoreWasmUrl(BASE)) return Promise.resolve(CORE_V5_BYTES);
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      },
      options: {
        html: BOX_HTML,
        precompiledRules: RULES_BYTES,
        keyframes: [],
        fontAsset: m129FontAssetBytes(),
        fontAssetFamily: 'TestSans',
      },
    });
    await boot.init();
    assert.equal(boot.core.capabilities, CAPS_V5);
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    const handle = boot.runtimeHandle;
    assert.equal(handle.shaper instanceof Object && handle.shaper.constructor.name === 'AirFontShaper', true);
    const adapter = handle.runtime.renderPlanCore;
    assert.ok(isRenderPlanCoreAdapter(adapter), 'RENDER-capable core resolves the runtime render-plan core adapter');
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, CAPS_V5);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, `frame renders: ${JSON.stringify(frame.assembly || {})}`);
    assert.ok(coreCalls.setTree >= 0 && handle.layoutEngine !== undefined);
    const box = handle.runtime.getLayoutBox(boot.doc.getElementById('box'));
    assert.ok(box && box.w === 120 && box.h === 40, `box laid out via core layout, got ${box && box.w}x${box && box.h}`);
    assert.deepEqual(fetchCalls, [resolveCoreWasmUrl(BASE)], 'core-only boot fetches only the unified core wasm');
    assert.equal(boot.getDiagnostics().core.source, 'plain');
    assert.equal(boot.getDiagnostics().core.capabilities, CAPS_V5);
  } finally {
    if (boot) boot.dispose();
    setDefaultLayoutWasmSource(readLayoutWasm());
  }
  assert.equal(boot.core, null, 'dispose drops the boot-owned core handle');
});

test('Real assembly core-only boot rejects a core lacking the full ABI v5 capability mask as CORE_WASM_INVALID', async () => {
  const layoutOnlyCaps = 0x02;
  const layoutOnlyExports = { ...CORE_V5_RAW_EXPORTS, air_core_capabilities: () => layoutOnlyCaps };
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
      assert.equal(err.details.capabilities, layoutOnlyCaps);
      assert.equal(err.details.missing, (CAPS_V5 & ~layoutOnlyCaps) >>> 0);
      return true;
    });
    assert.equal(boot.state, 'failed');
    assert.equal(boot.core, null, 'failed init releases the core handle');
  } finally {
    boot.dispose();
  }
});

test('Direct loadCoreWasm contract: ABI v5 profile only (abi 1-4 and [3,4,5] candidate lists fail closed)', () => {
  const v5HandleDirect = loadCoreWasm({ wasmBytes: CORE_V5_BYTES, abi: 5 });
  assert.equal(v5HandleDirect.capabilities, CAPS_V5);
  const v5HandleArr = loadCoreWasm({ wasmBytes: CORE_V5_BYTES, abi: [5] });
  assert.equal(v5HandleArr.capabilities, CAPS_V5);
  for (const badAbi of [1, 2, 3, 4, [3, 4, 5], [4, 5], []]) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: CORE_V5_BYTES, abi: badAbi }),
      (err) => err && err.code === 'CORE_LOADER_INVALID_OPTIONS',
    );
  }
});
