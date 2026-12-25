import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createHudBundle, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { glyphSlotIndex } from '../../prototypes/mountir/text-atlas.mjs';
import { V_FLOATS, V_OFFSETS } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { createFragmentPipeline, createDomAdapter } from '../../src/fragment-pipeline/index.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const AIR1_PATH = new URL('../../reports/compiled-ir/bin/clash-royale.air1', import.meta.url);

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, spaceAdvance: 6 });
}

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

async function mountAir1Page() {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
    width: 800,
    height: 900,
  });
  await page.ready;
  page.mountIR(fs.readFileSync(AIR1_PATH), [
    { template: 'air1T0', key: 'air-0', x: 10, y: 20 },
    { template: 'air1T1', key: 'air-1', x: 290, y: 20 },
  ], { air1Options: { templateIndices: [0, 1] } });
  return { page, ctrl: page.ownKernelController };
}

test('M211 R4-1 own-rust progress node keeps kernel-solved box after style patch and progress slot update (red: template-box clobber in applyKernelDrawList / _writeProgressBinding)', async () => {
  const { page, ctrl } = await mountAir1Page();
  try {
    assert.equal(page.computeKernelBoxReport().ok, true);

    const patch = page.applyLayoutPatch({ nodes: [{ key: 'air-0::n7_detail-name', style: { width: '160px', left: '174px' } }] });
    assert.equal(patch.ok, true);
    assert.equal(patch.kernelKind, 'delta');
    const repAfterPatch = page.computeKernelBoxReport();
    assert.equal(repAfterPatch.ok, true, `after progress node style patch drawPlanVsKernel=${JSON.stringify(repAfterPatch.drawPlanVsKernel)}`);
    assert.ok(repAfterPatch.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
    assert.ok(repAfterPatch.drawPlanVsKernel.maxAbsDiffPx <= 0.05);

    const update = page.updateSlot('air-0', 'StyleSlot_0', 0.85);
    assert.equal(update.tier, 1);
    assert.equal(update.kernelCalled, false);
    const repAfterUpdate = page.computeKernelBoxReport();
    assert.equal(repAfterUpdate.ok, true, `after progress slot update drawPlanVsKernel=${JSON.stringify(repAfterUpdate.drawPlanVsKernel)}`);
    assert.ok(repAfterUpdate.kernelVsCleanFull.maxAbsDiffPx <= 0.05);
    assert.ok(repAfterUpdate.drawPlanVsKernel.maxAbsDiffPx <= 0.05);

    const comp = page.drawPlan.handlesByKey.get('air-0');
    const fillPart = comp.nodeParts.get('n7_detail-name').find((p) => p.kindLabel === 'fill');
    assert.ok(fillPart, 'progress fill part exists after kernel repack');
    const logical = page.drawPlan.getLogicalBoxes('air-0').find((b) => b.poolSlot === fillPart.poolSlot);
    assert.ok(logical, 'logical fill box found');
    const kernel = ctrl.lastKernelResult.rects.get('air-0::n7_detail-name');
    assert.deepEqual([kernel.x, kernel.y, kernel.w, kernel.h], [184, 222, 160, 24]);
    const expectedFillWidth = kernel.w * Math.fround(0.85);
    assert.ok(Math.abs(logical.rect[0] - kernel.x) <= 0.05, `fill x ${logical.rect[0]} vs ${kernel.x}`);
    assert.ok(Math.abs(logical.rect[1] - kernel.y) <= 0.05, `fill y ${logical.rect[1]} vs ${kernel.y}`);
    assert.ok(Math.abs((logical.rect[2] - logical.rect[0]) - expectedFillWidth) <= 0.05, `fill width ${logical.rect[2] - logical.rect[0]} vs ${expectedFillWidth}`);
    assert.ok(Math.abs((logical.rect[3] - logical.rect[1]) - kernel.h) <= 0.05, `fill height ${logical.rect[3] - logical.rect[1]} vs ${kernel.h}`);
  } finally {
    page.dispose();
  }
});

test('M211 R4-2 translateComponent syncs placement offset so drawPlanVsKernel and later kernel repacks keep the G0 translation (red: placement offset desync)', async () => {
  const { page, ctrl } = await mountAir1Page();
  try {
    const comp = page.drawPlan.handlesByKey.get('air-1');
    const partSlot = comp.nodeParts.get('n0_img_bg')[0].poolSlot;
    const before = page.drawPlan.getLogicalBoxes('air-1').find((b) => b.poolSlot === partSlot).rect.slice();

    const tr = ctrl.translateComponent('air-1', 0, -24);
    assert.equal(tr.tier, 1);
    assert.equal(comp.placement.offsetY, -24, 'translateComponent records the G0 offset on placement');
    const repTr = page.computeKernelBoxReport();
    assert.equal(repTr.ok, true, `after translate drawPlanVsKernel=${JSON.stringify(repTr.drawPlanVsKernel)}`);
    const afterTr = page.drawPlan.getLogicalBoxes('air-1').find((b) => b.poolSlot === partSlot).rect.slice();
    assert.ok(Math.abs((afterTr[1] - before[1]) - (-24)) <= 0.05, `logical shift ${afterTr[1] - before[1]}`);

    const patch = page.applyLayoutPatch({ nodes: [{ key: 'air-1::n0_img_bg', style: { left: '6px' } }] });
    assert.equal(patch.ok, true);
    assert.equal(patch.kernelKind, 'delta');
    assert.equal(comp.placement.offsetY, -24, 'offset survives kernel repack');
    const repPatch = page.computeKernelBoxReport();
    assert.equal(repPatch.ok, true, `after translate+repack drawPlanVsKernel=${JSON.stringify(repPatch.drawPlanVsKernel)}`);
    const kernel = ctrl.lastKernelResult.rects.get('air-1::n0_img_bg');
    const afterPatch = page.drawPlan.getLogicalBoxes('air-1').find((b) => b.poolSlot === partSlot).rect;
    assert.ok(Math.abs(afterPatch[0] - kernel.x) <= 0.05, `x ${afterPatch[0]} vs ${kernel.x}`);
    assert.ok(Math.abs(afterPatch[1] - (kernel.y - 24)) <= 0.05, `y ${afterPatch[1]} vs ${kernel.y - 24}`);
    assert.ok(Math.abs((afterPatch[3] - afterPatch[1]) - kernel.h) <= 0.05);

    const back = ctrl.translateComponent('air-1', 0, 0);
    assert.equal(back.tier, 1);
    assert.equal(comp.placement.offsetY, 0);
    assert.equal(page.computeKernelBoxReport().ok, true);
  } finally {
    page.dispose();
  }
});

test('M211 R4-3 post-dispose updateSlot/applyLayoutPatch/mountIR reject honestly instead of silently falling back to the prototype draw plan (red: silent fallback + misleading not-ready error)', async () => {
  const { page, ctrl } = await mountAir1Page();
  const session = ctrl.bridge.session;
  assert.equal(session.exports.audit_session_count() >>> 0, 1);
  page.dispose();
  assert.equal(session._disposed, true);
  assert.equal(session.exports.audit_session_count() >>> 0, 0, 'audit_session_count falls back to 0 after dispose');

  assert.throws(() => page.updateSlot('air-0', 'TextSlot_0', '12'), /disposed/);
  assert.throws(() => page.applyLayoutPatch({ nodes: [] }), /disposed/);
  assert.throws(() => page.mountIR(fs.readFileSync(AIR1_PATH), [{ template: 'air1T0', key: 'x' }], { air1Options: { templateIndices: [0] } }), /disposed/);
  assert.throws(() => ctrl.updateSlot('air-0', 'TextSlot_0', '12'), /disposed/);

  // Direct controller.dispose() leaves apiState.ownKernelController populated but disposed: page API must not fall back.
  const second = await mountAir1Page();
  const secondSession = second.ctrl.bridge.session;
  second.ctrl.dispose();
  assert.equal(secondSession._disposed, true);
  assert.equal(secondSession.exports.audit_session_count() >>> 0, 0);
  assert.throws(() => second.page.updateSlot('air-0', 'TextSlot_0', '12'), /disposed/);
  assert.throws(() => second.page.applyLayoutPatch({ nodes: [] }), /disposed/);
  assert.throws(() => second.page.mountIR(fs.readFileSync(AIR1_PATH), [{ template: 'air1T0', key: 'x' }], { air1Options: { templateIndices: [0] } }), /disposed/);
  second.page.dispose();
});

test('M211 R4-4 M98 fragment-pipeline L1 textOnly stays in sync with mountIR only when updateTextSlot routes to the own-rust controller (negative control proves unwired runtime executor desyncs)', async () => {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  await page.ready;
  page.mountIR(createHudBundle(), buildHudInstances({ handCount: 3 }));
  const ctrl = page.ownKernelController;
  const comp = page.drawPlan.handlesByKey.get('hud');
  const glyphCodes = () => comp.nodeParts.get('timerText')
    .filter((p) => p.kindLabel === 'glyph')
    .map((p) => page.drawPlan.pool.slotF32[p.poolSlot * V_FLOATS + V_OFFSETS.AUX0 / 4]);
  const expected200 = expectedGlyphCodes('2:00', 4);
  const expected159 = expectedGlyphCodes('1:59', 4);
  const expected845 = expectedGlyphCodes('8:45', 4);
  assert.deepEqual(glyphCodes(), expected200);

  // Negative control: the default M20 runtime.updateTextSlot executor reports L1 success but bypasses
  // mountIR's comp.textValues / draw-plan glyph AUX0 projection, leaving a silent desync.
  {
    const dom = createDomAdapter();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, runtime: page.runtime });
    pipe.registerFragmentHost('unwired', {
      rootNode: root,
      htmlInitial: '2:00',
      runtime: page.runtime,
      slots: { timer: { slotName: 'timer', handle: comp.handle, runtime: page.runtime, isFixedFrame: true, fixedFrameWidth: 116 } },
    });
    const decision = pipe.writeHtml('unwired', '1:59');
    assert.equal(decision.route, 'textOnly-l1');
    assert.equal(decision.tier, 1);
    assert.equal(comp.textValues.get('timer'), '2:00', 'unwired runtime executor bypasses mountIR comp.textValues');
    assert.deepEqual(glyphCodes(), expected200, 'unwired runtime executor bypasses mountIR draw-plan AUX0');
    assert.notDeepEqual(glyphCodes(), expected159);
  }

  // Wired executor routes through the own-rust controller: L1 accepted with zero kernel calls and
  // draw-plan/comp state updated in lockstep.
  {
    const dom = createDomAdapter();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, runtime: page.runtime });
    let execCalls = 0;
    pipe.registerFragmentHost('wired', {
      rootNode: root,
      htmlInitial: '2:00',
      runtime: page.runtime,
      slots: {
        timer: {
          slotName: 'timer',
          handle: comp.handle,
          runtime: page.runtime,
          isFixedFrame: true,
          fixedFrameWidth: 116,
          updateTextSlot: (rt, handle, slotName, text) => {
            execCalls += 1;
            return ctrl.updateSlot(handle, slotName, text);
          },
        },
      },
    });
    const c0 = ctrl.getKernelCounters();
    const decision = pipe.writeHtml('wired', '8:45');
    const delta = ctrl.kernelCounterDelta(c0);
    assert.equal(decision.route, 'textOnly-l1');
    assert.equal(decision.tier, 1);
    assert.equal(execCalls, 1);
    assert.equal(delta.updateDeltaCalls, 0, 'wired L1 path makes zero JS updateDelta calls');
    assert.equal(delta.auditStepCalls, 0, 'wired L1 path makes zero wasm audit_step calls');
    assert.equal(comp.textValues.get('timer'), '8:45');
    assert.deepEqual(glyphCodes(), expected845);
    assert.equal(page.computeKernelBoxReport().ok, true);
  }

  page.dispose();
});
