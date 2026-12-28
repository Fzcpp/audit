import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND } from '../../src/air-contracts/abi.mjs';
import {
  AirFormatError,
  AIR_ERROR_CODES,
  encodeNodes,
  decodeNodes,
  encodeAttrs,
  encodeTextSlots,
  encodeLayoutInit,
  encodeMeta,
  encodeResources,
  decodeResources,
  encodeSection,
  decodeSectionBytes,
  kindName,
} from '../../src/air-ir/index.mjs';
import * as sections from '../../src/air-ir/sections.mjs';

const K = SECTION_KIND;

function assertAirError(fn, code) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected AirFormatError');
  assert.ok(
    err instanceof AirFormatError,
    `expected AirFormatError, got ${err?.constructor?.name}: ${err?.message}`,
  );
  assert.equal(err.name, 'AirFormatError');
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
  return err;
}

function hostileValue() {
  return {
    [Symbol.toPrimitive]() {
      throw new Error('hostile-toPrimitive');
    },
    toString() {
      throw new Error('hostile-toString');
    },
    valueOf() {
      throw new Error('hostile-valueOf');
    },
  };
}

test('invariant: hostile field values throw AirFormatError, never leak the hostile throw', () => {
  assertAirError(() => encodeNodes([{ parent: hostileValue() }]), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAttrs([{ nameStrId: hostileValue() }]), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(
    () => encodeTextSlots([{ nodeIdx: hostileValue() }]),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assertAirError(
    () => encodeLayoutInit([{ x: hostileValue(), y: 0, w: 1, h: 1 }]),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assertAirError(
    () => encodeResources({ descriptors: [{ id: hostileValue() }], blob: new Uint8Array(0) }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  // Object.create(null) cannot be coerced by String() at all.
  assertAirError(() => encodeNodes([{ parent: Object.create(null) }]), AIR_ERROR_CODES.BAD_VALUE);
});

test('invariant: Symbol, BigInt and boxed numbers in uint32 fields are rejected as AirFormatError', () => {
  for (const bad of [Symbol('x'), 10n, new Number(5)]) {
    assertAirError(() => encodeNodes([{ parent: bad }]), AIR_ERROR_CODES.BAD_VALUE);
  }
  for (const bad of [Symbol('x'), 1n, new Number(1)]) {
    assertAirError(
      () => encodeLayoutInit([{ x: bad, y: 0, w: 1, h: 1 }]),
      AIR_ERROR_CODES.BAD_VALUE,
    );
  }
});

test('invariant: kindName never throws for hostile kinds and still names known kinds', () => {
  assert.equal(kindName(K.STRINGS), 'STRINGS');
  assert.equal(kindName(K.META), 'META');
  assert.equal(kindName(999), 'UNKNOWN(999)');
  assert.equal(kindName(NaN), 'UNKNOWN(NaN)');
  assert.equal(kindName(-0), 'UNKNOWN(0)');
  assert.equal(kindName(null), 'UNKNOWN(null)');
  assert.equal(kindName(1n), 'UNKNOWN(1)');
  assert.doesNotThrow(() => kindName(Symbol('k')));
  assert.match(kindName(Symbol('k')), /^UNKNOWN\(Symbol\(k\)\)$/);
  assert.doesNotThrow(() => kindName(hostileValue()));
  // Hostile coercion falls back to the intrinsic tag (identical rule in
  // decode.mjs safeKindName); only a revoked proxy defeats both.
  assert.equal(kindName(hostileValue()), 'UNKNOWN([object Object])');
  assert.equal(kindName(Object.create(null)), 'UNKNOWN([object Object])');
});

test('invariant: encodeSection/decodeSectionBytes reject unknown kinds as AirFormatError', () => {
  assertAirError(() => encodeSection(Symbol('k'), []), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeSection(hostileValue(), []), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeSection(999, []), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeSection(new Number(2), []), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeSection('2', []), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeSection(2n, []), AIR_ERROR_CODES.UNKNOWN_KIND);
  // Known raw-bytes kinds keep their existing BAD_INPUT contract.
  assertAirError(() => encodeSection(K.BLOB, []), AIR_ERROR_CODES.BAD_INPUT);
  // Decode: unknown kinds must not fall through to a raw copy.
  assertAirError(
    () => decodeSectionBytes(999, new Uint8Array([1, 2]), 0),
    AIR_ERROR_CODES.UNKNOWN_KIND,
  );
  assertAirError(
    () => decodeSectionBytes(Symbol('k'), new Uint8Array([1, 2]), 0),
    AIR_ERROR_CODES.UNKNOWN_KIND,
  );
  assertAirError(
    () => decodeSectionBytes(new Number(2), new Uint8Array(40), 1),
    AIR_ERROR_CODES.UNKNOWN_KIND,
  );
  // Known raw kinds still decode as a copy.
  const raw = new Uint8Array([9, 9]);
  const out = decodeSectionBytes(K.BLOB, raw, 0);
  assert.deepEqual([...out], [9, 9]);
  raw[0] = 1;
  assert.deepEqual([...out], [9, 9]);
});

test('invariant: encodeSection itemCount is derived from the encoded bytes, not a re-read length', () => {
  // A getter that grows the array mid-encode must not desync itemCount
  // from the snapshot that was actually encoded.
  const nodes = [{ parent: 1 }];
  Object.defineProperty(nodes[0], 'parent', {
    configurable: true,
    get() {
      nodes.push({ parent: 9 });
      return 1;
    },
  });
  const enc = encodeSection(K.NODES, nodes);
  assert.equal(enc.itemCount, 1);
  assert.equal(enc.bytes.byteLength, 40);
  assert.equal(decodeNodes(enc.bytes)[0].parent, 1);
});

test('invariant: encodeSection RESOURCES itemCount survives a mutating descriptors getter', () => {
  // The descriptors getter runs once per read; the second read (by the
  // old re-read implementation) would see the grown array. The count
  // must come from the bytes that were actually encoded.
  const descriptors = [{ id: 1, kind: 1, offset: 0, byteLength: 1, aux: 0 }];
  let reads = 0;
  const value = { blob: new Uint8Array([7]) };
  Object.defineProperty(value, 'descriptors', {
    configurable: true,
    get() {
      reads += 1;
      if (reads > 1) descriptors.push({ id: 2, kind: 1, offset: 1, byteLength: 1, aux: 0 });
      return descriptors;
    },
  });
  const enc = encodeSection(K.RESOURCES, value);
  const dec = sections.decodeResources(enc.bytes);
  assert.equal(enc.itemCount, dec.descriptors.length);
  assert.equal(enc.itemCount, 1);
});

test('invariant: throwing getters and proxies surface as AirFormatError', () => {
  const node = {};
  Object.defineProperty(node, 'parent', {
    configurable: true,
    get() {
      throw new Error('getter-boom');
    },
  });
  assertAirError(() => encodeNodes([node]), AIR_ERROR_CODES.BAD_INPUT);

  const layout = { y: 0, w: 1, h: 1 };
  Object.defineProperty(layout, 'x', {
    configurable: true,
    get() {
      throw new Error('getter-boom-x');
    },
  });
  assertAirError(() => encodeLayoutInit([layout]), AIR_ERROR_CODES.BAD_INPUT);

  const byLength = new Proxy([{}], {
    get(target, prop) {
      if (prop === 'length') throw new Error('length-boom');
      return target[prop];
    },
  });
  assertAirError(() => encodeNodes(byLength), AIR_ERROR_CODES.BAD_INPUT);

  const byIndex = new Proxy([{}], {
    get(target, prop) {
      if (prop === '0') throw new Error('index-boom');
      return target[prop];
    },
  });
  assertAirError(() => encodeNodes(byIndex), AIR_ERROR_CODES.BAD_INPUT);

  const res = { descriptors: [] };
  Object.defineProperty(res, 'blob', {
    configurable: true,
    get() {
      throw new Error('blob-boom');
    },
  });
  assertAirError(() => encodeResources(res), AIR_ERROR_CODES.BAD_INPUT);

  const resDesc = {};
  Object.defineProperty(resDesc, 'descriptors', {
    configurable: true,
    get() {
      throw new Error('desc-boom');
    },
  });
  assertAirError(() => encodeResources(resDesc), AIR_ERROR_CODES.BAD_INPUT);
});

test('invariant: encodeMeta wraps hostile serialization errors as BAD_JSON AirFormatError', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assertAirError(() => encodeMeta(cyclic), AIR_ERROR_CODES.BAD_JSON);
  assertAirError(
    () =>
      encodeMeta({
        toJSON() {
          throw new Error('tojson-boom');
        },
      }),
    AIR_ERROR_CODES.BAD_JSON,
  );
  assertAirError(() => encodeMeta({ n: 10n }), AIR_ERROR_CODES.BAD_JSON);
  assertAirError(() => encodeMeta(Symbol('m')), AIR_ERROR_CODES.BAD_JSON);
  assertAirError(() => encodeMeta(undefined), AIR_ERROR_CODES.BAD_JSON);
  assertAirError(() => encodeMeta(() => 1), AIR_ERROR_CODES.BAD_JSON);

  const errWithThrowingMessage = {};
  Object.defineProperty(errWithThrowingMessage, 'message', {
    configurable: true,
    get() {
      throw new Error('message-boom');
    },
  });
  assertAirError(
    () =>
      encodeMeta({
        toJSON() {
          throw errWithThrowingMessage;
        },
      }),
    AIR_ERROR_CODES.BAD_JSON,
  );
});

test('invariant: expectedItemCount is uint32-validated before comparison', () => {
  const one = encodeNodes([{}]);
  assert.deepEqual(decodeNodes(one, 1).length, 1);
  assert.deepEqual(decodeNodes(one, null).length, 1);
  assert.deepEqual(decodeNodes(one, undefined).length, 1);
  for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, 1n, Symbol('n'), hostileValue(), '1', new Number(1)]) {
    assertAirError(() => decodeNodes(one, bad), AIR_ERROR_CODES.BAD_VALUE);
  }
  // A well-formed but wrong count still reports ITEM_COUNT_MISMATCH.
  assertAirError(() => decodeNodes(one, 2), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
  assertAirError(() => decodeNodes(one, 0), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
  assertAirError(() => decodeNodes(one, 0xffffffff), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);

  const stringsBytes = sections.encodeStrings ? null : null;
  void stringsBytes;
  const resBytes = encodeResources({ descriptors: [], blob: new Uint8Array(0) });
  assertAirError(() => decodeResources(resBytes, Symbol('n')), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => decodeResources(resBytes, -1), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => decodeResources(resBytes, 1), AIR_ERROR_CODES.ITEM_COUNT_MISMATCH);
});

test('invariant: array inputs are snapshotted before encoding (mutation during iteration)', () => {
  // Shrinking during a field read must not produce zero-filled ghost records.
  const shrinking = [{ parent: 1 }, { parent: 2 }, { parent: 3 }];
  Object.defineProperty(shrinking[0], 'parent', {
    configurable: true,
    get() {
      shrinking.length = 1;
      return 1;
    },
  });
  const encShrink = encodeNodes(shrinking);
  assert.equal(encShrink.byteLength, 120);
  const decShrink = decodeNodes(encShrink);
  assert.equal(decShrink.length, 3);
  assert.equal(decShrink[1].parent, 2);
  assert.equal(decShrink[2].parent, 3);

  // Growing during a field read must not overflow the DataView.
  const growing = [{ parent: 1 }];
  Object.defineProperty(growing[0], 'parent', {
    configurable: true,
    get() {
      growing.push({ parent: 9 });
      return 1;
    },
  });
  const encGrow = encodeNodes(growing);
  assert.equal(encGrow.byteLength, 40);
  assert.equal(decodeNodes(encGrow)[0].parent, 1);
});

test('invariant: -0 is a valid uint32 zero and layout -0 survives float32 round-trip', () => {
  const enc = encodeNodes([{ parent: -0 }]);
  assert.equal(decodeNodes(enc)[0].parent, 0);
  assert.equal(Object.is(decodeNodes(enc)[0].parent, -0), false);

  const laid = sections.decodeLayoutInit(
    encodeLayoutInit([{ x: -0, y: 0, w: 1, h: 1 }]),
  );
  assert.equal(Object.is(laid[0].x, -0), true);
});

test('invariant: mutating exported KNOWN_KINDS cannot weaken validation', () => {
  // The exported set is a snapshot; validation uses a private copy.
  sections.KNOWN_KINDS.add(999);
  sections.KNOWN_KINDS.delete(K.STRINGS);
  try {
    assertAirError(() => encodeSection(999, []), AIR_ERROR_CODES.UNKNOWN_KIND);
    // STRINGS remains encodable even though the snapshot lost it.
    const enc = encodeSection(K.STRINGS, ['a']);
    assert.equal(enc.itemCount, 1);
    assertAirError(
      () => decodeSectionBytes(999, new Uint8Array([1]), 0),
      AIR_ERROR_CODES.UNKNOWN_KIND,
    );
  } finally {
    sections.KNOWN_KINDS.delete(999);
    sections.KNOWN_KINDS.add(K.STRINGS);
  }
});

test('invariant: parseHeader/parseDirectory normalize views and validate inputs as AirFormatError', () => {
  for (const bad of [null, undefined, 42, 'AIR2', {}]) {
    assertAirError(() => sections.parseHeader(bad), AIR_ERROR_CODES.BAD_INPUT);
  }
  assertAirError(() => sections.parseHeader(new Uint8Array(4)), AIR_ERROR_CODES.TRUNCATED);

  const empty = new Uint8Array(16);
  for (const bad of [null, undefined, NaN, Infinity, -1, 1.5, '0', 0n, Symbol('c'), hostileValue()]) {
    assertAirError(() => sections.parseDirectory(empty, bad), AIR_ERROR_CODES.BAD_VALUE);
  }
  assert.deepEqual(sections.parseDirectory(empty, 0), []);
  assertAirError(() => sections.parseDirectory(empty, 1), AIR_ERROR_CODES.TRUNCATED);
  assertAirError(() => sections.parseDirectory(null, 0), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => sections.parseDirectory({}, 0), AIR_ERROR_CODES.BAD_INPUT);
});

test('invariant: decodeResources blob is a copy, not an alias of the input', () => {
  const enc = encodeResources({
    descriptors: [{ id: 1, kind: 1, offset: 0, byteLength: 2, aux: 0 }],
    blob: new Uint8Array([7, 8, 9]),
  });
  const dec = decodeResources(enc);
  assert.deepEqual([...dec.blob], [7, 8, 9]);
  enc[enc.byteLength - 1] = 99;
  assert.deepEqual([...dec.blob], [7, 8, 9]);
});

test('invariant: valid documented behavior is unchanged (round-trips)', () => {
  const nodes = [{ parent: 0xffffffff, tagId: 42 }];
  assert.deepEqual(decodeNodes(encodeNodes(nodes)), [
    {
      parent: 0xffffffff,
      firstChild: 0,
      nextSibling: 0,
      tagId: 42,
      flags: 0,
      textStrId: 0,
      styleClassId: 0,
      attrStart: 0,
      attrCount: 0,
      aux: 0,
    },
  ]);
  assert.deepEqual(sections.decodeMeta(encodeMeta({ a: 1 })), { a: 1 });
});
