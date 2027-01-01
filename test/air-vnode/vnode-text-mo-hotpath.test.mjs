/**
 * M855 VNODETEXTMOOPT: topology epoch precision + mutation-record hot path.
 *
 * Part 1 pins that single-text textContent rewrites (the per-frame HUD hot path)
 * keep `VNode._childListEpoch` stable while every real childNodes structural
 * write bumps it exactly once; the cached scene walk therefore stays O(1) during
 * per-frame text updates without ever serving a stale preorder.
 *
 * Part 2 pins that there is no DOM MutationObserver implementation in air-vnode:
 * the only record/subscription surface is the internal onDirtyBatch dirty record
 * contract ({node, mask}, first-appearance order, merged masks). With no
 * subscriber hot writes materialise no record objects; with a subscriber the
 * delivered record sequence is byte-identical to the pull path and no
 * observer-only microtask/record queue exists (microtask hook spy sees zero
 * calls across textContent/setAttribute/appendChild/removeChild).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDocument, createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VNode } from '../../src/air-vnode/nodes.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  resetScenePassWalkStats,
  scenePassWalkOrder,
  scenePassWalkStats,
} from '../../src/air-web-boot/scene-pass-graph.mjs';

function naivePreorder(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (kids) for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
  };
  visit(root);
  return out;
}

function runMutationScenario(doc) {
  const host = doc.createElement('div');
  host.id = 'hud';
  doc.body.appendChild(host);
  const label = doc.createElement('span');
  label.textContent = 'score:0';
  host.appendChild(label);
  doc.flushDirtyBatch({ notify: false });

  for (let i = 1; i <= 50; i += 1) label.textContent = `score:${i}`;
  label.setAttribute('data-k', 'v1');
  label.setAttribute('data-k', 'v2');
  const extra = doc.createElement('em');
  host.appendChild(extra);
  host.removeChild(extra);
  host.innerHTML = '<i>a</i><b>b</b>';
  host.textContent = 'merged';
  return { host, label };
}

test('topology epoch stays stable across 100 single-text textContent updates and bumps once per structural write', () => {
  const doc = createDocument();
  const root = doc.documentElement;
  const hud = doc.createElement('div');
  hud.id = 'hud';
  root.appendChild(hud);
  hud.textContent = '0';
  const textNode = hud.childNodes[0];
  scenePassWalkOrder(root);
  resetScenePassWalkStats();

  const before = VNode._childListEpoch;
  for (let i = 1; i <= 100; i += 1) {
    hud.textContent = String(i);
    assert.equal(hud.childNodes[0], textNode, `write ${i} keeps the VText node identity`);
    assert.equal(hud.childNodes[0].data, String(i));
  }
  assert.equal(VNode._childListEpoch, before, '100 single-text textContent writes bump childListEpoch zero times');
  assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root));
  assert.equal(scenePassWalkStats().builds, 0, 'walk rebuilt zero times during text-only writes');
  assert.equal(scenePassWalkStats().hits, 1, 'O(1) epoch hit served the cached walk');

  // appendChild bumps exactly once (no duplicate bump from the dirty enqueue).
  const span = doc.createElement('span');
  let e0 = VNode._childListEpoch;
  hud.appendChild(span);
  assert.equal(VNode._childListEpoch, e0 + 1, 'appendChild bumps epoch exactly once');

  // removeChild bumps exactly once.
  e0 = VNode._childListEpoch;
  hud.removeChild(span);
  assert.equal(VNode._childListEpoch, e0 + 1, 'removeChild bumps epoch exactly once');

  // insertBefore bumps exactly once.
  e0 = VNode._childListEpoch;
  hud.insertBefore(span, textNode);
  assert.equal(VNode._childListEpoch, e0 + 1, 'insertBefore bumps epoch exactly once');

  // innerHTML replacement of two children -> childNodes topology changes, bump > 0.
  e0 = VNode._childListEpoch;
  hud.innerHTML = '<span>a</span><span>b</span>';
  assert.ok(VNode._childListEpoch > e0, 'innerHTML replacement bumps epoch');

  // Element-replacing textContent (multi-child -> one text) bumps epoch.
  e0 = VNode._childListEpoch;
  hud.textContent = 'only';
  assert.ok(VNode._childListEpoch > e0, 'element-replacing textContent bumps epoch');

  // Multi-child insert via fragment: each child unlinks from the fragment and
  // links to the host -> 2 bumps per child.
  const frag = doc.createDocumentFragment();
  frag.appendChild(doc.createElement('u'));
  frag.appendChild(doc.createElement('s'));
  e0 = VNode._childListEpoch;
  hud.appendChild(frag);
  assert.equal(VNode._childListEpoch, e0 + 4, 'fragment append bumps per unlink+link of each moved child');

  // Mixed textContent + structural sequence keeps preorder exact at every step.
  const mixedHost = doc.createElement('div');
  root.appendChild(mixedHost);
  mixedHost.textContent = 'tick-init';
  const mixedText = mixedHost.childNodes[0];
  const listHost = doc.createElement('ul');
  root.appendChild(listHost);
  let mixedEpoch = VNode._childListEpoch;
  for (let i = 0; i < 12; i += 1) {
    mixedHost.textContent = `tick ${i}`;
    assert.equal(mixedHost.childNodes[0], mixedText, 'mixed host keeps its VText node');
    assert.equal(VNode._childListEpoch, mixedEpoch, 'textContent on single text child does not bump');
    assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root), `mixed text step ${i}`);
    if (i % 2 === 0) {
      listHost.appendChild(doc.createElement('li'));
    } else if (listHost.lastChild) {
      listHost.removeChild(listHost.lastChild);
    }
    assert.ok(VNode._childListEpoch > mixedEpoch, `mixed structure step ${i} bumps epoch`);
    mixedEpoch = VNode._childListEpoch;
    assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root), `mixed structure step ${i}`);
  }
});

test('no MutationObserver implementation exists in air-vnode; source stays free of the identifier', () => {
  // Regression teeth: hygiene.test.mjs forbids the identifier in air-vnode code,
  // and the contract surface has no W3C MO constructor/registry anywhere.
  for (const rel of ['nodes.mjs', 'document.mjs']) {
    const text = readFileSync(new URL(`../../src/air-vnode/${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('MutationObserver'), false, `${rel} must not reference MutationObserver`);
  }
  const doc = createVirtualDocument();
  assert.equal(typeof doc._observers, 'undefined');
  assert.equal(typeof doc._mutationObservers, 'undefined');
  assert.equal(typeof doc.MutationObserver, 'undefined');
  assert.equal(doc._enqueueDirty.length, 2, 'dirty enqueue keeps the (node, mask) record shape only');
});

test('dirty records stay identical with and without a subscriber; no observer-only microtask queue fires', async () => {
  // Reference run with no subscriber.
  const docNoSub = createVirtualDocument();
  const noSub = runMutationScenario(docNoSub);
  const pullBatch = docNoSub.flushDirtyBatch({ notify: false });

  // Subscriber run via the internal onDirtyBatch contract (synchronous flush delivery).
  const docSub = createVirtualDocument();
  const deliveries = [];
  const off = docSub.onDirtyBatch((batch) => deliveries.push(batch));
  const withSub = runMutationScenario(docSub);
  assert.equal(deliveries.length, 0, 'subscriber is not called synchronously before flush');
  const delivered = docSub.flushDirtyBatch();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0], delivered);
  off();

  const shape = (batch) => batch.map((r) => ({ name: r.node.nodeName, mask: r.mask }));
  assert.deepEqual(shape(delivered), shape(pullBatch), 'delivered records match pull-path records field-for-field');
  assert.equal(delivered.length, pullBatch.length);
  assert.ok(delivered.length >= 5, 'scenario produces the full record sequence');
  const hostRec = delivered.find((r) => r.node === withSub.host);
  const labelRec = delivered.find((r) => r.node === withSub.label);
  assert.ok(hostRec && labelRec, 'host and label records are both present');
  assert.ok((hostRec.mask & DIRTY.CHILD_LIST) !== 0 && (hostRec.mask & DIRTY.TEXT) !== 0);
  assert.ok((hostRec.mask & DIRTY.REMOVE) !== 0 && (hostRec.mask & DIRTY.SUBTREE) !== 0);
  assert.ok((labelRec.mask & DIRTY.ATTR) !== 0);
  assert.ok((labelRec.mask & DIRTY.TEXT) !== 0 && (labelRec.mask & DIRTY.CHILD_LIST) !== 0);
  assert.equal(delivered[0].node, withSub.label, 'first-appearance order: label created and written first');
  assert.equal(delivered[1].node, withSub.host, 'host record follows label');
  assert.equal(delivered.find((r) => r.node === withSub.host), hostRec, 'host merged into a single record');

  // Internal dirty flags must be identical with or without subscribers.
  assert.deepEqual(
    pullBatch.map((r) => [r.node.nodeName, r.mask]),
    delivered.map((r) => [r.node.nodeName, r.mask]),
  );

  // No observer-only record/deferred queue exists.
  assert.equal(Object.prototype.hasOwnProperty.call(docSub, '_observerRecords'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(docSub, '_pendingMutations'), false);

  // Hot path with zero subscribers materialises no record objects for many mutations.
  const docHot = createVirtualDocument();
  const host = docHot.createElement('div');
  docHot.body.appendChild(host);
  docHot.flushDirtyBatch({ notify: false });
  const text = docHot.createElement('span');
  text.textContent = 'x';
  host.appendChild(text);
  docHot.flushDirtyBatch({ notify: false });
  for (let i = 0; i < 200; i += 1) {
    text.textContent = `v${i}`;
    host.setAttribute('data-i', String(i));
    const tmp = docHot.createElement('b');
    host.appendChild(tmp);
    host.removeChild(tmp);
    assert.equal(docHot._dirtyRecordsView, null, 'no {node, mask} record view materialised on hot writes');
  }
  assert.equal(docHot.dirtyPendingCount, 2);
  assert.equal(docHot._dirtySubscribers.size, 0);

  // Zero observer-only microtasks: queueMicrotask is not touched (spy via global guard).
  const origMicrotask = globalThis.queueMicrotask;
  let microtaskCalls = 0;
  globalThis.queueMicrotask = (...args) => { microtaskCalls += 1; return origMicrotask(...args); };
  try {
    const docSpy = createVirtualDocument();
    runMutationScenario(docSpy);
    docSpy.flushDirtyBatch({ notify: false });
  } finally {
    globalThis.queueMicrotask = origMicrotask;
  }
  assert.equal(microtaskCalls, 0, 'no MO delivery microtask queued for textContent/setAttribute/appendChild/removeChild');
});
