import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  resolveLayoutKernelUrl,
  resolveLayoutKernelUrlCandidates,
} from '../../src/air-web-boot/boot.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  clearDefaultLayoutWasmExports,
  hasDefaultLayoutWasmSource,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';

const SHAPER_WASM = new Uint8Array(fs.readFileSync(new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url)));
const LAYOUT_WASM = new Uint8Array(fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)));

function createMockGl2() {
  const gl = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'createShader' || prop === 'createProgram' || prop === 'createBuffer' || prop === 'createTexture' || prop === 'createFramebuffer' || prop === 'createVertexArray' || prop === 'createRenderbuffer') return () => ({});
      if (prop === 'getShaderParameter' || prop === 'getProgramParameter') return () => true;
      if (prop === 'getShaderInfoLog' || prop === 'getProgramInfoLog') return () => '';
      if (prop === 'getParameter') return (pname) => (pname === 0x8B8B ? 32 : 4096);
      if (prop === 'getUniformLocation' || prop === 'getAttribLocation') return () => ({});
      if (prop === 'getExtension') return () => null;
      return () => {};
    },
  });
  return gl;
}

function createPlatform(overrides = {}) {
  const fetched = [];
  return {
    fetched,
    getScreenCanvas() { return { id: 'air-canvas', width: 400, height: 300, style: {} }; },
    getWebGL2Context() { return createMockGl2(); },
    getViewport() { return { width: 400, height: 300, dpr: 1 }; },
    now() { return 1; },
    requestFrame() { return 1; },
    cancelFrame() {},
    async loadFont(family) { return { family }; },
    rasterizeGlyph() { return null; },
    async decodeImage() { return null; },
    async fetchBytes(url) {
      fetched.push(url);
      if (url.includes('missing.wasm')) throw new Error(`404 for ${url}`);
      return LAYOUT_WASM.slice();
    },
    onInput() { return () => {}; },
    onResize() { return () => {}; },
    createDocumentShim() { return null; },
    ...overrides,
  };
}

test.after(() => {
  setDefaultLayoutWasmSource(LAYOUT_WASM);
  assert.equal(hasDefaultLayoutWasmSource(), true);
});

test('layout kernel URL candidates prefer origin root over game base directory', () => {
  const base = 'http://127.0.0.1:8765/game/brick-breaker/index.html?x=1';
  const list = resolveLayoutKernelUrlCandidates(base);
  assert.equal(list[0], 'http://127.0.0.1:8765/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
  assert.equal(resolveLayoutKernelUrl(base), list[0]);
  assert.ok(list.includes('http://127.0.0.1:8765/game/brick-breaker/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm'));

  const custom = resolveLayoutKernelUrlCandidates(base, '/custom/layout.wasm');
  assert.equal(custom[0], 'http://127.0.0.1:8765/custom/layout.wasm');
});

test('createAirGameBoot fetches layout wasm from origin root via env.fetch Response and runs rust-layout', async () => {
  const baseUrl = 'http://127.0.0.1:18765/game/sample/';
  const requested = [];
  const html = '<div id="box" style="position:absolute;left:12px;top:18px;width:140px;height:50px;background:#e63946"></div>';
  const platform = createPlatform();
  const host = {
    ...platform,
    fetchBytes: async (url) => {
      requested.push(String(url));
      if (String(url).endsWith('audit_layout_kernel.wasm')) return LAYOUT_WASM.slice();
      throw new Error(`unexpected fetchBytes: ${url}`);
    },
  };
  const env = {
    document: { nodeType: 9 },
    window: {},
    performance: { now: () => 1 },
    location: { href: `${baseUrl}index.html` },
    fetch: host.fetchBytes,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  const boot = createAirGameBoot({
    env,
    host,
    baseUrl,
    html,
    shaperWasmBytes: SHAPER_WASM,
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  try {
    await boot.init();
    assert.equal(requested[0], 'http://127.0.0.1:18765/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
    assert.ok(!requested.some((u) => u.startsWith(`${baseUrl}crates/`)));
    const engine = boot.runtimeHandle.layoutEngine;
    assert.equal(engine.source, 'wasm');
    const resolver = boot.runtimeHandle.styleResolver;
    const vp = { width: 400, height: 300, dpr: 1 };
    const tree = engine.layoutTree(boot.runtimeHandle.root, {
      viewport: vp,
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: vp }),
    });
    assert.equal(tree.source, 'wasm');
    const map = tree.nodes;
    assert.ok(map.size >= 3);
    const box = Array.from(map.values()).find((b) => b.x === 12 && b.y === 18);
    assert.ok(box, `expected positioned box at (12, 18), got ${JSON.stringify(Array.from(map.values()))}`);
    assert.equal(box.w, 140);
    assert.equal(box.h, 50);
  } finally {
    boot.dispose();
  }
});

test('createAirGameBoot fails closed when explicit layoutWasmUrl cannot be fetched', async () => {
  const baseUrl = 'http://127.0.0.1:18766/game/sample/';
  const html = '<div>hello</div>';
  const host = createPlatform({
    async fetchBytes() { throw new Error('404 missing.wasm'); },
  });
  const env = {
    document: { nodeType: 9 },
    performance: { now: () => 1 },
    fetch: host.fetchBytes,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  const boot = createAirGameBoot({
    env,
    host,
    baseUrl,
    html,
    shaperWasmBytes: SHAPER_WASM,
    layoutWasmUrl: `${baseUrl}missing.wasm`,
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  await assert.rejects(() => boot.init(), (err) => err && err.code === 'AIR_WEB_BOOT_LAYOUT_WASM_FETCH_FAILED');
  boot.dispose();
});

test('createAir1RuntimeAssembly auto-loads layout wasm, holds frames until ready, and disposes loaded engine cleanly', async () => {
  clearDefaultLayoutWasmExports();
  assert.equal(hasDefaultLayoutWasmSource(), false);
  const platform = createPlatform();
  const handle = createAir1RuntimeAssembly({
    platform,
    baseUrl: 'http://127.0.0.1:18767/game/sample/',
    html: '<div style="position:absolute;left:10px;top:20px;width:120px;height:40px"></div>',
    shaperWasmBytes: SHAPER_WASM,
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  try {
    const pendingFrame = handle.renderFrame(1);
    assert.deepEqual(pendingFrame, { rendered: false, reason: 'layout-wasm-pending', pending: true });
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.layoutWasm.ok, true);
    assert.equal(ready.layoutWasm.url, 'http://127.0.0.1:18767/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
    assert.deepEqual(platform.fetched, ['http://127.0.0.1:18767/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm']);
    assert.equal(handle.layoutEngine.source, 'wasm');
    const tree = handle.layoutEngine.layoutTree(handle.root, { viewport: { width: 400, height: 300, dpr: 1 } });
    assert.ok(tree.nodes.size >= 4);
    handle.flushDirty();
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true);
  } finally {
    const d1 = handle.dispose();
    const d2 = handle.dispose();
    assert.equal(d1.disposed, true);
    assert.equal(d2.alreadyDisposed, true);
  }
});

test('createAir1RuntimeAssembly honors explicit layoutWasmUrl and fails closed on bad layout wasm', async () => {
  clearDefaultLayoutWasmExports();
  const okPlatform = createPlatform();
  const okHandle = createAir1RuntimeAssembly({
    platform: okPlatform,
    baseUrl: 'http://127.0.0.1:18768/game/sample/',
    layoutWasmUrl: 'http://127.0.0.1:18768/wasm/custom-layout.wasm',
    html: '<div style="width:50px;height:20px"></div>',
    shaperWasmBytes: SHAPER_WASM,
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  try {
    const ready = await okHandle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(okPlatform.fetched, ['http://127.0.0.1:18768/wasm/custom-layout.wasm']);
  } finally {
    okHandle.dispose();
  }

  const badPlatform = createPlatform({
    async fetchBytes(url) { badPlatform.fetched.push(url); return new Uint8Array([1, 2, 3, 4]); },
  });
  const badHandle = createAir1RuntimeAssembly({
    platform: badPlatform,
    baseUrl: 'http://127.0.0.1:18769/game/sample/',
    layoutWasmUrl: 'http://127.0.0.1:18769/bad.wasm',
    html: '<div style="width:50px;height:20px"></div>',
    shaperWasmBytes: SHAPER_WASM,
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  try {
    const ready = await badHandle.ready;
    assert.equal(ready.ok, false);
    assert.equal(ready.layoutWasm.error.code, 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED');
  } finally {
    badHandle.dispose();
  }
});
