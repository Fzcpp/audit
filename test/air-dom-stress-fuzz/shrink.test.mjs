import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shrinkFailingSequence } from '../../tools/air-dom-stress-fuzz/compare.mjs';

function markerSequence() {
  const steps = [{ op: 'marker', tag: 'X' }];
  for (let i = 1; i <= 50; i += 1) steps.push({ op: 'noop', tag: `f${i}` });
  steps.push({ op: 'marker', tag: 'Y' });
  return steps;
}

const bothMarkers = (sub) => sub.some((s) => s.tag === 'X') && sub.some((s) => s.tag === 'Y');

test('shrink: X + 50 filler + Y -> minimized length 2 containing exactly X and Y within maxEvals', () => {
  const steps = markerSequence();
  const r = shrinkFailingSequence(steps, bothMarkers, { maxEvals: 30 });
  assert.equal(r.minimizedSteps.length, 2);
  assert.deepEqual(r.minimizedSteps.map((s) => s.tag).sort(), ['X', 'Y']);
  assert.equal(bothMarkers(r.minimizedSteps), true);
  assert.ok(r.evalsUsed <= 30);
  assert.equal(r.verified, true);
  assert.ok(r.minimizedSteps.length <= steps.length);
});

test('shrink: tight budget still returns a verified reproducing subsequence', () => {
  const steps = markerSequence();
  for (const maxEvals of [1, 2, 3, 5, 8]) {
    const r = shrinkFailingSequence(steps, bothMarkers, { maxEvals });
    assert.ok(r.evalsUsed <= maxEvals, `evals ${r.evalsUsed} <= ${maxEvals}`);
    assert.equal(bothMarkers(r.minimizedSteps), true, `budget ${maxEvals} must still reproduce`);
    assert.ok(r.minimizedSteps.length <= steps.length);
  }
});

test('shrink: predicate false on full sequence returns unchanged and not verified', () => {
  const steps = markerSequence();
  const r = shrinkFailingSequence(steps, () => false, { maxEvals: 10 });
  assert.equal(r.minimizedSteps.length, steps.length);
  assert.equal(r.verified, false);
  assert.equal(r.evalsUsed, 1);
});

test('shrink: empty input handled', () => {
  const r = shrinkFailingSequence([], bothMarkers, { maxEvals: 5 });
  assert.deepEqual(r.minimizedSteps, []);
  assert.equal(r.evalsUsed, 0);
  assert.equal(r.verified, false);
});

test('shrink: predicate exception treated as non-reproducing (no throw)', () => {
  const steps = markerSequence();
  let calls = 0;
  const r = shrinkFailingSequence(steps, () => { calls += 1; throw new Error('boom'); }, { maxEvals: 5 });
  assert.equal(r.verified, false);
  assert.equal(calls, 1);
  assert.equal(r.minimizedSteps.length, steps.length);
});

test('shrink: deterministic across repeated runs', () => {
  const a = shrinkFailingSequence(markerSequence(), bothMarkers, { maxEvals: 30 });
  const b = shrinkFailingSequence(markerSequence(), bothMarkers, { maxEvals: 30 });
  assert.deepEqual(a.minimizedSteps, b.minimizedSteps);
  assert.equal(a.evalsUsed, b.evalsUsed);
});

test('shrink: single required marker reduces to length 1', () => {
  const steps = [];
  for (let i = 0; i < 32; i += 1) steps.push({ op: 'noop', tag: `f${i}` });
  steps[17] = { op: 'marker', tag: 'ONLY' };
  const r = shrinkFailingSequence(steps, (sub) => sub.some((s) => s.tag === 'ONLY'), { maxEvals: 30 });
  assert.equal(r.minimizedSteps.length, 1);
  assert.equal(r.minimizedSteps[0].tag, 'ONLY');
  assert.ok(r.evalsUsed <= 30);
});
