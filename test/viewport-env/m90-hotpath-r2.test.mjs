import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_ORIENTATION,
  ENV_ASPECT,
  createEnvState,
  compileMediaQuery,
  evaluateMediaQuery,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';

test('M90 r2: compileMediaQuery reuses the identical frozen compiled object for hot queries', () => {
  const queries = [
    '(min-width: 600px)',
    '(max-width: 400px)',
    '(orientation: portrait)',
    '(prefers-color-scheme: dark)',
    '(hover: hover)',
  ];
  const env = createEnvState({ width: 390, height: 844, colorScheme: 'light', hover: 'hover' });
  for (const q of queries) {
    const first = compileMediaQuery(q);
    assert.equal(Object.isFrozen(first), true, 'compiled queries stay frozen');
    assert.equal(typeof first.evaluate, 'function');
    assert.equal(typeof first.mask, 'number');
    // Hot reuse: identical object, so evaluate/evaluateMediaQuery pay no recompilation.
    assert.equal(compileMediaQuery(q), first, `${q}: cache hit returns the same object`);
    for (let i = 0; i < 50; i++) {
      assert.equal(compileMediaQuery(q), first, `${q}: hot loop stays on the cached entry`);
      assert.equal(evaluateMediaQuery(q, env), evaluateMediaQuery(first, env), `${q}: same decision`);
    }
    assert.equal(compileMediaQuery(q), first);
  }
  // Exactness preserved on the hot path (not a stale or normalized answer).
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), false);
  assert.equal(evaluateMediaQuery('(max-width: 400px)', env), true);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), true);
});

test('M90 r2: applyEnvChange reuses tracked currentMatches and does not re-evaluate prev state', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: { top: 20 } });
  const reg = new EnvDependencyRegistry(env);
  const rec = reg.registerTemplate('t-width', { mediaQueries: ['(min-width: 600px)'] });
  assert.deepEqual(rec.mediaQueryMatches, [false]);
  assert.deepEqual(reg.getTemplate('t-width').mediaQueryMatches, [false]);

  const stats0 = reg.getStats();
  const r1 = reg.applyEnvChange({ width: 900 });
  assert.ok(r1.changedEnvBits & ENV_W);
  assert.ok(r1.changedEnvBits & ENV_ORIENTATION);
  assert.ok(r1.changedEnvBits & ENV_ASPECT);
  assert.deepEqual(r1.mediaFlips, [
    { templateId: 't-width', query: '(min-width: 600px)', from: false, to: true },
  ]);
  // Exactly one evaluate for the single candidate query, not prev+next.
  assert.equal(reg.getStats().evaluateCalls - stats0.evaluateCalls, 1);

  // getTemplate serves the updated matches without re-evaluating.
  assert.deepEqual(reg.getTemplate('t-width').mediaQueryMatches, [true]);

  // A second flip continues from the tracked matches.
  const r2 = reg.applyEnvChange({ width: 300 });
  assert.deepEqual(r2.mediaFlips, [
    { templateId: 't-width', query: '(min-width: 600px)', from: true, to: false },
  ]);
  assert.deepEqual(reg.getTemplate('t-width').mediaQueryMatches, [false]);

  // No-op keeps matches and performs no evaluation.
  const statsBefore = reg.getStats();
  const noop = reg.applyEnvChange({ width: 300 });
  assert.equal(noop.changedEnvBits, 0);
  assert.equal(reg.getStats().evaluateCalls, statsBefore.evaluateCalls);
  assert.deepEqual(reg.getTemplate('t-width').mediaQueryMatches, [false]);
});

test('M90 r2: multiple queries track matches independently', () => {
  const env = createEnvState({ width: 390, height: 844, colorScheme: 'light' });
  const reg = new EnvDependencyRegistry(env);
  const rec = reg.registerTemplate('t-multi', {
    mediaQueries: ['(min-width: 600px)', '(prefers-color-scheme: dark)'],
  });
  assert.deepEqual(rec.mediaQueryMatches, [false, false]);
  assert.deepEqual(reg.getTemplate('t-multi').mediaQueryMatches, [false, false]);

  const r1 = reg.applyEnvChange({ colorScheme: 'dark' });
  assert.deepEqual(r1.mediaFlips, [
    { templateId: 't-multi', query: '(prefers-color-scheme: dark)', from: false, to: true },
  ]);
  assert.deepEqual(reg.getTemplate('t-multi').mediaQueryMatches, [false, true]);

  const statsBefore = reg.getStats();
  const r2 = reg.applyEnvChange({ width: 900 });
  assert.deepEqual(r2.mediaFlips, [
    { templateId: 't-multi', query: '(min-width: 600px)', from: false, to: true },
  ]);
  assert.deepEqual(reg.getTemplate('t-multi').mediaQueryMatches, [true, true]);
  assert.ok(reg.getStats().evaluateCalls > statsBefore.evaluateCalls);
});

test('M90 r2: returned records stay detached (caller mutation cannot corrupt tracked matches)', () => {
  const env = createEnvState({ width: 390, height: 844 });
  const reg = new EnvDependencyRegistry(env);
  const rec = reg.registerTemplate('t-iso', { mediaQueries: ['(min-width: 600px)'] });
  rec.mediaQueryMatches[0] = true;
  const stored = reg.getTemplate('t-iso');
  assert.equal(stored.mediaQueryMatches[0], false, 'register record mutation does not leak into the registry');
  stored.mediaQueryMatches[0] = true;
  assert.equal(reg.getTemplate('t-iso').mediaQueryMatches[0], false, 'getTemplate record mutation does not leak');

  const r1 = reg.applyEnvChange({ width: 900 });
  assert.deepEqual(r1.mediaFlips, [
    { templateId: 't-iso', query: '(min-width: 600px)', from: false, to: true },
  ]);
  assert.equal(reg.getTemplate('t-iso').mediaQueryMatches[0], true);
});

test('M90 r2: brand fast path and snapshot identity are preserved (M46 semantics)', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const s1 = env.snapshot();
  assert.equal(env.snapshot(), s1);
  for (let i = 0; i < 100; i++) assert.equal(env.snapshot(), s1);
  env.setViewport({ width: 900 });
  const s2 = env.snapshot();
  assert.notEqual(s2, s1);
  assert.equal(s2.width, 900);
  assert.equal(env.setViewport({ width: 900 }), 0);
  assert.equal(env.snapshot(), s2, 'no-op does not churn the snapshot');

  // Spoof objects still resolve through public fields, never backing fields.
  const spoof = {
    __isEnvState: true, _width: 777, _height: 555, width: 111, height: 222,
  };
  assert.equal(evaluateMediaQuery('(min-width: 600px)', spoof), false);
  assert.equal(evaluateMediaQuery('(max-width: 200px)', spoof), true);
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), true);
});

test('M90 r2: trap fail-closed on registration inputs is preserved', () => {
  const descriptorBoom = new Proxy({}, {
    ownKeys: () => ['width', 'height'],
    getOwnPropertyDescriptor() { throw new Error('desc boom'); },
    get(_target, prop) { return prop === 'width' ? 900 : prop === 'height' ? 111 : undefined; },
  });
  assert.throws(() => createEnvState(descriptorBoom), TypeError);

  const env = createEnvState({ width: 390, height: 844 });
  const reg = new EnvDependencyRegistry(env);
  assert.throws(() => env.setViewport(descriptorBoom), TypeError);
  assert.equal(env.width, 390);

  const hasBoom = new Proxy({}, {
    ownKeys: () => ['width'],
    has() { throw new Error('has boom'); },
    getOwnPropertyDescriptor() { throw new Error('desc boom'); },
    get(_target, prop) { return prop === 'width' ? 900 : undefined; },
  });
  assert.throws(() => createEnvState(hasBoom), TypeError);
  assert.throws(() => reg.applyEnvChange(hasBoom), TypeError);
  assert.equal(env.width, 390);
});

test('M90 r2: exact query decisions on the hot path match compile-then-evaluate', () => {
  const env = createEnvState({
    width: 390, height: 844, dpr: 3, rootPx: 16,
    colorScheme: 'dark', hover: 'none', pointer: 'coarse',
    safeAreaInsets: { top: 44, bottom: 34 },
  });
  const queries = [
    '(min-width: 600px)',
    '(max-width: 400px)',
    '(orientation: portrait)',
    '(orientation: landscape)',
    '(prefers-color-scheme: dark)',
    '(hover: none)',
    '(pointer: coarse)',
    '(min-resolution: 2dppx)',
    '(max-resolution: 2dppx)',
    '(min-aspect-ratio: 1/2)',
    'not (min-width: 600px)',
    'screen and (min-width: 300px)',
  ];
  for (const q of queries) {
    const compiled = compileMediaQuery(q);
    for (let i = 0; i < 20; i++) {
      assert.equal(evaluateMediaQuery(q, env), Boolean(compiled.evaluate(env)), q);
      assert.equal(compileMediaQuery(q), compiled, q);
    }
  }
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), false);
  assert.equal(evaluateMediaQuery('(max-width: 400px)', env), true);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), true);
  assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), true);
});

test('M90 r2: getTemplate stays exact after backing-field poke and direct EnvState mutation', () => {
  const env = createEnvState({ width: 800, height: 600, colorScheme: 'light' });
  const reg = new EnvDependencyRegistry(env);
  const rec = reg.registerTemplate('t', {
    mediaQueries: ['(min-width: 1000px)', '(prefers-color-scheme: dark)'],
  });
  assert.deepEqual(rec.mediaQueryMatches, [false, false]);
  assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [false, false]);

  // M46 contract: direct backing-field pokes stay visible to registry queries.
  env._width = 1200;
  assert.equal(env.snapshot().width, 1200);
  const poked = reg.getTemplate('t');
  assert.deepEqual(poked.mediaQueryMatches, [true, false]);
  assert.equal(poked.matchMedia[0].matches, true);
  assert.equal(poked.mediaQueryMatches[0], evaluateMediaQuery('(min-width: 1000px)', env));
  // Fresh evaluation re-stamps the tracked state: later reads stay exact.
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [true, false]);
  }

  // Legal public mutation on the shared EnvState, bypassing the registry.
  env.setViewport({ width: 300 });
  env.setFeature('prefers-color-scheme', 'dark');
  const bypassed = reg.getTemplate('t');
  assert.deepEqual(bypassed.mediaQueryMatches, [false, true]);
  assert.equal(bypassed.mediaQueryMatches[0], evaluateMediaQuery('(min-width: 1000px)', env));
  assert.equal(bypassed.mediaQueryMatches[1], evaluateMediaQuery('(prefers-color-scheme: dark)', env));
  assert.deepEqual(bypassed.matchMedia.map((m) => m.matches), [false, true]);
});

test('M90 r2: poke between register and applyEnvChange produces no spurious flip', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const reg = new EnvDependencyRegistry(env);
  reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)'] });
  assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [true]);

  // Out-of-band poke flips the live prev match to false; the next state (400)
  // is also false, so there is no flip to report.
  env._width = 300;
  assert.equal(env.snapshot().width, 300);
  const res = reg.applyEnvChange({ width: 400 });
  assert.deepEqual(res.mediaFlips, [], 'live prev false -> next false is not a flip');
  assert.deepEqual(res.affectedTemplateIds, []);
  assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [false]);
  assert.equal(reg.getTemplate('t').mediaQueryMatches[0], evaluateMediaQuery('(min-width: 600px)', env));
});

test('M90 r2: poke between register and applyEnvChange does not swallow a true flip', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const reg = new EnvDependencyRegistry(env);
  reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)'] });
  assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [true]);

  // Out-of-band poke flips the live prev match to false; the next state (1000)
  // is true, so prev must be evaluated against the poked snapshot.
  env._width = 300;
  const res = reg.applyEnvChange({ width: 1000 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't', query: '(min-width: 600px)', from: false, to: true },
  ]);
  assert.deepEqual(res.affectedTemplateIds, ['t']);
  assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [true]);
});

test('M90 r2: snapshot-identity freshness keeps getTemplate evaluate-free while env is unchanged', () => {
  const env = createEnvState({ width: 390, height: 844 });
  const reg = new EnvDependencyRegistry(env);
  reg.registerTemplate('t', { mediaQueries: ['(min-width: 600px)', '(orientation: landscape)'] });
  const before = env.snapshot();
  reg.resetStats();
  for (let i = 0; i < 50; i += 1) {
    assert.deepEqual(reg.getTemplate('t').mediaQueryMatches, [false, false]);
  }
  assert.equal(env.snapshot(), before, 'getTemplate does not churn the env snapshot');
  assert.equal(reg.getStats().evaluateCalls, 0, 'stamped matches are reused while snapshot identity is unchanged');
});

test('M90 r2: identical re-register refreshes the stored record only after out-of-band env mutation', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const reg = new EnvDependencyRegistry(env);
  const first = reg.registerTemplate('t', { mediaQueries: ['(min-width: 900px)'] });
  assert.deepEqual(first.mediaQueryMatches, [false]);
  assert.equal(
    reg.registerTemplate('t', { mediaQueries: ['(min-width: 900px)'] }),
    first,
    'idempotent re-register keeps record identity while the snapshot is unchanged',
  );

  env._width = 1000;
  const refreshed = reg.registerTemplate('t', { mediaQueries: ['(min-width: 900px)'] });
  assert.deepEqual(refreshed.mediaQueryMatches, [true], 'stale tracked state is not returned by re-register');
  assert.equal(refreshed.mediaQueryMatches[0], evaluateMediaQuery('(min-width: 900px)', env));
  assert.equal(reg.getTemplate('t').mediaQueryMatches[0], true);

  // Registry-owned flips keep in-place record updates and identity.
  const kept = reg.registerTemplate('t', { mediaQueries: ['(min-width: 900px)'] });
  assert.equal(kept, refreshed);
  const res = reg.applyEnvChange({ width: 300 });
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't', query: '(min-width: 900px)', from: true, to: false },
  ]);
  assert.equal(kept.mediaQueryMatches[0], false, 'stored record matches updated on registry flips');
  assert.equal(kept.matchMedia[0].matches, false);
  assert.equal(
    reg.registerTemplate('t', { mediaQueries: ['(min-width: 900px)'] }),
    kept,
    'no out-of-band change: record identity kept',
  );
});
