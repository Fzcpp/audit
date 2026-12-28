import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline } from '../../src/fragment-pipeline/pipeline.mjs';
import { createDomAdapter } from '../../src/fragment-pipeline/dom-adapter.mjs';
import { planReconcile as defaultPlan } from '../../src/reconcile/reconcile.mjs';
import { createTestDom, assertDomMatchesHtml, createWeakMapAttrAdapter } from './helpers.mjs';

// M1325 stage-order / once-only / duplicate-registration contract for
// src/fragment-pipeline/pipeline.mjs. The pipeline runs a fixed stage chain
// per writeHtml() call:
//
//   normalize input -> describe/fast-path or classify -> execute one route
//   -> settle ledger
//
// Contract under test:
// - Stages execute in declared order, exactly once per write: classification
//   (planReconcile) runs at most once per immediate markup write on the direct
//   patch-slots path, executeMarkupImmediate runs once, and a coalesced flush
//   commits exactly once no matter how many times flush() is repeated.
// - An error in an early stage (input description / slot patch execution)
//   prevents later stages in that run AND is accounted on the ledger
//   (suppressed) so sum(executionBuckets) + coalescedSuppressedCount ===
//   totalWrites keeps holding; the next run on the same host is not poisoned.
// - Duplicate registration follows the replace contract: re-registering a
//   hostId replaces the old host exactly once (old pending coalesced writes
//   are suppressed on the global ledger, never re-executed against the new
//   root), and duplicate slot identity in one host spec resolves to a single
//   slot state that patches exactly once per write.

const LIST_TPL = {
  templateId: 'list',
  html: '<ul class="list">${items}</ul>',
  fragments: { items: { itemTemplate: '<li class="row" data-key="${id}"><span>${label}</span></li>', key: 'id' } },
};
const LIST_0 = '<ul class="list"><li class="row" data-key="a"><span>A</span></li><li class="row" data-key="b"><span>B</span></li></ul>';
const LIST_1 = '<ul class="list"><li class="row" data-key="b"><span>B</span></li><li class="row" data-key="c"><span>C</span></li></ul>';

function registerSimple(pipe, dom, hostId = 'h', initial = '<div>a</div>') {
  const root = dom.createElement('div');
  pipe.registerFragmentHost(hostId, { rootNode: root, htmlInitial: initial });
  return root;
}

function assertHostLedger(pipe, hostId, label) {
  const st = pipe.getHostStats(hostId);
  assert.equal(st.ledgerBalanced, true, `${label || hostId}: host ledger must balance (totalWrites=${st.totalWrites} sum=${st.executionBucketSum} suppressed=${st.coalescedSuppressedCount})`);
  return st;
}

test('ORDER-1: immediate patch-slots write classifies and executes exactly once, in order', () => {
  const dom = createTestDom();
  let planCalls = 0;
  const pipe = createFragmentPipeline({
    domAdapter: dom,
    planReconcile: (...args) => {
      planCalls += 1;
      // Delegate to the real planner so the route stays patch-slots.
      return defaultPlan(...args);
    },
  });
  const root = registerSimple(pipe, dom, 'h', '<div class="c0"><span>v0</span></div>');
  const d = pipe.writeHtml('h', '<div class="c1"><span>v1</span></div>');
  assert.equal(d.route, 'slot-l2-text');
  const st = assertHostLedger(pipe, 'h', 'ORDER-1');
  assert.equal(st.slotPatchL2TextCount, 1, 'slot patch executed exactly once');
  assert.equal(st.totalWrites, 1);
  assertDomMatchesHtml(dom, root, '<div class="c1"><span>v1</span></div>');
  // The direct patch-slots path classifies without the keyed planner:
  // planReconcile must run at most once per immediate write (0 here), and the
  // slot-patch executor stage above ran exactly once.
  assert.ok(planCalls <= 1, `planReconcile ran ${planCalls} times for one immediate write (must be <= 1)`);
});

test('ORDER-2: coalesced flush commits exactly once per batch; repeated flush is a no-op', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimple(pipe, dom, 'h', '<div>0</div>');

  pipe.writeHtml('h', '<div>1</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>2</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>3</div>', { coalesce: true });
  assert.equal(pipe.commitQueue.hasPending('h'), true);
  assert.equal(pipe.getHostStats('h').domCommitCount, 0, 'nothing commits before flush');

  pipe.flush('h');
  const st1 = assertHostLedger(pipe, 'h', 'ORDER-2 after flush');
  assert.equal(st1.totalWrites, 3);
  assert.equal(st1.domCommitCount, 1, 'three merged writes commit exactly once');
  assert.equal(pipe.commitQueue.hasPending('h'), false);
  assertDomMatchesHtml(dom, root, '<div>3</div>');

  pipe.flush('h');
  pipe.barrier('h');
  const st2 = assertHostLedger(pipe, 'h', 'ORDER-2 after repeat flush');
  assert.equal(st2.domCommitCount, 1, 'repeat flush must not re-commit');
  assert.equal(pipe.commitQueue.snapshotStats().totalFlushed, 1, 'queue flushed the batch once');
  assertDomMatchesHtml(dom, root, '<div>3</div>');
});

test('ORDER-3: stages run in declared order across a coalesced batch (classify-at-enqueue, commit-at-flush)', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimple(pipe, dom, 'h', '<div>0</div>');

  const order = [];
  const origSetText = dom.setText.bind(dom);
  dom.setText = (node, value, opts) => {
    order.push(`setText:${value}`);
    return origSetText(node, value, opts);
  };

  pipe.writeHtml('h', '<div>1</div>', { coalesce: true });
  order.push('enqueue-1');
  pipe.writeHtml('h', '<div>2</div>', { coalesce: true });
  order.push('enqueue-2');
  assert.deepEqual(order, ['enqueue-1', 'enqueue-2'], 'no DOM stage runs before flush');

  pipe.flush('h');
  order.push('after-flush');
  assert.equal(order[order.length - 1], 'after-flush');
  assert.equal(order.filter((e) => e.startsWith('setText:')).length, 1, 'DOM stage ran exactly once at flush');
  assertDomMatchesHtml(dom, root, '<div>2</div>');
  assertHostLedger(pipe, 'h', 'ORDER-3');
});

test('ERROR-1: throwing executor on immediate write prevents later stages, accounts the write, next run is clean', () => {
  const dom = createDomAdapter();
  let failSetText = true;
  const origSetText = dom.setText.bind(dom);
  dom.setText = (node, value, opts) => {
    if (failSetText) throw new Error('setText-boom');
    return origSetText(node, value, opts);
  };
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimple(pipe, dom, 'h', '<div>a</div>');

  // The failing run must not silently drop the write from the ledger: exactly
  // one suppressed entry accounts for the aborted execution.
  const d = pipe.writeHtml('h', '<div>b</div>');
  assert.equal(d.route, 'l3', 'executor failure degrades to honest L3 accounting');
  const st1 = assertHostLedger(pipe, 'h', 'ERROR-1 after failure');
  assert.equal(st1.totalWrites, 1);
  assert.equal(st1.l3FallbackCount, 1, 'aborted write accounted exactly once by the L3 execution bucket');
  assert.equal(st1.executionBucketSum, 1, 'no execution bucket double-counts the aborted write');
  assertDomMatchesHtml(dom, root, '<div>b</div>');

  failSetText = false;
  const d2 = pipe.writeHtml('h', '<div>c</div>');
  assert.equal(d2.route, 'slot-l2-text', 'next run after the error executes normally (not poisoned)');
  const st2 = assertHostLedger(pipe, 'h', 'ERROR-1 after recovery');
  assert.equal(st2.totalWrites, 2);
  assert.equal(pipe.getHostState('h').lastCommittedHtml, '<div>c</div>');
  assertDomMatchesHtml(dom, root, '<div>c</div>');
});

test('ERROR-2: hostile writeOptions (throwing slotData getter) prevents later stages without poisoning the host', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimple(pipe, dom, 'h', '<div>a</div>');

  const hostileOpts = {};
  Object.defineProperty(hostileOpts, 'slotData', { get() { throw new Error('slotData-boom'); } });

  const d = pipe.writeHtml('h', '<div>b</div>', hostileOpts);
  assert.equal(d.route, 'l3', 'describe-stage failure degrades to L3, later stages skipped');
  const st1 = assertHostLedger(pipe, 'h', 'ERROR-2 after hostile options');
  assert.equal(st1.totalWrites, 1);
  assert.equal(st1.l3FallbackCount, 1, 'describe-stage failure accounted once by L3');
  assertDomMatchesHtml(dom, root, '<div>b</div>');

  const d2 = pipe.writeHtml('h', '<div>c</div>');
  assert.equal(d2.route, 'slot-l2-text', 'host usable immediately after the hostile call');
  assertDomMatchesHtml(dom, root, '<div>c</div>');
  assertHostLedger(pipe, 'h', 'ERROR-2 after recovery');
});

test('ERROR-3: classifier/planner failure falls back to L3 once and leaves the next run clean', () => {
  const dom = createDomAdapter();
  let planCalls = 0;
  const pipe = createFragmentPipeline({
    domAdapter: dom,
    planReconcile: () => { planCalls += 1; throw new Error('plan-boom'); },
  });
  const root = dom.createElement('div');
  pipe.registerFragmentHost('list', { rootNode: root, templateSpec: LIST_TPL, htmlInitial: LIST_0 });

  const d = pipe.writeHtml('list', LIST_1);
  assert.equal(d.route, 'l3');
  assert.ok(planCalls >= 1, 'planner stage was attempted');
  const st1 = assertHostLedger(pipe, 'list', 'ERROR-3 after planner failure');
  assert.equal(st1.l3FallbackCount, 1, 'exactly one L3 execution accounts for the write');
  assert.equal(st1.keyedReconcileCount, 0);
  assertDomMatchesHtml(dom, root, LIST_1);

  const d2 = pipe.writeHtml('list', 'hello');
  assert.equal(d2.route, 'textOnly-l2', 'fast-path stages unaffected by the earlier planner failure');
  assertHostLedger(pipe, 'list', 'ERROR-3 after recovery');
});

test('ERROR-4: coalesced commit failure does not abort the flush and the queue does not retry it', () => {
  const dom = createDomAdapter();
  let failSetText = true;
  const origSetText = dom.setText.bind(dom);
  dom.setText = (node, value, opts) => {
    if (failSetText) throw new Error('setText-boom');
    return origSetText(node, value, opts);
  };
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimple(pipe, dom, 'h', '<div>a</div>');

  pipe.writeHtml('h', '<div>b</div>', { coalesce: true });
  pipe.flush('h');
  assert.equal(pipe.commitQueue.hasPending('h'), false, 'failed commit is settled, not left pending');
  const st1 = assertHostLedger(pipe, 'h', 'ERROR-4 after failed flush');
  assert.equal(st1.totalWrites, 1);

  failSetText = false;
  pipe.flush('h');
  assert.equal(pipe.commitQueue.hasPending('h'), false, 'second flush does not resurrect the failed commit');
  assertHostLedger(pipe, 'h', 'ERROR-4 after second flush');

  pipe.writeHtml('h', '<div>c</div>');
  assert.equal(pipe.getHostState('h').lastCommittedHtml, '<div>c</div>');
  assertDomMatchesHtml(dom, root, '<div>c</div>');
});

test('DUP-1: duplicate host registration replaces once; stale pending writes never execute against the new root', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root1 = registerSimple(pipe, dom, 'h', '<div>0</div>');

  pipe.writeHtml('h', '<div>1</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>2</div>', { coalesce: true });
  assert.equal(pipe.commitQueue.hasPending('h'), true);

  const root2 = dom.createElement('div');
  pipe.registerFragmentHost('h', { rootNode: root2, htmlInitial: '<div>9</div>' });

  // Replace contract: old pending writes are suppressed on the global ledger
  // exactly once, and the new host starts with a clean ledger.
  const g = pipe.getGlobalStats();
  assert.equal(g.totalWrites, 2);
  assert.equal(g.coalescedSuppressedCount, 2, 'discarded pending writes accounted once');
  assert.equal(g.ledgerBalanced, true);
  assert.equal(pipe.commitQueue.hasPending('h'), false, 'stale queue entry removed by replacement');
  const fresh = pipe.getHostStats('h');
  assert.equal(fresh.totalWrites, 0, 'replacement host starts a fresh ledger');

  pipe.flush('h');
  assertDomMatchesHtml(dom, root2, '<div>9</div>');
  assertDomMatchesHtml(dom, root1, '<div>0</div>');

  pipe.writeHtml('h', '<div>10</div>');
  assertDomMatchesHtml(dom, root2, '<div>10</div>');
  assertHostLedger(pipe, 'h', 'DUP-1 new host');
  assert.equal(pipe.getGlobalStats().ledgerBalanced, true);
});

test('ERROR-5: WeakMap fast-path executor failures degrade to honest L3 and keep the ledger balanced', () => {
  // textOnly: custom-adapter executeCustomAdapterTextFastPath calls setText.
  {
    const adapter = createWeakMapAttrAdapter();
    let failSetText = true;
    const origSetText = adapter.setText.bind(adapter);
    adapter.setText = (node, value) => {
      if (failSetText) throw new Error('weak-setText-boom');
      return origSetText(node, value);
    };
    const pipe = createFragmentPipeline({ domAdapter: adapter });
    const root = adapter.createElement('div');
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: 'init' });

    const d = pipe.writeHtml('h', 'next');
    assert.equal(d.route, 'l3', 'fast-path executor failure degrades to honest L3');
    const st1 = assertHostLedger(pipe, 'h', 'ERROR-5 textOnly after failure');
    assert.equal(st1.totalWrites, 1);
    assert.equal(st1.l3FallbackCount, 1, 'aborted fast-path write accounted exactly once by L3');
    assert.equal(adapter.getText(root), 'next', 'DOM converges to target after L3 degrade');

    failSetText = false;
    const d2 = pipe.writeHtml('h', 'again');
    assert.notEqual(d2.route, 'l3', 'next run after fast-path failure executes normally');
    assert.equal(adapter.getText(root), 'again');
    assertHostLedger(pipe, 'h', 'ERROR-5 textOnly after recovery');
  }

  // emptyClear: multiple children -> removeChild loop; throw on the first child.
  {
    const adapter = createWeakMapAttrAdapter();
    let failRemoveChild = true;
    const origRemoveChild = adapter.removeChild.bind(adapter);
    adapter.removeChild = (parent, child) => {
      if (failRemoveChild) throw new Error('weak-removeChild-boom');
      return origRemoveChild(parent, child);
    };
    const pipe = createFragmentPipeline({ domAdapter: adapter });
    const root = adapter.createElement('div');
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: 'a' });
    // Give the root two children so emptyClear must go through removeChild.
    const extra = adapter.createTextNode('b');
    adapter.insertBefore(root, extra, null);
    assert.equal(adapter.getText(root), 'ab');

    const d = pipe.writeHtml('h', '');
    assert.equal(d.route, 'l3', 'emptyClear executor failure degrades to honest L3');
    const st1 = assertHostLedger(pipe, 'h', 'ERROR-5 emptyClear after failure');
    assert.equal(st1.totalWrites, 1);
    // The WeakMap setInnerHTML fallback goes through the throwing removeChild
    // too, so the L3 degrade is itself unrecoverable and the write is
    // accounted exactly once in the suppressed bucket instead of L3.
    assert.ok(st1.l3FallbackCount + st1.coalescedSuppressedCount >= 1, 'aborted emptyClear write accounted once (L3 or suppressed)');
    assert.equal(st1.executionBucketSum + st1.coalescedSuppressedCount, st1.totalWrites, 'aborted write accounted exactly once');
    // The adapter refuses every removal while the flag is on, so the DOM
    // cannot converge yet; the fail flag is restored before the next write.
    assert.equal(adapter.getText(root), 'ab', 'DOM unchanged while adapter refuses removals');

    failRemoveChild = false;
    pipe.writeHtml('h', 'filled');
    assert.equal(adapter.getText(root), 'filled');
    assertHostLedger(pipe, 'h', 'ERROR-5 emptyClear after recovery');
  }
});

test('ERROR-6: hostile writeOptions getters read after describe (coalesce/immediate/slotName) do not strand totalWrites', () => {
  const cases = [
    {
      label: 'coalesce getter',
      field: 'coalesce',
      html: '<div>b</div>',
      // A coalesce getter that throws must degrade to immediate honest L3;
      // the write must never be left pending in the queue.
      following: '<div>c</div>',
    },
    {
      label: 'immediate getter',
      field: 'immediate',
      html: '<div>b</div>',
      following: '<div>c</div>',
    },
    {
      label: 'slotName getter',
      field: 'slotName',
      // textOnly html so slotName is read on the fast-path branch.
      html: 'b',
      following: 'c',
    },
  ];
  for (const c of cases) {
    const dom = createTestDom();
    const pipe = createFragmentPipeline({ domAdapter: dom });
    const root = registerSimple(pipe, dom, 'h', '<div>a</div>');

    const hostile = {};
    Object.defineProperty(hostile, c.field, { get() { throw new Error(`${c.field}-boom`); } });

    const d = pipe.writeHtml('h', c.html, hostile);
    assert.equal(d.route, 'l3', `${c.label}: hostile read degrades to honest L3`);
    const st1 = assertHostLedger(pipe, 'h', `ERROR-6 ${c.label} after hostile call`);
    assert.equal(st1.totalWrites, 1);
    assert.equal(st1.l3FallbackCount, 1, `${c.label}: aborted write accounted exactly once by L3`);
    assert.equal(pipe.commitQueue.hasPending('h'), false, `${c.label}: nothing left pending after degrade`);
    assertDomMatchesHtml(dom, root, c.html);

    const d2 = pipe.writeHtml('h', c.following);
    assert.notEqual(d2.route, 'l3', `${c.label}: host usable immediately after the hostile call`);
    assertDomMatchesHtml(dom, root, c.following);
    assertHostLedger(pipe, 'h', `ERROR-6 ${c.label} after recovery`);
  }
});

test('ERROR-7: describe-stage failure on an already-pinned host stays a pinned write', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimple(pipe, dom, 'h', '<div>a</div>');

  // Pin the host circuit with repeated honest L3 fallbacks (unknown skeletons).
  for (let i = 0; i < 6; i += 1) {
    pipe.writeHtml('h', `<table><tbody><tr><td>${i}</td></tr></tbody></table>`);
  }
  assert.equal(pipe.getHostState('h').pinned, true, 'host circuit pinned');
  const before = pipe.getHostStats('h');
  assert.equal(before.pinnedFallbackCount, 0);

  const hostile = {};
  Object.defineProperty(hostile, 'slotData', { get() { throw new Error('slotData-boom'); } });
  const d = pipe.writeHtml('h', '<div>b</div>', hostile);
  assert.equal(d.route, 'l3');
  assert.equal(d.pinnedWrite, true, 'pinned host describe failure keeps pinnedWrite=true');
  const after = pipe.getHostStats('h');
  assertHostLedger(pipe, 'h', 'ERROR-7 after pinned describe failure');
  assert.equal(after.pinnedFallbackCount, before.pinnedFallbackCount + 1, 'pinned fallback bucket accounts the write');
  assert.equal(after.l3FallbackCount, before.l3FallbackCount + 1);
  assert.equal(after.circuitOpenCount, before.circuitOpenCount, 'circuitRecordL3 must not re-fire for an already-pinned write');
  assertDomMatchesHtml(dom, root, '<div>b</div>');

  pipe.writeHtml('h', '<div>c</div>');
  assertDomMatchesHtml(dom, root, '<div>c</div>');
  assertHostLedger(pipe, 'h', 'ERROR-7 after recovery');
});

test('ERROR-8: hostile classify/getter reads (classifyArgs, fragmentSlotName, onClassified) never strand totalWrites', () => {
  const mkHostile = (field) => {
    const o = {};
    Object.defineProperty(o, field, { get() { throw new Error(`${field}-boom`); } });
    return o;
  };
  for (const field of ['classifyArgs', 'fragmentSlotName']) {
    for (const coalesce of [false, true]) {
      const dom = createTestDom();
      const pipe = createFragmentPipeline({ domAdapter: dom });
      const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
      const opts = mkHostile(field);
      if (coalesce) opts.coalesce = true;
      let d;
      assert.doesNotThrow(() => { d = pipe.writeHtml('h', '<div>b</div>', opts); }, `${field} coalesce=${coalesce} must not throw`);
      if (coalesce) {
        // Coalesced writes are pending (unaccounted) until flush by design;
        // the hostile classify read must not strand the flush either.
        pipe.flush('h');
        assert.equal(pipe.commitQueue.hasPending('h'), false);
      }
      const st = assertHostLedger(pipe, 'h', `ERROR-8 ${field} coalesce=${coalesce}`);
      assert.equal(st.totalWrites, 1);
      assert.equal(st.executionBucketSum + st.coalescedSuppressedCount, 1);
      assertDomMatchesHtml(dom, root, '<div>b</div>');
      pipe.writeHtml('h', '<div>c</div>', { coalesce: false });
      assertDomMatchesHtml(dom, root, '<div>c</div>');
      assertHostLedger(pipe, 'h', `ERROR-8 ${field} coalesce=${coalesce} recovery`);
    }
  }
  // onClassified hostile getter: patch already applied; must not throw / strand
  {
    const dom = createTestDom();
    const pipe = createFragmentPipeline({ domAdapter: dom });
    const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
    const hostile = mkHostile('onClassified');
    let d;
    assert.doesNotThrow(() => { d = pipe.writeHtml('h', '<div>b</div>', hostile); });
    assert.equal(d.route, 'slot-l2-text');
    assertHostLedger(pipe, 'h', 'ERROR-8 onClassified');
    assertDomMatchesHtml(dom, root, '<div>b</div>');
    pipe.writeHtml('h', '<div>c</div>');
    assertHostLedger(pipe, 'h', 'ERROR-8 onClassified recovery');
  }
});

test('ERROR-9: hostile runKernelStep/onLayoutDelta on fast-path and patch-slots do not double-account', () => {
  for (const field of ['runKernelStep', 'onLayoutDelta']) {
    // fast-path textOnly-l2
    {
      const dom = createTestDom();
      const pipe = createFragmentPipeline({ domAdapter: dom });
      const root = dom.createElement('div');
      pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: 'a' });
      const hostile = {};
      Object.defineProperty(hostile, field, { get() { throw new Error(`${field}-boom`); } });
      let d;
      assert.doesNotThrow(() => { d = pipe.writeHtml('h', 'b', hostile); }, `${field} fast-path must not throw`);
      assert.equal(d.route, 'textOnly-l2');
      const st = assertHostLedger(pipe, 'h', `ERROR-9 ${field} fast-path`);
      assert.equal(st.totalWrites, 1);
      assert.equal(st.coalescedSuppressedCount, 0, `${field} fast-path: no suppressed double-count`);
      assert.equal(dom.getText(root), 'b');
      pipe.writeHtml('h', 'c');
      assertHostLedger(pipe, 'h', `ERROR-9 ${field} fast-path recovery`);
    }
    // patch-slots slot-l2-text
    {
      const dom = createTestDom();
      const pipe = createFragmentPipeline({ domAdapter: dom });
      const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
      const hostile = {};
      Object.defineProperty(hostile, field, { get() { throw new Error(`${field}-boom`); } });
      let d;
      assert.doesNotThrow(() => { d = pipe.writeHtml('h', '<div>b</div>', hostile); }, `${field} patch-slots must not throw`);
      assert.equal(d.route, 'slot-l2-text');
      const st = assertHostLedger(pipe, 'h', `ERROR-9 ${field} patch-slots`);
      assert.equal(st.totalWrites, 1);
      assert.equal(st.coalescedSuppressedCount, 0, `${field} patch-slots: no suppressed double-count`);
      assertDomMatchesHtml(dom, root, '<div>b</div>');
      pipe.writeHtml('h', '<div>c</div>');
      assertHostLedger(pipe, 'h', `ERROR-9 ${field} patch-slots recovery`);
    }
    // patch-slots via forced L3 degrade after setText failure + hostile getter (reviewer probe shape)
    {
      const dom = createDomAdapter();
      let failSetText = true;
      const origSetText = dom.setText.bind(dom);
      dom.setText = (node, value, opts) => {
        if (failSetText) throw new Error('setText-boom');
        return origSetText(node, value, opts);
      };
      const pipe = createFragmentPipeline({ domAdapter: dom });
      const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
      const hostile = {};
      Object.defineProperty(hostile, field, { get() { throw new Error(`${field}-boom`); } });
      let d;
      assert.doesNotThrow(() => { d = pipe.writeHtml('h', '<div>b</div>', hostile); }, `${field} degrade must not throw`);
      assert.equal(d.route, 'l3');
      const st = assertHostLedger(pipe, 'h', `ERROR-9 ${field} degrade`);
      assert.equal(st.totalWrites, 1);
      assert.equal(st.executionBucketSum + st.coalescedSuppressedCount, 1);
      assertDomMatchesHtml(dom, root, '<div>b</div>');
      failSetText = false;
      pipe.writeHtml('h', '<div>c</div>');
      assertHostLedger(pipe, 'h', `ERROR-9 ${field} degrade recovery`);
    }
  }
});

test('ERROR-10: hostile getters on emptyClear and coalesced-flush paths keep ledger balanced', () => {
  for (const field of ['runKernelStep', 'onLayoutDelta']) {
    const dom = createTestDom();
    const pipe = createFragmentPipeline({ domAdapter: dom });
    const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
    const hostile = {};
    Object.defineProperty(hostile, field, { get() { throw new Error(`${field}-boom`); } });
    let d;
    assert.doesNotThrow(() => { d = pipe.writeHtml('h', '', hostile); }, `${field} emptyClear must not throw`);
    assert.equal(d.route, 'emptyClear');
    const st = assertHostLedger(pipe, 'h', `ERROR-10 ${field} emptyClear`);
    assert.equal(st.coalescedSuppressedCount, 0);
    assertDomMatchesHtml(dom, root, '');
    pipe.writeHtml('h', '<div>c</div>');
    assertHostLedger(pipe, 'h', `ERROR-10 ${field} emptyClear recovery`);
  }
  // coalesced flush with classifyArgs hostile snapshot: spread at enqueue copies the getter?
  // host._pendingWriteOptions = {...wOpts} copies enumerable own getters by value (throws at enqueue would
  // be caught as classify/options degrade); either way ledger must balance and flush must not throw.
  {
    const dom = createTestDom();
    const pipe = createFragmentPipeline({ domAdapter: dom });
    const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
    const hostile = { coalesce: true };
    Object.defineProperty(hostile, 'fragmentSlotName', { get() { throw new Error('fragmentSlotName-boom'); } });
    assert.doesNotThrow(() => { pipe.writeHtml('h', '<div>b</div>', hostile); });
    assert.doesNotThrow(() => { pipe.flush('h'); });
    assertHostLedger(pipe, 'h', 'ERROR-10 coalesced flush hostile');
    pipe.writeHtml('h', '<div>c</div>');
    assertHostLedger(pipe, 'h', 'ERROR-10 coalesced flush recovery');
    assertDomMatchesHtml(dom, root, '<div>c</div>');
  }
});

test('DUP-2: duplicate slot identity in one host spec resolves to one slot patched exactly once', () => {
  const dom = createDomAdapter();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = dom.createElement('div');
  let patchCalls = 0;
  // Two registry keys naming the same IR slotName: the host must expose one
  // slot state for 'clock' and a text update must patch it exactly once.
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<span>1234</span>',
    slots: {
      clockA: { slotName: 'clock', isFixedFrame: true },
      clockB: { slotName: 'clock', isFixedFrame: true },
    },
    onTextSlotPatch: () => { patchCalls += 1; return { tier: 1, reason: 'hook-ok' }; },
  });

  const d = pipe.writeHtml('h', '<span>5678</span>');
  assert.equal(d.route.includes('l1') || d.route === 'textOnly-l1', true);
  assert.equal(patchCalls, 1, 'L1 text slot patch hook invoked exactly once');
  assert.equal(pipe.getSlotState('h', 'clock').text, '5678');
  assertHostLedger(pipe, 'h', 'DUP-2');
});

test('DUP-3: repeated textOnly writes at the same value are noops after the first (stage runs once)', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = dom.createElement('span');
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: 'init' });

  const d1 = pipe.writeHtml('h', 'same');
  assert.notEqual(d1.route, 'noop');
  const mutations = dom.stats.totalDomMutations;
  for (let i = 0; i < 3; i += 1) {
    const d = pipe.writeHtml('h', 'same');
    assert.equal(d.route, 'noop', `repeat ${i + 1} must be a noop`);
  }
  assert.equal(dom.stats.totalDomMutations, mutations, 'noop stages perform zero DOM writes');
  const st = assertHostLedger(pipe, 'h', 'DUP-3');
  assert.equal(st.totalWrites, 4);
  assert.equal(st.noopCount, 3);
  assert.equal(st.planReconcileCalls, 0);
});

test('ERROR-11: hostile layoutBridge getters on patch-slots and fast-path do not poison the ledger', () => {
  for (const field of ['layoutDelta', 'kernelStep', 'step', 'markDirty']) {
    // patch-slots slot-l2-text: bridge getter throws after bucket bump; healed write must still balance
    {
      let boom = true;
      const bridge = {};
      Object.defineProperty(bridge, field, {
        enumerable: true,
        get() { if (boom) throw new Error(`bridge-${field}-boom`); return undefined; },
      });
      const dom = createTestDom();
      const pipe = createFragmentPipeline({ domAdapter: dom, layoutBridge: bridge });
      const root = registerSimple(pipe, dom, 'h', '<div>a</div>');
      let d1;
      assert.doesNotThrow(() => { d1 = pipe.writeHtml('h', '<div>b</div>'); }, `${field} patch-slots w1`);
      assertDomMatchesHtml(dom, root, '<div>b</div>');
      let d2;
      assert.doesNotThrow(() => { d2 = pipe.writeHtml('h', '<div>c</div>'); }, `${field} patch-slots w2`);
      assertDomMatchesHtml(dom, root, '<div>c</div>');
      boom = false;
      const d3 = pipe.writeHtml('h', '<div>d</div>');
      assertHostLedger(pipe, 'h', `ERROR-11 ${field} patch-slots`);
      assert.equal(pipe.getHostState('h').lastCommittedHtml, '<div>d</div>', `${field} patch-slots committed`);
      assertDomMatchesHtml(dom, root, '<div>d</div>');
    }
    // fast-path textOnly-l2
    {
      let boom = true;
      const bridge = {};
      Object.defineProperty(bridge, field, {
        enumerable: true,
        get() { if (boom) throw new Error(`bridge-${field}-boom`); return undefined; },
      });
      const dom = createTestDom();
      const pipe = createFragmentPipeline({ domAdapter: dom, layoutBridge: bridge });
      const root = dom.createElement('div');
      pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: 'a' });
      let d1;
      assert.doesNotThrow(() => { d1 = pipe.writeHtml('h', 'b'); }, `${field} fast-path w1`);
      assert.equal(d1.route, 'textOnly-l2', `${field} fast-path route`);
      let d2;
      assert.doesNotThrow(() => { d2 = pipe.writeHtml('h', 'c'); }, `${field} fast-path w2`);
      boom = false;
      pipe.writeHtml('h', 'd');
      assertHostLedger(pipe, 'h', `ERROR-11 ${field} fast-path`);
      assert.equal(dom.getText(root), 'd', `${field} fast-path DOM`);
    }
  }
});

test('ERROR-12: hostile keyed hooks keep keyed-reconcile route and balanced ledger', () => {
  for (const field of ['onSlotsRemap', 'onL2StructuralChange']) {
    const dom = createTestDom();
    const pipe = createFragmentPipeline({ domAdapter: dom });
    const root = dom.createElement('div');
    pipe.registerFragmentHost('list', {
      rootNode: root, templateSpec: LIST_TPL, htmlInitial: LIST_0,
    });
    const hostile = {};
    Object.defineProperty(hostile, field, { get() { throw new Error(`${field}-boom`); } });
    let d;
    assert.doesNotThrow(() => { d = pipe.writeHtml('list', LIST_1, hostile); }, `${field} keyed must not throw`);
    assert.equal(d.route, 'keyed-reconcile', `${field} keyed route preserved`);
    assertHostLedger(pipe, 'list', `ERROR-12 ${field}`);
    assertDomMatchesHtml(dom, root, LIST_1);
    const d2 = pipe.writeHtml('list', LIST_0.replace('B', 'B2'));
    assertHostLedger(pipe, 'list', `ERROR-12 ${field} recovery`);
  }
});
