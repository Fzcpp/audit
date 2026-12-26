// M428: cold JS path optimizations P1-1 (A3) and P1-3 (A2).
// A3: applyKernelDrawList's text rebind no longer calls _writeTextBinding; the
// kernel draw items already write the glyph indexes into AUX0 (native slots
// page-encoded by snapKernelGlyphItem), and scratchGlyphs stays lazily allocated
// until the first real slot update. A2: snapKernelGlyphItem is split into
// native/legacy helpers and applyKernelDrawList only calls it for glyph items.
// These tests pin the baseline pool/box hashes at DPR1 and simulated native
// DPR2, the lazy scratch allocation on L1 updateSlot, L2 kernel text updates,
// and the split/pass-through contracts (pure Node, no browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  collectTextFontSizes,
  createFallbackGlyphMetrics,
  glyphSlotIndex,
  resolveNativeGlyphPlan,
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
  snapKernelGlyphItem,
} from '../../prototypes/mountir/draw-plan.mjs';
import { OwnRustKernelMountController } from '../../prototypes/mountir/own-kernel-session.mjs';
import { V_FLOATS, V_OFFSETS, V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const EXPECTED_DPR1_POOL = 'f2b575f57edf68661d51515dfdf2d85b5fc3d365831937a519f2f30260895046';
const EXPECTED_DPR1_BOX = '273d092ba50e0b566632a0d43582b6487226226346c5a27895d9a3b661f4fd88';
const EXPECTED_NATIVE_DPR2_POOL = '0b6e9e11006c1f31f3d273dc22260880183e301c34e3235abf6f9fc3a2538d98';
const EXPECTED_NATIVE_DPR2_BOX = 'f1ad53a63de1afb81585d383d613b51ced86a262f6c0bb7a6019790df459b51b';
const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;
const DRAW_ITEM_KEYS = ['compKey', 'nodeId', 'node', 'kindLabel', 'kind', 'quadIndex', 'glyphIndex', 'active', 'localRect', 'rect', 'opacity', 'baseOpacity', 'kernelBox'];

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

// Same direct-controller setup as the M420 survey (verify-variant.mjs) so the
// pinned pool/box hashes are the exact baseline constants recorded there.
async function setup({ nativeDpr = null } = {}) {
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

function spyTextWrites(drawPlan) {
  const calls = [];
  const orig = drawPlan._writeTextBinding.bind(drawPlan);
  drawPlan._writeTextBinding = (handle, comp, binding, text, recordDirty) => {
    calls.push({ key: comp.key, name: binding.name, text, recordDirty });
    return orig(handle, comp, binding, text, recordDirty);
  };
  return { calls, restore: () => { drawPlan._writeTextBinding = orig; } };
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

function assertAllTextBindingsLazy(drawPlan, expectedCount) {
  const list = textBindings(drawPlan);
  assert.equal(list.length, expectedCount, `expected ${expectedCount} non-prototype text bindings`);
  let glyphQuads = 0;
  for (const { comp, binding } of list) {
    const label = `${comp.key}:${binding.name}`;
    assert.ok(binding.geometry && binding.geometry.maxChars > 0, `${label}: geometry bound by kernel rebind`);
    assert.ok(Array.isArray(binding.quadPoolSlots) && binding.quadPoolSlots.length > 0, `${label}: quad slots bound`);
    assert.equal(binding.scratchGlyphs, null, `${label}: scratchGlyphs stays lazily allocated after kernel mount`);
    const text = comp.textValues.get(binding.name);
    assert.equal(typeof text, 'string', `${label}: textValues populated`);
    const quads = computeTextQuadsLocal(text, binding.geometry).quads;
    assert.equal(quads.length, binding.quadPoolSlots.length, `${label}: quad count`);
    for (let q = 0; q < quads.length; q += 1) {
      assert.equal(poolGlyphIndex(drawPlan, binding.quadPoolSlots[q]), quads[q].glyphIndex, `${label} q${q}: AUX0 glyph index written from kernel draw item`);
      glyphQuads += 1;
    }
  }
  return { textCount: list.length, glyphQuads };
}

test('M428 (A3): cold DPR1 kernel mount skips _writeTextBinding, keeps baseline hashes and draw items', async () => {
  const { ctrl, drawPlan } = await setup();
  const writes = spyTextWrites(drawPlan);
  const applyCalls = [];
  const origApply = drawPlan.applyKernelDrawList;
  drawPlan.applyKernelDrawList = function captureApply(items, options) {
    applyCalls.push(items);
    return origApply.call(this, items, options);
  };
  try {
    const mounted = ctrl.mount(fullInstances(), {});
    assert.equal(mounted.length, 29);
    assert.equal(drawPlan.pool.slotCount, 333);
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'DPR1 cold pool bytes equal M420 baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'DPR1 cold logical boxes equal M420 baseline');
    assert.equal(writes.calls.length, 0, 'A3: cold kernel rebind performs zero _writeTextBinding calls');
    assert.equal(applyCalls.length, 1, 'cold mount applies one kernel draw list');

    const captured = applyCalls[0];
    assert.equal(captured.length, 333);
    const kinds = new Set();
    for (const item of captured) {
      assert.deepEqual(Object.keys(item), DRAW_ITEM_KEYS, `uniform drawItem shape for ${item.kindLabel}`);
      kinds.add(item.kindLabel);
    }
    assert.deepEqual([...kinds].sort(), ['fill', 'glyph', 'gradient', 'rect', 'ring', 'track']);

    const counts = assertAllTextBindingsLazy(drawPlan, 38);
    assert.equal(counts.glyphQuads, 137, 'preset scene has 137 glyph quads');

    // Baseline M315 snap is still applied to glyph pool rects (timerText 24px
    // designStartY 15 snaps to startY 14); a skipped snap would leave 15 here.
    const timer = drawPlan.components.find((c) => c.key === 'hud').bindings.get('timer');
    const timerBase = timer.quadPoolSlots[0] * V_FLOATS;
    assert.equal(drawPlan.pool.slotF32[timerBase + 1], 14, 'glyph quad y0 carries snapped startY 14');
    assert.equal(timer.geometry.designStartY, 15);

    // Rotated / interleaved component order still lands byte-identical through
    // the pack loop's glyph-only snap gate.
    const firstKey = captured[0].compKey;
    const rotated = [...captured.filter((it) => it.compKey !== firstKey), ...captured.filter((it) => it.compKey === firstKey)];
    origApply.call(drawPlan, rotated, { fullUpload: true });
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'rotated apply keeps pool bytes');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'rotated apply keeps logical boxes');
    const buckets = new Map();
    for (const it of captured) {
      if (!buckets.has(it.compKey)) buckets.set(it.compKey, []);
      buckets.get(it.compKey).push(it);
    }
    const lists = [...buckets.values()];
    const interleaved = [];
    for (let round = 0; ; round += 1) {
      let added = false;
      for (const list of lists) {
        if (round < list.length) { interleaved.push(list[round]); added = true; }
      }
      if (!added) break;
    }
    origApply.call(drawPlan, interleaved, { fullUpload: true });
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'interleaved apply keeps pool bytes');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'interleaved apply keeps logical boxes');

    // Direct full re-sync (kernel reapply) also performs no _writeTextBinding
    // and keeps every text binding lazy and the output byte-identical.
    drawPlan.applyKernelDrawList = origApply;
    const resync = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    assert.equal(resync.drawItemCount, 333);
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'direct re-sync keeps pool bytes');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'direct re-sync keeps logical boxes');
    assert.equal(writes.calls.length, 0, 'A3: no _writeTextBinding even across repeated kernel rebinds');
    for (const { binding } of textBindings(drawPlan)) {
      assert.equal(binding.scratchGlyphs, null, `${binding.name}: scratch still lazy after re-sync`);
    }
  } finally {
    drawPlan.applyKernelDrawList = origApply;
    writes.restore();
    try { ctrl.dispose(); } catch {}
  }
});

test('M428 (A3): L1 updateSlot allocates lazy scratch on first _writeTextBinding; L2 kernel text update keeps AUX0 exact', async () => {
  const { ctrl, drawPlan } = await setup();
  const writes = spyTextWrites(drawPlan);
  try {
    ctrl.mount(fullInstances(), {});
    assert.equal(writes.calls.length, 0, 'cold mount left scratch untouched');
    const hud = drawPlan.components.find((c) => c.key === 'hud');
    const timer = hud.bindings.get('timer');
    assert.equal(timer.type, 'text');
    assert.equal(timer.geometry.maxChars, 4);
    assert.equal(timer.quadPoolSlots.length, 4);
    assert.equal(timer.scratchGlyphs, null, 'timer scratch null after cold mount (A3 skipped eager write)');
    const beforeAux = timer.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s));
    assert.deepEqual(beforeAux, expectedGlyphValues(timer.geometry, hud.textValues.get('timer')));

    const l1 = ctrl.updateSlot('hud', 'timer', '1:23');
    assert.equal(l1.tier, 1);
    assert.equal(l1.kernelCalled, false);
    assert.equal(l1.kernelRoute, 'L1-local-only');
    assert.equal(l1.changed, true);
    assert.equal(writes.calls.length, 1, 'L1 update performs exactly one _writeTextBinding');
    assert.equal(writes.calls[0].key, 'hud');
    assert.equal(writes.calls[0].name, 'timer');
    assert.equal(writes.calls[0].recordDirty, true);
    assert.ok(timer.scratchGlyphs instanceof Float32Array, 'first real write lazily allocates scratchGlyphs');
    assert.equal(timer.scratchGlyphs.length, timer.geometry.maxChars, 'lazy scratch sized to geometry maxChars');
    const expectedAfter = expectedGlyphValues(timer.geometry, '1:23');
    assert.deepEqual(Array.from(timer.scratchGlyphs), expectedAfter, 'lazy scratch holds the new glyph values');
    assert.deepEqual(timer.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)), expectedAfter, 'pool AUX0 updated by lazy write');
    assert.notDeepEqual(expectedAfter, beforeAux, 'new text changes AUX0 (tooth: lazy write is load-bearing)');
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after L1 update');

    // L2 path: width auto forces kernel updateDelta; poolSync rebuilds the text
    // glyph items from textValues and the rebind (no _writeTextBinding) must
    // still leave pool AUX0 matching the new text and its recomputed geometry.
    const patch = ctrl.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
    assert.equal(patch && patch.kernelCalled, true, 'layout patch goes through the kernel');
    const l2 = ctrl.updateSlot('hud', 'timer', '4:56');
    assert.equal(l2.tier, 2);
    assert.equal(l2.kernelCalled, true);
    assert.equal(l2.kernelRoute, 'L2-kernel-updateDelta');
    const expectedL2 = computeTextQuadsLocal('4:56', timer.geometry).quads.map((q) => q.glyphIndex);
    assert.deepEqual(timer.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)), expectedL2, 'L2 text update writes exact AUX0 without rebind write');
    assert.equal(writes.calls.length, 1, 'A3: L2 kernel rebind does not call _writeTextBinding either');
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after L2 update');
  } finally {
    writes.restore();
    try { ctrl.dispose(); } catch {}
  }
});

test('M428 (A3): simulated native DPR2 cold mount keeps baseline hashes, page-addressed AUX0 and lazy scratch', async () => {
  const { ctrl, drawPlan, glyphMetrics } = await setup({ nativeDpr: 2 });
  const writes = spyTextWrites(drawPlan);
  try {
    const mounted = ctrl.mount(fullInstances(), {});
    assert.equal(mounted.length, 29);
    assert.equal(drawPlan.pool.slotCount, 333);
    assert.equal(poolHash(drawPlan), EXPECTED_NATIVE_DPR2_POOL, 'native DPR2 pool bytes equal M420 baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_NATIVE_DPR2_BOX, 'native DPR2 logical boxes equal M420 baseline');
    assert.equal(writes.calls.length, 0, 'A3: zero _writeTextBinding calls on native DPR2 mount');
    assert.equal(glyphMetrics.nativePlan && glyphMetrics.nativePlan.ok, true);
    assert.equal(glyphMetrics.nativePlan.maxPageIndex, 4);

    let nativeBindings = 0;
    for (const { binding } of textBindings(drawPlan)) {
      if (binding.geometry.native) nativeBindings += 1;
    }
    assert.equal(nativeBindings, 38, 'all 38 preset text bindings use native pages at DPR2');

    const counts = assertAllTextBindingsLazy(drawPlan, 38);
    assert.equal(counts.glyphQuads, 137);

    const hud = drawPlan.components.find((c) => c.key === 'hud');
    const hand0 = drawPlan.components.find((c) => c.key === 'hand-0');
    const crown = hud.bindings.get('leftCrowns');
    const level = hand0.bindings.get('level');
    const timer = hud.bindings.get('timer');
    assert.equal(crown.geometry.atlasSlotBase, 384, '22px native page 4');
    assert.equal(level.geometry.atlasSlotBase, 96, '16px native page 1');
    assert.equal(timer.geometry.atlasSlotBase, 0, '24px reuses 48px base page');
    assert.equal(poolGlyphIndex(drawPlan, crown.quadPoolSlots[0]), 384 + glyphSlotIndex('0'.charCodeAt(0)));
    assert.equal(poolGlyphIndex(drawPlan, level.quadPoolSlots[0]), 96 + glyphSlotIndex('1'.charCodeAt(0)));

    // L1 update on a native binding lazily allocates scratch and keeps the page
    // offset in AUX0 (glyph index = page slotBase 96 + code-point slot of '7').
    const l1 = ctrl.updateSlot('hand-0', 'level', '7');
    assert.equal(l1.tier, 1);
    assert.equal(l1.kernelCalled, false);
    assert.equal(l1.kernelRoute, 'L1-local-only');
    assert.ok(level.scratchGlyphs instanceof Float32Array, 'native binding scratch lazily allocated on first update');
    assert.equal(level.scratchGlyphs.length, level.geometry.maxChars);
    const expected = expectedGlyphValues(level.geometry, '7');
    assert.equal(expected[0], 96 + glyphSlotIndex('7'.charCodeAt(0)));
    assert.deepEqual(Array.from(level.scratchGlyphs), expected);
    assert.deepEqual(level.quadPoolSlots.map((s) => poolGlyphIndex(drawPlan, s)), expected);
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after native L1 update');
  } finally {
    writes.restore();
    try { ctrl.dispose(); } catch {}
  }
});

function presetTextNodes() {
  const bundle = createFullSceneBundle();
  const out = [];
  const templates = Array.isArray(bundle.templates) ? bundle.templates : Object.values(bundle.templates || {});
  for (const tpl of templates) {
    for (const node of tpl.nodes || []) {
      if (node.kind === 'text' && !node.prototypeTextBlock) out.push({ template: tpl.name, node });
    }
  }
  return out;
}

test('M428 (P1-3): snapKernelGlyphItem split keeps legacy/native outputs and passes non-glyph items through', () => {
  const gm = createFallbackGlyphMetrics();
  const nodes = presetTextNodes();
  const timerNode = nodes.find((n) => n.node.id === 'timerText').node;
  const legacyGeo = computeTextSlotGeometry(timerNode, gm);
  assert.equal(legacyGeo.designStartY, 15);
  assert.equal(legacyGeo.startY, 14);
  const unsnappedRect = [legacyGeo.baseX, legacyGeo.designStartY, legacyGeo.baseX + legacyGeo.quadW, legacyGeo.designStartY + legacyGeo.designQuadH];
  const baseSlot = glyphSlotIndex('2'.charCodeAt(0));
  const input = { kindLabel: 'glyph', node: timerNode, localRect: unsnappedRect.slice(), rect: unsnappedRect.slice(), glyphIndex: baseSlot, active: true };
  const snapped = snapKernelGlyphItem(input, gm);
  assert.notEqual(snapped, input, 'legacy glyph item is rewritten');
  assert.deepEqual(input.localRect, unsnappedRect, 'input item is not mutated');
  assert.equal(snapped.localRect[1], legacyGeo.startY, 'legacy branch snaps designStartY 15 to startY 14');
  assert.notEqual(snapped.localRect[1], unsnappedRect[1], 'tooth: snapped y differs from unsnapped input');
  assert.equal(snapped.localRect[3], Math.fround(legacyGeo.startY + legacyGeo.quadH));
  assert.equal(snapped.glyphIndex, baseSlot, 'legacy branch keeps the code-point glyph index');

  const bundle = createFullSceneBundle();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: 2 });
  assert.equal(plan.ok, true);
  const nativeGm = { ...createFallbackGlyphMetrics(), nativePlan: plan };
  const levelNode = nodes.find((n) => n.node.id === 'levelText' && n.node.fontSize === 16).node;
  const levelLegacy = computeTextSlotGeometry(levelNode, gm);
  const levelNative = computeTextSlotGeometry(levelNode, nativeGm);
  assert.equal(levelNative.native, true);
  assert.equal(levelNative.atlasSlotBase, 96);
  const levelRect = [levelLegacy.baseX, levelLegacy.designStartY, levelLegacy.baseX + levelLegacy.quadW, levelLegacy.designStartY + levelLegacy.designQuadH];
  const levelSlot = glyphSlotIndex('1'.charCodeAt(0));
  const nativeInput = { kindLabel: 'glyph', node: levelNode, localRect: levelRect.slice(), rect: levelRect.slice(), glyphIndex: levelSlot, active: true };
  const nativeSnapped = snapKernelGlyphItem(nativeInput, nativeGm);
  assert.equal(nativeSnapped.glyphIndex, 96 + levelSlot, 'native branch page-encodes glyphIndex');
  const nativeQuad = computeTextQuadsLocal('1', levelNative).quads[0];
  assert.equal(nativeSnapped.localRect[0], nativeQuad.rect[0]);
  assert.equal(nativeSnapped.localRect[1], nativeQuad.rect[1]);
  assert.equal(nativeSnapped.localRect[2], Math.fround(nativeQuad.rect[2]));
  assert.equal(nativeSnapped.localRect[3], Math.fround(nativeQuad.rect[3]));
  assert.equal(snapKernelGlyphItem(nativeSnapped, nativeGm), nativeSnapped, 'native snap is idempotent (no double page offset)');
  const inactiveNative = { ...nativeInput, glyphIndex: -1, active: false };
  assert.equal(snapKernelGlyphItem(inactiveNative, nativeGm).glyphIndex, -1, 'inactive native glyph stays -1');
  assert.equal(snapKernelGlyphItem(nativeInput, gm).glyphIndex, levelSlot, 'legacy metrics keep the unprefixed slot');

  // Non-glyph items and invalid glyph inputs pass through by identity.
  const pass = { kindLabel: 'fill', node: timerNode, localRect: unsnappedRect.slice(), rect: unsnappedRect.slice() };
  assert.equal(snapKernelGlyphItem(pass, gm), pass, 'non-glyph item passes through (legacy metrics)');
  assert.equal(snapKernelGlyphItem(pass, nativeGm), pass, 'non-glyph item passes through (native metrics)');
  const nanRect = { kindLabel: 'glyph', node: timerNode, localRect: [0, Number.NaN, 10, 10], rect: [] };
  assert.equal(snapKernelGlyphItem(nanRect, gm), nanRect, 'non-finite rect guard returns input');
  const shortRect = { kindLabel: 'glyph', node: timerNode, localRect: [0, 0, 10], rect: [] };
  assert.equal(snapKernelGlyphItem(shortRect, gm), shortRect, 'length guard returns input');
  assert.equal(snapKernelGlyphItem(input, null), input, 'missing metrics guard returns input');
  assert.equal(snapKernelGlyphItem(null, gm), null, 'null item guard returns null');

  // Full preset sweep against computeTextSlotGeometry/computeTextQuadsLocal
  // pins both split helpers byte-identical to the pre-M428 snap.
  let checked = 0;
  for (const { node } of nodes) {
    const legacy = computeTextSlotGeometry(node, gm);
    const text = '0'.repeat(legacy.maxChars);
    const code = glyphSlotIndex('0'.charCodeAt(0));
    for (const metrics of [gm, nativeGm]) {
      const geo = computeTextSlotGeometry(node, metrics);
      const quads = computeTextQuadsLocal(text, geo).quads;
      for (let q = 0; q < legacy.maxChars; q += 1) {
        const legacyRect = [legacy.baseX + q * legacy.stepX, legacy.designStartY, legacy.baseX + q * legacy.stepX + legacy.quadW, legacy.designStartY + legacy.designQuadH];
        const item = { kindLabel: 'glyph', node, localRect: legacyRect.slice(), rect: legacyRect.slice(), glyphIndex: code, active: true };
        const out = snapKernelGlyphItem(item, metrics);
        const label = `${node.id} q${q} ${metrics === gm ? 'legacy' : 'native'}`;
        assert.equal(out.localRect[0], quads[q].rect[0], `${label} x0`);
        assert.equal(out.localRect[1], quads[q].rect[1], `${label} y0`);
        assert.equal(out.localRect[2], Math.fround(quads[q].rect[2]), `${label} x1`);
        assert.equal(out.localRect[3], Math.fround(quads[q].rect[3]), `${label} y1`);
        assert.equal(out.glyphIndex, quads[q].glyphIndex, `${label} glyphIndex`);
        // Only the native branch carries the M318-R1 idempotency contract; the
        // legacy M315 snap expects fresh design-quads (feed it the legacy quad).
        if (metrics === nativeGm) assert.equal(snapKernelGlyphItem(out, metrics), out, `${label} idempotent`);
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 50, `swept ${checked} snap cases`);
});

test('M428 (P1-3): applyKernelDrawList snaps glyph items only and passes non-glyph items through unsnapped', () => {
  const bundle = normalizeBundle(createFullSceneBundle());
  const runtime = createRuntime({ advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex] });
  const glyphMetrics = createFallbackGlyphMetrics();
  const makePlan = () => {
    const plan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 16384 });
    plan.mount(buildHudInstances({ handCount: 5 }), { deferPoolPacking: true });
    return plan;
  };

  const hudNodes = (plan) => plan.components.find((c) => c.key === 'hud').compiled.nodes;
  const timerNodeOf = (plan) => hudNodes(plan).find((n) => n.id === 'timerText');
  const legacy = computeTextSlotGeometry(timerNodeOf(makePlan()), glyphMetrics);
  const legacyRect = [legacy.baseX, legacy.designStartY, legacy.baseX + legacy.quadW, legacy.designStartY + legacy.designQuadH];

  // Non-glyph item carrying a glyph-like node/rect: kindLabel alone gates the
  // snap, so the pool rect keeps the unsnapped design y (15), not snapped 14.
  const nonGlyphPlan = makePlan();
  const fillNode = { radii: 0, color: [1, 0, 0, 1], fontSize: 24 };
  nonGlyphPlan.applyKernelDrawList([{
    compKey: 'hud', nodeId: 'timerText', node: fillNode, kindLabel: 'rect', kind: 'rect',
    localRect: legacyRect.slice(), rect: legacyRect.slice(), opacity: 1, baseOpacity: 1,
  }], { fullUpload: true });
  const nonGlyphBase = nonGlyphPlan.components.find((c) => c.key === 'hud').poolSlots[0] * V_FLOATS;
  assert.equal(nonGlyphPlan.pool.slotF32[nonGlyphBase], legacyRect[0]);
  assert.equal(nonGlyphPlan.pool.slotF32[nonGlyphBase + 1], legacyRect[1], 'non-glyph item is not glyph-snapped (y stays 15)');
  assert.equal(legacyRect[1], 15);
  assert.equal(legacyRect[1] !== legacy.startY, true);

  // Glyph item with the same node/rect: snapped to startY 14 in the pool.
  const glyphPlan = makePlan();
  const realTimerNode = timerNodeOf(glyphPlan);
  glyphPlan.applyKernelDrawList([{
    compKey: 'hud', nodeId: 'timerText', node: realTimerNode, kindLabel: 'glyph', kind: 'glyph',
    quadIndex: 0, glyphIndex: glyphSlotIndex('2'.charCodeAt(0)), active: true,
    localRect: legacyRect.slice(), rect: legacyRect.slice(), opacity: 1, baseOpacity: 1,
  }], { fullUpload: true });
  const glyphBase = glyphPlan.components.find((c) => c.key === 'hud').poolSlots[0] * V_FLOATS;
  assert.equal(glyphPlan.pool.slotF32[glyphBase + 1], legacy.startY, 'glyph item is snapped to startY 14');
  assert.equal(glyphPlan.pool.slotF32[glyphBase + 1], 14);
  assert.notEqual(glyphPlan.pool.slotF32[glyphBase + 1], legacyRect[1], 'tooth: glyph snap changes y vs non-glyph pass-through');
});
