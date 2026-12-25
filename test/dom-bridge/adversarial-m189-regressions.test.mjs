import test from 'node:test';
import assert from 'node:assert/strict';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  setSrcGuarded,
  classifyAttributeChange,
  applyAttributeDiff,
  createDataset,
  installDataset,
  hasOwnAttr,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  addEventListenerW3C,
  dispatchEventW3C,
  removeAllListenersW3C,
  createEventTargetNode,
} from '../../src/dom-bridge/events.mjs';
import { createLazyNodeFactory } from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { createFakeDomEnv } from './helpers.mjs';

function plainNode(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    attrs: {},
    _id: '',
    _classes: new Set(),
    _children: [],
    _listeners: new Map(),
    parentElement: null,
    parentNode: null,
    _text: '',
    style: { _values: Object.create(null) },
  };
}

// M189-ATTR-01: attribute names that collide with Object.prototype members
// ('__proto__', 'constructor') must round-trip as ordinary own attributes.
// Pre-fix: lookupAttrDependency read DEFAULT_ATTRIBUTE_CSS_DEPENDENCIES[key]
// through the prototype chain and crashed on `.length` AFTER the value landed;
// '__proto__' writes on a plain {} attrs bag were silent no-ops.
test('M189-ATTR-01: __proto__/constructor attribute names round-trip without throwing or polluting', () => {
  const node = plainNode();

  const r1 = setAttributeGuarded(node, '__proto__', 'proto-val');
  assert.equal(r1.changed, true);
  assert.equal(r1.dirty, 'paint');
  assert.equal(hasOwnAttr(node, '__proto__'), true);
  assert.equal(node.attrs['__proto__'], 'proto-val');
  assert.equal(Object.getPrototypeOf(node.attrs), Object.prototype, 'attrs prototype untouched');
  assert.equal(({}).proto_val, undefined);

  // Same-value write short-circuits; different value updates the own entry.
  assert.equal(setAttributeGuarded(node, '__proto__', 'proto-val').changed, false);
  assert.equal(setAttributeGuarded(node, '__proto__', 'proto-val-2').changed, true);
  assert.equal(node.attrs['__proto__'], 'proto-val-2');

  const rm = removeAttributeGuarded(node, '__proto__');
  assert.equal(rm.changed, true);
  assert.equal(hasOwnAttr(node, '__proto__'), false);
  assert.equal(removeAttributeGuarded(node, '__proto__').changed, false);

  const r2 = setAttributeGuarded(node, 'constructor', 'ctor-val');
  assert.equal(r2.changed, true);
  assert.equal(node.attrs.constructor, 'ctor-val');
  assert.equal(hasOwnAttr(node, 'constructor'), true);

  // Classification alone must not throw for prototype-colliding names.
  assert.equal(classifyAttributeChange(node, '__proto__').dirty, 'paint');
  assert.equal(classifyAttributeChange(node, 'constructor').dirty, 'paint');
  assert.equal(classifyAttributeChange(node, 'toString').dirty, 'paint');
});

// M189-ATTR-02: applyAttributeDiff with a JSON-carried '__proto__' key lands the
// entry as an own attribute and changes no prototype.
test('M189-ATTR-02: applyAttributeDiff lands __proto__ as own attribute without pollution', () => {
  const node = plainNode();
  const payload = JSON.parse('{"__proto__":"diff-val","data-ok":"1"}');
  applyAttributeDiff(node, payload);
  assert.equal(hasOwnAttr(node, '__proto__'), true);
  assert.equal(node.attrs['__proto__'], 'diff-val');
  assert.equal(node.attrs['data-ok'], '1');
  assert.equal(Object.getPrototypeOf(node.attrs), Object.prototype);
  assert.equal({}.polluted, undefined);
});

// M189-ATTR-03 (guard): illegal value conversions stay honest — a throwing
// toString propagates before anything lands; a Symbol value is rejected the
// WebIDL way (TypeError) instead of being stored as 'Symbol(...)'.
test('M189-ATTR-03: throwing toString aborts before write; Symbol values throw TypeError', () => {
  const node = plainNode();
  assert.throws(
    () => setAttributeGuarded(node, 'data-boom', { toString() { throw new Error('ts-boom'); } }),
    /ts-boom/,
  );
  assert.equal(hasOwnAttr(node, 'data-boom'), false);

  assert.throws(() => setAttributeGuarded(node, 'data-sym', Symbol('s')), TypeError);
  assert.equal(hasOwnAttr(node, 'data-sym'), false);
  assert.throws(() => setSrcGuarded(node, Symbol('s')), TypeError);
});

// M189-ATTR-04 (R1): Symbol attribute NAMES must throw TypeError like the
// values in ATTR-03 — WebIDL setAttribute/hasAttribute/removeAttribute all
// take a DOMString name. Pre-fix the name was silently stringified into an
// attrs entry ('symbol(x)'), on both the HTML and SVG branches of attrKeyFor.
test('M189-ATTR-04: Symbol attribute names throw TypeError and write nothing', () => {
  const html = plainNode();
  const svg = plainNode('svg');
  svg._namespace = 'http://www.w3.org/2000/svg';

  for (const node of [html, svg]) {
    assert.throws(() => setAttributeGuarded(node, Symbol('x'), 'v'), TypeError);
    assert.throws(() => removeAttributeGuarded(node, Symbol('x')), TypeError);
    assert.throws(() => classifyAttributeChange(node, Symbol('x')), TypeError);
    assert.deepEqual(Object.keys(node.attrs), [], 'no attrs entry may be written for a Symbol name');
  }

  // Normal names unaffected (guard is typeof-specific, not a blanket reject).
  assert.equal(setAttributeGuarded(html, 'title', 'ok').changed, true);
  assert.equal(html.attrs.title, 'ok');
  assert.equal(classifyAttributeChange(html, 'title').dirty, 'none');
});

// M189-EVENT-01: a throwing listener must not abort dispatch. Chrome reports
// the exception and keeps invoking remaining listeners in every phase; the
// bridge additionally rethrows the first error after dispatch completes so
// pure-Node callers see it, with all event residue cleaned by finally.
test('M189-EVENT-01: throwing listener does not stop remaining listeners in any phase', () => {
  const root = createEventTargetNode('div');
  const mid = createEventTargetNode('span', { parent: root });
  const leaf = createEventTargetNode('b', { parent: mid });
  const seen = [];
  addEventListenerW3C(root, 'click', () => seen.push('root-cap'), true);
  addEventListenerW3C(mid, 'click', () => seen.push('mid-cap'), true);
  addEventListenerW3C(leaf, 'click', () => { seen.push('leaf-1'); throw new Error('boom'); });
  addEventListenerW3C(leaf, 'click', () => seen.push('leaf-2'));
  addEventListenerW3C(mid, 'click', () => seen.push('mid-bub'));
  addEventListenerW3C(root, 'click', () => seen.push('root-bub'));

  const evt = { type: 'click' };
  assert.throws(() => dispatchEventW3C(leaf, evt), /boom/);
  assert.deepEqual(seen, ['root-cap', 'mid-cap', 'leaf-1', 'leaf-2', 'mid-bub', 'root-bub']);

  // Event object restored: no phase/currentTarget residue, methods unshadowed.
  assert.equal(evt.eventPhase, 0);
  assert.equal(evt.currentTarget, null);
  assert.equal(evt.cancelBubble, false);
  assert.equal('stopPropagation' in evt, false);
  assert.equal('preventDefault' in evt, false);
  assert.equal(evt.target, leaf);

  // Same event object is reusable for a clean dispatch on another node.
  const other = createEventTargetNode('i');
  let fired = 0;
  addEventListenerW3C(other, 'click', () => { fired += 1; });
  assert.equal(dispatchEventW3C(other, evt), true);
  assert.equal(fired, 1);
  assert.equal(seen.length, 6, 'first dispatch listeners did not leak into second');
});

// M189-EVENT-02: plain-object listener stores must keep '__proto__' and
// 'constructor' event types as own collections instead of reading inherited
// members (which silently swallowed the registration).
test('M189-EVENT-02: plain-object listener store keeps __proto__/constructor event types', () => {
  for (const type of ['__proto__', 'constructor']) {
    const node = { tagName: 'DIV', _listeners: {}, parentElement: null, parentNode: null };
    let fired = 0;
    addEventListenerW3C(node, type, () => { fired += 1; });
    assert.equal(
      Array.isArray(node._listeners[type]),
      true,
      `${type} must be an own array collection in the plain store`,
    );
    dispatchEventW3C(node, { type });
    assert.equal(fired, 1, `${type} listener must fire exactly once`);
    assert.equal(
      Object.getPrototypeOf(node._listeners),
      Object.prototype,
      'store prototype must not be replaced by the type collection',
    );
  }
});

// M189-EVENT-03 (R1): removeAllListenersW3C typed removal must not read or
// mutate collections inherited through the plain-object store's prototype —
// only own collections are the target's listeners. Pre-fix it resolved
// `s.map[t]` through the chain and marked inherited records removed.
test('M189-EVENT-03: removeAllListenersW3C ignores inherited plain-store collections', () => {
  const inheritedRecord = { removed: false };
  const proto = { click: [inheritedRecord] };
  const node = { tagName: 'DIV', _listeners: Object.create(proto), parentElement: null, parentNode: null };

  removeAllListenersW3C(node, 'click');
  assert.equal(inheritedRecord.removed, false, 'inherited record must not be touched');
  assert.equal(proto.click.length, 1, 'inherited collection must stay intact');
  assert.equal(
    Object.prototype.hasOwnProperty.call(node._listeners, 'click'),
    false,
    'no own collection may be materialized by removal',
  );

  // Unregistered prototype-colliding types on a plain {} store stay inert.
  const plain = { tagName: 'DIV', _listeners: {}, parentElement: null, parentNode: null };
  removeAllListenersW3C(plain, '__proto__');
  removeAllListenersW3C(plain, 'constructor');
  assert.deepEqual(Object.keys(plain._listeners), []);
  assert.equal(Object.getPrototypeOf(plain._listeners), Object.prototype);
});

// M189-DATASET-01: installing a dataset on a non-extensible node must degrade
// to a returned standalone proxy instead of throwing from the cache write.
test('M189-DATASET-01: createDataset/installDataset on a frozen node do not throw', () => {
  const frozen = Object.freeze({
    tagName: 'DIV', attrs: {}, _classes: new Set(), _children: [], _listeners: new Map(),
  });
  const created = createDataset(frozen);
  assert.equal(typeof created, 'object');
  assert.equal(created.anything, undefined);

  const installed = installDataset(frozen);
  assert.equal(typeof installed, 'object');
  assert.equal(installed.anything, undefined);
});

// M189-FACTORY-01: lazy factory spec attrs (nested attrs map and top-level
// fields) keep '__proto__'/'constructor' as own attributes.
test('M189-FACTORY-01: factory keeps __proto__/constructor spec attrs as own attributes', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, {});

  const fromAttrs = factory({
    tag: 'div',
    attrs: JSON.parse('{"__proto__":"nested-val","data-ok":"1"}'),
  });
  assert.equal(Object.prototype.hasOwnProperty.call(fromAttrs.attrs, '__proto__'), true);
  assert.equal(fromAttrs.attrs['__proto__'], 'nested-val');
  assert.equal(fromAttrs.attrs['data-ok'], '1');

  const fromTop = factory(JSON.parse('{"tag":"div","__proto__":"top-val","constructor":"ctor-val"}'));
  assert.equal(fromTop.attrs['__proto__'], 'top-val');
  assert.equal(fromTop.attrs.constructor, 'ctor-val');
  assert.equal(Object.getPrototypeOf(fromTop.attrs), Object.prototype);
});

// M189-FACTORY-02: a cyclic spec (children containing the spec itself) fails
// fast with a descriptive TypeError instead of a stack overflow, while a
// legitimately shared DAG child spec still builds distinct nodes.
test('M189-FACTORY-02: cyclic factory spec throws TypeError; shared DAG spec still builds', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, {});

  const cyclic = { tag: 'div', children: [] };
  cyclic.children.push(cyclic);
  assert.throws(
    () => factory(cyclic),
    (err) => err instanceof TypeError && /cycl/i.test(err.message),
  );

  const sharedChild = { tag: 'span', attrs: { title: 'x' } };
  const parent = factory({ tag: 'div', children: [sharedChild, sharedChild] });
  assert.equal(parent._children.length, 2);
  assert.notEqual(parent._children[0], parent._children[1]);
  assert.equal(parent._children[0].attrs.title, 'x');
  assert.equal(parent._children[1].attrs.title, 'x');
});

// M189-INNERHTML-01: fresh virtual-plan materialization keeps a '__proto__'
// attribute as an own entry on the created real node (generic path).
test('M189-INNERHTML-01: virtual-plan materialization keeps __proto__ attr as own entry', () => {
  const host = {
    tagName: 'DIV', nodeType: 1, attrs: {}, _id: '', _classes: new Set(),
    _children: [], _listeners: new Map(), _text: '',
    style: { _values: Object.create(null) },
    parentElement: null, parentNode: null,
  };
  const fresh = {
    id: 'c1', type: 'element', tag: 'span',
    attrs: JSON.parse('{"__proto__":"mv","title":"t1"}'),
    classes: [], style: {}, children: [],
  };
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([['sk', { fastEligible: true }]]),
    reconcileFn: () => ({
      ops: [{ op: 'insertBefore', node: fresh, parent: { id: 'root', type: 'root' }, before: null }],
      fullReplace: false, counters: {}, reason: 'ok',
      tree: { type: 'root', children: [fresh] },
    }),
    reconcileWorksOnVirtual: true,
  });

  const res = bridge(host, { skeleton: 'sk' });
  assert.equal(res.handled, true);
  assert.equal(host._children.length, 1);
  const child = host._children[0];
  assert.equal(Object.prototype.hasOwnProperty.call(child.attrs, '__proto__'), true);
  assert.equal(child.attrs['__proto__'], 'mv');
  assert.equal(child.attrs.title, 't1');
  assert.equal(Object.getPrototypeOf(child.attrs), Object.prototype);
});
