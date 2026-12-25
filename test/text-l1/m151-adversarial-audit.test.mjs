// M151 adversarial audit: throwing advance/kerning sources must degrade to
// advance-missing / kern 0 instead of escaping penRun; fillAdvances letterSpacing
// must never poison output with NaN; preloadCharAdvances must skip (not abort on)
// invalid entries; PenRunPlanner/measureSlotText must not diff a pen against
// itself when caller reuses one `out` buffer for both previous and next pens.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PenRunPlanner,
  measureSlotText,
  penRun,
} from '../../src/text-l1/pen-run.mjs';
import { AdvanceCache, readGlyphAdvanceFromSource } from '../../src/text-l1/advance-cache.mjs';

const advMap = new Map([[65, 10], [86, 11], [66, 10]]);
const base = {
  fontKeyId: 1,
  advancesRef: advMap,
  availWidth: 100,
  fixedWidth: true,
  intrinsicWidthIsolation: true,
  whiteSpace: 'nowrap',
};

test('M151: throwing getCharAdvance/resolveBaseAdvance/Map.get sources degrade to advance-missing tier 2 (never escape penRun)', () => {
  const throwingSources = [
    { getCharAdvance: () => { throw new Error('boom'); } },
    { resolveBaseAdvance: () => { throw new Error('boom'); } },
    { getCharAdvance: (fk, cp) => { if (cp === 86) throw new Error('boom'); return 10; } },
    new (class extends Map { get() { throw new Error('boom'); } })([[65, 10], [86, 11]]),
    Object.defineProperty({}, '65', { enumerable: true, get() { throw new Error('boom'); } }),
  ];
  for (const advancesRef of throwingSources) {
    const r = penRun({ ...base, advancesRef, text: 'AV' });
    assert.equal(r.tier, 2);
    assert.equal(r.fastPath, false);
    assert.equal(r.reason, 'advance-missing');
  }
  // AdvanceCache backed by a throwing table must also degrade, not escape.
  const cache = new AdvanceCache({ advanceTable: { getCharAdvance: () => { throw new Error('table boom'); } } });
  const rc = penRun({ ...base, advancesRef: cache, text: 'AV' });
  assert.equal(rc.tier, 2);
  assert.match(rc.reason, /advance-missing/);
  assert.equal(cache.resolveBaseAdvance(1, 65), undefined);
  // measuring through measureSlotText stays tier 2 / usedMeasureText false.
  const m = measureSlotText({ ...base, advancesRef: { getCharAdvance: () => { throw new Error('boom'); } } }, 'AV');
  assert.equal(m.tier, 2);
  assert.equal(m.usedMeasureText, false);
});

test('M151: throwing kerning resolver/table/fallback degrades to kern 0 with tier-1 geometry intact', () => {
  const expectZeroKern = (r) => {
    assert.equal(r.tier, 1);
    assert.deepEqual(Array.from(r.x), [0, r.widths[0]]);
  };
  expectZeroKern(penRun({
    ...base, text: 'AV',
    advancesRef: new AdvanceCache({ advanceTable: advMap, kerningResolver: () => { throw new Error('kern boom'); } }),
  }));
  expectZeroKern(penRun({
    ...base, text: 'AV',
    advancesRef: { getCharAdvance: () => 10, hasKerning: true, getKerning: () => { throw new Error('gk boom'); } },
  }));
  expectZeroKern(penRun({
    ...base, text: 'AV',
    kerningTable: new (class extends Map { forEach() { throw new Error('table boom'); } })([[65 * 0x110000 + 86, -2]]),
  }));
  expectZeroKern(penRun({
    ...base, text: 'AV',
    kerningResolver: (l, r) => { if (l === 65 && r === 86) throw new Error('kern boom'); return -2; },
  }));
  const cache = new AdvanceCache({ kerningResolver: () => { throw new Error('kern boom'); } });
  assert.equal(cache.getKerning(1, 65, 86), 0);
  assert.equal(cache.advance(65, 86), 0);
});

test('M151: fillAdvances ignores non-finite letterSpacing instead of writing NaN steps', () => {
  const cache = new AdvanceCache({ advanceTable: advMap });
  for (const ls of [NaN, Infinity, -Infinity, 'x', undefined, null]) {
    const out = new Float32Array(2).fill(7);
    assert.equal(cache.fillAdvances(1, 'AV', out, { letterSpacing: ls }), 2);
    assert.deepEqual(Array.from(out), [0, 0].map((_, i) => (i === 0 ? 10 : 11)), `letterSpacing=${String(ls)}`);
  }
  const out = new Float32Array(2);
  assert.equal(cache.fillAdvances(1, 'AV', out, { letterSpacing: 2.5 }), 2);
  assert.deepEqual(Array.from(out), [12.5, 13.5]);
});

test('M151: preloadCharAdvances skips invalid entries instead of aborting the batch', () => {
  const cache = new AdvanceCache();
  const count = cache.preloadCharAdvances(1, new Map([[65, NaN], [66, 5], [-1, 9], [67, Infinity]]));
  assert.equal(count, 1);
  assert.equal(cache.getCharAdvance(1, 66), 5);
  assert.equal(cache.getCharAdvance(1, 65), undefined);
  const count2 = cache.preloadCharAdvances(1, [[86, 11], [68, 'bad'], [69, 4]]);
  assert.equal(count2, 2);
  assert.equal(cache.getCharAdvance(1, 86), 11);
  assert.equal(cache.getCharAdvance(1, 69), 4);
});

test('M151: PenRunPlanner with a shared caller out buffer still reports translation deltas correctly', () => {
  const sharedOut = { codePoints: new Uint32Array(8), x: new Float32Array(8), widths: new Float32Array(8) };
  const planner = new PenRunPlanner({ ...base, out: sharedOut });
  const s1 = planner.plan({}, 'AV');
  assert.equal(s1.tier, 1);
  assert.deepEqual(Array.from(s1.pen.x), [0, 10]);
  const s2 = planner.plan({ x: 100 }, 'AV');
  assert.equal(s2.tier, 1);
  assert.ok(s2.delta, 'planner must still emit a delta with shared out');
  assert.equal(s2.delta.translationOnly, true);
  assert.equal(s2.delta.dx, 100);
  assert.deepEqual(Array.from(s2.delta.xDelta), [100, 100]);
  const s3 = planner.plan({}, 'AB');
  assert.equal(s3.delta.sameCodePoints, false, 'code point change must not be masked by buffer reuse');
});

test('M151: measureSlotText diffs against a snapshot when previousPen and the new pen share one out buffer', () => {
  const sharedOut = { codePoints: new Uint32Array(8), x: new Float32Array(8), widths: new Float32Array(8) };
  const slot = { ...base, out: sharedOut };
  const m1 = measureSlotText(slot, 'AV');
  assert.equal(m1.tier, 1);
  const m2 = measureSlotText(slot, 'AB', { previousPen: m1.pen });
  assert.ok(m2.delta);
  assert.equal(m2.delta.sameCodePoints, false);
  assert.equal(m2.delta.reason, 'glyph-fields-unchanged-only');
  const m1b = measureSlotText(slot, 'AV');
  const m3 = measureSlotText({ ...slot, x: 50 }, 'AV', { previousPen: m1b.pen });
  assert.equal(m3.delta.translationOnly, true);
  assert.equal(m3.delta.dx, 50);
});

// R1 residual containment (reviewer probes): the guard read itself,
// Map/object-backed tables, the snapshot overlap check, cross-field
// out-buffer aliasing and mid-batch iterator failures must all degrade
// instead of escaping.
test('M151 R1 P2-1: throwing hasKerning/getKerning getters degrade to no kern fallback (tier 1, kern 0)', () => {
  const expectZeroKern = (r) => {
    assert.equal(r.tier, 1);
    assert.deepEqual(Array.from(r.x), [0, r.widths[0]]);
  };
  const throwingHasKerning = { getCharAdvance: () => 10, getKerning: () => -2 };
  Object.defineProperty(throwingHasKerning, 'hasKerning', { get() { throw new Error('hasKerning boom'); } });
  expectZeroKern(penRun({ ...base, advancesRef: throwingHasKerning, text: 'AV' }));

  const throwingGetKerningProp = { getCharAdvance: () => 10, hasKerning: true };
  Object.defineProperty(throwingGetKerningProp, 'getKerning', { get() { throw new Error('getKerning boom'); } });
  expectZeroKern(penRun({ ...base, advancesRef: throwingGetKerningProp, text: 'AV' }));

  // An explicit kerningResolver still wins (guard skipped entirely).
  const r = penRun({ ...base, advancesRef: throwingHasKerning, text: 'AV', kerningResolver: () => -2 });
  assert.equal(r.tier, 1);
  assert.equal(r.x[1], 8);
});

test('M151 R1 P2-2: throwing Map/object advance tables degrade in readGlyphAdvanceFromSource and AdvanceCache public methods', () => {
  const throwingGetMap = new (class extends Map { get() { throw new Error('map get boom'); } })([[65, 10], [86, 11]]);
  const throwingHasMap = new (class extends Map { has() { throw new Error('map has boom'); } })([[65, 10], [86, 11]]);
  assert.equal(readGlyphAdvanceFromSource(throwingGetMap, 1, 65), undefined);
  assert.equal(readGlyphAdvanceFromSource(throwingHasMap, 1, 65), undefined);

  const throwingObject = Object.defineProperty({}, '65', { enumerable: true, get() { throw new Error('object getter boom'); } });
  assert.equal(readGlyphAdvanceFromSource(throwingObject, 1, 65), undefined);

  const nestedThrowing = new (class extends Map { get() { throw new Error('inner boom'); } })([[65, 10]]);
  assert.equal(readGlyphAdvanceFromSource(new Map([[1, nestedThrowing]]), 1, 65), undefined);

  const cache = new AdvanceCache({ advanceTable: throwingGetMap });
  assert.equal(cache.resolveBaseAdvance(1, 65), undefined);
  const out = new Float32Array(2).fill(7);
  assert.equal(cache.fillAdvances(1, 'AV', out), -1, 'fillAdvances must degrade to -1, not throw');

  // Through penRun the same tables still degrade to advance-missing tier 2.
  const r = penRun({ ...base, advancesRef: throwingGetMap, text: 'AV' });
  assert.equal(r.tier, 2);
  assert.equal(r.reason, 'advance-missing');
});

test('M151 R1 P2-3: cross-field out-buffer aliasing (previousPen.x over out.widths) still snapshots', () => {
  const backing = new ArrayBuffer(32);
  const prevX = new Float32Array(backing);
  prevX[0] = 0; prevX[1] = 10;
  const prevPen = {
    codePoints: new Uint32Array([65, 86]),
    x: prevX,
    widths: new Float32Array([10, 11]),
    advances: new Float32Array([10, 11]),
    count: 2, glyphCount: 2,
    fastPath: true, needsLayout: false, tier: 1, baseline: 0,
  };
  const out = { codePoints: new Uint32Array(8), x: new Float32Array(8), widths: new Float32Array(backing) };
  const m = measureSlotText({ ...base, out, x: 60 }, 'AV', { previousPen: prevPen });
  assert.equal(m.tier, 1);
  assert.ok(m.delta);
  assert.equal(m.delta.translationOnly, true);
  assert.equal(m.delta.dx, 60);
  assert.deepEqual(Array.from(m.delta.xDelta), [60, 60]);
});

test('M151 R1 P2-4: hostile previousPen getters must not abort measureSlotText (snapshot degrades to live pen)', () => {
  const sharedCP = new Uint32Array(8);
  const prevPen = {
    codePoints: sharedCP.subarray(0, 1),
    x: new Float32Array(8),
    count: 1, glyphCount: 1,
    fastPath: true, needsLayout: false, tier: 1, baseline: 0,
  };
  Object.defineProperty(prevPen, 'widths', { enumerable: true, get() { throw new Error('widths boom'); } });
  const out = { codePoints: sharedCP, x: new Float32Array(8), widths: new Float32Array(8) };
  const m = measureSlotText({ ...base, out }, 'AV', { previousPen: prevPen });
  assert.equal(m.tier, 1);
  assert.equal(m.usedMeasureText, false);
});

test('M151 R1 P2-5: preloadCharAdvances keeps entries loaded before a throwing iterator and skips unconvertible values', () => {
  class ThrowingIteratorMap extends Map {
    *[Symbol.iterator]() {
      yield [65, 10];
      throw new Error('iterator boom');
    }
  }
  const cache = new AdvanceCache();
  assert.equal(cache.preloadCharAdvances(1, new ThrowingIteratorMap([[65, 10]])), 1);
  assert.equal(cache.getCharAdvance(1, 65), 10);

  function* throwingGen() {
    yield [86, 11];
    throw new Error('generator boom');
  }
  assert.equal(cache.preloadCharAdvances(1, throwingGen()), 1);
  assert.equal(cache.getCharAdvance(1, 86), 11);

  assert.equal(cache.preloadCharAdvances(1, new Map([[67, Symbol('x')], [68, 4]])), 1);
  assert.equal(cache.getCharAdvance(1, 68), 4);
  assert.equal(cache.preloadCharAdvances(1, 42), 0);
});

// Characterization guards (already correct; pin them against regression):
test('M151 guards: empty/null text, lone surrogates and non-whitelist runs stay tier 2; repeated interleaved fonts stay deterministic', () => {
  for (const text of ['', null, undefined]) {
    const r = penRun({ ...base, text });
    assert.equal(r.count, 0);
    assert.equal(r.width, 0);
  }
  const lone = penRun({
    ...base, text: 'A\uD83DV',
    advancesRef: new Map([[65, 10], [0xD83D, 9], [86, 11]]),
  });
  assert.equal(lone.tier, 2);
  assert.deepEqual(Array.from(lone.codePoints), [65, 0xD83D, 86]);

  const faceAdv = (fk, cp) => (fk === 1 ? (cp === 65 ? 10 : 8) : (cp === 65 ? 20 : 16));
  const shared = new AdvanceCache({ advanceResolver: faceAdv, advanceResolverArg: 'fontKeyId_cp' });
  const widths = [];
  for (const fk of [1, 2, 1, 2, 1]) {
    widths.push(penRun({ ...base, fontKeyId: fk, advancesRef: shared, text: 'AV' }).width);
  }
  assert.deepEqual(widths, [18, 36, 18, 36, 18]);
});
