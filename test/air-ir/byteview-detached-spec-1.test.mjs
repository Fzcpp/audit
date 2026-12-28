// Regression for PR245 Node20 CI: ArrayBuffer.prototype.detached is absent
// there, so isDetachedBuffer must not treat byteLength===0 as detached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toByteView, encodeUtf8, decodeUtf8 } from '../../src/air-ir/strings.mjs';
import { AirFormatError, AIR_ERROR_CODES } from '../../src/air-ir/errors.mjs';

function withDetachedHidden(fn) {
  const desc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
  if (!desc || !desc.configurable) return 'skip';
  try {
    const removed = Reflect.deleteProperty(ArrayBuffer.prototype, 'detached');
    assert.equal(removed, true, 'prototype detached must be deletable');
    assert.equal(new ArrayBuffer(0).detached, undefined, 'detached must be gone for this test');
    return fn();
  } finally {
    if (desc.get) Object.defineProperty(ArrayBuffer.prototype, 'detached', desc);
    else Object.defineProperty(ArrayBuffer.prototype, 'detached', { configurable: true, enumerable: false, get: desc?.get, value: desc?.value });
  }
}

test('empty Uint8Array accepted when ArrayBuffer.prototype.detached is missing', () => {
  const result = withDetachedHidden(() => {
    const view = toByteView(new Uint8Array(0));
    assert.equal(view.byteLength, 0);
    assert.equal(toByteView(new ArrayBuffer(0)).byteLength, 0);
    assert.equal(decodeUtf8(encodeUtf8('')), '');
    return 'ran';
  });
  if (result === 'skip') assert.equal(toByteView(new Uint8Array(0)).byteLength, 0);
});

test('genuinely detached ArrayBuffer is still rejected as bad-input', () => {
  const buf = new ArrayBuffer(8);
  new Uint8Array(buf)[0] = 65;
  structuredClone(buf, { transfer: [buf] });
  // Non-vacuous detachment proof that also holds when .detached is absent.
  assert.throws(() => new DataView(buf), TypeError);
  if (typeof buf.detached === 'boolean') assert.equal(buf.detached, true);
  assert.equal(buf.byteLength, 0);
  assert.throws(
    () => toByteView(buf),
    (err) => err instanceof AirFormatError && err.code === AIR_ERROR_CODES.BAD_INPUT,
  );
});

test('genuinely detached buffer is rejected even when .detached is missing', () => {
  const result = withDetachedHidden(() => {
    const buf = new ArrayBuffer(8);
    structuredClone(buf, { transfer: [buf] });
    assert.equal(buf.detached, undefined);
    assert.throws(() => new DataView(buf), TypeError, 'buffer must really be detached');
    assert.throws(
      () => toByteView(buf),
      (err) => err instanceof AirFormatError && err.code === AIR_ERROR_CODES.BAD_INPUT,
    );
    return 'ran';
  });
  assert.equal(result === 'skip' || result === 'ran', true);
});

test('empty ArrayBuffer and empty SharedArrayBuffer are accepted', () => {
  assert.equal(toByteView(new ArrayBuffer(0)).byteLength, 0);
  assert.equal(toByteView(new SharedArrayBuffer(0)).byteLength, 0);
});

test('non-empty views still pass through with .detached missing', () => {
  const result = withDetachedHidden(() => {
    assert.equal(toByteView(new Uint8Array([1, 2, 3])).byteLength, 3);
    assert.equal(toByteView(new Uint16Array([1, 2])).byteLength, 4);
    return 'ran';
  });
  assert.equal(result === 'skip' || result === 'ran', true);
});
