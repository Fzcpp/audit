import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeBridgeKey,
  skeletonFromParts,
  describeInnerHTMLInput,
  applyBridgeOpsDefault,
  commitReconcileOutcome,
  makeInnerHTMLInterceptor,
  coalesceSameFrameWrites,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';

// M1184 invariant hardening: every test below pins a contract the
// pre-hardening module violated. Valid-input behavior asserted here must
// keep working on both versions.

const evilToString = { toString() { throw new Error('evil-ts'); } };

function plainEl(tag = 'DIV') {
  return { tagName: tag, nodeType: 1, _children: [], attrs: {}, _id: '', _classes: new Set(), parentElement: null, parentNode: null };
}

function evilTagEl() {
  const el = { _children: [], attrs: {}, _classes: new Set(), _text: '' };
  Object.defineProperty(el, 'tagName', { get() { throw new Error('evil-tag'); } });
  return el;
}

test('M1184-01: encodeBridgeKey/skeletonFromParts reject Symbols and hostile conversions as TypeError', () => {
  const isTypeErrorWith = (pat) => (e) => e instanceof TypeError && pat.test(e.message);
  assert.throws(() => encodeBridgeKey(Symbol('s'), 'DIV', 'c'), TypeError);
  assert.throws(() => encodeBridgeKey('sk', Symbol('s'), 'c'), TypeError);
  assert.throws(() => encodeBridgeKey('sk', 'DIV', Symbol('s')), TypeError);
  assert.throws(() => encodeBridgeKey('sk', 'DIV', 'c', Symbol('m')), TypeError);
  assert.throws(() => encodeBridgeKey(evilToString, 'DIV', 'c'), isTypeErrorWith(/evil-ts/));
  assert.throws(() => encodeBridgeKey('sk', evilToString, 'c'), isTypeErrorWith(/evil-ts/));
  assert.throws(() => skeletonFromParts([Symbol('s')]), TypeError);
  assert.throws(() => skeletonFromParts(['<b>', evilToString]), isTypeErrorWith(/evil-ts/));
  assert.throws(() => skeletonFromParts(Symbol('s')), TypeError);
  // Valid-input coercions are preserved byte-for-byte.
  assert.equal(encodeBridgeKey('sk', 'DIV', 'c', 0), '2:sk|3:DIV|1:c|m0');
  assert.equal(encodeBridgeKey(null, null, null), '4:null|4:null|4:null|m0');
  assert.equal(encodeBridgeKey(10n, 'DIV', 'c'), '2:10|3:DIV|1:c|m0');
  assert.equal(skeletonFromParts(['<b>', '</b>']), 'ST3:<b>|P0|T4:</b>|');
  assert.equal(skeletonFromParts([42, 7]), 'ST2:42|P0|T1:7|');
  assert.equal(skeletonFromParts([]), 'S');
});

test('M1184-02: describeInnerHTMLInput surfaces hostile DOMString conversion as TypeError and contains hostile option getters', () => {
  const isTypeErrorWith = (pat) => (e) => e instanceof TypeError && pat.test(e.message);
  assert.throws(() => describeInnerHTMLInput(evilToString), isTypeErrorWith(/evil-ts/));
  assert.throws(() => describeInnerHTMLInput(Symbol('s')), TypeError);

  const evilMode = describeInnerHTMLInput('plain', undefined, { mode: { toString() { throw new Error('evil-mode'); } } });
  assert.equal(evilMode.handled, false);
  assert.equal(evilMode.kind, 'markup');

  const evilTrustedOpts = {};
  Object.defineProperty(evilTrustedOpts, 'trustedPlainText', { get() { throw new Error('evil-trusted'); } });
  const amp = describeInnerHTMLInput('A & B', undefined, evilTrustedOpts);
  assert.equal(amp.handled, false, 'hostile trustedPlainText getter reads as absent, & stays untrusted');
  assert.equal(amp.kind, 'markup');

  // Valid classifications unchanged.
  assert.equal(describeInnerHTMLInput('plain').kind, 'textOnly');
  assert.equal(describeInnerHTMLInput('').kind, 'emptyClear');
  assert.equal(describeInnerHTMLInput(10n).skeleton, '10');
  assert.equal(describeInnerHTMLInput(NaN).skeleton, 'NaN');
});

test('M1184-03: applyBridgeOpsDefault tolerates non-array ops, hostile ops, and hostile adapter hooks', () => {
  const el = plainEl();
  assert.equal(applyBridgeOpsDefault(el, null).applied, true);
  assert.equal(applyBridgeOpsDefault(el, undefined).applied, true);
  assert.equal(applyBridgeOpsDefault(el, 'updateText').applied, true);
  assert.equal(applyBridgeOpsDefault(el, {}).applied, true);
  assert.equal(applyBridgeOpsDefault(null, []).applied, true);

  const evilOp = { op: 'updateText' };
  Object.defineProperty(evilOp, 'node', { get() { throw new Error('evil-op'); } });
  assert.equal(applyBridgeOpsDefault(el, [evilOp]).applied, true, 'hostile op getter must not abort later ops');

  const node = plainEl();
  const res = applyBridgeOpsDefault(el, [{ op: 'updateText', node, text: 'landed' }], {
    markNodeTextDirty() { throw new Error('evil-mark'); },
  });
  assert.equal(res.textChanged, true);
  assert.equal(node._text, 'landed', 'text write stands despite throwing mark hook');

  const res2 = applyBridgeOpsDefault(el, [{ op: 'bogusKind' }, { op: 'updateText', node, text: 'second' }], {
    onUnknownOp() { throw new Error('evil-unknown'); },
  });
  assert.equal(res2.textChanged, true, 'throwing onUnknownOp must not veto later ops');
  assert.equal(node._text, 'second');

  const evilCtx = {};
  Object.defineProperty(evilCtx, 'valueGuardContext', { get() { throw new Error('evil-vg'); } });
  assert.equal(applyBridgeOpsDefault(el, [], evilCtx, {}).applied, true);
});

test('M1184-04: commitReconcileOutcome always reports a stable result shape and contains hostile hooks', () => {
  const keys = ['channel', 'dirtyMarks', 'structureRecordsSent', 'styleRecordsSent', 'textRecordsSent'];
  const el = { dirty: {} };
  assert.deepEqual(Object.keys(commitReconcileOutcome({ element: el, adapter: {}, structureChanged: false, valueChanged: false })).sort(), keys);
  assert.deepEqual(Object.keys(commitReconcileOutcome(null)).sort(), keys);
  assert.deepEqual(Object.keys(commitReconcileOutcome({})).sort(), keys);

  const dirtyMarked = { dirty: {} };
  const thr = commitReconcileOutcome({
    element: dirtyMarked,
    adapter: { pushTreeMutation() { throw new Error('evil-push'); } },
    structureChanged: true,
    previous: [],
    afterChildren: [],
    fullRebuild: true,
  });
  assert.equal(thr.dirtyMarks, 1, 'dirty mark still runs when the observer push throws');
  assert.equal(dirtyMarked.dirty.layout, true);
  assert.deepEqual(Object.keys(thr).sort(), keys);

  const styleEl = { dirty: {} };
  const styleRes = commitReconcileOutcome({
    element: styleEl,
    adapter: { pushTreeMutation() {} },
    structureChanged: false,
    valueChanged: true,
    styleChangedNodes: new Set([styleEl]),
  });
  assert.equal(styleRes.styleRecordsSent, 1);
  assert.deepEqual(Object.keys(styleRes).sort(), keys);
});

test('M1184-05: interceptor write degrades hostile element/registry/reconcile/apply failures to handled:false fallbacks', () => {
  const registry = new Map([['sk', { skeletonFingerprint: 'sk', fastEligible: true }]]);
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
  });

  // Hostile tagName on the reconcile (hit) path: the key degrades to '' and
  // the Map keyed by fingerprint still hits; the write must not throw.
  const hit = bridge(evilTagEl(), { skeleton: 'sk' });
  assert.equal(hit.handled, true);
  assert.equal(hit.targetTag, '');

  // Hostile tagName on the plain-text fast path must not throw either.
  const fast = bridge(evilTagEl(), 'hello');
  assert.equal(fast.handled, true);
  assert.equal(fast.kind, 'textOnly');

  // Hostile registry lookup degrades to a container miss.
  const bridgeReg = makeInnerHTMLInterceptor({
    templateRegistry: { lookup() { throw new Error('evil-lookup'); } },
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
  });
  const missReg = bridgeReg(plainEl(), { skeleton: 'sk' });
  assert.equal(missReg.handled, false);
  assert.equal(missReg.fallback, 'parseFragment');

  // Throwing reconcileFn degrades to a handled:false fallback.
  const bridgeRec = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => { throw new Error('evil-reconcile'); },
    contextFingerprintOf: () => 'c',
  });
  const missRec = bridgeRec(plainEl(), { skeleton: 'sk' });
  assert.equal(missRec.handled, false);
  assert.equal(missRec.fallback, 'parseFragment');
  assert.match(missRec.reason, /evil-reconcile/);

  // Throwing applyOps degrades to a handled:false fallback.
  const bridgeApply = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => ({ ops: [{ op: 'updateText', node: null, text: 'x' }] }),
    contextFingerprintOf: () => 'c',
    applyOps: () => { throw new Error('evil-apply'); },
  });
  const missApply = bridgeApply(plainEl(), { skeleton: 'sk' });
  assert.equal(missApply.handled, false);
  assert.equal(missApply.fallback, 'parseFragment');
  assert.match(missApply.reason, /evil-apply/);

  // Hostile DOMString conversion of the html input surfaces as TypeError
  // (the WebIDL-style contract), never as a bare host Error.
  assert.throws(
    () => bridge(plainEl(), { toString() { throw new Error('evil-html'); } }),
    (e) => e instanceof TypeError && /evil-html/.test(e.message),
  );
  assert.throws(() => bridge(plainEl(), Symbol('s')), TypeError);
});

test('M1184-06: interceptor stateOf/fastPathStats/options expose copies, never live internals', () => {
  const registry = new Map([['sk', { skeletonFingerprint: 'sk', fastEligible: true }]]);
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
  });
  const host = plainEl();
  bridge(host, { skeleton: 'sk' });

  const snap = bridge.stateOf(host);
  assert.notEqual(snap, null);
  snap.children.push('polluted');
  snap.template = null;
  const again = bridge.stateOf(host);
  assert.equal(again.children.length, 0, 'mutating a stateOf copy must not pollute stored state');
  assert.notEqual(again.template, null);

  const stats = bridge.fastPathStats;
  const totalBefore = stats.totalWrites;
  stats.totalWrites = 999999;
  assert.equal(bridge.fastPathStats.totalWrites, totalBefore, 'mutating a fastPathStats copy must not corrupt live counters');

  assert.equal(bridge.stateOf(null), null);
  assert.equal(bridge.stateOf(42), null);
  assert.equal(typeof bridge.options, 'object');
  assert.notEqual(bridge.options, null);
});

test('M1184-07: stateful coalescer isolates a failing write and keeps flushing the rest', () => {
  const seen = [];
  const coalescer = coalesceSameFrameWrites((el, html) => {
    seen.push(html);
    if (html === 'bad') throw new Error('evil-write');
    return html;
  });
  coalescer.write({ name: 'a' }, 'bad');
  coalescer.write({ name: 'b' }, 'good');

  const results = coalescer.flushAll();
  assert.deepEqual(seen, ['bad', 'good'], 'both writes attempted in seq order');
  assert.equal(results.length, 2);
  assert.equal(results[0].handled, false);
  assert.equal(results[1], 'good');
  assert.equal(coalescer.pendingCount, 0);
  assert.equal(coalescer.errors.length, 1);
  assert.match(String(coalescer.errors[0].message), /evil-write/);
  assert.equal(coalescer.stats.errorCount, 1);

  // Barrier hooks that throw must not veto the flush that already happened.
  const seen2 = [];
  const c2 = coalesceSameFrameWrites((el, html) => { seen2.push(html); return html; }, {
    onBarrier() { throw new Error('evil-barrier-hook'); },
  });
  c2.write({ name: 'x' }, 'kept');
  const barrierResults = c2.barrier('geometry-read');
  assert.deepEqual(seen2, ['kept']);
  assert.equal(barrierResults.length, 1);
  assert.equal(c2.pendingCount, 0);
});

test('M1184-08: coalescer validates tuple/barrier inputs with TypeError contracts', () => {
  const coalescer = coalesceSameFrameWrites(() => {});
  assert.throws(() => coalescer.push([]), TypeError);
  assert.throws(() => coalescer.push(undefined), TypeError);
  assert.throws(() => coalescer.push('x'), TypeError);
  assert.equal(coalescer.pendingCount, 0, 'rejected pushes leave no pending writes');

  const c2 = coalesceSameFrameWrites(() => {});
  assert.throws(() => c2.runWithBarrier('r', null, null), TypeError);

  const plan = coalesceSameFrameWrites([
    { element: { n: 1 }, html: 'A' },
    { type: 'barrier', get reason() { throw new Error('evil-reason'); } },
    { element: { n: 1 }, html: 'B' },
  ]);
  assert.equal(plan.barriers.length, 1);
  assert.equal(plan.barriers[0].reason, 'barrier', 'hostile reason getter degrades to the generic barrier reason');
  assert.equal(plan.stats.retainedWrites, 2);
});

test('M1184-09: valid-input behavior is preserved across the public surface', () => {
  const seen = [];
  const coalescer = coalesceSameFrameWrites((el, html) => { seen.push(html); return html; });
  const deck = { name: 'deck' };
  coalescer.write(deck, '<b>A</b>');
  coalescer.write(deck, '<b>B</b>');
  assert.equal(coalescer.pendingCount, 1);
  coalescer.barrier('geometry-read');
  assert.deepEqual(seen, ['<b>B</b>']);

  const plan = coalesceSameFrameWrites([
    { element: { n: 'c1' }, html: 'A1' },
    { type: 'barrier', reason: 'offsetWidth' },
    { element: { n: 'c1' }, html: 'A2' },
  ]);
  assert.equal(plan.batches.length, 2);
  assert.equal(plan.barriers[0].reason, 'offsetWidth');

  const inner = plainEl('SPAN');
  const host = plainEl();
  host._children.push(inner);
  inner.parentElement = host;
  inner.parentNode = host;
  const applyRes = applyBridgeOpsDefault(host, [{ op: 'updateAttr', node: inner, name: 'title', value: 'v' }]);
  assert.equal(applyRes.applied, true);
  assert.equal(applyRes.styleChanged, true);
  assert.equal(inner.attrs.title, 'v');

  const commitEl = { dirty: {} };
  const commitRes = commitReconcileOutcome({ element: commitEl, adapter: {}, structureChanged: false, valueChanged: true });
  assert.equal(commitRes.channel, 'dirty-only');
  assert.equal(commitRes.dirtyMarks, 1);
});
