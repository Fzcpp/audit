import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceForCodePoint,
  codePointInIntervals,
} from '../../src/air-font/font-asset.mjs';

test('advanceForCodePoint memoizes repeated lookups per asset', () => {
  const asset = {
    codePoints: [0x20, 0x41, 0x42, 0x4e2d],
    advances: [4, 7, 8, 12],
  };
  assert.equal(advanceForCodePoint(asset, 0x41), 7);
  assert.equal(advanceForCodePoint(asset, 0x41), 7);
  assert.equal(advanceForCodePoint(asset, 0x20), 4);
  assert.equal(advanceForCodePoint(asset, 0x4e2d), 12);
  assert.equal(advanceForCodePoint(asset, 0x42), 8);
  assert.equal(advanceForCodePoint(asset, 0x41), 7);
  assert.equal(advanceForCodePoint(asset, 0x43), undefined);
  assert.equal(advanceForCodePoint(asset, 0x43), undefined);
});

test('advanceForCodePoint memo distinguishes cached zero and cached miss', () => {
  const asset = { codePoints: [0x20, 0x41], advances: [0, 5] };
  assert.equal(advanceForCodePoint(asset, 0x20), 0);
  assert.equal(advanceForCodePoint(asset, 0x20), 0);
  assert.equal(advanceForCodePoint(asset, 0x41), 5);
  assert.equal(advanceForCodePoint(asset, 0x42), undefined);
  assert.equal(advanceForCodePoint(asset, 0x42), undefined);
  assert.equal(advanceForCodePoint(asset, -1), undefined);
  assert.equal(advanceForCodePoint(asset, 0x110000), undefined);
});

test('advanceForCodePoint edge inputs bypass the memo safely', () => {
  const asset = { codePoints: [0x41], advances: [7] };
  assert.equal(advanceForCodePoint(null, 0x41), undefined);
  assert.equal(advanceForCodePoint(undefined, 0x41), undefined);
  assert.equal(advanceForCodePoint({}, 0x41), undefined);
  assert.equal(advanceForCodePoint({ codePoints: [], advances: [] }, 0x41), undefined);
  assert.equal(advanceForCodePoint('str', 0x41), undefined);
  assert.equal(advanceForCodePoint(asset, 65.5), undefined);
  assert.equal(advanceForCodePoint(asset, 'A'), undefined);
  assert.equal(advanceForCodePoint(asset, 0x41), 7);
});

test('advanceForCodePoint memo entries are isolated per asset object', () => {
  const a = { codePoints: [0x41], advances: [7] };
  const b = { codePoints: [0x41], advances: [9] };
  assert.equal(advanceForCodePoint(a, 0x41), 7);
  assert.equal(advanceForCodePoint(b, 0x41), 9);
  assert.equal(advanceForCodePoint(a, 0x41), 7);
  assert.equal(advanceForCodePoint(b, 0x41), 9);
});

test('advanceForCodePoint revalidates memo when asset tables change', () => {
  const asset = { codePoints: [0x41, 0x42], advances: [7, 8] };
  assert.equal(advanceForCodePoint(asset, 0x41), 7);
  asset.advances = [9, 8];
  assert.equal(advanceForCodePoint(asset, 0x41), 9);
  asset.codePoints = [0x41, 0x42, 0x43];
  asset.advances = [9, 8, 10];
  assert.equal(advanceForCodePoint(asset, 0x43), 10);
  assert.equal(advanceForCodePoint(asset, 0x41), 9);
  asset.codePoints.push(0x44);
  asset.advances.push(11);
  assert.equal(advanceForCodePoint(asset, 0x44), 11);
  assert.equal(advanceForCodePoint(asset, 0x43), 10);
});

test('advanceForCodePoint stays correct after exceeding memo capacity', () => {
  const codePoints = [];
  const advances = [];
  for (let i = 0; i < 5000; i += 1) {
    codePoints.push(0x20 + i);
    advances.push(i);
  }
  const asset = { codePoints, advances };
  for (let i = 0; i < 5000; i += 1) {
    assert.equal(advanceForCodePoint(asset, codePoints[i]), i);
  }
  for (let i = 0; i < 2000; i += 1) {
    assert.equal(advanceForCodePoint(asset, codePoints[i]), i);
  }
  assert.equal(advanceForCodePoint(asset, 0x20 + 5000), undefined);
  assert.equal(advanceForCodePoint(asset, 0x20 + 5000), undefined);
});

test('codePointInIntervals memoizes inclusive membership for object and tuple intervals', () => {
  const objIntervals = [{ start: 0x30, end: 0x39 }, { start: 0x41, end: 0x5a }];
  assert.equal(codePointInIntervals(objIntervals, 0x30), true);
  assert.equal(codePointInIntervals(objIntervals, 0x30), true);
  assert.equal(codePointInIntervals(objIntervals, 0x39), true);
  assert.equal(codePointInIntervals(objIntervals, 0x29), false);
  assert.equal(codePointInIntervals(objIntervals, 0x3a), false);
  assert.equal(codePointInIntervals(objIntervals, 0x3a), false);
  assert.equal(codePointInIntervals(objIntervals, 0x41), true);
  assert.equal(codePointInIntervals(objIntervals, 0x5a), true);
  assert.equal(codePointInIntervals(objIntervals, 0x7b), false);

  const tupleIntervals = [[0x41, 0x5a], [0x61, 0x7a]];
  assert.equal(codePointInIntervals(tupleIntervals, 0x41), true);
  assert.equal(codePointInIntervals(tupleIntervals, 0x41), true);
  assert.equal(codePointInIntervals(tupleIntervals, 0x40), false);
  assert.equal(codePointInIntervals(tupleIntervals, 0x40), false);
  assert.equal(codePointInIntervals(tupleIntervals, 0x7b), false);
  assert.equal(codePointInIntervals(tupleIntervals, 0x61), true);
});

test('codePointInIntervals edge inputs bypass the memo safely', () => {
  assert.equal(codePointInIntervals(null, 0x41), false);
  assert.equal(codePointInIntervals(undefined, 0x41), false);
  assert.equal(codePointInIntervals([], 0x41), false);
  assert.equal(codePointInIntervals([[0x41, 0x5a]], 0x41 + 0.5), false);
  assert.equal(codePointInIntervals([[0x41, 0x5a]], 'A'), false);
  assert.equal(codePointInIntervals([[0x41, 0x5a]], 0x41), true);
});

test('codePointInIntervals memo entries are isolated per intervals object', () => {
  const low = [[0x30, 0x39]];
  const high = [[0x41, 0x5a]];
  assert.equal(codePointInIntervals(low, 0x41), false);
  assert.equal(codePointInIntervals(high, 0x41), true);
  assert.equal(codePointInIntervals(low, 0x41), false);
  assert.equal(codePointInIntervals(high, 0x41), true);
});

test('codePointInIntervals revalidates memo when interval count changes', () => {
  const intervals = [[0x30, 0x39]];
  assert.equal(codePointInIntervals(intervals, 0x41), false);
  intervals.push([0x41, 0x5a]);
  assert.equal(codePointInIntervals(intervals, 0x41), true);
  assert.equal(codePointInIntervals(intervals, 0x41), true);
  intervals.pop();
  assert.equal(codePointInIntervals(intervals, 0x41), false);
  assert.equal(codePointInIntervals(intervals, 0x41), false);
});

test('codePointInIntervals stays correct after exceeding memo capacity', () => {
  const intervals = [];
  for (let i = 0; i < 5000; i += 1) {
    const start = 0x20 + i * 2;
    intervals.push([start, start]);
  }
  for (let i = 0; i < 5000; i += 1) {
    const start = 0x20 + i * 2;
    assert.equal(codePointInIntervals(intervals, start), true);
    assert.equal(codePointInIntervals(intervals, start + 1), false);
  }
  for (let i = 0; i < 2000; i += 1) {
    const start = 0x20 + i * 2;
    assert.equal(codePointInIntervals(intervals, start), true);
  }
});
