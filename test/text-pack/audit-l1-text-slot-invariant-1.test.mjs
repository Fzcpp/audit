import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { GlyphAtlasTable, TEX_STRIDE, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';
import { applySlotOps, SET_VISIBLE } from '../../src/ir/slots.mjs';

function digitProvider() {
  const advances = new Map();
  for (let d = 0; d < 10; d += 1) advances.set(48 + d, 10);
  return {
    advanceTable: advances,
    getCharAdvance: (fk, cp) => advances.get(cp),
    getGlyph: (fk, cp) => ({
      u0: (cp % 10) * 0.05, v0: 0.1, spanU: 0.04, spanV: 0.06,
      widthPx: 8, heightPx: 14, bearingX: 1, bearingY: -12, advance: 10, atlasPage: 0,
    }),
  };
}

function makePacker(opts = {}) {
  const pool = opts.pool || new Float32Array(64 * 32).fill(777);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 120,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: pool,
    glyphProvider: digitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
    ...opts.extra,
  });
  for (const [k, v] of Object.entries(opts)) {
    if (k !== 'extra' && k !== 'pool') packer[k] = v;
  }
  return { packer, pool };
}

test('M1198 INV-1: maxGlyphs NaN/Infinity fall back to inference instead of poisoning maxBytes', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const pool = new Float32Array(64 * 32);
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      maxGlyphs: bad,
      fixedWidthPx: 100,
      fontSizePx: 20,
      target: pool,
      glyphProvider: digitProvider(),
      fontKeyId: 1,
      y: 14,
    });
    assert.ok(Number.isInteger(packer.maxGlyphs) && packer.maxGlyphs >= 1, `maxGlyphs=${bad} -> ${packer.maxGlyphs}`);
    assert.equal(packer.maxBytes, packer.maxGlyphs * TEX_STRIDE);
    const res = packer.update('12');
    assert.equal(res.count, 2, `update works with maxGlyphs=${bad}`);
    assert.equal(res.overflow, false);
  }
});

test('M1198 INV-2: explicit maxGlyphs <=0 is an empty slot (count 0, overflow), never a 1-glyph slot', () => {
  for (const bad of [0, -3]) {
    const pool = new Float32Array(64 * 32).fill(9);
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      maxGlyphs: bad,
      target: pool,
      glyphProvider: digitProvider(),
      fontKeyId: 1,
      fontSizePx: 12,
      y: 14,
    });
    assert.equal(packer.maxGlyphs, 0, `maxGlyphs=${bad} stays 0`);
    assert.equal(packer.maxBytes, 0);
    const res = packer.update('1');
    assert.equal(res.count, 0);
    assert.equal(res.overflow, true);
    assert.equal(res.needsLayout, true);
    assert.equal(res.tier, 2);
    assert.equal(pool[T_INDEX.A], 9, 'no glyph written into a zero-capacity slot');
    const again = packer.update('1');
    assert.equal(again.changed, false);
    assert.equal(again.overflow, true);
    assert.equal(again.tier, 2);
  }
});

test('M1198 INV-3: fontSizePx 0/negative never infers a giant slot from fixedWidthPx', () => {
  for (const bad of [0, -5]) {
    const pool = new Float32Array(64 * 32);
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      fixedWidthPx: 100,
      fontSizePx: bad,
      target: pool,
      glyphProvider: digitProvider(),
      fontKeyId: 1,
      y: 14,
    });
    // Inference denominator must stay >= 1px at its default scale, so a
    // zero/negative font size cannot blow the slot past the pool.
    assert.ok(packer.maxGlyphs <= 100, `fontSizePx=${bad} maxGlyphs=${packer.maxGlyphs} must stay pool-bounded`);
    assert.ok(packer.maxBytes <= pool.byteLength, 'inferred slot must fit the bound pool');
  }
});

test('M1198 INV-4: same-value short-circuit result carries the full visible/values key surface', () => {
  const pool = new Float32Array(64 * 32);
  const vis = new Uint16Array(64).fill(1);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 512,
    fixedWidthPx: 120,
    maxGlyphs: 4,
    target: { f32: pool, poolByteOffset: 0 },
    visibleU16: vis,
    visibleStartInstanceIndex: 4,
    visiblePoolByteOffset: 2,
    visibleViewByteBase: 2,
    glyphProvider: digitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });
  const first = packer.update('12');
  const same = packer.update('12');
  assert.equal(same.changed, false);
  for (const key of Object.keys(first)) {
    assert.ok(key in same, `short-circuit result missing key ${key} present on the full result`);
  }
  assert.deepEqual(same.visibleDirtyRanges, []);
  assert.deepEqual(same.visiblePoolDirtyRanges, []);
  assert.deepEqual(same.visibleDirtyByteRanges, []);
  assert.equal(same.visibleViewByteBase, first.visibleViewByteBase);
  assert.equal(same.visiblePoolByteOffset, first.visiblePoolByteOffset);
  assert.equal(same.valuesSnapshot.length, first.valuesSnapshot.length);
  assert.equal(same.count, first.count);
  assert.equal(same.kernelSteps, 0);
  assert.equal(same.measureTextCalls, 0);
});

test('M1198 INV-5: visible offsets are sanitized (bpe-aligned, non-negative) before any vis write', () => {
  // visibleViewByteBase: 3.7 floors to a 2B-aligned offset; the reported
  // base and the dirty ranges must agree with that sanitized base.
  {
    const pool = new Float32Array(64 * 32).fill(777);
    const vis = new Uint16Array(64).fill(1);
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 384,
      maxGlyphs: 4,
      target: { f32: pool, poolByteOffset: 0 },
      visibleU16: vis,
      visibleViewByteBase: 3.7,
      glyphProvider: digitProvider(),
      fontKeyId: 1,
      fontSizePx: 12,
      y: 14,
    });
    assert.equal(packer._visibleViewByteBase, 2);
    packer.update('1234');
    const shrink = packer.update('1');
    assert.equal(shrink.visibleViewByteBase, 2);
    assert.deepEqual(shrink.visibleDirtyRanges, [[10, 16]]);
    // Oracle replay in pool visible-buffer coordinates (visiblePoolByteOffset=0,
    // so pool bytes are array bytes): SET_VISIBLE over visiblePoolDirtyRanges
    // must reproduce the exact visible array. View coords differ only by the
    // sanitized viewByteBase shift.
    assert.deepEqual(shrink.visiblePoolDirtyRanges, [[8, 14]]);
    assert.deepEqual(
      shrink.visibleDirtyRanges.map(([s, e]) => [s - shrink.visibleViewByteBase, e - shrink.visibleViewByteBase]),
      shrink.visiblePoolDirtyRanges,
    );
    const oracle = new Uint16Array(64).fill(1);
    const ops = [];
    for (const [s, e] of shrink.visiblePoolDirtyRanges) {
      for (let b = s; b < e; b += 2) ops.push([SET_VISIBLE, b, vis[b / 2]]);
    }
    applySlotOps({ visible: oracle, poolByteOffset: 0, visiblePoolByteOffset: 0 }, ops, []);
    assert.deepEqual(Array.from(oracle), Array.from(vis));
  }
  // Negative / NaN / infinite offsets collapse to 0, never negative bases.
  for (const bad of [-16, NaN, Infinity]) {
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 384,
      maxGlyphs: 4,
      target: { f32: new Float32Array(64 * 32), poolByteOffset: 0 },
      visibleU16: new Uint16Array(64).fill(1),
      visibleViewByteBase: bad,
      visiblePoolByteOffset: bad,
      glyphProvider: digitProvider(),
      fontKeyId: 1,
      fontSizePx: 12,
      y: 14,
    });
    assert.equal(packer._visibleViewByteBase, 0, `visibleViewByteBase=${bad}`);
    assert.equal(packer._visiblePoolByteOffset, 0, `visiblePoolByteOffset=${bad}`);
    assert.ok(packer._visibleBaseInstance >= 0 && Number.isFinite(packer._visibleBaseInstance));
  }
  // visibleStartInstanceIndex is truncated to a non-negative integer.
  {
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 384,
      maxGlyphs: 4,
      target: { f32: new Float32Array(64 * 32), poolByteOffset: 0 },
      visibleU16: new Uint16Array(64).fill(1),
      visibleStartInstanceIndex: 2.9,
      glyphProvider: digitProvider(),
      fontKeyId: 1,
      fontSizePx: 12,
      y: 14,
    });
    assert.equal(packer._visibleBaseInstance, 2);
  }
});

test('M1198 INV-6: clearOnOverflow reports visible dirty in both view and pool coordinates', () => {
  const pool = new Float32Array(64 * 32).fill(777);
  const vis = new Uint16Array(64).fill(1);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 384,
    maxGlyphs: 4,
    clearOnOverflow: true,
    target: { f32: pool, poolByteOffset: 0 },
    visibleU16: vis,
    visibleStartInstanceIndex: 1,
    visiblePoolByteOffset: 2,
    visibleViewByteBase: 2,
    glyphProvider: digitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });
  packer.update('12');
  const res = packer.update('123456');
  assert.equal(res.overflow, true);
  assert.equal(res.count, 0);
  assert.deepEqual(Array.from(vis.subarray(0, 8)), [1, 1, 0, 0, 0, 0, 1, 1], 'whole slot visible cleared, neighbors intact');
  assert.ok(res.visibleDirtyRanges.length > 0, 'view-coord visible dirty reported');
  assert.ok(res.visiblePoolDirtyRanges.length > 0, 'pool-coord visible dirty reported');
  // View coords are pool coords shifted by (viewByteBase - visiblePoolByteOffset) === 0 here,
  // so both surfaces must cover exactly the cleared visible slots.
  assert.deepEqual(res.visiblePoolDirtyRanges, res.visibleDirtyRanges);
  for (const [s, e] of res.visibleDirtyRanges) {
    assert.equal(s % 2, 0);
    assert.equal(e % 2, 0);
    assert.ok(s >= 2 && e <= 2 + 4 * 2 + 2, 'cleared range stays inside the slot visible span');
  }
});

test('M1198 INV-7: updateViaSlotOps short-circuit clears lastSlotOpsDirtyRanges instead of leaving stale ranges', () => {
  const pool = new Float32Array(64 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    maxGlyphs: 4,
    target: pool,
    glyphProvider: digitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });
  packer.updateViaSlotOps('12');
  assert.ok(packer.lastSlotOpsDirtyRanges.length > 0);
  const same = packer.updateViaSlotOps('12');
  assert.equal(same.changed, false);
  assert.deepEqual(packer.lastSlotOpsDirtyRanges, [], 'no ops applied => no stale dirty ranges');
});

test('M1198 INV-8: strictHeight overflow survives clearOnOverflow with its reason intact', () => {
  const pool = new Float32Array(64 * 32).fill(777);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedHeightPx: 30,
    strictHeight: true,
    clearOnOverflow: true,
    maxGlyphs: 8,
    lineHeightPx: 20,
    target: pool,
    glyphProvider: digitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });
  packer.update('12');
  assert.equal(pool[T_INDEX.A], 1);
  const res = packer.update('1\n2\n3');
  assert.equal(res.overflow, true);
  assert.equal(res.needsLayout, true);
  assert.equal(res.tier, 2);
  assert.equal(res.reason, 'height-overflow', 'height reason must not be masked by the clear path');
  assert.equal(res.count, 0);
  assert.equal(pool[T_INDEX.A], 0, 'slot cleared on overflow');
  const same = packer.update('1\n2\n3');
  assert.equal(same.changed, false);
  assert.equal(same.reason, 'height-overflow');
  assert.equal(same.tier, 2);
});

test('M1198 INV-9: hostile option getters surface as TypeError, never raw getter errors', () => {
  const evilF32 = {};
  Object.defineProperty(evilF32, 'f32', { get() { throw new TypeError('evil-f32'); } });
  assert.throws(
    () => createTextSlotPacker({ slotByteOffsetInPool: 0, maxGlyphs: 4, target: evilF32, glyphProvider: digitProvider() }),
    (err) => err instanceof TypeError && /expected Float32Array/.test(err.message),
  );

  const evilPool = { f32: new Float32Array(64 * 32) };
  Object.defineProperty(evilPool, 'poolByteOffset', { get() { throw new RangeError('evil-pool'); } });
  let evilPoolPacker;
  assert.doesNotThrow(() => {
    evilPoolPacker = createTextSlotPacker({ slotByteOffsetInPool: 0, maxGlyphs: 4, target: evilPool, glyphProvider: digitProvider(), fontKeyId: 1, fontSizePx: 12, y: 14 });
  });
  assert.equal(evilPoolPacker.update('1').count, 1, 'unreadable poolByteOffset falls back to a full-pool view');

  const evilSlot = { maxGlyphs: 4, glyphProvider: digitProvider() };
  Object.defineProperty(evilSlot, 'slotByteOffsetInPool', { get() { throw new Error('evil-slot'); } });
  assert.throws(
    () => createTextSlotPacker(evilSlot),
    (err) => err instanceof TypeError && /options object is required/.test(err.message),
  );
});

test('M1198 INV-10: GlyphAtlasTable provider still packs digits through the hardened slot packer', () => {
  const table = new GlyphAtlasTable({ capacity: 64, atlasWidth: 256, atlasHeight: 256 });
  const advances = new Map();
  for (let d = 0; d < 10; d += 1) {
    const cp = 0x30 + d;
    advances.set(cp, 10);
    table.register({
      fontKeyId: 1, codePoint: cp, sizeBucketPx: 0,
      u0: (d * 20) / 256, v0: 0, spanU: 16 / 256, spanV: 22 / 256,
      widthPx: 16, heightPx: 22, bearingX: -1, bearingY: -16, advance: 10,
      texWidth: 256, texHeight: 256,
    });
  }
  table.registerAdvances(1, advances);
  const pool = new Float32Array(32 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: pool,
    glyphProvider: table,
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
  });
  const res = packer.update('42');
  assert.equal(res.count, 2);
  assert.equal(res.overflow, false);
  assert.equal(res.tier, 1);
  assert.equal(res.reason, 'ok');
  assert.equal(pool[T_INDEX.A], 1);
  const same = packer.update('42');
  assert.equal(same.changed, false);
  assert.deepEqual(same.dirtyRanges, []);
  assert.equal(same.count, 2);
});
