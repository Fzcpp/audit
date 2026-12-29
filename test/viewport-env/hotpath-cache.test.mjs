import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_ORIENTATION,
  ENV_ASPECT,
  ENV_COLOR_SCHEME,
  createEnvState,
  evaluateMediaQuery,
  compileMediaQuery,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';

test('M46 snapshot memo: repeated snapshot() returns the same frozen object until a real change', () => {
  const env = createEnvState({
    width: 390, height: 844, dpr: 3, rootPx: 16,
    colorScheme: 'light',
    safeAreaInsets: { top: 20, bottom: 30 },
  });
  const s1 = env.snapshot();
  assert.equal(Object.isFrozen(s1), true);
  for (let i = 0; i < 100; i++) {
    assert.equal(env.snapshot(), s1, 'unchanged state reuses the memoized frozen snapshot');
  }
  assert.equal(env.getSafeAreaInsets(), s1.safeAreaInsets, 'memoized insets object is shared with the snapshot');
  assert.equal(Object.isFrozen(s1.safeAreaInsets), true);

  env.setViewport({ width: 500 });
  const s2 = env.snapshot();
  assert.notEqual(s2, s1, 'resize produces a fresh snapshot');
  assert.equal(s2.width, 500);
  assert.equal(s1.width, 390, 'prior snapshot is a point-in-time copy');

  // No-op patches must not churn the cached snapshot.
  assert.equal(env.setViewport({ width: 500 }), 0);
  assert.equal(env.snapshot(), s2, 'no-op setViewport keeps the cached snapshot');
  assert.equal(env.setRootPx(16), 0);
  assert.equal(env.snapshot(), s2);
  assert.equal(env.setFeature('color-scheme', 'light'), 0);
  assert.equal(env.snapshot(), s2, 'no-op setFeature keeps the cached snapshot');

  // Every mutator family invalidates: orientation override, color scheme,
  // DPR, rootPx, safe-area insets and direct field assignment.
  env.setFeature('orientation', 'landscape');
  const s3 = env.snapshot();
  assert.notEqual(s3, s2);
  assert.equal(s3.orientation, 'landscape');
  env.clearOrientationOverride();
  const s4 = env.snapshot();
  assert.notEqual(s4, s3);
  assert.equal(s4.orientation, 'portrait', 'clearing the override re-derives from width/height');

  env.setFeature('prefers-color-scheme', 'dark');
  const s5 = env.snapshot();
  assert.notEqual(s5, s4);
  assert.equal(s5.colorScheme, 'dark');
  assert.equal(s5['prefers-color-scheme'], 'dark');

  env.dpr = 2;
  const s6 = env.snapshot();
  assert.notEqual(s6, s5);
  assert.equal(s6.dpr, 2);

  env.rootPx = 20;
  const s7 = env.snapshot();
  assert.notEqual(s7, s6);
  assert.equal(s7.rootPx, 20);

  env.setSafeAreaInset('left', 9);
  const s8 = env.snapshot();
  assert.notEqual(s8, s7);
  assert.equal(s8.safeAreaInsetLeft, 9);
  assert.equal(env.getSafeAreaInsets(), s8.safeAreaInsets);
  assert.equal(env.getSafeAreaInsets().left, 9);

  // Same-value direct assignment is a no-op and keeps the cache.
  env.width = 500;
  assert.equal(env.snapshot(), s8, 'same-value width assignment does not churn the cache');
});

test('M46 snapshot memo: subscriber snapshots are point-in-time and stable across re-entrant reads', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const seen = [];
  const off = env.subscribe((snapshot) => { seen.push(snapshot); });
  env.setViewport({ width: 700 });
  env.setViewport({ width: 600 });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.equal(seen[0].width, 700, 'first notification snapshot unchanged by later update');
  assert.equal(seen[1].width, 600);
  assert.equal(env.snapshot(), seen[1], 'post-change snapshot() returns the notified snapshot');
  off();
});

test('M46 tracker: no-change patches keep the snapshot identity and stay cheap', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: { top: 20 } });
  const reg = new EnvDependencyRegistry(env);
  reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 600px)'] });
  reg.registerTemplate('t-orientation', { mediaQueries: ['(orientation: portrait)'] });

  const before = env.snapshot();
  const noop = reg.applyEnvChange({ width: 390, height: 844 });
  assert.equal(noop.changedEnvBits, 0);
  assert.deepEqual(noop.affectedTemplateIds, []);
  assert.deepEqual(noop.mediaFlips, []);
  assert.equal(noop.unaffectedCount, 2);
  assert.equal(env.snapshot(), before, 'tracker no-op does not churn the env snapshot');

  const resize = reg.applyEnvChange({ width: 900 });
  assert.ok(resize.changedEnvBits & ENV_W);
  assert.ok(resize.changedEnvBits & ENV_ORIENTATION);
  assert.ok(resize.changedEnvBits & ENV_ASPECT);
  assert.notEqual(env.snapshot(), before);
  assert.equal(env.snapshot().width, 900);

  // Same-value inset patch through the tracker is also a no-op.
  const after = env.snapshot();
  const insetNoop = reg.applyEnvChange({ safeAreaInsets: { top: 20 } });
  assert.equal(insetNoop.changedEnvBits, 0);
  assert.equal(env.snapshot(), after);

  const dark = reg.setFeature('prefers-color-scheme', 'dark');
  assert.ok(dark.changedEnvBits & ENV_COLOR_SCHEME);
  assert.equal(env.snapshot().colorScheme, 'dark');
});
