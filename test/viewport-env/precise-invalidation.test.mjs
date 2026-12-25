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
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';

test('ENV 位组合翻转只失效真正依赖者：hover/pointer/reduced-motion/orientation/color-gamut/color-scheme', () => {
  const reg = new EnvDependencyRegistry({
    envState: {
      width: 800,
      height: 600,
      hover: 'hover',
      pointer: 'fine',
      prefersReducedMotion: 'no-preference',
      orientation: 'landscape',
      colorGamut: 'srgb',
      colorScheme: 'light',
    },
  });
  reg.registerTemplate('t-hover', { mediaQueries: ['(hover: none)'] });
  reg.registerTemplate('t-pointer', { mediaQueries: ['(pointer: coarse)'] });
  reg.registerTemplate('t-motion', { mediaQueries: ['(prefers-reduced-motion: reduce)'] });
  reg.registerTemplate('t-orient', { mediaQueries: ['(orientation: portrait)'] });
  reg.registerTemplate('t-gamut', { mediaQueries: ['(color-gamut: p3)'] });
  reg.registerTemplate('t-scheme', { mediaQueries: ['(prefers-color-scheme: dark)'] });
  reg.registerTemplate('t-fixed', { mediaQueries: [], usesRootPx: false, usesDpr: false });

  const cases = [
    [{ hover: 'none' }, ENV_HOVER, ['t-hover']],
    [{ pointer: 'coarse' }, ENV_POINTER, ['t-pointer']],
    [{ prefersReducedMotion: 'reduce' }, ENV_REDUCED_MOTION, ['t-motion']],
    [{ orientation: 'portrait' }, ENV_ORIENTATION, ['t-orient']],
    [{ colorGamut: 'p3' }, ENV_COLOR_GAMUT, ['t-gamut']],
    [{ colorScheme: 'dark' }, ENV_COLOR_SCHEME, ['t-scheme']],
  ];
  for (const [patch, bit, expected] of cases) {
    const res = reg.applyEnvChange(patch);
    assert.equal(res.changedEnvBits, bit, `patched bits for ${JSON.stringify(patch)}`);
    assert.deepEqual(res.affectedTemplateIds, expected);
    assert.equal(res.unaffectedCount, 7 - expected.length);
    assert.equal(res.mediaFlips.length, 1);
    assert.equal(res.mediaFlips[0].templateId, expected[0]);
    const fixed = res.actions.find((a) => a.instanceIdOrTemplateId === 't-fixed');
    assert.equal(fixed.action, 'keep-g0');
  }

  const noop = reg.applyEnvChange({ colorGamut: 'p3' });
  assert.equal(noop.changedEnvBits, 0);
  assert.deepEqual(noop.affectedTemplateIds, []);
  assert.equal(noop.unaffectedCount, 7);
});

test('多个位同时变化一次失效且去重：affectedTemplateIds 无重复、mediaFlips 按模板去重', () => {
  const reg = new EnvDependencyRegistry({
    envState: { width: 500, height: 400, hover: 'hover', rootPx: 16, dpr: 1 },
  });
  reg.registerTemplate('t-multi', {
    mediaQueries: ['(min-width: 600px)', '(hover: none)', '(min-width: 40rem)'],
    usesRootPx: true,
    usesDpr: true,
  });
  reg.registerTemplate('t-width-only', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerTemplate('t-fixed', { mediaQueries: [] });

  const res = reg.applyEnvChange({
    width: 900,
    hover: 'none',
    rootPx: 20,
    dpr: 2,
  });
  const expectedBits = ENV_W | ENV_HOVER | ENV_ROOT_PX | ENV_DPR;
  assert.equal(res.changedEnvBits & expectedBits, expectedBits, 'all four patched bits reported');
  assert.equal(res.changedEnvBits & ENV_H, 0, 'height itself unchanged');
  assert.equal(res.changedEnvBits & ENV_POINTER, 0);
  assert.equal(res.changedEnvBits & ENV_REDUCED_MOTION, 0);
  assert.equal(res.changedEnvBits & ENV_COLOR_GAMUT, 0);
  assert.equal(res.changedEnvBits & ENV_COLOR_SCHEME, 0);
  assert.deepEqual(res.affectedTemplateIds.sort(), ['t-multi', 't-width-only']);
  assert.equal(new Set(res.affectedTemplateIds).size, res.affectedTemplateIds.length, 'no duplicate affected ids');
  const multiFlips = res.mediaFlips.filter((f) => f.templateId === 't-multi');
  assert.deepEqual(multiFlips.map((f) => f.query).sort(), ['(hover: none)', '(min-width: 40rem)', '(min-width: 600px)']);
  const multiActions = res.actions.filter((a) => a.instanceIdOrTemplateId === 't-multi');
  assert.equal(multiActions.length, 1, 'one action per template even with several bits flipped');
  assert.equal(multiActions[0].action, 'media-flip');
  const fixed = res.actions.find((a) => a.instanceIdOrTemplateId === 't-fixed');
  assert.equal(fixed.action, 'keep-g0');
});

test('resize 抖动：连续小步 resize 只在跨阈值时产生媒体翻转，其余为无失效合并', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 500, height: 800 } });
  reg.registerTemplate('t-break', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerTemplate('t-fixed', { mediaQueries: [] });

  let flipEvents = 0;
  let lastFlips = [];
  for (const width of [510, 550, 599, 600, 601, 650, 599, 500]) {
    const res = reg.applyEnvChange({ width });
    if (res.mediaFlips.length > 0) {
      flipEvents += 1;
      lastFlips = res.mediaFlips;
    }
    assert.ok(!res.affectedTemplateIds.includes('t-fixed'), 'fixed template never invalidated by width jitter');
  }
  assert.equal(flipEvents, 2, 'only the two threshold crossings (599<->600) flip the media query');
  assert.deepEqual(lastFlips, [{ templateId: 't-break', query: '(min-width: 600px)', from: true, to: false }]);
  assert.equal(reg.envState.width, 500);

  const settled = reg.applyEnvChange({ width: 500 });
  assert.equal(settled.changedEnvBits, 0);
  assert.deepEqual(settled.mediaFlips, []);
});

test('O(受影响依赖数)：位索引使评估计数只触及候选模板而非全表', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 1000, height: 800, hover: 'hover' } });
  for (let i = 0; i < 40; i += 1) {
    reg.registerTemplate(`t-hover-${i}`, { mediaQueries: ['(hover: none)'] });
  }
  reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerTemplate('t-height', { mediaQueries: ['(max-height: 900px)'] });
  reg.registerTemplate('t-fixed', { mediaQueries: [], usesRootPx: false, usesDpr: false });

  reg.resetStats();
  const widthRes = reg.applyEnvChange({ width: 1200 });
  const statsAfterWidth = reg.getStats();
  assert.equal(widthRes.changedEnvBits & ENV_W, ENV_W);
  assert.deepEqual(widthRes.affectedTemplateIds, []);
  assert.equal(statsAfterWidth.evaluateCalls, 1, 'only the width-candidate query is evaluated');
  assert.equal(statsAfterWidth.flipChecks, 1);
  assert.equal(statsAfterWidth.affectedCount, 0);

  reg.resetStats();
  const hoverRes = reg.applyEnvChange({ hover: 'none' });
  const statsAfterHover = reg.getStats();
  assert.equal(hoverRes.affectedTemplateIds.length, 40);
  assert.equal(statsAfterHover.evaluateCalls, 40);
  assert.equal(statsAfterHover.flipChecks, 40);
  assert.equal(statsAfterHover.affectedCount, 40);
  assert.ok(!hoverRes.affectedTemplateIds.includes('t-width'));
  assert.ok(!hoverRes.affectedTemplateIds.includes('t-height'));
  assert.ok(!hoverRes.affectedTemplateIds.includes('t-fixed'));
});

test('依赖注销后 resize 不再回调：unregisterTemplate / unregisterInstance 与重复注销幂等', () => {
  const seen = [];
  const reg = new EnvDependencyRegistry({
    envState: { width: 500, height: 400 },
    onEnvChange: (result) => { seen.push(result); },
  });
  reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerTemplate('t-height', { mediaQueries: ['(max-height: 500px)'] });
  reg.registerInstance('i-width', { templateId: 't-width' });
  reg.registerInstance('i-height', { templateId: 't-height' });

  assert.equal(reg.unregisterTemplate('t-width'), true);
  assert.equal(reg.hasTemplate('t-width'), false);
  assert.equal(reg.instances.has('i-width'), false, 'template instances removed with the template');
  assert.equal(reg.unregisterTemplate('t-width'), false, 'second unregister is a no-op');
  assert.equal(seen.length, 0);

  const res = reg.applyEnvChange({ width: 900 });
  assert.deepEqual(res.affectedTemplateIds, [], 'unregistered width template is not invalidated');
  assert.deepEqual(res.mediaFlips, []);
  assert.ok(res.actions.every((a) => a.instanceIdOrTemplateId !== 'i-width'));
  assert.equal(seen.length, 1, 'onEnvChange still fires once for the live registry change');

  assert.equal(reg.unregisterInstance('i-height'), true);
  assert.equal(reg.unregisterInstance('i-height'), false, 'second instance unregister is a no-op');
  const heightRes = reg.applyEnvChange({ height: 600 });
  assert.deepEqual(heightRes.affectedTemplateIds, ['t-height'], 'template itself stays live after instance removal');
  assert.ok(heightRes.actions.every((a) => a.instanceIdOrTemplateId !== 'i-height'));
});

test('实例改注册到其他模板不残留旧模板集合，注销旧模板不误删已迁移实例', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-a', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerTemplate('t-b', { mediaQueries: ['(max-height: 700px)'] });
  reg.registerInstance('i1', { templateId: 't-a' });
  reg.registerInstance('i1', { templateId: 't-b' });
  assert.deepEqual(reg.getInstancesForTemplate('t-a'), []);
  assert.deepEqual(reg.getInstancesForTemplate('t-b'), ['i1']);

  assert.equal(reg.unregisterTemplate('t-a'), true);
  assert.equal(reg.instances.has('i1'), true, 'migrated instance survives old template removal');
  assert.deepEqual(reg.getInstancesForTemplate('t-b'), ['i1']);

  reg.registerInstance('i1', { templateId: 't-b' });
  assert.deepEqual(reg.getInstancesForTemplate('t-b'), ['i1'], 'repeat registration stays idempotent');
});

test('重复注册幂等：相同参数返回同一 record、不同显式掩码才重建且旧掩码不再失效', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 500, height: 400 } });
  const first = reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)'] });
  const second = reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)'] });
  assert.equal(first, second);
  assert.equal(reg.size, 1);

  const masked = reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)'], usesHeight: true });
  assert.notEqual(masked, first);
  assert.equal(masked.envMask & ENV_H, ENV_H);
  assert.equal(reg.size, 1);

  const plain = reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)'] });
  assert.equal(plain.envMask & ENV_H, 0, 're-registration without usesHeight drops the stale height bit');
  reg.resetStats();
  const res = reg.applyEnvChange({ height: 900 });
  assert.deepEqual(res.affectedTemplateIds, []);
  assert.equal(reg.getStats().evaluateCalls, 0, 'dropped bit no longer makes the template a candidate');
});

test('非法 viewport 值被确定性拒绝且不污染注册表：NaN/Infinity/0/负数/字符串与复合补丁原子回滚', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16, dpr: 1 } });
  reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 900px)'] });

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
    [{ width: 1000, features: { hover: 'bogus' } }, /hover/],
    [{ width: 1000, hover: 'bogus' }, /hover/],
  ];
  for (const [patch, pattern] of badPatches) {
    assert.throws(() => reg.applyEnvChange(patch), pattern, `patch ${JSON.stringify(patch)}`);
    assert.equal(reg.envState.width, 800, 'width unchanged after rejected patch');
    assert.equal(reg.envState.height, 600, 'height unchanged after rejected patch');
    assert.equal(reg.envState.rootPx, 16, 'rootPx unchanged after rejected patch');
    assert.equal(reg.envState.dpr, 1, 'dpr unchanged after rejected patch');
    assert.equal(reg.envState.hover, 'hover', 'hover unchanged after rejected patch');
    assert.equal(reg.getTemplate('t-width').mediaQueryMatches[0], false, 'stored matches unchanged after rejection');
    assert.equal(reg.size, 1, 'registry size unchanged after rejection');
  }

  const env = createEnvState({ width: 800, height: 600, rootPx: 16, dpr: 1 });
  assert.throws(() => env.setViewport({ width: 900, rootPx: 0 }), /rootPx/);
  assert.equal(env.width, 800);
  assert.equal(env.rootPx, 16);
  assert.throws(() => env.setViewport({ width: NaN }), /width/);
  assert.throws(() => env.setViewport({ dpr: Infinity }), /dpr/);
  assert.throws(() => createEnvState({ width: -1 }), /width/);
  assert.throws(() => createEnvState({ rootPx: 0 }), /rootPx/);

  const recovered = reg.applyEnvChange({ width: 1000 });
  assert.deepEqual(recovered.mediaFlips, [
    { templateId: 't-width', query: '(min-width: 900px)', from: false, to: true },
  ], 'registry still evaluates correctly after rejected patches');
});

test('环境快照不可变：篡改 snapshot / 公开 record / 返回列表不污染内部状态', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 900px)'] });

  const snap = reg.envState.snapshot();
  assert.equal(Object.isFrozen(snap), true);
  assert.throws(() => { snap.width = 1; }, TypeError);
  assert.equal(reg.envState.width, 800);

  const record = reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 900px)'] });
  record.envMask = 0;
  record.mediaQueries[0] = '(max-width: 1px)';
  record.mediaQueryMatches[0] = true;
  record.matchMedia[0].matches = true;
  record.dependencies.push('height');

  const stored = reg.getTemplate('t-width');
  assert.deepEqual(stored.mediaQueries, ['(min-width: 900px)']);
  assert.equal(stored.mediaQueryMatches[0], false);
  assert.equal(stored.envMask, ENV_W);
  assert.deepEqual(stored.dependencies, ['width']);

  const res = reg.applyEnvChange({ width: 1000 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-width', query: '(min-width: 900px)', from: false, to: true },
  ]);

  const ids = reg.getTemplateIds();
  ids.push('t-injected');
  assert.deepEqual(reg.getTemplateIds(), ['t-width']);

  const actions = reg.getActions();
  actions.length = 0;
  assert.equal(reg.getActions().length > 0, true, 'getActions returns a copy');
});

test('vmin/vmax 依赖 W 与 H 双位：仅高度变化也能精确命中 vmin 模板', () => {
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 150vmin)']), ENV_W | ENV_H);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 150vmax)']), ENV_W | ENV_H);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 50vw)']), ENV_W);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-height: 50vh)']), ENV_H);

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-vmin', { mediaQueries: ['(max-width: 110vmin)'] });
  const before = evaluateMediaQuery('(max-width: 110vmin)', reg.envState);
  const res = reg.applyEnvChange({ height: 900 });
  assert.equal(before, false, '110vmin of min(800,600)=660 < width 800 initially');
  assert.equal(res.changedEnvBits & ENV_H, ENV_H);
  assert.equal(res.changedEnvBits & ENV_W, 0, 'width itself did not change');
  assert.deepEqual(res.affectedTemplateIds, ['t-vmin'], 'height-only change invalidates the vmin template');
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-vmin', query: '(max-width: 110vmin)', from: false, to: true },
  ], '110vmin of min(800,900)=880 >= width 800 after the height change');
});

test('orientation 由宽高派生翻转传播 ENV_ORIENTATION 且不误伤无关模板', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 900, height: 600 } });
  reg.registerTemplate('t-orient', { mediaQueries: ['(orientation: portrait)'] });
  reg.registerTemplate('t-fixed', { mediaQueries: [] });
  assert.equal(reg.envState.orientation, 'landscape');

  const res = reg.applyEnvChange({ width: 500, height: 800 });
  assert.ok(res.changedEnvBits & ENV_ORIENTATION);
  assert.ok(res.changedEnvBits & ENV_ASPECT);
  assert.deepEqual(res.affectedTemplateIds, ['t-orient']);
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-orient', query: '(orientation: portrait)', from: false, to: true },
  ]);
});
