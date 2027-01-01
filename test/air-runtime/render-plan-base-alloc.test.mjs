import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ZERO4,
  normalizeMatrix,
  normalizeRadius,
  normalizeSides4,
  resolveSideRef,
} from '../../src/air-runtime/render-plan-base.mjs';

test('normalizeMatrix string path returns identical fields to the slice-map form without allocating an intermediate array', () => {
  assert.deepEqual(normalizeMatrix('matrix(1, 0, 0, 1, 2, 3)', 100, 100), [1, 0, 0, 1, 2, 3]);
  assert.deepEqual(normalizeMatrix(' matrix( 1.5 , -2 , 0.25 , 1 , 10 , -20 ) ', 100, 100), [1.5, -2, 0.25, 1, 10, -20]);
  assert.deepEqual(normalizeMatrix('matrix(1e2, 0, 0, 1, 0, 0)', 100, 100), [100, 0, 0, 1, 0, 0]);
  assert.equal(normalizeMatrix('matrix(1, 0)', 100, 100), null);
  assert.equal(normalizeMatrix('matrix(1, 0, 0, 1, 2)', 100, 100), null);
  assert.equal(normalizeMatrix('matrix(1, 0, 0, 1, 2, 3, 4)', 100, 100), null);
  assert.equal(normalizeMatrix('matrix(1, 0, 0, 1, 2, nope)', 100, 100), null);
  assert.equal(normalizeMatrix('matrix(1, 0, 0, 1, Infinity, 3)', 100, 100), null);
  assert.equal(normalizeMatrix('matrix()', 100, 100), null);
  assert.equal(normalizeMatrix('translate(1px)', 100, 100), null);
  // Non-string inputs are unaffected.
  assert.deepEqual(normalizeMatrix([1, 0, 0, 1, 2, 3], 100, 100), [1, 0, 0, 1, 2, 3]);
  assert.equal(normalizeMatrix([1, 0, 0, 1, 2], 100, 100), null);
});

test('resolveSideRef keeps per-kind key precedence and object-first semantics with index iteration', () => {
  const gradientCalls = [];
  const tables = {
    gradient: (ref) => {
      gradientCalls.push(ref);
      return ref === 0 ? null : `g${ref}`;
    },
    gradients: ['gs0', 'gs1', 'gs2'],
    transform: [{ matrix: [1, 0, 0, 1, 0, 0] }, undefined, null],
    transforms: [undefined, { matrix: [2, 0, 0, 2, 0, 0] }],
    shadow: { 0: ['sh0'] },
  };
  assert.equal(resolveSideRef(tables, 'gradient', 0), 'gs0');
  assert.deepEqual(gradientCalls, [0]);
  assert.equal(resolveSideRef(tables, 'gradient', 1), 'g1');
  assert.deepEqual(resolveSideRef(tables, 'transform', 0), { matrix: [1, 0, 0, 1, 0, 0] });
  assert.deepEqual(resolveSideRef(tables, 'transform', 1), { matrix: [2, 0, 0, 2, 0, 0] });
  assert.equal(resolveSideRef(tables, 'transform', 2), null);
  assert.deepEqual(resolveSideRef(tables, 'shadow', 0), ['sh0']);
  assert.equal(resolveSideRef(tables, 'shadow', 1), null);
  const objRef = { matrix: [3, 0, 0, 3, 0, 0] };
  assert.equal(resolveSideRef(null, 'transform', objRef), objRef);
});

test('fallback copies in normalizeSides4 / normalizeRadius stay fresh and non-shared', () => {
  const fb = [10, 20, 30, 40];
  const fromUndef = normalizeSides4(undefined, fb);
  assert.deepEqual(fromUndef, fb);
  assert.notEqual(fromUndef, fb);
  fromUndef[0] = 99;
  assert.equal(fb[0], 10);
  const fromBadArray = normalizeSides4(['x', 'y'], fb);
  assert.deepEqual(fromBadArray, [10, 20, 10, 20]);
  const fromNull = normalizeSides4(null, fb);
  assert.deepEqual(fromNull, fb);
  assert.notEqual(fromNull, fb);

  const z1 = normalizeRadius(undefined);
  const z2 = normalizeRadius(null);
  assert.deepEqual(z1, [0, 0, 0, 0]);
  assert.deepEqual(z1, ZERO4);
  assert.notEqual(z1, ZERO4);
  assert.notEqual(z1, z2);
  const bad = normalizeRadius({});
  assert.deepEqual(bad, [0, 0, 0, 0]);
  assert.notEqual(bad, ZERO4);
  assert.notEqual(bad, z1);
  assert.deepEqual(normalizeRadius([1, -2, 3, NaN]), [1, 0, 3, 0]);
});

test('render-plan-base.mjs keeps pure-LF source with no node: imports or TextEncoder/TextDecoder', () => {
  const srcPath = fileURLToPath(new URL('../../src/air-runtime/render-plan-base.mjs', import.meta.url));
  const raw = readFileSync(srcPath, 'utf8');
  assert.equal(/\r\n?/.test(raw), false);
  assert.equal(/from\s+['"]node:/.test(raw), false);
  assert.equal(/TextEncoder|TextDecoder/.test(raw), false);
  assert.equal(/split\(','\)\.map\(/.test(raw), false);
});
