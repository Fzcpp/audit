import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline } from '../../src/fragment-pipeline/pipeline.mjs';
import { createTestDom, assertDomMatchesHtml } from './helpers.mjs';

test('M77 canUseL1Text hook + onTextSlotPatch hook drive textOnly-l1 without kernel/layout delta', () => {
  const dom = createTestDom();
  const root = dom.createElement('span');
  const l1Patches = [];
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '1234',
    canUseL1Text: ({ nextText }) => nextText.length <= 4,
    onTextSlotPatch: (slotInfo, patch) => {
      l1Patches.push({ text: patch.text, slotName: patch.slotName });
      return { tier: 1, reason: 'hook-ok' };
    },
  });

  const r1 = pipe.writeHtml('h', '5678');
  assert.equal(r1.route, 'textOnly-l1');
  assert.equal(r1.slotDetails.length, 1);
  assert.equal(l1Patches.length, 1);
  assert.equal(l1Patches[0].text, '5678');

  // Next text exceeds predicate length -> falls through to textOnly-l2 and invokes onL2TextUpdate.
  const l2Texts = [];
  const r2 = pipe.writeHtml('h', '123456789', {
    onL2TextUpdate: (hostId, slotInfo, text) => l2Texts.push({ hostId, text }),
  });
  assert.equal(r2.route, 'textOnly-l2');
  assert.equal(l2Texts.length, 1);
  assert.equal(l2Texts[0].text, '123456789');
  assert.equal(pipe.getHostStats('h').kernelStepCalls, 0);
  assert.equal(pipe.getHostStats('h').l2DeltaTriggers, 1, 'only L2 path triggered layout delta');
  assertDomMatchesHtml(dom, root, '123456789');

  // lastDecision shape contract:
  const d = pipe.lastDecision('h');
  for (const key of ['route', 'reasons', 'slotDetails']) assert.ok(Object.prototype.hasOwnProperty.call(d, key));
  assert.ok(Array.isArray(d.reasons));
  assert.ok(Array.isArray(d.slotDetails));
});

test('patch-slots with mixed fixed-frame and non-isolated text slots plus class emits accurate slotDetails', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const initial = '<div class="card"><span class="cost">3</span><span class="name">骑士</span></div>';
  const next = '<div class="card active"><span class="cost">5</span><span class="name">骑士王</span></div>';
  // Real L1 executor via injected updateTextSlot + onTextSlotPatch recording L1 writes explicitly.
  const l1HookWrites = [];
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: initial,
    knownTemplates: ['<div class="card ${state}"><span class="cost">${cost}</span><span class="name">${name}</span></div>'],
    onTextSlotPatch: (slotInfo, patch) => {
      l1HookWrites.push({ slotName: patch.slotName, text: patch.text });
      return { tier: 1, reason: 'recorded-ir-write' };
    },
    slots: {
      cost: { slotName: 'cost', isFixedFrame: true, fixedFrameWidth: 48, path: '/div[0]/span[0]/#text[0]' },
      name: { slotName: 'name', isFixedFrame: false, path: '/div[0]/span[1]/#text[0]' },
    },
  });
  const l2Texts = [];
  const r = pipe.writeHtml('h', next, {
    onL2TextUpdate: (hostId, slotInfo, text) => l2Texts.push(text),
  });
  assert.equal(l1HookWrites.length, 1, 'L1 hook actually invoked once for cost');
  assert.equal(l1HookWrites[0].text, '5');
  assert.equal(r.route, 'slot-l2-text');
  assert.equal(l2Texts.length, 1);
  assert.equal(l2Texts[0], '骑士王');
  assert.equal(r.counts.l1Ops, 1);
  assert.equal(r.counts.l2TextOps, 1);
  assert.equal(r.counts.attrOps, 1);
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 1);
  assert.equal(pipe.getHostStats('h').planReconcileCalls, 0);
  assert.equal(pipe.getHostStats('h').innerHtmlFullWrites, 0);
  assertDomMatchesHtml(dom, root, next);
});
