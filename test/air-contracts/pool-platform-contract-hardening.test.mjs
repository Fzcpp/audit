import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PLATFORM_METHODS,
  validatePlatform,
} from '../../src/air-contracts/platform-contract.mjs';

function makeFullPlatform() {
  const p = {};
  for (const name of PLATFORM_METHODS) p[name] = () => null;
  return p;
}

test('validatePlatform reports unreadable own getter method in missing without throwing (L2 explicit validation contract)', () => {
  const boom = new Error('getter boom');
  const p = makeFullPlatform();
  Object.defineProperty(p, 'getScreenCanvas', {
    configurable: true,
    get() {
      throw boom;
    },
  });
  let result;
  assert.doesNotThrow(() => { result = validatePlatform(p); });
  assert.deepEqual(result, { ok: false, missing: ['getScreenCanvas'] });
});

test('validatePlatform reports unreadable prototype getter method in missing without throwing', () => {
  const boom = new Error('proto getter boom');
  class Host {
    get now() {
      throw boom;
    }
  }
  for (const name of PLATFORM_METHODS) {
    if (name !== 'now') Host.prototype[name] = () => null;
  }
  assert.deepEqual(validatePlatform(new Host()), { ok: false, missing: ['now'] });
});

test('validatePlatform reports all methods missing for throwing Proxy get trap without faking ok:true', () => {
  const boom = new Error('proxy get boom');
  const p = new Proxy({}, {
    get() {
      throw boom;
    },
  });
  const result = validatePlatform(p);
  assert.deepEqual(result, { ok: false, missing: [...PLATFORM_METHODS] });
  assert.equal(result.ok, false);
});

test('validatePlatform reports only selective Proxy throwing methods in PLATFORM_METHODS order', () => {
  const boom = new Error('selective boom');
  const target = makeFullPlatform();
  const p = new Proxy(target, {
    get(t, prop) {
      if (prop === 'loadFont' || prop === 'fetchBytes') throw boom;
      return Reflect.get(t, prop, t);
    },
  });
  assert.deepEqual(validatePlatform(p), { ok: false, missing: ['loadFont', 'fetchBytes'] });
});

test('validatePlatform reports revoked proxy methods in missing without throwing', () => {
  const { proxy, revoke } = Proxy.revocable(makeFullPlatform(), {});
  revoke();
  const result = validatePlatform(proxy);
  assert.deepEqual(result, { ok: false, missing: [...PLATFORM_METHODS] });
  assert.equal(result.ok, false);
});

test('validatePlatform reports every method missing for non-object inputs without throwing', () => {
  for (const input of [null, undefined, 0, 1, NaN, '', 'host', true, false, Symbol('p'), 10n]) {
    let result;
    assert.doesNotThrow(() => {
      result = validatePlatform(input);
    }, `input ${String(input)} must not throw`);
    assert.deepEqual(result, { ok: false, missing: [...PLATFORM_METHODS] }, `input ${String(input)}`);
  }
});

test('validatePlatform accepts class-instance hosts whose methods live on the prototype', () => {
  class Host {}
  for (const name of PLATFORM_METHODS) Host.prototype[name] = () => null;
  class SubHost extends Host {}
  assert.deepEqual(validatePlatform(new Host()), { ok: true, missing: [] });
  assert.deepEqual(validatePlatform(new SubHost()), { ok: true, missing: [] });
});

test('validatePlatform accepts null-prototype, function-carried, array-carried and getter-provided hosts', () => {
  const nullProto = Object.create(null);
  for (const name of PLATFORM_METHODS) nullProto[name] = () => null;
  assert.deepEqual(validatePlatform(nullProto), { ok: true, missing: [] });

  function fnHost() {}
  for (const name of PLATFORM_METHODS) fnHost[name] = () => null;
  assert.deepEqual(validatePlatform(fnHost), { ok: true, missing: [] });

  const arrayHost = [];
  for (const name of PLATFORM_METHODS) arrayHost[name] = () => null;
  assert.deepEqual(validatePlatform(arrayHost), { ok: true, missing: [] });

  const getterHost = {};
  for (const name of PLATFORM_METHODS) {
    Object.defineProperty(getterHost, name, { configurable: true, get: () => () => null });
  }
  assert.deepEqual(validatePlatform(getterHost), { ok: true, missing: [] });
});

test('validatePlatform accepts async and bound function members', () => {
  const p = {};
  for (const name of PLATFORM_METHODS) {
    p[name] = name === 'loadFont' ? async () => ({ family: 'x' }) : (() => null).bind(null);
  }
  assert.deepEqual(validatePlatform(p), { ok: true, missing: [] });
});

test('validatePlatform treats every non-function member value as missing, in contract order', () => {
  const p = makeFullPlatform();
  p.getScreenCanvas = null;
  p.getViewport = 0;
  p.now = 'now';
  p.requestFrame = {};
  p.cancelFrame = [];
  p.decodeImage = undefined;
  assert.deepEqual(validatePlatform(p), {
    ok: false,
    missing: ['getScreenCanvas', 'getViewport', 'now', 'requestFrame', 'cancelFrame', 'decodeImage'],
  });
});

test('validatePlatform reports an exact partial subset in PLATFORM_METHODS order', () => {
  const p = { now: () => 0, onResize: () => () => {}, getScreenCanvas: () => null };
  const expected = PLATFORM_METHODS.filter((name) => !(name in p));
  assert.deepEqual(validatePlatform(p), { ok: false, missing: expected });
});

test('validatePlatform returns a fresh missing array per call (no shared mutable state)', () => {
  const first = validatePlatform(null);
  const second = validatePlatform(null);
  assert.notEqual(first, second);
  assert.notEqual(first.missing, second.missing);
  first.missing.push('EVIL');
  first.ok = true;
  assert.deepEqual(validatePlatform(null), { ok: false, missing: [...PLATFORM_METHODS] });
  assert.deepEqual(second, { ok: false, missing: [...PLATFORM_METHODS] });
});

test('PLATFORM_METHODS is frozen, duplicate-free and in the documented order', () => {
  assert.deepEqual([...PLATFORM_METHODS], [
    'getScreenCanvas',
    'getWebGL2Context',
    'getViewport',
    'now',
    'requestFrame',
    'cancelFrame',
    'loadFont',
    'rasterizeGlyph',
    'decodeImage',
    'fetchBytes',
    'onInput',
    'onResize',
    'createDocumentShim',
  ]);
  assert.equal(Object.isFrozen(PLATFORM_METHODS), true);
  assert.equal(new Set(PLATFORM_METHODS).size, PLATFORM_METHODS.length);
});
