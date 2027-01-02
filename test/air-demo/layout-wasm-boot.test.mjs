// Demo boot against the terminal ABI5 unified core
// (`crates/audit-core/dist/audit_core.wasm`, air_core_abi_version() === 5,
// caps 0x7ffffffe). No standalone per-kernel dist
// (`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`) is fetched on any
// path, and a missing core fails closed (`AIR_WEB_BOOT_CORE_WASM_FETCH_FAILED`)
// with no silent fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import {
  resolveCoreWasmUrl,
  resolveCoreWasmUrlCandidates,
} from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { loadCoreWasmAsync } from '../../src/air-kernel-core/core-loader.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import {
  clearDefaultLayoutWasmExports,
  hasDefaultLayoutWasmSource,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { createFakeEnv, createMockGL2 } from '../air-web-boot/helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

function readDist(rel) {
  const buf = fs.readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

const CORE_WASM = readDist('crates/audit-core/dist/audit_core.wasm');
const BOX_CSS = '.box { position:absolute;left:12px;top:18px;width:140px;height:50px;background:#e63946 }';
const BOX_HTML = '<div id="box" class="box"></div>';
const BOX_RULES = bakeCssTextsToPrecompiledTable([BOX_CSS]).bytes;
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const STANDALONE_MARKERS = ['audit_layout_kernel', 'audit_font_shaper', 'audit-style-kernel', 'audit-render-plan-kernel', 'audit-hit-kernel', 'audit-svg-kernel', 'audit-anim-kernel'];

function assertNoStandaloneRequests(urls, label) {
  for (const m of STANDALONE_MARKERS) {
    assert.equal(urls.some((u) => String(u).includes(m)), false, `${label}: must not fetch standalone kernel dist ${m}: ${urls.join(' , ')}`);
  }
}

test.after(() => {
  setDefaultLayoutWasmSource(null);
  assert.equal(hasDefaultLayoutWasmSource(), false);
});

test('unified core URL candidates prefer origin root over game base directory and point to dist', () => {
  const base = 'http://127.0.0.1:8765/game/brick-breaker/index.html?x=1';
  const list = resolveCoreWasmUrlCandidates(base);
  assert.equal(list[0], 'http://127.0.0.1:8765/crates/audit-core/dist/audit_core.wasm');
  assert.equal(resolveCoreWasmUrl(base), list[0]);
  assert.ok(list.includes('http://127.0.0.1:8765/game/brick-breaker/crates/audit-core/dist/audit_core.wasm'));
  assert.ok(list.every((u) => String(u).includes('crates/audit-core/dist/audit_core.wasm')));

  const custom = resolveCoreWasmUrlCandidates(base, '/custom/audit_core.wasm');
  assert.equal(custom[0], 'http://127.0.0.1:8765/custom/audit_core.wasm');
});

test('createAirGameBoot default unified-core boot fetches dist audit_core.wasm, never standalone kernel dists, runs core layout', async () => {
  clearDefaultLayoutWasmExports();
  const baseUrl = 'http://127.0.0.1:18765/game/sample/';
  const coreUrl = 'http://127.0.0.1:18765/crates/audit-core/dist/audit_core.wasm';
  const calls = [];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (String(url) === coreUrl) return Promise.resolve(CORE_WASM);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: { html: BOX_HTML, precompiledRules: BOX_RULES, keyframes: [] },
    });
    await boot.init();
    assert.ok(boot.core, 'default boot loads the unified core');
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
    assert.equal(boot.core.capabilities >>> 0, 0x7ffffffe);
    assert.deepEqual(calls, [coreUrl], 'only the default dist unified core is fetched');
    assertNoStandaloneRequests(calls, 'default boot');
    const handle = boot.runtimeHandle;
    assert.ok(handle, 'real assembly handle exposed');
    assert.equal(handle.layoutEngine.source, 'wasm');
    assert.equal(handle.shaper instanceof AirFontShaper, true, 'font shaper wraps the core FONT namespace');
    assert.equal(handle.shaper.exports, boot.core.exports, 'font shaper shares the boot core exports');
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'core-backed boot renders a frame');
    const box = handle.runtime.getLayoutBox(boot.doc.getElementById('box'));
    assert.ok(box && box.w === 140 && box.h === 50, `box laid out via core layout, got ${box && box.w}x${box && box.h}`);
    assert.ok(Array.isArray(gl.state.draws) && gl.state.draws.length >= 1);
  } finally {
    if (boot) boot.dispose();
  }
});

test('createAirGameBoot fails closed CORE_WASM_FETCH_FAILED when the core is missing (no standalone fallback)', async () => {
  clearDefaultLayoutWasmExports();
  const baseUrl = 'http://127.0.0.1:18766/game/sample/';
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl,
      fetchBytes: (url) => {
        calls.push(String(url));
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: { html: '<div>hello</div>', precompiledRules: EMPTY_RULES, keyframes: [] },
    });
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      return true;
    });
    assert.equal(boot.state, 'failed');
    assert.equal(boot.core, null);
    assert.equal(boot.runtimeHandle, null);
    assert.deepEqual(calls, [resolveCoreWasmUrl(baseUrl)], 'only the canonical default core URL is requested');
    assertNoStandaloneRequests(calls, 'missing core');
  } finally {
    if (boot) boot.dispose();
  }
});

function createPlatform(overrides = {}) {
  const fetched = [];
  return {
    fetched,
    getScreenCanvas() { return { id: 'air-canvas', width: 400, height: 300, style: {} }; },
    getWebGL2Context() { return createMockGL2({}); },
    getViewport() { return { width: 400, height: 300, dpr: 1 }; },
    now() { return 1; },
    requestFrame() { return 1; },
    cancelFrame() {},
    async loadFont(family) { return { family }; },
    rasterizeGlyph() { return null; },
    async decodeImage() { return null; },
    async fetchBytes(url) {
      fetched.push(String(url));
      throw new Error(`unexpected standalone fetch: ${url}`);
    },
    onInput() { return () => {}; },
    onResize() { return () => {}; },
    createDocumentShim() { return null; },
    ...overrides,
  };
}

test('createAir1RuntimeAssembly with unifiedCore handle renders from the core, fetches no wasm, and disposes cleanly', async () => {
  clearDefaultLayoutWasmExports();
  assert.equal(hasDefaultLayoutWasmSource(), false);
  const coreHandle = await loadCoreWasmAsync({ wasmBytes: CORE_WASM, abi: 5 });
  const platform = createPlatform();
  const rules = bakeCssTextsToPrecompiledTable(['.box2 { position:absolute;left:10px;top:20px;width:120px;height:40px }']).bytes;
  const handle = createAir1RuntimeAssembly({
    platform,
    baseUrl: 'http://127.0.0.1:18767/game/sample/',
    html: '<div id="box" class="box2"></div>',
    unifiedCore: coreHandle,
    precompiledRules: rules,
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  try {
    assert.deepEqual(platform.fetched, [], 'unifiedCore assembly never fetches standalone layout/shaper wasm');
    assert.equal(handle.layoutEngine.source, 'wasm');
    const tree = handle.layoutEngine.layoutTree(handle.root, { viewport: { width: 400, height: 300, dpr: 1 } });
    assert.equal(tree.source, 'wasm');
    assert.ok(tree.nodes.size >= 3, `expected laid-out nodes, got ${tree.nodes.size}`);
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true);
    assert.equal(handle.shaper instanceof AirFontShaper, true, 'font shaper created from unified core exports');
    assert.equal(handle.shaper.exports, coreHandle.exports);
    assert.ok(Array.isArray(handle.flushDirty()));
    assert.equal(typeof handle.renderFrame(32).rendered, 'boolean');
  } finally {
    const d1 = handle.dispose();
    const d2 = handle.dispose();
    assert.equal(d1.disposed, true);
    assert.equal(d2.alreadyDisposed, true);
  }
});
