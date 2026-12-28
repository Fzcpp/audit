import test from 'node:test';
import assert from 'node:assert/strict';

import { encodeStringPool } from '../../src/ir/container.mjs';
import {
  WxPoolViewError,
  createUtf16StringPoolReader,
} from '../../src/ir-wx/utf16-pool.mjs';

test('fresh: fillUint16View honors exact-end writes and rejects fractional or overflowing offsets', () => {
  const reader = createUtf16StringPoolReader(encodeStringPool(['abc', '']));
  const target = new Uint16Array(6).fill(0xbeef);

  assert.equal(reader.fillUint16View(0, target, 3), 3, 'write ending exactly at target end');
  assert.deepEqual(Array.from(target), [0xbeef, 0xbeef, 0xbeef, 97, 98, 99]);

  assert.equal(reader.fillUint16View(1, target, 6), 0, 'empty string at the exact end writes nothing');

  for (const bad of [1.5, NaN, Infinity, -1, '0']) {
    assert.throws(() => reader.fillUint16View(0, target, bad), RangeError, `offset=${String(bad)}`);
  }
  assert.throws(() => reader.fillUint16View(0, target, 4), RangeError, '3 units at offset 4 overflow a length-6 target');
  assert.throws(() => reader.fillUint16View(0, target, 7), RangeError, 'offset beyond target length');
  assert.throws(() => reader.fillUint16View(0, new Uint32Array(8), 0), TypeError);
  assert.throws(() => reader.fillUint16View(0, null, 0), TypeError);
});

test('fresh: detached or empty sources fail at construction with honest errors', () => {
  const live = encodeStringPool(['x']);

  const detachedBuffer = live.slice().buffer;
  structuredClone(detachedBuffer, { transfer: [detachedBuffer] });
  assert.throws(
    () => createUtf16StringPoolReader(detachedBuffer),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED',
    'detached ArrayBuffer is refused at construction',
  );

  const detachedViewPool = encodeStringPool(['x']);
  const detachedView = new Uint8Array(detachedViewPool.buffer);
  structuredClone(detachedViewPool.slice().buffer, { transfer: [] });
  structuredClone(detachedViewPool.buffer, { transfer: [detachedViewPool.buffer] });
  assert.throws(
    () => createUtf16StringPoolReader(detachedView),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED',
    'view over a detached buffer is refused at construction',
  );

  assert.throws(
    () => createUtf16StringPoolReader(new ArrayBuffer(0)),
    (err) => err instanceof RangeError && /12 header bytes/.test(err.message),
    'empty live ArrayBuffer is a size error, not a detach error',
  );
  assert.throws(
    () => createUtf16StringPoolReader(new Uint8Array(0)),
    (err) => err instanceof RangeError && /12 header bytes/.test(err.message),
  );
});

test('fresh: resizable buffers stay readable at the exact end and fail closed below it', () => {
  const encoded = encodeStringPool(['abc', 'def']);
  const backing = new ArrayBuffer(encoded.byteLength, { maxByteLength: encoded.byteLength + 64 });
  new Uint8Array(backing).set(encoded);
  const reader = createUtf16StringPoolReader(new Uint8Array(backing), { cacheSize: 0 });

  backing.resize(backing.maxByteLength);
  assert.equal(reader.materializeString(1), 'def', 'grown buffer still reads live');

  backing.resize(encoded.byteLength);
  assert.equal(reader.isViewIntact(), true, 'shrinking to the exact pool end is intact');
  assert.equal(reader.materializeString(0), 'abc');

  backing.resize(8);
  assert.equal(reader.isViewIntact(), false, 'shrinking below the pool range is not intact');
  assert.throws(
    () => reader.materializeString(0),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED',
  );
});
