import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeViewportLoose,
  resolveViewportOption,
} from '../../src/air-assembly/platform-view.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createFakePlatform } from './helpers.mjs';

test('resolveViewportOption: repeated calls with the same scalar tuple reuse one frozen viewport', () => {
  const platform = createFakePlatform({ viewport: { width: 800, height: 600, dpr: 1 } });
  const a = resolveViewportOption(platform, { width: 1200, height: 800, dpr: 2 });
  const b = resolveViewportOption(platform, { width: 1200, height: 800, dpr: 2 });
  const c = resolveViewportOption(platform, { width: '1200', height: '800', dpr: '2' });
  const defaulted = resolveViewportOption(platform, { width: 1200, height: 800 });

  assert.deepEqual(a, { width: 1200, height: 800, dpr: 2 });
  assert.equal(a, b);
  assert.equal(a, c);
  assert.ok(Object.isFrozen(a), 'cached viewport must be frozen');
  assert.deepEqual(defaulted, { width: 1200, height: 800, dpr: 1 });
  assert.ok(Object.isFrozen(defaulted));
  assert.notEqual(a, defaulted);
});

test('resolveViewportOption: distinct scalar tuples return distinct viewports', () => {
  const platform = createFakePlatform({});
  const wide = resolveViewportOption(platform, { width: 1200, height: 800, dpr: 2 });
  const tall = resolveViewportOption(platform, { width: 800, height: 1200, dpr: 2 });
  const fractional = resolveViewportOption(platform, { width: 390.5, height: 844.25, dpr: 2.5 });
  assert.notEqual(wide, tall);
  assert.notEqual(wide, fractional);
  assert.deepEqual(fractional, { width: 390.5, height: 844.25, dpr: 2.5 });
});

test('resolveViewportOption: tampering with a returned viewport cannot pollute the cache', () => {
  const platform = createFakePlatform({});
  const first = resolveViewportOption(platform, { width: 1024, height: 768, dpr: 1 });
  assert.throws(() => {
    first.width = 1;
  }, TypeError);
  assert.throws(() => {
    delete first.height;
  }, TypeError);
  assert.equal(Reflect.set(first, 'dpr', 99), false);
  assert.equal(Object.isFrozen(first), true);

  const second = resolveViewportOption(platform, { width: 1024, height: 768, dpr: 1 });
  assert.equal(second, first);
  assert.deepEqual(second, { width: 1024, height: 768, dpr: 1 });
  assert.deepEqual(Object.keys(second).sort(), ['dpr', 'height', 'width']);
});

test('resolveViewportOption: function viewports are re-invoked but reuse cached object for equal readings', () => {
  const platform = createFakePlatform({});
  let calls = 0;
  const fn = () => {
    calls += 1;
    return { width: 390, height: 844, dpr: 3 };
  };
  const v1 = resolveViewportOption(platform, fn);
  const v2 = resolveViewportOption(platform, fn);
  assert.equal(calls, 2, 'function viewport must be invoked per call');
  assert.equal(v1, v2);
  assert.deepEqual(v1, { width: 390, height: 844, dpr: 3 });

  let current = { width: 500, height: 400, dpr: 1 };
  const live = () => current;
  const before = resolveViewportOption(platform, live);
  current = { width: 640, height: 480, dpr: 2 };
  const after = resolveViewportOption(platform, live);
  assert.notEqual(before, after);
  assert.deepEqual(before, { width: 500, height: 400, dpr: 1 });
  assert.deepEqual(after, { width: 640, height: 480, dpr: 2 });
});

test('resolveViewportOption: cache stays bounded and remains correct after eviction', () => {
  const platform = createFakePlatform({});
  const first = resolveViewportOption(platform, { width: 1000, height: 600, dpr: 1 });
  for (let i = 1; i <= 200; i += 1) {
    const vp = resolveViewportOption(platform, { width: 1000 + i, height: 600, dpr: 1 });
    assert.equal(vp.width, 1000 + i);
  }
  const again = resolveViewportOption(platform, { width: 1000, height: 600, dpr: 1 });
  assert.deepEqual(again, { width: 1000, height: 600, dpr: 1 });
  assert.ok(Object.isFrozen(again));
  assert.notEqual(again, first, 'evicted entry is rebuilt as a fresh frozen object');
});

test('resolveViewportOption: safe-area carriers stay fresh and separate from the scalar cache', () => {
  const platform = createFakePlatform({});
  const plain = resolveViewportOption(platform, { width: 1200, height: 800, dpr: 2 });
  const withInsets = {
    width: 1200,
    height: 800,
    dpr: 2,
    safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
  };
  const inseted = resolveViewportOption(platform, withInsets);
  assert.notEqual(inseted, plain);
  assert.equal(plain.safeAreaInsets, undefined);
  assert.equal(inseted.safeAreaInsets.top, 44);
  assert.equal(inseted.safeAreaInsets.bottom, 34);
  assert.equal(inseted.width, 1200);
  assert.equal(inseted.dpr, 2);

  const insetedAgain = resolveViewportOption(platform, withInsets);
  assert.notEqual(insetedAgain, inseted, 'safe-area results are rebuilt per call');

  const changed = resolveViewportOption(platform, {
    ...withInsets,
    safeAreaInsets: { top: 10, right: 0, bottom: 0, left: 0 },
  });
  assert.equal(changed.safeAreaInsets.top, 10);

  const plainAgain = resolveViewportOption(platform, { width: 1200, height: 800, dpr: 2 });
  assert.equal(plainAgain, plain);
  assert.equal(plainAgain.safeAreaInsets, undefined);
});

test('resolveViewportOption: strict validation errors are unchanged', () => {
  const platform = createFakePlatform({});
  const expectInvalid = (fn, re) => {
    assert.throws(fn, (err) => {
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
      if (re) assert.match(err.message, re);
      return true;
    });
  };
  expectInvalid(() => resolveViewportOption(platform, { width: 0, height: 800, dpr: 1 }), /viewport/);
  expectInvalid(() => resolveViewportOption(platform, { width: 1200, height: 800, dpr: 0 }), /dpr/);
  expectInvalid(() => resolveViewportOption(platform, 42), /viewport/);
  expectInvalid(() => resolveViewportOption(platform, () => null), /viewport/);
  expectInvalid(() => resolveViewportOption(platform, () => { throw new Error('boom'); }), /viewport function threw/);
});

test('normalizeViewportLoose keeps returning fresh unfrozen objects (loose path untouched)', () => {
  const raw = { width: 1200, height: 800, dpr: 2 };
  const a = normalizeViewportLoose(raw);
  const b = normalizeViewportLoose(raw);
  assert.deepEqual(a, { width: 1200, height: 800, dpr: 2 });
  assert.notEqual(a, b);
  assert.equal(Object.isFrozen(a), false);
  a.width = 1;
  assert.equal(b.width, 1200);
  assert.deepEqual(normalizeViewportLoose({ width: 0, height: 0, dpr: 0 }), { width: 800, height: 600, dpr: 1 });
});
