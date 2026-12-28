import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_KIND } from '../../src/air-contracts/abi.mjs';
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

function bytesOf(...vals) {
  return new Uint8Array(vals);
}

test('invariant: non-object package input is rejected with bad-input', () => {
  for (const bad of [null, undefined, 42, 'pkg', true]) {
    assertAirError(() => encodeAirPackage(bad), AIR_ERROR_CODES.BAD_INPUT);
  }
});

test('invariant: array package input without sections is rejected', () => {
  assertAirError(() => encodeAirPackage([]), AIR_ERROR_CODES.BAD_INPUT);
});

test('invariant: flags must be a uint16 when present', () => {
  assertAirError(() => encodeAirPackage({ sections: [], flags: 0x10000 }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: -1 }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: 1.5 }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: NaN }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: Infinity }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: '7' }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: 7n }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [], flags: Symbol('f') }), AIR_ERROR_CODES.BAD_VALUE);
});

test('invariant: valid flags (including boundary values) round-trip', () => {
  for (const flags of [0, 1, 0xffff]) {
    const pkg = encodeAirPackage({ sections: [], flags });
    assert.equal(dvOf(pkg).getUint16(6, true), flags);
  }
});

test('invariant: -0 flags is rejected instead of being silently stored as 0', () => {
  assertAirError(() => encodeAirPackage({ sections: [], flags: -0 }), AIR_ERROR_CODES.BAD_VALUE);
});

test('invariant: kind must be a known uint32 section kind', () => {
  assertAirError(() => encodeAirPackage({ sections: [{ kind: -1, bytes: bytesOf(1) }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: 0xffffffff + 1, bytes: bytesOf(1) }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: 999, bytes: bytesOf(1) }] }), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: 0, bytes: bytesOf(1) }] }), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: 0xffffffff, bytes: bytesOf(1) }] }), AIR_ERROR_CODES.UNKNOWN_KIND);
  assertAirError(() => encodeAirPackage({ sections: [{ bytes: bytesOf(1) }] }), AIR_ERROR_CODES.BAD_VALUE);
});

test('invariant: NaN, string, BigInt and Symbol kinds are rejected as AirFormatError', () => {
  for (const kind of [NaN, '1', 10n, Symbol('k'), null]) {
    assertAirError(() => encodeAirPackage({ sections: [{ kind, bytes: bytesOf(1) }] }), AIR_ERROR_CODES.BAD_VALUE);
  }
});

test('invariant: -0 kind is rejected instead of being silently stored as 0', () => {
  assertAirError(() => encodeAirPackage({ sections: [{ kind: -0, bytes: bytesOf(1) }] }));
});

test('invariant: itemCount and aux must be uint32 values', () => {
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(1), itemCount: -1 }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(1), itemCount: 1.5 }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(1), itemCount: 0x100000000 }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(1), itemCount: 1n }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(1), aux: Infinity }] }), AIR_ERROR_CODES.BAD_VALUE);
  assertAirError(() => encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(1), aux: -0 }] }), AIR_ERROR_CODES.BAD_VALUE);
});

test('invariant: encoded output decodes for valid boundary itemCount/aux', () => {
  const pkg = encodeAirPackage({ sections: [{ kind: K.BLOB, bytes: bytesOf(9), itemCount: 0xffffffff, aux: 0xffffffff }] });
  const dec = decodeAirPackage(pkg);
  assert.equal(dec.sections[0].itemCount, 0xffffffff);
  assert.equal(dec.sections[0].aux, 0xffffffff);
});
