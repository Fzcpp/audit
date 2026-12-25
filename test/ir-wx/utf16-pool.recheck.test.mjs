import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildContainer,
  buildStringPool,
  buildStringsSection,
  decodeStringPool,
  encodeStringPool,
  getString,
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

test('recheck: out-of-buffer byteOffset reports byteOffset range, not a misleading negative byteLength', () => {
  const encoded = encodeStringPool(['x']);
  assert.throws(
    () => createUtf16StringPoolReader(encoded.buffer, { byteOffset: 9999 }),
    (err) => err instanceof RangeError
      && err.message.includes('byteOffset 9999')
      && err.message.includes('exceeds buffer')
      && !err.message.includes('byteLength must be'),
    'byteOffset beyond the backing buffer must be named in the RangeError',
  );
  assert.throws(
    () => createUtf16StringPoolReader(encoded.buffer, { byteOffset: encoded.byteLength + 1, byteLength: 4 }),
    (err) => err instanceof RangeError && err.message.includes('byteOffset'),
  );
});

test('recheck: WxPoolViewError tolerates null/undefined info instead of crashing on construction', () => {
  const fromNull = new WxPoolViewError('boom', null);
  assert.equal(fromNull.name, 'WxPoolViewError');
  assert.equal(fromNull.code, 'WX_POOL_VIEW_ERROR');
  assert.equal(fromNull.message, 'boom');
  assert.equal(fromNull instanceof Error, true);

  const fromUndefined = new WxPoolViewError('boom2', undefined);
  assert.equal(fromUndefined.code, 'WX_POOL_VIEW_ERROR');

  const withIndex = new WxPoolViewError('boom3', { code: 'WX_POOL_CORRUPT', index: 7 });
  assert.equal(withIndex.code, 'WX_POOL_CORRUPT');
  assert.equal(withIndex.index, 7);
  assert.equal('index' in new WxPoolViewError('boom4'), false);
});

test('recheck: truncated unicode pool bytes at every prefix length are honestly rejected', () => {
  const encoded = encodeStringPool(['abc', '中文🐑', '']);
  for (let len = 0; len < encoded.byteLength; len += 1) {
    const prefix = encoded.slice(0, len);
    assert.throws(
      () => createUtf16StringPoolReader(prefix),
      (err) => err instanceof RangeError,
      `pool truncated to ${len} bytes must be rejected with RangeError`,
    );
  }
  const full = createUtf16StringPoolReader(encoded);
  assert.equal(full.materializeString(1), '中文🐑');
});

test('recheck: oversized pool header counts are honestly rejected without overflow', () => {
  for (const [stringCount, unitCount] of [
    [0xffffffff, 0xffffffff],
    [0x40000000, 0],
    [0x3fffffff, 10],
    [0, 0xffffffff],
  ]) {
    const bytes = new Uint8Array(64);
    const dv = new DataView(bytes.buffer);
    dv.setUint32(0, stringCount, true);
    dv.setUint32(4, unitCount, true);
    dv.setUint32(8, 0, true);
    assert.throws(
      () => createUtf16StringPoolReader(bytes),
      (err) => err instanceof RangeError && err.message.includes('smaller than required'),
      `header stringCount=${stringCount} unitCount=${unitCount} must be rejected`,
    );
  }
});

test('recheck: first offset non-zero and trailing unused units match decodeStringPool zero-copy semantics (no fabricated rejection)', () => {
  const shifted = encodeStringPool(['abc', 'def']);
  const dvShift = new DataView(shifted.buffer);
  dvShift.setUint32(12, 2, true);
  dvShift.setUint32(16, 4, true);
  dvShift.setUint32(20, 6, true);
  const wxReader = createUtf16StringPoolReader(shifted);
  const irPool = decodeStringPool(shifted.slice());
  assert.equal(wxReader.materializeString(0), getString(irPool, 0));
  assert.equal(wxReader.materializeString(1), getString(irPool, 1));
  assert.equal(wxReader.materializeString(0), 'cd');

  const withSlackUnits = encodeStringPool(['abc', 'def']);
  new DataView(withSlackUnits.buffer).setUint32(20, 4, true);
  const slackReader = createUtf16StringPoolReader(withSlackUnits);
  assert.equal(slackReader.materializeString(0), 'abc');
  assert.equal(slackReader.materializeString(1), 'd');

  const zeroPool = new Uint8Array(12 + 4 + 4);
  const dvZero = new DataView(zeroPool.buffer);
  dvZero.setUint32(0, 0, true);
  dvZero.setUint32(4, 2, true);
  new Uint16Array(zeroPool.buffer, 16, 2).set([97, 98]);
  const emptyReader = createUtf16StringPoolReader(zeroPool);
  assert.equal(emptyReader.size, 0);
  const decodedEmpty = decodeStringPool(zeroPool.slice());
  assert.equal(decodedEmpty.offsets.length, 1);
  assert.equal(decodedEmpty.units.length, 2);
});

test('recheck: truthy non-boolean allowTrailingBytes and allowSharedArrayBuffer never silently widen wx gates', () => {
  const encoded = encodeStringPool(['x']);
  const padded = new Uint8Array(encoded.byteLength + 8);
  padded.set(encoded);
  padded.fill(9, encoded.byteLength);
  for (const bad of [1, 'true', {}, []]) {
    assert.throws(
      () => createUtf16StringPoolReader(padded, { allowTrailingBytes: bad }),
      (err) => err instanceof RangeError,
      `allowTrailingBytes=${String(bad)} must not silently widen the trailing gate`,
    );
  }
  assert.equal(
    createUtf16StringPoolReader(padded, { allowTrailingBytes: true }).materializeString(0),
    'x',
  );

  if (typeof SharedArrayBuffer !== 'undefined') {
    const sab = new SharedArrayBuffer(encoded.byteLength);
    new Uint8Array(sab).set(encoded);
    for (const bad of [1, 'true']) {
      assert.throws(
        () => createUtf16StringPoolReader(sab, { allowSharedArrayBuffer: bad }),
        RangeError,
        `allowSharedArrayBuffer=${String(bad)} must not silently widen the wx shared-buffer gate`,
      );
    }
  }
});

test('recheck: repeated decode is idempotent and readers on one buffer dispose independently', () => {
  const encoded = encodeStringPool(['abc', '中文🐑']);
  const first = createUtf16StringPoolReader(encoded);
  const second = createUtf16StringPoolReader(encoded);
  assert.equal(first.materializeString(1), '中文🐑');
  first.materializeString(1);
  assert.equal(second.materializeString(1), '中文🐑');
  assert.equal(second.cacheEntryCount, 1, 'second reader populates only its own cache');

  const live = createUtf16StringPoolReader(encoded);
  const doomed = createUtf16StringPoolReader(encoded);
  doomed.dispose();
  assert.equal(doomed.isViewIntact(), false);
  assert.equal(live.isViewIntact(), true);
  assert.equal(live.materializeString(0), 'abc');
});

test('recheck: AIR1 wrapper rejects invalid section selectors and never widens stride/type gates via aliases', () => {
  const containerBuffer = buildContainer([buildStringsSection(['hello'], SEC_STRINGS, 0)]);

  assert.throws(() => openAir1StringPoolReader(containerBuffer, { sectionIndex: 0.5 }), RangeError);
  assert.throws(() => openAir1StringPoolReader(containerBuffer, { sectionIndex: '0' }), RangeError);
  assert.equal(openAir1StringPoolReader(containerBuffer, { sectionIndex: -0 }).materializeString(0), 'hello');

  assert.throws(() => openAir1StringPoolReader(containerBuffer, { sectionType: '2' }), /no section with sectionType/);
  assert.throws(() => openAir1StringPoolReader(containerBuffer, { sectionType: NaN }), /no section with sectionType/);
  assert.throws(
    () => openAir1StringPoolReader(containerBuffer, { sectionIndex: 0, sectionType: 3 }),
    /expected 3/,
  );

  const badStrideSection = { ...buildStringsSection(['x'], SEC_STRINGS, 0), elementStride: 2 };
  const badStrideBuffer = buildContainer({ allowInconsistentStrideCount: true, sections: [badStrideSection] });
  assert.throws(
    () => openAir1StringPoolReader(badStrideBuffer, { allowNonStringsSection: true }),
    /elementStride must be 0/,
    'allowNonStringsSection widens type selection only, never the stride=0 gate',
  );

  const tinySectionBuffer = buildContainer([{
    sectionType: SEC_STRINGS,
    flags: 0,
    elementStride: 0,
    elementCount: 3,
    bytes: new Uint8Array([1, 2, 3]),
  }]);
  assert.throws(() => openAir1StringPoolReader(tinySectionBuffer), RangeError);
});

test('recheck: live offset corruption after caching is still detected on the next materializeString', () => {
  const reader = createUtf16StringPoolReader(encodeStringPool(['abc', 'def']));
  assert.equal(reader.materializeString(0), 'abc');
  reader.offsets[1] = 99;
  assert.throws(
    () => reader.materializeString(0),
    (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_CORRUPT',
    'a cached string must not bypass per-read offset validation',
  );
});

test('recheck: directory alias conflicts and byte-source-plus-directory calls stay refused', () => {
  const poolA = buildStringPool(['apple']);
  const poolB = buildStringPool(['berry-nope-longer']);

  assert.throws(
    () => createUtf16StringPoolReader({ offsets: poolA.offsets, codeUnits: poolA.units }, { offsets: poolB.offsets }),
    (err) => err instanceof TypeError && /conflict/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader(null, { offsets: poolA.offsets, codeUnits: poolA.units, units: poolB.units }),
    (err) => err instanceof TypeError && /conflict/.test(err.message),
  );
  assert.throws(
    () => createUtf16StringPoolReader(encodeStringPool(['air1path']), { offsets: poolA.offsets, codeUnits: poolA.units }),
    (err) => err instanceof TypeError && /not both/.test(err.message),
  );

  const same = createUtf16StringPoolReader(
    { offsets: poolA.offsets, codeUnits: poolA.units },
    { offsets: poolA.offsets, codeUnits: poolA.units },
  );
  assert.equal(same.materializeString(0), 'apple');
});

test('recheck: listAir1 section listing filters by type and reports absolute offsets for sliced containers', () => {
  const single = buildContainer([buildStringsSection(['a'], SEC_STRINGS, 0)]);
  assert.equal(listAir1StringPoolSections(single).length, 1);
  assert.equal(listAir1StringPoolSections(single, { sectionType: undefined }).length, 1);
  assert.equal(listAir1StringPoolSections(single, { sectionType: 0x1234 }).length, 0);

  const buffer = buildContainer([buildStringsSection(['zz'], SEC_STRINGS, 0)]);
  const backing = new Uint8Array(buffer.byteLength + 32);
  backing.set(new Uint8Array(buffer), 32);
  const sliced = backing.subarray(32);
  const listed = listAir1StringPoolSections(sliced);
  const reader = openAir1StringPoolReader(sliced);
  assert.equal(reader.materializeString(0), 'zz');
  assert.equal(listed[0].absoluteByteOffset, 32 + listed[0].byteOffset);
  assert.equal(reader.sectionInfo.absoluteByteOffset, listed[0].absoluteByteOffset);
});
