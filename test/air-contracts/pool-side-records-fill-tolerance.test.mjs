// M1095 pool regression: textFillColor object-form channel tolerance and
// animation iterationCount keyword case must match their sibling contracts.
//
// 1) textStroke.color (validateTextStrokeInner) tolerates a missing channel
//    in non-strict mode (element-color fallback) and requires all channels
//    only in strict mode; the textFillColor object form — accepted "for
//    symmetry with textStroke" per its own M752 comment — instead rejected
//    any missing channel in both modes, while its array form accepts the
//    3-channel [r,g,b] shape (alpha defaults) in both modes. The object
//    form now mirrors the sibling: missing channels tolerated non-strict,
//    required in strict; present channels must still be finite 0..1.
//
// 2) direction/fillMode/playState/timingFunction all accept case-insensitive
//    keywords (the retired JS value parser parsed them case-insensitively), but
//    iterationCount compared === 'infinite', rejecting 'Infinite'. The
//    keyword is now matched case-insensitively like its siblings; padded
//    forms (' infinite ') stay rejected, matching the producer token shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateAnimationRecord,
  validateBoxExtrasRecord,
  validateTextStrokeRecord,
} from '../../src/air-contracts/side-records.mjs';

test('M1095 textFillColor object form tolerates missing channels non-strict (mirrors textStroke.color)', () => {
  assert.equal(validateBoxExtrasRecord({ textFillColor: { r: 1, g: 0, b: 0 } }).ok, true, 'missing alpha defaults like the array form');
  assert.equal(validateBoxExtrasRecord({ textFillColor: { r: 1 } }).ok, true, 'missing rgb channels fall back like textStroke.color');
  assert.equal(validateTextStrokeRecord({ width: 1, color: { r: 1 } }).ok, true, 'sibling contract baseline');
});

test('M1095 textFillColor object form requires all channels in strict mode', () => {
  assert.equal(validateBoxExtrasRecord({ textFillColor: { r: 1, g: 0, b: 0 } }, { strict: true }).ok, false);
  assert.equal(validateBoxExtrasRecord({ textFillColor: { r: 1, g: 0, b: 0, a: 1 } }, { strict: true }).ok, true);
});

test('M1095 textFillColor present-but-invalid channels still fail in both modes', () => {
  for (const bad of [
    { textFillColor: { r: 2, g: 0, b: 0, a: 1 } },
    { textFillColor: { r: 1, g: 0, b: 0, a: NaN } },
    { textFillColor: { r: '1', g: 0, b: 0, a: 1 } },
  ]) {
    assert.equal(validateBoxExtrasRecord(bad).ok, false, JSON.stringify(bad));
    assert.equal(validateBoxExtrasRecord(bad, { strict: true }).ok, false, 'strict too');
  }
});

test('M1095 iterationCount infinite keyword is case-insensitive like sibling enums', () => {
  for (const good of ['infinite', 'Infinite', 'INFINITE', 'InFiNiTe']) {
    assert.equal(validateAnimationRecord({ iterationCount: good }).ok, true, `iterationCount=${good}`);
  }
  for (const bad of ['infinitee', ' infinite ', 'infinite ', 0, -1, NaN, Infinity]) {
    assert.equal(validateAnimationRecord({ iterationCount: bad }).ok, false, `iterationCount=${String(bad)}`);
  }
});
