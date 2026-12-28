// M1324 bounds/endianness hardening for src/font-shaper-rs/sfnt-info.mjs.
// Self-contained minimal binary SFNT (no shared fixture builder):
//   head.unitsPerEm = 2048, hhea ascender 1900 / descender -500 / lineGap 100,
//   maxp.numGlyphs = 3, hmtx advances [500, 1000, 250] (lsb 0 each).
// Contract pinned here:
//  - All sfnt fields are big-endian; signed fields (ascender/descender) read
//    as i16 and unsigned fields (unitsPerEm/glyphCount/advances) as u16.
//  - advances[k] is the hmtx advanceWidth for glyph k. The long-metric array
//    holds numberOfHMetrics (advance, lsb) pairs; glyphs at/after that count
//    share the last advance. Only pairs inside BOTH the declared hmtx length
//    and the physical buffer are exposed: a truncated/short hmtx yields a
//    shorter list (last fitting advance repeated for the remaining glyphs
//    when at least one whole pair fits), never bytes from neighbouring
//    tables. Missing/absent hmtx yields [] while face metrics still parse.
//  - Bounds-truncated required tables (head/hhea/maxp) and directory
//    offsets/lengths that overflow past the buffer make the face unreadable
//    (null) without throwing and without reporting garbage metrics.
//  - Optional tables (cmap/name/hmtx) whose directory record points out of
//    bounds are treated as absent; they never discard valid face metrics.
//  - An overclaimed numTables (directory would not fit the buffer) rejects
//    the face instead of partially parsing whatever records fit.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSfntGlyphLookup,
  readSfntFaceInfo,
  resolveSfntOffset,
} from '../../src/font-shaper-rs/sfnt-info.mjs';

const UPM = 2048;
const ASC = 1900;
const DESC = -500;
const GAP = 100;
const GLYPH_COUNT = 3;
const ADVANCES = [500, 1000, 250];

function headTable() {
  const b = new Uint8Array(54);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(18, UPM, false); // unitsPerEm, big-endian
  return b;
}

function hheaTable(numberOfHMetrics) {
  const b = new Uint8Array(36);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setInt16(4, ASC, false);
  dv.setInt16(6, DESC, false);
  dv.setInt16(8, GAP, false);
  dv.setUint16(34, numberOfHMetrics, false);
  return b;
}

function maxpTable(numGlyphs) {
  const b = new Uint8Array(6);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numGlyphs, false);
  return b;
}

function hmtxTable(advances) {
  const b = new Uint8Array(advances.length * 4);
  const dv = new DataView(b.buffer);
  advances.forEach((adv, i) => {
    dv.setUint16(i * 4, adv, false);
    dv.setInt16(i * 4 + 2, 0, false);
  });
  return b;
}

function assemble(tables) {
  const sorted = tables.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = sorted.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = sorted.map(([, data]) => {
    const off = total;
    total += (data.length + 3) & ~3;
    return off;
  });
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  sorted.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    out.set(Uint8Array.from(tag, (c) => c.charCodeAt(0)), rec);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.length, false);
    out.set(data, offsets[i]);
  });
  return out;
}

function buildFont({
  numberOfHMetrics = GLYPH_COUNT,
  glyphCount = GLYPH_COUNT,
  advances = ADVANCES,
  includeHmtx = true,
  includeCmap = false,
  includeName = false,
} = {}) {
  const tables = [
    ['head', headTable()],
    ['hhea', hheaTable(numberOfHMetrics)],
    ['maxp', maxpTable(glyphCount)],
  ];
  if (includeHmtx) tables.push(['hmtx', hmtxTable(advances)]);
  if (includeCmap) tables.push(['cmap', new Uint8Array(12)]);
  if (includeName) tables.push(['name', new Uint8Array(18)]);
  return assemble(tables);
}

function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function tableRecord(bytes, tag) {
  const dv = viewOf(bytes);
  const numTables = dv.getUint16(4, false);
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const found = String.fromCharCode(bytes[rec], bytes[rec + 1], bytes[rec + 2], bytes[rec + 3]);
    if (found === tag) {
      return { rec, offset: dv.getUint32(rec + 8, false), length: dv.getUint32(rec + 12, false) };
    }
  }
  throw new Error(`tag ${tag} not found`);
}

function patchDirectoryOffset(bytes, tag, value) {
  viewOf(bytes).setUint32(tableRecord(bytes, tag).rec + 8, value >>> 0, false);
}

function patchDirectoryLength(bytes, tag, value) {
  viewOf(bytes).setUint32(tableRecord(bytes, tag).rec + 12, value >>> 0, false);
}

test('bounds: minimal SFNT parses exact big-endian metrics and hmtx advances', () => {
  const info = readSfntFaceInfo(buildFont(), 0);
  assert.ok(info);
  assert.equal(info.faceIndex, 0);
  assert.equal(info.unitsPerEm, 2048);
  assert.equal(info.ascenderUnits, 1900);
  assert.equal(info.descenderUnits, -500);
  assert.equal(info.lineGapUnits, 100);
  assert.equal(info.glyphCount, 3);
  assert.equal(info.numberOfHMetrics, 3);
  assert.deepEqual(info.advances, [500, 1000, 250]);
  assert.equal(info.familyName, null);
  assert.equal(info.cmapFormat, 0);
  assert.equal(info._cmapOffset, -1);

  // The returned advances array is a fresh snapshot per read.
  info.advances[0] = 9999;
  assert.deepEqual(readSfntFaceInfo(buildFont(), 0).advances, [500, 1000, 250]);
});

test('bounds: fields are big-endian (little-endian bytes read as different values)', () => {
  const font = buildFont();
  const head = tableRecord(font, 'head');
  // 2048 big-endian is 0x08 0x00; storing it little-endian (0x00 0x08) must
  // read back as 8, proving the parser does not silently accept LE layouts.
  font[head.offset + 18] = 0x00;
  font[head.offset + 19] = 0x08;
  assert.equal(readSfntFaceInfo(font, 0).unitsPerEm, 8);

  const signed = buildFont();
  const hhea = tableRecord(signed, 'hhea');
  // -500 big-endian i16 is 0xFE 0x0C.
  signed[hhea.offset + 6] = 0xfe;
  signed[hhea.offset + 7] = 0x0c;
  assert.equal(readSfntFaceInfo(signed, 0).descenderUnits, -500);
});

test('bounds: truncated hmtx exposes only whole pairs inside the declared length', () => {
  // Declared length 8: pairs for glyphs 0..1 fit; glyph 2 repeats the last
  // fitting advance (1000), never the third pair's bytes from the buffer.
  const twoPairs = buildFont();
  patchDirectoryLength(twoPairs, 'hmtx', 8);
  assert.deepEqual(readSfntFaceInfo(twoPairs, 0).advances, [500, 1000, 1000]);

  const onePair = buildFont();
  patchDirectoryLength(onePair, 'hmtx', 4);
  assert.deepEqual(readSfntFaceInfo(onePair, 0).advances, [500, 500, 500]);

  // Half a pair (2 bytes) fits no whole metric: no advances, metrics parse.
  const halfPair = buildFont();
  patchDirectoryLength(halfPair, 'hmtx', 2);
  const halfInfo = readSfntFaceInfo(halfPair, 0);
  assert.ok(halfInfo);
  assert.equal(halfInfo.unitsPerEm, 2048);
  assert.deepEqual(halfInfo.advances, []);

  const zeroLength = buildFont();
  patchDirectoryLength(zeroLength, 'hmtx', 0);
  assert.deepEqual(readSfntFaceInfo(zeroLength, 0).advances, []);

  // No hmtx table at all: advances are honestly empty, face still parses.
  const noHmtx = readSfntFaceInfo(buildFont({ includeHmtx: false }), 0);
  assert.ok(noHmtx);
  assert.deepEqual(noHmtx.advances, []);
});

test('bounds: numberOfHMetrics caps the long-metric array; missing hmtx metrics stay absent', () => {
  // Only glyphs 0..1 have long metrics; glyph 2 shares the last advance per
  // spec (the parser must not promote the third pair in the buffer).
  const capped = readSfntFaceInfo(buildFont({
    numberOfHMetrics: 2,
    advances: [500, 1000, 250],
  }), 0);
  assert.equal(capped.numberOfHMetrics, 2);
  assert.deepEqual(capped.advances, [500, 1000, 1000]);

  // Monospace-style: a single long metric covers the whole face.
  const mono = readSfntFaceInfo(buildFont({
    numberOfHMetrics: 1,
    advances: [500, 1000, 250],
  }), 0);
  assert.equal(mono.numberOfHMetrics, 1);
  assert.deepEqual(mono.advances, [500, 500, 500]);

  // numberOfHMetrics 0 with glyphs present: no honest advances.
  const none = readSfntFaceInfo(buildFont({ numberOfHMetrics: 0 }), 0);
  assert.deepEqual(none.advances, []);

  // Physical buffer truncation mid-hmtx (directory intact, file cut): the
  // required head/hhea/maxp tables that survive still parse; hmtx pairs cut
  // off by EOF are not fabricated.
  const font = buildFont();
  const hmtx = tableRecord(font, 'hmtx');
  const cut = font.slice(0, hmtx.offset + 5);
  const cutInfo = readSfntFaceInfo(cut, 0);
  // head/hhea/maxp data beyond the cut makes the face unreadable rather
  // than partially reported (hmtx is last by sorted order here).
  assert.equal(cutInfo, null);
});

test('bounds: overflowing directory offsets/lengths reject the face without garbage metrics', () => {
  const cases = [
    ['head offset 0xFFFFFFFE', (b) => patchDirectoryOffset(b, 'head', 0xfffffffe)],
    ['head length 0xFFFFFFFF', (b) => patchDirectoryLength(b, 'head', 0xffffffff)],
    ['head offset+length wrapping', (b) => {
      patchDirectoryOffset(b, 'head', 0xfffffff0);
      patchDirectoryLength(b, 'head', 0x20);
    }],
    ['hhea offset huge', (b) => patchDirectoryOffset(b, 'hhea', 0x7fffffff)],
    ['maxp length 0xFFFFFFFF', (b) => patchDirectoryLength(b, 'maxp', 0xffffffff)],
    ['maxp offset past EOF', (b) => patchDirectoryOffset(b, 'maxp', b.byteLength - 1)],
  ];
  for (const [label, mutate] of cases) {
    const font = buildFont();
    mutate(font);
    assert.doesNotThrow(() => readSfntFaceInfo(font, 0), label);
    assert.equal(readSfntFaceInfo(font, 0), null, label);
    const lookup = createSfntGlyphLookup(font, 0);
    assert.equal(lookup.info, null, label);
    assert.equal(lookup.glyphIndexOf(65), 0, label);
  }
});

test('bounds: exact-fit required table lengths parse; one byte short rejects', () => {
  const cases = [
    ['head', 19, 20],
    ['hhea', 35, 36],
    ['maxp', 5, 6],
  ];
  for (const [tag, shortLength, okLength] of cases) {
    const short = buildFont();
    patchDirectoryLength(short, tag, shortLength);
    assert.equal(readSfntFaceInfo(short, 0), null, `${tag} length ${shortLength}`);

    const ok = buildFont();
    patchDirectoryLength(ok, tag, okLength);
    const info = readSfntFaceInfo(ok, 0);
    assert.ok(info, `${tag} length ${okLength} is an exact fit`);
    assert.equal(info.unitsPerEm, 2048);
  }
});

test('bounds: overclaimed numTables rejects the face; absent required tables reject it', () => {
  const overclaimed = buildFont();
  viewOf(overclaimed).setUint16(4, 0xffff, false);
  assert.equal(readSfntFaceInfo(overclaimed, 0), null);

  const zero = buildFont();
  viewOf(zero).setUint16(4, 0, false);
  assert.equal(readSfntFaceInfo(zero, 0), null);

  for (const tag of ['head', 'hhea', 'maxp']) {
    const renamed = buildFont();
    renamed.set([0x58, 0x58, 0x58, 0x58], tableRecord(renamed, tag).rec);
    assert.equal(readSfntFaceInfo(renamed, 0), null, `missing ${tag}`);
  }
});

test('bounds: out-of-bounds optional tables (cmap/name/hmtx) are absent, metrics survive', () => {
  const badCmap = buildFont({ includeCmap: true });
  patchDirectoryOffset(badCmap, 'cmap', 0x7fffffff);
  const cmapInfo = readSfntFaceInfo(badCmap, 0);
  assert.ok(cmapInfo, 'cmap record out of bounds must not discard the face');
  assert.equal(cmapInfo.unitsPerEm, 2048);
  assert.equal(cmapInfo.cmapFormat, 0);
  assert.deepEqual(cmapInfo.advances, [500, 1000, 250]);

  const badName = buildFont({ includeName: true });
  patchDirectoryOffset(badName, 'name', 0x7fffffff);
  const nameInfo = readSfntFaceInfo(badName, 0);
  assert.ok(nameInfo, 'name record out of bounds must not discard the face');
  assert.equal(nameInfo.familyName, null);

  const badHmtx = buildFont();
  patchDirectoryOffset(badHmtx, 'hmtx', 0x7fffffff);
  const hmtxInfo = readSfntFaceInfo(badHmtx, 0);
  assert.ok(hmtxInfo, 'hmtx record out of bounds must not discard the face');
  assert.deepEqual(hmtxInfo.advances, []);
});

test('bounds: TTC face offsets that overflow resolve to no face instead of throwing', () => {
  const ttc = new Uint8Array(28);
  const dv = viewOf(ttc);
  dv.setUint32(0, 0x74746366, false);
  dv.setUint32(8, 1, false);
  dv.setUint32(12, 0xfffffff8, false);
  assert.equal(resolveSfntOffset(ttc, 0), -1);
  assert.equal(readSfntFaceInfo(ttc, 0), null);

  // Face header present but its directory claim overruns the buffer:
  // resolveSfntOffset still points at the (corrupt) face header, and
  // readSfntFaceInfo rejects it via the directory-fit guard.
  const fake = new Uint8Array(12 + 12);
  const fv = viewOf(fake);
  fv.setUint32(0, 0x74746366, false);
  fv.setUint32(8, 1, false);
  fv.setUint32(12, 12, false);
  fv.setUint32(16, 0x00010000, false);
  fv.setUint16(12 + 4, 0xffff, false);
  assert.equal(resolveSfntOffset(fake, 0), 12);
  assert.equal(readSfntFaceInfo(fake, 0), null);

  // Same overclaimed directory on a plain (non-TTC) face header.
  const plain = buildFont();
  viewOf(plain).setUint16(4, 0xffff, false);
  assert.equal(resolveSfntOffset(plain, 0), 0);
  assert.equal(readSfntFaceInfo(plain, 0), null);
});
