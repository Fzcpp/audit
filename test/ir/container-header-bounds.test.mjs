import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTORY_ENTRY_SIZE,
  DIRECTORY_OFFSETS,
  FIXED_HEADER_SIZE,
  FORMAT_VERSION,
  HEADER_OFFSETS,
  MAGIC,
  MAGIC_BYTES,
  buildContainer,
  openContainer,
} from '../../src/ir/container.mjs';

function patternBytes(length, seed = 11) {
  return Uint8Array.from({ length }, (_, i) => (i * 37 + seed) & 0xff);
}

function cloneBuffer(buffer) {
  return buffer.slice(0);
}

function headerMutant(buffer, mutate) {
  const copy = cloneBuffer(buffer);
  const dv = new DataView(copy);
  const bytes = new Uint8Array(copy);
  mutate(dv, bytes);
  return copy;
}

function dirOffset(index, field) {
  return FIXED_HEADER_SIZE + index * DIRECTORY_ENTRY_SIZE + DIRECTORY_OFFSETS[field];
}

test('sections of 0, 1 and 10240 bytes round-trip with exact per-section bytes and distinct contents', () => {
  const empty = new Uint8Array(0);
  const one = Uint8Array.of(0xab);
  // 10 KiB = 10240 bytes; the pattern deliberately contains zero bytes so a
  // silently zero-padded or wrong-slice read cannot pass by accident.
  const big = patternBytes(10240, 7);
  const tail = patternBytes(5, 99);

  assert.equal(big[0], 7);
  assert.ok(big.includes(0), 'fixture must contain zero bytes to catch zero-padding reads');

  const buffer = buildContainer([
    { sectionType: 101, elementStride: 0, bytes: empty },
    { sectionType: 102, elementStride: 1, bytes: one },
    { sectionType: 103, elementStride: 0, bytes: big },
    { sectionType: 104, elementStride: 1, bytes: tail },
  ]);
  const c = openContainer(buffer);

  assert.equal(c.sectionCount, 4);
  assert.deepEqual(c.sections.map((s) => s.byteLength), [0, 1, 10240, 5]);
  for (const section of c.sections) {
    assert.equal(section.byteOffset % 4, 0, `section[${section.index}] byteOffset must stay 4-byte aligned`);
    assert.ok(section.byteOffset >= c.headerSize);
  }

  assert.deepEqual(Array.from(c.viewU8(0)), []);
  assert.deepEqual(Array.from(c.viewU8(1)), [0xab]);
  assert.deepEqual(Array.from(c.viewU8(2)), Array.from(big));
  assert.deepEqual(Array.from(c.viewU8(3)), Array.from(tail));

  // Typed views over the same on-disk bytes see the identical payload, and
  // the 10 KiB section is not truncated or shifted by the preceding 1-byte section.
  assert.equal(c.viewU8(2).byteLength, 10240);
  assert.equal(c.viewU16(2).length, 5120);
  assert.equal(c.viewU32(2).length, 2560);
  assert.deepEqual(
    Array.from(c.viewU8(2).subarray(10235)),
    Array.from(big.subarray(10235)),
  );
  assert.equal(c.viewU8(3)[0], tail[0], 'section after the 10 KiB section must start at its own bytes');
});

test('fixed header and directory entries are written little-endian at the documented offsets', () => {
  const payload = patternBytes(16, 3);
  const buffer = buildContainer({
    formatVersion: 1,
    flags: 0x80000001,
    schemaHash: 0x11223344,
    engineHash: 0xaabbccdd,
    fontProfileHash: 0x01020304,
    sections: [
      { sectionType: 0x1234, flags: 0x5678, elementStride: 8, elementCount: 2, bytes: payload },
    ],
  });
  const bytes = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  const raw = (offset, length) => Array.from(bytes.subarray(offset, offset + length));

  assert.equal(MAGIC, 'AIR1');
  assert.deepEqual(Array.from(MAGIC_BYTES), [0x41, 0x49, 0x52, 0x31]);
  assert.deepEqual(raw(HEADER_OFFSETS.magic, 4), [0x41, 0x49, 0x52, 0x31]);
  // Little-endian: least-significant byte first. Big-endian bytes would be the reverse.
  assert.deepEqual(raw(HEADER_OFFSETS.formatVersion, 2), [0x01, 0x00]);
  assert.deepEqual(raw(HEADER_OFFSETS.headerSize, 2), [0x30, 0x00], 'headerSize 48 as u16le');
  assert.deepEqual(raw(HEADER_OFFSETS.flags, 4), [0x01, 0x00, 0x00, 0x80]);
  assert.deepEqual(raw(HEADER_OFFSETS.schemaHash, 4), [0x44, 0x33, 0x22, 0x11]);
  assert.deepEqual(raw(HEADER_OFFSETS.engineHash, 4), [0xdd, 0xcc, 0xbb, 0xaa]);
  assert.deepEqual(raw(HEADER_OFFSETS.fontProfileHash, 4), [0x04, 0x03, 0x02, 0x01]);
  assert.deepEqual(raw(HEADER_OFFSETS.sectionCount, 2), [0x01, 0x00]);
  assert.deepEqual(raw(HEADER_OFFSETS.reserved, 2), [0x00, 0x00]);

  assert.equal(dv.getUint16(HEADER_OFFSETS.formatVersion, true), FORMAT_VERSION);
  assert.equal(dv.getUint16(HEADER_OFFSETS.headerSize, true), FIXED_HEADER_SIZE + DIRECTORY_ENTRY_SIZE);
  assert.equal(dv.getUint32(HEADER_OFFSETS.flags, true), 0x80000001);
  assert.equal(dv.getUint32(HEADER_OFFSETS.schemaHash, true), 0x11223344);
  assert.equal(dv.getUint32(HEADER_OFFSETS.engineHash, true), 0xaabbccdd);
  assert.equal(dv.getUint32(HEADER_OFFSETS.fontProfileHash, true), 0x01020304);
  assert.equal(dv.getUint16(HEADER_OFFSETS.sectionCount, true), 1);
  assert.equal(dv.getUint16(HEADER_OFFSETS.reserved, true), 0);
  // The same values read big-endian are different numbers, so a byte-order
  // regression (writer or reader) cannot hide behind symmetric fixtures.
  assert.equal(dv.getUint16(HEADER_OFFSETS.formatVersion, false), 0x0100);
  assert.notEqual(dv.getUint32(HEADER_OFFSETS.schemaHash, false), 0x11223344);

  const dir = FIXED_HEADER_SIZE;
  assert.deepEqual(raw(dir + DIRECTORY_OFFSETS.sectionType, 2), [0x34, 0x12]);
  assert.deepEqual(raw(dir + DIRECTORY_OFFSETS.flags, 2), [0x78, 0x56]);
  assert.deepEqual(raw(dir + DIRECTORY_OFFSETS.elementStride, 4), [0x08, 0x00, 0x00, 0x00]);
  assert.deepEqual(raw(dir + DIRECTORY_OFFSETS.elementCount, 4), [0x02, 0x00, 0x00, 0x00]);
  assert.deepEqual(raw(dir + DIRECTORY_OFFSETS.byteOffset, 4), [0x30, 0x00, 0x00, 0x00]);
  assert.deepEqual(raw(dir + DIRECTORY_OFFSETS.byteLength, 4), [0x10, 0x00, 0x00, 0x00]);

  const c = openContainer(buffer);
  assert.equal(c.formatVersion, 1);
  assert.equal(c.headerSize, 48);
  assert.equal(c.flags, 0x80000001);
  assert.equal(c.schemaHash, 0x11223344);
  assert.equal(c.engineHash, 0xaabbccdd);
  assert.equal(c.fontProfileHash, 0x01020304);
  assert.equal(c.section(0).sectionType, 0x1234);
  assert.equal(c.section(0).flags, 0x5678);
  assert.equal(c.section(0).elementStride, 8);
  assert.equal(c.section(0).elementCount, 2);
  assert.equal(c.section(0).byteOffset, 48);
  assert.equal(c.section(0).byteLength, 16);
  assert.deepEqual(Array.from(c.viewU8(0)), Array.from(payload));
});

test('a big-endian encoded header is rejected instead of being misread as little-endian', () => {
  const good = buildContainer([
    { sectionType: 1, elementStride: 4, bytes: Uint8Array.of(1, 2, 3, 4) },
  ]);

  // Re-encode every multi-byte header field big-endian while keeping the
  // ASCII magic. Version 1 big-endian reads as 256 little-endian.
  const be = headerMutant(good, (dv, bytes) => {
    const swap16 = (offset) => {
      const t = bytes[offset];
      bytes[offset] = bytes[offset + 1];
      bytes[offset + 1] = t;
    };
    const swap32 = (offset) => {
      const a = bytes[offset];
      const b = bytes[offset + 3];
      bytes[offset] = b;
      bytes[offset + 3] = a;
      const mid = bytes[offset + 1];
      bytes[offset + 1] = bytes[offset + 2];
      bytes[offset + 2] = mid;
    };
    swap16(HEADER_OFFSETS.formatVersion);
    swap16(HEADER_OFFSETS.headerSize);
    swap32(HEADER_OFFSETS.flags);
    swap32(HEADER_OFFSETS.schemaHash);
    swap32(HEADER_OFFSETS.engineHash);
    swap32(HEADER_OFFSETS.fontProfileHash);
    swap16(HEADER_OFFSETS.sectionCount);
    swap16(HEADER_OFFSETS.reserved);
    void dv;
  });

  assert.throws(() => openContainer(be), /formatVersion/i);
});

test('declared sectionCount larger than headerSize or the file is rejected', () => {
  const good = buildContainer([
    { sectionType: 1, elementStride: 4, bytes: Uint8Array.of(1, 2, 3, 4) },
    { sectionType: 2, elementStride: 1, bytes: Uint8Array.of(5, 6, 7, 8, 9) },
  ]);
  const opened = openContainer(good);
  assert.equal(opened.headerSize, 68);

  // Count inflated, headerSize untouched: the directory no longer fits the header.
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => dv.setUint16(HEADER_OFFSETS.sectionCount, 50, true))),
    /directory exceeds headerSize/i,
  );
  // Count inflated and headerSize inflated to match, but the file is still
  // only as long as the original header: headerSize exceeds the buffer.
  const grownTruncated = headerMutant(good, (dv) => {
    dv.setUint16(HEADER_OFFSETS.sectionCount, 3, true);
    dv.setUint16(HEADER_OFFSETS.headerSize, 88, true);
  }).slice(0, opened.headerSize);
  assert.throws(() => openContainer(grownTruncated), /headerSize .* exceeds byteLength/i);

  // Shrunken headerSize that cannot hold the declared directory.
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => dv.setUint16(HEADER_OFFSETS.headerSize, 64, true))),
    /directory exceeds headerSize/i,
  );

  // A consistent empty container (0 sections, 28-byte header) still opens.
  const emptyContainer = buildContainer([]);
  assert.equal(emptyContainer.byteLength, FIXED_HEADER_SIZE);
  assert.equal(openContainer(emptyContainer).sectionCount, 0);
});

test('section byteOffset + byteLength beyond the buffer is rejected at open', () => {
  const good = buildContainer([
    { sectionType: 1, elementStride: 4, bytes: Uint8Array.of(1, 2, 3, 4) },
    { sectionType: 2, elementStride: 1, bytes: Uint8Array.of(5, 6, 7, 8, 9) },
  ]);
  const total = good.byteLength;
  const last = openContainer(good).section(1);

  // Exact fit to end-of-buffer is valid and reads the exact bytes.
  const exactFit = headerMutant(good, (dv) => {
    dv.setUint32(dirOffset(1, 'byteLength'), total - last.byteOffset, true);
    dv.setUint32(dirOffset(1, 'elementCount'), total - last.byteOffset, true);
  });
  const exactOpened = openContainer(exactFit);
  assert.equal(exactOpened.viewU8(1).byteLength, total - last.byteOffset);

  // One aligned step past the exact fit.
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => {
      dv.setUint32(dirOffset(1, 'byteLength'), total - last.byteOffset + 4, true);
    })),
    /exceeds byteLength/i,
  );
  // Offset moved to end-of-buffer with a nonzero length.
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => {
      dv.setUint32(dirOffset(0, 'byteOffset'), total, true);
      dv.setUint32(dirOffset(0, 'byteLength'), 4, true);
    })),
    /exceeds byteLength/i,
  );
  // Huge offset/length pair: the range check must not wrap back into bounds.
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => {
      dv.setUint32(dirOffset(0, 'byteOffset'), 0xfffffffc, true);
      dv.setUint32(dirOffset(0, 'byteLength'), 0xfffffffc, true);
    })),
    /exceeds byteLength/i,
  );
  // Offset inside the header/directory is overlap, never a readable slice.
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => dv.setUint32(dirOffset(0, 'byteOffset'), 48, true))),
    /overlaps header\/directory/i,
  );
  // A zero-length section exactly at end-of-buffer is the one empty-range
  // boundary that remains openable and yields an empty view.
  const emptyAtEof = headerMutant(good, (dv) => {
    dv.setUint32(dirOffset(0, 'byteOffset'), total, true);
    dv.setUint32(dirOffset(0, 'byteLength'), 0, true);
    dv.setUint32(dirOffset(0, 'elementStride'), 0, true);
    dv.setUint32(dirOffset(0, 'elementCount'), 0, true);
  });
  assert.equal(openContainer(emptyAtEof).viewU8(0).byteLength, 0);
});

test('truncated buffers are rejected; only trailing alignment padding may be missing', () => {
  const first = patternBytes(4, 21);
  const second = patternBytes(5, 33);
  const good = buildContainer([
    { sectionType: 1, elementStride: 4, bytes: first },
    { sectionType: 2, elementStride: 1, bytes: second },
  ]);
  const opened = openContainer(good);
  const headerSize = opened.headerSize;
  const secondEnd = opened.section(1).byteOffset + opened.section(1).byteLength;

  assert.equal(secondEnd <= good.byteLength, true);
  assert.equal(opened.viewU8(1).byteLength, 5);

  // Shorter than the fixed header, header+directory only, and mid-section
  // cuts must all throw instead of returning shortened or zero-padded slices.
  assert.throws(() => openContainer(good.slice(0, FIXED_HEADER_SIZE - 1)), /too small/i);
  assert.throws(() => openContainer(good.slice(0, FIXED_HEADER_SIZE)), /headerSize .* exceeds byteLength/i);
  assert.throws(() => openContainer(good.slice(0, headerSize)), /exceeds byteLength/i);
  assert.throws(() => openContainer(good.slice(0, secondEnd - 1)), /exceeds byteLength/i);

  // Dropping only zero alignment padding after the final section keeps every
  // declared section byte intact, and those bytes still match exactly.
  const withoutPad = good.slice(0, secondEnd);
  const reopened = openContainer(withoutPad);
  assert.deepEqual(Array.from(reopened.viewU8(0)), Array.from(first));
  assert.deepEqual(Array.from(reopened.viewU8(1)), Array.from(second));
});

test('nonzero header reserved field is rejected at openContainer', () => {
  const good = buildContainer([
    { sectionType: 1, elementStride: 1, bytes: Uint8Array.of(1, 2, 3, 4) },
  ]);

  assert.equal(openContainer(good).sectionCount, 1);
  for (const value of [1, 0xbeef]) {
    assert.throws(
      () => openContainer(headerMutant(good, (dv) => dv.setUint16(HEADER_OFFSETS.reserved, value, true))),
      /reserved header field at offset 26 must be 0/i,
    );
  }
});

test('directory elementStride * elementCount mismatch is rejected at open when stride is nonzero', () => {
  const payload = patternBytes(16, 5);
  const good = buildContainer([
    { sectionType: 9, elementStride: 4, elementCount: 4, bytes: payload },
    { sectionType: 10, elementStride: 0, elementCount: 3, bytes: Uint8Array.of(1, 2, 3) },
  ]);
  const opened = openContainer(good);
  assert.equal(opened.section(0).elementStride * opened.section(0).elementCount, 16);
  // stride 0 is the free-form pool marker: byteLength carries the extent and
  // elementCount is metadata, so the product rule must not apply to it.
  assert.equal(opened.section(1).elementStride, 0);

  assert.throws(
    () => openContainer(headerMutant(good, (dv) => dv.setUint32(dirOffset(0, 'elementStride'), 6, true))),
    /does not match byteLength 16/i,
  );
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => dv.setUint32(dirOffset(0, 'elementCount'), 3, true))),
    /does not match byteLength 16/i,
  );
  assert.throws(
    () => openContainer(headerMutant(good, (dv) => {
      dv.setUint32(dirOffset(0, 'elementStride'), 4, true);
      dv.setUint32(dirOffset(0, 'elementCount'), 0, true);
    })),
    /does not match byteLength 16/i,
  );

  // A consistent stride/count edit (stride 8 x count 2 = 16) still opens and
  // the payload bytes are unchanged.
  const consistent = headerMutant(good, (dv) => {
    dv.setUint32(dirOffset(0, 'elementStride'), 8, true);
    dv.setUint32(dirOffset(0, 'elementCount'), 2, true);
  });
  assert.deepEqual(Array.from(openContainer(consistent).viewU8(0)), Array.from(payload));

  // Opt-in parity with buildContainer: an explicit allowInconsistentStrideCount
  // opens the very same mutated directory (deeper layers own that rejection,
  // and this must stay non-default so plain openContainer keeps failing closed).
  const relaxed = headerMutant(good, (dv) => dv.setUint32(dirOffset(0, 'elementStride'), 6, true));
  const relaxedOpened = openContainer(relaxed, { allowInconsistentStrideCount: true });
  assert.equal(relaxedOpened.section(0).elementStride, 6);
  assert.equal(relaxedOpened.section(0).elementCount, 4);
  assert.deepEqual(Array.from(relaxedOpened.viewU8(0)), Array.from(payload));
  assert.throws(() => openContainer(relaxed, { allowInconsistentStrideCount: false }), /does not match byteLength 16/i);

  // P2-1 (M1383): the open-side guard must not pre-empt deeper fixed-stride
  // layers. Those layers own the *expected* stride for their section type
  // (SEC_STRINGS must be 0, LK2 dir/slots must be 16, template layouts must
  // match SECTION_LAYOUTS); a generic container cannot know them, so each
  // such layer must be able to open with validateStrideCount:false and then
  // surface its own rejection. The guard is generic-only: it checks
  // elementCount * elementStride == byteLength for the *declared* stride,
  // never against a type-specific expected stride. validateStrideCount is
  // a strict-false opt-out exactly like the build-side precedent, and the
  // default stays fail-closed.
  const relaxed2 = openContainer(relaxed, { validateStrideCount: false });
  assert.equal(relaxed2.section(0).elementStride, 6);
  assert.deepEqual(Array.from(relaxed2.viewU8(0)), Array.from(payload));
  assert.throws(() => openContainer(relaxed, { validateStrideCount: true }), /does not match byteLength 16/i);
  assert.throws(() => openContainer(relaxed, { validateStrideCount: 0 }), /does not match byteLength 16/i);
  assert.throws(() => openContainer(relaxed, { validateStrideCount: null }), /does not match byteLength 16/i);

  // SPEC §8.7.3 layering (P2-1 fix): sections whose own deeper layer owns an
  // exact expected stride must NOT be pre-empted by this generic guard --
  // SEC_STRINGS (0x0002, stride must be 0) and the LK2 sections
  // 0x0011..0x0013 (strides 1/16/16 in lk2-sections) fall through by default
  // so their owners surface "elementStride must be 0" / "stride ... != 16" /
  // "byteLength 12 != elementCount * 16". The range check above still runs
  // first, so a deferred section can never read past the buffer. Every other
  // section type stays fail-closed here.
  const poolBad = buildContainer({
    allowInconsistentStrideCount: true,
    sections: [{ sectionType: 2, elementStride: 2, elementCount: 1, bytes: patternBytes(22, 3) }],
  });
  assert.equal(openContainer(poolBad).section(0).elementStride, 2, 'SEC_STRINGS stride!=0 defers to the pool owner by default');
  assert.equal(openContainer(poolBad, { validateStrideCount: false }).section(0).elementStride, 2);
  const lk2Bad = buildContainer({
    allowInconsistentStrideCount: true,
    sections: [{ sectionType: 0x0012, elementStride: 32, elementCount: 1, bytes: patternBytes(16, 4) }],
  });
  assert.equal(openContainer(lk2Bad).section(0).elementStride, 32, 'LK2_FRAME_DIR stride!=16 defers to decodeLk2Sections by default');
  assert.equal(openContainer(lk2Bad, { validateStrideCount: false }).section(0).elementStride, 32);
  const lk2Short = buildContainer({
    allowInconsistentStrideCount: true,
    sections: [{ sectionType: 0x0012, elementStride: 16, elementCount: 1, bytes: patternBytes(12, 5) }],
  });
  assert.equal(openContainer(lk2Short).section(0).byteLength, 12, 'truncated LK2_FRAME_DIR defers to decodeLk2Sections by default');
  assert.equal(openContainer(lk2Short, { validateStrideCount: false }).section(0).byteLength, 12);
  // The deferral is type-scoped: the identical stride/count shapes under an
  // unowned sectionType still reject by default (generic fail-closed), and
  // a consistent SEC_STRINGS-shaped section obviously still opens.
  const unownedBad = buildContainer({
    allowInconsistentStrideCount: true,
    sections: [{ sectionType: 0x7fff, elementStride: 16, elementCount: 1, bytes: patternBytes(12, 5) }],
  });
  assert.throws(() => openContainer(unownedBad), /does not match byteLength 12/i);
  assert.equal(openContainer(unownedBad, { validateStrideCount: false }).section(0).byteLength, 12);
});

test('section counts at the headerSize u16 ceiling build and open; beyond it they are rejected', () => {
  // headerSize = 28 + count * 20 must fit in u16 and stay 4-byte aligned:
  // 3275 sections -> 65528 (fits), 3276 sections -> 65548 (overflows u16).
  const atCeiling = buildContainer(
    Array.from({ length: 3275 }, () => ({ sectionType: 1, elementStride: 0, bytes: new Uint8Array(0) })),
  );
  const opened = openContainer(atCeiling);
  assert.equal(opened.sectionCount, 3275);
  assert.equal(opened.headerSize, 65528);
  assert.equal(opened.headerSize, FIXED_HEADER_SIZE + 3275 * DIRECTORY_ENTRY_SIZE);

  assert.throws(
    () => buildContainer(Array.from({ length: 3276 }, () => ({ sectionType: 1, elementStride: 0, bytes: new Uint8Array(0) }))),
    /headerSize: expected u16/i,
  );
  assert.throws(
    () => buildContainer(Array.from({ length: 65536 }, () => ({ sectionType: 1, elementStride: 0, bytes: new Uint8Array(0) }))),
    /sectionCount: expected u16/i,
  );
});
