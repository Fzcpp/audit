// M935 (background-geometry size/position/repeat spec-math wave):
// - `background-position` percentages resolve as (container - image) * pct
//   (CSS Backgrounds 3 § 2.6), never container * pct; keyword edge+offset
//   forms (`right 10px bottom 5px`, `center right 10px`) included.
// - `background-size` cover/contain preserve the natural aspect ratio;
//   gradients have no intrinsic dimensions, so cover/contain resolve to
//   the positioning area and a single-value size leaves the auto axis at
//   the area size (CSS Backgrounds 3 § 2.9 / CSS Images sizing).
// - repeat-x / repeat-y / no-repeat flags survive the adapter pass-through
//   AND the conic rewrite path as `backgroundRepeat: {x, y}` records, and
//   land on plan mirror layers emitted by `applyBackgroundGeometryToPlan`
//   (paintable, conic, and synthesized conic-only layers alike).
// - Hostile dimensions (NaN/Infinity/zero/negative, throwing getters)
//   never throw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  applyBackgroundGeometryToPlan,
  parseBackgroundPositionEntry,
  parseBackgroundRepeatEntry,
  parseBackgroundSizeEntry,
  resolveBackgroundGeometry,
  resolveBackgroundPositionPx,
  resolveBackgroundSizePx,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  attachConicParamsToLayers,
  normalizeBackgroundRepeatEntry,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  {},
);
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

const VIEWPORT = { width: 800, height: 600 };
const AREA = { w: 300, h: 200 };
const IMAGE = { w: 100, h: 50 };

function geometryFrom(map, layerCount = 1) {
  return resolveBackgroundGeometry(new Map(Object.entries(map)), {
    layerCount,
    viewport: VIEWPORT,
  });
}

function tilesFor(map, natural = null, box = { x: 0, y: 0, w: 300, h: 200 }) {
  const geometry = geometryFrom(map);
  return resolveLayerTileRects(box, geometry.layers[0], geometry, natural, { viewport: VIEWPORT });
}

// ---------------------------------------------------------------------------
// background-position percentage formula
// ---------------------------------------------------------------------------

test('M935 background-position percentages use (area - image) * pct', () => {
  // 50% of the 200px span, NOT 50% of the 300px container (150).
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', AREA, IMAGE), { x: 100, y: 75 });
  assert.deepEqual(resolveBackgroundPositionPx('25% 25%', AREA, IMAGE), { x: 50, y: 37.5 });
  assert.deepEqual(resolveBackgroundPositionPx('100% 100%', AREA, IMAGE), { x: 200, y: 150 });
  assert.deepEqual(resolveBackgroundPositionPx('0% 0%', AREA, IMAGE), { x: 0, y: 0 });

  // Parsed-entry form resolves identically.
  const entry = parseBackgroundPositionEntry('50% 50%');
  assert.deepEqual(resolveBackgroundPositionPx(entry, AREA, IMAGE), { x: 100, y: 75 });

  // Tile rects agree: 50% centers a 100x50 image in 300x200.
  assert.deepEqual(tilesFor({
    'background-size': '100px 50px',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  }), [{ x: 100, y: 75, w: 100, h: 50 }]);
  assert.deepEqual(tilesFor({
    'background-size': '100px 50px',
    'background-position': '25% 25%',
    'background-repeat': 'no-repeat',
  }), [{ x: 50, y: 37.5, w: 100, h: 50 }]);
});

test('M935 background-position keywords and 4-value edge offsets resolve inward', () => {
  assert.deepEqual(resolveBackgroundPositionPx('right 10px bottom 5px', AREA, IMAGE), { x: 190, y: 145 });
  assert.deepEqual(resolveBackgroundPositionPx('left 10px top 5px', AREA, IMAGE), { x: 10, y: 5 });
  // Percentage offsets also resolve against the (area - image) span:
  // right 10% -> span 200 - 20 = 180.
  assert.deepEqual(resolveBackgroundPositionPx('right 10% bottom 0%', AREA, IMAGE), { x: 180, y: 150 });
  // 3-value form: bare right edge, offset 0 inward.
  assert.deepEqual(resolveBackgroundPositionPx('right bottom 5px', AREA, IMAGE), { x: 200, y: 145 });
  // `center right 10px`: center fills the vertical axis (50% of 150 = 75).
  assert.deepEqual(resolveBackgroundPositionPx('center right 10px', AREA, IMAGE), { x: 190, y: 75 });
  assert.deepEqual(resolveBackgroundPositionPx('center', AREA, IMAGE), { x: 100, y: 75 });

  assert.deepEqual(tilesFor({
    'background-size': '100px 50px',
    'background-position': 'right 10px bottom 5px',
    'background-repeat': 'no-repeat',
  }), [{ x: 190, y: 145, w: 100, h: 50 }]);
});

test('M935 resolveLayerImageGeometry composes area, size, and positioned rect', () => {
  const geometry = geometryFrom({
    'background-size': '50% 25%',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  });
  const resolved = resolveLayerImageGeometry(
    { x: 0, y: 0, w: 300, h: 200 }, geometry.layers[0], geometry, null, { viewport: VIEWPORT },
  );
  assert.deepEqual(resolved.imageSize, { w: 150, h: 50 });
  // (300-150)*0.5 = 75, (200-50)*0.5 = 75.
  assert.deepEqual(resolved.imageRect, { x: 75, y: 75, w: 150, h: 50 });
  assert.deepEqual(resolved.repeat, { x: 'no-repeat', y: 'no-repeat' });
});

// ---------------------------------------------------------------------------
// background-size: cover/contain, single-value %, auto axes
// ---------------------------------------------------------------------------

test('M935 cover/contain preserve the natural aspect ratio on both ratio orientations', () => {
  // 2:1 natural in a 300x200 area.
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, { width: 100, height: 50 }), { w: 400, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, { width: 100, height: 50 }), { w: 300, h: 150 });
  // 1:2 natural in the same area.
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, { width: 50, height: 100 }), { w: 300, h: 600 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, { width: 50, height: 100 }), { w: 100, h: 200 });
  // Entry-object form resolves identically.
  assert.deepEqual(resolveBackgroundSizePx(parseBackgroundSizeEntry('contain'), AREA, { width: 50, height: 100 }), { w: 100, h: 200 });

  // Tiles: contain centers the 300x150 image in the 300x200 box.
  assert.deepEqual(tilesFor({
    'background-size': 'contain',
    'background-position': 'center',
    'background-repeat': 'no-repeat',
  }, { width: 100, height: 50 }), [{ x: 0, y: 25, w: 300, h: 150 }]);
});

test('M935 gradients have no intrinsic size: cover/contain resolve to the area', () => {
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, null), { w: 300, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, null), { w: 300, h: 200 });
  // A natural size missing one axis has no ratio: same area fallback.
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, { width: 100 }), { w: 300, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, { height: 50 }), { w: 300, h: 200 });

  // Cover on a gradient fills the box (legacy full-box paint signal: null).
  assert.equal(tilesFor({
    'background-size': 'cover',
    'background-position': 'center',
  }), null);
});

test('M935 single-value size means width fixed, height auto', () => {
  // Gradient: auto height is the positioning-area height (CSS Images:
  // a gradient's intrinsic size in that axis is indefinite → 100%).
  assert.deepEqual(resolveBackgroundSizePx('50%', AREA, null), { w: 150, h: 200 });
  // With a natural ratio the auto axis follows the ratio: 150 * 50/100.
  assert.deepEqual(resolveBackgroundSizePx('50%', AREA, { width: 100, height: 50 }), { w: 150, h: 75 });
  // Two-value auto width follows the same rules.
  assert.deepEqual(resolveBackgroundSizePx('auto 50%', AREA, null), { w: 300, h: 100 });
  assert.deepEqual(resolveBackgroundSizePx('auto 25%', AREA, { width: 100, height: 50 }), { w: 100, h: 50 });

  assert.deepEqual(tilesFor({
    'background-size': '50%',
    'background-repeat': 'no-repeat',
  }), [{ x: 0, y: 0, w: 150, h: 200 }]);
});

test('M935 both-auto size resolves to the natural size when known, else the area', () => {
  assert.deepEqual(resolveBackgroundSizePx('auto', AREA, { width: 100, height: 50 }), { w: 100, h: 50 });
  assert.deepEqual(resolveBackgroundSizePx('auto', AREA, null), { w: 300, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('auto auto', AREA, { width: 100 }), { w: 100, h: 200 });
});

// ---------------------------------------------------------------------------
// repeat flags: parsing + adapter propagation
// ---------------------------------------------------------------------------

test('M935 repeat entries parse to axis pairs', () => {
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-x'), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-y'), { x: 'no-repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('no-repeat'), { x: 'no-repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('repeat'), { x: 'repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('space no-repeat'), { x: 'space', y: 'no-repeat' });
});

function linearLayer(extra = {}) {
  return {
    type: 'gradient',
    gradient: {
      type: 'linear',
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
      ],
    },
    ...extra,
  };
}

test('M935 repeat-x/repeat-y/no-repeat survive the adapter pass-through path', () => {
  const repeatX = Object.freeze(linearLayer({ repeat: 'repeat-x' }));
  const outX = adaptBackgroundLayersForPaint([repeatX]);
  assert.deepEqual(outX[0].backgroundRepeat, { x: 'repeat', y: 'no-repeat' });
  assert.notEqual(outX[0], repeatX, 'stamped layer is a copy');
  assert.equal(repeatX.backgroundRepeat, undefined, 'input layer is never mutated');

  const repeatY = linearLayer({ backgroundRepeat: { x: 'no-repeat', y: 'REPEAT' } });
  assert.deepEqual(
    adaptBackgroundLayersForPaint([repeatY])[0].backgroundRepeat,
    { x: 'no-repeat', y: 'repeat' },
  );

  const noRepeat = linearLayer({ repeat: false });
  assert.deepEqual(
    adaptBackgroundLayersForPaint([noRepeat])[0].backgroundRepeat,
    { x: 'no-repeat', y: 'no-repeat' },
  );

  const repeating = linearLayer({ repeat: true });
  assert.deepEqual(
    adaptBackgroundLayersForPaint([repeating])[0].backgroundRepeat,
    { x: 'repeat', y: 'repeat' },
  );

  // A prior sibling is stamped too when a later layer forces a rewrite.
  const mixed = adaptBackgroundLayersForPaint([
    linearLayer({ backgroundGeometry: { repeat: { x: 'round', y: 'space' } } }),
    linearLayer(),
  ]);
  assert.deepEqual(mixed[0].backgroundRepeat, { x: 'round', y: 'space' });
  assert.equal(mixed[1].backgroundRepeat, undefined, 'carrier-free sibling stays untouched');
});

test('M935 repeat flags survive the conic conversion path (M974)', () => {
  const conicLayer = {
    type: 'gradient',
    gradient: {
      type: 'conic',
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
      ],
    },
    repeat: 'no-repeat',
  };
  const out = adaptBackgroundLayersForPaint([conicLayer]);
  assert.equal(out[0].type, 'gradient', 'readable conic converts to a paintable layer carrying the flags');
  assert.deepEqual(out[0].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.ok(Array.isArray(out[0].conicStops), 'M899 conic stamps still attach');

  const conicX = { ...conicLayer, repeat: 'repeat-x', backgroundGeometry: { repeat: 'repeat-y' } };
  assert.deepEqual(
    adaptBackgroundLayersForPaint([conicX])[0].backgroundRepeat,
    { x: 'repeat', y: 'no-repeat' },
    'explicit repeat carrier wins over backgroundGeometry.repeat',
  );

  // attachConicParamsToLayers stamps flags on marker AND gradient forms.
  const marker = { type: 'conic-gradient', gradient: conicLayer.gradient, repeat: 'repeat-y' };
  const stamped = attachConicParamsToLayers([marker]);
  assert.deepEqual(stamped[0].backgroundRepeat, { x: 'no-repeat', y: 'repeat' });
  const gradientForm = { ...conicLayer, repeat: 'space' };
  assert.deepEqual(
    attachConicParamsToLayers([gradientForm])[0].backgroundRepeat,
    { x: 'space', y: 'space' },
  );

  // Box extras carry the flags through the alias path too.
  const extras = {
    background_layers: [linearLayer({ repeat: 'no-repeat' })],
  };
  const adaptedExtras = adaptBoxExtrasForPaint(extras);
  assert.deepEqual(adaptedExtras.backgroundLayers[0].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.equal(adaptedExtras.background_layers, undefined, 'unadapted alias removed');
});

test('M935 carrier-free lists keep the by-reference fast path', () => {
  const urlLayer = Object.freeze({ type: 'url', url: 'a.png' });
  const plain = Object.freeze(linearLayer());
  const layers = Object.freeze([urlLayer, plain]);
  assert.equal(adaptBackgroundLayersForPaint(layers), layers, 'no carriers -> same array reference');
  assert.equal(adaptBackgroundLayersForPaint([plain])[0], plain, 'no carriers -> same layer reference');
  assert.equal(normalizeBackgroundRepeatEntry(plain), null);
  assert.equal(normalizeBackgroundRepeatEntry(null), null);
  assert.equal(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'sideways', y: 3 } }), null);
});

// ---------------------------------------------------------------------------
// repeat flags on plan mirror layers (applyBackgroundGeometryToPlan)
// ---------------------------------------------------------------------------

function fakePlan() {
  return {
    items: [{
      kind: RENDER_KIND.LINEAR_GRAD,
      role: 'gradient',
      nodeId: 6,
      rect: [0, 0, 300, 200],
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

test('M935 plan mirror layers carry backgroundRepeat for paintable and conic layers', () => {
  const plan = fakePlan();
  const geometry = geometryFrom({
    'background-size': '100px 50px',
    'background-position': '50% 50%',
    'background-repeat': 'repeat-x, no-repeat',
  }, 2);
  const info = new Map([['6|', {
    geometry,
    conic: new Map([[0, { kind: 'conic', stops: [] }]]),
    viewport: VIEWPORT,
  }]]);
  const applied = applyBackgroundGeometryToPlan(plan, info);
  assert.equal(applied.changed, true);
  const [conicLayer, gradLayer] = applied.plan.backgroundLayers[0].layers;
  assert.deepEqual(conicLayer.backgroundRepeat, { x: 'repeat', y: 'no-repeat' });
  assert.ok(conicLayer.backgroundGeometry, 'conic layer gains its geometry record');
  assert.deepEqual(gradLayer.backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  // The tile itself lands at the (area - image) * 50% origin.
  assert.deepEqual(applied.plan.items[0].rect.slice(0, 2), [100, 75]);
});

test('M935 synthesized conic-only mirror layers carry backgroundRepeat', () => {
  const geometry = geometryFrom({ 'background-repeat': 'repeat-y' }, 1);
  const info = new Map([['9|', {
    geometry,
    conic: new Map([[0, { kind: 'conic', stops: [] }]]),
    viewport: VIEWPORT,
  }]]);
  const applied = applyBackgroundGeometryToPlan(
    { items: [], boxes: [], images: [], textRuns: [], backgroundLayers: [], itemCount: 0, texturePages: [] },
    info,
  );
  assert.equal(applied.changed, true);
  const layer = applied.plan.backgroundLayers[0].layers[0];
  assert.equal(layer.type, 'conic-gradient');
  assert.deepEqual(layer.backgroundRepeat, { x: 'no-repeat', y: 'repeat' });
  assert.ok(layer.backgroundGeometry);
});

// ---------------------------------------------------------------------------
// hostile inputs never throw
// ---------------------------------------------------------------------------

test('M935 hostile dimensions and carriers never throw', () => {
  const hostileArea = { w: NaN, h: Infinity };
  assert.deepEqual(resolveBackgroundSizePx('cover', hostileArea, { width: -5, height: 0 }), { w: 0, h: 0 });
  assert.deepEqual(resolveBackgroundSizePx('50%', { w: -300, h: -200 }, null), { w: 0, h: 0 });
  assert.deepEqual(resolveBackgroundSizePx(null, null, null), { w: 0, h: 0 });
  assert.deepEqual(resolveBackgroundSizePx('bogus nonsense', AREA, { width: NaN, height: Infinity }), { w: 300, h: 200 });
  assert.deepEqual(resolveBackgroundPositionPx(null, null, null), { x: 0, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', { w: NaN, h: 0 }, { w: NaN, h: Infinity }), { x: 0, y: 0 });
  // A malformed axis token (non-object) is not a usable entry at all:
  // the whole position degrades to 0% 0%.
  assert.deepEqual(resolveBackgroundPositionPx({ x: 'nope' }, AREA, IMAGE), { x: 0, y: 0 });
  // A well-formed axis beside a missing one centers the missing axis.
  assert.deepEqual(
    resolveBackgroundPositionPx({ x: { type: 'keyword', keyword: 'center', offset: null } }, AREA, IMAGE),
    { x: 100, y: 75 },
  );

  const throwing = {};
  Object.defineProperty(throwing, 'w', { get() { throw new Error('hostile'); } });
  assert.doesNotThrow(() => resolveBackgroundSizePx('cover', throwing, null));
  assert.doesNotThrow(() => resolveBackgroundPositionPx('center', throwing, throwing));

  const hostileLayer = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  Object.defineProperty(hostileLayer, 'repeat', { get() { throw new Error('hostile'); } });
  assert.equal(normalizeBackgroundRepeatEntry(hostileLayer), null);
  assert.doesNotThrow(() => adaptBackgroundLayersForPaint([hostileLayer]));

  // A hostile geom record degrades to null geometry, never a throw.
  const hostileGeom = {};
  Object.defineProperty(hostileGeom, 'size', { get() { throw new Error('hostile'); } });
  assert.equal(resolveLayerImageGeometry({ x: 0, y: 0, w: 300, h: 200 }, hostileGeom, null, null), null);
});
