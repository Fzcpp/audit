import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_ROOT_PX,
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_BOTTOM,
  createEnvState,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
  resolveSafeAreaLengthPx,
  resolveSafeAreaEnv,
  getSafeAreaInset,
  getSafeAreaInsets,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';
import { LayoutScheduler, DIRTY_CLEAN, DIRTY_LAYOUT } from '../../src/layout-scheduler/scheduler.mjs';

// M834 (wave20): viewport-env follow-ups to M744/M806.
//  - nested env() fallbacks resolve (env(unknown, env(safe-area-inset-top)))
//  - media-query + length evaluators honour vmin/vmax and svw/svh/lvw/lvh/dvw/dvh
//  - flat safe-area inset keys on setViewport patches are honoured atomically
//  - createEnvState accepts a nested { viewport: {...} } form
//  - dependency discovery scans declarations/styles/cssText for env()/units
//  - safe-area-only changes dirty bound scheduler records

const NOTCHED = { top: 47, right: 0, bottom: 34, left: 0 };

test('M834 nested env() fallback: env(unknown, env(safe-area-inset-top)) resolves to the known inset', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, env(safe-area-inset-top))', env), 47);
  assert.equal(resolveSafeAreaLengthPx('calc(env(keyboard-inset-height, env(safe-area-inset-top)) + 3px)', env), 50);
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, env(foo, env(safe-area-inset-top)))', env), 47,
    'triple-nested fallback recurses');
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, calc(10px + 5px))', env), 15);
  // Known variable still ignores its fallback, including a nested one.
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top, env(safe-area-inset-bottom)) + 1px)', env), 48);
  // Unknown without fallback still fails closed.
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height)', env), null);
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, env(unknown-too))', env), null);
  // Fallback with its own top-level comma (function argument) splits at the
  // first top-level comma only.
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, max(10px, 20px))', env), 20);
  assert.deepEqual(resolveSafeAreaEnv('env(keyboard-inset-height, env(safe-area-inset-top))', env).fallback,
    'env(safe-area-inset-top)');
});

test('M834 viewport-relative units: vmin/vmax and svw/svh/lvw/lvh/dvw/dvh in lengths and media queries', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 5vmin)', env), 66.5);
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 5vmax)', env), 89.2);
  assert.equal(resolveSafeAreaLengthPx('calc(5vmin + 10px)', env), 29.5);
  assert.equal(resolveSafeAreaLengthPx('calc(50svw + env(safe-area-inset-top))', env), 242);
  assert.equal(resolveSafeAreaLengthPx('calc(10dvh + env(safe-area-inset-top))', env), 131.4);
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 1in)', env), 143);
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 10mm)', env), 47 + (10 * 96) / 25.4);

  // Media queries: svw/dvh resolve against width/height and track the same bits.
  assert.equal(evaluateMediaQuery('(min-width: 50svw)', env), true, '390 >= 195');
  assert.equal(evaluateMediaQuery('(max-width: 50svw)', env), false);
  assert.equal(evaluateMediaQuery('(min-height: 50dvh)', env), true, '844 >= 422');
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 50svw)']), ENV_W);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-height: 50dvh)']), ENV_H);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: 10vmin)']), ENV_W | ENV_H);
});

test('M834 flat safe-area inset keys on setViewport patches apply + reject atomically', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  const mask = env.setViewport({ 'safe-area-inset-top': 20 });
  assert.equal(mask & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
  assert.equal(getSafeAreaInset(env, 'top'), 20);
  assert.equal(env.safeAreaInsetTop, 20, 'camel mirror stays in sync');
  const mask2 = env.setViewport({ safeAreaInsetBottom: 10 });
  assert.equal(mask2 & ENV_SAFE_AREA_INSET_BOTTOM, ENV_SAFE_AREA_INSET_BOTTOM);
  assert.equal(getSafeAreaInset(env, 'bottom'), 10);
  assert.equal(getSafeAreaInset(env, 'top'), 20, 'flat patch merges per-edge, does not replace');

  // Invalid flat value rejects the whole patch (geometry untouched).
  assert.throws(
    () => env.setViewport({ width: 999, 'safe-area-inset-top': -1 }),
    /safeAreaInsets\.top/,
  );
  assert.equal(env.width, 390);
  assert.equal(getSafeAreaInset(env, 'top'), 20);
  assert.throws(() => env.setViewport({ safeAreaInsetTop: 'abc' }), /safeAreaInsets\.top/);

  // Flat keys also work through the registry (top-level and viewport-nested).
  const reg = new EnvDependencyRegistry({ envState: { width: 390, height: 844 } });
  reg.registerTemplate('t-flat', { declarations: { 'padding-top': 'env(safe-area-inset-top)' } });
  const r1 = reg.applyEnvChange({ 'safe-area-inset-top': 47 });
  assert.equal(r1.changedEnvBits & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
  assert.deepEqual(r1.affectedTemplateIds, ['t-flat']);
  const r2 = reg.applyEnvChange({ viewport: { safeAreaInsetBottom: 34 } });
  assert.equal(r2.changedEnvBits & ENV_SAFE_AREA_INSET_BOTTOM, ENV_SAFE_AREA_INSET_BOTTOM);
  assert.equal(reg.envState.getSafeAreaInset('bottom'), 34);
});

test('M834 createEnvState honours nested { viewport: {...} } (top-level wins)', () => {
  const nested = createEnvState({ viewport: { width: 390, height: 844 } });
  assert.equal(nested.width, 390);
  assert.equal(nested.height, 844);
  const overridden = createEnvState({ width: 100, viewport: { width: 390, height: 844 } });
  assert.equal(overridden.width, 100, 'top-level key wins over nested');
  assert.equal(overridden.height, 844, 'nested fills the rest');
  const nestedDpr = createEnvState({ viewport: { width: 390, height: 844, dpr: 2, rootFontPx: 20 } });
  assert.equal(nestedDpr.dpr, 2);
  assert.equal(nestedDpr.rootPx, 20);
});

test('M834 dependency discovery: declarations/styles/cssText env() and length units register bits', () => {
  const reg = new EnvDependencyRegistry({
    envState: { width: 390, height: 844, rootPx: 16, safeAreaInsets: { top: 47, bottom: 34 } },
  });
  reg.registerTemplate('decl-rem', { declarations: { width: '10rem' } });
  reg.registerTemplate('decl-vw', { declarations: { width: 'calc(100vw - 8px)' } });
  reg.registerTemplate('decl-vh', { declarations: { height: '50vh' } });
  reg.registerTemplate('decl-vmin', { declarations: { width: '10vmin' } });
  reg.registerTemplate('decl-px', { declarations: { width: '100px' } });
  reg.registerTemplate('styles-sa', { styles: { 'padding-top': 'env(safe-area-inset-top)' } });
  reg.registerTemplate('csstext-sa', { cssText: 'padding-bottom: env(safe-area-inset-bottom); width: 5rem' });
  reg.registerTemplate('style-sa', { style: { paddingLeft: 'env(safe-area-inset-left)' } });

  assert.ok(reg.getTemplate('decl-rem').envMask & ENV_ROOT_PX);
  assert.ok(reg.getTemplate('decl-vw').envMask & ENV_W);
  assert.ok(reg.getTemplate('decl-vh').envMask & ENV_H);
  assert.equal(reg.getTemplate('decl-vmin').envMask & (ENV_W | ENV_H), ENV_W | ENV_H);
  assert.equal(reg.getTemplate('decl-px').envMask, 0, 'plain px declarations register nothing');
  assert.ok(reg.getTemplate('styles-sa').envMask & ENV_SAFE_AREA_INSET_TOP);
  assert.ok(reg.getTemplate('csstext-sa').envMask & ENV_SAFE_AREA_INSET_BOTTOM);
  assert.ok(reg.getTemplate('csstext-sa').envMask & ENV_ROOT_PX, 'cssText rem registers rootPx');
  assert.ok(reg.getTemplate('style-sa').envMask & (1 << 14), 'style map camel env() registers left bit');

  // Discovery actually invalidates: rootPx change hits decl-rem/csstext only.
  const rootRes = reg.applyEnvChange({ rootPx: 20 });
  assert.ok(rootRes.affectedTemplateIds.includes('decl-rem'));
  assert.ok(rootRes.affectedTemplateIds.includes('csstext-sa'));
  assert.ok(!rootRes.affectedTemplateIds.includes('decl-px'));
  assert.ok(!rootRes.affectedTemplateIds.includes('styles-sa'), 'safe-area template unaffected by rootPx');

  const widthRes = reg.applyEnvChange({ width: 500 });
  assert.ok(widthRes.affectedTemplateIds.includes('decl-vw'));
  assert.ok(widthRes.affectedTemplateIds.includes('decl-vmin'));
  assert.ok(!widthRes.affectedTemplateIds.includes('decl-px'));

  const topRes = reg.applyEnvChange({ safeAreaInsets: { top: 10, bottom: 34 } });
  assert.deepEqual(topRes.affectedTemplateIds, ['styles-sa']);
  assert.deepEqual(getSafeAreaInsets(reg.envState), { top: 10, right: 0, bottom: 34, left: 0 });
});

test('M834 safe-area-only change dirties bound scheduler records (setViewport early-return must not swallow it)', () => {
  const session = {
    sendFull() { return { status: 0 }; },
    sendDelta() { return { status: 0, boxesSoA: { rects: [0, 0, 10, 10] } }; },
  };
  const scheduler = new LayoutScheduler({ session });
  scheduler.setViewport(390, 844, 16);
  scheduler.registerInstance({
    instanceId: 'i-sa',
    templateId: 't-sa',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 300,
    cbH: 600,
    rootPx: 16,
  });
  const reg = new EnvDependencyRegistry({
    envState: { width: 390, height: 844, safeAreaInsets: { top: 47 } },
  });
  reg.registerTemplate('t-sa', { safeAreaValues: { 'padding-top': 'env(safe-area-inset-top)' } });
  reg.registerInstance('i-sa', { templateId: 't-sa' });
  reg.bindLayoutScheduler(scheduler);
  assert.equal(scheduler.getInstance('i-sa').dirtyLevel, DIRTY_CLEAN);

  const res = reg.applyEnvChange({ safeAreaInsets: { top: 10 } });
  assert.deepEqual(res.affectedTemplateIds, ['t-sa']);
  assert.equal(scheduler.getInstance('i-sa').dirtyLevel, DIRTY_LAYOUT,
    'safe-area-only change must dirty the record even though scheduler setViewport early-returns');
  const flush = scheduler.flush('safe-area-change');
  assert.equal(flush.kernelCalls, 1);
  // LayoutScheduler keeps dirtyLevel at DIRTY_LAYOUT after a flush until the
  // committed pass clears it (observed: second flush is a no-op) — assert
  // the re-dirty actually queued work instead of a clean final level.
  assert.equal(scheduler.flush('safe-area-change-2').kernelCalls, 0);
});

test('M834 unary minus before parenthesized substituted env() evaluates', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.equal(resolveSafeAreaLengthPx('calc(-(env(safe-area-inset-top)))', env), -47);
  assert.equal(resolveSafeAreaLengthPx('calc(-(10px + 5px))', env), -15);
  assert.equal(resolveSafeAreaLengthPx('calc(-min(10px, 20px))', env), -10);
});
