// S5-7d (M486): legacy standalone-wasm retirement and tools dist-v5 pin.
//
// 1. The browser-adapter / build-game-adapter / sample-runner tools pin the
//    unified core at `crates/audit-core/dist-v5/audit_core.wasm` (ABI v5,
//    required capabilities 0x3fffffe), and the adapter loads the committed
//    dist-v5 artifact while rejecting the retired dist-v3 one.
// 2. `createAir1RuntimeAssembly` rejects the legacy `legacyWasm` opt-in and
//    the standalone `layoutWasmUrl` (top-level or layoutOptions) fail-closed
//    with typed `AIR_ASSEMBLY_INVALID_OPTIONS`, never fetches the standalone
//    `audit_layout_kernel.wasm`, and fails closed `AIR_ASSEMBLY_LAYOUT_WASM_FAILED`
//    when no unified-core layout source is supplied.
// 3. `createAirGameBoot` rejects `legacyWasm` and `layoutWasmUrl` fail-closed
//    with typed `AIR_WEB_BOOT_INVALID_OPTIONS`; the retired
//    `resolveLayoutKernelUrl*` exports stay importable but throw typed errors.
// 4. The unified core layout path still resolves padding-box clip insets from
//    the StyleRecord v2 row (the last v1 readStyle call is gone).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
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
  readLayoutWasm,
} from './helpers.mjs';
import { createFakeEnv } from '../air-web-boot/helpers.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const EMPTY_RULES = { version: 1, rules: [] };
const BASE = 'https://games.test/s5-7d/index.html';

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

// ---------------------------------------------------------------------------
// 1. Tools pin dist-v5 / ABI 5 / capabilities 0x3fffffe
// ---------------------------------------------------------------------------

test('S5-7d tools pin the unified core at dist-v5 with ABI 5 and capabilities 0x3fffffe', () => {
  assert.equal(ADAPTER_CORE_WASM_REL_PATH, 'crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(ADAPTER_CORE_ABI_VERSION, 5);
  assert.equal(ADAPTER_CORE_REQUIRED_CAPABILITIES, 0x3fffffe);
  assert.equal(BUILD_CORE_WASM_REL_PATH, 'crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(BUILD_CORE_WASM_BR_REL_PATH, 'crates/audit-core/dist-v5/audit_core.wasm.br');
  assert.equal(SAMPLE_CORE_WASM_PATH, '/crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(SAMPLE_CORE_WASM_BR_PATH, '/crates/audit-core/dist-v5/audit_core.wasm.br');
  assert.equal(resolveCoreWasmUrl('http://127.0.0.1:8080/game/x/'), 'http://127.0.0.1:8080/crates/audit-core/dist-v5/audit_core.wasm');
  const urls = resolveAdapterWasmUrls('https://example.test/__engine/');
  assert.equal(urls.coreUrl, 'https://example.test/__engine/crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(urls.coreBrUrl, `${urls.coreUrl}.br`);
});

test('S5-7d adapter loads the committed dist-v5 core and rejects the retired dist-v3 artifact', async () => {
  const v5 = readDist('crates/audit-core/dist-v5/audit_core.wasm');
  const handle = await loadAdapterCoreWasm(v5);
  assert.equal(handle.exports.air_core_abi_version(), 5);
  assert.equal(handle.capabilities >>> 0, 0x3fffffe);

  const v3 = readDist('crates/audit-core/dist-v3/audit_core.wasm');
  await assert.rejects(
    () => loadAdapterCoreWasm(v3),
    (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_CORE_WASM_LOAD_FAILED',
  );
});

// ---------------------------------------------------------------------------
// 2. Assembly rejects legacyWasm / standalone layout wasm paths typed
// ---------------------------------------------------------------------------

test('S5-7d assembly rejects legacyWasm and layoutWasmUrl fail-closed at construction', () => {
  const platform = createFakePlatform({});
  const base = {
    platform,
    html: '<div></div>',
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'js',
    renderPlanMode: 'kernel',
  };
  for (const [label, extra] of [
    ['legacyWasm true', { legacyWasm: true }],
    ['legacyWasm false', { legacyWasm: false }],
    ['legacyWasm non-boolean', { legacyWasm: 'yes' }],
    ['layoutWasmUrl', { layoutWasmUrl: 'https://games.test/layout.wasm' }],
    ['layoutOptions.layoutWasmUrl', { layoutOptions: { layoutWasmUrl: 'https://games.test/layout.wasm' } }],
    ['layoutOptions.legacyWasm', { layoutOptions: { legacyWasm: true } }],
  ]) {
    const err = expectAssemblyError(
      () => createAir1RuntimeAssembly({ ...base, ...extra }),
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    );
    assert.match(err.message, /retired/, label);
    assert.match(err.message, /audit_core\.wasm/, label);
  }
});

test('S5-7d assembly fails closed LAYOUT_WASM_FAILED with no layout source and never fetches standalone layout wasm', async () => {
  clearDefaultLayoutWasmExports();
  const platform = createFakePlatform({});
  const handle = createAir1RuntimeAssembly({
    platform,
    html: '<div style="width:10px;height:10px"></div>',
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'js',
    renderPlanMode: 'kernel',
    fontAsset: testFontAsset(),
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, false);
    assert.equal(ready.layoutWasm && ready.layoutWasm.ok, false);
    assert.equal(ready.layoutWasm && ready.layoutWasm.error && ready.layoutWasm.error.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, false);
    assert.equal(frame.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
    assert.equal(
      platform.__state.fetchCalls.some((url) => String(url).includes('audit_layout_kernel')),
      false,
      'no standalone layout kernel fetch on the retired path',
    );
  } finally {
    closeHandle(handle);
    setDefaultLayoutWasmSource(readLayoutWasm());
  }
});

// ---------------------------------------------------------------------------
// 3. Boot rejects legacyWasm / layoutWasmUrl; retired URL resolvers throw
// ---------------------------------------------------------------------------

test('S5-7d boot rejects legacyWasm and layoutWasmUrl fail-closed with typed errors', () => {
  const env = createFakeEnv().env;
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
    assert.throws(
      () => createAirGameBoot(input),
      (err) => isAirWebBootError(err) && err.code === CODES.INVALID_OPTIONS,
      label,
    );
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
// 4. Unified core path: v2 row drives clip reference insets; boot core loads
// ---------------------------------------------------------------------------

test('S5-7d assembly kernel clip resolves on unified core from StyleRecord v2 row with no standalone layout fetch', async () => {
  const core = loadCoreWasm({ wasmBytes: readDist('crates/audit-core/dist-v5/audit_core.wasm'), abi: 5 });
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: { width: 300, height: 200, dpr: 1 } });
  const doc = buildDocumentFromHtml('<div id="inset" style="width:100px;height:60px;padding:10px;border:5px solid #000000;background:#00ff00;clip-path:inset(2px)"></div>');
  const handle = createAir1RuntimeAssembly({
    platform,
    doc,
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'js',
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
    const resolved = handle.styleResolver.resolveTree(doc);
    const rows = resolved && resolved.stylesV2
      ? (resolved.stylesV2 instanceof Map ? Array.from(resolved.stylesV2.values()) : Array.from(resolved.stylesV2))
      : [];
    const f32At = (row, idx) => new Float32Array(new Uint32Array([row[idx] >>> 0]).buffer)[0];
    assert.ok(rows.some((row) => row[27] === 1 && f32At(row, 28) === 10 && row[35] === 1 && f32At(row, 36) === 5), 'v2 row carries px padding/border widths');
    const clipTable = plans[0].clipTable || (plans[1] && plans[1].clipTable) || null;
    assert.ok(clipTable && clipTable.shapeCount >= 1, 'kernel clip table has clip shapes');
    const clipped = plans[0].items.filter((item) => (item.flags & 128) !== 0 && item.auxHandle >= 0);
    assert.equal(clipped.length, 1, 'element staged with kernel CLIP_PATH flag and clip slot');
    assert.equal(platform.__state.fetchCalls.length, 0, 'no standalone layout fetch');
  } finally {
    closeHandle(handle);
  }
});

test('S5-7d real boot loads the dist-v5 unified core and forwards it to the assembly', async () => {
  const coreUrl = 'https://games.test/crates/audit-core/dist-v5/audit_core.wasm';
  const coreBytes = readDist('crates/audit-core/dist-v5/audit_core.wasm');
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
        html: '<html><body><div id="box" style="width:120px;height:40px;background:#ff0000"></div></body></html>',
        precompiledRules: EMPTY_RULES,
        keyframes: [],
        fontAsset: testFontAsset(),
        styleKernelMode: 'js',
        renderPlanMode: 'kernel',
      },
    });
    await boot.init();
    assert.ok(boot.core, 'default boot loads the dist-v5 unified core');
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.equal(boot.core.capabilities >>> 0, 0x3fffffe);
    assert.deepEqual(calls, [coreUrl], 'only the dist-v5 core candidate is fetched');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel')), false);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true);
  } finally {
    if (boot) boot.dispose();
  }
});
