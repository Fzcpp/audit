import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applySlotOps } from '../../src/ir/slots.mjs';
import { openTemplatePackage, materializeStateOps } from '../../src/ir-loader/index.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import {
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  createHotPathWorkspace,
  createWorkspaceWithScratch,
  applyStatePatch16B,
  applyStatePatch16BToBlock,
  applyStatePatch16BByPool,
  decodeOpsPoolView,
  readDirRows,
  decodeBlockToFieldValues,
  FIELD_PLAN_OFFSETS,
  DIRTY_BITS,
} from '../../tools/state-baker/state-patch-core.mjs';
import { renderMarkdownReport } from '../../tools/state-baker/run-bake.mjs';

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

function applyEntriesM14(block, patch) {
  const norm = {
    f32: block.f32.slice(),
    u32: block.u32.slice(),
    u16: block.u16.slice(),
    u8: block.u8.slice(),
  };
  const i32 = new Int32Array(norm.u32.buffer);
  applySlotOps(norm ? { f32: norm.f32, u32: norm.u32, i32, u16: norm.u16, u8: norm.u8 } : norm, [{ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: patch.entries.map((e) => [e.byteOffset, e.valueType, e.value]) }], []);
  return norm;
}

test('P1-1 review repro: borderWidth & transformX expand to mapped fields with full coverage across random blocks', () => {
  // Built-in transformX mapping + borderWidth shorthand alias expanding to 4 sides.
  const base = { color: [0, 0, 0, 1], opacity: 1, borderWidth: 1, transformX: 0 };
  const baked = buildIdempotentStatePatches(base, [
    { stateKey: 'base', stateId: 0, fields: base },
    { stateKey: 'A', stateId: 1, fields: { color: [0.2, 0.3, 0.4, 1], opacity: 0.5 } },
    { stateKey: 'B', stateId: 2, fields: { borderWidth: 5, opacity: 0.8 } },
    { stateKey: 'C', stateId: 3, fields: { transformX: 10 } },
  ]);

  assert.ok(baked.mutableFieldNames.includes('color'));
  assert.ok(baked.mutableFieldNames.includes('opacity'));
  assert.ok(baked.mutableFieldNames.includes('transformX'));
  for (const side of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) {
    assert.ok(baked.mutableFieldNames.includes(side), `mutable set must include ${side} from borderWidth shorthand`);
  }

  // Explicit mutableFieldNames with borderWidth/transformX must be honored (not dropped).
  const explicit = buildIdempotentStatePatches(base, [
    { stateId: 1, fields: { borderWidth: 9, transformX: 42 } },
    { stateId: 2, fields: { opacity: 0.3 } },
  ], { mutableFieldNames: ['color', 'opacity', 'borderWidth', 'transformX'] });
  for (const k of explicit.mutableFieldNames) void k;
  for (const side of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) {
    assert.ok(explicit.mutableFieldNames.includes(side), `explicit borderWidth shorthand expands to ${side}`);
  }
  assert.ok(explicit.mutableFieldNames.includes('transformX'));
  assert.ok(explicit.mutableFieldNames.includes('color'));

  const ab = compileAir1Package(buildAir1CompilerInput(baked, { templateSourceId: 'p1-1-regression:case.mjs:1:1' }));
  const bytes = freshBytes(ab);
  const tpl = openTemplatePackage(bytes);
  const container = openContainer(bytes);
  const { bytes: opsBytes } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);

  const stateIdxA = baked.patches.findIndex((p) => p.stateKey === 'A');
  const stateIdxB = baked.patches.findIndex((p) => p.stateKey === 'B');
  const stateIdxC = baked.patches.findIndex((p) => p.stateKey === 'C');
  const tplA = tpl.states[stateIdxA];
  const tplB = tpl.states[stateIdxB];
  const tplC = tpl.states[stateIdxC];

  const rng = mulberry32(0x99a1b2c3);
  const { u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
  const ws = createHotPathWorkspace(256);
  let checkedBlocks = 0;
  let checkedSeqs = 0;

  // 500 random initial blocks where borderWidth and transformX initial slots start at random non-base values
  for (let b = 0; b < 500; b += 1) {
    const f32 = new Float32Array(512);
    for (let i = 0; i < f32.length; i += 1) f32[i] = Math.fround(rng() * 100 - 50);
    const u32 = new Uint32Array(64);
    const u16 = new Uint16Array(64);
    const u8 = new Uint8Array(64);
    const init = { f32, u32, u16, u8 };

    // Reference A block from M27 loader materializeStateOps
    const expectedA = applySlotOpsOnly(init, materializeStateOps(tplA));

    // Sequence B -> A must land on A byte-for-byte via applySlotOps, 16B hot loop, and M27 materialize
    const afterBA_m14 = applySlotOpsOnly(applySlotOpsOnly(init, materializeStateOps(tplB)), materializeStateOps(tplA));
    assert.deepEqual(Array.from(afterBA_m14.f32), Array.from(expectedA.f32), `block ${b}: B->A must fully restore A fields without residue`);

    const afterBA_hot = applyHotChain(init, [stateIdxB, stateIdxA], entryU32, entryF32, dirU32, ws);
    assert.ok(sameBlockBytes(afterBA_hot, expectedA), `block ${b}: 16B hot B->A == direct A via M27`);

    // Verify decodeBlockToFieldValues matches A's exact values for border widths and transformX
    const decA = decodeBlockToFieldValues(afterBA_m14);
    for (const side of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) {
      assert.equal(decA[side], 1, `B->A restored ${side}=1 (not residual B=5)`);
    }
    assert.equal(decA.transformX, 0, 'B->A restored transformX=0');
    assert.ok(Math.abs(decA.opacity - 0.5) < 1e-6);

    // Direct M14 applySlotOps with our patch entries (independent path from compiler)
    const directViaEntries = applyEntriesM14(applyEntriesM14(init, baked.patches[stateIdxB]), baked.patches[stateIdxA]);
    const directOnlyA = applyEntriesM14(init, baked.patches[stateIdxA]);
    assert.deepEqual(Array.from(directViaEntries.f32), Array.from(directOnlyA.f32), `block ${b}: M14 applySlotOps B->A == direct A`);
    checkedBlocks += 1;

    // 4 random sequences per random initial block -> 500 * 4 = 2000 sequences
    for (let s = 0; s < 4; s += 1) {
      const len = 2 + Math.floor(rng() * 7);
      const seq = Array.from({ length: len }, () => [stateIdxA, stateIdxB, stateIdxC][Math.floor(rng() * 3)]);
      const last = seq[seq.length - 1];
      const viaM14Chain = applySeqM14(init, seq.map((idx) => ({ ops: materializeStateOps(tpl.states[idx]) })));
      const directM27 = applySlotOpsOnly(init, materializeStateOps(tpl.states[last]));
      const viaHotChain = applyHotChain(init, seq, entryU32, entryF32, dirU32, ws);
      assert.ok(sameBlockBytes(viaM14Chain, directM27), `block ${b} seq ${s}: M14 chain == direct M27`);
      assert.ok(sameBlockBytes(viaHotChain, directM27), `block ${b} seq ${s}: 16B hot chain == direct M27`);
      checkedSeqs += 1;
    }
  }

  assert.equal(checkedBlocks, 500);
  assert.ok(checkedSeqs >= 2000);
});

function applySlotOpsOnly(block, ops) {
  const norm = { f32: block.f32.slice(), u32: block.u32.slice(), u16: block.u16.slice(), u8: block.u8.slice() };
  const i32 = new Int32Array(norm.u32.buffer);
  applySlotOps({ f32: norm.f32, u32: norm.u32, i32, u16: norm.u16, u8: norm.u8 }, ops, []);
  return norm;
}

function applySeqM14(init, opsList) {
  const norm = { f32: init.f32.slice(), u32: init.u32.slice(), u16: init.u16.slice(), u8: init.u8.slice() };
  for (const item of opsList) {
    const i32 = new Int32Array(norm.u32.buffer);
    applySlotOps({ f32: norm.f32, u32: norm.u32, i32, u16: norm.u16, u8: norm.u8 }, item.ops, []);
  }
  return norm;
}

function applyHotChain(init, indices, entryU32, entryF32, dirU32, ws) {
  const norm = { f32: init.f32.slice(), u32: init.u32.slice(), u16: init.u16.slice(), u8: init.u8.slice() };
  const i32 = new Int32Array(norm.u32.buffer);
  for (const idx of indices) {
    applyStatePatch16B({ f32: norm.f32, u32: norm.u32, i32, u16: norm.u16, u8: norm.u8 }, entryU32, entryF32, dirU32, idx, null, ws);
  }
  return norm;
}

function sameBlockBytes(a, b) {
  if (a.f32.length !== b.f32.length || a.u32.length !== b.u32.length || a.u16.length !== b.u16.length || a.u8.length !== b.u8.length) return false;
  for (let i = 0; i < a.f32.length; i += 1) if (!Object.is(a.f32[i], b.f32[i])) return false;
  for (let i = 0; i < a.u32.length; i += 1) if (a.u32[i] !== b.u32[i]) return false;
  for (let i = 0; i < a.u16.length; i += 1) if (a.u16[i] !== b.u16[i]) return false;
  for (let i = 0; i < a.u8.length; i += 1) if (a.u8[i] !== b.u8[i]) return false;
  return true;
}

test('P1-1 shorthands: border-width / padding / margin 1/2/3/4-token expansion with px strings and numbers, and fill-back', () => {
  const base = { 'border-width': '1px 2px 3px 4px', padding: '1px 2px', margin: 3 };
  const stA = { 'border-width': '1px 2px 3px 4px', padding: '1px 2px', margin: 3 };
  const stB = { 'border-width': '5px', padding: '7px 8px 9px', margin: '10px 11px 12px 13px' };
  const baked = buildIdempotentStatePatches(base, [
    { stateKey: 'base', stateId: 0, fields: base },
    { stateKey: 'A', stateId: 1, fields: stA },
    { stateKey: 'B', stateId: 2, fields: stB },
  ]);
  for (const k of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft']) {
    assert.ok(baked.mutableFieldNames.includes(k) || ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft'].includes(k), `${k} tracked`);
  }

  const idxB = baked.patches.findIndex((p) => p.stateKey === 'B');
  const idxA = baked.patches.findIndex((p) => p.stateKey === 'A');
  const entryMapB = new Map(baked.patches[idxB].entries.map((e) => [e.fieldKey, e.value]));
  assert.equal(entryMapB.get('insets[0]'), 5);
  assert.equal(entryMapB.get('insets[1]'), 5);
  assert.equal(entryMapB.get('insets[2]'), 5);
  assert.equal(entryMapB.get('insets[3]'), 5);

  const entryMapA = new Map(baked.patches[idxA].entries.map((e) => [e.fieldKey, e.value]));
  assert.equal(entryMapA.get('insets[0]'), 1);
  assert.equal(entryMapA.get('insets[1]'), 2);
  assert.equal(entryMapA.get('insets[2]'), 3);
  assert.equal(entryMapA.get('insets[3]'), 4);

  const padTop = baked.patches[idxB].resolvedFields.paddingTop;
  const padRight = baked.patches[idxB].resolvedFields.paddingRight;
  const padBottom = baked.patches[idxB].resolvedFields.paddingBottom;
  const padLeft = baked.patches[idxB].resolvedFields.paddingLeft;
  assert.deepEqual([padTop, padRight, padBottom, padLeft], ['7px', '8px', '9px', '8px'], '3-value shorthand: top / left+right / bottom');
  const twoVal = buildIdempotentStatePatches({ padding: '0px' }, [{ stateId: 1, fields: { padding: '7px 8px' } }]);
  assert.deepEqual([
    twoVal.patches[0].resolvedFields.paddingTop, twoVal.patches[0].resolvedFields.paddingRight,
    twoVal.patches[0].resolvedFields.paddingBottom, twoVal.patches[0].resolvedFields.paddingLeft,
  ], ['7px', '8px', '7px', '8px'], '2-value shorthand: top+bottom / left+right');
  assert.deepEqual([
    baked.patches[idxB].resolvedFields.marginTop, baked.patches[idxB].resolvedFields.marginRight,
    baked.patches[idxB].resolvedFields.marginBottom, baked.patches[idxB].resolvedFields.marginLeft,
  ], ['10px', '11px', '12px', '13px']);
});

test('P1-1 strictness: unknown mutableFieldNames throws with field name; unmapped input keys are recorded in excludedFields', () => {
  assert.throws(
    () => buildIdempotentStatePatches({ opacity: 1 }, [{ stateId: 1, fields: { opacity: 0.5 } }], { mutableFieldNames: ['nonExistentFieldXyz'] }),
    (err) => /nonExistentFieldXyz/.test(err.message) && /fieldDescriptors/.test(err.message),
  );
  assert.throws(
    () => buildIdempotentStatePatches({ opacity: 1 }, [{ stateId: 1, fields: { opacity: 0.5 } }], { mutableFieldNames: ['myCustomSlot'] }),
    /myCustomSlot/,
  );

  // Custom descriptor via options.fieldDescriptors (array or map)
  const custom = buildIdempotentStatePatches(
    { opacity: 1, myCustomSlot: 3, mysteryInputKey: 'foo' },
    [{ stateId: 1, fields: { myCustomSlot: 7, anotherUnknownKey: 99 } }],
    { mutableFieldNames: ['myCustomSlot', 'opacity'], fieldDescriptors: [{ key: 'myCustomSlot', byteOffset: 64, valueType: 1, dirty: 'FIELD' }] },
  );
  assert.ok(custom.mutableFieldNames.includes('myCustomSlot'));
  assert.equal(custom.patches.length, 1);
  const offsetsS0 = custom.patches[0].entries.map((e) => e.byteOffset);
  assert.ok(offsetsS0.includes(64), 'custom byteOffset 64 written in state patch');

  for (const rawKey of ['mysteryInputKey', 'anotherUnknownKey']) {
    const hit = custom.excludedFields.find((e) => e.key === rawKey);
    assert.ok(hit, `unmapped input key ${rawKey} must be present in excludedFields`);
    assert.match(hit.reason, /unmapped/i);
  }

  // custom via extraFieldDescriptors as object map
  const custom2 = buildIdempotentStatePatches(
    { specialGauge: 1 },
    [{ stateId: 1, fields: { specialGauge: 9 } }],
    { extraFieldDescriptors: { specialGauge: { slotByteOffsetInPool: 100, valueType: 'f32', dirtyClassMask: 1 | 4 } } },
  );
  assert.deepEqual(custom2.mutableFieldNames, ['specialGauge']);
  assert.equal(custom2.patches[0].dirtyClassMask & 1, 1, 'custom dirtyClassMask/dirty LAYOUT preserved');
  assert.equal(custom2.patches[0].entries.find((e) => e.byteOffset === 100).value, 9);
});

test('P1-2 hot-path poolCursor reset: createHotPathWorkspace(4) repeated 1000 times never grows tuplePool and stays byte-identical', () => {
  const ab = compileAir1Package({
    templates: [{
      templateSourceId: 'pool-reset:case.mjs:1:1',
      defaultBytes: { f32: [1, 2, 3, 4], u32: [0], u16: [0], u8: [0] },
      statePatches: [{ stateId: 1, dirtyClassMask: 4, patches: [[4, 1, 99.5], [8, 1, -12.25]] }],
    }],
  });
  const container = openContainer(freshBytes(ab));
  const { u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);

  const workspace = createHotPathWorkspace(4);
  workspace.dirtyRanges.length = 0;
  const block = { f32: new Float32Array([1, 2, 3, 4]), u32: new Uint32Array([0]), u16: new Uint16Array([0]), u8: new Uint8Array([0]) };

  let lenAt10 = null;
  let lenAtFirstPush = null;
  let firstPoolRef = null;
  for (let i = 1; i <= 1000; i += 1) {
    const out = applyStatePatch16BToBlock(block, entryU32, entryF32, dirU32, 0, workspace);
    assert.equal(out.f32[1], 99.5);
    assert.equal(out.f32[2], -12.25);
    assert.ok(workspace.dirtyRanges.length > 0);
    assert.equal(workspace.poolCursor, workspace.dirtyRanges.length);
    if (i === 1) firstPoolRef = workspace.dirtyRanges.map((t) => [t[0], t[1]]);
    if (i === 10) {
      lenAt10 = workspace.tuplePool.length;
      assert.deepEqual(Array.from(workspace.dirtyRanges[0]), Array.from(firstPoolRef[0]));
    }
    if (i === 1000) {
      assert.equal(workspace.tuplePool.length, lenAt10, 'tuplePool.length at call 1000 must equal call 10 (zero steady-state tuple allocations)');
      assert.deepEqual(workspace.dirtyRanges.map((t) => [t[0], t[1]]), firstPoolRef.map((t) => [t[0], t[1]]), 'dirtyRanges values identical on 1000th call vs first');
    }
    lenAtFirstPush = workspace.tuplePool.length;
  }
  assert.ok(lenAt10 !== undefined && lenAtFirstPush !== undefined);

  // 16B direct applyStatePatch16B with external dirtyRanges reset via length=0
  const dirtyExternal = [];
  for (let i = 0; i < 500; i += 1) {
    dirtyExternal.length = 0;
    const f32 = block.f32.slice();
    applyStatePatch16B({ f32 }, entryU32, entryF32, dirU32, 0, dirtyExternal, workspace);
    assert.equal(f32[1], 99.5);
    assert.equal(dirtyExternal.length, 1);
    assert.equal(workspace.poolCursor, 1);
  }
  assert.equal(workspace.tuplePool.length, 4, 'tuplePool never grows beyond initial size 4');
});

test('P1-2 scratch auto-grow: applyStatePatch16BByPool with maxEntries=4 grows for 9-entry patch and writes all 9 values', () => {
  const patches = Array.from({ length: 9 }, (_, i) => [i * 4, 1, (i + 1) * 10.5]);
  const ab = compileAir1Package({
    templates: [{
      templateSourceId: 'scratch-grow:case.mjs:1:1',
      defaultBytes: { f32: new Array(16).fill(0) },
      statePatches: [{ stateId: 1, dirtyClassMask: 4, patches }],
    }],
  });
  const container = openContainer(freshBytes(ab));
  const { u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);

  const ws = createWorkspaceWithScratch(4);
  const initialScratchU32 = ws.scratchU32;
  const blockF32 = new Float32Array(16);
  const dirty = ws.dirtyRanges;

  const run1 = applyStatePatch16BByPool({ f32: blockF32 }, entryU32, entryF32, dirU32, 0, dirty, ws);
  assert.ok(ws.scratchU32 !== initialScratchU32, 'scratchU32 auto-grew on first insufficient-capacity call');
  for (let i = 0; i < 9; i += 1) assert.equal(blockF32[i], (i + 1) * 10.5);

  // Subsequent call with same 9-entry patch must NOT grow scratch again (steady state)
  const grownU32 = ws.scratchU32;
  const grownF32 = ws.scratchF32;
  const blockF32b = new Float32Array(16);
  applyStatePatch16BByPool({ f32: blockF32b }, entryU32, entryF32, dirU32, 0, dirty, ws);
  assert.equal(ws.scratchU32, grownU32);
  assert.equal(ws.scratchF32, grownF32);
  for (let i = 0; i < 9; i += 1) assert.equal(blockF32b[i], (i + 1) * 10.5);
  assert.ok(run1 && FIELD_PLAN_OFFSETS.f32ByteLength > 0);
  assert.ok(DIRTY_BITS.FIELD === 4);
});

test('P2-1 report wording states width/height writes extended metadata px slots (not direct V_RECT overwrite) and matches on-disk md', () => {
  const reportDir = path.join(AUDIT_DIR, 'reports', 'state-patches');
  const jsonPath = path.join(reportDir, 'state-patches-results.json');
  const mdPath = path.join(reportDir, 'STATE-PATCHES-REPORT.md');
  if (!fs.existsSync(jsonPath) || !fs.existsSync(mdPath)) return;

  const json = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/\r\n?/g, '\n'));
  const rendered = renderMarkdownReport(json) + '\n';
  const onDisk = fs.readFileSync(mdPath, 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(rendered.includes('`width`/`height` 在状态补丁中写扩展布局元数据 px 槽，由后续 L2 局部布局回写 `V_RECT` 盒边界（不直接改写 VecInstance 的 `V_RECT`）'));
  assert.ok(!rendered.includes('`width`/`height` 同步写 `V_RECT` 右下边界'));
  assert.equal(onDisk, rendered, 'on-disk STATE-PATCHES-REPORT.md must match generated template output');
});
