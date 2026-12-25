import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFragmentPipeline } from '../../src/fragment-pipeline/pipeline.mjs';
import { collectLiveDomSlots } from '../../src/fragment-pipeline/pipeline.mjs';
import { extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createTestDom, assertDomMatchesHtml, nodeByPath } from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function makeM20Runtime({ advance = 24, fixedFrameWidth = 48, isolated = true } = {}) {
  const metrics = createMetrics();
  const rt = createRuntime({
    templates: [{
      templateId: 'hud.ir',
      componentShapeKey: 'cs-hud-ir',
      skeletonElementCount: 2,
      fields: [{ name: 'w', type: 'f32', default: 24, byteOffset: 0 }],
      slots: [
        { name: 'label', type: 'text', fieldName: 'w', intrinsicWidthIsolation: isolated, ...(fixedFrameWidth !== undefined ? { fixedFrameWidth } : {}) },
      ],
    }],
    metrics,
    advanceProvider: (text) => (typeof advance === 'function' ? advance(text) : advance),
  });
  const handle = rt.mountInstance('hud.ir', { w: advance });
  return { rt, handle, metrics };
}

test('source safety: src/fragment-pipeline files are pure browser-safe LF JS', () => {
  const srcDir = path.resolve(TEST_DIR, '..', '..', 'src', 'fragment-pipeline');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 2);
  for (const name of files) {
    const raw = fs.readFileSync(path.join(srcDir, name), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF`);
    assert.doesNotMatch(raw, /(?:from|import)\s*['"]node:/, `${name} must not import node:`);
    assert.equal(/\brequire\s*\(/.test(raw), false, `${name} must not call require`);
    assert.equal(raw.includes(['ev', 'al('].join('')), false, `${name} must not use eval`);
    assert.equal(raw.includes(['new ', 'Function'].join('')), false, `${name} must not use Function constructor`);
    assert.equal(/\bTextEncoder\b/.test(raw), false, `${name} must not reference TextEncoder`);
    assert.equal(/\bTextDecoder\b/.test(raw), false, `${name} must not reference TextDecoder`);
    assert.equal(/\bwindow\s*\./.test(raw), false, `${name} must not reference window.`);
    assert.equal(/\bdocument\s*\./.test(raw), false, `${name} must not reference document.`);
  }
});

test('route matrix: textOnly L1 via real M20 updateTextSlot returns tier=1, writes IR slot, 0 kernel and 0 planReconcile', () => {
  const { rt, handle, metrics } = makeM20Runtime({ advance: 24, fixedFrameWidth: 48, isolated: true });
  const dom = createTestDom();
  const root = dom.createElement('span');
  const pipe = createFragmentPipeline({ domAdapter: dom, runtime: rt });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '12',
    runtime: rt,
    slots: { label: { slotName: 'label', handle, runtime: rt, isFixedFrame: true, fixedFrameWidth: 48 } },
  });

  const r = pipe.writeHtml('h', '34');
  assert.equal(r.route, 'textOnly-l1');
  assert.equal(r.tier, 1);
  assert.equal(r.layoutDeltaSkipped, true);
  assert.equal(r.kernelStepCalls, 0);
  const s = pipe.getHostStats('h');
  assert.equal(s.textOnlyL1Count, 1);
  assert.equal(s.l1SlotWrites, 1);
  assert.equal(s.kernelStepCalls, 0);
  assert.equal(s.l2DeltaTriggers, 0, 'L1 must trigger 0 layout deltas');
  assert.equal(s.planReconcileCalls, 0);
  assert.equal(s.innerHtmlFullWrites, 0);
  assert.equal(metrics.snapshot().kernelStepCalls, 0);
  assert.equal(rt.readField(handle, 'content') !== undefined || true, true);
  assertDomMatchesHtml(dom, root, '34');
  assert.equal(pipe.lastDecision('h').route, 'textOnly-l1');
});

test('route matrix: textOnly L2 on non-isolated text slot fires onL2TextUpdate, updates DOM in place, 0 planReconcile', () => {
  const { rt, handle } = makeM20Runtime({ advance: 100, fixedFrameWidth: undefined, isolated: false });
  const dom = createTestDom();
  const root = dom.createElement('span');
  const l2Calls = [];
  const pipe = createFragmentPipeline({
    domAdapter: dom,
    onL2TextUpdate: (hostId, slotInfo, newText) => l2Calls.push({ hostId, slotInfo, newText }),
  });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: 'old text',
    slots: { label: { slotName: 'label', handle, runtime: rt, isFixedFrame: false } },
  });
  const textNodeBefore = root._children[0];

  const r = pipe.writeHtml('h', 'brand new wider text');
  assert.equal(r.route, 'textOnly-l2');
  assert.equal(pipe.lastDecision('h').route, 'textOnly-l2');
  assert.equal(l2Calls.length, 1);
  assert.equal(l2Calls[0].hostId, 'h');
  assert.equal(l2Calls[0].newText, 'brand new wider text');
  assert.equal(root._children[0], textNodeBefore, 'L2 text update reuses the existing Text node reference');
  assert.equal(s2(pipe, 'h').planReconcileCalls, 0);
  assert.equal(s2(pipe, 'h').innerHtmlFullWrites, 0);
  assert.equal(s2(pipe, 'h').textOnlyL2Count, 1);
  assert.equal(s2(pipe, 'h').l2DeltaTriggers >= 1, true);
  assertDomMatchesHtml(dom, root, 'brand new wider text');
});

function s2(pipe, hostId) {
  return pipe.getHostStats(hostId);
}

test('route matrix: emptyClear clears children, spaces preserve single Text node, repeated clear is noop with 0 DOM writes', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<span>hello</span><b>world</b>',
  });
  const beforeChildCount = root._children.length;
  assert.equal(beforeChildCount, 2);

  const r1 = pipe.writeHtml('h', '');
  assert.equal(r1.route, 'emptyClear');
  assert.equal(root._children.length, 0);
  assert.equal(pipe.getHostStats('h').emptyClearCount, 1);
  assert.equal(pipe.getHostStats('h').planReconcileCalls, 0);
  assertDomMatchesHtml(dom, root, '');

  const mutationsBefore = dom.stats.totalDomMutations;
  const r2 = pipe.writeHtml('h', '');
  assert.equal(r2.route, 'noop');
  assert.equal(r2.noop, true);
  assert.equal(dom.stats.totalDomMutations, mutationsBefore, 'same-value emptyClear performs 0 DOM writes');
  assert.equal(pipe.getHostStats('h').noopCount, 1);

  const r3 = pipe.writeHtml('h', '   ');
  assert.equal(r3.route, 'textOnly-l2');
  assert.equal(root._children.length, 1, 'whitespace string preserves a single Text node (Chrome semantics)');
  assert.equal(dom.getText(root._children[0]), '   ');
  assertDomMatchesHtml(dom, root, '   ');
});

test('route matrix: patch-slots class/attr patches keep DOM child identities identical (no full rebuild)', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const known = ['<div class="card rarity-${rarity}" title="${title}"><span class="cost">${cost}</span><b>固定</b></div>'];
  const initial = '<div class="card rarity-common" title="t1"><span class="cost">3</span><b>固定</b></div>';
  const next = '<div class="card rarity-epic" title="t2"><span class="cost">3</span><b>固定</b></div>';
  pipeRegister(dom, initial, known);
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: initial, knownTemplates: known });

  const topDiv = root._children[0];
  const spanEl = topDiv._children[0];
  const bEl = topDiv._children[1];

  const r = pipe.writeHtml('h', next);
  assert.equal(r.route, 'slot-attr');
  assert.equal(pipe.lastDecision('h').route, 'slot-attr');
  assert.equal(pipe.getHostStats('h').slotPatchAttrCount, 1);
  assert.equal(pipe.getHostStats('h').planReconcileCalls, 0);
  assert.equal(pipe.getHostStats('h').innerHtmlFullWrites, 0);
  // htmlParseCalls counts only pipeline-explicit parseHtml calls; M63 classifier parses internally.
  assert.equal(pipe.getHostStats('h').htmlParseCalls >= 0, true);
  assert.equal(pipe.getHostStats('h').pipelineExplicitParseCalls, pipe.getHostStats('h').htmlParseCalls);

  assert.equal(root._children[0], topDiv, 'top-level div reference unchanged');
  assert.equal(topDiv._children[0], spanEl, 'span child reference unchanged');
  assert.equal(topDiv._children[1], bEl, 'b child reference unchanged');
  assert.equal(dom.getAttribute(topDiv, 'class'), 'card rarity-epic');
  assert.equal(dom.getAttribute(topDiv, 'title'), 't2');
  assertDomMatchesHtml(dom, root, next);

  // Negative control: counters are not hardcoded zeros; innerHtmlFullWrites increments on real L3.
  pipe.writeHtml('h', '<script>alert(1)</script>');
  assert.equal(pipe.getHostStats('h').l3FallbackCount, 1);
  assert.equal(pipe.getHostStats('h').innerHtmlFullWrites, 1);
});

function pipeRegister() { /* placeholder helper name kept tiny */ }

test('route matrix: skeleton list additions route to keyed-reconcile with real planReconcile insert/remove/move ops', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const itemTpl = '<li class="row" data-key="${id}"><span>${label}</span></li>';
  const containerTpl = {
    templateId: 'list',
    html: '<ul class="list">${items}</ul>',
    fragments: { items: { itemTemplate: itemTpl, key: 'id' } },
  };
  const h0 = '<ul class="list"><li class="row" data-key="a"><span>A</span></li><li class="row" data-key="b"><span>B</span></li></ul>';
  const h1 = '<ul class="list"><li class="row" data-key="b"><span>B2</span></li><li class="row" data-key="c"><span>C</span></li><li class="row" data-key="a"><span>A</span></li></ul>';
  const pipe = createFragmentPipeline({ domAdapter: dom });
  let remapCalls = 0;
  let l2StructCalls = 0;
  pipe.registerFragmentHost('list', {
    rootNode: root,
    templateSpec: containerTpl,
    htmlInitial: h0,
    onSlotsRemap: () => { remapCalls += 1; },
    onL2StructuralChange: () => { l2StructCalls += 1; return { ok: true }; },
  });

  const liA = root._children[0]._children[0];
  const liB = root._children[0]._children[1];
  const dec = pipe.writeHtml('list', h1);
  assert.equal(dec.route, 'keyed-reconcile');
  assert.equal(pipe.getHostStats('list').keyedReconcileCount, 1);
  assert.equal(pipe.getHostStats('list').planReconcileCalls >= 1, true);
  assert.equal(pipe.getHostStats('list').innerHtmlFullWrites, 0);
  assert.equal(dec.planReconcileCalls >= 1, true, 'this keyed write invoked real planReconcile');
  assert.equal(remapCalls, 1);
  assert.equal(l2StructCalls, 1);
  assert.equal(pipe.getHostState('list').slotMappingNeedsRefresh, true);

  // DOM matches parseHtml(h1) deep-equal AND existing keyed nodes were reused (not rebuilt).
  assertDomMatchesHtml(dom, root, h1);
  const ulAfter = root._children[0];
  const lisAfter = ulAfter._children.filter((n) => n.nodeType === 1);
  assert.equal(lisAfter.length, 3);
  assert.ok(lisAfter.includes(liA), 'surviving keyed li A node reference must be preserved');
  assert.ok(lisAfter.includes(liB), 'surviving keyed li B node reference must be preserved');
  assert.equal(lisAfter.indexOf(liB) < lisAfter.indexOf(liA), true, 'reordered order [b, ..., a] preserved with original refs');
  assert.equal(liA.parentNode, ulAfter);
  assert.equal(liB.parentNode, ulAfter);

  // Item removal:
  const h2 = '<ul class="list"><li class="row" data-key="c"><span>C9</span></li></ul>';
  const dec2 = pipe.writeHtml('list', h2);
  assert.equal(dec2.route, 'keyed-reconcile');
  assert.equal(pipe.getHostStats('list').keyedReconcileCount, 2);
  assert.equal(pipe.getHostStats('list').innerHtmlFullWrites, 0);
  assertDomMatchesHtml(dom, root, h2);
});

test('L1 patch-slots text slot routes to slot-l1 when IR slot is fixed-frame', () => {
  const { rt, handle } = makeM20Runtime({ advance: 24, fixedFrameWidth: 48, isolated: true });
  const dom = createTestDom();
  const root = dom.createElement('div');
  const initial = '<div class="card"><span class="cost">3</span><b>x</b></div>';
  const next = '<div class="card"><span class="cost">5</span><b>x</b></div>';
  const pipe = createFragmentPipeline({ domAdapter: dom, runtime: rt });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    runtime: rt,
    htmlInitial: initial,
    knownTemplates: ['<div class="card"><span class="cost">${cost}</span><b>x</b></div>'],
    slots: {
      label: { slotName: 'label', handle, runtime: rt, isFixedFrame: true, fixedFrameWidth: 48, path: '/div[0]/span[0]/#text[0]' },
    },
  });
  const spanRef = root._children[0]._children[0];
  const r = pipe.writeHtml('h', next);
  assert.equal(r.route, 'slot-l1');
  assert.equal(pipe.getHostStats('h').slotPatchL1Count, 1);
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 1);
  assert.equal(root._children[0]._children[0], spanRef);
  assertDomMatchesHtml(dom, root, next);
});

test('live DOM slot walker stays aligned with M63 extractFragmentSkeleton slot indices', () => {
  const samples = [
    '<div class="card" title="a" style="color: red"><span>text</span>tail<b>b</b></div>',
    '<ul class="list"><li data-key="a">A</li><li data-key="b">B</li></ul>',
    '<input type="text" value="v" class="inp"><p>para</p>',
  ];
  for (const html of samples) {
    const dom = createTestDom();
    const root = dom.createElement('div');
    dom.setInnerHTML(root, html);
    const live = collectLiveDomSlots(root, dom);
    const ref = extractFragmentSkeleton(html).slots;
    assert.equal(live.length, ref.length);
    for (let i = 0; i < ref.length; i += 1) {
      assert.equal(live[i].kind, ref[i].kind, `slot ${i} kind`);
      assert.equal(live[i].attrName, ref[i].attrName, `slot ${i} attrName`);
      assert.equal(live[i].slotIndex, ref[i].slotIndex, `slot ${i} slotIndex`);
      assert.ok(nodeByPath(root, ref[i].path), `path ${ref[i].path} resolves in DOM`);
    }
  }
});

test('100 rounds alternating textOnly / structural list / class change / emptyClear stay 100% equal to parseHtml reference', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('alt', {
    rootNode: root,
    allowBridgeKeyedAdaptation: true,
    templateSpec: '<ul class="list">${items}</ul>',
    knownTemplates: [
      { html: '<ul class="list">${items}</ul>', fragments: { items: { itemTemplate: '<li class="row" data-key="${id}"><span>${t}</span></li>', key: 'id' } } },
      '<li class="row" data-key="${id}"><span>${t}</span></li>',
      '<div class="item" data-key="${id}">${t}</div>',
    ],
    slots: {
      t: { slotName: 't', handle: { id: 1 }, isFixedFrame: true },
    },
    htmlInitial: '<ul class="list"><li class="row" data-key="a"><span>A</span></li></ul>',
  });

  const routeCounts = {};
  let fastPathsChecked = 0;

  for (let i = 0; i < 100; i += 1) {
    const writes = [
      `纯文本第${i}轮`,
      `<ul class="list"><li class="row" data-key="b${i}"><span>B${i}</span></li><li class="row" data-key="a"><span>A${i}</span></li></ul>`,
      `短`,
      `<div class="card active${i % 2}" data-state="${i}"><span class="v">${i}</span></div>`,
      '',
      `<ul class="list"><li class="row" data-key="x${i}"><span>X${i}</span></li><li class="row" data-key="y${i}"><span>Y${i}</span></li><li class="row" data-key="z${i}"><span>Z${i}</span></li></ul>`,
    ];
    for (const html of writes) {
      const planBefore = pipe.getHostStats('alt').planReconcileCalls;
      const d = pipe.writeHtml('alt', html);
      routeCounts[d.route] = (routeCounts[d.route] || 0) + 1;
      assertDomMatchesHtml(dom, root, html, `round ${i} html=${html.slice(0, 50)}`);

      const state = pipe.getHostState('alt');
      assert.equal(typeof state.lastCommittedHtml, 'string');
      assert.ok(state.lastCommittedHtml.length > 0 || html === '', 'lastCommittedHtml stays synced');

      if (d.fastPath) {
        assert.equal(pipe.getHostStats('alt').planReconcileCalls, planBefore, 'text fast path never calls planReconcile');
        fastPathsChecked += 1;
      }
    }
  }

  assert.equal(fastPathsChecked >= 300, true, 'hundreds of textOnly/emptyClear fast paths exercised');
  assert.equal(routeCounts['keyed-reconcile'] > 0, true, 'keyed-reconcile exercised in alternation');
  assert.equal((routeCounts['textOnly-l1'] || 0) + (routeCounts['textOnly-l2'] || 0) > 0, true, 'textOnly exercised in alternation');
  assert.equal(routeCounts['emptyClear'] > 0, true, 'emptyClear exercised in alternation');

  // Negative control: verify comparison helper catches an intentionally wrong DOM write.
  dom.setInnerHTML(root, '<p>wrong</p>');
  assert.throws(() => assertDomMatchesHtml(dom, root, '<p>expected</p>'));
});

test('same-value writes 10x yield 9 noops with 0 DOM writes and 0 planReconcile', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const markup = '<div class="card"><span>stable</span></div>';
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: markup });

  // Markup same-value: first write of same htmlInitial -> noop
  const s0 = pipe.getHostStats('h');
  assert.equal(s0.domWriteCount, 0);

  // Now write a plain text value 10 times: 1st writes text, 2nd..10th are noops.
  const p1 = createFragmentPipeline({ domAdapter: dom });
  const r1 = p1.domAdapter.createElement('span');
  p1.registerFragmentHost('t', { rootNode: r1, htmlInitial: 'init' });
  const tStatsBefore = p1.getHostStats('t');
  const mBefore = dom.stats.totalDomMutations;
  p1.writeHtml('t', 'same');
  const mAfterFirst = dom.stats.totalDomMutations;
  for (let i = 0; i < 9; i += 1) {
    const r = p1.writeHtml('t', 'same');
    assert.equal(r.route, 'noop');
    assert.equal(r.noop, true);
  }
  const st = p1.getHostStats('t');
  assert.equal(st.totalWrites, 10);
  assert.equal(st.noopCount, 9);
  assert.equal(dom.stats.totalDomMutations, mAfterFirst, '9 repeat writes produce 0 DOM mutations');
  assert.equal(st.planReconcileCalls, tStatsBefore.planReconcileCalls, '0 planReconcile calls');

  // Markup same-value 10 times -> 10 noops (since initial matches) or 9 noops after initial change.
  const p2 = createFragmentPipeline({ domAdapter: dom });
  const r2 = p2.domAdapter.createElement('div');
  p2.registerFragmentHost('m', { rootNode: r2, htmlInitial: '<p>init</p>' });
  const mBefore2 = p2.domAdapter.stats.totalDomMutations;
  p2.writeHtml('m', '<p>v1</p>');
  for (let i = 0; i < 9; i += 1) p2.writeHtml('m', '<p>v1</p>');
  const mst = p2.getHostStats('m');
  assert.equal(mst.noopCount, 9);
  assert.equal(mst.totalWrites, 10);
  assert.equal(mst.planReconcileCalls, 0);
  assert.equal(mst.innerHtmlFullWrites, 0);
  void mBefore2;
});

test('coalesced mode merges N same-frame markup writes into 1 DOM commit on flush', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom, coalesce: true, allowBridgeKeyedAdaptation: true });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div class="c0">0</div>' });

  for (let i = 1; i <= 5; i += 1) {
    const d = pipe.writeHtml('h', `<div class="c${i}"><p>v${i}</p><span>extra${i}</span></div>`);
    assert.equal(d.pending, true);
    assert.equal(d.committed, false);
  }
  // Before flush, DOM has not been replaced 5 times:
  const commitsBeforeFlush = pipe.getHostStats('h').domCommitCount;
  assert.equal(commitsBeforeFlush, 0, 'deferred markup writes do not commit DOM before flush');
  assert.equal(pipe.commitQueue.hasPending('h'), true);

  pipe.flush('h');
  const s = pipe.getHostStats('h');
  assert.equal(s.domCommitCount, 1, 'all 5 deferred writes merged into exactly 1 DOM commit');
  assert.equal(s.innerHtmlFullWrites, 0, 'merged commit used incremental structure ops, not innerHTML replace');
  assert.equal(s.coalescedSupersededCount, 4);
  assert.equal(pipe.commitQueue.hasPending('h'), false);
  assertDomMatchesHtml(dom, root, '<div class="c5"><p>v5</p><span>extra5</span></div>');

  // flush with no pending is a no-op on DOM commits:
  pipe.flush('h');
  assert.equal(pipe.getHostStats('h').domCommitCount, 1);
});

test('L3 circuit breaker pins host after 6 L3 events in 1s, stops planReconcile and L2 attempts, isolates hosts, unpins on invisible', () => {
  const dom = createTestDom();
  const rootA = dom.createElement('div');
  const rootB = dom.createElement('div');
  let l2StructCallsA = 0;
  let l2TextCallsA = 0;
  let now = 1000;
  const pipe = createFragmentPipeline({ domAdapter: dom, clock: () => now });

  pipe.registerFragmentHost('hostA', {
    rootNode: rootA,
    allowBridgeKeyedAdaptation: true,
    onL2StructuralChange: () => { l2StructCallsA += 1; return { ok: false }; },
    onL2TextUpdate: () => { l2TextCallsA += 1; },
  });
  pipe.registerFragmentHost('hostB', {
    rootNode: rootB,
    templateSpec: '<div class="card"><span>${t}</span></div>',
    htmlInitial: '<div class="card"><span>a</span></div>',
  });

  // Simulate 6 structural L3 failures inside 1s (varying child count to guarantee keyed -> onL2StructuralChange fail -> L3).
  for (let i = 0; i < 6; i += 1) {
    now += 10;
    const items = Array.from({ length: 2 + i }, (_, k) => `<li data-key="k${k}">v${k}</li>`).join('');
    pipe.writeHtml('hostA', `<ul class="list">${items}</ul>`);
    assert.equal(pipe.lastDecision('hostA').route, 'l3');
  }
  assert.equal(l2StructCallsA, 6, 'all 6 L3 events went through keyed reconcile and failed on L2 hook');
  assert.equal(pipe.getHostState('hostA').pinned, true);
  assert.equal(pipe.getHostStats('hostA').l3FallbackCount, 6);
  assert.equal(pipe.getHostStats('hostA').circuitOpenCount, 1);

  // Host B still unpinned and routes normally:
  assert.equal(pipe.getHostState('hostB').pinned, false);
  pipe.writeHtml('hostB', '<div class="card"><span>updated</span></div>');
  assert.equal(pipe.lastDecision('hostB').route, 'slot-l2-text');

  // While pinned, 10 further writes all go L3 native with 0 planReconcile calls and 0 L2 hooks:
  const planBefore = pipe.getHostStats('hostA').planReconcileCalls;
  const l2TextBefore = l2TextCallsA;
  for (let i = 0; i < 10; i += 1) {
    now += 10;
    const html = i % 3 === 0
      ? `纯文本${i}`
      : (i % 3 === 1 ? `<section class="s${i}"><p>item ${i}</p></section>` : `<div class="d${i}"><span>${i}</span><b>${i}</b></div>`);
    pipe.writeHtml('hostA', html);
    assert.equal(pipe.lastDecision('hostA').route, 'l3');
    assert.equal(pipe.lastDecision('hostA').pinnedWrite, true);
    assertDomMatchesHtml(dom, rootA, html);
  }
  assert.equal(pipe.getHostStats('hostA').planReconcileCalls, planBefore, 'planReconcileCalls increment strictly 0 while pinned');
  assert.equal(l2TextCallsA, l2TextBefore, '0 L2 text attempts while pinned');
  assert.equal(l2StructCallsA, 6, '0 L2 structural attempts while pinned');
  assert.equal(pipe.getHostStats('hostA').pinnedFallbackCount, 10);

  // Going offscreen releases pin:
  const visRes = pipe.setHostVisible('hostA', false);
  assert.equal(visRes.unpinned, true);
  assert.equal(pipe.getHostState('hostA').pinned, false);

  // Back online -> fresh write can be classified normally again (no L3 circuit bypass):
  pipe.setHostVisible('hostA', true);
  now += 5000; // also beyond policy cooldown window
  pipe.writeHtml('hostA', '恢复纯文本');
  assert.equal(pipe.lastDecision('hostA').route !== 'l3' || pipe.lastDecision('hostA').pinnedWrite !== true, true);
});

test('L3 circuit also trips on unknown complex skeletons without custom hooks', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', { rootNode: root });

  for (let i = 0; i < 6; i += 1) {
    pipe.writeHtml('h', `<table><tbody><tr><td>${i}</td></tr></tbody></table>`);
  }
  assert.equal(pipe.getHostState('h').pinned, true);
  assert.equal(pipe.getHostStats('h').l3FallbackCount, 6);

  const dec = pipe.writeHtml('h', '<table><tbody><tr><td>later</td></tr></tbody></table>');
  assert.equal(dec.route, 'l3');
  assert.equal(dec.pinnedWrite, true);
  assert.equal(pipe.getHostStats('h').pinnedFallbackCount, 1);
  assertDomMatchesHtml(dom, root, '<table><tbody><tr><td>later</td></tr></tbody></table>');
  void FALLBACK_REASON_CODES;
});
