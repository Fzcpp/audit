import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL } from './helpers.mjs';
import * as passModule from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createBackdropBlurPass, computeBackdropBlurRegion } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const VIEWPORT = { width: 640, height: 480 };

function layerQuadItem(overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'backdrop-blur',
    nodeId: 7,
    bounds: [20, 30, 100, 80],
    rect: [20, 30, 100, 80],
    radius: [4, 8, 12, 16],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

test('M810: array-of-4 radii and scalar are parsed exactly; CSS string fails closed', () => {
  const arrayRegion = computeBackdropBlurRegion(layerQuadItem(), { scale: 1, viewport: VIEWPORT });
  assert.deepEqual(arrayRegion.radii, [4, 8, 12, 16], 'array of 4 numbers is read directly per corner');
  assert.deepEqual(arrayRegion.verticalRadii, [4, 8, 12, 16], 'circular input mirrors into vertical radii');

  const scalarRegion = computeBackdropBlurRegion(layerQuadItem({ radius: 6 }), { scale: 1, viewport: VIEWPORT });
  assert.deepEqual(scalarRegion.radii, [6, 6, 6, 6]);

  const clampedRegion = computeBackdropBlurRegion(layerQuadItem({ radius: [10, 50, 30, 60], bounds: [0, 0, 80, 40] }), { scale: 1, viewport: VIEWPORT });
  assert.deepEqual(clampedRegion.radii, [10, 20, 20, 20], 'radii still clamp to min(w,h)/2');

  assert.throws(
    () => computeBackdropBlurRegion(layerQuadItem({ radius: '4px 8px' }), { scale: 1, viewport: VIEWPORT }),
    (err) => err && err.code === passModule.BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
    'CSS radius strings are rejected fail-closed (resolved upstream to px numbers)',
  );
});

test('M810: LAYER_QUAD backdrop item draws deterministically across two consecutive apply calls', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const sourceTexture = env.gl.createTexture();
  sourceTexture.storage = { levels: 1, internalformat: env.gl.RGBA8, width: VIEWPORT.width, height: VIEWPORT.height };
  const calls = [];
  const executor = (opts) => {
    calls.push({ radius: opts.radius.slice(), region: opts.region.slice() });
    return { passCount: 1, drawCalls: 2 };
  };
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  const runOnce = () => pass.apply(
    { items: [layerQuadItem()] },
    { sourceTexture, viewport: VIEWPORT, blur: executor, tintColor: [0.1, 0.2, 0.3, 0.08] },
  );

  const first = runOnce();
  const second = runOnce();
  for (const [label, res] of [['first', first], ['second', second]]) {
    assert.equal(res.ok, true, `${label} apply ok`);
    assert.equal(res.itemCount, 1, `${label} matched one backdrop item`);
    assert.equal(res.appliedCount, 1, `${label} applied one item`);
    assert.equal(res.passCount, 1, `${label} pass count`);
    assert.equal(res.drawCalls, 2, `${label} draw call count`);
    assert.deepEqual(res.items[0].radius, [4, 8, 12, 16], `${label} item radius`);
  }
  assert.deepEqual(second.items[0].region, first.items[0].region, 'region is identical across calls');
  assert.deepEqual(second.items[0].bounds, first.items[0].bounds, 'bounds are identical across calls');
  assert.equal(calls.length, 2, 'executor invoked once per item per apply');
  assert.deepEqual(calls[0], calls[1], 'executor receives identical geometry on both calls');
});
