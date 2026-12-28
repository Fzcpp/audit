import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND, AIR_HEADER_BYTES, AIR_DIR_ENTRY_BYTES } from '../../src/air-contracts/abi.mjs';
import { encodeAirPackage, decodeAirPackage, AirFormatError, AIR_ERROR_CODES } from '../../src/air-ir/index.mjs';

const K = SECTION_KIND;

function assertAirError(fn, code) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected AirFormatError');
  assert.ok(err instanceof AirFormatError, `expected AirFormatError, got ${err.constructor.name}: ${String(err.message)}`);
  assert.equal(typeof err.code, 'string', `error must carry a string code, got ${String(err.code)}`);
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${String(err.code)}`);
  return err;
}

// Regression for the round-5 P2 data-integrity hole (rev-m1117-pro): the
// captured `byteLength` was trusted for allocation, offsets, and the dir
// entry while `out.set` copied however many elements the view actually
// yields. A slice result whose `byteLength` getter returns a plausible but
// false value (no throw) therefore encoded successfully with a corrupted
// (zero-padded or truncated) payload that the format itself accepted. The
// fix materializes every raw-bytes entry into a fresh plain Uint8Array and
// derives the declared length from that copy, so a lying getter can never
// reserve bytes the payload does not have.

test('hostile: slice returning subclass with lying byteLength 100 over 3 real bytes does not encode silently', () => {
  class ByteLie extends Uint8Array {
    get byteLength() {
      return 100;
    }
    slice() {
      const r = new ByteLie(3);
      r.set([1, 2, 3]);
      return r;
    }
  }
  let pkg = null;
  let threw = false;
  try {
    pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new ByteLie([1, 2, 3]) }] });
  } catch (e) {
    threw = true;
    assert.ok(e instanceof AirFormatError, `expected AirFormatError, got ${e.constructor.name}: ${String(e.message)}`);
    assert.equal(typeof e.code, 'string');
  }
  if (!threw) {
    // A hardened encoder may instead encode honestly (real 3 bytes): the
    // invariants that must hold either way are declared === copied bytes
    // and a self-decodable package whose section bytes are exactly [1,2,3].
    const dec = decodeAirPackage(pkg);
    assert.equal(dec.sections.length, 1);
    assert.equal(dec.sections[0].byteLength, 3, 'declared byteLength must equal the copied payload length');
    assert.deepEqual([...pkg.subarray(dec.sections[0].offset, dec.sections[0].offset + dec.sections[0].byteLength)], [1, 2, 3]);
    assert.equal(pkg.byteLength, AIR_HEADER_BYTES + AIR_DIR_ENTRY_BYTES + 3);
  }
});

test('hostile: direct subclass instance with lying byteLength 100 does not inflate the package', () => {
  class ByteLie extends Uint8Array {
    get byteLength() {
      return 100;
    }
  }
  let pkg = null;
  try {
    pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new ByteLie([1, 2, 3]) }] });
  } catch (e) {
    assert.ok(e instanceof AirFormatError, `expected AirFormatError, got ${e.constructor.name}: ${String(e.message)}`);
    return;
  }
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.sections[0].byteLength, 3, 'declared byteLength must equal the copied payload length');
  assert.equal(pkg.byteLength, AIR_HEADER_BYTES + AIR_DIR_ENTRY_BYTES + 3);
});

test('hostile: slice returning subclass with lying byteLength 1 (undersize) does not truncate silently', () => {
  class SmallLie extends Uint8Array {
    get byteLength() {
      return 1;
    }
    slice() {
      const r = new SmallLie(3);
      r.set([1, 2, 3]);
      return r;
    }
  }
  let pkg = null;
  try {
    pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new SmallLie([1, 2, 3]) }] });
  } catch (e) {
    assert.ok(e instanceof AirFormatError, `expected AirFormatError, got ${e.constructor.name}: ${String(e.message)}`);
    return;
  }
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.sections[0].byteLength, 3, 'declared byteLength must equal the copied payload length');
  assert.deepEqual([...pkg.subarray(dec.sections[0].offset, dec.sections[0].offset + 3)], [1, 2, 3]);
});

test('hostile: proxy slice result lying about byteLength becomes AirFormatError', () => {
  const lyingResult = new Proxy(new Uint8Array([1, 2, 3]), {
    get(target, prop, receiver) {
      if (prop === 'byteLength') return 100;
      return Reflect.get(target, prop, receiver);
    },
  });
  const proxy = new Proxy(new Uint8Array([1, 2, 3]), {
    get(target, prop, receiver) {
      if (prop === 'slice') return () => lyingResult;
      return Reflect.get(target, prop, receiver);
    },
  });
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: proxy }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: stateful byteLength returning 100 on the capture read does not inflate the package', () => {
  let reads = 0;
  class StatefulLie extends Uint8Array {
    get byteLength() {
      reads++;
      return reads <= 1 ? 100 : 3;
    }
    slice() {
      const r = new StatefulLie(3);
      r.set([1, 2, 3]);
      return r;
    }
  }
  let pkg = null;
  try {
    pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new StatefulLie([1, 2, 3]) }] });
  } catch (e) {
    assert.ok(e instanceof AirFormatError, `expected AirFormatError, got ${e.constructor.name}: ${String(e.message)}`);
    return;
  }
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.sections[0].byteLength, 3, 'declared byteLength must equal the copied payload length');
});

test('hostile: huge lying byteLength (0xffffffff) over 3 real bytes allocates nothing', () => {
  class HugeLie extends Uint8Array {
    get byteLength() {
      return 0xffffffff;
    }
    slice() {
      const r = new HugeLie(3);
      r.set([1, 2, 3]);
      return r;
    }
  }
  let pkg = null;
  try {
    pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new HugeLie([1, 2, 3]) }] });
  } catch (e) {
    assert.ok(e instanceof AirFormatError, `expected AirFormatError, got ${e.constructor.name}: ${String(e.message)}`);
    return;
  }
  assert.ok(pkg.byteLength < 1024, `package must stay small, got ${pkg.byteLength} bytes`);
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.sections[0].byteLength, 3, 'declared byteLength must equal the copied payload length');
});

test('invariant: honest subclass slice and honest subrange views still encode their real bytes', () => {
  class Honest extends Uint8Array {}
  const pkg1 = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new Honest([9, 9]) }] });
  assert.ok(pkg1 instanceof Uint8Array);
  assert.equal(decodeAirPackage(pkg1).sections[0].byteLength, 2);

  const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const view = new Uint8Array(backing.buffer, 2, 3);
  const pkg2 = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: view }] });
  const sec2 = decodeAirPackage(pkg2).sections[0];
  assert.equal(sec2.byteLength, 3);
  assert.deepEqual([...pkg2.subarray(sec2.offset, sec2.offset + 3)], [1, 2, 3]);
});

test('invariant: valid raw-bytes STRINGS payload round-trips through the materialized copy', () => {
  const pkg = encodeAirPackage({
    sections: [{ kind: K.STRINGS, value: ['alpha', 'beta'] }],
  });
  const sec = decodeAirPackage(pkg).getSection(K.STRINGS);
  assert.deepEqual(sec.value, ['alpha', 'beta']);

  const rawPkg = encodeAirPackage({
    sections: [{ kind: K.STRINGS, bytes: new Uint8Array([7, 8, 9].concat([])) }],
  });
  assert.equal(decodeAirPackage(rawPkg).sections[0].byteLength, 3);
});
