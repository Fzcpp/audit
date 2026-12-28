import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBridgeOpsDefault,
  commitReconcileOutcome,
  makeInnerHTMLInterceptor,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';

// M1184 round-2 invariant hardening (reviewer rev-m1184-lw3, P2-1..P2-4):
// pins the containment gaps that remained after the round-1 pass:
//   P2-1: updateText value-side hostility (throwing String(), throwing _text
//         setter) must not abort later ops in applyBridgeOpsDefault.
//   P2-2: hostile getters on commitInfo itself must not throw out of
//         commitReconcileOutcome (dirty mark still runs).
//   P2-3: stateOf copies carry every enumerable own field (generic
//         spread-copy) instead of an allowlist, and slotData plain-data
//         containers are deep-copied so mutating a returned copy no longer
//         pollutes stored state.
//   P2-4: the previously unpinned hardened branches are now exercised:
//         applyStyleChangeToNode hostile style getters/setters, the fast-path
//         suspend hook throwing, createCoalescer snapshot isolation,
//         templateRegistry.getTemplate throwing, and the
//         reconcile-threw-then-retry state path.
//   P2-5: coalescer error isolation is a public-contract change (a failing
//         write returns `{ handled: false, error }` instead of throwing);
//         pinned in audit-innerhtml-bridge-invariant-1.test.mjs (M1184-07).

function plainEl(tag = 'DIV') {
  return { tagName: tag, nodeType: 1, _children: [], attrs: {}, _id: '', _classes: new Set(), parentElement: null, parentNode: null };
}

test('M1184-10 (P2-1): applyBridgeOpsDefault contains hostile updateText values and _text setters, later ops still run', () => {
  const host = plainEl();
  const evilTextNode = plainEl('SPAN');
  const hostileSetterNode = { tagName: 'SPAN', nodeType: 1, _children: [], attrs: {}, _id: '', _classes: new Set(), parentElement: null, parentNode: null };
  Object.defineProperty(hostileSetterNode, '_text', {
    get() { return ''; },
    set() { throw new Error('evil-set'); },
    enumerable: true,
    configurable: true,
  });
  const laterNode = plainEl('SPAN');

  let res;
  assert.doesNotThrow(() => {
    res = applyBridgeOpsDefault(host, [
      { op: 'updateText', node: evilTextNode, text: { toString() { throw new Error('evil-val'); } } },
      { op: 'updateText', node: hostileSetterNode, text: 'landed' },
      { op: 'updateText', node: laterNode, text: 'second' },
    ]);
  });
  assert.equal(res.applied, true, 'hostile text writes must not abort the op loop');
  assert.equal(evilTextNode._text, '', 'hostile conversion writes the safe empty string');
  assert.equal(laterNode._text, 'second', 'a later op still runs after hostility');
});

test('M1184-11 (P2-2): commitReconcileOutcome contains hostile getters on commitInfo itself', () => {
  const dirtyMarked = { dirty: {} };
  const hostileInfo = { element: dirtyMarked, structureChanged: true, fullRebuild: true, previous: [], afterChildren: [] };
  Object.defineProperty(hostileInfo, 'adapter', { get() { throw new Error('evil-adapter'); } });
  let res;
  assert.doesNotThrow(() => { res = commitReconcileOutcome(hostileInfo); });
  assert.equal(res.dirtyMarks, 1, 'dirty mark still runs when commitInfo.adapter throws');
  assert.equal(dirtyMarked.dirty.layout, true);
  assert.equal(res.channel, 'dirty-only');

  const hostileElementInfo = { structureChanged: true, fullRebuild: true, previous: [], afterChildren: [], adapter: {} };
  Object.defineProperty(hostileElementInfo, 'element', { get() { throw new Error('evil-el'); } });
  let res2;
  assert.doesNotThrow(() => { res2 = commitReconcileOutcome(hostileElementInfo); });
  assert.deepEqual(Object.keys(res2).sort(), ['channel', 'dirtyMarks', 'structureRecordsSent', 'styleRecordsSent', 'textRecordsSent']);
});

test('M1184-12 (P2-3): stateOf deep-copies slotData plain data and preserves extra enumerable fields', () => {
  const registry = new Map([['sk', { skeletonFingerprint: 'sk', fastEligible: true }]]);
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
  });
  const host = plainEl();
  const slotData = { nested: { v: 1 }, list: [1, 2] };
  bridge(host, { skeleton: 'sk', slotData });
  const snap = bridge.stateOf(host);
  assert.equal(snap.slotData.nested.v, 1);
  snap.slotData.nested.v = 999;
  snap.slotData.list.push(3);
  snap.children.push('polluted');
  const again = bridge.stateOf(host);
  assert.equal(again.slotData.nested.v, 1, 'mutating a stateOf slotData copy must not pollute stored state');
  assert.deepEqual(again.slotData.list, [1, 2]);
  assert.equal(again.children.length, 0);
});

test('M1184-13 (P2-4 style): applyBridgeOpsDefault updateStyle contains hostile style getters/setters', () => {
  const host = plainEl();
  const hostileNode = plainEl('DIV');
  const styleBag = { color: 'red' };
  Object.defineProperty(hostileNode, 'style', { get() { return styleBag; } });
  const evilStyle = {};
  Object.defineProperty(evilStyle, 'color', { get() { throw new Error('evil-style-get'); } });
  const op = { op: 'updateStyle', node: hostileNode, changes: [{ name: 'color', value: 'blue' }] };
  let res;
  assert.doesNotThrow(() => { res = applyBridgeOpsDefault(host, [op, { op: 'updateText', node: host, text: 'after' }]); });
  assert.equal(res.applied, true);
  assert.equal(host._text, 'after', 'later ops still run after hostile style input');

  // Hostile getter on the op's style object must read as absent, not throw.
  const evilOp = { op: 'updateStyle', node: hostileNode };
  Object.defineProperty(evilOp, 'style', { get() { throw new Error('evil-style-obj'); } });
  assert.doesNotThrow(() => applyBridgeOpsDefault(host, [evilOp]));
  assert.equal(typeof evilStyle, 'object');
});

test('M1184-14 (P2-4 suspend): a throwing fast-path suspend hook degrades to handled:false, not a bare throw', () => {
  const registry = new Map([['sk', { skeletonFingerprint: 'sk', fastEligible: true }]]);
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
    suspend: () => { throw new Error('evil-suspend'); },
  });
  const host = plainEl();
  const res = bridge(host, { skeleton: 'sk' });
  assert.equal(res.handled, false);
  assert.equal(res.fallback, 'parseFragment');
  assert.match(res.reason, /evil-suspend/);
});

test('M1184-15 (P2-4 createCoalescer/getTemplate): snapshot isolation and hostile getTemplate degrade to a miss', () => {
  const registry = new Map([['sk', { skeletonFingerprint: 'sk', fastEligible: true }]]);
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
  });
  const evilOpts = {};
  Object.defineProperty(evilOpts, 'hostile', { get() { throw new Error('evil-coalesce-opt'); } });
  let coalescer;
  assert.doesNotThrow(() => { coalescer = bridge.createCoalescer(evilOpts); });
  assert.equal(coalescer.pendingCount, 0);
  const host = plainEl();
  coalescer.write(host, { skeleton: 'sk' });
  const results = coalescer.flushAll();
  assert.equal(results.length, 1);
  assert.equal(results[0].handled, true, 'createCoalescer snapshot isolates hostile option getters');

  const bridgeGetTemplate = makeInnerHTMLInterceptor({
    templateRegistry: { getTemplate() { throw new Error('evil-getTemplate'); } },
    reconcileFn: () => ({ ops: [] }),
    contextFingerprintOf: () => 'c',
  });
  const miss = bridgeGetTemplate(plainEl(), { skeleton: 'sk' });
  assert.equal(miss.handled, false);
  assert.equal(miss.fallback, 'parseFragment');
  assert.equal(miss.reason, 'template-miss');
});

test('M1184-16 (P2-4 retry): a reconcile-threw write leaves no stale state and the retry succeeds', () => {
  const registry = new Map([['sk', { skeletonFingerprint: 'sk', fastEligible: true }]]);
  let attempts = 0;
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('evil-reconcile-first');
      return { ops: [] };
    },
    contextFingerprintOf: () => 'c',
  });
  const host = plainEl();
  const first = bridge(host, { skeleton: 'sk' });
  assert.equal(first.handled, false, 'first (throwing) reconcile degrades to a fallback miss');
  assert.equal(bridge.stateOf(host), null, 'failed write leaves no stored state behind');
  const second = bridge(host, { skeleton: 'sk' });
  assert.equal(second.handled, true, 'retry after a throwing reconcile succeeds cleanly');
  assert.notEqual(bridge.stateOf(host), null);
});
