import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  emitResize,
  drainFrames,
  decodeDrawInstances,
  decodeNewInstances,
  colorMatches,
  assertClose,
} from './helpers.mjs';

const CORE_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
let coreModuleCache = null;
function kernelCoreBinding() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V5_URL));
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const DEFAULT_FONT_ASSET_CACHE = new Map();
function collectCodePoints(sources) {
  const seen = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else if (typeof source === 'string') {
      addString(source);
    } else if (source && typeof source === 'object') {
      try {
        addString(JSON.stringify(source));
      } catch {
        // ignore unserializable documents
      }
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function defaultTestFontAssetFor(sources) {
  const codePoints = collectCodePoints(sources);
  if (codePoints.length === 0) return null;
  const key = codePoints.join(',');
  let bytes = DEFAULT_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    DEFAULT_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

function collectInlineStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const source = String(html);
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[1]);
  return out;
}

function shouldInjectDefaultTestFontAsset(options) {
  const hasFontSource = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null)
    || (options.fontBytes !== undefined && options.fontBytes !== null)
    || (options.fontFaces !== undefined && options.fontFaces !== null)
    || (options.fontFamilies !== undefined && options.fontFamilies !== null)
    || (options.metricsProvider !== undefined && options.metricsProvider !== null);
  const shaperBytes = options.shaperWasmBytes;
  const hasShaperBytes = shaperBytes !== undefined && shaperBytes !== null
    && (shaperBytes.byteLength === undefined || shaperBytes.byteLength > 0);
  const hasShaperSource = hasShaperBytes
    || (options.shaper !== undefined && options.shaper !== null)
    || (options.shaperExports !== undefined && options.shaperExports !== null);
  return !hasFontSource && hasShaperSource;
}

function createAir1RuntimeAssembly(options = {}) {
  const html = typeof options.html === 'string' ? options.html : '';
  const injected = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const texts = [...collectInlineStyleTexts(html), ...injected];
  const baked = bakeCssTextsToPrecompiledTable(texts);
  const rest = {};
  for (const key of Object.keys(options)) {
    if (key === 'cssTexts' || key === 'precompiledRules') continue;
    rest[key] = options[key];
  }
  if (rest.unifiedCore === undefined) rest.unifiedCore = kernelCoreBinding();
  if (shouldInjectDefaultTestFontAsset(options)) {
    const asset = defaultTestFontAssetFor([html, texts, options.doc]);
    if (asset) rest.fontAsset = asset;
  }
  return createRealAir1RuntimeAssembly({ ...rest, precompiledRules: baked.bytes });
}

const WASM = readFontShaperWasm();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

test('platform.onResize marks runtime dirty and re-layouts styles/layout/renderer for the new viewport', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: [
      '<style>',
      '.box { width: 100%; height: 30px; background: #ff0000; }',
      '@media (max-width: 500px) { .box { background: #0000ff; } }',
      '</style>',
      '<div class="box"></div>',
    ].join(''),
  });
  try {
    assert.equal(platform.__state.resizeSubscribers.length, 1, 'assembly subscribed to platform.onResize');
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    assert.equal(handle.renderer.width, 800);
    assert.equal(handle.renderer.height, 600);
    const [firstInstance] = decodeDrawInstances(gl);
    assertClose(assert, firstInstance.posSize[2], 800);
    assert.ok(colorMatches(firstInstance.color, [1, 0, 0, 1]), 'initial red box at 800px');

    const drawCursor = gl.state.draws.length;
    const notified = emitResize(platform, { width: 400, height: 300, dpr: 1 });
    assert.equal(notified, 1);
    assert.equal(handle.getViewport().width, 400);
    assert.ok(platform.__state.queue.size > 0, 'resize marks runtime dirty and schedules a frame');
    const drained = drainFrames(platform);
    assert.ok(drained.steps >= 1);
    assert.equal(handle.diagnostics().frameCount, 2);
    assert.equal(handle.renderer.width, 400, 'renderer resized to new viewport width');
    assert.equal(handle.renderer.height, 300, 'renderer resized to new viewport height');
    const repainted = decodeNewInstances(gl, drawCursor);
    assert.equal(repainted.length, 1);
    assertClose(assert, repainted[0].posSize[2], 400, 1e-4, 'width:100% box re-laid out to 400px');
    assert.ok(colorMatches(repainted[0].color, [0, 0, 1, 1]), `media query re-evaluated to blue, got ${repainted[0].color}`);
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });

    handle.dispose();
    assert.equal(platform.__state.resizeSubscribers.length, 0, 'dispose unsubscribed onResize');
    const queueAfterDispose = platform.__state.queue.size;
    assert.equal(emitResize(platform, { width: 900, height: 700, dpr: 1 }), 0);
    assert.equal(platform.__state.queue.size, queueAfterDispose, 'no frames scheduled after dispose');
  } finally {
    closeHandle(handle);
  }
});

test('viewport change without onResize dispatch is detected on frame entry', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div style="width:100%;height:30px;background:#ff0000"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(handle.renderer.width, 800);
    const drawCursor = gl.state.draws.length;
    platform.__state.viewport = { width: 320, height: 200, dpr: 1 };
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true, 'frame entry detects viewport change and renders');
    assert.equal(handle.diagnostics().frameCount, 2);
    assert.equal(handle.renderer.width, 320);
    assert.equal(handle.renderer.height, 200);
    const [instance] = decodeNewInstances(gl, drawCursor);
    assertClose(assert, instance.posSize[2], 320, 1e-4, 'percentage width re-laid out at 320px');
    const clean = handle.renderFrame(30);
    assert.equal(clean.rendered, false);
    assert.equal(clean.reason, 'clean');
    assert.equal(handle.diagnostics().frameCount, 2);
  } finally {
    closeHandle(handle);
  }
});

test('imperative renderFrame flushes pending style dirty records before rendering (no explicit flushDirty)', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div class="box" style="width:50px;height:20px;background:#ff0000"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const drawCursor = gl.state.draws.length;
    const box = handle.doc.querySelector('.box');
    box.style.background = '#0000ff';
    assert.ok(handle.doc.dirtyPendingCount > 0, 'mutation queued dirty records');
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true, 'renderFrame flushed dirty records and rendered');
    assert.equal(handle.doc.dirtyPendingCount, 0, 'dirty queue drained by renderFrame');
    assert.equal(handle.diagnostics().frameCount, 2);
    const repainted = decodeNewInstances(gl, drawCursor);
    assert.equal(repainted.length, 1);
    assert.ok(colorMatches(repainted[0].color, [0, 0, 1, 1]), `expected blue repaint, got ${repainted[0].color}`);

    const drawsAfterSecond = gl.state.draws.length;
    const drained = drainFrames(platform);
    assert.equal(handle.diagnostics().frameCount, 2, 'async delivery path does not render a duplicate frame');
    assert.equal(gl.state.draws.length, drawsAfterSecond, 'no extra draws from drained delivery callback');
    assert.ok(drained.remaining === 0);
  } finally {
    closeHandle(handle);
  }
});

test('imperative renderFrame after textContent mutation renders new glyphs', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="label" style="font-size:16px;color:#ffffff;width:100px;height:20px">A</div>',
  });
  try {
    assert.equal(handle.renderFrame(10).drawnGlyphs, 1);
    handle.doc.getElementById('label').textContent = 'AV';
    assert.ok(handle.doc.dirtyPendingCount > 0);
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.drawnGlyphs, 2);
    assert.equal(handle.atlas.getStats().glyphCount, 2);
    assert.equal(handle.diagnostics().frameCount, 2);
    assert.equal(handle.doc.dirtyPendingCount, 0);
  } finally {
    closeHandle(handle);
  }
});

test('imperative renderFrame after appendChild mutation renders the new child', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="root" style="width:100px;height:100px;background:#ff0000"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).instanceCount, 1);
    const drawCursor = gl.state.draws.length;
    const added = handle.doc.createElement('div');
    added.setAttribute('style', 'width:20px;height:20px;background:#0000ff');
    handle.doc.getElementById('root').appendChild(added);
    assert.ok(handle.doc.dirtyPendingCount > 0);
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.instanceCount, 2);
    assert.equal(handle.diagnostics().frameCount, 2);
    const addedInstances = decodeNewInstances(gl, drawCursor);
    assert.equal(addedInstances.length, 2);
    assert.ok(addedInstances.some((i) => colorMatches(i.color, [0, 0, 1, 1])), 'appended blue child painted');
  } finally {
    closeHandle(handle);
  }
});

test('mixed resize and DOM mutation before imperative renderFrame renders both in one frame', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="box" style="width:100%;height:20px;background:#ff0000"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const drawCursor = gl.state.draws.length;
    emitResize(platform, { width: 500, height: 400, dpr: 1 });
    handle.doc.getElementById('box').style.background = '#00ff00';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(handle.diagnostics().frameCount, 2);
    const [instance] = decodeNewInstances(gl, drawCursor);
    assertClose(assert, instance.posSize[2], 500, 1e-4);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]), `expected green at 500px, got ${instance.color}`);
  } finally {
    closeHandle(handle);
  }
});
