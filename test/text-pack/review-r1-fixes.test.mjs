import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { packTextRun, diffGlyphInstances } from '../../src/text-pack/pack-text-slots.mjs';
import { GlyphAtlasTable } from '../../src/text-pack/glyph-atlas-index.mjs';
import { applySlotOps, mergeDirtyRanges, SET_VISIBLE } from '../../src/ir/slots.mjs';

function basicDigitProvider() {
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

test('P1-1: same-value short circuit preserves last overflow/needsLayout/tier for maxGlyphs, maxWidthPx and recovers to L1', () => {
  const pool = new Float32Array(64 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 4,
    target: pool,
    glyphProvider: basicDigitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });

  const first = packer.update('123456');
  assert.equal(first.overflow, true);
  assert.equal(first.needsLayout, true);
  assert.equal(first.tier, 2);

  const second = packer.update('123456');
  assert.equal(second.changed, false);
  assert.deepEqual(second.dirtyRanges, []);
  assert.equal(second.overflow, first.overflow);
  assert.equal(second.needsLayout, first.needsLayout);
  assert.equal(second.tier, first.tier);
  assert.equal(second.overflow, true);
  assert.equal(second.tier, 2);
  assert.equal(second.reason, first.reason);

  const third = packer.update('123456');
  assert.equal(third.overflow, true);
  assert.equal(third.tier, 2);

  const recovered = packer.update('12');
  assert.equal(recovered.changed, true);
  assert.equal(recovered.overflow, false);
  assert.equal(recovered.needsLayout, false);
  assert.equal(recovered.tier, 1);
  const recoveredSame = packer.update('12');
  assert.equal(recoveredSame.changed, false);
  assert.equal(recoveredSame.tier, 1);
  assert.equal(recoveredSame.overflow, false);

  const packerW = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 100,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: new Float32Array(64 * 32),
    glyphProvider: basicDigitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });
  const w1 = packerW.update('12345', { maxWidthPx: 25 });
  assert.equal(w1.overflow, true);
  assert.equal(w1.tier, 2);
  assert.equal(w1.reason, 'max-width-exceeded');
  const w2 = packerW.update('12345', { maxWidthPx: 25 });
  assert.equal(w2.changed, false);
  assert.deepEqual(w2.dirtyRanges, []);
  assert.equal(w2.overflow, true);
  assert.equal(w2.needsLayout, true);
  assert.equal(w2.tier, 2);
  assert.equal(w2.reason, 'max-width-exceeded');
});

test('P1-2: visibleU16 / target.visible with slotByteOffsetInPool=512 clears only this slot tail and records visible dirty bytes', () => {
  for (const wrapMode of ['visible', 'visibleU16', 'views.u16']) {
    const vis = new Uint16Array(64).fill(1);
    const f32 = new Float32Array(64 * 32);
    const target = { f32, poolByteOffset: 0 };
    if (wrapMode === 'visible') target.visible = vis;
    else if (wrapMode === 'visibleU16') target.visibleU16 = vis;
    else target.views = { u16: vis };

    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 512, // instance index 4
      fixedWidthPx: 120,
      fixedHeightPx: 30,
      maxGlyphs: 4,
      target,
      glyphProvider: basicDigitProvider(),
      fontKeyId: 1,
      fontSizePx: 12,
      y: 14,
    });

    const full = packer.update('1234');
    for (let i = 0; i < 10; i += 1) assert.equal(vis[i], 1, `${wrapMode}: all vis[0..9] still 1 after writing 4 glyphs`);
    assert.deepEqual(full.visibleDirtyRanges, [], 'writing already-1 visible values produces no extra visible dirty bytes');

    const shrink = packer.update('1');
    assert.equal(vis[0], 1);
    for (let i = 1; i <= 4; i += 1) assert.equal(vis[i], 1, `${wrapMode}: neighbor visible slots [1..4] must remain 1`);
    assert.equal(vis[4], 1, 'active glyph index 4 (pool instance 4) stays 1');
    assert.deepEqual(Array.from(vis.subarray(5, 8)), [0, 0, 0], 'tail vis[5],vis[6],vis[7] cleared to 0');
    assert.equal(vis[8], 1, 'next slot vis[8] untouched');

    assert.ok(shrink.visibleDirtyRanges.length > 0, 'visibleDirtyRanges non-empty when vis changes');
    // Oracle SET_VISIBLE replay using the exact src/ir/slots.mjs semantics:
    const oracle = new Uint16Array(64).fill(1);
    const ops = [];
    for (const [s, e] of shrink.visibleDirtyRanges) {
      for (let b = s; b < e; b += 2) ops.push([SET_VISIBLE, b, vis[b / 2]]);
    }
    applySlotOps({ visible: oracle, poolByteOffset: 0, visiblePoolByteOffset: 0 }, ops, []);
    assert.deepEqual(Array.from(oracle), Array.from(vis), `${wrapMode}: applySlotOps SET_VISIBLE over visibleDirtyRanges reproduces vis`);

    const grow = packer.update('123');
    assert.deepEqual(Array.from(vis.subarray(0, 10)), [1, 1, 1, 1, 1, 1, 1, 0, 1, 1], '0->1 restore only touches slots 5 and 6');
    assert.ok(grow.visibleDirtyRanges.length > 0, '0->1 restore records visibleDirtyRanges');

    const oracleGrow = new Uint16Array(64).fill(1);
    for (let i = 5; i < 8; i += 1) oracleGrow[i] = 0;
    const opsGrow = [];
    for (const [s, e] of grow.visibleDirtyRanges) {
      for (let b = s; b < e; b += 2) opsGrow.push([SET_VISIBLE, b, vis[b / 2]]);
    }
    applySlotOps({ visible: oracleGrow, poolByteOffset: 0, visiblePoolByteOffset: 0 }, opsGrow, []);
    assert.deepEqual(Array.from(oracleGrow), Array.from(vis), '0->1 restore visibleDirtyRanges replay matches');

    // Idempotent short-circuit after stable update emits empty visible dirty ranges too.
    const same = packer.update('123');
    assert.equal(same.changed, false);
    assert.deepEqual(same.visibleDirtyRanges, []);
  }

  // Sub-view case: explicit visiblePoolByteOffset = 512 (2 bytes/instance) means vis[0] corresponds to pool instance 256? Wait:
  // visiblePoolByteOffset in applySlotOps is visible-buffer byte offset for index 0, NOT pool instance index.
  // Test explicit visibleStartInstanceIndex = 4 for a sub-view slice of pool instances starting at instance 4.
  const visSub = new Uint16Array(16).fill(1);
  const subPacker = createTextSlotPacker({
    slotByteOffsetInPool: 512,
    fixedWidthPx: 120,
    fixedHeightPx: 30,
    maxGlyphs: 4,
    target: { f32: new Float32Array(64 * 32), poolByteOffset: 0 },
    visibleU16: visSub,
    visibleStartInstanceIndex: 4,
    glyphProvider: basicDigitProvider(),
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });
  subPacker.update('1234');
  subPacker.update('1');
  assert.deepEqual(Array.from(visSub.subarray(0, 6)), [1, 0, 0, 0, 1, 1], 'explicit visibleStartInstanceIndex maps pool instance 4 -> visSub[0]');
});

test('P2-1: update overrides geometry/lineHeight/fontKeyId/bucket enter short-circuit signature and cache keys do not mix fonts or buckets', () => {
  const provider = {
    advanceTable: new Map([[49, 10], [50, 10]]),
    getCharAdvance: (fk, cp) => (fk === 2 ? 20 : 10),
    getGlyph: (fk, cp, bucket) => ({
      u0: fk === 2 ? 0.7 : (bucket === 80 ? 0.4 : 0.1),
      v0: 0, spanU: 0.05, spanV: 0.05,
      widthPx: 8, heightPx: 14, bearingX: 1, bearingY: -12,
      advance: fk === 2 ? 20 : 10,
      atlasPage: fk === 2 ? 3 : 0,
    }),
  };
  const pool = new Float32Array(64 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 120,
    fixedHeightPx: 30,
    maxGlyphs: 8,
    target: pool,
    glyphProvider: provider,
    fontKeyId: 1,
    fontSizePx: 12,
    y: 14,
  });

  const g0 = packer.update('12', { x: 10 });
  const g1 = packer.update('12', { x: 50 });
  assert.equal(g0.changed, true);
  assert.equal(g1.changed, true, 'changing x override must not short-circuit');
  assert.equal(g1.valuesSnapshot[0], 51, 'new x0 = x(50) + penX(0) + bearingX(1)');
  assert.equal(pool[0], 51, 'pool actually updated to new x');
  assert.ok(g1.dirtyRanges.length > 0);

  const ml0 = packer.update('1\n2', { x: 50, lineHeightPx: 20 });
  const ml1 = packer.update('1\n2', { x: 50, lineHeightPx: 40 });
  assert.equal(ml0.changed, true);
  assert.equal(ml1.changed, true, 'changing lineHeightPx on multi-line text must update line 2 baseline y');
  assert.equal(ml1.valuesSnapshot[32 + 1], ml0.valuesSnapshot[32 + 1] + 20, 'line 2 y0 shifted by lineHeightPx delta 20');
  assert.equal(ml0.valuesSnapshot[32 + 1], 22);
  assert.equal(ml1.valuesSnapshot[32 + 1], 42);
  assert.equal(packer.update('1\n2', { x: 50, lineHeightPx: 40 }).changed, false, 'same overrides short-circuit cleanly');

  const singleLh = packer.update('12', { x: 50, lineHeightPx: 18 });
  const singleLh2 = packer.update('12', { x: 50, lineHeightPx: 44 });
  assert.equal(singleLh2.pack.lineHeightPx, 44, 'override lineHeightPx recorded in full pack result');

  const fk1 = packer.update('12', { fontKeyId: 2, x: 50 });
  assert.equal(fk1.changed, true, 'switching fontKeyId override triggers update');
  assert.equal(fk1.valuesSnapshot[24], 3, 'texLayer uses fontKeyId=2 atlasPage 3');
  assert.ok(Math.abs(fk1.valuesSnapshot[4] - 0.7) < 1e-6, 'UV uses fontKeyId=2 record');

  // Font advance override must also affect spacing of glyph 2 (x1 of glyph 2 moves with advance 20).
  assert.equal(fk1.valuesSnapshot[32], 50 + 20 + 1, 'second glyph pen uses fontKeyId=2 advance=20');

  // Bucket override: sizeBucketPx:80 vs explicit sizeBucketPx:80 same value short circuits, different bucket re-queries.
  const b0 = packer.update('1', { fontKeyId: 1, sizeBucketPx: 80 });
  const bSame = packer.update('1', { fontKeyId: 1, sizeBucketPx: 80 });
  const bOther = packer.update('1', { fontKeyId: 1, sizeBucketPx: 40 });
  assert.equal(bSame.changed, false);
  assert.equal(bOther.changed, true);
  assert.ok(Math.abs(bOther.valuesSnapshot[4] - 0.1) < 1e-6);
  assert.ok(b0.valuesSnapshot[4] !== bOther.valuesSnapshot[4]);
});

test('P2-2: diffGlyphInstances(prevRun, nextRun) on shared live pool reports real changes, ranges and dirty bytes', () => {
  const provider = {
    advanceTable: new Map([[49, 10], [50, 10], [51, 10], [52, 10], [53, 10], [54, 10]]),
    getGlyph: (fk, cp) => ({ u0: (cp % 10) * 0.05, v0: 0, spanU: 0.04, spanV: 0.05, widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 10, atlasPage: 0 }),
  };
  const pool = new Float32Array(32 * 32);
  const prev = packTextRun({ text: '123', x: 0, y: 10, fontSizePx: 12 }, provider, { targetF32: pool, startInstanceIndex: 2 });
  const next = packTextRun({ text: '456', x: 0, y: 10, fontSizePx: 12 }, provider, { targetF32: pool, startInstanceIndex: 2 });
  assert.equal(prev.view.buffer, next.view.buffer, 'both runs share live targetF32 subarray memory');
  const d = diffGlyphInstances(prev, next);
  assert.equal(d.changed, true);
  assert.deepEqual(d.ranges, [[0, 3]]);
  assert.equal(d.dirtyByteRanges.length, 1);
  assert.deepEqual(d.dirtyByteRanges[0], [2 * 128, 5 * 128]);

  // Also verify independent prevRun snapshots compare by valuesSnapshot when slots are identical.
  const sameNext = packTextRun({ text: '456', x: 0, y: 10, fontSizePx: 12 }, provider, { targetF32: pool, startInstanceIndex: 2 });
  const dSame = diffGlyphInstances(next, sameNext);
  assert.equal(dSame.changed, false, 'second write of identical values into same pool reports no byte changes');
  assert.deepEqual(dSame.ranges, []);

  // Comparing against an older run snapshot (prev was not the immediate previous write):
  const a = packTextRun({ text: '123', x: 0, y: 10, fontSizePx: 12 }, provider, { targetF32: pool, startInstanceIndex: 2 });
  const mid = packTextRun({ text: '456', x: 0, y: 10, fontSizePx: 12 }, provider, { targetF32: pool, startInstanceIndex: 2 });
  void mid;
  const c = packTextRun({ text: '423', x: 0, y: 10, fontSizePx: 12 }, provider, { targetF32: pool, startInstanceIndex: 2 });
  const dOld = diffGlyphInstances(a, c);
  assert.equal(dOld.changed, true, 'diffing an older snapshot a vs current c uses valuesSnapshot comparison');
  assert.deepEqual(dOld.ranges, [[0, 1]], 'only glyph 0 differs between 123 and 423');
  assert.deepEqual(dOld.byteRanges[0], { start: 2 * 128, end: 3 * 128 });
});

test('P2-3: allowPageSwitch:false never switches pages, and fixed UV records never change physical atlasPage when full', () => {
  const table = new GlyphAtlasTable({ capacity: 16, pageCapacity: 1, maxPages: 4 });
  const first = table.register({ fontKeyId: 1, codePoint: 65, atlasPage: 0, u0: 0.1, v0: 0.1, spanU: 0.05, spanV: 0.05, widthPx: 10, heightPx: 12, advance: 10 });
  assert.equal(first.ok, true);
  const second = table.register({ fontKeyId: 1, codePoint: 66, atlasPage: 0, allowPageSwitch: false, u0: 0.2, v0: 0.1, spanU: 0.05, spanV: 0.05, widthPx: 10, heightPx: 12, advance: 10 });
  assert.equal(second.ok, false);
  assert.equal(second.overflow, true);
  assert.equal(second.pageSwitched, false);
  assert.equal(table.pageCount(1), 0, 'page 1 got no entry when allowPageSwitch:false');

  // Also without explicit atlasPage when allowPageSwitch:false:
  const third = table.register({ fontKeyId: 1, codePoint: 67, allowPageSwitch: false, u0: 0.3, widthPx: 10, heightPx: 12, advance: 10 });
  assert.equal(third.ok, false);
  assert.equal(table.pageCount(1), 0);

  // Explicit fixed UV on page 0 (without allowPageSwitch:false) full page must not rewrite its atlasPage to page 1:
  const fixedTable = new GlyphAtlasTable({ capacity: 16, pageCapacity: 1, maxPages: 4 });
  fixedTable.register({ fontKeyId: 1, codePoint: 65, atlasPage: 0, u0: 0.1, v0: 0.1, spanU: 0.05, spanV: 0.05, widthPx: 10, heightPx: 12, advance: 10 });
  const fixedFull = fixedTable.register({ fontKeyId: 1, codePoint: 66, atlasPage: 0, u0: 0.2, v0: 0.1, spanU: 0.05, spanV: 0.05, widthPx: 10, heightPx: 12, advance: 10 });
  assert.equal(fixedFull.ok, false, 'fixed explicit-page UV is not moved to another physical page');
  assert.equal(fixedTable.pageCount(1), 0);

  // glyphSource returning UVs already rasterized on physical page 0:
  const gsTable = new GlyphAtlasTable({
    capacity: 16,
    pageCapacity: 1,
    maxPages: 4,
    glyphSource(fontKeyId, codePoint) {
      return {
        glyphId: codePoint, codePoint,
        u0: 0.2, v0: 0.3, u1: 0.25, v1: 0.38,
        widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 11,
        atlasPage: 0,
      };
    },
  });
  gsTable.register({ fontKeyId: 1, codePoint: 65, atlasPage: 0, u0: 0.1, widthPx: 10, heightPx: 12, advance: 10 });
  assert.equal(gsTable.pageCount(0), 1, 'logical page 0 is at pageCapacity=1');
  const recB = gsTable.resolveFromGlyphSource(1, 66, 0);
  assert.ok(recB, 'external physical-page UV record still registered in index without moving texture page');
  assert.equal(recB.atlasPage, 0, 'physical atlasPage stays 0, never rewritten to page 1');
  assert.equal(recB.u0, 0.2, 'UV u0 still 0.2 belongs to physical page 0');
  assert.equal(gsTable.pageCount(1), 0);

  // packTextRun directly driven by glyphSource records on page 0 must emit texLayer=0 and texBinding=0:
  const directSource = (fk, cp) => ({
    glyphId: cp, u0: 0.2, v0: 0.3, spanU: 0.05, spanV: 0.08,
    widthPx: 10, heightPx: 12, bearingX: 0, bearingY: -10, advance: 11, atlasPage: 0,
  });
  const packed = packTextRun({ text: 'AB', fontKeyId: 1, fontSizePx: 12 }, {
    advanceTable: new Map([[65, 11], [66, 11]]),
    getGlyph: directSource,
  });
  assert.deepEqual(Array.from(packed.atlasPagesView), [0, 0]);
  for (const k of packed.batchKeys) assert.equal(k.word2 & 0xffff, 0);
});

test('P2-4: GlyphAtlasTable sizeBucketOf(fontSizePx) integrates directly with packTextRun and createTextSlotPacker with zero miss', () => {
  const table = new GlyphAtlasTable({ capacity: 32, atlasWidth: 256, atlasHeight: 256 });
  for (let d = 0; d < 10; d += 1) {
    table.register({
      fontKeyId: 1,
      codePoint: 48 + d,
      fontSizePx: 20,
      u0: d * 0.05,
      v0: 0.1,
      spanU: 0.04,
      spanV: 0.08,
      widthPx: 10,
      heightPx: 16,
      bearingX: 1,
      bearingY: -14,
      advance: 11,
      atlasPage: 0,
    });
  }
  assert.equal(table.sizeBucketOf(20), 40);
  assert.ok(table.lookup(1, 49, 40), 'records stored under bucket 40');

  let measureTextCalls = 0;
  table.measureText = () => { measureTextCalls += 1; throw new Error('no measureText'); };

  const pr = packTextRun({ text: '123', fontKeyId: 1, fontSizePx: 20, y: 18 }, table);
  assert.equal(pr.count, 3);
  assert.equal(pr.missingGlyph, false);
  assert.equal(pr.missingAdvance, false);
  assert.equal(pr.overflow, false);
  assert.equal(pr.tier, 1);
  assert.equal(pr.reason, 'ok');
  assert.ok(pr.sizeBucketPx !== 0, 'derived sizeBucketPx from provider.sizeBucketOf(20)');
  assert.ok(Math.abs(pr.view[4] - 0.05) < 1e-6, 'glyph 1 UV u0 from sizeBucket 40 record');

  // Explicit sizeBucketPx still respected (explicit 0 overrides sizeBucketOf when table also has bucket 0):
  table.register({ fontKeyId: 1, codePoint: 49, sizeBucketPx: 0, u0: 0.9, spanU: 0.04, spanV: 0.08, widthPx: 10, heightPx: 16, bearingX: 1, bearingY: -14, advance: 11, atlasPage: 0 });
  const prExplicitZero = packTextRun({ text: '1', fontKeyId: 1, fontSizePx: 20, sizeBucketPx: 0 }, table);
  assert.ok(Math.abs(prExplicitZero.view[4] - 0.9) < 1e-6, 'explicit sizeBucketPx:0 respected');

  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 128,
    fixedWidthPx: 120,
    fixedHeightPx: 28,
    maxGlyphs: 8,
    fontSizePx: 20,
    fontKeyId: 1,
    y: 18,
    target: new Float32Array(32 * 32),
    glyphProvider: table,
  });
  for (let i = 0; i < 200; i += 1) {
    const r = packer.update(String(i % 10) + ((i + 3) % 10));
    assert.equal(r.overflow, false);
    assert.equal(r.needsLayout, false);
    assert.equal(r.tier, 1);
    assert.equal(r.reason, 'ok');
    assert.equal(r.count, 2);
  }
  assert.equal(measureTextCalls, 0);

  // Sanity: mergeDirtyRanges import smoke
  assert.deepEqual(mergeDirtyRanges([[0, 2], [2, 4]]), [[0, 4]]);
});
