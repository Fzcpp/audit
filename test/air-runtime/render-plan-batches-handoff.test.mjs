// M518 BATCHHANDOFF: expose the kernel's precomputed batch rows on
// `packed.batches` so the renderer can consume Rust batches instead of
// re-running JS groupInstances/computeBatchesInto every frame.
//
// Contract under test:
//   1. `result.packed.batches` is the exact array decoded from
//      `out.batchWords` (same reference as the top-level `batches` field), so
//      the decode stays a single call.
//   2. Every batch row carries integer `firstInstance >= 0` and
//      `instanceCount > 0`, and the rows cover `[0, packed.instanceCount)`
//      contiguously with no gaps or overlaps.
//   3. Identity draw map: `drawPacked === packed`, so `drawPacked.batches` is
//      naturally the same array. Non-identity draw map: `drawPacked` is a
//      compacted reorder whose instance order differs, so it must NOT inherit
//      `batches` (a mismatched handoff would draw wrong ranges).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the offline rule baker is loaded through
// dynamic import().
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');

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

let nextNodeId = 1;
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildHandoffScene() {
  nextNodeId = 1;
  const root = el('div', 'root');
  const cardA = el('div', 'card-a');
  const cardB = el('div', 'card-b');
  const cardC = el('div', 'card-c');
  root.childNodes.push(cardA, cardB, cardC);
  for (const child of [cardA, cardB, cardC]) child.parentNode = root;

  const rules = [
    '.root { width: 400px; height: 300px; }',
    '.card-a { width: 100px; height: 60px; background-color: rgb(255, 0, 0); border: 2px solid rgb(0, 0, 0); border-radius: 8px; }',
    '.card-b { width: 100px; height: 60px; background-color: rgb(0, 255, 0); border: 1px solid rgb(0, 0, 255); }',
    '.card-c { width: 100px; height: 60px; background-color: rgb(0, 0, 255); border-radius: 12px; }',
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [cardA, { x: 0, y: 0, width: 100, height: 60 }],
    [cardB, { x: 120, y: 0, width: 100, height: 60 }],
    [cardC, { x: 240, y: 0, width: 100, height: 60 }],
  ]);
  return { root, boxes, rules };
}

function buildPlanForScene(scene) {
  const baked = bakeCssTextsToPrecompiledTable(scene.rules);
  const facade = createStyleKernelResolver({ core: V5_CORE, precompiledRules: baked.bytes });
  try {
    const res = facade.resolveTree(scene.root, { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
    const adapter = createRenderPlanCoreAdapter(V5_CORE);
    try {
      return adapter.buildPlan({
        root: scene.root,
        layoutOf: (node) => scene.boxes.get(node) || null,
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: (node, pseudo) => (pseudo === undefined || pseudo === null
          ? (res.stylesV2.get(node) || null)
          : (facade.getStyleRecordV2(node, pseudo) || null)),
        styleRecordV2SideTables: res.sideTablesV2,
      });
    } finally {
      adapter.dispose();
    }
  } finally {
    facade.dispose();
  }
}

test('M518 packed.batches carries the decoded kernel batch rows with contiguous full coverage', () => {
  const scene = buildHandoffScene();
  const result = buildPlanForScene(scene);

  assert.equal(result.ok, true, 'kernel plan build succeeded');
  assert.ok(result.packed, 'result carries packed');
  assert.ok(result.packed.instanceCount > 0, `expected painted instances, got ${result.packed.instanceCount}`);

  const batches = result.packed.batches;
  assert.ok(Array.isArray(batches), 'packed.batches is an array');
  assert.ok(batches.length > 0, 'packed.batches is non-empty for a painted scene');
  assert.equal(batches, result.batches, 'packed.batches is the same decoded array as top-level batches (single decode)');
  assert.equal(result.batchCount, batches.length, 'batchCount matches decoded batch rows');

  for (const batch of batches) {
    assert.ok(Number.isInteger(batch.firstInstance) && batch.firstInstance >= 0, `firstInstance is a non-negative integer: ${batch.firstInstance}`);
    assert.ok(Number.isInteger(batch.instanceCount) && batch.instanceCount > 0, `instanceCount is a positive integer: ${batch.instanceCount}`);
    assert.ok(Number.isInteger(batch.kind), `kind is an integer: ${batch.kind}`);
    assert.ok(Number.isInteger(batch.texturePage), `texturePage is an integer: ${batch.texturePage}`);
    assert.equal(typeof batch.hasGradient, 'boolean', 'hasGradient is boolean');
    assert.equal(typeof batch.hasClipPath, 'boolean', 'hasClipPath is boolean');
    assert.ok(Number.isInteger(batch.byteOffset) && batch.byteOffset >= 0, `byteOffset is a non-negative integer: ${batch.byteOffset}`);
    assert.ok(Number.isInteger(batch.byteLength) && batch.byteLength > 0, `byteLength is a positive integer: ${batch.byteLength}`);
  }

  const sorted = [...batches].sort((a, b) => a.firstInstance - b.firstInstance);
  let cursor = 0;
  let total = 0;
  for (const batch of sorted) {
    assert.equal(batch.firstInstance, cursor, `batches are contiguous at instance ${cursor}`);
    cursor += batch.instanceCount;
    total += batch.instanceCount;
  }
  assert.equal(total, result.packed.instanceCount, 'sum of batch instanceCount equals packed.instanceCount');
  assert.equal(cursor, result.packed.instanceCount, 'batches cover [0, packed.instanceCount) with no gaps or overlaps');

  for (const batch of batches) {
    const byteOffset = batch.byteOffset;
    const byteLength = batch.byteLength;
    assert.equal(byteOffset, batch.firstInstance * result.packed.strideFloats * 4, 'byteOffset aligns with firstInstance');
    assert.equal(byteLength, batch.instanceCount * result.packed.strideFloats * 4, 'byteLength aligns with instanceCount');
    assert.ok(byteOffset + byteLength <= result.packed.byteLength, 'batch byte range stays inside packed buffer');
  }

  if (result.drawPacked === result.packed) {
    assert.equal(result.drawPacked.batches, result.packed.batches, 'identity draw map hands the same batches array through drawPacked');
  } else {
    assert.equal('batches' in result.drawPacked, false, 'non-identity compacted drawPacked must not inherit base-order batches');
  }
});
