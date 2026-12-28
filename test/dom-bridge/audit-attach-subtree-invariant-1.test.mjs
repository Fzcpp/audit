// M1183 — invariant hardening for src/dom-bridge/attach-subtree.mjs.
//
// Every test below goes RED on the pre-hardening source (verified by running
// this file against a temp copy of the original module) and GREEN on the
// hardened source; the module suite (attach-subtree.test.mjs,
// adversarial-lazy-hooks.test.mjs, review-r1/r3-regressions.test.mjs,
// source-scan.test.mjs, typora-baseline-integration.test.mjs) stays GREEN
// throughout. Pure Node only (helpers.mjs fake DOM env). Round 2 adds the
// iterable-children pre-vetting case (P2-1) and the text-only single child
// case (P2-2), both RED on the round-1 tip.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLazyNodeFactory,
  attachCompiledSubtree,
  linkChildDirect,
  unlinkChildDirect,
  setOwnerDocumentSafe,
  parseInlineStyleSafe,
  createNodeIdentityCache,
  makeTyporaTreeSuspend,
} from '../../src/dom-bridge/attach-subtree.mjs';
import { createFakeDomEnv } from './helpers.mjs';

function plain(tag = 'DIV') {
  return {
    tagName: tag, nodeType: 1, _children: [],
    parentElement: null, parentNode: null,
    attrs: {}, _id: '', _classes: new Set(), _listeners: new Map(),
    dirty: { layout: false, paint: false },
  };
}
function mkFactory(env) {
  return createLazyNodeFactory(env.UINode, { Style: env.Style, ClassList: env.ClassList });
}
function revocable(obj) {
  const box = Proxy.revocable(obj, {});
  box.revoke();
  return box.proxy;
}
const isCycleErr = (e) => e && (e.name === 'HierarchyRequestError' || /cycle/i.test(e.message || ''));

test('invariant m1183: linkChildDirect rejects nullish/primitive endpoints with TypeError', () => {
  const child = plain();
  assert.throws(() => linkChildDirect(null, child), { name: 'TypeError', message: /parent node is required/ });
  assert.throws(() => linkChildDirect(undefined, child), { name: 'TypeError', message: /parent node is required/ });
  assert.throws(() => linkChildDirect(42, child), { name: 'TypeError', message: /parent node is required/ });
  const parent = plain();
  assert.throws(() => linkChildDirect(parent, null), { name: 'TypeError', message: /child node is required/ });
  assert.throws(() => linkChildDirect(parent, undefined), { name: 'TypeError', message: /child node is required/ });
  assert.equal(parent._children.length, 0, 'rejected links must not mutate the child list');
});

test('invariant m1183: linkChildDirect normalizes non-finite/string/fractional indexes', () => {
  const linkABC = (idx) => {
    const parent = plain();
    const a = plain('A'); const b = plain('B'); const c = plain('C');
    linkChildDirect(parent, a); linkChildDirect(parent, b); linkChildDirect(parent, c);
    linkChildDirect(parent, a, idx);
    return parent._children.map((x) => x.tagName).join(',');
  };
  assert.equal(linkABC(NaN), 'B,C,A', 'NaN index reads as append');
  assert.equal(linkABC('1'), 'B,C,A', 'string index reads as append, not splice coercion');
  assert.equal(linkABC(Infinity), 'B,C,A', 'Infinity index reads as append');
  assert.equal(linkABC(-Infinity), 'B,C,A', '-Infinity index reads as append');
  assert.equal(linkABC(1.9), 'B,A,C', 'fractional index truncates toward zero');
  assert.equal(linkABC(1), 'B,A,C', 'valid integer index still positions exactly');
});

test('invariant m1183: linkChildDirect replaces a non-array _children bag instead of crashing', () => {
  const parent = plain();
  parent._children = {};
  const child = plain('SPAN');
  linkChildDirect(parent, child);
  assert.equal(parent._children.length, 1);
  assert.equal(parent._children[0], child);

  const parent2 = plain();
  parent2._children = 5;
  linkChildDirect(parent2, plain('B'));
  assert.equal(parent2._children.length, 1);
});

test('invariant m1183: cycle guard fails closed on throwing getters, repeat visits, and over-deep chains', () => {
  // Throwing parentElement getter on an ancestor: cannot prove acyclic.
  const child = plain('C');
  const mid = plain('M');
  Object.defineProperty(mid, 'parentElement', {
    configurable: true,
    get() { throw new Error('boom-pe'); },
  });
  child.parentElement = mid;
  assert.throws(() => linkChildDirect(mid, child), (e) => isCycleErr(e));
  assert.equal(mid._children.length, 0, 'rejected cycle link must not mutate mid');

  // Mutual parent cycle: the ancestry walk repeats a node before ever
  // reaching the bottom, so the link is refused instead of looping.
  const a = plain('A'); const b = plain('B'); const orphan = plain('O');
  a.parentElement = b; b.parentElement = a;
  assert.throws(() => linkChildDirect(a, orphan), (e) => isCycleErr(e));
  assert.equal(a._children.length, 0, 'rejected cycle link must not mutate a');
});

test('invariant m1183: unlinkChildDirect detaches from parentNode too and survives hostile getters', () => {
  const A = plain('A'); const B = plain('B'); const c = plain('C');
  A._children.push(c); B._children.push(c);
  c.parentElement = A; c.parentNode = B;
  unlinkChildDirect(c);
  assert.equal(A._children.length, 0);
  assert.equal(B._children.length, 0, 'parentNode child list must also release the child');
  assert.equal(c.parentElement, null);
  assert.equal(c.parentNode, null);

  const hostile = plain('H');
  const holder = plain('HOLDER');
  holder._children.push(hostile);
  Object.defineProperty(hostile, 'parentElement', {
    configurable: true,
    get() { throw new Error('boom-pe-unlink'); },
  });
  hostile.parentNode = holder;
  assert.doesNotThrow(() => unlinkChildDirect(hostile));
  assert.equal(holder._children.length, 0, 'readable parentNode list still detaches');
  assert.equal(hostile.parentNode, null);
});

test('invariant m1183: setOwnerDocumentSafe never throws on frozen/hostile nodes', () => {
  assert.doesNotThrow(() => setOwnerDocumentSafe(Object.freeze(plain()), { d: 1 }));
  assert.doesNotThrow(() => setOwnerDocumentSafe(null, {}));
  assert.doesNotThrow(() => setOwnerDocumentSafe(42, {}));
  const hostile = plain();
  Object.defineProperty(hostile, '_ownerDocument', {
    configurable: true,
    set() { throw new Error('boom-od-set'); },
  });
  assert.doesNotThrow(() => setOwnerDocumentSafe(hostile, { d: 2 }));
});

test('invariant m1183: parseInlineStyleSafe skips throwing object getters per-property', () => {
  const bag = { color: 'red' };
  Object.defineProperty(bag, 'width', {
    enumerable: true,
    get() { throw new Error('boom-w'); },
  });
  const values = parseInlineStyleSafe(bag);
  assert.equal(values.color, 'red', 'readable declarations still land');
  assert.equal('width' in values, false);
});

test('invariant m1183: factory children normalization accepts single specs/iterables, rejects strings and scalars', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  const single = factory({ tag: 'div', children: { tag: 'span', text: 'one' } });
  assert.equal(single._children.length, 1, 'single child spec object becomes one child');
  assert.equal(single._children[0].tagName, 'SPAN');

  const fromSet = factory({ tag: 'div', children: new Set([{ tag: 'span' }]) });
  assert.equal(fromSet._children.length, 1, 'iterable child collections still work');

  assert.throws(
    () => factory({ tag: 'div', children: 'abc' }),
    { name: 'TypeError', message: /spec\.children must be an array or a single spec/ },
  );
  assert.throws(
    () => factory({ tag: 'div', children: 5 }),
    { name: 'TypeError', message: /spec\.children must be an array or a single spec/ },
  );
  assert.throws(
    () => factory({ tag: 'div', children: { 0: { tag: 'span' }, length: 1 } }),
    { name: 'TypeError', message: /spec\.children must be an array or a single spec/ },
  );
});

test('invariant m1183 r2: factory accepts single text-only and minimal child specs', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  // A bare {text: ...} spec has no tag, so it builds exactly what the array
  // form builds (missing tag defaults to div); the single form must not be
  // rejected for lacking tag/tagName/type/nodeType.
  const textOnly = factory({ tag: 'div', children: { text: 'hi' } });
  const textArray = factory({ tag: 'div', children: [{ text: 'hi' }] });
  assert.equal(textOnly._children.length, 1, 'text-only single child becomes one child');
  assert.equal(textOnly._children[0].tagName, textArray._children[0].tagName, 'single form matches array form');
  assert.equal(textOnly._children[0].nodeType, textArray._children[0].nodeType);

  const underscoreText = factory({ tag: 'div', children: { _text: 'yo' } });
  assert.equal(underscoreText._children.length, 1);

  // A typed text spec still builds a real text node as a single child.
  const typedText = factory({ tag: 'div', children: { type: 'text', text: 'hi' } });
  assert.equal(typedText._children.length, 1);
  assert.equal(typedText._children[0].nodeType, 3, 'typed text spec builds a text node');
  assert.equal(typedText._children[0]._text, 'hi');

  const minimalPrebuilt = plain('SPAN');
  const withPrebuilt = factory({ tag: 'div', children: minimalPrebuilt });
  assert.equal(withPrebuilt._children.length, 1, 'node-like single child links as-is');
  assert.equal(withPrebuilt._children[0], minimalPrebuilt);
});

test('invariant m1183: factory rejects non-spec values and arrays, defaults empty tags to div', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  for (const bad of [true, () => {}, Symbol('s'), 10n]) {
    assert.throws(
      () => factory(bad),
      { name: 'TypeError', message: /spec must be an object, string, or number/ },
    );
  }
  assert.throws(
    () => factory([{ tag: 'span' }]),
    { name: 'TypeError', message: /not an array/ },
  );

  assert.equal(factory('').tagName, 'DIV', 'empty string tag defaults to div, not a nameless element');
  assert.equal(factory({ tag: '' }).tagName, 'DIV');
  assert.equal(factory({ tag: '   ' }).tagName, 'DIV');
  assert.equal(factory({ tag: 'span' }).tagName, 'SPAN', 'real tags unchanged');
});

test('invariant m1183: primitive slotHandle/slotKey are ignored (no WeakMap TypeError leak)', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  const a1 = factory({ tag: 'span', slotHandle: 'x' });
  const a2 = factory({ tag: 'span', slotHandle: 'x' });
  assert.notEqual(a1, a2, 'primitive slotHandle never caches');

  const b = factory({ tag: 'span', slotKey: 7 });
  assert.equal(b.tagName, 'SPAN');
});

test('invariant m1183: createStyle returning null falls back to a usable style bag', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, { createStyle: () => null });
  const node = factory({ tag: 'div', style: { color: 'red' } });
  assert.ok(node.style && typeof node.style === 'object');
  assert.ok(node.style._values && typeof node.style._values === 'object');
  assert.equal(node.style._values.color, 'red');
});

test('invariant m1183: identity caches degrade on primitive slots instead of leaking WeakMap errors', () => {
  const cache = createNodeIdentityCache();
  const node = plain();
  assert.equal(cache.get('str'), undefined);
  assert.equal(cache.has('str'), false);
  assert.doesNotThrow(() => cache.set('str', node));
  assert.equal(cache.get('str'), undefined, 'primitive slot stores nothing');
  assert.equal(cache.slotOf(node), undefined);

  let calls = 0;
  const made = cache.nodeFor('str', () => { calls += 1; return plain(); });
  assert.equal(calls, 1, 'nodeFor still invokes the factory exactly once for primitive slots');
  assert.ok(made);

  // Object slots keep exact single-instance semantics (pre-existing contract).
  const slot = {};
  const n1 = cache.nodeFor(slot, () => plain());
  const n2 = cache.nodeFor(slot, () => plain());
  assert.equal(n1, n2);
  cache.set(slot, n1);
  assert.equal(cache.get(slot), n1);
  assert.equal(cache.slotOf(n1), slot);
  cache.delete(slot);
  assert.equal(cache.get(slot), undefined);
  assert.equal(cache.slotOf(n1), undefined);
});

test('invariant m1183: makeTyporaTreeSuspend validates counter and callback eagerly', () => {
  assert.throws(() => makeTyporaTreeSuspend(null), { name: 'TypeError', message: /suspend counter object is required/ });
  assert.throws(() => makeTyporaTreeSuspend(42), { name: 'TypeError', message: /suspend counter object is required/ });
  const suspend = makeTyporaTreeSuspend({ value: 0 });
  assert.throws(() => suspend(null), { name: 'TypeError', message: /suspend callback must be a function/ });
  assert.equal(suspend(() => 42), 42, 'valid callback still runs');
});

test('invariant m1183: attachCompiledSubtree accepts function parents and null adapters, rejects spec-without-class', () => {
  const env = createFakeDomEnv();
  const fnParent = function () {};
  fnParent.tagName = 'DIV'; fnParent.nodeType = 1;
  fnParent._children = []; fnParent.parentElement = null; fnParent.parentNode = null;
  fnParent.attrs = {}; fnParent._classes = new Set(); fnParent._listeners = new Map();
  attachCompiledSubtree(fnParent, [{ tag: 'span' }], {
    UINodeClass: env.UINode, Style: env.Style, ClassList: env.ClassList,
  });
  assert.equal(fnParent._children.length, 1, 'function-typed parent must attach like an object parent');

  const parent = plain();
  const prebuilt = plain('B');
  const statsEmpty = attachCompiledSubtree(parent, [], null);
  assert.equal(statsEmpty.nodesLinked, 0, 'null adapter with empty input is a no-op attach');

  attachCompiledSubtree(parent, [prebuilt], {});
  assert.equal(parent._children.length, 1, 'prebuilt-only input still attaches with no class/factory');
  assert.equal(prebuilt.parentElement, parent);

  assert.throws(
    () => attachCompiledSubtree(plain(), [{ tag: 'span' }], {}),
    { name: 'TypeError', message: /UINodeClass or factory required/ },
  );
  assert.throws(
    () => attachCompiledSubtree(plain(), [{ tag: 'span' }], { factory: {} }),
    { name: 'TypeError', message: /adapter factory must be a function/ },
  );
});

test('invariant m1183: attachCompiledSubtree consumes iterable irChildren element-wise', () => {
  const env = createFakeDomEnv();
  const parent = plain();
  attachCompiledSubtree(parent, new Set([{ tag: 'span' }]), {
    UINodeClass: env.UINode, Style: env.Style, ClassList: env.ClassList,
  });
  assert.equal(parent._children.length, 1);
  assert.equal(parent._children[0].tagName, 'SPAN', 'Set input attaches the spec, not the Set itself');
});

test('invariant m1183: attach dedupes repeated top-level nodes in links and stats', () => {
  const parent = plain();
  const child = plain('B');
  const stats = attachCompiledSubtree(parent, [child, child], {});
  assert.equal(parent._children.length, 1);
  assert.equal(stats.nodesLinked, 1, 'duplicate input links once');
  assert.equal(stats.children.length, 1);
  assert.equal(stats.nodesReused, 1);
});

test('invariant m1183: attach pre-checks built subtrees so a parent-embedding spec steals nothing', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  // Deep embedding: spec builds a subtree whose descendant IS the parent.
  // The old code linked the inner divs first (linkChildDirect unlinked the
  // parent from its previous home) before noticing the cycle.
  const home = plain('HOME');
  const parent = plain('PARENT');
  home._children.push(parent);
  parent.parentElement = home;
  parent.parentNode = home;
  const other = plain('OTHER');
  const stolen = plain('STOLEN');
  other._children.push(stolen);
  stolen.parentElement = other;
  stolen.parentNode = other;

  assert.throws(
    () => attachCompiledSubtree(parent, [{ tag: 'div', children: [parent] }, stolen], { factory }),
    (e) => isCycleErr(e),
  );
  assert.equal(parent.parentElement, home, 'parent keeps its previous parent');
  assert.equal(home._children.length, 1);
  assert.equal(home._children[0], parent);
  assert.equal(parent._children.length, 0, 'parent gains no cyclic children');
  assert.equal(stolen.parentElement, other, 'later siblings are not detached before the cycle check');
  assert.equal(other._children.length, 1);
});

test('invariant m1183 r2: attach pre-checks iterable children so a parent-embedding spec steals nothing', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  const cases = [
    ['Set', (p) => new Set([p])],
    ['array-iterator', (p) => [p][Symbol.iterator]()],
    ['Map values', (p) => new Map([['k', p]]).values()],
    ['generator', (p) => function* () { yield p; }()],
  ];
  for (const [shape, makeKids] of cases) {
    const home = plain('HOME');
    const parent = plain('PARENT');
    home._children.push(parent);
    parent.parentElement = home;
    parent.parentNode = home;
    assert.throws(
      () => attachCompiledSubtree(parent, [{ tag: 'div', children: makeKids(parent) }], { factory }),
      (e) => isCycleErr(e),
      `${shape}: parent embedding must throw before linking`,
    );
    assert.equal(parent.parentElement, home, `${shape}: parent keeps its previous parent`);
    assert.equal(parent.parentNode, home);
    assert.equal(home._children.length, 1);
    assert.equal(home._children[0], parent);
    assert.equal(parent._children.length, 0, 'parent gains no cyclic children');
  }
});

test('invariant m1183 r2: attach still builds one-shot iterable children after vetting', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);
  function* gen() { yield { tag: 'span' }; }
  const parent = plain();
  attachCompiledSubtree(parent, [{ tag: 'div', children: gen() }], { factory });
  assert.equal(parent._children.length, 1);
  assert.equal(parent._children[0]._children.length, 1, 'generator child survives the pre-vetting walk');
  assert.equal(parent._children[0]._children[0].tagName, 'SPAN');
});

test('invariant m1183 r3: attach refuses a shared one-shot iterable reused by two specs', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);
  const fmt = (p) => p._children.map((c) => `${c.tagName}:${c._children.map((x) => x.tagName).join(',')}`).join(' | ');

  // Distinct generators stay the control: both specs keep their SPAN child.
  function* gen1() { yield { tag: 'span' }; }
  function* gen2() { yield { tag: 'span' }; }
  const control = plain();
  attachCompiledSubtree(control, [{ tag: 'div', children: gen1() }, { tag: 'div', children: gen2() }], { factory });
  assert.equal(fmt(control), 'DIV:SPAN | DIV:SPAN', 'distinct one-shot iterables build independently');

  // The SAME generator backing two specs in one attach can supply only one
  // build (the first drain exhausts it), so the reuse is a named TypeError
  // with the parent untouched — never a silent dropped child.
  const home = plain('HOME');
  const parent = plain('PARENT');
  home._children.push(parent);
  parent.parentElement = home;
  parent.parentNode = home;
  const shared = (function* () { yield { tag: 'span' }; }());
  assert.throws(
    () => attachCompiledSubtree(parent, [{ tag: 'div', children: shared }, { tag: 'div', children: shared }], { factory }),
    { name: 'TypeError', message: /same one-shot iterable children collection is reused/ },
  );
  assert.equal(parent._children.length, 0, 'rejected shared-generator attach must not link anything');
  assert.equal(parent.parentElement, home, 'parent keeps its previous parent');
  assert.equal(home._children.length, 1);
  assert.equal(home._children[0], parent);

  // Same spec object twice (carrying the one generator) is the same reuse.
  const parent2 = plain();
  const spec = { tag: 'div', children: (function* () { yield { tag: 'span' }; }()) };
  assert.throws(
    () => attachCompiledSubtree(parent2, [spec, spec], { factory }),
    { name: 'TypeError', message: /same one-shot iterable children collection is reused/ },
  );
  assert.equal(parent2._children.length, 0);

  // Nested reuse inside one outer spec is refused the same way.
  const parent3 = plain();
  const nestedShared = (function* () { yield { tag: 'span' }; }());
  assert.throws(
    () => attachCompiledSubtree(parent3, [{
      tag: 'div',
      children: [{ tag: 'div', children: nestedShared }, { tag: 'div', children: nestedShared }],
    }], { factory }),
    { name: 'TypeError', message: /same one-shot iterable children collection is reused/ },
  );
  assert.equal(parent3._children.length, 0);

  // A repeatable (re-iterable) collection shared by two specs is unaffected:
  // each spec drains its own fresh iterator and keeps its child.
  const parent4 = plain();
  const sharedSet = new Set([{ tag: 'span' }]);
  attachCompiledSubtree(parent4, [{ tag: 'div', children: sharedSet }, { tag: 'div', children: sharedSet }], { factory });
  assert.equal(fmt(parent4), 'DIV:SPAN | DIV:SPAN', 'repeatable iterable reuse is not one-shot reuse');
});

test('invariant m1183 r4: attach refuses delegated/shared-cursor one-shot iterables reused by two specs', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);
  const fmt = (p) => p._children.map((c) => `${c.tagName}:${c._children.map((x) => x.tagName).join(',')}`).join(' | ');
  const named = { name: 'TypeError', message: /same one-shot iterable children collection is reused/ };

  const assertRejectedAttach = (parent, home) => {
    assert.equal(parent._children.length, 0, 'rejected shared-cursor attach must not link anything');
    assert.equal(parent.parentElement, home, 'parent keeps its previous parent');
    assert.equal(parent.parentNode, home);
    assert.equal(home._children.length, 1);
    assert.equal(home._children[0], parent);
  };
  const housedParent = () => {
    const home = plain('HOME');
    const parent = plain('PARENT');
    home._children.push(parent);
    parent.parentElement = home;
    parent.parentNode = home;
    return { home, parent };
  };

  // Delegating wrapper: Symbol.iterator() does NOT return the wrapper itself
  // (it returns the one shared generator), so the r3 self-return check
  // misses it. The first drain exhausts the generator; a second drain
  // yields [] and must raise the same named TypeError, never a silent
  // `DIV: | DIV:` build with the parent linked.
  {
    const { home, parent } = housedParent();
    const sharedGen = (function* () { yield { tag: 'span' }; }());
    const wrapper = { [Symbol.iterator]() { return sharedGen; } };
    assert.throws(
      () => attachCompiledSubtree(parent, [{ tag: 'div', children: wrapper }, { tag: 'div', children: wrapper }], { factory }),
      named,
      'delegating wrapper over one shared generator must throw the named TypeError',
    );
    assertRejectedAttach(parent, home);
  }

  // Fresh iterator objects, shared cursor: each Symbol.iterator() call
  // builds a new {next} object, but all of them advance ONE counter, so
  // the second drain is shorter than the first and must throw the same
  // named TypeError (length-difference arm).
  {
    const { home, parent } = housedParent();
    let cursor = 0;
    const kids = [{ tag: 'span' }];
    const sharedCursor = {
      [Symbol.iterator]() {
        return {
          next() {
            if (cursor >= kids.length) return { done: true, value: undefined };
            const value = kids[cursor];
            cursor += 1;
            return { done: false, value };
          },
        };
      },
    };
    assert.throws(
      () => attachCompiledSubtree(parent, [{ tag: 'div', children: sharedCursor }, { tag: 'div', children: sharedCursor }], { factory }),
      named,
      'fresh-iterator/shared-cursor iterable must throw the named TypeError',
    );
    assertRejectedAttach(parent, home);
  }

  // Control: a wrapper over a generator FUNCTION is genuinely repeatable —
  // each Symbol.iterator() call starts a fresh generator — so both specs
  // keep their SPAN child.
  {
    const parent = plain();
    function* spanGen() { yield { tag: 'span' }; }
    const repeatableWrapper = { [Symbol.iterator]() { return spanGen(); } };
    attachCompiledSubtree(parent, [{ tag: 'div', children: repeatableWrapper }, { tag: 'div', children: repeatableWrapper }], { factory });
    assert.equal(fmt(parent), 'DIV:SPAN | DIV:SPAN', 'wrapper over a generator function builds both children');
  }

  // Control via _children: the same delegated wrapper reached through the
  // second child-list field is the same reuse.
  {
    const { home, parent } = housedParent();
    const sharedGen = (function* () { yield { tag: 'span' }; }());
    const wrapper = { [Symbol.iterator]() { return sharedGen; } };
    assert.throws(
      () => attachCompiledSubtree(parent, [{ tag: 'div', _children: wrapper }, { tag: 'div', _children: wrapper }], { factory }),
      named,
      'delegating wrapper shared via _children must throw the named TypeError',
    );
    assertRejectedAttach(parent, home);
  }
});

test('invariant m1183 r3: iterable drains are bounded so an infinite generator fails fast', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);
  function* infinite() { while (true) yield { tag: 'span' }; }

  const parent = plain();
  assert.throws(
    () => attachCompiledSubtree(parent, [{ tag: 'div', children: infinite() }], { factory }),
    { name: 'TypeError', message: /iterable children exceed the maximum/ },
  );
  assert.equal(parent._children.length, 0, 'oversized attach must leave the parent untouched');

  assert.throws(
    () => factory({ tag: 'div', children: infinite() }),
    { name: 'TypeError', message: /iterable children exceed the maximum/ },
    'direct factory builds are bounded too',
  );

  assert.throws(
    () => attachCompiledSubtree(plain(), infinite(), { factory }),
    { name: 'TypeError', message: /iterable children exceed the maximum/ },
    'top-level iterable irChildren are bounded',
  );
});

test('invariant m1183: attach commit hooks are contained and remaining steps still run', () => {
  const env = createFakeDomEnv();
  const factory = mkFactory(env);

  // recordMount throws: dirty mark still runs, stats returned with the error recorded.
  {
    const parent = plain();
    let dirtyMarks = 0;
    const stats = attachCompiledSubtree(parent, [plain('B')], {
      recordMount() { throw new Error('boom-rm'); },
      markParentDirty() { dirtyMarks += 1; },
    });
    assert.equal(parent._children.length, 1, 'subtree linked despite recordMount failure');
    assert.equal(dirtyMarks, 1);
    assert.equal(stats.mountRecorded, false);
    assert.equal(stats.parentDirtyMarks, 1);
    assert.equal(stats.commitErrors.length, 1);
    assert.equal(stats.commitErrors[0].hook, 'recordMount');
  }

  // markParentDirty throws: stats still returned (parent dirty falls back untouched).
  {
    const parent = plain();
    const stats = attachCompiledSubtree(parent, [plain('B')], {
      markParentDirty() { throw new Error('boom-dirty'); },
    });
    assert.equal(parent._children.length, 1);
    assert.equal(stats.parentDirtyMarks, 0);
    assert.equal(stats.commitErrors.length, 1);
    assert.equal(stats.commitErrors[0].hook, 'markParentDirty');
  }

  // startImgLoad throws on the middle image: later images still start.
  {
    const parent = plain();
    const loads = [];
    const stats = attachCompiledSubtree(parent, [
      { tag: 'img', src: 'a.png' }, { tag: 'img', src: 'b.png' }, { tag: 'img', src: 'c.png' },
    ], {
      factory,
      startImgLoad(node, url) {
        loads.push(url);
        if (url === 'b.png') throw new Error('boom-img');
      },
    });
    assert.deepEqual(loads, ['a.png', 'b.png', 'c.png']);
    assert.equal(stats.imagesStartedOnCommit, 2, 'only successful starts count');
    assert.equal(stats.commitErrors.length, 1);
    assert.equal(stats.commitErrors[0].hook, 'startImgLoad');
  }

  // hydrateImages throws: recordMount still runs.
  {
    const parent = plain();
    let mounts = 0;
    const stats = attachCompiledSubtree(parent, [plain('B')], {
      hydrateImages() { throw new Error('boom-hyd'); },
      recordMount() { mounts += 1; },
    });
    assert.equal(mounts, 1);
    assert.equal(stats.mountRecorded, true);
    assert.equal(stats.commitErrors.length, 1);
    assert.equal(stats.commitErrors[0].hook, 'hydrateImages');
  }

  // invalidateSelectorCache throws: commit continues to the mount record.
  {
    const parent = plain();
    let mounts = 0;
    const stats = attachCompiledSubtree(parent, [plain('B')], {
      invalidateSelectorCache() { throw new Error('boom-inv'); },
      recordMount() { mounts += 1; },
    });
    assert.equal(mounts, 1);
    assert.equal(stats.commitErrors.length, 1);
    assert.equal(stats.commitErrors[0].hook, 'invalidateSelectorCache');
  }

  // Clean attach carries an empty commitErrors array (never undefined).
  {
    const stats = attachCompiledSubtree(plain(), [plain('B')], {});
    assert.deepEqual(stats.commitErrors, []);
  }
});

test('invariant m1183: attach stats containers are copies, not live aliases', () => {
  const parent = plain();
  let captured = null;
  const stats = attachCompiledSubtree(parent, [plain('B')], {
    recordMount(p, kids) { captured = kids; },
  });
  stats.children.push(plain('X'));
  assert.equal(captured.length, 1, 'mutating stats.children must not rewrite the recorded mount batch');
  assert.deepEqual(stats.commitErrors, [], 'clean attach still carries the (empty) commitErrors bag');
});

test('invariant m1183: attach survives hostile paintSources size accessors', () => {
  const parent = plain();
  const paintSources = {};
  Object.defineProperty(paintSources, 'size', {
    get() { throw new Error('boom-size'); },
  });
  const stats = attachCompiledSubtree(parent, [plain('B')], { paintSources });
  assert.equal(parent._children.length, 1);
  assert.equal(stats.paintSourcesDeltaDuringSuspend, 0, 'unreadable size degrades to the null-delta branch');
});
