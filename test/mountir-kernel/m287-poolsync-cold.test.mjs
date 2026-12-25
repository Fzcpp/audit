// M287: poolSync (_syncPoolFromKernel) cold-path optimization must keep pool bytes,
// logical boxes, drawItems, counters and runtime dirty ranges identical to the
// pre-optimization path. Pins: (1) the direct rect fast write equals writeField
// (values, raw+merged dirty ranges, field counts, unchanged-value no-op, NaN/overflow
// fallback to the throwing writeField), (2) the inline glyph-geometry scalars equal
// computeTextSlotGeometry, (3) every drawItem shares one field set/order, (4) cold +
// warm mounts and repeated direct syncs keep the pool hash and kernel-clean report.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { computeTextSlotGeometry, computeGlyphQuadSnap } from '../../prototypes/mountir/draw-plan.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

async function makePage() {
  const page = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: syntheticProvider() });
  await page.ready;
  return page;
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function poolHash(plan) {
  const used = plan.pool.slotCount * 52 * 4;
  return crypto.createHash('sha256').update(Buffer.from(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used)).digest('hex');
}

function boxHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan.getLogicalBoxes())).digest('hex');
}

test('M287: direct rect fast write is identical to writeField (values, dirty ranges, fallback)', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const store = ctrl.drawPlan.runtime.store;
    assert.ok(ctrl.drawPlan.components.length > 0);
    for (const comp of ctrl.drawPlan.components) {
      const record = store._requireRecord(comp.handle);
      const planObj = ctrl._poolSyncPlanFor(comp);
      assert.ok(Array.isArray(planObj.rectIdx), `${comp.key}: conventional rect fields resolved`);
      const [i0, i1, i2, i3] = planObj.rectIdx;
      // Fast arm.
      store.clearDirty(comp.handle);
      record.views.f32.fill(0);
      store.clearDirty(comp.handle);
      assert.equal(ctrl._writeCompRectFast(planObj, comp, 10.5, 20.25, 110.5, 70.25), true, `${comp.key}: fast write taken`);
      const fastValues = [record.views.f32[i0], record.views.f32[i1], record.views.f32[i2], record.views.f32[i3]];
      const fastSnap = record.dirty.snapshot();
      const fastRaw = record.dirty.fieldRanges.map((r) => r.slice());
      assert.deepEqual(fastValues, [10.5, 20.25, 110.5, 70.25], `${comp.key}: fast values`);
      // writeField arm (reference semantics).
      store.clearDirty(comp.handle);
      record.views.f32.fill(0);
      store.clearDirty(comp.handle);
      store.writeField(comp.handle, 'rect.x0', 10.5);
      store.writeField(comp.handle, 'rect.y0', 20.25);
      store.writeField(comp.handle, 'rect.x1', 110.5);
      store.writeField(comp.handle, 'rect.y1', 70.25);
      const wfSnap = record.dirty.snapshot();
      assert.deepEqual(fastSnap.dirtyRanges, wfSnap.dirtyRanges, `${comp.key}: merged dirty ranges equal`);
      assert.deepEqual(fastRaw, record.dirty.fieldRanges.map((r) => r.slice()), `${comp.key}: raw dirty ranges equal`);
      assert.equal(fastSnap.counts.field, wfSnap.counts.field, `${comp.key}: field dirty count equal`);
      assert.equal(fastSnap.flags, wfSnap.flags, `${comp.key}: dirty flags equal`);
      // The four fields are contiguous in every preset template: raw ranges
      // [b, b+4)..(b+12, b+16) merge into one [b, b+16). Pin the actual ranges.
      const base = record.template.regions.f32.base;
      assert.deepEqual(fastRaw, [
        [base + i0 * 4, base + i0 * 4 + 4],
        [base + i1 * 4, base + i1 * 4 + 4],
        [base + i2 * 4, base + i2 * 4 + 4],
        [base + i3 * 4, base + i3 * 4 + 4],
      ], `${comp.key}: raw ranges are the four field blocks`);
      // Unchanged values: fast write records no new dirty ranges (Object.is guard).
      const rawLen = record.dirty.fieldRanges.length;
      assert.equal(ctrl._writeCompRectFast(planObj, comp, 10.5, 20.25, 110.5, 70.25), true);
      assert.equal(record.dirty.fieldRanges.length, rawLen, `${comp.key}: unchanged fast write adds no dirty`);
      // Partial change: only the changed field gets a range.
      const rawLen2 = record.dirty.fieldRanges.length;
      ctrl._writeCompRectFast(planObj, comp, 10.5, 21.25, 110.5, 70.25);
      assert.equal(record.dirty.fieldRanges.length, rawLen2 + 1, `${comp.key}: single changed field adds one range`);
      assert.deepEqual(record.dirty.fieldRanges[record.dirty.fieldRanges.length - 1], [base + i1 * 4, base + i1 * 4 + 4]);
      // Non-finite / overflow values fall back to writeField, which throws and
      // leaves the stored value untouched.
      assert.equal(ctrl._writeCompRectFast(planObj, comp, Number.NaN, 0, 1, 1), false, `${comp.key}: NaN falls back`);
      assert.throws(() => store.writeField(comp.handle, 'rect.x0', Number.NaN));
      assert.equal(record.views.f32[i0], 10.5, `${comp.key}: NaN fallback leaves value`);
      assert.equal(ctrl._writeCompRectFast(planObj, comp, 1e40, 0, 1, 1), false, `${comp.key}: f32 overflow falls back`);
      assert.throws(() => store.writeField(comp.handle, 'rect.x0', 1e40));
      assert.equal(record.views.f32[i0], 10.5, `${comp.key}: overflow fallback leaves value`);
    }
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M287: inline glyph geometry scalars equal computeTextSlotGeometry', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const gm = ctrl.glyphMetrics;
    let checked = 0;
    for (const comp of ctrl.drawPlan.components) {
      for (const n of comp.compiled.nodes) {
        if (n.kind !== 'text' || n.prototypeTextBlock) continue;
        for (const box of [[0, 0, 100, 20], [3, 7, 57, 19], [-10.5, 2.25, 88.75, 21.5], [1, 1, 1, 1], [5, 5, 0, 0]]) {
          const geo = computeTextSlotGeometry(n, gm, box);
          // The exact inline arithmetic used by _syncPoolFromKernel.
          const maxChars = n.maxChars || 1;
          const scale = n.fontSize / gm.fontSize;
          const quadW = Math.round(gm.cellW * scale);
          const quadH = Math.round(gm.cellH * scale);
          const requestedStepX = Math.round(n.charAdvance !== undefined ? n.charAdvance : (n.advanceEm || 0.6) * n.fontSize);
          const stepX = Math.max(requestedStepX, quadW);
          let baseX;
          if (n.align === 'right') baseX = box[0] + box[2] - (stepX * (maxChars - 1) + quadW);
          else if (n.align === 'center') baseX = box[0] + (box[2] - (stepX * (maxChars - 1) + quadW)) / 2;
          else baseX = box[0];
          baseX = Math.round(baseX);
          const startY = Math.round(box[1] + (box[3] - quadH) / 2);
          // M315: computeTextSlotGeometry snaps the rendered glyph baseline to the
          // integer CSS px grid Chrome DOM text uses; the legacy inline startY/quadH
          // stay the design center start and design quad height, and the shared
          // helper derives the snapped quad (own-rust repositions glyph items through
          // snapKernelGlyphItem in applyKernelDrawList).
          const snapped = computeGlyphQuadSnap({ designStartY: startY, fontSize: n.fontSize, designQuadH: quadH, glyphMetrics: gm });
          const label = `${comp.key}::${n.id} box=${box}`;
          assert.equal(geo.maxChars, maxChars, label);
          assert.equal(geo.quadW, quadW, label);
          assert.equal(geo.stepX, stepX, label);
          assert.equal(geo.baseX, baseX, label);
          assert.equal(geo.designStartY, startY, label);
          assert.equal(geo.designQuadH, quadH, label);
          assert.equal(geo.startY, snapped.startY, label);
          assert.equal(geo.baselineY, snapped.baselineY, label);
          assert.ok(Number.isInteger(geo.startY) && Number.isInteger(geo.baselineY), label);
          assert.equal(geo.quadH, snapped.quadH, label);
          assert.ok(Math.abs(geo.startY + ((53 - 0.5) / 71) * geo.quadH - geo.baselineY) < 1e-9, label);
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 100, `geometry sweep covered ${checked} cases`);
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M287: every drawItem has the same field set/order; cold/warm/direct syncs keep pool+boxes identical', async () => {
  const page = await makePage();
  try {
    const bundle = createFullSceneBundle();
    const instances = fullSceneInstances();
    page.mountIR(bundle, instances);
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const coldHash = poolHash(plan);
    const coldBoxHash = boxHash(plan);
    assert.equal(plan.pool.slotCount, 333);
    assert.equal(ctrl.lastMountSegments.poolStatDrawItemCount, 333);
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'cold mount is kernel-clean');

    // Capture the drawItems of a direct re-sync (same kernel result).
    const captured = [];
    const origApply = plan.applyKernelDrawList.bind(plan);
    plan.applyKernelDrawList = (items, opts) => { captured.push(items); return origApply(items, opts); };
    try {
      const res = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
      assert.equal(res.drawItemCount, 333);
      assert.equal(poolHash(plan), coldHash, 'direct re-sync keeps pool bytes');
      assert.equal(boxHash(plan), coldBoxHash, 'direct re-sync keeps logical boxes');
    } finally {
      plan.applyKernelDrawList = origApply;
    }
    assert.equal(captured.length, 1);
    const items = captured[0];
    assert.equal(items.length, 333);
    const EXPECTED_KEYS = ['compKey', 'nodeId', 'node', 'kindLabel', 'kind', 'quadIndex', 'glyphIndex', 'active', 'localRect', 'rect', 'opacity', 'baseOpacity', 'kernelBox'];
    const keySets = new Set();
    const kinds = new Set();
    for (const item of items) {
      const keys = Object.keys(item);
      assert.deepEqual(keys, EXPECTED_KEYS, `uniform drawItem shape for ${item.kindLabel} (${item.compKey}::${item.nodeId})`);
      keySets.add(keys.join(','));
      kinds.add(item.kindLabel);
      assert.ok(Array.isArray(item.localRect) && item.localRect.length === 4, 'localRect is a 4-array');
    }
    assert.equal(keySets.size, 1, 'exactly one drawItem hidden class');
    for (const expected of ['rect', 'ring', 'gradient', 'track', 'fill', 'glyph']) {
      assert.ok(kinds.has(expected), `kind ${expected} present in captured items`);
    }

    // Warm mounts keep bytes/boxes and stay kernel-clean.
    for (let i = 0; i < 2; i += 1) {
      page.mountIR(bundle, instances);
      assert.equal(poolHash(plan), coldHash, `warm mount ${i} pool bytes identical`);
      assert.equal(boxHash(plan), coldBoxHash, `warm mount ${i} boxes identical`);
      assert.equal(ctrl.lastMountSegments.poolStatDrawItemCount, 333);
      assert.equal(ctrl.computeKernelBoxReport().ok, true, `warm mount ${i} kernel-clean`);
    }

    // L1 then L2 updates still route and sync correctly through the fast path.
    const l1 = page.updateSlot('hud', 'timer', '1:23');
    assert.equal(l1.tier, 1);
    assert.equal(l1.kernelCalled, false);
    ctrl.bridge.snapshotCounters();
    page.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after width:auto patch');
    const l2 = page.updateSlot('hud', 'timer', '4:56');
    assert.equal(l2.tier, 2);
    assert.equal(l2.kernelRoute, 'L2-kernel-updateDelta');
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after L2 update');
    page.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: '120px', whiteSpace: 'nowrap' } }] });
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after restoring fixed width');
    const l1b = page.updateSlot('hud', 'timer', '7:30');
    assert.equal(l1b.tier, 1, 'L1 restored');
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M287: poolSync plan cache revalidates after structural add (new components sync, old keep hash)', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const beforeHash = poolHash(plan);
    assert.ok(ctrl._poolSyncPlanByComp instanceof WeakMap, 'plan cache is a WeakMap keyed by component');
    const planCountBefore = plan.components.length;
    const res = page.applyLayoutPatch({
      addComponents: [{ template: 'cardTile', key: 'extra-0', x: 24, y: 300, slots: { level: '7', progress: 0.5 } }],
    });
    assert.equal(res.ok, true);
    assert.equal(plan.components.length, planCountBefore + 1, 'component added');
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after addComponents');
    // The added component got a fresh plan and a direct re-sync is stable.
    const added = plan.components.find((c) => c.key === 'extra-0');
    assert.ok(added);
    assert.equal(ctrl._poolSyncPlanFor(added).steps.length, added.compiled.nodes.length);
    const h1 = poolHash(plan);
    ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    assert.equal(poolHash(plan), h1, 're-sync after add is stable');
    assert.notEqual(h1, beforeHash, 'pool grew with the added component');
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});
