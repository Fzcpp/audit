import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { srcModuleUrl } from './helpers.mjs';

const blurMod = await import(srcModuleUrl('blur.mjs'));
const {
  buildSeparableKernel,
  buildSeparableKernelUpload,
  MAX_GAUSSIAN_KERNEL_RADIUS,
  MAX_GAUSSIAN_KERNEL_TAPS,
} = blurMod;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(HERE, '../../src/air-composite/blur.mjs');
const source = readFileSync(SRC_PATH, 'utf8').replace(/\r\n?/g, '\n');

function referenceKernel(sigma, radius) {
  let r = radius === undefined ? Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.ceil(sigma * 3)) : Math.floor(radius);
  const raw = [];
  let total = 0;
  for (let i = -r; i <= r; i += 1) {
    const t = i / sigma;
    const w = Math.exp(-(t * t) / 2);
    raw.push(w);
    total += w;
  }
  const weights = raw.map((w) => w / total);
  const half = r;
  for (let i = 1; i <= half; i += 1) {
    const sym = (weights[half - i] + weights[half + i]) / 2;
    weights[half - i] = sym;
    weights[half + i] = sym;
  }
  const sum2 = weights.reduce((a, b) => a + b, 0);
  weights[half] += 1 - sum2;
  return weights;
}

test('M769: kernel weights match the reference formula exactly for fractional and large sigmas', () => {
  for (const [sigma, radius] of [[0.5, undefined], [0.75, 3], [1.5, undefined], [2.5, 8], [21, undefined], [100, MAX_GAUSSIAN_KERNEL_RADIUS]]) {
    const kernel = buildSeparableKernel(sigma, radius);
    const expected = referenceKernel(sigma, radius);
    assert.equal(kernel.length, expected.length, `sigma=${sigma} length`);
    for (let i = 0; i < kernel.length; i += 1) {
      assert.equal(kernel[i], expected[i], `sigma=${sigma} tap ${i} must be bit-identical`);
    }
  }
  assert.equal(buildSeparableKernel(100, MAX_GAUSSIAN_KERNEL_RADIUS).length, MAX_GAUSSIAN_KERNEL_TAPS);
});

test('M769: public kernel cache stays copy-isolated and degenerate results are fresh [1] arrays', () => {
  const first = buildSeparableKernel(2.5, 8);
  first[0] = 999;
  first[first.length - 1] = -1;
  const second = buildSeparableKernel(2.5, 8);
  assert.notEqual(second[0], 999, 'mutating a returned kernel must not poison the cache');
  assert.notEqual(second[second.length - 1], -1);

  const a = buildSeparableKernel(0);
  const b = buildSeparableKernel(0);
  assert.deepEqual(a, [1]);
  assert.notEqual(a, b, 'degenerate kernels must be fresh arrays per call');
  a[0] = 7;
  assert.deepEqual(buildSeparableKernel(0), [1], 'degenerate result must not share a mutable singleton');

  const u1 = buildSeparableKernelUpload(0, 0);
  assert.ok(u1 instanceof Float32Array);
  assert.deepEqual(Array.from(u1), [1]);
  assert.deepEqual(buildSeparableKernel(undefined), [1]);
  assert.deepEqual(buildSeparableKernel(null), [1]);
});

test('M769: upload view is memoized per exact (sigma, radius) and matches float32 of the public kernel', () => {
  const a = buildSeparableKernelUpload(2.5, 8);
  const b = buildSeparableKernelUpload(2.5, 8);
  assert.equal(a, b, 'unchanged sigma/radius reuses the cached upload view');
  const pub = buildSeparableKernel(2.5, 8);
  assert.equal(a.length, pub.length);
  for (let i = 0; i < pub.length; i += 1) assert.equal(a[i], Math.fround(pub[i]), `tap ${i}`);
  assert.notEqual(buildSeparableKernelUpload(2.5, 7), a, 'different radius is a different entry');
  assert.notEqual(buildSeparableKernelUpload(2.6, 8), a, 'different sigma is a different entry');
  assert.throws(() => buildSeparableKernelUpload(Number.NaN), RangeError);
  assert.throws(() => buildSeparableKernelUpload(1.5, 999), RangeError);
});

test('M769: bounded cache evicts oldest entries instead of clearing the whole map', () => {
  const body = source.slice(
    source.indexOf('const SEPARABLE_KERNEL_UPLOAD_CACHE = new Map()'),
    source.indexOf('function computeSeparableKernel'),
  );
  assert.ok(body.includes('cacheSetBounded(SEPARABLE_KERNEL_UPLOAD_CACHE'), 'upload cache uses bounded insert');
  assert.ok(body.includes('computeSeparableKernel('), 'upload cache builds from the float64 kernel directly');
  assert.equal(body.includes('buildSeparableKernel(sigma, radius)'), false, 'no double conversion through the public copy path');
  assert.equal(source.includes('SEPARABLE_KERNEL_CACHE.clear()'), false, 'cache must not clear wholesale on overflow');
  const helper = source.slice(
    source.indexOf('function cacheSetBounded(cache, key, value) {'),
    source.indexOf('export function buildSeparableKernel'),
  );
  assert.ok(helper.includes('cache.delete(cache.keys().next().value)'), 'oldest key is evicted first');

  // Fill past the 256-entry bound: the newest entry is still a hit and an
  // evicted oldest entry is recomputed to identical values.
  const oldest = buildSeparableKernelUpload(1.125, 4);
  for (let i = 0; i < 300; i += 1) buildSeparableKernelUpload(3 + i / 1000, 5);
  const newest = buildSeparableKernelUpload(3, 5);
  assert.equal(buildSeparableKernelUpload(3, 5), newest, 'newest entries survive eviction');
  const rebuilt = buildSeparableKernelUpload(1.125, 4);
  assert.notEqual(rebuilt, oldest, 'oldest entry was evicted after the bound');
  assert.deepEqual(Array.from(rebuilt), Array.from(oldest), 'recomputed entry is value-identical');
});

test('M769: non-numeric inputs bypass both caches and still fail closed', () => {
  assert.throws(() => buildSeparableKernel('2'), RangeError);
  assert.throws(() => buildSeparableKernel(2, '3'), RangeError);
  assert.throws(() => buildSeparableKernel('2', 3), RangeError);
  assert.throws(() => buildSeparableKernelUpload('2'), RangeError);
  assert.throws(() => buildSeparableKernelUpload(2, '3'), RangeError);
  assert.throws(() => buildSeparableKernelUpload('2', 3), RangeError);
  // Non-cacheable degenerate input still completes without touching the memo.
  const deg = buildSeparableKernel(null, '3');
  assert.deepEqual(deg, [1]);
  const upload = buildSeparableKernelUpload(null, '3');
  assert.ok(upload instanceof Float32Array);
  assert.deepEqual(Array.from(upload), [1]);
});

test('M769: source keeps LF-only, browser-safe hygiene and no new exports', () => {
  assert.equal(source.includes('\r'), false, 'source must be LF-only');
  assert.equal(/from\s+['"]node:/.test(source), false, 'src must not import node: builtins');
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.equal(typeof buildSeparableKernel, 'function');
  assert.equal(typeof buildSeparableKernelUpload, 'function');
});
