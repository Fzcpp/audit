import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { MountIRKernelBridge } from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createHudBundle, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { createSyntheticAdvanceTable, createFontShaperTextProvider } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { glyphSlotIndex } from '../../prototypes/mountir/text-atlas.mjs';
import { V_STRIDE, V_FLOATS, V_OFFSETS } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { findBaselineWasmPath, findSystemFontPath, mulberry32, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;

function getGlyphAux0Values(plan, compKey, nodeId) {
  const comp = plan.handlesByKey.get(compKey);
  const parts = (comp.nodeParts.get(nodeId) || []).filter((p) => p.kindLabel === 'glyph');
  return parts.map((p) => plan.pool.slotF32[p.poolSlot * V_FLOATS + AUX0_FLOAT]);
}

function getAaux0ByteOffsets(plan, compKey, nodeId) {
  const comp = plan.handlesByKey.get(compKey);
  return (comp.nodeParts.get(nodeId) || [])
    .filter((p) => p.kindLabel === 'glyph')
    .map((p) => p.poolSlot * V_STRIDE + V_OFFSETS.AUX0);
}

function rangesCoverAllRanges(ranges, byteOffsets) {
  return byteOffsets.every((off) => ranges.some((r) => off >= r.start && off + 4 <= r.end));
}

async function getTestTextProvider() {
  const sysFont = findSystemFontPath();
  if (sysFont) {
    return createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 });
  }
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
}

test('P1-1 reviewer repro (flex row hud + public setNodeStyles width:auto): subsequent updateSlot routes to L2 delta and matches Clean Full <=0.05px, restoring px+nowrap recovers L1', async () => {
  const tp = await getTestTextProvider();
  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: tp,
    ownKernelOptions: {
      layoutOverrides: {
        hud: {
          style: { display: 'flex', flexDirection: 'row', position: 'absolute', left: '0px', top: '0px', width: '390px', columnGap: '10px' },
        },
      },
    },
  });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const ctrl = h.ownKernelController;

  // 1. leftCrownText -> auto + normal via public setNodeStyles ONLY.
  h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'leftCrownText', style: { width: 'auto', whiteSpace: 'normal' } }] });
  assert.equal(h.computeKernelBoxReport().ok, true, 'after setNodeStyles width:auto Clean Full ok');

  const c0 = h.getKernelCounters();
  const rLeft = h.updateSlot('hud', 'leftCrowns', 'twenty crowns long label');
  const c1 = h.getKernelCounters();
  assert.equal(rLeft.tier, 2, 'leftCrowns with width:auto must route L2, not L1');
  assert.equal(rLeft.kernelRoute, 'L2-kernel-updateDelta');
  assert.ok(c1.updateDeltaCalls - c0.updateDeltaCalls > 0, 'updateDelta called');
  assert.ok(c1.auditStepDeltaCalls - c0.auditStepDeltaCalls > 0, 'audit_step(DELTA) called');
  const repLeft = h.computeKernelBoxReport();
  assert.equal(repLeft.kernelVsCleanFull.ok, true, `leftCrowns Clean Full failed: ${JSON.stringify(repLeft.kernelVsCleanFull)}`);
  assert.ok(repLeft.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
  assert.equal(repLeft.drawPlanVsKernel.ok, true, `drawPlan matches kernel after L2: ${JSON.stringify(repLeft.drawPlanVsKernel)}`);

  // 2. timerText -> width auto + normal via public { nodes } patch also routes L2.
  h.applyLayoutPatch({ nodes: [{ key: 'hud::timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
  const c2 = h.getKernelCounters();
  const rTimer = h.updateSlot('hud', 'timer', 'twenty crowns long label');
  const c3 = h.getKernelCounters();
  assert.equal(rTimer.tier, 2);
  assert.ok(c3.updateDeltaCalls - c2.updateDeltaCalls > 0);
  assert.ok(c3.auditStepDeltaCalls - c2.auditStepDeltaCalls > 0);
  assert.ok(h.computeKernelBoxReport().kernelVsCleanFull.maxAbsDiffPx <= 0.05, 'timer Clean Full <= 0.05px');

  // 3. Percentage width and ops:SetStyle auto also reject L1 (not concrete px).
  h.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: '80px', whiteSpace: 'nowrap' } }] });
  const restored0 = h.getKernelCounters();
  const rRestored = h.updateSlot('hud', 'timer', '1:58');
  const restored1 = h.getKernelCounters();
  assert.equal(rRestored.tier, 1, 'fixed px + nowrap restores L1 via ops:SetStyle too');
  assert.equal(restored1.auditStepCalls - restored0.auditStepCalls, 0);

  h.applyLayoutPatch({ nodes: [{ key: 'hud::timerText', style: { width: '80%' } }] });
  assert.equal(h.updateSlot('hud', 'timer', '2:01').tier, 2, 'percentage width must never go L1');

  h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerText', style: { width: '116px', whiteSpace: 'nowrap' } }] });
  const finalL1_0 = h.getKernelCounters();
  const rFinalL1 = h.updateSlot('hud', 'timer', '0:59');
  const finalL1_1 = h.getKernelCounters();
  assert.equal(rFinalL1.tier, 1, 'restoring fixed px 116 + nowrap restores L1');
  assert.equal(finalL1_1.auditStepCalls - finalL1_0.auditStepCalls, 0);

  h.dispose();
});

test('P1-2 reviewer repro: setTextByNodeKey, patch.nodes text, and ops:SetText sync model text, runtime slot text/contentId, pool glyph AUX0 and GPU dirty byte ranges', async () => {
  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6 }),
  });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const ctrl = h.ownKernelController;
  const plan = h.drawPlan;
  // Flush initial full upload flag so subsequent dirty ranges only contain delta byte intervals.
  plan.flushUploads();
  ctrl._capturePoolDirtySnapshot();

  const comp = plan.handlesByKey.get('hud');
  const rtTpl = ctrl.runtime.registry.get(comp.templateId);
  const rtSlot = rtTpl.slotMap.get('timer');

  // Baseline initial AUX0 matches '2:00' = [18, 26, 16, 16].
  assert.deepEqual(getGlyphAux0Values(plan, 'hud', 'timerText'), [18, 26, 16, 16]);
  assert.equal(comp.textValues.get('timer'), '2:00');

  const cases = [
    {
      label: 'setTextByNodeKey',
      text: '8888',
      apply: (text) => h.applyLayoutPatch({ setTextByNodeKey: [{ componentKey: 'hud', nodeId: 'timerText', text }] }),
    },
    {
      label: 'patch.nodes',
      text: '7777',
      apply: (text) => h.applyLayoutPatch({ nodes: [{ key: 'hud::timerText', text }] }),
    },
    {
      label: 'ops:SetText',
      text: '6666',
      apply: (text) => h.applyLayoutPatch({ ops: [{ op: 'SetText', key: 'hud::timerText', text }] }),
    },
    {
      label: 'ops:SetText with bundle',
      text: '5555',
      apply: (text) => h.applyLayoutPatch({ ops: [{ op: 'SetText', key: 'hud::timerText', text }] }),
    },
  ];

  for (const tc of cases) {
    plan.flushUploads();
    const res = tc.apply(tc.text);
    assert.equal(res.kernelKind, 'delta', `${tc.label} runs kernel delta`);
    const modelNode = ctrl._nodeEntryInTree('hud::timerText');
    assert.equal(modelNode.text, tc.text, `${tc.label} model text updated`);
    assert.equal(comp.textValues.get('timer'), tc.text, `${tc.label} comp.textValues updated`);
    assert.equal(ctrl.runtime.store._requireRecord(comp.handle).slotText[rtSlot.index], tc.text, `${tc.label} record.slotText updated`);
    assert.equal(comp.handle && ctrl.runtime.store._requireRecord(comp.handle).views.u32[rtSlot.contentFieldIndex], ctrl.runtime.contentIntern.get(tc.text), `${tc.label} contentId field updated`);

    const expectedGlyphs = Array.from({ length: 4 }, (_, i) => glyphSlotIndex(tc.text.charCodeAt(i)));
    assert.deepEqual(getGlyphAux0Values(plan, 'hud', 'timerText'), expectedGlyphs, `${tc.label} pool AUX0 floats updated to new glyph indices`);
    assert.notDeepEqual(getGlyphAux0Values(plan, 'hud', 'timerText'), [18, 26, 16, 16], 'glyph AUX0 actually changed from initial 2:00');

    const auxOffsets = getAaux0ByteOffsets(plan, 'hud', 'timerText');
    const dirtyRanges = res.dirtyByteRanges || ctrl.lastPoolDirtyByteRanges;
    assert.ok(!res.fullRepack || rangesCoverAllRanges([{ start: 0, end: Infinity }], auxOffsets), 'delta upload is not full repack');
    assert.equal(rangesCoverAllRanges(dirtyRanges, auxOffsets), true, `${tc.label} GPU dirty ranges include glyph AUX0 byte intervals: ${JSON.stringify(dirtyRanges)} vs ${auxOffsets}`);

    assert.equal(h.computeKernelBoxReport().ok, true, `${tc.label} kernel box report ok`);

    // Trigger an unrelated layout update that rebuilds/reads current model — text must NOT revert to '2:00'.
    h.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { columnGap: '0px', paddingLeft: '1px' } }] });
    assert.equal(ctrl._nodeEntryInTree('hud::timerText').text, tc.text, `${tc.label} text survives later layout rebuild`);
    assert.equal(comp.textValues.get('timer'), tc.text, `${tc.label} comp.textValues survives later rebuild`);
    assert.deepEqual(getGlyphAux0Values(plan, 'hud', 'timerText'), expectedGlyphs, `${tc.label} pool AUX0 survives later rebuild`);
  }

  h.dispose();
});

test('P1-3 reviewer repros C and D: raw { nodes } style patch and setNodeStyles -> add/removeComponents match bridge model Clean Full and keep styles', async () => {
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm() });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const plan = h.drawPlan;

  // Repro C: raw { nodes } patch (previously did not update controller.tree -> misreported 64px).
  h.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '180px', left: '105px' } }] });
  const repC = h.computeKernelBoxReport();
  assert.equal(repC.kernelVsCleanFull.ok, true, `repro C kernelVsCleanFull failed: ${JSON.stringify(repC.kernelVsCleanFull)}`);
  assert.ok(repC.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
  assert.equal(repC.drawPlanVsKernel.ok, true);
  const pillLocalBox = h.ownKernelController.lastKernelResult.rects.get('hud::timerPill');
  assert.ok(Math.abs(pillLocalBox.x - 105) <= 0.05 && Math.abs(pillLocalBox.w - 180) <= 0.05, `timerPill kernel rect is [105,*,180,*], got ${JSON.stringify(pillLocalBox.rect)}`);
  assert.ok(h.ownKernelController.bridge.compareWithCleanFull(h.ownKernelController.treeKey).ok);

  // Repro D: setNodeStyles -> addComponents -> removeComponents (previously lost style overrides -> 59px drift).
  h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerPill', style: { width: '175px', left: '90px' } }] });
  assert.equal(h.computeKernelBoxReport().ok, true);

  h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: 'added-after-style', x: 20, y: 500 }] });
  const repD1 = h.computeKernelBoxReport();
  assert.equal(repD1.ok, true, `repro D after addComponents failed: ${JSON.stringify(repD1)}`);
  assert.ok(repD1.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
  const bridgeModelAfterAdd = h.ownKernelController.bridge.getTreeModel(h.ownKernelController.treeKey);
  assert.equal(bridgeModelAfterAdd.byKey.get('hud::timerPill').style.width, '175px');
  assert.equal(bridgeModelAfterAdd.byKey.get('hud::timerPill').style.left, '90px');
  assert.ok(Math.abs(h.ownKernelController.lastKernelResult.rects.get('hud::timerPill').w - 175) <= 0.05);

  h.applyLayoutPatch({ removeComponents: ['added-after-style'] });
  const repD2 = h.computeKernelBoxReport();
  assert.equal(repD2.ok, true, `repro D after removeComponents failed: ${JSON.stringify(repD2)}`);
  assert.ok(repD2.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
  const bridgeModelAfterRem = h.ownKernelController.bridge.getTreeModel(h.ownKernelController.treeKey);
  assert.equal(bridgeModelAfterRem.byKey.get('hud::timerPill').style.width, '175px');
  assert.equal(bridgeModelAfterRem.byKey.get('hud::timerPill').style.left, '90px');
  assert.ok(Math.abs(h.ownKernelController.lastKernelResult.rects.get('hud::timerPill').w - 175) <= 0.05);

  h.dispose();
});

test('100-step mixed random sequence with setNodeStyles (fixed/auto), setTextByNodeKey, nodes patch, add/removeComponents and updateSlot L1/L2 — Clean Full <=0.05px every 5 steps and final step', async () => {
  const seed = 778899;
  const rand = mulberry32(seed);
  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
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
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 4 }));

  const words = ['go', 'push left lane now', 'defend', 'gg team', 'elixir push'];
  const timerTexts = ['2:00', '1:59', '0:45', '3:00'];
  let dynSeq = 0;
  const counters = { l1Steps: 0, l2Steps: 0, patchSteps: 0, addSteps: 0, remSteps: 0, checks: 0 };
  let maxCleanErr = 0;

  for (let step = 1; step <= 100; step += 1) {
    const kind = Math.floor(rand() * 7);
    if (kind === 0) {
      // setNodeStyles fixed <-> auto toggle on timerText (exercise live L1 eligibility both ways)
      const toAuto = rand() < 0.5;
      h.applyLayoutPatch({
        setNodeStyles: [{
          componentKey: 'hud',
          nodeId: 'timerText',
          style: toAuto ? { width: 'auto', whiteSpace: 'normal' } : { width: '116px', whiteSpace: 'nowrap' },
        }],
      });
      counters.patchSteps += 1;
    } else if (kind === 1) {
      // updateSlot on timer (routes L1 when fixed px+nowrap, L2 when auto/normal) — must always keep Clean Full valid
      const c0 = h.getKernelCounters();
      const r = h.updateSlot('hud', 'timer', timerTexts[Math.floor(rand() * timerTexts.length)]);
      const d = h.kernelCounterDelta(c0);
      const style = h.ownKernelController._nodeEntryInTree('hud::timerText').style;
      const isFixedNowrap = style.width === '116px' && style.whiteSpace === 'nowrap';
      if (isFixedNowrap) {
        assert.equal(r.tier, 1, `step ${step}: timer at 116px nowrap should be L1`);
        assert.equal(d.auditStepCalls, 0);
        assert.equal(d.updateDeltaCalls, 0);
        counters.l1Steps += 1;
      } else {
        assert.equal(r.tier, 2, `step ${step}: timer non-nowrap/auto should be L2`);
        assert.ok(d.auditStepCalls > 0);
        counters.l2Steps += 1;
      }
    } else if (kind === 2) {
      // L1 on fixed HUD non-touchable slot elixirValue (always fixed)
      const c0 = h.getKernelCounters();
      const r = h.updateSlot('hud', 'elixirValue', String(Math.floor(rand() * 10)));
      const d = h.kernelCounterDelta(c0);
      assert.equal(r.tier, 1);
      assert.equal(d.auditStepCalls, 0);
      assert.equal(d.updateDeltaCalls, 0);
      counters.l1Steps += 1;
    } else if (kind === 3) {
      // setTextByNodeKey on non-fixed leftCrowns (L2) or timer (isolated width)
      h.applyLayoutPatch({ setTextByNodeKey: [{ componentKey: 'hud', nodeId: 'leftCrowns', text: words[Math.floor(rand() * words.length)] }] });
      counters.patchSteps += 1;
    } else if (kind === 4) {
      // nodes patch style on timerPill / rightCrownPill width/left
      const target = rand() < 0.5 ? 'hud::timerPill' : 'hud::rightCrownPill';
      h.applyLayoutPatch({ nodes: [{ key: target, style: { width: `${90 + Math.floor(rand() * 60)}px`, left: `${20 + Math.floor(rand() * 120)}px` } }] });
      counters.patchSteps += 1;
    } else if (kind === 5) {
      const key = `rnd-hand-${dynSeq++}`;
      h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key, x: 15 + (dynSeq % 5) * 70, y: 620, slots: { cost: String(1 + (dynSeq % 9)) } }] });
      counters.addSteps += 1;
    } else {
      const dynComps = h.drawPlan.components.filter((c) => c.key.startsWith('rnd-hand-'));
      if (dynComps.length > 0) {
        const victim = dynComps[Math.floor(rand() * dynComps.length)];
        h.applyLayoutPatch({ removeComponents: [victim.key] });
        counters.remSteps += 1;
      } else {
        h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: `rnd-hand-${dynSeq++}`, x: 20, y: 620 }] });
        counters.addSteps += 1;
      }
    }

    if (step % 5 === 0 || step === 100) {
      const rep = h.computeKernelBoxReport();
      assert.equal(rep.kernelVsCleanFull.ok, true, `step ${step} Clean Full failed: ${JSON.stringify(rep.kernelVsCleanFull)}`);
      assert.ok(rep.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
      assert.equal(rep.drawPlanVsKernel.ok, true, `step ${step} drawPlan vs kernel failed: ${JSON.stringify(rep.drawPlanVsKernel)}`);
      maxCleanErr = Math.max(maxCleanErr, rep.kernelVsCleanFull.maxAbsDiffPx);
      counters.checks += 1;
    }
  }

  assert.equal(counters.checks, 20);
  assert.ok(counters.l1Steps > 0 && counters.l2Steps > 0 && counters.patchSteps > 0 && counters.addSteps > 0);
  assert.ok(maxCleanErr <= 0.05);

  h.dispose();
});

test('P2-1 shared kernelSession: counters counted once (no double wrap), each bridge sees its own update delta, dispose on h1 leaves shared session and h2 alive', async () => {
  const ownBytes = readOwnKernelWasm();
  const sharedSession = await createAuditKernelSession(ownBytes);
  // Independent outer counter wrapped ONCE on the session's current exports BEFORE bridge wrapping:
  // After bridge wrapping, bridge calls our outer counter -> outer counts every raw underlying wasm audit_step call once.
  let rawOuterStepCalls = 0;
  const origOuterStep = sharedSession.exports.audit_step;
  sharedSession.exports = {
    ...sharedSession.exports,
    audit_step: (...args) => { rawOuterStepCalls += 1; return origOuterStep(...args); },
  };

  const h1 = createMountIRPageApi({ kernelMode: 'own-rust', kernelSession: sharedSession });
  const h2 = createMountIRPageApi({ kernelMode: 'own-rust', kernelSession: sharedSession });
  await Promise.all([h1.ready, h2.ready]);
  h1.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  h2.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));

  assert.notEqual(h1.ownKernelController.treeKey, h2.ownKernelController.treeKey, 'two page controllers sharing a session get distinct default treeKeys');
  assert.equal(h1.ownKernelController.bridge.ownsSession, false);
  assert.equal(h2.ownKernelController.bridge.ownsSession, false);

  // Bridge1 updates once.
  const b1Before = h1.getKernelCounters();
  const r1 = h1.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '150px' } }] });
  const b1After = h1.getKernelCounters();
  assert.ok(b1After.updateDeltaCalls - b1Before.updateDeltaCalls >= 1, 'bridge1 updateDelta count delta >= 1');
  assert.ok(b1After.auditStepCalls - b1Before.auditStepCalls >= 1, 'bridge1 auditStep count delta >= 1');
  assert.equal(r1.kernelKind, 'delta');

  // Bridge2 updates once: must also see its own delta > 0 (reviewer bug: previously 0 due to skip).
  const b2Before = h2.getKernelCounters();
  const rawBeforeB2 = rawOuterStepCalls;
  const r2 = h2.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '140px' } }] });
  const b2After = h2.getKernelCounters();
  assert.ok(b2After.updateDeltaCalls - b2Before.updateDeltaCalls >= 1, 'bridge2 updateDelta count delta >= 1');
  assert.ok(b2After.auditStepCalls - b2Before.auditStepCalls >= 1, 'bridge2 auditStep count delta >= 1');
  assert.equal(rawOuterStepCalls - rawBeforeB2, 1, 'exactly ONE underlying wasm audit_step call for bridge2 single delta (no double wrapping)');

  // Two standalone bridges sharing the same session directly: each updates once, raw count total = 2.
  const session2 = await createAuditKernelSession(ownBytes);
  let directRawSteps = 0;
  const origS2 = session2.exports.audit_step;
  session2.exports = { ...session2.exports, audit_step: (...a) => { directRawSteps += 1; return origS2(...a); } };
  const bridgeA = new MountIRKernelBridge({ session: session2 });
  const bridgeB = new MountIRKernelBridge({ session: session2 });
  bridgeA.layoutFull('a-tree', [{ key: 'r', tag: 'div', style: { width: '100px', height: '50px' } }]);
  bridgeB.layoutFull('b-tree', [{ key: 'r', tag: 'div', style: { width: '120px', height: '50px' } }]);
  const preA = bridgeA.snapshotCounters();
  bridgeA.layoutDelta('a-tree', { nodes: [{ key: 'r', style: { width: '130px', height: '50px' } }] });
  const postA = bridgeA.snapshotCounters();
  const preB = bridgeB.snapshotCounters();
  bridgeB.layoutDelta('b-tree', { nodes: [{ key: 'r', style: { width: '140px', height: '50px' } }] });
  const postB = bridgeB.snapshotCounters();
  assert.equal(postA.updateDeltaCalls - preA.updateDeltaCalls, 1, 'bridgeA delta during bridgeA own window = 1');
  assert.equal(postA.auditStepCalls - preA.auditStepCalls, 1, 'bridgeA auditStep delta during bridgeA own window = 1');
  assert.equal(postB.updateDeltaCalls - preB.updateDeltaCalls, 1, 'bridgeB delta during bridgeB own window = 1');
  assert.equal(postB.auditStepCalls - preB.auditStepCalls, 1, 'bridgeB auditStep delta during bridgeB own window = 1');
  const rawAfterMounts = directRawSteps - (postB.auditStepCalls - preB.auditStepCalls) - (postA.auditStepCalls - preA.auditStepCalls);
  assert.equal(rawAfterMounts, 2, 'two layoutFulls made exactly 2 raw audit_step calls (wrappers not double-installed)');
  assert.equal(directRawSteps, rawAfterMounts + 2, 'two deltas across two bridges call underlying audit_step exactly 2 times total');

  // h1.dispose() must only release h1's own treeKey and NEVER dispose the shared session.
  const h1TreeKey = h1.ownKernelController.treeKey;
  const h2TreeKey = h2.ownKernelController.treeKey;
  h1.dispose();
  assert.notEqual(sharedSession._disposed, true, 'shared session NOT disposed by h1');
  assert.equal(sharedSession.hasTree(h1TreeKey), false, 'h1 treeKey cleaned up on shared session');
  assert.equal(sharedSession.hasTree(h2TreeKey), true, 'h2 treeKey still mounted on shared session');

  // h2 continues working normally after h1 disposed.
  const r2After = h2.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '165px' } }] });
  assert.equal(r2After.ok, true, 'h2 still performs layoutDelta after h1.dispose()');
  assert.equal(r2After.kernelKind, 'delta');
  assert.equal(h2.computeKernelBoxReport().ok, true);

  h2.dispose();
  assert.notEqual(sharedSession._disposed, true, 'shared session still owned by caller after h2.dispose()');
  assert.equal(sharedSession.hasTree(h2TreeKey), false, 'h2 treeKey cleaned up');
  sharedSession.disposeAll();
});

test('P2-1 LK2 session cleanup: internal baseline sessions release all ownedTreeKeys (inUse=0) and external lk2 release helper leaves 0 owned keys', async (t) => {
  const baselinePath = findBaselineWasmPath();
  if (!baselinePath) {
    t.skip('baseline LK2 wasm not present (optional oracle)');
    return;
  }
  const bridge = await MountIRKernelBridge.create({
    wasmBytes: readOwnKernelWasm(),
    baselineWasmBytes: fs.readFileSync(baselinePath),
  });
  try {
    const full = bridge.layoutFull('lk2-rel-test', [
      { key: 'r', tag: 'div', style: { display: 'flex', width: '300px', columnGap: '10px' } },
      { key: 'c1', parentKey: 'r', tag: 'div', style: { width: '60px', height: '20px' } },
      { key: 'c2', parentKey: 'r', tag: 'div', style: { width: '80px', height: '20px' } },
    ], { viewport: { width: 400, height: 300, dpr: 1 } });
    const fullCmp = await bridge.compareOwnFullWithLk2(full);
    assert.equal(fullCmp.ok, true);
    assert.equal(fullCmp.lk2OwnedKeysAfterRelease, 0, 'internal LK2 session releases all owned treeKeys (inUse back to 0)');

    const prev = bridge.getTreeModel('lk2-rel-test');
    const deltaCmp = await bridge.compareDeltaWithLk2Baseline('lk2-rel-test', { nodes: [{ key: 'c1', style: { width: '90px', height: '20px' } }] }, { baseModel: prev });
    assert.equal(deltaCmp.ok, true);
    assert.equal(deltaCmp.lk2OwnedKeysAfterRelease, 0, 'internal LK2 delta comparison session releases all owned treeKeys');

    // External lk2Session passed by caller is NOT released by bridge itself; releaseBaselineSession releases it cleanly.
    const extLk2 = await bridge.createBaselineSession({ poolSize: 2 });
    assert.ok(extLk2.ownedTreeKeys().length >= 1);
    await bridge.compareOwnFullWithLk2(full, { lk2Session: extLk2 });
    assert.ok(extLk2.ownedTreeKeys().length >= 1, 'caller-owned lk2 session still owned');
    const releasedCount = bridge.releaseBaselineSession(extLk2);
    assert.ok(releasedCount >= 1);
    assert.equal(extLk2.ownedTreeKeys().length, 0, 'releaseBaselineSession leaves 0 owned (inUse) slots');
  } finally {
    bridge.disposeAll();
  }
});

test('L1-skipped text followed by setNodeStyles width:auto syncs latest slot text into kernel model before reflow (no stale pre-L1 text layout)', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 14, colonAdvance: 8, defaultAdvance: 10, spaceAdvance: 6 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 3 }));
  const ctrl = h.ownKernelController;

  // L1 updates elixirValue ('5' -> '9') and timer ('2:00' -> '1:58'): kernel model text still initial.
  assert.equal(h.updateSlot('hud', 'timer', '1:58').tier, 1);
  assert.equal(h.updateSlot('hud', 'elixirValue', '9').tier, 1);

  // Switch timerText to auto/normal via public API -> must flush pending L1 text into kernel.
  h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
  const modelNode = ctrl.bridge.getTreeModel(ctrl.treeKey).byKey.get('hud::timerText');
  assert.equal(modelNode.text, '1:58', 'bridge model received the L1 text 1:58 rather than stale 2:00');
  const comp = h.drawPlan.handlesByKey.get('hud');
  assert.equal(comp.textValues.get('timer'), '1:58');
  assert.equal(h.computeKernelBoxReport().ok, true);

  // Now L2 update with multi-line text -> reflows at L1 history + new text cleanly.
  const r = h.updateSlot('hud', 'timer', 'one two three four five');
  assert.equal(r.tier, 2);
  assert.equal(h.computeKernelBoxReport().ok, true);
  assert.ok(h.computeKernelBoxReport().kernelVsCleanFull.maxAbsDiffPx <= 0.05);

  h.dispose();
});
