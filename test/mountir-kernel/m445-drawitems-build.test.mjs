// M445: S group drawItems build cost (M420 survey §4 P2-2).
// _syncPoolFromKernel's cold drawItems build now:
//  - skips nodeMeta.get for slot-less plan steps (211 -> 61 lookups on the
//    preset scene) while slot-bearing steps keep the M322 metaSlotName parity;
//  - allocates localBox only for progress/text nodes (211 -> 61 boxes) and
//    writes kernelBox: null on vector drawItems while preserving the 13-key
//    drawItem shape/order (no consumer reads kernelBox from vector items);
//  - resolves slot text with one textValues.get (plus a `resolved` flag that
//    preserves the old has+get behavior for stored undefined/missing keys and
//    the meta/model fallbacks) and skips String() when the value is a string.
// Pins the M420/M428/M433/M438 DPR1 pool/box hashes, drawItem shape and
// grouped-counts/shared-geometry contracts, with negative teeth for each
// lookup/allocation reduction. Pure Node, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics, glyphSlotIndex } from '../../prototypes/mountir/text-atlas.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createEnginePlaceholderBundle } from '../../prototypes/mountir/mountir.mjs';
import {
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { OwnRustKernelMountController } from '../../prototypes/mountir/own-kernel-session.mjs';
import { V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const EXPECTED_DPR1_POOL = 'f2b575f57edf68661d51515dfdf2d85b5fc3d365831937a519f2f30260895046';
const EXPECTED_DPR1_BOX = '273d092ba50e0b566632a0d43582b6487226226346c5a27895d9a3b661f4fd88';
const DRAW_ITEM_KEYS = ['compKey', 'nodeId', 'node', 'kindLabel', 'kind', 'quadIndex', 'glyphIndex', 'active', 'localRect', 'rect', 'opacity', 'baseOpacity', 'kernelBox'];
const SLOT_KINDS = new Set(['track', 'fill', 'glyph', 'prototypeTextBlock']);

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

function sumOf(counts) {
  let sum = 0;
  for (let i = 0; i < counts.length; i += 1) sum += counts[i];
  return sum;
}

function expectedCountsFor(plan, items) {
  const counts = new Int32Array(plan.components.length);
  const indexByKey = new Map(plan.components.map((c, i) => [c.key, i]));
  for (const item of items) {
    const ci = indexByKey.get(item.compKey);
    assert.ok(ci !== undefined, `drawItem compKey '${item.compKey}' maps to a component`);
    counts[ci] += 1;
  }
  return counts;
}

async function setup() {
  const glyphMetrics = createFallbackGlyphMetrics();
  const ctrl = await OwnRustKernelMountController.create({
    kernelWasmBytes: readOwnKernelWasm(),
    bundle: createEnginePlaceholderBundle(),
    runtime: createRuntime(),
    drawPlan: null,
    glyphMetrics,
    viewport: { width: 390, height: 844, dpr: 1 },
    textProvider: provider,
  });
  const bundle = normalizeBundle(createFullSceneBundle());
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
    metricsRev: 0,
    rootPx: 16,
  });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 16384 });
  ctrl.attachTo({ bundle, runtime, drawPlan, glyphMetrics, viewport: { width: 390, height: 844, dpr: 1 } });
  return { ctrl, bundle, runtime, drawPlan, glyphMetrics };
}

function captureApply(drawPlan) {
  const calls = [];
  const origApply = drawPlan.applyKernelDrawList;
  drawPlan.applyKernelDrawList = function captureApplyImpl(items, options, groupedCounts) {
    calls.push({ items, options, groupedCounts });
    return origApply.call(this, items, options, groupedCounts);
  };
  return {
    calls,
    restore: () => { drawPlan.applyKernelDrawList = origApply; },
  };
}

function spyFallback(drawPlan) {
  const calls = [];
  const orig = drawPlan._groupKernelDrawItemsFallback;
  drawPlan._groupKernelDrawItemsFallback = function spyFallbackHelper(drawItems) {
    calls.push(drawItems);
    return orig.call(this, drawItems);
  };
  return { calls, restore: () => { drawPlan._groupKernelDrawItemsFallback = orig; } };
}

function referenceSlotDef(node) {
  if (!node.slots) return null;
  const wanted = node.kind === 'progress' ? 'progress' : 'text';
  for (let si = 0; si < node.slots.length; si += 1) {
    if (node.slots[si].type === wanted) return node.slots[si];
  }
  return null;
}

function canonicalizeItems(items) {
  return items.map((item) => ({
    compKey: item.compKey,
    nodeId: item.nodeId,
    kindLabel: item.kindLabel,
    kind: item.kind,
    quadIndex: item.quadIndex,
    glyphIndex: item.glyphIndex,
    active: item.active,
    localRect: Array.from(item.localRect),
    rect: Array.from(item.rect),
    opacity: item.opacity,
    baseOpacity: item.baseOpacity,
    kernelBox: item.kernelBox === null ? null : Array.from(item.kernelBox),
  }));
}

// Exact pre-M445 has+get text lookup, kept as the oracle for the new single-get path.
function referenceTextString(ctrl, comp, step, textValues) {
  let binding = step.binding;
  if (binding === undefined && step.slotDef) binding = comp.bindings.get(step.slotDef.name);
  const slotDef = step.slotDef;
  let curText;
  if (binding && slotDef && textValues.has(slotDef.name)) {
    curText = textValues.get(slotDef.name);
  } else if (slotDef) {
    const metaSlotName = step.metaSlotName;
    if (!metaSlotName) {
      const meta = ctrl.tree.nodeMeta.get(step.nodeKey);
      if (meta && meta.slotName && textValues.has(meta.slotName)) curText = textValues.get(meta.slotName);
    } else if (textValues.has(metaSlotName)) {
      curText = textValues.get(metaSlotName);
    }
  }
  const modelByKey = ctrl.lastKernelResult.model && ctrl.lastKernelResult.model.byKey ? ctrl.lastKernelResult.model.byKey : null;
  if (curText === undefined && modelByKey) {
    const modelNode = modelByKey.get(step.nodeKey);
    if (modelNode && modelNode.text !== undefined) curText = modelNode.text;
  }
  if (curText === undefined) curText = step.node.text;
  return String(curText || '');
}

function expectedGlyphSlots(str, maxChars) {
  const codes = [];
  for (let i = 0; i < str.length && codes.length < maxChars; i += 1) {
    const gi = glyphSlotIndex(str.charCodeAt(i));
    if (gi >= 0) codes.push(gi);
  }
  const out = [];
  for (let q = 0; q < maxChars; q += 1) {
    out.push({ active: q < codes.length, glyphIndex: q < codes.length ? codes[q] : -1 });
  }
  return out;
}

test('M445: cold mount keeps DPR1 hashes, uniform drawItem shape and slot-only kernelBox', async () => {
  const { ctrl, drawPlan } = await setup();
  const fallback = spyFallback(drawPlan);
  const apply = captureApply(drawPlan);
  try {
    const mounted = ctrl.mount(fullInstances(), {});
    assert.equal(mounted.length, 29);
    assert.equal(drawPlan.components.length, 29);
    assert.equal(drawPlan.pool.slotCount, 333);
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'cold pool bytes equal M420/M428/M433/M438 baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'cold logical boxes equal M420/M428/M433/M438 baseline');
    assert.equal(apply.calls.length, 1, 'cold mount applies one kernel draw list');
    assert.equal(fallback.calls.length, 0, 'grouped counts path skips the Map grouping fallback');

    const { items, groupedCounts } = apply.calls[0];
    assert.ok(groupedCounts instanceof Int32Array, 'M433 grouped counts intact');
    assert.equal(groupedCounts.length, 29);
    assert.equal(sumOf(groupedCounts), items.length);
    assert.deepEqual(Array.from(groupedCounts), Array.from(expectedCountsFor(drawPlan, items)));
    assert.equal(items.length, 333);

    const rects = ctrl.lastKernelResult.rects;
    const kindCounts = {};
    let slotBoxItems = 0;
    let vectorBoxItems = 0;
    for (const item of items) {
      assert.deepEqual(Object.keys(item), DRAW_ITEM_KEYS, `uniform drawItem shape for ${item.kindLabel} (${item.compKey}::${item.nodeId})`);
      kindCounts[item.kindLabel] = (kindCounts[item.kindLabel] || 0) + 1;
      if (SLOT_KINDS.has(item.kindLabel)) {
        assert.ok(Array.isArray(item.kernelBox) && item.kernelBox.length === 4, `${item.compKey}::${item.nodeId} ${item.kindLabel}: slot item carries a kernelBox array`);
        const b = rects.get(`${item.compKey}::${item.nodeId}`);
        const root = rects.get(item.compKey);
        assert.ok(b && root, `${item.compKey}::${item.nodeId}: kernel rect present`);
        assert.deepEqual(item.kernelBox, [b.x - root.x, b.y - root.y, b.w, b.h], `${item.compKey}::${item.nodeId}: slot kernelBox equals local kernel box`);
        slotBoxItems += 1;
      } else {
        assert.equal(item.kernelBox, null, `${item.compKey}::${item.nodeId} ${item.kindLabel}: vector item keeps kernelBox: null`);
        vectorBoxItems += 1;
      }
    }
    assert.deepEqual(kindCounts, { track: 23, fill: 23, glyph: 137, rect: 78, ring: 42, gradient: 30 });
    assert.equal(slotBoxItems, 183, '46 progress items + 137 glyph items carry a kernelBox array');
    assert.equal(vectorBoxItems, 150, '150 vector items keep kernelBox: null (no localBox allocation)');

    const textBindings = [];
    for (const comp of drawPlan.components) {
      for (const binding of comp.bindings.values()) {
        if (binding.type === 'text' && !binding.prototypeTextBlock) textBindings.push(binding);
      }
    }
    assert.equal(textBindings.length, 38, 'preset scene has 38 non-prototype text bindings');
    assert.equal(new Set(textBindings.map((b) => b.geometry)).size, 9, 'M438 shared geometry intact: 38 bindings -> 9 objects');
    for (const binding of textBindings) {
      assert.equal(binding.scratchGlyphs, null, 'M428 lazy scratchGlyphs intact after kernel mount');
    }

    // Direct re-sync uses the cached plan (no plan rebuild) and keeps the
    // baseline bytes, shape, grouped counts and kernelBox split.
    apply.restore();
    const resync = captureApply(drawPlan);
    try {
      const res = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
      assert.equal(res.drawItemCount, 333);
      assert.equal(resync.calls.length, 1);
      assert.ok(resync.calls[0].groupedCounts instanceof Int32Array, 're-sync keeps grouped counts');
      assert.equal(sumOf(resync.calls[0].groupedCounts), 333);
      const resyncItems = resync.calls[0].items;
      assert.equal(resyncItems.length, 333);
      let resyncSlotBoxes = 0;
      let resyncVectorBoxes = 0;
      for (const item of resyncItems) {
        assert.deepEqual(Object.keys(item), DRAW_ITEM_KEYS, `re-sync drawItem shape for ${item.kindLabel}`);
        if (SLOT_KINDS.has(item.kindLabel)) {
          assert.ok(Array.isArray(item.kernelBox), `re-sync ${item.kindLabel}: slot kernelBox array`);
          resyncSlotBoxes += 1;
        } else {
          assert.equal(item.kernelBox, null, `re-sync ${item.kindLabel}: vector kernelBox null`);
          resyncVectorBoxes += 1;
        }
      }
      assert.equal(resyncSlotBoxes, 183);
      assert.equal(resyncVectorBoxes, 150);
      assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 're-sync pool bytes equal baseline');
      assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 're-sync logical boxes equal baseline');
    } finally {
      resync.restore();
    }
  } finally {
    apply.restore();
    fallback.restore();
    try { ctrl.dispose(); } catch {}
  }
});

test('M445: slot-less plan steps never consult nodeMeta; slot steps keep metaSlotName parity', async () => {
  const { ctrl, drawPlan } = await setup();
  const apply = captureApply(drawPlan);
  try {
    ctrl.mount(fullInstances(), {});
    apply.restore();

    const slotKeys = new Set();
    const slotLessKeys = [];
    let totalSteps = 0;
    for (const comp of drawPlan.components) {
      const plan = ctrl._poolSyncPlanFor(comp);
      assert.equal(plan.steps.length, comp.compiled.nodes.length);
      for (let ni = 0; ni < plan.steps.length; ni += 1) {
        const step = plan.steps[ni];
        const node = comp.compiled.nodes[ni];
        const refSlotDef = referenceSlotDef(node);
        assert.equal(step.slotDef, refSlotDef, `${comp.key}::${node.id}: slotDef matches reference scan`);
        totalSteps += 1;
        const rawMeta = ctrl.tree.nodeMeta.get(step.nodeKey);
        const rawMetaSlotName = rawMeta && rawMeta.slotName ? rawMeta.slotName : null;
        if (refSlotDef !== null) {
          slotKeys.add(step.nodeKey);
          assert.equal(step.metaSlotName, rawMetaSlotName, `${step.nodeKey}: slot step keeps nodeMeta slotName parity`);
        } else {
          assert.equal(rawMetaSlotName, null, `${step.nodeKey}: preset slot-less node has no meta.slotName`);
          assert.equal(step.metaSlotName, null, `${step.nodeKey}: slot-less step metaSlotName is null`);
          slotLessKeys.push(step.nodeKey);
        }
      }
    }
    assert.equal(totalSteps, 211, 'preset scene has 211 logical nodes');
    assert.equal(slotKeys.size, 61, '61 slot-bearing nodes (38 text + 23 progress)');
    assert.equal(slotLessKeys.length, 150, '150 slot-less nodes');

    // Poison one real slot-less nodeMeta entry with a fake slotName. The
    // optimized plan build must neither read it nor leak it into the step,
    // while draw items/pool bytes stay identical.
    const nodeMeta = ctrl.tree.nodeMeta;
    const poisonKey = slotLessKeys[0];
    const hadPoisonKey = nodeMeta.has(poisonKey);
    const savedPoison = hadPoisonKey ? nodeMeta.get(poisonKey) : undefined;
    nodeMeta.set(poisonKey, savedPoison ? { ...savedPoison, slotName: 'poisonSlot' } : { slotName: 'poisonSlot' });

    ctrl._poolSyncPlanByComp = new WeakMap();
    ctrl._poolSyncSkeletonByNodes = new WeakMap();
    const origGet = nodeMeta.get;
    const seen = [];
    nodeMeta.get = function spyNodeMetaGet(key) {
      if (!slotKeys.has(key)) throw new Error(`M445 slot-less nodeKey was looked up: ${key}`);
      seen.push(key);
      return origGet.call(this, key);
    };
    const resyncApply = captureApply(drawPlan);
    try {
      const res = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
      assert.equal(res.drawItemCount, 333);
      assert.equal(seen.length, 61, 'cold plan build looks up nodeMeta only for the 61 slot-bearing nodes (was 211)');
      assert.equal(seen.length, slotKeys.size, 'every slot-bearing node is looked up exactly once');
      assert.equal(new Set(seen).size, 61, 'no duplicate nodeMeta lookups');
      for (const key of seen) assert.ok(slotKeys.has(key), `only slot-bearing nodeKey queried: ${key}`);
      for (const comp of drawPlan.components) {
        for (const step of ctrl._poolSyncPlanFor(comp).steps) {
          if (step.nodeKey === poisonKey) assert.equal(step.metaSlotName, null, 'poisoned slot-less nodeMeta is not consulted');
        }
      }
      assert.equal(resyncApply.calls.length, 1);
      assert.equal(resyncApply.calls[0].items.length, 333);
      for (const item of resyncApply.calls[0].items) {
        assert.deepEqual(Object.keys(item), DRAW_ITEM_KEYS);
        if (SLOT_KINDS.has(item.kindLabel)) assert.ok(Array.isArray(item.kernelBox));
        else assert.equal(item.kernelBox, null);
      }
      assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'pool bytes unchanged with slot-less nodeMeta skipped');
      assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'logical boxes unchanged with slot-less nodeMeta skipped');
    } finally {
      resyncApply.restore();
      delete nodeMeta.get;
      if (hadPoisonKey) nodeMeta.set(poisonKey, savedPoison);
      else nodeMeta.delete(poisonKey);
    }
  } finally {
    apply.restore();
    try { ctrl.dispose(); } catch {}
  }
});

test('M445: single-get text lookup matches the pre-M445 has+get oracle across edge values', async () => {
  const { ctrl, drawPlan } = await setup();
  const apply = captureApply(drawPlan);
  let hud;
  let timerStep;
  let timerBinding;
  let timerNodeId;
  let timerNode;
  let timerNodeKey;
  let originalTimer;
  let originalMetaSlotName;
  let originalStepBinding;
  try {
    ctrl.mount(fullInstances(), {});
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL);
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX);
    const baseItems = apply.calls[0].items;
    const baseCanonical = canonicalizeItems(baseItems);
    apply.restore();

    hud = drawPlan.components.find((c) => c.key === 'hud');
    assert.ok(hud, 'hud component present');
    timerBinding = hud.bindings.get('timer');
    timerNode = timerBinding.node;
    timerNodeId = timerNode.id;
    timerNodeKey = `hud::${timerNodeId}`;
    const plan = ctrl._poolSyncPlanFor(hud);
    timerStep = plan.steps.find((s) => s.nodeKey === timerNodeKey);
    assert.ok(timerStep, 'hud timerText plan step present');
    assert.equal(timerStep.slotDef && timerStep.slotDef.name, 'timer');
    assert.equal(timerStep.metaSlotName, 'timer');
    originalMetaSlotName = timerStep.metaSlotName;
    originalStepBinding = timerStep.binding;
    originalTimer = hud.textValues.get('timer');
    assert.equal(originalTimer, '2:00', 'fixture: timer initial text');
    assert.equal(hud.textValues.get('leftCrowns'), '0', 'fixture: leftCrowns text');
    const modelNode = ctrl.lastKernelResult.model.byKey.get(timerNodeKey);
    assert.equal(modelNode && modelNode.text, '2:00', 'fixture: model timer text');
    const maxChars = timerNode.maxChars || 1;
    assert.equal(maxChars, 4, 'fixture: timer maxChars');

    // Normal path: one textValues.get per hud text node and zero has() calls
    // while every stored value is a defined string.
    const textValues = hud.textValues;
    const origGet = textValues.get;
    const origHas = textValues.has;
    let getCalls = 0;
    let hasCalls = 0;
    let captured = null;
    const origApply = drawPlan.applyKernelDrawList;
    drawPlan.applyKernelDrawList = (items) => { captured = items; return {}; };
    textValues.get = function countedGet(key) { getCalls += 1; return origGet.call(this, key); };
    textValues.has = function countedHas(key) { hasCalls += 1; return origHas.call(this, key); };
    try {
      ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      drawPlan.applyKernelDrawList = origApply;
      delete textValues.get;
      delete textValues.has;
    }
    assert.equal(captured.length, 333);
    assert.equal(getCalls, 4, 'one textValues.get per hud text node (single-get path)');
    assert.equal(hasCalls, 0, 'no textValues.has scan when slot values are defined strings');
    assert.deepEqual(canonicalizeItems(captured), baseCanonical, 'normal single-get sync equals baseline draw items');

    function runStubbedSync() {
      let items = null;
      drawPlan.applyKernelDrawList = (list) => { items = list; return {}; };
      try {
        ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
      } finally {
        drawPlan.applyKernelDrawList = origApply;
      }
      assert.equal(items.length, 333, 'drawItem count stays 333');
      return items;
    }

    function runCase(c) {
      const savedMeta = timerStep.metaSlotName;
      const savedBinding = timerStep.binding;
      try {
        if (c.op === 'set') hud.textValues.set('timer', c.value);
        else if (c.op === 'delete') hud.textValues.delete('timer');
        if (Object.prototype.hasOwnProperty.call(c, 'metaSlotName')) timerStep.metaSlotName = c.metaSlotName;
        if (Object.prototype.hasOwnProperty.call(c, 'stepBinding')) timerStep.binding = c.stepBinding;
        const items = runStubbedSync();
        const expectedStr = referenceTextString(ctrl, hud, timerStep, hud.textValues);
        assert.equal(expectedStr, c.expectStr, `${c.label}: oracle string`);
        const expectedGlyphs = expectedGlyphSlots(expectedStr, maxChars);
        const canon = canonicalizeItems(items);
        assert.equal(canon.length, baseCanonical.length);
        let timerCount = 0;
        for (let i = 0; i < canon.length; i += 1) {
          const isTimer = canon[i].compKey === 'hud' && canon[i].nodeId === timerNodeId;
          if (!isTimer) {
            assert.deepEqual(canon[i], baseCanonical[i], `${c.label}: non-timer item ${i} unchanged`);
            continue;
          }
          assert.equal(canon[i].kindLabel, 'glyph', `${c.label}: timer item is glyph`);
          assert.equal(canon[i].quadIndex, timerCount, `${c.label}: quad order`);
          assert.equal(canon[i].glyphIndex, expectedGlyphs[timerCount].glyphIndex, `${c.label}: q${timerCount} glyphIndex`);
          assert.equal(canon[i].active, expectedGlyphs[timerCount].active, `${c.label}: q${timerCount} active`);
          const neutral = { ...canon[i], glyphIndex: baseCanonical[i].glyphIndex, active: baseCanonical[i].active };
          assert.deepEqual(neutral, baseCanonical[i], `${c.label}: q${timerCount} rect/opacity/kernelBox unchanged`);
          timerCount += 1;
        }
        assert.equal(timerCount, maxChars, `${c.label}: timer emits maxChars glyph items`);
      } finally {
        hud.textValues.set('timer', originalTimer);
        timerStep.metaSlotName = savedMeta;
        timerStep.binding = savedBinding;
      }
    }

    const cases = [
      { label: 'normal string', op: 'set', value: '1:23', expectStr: '1:23' },
      { label: 'empty string', op: 'set', value: '', expectStr: '' },
      { label: 'null value', op: 'set', value: null, expectStr: '' },
      { label: 'zero value', op: 'set', value: 0, expectStr: '' },
      { label: 'false value', op: 'set', value: false, expectStr: '' },
      { label: 'number value', op: 'set', value: 123, expectStr: '123' },
      { label: 'string value ignores alias metaSlotName', op: 'set', value: '1:23', metaSlotName: 'leftCrowns', expectStr: '1:23' },
      // Stored undefined: old has+get took the direct branch (has true) and
      // skipped the meta fallback -> model/node text '2:00', NOT leftCrowns '0'.
      { label: 'stored undefined skips meta fallback', op: 'set', value: undefined, metaSlotName: 'leftCrowns', expectStr: '2:00' },
      { label: 'stored undefined with null meta falls to model', op: 'set', value: undefined, metaSlotName: null, expectStr: '2:00' },
      // Missing key: old has false fell through to metaSlotName ('leftCrowns' -> '0').
      { label: 'missing key falls to alias metaSlotName', op: 'delete', metaSlotName: 'leftCrowns', expectStr: '0' },
      { label: 'missing key with null meta reads nodeMeta then model', op: 'delete', metaSlotName: null, expectStr: '2:00' },
      // binding null: old branch skipped direct lookup and used the meta fallback.
      { label: 'null step.binding uses meta fallback', op: 'set', value: '2:00', metaSlotName: 'leftCrowns', stepBinding: null, expectStr: '0' },
      { label: 'null step.binding stored undefined uses meta fallback', op: 'set', value: undefined, metaSlotName: 'leftCrowns', stepBinding: null, expectStr: '0' },
    ];
    for (const c of cases) runCase(c);
    // Tooth: the stored-undefined expectation differs from what a naive
    // "get undefined then meta fallback" rewrite would emit ('0' from leftCrowns).
    assert.notEqual(cases.find((c) => c.label === 'stored undefined skips meta fallback').expectStr, '0');
    assert.equal(cases.find((c) => c.label === 'missing key falls to alias metaSlotName').expectStr, '0');

    // Restore a real re-sync: baseline bytes and canonical draw items return.
    const restoredApply = captureApply(drawPlan);
    try {
      const res = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
      assert.equal(res.drawItemCount, 333);
      assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'pool bytes restored after text lookup cases');
      assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'logical boxes restored after text lookup cases');
      assert.deepEqual(canonicalizeItems(restoredApply.calls[0].items), baseCanonical, 'draw items restored after text lookup cases');
    } finally {
      restoredApply.restore();
    }
    assert.equal(timerBinding.geometry.maxChars, maxChars);
    assert.equal(hud.textValues.get('timer'), originalTimer);
    assert.equal(timerStep.metaSlotName, originalMetaSlotName);
    assert.equal(timerStep.binding, originalStepBinding);
  } finally {
    apply.restore();
    try { ctrl.dispose(); } catch {}
  }
});
