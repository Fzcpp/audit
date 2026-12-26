import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  SECTION_KIND,
  AIR_HEADER_BYTES,
  AIR_DIR_ENTRY_BYTES,
  AIR_NIL_INDEX,
  AirFormatError as AbiAirFormatError,
} from '../../src/air-contracts/abi.mjs';
import {
  AirFormatError,
  AIR_ERROR_CODES,
  encodeUtf8,
  decodeUtf8,
  encodeStrings,
  decodeStrings,
  encodeNodes,
  decodeNodes,
  encodeAttrs,
  decodeAttrs,
  encodeTextSlots,
  decodeTextSlots,
  encodeLayoutInit,
  decodeLayoutInit,
  encodeResources,
  decodeResources,
  encodeMeta,
  decodeMeta,
  encodeAirPackage,
  decodeAirPackage,
} from '../../src/air-ir/index.mjs';

const K = SECTION_KIND;

function dvOf(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

function clone(bytes) {
  return new Uint8Array(bytes);
}

function samplePackage() {
  return encodeAirPackage({
    sections: [
      { kind: K.STRINGS, value: ['', 'hello', '中文', '😀 emoji'] },
      {
        kind: K.NODES,
        value: [
          {
            parent: AIR_NIL_INDEX,
            firstChild: AIR_NIL_INDEX,
            nextSibling: AIR_NIL_INDEX,
            tagId: 42,
            flags: 1,
            textStrId: 1,
            styleClassId: 0,
            attrStart: 0,
            attrCount: 1,
            aux: 7,
          },
        ],
      },
      { kind: K.ATTRS, value: [{ nameStrId: 1, valueStrId: 2 }] },
      { kind: K.TEXT_SLOTS, value: [{ nodeIdx: 0, slotKind: 1, strId: 1, flags: 0 }] },
      { kind: K.LAYOUT_INIT, value: [{ x: 1.5, y: -2, w: 100, h: 0.25 }] },
      {
        kind: K.RESOURCES,
        value: {
          descriptors: [{ id: 9, kind: 3, offset: 3, byteLength: 3, aux: 0 }],
          blob: new Uint8Array([1, 2, 3, 4, 5, 6]),
        },
      },
      { kind: K.BLOB, bytes: new Uint8Array([9, 9, 9, 9]), itemCount: 0 },
    ],
    meta: { name: '中文 😀', version: 2 },
  });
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
  assert.ok(err instanceof AbiAirFormatError, 'should be contract AirFormatError subclass/instance');
  assert.equal(err.name, 'AirFormatError');
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
  const offsetless = new Set([
    AIR_ERROR_CODES.BAD_INPUT,
    AIR_ERROR_CODES.BAD_JSON,
    AIR_ERROR_CODES.ITEM_COUNT_MISMATCH,
    AIR_ERROR_CODES.UNKNOWN_KIND,
    AIR_ERROR_CODES.DUPLICATE_KIND,
  ]);
  assert.equal(typeof err.offset === 'number' || code === undefined || offsetless.has(code), true, `offset should be number when set, got ${String(err.offset)}`);
  return err;
}

test('utf8: ascii, CJK, emoji and empty round-trip', () => {
  assert.deepEqual([...encodeUtf8('')], []);
  assert.equal(decodeUtf8(encodeUtf8('Hello')), 'Hello');
  assert.equal(decodeUtf8(encodeUtf8('中文测试')), '中文测试');
  assert.equal(decodeUtf8(encodeUtf8('😀🚀')), '😀🚀');
  assert.equal(decodeUtf8(encodeUtf8('a中😀b')), 'a中😀b');
});

test('utf8: exact byte lengths for multibyte sequences', () => {
  assert.equal(encodeUtf8('a').byteLength, 1);
  assert.equal(encodeUtf8('中').byteLength, 3);
  assert.equal(encodeUtf8('😀').byteLength, 4);
});

test('utf8: lone surrogates throw AirFormatError', () => {
  assertAirError(() => encodeUtf8('\ud800'), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => encodeUtf8('\udc00'), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => encodeUtf8('x\ud800y'), AIR_ERROR_CODES.BAD_UTF8);
});

test('utf8: invalid sequences throw AirFormatError', () => {
  assertAirError(() => decodeUtf8(new Uint8Array([0xff])), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => decodeUtf8(new Uint8Array([0xc0, 0x80])), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => decodeUtf8(new Uint8Array([0xe4, 0xb8])), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => decodeUtf8(new Uint8Array([0xed, 0xa0, 0x80])), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => decodeUtf8(new Uint8Array([0xf4, 0x90, 0x80, 0x80])), AIR_ERROR_CODES.BAD_UTF8);
});

test('utf8: decode range respects start/end', () => {
  const bytes = encodeUtf8('a中b');
  assert.equal(decodeUtf8(bytes, 1, 4), '中');
});

test('strings: empty pool round-trip', () => {
  const enc = encodeStrings([]);
  assert.equal(enc.byteLength, 8);
  assert.deepEqual(decodeStrings(enc), []);
});

test('strings: CJK/emoji/empty round-trip with exact layout', () => {
  const values = ['', 'hello', '中文', '😀'];
  const enc = encodeStrings(values);
  const dv = dvOf(enc);
  assert.equal(dv.getUint32(0, true), 4);
  assert.equal(dv.getUint32(4, true), (4 + 2) * 4);
  assert.equal(dv.getUint32(4 + 4 * 4, true), enc.byteLength);
  assert.deepEqual(decodeStrings(enc), values);
});

test('strings: truncated pools throw', () => {
  const enc = encodeStrings(['hello', 'world']);
  for (const len of [0, 1, 4, 7, 12, enc.byteLength - 1]) {
    assertAirError(() => decodeStrings(enc.subarray(0, len)));
  }
});

test('strings: offset order and bounds violations throw', () => {
  const enc = clone(encodeStrings(['ab', 'cd']));
  let dv = dvOf(enc);
  const badFirst = clone(enc);
  dvOf(badFirst).setUint32(4, 999, true);
  assertAirError(() => decodeStrings(badFirst), AIR_ERROR_CODES.OFFSET_ORDER);

  const decreasing = clone(enc);
  dvOf(decreasing).setUint32(4 + 1 * 4, 0, true);
  assertAirError(() => decodeStrings(decreasing));

  const beyond = clone(enc);
  dvOf(beyond).setUint32(4 + 2 * 4, enc.byteLength + 8, true);
  assertAirError(() => decodeStrings(beyond));
});

test('nodes: round-trip preserves AIR_NIL_INDEX and all fields', () => {
  const nodes = [
    {
      parent: AIR_NIL_INDEX, firstChild: 1, nextSibling: AIR_NIL_INDEX,
      tagId: 3, flags: 1, textStrId: 5, styleClassId: 2, attrStart: 0, attrCount: 2, aux: 9,
    },
    {
      parent: 0, firstChild: AIR_NIL_INDEX, nextSibling: AIR_NIL_INDEX,
      tagId: 7, flags: 0, textStrId: AIR_NIL_INDEX, styleClassId: AIR_NIL_INDEX,
      attrStart: 2, attrCount: 0, aux: 0,
    },
  ];
  const enc = encodeNodes(nodes);
  assert.equal(enc.byteLength, 80);
  assert.deepEqual(decodeNodes(enc), nodes);
  assert.deepEqual(decodeNodes(enc, 2), nodes);
});

test('nodes: itemCount mismatch throws', () => {
  const enc = encodeNodes([{ parent: 0, firstChild: 0, nextSibling: 0, tagId: 0, flags: 0, textStrId: 0, styleClassId: 0, attrStart: 0, attrCount: 0, aux: 0 }]);
  assertAirError(() => decodeNodes(enc, 2), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
  assertAirError(() => decodeNodes(enc.subarray(0, 39)));
});

test('attrs: round-trip', () => {
  const attrs = [
    { nameStrId: 0, valueStrId: 1 },
    { nameStrId: 2, valueStrId: 3 },
  ];
  const enc = encodeAttrs(attrs);
  assert.equal(enc.byteLength, 16);
  assert.deepEqual(decodeAttrs(enc), attrs);
});

test('attrs: truncated throws', () => {
  const enc = encodeAttrs([{ nameStrId: 1, valueStrId: 2 }]);
  assertAirError(() => decodeAttrs(enc.subarray(0, 7)));
  assertAirError(() => decodeAttrs(enc, 5), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
});

test('textSlots: round-trip', () => {
  const slots = [
    { nodeIdx: 0, slotKind: 1, strId: 2, flags: 3 },
    { nodeIdx: 4, slotKind: 5, strId: 6, flags: 0 },
  ];
  const enc = encodeTextSlots(slots);
  assert.equal(enc.byteLength, 32);
  assert.deepEqual(decodeTextSlots(enc), slots);
});

test('textSlots: truncated throws', () => {
  const enc = encodeTextSlots([{ nodeIdx: 0, slotKind: 1, strId: 1, flags: 0 }]);
  assertAirError(() => decodeTextSlots(enc.subarray(0, 15)));
});

test('layoutInit: float round-trip', () => {
  const layouts = [
    { x: 1.5, y: -2.25, w: 100, h: 0.25 },
    { x: 0, y: 0, w: 320, h: 180 },
  ];
  const enc = encodeLayoutInit(layouts);
  assert.equal(enc.byteLength, 32);
  assert.deepEqual(decodeLayoutInit(enc), layouts);
});

test('layoutInit: non-finite values rejected on encode', () => {
  assertAirError(() => encodeLayoutInit([{ x: NaN, y: 0, w: 1, h: 1 }]), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeLayoutInit([{ x: 0, y: Infinity, w: 1, h: 1 }]), AIR_ERROR_CODES.BAD_VALUE);
});

test('layoutInit: truncated throws', () => {
  const enc = encodeLayoutInit([{ x: 0, y: 0, w: 1, h: 1 }]);
  assertAirError(() => decodeLayoutInit(enc.subarray(0, 15)));
  assertAirError(() => decodeLayoutInit(enc, 3), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
});

test('resources: descriptor + blob round-trip', () => {
  const blob = new Uint8Array([10, 11, 12, 13, 14]);
  const descriptors = [
    { id: 1, kind: 2, offset: 0, byteLength: 2, aux: 0 },
    { id: 2, kind: 3, offset: 2, byteLength: 3, aux: 9 },
  ];
  const enc = encodeResources({ descriptors, blob });
  const dec = decodeResources(enc);
  assert.deepEqual(dec.descriptors, descriptors);
  assert.deepEqual([...dec.blob], [...blob]);
  assert.deepEqual(decodeResources(enc, 2).descriptors, descriptors);
});

test('resources: empty descriptors and empty blob', () => {
  const enc = encodeResources({ descriptors: [], blob: new Uint8Array(0) });
  assert.equal(enc.byteLength, 4);
  const dec = decodeResources(enc);
  assert.deepEqual(dec.descriptors, []);
  assert.equal(dec.blob.byteLength, 0);
});

test('resources: overlapping descriptors throw', () => {
  const enc = encodeResources({
    descriptors: [
      { id: 1, kind: 1, offset: 0, byteLength: 4, aux: 0 },
      { id: 2, kind: 1, offset: 2, byteLength: 4, aux: 0 },
    ],
    blob: new Uint8Array(8),
  });
  assertAirError(() => decodeResources(enc), AIR_ERROR_CODES.OVERLAP);
});

test('resources: out-of-bounds descriptor throws', () => {
  const enc = encodeResources({
    descriptors: [{ id: 1, kind: 1, offset: 0, byteLength: 99, aux: 0 }],
    blob: new Uint8Array(2),
  });
  assertAirError(() => decodeResources(enc), AIR_ERROR_CODES.OUT_OF_BOUNDS);
});

test('resources: reserved nonzero throws', () => {
  const enc = clone(
    encodeResources({
      descriptors: [{ id: 1, kind: 1, offset: 0, byteLength: 1, aux: 0 }],
      blob: new Uint8Array([7]),
    }),
  );
  dvOf(enc).setUint32(4 + 20, 1, true);
  assertAirError(() => decodeResources(enc), AIR_ERROR_CODES.RESERVED_NONZERO);
});

test('resources: itemCount mismatch throws', () => {
  const enc = encodeResources({ descriptors: [], blob: new Uint8Array(0) });
  assertAirError(() => decodeResources(enc, 1), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
});

test('meta: object, string and unicode round-trip', () => {
  assert.deepEqual(decodeMeta(encodeMeta({ a: 1, b: '中文 😀' })), { a: 1, b: '中文 😀' });
  assert.equal(decodeMeta(encodeMeta('plain')), 'plain');
  assert.deepEqual(decodeMeta(encodeMeta([1, 2, 3])), [1, 2, 3]);
});

test('meta: invalid JSON throws', () => {
  assertAirError(() => decodeMeta(encodeUtf8('{not json')), AIR_ERROR_CODES.BAD_JSON);
  assertAirError(() => decodeMeta(new Uint8Array([0xff])), AIR_ERROR_CODES.BAD_UTF8);
});

test('package: full 8-section round-trip', () => {
  const pkg = samplePackage();
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.header.version, 2);
  assert.equal(dec.header.headerBytes, 16);
  assert.equal(dec.header.sectionCount, 8);
  assert.deepEqual(dec.getSection(K.STRINGS).value, ['', 'hello', '中文', '😀 emoji']);
  assert.equal(dec.getSection(K.NODES).value[0].tagId, 42);
  assert.equal(dec.getSection(K.NODES).value[0].parent, AIR_NIL_INDEX);
  assert.deepEqual(dec.getSection(K.ATTRS).value, [{ nameStrId: 1, valueStrId: 2 }]);
  assert.deepEqual(dec.getSection(K.TEXT_SLOTS).value, [{ nodeIdx: 0, slotKind: 1, strId: 1, flags: 0 }]);
  assert.deepEqual(dec.getSection(K.LAYOUT_INIT).value, [{ x: 1.5, y: -2, w: 100, h: 0.25 }]);
  assert.deepEqual(dec.getSection(K.RESOURCES).value.descriptors, [{ id: 9, kind: 3, offset: 3, byteLength: 3, aux: 0 }]);
  assert.deepEqual([...dec.getSection(K.BLOB).value], [9, 9, 9, 9]);
  assert.deepEqual(dec.getSection(K.META).value, { name: '中文 😀', version: 2 });
});

test('package: all 12 kinds present round-trip', () => {
  const sections = Object.values(K).map((kind) => {
    if (kind === K.BLOB || kind === K.STYLE_RULES || kind === K.STYLE_DECLS || kind === K.MEDIA_QUERIES || kind === K.GLYPH_PRESET) {
      return { kind, bytes: new Uint8Array([kind, kind, kind, kind]), itemCount: 0 };
    }
    if (kind === K.STRINGS) return { kind, value: ['x'] };
    if (kind === K.NODES) return { kind, value: [] };
    if (kind === K.ATTRS) return { kind, value: [] };
    if (kind === K.TEXT_SLOTS) return { kind, value: [] };
    if (kind === K.LAYOUT_INIT) return { kind, value: [] };
    if (kind === K.RESOURCES) return { kind, value: { descriptors: [], blob: new Uint8Array(0) } };
    return { kind, value: { k: kind } };
  });
  const pkg = encodeAirPackage({ sections });
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.header.sectionCount, 12);
  for (const kind of Object.values(K)) {
    assert.ok(dec.hasSection(kind), `kind ${kind} present`);
    assert.ok(dec.getSection(kind), `kind ${kind} decodes`);
  }
  assert.deepEqual(dec.getSection(K.GLYPH_PRESET).value, new Uint8Array([11, 11, 11, 11]));
});

test('package: empty package with no sections', () => {
  const pkg = encodeAirPackage({ sections: [] });
  assert.equal(pkg.byteLength, AIR_HEADER_BYTES);
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.header.sectionCount, 0);
  assert.deepEqual(dec.sections, []);
  assert.equal(dec.getSection(K.STRINGS), null);
});

test('package: empty sections round-trip', () => {
  const pkg = encodeAirPackage({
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
  const dec = decodeAirPackage(pkg);
  assert.deepEqual(dec.getSection(K.STRINGS).value, []);
  assert.deepEqual(dec.getSection(K.NODES).value, []);
  assert.deepEqual(dec.getSection(K.RESOURCES).value.descriptors, []);
  assert.equal(dec.getSection(K.BLOB).value.byteLength, 0);
});

test('package: meta-only package', () => {
  const pkg = encodeAirPackage({ sections: [], meta: { hello: 'world' } });
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.header.sectionCount, 1);
  assert.deepEqual(dec.getSection(K.META).value, { hello: 'world' });
});

test('package: ArrayBuffer input', () => {
  const pkg = samplePackage();
  const dec = decodeAirPackage(pkg.buffer.slice(pkg.byteOffset, pkg.byteOffset + pkg.byteLength));
  assert.deepEqual(dec.getSection(K.STRINGS).value, ['', 'hello', '中文', '😀 emoji']);
});

test('package: non-zero byteOffset Uint8Array view', () => {
  const pkg = samplePackage();
  const wrapped = new Uint8Array(pkg.byteLength + 5);
  wrapped.set(pkg, 5);
  const view = wrapped.subarray(5);
  assert.notEqual(view.byteOffset, 0);
  const dec = decodeAirPackage(view);
  assert.deepEqual(dec.getSection(K.META).value, { name: '中文 😀', version: 2 });
});

test('package: every truncation prefix throws AirFormatError', () => {
  const pkg = samplePackage();
  for (let len = 0; len < pkg.byteLength; len++) {
    const prefix = pkg.subarray(0, len);
    let threw = false;
    try {
      const dec = decodeAirPackage(prefix);
      for (const s of dec.sections) dec.getSection(s.kind);
    } catch (err) {
      threw = true;
      assert.ok(err instanceof AirFormatError, `len=${len}: expected AirFormatError, got ${err.constructor.name}: ${err.message}`);
      assert.equal(err.name, 'AirFormatError');
    }
    assert.ok(threw, `len=${len}: truncated package must throw`);
  }
});

test('package: bad magic throws', () => {
  const pkg = clone(samplePackage());
  pkg[0] = 0x58;
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.BAD_MAGIC);
});

test('package: bad version throws', () => {
  const pkg = clone(samplePackage());
  dvOf(pkg).setUint16(4, 3, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.BAD_VERSION);
});

test('package: bad headerBytes throws', () => {
  const pkg = clone(samplePackage());
  dvOf(pkg).setUint32(12, 24, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.BAD_HEADER_BYTES);
});

test('package: unaligned section offset throws', () => {
  const pkg = clone(samplePackage());
  const offPos = AIR_HEADER_BYTES + 4;
  dvOf(pkg).setUint32(offPos, dvOf(pkg).getUint32(offPos, true) + 1, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.UNALIGNED);
});

test('package: overlapping sections throw', () => {
  const pkg = clone(samplePackage());
  const firstOffPos = AIR_HEADER_BYTES + 4;
  const secondOffPos = AIR_HEADER_BYTES + AIR_DIR_ENTRY_BYTES + 4;
  const firstOff = dvOf(pkg).getUint32(firstOffPos, true);
  dvOf(pkg).setUint32(secondOffPos, firstOff, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.OVERLAP);
});

test('package: section squeezing directory throws', () => {
  const pkg = clone(samplePackage());
  const offPos = AIR_HEADER_BYTES + 4;
  dvOf(pkg).setUint32(offPos, AIR_HEADER_BYTES, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.OVERLAPS_HEADER);
});

test('package: reserved nonzero throws', () => {
  const pkg = clone(samplePackage());
  dvOf(pkg).setUint32(AIR_HEADER_BYTES + 20, 1, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.RESERVED_NONZERO);
});

test('package: unknown kind throws', () => {
  const pkg = clone(samplePackage());
  dvOf(pkg).setUint32(AIR_HEADER_BYTES, 999, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.UNKNOWN_KIND);
});

test('package: duplicate kind throws', () => {
  const pkg = encodeAirPackage({
    sections: [
      { kind: K.STRINGS, value: ['a'] },
      { kind: K.BLOB, bytes: new Uint8Array([1]), itemCount: 0 },
    ],
  });
  const bad = clone(pkg);
  dvOf(bad).setUint32(AIR_HEADER_BYTES + AIR_DIR_ENTRY_BYTES, K.STRINGS, true);
  assertAirError(() => decodeAirPackage(bad), AIR_ERROR_CODES.DUPLICATE_KIND);
});

test('package: section range beyond file throws', () => {
  const pkg = clone(samplePackage());
  const lenPos = AIR_HEADER_BYTES + 8;
  dvOf(pkg).setUint32(lenPos, dvOf(pkg).getUint32(lenPos, true) + 4096, true);
  assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.OUT_OF_BOUNDS);
});

test('package: lazy getSection validates itemCount', () => {
  const pkg = clone(samplePackage());
  const dec = decodeAirPackage(pkg);
  const nodesEntry = dec.sections.find((s) => s.kind === K.NODES);
  const idx = dec.sections.indexOf(nodesEntry);
  const itemPos = AIR_HEADER_BYTES + idx * AIR_DIR_ENTRY_BYTES + 12;
  dvOf(pkg).setUint32(itemPos, 99, true);
  const dec2 = decodeAirPackage(pkg);
  assertAirError(() => dec2.getSection(K.NODES), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
});

test('package: getSection returns null for missing kind', () => {
  const dec = decodeAirPackage(encodeAirPackage({ sections: [] }));
  assert.equal(dec.getSection(K.NODES), null);
  assert.equal(dec.hasSection(K.NODES), false);
});

test('errors: AirFormatError carries code and offset fields', () => {
  const pkg = clone(samplePackage());
  pkg[1] = 0x00;
  const err = assertAirError(() => decodeAirPackage(pkg), AIR_ERROR_CODES.BAD_MAGIC);
  assert.equal(err.code, 'bad-magic');
  assert.equal(typeof err.offset, 'number');
  assert.ok(err instanceof Error);
});

test('encode: duplicate kind input rejected', () => {
  assertAirError(
    () =>
      encodeAirPackage({
        sections: [
          { kind: K.BLOB, bytes: new Uint8Array([1]), itemCount: 0 },
          { kind: K.BLOB, bytes: new Uint8Array([2]), itemCount: 0 },
        ],
      }),
    AIR_ERROR_CODES.DUPLICATE_KIND,
  );
});

test('encode: invalid node fields rejected', () => {
  assertAirError(() => encodeNodes([{ parent: -1 }]), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeNodes([{ parent: 1.5 }]), AIR_ERROR_CODES.BAD_VALUE);
});

test('decode: non-byte inputs throw AirFormatError not TypeError', () => {
  assertAirError(() => decodeAirPackage(null));
  assertAirError(() => decodeAirPackage('AIR2'));
  assertAirError(() => decodeStrings(42));
  assertAirError(() => decodeNodes(undefined));
});

test('hygiene: src/air-ir uses no node imports, eval, new Function, TextEncoder, or disk paths', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = resolve(here, '..', '..', 'src', 'air-ir');
  const files = [
    'errors.mjs',
    'strings.mjs',
    'sections.mjs',
    'encode.mjs',
    'decode.mjs',
    'index.mjs',
  ];
  for (const f of files) {
    const text = readFileSync(resolve(srcDir, f), 'utf8');
    assert.ok(!/from\s+['"]node:/.test(text), `${f} must not import node:`);
    assert.ok(!/eval\s*\(/.test(text), `${f} must not use eval(`);
    assert.ok(!/new\s+Function\s*\(/.test(text), `${f} must not use new Function(`);
    assert.ok(!/TextEncoder|TextDecoder/.test(text), `${f} must not rely on TextEncoder/TextDecoder`);
    assert.ok(!/[A-Za-z]:[\\/]/.test(text), `${f} must not hardcode a windows drive path`);
    assert.ok(!/\bdocument\b|\bwindow\b|HTMLElement|getComputedStyle|MutationObserver|customElements/.test(text), `${f} must not reference DOM globals`);
  }
});
