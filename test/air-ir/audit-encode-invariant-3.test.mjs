import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND, AIR_HEADER_BYTES, AIR_DIR_ENTRY_BYTES } from '../../src/air-contracts/abi.mjs';
import {encodeAirPackage, decodeAirPackage, AirFormatError, AIR_ERROR_CODES} from '../../src/air-ir/index.mjs';

const K = SECTION_KIND;

function dvOf(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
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
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${String(err.code)} (${err.message})`);
  assert.equal(typeof err.code, 'string', `error must carry a string code, got ${String(err.code)}`);
  return err;
}

test('snapshot: sections getter is read exactly once', () => {
  let reads = 0;
  const input = {};
  Object.defineProperty(input, 'sections', {
    configurable: true,
    get() {
      reads += 1;
      return [{ kind: K.BLOB, bytes: new Uint8Array([1]) }];
    },
  });
  const pkg = encodeAirPackage(input);
  assert.equal(reads, 1);
  assert.deepEqual([...decodeAirPackage(pkg).getSection(K.BLOB).value], [1]);
});

test('snapshot: kind getter is read exactly once per section', () => {
  let reads = 0;
  const section = { bytes: new Uint8Array([1]) };
  Object.defineProperty(section, 'kind', {
    configurable: true,
    get() {
      reads += 1;
      return K.BLOB;
    },
  });
  encodeAirPackage({ sections: [section] });
  assert.equal(reads, 1);
});

test('snapshot: itemCount getter is read exactly once per section', () => {
  let reads = 0;
  const section = { kind: K.BLOB, bytes: new Uint8Array([1]) };
  Object.defineProperty(section, 'itemCount', {
    configurable: true,
    get() {
      reads += 1;
      return 7;
    },
  });
  const pkg = encodeAirPackage({ sections: [section] });
  assert.equal(reads, 1);
  assert.equal(decodeAirPackage(pkg).sections[0].itemCount, 7);
});

test('snapshot: aux getter is read exactly once per section', () => {
  let reads = 0;
  const section = { kind: K.BLOB, bytes: new Uint8Array([1]) };
  Object.defineProperty(section, 'aux', {
    configurable: true,
    get() {
      reads += 1;
      return 9;
    },
  });
  const pkg = encodeAirPackage({ sections: [section] });
  assert.equal(reads, 1);
  assert.equal(decodeAirPackage(pkg).sections[0].aux, 9);
});

test('snapshot: bytes getter is read exactly once and value is copied', () => {
  let reads = 0;
  const backing = new Uint8Array([1, 2, 3]);
  const section = { kind: K.BLOB };
  Object.defineProperty(section, 'bytes', {
    configurable: true,
    get() {
      reads += 1;
      return backing;
    },
  });
  const pkg = encodeAirPackage({ sections: [section] });
  assert.equal(reads, 1);
  backing[0] = 99;
  assert.deepEqual([...decodeAirPackage(pkg).getSection(K.BLOB).value], [1, 2, 3]);
});

test('snapshot: mutating the source bytes after encoding does not alter the package', () => {
  const source = new Uint8Array([1, 2, 3]);
  const pkg = encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: source }] });
  source[0] = 99;
  source[1] = 98;
  assert.deepEqual([...decodeAirPackage(pkg).getSection(K.BLOB).value], [1, 2, 3]);
});

test('snapshot: sections array is not mutated by a successful encode', () => {
  const section = { kind: K.BLOB, bytes: new Uint8Array([1]) };
  const sections = [section];
  const before = sections.length;
  encodeAirPackage({ sections });
  assert.equal(sections.length, before);
  assert.equal(sections[0], section);
  assert.deepEqual(Object.keys(section).sort(), ['bytes', 'kind']);
});

test('snapshot: frozen input objects encode successfully', () => {
  const section = Object.freeze({ kind: K.BLOB, bytes: new Uint8Array([1, 2]) });
  const pkg = encodeAirPackage(Object.freeze({ sections: Object.freeze([section]) }));
  assert.deepEqual([...decodeAirPackage(pkg).getSection(K.BLOB).value], [1, 2]);
});

test('invariant: every encoded section kind decodes (known-kind round-trip)', () => {
  const pkg = encodeAirPackage({
    sections: [
      { kind: K.BLOB, bytes: new Uint8Array([10]) },
      { kind: K.STYLE_RULES, bytes: new Uint8Array([4, 4]) },
      { kind: K.META, bytes: new Uint8Array([123, 34, 97, 34, 58, 49, 125]) },
    ],
  });
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.header.sectionCount, 3);
  assert.deepEqual([...dec.getSection(K.BLOB).value], [10]);
  assert.deepEqual([...dec.getSection(K.STYLE_RULES).value], [4, 4]);
  assert.deepEqual(dec.getSection(K.META).value, { a: 1 });
});

test('invariant: meta duplicating an explicit META section is rejected', () => {
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.META, bytes: new Uint8Array([1]) }], meta: { a: 1 } }),
    AIR_ERROR_CODES.DUPLICATE_KIND,
  );
});

test('invariant: unknown kind via value path carries unknown-kind code', () => {
  assertAirError(() => encodeAirPackage({ sections: [{ kind: 999, value: ['a'] }] }), AIR_ERROR_CODES.UNKNOWN_KIND);
});

test('invariant: detached ArrayBuffer section bytes become AirFormatError', () => {
  const view = new Uint8Array([1, 2]);
  structuredClone(view, { transfer: [view.buffer] });
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: view }] }));
});

test('invariant: emitted offsets stay 8-byte aligned and directory fits header block', () => {
  const pkg = encodeAirPackage({
    sections: [
      { kind: K.BLOB, bytes: new Uint8Array([1]) },
      { kind: K.STRINGS, value: ['x'] },
    ],
  });
  for (let i = 0; i < 2; i++) {
    const off = dvOf(pkg).getUint32(AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES + 4, true);
    assert.equal(off % 8, 0, `offset ${off} must be aligned`);
    assert.ok(off >= AIR_HEADER_BYTES + 2 * AIR_DIR_ENTRY_BYTES);
  }
});
