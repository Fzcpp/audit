import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import createAudioShimDefault, { createAudioShim } from '../../src/air-audio/shim.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES, createAirAudioError } from '../../src/air-audio/errors.mjs';

const BASE_SHA = '9a13f2dc8c5ef134ff2f798d10a7a800abb351c1';

function isTypedAirAudioError(code, cause) {
  return (err) => Boolean(err)
    && err.name === 'AirAudioError'
    && err.code === code
    && (cause === undefined || err.cause === cause);
}

test('BASE_SHA literal, pure LF source, zero node: imports, and no swallow catches remain', () => {
  assert.equal(BASE_SHA, '9a13f2dc8c5ef134ff2f798d10a7a800abb351c1');
  const src = readFileSync(new URL('../../src/air-audio/shim.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.equal(/(?:from|import)\s*['"]node:/.test(src), false);
  assert.equal(/\bcatch\s*\{/.test(src), false, 'bare catch blocks without binding are forbidden');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\/\*/.test(src), false, 'comment-only catch blocks are forbidden');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(src), false, 'empty catch blocks are forbidden');
  assert.equal(src.includes('best-effort'), false);
  assert.equal(createAudioShimDefault, createAudioShim);
  assert.equal(createAudioShim.length, 0);
  const shim = createAudioShim();
  for (const key of ['AudioContext', 'webkitAudioContext', 'Audio', 'createMediaElement', 'installOn', 'uninstall', 'dispose', 'diagnostics']) {
    assert.ok(key in shim, `missing public key ${key}`);
  }
  assert.equal(shim.AudioContext.length, 1);
  assert.equal(shim.createMediaElement.length, 1);
  assert.equal(shim.installOn.length, 1);
  assert.equal(shim.uninstall.length, 0);
  assert.equal(shim.dispose.length, 0);
  assert.equal(shim.diagnostics.length, 0);
  shim.dispose();
});

test('mutation negative: throwing window setter fails closed and NEVER runs defineProperty fallback', () => {
  let shouldThrow = false;
  let fallbackDefinePropertyCalls = 0;
  const boom = new Error('hostile AudioContext setter boom');
  const target = {};
  const win = new Proxy(target, {
    set(obj, prop, value) {
      if (prop === 'AudioContext' && shouldThrow) throw boom;
      return Reflect.set(obj, prop, value);
    },
    defineProperty(obj, prop, desc) {
      if (prop === 'AudioContext') fallbackDefinePropertyCalls += 1;
      return Reflect.defineProperty(obj, prop, desc);
    },
  });

  const { installOn, uninstall } = createAudioShim();
  const handle = installOn(win);
  assert.equal(win.AudioContext, handle.AudioContext);
  uninstall();
  assert.equal(fallbackDefinePropertyCalls, 0);

  shouldThrow = true;
  assert.throws(() => installOn(win), isTypedAirAudioError(CODES.INVALID_WINDOW, boom));
  assert.equal(fallbackDefinePropertyCalls, 0, 'defineProperty fallback leg must never run after assignment failure');
});

test('mutation negative: throwing HTMLAudioElement getter propagates typed INVALID_WINDOW with cause', () => {
  let shouldThrow = false;
  let storedMedia;
  const boom = new Error('hostile HTMLAudioElement getter boom');
  const win = {};
  Object.defineProperty(win, 'HTMLAudioElement', {
    configurable: true,
    get() {
      if (shouldThrow) throw boom;
      return storedMedia;
    },
    set(value) {
      storedMedia = value;
    },
  });
  const shim = createAudioShim();

  shim.installOn(win);
  assert.equal(win.AudioContext, shim.AudioContext);
  shim.uninstall();

  shouldThrow = true;
  assert.throws(() => shim.installOn(win), isTypedAirAudioError(CODES.INVALID_WINDOW, boom));
  assert.equal(shim.diagnostics().installed, false);
  assert.equal('webkitAudioContext' in win || win.webkitAudioContext === shim.AudioContext, false);
  shim.dispose();
});

test('mutation negative: throwing options getter never falls back to default sampleRate 48000', () => {
  let shouldThrow = false;
  let contextConstructed = 0;
  const boom = new Error('options sampleRate getter boom');
  const opts = {
    get sampleRate() {
      if (shouldThrow) throw boom;
      return 44100;
    },
  };
  const okShim = createAudioShim(opts);
  const okCtx = new okShim.AudioContext();
  assert.equal(okCtx.sampleRate, 44100);
  okShim.dispose();

  const proxyOpts = new Proxy(opts, {
    get(t, prop, receiver) {
      if (prop === 'sampleRate') contextConstructed += 1;
      return Reflect.get(t, prop, receiver);
    },
  });
  const beforeReads = contextConstructed;
  shouldThrow = true;
  assert.throws(() => createAudioShim(proxyOpts), isTypedAirAudioError(CODES.INVALID_OPTIONS, boom));
  assert.ok(contextConstructed > beforeReads, 'getter was actually evaluated during failed call');
});

test('installOn rolls back earlier globals when webkitAudioContext wiring fails and reports typed error', () => {
  const shim = createAudioShim();
  const prevAC = function PreviousAC() {};
  const win = { AudioContext: prevAC };
  Object.defineProperty(win, 'webkitAudioContext', {
    value: undefined, writable: false, configurable: false,
  });
  assert.throws(() => shim.installOn(win), isTypedAirAudioError(CODES.INVALID_WINDOW));
  assert.equal(win.AudioContext, prevAC, 'AudioContext must be restored after partial install failure');
  assert.equal(shim.diagnostics().installed, false);
  shim.dispose();
});

test('uninstall on a window frozen after install fails closed instead of ignoring read-only state', () => {
  const shim = createAudioShim();
  const win = {};
  shim.installOn(win);
  Object.freeze(win);
  assert.throws(() => shim.uninstall(), isTypedAirAudioError(CODES.INVALID_WINDOW));
  assert.throws(() => shim.dispose(), (err) => err && err.name === 'AirAudioError');
});

test('createAirAudioError propagates throwing ErrorCtor fail-closed and constructs valid Ctor directly', () => {
  const ctorBoom = new Error('custom ErrorCtor boom');
  class ThrowingCtor extends Error {
    constructor() { super('x'); throw ctorBoom; }
  }
  assert.throws(() => createAirAudioError(ThrowingCtor, CODES.INVALID_OPTIONS, 'msg'), (err) => err === ctorBoom);
  const cause = new Error('root');
  const err = createAirAudioError(TypeError, CODES.INVALID_ARGUMENT, 'bad arg', { extra: 7 }, cause);
  assert.ok(err instanceof TypeError);
  assert.equal(err.name, 'AirAudioError');
  assert.equal(err.code, CODES.INVALID_ARGUMENT);
  assert.equal(err.extra, 7);
  assert.equal(err.cause, cause);
});
