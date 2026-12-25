import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildContainer,
  buildStringPool,
  buildStringsSection,
  encodeStringPool,
} from '../../src/ir/container.mjs';
import { SEC_STRINGS } from '../../src/ir-loader/format.mjs';
import {
  WxPoolViewError,
  createUtf16StringPoolReader,
} from '../../src/ir-wx/utf16-pool.mjs';
import {
  listAir1StringPoolSections,
  openAir1StringPoolReader,
} from '../../src/ir-wx/air1-pool-view.mjs';

function detachBuffer(buffer) {
  structuredClone(buffer, { transfer: [buffer] });
}

test('adversarial: runtime offsets corruption is refused with WX_POOL_CORRUPT instead of silent cross-string reads', () => {
  const reader = createUtf16StringPoolReader(encodeStringPool(['abc', 'def']));
  reader.offsets[1] = 99;
  const ops = [
    () => reader.lengthOf(0),
    () => reader.codeUnitAt(0, 0),
    () => reader.codeUnitAt(0, 5),
    () => reader.equalsAscii(0, 'abc'),
    () => reader.equalsString(0, 'abc'),
    () => reader.fillUint16View(0, new Uint16Array(8)),
    () => reader.materializeString(0),
  ];
  for (const op of ops) {
    assert.throws(op, (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_CORRUPT');
  }

  const inverted = createUtf16StringPoolReader(encodeStringPool(['abc', 'def']));
  inverted.offsets[0] = 3;
  inverted.offsets[1] = 0;
  assert.throws(
    () => inverted.lengthOf(0),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_CORRUPT',
    'inverted offsets must not yield a negative length',
  );

  const explicitPool = buildStringPool(['abc', 'def']);
  const explicitReader = createUtf16StringPoolReader({ offsets: explicitPool.offsets, codeUnits: explicitPool.units });
  explicitPool.offsets[1] = 99;
  assert.throws(() => explicitReader.materializeString(0), (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_CORRUPT');
});

test('adversarial: mixed TypedArray and byte-view explicit sources normalize independently', () => {
  const pool = buildStringPool(['abc', 'def', '中文🐑']);
  const unitsBytes = new Uint8Array(pool.units.buffer, pool.units.byteOffset, pool.units.byteLength);
  const offsetsBytes = new Uint8Array(pool.offsets.buffer, pool.offsets.byteOffset, pool.offsets.byteLength);

  const typedOffsets = createUtf16StringPoolReader(
    { offsets: pool.offsets, codeUnits: unitsBytes },
    { cacheSize: 0 },
  );
  assert.equal(typedOffsets.materializeString(2), '中文🐑');

  const typedUnits = createUtf16StringPoolReader(
    { offsets: offsetsBytes, codeUnits: pool.units },
    { cacheSize: 0 },
  );
  assert.equal(typedUnits.materializeString(1), 'def');

  const dataViewUnits = createUtf16StringPoolReader(
    { offsets: pool.offsets, codeUnits: new DataView(pool.units.buffer, pool.units.byteOffset, pool.units.byteLength) },
    { cacheSize: 0 },
  );
  assert.equal(dataViewUnits.equalsString(0, 'abc'), true);
});

test('adversarial: conflicting directory aliases and byte-source-plus-directory calls are refused', () => {
  const a = buildStringPool(['apple']);
  const b = buildStringPool(['berry-nope-longer']);

  assert.throws(
    () => createUtf16StringPoolReader({ offsets: a.offsets, codeUnits: a.units }, { offsets: b.offsets, codeUnits: b.units }),
    (err) => err instanceof TypeError && /conflict/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader(null, { offsets: a.offsets, codeUnits: a.units, units: b.units }),
    (err) => err instanceof TypeError && /conflict/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: a.offsets, units: a.units }, { units: b.units }),
    (err) => err instanceof TypeError && /conflict/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader(encodeStringPool(['air1path']), { offsets: a.offsets, codeUnits: a.units }),
    (err) => err instanceof TypeError && /not both/.test(err.message),
  );

  const same = createUtf16StringPoolReader(
    { offsets: a.offsets, codeUnits: a.units },
    { offsets: a.offsets, codeUnits: a.units },
  );
  assert.equal(same.materializeString(0), 'apple', 'identical aliases are acceptable');
});

test('adversarial: detached explicit TypedArray sides report WX_POOL_DETACHED', () => {
  const poolA = buildStringPool(['abc']);
  detachBuffer(poolA.units.buffer);
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: poolA.offsets, codeUnits: poolA.units }),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED',
  );

  const poolB = buildStringPool(['abc']);
  detachBuffer(poolB.offsets.buffer);
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: poolB.offsets, codeUnits: poolB.units }),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED',
  );
});

test('adversarial: AIR1 wrapper forwards allowTrailingBytes and validates options for both entry points', () => {
  const sec = buildStringsSection(['x'], SEC_STRINGS, 0);
  const padded = new Uint8Array(sec.bytes.byteLength + 8);
  padded.set(sec.bytes);
  padded.fill(9, sec.bytes.byteLength);
  const containerBuffer = buildContainer([{ ...sec, bytes: padded }]);

  assert.throws(() => openAir1StringPoolReader(containerBuffer), RangeError);
  assert.equal(
    openAir1StringPoolReader(containerBuffer, { allowTrailingBytes: true }).materializeString(0),
    'x',
  );

  assert.throws(() => listAir1StringPoolSections(containerBuffer, null), TypeError);
  assert.throws(() => listAir1StringPoolSections(containerBuffer, 42), TypeError);
  assert.throws(() => listAir1StringPoolSections(containerBuffer, []), TypeError);
  assert.equal(listAir1StringPoolSections(containerBuffer).length, 1);
});

test('adversarial: cacheSize and primitive input validation stays strict', () => {
  const encoded = encodeStringPool(['x']);
  for (const bad of [null, true, NaN, -1, 2.5, '64']) {
    assert.throws(() => createUtf16StringPoolReader(encoded, { cacheSize: bad }), RangeError, `cacheSize=${String(bad)}`);
  }
  assert.equal(createUtf16StringPoolReader(encoded, { cacheSize: false }).cacheSize, 0);
  assert.throws(() => createUtf16StringPoolReader([]), TypeError);
  assert.throws(() => createUtf16StringPoolReader(42), TypeError);
  assert.throws(() => createUtf16StringPoolReader('raw bytes'), TypeError);
});

test('adversarial: boundary reads, chunk-straddling surrogates, and resizable-buffer shrink agree with the zero-copy contract', () => {
  const straddler = 'a'.repeat(8191) + '\uD83D\uDE00' + 'b';
  const reader = createUtf16StringPoolReader(encodeStringPool([straddler, '', 'abc']));
  assert.equal(reader.materializeString(0), straddler);
  assert.equal(reader.lengthOf(0), straddler.length);
  assert.equal(reader.fillUint16View(1, new Uint16Array(3), 3), 0);
  assert.throws(() => reader.codeUnitAt(0, straddler.length), RangeError);
  assert.throws(() => reader.codeUnitAt(0, -1), RangeError);
  assert.throws(() => reader.lengthOf(2 ** 53), RangeError);

  const encoded = encodeStringPool(['abc', 'def']);
  const resizable = new ArrayBuffer(encoded.byteLength, { maxByteLength: encoded.byteLength + 64 });
  new Uint8Array(resizable).set(encoded);
  const liveReader = createUtf16StringPoolReader(new Uint8Array(resizable));
  resizable.resize(encoded.byteLength + 32);
  assert.equal(liveReader.materializeString(1), 'def');
  resizable.resize(8);
  assert.throws(
    () => liveReader.materializeString(0),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED',
  );
});

test('adversarial: lone surrogates round-trip exactly and empty pools stay size zero', () => {
  const lone = 'a\ud800b\udc00c';
  const reader = createUtf16StringPoolReader(encodeStringPool([lone]));
  assert.equal(reader.materializeString(0), lone);
  assert.equal(reader.codeUnitAt(0, 1), 0xd800);
  assert.equal(reader.codeUnitAt(0, 3), 0xdc00);

  const empty = createUtf16StringPoolReader(encodeStringPool([]));
  assert.equal(empty.size, 0);
  assert.throws(() => empty.materializeString(0), RangeError);
});
