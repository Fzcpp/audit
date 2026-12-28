import test from 'node:test';
import assert from 'node:assert/strict';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  setSrcGuarded,
  createDataset,
  createGuardedClassList,
  applyAttributeDiff,
  classifyCssProperties,
  classifyAttributeChange,
  kebabToCamel,
  camelToKebab,
  stylePropKey,
  normalizeAttrName,
  setOwnAttr,
  toGuardedString,
  hasOwnAttr,
  parseClassTokens,
  DEFAULT_LAYOUT_PROPS,
  DEFAULT_INHERITED_PROPS,
} from '../../src/dom-bridge/value-guards.mjs';

// M1130 invariant hardening: every test below pins a contract the
// pre-hardening module violated (verified red against the original source).
// Valid-input behavior asserted here must keep working on both versions.

function plainNode(tag = 'div') {
  return { tagName: tag.toUpperCase(), attrs: {}, _id: '', _classes: new Set() };
}

const evilToString = { toString() { throw new Error('evil-ts'); } };

function evilGetterCtx(key) {
  const ctx = {};
  Object.defineProperty(ctx, key, { get() { throw new Error('evil-ctx'); }, enumerable: true });
  return ctx;
}

test('M1130-01: DEFAULT prop tables are truly immutable (Set protocol mutations throw TypeError)', () => {
  assert.equal(DEFAULT_LAYOUT_PROPS instanceof Set, true, 'facade keeps instanceof Set for existing consumers');
  assert.equal(DEFAULT_LAYOUT_PROPS.has('width'), true);
  assert.equal(typeof DEFAULT_LAYOUT_PROPS.size, 'number');
  assert.equal([...DEFAULT_LAYOUT_PROPS].includes('width'), true, 'iteration still works');

  assert.throws(() => DEFAULT_LAYOUT_PROPS.add('evilProp'), TypeError);
  assert.equal(DEFAULT_LAYOUT_PROPS.has('evilProp'), false, 'rejected add must not land');
  assert.throws(() => DEFAULT_LAYOUT_PROPS.delete('width'), TypeError);
  assert.equal(DEFAULT_LAYOUT_PROPS.has('width'), true, 'rejected delete must not shrink the table');
  assert.throws(() => DEFAULT_INHERITED_PROPS.clear(), TypeError);
  assert.equal(DEFAULT_INHERITED_PROPS.has('color'), true, 'rejected clear must not empty the table');
});

test('M1130-02: hostile conversions surface as TypeError (message preserved); valid coercions unchanged', () => {
  const node = plainNode();
  const isEvilTypeError = (e) => e instanceof TypeError && /evil-ts/.test(e.message);

  assert.throws(() => setAttributeGuarded(node, 'data-x', evilToString), isEvilTypeError);
  assert.equal(hasOwnAttr(node, 'data-x'), false, 'rejected conversion writes nothing');
  assert.throws(() => setAttributeGuarded(node, evilToString, 'v'), isEvilTypeError);
  assert.throws(() => removeAttributeGuarded(node, evilToString), isEvilTypeError);
  const img = plainNode('img');
  assert.throws(() => setSrcGuarded(img, evilToString), isEvilTypeError);
  assert.throws(() => kebabToCamel(evilToString), isEvilTypeError);
  assert.throws(() => toGuardedString(evilToString), isEvilTypeError);
  assert.throws(() => applyAttributeDiff(plainNode(), { 'data-e': evilToString }), isEvilTypeError);

  // Symbol names/props are rejected the WebIDL way instead of fabricating
  // 'Symbol(...)' keys (M189-ATTR-04 extended to the name helpers).
  assert.throws(() => kebabToCamel(Symbol('x')), TypeError);
  assert.throws(() => camelToKebab(Symbol('x')), TypeError);
  assert.throws(() => stylePropKey(Symbol('x')), TypeError);
  assert.throws(() => normalizeAttrName(node, Symbol('x')), TypeError);

  // Valid-input coercions preserved exactly.
  assert.equal(kebabToCamel(null), 'null');
  assert.equal(kebabToCamel(5n), '5');
  assert.equal(toGuardedString(5n), '5');
  assert.equal(toGuardedString(null), 'null');
  const n2 = plainNode();
  setAttributeGuarded(n2, 'data-n', NaN);
  assert.equal(n2.attrs['data-n'], 'NaN');
  setAttributeGuarded(n2, 'data-negzero', -0);
  assert.equal(n2.attrs['data-negzero'], '0');
  setAttributeGuarded(n2, 'data-inf', Infinity);
  assert.equal(n2.attrs['data-inf'], 'Infinity');
  assert.equal(setAttributeGuarded(n2, 'data-n', 'NaN').changed, false, 'numeric/string equality still short-circuits');
});

test('M1130-03: hostile node getters (tagName/attrs) never abort a write or a classification', () => {
  const tagEvil = plainNode();
  Object.defineProperty(tagEvil, 'tagName', { get() { throw new Error('evil-tag'); } });
  const res = setAttributeGuarded(tagEvil, 'data-x', '1');
  assert.equal(res.changed, true);
  assert.equal(tagEvil.attrs['data-x'], '1', 'write lands despite throwing tagName getter');

  const cls = classifyAttributeChange(tagEvil, 'data-x');
  assert.equal(cls.dirty, 'none', 'classification degrades to the same answer as a plain node');

  const attrsEvil = plainNode();
  Object.defineProperty(attrsEvil, 'attrs', { get() { throw new Error('evil-attrs'); } });
  assert.equal(setAttributeGuarded(attrsEvil, 'data-x', '1').changed, true, 'guard reports the write instead of throwing');
  assert.equal(hasOwnAttr(attrsEvil, 'data-x'), false, 'hasOwnAttr reads hostile attrs as absent, not a throw');
});

test('M1130-04: hostile ctx getters/hooks are contained; classification falls back to defaults', () => {
  const byLayout = classifyCssProperties(['width'], evilGetterCtx('layoutProps'));
  assert.equal(byLayout.dirty, 'layout', 'throwing layoutProps getter falls back to DEFAULT_LAYOUT_PROPS');
  assert.deepEqual(byLayout.props, ['width']);

  const node = plainNode();
  const byDeps = classifyAttributeChange(node, 'width', evilGetterCtx('attrDependencies'));
  assert.equal(byDeps.dirty, 'layout', 'throwing attrDependencies getter falls back to the builtin table');

  const varRes = classifyCssProperties(['--x'], { cssVarConsumerLayout() { throw new Error('evil-var'); } });
  assert.equal(varRes.dirty, 'layout', 'throwing cssVarConsumerLayout degrades to conservative layout');

  const rulesRes = classifyAttributeChange(node, 'class', { candidateRules() { throw new Error('evil-rules'); } });
  assert.equal(rulesRes.dirty, 'none', 'throwing candidateRules lookup degrades to no rules');

  const classRes = setAttributeGuarded(plainNode(), 'class', 'a', { candidateRules() { throw new Error('evil-rules'); } });
  assert.equal(classRes.changed, true, 'throwing class rule lookup must not abort the class write');
});

test('M1130-05: throwing observer/img hooks never veto a landed write (M148 contract)', () => {
  const node = plainNode();
  const r1 = setAttributeGuarded(node, 'title', 'v', { markDirty() { throw new Error('evil-mark'); } });
  assert.equal(r1.changed, true);
  assert.equal(node.attrs.title, 'v', 'value landed before the throwing hook ran');
  // title is a builtin 'non-style' dep (dirty 'none' pre- and post-hardening
  // — pinned by value-guards.test.mjs: title never marks layout); a
  // needsMatch attr exercises the paint classification instead.
  assert.equal(r1.dirty, 'none');
  const r1b = setAttributeGuarded(node, 'x-unknown', 'v', { markDirty() { throw new Error('evil-mark'); } });
  assert.equal(r1b.changed, true);
  assert.equal(r1b.dirty, 'paint', 'throwing markDirty does not downgrade the classification');

  const r2 = setAttributeGuarded(node, 'title', 'w', { recordMutation() { throw new Error('evil-record'); } });
  assert.equal(r2.changed, true);
  assert.equal(node.attrs.title, 'w');

  const r3 = removeAttributeGuarded(node, 'title', { markDirty() { throw new Error('evil-mark'); } });
  assert.equal(r3.changed, true);
  assert.equal(hasOwnAttr(node, 'title'), false);

  const clsRes = setAttributeGuarded(plainNode(), 'class', 'a', { classifyClasses() { throw new Error('evil-classify'); } });
  assert.equal(clsRes.changed, true);
  assert.equal(clsRes.dirty, 'style', 'throwing classifyClasses falls back to conservative style dirty');

  const img = plainNode('img');
  img.attrs.src = 'a.png';
  const r4 = setSrcGuarded(img, 'b.png', { startImgLoad() { throw new Error('evil-load'); } });
  assert.equal(r4.changed, true);
  assert.equal(r4.reloaded, true, 'throwing loader still reports the reload was requested');
  assert.equal(img.attrs.src, 'b.png', 'src write stands despite throwing loader');

  const r5 = setSrcGuarded(img, 'b.png', { reconcileLoad() { throw new Error('evil-reconcile'); } });
  assert.equal(r5.changed, false);
  assert.equal(r5.reloaded, false, 'throwing reconcile reads as no-reload, not a failed write');
});

test('M1130-06: frozen nodes fail soft (best-effort writes, honest results, no throw)', () => {
  const frozen = Object.freeze(plainNode());
  const r1 = setAttributeGuarded(frozen, 'title', 'v');
  assert.equal(r1.changed, true);
  assert.equal(frozen.attrs.title, 'v', 'attrs bag itself is still writable on a frozen shallow node');

  const r2 = setAttributeGuarded(frozen, 'id', 'x');
  assert.equal(r2.changed, true, 'id write reports changed even though _id cannot move on a frozen node');

  // P2-4 (M1130-20): a removal whose best-effort delete cannot land (frozen
  // bag) reports honestly: changed:false / dirty:'none' / applied:false,
  // instead of claiming a mutation the caller can immediately observe did
  // not happen. (Corrected from the round-1 pin below.)
  const frozenRm = plainNode();
  frozenRm.attrs.title = 'v';
  Object.freeze(frozenRm.attrs);
  Object.freeze(frozenRm);
  const r3 = removeAttributeGuarded(frozenRm, 'title');
  assert.equal(r3.changed, false, 'frozen entry survives → no phantom change');
  assert.equal(r3.dirty, 'none');
  assert.equal(r3.applied, false);
  assert.equal(frozenRm.attrs.title, 'v');

  const frozenCl = Object.freeze(plainNode());
  const r4 = createGuardedClassList(frozenCl).add('a');
  assert.equal(r4.changed, true);
  assert.equal(frozenCl._classes.has('a'), true, 'token Set is mutable even when the node shell is frozen');
});

test('M1130-07: classifyCssProperties tolerates holes, hostile entries, and non-array inputs', () => {
  const sparse = classifyCssProperties([, 'width', ,]);
  assert.deepEqual(sparse.props, ['width'], 'sparse holes are skipped, not crashed on');
  assert.equal(sparse.dirty, 'layout');

  const withNulls = classifyCssProperties([null, undefined, 'width']);
  assert.deepEqual(withNulls.props, ['width']);

  const withEvil = classifyCssProperties([evilToString, 'width']);
  assert.deepEqual(withEvil.props, ['width'], 'unconvertible entries are skipped, valid ones still classify');

  const single = classifyCssProperties('width');
  assert.deepEqual(single.props, ['width'], 'a lone string is one prop, not a char list');
  assert.equal(single.dirty, 'layout');

  const numeric = classifyCssProperties(42);
  assert.deepEqual(numeric.props, []);
  assert.equal(numeric.dirty, 'none', 'non-iterable input classifies as empty');

  const input = ['width', 'color'];
  classifyCssProperties(input);
  assert.deepEqual(input, ['width', 'color'], 'caller array is never mutated');
});

test('M1130-08: classList.value setter applies DOMString conversion (null/undefined are literal)', () => {
  const node = plainNode();
  const cl = createGuardedClassList(node);
  cl.value = null;
  assert.equal(cl.value, 'null', 'null converts to the token "null" per WebIDL DOMString');
  assert.equal(cl.contains('null'), true);

  const node2 = plainNode();
  const cl2 = createGuardedClassList(node2);
  cl2.value = undefined;
  assert.equal(cl2.value, 'undefined');
  assert.equal(cl2.contains('undefined'), true);

  // parseClassTokens containment folds in here: hostile inputs read as empty.
  assert.deepEqual(parseClassTokens(evilToString), []);
  assert.deepEqual(parseClassTokens(Symbol('x')), []);
  assert.deepEqual(parseClassTokens(null), []);
});

test('M1130-09: classList methods work destructured (no reliance on `this`)', () => {
  const node = plainNode();
  const cl = createGuardedClassList(node);
  const { add, toggle, replace, remove } = cl;

  assert.equal(add('a').changed, true);
  assert.equal(toggle('b'), true, 'destructured toggle flips via closure, not this.add');
  assert.equal(replace('b', 'c'), true);
  assert.equal(remove('a').changed, true);
  assert.deepEqual([...node._classes], ['c']);
  assert.equal(cl.value, 'c');
});

test('M1130-10: classList.item hostile indices throw TypeError; unsigned-long wrap preserved', () => {
  const node = plainNode();
  const cl = createGuardedClassList(node);
  cl.add('a', 'b');

  assert.throws(
    () => cl.item({ valueOf() { throw new Error('evil-num'); } }),
    (e) => e instanceof TypeError && /evil-num/.test(e.message),
  );
  assert.throws(() => cl.item(10n), TypeError, 'BigInt index is rejected the WebIDL way');

  // Valid unsigned-long semantics unchanged (M212 pins).
  assert.equal(cl.item(0), 'a');
  assert.equal(cl.item(NaN), 'a');
  assert.equal(cl.item(Infinity), 'a');
  assert.equal(cl.item(2 ** 32 + 1), 'b', 'indices wrap modulo 2^32');
  assert.equal(cl.item(-1), null);
});

test('M1130-11: dataset reads fail soft on hostile attrs stores', () => {
  const node = plainNode();
  node.attrs['data-x'] = '1';
  const ds = createDataset(node);
  assert.equal(ds.x, '1', 'sanity: normal read works');

  Object.defineProperty(node, 'attrs', { get() { throw new Error('evil-attrs'); } });
  assert.equal(ds.x, undefined, 'get trap reads hostile attrs as absent');
  assert.deepEqual(Object.keys(ds), [], 'ownKeys trap reads hostile attrs as empty');
  assert.equal(delete ds.x, true, 'deleteProperty never throws out of the trap');
});

test('M1130-12: setOwnAttr validates its target/key with the TypeError contract', () => {
  const isOwnTypeError = (e) => e instanceof TypeError && /setOwnAttr/.test(e.message);
  assert.throws(() => setOwnAttr(null, 'a', 'v'), isOwnTypeError);
  assert.throws(() => setOwnAttr(undefined, 'a', 'v'), isOwnTypeError);
  assert.throws(() => setOwnAttr('str', 'a', 'v'), isOwnTypeError);
  assert.throws(() => setOwnAttr(42, 'a', 'v'), isOwnTypeError);
  assert.throws(() => setOwnAttr({}, Symbol('s'), 'v'), TypeError);
  assert.throws(() => setOwnAttr({}, evilToString, 'v'), (e) => e instanceof TypeError && /evil-ts/.test(e.message));

  const attrs = {};
  assert.equal(setOwnAttr(attrs, 'constructor', 'v'), attrs, 'return value is still the attrs object');
  assert.equal(Object.prototype.hasOwnProperty.call(attrs, 'constructor'), true);
  assert.equal(attrs.constructor, 'v');
});

test('M1130-13: applyAttributeDiff snapshots the target once and guards prototype keys', () => {
  assert.throws(() => applyAttributeDiff(null, { 'data-a': '1' }), /applyAttributeDiff: node is required/);

  // A getter that deletes a sibling key mid-snapshot cannot skip that key:
  // the diff operates on the snapshot taken at entry (data-b captured as
  // undefined once its getter ran, hence the literal 'undefined' write).
  const node = plainNode();
  const target = { 'data-a': '1', 'data-b': '2' };
  Object.defineProperty(target, 'data-a', {
    enumerable: true,
    get() { delete target['data-b']; return '1'; },
  });
  const results = applyAttributeDiff(node, target);
  assert.equal(results.length, 2, 'both snapshotted keys are processed');
  assert.equal(node.attrs['data-a'], '1');
  assert.equal(hasOwnAttr(node, 'data-b'), true, 'snapshot key survives target mutation during the diff');

  // Prototype-pollution keys land as own entries only.
  const node2 = plainNode();
  const protoTarget = JSON.parse('{"__proto__":"polluted","data-a":"1"}');
  applyAttributeDiff(node2, protoTarget);
  assert.equal({}.polluted, undefined, 'Object.prototype untouched');
  assert.equal(hasOwnAttr(node2, '__proto__'), true);
  assert.equal(node2.attrs['__proto__'], 'polluted');
});

test('M1130-14: createGuardedClassList requires a node up front', () => {
  assert.throws(() => createGuardedClassList(null), /createGuardedClassList: node is required/);
  assert.throws(() => createGuardedClassList(undefined), /createGuardedClassList: node is required/);
});
