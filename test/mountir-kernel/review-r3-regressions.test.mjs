import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createHudBundle, createHandCardTemplateWithSlots, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { glyphSlotIndex } from '../../prototypes/mountir/text-atlas.mjs';
import { V_FLOATS, V_OFFSETS } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { findBaselineWasmPath, mulberry32, readOwnKernelWasm } from './helpers.mjs';

const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;

function expectedGlyphCodes(text, maxChars) {
  const out = [];
  const str = String(text);
  for (let i = 0, cursor = 0; i < maxChars; i += 1) {
    while (cursor < str.length && glyphSlotIndex(str.charCodeAt(cursor)) < 0) cursor += 1;
    if (cursor >= str.length) out.push(-1);
    else { out.push(glyphSlotIndex(str.charCodeAt(cursor))); cursor += 1; }
  }
  return out;
}

function getPoolGlyphCodes(plan, compKey, nodeId) {
  const comp = plan.handlesByKey.get(compKey);
  if (!comp) return null;
  const parts = (comp.nodeParts.get(nodeId) || []).filter((p) => p.kindLabel === 'glyph');
  return parts.map((p) => plan.pool.slotF32[p.poolSlot * V_FLOATS + AUX0_FLOAT]);
}

function getSlotTextSlotIndex(ctrl, comp, slotName) {
  return ctrl.runtime.registry.get(comp.templateId).slotMap.get(slotName).index;
}

test('Test A (R3 P1-1 repro): L1 timer=8:45 survives 4 unrelated public patches (setNodeStyles root, nodes style, setTextByNodeKey on other text, ops:SetStyle) with zero rollback of text/slotText/contentId/AUX0; explicit text wins over L1 cache', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const ctrl = h.ownKernelController;
  const plan = h.drawPlan;
  const comp = plan.handlesByKey.get('hud');
  const timerSlotIdx = getSlotTextSlotIndex(ctrl, comp, 'timer');
  const record = ctrl.runtime.store._requireRecord(comp.handle);
  const rtSlot = ctrl.runtime.registry.get(comp.templateId).slotMap.get('timer');
  const nodeMeta = ctrl.tree.nodeMeta.get('hud::timerText');
  const expectedAux845 = expectedGlyphCodes('8:45', nodeMeta.compiledNode.maxChars);

  const rL1 = h.updateSlot('hud', 'timer', '8:45');
  assert.equal(rL1.tier, 1);
  const l1ContentId = record.views.u32[rtSlot.contentFieldIndex];
  assert.ok(typeof l1ContentId === 'number' && l1ContentId > 1 && l1ContentId === ctrl.runtime.contentIntern.get('8:45'), `L1 interned new contentId ${l1ContentId}`);
  assert.deepEqual(getPoolGlyphCodes(plan, 'hud', 'timerText'), expectedAux845);

  const fourUnrelatedPatches = [
    { label: 'setNodeStyles root left:10', touchesOtherTextSlot: false, apply: () => h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: null, style: { left: '10px' } }] }) },
    { label: 'nodes timerPill left:80', touchesOtherTextSlot: false, apply: () => h.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { left: '80px' } }] }) },
    { label: 'setTextByNodeKey leftCrownText=12', touchesOtherTextSlot: true, apply: () => h.applyLayoutPatch({ setTextByNodeKey: [{ componentKey: 'hud', nodeId: 'leftCrownText', text: '12' }] }) },
    { label: 'ops:SetStyle timerPill left:80', touchesOtherTextSlot: false, apply: () => h.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerPill', style: { left: '80px' } }] }) },
  ];

  for (const p of fourUnrelatedPatches) {
    const contentBefore = record.views.u32[rtSlot.contentFieldIndex];
    p.apply();
    assert.equal(comp.textValues.get('timer'), '8:45', `${p.label}: comp.textValues timer stays 8:45`);
    assert.equal(record.slotText[timerSlotIdx], '8:45', `${p.label}: record.slotText timer stays 8:45`);
    assert.notEqual(record.views.u32[rtSlot.contentFieldIndex], 1, `${p.label}: content field never rolls back to initial 1`);
    if (!p.touchesOtherTextSlot) {
      // M35 template-compiler binds all text slots to the conventional shared 'content' u32 field;
      // for non-text patches that field must NOT be touched at all.
      assert.equal(record.views.u32[rtSlot.contentFieldIndex], contentBefore, `${p.label}: u32 content field unchanged across non-text patch`);
    } else {
      // When leftCrownText is explicitly written, shared content field holds leftCrownText's contentId ('12'),
      // NOT timer's (never rolled back to an initial contentId for '2:00').
      assert.equal(record.views.u32[rtSlot.contentFieldIndex], ctrl.runtime.contentIntern.get('12'), `${p.label}: u32 content field holds the explicitly patched slot's contentId`);
    }
    assert.deepEqual(getPoolGlyphCodes(plan, 'hud', 'timerText'), expectedAux845, `${p.label}: pool AUX0 stays 8:45 glyphs`);
    const modelTimer = ctrl.bridge.getTreeModel(ctrl.treeKey).byKey.get('hud::timerText');
    const modelText = modelTimer.text !== undefined ? modelTimer.text : (modelTimer.textBundle ? modelTimer.textBundle.text : '');
    assert.equal(modelText, '8:45', `${p.label}: bridge model timer text is synced to 8:45`);
  }

  // After patch c), leftCrownText actually became '12' and stayed '12'.
  const leftMeta = ctrl.tree.nodeMeta.get('hud::leftCrownText');
  assert.equal(comp.textValues.get(leftMeta.slotName), '12', 'leftCrownText did become 12');
  assert.deepEqual(getPoolGlyphCodes(plan, 'hud', 'leftCrownText'), expectedGlyphCodes('12', leftMeta.compiledNode.maxChars));

  // Same-patch explicit text overrides pending L1 cache: timer L1=8:45 then explicit patch timer='5:00' -> '5:00'.
  h.applyLayoutPatch({ setTextByNodeKey: [{ componentKey: 'hud', nodeId: 'timerText', text: '5:00' }], setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerPill', style: { left: '82px' } }] });
  assert.equal(comp.textValues.get('timer'), '5:00', 'explicit text in same patch takes precedence over pending L1 cache');
  assert.deepEqual(getPoolGlyphCodes(plan, 'hud', 'timerText'), expectedGlyphCodes('5:00', nodeMeta.compiledNode.maxChars));

  // Also test ops:SetText explicit wins over pending L1 cache in same patch with ops:SetStyle.
  h.updateSlot('hud', 'timer', '1:11');
  h.applyLayoutPatch({ ops: [{ op: 'SetText', key: 'hud::timerText', text: '4:20' }, { op: 'SetStyle', key: 'hud::timerPill', style: { width: '116px' } }] });
  assert.equal(comp.textValues.get('timer'), '4:20', 'ops:SetText explicit wins over L1 cache');
  assert.deepEqual(getPoolGlyphCodes(plan, 'hud', 'timerText'), expectedGlyphCodes('4:20', nodeMeta.compiledNode.maxChars));

  assert.equal(h.computeKernelBoxReport().ok, true);
  h.dispose();
});

test('Test B (R3 P1-2 repro): L1 timer=9:99 then ops:SetStyle on timerText (width:auto or left:50px) syncs model text and keeps slot/AUX0 at 9:99, next updateSlot goes L2 when auto with Clean Full <=0.05px', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const ctrl = h.ownKernelController;
  const comp = h.drawPlan.handlesByKey.get('hud');
  const record = ctrl.runtime.store._requireRecord(comp.handle);
  const rtSlot = ctrl.runtime.registry.get(comp.templateId).slotMap.get('timer');
  const nodeMeta = ctrl.tree.nodeMeta.get('hud::timerText');
  const expectedAUX999 = expectedGlyphCodes('9:99', nodeMeta.compiledNode.maxChars);

  // Variant 1: L1 timer='9:99' -> ops:SetStyle { left: '50px' }
  const l1a = h.updateSlot('hud', 'timer', '9:99');
  assert.equal(l1a.tier, 1);
  const c0 = h.getKernelCounters();
  h.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { left: '50px' } }] });
  const c1 = h.getKernelCounters();
  assert.ok(c1.updateDeltaCalls - c0.updateDeltaCalls === 1, 'patch performed exactly 1 updateDelta (no extra call for pending text)');
  assert.equal(ctrl.bridge.getTreeModel(ctrl.treeKey).byKey.get('hud::timerText').text, '9:99', 'bridge model text is 9:99 after ops:SetStyle');
  assert.equal(comp.textValues.get('timer'), '9:99');
  assert.equal(record.slotText[rtSlot.index], '9:99');
  assert.deepEqual(getPoolGlyphCodes(h.drawPlan, 'hud', 'timerText'), expectedAUX999, 'AUX0 stays 9:99 (not [18,26,16,16])');

  // Variant 2: ops:SetStyle { width: 'auto', whiteSpace: 'normal' } then updateSlot -> L2 + Clean Full <=0.05px
  h.updateSlot('hud', 'timer', '9:99');
  h.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
  assert.equal(ctrl.bridge.getTreeModel(ctrl.treeKey).byKey.get('hud::timerText').text, '9:99', 'model text still 9:99 after switching to auto');
  assert.equal(comp.textValues.get('timer'), '9:99');
  assert.equal(record.slotText[rtSlot.index], '9:99');
  assert.deepEqual(getPoolGlyphCodes(h.drawPlan, 'hud', 'timerText'), expectedAUX999);

  const l2Next = h.updateSlot('hud', 'timer', 'next label text wraps');
  assert.equal(l2Next.tier, 2, 'after width:auto next updateSlot routes to L2');
  assert.ok(l2Next.kernelUpdateDeltaDelta > 0);
  const rep = h.computeKernelBoxReport();
  assert.equal(rep.kernelVsCleanFull.ok, true);
  assert.ok(rep.kernelVsCleanFull.maxAbsDiffPx <= 0.05);

  h.dispose();
});

test('Test C: >=100-step random mix of updateSlot L1/L2 and unrelated setNodeStyles/nodes/ops:SetStyle/add/removeComponents — text values, slotText, contentId consistency and pool glyph codes checked EVERY step alongside Clean Full <=0.05px (LK2 oracle optional)', async (t) => {
  const baselinePath = findBaselineWasmPath();
  if (!baselinePath) {
    t.skip('baseline LK2 wasm not present (optional oracle)');
    return;
  }
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 13, colonAdvance: 7, defaultAdvance: 11, spaceAdvance: 6 });
  const seed = 31415926;
  const rand = mulberry32(seed);
  const h = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: tp,
    baselineWasmBytes: fs.readFileSync(baselinePath),
  });
  await h.ready;
  h.mountIR(createHudBundle(), buildHudInstances({ handCount: 3 }));
  const plan = h.drawPlan;
  const ctrl = h.ownKernelController;

  // Independent caller-owned expected text map keyed by `${compKey}::${slotName}` -> text.
  // Updated ONLY from the inputs WE pass into updateSlot / explicit patch text / initial mount (never read back from runtime).
  const expectedTextBySlot = new Map();
  for (const comp of plan.components) {
    for (const sd of comp.compiled.slots) {
      if (sd.type === 'text') expectedTextBySlot.set(`${comp.key}::${sd.name}`, String(sd.initialValue || ''));
    }
  }

  const timerPool = ['2:00', '8:45', '9:99', '1:23', '0:07', '3:59'];
  const words = ['go now', 'push left', 'all in mid lane', 'defend', 'gg wp', 'elixir full'];
  let dynId = 0;
  let maxCleanErr = 0;
  let maxLk2StepChecks = 0;

  for (let step = 1; step <= 120; step += 1) {
    const kind = Math.floor(rand() * 8);
    if (kind === 0 || kind === 1) {
      // updateSlot on a random text slot
      const slotChoices = [
        ['hud', 'timer'],
        ['hud', 'elixirValue'],
        ['hud', 'leftCrowns'],
        ['hud', 'rightCrowns'],
      ];
      const handComps = plan.components.filter((c) => c.templateName === 'handCard');
      if (handComps.length > 0) {
        const hc = handComps[Math.floor(rand() * handComps.length)];
        slotChoices.push([hc.key, 'cost'], [hc.key, 'level']);
      }
      const [ck, sk] = slotChoices[Math.floor(rand() * slotChoices.length)];
      const nodeKey = `${ck}::${plan.handlesByKey.get(ck).bindings.get(sk).node.id}`;
      const modelStyle = ctrl.bridge.getTreeModel(ctrl.treeKey).byKey.get(nodeKey).style;
      const isFixedNowrap = /^\d+(?:\.\d+)?px$/.test(String(modelStyle.width || '')) && String(modelStyle.whiteSpace || '').toLowerCase() === 'nowrap';
      const nextVal = sk === 'timer' ? timerPool[Math.floor(rand() * timerPool.length)]
        : (sk === 'leftCrowns' || sk === 'rightCrowns') ? (isFixedNowrap ? timerPool[Math.floor(rand() * timerPool.length)] : words[Math.floor(rand() * words.length)])
        : String(1 + Math.floor(rand() * 19));
      const c0 = h.getKernelCounters();
      const r = h.updateSlot(ck, sk, nextVal);
      const d = h.kernelCounterDelta(c0);
      if (isFixedNowrap && (r.reason === 'ok' || r.reason === 'same-value')) {
        assert.equal(r.tier, 1);
        assert.equal(d.auditStepCalls, 0);
      } else {
        assert.equal(r.tier, 2, `step ${step}: non-fixed slot must be L2`);
        assert.ok(d.auditStepCalls > 0, `step ${step}: L2 must call audit_step`);
      }
      // Expected text: on L1 accepted always written; on L2 bridge.updateSlot also writes new text.
      expectedTextBySlot.set(`${ck}::${sk}`, nextVal);
    } else if (kind === 2) {
      // Unrelated setNodeStyles on non-text or timerPill (never touches text slots text except timerText style!)
      h.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hud', nodeId: 'timerPill', style: { left: `${100 + Math.floor(rand() * 40)}px`, width: `${100 + Math.floor(rand() * 30)}px` } }] });
    } else if (kind === 3) {
      // nodes style patch on rightCrownPill or timerText style (switching timerText width between auto and px, WITHOUT explicit text)
      const target = rand() < 0.5 ? 'hud::rightCrownPill' : 'hud::timerText';
      const style = target === 'hud::timerText'
        ? (rand() < 0.5 ? { width: 'auto', whiteSpace: 'normal' } : { width: '116px', whiteSpace: 'nowrap' })
        : { left: `${290 + Math.floor(rand() * 50)}px` };
      h.applyLayoutPatch({ nodes: [{ key: target, style }] });
    } else if (kind === 4) {
      // ops:SetStyle on timerText / leftCrownPill
      const key = rand() < 0.5 ? 'hud::timerText' : 'hud::leftCrownPill';
      const style = key === 'hud::timerText'
        ? (rand() < 0.5 ? { width: 'auto', whiteSpace: 'normal' } : { width: '116px', whiteSpace: 'nowrap' })
        : { top: `${12 + Math.floor(rand() * 20)}px` };
      h.applyLayoutPatch({ ops: [{ op: 'SetStyle', key, style }] });
    } else if (kind === 5) {
      // Explicit text patch on a random existing text node via setTextByNodeKey OR ops:SetText OR nodes.text
      const textEntries = Array.from(ctrl.tree.nodeMeta.values()).filter((m) => m.slotName && m.isText && plan.handlesByKey.has(m.compKey));
      const meta = textEntries[Math.floor(rand() * textEntries.length)];
      const cur = expectedTextBySlot.get(`${meta.compKey}::${meta.slotName}`) || '2:00';
      const pool = meta.slotName === 'timer' || meta.slotName === 'cost' || meta.slotName === 'level' ? timerPool : words;
      let nextText = pool[Math.floor(rand() * pool.length)];
      if (meta.slotName !== 'timer' && nextText.includes(':') && meta.compKey.startsWith('dyn-')) nextText = String(1 + Math.floor(rand() * 9));
      const mode = step % 3;
      if (mode === 0) h.applyLayoutPatch({ setTextByNodeKey: [{ nodeKey: meta.nodeKey, text: nextText }] });
      else if (mode === 1) h.applyLayoutPatch({ ops: [{ op: 'SetText', key: meta.nodeKey, text: nextText }] });
      else h.applyLayoutPatch({ nodes: [{ key: meta.nodeKey, text: nextText }] });
      expectedTextBySlot.set(`${meta.compKey}::${meta.slotName}`, nextText);
      void cur;
    } else if (kind === 6) {
      const key = `dyn-${dynId++}`;
      const initCost = String(1 + (dynId % 9));
      h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key, x: 15 + (dynId % 5) * 72, y: 620, slots: { cost: initCost } }] });
      expectedTextBySlot.set(`${key}::cost`, initCost);
      expectedTextBySlot.set(`${key}::level`, '11');
    } else {
      const dynComps = plan.components.filter((c) => c.key.startsWith('dyn-'));
      if (dynComps.length > 0) {
        const victim = dynComps[Math.floor(rand() * dynComps.length)];
        h.applyLayoutPatch({ removeComponents: [victim.key] });
        for (const k of Array.from(expectedTextBySlot.keys())) if (k.startsWith(`${victim.key}::`)) expectedTextBySlot.delete(k);
      } else {
        const key = `dyn-${dynId++}`;
        h.applyLayoutPatch({ addComponents: [{ template: 'handCard', key, x: 20, y: 620 }] });
        expectedTextBySlot.set(`${key}::cost`, '3');
        expectedTextBySlot.set(`${key}::level`, '11');
      }
    }

    // EVERY STEP strict oracle on TEXT CONTENT (not just box sizes):
    for (const comp of plan.components) {
      const record = ctrl.runtime.store._requireRecord(comp.handle);
      for (const sd of comp.compiled.slots) {
        if (sd.type !== 'text') continue;
        const expected = expectedTextBySlot.get(`${comp.key}::${sd.name}`);
        assert.equal(typeof expected, 'string', `tracked expected text exists for ${comp.key}::${sd.name}`);
        const rtSlot = ctrl.runtime.registry.get(comp.templateId).slotMap.get(sd.name);
        assert.equal(comp.textValues.get(sd.name), expected, `step ${step} ${comp.key}.${sd.name}: comp.textValues mismatch`);
        assert.equal(record.slotText[rtSlot.index], expected, `step ${step} ${comp.key}.${sd.name}: record.slotText mismatch`);
        // Content intern table consistency: the interned contentId for this slot's expected text exists and maps back.
        assert.ok(ctrl.runtime.contentIntern.has(expected), `step ${step} contentIntern has expected text '${expected}'`);
        const binding = comp.bindings.get(sd.name);
        if (!binding.prototypeTextBlock) {
          const actualCodes = getPoolGlyphCodes(plan, comp.key, sd.nodeId);
          const expCodes = expectedGlyphCodes(expected, binding.node.maxChars);
          assert.deepEqual(actualCodes, expCodes, `step ${step} ${comp.key}.${sd.name}: pool glyph AUX0 codes mismatch for text '${expected}'`);
        }
        // Bridge model text for the node must also equal expected (synced on every patch/L2, and on fixed-nowrap L1 after next patch).
        const modelNode = ctrl.bridge.getTreeModel(ctrl.treeKey).byKey.get(`${comp.key}::${binding.node.id}`);
        if (modelNode) {
          const mText = modelNode.text !== undefined ? String(modelNode.text) : (modelNode.textBundle ? String(modelNode.textBundle.text || '') : '');
          // For pure L1 updates model updates at next patch; whenever last action wasn't L1-only, model matches.
          if (kind !== 0 && kind !== 1) {
            assert.equal(mText, expected, `step ${step} ${comp.key}.${sd.name}: bridge model text must equal expected after non-L1 step`);
          }
        }
      }
    }

    const rep = h.computeKernelBoxReport();
    assert.equal(rep.kernelVsCleanFull.ok, true, `step ${step} Clean Full failed: ${JSON.stringify(rep.kernelVsCleanFull)}`);
    assert.ok(rep.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
    maxCleanErr = Math.max(maxCleanErr, rep.kernelVsCleanFull.maxAbsDiffPx);

    // Every 20 steps also cross-check against baseline LK2 full (real oracle verified present above).
    if (step % 20 === 0 || step === 120) {
      const lk = await ctrl.bridge.compareOwnFullWithLk2(ctrl.lastKernelResult);
      assert.equal(lk.ok, true, `step ${step} baseline LK2 comparison failed maxErr=${lk.maxAbsDiffPx}`);
      assert.ok(lk.maxAbsDiffPx <= 0.05);
      assert.equal(lk.lk2OwnedKeysAfterRelease, 0, 'LK2 session released all tree keys');
      maxLk2StepChecks += 1;
    }
  }

  assert.equal(maxLk2StepChecks, 6);
  assert.ok(maxCleanErr <= 0.05);
  void createHandCardTemplateWithSlots;
  h.dispose();
});
