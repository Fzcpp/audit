// M1150: pen-run public-contract invariants for hostile glyph counts and
// detached buffers. Before this hardening:
//  - diffPenPositions trusted pen.count verbatim: count=1e9 silently
//    compared undefined slots as "unchanged" (position-unchanged with a
//    1e9-entry xDelta), count=2.5 compared a fractional bound, count=-1 and
//    count=2n fell through to missing-pen for otherwise valid identical
//    pens, and a negative tolerance inverted "changed" into
//    translation-only.
//  - penRun reused caller `out` typed views over a detached ArrayBuffer
//    (length collapses to 0 in current engines, or empty views when a view
//    is created over an already-detached buffer), so the length check must
//    hold and fresh buffers must be used.
// After: counts are sanitized to backing codePoints length unless they are
// a non-negative safe integer within bounds; tolerance clamps to >= 0;
// detached-buffer views are rejected in favour of fresh buffers. Valid
// counts and valid out reuse (existing tests) are unaffected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { penRun, diffPenPositions, measureSlotText } from '../../src/text-l1/pen-run.mjs';

const MAP = () => new Map([[97, 10], [98, 10]]);
const mk = (count) => ({
  codePoints: new Uint32Array([97, 98]),
  x: new Float32Array([0, 10]),
  widths: new Float32Array([10, 10]),
  count,
  baseline: 0,
  fastPath: true,
  needsLayout: false,
});

test('M1150: hostile counts collapse to backing length instead of lying or missing', () => {
  for (const bad of [1e9, -1, NaN, Infinity, 2.5, 2n, '2', null]) {
    const d = diffPenPositions(mk(bad), mk(bad));
    assert.equal(d.reason, 'position-unchanged', `count=${String(bad)}: identical backing pens compare unchanged`);
    assert.equal(d.sameGlyphCount, true);
    assert.equal(d.xDelta.length, 2, `count=${String(bad)}: xDelta sized to backing, not hostile count`);
  }
  // A count larger than the backing array must not fabricate 1e9 entries.
  const big = diffPenPositions(mk(1e9), mk(1e9));
  assert.equal(big.glyphCount, 0);
  assert.equal(big.xDelta.length, 2);
  // A count smaller than backing (but valid) still bounds the comparison:
  const one = diffPenPositions(mk(1), mk(2));
  assert.equal(one.sameGlyphCount, false, 'valid differing counts still mean topology change');
  assert.equal(one.reason, 'topology-changed');
});

test('M1150 R1 P2-1: generation-changed path sanitizes hostile counts too', () => {
  const prev = { ...mk(1e9), epoch: 1 };
  const next = { ...mk(2), epoch: 2 };
  const d = diffPenPositions(prev, next);
  assert.equal(d.reason, 'generation-changed');
  assert.equal(d.end, 2, 'hostile count=1e9 must collapse to backing length on the generation-changed path');
  assert.equal(d.glyphEnd, 2);
  assert.equal(d.glyphCount, 2);
  for (const bad of [-1, 2.5, 2n]) {
    const g = diffPenPositions({ ...mk(bad), epoch: 1 }, { ...mk(2), epoch: 2 });
    assert.equal(g.reason, 'generation-changed', `count=${String(bad)}`);
    assert.equal(g.end, 2, `count=${String(bad)}: generation-changed end collapses to backing length`);
    assert.equal(g.glyphEnd, 2);
    assert.equal(g.glyphCount, 2);
  }
  // A valid in-range count on a generation-changed pair is preserved.
  const one = diffPenPositions({ ...mk(1), epoch: 1 }, { ...mk(2), epoch: 2 });
  assert.equal(one.reason, 'generation-changed');
  assert.equal(one.end, 1, 'valid count stays authoritative on the generation-changed path');
  assert.equal(one.glyphEnd, 1);
  assert.equal(one.glyphCount, 1);
});

test('M1150 R1 P2-2: shorter previous pen never yields NaN xDelta', () => {
  const prevShort = { ...mk(1), codePoints: new Uint32Array([97]), x: new Float32Array([0]), widths: new Float32Array([10]) };
  const nextLong = { ...mk(2), x: new Float32Array([5, 15]) };
  const d = diffPenPositions(prevShort, nextLong);
  assert.equal(d.sameTopology, false);
  assert.equal(d.reason, 'topology-changed');
  assert.equal(d.xDelta.length, 2);
  assert.ok(!Array.from(d.xDelta).some((v) => Number.isNaN(v)), `xDelta must not contain NaN, got ${Array.from(d.xDelta).join(',')}`);
  assert.equal(d.xDelta[0], 5, 'overlapping position keeps its real delta');
  assert.equal(d.xDelta[1], 0, 'position without a previous counterpart stays 0 instead of NaN');
  assert.deepEqual(d.ranges, [[0, 1]]);
});

test('M1150: negative tolerance cannot invert the changed comparison', () => {
  const moved = { ...mk(2), x: new Float32Array([5, 15]) };
  const neg = diffPenPositions(mk(2), moved, { tolerance: -1 });
  assert.equal(neg.xChanged, true, 'negative tolerance clamps to 0: a real +5 move is a change');
  assert.equal(neg.reason, 'translation-only');
  const nan = diffPenPositions(mk(2), moved, { tolerance: NaN });
  assert.equal(nan.reason, 'translation-only', 'NaN tolerance already fell back to 0');
});

test('M1150: detached-buffer out views are rejected, glyphs are not dropped', () => {
  const ab = new ArrayBuffer(32);
  const codePoints = new Uint32Array(ab);
  const x = new Float32Array(ab);
  const widths = new Float32Array(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.equal(codePoints.length, 0, 'detached views report zero length in current engines (hence < count)');
  const r = penRun({ text: 'ab', advancesRef: MAP(), out: { codePoints, x, widths } });
  assert.deepEqual(Array.from(r.codePoints), [97, 98], 'glyph code points land in live buffers');
  assert.deepEqual(Array.from(r.widths), [10, 10]);
  assert.equal(r.count, 2);
  assert.equal(r.firstLineWidth, 20);
  // measureSlotText inherits the same protection through penRunCore.
  const measured = measureSlotText({
    advancesRef: MAP(), availWidth: 100, fixedWidth: true, intrinsicWidthIsolation: true,
    out: { codePoints, x, widths },
  }, 'ab');
  assert.deepEqual(Array.from(measured.pen.codePoints), [97, 98]);
  assert.equal(measured.pen.firstLineWidth, 20);
});

test('M1150: valid out reuse and valid counts are unchanged', () => {
  const backing = { codePoints: new Uint32Array(16), x: new Float32Array(16), widths: new Float32Array(16) };
  const r = penRun({ text: 'ab', advancesRef: MAP(), out: backing });
  assert.equal(r.codePoints.buffer, backing.codePoints.buffer, 'live out buffers still reused');
  assert.equal(r.codePoints.length, 2);
  const same = diffPenPositions(mk(2), mk(2));
  assert.equal(same.reason, 'position-unchanged');
  assert.equal(same.canPatch, true);
  const moved = diffPenPositions(mk(2), { ...mk(2), x: new Float32Array([3, 13]) });
  assert.deepEqual(moved.ranges, [[0, 2]]);
  assert.equal(moved.dx, 3);
});
