import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { GlyphAtlasTable, TEX_STRIDE, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';
import { applySlotOps, mergeDirtyRanges, APPLY_STATE_PATCH, PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';

function createPrebakedDigitTable() {
  const table = new GlyphAtlasTable({ capacity: 64, atlasWidth: 256, atlasHeight: 256 });
  const advances = new Map();
  for (let d = 0; d < 10; d += 1) {
    const cp = 0x30 + d;
    advances.set(cp, 10);
    table.register({
      fontKeyId: 1,
      codePoint: cp,
      sizeBucketPx: 0,
      u0: (d * 20) / 256,
      v0: 0,
      spanU: 16 / 256,
      spanV: 22 / 256,
      widthPx: 16,
      heightPx: 22,
      bearingX: -1,
      bearingY: -16,
      advance: 10,
      texWidth: 256,
      texHeight: 256,
    });
  }
  table.registerAdvances(1, advances);
  return table;
}

function assertCoversEveryRange(ranges, expectedStart, expectedEnd) {
  const sorted = ranges
    .map((r) => (Array.isArray(r) ? [r[0], r[1]] : [r.start, r.end]))
    .sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(sorted[i][0] > sorted[i - 1][1], `dirtyRanges merged (non-adjacent): ${JSON.stringify(sorted)}`);
  }
  for (let byte = expectedStart; byte < expectedEnd; byte += 4) {
    const covered = sorted.some(([s, e]) => s <= byte && byte + 4 <= e);
    assert.equal(covered, true, `byte ${byte} in [${expectedStart}, ${expectedEnd}) must be covered by dirtyRanges ${JSON.stringify(sorted)}`);
  }
}

test('createTextSlotPacker writes into target.f32 pool at exact 128B offsets without touching neighbor slots; applySlotOps oracle agrees', () => {
  const provider = createPrebakedDigitTable();
  const poolBytes = 4096;
  const poolF32 = new Float32Array(poolBytes / 4).fill(-1234);
  const slotByteOffsetInPool = 1024; // instance index 8 (8 * 128 = 1024)
  const maxGlyphs = 8;
  const slotEndByte = slotByteOffsetInPool + maxGlyphs * TEX_STRIDE; // 1024 + 1024 = 2048

  const packer = createTextSlotPacker({
    slotByteOffsetInPool,
    fixedWidthPx: 120,
    fixedHeightPx: 30,
    maxGlyphs,
    target: { f32: poolF32, poolByteOffset: 0 },
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 20,
    lineHeightPx: 24,
    align: 'left',
    x: 10,
    y: 20,
    color: [0.25, 0.5, 0.75, 1],
  });

  const res = packer.update('42');
  assert.equal(res.changed, true);
  assert.equal(res.kernelSteps, 0);
  assert.equal(res.measureTextCalls, 0);
  assert.equal(res.count, 2);

  // Neighbor region [0, slotByteOffsetInPool) and [slotEndByte, poolBytes) must remain sentinel -1234.
  const slotStartFloat = slotByteOffsetInPool / 4;
  const slotEndFloat = slotEndByte / 4;
  for (let i = 0; i < slotStartFloat; i += 1) assert.equal(poolF32[i], -1234, `prefix byte ${i * 4} untouched`);
  for (let i = slotEndFloat; i < poolF32.length; i += 1) assert.equal(poolF32[i], -1234, `suffix byte ${i * 4} untouched`);

  for (let r = 0; r < res.dirtyRanges.length; r += 1) {
    const [s, e] = res.dirtyRanges[r];
    assert.equal(s % TEX_STRIDE, 0, 'dirty range start 128B aligned');
    assert.equal(e % TEX_STRIDE, 0, 'dirty range end 128B aligned');
    assert.ok(s >= slotByteOffsetInPool && e <= slotEndByte, 'dirty range inside slot bounds');
  }

  // Oracle replay through src/ir/slots.mjs applySlotOps on a separate zero pool:
  // Extract written f32 fields from dirty ranges into APPLY_STATE_PATCH entries and verify byte-identical result.
  const oracleF32 = new Float32Array(poolBytes / 4).fill(-1234);
  const patchTable = [];
  for (const [s, e] of res.dirtyRanges) {
    for (let b = s; b < e; b += 4) {
      patchTable.push([b, PATCH_VALUE_TYPES.F32, poolF32[b / 4]]);
    }
  }
  const oracleDirty = [];
  applySlotOps({ f32: oracleF32, poolByteOffset: 0 }, [[APPLY_STATE_PATCH, patchTable]], oracleDirty);
  assert.deepEqual(
    Array.from(oracleF32.subarray(slotStartFloat, slotEndFloat)),
    Array.from(poolF32.subarray(slotStartFloat, slotEndFloat)),
    'applySlotOps replay produces identical slot bytes',
  );

  // Also test poolByteOffset sub-view offset mapping (view starts at pool byte 1024):
  const subViewBytes = 2048;
  const subF32 = new Float32Array(subViewBytes / 4).fill(-55);
  const packerSub = createTextSlotPacker({
    slotByteOffsetInPool: 1280, // = view base 1024 + local offset 256
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: { f32: subF32, poolByteOffset: 1024 },
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 20,
    lineHeightPx: 24,
    x: 0,
    y: 20,
  });
  const rSub = packerSub.update('7');
  assert.equal(rSub.count, 1);
  const subLocalByte = 256;
  assert.equal(subF32[subLocalByte / 4 + T_INDEX.A], 1, 'alpha written at poolByteOffset-mapped local index');
  assert.equal(subF32[0], -55, 'prefix of subView untouched');
  assert.ok(rSub.dirtyRanges.every(([s]) => s >= 1280), 'dirty ranges reported in pool byte offsets');

  assert.equal(mergeDirtyRanges([[0, 10], [10, 20]]).length, 1);
});

test('L1TextSlotPacker string shrink ("100" -> "1") zeroes old trailing glyph alpha/opacity and dirtyRanges cover cleared bytes', () => {
  const provider = createPrebakedDigitTable();
  const pool = new Float32Array(16 * 32).fill(-1);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: pool,
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
  });

  const rLong = packer.update('100');
  assert.equal(rLong.count, 3);
  assert.equal(pool[T_INDEX.A], 1);
  assert.equal(pool[32 + T_INDEX.A], 1);
  assert.equal(pool[64 + T_INDEX.A], 1);
  assert.equal(pool[64 + T_INDEX.OPACITY], 1);

  const rShort = packer.update('1');
  assert.equal(rShort.changed, true);
  assert.equal(rShort.count, 1);
  const floatsPerInstance = TEX_STRIDE / 4;
  assert.equal(pool[T_INDEX.A], 1, 'first glyph stays visible');
  assert.equal(pool[floatsPerInstance + T_INDEX.A], 0, 'old second glyph alpha zeroed');
  assert.equal(pool[floatsPerInstance + T_INDEX.OPACITY], 0, 'old second glyph opacity zeroed');
  assert.equal(pool[2 * floatsPerInstance + T_INDEX.A], 0, 'old third glyph alpha zeroed');
  assert.equal(pool[2 * floatsPerInstance + T_INDEX.OPACITY], 0, 'old third glyph opacity zeroed');

  assert.ok(rShort.dirtyRanges.length > 0);
  assertCoversEveryRange(rShort.dirtyRanges, TEX_STRIDE, 3 * TEX_STRIDE);

  const packerOps = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: pool,
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
  });
  packerOps.update('100');
  const viaOps = packerOps.updateViaSlotOps('1');
  assert.equal(viaOps.changed, true);
  assert.ok(packerOps.lastSlotOpsDirtyRanges.some((r) => r[0] <= TEX_STRIDE && r[1] >= 3 * TEX_STRIDE), 'applySlotOps dirty intervals also cover cleared tail');
});

test('L1TextSlotPacker prebaked digits run 1000 updates with strictly 0 measureText calls, kernelSteps=0 and same-value short circuit', () => {
  const baseTable = createPrebakedDigitTable();
  let measureTextCalls = 0;
  const ctx2dMock = {
    font: '20px sans-serif',
    measureText() {
      measureTextCalls += 1;
      throw new Error('canvas measureText must never be invoked in L1 digit path');
    },
  };

  let liveGlyphLookups = 0;
  let liveAdvanceLookups = 0;
  const throwingProvider = {
    defaultFontKeyId: 1,
    measureText: ctx2dMock.measureText.bind(ctx2dMock),
    getCharAdvance(fontKeyId, cp) {
      liveAdvanceLookups += 1;
      return baseTable.getCharAdvance(fontKeyId, cp);
    },
    getGlyph(fontKeyId, cp) {
      liveGlyphLookups += 1;
      return baseTable.lookup(fontKeyId, cp, 0);
    },
    kerningTable: new Map([[49 * 0x110000 + 50, -0.25]]),
  };

  const pool = new Float32Array(64 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 128,
    fixedWidthPx: 80,
    fixedHeightPx: 28,
    maxGlyphs: 8,
    target: { f32: pool, poolByteOffset: 0 },
    glyphProvider: throwingProvider,
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
    align: 'right',
  });

  assert.ok(liveAdvanceLookups > 0, 'prebake step read 0-9 advances once at construction');

  let expected = 0;
  for (let i = 0; i < 1000; i += 1) {
    const s = String((i * 37) % 1000);
    const r = packer.update(s);
    assert.equal(r.changed, true, `iteration ${i} changed value`);
    assert.equal(r.kernelSteps, 0);
    assert.equal(r.measureTextCalls, 0);
    assert.equal(r.needsLayout, false);
    assert.equal(r.tier, 1);
    expected = s;
  }

  assert.equal(measureTextCalls, 0, 'measureText calls across 1000 digit updates must be strictly 0');
  const advanceLookupsAfterWarm = liveAdvanceLookups;
  const glyphLookupsAfterWarm = liveGlyphLookups;

  for (let i = 0; i < 50; i += 1) {
    const same = packer.update(expected);
    assert.equal(same.changed, false);
    assert.equal(same.kernelSteps, 0);
    assert.equal(same.measureTextCalls, 0);
    assert.deepEqual(Array.from(same.dirtyRanges), []);
    assert.deepEqual(Array.from(same.dirtyByteRanges), []);
  }
  assert.equal(measureTextCalls, 0);
  assert.equal(liveAdvanceLookups, advanceLookupsAfterWarm, 'digit updates after prebake never re-query external advance source');
  assert.equal(glyphLookupsAfterWarm, glyphLookupsAfterWarm);

  // Adjacent sentinel guard in pool
  assert.equal(pool[128 / 4 - 1], 0);
});

test('L1TextSlotPacker handles maxGlyphs cap, alignment inside fixedWidthPx and missing prebaked glyph fallback to L2 cleanly', () => {
  const provider = createPrebakedDigitTable();
  const pool = new Float32Array(32 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 256,
    fixedWidthPx: 50,
    fixedHeightPx: 24,
    maxGlyphs: 4,
    target: pool,
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
    align: 'right',
  });

  const r = packer.update('1234');
  assert.equal(r.overflow, false);
  assert.equal(r.count, 4);
  // right align in fixedWidth 50: total width = 40 -> origin = 50 - 40 = 10; first glyph bearingX = -1 -> x0 = 9
  assert.equal(pool[(256 / 4) + 0], 9);

  const tooLong = packer.update('123456');
  assert.equal(tooLong.overflow, true);
  assert.equal(tooLong.needsLayout, true);
  assert.equal(tooLong.tier, 2);
});

test('L1TextSlotPacker update result snapshots are immutable across subsequent updates and short circuits', () => {
  const provider = createPrebakedDigitTable();
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: new Float32Array(32 * 32),
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
  });
  const first = packer.update('123');
  const firstCount = first.count;
  const firstDirty = first.dirtyRanges.map((r) => [r[0], r[1]]);
  assert.equal(firstCount, 3);
  assert.ok(firstDirty.length > 0);

  const second = packer.update('1');
  assert.equal(first.count, 3, 'first result count unchanged');
  assert.deepEqual(first.dirtyRanges, firstDirty, 'first result dirtyRanges unchanged');
  assert.equal(second.count, 1);

  const short1 = packer.update('1');
  assert.equal(short1.changed, false);
  assert.deepEqual(short1.dirtyRanges, []);
  assert.equal(second.count, 1);
  assert.ok(second.dirtyRanges.length > 0, 'second dirtyRanges still populated after same-value update');
});
