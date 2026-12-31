/**
 * M533 wx kernel providers: `createWxAirBoot` wires the validated unified core
 * (committed dist-v5 `audit_core.wasm`) into the document query/hit core
 * providers and the module-level SVG core adapter (mirroring air-web-boot
 * boot.mjs), and `dispose` detaches all three only while this boot owns them.
 *
 * Pure Node (L1-static-host-shim): minimal mock wx host + mock WebGL2 + baked
 * FontAsset/APR1 rules + injected committed dist-v5 core exports; no WeChat
 * runtime needed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWxAirBoot } from '../../src/platform/wx/wx-air-boot.mjs';
import { getConfiguredSvgCore } from '../../src/air-svg/index.mjs';
import { QUERY_CORE_ADAPTER_ERROR, QueryCoreAdapterError } from '../../src/air-vnode/query-core-adapter.mjs';
import { createMockGL2, buildTestTtf } from '../air-assembly/helpers.mjs';
import { bakeFontAsset } from '../../tools/font-asset-bake/bake-font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CORE_V5_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const FONT_SHAPER_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

const CORE_V5_BYTES = new Uint8Array(fs.readFileSync(CORE_V5_PATH));
const FONT_SHAPER_BYTES = new Uint8Array(fs.readFileSync(FONT_SHAPER_WASM_PATH));
const TTF_BYTES = buildTestTtf();

const HTML = [
  '<html><head><style>#root{display:block}</style></head><body>',
  '<div id="root" class="wrap item">',
  '  <ul id="list"><li id="a" class="item card">one</li><li id="b" class="card">two</li><li id="c" class="item card">three</li></ul>',
  '  <div id="deep"><span id="deep-span" class="card" data-x="1">deep</span></div>',
  '</div>',
  '</body></html>',
].join('');
const RULES = bakeCssTextsToPrecompiledTable(['#root{display:block}']);
const FONT_ASSET = new Uint8Array((await bakeFontAsset({
  fontBytes: TTF_BYTES,
  wasmBytes: FONT_SHAPER_BYTES,
  codePoints: [65, 86, 0x4e00],
  kernScope: 'all',
})).bytes);

function createMockWx() {
  const gl = createMockGL2({});
  const screenCanvas = {
    width: 390,
    height: 844,
    getContext(type) { return type === 'webgl2' ? gl : null; },
  };
  const wx = {
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    createCanvas: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        font: '',
        textBaseline: '',
        textAlign: '',
        fillStyle: '',
        measureText: () => ({ width: 8, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 8, actualBoundingBoxAscent: 6, actualBoundingBoxDescent: 2 }),
        clearRect() {},
        fillText() {},
        getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      }),
    }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    onTouchStart: () => {},
    onTouchMove: () => {},
    onTouchEnd: () => {},
    onTouchCancel: () => {},
    offTouchStart: () => {},
    offTouchMove: () => {},
    offTouchEnd: () => {},
    offTouchCancel: () => {},
    onWindowResize: () => {},
    offWindowResize: () => {},
  };
  return { wx, gl, screenCanvas };
}

/** Fresh dist-v5 instance per boot (shared memory per instance) + query spies. */
async function instantiateCoreV5WithSpies() {
  const instance = await WebAssembly.instantiate(CORE_V5_BYTES, {});
  const real = instance.instance.exports;
  const counts = { queries: 0, programEnsures: 0, parses: 0 };
  const exportsObj = {};
  for (const key of Object.keys(real)) {
    const value = real[key];
    if (typeof value === 'function') {
      exportsObj[key] = (...args) => {
        if (key === 'air_style_selector_query') counts.queries += 1;
        else if (key === 'air_style_selector_query_program_ensure') counts.programEnsures += 1;
        else if (key === 'air_style_selector_parse') counts.parses += 1;
        return value.apply(real, args);
      };
    } else {
      exportsObj[key] = value;
    }
  }
  return { exports: exportsObj, real, counts };
}

function idsOf(nodes) {
  return [...nodes].map((el) => el.id);
}

test('M533 wx boot: wires document query/hit core providers and the SVG core adapter from the unified core, and dispose clears them', async () => {
  const mock = createMockWx();
  const core = await instantiateCoreV5WithSpies();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.screenCanvas,
    html: HTML,
    precompiledRules: RULES.bytes,
    fontAsset: FONT_ASSET,
    fontAssetFamily: 'TestSans',
    fontFamily: 'TestSans',
    coreExports: core.exports,
    connectInput: false,
  });
  try {
    // Providers are stable zero-arg closures returning the same core handle.
    assert.equal(typeof boot.doc._queryCoreProvider, 'function', 'doc query core provider wired');
    assert.equal(typeof boot.doc._hitCoreProvider, 'function', 'doc hit core provider wired');
    const handleA = boot.doc._queryCoreProvider();
    const handleB = boot.doc._queryCoreProvider();
    assert.ok(handleA && typeof handleA === 'object', 'query provider resolves a core handle');
    assert.strictEqual(handleA, handleB, 'query provider returns the same handle reference every call');
    assert.strictEqual(handleA.exports, core.exports, 'handle wraps the validated core exports');
    assert.strictEqual(boot.doc._hitCoreProvider(), handleA, 'hit provider shares the same core handle');

    // doc.querySelector / querySelectorAll / matches / closest execute the
    // kernel selector query (dist-v5 carries the selector-query surface).
    let before = core.counts.queries;
    const one = boot.doc.querySelector('#a');
    assert.equal(one && one.id, 'a');
    assert.ok(core.counts.queries > before, 'doc.querySelector(#id) called air_style_selector_query');

    before = core.counts.queries;
    const all = boot.doc.querySelectorAll('li.item');
    assert.deepEqual(idsOf(all), ['a', 'c']);
    assert.ok(core.counts.queries > before, 'doc.querySelectorAll called air_style_selector_query');

    before = core.counts.queries;
    assert.equal(boot.doc.getElementById('deep-span').matches('div > span[data-x="1"]'), true);
    assert.ok(core.counts.queries > before, 'el.matches called air_style_selector_query');

    before = core.counts.queries;
    assert.strictEqual(boot.doc.getElementById('a').closest('div.wrap'), boot.doc.getElementById('root'));
    assert.ok(core.counts.queries > before, 'el.closest called air_style_selector_query');

    // configureSvgCore bound the unified core to the SVG adapter (module-level).
    const svgAdapter = getConfiguredSvgCore();
    assert.ok(svgAdapter, 'configureSvgCore installed the module-level SVG adapter');
    assert.equal(svgAdapter.hasQueryKernel, true, 'dist-v5 carries air_svg_query_* so the SVG query kernel is bound');
  } finally {
    boot.dispose();
  }
  assert.equal(boot.doc._queryCoreProvider, null, 'dispose clears the document query core provider');
  assert.equal(boot.doc._hitCoreProvider, null, 'dispose clears the document hit core provider');
  assert.equal(getConfiguredSvgCore(), null, 'dispose clears the module-level SVG core binding when owned');
});

test('M533 wx boot: query provider teardown is ownership-guarded and a rebound provider survives dispose', async () => {
  const mock = createMockWx();
  const core = await instantiateCoreV5WithSpies();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.screenCanvas,
    html: HTML,
    precompiledRules: RULES.bytes,
    fontAsset: FONT_ASSET,
    fontAssetFamily: 'TestSans',
    fontFamily: 'TestSans',
    coreExports: core.exports,
    connectInput: false,
  });
  // Another owner rebinds the document provider before this boot disposes.
  const foreign = () => null;
  boot.doc.setQueryCoreProvider(foreign);
  boot.dispose();
  assert.strictEqual(boot.doc._queryCoreProvider, foreign, 'dispose must not clear a provider this boot no longer owns');
  boot.doc.setQueryCoreProvider(null);
});

test('M533 wx boot: core missing selector-query exports fails closed at boot validation (no silent provider wiring)', async () => {
  const mock = createMockWx();
  const instance = await WebAssembly.instantiate(CORE_V5_BYTES, {});
  const real = instance.instance.exports;
  const stripped = {};
  for (const key of Object.keys(real)) {
    if (key.startsWith('air_style_selector_query')) continue;
    stripped[key] = real[key];
  }
  await assert.rejects(
    () => createWxAirBoot({
      wx: mock.wx,
      screenCanvas: mock.screenCanvas,
      html: HTML,
      precompiledRules: RULES.bytes,
      fontAsset: FONT_ASSET,
      fontAssetFamily: 'TestSans',
      fontFamily: 'TestSans',
      coreExports: stripped,
      connectInput: false,
    }),
    (err) => err && err.code === 'WX_AIR_BOOT_CORE_WASM_FAILED',
    'strict audit-core export validation rejects a core missing selector-query exports before provider wiring',
  );
  assert.equal(getConfiguredSvgCore(), null, 'failed boot leaves no SVG core binding');
});

test('M533 wx boot: partial selector-query surface fails closed at boot validation and leaves no provider behind', async () => {
  const mock = createMockWx();
  const instance = await WebAssembly.instantiate(CORE_V5_BYTES, {});
  const real = instance.instance.exports;
  const partial = {};
  for (const key of Object.keys(real)) {
    if (key === 'air_style_selector_query_result_ptr') continue;
    partial[key] = real[key];
  }
  await assert.rejects(
    () => createWxAirBoot({
      wx: mock.wx,
      screenCanvas: mock.screenCanvas,
      html: HTML,
      precompiledRules: RULES.bytes,
      fontAsset: FONT_ASSET,
      fontAssetFamily: 'TestSans',
      fontFamily: 'TestSans',
      coreExports: partial,
      connectInput: false,
    }),
    (err) => err && err.code === 'WX_AIR_BOOT_CORE_WASM_FAILED',
  );
  assert.equal(getConfiguredSvgCore(), null, 'failed boot leaves no SVG core binding');
  // Document-level partial-surface fail-closed behavior is covered by
  // test/air-vnode/m533-query-kernel-first.test.mjs (QueryCoreAdapterError
  // INVALID_EXPORTS when the adapter is bound to a partial surface).
  assert.equal(typeof QueryCoreAdapterError, 'function');
});
