import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_W,
  createEnvState,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';
import { LayoutScheduler, DIRTY_CLEAN } from '../../src/layout-scheduler/scheduler.mjs';

function makeSchedulerSession() {
  return {
    sendFull() { return { status: 0 }; },
    sendDelta() { return { status: 0, boxesSoA: { rects: [0, 0, 10, 10] } }; },
  };
}

function registerCbInstance(scheduler, id, templateId, overrides = {}) {
  return scheduler.registerInstance(Object.assign({
    instanceId: id,
    templateId,
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 800,
    cbH: 600,
    rootPx: 16,
    cbFollowsViewport: true,
  }, overrides));
}

test('二次复核：cb 跟随视口的固定模板实例经转发 resize 仍失效且 cbW/H 跟随更新', () => {
  const scheduler = new LayoutScheduler({ session: makeSchedulerSession() });
  scheduler.setViewport(800, 600, 16);
  registerCbInstance(scheduler, 'i-cb', 't-fixed');

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-fixed', { mediaQueries: [], usesRootPx: false });
  reg.registerInstance('i-cb', { templateId: 't-fixed' });
  reg.bindLayoutScheduler(scheduler);

  const res = reg.applyEnvChange({ width: 700, height: 500 });
  assert.deepEqual(res.affectedTemplateIds, [], 'template itself stays unaffected');
  const rec = scheduler.getInstance('i-cb');
  assert.notEqual(rec.dirtyLevel, DIRTY_CLEAN, 'cb-following record must be invalidated by a viewport resize');
  assert.equal(rec.cbW, 700, 'cbW follows the new viewport width');
  assert.equal(rec.cbH, 500, 'cbH follows the new viewport height');
  assert.equal(rec.cbFollowsViewport, true, 'cbFollowsViewport flag is restored after forwarding');
});

test('二次复核：viewportDependencies 声明 cbW 的实例经转发 resize 仍失效且 cbW 更新', () => {
  const scheduler = new LayoutScheduler({ session: makeSchedulerSession() });
  scheduler.setViewport(800, 600, 16);
  scheduler.registerInstance({
    instanceId: 'i-cbd',
    templateId: 't-fixed',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 800,
    cbH: 600,
    rootPx: 16,
    viewportDependencies: ['cbW'],
  });

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-fixed', { mediaQueries: [], usesRootPx: false });
  reg.registerInstance('i-cbd', { templateId: 't-fixed' });
  reg.bindLayoutScheduler(scheduler);

  reg.applyEnvChange({ width: 700 });
  const rec = scheduler.getInstance('i-cbd');
  assert.notEqual(rec.dirtyLevel, DIRTY_CLEAN, 'cbW-declaring record must be invalidated by a width resize');
  assert.equal(rec.cbW, 700);
  assert.deepEqual(rec.viewportDependencies, new Set(['cbW']), 'viewportDependencies flag is restored after forwarding');
});

test('二次复核：嵌套 viewport 补丁中 rootFontPx 别名与顶层 rootPx 同构生效', () => {
  const env = createEnvState({ width: 800, height: 600, rootPx: 16 });
  env.setViewport({ rootFontPx: 20 });
  assert.equal(env.rootPx, 20, 'EnvState.setViewport honours the rootFontPx alias');

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16 } });
  reg.registerTemplate('t-rem', { mediaQueries: ['(min-width: 35rem)'] });
  const res = reg.applyEnvChange({ viewport: { rootFontPx: 25 } });
  assert.equal(reg.envState.rootPx, 25);
  assert.equal(res.changedEnvBits & ENV_ROOT_PX, ENV_ROOT_PX);
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-rem', query: '(min-width: 35rem)', from: true, to: false },
  ]);

  const reg2 = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16 } });
  reg2.applyEnvChange({ viewport: { width: 900, rootFontPx: 20 } });
  assert.equal(reg2.envState.width, 900);
  assert.equal(reg2.envState.rootPx, 20, 'nested width + rootFontPx patch applies both keys');
});

test('二次复核：嵌套 viewport 补丁中 devicePixelRatio 别名与 dpr 同构生效（回归锚）', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, dpr: 1 } });
  reg.registerTemplate('t-dpr', { mediaQueries: ['(resolution: 2dppx)'] });
  const res = reg.applyEnvChange({ viewport: { devicePixelRatio: 2 } });
  assert.equal(reg.envState.dpr, 2);
  assert.equal(res.changedEnvBits & ENV_DPR, ENV_DPR);

  const reg2 = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg2.applyEnvChange({ viewport: { devicePixelRatio: 3, rootPx: 18 } });
  assert.equal(reg2.envState.dpr, 3);
  assert.equal(reg2.envState.rootPx, 18);
});
