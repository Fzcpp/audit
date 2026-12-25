import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildLargeCorpus() {
  const fixed = [
    '',
    ' ',
    'ascii-only-key',
    'SEC_STRINGS',
    '汉字字符串',
    '中英文 mixed 123 测试',
    '🐑',
    '😀🎉🚀',
    '前缀🐑后缀𝄞结尾',
    '重复字符串',
    '重复字符串',
    'dup',
    'dup',
    '长串🐑abc'.repeat(3500),
    '\u0000内部空字符\u0000',
    '--custom-prop-变量',
    'line1\nline2\ttab',
  ];
  const pool = fixed.slice();
  const rand = makePrng(0x9731a1);
  const alphabet = 'abcXYZ012_-中文字体羊了个羊消除卡槽😀🐑🎉';
  while (pool.length < 5037) {
    const kind = pool.length % 11;
    if (kind === 0) pool.push('');
    else if (kind === 1) pool.push(`ascii_key_${pool.length}`);
    else if (kind === 2) pool.push('dup-shared-value');
    else {
      const len = Math.floor(rand() * 28) + (kind === 3 ? 100 : 1);
      let s = '';
      for (let i = 0; i < len; i += 1) {
        const cp = alphabet[Math.floor(rand() * alphabet.length)];
        s += cp;
      }
      pool.push(s);
    }
  }
  return pool;
}

const CORPUS = buildLargeCorpus();
const SAMPLE_INDICES = (() => {
  const set = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, CORPUS.length - 1]);
  const rand = makePrng(0x50097);
  while (set.size < 500) set.add(Math.floor(rand() * CORPUS.length));
  return Array.from(set);
})();

function assertReaderMatchesCorpus(reader, label) {
  assert.equal(reader.size, CORPUS.length, `${label} size`);
  assert.equal(reader.count, CORPUS.length, `${label} count`);
  assert.equal(SAMPLE_INDICES.length, 500);

  for (const idx of SAMPLE_INDICES) {
    const expected = CORPUS[idx];
    assert.equal(reader.lengthOf(idx), expected.length, `${label} lengthOf(${idx})`);
    assert.equal(reader.equalsString(idx, expected), true, `${label} equalsString(${idx})`);
    assert.equal(reader.equalsString(idx, `${expected}x`), false, `${label} equalsString prefix ${idx}`);
    if (expected.length > 0) {
      assert.equal(reader.equalsString(idx, expected.slice(0, -1)), false, `${label} equalsString suffix ${idx}`);
    }

    const isAscii = Array.from(expected).every((ch) => ch.charCodeAt(0) <= 0x7f);
    assert.equal(reader.equalsAscii(idx, expected), isAscii, `${label} equalsAscii(${idx})`);
    if (isAscii) {
      const mutated = expected === '' ? ' ' : `${expected.slice(0, -1)}${expected.endsWith('Z') ? 'Q' : 'Z'}`;
    assert.equal(reader.equalsAscii(idx, mutated), false, `${label} equalsAscii mismatch ${idx}`);
    }
    assert.equal(reader.materializeString(idx), expected, `${label} materializeString(${idx})`);
  }
}

test('createUtf16StringPoolReader reads AIR1 pool header + zero-copy offset/codeUnit views with exact UTF-16 semantics', () => {
  const poolBytes = encodeStringPool(CORPUS);
  const reader = createUtf16StringPoolReader(poolBytes);
  assert.equal(reader.layout, 'air1-pool');
  assert.equal(reader.codeUnits.length > 0, true);
  assert.equal(reader.offsets.length, CORPUS.length + 1);
  assertReaderMatchesCorpus(reader, 'direct pool');

  for (const specialIdx of [0, 6, 7, 8]) {
    const str = CORPUS[specialIdx];
    for (let c = 0; c < str.length; c += 1) {
      assert.equal(reader.codeUnitAt(specialIdx, c), str.charCodeAt(c), `codeUnitAt(${specialIdx}, ${c})`);
      assert.equal(reader.charCodeAt(specialIdx, c), str.charCodeAt(c), `charCodeAt(${specialIdx}, ${c})`);
    }
  }
  const emojiIdx = CORPUS.indexOf('😀🎉🚀');
  assert.equal(reader.codeUnitAt(emojiIdx, 0), 0xd83d);
  assert.equal(reader.codeUnitAt(emojiIdx, 1), 0xde00);
  assert.equal(reader.lengthOf(emojiIdx), '😀🎉🚀'.length);

  assert.throws(() => reader.codeUnitAt(1, -1), RangeError);
  assert.throws(() => reader.codeUnitAt(1, reader.lengthOf(1)), RangeError);
  assert.throws(() => reader.codeUnitAt(0, 0), RangeError, 'empty string has no code unit at 0');
  assert.throws(() => reader.lengthOf(-1), RangeError);
  assert.throws(() => reader.lengthOf(CORPUS.length), RangeError);
  assert.throws(() => reader.lengthOf(1.5), RangeError);
  assert.throws(() => reader.equalsString(0, 123), TypeError);
});

test('equalsAscii / equalsString / codeUnitAt handle non-ASCII and non-string inputs cleanly', () => {
  const pool = ['abc', '中文', 'a中c', ''];
  const reader = createUtf16StringPoolReader(encodeStringPool(pool), { cacheSize: 0 });
  assert.equal(reader.equalsAscii(0, 'abc'), true);
  assert.equal(reader.equalsAscii(0, 'abd'), false);
  assert.equal(reader.equalsAscii(0, 'ab'), false);
  assert.equal(reader.equalsAscii(0, 'abcd'), false);
  assert.equal(reader.equalsAscii(1, '中文'), false);
  assert.equal(reader.equalsAscii(2, 'a中c'), false);
  assert.equal(reader.equalsAscii(3, ''), true);
  assert.throws(() => reader.equalsAscii(0, null), TypeError);
  assert.throws(() => reader.equalsString(0, undefined), TypeError);
});

test('air1-pool-view resolves SEC_STRINGS from container directory with multiple sections and non-zero base offsets', () => {
  const stringsSec = buildStringsSection(CORPUS, SEC_STRINGS, 0);
  const dummyBefore = { sectionType: 0x0003, flags: 0, elementStride: 4, elementCount: 4, bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16) };
  const dummyAfter = { sectionType: 0x0004, flags: 0, elementStride: 2, elementCount: 3, bytes: Uint8Array.of(7, 0, 8, 0, 9, 0) };
  const containerBuffer = buildContainer([dummyBefore, stringsSec, dummyAfter]);

  const listed = listAir1StringPoolSections(containerBuffer);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sectionType, SEC_STRINGS);
  assert.equal(listed[0].elementStride, 0);
  assert.equal(listed[0].elementCount, CORPUS.length);

  const direct = openAir1StringPoolReader(containerBuffer);
  assertReaderMatchesCorpus(direct, 'air1 container ArrayBuffer');
  assert.equal(direct.sectionInfo.byteOffset, listed[0].byteOffset);
  assert.equal(direct.sectionInfo.byteLength, listed[0].byteLength);
  assert.equal(direct.sectionInfo.elementCount, CORPUS.length);

  const pooledBacking = new ArrayBuffer(containerBuffer.byteLength + 256);
  new Uint8Array(pooledBacking).fill(0x5a);
  const containerOffset = 68;
  new Uint8Array(pooledBacking, containerOffset, containerBuffer.byteLength).set(new Uint8Array(containerBuffer));

  const slicedReader = openAir1StringPoolReader(new Uint8Array(pooledBacking, containerOffset, containerBuffer.byteLength));
  assertReaderMatchesCorpus(slicedReader, 'air1 sliced Uint8Array at offset 68');
  assert.equal(slicedReader.sectionInfo.absoluteByteOffset, containerOffset + listed[0].byteOffset);

  const byIndex = openAir1StringPoolReader(containerBuffer, { sectionIndex: listed[0].index });
  assertReaderMatchesCorpus(byIndex, 'air1 by sectionIndex');

  const pool = decodeStringPool(containerBuffer, listed[0].byteOffset);
  for (const idx of SAMPLE_INDICES) {
    assert.equal(slicedReader.materializeString(idx), getString(pool, idx));
  }

  assert.throws(() => openAir1StringPoolReader(buildContainer([dummyBefore])), /no section with sectionType/);
  assert.throws(() => openAir1StringPoolReader(containerBuffer, { sectionIndex: 0 }), /sectionType/);
  assert.throws(() => openAir1StringPoolReader(containerBuffer, { sectionIndex: 99 }), RangeError);
  // SEC_STRINGS 混合池规范 stride=0；改成 stride=2 是解码层应拒绝的坏包，必须用显式放行开关构造（默认严格校验拦截）
  const badStride = buildContainer({ allowInconsistentStrideCount: true, sections: [{ ...stringsSec, elementStride: 2 }] });
  assert.throws(() => openAir1StringPoolReader(badStride), /elementStride must be 0/);

  const mismatchBuffer = containerBuffer.slice(0);
  const dvMismatch = new DataView(mismatchBuffer);
  const sectionCount = dvMismatch.getUint16(24, true);
  let stringsDirOffset = -1;
  for (let i = 0; i < sectionCount; i += 1) {
    const entryOffset = 28 + i * 20;
    if (dvMismatch.getUint16(entryOffset, true) === SEC_STRINGS) stringsDirOffset = entryOffset;
  }
  assert.ok(stringsDirOffset >= 0);
  const realElementCount = dvMismatch.getUint32(stringsDirOffset + 8, true);
  dvMismatch.setUint32(stringsDirOffset + 8, realElementCount + 3, true);
  assert.throws(
    () => openAir1StringPoolReader(mismatchBuffer),
    (err) => err instanceof Error
      && err.code !== 'WX_POOL_DISPOSED'
      && err.code === 'AIR1_STRING_POOL_COUNT_MISMATCH'
      && err.message.includes('elementCount')
      && err.message.includes('stringCount')
      && err.message.includes(String(realElementCount + 3))
      && err.message.includes(String(realElementCount)),
    'elementCount mismatch must report directory vs pool stringCount mismatch, never WX_POOL_DISPOSED',
  );

  const twoPools = buildContainer([
    buildStringsSection(['a'], SEC_STRINGS, 0),
    buildStringsSection(['b'], SEC_STRINGS, 0),
  ]);
  assert.throws(() => openAir1StringPoolReader(twoPools), /pass options.sectionIndex/);
});

test('odd byteOffset throws RangeError citing alignment; normal even non-zero offsets and pooled buffers never cross-talk', () => {
  const stringsA = ['alpha-A', '中文A🐑', '', 'same'];
  const stringsB = ['beta-B-different', 'B池😀', 'same', 'extra'];
  const bytesA = encodeStringPool(stringsA);
  const bytesB = encodeStringPool(stringsB);

  const backing = new ArrayBuffer(256 + bytesA.byteLength + 256 + bytesB.byteLength);
  new Uint8Array(backing).fill(0xcc);
  const offA = 16;
  const offB = 16 + ((bytesA.byteLength + 15) & ~7);
  new Uint8Array(backing, offA, bytesA.byteLength).set(bytesA);
  new Uint8Array(backing, offB, bytesB.byteLength).set(bytesB);

  const readerA = createUtf16StringPoolReader(new Uint8Array(backing, offA, bytesA.byteLength));
  const readerB = createUtf16StringPoolReader(backing, { byteOffset: offB, byteLength: bytesB.byteLength });
  assert.equal(readerA.size, stringsA.length);
  assert.equal(readerB.size, stringsB.length);
  for (let i = 0; i < stringsA.length; i += 1) {
    assert.equal(readerA.materializeString(i), stringsA[i]);
    assert.equal(readerA.equalsString(i, stringsA[i]), true);
  }
  for (let i = 0; i < stringsB.length; i += 1) {
    assert.equal(readerB.materializeString(i), stringsB[i]);
    assert.equal(readerB.equalsString(i, stringsB[i]), true);
  }

  for (const odd of [1, 3, offA + 1, offB - 1]) {
    assert.ok(odd % 2 === 1);
    assert.throws(
      () => createUtf16StringPoolReader(new Uint8Array(backing, odd, bytesA.byteLength)),
      (err) => err instanceof RangeError && /align|2-byte/i.test(err.message),
      `odd Uint8Array byteOffset ${odd} must throw RangeError`,
    );
    assert.throws(
      () => createUtf16StringPoolReader(backing, { byteOffset: odd, byteLength: bytesA.byteLength }),
      RangeError,
      `odd options.byteOffset ${odd} must throw RangeError`,
    );
  }

  assert.throws(() => createUtf16StringPoolReader(backing, { byteOffset: offA + bytesA.byteLength - 4, byteLength: 6 }), RangeError, 'truncated pool');
  assert.throws(() => createUtf16StringPoolReader(backing, { byteOffset: backing.byteLength - 4, byteLength: 2 }), RangeError, 'too small for 12B header');

  const misalignedPool = new Uint8Array(bytesA.byteLength + 4);
  misalignedPool.set(bytesA, 2);
  assert.throws(() => createUtf16StringPoolReader(misalignedPool.subarray(2)), RangeError, 'pool payload at unaligned base (2 mod 4) cannot create Uint32Array view');
});

test('explicit { offsets, codeUnits } directory format supports TypedArray views and byte ranges with alignment checks', () => {
  const pool = buildStringPool(['first', '', '🐑羊', 'last-ascii']);
  const reader = createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: pool.units });
  assert.equal(reader.size, 4);
  assert.equal(reader.materializeString(0), 'first');
  assert.equal(reader.materializeString(1), '');
  assert.equal(reader.equalsAscii(3, 'last-ascii'), true);
  assert.equal(reader.codeUnitAt(2, 0), '🐑'.charCodeAt(0));

  const wrapReader = createUtf16StringPoolReader(pool);
  assert.equal(wrapReader.materializeString(2), '🐑羊');

  const viaOptions = createUtf16StringPoolReader(null, { offsets: pool.offsets, codeUnits: pool.units, cacheSize: 0 });
  assert.equal(viaOptions.equalsString(2, '🐑羊'), true);

  const sharedBuf = new ArrayBuffer(1024);
  const offsetsView = new Uint32Array(sharedBuf, 16, pool.offsets.length);
  offsetsView.set(pool.offsets);
  const unitsView = new Uint16Array(sharedBuf, 16 + 64, pool.units.length);
  unitsView.set(pool.units);
  const subReader = createUtf16StringPoolReader({ offsets: offsetsView, codeUnits: unitsView }, { cacheSize: 0 });
  assert.equal(subReader.materializeString(0), 'first');

  unitsView[0] = 'Z'.charCodeAt(0);
  assert.equal(subReader.equalsAscii(0, 'Zirst'), true, 'zero-copy view reflects underlying pool mutations');

  assert.throws(
    () => createUtf16StringPoolReader({ offsets: { buffer: sharedBuf, byteOffset: 18 }, codeUnits: unitsView }),
    TypeError,
    'plain non-TypedArray objects are rejected clearly',
  );

  const rawByteRangeReader = createUtf16StringPoolReader(
    { offsets: new Uint8Array(sharedBuf, 16, pool.offsets.byteLength), codeUnits: new Uint8Array(sharedBuf, 16 + 64, pool.units.byteLength) },
    { cacheSize: 0 },
  );
  assert.equal(rawByteRangeReader.equalsString(3, 'last-ascii'), true);
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: new Uint8Array(sharedBuf, 14, pool.offsets.byteLength), codeUnits: new Uint8Array(sharedBuf, 16 + 64, pool.units.byteLength) }),
    RangeError,
    'offsets byte range at byteOffset 14 is not 4-byte aligned',
  );
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: pool.offsets, codeUnits: new Uint16Array([1]) }),
    RangeError,
    'offsets beyond codeUnits length rejected',
  );
  assert.throws(
    () => createUtf16StringPoolReader({ offsets: new Uint32Array([0, 5, 3]), codeUnits: new Uint16Array(10) }),
    RangeError,
    'non-monotonic offsets rejected',
  );
});

test('SharedArrayBuffer is rejected by default and opt-in with allowSharedArrayBuffer', () => {
  if (typeof SharedArrayBuffer === 'undefined') return;
  const normal = encodeStringPool(['sab-test']);
  const sab = new SharedArrayBuffer(normal.byteLength);
  new Uint8Array(sab).set(normal);
  assert.throws(() => createUtf16StringPoolReader(sab), RangeError);
  assert.throws(() => createUtf16StringPoolReader(new Uint8Array(sab)), RangeError);
  const reader = createUtf16StringPoolReader(sab, { allowSharedArrayBuffer: true });
  assert.equal(reader.equalsAscii(0, 'sab-test'), true);
});

test('materializeString LRU cache stays bounded at default 64 or configured capacity', () => {
  const strings = Array.from({ length: 500 }, (_, i) => `key-${i}-汉字🐑`);
  const reader = createUtf16StringPoolReader(encodeStringPool(strings));
  assert.equal(reader.cacheSize, 64);
  assert.equal(reader.cacheEntryCount, 0);
  for (let i = 0; i < 200; i += 1) {
    assert.equal(reader.materializeString(i), strings[i]);
    assert.ok(reader.cacheEntryCount <= 64, `cache size ${reader.cacheEntryCount} must stay <= 64`);
  }
  assert.equal(reader.cacheEntryCount, 64);
  assert.equal(reader.materializeString(0), strings[0], 'evicted entry recomputed identically');
  assert.equal(reader.cacheEntryCount, 64);
  reader.clearCache();
  assert.equal(reader.cacheEntryCount, 0);

  const small = createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: 16 });
  for (let i = 0; i < 200; i += 1) small.materializeString(i);
  assert.equal(small.cacheEntryCount, 16);

  const uncached = createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: 0 });
  for (let i = 0; i < 200; i += 1) assert.equal(uncached.materializeString(i), strings[i]);
  assert.equal(uncached.cacheEntryCount, 0);

  const ten = createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: 10 });
  for (let i = 0; i < 200; i += 1) ten.materializeString(i);
  assert.equal(ten.cacheEntryCount, 10);

  assert.throws(() => createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: -1 }), RangeError);
  assert.throws(() => createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: 2.5 }), RangeError);
});

test('fillUint16View copies UTF-16 code units directly into target Uint16Array at offset', () => {
  const strings = ['你好🐑世界', '', 'abc'];
  const reader = createUtf16StringPoolReader(encodeStringPool(strings));
  const target = new Uint16Array(64).fill(0xbeef);
  const written = reader.fillUint16View(0, target, 5);
  assert.equal(written, strings[0].length);
  for (let i = 0; i < strings[0].length; i += 1) {
    assert.equal(target[5 + i], strings[0].charCodeAt(i));
  }
  assert.equal(target[4], 0xbeef);
  assert.equal(target[5 + written], 0xbeef);

  assert.equal(reader.fillUint16View(1, target, 0), 0);
  assert.equal(reader.fillUint16View(2, target), 3);
  assert.equal(target[0], 'a'.charCodeAt(0));
  assert.equal(target[1], 'b'.charCodeAt(0));
  assert.equal(target[2], 'c'.charCodeAt(0));

  assert.throws(() => reader.fillUint16View(0, new Uint16Array(2)), RangeError);
  assert.throws(() => reader.fillUint16View(0, target, -1), RangeError);
  assert.throws(() => reader.fillUint16View(0, target, target.length), RangeError);
  assert.throws(() => reader.fillUint16View(0, new Uint32Array(64)), TypeError);
});

function detachBuffer(buffer) {
  if (typeof structuredClone === 'function') {
    structuredClone(buffer, { transfer: [buffer] });
    return;
  }
  if (typeof buffer.transfer === 'function') {
    buffer.transfer();
    return;
  }
  throw new Error('Runtime does not support ArrayBuffer detachment');
}

test('lifecycle guard detects dispose() and detached ArrayBuffer and refuses silent zero reads', () => {
  const strings = ['first', 'second-中文', '🐑🎉'];
  const buffer = encodeStringPool(strings).buffer;
  const view = new Uint8Array(buffer);
  const reader = createUtf16StringPoolReader(view);

  assert.equal(reader.isViewIntact(), true);
  assert.equal(reader.assertIntact(), true);
  assert.equal(reader.equalsAscii(0, 'first'), true);

  detachBuffer(buffer);
  assert.equal(buffer.byteLength, 0);
  assert.equal(reader.isViewIntact(), false);
  const makeOps = (r) => [
    () => r.lengthOf(0),
    () => r.codeUnitAt(0, 0),
    () => r.equalsAscii(0, 'first'),
    () => r.equalsString(0, 'first'),
    () => r.materializeString(0),
    () => r.fillUint16View(0, new Uint16Array(16)),
    () => r.codeUnits,
  ];
  for (const op of makeOps(reader)) {
    assert.throws(op, (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED' && /re-mount/i.test(err.message));
  }
  assert.throws(() => reader.assertIntact(), /re-mount/);

  const reader2 = createUtf16StringPoolReader(encodeStringPool(strings));
  reader2.dispose();
  assert.equal(reader2.isViewIntact(), false);
  assert.equal(reader2.cacheEntryCount, 0);
  for (const op of makeOps(reader2)) {
    assert.throws(op, (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DISPOSED');
  }

  const dirPool = buildStringPool(['abc', 'def']);
  const dirReader = createUtf16StringPoolReader({ offsets: dirPool.offsets, codeUnits: dirPool.units });
  assert.equal(dirReader.isViewIntact(), true);
  detachBuffer(dirPool.units.buffer);
  assert.equal(dirReader.isViewIntact(), false);
  assert.throws(() => dirReader.materializeString(0), (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED');

  const target = new Uint16Array(16);
  const r3 = createUtf16StringPoolReader(encodeStringPool(strings));
  detachBuffer(target.buffer);
  assert.throws(() => r3.fillUint16View(0, target), (err) => err instanceof WxPoolViewError && err.code === 'WX_POOL_DETACHED');
});

test('rejects corrupt pool headers, non-zero reserved field, non-monotonic offsets, and non-zero trailing garbage', () => {
  const pool = buildStringPool(['abc', 'def']);
  const encoded = encodeStringPool(pool);

  const badReserved = encoded.slice();
  new DataView(badReserved.buffer).setUint32(8, 1, true);
  assert.throws(() => createUtf16StringPoolReader(badReserved), /reserved/);

  const badOffsets = encoded.slice();
  new DataView(badOffsets.buffer).setUint32(16, 99, true);
  assert.throws(() => createUtf16StringPoolReader(badOffsets), /corrupt offsets/);

  const paddedZero = new Uint8Array(encoded.byteLength + 2);
  paddedZero.set(encoded);
  assert.equal(createUtf16StringPoolReader(paddedZero).equalsAscii(0, 'abc'), true, '0..3 trailing zero pad tolerated');

  const badTail = new Uint8Array(encoded.byteLength + 2);
  badTail.set(encoded);
  badTail[badTail.length - 1] = 9;
  assert.throws(() => createUtf16StringPoolReader(badTail), /trailing bytes/);
});

test('runtime pool readers work in simulated wx JSVM with global text codecs removed', async () => {
  const ENCODER_KEY = 'Text' + 'Encoder';
  const DECODER_KEY = 'Text' + 'Decoder';
  const savedEncoder = globalThis[ENCODER_KEY];
  const savedDecoder = globalThis[DECODER_KEY];
  try {
    globalThis[ENCODER_KEY] = undefined;
    globalThis[DECODER_KEY] = undefined;
    const suffix = `?wx-sim=${Date.now()}`;
    const poolMod = await import(`${pathToFileURL(path.join(AUDIT_DIR, 'src/ir-wx/utf16-pool.mjs')).href}${suffix}`);
    const airMod = await import(`${pathToFileURL(path.join(AUDIT_DIR, 'src/ir-wx/air1-pool-view.mjs')).href}${suffix}`);

    const containerBytes = buildContainer([
      buildStringsSection(['无编解码器', '🐑 emoji', 'ascii-key', ''], SEC_STRINGS, 0),
    ]);
    const dv = new DataView(containerBytes);
    const poolByteOffset = dv.getUint32(28 + 12, true);
    const poolByteLength = dv.getUint32(28 + 16, true);
    const r1 = poolMod.createUtf16StringPoolReader(new Uint8Array(containerBytes, poolByteOffset, poolByteLength));
    assert.equal(r1.equalsString(0, '无编解码器'), true);
    assert.equal(r1.equalsAscii(2, 'ascii-key'), true);
    assert.equal(r1.materializeString(1), '🐑 emoji');
    assert.equal(r1.codeUnitAt(1, 0), '🐑'.charCodeAt(0));
    assert.equal(r1.codeUnitAt(1, 3), 'e'.charCodeAt(0));

    const r2 = airMod.openAir1StringPoolReader(containerBytes);
    assert.equal(r2.equalsString(0, '无编解码器'), true);
    assert.equal(r2.materializeString(1), '🐑 emoji');
  } finally {
    globalThis[ENCODER_KEY] = savedEncoder;
    globalThis[DECODER_KEY] = savedDecoder;
  }
});

test('entire recursive relative-import closure of src/ir-wx is pure LF, browser/wx-safe, with zero forbidden references', () => {
  const rootDir = path.join(AUDIT_DIR, 'src', 'ir-wx');
  const seedFiles = readdirSync(rootDir).filter((n) => n.endsWith('.mjs')).map((n) => path.join(rootDir, n)).sort();
  assert.ok(seedFiles.length >= 2, 'expected src/ir-wx modules');

  const visited = new Set();
  const stack = seedFiles.slice();
  const importRe = /(?:\bimport\s+(?:[^'"]+\s+from\s+)?|\bexport\s+[^'"]+\s+from\s+)['"]([^'"]+)['"]/g;

  while (stack.length > 0) {
    const file = stack.pop();
    if (visited.has(file)) continue;
    visited.add(file);

    const raw = readFileSync(file, 'utf8');
    const rel = path.relative(AUDIT_DIR, file);
    assert.equal(raw.includes('\r'), false, `${rel} must use pure LF line endings`);
    assert.equal(raw.includes('Text' + 'Encoder'), false, `${rel} must not reference native UTF-8 encoder`);
    assert.equal(raw.includes('Text' + 'Decoder'), false, `${rel} must not reference native UTF-8 decoder`);
    assert.equal(raw.includes('ev' + 'al('), false, `${rel} must not contain dynamic eval call token`);
    assert.equal(raw.includes('new ' + 'Function'), false, `${rel} must not contain Function constructor token`);
    assert.doesNotMatch(raw, /(?:from\s*|import\s*\(\s*)['"]node:/, `${rel} must not import node:*`);
    assert.doesNotMatch(raw, /(?:from\s*)['"](?:fs|path|os|crypto|child_process|vm|util|buffer|stream|url|http|zlib)['"]/, `${rel} must not import bare Node builtins`);
    assert.equal(/\bprocess\b/.test(raw), false, `${rel} must not reference process global`);

    let m;
    while ((m = importRe.exec(raw)) !== null) {
      const spec = m[1];
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${rel}: non-relative import '${spec}' is not allowed in wx runtime pool closure`);
      const resolved = path.resolve(path.dirname(file), spec);
      assert.ok(resolved.startsWith(path.join(AUDIT_DIR, 'src')), `closure import ${spec} must stay inside audit/src`);
      stack.push(resolved);
    }
  }

  assert.ok(visited.size >= 4, `expected src/ir-wx plus container/format closure (got ${visited.size})`);
  assert.ok(Array.from(visited).some((f) => f.endsWith(path.join('src', 'ir', 'container.mjs'))));
});

test('wx static checker reports zero violations on src/ir-wx', async () => {
  const { checkWxSources } = await import('../../tools/wx-ir-audit/check-wx-sources.mjs');
  const report = checkWxSources({ inputs: [path.join(AUDIT_DIR, 'src', 'ir-wx')], cwd: AUDIT_DIR });
  assert.equal(report.pass, true);
  assert.equal(report.errorCount, 0);
  assert.equal(report.violations.length, 0);
  assert.ok(report.filesScanned >= 2);
});
