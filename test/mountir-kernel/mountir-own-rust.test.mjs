import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { MountIRKernelBridge } from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createFontShaperTextProvider } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { computeExpectedVecBoxes, compareLogicalBoxes } from '../../prototypes/mountir/expected-boxes.mjs';
import { createFullSceneBundle, createHudBundle, buildHudInstances, buildDeckShellInstances, buildDeckCardInstances } from '../../prototypes/mountir/presets.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { findBaselineWasmPath, findSystemFontPath, mulberry32, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

function createSynthetic() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

test('kernelMode default stays backward-compatible (no kernel bridge attached, expected-boxes match)', () => {
  const gm = { advances: new Float64Array(95).fill(14.4), fontSize: 24, cellW: 16, cellH: 36, measureTextCallsAtBuild: 0 };
  const bundle = normalizeBundle(createHudBundle());
  const runtime = createRuntime({ advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex] });
  const plan = new MountDrawPlan({ bundle, runtime, glyphMetrics: gm });
  plan.mount(buildHudInstances({ handCount: 5 }));
  const r = plan.updateSlot('hud', 'timer', '1:59');
  assert.equal(r.tier, 1);
  assert.equal(plan.kernelController, null);
  assert.equal(plan.stats.geometryUpdates, 0, 'default MountDrawPlan never runs kernel geometry repack');
});

test('① kernelMode own-rust mounts through layoutFull and drives draw-plan boxes from real kernel geometry; logical vs kernel comparison', async (t) => {
  const kernelWasm = readOwnKernelWasm();
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : await createSynthetic();

  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: kernelWasm,
    textProvider: tp,
  });
  await h.ready;
  const res = h.mountIR(createFullSceneBundle(), [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 8 }), ...buildHudInstances({ handCount: 5 })]);
  assert.equal(res.ok, true);
  assert.equal(h.kernelMode, 'own-rust');
  assert.equal(h.state.pageOriginNote.includes('own audit_layout_kernel.wasm'), true);
  const ownEvidence = res.info.kernelPathEvidence.ownKernel;
  assert.ok(ownEvidence.kernelBoxCount > 100, `kernel solved >100 boxes (got ${ownEvidence.kernelBoxCount})`);
  assert.ok(ownEvidence.kernelCounters.mountTreeCalls >= 1, 'kernel mountTree called during mountIR');
  assert.equal(ownEvidence.kernelCounters.auditStepFullCalls >= 1, true, 'wasm audit_step(FULL) actually executed');

  // Kernel box vs Clean Full (re-mountTree on independent tree key) <= 0.05px
  const report = h.computeKernelBoxReport();
  assert.equal(report.kernelVsCleanFull.ok, true);
  assert.ok(report.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
  assert.equal(report.drawPlanVsKernel.ok, true);

  // Compare template logical boxes vs drawPlan (driven by kernel rects): fixed-width templates must match 100%
  const analysis = h.ownKernelController.analyzeLogicalVsKernelBoxes();
  assert.equal(analysis.logicalVsExpected.ok, true, `logical boxes vs expected-boxes mismatch=${JSON.stringify(analysis.logicalVsExpected)}`);
  assert.ok(analysis.logicalVsExpected.maxAbsDiffPx <= 0.01, `max logical diff ${analysis.logicalVsExpected.maxAbsDiffPx} <= 0.01px`);

  // Mutating kernel-returned box shows kernel rects really flow into draw-plan geometry (negative control on geometry source)
  const hudBefore = h.drawPlan.getLogicalBoxes('hud').find((b) => b.primMode !== 5 && b.rect[2] - b.rect[0] === 116);
  assert.ok(hudBefore, 'timerPill 116px box present');
  const changed = h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerPill', style: { width: '180px', left: '105px' } }] });
  assert.equal(changed.kernelCalled, true);
  const hudAfter = h.drawPlan.getLogicalBoxes('hud').find((b) => b.rect[0] === 105 && (b.rect[2] - b.rect[0]) === 180);
  assert.ok(hudAfter, 'draw-plan rect updated from real kernel output width=180 x=105');
  h.ownKernelController.dispose();
});

test('② fixed-width L1 text updates make ZERO own-kernel calls (audit_step=0, updateDelta=0); negative controls increase kernel calls', async (t) => {
  const sysFont = findSystemFontPath();
  // Prefer real Arial digits (tabular advance) to also demonstrate real FontShaper advances; fallback synthetic always present.
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : await createSynthetic();

  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const ctrl = h.ownKernelController;

  // Positive window: 60 L1 HUD updates (timer + elixir + hand cost/level + progress).
  const timerPool = ['2:00', '1:59', '1:58', '1:57', '2:30', '0:09', '3:00'];
  const c0 = ctrl.getKernelCounters();
  let l1Accepted = 0;
  for (let i = 0; i < 60; i += 1) {
    const r1 = h.updateSlot('hud', 'timer', timerPool[i % timerPool.length]);
    const r2 = h.updateSlot('hud', 'elixirValue', String(i % 10));
    const r3 = h.updateSlot('hand-0', 'cost', String(1 + (i % 9)));
    assert.equal(r1.tier, 1, `timer L1 at i=${i}, reason=${r1.reason}`);
    assert.equal(r2.tier, 1, 'elixir L1');
    assert.equal(r3.tier, 1, 'cost L1');
    assert.equal(r1.kernelCalled, false);
    l1Accepted += 1;
  }
  const c1 = ctrl.getKernelCounters();
  const delta = ctrl.kernelCounterDelta(c0);
  assert.equal(l1Accepted, 60);
  assert.equal(delta.updateDeltaCalls, 0, 'L1 window JS updateDelta delta strictly = 0');
  assert.equal(delta.auditStepCalls, 0, 'L1 window wasm audit_step delta strictly = 0');
  assert.equal(delta.mountTreeCalls, 0, 'L1 window JS mountTree delta strictly = 0');
  assert.ok(c1.auditStepCalls > 0, 'kernel WAS called during mount (counter is live, not always 0)');

  // Verify Clean Full unaffected by L1 text content on fixed-width layout (geometry unchanged; glyph content updated)
  const repAfterL1 = ctrl.computeKernelBoxReport();
  assert.equal(repAfterL1.ok, true);

  // Negative control A: disable L1 admission (ctrl.setL1Enabled(false)) -> same update triggers kernel L2
  ctrl.setL1Enabled(false);
  const neg0 = ctrl.getKernelCounters();
  const negRes = h.updateSlot('hud', 'timer', '2:59');
  const neg1 = ctrl.getKernelCounters();
  assert.equal(negRes.tier, 2);
  assert.equal(negRes.kernelRoute, 'L2-kernel-updateDelta');
  assert.ok(neg1.updateDeltaCalls - neg0.updateDeltaCalls > 0, 'negative control A: disabling L1 calls JS updateDelta > 0');
  assert.ok(neg1.auditStepCalls - neg0.auditStepCalls > 0, 'negative control A: disabling L1 calls wasm audit_step > 0');

  // Negative control B: PUBLIC API ONLY (no internal l1Eligible writes).
  ctrl.setL1Enabled(true);
  h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hand-1', nodeId: 'costText', style: { width: 'auto', whiteSpace: 'normal' } }] });
  const negB0 = ctrl.getKernelCounters();
  const negBRes = h.updateSlot('hand-1', 'cost', '9');
  const negB1 = ctrl.getKernelCounters();
  assert.equal(negBRes.tier, 2, 'negative control B must not return tier 1 when width becomes auto');
  assert.ok(negB1.updateDeltaCalls - negB0.updateDeltaCalls > 0, 'negative control B: removing fixed-width constraint calls updateDelta > 0');
  assert.ok(negB1.auditStepDeltaCalls - negB0.auditStepDeltaCalls > 0, 'negative control B: removing fixed-width constraint calls audit_step(DELTA) > 0');
  const repB = ctrl.computeKernelBoxReport();
  assert.equal(repB.ok, true, `negative control B Clean Full after L2: ${JSON.stringify(repB)}`);
  assert.ok(repB.kernelVsCleanFull.maxAbsDiffPx <= 0.05);

  // Restoring fixed px width + nowrap via public API recovers L1 eligibility.
  h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hand-1', nodeId: 'costText', style: { width: '24px', whiteSpace: 'nowrap' } }] });
  const rest0 = ctrl.getKernelCounters();
  const restRes = h.updateSlot('hand-1', 'cost', '7');
  const rest1 = ctrl.getKernelCounters();
  assert.equal(restRes.tier, 1, 'restoring fixed px width + nowrap restores L1');
  assert.equal(rest1.updateDeltaCalls - rest0.updateDeltaCalls, 0);
  assert.equal(rest1.auditStepCalls - rest0.auditStepCalls, 0);

  h.dispose();
});

test('③ non-fixed text width change (text wrapping height + flex sibling squeeze) and structure changes go through real updateDelta, match Clean Full and baseline LK2 <=0.05px', async (t) => {
  const baselinePath = findBaselineWasmPath();
  const tp = await createSynthetic();

  // Part A: text wrapping height change in block/column flow (on MountIR controller via kernelMode: 'own-rust')
  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: tp,
    ownKernelOptions: {
      layoutOverrides: {
        hud: {
          style: { display: 'flex', flexDirection: 'column', position: 'relative', width: '390px', height: 'auto', rowGap: '8px' },
          nodes: {
            timerText: { intrinsicWidthIsolation: false, textWidthMode: 'auto', style: { position: 'static', width: '140px', whiteSpace: 'normal', display: 'block', flexShrink: '0' } },
            leftCrownPill: { style: { position: 'static', display: 'block' } },
            rightCrownPill: { style: { position: 'static', display: 'block' } },
          },
        },
      },
    },
  });
  await h.ready;
  h.mountIR(createHudBundle(), [{ template: 'battleHud', key: 'hud', x: 0, y: 0 }]);
  const ctrl = h.ownKernelController;
  const beforeH = ctrl.lastKernelResult.rects.get('hud::timerText').h;
  const beforePillY = ctrl.lastKernelResult.rects.get('hud::leftCrownPill').y;

  const c0 = ctrl.getKernelCounters();
  const rL2 = h.updateSlot('hud', 'timer', 'alpha beta gamma delta epsilon');
  const c1 = ctrl.getKernelCounters();
  assert.equal(rL2.kernelCalled, true, 'non-fixed text update must call kernel');
  assert.ok(c1.updateDeltaCalls - c0.updateDeltaCalls >= 1, 'L2 text update calls updateDelta > 0');
  assert.ok(c1.auditStepDeltaCalls - c0.auditStepDeltaCalls >= 1, 'L2 text update triggers audit_step(DELTA) > 0');
  assert.equal(rL2.kernelResultKind, 'delta', 'kernel executed genuine incremental delta (not RESYNC full fallback)');
  assert.equal(rL2.kernelResyncRecovered, false);

  const afterH = ctrl.lastKernelResult.rects.get('hud::timerText').h;
  const afterPillY = ctrl.lastKernelResult.rects.get('hud::leftCrownPill').y;
  assert.ok(afterH > beforeH, `text wrapped to more lines: height ${beforeH} -> ${afterH}`);
  assert.ok(afterPillY > beforePillY, `sibling below moved down by wrap height: y ${beforePillY} -> ${afterPillY}`);
  assert.equal(ctrl.computeKernelBoxReport().kernelVsCleanFull.maxAbsDiffPx <= 0.05, true);

  // Structural add/remove through mountIR page API
  const cs0 = ctrl.getKernelCounters();
  const addRes = h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: 'hud-extra-1', x: 50, y: 500 }] });
  const cs1 = ctrl.getKernelCounters();
  assert.equal(addRes.kernelKind, 'delta');
  assert.ok(cs1.updateDeltaCalls - cs0.updateDeltaCalls === 1);
  assert.equal(ctrl.computeKernelBoxReport().ok, true);

  const remRes = h.applyLayoutPatch({ removeComponents: ['hud-extra-1'] });
  assert.equal(remRes.kernelKind, 'delta');
  assert.equal(ctrl.computeKernelBoxReport().ok, true);
  h.ownKernelController.dispose();

  // Part B: flex sibling squeeze + wrapping compared directly against baseline LK2 (when AUDIT_TYPORA_ROOT baseline wasm exists)
  if (!baselinePath) {
    t.diagnostic('baseline layout_kernel.wasm absent — own Clean Full comparisons above already passed');
    return;
  }
  const bridge = await MountIRKernelBridge.create({
    wasmBytes: readOwnKernelWasm(),
    textProvider: tp,
    baselineWasmBytes: fs.readFileSync(baselinePath),
  });
  try {
    const squeezeModel = [
      { key: 'row', tag: 'div', style: { display: 'flex', width: '320px', height: '64px', columnGap: '12px' }, children: [
        { key: 'label', tag: 'span', style: { fontSize: '20px', lineHeight: '24px', flexShrink: '1' }, text: 'Hi' },
        { key: 'sibBar', tag: 'div', style: { width: '260px', height: '32px', flexShrink: '1' } },
      ] },
    ];
    bridge.layoutFull('squeeze', squeezeModel, { viewport: { width: 400, height: 200, dpr: 1 } });
    const prev = bridge.getTreeModel('squeeze');
    const barXBefore = bridge._lastResults.get('squeeze').rects.get('sibBar').x;

    const cmp1 = await bridge.compareDeltaWithLk2Baseline('squeeze', { nodes: [{ key: 'label', text: 'hello flex brothers' }] }, { baseModel: prev });
    assert.equal(cmp1.ownDeltaKind, 'delta');
    assert.equal(cmp1.ownDeltaResyncRecovered, false);
    assert.ok(cmp1.ownDeltaVsCleanFull.maxAbsDiffPx <= 0.05, `squeeze delta vs Clean Full ${cmp1.ownDeltaVsCleanFull.maxAbsDiffPx}`);
    assert.ok(cmp1.ownDeltaVsLk2.maxAbsDiffPx <= 0.05, `squeeze own delta vs LK2 ${cmp1.ownDeltaVsLk2.maxAbsDiffPx} diffs=${JSON.stringify(cmp1.ownDeltaVsLk2.diffs)}`);
    const barXAfter = cmp1.ownDeltaResult.rects.get('sibBar').x;
    assert.ok(barXAfter > barXBefore, `flex sibling squeezed right: bar x ${barXBefore} -> ${barXAfter}`);
    assert.ok(cmp1.ownDeltaResult.rects.get('sibBar').w < 260, 'flex sibling width shrunk by text growth');

    // Text wrap height delta with fixed px width (wraps at spaces)
    bridge.layoutFull('wrapcase', [
      { key: 'col', tag: 'div', style: { display: 'flex', flexDirection: 'column', width: '150px', rowGap: '6px' }, children: [
        { key: 'para', tag: 'p', style: { display: 'block', width: '150px', fontSize: '20px', lineHeight: '24px' }, text: 'short' },
        { key: 'footer', tag: 'div', style: { width: '80px', height: '20px' } },
      ] },
    ], { viewport: { width: 300, height: 300, dpr: 1 } });
    const wrapPrev = bridge.getTreeModel('wrapcase');
    const cmp2 = await bridge.compareDeltaWithLk2Baseline('wrapcase', { nodes: [{ key: 'para', text: 'wrapping words push the footer far below' }] }, { baseModel: wrapPrev });
    assert.equal(cmp2.ok, true, `wrap delta ok (clean=${cmp2.ownDeltaVsCleanFull.maxAbsDiffPx}, lk2=${cmp2.ownDeltaVsLk2.maxAbsDiffPx})`);
    assert.ok(cmp2.ownDeltaResult.rects.get('para').h >= 48);
    assert.ok(cmp2.ownDeltaResult.rects.get('footer').y > 48);

    // Insert + remove subtree on own vs LK2
    const wrapPrev2 = bridge.getTreeModel('wrapcase');
    const cmp3 = await bridge.compareDeltaWithLk2Baseline('wrapcase', { ops: [{ op: 'InsertNode', record: { key: 'badge', parentKey: 'col', order: 1, tag: 'div', style: { width: '40px', height: '15px' } } }] }, { baseModel: wrapPrev2 });
    assert.equal(cmp3.ok, true, `insert delta ok (clean=${cmp3.ownDeltaVsCleanFull.maxAbsDiffPx}, lk2=${cmp3.ownDeltaVsLk2.maxAbsDiffPx})`);
    const wrapPrev3 = bridge.getTreeModel('wrapcase');
    const cmp4 = await bridge.compareDeltaWithLk2Baseline('wrapcase', { remove: ['badge'] }, { baseModel: wrapPrev3 });
    assert.equal(cmp4.ok, true, `remove delta ok (clean=${cmp4.ownDeltaVsCleanFull.maxAbsDiffPx}, lk2=${cmp4.ownDeltaVsLk2.maxAbsDiffPx})`);
  } finally {
    bridge.disposeAll();
  }
});

test('multi-component (hand cards + timer HUD + deck cards) 100-step random L1/L2 sequence: L1 kernel calls strictly 0, L2 > 0, every step matches Clean Full <=0.05px, LK2 final <=0.05px', async (t) => {
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : await createSynthetic();
  const seed = Number(process.env.M78_RANDOM_SEED || 20261224);
  const rand = mulberry32(seed);

  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: tp,
    ownKernelOptions: {
      layoutOverrides: {
        hud: {
          style: { display: 'flex', flexDirection: 'row', flexWrap: 'wrap', position: 'relative', width: '390px', height: 'auto', columnGap: '6px', rowGap: '4px' },
          nodes: {
            leftCrownText: { intrinsicWidthIsolation: false, textWidthMode: 'auto', style: { position: 'static', whiteSpace: 'nowrap', width: 'auto', flexShrink: '0' } },
            leftCrownPill: { style: { position: 'static', display: 'block', width: '80px', flexShrink: '1' } },
            rightCrownPill: { style: { position: 'static', display: 'block', width: '80px', flexShrink: '1' } },
          },
        },
      },
    },
  });
  await h.ready;
  const baseInst = [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 6 }), ...buildHudInstances({ handCount: 4 })];
  const bundle = createFullSceneBundle();
  h.mountIR(bundle, baseInst);
  const ctrl = h.ownKernelController;

  let extraCounter = 100;
  const totals = {
    steps: 0,
    l1Steps: 0,
    l2TextSteps: 0,
    structSteps: 0,
    l1KernelCallMax: 0,
    l2KernelCallMin: Infinity,
    maxCleanFullErrPx: 0,
    maxDrawPlanKernelErrPx: 0,
  };

  const words = ['go', 'push now', 'defend left lane', 'tower low', 'gg', 'elixir push'];
  const timerPool = ['2:00', '1:59', '1:58', '0:45', '3:00', '1:11'];

  for (let step = 0; step < 100; step += 1) {
    const c0 = ctrl.getKernelCounters();
    const pick = rand();
    if (pick < 0.5) {
      const r1 = h.updateSlot('hud', 'timer', timerPool[Math.floor(rand() * timerPool.length)]);
      const r2 = h.updateSlot('hud', 'elixirValue', String(Math.floor(rand() * 10)));
      const handKeys = ctrl.drawPlan.components.filter((c) => c.templateName === 'handCard').map((c) => c.key);
      let r3 = { tier: 1 };
      if (handKeys.length > 0) {
        const hk = handKeys[Math.floor(rand() * handKeys.length)];
        r3 = h.updateSlot(hk, 'cost', String(1 + Math.floor(rand() * 9)));
      }
      const cardKeys = ctrl.drawPlan.components.filter((c) => c.templateName === 'cardTile').map((c) => c.key);
      let r4 = { tier: 1 };
      if (cardKeys.length > 0 && rand() < 0.5) {
        const ck = cardKeys[Math.floor(rand() * cardKeys.length)];
        r4 = h.updateSlot(ck, 'progress', Math.round(rand() * 100) / 100);
      }
      const d = ctrl.kernelCounterDelta(c0);
      const kCalls = d.updateDeltaCalls + d.mountTreeCalls + d.auditStepCalls;
      totals.l1KernelCallMax = Math.max(totals.l1KernelCallMax, kCalls);
      assert.equal(r1.tier, 1, `timer must stay L1 (reason=${r1.reason})`);
      assert.equal(r2.tier, 1, `elixir must stay L1 (reason=${r2.reason})`);
      assert.equal(r3.tier, 1, `cost must stay L1 (reason=${r3.reason})`);
      assert.equal(r4.tier, 1, `progress must stay L1 (reason=${r4.reason})`);
      assert.equal(kCalls, 0, `step ${step}: L1 step touched kernel (calls=${kCalls})`);
      totals.l1Steps += 1;
    } else if (pick < 0.7) {
      const txt = words[Math.floor(rand() * words.length)];
      const res = h.updateSlot('hud', 'leftCrowns', txt);
      const d = ctrl.kernelCounterDelta(c0);
      const kCalls = d.updateDeltaCalls + d.auditStepCalls;
      totals.l2KernelCallMin = Math.min(totals.l2KernelCallMin, kCalls);
      assert.equal(res.kernelCalled, true);
      assert.ok(d.updateDeltaCalls >= 1, `step ${step}: L2 text step must call updateDelta`);
      assert.ok(d.auditStepCalls >= 1, `step ${step}: L2 text step must call audit_step`);
      totals.l2TextSteps += 1;
    } else if (pick < 0.86) {
      const key = `dyn-${extraCounter++}`;
      const res = h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key, x: 12 + (extraCounter % 5) * 70, y: 640, slots: { cost: String(1 + (extraCounter % 9)) } }] });
      assert.ok(res.kernelUpdateDeltaDelta >= 1 || res.kernelMountTreeDelta >= 1);
      assert.equal(res.kernelKind, 'delta');
      totals.structSteps += 1;
    } else {
      const removable = ctrl.drawPlan.components.filter((c) => c.key.startsWith('dyn-'));
      if (removable.length > 0) {
        const victim = removable[Math.floor(rand() * removable.length)];
        const res = h.applyLayoutPatch({ removeComponents: [victim.key] });
        assert.equal(res.kernelKind, 'delta');
        assert.ok(res.kernelUpdateDeltaDelta >= 1);
      } else {
        const res = h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: `dyn-${extraCounter++}`, x: 20, y: 640 }] });
        assert.equal(res.kernelKind, 'delta');
      }
      totals.structSteps += 1;
    }

    // Every one of the 100 steps: kernel output == Clean Full (fresh mountTree on isolated session key) <=0.05px
    const rep = ctrl.computeKernelBoxReport();
    assert.ok(rep.kernelVsCleanFull.ok, `step ${step}: kernel vs Clean Full failed: ${JSON.stringify(rep.kernelVsCleanFull)}`);
    assert.ok(rep.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
    assert.ok(rep.drawPlanVsKernel.maxAbsDiffPx <= 0.05, `step ${step}: drawPlan vs kernel boxes ${rep.drawPlanVsKernel.maxAbsDiffPx}`);
    totals.maxCleanFullErrPx = Math.max(totals.maxCleanFullErrPx, rep.kernelVsCleanFull.maxAbsDiffPx);
    totals.maxDrawPlanKernelErrPx = Math.max(totals.maxDrawPlanKernelErrPx, rep.drawPlanVsKernel.maxAbsDiffPx);
    totals.steps += 1;
  }

  assert.equal(totals.steps, 100);
  assert.ok(totals.l1Steps > 0);
  assert.ok(totals.l2TextSteps > 0);
  assert.ok(totals.structSteps > 0);
  assert.equal(totals.l1KernelCallMax, 0);
  assert.ok(totals.l2KernelCallMin > 0);

  // Final state vs baseline LK2 full comparison on the component layout tree
  const baselinePath = findBaselineWasmPath();
  if (baselinePath) {
    ctrl.bridge._lk2WasmBytes = ctrl.bridge._lk2WasmBytes || fs.readFileSync(baselinePath);
    const lk2 = await ctrl.bridge.compareOwnFullWithLk2(ctrl.lastKernelResult);
    assert.equal(lk2.ok, true, `final 100-step tree vs LK2 baseline maxErr=${lk2.maxAbsDiffPx}`);
    assert.ok(lk2.maxAbsDiffPx <= 0.05);
  } else {
    t.diagnostic('baseline LK2 wasm absent; Clean Full oracle passed at all 100 steps');
  }

  // Dispose cleanup check
  ctrl.dispose();
  assert.equal(ctrl.bridge.session._disposed, true);

  t.diagnostic(`100-step summary: ${JSON.stringify(totals)}`);
});
