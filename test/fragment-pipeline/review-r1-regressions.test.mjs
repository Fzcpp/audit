import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline, collectLiveDomSlots } from '../../src/fragment-pipeline/pipeline.mjs';
import { applyPlanOps } from '../../src/fragment-pipeline/dom-adapter.mjs';
import { classifyFragmentUpdate } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackPolicy } from '../../src/fallback-policy/index.mjs';
import { createTestDom, assertDomMatchesHtml } from './helpers.mjs';

const ITEM_TPL = '<li class="row" data-key="${id}"><span>${t}</span></li>';
const LIST_TPL = {
  html: '<ul class="list">${items}</ul>',
  fragments: { items: { itemTemplate: ITEM_TPL, key: 'id' } },
};

const liHtml = (items) => `<ul class="list">${items.map(([k, label]) => `<li class="row" data-key="${k}"><span>${label}</span></li>`).join('')}</ul>`;

function collectLiByKey(rootNode) {
  const map = new Map();
  const ul = rootNode._children[0];
  if (!ul) return map;
  for (const li of ul._children) {
    if (li.nodeType === 1) map.set(li.attrs['data-key'], li);
  }
  return map;
}

function assertParentLinksIntact(rootNode) {
  const visit = (node) => {
    const kids = node._children || [];
    const seen = new Set();
    for (const kid of kids) {
      assert.equal(seen.has(kid), false, 'no duplicate node reference in same parent children list');
      seen.add(kid);
      assert.equal(kid.parentNode, node, 'child.parentNode === parent');
      assert.equal(kid.parentElement, node, 'child.parentElement === parent');
      visit(kid);
    }
  };
  visit(rootNode);
}

function makeFixedTextM20({ fixedFrameWidth = 48, advanceWidth = 16 } = {}) {
  const rt = createRuntime({
    templates: [{
      templateId: 'm20.card',
      componentShapeKey: 'cs-m20-card',
      skeletonElementCount: 3,
      fields: [
        { name: 'labelW', type: 'f32', default: advanceWidth, byteOffset: 0 },
        { name: 'costW', type: 'f32', default: advanceWidth, byteOffset: 4 },
      ],
      slots: [
        { name: 'label', type: 'text', fieldName: 'labelW', intrinsicWidthIsolation: true },
        { name: 'cost', type: 'text', fieldName: 'costW', intrinsicWidthIsolation: true },
      ],
    }],
    advanceProvider: () => advanceWidth,
  });
  const handle = rt.mountInstance('m20.card', { labelW: advanceWidth, costW: advanceWidth });
  return { rt, handle, fixedFrameWidth };
}

test('P1-1 repro 1: [a, b, c] -> [a, c] removes nodeB itself (parentNode=null), keeps nodeA & nodeC references', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const h0 = liHtml([['a', 'A'], ['b', 'B'], ['c', 'C']]);
  pipe.registerFragmentHost('h', { rootNode: root, templateSpec: LIST_TPL, htmlInitial: h0 });

  const { a: nodeA, b: nodeB, c: nodeC } = Object.fromEntries(collectLiByKey(root));
  assertParentLinksIntact(root);

  const dec = pipe.writeHtml('h', liHtml([['a', 'A'], ['c', 'C']]));
  assert.equal(dec.route, 'keyed-reconcile');
  const after = collectLiByKey(root);
  assert.equal(after.get('a'), nodeA, 'nodeA reference preserved');
  assert.equal(after.get('c'), nodeC, 'nodeC reference preserved');
  assert.equal([...after.values()].includes(nodeB), false, 'nodeB removed from tree (not renamed to c)');
  assert.equal(nodeB.parentNode, null, 'nodeB.parentNode cleared to null');
  assert.equal(nodeB.parentElement, null, 'nodeB.parentElement cleared to null');
  assertParentLinksIntact(root);
  assertDomMatchesHtml(dom, root, liHtml([['a', 'A'], ['c', 'C']]));
  assert.equal(pipe.getHostStats('h').innerHtmlFullWrites, 0);
});

test('P1-1 repro 2: [a, b] -> [b, c, a] applyPlanOps produces [nodeB, C, nodeA] with exact length 3, no duplicate refs', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const h0 = liHtml([['a', 'A'], ['b', 'B']]);
  dom.setInnerHTML(root, h0);
  const ul = root._children[0];
  const nodeA = ul._children[0];
  const nodeB = ul._children[1];

  const h1 = liHtml([['b', 'B'], ['c', 'C'], ['a', 'A']]);
  const cls = classifyFragmentUpdate({
    oldHtml: h0,
    newHtml: h1,
    knownTemplates: [LIST_TPL],
  });
  assert.equal(cls.action, 'keyed-reconcile');
  const applyRes = applyPlanOps(dom, root, cls.ops, { oldTree: cls.childrenPlan.oldTree, tree: cls.tree });
  assert.equal(applyRes.applied, true);
  assert.equal(ul._children.length, 3, 'exactly 3 children after applyPlanOps');
  assert.equal(ul._children[0], nodeB, 'after[0] === nodeB');
  assert.equal(ul._children[2], nodeA, 'after[2] === nodeA');
  assert.equal(dom.getText(ul._children[1]._children[0]._children[0]), 'C', 'middle node is C');
  assertParentLinksIntact(root);

  // Full pipeline path: [b, c] -> [c, a, b] changes key set + order -> keyed-reconcile.
  dom.setInnerHTML(root, liHtml([['b', 'B'], ['c', 'C']]));
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('p', { rootNode: root, templateSpec: LIST_TPL, htmlInitial: liHtml([['b', 'B'], ['c', 'C']]) });
  const beforeP = collectLiByKey(root);
  const pipeDec = pipe.writeHtml('p', liHtml([['c', 'C'], ['a', 'A'], ['b', 'B2']]));
  assert.equal(pipeDec.route, 'keyed-reconcile');
  const afterP = collectLiByKey(root);
  assert.equal(afterP.get('c'), beforeP.get('c'), 'surviving c node reference preserved');
  assert.equal(afterP.get('b'), beforeP.get('b'), 'surviving b node reference preserved');
  assert.equal(afterP.get('a') !== beforeP.get('a') && afterP.get('a') !== undefined, true, 'new key a is a fresh node');
  assertDomMatchesHtml(dom, root, liHtml([['c', 'C'], ['a', 'A'], ['b', 'B2']]));
  assertParentLinksIntact(root);
});

test('P1-1: 300 random list insert/remove/shuffle sequences preserve 100% of surviving key DOM references and parent chains', () => {
  let seed = 987654321;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  let currentKeys = ['a', 'b', 'c', 'd'];
  pipe.registerFragmentHost('h', {
    rootNode: root,
    templateSpec: LIST_TPL,
    htmlInitial: liHtml(currentKeys.map((k) => [k, k.toUpperCase()])),
  });

  const pool = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  let keyedCount = 0;
  let l3Count = 0;
  let survivingChecked = 0;
  let survivingPreserved = 0;
  let removedChecked = 0;

  for (let round = 0; round < 300; round += 1) {
    let nextKeys = pool.filter((k) => currentKeys.includes(k) ? rand() < 0.62 : rand() < 0.28);
    for (let i = nextKeys.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [nextKeys[i], nextKeys[j]] = [nextKeys[j], nextKeys[i]];
    }
    // Guarantee subset of realistic list mutations (keys in target are unique by construction)
    const beforeMap = collectLiByKey(root);
    const targetHtml = liHtml(nextKeys.map((k) => [k, `${k.toUpperCase()}${round % 3}`]));
    pipe.writeHtml('h', targetHtml);
    const route = pipe.lastDecision('h').route;
    if (route === 'keyed-reconcile') keyedCount += 1;
    else if (route === 'l3') l3Count += 1;

    assertDomMatchesHtml(dom, root, targetHtml, `round ${round} DOM must equal parseHtml target`);
    assertParentLinksIntact(root);

    const afterMap = collectLiByKey(root);
    for (const [key, beforeNode] of beforeMap.entries()) {
      if (nextKeys.includes(key)) {
        survivingChecked += 1;
        // Keyed lists with data-key identity guard preserve every surviving key's reference.
        if (afterMap.get(key) === beforeNode) survivingPreserved += 1;
        else assert.fail(`surviving key '${key}' node reference was replaced on round ${round} (route=${route})`);
      } else {
        removedChecked += 1;
        assert.equal(afterMap.get(key) === beforeNode || [...afterMap.values()].includes(beforeNode), false, `removed key '${key}' original node not in tree`);
        assert.equal(beforeNode.parentNode, null, `removed node parentNode null for key ${key}`);
      }
    }
    currentKeys = nextKeys;
  }

  assert.ok(keyedCount >= 100, `expected many real keyed-reconcile rounds, got ${keyedCount} (l3=${l3Count})`);
  assert.equal(survivingPreserved, survivingChecked, `surviving key DOM references preserved 100% (${survivingPreserved}/${survivingChecked})`);
});

test('P1-2 repro: IR slot cost is NOT written when only label text changes (exact identity binding)', () => {
  const { rt, handle } = makeFixedTextM20({ fixedFrameWidth: 48, advanceWidth: 16 });
  const dom = createTestDom();
  const root = dom.createElement('div');
  const initial = '<div><span class="label">Hero</span><span class="cost">3</span></div>';
  // Compute exact slotIndex of the `.cost` text node in DOM slot table for explicit binding:
  const tmpDom = createTestDom();
  const tmpRoot = tmpDom.createElement('div');
  tmpDom.setInnerHTML(tmpRoot, initial);
  const slots = collectLiveDomSlots(tmpRoot, tmpDom);
  const costSlotIndex = slots.find((s) => s.kind === 'text' && s.path === '/div[0]/span[1]/#text[0]').slotIndex;
  const labelSlotIndex = slots.find((s) => s.kind === 'text' && s.path === '/div[0]/span[0]/#text[0]').slotIndex;

  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: initial,
    knownTemplates: ['<div><span class="label">${label}</span><span class="cost">${cost}</span></div>'],
    slots: {
      cost: {
        slotName: 'cost', handle, runtime: rt, isFixedFrame: true, fixedFrameWidth: 48,
        slotIndex: costSlotIndex,
        path: '/div[0]/span[1]/#text[0]',
      },
    },
  });
  assert.notEqual(costSlotIndex, labelSlotIndex);

  const next = '<div><span class="label">Mage</span><span class="cost">3</span></div>';
  const l1Before = pipe.getHostStats('h').l1SlotWrites;
  const dec = pipe.writeHtml('h', next);
  assert.notEqual(dec.route, 'slot-l1', 'unchanged IR cost slot must not receive an L1 write');
  assert.equal(pipe.getHostStats('h').l1SlotWrites, l1Before, 'l1SlotWrites delta === 0 because cost did not change');

  // Read real M20 runtime slotText via getInstanceView / contentIntern:
  const costIdx = rt.registry.get('m20.card').slotMap.get('cost').index;
  const labelIdx = rt.registry.get('m20.card').slotMap.get('label').index;
  // Access instance record's slotText via internal store snapshot or contentIntern ID:
  const view = rt.getInstanceView(handle);
  const costContentField = rt.registry.get('m20.card').slotMap.get('cost').contentFieldIndex;
  const costContentId = view.u32[costContentField];
  // Check slot state tracked by pipeline:
  assert.equal(pipe.getSlotState('h', 'cost').text, undefined, 'cost slot state never mutated with label text');
  void costIdx; void labelIdx; void costContentId;

  // DOM checks:
  const spans = root._children[0]._children;
  assert.equal(dom.getText(spans[0]._children[0]), 'Mage');
  assert.equal(dom.getText(spans[1]._children[0]), '3');
  assertDomMatchesHtml(dom, root, next);
});

test('P1-2: reversed IR key order (cost first, label second) maps strictly by slotIndex/path/expr, never by key order', () => {
  const makeOne = (slotOrder) => {
    const dom = createTestDom();
    const root = dom.createElement('div');
    const initial = '<div><span class="label">Hero</span><span class="cost">3</span></div>';
    const labelRt = createRuntime({
      templates: [{
        templateId: 'lblRt', componentShapeKey: 'cs1', skeletonElementCount: 1,
        fields: [{ name: 'w', type: 'f32', default: 16, byteOffset: 0 }],
        slots: [{ name: 'irLabel', type: 'text', fieldName: 'w', intrinsicWidthIsolation: true }],
      }],
      advanceProvider: () => 16,
    });
    const costRt = createRuntime({
      templates: [{
        templateId: 'costRt', componentShapeKey: 'cs2', skeletonElementCount: 1,
        fields: [{ name: 'w', type: 'f32', default: 16, byteOffset: 0 }],
        slots: [{ name: 'irCost', type: 'text', fieldName: 'w', intrinsicWidthIsolation: true }],
      }],
      advanceProvider: () => 16,
    });
    const hLabel = labelRt.mountInstance('lblRt', { w: 16 });
    const hCost = costRt.mountInstance('costRt', { w: 16 });

    const slots = {};
    for (const name of slotOrder) {
      if (name === 'cost') {
        slots.cost = { slotName: 'irCost', handle: hCost, runtime: costRt, isFixedFrame: true, fixedFrameWidth: 48, path: '/div[0]/span[1]/#text[0]' };
      } else {
        slots.label = { slotName: 'irLabel', handle: hLabel, runtime: labelRt, isFixedFrame: true, fixedFrameWidth: 48, path: '/div[0]/span[0]/#text[0]' };
      }
    }
    const pipe = createFragmentPipeline({ domAdapter: dom });
    pipe.registerFragmentHost('h', {
      rootNode: root,
      htmlInitial: initial,
      knownTemplates: ['<div><span class="label">${label}</span><span class="cost">${cost}</span></div>'],
      slots,
    });

    // Write label-only change with cost first in Object.keys:
    pipe.writeHtml('h', '<div><span class="label">Mage</span><span class="cost">3</span></div>');
    assert.equal(pipe.getSlotState('h', 'irCost').text, undefined, 'label-only change must not write cost IR slot');
    assert.equal(pipe.getSlotState('h', 'irLabel').text, 'Mage', 'label-only change writes label IR slot');
    const l1Before = pipe.getHostStats('h').l1SlotWrites;

    // Now write cost-only change:
    pipe.writeHtml('h', '<div><span class="label">Mage</span><span class="cost">9</span></div>');
    assert.equal(pipe.getHostStats('h').l1SlotWrites, l1Before + 1, 'cost-only change hits L1 on bound cost slot');
    assert.equal(pipe.getSlotState('h', 'irCost').text, '9');
    assert.equal(pipe.getSlotState('h', 'irLabel').text, 'Mage', 'irLabel keeps its previous value on cost-only update');

    // Now write label change again:
    pipe.writeHtml('h', '<div><span class="label">Paladin</span><span class="cost">9</span></div>');
    assert.equal(pipe.getSlotState('h', 'irLabel').text, 'Paladin');
    assert.equal(pipe.getSlotState('h', 'irCost').text, '9', 'irCost stays 9 while label changes');

    const spans = root._children[0]._children;
    assert.equal(dom.getText(spans[0]._children[0]), 'Paladin');
    assert.equal(dom.getText(spans[1]._children[0]), '9');
  };

  makeOne(['cost', 'label']);
  makeOne(['label', 'cost']);
});

test('P1-3: coalesce pending writes interleaved with immediate writes always leave DOM at last written HTML after barrier', () => {
  // Scenario 1: pending B -> immediate C -> barrier -> DOM stays C
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div>A</div>' });

  pipe.writeHtml('h', '<div>B</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>C</div>');
  assertDomMatchesHtml(dom, root, '<div>C</div>');
  pipe.barrier('h');
  assertDomMatchesHtml(dom, root, '<div>C</div>');

  // Scenario 2: initial A -> pending B -> immediate A (same as initial!) -> barrier -> DOM is A
  pipe.writeHtml('h', '<div>B</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>A</div>');
  assertDomMatchesHtml(dom, root, '<div>A</div>');
  pipe.barrier('h');
  assertDomMatchesHtml(dom, root, '<div>A</div>');

  // Randomized interleavings of coalesced and immediate writes + barriers; ledger identity holds too.
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  let lastWritten = '<div>A</div>';
  for (let i = 0; i < 200; i += 1) {
    const val = `<div>v${i}</div>`;
    lastWritten = val;
    const mode = rand();
    pipe.writeHtml('h', val, { coalesce: mode < 0.5 });
    if (mode > 0.8) {
      pipe.barrier('h');
      assertDomMatchesHtml(dom, root, lastWritten, `barrier after write #${i}`);
    } else if (mode > 0.5) {
      assertDomMatchesHtml(dom, root, lastWritten, `immediate DOM after write #${i}`);
    }
  }
  pipe.barrier('h');
  assertDomMatchesHtml(dom, root, lastWritten);
  const st = pipe.getHostStats('h');
  assert.equal(st.executionBucketSum + st.coalescedSuppressedCount, st.totalWrites);
  assert.equal(st.ledgerBalanced, true);
});

test('P1-4: no runtime / no hooks never reports IR L1 slot writes or fakes fixed-width admission', () => {
  const dom = createTestDom();
  const root = dom.createElement('span');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: 'init',
    slots: { label: { slotName: 'label', handle: 1, isFixedFrame: true, fixedFrameWidth: 30 } },
  });
  // Subsequent textOnly writes without runtime or hooks:
  const l2Events = [];
  pipe.writeHtml('h', 'this is a very wide string that would exceed 30px frame', {
    onL2TextUpdate: (hostId, info, text) => l2Events.push(text),
  });
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 0, 'l1SlotWrites must be 0 without real L1 executor');
  assert.equal(pipe.getHostStats('h').textOnlyL1Count, 0);
  assert.equal(pipe.lastDecision('h').route, 'textOnly-l2');
  assert.equal(l2Events.length, 1, 'wide text with no L1 executor triggers L2 text notification');
  assert.equal(pipe.getHostStats('h').l2DeltaTriggers, 1);

  pipe.writeHtml('h', 'ok');
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 0);
  assert.equal(pipe.lastDecision('h').route, 'textOnly-l2');

  // patch-slots with no L1 executor and fixedFrameWidth configured: must not fake L1 either.
  const dom2 = createTestDom();
  const root2 = dom2.createElement('div');
  const pipe2 = createFragmentPipeline({ domAdapter: dom2 });
  pipe2.registerFragmentHost('p', {
    rootNode: root2,
    htmlInitial: '<div class="c"><span>3</span></div>',
    knownTemplates: ['<div class="c"><span>${v}</span></div>'],
    slots: { v: { slotName: 'v', handle: 1, isFixedFrame: true, fixedFrameWidth: 30, path: '/div[0]/span[0]/#text[0]' } },
  });
  const r2 = pipe2.writeHtml('p', '<div class="c"><span>99999999999999</span></div>');
  assert.notEqual(r2.route, 'slot-l1');
  assert.equal(pipe2.getHostStats('p').l1SlotWrites, 0);
  assert.equal(pipe2.getHostStats('p').slotPatchL1Count, 0);
  assertDomMatchesHtml(dom2, root2, '<div class="c"><span>99999999999999</span></div>');
});

test('P1-4 positive: real M20 fixed-frame runtime enforces width admission (narrow -> tier 1, wide -> tier 2 L2)', () => {
  const rt = createRuntime({
    templates: [{
      templateId: 'fixedLeaf', componentShapeKey: 'cs-fl', skeletonElementCount: 1,
      fields: [{ name: 'w', type: 'f32', default: 16, byteOffset: 0 }],
      slots: [{ name: 'text', type: 'text', fieldName: 'w', intrinsicWidthIsolation: true, fixedFrameWidth: 30 }],
    }],
    advanceProvider: (t) => t.length * 10,
  });
  const handle = rt.mountInstance('fixedLeaf', { w: 16 });
  const dom = createTestDom();
  const root = dom.createElement('span');
  const l2Calls = [];
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '12',
    runtime: rt,
    slots: { text: { slotName: 'text', handle, runtime: rt, isFixedFrame: true, fixedFrameWidth: 30 } },
    onL2TextUpdate: (hostId, info, text) => l2Calls.push(text),
  });
  const r1 = pipe.writeHtml('h', '34');
  assert.equal(r1.route, 'textOnly-l1');
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 1);
  assert.equal(l2Calls.length, 0);

  const r2 = pipe.writeHtml('h', '123456');
  assert.equal(r2.route, 'textOnly-l2');
  assert.ok(['width-exceeds-frame', 'pre-admission-width-exceeds-frame'].includes(r2.slotDetails[0].reason), `width reason expected, got ${r2.slotDetails[0].reason}`);
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 1, 'wide text did not add L1 slot write');
  assert.equal(l2Calls.length, 1);
  assert.equal(l2Calls[0], '123456');
  assertDomMatchesHtml(dom, root, '123456');
});

test('P2-1: external DOM mutations are detected so patch-slots and noop never leave stale DOM', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<div><span>A</span><span>B</span></div>',
    knownTemplates: ['<div><span>${a}</span><span>${b}</span></div>'],
  });

  // Scenario 1: external insert <span>C</span> at front of inner div -> write target A2/B2.
  const inner = root._children[0];
  const extSpan = dom.createElement('span');
  dom.setText(extSpan, 'C');
  dom.insertBefore(inner, extSpan, inner._children[0]);

  const target1 = '<div><span>A2</span><span>B2</span></div>';
  pipe.writeHtml('h', target1);
  assertDomMatchesHtml(dom, root, target1, 'external extra <span>C</span> must not leave residual B');

  // Scenario 2: external DOM changed to C, then writing previous HTML B must become B (not noop).
  pipe.writeHtml('h', '<div>B</div>');
  assertDomMatchesHtml(dom, root, '<div>B</div>');
  dom.setInnerHTML(root, '<div>C</div>');
  pipe.writeHtml('h', '<div>B</div>');
  assertDomMatchesHtml(dom, root, '<div>B</div>', 'write B after external C must produce B, not noop on C');

  // Scenario 2b: external DOM changed to C, then writing the initial current target (same as lastRequestedHtml) B:
  dom.setInnerHTML(root, '<span>C</span>');
  pipe.writeHtml('h', '<div>B</div>');
  assertDomMatchesHtml(dom, root, '<div>B</div>');
});

test('P2-2: pin cooldown auto-recovers after DEFAULT_PIN_DURATION_MS, and only setHostVisible(false) unpins', () => {
  let now = 1000;
  const clock = () => now;
  const policy = createFallbackPolicy({ clock }); // default cooldown = 5000ms
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom, clock });

  pipe.registerFragmentHost('h', {
    rootNode: root,
    l3Policy: policy,
    circuitKey: 'circuit-h',
    onL2StructuralChange: () => ({ ok: false }),
    allowBridgeKeyedAdaptation: true,
  });

  for (let i = 0; i < 6; i += 1) {
    now += 10;
    const n = i + 2;
    const items = Array.from({ length: n }, (_, k) => `<li data-key="k${k}">v${k}</li>`).join('');
    pipe.writeHtml('h', `<ul class="l">${items}</ul>`);
  }
  assert.equal(pipe.getHostStats('h').pinned, true, 'pinned after 6 L3s');

  // Inside cooldown: setHostVisible(true) must NOT unpin!
  const visTrue = pipe.setHostVisible('h', true);
  assert.equal(visTrue.unpinned, false);
  assert.equal(pipe.getHostState('h').pinned, true);
  pipe.writeHtml('h', '<p>still pinned</p>');
  assert.equal(pipe.lastDecision('h').pinnedWrite, true, 'still pinned during cooldown');
  assertDomMatchesHtml(dom, root, '<p>still pinned</p>');

  // Advance clock by 6 seconds (> default 5000ms cooldown): pin must auto-release and normal paths run.
  // Probe with a plain text write (does not invoke onL2StructuralChange which is forced to fail in this fixture):
  now += 6000;
  const afterCooldownDec = pipe.writeHtml('h', 'recovered text');
  assert.equal(afterCooldownDec.pinnedWrite !== true, true, 'write after cooldown is not pinned L3 bypass');
  assert.equal(pipe.getHostState('h').pinned, false, 'pin auto-released after cooldown expired');
  assert.equal(afterCooldownDec.route.startsWith('textOnly'), true, 'recovered to fast-path textOnly route');
  assertDomMatchesHtml(dom, root, 'recovered text');

  // Re-pin and verify setHostVisible(false) releases immediately:
  now += 10000;
  for (let i = 0; i < 6; i += 1) {
    now += 5;
    const n = i + 2;
    const items = Array.from({ length: n }, (_, k) => `<li data-key="k${k}">v${k}</li>`).join('');
    pipe.writeHtml('h', `<ul class="l">${items}</ul>`);
  }
  assert.equal(pipe.getHostState('h').pinned, true);
  const visFalse = pipe.setHostVisible('h', false);
  assert.equal(visFalse.unpinned, true);
  assert.equal(pipe.getHostState('h').pinned, false);
});

test('P2-3: custom non-default domAdapter with { tagName, kids, textVal } storage runs textOnly without stack overflow', () => {
  // Custom adapter storing children in `node.kids` (NOT `_children`/`childNodes`).
  function createKidsAdapter() {
    const stats = { setTextCalls: 0, insertCalls: 0, removeCalls: 0, setInnerHTMLCalls: 0 };
    const kidsMap = new WeakMap();
    const kidsOf = (n) => {
      if (n.tagName === '#TEXT' || n.nodeType === 3) return [];
      if (!kidsMap.has(n)) kidsMap.set(n, n.kids || []);
      return kidsMap.get(n);
    };
    const makeEl = (tag) => {
      const n = { tagName: String(tag).toUpperCase(), kids: [], attrs: {}, parent: null };
      kidsMap.set(n, n.kids);
      return n;
    };
    const makeText = (text) => ({ tagName: '#TEXT', nodeType: 3, textVal: String(text), parent: null });
    const detach = (child) => {
      if (child.parent && kidsMap.has(child.parent)) {
        const pk = kidsMap.get(child.parent);
        const i = pk.indexOf(child);
        if (i >= 0) pk.splice(i, 1);
      }
      child.parent = null;
    };
    const adapter = {
      isDefaultFragmentAdapter: false,
      stats,
      createElement: (tag) => makeEl(tag),
      createTextNode: (t) => makeText(t),
      isTextNode: (n) => Boolean(n && (n.nodeType === 3 || n.tagName === '#TEXT')),
      childrenOf: (n) => kidsOf(n),
      getText: (n) => {
        if (!n) return '';
        if (adapter.isTextNode(n)) return n.textVal || '';
        return kidsOf(n).map((c) => adapter.getText(c)).join('');
      },
      setText: (target, value) => {
        const v = String(value);
        if (adapter.isTextNode(target)) {
          if (target.textVal === v) return { changed: false, domWrites: 0 };
          target.textVal = v;
          stats.setTextCalls += 1;
          return { changed: true, domWrites: 1 };
        }
        const ks = kidsOf(target);
        for (const k of ks.slice()) adapter.removeChild(target, k);
        if (v !== '') adapter.insertBefore(target, makeText(v), null);
        return { changed: true, domWrites: 1 };
      },
      insertBefore: (parent, child, before) => {
        detach(child);
        const ks = kidsOf(parent);
        const idx = before ? ks.indexOf(before) : -1;
        if (idx < 0) ks.push(child); else ks.splice(idx, 0, child);
        child.parent = parent;
        stats.insertCalls += 1;
        return true;
      },
      removeChild: (parent, child) => {
        detach(child);
        stats.removeCalls += 1;
        return true;
      },
      setAttribute: (node, name, value) => { node.attrs[name] = String(value); },
      removeAttribute: (node, name) => { delete node.attrs[name]; },
      getAttribute: (node, name) => (name in node.attrs ? node.attrs[name] : null),
      setInnerHTML: (rootNode, html) => {
        stats.setInnerHTMLCalls += 1;
        // Parse minimal HTML into custom nodes via default adapter reference for this test only:
        const tmp = createTestDom();
        tmp.setInnerHTML(tmp._tmp || (tmp._tmp = tmp.createElement('div')), html);
        for (const old of kidsOf(rootNode).slice()) adapter.removeChild(rootNode, old);
        const transfer = (src) => {
          if (src.nodeType === 3) return makeText(src._text);
          const el = makeEl(src.tagName);
          for (const k of Object.keys(src.attrs || {})) el.attrs[k] = src.attrs[k];
          for (const c of src._children) adapter.insertBefore(el, transfer(c), null);
          return el;
        };
        for (const src of tmp._tmp._children) adapter.insertBefore(rootNode, transfer(src), null);
      },
      serialize: (rootNode) => kidsOf(rootNode).map(function ser(n) {
        if (adapter.isTextNode(n)) return n.textVal;
        return `<${n.tagName.toLowerCase()}>${kidsOf(n).map(ser).join('')}</${n.tagName.toLowerCase()}>`;
      }).join(''),
    };
    return adapter;
  }

  const custom = createKidsAdapter();
  const root = custom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: custom });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<p>hello</p>' });

  pipe.writeHtml('h', 'world');
  assert.equal(custom.getText(root), 'world');
  assert.equal(root.kids.length, 1);
  assert.equal(root.kids[0].textVal, 'world');

  pipe.writeHtml('h', 'second world');
  assert.equal(custom.getText(root), 'second world');
  assert.equal(root.kids[0].textVal, 'second world');

  pipe.writeHtml('h', '');
  assert.equal(root.kids.length, 0);
  assert.equal(custom.getText(root), '');
});

test('P2-4a: class token order change `class="a b"` -> `class="b a"` updates DOM to match canonical target', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<div class="a b"><span>x</span></div>',
    knownTemplates: ['<div class="${cls}"><span>x</span></div>'],
  });
  const next = '<div class="b a"><span>x</span></div>';
  const dec = pipe.writeHtml('h', next);
  assert.notEqual(dec.route, 'noop', 'class order change must not be silently dropped as noop');
  assertDomMatchesHtml(dom, root, next, 'DOM classes must equal ["b", "a"] in canonical order');
});

test('P2-4b: coalesced ledger identity sum(executionBuckets) + coalescedSuppressedCount === totalWrites holds in all modes', () => {
  // Non-coalesced: coalescedSuppressedCount === 0 and sum === totalWrites.
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: true });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div class="c0">0</div>' });
  pipe.writeHtml('h', 'text one');
  pipe.writeHtml('h', '');
  pipe.writeHtml('h', '<div class="a"><span>x</span></div>');
  pipe.writeHtml('h', '<div class="a"><span>y</span></div>');
  pipe.writeHtml('h', '<table><tr><td>z</td></tr></table>');
  pipe.writeHtml('h', '<table><tr><td>z</td></tr></table>');
  const sImmediate = pipe.getHostStats('h');
  assert.equal(sImmediate.coalescedSuppressedCount, 0);
  assert.equal(sImmediate.executionBucketSum, sImmediate.totalWrites);
  assert.equal(sImmediate.ledgerBalanced, true);

  // Coalesce mode: multiple flushes and mixed writes.
  const p2 = createFragmentPipeline({ domAdapter: createTestDom(), coalesce: true });
  const r2 = p2.domAdapter.createElement('div');
  p2.registerFragmentHost('c', { rootNode: r2, htmlInitial: '<div>0</div>' });
  for (let i = 1; i <= 5; i += 1) p2.writeHtml('c', `<p class="k${i}">${i}</p>`);
  p2.flush('c');
  const sC = p2.getHostStats('c');
  assert.equal(sC.totalWrites, 5);
  assert.equal(sC.executionBucketSum, 1);
  assert.equal(sC.coalescedSuppressedCount, 4);
  assert.equal(sC.executionBucketSum + sC.coalescedSuppressedCount, sC.totalWrites);

  // Global stats also balanced:
  const g = p2.getGlobalStats();
  assert.equal(g.executionBucketSum + g.coalescedSuppressedCount, g.totalWrites);
  assert.equal(g.ledgerBalanced, true);
});
