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

// A thrown object whose `.message` read itself throws: a Proxy whose `get`
// trap throws only for `'message'`.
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

// An array whose element 0 read throws the given value.
function throwingElements(backing, thrown) {
  return new Proxy(backing, {
    get(target, prop, receiver) {
      if (prop === '0') throw thrown;
      return Reflect.get(target, prop, receiver);
    },
  });
}

// An Error whose `prop` getter throws instead of returning a value.
function errorWithThrowing(prop, message) {
  const err = new Error(message);
  Object.defineProperty(err, prop, {
    configurable: true,
    get() {
      throw new Error(`${prop}-boom`);
    },
  });
  return err;
}

test('hostile: top-level meta whose toJSON throws a proxy with a throwing .message getter becomes AirFormatError', () => {
  const meta = {
    toJSON() {
      throw hostileThrown();
    },
  };
  assertAirError(() => encodeAirPackage({ meta }), AIR_ERROR_CODES.BAD_VALUE);
});

test('hostile: top-level meta array whose element 0 throws a proxy with a throwing .message getter becomes AirFormatError', () => {
  const meta = throwingElements([{ a: 1 }], hostileThrown());
  assertAirError(() => encodeAirPackage({ meta }), AIR_ERROR_CODES.BAD_VALUE);
});

test('hostile: top-level meta with a plain throwing toJSON becomes AirFormatError bad-json and preserves detail', () => {
  const meta = {
    toJSON() {
      throw new Error('meta-detail');
    },
  };
  const err = assertAirError(() => encodeAirPackage({ meta }), AIR_ERROR_CODES.BAD_JSON);
  assert.ok(err.message.includes('meta-detail'), `expected plain detail preserved, got: ${err.message}`);
});

test('hostile: Error with a throwing name getter thrown from a value element becomes AirFormatError', () => {
  const value = throwingElements(['x'], errorWithThrowing('name', 'name-orig'));
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: fake AirFormatError-named Error with a throwing code getter from a value element becomes AirFormatError', () => {
  const thrown = errorWithThrowing('code', 'fake-orig');
  thrown.name = 'AirFormatError';
  const value = throwingElements(['x'], thrown);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: revoked proxy package input becomes AirFormatError', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assertAirError(() => encodeAirPackage(proxy), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: revoked proxy sections becomes AirFormatError', () => {
  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  assertAirError(() => encodeAirPackage({ sections: proxy }), AIR_ERROR_CODES.BAD_INPUT);
});

test('invariant: real AirFormatError without a code thrown from a value element gains a string code', () => {
  const value = throwingElements(['x'], new AirFormatError('nocode-detail'));
  const err = assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assert.ok(err.message.includes('nocode-detail'), `expected original detail preserved, got: ${err.message}`);
});

test('invariant: valid meta and sections still encode through the guarded meta route', () => {
  const pkg = encodeAirPackage({ sections: [{ kind: K.STRINGS, value: ['hi'] }], meta: { a: 1 } });
  assert.ok(pkg instanceof Uint8Array);
  assert.ok(pkg.byteLength > 0);
});
