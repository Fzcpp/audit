// M808: BATCHX hot-path loop hoisting in expandGlyphTextShadowSpecs /
// expandPerSideBorderSpecs (plain indexed loops, hoisted layer/box
// invariants, preallocated strip array). Output arrays, order, counts and
// float values must stay identical, and repeated builds must stay isolated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RenderBatcher,
  expandGlyphTextShadowSpecs,
  expandPerSideBorderSpecs,
  expandOutlineSpecs,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const core = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const prior = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: core.exports,
  memory: core.exports.memory,
}));
test.after(() => { setValueCoreAdapterProvider(prior); });

const glyphSpec = () => ({
  kind: 5,
  rect: [10, 20, 30, 40],
  color: [1, 1, 1, 1],
  textShadow: [
    { x: 1, y: 2, blur: 1, color: [1, 0, 0, 0.8] },
    { x: -2, y: -1, blur: 2, color: [0, 0, 1, 0.5] },
  ],
});
const borderSpec = () => ({
  rect: [5, 6, 40, 20],
  color: [1, 1, 1, 1],
  borderWidths: [1, 2, 3, 4],
  borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]],
});
const outlineSpec = () => ({ rect: [0, 0, 20, 20], color: [1, 1, 1, 1], outline: { width: 2, color: [0, 0, 0, 1] } });
const boxSpec = () => ({ rect: [1, 2, 3, 4], color: [0.2, 0.3, 0.4, 1] });

function buildOnce(specs) {
  const batcher = new RenderBatcher({ initialCapacity: 4 });
  for (const spec of specs) batcher.push(spec, undefined);
  const built = batcher.build();
  return {
    count: built.count,
    instanceCount: built.instanceCount,
    batches: built.batches.map((b) => [b.firstInstance, b.instanceOffset, b.count, b.kind]),
    instances: Array.from(built.instances.subarray(0, built.count * INSTANCE_STRIDE_FLOATS)),
  };
}

test('M808 glyph text shadow expansion: multi-layer count, order and literals', () => {
  const spec = glyphSpec();
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, 49);
  assert.deepEqual(out[0].rect, [9.931851652578137, 19.51763809020504, 30, 40]);
  assert.deepEqual(out[0].color, [0, 0, 1, 0.009802645544342181]);
  assert.deepEqual(out[47].rect, [11.176776695296637, 21.82322330470336, 30, 40]);
  assert.deepEqual(out[47].color, [1, 0, 0, 0.1385625735937872]);
  assert.deepEqual(out[48].rect, [10, 20, 30, 40]);
  assert.deepEqual(out[48].color, [1, 1, 1, 1]);
  assert.equal(out[48], spec);
  assert.equal(expandGlyphTextShadowSpecs(boxSpec()).length, 1);
});

test('M808 per-side border expansion: strip order and side colors', () => {
  const out = expandPerSideBorderSpecs(borderSpec());
  assert.equal(out.length, 5);
  assert.deepEqual(out.map((s) => s.rect), [
    [5, 6, 40, 20], [5, 6, 40, 1], [5, 23, 40, 3], [5, 7, 4, 16], [43, 7, 2, 16],
  ]);
  assert.deepEqual(out.map((s) => s.color), [
    [1, 1, 1, 1], [1, 0, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1], [0, 1, 0, 1],
  ]);
  assert.equal(expandPerSideBorderSpecs(boxSpec()).length, 1);
});

test('M808 mixed pack parity: counts, order and identical buffers across builds', () => {
  const specs = [glyphSpec(), borderSpec(), outlineSpec(), boxSpec()];
  assert.equal(expandOutlineSpecs(outlineSpec()).length, 2);
  const first = buildOnce(specs);
  const second = buildOnce(specs);
  assert.equal(first.count, 57);
  assert.equal(first.instanceCount, 57);
  assert.deepEqual(first.batches, [[0, 0, 57, -1]]);
  assert.deepEqual(first.instances, second.instances);
  assert.deepEqual(first.batches, second.batches);
  assert.deepEqual(
    first.instances.slice(0, 4),
    [Math.fround(9.931851652578137), Math.fround(19.51763809020504), 30, 40],
  );
  assert.equal(first.instances.length, 57 * INSTANCE_STRIDE_FLOATS);
});
