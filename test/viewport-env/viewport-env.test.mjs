import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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
  ENV_BITS,
  createEnvState,
  computeEnvMaskFromMediaQueries,
  evaluateMediaQuery,
  compileMediaQuery,
} from '../../src/viewport-env/env-state.mjs';
import {
  EnvDependencyRegistry,
} from '../../src/viewport-env/dependency-tracker.mjs';
import {
  LayoutScheduler,
  canUseG0,
  DIRTY_CLEAN,
} from '../../src/layout-scheduler/scheduler.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('① evaluateMediaQuery: min/max/width, and, comma OR, not, inclusive px thresholds', () => {
  const env = createEnvState({ width: 600, height: 800, rootPx: 16 });
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), true, 'min-width includes equality');
  assert.equal(evaluateMediaQuery('(max-width: 600px)', env), true, 'max-width includes equality');
  assert.equal(evaluateMediaQuery('(width: 600px)', env), true);
  assert.equal(evaluateMediaQuery('(min-width: 601px)', env), false);
  assert.equal(evaluateMediaQuery('(max-width: 599px)', env), false);
  assert.equal(evaluateMediaQuery('(min-height: 800px) and (max-height: 800px)', env), true);
  assert.equal(evaluateMediaQuery('(min-width: 400px) and (max-width: 800px)', env), true);
  assert.equal(evaluateMediaQuery('(min-width: 400px) and (max-width: 500px)', env), false);
  assert.equal(evaluateMediaQuery('(max-width: 500px), (max-height: 900px)', env), true, 'comma is OR');
  assert.equal(evaluateMediaQuery('(min-width: 400px), (max-height: 500px)', env), true);
  assert.equal(evaluateMediaQuery('(max-width: 500px), (max-height: 500px)', env), false);
  assert.equal(evaluateMediaQuery('not (max-width: 500px)', env), true);
  assert.equal(evaluateMediaQuery('not all and (min-width: 700px)', env), true);
  assert.equal(evaluateMediaQuery('screen and (min-width: 600px)', env), true);
  assert.equal(evaluateMediaQuery('print and (min-width: 600px)', env), false);
  assert.equal(evaluateMediaQuery('(min-width: 600px) and not (hover: none)', env), true);
  assert.equal(evaluateMediaQuery('@media (min-width: 600px)', env), true);
});

test('① evaluateMediaQuery: hover/pointer/reduced-motion/orientation/color-gamut', () => {
  const env = createEnvState({
    width: 390,
    height: 844,
    hover: 'none',
    pointer: 'coarse',
    prefersReducedMotion: 'reduce',
  });
  assert.equal(evaluateMediaQuery('(hover: none)', env), true);
  assert.equal(evaluateMediaQuery('(hover: hover)', env), false);
  assert.equal(evaluateMediaQuery('(pointer: coarse), (hover: hover)', env), true);
  assert.equal(evaluateMediaQuery('(pointer: fine)', env), false);
  assert.equal(evaluateMediaQuery('(any-hover: none) and (any-pointer: coarse)', env), true);
  assert.equal(evaluateMediaQuery('prefers-reduced-motion: reduce', env), true);
  assert.equal(evaluateMediaQuery('(prefers-reduced-motion: no-preference)', env), false);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), true);
  assert.equal(evaluateMediaQuery('(orientation: landscape)', env), false);
  assert.equal(evaluateMediaQuery('(color-gamut: srgb)', env), true);

  const bitsHover = env.setFeature('hover', 'hover');
  assert.ok(bitsHover & ENV_HOVER);
  assert.equal(evaluateMediaQuery('(hover: hover)', env), true);
  const bitsMotion = env.setFeature('prefers-reduced-motion', 'no-preference');
  assert.ok(bitsMotion & ENV_REDUCED_MOTION);
  assert.equal(env.setFeature('prefers-reduced-motion', 'no-preference'), 0, 'no-op feature set returns 0');
});

test('① evaluateMediaQuery: aspect-ratio 16/9 and 1.5 forms, min/max inclusive', () => {
  const env = createEnvState({ width: 1600, height: 900 });
  assert.equal(evaluateMediaQuery('(aspect-ratio: 16/9)', env), true);
  assert.equal(evaluateMediaQuery('(aspect-ratio: 16 / 9)', env), true);
  assert.equal(evaluateMediaQuery('(aspect-ratio: 1.7777777778)', env), true);
  assert.equal(evaluateMediaQuery('(min-aspect-ratio: 16/9)', env), true);
  assert.equal(evaluateMediaQuery('(max-aspect-ratio: 16/9)', env), true);

  const env15 = createEnvState({ width: 1200, height: 800 });
  assert.equal(evaluateMediaQuery('(aspect-ratio: 1.5)', env15), true);
  assert.equal(evaluateMediaQuery('(aspect-ratio: 3/2)', env15), true);
  assert.equal(evaluateMediaQuery('(min-aspect-ratio: 1.5) and (max-aspect-ratio: 1.5)', env15), true);
  assert.equal(evaluateMediaQuery('(max-aspect-ratio: 4/3)', env15), false);
  assert.equal(evaluateMediaQuery('(max-aspect-ratio: 4/3)', createEnvState({ width: 400, height: 300 })), true);
});

test('① env-state: orientation auto-derived, explicit override, rootPx and dpr updates', () => {
  const env = createEnvState({ width: 800, height: 800 });
  assert.equal(env.orientation, 'landscape', 'width >= height defaults to landscape');
  env.setViewport({ width: 700, height: 900 });
  assert.equal(env.orientation, 'portrait');
  assert.ok(env.setViewport({ height: 600 }) & ENV_ORIENTATION);
  assert.equal(env.orientation, 'landscape');

  assert.equal(env.setFeature('orientation', 'landscape'), 0);
  assert.equal(env.orientation, 'landscape');
  assert.equal(env.setFeature('orientation', 'portrait'), ENV_ORIENTATION);
  assert.equal(env.orientation, 'portrait');
  assert.equal(env.setFeature('orientation', 'landscape'), ENV_ORIENTATION);
  env.setViewport({ width: 400, height: 900 });
  assert.equal(env.orientation, 'landscape', 'explicit override persists across viewport resize');
  env.setFeature('orientation', null);
  assert.equal(env.orientation, 'portrait');

  assert.equal(env.setRootPx(20), ENV_ROOT_PX);
  assert.equal(env.rootPx, 20);
  assert.equal(env.setRootPx(20), 0);
  assert.equal(evaluateMediaQuery('(min-width: 10rem)', createEnvState({ width: 160, rootPx: 16 })), true);
  assert.equal(compileMediaQuery('(min-width: 10rem)').mask & ENV_ROOT_PX, ENV_ROOT_PX);
  assert.ok(env.setViewport({ width: 500, height: 700, dpr: 2 }) & ENV_DPR);
});

test('② computeEnvMaskFromMediaQueries maps conditions to dependency bits', () => {
  const wOnly = computeEnvMaskFromMediaQueries(['(min-width: 600px)']);
  assert.equal(wOnly & ENV_W, ENV_W);
  assert.equal(wOnly & ENV_H, 0, 'width-only query must NOT set ENV_H');
  assert.equal(wOnly, ENV_W);

  const maxW = computeEnvMaskFromMediaQueries('(max-width: 600px)');
  assert.equal(maxW, ENV_W);
  assert.equal(computeEnvMaskFromMediaQueries('(width: 600px)'), ENV_W);
  assert.equal(computeEnvMaskFromMediaQueries('(hover: none)'), ENV_HOVER);
  assert.equal(computeEnvMaskFromMediaQueries('(pointer: coarse)'), ENV_POINTER);
  assert.equal(computeEnvMaskFromMediaQueries('(prefers-reduced-motion: reduce)'), ENV_REDUCED_MOTION);
  assert.equal(computeEnvMaskFromMediaQueries('prefers-reduced-motion: reduce'), ENV_REDUCED_MOTION);

  const combo = computeEnvMaskFromMediaQueries(['(min-width: 400px) and (max-width: 800px)']);
  assert.equal(combo, ENV_W);

  const mixed = computeEnvMaskFromMediaQueries([
    '(max-height: 720px) and (min-width: 981px)',
    '(max-aspect-ratio: 4 / 3)',
    '(orientation: landscape)',
    '(hover: none), (pointer: coarse)',
  ]);
  assert.equal(mixed & (ENV_W | ENV_H | ENV_ASPECT | ENV_ORIENTATION | ENV_HOVER | ENV_POINTER),
    ENV_W | ENV_H | ENV_ASPECT | ENV_ORIENTATION | ENV_HOVER | ENV_POINTER);
  assert.equal(computeEnvMaskFromMediaQueries([]), 0);
  assert.equal(Object.isFrozen(ENV_BITS), true);
});

test('③ height-only change (800->900): width-only template keeps G0; max-height:850px flips', () => {
  const registry = new EnvDependencyRegistry({ envState: { width: 1000, height: 800, rootPx: 16 } });
  registry.registerTemplate('tpl-width-only', { mediaQueries: ['(min-width: 600px)'] });
  registry.registerTemplate('tpl-max-height', { mediaQueries: ['(max-height: 850px)'] });
  registry.registerTemplate('tpl-static', { mediaQueries: [], usesRootPx: false, usesDpr: false });

  const widthRec = registry.getTemplate('tpl-width-only');
  assert.equal(widthRec.envMask & ENV_H, 0);
  assert.equal(widthRec.mediaQueryMatches[0], true);
  assert.equal(registry.getTemplate('tpl-max-height').mediaQueryMatches[0], true, '800 <= 850 initially');

  const res = registry.applyEnvChange({ height: 900 });
  assert.ok(res.changedEnvBits & ENV_H);
  assert.equal(res.changedEnvBits & ENV_W, 0, 'height-only change never sets ENV_W');
  assert.ok(!(res.changedEnvBits & widthRec.envMask), 'changedEnvBits does not intersect width-only envMask');
  assert.deepEqual(res.affectedTemplateIds, ['tpl-max-height']);
  assert.equal(res.unaffectedCount, 2);
  assert.deepEqual(res.mediaFlips, [
    { templateId: 'tpl-max-height', query: '(max-height: 850px)', from: true, to: false },
  ]);

  const widthAction = res.actions.find((a) => a.instanceIdOrTemplateId === 'tpl-width-only');
  const heightAction = res.actions.find((a) => a.instanceIdOrTemplateId === 'tpl-max-height');
  const staticAction = res.actions.find((a) => a.instanceIdOrTemplateId === 'tpl-static');
  assert.equal(widthAction.action, 'keep-g0');
  assert.equal(staticAction.action, 'keep-g0');
  assert.equal(heightAction.action, 'media-flip');
  assert.match(heightAction.reason, /max-height/);
  assert.equal(registry.getTemplate('tpl-max-height').mediaQueryMatches[0], false);

  const same = registry.applyEnvChange({ height: 900 });
  assert.equal(same.changedEnvBits, 0);
  assert.deepEqual(same.mediaFlips, []);
  assert.ok(same.actions.every((a) => a.action === 'keep-g0'));
});

test('④ rootPx-only change (16->20) invalidates usesRootPx:true, keeps unaffected templates', () => {
  const registry = new EnvDependencyRegistry({ envState: { width: 500, height: 600, rootPx: 16 } });
  registry.registerTemplate('tpl-rem', { usesRootPx: true });
  registry.registerTemplate('tpl-fixed-px', { mediaQueries: [], usesRootPx: false, usesDpr: false });
  registry.registerTemplate('tpl-rem-mq', { mediaQueries: ['(min-width: 30rem)'] });
  assert.ok(registry.getTemplate('tpl-rem').envMask & ENV_ROOT_PX);

  const res = registry.applyEnvChange({ rootPx: 20 });
  assert.equal(res.changedEnvBits, ENV_ROOT_PX);
  assert.deepEqual(res.affectedTemplateIds.sort(), ['tpl-rem', 'tpl-rem-mq']);
  assert.equal(res.unaffectedCount, 1);
  assert.deepEqual(res.mediaFlips, [
    { templateId: 'tpl-rem-mq', query: '(min-width: 30rem)', from: true, to: false },
  ]);
  const fixedAction = res.actions.find((a) => a.instanceIdOrTemplateId === 'tpl-fixed-px');
  const remAction = res.actions.find((a) => a.instanceIdOrTemplateId === 'tpl-rem');
  assert.equal(fixedAction.action, 'keep-g0');
  assert.equal(remAction.action, 'relayout');
  assert.match(remAction.reason, /rootPx/);
});

test('⑤ registerTemplate idempotency and precompile isolation from external mutations', () => {
  const registry = new EnvDependencyRegistry({ envState: { width: 500, height: 800 } });
  const inputQueries = ['(min-width: 600px)'];
  const opts = { mediaQueries: inputQueries, usesRootPx: false };

  const first = registry.registerTemplate('tpl-a', opts);
  const compiledBefore = registry.templates.get('tpl-a').compiledQueries;
  const second = registry.registerTemplate('tpl-a', { mediaQueries: ['(min-width: 600px)'], usesRootPx: false });
  assert.equal(first, second, 'identical re-registration returns identical record');
  assert.equal(registry.templates.get('tpl-a').compiledQueries, compiledBefore, 'compiled AST closures reused on idempotent call');
  assert.equal(registry.size, 1);

  inputQueries[0] = '(max-width: 100px)';
  inputQueries.push('(hover: none)');
  opts.mediaQueries = ['(max-width: 100px)'];
  first.mediaQueries[0] = '(max-width: 1px)';

  const stored = registry.getTemplate('tpl-a');
  assert.deepEqual(stored.mediaQueries, ['(min-width: 600px)']);
  assert.equal(stored.mediaQueryMatches[0], false);
  assert.equal(stored.envMask, ENV_W);

  const res = registry.applyEnvChange({ width: 700 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 'tpl-a', query: '(min-width: 600px)', from: false, to: true },
  ]);
  assert.equal(res.actions.find((a) => a.instanceIdOrTemplateId === 'tpl-a').action, 'media-flip');
});

function createMockSession() {
  const calls = { full: [], delta: [] };
  let kernelSteps = 0;
  return {
    calls,
    get kernelStepCount() { return kernelSteps; },
    get sendFullCount() { return calls.full.length; },
    get sendDeltaCount() { return calls.delta.length; },
    sendFull(descriptor) {
      calls.full.push(descriptor);
      kernelSteps += 1;
      return { status: 0 };
    },
    sendDelta(ops) {
      calls.delta.push(ops);
      kernelSteps += 1;
      return { status: 0, boxesSoA: { rects: [12, 14, 100, 40] } };
    },
  };
}

function registerCleanInstance(scheduler, id, templateId, overrides = {}) {
  return scheduler.registerInstance(Object.assign({
    instanceId: id,
    templateId,
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 300,
    cbH: 600,
    rootPx: 16,
  }, overrides));
}

test('⑥ LayoutScheduler.setViewport integration: mock session 0 calls on pure translation', () => {
  const session = createMockSession();
  const scheduler = new LayoutScheduler({ session });
  scheduler.setViewport(390, 800, 16);
  registerCleanInstance(scheduler, 'inst-fixed', 'tpl-fixed');

  assert.equal(scheduler.canUseG0('inst-fixed'), true);
  assert.equal(scheduler.setOrigin('inst-fixed', 50, 65), true);
  const summary = scheduler.flush('pure-origin');
  assert.equal(session.sendFullCount, 0);
  assert.equal(session.sendDeltaCount, 0);
  assert.equal(session.kernelStepCount, 0);
  assert.equal(summary.kernelCalls, 0);
  assert.deepEqual({ ...scheduler.getRect('inst-fixed') }, { x: 50, y: 65, w: 100, h: 40 });
  assert.equal(scheduler.getInstance('inst-fixed').dirtyLevel, DIRTY_CLEAN);

  scheduler.invalidateG0('inst-fixed');
  assert.equal(canUseG0(scheduler.getInstance('inst-fixed'), {}, scheduler.viewport), false);
});

test('⑥ bindLayoutScheduler adapter: height-only change keeps G0 for width-only/fixed templates', () => {
  const session = createMockSession();
  const scheduler = new LayoutScheduler({ session });
  scheduler.setViewport(390, 800, 16);

  registerCleanInstance(scheduler, 'inst-fixed', 'tpl-fixed');
  registerCleanInstance(scheduler, 'inst-vw', 'tpl-vw');
  registerCleanInstance(scheduler, 'inst-vh', 'tpl-vh');

  const registry = new EnvDependencyRegistry({
    envState: { width: 390, height: 800, rootPx: 16 },
  });
  registry.registerTemplate('tpl-fixed', { mediaQueries: [] });
  registry.registerTemplate('tpl-vw', { mediaQueries: ['(min-width: 400px)'] });
  registry.registerTemplate('tpl-vh', { mediaQueries: ['(max-height: 850px)'] });

  registry.registerInstance('inst-fixed', { templateId: 'tpl-fixed' });
  registry.registerInstance('inst-vw', { templateId: 'tpl-vw' });
  registry.registerInstance('inst-vh', { templateId: 'tpl-vh' });

  const binding = registry.bindLayoutScheduler(scheduler);
  assert.equal(typeof binding.applyEnvChange, 'function');
  assert.equal(scheduler.getInstance('inst-fixed').dependsOnViewport, false);
  assert.equal(scheduler.getInstance('inst-vw').dependsOnViewport, true);
  assert.equal(scheduler.layoutQueue.size, 0, 'bind at current viewport does not dirty records');

  const heightRes = binding.setViewport(390, 900, 16);
  assert.equal(heightRes.changedEnvBits & ENV_W, 0);
  assert.deepEqual(heightRes.affectedTemplateIds, ['tpl-vh']);
  assert.deepEqual(heightRes.mediaFlips, [
    { templateId: 'tpl-vh', query: '(max-height: 850px)', from: true, to: false },
  ]);

  const actionById = new Map(heightRes.actions.map((a) => [a.instanceIdOrTemplateId, a]));
  assert.equal(actionById.get('inst-fixed').action, 'keep-g0');
  assert.equal(actionById.get('inst-vw').action, 'keep-g0');
  assert.equal(actionById.get('inst-vh').action, 'media-flip');

  assert.equal(scheduler.getInstance('inst-fixed').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('inst-vw').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('inst-fixed').dependsOnViewport, false, 'record flags restored after setViewport');
  assert.equal(scheduler.getInstance('inst-vw').dependsOnViewport, true);
  assert.equal(scheduler.canUseG0('inst-fixed'), true, 'unaffected instance still passes canUseG0');
  assert.equal(scheduler.canUseG0('inst-vw'), true, 'width-only template keeps G0 when only height changed');
  assert.equal(scheduler.getInstance('inst-vh').dirtyLevel >= 3, true);

  const flushRes = scheduler.flush('height-change');
  assert.equal(session.sendFullCount, 0);
  assert.equal(session.sendDeltaCount, 1, 'only the media-flipped template relayouts via sendDelta');
  assert.equal(flushRes.kernelCalls, 1);
  assert.equal(scheduler.getInstance('inst-vh').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('inst-fixed').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('inst-vw').dirtyLevel, DIRTY_CLEAN);

  const widthRes = binding.applyEnvChange({ width: 500 });
  assert.deepEqual(widthRes.affectedTemplateIds, ['tpl-vw']);
  assert.deepEqual(widthRes.mediaFlips, [
    { templateId: 'tpl-vw', query: '(min-width: 400px)', from: false, to: true },
  ]);
  const widthAction = widthRes.actions.find((a) => a.instanceIdOrTemplateId === 'inst-vw');
  assert.equal(widthAction.action, 'media-flip');
  const fixedWidthAction = widthRes.actions.find((a) => a.instanceIdOrTemplateId === 'inst-fixed');
  assert.equal(fixedWidthAction.action, 'keep-g0');
  scheduler.flush('width-change');
  assert.equal(session.sendDeltaCount, 2, 'only tpl-vw added one more delta');
  assert.equal(session.sendFullCount, 0);

  const stillAboveThreshold = binding.applyEnvChange({ width: 550 });
  assert.equal(stillAboveThreshold.changedEnvBits & ENV_W, ENV_W);
  assert.deepEqual(stillAboveThreshold.mediaFlips, [], 'min-width:400px stays true at 550px');
  const vwStillMatch = stillAboveThreshold.actions.find((a) => a.instanceIdOrTemplateId === 'inst-vw');
  assert.equal(vwStillMatch.action, 'keep-g0', 'unchanged media matches do not recompute styles');
  assert.match(vwStillMatch.reason, /media-matches-unchanged/);

  registry.registerTemplate('tpl-vw-explicit', { mediaQueries: ['(min-width: 400px)'], usesWidth: true });
  registry.registerInstance('inst-vw-explicit', { templateId: 'tpl-vw-explicit' });
  const explicitChange = binding.applyEnvChange({ width: 560 });
  const explicitAction = explicitChange.actions.find((a) => a.instanceIdOrTemplateId === 'inst-vw-explicit');
  assert.equal(explicitAction.action, 'relayout');
  assert.equal(explicitChange.actions.find((a) => a.instanceIdOrTemplateId === 'inst-vw').action, 'keep-g0');
});

test('⑥ bindLayoutScheduler rootPx change routes rootPx dependency without invalidating fixed px', () => {
  const session = createMockSession();
  const scheduler = new LayoutScheduler({ session });
  scheduler.setViewport(800, 600, 16);
  registerCleanInstance(scheduler, 'inst-rem', 'tpl-rem');
  registerCleanInstance(scheduler, 'inst-px', 'tpl-px');

  const registry = new EnvDependencyRegistry({ envState: { width: 800, height: 600, rootPx: 16 } });
  registry.registerTemplate('tpl-rem', { usesRootPx: true });
  registry.registerTemplate('tpl-px', { usesRootPx: false });
  registry.registerInstance('inst-rem', { templateId: 'tpl-rem' });
  registry.registerInstance('inst-px', { templateId: 'tpl-px' });
  registry.bindLayoutScheduler(scheduler);

  const res = registry.applyEnvChange({ rootPx: 20 });
  assert.equal(res.changedEnvBits, ENV_ROOT_PX);
  assert.deepEqual(res.affectedTemplateIds, ['tpl-rem']);
  assert.equal(res.actions.find((a) => a.instanceIdOrTemplateId === 'inst-rem').action, 'relayout');
  assert.equal(res.actions.find((a) => a.instanceIdOrTemplateId === 'inst-px').action, 'keep-g0');
  assert.equal(scheduler.getInstance('inst-rem').rootPx, 20);
  assert.equal(scheduler.getInstance('inst-px').rootPx, 16);
  assert.equal(scheduler.getInstance('inst-px').dirtyLevel, DIRTY_CLEAN);

  scheduler.flush('rootpx-change');
  assert.equal(session.sendDeltaCount, 1);
  assert.equal(session.sendFullCount, 0);
});

test('src/viewport-env modules are browser-safe (no node: imports, no eval/new Function, LF)', () => {
  const files = ['env-state.mjs', 'dependency-tracker.mjs', 'index.mjs', 'safe-area.mjs'];
  for (const name of files) {
    const raw = readFileSync(join(here, '..', '..', 'src', 'viewport-env', name), 'utf8');
    const text = raw.replace(/\r\n?/g, '\n');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings`);
    assert.equal(/from\s+['"]node:/.test(text), false, `${name} must not import node:*`);
    assert.equal(/import\s*\(\s*['"]node:/.test(text), false, `${name} must not dynamic-import node:*`);
    assert.equal(text.includes('eval('), false);
    assert.equal(text.includes('new Function'), false);
  }
});
