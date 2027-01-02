import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeUst1,
  decodeUst1Clearable,
  decodeUst1FrozenShared,
  encodeUst1,
  getUst1String,
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_FLAG_HAS_STRING_POOL,
  UST1_MAGIC_BYTES,
  UST1_MAGIC_WORD,
} from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables, SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';

function fnv1a32WithZeroChecksum(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = i >= 56 && i < 60 ? 0 : bytes[i];
    hash = Math.imul(hash ^ b, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRING_PIECES = [
  'alpha', 'beta_gamma', 'res://img.png', 'Inter', '中文测试', '🚀🎨😀', 'éüñ', 'a'.repeat(65),
  'zz', '', '日本語のテキスト', '𝄞 musical', 'plain-ascii-0123456789',
];

function randomString(rnd, i) {
  const pieces = 1 + Math.floor(rnd() * 3);
  let s = '';
  for (let k = 0; k < pieces; k += 1) s += STRING_PIECES[Math.floor(rnd() * STRING_PIECES.length)];
  if (rnd() < 0.5) s += `_${i}`;
  if (rnd() < 0.15) s = 'x'.repeat(200 + Math.floor(rnd() * 300));
  return s;
}

function randInt(rnd, lo, hi) {
  return lo + Math.floor(rnd() * (hi - lo + 1));
}

function randF32(rnd) {
  return Math.round((rnd() * 200 - 100) * 4) / 4;
}

function makeDoc(rnd, seed) {
  const strings = [];
  const count = randInt(rnd, 0, 24);
  for (let i = 0; i < count; i += 1) strings.push(randomString(rnd, i));
  const uniqueStrings = [...new Set(strings)];
  const sid = () => (uniqueStrings.length === 0 ? 0 : 1 + Math.floor(rnd() * uniqueStrings.length));
  const len = (unit) => ({ value: unit === 0 ? 0 : randF32(rnd), unit });
  const tables = createSideTables();
  const nGrad = randInt(rnd, 0, 6);
  for (let i = 0; i < nGrad; i += 1) {
    const stops = [];
    const sc = randInt(rnd, 1, 3);
    for (let k = 0; k < sc; k += 1) stops.push({ offset: len(2), color: [rnd(), rnd(), rnd(), rnd()] });
    tables.gradients.push({
      kind: randInt(rnd, 1, 6),
      angle: len(1),
      center: { x: len(2), y: len(2) },
      end: { x: len(0), y: len(0) },
      shape: randInt(rnd, 0, 2),
      sizeKind: randInt(rnd, 0, 5),
      sizeX: len(2),
      sizeY: len(2),
      stops,
    });
  }
  const nImg = randInt(rnd, 0, 6);
  const axisPos = () => {
    const kind = randInt(rnd, 0, 2);
    if (kind === 0) return { kind: 0, keyword: 0, unit: 0, value: 0 };
    if (kind === 1) return { kind: 1, keyword: randInt(rnd, 1, 5), unit: 0, value: 0 };
    return { kind: 2, keyword: 0, unit: randInt(rnd, 1, 2), value: randF32(rnd) };
  };
  for (let i = 0; i < nImg; i += 1) {
    tables.images.push({
      resourceId: sid(),
      intrinsicWidth: randF32(rnd) + 200,
      intrinsicHeight: randF32(rnd) + 200,
      objectFit: randInt(rnd, 0, 4),
      objectPositionX: axisPos(),
      objectPositionY: axisPos(),
    });
  }
  const nText = randInt(rnd, 0, 6);
  for (let i = 0; i < nText; i += 1) {
    tables.textExtras.push({
      hasTextStroke: rnd() < 0.5,
      textStrokeWidth: Math.abs(randF32(rnd)),
      textStrokeColor: [rnd(), rnd(), rnd(), 1],
      hasTextFillColor: rnd() < 0.5,
      textFillColor: [rnd(), rnd(), rnd(), 1],
      fontVariantNumericMask: 0,
      fontFamilyId: sid(),
      fontStyle: randInt(rnd, 0, 3),
      whiteSpace: randInt(rnd, 0, 2),
      wordBreak: randInt(rnd, 0, 2),
      overflowWrap: randInt(rnd, 0, 2),
      flexBasisKind: 0,
      flexBasisValue: 0,
      flexBasisPxTerm: 0,
    });
  }
  const nGrid = randInt(rnd, 0, 4);
  for (let i = 0; i < nGrid; i += 1) {
    const tracks = [];
    const tc = randInt(rnd, 1, 3);
    for (let k = 0; k < tc; k += 1) {
      tracks.push({
        kind: 2,
        unit: 1,
        value: randInt(rnd, 0, 50) + 0.5 * k,
        countKind: 0,
        count: 0,
        min: null,
        max: null,
        fitValue: null,
        tracks: [],
        nameIds: [],
      });
    }
    tables.gridTracks.push({
      axis: randInt(rnd, 1, 2),
      tracks,
      columnTracks: [],
      rowTracks: [],
      autoFlow: 0,
      columnStart: { kind: 0, value: 0, name: 0 },
      columnEnd: { kind: 0, value: 0, name: 0 },
      rowStart: { kind: 0, value: 0, name: 0 },
      rowEnd: { kind: 0, value: 0, name: 0 },
      flags: 0,
      autoColumns: [],
      autoRows: [],
    });
  }
  return { tables, strings: uniqueStrings, styleCount: seed % 97 };
}

function assertBytesEqual(a, b, label) {
  assert.equal(a.length, b.length, `${label}: byte length`);
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `${label}: byte ${i}`);
}

function assertStreamSelfConsistent(bytes) {
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length % 4, 0);
  for (let i = 0; i < 4; i += 1) assert.equal(bytes[i], UST1_MAGIC_BYTES[i], `magic byte ${i}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = (i) => view.getUint32(i * 4, true);
  assert.equal(w(0), UST1_MAGIC_WORD);
  assert.equal(w(1), 1, 'version');
  assert.equal(w(2), 1, 'schemaRev');
  assert.equal(w(3), 1, 'styleSchemaRev');
  assert.equal(w(5), bytes.length / 4, 'totalWords matches byte length');
  assert.equal(w(7), 12, 'tableCount');
  assert.equal(w(11), 16, 'tableDirOffsetWords');
  assert.equal(w(12), 72, 'tableDirWordCount');
  assert.equal(w(13), 0);
  assert.equal(w(15), 0);
  assert.equal(w(14), fnv1a32WithZeroChecksum(bytes), 'FNV-1a checksum32');

  let prevOffset = 88;
  for (let t = 0; t < 12; t += 1) {
    const base = 16 + t * 6;
    assert.equal(w(base), t, `dir[${t}].kind`);
    assert.equal(w(base + 1), 1, `dir[${t}].tableVersion`);
    assert.equal(w(base + 3), 0, `dir[${t}].fieldMaskHi`);
    const rowsOffset = w(base + 5);
    assert.ok(rowsOffset >= prevOffset, `dir[${t}].rowsOffsetWords >= previous table offset`);
    prevOffset = rowsOffset;
  }
  const afterRows = w(9) > 0 ? w(9) : w(5);
  assert.ok(afterRows >= prevOffset, 'last table rows precede string pool / stream end');
  if (w(8) > 0) {
    assert.equal(w(9) + w(10), w(5), 'string pool extends to exact end of stream');
  }
}

test('M967 encode/decode round-trip, spec header layout and canonical normalization across randomized documents', () => {
  assertStreamSelfConsistent(encodeUst1({ tables: createSideTables(), strings: [], styleCount: 0 }));
  for (let seed = 1; seed <= 40; seed += 1) {
    const rnd = mulberry32(seed * 2654435761);
    const doc = makeDoc(rnd, seed);
    for (const canonical of [true, false]) {
      let input = doc;
      let expectStrings = doc.strings;
      if (!canonical) {
        // Non-canonical encode rejects duplicate rows/strings by design
        // (`validateDocument(doc, true)`); derive a duplicate-free fixture via
        // canonical normalization, then verify lossless non-canonical round-trip.
        const canonDoc = decodeUst1(encodeUst1(doc, { canonical: true }));
        input = { tables: canonDoc.tables, strings: canonDoc.strings, styleCount: doc.styleCount };
        expectStrings = canonDoc.strings;
      }
      const bytes = encodeUst1(input, { canonical });
      assertStreamSelfConsistent(bytes);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const flags = view.getUint32(4 * 4, true);
      assert.equal(Boolean(flags & UST1_FLAG_HAS_STRING_POOL), expectStrings.length > 0);
      assert.equal(Boolean(flags & UST1_FLAG_CANONICAL_SORTED_ROWS), canonical);

      const decoded = decodeUst1(bytes);
      assert.equal(decoded.styleCount, input.styleCount);
      assert.equal(decoded.header.styleCount, input.styleCount);
      assert.equal(decoded.header.flags, flags);
      assert.equal(decoded.directory.length, 12);
      for (let k = 0; k < 12; k += 1) {
        assert.equal(decoded.directory[k].kind, k);
        assert.equal(decoded.directory[k].rowCount, input.tables[SIDE_TABLE_KIND[k]].length, `seed ${seed} kind ${SIDE_TABLE_KIND[k]} rowCount`);
      }
      if (!canonical) {
        assert.deepStrictEqual(decoded.strings, expectStrings);
      } else {
        assert.deepStrictEqual(new Set(decoded.strings), new Set(expectStrings));
        for (let i = 1; i < decoded.strings.length; i += 1) {
          assert.ok(
            Buffer.compare(Buffer.from(decoded.strings[i - 1], 'utf8'), Buffer.from(decoded.strings[i], 'utf8')) < 0,
            `canonical strings strictly ascending in UTF-8 bytes at ${i}`,
          );
        }
      }
      if (!canonical) {
        for (const kind of SIDE_TABLE_KIND) {
          assert.deepStrictEqual(decoded.tables[kind], input.tables[kind], `seed ${seed} non-canonical exact ${kind}`);
        }
      }
      const reBytes = encodeUst1(decoded, { canonical });
      assertBytesEqual(reBytes, bytes, `seed ${seed} canonical=${canonical} re-encode`);
    }
  }
});

test('M967 hand-computed exact stream: header words, string pool offsets/UTF-8 bytes, padding and image row words', () => {
  const tables = createSideTables();
  tables.images.push({
    resourceId: 2, intrinsicWidth: 64, intrinsicHeight: 32, objectFit: 1,
    objectPositionX: { kind: 0, keyword: 0, unit: 0, value: 0 },
    objectPositionY: { kind: 0, keyword: 0, unit: 0, value: 0 },
  });
  const bytes = encodeUst1({ tables, strings: ['alpha', '中🚀'], styleCount: 5 });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = (i) => view.getUint32(i * 4, true);

  assert.equal(bytes.length, 108 * 4);
  assert.equal(w(4), UST1_FLAG_HAS_STRING_POOL);
  assert.equal(w(6), 5);
  assert.equal(w(8), 2);
  assert.equal(w(9), 102, 'poolOffsetWords: 88 + 14 image words');
  assert.equal(w(10), 6, '3 offset words + 3 data words');
  const imgDir = 16 + 11 * 6;
  assert.equal(w(imgDir + 4), 1, 'images rowCount');
  assert.equal(w(imgDir + 5), 88, 'images rowsOffsetWords');
  assert.equal(w(88), 2, 'image.resourceId StringId');
  assert.equal(view.getFloat32(89 * 4, true), 64);
  assert.equal(view.getFloat32(90 * 4, true), 32);

  // Pool at word 102: offsets [0, 5, 5 + 3 + 4 = 12], then UTF-8 'alpha' + '中🚀' + 0 padding.
  assert.equal(w(102), 0);
  assert.equal(w(103), 5);
  assert.equal(w(104), 12);
  const poolByteStart = 105 * 4;
  const expectedTail = [0x61, 0x6c, 0x70, 0x68, 0x61, 0xe4, 0xb8, 0xad, 0xf0, 0x9f, 0x9a, 0x80];
  for (let i = 0; i < expectedTail.length; i += 1) {
    assert.equal(bytes[poolByteStart + i], expectedTail[i], `pool byte ${i}`);
  }

  const decoded = decodeUst1(bytes);
  assert.deepStrictEqual(decoded.strings, ['alpha', '中🚀']);
  assert.equal(decoded.tables.images.length, 1);
  assert.equal(decoded.tables.images[0].resourceId, 2);
  assert.equal(decoded.tables.images[0].intrinsicWidth, 64);
  assert.equal(decoded.tables.images[0].intrinsicHeight, 32);
  assert.equal(decoded.tables.images[0].objectFit, 1);
  assert.equal(getUst1String(decoded, 1), 'alpha');
  assert.equal(getUst1String(decoded, 2), '中🚀');
  assert.equal(getUst1String(decoded, 0), null);
  assert.throws(() => getUst1String(decoded, 3), RangeError);

  const second = decodeUst1(bytes);
  assert.notEqual(second, decoded, 'default decodeUst1 returns an independent clone');
  assert.deepStrictEqual(second, decoded);
  const frozenA = decodeUst1FrozenShared(bytes);
  const frozenB = decodeUst1FrozenShared(bytes.slice());
  assert.equal(frozenA, frozenB, 'identical content shares frozen memo entry');
  assert.equal(Object.isFrozen(frozenA), true);
  assert.equal(Object.isFrozen(frozenA.tables.images), true);
  assert.throws(() => { frozenA.strings[0] = 'mutated'; }, TypeError);

  assert.deepStrictEqual(decodeUst1Clearable(new Uint8Array(0)), null);
  assert.deepStrictEqual(decodeUst1Clearable(bytes), decoded);
});

test('M967 unaligned and offset views decode to identical content without reading sentinel bytes', () => {
  const rnd = mulberry32(0x967abc);
  const doc = makeDoc(rnd, 7);
  const bytes = encodeUst1(doc);
  const expected = decodeUst1(bytes);
  for (const offset of [1, 2, 3, 4, 5]) {
    const backing = new Uint8Array(offset + bytes.length + 3);
    backing.fill(0x5a);
    backing.set(bytes, offset);
    const view = backing.subarray(offset, offset + bytes.length);
    assert.deepStrictEqual(decodeUst1(view), expected, `offset ${offset}`);
    assert.deepStrictEqual(decodeUst1(view, { uncached: true }), expected, `offset ${offset} uncached`);
    const shared = decodeUst1FrozenShared(view);
    assert.deepStrictEqual(shared, expected, `offset ${offset} frozen shared`);
    assert.equal(Object.isFrozen(shared), true);
  }
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.deepStrictEqual(decodeUst1(ab), expected, 'ArrayBuffer input accepted');
});

test('M967 corrupted streams and invalid encode inputs throw exact typed errors', () => {
  const tables = createSideTables();
  const valid = encodeUst1({ tables, strings: ['abc', 'defgh'], styleCount: 2 });
  const viewOf = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const expectRange = (bytes, msgPart) => {
    assert.throws(
      () => decodeUst1(bytes),
      (err) => err instanceof RangeError && err.message.startsWith('decodeUst1:') && err.message.includes(msgPart),
      `expected decodeUst1 RangeError containing ${JSON.stringify(msgPart)}`,
    );
    assert.throws(() => decodeUst1FrozenShared(bytes), RangeError);
  };

  expectRange(new Uint8Array(0), 'empty UST1 stream');
  expectRange(new Uint8Array(6), 'is not a multiple of 4');
  expectRange(new Uint8Array(32), 'truncated UST1 header');
  expectRange(valid.subarray(0, valid.length - 4), 'does not match actual');

  const badMagic = valid.slice();
  badMagic[0] = 0x00;
  expectRange(badMagic, 'bad UST1 magic');

  const badVersion = valid.slice();
  viewOf(badVersion).setUint32(4, 2, true);
  expectRange(badVersion, 'unsupported UST1 version 2');

  const reservedNonZero = valid.slice();
  viewOf(reservedNonZero).setUint32(13 * 4, 1, true);
  expectRange(reservedNonZero, 'reserved header word 13 is non-zero');

  const bitflip = valid.slice();
  bitflip[bitflip.length - 1] ^= 0x40;
  expectRange(bitflip, 'checksum mismatch');

  // Corrupt the string-pool UTF-8 bytes AND reseal checksum32 so decode reaches
  // UTF-8 validation (checksum is verified first).
  const badUtf8 = valid.slice();
  const poolWord = viewOf(badUtf8).getUint32(9 * 4, true);
  const byteAreaWord = poolWord + 3; // stringCount=2 -> 3 offset words
  assert.equal(viewOf(valid).getUint32((poolWord + 2) * 4, true), 8, 'offsets end at byte 8 (abc=3 + defgh=5)');
  badUtf8[byteAreaWord * 4] = 0xff; // invalid standalone UTF-8 byte for first string
  resealChecksum(badUtf8);
  assert.throws(
    () => decodeUst1(badUtf8),
    (err) => err instanceof RangeError && err.message.startsWith('decodeUst1:'),
    'corrupt UTF-8 inside pool with valid checksum fails closed',
  );
  assert.throws(() => decodeUst1FrozenShared(badUtf8), RangeError);

  assert.throws(() => encodeUst1({ tables: createSideTables(), strings: ['dup', 'dup'], styleCount: 0 }),
    (e) => e instanceof RangeError && e.message === 'encodeUst1: string 1 is a duplicate');
  assert.throws(() => encodeUst1({ tables: createSideTables(), strings: ['\ud800'], styleCount: 0 }),
    (e) => e instanceof RangeError && e.message.includes('lone UTF-16 surrogate'));
  assert.throws(() => encodeUst1({ tables: createSideTables(), strings: ['a'], styleCount: 0 }, { canonical: 'yes' }),
    (e) => e instanceof TypeError && e.message === 'encodeUst1: options.canonical must be a boolean');
  assert.throws(() => encodeUst1(null),
    (e) => e instanceof TypeError && e.message.startsWith('encodeUst1: input must be a plain object'));
  assert.throws(() => decodeUst1(null),
    (e) => e instanceof TypeError && e.message === 'decodeUst1: expected a Uint8Array or ArrayBuffer');
  assert.throws(() => decodeUst1(valid, { uncached: 'yes' }),
    (e) => e instanceof TypeError && e.message === 'decodeUst1: decodeUst1 options.uncached must be a boolean');
  assert.throws(() => decodeUst1FrozenShared(null),
    (e) => e instanceof TypeError && e.message === 'decodeUst1FrozenShared: expected a Uint8Array or ArrayBuffer');
});

function resealChecksum(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(56, fnv1a32WithZeroChecksum(bytes), true);
}

test('M967 string pool edge encodings round-trip exactly and re-encode deterministically', () => {
  const strings = [
    'ascii-only-string',
    '中文混合🚀emoji🎨test',
    'é'.repeat(5000),
    'a'.repeat(5000),
    '',
    'z',
    '𝄞𝄞𝄞',
  ];
  const tables = createSideTables();
  const bytes = encodeUst1({ tables, strings, styleCount: 3 });
  assertStreamSelfConsistent(bytes);
  const cur = decodeUst1(bytes);
  assert.deepStrictEqual(cur.strings, strings);
  assert.equal(cur.styleCount, 3);
  assertBytesEqual(encodeUst1(cur), bytes, 're-encode');
  assert.deepStrictEqual(decodeUst1(encodeUst1({ tables, strings: [], styleCount: 3 })).strings, []);
});
