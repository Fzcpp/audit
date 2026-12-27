import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  normalizeRadii,
  normalizeTintColor,
  computeBackdropComposite,
  computeBackdropMaskCoverage,
  backdropFilterPassPlan,
  shaderSources,
} from '../../src/air-composite/blur.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';

// M797 follow-ups (M769/M765/M746 lineage): ctx/callOpts scroll forwarding to
// the backdrop mask shift, algorithm-name trim parity, zero-radius circle
// coverage, normalizeRadii dimension validation, and the reference composite
// opacity clamp. Each test pins a gap reproduced against the pre-fix tree.

const SCROLLED_ITEM = {
  kind: 'BACKDROP_BLUR',
  bounds: [10, 20, 100, 80],
  blur: 5,
  resolvedClipPath: {
    type: 'polygon',
    points: [
      { x: 40, y: 60 },
      { x: 140, y: 60 },
      { x: 40, y: 140 },
    ],
  },
};
const SHIFTED_POINTS = [[10, 20], [110, 20], [10, 100]];

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

test('scroll forwarding: pass.composite ctx scrollX/scrollY shifts resolved mask geometry', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({
    viewport: { width: 400, height: 300 },
    scrollX: 30,
    scrollY: 40,
    plan: { items: [SCROLLED_ITEM] },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].mask.points, SHIFTED_POINTS);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('scroll forwarding: pipeline ctx and per-call scroll (incl. segment items) shift masks', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });

  const viaCtx = pipe.composite({
    viewport: { width: 400, height: 300 },
    scrollX: 30,
    scrollY: 40,
    plan: { items: [SCROLLED_ITEM] },
  });
  assert.equal(viaCtx.ok, true);
  assert.deepEqual(viaCtx.backdrop.items[0].mask.points, SHIFTED_POINTS);

  const viaCallOpts = pipe.composite(
    { viewport: { width: 400, height: 300 }, plan: { items: [SCROLLED_ITEM] } },
    { scrollX: 30, scrollY: 40 },
  );
  assert.equal(viaCallOpts.ok, true);
  assert.deepEqual(viaCallOpts.backdrop.items[0].mask.points, SHIFTED_POINTS);

  const viaSegment = pipe.composite(
    { viewport: { width: 400, height: 300 }, backdropItems: [SCROLLED_ITEM] },
    { scrollX: 30, scrollY: 40 },
  );
  assert.equal(viaSegment.ok, true);
  assert.deepEqual(viaSegment.backdrop.items[0].mask.points, SHIFTED_POINTS);

  // Non-finite scroll fails closed instead of painting at a NaN offset.
  assert.throws(() => pipe.composite(
    { viewport: { width: 400, height: 300 }, plan: { items: [SCROLLED_ITEM] } },
    { scrollX: NaN },
  ));
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('scroll forwarding: pipeline snapshot present honors per-call scroll', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const snap = pipe.snapshot({
    viewport: { width: 400, height: 300 },
    backdropItems: [SCROLLED_ITEM],
  });
  assert.equal(snap.ok, true);
  const res = snap.present(
    { viewport: { width: 400, height: 300 } },
    { scrollX: 30, scrollY: 40 },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.backdrop.items[0].mask.points, SHIFTED_POINTS);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('algorithm names: surrounding whitespace is trimmed like the direct plan helpers', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, algorithm: ' GAUSSIAN ' });
  assert.equal(pass.algorithm, 'gaussian');

  const plan = backdropFilterPassPlan({
    rect: [0, 0, 10, 10],
    viewportWidth: 100,
    viewportHeight: 100,
    algorithm: ' kawase ',
  });
  assert.equal(plan.algorithm, 'kawase');

  const res = pass.apply({
    viewport: { width: 400, height: 300 },
    items: [{ ...SCROLLED_ITEM, algorithm: ' Gaussian ' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].algorithm, 'gaussian');
  assert.equal(env.errors.length, 0);

  // Genuinely unknown names still fail closed at both layers.
  assert.throws(() => createBackdropBlurPass({ gl: env.gl, fboPool: pool, algorithm: ' bogus ' }));
  assert.throws(() => backdropFilterPassPlan({
    rect: [0, 0, 10, 10],
    viewportWidth: 100,
    viewportHeight: 100,
    algorithm: 'bogus',
  }), RangeError);
});

test('zero-radius circle mask paints nothing (JS coverage and shader guard)', () => {
  const zero = { type: 'circle', center: { x: 50, y: 50 }, radius: 0 };
  assert.equal(computeBackdropMaskCoverage(zero, 50, 50), 0, 'center is not painted');
  assert.equal(computeBackdropMaskCoverage(zero, 51, 50), 0);
  // A positive radius is unaffected.
  assert.equal(computeBackdropMaskCoverage({ ...zero, radius: 5 }, 50, 50), 1);
  assert.match(shaderSources.backdropCompositeFragment, /u_maskData\.z <= 0\.0/);
});

test('normalizeRadii rejects non-finite dimensions instead of returning NaN corners', () => {
  assert.throws(() => normalizeRadii(5, NaN, 10), RangeError);
  assert.throws(() => normalizeRadii(5, 10, Infinity), RangeError);
  assert.throws(() => normalizeRadii([8], 'x', 100), RangeError);
  assert.deepEqual(normalizeRadii(7, 100, 100), [7, 7, 7, 7]);
  // Zero dimensions stay valid (degenerate rects clamp radii to 0).
  assert.deepEqual(normalizeRadii(7, 0, 100), [0, 0, 0, 0]);
});

test('reference composite clamps opacity to [0, 1] like the shader uniform path', () => {
  const bg = [1, 0, 0, 1];
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: 1, opacity: 2 }),
    [1, 0, 0, 1],
  );
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: 1, opacity: -1 }),
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: 1, opacity: undefined }),
    [1, 0, 0, 1],
    'explicit undefined keeps the default opacity of 1',
  );
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: 1, opacity: 0.5 }),
    [0.5, 0, 0, 0.5],
  );
});

test('normalizeTintColor non-finite RGB degrades to 0 per channel (documented permissive edge)', () => {
  // M718 G2 fixed non-finite alpha (fail closed) and explicitly kept the RGB
  // behaviour: a garbage channel becomes 0 instead of poisoning the tint.
  assert.deepEqual(normalizeTintColor([NaN, 0, 0, 1]), [0, 0, 0, 1]);
  assert.deepEqual(normalizeTintColor([Infinity, 128, 0]), [0, 128 / 255, 0, 1]);
  assert.throws(() => normalizeTintColor([255, 0, 0, NaN]), RangeError);
});
