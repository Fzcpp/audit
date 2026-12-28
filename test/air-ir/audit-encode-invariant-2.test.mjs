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

function throwingGetter(prop, value) {
  const obj = { ...(value || {}) };
  Object.defineProperty(obj, prop, {
    configurable: true,
    get() {
      throw new Error(`boom-${prop}`);
    },
  });
  return obj;
}

test('hostile: sections getter that throws becomes AirFormatError', () => {
  const input = throwingGetter('sections', {});
  assertAirError(() => encodeAirPackage(input), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: flags getter that throws becomes AirFormatError', () => {
  const input = throwingGetter('flags', { sections: [] });
  assertAirError(() => encodeAirPackage(input), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: meta getter that throws becomes AirFormatError', () => {
  const input = throwingGetter('meta', { sections: [] });
  assertAirError(() => encodeAirPackage(input), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: kind getter that throws becomes AirFormatError', () => {
  const section = throwingGetter('kind', { bytes: new Uint8Array([1]) });
  assertAirError(() => encodeAirPackage({ sections: [section] }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: bytes getter that throws becomes AirFormatError', () => {
  const section = throwingGetter('bytes', { kind: K.BLOB });
  assertAirError(() => encodeAirPackage({ sections: [section] }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: value getter that throws becomes AirFormatError', () => {
  const section = throwingGetter('value', { kind: K.STRINGS });
  assertAirError(() => encodeAirPackage({ sections: [section] }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: itemCount getter that throws becomes AirFormatError', () => {
  const section = throwingGetter('itemCount', { kind: K.BLOB, bytes: new Uint8Array([1]) });
  assertAirError(() => encodeAirPackage({ sections: [section] }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: aux getter that throws becomes AirFormatError', () => {
  const section = throwingGetter('aux', { kind: K.BLOB, bytes: new Uint8Array([1]) });
  assertAirError(() => encodeAirPackage({ sections: [section] }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: section element getter that throws becomes AirFormatError', () => {
  const sections = [{ kind: K.BLOB, bytes: new Uint8Array([1]) }];
  Object.defineProperty(sections, '0', {
    configurable: true,
    get() {
      throw new Error('boom-elem');
    },
  });
  assertAirError(() => encodeAirPackage({ sections }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: object kind whose toString throws still yields AirFormatError with code', () => {
  const kind = {
    toString() {
      throw new Error('ts-boom');
    },
  };
  assertAirError(() => encodeAirPackage({ sections: [{ kind, bytes: new Uint8Array([1]) }] }), AIR_ERROR_CODES.BAD_VALUE);
});

test('hostile: object aux whose toString throws still yields AirFormatError with code', () => {
  const aux = {
    toString() {
      throw new Error('aux-ts');
    },
  };
  assertAirError(
    () => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: new Uint8Array([1]), aux }] }),
    AIR_ERROR_CODES.BAD_VALUE,
  );
});

test('hostile: proxy sections whose length read throws becomes AirFormatError', () => {
  const sections = new Proxy([], {
    get(target, prop) {
      if (prop === 'length') throw new Error('proxy-len');
      return Reflect.get(target, prop);
    },
  });
  assertAirError(() => encodeAirPackage({ sections }), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: proxy package whose flags read throws becomes AirFormatError', () => {
  const input = new Proxy(
    { sections: [{ kind: K.BLOB, bytes: new Uint8Array([1]) }] },
    {
      get(target, prop) {
        if (prop === 'flags') throw new Error('proxy-flags');
        return Reflect.get(target, prop);
      },
    },
  );
  assertAirError(() => encodeAirPackage(input), AIR_ERROR_CODES.BAD_INPUT);
});

test('hostile: proxy section whose kind read throws becomes AirFormatError', () => {
  const section = new Proxy(
    { kind: K.BLOB, bytes: new Uint8Array([1]) },
    {
      get() {
        throw new Error('proxy-kind');
      },
    },
  );
  assertAirError(() => encodeAirPackage({ sections: [section] }), AIR_ERROR_CODES.BAD_INPUT);
});
