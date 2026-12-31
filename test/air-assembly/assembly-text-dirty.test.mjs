import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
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

let priorInlineProvider = null;
let testInlineAdapter = null;
test.before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  const binding = kernelCoreBinding();
  testInlineAdapter = createInlineCoreAdapter({ exports: binding.exports, memory: binding.memory });
  setInlineCoreAdapterProvider(testInlineAdapter);
});
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider ?? null);
});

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
const TTF = buildTestTtf();

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
    rasterizeGlyph: options.rasterizeGlyph,
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    viewport: options.viewport,
    fontFamily: options.fontFamily,
    fontBytes: options.fontBytes,
    composite: options.composite,
    rasterizeMissingGlyphs: options.rasterizeMissingGlyphs,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

test('text node with opened font face renders GLYPH instances and rasterizes each glyph', async () => {
  const { gl, platform, handle } = build({
    html: '<div style="font-family: TestSans; font-size: 20px; color: #ffffff; width: 200px; height: 40px">AV</div>',
    fontFamily: 'TestSans',
    fontBytes: TTF,
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, true);
    assert.equal(handle.fontState, 'loaded');
    assert.deepEqual(platform.__state.loadFontCalls.map((c) => c.family), ['TestSans']);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.equal(result.drawnTextRuns, 1);
    const instances = decodeDrawInstances(gl);
    const glyphs = instances.filter((i) => i.params[0] === RENDER_KIND.GLYPH);
    assert.equal(glyphs.length, 2);
    assert.ok(glyphs.every((g) => g.uv[2] > g.uv[0] && g.uv[3] > g.uv[1]), 'glyph quads carry positive atlas UV rect');
    assert.deepEqual(platform.__state.rasterizeCalls.map((c) => c.codePoint), [65, 86]);
    assert.equal(handle.atlas.getStats().glyphCount, 2);
    assert.ok(handle.atlas.getGlyph('TestSans|400|normal|20|65'), 'atlas key uses family/weight/style/sizePx/cp');
    assert.ok(handle.atlas.getGlyph('TestSans|400|normal|20|86'));
    assert.equal(handle.getStats().textures.glyphPages, 1);
    assert.ok(handle.getStats().textures.totalGlyphUploads >= 1);
    assert.equal(gl.state.texUploads.length >= 1, true);
  } finally {
    closeHandle(handle);
  }
});

test('text renders through fallback metrics without fontBytes using platform glyph rasterizer', () => {
  const { platform, handle } = build({
    html: '<div style="font-size: 20px; color: #ffffff; width: 200px; height: 40px">AV</div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(handle.fontEngine.faceOpened, false);
    assert.equal(result.drawnGlyphs, 2);
    assert.equal(platform.__state.rasterizeCalls.length, 2);
    assert.ok(handle.atlas.getGlyph('font|400|normal|20|65'), 'default family key font|400|normal|20|65');
    assert.equal(handle.getStats().font.glyphCount, 2);
  } finally {
    closeHandle(handle);
  }
});

test('shaper-backed measureText uses real TTF metrics and kerning', async () => {
  const { handle } = build({ html: '<div></div>', fontFamily: 'TestSans', fontBytes: TTF });
  try {
    await handle.ready;
    const measured = handle.fontEngine.measureText('AV', { fontSize: 20, fontFamily: 'TestSans' });
    assertClose(assert, measured.width, 23.4, 1e-3, 'A 12px + V (12.4 - 1 kern) = 23.4px');
    // M273: measureText height comes from provider metrics (ascent 16 + descent 4), not 1.2em.
    assertClose(assert, measured.height, 20, 1e-3, 'lineHeight = ascent 16 + descent 4 (no 1.2em heuristic)');
    assert.equal(measured.lines.length, 1);
    assert.ok(measured.lines[0].w > 0 && measured.lines[0].h > 0);
    const metrics = handle.fontEngine.metricsProvider.getMetrics({ family: 'TestSans', sizePx: 20 });
    assertClose(assert, metrics.unitsPerEm, 1000);
    assertClose(assert, metrics.ascent, 16, 1e-3);
    assertClose(assert, metrics.descent, 4, 1e-3);
  } finally {
    closeHandle(handle);
  }
});

test('whitespace-only text produces no glyph instances and still renders', () => {
  const { handle } = build({
    html: '<div style="font-size: 16px; color: #fff; width: 100px; height: 20px">   </div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 0);
    assert.equal(result.drawnTextRuns, 0);
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });
  } finally {
    closeHandle(handle);
  }
});

test('unknown CSS font-family still renders via registered face metrics and CSS family atlas keys', async () => {
  const { platform, handle } = build({
    html: '<div style="font-family: DisplaySerif; font-size: 20px; color: #fff; width: 200px; height: 40px">AV</div>',
    fontFamily: 'TestSans',
    fontBytes: TTF,
  });
  try {
    await handle.ready;
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.ok(handle.atlas.getGlyph('DisplaySerif|400|normal|20|65'), 'CSS family key resolves through alias');
    assert.ok(handle.atlas.getGlyph('TestSans|400|normal|20|65'), 'canonical glyph key uses resolved registered face');
    assert.ok(platform.__state.rasterizeCalls.every((c) => c.font.family === 'TestSans'), 'glyphs rasterize under the registered face family');
    assert.ok(handle.fontEngine.metricsProvider.getAdvance({ family: 'DisplaySerif', sizePx: 20 }, 65) > 0);
  } finally {
    closeHandle(handle);
  }
});

test('second frame without changes is a clean no-op with no new draw calls', () => {
  const { gl, handle } = build({ html: '<div style="width:50px;height:20px;background:#ff0000"></div>' });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const drawCountAfterFirst = gl.state.draws.length;
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, false);
    assert.equal(second.reason, 'clean');
    assert.equal(gl.state.draws.length, drawCountAfterFirst);
    assert.equal(handle.diagnostics().frameCount, 1);
  } finally {
    closeHandle(handle);
  }
});

test('dirty style update via flushDirty + renderFrame recomputes styles and repaints new color', () => {
  const { gl, handle } = build({ html: '<div class="box" style="width:50px;height:20px;background:#ff0000"></div>' });
  try {
    handle.renderFrame(10);
    const drawCursor = gl.state.draws.length;
    const box = handle.doc.querySelector('.box');
    assert.ok(box, 'box element found');
    box.style.background = '#0000ff';
    assert.ok(handle.doc.dirtyPendingCount > 0, 'style write enqueues dirty record');
    const flushed = handle.flushDirty();
    assert.ok(flushed.length > 0, 'flushDirty delivers records');
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.instanceCount, 1);
    assert.equal(handle.diagnostics().frameCount, 2);
    assert.ok(handle.getStats().dirtyBatches >= 1);
    const repainted = decodeNewInstances(gl, drawCursor);
    assert.equal(repainted.length, 1);
    assert.ok(colorMatches(repainted[0].color, [0, 0, 1, 1]), `expected blue repaint, got ${repainted[0].color}`);
  } finally {
    closeHandle(handle);
  }
});

test('dirty mutation schedules delivery and frame through platform requestFrame queue', () => {
  const { gl, platform, handle } = build({ html: '<div class="box" style="width:50px;height:20px;background:#ff0000"></div>' });
  try {
    const firstDrain = drainFrames(platform);
    assert.ok(firstDrain.steps >= 1);
    assert.equal(handle.diagnostics().frameCount, 1);
    const drawCursor = gl.state.draws.length;
    const box = handle.doc.querySelector('.box');
    box.setAttribute('style', 'width:50px;height:20px;background:#00ff00');
    assert.ok(platform.__state.queue.size > 0, 'dirty write schedules a frame request');
    const secondDrain = drainFrames(platform);
    assert.ok(secondDrain.steps >= 2, 'delivery plus render frame callbacks executed');
    assert.equal(secondDrain.remaining, 0);
    assert.equal(handle.diagnostics().frameCount, 2);
    const repainted = decodeNewInstances(gl, drawCursor);
    assert.equal(repainted.length, 1);
    assert.ok(colorMatches(repainted[0].color, [0, 1, 0, 1]), `expected green repaint, got ${repainted[0].color}`);
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });
  } finally {
    closeHandle(handle);
  }
});

test('appending a child updates instance count on the next frame', () => {
  const { gl, platform, handle } = build({ html: '<div id="root" style="width:100px;height:100px;background:#ff0000"></div>' });
  try {
    drainFrames(platform);
    assert.equal(handle.diagnostics().lastFrame.instanceCount, 1);
    const drawCursor = gl.state.draws.length;
    const added = handle.doc.createElement('div');
    added.setAttribute('style', 'width:20px;height:20px;background:#0000ff');
    handle.doc.getElementById('root').appendChild(added);
    const drained = drainFrames(platform);
    assert.ok(drained.steps >= 1);
    assert.equal(handle.diagnostics().lastFrame.instanceCount, 2);
    assert.equal(handle.diagnostics().frameCount, 2);
    const newInstances = decodeNewInstances(gl, drawCursor);
    assert.equal(newInstances.length, 2);
    assert.ok(newInstances.some((i) => colorMatches(i.color, [0, 0, 1, 1])), 'appended blue child painted');
  } finally {
    closeHandle(handle);
  }
});

test('textContent mutation increases drawn glyph count on the next frame', () => {
  const { platform, handle } = build({
    html: '<div id="label" style="font-size: 16px; color: #ffffff; width: 100px; height: 20px">A</div>',
  });
  try {
    drainFrames(platform);
    assert.equal(handle.diagnostics().drawnGlyphs, 1);
    const label = handle.doc.getElementById('label');
    label.textContent = 'AV';
    drainFrames(platform);
    assert.equal(handle.diagnostics().frameCount, 2);
    assert.equal(handle.diagnostics().drawnGlyphs, 2);
    assert.equal(handle.atlas.getStats().glyphCount, 2);
  } finally {
    closeHandle(handle);
  }
});

test('display:none style mutation removes the element from the next frame', () => {
  const { platform, handle } = build({
    html: '<div style="width:30px;height:20px;background:#ff0000"></div><div id="b" style="width:30px;height:20px;background:#00ff00"></div>',
  });
  try {
    drainFrames(platform);
    assert.equal(handle.diagnostics().lastFrame.instanceCount, 2);
    handle.doc.getElementById('b').style.display = 'none';
    drainFrames(platform);
    assert.equal(handle.diagnostics().frameCount, 2);
    assert.equal(handle.diagnostics().lastFrame.instanceCount, 1);
  } finally {
    closeHandle(handle);
  }
});

test('optional composite hook is invoked once per rendered frame with plan/packed/viewport', () => {
  const calls = [];
  const composite = {
    composite(ctx) {
      calls.push(ctx);
      return { ok: true };
    },
  };
  const { handle } = build({
    html: '<div style="width:40px;height:20px;background:#ff0000"></div>',
    composite,
  });
  try {
    const first = handle.renderFrame(33);
    assert.equal(first.rendered, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].plan && Array.isArray(calls[0].plan.items));
    assert.ok(calls[0].packed && calls[0].packed.instanceCount === 1);
    assert.deepEqual(calls[0].viewport, { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 });
    assert.equal(calls[0].timestamp, 33);
    const clean = handle.renderFrame(34);
    assert.equal(clean.rendered, false);
    assert.equal(calls.length, 1, 'clean frame does not call composite');
  } finally {
    closeHandle(handle);
  }
});

test('getStats surfaces runtime, renderer, texture and font counters consistently', () => {
  const { handle } = build({
    html: '<div style="font-size: 16px; color: #fff; width: 100px; height: 20px">A</div>',
  });
  try {
    handle.renderFrame(10);
    const stats = handle.getStats();
    assert.equal(stats.assembler, 'air-assembly/1');
    assert.equal(stats.mounted, true);
    assert.equal(stats.frameCount, 1);
    assert.equal(stats.renderer.drawCalls, handle.diagnostics().lastFrame.drawCalls);
    assert.equal(stats.renderer.instanceCount, handle.diagnostics().lastFrame.instanceCount);
    assert.equal(stats.font.glyphCount, 1);
    assert.equal(stats.font.atlas.glyphCount, 1);
    assert.equal(stats.textures.glyphPages, 1);
    assert.equal(stats.css.ruleCount, 0);
    assert.equal(typeof stats.lastFrame.frameMs, 'number');
  } finally {
    closeHandle(handle);
  }
});

test('dispose is idempotent, stops rendering and releases renderer/atlas/shaper resources', () => {
  const { gl, platform, handle } = build({
    html: '<div style="font-size:16px;color:#fff;width:100px;height:20px">A</div>',
  });
  const first = handle.renderFrame(10);
  assert.equal(first.rendered, true);
  const shaper = handle.shaper;
  const attributeBuffers = gl.state.vaos;
  const firstDispose = handle.dispose();
  assert.deepEqual(firstDispose, { disposed: true, alreadyDisposed: false });
  const secondDispose = handle.dispose();
  assert.deepEqual(secondDispose, { disposed: true, alreadyDisposed: true });
  const afterDispose = handle.renderFrame(20);
  assert.equal(afterDispose.rendered, false);
  assert.equal(afterDispose.reason, 'disposed');
  assert.equal(handle.atlas.getStats().glyphCount, 0, 'atlas cleared');
  assert.throws(() => shaper.getAdvance(65), (err) => err && err.code === 'DISPOSED');
  assert.equal(attributeBuffers.size, 0, 'renderer deleted VAOs');
  assert.ok(platform.__state.cancelledFrames.includes(1), 'mount frame handle cancelled when imperative render took over');
  assert.equal(platform.__state.queue.size, 0, 'no pending platform frames after dispose');
  const drawsBefore = gl.state.draws.length;
  const label = handle.doc.querySelector('div');
  if (label) label.style.background = '#ff0000';
  drainFrames(platform);
  assert.equal(gl.state.draws.length, drawsBefore, 'no draw after dispose');
});
