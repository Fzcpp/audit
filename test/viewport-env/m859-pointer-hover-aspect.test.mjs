import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_HOVER,
  ENV_POINTER,
  ENV_ASPECT,
  createEnvState,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
  isKnownEnvFeature,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';

test('M859 getter surface: kebab duck-typed reads match camelCase state', () => {
  const env = createEnvState({
    width: 1200,
    height: 800,
    hover: 'none',
    pointer: 'coarse',
    anyHover: 'hover',
    anyPointer: 'fine',
  });
  assert.equal(env['any-hover'], 'hover');
  assert.equal(env['any-pointer'], 'fine');
  assert.equal(env['aspect-ratio'], 1.5);
  assert.equal(env.aspectRatio, 1.5);
  assert.equal(env['prefers-color-scheme'], 'light');
  assert.equal(env['prefers-reduced-motion'], 'no-preference');

  const snap = env.snapshot();
  assert.equal(snap['any-hover'], 'hover');
  assert.equal(snap['any-pointer'], 'fine');
  assert.equal(snap['aspect-ratio'], 1.5);
  assert.equal(snap['prefers-color-scheme'], 'light');
  assert.equal(snap.pointerCoarse, true);

  assert.equal(env.getFeature('aspect-ratio'), 1.5);
  assert.equal(env.getFeature('aspectRatio'), 1.5);
  assert.equal(env.getFeature('pointerCoarse'), true);
  assert.equal(env.getFeature('pointer-coarse'), true);
  assert.equal(isKnownEnvFeature('aspect-ratio'), true);
  assert.equal(isKnownEnvFeature('pointerCoarse'), true);
  assert.equal(isKnownEnvFeature('anyPointer'), true);

  // Direct assignment to anyHover/anyPointer is read back through the same
  // backing override, so duck-typed consumers see one consistent value.
  env.anyPointer = 'none';
  assert.equal(env.anyPointer, 'none');
  assert.equal(env['any-pointer'], 'none');
  assert.equal(evaluateMediaQuery('(any-pointer: none)', env), true);
  assert.equal(env.getFeature('any-pointer'), 'none');

  // air-style matchesMedia consumes the EnvState duck-typed (width/height/
  // prefersReducedMotion); hover/pointer/aspect queries there are fail-closed
  // by design, but the EnvState itself must evaluate them correctly.
  assert.equal(matchesMedia('(min-width: 1000px)', env), true);
});

test('M859 setViewport applies pointer/hover/any-* atomically and returns bits', () => {
  const env = createEnvState({ width: 800, height: 600, hover: 'hover', pointer: 'fine' });
  const bits = env.setViewport({ pointer: 'coarse', hover: 'none' });
  assert.equal(bits & ENV_POINTER, ENV_POINTER);
  assert.equal(bits & ENV_HOVER, ENV_HOVER);
  assert.equal(env.pointer, 'coarse');
  assert.equal(env.hover, 'none');
  assert.equal(env.anyPointer, 'coarse', 'any-pointer follows pointer without an override');
  assert.equal(env.anyHover, 'none', 'any-hover follows hover without an override');
  assert.equal(evaluateMediaQuery('(pointer: coarse)', env), true);
  assert.equal(evaluateMediaQuery('(hover: none)', env), true);

  assert.equal(env.setViewport({ pointer: 'coarse' }), 0, 'no-op pointer patch returns 0');

  // Boolean pointerCoarse alias rides the same atomic patch.
  const boolBits = env.setViewport({ pointerCoarse: false });
  assert.equal(boolBits & ENV_POINTER, ENV_POINTER);
  assert.equal(env.pointer, 'fine');

  // Invalid values reject the whole patch: geometry stays untouched.
  assert.throws(() => env.setViewport({ width: 900, pointer: 'bogus' }), /pointer/);
  assert.equal(env.width, 800);
  assert.equal(env.pointer, 'fine');
  assert.throws(() => env.setViewport({ width: 900, hover: 'bogus' }), /hover/);
  assert.equal(env.width, 800);
  assert.equal(env.hover, 'none');

  // any-hover / any-pointer keys in setViewport set only the override.
  const anyBits = env.setViewport({ 'any-pointer': 'none', 'any-hover': 'hover' });
  assert.equal(anyBits & ENV_POINTER, ENV_POINTER);
  assert.equal(anyBits & ENV_HOVER, ENV_HOVER);
  assert.equal(env.pointer, 'fine', 'primary pointer untouched by any-pointer patch');
  assert.equal(env.hover, 'none', 'primary hover untouched by any-hover patch');
  assert.equal(env.anyPointer, 'none');
  assert.equal(env.anyHover, 'hover');
});

test('M859 setFeature: aspect-ratio and pointerCoarse are first-class features', () => {
  const env = createEnvState({ width: 800, height: 600 });
  // Aspect-only patch keeps the larger axis and resizes the other.
  const bits = env.setFeature('aspect-ratio', 2);
  assert.equal(bits & ENV_ASPECT, ENV_ASPECT);
  assert.equal(bits & ENV_H, ENV_H, 'height resized to satisfy the ratio');
  assert.equal(env.width, 800);
  assert.equal(env.height, 400);
  assert.equal(env.aspectRatio, 2);
  assert.equal(evaluateMediaQuery('(aspect-ratio: 2)', env), true);
  assert.equal(evaluateMediaQuery('(min-aspect-ratio: 16/9)', env), true);

  // No-op aspect patch (ratio already satisfied) returns 0.
  assert.equal(env.setFeature('aspect-ratio', '2/1'), 0);

  // Portrait keeps height, grows width.
  const tall = createEnvState({ width: 600, height: 800 });
  tall.setFeature('aspectRatio', '3/2');
  assert.equal(tall.height, 800);
  assert.equal(tall.width, 1200);
  assert.equal(tall.aspectRatio, 1.5);

  // Invalid ratios reject without mutating geometry.
  assert.throws(() => env.setFeature('aspect-ratio', 'bogus'), /aspect-ratio/);
  assert.throws(() => env.setFeature('aspect-ratio', 0), /aspect-ratio/);
  assert.throws(() => env.setFeature('aspect-ratio', -1), /aspect-ratio/);
  assert.equal(env.width, 800);
  assert.equal(env.height, 400);

  // pointerCoarse boolean feature writes through to pointer + any-pointer.
  const pc = createEnvState({ width: 800, height: 600, pointer: 'fine' });
  assert.equal(pc.setFeature('pointerCoarse', true) & ENV_POINTER, ENV_POINTER);
  assert.equal(pc.pointer, 'coarse');
  assert.equal(pc.anyPointer, 'coarse');
  assert.equal(pc.getFeature('pointerCoarse'), true);
  assert.equal(pc.setFeature('pointer-coarse', false) & ENV_POINTER, ENV_POINTER);
  assert.equal(pc.pointer, 'fine');

  // Clearing an any-* override with null falls back to the primary feature.
  const ov = createEnvState({ width: 800, height: 600, hover: 'none', pointer: 'fine' });
  ov.setFeature('any-hover', 'hover');
  assert.equal(ov.anyHover, 'hover');
  const clearBits = ov.setFeature('any-hover', null);
  assert.equal(clearBits & ENV_HOVER, ENV_HOVER);
  assert.equal(ov.anyHover, 'none', 'cleared override follows primary hover again');
  ov.setFeature('any-pointer', 'coarse');
  ov.setFeature('any-pointer', null);
  assert.equal(ov.anyPointer, 'fine');

  // pointer boolean input is accepted (true -> coarse) like hover booleans.
  assert.equal(createEnvState({ width: 800, height: 600, pointer: true }).pointer, 'coarse');
});

test('M859 constructor: aspect keys derive the missing axis, invalid shapes reject', () => {
  const byWidth = createEnvState({ width: 800, 'aspect-ratio': '16/9' });
  assert.equal(byWidth.width, 800);
  assert.equal(byWidth.height, 450);
  assert.ok(Math.abs(byWidth.aspectRatio - 16 / 9) < 1e-12);

  const byHeight = createEnvState({ height: 900, aspectRatio: 2 });
  assert.equal(byHeight.width, 1800);
  assert.equal(byHeight.height, 900);

  // Explicit width+height win over a contradictory aspect key.
  const both = createEnvState({ width: 800, height: 600, aspectRatio: 2 });
  assert.equal(both.width, 800);
  assert.equal(both.height, 600);

  assert.throws(() => createEnvState({ width: 800, height: 600, aspectRatio: 'x' }), /aspect-ratio/);
  assert.throws(() => createEnvState({ width: 800, height: 600, aspectRatio: 0 }), /aspect-ratio/);
});

test('M859 registry: pointer/hover/aspect dependency bits and invalidation', () => {
  const reg = new EnvDependencyRegistry({
    envState: { width: 800, height: 600, hover: 'hover', pointer: 'fine' },
  });
  reg.registerTemplate('t-pointer', { mediaQueries: ['(pointer: coarse)'] });
  reg.registerTemplate('t-hover', { mediaQueries: ['(hover: none)'] });
  reg.registerTemplate('t-aspect', { mediaQueries: ['(min-aspect-ratio: 16/9)'] });
  reg.registerTemplate('t-fixed', { mediaQueries: [] });

  // Dependency bits: discrete features now surface in `dependencies` too.
  assert.equal(computeEnvMaskFromMediaQueries(['(pointer: coarse)']), ENV_POINTER);
  assert.equal(computeEnvMaskFromMediaQueries(['(aspect-ratio: 4/3)']), ENV_ASPECT);
  assert.deepEqual(reg.getTemplate('t-pointer').dependencies, ['pointer']);
  assert.deepEqual(reg.getTemplate('t-hover').dependencies, ['hover']);
  assert.deepEqual(reg.getTemplate('t-aspect').dependencies, ['aspect-ratio']);
  assert.equal(reg.getTemplate('t-pointer').envMask & ENV_POINTER, ENV_POINTER);
  assert.equal(reg.getTemplate('t-aspect').envMask & ENV_ASPECT, ENV_ASPECT);

  // Nested viewport patches carrying pointer/hover now reach setViewport.
  const nested = reg.setViewport({ viewport: { pointer: 'coarse' } });
  assert.equal(nested.changedEnvBits & ENV_POINTER, ENV_POINTER);
  assert.deepEqual(nested.mediaFlips, [
    { templateId: 't-pointer', query: '(pointer: coarse)', from: false, to: true },
  ]);

  const hoverRes = reg.applyEnvChange({ hover: 'none' });
  assert.deepEqual(hoverRes.affectedTemplateIds, ['t-hover']);
  assert.equal(hoverRes.mediaFlips[0].templateId, 't-hover');

  // Aspect-only change through the registry resizes height and flips.
  const aspectRes = reg.applyEnvChange({ aspectRatio: 2 });
  assert.equal(aspectRes.changedEnvBits & ENV_ASPECT, ENV_ASPECT);
  assert.deepEqual(aspectRes.mediaFlips, [
    { templateId: 't-aspect', query: '(min-aspect-ratio: 16/9)', from: false, to: true },
  ]);
  assert.equal(reg.envState.height, 400);
  assert.equal(reg.envState.aspectRatio, 2);

  // setFeature path through the registry for aspect-ratio.
  const backRes = reg.setFeature('aspect-ratio', '4/3');
  assert.equal(backRes.changedEnvBits & ENV_ASPECT, ENV_ASPECT);
  assert.equal(reg.envState.aspectRatio > 1.34, false, '4/3 patch lands below 16/9 again');
  assert.deepEqual(backRes.mediaFlips, [
    { templateId: 't-aspect', query: '(min-aspect-ratio: 16/9)', from: true, to: false },
  ]);

  // Unrelated templates stay untouched through all of the above.
  const fixed = reg.getTemplate('t-fixed');
  assert.equal(fixed.envMask, 0);
});

test('M859 bare pointer/hover features and none values evaluate per spec', () => {
  const noneEnv = createEnvState({ width: 800, height: 600, hover: 'none', pointer: 'none' });
  assert.equal(evaluateMediaQuery('(hover)', noneEnv), false);
  assert.equal(evaluateMediaQuery('(pointer)', noneEnv), false);
  assert.equal(evaluateMediaQuery('(any-hover)', noneEnv), false);
  assert.equal(evaluateMediaQuery('(any-pointer)', noneEnv), false);
  assert.equal(evaluateMediaQuery('(hover: none)', noneEnv), true);
  assert.equal(evaluateMediaQuery('(pointer: none)', noneEnv), true);
  assert.equal(evaluateMediaQuery('(any-pointer: none)', noneEnv), true);

  const fineEnv = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(hover)', fineEnv), true);
  assert.equal(evaluateMediaQuery('(pointer)', fineEnv), true);
  assert.equal(evaluateMediaQuery('(any-hover: hover)', fineEnv), true);
  assert.equal(evaluateMediaQuery('(any-pointer: fine)', fineEnv), true);
  assert.equal(evaluateMediaQuery('(pointer: coarse)', fineEnv), false);
});
