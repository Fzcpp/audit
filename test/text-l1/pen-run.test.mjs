import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PenRunPlanner,
  codePointsOf,
  computePenDelta,
  countCodePoints,
  diffPenPositions,
  iterateCodePoints,
  measureSlotText,
  penRun,
} from '../../src/text-l1/pen-run.mjs';
import { AdvanceCache, kerningPairKey } from '../../src/text-l1/advance-cache.mjs';
import { FontGenerationController } from '../../src/text-l1/font-generation.mjs';

function digitTable() {
  const widths = { '0': 10, '1': 10, '2': 10, '3': 10, '4': 10, '5': 10, '6': 10, '7': 10, '8': 10, '9': 10, ':': 5, '.': 5, '/': 6, '%': 12, '-': 6, ' ': 4 };
  const byCp = new Map();
  for (const [ch, w] of Object.entries(widths)) byCp.set(ch.codePointAt(0), w);
  return byCp;
}

test('ASCII digit string 2:57 computes exact pen positions and width with zero measureText and zero prefix slicing', () => {
  let measureTextCalls = 0;
  const measureTextSpy = (str) => {
    measureTextCalls += 1;
    return { width: str.length * 10 };
  };
  const providerInputs = [];
  const advanceProvider = (fontKeyId, codePoint) => {
    providerInputs.push([fontKeyId, codePoint]);
    return digitTable().get(codePoint);
  };

  const result = measureSlotText({
    fontKeyId: 9,
    advancesRef: advanceProvider,
    advanceResolverArg: 'fontKeyId_cp',
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    availWidth: 100,
    letterSpacing: 0,
    whiteSpace: 'nowrap',
    textAlign: 'left',
    lineHeight: 20,
    baselineY: 16,
  }, '2:57', { measureText: measureTextSpy });

  assert.equal(result.tier, 1);
  assert.equal(result.usedMeasureText, false);
  assert.equal(result.reason, 'ok');
  assert.equal(result.needsLayout, false);
  assert.equal(measureTextCalls, 0, 'measureText never called');
  for (const [, codePoint] of providerInputs) {
    assert.equal(typeof codePoint, 'number');
    assert.ok(codePoint >= 32 && codePoint < 128, 'provider receives single codePoint integers, never multi-char prefix slices');
  }

  assert.ok(result.pen.codePoints instanceof Uint32Array);
  assert.ok(result.pen.x instanceof Float32Array);
  assert.ok(result.pen.widths instanceof Float32Array);
  assert.deepEqual(Array.from(result.pen.codePoints), [50, 58, 53, 55]);
  assert.deepEqual(Array.from(result.pen.widths), [10, 5, 10, 10]);
  assert.deepEqual(Array.from(result.pen.x), [0, 10, 15, 25]);
  assert.equal(result.width, 35);
  assert.equal(result.pen.firstLineWidth, 35);
  assert.equal(result.pen.naturalWidth, 35);
  assert.equal(result.pen.lineCount, 1);
  assert.equal(result.pen.totalHeight, 20);
  assert.equal(result.pen.baseline, 16);

  const cache = new AdvanceCache({ advanceTable: digitTable() });
  const viaCache = penRun({
    text: '2:57',
    fontKeyId: 3,
    advancesRef: cache,
    availWidth: 80,
    whiteSpace: 'nowrap',
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    letterSpacing: 0,
  });
  assert.equal(viaCache.fastPath, true);
  assert.equal(viaCache.needsLayout, false);
  assert.equal(viaCache.naturalWidth, 35);
  assert.deepEqual(Array.from(viaCache.x), [0, 10, 15, 25]);
  assert.equal(cache.stats.misses >= 4, true, 'first lookup populates char cache from advanceTable');
  const missesAfter = cache.stats.misses;
  penRun({ text: '2:57', fontKeyId: 3, advancesRef: cache, availWidth: 80, whiteSpace: 'nowrap', fixedWidth: true });
  assert.equal(cache.stats.misses, missesAfter, 'second lookup hits char cache with zero new misses');
});

test('fixedWidth center and right alignment offsets use exact f32 math, including fractional advances and letterSpacing', () => {
  const advMap = { a: 10.3, b: 7.7, c: 5.25 };
  const advancesRef = new Map(Object.entries(advMap).map(([k, v]) => [k, v]));
  const text = 'abc';

  const w0 = Math.fround(Math.fround(10.3) + 1.5);
  const w1 = Math.fround(Math.fround(7.7) + 1.5);
  const w2 = Math.fround(Math.fround(5.25) + 1.5);
  const lw = Math.fround(Math.fround(w0 + w1) + w2);

  const center = penRun({
    text,
    fontKeyId: 1,
    advancesRef,
    letterSpacing: 1.5,
    availWidth: 120,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    textAlign: 'center',
    lineHeight: 18,
    baselineY: 14,
  });
  assert.equal(center.fastPath, true);
  assert.equal(center.needsLayout, false);
  const centerOffset = Math.fround(Math.fround(120 - lw) * 0.5);
  assert.deepEqual(Array.from(center.x), [
    Math.fround(centerOffset),
    Math.fround(centerOffset + w0),
    Math.fround(centerOffset + Math.fround(w0 + w1)),
  ]);
  assert.equal(center.firstLineWidth, lw);
  assert.deepEqual(Array.from(center.widths), [w0, w1, w2]);

  const right = measureSlotText({
    fontKeyId: 1,
    advancesRef,
    letterSpacing: 1.5,
    availWidth: 120,
    fixedWidth: 120,
    intrinsicWidthIsolation: true,
    textAlign: 'right',
    lineHeight: 18,
  }, text);
  assert.equal(right.tier, 1);
  const rightOffset = Math.fround(120 - lw);
  assert.deepEqual(Array.from(right.pen.x), [
    Math.fround(rightOffset),
    Math.fround(rightOffset + w0),
    Math.fround(rightOffset + Math.fround(w0 + w1)),
  ]);

  const boxXOffset = penRun({
    text: 'ab',
    fontKeyId: 1,
    advancesRef,
    availWidth: 50,
    fixedWidth: true,
    textAlign: 'right',
    x: 200,
  });
  const wA = Math.fround(10.3);
  const wB = Math.fround(7.7);
  const lineAB = Math.fround(wA + wB);
  const ox = Math.fround(200 + Math.fround(50 - lineAB));
  assert.deepEqual(Array.from(boxXOffset.x), [ox, Math.fround(ox + wA)]);
  assert.equal(boxXOffset.originX, ox);

  for (const align of ['left', 'center', 'right']) {
    const r = penRun({ text: 'ab', fontKeyId: 1, advancesRef, letterSpacing: 2, availWidth: 100, fixedWidth: true, textAlign: align });
    const expectedW = Math.fround(Math.fround(10.3 + 2) + Math.fround(7.7 + 2));
    assert.equal(r.firstLineWidth, expectedW);
  }
});

test('letterSpacing is added per character by pen planner without double counting and x advances sum consistently', () => {
  const advancesRef = new Map([[48, 8], [49, 8], [50, 8]]);
  const r = penRun({ text: '012', fontKeyId: 1, advancesRef, letterSpacing: 3, availWidth: 100, fixedWidth: true });
  assert.deepEqual(Array.from(r.widths), [11, 11, 11]);
  assert.deepEqual(Array.from(r.x), [0, 11, 22]);
  assert.equal(r.firstLineWidth, 33);
  assert.equal(r.naturalWidth, 33);

  const alreadyIncluded = penRun({
    text: '012',
    fontKeyId: 1,
    advancesRef: new Map([[48, 11], [49, 11], [50, 11]]),
    letterSpacing: 3,
    advancesIncludeLetterSpacing: true,
    availWidth: 100,
  });
  assert.equal(alreadyIncluded.firstLineWidth, 33, 'advancesIncludeLetterSpacing flag avoids double adding spacing');
});

test('overflow availWidth wrap or intrinsicWidthIsolation=false sets needsLayout true and measureSlotText tier 2', () => {
  const slot = {
    fontKeyId: 1,
    advancesRef: digitTable(),
    availWidth: 32,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'normal',
    lineHeight: 20,
    baselineY: 15,
  };
  const wraps = measureSlotText(slot, '22222');
  assert.equal(wraps.tier, 2);
  assert.equal(wraps.needsLayout, true);
  assert.equal(wraps.pen.needsLayout, true);
  assert.ok(wraps.pen.lineCount > 1, 'text wrapped to multiple lines');
  assert.equal(wraps.pen.firstLineWidth, 30);
  assert.equal(wraps.pen.totalHeight, wraps.pen.lineCount * 20);
  assert.equal(wraps.pen.baseline, 15);
  assert.equal(wraps.pen.lineBaselines[1], 35);

  const noIsolation = measureSlotText({
    ...slot,
    availWidth: 200,
    intrinsicWidthIsolation: false,
  }, '2:57');
  assert.equal(noIsolation.tier, 2);
  assert.equal(noIsolation.needsLayout, true);
  assert.equal(noIsolation.pen.needsLayout, true);
  assert.equal(noIsolation.reason, 'intrinsic-width-not-isolated');

  const nowrapNoIsolation = measureSlotText({
    fontKeyId: 1,
    advancesRef: digitTable(),
    availWidth: 30,
    whiteSpace: 'nowrap',
    lineHeight: 20,
  }, '2222');
  assert.equal(nowrapNoIsolation.tier, 2);
  assert.equal(nowrapNoIsolation.needsLayout, true);

  const nowrapIsolated = measureSlotText({
    ...slot,
    whiteSpace: 'nowrap',
    availWidth: 30,
    intrinsicWidthIsolation: true,
  }, '2222');
  assert.equal(nowrapIsolated.pen.lineCount, 1, 'nowrap does not wrap even when natural width exceeds availWidth');
  assert.equal(nowrapIsolated.pen.naturalWidth, 40);
  assert.equal(nowrapIsolated.tier, 1, 'isolated fixed-width nowrap slot overflow is clipped inside slot, no layout change');
});

test('CJK mixed width text uses single-code-unit advances and supports fast path L1 inside fixed slot', () => {
  const advancesRef = new Map([
    [0x5723, 16], // 圣
    [0x6c34, 16], // 水
    [48, 9],      // 0
    [50, 9],      // 2
    [58, 4],      // :
    [65292, 16],  // ，
  ]);
  const result = measureSlotText({
    fontKeyId: 'cjk-ui',
    advancesRef,
    availWidth: 120,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
    letterSpacing: 0,
    textAlign: 'center',
    lineHeight: 22,
    baselineY: 17,
  }, '圣水:20');
  assert.equal(result.tier, 1);
  assert.equal(result.pen.fastPath, true);
  assert.deepEqual(Array.from(result.pen.codePoints), [0x5723, 0x6c34, 58, 50, 48]);
  assert.deepEqual(Array.from(result.pen.widths), [16, 16, 4, 9, 9]);
  assert.equal(result.width, 54);
  const offset = Math.fround((120 - 54) * 0.5);
  assert.deepEqual(Array.from(result.pen.x), [33, 49, 65, 69, 78].map((v, i) => Math.fround([0, 16, 32, 36, 45][i] + offset)));
  assert.equal(offset, 33);

  const cjkPunct = penRun({ text: '圣水，', fontKeyId: 'cjk-ui', advancesRef, availWidth: 100, fixedWidth: true });
  assert.equal(cjkPunct.fastPath, true);
  assert.equal(cjkPunct.firstLineWidth, 48);
});

test('emoji, surrogate pairs, ZWJ sequences, combining marks and RTL route to fastPath:false / tier 2 with correct codePoint traversal', () => {
  const advancesRef = (fontKeyId, cp) => (cp > 0xffff ? 20 : cp === 97 || cp === 98 ? 8 : 10);
  const text = 'a\u{1F600}b';
  assert.equal(text.length, 4, 'UTF-16 length is 4 code units');
  assert.equal(countCodePoints(text), 3);
  assert.deepEqual(Array.from(codePointsOf(text)), [97, 0x1f600, 98]);

  const visited = [];
  const n = iterateCodePoints(text, (cp, index, ch) => {
    visited.push([cp, index, ch]);
  });
  assert.equal(n, 3);
  assert.deepEqual(visited, [
    [97, 0, 'a'],
    [0x1f600, 1, '\u{1F600}'],
    [98, 2, 'b'],
  ]);

  const emojiResult = measureSlotText({
    fontKeyId: 1,
    advancesRef,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  }, text);
  assert.equal(emojiResult.pen.fastPath, false);
  assert.equal(emojiResult.tier, 2);
  assert.equal(emojiResult.pen.codePoints.length, 3, 'codePoints array has exact code-point count, not UTF-16 unit count');
  assert.deepEqual(Array.from(emojiResult.pen.codePoints), [97, 0x1f600, 98]);
  assert.equal(emojiResult.pen.codePoints.length, emojiResult.pen.x.length);
  assert.equal(emojiResult.pen.x.length, emojiResult.pen.widths.length);

  for (const complex of [
    '\u{1F468}\u{200D}\u{1F469}',
    '\u{1F1E8}\u{1F1F3}',
    'e\u0301',
    '\u2600\uFE0F',
    '\u05d0\u05d1',
    '\u0627\u0644',
    '\u200F12',
  ]) {
    const r = measureSlotText({ fontKeyId: 1, advancesRef, availWidth: 200, fixedWidth: true, intrinsicWidthIsolation: true }, complex);
    assert.equal(r.pen.fastPath, false, `complex string ${JSON.stringify(complex)} must not take FastPath`);
    assert.equal(r.tier, 2);
  }

  const pairSurrogate = penRun({ text: '\u{1D400}\u{1D401}', fontKeyId: 1, advancesRef, availWidth: 100 });
  assert.deepEqual(Array.from(pairSurrogate.codePoints), [0x1d400, 0x1d401]);
  assert.equal(pairSurrogate.codePoints.length, 2);
});

test('consecutive spaces and pre-wrap route conservatively to L2 while simple pre/normal single-space ASCII can use FastPath', () => {
  const advancesRef = new Map([
    [97, 8], [98, 8], [99, 8], [100, 8], [101, 8], [102, 8], [32, 4],
  ]);
  const base = { fontKeyId: 1, advancesRef, availWidth: 200, fixedWidth: true, intrinsicWidthIsolation: true };

  assert.equal(penRun({ ...base, text: 'abc def', whiteSpace: 'normal' }).fastPath, true);
  assert.equal(penRun({ ...base, text: 'abc  def', whiteSpace: 'normal' }).fastPath, false);
  assert.equal(penRun({ ...base, text: 'abc def', whiteSpace: 'pre-wrap' }).fastPath, false);
  assert.equal(measureSlotText(base, 'abc def', { }).tier, 1);
  assert.equal(measureSlotText({ ...base, whiteSpace: 'pre-wrap' }, 'abc def').tier, 2);
  assert.equal(measureSlotText(base, 'abc\ndef').tier, 2);
  assert.equal(penRun({ ...base, text: 'abc  def', whiteSpace: 'pre' }).fastPath, true, 'pre keeps consecutive spaces without collapsing');
});

test('missing character advance refuses L1 (advance-missing -> tier 2) rather than guessing width or calling measureText', () => {
  let measureTextCalls = 0;
  const partial = new Map([[50, 10], [58, 5]]);
  const result = measureSlotText({
    fontKeyId: 1,
    advancesRef: partial,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  }, '2:57', { measureText: () => { measureTextCalls += 1; return { width: 99 }; } });
  assert.equal(result.tier, 2);
  assert.equal(result.reason, 'advance-missing');
  assert.equal(result.pen.fastPath, false);
  assert.equal(result.usedMeasureText, false);
  assert.equal(measureTextCalls, 0);
});

test('metricsRev / fontProfileHash mismatch rejects L1 prebaked advances', () => {
  const controller = new FontGenerationController({ metricsRev: 5, fontProfileHash: 'aaaaaaaaaaaaaaaab', prebakedVerified: true });
  const slot = {
    fontKeyId: 1,
    advancesRef: digitTable(),
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  };
  const good = measureSlotText({ ...slot, fontMetricsRev: 5 }, '2:57', { generation: controller });
  assert.equal(good.tier, 1);

  const staleRev = measureSlotText({ ...slot, fontMetricsRev: 4 }, '2:57', { generation: controller });
  assert.equal(staleRev.tier, 2);
  assert.equal(staleRev.needsLayout, true);
  assert.match(staleRev.reason, /metrics-rev/);

  const staleHash = measureSlotText({ ...slot, fontProfileHash: 'bbbbbbbbbbbbbbbb' }, '2:57', { generation: controller });
  assert.equal(staleHash.tier, 2);
  assert.match(staleHash.reason, /font-profile/);
});

test('diffPenPositions and measureSlotText delta report x-only position update ranges when glyph topology is unchanged', () => {
  const slot = {
    fontKeyId: 1,
    advancesRef: digitTable(),
    letterSpacing: 0,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
    textAlign: 'right',
    lineHeight: 20,
    baselineY: 16,
  };

  const prev = measureSlotText(slot, '2:5');
  // '2:5' natural width = 10+5+10 = 25 -> x = [75, 85, 90]
  // next '88:' natural width = 10+10+5 = 25 -> same width, different codePoints
  // Use equal advance characters '2:5' vs '3:8' (all 10/5/10) so widths unchanged, codePoints changed:
  const nextDifferentDigits = measureSlotText(slot, '3:8', { previousPen: prev });
  assert.equal(nextDifferentDigits.tier, 1);
  assert.equal(nextDifferentDigits.pen.firstLineWidth, 25);
  assert.equal(nextDifferentDigits.delta.sameGlyphCount, true, 'glyph count unchanged -> topology unchanged (GEOM avoided)');
  assert.equal(nextDifferentDigits.delta.topologyChanged, false);
  assert.equal(nextDifferentDigits.delta.sameCodePoints, false, 'codePoints differ so UV fields also updated, but position ranges still reported');
  assert.ok(Array.isArray(nextDifferentDigits.delta.ranges));

  // Pure x translation with identical codePoints (e.g. availWidth or textAlign origin shifted, or boxX moved):
  const sameChars = measureSlotText(slot, '2:5');
  const movedBox = measureSlotText({ ...slot, x: 20 }, '2:5', { previousPen: sameChars });
  assert.equal(movedBox.delta.sameTopology, true);
  assert.equal(movedBox.delta.canPatch, true);
  assert.equal(movedBox.delta.translationOnly, true);
  assert.equal(movedBox.delta.dx, 20);
  assert.deepEqual(movedBox.delta.ranges, [[0, 3]]);
  assert.equal(movedBox.delta.glyphStart, 0);
  assert.equal(movedBox.delta.glyphEnd, 3);
  assert.deepEqual(Array.from(movedBox.delta.xDelta), [20, 20, 20]);

  const noChange = computePenDelta(sameChars, measureSlotText(slot, '2:5'));
  assert.equal(noChange.canPatch, true);
  assert.equal(noChange.changed, false);
  assert.equal(noChange.xChanged, false);
  assert.deepEqual(noChange.ranges, []);

  // Non-contiguous x change intervals
  const fakePrev = { codePoints: Uint32Array.of(1, 2, 3, 4, 5), x: Float32Array.of(0, 10, 20, 30, 40), widths: Float32Array.of(10, 10, 10, 10, 10), count: 5, baseline: 10, fastPath: true, needsLayout: false };
  const fakeNext = { codePoints: Uint32Array.of(1, 2, 3, 4, 5), x: Float32Array.of(5, 10, 25, 35, 40), widths: Float32Array.of(10, 10, 10, 10, 10), count: 5, baseline: 10, fastPath: true, needsLayout: false };
  const partial = diffPenPositions(fakePrev, fakeNext);
  assert.deepEqual(partial.ranges, [[0, 1], [2, 4]]);
  assert.equal(partial.translationOnly, false);

  // count changes -> topologyChanged true, cannot field-only patch
  const longer = measureSlotText(slot, '2:57');
  const topoDiff = diffPenPositions(sameChars, longer);
  assert.equal(topoDiff.topologyChanged, true);
  assert.equal(topoDiff.sameTopology, false);
  assert.equal(topoDiff.canPatch, false);
});

test('PenRunPlanner keeps previous pen across calls and emits position deltas automatically; penRun supports preallocated out subarray views', () => {
  const planner = new PenRunPlanner({
    fontKeyId: 2,
    advancesRef: digitTable(),
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
    textAlign: 'center',
    lineHeight: 20,
  });
  const r1 = planner.plan({}, '2:5');
  assert.equal(r1.tier, 1);
  assert.equal(r1.delta, null);
  const r2 = planner.plan({}, '8:6');
  assert.equal(r2.tier, 1);
  assert.ok(r2.delta);
  assert.equal(r2.delta.sameTopology, true);
  assert.equal(r2.delta.canPatch, true);
  assert.equal(r2.delta.xChanged, false, 'identical glyph widths keep identical x positions in center box');
  assert.deepEqual(r2.delta.ranges, []);

  const r3 = planner.plan({ x: 12 }, '8:6');
  assert.equal(r3.delta.translationOnly, true, 'boxX shift translates all glyph x positions uniformly without topology change');
  assert.equal(r3.delta.dx, 12);

  const backing = { codePoints: new Uint32Array(16), x: new Float32Array(16), widths: new Float32Array(16) };
  const rOut = penRun({ text: '2:57', fontKeyId: 1, advancesRef: digitTable(), out: backing });
  assert.equal(rOut.codePoints.length, 4, 'subarray view has exact glyph count even with larger backing capacity');
  assert.equal(rOut.x.buffer, backing.x.buffer, 'reuses caller-provided typed array buffer');
  assert.equal(rOut.x.byteOffset, backing.x.byteOffset);
});

test('kerning from compact table flows into penRun and measureSlotText', () => {
  const cache = new AdvanceCache({
    advanceTable: new Map([[65, 12], [86, 11]]),
    kerningTable: new Map([[kerningPairKey(65, 86), -2]]),
  });
  const r = measureSlotText({
    fontKeyId: 5,
    advancesRef: cache,
    availWidth: 50,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  }, 'AV');
  assert.equal(r.tier, 1);
  assert.deepEqual(Array.from(r.pen.x), [0, 10]);
  assert.equal(r.width, 21);

  const directKernTable = penRun({
    text: 'AV',
    fontKeyId: 5,
    advancesRef: new Map([[65, 12], [86, 11]]),
    kerningTable: new Map([[65, new Map([[86, -2]])]]),
    availWidth: 50,
    fixedWidth: true,
  });
  assert.equal(directKernTable.firstLineWidth, 21);
  assert.deepEqual(Array.from(directKernTable.x), [0, 10]);
});
