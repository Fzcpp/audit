import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_ALL,
  createEnvState,
  isKnownEnvFeature,
  compileMediaQuery,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
  resolveSafeAreaEnv,
  resolveSafeAreaLengthPx,
} from '../../src/viewport-env/env-state.mjs';

const hostileCoercion = {
  [Symbol.toPrimitive]() { throw new Error('primitive trap'); },
  toString() { throw new Error('toString trap'); },
  valueOf() { throw new Error('valueOf trap'); },
};

const throwingDescriptorProxy = new Proxy({}, {
  getOwnPropertyDescriptor() { throw new Error('descriptor trap'); },
  get() { throw new Error('get trap'); },
});

test('numeric validators reject Symbol/BigInt/hostile objects without leaking coercion errors', () => {
  assert.throws(() => createEnvState({ width: Symbol('w') }), TypeError);
  assert.throws(() => createEnvState({ width: 10n }), TypeError);
  assert.throws(() => createEnvState({ width: hostileCoercion }), TypeError);
  assert.throws(() => createEnvState({ dpr: hostileCoercion }), TypeError);
  assert.throws(() => createEnvState({ rootPx: 12n }), TypeError);

  const env = createEnvState({ width: 800, height: 600 });
  for (const bad of [Symbol('w'), 10n, hostileCoercion, true, [], {}]) {
    assert.throws(() => env.setViewport({ width: bad }), TypeError, `width=${typeof bad}`);
    assert.equal(env.width, 800);
  }
  assert.throws(() => env.setViewport({ dpr: Symbol('d') }), TypeError);
  assert.throws(() => env.setRootPx(16n), TypeError);
  assert.throws(() => env.setRootPx(hostileCoercion), TypeError);
  assert.equal(env.rootPx, 16);
});

test('string coercion of feature names and choices is crash-safe and deterministic', () => {
  assert.equal(isKnownEnvFeature(Symbol('width')), false);
  assert.equal(isKnownEnvFeature(hostileCoercion), false);
  assert.equal(isKnownEnvFeature(10n), false);
  assert.equal(isKnownEnvFeature(null), false);
  assert.equal(isKnownEnvFeature('width'), true);

  const env = createEnvState({ width: 800, height: 600 });
  assert.throws(() => env.getFeature(Symbol('width')), RangeError);
  assert.throws(() => env.getFeature(hostileCoercion), RangeError);
  assert.throws(() => env.setFeature(Symbol('width'), 1), RangeError);
  assert.throws(() => env.setViewport({ hover: hostileCoercion }), RangeError);
  assert.equal(env.hover, 'hover');
  assert.throws(() => createEnvState({ hover: Symbol('hover') }), RangeError);
  assert.throws(() => createEnvState({ pointer: 10n }), RangeError);
  assert.throws(() => createEnvState({ aspectRatio: Symbol('r') }), RangeError);
  assert.throws(() => createEnvState({ aspectRatio: hostileCoercion }), RangeError);
});

test('zero and ratios stay finite: -0 is normalized and overflowing divisions reject atomically', () => {
  const env = createEnvState({ width: 800, height: 600 });
  env.setViewport({ width: -0 });
  assert.equal(Object.is(env.width, -0), false, '-0 width must normalize to +0');
  assert.equal(Object.is(env.height, 600), true);
  assert.equal(Object.is(createEnvState({ width: -0, height: 100 }).width, -0), false);
  assert.equal(Object.is(env.width, 0), true);

  // 1e308 / 1e-308 overflows to Infinity: the patch must reject, not store it.
  assert.throws(() => env.setViewport({ width: 1e308, aspectRatio: 1e-308 }), RangeError);
  assert.equal(Object.is(env.width, 0), true);
  assert.equal(env.height, 600);

  const tall = createEnvState({ width: 800, height: 600 });
  assert.throws(() => tall.setViewport({ height: 1e308, aspectRatio: 1e308 }), RangeError);
  assert.equal(tall.width, 800);
  assert.equal(tall.height, 600);
});

test('throwing getters/proxies on viewport input fail closed with declared error types', () => {
  const widthTrap = {};
  Object.defineProperty(widthTrap, 'width', {
    enumerable: true, configurable: true,
    get() { throw new Error('width trap'); },
  });
  Object.defineProperty(widthTrap, 'height', {
    enumerable: true, configurable: true, value: 600,
  });
  assert.throws(() => createEnvState(widthTrap), TypeError);

  const env = createEnvState({ width: 800, height: 600 });
  assert.throws(() => env.setViewport(widthTrap), TypeError);
  assert.equal(env.width, 800);
  assert.throws(() => env.setViewport(throwingDescriptorProxy), TypeError);
  assert.equal(env.width, 800, 'proxy trap leaves state untouched');

  assert.throws(() => createEnvState(throwingDescriptorProxy), TypeError);

  const hoverTrap = { width: 900 };
  Object.defineProperty(hoverTrap, 'hover', {
    enumerable: true, configurable: true,
    get() { throw new Error('hover trap'); },
  });
  assert.throws(() => env.setViewport(hoverTrap), RangeError);
  assert.equal(env.width, 800, 'throwing hover getter must keep setViewport atomic');

  // The prototype-polluting key names are inert data, never special behavior.
  const protoKey = JSON.parse('{"__proto__": {"polluted": true}, "width": 800, "height": 600}');
  const fromProtoKey = createEnvState(protoKey);
  assert.equal(fromProtoKey.width, 800);
  assert.equal({}.polluted, undefined);
});

test('media-query entry points fail closed on throwing host reads without falling back', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery(Symbol('q'), env), false);
  assert.equal(evaluateMediaQuery(hostileCoercion, env), false);
  assert.throws(
    () => evaluateMediaQuery(throwingDescriptorProxy, env),
    (err) => err.code === 'ENV_STATE_MEDIA_QUERY_EVAL_FAILED' && err.cause?.message === 'get trap',
  );
  assert.equal(typeof compileMediaQuery(Symbol('q')).evaluate, 'function');
  assert.equal(compileMediaQuery(Symbol('q')).mask, 0);
  assert.equal(computeEnvMaskFromMediaQueries(hostileCoercion), 0);

  const trapQuery = {};
  Object.defineProperty(trapQuery, 'query', {
    enumerable: true, configurable: true,
    get() { throw new Error('query trap'); },
  });
  assert.throws(
    () => computeEnvMaskFromMediaQueries([trapQuery, '(min-width: 600px)']),
    (err) => err.code === 'ENV_STATE_MEDIA_MASK_FAILED' && err.cause?.message === 'query trap',
  );

  assert.throws(
    () => evaluateMediaQuery('(min-width: 600px)', throwingDescriptorProxy),
    (err) => err.code === 'ENV_STATE_HOST_READ_FAILED' && err.cause?.message === 'descriptor trap',
  );
  assert.throws(
    () => evaluateMediaQuery('(min-width: 0px)', throwingDescriptorProxy),
    (err) => err.code === 'ENV_STATE_HOST_READ_FAILED' && err.cause?.message === 'descriptor trap',
  );
});

test('safe-area resolvers fail closed on throwing descriptors and throwing math hooks', () => {
  const env = createEnvState({ width: 800, height: 600, safeAreaInsets: { top: 12 } });
  assert.equal(resolveSafeAreaLengthPx('10px', env, { evaluateMath: () => { throw new Error('math trap'); } }), 10);
  let mathCalls = 0;
  assert.throws(
    () => resolveSafeAreaLengthPx('calc(10px + env(safe-area-inset-top))', env, {
      evaluateMath: () => { mathCalls += 1; throw new Error('math trap'); },
    }),
    (err) => err.code === 'ENV_STATE_MATH_EVAL_FAILED' && err.cause?.message === 'math trap',
  );
  assert.equal(mathCalls, 1);

  const trapDescriptor = {};
  Object.defineProperty(trapDescriptor, 'envName', {
    enumerable: true, configurable: true,
    get() { throw new Error('envName trap'); },
  });
  assert.throws(
    () => resolveSafeAreaEnv(trapDescriptor, env),
    (err) => err.code === 'ENV_STATE_SAFE_AREA_DESCRIPTOR_READ_FAILED' && err.cause?.message === 'envName trap',
  );

  const symbolFallback = { envName: 'env(unknown-var)', fallback: Symbol('fb') };
  const resolved = resolveSafeAreaEnv(symbolFallback, env);
  assert.equal(resolved.known, false);
  assert.equal(resolved.fallback, null);
});

test('setViewport evaluates each patch key exactly once (getter reads are not replayed)', () => {
  let reads = 0;
  const patch = { width: 900 };
  Object.defineProperty(patch, 'aspectRatio', {
    enumerable: true, configurable: true,
    get() { reads += 1; return 2; },
  });
  const env = createEnvState({ width: 800, height: 600 });
  env.setViewport(patch);
  assert.equal(reads, 1, 'aspectRatio getter must be read once per patch');
  assert.equal(env.width, 900);
  assert.equal(env.height, 450);
});

test('nested safe-area traps fail closed with TypeError in constructor and setViewport', () => {
  const makeSaTrap = (edge, msg) => {
    const o = {};
    Object.defineProperty(o, edge, {
      enumerable: true, configurable: true,
      get() { throw new Error(msg); },
    });
    return o;
  };
  assert.throws(() => createEnvState({ safeAreaInsets: makeSaTrap('top', 'sa trap') }), TypeError);
  assert.throws(() => createEnvState({ safeArea: makeSaTrap('left', 'sa trap') }), TypeError);
  assert.throws(() => createEnvState({ viewport: { safeAreaInsets: makeSaTrap('top', 'sa trap') } }), TypeError);

  const env = createEnvState({ width: 800, height: 600, safeAreaInsets: { top: 3 } });
  assert.throws(() => env.setViewport({ width: 900, safeAreaInsets: makeSaTrap('top', 'sa2 trap') }), TypeError);
  assert.equal(env.width, 800, 'nested safe-area trap keeps setViewport atomic');
  assert.equal(env.safeAreaInsets.top, 3);
  assert.throws(() => env.setViewport({ width: 900, safeArea: makeSaTrap('top', 'sa2 trap') }), TypeError);
  assert.equal(env.width, 800);
  assert.throws(() => env.setViewport({ viewport: { safeAreaInsets: makeSaTrap('top', 'sa2 trap') } }), TypeError);
  assert.equal(env.width, 800);
});

test('trap classification is by key, not message text, and agrees between entry points', () => {
  const makeTrap = (key, msg) => {
    const o = { width: 800, height: 600 };
    Object.defineProperty(o, key, {
      enumerable: true, configurable: true,
      get() { throw new Error(msg); },
    });
    return o;
  };
  // A width trap whose message contains 'any' must stay TypeError everywhere.
  assert.throws(() => createEnvState(makeTrap('width', 'company width trap')), TypeError);
  const env = createEnvState({ width: 800, height: 600 });
  assert.throws(() => env.setViewport(makeTrap('width', 'company width trap')), TypeError);
  assert.equal(env.width, 800);

  // Hover/pointer-family keys are RangeError in both entry points, even when
  // the message carries no hover/pointer keyword.
  assert.throws(() => createEnvState(makeTrap('hover', 'neutral msg')), RangeError);
  assert.throws(() => env.setViewport(makeTrap('hover', 'neutral msg')), RangeError);
  assert.throws(() => createEnvState(makeTrap('anyHover', 'neutral msg')), RangeError);
  assert.throws(() => env.setViewport(makeTrap('anyHover', 'neutral msg')), RangeError);
  assert.throws(() => env.setViewport(makeTrap('pointerCoarse', 'pc trap')), RangeError);
  assert.equal(env.width, 800);
});

test('setSafeAreaInsets traps fail closed with TypeError and keep prior insets', () => {
  const makeSaTrap = (edge, err) => {
    const o = {};
    Object.defineProperty(o, edge, {
      enumerable: true, configurable: true,
      get() { throw err; },
    });
    return o;
  };
  const env = createEnvState({ width: 800, height: 600, safeAreaInsets: { top: 3 } });
  const assertAtomicTypeError = (input) => {
    assert.throws(() => env.setSafeAreaInsets(input), TypeError);
    assert.equal(env.width, 800);
    assert.equal(env.height, 600);
    assert.deepEqual({ ...env.safeAreaInsets }, { top: 3, right: 0, bottom: 0, left: 0 });
  };
  assertAtomicTypeError(makeSaTrap('top', new Error('ssi trap')));
  assertAtomicTypeError({ insets: makeSaTrap('top', new Error('ssi trap')) });
  assertAtomicTypeError({ safeArea: makeSaTrap('top', new Error('ssi trap')) });
  assertAtomicTypeError(makeSaTrap('safeArea', new Error('ssi trap')));
  assertAtomicTypeError(makeSaTrap('insets', new Error('ssi trap')));
  assertAtomicTypeError(throwingDescriptorProxy);
  assertAtomicTypeError(makeSaTrap('top', 'string-thrown'));

  const declaredType = new TypeError('declared TE');
  assert.throws(() => env.setSafeAreaInsets(makeSaTrap('top', declaredType)), (err) => err === declaredType);
  const declaredRange = new RangeError('declared RE');
  assert.throws(() => env.setSafeAreaInsets(makeSaTrap('top', declaredRange)), (err) => err === declaredRange);
  assert.deepEqual({ ...env.safeAreaInsets }, { top: 3, right: 0, bottom: 0, left: 0 });

  env.setSafeAreaInsets({ top: 5, right: 6 });
  assert.deepEqual({ ...env.safeAreaInsets }, { top: 5, right: 6, bottom: 0, left: 0 });
  env.setSafeAreaInsets({ safeArea: { left: 10, top: 20, right: 790, bottom: 590 } });
  assert.deepEqual({ ...env.safeAreaInsets }, { top: 20, right: 10, bottom: 10, left: 10 });
});

test('snapshot masks stay within ENV_ALL and every bit maps to a frozen name', () => {
  const env = createEnvState({ width: 800, height: 600 });
  const bits = env.setViewport({ width: 900, height: 700, dpr: 2, rootPx: 20 });
  assert.equal(bits & ~ENV_ALL, 0);
  assert.ok(bits & (ENV_W | ENV_H | ENV_DPR | ENV_ROOT_PX));
  assert.equal(env.snapshot().width, 900);
});
