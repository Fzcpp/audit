import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SEC_ENV_BIND_TYPE,
  ENV_BIND_STRIDE,
  ENV_BIND_FIELDS,
  BIND_FLAGS,
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  createEnvState,
  computeEnvMaskFromMediaQueries,
  evaluateMediaQuery,
  compileMediaQuery,
} from '../../src/viewport-env/env-state.mjs';

test('SEC_ENV_BIND (0x0001) constants and field order match spec §8.4/§8.5', () => {
  assert.equal(SEC_ENV_BIND_TYPE, 0x0001);
  assert.equal(ENV_BIND_STRIDE, 32);
  assert.deepEqual(ENV_BIND_FIELDS, [
    'bindFlags', 'layoutDprBits', 'renderScaleBits', 'viewportWidthBits',
    'viewportHeightBits', 'rootFontPxBits', 'baselineOffBits', 'reserved',
  ]);
  assert.deepEqual(BIND_FLAGS, {
    BIND_LOGIC_DPR: 1,
    BIND_RENDER_SCALE: 2,
    BIND_VIEWPORT_WH: 4,
    BIND_ROOT_FONT_PX: 8,
    STRICT_FONT_PROFILE: 16,
  });
});

test('compileMediaQuery precompiles once per query and hot evaluation does not re-parse strings', () => {
  const env = createEnvState({ width: 600, height: 800 });
  const queries = ['(max-height: 850px) and (min-width: 400px)', '(hover: none)'];
  const compiled = queries.map((q) => compileMediaQuery(q));
  for (const entry of compiled) {
    assert.equal(Object.isFrozen(entry), true, 'compiled queries stay frozen');
    assert.ok(typeof entry.evaluate === 'function');
    assert.equal(typeof entry.mask, 'number');
  }
  assert.equal(compileMediaQuery(queries[0]), compiled[0], 'compile cache hit returns the same object');
  assert.equal(compileMediaQuery(queries[1]), compiled[1]);

  let parsedStrings = 0;
  const origStringSlice = String.prototype.slice;
  String.prototype.slice = function patchedSlice(...args) {
    parsedStrings += 1;
    return origStringSlice.apply(this, args);
  };
  try {
    env.setViewport({ height: 900 });
    env.setViewport({ width: 650 });
    env.setViewport({ height: 860 });
    for (const q of queries) {
      assert.equal(evaluateMediaQuery(q, env), Boolean(compileMediaQuery(q).evaluate(env)));
    }
  } finally {
    String.prototype.slice = origStringSlice;
  }
  assert.equal(parsedStrings, 0, 'cached evaluate/setViewport must not slice/parse query strings');
  assert.equal(compileMediaQuery(queries[0]), compiled[0], 'compiled identity survives hot path');
  assert.equal(compileMediaQuery(queries[1]), compiled[1]);
  assert.equal(evaluateMediaQuery(queries[0], env), false, 'height 860 exceeds the 850px max-height ceiling');
  assert.equal(evaluateMediaQuery(queries[1], env), false, '(hover: none) does not match a hover-capable env');
  assert.equal(evaluateMediaQuery(queries[0], env), Boolean(compiled[0].evaluate(env)));
  assert.equal(evaluateMediaQuery(queries[1], env), Boolean(compiled[1].evaluate(env)));
});

test('computeEnvMaskFromMediaQueries handles complex real-world 9-game media queries', () => {
  const cases = [
    ['(max-height: 720px) and (min-width: 981px)', ENV_H | ENV_W],
    ['(prefers-reduced-motion: reduce)', 1 << 6],
    ['(pointer: coarse), (hover: none)', (1 << 5) | (1 << 4)],
    ['(max-aspect-ratio: 4 / 3)', 1 << 8],
    ['(orientation: portrait)', 1 << 7],
  ];
  for (const [q, expected] of cases) {
    assert.equal(computeEnvMaskFromMediaQueries([q]), expected, q);
  }
  const combined = computeEnvMaskFromMediaQueries(cases.map(([q]) => q));
  assert.equal(combined & ENV_W, ENV_W);
  assert.equal(combined & ENV_H, ENV_H);
  assert.equal(combined & ENV_DPR, 0, 'none of these depend on DPR');
  assert.equal(combined & ENV_ROOT_PX, 0, 'none of these depend on rootPx');
});

test('evaluateMediaQuery boundary: square orientation is landscape per CSS spec', () => {
  const square = createEnvState({ width: 500, height: 500 });
  assert.equal(square.orientation, 'landscape');
  assert.equal(evaluateMediaQuery('(orientation: landscape)', square), true);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', square), false);
  const tall = createEnvState({ width: 499, height: 500 });
  assert.equal(tall.orientation, 'portrait');
  assert.equal(evaluateMediaQuery('(orientation: portrait)', tall), true);
});

test('evaluateMediaQuery live viewport changes flip the precompiled decisions without recompiling', () => {
  const env = createEnvState({ width: 400, height: 800, hover: 'hover', pointer: 'fine' });
  const widthQuery = compileMediaQuery('(min-width: 600px)');
  const hoverQuery = compileMediaQuery('(hover: none)');
  const pointerQuery = compileMediaQuery('(pointer: coarse)');
  assert.equal(evaluateMediaQuery(widthQuery, env), false);
  assert.equal(evaluateMediaQuery(hoverQuery, env), false);
  assert.equal(evaluateMediaQuery(pointerQuery, env), false);

  const bits = env.setViewport({ width: 700, hover: 'none', pointer: 'coarse' });
  assert.equal(bits & ENV_W, ENV_W);
  assert.equal(evaluateMediaQuery(widthQuery, env), true);
  assert.equal(evaluateMediaQuery(hoverQuery, env), true);
  assert.equal(evaluateMediaQuery(pointerQuery, env), true);
  assert.equal(compileMediaQuery('(min-width: 600px)'), widthQuery, 'hot path kept the compiled object');
  assert.equal(compileMediaQuery('(hover: none)'), hoverQuery);
  assert.equal(compileMediaQuery('(pointer: coarse)'), pointerQuery);
});
