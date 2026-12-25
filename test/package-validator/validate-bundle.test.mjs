import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  HEADER_OFFSETS,
  buildContainer,
  openContainer,
} from '../../src/ir/container.mjs';
import {
  EXPECTED_SCHEMA_HASH,
  SEC_DRAW_PLAN,
  SEC_NODES,
  SEC_SLOT_META_EXT,
  SEC_SLOTS,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_TEMPLATE_EXT,
} from '../../src/ir-loader/format.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import {
  PackageValidationError,
  SYNTHETIC_SLOT_WARNING,
  validateAir1Bytes,
  validatePackageBundle,
} from '../../src/package-validator/validate-bundle.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const COMPILED_DIR = path.join(AUDIT_DIR, 'reports', 'compiled-ir');

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(COMPILED_DIR, 'manifest.json'), 'utf8').replace(/\r\n?/g, '\n'));
}

function readAir1File(relFile) {
  const b = fs.readFileSync(path.join(COMPILED_DIR, relFile));
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice();
}

function loadAllCompiled() {
  const manifest = readManifest();
  const map = new Map();
  const buffers = new Map();
  const objects = {};
  for (const gm of manifest.games) {
    const bytes = readAir1File(gm.file);
    map.set(gm.file, bytes);
    buffers.set(gm.fileName, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    objects[gm.gameId] = bytes;
  }
  return { manifest, map, buffers, objects };
}

function findSectionEntry(bytes, sectionType) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint16(HEADER_OFFSETS.sectionCount, true);
  for (let i = 0; i < count; i += 1) {
    const pos = FIXED_HEADER_SIZE + i * DIRECTORY_ENTRY_SIZE;
    if (dv.getUint16(pos, true) === sectionType) {
      return {
        index: i,
        dirPos: pos,
        sectionType,
        elementStride: dv.getUint32(pos + 4, true),
        elementCount: dv.getUint32(pos + 8, true),
        byteOffset: dv.getUint32(pos + 12, true),
        byteLength: dv.getUint32(pos + 16, true),
      };
    }
  }
  throw new Error(`sectionType 0x${sectionType.toString(16)} not found`);
}

function hasErrorCode(result, code) {
  return result.errors.some((e) => e.code === code);
}

const REAL_FILES = ['clash-royale.air1', 'boxhead.air1', 'brick-breaker.air1', 'sheep-sheep.air1'];

test('schemaHash baseline unified: EXPECTED_SCHEMA_HASH matches all 4 real packages and manifest hashes', () => {
  assert.equal(EXPECTED_SCHEMA_HASH, 0xc4e39d7f);
  const { manifest } = loadAllCompiled();
  assert.equal(manifest.schemaVersion, 'compiled-ir-manifest-1');
  assert.equal(manifest.hashes.schemaHash, EXPECTED_SCHEMA_HASH);
  for (const name of REAL_FILES) {
    const bytes = readAir1File(`bin/${name}`);
    const container = openContainer(bytes);
    assert.equal(container.schemaHash, EXPECTED_SCHEMA_HASH, `${name} schemaHash`);
    const gm = manifest.games.find((g) => g.fileName === name);
    assert.equal(gm.schemaHash, EXPECTED_SCHEMA_HASH);
  }
});

test('all 4 real compiled .air1 packages pass validateAir1Bytes with ok === true and 0 errors', () => {
  const { manifest, map } = loadAllCompiled();
  for (const name of REAL_FILES) {
    const gm = manifest.games.find((g) => g.fileName === name);
    const bytes = map.get(gm.file);

    const bare = validateAir1Bytes(bytes);
    assert.equal(bare.ok, true, `${name} bare errors: ${JSON.stringify(bare.errors)}`);
    assert.equal(bare.errors.length, 0);
    assert.ok(Array.isArray(bare.warnings));
    assert.ok(bare.info && typeof bare.info === 'object');
    assert.ok(bare.warnings.some((w) => w.includes('synthetic-layout-v1')), `${name} carries synthetic warning from template flags`);

    const withEntry = validateAir1Bytes(bytes, gm);
    assert.equal(withEntry.ok, true, `${name} with manifest entry errors: ${JSON.stringify(withEntry.errors)}`);
    assert.equal(withEntry.info.sha256Matches, true);
    assert.equal(withEntry.info.templateCount, gm.templateCount);

    assert.doesNotThrow(() => openTemplateDescriptors(bytes));
  }
});

test('validateAir1Bytes accepts ArrayBuffer and subarray views with non-zero byteOffset', () => {
  const bytes = readAir1File('bin/clash-royale.air1');
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.equal(validateAir1Bytes(ab).ok, true);

  const padded = new Uint8Array(bytes.byteLength + 14);
  padded.set(bytes, 3);
  const view = padded.subarray(3, 3 + bytes.byteLength);
  assert.equal(view.byteOffset % 4, 3);
  assert.equal(validateAir1Bytes(view).ok, true);
});

test('validatePackageBundle passes on real manifest + 4 packages with matching sha256 and syntheticSlotOffsets warning (non-error)', () => {
  const { manifest, map, buffers, objects } = loadAllCompiled();

  for (const files of [map, buffers, objects]) {
    const res = validatePackageBundle(files, manifest);
    assert.equal(res.ok, true, `bundle errors: ${JSON.stringify(res.errors)}`);
    assert.equal(res.errors.length, 0);
    assert.equal(res.info.fileCount, 4);
    assert.equal(res.info.validatedFileCount, 4);
    assert.equal(res.info.sha256.verified, 4);
    assert.equal(res.info.sha256.mismatched, 0);
    assert.equal(res.info.templateCount, 45);
    assert.equal(new Set(res.info.templateKeys).size, 45);
    assert.ok(
      res.warnings.some((w) => w.includes('synthetic-layout-v1') || w.includes('syntheticSlotOffsets')),
      `expected syntheticSlotOffsets warning in warnings, got ${JSON.stringify(res.warnings)}`,
    );
    assert.ok(res.warnings.some((w) => w === SYNTHETIC_SLOT_WARNING));
  }

  const asString = validatePackageBundle(map, JSON.stringify(manifest));
  assert.equal(asString.ok, true);

  const bundlePaths = new Map();
  for (const gm of manifest.games) bundlePaths.set(`reports/compiled-ir/${gm.file}`, map.get(gm.file));
  assert.equal(validatePackageBundle(bundlePaths, manifest).ok, true);
});

test('tamper: changing a magic byte reports MAGIC_MISMATCH and collects all errors without throwing', () => {
  const bytes = readAir1File('bin/clash-royale.air1');
  const copy = bytes.slice();
  copy[0] = 0x58; // 'X'
  const dv = new DataView(copy.buffer);
  dv.setUint16(26, 7, true); // also corrupt header reserved

  const res = validateAir1Bytes(copy);
  assert.equal(res.ok, false);
  assert.ok(hasErrorCode(res, 'MAGIC_MISMATCH'));
  assert.ok(hasErrorCode(res, 'HEADER_RESERVED_NONZERO'));
  assert.ok(res.errors.length >= 2, 'collects multiple independent errors in one pass');

  assert.throws(
    () => validateAir1Bytes(copy, { throwOnError: true }),
    (err) => {
      assert.ok(err instanceof PackageValidationError);
      assert.ok(hasErrorCode(err.result, 'MAGIC_MISMATCH'));
      return true;
    },
  );
});

test('tamper: truncating last 10 bytes reports boundary/length errors', () => {
  const bytes = readAir1File('bin/boxhead.air1');
  const truncated = bytes.slice(0, bytes.byteLength - 10);
  const res = validateAir1Bytes(truncated);
  assert.equal(res.ok, false);
  assert.ok(
    hasErrorCode(res, 'FILE_LENGTH_MISALIGNED') || hasErrorCode(res, 'SECTION_OUT_OF_BOUNDS'),
    `expected length/bounds error, got ${JSON.stringify(res.errors.map((e) => e.code))}`,
  );
});

test('tamper: increasing directory byteLength by +4 reports stride product or range/overlap error', () => {
  const bytes = readAir1File('bin/brick-breaker.air1');

  const mid = bytes.slice();
  const tplEntry = findSectionEntry(mid, SEC_TEMPLATES);
  new DataView(mid.buffer).setUint32(tplEntry.dirPos + 16, tplEntry.byteLength + 4, true);
  const midRes = validateAir1Bytes(mid);
  assert.equal(midRes.ok, false);
  assert.ok(
    midRes.errors.some((e) => e.sectionType === SEC_TEMPLATES && [
      'SECTION_BYTE_LENGTH_MISMATCH',
      'SECTION_OUT_OF_BOUNDS',
      'SECTIONS_OVERLAP',
    ].includes(e.code)),
    `expected stride/length/overlap error on SEC_TEMPLATES, got ${JSON.stringify(midRes.errors)}`,
  );

  const last = bytes.slice();
  let lastEntry = null;
  const count = new DataView(last.buffer).getUint16(24, true);
  for (let i = 0; i < count; i += 1) {
    const pos = FIXED_HEADER_SIZE + i * DIRECTORY_ENTRY_SIZE;
    const off = new DataView(last.buffer).getUint32(pos + 12, true);
    const len = new DataView(last.buffer).getUint32(pos + 16, true);
    if (len > 0 && (!lastEntry || off > lastEntry.byteOffset)) {
      lastEntry = { dirPos: pos, byteLength: len };
    }
  }
  new DataView(last.buffer).setUint32(lastEntry.dirPos + 16, lastEntry.byteLength + 4, true);
  const lastRes = validateAir1Bytes(last);
  assert.equal(lastRes.ok, false);
  assert.ok(
    lastRes.errors.some((e) => ['SECTION_BYTE_LENGTH_MISMATCH', 'SECTION_OUT_OF_BOUNDS', 'FILE_LENGTH_MISALIGNED', 'STRING_POOL_LENGTH_MISMATCH'].includes(e.code)),
    `expected last-section length error, got ${JSON.stringify(lastRes.errors)}`,
  );
});

test('tamper: flipping a data byte breaks manifest sha256 and validatePackageBundle reports SHA256_MISMATCH', () => {
  const { manifest, map } = loadAllCompiled();
  const targetFile = manifest.games[0].file;
  const original = map.get(targetFile);
  const mutated = original.slice();
  // Flip a byte inside the u32 style default pool payload (default numeric value, not an index).
  const u32PoolEntry = findSectionEntry(mutated, 0x0010);
  mutated[u32PoolEntry.byteOffset] ^= 0x40;

  const single = validateAir1Bytes(mutated);
  assert.equal(single.ok, true, `payload byte flip should still be structurally valid: ${JSON.stringify(single.errors)}`);

  const files = new Map(map);
  files.set(targetFile, mutated);
  const bundle = validatePackageBundle(files, manifest);
  assert.equal(bundle.ok, false);
  assert.ok(hasErrorCode(bundle, 'SHA256_MISMATCH'), `expected SHA256_MISMATCH, got ${JSON.stringify(bundle.errors.map((e) => e.code))}`);
  const shaErr = bundle.errors.find((e) => e.code === 'SHA256_MISMATCH');
  assert.equal(shaErr.detail.gameId, manifest.games[0].gameId);
  assert.equal(bundle.info.sha256.verified, 3);
  assert.equal(bundle.info.sha256.mismatched, 1);
});

test('tamper: setting a node parent to itself reports self-parent / cycle error; multi-node loop reports NODE_CYCLE', () => {
  const bytes = readAir1File('bin/clash-royale.air1');
  const selfCopy = bytes.slice();
  const nodesEntry = findSectionEntry(selfCopy, SEC_NODES);
  const dv = new DataView(selfCopy.buffer);
  // Template 0 node 1 -> parent = 1 (itself)
  const node1BytePos = nodesEntry.byteOffset + 32;
  dv.setUint32(node1BytePos, 1, true);
  const selfRes = validateAir1Bytes(selfCopy);
  assert.equal(selfRes.ok, false);
  assert.ok(hasErrorCode(selfRes, 'NODE_SELF_PARENT') || hasErrorCode(selfRes, 'NODE_CYCLE'));

  // Multi-node cycle that is not a direct self-loop: node 1 parent = 3, node 3 parent = 1 (and child ranges wide enough).
  const cycleCopy = bytes.slice();
  const cdv = new DataView(cycleCopy.buffer);
  const entry = findSectionEntry(cycleCopy, SEC_NODES);
  const n1 = entry.byteOffset + 32;
  const n3 = entry.byteOffset + 96;
  cdv.setUint32(n1, 3, true);
  cdv.setUint32(n3, 1, true);
  cdv.setUint32(n1 + 12, 0, true);
  cdv.setUint32(n1 + 16, 0, true);
  cdv.setUint32(n3 + 12, 0, true);
  cdv.setUint32(n3 + 16, 0, true);
  const cycleRes = validateAir1Bytes(cycleCopy);
  assert.equal(cycleRes.ok, false);
  assert.ok(hasErrorCode(cycleRes, 'NODE_CYCLE'), `expected NODE_CYCLE, got ${JSON.stringify(cycleRes.errors)}`);
});

test('tamper: schemaHash mismatch, slot owner out-of-bounds, and patch dir offset alignment are strictly reported', () => {
  const pkg = compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [{
      templateSourceId: 'pkg-validator/fixture.ts:1:1',
      templateKeyU32: 0x12345678,
      nodes: [
        { parentLocalIndex: null, tag: 'div', staticClasses: 'a', childStartIndex: 1, childCount: 1 },
        { parentLocalIndex: 0, tag: 'span', staticClasses: '', childStartIndex: 1, childCount: 0 },
      ],
      slots: [{ name: 'title', kind: 'text', targetType: 'u32', byteOffset: 0, ownerNodeLocalIndex: 1 }],
      statePatches: [{ stateId: 1, entries: [[0, 'u32', 42]], dirtyClassMask: 4 }],
    }],
    drawPlan: [],
  });
  const clean = new Uint8Array(pkg);
  assert.equal(validateAir1Bytes(clean).ok, true, JSON.stringify(validateAir1Bytes(clean).errors));

  const badSchema = clean.slice();
  new DataView(badSchema.buffer).setUint32(HEADER_OFFSETS.schemaHash, 0xdeadbeef, true);
  const schemaRes = validateAir1Bytes(badSchema);
  assert.equal(schemaRes.ok, false);
  assert.ok(hasErrorCode(schemaRes, 'SCHEMA_HASH_MISMATCH'));

  const badOwner = clean.slice();
  const slotsEntry = findSectionEntry(badOwner, SEC_SLOTS);
  new DataView(badOwner.buffer).setUint32(slotsEntry.byteOffset + 4, 99, true); // ownerNodeLocalIndex = 99 >= nodeCount 2
  const ownerRes = validateAir1Bytes(badOwner);
  assert.equal(ownerRes.ok, false);
  assert.ok(hasErrorCode(ownerRes, 'SLOT_OWNER_NODE_OUT_OF_BOUNDS'));

  const badPatchOffset = clean.slice();
  const dirEntry = findSectionEntry(badPatchOffset, 0x0007);
  const dv = new DataView(badPatchOffset.buffer);
  dv.setUint32(dirEntry.byteOffset + 4, 0, true); // entryCount = 0 -> range [4, 4)
  dv.setUint32(dirEntry.byteOffset, 4, true); // 4 is 4B aligned (though not 16B aligned) -> permitted by load-template.mjs
  assert.equal(validateAir1Bytes(badPatchOffset).ok, true, `4-byte aligned non-16-byte offset with 0 entries must pass: ${JSON.stringify(validateAir1Bytes(badPatchOffset).errors)}`);
  dv.setUint32(dirEntry.byteOffset, 2, true); // 2-byte aligned -> violates 4B alignment rule
  const misaligned = validateAir1Bytes(badPatchOffset);
  assert.equal(misaligned.ok, false);
  assert.ok(hasErrorCode(misaligned, 'PATCH_OFFSET_MISALIGNED'));

  dv.setUint32(dirEntry.byteOffset, 0, true);
  dv.setUint32(dirEntry.byteOffset + 4, 5000, true); // entryCount huge -> ops out of bounds
  const oob = validateAir1Bytes(badPatchOffset);
  assert.equal(oob.ok, false);
  assert.ok(hasErrorCode(oob, 'PATCH_OPS_OUT_OF_BOUNDS'));
});

test('ADR-019: unknown extension sectionType 0x7fff is tolerated with optional warning; known section OOB is strictly rejected', () => {
  const baseSections = [];
  const src = compileAir1Package({
    templates: [{
      templateSourceId: 'adr019/t.ts:1:1',
      templateKeyU32: 0x55556666,
      nodes: [{ parentLocalIndex: null, tag: 'div' }],
      slots: [{ name: 's0', kind: 'text', targetType: 'u32', byteOffset: 0 }],
    }],
  });
  const container = openContainer(src);
  for (const sec of container.sections) {
    if (sec.sectionType === SEC_STRINGS) {
      baseSections.push({
        sectionType: sec.sectionType,
        flags: sec.flags,
        elementStride: sec.elementStride,
        elementCount: sec.elementCount,
        bytes: new Uint8Array(container.buffer, container.byteOffset + sec.byteOffset, sec.byteLength).slice(),
      });
    } else {
      baseSections.push({
        sectionType: sec.sectionType,
        flags: sec.flags,
        elementStride: sec.elementStride,
        elementCount: sec.elementCount,
        bytes: new Uint8Array(container.buffer, container.byteOffset + sec.byteOffset, sec.byteLength).slice(),
      });
    }
  }
  baseSections.push({
    sectionType: 0x7fff,
    flags: 0,
    elementStride: 3,
    elementCount: 11,
    bytes: Uint8Array.from({ length: 33 }, (_, i) => (i * 7) & 0xff),
  });
  const extended = new Uint8Array(buildContainer({
    sections: baseSections,
    schemaHash: EXPECTED_SCHEMA_HASH,
  }));

  const res = validateAir1Bytes(extended);
  assert.equal(res.ok, true, `unknown extension section must be ignored, errors: ${JSON.stringify(res.errors)}`);
  assert.ok(res.warnings.some((w) => w.toLowerCase().includes('7fff')), 'optional informational warning for ignored unknown section');

  const strictKnown = extended.slice();
  const stringsEntry = findSectionEntry(strictKnown, SEC_STRINGS);
  // Point SEC_STRINGS byteOffset beyond EOF (known section out of bounds).
  new DataView(strictKnown.buffer).setUint32(stringsEntry.dirPos + 12, extended.byteLength + 1024, true);
  const strictRes = validateAir1Bytes(strictKnown);
  assert.equal(strictRes.ok, false);
  assert.ok(strictRes.errors.some((e) => e.sectionType === SEC_STRINGS));

  const badTemplateStrIdx = extended.slice();
  const tplEntry = findSectionEntry(badTemplateStrIdx, SEC_TEMPLATES);
  new DataView(badTemplateStrIdx.buffer).setUint32(tplEntry.byteOffset, 0xffff, true); // templateSourceStrIdx = 65535
  const strRes = validateAir1Bytes(badTemplateStrIdx);
  assert.equal(strRes.ok, false);
  assert.ok(hasErrorCode(strRes, 'STRING_INDEX_OUT_OF_BOUNDS'));
});

test('bundle duplicate templateKeyU32 detection across packages and allowDuplicateTemplateKeys opt-out', () => {
  const pkg = compileAir1Package({
    templates: [
      { templateSourceId: 'dup/a.ts:1:1', templateKeyU32: 0x11112222, slots: [] },
      { templateSourceId: 'dup/b.ts:1:1', templateKeyU32: 0x33334444, slots: [] },
    ],
  });
  const zeroKey = compileAir1Package({
    templates: [{ templateSourceId: 'dup/zero.ts:1:1', templateKeyU32: 1, slots: [] }],
  });
  const zeroMut = new Uint8Array(zeroKey).slice();
  const zeroExt = findSectionEntry(zeroMut, 0x0020);
  new DataView(zeroMut.buffer).setUint32(zeroExt.byteOffset, 0, true);
  const zeroRes = validateAir1Bytes(zeroMut);
  assert.equal(zeroRes.ok, false);
  assert.ok(hasErrorCode(zeroRes, 'TEMPLATE_KEY_ZERO'));

  const single = validateAir1Bytes(pkg, { allowDuplicateTemplateKeys: true });
  assert.equal(single.ok, true);
  assert.equal(pkg.byteLength > 0, true);

  // Two packages sharing templateKeyU32 0x11112222.
  const pkgB = compileAir1Package({
    templates: [
      { templateSourceId: 'dup/a-copy.ts:1:1', templateKeyU32: 0x11112222, slots: [] },
      { templateSourceId: 'dup/c.ts:1:1', templateKeyU32: 0x55556666, slots: [] },
    ],
  });
  const p1 = new Uint8Array(pkg).slice();
  const p2 = new Uint8Array(pkgB).slice();
  const makeManifest = () => ({
    schemaVersion: 'compiled-ir-manifest-1',
    format: 'AIR1',
    formatVersion: 1,
    games: [
      { gameId: 'game-a', file: 'bin/game-a.air1', byteLength: p1.byteLength, sha256: sha256Node(p1) },
      { gameId: 'game-b', file: 'bin/game-b.air1', byteLength: p2.byteLength, sha256: sha256Node(p2) },
    ],
  });
  const files = { 'game-a': p1.buffer, 'game-b': p2.buffer };

  const dupRes = validatePackageBundle(files, makeManifest());
  assert.equal(dupRes.ok, false);
  assert.ok(hasErrorCode(dupRes, 'DUPLICATE_TEMPLATE_KEY'), `expected DUPLICATE_TEMPLATE_KEY, got ${JSON.stringify(dupRes.errors)}`);

  const allowed = validatePackageBundle(files, makeManifest(), { allowDuplicateTemplateKeys: true });
  assert.equal(allowed.ok, true, JSON.stringify(allowed.errors));
});

test('bundle missing files, byteLength mismatch, and bad manifest shape produce structured errors (and throwOnError throws)', () => {
  const { manifest, map } = loadAllCompiled();
  const missingOne = new Map(map);
  const dropFile = manifest.games[2].file;
  missingOne.delete(dropFile);
  const missingRes = validatePackageBundle(missingOne, manifest);
  assert.equal(missingRes.ok, false);
  assert.ok(hasErrorCode(missingRes, 'FILE_MISSING'));

  const badLenManifest = JSON.parse(JSON.stringify(manifest));
  badLenManifest.games[0].byteLength += 4;
  const badLenRes = validatePackageBundle(map, badLenManifest);
  assert.equal(badLenRes.ok, false);
  assert.ok(hasErrorCode(badLenRes, 'BYTE_LENGTH_MISMATCH'));

  assert.throws(
    () => validatePackageBundle(missingOne, manifest, { throwOnError: true }),
    PackageValidationError,
  );
});

function sha256Node(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}


test('statePatch OPS entries with all 6 valueTypes validate; reserved high bytes, NaN, and template block bounds are checked', () => {
  const makePackage = () => new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [{
      templateSourceId: 'patch/all-types.ts:1:1',
      templateKeyU32: 0x2468ace0,
      nodes: [{ parentLocalIndex: null, tag: 'div' }],
      slots: [
        { name: 'aF32', kind: 'progress', targetType: 'f32', byteOffset: 0, ownerNodeLocalIndex: 0 },
        { name: 'bU32', kind: 'image', targetType: 'u32', byteOffset: 0, ownerNodeLocalIndex: 0 },
      ],
      defaultF32: [0, 0, 0, 0],
      defaultU32: [0, 0, 0, 0],
      defaultU16: [0, 0, 0, 0, 0, 0, 0, 0],
      defaultU8: new Array(16).fill(0),
      statePatches: [{
        stateId: 7,
        dirtyClassMask: 4,
        entries: [
          [0, 'f32', 1.5],
          [0, 'u32', 123],
          [4, 'i32', -12],
          [0, 'u16', 65535],
          [2, 'u8', 255],
          [4, 'i16', -1234],
        ],
      }],
    }],
  })).slice();

  const clean = makePackage();
  const cleanRes = validateAir1Bytes(clean, { expectedSchemaHash: EXPECTED_SCHEMA_HASH });
  assert.equal(cleanRes.ok, true, JSON.stringify(cleanRes.errors));
  assert.equal(cleanRes.info.statePatchCount, 1);

  const opsEntry = findSectionEntry(clean, 0x0008);
  assert.equal(opsEntry.elementCount, 6);

  // Entry 5 is i16 (bpe=2): corrupt a high reserved byte at +10 (inside value slot but above bpe).
  const dirtyHigh = clean.slice();
  dirtyHigh[opsEntry.byteOffset + 5 * 16 + 10] = 0x01;
  const highRes = validateAir1Bytes(dirtyHigh);
  assert.equal(highRes.ok, false);
  assert.ok(hasErrorCode(highRes, 'PATCH_RESERVED_NONZERO'));

  // Entry 0 is f32: write NaN bits 0x7fc00000 at +8.
  const nanCopy = clean.slice();
  new DataView(nanCopy.buffer).setUint32(opsEntry.byteOffset + 8, 0x7fc00000, true);
  const nanRes = validateAir1Bytes(nanCopy);
  assert.equal(nanRes.ok, false);
  assert.ok(hasErrorCode(nanRes, 'PATCH_VALUE_INVALID'));

  // Entry 3 (u16) at offset 2 must be 2-byte aligned: set target offset to 3.
  const unaligned = clean.slice();
  new DataView(unaligned.buffer).setUint32(opsEntry.byteOffset + 3 * 16, 3, true);
  const uaRes = validateAir1Bytes(unaligned);
  assert.equal(uaRes.ok, false);
  assert.ok(hasErrorCode(uaRes, 'PATCH_VALUE_OFFSET_MISALIGNED'));

  // Entry 0 (f32, 4B) beyond template default block (16 bytes): set offset to 16 (fits global pool? block len 16 -> out of bounds).
  const pastBlock = clean.slice();
  new DataView(pastBlock.buffer).setUint32(opsEntry.byteOffset, 16, true);
  const pbRes = validateAir1Bytes(pastBlock);
  assert.equal(pbRes.ok, false);
  assert.ok(hasErrorCode(pbRes, 'PATCH_ENTRY_TARGET_OUT_OF_BOUNDS'));

  // Duplicate templateKeyU32 inside one package is rejected unless allowDuplicateTemplateKeys.
  const dupInPkg = compileAir1Package({
    templates: [
      { templateSourceId: 'k1.ts:1:1', templateKeyU32: 0x77778888, slots: [] },
      { templateSourceId: 'k2.ts:1:1', templateKeyU32: 0x77778888, slots: [] },
    ],
  });
  assert.equal(validateAir1Bytes(dupInPkg).ok, false);
  assert.ok(hasErrorCode(validateAir1Bytes(dupInPkg), 'TEMPLATE_KEY_DUPLICATE'));
  assert.equal(validateAir1Bytes(dupInPkg, { allowDuplicateTemplateKeys: true }).ok, true);
});

test('M27 buildTemplatePackage non-synthetic packages pass with 0 errors and no synthetic warnings', async () => {
  const { buildTemplatePackage, EXPECTED_SCHEMA_HASH: loaderHash } = await import('../../src/ir-loader/index.mjs');
  const bytes = buildTemplatePackage({
    templates: [{
      templateKey: 'pkg-validator/m27-card',
      templateSourceId: 'src/card.ts:10:1',
      nodes: [
        { parentLocalIndex: null, tag: 'div', childStartIndex: 1, childCount: 1 },
        { parentLocalIndex: 0, tag: 'span', childStartIndex: 1, childCount: 0 },
      ],
      defaultBytes: { f32: [1, 2], u32: [10] },
      slots: [{ name: 'title', type: 'text', byteOffset: 0, targetType: 'u32' }],
      states: [{ stateId: 1, patches: [[0, 'f32', 1.5], [0, 'u32', 7]] }],
    }, {
      templateKey: 'pkg-validator/m27-badge',
      templateSourceId: 'src/badge.ts:5:1',
      variantOfTemplateId: 0,
      defaultBytes: { f32: [3] },
      slots: [{ name: 'w', type: 'progress', byteOffset: 0, targetType: 'f32' }],
      states: [{ stateId: 2, patches: [[0, 'f32', 2.5]] }],
    }],
  });
  const res = validateAir1Bytes(bytes, { expectedSchemaHash: loaderHash });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.errors.length, 0);
  assert.equal(res.warnings.length, 0, `non-synthetic packages must not emit synthetic warnings: ${JSON.stringify(res.warnings)}`);
});

function makeAdvFixture() {
  return new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [{
      templateSourceId: 'adv/f.ts:1:1',
      templateKeyU32: 0x0badf00d,
      nodes: [
        { parentLocalIndex: null, tag: 'div', staticClasses: 'a', childStartIndex: 1, childCount: 1 },
        { parentLocalIndex: 0, tag: 'span', staticClasses: '', childStartIndex: 1, childCount: 0 },
      ],
      slots: [{ name: 'title', kind: 'text', targetType: 'u32', byteOffset: 0, ownerNodeLocalIndex: 1 }],
      defaultU32: [0, 0],
      statePatches: [{ stateId: 1, entries: [[0, 'u32', 42]], dirtyClassMask: 4 }],
    }],
  })).slice();
}

function withDrawPlanRecord(owner, base) {
  const container = openContainer(base);
  const sections = container.sections.map((sec) => ({
    sectionType: sec.sectionType,
    flags: sec.flags,
    elementStride: sec.elementStride,
    elementCount: sec.elementCount,
    bytes: new Uint8Array(container.buffer, container.byteOffset + sec.byteOffset, sec.byteLength).slice(),
  }));
  const rec = new Uint8Array(16);
  new DataView(rec.buffer).setUint32(0, owner, true);
  sections.push({ sectionType: SEC_DRAW_PLAN, flags: 0, elementStride: 16, elementCount: 1, bytes: rec });
  return new Uint8Array(buildContainer({ sections, schemaHash: container.schemaHash }));
}

test('adversarial: multi-node variant cycle is rejected (self-reference fast path is not the whole chain check)', () => {
  const cyc2 = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [
      { templateSourceId: 'v/a.ts:1:1', templateKeyU32: 0xaaaa0001, variantOfTemplateId: 1, slots: [] },
      { templateSourceId: 'v/b.ts:1:1', templateKeyU32: 0xaaaa0002, variantOfTemplateId: 0, slots: [] },
    ],
  })).slice();
  const res2 = validateAir1Bytes(cyc2);
  assert.equal(res2.ok, false, `2-node variant cycle must be rejected, got errors=${JSON.stringify(res2.errors)}`);
  assert.ok(hasErrorCode(res2, 'VARIANT_CYCLE'));

  const chainIntoCycle = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [
      { templateSourceId: 'v/a.ts:1:1', templateKeyU32: 0xaaaa0001, variantOfTemplateId: 1, slots: [] },
      { templateSourceId: 'v/b.ts:1:1', templateKeyU32: 0xaaaa0002, variantOfTemplateId: 0, slots: [] },
      { templateSourceId: 'v/c.ts:1:1', templateKeyU32: 0xaaaa0003, variantOfTemplateId: 1, slots: [] },
    ],
  })).slice();
  const res3 = validateAir1Bytes(chainIntoCycle);
  assert.equal(res3.ok, false, `chain feeding a variant cycle must be rejected, got errors=${JSON.stringify(res3.errors)}`);
  assert.ok(hasErrorCode(res3, 'VARIANT_CYCLE'));

  // Forward edge alone is legal (real packages use it: boxhead 19->20).
  const forward = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [
      { templateSourceId: 'v/a.ts:1:1', templateKeyU32: 0xaaaa0011, variantOfTemplateId: 1, slots: [] },
      { templateSourceId: 'v/b.ts:1:1', templateKeyU32: 0xaaaa0012, slots: [] },
    ],
  })).slice();
  assert.equal(validateAir1Bytes(forward).ok, true, JSON.stringify(validateAir1Bytes(forward).errors));
});

test('adversarial: duplicate templateId in SEC_TEMPLATE_EXT is rejected', () => {
  const pkg = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [
      { templateSourceId: 't/a.ts:1:1', templateKeyU32: 0xbbbb0001, templateId: 7, slots: [] },
      { templateSourceId: 't/b.ts:1:1', templateKeyU32: 0xbbbb0002, templateId: 7, slots: [] },
    ],
  })).slice();
  const res = validateAir1Bytes(pkg);
  assert.equal(res.ok, false, `duplicate templateId must be rejected, got errors=${JSON.stringify(res.errors)}`);
  assert.ok(hasErrorCode(res, 'TEMPLATE_ID_DUPLICATE'));

  // Symmetric opt-out with allowDuplicateTemplateKeys (R1 P2-2): the compiler
  // defaults templateId to templateSourceStrIdx, so two templates compiled
  // from the same source string legitimately share an id.
  assert.equal(validateAir1Bytes(pkg, { allowDuplicateTemplateIds: true }).ok, true,
    JSON.stringify(validateAir1Bytes(pkg, { allowDuplicateTemplateIds: true }).errors));
});

test('adversarial: overlapping template node/slot/statePatch ranges are rejected', () => {
  const nodePkg = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [
      { templateSourceId: 'o/a.ts:1:1', templateKeyU32: 0x11110001, nodes: [{ parentLocalIndex: null, tag: 'div' }], slots: [] },
      { templateSourceId: 'o/b.ts:1:1', templateKeyU32: 0x11110002, nodes: [{ parentLocalIndex: null, tag: 'span' }], slots: [] },
    ],
  })).slice();
  assert.equal(validateAir1Bytes(nodePkg).ok, true, JSON.stringify(validateAir1Bytes(nodePkg).errors));
  const tplEntry = findSectionEntry(nodePkg, SEC_TEMPLATES);
  new DataView(nodePkg.buffer).setUint32(tplEntry.byteOffset + 32 + 16, 0, true); // template1 firstNodeIndex 1 -> 0
  const nodeRes = validateAir1Bytes(nodePkg);
  assert.equal(nodeRes.ok, false, `overlapping node ranges must be rejected, got errors=${JSON.stringify(nodeRes.errors)}`);
  assert.ok(hasErrorCode(nodeRes, 'TEMPLATE_RANGE_OVERLAP'));

  const patchPkg = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [
      { templateSourceId: 'r/a.ts:1:1', templateKeyU32: 0x44440001, slots: [], defaultU32: [0], statePatches: [{ stateId: 1, entries: [[0, 'u32', 1]], dirtyClassMask: 4 }] },
      { templateSourceId: 'r/b.ts:1:1', templateKeyU32: 0x44440002, slots: [], defaultU32: [0], statePatches: [{ stateId: 2, entries: [[0, 'u32', 2]], dirtyClassMask: 4 }] },
    ],
  })).slice();
  assert.equal(validateAir1Bytes(patchPkg).ok, true, JSON.stringify(validateAir1Bytes(patchPkg).errors));
  const extEntry = findSectionEntry(patchPkg, SEC_TEMPLATE_EXT);
  new DataView(patchPkg.buffer).setUint32(extEntry.byteOffset + 48 + 8, 0, true); // template1 statePatchStart 1 -> 0
  const patchRes = validateAir1Bytes(patchPkg);
  assert.equal(patchRes.ok, false, `overlapping statePatch ranges must be rejected, got errors=${JSON.stringify(patchRes.errors)}`);
  assert.ok(hasErrorCode(patchRes, 'TEMPLATE_RANGE_OVERLAP'));
});

test('adversarial: trailing unclaimed bytes beyond the last section are rejected; declared zero padding stays legal', () => {
  const fix = makeAdvFixture();
  assert.equal(validateAir1Bytes(fix).ok, true, JSON.stringify(validateAir1Bytes(fix).errors));

  const zeroTail = new Uint8Array(fix.byteLength + 1024);
  zeroTail.set(fix);
  const zeroRes = validateAir1Bytes(zeroTail);
  assert.equal(zeroRes.ok, false, `1024 trailing zero bytes must be rejected, got errors=${JSON.stringify(zeroRes.errors)}`);
  assert.ok(hasErrorCode(zeroRes, 'TRAILING_UNCLAIMED_BYTES'));

  const dirtyTail = new Uint8Array(fix.byteLength + 1024);
  dirtyTail.set(fix);
  dirtyTail.fill(0xee, fix.byteLength);
  const dirtyRes = validateAir1Bytes(dirtyTail);
  assert.equal(dirtyRes.ok, false);
  assert.ok(hasErrorCode(dirtyRes, 'TRAILING_UNCLAIMED_BYTES'));
});

test('adversarial: duplicate slot name and overlapping slot target cells within one template are rejected', () => {
  const pkg = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [{
      templateSourceId: 'dn/a.ts:1:1',
      templateKeyU32: 0x55550001,
      nodes: [{ parentLocalIndex: null, tag: 'div' }],
      slots: [
        { name: 'alpha', kind: 'text', targetType: 'u32', byteOffset: 0, ownerNodeLocalIndex: 0 },
        { name: 'beta', kind: 'image', targetType: 'u32', byteOffset: 4, ownerNodeLocalIndex: 0 },
      ],
      defaultU32: [0, 0],
    }],
  })).slice();
  assert.equal(validateAir1Bytes(pkg).ok, true, JSON.stringify(validateAir1Bytes(pkg).errors));

  const dupName = pkg.slice();
  const extEntry = findSectionEntry(dupName, SEC_SLOT_META_EXT);
  const name0 = new DataView(dupName.buffer).getUint32(extEntry.byteOffset, true);
  new DataView(dupName.buffer).setUint32(extEntry.byteOffset + 20, name0, true); // slot1 name := slot0 name
  const dupRes = validateAir1Bytes(dupName);
  assert.equal(dupRes.ok, false, `duplicate slot name in one template must be rejected, got errors=${JSON.stringify(dupRes.errors)}`);
  assert.ok(hasErrorCode(dupRes, 'SLOT_NAME_DUPLICATE'));

  const aliasCell = pkg.slice();
  const slotsEntry = findSectionEntry(aliasCell, SEC_SLOTS);
  new DataView(aliasCell.buffer).setUint32(slotsEntry.byteOffset + 32 + 8, 0, true); // slot1 offset 4 -> 0 (same u32 cell)
  const aliasRes = validateAir1Bytes(aliasCell);
  assert.equal(aliasRes.ok, false, `overlapping slot target cells in one template must be rejected, got errors=${JSON.stringify(aliasRes.errors)}`);
  assert.ok(hasErrorCode(aliasRes, 'SLOT_TARGET_OVERLAP'));
});

test('adversarial R1: two slots naming equal text via different string-pool indices are rejected', () => {
  const pkg = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [{
      templateSourceId: 'dn2/a.ts:1:1',
      templateKeyU32: 0x55550002,
      nodes: [{ parentLocalIndex: null, tag: 'div' }],
      slots: [
        { name: 'aaaaa', kind: 'text', targetType: 'u32', byteOffset: 0, ownerNodeLocalIndex: 0 },
        { name: 'bbbbb', kind: 'image', targetType: 'u32', byteOffset: 4, ownerNodeLocalIndex: 0 },
      ],
      defaultU32: [0, 0],
    }],
  })).slice();
  assert.equal(validateAir1Bytes(pkg).ok, true, JSON.stringify(validateAir1Bytes(pkg).errors));

  // Hand-craft a pool alias: rewrite slot1's string units in place so its
  // decoded text equals slot0's, while nameStrIdx values stay distinct.
  const aliasName = pkg.slice();
  const dv = new DataView(aliasName.buffer, aliasName.byteOffset, aliasName.byteLength);
  const stringsEntry = findSectionEntry(aliasName, SEC_STRINGS);
  const stringCount = dv.getUint32(stringsEntry.byteOffset, true);
  const offsetsBase = stringsEntry.byteOffset + 12;
  const unitsBase = offsetsBase + (stringCount + 1) * 4;
  const readUnits = (idx) => {
    const start = dv.getUint32(offsetsBase + idx * 4, true);
    const end = dv.getUint32(offsetsBase + (idx + 1) * 4, true);
    const out = [];
    for (let u = start; u < end; u += 1) out.push(dv.getUint16(unitsBase + u * 2, true));
    return out;
  };
  const extEntry = findSectionEntry(aliasName, SEC_SLOT_META_EXT);
  const name0 = dv.getUint32(extEntry.byteOffset, true);
  const name1 = dv.getUint32(extEntry.byteOffset + 20, true);
  assert.notEqual(name0, name1, 'fixture must start with distinct name indices');
  const name0Units = readUnits(name0);
  const start1 = dv.getUint32(offsetsBase + name1 * 4, true);
  const len1 = dv.getUint32(offsetsBase + (name1 + 1) * 4, true) - start1;
  assert.equal(len1, name0Units.length, 'fixture slot names must have equal unit length');
  for (let u = 0; u < name0Units.length; u += 1) {
    dv.setUint16(unitsBase + (start1 + u) * 2, name0Units[u], true);
  }
  assert.deepEqual(readUnits(name1), name0Units, 'fixture must decode to identical text at both indices');

  const res = validateAir1Bytes(aliasName);
  assert.equal(res.ok, false, `equal slot name text via different pool indices must be rejected, got errors=${JSON.stringify(res.errors)}`);
  assert.ok(hasErrorCode(res, 'SLOT_NAME_DUPLICATE'));
});

test('adversarial: drawPlan owner is checked even when slotCount=0', () => {
  const fix = makeAdvFixture();

  const zeroSlotPkg = new Uint8Array(compileAir1Package({
    schemaHash: EXPECTED_SCHEMA_HASH,
    templates: [{ templateSourceId: 'z/a.ts:1:1', templateKeyU32: 0xcccc0002, slots: [] }],
  })).slice();
  assert.equal(validateAir1Bytes(zeroSlotPkg).ok, true, JSON.stringify(validateAir1Bytes(zeroSlotPkg).errors));
  const drawRes = validateAir1Bytes(withDrawPlanRecord(0, zeroSlotPkg));
  assert.equal(drawRes.ok, false, `drawPlan owner 0 with slotCount=0 must be rejected, got errors=${JSON.stringify(drawRes.errors)}`);
  assert.ok(hasErrorCode(drawRes, 'DRAW_PLAN_OWNER_SLOT_OUT_OF_BOUNDS'));

  // Positive control: owner 0 with one slot stays legal.
  assert.equal(validateAir1Bytes(withDrawPlanRecord(0, fix)).ok, true, JSON.stringify(validateAir1Bytes(withDrawPlanRecord(0, fix)).errors));
});

test('adversarial: non-integer expected byteLength is rejected instead of silently skipped (single + bundle paths)', () => {
  const { manifest, map } = loadAllCompiled();
  const clashFile = manifest.games[0].file;
  const clashBytes = map.get(clashFile);

  for (const bad of ['999999', clashBytes.byteLength + 0.5, -4]) {
    const single = validateAir1Bytes(clashBytes, { byteLength: bad });
    assert.equal(single.ok, false, `single byteLength=${String(bad)} must be rejected, got errors=${JSON.stringify(single.errors)}`);
    assert.ok(hasErrorCode(single, 'BYTE_LENGTH_MISMATCH'));
  }

  const oneGame = JSON.parse(JSON.stringify(manifest));
  oneGame.games = oneGame.games.slice(0, 1);
  const files = new Map([[clashFile, clashBytes]]);
  for (const bad of [String(clashBytes.byteLength), clashBytes.byteLength + 0.5, NaN]) {
    const m = JSON.parse(JSON.stringify(oneGame));
    m.games[0].byteLength = bad;
    const res = validatePackageBundle(files, m);
    assert.equal(res.ok, false, `bundle byteLength=${String(bad)} must be rejected, got errors=${JSON.stringify(res.errors)}`);
    assert.ok(hasErrorCode(res, 'BYTE_LENGTH_MISMATCH'), `expected BYTE_LENGTH_MISMATCH for ${String(bad)}, got ${JSON.stringify(res.errors.map((e) => e.code))}`);
  }

  // Matching integer byteLength stays legal on both paths.
  assert.equal(validateAir1Bytes(clashBytes, { byteLength: clashBytes.byteLength }).ok, true);
  const okManifest = JSON.parse(JSON.stringify(oneGame));
  okManifest.games[0].byteLength = clashBytes.byteLength;
  assert.equal(validatePackageBundle(files, okManifest).ok, true, JSON.stringify(validatePackageBundle(files, okManifest).errors));
});

test('adversarial: detached ArrayBuffer / detached view inputs return structured INVALID_INPUT instead of throwing', () => {
  const fix = makeAdvFixture();
  assert.equal(validateAir1Bytes(fix).ok, true);

  const ab = fix.buffer.slice(0);
  const view = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  let res;
  assert.doesNotThrow(() => { res = validateAir1Bytes(ab); });
  assert.equal(res.ok, false);
  assert.ok(hasErrorCode(res, 'INVALID_INPUT'));
  assert.doesNotThrow(() => { res = validateAir1Bytes(view); });
  assert.equal(res.ok, false);
  assert.ok(hasErrorCode(res, 'INVALID_INPUT'));

  // Resizable buffer with exact length stays a legal input.
  const rab = new ArrayBuffer(fix.byteLength, { maxByteLength: fix.byteLength * 2 });
  new Uint8Array(rab).set(fix);
  assert.equal(validateAir1Bytes(rab).ok, true, JSON.stringify(validateAir1Bytes(rab).errors));
});

test('adversarial: strictManifestVersion rejects missing schemaVersion; non-strict missing schemaVersion warns', () => {
  const { manifest, map } = loadAllCompiled();
  const oneGame = JSON.parse(JSON.stringify(manifest));
  oneGame.games = oneGame.games.slice(0, 1);
  delete oneGame.schemaVersion;
  const files = new Map(oneGame.games.map((g) => [g.file, map.get(g.file)]));

  const strict = validatePackageBundle(files, oneGame, { strictManifestVersion: true });
  assert.equal(strict.ok, false, `missing schemaVersion under strictManifestVersion must be rejected, got errors=${JSON.stringify(strict.errors)}`);
  assert.ok(hasErrorCode(strict, 'MANIFEST_SCHEMA_VERSION_UNSUPPORTED'));

  const lax = validatePackageBundle(files, oneGame);
  assert.equal(lax.ok, true, `missing schemaVersion without strict flag must warn, got errors=${JSON.stringify(lax.errors)}`);
  assert.ok(lax.warnings.some((w) => w.includes('schemaVersion')));
});

test('M203 adversarial: zero schemaHash is rejected even when the expectation is disabled (null/false/0)', () => {
  const zeroSchema = makeAdvFixture();
  new DataView(zeroSchema.buffer).setUint32(HEADER_OFFSETS.schemaHash, 0, true);
  for (const opts of [undefined, {}, { expectedSchemaHash: null }, { expectedSchemaHash: false }, { expectedSchemaHash: 0 }]) {
    const res = validateAir1Bytes(zeroSchema, opts);
    assert.equal(res.ok, false, `zero schemaHash must be rejected for opts=${JSON.stringify(opts)}, got errors=${JSON.stringify(res.errors)}`);
    assert.ok(hasErrorCode(res, 'SCHEMA_HASH_INVALID'), `expected SCHEMA_HASH_INVALID for opts=${JSON.stringify(opts)}, got ${JSON.stringify(res.errors.map((e) => e.code))}`);
  }
  // Disabling the comparison still accepts a well-formed non-zero hash.
  const fix = makeAdvFixture();
  assert.equal(validateAir1Bytes(fix, { expectedSchemaHash: null }).ok, true);
  assert.equal(validateAir1Bytes(fix, { expectedSchemaHash: false }).ok, true);
});

test('M203 adversarial: unclaimed bytes hidden between sections are rejected; zero alignment padding stays legal', () => {
  const base = makeAdvFixture();
  const container = openContainer(base);
  const secsSorted = container.sections.slice().sort((a, b) => a.byteOffset - b.byteOffset);
  const insertAt = secsSorted[1].byteOffset;
  const insertGap = (fillByte, gapLen) => {
    const out = new Uint8Array(base.byteLength + gapLen);
    out.set(base.subarray(0, insertAt), 0);
    out.fill(fillByte, insertAt, insertAt + gapLen);
    out.set(base.subarray(insertAt), insertAt + gapLen);
    const dv = new DataView(out.buffer);
    for (const s of secsSorted) {
      if (s.byteOffset >= insertAt) dv.setUint32(FIXED_HEADER_SIZE + s.index * DIRECTORY_ENTRY_SIZE + 12, s.byteOffset + gapLen, true);
    }
    return out;
  };

  const dirtyRes = validateAir1Bytes(insertGap(0xee, 64));
  assert.equal(dirtyRes.ok, false, `64 dirty gap bytes must be rejected, got errors=${JSON.stringify(dirtyRes.errors)}`);
  assert.ok(hasErrorCode(dirtyRes, 'SECTION_GAP_UNCLAIMED'));

  // 2 non-zero gap bytes in a 4-aligned slot also exceed the padding budget.
  const tinyDirty = validateAir1Bytes(insertGap(0xee, 4));
  assert.equal(tinyDirty.ok, false, `non-zero gap bytes must be rejected, got errors=${JSON.stringify(tinyDirty.errors)}`);
  assert.ok(hasErrorCode(tinyDirty, 'SECTION_GAP_UNCLAIMED'));

  // Positive controls: the real compiled packages contain 2-byte zero
  // alignment gaps between sections and must keep passing.
  const { map } = loadAllCompiled();
  for (const name of REAL_FILES) {
    const realBytes = map.get(`bin/${name}`);
    assert.equal(validateAir1Bytes(realBytes).ok, true, `${name} (real builder zero padding) must stay legal, got errors=${JSON.stringify(validateAir1Bytes(realBytes).errors)}`);
  }
});

test('M203 adversarial: present-but-unusable sha256 option is rejected instead of silently skipping the digest check', () => {
  const fix = makeAdvFixture();
  for (const bad of ['', 123, null, {}]) {
    const res = validateAir1Bytes(fix, { sha256: bad });
    assert.equal(res.ok, false, `sha256=${String(bad)} must be rejected, got errors=${JSON.stringify(res.errors)}`);
    assert.ok(hasErrorCode(res, 'SHA256_MISMATCH'), `expected SHA256_MISMATCH for sha256=${String(bad)}, got ${JSON.stringify(res.errors.map((e) => e.code))}`);
  }
  // Correct digest (any case) still passes; absent option skips the check.
  const good = sha256Node(fix);
  assert.equal(validateAir1Bytes(fix, { sha256: good }).ok, true);
  assert.equal(validateAir1Bytes(fix, { sha256: good.toUpperCase() }).ok, true);
  assert.equal(validateAir1Bytes(fix).ok, true);
});

test('M203 adversarial: hostile option/manifest/files accessors are contained as structured errors, never thrown through', () => {
  const fix = makeAdvFixture();

  const hostileOpts = {};
  Object.defineProperty(hostileOpts, 'expectedVersion', { get() { throw new Error('hostile getter'); } });
  let res;
  assert.doesNotThrow(() => { res = validateAir1Bytes(fix, hostileOpts); });
  assert.equal(res.ok, false);
  assert.ok(hasErrorCode(res, 'OPTIONS_UNREADABLE'), `expected OPTIONS_UNREADABLE, got ${JSON.stringify(res.errors.map((e) => e.code))}`);

  // Flip-flop accessor: value must be snapshotted once (first read wins).
  let reads = 0;
  const flipOpts = {};
  Object.defineProperty(flipOpts, 'byteLength', { get() { reads += 1; return reads % 2 === 1 ? 999999 : fix.byteLength; } });
  let flipRes;
  assert.doesNotThrow(() => { flipRes = validateAir1Bytes(fix, flipOpts); });
  assert.equal(reads, 1, `byteLength must be read exactly once, got ${reads} reads`);
  assert.equal(flipRes.ok, false, 'first-read (wrong) byteLength must be the compared value');
  assert.ok(hasErrorCode(flipRes, 'BYTE_LENGTH_MISMATCH'));

  const hostileManifest = { schemaVersion: 'compiled-ir-manifest-1' };
  Object.defineProperty(hostileManifest, 'games', { get() { throw new Error('hostile games'); } });
  let bundleRes;
  assert.doesNotThrow(() => { bundleRes = validatePackageBundle(new Map(), hostileManifest); });
  assert.equal(bundleRes.ok, false);
  assert.ok(hasErrorCode(bundleRes, 'MANIFEST_UNREADABLE'), `expected MANIFEST_UNREADABLE, got ${JSON.stringify(bundleRes.errors.map((e) => e.code))}`);

  class EvilMap extends Map { entries() { throw new Error('hostile entries'); } }
  const oneManifest = {
    schemaVersion: 'compiled-ir-manifest-1',
    games: [{ gameId: 'g203', file: 'bin/g203.air1', sha256: sha256Node(fix), byteLength: fix.byteLength }],
  };
  let evilRes;
  assert.doesNotThrow(() => { evilRes = validatePackageBundle(new EvilMap(), oneManifest); });
  assert.equal(evilRes.ok, false);
  assert.ok(hasErrorCode(evilRes, 'FILES_UNREADABLE'), `expected FILES_UNREADABLE, got ${JSON.stringify(evilRes.errors.map((e) => e.code))}`);
});

test('M203 adversarial: bundle with manifest hashes.schemaHash=null still rejects a zero-schema package', () => {
  const zeroSchema = makeAdvFixture();
  new DataView(zeroSchema.buffer).setUint32(HEADER_OFFSETS.schemaHash, 0, true);
  const manifest = {
    schemaVersion: 'compiled-ir-manifest-1',
    hashes: { schemaHash: null },
    games: [{ gameId: 'gz203', file: 'bin/gz203.air1', sha256: sha256Node(zeroSchema), byteLength: zeroSchema.byteLength }],
  };
  const res = validatePackageBundle(new Map([['bin/gz203.air1', zeroSchema]]), manifest);
  assert.equal(res.ok, false, `bundle must reject zero-schema package even with null expected hash, got errors=${JSON.stringify(res.errors)}`);
  assert.ok(hasErrorCode(res, 'SCHEMA_HASH_INVALID'));
});

test('M203 adversarial: hostile entry-level synthetic fields are snapshotted as structured errors; synthetic flags still honored', () => {
  const fix = makeAdvFixture();
  const baseEntry = () => ({
    gameId: 'g203s',
    file: 'bin/g203s.air1',
    sha256: sha256Node(fix),
    byteLength: fix.byteLength,
  });
  const files = new Map([['bin/g203s.air1', fix]]);
  for (const field of ['syntheticSlotOffsets', 'slotOffsetsMode', 'syntheticSlotOffsetsMode']) {
    const entry = baseEntry();
    Object.defineProperty(entry, field, { get() { throw new Error(`hostile ${field}`); } });
    let res;
    assert.doesNotThrow(() => { res = validatePackageBundle(files, { schemaVersion: 'compiled-ir-manifest-1', games: [entry] }); },
      `entry-level ${field} getter must not throw through`);
    assert.equal(res.ok, false, `entry-level ${field} getter must reject the entry`);
    assert.ok(hasErrorCode(res, 'MANIFEST_ENTRY_INVALID'), `expected MANIFEST_ENTRY_INVALID for ${field}, got ${JSON.stringify(res.errors.map((e) => e.code))}`);
  }

  for (const [field, value] of [
    ['syntheticSlotOffsets', true],
    ['slotOffsetsMode', 'synthetic-layout-v1'],
    ['syntheticSlotOffsetsMode', 'synthetic-layout-v1'],
  ]) {
    const entry = baseEntry();
    entry[field] = value;
    const res = validatePackageBundle(files, { schemaVersion: 'compiled-ir-manifest-1', games: [entry] });
    assert.equal(res.ok, true, `entry-level ${field} positive control errors: ${JSON.stringify(res.errors)}`);
    assert.equal(res.info.syntheticSlotOffsets, true, `entry-level ${field}=${String(value)} must be honored`);
    assert.ok(res.warnings.includes(SYNTHETIC_SLOT_WARNING), `expected synthetic warning for ${field}=${String(value)}`);
  }
});
