import test from 'node:test';
import assert from 'node:assert/strict';
import {
  packTextRun,
  diffGlyphInstances,
  buildTextBatchRuns,
  LETTER_SPACING_RULE,
} from '../../src/text-pack/pack-text-slots.mjs';
import { GlyphAtlasTable, TEX_STRIDE, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';

function makeMockProvider() {
  const advances = new Map([
    [65, 10], // A
    [86, 11], // V
    [84, 9],  // T
    [48, 8], [49, 7], [50, 9], [51, 10],
  ]);
  const kern = new Map([
    [65 * 0x110000 + 86, -1.5],
    [86 * 0x110000 + 65, -1.25],
    [84 * 0x110000 + 65, -0.75],
  ]);
  const glyphs = new Map();
  for (const [cp, adv] of advances) {
    glyphs.set(cp, {
      glyphId: cp,
      u0: (cp % 16) * 0.0625,
      v0: 0.25,
      spanU: 0.05,
      spanV: 0.08,
      widthPx: 10,
      heightPx: 14,
      bearingX: 1.5,
      bearingY: -11,
      advance: adv,
      atlasPage: 0,
      texWidth: 256,
      texHeight: 256,
    });
  }
  return {
    fontKeyId: 4,
    measureText() {
      throw new Error('measureText must never be called by packTextRun');
    },
    getCharAdvance(fontKeyId, cp) {
      return advances.get(cp);
    },
    getKerning(fontKeyId, left, right) {
      return kern.get(left * 0x110000 + right) || 0;
    },
    getGlyph(fontKeyId, cp) {
      return glyphs.get(cp) || null;
    },
  };
}

test('packTextRun advances pen positions with kern deltas and letterSpacing, writing exact TexInstance rectangles and UVs', () => {
  const provider = makeMockProvider();
  const pool = new Float32Array(32 * 32);
  const res = packTextRun({
    text: 'AVT',
    x: 20,
    y: 40,
    color: [1, 0.5, 0.25, 0.8],
    fontKeyId: 4,
    fontSizePx: 16,
    lineHeightPx: 20,
    letterSpacingPx: 2,
  }, provider, { targetF32: pool, startInstanceIndex: 3 });

  assert.equal(res.count, 3);
  assert.equal(res.overflow, false);
  assert.equal(res.measureTextCalls, 0);
  assert.equal(res.kernelSteps, 0);
  assert.equal(res.letterSpacingRule, LETTER_SPACING_RULE);
  assert.equal(LETTER_SPACING_RULE, 'per-character-including-last');

  // penRun convention: glyphAdv = fround(advance + letterSpacing); x[i] = prev x + glyphAdv[i-1] + kern(i-1, i).
  // A: adv 10+2=12, pen0=0 -> origin 20
  // V: kern(A,V)=-1.5 -> step 12-1.5=10.5 -> pen1=10.5 -> origin 30.5
  // T: kern(V,T)=0 -> step 11+2=13 -> pen2=23.5 -> origin 43.5
  const starts = [3 * 32, 4 * 32, 5 * 32];
  const expectedX0 = [21.5, 32, 45]; // origin + bearingX 1.5
  for (let i = 0; i < 3; i += 1) {
    const b = starts[i];
    assert.equal(pool[b], expectedX0[i], `glyph ${i} x0`);
    assert.equal(pool[b + 1], 29, `glyph ${i} y0 = baseline 40 + bearingY -11`);
    assert.equal(pool[b + 2], expectedX0[i] + 10, `glyph ${i} x1 = x0 + widthPx`);
    assert.equal(pool[b + 3], 43, `glyph ${i} y1 = y0 + heightPx`);

    assert.equal(pool[b + T_INDEX.M0], 1);
    assert.equal(pool[b + T_INDEX.M1], 0);
    assert.equal(pool[b + T_INDEX.M2], 0);
    assert.equal(pool[b + T_INDEX.M3], 1);
    assert.equal(pool[b + T_INDEX.OPACITY], 1);
    assert.equal(pool[b + T_INDEX.FILTER_PARAM_ROW], -1);
    assert.ok(Math.abs(pool[b + T_INDEX.R] - 1) < 1e-6);
    assert.ok(Math.abs(pool[b + T_INDEX.G] - 0.5) < 1e-6);
    assert.ok(Math.abs(pool[b + T_INDEX.B] - 0.25) < 1e-6);
    assert.ok(Math.abs(pool[b + T_INDEX.A] - 0.8) < 1e-6);
  }

  // LetterSpacing is applied to each glyph including the last in penRun width:
  // glyphAdv = [12, 13, 11]; steps: step0 = 12 + kern(A,V)(-1.5) = 10.5, step1 = 13 + kern(V,T)(0) = 13, step2 = 11.
  // lineWidth = (12-1.5) + (13+0) + 11 = 34.5
  assert.equal(res.firstLineWidth, 34.5);
  assert.equal(res.width, 34.5);
});

test('packTextRun center/right alignment offsets match line advance width with explicit letterSpacing rule', () => {
  const provider = {
    advanceTable: new Map([[48, 8], [49, 8]]),
    getGlyph: (fk, cp) => ({ u0: 0, v0: 0, spanU: 0.04, spanV: 0.05, widthPx: 8, heightPx: 10, bearingX: 0, bearingY: -8, advance: 8, atlasPage: 0 }),
  };
  // letterSpacingPx = 2 -> per-glyph advance = 10 each -> lineWidth = 20 for 2 glyphs (including last spacing).
  const left = packTextRun({ text: '01', x: 100, y: 10, align: 'left', maxWidthPx: 100, letterSpacingPx: 2, fontSizePx: 10, lineHeightPx: 12 }, provider);
  assert.equal(left.firstLineWidth, 20);
  assert.equal(left.view[0], 100);
  assert.equal(left.view[32], 110);

  const center = packTextRun({ text: '01', x: 100, y: 10, align: 'center', maxWidthPx: 100, letterSpacingPx: 2, fontSizePx: 10, lineHeightPx: 12 }, provider);
  assert.equal(center.firstLineWidth, 20);
  // offset = (100 - 20) / 2 = 40 -> xBox + 40 = 140
  assert.equal(center.view[0], 140);
  assert.equal(center.view[32], 150);

  const right = packTextRun({ text: '01', x: 100, y: 10, align: 'right', maxWidthPx: 100, letterSpacingPx: 2, fontSizePx: 10, lineHeightPx: 12 }, provider);
  assert.equal(right.firstLineWidth, 20);
  // offset = 100 - 20 = 80 -> xBox + 80 = 180
  assert.equal(right.view[0], 180);
  assert.equal(right.view[32], 190);

  const centerAroundOrigin = packTextRun({ text: '01', x: 50, y: 10, align: 'center', letterSpacingPx: 0, fontSizePx: 10 }, provider);
  // Without maxWidthPx, center offsets around x anchor (-lineWidth/2 = -8) -> 42, 50.
  assert.equal(centerAroundOrigin.view[0], 42);
  assert.equal(centerAroundOrigin.view[32], 50);

  const rightAroundOrigin = packTextRun({ text: '01', x: 50, y: 10, align: 'right', letterSpacingPx: 0, fontSizePx: 10 }, provider);
  assert.equal(rightAroundOrigin.view[0], 34);
  assert.equal(rightAroundOrigin.view[32], 42);
});

test('string shrinking from "100" to "1" clears trailing alpha/opacity and marks tail bytes dirty', () => {
  const provider = {
    advanceTable: new Map([[48, 8], [49, 8]]),
    getGlyph: (fk, cp) => ({ u0: 0.1, v0: 0.1, spanU: 0.03, spanV: 0.04, widthPx: 8, heightPx: 12, bearingX: 0, bearingY: -10, advance: 8, atlasPage: 0 }),
  };
  const startInstance = 4;
  const startByte = startInstance * TEX_STRIDE; // 512
  const pool = new Float32Array(32 * TEX_STRIDE / 4).fill(-999);

  const first = packTextRun({ text: '100', x: 0, y: 12, color: [1, 1, 1, 1], fontSizePx: 12 }, provider, {
    targetF32: pool,
    startInstanceIndex: startInstance,
  });
  assert.equal(first.count, 3);
  assert.equal(pool[startByte / 4 + T_INDEX.A], 1);
  assert.equal(pool[startByte / 4 + TEX_STRIDE / 4 + T_INDEX.A], 1);
  assert.equal(pool[startByte / 4 + 2 * (TEX_STRIDE / 4) + T_INDEX.A], 1);

  const second = packTextRun({ text: '1', x: 0, y: 12, color: [1, 1, 1, 1], fontSizePx: 12 }, provider, {
    targetF32: pool,
    startInstanceIndex: startInstance,
  });
  assert.equal(second.count, 1);
  const tailStartFloat = (startInstance + 1) * (TEX_STRIDE / 4);
  for (let i = 1; i < 3; i += 1) {
    const b = startByte / 4 + i * (TEX_STRIDE / 4);
    assert.equal(pool[b + T_INDEX.A], 0, `tail instance ${i} alpha cleared`);
    assert.equal(pool[b + T_INDEX.OPACITY], 0, `tail instance ${i} opacity cleared`);
    assert.equal(pool[b + T_INDEX.R], 1, 'tail tint rgb may remain, alpha/opacity drives visibility');
  }

  // Guard before and after the slot block never overwritten out of bounds
  assert.equal(pool[(startInstance - 1) * (TEX_STRIDE / 4)], -999);
  assert.equal(pool[(startInstance + 3) * (TEX_STRIDE / 4)], -999);

  const diff = diffGlyphInstances(3, second);
  assert.equal(diff.changed, true);
  assert.equal(diff.hideTail, true);
  assert.deepEqual(diff.tailToHide, [[1, 3]]);
  assert.equal(diff.tailStart, 1);
  assert.equal(diff.tailEnd, 3);
  assert.equal(diff.tailCount, 2);

  const coveredTailStart = startByte + 1 * TEX_STRIDE;
  const coveredTailEnd = startByte + 3 * TEX_STRIDE;
  let coversTail = false;
  for (const [s, e] of diff.dirtyByteRanges) {
    if (s <= coveredTailStart && e >= coveredTailEnd) coversTail = true;
  }
  assert.equal(coversTail, true, `dirtyByteRanges ${JSON.stringify(diff.dirtyByteRanges)} cover tail [${coveredTailStart}, ${coveredTailEnd})`);
  assert.equal(tailStartFloat, (startByte + TEX_STRIDE) / 4);
  assert.ok(diff.tailByteRanges.length === 1);
  assert.equal(diff.tailByteRanges[0].start, coveredTailStart);
  assert.equal(diff.tailByteRanges[0].end, coveredTailEnd);
});

test('glyphs on different atlasPage carry distinct page tags and split contiguous batch runs by texBinding', () => {
  const table = new GlyphAtlasTable({ capacity: 8, pageCapacity: 2, maxPages: 4 });
  // Explicit atlas pages 0, 0, 1, 2 so runs alternate without silent cross-page merge.
  const pages = [0, 0, 1, 2];
  for (let i = 0; i < 4; i += 1) {
    table.register({
      fontKeyId: 2,
      codePoint: 48 + i,
      atlasPage: pages[i],
      u0: 0.1 * (i + 1), v0: 0.2, spanU: 0.05, spanV: 0.06,
      widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 10,
    });
  }

  const provider = {
    advanceTable: new Map([[48, 10], [49, 10], [50, 10], [51, 10]]),
    getGlyph: (fk, cp) => table.lookup(fk, cp, 0),
  };

  const res = packTextRun({ text: '0123', fontKeyId: 2, x: 0, y: 10, fontSizePx: 12, align: 'left' }, provider);
  assert.equal(res.count, 4);
  assert.deepEqual(Array.from(res.atlasPagesView), [0, 0, 1, 2]);
  for (let i = 0; i < 4; i += 1) {
    const f = i * 32;
    assert.equal(res.view[f + T_INDEX.TEX_LAYER], pages[i], `instance ${i} texLayer matches page`);
    assert.equal(res.batchKeys[i].word2 & 0xffff, pages[i], `instance ${i} batchKey.texBinding matches page`);
  }

  const runs = buildTextBatchRuns(res);
  assert.equal(runs.length, 3, 'pages [0,0,1,2] split into 3 contiguous runs');
  assert.deepEqual(runs.map((r) => [r.start, r.end, r.atlasPage]), [[0, 2, 0], [2, 3, 1], [3, 4, 2]]);

  // Also verify forced auto-switch pages still tag each instance with the actual page it landed on.
  const small = new GlyphAtlasTable({ capacity: 8, pageCapacity: 1, maxPages: 4 });
  for (let i = 0; i < 4; i += 1) small.register(5, 65 + i, 0, { u0: 0, v0: 0, spanU: 0.05, spanV: 0.05, widthPx: 10, heightPx: 12, advance: 10 });
  const autoRes = packTextRun({ text: 'ABCD', fontKeyId: 5, x: 0, y: 10, fontSizePx: 12 }, {
    advanceTable: new Map([[65, 10], [66, 10], [67, 10], [68, 10]]),
    getGlyph: (fk, cp) => small.lookup(fk, cp, 0),
  });
  assert.deepEqual(Array.from(autoRes.atlasPagesView), [0, 1, 2, 3]);
});

test('packTextRun handles explicit \\n line breaks with lineHeight and returns overflow:true on maxWidth without auto-wrapping', () => {
  const provider = {
    advanceTable: new Map([[65, 12], [66, 12], [67, 12]]),
    getGlyph: (fk, cp) => ({ u0: 0, v0: 0, spanU: 0.04, spanV: 0.05, widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 12, atlasPage: 0 }),
  };

  const explicit = packTextRun({ text: 'AB\nC', x: 10, y: 20, align: 'left', lineHeightPx: 24, fontSizePx: 12 }, provider);
  assert.equal(explicit.count, 3, 'newline itself does not emit a glyph instance');
  assert.equal(explicit.lineCount, 2);
  assert.equal(explicit.view[1], 10, 'first line y0 = 20 - 10');
  assert.equal(explicit.view[32 + 1], 10, 'second glyph of line 1 shares baseline');
  assert.equal(explicit.view[64 + 1], 34, 'second line baseline = 20 + 24 -> y0 = 44 - 10 = 34');
  assert.equal(explicit.totalHeight, 48);

  const wideNoWrap = packTextRun({ text: 'ABCABC', x: 0, y: 20, maxWidthPx: 30, align: 'left', lineHeightPx: 24, fontSizePx: 12 }, provider);
  assert.equal(wideNoWrap.overflow, true);
  assert.equal(wideNoWrap.needsLayout, true);
  assert.equal(wideNoWrap.tier, 2);
  assert.equal(wideNoWrap.count, 6, 'automatic word wrapping is NOT performed silently');
  assert.equal(wideNoWrap.lineCount, 1);

  const maxGlyphsCap = packTextRun({ text: 'ABCABC', x: 0, y: 20 }, provider, { maxGlyphs: 4 });
  assert.equal(maxGlyphsCap.count, 4);
  assert.equal(maxGlyphsCap.overflow, true);
  assert.equal(maxGlyphsCap.reason, 'instance-capacity-exceeded');
});

test('packTextRun writes only inside requested instance range and diffGlyphInstances supports caller byteOffset', () => {
  const provider = {
    advanceTable: new Map([[65, 10], [66, 10]]),
    getGlyph: (fk, cp) => ({ u0: 0, v0: 0, spanU: 0.04, spanV: 0.05, widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 10, atlasPage: 0 }),
  };
  const pool = new Float32Array(32 * 32).fill(777);
  packTextRun({ text: 'AB', x: 0, y: 10, color: [0.2, 0.4, 0.6, 1] }, provider, { targetF32: pool, startInstanceIndex: 5 });
  const next = packTextRun({ text: 'AB', x: 0, y: 10, color: [0.2, 0.4, 0.6, 0.5] }, provider, { targetF32: pool, startInstanceIndex: 5, prevInstanceCount: 2 });
  assert.equal(next.count, 2);
  assert.deepEqual(next.dirtyRanges, [[5 * TEX_STRIDE, 7 * TEX_STRIDE]]);

  const noChange = packTextRun({ text: 'AB', x: 0, y: 10, color: [0.2, 0.4, 0.6, 0.5] }, provider, { targetF32: pool, startInstanceIndex: 5, prevInstanceCount: 2 });
  assert.deepEqual(noChange.dirtyRanges, [], 'identical write to already-populated slots produces empty dirtyRanges');
  const d = diffGlyphInstances(2, noChange);
  assert.equal(d.changed, false);
  assert.equal(d.ranges.length, 0);
  assert.equal(d.byteLength, 0);
});

test('packTextRun reuses options.out reference, exposes pen positions matching penRun, and snapshots are not mutated later', () => {
  const provider = {
    advanceTable: new Map([[65, 10], [86, 11]]),
    getKerning: (l, r) => (l === 65 && r === 86 ? -2 : 0),
    getGlyph: (fk, cp) => ({ u0: 0, v0: 0, spanU: 0.05, spanV: 0.05, widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 10, atlasPage: 0 }),
  };
  const outBox = { dirtyRanges: [[0, 1]] };
  const targetF32 = new Float32Array(64);
  const r1 = packTextRun({ text: 'AV', x: 5, y: 20, letterSpacingPx: 1, lineHeightPx: 18, fontSizePx: 12 }, provider, { targetF32, out: outBox });
  assert.equal(r1, outBox, 'returns caller out object reference');
  assert.equal(r1.pen.count, 2);
  assert.deepEqual(Array.from(r1.pen.x), [5, 5 + 10 + 1 - 2], 'pen x matches penRun kern convention (A step = adv + ls + kern(A,V))');
  assert.deepEqual(r1.dirtyRanges, [[0, 256]]);
  assert.equal(r1.view.buffer, targetF32.buffer);

  const savedDirty = r1.dirtyRanges.slice();
  packTextRun({ text: 'A', x: 5, y: 20, letterSpacingPx: 1, lineHeightPx: 18, fontSizePx: 12 }, provider, { targetF32 });
  assert.deepEqual(r1.dirtyRanges, savedDirty, 'previous run dirtyRanges not mutated by subsequent pack');
});
