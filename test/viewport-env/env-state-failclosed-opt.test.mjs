import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import {
  ENV_W,
  createEnvState,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
  resolveSafeAreaEnv,
  resolveSafeAreaLengthPx,
} from '../../src/viewport-env/env-state.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

function assertTypedFailure(fn, code, causeMessage) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, `expected Error with code ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
  assert.ok(caught.cause !== undefined && caught.cause !== null, 'original error must be preserved on cause');
  if (causeMessage !== undefined) {
    assert.equal(caught.cause.message, causeMessage);
  }
  return caught;
}

test('BASE_SHA pin is a literal 40-hex commit and runtime source contains zero swallow catches', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.doesNotThrow(() => execFileSync('git', ['cat-file', '-e', `${BASE_SHA}^{commit}`], { stdio: 'ignore' }));
  const source = readFileSync(new URL('../../src/viewport-env/env-state.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('subscriber errors are isolated'), false);
  assert.equal(source.includes('[unprintable]'), false);
  assert.equal(/catch\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/.test(source), false, 'empty catch block forbidden');
  assert.equal(/catch\s*\{[^}]*\breturn\s+(?:null|false|0)\b/.test(source), false, 'catch returning fallback forbidden');
  assert.equal(/node:/.test(source), false);
});

test('host viewport getter exception propagates typed error with cause and zero fallback leg', () => {
  let fallbackApplied = 0;
  const boom = new Error('host width getter exploded');
  const host = {
    get width() { throw boom; },
    get height() { fallbackApplied += 1; return 1024; },
  };
  const env = createEnvState({ width: 800, height: 600 });
  const err = assertTypedFailure(() => env.setViewport(host), 'ENV_STATE_OPTION_TRAP', 'host width getter exploded');
  assert.equal(err.cause, boom);
  assert.equal(env.width, 800, 'failed patch must stay atomic');
  assert.equal(env.height, 600);
  assert.equal(fallbackApplied, 0, 'secondary patch leg must never be invoked after primary getter throws');

  let nestedFallbackCalls = 0;
  const plainTarget = { height: 480 };
  Object.defineProperty(plainTarget, 'width', { get() { throw boom; }, configurable: true });
  Object.defineProperty(plainTarget, 'viewport', {
    get() { nestedFallbackCalls += 1; return { width: 640 }; },
    enumerable: true,
  });
  assertTypedFailure(() => evaluateMediaQuery('(min-width: 600px)', plainTarget), 'ENV_STATE_HOST_READ_FAILED', 'host width getter exploded');
  assert.equal(nestedFallbackCalls, 0, 'nested viewport fallback leg must not run when width getter throws');
});

test('getFeature / pickFirst host getter trap propagates typed cause instead of default 1 or 16', () => {
  const boom = new Error('dpr getter denied');
  const host = {};
  Object.defineProperty(host, 'dpr', { get() { throw boom; }, enumerable: true });
  assertTypedFailure(() => evaluateMediaQuery('(resolution: 2dppx)', host), 'ENV_STATE_HOST_READ_FAILED', 'dpr getter denied');

  const rootHost = {};
  Object.defineProperty(rootHost, 'rootPx', { get() { throw new Error('rootPx denied'); }, enumerable: true });
  assertTypedFailure(
    () => resolveSafeAreaLengthPx('2em', rootHost, { viewport: { width: 100, height: 100 } }),
    'ENV_STATE_HOST_READ_FAILED',
    'rootPx denied',
  );
});

test('subscriber exception propagates typed error with cause, resets _notifying via finally, and preserves unsubscribe', () => {
  const env = createEnvState({ width: 800, height: 600 });
  let healthyCalls = 0;
  let fallbackListenerCalls = 0;
  const boom = new Error('listener callback failure');
  const offBad = env.subscribe(() => { throw boom; });
  const offFallback = env.subscribe(() => { fallbackListenerCalls += 1; });
  const offHealthy = env.subscribe(() => { healthyCalls += 1; });

  const err = assertTypedFailure(() => env.setSafeAreaInset('top', 24), 'ENV_STATE_SUBSCRIBER_FAILED', 'listener callback failure');
  assert.equal(err.cause, boom);
  assert.equal(env.getSafeAreaInset('top'), 24);
  assert.equal(env._notifying, false, '_notifying bookkeeping must be restored in finally');
  assert.equal(fallbackListenerCalls, 0);

  offBad();
  const mask = env.setViewport({ width: 900 });
  assert.ok(mask & ENV_W);
  assert.equal(healthyCalls, 1, 'subsequent notifications still run after failure + finally cleanup');
  offFallback();
  offHealthy();
});

test('subscriber throwing non-Error value is wrapped with cause and code', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const off = env.subscribe(() => { throw 'string-subscriber-fault'; });
  let caught = null;
  try {
    env.setRootPx(20);
  } catch (err) {
    caught = err;
  }
  off();
  assert.ok(caught instanceof Error);
  assert.equal(caught.code, 'ENV_STATE_SUBSCRIBER_FAILED');
  assert.equal(caught.cause, 'string-subscriber-fault');
  assert.equal(env._notifying, false);
});

test('evaluateMath hook and math result getters fail closed without returning null fallback', () => {
  const env = createEnvState({ width: 800, height: 600, safeAreaInsets: { top: 12 } });
  const hookBoom = new Error('custom math engine down');
  const hookErr = assertTypedFailure(
    () => resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 1px)', env, {
      evaluateMath() { throw hookBoom; },
    }),
    'ENV_STATE_MATH_EVAL_FAILED',
    'custom math engine down',
  );
  assert.equal(hookErr.cause, hookBoom);

  assertTypedFailure(
    () => resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 1px)', env, {
      evaluateMath() {
        return { get value() { throw new Error('value getter boom'); }, unit: 'px' };
      },
    }),
    'ENV_STATE_MATH_EVAL_FAILED',
    'value getter boom',
  );
});

test('resolveSafeAreaEnv and computeEnvMaskFromMediaQueries never substitute 0/null/empty-query fallbacks', () => {
  let fallbackSpyCalls = 0;
  const desc = {};
  Object.defineProperty(desc, 'fallback', {
    get() {
      fallbackSpyCalls += 1;
      throw new Error('fallback getter boom');
    },
  });
  desc.envName = 'unknown-safe-var';
  assertTypedFailure(
    () => resolveSafeAreaEnv(desc, createEnvState()),
    'ENV_STATE_SAFE_AREA_DESCRIPTOR_READ_FAILED',
    'fallback getter boom',
  );
  assert.equal(fallbackSpyCalls, 1);

  const hostileCompiled = {
    get evaluate() { return () => true; },
    get mask() { throw new Error('mask getter boom'); },
  };
  assertTypedFailure(
    () => computeEnvMaskFromMediaQueries([hostileCompiled, '(min-width: 600px)']),
    'ENV_STATE_MEDIA_MASK_FAILED',
    'mask getter boom',
  );

  const queryObj = {};
  Object.defineProperty(queryObj, 'media', {
    get() { throw new Error('media getter boom'); },
  });
  assertTypedFailure(
    () => computeEnvMaskFromMediaQueries([queryObj]),
    'ENV_STATE_MEDIA_MASK_FAILED',
    'media getter boom',
  );
});

test('non-exceptional grammar non-match contract returns are preserved', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(resolveSafeAreaEnv('width(12px)', env), null);
  assert.equal(resolveSafeAreaEnv({ envName: '' }, env), null);
  assert.equal(resolveSafeAreaLengthPx('bogus-token', env), null);
  assert.equal(resolveSafeAreaLengthPx('env(unknown-without-fallback)', env), null);
  assert.equal(evaluateMediaQuery('', env), true);
});
