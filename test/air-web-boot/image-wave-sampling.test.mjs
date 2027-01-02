import test from 'node:test';
import assert from 'node:assert/strict';

import {
  documentImageResource,
  normalizeBootImageRenderingHint,
  brokenImageFallbackSize,
  finiteImageSize,
} from '../../src/air-web-boot/images.mjs';

test('normalizeBootImageRenderingHint maps pixelated/crisp-edges to nearest', () => {
  assert.deepEqual(normalizeBootImageRenderingHint('pixelated'), { keyword: 'pixelated', sampling: 'nearest' });
  assert.deepEqual(normalizeBootImageRenderingHint('crisp-edges'), { keyword: 'crisp-edges', sampling: 'nearest' });
  assert.deepEqual(normalizeBootImageRenderingHint('crisp_edges'), { keyword: 'crisp-edges', sampling: 'nearest' });
  assert.deepEqual(normalizeBootImageRenderingHint('smooth'), { keyword: 'smooth', sampling: 'linear' });
  assert.deepEqual(normalizeBootImageRenderingHint('auto'), { keyword: 'auto', sampling: 'linear' });
  assert.deepEqual(normalizeBootImageRenderingHint('bogus'), { keyword: 'auto', sampling: 'linear' });
  assert.deepEqual(normalizeBootImageRenderingHint(undefined), { keyword: 'auto', sampling: 'linear' });
  assert.deepEqual(normalizeBootImageRenderingHint(42), { keyword: 'auto', sampling: 'linear' });
});

test('documentImageResource stamps imageRendering sampling hints without changing the legacy shape', () => {
  const entry = { image: { id: 'x' }, width: 32.9, height: 16.2 };
  const plain = documentImageResource('a.png', entry);
  assert.equal(plain.width, 32);
  assert.equal(plain.height, 16);
  assert.equal(plain.naturalWidth, 32);
  assert.equal(plain.naturalHeight, 16);
  assert.equal(plain.imageRendering, 'auto');
  assert.equal(plain.sampling, 'linear');
  assert.equal(plain.filter, 'linear');
  assert.equal(plain.src, 'a.png');
  assert.equal(plain.resourceId, 'a.png');

  const pixelated = documentImageResource('a.png', entry, { imageRendering: 'pixelated' });
  assert.equal(pixelated.imageRendering, 'pixelated');
  assert.equal(pixelated.sampling, 'nearest');
  assert.equal(pixelated.filter, 'nearest');

  const fromEntry = documentImageResource('a.png', { ...entry, imageRendering: 'crisp-edges' });
  assert.equal(fromEntry.sampling, 'nearest');

  const explicitSampling = documentImageResource('a.png', entry, { imageRendering: 'pixelated', sampling: 'linear' });
  assert.equal(explicitSampling.sampling, 'linear', 'explicit sampling wins over the hint');
});

test('documentImageResource returns null for broken entries (never a NaN resource)', () => {
  assert.equal(documentImageResource('a.png', null), null);
  assert.equal(documentImageResource('a.png', undefined), null);
  assert.equal(documentImageResource('a.png', {}), null);
  assert.equal(documentImageResource('a.png', { image: {}, width: 0, height: 10 }), null);
  assert.equal(documentImageResource('a.png', { image: {}, width: NaN, height: Infinity }), null);
  assert.equal(documentImageResource('a.png', { image: {}, width: -5, height: 10 }), null);
});

test('brokenImageFallbackSize handles non-positive dims and propagates hostile getter errors without fallback', () => {
  assert.deepEqual(brokenImageFallbackSize({ width: 40, height: 20 }), { width: 40, height: 20, broken: false });
  assert.deepEqual(brokenImageFallbackSize({ naturalWidth: 12.9, naturalHeight: 8.1 }), { width: 12, height: 8, broken: false });
  assert.deepEqual(brokenImageFallbackSize({ width: 0, height: 0 }), { width: 0, height: 0, broken: true });
  assert.deepEqual(brokenImageFallbackSize({ width: NaN, height: Infinity }), { width: 0, height: 0, broken: true });
  assert.deepEqual(brokenImageFallbackSize(null), { width: 0, height: 0, broken: true });
  assert.deepEqual(brokenImageFallbackSize({}), { width: 0, height: 0, broken: true });
  const hostileError = new Error('hostile');
  const throwing = {};
  Object.defineProperty(throwing, 'width', { get() { throw hostileError; } });
  assert.throws(() => brokenImageFallbackSize(throwing), (err) => err === hostileError);
});

test('finiteImageSize clamps hostile components to finite fallbacks', () => {
  assert.deepEqual(finiteImageSize({ width: 10, height: 5 }), { width: 10, height: 5 });
  assert.deepEqual(finiteImageSize({ width: NaN, height: Infinity }), { width: 0, height: 0 });
  assert.deepEqual(finiteImageSize({ width: -3, height: -1 }), { width: 0, height: 0 });
  assert.deepEqual(finiteImageSize(null, { width: 7, height: 9 }), { width: 7, height: 9 });
  assert.deepEqual(finiteImageSize({ width: 'x', height: 4 }), { width: 0, height: 4 });
});

test('sampling hints stay finite and consistent across hostile presentation input', () => {
  const hostilePresentations = [null, undefined, 42, 'pixelated', {}, { imageRendering: 42 }, { sampling: 'cubic' }];
  for (const presentation of hostilePresentations) {
    const resource = documentImageResource('a.png', { image: {}, width: 10, height: 10 }, presentation);
    assert.ok(resource, 'resource still published');
    assert.ok(resource.sampling === 'nearest' || resource.sampling === 'linear');
    assert.ok(Number.isFinite(resource.naturalWidth));
    assert.ok(Number.isFinite(resource.naturalHeight));
  }
});
