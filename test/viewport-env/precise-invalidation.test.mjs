import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_HOVER,
  ENV_POINTER,
  ENV_REDUCED_MOTION,
  ENV_ORIENTATION,
  ENV_ASPECT,
  ENV_COLOR_GAMUT,
  ENV_COLOR_SCHEME,
  createEnvState,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
} from '../../src/viewport-env/env-state.mjs';

test('ENV 位组合：每个离散环境特性映射到唯一 ENV 位', () => {
  const cases = [
    ['(hover: none)', ENV_HOVER],
    ['(pointer: coarse)', ENV_POINTER],
    ['(prefers-reduced-motion: reduce)', ENV_REDUCED_MOTION],
    ['(orientation: portrait)', ENV_ORIENTATION],
    ['(color-gamut: p3)', ENV_COLOR_GAMUT],
    ['(prefers-color-scheme: dark)', ENV_COLOR_SCHEME],
  ];
  for (const [query, bit] of cases) {
    assert.equal(computeEnvMaskFromMediaQueries([query]), bit, query);
  }
  const combined = computeEnvMaskFromMediaQueries(cases.map(([q]) => q));
  assert.equal(combined & ENV_W, 0);
  assert.equal(combined & ENV_H, 0);
  assert.equal(combined & ENV_DPR, 0);
  assert.equal(combined & ENV_ROOT_PX, 0);
  for (const [, bit] of cases) assert.equal(combined & bit, bit);
});

test('环境位组合翻转：每个特性只翻转依赖它的媒体查询判定', () => {
  const env = createEnvState({
    width: 800,
    height: 600,
    hover: 'hover',
    pointer: 'fine',
    prefersReducedMotion: 'no-preference',
    orientation: 'landscape',
    colorGamut: 'srgb',
    colorScheme: 'light',
  });
  const cases = [
    { query: '(hover: none)', bit: ENV_HOVER, on: () => env.setViewport({ hover: 'none' }), off: () => env.setViewport({ hover: 'hover' }) },
    { query: '(pointer: coarse)', bit: ENV_POINTER, on: () => env.setViewport({ pointer: 'coarse' }), off: () => env.setViewport({ pointer: 'fine' }) },
    { query: '(prefers-reduced-motion: reduce)', bit: ENV_REDUCED_MOTION, on: () => env.setFeature('prefers-reduced-motion', 'reduce'), off: () => env.setFeature('prefers-reduced-motion', 'no-preference') },
    { query: '(orientation: portrait)', bit: ENV_ORIENTATION, on: () => env.setViewport({ orientation: 'portrait' }), off: () => env.setViewport({ orientation: 'landscape' }) },
    { query: '(color-gamut: p3)', bit: ENV_COLOR_GAMUT, on: () => env.setFeature('color-gamut', 'p3'), off: () => env.setFeature('color-gamut', 'srgb') },
    { query: '(prefers-color-scheme: dark)', bit: ENV_COLOR_SCHEME, on: () => env.setFeature('prefers-color-scheme', 'dark'), off: () => env.setFeature('prefers-color-scheme', 'light') },
  ];
  for (const { query, bit, on, off } of cases) {
    assert.equal(evaluateMediaQuery(query, env), false, `${query} starts false`);
    const mask = on();
    assert.equal(mask, bit, `patched bits for ${query}`);
    assert.equal(evaluateMediaQuery(query, env), true, `${query} flips true`);
    off();
    assert.equal(evaluateMediaQuery(query, env), false, `${query} flips back`);
  }
});

test('多个位同时变化：setViewport 一次返回所有变化的位', () => {
  const env = createEnvState({ width: 500, height: 400, hover: 'hover', rootPx: 16, dpr: 1 });
  const bits = env.setViewport({
    width: 900,
    hover: 'none',
    rootPx: 20,
    dpr: 2,
  });
  const expectedBits = ENV_W | ENV_HOVER | ENV_ROOT_PX | ENV_DPR;
  assert.equal(bits & expectedBits, expectedBits, 'all four patched bits reported');
  assert.equal(bits & ENV_H, 0, 'height itself unchanged');
  assert.equal(bits & ENV_POINTER, 0);
  assert.equal(bits & ENV_REDUCED_MOTION, 0);
  assert.equal(bits & ENV_COLOR_GAMUT, 0);
  assert.equal(bits & ENV_COLOR_SCHEME, 0);
  assert.equal(env.width, 900);
  assert.equal(env.hover, 'none');
  assert.equal(env.rootPx, 20);
  assert.equal(env.dpr, 2);
});

test('resize 抖动：连续小步 resize 只在跨阈值时改变媒体判定', () => {
  const env = createEnvState({ width: 500, height: 800 });
  const query = '(min-width: 600px)';
  let flipEvents = 0;
  let lastDecision = evaluateMediaQuery(query, env);
  for (const width of [510, 550, 599, 600, 601, 650, 599, 500]) {
    env.setViewport({ width });
    const next = evaluateMediaQuery(query, env);
    if (next !== lastDecision) {
      flipEvents += 1;
      lastDecision = next;
    }
  }
  assert.equal(flipEvents, 2, 'only the two threshold crossings (599<->600) flip the media query');
  assert.equal(lastDecision, false);
  assert.equal(env.width, 500);
});

test('非法 viewport 值被确定性拒绝且不污染 EnvState：NaN/Infinity/0/负数/字符串与复合补丁原子回滚', () => {
  const env = createEnvState({ width: 800, height: 600, rootPx: 16, dpr: 1 });
  const badPatches = [
    [{ width: NaN }, /width/],
    [{ width: Infinity }, /width/],
    [{ width: -1 }, /width/],
    [{ height: -5 }, /height/],
    [{ dpr: 0 }, /dpr/],
    [{ dpr: -2 }, /dpr/],
    [{ rootPx: 0 }, /rootPx/],
    [{ rootPx: -16 }, /rootPx/],
    [{ width: 'abc' }, /width/],
    [{ viewport: { width: 1000, rootPx: 0 } }, /rootPx/],
    [{ width: 1000, hover: 'bogus' }, /hover/],
    [{ width: 1000, pointer: 'bogus' }, /pointer/],
  ];
  for (const [patch, pattern] of badPatches) {
    assert.throws(() => env.setViewport(patch), pattern, `patch ${JSON.stringify(patch)}`);
    assert.equal(env.width, 800, 'width unchanged after rejected patch');
    assert.equal(env.height, 600, 'height unchanged after rejected patch');
    assert.equal(env.rootPx, 16, 'rootPx unchanged after rejected patch');
    assert.equal(env.dpr, 1, 'dpr unchanged after rejected patch');
    assert.equal(env.hover, 'hover', 'hover unchanged after rejected patch');
    assert.equal(env.pointer, 'fine', 'pointer unchanged after rejected patch');
  }

  assert.throws(() => createEnvState({ width: -1 }), /width/);
  assert.throws(() => createEnvState({ rootPx: 0 }), /rootPx/);
  assert.throws(() => createEnvState({ dpr: Infinity }), /dpr/);

  const recovered = env.setViewport({ width: 1000 });
  assert.equal(recovered & ENV_W, ENV_W, 'EnvState still applies valid patches after rejections');
  assert.equal(evaluateMediaQuery('(min-width: 900px)', env), true);
});

test('环境快照不可变：篡改 snapshot 不污染内部状态', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const snap = env.snapshot();
  assert.equal(Object.isFrozen(snap), true);
  assert.throws(() => { snap.width = 1; }, TypeError);
  assert.equal(env.width, 800);
  assert.equal(env.snapshot().width, 800);

  const before = env.snapshot();
  env.setViewport({ width: 1000 });
  assert.equal(before.width, 800, 'prior snapshot is a point-in-time copy');
  assert.equal(env.snapshot().width, 1000);
});

test('vmin/vmax 依赖 W 与 H 双位：仅高度变化也能改变 vmin 查询判定', () => {
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 150vmin)']), ENV_W | ENV_H);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 150vmax)']), ENV_W | ENV_H);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 50vw)']), ENV_W);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-height: 50vh)']), ENV_H);

  const env = createEnvState({ width: 800, height: 600 });
  const query = '(max-width: 110vmin)';
  const before = evaluateMediaQuery(query, env);
  const bits = env.setViewport({ height: 900 });
  assert.equal(before, false, '110vmin of min(800,600)=660 < width 800 initially');
  assert.equal(bits & ENV_H, ENV_H);
  assert.equal(bits & ENV_W, 0, 'width itself did not change');
  assert.equal(evaluateMediaQuery(query, env), true, '110vmin of min(800,900)=880 >= width 800 after the height change');
});

test('orientation 由宽高派生翻转，并同步翻转媒体判定', () => {
  const env = createEnvState({ width: 900, height: 600 });
  assert.equal(env.orientation, 'landscape');
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), false);

  const bits = env.setViewport({ width: 500, height: 800 });
  assert.ok(bits & ENV_ORIENTATION);
  assert.ok(bits & ENV_ASPECT);
  assert.equal(env.orientation, 'portrait');
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), true);
  assert.equal(evaluateMediaQuery('(orientation: landscape)', env), false);
});
