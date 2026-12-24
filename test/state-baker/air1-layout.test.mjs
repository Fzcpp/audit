import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileAir1Package, verifyCompiledPackage } from '../../tools/compiler/compile-templates.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { openTemplatePackage } from '../../src/ir-loader/index.mjs';
import { readF32, readI32, readU16, readU32 } from '../../src/ir/bytes.mjs';
import {
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STATE_PATCH_DIR as DIR_T,
  DIRTY_BITS,
  decodeOpsPoolView,
  readDirRows,
  decodePatchEntriesAt,
  poolKeyForValueType,
  normalizeValueTypeCode,
} from '../../tools/state-baker/state-patch-core.mjs';
import { POOL_FOR_VALUE_TYPE, BPE_FOR_VALUE_TYPE } from '../../tools/state-baker/field-plan.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('SEC_STATE_PATCH_DIR / SEC_STATE_PATCH_OPS strides, 16B alignment, entryOffsetInOpsPool and DIRTY_CLASS bits', () => {
  const base = {
    'background-color': 'rgba(10, 20, 30, 1)', opacity: '1',
    width: '100px', height: '120px', 'border-top-width': '2px', 'z-index': 'auto', color: 'rgb(1, 2, 3)',
  };
  const perState = [
    { stateKey: 's10', stateId: 10, fields: { 'background-color': 'rgba(200, 100, 50, 0.5)', opacity: '0.75' } },
    { stateKey: 's11', stateId: 11, fields: { width: '140px', height: '120px' } },
    { stateKey: 's12', stateId: 12, fields: { 'border-top-width': '4px', 'z-index': '7' } },
    { stateKey: 's13', stateId: 13, fields: { 'z-index': '9' } },
  ];
  const baked = buildIdempotentStatePatches(base, perState);
  const input = buildAir1CompilerInput(baked, { templateSourceId: 'layout-test:case.mjs:1:1' });
  const bytes = toFreshBuffer(compileAir1Package(input));
  const container = openContainer(bytes);
  const verified = verifyCompiledPackage(bytes);

  const dirSec = container.sectionByType(SEC_STATE_PATCH_DIR);
  const opsSec = container.sectionByType(SEC_STATE_PATCH_OPS);
  assert.ok(dirSec && opsSec, 'SEC_STATE_PATCH_DIR (0x0007) and SEC_STATE_PATCH_OPS (0x0008) must be emitted');
  assert.equal(dirSec.elementStride, 16);
  assert.equal(opsSec.elementStride, 16);
  assert.equal(dirSec.elementCount, perState.length);
  assert.equal(dirSec.byteLength, perState.length * 16);
  assert.equal(opsSec.byteLength % 16, 0);
  assert.equal(opsSec.byteLength, opsSec.elementCount * 16);
  assert.equal(container.hasSection(0x0009), false, 'SEC_STATE_PATCH_VALUES 0x0009 is reserved and must not be emitted');

  const { dirU32, rows } = readDirRows(container);
  assert.equal(dirU32.length, perState.length * 4);

  let cursorBytes = 0;
  for (let i = 0; i < perState.length; i += 1) {
    const [entryOffset, entryCount, dirtyMask, flags] = rows[i];
    assert.equal(entryOffset, cursorBytes, `patch ${i} entryOffsetInOpsPool exact byte offset`);
    assert.equal(entryOffset % 16, 0, `patch ${i} 16B aligned`);
    assert.equal(entryOffset % 4, 0);
    assert.equal(dirtyMask & ~7, 0, 'dirtyClassMask must not have bits outside L/G/F');
    assert.equal(flags, 0);
    assert.ok(entryOffset + entryCount * 16 <= opsSec.byteLength);
    cursorBytes += entryCount * 16;
  }
  assert.equal(cursorBytes, opsSec.byteLength, 'ops pool byte length equals exact sum of patch entry bytes');

  // Verify decoded entry encoding: word0 offset, word1 valueType, value at +8, high bytes zero.
  const { bytes: opsBytes, u32: opsU32, f32: opsF32 } = decodeOpsPoolView(container);
  const floatView = new Float32Array(opsBytes.buffer, opsBytes.byteOffset, opsBytes.byteLength / 4);

  for (let i = 0; i < perState.length; i += 1) {
    const [start, count] = rows[i];
    const entries = decodePatchEntriesAt(opsBytes, start, count);
    assert.equal(entries.length, count);
    assert.equal(entries.length, baked.patches[i].entries.length);
    for (let j = 0; j < count; j += 1) {
      const pos = start + j * 16;
      const w = pos >> 2;
      const [off, vt, val] = entries[j];
      assert.equal(readU32(opsBytes, pos), off);
      assert.equal(opsU32[w], off);
      assert.equal(opsU32[w + 1], vt);
      assert.ok(vt >= 1 && vt <= 6);
      if (vt === 1) {
        assert.equal(readF32(opsBytes, pos + 8), Math.fround(val));
        assert.equal(floatView[w + 2], Math.fround(val));
        assert.equal(opsU32[w + 3], 0);
      } else if (vt === 4) {
        assert.equal(readU16(opsBytes, pos + 8), val);
        assert.equal(readU32(opsBytes, pos + 12), 0);
        assert.equal(opsBytes[pos + 10], 0);
        assert.equal(opsBytes[pos + 11], 0);
      } else {
        assert.equal(readU32(opsBytes, pos + 12), 0, 'word3 reserved slot must be 0');
      }
    }
  }

  // Because §7.3 mandates full mutable-field union coverage in EVERY patch of the template,
  // when width/borderWidth/zIndex are mutable in the union, every patch writes them and carries L|G|F.
  const maskOf = (stateId) => dirRowsMask(rows, baked.patches, stateId);
  for (const sp of baked.patches) {
    const m = maskOf(sp.stateId);
    assert.ok((m & DIRTY_BITS.LAYOUT) !== 0, `full-coverage patch containing mutable width must carry LAYOUT bit (state ${sp.stateId})`);
    assert.notEqual(m, DIRTY_BITS.FIELD, 'LAYOUT-containing patch must never be mislabeled as pure FIELD');
  }

  // Component where only FIELD-only properties (color/opacity) are mutable: dirtyClassMask must be pure FIELD (4).
  const fieldOnlyBaked = buildIdempotentStatePatches(
    { 'background-color': 'rgb(10, 20, 30)', opacity: '1', width: '100px', 'z-index': 'auto' },
    [
      { stateKey: 'a', stateId: 1, fields: { 'background-color': 'rgb(40, 50, 60)' } },
      { stateKey: 'b', stateId: 2, fields: { opacity: '0.5' } },
    ],
  );
  assert.deepEqual(fieldOnlyBaked.mutableFieldNames.sort(), ['backgroundColor', 'opacity']);
  assert.equal(fieldOnlyBaked.patches[0].dirtyClassMask, DIRTY_BITS.FIELD);

  // Component where only zIndex varies -> pure GEOM (2).
  const geomOnlyBaked = buildIdempotentStatePatches(
    { color: 'rgb(1, 2, 3)', 'z-index': 'auto' },
    [{ stateId: 1, fields: { 'z-index': '7' } }],
  );
  assert.equal(geomOnlyBaked.patches[0].dirtyClassMask, DIRTY_BITS.GEOM);

  // Template with only GEOM zIndex + FIELD opacity mutable -> G|F = 6 (no LAYOUT).
  const geomFieldBaked = buildIdempotentStatePatches(
    { color: 'rgb(1, 2, 3)', 'z-index': 'auto', opacity: '1' },
    [
      { stateId: 1, fields: { 'z-index': '7' } },
      { stateId: 2, fields: { opacity: '0.5' } },
    ],
  );
  assert.equal(geomFieldBaked.patches[0].dirtyClassMask, DIRTY_BITS.GEOM | DIRTY_BITS.FIELD);

  // M27 loader must decode cleanly and agree with DIRTY_CLASS and entries
  const tpl = openTemplatePackage(bytes);
  assert.equal(tpl.states.length, perState.length);
  for (let i = 0; i < perState.length; i += 1) {
    assert.equal(tpl.states[i].stateId, perState[i].stateId);
    assert.equal(tpl.states[i].dirtyClassMask, baked.patches[i].dirtyClassMask);
    assert.equal(tpl.states[i].opsByteOffset % 16, 0);
    assert.equal(tpl.states[i].opsByteLength, tpl.states[i].entryCount * 16);
    assert.deepEqual(tpl.states[i].entries.map((e) => [e[0], e[1], e[2]]), rows.length ? decodePatchEntriesAt(opsBytes, rows[i][0], rows[i][1]) : []);
  }
  assert.equal(verified.valid, true);
  assert.ok(POOL_FOR_VALUE_TYPE && BPE_FOR_VALUE_TYPE && poolKeyForValueType(4) === 'u16' && normalizeValueTypeCode('i16') === 6);
});

function dirRowsMask(rows, patches, stateId) {
  const idx = patches.findIndex((p) => p.stateId === stateId);
  return rows[idx][2];
}

function toFreshBuffer(source) {
  const view = source instanceof Uint8Array ? source : new Uint8Array(source);
  const out = new Uint8Array(view.byteLength);
  out.set(view);
  return out;
}

test('DIRTY_CLASS explicit LAYOUT override on color-only patch encodes bit0 and never pure FIELD', () => {
  const base = { color: 'rgb(10, 20, 30)' };
  const baked = buildIdempotentStatePatches(base, [{ stateKey: 's', stateId: 1, fields: { color: 'rgb(99, 88, 77)' } }], {
    dirtyClassByField: { color: 'LAYOUT|FIELD' },
  });
  assert.equal(baked.patches[0].dirtyClassMask & 1, 1);
  assert.notEqual(baked.patches[0].dirtyClassMask, 4);
});

test('all valueTypes 1..6 encode into exact 16B slots via compileAir1Package and round-trip via M27 loader', () => {
  const input = {
    templates: [{
      templateSourceId: 'vt-all:case.mjs:1:1',
      defaultBytes: { f32: [1, 2, 3, 4], u32: [1, 2, 3, 4], u16: [1, 2, 3, 4], u8: [1, 2, 3, 4] },
      statePatches: [{
        stateId: 77,
        dirtyClassMask: 4,
        patches: [
          [0, 1, 3.14159265],
          [4, 1, -0.125],
          [0, 2, 0xdeadbeef],
          [4, 3, -1234567],
          [0, 4, 0xabcd],
          [2, 6, -12345],
          [1, 5, 254],
        ],
      }],
    }],
  };
  const bytes = toFreshBuffer(compileAir1Package(input));
  const container = openContainer(bytes);
  const ops = container.viewU8(container.sectionByType(SEC_STATE_PATCH_OPS).index);
  const f32View = new Float32Array(ops.buffer, ops.byteOffset, ops.byteLength / 4);
  assert.equal(ops.byteLength, 7 * 16);
  assert.equal(ops.byteLength % 16, 0);

  assert.equal(readU32(ops, 0), 0);
  assert.equal(readU32(ops, 4), 1);
  assert.equal(readF32(ops, 8), Math.fround(3.14159265));
  assert.equal(f32View[2], Math.fround(3.14159265));
  assert.equal(readU32(ops, 12), 0);

  assert.equal(readU32(ops, 16), 4);
  assert.equal(readU32(ops, 16 + 4), 1);
  assert.equal(readU32(ops, 3 * 16), 4);
  assert.equal(readU32(ops, 3 * 16 + 4), 3);
  assert.equal(readI32(ops, 3 * 16 + 8), -1234567);
  assert.equal(readU32(ops, 3 * 16 + 12), 0);

  assert.equal(readU16(ops, 4 * 16 + 8), 0xabcd);
  assert.equal(readU32(ops, 4 * 16 + 12), 0);
  assert.ok(readU16(ops, 4 * 16 + 10) === 0);

  assert.equal(ops[5 * 16 + 8], (-12345) & 0xff); // low byte of two's-complement -12345
  assert.equal(readU16(ops, 5 * 16 + 8), (-12345) & 0xffff);
  assert.equal(readU32(ops, 5 * 16 + 12), 0);
  assert.equal(ops[6 * 16 + 8], 254);
  assert.equal(readU32(ops, 6 * 16 + 12), 0);

  const tpl = openTemplatePackage(bytes);
  assert.deepEqual(tpl.states[0].entries, [
    [0, 1, Math.fround(3.14159265)],
    [4, 1, -0.125],
    [0, 2, 0xdeadbeef],
    [4, 3, -1234567],
    [0, 4, 0xabcd],
    [2, 6, -12345],
    [1, 5, 254],
  ]);
  assert.ok(DIR_T === SEC_STATE_PATCH_DIR);
});

test('committed AIR1 packages in reports/state-patches obey 16B alignment and loader roundtrip', (t) => {
  const air1Dir = path.join(AUDIT_DIR, 'reports', 'state-patches', 'air1');
  if (!fs.existsSync(air1Dir)) {
    t.skip('air1 reports directory not present');
    return;
  }
  const files = fs.readdirSync(air1Dir).filter((f) => f.endsWith('.air1.bin'));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const raw = fs.readFileSync(path.join(air1Dir, f));
    const bytes = new Uint8Array(raw.length);
    bytes.set(raw);
    const c = openContainer(bytes);
    const dir = c.sectionByType(0x0007);
    const ops = c.sectionByType(0x0008);
    assert.equal(dir.elementStride, 16, f);
    assert.equal(ops.elementStride, 16, f);
    assert.equal(ops.byteLength, ops.elementCount * 16, f);
    const dirU32 = c.viewU32(dir.index);
    let prevEnd = 0;
    for (let i = 0; i < dir.elementCount; i += 1) {
      const off = dirU32[i * 4];
      const cnt = dirU32[i * 4 + 1];
      assert.equal(off, prevEnd, `${f} dir[${i}] contiguous exact byte offset`);
      assert.equal(off % 16, 0);
      assert.ok((dirU32[i * 4 + 2] & ~7) === 0);
      prevEnd = off + cnt * 16;
    }
    assert.equal(prevEnd, ops.byteLength);
    assert.doesNotThrow(() => openTemplatePackage(bytes));
  }
});
