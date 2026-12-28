import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIRTY,
  DIRTY_MASK,
  mergeDirtyMask,
} from '../../src/air-contracts/vnode-contract.mjs';

test('DIRTY_MASK is exactly the OR of all eight frozen DIRTY bits', () => {
  assert.equal(Object.isFrozen(DIRTY), true);
  assert.equal(Object.isFrozen(DIRTY_MASK), true);
  assert.deepEqual(
    Object.values(DIRTY).sort((a, b) => a - b),
    [1, 2, 4, 8, 16, 32, 64, 128],
  );
  let union = 0;
  for (const bit of Object.values(DIRTY)) union |= bit;
  assert.equal(DIRTY_MASK, union);
  assert.equal(DIRTY_MASK, 255);
  // Exports are frozen: mutation must not desync the mask from the bits.
  assert.throws(() => { DIRTY.TEXT = 999; }, TypeError);
  assert.equal(DIRTY.TEXT, 1);
  assert.equal(mergeDirtyMask(DIRTY.TEXT, 0), DIRTY.TEXT);
});

test('mergeDirtyMask ORs known bits and clips unknown bits above DIRTY_MASK', () => {
  assert.equal(mergeDirtyMask(0, 0), 0);
  assert.equal(mergeDirtyMask(DIRTY.TEXT, DIRTY.STYLE), DIRTY.TEXT | DIRTY.STYLE);
  assert.equal(mergeDirtyMask(DIRTY_MASK, 0), DIRTY_MASK);
  assert.equal(mergeDirtyMask(DIRTY_MASK, DIRTY_MASK), DIRTY_MASK);
  // Pre-existing contract (contracts.test.mjs): unknown high bits are clipped, not rejected.
  assert.equal(mergeDirtyMask(0x10000, DIRTY.ATTR), DIRTY.ATTR);
  assert.equal(mergeDirtyMask(0xff00, 0), 0);
  assert.equal(mergeDirtyMask(0x1ff, 0), DIRTY_MASK);
  // Merging is commutative and does not mutate its operands' meaning on repeat.
  assert.equal(mergeDirtyMask(DIRTY.CLASS, DIRTY.REMOVE), mergeDirtyMask(DIRTY.REMOVE, DIRTY.CLASS));
  assert.equal(mergeDirtyMask(DIRTY.CLASS, DIRTY.REMOVE), DIRTY.CLASS | DIRTY.REMOVE);
});

test('mergeDirtyMask rejects non-finite, non-number, negative and non-integer operands', () => {
  // Non-finite / non-number: previously `| 0` silently coerced these
  // (NaN/Infinity -> 0, '2' -> 2, true -> 1, {} -> 0), hiding caller bugs.
  for (const bad of [NaN, Infinity, -Infinity, undefined, null, '1', '255', true, false, {}, [], 1n]) {
    assert.throws(() => mergeDirtyMask(bad, DIRTY.TEXT), TypeError, `a=${String(bad)}`);
    assert.throws(() => mergeDirtyMask(DIRTY.TEXT, bad), TypeError, `b=${String(bad)}`);
  }
  // Negative / fractional: previously `| 0` turned -1 into every dirty bit
  // (255) and truncated 1.9 to 1, silently fabricating invalidations.
  for (const bad of [-1, -8, -0.5, 0.5, 1.9, 2.5]) {
    assert.throws(() => mergeDirtyMask(bad, 0), RangeError, `a=${bad}`);
    assert.throws(() => mergeDirtyMask(0, bad), RangeError, `b=${bad}`);
  }
  // A rejected merge must not be mistaken for a valid empty/full mask.
  assert.throws(() => mergeDirtyMask(-1, DIRTY.TEXT), RangeError);
  assert.throws(() => mergeDirtyMask(DIRTY.TEXT, NaN), TypeError);
});

test('mergeDirtyMask clips values at or above 2**32 by their low DIRTY_MASK bits', () => {
  // Clipping is defined as keeping the low DIRTY_MASK bits, so a huge
  // validated integer contributes exactly its low 8 bits (2**32 -> 0,
  // 2**32 + STYLE -> STYLE) instead of throwing or corrupting the merge.
  assert.equal(mergeDirtyMask(2 ** 32, 0), 0);
  assert.equal(mergeDirtyMask(2 ** 32 + DIRTY.STYLE, 0), DIRTY.STYLE);
  assert.equal(mergeDirtyMask(2 ** 32 + 1, 0), DIRTY.TEXT);
  assert.equal(mergeDirtyMask(0, 2 ** 33 + 0xff00), 0);
  assert.equal(mergeDirtyMask(Number.MAX_SAFE_INTEGER, 0), DIRTY_MASK);
  // Values below 2**32 still clip by DIRTY_MASK as before.
  assert.equal(mergeDirtyMask(0x100, DIRTY.ATTR), DIRTY.ATTR);
});

test('mergeDirtyMask canonicalizes -0 to +0', () => {
  const merged = mergeDirtyMask(-0, -0);
  assert.equal(merged, 0);
  assert.equal(Object.is(merged, -0), false);
  assert.equal(mergeDirtyMask(-0, DIRTY.TEXT), DIRTY.TEXT);
});
