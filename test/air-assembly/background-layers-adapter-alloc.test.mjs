// HOT3 (M795): hotpath allocation cut in
// `src/air-assembly/background-layers-adapter.mjs` — `adaptBackgroundLayersForPaint`
// no longer allocates the skip-index table on the fast path and skips the
// redundant `attachConicParamsToLayers` re-stamp pass for layers that were
// already stamped as paintable conic copies (or when no conic stamp is needed
// at all). Verifies output equivalence against the exported two-pass contract
// (`attachConicParamsToLayers(adaptBackgroundLayersForPaint(...))`), exact
// shapes, by-reference fast paths and ADR-037 fail-closed error propagation
// on throwing getters / revoked proxies (pure Node).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  attachConicParamsToLayers,
} from '../../src/air-assembly/background-layers-adapter.mjs';

function linearLayer() {
  return {
    type: 'gradient',
    gradient: { type: 'linear', angle: 90, stops: [{ color: 'red', position: '0%' }, { color: 'blue', position: '100%' }] },
  };
}

function conicLayer() {
  return {
    type: 'gradient',
    gradient: {
      type: 'conic',
      kind: 'conic',
      from: '45deg',
      descriptor: 'from 45deg at center',
      repeating: true,
      stops: [
        { color: 'red', position: '0%' },
        { color: [0, 0, 1, 1], position: '120deg' },
      ],
    },
    backgroundRepeat: 'repeat-x',
    size: 'cover',
  };
}

function urlLayer() {
  return { type: 'url', url: 'card.png' };
}

test('HOT3 non-conic lists stay by reference and allocate no copy', () => {
  const layers = [linearLayer(), urlLayer()];
  const result = adaptBackgroundLayersForPaint(layers, new Map());
  assert.equal(result, layers);
  assert.equal(result[0], layers[0]);
  assert.equal(result[1], layers[1]);
});

test('HOT3 mixed conic list matches the two-pass attach contract exactly', () => {
  const layers = [linearLayer(), conicLayer(), urlLayer()];
  const vars = new Map([['--x', '10%']]);
  const result = adaptBackgroundLayersForPaint(layers, vars);
  const twoPass = attachConicParamsToLayers(adaptBackgroundLayersForPaint(layers, vars), vars);
  assert.notEqual(result, layers);
  assert.deepEqual(result, twoPass);
  // Index order preserved and layer count unchanged.
  assert.equal(result.length, 3);
  assert.equal(result[0].gradient.type, 'linear');
  assert.equal(result[2], layers[2]);
  // Conic copy carries the exact paintable shape.
  const conic = result[1];
  assert.equal(conic.type, 'gradient');
  assert.equal(conic.gradient.type, 'conic');
  assert.equal(conic.gradient.kind, 'conic');
  assert.equal(conic.gradient.repeating, false);
  assert.equal(conic.gradient.fromAngleDeg, 45);
  assert.equal(conic.gradient.angle, 45);
  assert.equal(conic.gradient.descriptor, 'from 45deg at center');
  assert.deepEqual(conic.conicStops, [
    { offset: 0, color: [0, 0, 0, 1] },
    { offset: 120 / 360, color: [0, 0, 1, 1] },
  ]);
  assert.equal(conic.conicResolved, true);
  assert.deepEqual(conic.backgroundRepeat, { x: 'repeat', y: 'no-repeat' });
  assert.equal(conic.size, 'cover');
  // Input untouched.
  assert.equal(layers[1].gradient.repeating, true);
  assert.equal(layers[1].conicStops, undefined);
});

test('HOT3 malformed conic marker is still stamped alongside a skipped conic layer', () => {
  const malformed = {
    type: 'gradient',
    gradient: { type: 'conic', stops: [] },
    backgroundRepeat: 'no-repeat',
  };
  const layers = [conicLayer(), malformed, urlLayer()];
  const result = adaptBackgroundLayersForPaint(layers, null);
  const twoPass = attachConicParamsToLayers(adaptBackgroundLayersForPaint(layers, null), null);
  assert.deepEqual(result, twoPass);
  assert.equal(result[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(result[1].gradient, malformed.gradient);
  assert.deepEqual(result[1].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.equal(result[0].conicStops.length, 2);
});

test('HOT3 ADR-037 throwing layer getter fails closed instead of marker fallback', () => {
  let fallbackSpies = 0;
  const legacyFallback = () => { fallbackSpies += 1; return { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null }; };
  const cause = new Error('boom-type-getter');
  const hostile = {};
  Object.defineProperty(hostile, 'type', { get() { throw cause; }, enumerable: true });
  const layers = [linearLayer(), hostile, conicLayer()];
  const runOrFallback = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err && err.code === 'ERR_BACKGROUND_LAYER_ADAPTER') throw err;
      return legacyFallback();
    }
  };
  assert.throws(
    () => runOrFallback(() => adaptBackgroundLayersForPaint(layers, null)),
    (err) => {
      assert.equal(err.name, 'BackgroundLayerAdapterError');
      assert.equal(err.code, 'ERR_BACKGROUND_LAYER_ADAPTER');
      assert.equal(err.cause, cause);
      return true;
    },
  );
  assert.throws(
    () => runOrFallback(() => attachConicParamsToLayers([hostile], null)),
    (err) => err.code === 'ERR_BACKGROUND_LAYER_ADAPTER' && err.cause === cause,
  );
  assert.equal(fallbackSpies, 0);
});

test('HOT3 ADR-037 revoked proxy layer fails closed instead of null-gradient marker', () => {
  const revoked = Proxy.revocable({ type: 'gradient', gradient: { type: 'conic', stops: [] } }, {});
  revoked.revoke();
  const layers = [linearLayer(), revoked.proxy];
  assert.throws(
    () => adaptBackgroundLayersForPaint(layers, null),
    (err) => {
      assert.equal(err.code, 'ERR_BACKGROUND_LAYER_ADAPTER');
      assert.ok(err.cause instanceof TypeError);
      return true;
    },
  );
  assert.throws(
    () => adaptBackgroundLayersForPaint(revoked.proxy, null),
    (err) => err.code === 'ERR_BACKGROUND_LAYER_ADAPTER' && err.cause instanceof TypeError,
  );
});

test('HOT3 direct attachConicParamsToLayers export still stamps raw conic layers', () => {
  const layers = [conicLayer(), urlLayer()];
  const stamped = attachConicParamsToLayers(layers, {});
  assert.notEqual(stamped, layers);
  assert.equal(stamped[1], layers[1]);
  assert.deepEqual(stamped[0].conicStops, [
    { offset: 0, color: [0, 0, 0, 1] },
    { offset: 120 / 360, color: [0, 0, 1, 1] },
  ]);
  assert.equal(stamped[0].conicResolved, true);
  assert.deepEqual(stamped[0].backgroundRepeat, { x: 'repeat', y: 'no-repeat' });
  // Lists without conic layers pass through by reference.
  const plain = [urlLayer(), linearLayer()];
  assert.equal(attachConicParamsToLayers(plain, null), plain);
});

test('HOT3 adaptBoxExtrasForPaint keeps by-reference fast path and copy-on-rewrite', () => {
  const plain = { backgroundLayers: [linearLayer(), urlLayer()] };
  assert.equal(adaptBoxExtrasForPaint(plain, null), plain);
  const extras = { backgroundLayers: [conicLayer()], background_layers: [linearLayer()], padding: 4 };
  const adapted = adaptBoxExtrasForPaint(extras, null);
  assert.notEqual(adapted, extras);
  assert.equal(adapted.padding, 4);
  assert.equal('background_layers' in adapted, false);
  assert.equal(adapted.backgroundLayers[0].gradient.type, 'conic');
  assert.equal(adapted.backgroundLayers[0].conicStops.length, 2);
});
