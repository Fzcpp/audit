import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applySlotOps, mergeDirtyRanges, PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';
import { openTemplatePackage } from '../../src/ir-loader/index.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import {
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  decodeOpsPoolView,
  readDirRows,
  createM14StatePatchRunner,
  applyStatePatch16B,
  createWorkspaceWithScratch,
  verifyHotPathOracle,
  blocksByteIdentical,
  normalizeInstanceBlock,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
} from '../../tools/state-baker/state-patch-core.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function freshBytes(ab) {
  const out = new Uint8Array(ab.byteLength);
  out.set(new Uint8Array(ab));
  return out;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTargetViews(f32Len = 128, u32Len = 32, u16Len = 32, u8Len = 32) {
  const f32 = new Float32Array(f32Len);
  const u32 = new Uint32Array(u32Len);
  const i32 = new Int32Array(u32.buffer);
  const u16 = new Uint16Array(u16Len);
  const u8 = new Uint8Array(u8Len);
  return { f32, u32, i32, u16, u8 };
}

test('16B hot loop and M14 applySlotOps produce byte-identical views and merged dirtyRanges for mixed valueTypes on 1000 random blocks', () => {
  const input = {
    templates: [{
      templateSourceId: 'mixed-vt-oracle:case.mjs:1:1',
      defaultBytes: { f32: new Array(64).fill(0.5), u32: new Array(16).fill(1), u16: new Array(16).fill(2), u8: new Array(16).fill(3) },
      statePatches: [
        {
          stateId: 1,
          dirtyClassMask: 4,
          patches: [
            [0, 1, 1.25], [4, 1, -3.75], [8, 1, 12.5], [12, 1, 0.33333334],
            [0, 2, 0x11223344], [4, 2, 0xffffffff],
            [8, 3, -99999],
            [0, 4, 0x0102], [2, 4, 0xfedc], [4, 6, -32000],
            [1, 5, 77], [3, 5, 200], [15, 5, 42],
          ],
        },
        {
          stateId: 2,
          dirtyClassMask: 1 | 4,
          patches: [
            [4, 1, 0.5], [16, 1, -10.25],
            [12, 2, 123456789],
            [8, 4, 65535],
            [2, 5, 15],
          ],
        },
      ],
    }],
  };
  const bytes = freshBytes(compileAir1Package(input));
  const container = openContainer(bytes);
  const { u32: entryU32, f32: entryF32, bytes: opsBytes } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);
  const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);

  const rng = mulberry32(0x16b0a01);
  const ws = createWorkspaceWithScratch(512);
  const bases = { f32: 0x100000, u32: 0x200000, u16: 0x300000, u8: 0x400000 };

  for (let r = 0; r < 1000; r += 1) {
    const rand = makeTargetViews();
    for (let i = 0; i < rand.f32.length; i += 1) rand.f32[i] = Math.fround(rng() * 100 - 50);
    for (let i = 0; i < rand.u32.length; i += 1) rand.u32[i] = Math.floor(rng() * 0xffffffff);
    for (let i = 0; i < rand.u16.length; i += 1) rand.u16[i] = Math.floor(rng() * 65536);
    for (let i = 0; i < rand.u8.length; i += 1) rand.u8[i] = Math.floor(rng() * 256);

    for (const patchIndex of [0, 1]) {
      const ref = makeTargetViews();
      ref.f32.set(rand.f32); ref.u32.set(rand.u32); ref.u16.set(rand.u16); ref.u8.set(rand.u8);
      const hot = makeTargetViews();
      hot.f32.set(rand.f32); hot.u32.set(rand.u32); hot.u16.set(rand.u16); hot.u8.set(rand.u8);

      const refDirty = { f32: [], u32: [], u16: [], u8: [] };
      m14.apply(ref, patchIndex, refDirty.f32, { pool: 'f32', instanceBaseByteOffset: bases.f32 });
      m14.apply(ref, patchIndex, refDirty.u32, { pool: 'u32', instanceBaseByteOffset: bases.u32 });
      m14.apply(ref, patchIndex, refDirty.u16, { pool: 'u16', instanceBaseByteOffset: bases.u16 });
      m14.apply(ref, patchIndex, refDirty.u8, { pool: 'u8', instanceBaseByteOffset: bases.u8 });

      const hotDirty = { f32: [], u32: [], u16: [], u8: [] };
      ws.inBatch = true;
      ws.poolCursor = 0;
      try {
        applyStatePatch16B({ f32: hot.f32, poolByteOffset: bases.f32 }, entryU32, entryF32, dirU32, patchIndex, hotDirty.f32, ws, 'f32');
        applyStatePatch16B({ u32: hot.u32, i32: hot.i32, poolByteOffset: bases.u32 }, entryU32, entryF32, dirU32, patchIndex, hotDirty.u32, ws, 'u32');
        applyStatePatch16B({ u16: hot.u16, poolByteOffset: bases.u16 }, entryU32, entryF32, dirU32, patchIndex, hotDirty.u16, ws, 'u16');
        applyStatePatch16B({ u8: hot.u8, poolByteOffset: bases.u8 }, entryU32, entryF32, dirU32, patchIndex, hotDirty.u8, ws, 'u8');
      } finally {
        ws.inBatch = false;
      }

      assert.ok(blocksByteIdentical(ref, hot), `round ${r} patch ${patchIndex}: TypedArray bytes must be identical`);

      for (const pool of ['f32', 'u32', 'u16', 'u8']) {
        const mA = mergeDirtyRanges(refDirty[pool]).map((d) => (Array.isArray(d) ? d : [d.start, d.end]));
        const mB = mergeDirtyRanges(hotDirty[pool]).map((d) => (Array.isArray(d) ? d : [d.start, d.end]));
        assert.deepEqual(mB, mA, `round ${r} patch ${patchIndex} pool ${pool}: merged dirty intervals match`);
      }

      // Reuse of preallocated dirtyRanges array (length reset to 0, capacity reused)
      ws.dirtyRanges.length = 0;
      applyStatePatch16B({ f32: hot.f32, poolByteOffset: bases.f32 }, entryU32, entryF32, dirU32, patchIndex, ws.dirtyRanges, ws, 'f32');
      const directExpected = refDirty.f32.length ? mergeDirtyRanges(refDirty.f32).map((d) => (Array.isArray(d) ? d : [d.start, d.end])) : [];
      const reused = mergeDirtyRanges(ws.dirtyRanges).map((d) => (Array.isArray(d) ? d : [d.start, d.end]));
      assert.deepEqual(reused, directExpected);
    }
  }
});

test('verifyHotPathOracle helper passes 1000 random blocks across multi-field state-baked patches', () => {
  const base = { 'background-color': 'rgb(10, 20, 30)', width: '100px', 'z-index': 'auto', visibility: 'visible' };
  const baked = buildIdempotentStatePatches(base, [
    { stateId: 0, fields: { 'background-color': 'rgb(50, 60, 70)', width: '120px', 'z-index': '3' } },
    { stateId: 1, fields: { visibility: 'hidden', 'z-index': 'auto' } },
    { stateId: 2, fields: { 'background-color': 'rgb(200, 100, 50)', width: '90px' } },
  ]);
  const bytes = freshBytes(compileAir1Package(buildAir1CompilerInput(baked)));
  const c = openContainer(bytes);
  const { bytes: opsBytes } = decodeOpsPoolView(c);
  const { dirU32 } = readDirRows(c);
  const rng = mulberry32(0x77aa55);

  const res = verifyHotPathOracle({
    opsBytes,
    dirU32,
    patchCount: baked.patches.length,
    applySlotOpsRef: applySlotOps,
    rounds: 1000,
    rng,
    makeRandomBlock: () => ({
      f32: Float32Array.from({ length: baked.defaultInstanceBlock.f32.length }, () => Math.fround(rng() * 50 - 25)),
      u32: Uint32Array.from({ length: baked.defaultInstanceBlock.u32.length }, () => Math.floor(rng() * 100000)),
      u16: Uint16Array.from({ length: baked.defaultInstanceBlock.u16.length }, () => Math.floor(rng() * 65535)),
      u8: new Uint8Array(baked.defaultInstanceBlock.u8.length),
    }),
  });
  assert.equal(res.comparedPairs, 1000 * baked.patches.length);
  assert.equal(res.blocksByteIdentical, true);
  assert.equal(res.dirtyCoverageIdentical, true);
  assert.equal(PATCH_VALUE_TYPES.F32, 1);
  assert.equal(SEC_STATE_PATCH_DIR, 0x0007);
  assert.equal(SEC_STATE_PATCH_OPS, 0x0008);
});

test('compiler and baker reject invalid offsets, NaN, duplicate stateIds and out-of-range values', () => {
  assert.throws(() => buildIdempotentStatePatches({ color: 'rgb(1,2,3)' }, [
    { stateKey: 'a', stateId: 1, fields: { color: 'rgb(2,3,4)' } },
    { stateKey: 'b', stateId: 1, fields: { color: 'rgb(3,4,5)' } },
  ]), /duplicate stateId/i);

  assert.throws(() => compileAir1Package(buildAir1CompilerInput({
    defaultInstanceBlock: { f32: [0, 0, 0, 0], u32: [0], u16: [0], u8: [] },
    patches: [{ stateId: 1, entries: [{ byteOffset: 2, valueType: 1, value: 1 }], compilerPatches: [{ stateId: 1, dirtyClassMask: 4, patches: [[2, 1, 1]] }] }],
  })), /aligned/i);

  assert.throws(() => compileAir1Package(buildAir1CompilerInput({
    defaultInstanceBlock: { f32: [0], u32: [], u16: [], u8: [] },
    patches: [{ stateId: 1, entries: [{ byteOffset: 0, valueType: 1, value: NaN }], compilerPatches: [{ stateId: 1, dirtyClassMask: 4, patches: [[0, 1, NaN]] }] }],
  })), /NaN/i);
});

test('core runtime modules are browser-safe (no node: imports, no dynamic code construction, LF line endings)', () => {
  const files = [
    'tools/state-baker/state-patch-core.mjs',
    'tools/state-baker/field-plan.mjs',
    'tools/state-baker/browser-collector.mjs',
  ];
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(AUDIT_DIR, rel), 'utf8');
    assert.ok(!raw.includes('\r'), `${rel} must use LF line endings`);
    assert.ok(!/from\s+['"]node:/.test(raw), `${rel} must not import node: builtin modules`);
    assert.ok(!new RegExp(`\\b${['ev', 'al'].join('')}\\s*\\(`).test(raw), `${rel} must not call dynamic eval`);
    assert.ok(!new RegExp(`\\bnew\\s+${'Function'}\\b`).test(raw), `${rel} must not construct dynamic Function`);
  }
});
