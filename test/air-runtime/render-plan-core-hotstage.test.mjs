// M804 RPCSTAGE: hot-path staging regression for render-plan-core
// (`coerceStyleWords` per-call view and shared zero-length staging words).
// Pure Node, self-contained: reads the committed dist wasm only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STYLE_STRIDE_U32, RenderPlanCoreError, normalizeStyleRowForKernel, createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) if (key !== 'memory') exportsObj[key] = instance.exports[key];
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}
const V5_CORE = instantiate(V5_WASM);
const V5_BINDING = { exports: V5_CORE.exports, memory: V5_CORE.memory };
function f32Bits(value) { return new Uint32Array(new Float32Array([value]).buffer)[0]; }
function baseStyleRow() {
  const row = new Uint32Array(STYLE_STRIDE_U32);
  row[0] = 0; row[1] = 2; row[2] = 1; row[3] = 1; row[4] = 1; row[5] = 1; row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1; row[58] = 1; row[59] = 1; row[61] = 1; row[62] = f32Bits(1); row[67] = 2; row[68] = 1;
  row[75] = 1; row[76] = f32Bits(16); row[77] = 2; row[78] = f32Bits(19.2); row[79] = 1; row[80] = 1;
  row[81] = 2; row[83] = 1; row[84] = f32Bits(1); row[96] = f32Bits(1); row[100] = f32Bits(1); row[106] = 1137180672;
  return row;
}
const UNSET = { unit: 0, value: 0 };
function emptySideTables() {
  return { gradients: [], shadows: [], transforms: [], clipShapes: [], filters: [], backdropFilters: [], backgroundLayers: [], gridTracks: [], animations: [], textExtras: [], tableStyles: [], images: [] };
}
function gradientRow(id, angle) {
  return { kind: 1, angle: { unit: 1, value: angle }, center: { x: { unit: 2, value: 25 }, y: { unit: 2, value: 75 } }, end: { x: UNSET, y: UNSET }, shape: 0, sizeKind: 0, sizeX: UNSET, sizeY: UNSET,
    stops: [{ color: [1, 0, 0, 1], offset: { unit: 2, value: 0 } }, { color: [0, 0, 1, 1], offset: { unit: 2, value: 100 } }] };
}
function gradientLayerRow(gradientRef) {
  return { layers: [{ attachment: 1, clip: 1, color: [0, 0, 0, 0], gradientRef, imageRef: 0, kind: 2, origin: 2, positionX: { keyword: 0, kind: 2, unit: 2, value: 0 }, positionY: { keyword: 0, kind: 2, unit: 2, value: 0 }, repeatX: 1, repeatY: 1, sizeKind: 1, sizeX: UNSET, sizeY: UNSET }] };
}
let nextId = 1;
function el(tag, parent) {
  return { nodeType: 1, nodeId: nextId++, tagName: tag.toUpperCase(), parentNode: parent || null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
}
function makeScene(asPlainArray) {
  nextId = 1;
  const root = el('div'); const a = el('div', root); const b = el('div', root);
  root.childNodes.push(a, b);
  const tables = emptySideTables();
  tables.gradients.push(gradientRow(1, 45), gradientRow(2, 90));
  tables.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));
  const rootRow = baseStyleRow(); const aRow = baseStyleRow(); aRow[114] = 1; const bRow = baseStyleRow(); bRow[114] = 2;
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [a, { x: 10, y: 10, width: 100, height: 60 }], [b, { x: 120, y: 10, width: 100, height: 60 }]]);
  const styleRecordV2Of = asPlainArray ? (node) => { const row = rows.get(node); return row ? Array.from(row) : null; } : (node) => rows.get(node) || null;
  return { input: { root, viewport: { width: 400, height: 300, dpr: 1 }, styleOf: () => null, layoutOf: (node) => boxes.get(node) || null, styleRecordV2Of, styleRecordV2SideTables: tables } };
}
function snapshot(result) {
  return { itemCount: result.itemCount, instanceCount: result.instanceCount, drawItemCount: result.drawItemCount, itemWords: result.itemWords.slice(), instances: result.instances.slice(), batchWords: result.batchWords.slice(), drawItems: result.drawItems.slice(), packed: result.packed.buffer.slice(), drawPacked: result.drawPacked.buffer.slice(), planItems: result.plan.items.map((item) => JSON.stringify(item)), drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)) };
}
test('M804: plain Array and Uint32Array style rows build identical plans across sequential builds', () => {
  const builds = {};
  for (const [label, asPlainArray] of [['array', true], ['u32', false]]) {
    const adapter = createRenderPlanCoreAdapter(V5_BINDING);
    try {
      const input = makeScene(asPlainArray).input;
      const first = adapter.buildPlan(input);
      assert.equal(first.ok, true, `${label}: first build ok`);
      assert.ok(first.instanceCount > 0, `${label}: non-null packed instance count`);
      assert.ok(first.itemCount > 0, `${label}: paint items emitted`);
      const expected = snapshot(first);
      const second = adapter.buildPlan(input);
      assert.deepEqual(snapshot(second), expected, `${label}: second sequential build identical (no cross-frame staging aliasing)`);
      builds[label] = expected;
    } finally {
      adapter.dispose();
    }
  }
  assert.deepEqual(builds.u32, builds.array, 'Uint32Array rows match plain Array rows byte for byte');
});
test('M804: normalizeStyleRowForKernel returns per-call originals and copies for Uint32Array rows', () => {
  const input = baseStyleRow();
  input[116] = 7;
  const first = normalizeStyleRowForKernel(input, 5, 0);
  assert.equal(first.original.length, STYLE_STRIDE_U32);
  assert.deepEqual(Array.from(first.original), Array.from(input));
  assert.notEqual(first.original, input, 'original is a fresh object per call');
  assert.notEqual(first.row, input, 'staged row is a copy');
  assert.equal(first.row[116], 0, 'host-owned word stripped from the staged row');
  assert.equal(first.stripped, 1);
  assert.equal(input[116], 7, 'caller input untouched');
  const second = normalizeStyleRowForKernel(input, 5, 1);
  assert.notEqual(second.original, first.original, 'identity is distinct across calls (text-node sharesParentRow semantics)');
  assert.deepEqual(Array.from(second.original), Array.from(first.original));
  first.row[1] = 99;
  assert.equal(input[1], 2, 'mutating the staged row does not reach the input');
  const fromArray = normalizeStyleRowForKernel(Array.from(input), 5, 0);
  assert.deepEqual(Array.from(fromArray.row), Array.from(normalizeStyleRowForKernel(input, 5, 0).row), 'plain Array rows stage identically to Uint32Array rows');
  assert.throws(() => normalizeStyleRowForKernel(new Uint32Array(STYLE_STRIDE_U32 - 1), 5, 0), (err) => err instanceof RenderPlanCoreError, 'wrong-length Uint32Array fails closed');
});
