import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createP0Recorder,
  normalizeP0Events,
  compareP0Traces,
  snapshotP0Tree,
  collectVisibleTexts,
  runDualSimulation,
} from '../../src/opt-in/index.mjs';

// M1154 invariant hardening for src/opt-in/trace.mjs. Each test pins a
// public-contract invariant that the original module violated:
// prototype-key corruption, throw-on-hostile-input, depth/stack overflow,
// false-green canonical collisions, and multi-read getter surprises.

function withCleanProto(fn) {
  const before = { ...Object.prototype };
  try {
    return fn();
  } finally {
    for (const k of Object.keys(Object.prototype)) {
      if (!(k in before)) delete Object.prototype[k];
    }
  }
}

test('INV-1: __proto__/constructor keys survive canonicalization as own data keys without polluting prototypes', () => {
  withCleanProto(() => {
    const parsed = JSON.parse('{"event":"x","__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}');
    const norm = normalizeP0Events([parsed])[0];
    assert.equal(Object.prototype.hasOwnProperty.call(norm, '__proto__'), true);
    assert.deepEqual(norm.__proto__, { polluted: 1 });
    assert.deepEqual(norm.constructor, { prototype: { polluted: 2 } });
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);

    // The corrupted "[object Object]" / "function Object()" keys must not appear.
    assert.equal(Object.prototype.hasOwnProperty.call(norm, '[object Object]'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(norm, 'function Object() { [native code] }'), false);

    // Distinct __proto__ payloads must compare unequal (no silent conflation).
    const a = [JSON.parse('{"event":"x","__proto__":1}')];
    const b = [JSON.parse('{"event":"x","__proto__":2}')];
    assert.equal(compareP0Traces(a, b).pass, false);
    // A literal "[object Object]" key is a different field from "__proto__".
    assert.equal(compareP0Traces(a, [{ event: 'x', '[object Object]': 1 }]).pass, false);

    // Nested __proto__ is preserved too.
    const nested = normalizeP0Events([JSON.parse('{"event":"x","a":{"__proto__":{"polluted":3}}}')])[0];
    assert.deepEqual(nested.a.__proto__, { polluted: 3 });
    assert.equal({}.polluted, undefined);
  });
});

test('INV-1b: canonical output assigns __proto__ as data property (recorder events round-trip keeps it)', () => {
  const rec = createP0Recorder();
  const payload = JSON.parse('{"__proto__":{"polluted":9},"a":1}');
  const canonical = rec.record('x', payload);
  assert.equal(Object.prototype.hasOwnProperty.call(canonical, '__proto__'), true);
  const events = rec.events;
  assert.equal(Object.prototype.hasOwnProperty.call(events[0], '__proto__'), true);
  assert.equal({}.polluted, undefined);
});

test('INV-2: hostile property reads (throwing getters, revoked/throwing proxies) never throw out of normalize/compare', () => {
  const evil = { event: 'x', good: 1 };
  Object.defineProperty(evil, 'bad', { enumerable: true, get() { throw new Error('getter boom'); } });
  let norm;
  assert.doesNotThrow(() => { norm = normalizeP0Events([evil]); });
  assert.equal(norm[0].good, 1);

  // Throwing getter on the event name itself: normalized to an empty event, no throw.
  const evilEvent = {};
  Object.defineProperty(evilEvent, 'event', { enumerable: true, get() { throw new Error('event boom'); } });
  assert.doesNotThrow(() => normalizeP0Events([evilEvent]));

  // Nested throwing getter.
  const nested = { event: 'x', deep: {} };
  Object.defineProperty(nested.deep, 'bad', { enumerable: true, get() { throw new Error('deep boom'); } });
  assert.doesNotThrow(() => normalizeP0Events([nested]));

  // Array element getter.
  const arr = [1];
  Object.defineProperty(arr, '0', { enumerable: true, get() { throw new Error('idx boom'); } });
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x', a: arr }]));

  // Revoked proxy as an event and nested.
  const revoked = Proxy.revocable({ event: 'x' }, {});
  revoked.revoke();
  assert.doesNotThrow(() => normalizeP0Events([revoked.proxy]));
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x', p: revoked.proxy }]));

  // Proxy whose ownKeys trap throws.
  const keyTrap = new Proxy({ event: 'x' }, { ownKeys() { throw new Error('ownKeys boom'); } });
  assert.doesNotThrow(() => normalizeP0Events([keyTrap]));

  // options with a throwing getter must not throw.
  const badOpts = {};
  Object.defineProperty(badOpts, 'ignoredFields', { get() { throw new Error('opt boom'); } });
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x' }], badOpts));

  // options elements that cannot be stringified are skipped, not fatal.
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x', a: 1 }], { ignoredFields: [Object.create(null)] }));
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x' }], { ignoredPaths: [Object.create(null)] }));
  assert.doesNotThrow(() => compareP0Traces([{ event: 'x' }], [{ event: 'x' }], { tolerantFields: [Object.create(null)] }));

  // Events container with a throwing element getter does not throw.
  const container = [];
  Object.defineProperty(container, '0', { enumerable: true, get() { throw new Error('elem boom'); } });
  container.length = 1;
  assert.doesNotThrow(() => compareP0Traces(container, []));
});

test('INV-3: cyclic structures canonicalize with an explicit marker instead of throwing', () => {
  const self = { event: 'x' };
  self.self = self;
  let norm;
  assert.doesNotThrow(() => { norm = normalizeP0Events([self]); });
  assert.equal(JSON.stringify(norm).includes('[circular]'), true);

  const arr = [1];
  arr.push(arr);
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x', a: arr }]));

  const map = new Map();
  map.set('s', map);
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x', m: map }]));

  // Shared (non-cyclic) references still expand fully at each site.
  const shared = { a: 1 };
  const diamond = normalizeP0Events([{ event: 'x', p: shared, q: shared }])[0];
  assert.deepEqual(diamond.p, { a: 1 });
  assert.deepEqual(diamond.q, { a: 1 });
});

test('INV-4: deeply nested values hit the depth cap as data instead of throwing', () => {
  let deep = { event: 'x' };
  let cursor = deep;
  for (let i = 0; i < 200; i += 1) { cursor.next = {}; cursor = cursor.next; }
  let norm;
  assert.doesNotThrow(() => { norm = normalizeP0Events([deep]); });
  assert.equal(JSON.stringify(norm).includes('[max-depth]'), true);
  // Shallow values still canonicalize fully (cap is not over-eager).
  let shallow = { event: 'x' };
  let c2 = shallow;
  for (let i = 0; i < 40; i += 1) { c2.next = {}; c2 = c2.next; }
  c2.leaf = 'end';
  const shallowNorm = normalizeP0Events([shallow]);
  assert.equal(JSON.stringify(shallowNorm).includes('"end"'), true);
});

test('INV-5: large-magnitude numbers stay finite and distinct (no Infinity collapse / JSON null)', () => {
  const big = normalizeP0Events([{ event: 'x', v: 1e308 }])[0];
  assert.equal(Number.isFinite(big.v), true);
  assert.equal(big.v, 1e308);
  assert.equal(compareP0Traces([{ event: 'x', v: 1e308 }], [{ event: 'x', v: 1.5e308 }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', v: 1e308 }], [{ event: 'x', v: Number.MAX_VALUE }]).pass, false);
  assert.equal(normalizeP0Events([{ event: 'x', v: -1e308 }])[0].v, -1e308);
  // JSON round-trip through the recorder preserves the value (never null).
  const rec = createP0Recorder();
  rec.record('x', { v: 1e308 });
  assert.equal(rec.events[0].v, 1e308);
  // Ordinary rounding behavior is unchanged.
  assert.equal(normalizeP0Events([{ event: 'x', v: 5e-7 }])[0].v, 0.000001);
  assert.equal(normalizeP0Events([{ event: 'x', v: -0 }])[0].v, 0);
});

test('INV-6: Map/Set canonical forms cannot be forged by plain objects with __map__/__set__ keys', () => {
  assert.equal(compareP0Traces(
    [{ event: 'x', m: new Map([['a', 1]]) }],
    [{ event: 'x', m: { __map__: [['a', 1]] } }],
  ).pass, false);
  assert.equal(compareP0Traces(
    [{ event: 'x', m: new Set([1]) }],
    [{ event: 'x', m: { __set__: [1] } }],
  ).pass, false);
  // Genuine Map/Set values still compare equal to themselves.
  assert.equal(compareP0Traces(
    [{ event: 'x', m: new Map([['a', 1]]) }],
    [{ event: 'x', m: new Map([['a', 1]]) }],
  ).pass, true);
  assert.equal(compareP0Traces(
    [{ event: 'x', m: new Set([1, 2]) }],
    [{ event: 'x', m: new Set([2, 1]) }],
  ).pass, true);
});

test('INV-7: Date/RegExp/Error/DataView/WeakMap values are distinguished instead of collapsing to {}', () => {
  assert.equal(compareP0Traces([{ event: 'x', d: new Date(0) }], [{ event: 'x', d: new Date(1000) }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', d: new Date(0) }], [{ event: 'x', d: {} }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', d: new Date(0) }], [{ event: 'x', d: new Date(0) }]).pass, true);
  assert.equal(compareP0Traces([{ event: 'x', r: /ab/ }], [{ event: 'x', r: /ab/gi }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', r: /ab/gi }], [{ event: 'x', r: /ab/gi }]).pass, true);
  assert.equal(compareP0Traces([{ event: 'x', e: new Error('a') }], [{ event: 'x', e: new Error('b') }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', e: new TypeError('a') }], [{ event: 'x', e: new Error('a') }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', e: new Error('a') }], [{ event: 'x', e: {} }]).pass, false);
  const dv1 = new DataView(new Uint8Array([1, 2]).buffer);
  const dv2 = new DataView(new Uint8Array([1, 3]).buffer);
  assert.equal(compareP0Traces([{ event: 'x', v: dv1 }], [{ event: 'x', v: dv2 }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', v: dv1 }], [{ event: 'x', v: new DataView(new Uint8Array([1, 2]).buffer) }]).pass, true);
  assert.equal(compareP0Traces([{ event: 'x', v: new WeakMap() }], [{ event: 'x', v: new WeakSet() }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'x', v: new WeakMap() }], [{ event: 'x', v: {} }]).pass, false);
});

test('INV-8: string events and string containers follow the same alias rules as object events', () => {
  assert.deepEqual(normalizeP0Events(['CLICK']), [{ event: 'click' }]);
  assert.deepEqual(normalizeP0Events(['Text']), [{ event: 'text-write' }]);
  assert.equal(compareP0Traces(['CLICK'], [{ event: 'click' }]).pass, true);
  // A bare string is one event, not an iterable of characters.
  assert.deepEqual(normalizeP0Events('click'), [{ event: 'click' }]);
  assert.deepEqual(normalizeP0Events('ab'), [{ event: 'ab' }]);
});

test('INV-9: null/non-object options never throw', () => {
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x', timestamp: 1 }], null));
  assert.deepEqual(normalizeP0Events([{ event: 'x', timestamp: 1 }], null), [{ event: 'x', timestamp: 1 }]);
  assert.doesNotThrow(() => normalizeP0Events([{ event: 'x' }], 42));
  assert.doesNotThrow(() => compareP0Traces([{ event: 'x' }], [{ event: 'x' }], null));
  assert.equal(compareP0Traces([{ event: 'x' }], [{ event: 'x' }], null).pass, true);
  assert.doesNotThrow(() => snapshotP0Tree({ tag: 'div', children: [] }, null));
  assert.doesNotThrow(() => { const r = createP0Recorder(null); r.record('x'); });
});

test('INV-10: top-level alias duplicates resolve deterministically (first sorted alias wins, explicit key wins)', () => {
  // Sorted key order: textContent < valueText, so textContent wins regardless of insertion order.
  assert.deepEqual(normalizeP0Events([{ event: 'x', textContent: 'A', valueText: 'B' }])[0], { event: 'x', text: 'A' });
  assert.deepEqual(normalizeP0Events([{ event: 'x', valueText: 'B', textContent: 'A' }])[0], { event: 'x', text: 'A' });
  // Explicit canonical key still wins over any alias.
  assert.deepEqual(normalizeP0Events([{ event: 'x', textContent: 'A', text: 'B' }])[0], { event: 'x', text: 'B' });
});

test('INV-11: snapshotP0Tree tolerates cycles, deep trees, and throwing accessors without throwing', () => {
  const cyclic = { tag: 'div', children: [] };
  cyclic.children.push(cyclic);
  let snap;
  assert.doesNotThrow(() => { snap = snapshotP0Tree(cyclic); });
  assert.equal(snap.tag, 'div');

  const evilChildren = { tag: 'div' };
  Object.defineProperty(evilChildren, 'children', { get() { throw new Error('children boom'); } });
  assert.doesNotThrow(() => snapshotP0Tree(evilChildren));

  const evilTag = {};
  Object.defineProperty(evilTag, 'tag', { get() { throw new Error('tag boom'); } });
  assert.doesNotThrow(() => snapshotP0Tree(evilTag));

  const evilStyle = { tag: 'div', children: [] };
  Object.defineProperty(evilStyle, 'style', { get() { throw new Error('style boom'); } });
  assert.doesNotThrow(() => snapshotP0Tree(evilStyle));

  const evilText = { tag: 'div', children: [] };
  Object.defineProperty(evilText, 'textContent', { get() { throw new Error('tc boom'); } });
  assert.doesNotThrow(() => snapshotP0Tree(evilText));

  // Deep tree: completes (depth-capped) instead of RangeError.
  let root = { tag: 'div', children: [] };
  let cursor = root;
  for (let i = 0; i < 500; i += 1) {
    const child = { tag: 'div', children: [] };
    cursor.children = [child];
    cursor = child;
  }
  assert.doesNotThrow(() => snapshotP0Tree(root));

  // getAttribute / getAttributeNames failures degrade to no attrs.
  assert.doesNotThrow(() => snapshotP0Tree({
    tag: 'div', children: [],
    getAttribute() { throw new Error('ga boom'); },
    getAttributeNames() { return ['class']; },
  }));
  assert.doesNotThrow(() => snapshotP0Tree({
    tag: 'div', children: [],
    getAttribute() { return 'v'; },
    getAttributeNames() { throw new Error('gan boom'); },
  }));
  assert.doesNotThrow(() => snapshotP0Tree({
    tag: 'div', children: [],
    getAttribute() { return 'v'; },
    getAttributeNames() { return 42; },
  }));

  // visibleOnly + includeAttrs:false must not ReferenceError on hidden leaves.
  assert.equal(snapshotP0Tree({ tag: 'div', hidden: true, children: [] }, { visibleOnly: true, includeAttrs: false }), null);
  assert.doesNotThrow(() => snapshotP0Tree({ tag: 'div', hidden: true, children: [] }, { visibleOnly: true }));

  // Throwing Symbol.toPrimitive on tag does not throw.
  const primTag = { tag: { [Symbol.toPrimitive]() { throw new Error('prim boom'); } }, children: [] };
  assert.doesNotThrow(() => snapshotP0Tree(primTag));
});

test('INV-11b: snapshot attrs keep __proto__ as an own key without polluting prototypes', () => {
  withCleanProto(() => {
    const attrs = JSON.parse('{"__proto__":{"p":1},"class":"c"}');
    const snap = snapshotP0Tree({ tag: 'div', children: [], attrs });
    assert.equal(Object.prototype.hasOwnProperty.call(snap.attrs, '__proto__'), true);
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
  });
});

test('INV-12: collectVisibleTexts tolerates cycles, deep trees, and throwing accessors', () => {
  const cyclic = { tag: 'div', children: [], textContent: '' };
  cyclic.children.push(cyclic);
  assert.doesNotThrow(() => collectVisibleTexts(cyclic));

  const evil = { tag: 'div' };
  Object.defineProperty(evil, 'children', { get() { throw new Error('children boom'); } });
  assert.doesNotThrow(() => collectVisibleTexts(evil));

  const evilStyle = {};
  Object.defineProperty(evilStyle, 'display', { get() { throw new Error('display boom'); } });
  const styled = { tag: 'div', children: [{ type: 'text', text: 'hi' }], style: evilStyle };
  let texts;
  assert.doesNotThrow(() => { texts = collectVisibleTexts(styled); });
  assert.deepEqual(texts, ['hi']);

  let root = { tag: 'div', children: [] };
  let cursor = root;
  for (let i = 0; i < 500; i += 1) {
    const child = { tag: 'div', children: [] };
    cursor.children = [child];
    cursor = child;
  }
  cursor.children = [{ type: 'text', text: 'leaf' }];
  assert.doesNotThrow(() => collectVisibleTexts(root));
});

test('INV-13: recorder helpers tolerate null/garbage info and unprintable keys without throwing', () => {
  const rec = createP0Recorder();
  assert.doesNotThrow(() => rec.recordMount('a', null));
  assert.doesNotThrow(() => rec.recordMount('a', 'str'));
  assert.equal(Object.prototype.hasOwnProperty.call(rec.events.at(-1), '0'), false);
  assert.doesNotThrow(() => rec.recordUnmount('a', null));
  assert.doesNotThrow(() => rec.recordVisibility('a', true, null));
  assert.doesNotThrow(() => rec.recordSnapshot(null));
  assert.doesNotThrow(() => rec.recordSnapshot({ visibleTexts: 'abc' }));
  assert.deepEqual(rec.recordSnapshot({ visibleTexts: 'abc' }).visibleTexts, []);
  assert.doesNotThrow(() => rec.recordDomSnapshot('k', null, null));
  assert.doesNotThrow(() => rec.recordDomSnapshot('k', { tag: 'div', children: [] }, null));
  assert.doesNotThrow(() => rec.recordAssertion(Object.create(null), true));
  assert.doesNotThrow(() => rec.recordMount(Object.create(null)));
  assert.doesNotThrow(() => rec.recordMount({ toString() { throw new Error('key boom'); } }));
  assert.doesNotThrow(() => createP0Recorder(Object.defineProperty({}, 'ignoredFields', { get() { throw new Error('opt boom'); } })));
  const badFields = createP0Recorder({ ignoredFields: [Object.create(null)] });
  assert.doesNotThrow(() => badFields.record('x', { a: 1 }));
});

test('INV-13b: componentStates keeps __proto__/constructor keys as own entries (no Map-to-object loss)', () => {
  const rec = createP0Recorder();
  rec.recordMount('__proto__');
  rec.recordMount('constructor');
  const states = rec.componentStates();
  assert.equal(Object.prototype.hasOwnProperty.call(states, '__proto__'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(states, 'constructor'), true);
  assert.deepEqual(states.__proto__, { mounted: true, visible: true, mode: 'native' });
  assert.equal({}.mounted, undefined);
});

test('INV-14: runDualSimulation reads result.events exactly once (multi-read getters cannot flip the trace)', () => {
  let reads = 0;
  const refResult = {};
  Object.defineProperty(refResult, 'events', {
    get() {
      reads += 1;
      return reads === 1 ? [{ event: 'a' }] : [{ event: 'DIFFERENT' }];
    },
  });
  let out;
  assert.doesNotThrow(() => {
    out = runDualSimulation({
      operations: [],
      runReference: () => refResult,
      runCandidate: () => ({ events: [{ event: 'a' }] }),
    });
  });
  assert.equal(out.pass, true);
  assert.equal(reads, 1);
  assert.deepEqual(out.referenceTrace, [{ event: 'a' }]);
});

test('INV-14b: runDualSimulation tolerates hostile option/result getters', () => {
  const badOps = { runReference: () => {}, runCandidate: () => {} };
  Object.defineProperty(badOps, 'operations', { get() { throw new Error('ops boom'); } });
  assert.throws(() => runDualSimulation(badOps), TypeError);

  const badEvents = {};
  Object.defineProperty(badEvents, 'events', { get() { throw new Error('events boom'); } });
  let out;
  assert.doesNotThrow(() => {
    out = runDualSimulation({
      operations: [],
      runReference: () => badEvents,
      runCandidate: () => ({ events: [] }),
    });
  });
  assert.equal(out.pass, true);

  // compareState with a throwing state getter reports a clean mismatch, not a throw.
  const refState = {};
  Object.defineProperty(refState, 'x', { enumerable: true, get() { throw new Error('state boom'); } });
  let out2;
  assert.doesNotThrow(() => {
    out2 = runDualSimulation({
      operations: [],
      runReference: () => ({ state: {} }),
      runCandidate: () => ({ state: {} }),
      compareState: true,
      referenceState: refState,
      candidateState: { x: 1 },
    });
  });
  assert.equal(out2.stateComparison.pass, false);
});

test('INV-15: documented valid behavior is preserved (regression controls)', () => {
  // Number normalization contract.
  assert.equal(normalizeP0Events([{ event: 'x', v: NaN }])[0].v, '[NaN]');
  assert.equal(normalizeP0Events([{ event: 'x', v: Infinity }])[0].v, '[Infinity]');
  assert.equal(normalizeP0Events([{ event: 'x', v: -Infinity }])[0].v, '[-Infinity]');
  assert.equal(normalizeP0Events([{ event: 'x', v: 1.23456789 }])[0].v, 1.234568);
  // Alias / consumption rules.
  assert.deepEqual(normalizeP0Events([{ name: 'click', target: 'btn' }])[0], { event: 'click', target: 'btn' });
  assert.deepEqual(
    normalizeP0Events([{ event: 'card-play', name: 'Knight', cost: 3 }])[0],
    { cost: 3, event: 'card-play', name: 'Knight' },
  );
  // Default perf-key stripping + timestamp opt-in.
  assert.deepEqual(normalizeP0Events([{ event: 'x', frameMs: 5, timestamp: 7 }])[0], { event: 'x', timestamp: 7 });
  assert.deepEqual(normalizeP0Events([{ event: 'x', timestamp: 7 }], { ignoreTimestampFields: true })[0], { event: 'x' });
  // Ignore-fields / ignore-paths semantics.
  assert.deepEqual(
    normalizeP0Events([{ event: 'x', secret: 1, deep: { secret: 2 } }], { ignoredFields: ['secret'] })[0],
    { deep: {}, event: 'x' },
  );
  assert.deepEqual(
    normalizeP0Events([{ event: 'x', deep: { secret: 2, keep: 3 } }], { ignoredPaths: ['deep.secret'] })[0],
    { deep: { keep: 3 }, event: 'x' },
  );
  // Input is never mutated.
  const input = { type: 'click', textContent: 'Hi', wrap: { a: 1 } };
  const before = JSON.stringify(input);
  normalizeP0Events([input]);
  assert.equal(JSON.stringify(input), before);
  // Recorder still validates its primary argument.
  const rec = createP0Recorder();
  assert.throws(() => rec.record(42), TypeError);
  assert.throws(() => rec.record(null), TypeError);
  // runDualSimulation still requires operations + both runners.
  assert.throws(() => runDualSimulation({ operations: [], runReference: () => {} }), TypeError);
  assert.throws(() => normalizeP0Events(42), TypeError);
});
