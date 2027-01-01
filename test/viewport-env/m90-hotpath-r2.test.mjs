import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_ORIENTATION,
  ENV_ASPECT,
  ENV_COLOR_SCHEME,
  createEnvState,
  compileMediaQuery,
  evaluateMediaQuery,
} from '../../src/viewport-env/env-state.mjs';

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

test('M90 r2: evaluateMediaQuery reuses the frozen compiled query across viewport updates', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: { top: 20 } });
  const query = '(min-width: 600px)';
  const compiled = compileMediaQuery(query);
  assert.equal(evaluateMediaQuery(query, env), false);
  assert.equal(evaluateMediaQuery(compiled, env), false);

  const r1 = env.setViewport({ width: 900 });
  assert.ok(r1 & ENV_W);
  assert.ok(r1 & ENV_ORIENTATION);
  assert.ok(r1 & ENV_ASPECT);
  assert.equal(evaluateMediaQuery(query, env), true);
  assert.equal(compileMediaQuery(query), compiled, 'hot evaluation keeps the compiled identity');

  const r2 = env.setViewport({ width: 300 });
  assert.equal(evaluateMediaQuery(query, env), false);
  assert.equal(evaluateMediaQuery(compiled, env), false);

  const noop = env.setViewport({ width: 300 });
  assert.equal(noop, 0, 'same-width patch reports no changed bits');
  assert.equal(evaluateMediaQuery(query, env), false);
});

test('M90 r2: multiple queries evaluate independently against the live env', () => {
  const env = createEnvState({ width: 390, height: 844, colorScheme: 'light' });
  const widthQuery = '(min-width: 600px)';
  const schemeQuery = '(prefers-color-scheme: dark)';
  assert.equal(evaluateMediaQuery(widthQuery, env), false);
  assert.equal(evaluateMediaQuery(schemeQuery, env), false);

  const darkBits = env.setFeature('prefers-color-scheme', 'dark');
  assert.ok(darkBits & ENV_COLOR_SCHEME);
  assert.equal(evaluateMediaQuery(schemeQuery, env), true);
  assert.equal(evaluateMediaQuery(widthQuery, env), false, 'unrelated query stays false');

  const widthBits = env.setViewport({ width: 900 });
  assert.ok(widthBits & ENV_W);
  assert.equal(evaluateMediaQuery(widthQuery, env), true);
  assert.equal(evaluateMediaQuery(schemeQuery, env), true, 'previous match survives the resize');
});

test('M90 r2: compiled queries stay detached from the caller (mutation cannot corrupt the cache)', () => {
  const query = '(min-width: 600px)';
  const compiled = compileMediaQuery(query);
  assert.equal(Object.isFrozen(compiled), true);
  assert.throws(() => { compiled.mask = 0; }, TypeError);
  assert.throws(() => { compiled.evaluate = () => true; }, TypeError);
  const env = createEnvState({ width: 390, height: 844 });
  assert.equal(evaluateMediaQuery(compiled, env), false, 'frozen compiled decision unchanged');
  assert.equal(compileMediaQuery(query), compiled, 'cache entry identity unchanged');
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

test('M90 r2: trap fail-closed on viewport inputs is preserved', () => {
  const descriptorBoom = new Proxy({}, {
    ownKeys: () => ['width', 'height'],
    getOwnPropertyDescriptor() { throw new Error('desc boom'); },
    get(_target, prop) { return prop === 'width' ? 900 : prop === 'height' ? 111 : undefined; },
  });
  assert.throws(() => createEnvState(descriptorBoom), TypeError);

  const env = createEnvState({ width: 390, height: 844 });
  assert.throws(() => env.setViewport(descriptorBoom), TypeError);
  assert.equal(env.width, 390);

  const hasBoom = new Proxy({}, {
    ownKeys: () => ['width'],
    has() { throw new Error('has boom'); },
    getOwnPropertyDescriptor() { throw new Error('desc boom'); },
    get(_target, prop) { return prop === 'width' ? 900 : undefined; },
  });
  assert.throws(() => createEnvState(hasBoom), TypeError);
  assert.throws(() => env.setViewport(hasBoom), TypeError);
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

test('M90 r2: evaluateMediaQuery stays exact after backing-field poke and direct EnvState mutation', () => {
  const env = createEnvState({ width: 800, height: 600, colorScheme: 'light' });
  assert.equal(evaluateMediaQuery('(min-width: 1000px)', env), false);
  assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), false);

  // M46 contract: direct backing-field pokes stay visible to queries.
  env._width = 1200;
  assert.equal(env.snapshot().width, 1200);
  assert.equal(evaluateMediaQuery('(min-width: 1000px)', env), true);
  assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), false);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(evaluateMediaQuery('(min-width: 1000px)', env), true);
  }

  // Legal public mutation on the same EnvState.
  env.setViewport({ width: 300 });
  env.setFeature('prefers-color-scheme', 'dark');
  assert.equal(evaluateMediaQuery('(min-width: 1000px)', env), false);
  assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), true);
});

test('M90 r2: poke between snapshots produces no spurious flip', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), true);

  // Out-of-band poke flips the live match to false; the next state (400) is
  // also false, so the decision does not flip back.
  env._width = 300;
  assert.equal(env.snapshot().width, 300);
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), false);
  env.setViewport({ width: 400 });
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), false);
});

test('M90 r2: poke between snapshots does not swallow a true flip', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), true);

  // Out-of-band poke flips the live match to false; the next state (1000) is
  // true, so the query must re-evaluate against the poked state.
  env._width = 300;
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), false);
  env.setViewport({ width: 1000 });
  assert.equal(evaluateMediaQuery('(min-width: 600px)', env), true);
});

test('M90 r2: snapshot-identity freshness keeps evaluateMediaQuery decisions stable while env is unchanged', () => {
  const env = createEnvState({ width: 390, height: 844 });
  const before = env.snapshot();
  for (let i = 0; i < 50; i += 1) {
    assert.equal(evaluateMediaQuery('(min-width: 600px)', env), false);
    assert.equal(evaluateMediaQuery('(orientation: landscape)', env), false);
  }
  assert.equal(env.snapshot(), before, 'queries do not churn the env snapshot');
});

test('M90 r2: stale snapshot objects do not leak into live decisions', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const stale = env.snapshot();
  assert.equal(evaluateMediaQuery('(min-width: 900px)', env), false);

  env._width = 1000;
  assert.equal(evaluateMediaQuery('(min-width: 900px)', env), true);
  assert.equal(evaluateMediaQuery('(min-width: 900px)', stale), false, 'point-in-time snapshot stays stale');

  env.setViewport({ width: 300 });
  assert.equal(evaluateMediaQuery('(min-width: 900px)', env), false);
  assert.equal(evaluateMediaQuery('(min-width: 900px)', stale), false);
});
