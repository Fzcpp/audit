// KT26: kernel-only verification of render-plan core `buildPlan` item packing
// and ordering against the committed `crates/audit-core/dist/audit_core.wasm`.
//
// Exercises `createRenderPlanCoreAdapter` from `src/air-runtime/render-plan-core.mjs`
// (the production Rust kernel/facade/adapter path) plus direct `air_render_*`
// export calls with manual ptr/len memory staging. No JS planner oracle,
// retired JS value parser, `resolver.mjs` or `StyleResolver` is imported
// anywhere in this file: every expected value below is a literal computed
// from CSS spec semantics (z-index paint order, opacity accumulation,
// transform percent/origin resolution, glyph/text-run color inheritance,
// gradient table rows, pseudo ::before/::after ordering, clip geometry and
// blend group markers).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { INSTANCE_ATTRIBS } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const V5_MODULE = new WebAssembly.Module(V5_WASM);
const VP = Object.freeze({ width: 200, height: 120, dpr: 1 });
const EPS = 1e-4;
const CLIP_PATH_FLAG = 128;

function instantiateCore() {
  const instance = new WebAssembly.Instance(V5_MODULE, {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return {
    core: { exports: exportsObj, memory: instance.exports.memory },
    exportsObj,
    memory: instance.exports.memory,
    instance,
  };
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);
function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

function close(actual, expected, label) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  const diff = Math.abs(actual - expected);
  const tol = EPS * Math.max(1, Math.abs(expected));
  assert.ok(diff <= tol, `${label}: expected ~${expected}, got ${actual} (diff ${diff} > ${tol})`);
}

function closeArray(actual, expected, label) {
  assert.ok(actual !== null && actual !== undefined, `${label}: array missing`);
  assert.equal(actual.length, expected.length, `${label}: array length`);
  for (let i = 0; i < expected.length; i += 1) close(actual[i], expected[i], `${label}[${i}]`);
}

function instFields(instances, index) {
  const base = index * 44;
  const out = {};
  for (const attr of INSTANCE_ATTRIBS) {
    out[attr.name] = Array.from(instances.slice(base + attr.offsetFloats, base + attr.offsetFloats + attr.size));
  }
  return out;
}

function expectInstance(instances, index, expected, label) {
  const fields = instFields(instances, index);
  for (const key of Object.keys(expected)) {
    closeArray(fields[key], expected[key], `${label}.${key}`);
  }
}

function styleRow(fields, paint = {}) {
  const row = encodeStyleRecordV2(fields);
  row[86] = paint.borderStyle ?? 0;
  row[87] = paint.visibility ?? 0;
  const bg = paint.bgColor ?? [0, 0, 0, 0];
  const color = paint.color ?? [0, 0, 0, 1];
  const borderColor = paint.borderColor ?? [0, 0, 0, 1];
  const radius = paint.radius ?? [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bg[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  for (const [word, value] of Object.entries(paint.refs ?? {})) row[Number(word)] = value >>> 0;
  if (paint.rev2 !== undefined) {
    row[0] = 2;
    row[126] = paint.rev2 >>> 0;
  }
  for (const [word, value] of Object.entries(paint.word ?? {})) row[Number(word)] = value >>> 0;
  return row;
}

function element(nodeId, parent = null, extra = {}) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: parent,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
    ...extra,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function textNode(nodeId, parent, content = 'Hi') {
  const node = {
    nodeType: 3,
    nodeId,
    tagName: '#TEXT',
    parentNode: parent,
    childNodes: [],
    textContent: content,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  parent.childNodes.push(node);
  return node;
}

function runBuild(core, input) {
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    return adapter.buildPlan(input);
  } finally {
    adapter.dispose();
  }
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RenderPlanCoreError,
      `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.ok(check(err), `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 1. Committed dist surface + adapter binding probes
// ---------------------------------------------------------------------------

test('KT26 T1: dist committed core binds as ABI 5 render-plan core with exact export surface', () => {
  const { core, exportsObj, instance } = instantiateCore();
  assert.deepEqual(WebAssembly.Module.imports(V5_MODULE), [], 'dist has zero imports');
  const entries = WebAssembly.Module.exports(V5_MODULE);
  const fns = entries.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(entries.length, 322, '322 module exports = 321 functions + memory');
  assert.equal(fns.length, 321, '321 function exports');
  assert.ok(entries.some((e) => e.kind === 'memory' && e.name === 'memory'));
  assert.deepEqual(
    entries.filter((e) => e.kind === 'global').map((e) => e.name).sort(),
    [],
  );
  assert.equal(Object.keys(instance.exports).length, 322);
  assert.equal(exportsObj.air_core_abi_version(), 5);
  assert.equal(exportsObj.air_core_capabilities(), 0x7ffffffe);
  assert.equal(exportsObj.air_render_abi_version(), 3);
  assert.ok(fns.some((name) => name.startsWith('air_style_extras_')), 'M591 extras present');

  const adapter = createRenderPlanCoreAdapter(core);
  try {
    assert.equal(Object.isFrozen(adapter), true, 'adapter is frozen');
    const info = adapter.describe();
    assert.equal(Object.isFrozen(info), true, 'describe() result is frozen');
    assert.equal(info.schema, 'render-plan-core/1');
    assert.equal(info.mode, 'core');
    assert.equal(info.namespace, 'render');
    assert.equal(info.abiVersion, 3);
    assert.equal(info.coreAbiVersion, 5);
    assert.equal(info.capabilities, 0x7ffffffe);
    assert.equal(info.requiredExportCount, 55);
    assert.equal(info.handoffAvailable, true);
    assert.equal(info.s2dAvailable, true);
    assert.equal(info.s2eAvailable, true);
    assert.equal(info.disposed, false);
    // Additive feature flags ride non-enumerable own properties.
    for (const flag of [
      's2fAvailable', 's2iAvailable', 'clipRefboxAvailable', 'styleRefboxMapAvailable',
      'filterMatrixAvailable', 'bgGeometryAvailable', 'filterStepMatrixAvailable', 'bgConicAvailable',
    ]) {
      assert.equal(info[flag], true, `${flag} detected on dist`);
      assert.equal(Object.prototype.propertyIsEnumerable.call(info, flag), false, `${flag} non-enumerable`);
    }
    assert.equal(adapter.hasCapability(0x8), true, 'RENDER bit');
    assert.equal(adapter.hasCapability(0x800), true, 'RENDER_EXT bit');
    assert.equal(adapter.hasCapability(0x40000000), true, 'STYLE_INLINE_PARSE bit');
    assert.equal(adapter.hasCapability(0), false);
    assert.equal(adapter.hasCapability(-1), false);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. z-index paint ordering and root item/instance packing
// ---------------------------------------------------------------------------

test('KT26 T1: buildPlan orders z-index negative/zero/positive siblings and packs root instance fields', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const a = element(2, root); // z-index 2
  const b = element(3, root); // z-index -1
  const c = element(4, root); // z-index 0
  const d = element(5, root); // z-index 1
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.2, 0.3, 0.4, 1] })],
    [a, styleRow({ display: 'block', opacity: 1, zIndex: 2 }, { bgColor: [1, 0, 0, 1] })],
    [b, styleRow({ display: 'block', opacity: 1, zIndex: -1 }, { bgColor: [0, 1, 0, 1] })],
    [c, styleRow({ display: 'block', opacity: 1, zIndex: 0 }, { bgColor: [0, 0, 1, 1] })],
    [d, styleRow({ display: 'block', opacity: 1, zIndex: 1 }, { bgColor: [1, 1, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [a, { x: 1, y: 1, width: 10, height: 10 }],
    [b, { x: 2, y: 2, width: 10, height: 10 }],
    [c, { x: 3, y: 3, width: 10, height: 10 }],
    [d, { x: 4, y: 4, width: 10, height: 10 }],
  ]);
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 0);
  assert.equal(res.mode, 'kernel');
  assert.equal(res.planVersion, 1);
  assert.equal(res.itemCount, 5);
  // Paint order: root, negative z (b=3), zero z (c=4), positive z ascending (d=5 z=1, a=2 z=2).
  assert.deepEqual(res.items.map((it) => it.nodeId), [1, 3, 4, 5, 2]);
  assert.deepEqual(res.items.map((it) => it.role), ['background', 'background', 'background', 'background', 'background']);
  closeArray(res.items[0].rect, [0, 0, 200, 120], 'root.rect');
  closeArray(res.items[0].color, [0.2, 0.3, 0.4, 1], 'root.color');
  closeArray(res.items[1].rect, [2, 2, 10, 10], 'b.rect');
  closeArray(res.items[4].rect, [1, 1, 10, 10], 'a.rect');
  closeArray(res.items[4].color, [1, 0, 0, 1], 'a.color');

  assert.equal(res.instanceCount, 5);
  expectInstance(res.instances, 0, {
    aPosSize: [0, 0, 200, 120],
    aMatLoc1: [1, 0, 0, 1],
    aMatLoc2: [0, 0, 0, 0],
    aRadius: [0, 0, 0, 0],
    aColor: [0.2, 0.3, 0.4, 1],
    aParams: [1, 0, -1, 0],
    aExtra: [0, 0, 0, 0],
    aBorderColor: [0, 0, 0, 0],
    aClipRect: [0, 0, -1, 0],
    aUVRect: [0, 0, 1, 1],
    aRadiusY: [0, 0, 0, 0],
  }, 'root instance');
  assert.deepEqual(res.batches, [{
    firstInstance: 0, instanceCount: 5, kind: 1, texturePage: 0,
    hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 880,
  }]);
  assert.deepEqual(Array.from(res.drawItems), [0, 1, 2, 3, 4]);
  assert.equal(res.drawItemCount, 5);
  assert.equal(res.itemInstanceRangeCount, 5);
  assert.equal(res.itemInstanceRangeStride, 2);
  assert.deepEqual(Array.from(res.itemInstanceRanges), [0, 1, 1, 1, 2, 1, 3, 1, 4, 1]);
  assert.equal(res.packed.instanceStream, 'kernel-expanded');
  assert.equal(res.packed.instanceCount, 5);
  assert.equal(res.packed.strideFloats, 44);
  assert.equal(res.packed.floatLength, 220);
  assert.equal(res.packed.byteLength, 880);
});

// ---------------------------------------------------------------------------
// 3. Nested opacity, per-side border expansion and radius packing
// ---------------------------------------------------------------------------

test('KT26 T1: nested opacity multiplies and non-uniform border expands into fill + 4 per-side strip instances', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const card = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 0.5 }, { bgColor: [1, 0, 0, 1] })],
    [card, styleRow(
      {
        display: 'block', opacity: 0.5,
        borderTopWidth: 2, borderRightWidth: 4, borderBottomWidth: 6, borderLeftWidth: 8,
      },
      {
        bgColor: [0.2, 0.4, 0.6, 0.8],
        borderStyle: 1,
        borderColor: [0.1, 0.2, 0.3, 0.4],
        radius: [3, 6, 9, 12],
      },
    )],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.equal(res.itemCount, 2);
  // Accumulated opacity: root 0.5; card 0.5 * 0.5 = 0.25.
  closeArray(res.items[0].color, [1, 0, 0, 0.5], 'root color');
  close(res.items[0].opacity, 0.5, 'root opacity');
  closeArray(res.items[1].color, [0.2, 0.4, 0.6, 0.2], 'card bg color * 0.25');
  closeArray(res.items[1].borderColor, [0.1, 0.2, 0.3, 0.1], 'card border color * 0.25');
  closeArray(res.items[1].radius, [3, 6, 9, 12], 'card radius');
  close(res.items[1].borderWidth, 8, 'card borderWidth max side');
  closeArray(res.items[1].extra, [8, 0, 0, 0], 'card extra');
  closeArray(res.items[1].borderWidths, [2, 4, 6, 8], 'card per-side widths');
  close(res.items[1].opacity, 0.25, 'card opacity');

  // Per-side solid borders expand item 1 into fill + top/bottom/left/right strips.
  assert.equal(res.instanceCount, 6);
  assert.deepEqual(Array.from(res.itemInstanceRanges), [0, 1, 1, 5]);
  expectInstance(res.instances, 0, {
    aPosSize: [0, 0, 200, 120], aColor: [1, 0, 0, 0.5], aParams: [1, 0, -1, 0], aClipRect: [0, 0, -1, 0],
  }, 'root instance');
  expectInstance(res.instances, 1, {
    aPosSize: [10, 20, 100, 40],
    aRadius: [3, 6, 9, 12],
    aRadiusY: [3, 6, 9, 12],
    aColor: [0.2, 0.4, 0.6, 0.2],
    aParams: [1, 0, -1, 0],
    aExtra: [0, 0, 0, 0],
    aBorderColor: [0.1, 0.2, 0.3, 0.1],
  }, 'card fill instance');
  // top strip: [x, y, w, topW] = [10, 20, 100, 2], radii [tl, tr, 0, 0]
  expectInstance(res.instances, 2, {
    aPosSize: [10, 20, 100, 2],
    aRadius: [3, 6, 0, 0],
    aColor: [0.1, 0.2, 0.3, 0.1],
    aBorderColor: [0, 0, 0, 0],
  }, 'top strip');
  // bottom strip: [x, y + h - bottomW, w, bottomW] = [10, 54, 100, 6], radii [0, 0, br, bl]
  expectInstance(res.instances, 3, {
    aPosSize: [10, 54, 100, 6],
    aRadius: [0, 0, 9, 12],
    aColor: [0.1, 0.2, 0.3, 0.1],
  }, 'bottom strip');
  // left strip: [x, y + topW, leftW, h - topW - bottomW] = [10, 22, 8, 32]
  expectInstance(res.instances, 4, {
    aPosSize: [10, 22, 8, 32],
    aRadius: [0, 0, 0, 0],
    aColor: [0.1, 0.2, 0.3, 0.1],
  }, 'left strip');
  // right strip: [x + w - rightW, y + topW, rightW, sideH] = [106, 22, 4, 32]
  expectInstance(res.instances, 5, {
    aPosSize: [106, 22, 4, 32],
    aRadius: [0, 0, 0, 0],
    aColor: [0.1, 0.2, 0.3, 0.1],
  }, 'right strip');
  assert.deepEqual(res.batches, [{
    firstInstance: 0, instanceCount: 6, kind: 1, texturePage: 0,
    hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 1056,
  }]);
});

// ---------------------------------------------------------------------------
// 4. Solid uniform border packing
// ---------------------------------------------------------------------------

test('KT26 T1: solid uniform border packs into one combined background item with border slots', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const rows = new Map([
    [root, styleRow(
      {
        display: 'block', opacity: 1,
        borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
      },
      {
        bgColor: [0.2, 0.3, 0.4, 1],
        borderStyle: 1,
        borderColor: [0.1, 0.2, 0.3, 0.4],
        radius: [3, 6, 9, 12],
      },
    )],
  ]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 60 }]]);
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.equal(res.itemCount, 1);
  const item = res.items[0];
  assert.equal(item.kind, 1);
  assert.equal(item.role, 'background');
  assert.equal(item.roleCode, 1);
  closeArray(item.rect, [0, 0, 100, 60], 'item.rect');
  closeArray(item.color, [0.2, 0.3, 0.4, 1], 'item.color');
  closeArray(item.borderColor, [0.1, 0.2, 0.3, 0.4], 'item.borderColor');
  closeArray(item.radius, [3, 6, 9, 12], 'item.radius');
  close(item.borderWidth, 2, 'item.borderWidth');
  closeArray(item.extra, [2, 0, 0, 0], 'item.extra');
  assert.equal(item.borderWidths, null);
  assert.equal(item.aExtra, null);
  assert.equal(item.borderStyle, null);
  closeArray(item.matrix, [1, 0, 0, 1, 0, 0], 'item.matrix');

  assert.equal(res.instanceCount, 1);
  expectInstance(res.instances, 0, {
    aPosSize: [0, 0, 100, 60],
    aMatLoc1: [1, 0, 0, 1],
    aMatLoc2: [0, 0, 0, 0],
    aRadius: [3, 6, 9, 12],
    aColor: [0.2, 0.3, 0.4, 1],
    aParams: [1, 0, -1, 0],
    aExtra: [2, 0, 0, 0],
    aBorderColor: [0.1, 0.2, 0.3, 0.4],
    aClipRect: [0, 0, -1, 0],
    aUVRect: [0, 0, 1, 1],
    aRadiusY: [3, 6, 9, 12],
  }, 'solid border instance');
});

// ---------------------------------------------------------------------------
// 5. Dashed / dotted border packing (aExtra pattern + uvRect side widths)
// ---------------------------------------------------------------------------

test('KT26 T1: dashed and dotted borders encode border pattern in aExtra and side widths in aUVRect', () => {
  const { core } = instantiateCore();
  // Dashed + background + non-uniform widths -> background role, widths in uvRect.
  const rootA = element(1);
  const rowsA = new Map([
    [rootA, styleRow(
      {
        display: 'block', opacity: 1,
        borderTopWidth: 2, borderRightWidth: 4, borderBottomWidth: 6, borderLeftWidth: 8,
      },
      {
        bgColor: [0.5, 0.5, 0.5, 1],
        borderStyle: 2,
        borderColor: [1, 0.5, 0, 1],
        radius: [2, 2, 2, 2],
      },
    )],
  ]);
  const boxesA = new Map([[rootA, { x: 0, y: 0, width: 100, height: 60 }]]);
  const resA = runBuild(core, {
    root: rootA,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rowsA.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxesA.get(n) || null,
  });
  const dash = resA.items[0];
  assert.equal(dash.role, 'background');
  assert.equal(dash.borderStyle, 2);
  closeArray(dash.extra, [8, 0, 0, 0], 'dash extra');
  closeArray(dash.aExtra, [8, 2, 0, 0], 'dash aExtra [borderWidth, pattern]');
  closeArray(dash.uvRect, [2, 4, 6, 8], 'dash uvRect carries per-side widths');
  assert.equal(dash.borderWidths, null);
  expectInstance(resA.instances, 0, {
    aPosSize: [0, 0, 100, 60],
    aRadius: [2, 2, 2, 2],
    aColor: [0.5, 0.5, 0.5, 1],
    aParams: [1, 0, -1, 0],
    aExtra: [8, 2, 0, 0],
    aBorderColor: [1, 0.5, 0, 1],
    aUVRect: [2, 4, 6, 8],
    aRadiusY: [2, 2, 2, 2],
  }, 'dashed instance');

  // Uniform dotted border without background -> border-only role, zero uvRect sentinel.
  const rootB = element(1);
  const rowsB = new Map([
    [rootB, styleRow(
      {
        display: 'block', opacity: 1,
        borderTopWidth: 3, borderRightWidth: 3, borderBottomWidth: 3, borderLeftWidth: 3,
      },
      {
        bgColor: [0, 0, 0, 0],
        borderStyle: 3,
        borderColor: [1, 0, 0, 1],
      },
    )],
  ]);
  const boxesB = new Map([[rootB, { x: 0, y: 0, width: 100, height: 60 }]]);
  const resB = runBuild(core, {
    root: rootB,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rowsB.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxesB.get(n) || null,
  });
  const dotted = resB.items[0];
  assert.equal(dotted.role, 'border');
  assert.equal(dotted.roleCode, 2);
  assert.equal(dotted.borderStyle, 3);
  closeArray(dotted.extra, [3, 0, 0, 0], 'dotted extra');
  closeArray(dotted.aExtra, [3, 3, 0, 0], 'dotted aExtra');
  closeArray(dotted.uvRect, [0, 0, 0, 0], 'uniform dotted uvRect sentinel');
  closeArray(dotted.color, [0, 0, 0, 0], 'dotted transparent fill');
  expectInstance(resB.instances, 0, {
    aPosSize: [0, 0, 100, 60],
    aRadius: [0, 0, 0, 0],
    aColor: [0, 0, 0, 0],
    aParams: [1, 0, -1, 0],
    aExtra: [3, 3, 0, 0],
    aBorderColor: [1, 0, 0, 1],
    aUVRect: [0, 0, 0, 0],
    aRadiusY: [0, 0, 0, 0],
  }, 'dotted instance');
});

// ---------------------------------------------------------------------------
// 6. Transform matrix, origin and percent-translate resolution
// ---------------------------------------------------------------------------

function transformScene(matrix, originX, originY, pct = {}) {
  const root = element(1);
  const child = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [child, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], refs: { 110: 1 } })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [child, { x: 20, y: 30, width: 100, height: 80 }],
  ]);
  const sideTables = createSideTables();
  sideTables.transforms.push({
    matrix,
    originX,
    originY,
    originZ: { unit: 0, value: 0 },
    translatePercentX: pct.px ?? 0,
    translatePercentY: pct.py ?? 0,
    translatePercentCrossX: pct.cx ?? 0,
    translatePercentCrossY: pct.cy ?? 0,
    perspective: { unit: 0, value: 0 },
  });
  return {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: sideTables,
    layoutOf: (n) => boxes.get(n) || null,
  };
}

test('KT26 T1: transform matrix, px/percent origin and percent-translate coefficients resolve to concrete f32 values', () => {
  const { core } = instantiateCore();
  // Matrix [2, 0, 0, 3, 5, 6] with px origin (12, 8).
  const pxRes = runBuild(core, transformScene([2, 0, 0, 3, 5, 6], { unit: 1, value: 12 }, { unit: 1, value: 8 }));
  assert.equal(pxRes.itemCount, 2);
  closeArray(pxRes.items[0].matrix, [1, 0, 0, 1, 0, 0], 'root identity matrix');
  closeArray(pxRes.items[1].matrix, [2, 0, 0, 3, 5, 6], 'child matrix');
  closeArray(pxRes.items[1].originPx, [12, 8], 'child px origin');
  assert.deepEqual(pxRes.itemMatrices[0], { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] });
  assert.deepEqual(pxRes.itemMatrices[1], { matrix: [2, 0, 0, 3, 5, 6], origin: [12, 8] });
  expectInstance(pxRes.instances, 1, {
    aPosSize: [20, 30, 100, 80],
    aMatLoc1: [2, 0, 0, 3],
    aMatLoc2: [5, 6, 12, 8],
    aColor: [1, 0, 0, 1],
    aParams: [1, 0, -1, 0],
  }, 'px-origin transform instance');

  // Percent origin 50% / 25% on a 100x80 box -> [50, 20].
  const pctOriginRes = runBuild(core, transformScene([2, 0, 0, 3, 5, 6], { unit: 2, value: 50 }, { unit: 2, value: 25 }));
  closeArray(pctOriginRes.items[1].matrix, [2, 0, 0, 3, 5, 6], 'pct-origin matrix');
  closeArray(pctOriginRes.items[1].originPx, [50, 20], 'pct-origin px');
  expectInstance(pctOriginRes.instances, 1, {
    aMatLoc1: [2, 0, 0, 3],
    aMatLoc2: [5, 6, 50, 20],
  }, 'percent-origin transform instance');

  // Percent translate: tx += (tx% * W + cx% * H) / 100, ty += (cy% * W + ty% * H) / 100.
  // W=100, H=80: tx = 5 + (10*100 + 5*80)/100 = 5 + 14 = 19; ty = 6 + (2.5*100 + 20*80)/100 = 6 + 18.5 = 24.5.
  const pctRes = runBuild(core, transformScene([2, 0, 0, 3, 5, 6], { unit: 0, value: 0 }, { unit: 0, value: 0 }, { px: 10, py: 20, cx: 5, cy: 2.5 }));
  closeArray(pctRes.items[1].matrix, [2, 0, 0, 3, 19, 24.5], 'percent-translate matrix');
  assert.equal(pctRes.items[1].originPx, undefined, 'no origin token -> originPx omitted');
  expectInstance(pctRes.instances, 1, {
    aMatLoc1: [2, 0, 0, 3],
    aMatLoc2: [19, 24.5, 0, 0],
  }, 'percent-translate instance');

  // Identity matrix + percent translate: [1, 0, 0, 1, 14, 18.5].
  const idRes = runBuild(core, transformScene([1, 0, 0, 1, 0, 0], { unit: 0, value: 0 }, { unit: 0, value: 0 }, { px: 10, py: 20, cx: 5, cy: 2.5 }));
  closeArray(idRes.items[1].matrix, [1, 0, 0, 1, 14, 18.5], 'identity percent-translate matrix');
});

// ---------------------------------------------------------------------------
// 7. Glyph item packing, run color inheritance and texture batches
// ---------------------------------------------------------------------------

test('KT26 T1: glyph items inherit run color, scale alpha by accumulated opacity and batch by texture page', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const card = element(2, root);
  const text = textNode(3, card, 'Hi');
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [card, styleRow({ display: 'block', opacity: 0.5 }, { bgColor: [1, 0, 0, 1], color: [0.25, 0.5, 0.75, 1] })],
    [text, styleRow({ display: 'block', opacity: 1 }, { color: [0.25, 0.5, 0.75, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [card, { x: 10, y: 10, width: 100, height: 40 }],
    [text, { x: 12, y: 12, width: 50, height: 14 }],
  ]);
  const textRunsProvider = () => ({
    runs: [{
      text: 'Hi',
      rect: [12, 12, 40, 14],
      color: [1, 0.5, 0.25, 1],
      glyphs: [
        { rect: [12, 12, 10, 12], uvs: [0, 0, 0.5, 0.5], textureRef: 2 },
        { rect: [22, 12, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [0.2, 0.4, 0.6, 1], textureRef: 2 },
      ],
    }],
  });
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
    textRunsProvider,
  });
  assert.equal(res.itemCount, 4);
  assert.deepEqual(res.items.map((it) => `${it.role}:${it.nodeId}`), [
    'background:1', 'background:2', 'glyph:3', 'glyph:3',
  ]);
  const g0 = res.items[2];
  const g1 = res.items[3];
  assert.equal(g0.kind, 5);
  assert.equal(g0.roleCode, 3);
  closeArray(g0.rect, [12, 12, 10, 12], 'glyph0 rect');
  // Glyph 0 has no own color -> inherits run color [1, 0.5, 0.25, 1]; alpha * card opacity 0.5.
  closeArray(g0.color, [1, 0.5, 0.25, 0.5], 'glyph0 inherited color');
  closeArray(g0.glyphUvs, [0, 0, 0.5, 0.5], 'glyph0 uvs');
  close(g0.textureRef, 2, 'glyph0 textureRef');
  close(g0.texOrAtlasPage, 2, 'glyph0 texOrAtlasPage');
  close(g0.opacity, 0.5, 'glyph0 opacity');
  // Glyph 1 carries its own color [0.2, 0.4, 0.6, 1], alpha * 0.5.
  closeArray(g1.color, [0.2, 0.4, 0.6, 0.5], 'glyph1 own color');
  closeArray(g1.glyphUvs, [0.5, 0, 1, 0.5], 'glyph1 uvs');
  closeArray(g1.rect, [22, 12, 10, 12], 'glyph1 rect');

  expectInstance(res.instances, 2, {
    aPosSize: [12, 12, 10, 12],
    aMatLoc1: [1, 0, 0, 1],
    aMatLoc2: [0, 0, 0, 0],
    aRadius: [0, 0, 0, 0],
    aColor: [1, 0.5, 0.25, 0.5],
    aParams: [5, 2, -1, 0],
    aExtra: [0, 0, 0, 0],
    aBorderColor: [0, 0, 0, 0],
    aClipRect: [0, 0, -1, 0],
    aUVRect: [0, 0, 0.5, 0.5],
    aRadiusY: [0, 0, 0, 0],
  }, 'glyph0 instance');
  expectInstance(res.instances, 3, {
    aPosSize: [22, 12, 10, 12],
    aColor: [0.2, 0.4, 0.6, 0.5],
    aParams: [5, 2, -1, 0],
    aUVRect: [0.5, 0, 1, 0.5],
  }, 'glyph1 instance');

  // Batch grouping merges by texture page: boxes on page 0, glyphs on page 2.
  assert.deepEqual(res.batches, [
    {
      firstInstance: 0, instanceCount: 2, kind: 1, texturePage: 0,
      hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 352,
    },
    {
      firstInstance: 2, instanceCount: 2, kind: 5, texturePage: 2,
      hasGradient: false, hasClipPath: false, byteOffset: 352, byteLength: 352,
    },
  ]);
  // Plan mirrors: boxes (item rows) and textRuns (glyph stream index).
  assert.deepEqual(res.plan.boxes.map((b) => `${b.nodeId}:${b.itemIndex}`), ['1:0', '2:1']);
  assert.equal(res.plan.textRuns.length, 1);
  assert.deepEqual(res.plan.textRuns[0], {
    text: 'Hi', rect: [12, 12, 40, 14], glyphCount: 2, source: 'air', instanceIndex: 2, nodeId: 3,
  });
});

// ---------------------------------------------------------------------------
// 8. Linear gradient item packing and gradient table rows
// ---------------------------------------------------------------------------

test('KT26 T1: linear gradient emits kind-2 item with angle/stop slots and a concrete gradient table', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.2, 0.2, 0.2, 1], refs: { 108: 1 } })],
  ]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 80 }]]);
  const sideTables = createSideTables();
  sideTables.gradients.push({
    kind: 1,
    angle: { unit: 1, value: 45 },
    center: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: [
      { offset: { unit: 2, value: 0 }, color: [1, 0, 0, 1] },
      { offset: { unit: 2, value: 50 }, color: [0, 1, 0, 1] },
      { offset: { unit: 2, value: 100 }, color: [0, 0, 1, 1] },
    ],
  });
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: sideTables,
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.equal(res.itemCount, 1);
  const item = res.items[0];
  assert.equal(item.kind, 2);
  assert.equal(item.role, 'gradient');
  assert.equal(item.roleCode, 4);
  closeArray(item.rect, [0, 0, 100, 80], 'gradient rect');
  closeArray(item.color, [1, 0, 0, 1], 'gradient color = first stop');
  closeArray(item.extra, [45, 0, 3, 0], 'gradient extra = [angle, stopBase, stopCount, bw]');
  close(item.auxHandle, 0, 'gradient auxHandle slot 0');
  closeArray(item.matrix, [1, 0, 0, 1, 0, 0], 'gradient matrix');
  assert.ok(res.gradTable, 'gradient table present');
  assert.equal(res.gradTable.width, 16);
  assert.equal(res.gradTable.height, 1);
  assert.equal(res.gradTable.stopCount, 3);
  assert.equal(res.gradTable.usedTexels, 6);
  assert.equal(res.gradTable.texelsPerStop, 2);
  assert.equal(res.gradTable.floatsPerStop, 8);
  assert.equal(res.gradTable.version, 1);
  closeArray(Array.from(res.gradTable.data.slice(0, 24)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 1, 0, 1, 0.5, 0, 0, 0,
    0, 0, 1, 1, 1, 0, 0, 0,
  ], 'gradient table stops');

  expectInstance(res.instances, 0, {
    aPosSize: [0, 0, 100, 80],
    aMatLoc1: [1, 0, 0, 1],
    aColor: [1, 0, 0, 1],
    aParams: [2, 0, 0, 0],
    aExtra: [45, 0, 3, 0],
    aClipRect: [0, 0, -1, 0],
    aUVRect: [0, 0, 1, 1],
  }, 'gradient instance');
  assert.deepEqual(res.batches, [{
    firstInstance: 0, instanceCount: 1, kind: 2, texturePage: 0,
    hasGradient: true, hasClipPath: false, byteOffset: 0, byteLength: 176,
  }]);
});

// ---------------------------------------------------------------------------
// 9. Pseudo ::before/::after paint order and pseudo-content placeholder
// ---------------------------------------------------------------------------

test('KT26 T1: pseudo ::before/::after items wrap real children and pseudo-content placeholder carries content metadata', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const card = element(2, root);
  const real = element(3, card);
  const after = element(4, card);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [card, styleRow({ display: 'block', opacity: 0.5 }, { bgColor: [0.1, 0.2, 0.3, 1], color: [0.25, 0.5, 0.75, 1] })],
    [real, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
    [after, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 1, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [card, { x: 10, y: 10, width: 100, height: 40 }],
    [real, { x: 15, y: 15, width: 20, height: 20 }],
    [after, { x: 40, y: 15, width: 20, height: 20 }],
  ]);
  const pBefore = styleRow({ display: 'block', opacity: 0.5, fontSize: 20 }, { bgColor: [1, 0, 1, 1], color: [0.25, 0.5, 0.75, 1] });
  const pAfter = styleRow({ display: 'block', opacity: 0.5, fontSize: 20 }, { bgColor: [0, 1, 1, 1], color: [0.25, 0.5, 0.75, 1] });
  const pseudoElements = [
    {
      originNode: card,
      pseudo: '::before',
      styleRecordV2: pBefore,
      layoutBox: { x: 5, y: 5, w: 15, h: 8 },
      content: 'B',
      runs: [{
        text: 'B',
        rect: [5, 5, 10, 12],
        color: [0.2, 0.4, 0.6, 1],
        glyphs: [{ rect: [5, 5, 8, 10], uvs: [0, 0, 1, 1], textureRef: 4 }],
      }],
    },
    {
      originNode: card,
      pseudo: '::after',
      styleRecordV2: pAfter,
      layoutBox: { x: 20, y: 20, w: 30, h: 10 },
      content: 'A',
    },
  ];
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
    pseudoElements,
  });
  // Order: root, card, ::before box, ::before glyph, real child, after child, ::after box, ::after placeholder.
  assert.equal(res.itemCount, 8);
  assert.deepEqual(res.items.map((it) => `${it.role}:${it.nodeId}:${it.pseudo ?? '-'}`), [
    'background:1:-',
    'background:2:-',
    'background:2:::before',
    'glyph:2:::before',
    'background:3:-',
    'background:4:-',
    'background:2:::after',
    'pseudo-content:2:::after',
  ]);
  const beforeBox = res.items[2];
  closeArray(beforeBox.rect, [5, 5, 15, 8], '::before box rect');
  closeArray(beforeBox.color, [1, 0, 1, 0.25], '::before bg color * 0.25');
  close(beforeBox.opacity, 0.25, '::before opacity');
  const beforeGlyph = res.items[3];
  assert.equal(beforeGlyph.kind, 5);
  closeArray(beforeGlyph.rect, [5, 5, 8, 10], '::before glyph rect');
  closeArray(beforeGlyph.color, [0.2, 0.4, 0.6, 0.25], '::before glyph color * 0.25');
  close(beforeGlyph.textureRef, 4, '::before glyph textureRef');
  closeArray(beforeGlyph.glyphUvs, [0, 0, 1, 1], '::before glyph uvs');
  const placeholder = res.items[7];
  assert.equal(placeholder.kind, 1);
  assert.equal(placeholder.role, 'pseudo-content');
  assert.equal(placeholder.roleCode, 8);
  assert.equal(placeholder.placeholder, true);
  assert.equal(placeholder.pseudo, '::after');
  assert.equal(placeholder.text, 'A');
  close(placeholder.fontSize, 20, 'placeholder fontSize');
  close(placeholder.letterSpacing, 0, 'placeholder letterSpacing');
  closeArray(placeholder.rect, [20, 20, 30, 10], 'placeholder rect');
  closeArray(placeholder.color, [0.25, 0.5, 0.75, 0.25], 'placeholder color * 0.25');
  close(placeholder.opacity, 0.25, 'placeholder opacity');

  // Batches: 3 boxes page 0, 1 glyph page 4, 4 boxes page 0.
  assert.deepEqual(res.batches, [
    { firstInstance: 0, instanceCount: 3, kind: 1, texturePage: 0, hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 528 },
    { firstInstance: 3, instanceCount: 1, kind: 5, texturePage: 4, hasGradient: false, hasClipPath: false, byteOffset: 528, byteLength: 176 },
    { firstInstance: 4, instanceCount: 4, kind: 1, texturePage: 0, hasGradient: false, hasClipPath: false, byteOffset: 704, byteLength: 704 },
  ]);
  assert.deepEqual(res.plan.textRuns, [{
    text: 'B', rect: [5, 5, 10, 12], glyphCount: 1, source: 'air', instanceIndex: 3, nodeId: 2, pseudo: '::before',
  }]);
  assert.deepEqual(Array.from(res.drawItems), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(res.stats.pseudoNodes, 2);
});

// ---------------------------------------------------------------------------
// 10. Visibility / display pruning
// ---------------------------------------------------------------------------

test('KT26 T1: display:none prunes subtree; visibility hidden/collapse skips own box while visible child paints', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const dn = element(2, root);
  const dnChild = element(3, dn);
  const hid = element(4, root);
  const hidChild = element(5, hid);
  const col = element(6, root);
  const vis = element(7, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [dn, styleRow({ display: 'none', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
    [dnChild, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 0, 1, 1] })],
    [hid, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1], visibility: 1 })],
    [hidChild, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 1, 1], visibility: 0 })],
    [col, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1], visibility: 2 })],
    [vis, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 1, 0, 1], visibility: 0 })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [dn, { x: 0, y: 0, width: 10, height: 10 }],
    [dnChild, { x: 1, y: 1, width: 5, height: 5 }],
    [hid, { x: 10, y: 10, width: 10, height: 10 }],
    [hidChild, { x: 11, y: 11, width: 5, height: 5 }],
    [col, { x: 20, y: 20, width: 10, height: 10 }],
    [vis, { x: 30, y: 30, width: 10, height: 10 }],
  ]);
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.deepEqual(res.items.map((it) => it.nodeId), [1, 5, 7]);
  assert.deepEqual(res.items.map((it) => it.role), ['background', 'background', 'background']);
  closeArray(res.items[1].color, [0, 1, 1, 1], 'visible child of hidden parent color');
  closeArray(res.items[2].rect, [30, 30, 10, 10], 'visible sibling rect');
});

// ---------------------------------------------------------------------------
// 11. Clip-path geometry: item flags/aux slot + clip table + batch flag
// ---------------------------------------------------------------------------

test('KT26 T1: clip-path inset resolves against the laid-out box into item CLIP_PATH flag, clip slot and clip table', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const child = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [child, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], refs: { 111: 1 } })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [child, { x: 10, y: 10, width: 100, height: 80 }],
  ]);
  const sideTables = createSideTables();
  const axis = { kind: 0, keyword: 0, unit: 0, value: 0 };
  sideTables.clipShapes.push({
    kind: 2,
    fillRule: 0,
    points: [],
    insetTop: { unit: 1, value: 5 },
    insetRight: { unit: 1, value: 5 },
    insetBottom: { unit: 1, value: 5 },
    insetLeft: { unit: 1, value: 5 },
    roundHorizontal: [],
    roundVertical: [],
    radius: axis,
    radiusX: axis,
    radiusY: axis,
    positionX: axis,
    positionY: axis,
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 100,
    refBoxH: 80,
  });
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: sideTables,
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.equal(res.itemCount, 2);
  assert.equal(res.items[0].flags & CLIP_PATH_FLAG, 0);
  close(res.items[0].auxHandle, -1, 'unclipped root auxHandle');
  assert.equal(res.items[1].flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG);
  close(res.items[1].auxHandle, 0, 'clipped child clip slot 0');
  // Inset 5px on box [10, 10, 100, 80] -> [15, 15, 90, 70].
  assert.ok(res.clipTable, 'clip table present');
  assert.equal(res.clipTable.width, 129);
  assert.equal(res.clipTable.height, 1);
  assert.equal(Math.round(res.clipTable.data[0]), 2, 'inset clip kind 2');
  closeArray(Array.from(res.clipTable.data.slice(4, 8)), [15, 15, 90, 70], 'inset clip rect');
  expectInstance(res.instances, 1, {
    aPosSize: [10, 10, 100, 80],
    aParams: [1, 0, 0, 128],
    aClipRect: [0, 0, -1, 0],
  }, 'clipped instance');
  assert.equal(res.batches.length, 1);
  assert.equal(res.batches[0].hasClipPath, true);
  assert.equal(res.batches[0].instanceCount, 2);
});

// ---------------------------------------------------------------------------
// 12. Blend group markers and draw-view remap
// ---------------------------------------------------------------------------

test('KT26 T1: mix-blend-mode group emits open/close markers, group descriptor and draw-plan remap', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const blended = element(2, root);
  const plain = element(3, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    // Rev2 extras word 126: mixBlendMode multiply (code 1) | isolation isolate (1 << 5).
    [blended, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], rev2: 1 | (1 << 5) })],
    [plain, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [blended, { x: 10, y: 10, width: 50, height: 30 }],
    [plain, { x: 70, y: 10, width: 50, height: 30 }],
  ]);
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.equal(res.stats.blendNonDefaultRows, 1);
  assert.equal(res.itemCount, 5);
  assert.deepEqual(res.items.map((it) => `${it.role}:${it.nodeId}`), [
    'background:1', 'group-open:2', 'background:2', 'group-close:2', 'background:3',
  ]);
  const openMarker = res.items[1];
  const closeMarker = res.items[3];
  assert.equal(openMarker.kind, 9);
  assert.equal(openMarker.roleCode, 11);
  assert.equal(closeMarker.kind, 9);
  assert.equal(closeMarker.roleCode, 12);
  for (const marker of [openMarker, closeMarker]) {
    close(marker.groupId, 0, 'marker groupId');
    assert.equal(marker.blendMode, 'multiply');
    assert.equal(marker.mixBlendMode, 'multiply');
    assert.equal(marker.isolation, 'isolate');
    assert.equal(marker.isolated, true);
    closeArray(marker.rect, [10, 10, 50, 30], 'marker rect');
    closeArray(marker.uvRect, [0, 0, 1, 1], 'marker uvRect');
  }
  assert.equal(openMarker.groupBoundary, 'open');
  assert.equal(closeMarker.groupBoundary, 'close');
  close(openMarker.itemStart, 2, 'group itemStart');
  close(openMarker.itemEnd, 3, 'group itemEnd');
  assert.equal(res.groupCount, 1);
  assert.deepEqual(res.groups, [{
    groupId: 0,
    nodeId: 2,
    openItemIndex: 1,
    closeItemIndex: 3,
    itemStart: 2,
    itemEnd: 3,
    bounds: [10, 10, 50, 30],
    rect: [10, 10, 50, 30],
    radius: [0, 0, 0, 0],
    opacity: 1,
    blendMode: 'multiply',
    mixBlendMode: 'multiply',
    isolation: 'isolate',
    isolated: true,
  }]);
  // Group markers are excluded from the draw map: drawItems = [0, 2, 4].
  assert.deepEqual(Array.from(res.drawItems), [0, 2, 4]);
  assert.equal(res.drawItemCount, 3);
  assert.deepEqual(res.drawPlan.items.map((it) => `${it.role}:${it.nodeId}`), [
    'background:1', 'background:2', 'background:3',
  ]);
  assert.deepEqual(res.drawPlan.groups, res.plan.groups);
  assert.equal(res.packed.instanceCount, 5);
  assert.equal(res.drawPacked.instanceCount, 3);
  // Mixed-kind batch (group markers kind 9 + boxes kind 1) reports kind -1 (0xffffffff).
  assert.deepEqual(Array.from(res.batchWords), [0, 5, 0xffffffff, 0, 0, 0, 0, 880]);
  assert.deepEqual(res.batches, [{
    firstInstance: 0, instanceCount: 5, kind: -1, texturePage: 0,
    hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 880,
  }]);
  expectInstance(res.instances, 1, {
    aPosSize: [10, 10, 50, 30],
    aColor: [1, 1, 1, 1],
    aParams: [9, 0, -1, 0],
    aUVRect: [0, 0, 1, 1],
  }, 'group-open marker instance');
  expectInstance(res.instances, 2, {
    aPosSize: [10, 10, 50, 30],
    aColor: [1, 0, 0, 1],
    aParams: [1, 0, -1, 0],
  }, 'blended node box instance');
  expectInstance(res.instances, 4, {
    aPosSize: [70, 10, 50, 30],
    aColor: [0, 1, 0, 1],
    aParams: [1, 0, -1, 0],
  }, 'plain node box instance');
});

// ---------------------------------------------------------------------------
// 13. Style kernel resolver cross-check (facade -> adapter)
// ---------------------------------------------------------------------------

test('KT26 T1: style kernel resolver rows flow through buildPlan into CSS-derived colors, radii and borders', () => {
  const { core } = instantiateCore();
  const root = element(1);
  root.className = 'root';
  const card = element(2, root);
  card.className = 'card';
  const rules = [
    '.root { width: 800px; height: 600px; background-color: rgb(10, 20, 30); }',
    '.card { width: 100px; height: 80px; background-color: rgba(200, 100, 50, 0.5); opacity: 0.75; border: 5px solid rgb(1, 2, 3); border-radius: 6px 4px 3px 2px; }',
  ];
  const baked = bakeCssTextsToPrecompiledTable(rules);
  assert.equal(baked.ruleCount, 2);
  assert.equal(baked.skippedCount, 0);
  const facade = createStyleKernelResolver({ core, precompiledRules: baked.bytes });
  try {
    const viewport = { width: 800, height: 600, dpr: 1 };
    const resolved = facade.resolveTree(root, { viewport });
    assert.equal(resolved.nodeErrors.length, 0, 'kernel style resolve has no node errors');
    assert.equal(resolved.stylesV2.size, 2);
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 800, height: 600 }],
      [card, { x: 10, y: 20, width: 110, height: 90 }],
    ]);
    // styleOf omitted entirely: v2-only staging path from the kernel rows.
    const res = runBuild(core, {
      root,
      viewport,
      styleRecordV2Of: (n) => resolved.stylesV2.get(n) || null,
      styleRecordV2SideTables: resolved.sideTablesV2,
      layoutOf: (n) => boxes.get(n) || null,
    });
    assert.equal(res.itemCount, 2);
    assert.equal(res.stats.v2OnlyRows, 2);
    assert.equal(res.stats.nodes, 2);
    assert.equal(res.stats.sideTableWords, 88);
    const rootItem = res.items[0];
    const cardItem = res.items[1];
    closeArray(rootItem.rect, [0, 0, 800, 600], 'root rect');
    // rgb(10, 20, 30) -> [10/255, 20/255, 30/255, 1].
    closeArray(rootItem.color, [10 / 255, 20 / 255, 30 / 255, 1], 'root color');
    closeArray(cardItem.rect, [10, 20, 110, 90], 'card rect');
    closeArray(cardItem.radius, [6, 4, 3, 2], 'card radius');
    // rgba(200, 100, 50, 0.5) * opacity 0.75 -> alpha 0.375.
    closeArray(cardItem.color, [200 / 255, 100 / 255, 50 / 255, 0.375], 'card color * opacity');
    // rgb(1, 2, 3) border color * 0.75 opacity -> alpha 0.75.
    closeArray(cardItem.borderColor, [1 / 255, 2 / 255, 3 / 255, 0.75], 'card border color * opacity');
    close(cardItem.borderWidth, 5, 'card borderWidth');
    closeArray(cardItem.extra, [5, 0, 0, 0], 'card extra');
    close(cardItem.opacity, 0.75, 'card opacity');
    assert.equal(res.plan.viewport.width, 800);
    assert.equal(res.plan.viewport.height, 600);
  } finally {
    facade.dispose();
  }
});

// ---------------------------------------------------------------------------
// 14. Direct wasm export cross-check with manual ptr/len staging
// ---------------------------------------------------------------------------

test('KT26 T1: direct air_render_* export staging matches adapter output byte-for-byte and refreshes views after memory growth', () => {
  const { core, exportsObj: e, memory } = instantiateCore();
  // Stride probes straight off the wasm exports.
  assert.equal(e.air_render_item_stride_floats(), 72);
  assert.equal(e.air_render_item_matrix_stride_floats(), 8);
  assert.equal(e.air_render_instance_stride_floats(), 44);
  assert.equal(e.air_render_batch_stride_u32(), 8);
  assert.equal(e.air_render_node_stride_u32(), 12);
  assert.equal(e.air_render_style_stride_u32(), 128);
  assert.equal(e.air_render_run_stride_u32(), 16);
  assert.equal(e.air_render_glyph_stride_u32(), 20);
  assert.equal(e.air_render_gradient_stride_u32(), 32);
  assert.equal(e.air_render_gradient_stop_stride_u32(), 8);
  assert.equal(e.air_render_transform_stride_u32(), 20);
  assert.equal(e.air_render_resource_stride_u32(), 16);
  assert.equal(e.air_render_image_item_stride_floats(), 12);
  assert.equal(e.air_render_group_stride_floats(), 12);
  assert.equal(e.air_render_filter_state_stride_floats(), 8);
  assert.equal(e.air_render_filter_step_stride_floats(), 4);
  assert.equal(e.air_render_filter_function_stride_floats(), 12);
  assert.equal(e.air_render_bg_layer_info_stride_floats(), 12);
  assert.equal(e.air_render_item_instance_range_stride_u32(), 2);
  assert.equal(e.air_render_clip_refbox_stride_u32(), 16);
  assert.equal(e.air_render_filter_matrix_stride_floats(), 20);
  assert.equal(e.air_render_bg_geometry_stride_floats(), 24);
  assert.equal(e.air_render_filter_step_matrix_stride_floats(), 16);
  assert.equal(e.air_render_bg_conic_stride_floats(), 16);

  const root = element(1);
  const style = styleRow({ display: 'block', opacity: 1, zIndex: 0 }, { bgColor: [0.2, 0.3, 0.4, 1] });
  const rows = new Map([[root, style]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 80 }]]);
  const adapterRes = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });

  // Manual staging: 12 node words + 128 style words in the shared input slot.
  const nodeWords = new Uint32Array(12);
  nodeWords[0] = 0xffffffff; // parent -1
  nodeWords[1] = 0; // child_start
  nodeWords[2] = 0; // child_count
  nodeWords[3] = 1; // node id
  nodeWords[4] = 0; // style row
  nodeWords[5] = 0xffffffff; // run row none
  nodeWords[6] = 0; // element kind
  nodeWords[7] = 1; // has rect
  nodeWords[8] = f32Bits(0);
  nodeWords[9] = f32Bits(0);
  nodeWords[10] = f32Bits(100);
  nodeWords[11] = f32Bits(80);
  const totalWords = nodeWords.length + style.length;
  const handle = e.air_render_session_new();
  assert.notEqual(handle, 0);
  assert.equal(e.air_render_set_viewport(handle, 200, 120, 1, 0, 0), 0);
  const basePtr = e.air_render_input_ensure_capacity(totalWords * 4);
  assert.notEqual(basePtr, 0);
  assert.equal(basePtr % 64, 0);
  let view = new Uint32Array(memory.buffer, basePtr, totalWords);
  view.set(nodeWords, 0);
  view.set(style, nodeWords.length);
  assert.equal(e.air_render_set_tree(handle, basePtr, 12, 0, 0), 0);
  assert.equal(e.air_render_set_styles(handle, basePtr + nodeWords.length * 4, 128), 0);
  // Force wasm memory growth after staging; the old view must detach and a
  // freshly constructed view over memory.buffer must still read staged words.
  const oldBuffer = view.buffer;
  const grownPtr = e.air_render_input_ensure_capacity(2 * 1024 * 1024);
  assert.notEqual(grownPtr, 0);
  assert.ok(memory.buffer.byteLength > 2 * 1024 * 1024, 'memory grew');
  assert.equal(oldBuffer.byteLength, 0, 'pre-growth view detached');
  const freshView = new Uint32Array(memory.buffer, basePtr, 3);
  assert.deepEqual(Array.from(freshView), [0xffffffff, 0, 0], 'fresh view still sees staged node words');
  assert.equal(e.air_render_build(handle), 0);
  assert.equal(e.air_render_plan_version(handle), 1);
  const itemCount = e.air_render_item_count(handle);
  const instanceCount = e.air_render_instance_count(handle);
  const batchCount = e.air_render_batch_count(handle);
  assert.equal(itemCount, 1);
  assert.equal(instanceCount, 1);
  assert.equal(batchCount, 1);
  const itemsPtr = e.air_render_items_ptr(handle);
  const items = new Float32Array(memory.buffer, itemsPtr, itemCount * 72).slice();
  const instancesPtr = e.air_render_instances_ptr(handle);
  const instances = new Float32Array(memory.buffer, instancesPtr, instanceCount * 44).slice();
  const batchesPtr = e.air_render_batches_ptr(handle);
  const batches = new Uint32Array(memory.buffer, batchesPtr, batchCount * 8).slice();
  assert.deepEqual(Array.from(items), Array.from(adapterRes.itemWords), 'item rows byte-equal to adapter');
  assert.deepEqual(Array.from(instances), Array.from(adapterRes.instances), 'instance floats byte-equal to adapter');
  assert.deepEqual(Array.from(batches), Array.from(adapterRes.batchWords), 'batch rows byte-equal to adapter');
  assert.equal(e.air_render_session_free(handle), 1);
  assert.equal(e.air_render_session_free(handle), 0);
});

// ---------------------------------------------------------------------------
// 15. Negative / fail-closed: invalid input and fault-injected exports
// ---------------------------------------------------------------------------

test('KT26 T2: invalid build inputs fail closed with typed staging/input errors', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 80 }]]);
  const mkInput = (rows, extra = {}) => ({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
    ...extra,
  });

  // Non-object input / missing root / missing style providers.
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    expectCoreError(() => adapter.buildPlan(null), RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
    expectCoreError(() => adapter.buildPlan(42), RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
    expectCoreError(() => adapter.buildPlan({}), RENDER_PLAN_CORE_ERROR.INVALID_INPUT, (err) => err.field === 'root');
    expectCoreError(
      () => adapter.buildPlan({ root, viewport: VP, layoutOf: () => null }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'styleOf',
    );
    // Missing style row for an element node.
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map())),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2' && err.nodeId === 1,
    );
    // Unsupported schema revision.
    const badRev = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], word: { 0: 9 } });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badRev]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 1,
    );
    // Non-zero rev0 reserved word 120.
    const badReserved = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], word: { 120: 5 } });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badReserved]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'v2-normalize-failed' && err.normalizeCode === 'INVALID_STYLE_RECORD_V2',
    );
    // Out-of-range rev2 blend code (17 > plus-lighter 16).
    const badBlend = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], rev2: 17 });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badBlend]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'rev2-payload-invalid',
    );
    // Percent border width unit (word 35 = 2) is outside the px slice.
    const badBorderUnit = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], word: { 35: 2 } });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badBorderUnit]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.normalizeCode === 'UNSUPPORTED_LENGTH_UNIT' && err.normalizeField === 'borderTopWidth',
    );
    // Unknown z-index kind (word 81 = 7).
    const badZKind = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], word: { 81: 7 } });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badZKind]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.normalizeCode === 'INVALID_KIND' && err.normalizeField === 'zIndex',
    );
    // Invalid handoff segment inputs fail closed before touching the kernel.
    const goodRow = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] });
    const goodInput = () => mkInput(new Map([[root, goodRow]]));
    expectCoreError(
      () => adapter.buildFromSegments(goodInput(), null),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
    );
    expectCoreError(
      () => adapter.build({ ...goodInput(), segments: 'nope' }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
    );
    expectCoreError(
      () => adapter.build({ ...goodInput(), segments: { stylesSegmentId: 0, nodesSegmentId: 1, childrenSegmentId: 1 } }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => String(err.message).includes('stylesSegmentId'),
    );
  } finally {
    adapter.dispose();
  }

  // Live segment id that does not exist in the kernel -> HANDOFF_REJECTED.
  expectCoreError(
    () => runBuild(core, mkInput(new Map([[root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })]]), {
      segments: { stylesSegmentId: 1, nodesSegmentId: 1, childrenSegmentId: 1 },
    })),
    RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED,
    (err) => err.status === 2 && err.stage === 'set_styles_from_segment' && err.protocolError === 'handoff-invalid-id' && err.segmentError === 1,
  );
});

test('KT26 T2: fault-injected export wrappers fail closed with typed kernel errors (no silent success)', () => {
  const { exportsObj, memory } = instantiateCore();
  // WebAssembly exports are non-writable; spreading into a plain object makes
  // the override effective and is the supported injection shape.
  const realDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(exportsObj) || {}, 'air_render_build');
  assert.ok(realDesc === undefined || realDesc.writable === false);
  const rawInstance = new WebAssembly.Instance(V5_MODULE, {});
  const rawBuildDesc = Object.getOwnPropertyDescriptor(rawInstance.exports, 'air_render_build');
  assert.equal(rawBuildDesc.writable, false, 'wasm exports are non-writable');
  const wrappedExports = { ...rawInstance.exports };
  assert.equal(Object.getOwnPropertyDescriptor(wrappedExports, 'air_render_build').writable, true);

  const root = element(1);
  const rows = new Map([[root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 10, height: 10 }]]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };
  const withOverrides = (overrides) => ({
    exports: { ...exportsObj, ...overrides },
    memory,
  });

  // Build status 3 -> KERNEL_UNSUPPORTED_FEATURE with feature + node details.
  expectCoreError(
    () => runBuild(withOverrides({
      air_render_build: () => 3,
      air_render_unsupported_feature: () => 7,
      air_render_unsupported_node: () => 42,
    }), input),
    RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
    (err) => err.status === 3 && err.feature === 7 && err.featureName === 'background-layers' && err.nodeId === 42 && err.stage === 'build',
  );
  // Build status 2 -> KERNEL_PROTOCOL_ERROR.
  expectCoreError(
    () => runBuild(withOverrides({ air_render_build: () => 2 }), input),
    RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR,
    (err) => err.status === 2 && err.stage === 'build',
  );
  // Build status 4 -> KERNEL_INVALID_ARGUMENT.
  expectCoreError(
    () => runBuild(withOverrides({ air_render_build: () => 4 }), input),
    RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
    (err) => err.status === 4 && err.stage === 'build',
  );
  // Unknown status 9 -> KERNEL_UNKNOWN_STATUS.
  expectCoreError(
    () => runBuild(withOverrides({ air_render_build: () => 9 }), input),
    RENDER_PLAN_CORE_ERROR.KERNEL_UNKNOWN_STATUS,
    (err) => err.status === 9,
  );
  // Setter failures map to their exact stage.
  expectCoreError(
    () => runBuild(withOverrides({ air_render_set_tree: () => 4 }), input),
    RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
    (err) => err.stage === 'set_tree',
  );
  expectCoreError(
    () => runBuild(withOverrides({ air_render_set_blend: () => 4 }), input),
    RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
    (err) => err.stage === 'set_blend',
  );
  // Output pointer / count faults -> INVALID_OUTPUT_POINTER, never a silent empty plan.
  expectCoreError(
    () => runBuild(withOverrides({ air_render_items_ptr: () => 0 }), input),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'items',
  );
  expectCoreError(
    () => runBuild(withOverrides({ air_render_item_count: () => 0xffffffff }), input),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'items',
  );
  expectCoreError(
    () => runBuild(withOverrides({ air_render_instances_ptr: () => 0 }), input),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'instances',
  );
  expectCoreError(
    () => runBuild(withOverrides({ air_render_batches_ptr: () => 0 }), input),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'batches',
  );
  // Session/capacity faults.
  expectCoreError(
    () => runBuild(withOverrides({ air_render_session_new: () => 0 }), input),
    RENDER_PLAN_CORE_ERROR.SESSION_NEW_FAILED,
  );
  expectCoreError(
    () => runBuild(withOverrides({ air_render_input_ensure_capacity: () => 0 }), input),
    RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
    (err) => err.bytes === 48,
  );
  expectCoreError(
    () => runBuild(withOverrides({ air_render_input_ensure_capacity: () => 2 }), input),
    RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
    (err) => err.pointer === 2,
  );
  // Adapter session failure paths + buildCount invariant.
  const failing = createRenderPlanCoreAdapter(withOverrides({ air_render_build: () => { throw new Error('boom'); } }));
  try {
    assert.throws(() => failing.buildPlan(input), /boom/);
    assert.equal(failing.buildCount, 0, 'throwing build does not increment buildCount');
    // tryBuild only converts typed RenderPlanCoreError; a raw throw propagates.
    assert.throws(() => failing.tryBuild(input), /boom/);
    assert.equal(failing.buildCount, 0);
  } finally {
    failing.dispose();
  }
  const adapter = createRenderPlanCoreAdapter({ exports: { ...exportsObj }, memory });
  try {
    assert.equal(adapter.buildCount, 0);
    const failed = adapter.tryBuild({ ...input, styleRecordV2Of: () => null });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
    assert.equal(adapter.buildCount, 0, 'pre-scan failure leaves buildCount at 0');
    const good = adapter.buildPlan(input);
    assert.equal(good.planVersion, 1);
    assert.equal(good.buildCount, 1);
    assert.equal(adapter.buildCount, 1);
    // A failed rebuild keeps planVersion; a subsequent good build increments it.
    assert.throws(() => adapter.buildPlan({ ...input, styleRecordV2Of: () => null }), RenderPlanCoreError);
    assert.equal(adapter.buildCount, 1);
    const rebuilt = adapter.buildPlan(input);
    assert.equal(rebuilt.planVersion, 2);
    assert.equal(rebuilt.buildCount, 2);
    assert.deepEqual(Array.from(rebuilt.instances), Array.from(good.instances), 'rebuild bytes deterministic');
    assert.equal(adapter.dispose(), true);
    assert.equal(adapter.dispose(), false);
    expectCoreError(() => adapter.buildPlan(input), RENDER_PLAN_CORE_ERROR.DISPOSED);
  } finally {
    adapter.dispose();
  }
});

test('KT26 T2: malformed bindings and partial export surfaces fail closed at bind time or disable feature flags', () => {
  const { exportsObj, memory } = instantiateCore();
  const bind = (overrides, wrapperMemory = memory) => ({
    exports: { ...exportsObj, ...overrides },
    memory: wrapperMemory,
  });

  // Core ABI version gate: only ABI 5 binds.
  for (const abi of [1, 2, 3, 4, 6]) {
    expectCoreError(
      () => createRenderPlanCoreAdapter(bind({ air_core_abi_version: () => abi })),
      RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
      (err) => err.abiVersion === abi,
    );
  }
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_core_abi_version: () => { throw new Error('abi probe'); } })),
    RENDER_PLAN_CORE_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_abi_version',
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_core_capabilities: () => { throw new Error('caps probe'); } })),
    RENDER_PLAN_CORE_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_capabilities',
  );
  // Unknown capability bit / reserved bit 0 / missing RENDER_EXT.
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_core_capabilities: () => 0x80000000 })),
    RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_core_capabilities: () => 0x7fffffff })),
    RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_core_capabilities: () => 0x8 })),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.reason === 'render-ext-missing',
  );
  // Memory binding faults.
  expectCoreError(
    () => createRenderPlanCoreAdapter({ exports: { ...exportsObj } }),
    RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ memory }, { buffer: new ArrayBuffer(8) })),
    RENDER_PLAN_CORE_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'exports-vs-wrapper',
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter({ exports: { ...exportsObj, memory: { buffer: new ArrayBuffer(0) } } }),
    RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'invalid',
  );
  // Probe / required-export faults.
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_core_abi_version: undefined })),
    RENDER_PLAN_CORE_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.includes('air_core_abi_version'),
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_render_build: undefined })),
    RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_render_build') && err.expectedExportCount === 55,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_render_abi_version: () => 2 })),
    RENDER_PLAN_CORE_ERROR.ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 2 && err.expected === 3,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_render_abi_version: () => { throw new Error('render abi'); } })),
    RENDER_PLAN_CORE_ERROR.ABI_PROBE_FAILED,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_render_item_stride_floats: () => 71 })),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'itemFloats' && err.actual === 71 && err.expected === 72,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(bind({ air_render_item_stride_floats: () => { throw new Error('stride'); } })),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.probe === 'air_render_item_stride_floats',
  );
  // Feature stride probes fail closed with STRIDE_MISMATCH.
  for (const [probe, value, stride] of [
    ['air_render_resource_stride_u32', 15, 'resourceU32'],
    ['air_render_group_stride_floats', 11, 'groupFloats'],
    ['air_render_bg_layer_info_stride_floats', 11, 'bgLayerInfoFloats'],
    ['air_render_item_instance_range_stride_u32', 3, 'itemInstanceRangeStrideU32'],
    ['air_render_clip_refbox_stride_u32', 15, 'clipRefboxU32'],
    ['air_render_filter_matrix_stride_floats', 19, 'filterMatrixFloats'],
    ['air_render_bg_geometry_stride_floats', 23, 'bgGeometryFloats'],
    ['air_render_filter_step_matrix_stride_floats', 15, 'filterStepMatrixFloats'],
    ['air_render_bg_conic_stride_floats', 15, 'bgConicFloats'],
  ]) {
    expectCoreError(
      () => createRenderPlanCoreAdapter(bind({ [probe]: () => value })),
      RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
      (err) => err.stride === stride,
    );
  }
  // Partial additive surfaces keep feature flags false instead of failing.
  const partials = [
    [{ air_render_set_resources: undefined }, 's2dAvailable'],
    [{ air_render_set_blend: undefined }, 's2eAvailable'],
    [{ air_render_bg_conic_count: undefined }, 'bgConicAvailable'],
    [{ air_style_clip_refbox_map_ptr: undefined }, 'styleRefboxMapAvailable'],
  ];
  for (const [overrides, flag] of partials) {
    const adapter = createRenderPlanCoreAdapter(bind(overrides));
    try {
      assert.equal(adapter[flag], false, `${flag} false on partial surface`);
      const info = adapter.describe();
      assert.equal(info[flag], false, `describe().${flag} false on partial surface`);
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 16. T2 hygiene: provider binding restore, deterministic rebuilds, source checks
// ---------------------------------------------------------------------------

test('KT26 T2: valueCore/inlineCore providers bind and restore, and builds are deterministic across cores', () => {
  const first = instantiateCore();
  const second = instantiateCore();
  const root = element(1);
  const style = styleRow({ display: 'block', opacity: 0.75 }, { bgColor: [0.1, 0.2, 0.3, 1], radius: [1, 2, 3, 4] });
  const rows = new Map([[root, style]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 60 }]]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };

  // Bind both CSSOM-side providers around the build and restore in finally.
  const previousValue = getValueCoreAdapterProvider();
  const previousInline = getInlineCoreAdapterProvider();
  const valueAdapter = createValueCoreAdapter({ exports: first.exportsObj, memory: first.memory });
  const inlineAdapter = createInlineCoreAdapter({ exports: first.exportsObj, memory: first.memory });
  let withProviders;
  try {
    setValueCoreAdapterProvider(valueAdapter);
    setInlineCoreAdapterProvider(inlineAdapter);
    assert.equal(getValueCoreAdapterProvider(), valueAdapter);
    assert.equal(getInlineCoreAdapterProvider(), inlineAdapter);
    withProviders = runBuild(first.core, input);
  } finally {
    setValueCoreAdapterProvider(previousValue);
    setInlineCoreAdapterProvider(previousInline);
  }
  assert.equal(getValueCoreAdapterProvider(), previousValue, 'valueCore provider restored');
  assert.equal(getInlineCoreAdapterProvider(), previousInline, 'inlineCore provider restored');
  assert.equal(withProviders.itemCount, 1);
  closeArray(withProviders.items[0].color, [0.1, 0.2, 0.3, 0.75], 'provider-bound build color');
  closeArray(withProviders.items[0].radius, [1, 2, 3, 4], 'provider-bound build radius');

  // Determinism: a second fresh core instance produces byte-identical outputs.
  const plain = runBuild(second.core, input);
  assert.deepEqual(Array.from(plain.itemWords), Array.from(withProviders.itemWords), 'item rows deterministic across cores');
  assert.deepEqual(Array.from(plain.instances), Array.from(withProviders.instances), 'instances deterministic across cores');
  assert.deepEqual(Array.from(plain.batchWords), Array.from(withProviders.batchWords), 'batches deterministic across cores');
  assert.deepEqual(plain.plan.boxes, withProviders.plan.boxes, 'boxes mirror deterministic');
});

test('KT26 T2: test file hygiene (LF endings, kernel-only imports, no JS oracle/resolver imports)', () => {
  const source = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'test file uses LF line endings only');
  assert.ok(source.length > 0);
  const imports = [...source.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  // Positive import allowlist: the suite may only import the exact modules
  // below (kernel adapters, contracts, compiler bake helper). Any other
  // specifier — including a renamed JS value/planner oracle — fails.
  const allowedImports = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    '../../src/air-contracts/instance-layout.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-runtime/render-plan-core.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../tools/air-compiler/bake-rules.mjs',
  ]);
  const isAllowedImport = (spec) => allowedImports.has(spec);
  assert.equal(
    isAllowedImport('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects an external value parser specifier',
  );
  assert.deepEqual([...new Set(imports)].sort(), [...allowedImports].sort(), 'imports equal the positive allowlist');
  for (const spec of imports) {
    assert.ok(isAllowedImport(spec), `disallowed import ${spec}`);
    assert.doesNotMatch(spec, /(^|\/)resolver\.mjs$/, 'never imports air-style/resolver.mjs');
    assert.doesNotMatch(spec, /render-plan-oracle/, 'never imports the JS render-plan oracle');
  }
  // The test exercises the production adapter and direct wasm exports.
  assert.match(source, /\bcreateRenderPlanCoreAdapter\b/);
  assert.match(source, /air_render_build/);
  assert.match(source, /air_render_input_ensure_capacity/);
  const executable = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
  const styleResolverToken = ['Style', 'Resolver'].join('');
  assert.equal(executable.includes(styleResolverToken), false, 'JS style resolver is never referenced in executable code');
});
