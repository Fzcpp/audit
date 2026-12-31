import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { buildRenderPlan, packRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { INSTANCE_ATTRIBS } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const KERNEL_STREAM = 'kernel-expanded';

function buildBoxPlan() {
  const root = {
    nodeType: 1, nodeId: 1, tagName: 'DIV', parentNode: null, childNodes: [],
    className: '', attributes: {}, style: {}, flags: 0,
  };
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'div', declarations: { backgroundColor: '#336699' } }]);
  const resolved = resolver.resolveTree(root, {});
  const record = resolved.styles.get(root);
  const plan = buildRenderPlan({
    root,
    styleOf: () => record,
    styleRecordV2Of: () => resolved.stylesV2.get(root) || null,
    styleRecordV2SideTables: resolved.sideTablesV2,
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 40 }),
    sideTables: resolved.sideTables,
    viewport: VP,
  });
  return { plan, packed: packRenderPlan(plan) };
}

// A gradient-only frame whose single item still carries an un-interned conic
// gradient: `planItemRequiresCanonicalization` is true, and item count equals
// instance count (1:1) — the exact shape that used to trigger a legacy repack.
function buildCanonicalTriggerPlan() {
  const { plan, packed } = buildBoxPlan();
  const baseItem = plan.items[0];
  const triggerItem = {
    ...baseItem,
    gradient: {
      kind: 'conic',
      stops: [
        { offset: 0, color: [1, 0, 0, 1] },
        { offset: 1, color: [0, 0, 1, 1] },
      ],
    },
  };
  return { plan: { ...plan, items: [triggerItem] }, packed };
}

function drawWith(plan, packed, { packedMarker = false, ctxPackedMarker = false, sentinel = 77 } = {}) {
  const drawBuffer = new Float32Array(packed.buffer);
  drawBuffer[OFF_EXTRA] = sentinel;
  const drawPacked = { ...packed, buffer: drawBuffer };
  if (packedMarker) {
    drawPacked.instanceStream = KERNEL_STREAM;
    drawPacked.itemInstanceRanges = new Uint32Array([0, 1]);
    drawPacked.itemInstanceRangeCount = 1;
  }
  const drawInput = {
    ...plan,
    instances: drawBuffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    gradTable: null,
  };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  let repackCalls = 0;
  const originalRepack = renderer._repackLegacyPlanItems.bind(renderer);
  renderer._repackLegacyPlanItems = (...args) => {
    repackCalls += 1;
    return originalRepack(...args);
  };
  const ctx = { viewport: VP };
  if (ctxPackedMarker) ctx.packed = { instanceStream: KERNEL_STREAM };
  const stats = renderer.drawPlan(drawInput, drawPacked, ctx);
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  const instances = [];
  for (const d of draws) {
    for (let i = 0; i < d.instances; i += 1) {
      instances.push({
        extra: fetchInstancedAttribute(d, LOC.aExtra, i),
        params: fetchInstancedAttribute(d, LOC.aParams, i),
      });
    }
  }
  return { stats, instances, repackCalls };
}

test('M414 renderer: kernel-expanded stream is never repacked even when items.length === count', () => {
  const { plan, packed } = buildCanonicalTriggerPlan();
  assert.equal(plan.items.length, 1);
  assert.equal(packed.instanceCount, 1, '1:1 gradient-only frame');
  const out = drawWith(plan, packed, { packedMarker: true });
  assert.equal(out.repackCalls, 0, 'kernel-expanded stream skipped the legacy repack');
  assert.equal(out.instances.length, 1);
  assert.equal(out.instances[0].extra[0], 77, 'uploaded the provided packed stream, not a repacked buffer');
});

test('M414 renderer: identical plan without the kernel-expanded marker still repacks (control)', () => {
  const { plan, packed } = buildCanonicalTriggerPlan();
  const out = drawWith(plan, packed, {});
  assert.equal(out.repackCalls, 1, 'non-kernel plan still canonicalizes through the legacy repack');
  assert.equal(out.instances.length, 1);
  assert.notEqual(out.instances[0].extra[0], 77, 'repack rebuilt the instance instead of uploading the sentinel buffer');
});

test('M414 renderer: kernel-expanded marker on ctx.packed also blocks the repack', () => {
  const { plan, packed } = buildCanonicalTriggerPlan();
  const out = drawWith(plan, packed, { ctxPackedMarker: true });
  assert.equal(out.repackCalls, 0);
  assert.equal(out.instances[0].extra[0], 77);
});
