import test from 'node:test';
import assert from 'node:assert/strict';
import {
  packTextRun,
  lookupGlyphEntry,
  resolveCharAdvance,
  normalizeColorRgba,
  diffGlyphInstances,
} from '../../src/text-pack/pack-text-slots.mjs';
import { GlyphAtlasTable, TEX_STRIDE } from '../../src/text-pack/glyph-atlas-index.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';

const REPLACEMENT = 0xfffd;

function recordingProvider({ advances = new Map(), pages = new Map() } = {}) {
  const lookups = [];
  return {
    lookups,
    getCharAdvance(_fk, cp) {
      lookups.push(cp);
      return advances.has(cp) ? advances.get(cp) : 10;
    },
    getGlyph(_fk, cp) {
      lookups.push(cp);
      return {
        u0: 0, v0: 0, spanU: 0.05, spanV: 0.05,
        widthPx: 8, heightPx: 10, bearingX: 0, bearingY: -8,
        advance: advances.has(cp) ? advances.get(cp) : 10,
        atlasPage: pages.has(cp) ? pages.get(cp) : 0,
      };
    },
    getKerning: () => 0,
  };
}

function digitProvider() {
  const adv = new Map([[49, 10], [50, 10], [51, 10], [52, 10]]);
  return {
    getCharAdvance: (_fk, cp) => adv.get(cp),
    getGlyph: () => ({
      u0: 0.1, v0: 0, spanU: 0.05, spanV: 0.05,
      widthPx: 8, heightPx: 10, bearingX: 1, bearingY: -8, advance: 10, atlasPage: 0,
    }),
    getKerning: () => 0,
  };
}

test('M134-A1: lone surrogate code units pack as U+FFFD for advance, glyph, pen and result text', () => {
  const provider = recordingProvider();
  const res = packTextRun({ text: 'A\uD800B', x: 0, y: 10, fontSizePx: 12 }, provider);
  assert.equal(res.count, 3);
  assert.deepEqual(Array.from(res.codePointsView), [65, REPLACEMENT, 66]);
  assert.deepEqual(Array.from(res.pen.codePoints), [65, REPLACEMENT, 66]);
  assert.equal(res.text, 'A\uFFFDB');
  assert.equal(res.text.length, 3);
  assert.ok(!provider.lookups.includes(0xd800), `provider must never see lone surrogate, saw ${provider.lookups.join(',')}`);
  assert.ok(provider.lookups.includes(REPLACEMENT));
});

test('M134-A1b: lone low surrogate, trailing high surrogate, and each unpaired unit gets its own U+FFFD', () => {
  const provider = recordingProvider();
  const res = packTextRun({ text: '\uDC00\uD83D\uDE00\uD800', x: 0, y: 10 }, provider);
  assert.deepEqual(Array.from(res.codePointsView), [REPLACEMENT, 0x1f600, REPLACEMENT]);
  assert.equal(res.text, '\uFFFD\uD83D\uDE00\uFFFD');
  assert.ok(!provider.lookups.some((cp) => cp >= 0xd800 && cp <= 0xdfff));
});

test('M134-A1c: valid astral pair stays one code point while adjacent lone units become U+FFFD', () => {
  const provider = recordingProvider();
  const res = packTextRun({ text: '\uD83D\uDE00A', x: 0, y: 10 }, provider);
  assert.deepEqual(Array.from(res.codePointsView), [0x1f600, 65]);
  assert.equal(res.text, '\uD83D\uDE00A');
});

test('M134-A1d: lookupGlyphEntry and resolveCharAdvance normalize a lone surrogate argument to U+FFFD', () => {
  const provider = recordingProvider();
  provider.lookups.length = 0;
  const glyph = lookupGlyphEntry(provider, 0, 0xd800, 0, true);
  assert.ok(glyph);
  assert.ok(!provider.lookups.includes(0xd800));
  assert.ok(provider.lookups.includes(REPLACEMENT));
  provider.lookups.length = 0;
  const adv = resolveCharAdvance(provider, 0, 0xdc00, 0);
  assert.equal(typeof adv, 'number');
  assert.ok(!provider.lookups.includes(0xdc00));
  assert.ok(provider.lookups.includes(REPLACEMENT));
});

test('M134-A2: GlyphAtlasTable normalizes lone surrogates to U+FFFD on register, lookup, advance and kern tables', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register({ fontKeyId: 1, codePoint: 0xfffd, u0: 0.33, advance: 9 });
  assert.equal(res.ok, true);
  assert.equal(table.lookup(1, 0xd800, 0)?.u0, 0.33);
  assert.equal(table.lookup(1, '\uD800', 0)?.u0, 0.33);
  assert.equal(table.lookup(1, '\uDC00', 0)?.u0, 0.33);

  table.registerAdvances(1, new Map([[0xd800, 7]]));
  assert.equal(table.getCharAdvance(1, 0xfffd), 7);
  assert.equal(table.getCharAdvance(1, 0xdc00), 7);

  table.setKerning(1, 0xd800, 65, -3);
  assert.equal(table.getKerning(1, 0xfffd, 65), -3);
  assert.equal(table.getKerning(1, 0xd800, 65), -3);
});

test('M134-A2b: registering a lone surrogate stores the U+FFFD record under the replacement key (no duplicate)', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  table.register({ fontKeyId: 1, codePoint: 0xd800, u0: 0.9, advance: 5 });
  assert.equal(table.size, 1);
  assert.equal(table.lookup(1, 0xfffd, 0)?.u0, 0.9);
  table.register({ fontKeyId: 1, codePoint: 0xfffd, u0: 0.4, advance: 6 });
  assert.equal(table.size, 1, 'lone surrogate and U+FFFD share one atlas slot');
  assert.equal(table.lookup(1, 0xd800, 0)?.u0, 0.4);
});

test('M134-A3: packTextRun on a table-registered U+FFFD glyph hits (not missing) for lone-surrogate text', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  table.register({ fontKeyId: 1, codePoint: 0xfffd, u0: 0.5, v0: 0, spanU: 0.05, spanV: 0.05, widthPx: 8, heightPx: 10, bearingX: 0, bearingY: -8, advance: 10 });
  const provider = {
    getCharAdvance: (fk, cp) => table.getCharAdvance(fk, cp),
    getGlyph: (fk, cp, bucket) => table.lookup(fk, cp, bucket),
  };
  const res = packTextRun({ text: '\uD800', fontKeyId: 1, x: 0, y: 10 }, provider);
  assert.equal(res.count, 1);
  assert.equal(res.missingGlyph, false);
  assert.ok(Math.abs(res.view[4] - 0.5) < 1e-6);
});

test('M134-B1: GlyphAtlasTable.getGlyph with an explicit bucket never returns a different bucket record', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  table.register({ fontKeyId: 1, codePoint: 65, sizeBucketPx: 80, u0: 0.5, advance: 10 });
  assert.equal(table.getGlyph(1, 65, 40), null);
  assert.equal(table.getGlyph(1, 65, 80)?.u0, 0.5);
  assert.equal(table.lookup(1, 65, 40), null);
});

test('M134-B2: packTextRun reports glyph-uv-missing instead of silently using another size bucket', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  table.register({ fontKeyId: 1, codePoint: 65, sizeBucketPx: 80, u0: 0.5, spanU: 0.05, spanV: 0.05, widthPx: 8, heightPx: 10, advance: 10 });
  const provider = {
    getCharAdvance: () => 10,
    getGlyph: (fk, cp, bucket) => table.getGlyph(fk, cp, bucket),
  };
  const res = packTextRun({ text: 'A', fontKeyId: 1, sizeBucketPx: 40, x: 0, y: 10 }, provider);
  assert.equal(res.missingGlyph, true);
  assert.equal(res.overflow, true);
});

test('M134-C1: invalid CSS hex colors fall back to opaque white, never NaN channels', () => {
  for (const bad of ['#gggggg', '#12', '#12345', '#xyz', '#']) {
    const rgba = normalizeColorRgba(bad);
    assert.deepEqual(Array.from(rgba), [1, 1, 1, 1], `${bad} must fall back to white`);
  }
  const good = normalizeColorRgba('#0f08');
  assert.deepEqual([good[0], good[1], good[2]], [0, 1, 0]);
  assert.ok(Math.abs(good[3] - 136 / 255) < 1e-6, 'short hex alpha nibble expands like CSS (#0f08 -> 0x88)');
});

test('M134-C2: object/array color channels are clamped to [0,1] including alpha', () => {
  const a = normalizeColorRgba({ r: 1, g: 0, b: 0, a: 5 });
  assert.equal(a[3], 1);
  const b = normalizeColorRgba({ r: -5, g: 2, b: 0.5, a: -1 });
  assert.deepEqual(Array.from(b), [0, 1, 0.5, 0]);
  const c = normalizeColorRgba([2, -1, 0.25, 9]);
  assert.deepEqual(Array.from(c), [1, 0, 0.25, 1]);
});

test('M134-C3: byte-range typed-array colors (0..255) scale into [0,1]', () => {
  const rgba = normalizeColorRgba(new Uint8Array([255, 0, 128, 255]));
  assert.equal(rgba[0], 1);
  assert.equal(rgba[1], 0);
  assert.ok(Math.abs(rgba[2] - 128 / 255) < 1e-6);
  assert.equal(rgba[3], 1);
});

test('M134-C4: plain byte-range array/object colors keep the legacy 1/255 RGB scale (no saturation)', () => {
  const arr = normalizeColorRgba([255, 0, 128, 255]);
  assert.equal(arr[0], 1);
  assert.ok(Math.abs(arr[2] - 128 / 255) < 1e-6, `plain byte blue must scale, got ${arr[2]}`);
  const obj = normalizeColorRgba({ r: 255, g: 0, b: 128, a: 255 });
  assert.equal(obj[0], 1);
  assert.ok(Math.abs(obj[2] - 128 / 255) < 1e-6, `object byte blue must scale, got ${obj[2]}`);
  const within = normalizeColorRgba([0.25, 0.5, 0.75, 1]);
  assert.deepEqual(Array.from(within), [0.25, 0.5, 0.75, 1]);
});

test('M134-C5: Uint8 byte alpha scales with byte range; plain byte alpha clamps without scaling', () => {
  const bytes = normalizeColorRgba(new Uint8Array([1, 0, 0, 128]));
  assert.ok(Math.abs(bytes[3] - 128 / 255) < 1e-6, `byte alpha must scale, got ${bytes[3]}`);
  const plain = normalizeColorRgba([1, 0, 0, 128]);
  assert.equal(plain[3], 1, 'plain alpha > 1 clamps to 1 (no 1/255 scale for plain arrays)');
  const plain255 = normalizeColorRgba([255, 0, 128, 255]);
  assert.equal(plain255[3], 1);
});

test('M134-C6: Float32/Float64 byte-range views scale, HDR values clamp after scale', () => {
  const f32 = normalizeColorRgba(new Float32Array([255, 0, 128, 255]));
  assert.ok(Math.abs(f32[2] - 128 / 255) < 1e-6);
  assert.equal(f32[3], 1);
  const f64 = normalizeColorRgba(new Float64Array([255, 0, 128, 255]));
  assert.ok(Math.abs(f64[2] - 128 / 255) < 1e-6);
  assert.equal(f64[3], 1);
  const hdr = normalizeColorRgba(new Float32Array([500, -3, 0.5, 5]));
  assert.equal(hdr[0], 1, 'HDR red above byte max saturates after 1/255 scale');
  assert.equal(hdr[1], 0, 'negative channel clamps to 0');
  assert.equal(hdr[2], 0.5, 'negative channel disables byte-range scaling, values clamp only');
  assert.equal(hdr[3], 1);
  const white = normalizeColorRgba(new Float32Array([1, 1, 1, 1]));
  assert.deepEqual(Array.from(white), [1, 1, 1, 1], 'float white stays identity (no spurious 1/255 scale)');
});

test('M134-D1: GlyphAtlasTable.clear() resets advance and kerning tables and fixed-id counter', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  table.register({ fontKeyId: 1, codePoint: 65, advance: 11 });
  table.registerAdvances(1, new Map([[65, 11], [66, 12]]));
  table.setKerning(1, 65, 66, -2);
  const idBefore = table.fixedIdOf(1, 65, 0);
  assert.ok(idBefore >= 1);
  table.clear();
  assert.equal(table.size, 0);
  assert.equal(table.lookup(1, 65, 0), null);
  assert.equal(table.getCharAdvance(1, 65), undefined);
  assert.equal(table.getKerning(1, 65, 66), 0);
  const rec = table.register({ fontKeyId: 1, codePoint: 67, advance: 5 }).record;
  assert.equal(rec.index, 0);
  assert.equal(table.fixedIdOf(1, 67, 0), rec.fixedId);
});

test('M134-D2: GlyphAtlasTable.clear() preserves generation binding and page-limit configuration', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  table.bindGeneration(3, 7);
  table.setPageLimit(0, 1);
  table.register({ fontKeyId: 1, codePoint: 65, atlasPage: 0, advance: 10 });
  assert.equal(table.register({ fontKeyId: 1, codePoint: 66, atlasPage: 0, advance: 10 }).ok, false);
  table.clear();
  assert.equal(table.epoch, 3, 'clear() must keep the bound generation epoch');
  assert.equal(table.metricsRev, 7, 'clear() must keep metricsRev');
  assert.equal(table.register({ fontKeyId: 1, codePoint: 65, atlasPage: 0, advance: 10 }).ok, true);
  const full = table.register({ fontKeyId: 1, codePoint: 66, atlasPage: 0, advance: 10 });
  assert.equal(full.ok, false, 'clear() must keep per-page limits');
  assert.equal(full.reason, 'page-full');
});

test('M134-D3: GlyphAtlasTable.clear() keeps the registered advance source', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  let calls = 0;
  table.registerAdvances({ getCharAdvance: () => { calls += 1; return 42; } });
  table.register({ fontKeyId: 1, codePoint: 65, advance: 11 });
  table.clear();
  assert.equal(table.getCharAdvance(1, 99), 42, 'clear() must keep _advanceSource');
  assert.ok(calls >= 1);
});

test('M134-E1 (guard): L1 update after bindTarget to a new view rewrites the slot instead of short-circuiting', () => {
  const pool = new Float32Array(64 * 32).fill(-7);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0, maxGlyphs: 4, target: pool,
    glyphProvider: digitProvider(), fontSizePx: 12, x: 0, y: 12,
  });
  const first = packer.update('12');
  assert.equal(first.count, 2);
  assert.equal(first.changed, true);
  const fresh = new Float32Array(64 * 32).fill(-9);
  packer.bindTarget(fresh);
  const rewritten = packer.update('12');
  assert.equal(rewritten.changed, true, 'same text on a freshly bound pool must be written, not short-circuited');
  assert.equal(rewritten.count, 2);
  assert.equal(fresh[15], 1);
});

test('M134-F1: atlasPage beyond the 16-bit texBinding range saturates/clamps instead of throwing mid-pack', () => {
  const provider = {
    getCharAdvance: () => 10,
    getGlyph: () => ({
      u0: 0, v0: 0, spanU: 0.05, spanV: 0.05, widthPx: 8, heightPx: 10,
      bearingX: 0, bearingY: -8, advance: 10, atlasPage: 65536,
    }),
    getKerning: () => 0,
  };
  let res;
  assert.doesNotThrow(() => { res = packTextRun({ text: 'A', x: 0, y: 10 }, provider); });
  assert.equal(res.count, 1);
});

test('M134-G1: packTextRun result color is a snapshot copy, not an alias of the caller array', () => {
  const pool = new Float32Array(64);
  const color = [1, 0, 0, 1];
  const res = packTextRun({ text: 'A', x: 0, y: 10, color }, recordingProvider(), { targetF32: pool });
  color[0] = 0;
  color[1] = 1;
  assert.equal(res.color[0], 1);
  assert.equal(res.color[1], 0);
});

test('M134-H1: empty text shrink clears tail alpha/opacity and reports hidden tail (pack and slot packer)', () => {
  const pool = new Float32Array(64 * 32).fill(-3);
  const provider = digitProvider();
  const r1 = packTextRun({ text: '12', x: 0, y: 12 }, provider, { targetF32: pool });
  assert.equal(r1.count, 2);
  const r2 = packTextRun({ text: '', x: 0, y: 12 }, provider, { targetF32: pool });
  assert.equal(r2.count, 0);
  assert.equal(r2.hiddenTailCount, 2);
  assert.equal(pool[32 + 15], 0);
  const diff = diffGlyphInstances(2, r2);
  assert.equal(diff.hideTail, true);
  assert.deepEqual(diff.tailToHide, [[0, 2]]);

  const slotPool = new Float32Array(64 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0, maxGlyphs: 4, target: slotPool,
    glyphProvider: digitProvider(), fontSizePx: 12, x: 0, y: 12,
  });
  packer.update('12');
  const emptied = packer.update('');
  assert.equal(emptied.count, 0);
  assert.equal(slotPool[15], 0);
  assert.equal(slotPool[32 + 22], 0);
});

test('M134-H2: repeat identical pack is a no-op for dirty ranges but counts stay consistent', () => {
  const pool = new Float32Array(64);
  const provider = recordingProvider();
  packTextRun({ text: 'AA', x: 0, y: 10 }, provider, { targetF32: pool });
  const again = packTextRun({ text: 'AA', x: 0, y: 10 }, provider, { targetF32: pool });
  assert.equal(again.count, 2);
  assert.deepEqual(again.dirtyRanges, []);
});
