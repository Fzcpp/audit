// M580: background-geometry hot-path allocation/parse-cache determinism.
// Verifies the bounded keyword/length caches added to
// `src/air-assembly/background-geometry.mjs` never change resolved geometry:
// every tile rect / image rect field is strictly equal (tolerance 0) across
// repeated runs and across cache-warm vs fresh calls, and cached records are
// re-materialized so caller mutation cannot poison later results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  parseBackgroundPositionEntry,
  parseBackgroundRepeatEntry,
  parseBackgroundSizeEntry,
  parsePositionToken,
  resolveBackgroundGeometry,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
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
const BOX = { x: 0, y: 0, w: 300, h: 200 };
const NATURAL = { width: 100, height: 50 };

function geometryFrom(map, layerCount = 1) {
  return resolveBackgroundGeometry(new Map(Object.entries(map)), {
    layerCount,
    viewport: VIEWPORT,
  });
}

function tilesFor(map, natural = null, box = BOX, layerIndex = 0) {
  const geometry = geometryFrom(map, layerIndex + 1);
  return resolveLayerTileRects(
    box,
    geometry.layers[layerIndex],
    geometry,
    natural,
    { viewport: VIEWPORT },
  );
}

function assertRectsExact(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: expected tile array`);
  assert.equal(actual.length, expected.length, `${label}: tile count`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.deepEqual(actual[i], expected[i], `${label}[${i}]`);
    for (const key of ['x', 'y', 'w', 'h']) {
      assert.equal(actual[i][key], expected[i][key], `${label}[${i}].${key} strict`);
    }
  }
}

// ---------------------------------------------------------------------------
// cover / contain / percentage position / size combinations
// ---------------------------------------------------------------------------

test('M580 cover and contain tile rects are exact', () => {
  assertRectsExact(tilesFor({
    'background-size': 'contain',
    'background-position': 'center',
    'background-repeat': 'no-repeat',
  }, NATURAL), [{ x: 0, y: 25, w: 300, h: 150 }], 'contain-center');

  assertRectsExact(tilesFor({
    'background-size': 'cover',
    'background-position': 'right 10px bottom 5px',
    'background-repeat': 'no-repeat',
  }, { width: 50, height: 100 }), [{ x: 0, y: 0, w: 290, h: 195 }], 'cover-edge-offsets');

  assertRectsExact(tilesFor({
    'background-size': 'contain',
    'background-position': '50% 50%',
    'background-repeat': 'no-repeat',
  }, { width: 50, height: 100 }), [{ x: 100, y: 0, w: 100, h: 200 }], 'contain-percent-center');
});

test('M580 percentage position uses (area - image) * pct exactly', () => {
  assertRectsExact(tilesFor({
    'background-size': '50% 25%',
    'background-position': '25% 75%',
    'background-repeat': 'no-repeat',
  }), [{ x: 37.5, y: 112.5, w: 150, h: 50 }], 'pct-position');

  assertRectsExact(tilesFor({
    'background-size': '50% 25%',
    'background-position': '100% 100%',
    'background-repeat': 'no-repeat',
  }), [{ x: 150, y: 150, w: 150, h: 50 }], 'pct-position-end');
});

// ---------------------------------------------------------------------------
// multi-layer repeat / origin / clip combinations
// ---------------------------------------------------------------------------

test('M580 multi-layer repeat/origin/clip tile rects are exact', () => {
  const geometry = geometryFrom({
    'background-size': '100px 50px, cover, contain, 50% 25%',
    'background-position': 'center, right 10px bottom 5px, 50% 50%, 25% 75%',
    'background-repeat': 'repeat-x, no-repeat, repeat, space',
    'background-origin': 'padding-box, content-box, border-box, padding-box',
    'background-clip': 'border-box, padding-box, content-box, text',
  }, 4);
  assert.equal(geometry.layers.length, 4);

  assertRectsExact(
    resolveLayerTileRects(BOX, geometry.layers[0], geometry, NATURAL, { viewport: VIEWPORT }),
    [
      { x: 0, y: 75, w: 100, h: 50 },
      { x: 100, y: 75, w: 100, h: 50 },
      { x: 200, y: 75, w: 100, h: 50 },
    ],
    'layer0-repeat-x',
  );
  assertRectsExact(
    resolveLayerTileRects(BOX, geometry.layers[1], geometry, NATURAL, { viewport: VIEWPORT }),
    [{ x: 0, y: 0, w: 290, h: 195 }],
    'layer1-cover-no-repeat',
  );
  assertRectsExact(
    resolveLayerTileRects(BOX, geometry.layers[2], geometry, NATURAL, { viewport: VIEWPORT }),
    [
      { x: 0, y: 0, w: 300, h: 25 },
      { x: 0, y: 25, w: 300, h: 150 },
      { x: 0, y: 175, w: 300, h: 25 },
    ],
    'layer2-contain-repeat',
  );
  assertRectsExact(
    resolveLayerTileRects(BOX, geometry.layers[3], geometry, NATURAL, { viewport: VIEWPORT }),
    [
      { x: 0, y: 0, w: 150, h: 50 },
      { x: 150, y: 0, w: 150, h: 50 },
      { x: 0, y: 50, w: 150, h: 50 },
      { x: 150, y: 50, w: 150, h: 50 },
      { x: 0, y: 100, w: 150, h: 50 },
      { x: 150, y: 100, w: 150, h: 50 },
      { x: 0, y: 150, w: 150, h: 50 },
      { x: 150, y: 150, w: 150, h: 50 },
    ],
    'layer3-space',
  );
});

test('M580 content-box origin + padding-box clip with insets is exact', () => {
  const box = { x: 10, y: 20, w: 300, h: 200 };
  const map = {
    'background-size': '100px 50px',
    'background-position': '0% 0%',
    'background-repeat': 'no-repeat',
    'background-origin': 'content-box',
    'background-clip': 'padding-box',
    'border-width': '1px 2px 3px 4px',
    'padding': '5px 6px 7px 8px',
  };
  const geometry = geometryFrom(map);
  assert.deepEqual(geometry.borderInsets, { top: 1, right: 2, bottom: 3, left: 4 });
  assert.deepEqual(geometry.paddingInsets, { top: 5, right: 6, bottom: 7, left: 8 });

  assertRectsExact(
    resolveLayerTileRects(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT }),
    [{ x: 22, y: 26, w: 100, h: 50 }],
    'content-origin',
  );

  const resolved = resolveLayerImageGeometry(box, geometry.layers[0], geometry, null, { viewport: VIEWPORT });
  assert.deepEqual(resolved.area, { x: 22, y: 26, w: 280, h: 184 });
  assert.deepEqual(resolved.imageSize, { w: 100, h: 50 });
  assert.deepEqual(resolved.imageRect, { x: 22, y: 26, w: 100, h: 50 });
  assert.deepEqual(resolved.repeat, { x: 'no-repeat', y: 'no-repeat' });
});

// ---------------------------------------------------------------------------
// determinism: repeated runs are strictly field-identical
// ---------------------------------------------------------------------------

test('M580 repeated resolutions are strictly identical (tolerance 0)', () => {
  const map = {
    'background-size': 'cover, contain, 50% 25%, 100px 50px',
    'background-position': 'center, 25% 75%, right 10px bottom 5px, 0% 0%',
    'background-repeat': 'repeat-x, no-repeat, repeat, space',
    'background-origin': 'padding-box, content-box, border-box, padding-box',
    'background-clip': 'border-box, padding-box, content-box, text',
    'border-width': '1px 2px 3px 4px',
    'padding': '5px 6px 7px 8px',
  };
  const runOnce = () => {
    const geometry = geometryFrom(map, 4);
    return geometry.layers.map((layer) => ({
      rects: resolveLayerTileRects(BOX, layer, geometry, NATURAL, { viewport: VIEWPORT }),
      image: resolveLayerImageGeometry(BOX, layer, geometry, NATURAL, { viewport: VIEWPORT }),
      repeat: parseBackgroundRepeatEntry(layer.repeat?.x === 'repeat' ? 'repeat-x' : 'no-repeat'),
    }));
  };
  const first = JSON.stringify(runOnce());
  for (let i = 0; i < 5; i += 1) {
    assert.equal(JSON.stringify(runOnce()), first, `run ${i + 1}`);
  }
  // Cache-warm and fresh-map calls agree field by field.
  assert.equal(JSON.stringify(runOnce()), first, 'cache-warm run');
});

// ---------------------------------------------------------------------------
// cache isolation: fresh records, no mutation poisoning, bounded, fail-closed
// ---------------------------------------------------------------------------

test('M580 cached keyword parses return fresh records (no shared mutable state)', () => {
  const r1 = parseBackgroundRepeatEntry('repeat-x');
  r1.x = 'bogus';
  r1.y = 'bogus';
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-x'), { x: 'repeat', y: 'no-repeat' });

  const geometry1 = geometryFrom({
    'background-size': 'cover',
    'background-position': 'center',
    'background-repeat': 'repeat-x',
    'background-origin': 'content-box',
    'background-clip': 'padding-box',
  });
  geometry1.layers[0].repeat.x = 'poison';
  geometry1.layers[0].origin = 'poison';
  geometry1.layers[0].clip = 'poison';
  geometry1.layers[0].size.kind = 'poison';
  geometry1.layers[0].position.x.keyword = 'poison';
  const geometry2 = geometryFrom({
    'background-size': 'cover',
    'background-position': 'center',
    'background-repeat': 'repeat-x',
    'background-origin': 'content-box',
    'background-clip': 'padding-box',
  });
  assert.deepEqual(geometry2.layers[0].repeat, { x: 'repeat', y: 'no-repeat' });
  assert.equal(geometry2.layers[0].origin, 'content-box');
  assert.equal(geometry2.layers[0].clip, 'padding-box');
  assert.deepEqual(geometry2.layers[0].size, { kind: 'cover' });
  assert.deepEqual(geometry2.layers[0].position, {
    x: { type: 'keyword', keyword: 'center', offset: null },
    y: { type: 'keyword', keyword: 'center', offset: null },
  });
});

test('M580 keyword caches stay bounded (1024) and still parse correctly after eviction', () => {
  for (let i = 0; i < 1500; i += 1) {
    const text = `${' '.repeat(i % 16)}repeat-x`;
    assert.deepEqual(parseBackgroundRepeatEntry(text), { x: 'repeat', y: 'no-repeat' }, `repeat ${i}`);
  }
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-x'), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('space no-repeat'), { x: 'space', y: 'no-repeat' });

  // Distinct origin/clip lists beyond the cache bound still resolve identically.
  for (let i = 0; i < 1200; i += 1) {
    const geometry = geometryFrom({
      'background-origin': i % 2 === 0 ? 'content-box' : 'padding-box',
      'background-clip': i % 2 === 0 ? 'text' : 'border-box',
    });
    assert.equal(geometry.layers[0].origin, i % 2 === 0 ? 'content-box' : 'padding-box');
    assert.equal(geometry.layers[0].clip, i % 2 === 0 ? 'text' : 'border-box');
  }
});

test('M580 warm caches never bypass unbound fail-closed', () => {
  const size = parseBackgroundSizeEntry('10px 20%');
  assert.equal(size.kind, 'length');
  const position = parseBackgroundPositionEntry('50% 50%');
  assert.equal(position.x.type, 'length');
  assert.equal(parsePositionToken('10px').type, 'length');

  const prior = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(null);
  try {
    const isUnbound = (err) => err instanceof ValueCoreAdapterError && err.reason === 'adapter-unbound';
    assert.throws(() => parseBackgroundPositionEntry('50% 50%'), isUnbound);
    assert.throws(() => parsePositionToken('10px'), isUnbound);
    assert.throws(() => parseBackgroundSizeEntry('10px 20%'), isUnbound);
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});
