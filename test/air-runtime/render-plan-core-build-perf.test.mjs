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
import {
  createSideTables,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  decodeOutputSideTables,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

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

test('M467 P1-1a: JSON-identical ASV2 containers with different producer interners never share UST1 words', () => {
  // Two createSideTables() containers with identical numeric-id rows but
  // different producer interner strings: JSON.stringify(container) is equal,
  // yet packing must embed each container's own string pool.
  const makeContainer = (resourceName) => {
    const tables = createSideTables();
    getStyleRecordV2Interner(tables).resources.set(resourceName, 1);
    tables.images.push({
      resourceId: 1,
      intrinsicWidth: 0,
      intrinsicHeight: 0,
      objectFit: 1,
      objectPositionX: { keyword: 0, kind: 2, unit: 2, value: 0 },
      objectPositionY: { keyword: 0, kind: 2, unit: 2, value: 0 },
    });
    return tables;
  };
  const a = makeContainer('a.png');
  const b = makeContainer('b.png');
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'containers are JSON-identical (interner invisible to JSON)');

  const wordsA = packUst1SideTables(a);
  const wordsB = packUst1SideTables(b);
  assert.notDeepEqual(Array.from(wordsA), Array.from(wordsB), 'interner-only difference produces different UST1 words');
  assert.deepEqual(decodeOutputSideTables(wordsA).strings, ['a.png'], 'container A keeps its own string pool');
  assert.deepEqual(decodeOutputSideTables(wordsB).strings, ['b.png'], 'container B keeps its own string pool');

  // End-to-end through the adapter: word 119 (images side-table ref) makes
  // the kernel resolve the image row's resourceId through the UST1 string
  // pool, so each build must surface its own container's string (no
  // cross-object cache hit serving the first container's words to the second).
  nextId = 1;
  const root = el('div', 'root');
  const img = el('div', 'pic', root);
  root.childNodes.push(img);
  const rootRow = baseStyleRow();
  const imgRow = baseStyleRow();
  imgRow[119] = 1;
  const rows = new Map([[root, rootRow], [img, imgRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [img, { x: 10, y: 10, width: 80, height: 60 }],
  ]);
  const baseInput = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
  };
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const outA = adapter.buildPlan({ ...baseInput, styleRecordV2SideTables: a });
    const outB = adapter.buildPlan({ ...baseInput, styleRecordV2SideTables: b });
    assert.equal(outA.ok, true, 'container A build succeeds');
    assert.equal(outB.ok, true, 'container B build succeeds');
    const resourceOf = (out) => out.plan.items.map((item) => item.resourceId);
    assert.deepEqual(resourceOf(outA), ['a.png'], 'container A plan carries its own resource string');
    assert.deepEqual(resourceOf(outB), ['b.png'], 'container B plan carries its own resource string');
    const planA = JSON.stringify(outA.plan);
    const planB = JSON.stringify(outB.plan);
    assert.notEqual(planB, planA, 'interner change is reflected in the plan (no stale cached words)');
    assert.equal(planA.includes('b.png'), false, 'container A plan never carries container B string');
    assert.equal(planB.includes('a.png'), false, 'container B plan never carries container A string');
  } finally {
    adapter.dispose();
  }
});

test('M467 P1-1b: warm adapter still fails closed on JSON-identical container with undefined-valued field', () => {
  // A valid gradient row and a row carrying an extra `origin: undefined`
  // field are JSON-identical, yet packUst1SideTables must reject the latter.
  // After a successful warm build with the valid container, the invalid one
  // must still throw the same typed INVALID_INPUT error (no fail-open cache).
  const scene = makeGradientScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const warm = adapter.buildPlan(scene.input);
    assert.equal(warm.ok, true, 'valid container builds');
    assert.ok(warm.instanceCount > 0, 'valid container produced instances');

    const validGradient = scene.sideTables.gradients[0];
    const invalidGradient = { ...validGradient, origin: undefined };
    assert.equal(JSON.stringify(validGradient), JSON.stringify(invalidGradient), 'valid and invalid rows are JSON-identical');
    const invalidTables = {
      ...scene.sideTables,
      gradients: [invalidGradient, scene.sideTables.gradients[1]],
    };
    assert.equal(JSON.stringify({ ...scene.sideTables }), JSON.stringify(invalidTables), 'containers are JSON-identical');

    expectTypedError(
      () => adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: invalidTables }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'styleRecordV2SideTables'
        && /gradients row\.origin is not a declared field/.test(String(err.message)),
    );

    // The same invalid container must keep failing closed on every retry
    // (nothing cached from the warm build or from the failed attempt).
    expectTypedError(
      () => adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: invalidTables }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
    );

    // And the valid container still works after the failures.
    const after = adapter.buildPlan(scene.input);
    assert.equal(after.ok, true, 'valid container still builds after fail-closed attempts');
    assert.deepEqual(snapshotResult(after), snapshotResult(warm), 'valid plan unchanged after failed builds');
  } finally {
    adapter.dispose();
  }
});

test('M467 P1-1c: safe staging/allocation optimizations still yield consistent plans across repeated builds', () => {
  // The JSON cross-object cache is removed; verify the remaining safe
  // staging optimizations (direct-to-wasm staging, allocation-free reads,
  // shared ancestor stack, identity-only UST1 cache) keep repeated builds
  // byte-identical and independent.
  const scene = makeGradientScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const first = adapter.buildPlan(scene.input);
    const firstSnapshot = snapshotResult(first);
    const refs = {
      packed: first.packed.buffer,
      instances: first.instances,
      itemWords: first.itemWords,
      items: first.plan.items,
    };
    for (let i = 0; i < 10; i += 1) {
      const out = adapter.buildPlan(scene.input);
      assert.deepEqual(snapshotResult(out), firstSnapshot, `repeat ${i}: plan deep-equal`);
      assert.notEqual(out.packed.buffer, refs.packed, `repeat ${i}: distinct packed buffer`);
      assert.notEqual(out.instances, refs.instances, `repeat ${i}: distinct instance stream`);
      assert.notEqual(out.itemWords, refs.itemWords, `repeat ${i}: distinct item words`);
      assert.notEqual(out.plan.items, refs.items, `repeat ${i}: distinct plan items`);
    }
    assert.deepEqual(snapshotResult(first), firstSnapshot, 'first result never mutated by later builds');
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
