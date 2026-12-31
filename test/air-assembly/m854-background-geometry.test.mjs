// M854 (M836 G10/G11 follow-up): background layer geometry consumption.
// - `background-size` / `background-position` / `background-repeat` /
//   `background-origin` / `background-clip` resolve per layer in
//   `background-geometry.mjs` and retile paintable gradient layers at the
//   assembly draw boundary (instances land in the resolved rectangles).
// - Conic gradients stay metadata-only paint (the frozen shader has no
//   conic kind) but their mirror entries now carry renderable procedural
//   params (`kind: 'conic'`, from-angle, center, stop ramp) emitted to the
//   plan, including conic-only nodes that never entered the plan mirror.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  MAX_BACKGROUND_TILES,
  applyBackgroundGeometryToPlan,
  conicProceduralParams,
  resolveBackgroundGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const VIEWPORT = { width: 800, height: 600 };
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

test.after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function inlineStyleTextsFromHtml(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const source = String(html);
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[1]);
  return out;
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const html = options.html === undefined ? '' : options.html;
  const cssTexts = [...inlineStyleTextsFromHtml(html), ...(Array.isArray(options.cssTexts) ? options.cssTexts : [])];
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html,
    precompiledRules: bakeCssTextsToPrecompiledTable(cssTexts).bytes,
    unifiedCore: UNIFIED_CORE_V5,
    renderPlanMode: 'kernel',
    viewport: options.viewport,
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

function geometryFrom(map, layerCount = 1) {
  return resolveBackgroundGeometry(new Map(Object.entries(map)), {
    layerCount,
    viewport: VIEWPORT,
  });
}

function rect(x, y, w, h) {
  return { x, y, w, h };
}

// ---------------------------------------------------------------------------
// resolveBackgroundGeometry (symbolic longhand parsing)
// ---------------------------------------------------------------------------

test('M854 resolveBackgroundGeometry parses size/position/repeat longhands symbolically', () => {
  const geometry = geometryFrom({
    'background-size': '20px 10px',
    'background-position': '5px 6px',
    'background-repeat': 'no-repeat',
  });
  assert.ok(geometry);
  const [layer] = geometry.layers;
  assert.deepEqual(layer.size, {
    kind: 'length',
    width: { value: 20, unit: 'px' },
    height: { value: 10, unit: 'px' },
  });
  assert.deepEqual(layer.position.x, { type: 'length', length: { value: 5, unit: 'px' } });
  assert.deepEqual(layer.position.y, { type: 'length', length: { value: 6, unit: 'px' } });
  assert.deepEqual(layer.repeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.equal(layer.origin, null);
  assert.equal(layer.clip, null);
});

test('M854 resolveBackgroundGeometry cycles shorter lists and defaults omitted longhands', () => {
  const geometry = geometryFrom({ 'background-size': '20px 10px' }, 3);
  assert.equal(geometry.layers.length, 3);
  for (const layer of geometry.layers) {
    assert.equal(layer.size.kind, 'length');
    assert.deepEqual(layer.repeat, { x: 'repeat', y: 'repeat' });
  }
  assert.equal(geometryFrom({}, 1), null, 'no longhands declared -> null (legacy path)');
  assert.equal(resolveBackgroundGeometry(null, { layerCount: 1 }), null);
  assert.equal(geometryFrom({ 'background-size': 'cover' }, 0), null);
});

test('M854 resolveBackgroundGeometry parses cover/contain, keywords, and repeat axes', () => {
  const cover = geometryFrom({ 'background-size': 'cover', 'background-position': 'center' });
  assert.equal(cover.layers[0].size.kind, 'cover');
  assert.deepEqual(cover.layers[0].position.x, { type: 'keyword', keyword: 'center', offset: null });

  const bottom = geometryFrom({ 'background-position': 'bottom' });
  assert.equal(bottom.layers[0].position.y.keyword, 'bottom');
  assert.equal(bottom.layers[0].position.x.keyword, 'center');

  const swapped = geometryFrom({ 'background-position': 'bottom right' });
  assert.equal(swapped.layers[0].position.x.keyword, 'right');
  assert.equal(swapped.layers[0].position.y.keyword, 'bottom');

  const offsetForm = geometryFrom({ 'background-position': 'right 5px bottom 6px' });
  assert.equal(offsetForm.layers[0].position.x.keyword, 'right');
  assert.deepEqual(offsetForm.layers[0].position.x.offset, { value: 5, unit: 'px' });
  assert.deepEqual(offsetForm.layers[0].position.y.offset, { value: 6, unit: 'px' });

  const axes = geometryFrom({ 'background-repeat': 'space no-repeat' });
  assert.deepEqual(axes.layers[0].repeat, { x: 'space', y: 'no-repeat' });
  const repeatX = geometryFrom({ 'background-repeat': 'repeat-x' });
  assert.deepEqual(repeatX.layers[0].repeat, { x: 'repeat', y: 'no-repeat' });
});

test('M854 resolveBackgroundGeometry degrades invalid entries to defaults without throwing', () => {
  const geometry = geometryFrom({
    'background-size': 'bogus nonsense extra, -5px 10px',
    'background-position': 'nowhere fast',
    'background-repeat': 'sideways',
  });
  assert.ok(geometry);
  assert.equal(geometry.layers[0].size.kind, 'length');
  assert.equal(geometry.layers[0].size.width, null, 'invalid size entry degrades to auto');

  const boxGeometry = geometryFrom({
    'background-origin': 'content-box',
    'background-clip': 'padding-box',
    padding: '10px',
    'border-width': '2px',
  });
  assert.equal(boxGeometry.layers[0].origin, 'content-box');
  assert.equal(boxGeometry.layers[0].clip, 'padding-box');
  assert.equal(boxGeometry.paddingInsets.top, 10);
  assert.equal(boxGeometry.borderInsets.left, 2);
});

test('M854 resolveBackgroundGeometry parses 2-value positions (M1456 spec correction)', () => {
  // M1456: CSS Backgrounds 3 §2.6 two-value semantics (canonical
  // values.mjs parseBackgroundPosition): the first value is the horizontal
  // position and the second the vertical one; "a combination of keyword and
  // length or percentage cannot" be reordered. Example from the spec:
  // `background-position: left 15px` = 0px, 15px. So `left 10px` is
  // x=left(0), y=10px (NOT the 3-value edge-offset reading `left 10px
  // center` the pre-M1456 duplicate grammar implemented); `top 10px` has a
  // vertical keyword first in the two-value alternative (invalid CSS) and
  // degrades to 0% 0%; `right 10px` is x=right (100-20 = 80), y=10px.
  const box = rect(0, 0, 100, 50);
  const tilesFor = (position, size = '20px 10px') => {
    const geometry = geometryFrom({
      'background-position': position,
      'background-size': size,
      'background-repeat': 'no-repeat',
    });
    return resolveLayerTileRects(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT });
  };
  assert.deepEqual(tilesFor('left 10px'), [rect(0, 10, 20, 10)]);
  assert.deepEqual(tilesFor('top 10px'), [rect(0, 0, 20, 10)]);
  assert.deepEqual(tilesFor('right 10px'), [rect(80, 10, 20, 10)]);
  assert.deepEqual(tilesFor('10px 5px'), [rect(10, 5, 20, 10)]);
  // Same-axis keyword pairs are invalid and degrade to 0% 0%.
  assert.deepEqual(tilesFor('left right'), [rect(0, 0, 20, 10)]);
  assert.deepEqual(tilesFor('top bottom'), [rect(0, 0, 20, 10)]);
});

// ---------------------------------------------------------------------------
// resolveLayerTileRects (concrete rectangles)
// ---------------------------------------------------------------------------

test('M854 resolveLayerTileRects places no-repeat tiles and returns null for the default full box', () => {
  const box = rect(0, 0, 100, 50);
  const sized = geometryFrom({
    'background-size': '20px 10px',
    'background-position': '5px 6px',
    'background-repeat': 'no-repeat',
  });
  assert.deepEqual(resolveLayerTileRects(box, sized.layers[0], sized, null, { viewport: VIEWPORT }), [
    rect(5, 6, 20, 10),
  ]);

  const plain = geometryFrom({ 'background-size': 'auto' });
  assert.equal(
    resolveLayerTileRects(box, plain.layers[0], plain, null, { viewport: VIEWPORT }),
    null,
    'default full-box geometry keeps the legacy paint',
  );

  const empty = geometryFrom({ 'background-size': '0px 10px', 'background-repeat': 'no-repeat' });
  assert.deepEqual(resolveLayerTileRects(box, empty.layers[0], empty, null, { viewport: VIEWPORT }), []);
});

test('M854 resolveLayerTileRects tiles repeat grids and clips at the painting area', () => {
  const box = rect(0, 0, 100, 50);
  const geometry = geometryFrom({ 'background-size': '20px 10px' });
  const tiles = resolveLayerTileRects(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT });
  assert.equal(tiles.length, 25);
  assert.deepEqual(tiles[0], rect(0, 0, 20, 10));
  assert.deepEqual(tiles[24], rect(80, 40, 20, 10));

  // Offset origin: tiles extend backwards from the positioned origin.
  const offset = geometryFrom({
    'background-size': '20px 10px',
    'background-position': '15px 0px',
  });
  const offsetTiles = resolveLayerTileRects(box, offset.layers[0], offset, null, { viewport: VIEWPORT });
  assert.deepEqual(offsetTiles[0], rect(-5 < 0 ? 0 : -5, 0, 15, 10), 'first tile clips to the box edge');
});

test('M854 resolveLayerTileRects honors space/round and keyword positions', () => {
  const box = rect(0, 0, 100, 50);
  const spaced = geometryFrom({
    'background-size': '30px 10px',
    'background-repeat': 'space no-repeat',
  });
  assert.deepEqual(
    resolveLayerTileRects(box, spaced.layers[0], spaced, null, { viewport: VIEWPORT }),
    [rect(0, 0, 30, 10), rect(35, 0, 30, 10), rect(70, 0, 30, 10)],
  );

  const rounded = geometryFrom({
    'background-size': '30px 10px',
    'background-repeat': 'round no-repeat',
  });
  const roundTiles = resolveLayerTileRects(box, rounded.layers[0], rounded, null, { viewport: VIEWPORT });
  assert.equal(roundTiles.length, 3);
  assert.ok(Math.abs(roundTiles[0].w - 100 / 3) < 1e-9, 'round rescales tiles to fill the axis');

  const centered = geometryFrom({
    'background-size': '50% 50%',
    'background-position': 'center',
    'background-repeat': 'no-repeat',
  });
  assert.deepEqual(resolveLayerTileRects(box, centered.layers[0], centered, null, { viewport: VIEWPORT }), [
    rect(25, 12.5, 50, 25),
  ]);

  const corner = geometryFrom({
    'background-size': '20px 10px',
    'background-position': 'right 5px bottom 6px',
    'background-repeat': 'no-repeat',
  });
  assert.deepEqual(resolveLayerTileRects(box, corner.layers[0], corner, null, { viewport: VIEWPORT }), [
    rect(75, 34, 20, 10),
  ]);
});

test('M854 resolveLayerTileRects resolves origin areas and natural-size cover/contain', () => {
  const box = rect(0, 0, 100, 50);
  const content = geometryFrom({
    'background-origin': 'content-box',
    padding: '10px',
  });
  assert.deepEqual(
    resolveLayerTileRects(box, content.layers[0], content, null, { viewport: VIEWPORT }),
    [rect(10, 10, 80, 30)],
    'auto size fills the content-box positioning area',
  );

  const cover = geometryFrom({ 'background-size': 'cover', 'background-position': 'center' });
  assert.equal(
    resolveLayerTileRects(box, cover.layers[0], cover, { width: 10, height: 10 }, { viewport: VIEWPORT }),
    null,
    'cover clips to the single full-box tile, which is exactly the legacy paint -> null',
  );

  const contain = geometryFrom({ 'background-size': 'contain', 'background-position': 'center' });
  assert.deepEqual(
    resolveLayerTileRects(box, contain.layers[0], contain, { width: 10, height: 10 }, { viewport: VIEWPORT }),
    [rect(0, 0, 25, 50), rect(25, 0, 50, 50), rect(75, 0, 25, 50)],
    'contain centers the natural size; repeat extends partial edge tiles (clipped)',
  );

  const tiny = geometryFrom({ 'background-size': '1px 1px' });
  assert.equal(
    resolveLayerTileRects(box, tiny.layers[0], tiny, null, { viewport: VIEWPORT }),
    null,
    'tile counts above the budget fall back to legacy paint',
  );
  assert.ok(25 * 50 > MAX_BACKGROUND_TILES);
});

// ---------------------------------------------------------------------------
// conicProceduralParams
// ---------------------------------------------------------------------------

test('M854 conicProceduralParams normalizes angle, center, repeating, and the stop ramp', () => {
  const params = conicProceduralParams({
    type: 'conic',
    angle: 45,
    descriptor: 'at 30% 70%',
    repeating: true,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 1, b: 0, a: 0.5 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null, length: { value: 5, unit: 'px' } },
    ],
  });
  assert.equal(params.kind, 'conic');
  assert.equal(params.repeating, true);
  assert.equal(params.angleDeg, 45);
  assert.equal(params.fromAngleDeg, 45);
  assert.deepEqual(params.center.x, { type: 'length', length: { value: 30, unit: '%' } });
  assert.deepEqual(params.center.y, { type: 'length', length: { value: 70, unit: '%' } });
  assert.equal(params.stops[0].offset, 0);
  assert.deepEqual(params.stops[1].color, [0, 1, 0, 0.5]);

  const wrapped = conicProceduralParams({ type: 'conic', angle: -90, stops: [] });
  assert.equal(wrapped.angleDeg, 270);
  assert.equal(wrapped.fromAngleDeg, -90);
  assert.equal(wrapped.center.x.keyword, 'center');

  const defaulted = conicProceduralParams({
    type: 'conic',
    angle: null,
    descriptor: 'at center',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  });
  assert.equal(defaulted.angleDeg, 0);
  assert.equal(defaulted.fromAngleDeg, null);
  assert.deepEqual(defaulted.stops.map((s) => s.offset), [0, 1]);

  assert.equal(conicProceduralParams(null), null);
  assert.equal(conicProceduralParams('conic'), null);
});

// ---------------------------------------------------------------------------
// applyBackgroundGeometryToPlan (plan emission)
// ---------------------------------------------------------------------------

function fakePlan() {
  return {
    items: [{
      kind: RENDER_KIND.LINEAR_GRAD,
      role: 'gradient',
      nodeId: 6,
      rect: [0, 0, 100, 50],
      texOrAtlasPage: 0,
      gradient: { kind: 'linear', stops: [{ offset: 0, color: [1, 0, 0, 1] }] },
    }],
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 6,
      layerCount: 2,
      layers: [
        { index: 0, type: 'conic-gradient', paint: 'metadata-only', reason: 'unsupported-layer' },
        { index: 1, type: 'gradient', repeat: false, paint: 'single', itemIndex: 0, itemCount: 1 },
      ],
    }],
    itemCount: 1,
    texturePages: [0],
  };
}

test('M854 applyBackgroundGeometryToPlan retiles paintable layers and attaches conic procedural params', () => {
  const plan = fakePlan();
  const geometry = geometryFrom({
    'background-size': '20px 10px',
    'background-position': '5px 6px',
    'background-repeat': 'no-repeat',
  }, 2);
  const procedural = conicProceduralParams({
    type: 'conic',
    angle: 45,
    descriptor: 'at 30% 70%',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  });
  const info = new Map([['6|', {
    geometry,
    conic: new Map([[0, procedural]]),
    viewport: VIEWPORT,
  }]]);
  const applied = applyBackgroundGeometryToPlan(plan, info);
  assert.equal(applied.changed, true);
  assert.deepEqual(applied.plan.items[0].rect, [5, 6, 20, 10]);
  assert.deepEqual(plan.items[0].rect, [0, 0, 100, 50], 'input plan is not mutated');

  const layers = applied.plan.backgroundLayers[0].layers;
  assert.equal(layers[0].paint, 'metadata-only');
  assert.equal(layers[0].procedural.kind, 'conic');
  assert.equal(layers[0].procedural.angleDeg, 45);
  assert.equal(layers[1].paint, 'tiles');
  assert.equal(layers[1].tileCount, 1);
  assert.equal(layers[1].backgroundGeometry.size.width.value, 20);
});

test('M854 applyBackgroundGeometryToPlan synthesizes conic-only mirrors and leaves legacy plans untouched', () => {
  const procedural = conicProceduralParams({
    type: 'conic',
    angle: null,
    descriptor: null,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  });
  const conicOnly = {
    items: [], boxes: [], images: [], textRuns: [], backgroundLayers: [], itemCount: 0, texturePages: [],
  };
  const info = new Map([['9|::before', { geometry: null, conic: new Map([[0, procedural]]), viewport: VIEWPORT }]]);
  const applied = applyBackgroundGeometryToPlan(conicOnly, info);
  assert.equal(applied.changed, true);
  assert.equal(applied.plan.backgroundLayers.length, 1);
  assert.equal(applied.plan.backgroundLayers[0].nodeId, 9);
  assert.equal(applied.plan.backgroundLayers[0].pseudo, '::before');
  assert.equal(applied.plan.backgroundLayers[0].layers[0].type, 'conic-gradient');
  assert.equal(applied.plan.backgroundLayers[0].layers[0].procedural.kind, 'conic');

  const legacyPlan = fakePlan();
  const untouched = applyBackgroundGeometryToPlan(legacyPlan, new Map());
  assert.equal(untouched.changed, false);
  assert.equal(untouched.plan, legacyPlan, 'empty info keeps the plan by reference');

  const hostile = applyBackgroundGeometryToPlan(null, null);
  assert.equal(hostile.changed, false);
  assert.equal(hostile.plan, null);
});

test('M854 applyBackgroundGeometryToPlan maps url tiles to sub-rectangle uv (M854 fix)', () => {
  // A 20x10 no-repeat image at 5px 6px inside a 100x50 box: the single tile
  // samples the full resource, but a tiled repeat grid must sample only the
  // fraction each tile covers — previously every tile cloned the full
  // uvRect and repeated the whole image per tile.
  const urlPlan = () => ({
    items: [{
      kind: 3, role: 'image', nodeId: 2, rect: [0, 0, 100, 50],
      texOrAtlasPage: 0, src: 'a.png', uvRect: [0, 0, 1, 1],
    }],
    boxes: [],
    images: [{ itemIndex: 0, src: 'a.png' }],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 2, layerCount: 1,
      layers: [{ index: 0, type: 'url', paint: 'image', url: 'a.png', itemIndex: 0, itemCount: 1 }],
    }],
    itemCount: 1,
    texturePages: [0],
  });
  const geometryFor = (map) => geometryFrom(map, 1);
  const infoFor = (geometry) => new Map([['2|', { geometry, conic: null, viewport: VIEWPORT }]]);

  const repeated = applyBackgroundGeometryToPlan(urlPlan(), infoFor(geometryFor({
    'background-size': '20px 10px',
  })), { naturalSizeOf: () => ({ width: 200, height: 100 }) });
  assert.equal(repeated.changed, true);
  assert.equal(repeated.plan.items.length, 25, '20x10 tiles over 100x50');
  assert.deepEqual(repeated.plan.items[0].uvRect, [0, 0, 1, 1], 'first tile covers the image start');
  assert.deepEqual(repeated.plan.items[0].rect, [0, 0, 20, 10]);
  // CSS repeat: every tile is a fresh placement of the whole image, and the
  // 20x10 size divides the 100x50 box exactly, so interior tiles sample the
  // full resource — the sub-rect matters only where a placement is clipped
  // by the painting area (below).
  assert.deepEqual(repeated.plan.items[1].rect, [20, 0, 20, 10]);
  assert.deepEqual(repeated.plan.items[1].uvRect, [0, 0, 1, 1], 'each repeat tile is a full placement');

  // Clipped edge tile at a negative offset: position 5px 6px, size 20x10,
  // repeated — the top-left placement starts at (-15, -4) and clips to
  // [0,0,5,6], which is the placement's bottom-right portion: u from
  // 15/20=0.75, v from 4/10=0.4.
  const offset = applyBackgroundGeometryToPlan(urlPlan(), infoFor(geometryFor({
    'background-size': '20px 10px',
    'background-position': '5px 6px',
  })), { naturalSizeOf: () => ({ width: 200, height: 100 }) });
  const first = offset.plan.items[0];
  assert.deepEqual(first.rect, [0, 0, 5, 6]);
  assert.ok(Math.abs(first.uvRect[0] - 0.75) < 1e-9, 'clipped tile starts 75% into the placement');
  assert.ok(Math.abs(first.uvRect[1] - 0.4) < 1e-9, 'clipped tile starts 40% down the placement');
  assert.equal(first.uvRect[2], 1);
  assert.equal(first.uvRect[3], 1);

  // Input plan is never mutated by the uv remap.
  const source = urlPlan();
  applyBackgroundGeometryToPlan(source, infoFor(geometryFor({ 'background-size': '20px 10px' })));
  assert.deepEqual(source.items[0].uvRect, [0, 0, 1, 1]);
  assert.deepEqual(source.items[0].rect, [0, 0, 100, 50]);
});

{}

// ---------------------------------------------------------------------------
// Assembly integration (instances + mirror through a real frame)
// ---------------------------------------------------------------------------

test('M854 assembly retiles a sized linear gradient into the background rectangle', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image:linear-gradient(red,blue);background-size:20px 10px;background-position:5px 6px;background-repeat:no-repeat"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].params[0], RENDER_KIND.LINEAR_GRAD);
    assert.deepEqual(instances[0].posSize, [5, 6, 20, 10]);
    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror.length, 1);
    assert.equal(mirror[0].layers[0].paint, 'tiles');
    assert.equal(mirror[0].layers[0].backgroundGeometry.source, 'kernel-bg-geometry');
    assert.deepEqual(mirror[0].layers[0].backgroundGeometry.imageRect, [5, 6, 20, 10]);
    assert.deepEqual(mirror[0].layers[0].backgroundGeometry.areaRect, [0, 0, 100, 50]);
  } finally {
    closeHandle(handle);
  }
});

test('M854 assembly tiles a repeating sized gradient and cycles one size entry across layers', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image:linear-gradient(red,blue);background-size:20px 10px"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(decodeNewInstances(gl).length, 25, '20x10 tiles over 100x50');
  } finally {
    closeHandle(handle);
  }

  const multi = build({
    html: '<div style="width:100px;height:50px;background-image:linear-gradient(red,blue), radial-gradient(red,blue);background-size:20px 10px;background-position:5px 6px;background-repeat:no-repeat"></div>',
  });
  try {
    assert.equal(multi.handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(multi.gl);
    assert.equal(instances.length, 2, 'both layers cycle the single size/position entry');
    assert.ok(instances.every((i) => i.posSize[0] === 5 && i.posSize[1] === 6 && i.posSize[2] === 20 && i.posSize[3] === 10));
    const mirror = multi.handle.getBackgroundMirror();
    assert.equal(mirror[0].layers[0].paint, 'tiles');
    assert.equal(mirror[0].layers[1].paint, 'tiles');
  } finally {
    closeHandle(multi.handle);
  }
});

test('M854 assembly keeps plain gradients on the legacy full-box paint', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image:linear-gradient(red,blue)"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 1);
    assert.deepEqual(instances[0].posSize, [0, 0, 100, 50]);
    const mirror = handle.getBackgroundMirror();
    assert.deepEqual(mirror, [], 'no background longhands -> no retiled mirror (legacy plan path)');
  } finally {
    closeHandle(handle);
  }
});

test('M854/M974 assembly emits conic procedural params to the plan mirror and paints conic (never linear)', () => {
  const { gl, handle } = build({
    html: '<div style="width:40px;height:20px;background-image:conic-gradient(from 45deg at 30% 70%, red, blue)"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 1, 'conic paints once');
    assert.equal(instances[0].params[0], 10, 'conic paints as kind 10, never as linear');
    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror.length, 1, 'conic-only node gains a mirror entry');
    const layer = mirror[0].layers[0];
    assert.equal(layer.type, 'gradient');
    assert.equal(layer.paint, 'single');
    assert.equal(layer.procedural.kind, 'conic');
    assert.equal(layer.procedural.angleDeg, 45);
    assert.deepEqual(layer.procedural.center.x, { type: 'length', length: { value: 30, unit: '%' } });
    assert.deepEqual(layer.procedural.center.y, { type: 'length', length: { value: 70, unit: '%' } });
    assert.deepEqual(layer.procedural.stops.map((s) => s.offset), [0, 1]);
  } finally {
    closeHandle(handle);
  }

  const mixed = build({
    html: '<div style="width:100px;height:50px;background-image:conic-gradient(red, blue), linear-gradient(red, blue);background-size:20px 10px;background-position:5px 6px;background-repeat:no-repeat"></div>',
  });
  try {
    assert.equal(mixed.handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(mixed.gl);
    assert.equal(instances.length, 2, 'both layers paint, retiled (conic as kind 10)');
    assert.ok(instances.every((i) => i.posSize[0] === 5 && i.posSize[1] === 6 && i.posSize[2] === 20 && i.posSize[3] === 10));
    assert.ok(instances.some((i) => i.params[0] === 10), 'conic layer paints as conic');
    const mirror = mixed.handle.getBackgroundMirror();
    assert.equal(mirror[0].layers[0].procedural.kind, 'conic');
    assert.equal(mirror[0].layers[0].paint, 'tiles');
    assert.equal(mirror[0].layers[1].paint, 'tiles');
  } finally {
    closeHandle(mixed.handle);
  }
});

test('M854 assembly applies the same geometry to pseudo-element backgrounds', () => {
  const { gl, handle } = build({
    html: '<style>.p::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; background-image: linear-gradient(red, blue); background-size: 10px 5px; background-position: 2px 3px; background-repeat: no-repeat; }</style><div class="p" style="position: relative; width: 60px; height: 40px;"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 1);
    assert.deepEqual(instances[0].posSize, [2, 3, 10, 5]);
    const mirror = handle.getBackgroundMirror();
    const pseudo = mirror.find((entry) => entry.pseudo === '::before');
    assert.ok(pseudo, 'pseudo mirror entry retiled');
    assert.equal(pseudo.layers[0].paint, 'tiles');
  } finally {
    closeHandle(handle);
  }
});

test('M854 assembly suppresses empty-size layers without failing the frame', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image:linear-gradient(red,blue);background-size:0px 10px;background-repeat:no-repeat"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, 'empty background paints nothing but the frame succeeds');
    assert.equal(decodeNewInstances(gl).length, 0);
  } finally {
    closeHandle(handle);
  }

  const cover = build({
    html: '<div style="width:100px;height:50px;background-image:linear-gradient(red,blue);background-size:cover;background-position:center"></div>',
  });
  try {
    assert.equal(cover.handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(cover.gl);
    assert.equal(instances.length, 1);
    assert.deepEqual(instances[0].posSize, [0, 0, 100, 50], 'cover on a gradient fills the box');
  } finally {
    closeHandle(cover.handle);
  }
});
