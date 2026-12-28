import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SECTION_KIND,
  AIR_HEADER_BYTES,
  AIR_DIR_ENTRY_BYTES,
  AIR_NIL_INDEX,
} from '../../src/air-contracts/abi.mjs';
import {
  AirFormatError,
  AIR_ERROR_CODES,
  encodeAirPackage,
  decodeAirPackage,
  encodeLayoutInit,
  decodeLayoutInit,
  encodeMeta,
  decodeMeta,
} from '../../src/air-ir/index.mjs';

const K = SECTION_KIND;
const BAD_VALUE = AIR_ERROR_CODES.BAD_VALUE;
const UNKNOWN_KIND = AIR_ERROR_CODES.UNKNOWN_KIND;
const BAD_MAGIC = AIR_ERROR_CODES.BAD_MAGIC;

function dvOf(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

function clone(bytes) {
  return new Uint8Array(bytes);
}

function assertAirError(fn, code) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected AirFormatError');
  assert.ok(err instanceof AirFormatError, `expected AirFormatError, got ${err.constructor.name}: ${err.message}`);
  assert.equal(err.name, 'AirFormatError');
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
  return err;
}

function roundTrip(input) {
  const pkg = encodeAirPackage(input);
  return { pkg, dec: decodeAirPackage(pkg) };
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Mission scenario: empty records / empty packages
// ---------------------------------------------------------------------------

test('fuzz: empty package {} and {sections:[]} round-trip, meta variants', () => {
  for (const input of [{}, { sections: [] }, { sections: undefined }, { sections: [], flags: 0 }]) {
    const { pkg, dec } = roundTrip(input);
    assert.equal(pkg.byteLength, AIR_HEADER_BYTES);
    assert.equal(dec.header.sectionCount, 0);
    assert.deepEqual(dec.sections, []);
    assert.equal(dec.getSection(K.STRINGS), null);
    assert.equal(dec.hasSection(K.META), false);
  }
  // meta: undefined means "no META section"; meta: null is a real META value.
  assert.equal(roundTrip({ sections: [], meta: undefined }).dec.hasSection(K.META), false);
  const nullMeta = roundTrip({ sections: [], meta: null }).dec;
  assert.equal(nullMeta.hasSection(K.META), true);
  assert.equal(nullMeta.getSection(K.META).value, null);
  // meta omitted entirely with sections present.
  const noMeta = roundTrip({ sections: [{ kind: K.BLOB, bytes: new Uint8Array([1]), itemCount: 0 }] }).dec;
  assert.equal(noMeta.hasSection(K.META), false);
});

test('fuzz: empty records in every value section round-trip', () => {
  const { dec } = roundTrip({
    sections: [
      { kind: K.STRINGS, value: [] },
      { kind: K.NODES, value: [] },
      { kind: K.ATTRS, value: [] },
      { kind: K.TEXT_SLOTS, value: [] },
      { kind: K.LAYOUT_INIT, value: [] },
      { kind: K.RESOURCES, value: { descriptors: [], blob: new Uint8Array(0) } },
      { kind: K.BLOB, bytes: new Uint8Array(0), itemCount: 0 },
    ],
  });
  assert.deepEqual(dec.getSection(K.STRINGS).value, []);
  assert.deepEqual(dec.getSection(K.NODES).value, []);
  assert.deepEqual(dec.getSection(K.ATTRS).value, []);
  assert.deepEqual(dec.getSection(K.TEXT_SLOTS).value, []);
  assert.deepEqual(dec.getSection(K.LAYOUT_INIT).value, []);
  assert.deepEqual(dec.getSection(K.RESOURCES).value.descriptors, []);
  assert.equal(dec.getSection(K.RESOURCES).value.blob.byteLength, 0);
  assert.equal(dec.getSection(K.BLOB).value.byteLength, 0);
});

test('fuzz: empty-object records default uint32/float fields to zero', () => {
  const { dec } = roundTrip({
    sections: [
      { kind: K.NODES, value: [{}] },
      { kind: K.ATTRS, value: [{}] },
      { kind: K.TEXT_SLOTS, value: [{}] },
      { kind: K.RESOURCES, value: { descriptors: [{}], blob: new Uint8Array(0) } },
    ],
  });
  assert.deepEqual(dec.getSection(K.NODES).value[0], {
    parent: 0, firstChild: 0, nextSibling: 0, tagId: 0, flags: 0,
    textStrId: 0, styleClassId: 0, attrStart: 0, attrCount: 0, aux: 0,
  });
  assert.deepEqual(dec.getSection(K.ATTRS).value[0], { nameStrId: 0, valueStrId: 0 });
  assert.deepEqual(dec.getSection(K.TEXT_SLOTS).value[0], { nodeIdx: 0, slotKind: 0, strId: 0, flags: 0 });
  assert.deepEqual(dec.getSection(K.RESOURCES).value.descriptors[0], {
    id: 0, kind: 0, offset: 0, byteLength: 0, aux: 0,
  });
});

// ---------------------------------------------------------------------------
// Mission scenario: nested arrays/objects (meta JSON tree)
// ---------------------------------------------------------------------------

test('fuzz: deeply nested meta arrays/objects round-trip exactly', () => {
  const meta = {
    a: [1, [2, [3, { deep: 'x' }]]],
    b: { c: [true, null, 's'] },
    d: [[], [[]]],
    e: [{ f: [0.5, -2.25, 1e21] }],
  };
  const { dec } = roundTrip({ sections: [], meta });
  assert.deepEqual(dec.getSection(K.META).value, meta);
});

test('fuzz: meta nesting depth 60 round-trips', () => {
  let meta = { leaf: 42 };
  for (let i = 0; i < 60; i++) meta = { n: meta };
  const { dec } = roundTrip({ sections: [], meta });
  let v = dec.getSection(K.META).value;
  for (let i = 0; i < 60; i++) v = v.n;
  assert.equal(v.leaf, 42);
});

test('fuzz: meta JSON semantics for holes, undefined, functions, symbols, Date, NaN', () => {
  // Array holes become null; object properties with undefined/function/symbol
  // values are dropped (stock JSON.stringify semantics, pinned here so a
  // future change to the JSON path is a conscious contract change).
  assert.deepEqual(decodeMeta(encodeMeta([1, , 3])), [1, null, 3]);
  assert.deepEqual(roundTrip({ sections: [], meta: { a: undefined, b: 1 } }).dec.getSection(K.META).value, { b: 1 });
  assert.deepEqual(
    roundTrip({ sections: [], meta: { f() {}, g: () => 1, a: 2 } }).dec.getSection(K.META).value,
    { a: 2 },
  );
  assert.deepEqual(
    roundTrip({ sections: [], meta: { [Symbol('s')]: 1, a: 2 } }).dec.getSection(K.META).value,
    { a: 2 },
  );
  assert.deepEqual(
    roundTrip({ sections: [], meta: { t: new Date(0) } }).dec.getSection(K.META).value,
    { t: '1970-01-01T00:00:00.000Z' },
  );
  assert.deepEqual(
    roundTrip({ sections: [], meta: { a: NaN, b: Infinity, c: -Infinity } }).dec.getSection(K.META).value,
    { a: null, b: null, c: null },
  );
  // -0 serializes as "0" under JSON; the META path is JSON, not float32.
  const negZero = roundTrip({ sections: [], meta: { n: -0 } }).dec.getSection(K.META).value;
  assert.equal(Object.is(negZero.n, -0), false);
  assert.equal(negZero.n, 0);
  // Custom toJSON is honored by JSON.stringify.
  assert.deepEqual(
    roundTrip({ sections: [], meta: { x: 1, toJSON() { return { y: 2 }; } } }).dec.getSection(K.META).value,
    { y: 2 },
  );
});

test('fuzz: meta number extremes round-trip through JSON', () => {
  const meta = { i: 1, f: -1.5, big: 9007199254740993, tiny: 5e-324, huge: 1.7976931348623157e308, exp: 1e21, neg: -0.0001 };
  const { dec } = roundTrip({ sections: [], meta });
  // 9007199254740993 is not exactly representable in f64; JSON round-trips the f64 value.
  assert.deepEqual(dec.getSection(K.META).value, JSON.parse(JSON.stringify(meta)));
});

test('fuzz: unserializable meta (BigInt, function, circular) rejects with bad-json', () => {
  assertAirError(() => encodeAirPackage({ sections: [], meta: { n: 10n } }), AIR_ERROR_CODES.BAD_JSON);
  assertAirError(() => encodeAirPackage({ sections: [], meta: () => 1 }), AIR_ERROR_CODES.BAD_JSON);
  const circ = {};
  circ.self = circ;
  assertAirError(() => encodeAirPackage({ sections: [], meta: circ }), AIR_ERROR_CODES.BAD_JSON);
});

// ---------------------------------------------------------------------------
// Mission scenario: strings incl. CJK/emoji; byte-length vs codepoint length
// ---------------------------------------------------------------------------

test('fuzz: CJK/emoji/mixed strings round-trip with exact byte-length offsets', () => {
  const values = ['', 'hello', '中文', '😀 emoji', 'a中😀b', 'é', '𝄞', 'a\0b', 'line\nbreak\ttab"quote\\'];
  const { pkg, dec } = roundTrip({ sections: [{ kind: K.STRINGS, value: values }] });
  assert.deepEqual(dec.getSection(K.STRINGS).value, values);
  // Offsets are UTF-8 BYTE offsets, never JS string .length (UTF-16 units):
  // verify the on-disk table directly so a char-count regression cannot hide.
  const stringsEntry = dec.sections.find((s) => s.kind === K.STRINGS);
  const dv = dvOf(pkg);
  const base = stringsEntry.offset;
  const count = dv.getUint32(base, true);
  assert.equal(count, values.length);
  let expectedOff = (count + 2) * 4;
  assert.equal(dv.getUint32(base + 4, true), expectedOff, 'offsets[0] must equal (count+2)*4');
  for (let i = 0; i < count; i++) {
    const sliceLen = dv.getUint32(base + 4 + (i + 1) * 4, true) - dv.getUint32(base + 4 + i * 4, true);
    const byteLen = new TextEncoder().encode(values[i]).length;
    assert.equal(sliceLen, byteLen, `string ${i} byte length`);
    assert.equal(dv.getUint32(base + 4 + i * 4, true), expectedOff);
    expectedOff += byteLen;
  }
  assert.equal(dv.getUint32(base + 4 + count * 4, true), stringsEntry.byteLength);
});

test('fuzz: multibyte strings whose UTF-16 length differs from byte length do not shift indexes', () => {
  // '中' is 1 UTF-16 unit / 3 bytes; '😀' is 2 units / 4 bytes. A decoder
  // slicing by string length would corrupt every following entry.
  const values = ['中', '😀', '中😀中', 'a', '😀😀😀', 'tail'];
  const { dec } = roundTrip({ sections: [{ kind: K.STRINGS, value: values }] });
  assert.deepEqual(dec.getSection(K.STRINGS).value, values);
  // Re-encode the decoded pool: byte-identical section bytes prove indexes held.
  const again = roundTrip({ sections: [{ kind: K.STRINGS, value: dec.getSection(K.STRINGS).value }] });
  assert.deepEqual(again.dec.getSection(K.STRINGS).value, values);
});

test('fuzz: string counts at power-of-two boundaries round-trip', () => {
  for (const n of [0, 1, 2, 3, 127, 128, 255, 256, 300, 5000]) {
    const values = Array.from({ length: n }, (_, i) => (i % 7 === 0 ? `s${i}中` : `s${i}`));
    const { dec } = roundTrip({ sections: [{ kind: K.STRINGS, value: values }] });
    assert.deepEqual(dec.getSection(K.STRINGS).value, values, `count ${n}`);
  }
});

test('fuzz: string byte-length boundaries 63/64/127/128/255/256 round-trip', () => {
  for (const char of ['a', '中', '😀']) {
    for (const n of [0, 1, 63, 64, 127, 128, 255, 256, 1000]) {
      const s = char.repeat(n);
      const { dec } = roundTrip({ sections: [{ kind: K.STRINGS, value: [s, 'after'] }] });
      assert.deepEqual(dec.getSection(K.STRINGS).value, [s, 'after'], `${JSON.stringify(char)} x${n}`);
    }
  }
});

test('fuzz: 64KB+ strings (ASCII, CJK, emoji) round-trip byte-exactly', () => {
  const cases = [
    'a'.repeat(70000),
    '中'.repeat(30000), // 90_000 UTF-8 bytes
    '😀'.repeat(20000), // 80_000 UTF-8 bytes, 40_000 UTF-16 units
    'a中😀'.repeat(25000),
  ];
  for (const s of cases) {
    const { dec } = roundTrip({
      sections: [
        { kind: K.STRINGS, value: [s, 'tail'] },
        { kind: K.BLOB, bytes: new Uint8Array([0xee]), itemCount: 0 },
      ],
    });
    const got = dec.getSection(K.STRINGS).value;
    assert.equal(got[0], s);
    assert.equal(got[1], 'tail');
    assert.deepEqual([...dec.getSection(K.BLOB).value], [0xee]);
  }
});

test('fuzz: lone surrogates in STRINGS value path reject with bad-utf8; in META they round-trip as JSON escapes', () => {
  const loneHigh = String.fromCharCode(0xd800);
  const loneLow = String.fromCharCode(0xdc00);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value: [loneHigh] }] }),
    AIR_ERROR_CODES.BAD_UTF8,
  );
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value: [`x${loneLow}y`] }] }),
    AIR_ERROR_CODES.BAD_UTF8,
  );
  // META goes through JSON.stringify, which escapes lone surrogates as
  // \udXXX ASCII text; the JSON text is valid UTF-8 and parses back to the
  // same code units. Pin the behavior: it is lossless, unlike STRINGS.
  const { dec } = roundTrip({ sections: [], meta: { s: loneHigh } });
  assert.equal(dec.getSection(K.META).value.s.charCodeAt(0), 0xd800);
  const keyed = roundTrip({ sections: [], meta: { [loneLow]: 42 } }).dec;
  assert.equal(keyed.getSection(K.META).value[loneLow], 42);
});

// ---------------------------------------------------------------------------
// Mission scenario: numbers (negative/float/large), layout float32 edges
// ---------------------------------------------------------------------------

test('fuzz: negative and fractional layout floats round-trip via f32', () => {
  const layouts = [
    { x: -1.5, y: -0.0001, w: 100.25, h: 0 },
    { x: 0, y: -320.5, w: 1920, h: 1080 },
    { x: 1.1, y: 2.2, w: 3.3, h: 4.4 },
  ];
  const { dec } = roundTrip({ sections: [{ kind: K.LAYOUT_INIT, value: layouts }] });
  const got = dec.getSection(K.LAYOUT_INIT).value;
  assert.deepEqual(got, layouts.map((r) => ({
    x: Math.fround(r.x), y: Math.fround(r.y), w: Math.fround(r.w), h: Math.fround(r.h),
  })));
});

test('fuzz: layout -0 sign survives the float32 round-trip', () => {
  const got = decodeLayoutInit(encodeLayoutInit([{ x: -0, y: 0, w: 1, h: 1 }]))[0].x;
  assert.equal(Object.is(got, -0), true);
  const viaPkg = roundTrip({
    sections: [{ kind: K.LAYOUT_INIT, value: [{ x: -0, y: 0, w: 1, h: 1 }] }],
  }).dec.getSection(K.LAYOUT_INIT).value[0].x;
  assert.equal(Object.is(viaPkg, -0), true);
});

test('fuzz: layout finite values float32-round-trip exactly; overflow behavior pinned (sections.mjs owns the float32 store)', () => {
  // The LAYOUT_INIT float32 store lives in sections.mjs (encodeLayoutInit /
  // decodeLayoutInit), which is outside this mission's encode.mjs/decode.mjs
  // scope. What is true at the package layer today, verified here end to end:
  // values inside the float32 range round-trip to Math.fround(value)
  // exactly, -0 keeps its sign, and the f32-max boundary is representable.
  // Values beyond the float32 range currently store the ±Infinity bit
  // pattern via DataView.setFloat32 and decode back as ±Infinity; that
  // overflow-to-Infinity behavior is owned by sections.mjs and is filed as a
  // finding rather than changed from encode.mjs/decode.mjs. If the store
  // starts rejecting overflow, these pins must be updated together with it.
  const maxF32 = 3.4028234663852886e38;
  for (const v of [0, 1.5, -2.25, 1e-45, 3.4028235e38, maxF32, -maxF32]) {
    const viaDirect = decodeLayoutInit(encodeLayoutInit([{ x: v, y: 0, w: 1, h: 1 }]))[0].x;
    assert.equal(viaDirect, Math.fround(v), `direct f32 round-trip for ${v}`);
    const viaPkg = roundTrip({
      sections: [{ kind: K.LAYOUT_INIT, value: [{ x: v, y: 0, w: 1, h: 1 }] }],
    }).dec.getSection(K.LAYOUT_INIT).value[0].x;
    assert.equal(viaPkg, Math.fround(v), `package f32 round-trip for ${v}`);
  }
  assert.equal(Object.is(decodeLayoutInit(encodeLayoutInit([{ x: -0, y: 0, w: 1, h: 1 }]))[0].x, -0), true);
  assert.equal(decodeLayoutInit(encodeLayoutInit([{ x: 1e40, y: 0, w: 1, h: 1 }]))[0].x, Infinity);
  assert.equal(decodeLayoutInit(encodeLayoutInit([{ x: -1e40, y: 0, w: 1, h: 1 }]))[0].x, -Infinity);
  // Raw non-finite float32 bit patterns in section bytes decode as-is
  // (decodeLayoutInit owns this); pinned so the package layer's pass-through
  // is explicit rather than accidental.
  const rec = new Uint8Array(16);
  const dv = new DataView(rec.buffer);
  dv.setFloat32(0, Infinity, true);
  dv.setFloat32(4, 0, true);
  dv.setFloat32(8, 1, true);
  dv.setFloat32(12, 1, true);
  const pkgBad = encodeAirPackage({ sections: [{ kind: K.LAYOUT_INIT, bytes: rec, itemCount: 1 }] });
  assert.equal(decodeAirPackage(pkgBad).getSection(K.LAYOUT_INIT).value[0].x, Infinity);
});

test('fuzz: layout non-finite and mistyped fields reject with bad-value', () => {
  assertAirError(() => encodeLayoutInit([{ x: NaN, y: 0, w: 1, h: 1 }]), BAD_VALUE);
  assertAirError(() => encodeLayoutInit([{ x: 0, y: Infinity, w: 1, h: 1 }]), BAD_VALUE);
  assertAirError(() => encodeLayoutInit([{ x: '1', y: 0, w: 1, h: 1 }]), BAD_VALUE);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.LAYOUT_INIT, value: [{ y: 0, w: 1, h: 1 }] }] }),
    BAD_VALUE,
  );
});

test('fuzz: uint32 record fields at extremes round-trip; out-of-range rejects', () => {
  const rec = {
    parent: 0xffffffff, firstChild: 0, nextSibling: 0xfffffffe, tagId: 0x80000000,
    flags: 0xffffffff, textStrId: 0, styleClassId: 1, attrStart: 0x7fffffff, attrCount: 0, aux: 0,
  };
  const { dec } = roundTrip({ sections: [{ kind: K.NODES, value: [rec] }] });
  assert.deepEqual(dec.getSection(K.NODES).value[0], rec);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.NODES, value: [{ parent: -1 }] }] }),
    BAD_VALUE,
  );
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.NODES, value: [{ parent: 0x100000000 }] }] }),
    BAD_VALUE,
  );
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.NODES, value: [{ parent: 1.5 }] }] }),
    BAD_VALUE,
  );
});

// ---------------------------------------------------------------------------
// Kind-code consistency (encode.mjs): bytes path vs value path
// ---------------------------------------------------------------------------

test('fuzz: mistyped kind rejects bad-value on both bytes and value paths; unknown uint32 kind rejects unknown-kind on both', () => {
  // The two section-entry forms must agree on the error code for the same
  // bad kind: a non-uint32 kind is a bad value; a uint32 kind outside the
  // frozen table is unknown-kind. (Regression: the value path used to
  // route non-uint32 kinds through encodeSection and report unknown-kind.)
  for (const kind of [undefined, null, 2.5, -1, 0x100000000, NaN, '1', 10n]) {
    assertAirError(
      () => encodeAirPackage({ sections: [{ kind, bytes: new Uint8Array([1]) }] }),
      BAD_VALUE,
    );
    assertAirError(
      () => encodeAirPackage({ sections: [{ kind, value: [] }] }),
      BAD_VALUE,
    );
  }
  for (const kind of [999, 0, 0xffffffff]) {
    assertAirError(
      () => encodeAirPackage({ sections: [{ kind, bytes: new Uint8Array([1]) }] }),
      UNKNOWN_KIND,
    );
    assertAirError(
      () => encodeAirPackage({ sections: [{ kind, value: [] }] }),
      UNKNOWN_KIND,
    );
  }
  // Missing-kind sections follow the same rule on both paths.
  assertAirError(() => encodeAirPackage({ sections: [{ bytes: new Uint8Array([1]) }] }), BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ value: [] }] }), BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{}] }), BAD_VALUE);
});

// ---------------------------------------------------------------------------
// Corruption: truncation, bad magic, byte flips, offset-table damage
// ---------------------------------------------------------------------------

function samplePackage() {
  return encodeAirPackage({
    sections: [
      { kind: K.STRINGS, value: ['hello', '中文😀', 'x'.repeat(200)] },
      {
        kind: K.NODES,
        value: [{
          parent: AIR_NIL_INDEX, firstChild: 1, nextSibling: AIR_NIL_INDEX, tagId: 42,
          flags: 1, textStrId: 1, styleClassId: 0, attrStart: 0, attrCount: 1, aux: 7,
        }],
      },
      { kind: K.LAYOUT_INIT, value: [{ x: 1.5, y: -2, w: 100, h: 0.25 }] },
      { kind: K.BLOB, bytes: new Uint8Array([9, 9, 9, 9]), itemCount: 0 },
    ],
    meta: { deep: { arr: [1, 2, { s: '😀' }] } },
  });
}

test('fuzz: every truncation prefix of a full package rejects cleanly (no hang, AirFormatError only)', () => {
  const pkg = samplePackage();
  let decodable = 0;
  for (let len = 0; len < pkg.byteLength; len++) {
    let threw = false;
    try {
      const dec = decodeAirPackage(pkg.subarray(0, len));
      for (const s of dec.sections) dec.getSection(s.kind);
      decodable++;
    } catch (err) {
      threw = true;
      assert.ok(err instanceof AirFormatError, `len=${len}: expected AirFormatError, got ${err.constructor.name}: ${err.message}`);
      assert.equal(err.name, 'AirFormatError');
      assert.equal(typeof err.code, 'string', `len=${len}: error must carry a string code`);
    }
    assert.ok(threw, `len=${len}: truncated package must throw`);
  }
  assert.equal(decodable, 0);
});

test('fuzz: bad magic in any magic byte rejects with bad-magic', () => {
  const base = samplePackage();
  for (let i = 0; i < 4; i++) {
    const bad = clone(base);
    bad[i] ^= 0xff;
    assertAirError(() => decodeAirPackage(bad), BAD_MAGIC);
  }
  assertAirError(() => decodeAirPackage(new Uint8Array(0)), AIR_ERROR_CODES.TRUNCATED);
  assertAirError(() => decodeAirPackage(new Uint8Array([0x41, 0x49, 0x52])), AIR_ERROR_CODES.TRUNCATED);
  const zeroHeader = new Uint8Array(AIR_HEADER_BYTES);
  zeroHeader.set([0x41, 0x49, 0x52, 0x32]);
  assertAirError(() => decodeAirPackage(zeroHeader), AIR_ERROR_CODES.BAD_VERSION);
});

test('fuzz: single-byte flips never leak a non-AirFormatError and never hang', () => {
  const pkg = samplePackage();
  let okCount = 0;
  for (let i = 0; i < pkg.byteLength; i++) {
    const corrupted = clone(pkg);
    corrupted[i] ^= 0xff;
    try {
      // Header/dir flips may still decode (e.g. flags, payload bytes);
      // payload-content flips surface at getSection time. Either way the
      // only acceptable throw is a coded AirFormatError.
      const dec = decodeAirPackage(corrupted);
      for (const s of dec.sections) dec.getSection(s.kind);
      okCount++;
    } catch (err) {
      assert.ok(
        err instanceof AirFormatError,
        `flip at ${i}: expected AirFormatError, got ${err.constructor.name}: ${err.message}`,
      );
      assert.equal(typeof err.code, 'string', `flip at ${i}: coded error required`);
    }
  }
  assert.ok(okCount > 0, 'some payload flips legitimately still decode (data bytes)');
});

test('fuzz: corrupted STRINGS offset table rejects instead of shifting string indexes', () => {
  const good = encodeAirPackage({ sections: [{ kind: K.STRINGS, value: ['ab', 'cd', 'ef'] }] });
  const dec0 = decodeAirPackage(good);
  const sOff = dec0.getSection(K.STRINGS).offset;
  // offsets[0] wrong.
  {
    const bad = clone(good);
    dvOf(bad).setUint32(sOff + 4, 9999, true);
    assertAirError(() => decodeAirPackage(bad).getSection(K.STRINGS), AIR_ERROR_CODES.OFFSET_ORDER);
  }
  // Decreasing middle offset (would shift 'cd'/'ef' boundaries). Section
  // payload validation is lazy: decodeAirPackage itself only parses the
  // header/directory, so the offset-order failure surfaces at getSection.
  {
    const bad = clone(good);
    dvOf(bad).setUint32(sOff + 4 + 2 * 4, 0, true);
    assertAirError(() => decodeAirPackage(bad).getSection(K.STRINGS), AIR_ERROR_CODES.OFFSET_ORDER);
  }
  // Last offset beyond section length.
  {
    const bad = clone(good);
    dvOf(bad).setUint32(sOff + 4 + 3 * 4, good.byteLength + 8, true);
    assertAirError(() => decodeAirPackage(bad).getSection(K.STRINGS));
  }
  // Invalid UTF-8 byte inside the payload.
  {
    const bad = clone(good);
    const headerBytes = dvOf(bad).getUint32(sOff + 4, true);
    bad[sOff + headerBytes] = 0xff;
    assertAirError(() => decodeAirPackage(bad).getSection(K.STRINGS), AIR_ERROR_CODES.BAD_UTF8);
  }
  // Directory itemCount disagreeing with the decoded string count.
  {
    const bad = clone(good);
    const idx = dec0.sections.findIndex((s) => s.kind === K.STRINGS);
    dvOf(bad).setUint32(AIR_HEADER_BYTES + idx * AIR_DIR_ENTRY_BYTES + 12, 9, true);
    assertAirError(
      () => decodeAirPackage(bad).getSection(K.STRINGS),
      AIR_ERROR_CODES.ITEM_COUNT_MISMATCH,
    );
  }
});

test('fuzz: corrupted header fields reject with their documented codes', () => {
  const base = samplePackage();
  {
    const bad = clone(base);
    dvOf(bad).setUint16(4, 3, true); // version
    assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.BAD_VERSION);
  }
  {
    const bad = clone(base);
    dvOf(bad).setUint32(12, 24, true); // headerBytes
    assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.BAD_HEADER_BYTES);
  }
  {
    const bad = clone(base);
    dvOf(bad).setUint32(8, 0xffffffff, true); // sectionCount
    assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.TRUNCATED);
  }
  {
    const bad = clone(base);
    dvOf(bad).setUint32(AIR_HEADER_BYTES + 20, 1, true); // reserved
    assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.RESERVED_NONZERO);
  }
  {
    const bad = clone(base);
    dvOf(bad).setUint32(AIR_HEADER_BYTES, 999, true); // kind
    assertAirError(() => decodeAirPackage(bad), UNKNOWN_KIND);
  }
  {
    const bad = clone(base);
    const lenPos = AIR_HEADER_BYTES + 8;
    dvOf(bad).setUint32(lenPos, dvOf(bad).getUint32(lenPos, true) + 4096, true); // byteLength
    assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  }
  {
    // offset+byteLength wrapping past u32 must be out-of-bounds, not a
    // wrapped small range that aliases earlier bytes.
    const bad = clone(base);
    dvOf(bad).setUint32(AIR_HEADER_BYTES + 4, 0xfffffff8, true);
    dvOf(bad).setUint32(AIR_HEADER_BYTES + 8, 16, true);
    assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  }
});

test('fuzz: corrupted META payload rejects with bad-json at getSection time', () => {
  const pkgBad = encodeAirPackage({
    sections: [{ kind: K.META, bytes: new Uint8Array([0x7b, 0x21]), itemCount: 1 }],
  });
  assertAirError(() => decodeAirPackage(pkgBad).getSection(K.META), AIR_ERROR_CODES.BAD_JSON);
});

test('fuzz: trailing garbage bytes after the last section are tolerated', () => {
  const pkg = encodeAirPackage({
    sections: [{ kind: K.BLOB, bytes: new Uint8Array([1, 2]), itemCount: 0 }],
  });
  const big = new Uint8Array(pkg.byteLength + 11);
  big.set(pkg);
  big.fill(0xee, pkg.byteLength);
  const dec = decodeAirPackage(big);
  assert.equal(dec.header.sectionCount, 1);
  assert.deepEqual([...dec.getSection(K.BLOB).value], [1, 2]);
});

// ---------------------------------------------------------------------------
// Deterministic fuzz: random metas, random strings, random packages
// ---------------------------------------------------------------------------

test('fuzz: 200 deterministic random meta trees round-trip through JSON semantics', () => {
  const rnd = mulberry(12345);
  const pool = [
    0, 1, -1, 0.5, -2.25, 1e21, 1e-9, 9007199254740993, '', 'abc',
    '中文😀 𝄞 a\0b', true, false, null, [], {}, [1, [2, [3]]], { a: { b: [1, 2, 3] } },
  ];
  for (let t = 0; t < 200; t++) {
    const v = pool[Math.floor(rnd() * pool.length)];
    const meta = { v, arr: [v, v], nested: { v } };
    const { dec } = roundTrip({ sections: [], meta });
    assert.deepEqual(
      dec.getSection(K.META).value,
      JSON.parse(JSON.stringify(meta)),
      `iteration ${t}`,
    );
  }
});

test('fuzz: 200 deterministic random unicode string pools round-trip byte-exactly', () => {
  const rnd = mulberry(999);
  for (let t = 0; t < 200; t++) {
    const n = Math.floor(rnd() * 40);
    const values = [];
    for (let i = 0; i < n; i++) {
      let s = '';
      const m = Math.floor(rnd() * 12);
      for (let j = 0; j < m; j++) {
        const cp = Math.floor(rnd() * 0x110000);
        if (cp >= 0xd800 && cp <= 0xdfff) { j--; continue; }
        s += String.fromCodePoint(cp);
      }
      values.push(s);
    }
    const { dec } = roundTrip({ sections: [{ kind: K.STRINGS, value: values }] });
    assert.deepEqual(dec.getSection(K.STRINGS).value, values, `iteration ${t}`);
  }
});

test('fuzz: deterministic random full packages round-trip and re-encode byte-identically', () => {
  const rnd = mulberry(20261228);
  for (let t = 0; t < 40; t++) {
    const strCount = Math.floor(rnd() * 12);
    const strings = Array.from({ length: strCount }, (_, i) => `s${i}-${'中'.repeat(i % 3)}${'😀'.repeat(i % 2)}`);
    const nodeCount = Math.floor(rnd() * 5);
    const nodes = Array.from({ length: nodeCount }, (_, i) => ({
      parent: i === 0 ? AIR_NIL_INDEX : i - 1,
      firstChild: AIR_NIL_INDEX,
      nextSibling: AIR_NIL_INDEX,
      tagId: Math.floor(rnd() * 0x10000),
      flags: Math.floor(rnd() * 128),
      textStrId: strCount ? Math.floor(rnd() * strCount) : AIR_NIL_INDEX,
      styleClassId: 0,
      attrStart: 0,
      attrCount: 0,
      aux: Math.floor(rnd() * 0xffffffff),
    }));
    const blobLen = Math.floor(rnd() * 65);
    const blob = Uint8Array.from({ length: blobLen }, () => Math.floor(rnd() * 256));
    const meta = { t, strings: strCount, nodes: nodeCount, blobLen, nested: { ok: rnd() > 0.5 } };
    const { pkg, dec } = roundTrip({
      sections: [
        { kind: K.STRINGS, value: strings },
        { kind: K.NODES, value: nodes },
        { kind: K.BLOB, bytes: blob, itemCount: 0 },
      ],
      meta,
    });
    assert.deepEqual(dec.getSection(K.STRINGS).value, strings, `iter ${t} strings`);
    assert.deepEqual(dec.getSection(K.NODES).value, nodes, `iter ${t} nodes`);
    assert.deepEqual([...dec.getSection(K.BLOB).value], [...blob], `iter ${t} blob`);
    assert.deepEqual(dec.getSection(K.META).value, meta, `iter ${t} meta`);
    // Re-encoding the decoded values reproduces the package byte-for-byte.
    const repkg = encodeAirPackage({
      sections: [
        { kind: K.STRINGS, value: dec.getSection(K.STRINGS).value },
        { kind: K.NODES, value: dec.getSection(K.NODES).value },
        { kind: K.BLOB, bytes: dec.getSection(K.BLOB).value, itemCount: 0 },
      ],
      meta: dec.getSection(K.META).value,
    });
    assert.deepEqual([...repkg], [...pkg], `iter ${t} byte-identical re-encode`);
  }
});

// ---------------------------------------------------------------------------
// View inputs, alignment sweep, snapshot/isolation invariants
// ---------------------------------------------------------------------------

test('fuzz: decode accepts ArrayBuffer, DataView, and non-Uint8 typed views of the same bytes', () => {
  const pkg = encodeAirPackage({
    sections: [{ kind: K.STRINGS, value: ['héllo'] }],
    meta: { a: 7 },
  });
  assert.equal(decodeAirPackage(pkg.buffer.slice(0)).getSection(K.STRINGS).value[0], 'héllo');
  const dv = new DataView(pkg.buffer, pkg.byteOffset, pkg.byteLength);
  assert.equal(decodeAirPackage(dv).getSection(K.STRINGS).value[0], 'héllo');
  const dvSub = (() => {
    const big = new Uint8Array(pkg.byteLength + 6);
    big.set(pkg, 3);
    return new DataView(big.buffer, 3, pkg.byteLength);
  })();
  assert.equal(decodeAirPackage(dvSub).getSection(K.STRINGS).value[0], 'héllo');
  // Int8 views cover bytes 1:1. Wider-element views (Int16/Float32) cover a
  // floor(elementSize) prefix when the package length is not a multiple of
  // the element size, so they decode a package padded/wrapped to an exact
  // multiple-cover instead; the covered bytes are identical either way.
  assert.equal(
    decodeAirPackage(new Int8Array(pkg.buffer.slice(0))).getSection(K.META).value.a,
    7,
  );
  const alignedPkg = roundTrip({
    sections: [{ kind: K.STRINGS, value: ['héllo'] }],
    meta: { a: 7 },
  }).pkg;
  const padTo = (buf, multiple) => {
    const len = Math.ceil(buf.byteLength / multiple) * multiple;
    const out = new Uint8Array(len);
    out.set(buf);
    return out.buffer;
  };
  const i16Buf = padTo(alignedPkg, 2);
  assert.equal(
    decodeAirPackage(new Int16Array(i16Buf, 0, i16Buf.byteLength / 2)).getSection(K.META).value.a,
    7,
  );
  const f32Buf = padTo(alignedPkg, 4);
  assert.equal(
    decodeAirPackage(new Float32Array(f32Buf, 0, f32Buf.byteLength / 4)).getSection(K.META).value.a,
    7,
  );
});

test('fuzz: encode accepts ArrayBuffer/DataView/typed-array section bytes and copies them', () => {
  const fromBuffer = roundTrip({
    sections: [{ kind: K.BLOB, bytes: new Uint8Array([1, 2, 3]).buffer, itemCount: 0 }],
  }).dec;
  assert.deepEqual([...fromBuffer.getSection(K.BLOB).value], [1, 2, 3]);
  const fromDv = roundTrip({
    sections: [{ kind: K.BLOB, bytes: new DataView(new Uint8Array([4, 5, 6]).buffer), itemCount: 3 }],
  }).dec;
  assert.deepEqual([...fromDv.getSection(K.BLOB).value], [4, 5, 6]);
  assert.equal(fromDv.getSection(K.BLOB).itemCount, 3);
  const fromI16 = roundTrip({
    sections: [{ kind: K.BLOB, bytes: new Int16Array(new Uint8Array([7, 8, 9, 10]).buffer), itemCount: 0 }],
  }).dec;
  assert.deepEqual([...fromI16.getSection(K.BLOB).value], [7, 8, 9, 10]);
  // Honest subrange view encodes only its covered bytes.
  const big = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const sub = roundTrip({
    sections: [{ kind: K.BLOB, bytes: big.subarray(2, 5), itemCount: 0 }],
  }).dec;
  assert.deepEqual([...sub.getSection(K.BLOB).value], [1, 2, 3]);
  // Mutating the source bytes after encoding does not alter the package.
  const src = new Uint8Array([5, 6, 7]);
  const pkg = encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: src, itemCount: 0 }] });
  src[0] = 99;
  assert.deepEqual([...decodeAirPackage(pkg).getSection(K.BLOB).value], [5, 6, 7]);
});

test('fuzz: blob sizes 0..17 keep section offsets 8-aligned and following sections intact', () => {
  for (let n = 0; n <= 17; n++) {
    const bytes = new Uint8Array(n).fill(0x5a);
    const { dec } = roundTrip({
      sections: [
        { kind: K.BLOB, bytes, itemCount: 0 },
        { kind: K.STRINGS, value: ['tail'] },
      ],
    });
    for (const s of dec.sections) assert.equal(s.offset % 8, 0, `n=${n} offset aligned`);
    assert.equal(dec.getSection(K.BLOB).value.length, n);
    assert.equal(dec.getSection(K.STRINGS).value[0], 'tail');
  }
});

test('fuzz: zero-length sections and itemCount/aux extremes round-trip', () => {
  const { dec } = roundTrip({
    sections: [
      { kind: K.BLOB, bytes: new Uint8Array(0), itemCount: 0xffffffff, aux: 0xffffffff },
      { kind: K.STYLE_RULES, bytes: new Uint8Array(0), itemCount: 0 },
    ],
  });
  assert.equal(dec.header.sectionCount, 2);
  const blob = dec.getSection(K.BLOB);
  assert.equal(blob.itemCount, 0xffffffff);
  assert.equal(blob.aux, 0xffffffff);
  assert.equal(blob.value.byteLength, 0);
});

test('fuzz: value-path itemCount is derived from encoded bytes, caller itemCount ignored; aux preserved', () => {
  const { dec } = roundTrip({
    sections: [
      { kind: K.STRINGS, value: ['a'], itemCount: 99, aux: 0xdeadbeef },
      { kind: K.NODES, value: [], itemCount: 99 },
      { kind: K.META, value: { a: 1 }, itemCount: 99 },
    ],
  });
  assert.equal(dec.getSection(K.STRINGS).itemCount, 1);
  assert.equal(dec.getSection(K.STRINGS).aux, 0xdeadbeef);
  assert.equal(dec.getSection(K.NODES).itemCount, 0);
  assert.equal(dec.getSection(K.META).itemCount, 1);
});

test('fuzz: flags extremes round-trip; -0 and oversize flags reject bad-value', () => {
  assert.equal(roundTrip({ sections: [], flags: 0xffff }).dec.header.flags, 0xffff);
  assert.equal(roundTrip({ sections: [], flags: 0 }).dec.header.flags, 0);
  assertAirError(() => encodeAirPackage({ sections: [], flags: -0 }), BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: 0x10000 }), BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: Infinity }), BAD_VALUE);
});

test('fuzz: decoded snapshots are isolated from caller mutation and from returned-value mutation', () => {
  const pkg = encodeAirPackage({
    sections: [
      { kind: K.STRINGS, value: ['orig', '中文'] },
      { kind: K.NODES, value: [{ parent: 1, firstChild: 2, nextSibling: 3, tagId: 4, flags: 5, textStrId: 6, styleClassId: 7, attrStart: 8, attrCount: 9, aux: 10 }] },
      {
        kind: K.RESOURCES,
        value: { descriptors: [{ id: 1, kind: 1, offset: 0, byteLength: 2, aux: 0 }], blob: new Uint8Array([11, 22]) },
      },
    ],
  });
  const dec = decodeAirPackage(pkg);
  // Corrupting the caller's buffer after decode must not change results.
  pkg.fill(0);
  assert.deepEqual(dec.getSection(K.STRINGS).value, ['orig', '中文']);
  // Mutating a returned value must not poison later getSection calls.
  dec.getSection(K.STRINGS).value[0] = 'MUT';
  assert.equal(dec.getSection(K.STRINGS).value[0], 'orig');
  dec.getSection(K.NODES).value[0].tagId = 999;
  assert.equal(dec.getSection(K.NODES).value[0].tagId, 4);
  dec.getSection(K.RESOURCES).value.blob[0] = 99;
  assert.equal(dec.getSection(K.RESOURCES).value.blob[0], 11);
  dec.getSection(K.RESOURCES).value.descriptors[0].id = 999;
  assert.equal(dec.getSection(K.RESOURCES).value.descriptors[0].id, 1);
});

test('fuzz: non-byte decode inputs and malformed encode inputs reject as AirFormatError', () => {
  for (const bad of [null, undefined, 'AIR2', 42, [0x41, 0x49], {}]) {
    assertAirError(() => decodeAirPackage(bad));
  }
  for (const bad of [null, undefined, 'x', 42, []]) {
    assertAirError(() => encodeAirPackage(bad), AIR_ERROR_CODES.BAD_INPUT);
  }
  assertAirError(() => encodeAirPackage({ sections: 'x' }), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeAirPackage({ sections: { length: 0 } }), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeAirPackage({ sections: [null] }), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeAirPackage({ sections: [42] }), AIR_ERROR_CODES.BAD_INPUT);
});
