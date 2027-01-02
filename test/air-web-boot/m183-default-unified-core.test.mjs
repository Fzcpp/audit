// Unified `crates/audit-core/dist/audit_core.wasm` (+ `.wasm.br`, ABI 5,
// capabilities 0x7ffffffe) is the default web boot/assembly core source.
// The real AIR1 assembly resolves the default core candidates on the kernel-only
// path, fails closed on fetch/load failures, forwards the core to layout/style/
// font/render consumers, and never fetches standalone layout/shaper wasm.
// Pure Node with mocked fetch/GL; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import {
  resolveCoreWasmUrl,
} from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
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
  readFontShaperWasm,
  readLayoutWasm,
} from './helpers.mjs';

const BASE = 'https://games.test/m183/index.html';
const CORE_URL = resolveCoreWasmUrl(BASE);
const CORE_BR_URL = `${CORE_URL}.br`;
const SIMPLE_HTML = '<html><body><p>m183</p></body></html>';
const BOX_HTML = '<html><body><div id="box" style="width:120px;height:40px;font-family:TestSans;font-size:20px;background:#ff0000">A</div></body></html>';
const RULES_BYTES = await bakeCssTextsToPrecompiled([
  '#box { width: 120px; height: 40px; font-family: TestSans; font-size: 20px; background: #ff0000; }',
]);

function m183FontAssetBytes() {
  return encodeFontAsset({
    unitsPerEm: 1000, fontSizePx: 1000, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40,
    xHeightUnits: 500, faceIndex: 0, fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41], advancesUnits: [250, 620], kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function readDist(rel) {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

const CORE_BYTES = readDist('crates/audit-core/dist/audit_core.wasm');
const CORE_BR_BYTES = readDist('crates/audit-core/dist/audit_core.wasm.br');

function restoreDefaultLayoutWasm() {
  setDefaultLayoutWasmSource(readLayoutWasm());
}

test('M183 default real-assembly boot fetches ABI v5 dist core and wires layout/font/render consumers', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === CORE_URL) return Promise.resolve(CORE_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: BOX_HTML,
        precompiledRules: RULES_BYTES,
        keyframes: [],
        fontAsset: m183FontAssetBytes(),
        fontAssetFamily: 'TestSans',
      },
    });
    await boot.init();
    assert.ok(boot.core, 'default boot loads the unified core');
    assert.equal(boot.unifiedCore, boot.core, 'unifiedCore aliases core');
    assert.equal(boot.core.capabilities, 0x7ffffffe);
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.deepEqual(calls, [CORE_URL], 'only the default core candidate is fetched (no standalone layout/shaper wasm)');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel') || url.includes('audit_font_shaper')), false);
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.abiVersion, 5);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_URL);
    assert.equal(diag.capabilities, 0x7ffffffe);
    const handle = boot.runtimeHandle;
    assert.ok(handle, 'real assembly handle exposed');
    assert.equal(handle.shaper instanceof AirFontShaper, true, 'font engine wraps the core FONT namespace');
    assert.equal(handle.shaper.exports.fs_parse_face, boot.core.exports.fs_parse_face);
    assert.equal(handle.shaper.memory, boot.core.memory, 'font shaper shares the boot core memory');
    const adapter = handle.runtime.renderPlanCore;
    assert.ok(isRenderPlanCoreAdapter(adapter), 'RENDER-capable default core resolves a render-plan core adapter');
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, 0x7ffffffe);
    assert.equal(handle.runtime.renderPlanKernel, adapter);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, `default core boot renders a frame: ${JSON.stringify(frame.assembly || {})}`);
    assert.ok(gl.state.draws.length >= 1);
    const box = handle.runtime.getLayoutBox(boot.doc.getElementById('box'));
    assert.ok(box && box.w === 120 && box.h === 40, `box laid out via core layout, got ${box && box.w}x${box && box.h}`);
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 default boot fails closed on plain 404 without fetching .wasm.br; explicit brotli format loads .wasm.br', async () => {
  clearDefaultLayoutWasmExports();
  const failCalls = [];
  let failBoot;
  try {
    failBoot = createAirGameBoot({
      env: createFakeEnv({ gl: createMockGL2({}) }).env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        failCalls.push(String(url));
        if (url === CORE_BR_URL) return Promise.resolve(CORE_BR_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: BOX_HTML,
        precompiledRules: RULES_BYTES,
        keyframes: [],
        fontAsset: m183FontAssetBytes(),
        fontAssetFamily: 'TestSans',
        decompressBrotli: (bytes) => new Uint8Array(brotliDecompressSync(Buffer.from(bytes))),
      },
    });
    await assert.rejects(failBoot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      assert.ok(err.cause, 'plain fetch failure cause is preserved');
      assert.equal(err.cause.code, CODES.WASM_FETCH_FAILED);
      assert.match(err.cause.message, /404/);
      return true;
    });
    assert.deepEqual(failCalls, [CORE_URL], 'only the plain canonical URL is requested; .wasm.br is never fetched');
    assert.equal(failBoot.state, 'failed');
    assert.equal(failBoot.core, null);
  } finally {
    if (failBoot) failBoot.dispose();
    restoreDefaultLayoutWasm();
  }

  clearDefaultLayoutWasmExports();
  const calls = [];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === CORE_BR_URL) return Promise.resolve(CORE_BR_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: BOX_HTML,
        precompiledRules: RULES_BYTES,
        keyframes: [],
        fontAsset: m183FontAssetBytes(),
        fontAssetFamily: 'TestSans',
        wasmBr: true,
        decompressBrotli: (bytes) => new Uint8Array(brotliDecompressSync(Buffer.from(bytes))),
      },
    });
    await boot.init();
    assert.equal(boot.core.capabilities, 0x7ffffffe);
    assert.deepEqual(calls, [CORE_BR_URL], 'explicit wasmBr format fetches only the .wasm.br URL');
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'br');
    assert.equal(diag.url, CORE_BR_URL);
    assert.equal(diag.abiVersion, 5);
    assert.equal(diag.compressedBytes, CORE_BR_BYTES.byteLength);
    assert.equal(diag.decompressedBytes, CORE_BYTES.byteLength);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'brotli-loaded core renders a frame');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 default boot fails closed CORE_WASM_FETCH_FAILED when no core candidate resolves (no standalone fallback)', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: { html: SIMPLE_HTML, precompiledRules: RULES_BYTES, keyframes: [] },
    });
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      return true;
    });
    assert.equal(boot.state, 'failed');
    assert.equal(boot.core, null);
    assert.equal(boot.runtimeHandle, null);
    assert.deepEqual(calls, [CORE_URL], 'only the canonical default core URL is requested');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel')), false, 'no standalone layout kernel fetch on the default path');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 explicit layout bytes + prebuilt unifiedCore forward both to assembly without fetching core', async () => {
  const calls = [];
  const layoutBytes = readLayoutWasm();
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: BASE,
    layoutWasmBytes: layoutBytes,
    fetchBytes: (url) => {
      calls.push(String(url));
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    },
    options: {
      html: SIMPLE_HTML,
      precompiledRules: RULES_BYTES,
      keyframes: [],
      unifiedCore: { exports: CORE_INSTANCE_EXPORTS(), memory: undefined },
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.ok(boot.core, 'explicit unifiedCore handle loads through core-loader');
    assert.equal(boot.core.capabilities, 0x7ffffffe);
    assert.deepEqual(calls, [], 'no core or standalone layout wasm is fetched');
    const record = stubAssembly.instances[0].record;
    assert.equal(record.options.unifiedCore, boot.core);
    assert.equal(record.options.layoutWasmBytes, layoutBytes, 'explicit layout bytes forward verbatim');
    assert.equal('renderPlanMode' in record.options, false, 'legacy render-plan mode key is never forwarded by boot');
  } finally {
    boot.dispose();
  }
});

function CORE_INSTANCE_EXPORTS() {
  return new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES)).exports;
}

test('M183/M226 legacy wasm option keys are ignored extra properties (unified core only) and invalid unifiedCore fails closed', async () => {
  const env = createFakeEnv().env;
  // Terminal contract: the removed standalone wasm option names are ignored
  // extra properties — construction succeeds and the unified core remains the
  // only wasm source (nothing standalone is fetched).
  for (const [label, input] of [
    ['legacyWasm true', { env, baseUrl: BASE, options: { html: SIMPLE_HTML, legacyWasm: true } }],
    ['legacyWasm non-boolean', { env, baseUrl: BASE, options: { html: SIMPLE_HTML, legacyWasm: 'yes' } }],
    ['legacyWasm + core form', { env, baseUrl: BASE, options: { html: SIMPLE_HTML, legacyWasm: true, coreWasmUrl: CORE_URL } }],
    ['layoutWasmUrl', { env, baseUrl: BASE, options: { html: SIMPLE_HTML, layoutWasmUrl: 'https://games.test/layout.wasm' } }],
    ['shaperWasmBytes', { env, baseUrl: BASE, shaperWasmBytes: readFontShaperWasm(), options: { html: SIMPLE_HTML } }],
  ]) {
    const boot = createAirGameBoot(input);
    try {
      assert.equal(boot.state, 'created', `${label}: boot constructs despite the legacy key`);
    } finally {
      boot.dispose();
    }
  }
  // Legacy shaper option (a still-rejected legacy font option) keeps failing closed.
  assert.throws(
    () => createAirGameBoot({ env, baseUrl: BASE, options: { html: SIMPLE_HTML, shaper: {} } }),
    (err) => isAirWebBootError(err) && err.code === CODES.INVALID_OPTIONS,
    'legacy shaper option still fails closed',
  );
  // Negative fail-closed teeth: an invalid unifiedCore (non-ABI 5) is rejected.
  const badCore = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: SIMPLE_HTML,
      precompiledRules: RULES_BYTES,
      keyframes: [],
      unifiedCore: { exports: { air_core_abi_version: () => 2, air_core_capabilities: () => 0x7ffffffe } },
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await assert.rejects(badCore.init(), (err) => {
      assert.equal(isAirWebBootError(err), true, 'typed AirWebBootError');
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, 'non-ABI 5 unifiedCore fails closed');
      assert.equal(badCore.core, null);
      return true;
    });
  } finally {
    badCore.dispose();
  }
});

test('M183 explicit layout bytes without FontAsset metrics fail closed with SHAPER_REQUIRED (no default core fetch)', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        return Promise.reject(new Error(`404 ${url}`));
      },
      layoutWasmBytes: readLayoutWasm(),
      options: { html: SIMPLE_HTML, precompiledRules: RULES_BYTES, keyframes: [] },
    });
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.SHAPER_REQUIRED);
      return true;
    });
    assert.deepEqual(calls, [], 'no core fetch and no standalone layout kernel fetch');
    assert.equal(boot.state, 'failed');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});
