import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeCssTransformMatrix,
  parseCssTransformList,
  normalizeCssTransformMatrix,
  applyCssTransformPercent,
  readCssStyleTransform,
} from '../../src/air-contracts/transform-parse.mjs';
import {
  validateBoxExtrasRecord,
  validateGridStyleRecord,
  validateTextStrokeRecord,
  validateAnimationRecords,
} from '../../src/air-contracts/side-records.mjs';

const BASE_SHA = 'd0e1246cb677a628ceeb5e79377a452792691ac0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function assertZeroCatchSwallow(source, label) {
  assert.equal(source.includes('\r'), false, `${label} must use LF line endings`);
  assert.equal(/\bcatch\s*(?:\([^)]*\))?\s*\{/.test(source), false, `${label} must contain zero catch blocks`);
  assert.equal(/hostile input could not be validated/.test(source), false, `${label} must not synthesize swallow errors`);
}

function throwingProp(obj, key, message) {
  const out = { ...obj };
  Object.defineProperty(out, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
  return out;
}

test('M1155 BASE_SHA pin and ADR-037 zero-catch source guards with mutation negative', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const tpSrc = fs.readFileSync(path.join(ROOT, 'src/air-contracts/transform-parse.mjs'), 'utf8');
  const srSrc = fs.readFileSync(path.join(ROOT, 'src/air-contracts/side-records.mjs'), 'utf8');
  assertZeroCatchSwallow(tpSrc, 'transform-parse.mjs');
  assertZeroCatchSwallow(srSrc, 'side-records.mjs');
  assert.equal(/from\s+['"]node:/.test(tpSrc), false);
  assert.equal(/from\s+['"]node:/.test(srSrc), false);
  assert.equal(/new Function|eval\(/.test(tpSrc), false);
  assert.equal(/new Function|eval\(/.test(srSrc), false);

  // Mutation negative: re-introducing a catch-swallow leg must trip the guard.
  const mutatedTp = tpSrc.replace(
    'export function computeCssTransformMatrix(text, options = {}) {',
    'export function computeCssTransformMatrix(text, options = {}) {\n  try { return null; } catch { return null; }',
  );
  assert.notEqual(mutatedTp, tpSrc);
  assert.throws(() => assertZeroCatchSwallow(mutatedTp, 'mutated transform-parse'), /zero catch blocks/);

  const mutatedSr = srSrc.replace(
    'export function validateTextStrokeRecord(record, options) {',
    'export function validateTextStrokeRecord(record, options) {\n  try { return null; } catch { return { ok: false, errors: [] }; }',
  );
  assert.notEqual(mutatedSr, srSrc);
  assert.throws(() => assertZeroCatchSwallow(mutatedSr, 'mutated side-records'), /zero catch blocks/);
});

test('transform-parse keeps documented grammar null returns without catching getter exceptions', () => {
  assert.equal(computeCssTransformMatrix('bogus('), null);
  assert.equal(computeCssTransformMatrix('perspective(400px)'), null);
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 10px)', { percentBaseWidth: 200 }), [1, 0, 0, 1, 100, 10]);

  const matrixBomb = throwingProp({}, 'matrix', 'tp-matrix-boom');
  assert.throws(() => resolveRecordMatrix(matrixBomb), /tp-matrix-boom/);

  const pctBomb = throwingProp({}, 'pctW', 'tp-pct-boom');
  assert.throws(() => applyCssTransformPercent([1, 0, 0, 1, 0, 0], pctBomb, 100, 100), /tp-pct-boom/);

  const styleBomb = throwingProp({}, 'transform', 'tp-style-boom');
  assert.throws(() => readCssStyleTransform(styleBomb, null), /tp-style-boom/);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.throws(() => normalizeCssTransformMatrix(proxy), TypeError);
  assert.throws(() => readCssStyleTransform(proxy, null), TypeError);

  // Mutating a returned matrix must not poison memoized parses on later calls.
  const first = computeCssTransformMatrix('translateX(10px)');
  assert.deepEqual(first, [1, 0, 0, 1, 10, 0]);
  first[4] = 999;
  const listed = parseCssTransformList('translateX(10px)');
  listed.matrix[4] = 777;
  assert.deepEqual(computeCssTransformMatrix('translateX(10px)'), [1, 0, 0, 1, 10, 0]);
  assert.deepEqual(parseCssTransformList('translateX(10px)').matrix, [1, 0, 0, 1, 10, 0]);
});

function resolveRecordMatrix(rec) {
  return normalizeCssTransformMatrix(rec);
}

test('side-records validators fail closed with thrown errors and clean recursion state', () => {
  const widthBomb = throwingProp({ color: { r: 0, g: 0, b: 0, a: 1 } }, 'width', 'sr-width-boom');
  assert.throws(() => validateTextStrokeRecord(widthBomb, { strict: true }), /sr-width-boom/);
  assert.throws(() => validateTextStrokeRecord(widthBomb), /sr-width-boom/);

  const strictBomb = throwingProp({}, 'strict', 'sr-strict-boom');
  assert.throws(() => validateBoxExtrasRecord({ fontStyle: 'italic' }, strictBomb), /sr-strict-boom/);

  const protoBomb = new Proxy({}, { getPrototypeOf() { throw new Error('sr-proto-boom'); } });
  assert.throws(() => validateBoxExtrasRecord(protoBomb), /sr-proto-boom/);

  const itemBomb = [{ name: 'fade', duration: 1 }];
  Object.defineProperty(itemBomb, '0', { get() { throw new Error('sr-item-boom'); } });
  assert.throws(() => validateAnimationRecords(itemBomb), /sr-item-boom/);

  // Cycle ancestor cleanup via finally still works after a throwing nested track.
  const badTrack = { type: 'length', get unit() { throw new Error('sr-unit-boom'); } };
  assert.throws(() => validateGridStyleRecord({ templateColumns: [badTrack] }), /sr-unit-boom/);
  const goodTrack = { type: 'length', unit: 'px', value: 10 };
  assert.deepEqual(validateGridStyleRecord({ templateColumns: [goodTrack] }, { strict: true }), { ok: true, errors: [] });
});
