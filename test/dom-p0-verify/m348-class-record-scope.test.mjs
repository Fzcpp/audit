import test from 'node:test';
import assert from 'node:assert/strict';

import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';
import { makeHostFacade } from '../../tools/dom-p0-verify/host-adapter.mjs';
import { createPureMutationObserver } from '../../tools/dom-p0-verify/pure-mo.mjs';
import { applyBridgeOpsDefault } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  applyAttributeDiff,
  createGuardedClassList,
} from '../../src/dom-bridge/value-guards.mjs';

const VG_CTX = Object.freeze({ useNativeDomMethods: false, deferDomEffectsToBridge: true });

function makeObservedHost(tags = ['div']) {
  const host = makeHostFacade({});
  const root = host.createElement('div');
  const els = tags.map((tag) => host.createElement(tag));
  for (const el of els) {
    root._children.push(el);
    el.parentNode = root;
    el.parentElement = root;
  }
  const ctx = {
    rootHandle: root,
    moBatches: [],
    moRecordCount: 0,
    pathOf: (n) => (n === root ? '$root' : `$root/${String(n.tagName || 'node').toLowerCase()}${els.indexOf(n)}`),
  };
  const mo = createPureMutationObserver(ctx);
  mo.attachTo(root);
  return { host, root, els, el: els[0], ctx, mo };
}

// Class attributes records with oldValue as Chrome's trace normalizes them: null when
// the attribute was absent before the mutation (record omits oldValue), '' stays ''.
function classOldValues(ctx) {
  return ctx.moBatches
    .flat()
    .filter((r) => r.type === 'attributes' && r.attributeName === 'class')
    .map((r) => (Object.prototype.hasOwnProperty.call(r, 'oldValue') ? r.oldValue : null));
}

function allRecords(ctx) {
  return ctx.moBatches.flat().map((r) => [r.type, r.attributeName || null, Object.prototype.hasOwnProperty.call(r, 'oldValue') ? r.oldValue : null]);
}

test('M348-R1 applyAttributeDiff with class emits exactly ONE class record (Chrome 1 vs pre-fix 5), preserves raw class and reports only real changes', async () => {
  const trace = await executePlanOnBackend({
    id: 'm348-r1-apply-attr-diff-class',
    steps: [
      { op: 'createElement', tag: 'div', as: 'host', checkpoint: false },
      { op: 'appendChild', targetRef: '$root', childRef: 'host', checkpoint: false },
      { op: 'setAttribute', targetRef: 'host', name: 'class', value: 'x', checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'applyAttributeDiff', targetRef: 'host', attrs: { class: ' y  x ' }, checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'snapshot', targetRef: 'host', recordCheckpoint: false },
      { op: 'applyAttributeDiff', targetRef: 'host', attrs: { 'data-only': '1' }, checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'applyAttributeDiff', targetRef: 'host', attrs: { 'data-only': '1' }, checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
    ],
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(trace.errors, []);
  assert.deepEqual(trace.moBatches[2], [
    { type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'class', oldValue: 'x' },
  ]);
  const diffStep = trace.steps.find((s) => s.op === 'applyAttributeDiff');
  assert.deepEqual(diffStep.value, { changedAttributes: ['class'] });
  const snap = trace.steps.find((s) => s.op === 'snapshot').snapshot;
  assert.equal(snap.attributes.class, 'y x');
  assert.equal(snap.outerHTML, '<div class="y x"></div>');
  // Removing the class through applyAttributeDiff (target lacks `class`): one record with
  // the raw oldValue, then no record when the class attribute is already absent.
  assert.deepEqual(trace.moBatches[3], [
    { type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'class', oldValue: ' y  x ' },
    { type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'data-only' },
  ]);
  assert.deepEqual(trace.moBatches[4].map((r) => [r.attributeName, r.oldValue]), [['data-only', '1']]);
  assert.equal(trace.finalDom.outerHTML, '<div><div data-only="1"></div></div>');
});

test('M348-R1 unbatched setAttributeGuarded/removeAttributeGuarded class: one record each, Chrome oldValue, unconditional same-value record, absent remove = zero', () => {
  const { el, ctx, mo } = makeObservedHost();

  // Initial write (attribute absent -> present raw string): 1 record, oldValue omitted.
  const r1 = setAttributeGuarded(el, 'class', ' b  a b ', VG_CTX);
  assert.equal(r1.changed, true);
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null]);
  assert.equal(allRecords(ctx).length, 1);
  assert.equal(el.getAttribute('class'), ' b  a b ');
  assert.equal(el.className, ' b  a b ');

  // Same tokens, same order, different raw whitespace: real change, 1 record oldValue raw.
  const r2 = setAttributeGuarded(el, 'class', 'b  a b', VG_CTX);
  assert.equal(r2.changed, false);
  assert.equal(r2.reason, 'same-value');
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null, ' b  a b ']);
  assert.equal(el.getAttribute('class'), 'b  a b');

  // Identical raw value again: Chrome still queues a record; same-value short-circuit stays.
  const r3 = setAttributeGuarded(el, 'class', 'b  a b', VG_CTX);
  assert.equal(r3.changed, false);
  assert.equal(r3.dirty, 'none');
  assert.equal(r3.reloaded, false);
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null, ' b  a b ', 'b  a b']);
  assert.equal(ctx.moBatches.length, 3, 'each guarded class call is its own record');

  // Changed token set: 1 record, not one per _classes clear/add.
  setAttributeGuarded(el, 'class', 'c a', VG_CTX);
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null, ' b  a b ', 'b  a b', 'b  a b']);
  assert.deepEqual(Array.from(el._classes), ['c', 'a']);

  // removeAttribute: 1 record with previous raw; second (absent) remove: NO record.
  const rm = removeAttributeGuarded(el, 'class', VG_CTX);
  assert.equal(rm.changed, true);
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null, ' b  a b ', 'b  a b', 'b  a b', 'c a']);
  assert.equal(el.hasAttribute('class'), false);
  const batchesBeforeAbsent = ctx.moBatches.length;
  const rmAbsent = removeAttributeGuarded(el, 'class', VG_CTX);
  assert.equal(rmAbsent.changed, false);
  assert.equal(rmAbsent.reason, 'absent');
  mo.flush();
  assert.equal(ctx.moBatches.length, batchesBeforeAbsent, 'removeAttribute on absent class queues no record');

  // class="" is a present attribute: remove queues one record with oldValue ''.
  setAttributeGuarded(el, 'class', '', VG_CTX);
  mo.flush();
  let before = ctx.moBatches.length;
  removeAttributeGuarded(el, 'class', VG_CTX);
  mo.flush();
  assert.equal(ctx.moBatches.length, before + 1);
  assert.deepEqual(classOldValues(ctx).at(-1), '');

  // Multiple guarded class calls in ONE synchronous turn still yield one record each in
  // ONE batch (per-op scope, not per-turn coalescing).
  before = ctx.moBatches.length;
  setAttributeGuarded(el, 'class', 'p', VG_CTX);
  setAttributeGuarded(el, 'class', 'q p', VG_CTX);
  setAttributeGuarded(el, 'class', 'q p', VG_CTX);
  mo.flush();
  assert.equal(ctx.moBatches.length, before + 1, 'three synchronous class writes form one MO batch');
  assert.deepEqual(classOldValues(ctx).slice(-3), [null, 'p', 'q p']);
});

test('M348-R1 host MemoryUINode methods: setAttribute/removeAttribute/className/innerHTML parse each emit Chrome-accurate single class records', () => {
  const { el, ctx, mo } = makeObservedHost();

  el.setAttribute('class', ' a  b ');
  mo.flush();
  assert.deepEqual(allRecords(ctx), [['attributes', 'class', null]]);
  assert.equal(el.getAttribute('class'), ' a  b ');

  el.className = 'b a';
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', ' a  b ']);
  assert.equal(el.getAttribute('class'), 'b a');

  el.className = 'b a';
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b a']);

  el.removeAttribute('class');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b a']);

  const beforeAbsent = ctx.moBatches.length;
  el.removeAttribute('class');
  mo.flush();
  assert.equal(ctx.moBatches.length, beforeAbsent, 'absent host removeAttribute queues nothing');

  // applyParsedAttribute path: MemoryUINode.innerHTML parser sets class on detached
  // fragment nodes (like Chrome HTML parsing: no attribute MO records), then links the
  // parsed child (childList record only). Later host ops observe the raw parsed class.
  const beforeParse = ctx.moBatches.length;
  el.innerHTML = '<p class="x y">t</p>';
  mo.flush();
  const parseRecords = ctx.moBatches.slice(beforeParse).flat();
  assert.deepEqual(parseRecords.map((r) => [r.type, r.attributeName || null]), [['childList', null]]);
  const p = el._children[0];
  assert.equal(p.getAttribute('class'), 'x y');
  p.classList.add('z');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'x y']);
  assert.equal(p.getAttribute('class'), 'x y z');
});

test('M348-R1 unbatched classList DOMTokenList update steps: one record per call with raw oldValue; no-ops and invalid tokens emit nothing', () => {
  const { el: clEl, ctx, mo } = makeObservedHost(['div', 'span']);
  const el = clEl;
  const cl = createGuardedClassList(el, VG_CTX);

  // No class attribute at all: remove('missing') early-returns in update steps -> 0 records.
  cl.remove('missing');
  mo.flush();
  assert.equal(ctx.moBatches.length, 0, 'remove on absent attribute with empty token set queues no record');

  // add new token: 1 record oldValue omitted; raw class becomes serialized tokens.
  cl.add('a');
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null]);
  assert.equal(el.getAttribute('class'), 'a');

  setAttributeGuarded(el, 'class', ' a  b ', VG_CTX);
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null, 'a']);

  // add existing token: update steps still run -> 1 record, raw normalized to serialized set.
  cl.add('a');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', ' a  b ']);
  assert.equal(el.getAttribute('class'), 'a b');

  // add existing token when raw already equals serialized set: Chrome still queues a record.
  cl.add('b');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'a b']);
  assert.equal(el.getAttribute('class'), 'a b');

  // remove('missing'): update steps run -> 1 record with raw oldValue.
  cl.remove('missing');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'a b']);

  // no-op toggle(force === current), read-only contains, replace(missing), invalid token:
  // zero records; invalid token leaves classes unchanged.
  const beforeNoops = ctx.moBatches.length;
  cl.toggle('a', true);
  cl.contains('a');
  cl.replace('missing', 'z');
  assert.throws(() => cl.add('bad token'), (e) => e && e.name === 'InvalidCharacterError');
  assert.throws(() => cl.add(''), (e) => e && e.name === 'SyntaxError');
  mo.flush();
  assert.equal(ctx.moBatches.length, beforeNoops, 'no-op toggle / contains / replace(missing) / invalid tokens emit no record');
  assert.deepEqual(Array.from(el._classes), ['a', 'b']);

  // replace present old -> new: 1 record; replace same name present: 1 update-steps record.
  cl.replace('a', 'b');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'a b']);
  assert.equal(el.getAttribute('class'), 'b');
  cl.replace('b', 'b');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b']);

  // toggle without force flips state: 1 record; toggle back: 1 record.
  cl.toggle('c');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b']);
  assert.equal(el.getAttribute('class'), 'b c');
  cl.toggle('c');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b c']);
  assert.equal(el.getAttribute('class'), 'b');

  // classList.value setter -> setAttribute semantics: 1 record with raw oldValue.
  cl.value = ' v  w ';
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b']);
  assert.equal(el.getAttribute('class'), ' v  w ');

  // classList.value="" on existing attribute: 1 record; remove on empty class="" keeps attribute.
  cl.value = '';
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', ' v  w ']);
  assert.equal(el.hasAttribute('class'), true);
  cl.remove('missing2');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', '']);
  assert.equal(el.getAttribute('class'), '');

  // A second element's class ops interleave without cross-node coalescing.
  const span = ctx.rootHandle._children[1];
  const cl2 = createGuardedClassList(span, VG_CTX);
  const beforeInterleaved = ctx.moBatches.length;
  cl.add('one');
  cl2.add('two');
  mo.flush();
  assert.equal(ctx.moBatches.length, beforeInterleaved + 1);
  assert.deepEqual(
    ctx.moBatches.at(-1).map((r) => [r.targetPath, r.attributeName, Object.prototype.hasOwnProperty.call(r, 'oldValue') ? r.oldValue : null]),
    [['$root/div0', 'class', ''], ['$root/span1', 'class', null]],
  );
});

test('M348-R1 innerhtml-bridge reconcile class ops (applyBridgeOpsDefault updateClass/updateAttr) emit one record each', () => {
  const { root, el, ctx, mo } = makeObservedHost();
  setAttributeGuarded(el, 'class', ' a ', VG_CTX);
  mo.flush();
  const before = ctx.moBatches.length;

  applyBridgeOpsDefault(root, [{ op: 'updateClass', node: el, classes: ['b', 'c'] }], { valueGuardContext: VG_CTX }, {});
  mo.flush();
  assert.equal(ctx.moBatches.length, before + 1);
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', ' a ']);
  assert.equal(el.getAttribute('class'), 'b c');

  applyBridgeOpsDefault(root, [{ op: 'updateAttr', node: el, name: 'class', removed: true }], { valueGuardContext: VG_CTX }, {});
  mo.flush();
  assert.equal(ctx.moBatches.length, before + 2);
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', 'b c']);
  assert.equal(el.hasAttribute('class'), false);

  const beforeAbsent = ctx.moBatches.length;
  applyBridgeOpsDefault(root, [{ op: 'updateAttr', node: el, name: 'class', removed: true }], { valueGuardContext: VG_CTX }, {});
  mo.flush();
  assert.equal(ctx.moBatches.length, beforeAbsent, 'reconcile remove on absent class emits no record');
});

test('M348-R1 fresh innerHTML reconcile nodes keep the raw class string: later applyAttributeDiff/classList/removeAttribute ops emit Chrome oldValue', async () => {
  const trace = await executePlanOnBackend({
    id: 'm348-r1-fresh-node-class',
    steps: [
      { op: 'createElement', tag: 'div', as: 'host', checkpoint: false },
      { op: 'appendChild', targetRef: '$root', childRef: 'host', checkpoint: false },
      { op: 'setInnerHTML', targetRef: 'host', html: '<div class="a b">x</div>', checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'queryFirst', targetRef: 'host', selector: 'div', as: 'inner', checkpoint: false },
      { op: 'classNameGet', targetRef: 'inner', checkpoint: false },
      { op: 'applyAttributeDiff', targetRef: 'inner', attrs: { class: ' a  b ' }, checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'classList', targetRef: 'inner', method: 'add', args: ['c'], checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'removeAttribute', targetRef: 'inner', name: 'class', checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'removeAttribute', targetRef: 'inner', name: 'class', checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
    ],
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(trace.errors, []);
  assert.equal(trace.steps.find((s) => s.op === 'classNameGet').value, 'a b');
  // Batches: append host (childList), setInnerHTML (childList), then one class record per
  // unbatched/batched guarded op with the raw oldValue; final absent remove adds no batch.
  assert.equal(trace.moBatches.length, 5, JSON.stringify(trace.moBatches));
  assert.deepEqual(trace.moBatches[2], [
    { type: 'attributes', targetPath: '$root/div0/div0', addedCount: 0, removedCount: 0, attributeName: 'class', oldValue: 'a b' },
  ]);
  assert.deepEqual(trace.moBatches[3], [
    { type: 'attributes', targetPath: '$root/div0/div0', addedCount: 0, removedCount: 0, attributeName: 'class', oldValue: ' a  b ' },
  ]);
  assert.deepEqual(trace.moBatches[4], [
    { type: 'attributes', targetPath: '$root/div0/div0', addedCount: 0, removedCount: 0, attributeName: 'class', oldValue: 'a b c' },
  ]);
  assert.equal(trace.finalDom.outerHTML, '<div><div><div>x</div></div></div>');
});

test('M348-R1 single host-storage write per guarded class op (no redundant _classAttr write) and same-value contract intact', () => {
  const writes = [];
  let raw = undefined;
  const node = {
    tagName: 'DIV',
    nodeType: 1,
    attrs: {},
    _id: '',
    _classes: new Set(),
    _children: [],
    style: { _values: Object.create(null) },
    parentElement: null,
    parentNode: null,
  };
  Object.defineProperty(node, '_classAttr', {
    configurable: true,
    enumerable: true,
    get() { return raw; },
    set(v) {
      const next = v === undefined || v === null ? undefined : String(v);
      writes.push(next === undefined ? null : next);
      raw = next;
    },
  });

  const dirty = [];
  const mutations = [];
  const ctx = {
    useNativeDomMethods: false,
    deferDomEffectsToBridge: true,
    markDirty(n, kind) { dirty.push(kind); },
    recordMutation(n, m) { mutations.push(m); },
  };

  assert.equal(setAttributeGuarded(node, 'class', ' b  a b ', ctx).changed, true);
  assert.deepEqual(writes, [' b  a b '], 'setAttribute writes the raw string exactly once');
  assert.deepEqual(Array.from(node._classes), ['b', 'a']);

  dirty.length = 0;
  mutations.length = 0;
  const same = setAttributeGuarded(node, 'class', 'b a b', ctx);
  assert.equal(same.changed, false);
  assert.equal(same.dirty, 'none');
  assert.equal(same.reloaded, false);
  assert.equal(same.reason, 'same-value');
  assert.deepEqual(writes, [' b  a b ', 'b a b'], 'same-order raw rewrite is a single _classAttr write');
  assert.equal(dirty.length, 0, 'same-value class setAttribute stays short-circuited (no markDirty)');
  assert.equal(mutations.length, 0, 'same-value class setAttribute stays short-circuited (no recordMutation)');

  const cl = createGuardedClassList(node, ctx);
  cl.add('b');
  assert.deepEqual(writes, [' b  a b ', 'b a b', 'b a'], 'classList.add(existing) re-serializes with one write');
  assert.equal(dirty.length, 0, 'same-token classList.add stays short-circuited');
  assert.equal(mutations.length, 0);

  cl.add('c');
  assert.deepEqual(writes, [' b  a b ', 'b a b', 'b a', 'b a c'], 'classList.add(new) writes serialized tokens once');
  cl.remove('b');
  assert.deepEqual(writes.at(-1), 'a c', 'classList.remove writes serialized tokens once');
  cl.replace('a', 'a');
  assert.equal(writes.at(-1), 'a c', 'replace(same) update steps write once');
  cl.value = ' x  y ';
  assert.equal(writes.at(-1), ' x  y ', 'classList.value setAttribute writes raw once');

  const beforeRemove = writes.length;
  removeAttributeGuarded(node, 'class', ctx);
  assert.equal(writes.length, beforeRemove + 1, 'removeAttribute clears _classAttr exactly once');
  assert.equal(writes.at(-1), null);
  const afterRemove = writes.length;
  removeAttributeGuarded(node, 'class', ctx);
  assert.equal(writes.length, afterRemove, 'absent removeAttribute writes nothing');
});

test('M348-R1 _classes-only host (no raw _classAttr yet): removeAttribute queues one record and resets cached oldValue to absent', () => {
  const { el, ctx, mo } = makeObservedHost();
  const raw = setAttributeGuarded(el, 'class', ' a ', VG_CTX);
  assert.equal(raw.changed, true);
  mo.flush();
  // Emulate a node whose tokens exist but raw store was never seen (pre-M348 fresh node):
  // clear the raw field; the observer sees that write, then removeAttribute must still
  // queue ONE record (not zero) and leave no stale cached class string for the next op.
  el._classAttr = undefined;
  mo.flush();
  assert.deepEqual(classOldValues(ctx), [null, ' a ']);
  const before = ctx.moBatches.length;
  const rm = removeAttributeGuarded(el, 'class', VG_CTX);
  assert.equal(rm.changed, true);
  mo.flush();
  assert.equal(ctx.moBatches.length, before + 1, 'removeAttribute on _classes-only node queues exactly one record');
  assert.deepEqual(classOldValues(ctx).at(-1), null);
  assert.equal(el.hasAttribute('class'), false);
  const cl = createGuardedClassList(el, VG_CTX);
  cl.add('z');
  mo.flush();
  assert.deepEqual(allRecords(ctx).at(-1), ['attributes', 'class', null]);
  assert.equal(el.getAttribute('class'), 'z');
});
