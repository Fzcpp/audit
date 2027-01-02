import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_VIEWPORT,
  createPlatformView,
  normalizeViewportLoose,
  resolveViewportOption,
} from '../../src/air-assembly/platform-view.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createFakePlatform } from './helpers.mjs';

function assertFinitePositiveViewport(vp, label = 'viewport') {
  assert.ok(vp && typeof vp === 'object' && !Array.isArray(vp), `${label} must be an object`);
  for (const key of ['width', 'height', 'dpr']) {
    assert.ok(Number.isFinite(vp[key]), `${label}.${key} must be finite, got ${vp[key]}`);
    assert.ok(vp[key] > 0, `${label}.${key} must be positive, got ${vp[key]}`);
  }
  assert.deepEqual(Object.keys(vp).sort(), ['dpr', 'height', 'width'], `${label} must have exactly width/height/dpr`);
}

function expectInvalidOptions(fn, messagePattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected an error to be thrown');
  assert.equal(caught.name, 'AirAssemblyError');
  assert.equal(caught.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `got ${caught.code}: ${caught.message}`);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

test('DEFAULT_VIEWPORT is the frozen 800x600 dpr 1 fallback', () => {
  assert.deepEqual({ ...DEFAULT_VIEWPORT }, { width: 800, height: 600, dpr: 1 });
  assert.ok(Object.isFrozen(DEFAULT_VIEWPORT));
  assertFinitePositiveViewport(DEFAULT_VIEWPORT, 'DEFAULT_VIEWPORT');
});

test('normalizeViewportLoose returns DEFAULT_VIEWPORT for missing/invalid raw input', () => {
  for (const raw of [null, undefined, 42, '1200x800', true, [], {}]) {
    const vp = normalizeViewportLoose(raw);
    assert.deepEqual(vp, { width: 800, height: 600, dpr: 1 }, `raw=${String(raw)}`);
    assertFinitePositiveViewport(vp);
    assert.notEqual(vp, DEFAULT_VIEWPORT, 'must return a fresh object, not the frozen default');
  }
});

test('normalizeViewportLoose preserves a real viewport and explicit custom size', () => {
  assert.deepEqual(normalizeViewportLoose({ width: 1200, height: 800, dpr: 2 }), { width: 1200, height: 800, dpr: 2 });
  assert.deepEqual(normalizeViewportLoose({ width: 1200, height: 800 }), { width: 1200, height: 800, dpr: 1 });
  assert.deepEqual(normalizeViewportLoose({ width: 1024, height: 768, dpr: 1.5 }), { width: 1024, height: 768, dpr: 1.5 });
  // Numeric strings coerce (loose live-platform readings).
  assert.deepEqual(normalizeViewportLoose({ width: '1200', height: '800', dpr: '2' }), { width: 1200, height: 800, dpr: 2 });
});

test('normalizeViewportLoose falls back per-field on zero/negative/NaN/Infinity, never 0x0 or NaN', () => {
  assert.deepEqual(normalizeViewportLoose({ width: 0, height: 0, dpr: 0 }), { width: 800, height: 600, dpr: 1 });
  assert.deepEqual(
    normalizeViewportLoose({ width: -10, height: -20, dpr: -1 }),
    { width: 800, height: 600, dpr: 1 },
  );
  assert.deepEqual(
    normalizeViewportLoose({ width: NaN, height: Infinity, dpr: NaN }),
    { width: 800, height: 600, dpr: 1 },
  );
  // Per-field: one bad field falls back, good fields are kept.
  assert.deepEqual(normalizeViewportLoose({ width: 1200, height: 0, dpr: 2 }), { width: 1200, height: 600, dpr: 2 });
  assert.deepEqual(normalizeViewportLoose({ width: 0, height: 800, dpr: 2 }), { width: 800, height: 800, dpr: 2 });
  assert.deepEqual(normalizeViewportLoose({ width: 1200, height: 800, dpr: 0 }), { width: 1200, height: 800, dpr: 1 });
  assert.deepEqual(normalizeViewportLoose({ width: 'abc', height: null, dpr: undefined }), { width: 800, height: 600, dpr: 1 });
  // Missing dpr falls back to the fallback dpr (not a hardcoded 1) when a custom fallback is supplied.
  assert.deepEqual(
    normalizeViewportLoose({ width: 1200, height: 800 }, { width: 640, height: 480, dpr: 2 }),
    { width: 1200, height: 800, dpr: 2 },
  );
  for (const raw of [
    { width: 0, height: 0, dpr: 0 },
    { width: -1, height: -1, dpr: -2 },
    { width: NaN, height: NaN, dpr: Infinity },
    { width: Infinity, height: -Infinity, dpr: 'x' },
  ]) {
    assertFinitePositiveViewport(normalizeViewportLoose(raw));
  }
});

test('normalizeViewportLoose honors a valid custom fallback and sanitizes an invalid fallback', () => {
  assert.deepEqual(
    normalizeViewportLoose(null, { width: 640, height: 480, dpr: 2 }),
    { width: 640, height: 480, dpr: 2 },
  );
  assert.deepEqual(
    normalizeViewportLoose({ width: 0, height: 800, dpr: 0 }, { width: 640, height: 480, dpr: 2 }),
    { width: 640, height: 800, dpr: 2 },
  );
  // Invalid fallback fields themselves fall back to DEFAULT_VIEWPORT.
  assert.deepEqual(normalizeViewportLoose(null, { width: 0, height: -1, dpr: NaN }), { width: 800, height: 600, dpr: 1 });
  assert.deepEqual(normalizeViewportLoose(null, 'nope'), { width: 800, height: 600, dpr: 1 });
  assert.deepEqual(normalizeViewportLoose(null, null), { width: 800, height: 600, dpr: 1 });
  assert.deepEqual(normalizeViewportLoose({ width: 1200, height: 800, dpr: 2 }, { width: 0, height: 0, dpr: 0 }), { width: 1200, height: 800, dpr: 2 });
});

test('normalizeViewportLoose is pure: inputs are not mutated and results are fresh', () => {
  const raw = { width: 1200, height: 800, dpr: 2, extra: 'keep-me-out' };
  const fallback = { width: 640, height: 480, dpr: 2 };
  const a = normalizeViewportLoose(raw, fallback);
  const b = normalizeViewportLoose(raw, fallback);
  assert.deepEqual(raw, { width: 1200, height: 800, dpr: 2, extra: 'keep-me-out' });
  assert.deepEqual(fallback, { width: 640, height: 480, dpr: 2 });
  assert.notEqual(a, b);
  assert.notEqual(a, raw);
  assert.deepEqual(a, { width: 1200, height: 800, dpr: 2 });
});

test('resolveViewportOption(undefined/null) reads the platform viewport once with loose fallback', () => {
  const platform = createFakePlatform({ viewport: { width: 1200, height: 800, dpr: 2 } });
  assert.deepEqual(resolveViewportOption(platform, undefined), { width: 1200, height: 800, dpr: 2 });
  assert.deepEqual(resolveViewportOption(platform, null), { width: 1200, height: 800, dpr: 2 });

  // Reads the live platform value on every call (resize-visible), not a cached snapshot.
  platform.__state.viewport = { width: 500, height: 400, dpr: 1 };
  assert.deepEqual(resolveViewportOption(platform, undefined), { width: 500, height: 400, dpr: 1 });

  // No platform / no getViewport -> default, never 0x0.
  assert.deepEqual(resolveViewportOption(null, undefined), { width: 800, height: 600, dpr: 1 });
  assert.deepEqual(resolveViewportOption({}, undefined), { width: 800, height: 600, dpr: 1 });
  assert.deepEqual(resolveViewportOption({ getViewport: 'nope' }, undefined), { width: 800, height: 600, dpr: 1 });

  // Throwing getViewport fails closed with INVALID_OPTIONS and preserves cause (never falls back).
  const viewportCause = new Error('boom');
  const vpErr = expectInvalidOptions(
    () => resolveViewportOption({ getViewport() { throw viewportCause; } }, undefined),
    /getViewport/,
  );
  assert.equal(vpErr.cause, viewportCause);

  // A live reading of 0x0 / negative / NaN falls back instead of propagating.
  for (const live of [
    { width: 0, height: 0, dpr: 0 },
    { width: -100, height: NaN, dpr: -1 },
    { width: Infinity, height: 800, dpr: 2 },
    null,
    42,
  ]) {
    const vp = resolveViewportOption({ getViewport: () => live }, undefined);
    assertFinitePositiveViewport(vp);
  }
  assert.deepEqual(
    resolveViewportOption({ getViewport: () => ({ width: 0, height: 0, dpr: 0 }) }, undefined),
    { width: 800, height: 600, dpr: 1 },
  );
  // Partial live reading keeps the good fields.
  assert.deepEqual(
    resolveViewportOption({ getViewport: () => ({ width: 1200, height: 0, dpr: 2 }) }, undefined),
    { width: 1200, height: 600, dpr: 2 },
  );
});

test('resolveViewportOption accepts an explicit custom object viewport (1200x800 dpr 2)', () => {
  const platform = createFakePlatform({ viewport: { width: 800, height: 600, dpr: 1 } });
  assert.deepEqual(
    resolveViewportOption(platform, { width: 1200, height: 800, dpr: 2 }),
    { width: 1200, height: 800, dpr: 2 },
  );
  // dpr defaults to 1 when omitted/null.
  assert.deepEqual(resolveViewportOption(platform, { width: 1200, height: 800 }), { width: 1200, height: 800, dpr: 1 });
  assert.deepEqual(
    resolveViewportOption(platform, { width: 1200, height: 800, dpr: null }),
    { width: 1200, height: 800, dpr: 1 },
  );
  // Fractional sizes/dpr are preserved.
  assert.deepEqual(
    resolveViewportOption(platform, { width: 390.5, height: 844.25, dpr: 2.5 }),
    { width: 390.5, height: 844.25, dpr: 2.5 },
  );
  // Explicit option wins over the platform reading and does not consult it.
  let calls = 0;
  const counting = { getViewport() { calls += 1; return { width: 1, height: 1, dpr: 1 }; } };
  assert.deepEqual(resolveViewportOption(counting, { width: 1200, height: 800, dpr: 2 }), { width: 1200, height: 800, dpr: 2 });
  assert.equal(calls, 0);
});

test('resolveViewportOption accepts a viewport function and re-invokes it per call', () => {
  const platform = createFakePlatform({ viewport: { width: 800, height: 600, dpr: 1 } });
  let current = { width: 1200, height: 800, dpr: 2 };
  let calls = 0;
  const fn = () => { calls += 1; return current; };
  assert.deepEqual(resolveViewportOption(platform, fn), { width: 1200, height: 800, dpr: 2 });
  current = { width: 500, height: 400, dpr: 1 };
  assert.deepEqual(resolveViewportOption(platform, fn), { width: 500, height: 400, dpr: 1 });
  assert.equal(calls, 2, 'function viewport must be re-invoked, not cached');
});

test('resolveViewportOption rejects invalid explicit viewports with INVALID_OPTIONS (strict path)', () => {
  const platform = createFakePlatform({});
  // Width/height must be positive finite — explicit 0 is guarded, never silently 0x0.
  for (const bad of [
    { width: 0, height: 800, dpr: 2 },
    { width: 1200, height: 0, dpr: 2 },
    { width: 0, height: 0, dpr: 0 },
    { width: -1, height: 800, dpr: 1 },
    { width: 1200, height: -800, dpr: 1 },
    { width: NaN, height: 800, dpr: 1 },
    { width: 1200, height: Infinity, dpr: 1 },
    { width: 'abc', height: 800, dpr: 1 },
    { height: 800, dpr: 1 },
    { width: 1200, dpr: 1 },
    {},
  ]) {
    expectInvalidOptions(() => resolveViewportOption(platform, bad), /viewport/);
  }
  // dpr must be positive finite when present.
  for (const badDpr of [0, -1, NaN, Infinity, 'abc']) {
    expectInvalidOptions(
      () => resolveViewportOption(platform, { width: 1200, height: 800, dpr: badDpr }),
      /dpr/,
    );
  }
  // Non-object / array / primitive explicit options are rejected.
  for (const bad of [42, '1200x800', true, [], [1200, 800]]) {
    expectInvalidOptions(() => resolveViewportOption(platform, bad), /viewport/);
  }
  // Function returning an invalid viewport, or throwing, is INVALID_OPTIONS.
  expectInvalidOptions(() => resolveViewportOption(platform, () => null));
  expectInvalidOptions(() => resolveViewportOption(platform, () => ({ width: 0, height: 10, dpr: 1 })), /viewport/);
  const thrown = expectInvalidOptions(
    () => resolveViewportOption(platform, () => { throw new Error('no viewport'); }),
    /viewport function threw/,
  );
  assert.equal(thrown.cause && thrown.cause.message, 'no viewport');
});

test('createPlatformView returns the platform itself when there are no overrides', () => {
  const platform = createFakePlatform({});
  assert.equal(createPlatformView(platform), platform);
  assert.equal(createPlatformView(platform, {}), platform);
  assert.equal(createPlatformView(platform, { getViewport: undefined }), platform);
  assert.equal(createPlatformView(platform, null), platform);
});

test('createPlatformView forwards contract methods and applies overrides without mutating the platform', () => {
  const platform = createFakePlatform({ viewport: { width: 1200, height: 800, dpr: 2 } });
  const originalGetViewport = platform.getViewport;
  const view = createPlatformView(platform, {
    getViewport: () => ({ width: 320, height: 240, dpr: 1 }),
  });
  assert.notEqual(view, platform);
  assert.deepEqual(view.getViewport(), { width: 320, height: 240, dpr: 1 });
  // Original platform object is untouched.
  assert.equal(platform.getViewport, originalGetViewport);
  assert.deepEqual(platform.getViewport(), { width: 1200, height: 800, dpr: 2 });
  // Non-overridden methods still work through the view (bound to the platform).
  assert.equal(typeof view.getScreenCanvas, 'function');
  assert.equal(typeof view.onResize, 'function');
  assert.ok(view.getScreenCanvas());
  // Extra diagnostics methods forward when present on the platform.
  assert.equal(typeof view.publishDiagnostics, 'function');
  const snapshot = { ok: true };
  assert.equal(view.publishDiagnostics(snapshot), snapshot);
});

test('createPlatformView fails closed with PLATFORM_INVALID for a missing/incomplete platform', () => {
  assert.throws(
    () => createPlatformView(null, { getViewport: () => ({ width: 1, height: 1, dpr: 1 }) }),
    (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.PLATFORM_INVALID);
      assert.ok(Array.isArray(err.details.missing));
      assert.ok(err.details.missing.includes('getViewport'));
      return true;
    },
  );
  assert.throws(
    () => createPlatformView({ getViewport() {} }, { now: () => 0 }),
    (err) => err.code === AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
  );
});

test('viewport helpers never leak NaN for ordinary primitive/object coercions (WebIDL ToNumber)', () => {
  const ordinary = [
    undefined, null, 0, -0, NaN, Infinity, -Infinity, '', 'x', true, false,
    [], {}, { width: undefined }, { width: null, height: null, dpr: null },
    { width: [], height: {}, dpr: [] }, { width: {}, height: [], dpr: {} },
  ];
  for (const raw of ordinary) {
    assertFinitePositiveViewport(normalizeViewportLoose(raw));
    assertFinitePositiveViewport(normalizeViewportLoose(raw, raw));
    assertFinitePositiveViewport(resolveViewportOption(null, undefined));
    assertFinitePositiveViewport(resolveViewportOption({ getViewport: () => raw }, undefined));
  }
});

test('Symbol / throwing-valueOf / throwing-getter fields and throwing getViewport fail closed (ADR-037)', () => {
  const sym = Symbol('x');
  // Loose normalizeViewportLoose propagates native ToNumber / getter errors without swallowing them.
  assert.throws(() => normalizeViewportLoose({ width: sym, height: 800, dpr: 2 }), TypeError);
  assert.throws(() => normalizeViewportLoose({ width: 1200, height: sym, dpr: sym }), TypeError);
  assert.throws(() => normalizeViewportLoose(null, { width: sym, height: sym, dpr: sym }), TypeError);
  assert.throws(
    () => normalizeViewportLoose({ width: 0, height: 0, dpr: 0 }, { width: sym, height: 480, dpr: sym }),
    TypeError,
  );
  const coerceCause = new Error('nope');
  const badCoerce = { valueOf() { throw coerceCause; } };
  assert.throws(() => normalizeViewportLoose({ width: badCoerce, height: 800, dpr: 2 }), (err) => err === coerceCause);
  const getterCause = new Error('getter nope');
  const throwingWidth = Object.defineProperty({}, 'width', {
    enumerable: true,
    get() { throw getterCause; },
  });
  throwingWidth.height = 800;
  throwingWidth.dpr = 2;
  assert.throws(() => normalizeViewportLoose(throwingWidth), (err) => err === getterCause);

  // Loose resolveViewportOption propagates throwing-field errors instead of returning DEFAULT_VIEWPORT.
  assert.throws(() => resolveViewportOption({ getViewport: () => ({ width: sym, height: 800, dpr: 2 }) }, undefined), TypeError);
  assert.throws(() => resolveViewportOption({ getViewport: () => ({ width: badCoerce, height: 800, dpr: 2 }) }, undefined), (err) => err === coerceCause);

  // Strict: Symbol / throwing fields reject with INVALID_OPTIONS and preserve original cause.
  const platform = createFakePlatform({});
  assert.ok(expectInvalidOptions(() => resolveViewportOption(platform, { width: sym, height: 800, dpr: 1 }), /viewport/).cause instanceof TypeError);
  assert.ok(expectInvalidOptions(() => resolveViewportOption(platform, { width: 1200, height: sym, dpr: 1 }), /viewport/).cause instanceof TypeError);
  assert.ok(expectInvalidOptions(() => resolveViewportOption(platform, { width: 1200, height: 800, dpr: sym }), /dpr/).cause instanceof TypeError);
  assert.equal(expectInvalidOptions(() => resolveViewportOption(platform, { width: badCoerce, height: 800, dpr: 1 }), /viewport/).cause, coerceCause);
  assert.equal(expectInvalidOptions(() => resolveViewportOption(platform, throwingWidth), /viewport/).cause, getterCause);
  const throwingDpr = {
    width: 1200,
    height: 800,
    get dpr() { throw getterCause; },
  };
  assert.equal(expectInvalidOptions(() => resolveViewportOption(platform, throwingDpr), /dpr/).cause, getterCause);
});
