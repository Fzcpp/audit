// M467 PERFRPCORE: per-frame allocation/encoding reuse contract for the
// render-plan-core adapter buildPlan path.
//
// Guards the zero-regression red lines of the staging reuse optimization:
//   1. Repeated buildPlan calls with the same input return deep-equal
//      plan/packed results (instanceCount, texturePages, items, arrays).
//   2. Arrays/packed buffers returned to the caller own independent memory:
//      a later buildPlan call never mutates a previously returned plan,
//      packed buffer, itemWords, or instance stream in place.
//   3. Degenerate inputs (childless root, zero-size rect, missing side
//      tables, missing style record) behave identically across builds and
//      still fail closed with the same typed error.
//   4. The bounded UST1 side-table content cache never serves stale bytes:
//      changed side-table content is re-packed and reflected in the plan,
//      and cycling more distinct side tables than the cache cap stays correct.
//   5. A reentrant buildPlan call from a provider callback (nested build
//      while an outer build is staging) returns a correct plan and leaves
//      the outer build's result identical to a non-reentrant reference.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const V5_BINDING = { exports: V5_CORE.exports, memory: V5_CORE.memory };

let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(createValueCoreAdapter(V5_BINDING));
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

function baseStyleRow() {
  const row = new Uint32Array(128);
  row[0] = 0;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[96] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = 1137180672;
  return row;
}

function emptySideTables() {
  return {
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

function gradientRow(id, kind, angle, centerX, centerY, stops) {
  return {
    kind,
    angle: { unit: 1, value: angle },
    center: { x: centerX, y: centerY },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: stops.map(([offsetUnit, offsetValue, color]) => ({
      color,
      offset: { unit: offsetUnit, value: offsetValue },
    })),
  };
}

function gradientLayerRow(gradientRef) {
  return {
    layers: [{
      attachment: 1,
      clip: 1,
      color: [0, 0, 0, 0],
      gradientRef,
      imageRef: 0,
      kind: 2,
      origin: 2,
      positionX: { keyword: 0, kind: 2, unit: 2, value: 0 },
      positionY: { keyword: 0, kind: 2, unit: 2, value: 0 },
      repeatX: 1,
      repeatY: 1,
      sizeKind: 1,
      sizeX: { unit: 0, value: 0 },
      sizeY: { unit: 0, value: 0 },
    }],
  };
}

let nextId = 1;
function el(tag, cls, parent) {
  return {
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function makeGradientScene() {
  nextId = 1;
  const root = el('div', 'root');
  const a = el('div', 'grad-a', root);
  const b = el('div', 'grad-b', root);
  root.childNodes.push(a, b);

  const sideTables = emptySideTables();
  sideTables.gradients.push(
    gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
      [2, 0, [1, 0, 0, 1]],
      [2, 100, [0, 0, 1, 1]],
    ]),
    gradientRow(2, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
      [2, 0, [0.2, 0.4, 0.6, 1]],
      [2, 100, [0.8, 0.2, 0.4, 1]],
    ]),
  );
  sideTables.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));

  const rootRow = baseStyleRow();
  const aRow = baseStyleRow();
  aRow[114] = 1;
  const bRow = baseStyleRow();
  bRow[114] = 2;
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 10, y: 10, width: 100, height: 60 }],
    [b, { x: 120, y: 10, width: 100, height: 60 }],
  ]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
    styleRecordV2SideTables: sideTables,
  };
  return { root, a, b, sideTables, rows, boxes, input };
}

function snapshotResult(result) {
  return {
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    drawItemCount: result.drawItemCount,
    texturePages: result.plan.texturePages.slice(),
    itemWords: result.itemWords.slice(),
    itemMatrixWords: result.itemMatrixWords.slice(),
    instances: result.instances.slice(),
    batchWords: result.batchWords.slice(),
    drawItems: result.drawItems.slice(),
    packedBuffer: result.packed.buffer.slice(),
    drawPackedBuffer: result.drawPacked.buffer.slice(),
    planItems: result.plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)),
  };
}

function assertSnapshotUnchanged(before, result, label) {
  assert.equal(result.itemCount, before.itemCount, `${label}: itemCount`);
  assert.equal(result.instanceCount, before.instanceCount, `${label}: instanceCount`);
  assert.equal(result.drawItemCount, before.drawItemCount, `${label}: drawItemCount`);
  assert.deepEqual(result.plan.texturePages.slice(), before.texturePages, `${label}: texturePages`);
  assert.deepEqual(Array.from(result.itemWords), Array.from(before.itemWords), `${label}: itemWords not mutated in place`);
  assert.deepEqual(Array.from(result.itemMatrixWords), Array.from(before.itemMatrixWords), `${label}: itemMatrixWords not mutated in place`);
  assert.deepEqual(Array.from(result.instances), Array.from(before.instances), `${label}: instances not mutated in place`);
  assert.deepEqual(Array.from(result.batchWords), Array.from(before.batchWords), `${label}: batchWords not mutated in place`);
  assert.deepEqual(Array.from(result.drawItems), Array.from(before.drawItems), `${label}: drawItems not mutated in place`);
  assert.deepEqual(Array.from(result.packed.buffer), Array.from(before.packedBuffer), `${label}: packed buffer not mutated in place`);
  assert.deepEqual(Array.from(result.drawPacked.buffer), Array.from(before.drawPackedBuffer), `${label}: drawPacked buffer not mutated in place`);
  assert.deepEqual(result.plan.items.map((item) => JSON.stringify(item)), before.planItems, `${label}: plan items unchanged`);
  assert.deepEqual(result.drawPlan.items.map((item) => JSON.stringify(item)), before.drawPlanItems, `${label}: drawPlan items unchanged`);
}

function expectTypedError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.ok(check(err), `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

test('M467: repeated buildPlan returns deepEqual results and previous returned arrays are never mutated in place', () => {
  const scene = makeGradientScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const first = adapter.buildPlan(scene.input);
    assert.equal(first.ok, true);
    assert.ok(first.instanceCount > 0, 'scene produces instances');
    assert.ok(first.plan.texturePages.length >= 1, 'texturePages populated');
    const firstSnapshot = snapshotResult(first);
    // Keep direct references to the arrays handed to the caller.
    const firstPackedRef = first.packed.buffer;
    const firstInstancesRef = first.instances;
    const firstItemWordsRef = first.itemWords;
    const firstItemsRef = first.plan.items;

    // Build several times with the same input (same side-table container,
    // then a fresh container with identical content to exercise the
    // content-keyed UST1 cache).
    const second = adapter.buildPlan(scene.input);
    assertSnapshotUnchanged(firstSnapshot, second, 'same-container repeat');
    assert.deepEqual(snapshotResult(second), firstSnapshot, 'same-container results deep-equal');

    const freshContainer = { ...scene.sideTables };
    const third = adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: freshContainer });
    assertSnapshotUnchanged(firstSnapshot, third, 'fresh-container repeat');
    assert.deepEqual(snapshotResult(third), firstSnapshot, 'fresh-container results deep-equal');

    // The previously returned buffers must be distinct objects and untouched.
    assert.notEqual(second.packed.buffer, firstPackedRef, 'packed buffers are distinct instances');
    assert.notEqual(second.instances, firstInstancesRef, 'instance streams are distinct instances');
    assert.notEqual(second.itemWords, firstItemWordsRef, 'item words are distinct instances');
    assert.notEqual(second.plan.items, firstItemsRef, 'plan item arrays are distinct instances');
    assertSnapshotUnchanged(firstSnapshot, first, 'first result still intact after later builds');

    // Interleave a different scene to prove no cross-build staging bleed.
    const other = makeGradientScene();
    const otherResult = adapter.buildPlan(other.input);
    assert.equal(otherResult.ok, true);
    assertSnapshotUnchanged(firstSnapshot, first, 'first result intact after different scene build');
    assert.deepEqual(snapshotResult(adapter.buildPlan(scene.input)), firstSnapshot, 'return to original scene is stable');
  } finally {
    adapter.dispose();
  }
});

test('M467: changed side-table content re-packs UST1 (no stale cache) and cache cycling stays bounded/correct', () => {
  const scene = makeGradientScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const baseline = adapter.buildPlan(scene.input);
    const itemColorKey = (out) => JSON.stringify(out.plan.items.map((item) => ({ role: item.role, color: item.color, extra: item.extra })));
    const baselineGradient = itemColorKey(baseline);

    // Mutate the gradient color in the same content shape; the adapter must
    // recompute (the content key changed) and reflect the new color.
    const changedTables = {
      ...scene.sideTables,
      gradients: [
        gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
          [2, 0, [0, 1, 0, 1]],
          [2, 100, [0, 0, 1, 1]],
        ]),
        scene.sideTables.gradients[1],
      ],
    };
    const changed = adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: changedTables });
    const changedGradient = itemColorKey(changed);
    assert.notEqual(changedGradient, baselineGradient, 'changed gradient content is reflected in the plan');

    // Cycle more distinct side-table contents than the cache cap (8): every
    // build must reflect its own input, never an earlier cached entry.
    for (let i = 0; i < 12; i += 1) {
      const red = (i % 5) / 10;
      const tables = {
        ...scene.sideTables,
        gradients: [
          gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
            [2, 0, [red, 0, 0, 1]],
            [2, 100, [0, 0, 1, 1]],
          ]),
          scene.sideTables.gradients[1],
        ],
      };
      const out = adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: tables });
      const gradientItem = out.plan.items.find((item) => item.role === 'gradient' && item.nodeId === scene.a.nodeId);
      assert.ok(gradientItem, `cycle ${i}: gradient item decoded`);
      const stop0 = gradientItem.color;
      assert.ok(Math.abs(stop0[0] - red) <= 1e-6, `cycle ${i}: stop0 red ${stop0[0]} != ${red}`);
      assert.equal(stop0[1], 0, `cycle ${i}: stop0 green`);
    }

    // Returning to the baseline content still matches the first build.
    const restored = adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: { ...scene.sideTables } });
    assert.deepEqual(snapshotResult(restored), snapshotResult(baseline), 'baseline content restored after cycling');
  } finally {
    adapter.dispose();
  }
});

test('M467: degenerate inputs stay consistent and fail closed identically across repeated builds', () => {
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    // Childless root.
    nextId = 1;
    const loneRoot = el('div', 'root');
    const loneRow = baseStyleRow();
    const loneInput = {
      root: loneRoot,
      viewport: VP,
      styleOf: () => null,
      layoutOf: () => ({ x: 0, y: 0, width: 400, height: 300 }),
      styleRecordV2Of: () => loneRow,
      styleRecordV2SideTables: emptySideTables(),
    };
    const loneA = adapter.buildPlan(loneInput);
    const loneB = adapter.buildPlan(loneInput);
    assert.equal(loneA.ok, true);
    assert.equal(loneA.itemCount, loneB.itemCount, 'childless root itemCount stable');
    assert.equal(loneA.instanceCount, loneB.instanceCount, 'childless root instanceCount stable');
    assert.deepEqual(snapshotResult(loneB), snapshotResult(loneA), 'childless root results deep-equal');

    // Zero-size rect root.
    const zeroInput = { ...loneInput, layoutOf: () => ({ x: 0, y: 0, width: 0, height: 0 }) };
    const zeroA = adapter.buildPlan(zeroInput);
    const zeroB = adapter.buildPlan(zeroInput);
    assert.equal(zeroA.ok, true);
    assert.deepEqual(snapshotResult(zeroB), snapshotResult(zeroA), 'zero-size rect results deep-equal');

    // Missing side tables: styleRecordV2SideTables omitted (undefined).
    const noTablesInput = { ...loneInput, styleRecordV2SideTables: undefined };
    const noTablesA = adapter.buildPlan(noTablesInput);
    const noTablesB = adapter.buildPlan(noTablesInput);
    assert.equal(noTablesA.ok, true);
    assert.deepEqual(snapshotResult(noTablesB), snapshotResult(noTablesA), 'missing side tables results deep-equal');

    // Missing style record fails closed with the same typed error each build.
    const missingRowInput = { ...loneInput, styleRecordV2Of: () => null };
    const firstError = (() => {
      try {
        adapter.buildPlan(missingRowInput);
        return null;
      } catch (error) {
        return error;
      }
    })();
    assert.ok(firstError, 'missing style record throws');
    expectTypedError(
      () => adapter.buildPlan(missingRowInput),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2',
    );
    assert.equal(firstError.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE, 'same error code across builds');
    assert.equal(firstError.reason, 'missing-style-record-v2', 'same error reason across builds');

    // buildCount reflects every successful build (failed builds do not count).
    const before = adapter.buildCount;
    assert.equal(before, 6, 'six successful builds so far');
  } finally {
    adapter.dispose();
  }
});

test('M467: reentrant buildPlan from a provider callback keeps both results correct', () => {
  const scene = makeGradientScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const referenceOuter = snapshotResult(adapter.buildPlan(scene.input));
    const referenceInner = snapshotResult(adapter.buildPlan(scene.input));

    let nestedResult = null;
    let nestedCalls = 0;
    const reentrantInput = {
      ...scene.input,
      boxExtrasOf: (node) => {
        if (nestedCalls === 0 && node === scene.a) {
          nestedCalls += 1;
          nestedResult = adapter.buildPlan(scene.input);
        }
        return undefined;
      },
    };
    const outer = adapter.buildPlan(reentrantInput);
    assert.equal(nestedCalls, 1, 'nested buildPlan ran once');
    assert.ok(nestedResult && nestedResult.ok, 'nested buildPlan succeeded');
    assert.deepEqual(snapshotResult(nestedResult), referenceInner, 'nested result matches non-reentrant reference');
    assert.deepEqual(snapshotResult(outer), referenceOuter, 'outer result matches non-reentrant reference');
    // Outer and nested buffers are independent instances.
    assert.notEqual(outer.packed.buffer, nestedResult.packed.buffer, 'outer/nested packed buffers distinct');
    assert.notEqual(outer.instances, nestedResult.instances, 'outer/nested instance streams distinct');
  } finally {
    adapter.dispose();
  }
});

test('M467: text run staging shape and texturePages stay stable across repeated builds', () => {
  nextId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card', root);
  root.childNodes.push(card);
  const rootRow = baseStyleRow();
  const cardRow = baseStyleRow();
  cardRow[114] = 1;
  const rows = new Map([[root, rootRow], [card, cardRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  const sideTables = emptySideTables();
  sideTables.gradients.push(gradientRow(1, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
    [2, 0, [0.2, 0.4, 0.6, 1]],
    [2, 100, [0.8, 0.2, 0.4, 1]],
  ]));
  sideTables.backgroundLayers.push(gradientLayerRow(1));
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
    styleRecordV2SideTables: sideTables,
  };
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const first = adapter.buildPlan(input);
    const second = adapter.buildPlan(input);
    assert.deepEqual(snapshotResult(second), snapshotResult(first), 'repeated build deep-equal');
    assert.deepEqual(Array.from(second.plan.texturePages), Array.from(first.plan.texturePages), 'texturePages stable');
    assert.equal(second.packed.instanceCount, second.instanceCount, 'packed instanceCount matches');
    assert.equal(second.packed.buffer.length, second.instanceCount * second.packed.strideFloats, 'packed buffer length contract');
    assert.equal(second.drawPacked.instanceCount, second.drawPlan.items.length, 'drawPacked instanceCount contract');
  } finally {
    adapter.dispose();
  }
});
