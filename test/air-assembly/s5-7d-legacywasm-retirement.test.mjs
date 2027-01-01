// S5-7d (M486) + ADR-033 terminal ABI5 core contract:
//
// 1. The browser-adapter / build-game-adapter / sample-runner tools pin the
//    unified core at `crates/audit-core/dist/audit_core.wasm` (ABI v5,
//    required capabilities 0x7ffffffe), and the adapter loads the committed
//    dist artifact while rejecting synthetic non-ABI5 / malformed wasm.
// 2. `createAir1RuntimeAssembly` is kernel-only with no JS engine fallback path:
//    the unified persistent core is the only layout wasm source, legacy
//    standalone wasm option keys on the JS options object are ignored (they
//    never switch the wasm source), the standalone `audit_layout_kernel.wasm`
//    fetch path is gone, and invalid unified cores fail closed with a typed
//    `AirAssemblyError`.
// 3. `createAirGameBoot` rejects `legacyWasm` and `layoutWasmUrl` fail-closed
//    with typed `AIR_WEB_BOOT_INVALID_OPTIONS`; the retired
//    `resolveLayoutKernelUrl*` exports stay importable but throw typed errors.
// 4. The unified core layout path resolves padding-box clip insets from the
//    StyleRecord row with no standalone layout fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/index.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createAirGameBoot,
  resolveLayoutKernelUrl,
  resolveLayoutKernelUrlCandidates,
} from '../../src/air-web-boot/index.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_ABI_VERSION as ADAPTER_CORE_ABI_VERSION,
  CORE_REQUIRED_CAPABILITIES as ADAPTER_CORE_REQUIRED_CAPABILITIES,
  CORE_WASM_REL_PATH as ADAPTER_CORE_WASM_REL_PATH,
  loadAdapterCoreWasm,
  resolveAdapterWasmUrls,
} from '../../tools/browser-adapter/runtime/air-adapter.mjs';
import {
  CORE_WASM_BR_REL_PATH as BUILD_CORE_WASM_BR_REL_PATH,
  CORE_WASM_REL_PATH as BUILD_CORE_WASM_REL_PATH,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import {
  CORE_WASM_BR_PATH as SAMPLE_CORE_WASM_BR_PATH,
  CORE_WASM_PATH as SAMPLE_CORE_WASM_PATH,
  resolveCoreWasmUrl,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  createAir1RuntimeAssembly,
  createFakePlatform,
  createMockGL2,
  NO_DEFAULT_UNIFIED_CORE,
} from './helpers.mjs';
import { createFakeEnv, createStubAssemblyFactory } from '../air-web-boot/helpers.mjs';
import { clearDefaultLayoutWasmExports } from '../../src/air-layout/rust-layout.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const BASE = 'https://games.test/s5-7d/index.html';
const ABI5_CAPS = 0x7ffffffe;

function readDist(rel) {
  const buf = fs.readFileSync(path.join(AUDIT_ROOT, ...rel.split('/')));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function expectAssemblyError(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected AirAssemblyError(${code})`);
  assert.equal(caught.name, 'AirAssemblyError', `expected AirAssemblyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`);
  return caught;
}

function leb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

function wasmString(text) {
  const bytes = Array.from(Buffer.from(text, 'utf8'));
  return [...leb(bytes.length), ...bytes];
}

function wasmSection(id, payload) {
  return [id, ...leb(payload.length), ...payload];
}

function syntheticCoreWasm(abi, caps = ABI5_CAPS) {
  const type = wasmSection(1, [1, 0x60, 0, 1, 0x7f]);
  const funcs = wasmSection(3, [2, 0, 0]);
  const memory = wasmSection(5, [1, 0, 1]);
  const exp = [3];
  const pushExport = (name, kind, index) => { exp.push(...wasmString(name), kind, ...leb(index)); };
  pushExport('memory', 2, 0);
  pushExport('air_core_abi_version', 0, 0);
  pushExport('air_core_capabilities', 0, 1);
  const exportsSection = wasmSection(7, exp);
  const body0 = [0, 0x41, ...leb(abi), 0x0b];
  const body1 = [0, 0x41, ...leb(caps), 0x0b];
  const code = wasmSection(10, [
    2,
    ...leb(body0.length), ...body0,
    ...leb(body1.length), ...body1,
  ]);
  return new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...type, ...funcs, ...memory, ...exportsSection, ...code,
  ]);
}

// ---------------------------------------------------------------------------
// 1. Tools pin dist / ABI 5 / capabilities 0x7ffffffe
// ---------------------------------------------------------------------------

test('S5-7d tools pin the unified core at dist with ABI 5 and capabilities 0x7ffffffe', () => {
  assert.equal(ADAPTER_CORE_WASM_REL_PATH, 'crates/audit-core/dist/audit_core.wasm');
  assert.equal(ADAPTER_CORE_ABI_VERSION, 5);
  assert.equal(ADAPTER_CORE_REQUIRED_CAPABILITIES, 0x7ffffffe);
  assert.equal(BUILD_CORE_WASM_REL_PATH, 'crates/audit-core/dist/audit_core.wasm');
  assert.equal(BUILD_CORE_WASM_BR_REL_PATH, 'crates/audit-core/dist/audit_core.wasm.br');
  assert.equal(SAMPLE_CORE_WASM_PATH, '/crates/audit-core/dist/audit_core.wasm');
  assert.equal(SAMPLE_CORE_WASM_BR_PATH, '/crates/audit-core/dist/audit_core.wasm.br');
  assert.equal(resolveCoreWasmUrl('http://127.0.0.1:8080/game/x/'), 'http://127.0.0.1:8080/crates/audit-core/dist/audit_core.wasm');
  const urls = resolveAdapterWasmUrls('https://example.test/__engine/');
  assert.equal(urls.coreUrl, 'https://example.test/__engine/crates/audit-core/dist/audit_core.wasm');
  assert.equal(urls.coreBrUrl, `${urls.coreUrl}.br`);
});

test('S5-7d adapter loads the committed dist core and rejects non-ABI5 or malformed wasm', async () => {
  const v5 = readDist('crates/audit-core/dist/audit_core.wasm');
  const handle = await loadAdapterCoreWasm(v5);
  assert.equal(handle.exports.air_core_abi_version(), 5);
  assert.equal(handle.capabilities >>> 0, ABI5_CAPS);

  for (const abi of [1, 2, 3, 4, 6]) {
    const bytes = syntheticCoreWasm(abi, ABI5_CAPS);
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
    assert.equal(inst.exports.air_core_abi_version(), abi);
    await assert.rejects(
      () => loadAdapterCoreWasm(bytes),
      (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_CORE_WASM_LOAD_FAILED',
      `synthetic abi ${abi} must be rejected by the adapter loader`,
    );
  }

  await assert.rejects(
    () => loadAdapterCoreWasm(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x02, 0x03])),
    (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_CORE_WASM_LOAD_FAILED',
  );
});

// ---------------------------------------------------------------------------
// 2. Assembly ignores legacy standalone wasm option keys; unified core only
// ---------------------------------------------------------------------------

test('S5-7d assembly ignores legacyWasm / layoutWasmUrl keys and still uses the unified core', () => {
  const coreBytes = readDist('crates/audit-core/dist/audit_core.wasm');
  const core = loadCoreWasm({ wasmBytes: coreBytes, abi: 5 });
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: { width: 300, height: 200, dpr: 1 } });
  const base = {
    platform,
    html: '<div id="box" style="width:40px;height:20px;background:#00ff00"></div>',
    precompiledRules: EMPTY_RULES,
    fontAsset: testFontAsset(),
    unifiedCore: core,
  };
  for (const [label, extra] of [
    ['legacyWasm true', { legacyWasm: true }],
    ['legacyWasm false', { legacyWasm: false }],
    ['legacyWasm non-boolean', { legacyWasm: 'yes' }],
    ['layoutWasmUrl', { layoutWasmUrl: 'https://games.test/layout.wasm' }],
    ['layoutOptions.layoutWasmUrl', { layoutOptions: { layoutWasmUrl: 'https://games.test/layout.wasm' } }],
    ['layoutOptions.legacyWasm', { layoutOptions: { legacyWasm: true } }],
  ]) {
    const handle = createAir1RuntimeAssembly({ ...base, ...extra });
    try {
      const frame = handle.renderFrame(10);
      assert.equal(frame.rendered, true, `${label}: kernel frame renders through the unified core: ${frame.error}`);
      assert.ok(handle.runtime.renderPlanCore, `${label}: render-plan core adapter resolved from the unified core`);
      assert.equal(handle.runtime.renderPlanCore.coreAbiVersion, 5, `${label}: unified core ABI 5 in use`);
      assert.equal(
        platform.__state.fetchCalls.some((url) => String(url).includes('audit_layout_kernel')),
        false,
        `${label}: no standalone layout kernel fetch attempted`,
      );
    } finally {
      closeHandle(handle);
    }
  }

  // Strict fail-closed on the unified core itself: an ABI-4 core binding is
  // still rejected with a typed AirAssemblyError even with the legacy keys set.
  const abi4Core = { exports: { ...core.exports, air_core_abi_version: () => 4 }, memory: core.memory };
  const err = expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...base, unifiedCore: abi4Core, legacyWasm: true, layoutWasmUrl: 'https://games.test/layout.wasm' }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
  );
  assert.match(err.message, /capabilities mask is invalid|ABI/i, 'non-ABI5 unifiedCore fails closed typed');
});

test('S5-7d assembly without unified core fails closed typed at construction and never fetches standalone layout wasm', () => {
  clearDefaultLayoutWasmExports();
  const platform = createFakePlatform({});
  assert.throws(
    () => createAir1RuntimeAssembly({
      ...NO_DEFAULT_UNIFIED_CORE,
      platform,
      html: '<div style="width:10px;height:10px"></div>',
      precompiledRules: EMPTY_RULES,
      styleKernelMode: 'kernel',
      renderPlanMode: 'kernel',
      fontAsset: testFontAsset(),
    }),
    (err) => err && err.name === 'AirAssemblyError' && typeof err.code === 'string',
    'kernel-only assembly without unified core fails closed with typed AirAssemblyError',
  );
  assert.equal(
    platform.__state.fetchCalls.some((url) => String(url).includes('audit_layout_kernel')),
    false,
    'no standalone layout kernel fetch attempted',
  );
});

// ---------------------------------------------------------------------------
// 3. Boot ignores legacyWasm / layoutWasmUrl keys; retired URL resolvers throw
// ---------------------------------------------------------------------------

test('S5-7d boot ignores legacyWasm / layoutWasmUrl keys (unified core only) and invalid unifiedCore fails closed', async () => {
  const env = createFakeEnv().env;
  // Terminal contract: the removed standalone wasm option names are ignored
  // extra properties — construction succeeds and the unified core remains the
  // only wasm source (no standalone layout kernel is ever fetched).
  for (const [label, input] of [
    ['legacyWasm', { env, baseUrl: BASE, options: { html: '<div></div>', legacyWasm: true } }],
    ['input.layoutWasmUrl', { env, baseUrl: BASE, layoutWasmUrl: 'https://games.test/layout.wasm', options: { html: '<div></div>' } }],
    ['options.layoutWasmUrl', { env, baseUrl: BASE, options: { html: '<div></div>', layoutWasmUrl: 'https://games.test/layout.wasm' } }],
    ['layoutOptions.layoutWasmUrl', {
      env,
      baseUrl: BASE,
      options: { html: '<div></div>', layoutOptions: { layoutWasmUrl: 'https://games.test/layout.wasm' } },
    }],
  ]) {
    const boot = createAirGameBoot(input);
    try {
      assert.equal(boot.state, 'created', `${label}: boot constructs despite the legacy key`);
    } finally {
      boot.dispose();
    }
  }

  // Negative fail-closed teeth: an invalid unifiedCore (non-ABI 5) is rejected
  // even when the legacy keys are present.
  const badCore = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<div></div>',
      precompiledRules: EMPTY_RULES,
      keyframes: [],
      legacyWasm: true,
      layoutWasmUrl: 'https://games.test/layout.wasm',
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

test('S5-7d retired resolveLayoutKernelUrl* exports stay importable but throw typed errors', () => {
  for (const [label, fn] of [
    ['resolveLayoutKernelUrl', () => resolveLayoutKernelUrl(BASE)],
    ['resolveLayoutKernelUrlCandidates', () => resolveLayoutKernelUrlCandidates(BASE)],
  ]) {
    assert.throws(
      () => fn(),
      (err) => isAirWebBootError(err) && err.code === CODES.INVALID_OPTIONS && /retired/.test(err.message),
      label,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Unified core path: StyleRecord drives clip insets; boot core loads
// ---------------------------------------------------------------------------

test('S5-7d assembly kernel clip resolves on unified core from StyleRecord v2 row with no standalone layout fetch', async () => {
  const core = loadCoreWasm({ wasmBytes: readDist('crates/audit-core/dist/audit_core.wasm'), abi: 5 });
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: { width: 300, height: 200, dpr: 1 } });
  const html = '<div id="inset" style="width:100px;height:60px;padding:10px;border:5px solid #000000;background:#00ff00;clip-path:inset(2px)"></div>';
  const handle = createAir1RuntimeAssembly({
    platform,
    html,
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'kernel',
    renderPlanMode: 'kernel',
    fontAsset: testFontAsset(),
    unifiedCore: core,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = [];
    const original = handle.renderer.drawPlan;
    handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
      plans.push(input);
      return original.call(handle.renderer, input, packed, ctx);
    };
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolved = handle.styleResolver.resolveTree(handle.root);
    const insetNode = handle.doc.getElementById('inset');
    const row = handle.styleResolver.getStyleRecordV2(insetNode) || (resolved && resolved.stylesV2 && resolved.stylesV2.get(insetNode)) || null;
    assert.ok(row, 'resolved StyleRecord v2 row for #inset');
    assert.equal(Array.from(row).join(','), Array.from(resolved.stylesV2.get(insetNode)).join(','), 'resolveTree row matches getStyleRecordV2');
    const f32At = (r, idx) => new Float32Array(new Uint32Array([r[idx] >>> 0]).buffer)[0];
    assert.ok(row[27] === 1 && f32At(row, 28) === 10 && row[35] === 1 && f32At(row, 36) === 5, 'row carries px padding/border widths');
    const clipTable = (plans[0] && plans[0].clipTable) || (plans[1] && plans[1].clipTable) || null;
    assert.ok(clipTable && clipTable.shapeCount >= 1, 'kernel clip table has clip shapes');
    const clipped = plans[0].items.filter((item) => (item.flags & 128) !== 0 && item.auxHandle >= 0);
    assert.equal(clipped.length, 1, 'element staged with kernel CLIP_PATH flag and clip slot');
    assert.equal(platform.__state.fetchCalls.length, 0, 'no standalone layout fetch');
  } finally {
    closeHandle(handle);
  }
});

test('S5-7d real boot loads the dist unified core and forwards it to the assembly', async () => {
  const coreUrl = 'https://games.test/crates/audit-core/dist/audit_core.wasm';
  const coreBytes = readDist('crates/audit-core/dist/audit_core.wasm');
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === coreUrl) return Promise.resolve(coreBytes);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: '<html><body><div id="box" class="box"></div></body></html>',
        precompiledRules: bakeCssTextsToPrecompiledTable(['.box { width:120px;height:40px;background:#ff0000 }']).bytes,
        keyframes: [],
        fontAsset: testFontAsset(),
        styleKernelMode: 'kernel',
        renderPlanMode: 'kernel',
      },
    });
    await boot.init();
    assert.ok(boot.core, 'default boot loads the dist unified core');
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.equal(boot.core.capabilities >>> 0, ABI5_CAPS);
    assert.deepEqual(calls, [coreUrl], 'only the dist core candidate is fetched');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel')), false);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true);
  } finally {
    if (boot) boot.dispose();
  }
});
