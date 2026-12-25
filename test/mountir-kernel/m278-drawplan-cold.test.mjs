// M278: drawPlan mount cold-path optimization — output equivalence + allocation regression.
// Pins the M278 draw-plan.mjs changes (in-place pool-slot writes via _claimPoolSlot,
// per-component text-geometry reuse, flat visibility/scissor scans, incremental _order,
// cached batchKeys) to identical observable output: pool bytes, logical boxes, draw
// segments, _order, and bindings. Pure Node, no kernel/wasm dependency.
import test from 'node:test';
import assert from 'node:assert/strict';

import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import {
  createFullSceneBundle,
  createCardBackTemplate,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import {
  V_STRIDE,
  V_FLOATS,
  V_OFFSETS,
  packFillInstance,
  packRingInstance,
  packGradientInstance,
} from '../../prototypes/mountir/batch/instance-layout.mjs';
import {
  computeTextQuadsLocal,
  computeProgressBox,
} from '../../prototypes/mountir/draw-plan.mjs';

function makePlan(bundle = createFullSceneBundle(), capacity = 16384) {
  const normalized = (bundle && bundle.order && bundle.templates && bundle.templates[bundle.order[0]] && bundle.templates[bundle.order[0]].descriptor)
    ? bundle
    : normalizeBundle(bundle);
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
  });
  const drawPlan = new MountDrawPlan({ bundle: normalized, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity });
  return { drawPlan, runtime, bundle: normalized };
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
    targets: binding.targets ? binding.targets.map((t) => ({ kind: t.kind, poolSlots: Array.from(t.poolSlots), viewIndices: Array.from(t.viewIndices) })) : null,
    geometry: binding.geometry ? {
      maxChars: binding.geometry.maxChars,
      quadW: binding.geometry.quadW,
      quadH: binding.geometry.quadH,
      stepX: binding.geometry.stepX,
      fixedPositions: binding.geometry.fixedPositions,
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
        nodeId: p.node.id,
      }))]),
      bindings: Array.from(c.bindings.entries()).map(([name, b]) => [name, serializeBinding(b)]),
      textValues: Array.from(c.textValues.entries()),
      progressValues: Array.from(c.progressValues.entries()),
    })),
  };
}

function assertPlansEquivalent(a, b, message) {
  assert.equal(a.pool.slotCount, b.pool.slotCount, `${message}: slotCount`);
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

function assertSlotEqualsPacked(plan, slot, expected, label) {
  assert.equal(expected.length, V_FLOATS, `${label}: packed instance is ${V_FLOATS} floats`);
  for (let f = 0; f < V_FLOATS; f += 1) {
    assert.equal(
      plan.pool.slotF32[slot * V_FLOATS + f],
      expected[f],
      `${label}: slot ${slot} float ${f} equals pack* output`,
    );
  }
}

test('M278: in-place pool writes are byte-identical to pack* packing', () => {
  // Reference arm: compare every mounted slot against the exported pack*
  // builders. The in-place *-At writers must produce exactly the same
  // 52 floats as pack*Instance (fill via snap path, ring/gradient via
  // frameRect, glyph via the same field layout). Progress track/fill use
  // axisAligned:false, which equals packFillInstance's snap path only for
  // integer-aligned rects; all preset boxes are integer-aligned.
  const cols = {
    fill: [0.2, 0.4, 0.6, 0.9],
    ring: [0.3, 0.5, 0.7, 1],
    grad: [0.4, 0.6, 0.8, 1],
    text: [1, 0.9, 0.7, 1],
    track: [0.1, 0.12, 0.2, 1],
    pfill: [0.35, 0.78, 1, 1],
  };
  const packBundle = {
    bundleId: 'm278-pack-check',
    templates: [{
      name: 'packCheck',
      templateId: 'mountir.m278.pack-check',
      componentShapeKey: 'm278.pack-check/v1',
      group: 'packCheck',
      nodes: [
        { id: 'fillNode', kind: 'rect', box: [10, 20, 80, 40], radii: 6, color: cols.fill, opacity: 0.9, group: 'packCheck' },
        { id: 'ringNode', kind: 'ring', box: [12, 22, 76, 36], radii: 5, insets: 3, color: cols.ring, opacity: 1, group: 'packCheck' },
        { id: 'gradNode', kind: 'gradient', box: [14, 24, 72, 32], radii: 4, group: 'packCheck', gradient: { angleDeg: 180, stops: [{ color: cols.grad, pos: 0 }, { color: [0.1, 0.2, 0.3, 1], pos: 1 }] } },
        { id: 'barNode', kind: 'progress', box: [10, 70, 60, 10], radii: 3, trackColor: cols.track, fillColor: cols.pfill, progress: 0.5, opacity: 1, group: 'packCheck', slot: { name: 'progress', type: 'progress', initial: 0.5 } },
        { id: 'labelNode', kind: 'text', box: [10, 90, 60, 20], text: 'A1', fontSize: 16, charAdvance: 10, maxChars: 3, align: 'center', textColor: cols.text, opacity: 1, group: 'packCheck', slot: { name: 'label', type: 'text', fixedWidth: 60 } },
      ],
    }],
  };
  const { drawPlan: packPlan, bundle: packNormalized } = makePlan(packBundle);
  packPlan.mount([{ template: 'packCheck', key: 'p0', x: 0, y: 0 }]);
  const packComp = packPlan.components[0];
  const nodesById = new Map(packNormalized.templates.packCheck.nodes.map((n) => [n.id, n]));
  const partsByNode = packComp.nodeParts.get('fillNode');
  assertSlotEqualsPacked(packPlan, partsByNode[0].poolSlot, packFillInstance({
    rect: nodesById.get('fillNode').box, radii: nodesById.get('fillNode').radii,
    color: nodesById.get('fillNode').color, opacity: nodesById.get('fillNode').opacity,
  }), 'fill');
  const ringNode = nodesById.get('ringNode');
  assertSlotEqualsPacked(packPlan, packComp.nodeParts.get('ringNode')[0].poolSlot, packRingInstance({
    rect: ringNode.box, radii: ringNode.radii, color: ringNode.color, insets: ringNode.insets, opacity: ringNode.opacity,
  }), 'ring');
  const gradNode = nodesById.get('gradNode');
  assertSlotEqualsPacked(packPlan, packComp.nodeParts.get('gradNode')[0].poolSlot, packGradientInstance({
    rect: gradNode.box, radii: gradNode.radii, paramRow: gradNode.gradientRow, opacity: gradNode.opacity, color: gradNode.color,
  }), 'gradient');
  const barNode = nodesById.get('barNode');
  const barParts = packComp.nodeParts.get('barNode');
  const trackPart = barParts.find((p) => p.kindLabel === 'track');
  const fillPart = barParts.find((p) => p.kindLabel === 'fill');
  assertSlotEqualsPacked(packPlan, trackPart.poolSlot, packFillInstance({
    rect: barNode.box, radii: barNode.radii, color: barNode.trackColor, opacity: barNode.opacity, axisAligned: false,
  }), 'progress track');
  const fillRect = computeProgressBox(barNode, barNode.initialProgress);
  assertSlotEqualsPacked(packPlan, fillPart.poolSlot, packFillInstance({
    rect: [fillRect[0], fillRect[1], fillRect[2] - fillRect[0], fillRect[3] - fillRect[1]],
    radii: barNode.radii, color: barNode.fillColor, opacity: barNode.opacity, axisAligned: false,
  }), 'progress fill');
  const labelNode = nodesById.get('labelNode');
  const labelBinding = packComp.bindings.get('label');
  const { quads } = computeTextQuadsLocal(labelNode.text, labelBinding.geometry);
  const AUX0 = V_OFFSETS.AUX0 / 4;
  assert.equal(labelBinding.quadPoolSlots.length, quads.length, 'glyph quad count matches computeTextQuadsLocal');
  for (let q = 0; q < quads.length; q += 1) {
    const slot = labelBinding.quadPoolSlots[q];
    const base = slot * V_FLOATS;
    assert.equal(packPlan.pool.slotF32[base + AUX0], quads[q].glyphIndex, `glyph ${q} AUX0 matches computeTextQuadsLocal`);
    // M315: quadH is fractional (baseline snapped to integer CSS px) and the pool
    // stores Float32, so compare the Float32-rounded rect.
    assert.deepEqual(
      [packPlan.pool.slotF32[base], packPlan.pool.slotF32[base + 1], packPlan.pool.slotF32[base + 2], packPlan.pool.slotF32[base + 3]],
      quads[q].rect.map((v) => Math.fround(v)),
      `glyph ${q} rect matches computeTextQuadsLocal`,
    );
  }

  // Independent-mount arm: two legacy mounts must stay byte-identical
  // (guards leaked state and slot-order drift).
  const a = makePlan().drawPlan;
  a.mount(fullSceneInstances());
  const b = makePlan().drawPlan;
  b.mount(fullSceneInstances());
  assertPlansEquivalent(a, b, 'independent legacy mounts');

  // Deferred arm: no slots claimed; bindings/geometry must match the legacy
  // plan's shape except pool-backed fields stay empty/-1 per defer contract.
  const deferred = makePlan().drawPlan;
  deferred.mount(fullSceneInstances(), { deferPoolPacking: true });
  assert.equal(deferred.pool.slotCount, 0, 'defer mode claims no pool slots');
  assert.deepEqual(deferred._order, [], 'defer mode leaves _order empty until repack');
  assert.equal(deferred.components.length, a.components.length, 'defer mounts the same components');
  for (let i = 0; i < deferred.components.length; i += 1) {
    const dc = deferred.components[i];
    const ac = a.components[i];
    assert.equal(dc.key, ac.key, `component ${i} key`);
    assert.equal(dc.bindings.size, ac.bindings.size, `component ${i} binding count`);
    for (const [name, binding] of dc.bindings) {
      assert.ok(ac.bindings.has(name), `legacy plan has binding ${name}`);
      assert.equal(binding.type, ac.bindings.get(name).type, `binding ${name} type`);
    }
  }
});

test('M278: legacy mount claims slots only via _claimPoolSlot (no temporary pack instances)', () => {
  // Tooth: if the mount path regresses to pack*Instance temporaries it must
  // call _addPoolSlot with a non-null instance. The M278 path delegates to
  // _addPoolSlot(null) and writes in place, so every call carries null.
  const origAdd = MountDrawPlan.prototype._addPoolSlot;
  const seen = [];
  MountDrawPlan.prototype._addPoolSlot = function (initialF32) {
    seen.push(initialF32 === null ? 'null' : 'instance');
    return origAdd.call(this, initialF32);
  };
  try {
    const { drawPlan } = makePlan();
    drawPlan.mount(fullSceneInstances());
    assert.equal(seen.length, 333, `one pool claim per part (got ${seen.length})`);
    assert.ok(seen.every((s) => s === 'null'), 'every mount slot claim passes null (in-place write, no temp instance)');
    assert.equal(drawPlan.pool.slotCount, 333);
  } finally {
    MountDrawPlan.prototype._addPoolSlot = origAdd;
  }
});

test('M278: text binding geometry matches pool quad rects and AUX0 glyph indices', () => {
  // The pre-M278 path computed computeTextSlotGeometry twice per text node
  // (node loop + binding loop); computation count is not observable through
  // the public API, so pin the contract: binding.geometry is the exact
  // geometry the glyph slots were packed with — quad rects and AUX0 glyph
  // indices in the pool must agree with it.
  const { drawPlan } = makePlan();
  drawPlan.mount(fullSceneInstances());
  let textBindings = 0;
  for (const comp of drawPlan.components) {
    for (const binding of comp.bindings.values()) {
      if (binding.type !== 'text' || binding.prototypeTextBlock) continue;
      textBindings += 1;
      const geo = binding.geometry;
      assert.ok(geo, `binding ${binding.name} carries geometry`);
      assert.equal(binding.quadPoolSlots.length, geo.maxChars, `quad count == maxChars for ${binding.name}`);
      assert.equal(binding.glyphFloatOffsets.length, geo.maxChars, `glyphFloatOffsets length for ${binding.name}`);
      // Initial instance slots overrides rewrite AUX0 via _writeTextBinding,
      // so the expected glyph indices come from the component's effective
      // text (textValues), not the node's template text.
      const effectiveText = comp.textValues.has(binding.name) ? comp.textValues.get(binding.name) : binding.node.text;
      const expectedQuads = computeTextQuadsLocal(effectiveText, geo).quads;
      for (let qi = 0; qi < binding.quadPoolSlots.length; qi += 1) {
        const slot = binding.quadPoolSlots[qi];
        const base = slot * 52;
        const rect = [
          drawPlan.pool.slotF32[base],
          drawPlan.pool.slotF32[base + 1],
          drawPlan.pool.slotF32[base + 2],
          drawPlan.pool.slotF32[base + 3],
        ];
        assert.equal(rect[0], geo.baseX + qi * geo.stepX, `glyph ${qi} x0 matches geometry baseX+step`);
        assert.equal(rect[1], geo.startY, `glyph ${qi} y0 matches geometry startY`);
        assert.equal(rect[2] - rect[0], geo.quadW, `glyph ${qi} quadW`);
        assert.ok(Math.abs((rect[3] - rect[1]) - geo.quadH) < 1e-4, `glyph ${qi} quadH (Float32 storage of snapped quadH)`);
        assert.deepEqual(rect, expectedQuads[qi].rect.map((v) => Math.fround(v)), `glyph ${qi} rect matches computeTextQuadsLocal`);
        assert.equal(
          drawPlan.pool.slotF32[base + V_OFFSETS.AUX0 / 4],
          expectedQuads[qi].glyphIndex,
          `glyph ${qi} AUX0 matches computeTextQuadsLocal`,
        );
        assert.equal(
          binding.glyphFloatOffsets[qi],
          slot * V_FLOATS + V_OFFSETS.AUX0 / 4,
          `glyph ${qi} float offset points at AUX0`,
        );
      }
    }
  }
  assert.ok(textBindings > 0, 'full scene has non-block text bindings');
});

test('M278: _order is the exact concatenation of component poolSlots after legacy mount', () => {
  const { drawPlan } = makePlan();
  drawPlan.mount(fullSceneInstances());
  const expected = [];
  for (const c of drawPlan.components) expected.push(...c.poolSlots);
  assert.deepEqual(Array.from(drawPlan._order), expected);
  assert.deepEqual(Array.from(drawPlan.pool.order), expected);
  // Draw segments partition the order with no gaps/overlaps.
  const segments = drawPlan.getDrawSegments();
  let total = 0;
  for (const seg of segments) {
    assert.equal(seg.firstInstance, total, 'segment firstInstance is contiguous');
    total += seg.count;
    assert.equal(seg.poolSlots.length, seg.count, 'segment poolSlots length == count');
  }
  assert.equal(total, expected.length, 'segments cover the whole order');
});

test('M278: cold legacy mount stays within a generous budget (regression tripwire, not a gate)', (t) => {
  const { drawPlan } = makePlan();
  // Warm the JIT on a throwaway plan, then time one fresh cold-style mount.
  const warm = makePlan().drawPlan;
  warm.mount(fullSceneInstances());
  const t0 = performance.now();
  drawPlan.mount(fullSceneInstances());
  const ms = performance.now() - t0;
  t.diagnostic(`M278 warm-JIT fresh mount: ${ms.toFixed(2)}ms (slots=${drawPlan.pool.slotCount})`);
  assert.equal(drawPlan.pool.slotCount, 333);
  assert.ok(ms < 500, `full-scene legacy mount must stay well under 500ms after warmup (got ${ms.toFixed(1)}ms)`);
});

test('M278: failed mount leaves order/segments/pack maps consistent after recovery (P2-1)', () => {
  // Regression: the incremental _order push used to happen before the
  // fallible initial-override loop, so a caught mount() error leaked the
  // failed component's slots into _order; pool.order then included orphans
  // while drawSegments (derived from components) skipped them, and a later
  // recovery mount packed its instances at wrong positions. Pre-fix code
  // fails the assertions below (orphan slots 11..21 stay in the order).
  const { drawPlan } = makePlan();
  drawPlan.mount([{ template: 'cardTile', key: 'ok1', x: 10, y: 20 }]);
  const beforeOrder = Array.from(drawPlan.pool.order);
  const beforeSlots = drawPlan.pool.slotCount;
  assert.throws(
    () => drawPlan.mount([{ template: 'cardTile', key: 'bad1', x: 0, y: 0, slots: { progress: 2 } }]),
    RangeError,
    'out-of-range progress override still throws',
  );
  // The failed mount must not publish anything: order keeps the pre-mount
  // snapshot and segments still cover exactly the mounted components.
  assert.deepEqual(Array.from(drawPlan._order), beforeOrder, '_order unchanged by failed mount');
  assert.deepEqual(Array.from(drawPlan.pool.order), beforeOrder, 'pool.order unchanged by failed mount');
  assert.equal(drawPlan.components.length, 1, 'failed component is not registered');
  drawPlan.mount([{ template: 'cardTile', key: 'ok2', x: 30, y: 40 }]);
  const expected = [];
  for (const c of drawPlan.components) expected.push(...c.poolSlots);
  assert.equal(drawPlan.components.length, 2, 'recovery mount registered');
  assert.deepEqual(Array.from(drawPlan.pool.order), expected, 'pool.order equals component slots after recovery');
  assert.deepEqual(Array.from(drawPlan._order), expected, '_order equals component slots after recovery');
  assert.ok(drawPlan.pool.slotCount > beforeSlots, 'pool grew for the recovery mount');
  for (let i = 0; i < expected.length; i += 1) {
    const slot = expected[i];
    assert.equal(drawPlan.pool.slotToPack[slot], i, `slotToPack[${slot}]`);
    assert.equal(drawPlan.pool.packToSlot[i], slot, `packToSlot[${i}]`);
  }
  const segments = drawPlan.getDrawSegments();
  assert.deepEqual(segments.flatMap((s) => s.poolSlots), expected, 'segments cover exactly the component slots');
  let total = 0;
  for (const seg of segments) {
    assert.equal(seg.firstInstance, total, 'segment firstInstance is contiguous');
    total += seg.count;
  }
  assert.equal(total, expected.length, 'segment total == order length');
});

test('M278: small-capacity growth and overflow semantics survive in-place claims', () => {
  // Pool grows by doubling when a claim exceeds the buffer; capacity overflow
  // still raises the same error as _addPoolSlot (InstancePool.addSlot fires
  // first at slotCount == capacity).
  const { drawPlan } = makePlan(createFullSceneBundle(), 16);
  drawPlan.mount([{ template: 'cardTile', key: 'k0', x: 10, y: 20 }]);
  assert.equal(drawPlan.pool.slotCount, 11);
  assert.ok(drawPlan.pool.slotF32.length >= 11 * 52, 'grown buffer covers live slots');

  const tiny = makePlan({ bundleId: 't1', templates: [createCardBackTemplate()] }, 4).drawPlan;
  assert.throws(
    () => tiny.mount([{ template: 'cardTile', key: 'k0', x: 0, y: 0 }]),
    /InstancePool: capacity exceeded/,
    'overflow past pool capacity still throws the InstancePool error',
  );
});
