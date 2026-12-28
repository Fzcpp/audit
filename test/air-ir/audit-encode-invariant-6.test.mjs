import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND } from '../../src/air-contracts/abi.mjs';
import { encodeAirPackage, AirFormatError, AIR_ERROR_CODES } from '../../src/air-ir/index.mjs';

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

// Regression for the round-4 P2 leak (rev-m1117-b9n): on the raw-bytes path the
// slice snapshot's `byteLength` was read outside the guarded try, so a hostile
// slice result whose byteLength getter throws escaped as a raw Error instead
// of an AirFormatError. `withByteLength` wraps `backing` in a Proxy whose
// byteLength reads run `onRead` (which may throw) and otherwise return the
// backing length; every other property delegates to the backing view.
function withByteLength(backing, onRead) {
  return new Proxy(backing, {
    get(target, prop, receiver) {
      if (prop === 'byteLength') {
        onRead();
        return target.byteLength;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

test('hostile: Uint8Array subclass slice returning a proxy with a throwing byteLength becomes AirFormatError', () => {
  class SliceHostile extends Uint8Array {
    slice() {
      return withByteLength(new Uint8Array([1, 2, 3]), () => {
        throw new Error('bl-boom');
      });
    }
  }
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new SliceHostile([1, 2, 3]) }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: proxy slice trap returning a proxy with a throwing byteLength becomes AirFormatError', () => {
  const hostile = withByteLength(new Uint8Array([1, 2, 3]), () => {
    throw new Error('bl-boom');
  });
  const proxy = new Proxy(new Uint8Array([1, 2, 3]), {
    get(target, prop, receiver) {
      if (prop === 'slice') return () => hostile;
      return Reflect.get(target, prop, receiver);
    },
  });
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: proxy }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: slice snapshot byteLength that is fine on first read but throws later becomes AirFormatError', () => {
  let reads = 0;
  class LateThrowing extends Uint8Array {
    slice() {
      return withByteLength(new Uint8Array([1, 2, 3]), () => {
        reads++;
        if (reads > 1) throw new Error('bl-boom-late');
      });
    }
  }
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new LateThrowing([1, 2, 3]) }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('invariant: plain valid raw bytes still encode through the guarded byteLength capture', () => {
  const pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: new Uint8Array([9, 9]) }] });
  assert.ok(pkg instanceof Uint8Array);
  assert.ok(pkg.byteLength > 0);
});
