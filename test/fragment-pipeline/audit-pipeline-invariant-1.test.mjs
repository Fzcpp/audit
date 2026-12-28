import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline, collectLiveDomSlots } from '../../src/fragment-pipeline/pipeline.mjs';
import { createDomAdapter } from '../../src/fragment-pipeline/dom-adapter.mjs';
import { createTestDom, assertDomMatchesHtml } from './helpers.mjs';

// M1208 public-contract invariants for src/fragment-pipeline/pipeline.mjs:
// - Rejected writeHtml inputs (Symbol / throwing conversion) must not consume a
//   totalWrites ledger entry: sum(executionBuckets) + coalescedSuppressedCount
//   === totalWrites holds after every throwing call.
// - Decisions/state handed to callers are snapshots: mutating a returned
//   decision, committedAst, or slot state never rewrites pipeline internals.
// - Direct commitQueue.clear() discards are accounted as suppressed writes.
// - collectLiveDomSlots survives cyclic/shared live DOM without stack overflow.
// Every test here fails against the pre-hardening pipeline.mjs.

function registerSimpleHost(pipe, dom, hostId = 'h', initial = '<div>a</div>') {
  const root = dom.createElement('div');
  pipe.registerFragmentHost(hostId, { rootNode: root, htmlInitial: initial });
  return root;
}

function registerL1SlotHost(pipe, dom) {
  const root = dom.createElement('div');
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<span>1234</span>',
    slots: { clock: { slotName: 'clock', isFixedFrame: true } },
    onTextSlotPatch: () => ({ tier: 1, reason: 'hook-ok' }),
  });
  return root;
}

test('INV-1: writeHtml(Symbol) throws TypeError and leaves the ledger balanced', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimpleHost(pipe, dom);

  assert.throws(() => pipe.writeHtml('h', Symbol('x')), TypeError);
  assert.throws(() => pipe.writeHtml('h', Symbol('x')), /Symbol/);

  const st = pipe.getHostStats('h');
  assert.equal(st.totalWrites, 0, 'rejected Symbol write must not consume totalWrites');
  assert.equal(st.ledgerBalanced, true);
  assertDomMatchesHtml(dom, root, '<div>a</div>');
});

test('INV-2: writeHtml with a throwing string conversion throws and leaves the ledger balanced', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimpleHost(pipe, dom);

  const hostile = { toString() { throw new Error('conversion-boom'); } };
  assert.throws(() => pipe.writeHtml('h', hostile), /conversion-boom/);

  const st = pipe.getHostStats('h');
  assert.equal(st.totalWrites, 0, 'failed conversion must not consume totalWrites');
  assert.equal(st.ledgerBalanced, true);
  assertDomMatchesHtml(dom, root, '<div>a</div>');

  // The host remains fully usable afterwards.
  pipe.writeHtml('h', '<div>b</div>');
  assertDomMatchesHtml(dom, root, '<div>b</div>');
  assert.equal(pipe.getHostStats('h').ledgerBalanced, true);
});

test('INV-3: createFragmentPipeline rejects array options', () => {
  assert.throws(() => createFragmentPipeline([]), TypeError);
  assert.throws(() => createFragmentPipeline('nope'), TypeError);
  assert.throws(() => createFragmentPipeline(null), TypeError);
});

test('INV-4: mutating a returned decision never rewrites the stored lastDecision record', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  registerL1SlotHost(pipe, dom);

  const d = pipe.writeHtml('h', '<span>5678</span>');
  assert.ok(d.slotDetails.length >= 1, 'need a slot detail carrying an executor result');
  const detailWithResult = d.slotDetails.find((s) => s && s.result && typeof s.result === 'object');
  assert.ok(detailWithResult, 'slot detail must carry the L1 result object');
  const origRoute = d.route;
  const origReasons = d.reasons.slice();
  const origTier = detailWithResult.result.tier;

  d.route = 'HACKED';
  d.reasons.length = 0;
  d.slotDetails.length = 0;
  detailWithResult.result.tier = 99;

  const stored = pipe.lastDecision('h');
  assert.equal(stored.route, origRoute);
  assert.deepEqual(stored.reasons, origReasons);
  assert.equal(stored.slotDetails.length >= 1, true);
  const storedDetail = stored.slotDetails.find((s) => s && s.result && typeof s.result === 'object');
  assert.equal(storedDetail.result.tier, origTier, 'nested result object must be snapshot-isolated');

  // The object handed back by writeHtml is a snapshot, not the stored record itself.
  assert.notEqual(pipe.lastDecision('h'), pipe.lastDecision('h'));
});

test('INV-5: immediate-write decision patches (pending/committed) land on the stored record', () => {
  const dom = createDomAdapter();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimpleHost(pipe, dom, 'h', '<div>a</div>');

  const d = pipe.writeHtml('h', '<div>b</div>');
  assert.equal(d.pending, false);
  assert.equal(d.committed, true);
  const stored = pipe.lastDecision('h');
  assert.equal(stored.pending, false, 'stored record must carry pending=false');
  assert.equal(stored.committed, true, 'stored record must carry committed=true');
  assert.equal(stored.lastCommittedHtml, '<div>b</div>');

  // Coalesced commit: the flushed decision record carries coalescedCommit, and
  // mutating a lastDecision() snapshot afterwards does not poison the record.
  pipe.writeHtml('h', '<div>c</div>', { coalesce: true });
  pipe.flush('h');
  const flushed = pipe.lastDecision('h');
  assert.equal(flushed.coalescedCommit, true);
  assert.equal(flushed.lastCommittedHtml, '<div>c</div>');
  flushed.route = 'HACKED';
  assert.notEqual(pipe.lastDecision('h').route, 'HACKED');
  assertDomMatchesHtml(dom, root, '<div>c</div>');
});

test('INV-6: getHostState committedAst is a snapshot; mutating it does not corrupt the host', () => {
  const dom = createDomAdapter();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  registerSimpleHost(pipe, dom, 'h', '<div>a</div>');

  const s1 = pipe.getHostState('h');
  assert.equal(s1.committedAst.tag, '#root');
  s1.committedAst.tag = 'HACKED';
  s1.committedAst.children.push({ type: 'element', tag: 'evil', attrs: {}, classes: [], style: {}, children: [] });
  if (s1.committedAst.children[0] && s1.committedAst.children[0].attrs) {
    s1.committedAst.children[0].attrs.injected = 'x';
  }

  const s2 = pipe.getHostState('h');
  assert.equal(s2.committedAst.tag, '#root');
  assert.deepEqual(s2.committedAst.children.map((c) => c.tag), ['div']);
  assert.equal(s2.committedAst.children[0].attrs.injected, undefined);

  // Host still converges: same-html write is a clean noop against the intact DOM.
  const d = pipe.writeHtml('h', '<div>a</div>');
  assert.equal(d.route, 'noop');
});

test('INV-7: getSlotState returns an isolated snapshot and null for inherited/prototype keys', () => {
  const dom = createDomAdapter();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  registerL1SlotHost(pipe, dom);
  pipe.writeHtml('h', '<span>5678</span>');

  const s1 = pipe.getSlotState('h', 'clock');
  assert.equal(s1.text, '5678');
  assert.equal(s1.lastResult.tier, 1);
  s1.text = 'HACKED';
  s1.lastResult.tier = 99;

  const s2 = pipe.getSlotState('h', 'clock');
  assert.equal(s2.text, '5678');
  assert.equal(s2.lastResult.tier, 1, 'nested lastResult must be snapshot-isolated');

  // Prototype-chain keys are not slot states.
  assert.equal(pipe.getSlotState('h', 'constructor'), null);
  assert.equal(pipe.getSlotState('h', '__proto__'), null);
  assert.equal(pipe.getSlotState('h', 'toString'), null);
  assert.equal(pipe.getSlotState('h', 'missing-slot'), null);
});

test('INV-8: direct commitQueue.clear() accounts discarded writes as suppressed', () => {
  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const root = registerSimpleHost(pipe, dom, 'h', '<div>0</div>');

  pipe.writeHtml('h', '<div>1</div>', { coalesce: true });
  pipe.writeHtml('h', '<div>2</div>', { coalesce: true });
  pipe.commitQueue.clear('h');

  const st = pipe.getHostStats('h');
  assert.equal(st.totalWrites, 2);
  assert.equal(st.coalescedSuppressedCount, 2, 'cleared pending writes are suppressed, not executed');
  assert.equal(st.ledgerBalanced, true);
  assert.equal(pipe.getGlobalStats().ledgerBalanced, true);
  assertDomMatchesHtml(dom, root, '<div>0</div>');

  // A later flush must not double-count the cleared writes, and new writes still work.
  pipe.flush('h');
  assert.equal(pipe.getHostStats('h').coalescedSuppressedCount, 2);
  pipe.writeHtml('h', '<div>3</div>');
  assertDomMatchesHtml(dom, root, '<div>3</div>');
  assert.equal(pipe.getHostStats('h').ledgerBalanced, true);
});

test('INV-9: unknown-host errors stay well-formed for hostile hostId values', () => {
  const dom = createDomAdapter();
  const pipe = createFragmentPipeline({ domAdapter: dom });
  registerSimpleHost(pipe, dom, 'h', '<div>0</div>');

  const hostileId = { toString() { throw new Error('hostid-toString-boom'); } };
  assert.throws(() => pipe.getHostStats(hostileId), /unknown hostId '<unprintable hostId>'/);
  assert.throws(() => pipe.getHostStats(Symbol('h')), /unknown hostId 'Symbol\(h\)'/);
  assert.throws(() => pipe.writeHtml(hostileId, '<div>x</div>'), /unknown hostId/);

  // Failed lookups do not disturb the real host.
  pipe.writeHtml('h', '<div>1</div>');
  assert.equal(pipe.getHostState('h').lastCommittedHtml, '<div>1</div>');
});

test('INV-10: collectLiveDomSlots survives cyclic and shared-subtree live DOM', () => {
  const dom = createDomAdapter();

  // Self-referential cycle: must terminate instead of overflowing the stack.
  const cyclicRoot = dom.createElement('div');
  const cyclicChild = dom.createElement('span');
  cyclicRoot._children.push(cyclicChild);
  cyclicChild._children.push(cyclicRoot);
  let cyclicSlots;
  assert.doesNotThrow(() => { cyclicSlots = collectLiveDomSlots(cyclicRoot, dom); });
  assert.ok(Array.isArray(cyclicSlots));

  // Invalid roots are an empty slot list, never a crash.
  assert.deepEqual(collectLiveDomSlots(null, dom), []);
  assert.deepEqual(collectLiveDomSlots(undefined, dom), []);

  // A subtree shared by two parents is walked once per occurrence (document
  // order positions differ), not de-duplicated away.
  const root = dom.createElement('div');
  const shared = dom.createElement('span');
  shared._children.push(dom.createTextNode('x'));
  const wrapper = dom.createElement('section');
  wrapper._children.push(shared);
  root._children.push(shared, wrapper);
  const slots = collectLiveDomSlots(root, dom);
  const textSlots = slots.filter((s) => s.kind === 'text');
  assert.equal(textSlots.length, 2, 'shared subtree text must be collected at both occurrences');
});
