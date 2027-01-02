import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SNAPSHOT_PARAMS,
  createGlStateGuard,
} from '../../src/air-platform/gl-state-guard.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';

function assertThrowsTypeError(fn, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof TypeError, `expected TypeError, got ${caught}`);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

test('construction rejects non-object and array options with TypeError', () => {
  assertThrowsTypeError(() => createGlStateGuard(null), /options object/);
  assertThrowsTypeError(() => createGlStateGuard('gl'), /options object/);
  assertThrowsTypeError(() => createGlStateGuard([{ gl: createMockGl() }]), /options object/);
  assertThrowsTypeError(() => createGlStateGuard(42), /options object/);
});

test('construction rejects invalid snapshotKeys types instead of silently using defaults', () => {
  const gl = createMockGl();
  for (const bad of ['VIEWPORT', 13, true, { 0: 'VIEWPORT' }, new Set(['BLEND'])]) {
    assertThrowsTypeError(
      () => createGlStateGuard({ gl, snapshotKeys: bad }),
      /snapshotKeys/,
    );
  }
});

test('construction wraps a throwing options.gl getter as TypeError', () => {
  const options = {};
  Object.defineProperty(options, 'gl', {
    enumerable: true,
    get() {
      throw new Error('gl getter boom');
    },
  });
  assertThrowsTypeError(() => createGlStateGuard(options), /options\.gl/);
});

test('snapshotKeys: undefined keeps the default list; null/false disable capture', () => {
  const gl1 = createMockGl();
  const guard1 = createGlStateGuard({ gl: gl1, snapshotKeys: undefined });
  guard1.beforeUiPass();
  assert.equal(
    gl1.calls.filter((c) => c[0] === 'getParameter').length,
    SNAPSHOT_PARAMS.length,
  );

  const gl2 = createMockGl();
  const guard2 = createGlStateGuard({ gl: gl2, snapshotKeys: null });
  guard2.beforeUiPass();
  assert.equal(gl2.calls.some((c) => c[0] === 'getParameter'), false);
  assert.equal(guard2.getStats().snapshotCaptures, 0);
});

test('capture mutating snapshotKeys after construction does not change captured params', () => {
  const gl = createMockGl();
  const keys = ['BLEND'];
  const guard = createGlStateGuard({ gl, snapshotKeys: keys });
  keys.push('DEPTH_TEST');
  keys[0] = 'SCISSOR_TEST';
  guard.beforeUiPass();
  assert.deepEqual(
    gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]),
    [C.BLEND],
  );
});

test('prototype keys in snapshotKeys are ignored, not resolved via Object.prototype', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({
    gl,
    snapshotKeys: ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'],
  });
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, 0);
  assert.equal(gl.calls.some((c) => c[0] === 'getParameter'), false);
  guard.afterUiPass();
});

test('Object.prototype pollution keys do not create phantom params', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['__proto__', 'pollutedKey'] });
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, 0);
  assert.equal({}.pollutedKey, undefined);
  guard.afterUiPass();
});

test('negative, NaN, Infinity, -0 and BigInt snapshot entries are skipped deterministically', () => {
  const gl = createMockGl();
  // -0 is a valid finite param (GL enums are non-negative, but the numeric
  // path accepts any finite number); assert the exact captured set instead of
  // assuming every exotic entry is dropped.
  const guard = createGlStateGuard({
    gl,
    snapshotKeys: [NaN, Infinity, -Infinity, -0, 0x0d33n, null, undefined, {}, ['BLEND']],
  });
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, 1);
  assert.equal(Math.abs(saved[0].param), 0);
  assert.deepEqual(
    gl.calls.filter((c) => c[0] === 'getParameter').map((c) => Math.abs(c[1])),
    [0],
  );
  // Param 0 has no restore path, so afterUiPass aggregates one error for it.
  assert.throws(() => guard.afterUiPass(), (err) => err && err.code === 'GL_STATE_RESTORE_ERRORS');
});

test('duplicate numeric and string forms of the same param capture once', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', C.BLEND, 'BLEND'] });
  guard.beforeUiPass();
  assert.deepEqual(
    gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]),
    [C.BLEND],
  );
  guard.afterUiPass();
});

test('hostile entries in snapshotKeys (throwing toString/valueOf) are skipped', () => {
  const gl = createMockGl();
  const hostile = {
    toString() {
      throw new Error('toString boom');
    },
    valueOf() {
      throw new Error('valueOf boom');
    },
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: [hostile, 'BLEND'] });
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, 'BLEND');
  guard.afterUiPass();
});

test('symbol snapshot entries are skipped without coercion', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [Symbol('BLEND'), 'BLEND'] });
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, 1);
  guard.afterUiPass();
});

test('throwing gl constant getter propagates fail-closed instead of built-in table fallback', () => {
  const gl = createMockGl();
  Object.defineProperty(gl, 'DEPTH_TEST', {
    configurable: true,
    get() {
      throw new Error('DEPTH_TEST getter boom');
    },
  });
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  assert.throws(() => guard.beforeUiPass(), /DEPTH_TEST getter boom/);
  assert.equal(guard.isActive(), false);
});

test('throwing canvas getter propagates fail-closed when drawingBuffer dimension is unavailable', () => {
  const gl = createMockGl({ drawingBufferWidth: 800, drawingBufferHeight: 450 });
  gl.drawingBufferWidth = undefined;
  Object.defineProperty(gl, 'canvas', {
    configurable: true,
    get() {
      throw new Error('canvas boom');
    },
  });
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  assert.throws(() => guard.beforeUiPass(), /canvas boom/);
  assert.equal(guard.isActive(), false);
});

test('explicit width/height are floored and clamped at zero; negatives become 0', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [], width: 320.9, height: -4 });
  guard.beforeUiPass();
  assert.deepEqual(gl.calls[0], ['viewport', 0, 0, 320, 0]);
  guard.afterUiPass();

  const gl2 = createMockGl();
  const guard2 = createGlStateGuard({ gl: gl2, snapshotKeys: [], width: NaN, height: Infinity });
  guard2.beforeUiPass();
  // NaN/Infinity explicit values fall through to the drawing buffer.
  assert.deepEqual(gl2.calls[0], ['viewport', 0, 0, 1280, 720]);
  guard2.afterUiPass();
});

test('drawingBuffer dimensions are floored and clamped without falling through to canvas', () => {
  const gl = createMockGl({ drawingBufferWidth: 640.8, drawingBufferHeight: -1, canvasWidth: 111, canvasHeight: 222 });
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  guard.beforeUiPass();
  assert.deepEqual(gl.calls[0], ['viewport', 0, 0, 640, 0]);
  guard.afterUiPass();
});

test('throwing options.width getter propagates fail-closed instead of drawingBuffer fallback', () => {
  const gl = createMockGl({ drawingBufferWidth: 512, drawingBufferHeight: 256 });
  const options = { gl, snapshotKeys: [] };
  Object.defineProperty(options, 'width', {
    enumerable: true,
    get() {
      throw new Error('width boom');
    },
  });
  const guard = createGlStateGuard(options);
  assert.throws(() => guard.beforeUiPass(), /width boom/);
  assert.equal(guard.isActive(), false);
});

test('beforeUiPass returns a frozen snapshot whose entries and array values cannot be mutated', () => {
  const gl = createMockGl();
  gl.state.set(C.VIEWPORT, [1, 2, 300, 200]);
  const guard = createGlStateGuard({ gl });
  const saved = guard.beforeUiPass();
  assert.equal(Object.isFrozen(saved), true);
  for (const entry of saved) {
    assert.equal(Object.isFrozen(entry), true, `${entry.name} entry must be frozen`);
  }
  const viewport = saved.find((e) => e.name === 'VIEWPORT');
  assert.equal(Object.isFrozen(viewport.value), true);
  assert.throws(() => {
    saved.push({ name: 'BLEND', param: C.BLEND, value: true });
  }, TypeError);
  assert.throws(() => {
    viewport.value[0] = 999;
  }, TypeError);
  assert.throws(() => {
    viewport.param = 0;
  }, TypeError);
  // Mutating the mock's live state after capture must not rewrite the snapshot.
  gl.state.get(C.VIEWPORT)[0] = 777;
  assert.equal(viewport.value[0], 1);
  guard.afterUiPass();
});

test('snapshot disabled still returns a frozen empty array', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: false });
  const saved = guard.beforeUiPass();
  assert.deepEqual(saved, []);
  assert.equal(Object.isFrozen(saved), true);
  guard.afterUiPass();
});

test('afterUiPass without arguments pops the innermost snapshot (LIFO)', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, false);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  guard.beforeUiPass();
  guard.beforeUiPass();
  assert.equal(guard.getStats().activeDepth, 2);
  guard.afterUiPass();
  assert.equal(guard.getStats().activeDepth, 1);
  guard.afterUiPass();
  assert.equal(guard.getStats().activeDepth, 0);
  assert.equal(gl.getParameter(C.BLEND), false);
});

test('afterUiPass rejects non-array, non-undefined arguments with TypeError', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  guard.beforeUiPass();
  for (const bad of [null, {}, 'saved', 0, false, Symbol('x')]) {
    assertThrowsTypeError(() => guard.afterUiPass(bad), /afterUiPass/);
  }
  // Rejected calls must not have consumed the stacked snapshot.
  assert.equal(guard.getStats().activeDepth, 1);
  guard.afterUiPass();
  assert.equal(guard.getStats().activeDepth, 0);
});

test('afterUiPass on an empty stack is a no-op restore that still counts', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  const result = guard.afterUiPass();
  assert.deepEqual(result, []);
  assert.equal(guard.getStats().afterCount, 1);
  assert.equal(guard.getStats().snapshotRestores, 1);
  assert.equal(guard.isActive(), false);
});

test('beforeUiPass apply failure drops the snapshot from the stack', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  const originalViewport = gl.viewport.bind(gl);
  let viewportCalls = 0;
  gl.viewport = (...args) => {
    viewportCalls += 1;
    if (viewportCalls === 1) throw new Error('viewport exploded');
    return originalViewport(...args);
  };
  assert.throws(() => guard.beforeUiPass(), /viewport exploded/);
  assert.equal(guard.isActive(), false);
  assert.equal(guard.getStats().activeDepth, 0);
  // A subsequent clean pass still works.
  guard.beforeUiPass();
  assert.equal(guard.isActive(), true);
  guard.afterUiPass();
});

test('getParameter throwing for one param fails closed with typed error and never applies UI state', () => {
  const gl = createMockGl();
  const boom = new Error('getParameter BLEND boom');
  gl.getParameter = (p) => {
    if (p === C.BLEND) throw boom;
    return C.DEPTH_TEST === p ? true : undefined;
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST'] });
  assert.throws(() => guard.beforeUiPass(), (err) => {
    assert.equal(err.code, 'GL_STATE_SNAPSHOT_CAPTURE_FAILED');
    assert.equal(err.cause, boom);
    return true;
  });
  assert.equal(guard.getStats().snapshotErrors, 1);
  assert.equal(guard.getStats().snapshotCaptures, 0);
  assert.equal(guard.isActive(), false);
  assert.equal(gl.calls.some((c) => c[0] === 'viewport'), false);
});

test('throwing gl.getParameter getter propagates fail-closed instead of skipping snapshot', () => {
  const gl = createMockGl();
  Object.defineProperty(gl, 'getParameter', {
    configurable: true,
    get() {
      throw new Error('getParameter getter boom');
    },
  });
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST'] });
  assert.throws(() => guard.beforeUiPass(), /getParameter getter boom/);
  assert.equal(guard.getStats().snapshotErrors, 0);
  assert.equal(guard.isActive(), false);
});

test('runUiPass with a throwing clock fails closed before running the callback', () => {
  const gl = createMockGl();
  let clockCalls = 0;
  const guard = createGlStateGuard({
    gl,
    snapshotKeys: ['BLEND'],
    now: () => {
      clockCalls += 1;
      throw new Error('clock boom');
    },
  });
  assert.throws(() => guard.runUiPass(() => 'ok'), /clock boom/);
  assert.equal(clockCalls, 1);
  assert.equal(gl.getParameter(C.BLEND), false);
  const stats = guard.getStats();
  assert.equal(stats.uiPassCount, 0);
  assert.equal(stats.activeDepth, 0);
});

test('runUiPass with a clock returning NaN still restores and records finite timing', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [], now: () => NaN });
  guard.runUiPass(() => {});
  const stats = guard.getStats();
  assert.equal(stats.lastRunMs, 0);
  assert.equal(stats.totalRunMs, 0);
  assert.equal(stats.maxRunMs, 0);
});

test('runUiPass rethrows a falsy thrown value (0 / empty string) after restoring', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, false);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  let caughtZero = { unset: true };
  try {
    guard.runUiPass(() => {
      throw 0;
    });
  } catch (err) {
    caughtZero = err;
  }
  assert.equal(caughtZero, 0);
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().failures, 1);
  assert.equal(guard.getStats().activeDepth, 0);

  let caughtEmpty = { unset: true };
  try {
    guard.runUiPass(() => {
      // eslint-disable-next-line no-throw-literal
      throw '';
    });
  } catch (err) {
    caughtEmpty = err;
  }
  assert.equal(caughtEmpty, '');
  assert.equal(guard.getStats().failures, 2);
});

test('getStats returns a fresh object; mutating it does not poison internal counters', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  guard.runUiPass(() => {});
  const first = guard.getStats();
  first.uiPassCount = 999;
  first.activeDepth = 42;
  first.__proto__ = { polluted: 1 };
  const second = guard.getStats();
  assert.notEqual(first, second);
  assert.equal(second.uiPassCount, 1);
  assert.equal(second.activeDepth, 0);
  assert.equal({}.polluted, undefined);
});

test('restore of a hand-built array with a bad VIEWPORT aggregates an error and continues', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, true);
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const fake = [
    { name: 'BLEND', param: C.BLEND, value: false },
    { name: 'VIEWPORT', param: C.VIEWPORT, value: [1, 2] },
  ];
  let caught = null;
  try {
    guard.afterUiPass(fake);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught.name, 'GlStateRestoreError');
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].name, 'VIEWPORT');
  assert.equal(gl.getParameter(C.BLEND), false);
});

test('blend restore with a missing factor aggregates a BLEND_FACTORS error', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const fake = [
    { name: 'BLEND_SRC_RGB', param: C.BLEND_SRC_RGB, value: C.SRC_ALPHA },
  ];
  let caught = null;
  try {
    guard.afterUiPass(fake);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught.name, 'GlStateRestoreError');
  assert.equal(caught.errors[0].name, 'BLEND_FACTORS');
  assert.match(caught.errors[0].error.message, /BLEND_DST_RGB/);
});
