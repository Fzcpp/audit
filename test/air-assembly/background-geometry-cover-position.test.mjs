// M1371: background-geometry draw rect/size for `background-size` /
// `background-position` — cover/contain uniform scaling, the CSS percentage
// position formula (area - image) * pct (never area * pct), exact px offsets,
// and two-value keyword shorthand mapping. Pure Node, no browser.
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
const BOX = { x: 0, y: 0, w: 400, h: 200 };
const NATURAL = { width: 200, height: 200 };

function geometryFrom(map, layerCount = 1) {
  return resolveBackgroundGeometry(new Map(Object.entries(map)), { layerCount, viewport: VIEWPORT });
}

function layerGeometry(map, box, natural, ctx = { viewport: VIEWPORT }) {
  const geometry = geometryFrom(map);
  return {
    geometry,
    resolved: resolveLayerImageGeometry(box, geometry.layers[0], geometry, natural, ctx),
  };
}

test('M1371 cover scales uniformly and centers the overflowed image', () => {
  // 200x200 intrinsic in a 400x200 box: cover takes max(400/200, 200/200) = 2
  // on BOTH axes -> 400x400, never a 400x200 stretch.
  const size = resolveBackgroundSizePx('cover', BOX, NATURAL);
  assert.deepEqual(size, { w: 400, h: 400 });
  assert.equal(size.w / NATURAL.width, size.h / NATURAL.height, 'uniform scale keeps the aspect ratio');
  assert.deepEqual(resolveBackgroundSizePx(parseBackgroundSizeEntry('cover'), BOX, NATURAL), { w: 400, h: 400 });

  // 50% 50%: x span 400-400 = 0 -> 0 (not -0); y span 200-400 = -200 -> -100.
  const offset = resolveBackgroundPositionPx('50% 50%', BOX, size);
  assert.equal(offset.x, 0);
  assert.ok(Object.is(offset.x, 0), 'centered x is positive zero');
  assert.equal(offset.y, -100);

  const { resolved } = layerGeometry({
    'background-size': 'cover',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  }, BOX, NATURAL);
  assert.deepEqual(resolved.area, { x: 0, y: 0, w: 400, h: 200 });
  assert.deepEqual(resolved.imageSize, { w: 400, h: 400 });
  assert.deepEqual(resolved.imageRect, { x: 0, y: -100, w: 400, h: 400 });
  assert.equal(resolved.imageRect.w / NATURAL.width, resolved.imageRect.h / NATURAL.height);
});

test('M1371 contain scales uniformly inside the box and centers the letterbox', () => {
  // min(400/200, 200/200) = 1 -> 200x200 inside 400x200.
  const size = resolveBackgroundSizePx('contain', BOX, NATURAL);
  assert.deepEqual(size, { w: 200, h: 200 });
  assert.equal(size.w / NATURAL.width, size.h / NATURAL.height);
  assert.deepEqual(resolveBackgroundSizePx(parseBackgroundSizeEntry('contain'), BOX, NATURAL), { w: 200, h: 200 });

  // (400-200)*0.5 = 100, (200-200)*0.5 = 0.
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', BOX, size), { x: 100, y: 0 });

  const { geometry, resolved } = layerGeometry({
    'background-size': 'contain',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  }, BOX, NATURAL);
  assert.deepEqual(resolved.imageRect, { x: 100, y: 0, w: 200, h: 200 });
  assert.deepEqual(
    resolveLayerTileRects(BOX, geometry.layers[0], geometry, NATURAL, { viewport: VIEWPORT }),
    [{ x: 100, y: 0, w: 200, h: 200 }],
  );
});

test('M1371 percentage position uses (container - image) * pct, never container * pct', () => {
  // 100px image in a 300px box: 50% = (300-100)*0.5 = 100, NOT 300*0.5 = 150.
  const area = { w: 300, h: 300 };
  const image = { w: 100, h: 100 };
  const center = resolveBackgroundPositionPx('50% 50%', area, image);
  assert.deepEqual(center, { x: 100, y: 100 });
  assert.notDeepEqual(center, { x: 150, y: 150 });
  assert.deepEqual(resolveBackgroundPositionPx(parseBackgroundPositionEntry('50% 50%'), area, image), { x: 100, y: 100 });
  // Distinct axes pin each axis independently: (300-100)*0.5 = 100, (300-100)*0.25 = 50.
  assert.deepEqual(resolveBackgroundPositionPx('50% 25%', area, image), { x: 100, y: 50 });
  // Edge percentages: 0% -> start edge, 100% -> container - image = 200.
  assert.deepEqual(resolveBackgroundPositionPx('0% 0%', area, image), { x: 0, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('100% 100%', area, image), { x: 200, y: 200 });

  const tileBox = { x: 0, y: 0, w: 300, h: 300 };
  const { geometry, resolved } = layerGeometry({
    'background-size': '100px 100px',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  }, tileBox, null);
  assert.deepEqual(resolved.imageRect, { x: 100, y: 100, w: 100, h: 100 });
  assert.deepEqual(
    resolveLayerTileRects(tileBox, geometry.layers[0], geometry, null, { viewport: VIEWPORT }),
    [{ x: 100, y: 100, w: 100, h: 100 }],
  );
  const edge = layerGeometry({
    'background-size': '100px 100px',
    'background-position': '100% 100%',
    'background-repeat': 'no-repeat',
  }, tileBox, null);
  assert.deepEqual(edge.resolved.imageRect, { x: 200, y: 200, w: 100, h: 100 });
});

test('M1371 px position values resolve exactly', () => {
  const area = { w: 300, h: 300 };
  const image = { w: 100, h: 100 };
  assert.deepEqual(resolveBackgroundPositionPx('10px 20px', area, image), { x: 10, y: 20 });
  const entry = parseBackgroundPositionEntry('10px 20px');
  assert.equal(entry.x.type, 'length');
  assert.equal(entry.y.type, 'length');
  assert.deepEqual(resolveBackgroundPositionPx(entry, area, image), { x: 10, y: 20 });

  const box = { x: 0, y: 0, w: 300, h: 300 };
  const { geometry, resolved } = layerGeometry({
    'background-size': '100px 100px',
    'background-position': '10px 20px',
    'background-repeat': 'no-repeat',
  }, box, null);
  assert.deepEqual(resolved.imageRect, { x: 10, y: 20, w: 100, h: 100 });
  assert.deepEqual(
    resolveLayerTileRects(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT }),
    [{ x: 10, y: 20, w: 100, h: 100 }],
  );
});

test('M1371 two-value keyword shorthand maps right to 100% x and bottom to 100% y', () => {
  const area = { w: 300, h: 300 };
  const image = { w: 100, h: 100 };
  // Parser keeps the axis mapping explicit: right is x, bottom is y.
  assert.deepEqual(parseBackgroundPositionEntry('right bottom'), {
    x: { type: 'keyword', keyword: 'right', offset: null },
    y: { type: 'keyword', keyword: 'bottom', offset: null },
  });
  assert.deepEqual(parseBackgroundPositionEntry('left top'), {
    x: { type: 'keyword', keyword: 'left', offset: null },
    y: { type: 'keyword', keyword: 'top', offset: null },
  });

  assert.deepEqual(resolveBackgroundPositionPx('left top', area, image), { x: 0, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('top left', area, image), { x: 0, y: 0 });
  // right -> (300-100) = 200; bottom -> (300-100) = 200.
  assert.deepEqual(resolveBackgroundPositionPx('right bottom', area, image), { x: 200, y: 200 });
  assert.deepEqual(resolveBackgroundPositionPx('bottom right', area, image), { x: 200, y: 200 });
  assert.deepEqual(resolveBackgroundPositionPx('right top', area, image), { x: 200, y: 0 });
  assert.deepEqual(resolveBackgroundPositionPx('left bottom', area, image), { x: 0, y: 200 });
  // Keyword shorthand agrees with the equivalent percentages.
  assert.deepEqual(
    resolveBackgroundPositionPx('right bottom', area, image),
    resolveBackgroundPositionPx('100% 100%', area, image),
  );
  assert.deepEqual(
    resolveBackgroundPositionPx('left top', area, image),
    resolveBackgroundPositionPx('0% 0%', area, image),
  );

  const box = { x: 0, y: 0, w: 300, h: 300 };
  const shorthand = layerGeometry({
    'background-size': '100px 100px',
    'background-position': 'right bottom',
    'background-repeat': 'no-repeat',
  }, box, null);
  assert.deepEqual(shorthand.resolved.imageRect, { x: 200, y: 200, w: 100, h: 100 });
  assert.deepEqual(
    resolveLayerTileRects(box, shorthand.geometry.layers[0], shorthand.geometry, null, { viewport: VIEWPORT }),
    [{ x: 200, y: 200, w: 100, h: 100 }],
  );
});
