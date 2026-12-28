import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND } from '../../src/air-contracts/abi.mjs';
import {encodeAirPackage, AirFormatError, AIR_ERROR_CODES} from '../../src/air-ir/index.mjs';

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

test('hostile: value element throwing a proxy with a throwing .message getter becomes AirFormatError', () => {
  const value = throwingElements(['x'], hostileThrown());
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: nodes value element throwing a proxy with a throwing .message getter becomes AirFormatError', () => {
  const value = throwingElements([{}], hostileThrown());
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.NODES, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: Error whose message getter throws becomes AirFormatError from the value path', () => {
  const err = new Error('orig');
  Object.defineProperty(err, 'message', {
    configurable: true,
    get() {
      throw new Error('getter-boom');
    },
  });
  const value = throwingElements([{}], err);
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.NODES, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: plain error detail from the value path is preserved in the wrapped message', () => {
  const value = throwingElements(['x'], new Error('plain-detail'));
  const err = assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.STRINGS, value }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
  assert.ok(err.message.includes('plain-detail'), `expected plain detail preserved, got: ${err.message}`);
});
