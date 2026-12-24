import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applySlotOps, mergeDirtyRanges } from '../../src/ir/slots.mjs';
import { openTemplatePackage, materializeStateOps } from '../../src/ir-loader/index.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import {
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  applyBakedPatchToBlock,
  applyStatePatch16B,
  applyStatePatch16BToBlock,
  decodeOpsPoolView,
  readDirRows,
  createM14StatePatchRunner,
  blocksByteIdentical,
  normalizeInstanceBlock,
} from '../../tools/state-baker/state-patch-core.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORT_AIR1_DIR = path.join(AUDIT_DIR, 'reports', 'state-patches', 'air1');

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

function applyTupleOpsToBlock(block, entries) {
  const norm = normalizeInstanceBlock(block);
  applySlotOps(
    { f32: norm.f32, u32: norm.u32, u16: norm.u16, u8: norm.u8 },
    [{ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: entries }],
    [],
  );
  return norm;
}

test('counterexample: chain-difference patches leave residual fields and depend on path, idempotent patches do not', () => {
  const base = {
    'border-top-color': 'rgb(10, 20, 30)',
    color: 'rgb(200, 200, 200)',
    opacity: '1',
    transform: 'none',
  };
  const stA = { 'border-top-color': 'rgb(50, 60, 70)', color: 'rgb(200, 200, 200)', opacity: '0.8', transform: 'none' };
  const stB = { 'border-top-color': 'rgb(50, 60, 70)', color: 'rgb(10, 255, 10)', opacity: '0.5', transform: 'none' };
  const stC = { 'border-top-color': 'rgb(200, 10, 10)', color: 'rgb(200, 200, 200)', opacity: '1', transform: 'matrix(1, 0, 0, 1, 0, -5)' };

  // CSS case: A->B changes border color, B->C changes color only; jumping A->C with chain diff B->C leaves B's border color.
  const diffEntriesBetween = (fromF, toF) => {
    const out = [];
    const keys = new Set([...Object.keys(fromF), ...Object.keys(toF)]);
    for (const k of keys) {
      const av = fromF[k] !== undefined ? fromF[k] : base[k];
      const bv = toF[k] !== undefined ? toF[k] : base[k];
      if (av === bv) continue;
      if (k === 'border-top-color') {
        const m = bv.match(/\d+/g).map(Number);
        out.push([48, 1, m[0] / 255], [52, 1, m[1] / 255], [56, 1, m[2] / 255]);
      }
      if (k === 'color') {
        const m = bv.match(/\d+/g).map(Number);
        out.push([208, 1, m[0] / 255], [212, 1, m[1] / 255], [216, 1, m[2] / 255]);
      }
    }
    return out;
  };

  const initBase = applyBakedPatchToBlock(buildIdempotentStatePatches(base, [{ stateId: 0, fields: base }]).defaultInstanceBlock, buildIdempotentStatePatches(base, [{ stateId: 0, fields: base }]).patches[0]);
  const naiveDiffBC = diffEntriesBetween(stB, stC);
  const naiveAfterA_then_diffBC = applyTupleOpsToBlock(applyTupleOpsToBlock(initBase, buildIdempotentStatePatches(base, [{ stateId: 1, fields: stA }], { mutableFieldNames: ['border-top-color'] }).patches[0].entries), naiveDiffBC);
  const naiveDirectToC = applyTupleOpsToBlock(initBase, diffEntriesBetween(base, stC));
  assert.notDeepEqual(Array.from(naiveAfterA_then_diffBC.f32), Array.from(naiveDirectToC.f32), 'chain diff A->B->C via diff(B,C) on A leaves residual B border-color');
  assert.ok(naiveAfterA_then_diffBC.f32[48] < 0.3, 'borderTop red channel still holds A value ~0.196 instead of C value 0.784');

  // Now prove buildIdempotentStatePatches produces full mutable-field coverage and order independence.
  const baked = buildIdempotentStatePatches(base, [
    { stateKey: 'base', stateId: 0, fields: base },
    { stateKey: 'A', stateId: 1, fields: stA },
    { stateKey: 'B', stateId: 2, fields: stB },
    { stateKey: 'C', stateId: 3, fields: stC },
  ]);
  assert.deepEqual(baked.mutableFieldNames.slice().sort(), ['borderTopColor', 'color', 'opacity', 'transform']);

  const initial = baked.defaultInstanceBlock;
  for (const patch of baked.patches) {
    assert.equal(patch.entries.length, 15, 'every patch covers all RGBA components of 2 mutable colors (8) + opacity (1) + transform affine (6) = 15');
    const direct = applyBakedPatchToBlock(initial, patch);
    for (const other of baked.patches) {
      const viaOther = applyBakedPatchToBlock(applyBakedPatchToBlock(initial, other), patch);
      assert.ok(blocksByteIdentical(direct, viaOther), `order independence ${other.stateKey} -> ${patch.stateKey}`);
    }
  }
});

test('5000+ random state sequences per synthetic game template: path independence across M14 applySlotOps and 16B hot loop', () => {
  const rng = mulberry32(0x50505001);
  const templates = [
    {
      name: 'clash-like',
      base: {
        color: 'rgb(238, 246, 252)', 'background-color': 'rgba(10, 16, 25, 0.9)',
        'border-top-color': 'rgb(104, 134, 160)', 'border-left-color': 'rgb(104, 134, 160)',
        opacity: '1', transform: 'none', 'transform-origin': '60px 80px',
        width: '120px', height: '160px', 'border-top-width': '2px', 'border-left-width': '2px',
        display: 'block', 'z-index': 'auto', 'font-weight': '400',
      },
      variants: [
        { 'border-top-color': 'rgb(240, 163, 60)', 'border-left-color': 'rgb(240, 163, 60)' },
        { 'border-top-color': 'rgb(176, 92, 255)', 'border-left-color': 'rgb(176, 92, 255)' },
        { 'border-top-color': 'rgb(255, 233, 163)', 'border-left-color': 'rgb(255, 233, 163)', transform: 'matrix(1, 0, 0, 1, 0, -3)', 'z-index': '5' },
        { opacity: '0.48', 'font-weight': '700' },
        { opacity: '0.72', 'font-weight': '700', 'z-index': '4' },
      ],
    },
    {
      name: 'boxhead-like',
      base: {
        color: 'rgb(125, 135, 150)', 'background-color': 'rgba(21, 24, 30, 1)',
        'border-top-color': 'rgb(42, 48, 58)', 'border-left-color': 'rgb(42, 48, 58)',
        opacity: '1', transform: 'matrix(1, 0, 0, 1, 0, 0)', 'transform-origin': '40px 20px',
        width: '80px', height: '36px', 'border-top-width': '1px', 'border-left-width': '1px',
        paddingTop: '6px', paddingLeft: '14px', display: 'flex', 'z-index': 'auto', 'font-weight': '600',
      },
      variants: [
        { color: 'rgb(255, 198, 41)', 'border-top-color': 'rgb(255, 198, 41)', 'font-weight': '700' },
        { 'background-color': 'rgba(255, 198, 41, 1)', color: 'rgb(20, 17, 10)', 'border-top-width': '2px', 'border-left-width': '2px' },
        { opacity: '0.6', transform: 'matrix(1, 0, 0, 1, 0, 1)' },
        { display: 'none', 'z-index': '10' },
      ],
    },
  ];

  for (const t of templates) {
    const states = [{ stateKey: 'base', stateId: 0, fields: t.base }];
    t.variants.forEach((v, i) => states.push({ stateKey: `v${i}`, stateId: i + 1, fields: v }));
    // Add combination states (Cartesian-like pairwise combinations) so stateId set includes cross combinations:
    t.variants.forEach((v, i) => states.push({ stateKey: `v${i}-z`, stateId: 100 + i, fields: { ...v, opacity: String(0.4 + i * 0.1) } }));
    const baked = buildIdempotentStatePatches(t.base, states);
    const ab = compileAir1Package(buildAir1CompilerInput(baked, { templateSourceId: `${t.name}:test.mjs:1:1` }));
    const bytes = new Uint8Array(ab);
    const tpl = openTemplatePackage(bytes);
    const container = openContainer(bytes);
    const { bytes: opsBytes, u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
    const { dirU32 } = readDirRows(container);
    const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);

    const ws = { pool: Array.from({ length: 256 }, () => [0, 0]), dirtyRanges: [], poolCursor: 0 };
    let checkedSeqs = 0;
    let applySteps = 0;
    for (let s = 0; s < 5000; s += 1) {
      const len = 2 + Math.floor(rng() * 9);
      const chainM14 = normalizeInstanceBlock(tpl.defaultBytes);
      const chainHot = normalizeInstanceBlock(tpl.defaultBytes);
      const directLoader = normalizeInstanceBlock(tpl.defaultBytes);
      let lastIdx = 0;
      for (let step = 0; step < len; step += 1) {
        lastIdx = Math.floor(rng() * baked.patches.length);
        m14.apply(chainM14, lastIdx, []);
        applyStatePatch16B({ f32: chainHot.f32, u32: chainHot.u32, i32: new Int32Array(chainHot.u32.buffer), u16: chainHot.u16, u8: chainHot.u8 }, entryU32, entryF32, dirU32, lastIdx, null, ws);
        applySteps += 1;
      }
      const targetTplState = tpl.states[lastIdx];
      const dRef = [];
      applySlotOps({ f32: directLoader.f32, u32: directLoader.u32, u16: directLoader.u16, u8: directLoader.u8 }, materializeStateOps(targetTplState), dRef);
      const directHot = normalizeInstanceBlock(tpl.defaultBytes);
      applyStatePatch16B({ f32: directHot.f32, u32: directHot.u32, i32: new Int32Array(directHot.u32.buffer), u16: directHot.u16, u8: directHot.u8 }, entryU32, entryF32, dirU32, lastIdx, null, ws);

      assert.ok(blocksByteIdentical(chainM14, directLoader), `${t.name} seq ${s}: chain M14 != direct M27 materializeStateOps`);
      assert.ok(blocksByteIdentical(chainHot, directHot), `${t.name} seq ${s}: chain hot != direct hot`);
      assert.ok(blocksByteIdentical(chainHot, directLoader), `${t.name} seq ${s}: hot != M27 loader oracle`);
      assert.ok(mergeDirtyRanges(dRef).every((r) => r.end > r.start || r[1] > r[0]));
      checkedSeqs += 1;
    }
    assert.ok(checkedSeqs >= 5000);
    assert.ok(applySteps > 5000 * 3);
  }
});

test('committed Chrome-collected AIR1 packages round-trip through M27 and pass >=5000 random sequences each', (t) => {
  if (!fs.existsSync(REPORT_AIR1_DIR)) {
    t.skip('reports/state-patches/air1 not generated yet; run tools/state-baker/run-bake.mjs --mode remote to generate');
    return;
  }
  const files = fs.readdirSync(REPORT_AIR1_DIR).filter((f) => f.endsWith('.air1.bin')).sort();
  assert.ok(files.length >= 2, 'expected baked AIR1 fixture packages committed under reports/state-patches/air1');

  const rng = mulberry32(0xabcdef50);
  for (const file of files) {
    const raw = fs.readFileSync(path.join(REPORT_AIR1_DIR, file));
    const bytes = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const tpl = openTemplatePackage(bytes);
    const container = openContainer(bytes);
    const { bytes: opsBytes, u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
    const { dirU32 } = readDirRows(container);
    const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);
    const ws = { pool: Array.from({ length: 256 }, () => [0, 0]), dirtyRanges: [], poolCursor: 0 };

    assert.equal(tpl.defaultBytes.f32.byteLength > 0, true);
    for (let s = 0; s < 5000; s += 1) {
      const len = 1 + Math.floor(rng() * 8);
      const a = normalizeInstanceBlock(tpl.defaultBytes);
      const b = normalizeInstanceBlock(tpl.defaultBytes);
      let last = 0;
      for (let k = 0; k < len; k += 1) {
        last = Math.floor(rng() * tpl.states.length);
        m14.apply(a, last, []);
        applyStatePatch16B({ f32: b.f32, u32: b.u32, i32: new Int32Array(b.u32.buffer), u16: b.u16, u8: b.u8 }, entryU32, entryF32, dirU32, last, null, ws);
      }
      const direct = normalizeInstanceBlock(tpl.defaultBytes);
      const dLoader = [];
      applySlotOps({ f32: direct.f32, u32: direct.u32, u16: direct.u16, u8: direct.u8 }, materializeStateOps(tpl.states[last]), dLoader);
      assert.ok(blocksByteIdentical(a, direct), `${file} seq ${s}: M14 chain vs direct loader`);
      assert.ok(blocksByteIdentical(b, direct), `${file} seq ${s}: 16B hot chain vs direct loader`);
    }
  }
});
