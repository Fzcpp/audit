// HOT20: hotpath allocation/reuse optimization for
// `src/air-assembly/background-layers-adapter.mjs`:
//  - `backgroundLayerPaintOrder` memoizes reverse index tables for the common
//    small layer counts and returns a fresh copy per call;
//  - `normalizeBackgroundRepeatEntry` resolves single axis keywords through a
//    canonical map instead of trim/lowercase/Set chain per axis.
// Verifies functional equivalence, cache isolation against caller mutation and
// ADR-037 fail-closed propagation on throwing getters (pure Node, no browser).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  adaptBackgroundLayersForPaint,
  backgroundLayerPaintOrder,
  isConicGradientLayer,
  normalizeBackgroundRepeatEntry,
} from '../../src/air-assembly/background-layers-adapter.mjs';

function referencePaintOrder(layerCount) {
  const count = typeof layerCount === 'number' && Number.isFinite(layerCount)
    && layerCount > 0 ? Math.floor(layerCount) : 0;
  const order = [];
  for (let i = count - 1; i >= 0; i -= 1) order.push(i);
  return order;
}

test('HOT20 backgroundLayerPaintOrder matches reference for small and large counts', () => {
  for (let count = 0; count <= 40; count += 1) {
    assert.deepEqual(backgroundLayerPaintOrder(count), referencePaintOrder(count));
  }
  assert.deepEqual(backgroundLayerPaintOrder(0), []);
  assert.deepEqual(backgroundLayerPaintOrder(1), [0]);
  assert.deepEqual(backgroundLayerPaintOrder(3), [2, 1, 0]);
  assert.deepEqual(backgroundLayerPaintOrder(17), referencePaintOrder(17));
});

test('HOT20 backgroundLayerPaintOrder degrades errant inputs to empty order', () => {
  for (const input of [undefined, null, NaN, Infinity, -Infinity, -1, -0.5, '2', {}, []]) {
    assert.deepEqual(backgroundLayerPaintOrder(input), []);
  }
  assert.deepEqual(backgroundLayerPaintOrder(2.9), [1, 0]);
});

test('HOT20 backgroundLayerPaintOrder returns isolated copies (mutation cannot poison cache)', () => {
  const first = backgroundLayerPaintOrder(4);
  assert.deepEqual(first, [3, 2, 1, 0]);
  first.reverse();
  first.push(99);
  first.length = 1;
  const second = backgroundLayerPaintOrder(4);
  assert.deepEqual(second, [3, 2, 1, 0]);
  const third = backgroundLayerPaintOrder(4);
  assert.notEqual(second, third);
  assert.deepEqual(third, [3, 2, 1, 0]);
  // A different count is unaffected by the tampered table.
  assert.deepEqual(backgroundLayerPaintOrder(3), [2, 1, 0]);
});

test('HOT20 normalizeBackgroundRepeatEntry keeps single/dual keyword semantics', () => {
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'repeat' }), { x: 'repeat', y: 'repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'no-repeat' }), { x: 'no-repeat', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'round' }), { x: 'round', y: 'round' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'space' }), { x: 'space', y: 'space' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'repeat-x' }), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'repeat-y' }), { x: 'no-repeat', y: 'repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'REPEAT-Y' }), { x: 'no-repeat', y: 'repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: '  Repeat-X  ' }), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'space no-repeat' }), { x: 'space', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'REPEAT-X no-repeat' }), null);
  assert.equal(normalizeBackgroundRepeatEntry({ repeat: 'bogus' }), null);
  assert.equal(normalizeBackgroundRepeatEntry({ repeat: 'repeat bogus' }), null);
  assert.equal(normalizeBackgroundRepeatEntry({ repeat: '' }), null);
});

test('HOT20 normalizeBackgroundRepeatEntry keeps axis-record semantics incl. aliases', () => {
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'no-repeat', y: 'REPEAT' } }),
    { x: 'no-repeat', y: 'repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'repeat-x', y: 'repeat-y' } }),
    { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'ROUND', y: ' space ' } }),
    { x: 'round', y: 'space' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'round' } }),
    { x: 'round', y: 'round' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { y: 'space' } }),
    { x: 'space', y: 'space' });
  // Bogus axis degrades to CSS initial, never copies the sibling (M1039).
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'bogus', y: 'space' } }),
    { x: 'repeat', y: 'space' });
  assert.equal(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'sideways', y: 3 } }), null);
  assert.equal(normalizeBackgroundRepeatEntry({}), null);
  assert.equal(normalizeBackgroundRepeatEntry(null), null);
  assert.equal(normalizeBackgroundRepeatEntry('repeat'), null);
});

test('HOT20 normalizeBackgroundRepeatEntry returns fresh records per call', () => {
  const layer = { repeat: 'repeat-x' };
  const a = normalizeBackgroundRepeatEntry(layer);
  const b = normalizeBackgroundRepeatEntry(layer);
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  a.x = 'space';
  a.y = 'round';
  assert.deepEqual(normalizeBackgroundRepeatEntry(layer), { x: 'repeat', y: 'no-repeat' });
  const axisLayer = { backgroundRepeat: { x: 'no-repeat', y: 'repeat' } };
  const c = normalizeBackgroundRepeatEntry(axisLayer);
  c.x = 'bogus';
  assert.deepEqual(normalizeBackgroundRepeatEntry(axisLayer), { x: 'no-repeat', y: 'repeat' });
});

test('HOT20 ADR-037 throwing repeat getters fail closed instead of null fallback', () => {
  let fallbackCalls = 0;
  const noFallback = () => { fallbackCalls += 1; return null; };
  const cause = new Error('boom-repeat-getter');
  const hostile = {
    get repeat() { throw cause; },
  };
  assert.throws(
    () => normalizeBackgroundRepeatEntry(hostile),
    (err) => err.code === 'ERR_BACKGROUND_LAYER_ADAPTER' && err.cause === cause,
  );
  const hostileAxis = {};
  Object.defineProperty(hostileAxis, 'x', { get() { throw cause; }, enumerable: true });
  Object.defineProperty(hostileAxis, 'y', { get() { throw cause; }, enumerable: true });
  assert.throws(
    () => normalizeBackgroundRepeatEntry({ backgroundRepeat: hostileAxis }),
    (err) => err.code === 'ERR_BACKGROUND_LAYER_ADAPTER' && err.cause === cause,
  );
  assert.throws(
    () => adaptBackgroundLayersForPaint([hostile]),
    (err) => err.code === 'ERR_BACKGROUND_LAYER_ADAPTER' && err.cause === cause,
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(typeof noFallback, 'function');
});

test('HOT20 adaptBackgroundLayersForPaint preserves multi-layer order and fields', () => {
  const layers = [
    { type: 'gradient', gradient: { type: 'linear', stops: [{ color: 'red' }, { color: 'blue' }] }, repeat: 'no-repeat' },
    { type: 'url', url: 'a.png', repeat: 'repeat-x', backgroundRepeat: { x: 'repeat-x', y: 'no-repeat' } },
    { type: 'gradient', gradient: { kind: 'conic', stops: [] }, backgroundRepeat: { x: 'round', y: 'space' } },
  ];
  const snapshot = JSON.parse(JSON.stringify(layers));
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.equal(Array.isArray(adapted), true);
  assert.equal(adapted.length, 3);
  assert.deepEqual(layers, snapshot);
  assert.equal(isConicGradientLayer(layers[0]), false);
  assert.equal(isConicGradientLayer(layers[2]), true);
  // Non-conic layers pass through in order with all fields intact.
  assert.equal(adapted[0].type, 'gradient');
  assert.equal(adapted[0].gradient.type, 'linear');
  assert.equal(adapted[0].repeat, 'no-repeat');
  assert.deepEqual(adapted[0].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.equal(adapted[1].type, 'url');
  assert.equal(adapted[1].url, 'a.png');
  assert.equal(adapted[1].repeat, 'repeat-x');
  assert.deepEqual(adapted[1].backgroundRepeat, { x: 'repeat', y: 'no-repeat' });
  // Conic layer keeps its fields and gets normalized repeat carried over.
  assert.equal(adapted[2].type, 'conic-gradient');
  assert.deepEqual(adapted[2].gradient, { kind: 'conic', stops: [] });
  assert.deepEqual(adapted[2].backgroundRepeat, { x: 'round', y: 'space' });
  // Deterministic across repeated calls.
  assert.deepEqual(adaptBackgroundLayersForPaint(layers), adapted);
});
