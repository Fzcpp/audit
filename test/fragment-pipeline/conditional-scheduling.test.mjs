import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline } from '../../src/fragment-pipeline/pipeline.mjs';
import { createTestDom, assertDomMatchesHtml } from './helpers.mjs';

// M143 adversarial audit: conditional (coalesced) scheduling determinism.
// Each test pins one confirmed defect: enqueue-time snapshot, commit-time pin state,
// flush settlement (incl. re-entrant enqueue and direct commitQueue.flush()), and
// commit-failure isolation. Ledger identity sum(buckets) + suppressed === totalWrites
// must hold after every sequence.

const SLOT_TPL = '<div><span>${t}</span></div>';
const divHtml = (t) => `<div><span>${t}</span></div>`;

function registerSlotHost(pipe, dom, hostId, initial = 'a', extra = {}) {
  const root = dom.createElement('div');
  pipe.registerFragmentHost(hostId, {
    rootNode: root,
    htmlInitial: divHtml(initial),
    knownTemplates: [SLOT_TPL],
    ...extra,
  });
  return root;
}

test('M143-1: re-entrant coalesce enqueue during flush commit keeps its options and ledger', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSlotHost(pipe, dom, 'h');

  const innerCalls = [];
  let innerEnqueued = false;
  pipe.writeHtml('h', divHtml('b'), {
    coalesce: true,
    onL2TextUpdate: () => {
      if (!innerEnqueued) {
        innerEnqueued = true;
        pipe.writeHtml('h', divHtml('c'), {
          coalesce: true,
          onL2TextUpdate: (hostId, info, text) => innerCalls.push(text),
        });
      }
    },
  });

  pipe.flush('h');
  assertDomMatchesHtml(dom, root, divHtml('b'));
  assert.equal(pipe.commitQueue.hasPending('h'), true, 're-entrant enqueue must survive the flush that triggered it');

  pipe.flush('h');
  assertDomMatchesHtml(dom, root, divHtml('c'));
  assert.deepEqual(innerCalls, ['c'], 're-entrant write commits with its own enqueue-time options');
  const st = pipe.getHostStats('h');
  assert.equal(st.totalWrites, 2);
  assert.equal(st.ledgerBalanced, true);

  // A further coalesced batch still settles exactly.
  pipe.writeHtml('h', divHtml('d1'), { coalesce: true });
  pipe.writeHtml('h', divHtml('d2'), { coalesce: true });
  pipe.flush('h');
  assertDomMatchesHtml(dom, root, divHtml('d2'));
  const st2 = pipe.getHostStats('h');
  assert.equal(st2.coalescedSuppressedCount, 1);
  assert.equal(st2.ledgerBalanced, true);
});

test('M143-2: unregisterFragmentHost discarding pending coalesced writes keeps global ledger balanced', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom, coalesce: true });
  const root = dom.createElement('div');
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div>0</div>' });
  pipe.writeHtml('h', '<div>1</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>2</div>', { coalesce: true });

  assert.equal(pipe.unregisterFragmentHost('h'), true);
  const g = pipe.getGlobalStats();
  assert.equal(g.totalWrites, 2);
  assert.equal(g.coalescedSuppressedCount, 2, 'discarded pending writes are suppressed, not executed');
  assert.equal(g.ledgerBalanced, true);

  // Re-registering the same hostId starts a clean host; global ledger stays balanced.
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div>0</div>' });
  pipe.writeHtml('h', '<div>9</div>', { coalesce: true });
  pipe.flush('h');
  assertDomMatchesHtml(dom, root, '<div>9</div>');
  assert.equal(pipe.getGlobalStats().ledgerBalanced, true);
});

test('M143-3: host pinned after enqueue commits via pinned L3 at flush, never incremental patch', () => {
  const dom = createTestDom();
  const rootA = dom.createElement('div');
  const rootB = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('A', { rootNode: rootA, sharedCircuit: true, circuitKey: 'shared-k', htmlInitial: '' });
  pipe.registerFragmentHost('B', {
    rootNode: rootB, sharedCircuit: true, circuitKey: 'shared-k',
    htmlInitial: divHtml('a'), knownTemplates: [SLOT_TPL],
  });

  pipe.writeHtml('B', divHtml('b'), { coalesce: true });
  assert.equal(pipe.commitQueue.hasPending('B'), true);

  // Trip the shared circuit through host A (6 L3-class writes inside the window).
  for (let i = 0; i < 6; i += 1) {
    pipe.writeHtml('A', `<table><tr><td>${i}</td></tr></table>`);
  }
  assert.equal(pipe.getHostState('A').pinned, true);
  assert.equal(pipe.getHostState('B').pinned, true, 'shared circuitKey pins B too');

  pipe.flush('B');
  const dec = pipe.lastDecision('B');
  assert.equal(dec.route, 'l3', 'pinned-at-flush commit must be honest L3');
  assert.equal(dec.pinnedWrite, true);
  assert.equal(dec.coalescedCommit, true, 'pinned coalesced commit must carry coalescedCommit flag');
  const st = pipe.getHostStats('B');
  assert.equal(st.l3FallbackCount, 1);
  assert.equal(st.slotPatchL2TextCount, 0, 'no incremental slot patch while pinned');
  assert.equal(st.ledgerBalanced, true);
  assertDomMatchesHtml(dom, rootB, divHtml('b'));
});

test('M143-4: caller-side mutation of writeOptions after coalesce enqueue cannot rewrite the pending commit', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSlotHost(pipe, dom, 'h');

  const calls = [];
  const wOpts = { coalesce: true, onL2TextUpdate: () => calls.push('spy1') };
  pipe.writeHtml('h', divHtml('b'), wOpts);
  wOpts.onL2TextUpdate = () => calls.push('spy2');
  wOpts.coalesce = false;

  pipe.flush('h');
  assert.deepEqual(calls, ['spy1'], 'enqueue-time options snapshot wins at flush');
  assertDomMatchesHtml(dom, root, divHtml('b'));
  assert.equal(pipe.getHostStats('h').ledgerBalanced, true);
});

test('M143-5: direct commitQueue.flush() settles the pipeline ledger identically to pipeline.flush()', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSlotHost(pipe, dom, 'h');

  pipe.writeHtml('h', divHtml('b1'), { coalesce: true });
  pipe.writeHtml('h', divHtml('b2'), { coalesce: true });
  pipe.writeHtml('h', divHtml('b3'), { coalesce: true });
  pipe.commitQueue.flush('h'); // bypasses pipeline.flush() bookkeeping entirely

  assertDomMatchesHtml(dom, root, divHtml('b3'));
  const st = pipe.getHostStats('h');
  assert.equal(st.totalWrites, 3);
  assert.equal(st.executionBucketSum, 1);
  assert.equal(st.coalescedSuppressedCount, 2);
  assert.equal(st.ledgerBalanced, true);

  pipe.flush('h'); // empty flush afterwards must not double-count
  assert.equal(pipe.getHostStats('h').ledgerBalanced, true);
  assert.equal(pipe.getHostStats('h').coalescedSuppressedCount, 2);
});

test('M143-6: adapter throwing during coalesced commit degrades to L3, flush() never throws, ledger balances', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const origSetText = dom.setText.bind(dom);
  dom.setText = (target, value, opts) => {
    if (String(value) === 'BOOM') throw new Error('adapter-boom');
    return origSetText(target, value, opts);
  };
  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('h', {
    rootNode: root, htmlInitial: divHtml('a'), knownTemplates: [SLOT_TPL],
  });

  pipe.writeHtml('h', divHtml('x1'), { coalesce: true });
  pipe.writeHtml('h', divHtml('BOOM'), { coalesce: true });
  assert.doesNotThrow(() => pipe.flush('h'), 'one bad coalesced commit must not throw out of flush()');

  const dec = pipe.lastDecision('h');
  assert.equal(dec.route, 'l3', 'failing incremental commit falls back to honest L3');
  assertDomMatchesHtml(dom, root, divHtml('BOOM'));
  const st = pipe.getHostStats('h');
  assert.equal(st.l3FallbackCount, 1);
  assert.equal(st.ledgerBalanced, true);

  // Recovery: the next ordinary write converges normally.
  pipe.writeHtml('h', divHtml('recovered'));
  assertDomMatchesHtml(dom, root, divHtml('recovered'));
  assert.equal(pipe.getHostStats('h').ledgerBalanced, true);
});

test('M143-7: global flush() isolates a host whose commit is unrecoverable; other hosts still commit', () => {
  const dom = createTestDom();
  const badRoot = dom.createElement('div');
  const goodRoot = dom.createElement('div');
  const origSetInnerHTML = dom.setInnerHTML.bind(dom);
  dom.setInnerHTML = (rootNode, html) => {
    if (rootNode === badRoot && String(html).includes('BOOM')) throw new Error('setInnerHTML-boom');
    return origSetInnerHTML(rootNode, html);
  };
  const origSetText = dom.setText.bind(dom);
  dom.setText = (target, value, opts) => {
    if (String(value) === 'BOOM') throw new Error('adapter-boom');
    return origSetText(target, value, opts);
  };

  const pipe = createFragmentPipeline({ domAdapter: dom });
  pipe.registerFragmentHost('bad', {
    rootNode: badRoot, htmlInitial: divHtml('a'), knownTemplates: [SLOT_TPL],
  });
  pipe.registerFragmentHost('good', {
    rootNode: goodRoot, htmlInitial: divHtml('a'), knownTemplates: [SLOT_TPL],
  });

  // Enqueue the failing host first so an aborting flush would strand 'good'.
  pipe.writeHtml('bad', divHtml('BOOM'), { coalesce: true });
  pipe.writeHtml('good', divHtml('g1'), { coalesce: true });

  assert.doesNotThrow(() => pipe.flush(), 'global flush must not abort on one host commit failure');
  assertDomMatchesHtml(dom, goodRoot, divHtml('g1'));
  assert.equal(pipe.getHostStats('good').ledgerBalanced, true);
  assert.equal(pipe.getHostStats('bad').ledgerBalanced, true, 'unrecoverable commit counted as suppressed');
  assert.equal(pipe.getGlobalStats().ledgerBalanced, true);
});

test('M143-8: unknown hosts and invalid arguments throw explicitly, never silently no-op', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = dom.createElement('div');
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div>0</div>' });

  assert.throws(() => pipe.writeHtml('missing', '<div>x</div>'), /unknown hostId/);
  assert.throws(() => pipe.flush('missing'), /unknown hostId/);
  assert.throws(() => pipe.getHostStats('missing'), /unknown hostId/);
  assert.throws(() => pipe.setHostVisible('missing', false), /unknown hostId/);
  assert.throws(() => createFragmentPipeline('nope'), TypeError);
  assert.throws(() => pipe.registerFragmentHost('x', {}), TypeError);
  assert.equal(pipe.unregisterFragmentHost('missing'), false);

  // Failed writes above must not corrupt the surviving host's ledger.
  pipe.writeHtml('h', '<div>1</div>');
  assertDomMatchesHtml(dom, root, '<div>1</div>');
  assert.equal(pipe.getHostStats('h').ledgerBalanced, true);

  // Non-object writeOptions is treated as {} (immediate write), not a crash.
  const d = pipe.writeHtml('h', '<div>2</div>', null);
  assert.equal(d.pending, false);
  assertDomMatchesHtml(dom, root, '<div>2</div>');
});
