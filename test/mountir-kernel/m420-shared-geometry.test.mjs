// M438: shared text geometry for same-template instances (M420 survey §4 P2-1).
// applyKernelDrawList's text rebind, the legacy mount path and the kernel L1
// update path all resolve text geometry through MountDrawPlan._sharedTextGeometry:
// same-template instances that resolve the same node, effective box and glyph
// metrics share one frozen geometry object, while distinct compiled templates
// never share even when their node definitions are identical. Shared geometries
// are frozen (including xs) so a mutation through one binding cannot leak into
// a peer; reassigning one binding's geometry is per-binding only. Pins the
// M420/M428/M433 DPR1 and simulated native DPR2 hashes and L1 updateSlot.
// Pure Node, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  createFallbackGlyphMetrics,
  glyphSlotIndex,
} from '../../prototypes/mountir/text-atlas.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createEnginePlaceholderBundle } from '../../prototypes/mountir/mountir.mjs';
import {
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import {
  MountDrawPlan,
  computeTextQuadsLocal,
  computeTextSlotGeometry,
} from '../../prototypes/mountir/draw-plan.mjs';
import { OwnRustKernelMountController } from '../../prototypes/mountir/own-kernel-session.mjs';
import { V_FLOATS, V_OFFSETS, V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const EXPECTED_DPR1_POOL = 'f2b575f57edf68661d51515dfdf2d85b5fc3d365831937a519f2f30260895046';
const EXPECTED_DPR1_BOX = '273d092ba50e0b566632a0d43582b6487226226346c5a27895d9a3b661f4fd88';
const EXPECTED_NATIVE_DPR2_POOL = '0b6e9e11006c1f31f3d273dc22260880183e301c34e3235abf6f9fc3a2538d98';
const EXPECTED_NATIVE_DPR2_BOX = 'f1ad53a63de1afb81585d383d613b51ced86a262f6c0bb7a6019790df459b51b';
const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;

const provider = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });

function fullInstances() {
  return [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
}

function poolHash(plan) {
  const used = plan.pool.slotCount * V_STRIDE;
  return crypto.createHash('sha256').update(Buffer.from(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used)).digest('hex');
}

function boxHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan.getLogicalBoxes())).digest('hex');
}

function poolUsedBytes(plan) {
  return new Uint8Array(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, plan.pool.slotCount * V_STRIDE).slice();
}

function poolGlyphIndex(plan, slotIndex) {
  return plan.pool.slotF32[slotIndex * V_FLOATS + AUX0_FLOAT];
}

function textBindings(drawPlan) {
  const out = [];
  for (const comp of drawPlan.components) {
    for (const binding of comp.bindings.values()) {
      if (binding.type === 'text' && !binding.prototypeTextBlock) out.push({ comp, binding });
    }
  }
  return out;
}

function bindingsByKey(drawPlan) {
  const map = new Map();
  for (const { comp, binding } of textBindings(drawPlan)) {
    if (!map.has(comp.key)) map.set(comp.key, new Map());
    map.get(comp.key).set(binding.name, binding);
  }
  return map;
}

function serializeGeometry(geo) {
  const out = {
    maxChars: geo.maxChars,
    quadW: geo.quadW,
    quadH: geo.quadH,
    stepX: geo.stepX,
    fixedPositions: geo.fixedPositions,
    baseX: geo.baseX,
    startY: geo.startY,
    designStartY: geo.designStartY,
    designQuadW: geo.designQuadW,
    designQuadH: geo.designQuadH,
    baselineY: geo.baselineY,
    designBaseline: geo.designBaseline,
    xs: Array.from(geo.xs),
  };
  if (geo.native) {
    out.native = geo.native;
    out.nativeDpr = geo.nativeDpr;
    out.nativeFontPx = geo.nativeFontPx;
    out.atlasSlotBase = geo.atlasSlotBase;
  }
  return out;
}

function expectedGlyphValues(geometry, text) {
  const maxChars = geometry.maxChars;
  const codes = [];
  for (let i = 0; i < text.length && codes.length < maxChars; i += 1) {
    const gi = glyphSlotIndex(text.charCodeAt(i));
    if (gi >= 0) codes.push(gi);
  }
  const base = geometry.native ? (geometry.atlasSlotBase || 0) : 0;
  const out = [];
  for (let i = 0; i < maxChars; i += 1) out.push(i < codes.length ? base + codes[i] : -1);
  return out;
}

function makeLegacySetup({ bundle: rawBundle = createFullSceneBundle(), glyphMetrics = createFallbackGlyphMetrics() } = {}) {
  const bundle = normalizeBundle(rawBundle);
  const runtime = createRuntime({ advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex] });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 16384 });
  return { bundle, runtime, drawPlan, glyphMetrics };
}

async function setupKernel({ bundle: rawBundle = createFullSceneBundle(), nativeDpr = null } = {}) {
  const glyphMetrics = createFallbackGlyphMetrics();
  if (nativeDpr) glyphMetrics.nativeDpr = nativeDpr;
  const ctrl = await OwnRustKernelMountController.create({
    kernelWasmBytes: readOwnKernelWasm(),
    bundle: createEnginePlaceholderBundle(),
    runtime: createRuntime(),
    drawPlan: null,
    glyphMetrics,
    viewport: { width: 390, height: 844, dpr: 1 },
    textProvider: provider,
  });
  const bundle = normalizeBundle(rawBundle);
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
    metricsRev: 0,
    rootPx: 16,
  });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 16384 });
  ctrl.attachTo({ bundle, runtime, drawPlan, glyphMetrics, viewport: { width: 390, height: 844, dpr: 1 } });
  return { ctrl, bundle, runtime, drawPlan, glyphMetrics };
}

function twinTemplateBundle() {
  const labelNode = () => ({
    id: 'label', kind: 'text', box: [4, 6, 80, 24], text: '11', fontSize: 16,
    charAdvance: 10, maxChars: 4, align: 'center', textColor: [1, 1, 1, 1],
    slot: { name: 'label', type: 'text', fixedWidth: 80 },
  });
  return {
    bundleId: 'm438-twin-templates',
    templates: [
      { name: 'twinA', templateId: 'm438.twin-a', nodes: [labelNode()] },
      { name: 'twinB', templateId: 'm438.twin-b', nodes: [labelNode()] },
    ],
  };
}

function twinInstances() {
  return [
    { template: 'twinA', key: 'a0', x: 0, y: 0 },
    { template: 'twinA', key: 'a1', x: 120, y: 0 },
    { template: 'twinB', key: 'b0', x: 0, y: 60 },
    { template: 'twinB', key: 'b1', x: 120, y: 60 },
  ];
}

test('M438: legacy mount shares one frozen geometry per same-template node (38 bindings -> 9 objects)', () => {
  const { drawPlan, glyphMetrics } = makeLegacySetup();
  drawPlan.mount(fullInstances());
  const list = textBindings(drawPlan);
  assert.equal(list.length, 38, 'preset scene has 38 non-prototype text bindings');
  const byKey = bindingsByKey(drawPlan);
  const geometries = new Set(list.map(({ binding }) => binding.geometry));
  assert.equal(geometries.size, 9, '38 text bindings collapse to 9 unique geometry objects');
  for (const { comp, binding } of list) {
    const geo = binding.geometry;
    assert.ok(geo && geo.maxChars > 0, `${comp.key}:${binding.name} has geometry`);
    assert.equal(Object.isFrozen(geo), true, `${comp.key}:${binding.name} geometry is frozen`);
    assert.equal(Object.isFrozen(geo.xs), true, `${comp.key}:${binding.name} xs is frozen`);
    assert.deepEqual(
      serializeGeometry(geo),
      serializeGeometry(computeTextSlotGeometry(binding.node, glyphMetrics)),
      `${comp.key}:${binding.name} shared geometry equals fresh computeTextSlotGeometry`,
    );
  }
  const cardGeo = byKey.get('card-0').get('level').geometry;
  for (let i = 1; i < 22; i += 1) {
    assert.equal(byKey.get(`card-${i}`).get('level').geometry, cardGeo, `card-${i} shares cardTile levelText geometry`);
  }
  const handCost = [];
  const handLevel = [];
  for (let i = 0; i < 5; i += 1) {
    handCost.push(byKey.get(`hand-${i}`).get('cost').geometry);
    handLevel.push(byKey.get(`hand-${i}`).get('level').geometry);
  }
  for (let i = 1; i < 5; i += 1) {
    assert.equal(handCost[i], handCost[0], `hand-${i} cost shares hand-0 cost geometry`);
    assert.equal(handLevel[i], handLevel[0], `hand-${i} level shares hand-0 level geometry`);
  }
  assert.notEqual(handCost[0], handLevel[0], 'distinct text nodes in one template do not share geometry');
  assert.notEqual(cardGeo, handLevel[0], 'cardTile and handCard levelText are distinct template nodes');
  assert.notEqual(byKey.get('shell').get('capacity').geometry, byKey.get('shell').get('avgElixir').geometry);
  const hudGeos = ['timer', 'leftCrowns', 'rightCrowns', 'elixirValue'].map((name) => byKey.get('hud').get(name).geometry);
  assert.equal(new Set(hudGeos).size, 4, 'battleHud text nodes each have their own geometry');
});

test('M438: legacy cold/warm mounts stay byte-identical and reuse shared geometry', () => {
  const { drawPlan } = makeLegacySetup();
  drawPlan.mount(fullInstances());
  const coldPool = poolUsedBytes(drawPlan);
  const coldBoxes = drawPlan.getLogicalBoxes();
  const coldHash = crypto.createHash('sha256').update(coldPool).digest('hex');
  const coldGeo = bindingsByKey(drawPlan).get('card-0').get('level').geometry;
  assert.equal(new Set(textBindings(drawPlan).map(({ binding }) => binding.geometry)).size, 9, 'cold legacy mount has 9 shared geometries');
  drawPlan.reset();
  drawPlan.mount(fullInstances());
  const warmPool = poolUsedBytes(drawPlan);
  assert.equal(warmPool.length, coldPool.length, 'warm legacy pool length unchanged');
  if (Buffer.compare(Buffer.from(warmPool), Buffer.from(coldPool)) !== 0) {
    assert.fail('warm legacy mount pool bytes differ from cold mount');
  }
  assert.equal(crypto.createHash('sha256').update(warmPool).digest('hex'), coldHash, 'warm legacy pool hash equals cold mount');
  assert.deepEqual(drawPlan.getLogicalBoxes(), coldBoxes, 'warm legacy logical boxes equal cold mount');
  const warmByKey = bindingsByKey(drawPlan);
  assert.equal(warmByKey.get('card-0').get('level').geometry, coldGeo, 'warm legacy mount reuses the cached geometry object');
  assert.equal(new Set(textBindings(drawPlan).map(({ binding }) => binding.geometry)).size, 9, 'warm legacy mount keeps 9 shared geometries');
});

test('M438: kernel cold/warm mount shares geometry per template and keeps DPR1 baseline hashes', async () => {
  const { ctrl, drawPlan, glyphMetrics } = await setupKernel();
  try {
    ctrl.mount(fullInstances(), {});
    assert.equal(drawPlan.components.length, 29, 'cold mount registers 29 components');
    assert.equal(drawPlan.pool.slotCount, 333, 'cold mount packs 333 slots');
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'cold DPR1 pool bytes equal M420/M428/M433 baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'cold DPR1 logical boxes equal M420/M428/M433 baseline');
    const list = textBindings(drawPlan);
    assert.equal(list.length, 38, 'preset scene has 38 non-prototype text bindings');
    const byKey = bindingsByKey(drawPlan);
    const unique = new Set(list.map(({ binding }) => binding.geometry));
    assert.equal(unique.size, 9, 'kernel rebind shares geometry: 38 bindings -> 9 objects');
    for (const { comp, binding } of list) {
      const box = binding.kernelBox || binding.node.box;
      assert.ok(binding.geometry && binding.geometry.maxChars > 0, `${comp.key}:${binding.name} has geometry`);
      assert.equal(Object.isFrozen(binding.geometry), true, `${comp.key}:${binding.name} geometry is frozen`);
      assert.equal(Object.isFrozen(binding.geometry.xs), true, `${comp.key}:${binding.name} xs is frozen`);
      assert.deepEqual(
        serializeGeometry(binding.geometry),
        serializeGeometry(computeTextSlotGeometry(binding.node, glyphMetrics, box)),
        `${comp.key}:${binding.name} geometry equals computeTextSlotGeometry for the kernel box`,
      );
    }
    const cardGeo = byKey.get('card-0').get('level').geometry;
    for (let i = 1; i < 22; i += 1) {
      assert.equal(byKey.get(`card-${i}`).get('level').geometry, cardGeo, `card-${i} shares cardTile levelText geometry`);
    }
    const handCost0 = byKey.get('hand-0').get('cost').geometry;
    const handLevel0 = byKey.get('hand-0').get('level').geometry;
    for (let i = 1; i < 5; i += 1) {
      assert.equal(byKey.get(`hand-${i}`).get('cost').geometry, handCost0, `hand-${i} cost shares hand-0 cost geometry`);
      assert.equal(byKey.get(`hand-${i}`).get('level').geometry, handLevel0, `hand-${i} level shares hand-0 level geometry`);
    }
    assert.notEqual(handLevel0, cardGeo, '16px handCard levelText does not share cardTile geometry');
    assert.notEqual(handCost0, handLevel0, 'handCard costText and levelText do not share geometry');

    // Warm remount on the same plan: reset + mount reproduces the same bytes
    // and reuses the cached shared geometry objects.
    drawPlan.reset();
    ctrl.mount(fullInstances(), {});
    assert.equal(drawPlan.components.length, 29, 'warm mount registers 29 components');
    assert.equal(drawPlan.pool.slotCount, 333, 'warm mount packs 333 slots');
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'warm remount pool bytes equal cold baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'warm remount logical boxes equal cold baseline');
    const warmByKey = bindingsByKey(drawPlan);
    assert.equal(warmByKey.get('card-0').get('level').geometry, cardGeo, 'warm remount reuses cached cardTile geometry object');
    assert.equal(warmByKey.get('hand-0').get('cost').geometry, handCost0, 'warm remount reuses cached handCard geometry object');
    assert.equal(new Set(textBindings(drawPlan).map(({ binding }) => binding.geometry)).size, 9, 'warm kernel mount keeps 9 shared geometries');
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M438: simulated native DPR2 kernel mount shares geometry and keeps baseline hashes', async () => {
  const { ctrl, drawPlan, glyphMetrics } = await setupKernel({ nativeDpr: 2 });
  try {
    ctrl.mount(fullInstances(), {});
    assert.equal(drawPlan.pool.slotCount, 333, 'native DPR2 mount packs 333 slots');
    assert.equal(poolHash(drawPlan), EXPECTED_NATIVE_DPR2_POOL, 'native DPR2 pool bytes equal M420/M428 baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_NATIVE_DPR2_BOX, 'native DPR2 logical boxes equal M420/M428 baseline');
    const list = textBindings(drawPlan);
    assert.equal(list.length, 38);
    const unique = new Set(list.map(({ binding }) => binding.geometry));
    assert.equal(unique.size, 9, 'native DPR2 also shares geometry: 38 bindings -> 9 objects');
    for (const { comp, binding } of list) {
      assert.equal(binding.geometry.native, true, `${comp.key}:${binding.name} uses native page geometry`);
      assert.equal(Object.isFrozen(binding.geometry), true, `${comp.key}:${binding.name} geometry is frozen`);
      assert.equal(Object.isFrozen(binding.geometry.xs), true, `${comp.key}:${binding.name} xs is frozen`);
    }
    const byKey = bindingsByKey(drawPlan);
    assert.equal(byKey.get('hud').get('leftCrowns').geometry.atlasSlotBase, 384, '22px native page 4');
    assert.equal(byKey.get('hand-0').get('level').geometry.atlasSlotBase, 96, '16px native page 1');
    assert.equal(byKey.get('hud').get('timer').geometry.atlasSlotBase, 0, '24px reuses the 48px base page');
    const cardGeo = byKey.get('card-0').get('level').geometry;
    for (let i = 1; i < 22; i += 1) {
      assert.equal(byKey.get(`card-${i}`).get('level').geometry, cardGeo, `native card-${i} shares geometry`);
    }
    const cardBinding = byKey.get('card-0').get('level');
    assert.deepEqual(
      serializeGeometry(cardGeo),
      serializeGeometry(computeTextSlotGeometry(cardBinding.node, glyphMetrics, cardBinding.kernelBox || cardBinding.node.box)),
      'native shared geometry equals computeTextSlotGeometry for the kernel box',
    );
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M438: cross-template isolation - identical templates never share geometry objects', async () => {
  const legacy = makeLegacySetup({ bundle: twinTemplateBundle() });
  legacy.drawPlan.mount(twinInstances());
  const lByKey = bindingsByKey(legacy.drawPlan);
  const a0 = lByKey.get('a0').get('label').geometry;
  const a1 = lByKey.get('a1').get('label').geometry;
  const b0 = lByKey.get('b0').get('label').geometry;
  const b1 = lByKey.get('b1').get('label').geometry;
  assert.equal(a0, a1, 'legacy twinA instances share geometry');
  assert.equal(b0, b1, 'legacy twinB instances share geometry');
  assert.notEqual(a0, b0, 'legacy twinA and twinB geometry objects are distinct despite identical node definitions');
  assert.deepEqual(serializeGeometry(a0), serializeGeometry(b0), 'twin templates compute identical values without sharing the object');
  assert.equal(new Set([a0, b0]).size, 2, 'legacy twin bundle has exactly two geometry objects');

  const kernel = await setupKernel({ bundle: twinTemplateBundle() });
  try {
    kernel.ctrl.mount(twinInstances(), {});
    const kByKey = bindingsByKey(kernel.drawPlan);
    const ka0 = kByKey.get('a0').get('label').geometry;
    const ka1 = kByKey.get('a1').get('label').geometry;
    const kb0 = kByKey.get('b0').get('label').geometry;
    const kb1 = kByKey.get('b1').get('label').geometry;
    assert.equal(ka0, ka1, 'kernel twinA instances share geometry');
    assert.equal(kb0, kb1, 'kernel twinB instances share geometry');
    assert.notEqual(ka0, kb0, 'kernel twinA and twinB geometry objects are distinct despite identical boxes');
    assert.deepEqual(serializeGeometry(ka0), serializeGeometry(kb0), 'kernel twin templates compute identical values without sharing the object');
    assert.equal(new Set([ka0, kb0]).size, 2, 'kernel twin bundle has exactly two geometry objects');
    for (const geo of [ka0, kb0]) {
      assert.equal(Object.isFrozen(geo), true, 'kernel twin geometry is frozen');
      assert.equal(Object.isFrozen(geo.xs), true, 'kernel twin xs is frozen');
    }
  } finally {
    try { kernel.ctrl.dispose(); } catch {}
  }
});

test('M438: cache key isolates distinct effective boxes and glyph metrics for the same template node', async () => {
  const { ctrl, drawPlan, glyphMetrics } = await setupKernel();
  try {
    ctrl.mount(fullInstances(), {});
    const comp = drawPlan.components.find((c) => c.key === 'card-1');
    const binding = comp.bindings.get('level');
    const node = binding.node;
    const boxA = [12, 108, 84, 24];
    const boxB = [12, 109, 84, 24];
    const geoA = drawPlan._sharedTextGeometry(comp.compiled, node, glyphMetrics, boxA);
    const geoA2 = drawPlan._sharedTextGeometry(comp.compiled, node, glyphMetrics, boxA.slice());
    const geoB = drawPlan._sharedTextGeometry(comp.compiled, node, glyphMetrics, boxB);
    assert.equal(geoA, binding.geometry, 'identical effective box hits the cached instance geometry');
    assert.equal(geoA2, geoA, 'equal box values hit the same geometry regardless of array identity');
    assert.notEqual(geoB, geoA, 'a different effective box computes a distinct geometry object');
    assert.deepEqual(serializeGeometry(geoA), serializeGeometry(computeTextSlotGeometry(node, glyphMetrics, boxA)));
    assert.deepEqual(serializeGeometry(geoB), serializeGeometry(computeTextSlotGeometry(node, glyphMetrics, boxB)));
    assert.notDeepEqual(serializeGeometry(geoB), serializeGeometry(geoA), 'tooth: shifting the box changes geometry values');
    const otherMetrics = createFallbackGlyphMetrics();
    const geoOther = drawPlan._sharedTextGeometry(comp.compiled, node, otherMetrics, boxA);
    assert.notEqual(geoOther, geoA, 'a different glyphMetrics object does not reuse cached geometry');
    assert.deepEqual(serializeGeometry(geoOther), serializeGeometry(geoA), 'equal metrics values produce equal geometry values');
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M438: mutation isolation - shared geometry is frozen and one binding cannot perturb a peer', async () => {
  const { ctrl, drawPlan } = await setupKernel();
  try {
    ctrl.mount(fullInstances(), {});
    const byKey = bindingsByKey(drawPlan);
    const a = byKey.get('card-0').get('level');
    const b = byKey.get('card-1').get('level');
    const geo = a.geometry;
    assert.equal(geo, b.geometry, 'fixture: card-0 and card-1 share one geometry object');
    const beforeValues = serializeGeometry(geo);
    const beforePool = poolHash(drawPlan);
    const beforeBoxes = boxHash(drawPlan);
    assert.equal(Object.isFrozen(geo), true, 'shared geometry object is frozen');
    assert.throws(() => { geo.quadW = -1; }, TypeError, 'writing a geometry scalar throws in strict mode');
    assert.throws(() => { geo.startY = 999; }, TypeError, 'writing a geometry position throws');
    assert.throws(() => { geo.extra = 1; }, TypeError, 'adding a geometry property throws');
    const xs0 = b.geometry.xs[0];
    assert.throws(() => { geo.xs[0] = -12345; }, TypeError, 'nested xs write is rejected');
    assert.equal(b.geometry.xs[0], xs0, 'nested xs write cannot leak from card-0 to card-1');
    assert.deepEqual(serializeGeometry(a.geometry), beforeValues, 'card-0 geometry values unchanged after mutation attempts');
    assert.deepEqual(serializeGeometry(b.geometry), beforeValues, 'card-1 geometry values unchanged after mutation attempts');
    assert.equal(poolHash(drawPlan), beforePool, 'pool bytes unchanged after mutation attempts');
    assert.equal(boxHash(drawPlan), beforeBoxes, 'logical boxes unchanged after mutation attempts');

    // Reassigning one binding's geometry (as an L1/L2 rebind would) touches only
    // that binding; the peer keeps the shared object and its quad geometry.
    const fresh = computeTextSlotGeometry(a.node, drawPlan.glyphMetrics, a.kernelBox || a.node.box);
    fresh.quadW = -7;
    a.geometry = fresh;
    assert.equal(a.geometry, fresh);
    assert.equal(b.geometry, geo, 'peer still holds the shared geometry object');
    assert.deepEqual(serializeGeometry(b.geometry), beforeValues, 'peer values unchanged after reassignment');
    assert.deepEqual(
      computeTextQuadsLocal('11', b.geometry).quads.map((q) => q.rect),
      computeTextQuadsLocal('11', geo).quads.map((q) => q.rect),
      'peer quads still come from intact geometry',
    );
    assert.equal(poolHash(drawPlan), beforePool, 'pool bytes unchanged after per-binding reassignment');
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M438: L1 updateSlot works on shared geometry without cross-instance bleed (kernel + legacy)', async () => {
  const { ctrl, drawPlan } = await setupKernel();
  try {
    ctrl.mount(fullInstances(), {});
    const byKey = bindingsByKey(drawPlan);
    const handBindings = [0, 1, 2, 3, 4].map((i) => byKey.get(`hand-${i}`).get('level'));
    const sharedGeo = handBindings[0].geometry;
    for (let i = 1; i < 5; i += 1) assert.equal(handBindings[i].geometry, sharedGeo, `hand-${i} shares geometry before L1 update`);
    const beforeAux = handBindings.map((b) => b.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)));
    const cardBinding = byKey.get('card-0').get('level');
    const cardAuxBefore = cardBinding.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s));

    const res = ctrl.updateSlot('hand-0', 'level', '7');
    assert.equal(res.tier, 1, 'L1 update accepted');
    assert.equal(res.changed, true, 'L1 update changes hand-0');
    assert.equal(res.kernelCalled, false, 'L1 update stays local');
    assert.equal(res.kernelRoute, 'L1-local-only');
    assert.equal(res.reason, 'ok');
    assert.equal(handBindings[0].geometry, sharedGeo, 'hand-0 keeps the shared geometry object after L1 recompute');
    for (let i = 1; i < 5; i += 1) assert.equal(handBindings[i].geometry, sharedGeo, `hand-${i} geometry identity untouched`);
    const expectedAfter = expectedGlyphValues(sharedGeo, '7');
    assert.deepEqual(handBindings[0].quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)), expectedAfter, 'hand-0 AUX0 follows the new text');
    assert.notDeepEqual(expectedAfter, beforeAux[0], 'tooth: new text changes hand-0 glyph indexes');
    for (let i = 1; i < 5; i += 1) {
      assert.deepEqual(handBindings[i].quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)), beforeAux[i], `hand-${i} pool glyph indexes untouched`);
      const peer = drawPlan.components.find((c) => c.key === `hand-${i}`);
      assert.equal(peer.textValues.get('level'), '11', `hand-${i} text value untouched`);
    }
    assert.deepEqual(cardBinding.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)), cardAuxBefore, 'cardTile glyphs untouched by hand L1 update');
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after L1 update on shared geometry');
  } finally {
    try { ctrl.dispose(); } catch {}
  }

  const { drawPlan: legacyPlan } = makeLegacySetup();
  legacyPlan.mount(fullInstances());
  const lByKey = bindingsByKey(legacyPlan);
  const lHands = [0, 1, 2, 3, 4].map((i) => lByKey.get(`hand-${i}`).get('level'));
  const lShared = lHands[0].geometry;
  for (let i = 1; i < 5; i += 1) assert.equal(lHands[i].geometry, lShared, `legacy hand-${i} shares geometry`);
  const lBefore = lHands.map((b) => b.quadPoolSlots.map((s) => poolGlyphIndex(legacyPlan, s)));
  const lRes = legacyPlan.updateSlot('hand-0', 'level', '7');
  assert.equal(lRes.tier, 1, 'legacy updateSlot L1 accepted');
  assert.equal(lRes.changed, true, 'legacy updateSlot changes hand-0');
  assert.equal(lHands[0].geometry, lShared, 'legacy geometry identity unchanged by updateSlot');
  const lExpected = expectedGlyphValues(lShared, '7');
  assert.deepEqual(lHands[0].quadPoolSlots.map((s) => poolGlyphIndex(legacyPlan, s)), lExpected, 'legacy hand-0 AUX0 follows the new text');
  assert.notDeepEqual(lExpected, lBefore[0], 'tooth: legacy update changes hand-0 glyph indexes');
  for (let i = 1; i < 5; i += 1) {
    assert.deepEqual(lHands[i].quadPoolSlots.map((s) => poolGlyphIndex(legacyPlan, s)), lBefore[i], `legacy hand-${i} untouched`);
  }
});
