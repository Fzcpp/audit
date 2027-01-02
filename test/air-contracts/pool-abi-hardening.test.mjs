import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIR_DIR_ENTRY_BYTES,
  AIR_HEADER_BYTES,
  SECTION_KIND,
  AirFormatError,
  decodeAirDirectory,
  encodeDirEntry,
  validateSectionDirectory,
} from '../../src/air-contracts/abi.mjs';

function buildFile(entries, totalBytes) {
  const buf = new Uint8Array(totalBytes);
  buf.set([0x41, 0x49, 0x52, 0x32]);
  const dv = new DataView(buf.buffer);
  dv.setUint16(4, 2, true);
  dv.setUint32(12, AIR_HEADER_BYTES, true);
  dv.setUint32(8, entries.length, true);
  entries.forEach((e, i) => {
    const base = AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES;
    dv.setUint32(base, e.kind, true);
    dv.setUint32(base + 4, e.offset, true);
    dv.setUint32(base + 8, e.byteLength, true);
    dv.setUint32(base + 12, e.itemCount ?? 0, true);
    dv.setUint32(base + 16, e.aux ?? 0, true);
  });
  return buf;
}

test('pool-abi: offset+byteLength wrapping past uint32 is reported as overflow without a file length', () => {
  const v = validateSectionDirectory([
    { kind: SECTION_KIND.BLOB, offset: 0xfffffff8, byteLength: 0xffffffff, itemCount: 0 },
  ]);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /overflow/);

  const exact = validateSectionDirectory([
    { kind: SECTION_KIND.BLOB, offset: 0xffffff00, byteLength: 0x100, itemCount: 0 },
  ]);
  assert.equal(exact.ok, false);
  assert.match(exact.errors.join(' '), /overflow/);
});

test('pool-abi: decodeAirDirectory rejects a directory whose section range wraps past uint32', () => {
  const buf = buildFile([{ kind: SECTION_KIND.BLOB, offset: 0xfffffff8, byteLength: 0xffffffff }], 96);
  assert.throws(() => decodeAirDirectory(buf), /overflow/);
});

test('pool-abi: duplicate section kinds are rejected by validate and decode', () => {
  const v = validateSectionDirectory([
    { kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8, itemCount: 0 },
    { kind: SECTION_KIND.BLOB, offset: 72, byteLength: 8, itemCount: 0 },
  ], 128);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /duplicates/);

  const buf = buildFile([
    { kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8 },
    { kind: SECTION_KIND.BLOB, offset: 72, byteLength: 8 },
  ], 96);
  assert.throws(() => decodeAirDirectory(buf), /duplicates/);
});

test('pool-abi: distinct kinds still validate clean', () => {
  const v = validateSectionDirectory([
    { kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8, itemCount: 0 },
    { kind: SECTION_KIND.RESOURCES, offset: 72, byteLength: 8, itemCount: 0 },
  ], 128);
  assert.deepEqual(v, { ok: true, errors: [] });
});

test('pool-abi: overlap sweep reports every section contained in an earlier range', () => {
  const v = validateSectionDirectory([
    { kind: SECTION_KIND.BLOB, offset: 88, byteLength: 104, itemCount: 0 },
    { kind: SECTION_KIND.RESOURCES, offset: 96, byteLength: 8, itemCount: 0 },
    { kind: SECTION_KIND.META, offset: 112, byteLength: 8, itemCount: 0 },
  ], 256);
  assert.equal(v.ok, false);
  const joined = v.errors.join(' ');
  assert.match(joined, /sections\[0\] and sections\[1\] overlap/);
  assert.match(joined, /sections\[0\] and sections\[2\] overlap/);
});

test('pool-abi: adjacent (touching) ranges are not overlaps', () => {
  const v = validateSectionDirectory([
    { kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8, itemCount: 0 },
    { kind: SECTION_KIND.RESOURCES, offset: 72, byteLength: 8, itemCount: 0 },
  ], 128);
  assert.deepEqual(v, { ok: true, errors: [] });
});

test('pool-abi: validateSectionDirectory fails closed with AirFormatError on throwing getters', () => {
  const isReadableFormatError = (err) => err instanceof AirFormatError
    && err.code === 'AIR_FORMAT_ERROR'
    && /fields must be readable/.test(err.message)
    && err.cause?.message === 'boom';

  const evil = { kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8, itemCount: 0 };
  Object.defineProperty(evil, 'aux', { get() { throw new Error('boom'); } });
  assert.throws(() => validateSectionDirectory([evil], 128), isReadableFormatError);

  const evilReserved = { kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8, itemCount: 0 };
  Object.defineProperty(evilReserved, 'reserved', { get() { throw new Error('boom'); } });
  assert.throws(() => validateSectionDirectory([evilReserved], 128), isReadableFormatError);

  const ordinaryBad = validateSectionDirectory([{ kind: -1, offset: 64, byteLength: 8, itemCount: 0 }], 128);
  assert.equal(ordinaryBad.ok, false);
  assert.ok(ordinaryBad.errors.length > 0);
});

test('pool-abi: validateSectionDirectory fails closed with AirFormatError on hostile sections array', () => {
  const throwingLength = new Proxy([], {
    get(t, k) { if (k === 'length') throw new Error('boom'); return t[k]; },
  });
  assert.throws(
    () => validateSectionDirectory(throwingLength, 128),
    (err) => err instanceof AirFormatError
      && err.code === 'AIR_FORMAT_ERROR'
      && /sections length must be readable/.test(err.message)
      && err.cause?.message === 'boom',
  );

  const throwingIndex = new Proxy([{ kind: SECTION_KIND.BLOB, offset: 64, byteLength: 8, itemCount: 0 }], {
    get(t, k) { if (k === '0') throw new Error('boom'); return t[k]; },
  });
  assert.throws(
    () => validateSectionDirectory(throwingIndex, 128),
    (err) => err instanceof AirFormatError
      && err.code === 'AIR_FORMAT_ERROR'
      && /sections\[0\] must be readable/.test(err.message)
      && err.cause?.message === 'boom',
  );
});

test('pool-abi: encodeDirEntry wraps throwing getters as AirFormatError with cause', () => {
  const evil = { kind: SECTION_KIND.BLOB, offset: 88, byteLength: 8, itemCount: 0 };
  Object.defineProperty(evil, 'offset', { get() { throw new Error('boom'); } });
  assert.throws(
    () => encodeDirEntry(evil),
    (err) => err instanceof AirFormatError
      && err.code === 'AIR_FORMAT_ERROR'
      && /dir entry fields must be readable/.test(err.message)
      && err.cause?.message === 'boom',
  );
});

test('pool-abi: encodeDirEntry still defaults aux to 0 and writes reserved 0', () => {
  const e = encodeDirEntry({ kind: SECTION_KIND.BLOB, offset: 88, byteLength: 8, itemCount: 2 });
  const dv = new DataView(e.buffer);
  assert.equal(dv.getUint32(16, true), 0);
  assert.equal(dv.getUint32(20, true), 0);
});
