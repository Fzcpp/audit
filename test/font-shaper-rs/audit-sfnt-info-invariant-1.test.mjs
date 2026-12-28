// M1204 invariant hardening for src/font-shaper-rs/sfnt-info.mjs.
// Public-contract invariants pinned here (each was checked against the
// pre-hardening source; tests that describe already-correct behavior are
// kept as characterization so the hardening cannot silently regress them):
//  - fontBytes accepts Uint8Array / ArrayBuffer / ArrayBufferView /
//    SharedArrayBuffer in any realm, and rejects detached buffers with a
//    TypeError naming fontBytes (attached empty buffers stay RangeError).
//  - faceIndex must be a number or numeric string in u32 range; hostile
//    types (Symbol, BigInt, objects, arrays, booleans) throw RangeError
//    without coercing user code.
//  - head/hhea/maxp tables shorter than the fields read make the face
//    unreadable (null) instead of reading into neighbouring tables.
//  - cmap subtables must fit inside the cmap table directory length.
//  - glyphIndexOf/hasGlyph accept only numbers and strings, never throw,
//    never invoke valueOf/Symbol.toPrimitive, and never return a glyph id
//    outside the maxp glyphCount of the face.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  createSfntGlyphLookup,
  readSfntFaceInfo,
  resolveSfntOffset,
} from '../../src/font-shaper-rs/sfnt-info.mjs';
import { buildCustomTtf, buildTtc } from './ttf-builder.mjs';

// Glyph ids assigned by ttf-builder for validFont(): .notdef=0, A=1, V=2, U+4E2D=3.
function validFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 10,
    charAdvances: { A: 700, V: 750, '中': 1000 },
  });
}

function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function tagTextAt(bytes, pos) {
  return String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
}

function tableRecord(bytes, tag, sfntOffset = 0) {
  const dv = viewOf(bytes);
  const numTables = dv.getUint16(sfntOffset + 4, false);
  for (let i = 0; i < numTables; i += 1) {
    const rec = sfntOffset + 12 + i * 16;
    if (tagTextAt(bytes, rec) === tag) {
      return { rec, offset: dv.getUint32(rec + 8, false), length: dv.getUint32(rec + 12, false) };
    }
  }
  throw new Error(`tag ${tag} not found`);
}

function patchU16(bytes, pos, value) {
  viewOf(bytes).setUint16(pos, value & 0xffff, false);
}

function patchU32(bytes, pos, value) {
  viewOf(bytes).setUint32(pos, value >>> 0, false);
}

function patchDirectoryLength(bytes, tag, length) {
  const { rec } = tableRecord(bytes, tag);
  patchU32(bytes, rec + 12, length);
}

function extractTables(bytes) {
  const dv = viewOf(bytes);
  const numTables = dv.getUint16(4, false);
  const tables = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = tagTextAt(bytes, rec);
    const offset = dv.getUint32(rec + 8, false);
    const length = dv.getUint32(rec + 12, false);
    tables.push([tag, bytes.slice(offset, offset + length)]);
  }
  return tables;
}

function reassemble(tables) {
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

function withReplacedTable(bytes, tag, replacement) {
  const tables = extractTables(bytes).filter(([t]) => t !== tag);
  if (replacement) tables.push([tag, replacement]);
  return reassemble(tables);
}

function cmapFormat12Table(groups) {
  const subLength = 16 + groups.length * 12;
  const sub = new Uint8Array(subLength);
  const sdv = new DataView(sub.buffer);
  sdv.setUint16(0, 12, false);
  sdv.setUint32(4, subLength, false);
  sdv.setUint32(12, groups.length, false);
  groups.forEach((g, i) => {
    sdv.setUint32(16 + i * 12, g.start, false);
    sdv.setUint32(20 + i * 12, g.end, false);
    sdv.setUint32(24 + i * 12, g.startGlyph, false);
  });
  const cmap = new Uint8Array(12 + subLength);
  const cdv = new DataView(cmap.buffer);
  cdv.setUint16(2, 1, false);
  cdv.setUint16(4, 3, false);
  cdv.setUint16(6, 10, false);
  cdv.setUint32(8, 12, false);
  cmap.set(sub, 12);
  return cmap;
}

function nameTableBytes(family) {
  const strBytes = new Uint8Array(family.length * 2);
  for (let i = 0; i < family.length; i += 1) {
    strBytes[i * 2] = (family.charCodeAt(i) >>> 8) & 0xff;
    strBytes[i * 2 + 1] = family.charCodeAt(i) & 0xff;
  }
  const table = new Uint8Array(18 + strBytes.length);
  const dv = new DataView(table.buffer);
  dv.setUint16(0, 0, false);
  dv.setUint16(2, 1, false);
  dv.setUint16(4, 18, false);
  dv.setUint16(6, 3, false);
  dv.setUint16(8, 1, false);
  dv.setUint16(10, 0x0409, false);
  dv.setUint16(12, 1, false);
  dv.setUint16(14, strBytes.length, false);
  dv.setUint16(16, 0, false);
  table.set(strBytes, 18);
  return table;
}

function detach(buffer) {
  structuredClone(buffer, { transfer: [buffer] });
}

test('invariant: Uint8Array, subviews, DataView, other typed views and ArrayBuffer inputs read the same face', () => {
  const valid = validFont();
  const baseline = readSfntFaceInfo(valid, 0);
  assert.equal(baseline.unitsPerEm, 1000);

  const padded = new Uint8Array(valid.byteLength + 8);
  padded.set(valid, 5);
  const sub = padded.subarray(5, 5 + valid.byteLength);
  assert.equal(resolveSfntOffset(sub, 0), 0);
  assert.equal(readSfntFaceInfo(sub, 0).unitsPerEm, 1000);

  const dvInput = new DataView(valid.buffer, valid.byteOffset, valid.byteLength);
  assert.equal(readSfntFaceInfo(dvInput, 0).ascenderUnits, 800);

  if (valid.byteLength % 2 === 0) {
    const u16 = new Uint16Array(valid.buffer, valid.byteOffset, valid.byteLength / 2);
    assert.equal(readSfntFaceInfo(u16, 0).unitsPerEm, 1000);
  }

  const asBuffer = valid.buffer.slice(valid.byteOffset, valid.byteOffset + valid.byteLength);
  assert.equal(resolveSfntOffset(asBuffer, 0), 0);
  assert.equal(readSfntFaceInfo(asBuffer, 0).familyName, baseline.familyName);
  assert.equal(createSfntGlyphLookup(asBuffer, 0).glyphIndexOf(65), 1);
});

test('invariant: cross-realm ArrayBuffer/Uint8Array and SharedArrayBuffer inputs are accepted', () => {
  const valid = validFont();
  const sandbox = vm.createContext({ src: valid });
  const crossArrayBuffer = vm.runInContext('new Uint8Array(src).buffer', sandbox);
  assert.equal(crossArrayBuffer instanceof ArrayBuffer, false, 'fixture must really be cross-realm');
  assert.equal(resolveSfntOffset(crossArrayBuffer, 0), 0);
  assert.equal(readSfntFaceInfo(crossArrayBuffer, 0).unitsPerEm, 1000);

  const crossView = vm.runInContext('Uint8Array.from(src)', sandbox);
  assert.equal(crossView instanceof Uint8Array, false, 'fixture must really be cross-realm');
  assert.equal(readSfntFaceInfo(crossView, 0).glyphCount, 4);

  if (typeof SharedArrayBuffer !== 'undefined') {
    const sab = new SharedArrayBuffer(valid.byteLength);
    new Uint8Array(sab).set(valid);
    assert.equal(resolveSfntOffset(sab, 0), 0);
    assert.equal(readSfntFaceInfo(sab, 0).unitsPerEm, 1000);
    assert.equal(createSfntGlyphLookup(new Uint8Array(sab), 0).glyphIndexOf(65), 1);
  }
});

test('invariant: detached buffers/views throw TypeError naming fontBytes, attached empty buffers stay RangeError', () => {
  const detachedCases = [];
  {
    const ab = validFont().buffer.slice(0);
    detach(ab);
    detachedCases.push(['detached ArrayBuffer', ab]);
  }
  {
    const ab = validFont().buffer.slice(0);
    const ua = new Uint8Array(ab);
    detach(ab);
    detachedCases.push(['detached Uint8Array view', ua]);
  }
  {
    const valid = validFont();
    const padded = new Uint8Array(valid.byteLength + 8);
    padded.set(valid, 4);
    const sub = padded.subarray(4, 4 + valid.byteLength);
    detach(padded.buffer);
    detachedCases.push(['detached subview', sub]);
  }
  {
    const ab = validFont().buffer.slice(0);
    const dv = new DataView(ab);
    detach(ab);
    detachedCases.push(['detached DataView', dv]);
  }
  for (const [label, input] of detachedCases) {
    assert.throws(() => resolveSfntOffset(input, 0), { name: 'TypeError', message: /fontBytes/ }, label);
    assert.throws(() => readSfntFaceInfo(input, 0), { name: 'TypeError', message: /fontBytes/ }, label);
    assert.throws(() => createSfntGlyphLookup(input, 0), { name: 'TypeError', message: /fontBytes/ }, label);
  }

  // Attached-but-empty is a different, spec-distinct state from detached.
  assert.throws(() => resolveSfntOffset(new ArrayBuffer(0), 0), { name: 'RangeError', message: /shorter than sfnt header/ });
  assert.throws(() => resolveSfntOffset(new Uint8Array(0), 0), { name: 'RangeError', message: /shorter than sfnt header/ });
});

test('invariant: non-buffer inputs throw TypeError naming fontBytes without touching hostile getters', () => {
  const valid = validFont();
  const badValues = [
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['string', 'font'],
    ['boolean', true],
    ['plain object', {}],
    ['array', []],
    ['function', () => valid],
    ['toStringTag spoof', { [Symbol.toStringTag]: 'ArrayBuffer', byteLength: 64 }],
    ['fake view (Uint8Array.prototype object)', Object.create(Uint8Array.prototype)],
  ];
  for (const [label, bad] of badValues) {
    assert.throws(() => resolveSfntOffset(bad, 0), { name: 'TypeError', message: /fontBytes/ }, label);
    assert.throws(() => readSfntFaceInfo(bad, 0), { name: 'TypeError', message: /fontBytes/ }, label);
    assert.throws(() => createSfntGlyphLookup(bad, 0), { name: 'TypeError', message: /fontBytes/ }, label);
  }

  let touched = false;
  const hostile = {};
  for (const prop of ['buffer', 'byteLength', 'byteOffset', 'length']) {
    Object.defineProperty(hostile, prop, {
      enumerable: true,
      get() {
        touched = true;
        throw new Error('hostile getter must not be read');
      },
    });
  }
  assert.throws(() => resolveSfntOffset(hostile, 0), { name: 'TypeError', message: /fontBytes/ });
  assert.equal(touched, false, 'classification must not invoke hostile getters');
});

test('invariant: faceIndex must be a number or numeric string in u32 range; hostile types throw RangeError naming faceIndex', () => {
  const ttf = validFont();
  const ttc = buildTtc([validFont(), validFont()]);

  assert.equal(resolveSfntOffset(ttc, '1'), resolveSfntOffset(ttc, 1));
  assert.ok(resolveSfntOffset(ttc, 1) > 0);
  assert.equal(readSfntFaceInfo(ttc, '1').faceIndex, 1);
  assert.equal(resolveSfntOffset(ttf, -0), 0);
  assert.equal(resolveSfntOffset(ttf, 0xffffffff), -1);
  assert.equal(resolveSfntOffset(ttc, 0xffffffff), -1);

  const badValues = [
    -1, 1.5, NaN, Infinity, -Infinity, 0x100000000,
    '', '   ', 'abc', '1.5',
    null, true, false, [], [1], {}, new Number(1),
    1n, Symbol('face'), Object.create(null),
  ];
  for (const bad of badValues) {
    const label = `faceIndex type=${typeof bad}`;
    assert.throws(() => resolveSfntOffset(ttf, bad), { name: 'RangeError', message: /faceIndex/ }, label);
    assert.throws(() => readSfntFaceInfo(ttf, bad), { name: 'RangeError', message: /faceIndex/ }, label);
    assert.throws(() => createSfntGlyphLookup(ttf, bad), { name: 'RangeError', message: /faceIndex/ }, label);
  }
});

test('invariant: short buffers throw RangeError; unknown magic and missing faces resolve to -1/null', () => {
  assert.throws(() => resolveSfntOffset(new Uint8Array(11), 0), { name: 'RangeError', message: /shorter than sfnt header/ });
  assert.throws(() => readSfntFaceInfo(new Uint8Array(11), 0), { name: 'RangeError' });
  assert.throws(() => createSfntGlyphLookup(new Uint8Array(11), 0), { name: 'RangeError' });

  const badMagic = validFont();
  badMagic.set([0x58, 0x58, 0x58, 0x58], 0);
  assert.equal(resolveSfntOffset(badMagic, 0), -1);
  assert.equal(readSfntFaceInfo(badMagic, 0), null);
  const soft = createSfntGlyphLookup(badMagic, 0);
  assert.equal(soft.info, null);
  assert.equal(soft.glyphIndexOf(65), 0);
  assert.equal(soft.hasGlyph(65), false);

  const valid = validFont();
  assert.equal(resolveSfntOffset(valid, 1), -1, 'non-TTC faceIndex 1 has no face');
  assert.equal(readSfntFaceInfo(valid, 1), null);

  for (const [magic, label] of [[0x4f54544f, 'OTTO'], [0x74727565, 'true']]) {
    const copy = validFont();
    patchU32(copy, 0, magic);
    assert.equal(resolveSfntOffset(copy, 0), 0, `${label} magic resolves face 0`);
  }
});

test('invariant: TTC directory bounds resolve to -1 instead of reading past the buffer', () => {
  const ttc = new Uint8Array(28);
  const dv = viewOf(ttc);
  dv.setUint32(0, 0x74746366, false);
  dv.setUint32(4, 0x00010000, false);
  dv.setUint32(8, 1, false);
  dv.setUint32(12, 16, false);
  dv.setUint32(16, 0x00010000, false);
  assert.equal(resolveSfntOffset(ttc, 0), 16);
  assert.equal(resolveSfntOffset(ttc, 1), -1);

  assert.equal(resolveSfntOffset(ttc.slice(0, 27), 0), -1, 'sfnt header must fit entirely');

  const noFaces = ttc.slice();
  patchU32(noFaces, 8, 0);
  assert.equal(resolveSfntOffset(noFaces, 0), -1);

  const hugeCount = ttc.slice();
  patchU32(hugeCount, 8, 0xffffffff);
  assert.equal(resolveSfntOffset(hugeCount, 0xfffffffe), -1, 'offset table position must fit');
});

test('invariant: head/hhea/maxp shorter than the fields read make the face unreadable; exact-fit lengths still parse', () => {
  const cases = [
    ['head', [0, 4, 18, 19], 20],
    ['hhea', [10, 34, 35], 36],
    ['maxp', [0, 4, 5], 6],
  ];
  for (const [tag, shortLengths, okLength] of cases) {
    for (const len of shortLengths) {
      const copy = validFont();
      patchDirectoryLength(copy, tag, len);
      assert.equal(readSfntFaceInfo(copy, 0), null, `${tag} length ${len} must not read past the table`);
      assert.equal(createSfntGlyphLookup(copy, 0).info, null, `${tag} length ${len} soft lookup`);
    }
    const ok = validFont();
    patchDirectoryLength(ok, tag, okLength);
    const info = readSfntFaceInfo(ok, 0);
    assert.ok(info, `${tag} length ${okLength} is an exact fit and must parse`);
    assert.equal(info.unitsPerEm, 1000);
  }

  const offsetPastEnd = validFont();
  const head = tableRecord(offsetPastEnd, 'head');
  patchU32(offsetPastEnd, head.rec + 8, offsetPastEnd.byteLength - 2);
  assert.equal(readSfntFaceInfo(offsetPastEnd, 0), null);

  const hugeLength = validFont();
  patchDirectoryLength(hugeLength, 'head', 0xffffffff);
  assert.equal(readSfntFaceInfo(hugeLength, 0), null);
});

test('invariant: missing required tables, truncated data and bogus numTables yield null info', () => {
  for (const tag of ['head', 'hhea', 'maxp']) {
    const renamed = validFont();
    const { rec } = tableRecord(renamed, tag);
    renamed.set([0x58, 0x58, 0x58, 0x58], rec);
    assert.equal(readSfntFaceInfo(renamed, 0), null, `missing ${tag}`);
  }

  const valid = validFont();
  const hhea = tableRecord(valid, 'hhea');
  const truncated = valid.slice(0, hhea.offset + 2);
  assert.equal(readSfntFaceInfo(truncated, 0), null, 'table data truncated at EOF');

  const bogusCount = validFont();
  patchU16(bogusCount, 4, 0xffff);
  assert.equal(readSfntFaceInfo(bogusCount, 0), null, 'numTables directory out of bounds');

  const zeroCount = validFont();
  patchU16(zeroCount, 4, 0);
  assert.equal(readSfntFaceInfo(zeroCount, 0), null, 'zero tables');
});

test('invariant: reported metrics reflect in-table fields (unitsPerEm, glyphCount, numberOfHMetrics, face echo)', () => {
  const info = readSfntFaceInfo(validFont(), 0);
  assert.equal(info.faceIndex, 0);
  assert.equal(info.unitsPerEm, 1000);
  assert.equal(info.ascenderUnits, 800);
  assert.equal(info.descenderUnits, -200);
  assert.equal(info.lineGapUnits, 10);
  assert.equal(info.glyphCount, 4);
  assert.equal(info.numberOfHMetrics, 4);
  assert.equal(info.cmapFormat, 4);
  assert.equal(info.familyName, null);

  const patched = validFont();
  patchU16(patched, tableRecord(patched, 'hhea').offset + 34, 7);
  patchU16(patched, tableRecord(patched, 'maxp').offset + 4, 9);
  const patchedInfo = readSfntFaceInfo(patched, 0);
  assert.equal(patchedInfo.numberOfHMetrics, 7);
  assert.equal(patchedInfo.glyphCount, 9);

  // unitsPerEm is reported verbatim; consumers already fall back on 0.
  const zeroUpem = validFont();
  patchU16(zeroUpem, tableRecord(zeroUpem, 'head').offset + 18, 0);
  assert.equal(readSfntFaceInfo(zeroUpem, 0).unitsPerEm, 0);
});

test('invariant: cmap segment data past the cmap table end must not produce glyphs', () => {
  const valid = validFont();
  const cmap = tableRecord(valid, 'cmap');

  // Length covers header + records + subtable header only; segment arrays
  // still sit in the buffer beyond the declared cmap end.
  const headerOnly = validFont();
  patchDirectoryLength(headerOnly, 'cmap', 20 + 16);
  const headerInfo = readSfntFaceInfo(headerOnly, 0);
  assert.ok(headerInfo, 'face metrics still readable when cmap is truncated');
  const headerLookup = createSfntGlyphLookup(headerOnly, 0);
  assert.equal(headerLookup.glyphIndexOf(65), 0, 'segment arrays beyond cmap end must not be read');
  assert.equal(headerLookup.hasGlyph(65), false);

  const recordsOnly = validFont();
  patchDirectoryLength(recordsOnly, 'cmap', 12);
  const recordsLookup = createSfntGlyphLookup(recordsOnly, 0);
  assert.equal(recordsLookup.info.cmapFormat, 0);
  assert.equal(recordsLookup.glyphIndexOf(65), 0);

  // Lying subtable length: arrays exist in the buffer past the declared end.
  const lyingLength = validFont();
  patchU16(lyingLength, cmap.offset + 20 + 2, 8);
  assert.equal(createSfntGlyphLookup(lyingLength, 0).glyphIndexOf(65), 0);
});

test('invariant: format12 cmap maps BMP and astral code points; groups past cmap end must not map', () => {
  const font12 = withReplacedTable(validFont(), 'cmap', cmapFormat12Table([
    { start: 0x41, end: 0x41, startGlyph: 1 },
    { start: 0x4e2d, end: 0x4e2d, startGlyph: 3 },
    { start: 0x1f600, end: 0x1f600, startGlyph: 2 },
  ]));
  const info = readSfntFaceInfo(font12, 0);
  assert.equal(info.cmapFormat, 12);
  const lookup = createSfntGlyphLookup(font12, 0);
  assert.equal(lookup.glyphIndexOf(0x41), 1);
  assert.equal(lookup.glyphIndexOf(0x4e2d), 3);
  assert.equal(lookup.glyphIndexOf(0x1f600), 2);
  assert.equal(lookup.hasGlyph('😀'), true);
  assert.equal(lookup.glyphIndexOf(0x42), 0);

  const truncated = font12.slice();
  patchDirectoryLength(truncated, 'cmap', 12 + 16);
  const truncatedLookup = createSfntGlyphLookup(truncated, 0);
  assert.equal(truncatedLookup.glyphIndexOf(0x41), 0, 'groups beyond cmap end must not be read');
  assert.equal(truncatedLookup.hasGlyph(0x41), false);

  const lyingGroups = font12.slice();
  const cmap = tableRecord(lyingGroups, 'cmap');
  patchU32(lyingGroups, cmap.offset + 12 + 12, 0x3fffffff);
  assert.equal(createSfntGlyphLookup(lyingGroups, 0).glyphIndexOf(0x41), 0);
});

test('invariant: glyphIndexOf/hasGlyph accept only numbers and strings, never throw, never invoke valueOf', () => {
  const lookup = createSfntGlyphLookup(validFont(), 0);
  assert.equal(lookup.glyphIndexOf(65), 1);
  assert.equal(lookup.glyphIndexOf('A'), 1);
  assert.equal(lookup.glyphIndexOf(0x4e2d), 3);
  assert.equal(lookup.glyphIndexOf('中'), 3);
  assert.equal(lookup.hasGlyph(65), true);
  assert.equal(lookup.hasGlyph('A'), true);

  let valueOfCalled = false;
  const hostileInputs = [
    Symbol('cp'),
    65n,
    true,
    false,
    null,
    undefined,
    {},
    { valueOf() { valueOfCalled = true; return 65; } },
    { valueOf() { throw new Error('must not be called'); } },
    { [Symbol.toPrimitive]() { valueOfCalled = true; return 65; } },
    [],
    [65],
    new Number(65),
    new String('A'),
    Object.create(null),
    () => 65,
  ];
  for (const bad of hostileInputs) {
    assert.equal(lookup.glyphIndexOf(bad), 0, `glyphIndexOf(${typeof bad})`);
    assert.equal(lookup.hasGlyph(bad), false, `hasGlyph(${typeof bad})`);
  }
  assert.equal(valueOfCalled, false, 'user coercion hooks must never run');

  for (const bad of [-1, 65.5, NaN, Infinity, -Infinity, 0x110000, 0]) {
    assert.equal(lookup.glyphIndexOf(bad), 0, `glyphIndexOf(${bad})`);
    assert.equal(lookup.hasGlyph(bad), false, `hasGlyph(${bad})`);
  }

  assert.equal(lookup.glyphIndexOf(''), 0);
  assert.equal(lookup.glyphIndexOf('😀'), 0, 'astral code point has no format4 segment');
  assert.equal(lookup.glyphIndexOf('\ud800'), 0, 'lone surrogate maps to nothing');
  assert.equal(lookup.hasGlyph('\ud800'), false);

  const soft = createSfntGlyphLookup(buildCustomTtf({ cmapFormat14: 'only', charAdvances: { A: 700 } }), 0);
  assert.equal(soft.info.cmapFormat, 0);
  assert.equal(soft.glyphIndexOf(Symbol('x')), 0);
  assert.equal(soft.hasGlyph(65n), false);
});

test('invariant: mapped glyph ids must be inside the maxp glyphCount of the face', () => {
  const oneGlyph = validFont();
  patchU16(oneGlyph, tableRecord(oneGlyph, 'maxp').offset + 4, 1);
  assert.equal(readSfntFaceInfo(oneGlyph, 0).glyphCount, 1);
  const oneLookup = createSfntGlyphLookup(oneGlyph, 0);
  assert.equal(oneLookup.glyphIndexOf(65), 0, 'gid 1 does not exist in a 1-glyph face');
  assert.equal(oneLookup.hasGlyph(65), false);

  const twoGlyphs = validFont();
  patchU16(twoGlyphs, tableRecord(twoGlyphs, 'maxp').offset + 4, 2);
  const twoLookup = createSfntGlyphLookup(twoGlyphs, 0);
  assert.equal(twoLookup.glyphIndexOf(65), 1, 'gid 1 is inside a 2-glyph face');
  assert.equal(twoLookup.glyphIndexOf(86), 0, 'gid 2 is outside a 2-glyph face');

  const zeroGlyphs = validFont();
  patchU16(zeroGlyphs, tableRecord(zeroGlyphs, 'maxp').offset + 4, 0);
  assert.equal(createSfntGlyphLookup(zeroGlyphs, 0).glyphIndexOf(65), 0);

  const font12 = withReplacedTable(validFont(), 'cmap', cmapFormat12Table([
    { start: 0x41, end: 0x41, startGlyph: 1 },
    { start: 0x1f600, end: 0x1f600, startGlyph: 2 },
  ]));
  patchU16(font12, tableRecord(font12, 'maxp').offset + 4, 2);
  const lookup12 = createSfntGlyphLookup(font12, 0);
  assert.equal(lookup12.glyphIndexOf(0x41), 1);
  assert.equal(lookup12.glyphIndexOf(0x1f600), 0, 'format12 gid 2 outside 2-glyph face');
});

test('invariant: family name parsing respects name table bounds', () => {
  const named = withReplacedTable(validFont(), 'name', nameTableBytes('Hardened Sans'));
  assert.equal(readSfntFaceInfo(named, 0).familyName, 'Hardened Sans');

  const badOffset = named.slice();
  const nameRec = tableRecord(badOffset, 'name');
  patchU16(badOffset, nameRec.offset + 6 + 10, 500);
  assert.equal(readSfntFaceInfo(badOffset, 0).familyName, null, 'string offset past table end');

  const oddLength = named.slice();
  patchU16(oddLength, nameRec.offset + 6 + 8, 25);
  assert.equal(readSfntFaceInfo(oddLength, 0).familyName, null, 'odd UTF-16BE length skipped');

  const truncated = named.slice();
  patchDirectoryLength(truncated, 'name', 6);
  assert.equal(readSfntFaceInfo(truncated, 0).familyName, null, 'record past declared table end');
});

test('invariant: glyph lookup snapshots cmap state at creation and survives later detach', () => {
  const lookup = createSfntGlyphLookup(validFont(), 0);
  lookup.info._cmapOffset = -1;
  lookup.info.glyphCount = 1;
  lookup.info.cmapFormat = 0;
  assert.equal(lookup.glyphIndexOf(65), 1, 'mutating the returned info must not rewire the lookup');
  assert.equal(lookup.hasGlyph(65), true);

  const own = validFont();
  const liveLookup = createSfntGlyphLookup(own, 0);
  assert.equal(liveLookup.glyphIndexOf(65), 1);
  detach(own.buffer);
  assert.equal(liveLookup.glyphIndexOf(65), 0, 'detached backing buffer reads as no glyph, never throws');
  assert.equal(liveLookup.hasGlyph(65), false);
});

test('invariant: unusable-but-wellformed faces give soft lookups; invalid inputs still throw', () => {
  const noCmap = validFont();
  const { rec } = tableRecord(noCmap, 'cmap');
  noCmap.set([0x58, 0x58, 0x58, 0x58], rec);
  const info = readSfntFaceInfo(noCmap, 0);
  assert.ok(info, 'metrics remain readable without cmap');
  assert.equal(info.cmapFormat, 0);
  assert.equal(info._cmapOffset, -1);
  const lookup = createSfntGlyphLookup(noCmap, 0);
  assert.deepEqual(lookup.info, info);
  assert.equal(lookup.glyphIndexOf(65), 0);
  assert.equal(lookup.hasGlyph('A'), false);

  assert.throws(() => readSfntFaceInfo('nope', 0), { name: 'TypeError', message: /fontBytes/ });
  assert.throws(() => createSfntGlyphLookup(null, 0), { name: 'TypeError', message: /fontBytes/ });
  assert.throws(() => readSfntFaceInfo(validFont(), 1.5), { name: 'RangeError', message: /faceIndex/ });
});
