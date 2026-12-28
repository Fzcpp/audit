import test from 'node:test';
import assert from 'node:assert/strict';

import { buildStringPool, encodeStringPool } from '../../src/ir/container.mjs';
import { createUtf16StringPoolReader } from '../../src/ir-wx/utf16-pool.mjs';

test('fresh: misscoped range options are refused instead of silently ignored', () => {
  const encoded = encodeStringPool(['abc', 'def']);
  const pool = buildStringPool(['first', 'second']);

  for (const bad of [{ byteOffset: 4 }, { byteLength: 8 }]) {
    assert.throws(
      () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units }, bad),
      (err) => err instanceof TypeError && /byteOffset|byteLength/.test(err.message),
      `explicit directory + ${Object.keys(bad)[0]} must be refused`,
    );
  }
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units }, { allowTrailingBytes: true }),
    (err) => err instanceof TypeError && /allowTrailingBytes/.test(err.message),
  );

  for (const bad of [
    { offsetByteOffset: 2 },
    { offsetByteLength: 4 },
    { codeUnitByteOffset: 2 },
    { codeUnitByteLength: 4 },
  ]) {
    assert.throws(
      () => createUtf16StringPoolReader(encoded, bad),
      (err) => err instanceof TypeError && /offsets, codeUnits|Uint32Array.*Uint16Array|byte range/.test(err.message),
      `AIR1 byte source + ${Object.keys(bad)[0]} must be refused`,
    );
  }
  assert.equal(createUtf16StringPoolReader(encoded).equalsAscii(0, 'abc'), true, 'same bytes read fine without the stray option');
});

test('fresh: per-side byte-range options are refused with typed-array directory sides', () => {
  const pool = buildStringPool(['first', 'second']);

  assert.throws(
    () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units }, { offsetByteOffset: 2 }),
    (err) => err instanceof TypeError && /offsetByteOffset/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units }, { offsetByteLength: 4 }),
    (err) => err instanceof TypeError && /offsetByteLength/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units }, { codeUnitByteOffset: 2 }),
    (err) => err instanceof TypeError && /codeUnitByteOffset/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units }, { codeUnitByteLength: 4 }),
    (err) => err instanceof TypeError && /codeUnitByteLength/.test(err.message),
  );

  const bytes = new Uint8Array(pool.units.buffer, pool.units.byteOffset, pool.units.byteLength);
  const mixed = createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: bytes }, { cacheSize: 0 });
  assert.equal(mixed.materializeString(1), 'second', 'typed offsets + byte-range units is still accepted');
});

test('fresh: non-finite and fractional indices are rejected, never coerced', () => {
  const reader = createUtf16StringPoolReader(encodeStringPool(['abc', 'def']));

  for (const bad of [NaN, Infinity, -Infinity, -1, 2, 1.5, '0', null, undefined]) {
    assert.throws(() => reader.lengthOf(bad), RangeError, `lengthOf(${String(bad)})`);
  }
  for (const bad of [NaN, Infinity, -1, 3, 0.5, '0']) {
    assert.throws(() => reader.codeUnitAt(0, bad), RangeError, `codeUnitAt(0, ${String(bad)})`);
    assert.throws(() => reader.charCodeAt(0, bad), RangeError, `charCodeAt(0, ${String(bad)})`);
  }
  for (const bad of [null, true, NaN, -1, 2.5, '64']) {
    assert.throws(
      () => createUtf16StringPoolReader(encodeStringPool(['x']), { cacheSize: bad }),
      RangeError,
      `cacheSize=${String(bad)}`,
    );
  }
  assert.equal(reader.lengthOf(0), 3);
  assert.equal(reader.codeUnitAt(0, 2), 99);
});
