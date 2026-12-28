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

// Regression for the round-6 P2 validation hole (rev-m1117-dne): the
// round-5 materializeBytes helper applied `new Uint8Array(source)` to the
// caller-controlled slice() result without validating it as a byte view.
// `new Uint8Array(obj)` coerces array-likes/iterables/primitives by element,
// so a Uint8Array subclass whose slice() returns a non-view silently
// encoded coerced garbage (including a ~100 MB allocation from a
// {length: 100000000} array-like over a 3-byte backing), and a Uint16Array
// slice result element-truncated to [1,3] instead of byte-copying
// [1,2,3,4]. The fix validates the slice result as a byte view before
// materializing and byte-copies via buffer/byteOffset/byteLength.

test('hostile: slice returning array-like object is rejected bad-input, not element-coerced', () => {
  class WeirdSlice extends Uint8Array {
    slice() {
      return { length: 5, 0: 9, 1: 9, 2: 9, 3: 9, 4: 9 };
    }
  }
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new WeirdSlice([1, 2, 3]) }] }),
    AIR_ERROR_CODES.BAD_INPUT,
  );
});

test('hostile: slice returning huge-length array-like allocates nothing', () => {
  class HugeSlice extends Uint8Array {
    slice() {
      return { length: 100000000 };
    }
  }
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new HugeSlice([1, 2, 3]) }] }),
    AIR_ERROR_CODES.BAD_INPUT,
  );
});

test('hostile: slice returning primitives or iterables is rejected bad-input', () => {
  const badResults = [
    ['number', 5],
    ['string', 'abc'],
    ['boolean', true],
    ['null', null],
    ['undefined', undefined],
    ['generator', (function* gen() { yield 7; yield 8; })()],
    ['plain array', [7, 8]],
  ];
  for (const [name, val] of badResults) {
    class BadSlice extends Uint8Array {
      slice() {
        return val;
      }
    }
    assertAirError(
      () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new BadSlice([1, 2, 3]) }] }),
      AIR_ERROR_CODES.BAD_INPUT,
    );
  }
});

test('hostile: slice returning a Uint16Array byte-copies instead of element-truncating', () => {
  class WideSlice extends Uint8Array {
    slice() {
      return new Uint16Array([0x0201, 0x0403]);
    }
  }
  const pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new WideSlice([9, 9, 9, 9]) }] });
  const sec = decodeAirPackage(pkg).sections[0];
  assert.equal(sec.byteLength, 4, 'Uint16 slice must encode its 4 backing bytes, not 2 elements');
  assert.deepEqual([...pkg.subarray(sec.offset, sec.offset + 4)], [1, 2, 3, 4]);
  assert.equal(pkg.byteLength, AIR_HEADER_BYTES + AIR_DIR_ENTRY_BYTES + 4);
});

test('hostile: slice result behind a Proxy is rejected instead of coerced', () => {
  class ProxySlice extends Uint8Array {
    slice() {
      return new Proxy(new Uint16Array([0x0201, 0x0403]), {
        get(target, prop, receiver) {
          return Reflect.get(target, prop, receiver);
        },
      });
    }
  }
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new ProxySlice([1, 2, 3]) }] }),
    AIR_ERROR_CODES.BAD_INPUT,
  );
});

test('invariant: slice returning an ArrayBuffer or a DataView still encodes its bytes', () => {
  class BufferSlice extends Uint8Array {
    slice() {
      return new Uint8Array([7, 8, 9]).buffer;
    }
  }
  const pkg1 = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new BufferSlice([1, 2, 3]) }] });
  const sec1 = decodeAirPackage(pkg1).sections[0];
  assert.equal(sec1.byteLength, 3);
  assert.deepEqual([...pkg1.subarray(sec1.offset, sec1.offset + 3)], [7, 8, 9]);

  class ViewSlice extends Uint8Array {
    slice() {
      return new DataView(new Uint8Array([4, 5, 6]).buffer);
    }
  }
  const pkg2 = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new ViewSlice([1, 2, 3]) }] });
  const sec2 = decodeAirPackage(pkg2).sections[0];
  assert.equal(sec2.byteLength, 3);
  assert.deepEqual([...pkg2.subarray(sec2.offset, sec2.offset + 3)], [4, 5, 6]);
});
