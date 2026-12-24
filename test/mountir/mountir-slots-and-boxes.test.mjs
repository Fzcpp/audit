import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { computeExpectedVecBoxes, compareLogicalBoxes } from '../../prototypes/mountir/expected-boxes.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances, createBattleHudTemplate } from '../../prototypes/mountir/presets.mjs';

function mountFullScene() {
  const glyphMetrics = createFallbackGlyphMetrics();
  const bundle = normalizeBundle(createFullSceneBundle());
  const runtime = createRuntime({ advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex] });
  const plan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 8192 });
  const shell = buildDeckShellInstances();
  const cards = buildDeckCardInstances({ count: 22, selectedIndex: 2 }).map((c, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    return { ...c, x: 22 + col * 122, y: 92 + 8 + row * 136 };
  });
  const hud = buildHudInstances({ handCount: 5 });
  plan.mount([...shell, ...cards, ...hud]);
  return { plan, runtime, glyphMetrics };
}

function buildIndependentInputsFromMount(plan, instanceItems) {
  const out = {};
  for (const item of instanceItems) {
    const key = item.key;
    const comp = plan.handlesByKey.get(key);
    const logicalValues = {};
    for (const sd of comp.compiled.slots) {
      if (item.slots && Object.prototype.hasOwnProperty.call(item.slots, sd.name)) logicalValues[sd.name] = item.slots[sd.name];
      else if (sd.initialValue !== undefined) logicalValues[sd.name] = sd.initialValue;
    }
    out[key] = {
      placement: { key, x: item.x || 0, y: item.y || 0, offsetX: item.offsetX || 0, offsetY: item.offsetY || 0 },
      logicalValues,
    };
  }
  return out;
}

function checkOracleIndependent(plan, glyphMetrics, independentInputs) {
  const actual = plan.getLogicalBoxes();
  const expected = [];
  for (const comp of plan.components) {
    const entry = independentInputs[comp.key];
    expected.push(...computeExpectedVecBoxes(comp.compiled, entry.placement, entry.logicalValues, glyphMetrics));
  }
  return compareLogicalBoxes(actual, expected, 0.01);
}

test('state slot compiled statePatch updates only declared target fields and projects to VecInstance color/opacity', () => {
  const spec = {
    bundleId: 'state-patch',
    templates: [{
      name: 'badge',
      templateId: 'test.badge.state',
      nodes: [
        { id: 'bg', kind: 'rect', box: [0, 0, 40, 40], color: [0.1, 0.2, 0.3, 1], opacity: 0.5 },
        {
          id: 'trigger',
          kind: 'rect',
          box: [0, 0, 5, 5],
          slot: {
            name: 'cardState',
            type: 'state',
            initial: 0,
            targets: [
              { node: 'bg', kind: 'color', states: [[0.1, 0.2, 0.3, 1], [0.9, 0.3, 0.2, 1], [0.2, 0.8, 0.4, 1]] },
              { node: 'bg', kind: 'opacity', states: [0.5, 1, 0.75] },
            ],
          },
        },
      ],
    }],
  };
  const gm = createFallbackGlyphMetrics();
  const bundle = normalizeBundle(spec);
  const runtime = createRuntime();
  const plan = new MountDrawPlan({ bundle, runtime, glyphMetrics: gm });
  plan.mount([{ template: 'badge', key: 'b0', x: 10, y: 12 }]);
  const tpl = bundle.templates.badge.runtimeTemplate;
  assert.ok(tpl.slotMap.get('cardState').statePatch, 'statePatch compiled by src/runtime/templates.mjs');

  const initBoxes = plan.getLogicalBoxes('b0');
  assert.equal(initBoxes.length, 2);
  plan.flushUploads();

  const r = plan.updateSlot('b0', 'cardState', 1);
  assert.equal(r.tier, 1);
  assert.equal(r.changed, true);
  const ranges = plan.flushUploads();
  // COLOR (16B) and opacity (4B) live in non-adjacent vec4 blocks (gap 12B), so two small uploads or merged.
  const totalUploadedBytes = ranges.reduce((a, x) => a + x.byteLength, 0);
  assert.ok(totalUploadedBytes <= 32, `small state patch upload (${totalUploadedBytes} B)`);

  const bgAfter = plan.getLogicalBoxes('b0')[0];
  const base = bgAfter.poolSlot * 52;
  assert.ok(Math.abs(plan.pool.slotF32[base + 12] - 0.9) < 1e-6);
  assert.ok(Math.abs(plan.pool.slotF32[base + 13] - 0.3) < 1e-6);
  assert.ok(Math.abs(plan.pool.slotF32[base + 10] - 1) < 1e-6); // MAT_T_OPACITY_PRIM.z @40 => float index 10

  // Idempotent second update to same state id is a no-op.
  plan.flushUploads();
  const same = plan.updateSlot('b0', 'cardState', 1);
  assert.equal(same.changed, false);
  assert.deepEqual(plan.flushUploads(), []);

  // Invalid state id rejected by range check.
  assert.throws(() => plan.updateSlot('b0', 'cardState', 5), /unknown state 5/);
});

test('full-scene logical boxes match independent trajectory oracle at initial, updated, and 30-frame scroll states', () => {
  const { plan, glyphMetrics } = mountFullScene();
  assert.equal(plan.pool.slotCount, 333);
  assert.equal(plan.components.length, 29);

  // Build caller-owned independentInputs purely from mount inputs (never read g0/store).
  const initialItems = [
    { key: 'shell', template: 'deckShell', x: 0, y: 0 },
    ...Array.from({ length: 22 }, (_, i) => ({
      key: `card-${i}`,
      x: 22 + (i % 3) * 122,
      y: 100 + Math.floor(i / 3) * 136,
      slots: { level: String(10 + (i % 5)), progress: 0.7, selected: i === 2 },
    })),
    { key: 'hud', template: 'battleHud', x: 0, y: 0 },
    ...Array.from({ length: 5 }, (_, i) => ({ key: `hand-${i}`, template: 'handCard', x: 20 + i * 72, y: 654 })),
  ];
  // Match mountFullScene exact progress values from buildDeckCardInstances:
  const exactCards = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
  exactCards.forEach((c, i) => { initialItems[i + 1].slots.progress = c.slots.progress; initialItems[i + 1].slots.level = c.slots.level; initialItems[i + 1].slots.selected = c.slots.selected; });
  const indep = buildIndependentInputsFromMount(plan, initialItems);

  const r0 = checkOracleIndependent(plan, glyphMetrics, indep);
  assert.equal(r0.ok, true, JSON.stringify(r0.mismatches));
  assert.ok(r0.maxAbsDiffPx <= 0.01);

  // Apply progress + selection + text updates to BOTH runtime and independentInputs (caller-held state).
  const applyBoth = (key, slot, val) => {
    plan.updateSlot(key, slot, val);
    indep[key].logicalValues[slot] = val;
  };
  applyBoth('card-2', 'progress', 0.9);
  applyBoth('card-2', 'selected', false);
  applyBoth('card-2', 'level', '14');
  applyBoth('card-0', 'selected', true);
  applyBoth('hud', 'timer', '1:23');
  applyBoth('hud', 'elixirValue', '9');
  applyBoth('hud', 'elixirProgress', 0.9);
  applyBoth('hud', 'leftCrowns', '2');
  applyBoth('hand-0', 'level', '14');
  applyBoth('hand-0', 'selected', true);
  indep['hand-0'].logicalValues.selected = true;

  const r1 = checkOracleIndependent(plan, glyphMetrics, indep);
  assert.equal(r1.ok, true, JSON.stringify(r1.mismatches));

  const viewport = [12, 92, 366, 520];
  const intersects = (rect, v) => rect[0] < v[0] + v[2] && rect[2] > v[0] && rect[1] < v[1] + v[3] && rect[3] > v[1];

  // Simulate 30-frame scroll with ABSOLUTE target G0 offset -nextScrollTop (updateGeometryOffset sets absolute offset).
  for (let f = 0; f < 30; f += 1) {
    const progress = f / 29;
    const nextScrollTop = Math.round(120 * Math.sin(Math.PI * progress) * 1000) / 1000;
    for (let i = 0; i < 22; i += 1) {
      plan.translateComponent(`card-${i}`, 0, -nextScrollTop);
      indep[`card-${i}`].placement.offsetX = 0;
      indep[`card-${i}`].placement.offsetY = -nextScrollTop;
    }
    const rf = checkOracleIndependent(plan, glyphMetrics, indep);
    assert.equal(rf.ok, true, `frame ${f}: ${JSON.stringify(rf.mismatches)}`);
    assert.ok(rf.maxAbsDiffPx <= 0.01);

    // Absolute screen Y assertions for all 22 cards (independent of g0).
    const actual = plan.getLogicalBoxes();
    let visibleCount = 0;
    for (let i = 0; i < 22; i += 1) {
      const bodyBox = actual.find((b) => b.componentKey === `card-${i}` && b.primMode === 2);
      const expectedTop = initialItems[i + 1].y - nextScrollTop;
      assert.ok(Math.abs(bodyBox.rect[1] - expectedTop) < 0.05, `frame ${f} card-${i} screen top y ${bodyBox.rect[1]} vs expected ${expectedTop}`);
      const expBox = computeExpectedVecBoxes(plan.handlesByKey.get(`card-${i}`).compiled, indep[`card-${i}`].placement, indep[`card-${i}`].logicalValues, glyphMetrics)[0].rect;
      if (intersects(expBox, viewport)) visibleCount += 1;
    }
    assert.ok(visibleCount >= 5, `frame ${f} must have >=5 cards intersecting scroll viewport, got ${visibleCount}`);
  }

  // Final frame f=29: sin(pi)=0 -> scrollTop=0 -> all 22 cards must be back near baseY (<0.05px).
  const endBoxes = plan.getLogicalBoxes();
  for (let i = 0; i < 22; i += 1) {
    const bodyBox = endBoxes.find((b) => b.componentKey === `card-${i}` && b.primMode === 2);
    assert.ok(Math.abs(bodyBox.rect[1] - initialItems[i + 1].y) < 0.05, `card-${i} final y returns to baseY: ${bodyBox.rect[1]} vs ${initialItems[i + 1].y}`);
  }

  // Negative control: perturb independent expected inputs by +1px -> oracle must reject via compareLogicalBoxes.
  const perturbedInputs = {};
  for (const k of Object.keys(indep)) {
    perturbedInputs[k] = {
      placement: { ...indep[k].placement, y: indep[k].placement.y + (k === 'card-0' ? 1 : 0) },
      logicalValues: { ...indep[k].logicalValues },
    };
  }
  const neg = checkOracleIndependent(plan, glyphMetrics, perturbedInputs);
  assert.equal(neg.ok, false, 'oracle must reject a +1px shift in independent expected inputs');
  assert.ok(neg.maxAbsDiffPx >= 1);
});

test('L1 slot burst of 600 progress/numeric updates produces zero kernel/measureText calls and only touches slot bytes', () => {
  const { plan } = mountFullScene();
  plan.flushUploads();
  const kernelBefore = plan.runtime.metrics.kernelStepCalls;
  const measureBefore = plan.runtime.metrics.measureTextCalls;
  let dirtyPushes = 0;
  for (let i = 0; i < 600; i += 1) {
    const p = (i % 100) / 100;
    plan.updateSlot('card-0', 'progress', p);
    plan.updateSlot('hud', 'timer', `${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}`);
    plan.updateSlot('hud', 'elixirValue', String(i % 10));
    dirtyPushes += plan.dirtyCount;
    plan._collectMergedUploadRanges(0);
  }
  const snap = plan.runtime.snapshotMetrics();
  assert.equal(plan.runtime.metrics.kernelStepCalls - kernelBefore, 0);
  assert.equal(plan.runtime.metrics.measureTextCalls - measureBefore, 0);
  assert.equal(snap.tierCounts.l2, 0, 'no L2 fallbacks occurred in burst');
  assert.equal(snap.tierCounts.l3, 0, 'no L3 fallbacks occurred in burst');
  assert.equal(plan.stats.kernelSteps, 0);
  assert.equal(plan.stats.measureTextCalls, 0);
  assert.ok(dirtyPushes > 0);
});

test('precompiled direct-write L1 updateSlot matches generic src/runtime slot wrappers across store views, dirty tracker and tierController', () => {
  const fast = mountFullScene();
  const generic = mountFullScene();
  fast.plan.flushUploads();
  generic.plan.flushUploads();

  const assertSameRuntimeState = (label) => {
    for (const key of Object.keys(fast.plan.handlesByKey)) void key;
    for (const compF of fast.plan.components) {
      const compG = generic.plan.handlesByKey.get(compF.key);
      const rf = fast.plan.runtime.store._requireRecord(compF.handle);
      const rg = generic.plan.runtime.store._requireRecord(compG.handle);
      assert.deepEqual(Array.from(rf.views.f32), Array.from(rg.views.f32), label + ' f32 views');
      assert.deepEqual(Array.from(rf.views.u32), Array.from(rg.views.u32), label + ' u32 views');
      assert.deepEqual(Array.from(rf.views.i32), Array.from(rg.views.i32), label + ' i32 views');
      assert.deepEqual(Array.from(rf.views.u16), Array.from(rg.views.u16), label + ' u16 views');
      assert.deepEqual(Array.from(rf.views.u8), Array.from(rg.views.u8), label + ' u8 views');
      assert.deepEqual(rf.slotText, rg.slotText, label + ' slotText');
      assert.deepEqual(rf.dirty.snapshot(), rg.dirty.snapshot(), label + ' dirty.snapshot() (flags + exact dirtyRanges)');
      assert.deepEqual(fast.plan.runtime.tierController.getState(compF.handle), generic.plan.runtime.tierController.getState(compG.handle), label + ' tierController.getState');
    }
    assert.deepEqual(fast.plan.runtime.snapshotMetrics().tierCounts, generic.plan.runtime.snapshotMetrics().tierCounts, label + ' metrics.tierCounts');
    assert.deepEqual(fast.plan.runtime.snapshotMetrics().fallbackCounts, generic.plan.runtime.snapshotMetrics().fallbackCounts, label + ' fallbackCounts');
  };

  const actions = [
    ['hud', 'timer', '1:59'],
    ['hud', 'timer', '1:58'],
    ['hud', 'timer', '1:58'], // same-value skip (dirty unchanged)
    ['hud', 'elixirValue', '7'],
    ['hud', 'leftCrowns', '2'],
    ['hud', 'elixirProgress', 0.62],
    ['hud', 'elixirProgress', 0.62], // same-value progress skip
    ['card-2', 'progress', 0.33],
    ['card-2', 'level', '14'],
    ['card-2', 'selected', true],
    ['card-2', 'selected', false],
    ['card-2', 'selected', false], // same-value visibility skip
    ['hand-0', 'selected', true],
    ['hand-0', 'cost', '5'],
  ];

  for (const [key, slot, val] of actions) {
    const rf = fast.plan.updateSlot(key, slot, val);
    const rg = generic.plan.updateSlot(key, slot, val, { genericRuntimePath: true });
    assert.equal(rf.tier, rg.tier, `tier parity for ${key}.${slot}`);
    assert.equal(rf.reason, rg.reason, `reason parity for ${key}.${slot}`);
    assert.equal(rf.changed, rg.changed, `changed parity for ${key}.${slot}`);
    assertSameRuntimeState(`after ${key}.${slot}=${JSON.stringify(val)}`);
  }

  // Clear dirty then verify new update yields identical fieldRanges to generic path.
  fast.plan.clearRuntimeDirtyForAll();
  generic.plan.clearRuntimeDirtyForAll();
  fast.plan.updateSlot('hud', 'timer', '1:00');
  generic.plan.updateSlot('hud', 'timer', '1:00', { genericRuntimePath: true });
  assertSameRuntimeState('clean dirty then timer update');

  assert.deepEqual(fast.plan.getLogicalBoxes(), generic.plan.getLogicalBoxes());

  fast.plan.flushUploads();
  const rTrack = fast.plan.updateSlot('card-0', 'progress', 0.17, { trackChangedBytes: true });
  assert.ok(Array.isArray(rTrack.changedByteIntervals) && rTrack.changedByteIntervals.length === 1);
  assert.equal(rTrack.changedByteIntervals[0][1] - rTrack.changedByteIntervals[0][0], 4);
});

test('L1 fast path honors tierController circuit breaker (pinned) identically to generic path', () => {
  const fast = mountFullScene();
  const generic = mountFullScene();
  const hF = fast.plan.handlesByKey.get('hud').handle;
  const hG = generic.plan.handlesByKey.get('hud').handle;

  // Force 6 L3 events inside 1s window to trigger circuit pinning in both controllers.
  for (let i = 0; i < 6; i += 1) {
    fast.plan.runtime.tierController.recordTier(hF, 3, 11);
    generic.plan.runtime.tierController.recordTier(hG, 3, 11);
  }
  assert.equal(fast.plan.runtime.tierController.isPinned(hF), true);

  const rFast = fast.plan.updateSlot('hud', 'timer', '1:11');
  const rGen = generic.plan.updateSlot('hud', 'timer', '1:11', { genericRuntimePath: true });
  assert.equal(rFast.tier, 3);
  assert.equal(rFast.reason, 'circuit-open');
  assert.equal(rFast.changed, false);
  assert.equal(rGen.tier, 3);
  assert.equal(rGen.reason, 'circuit-open');

  // Store field must NOT be modified, and blockedAttempts counters match.
  assert.deepEqual(Array.from(fast.plan.runtime.store._requireRecord(hF).views.f32), Array.from(generic.plan.runtime.store._requireRecord(hG).views.f32));
  assert.equal(fast.plan.runtime.tierController.getState(hF).blockedAttempts, generic.plan.runtime.tierController.getState(hG).blockedAttempts);
  assert.deepEqual(fast.plan.runtime.snapshotMetrics().tierCounts, generic.plan.runtime.snapshotMetrics().tierCounts);
});

test('L1 fast path handles missing statePatch (L2 fallback) and width-changed text admission identically to generic path', () => {
  // Build descriptor where state slot has NO statePatch.
  const spec = {
    bundleId: 'no-patch-state',
    templates: [{
      name: 'rawState',
      nodes: [{
        id: 'box',
        kind: 'rect',
        box: [0, 0, 50, 20],
        slots: [{ name: 'rawState', type: 'state' }],
      }],
    }],
  };
  // Pass descriptor directly through template-compiler? It auto-compiles statePatch only when targets given -> state slot without targets throws in compiler.
  // Instead construct MountDrawPlan with a pre-built bundle whose runtimeTemplate descriptor has state slot without statePatch.
  const gm = createFallbackGlyphMetrics();
  const rawBundle = normalizeBundle(createFullSceneBundle());
  // Replace battleHud slots with a state slot without statePatch via hand-built descriptor:
  const { createTemplateRegistry } = awaitImportTemplates();
  const reg = createTemplateRegistry();
  const tpl = reg.register({
    templateId: 'test.rawstate.no-patch',
    componentShapeKey: 'rawstate/v1',
    skeletonElementCount: 1,
    fields: [{ name: 'stateVal', type: 'u32', default: 0 }],
    slots: [{ name: 'rawState', type: 'state', fieldName: 'stateVal' }],
  });
  assert.equal(tpl.slotMap.get('rawState').statePatch, null);

  const fakeCompiled = {
    name: 'rawState',
    templateId: 'test.rawstate.no-patch',
    group: 'g',
    nodes: [{ index: 0, id: 'box', kind: 'rect', group: 'g', scissorId: 0, box: [0, 0, 50, 20], radii: 0, color: [1, 1, 1, 1], opacity: 1, visible: true, initialProgress: 1, text: '', fontSize: 16, maxChars: 1, align: 'left', prototypeTextBlock: false, gradientRow: -1, slots: [] }],
    slots: [{ name: 'rawState', type: 'state', nodeId: 'box', nodeIndex: 0, initialValue: 0, stateFieldName: 'stateVal' }],
    slotMap: new Map([['rawState', { name: 'rawState', type: 'state', initialValue: 0, stateFieldName: 'stateVal' }]]),
    groups: ['g'],
    descriptor: {
      templateId: 'test.rawstate.no-patch',
      componentShapeKey: 'rawstate/v1',
      skeletonElementCount: 1,
      fields: [{ name: 'stateVal', type: 'u32', default: 0 }],
      slots: [{ name: 'rawState', type: 'state', fieldName: 'stateVal' }],
    },
    runtimeTemplate: tpl,
  };
  void fakeCompiled;
  void rawBundle;

  const { createRuntime } = awaitImportRuntime();
  const { MountDrawPlan } = awaitImportDrawPlan();
  const makeNoPatchPlan = () => {
    const runtime = createRuntime();
    runtime.registry.register({
      templateId: 'test.rawstate.no-patch',
      componentShapeKey: 'rawstate/v1',
      skeletonElementCount: 1,
      fields: [{ name: 'stateVal', type: 'u32', default: 0 }],
      slots: [{ name: 'rawState', type: 'state', fieldName: 'stateVal' }],
    });
    const b = { order: ['rawState'], templates: { rawState: {
      name: 'rawState', templateId: 'test.rawstate.no-patch', group: 'g', scissorId: 0,
      nodes: fakeCompiled.nodes, slots: fakeCompiled.slots, slotMap: fakeCompiled.slotMap, groups: ['g'],
      descriptor: { templateId: 'test.rawstate.no-patch', componentShapeKey: 'rawstate/v1', skeletonElementCount: 1, fields: [{ name: 'stateVal', type: 'u32', default: 0 }], slots: [{ name: 'rawState', type: 'state', fieldName: 'stateVal' }] },
    } }, paramRows: { rows: [] } };
    const plan = new MountDrawPlan({ bundle: b, runtime, glyphMetrics: gm });
    plan.mount([{ template: 'rawState', key: 'rs', x: 0, y: 0 }]);
    plan.flushUploads();
    return plan;
  };
  const pf = makeNoPatchPlan();
  const pg = makeNoPatchPlan();
  const rf = pf.updateSlot('rs', 'rawState', 3);
  const rg = pg.updateSlot('rs', 'rawState', 3, { genericRuntimePath: true });
  assert.equal(rf.tier, 2);
  assert.equal(rf.reason, 'state-patch-missing');
  assert.equal(rf.changed, false);
  assert.equal(rf.tier, rg.tier);
  assert.equal(rf.reason, rg.reason);
  assert.deepEqual(pf.runtime.snapshotMetrics().tierCounts, pg.runtime.snapshotMetrics().tierCounts);
  assert.deepEqual(pf.runtime.store._requireRecord(pf.handlesByKey.get('rs').handle).dirty.snapshot(), pg.runtime.store._requireRecord(pg.handlesByKey.get('rs').handle).dirty.snapshot());

  // Width-changed text admission: advanceProvider returns a width different from fixedWidth -> L2 width-changed on both paths.
  const makeWidthPlan = () => {
    const runtime = createRuntime({ advanceProvider: (text, ctx) => (text === 'TOO_WIDE' ? 999 : ctx.view.f32[ctx.slot.fieldIndex]) });
    const plan = new MountDrawPlan({ bundle: normalizeBundle({ bundleId: 'w', templates: [createBattleHudTemplate()] }), runtime, glyphMetrics: gm });
    plan.mount([{ template: 'battleHud', key: 'hud', x: 0, y: 0 }]);
    plan.flushUploads();
    return plan;
  };
  const wf = makeWidthPlan();
  const wg = makeWidthPlan();
  const wfr = wf.updateSlot('hud', 'timer', 'TOO_WIDE');
  const wgr = wg.updateSlot('hud', 'timer', 'TOO_WIDE', { genericRuntimePath: true });
  assert.equal(wfr.tier, 2);
  assert.equal(wfr.reason, 'width-changed');
  assert.equal(wgr.tier, 2);
  assert.equal(wgr.reason, 'width-changed');
  assert.deepEqual(wf.runtime.getInstanceView(wf.handlesByKey.get('hud').handle).u32, wg.runtime.getInstanceView(wg.handlesByKey.get('hud').handle).u32);
  assert.deepEqual(wf.runtime.snapshotMetrics().tierCounts, wg.runtime.snapshotMetrics().tierCounts);
});

import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { createRuntime as _createRuntime } from '../../src/runtime/slots-update.mjs';
import { MountDrawPlan as _MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
function awaitImportTemplates() { return { createTemplateRegistry }; }
function awaitImportRuntime() { return { createRuntime: _createRuntime }; }
function awaitImportDrawPlan() { return { MountDrawPlan: _MountDrawPlan }; }
