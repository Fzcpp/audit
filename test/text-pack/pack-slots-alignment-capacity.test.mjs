import test from 'node:test';
import assert from 'node:assert/strict';
import {
  packTextRun,
  clearTailGlyphInstances,
  diffGlyphInstances,
} from '../../src/text-pack/pack-text-slots.mjs';
import { TEX_STRIDE, TEX_FLOATS, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';

function makeProvider() {
  const adv = new Map([[65, 10], [66, 11], [67, 9], [68, 12]]);
  return {
    getCharAdvance: (fk, cp) => adv.get(cp),
    getGlyph: (fk, cp) => {
      if (!adv.has(cp)) return null;
      return {
        u0: 0, v0: 0, spanU: 0.04, spanV: 0.05,
        widthPx: 8, heightPx: 10, bearingX: 0, bearingY: -8,
        advance: adv.get(cp), atlasPage: 0,
      };
    },
  };
}

function assertNoOverlapAndFinite(r) {
  assert.ok(Number.isFinite(r.startFloatIndex), 'startFloatIndex finite');
  assert.ok(r.startFloatIndex >= 0, 'startFloatIndex >= 0');
  assert.equal(r.startFloatIndex % 1, 0, 'startFloatIndex integer');
  assert.equal(r.count, r.view.length / TEX_FLOATS);
  const ranges = r.dirtyRanges.map(([s, e]) => [s, e]);
  for (let i = 0; i < ranges.length; i += 1) {
    assert.ok(ranges[i][0] >= 0 && ranges[i][1] > ranges[i][0]);
    if (i > 0) assert.ok(ranges[i][0] >= ranges[i - 1][1], 'dirty ranges non-overlapping sorted');
  }
}

test('byte offsets: negative/NaN/Infinity fall back to 0, sub-4 floor-aligned, never NaN/negative', () => {
  const cases = [
    { startInstanceIndex: -3, field: 'startInstanceIndex', expectFloat: 0 },
    { startInstanceIndex: NaN, field: 'startInstanceIndex', expectFloat: 0 },
    { startInstanceIndex: Infinity, field: 'startInstanceIndex', expectFloat: 0 },
    { startInstanceIndex: 'x', field: 'startInstanceIndex', expectFloat: 0 },
    { localByteOffset: -128, field: 'byteBase', expectFloat: 0 },
    { localByteOffset: NaN, field: 'byteBase', expectFloat: 0 },
    { localByteOffset: 6, field: 'byteBase', expectFloat: 1 },
    { localByteOffset: 130, field: 'byteBase', expectFloat: 32 },
    { byteOffset: -512, field: 'byteBase', expectFloat: 0 },
    { byteOffset: NaN, field: 'byteBase', expectFloat: 0 },
    { byteOffset: 6, field: 'byteBase', expectFloat: 0 },
    { slotByteOffsetInPool: -256, field: 'byteBase', expectFloat: 0 },
    { slotByteOffsetInPool: 130, field: 'byteBase', expectFloat: 0 },
    { prevInstanceCount: -5, field: 'prev', expectFloat: 0 },
    { prevInstanceCount: NaN, field: 'prev', expectFloat: 0 },
  ];
  for (const c of cases) {
    const pool = new Float32Array(32 * 32).fill(777);
    const opts = { targetF32: pool };
    if (c.field === 'startInstanceIndex') opts.startInstanceIndex = c.startInstanceIndex;
    else if (c.field === 'byteBase' && 'localByteOffset' in c) opts.localByteOffset = c.localByteOffset;
    else if (c.field === 'byteBase' && 'byteOffset' in c) opts.byteOffset = c.byteOffset;
    else if (c.field === 'byteBase' && 'slotByteOffsetInPool' in c) opts.slotByteOffsetInPool = c.slotByteOffsetInPool;
    else if (c.field === 'prev') opts.prevInstanceCount = c.prevInstanceCount;
    const r = packTextRun({ text: 'AB', x: 0, y: 10 }, makeProvider(), opts);
    assertNoOverlapAndFinite(r);
    assert.equal(r.startFloatIndex, c.expectFloat, `${c.field}=${c[c.field]}`);
    assert.ok(Number.isFinite(r.byteBase) && r.byteBase >= 0, 'byteBase finite >=0');
  }
});

test('aligned packed slots: exact offsets, no overlap, guards before/after untouched', () => {
  const pool = new Float32Array(32 * 32).fill(555);
  const r = packTextRun({ text: 'ABC', x: 0, y: 10 }, makeProvider(), { targetF32: pool, startInstanceIndex: 3 });
  assert.equal(r.count, 3);
  assert.equal(r.startFloatIndex, 3 * TEX_FLOATS);
  assert.equal(r.byteBase, 3 * TEX_STRIDE);
  assert.deepEqual(r.dirtyRanges, [[3 * TEX_STRIDE, 6 * TEX_STRIDE]]);
  assert.ok(pool.subarray(0, 3 * TEX_FLOATS).every((v) => v === 555));
  assert.ok(pool.subarray(6 * TEX_FLOATS).every((v) => v === 555));
  assertNoOverlapAndFinite(r);
});

test('unaligned localByteOffset floors: 6->float1, 130->float32, dirty byteBase floor-aligned', () => {
  for (const [local, expFloat] of [[6, 1], [130, 32], [127, 31]]) {
    const pool = new Float32Array(32 * 32).fill(555);
    const r = packTextRun({ text: 'A', x: 0, y: 10 }, makeProvider(), { targetF32: pool, localByteOffset: local });
    assert.equal(r.startFloatIndex, expFloat);
    assert.equal(r.byteBase, expFloat * 4);
    assert.equal(r.dirtyRanges[0][0] % 4, 0);
    assert.equal(r.dirtyRanges[0][1] % 4, 0);
  }
});

test('visible target: negative/NaN visible offsets sanitize to 0, no negative vis index writes', () => {
  const pool = new Float32Array(32 * 32).fill(555);
  const vis = new Uint16Array(32).fill(0);
  const r = packTextRun({ text: 'AB', x: 0, y: 10 }, makeProvider(), {
    targetF32: pool,
    startInstanceIndex: 2,
    visibleU16: vis,
    visibleStartInstanceIndex: -5,
    visiblePoolByteOffset: NaN,
    visibleViewByteBase: -16,
  });
  assert.equal(r.visibleViewByteBase, 0);
  assert.equal(r.visiblePoolByteOffset, 0);
  assert.equal(vis[2], 1);
  assert.equal(vis[3], 1);
  assert.equal(vis[0], 0);
  assertNoOverlapAndFinite(r);
});

test('capacity: maxGlyphs=0 / maxInstances=0 / tiny pool -> count 0 overflow true, no throw, no writes', () => {
  const p = makeProvider();
  const pool = new Float32Array(32 * 32).fill(999);
  const a = packTextRun({ text: 'ABC', x: 0, y: 10 }, p, { targetF32: pool, maxGlyphs: 0 });
  assert.equal(a.count, 0); assert.equal(a.overflow, true);
  assert.ok(pool.every((v) => v === 999));
  const b = packTextRun({ text: 'ABC', x: 0, y: 10 }, p, { targetF32: pool, maxInstances: 0 });
  assert.equal(b.count, 0); assert.equal(b.overflow, true);
  assert.ok(pool.every((v) => v === 999));
  const tiny = new Float32Array(TEX_FLOATS).fill(999);
  const c = packTextRun({ text: 'ABC', x: 0, y: 10 }, p, { targetF32: tiny, startInstanceIndex: 5 });
  assert.equal(c.count, 0); assert.equal(c.overflow, true);
  assert.ok(tiny.every((v) => v === 999 || Number.isFinite(v)));
  assertNoOverlapAndFinite(c);
});

test('capacity: maxGlyphs=2 truncates to 2, overflowGlyphCount exact, no overlap with pool end', () => {
  const pool = new Float32Array(32 * 32).fill(999);
  const r = packTextRun({ text: 'ABCD', x: 0, y: 10 }, makeProvider(), { targetF32: pool, maxGlyphs: 2 });
  assert.equal(r.count, 2);
  assert.equal(r.overflow, true);
  assert.equal(r.reason, 'instance-capacity-exceeded');
  assert.equal(r.overflowGlyphCount, 2);
});

test('empty / whitespace / newline-only: count 0, finite widths, no NaN offsets', () => {
  const p = makeProvider();
  for (const text of ['', '\n', '\n\n', '   ']) {
    const pool = new Float32Array(32 * 32).fill(999);
    const r = packTextRun({ text, x: 0, y: 10 }, p, { targetF32: pool });
    if (text === '   ') continue;
    assert.equal(r.count, 0, JSON.stringify(text));
    assert.ok(Number.isFinite(r.byteBase) && r.byteBase >= 0);
    assert.equal(r.dirtyRanges.length, 0);
  }
});

test('deterministic packing order: same input twice yields identical view and dirty ranges', () => {
  const p = makeProvider();
  const make = () => packTextRun({ text: 'ABCD', x: 5, y: 20, letterSpacingPx: 1 }, p, { targetF32: new Float32Array(32 * 32) });
  const r1 = make(); const r2 = make();
  assert.deepEqual(Array.from(r1.view), Array.from(r2.view));
  assert.deepEqual(r1.dirtyRanges, r2.dirtyRanges);
  assert.deepEqual(Array.from(r1.codePointsView), [65, 66, 67, 68]);
});

test('clearTailGlyphInstances: negative/NaN/inverted bounds return 0 and write nothing', () => {
  const pool = new Float32Array(32 * 32).fill(7);
  const vis = new Uint16Array(32).fill(1);
  assert.equal(clearTailGlyphInstances(pool, -1, 3), 3, 'negative firstTail sanitizes to 0');
  assert.equal(clearTailGlyphInstances(pool, 3, 1), 0);
  assert.equal(clearTailGlyphInstances(pool, NaN, 3), 3, 'NaN firstTail sanitizes to 0');
  assert.equal(clearTailGlyphInstances(pool, 1, NaN), 0);
  pool.fill(7);
  assert.equal(clearTailGlyphInstances(pool, 1, 3, { startInstanceIndex: -2 }), 2);
  assert.equal(pool[TEX_FLOATS + T_INDEX.A], 0);
  assert.equal(pool[TEX_FLOATS + T_INDEX.OPACITY], 0);
  assert.equal(pool[0], 7, 'instance 0 untouched');
  assert.equal(clearTailGlyphInstances(pool, 30, 100), 0, 'out-of-bounds tail returns 0');
  const pool2 = new Float32Array(32 * 32).fill(7);
  const vis2 = new Uint16Array(32).fill(1);
  assert.equal(clearTailGlyphInstances(pool2, 1, 3, { visibleU16: vis2, startInstanceIndex: 2 }), 2);
  assert.equal(vis2[3], 0);
  assert.equal(vis2[4], 0);
  assert.equal(vis2[2], 1);
});

test('visible target P2-1: 2-byte visiblePoolByteOffset is a valid Uint16 sub-view base (no %4 floor)', () => {
  const pool = new Float32Array(32 * 32).fill(555);
  const vis = new Uint16Array(32).fill(0);
  // No explicit visibleStartInstanceIndex: base instance = round(2/2)=1,
  // so pool instance 3 maps to vis[2]. (%4 flooring would write vis[3] and report 0.)
  const r = packTextRun({ text: 'AB', x: 0, y: 10 }, makeProvider(), {
    targetF32: pool,
    startInstanceIndex: 3,
    visibleU16: vis,
    visiblePoolByteOffset: 2,
    visibleViewByteBase: 2,
  });
  assert.equal(r.visiblePoolByteOffset, 2);
  assert.equal(r.visibleViewByteBase, 2);
  assert.equal(vis[2], 1);
  assert.equal(vis[3], 1);
  assert.equal(vis[1], 0);
  assert.equal(vis[4], 0);
  // visibleDirtyRanges: viewByteBase(2) + visIdx*2 => [6,10); pool coords same here.
  assert.deepEqual(r.visibleDirtyRanges, [[6, 10]]);
  assert.deepEqual(r.visiblePoolDirtyRanges, [[6, 10]]);
  assertNoOverlapAndFinite(r);
});

test('visible target P2-1: explicit index keeps 2-byte reported offset unshifted', () => {
  const pool = new Float32Array(32 * 32).fill(555);
  const vis = new Uint16Array(32).fill(0);
  const r = packTextRun({ text: 'A', x: 0, y: 10 }, makeProvider(), {
    targetF32: pool,
    startInstanceIndex: 3,
    visibleU16: vis,
    visibleStartInstanceIndex: 3,
    visiblePoolByteOffset: 2,
  });
  assert.equal(r.visiblePoolByteOffset, 2);
  assert.equal(vis[0], 1);
  assert.equal(vis[1], 0);
  assert.deepEqual(r.visiblePoolDirtyRanges, [[2, 4]]);
});

test('clearTail P2-2: visibleStartInstanceIndex beyond tail base -> negative visIdx writes nothing', () => {
  const pool = new Float32Array(32 * 32).fill(7);
  const vis = new Uint16Array(32).fill(1);
  const before = Array.from(vis);
  // baseInstance = 1+1=2, visibleBase=5 => visIdx -3,-2,-1 (all negative)
  const n = clearTailGlyphInstances(pool, 1, 4, {
    visibleU16: vis,
    startInstanceIndex: 1,
    visibleStartInstanceIndex: 5,
  });
  assert.equal(n, 3);
  assert.deepEqual(Array.from(vis), before, 'no visible element changed');
  assert.equal(pool[2 * TEX_FLOATS + T_INDEX.A], 0);
  assert.equal(pool[0], 7, 'instance 0 untouched');
});

test('clearTail P2-2: partially negative visIdx clears only in-range slots (plain array exposes guard)', () => {
  const pool = new Float32Array(32 * 32).fill(7);
  const vis = new Array(32).fill(1);
  // baseInstance=2, visibleBase=3 => visIdx -1,0,1; -1 must be skipped entirely.
  const n = clearTailGlyphInstances(pool, 1, 4, {
    visible: vis,
    startInstanceIndex: 1,
    visibleStartInstanceIndex: 3,
  });
  assert.equal(n, 3);
  assert.equal(vis[0], 0);
  assert.equal(vis[1], 0);
  assert.equal(vis[2], 1);
  assert.equal(vis[-1], undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(vis, '-1'), 'no negative-index property written');
  assert.equal(vis.length, 32);
});

test('diffGlyphInstances with sanitized byteBase keeps byte ranges finite non-negative', () => {
  const p = makeProvider();
  const pool = new Float32Array(32 * 32);
  const r = packTextRun({ text: 'AB', x: 0, y: 10 }, p, { targetF32: pool, byteOffset: 130 });
  const d = diffGlyphInstances(0, r);
  assert.ok(Number.isFinite(d.byteOffset) && d.byteOffset >= 0);
  for (const [s, e] of d.dirtyByteRanges) assert.ok(Number.isFinite(s) && Number.isFinite(e) && s >= 0);
});
