// M311: cold JS round-2 optimizations — lazy pool buffers, lazy dirty queues,
// lazy text scratch. Equivalence teeth: legacy-sized reference arm vs optimized
// arm must produce identical pool bytes, bindings, boxes, segments and dirty
// ranges across mount (legacy + defer paths), updateSlot burst, and flush.
// M311-R2 adds teeth for the kernel rebind path: packedF32 growth in
// applyKernelDrawList (M-2 latent drift), inline dirty-queue growth past the
// initial cap and across multiple doublings (M-1/M-5), and a genuinely
// executing defer-scratch lazy-allocation test (P2-1: the R1 version's
// selection predicate could never match on the defer path, so its assert
// block never ran).
// Pure Node, no kernel/wasm dependency.
import test from 'node:test';
import assert from 'node:assert/strict';

import { MountDrawPlan, computeTextSlotGeometry, computeTextQuadsLocal } from '../../prototypes/mountir/draw-plan.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { V_STRIDE, V_FLOATS, V_OFFSETS } from '../../prototypes/mountir/batch/instance-layout.mjs';

function makePlan(capacity = 16384) {
  const bundle = normalizeBundle(createFullSceneBundle());
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
  });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity });
  return { drawPlan, runtime, bundle };
}

function fullSceneInstances() {
  return [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
}

function poolUsedBytes(plan) {
  const used = plan.pool.slotCount * V_STRIDE;
  return new Uint8Array(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used).slice();
}

function serializeBinding(binding) {
  return {
    name: binding.name,
    type: binding.type,
    blockSlot: binding.blockSlot !== undefined ? binding.blockSlot : null,
    fillPoolSlot: binding.fillPoolSlot !== undefined ? binding.fillPoolSlot : null,
    quadPoolSlots: binding.quadPoolSlots ? Array.from(binding.quadPoolSlots) : null,
    glyphFloatOffsets: binding.glyphFloatOffsets ? Array.from(binding.glyphFloatOffsets) : null,
    poolSlots: binding.poolSlots ? Array.from(binding.poolSlots) : null,
    visibleOpacities: binding.visibleOpacities ? Array.from(binding.visibleOpacities) : null,
    scratchLen: binding.scratchGlyphs ? binding.scratchGlyphs.length : null,
    geometry: binding.geometry ? {
      maxChars: binding.geometry.maxChars,
      quadW: binding.geometry.quadW,
      quadH: binding.geometry.quadH,
      stepX: binding.geometry.stepX,
      baseX: binding.geometry.baseX,
      startY: binding.geometry.startY,
      xs: Array.from(binding.geometry.xs),
    } : null,
  };
}

function serializePlanState(plan) {
  return {
    poolOrder: Array.from(plan.pool.order),
    underscoreOrder: Array.from(plan._order),
    drawSegments: plan.getDrawSegments(),
    logicalBoxes: plan.getLogicalBoxes(),
    slotCount: plan.pool.slotCount,
    capacity: plan.pool.capacity,
    components: plan.components.map((c) => ({
      key: c.key,
      poolSlots: Array.from(c.poolSlots),
      localRects: c.localRects.map((r) => Array.from(r)),
      baseOpacities: Array.from(c.baseOpacities),
      nodeParts: Array.from(c.nodeParts.entries()).map(([nodeId, parts]) => [nodeId, parts.map((p) => ({
        kindLabel: p.kindLabel,
        poolSlot: p.poolSlot,
        quadIndex: p.quadIndex === undefined ? null : p.quadIndex,
        localRect: Array.from(p.localRect),
      }))]),
      bindings: Array.from(c.bindings.entries()).map(([name, b]) => [name, serializeBinding(b)]),
      textValues: Array.from(c.textValues.entries()),
      progressValues: Array.from(c.progressValues.entries()),
    })),
  };
}

function assertPlansEquivalent(a, b, message) {
  assert.equal(a.pool.slotCount, b.pool.slotCount, `${message}: slotCount`);
  assert.equal(a.pool.capacity, b.pool.capacity, `${message}: logical capacity`);
  const bytesA = poolUsedBytes(a);
  const bytesB = poolUsedBytes(b);
  assert.equal(bytesA.length, bytesB.length, `${message}: pool bytes length`);
  for (let i = 0; i < bytesA.length; i += 1) {
    if (bytesA[i] !== bytesB[i]) {
      assert.fail(`${message}: pool byte diff at ${i} (slot ${Math.floor(i / V_STRIDE)}, byte ${i % V_STRIDE})`);
    }
  }
  assert.deepEqual(serializePlanState(a), serializePlanState(b), `${message}: order/segments/boxes/components/bindings`);
}

test('M311: constructor no longer pre-allocates capacity-sized pool or dirty queues', () => {
  const { drawPlan } = makePlan(16384);
  assert.equal(drawPlan.pool.capacity, 16384, 'logical capacity unchanged (ensureInstanceBuffer reads it)');
  assert.ok(drawPlan.pool.slotF32.length < 16384 * V_FLOATS, `slotF32 starts small (got ${drawPlan.pool.slotF32.length})`);
  assert.ok(drawPlan.pool.packedF32.length < 16384 * V_FLOATS, `packedF32 starts small (got ${drawPlan.pool.packedF32.length})`);
  assert.equal(drawPlan.dirtyOffsets.length, 8192, 'dirty queues start at 8192, not capacity*32');
  assert.equal(drawPlan.dirtyLengths.length, 8192);
  assert.equal(drawPlan.pool.slotToPack.length, 16384, 'slot-index maps keep full-capacity size');
  assert.equal(drawPlan.pool.packToSlot.length, 16384);
});

test('M311: small explicit capacities keep exact old sizes', () => {
  const { drawPlan } = makePlan(64);
  assert.equal(drawPlan.pool.capacity, 64);
  assert.equal(drawPlan.pool.slotF32.length, 64 * V_FLOATS);
  assert.equal(drawPlan.pool.packedF32.length, 64 * V_FLOATS);
  assert.equal(drawPlan.dirtyOffsets.length, 8192);
});

test('M311: legacy mount on lazy pool is byte-identical to reference arm beyond initial size', () => {
  const opt = makePlan(16384).drawPlan;
  const ref = makePlan(16384).drawPlan;
  // Reference arm simulates old behavior by pre-sizing buffers to capacity.
  ref.pool.slotF32 = new Float32Array(16384 * V_FLOATS);
  ref.pool.packedF32 = new Float32Array(16384 * V_FLOATS);
  const instances = fullSceneInstances();
  opt.mount(instances);
  ref.mount(instances);
  assertPlansEquivalent(opt, ref, 'legacy mount full scene');
  assert.ok(opt.pool.slotF32.length >= opt.pool.slotCount * V_FLOATS, 'grown slotF32 covers live slots');
  assert.ok(opt.pool.packedF32.length >= opt.pool.slotCount * V_FLOATS, 'grown packedF32 covers live slots');
});

test('M311: defer mount leaves text scratch null until kernel-style write allocates it', () => {
  const { drawPlan } = makePlan(16384);
  const mounted = drawPlan.mount(buildHudInstances({ handCount: 5 }), { deferPoolPacking: true });
  assert.ok(mounted.length > 0);
  for (const { component } of mounted) {
    for (const binding of component.bindings.values()) {
      if (binding.type === 'text' && !binding.prototypeTextBlock) {
        assert.equal(binding.scratchGlyphs, null, `defer text binding ${binding.name} starts with null scratch`);
        assert.deepEqual(binding.quadPoolSlots, [], 'defer quad slots empty before repack');
      }
    }
  }
});

const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;

// Build the writable state applyKernelDrawList would establish on the kernel
// rebind (geometry + quad slots bound to real pool slots), then perform a
// real _writeTextBinding. Two arms over identical fresh mounts: lazy arm
// keeps the defer null scratch; reference arm pre-allocates exactly like the
// pre-M311 legacy binding constructor. Both must land identical pool bytes
// and identical scratch contents.
function exerciseDeferTextWrite(preallocateScratch) {
  const { drawPlan } = makePlan(16384);
  drawPlan.mount(buildHudInstances({ handCount: 5 }), { deferPoolPacking: true });
  const comp = drawPlan.components.find((c) => [...c.bindings.values()].some((b) => b.type === 'text' && !b.prototypeTextBlock));
  assert.ok(comp, 'a component with a non-prototype text binding exists');
  const binding = [...comp.bindings.values()].find((b) => b.type === 'text' && !b.prototypeTextBlock);
  assert.equal(binding.geometry, undefined, 'defer leaves geometry unset until repack');
  assert.deepEqual(binding.quadPoolSlots, [], 'defer leaves quad slots empty until repack');
  const geo = computeTextSlotGeometry(binding.node, drawPlan.glyphMetrics);
  binding.geometry = geo;
  const { quads } = computeTextQuadsLocal(binding.node.text, geo);
  assert.equal(quads.length, geo.maxChars, 'quad count covers maxChars for this fixture text');
  // Claim real pool slots (the defer mount claimed none) so the write lands
  // in live storage, exactly as a kernel rebind would bind it.
  binding.quadPoolSlots = quads.map(() => drawPlan._claimPoolSlot());
  binding.glyphFloatOffsets = new Int32Array(binding.quadPoolSlots.map((s) => s * V_FLOATS + AUX0_FLOAT));
  if (preallocateScratch) binding.scratchGlyphs = new Float32Array(binding.node.maxChars || 1);
  else assert.equal(binding.scratchGlyphs, null, 'lazy arm starts with null scratch');
  const scratchBefore = binding.scratchGlyphs;
  const changed = drawPlan._writeTextBinding(comp.handle, comp, binding, '99', false);
  const writtenBytes = new Uint8Array(drawPlan.pool.slotF32.buffer, drawPlan.pool.slotF32.byteOffset, drawPlan.pool.slotCount * V_STRIDE).slice();
  const scratch = binding.scratchGlyphs ? Array.from(binding.scratchGlyphs) : null;
  return { changed, scratchBefore, scratchLen: binding.scratchGlyphs ? binding.scratchGlyphs.length : null, maxChars: geo.maxChars, writtenBytes, scratch };
}

test('M311-R2 (P2-1): defer text write lazily allocates scratch and matches pre-allocated arm byte-for-byte', () => {
  const lazy = exerciseDeferTextWrite(false);
  const ref = exerciseDeferTextWrite(true);
  assert.equal(lazy.scratchBefore, null, 'lazy arm had null scratch before first write');
  assert.ok(lazy.scratchLen >= lazy.maxChars, `lazy scratch allocated to geometry size (len ${lazy.scratchLen} >= maxChars ${lazy.maxChars})`);
  assert.equal(lazy.changed, true, 'write reports a change against zero-filled slots');
  assert.equal(ref.changed, lazy.changed, 'changed flag matches pre-allocated arm');
  assert.deepEqual(lazy.scratch, ref.scratch, 'scratch contents identical across arms');
  assert.equal(lazy.writtenBytes.length, ref.writtenBytes.length, 'pool byte length identical across arms');
  for (let i = 0; i < lazy.writtenBytes.length; i += 1) {
    assert.equal(lazy.writtenBytes[i], ref.writtenBytes[i], `pool byte ${i} identical across arms`);
  }
});

test('M311: dirty queues grow on demand without overflow flag at old cap', () => {
  const { drawPlan } = makePlan(16384);
  // Push more ranges than the initial 8192 queue.
  for (let i = 0; i < 9000; i += 1) drawPlan._markDirtyByteRange(i * 4, 4);
  assert.equal(drawPlan.dirtyCount, 9000, 'all ranges recorded after growth');
  assert.equal(drawPlan.dirtyOverflow, false, 'growth records instead of overflowing');
  assert.equal(drawPlan.dirtyOffsets[8999], 8999 * 4);
  assert.equal(drawPlan.dirtyLengths[8999], 4);
  // _collectMergedUploadRanges merges the grown queue normally (no overflow
  // fallback). flushUploads would replace ranges with the full-repack total
  // (slotCount is 0 here, so []), so assert on the collector directly.
  const ranges = drawPlan._collectMergedUploadRanges(0);
  assert.deepEqual(ranges, [{ byteOffset: 0, byteLength: 9000 * 4 }], 'grown queue merges to one interval');
  assert.equal(drawPlan.dirtyCount, 0, 'collector drains the queue');
});

test('M311-R2 (M-5): dirty queues survive multiple doublings via _markDirtyByteRange', () => {
  const { drawPlan } = makePlan(16384);
  // 20000 entries force two growth steps (8192 -> 16384 -> 32768).
  for (let i = 0; i < 20000; i += 1) drawPlan._markDirtyByteRange(i * 100, 4);
  assert.equal(drawPlan.dirtyCount, 20000, 'all entries recorded across two doublings');
  assert.equal(drawPlan.dirtyOverflow, false, 'no overflow after multi-step growth');
  assert.ok(drawPlan.dirtyOffsets.length >= 20000, 'queue backing store grew past 20000');
  assert.equal(drawPlan.dirtyOffsets[0], 0);
  assert.equal(drawPlan.dirtyOffsets[19999], 19999 * 100);
  assert.equal(drawPlan.dirtyLengths[19999], 4);
  const ranges = drawPlan._collectMergedUploadRanges(0);
  assert.equal(ranges.length, 20000, 'disjoint ranges stay disjoint after merging');
  assert.deepEqual(ranges[0], { byteOffset: 0, byteLength: 4 });
  assert.deepEqual(ranges[19999], { byteOffset: 19999 * 100, byteLength: 4 });
});

// Build N kernel draw items for one rect node of the hud component. Sparse
// x placement (stride 1000) keeps differing floats in separated runs so the
// inline dirty scan queues many disjoint entries instead of one merged run.
function rectDrawItems(drawPlan, count) {
  const comp = drawPlan.components.find((c) => c.key === 'hud');
  assert.ok(comp, 'hud component exists');
  const node = comp.compiled.nodes.find((n) => n.kind === 'rect');
  assert.ok(node, 'hud rect node exists');
  const items = [];
  for (let i = 0; i < count; i += 1) {
    items.push({
      compKey: comp.key,
      nodeId: node.id,
      node,
      kindLabel: 'rect',
      kind: 'rect',
      localRect: [i * 1000, 0, i * 1000 + 10, 10],
      opacity: 1,
      baseOpacity: 1,
    });
  }
  return items;
}

test('M311-R2 (M-1): applyKernelDrawList inline dirty scan grows queues on demand', () => {
  const { drawPlan } = makePlan(16384);
  drawPlan.mount([...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })]);
  // First apply consumes _needsInitialFullUpload (full-repack branch skips
  // the dirty scan); the second apply exercises the inline scan against a
  // queue that must grow past its 8192 initial cap.
  drawPlan.applyKernelDrawList(rectDrawItems(drawPlan, 2), {});
  drawPlan.dirtyCount = 0;
  drawPlan.dirtyOverflow = false;
  drawPlan.applyKernelDrawList(rectDrawItems(drawPlan, 9000), {});
  assert.equal(drawPlan.dirtyOverflow, false, 'inline growth records instead of overflowing');
  assert.ok(drawPlan.dirtyCount > 8192, `inline scan queued more than the initial cap (dirtyCount ${drawPlan.dirtyCount})`);
  assert.ok(drawPlan.dirtyOffsets.length > 8192, 'inline growth enlarged the backing store');
  const ranges = drawPlan._collectMergedUploadRanges(0);
  assert.ok(ranges.length > 1, 'separated runs remain separate merged ranges');
  for (let i = 1; i < ranges.length; i += 1) {
    assert.ok(ranges[i].byteOffset > ranges[i - 1].byteOffset, 'merged ranges ascending and disjoint');
  }
});

test('M311-R2 (M-2): kernel rebind past initial pool grows packedF32 so setOrder+flush match slot bytes', () => {
  const { drawPlan } = makePlan(16384);
  drawPlan.mount(buildHudInstances({ handCount: 5 }), { deferPoolPacking: true });
  assert.equal(drawPlan.pool.packedF32.length, 512 * V_FLOATS, 'packed buffer starts at the lazy 512-slot size');
  // 600 live slots exceed the lazy initial size; the old rebind path left
  // packedF32 at 512 slots and pool.flush() threw "offset is out of bounds".
  drawPlan.applyKernelDrawList(rectDrawItems(drawPlan, 600), {});
  assert.equal(drawPlan.pool.slotCount, 600);
  assert.ok(drawPlan.pool.packedF32.length >= drawPlan.pool.slotF32.length, 'packedF32 covers the rebound slot buffer');
  const order = Array.from({ length: drawPlan.pool.slotCount }, (_, i) => i);
  drawPlan.pool.setOrder(order);
  const ranges = drawPlan.pool.flush();
  const usedBytes = drawPlan.pool.slotCount * V_STRIDE;
  assert.deepEqual(ranges, [{ byteOffset: 0, byteLength: usedBytes }], 'full repack flush covers all live bytes');
  const packedUsed = new Uint8Array(drawPlan.pool.packedF32.buffer, drawPlan.pool.packedF32.byteOffset, usedBytes);
  const slotUsed = new Uint8Array(drawPlan.pool.slotF32.buffer, drawPlan.pool.slotF32.byteOffset, usedBytes);
  for (let i = 0; i < usedBytes; i += 1) {
    assert.equal(packedUsed[i], slotUsed[i], `packed byte ${i} matches slot byte after rebind flush`);
  }
});

test('M311: pool growth past initial live size preserves earlier slot bytes', () => {
  const { drawPlan } = makePlan(16384);
  const instances = fullSceneInstances();
  drawPlan.mount(instances);
  const before = poolUsedBytes(drawPlan).slice();
  const slotCountBefore = drawPlan.pool.slotCount;
  // Mount more instances to force growth well past the 512-slot initial pool.
  const extra = buildDeckCardInstances({ count: 40 });
  for (const item of extra) item.key = `grow-${item.key}`;
  drawPlan.mount(extra);
  assert.ok(drawPlan.pool.slotCount > slotCountBefore, 'slot count grew');
  const after = poolUsedBytes(drawPlan);
  for (let i = 0; i < before.length; i += 1) {
    assert.equal(after[i], before[i], `prefix byte ${i} preserved across growth`);
  }
});

test('M311: capacity guard still throws pool capacity exceeded at logical cap', () => {
  const { drawPlan } = makePlan(24);
  // Fill a tiny pool via legacy mounts until the guard trips.
  let threw = false;
  try {
    for (let k = 0; k < 20; k += 1) {
      drawPlan.mount([{ template: 'handCard', key: `cap-${k}`, x: 0, y: 0 }]);
    }
  } catch (err) {
    threw = /pool capacity exceeded|InstancePool: capacity exceeded/.test(String(err && err.message));
  }
  assert.equal(threw, true, 'exceeding logical capacity throws');
});
