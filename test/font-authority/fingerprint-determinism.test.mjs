import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeFontFingerprint,
  computeTableFingerprint,
  fnv1a32,
  fnv1a32Hex,
  listSfntTables,
  normalizeHashValue,
  toHex32,
} from '../../src/font-authority/fingerprint.mjs';
import { buildCustomTtf, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';
import { buildGsubLigaTtf } from './liga-fixture.mjs';

// M1088: fingerprint determinism and descriptor coverage.
// The digest is a byte hash plus a table hash; no object/JSON serialization is
// involved, but table-array order and the backing-view shape must not leak
// into the result, while differing family/weight/style/axes must not alias.

function syntheticFont({ advances = { A: 600, V: 600 }, unitsPerEm = 1000 } = {}) {
  return buildCustomTtf({ unitsPerEm, charAdvances: advances });
}

function pushU16(arr, v) { arr.push((v >>> 8) & 0xff, v & 0xff); }
function pushU32(arr, v) { arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); }
function pushI32(arr, v) { pushU32(arr, v >>> 0); }

function tableData(fontBytes, tag) {
  const dv = new DataView(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);
  const numTables = dv.getUint16(4, false);
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const t = String.fromCharCode(fontBytes[rec], fontBytes[rec + 1], fontBytes[rec + 2], fontBytes[rec + 3]);
    if (t === tag) {
      const off = dv.getUint32(rec + 8, false);
      const len = dv.getUint32(rec + 12, false);
      return fontBytes.slice(off, off + len);
    }
  }
  return null;
}

// Reassemble an SFNT with the given extra/replaced tables (checksums left 0,
// matching the fixture builders; fingerprints only read tag/len/bytes).
function assembleWith(baseFont, replacements) {
  const dv = new DataView(baseFont.buffer, baseFont.byteOffset, baseFont.byteLength);
  const numTables = dv.getUint16(4, false);
  const tables = new Map();
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(baseFont[rec], baseFont[rec + 1], baseFont[rec + 2], baseFont[rec + 3]);
    const off = dv.getUint32(rec + 8, false);
    const len = dv.getUint32(rec + 12, false);
    tables.set(tag, baseFont.slice(off, off + len));
  }
  for (const [tag, data] of replacements) tables.set(tag, data);
  const sorted = [...tables.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const headerSize = 12 + sorted.length * 16;
  const total = headerSize + sorted.reduce((s, [, d]) => s + ((d.length + 3) & ~3), 0);
  const out = new Uint8Array(total);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, 0x00010000);
  odv.setUint16(4, sorted.length);
  let offset = headerSize;
  sorted.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    out.set(Uint8Array.from(tag, (c) => c.charCodeAt(0)), rec);
    odv.setUint32(rec + 4, 0);
    odv.setUint32(rec + 8, offset);
    odv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  });
  return out;
}

function buildOs2({ version = 4, weightClass = 400, fsSelection = 0x0040 } = {}) {
  const b = [];
  pushU16(b, version); // 0 version
  pushI16(b, 500); // 2 xAvgCharWidth
  pushU16(b, weightClass); // 4 usWeightClass
  pushU16(b, 5); // 6 usWidthClass
  pushI16(b, 0); // 8 fsType
  for (let i = 0; i < 9; i += 1) pushI16(b, 0); // 10..27 sub/superscript + strikeout fields
  pushI16(b, 0); // 28 yStrikeoutPosition + 30 sFamilyClass region (2 fields below keep offsets exact)
  pushI16(b, 0); // sFamilyClass -> next offset 32
  for (let i = 0; i < 10; i += 1) b.push(0); // 32 panose (10 bytes)
  pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); // 42 ulUnicodeRange x4
  b.push(0, 0, 0, 0); // 58 achVendID
  // offset 62 fsSelection
  pushU16(b, fsSelection);
  while (b.length < 96) b.push(0);
  return Uint8Array.from(b);
}

function pushI16(arr, v) { pushU16(arr, v < 0 ? v + 0x10000 : v); }

function buildFvar(axes) {
  const b = [];
  pushU16(b, 1); pushU16(b, 0); // major/minor
  pushU16(b, 16); // offsetToData
  pushU16(b, 1); // designSpaceSize? (unused by reader)
  pushU16(b, axes.length);
  pushU16(b, 20);
  pushU16(b, 0x0002); pushU16(b, 0x0010); // flags/count padding to 16 bytes total
  for (const ax of axes) {
    b.push(...Uint8Array.from(ax.tag, (c) => c.charCodeAt(0)));
    pushI32(b, Math.round(ax.min * 65536));
    pushI32(b, Math.round(ax.def * 65536));
    pushI32(b, Math.round(ax.max * 65536));
    pushU16(b, 0); // instanceCount? axis record is 20 bytes: tag4 + fixed*3 + u16 = 18 -> add 2
    pushU16(b, ax.nameID || 256);
  }
  return Uint8Array.from(b);
}

function buildName(pairs) {
  const records = pairs.map(([nameId, platformId, text]) => ({ nameId, platformId, text }));
  const headerSize = 6 + records.length * 12;
  const storage = [];
  const recBytes = [];
  for (const r of records) {
    const enc = r.platformId === 3 || r.platformId === 0
      ? Array.from(r.text).flatMap((ch) => { const c = ch.codePointAt(0); return [(c >>> 8) & 0xff, c & 0xff]; })
      : Array.from(r.text, (ch) => ch.charCodeAt(0) & 0xff);
    const offInStorage = storage.length;
    storage.push(...enc);
    pushU16(recBytes, r.platformId); // platformID
    pushU16(recBytes, 1); // platformSpecificID (encodingID)
    pushU16(recBytes, 0); // languageID
    pushU16(recBytes, r.nameId); // nameID
    pushU16(recBytes, enc.length); // length
    pushU16(recBytes, offInStorage); // offset (relative to string storage)
  }
  const b = [];
  pushU16(b, 0); // format
  pushU16(b, records.length); // count
  pushU16(b, headerSize); // stringOffset (storage begins right after records)
  b.push(...recBytes, ...storage);
  return Uint8Array.from(b);
}

test('M1088-1: identical font bytes produce identical fingerprint (object key order irrelevant)', () => {
  const font = syntheticFont();
  const a = computeFontFingerprint(font, 0);
  const b = computeFontFingerprint(new Uint8Array(font), 0);
  assert.equal(a.digest, b.digest);
  assert.equal(a.fontHash, b.fontHash);
  assert.equal(a.tablesHash, b.tablesHash);
  assert.equal(a.headCheckSumAdjustment, b.headCheckSumAdjustment);
  assert.deepEqual(a, b);
});

test('M1088-2: result does not depend on the JS object key insertion order that built the fixture', () => {
  // buildCustomTtf reads charAdvances via Object.keys().sort(), but two inputs
  // written with different key order must still yield the same font and digest.
  const left = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600, V: 600, '0': 500 } });
  const right = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { '0': 500, V: 600, A: 600 } });
  assert.deepEqual(left, right);
  assert.equal(computeFontFingerprint(left).digest, computeFontFingerprint(right).digest);
  assert.equal(fnv1a32(left), fnv1a32(right));
});

test('M1088-3: computeTableFingerprint is invariant to table array order (directory order normalization)', () => {
  const font = syntheticFont();
  const tables = listSfntTables(font);
  assert.ok(tables.length > 1);
  const forward = computeTableFingerprint(tables, font);
  const reversed = computeTableFingerprint([...tables].reverse(), font);
  const rotated = computeTableFingerprint([...tables.slice(3), ...tables.slice(0, 3)], font);
  assert.equal(forward, reversed);
  assert.equal(forward, rotated);
});

test('M1088-4: digest covers the whole file and every table byte (single-byte change aliases nothing)', () => {
  const a = syntheticFont({ advances: { A: 600, V: 600 } });
  const b = syntheticFont({ advances: { A: 601, V: 600 } });
  const fa = computeFontFingerprint(a);
  const fb = computeFontFingerprint(b);
  assert.notEqual(fa.fontHash, fb.fontHash, 'hmtx byte change moves the file hash');
  assert.notEqual(fa.tablesHash, fb.tablesHash, 'hmtx byte change moves the table hash');
  assert.notEqual(fa.digest, fb.digest);
});

test('M1088-5: differing family names produce distinct fingerprints', () => {
  const base = syntheticFont();
  const famA = assembleWith(base, [['name', buildName([[1, 3, 'Alpha Sans']])]]);
  const famB = assembleWith(base, [['name', buildName([[1, 3, 'Beta Sans']])]]);
  const fa = computeFontFingerprint(famA);
  const fb = computeFontFingerprint(famB);
  assert.equal(fa.familyName, 'Alpha Sans');
  assert.equal(fb.familyName, 'Beta Sans');
  assert.notEqual(fa.digest, fb.digest, 'family change must not share a fingerprint');
  assert.ok(fa.digest.includes(':fam:Alpha Sans'), `digest carries family: ${fa.digest}`);
  assert.ok(fb.digest.includes(':fam:Beta Sans'), `digest carries family: ${fb.digest}`);
});

test('M1088-6: differing OS/2 weightClass (and fsSelection italic bit) produce distinct fingerprints', () => {
  const base = syntheticFont();
  const regular = computeFontFingerprint(assembleWith(base, [['OS/2', buildOs2({ weightClass: 400, fsSelection: 0x0040 })]]));
  const bold = computeFontFingerprint(assembleWith(base, [['OS/2', buildOs2({ weightClass: 700, fsSelection: 0x0020 })]]));
  const italic = computeFontFingerprint(assembleWith(base, [['OS/2', buildOs2({ weightClass: 400, fsSelection: 0x0041 })]]));
  assert.equal(regular.weightClass, 400);
  assert.equal(bold.weightClass, 700);
  assert.equal(regular.isItalic, false);
  assert.equal(italic.isItalic, true);
  assert.notEqual(regular.digest, bold.digest, 'weight change must not share a fingerprint');
  assert.notEqual(regular.digest, italic.digest, 'style (italic bit) change must not share a fingerprint');
  assert.ok(regular.digest.includes(':usw:400:'), `digest carries weight: ${regular.digest}`);
  assert.ok(bold.digest.includes(':usw:700:'), `digest carries weight: ${bold.digest}`);
});

test('M1088-7: differing variable-font axes produce distinct fingerprints', () => {
  const base = syntheticFont();
  const wght = computeFontFingerprint(assembleWith(base, [['fvar', buildFvar([{ tag: 'wght', min: 100, def: 400, max: 900 }])]]));
  const wghtNarrow = computeFontFingerprint(assembleWith(base, [['fvar', buildFvar([{ tag: 'wght', min: 100, def: 400, max: 700 }])]]));
  const wdth = computeFontFingerprint(assembleWith(base, [['fvar', buildFvar([{ tag: 'wdth', min: 50, def: 100, max: 200 }])]]));
  assert.deepEqual(wght.variableAxes, [{ tag: 'wght', minValue: 100, defaultValue: 400, maxValue: 900 }]);
  assert.notEqual(wght.digest, wghtNarrow.digest, 'axis max change must not share a fingerprint');
  assert.notEqual(wght.digest, wdth.digest, 'axis tag change must not share a fingerprint');
  assert.ok(wght.digest.includes(':axes:wght:100/400/900'), `digest carries axes: ${wght.digest}`);
});

test('M1088-8: TTC faces of one file are distinguished by faceIndex (same file hash, different digest)', () => {
  const face0 = syntheticFont({ advances: { A: 600 } });
  const face1 = syntheticFont({ advances: { A: 900 } });
  const ttc = buildTtc([face0, face1]);
  const f0 = computeFontFingerprint(ttc, 0);
  const f1 = computeFontFingerprint(ttc, 1);
  assert.equal(f0.fontHash, f1.fontHash, 'file-level hash is shared across faces');
  assert.notEqual(f0.digest, f1.digest, 'face digests differ');
  assert.ok(f0.digest.endsWith(':face:0') || f0.digest.includes(':face:0'), `digest carries face: ${f0.digest}`);
  assert.ok(f1.digest.includes(':face:1'), `digest carries face: ${f1.digest}`);
});

test('M1088-9: backing view shape (ArrayBuffer / offset DataView / subarray) does not change the fingerprint', () => {
  const font = syntheticFont();
  const expected = computeFontFingerprint(font);
  assert.equal(computeFontFingerprint(font.buffer).digest, expected.digest);
  assert.equal(computeFontFingerprint(new DataView(font.buffer)).digest, expected.digest);
  const padded = new Uint8Array(font.length + 5);
  padded.set(font, 5);
  assert.equal(computeFontFingerprint(padded.subarray(5)).digest, expected.digest);
  assert.equal(computeFontFingerprint(new DataView(padded.buffer, 5, font.length)).digest, expected.digest);
  assert.equal(fnv1a32(padded.subarray(5)), expected.fontHash);
});

test('M1088-10: output type and hex lengths stay stable', () => {
  const fp = computeFontFingerprint(syntheticFont());
  assert.equal(typeof fp.fontHash, 'number');
  assert.equal(typeof fp.tablesHash, 'number');
  assert.equal(typeof fp.fontHashHex, 'string');
  assert.equal(fp.fontHashHex.length, 8);
  assert.equal(fp.tablesHashHex.length, 8);
  assert.match(fp.fontHashHex, /^[0-9a-f]{8}$/);
  assert.match(fp.tablesHashHex, /^[0-9a-f]{8}$/);
  assert.equal(typeof fp.digest, 'string');
  assert.ok(fp.digest.startsWith('fnv:'));
  assert.ok(fp.digest.includes(':tbl:'));
  assert.ok(fp.digest.includes(':hca:'));
  assert.equal(FNV_LENGTH(fp.digest), fp.digest.length);
  function FNV_LENGTH(s) { return s.length; }
  assert.equal(toHex32(fp.fontHash), fp.fontHashHex);
  assert.equal(toHex32(fp.tablesHash), fp.tablesHashHex);
  assert.equal(fnv1a32Hex(syntheticFont()), fp.fontHashHex);
  assert.equal(normalizeHashValue(fp.fontHash).hex, fp.fontHashHex);
});

test('M1088-11: head checkSumAdjustment is part of the digest', () => {
  const base = syntheticFont();
  const head = tableData(base, 'head').slice();
  const before = computeFontFingerprint(base);
  const patched = assembleWith(base, [['head', (() => {
    const h = head.slice();
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    dv.setUint32(8, 0x12345678, false);
    return h;
  })()]]);
  const after = computeFontFingerprint(patched);
  assert.equal(before.headCheckSumAdjustment, 0);
  assert.equal(after.headCheckSumAdjustment, 0x12345678);
  assert.notEqual(before.digest, after.digest);
  assert.ok(after.digest.includes(':hca:12345678'), `digest carries hca: ${after.digest}`);
});

test('M1088-12: GSUB/liga presence is reachable and distinct fonts keep distinct digests', () => {
  const ligaFont = buildGsubLigaTtf({ A: 600, V: 600, f: 300, i: 300 }, [
    { components: ['f', 'i'], result: 'f' },
  ]);
  const plainFont = syntheticFont();
  const fl = computeFontFingerprint(ligaFont);
  const fp = computeFontFingerprint(plainFont);
  assert.equal(fl.hasGsub, true);
  assert.equal(fl.hasLiga, true);
  assert.equal(fp.hasLiga, false);
  assert.notEqual(fl.digest, fp.digest);
});

test('M1088-13: malformed/short table tags cannot alias a well-formed tag in the table hash', () => {
  const font = syntheticFont();
  const tables = listSfntTables(font);
  const headOnly = tables.filter((t) => t.tag === 'head');
  assert.equal(headOnly.length, 1);
  const malformed = headOnly.map((t) => ({ ...t, tag: 'hea' }));
  assert.notEqual(
    computeTableFingerprint(malformed, font),
    computeTableFingerprint(headOnly, font),
    'a 3-char tag must not hash identically to the 4-char tag it prefixes',
  );
});
