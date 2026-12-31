// M1006 (bggeommath audit): background-size cover/contain + intrinsic-ratio
// auto axes, background-position percentage formula + 1-4 value keyword/offset
// forms, and origin/clip box offsets, against the pure exported helpers in
// `background-geometry.mjs` and the `resolveLayerTileRects` tile consumer.
// Pure Node; no Chrome, no assembly frame. Non-vacuous: every case pins an
// exact number or rect derived from CSS Backgrounds 3 §§2.6-2.9.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  parseBackgroundPositionEntry,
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
const AREA = { w: 400, h: 200 };
const IMAGE = { w: 100, h: 40 };

function geometryFrom(map, layerCount = 1) {
  return resolveBackgroundGeometry(new Map(Object.entries(map)), {
    layerCount,
    viewport: VIEWPORT,
  });
}

function tilesFor(map, natural = null, box = { x: 0, y: 0, w: 400, h: 200 }) {
  const geometry = geometryFrom(map);
  return resolveLayerTileRects(box, geometry.layers[0], geometry, natural, { viewport: VIEWPORT });
}

// ---------------------------------------------------------------------------
// (a)+(d) cover/contain + `50% auto` / `auto 40px` intrinsic-ratio rules
// ---------------------------------------------------------------------------

test('M1006 cover scales by the larger axis ratio, contain by the smaller', () => {
  // Wide natural (200x50, ratio 4) in a 400x200 area (ratio 2): the image
  // ratio is wider, so cover scales by HEIGHT (200/50 = 4 -> 800x200, width
  // overflows) and contain scales by WIDTH (400/200 = 2 -> 400x100).
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, { width: 200, height: 50 }), { w: 800, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, { width: 200, height: 50 }), { w: 400, h: 100 });
  // Tall natural (50x200, ratio 0.25) in the same area: cover scales by WIDTH
  // (400/50 = 8 -> 400x1600) and contain by HEIGHT (200/200 = 1 -> 50x200).
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, { width: 50, height: 200 }), { w: 400, h: 1600 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, { width: 50, height: 200 }), { w: 50, h: 200 });
  // Square natural (100x100) in a portrait area (100x400): cover scales by
  // width (100 -> 400x400), contain by height (400 -> doesn't change square
  // ratio; min(1, 4) = 1 -> 100x100).
  assert.deepEqual(resolveBackgroundSizePx('cover', { w: 100, h: 400 }, { width: 100, height: 100 }), { w: 400, h: 400 });
  assert.deepEqual(resolveBackgroundSizePx('contain', { w: 100, h: 400 }, { width: 100, height: 100 }), { w: 100, h: 100 });
  // Entry-object form agrees with the raw-text form.
  assert.deepEqual(
    resolveBackgroundSizePx(parseBackgroundSizeEntry('cover'), AREA, { width: 200, height: 50 }),
    { w: 800, h: 200 },
  );
});

test('M1006 `50% auto` / `auto 40px` preserve the intrinsic ratio', () => {
  // 50% of 400 = 200 wide; height follows the 4:1 ratio -> 50.
  assert.deepEqual(resolveBackgroundSizePx('50% auto', AREA, { width: 200, height: 50 }), { w: 200, h: 50 });
  // Single value defaults the height to auto: same result.
  assert.deepEqual(resolveBackgroundSizePx('50%', AREA, { width: 200, height: 50 }), { w: 200, h: 50 });
  // `auto 40px`: height fixed at 40, width follows the ratio -> 160.
  assert.deepEqual(resolveBackgroundSizePx('auto 40px', AREA, { width: 200, height: 50 }), { w: 160, h: 40 });
  // Explicit px/% pair overrides the ratio entirely.
  assert.deepEqual(resolveBackgroundSizePx('120px 30%', AREA, { width: 200, height: 50 }), { w: 120, h: 60 });
  // Unknown intrinsic dims degrade safely without NaN: auto axes take the
  // positioning-area axis (gradient semantics), explicit axes stay fixed.
  assert.deepEqual(resolveBackgroundSizePx('50% auto', AREA, null), { w: 200, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('auto 40px', AREA, null), { w: 400, h: 40 });
  // Zero / NaN intrinsic dims count as unknown (no ratio, no natural size).
  assert.deepEqual(resolveBackgroundSizePx('50% auto', AREA, { width: 0, height: 0 }), { w: 200, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('auto 40px', AREA, { width: NaN, height: Infinity }), { w: 400, h: 40 });
  // Both-auto with a known natural takes the natural size verbatim.
  assert.deepEqual(resolveBackgroundSizePx('auto', AREA, { width: 200, height: 50 }), { w: 200, h: 50 });
  assert.deepEqual(resolveBackgroundSizePx('auto auto', AREA, { width: 200, height: 50 }), { w: 200, h: 50 });
});

test('M1006 cover/contain tiles center an overflowed or letterboxed image', () => {
  // Wide image, contain: 400x100 centered vertically in a 400x200 box.
  assert.deepEqual(tilesFor({
    'background-size': 'contain',
    'background-position': 'center',
    'background-repeat': 'no-repeat',
  }, { width: 200, height: 50 }), [{ x: 0, y: 50, w: 400, h: 100 }]);
  // Wide image, cover: 800x200 centered horizontally -> x = (400-800)/2 = -200,
  // clipped by the painting area to the full box. A single tile covering the
  // whole clip+box area is the legacy paint signal, so tiles resolve to null.
  assert.equal(tilesFor({
    'background-size': 'cover',
    'background-position': 'center',
    'background-repeat': 'no-repeat',
  }, { width: 200, height: 50 }), null);
  // Portrait box + wide image: contain scales by width (100/200 = 0.5).
  assert.deepEqual(resolveBackgroundSizePx('contain', { w: 100, h: 400 }, { width: 200, height: 50 }), { w: 100, h: 25 });
});

// ---------------------------------------------------------------------------
// (b) percentage position: (area - image) * p, never area * p
// ---------------------------------------------------------------------------

test('M1006 percentage position uses (area - image) * pct on every step', () => {
  // 100px image in a 400px box: 50% MUST be x=150, not x=200.
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', { w: 400, h: 200 }, IMAGE), { x: 150, y: 80 });
  assert.deepEqual(resolveBackgroundPositionPx('0% 0%', { w: 400, h: 200 }, IMAGE), { x: 0, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('100% 100%', { w: 400, h: 200 }, IMAGE), { x: 300, y: 160 });
  assert.deepEqual(resolveBackgroundPositionPx('25% 75%', { w: 400, h: 200 }, IMAGE), { x: 75, y: 120 });
  // Negative percentages legally push the image out of the area.
  assert.deepEqual(resolveBackgroundPositionPx('-10% 0%', { w: 400, h: 200 }, IMAGE), { x: -30, y: 0 });
  // Percentages past 100% overflow the far edge.
  assert.deepEqual(resolveBackgroundPositionPx('120% 50%', { w: 400, h: 200 }, IMAGE), { x: 360, y: 80 });
  // Tiles agree with the pure helper.
  assert.deepEqual(tilesFor({
    'background-size': '100px 40px',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  }), [{ x: 150, y: 80, w: 100, h: 40 }]);
});

test('M1006 1-value position centers the other axis', () => {
  assert.deepEqual(resolveBackgroundPositionPx('50%', { w: 400, h: 200 }, IMAGE), { x: 150, y: 80 });
  assert.deepEqual(resolveBackgroundPositionPx('left', { w: 400, h: 200 }, IMAGE), { x: 0, y: 80 });
  assert.deepEqual(resolveBackgroundPositionPx('bottom', { w: 400, h: 200 }, IMAGE), { x: 150, y: 160 });
  assert.deepEqual(resolveBackgroundPositionPx('top', { w: 400, h: 200 }, IMAGE), { x: 150, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('center', { w: 400, h: 200 }, IMAGE), { x: 150, y: 80 });
  assert.deepEqual(parseBackgroundPositionEntry('top'), {
    x: { type: 'keyword', keyword: 'center', offset: null },
    y: { type: 'keyword', keyword: 'top', offset: null },
  });
});

// ---------------------------------------------------------------------------
// (c) keyword edges + offsets: inward from the correct edge, 2/3/4 values
// ---------------------------------------------------------------------------

test('M1006 edge keywords offset inward from the named edges', () => {
  // `right 10px bottom 5px` in a 400x200 area with a 100x40 image:
  // x = 400 - 100 - 10 = 290, y = 200 - 40 - 5 = 155.
  assert.deepEqual(resolveBackgroundPositionPx('right 10px bottom 5px', AREA, IMAGE), { x: 290, y: 155 });
  assert.deepEqual(resolveBackgroundPositionPx('left 10px top 5px', AREA, IMAGE), { x: 10, y: 5 });
  // Bare edges flush to those edges.
  assert.deepEqual(resolveBackgroundPositionPx('right bottom', AREA, IMAGE), { x: 300, y: 160 });
  assert.deepEqual(resolveBackgroundPositionPx('bottom right', AREA, IMAGE), { x: 300, y: 160 });
  // 3-value forms: only one axis carries an offset, the other edge is flush.
  assert.deepEqual(resolveBackgroundPositionPx('right 10px bottom', AREA, IMAGE), { x: 290, y: 160 });
  assert.deepEqual(resolveBackgroundPositionPx('right bottom 5px', AREA, IMAGE), { x: 300, y: 155 });
  assert.deepEqual(resolveBackgroundPositionPx('left 10px top', AREA, IMAGE), { x: 10, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('left top 15px', AREA, IMAGE), { x: 0, y: 15 });
  // M1456 (CSS Backgrounds 3 §2.6 two-value semantics, canonical
  // values.mjs parseBackgroundPosition): "If two values are given, a
  // <length-percentage> as the first value represents the horizontal
  // position ... and as the second value represents the vertical position"
  // and "a combination of keyword and length or percentage cannot" be
  // reordered. `right 10px` is therefore x=right (span 300), y=10px —
  // NOT the 3-value edge-offset reading. `top 10px` / `bottom 20px` start
  // with a vertical keyword in the two-value form (invalid per the
  // <bg-position> grammar, which requires a horizontal component first in
  // the two-value alternative) and degrade to 0% 0%.
  assert.deepEqual(resolveBackgroundPositionPx('right 10px', AREA, IMAGE), { x: 300, y: 10 });
  assert.deepEqual(resolveBackgroundPositionPx('top 10px', AREA, IMAGE), { x: 0, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('bottom 20px', AREA, IMAGE), { x: 0, y: 0 });
  // Percentage offsets resolve against (area - image): right 10% -> 300 - 30.
  assert.deepEqual(resolveBackgroundPositionPx('right 10% bottom 0%', AREA, IMAGE), { x: 270, y: 160 });
  // Negative offsets push outward past the named edge.
  assert.deepEqual(resolveBackgroundPositionPx('right -10px bottom -5px', AREA, IMAGE), { x: 310, y: 165 });
  // `center` beside an edge keyword fills the other axis at 50%.
  assert.deepEqual(resolveBackgroundPositionPx('center right 10px', AREA, IMAGE), { x: 290, y: 80 });
  assert.deepEqual(resolveBackgroundPositionPx('right 10px center', AREA, IMAGE), { x: 290, y: 80 });
  // Tile rects agree end-to-end (the mission's headline example).
  assert.deepEqual(tilesFor({
    'background-size': '100px 40px',
    'background-position': 'right 10px bottom 5px',
    'background-repeat': 'no-repeat',
  }), [{ x: 290, y: 155, w: 100, h: 40 }]);
});

test('M1006 invalid 1-4 value mixes degrade to 0% 0% (never NaN/throw)', () => {
  const zero = { x: 0, y: 0 };
  // Same-axis keyword pairs.
  assert.deepEqual(resolveBackgroundPositionPx('left right', AREA, IMAGE), zero);
  assert.deepEqual(resolveBackgroundPositionPx('top bottom', AREA, IMAGE), zero);
  // `center center` is the one valid two-center pair (50%/50%).
  assert.deepEqual(resolveBackgroundPositionPx('center center', AREA, IMAGE), { x: 150, y: 80 });
  // M1456 (CSS Backgrounds 3 §2.6 examples): `10px top` is a valid
  // two-value pair (x=10px, y=top -> 10, 0); `10% center` is valid
  // (x=10% of the 300px span = 30, y=center = 80). `50% left` is invalid
  // ("center left is valid while 50% left is not"): a length/percentage
  // horizontal value cannot be paired with a horizontal keyword in the
  // vertical slot, so it degrades to 0% 0%.
  assert.deepEqual(resolveBackgroundPositionPx('10px top', AREA, IMAGE), { x: 10, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('50% left', AREA, IMAGE), zero);
  assert.deepEqual(resolveBackgroundPositionPx('10% center', AREA, IMAGE), { x: 30, y: 80 });
  // `left top 10px`: the offset attaches to `top` in the 3-value walk, so
  // this is x=left(0), y=top+10 legally? NO — CSS edge+offset pairs are
  // (edge, offset) sequentially; `left top 10px` parses as left(edge, no
  // offset) + top(edge, 10px offset): x=0, y=10. Pin the actual behavior
  // so a future rewrite cannot silently change it.
  assert.deepEqual(resolveBackgroundPositionPx('left top 10px', AREA, IMAGE), { x: 0, y: 10 });
  // Unknown keywords degrade.
  assert.deepEqual(resolveBackgroundPositionPx('nowhere fast', AREA, IMAGE), zero);
  assert.deepEqual(resolveBackgroundPositionPx('sideways', AREA, IMAGE), zero);
  // Arity overflow (>=5 tokens) degrades.
  assert.deepEqual(resolveBackgroundPositionPx('left 1px top 2px bottom', AREA, IMAGE), zero);
});

// ---------------------------------------------------------------------------
// (e) origin vs clip boxes: positioning area vs painting area
// ---------------------------------------------------------------------------

test('M1006 background-origin sets the positioning area, clip the painting area', () => {
  const box = { x: 0, y: 0, w: 400, h: 200 };
  // Border 10px, padding 20px: padding-box = inset 10 (380x180 at 10,10),
  // content-box = inset 30 (340x140 at 30,30), border-box = the full box.
  const geometry = geometryFrom({
    'background-size': '100px 40px',
    'background-position': '0% 0%',
    'background-repeat': 'no-repeat',
    'background-origin': 'content-box',
    'background-clip': 'padding-box',
    padding: '20px',
    'border-width': '10px',
  });
  assert.equal(geometry.layers[0].origin, 'content-box');
  assert.equal(geometry.layers[0].clip, 'padding-box');
  assert.deepEqual(geometry.paddingInsets, { top: 20, right: 20, bottom: 20, left: 20 });
  assert.deepEqual(geometry.borderInsets, { top: 10, right: 10, bottom: 10, left: 10 });
  // Positioned relative to the CONTENT box (30,30) but painted only inside
  // the PADDING box (10,10,380x180) — the 100x40 tile at the content origin
  // is fully inside the padding box, so it stays verbatim.
  assert.deepEqual(resolveLayerTileRects(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT }),
    [{ x: 30, y: 30, w: 100, h: 40 }]);
  // resolveLayerImageGeometry reports the (unclipped) positioned rect.
  const resolved = resolveLayerImageGeometry(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT });
  assert.deepEqual(resolved.area, { x: 30, y: 30, w: 340, h: 140 });
  assert.deepEqual(resolved.imageRect, { x: 30, y: 30, w: 100, h: 40 });

  // Origin border-box + clip padding-box: positioned at the border-box
  // origin (0,0) but clipped to the padding box -> tile starts at (10,10).
  const clipped = geometryFrom({
    'background-size': '100px 40px',
    'background-position': '0% 0%',
    'background-repeat': 'no-repeat',
    'background-origin': 'border-box',
    'background-clip': 'padding-box',
    padding: '20px',
    'border-width': '10px',
  });
  assert.deepEqual(resolveLayerTileRects(box, clipped.layers[0], clipped, null, { viewport: VIEWPORT }),
    [{ x: 10, y: 10, w: 90, h: 30 }]);

  // Omitted origin/clip stay null in the record (the pinned M854 shape);
  // areaForBoxKeyword treats null as the CSS initials: origin padding-box,
  // clip border-box. Pin that a null-origin layer positions inside the
  // padding box (border inset) even though the record reads null.
  const defaults = geometryFrom({ 'background-size': 'cover' });
  assert.equal(defaults.layers[0].origin, null);
  assert.equal(defaults.layers[0].clip, null);
  const nullOrigin = geometryFrom({
    'background-size': '20px 10px',
    'background-position': '0% 0%',
    'background-repeat': 'no-repeat',
    'border-width': '10px',
  });
  assert.equal(nullOrigin.layers[0].origin, null);
  assert.equal(nullOrigin.layers[0].clip, null);
  // null origin => padding-box (border inset only): 20x10 at (10,10).
  assert.deepEqual(resolveLayerTileRects(box, nullOrigin.layers[0], nullOrigin, null, { viewport: VIEWPORT }),
    [{ x: 10, y: 10, w: 20, h: 10 }]);
  // A declared-but-invalid box keyword stays null (no silent default swap).
  const invalid = geometryFrom({
    'background-size': 'cover',
    'background-origin': 'margin-box',
    'background-clip': 'bogus',
  });
  assert.equal(invalid.layers[0].origin, null);
  assert.equal(invalid.layers[0].clip, null);
  // `text` clip is accepted (parseBackgroundBoxList allows it) and falls back
  // to the positioning area (text painting is out of this module's model).
  const textClip = geometryFrom({
    'background-size': '100px 40px',
    'background-repeat': 'no-repeat',
    'background-clip': 'text',
  });
  assert.equal(textClip.layers[0].clip, 'text');
  assert.deepEqual(resolveLayerTileRects(box, textClip.layers[0], textClip, null, { viewport: VIEWPORT }),
    [{ x: 0, y: 0, w: 100, h: 40 }]);
});

test('M1006 repeat origins anchor at the positioned image, extending both ways', () => {
  // Fixed 100x40 tile positioned at 50% 50% (150, 80) inside 400x200: repeat
  // extends backwards from the origin, so the first visible tile is clipped
  // at the box corner.
  const tiles = tilesFor({
    'background-size': '100px 40px',
    'background-position': '50% 50%',
  });
  // x origins: ...,-50,50,150,250,350 -> clipped starts 0,50,150,250,350.
  // y origins: ...,0,40,80,120,160 -> starts 0,40,80,120,160.
  assert.equal(tiles.length, 5 * 5);
  assert.deepEqual(tiles[0], { x: 0, y: 0, w: 50, h: 40 });
  assert.deepEqual(tiles[12], { x: 150, y: 80, w: 100, h: 40 });
  assert.deepEqual(tiles[24], { x: 350, y: 160, w: 50, h: 40 });
});

// ---------------------------------------------------------------------------
// Degenerate boxes never NaN, never throw, follow documented degradations
// ---------------------------------------------------------------------------

test('M1006 zero-sized and hostile dimensions degrade without NaN or a draw', () => {
  // Zero area: cover/contain and auto all resolve to a 0 size (no draw).
  assert.deepEqual(resolveBackgroundSizePx('cover', { w: 0, h: 0 }, { width: 10, height: 10 }), { w: 0, h: 0 });
  assert.deepEqual(resolveBackgroundSizePx('contain', { w: 0, h: 100 }, { width: 10, height: 10 }), { w: 0, h: 100 });
  assert.deepEqual(resolveBackgroundSizePx('auto', { w: 0, h: 0 }, null), { w: 0, h: 0 });
  assert.deepEqual(resolveBackgroundSizePx('50%', { w: NaN, h: Infinity }, null), { w: 0, h: 0 });
  // A zero-sized explicit axis paints nothing downstream.
  assert.deepEqual(resolveBackgroundSizePx('0px 40px', AREA, { width: 200, height: 50 }), { w: 0, h: 40 });
  // Position on a zero area: the percentage span (0 - image) is negative, so
  // 50% of a negative span is still finite (no NaN) — the documented
  // degradation is "never NaN", not a pinned 0. A non-finite image size counts
  // as 0, and a non-finite area sanitizes to 0, giving exact 0 offsets.
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', { w: 0, h: 0 }, IMAGE), { x: -50, y: -20 });
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', { w: NaN, h: 0 }, { w: NaN, h: 0 }), { x: 0, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('right 10px bottom', { w: NaN, h: 0 }, { w: NaN, h: 0 }), { x: -10, y: 0 });
  // Tile resolution: empty box -> null (no geometry); empty size -> []
  // (paints nothing); empty positioning area -> [].
  const sized = geometryFrom({
    'background-size': '100px 40px',
    'background-repeat': 'no-repeat',
    padding: '20px',
    'border-width': '10px',
  });
  assert.equal(resolveLayerTileRects({ x: 0, y: 0, w: 0, h: 0 }, sized.layers[0], sized, null, { viewport: VIEWPORT }), null);
  assert.equal(resolveLayerTileRects({ x: 0, y: 0, w: NaN, h: 0 }, sized.layers[0], sized, null, { viewport: VIEWPORT }), null);
  assert.deepEqual(tilesFor({
    'background-size': '0px 10px',
    'background-repeat': 'no-repeat',
  }), []);
  assert.equal(resolveLayerImageGeometry({ x: 0, y: 0, w: 0, h: 0 }, sized.layers[0], sized, null, { viewport: VIEWPORT }), null);
  // Throwing getters never escape.
  const throwing = {};
  Object.defineProperty(throwing, 'w', { get() { throw new Error('hostile'); } });
  Object.defineProperty(throwing, 'h', { get() { throw new Error('hostile'); } });
  assert.doesNotThrow(() => resolveBackgroundSizePx('cover', throwing, null));
  assert.doesNotThrow(() => resolveBackgroundPositionPx('center', throwing, throwing));
  assert.deepEqual(resolveBackgroundSizePx('cover', throwing, null), { w: 0, h: 0 });
});
