// M351: AIR1 container reader parity pin.
// One canonical AIR1 container parser (28B fixed header + 20B directory
// entries, little endian) lives in src/platform/wx/wx-entry.mjs
// (openAir1Container, import-free runtime module). tools/wx-build/air1-container.mjs
// imports it and wraps it as IrContainer (openContainer) instead of keeping a
// second header/directory parser. This test pins:
// (a) header/entry/offset metadata equality between both public surfaces;
// (b) byte-source shape parity (Uint8Array / ArrayBuffer / view / DataView);
// (c) accept/reject parity on canonical malformed-container edge cases;
// (d) SEC_STRINGS pool byte layout and offset decode parity through
//     wx-entry readAir1Package vs tools buildStringPool/encodeStringPool;
// (e) the consolidation itself (tools imports wx-entry; wx-entry stays
//     import-free and carries no tools/ reference).
// Pure Node, no external assets, no browser/simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  SEC_ENV_BIND,
  SEC_STRINGS,
  STRING_POOL_HEADER_SIZE,
  buildContainer,
  buildStringPool,
  buildStringsSection,
  createStringPool,
  encodeStringPool,
  openContainer,
} from '../../tools/wx-build/air1-container.mjs';
import { createWxEntry, openAir1Container } from '../../src/platform/wx/wx-entry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WX_ENTRY_PATH = path.join(ROOT, 'src', 'platform', 'wx', 'wx-entry.mjs');
const AIR1_CONTAINER_PATH = path.join(ROOT, 'tools', 'wx-build', 'air1-container.mjs');

const DEFAULT_STRINGS = ['audit-wx-build-template', '', '中文字符', 'emoji:😀', 'plain-ascii'];

function u16le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function writeU16le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function headerOf(container) {
  return {
    magic: container.magic,
    formatVersion: container.formatVersion,
    headerSize: container.headerSize,
    flags: container.flags,
    schemaHash: container.schemaHash,
    engineHash: container.engineHash,
    fontProfileHash: container.fontProfileHash,
    sectionCount: container.sectionCount,
  };
}

function sectionsOf(container) {
  return container.sections.map((s) => ({
    index: s.index,
    sectionType: s.sectionType,
    flags: s.flags,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    byteOffset: s.byteOffset,
    byteLength: s.byteLength,
  }));
}

function envBindBytes() {
  const envBind = new Uint32Array(8);
  envBind[0] = 1;
  envBind[1] = 390;
  envBind[2] = 844;
  envBind[3] = 2;
  envBind[4] = 0x12345678;
  envBind[5] = 16;
  envBind[6] = 7;
  envBind[7] = 0;
  return new Uint8Array(envBind.buffer);
}

function buildFixture(strings = DEFAULT_STRINGS) {
  return new Uint8Array(buildContainer({
    flags: 0x01020304,
    schemaHash: 0xdeadbeef,
    engineHash: 0x12345678,
    fontProfileHash: 0x00000007,
    sections: [
      {
        sectionType: SEC_ENV_BIND,
        flags: 0x0001,
        elementStride: 32,
        elementCount: 1,
        bytes: envBindBytes(),
      },
      buildStringsSection(strings, SEC_STRINGS, 0x0002),
    ],
  }));
}

function makeWxEntryForAir1(bytes, root = 'games/audit-smoke') {
  const pkgPath = `${root}/package.bin`;
  const wx = {
    getFileSystemManager: () => ({
      readFileSync(filePath) {
        if (filePath === pkgPath) return bytes;
        throw new Error(`missing file ${filePath}`);
      },
    }),
    loadSubpackage(opts) {
      if (opts && typeof opts.success === 'function') opts.success({});
    },
  };
  return createWxEntry({ wx, subpackages: [{ name: 'audit-smoke', root }] });
}

function assertBothReject(label, bytes) {
  assert.throws(() => openAir1Container(bytes), `${label}: wx-entry openAir1Container must reject`);
  assert.throws(() => openContainer(bytes), `${label}: tools openContainer must reject`);
}

test('canonical AIR1 header, directory entries and section offsets match between wx-entry and tools', () => {
  const bytes = buildFixture();
  const canonical = openAir1Container(bytes);
  const wrapped = openContainer(bytes);

  assert.deepEqual(headerOf(wrapped), headerOf(canonical));
  assert.deepEqual(sectionsOf(wrapped), sectionsOf(canonical));
  assert.equal(canonical.sections.length, 2);
  assert.equal(canonical.sectionCount, 2);
  assert.equal(canonical.headerSize, FIXED_HEADER_SIZE + 2 * DIRECTORY_ENTRY_SIZE);
  assert.equal(canonical.headerSize, 68);
  assert.equal(canonical.flags, 0x01020304);
  assert.equal(canonical.schemaHash, 0xdeadbeef);
  assert.equal(canonical.engineHash, 0x12345678);
  assert.equal(canonical.fontProfileHash, 7);
  assert.equal(canonical.bytes, bytes, 'Uint8Array input is read in place (no copy)');
  assert.equal(wrapped.bytes, bytes, 'tools IrContainer keeps the same in-place Uint8Array view');

  // Independent raw read of the 28B header + 20B directory entries pins the
  // byte offsets both readers agree on.
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), 'AIR1');
  assert.equal(u16le(bytes, 4), canonical.formatVersion);
  assert.equal(u16le(bytes, 4), 1);
  assert.equal(u16le(bytes, 6), canonical.headerSize);
  assert.equal(u32le(bytes, 8), canonical.flags);
  assert.equal(u32le(bytes, 12), canonical.schemaHash);
  assert.equal(u32le(bytes, 16), canonical.engineHash);
  assert.equal(u32le(bytes, 20), canonical.fontProfileHash);
  assert.equal(u16le(bytes, 24), canonical.sectionCount);
  assert.equal(u16le(bytes, 26), 0, 'reserved header field must be 0');

  for (let i = 0; i < canonical.sectionCount; i += 1) {
    const dir = FIXED_HEADER_SIZE + i * DIRECTORY_ENTRY_SIZE;
    const section = canonical.sections[i];
    assert.equal(section.index, i);
    assert.equal(u16le(bytes, dir), section.sectionType);
    assert.equal(u16le(bytes, dir + 2), section.flags);
    assert.equal(u32le(bytes, dir + 4), section.elementStride);
    assert.equal(u32le(bytes, dir + 8), section.elementCount);
    assert.equal(u32le(bytes, dir + 12), section.byteOffset);
    assert.equal(u32le(bytes, dir + 16), section.byteLength);
    assert.equal(section.byteOffset % 4, 0, `section ${i} byteOffset must be 4-byte aligned`);
    assert.ok(section.byteOffset >= canonical.headerSize, `section ${i} must not overlap header/directory`);
    assert.ok(section.byteOffset + section.byteLength <= bytes.byteLength, `section ${i} must stay in bounds`);
  }
  const ordered = canonical.sections.slice().sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < ordered.length; i += 1) {
    assert.ok(ordered[i - 1].byteOffset + ordered[i - 1].byteLength <= ordered[i].byteOffset, 'sections must not overlap');
  }

  // Payload bytes at the parsed offsets match the builders' section bytes.
  const env = canonical.sections.find((s) => s.sectionType === SEC_ENV_BIND);
  assert.deepEqual(bytes.subarray(env.byteOffset, env.byteOffset + env.byteLength), envBindBytes());
  const pool = canonical.sections.find((s) => s.sectionType === SEC_STRINGS);
  assert.equal(pool.elementStride, 0);
  assert.equal(pool.elementCount, DEFAULT_STRINGS.length);
  assert.deepEqual(
    bytes.subarray(pool.byteOffset, pool.byteOffset + pool.byteLength),
    encodeStringPool(buildStringPool(DEFAULT_STRINGS)),
  );

  // IrContainer wrapper still exposes the same entries by index/type.
  assert.equal(wrapped.section(0).sectionType, SEC_ENV_BIND);
  assert.equal(wrapped.section(1).sectionType, SEC_STRINGS);
  assert.deepEqual(wrapped.sectionByType(SEC_STRINGS), wrapped.sections[1]);
  assert.equal(wrapped.hasSection(SEC_ENV_BIND), true);
  assert.equal(wrapped.hasSection(0x7777), false);
  assert.equal(wrapped.sectionCount, canonical.sectionCount);
});

test('canonical AIR1 reader accepts the same byte-source shapes with identical metadata', () => {
  const bytes = buildFixture();
  const expectedHeader = headerOf(openAir1Container(bytes));
  const expectedSections = sectionsOf(openAir1Container(bytes));

  const padded = new Uint8Array(bytes.byteLength + 16);
  padded.set(bytes, 8);
  const subarray = padded.subarray(8, 8 + bytes.byteLength);
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const dataView = new DataView(padded.buffer, 8, bytes.byteLength);

  for (const [label, source] of [
    ['Uint8Array', bytes],
    ['ArrayBuffer', arrayBuffer],
    ['Uint8Array subarray view', subarray],
    ['DataView', dataView],
  ]) {
    const canonical = openAir1Container(source);
    const wrapped = openContainer(source);
    assert.deepEqual(headerOf(canonical), expectedHeader, `${label}: wx-entry header`);
    assert.deepEqual(headerOf(wrapped), expectedHeader, `${label}: tools header`);
    assert.deepEqual(sectionsOf(canonical), expectedSections, `${label}: wx-entry sections`);
    assert.deepEqual(sectionsOf(wrapped), expectedSections, `${label}: tools sections`);
    assert.equal(canonical.bytes.byteLength, bytes.byteLength, `${label}: wx-entry bytes length`);
    assert.equal(wrapped.bytes.byteLength, bytes.byteLength, `${label}: tools bytes length`);
    assert.equal(canonical.bytes[0], 0x41, `${label}: wx-entry bytes start at the view offset`);
    assert.equal(wrapped.bytes[0], 0x41, `${label}: tools bytes start at the view offset`);
  }
});

test('canonical AIR1 reader rejects the same malformed containers (headers, directory, offsets, stride, overlap)', () => {
  const base = buildFixture();
  const mutate = (fn) => {
    const copy = new Uint8Array(base);
    fn(copy);
    return copy;
  };

  // Truncated / empty inputs.
  assertBothReject('empty', new Uint8Array(0));
  assertBothReject('4 bytes', new Uint8Array([0x00, 0x01, 0x02, 0x03]));
  assertBothReject('27 bytes (one short of header)', base.subarray(0, 27));

  // Magic.
  assertBothReject('bad magic ASCII', mutate((b) => { b[0] = 0x00; }));
  assertBothReject('bad magic non-ASCII', mutate((b) => { b[0] = 0x80; }));

  // Header version / headerSize / reserved field.
  assertBothReject('formatVersion 0', mutate((b) => writeU16le(b, 4, 0)));
  assertBothReject('formatVersion 2', mutate((b) => writeU16le(b, 4, 2)));
  assertBothReject('headerSize unaligned', mutate((b) => writeU16le(b, 6, 30)));
  assertBothReject('headerSize below fixed header', mutate((b) => writeU16le(b, 6, 24)));
  assertBothReject('headerSize exceeds file', mutate((b) => writeU16le(b, 6, base.byteLength + 4)));
  assertBothReject('directory exceeds headerSize', mutate((b) => writeU16le(b, 6, FIXED_HEADER_SIZE)));
  assertBothReject('reserved header field non-zero', mutate((b) => writeU16le(b, 26, 1)));

  // Directory entry bounds / alignment (section 0 dir entry at offset 28).
  const dir0 = FIXED_HEADER_SIZE;
  assertBothReject('section byteOffset unaligned', mutate((b) => writeU32le(b, dir0 + 12, 69)));
  assertBothReject('section byteOffset overlaps header', mutate((b) => writeU32le(b, dir0 + 12, 64)));
  assertBothReject('section byteOffset at EOF', mutate((b) => writeU32le(b, dir0 + 12, base.byteLength)));
  assertBothReject('section byteLength out of bounds', mutate((b) => writeU32le(b, dir0 + 16, 0xfffffff0)));

  // Stride/count consistency (section 0: stride 32, count 1, byteLength 32).
  assertBothReject('elementStride * elementCount != byteLength (stride)', mutate((b) => writeU32le(b, dir0 + 4, 16)));
  assertBothReject('elementStride * elementCount != byteLength (count)', mutate((b) => writeU32le(b, dir0 + 8, 2)));

  // Overlapping sections: point section 1 at section 0's aligned payload start.
  const dir1 = FIXED_HEADER_SIZE + DIRECTORY_ENTRY_SIZE;
  const section0Offset = u32le(base, dir0 + 12);
  assertBothReject('overlapping sections', mutate((b) => writeU32le(b, dir1 + 12, section0Offset)));

  // Non-byte sources.
  for (const [label, source] of [
    ['null', null],
    ['undefined', undefined],
    ['plain object', {}],
    ['string', 'AIR1'],
    ['number', 42],
    ['array', [0, 1, 2, 3]],
  ]) {
    assertBothReject(label, source);
  }
});

test('canonical AIR1 reader accept-parity edge cases: trailing bytes, zero-length section, deferred stride layers, options', () => {
  // Trailing bytes after the container do not change header/sections.
  const base = buildFixture();
  const extended = new Uint8Array(base.byteLength + 12);
  extended.set(base);
  extended.fill(0xff, base.byteLength);
  const extendedCanonical = openAir1Container(extended);
  const extendedWrapped = openContainer(extended);
  assert.deepEqual(headerOf(extendedWrapped), headerOf(extendedCanonical));
  assert.deepEqual(sectionsOf(extendedWrapped), sectionsOf(openAir1Container(base)));
  assert.equal(extendedCanonical.bytes.byteLength, extended.byteLength);
  assert.equal(extendedWrapped.bytes.byteLength, extended.byteLength);

  // Zero-length section: ignored by overlap checks, metadata identical.
  const withEmpty = new Uint8Array(buildContainer([
    { sectionType: 0x0003, elementStride: 0, elementCount: 0, bytes: new Uint8Array(0) },
    { sectionType: SEC_ENV_BIND, elementStride: 32, elementCount: 1, bytes: envBindBytes() },
    buildStringsSection(DEFAULT_STRINGS, SEC_STRINGS),
  ]));
  const emptyCanonical = openAir1Container(withEmpty);
  const emptyWrapped = openContainer(withEmpty);
  assert.deepEqual(headerOf(emptyWrapped), headerOf(emptyCanonical));
  assert.deepEqual(sectionsOf(emptyWrapped), sectionsOf(emptyCanonical));
  assert.equal(emptyCanonical.sections[0].byteLength, 0);
  assert.equal(emptyCanonical.sections[0].byteOffset, emptyCanonical.headerSize);

  // SEC_STRINGS with non-zero stride defers stride/count to the pool layer:
  // both container readers accept it; wx-entry readAir1Package rejects it.
  const deferredStrings = new Uint8Array(buildContainer({
    allowInconsistentStrideCount: true,
    sections: [
      { sectionType: SEC_STRINGS, elementStride: 1, elementCount: 1, bytes: new Uint8Array(4) },
    ],
  }));
  assert.deepEqual(headerOf(openContainer(deferredStrings)), headerOf(openAir1Container(deferredStrings)));
  assert.deepEqual(sectionsOf(openContainer(deferredStrings)), sectionsOf(openAir1Container(deferredStrings)));
  assert.equal(openAir1Container(deferredStrings).sections[0].elementStride, 1);

  // Side-table section kinds 0x0011..0x0013 also defer stride/count; 0x0014 does not.
  for (const sectionType of [0x0011, 0x0012, 0x0013]) {
    const deferred = new Uint8Array(buildContainer({
      allowInconsistentStrideCount: true,
      sections: [{ sectionType, elementStride: 4, elementCount: 1, bytes: new Uint8Array(3) }],
    }));
    assert.deepEqual(sectionsOf(openContainer(deferred)), sectionsOf(openAir1Container(deferred)), `0x${sectionType.toString(16)} defer parity`);
  }
  const notDeferred = new Uint8Array(buildContainer({
    allowInconsistentStrideCount: true,
    sections: [{ sectionType: 0x0014, elementStride: 4, elementCount: 1, bytes: new Uint8Array(3) }],
  }));
  assertBothReject('0x0014 stride mismatch is not deferred', notDeferred);

  // Options forwarded through the tools wrapper match the canonical reader.
  const mismatch = new Uint8Array(buildContainer([
    { sectionType: SEC_ENV_BIND, elementStride: 32, elementCount: 1, bytes: envBindBytes() },
    buildStringsSection(DEFAULT_STRINGS, SEC_STRINGS),
  ]));
  writeU32le(mismatch, FIXED_HEADER_SIZE + 4, 16);
  assertBothReject('stride mismatch by default', mismatch);
  assert.deepEqual(
    sectionsOf(openContainer(mismatch, { allowInconsistentStrideCount: true })),
    sectionsOf(openAir1Container(mismatch, { allowInconsistentStrideCount: true })),
  );
  assert.deepEqual(
    sectionsOf(openContainer(mismatch, { validateStrideCount: false })),
    sectionsOf(openAir1Container(mismatch, { validateStrideCount: false })),
  );

  const version2 = new Uint8Array(buildContainer({
    formatVersion: 2,
    sections: [{ sectionType: SEC_ENV_BIND, elementStride: 32, elementCount: 1, bytes: envBindBytes() }],
  }));
  assertBothReject('formatVersion 2 by default', version2);
  assert.equal(openAir1Container(version2, { expectedVersion: 2 }).formatVersion, 2);
  assert.equal(openContainer(version2, { expectedVersion: 2 }).formatVersion, 2);
});

test('SEC_STRINGS pool bytes/offsets decode identically through wx-entry readAir1Package and tools string-pool encoder', async () => {
  const strings = [...DEFAULT_STRINGS, 'plain-ascii'];
  const bytes = buildFixture(strings);
  const wrapped = openContainer(bytes);
  const poolSection = wrapped.sectionByType(SEC_STRINGS);
  const payload = bytes.subarray(poolSection.byteOffset, poolSection.byteOffset + poolSection.byteLength);

  // Tools encoder layout: 12B header (stringCount, unitCount, reserved=0),
  // (stringCount+1) u32 offsets, then UTF-16 code units.
  const pool = buildStringPool(strings);
  const encoded = encodeStringPool(pool);
  assert.deepEqual(new Uint8Array(payload), encoded);
  assert.equal(pool.offsets.length, strings.length + 1);
  assert.equal(pool.offsets[0], 0);
  assert.equal(pool.offsets[strings.length], pool.units.length);
  assert.equal(u32le(payload, 0), strings.length);
  assert.equal(u32le(payload, 4), pool.units.length);
  assert.equal(u32le(payload, 8), 0);
  assert.equal(STRING_POOL_HEADER_SIZE + pool.offsets.length * 4 + pool.units.length * 2, payload.byteLength);
  for (let i = 0; i < pool.offsets.length; i += 1) {
    assert.equal(u32le(payload, STRING_POOL_HEADER_SIZE + i * 4), pool.offsets[i], `offset[${i}]`);
  }
  assert.deepEqual(createStringPool(pool), { offsets: pool.offsets, units: pool.units });

  // wx-entry reads the same container through its package path and decodes the
  // same string table from the same offsets.
  const entry = makeWxEntryForAir1(bytes);
  await entry.loadSubpackage('audit-smoke');
  const { container: wxContainer, strings: reader } = entry.readAir1Package('audit-smoke', 'package.bin');
  assert.deepEqual(headerOf(wxContainer), headerOf(wrapped));
  assert.deepEqual(sectionsOf(wxContainer), sectionsOf(wrapped));
  assert.equal(reader.size, strings.length);
  assert.equal(reader.unitCount, pool.units.length);
  assert.deepEqual(reader.sectionInfo, { elementCount: poolSection.elementCount, elementStride: poolSection.elementStride });
  for (let i = 0; i < strings.length; i += 1) {
    assert.equal(reader.materializeString(i), strings[i], `materializeString(${i})`);
  }
  assert.throws(() => reader.materializeString(strings.length), RangeError);

  // Deferred non-zero SEC_STRINGS stride reaches the deeper pool reader and
  // fails closed with the wx-entry string-pool error code.
  const deferredStrings = new Uint8Array(buildContainer({
    allowInconsistentStrideCount: true,
    sections: [{ sectionType: SEC_STRINGS, elementStride: 1, elementCount: 1, bytes: new Uint8Array(4) }],
  }));
  const deferredEntry = makeWxEntryForAir1(deferredStrings);
  await deferredEntry.loadSubpackage('audit-smoke');
  assert.throws(
    () => deferredEntry.readAir1Package('audit-smoke', 'package.bin'),
    (e) => e && e.code === 'WX_ENTRY_STRING_POOL_FAILED',
  );

  // Empty string table: 0 strings, 1 offset (0), 0 units; both readers agree.
  const emptyBytes = buildFixture([]);
  const emptyWrapped = openContainer(emptyBytes);
  const emptySection = emptyWrapped.sectionByType(SEC_STRINGS);
  assert.equal(emptySection.elementCount, 0);
  assert.deepEqual(
    emptyBytes.subarray(emptySection.byteOffset, emptySection.byteOffset + emptySection.byteLength),
    encodeStringPool(buildStringPool([])),
  );
  const emptyEntry = makeWxEntryForAir1(emptyBytes);
  await emptyEntry.loadSubpackage('audit-smoke');
  const { strings: emptyReader } = emptyEntry.readAir1Package('audit-smoke', 'package.bin');
  assert.equal(emptyReader.size, 0);
  assert.equal(emptyReader.unitCount, 0);
  assert.throws(() => emptyReader.materializeString(0), RangeError);
});

test('single canonical AIR1 reader: tools wrapper imports wx-entry openAir1Container and wx-entry stays import-free', () => {
  const entrySrc = fs.readFileSync(WX_ENTRY_PATH, 'utf8');
  const toolsSrc = fs.readFileSync(AIR1_CONTAINER_PATH, 'utf8');

  // Consolidation pin: tools/wx-build/air1-container.mjs delegates header and
  // directory parsing to the runtime canonical reader (no second parser).
  assert.match(
    toolsSrc,
    /import\s*\{\s*openAir1Container\s*\}\s*from\s*['"]\.\.\/\.\.\/src\/platform\/wx\/wx-entry\.mjs['"]/,
    'tools air1-container must import openAir1Container from src/platform/wx/wx-entry.mjs',
  );
  assert.ok(toolsSrc.includes('openAir1Container('), 'tools openContainer must call the canonical reader');
  assert.equal(toolsSrc.includes('class ByteReader'), false, 'duplicate directory reader must be gone from tools');
  assert.equal(toolsSrc.includes('readFixedAscii'), false, 'duplicate header/magic reader must be gone from tools');
  assert.equal(toolsSrc.includes('bytes[0] !== 0x41'), false, 'tools must not re-implement the AIR1 magic check');

  // wx-entry stays dependency-free: no static/dynamic imports, no require, no
  // tools/ path (it is bundled into the wx engine bundle).
  assert.equal(/^\s*import\s/m.test(entrySrc), false, 'wx-entry must contain no static import statements');
  assert.equal(/\bimport\s*\(/.test(entrySrc), false, 'wx-entry must not use dynamic import()');
  assert.equal(/\brequire\s*\(/.test(entrySrc), false, 'wx-entry must not use require()');
  assert.equal(/from\s*["'][^"']*tools\//.test(entrySrc), false, 'wx-entry must not reference tools/ paths');
  assert.match(entrySrc, /export\s+function\s+openAir1Container\s*\(/, 'wx-entry owns the canonical openAir1Container');

  // Both files stay LF-only.
  assert.equal(entrySrc.includes('\r'), false, 'wx-entry must use LF line endings');
  assert.equal(toolsSrc.includes('\r'), false, 'air1-container must use LF line endings');
});
