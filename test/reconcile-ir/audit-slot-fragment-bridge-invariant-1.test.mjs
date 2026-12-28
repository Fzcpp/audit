import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyFragmentUpdate,
  createSlotFragmentBridge,
  extractFragmentSkeleton,
} from '../../src/reconcile-ir/slot-fragment-bridge.mjs';

// M1129 invariant hardening for slot-fragment-bridge: hostile public input
// (throwing getters/proxies, Symbol/BigInt/object coercion, cyclic caller
// templates, non-string html) must degrade to the documented fallback
// classification instead of throwing foreign errors, invoking attacker
// toString/valueOf, or aliasing caller objects into results. Each test here
// is red on the pre-hardening source and green after it.

const PATCH_ARGS = {
  templateId: 'card',
  fragmentSlotName: 'body',
  oldHtml: '<div class="a" title="one"><i>x</i></div>',
  newHtml: '<div class="a" title="two"><i>x</i></div>',
  knownTemplates: ['<div class="a" title="${t}"><i>${txt}</i></div>'],
};

test('M1129-1 throwing getters on args fields degrade instead of crashing classification', () => {
  const evilNew = {};
  Object.defineProperty(evilNew, 'newHtml', {
    enumerable: true,
    get() { throw new Error('evil-newHtml'); },
  });
  const r1 = classifyFragmentUpdate(evilNew);
  assert.equal(r1.action, 'fallback-l3');
  assert.equal(r1.skeletonKey, classifyFragmentUpdate({ newHtml: '' }).skeletonKey, 'throwing newHtml reads as the empty document');

  const evilOld = { newHtml: '<p>x</p>' };
  Object.defineProperty(evilOld, 'oldHtml', {
    enumerable: true,
    get() { throw new Error('evil-oldHtml'); },
  });
  const r2 = classifyFragmentUpdate(evilOld);
  assert.equal(r2.action, 'fallback-l3', 'throwing oldHtml getter reads as absent oldHtml');
  assert.equal(Object.prototype.hasOwnProperty.call(r2, 'baseHtml'), false);

  const evilTid = { newHtml: '<p>x</p>' };
  Object.defineProperty(evilTid, 'templateId', {
    enumerable: true,
    get() { throw new Error('evil-templateId'); },
  });
  const r3 = classifyFragmentUpdate(evilTid);
  assert.equal(r3.templateId, null);

  // Throwing getter inherited through the prototype chain reads the same way.
  const inherited = Object.create({
    get templateId() { throw new Error('proto-templateId'); },
  });
  inherited.newHtml = '<p>x</p>';
  assert.equal(classifyFragmentUpdate(inherited).templateId, null);

  // Revoked proxy args: every field reads as absent.
  const { proxy, revoke } = Proxy.revocable({ newHtml: '<p>x</p>' }, {});
  revoke();
  const r5 = classifyFragmentUpdate(proxy);
  assert.equal(r5.action, 'fallback-l3');
  assert.equal(r5.templateId, null);
});

test('M1129-2 Symbol/BigInt/object/function html is never stringified (attacker toString never runs)', () => {
  let calls = 0;
  const hostileValues = [
    Symbol('s'),
    10n,
    { toString() { calls += 1; throw new Error('ts-boom'); } },
    { [Symbol.toPrimitive]() { calls += 1; throw new Error('stp-boom'); } },
    () => '<p>x</p>',
  ];
  const emptyKey = classifyFragmentUpdate({ newHtml: '' }).skeletonKey;
  for (const bad of hostileValues) {
    const res = classifyFragmentUpdate({ newHtml: bad });
    assert.equal(res.action, 'fallback-l3');
    assert.equal(res.skeletonKey, emptyKey, 'non-primitive html degrades to empty document');
  }
  assert.equal(calls, 0, 'toString/Symbol.toPrimitive of caller objects must not run');

  // Symbol oldHtml is treated as absent (no baseHtml), never coerced.
  const res = classifyFragmentUpdate({ oldHtml: Symbol('o'), newHtml: '<p>x</p>' });
  assert.equal(res.action, 'fallback-l3');
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'baseHtml'), false);

  // extractFragmentSkeleton follows the same contract.
  assert.equal(extractFragmentSkeleton(Symbol('s')).html, '');
  assert.equal(extractFragmentSkeleton({ toString() { calls += 1; throw new Error('ts'); } }).html, '');
  assert.equal(calls, 0);
  // Genuine number/boolean primitives keep their historical String() coercion.
  assert.equal(extractFragmentSkeleton(42).html, '42');
  assert.equal(extractFragmentSkeleton(null).html, '');
});

test('M1129-3 numeric/boolean/NaN html compares consistently (noop parity for old and new)', () => {
  assert.equal(classifyFragmentUpdate({ oldHtml: 42, newHtml: 42 }).action, 'noop');
  assert.equal(classifyFragmentUpdate({ oldHtml: 42, newHtml: '42' }).action, 'noop');
  assert.equal(classifyFragmentUpdate({ oldHtml: true, newHtml: 'true' }).action, 'noop');
  assert.equal(classifyFragmentUpdate({ oldHtml: NaN, newHtml: 'NaN' }).action, 'noop', 'NaN oldHtml is a present value, coerced like newHtml');
  assert.equal(classifyFragmentUpdate({ oldHtml: -0, newHtml: '0' }).action, 'noop', 'String(-0) is "0" on both sides');
  assert.equal(classifyFragmentUpdate({ oldHtml: Infinity, newHtml: 'Infinity' }).action, 'noop');

  // null/undefined oldHtml stays absent: no noop, no baseHtml echo.
  const res = classifyFragmentUpdate({ oldHtml: null, newHtml: '' });
  assert.equal(res.action, 'fallback-l3');
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'baseHtml'), false);
});

test('M1129-4 templateId/fragmentSlotName are sanitized primitives, never caller objects', () => {
  let calls = 0;
  const hostileTid = { toString() { calls += 1; throw new Error('tid-ts'); } };
  const rObj = classifyFragmentUpdate({ templateId: hostileTid, newHtml: '<p>x</p>' });
  assert.equal(rObj.templateId, null);
  assert.equal(calls, 0, 'templateId toString must not run');

  const plain = { id: 1 };
  const rPlain = classifyFragmentUpdate({ templateId: plain, fragmentSlotName: plain, newHtml: '<p>x</p>' });
  assert.equal(rPlain.templateId, null);
  assert.equal(rPlain.fragmentSlotName, null);
  assert.notEqual(rPlain.templateId, plain, 'result must not alias the caller object');

  assert.equal(classifyFragmentUpdate({ templateId: Symbol('t'), newHtml: '<p>x</p>' }).templateId, null);
  assert.equal(classifyFragmentUpdate({ templateId: 7n, newHtml: '<p>x</p>' }).templateId, null);
  assert.equal(classifyFragmentUpdate({ templateId: 7, newHtml: '<p>x</p>' }).templateId, '7');
  assert.equal(classifyFragmentUpdate({ templateId: NaN, newHtml: '<p>x</p>' }).templateId, 'NaN');
  assert.equal(classifyFragmentUpdate({ templateId: true, newHtml: '<p>x</p>' }).templateId, 'true');
  assert.equal(classifyFragmentUpdate({ templateId: 'card', newHtml: '<p>x</p>' }).templateId, 'card');

  // Results stay JSON-serializable with the keys present (Symbol ids used to vanish).
  const res = classifyFragmentUpdate({ templateId: Symbol('t'), newHtml: '<p>x</p>' });
  const parsed = JSON.parse(JSON.stringify(res));
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'templateId'), true);
  assert.equal(parsed.templateId, null);
});

test('M1129-5 hostile planner slots fall through to the default planner instead of crashing', () => {
  const keyedArgs = {
    templateId: 'l',
    fragmentSlotName: 'items',
    oldHtml: '<li data-key="1">a</li>',
    newHtml: '<li data-key="1">a</li><li data-key="2">b</li>',
    knownTemplates: ['<li data-key="${id}">${label}</li>'],
  };
  const evilPlanner = { ...keyedArgs };
  Object.defineProperty(evilPlanner, 'planReconcile', {
    enumerable: true,
    get() { throw new Error('evil-planner-getter'); },
  });
  assert.equal(classifyFragmentUpdate(evilPlanner).action, 'keyed-reconcile', 'default planner still keyed-reconciles');

  const evilDeps = { ...PATCH_ARGS };
  Object.defineProperty(evilDeps, 'deps', {
    enumerable: true,
    get() { throw new Error('evil-deps-getter'); },
  });
  assert.equal(classifyFragmentUpdate(evilDeps).action, 'patch-slots');

  const evilOptions = {};
  Object.defineProperty(evilOptions, 'planReconcile', {
    get() { throw new Error('evil-options-getter'); },
  });
  assert.equal(classifyFragmentUpdate({ ...PATCH_ARGS }, evilOptions).action, 'patch-slots');

  // null options stay a documented no-injection call.
  assert.equal(classifyFragmentUpdate({ ...PATCH_ARGS }, null).action, 'patch-slots');
});

test('M1129-6 hostile knownTemplates containers degrade per-entry, siblings still register', () => {
  // Object form: one throwing getter key, one good key.
  const ktObj = {};
  Object.defineProperty(ktObj, 'bad', {
    enumerable: true,
    get() { throw new Error('kt-getter'); },
  });
  ktObj.good = '<div class="a" title="${t}"><i>${txt}</i></div>';
  const r1 = classifyFragmentUpdate({ ...PATCH_ARGS, knownTemplates: ktObj });
  assert.equal(r1.action, 'patch-slots', 'good sibling template still registers');

  // Array form: index 0 getter throws, index 1 is the good template.
  const ktArr = [];
  Object.defineProperty(ktArr, '0', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('kt-idx0'); },
  });
  ktArr[1] = '<div class="a" title="${t}"><i>${txt}</i></div>';
  const r2 = classifyFragmentUpdate({ ...PATCH_ARGS, knownTemplates: ktArr });
  assert.equal(r2.action, 'patch-slots');

  // Proxy whose ownKeys trap throws: whole container reads as "none".
  const ktProxy = new Proxy({}, {
    ownKeys() { throw new Error('ownKeys-boom'); },
    getOwnPropertyDescriptor() { throw new Error('gopd-boom'); },
  });
  assert.equal(classifyFragmentUpdate({ newHtml: '<p>x</p>', knownTemplates: ktProxy }).action, 'fallback-l3');

  // Map subclass whose entries() throws.
  class ThrowingMap extends Map {
    entries() { throw new Error('entries-boom'); }
  }
  const ktMap = new ThrowingMap([['a', '<p>${x}</p>']]);
  assert.equal(classifyFragmentUpdate({ newHtml: '<p>x</p>', knownTemplates: ktMap }).action, 'fallback-l3');

  // Revoked proxy container.
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(classifyFragmentUpdate({ newHtml: '<p>x</p>', knownTemplates: proxy }).action, 'fallback-l3');

  // Map key with throwing toString: entry id degrades, good entry matches.
  const badKey = { toString() { throw new Error('mapkey-ts'); } };
  const ktBadKey = new Map([
    [badKey, '<p>${x}</p>'],
    ['card', '<div class="a" title="${t}"><i>${txt}</i></div>'],
  ]);
  assert.equal(classifyFragmentUpdate({ ...PATCH_ARGS, knownTemplates: ktBadKey }).action, 'patch-slots');
});

test('M1129-7 hostile template entry fields are read once and degrade per-field', () => {
  // templateId field with throwing toString: id degrades to null, html still registers.
  const entry1 = {
    templateId: { toString() { throw new Error('tidf-ts'); } },
    html: '<div class="a" title="${t}"><i>${txt}</i></div>',
  };
  assert.equal(classifyFragmentUpdate({ ...PATCH_ARGS, knownTemplates: [entry1] }).action, 'patch-slots');

  // html getter that throws on any second read: single snapshot read wins.
  let reads = 0;
  const entry2 = { templateId: 'snap' };
  Object.defineProperty(entry2, 'html', {
    enumerable: true,
    get() {
      reads += 1;
      if (reads > 1) throw new Error('html-second-read');
      return '<div class="a" title="${t}"><i>${txt}</i></div>';
    },
  });
  const r2 = classifyFragmentUpdate({ ...PATCH_ARGS, knownTemplates: [entry2] });
  assert.equal(r2.action, 'patch-slots');
  assert.equal(reads, 1, 'entry html is snapshotted exactly once');

  // html getter that always throws: field degrades to absent, classification proceeds.
  const entry3 = { templateId: 'nohtml' };
  Object.defineProperty(entry3, 'html', {
    enumerable: true,
    get() { throw new Error('html-always'); },
  });
  assert.equal(classifyFragmentUpdate({ ...PATCH_ARGS, knownTemplates: [entry3] }).action, 'patch-slots');
});

test('M1129-8 extractFragmentSkeleton tolerates hostile options and bogus _inspected', () => {
  const expected = extractFragmentSkeleton('<p>x</p>').skeletonKey;

  assert.equal(extractFragmentSkeleton('<p>x</p>', { _inspected: {} }).skeletonKey, expected);
  assert.equal(extractFragmentSkeleton('<p>x</p>', { _inspected: { tree: null, tokens: 'nope' } }).skeletonKey, expected);
  assert.equal(extractFragmentSkeleton('<p>x</p>', null).skeletonKey, expected);

  const evilOpts = {};
  Object.defineProperty(evilOpts, 'template', {
    get() { throw new Error('opt-template-getter'); },
  });
  assert.equal(extractFragmentSkeleton('<p>x</p>', evilOpts).skeletonKey, expected);

  // A genuine injected observation still drives extraction (internal fast path intact).
  const info = extractFragmentSkeleton('<p>y</p>');
  assert.equal(info.slots[0].value, 'y');
});

test('M1129-9 cyclic caller-supplied parsed templates do not overflow the stack', () => {
  const root = { type: 'root', children: [] };
  const el = {
    type: 'element', tag: 'p', children: [root], attrs: [], classParts: null, styleParts: null,
  };
  root.children = [el];
  // Must terminate (no RangeError): the cyclic plan never matches, and the
  // plain same-skeleton text change still patches normally.
  const res = classifyFragmentUpdate({
    oldHtml: '<p>a</p>',
    newHtml: '<p>b</p>',
    knownTemplates: [{ isParsedTemplate: true, root, fastEligible: true }],
  });
  assert.equal(res.action, 'patch-slots', 'cyclic plan tree is ignored as a match, classification still completes');

  // Cyclic plan handed straight to extractFragmentSkeleton also terminates.
  const info = extractFragmentSkeleton('<p>x</p>', { template: { isParsedTemplate: true, root } });
  assert.equal(info.skeletonKey, extractFragmentSkeleton('<p>x</p>').skeletonKey);
});

test('M1129-10 bridge factory tolerates hostile options and never spreads caller input', () => {
  const evilFactoryOpts = {};
  Object.defineProperty(evilFactoryOpts, 'planReconcile', {
    get() { throw new Error('factory-planner-getter'); },
  });
  const bridge = createSlotFragmentBridge(evilFactoryOpts);
  assert.equal(bridge.classifyFragmentUpdate({ ...PATCH_ARGS }).action, 'patch-slots');

  const plain = createSlotFragmentBridge();
  // Non-object bridge input keeps the documented TypeError contract.
  assert.throws(() => bridge.classifyFragmentUpdate(null), TypeError);
  assert.throws(() => plain.classifyFragmentUpdate('x'), TypeError);
  assert.throws(() => plain.classifyFragmentUpdate(Symbol('x')), TypeError);

  // Throwing getter on bridge input: field degrades, no spread crash.
  const evilInput = {};
  Object.defineProperty(evilInput, 'newHtml', {
    enumerable: true,
    get() { throw new Error('bridge-newHtml'); },
  });
  const rEvil = plain.classifyFragmentUpdate(evilInput);
  assert.equal(rEvil.action, 'fallback-l3');
  assert.equal(rEvil.skeletonKey, classifyFragmentUpdate({ newHtml: '' }).skeletonKey, 'bridge evil newHtml reads as empty document');

  // Proxy input whose get trap throws for newHtml.
  const proxyInput = new Proxy({ oldHtml: '<p>a</p>' }, {
    get(target, prop) {
      if (prop === 'newHtml') throw new Error('proxy-newHtml');
      return target[prop];
    },
  });
  assert.equal(plain.classifyFragmentUpdate(proxyInput).action, 'fallback-l3');

  // Revoked proxy bridge input degrades to empty-document fallback.
  const { proxy, revoke } = Proxy.revocable({ newHtml: '<p>x</p>' }, {});
  revoke();
  assert.equal(plain.classifyFragmentUpdate(proxy).action, 'fallback-l3');
});

test('M1129-11 __proto__ template ids cannot pollute prototypes in any container form', () => {
  const viaObject = classifyFragmentUpdate({
    ...PATCH_ARGS,
    knownTemplates: JSON.parse('{"__proto__":{"html":"<div class=\\"a\\" title=\\"${t}\\"><i>${txt}</i></div>"}}'),
  });
  assert.equal(viaObject.action, 'patch-slots');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);

  const viaMap = classifyFragmentUpdate({
    ...PATCH_ARGS,
    knownTemplates: new Map([['__proto__', '<div class="a" title="${t}"><i>${txt}</i></div>']]),
  });
  assert.equal(viaMap.action, 'patch-slots');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test('M1129-12 documented valid-input behavior is unchanged (regression guards)', () => {
  const res = classifyFragmentUpdate({ ...PATCH_ARGS });
  assert.equal(res.action, 'patch-slots');
  assert.equal(res.slotUpdates.length, 1);
  assert.equal(res.slotUpdates[0].value, 'two');
  assert.equal(res.templateId, 'card');

  assert.equal(classifyFragmentUpdate({ oldHtml: '<p>a</p>', newHtml: '<p>a</p>' }).action, 'noop');
  assert.throws(() => classifyFragmentUpdate(null), TypeError);
  assert.throws(() => classifyFragmentUpdate('x'), TypeError);
  assert.equal(classifyFragmentUpdate({ newHtml: '<p>x</p>', knownTemplates: Symbol('k') }).action, 'fallback-l3');
  assert.equal(classifyFragmentUpdate({ newHtml: '<p>x</p>', knownTemplates: 42 }).action, 'fallback-l3');
});
