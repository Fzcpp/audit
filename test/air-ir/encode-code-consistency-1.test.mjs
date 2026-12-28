import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND } from '../../src/air-contracts/abi.mjs';
import {
  encodeAirPackage,
  encodeStrings,
  encodeNodes,
  encodeMeta,
  AirFormatError,
  AIR_ERROR_CODES,
} from '../../src/air-ir/index.mjs';

const K = SECTION_KIND;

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

function hostileThrown() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'message') throw new Error('msg-boom');
        return undefined;
      },
    },
  );
}

function throwingElements(backing, thrown) {
  return new Proxy(backing, {
    get(target, prop, receiver) {
      if (prop === '0') throw thrown;
      return Reflect.get(target, prop, receiver);
    },
  });
}

// Container shape: direct encoders keep BAD_INPUT; the same mistyped value
// nested inside a package section is a bad value.
test('consistency: mistyped container stays bad-input direct, bad-value in package', () => {
  assertAirError(() => encodeStrings('not-an-array'), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeStrings([42]), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeStrings([{}]), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value: 42 }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value: [42] }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value: [{}] }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assertAirError(() => encodeNodes(42), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.NODES, value: 42 }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

// Element traps inside a well-shaped array: direct stays BAD_INPUT with
// the thrown detail preserved; in a package the same trap is BAD_VALUE.
test('consistency: element trap detail is preserved direct and in package', () => {
  assertAirError(
    () => encodeStrings(throwingElements(['x'], new Error('plain-detail'))),
    AIR_ERROR_CODES.BAD_INPUT,
  );
  const err = assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value: throwingElements(['x'], new Error('plain-detail')) }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assert.ok(err.message.includes('plain-detail'), `expected plain detail preserved, got: ${err.message}`);
});

// Hostile thrown values (throwing .message): direct meta keeps BAD_JSON
// (documented direct contract); through the package they are BAD_VALUE,
// while a plain throwing toJSON stays BAD_JSON with its detail.
test('consistency: hostile meta trap is bad-json direct, bad-value in package; plain trap stays bad-json', () => {
  assertAirError(
    () => encodeMeta({ toJSON() { throw hostileThrown(); } }),
    AIR_ERROR_CODES.BAD_JSON,
  );
  assertAirError(
    () => encodeMeta({ toJSON() { throw new Error('tojson-boom'); } }),
    AIR_ERROR_CODES.BAD_JSON,
  );
  assertAirError(
    () => encodeAirPackage({ meta: { toJSON() { throw hostileThrown(); } } }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  const err = assertAirError(
    () => encodeAirPackage({ meta: { toJSON() { throw new Error('meta-detail'); } } }),
    AIR_ERROR_CODES.BAD_JSON,
  );
  assert.ok(err.message.includes('meta-detail'), `expected meta detail preserved, got: ${err.message}`);
});

// Mistyped raw bytes stay BAD_INPUT even inside a package; a proxy-wrapped
// view is a hostile value (BAD_VALUE).
test('consistency: mistyped bytes stay bad-input in package, proxy view is bad-value', () => {
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: 42 }] }),
    AIR_ERROR_CODES.BAD_INPUT,
  );
  const proxyView = new Proxy(new Uint8Array([1, 2, 3]), {
    get(target, prop, receiver) {
      if (prop === 'slice') return () => new Uint8Array([1, 2, 3]);
      return Reflect.get(target, prop, receiver);
    },
  });
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, bytes: proxyView }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

// Valid inputs still encode in both contexts.
test('consistency: valid values still encode direct and in package', () => {
  assert.ok(encodeStrings(['a']) instanceof Uint8Array);
  assert.ok(encodeNodes([{}]) instanceof Uint8Array);
  const pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, value: ['hi'] }], meta: { a: 1 } });
  assert.ok(pkg instanceof Uint8Array);
});
