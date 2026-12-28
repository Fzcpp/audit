import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { AirFormatError, AIR_ERROR_CODES } from '../../src/air-ir/errors.mjs';
import {
  toByteView,
  encodeUtf8,
  decodeUtf8,
  encodeStrings,
  decodeStrings,
} from '../../src/air-ir/strings.mjs';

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
    `expected AirFormatError, got ${err.constructor.name}: ${err.message}`,
  );
  assert.equal(err.name, 'AirFormatError');
  if (code) assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
  if (err.offset !== undefined) {
    assert.equal(typeof err.offset, 'number', `offset must be a plain number, got ${typeof err.offset}: ${String(err.offset)}`);
    assert.ok(Number.isFinite(err.offset), `offset must be finite, got ${err.offset}`);
    assert.ok(err.offset >= 0, `offset must be non-negative, got ${err.offset}`);
  }
  return err;
}

function assertBadInput(fn) {
  return assertAirError(fn, AIR_ERROR_CODES.BAD_INPUT);
}

test('invariant H1: decodeUtf8 rejects Symbol start/end with AirFormatError', () => {
  assertAirError(() => decodeUtf8(new Uint8Array([65]), Symbol('s')), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), 0, Symbol('e')), AIR_ERROR_CODES.OUT_OF_BOUNDS);
});

test('invariant H1: decodeUtf8 rejects NaN/Infinity/fractional/non-number ranges with numeric offset', () => {
  assertAirError(() => decodeUtf8(new Uint8Array([65]), NaN), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), 0, NaN), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), Infinity), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), 0, Infinity), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), 1.5), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65, 66]), '1'), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65, 66]), 1n, 2n), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), null), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), 0, null), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), -1), AIR_ERROR_CODES.OUT_OF_BOUNDS);
});

test('invariant H1: decodeUtf8 objects with throwing coercion become AirFormatError', () => {
  const evil = {
    toString() { throw new Error('BOOM-TOSTRING'); },
    valueOf() { throw new Error('BOOM-VALUEOF'); },
    [Symbol.toPrimitive]() { throw new Error('BOOM-PRIMITIVE'); },
  };
  assertAirError(() => decodeUtf8(new Uint8Array([65]), evil), AIR_ERROR_CODES.OUT_OF_BOUNDS);
  assertAirError(() => decodeUtf8(new Uint8Array([65]), 0, evil), AIR_ERROR_CODES.OUT_OF_BOUNDS);
});

test('invariant H2: -0 range bounds decode as zero', () => {
  assert.equal(decodeUtf8(new Uint8Array([65, 66]), -0, 2), 'AB');
  assert.equal(decodeUtf8(new Uint8Array([65]), 0, -0), '');
});

test('invariant H3: toByteView evil label becomes AirFormatError, not TypeError', () => {
  const evilLabel = {
    toString() { throw new Error('BOOM-LABEL'); },
    [Symbol.toPrimitive]() { throw new Error('BOOM-LABEL2'); },
  };
  assertBadInput(() => toByteView(42, evilLabel));
  assertBadInput(() => toByteView(42, Symbol('lbl')));
  assertBadInput(() => toByteView(null, evilLabel));
  assertBadInput(() => toByteView(undefined, evilLabel));
  // Valid bytes with an evil label must still succeed (label only used on error).
  assert.equal(toByteView(new Uint8Array([65]), evilLabel).byteLength, 1);
  assert.equal(toByteView(new Uint8Array([65]), Symbol('lbl')).byteLength, 1);
});

test('invariant H4: cross-realm ArrayBuffer and SharedArrayBuffer decode identically', () => {
  const ctx = vm.createContext({});
  const foreignAB = vm.runInContext('(()=>{ const b=new ArrayBuffer(2); new Uint8Array(b).set([65,66]); return b; })()', ctx);
  assert.equal(decodeUtf8(foreignAB), 'AB');
  assert.deepEqual([...toByteView(foreignAB)], [65, 66]);

  const sab = new SharedArrayBuffer(2);
  new Uint8Array(sab).set([65, 66]);
  assert.equal(decodeUtf8(sab), 'AB');
  assert.deepEqual(decodeStrings(encodeStrings(['hi'])), ['hi']);
  const encodedAB = encodeStrings(['hi']).buffer;
  assert.equal(decodeStrings(encodedAB).length, 1);
});

test('invariant H5: detached ArrayBuffer becomes AirFormatError BAD_INPUT', () => {
  if (!ArrayBuffer.prototype.transfer) return;
  const buf = new ArrayBuffer(2);
  new Uint8Array(buf).set([65, 66]);
  buf.transfer();
  assert.equal(buf.detached, true);
  assertBadInput(() => decodeUtf8(buf));
  assertBadInput(() => decodeStrings(buf));
  assertBadInput(() => toByteView(buf));
});

test('invariant H6: encodeStrings sparse array throws BAD_INPUT, never TypeError', () => {
  assertBadInput(() => encodeStrings([, 'a']));
  assertBadInput(() => encodeStrings(['a', , 'b']));
  assertBadInput(() => encodeStrings(new Array(3)));
});

test('invariant H6: encodeStrings overridden map is ignored (index loop, not .map)', () => {
  const arr = ['a', 'b'];
  arr.map = () => [{}];
  assert.deepEqual(decodeStrings(encodeStrings(arr)), ['a', 'b']);
  const arr2 = ['x'];
  Object.defineProperty(arr2, 'map', { value: () => { throw new Error('BOOM-MAP'); } });
  assert.deepEqual(decodeStrings(encodeStrings(arr2)), ['x']);
});

test('invariant H6: encodeStrings throwing element getter becomes BAD_INPUT', () => {
  const throwing = ['x'];
  Object.defineProperty(throwing, '0', {
    configurable: true,
    get() { throw new Error('BOOM-GETTER'); },
  });
  assertBadInput(() => encodeStrings(throwing));
});

test('invariant H6: encodeStrings proxy throwing on length becomes BAD_INPUT', () => {
  const prox = new Proxy(['a', 'b'], {
    get(t, k, r) {
      if (k === 'length') throw new Error('BOOM-LENGTH');
      return Reflect.get(t, k, r);
    },
  });
  assertBadInput(() => encodeStrings(prox));
});

test('invariant H6: encodeStrings length tampering (fraction/negative/NaN) becomes BAD_INPUT', () => {
  for (const len of [1.5, -1, NaN]) {
    const p = new Proxy(['a', 'b'], {
      get(t, k, r) {
        if (k === 'length') return len;
        return Reflect.get(t, k, r);
      },
    });
    assertBadInput(() => encodeStrings(p));
  }
});

test('invariant H6: encodeStrings revoked array proxy becomes BAD_INPUT', () => {
  const rev = Proxy.revocable(['a'], {});
  rev.revoke();
  assertBadInput(() => encodeStrings(rev.proxy));
});

test('invariant H7: revoked proxy byte input becomes BAD_INPUT AirFormatError', () => {
  const rev = Proxy.revocable(new Uint8Array([65, 66]), {});
  rev.revoke();
  assertBadInput(() => decodeUtf8(rev.proxy));
  assertBadInput(() => decodeStrings(rev.proxy));
  assertBadInput(() => toByteView(rev.proxy));
});

test('invariant H8: error messages never leak Symbol/BigInt via string coercion', () => {
  const cases = [
    () => encodeUtf8(Symbol('x')),
    () => encodeUtf8(Symbol.iterator),
    () => encodeStrings([Symbol('y')]),
    () => encodeStrings([10n]),
    () => decodeUtf8(new Uint8Array([65]), Symbol('s')),
    () => decodeUtf8(new Uint8Array([65]), 10n),
    () => decodeUtf8(42, 0),
    () => toByteView(Symbol('b'), 'bytes'),
  ];
  for (const fn of cases) {
    const err = assertAirError(fn);
    assert.equal(typeof err.message, 'string');
    assert.ok(err.message.length > 0);
  }
});

test('invariant H9: hostile views/proxies around bytes become BAD_INPUT', () => {
  const proxyU8 = new Proxy(new Uint8Array([65, 66]), {});
  assertBadInput(() => decodeUtf8(proxyU8));
  assertBadInput(() => toByteView(proxyU8));
});

test('invariant H10: cross-realm typed-array views normalize without global instanceof', () => {
  const ctx = vm.createContext({});
  const foreignU8 = vm.runInContext('(()=>{ const b=new Uint8Array([65,66]); return b; })()', ctx);
  assert.equal(foreignU8 instanceof Uint8Array, false, 'fixture must be a foreign-realm view');
  assert.equal(decodeUtf8(foreignU8), 'AB');
  assert.deepEqual([...toByteView(foreignU8)], [65, 66]);
  const foreignU16 = vm.runInContext('(()=>{ const b=new Uint16Array([0x4241]); return b; })()', ctx);
  assert.equal(decodeUtf8(foreignU16), 'AB');
  // Tag spoofs and plain objects with a faked Uint8Array tag stay BAD_INPUT.
  const fake = { BYTES_PER_ELEMENT: 1, byteLength: 1, length: 1 };
  Object.defineProperty(fake, Symbol.toStringTag, { value: 'Uint8Array' });
  assertBadInput(() => toByteView(fake));
});

test('regression: valid inputs still round-trip exactly', () => {
  assert.equal(decodeUtf8(encodeUtf8('Hello')), 'Hello');
  assert.equal(decodeUtf8(encodeUtf8('中文测试😀')), '中文测试😀');
  assert.equal(decodeUtf8(encodeUtf8('')), '');
  assert.deepEqual(decodeStrings(encodeStrings(['', 'a', '中文', '😀'])), ['', 'a', '中文', '😀']);
  assert.deepEqual(decodeStrings(encodeStrings([])), []);
  const u16 = new Uint16Array([0x4241]);
  assert.equal(decodeUtf8(u16), 'AB');
  const dv = new DataView(new Uint8Array([9, 65, 66, 9]).buffer, 1, 2);
  assert.equal(decodeUtf8(dv), 'AB');
  const sub = encodeStrings(['hi']).subarray(0, 4);
  assertAirError(() => decodeStrings(sub));
});

test('regression: existing error codes preserved', () => {
  assertAirError(() => encodeUtf8('\ud800'), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => encodeUtf8('\udc00'), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => decodeUtf8(new Uint8Array([0xff])), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => decodeUtf8(new Uint8Array([0xc0, 0x80])), AIR_ERROR_CODES.BAD_UTF8);
  assertAirError(() => encodeUtf8(42), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeStrings('not-an-array'), AIR_ERROR_CODES.BAD_INPUT);
  assertAirError(() => encodeStrings([42]), AIR_ERROR_CODES.BAD_INPUT);
});
