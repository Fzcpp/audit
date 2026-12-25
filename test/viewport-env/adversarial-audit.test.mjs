import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  createEnvState,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';
import { LayoutScheduler, DIRTY_CLEAN, DIRTY_LAYOUT } from '../../src/layout-scheduler/scheduler.mjs';

test('值在前的范围比较方向正确：(600px <= width) 等价 (min-width: 600px)', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(600px <= width)', env), true, '600 <= 800');
  assert.equal(evaluateMediaQuery('(600px > width)', env), false, '600 > 800 is false');
  assert.equal(evaluateMediaQuery('(900px >= width)', env), true, '900 >= 800');
  assert.equal(evaluateMediaQuery('(600px < width)', env), true, '600 < 800');
  assert.equal(evaluateMediaQuery('(800px = width)', env), true);
  assert.equal(evaluateMediaQuery('(600px <= width)', createEnvState({ width: 500, height: 600 })), false, '600 <= 500 is false');
  assert.equal(evaluateMediaQuery('(400px <= width)', env), evaluateMediaQuery('(min-width: 400px)', env));
  assert.equal(computeEnvMaskFromMediaQueries(['(600px <= width)']), ENV_W, 'value-first range still tracks width bit');
});

test('链式范围比较正确评估且跟踪依赖位：(400px <= width <= 800px)', () => {
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 600, height: 800 })), true);
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 900, height: 800 })), false);
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 300, height: 800 })), false);
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 400, height: 800 })), true, 'inclusive lower bound');
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 800, height: 800 })), true, 'inclusive upper bound');
  assert.equal(evaluateMediaQuery('(400px < width < 800px)', createEnvState({ width: 600, height: 800 })), true);
  assert.equal(evaluateMediaQuery('(400px < width < 800px)', createEnvState({ width: 400, height: 800 })), false, 'strict lower bound');
  assert.equal(computeEnvMaskFromMediaQueries(['(400px <= width <= 800px)']), ENV_W);

  const reg = new EnvDependencyRegistry({ envState: { width: 500, height: 800 } });
  reg.registerTemplate('t-chain', { mediaQueries: ['(400px <= width <= 800px)'] });
  const ok = reg.applyEnvChange({ width: 900 });
  assert.deepEqual(ok.mediaFlips, [
    { templateId: 't-chain', query: '(400px <= width <= 800px)', from: true, to: false },
  ]);
  const back = reg.applyEnvChange({ width: 600 });
  assert.deepEqual(back.mediaFlips, [
    { templateId: 't-chain', query: '(400px <= width <= 800px)', from: false, to: true },
  ]);
});

test('负长度被判非法且不误报命中：(min-width: -10px) 为 false、ENV_W 仍跟踪', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(min-width: -10px)', env), false, 'negative length threshold is an invalid query');
  assert.equal(evaluateMediaQuery('(width: -5px)', env), false);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: -10px)']) & ENV_W, ENV_W, 'mask still tracks width for invalid thresholds');
});

test('重复通知去重：相同 env 连续两次只触发一次 onEnvChange 与一次评估', () => {
  let calls = 0;
  const seen = [];
  const reg = new EnvDependencyRegistry({
    envState: { width: 800, height: 600 },
    onEnvChange: (result) => { calls += 1; seen.push(result); },
  });
  reg.registerTemplate('t-w', { mediaQueries: ['(min-width: 600px)'] });
  reg.resetStats();

  const first = reg.applyEnvChange({ width: 900 });
  assert.equal(first.changedEnvBits & ENV_W, ENV_W);
  assert.equal(calls, 1);
  const callsAfterFirst = reg.getStats().evaluateCalls;

  const repeat = reg.applyEnvChange({ width: 900 });
  assert.equal(repeat.changedEnvBits, 0);
  assert.deepEqual(repeat.mediaFlips, []);
  assert.equal(calls, 1, 'identical repeat notification is deduplicated');
  assert.equal(reg.getStats().evaluateCalls, callsAfterFirst, 'repeat does not re-evaluate candidates');
  assert.equal(seen.length, 1);

  // a real change after the dedup still notifies
  reg.applyEnvChange({ width: 1000 });
  assert.equal(calls, 2);
});

test('实例轴限制生效：dependsOnViewport:false 的实例不被模板翻转污染', () => {
  const session = {
    sendFull() { return { status: 0 }; },
    sendDelta() { return { status: 0, boxesSoA: { rects: [0, 0, 10, 10] } }; },
  };
  const scheduler = new LayoutScheduler({ session });
  scheduler.setViewport(800, 600, 16);
  scheduler.registerInstance({
    instanceId: 'inst-h',
    templateId: 't-h',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 300,
    cbH: 600,
    rootPx: 16,
  });

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-h', { mediaQueries: ['(max-height: 850px)'] });
  reg.registerInstance('inst-h', { templateId: 't-h', dependsOnViewport: false });
  reg.bindLayoutScheduler(scheduler);
  assert.equal(scheduler.getInstance('inst-h').dependsOnViewport, false);

  const res = reg.applyEnvChange({ height: 900 });
  assert.deepEqual(res.affectedTemplateIds, ['t-h'], 'template-level flip is still reported');
  assert.equal(scheduler.getInstance('inst-h').dirtyLevel, DIRTY_CLEAN, 'opted-out instance record stays clean after forwarding');

  const action = res.actions.find((a) => a.instanceId === 'inst-h');
  assert.equal(action.action, 'keep-g0', 'opted-out instance action is keep-g0');
  assert.match(action.reason, /opted-out/);
});

test('实例 dims 限制生效：仅依赖 width 的实例不被高度翻转标为 media-flip', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-h', { mediaQueries: ['(max-height: 850px)'] });
  reg.registerInstance('i-wonly', { templateId: 't-h', viewportDependencies: ['width'] });
  const res = reg.applyEnvChange({ height: 900 });
  assert.deepEqual(res.affectedTemplateIds, ['t-h'], 'template-level flip still reported');
  const action = res.actions.find((a) => a.instanceId === 'i-wonly');
  assert.equal(action.action, 'keep-g0', 'width-only instance is not invalidated by a height flip');
});

test('别名与快照一致：any-hover 覆盖不改 hover、devicePixelRatio 别名写穿同一 dpr', () => {
  const env = createEnvState({ width: 800, height: 600, hover: 'none' });
  env.setFeature('any-hover', 'hover');
  assert.equal(env.getFeature('hover'), 'none');
  assert.equal(env.getFeature('any-hover'), 'hover');
  assert.equal(env.snapshot().anyHover, 'hover');
  assert.equal(evaluateMediaQuery('(hover: none)', env), true);
  assert.equal(evaluateMediaQuery('(any-hover: hover)', env), true);

  const env2 = createEnvState({ width: 800, height: 600 });
  assert.ok(env2.setFeature('devicePixelRatio', 2) & ENV_DPR);
  assert.equal(env2.dpr, 2);
  assert.equal(env2.snapshot().devicePixelRatio, 2);

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, dpr: 1 } });
  reg.registerTemplate('t-dpr', { mediaQueries: ['(resolution: 2dppx)'] });
  const res = reg.applyEnvChange({ viewport: { devicePixelRatio: 2 } });
  assert.equal(res.changedEnvBits & ENV_DPR, ENV_DPR);
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-dpr', query: '(resolution: 2dppx)', from: false, to: true },
  ]);
});

function makeSchedulerSession() {
  return {
    sendFull() { return { status: 0 }; },
    sendDelta() { return { status: 0, boxesSoA: { rects: [0, 0, 10, 10] } }; },
  };
}

test('轴限制不得吞 rootPx：width 轴实例在 rootPx 引起 40rem 翻转时为 media-flip 且调度器标脏 (P1/P5)', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16 } });
  reg.registerTemplate('t-rem', { mediaQueries: ['(min-width: 40rem)'] });
  reg.registerInstance('i-w', { templateId: 't-rem', viewportDependencies: ['width'] });
  const res = reg.applyEnvChange({ rootPx: 25 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-rem', query: '(min-width: 40rem)', from: true, to: false },
  ]);
  const action = res.actions.find((a) => a.instanceId === 'i-w');
  assert.equal(action.action, 'media-flip', 'rootPx-caused flip must not be suppressed by width-axis filter');

  const scheduler = new LayoutScheduler({ session: makeSchedulerSession() });
  scheduler.setViewport(800, 600, 16);
  scheduler.registerInstance({
    instanceId: 'i-w',
    templateId: 't-rem',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 300,
    cbH: 600,
    rootPx: 16,
  });
  const reg2 = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16 } });
  reg2.registerTemplate('t-rem', { mediaQueries: ['(min-width: 40rem)'] });
  reg2.registerInstance('i-w', { templateId: 't-rem', viewportDependencies: ['width'] });
  reg2.bindLayoutScheduler(scheduler);
  reg2.applyEnvChange({ rootPx: 25 });
  assert.equal(scheduler.getInstance('i-w').dirtyLevel, DIRTY_LAYOUT, 'scheduler record must dirty on rootPx change');
});

test('轴限制不得吞 dpr：width 轴实例在 resolution 翻转时为 media-flip (P2)', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, dpr: 1 } });
  reg.registerTemplate('t-res', { mediaQueries: ['(resolution: 2dppx)'] });
  reg.registerInstance('i-w', { templateId: 't-res', viewportDependencies: ['width'] });
  const res = reg.applyEnvChange({ dpr: 2 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-res', query: '(resolution: 2dppx)', from: false, to: true },
  ]);
  const action = res.actions.find((a) => a.instanceId === 'i-w');
  assert.equal(action.action, 'media-flip', 'dpr-caused flip must not be suppressed by width-axis filter');
});

test('dependsOnViewport:false 不吞 rootPx/dpr 依赖：relayout 且调度器标脏 (P3/P10)', () => {
  const scheduler = new LayoutScheduler({ session: makeSchedulerSession() });
  scheduler.setViewport(800, 600, 16);
  for (const [instanceId, templateId] of [['i-root', 't-root'], ['i-dprlay', 't-dprlay']]) {
    scheduler.registerInstance({
      instanceId,
      templateId,
      relativeRects: [0, 0, 100, 40],
      originX: 10,
      originY: 20,
      cbW: 300,
      cbH: 600,
      rootPx: 16,
    });
  }
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16, dpr: 1 } });
  reg.registerTemplate('t-root', { mediaQueries: [], usesRootPx: true });
  reg.registerTemplate('t-dprlay', { mediaQueries: [], usesDpr: true });
  reg.registerInstance('i-root', { templateId: 't-root', dependsOnViewport: false });
  reg.registerInstance('i-dprlay', { templateId: 't-dprlay', dependsOnViewport: false });
  reg.bindLayoutScheduler(scheduler);

  const res = reg.applyEnvChange({ rootPx: 20, dpr: 2 });
  for (const instanceId of ['i-root', 'i-dprlay']) {
    const action = res.actions.find((a) => a.instanceId === instanceId);
    assert.equal(action.action, 'relayout', `${instanceId} must relayout on its non-geometric dependency change`);
    assert.equal(scheduler.getInstance(instanceId).dirtyLevel, DIRTY_LAYOUT, `${instanceId} record must dirty in scheduler`);
  }
});

test('dependsOnViewport:false 不吞 hover 离散位：hover 翻转仍为 media-flip (R2)', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, hover: 'hover' } });
  reg.registerTemplate('t-hover', { mediaQueries: ['(hover: none)'] });
  reg.registerInstance('i-f', { templateId: 't-hover', dependsOnViewport: false });
  const res = reg.applyEnvChange({ hover: 'none' });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-hover', query: '(hover: none)', from: false, to: true },
  ]);
  const action = res.actions.find((a) => a.instanceId === 'i-f');
  assert.equal(action.action, 'media-flip', 'hover flip must not be suppressed by dependsOnViewport:false');
});

test('invalidateG0 回退路径与主路径轴判定一致：opted-out 跳过、rootPx 命中放行 (P1-2)', () => {
  const invalidated = [];
  const fakeScheduler = {
    records: new Map(),
    getInstance(id) { return this.records.get(id); },
    invalidateG0(record) { invalidated.push(record.instanceId); record.g0 = null; },
  };
  fakeScheduler.records.set('i-fb', { instanceId: 'i-fb', g0: {} });
  fakeScheduler.records.set('i-fb-root', { instanceId: 'i-fb-root', g0: {} });

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16 } });
  reg.registerTemplate('t-h', { mediaQueries: ['(max-height: 850px)'] });
  reg.registerTemplate('t-root', { mediaQueries: [], usesRootPx: true });
  reg.registerInstance('i-fb', { templateId: 't-h', dependsOnViewport: false });
  reg.registerInstance('i-fb-root', { templateId: 't-root', dependsOnViewport: false });
  reg.bindLayoutScheduler(fakeScheduler);

  const res = reg.applyEnvChange({ height: 900 });
  const action = res.actions.find((a) => a.instanceId === 'i-fb');
  assert.equal(action.action, 'keep-g0');
  assert.deepEqual(invalidated, [], 'opted-out instance must not be invalidated via fallback path');

  reg.applyEnvChange({ rootPx: 20 });
  assert.deepEqual(invalidated, ['i-fb-root'], 'rootPx-dependent instance must still be invalidated via fallback path');
});

test('负 resolution 判非法：(min-resolution: -2dppx) 恒 false 且掩码仍跟踪 ENV_DPR (R2 P2)', () => {
  const env = createEnvState({ width: 800, height: 600, dpr: 1 });
  assert.equal(evaluateMediaQuery('(min-resolution: -2dppx)', env), false);
  assert.equal(evaluateMediaQuery('(resolution: -1dppx)', env), false);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-resolution: -2dppx)']) & ENV_DPR, ENV_DPR);
});

test('冒号形态保持恒 false 且不被范围解析误读：(width: 400px <= width) 与 (min-width: 400px <= width)', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(width: 400px <= width)', env), false);
  assert.equal(evaluateMediaQuery('(min-width: 400px <= width)', env), false);
  assert.equal(computeEnvMaskFromMediaQueries(['(width: 400px <= width)']) & ENV_W, ENV_W);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 400px <= width)']) & ENV_W, ENV_W);
});
