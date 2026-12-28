import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TRANSFORM_AXIS_ALIGNED,
  TRANSFORM_NONE,
  TRANSFORM_NON_AXIS_ALIGNED,
  buildGeometryStore,
  createGeometryTable,
  extractSoaEntries,
  isAxisAlignedMatrix,
  makeRect,
  normalizeMatrix,
  refreshTableScreenRects,
  setTableOrigin,
  syncGeometryTableFromSoA,
} from '../../src/layout-l2/geometry-sync.mjs';

function hostileToPrimitive() {
  return {
    [Symbol.toPrimitive]() { throw new Error('hostile-toPrimitive'); },
    valueOf() { throw new Error('hostile-valueOf'); },
    toString() { throw new Error('hostile-toString'); },
  };
}

function throwingGetter(prop, label) {
  const obj = {};
  Object.defineProperty(obj, prop, {
    enumerable: true,
    get() { throw new Error(`throwing-${label}`); },
  });
  return obj;
}

function proxyWithThrowingTrap(label) {
  return new Proxy({}, {
    get(_target, prop) {
      throw new Error(`revoked ${label} for ${String(prop)}`);
    },
  });
}

test('invariant-1: makeRect never leaks hostile coercion errors and keeps documented Number coercion', () => {
  assert.deepEqual([makeRect(10n, 0, 5, 5).x, makeRect(10n, 0, 5, 5).y], [10, 0], 'BigInt coordinates coerce like Number(v)');
  assert.deepEqual([makeRect('12', 0, 5, 5).x], [12], 'numeric strings coerce like Number(v)');
  for (const bad of [hostileToPrimitive(), Symbol('x'), {}, []]) {
    const r = makeRect(bad, 0, 5, 5);
    assert.equal(r.x, 0, `makeRect(${String(bad && bad.constructor && bad.constructor.name)}) collapses to 0`);
    assert.equal(r.y, 0);
  }
  const inf = makeRect(Infinity, -Infinity, NaN, 7);
  assert.deepEqual([inf.x, inf.y, inf.w, inf.h], [0, 0, 0, 7], 'NaN/Infinity collapse to 0 like Number(v) || 0, never leak non-finite');
  const negZero = makeRect(-0, -0, -0, 1);
  assert.ok(!Object.is(negZero.x, -0) && negZero.x === 0, '-0 normalizes to +0');
  const r = makeRect(1, 2, 3, 4);
  assert.deepEqual([r.left, r.top, r.width, r.height, r.right, r.bottom], [1, 2, 3, 4, 4, 6]);
  assert.deepEqual(Object.keys(r), ['x', 'y', 'w', 'h'], 'accessors stay non-enumerable');
});

test('invariant-1: normalizeMatrix tolerates hostile elements, BigInt, proxies, and odd lengths', () => {
  assert.deepEqual(normalizeMatrix([1n, 0n, 0n, 1n, 5n, 6n]), [1, 0, 0, 1, 5, 6]);
  assert.deepEqual(normalizeMatrix([hostileToPrimitive(), 0, 0, 1, 0, 0]), [0, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix({ a: hostileToPrimitive(), b: 0, c: 0, d: 1, e: 0, f: 0 }), [0, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix({ a: 1n, b: 0, c: 0, d: 1, e: 0, f: 0 }), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix({ a: Infinity, b: NaN, c: 0, d: 1, e: 0, f: 0 }), [0, 0, 0, 1, 0, 0], 'non-finite matrix entries collapse to 0');
  assert.equal(normalizeMatrix(proxyWithThrowingTrap('matrix')), null, 'throwing proxy must not crash normalizeMatrix');
  assert.deepEqual(normalizeMatrix([]), null, 'empty array is the no-transform/empty-input outcome');
  assert.deepEqual(normalizeMatrix([5, 6]), [1, 0, 0, 1, 0, 0], 'short non-empty arrays keep the identity fallback');
  assert.deepEqual(normalizeMatrix(null), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix('none'), null);
  assert.deepEqual(normalizeMatrix('matrix(1, 0, 0, 1, 3, 4)'), [1, 0, 0, 1, 3, 4]);
  const nonAxis = normalizeMatrix('rotate(45deg)');
  assert.equal(nonAxis.nonAxisAligned, true);
  // -0 normalizes so axis checks and deep equality stay stable.
  assert.ok(normalizeMatrix([-0, 0, 0, 1, -0, 0]).every((v) => !Object.is(v, -0)));
});

test('invariant-1: isAxisAlignedMatrix never throws on hostile input', () => {
  assert.doesNotThrow(() => isAxisAlignedMatrix(proxyWithThrowingTrap('matrix')));
  assert.equal(isAxisAlignedMatrix(proxyWithThrowingTrap('matrix')), true, 'hostile input falls back to identity (axis-aligned)');
  assert.equal(isAxisAlignedMatrix([hostileToPrimitive(), 0, 0, 1, 0, 0]), true);
  assert.equal(isAxisAlignedMatrix([1, 0, 0, 1, 5, 5]), true);
  assert.equal(isAxisAlignedMatrix([0.7071, 0.7071, -0.7071, 0.7071, 0, 0]), false);
  assert.equal(isAxisAlignedMatrix('rotate(30deg)'), false, 'nonAxisAligned marker reads as non-axis-aligned');
});

test('invariant-1: extractSoaEntries tolerates hostile sources/options and sanitizes non-finite rects', () => {
  const empty = { entries: [], removedIds: [], fullSnapshot: false, status: 0, frameStamp: 0 };
  assert.deepEqual(extractSoaEntries(null), empty);
  assert.deepEqual(extractSoaEntries(null, null), empty);
  assert.deepEqual(extractSoaEntries(42), empty);
  assert.deepEqual(extractSoaEntries('rects'), empty);
  assert.deepEqual(extractSoaEntries(Symbol('s')), empty);
  assert.doesNotThrow(() => extractSoaEntries(proxyWithThrowingTrap('soa')));
  assert.deepEqual(extractSoaEntries(proxyWithThrowingTrap('soa')).entries, []);
  assert.deepEqual(extractSoaEntries(throwingGetter('boxRect', 'boxRect')).entries, []);
  assert.deepEqual(extractSoaEntries(throwingGetter('boxes', 'boxes')).entries, []);
  // A revoked proxy with null options must still yield an empty result.
  assert.deepEqual(extractSoaEntries(proxyWithThrowingTrap('soa'), null).entries, []);

  const nanRect = extractSoaEntries({ rects: new Float32Array([NaN, Infinity, -Infinity, 4]) });
  assert.deepEqual(nanRect.entries[0].rect, [0, 0, 0, 4], 'non-finite rect components sanitize to 0 instead of leaking');

  const soa = extractSoaEntries({
    boxIds: [1, 2],
    boxRect: new Float32Array([NaN, 0, 10, 10, 5, 5, Infinity, 10]),
    boxDirtyStamp: [1, 1],
    frameStamp: 1,
    fullSnapshot: true,
  });
  assert.deepEqual(soa.entries.map((e) => e.rect), [[0, 0, 10, 10], [5, 5, 0, 10]]);
});

test('invariant-1: extractSoaEntries handles malformed boxes entries without crashing the sync', () => {
  const nullBoxes = extractSoaEntries({ boxes: [null, { id: 9, rect: [1, 2, 3, 4] }] });
  assert.equal(nullBoxes.entries.length, 2);
  assert.deepEqual(nullBoxes.entries[0].rect, [0, 0, 0, 0], 'null box entry extracts as all-zero rect at positional id');
  assert.deepEqual(nullBoxes.entries[1], { id: 9, rect: [1, 2, 3, 4] });

  const nullRect = extractSoaEntries({ boxes: [{ id: 3, rect: null }] });
  assert.deepEqual(nullRect.entries[0], { id: 3, rect: [0, 0, 0, 0] });

  const bigIntId = extractSoaEntries({ boxes: [{ id: 2n, rect: [1, 2, 3, 4] }] });
  assert.deepEqual(bigIntId.entries[0].rect, [1, 2, 3, 4], 'BigInt ids pass through, rect components sanitize');
});

test('invariant-1: extractSoaEntries does not mutate its source', () => {
  const source = {
    boxIds: new Uint32Array([11, 0]),
    boxRect: new Float32Array([1, 2, 3, 4, 0, 0, 0, 0]),
    boxDirtyStamp: new Uint32Array([1, 0]),
    frameStamp: 1,
    fullSnapshot: true,
    removedIds: new Uint32Array([99]),
    removedCount: 1,
  };
  const beforeIds = Array.from(source.boxIds);
  const beforeRect = Array.from(source.boxRect);
  extractSoaEntries(source);
  assert.deepEqual(Array.from(source.boxIds), beforeIds);
  assert.deepEqual(Array.from(source.boxRect), beforeRect);
});

test('invariant-1: createGeometryTable tolerates null/non-object options and plain-array initial rects', () => {
  assert.equal(createGeometryTable().localRects.length, 4);
  assert.equal(createGeometryTable(null).localRects.length, 4);
  assert.equal(createGeometryTable(42).localRects.length, 4);
  assert.equal(createGeometryTable('opts').localRects.length, 4);
  assert.deepEqual(createGeometryTable({ nodeIds: 42 }).nodeIds, [], 'non-iterable nodeIds yields empty list, never throws');
  assert.deepEqual(createGeometryTable({ nodeIds: { [Symbol.iterator]() { throw new Error('it'); } } }).nodeIds, []);

  const plain = createGeometryTable({ nodeIds: [1, 2], relativeRects: [1, 2, 3, 4, 5, 6, 7, 8] });
  assert.deepEqual(Array.from(plain.relativeRects), [1, 2, 3, 4, 5, 6, 7, 8], 'plain number arrays are accepted as initial rects');
  assert.deepEqual(Array.from(plain.screenRects), [1, 2, 3, 4, 5, 6, 7, 8]);

  const typed = createGeometryTable({ nodeIds: [1], relativeRects: new Float32Array([9, 8, 7, 6]) });
  assert.deepEqual(Array.from(typed.localRects), [9, 8, 7, 6]);

  const inf = createGeometryTable({ nodeIds: [1], originX: Infinity, originY: NaN, relativeRects: new Float32Array([Infinity, 0, 1, 1]) });
  assert.equal(inf.originX, 0);
  assert.equal(inf.originY, 0);
  assert.equal(inf.localRects[0], 0, 'initial non-finite components sanitize to 0');
});

test('invariant-1: refreshTableScreenRects/setTableOrigin are no-ops on missing/malformed tables', () => {
  assert.doesNotThrow(() => refreshTableScreenRects(null));
  assert.doesNotThrow(() => refreshTableScreenRects(undefined));
  assert.doesNotThrow(() => refreshTableScreenRects({}));
  assert.doesNotThrow(() => refreshTableScreenRects(42));
  assert.doesNotThrow(() => setTableOrigin(null, 1, 2));
  assert.equal(refreshTableScreenRects(null), null);
  assert.equal(setTableOrigin(null, 1, 2), null);

  // Mismatched backing-store lengths: refresh must stay in bounds and never
  // extend a shorter store by writing past its length.
  const table = createGeometryTable({ nodeIds: [1, 2] });
  table.relativeRects = new Float32Array(4);
  table.localRects = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
  table.screenRects = new Float32Array([9, 9, 9, 9, 0, 0, 0, 0]);
  refreshTableScreenRects(table);
  assert.equal(table.relativeRects.length, 4, 'shorter relative store is not extended');
  assert.deepEqual(Array.from(table.relativeRects), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(table.screenRects), [1, 2, 3, 4, 0, 0, 0, 0], 'second slot untouched when any store is short');
});

test('invariant-1: syncGeometryTableFromSoA is a safe no-op on missing table and tolerates null options', () => {
  assert.doesNotThrow(() => syncGeometryTableFromSoA(null, {}));
  assert.equal(syncGeometryTableFromSoA(null, {}), null);
  assert.doesNotThrow(() => syncGeometryTableFromSoA(undefined, null, null));

  const table = createGeometryTable({ nodeIds: [1] });
  assert.doesNotThrow(() => syncGeometryTableFromSoA(table, null, null));
  assert.equal(table.frameStamp, 1, 'null source still advances the frame stamp like an empty delta');

  const plain = createGeometryTable({ nodeIds: [1, 2] });
  syncGeometryTableFromSoA(plain, {
    boxIds: [1, 2],
    boxRect: [0, 0, 100, 50, 10, 10, 20, 20],
    fullSnapshot: true,
  }, null);
  assert.deepEqual(Array.from(plain.relativeRects.slice(0, 8)), [0, 0, 100, 50, 10, 10, 20, 20]);
});

test('invariant-1: syncGeometryTableFromSoA ignores out-of-range/negative ids and hostile transform containers', () => {
  const table = createGeometryTable({ nodeIds: [1, 2] });
  // Unknown kernel id without byLocalIndex: skipped, never written OOB.
  syncGeometryTableFromSoA(table, { boxIds: [999], boxRect: [0, 0, 10, 10], fullSnapshot: true });
  assert.deepEqual(Array.from(table.relativeRects), [0, 0, 0, 0, 0, 0, 0, 0]);

  // Negative id with byLocalIndex: still skipped.
  syncGeometryTableFromSoA(table, { boxIds: [-1], boxRect: [0, 0, 10, 10], fullSnapshot: true }, { byLocalIndex: true });
  assert.deepEqual(Array.from(table.relativeRects), [0, 0, 0, 0, 0, 0, 0, 0]);

  // Throwing transforms container: sync completes rects without transforms.
  const hostileMap = new Map();
  hostileMap.get = () => { throw new Error('map-get'); };
  assert.doesNotThrow(() => syncGeometryTableFromSoA(table, {
    boxIds: [1, 2], boxRect: [0, 0, 10, 10, 5, 5, 10, 10], fullSnapshot: true,
  }, { transforms: hostileMap }));
  assert.deepEqual(Array.from(table.relativeRects.slice(0, 8)), [0, 0, 10, 10, 5, 5, 10, 10]);

  assert.doesNotThrow(() => syncGeometryTableFromSoA(table, {
    boxIds: [1], boxRect: [0, 0, 10, 10], fullSnapshot: true,
  }, { transforms: proxyWithThrowingTrap('transforms') }));
});

test('invariant-1: lookupTransform never resolves prototype-chain keys (__proto__/constructor)', () => {
  const table = createGeometryTable({ nodeIds: ['__proto__', 'constructor'] });
  const beforeProtoKeys = Object.keys(Object.prototype);
  syncGeometryTableFromSoA(table, {
    boxIds: ['__proto__', 'constructor'],
    boxRect: [0, 0, 10, 10, 5, 5, 10, 10],
    fullSnapshot: true,
  }, { transforms: {} });
  assert.deepEqual(Array.from(table.relativeRects), [0, 0, 10, 10, 5, 5, 10, 10], 'plain-object transforms do not leak Object.prototype as a transform');
  assert.deepEqual(Object.keys(Object.prototype), beforeProtoKeys);
  assert.equal({}.polluted, undefined);

  // Own-property transform under a hostile key still applies.
  const withOwn = createGeometryTable({ nodeIds: ['x'] });
  const transforms = {};
  Object.defineProperty(transforms, '__proto__', { enumerable: true, value: [1, 0, 0, 1, 7, 0] });
  syncGeometryTableFromSoA(withOwn, { boxIds: ['x'], boxRect: [0, 0, 10, 10], fullSnapshot: true }, { transforms });
  // 'x' is the root (index 0); a +7 translation on tx rebases to (0,0) relative.
  assert.equal(withOwn.relativeRects[2], 10);
  assert.equal({}.polluted, undefined);
});

test('invariant-1: valid sync behavior is preserved (full, delta, transforms, origin/scroll)', () => {
  const table = createGeometryTable({ nodeIds: [1, 2], originX: 10, originY: 20 });
  syncGeometryTableFromSoA(table, {
    boxIds: [1, 2],
    boxRect: [0, 0, 100, 50, 10, 10, 20, 20],
    fullSnapshot: true,
  }, { transforms: { 0: [1, 0, 0, 1, 15, -5], 1: [0.70710678, 0.70710678, -0.70710678, 0.70710678, 0, 0] } });
  assert.equal(table.transformMode, TRANSFORM_NON_AXIS_ALIGNED);
  assert.deepEqual(table.nonAxisAlignedNodes, [1]);
  assert.equal(table.relativeRects[0], 15);

  syncGeometryTableFromSoA(table, {
    boxIds: [1, 2],
    boxRect: [0, 0, 100, 50, 10, 10, 20, 20],
    fullSnapshot: true,
  }, { transforms: { 0: 'translate(8px, 6px)' } });
  assert.equal(table.transformMode, TRANSFORM_AXIS_ALIGNED);
  assert.equal(table.relativeRects[0], 8);

  const plain = createGeometryTable({ nodeIds: [101, 102, 103], originX: 50, originY: 100 });
  syncGeometryTableFromSoA(plain, {
    boxIds: [101, 102, 103, 0],
    boxRect: [10, 20, 200, 100, 10, 20, 60, 40, 80, 20, 50, 40, 0, 0, 0, 0],
    boxDirtyStamp: [1, 1, 1, 0],
    frameStamp: 1,
    fullSnapshot: true,
    flags: 1,
    status: 0,
  }, { kind: 'full' });
  assert.deepEqual(Array.from(plain.relativeRects.slice(0, 12)), [0, 0, 200, 100, 0, 0, 60, 40, 70, 0, 50, 40]);
});

test('invariant-1: buildGeometryStore tolerates null/non-object options', () => {
  assert.doesNotThrow(() => buildGeometryStore(null));
  assert.doesNotThrow(() => buildGeometryStore());
  assert.doesNotThrow(() => buildGeometryStore(42));
  const store = buildGeometryStore(null);
  store.set('k', { relativeRects: new Float32Array([0, 0, 40, 20]) });
  assert.deepEqual(store.getRelativeRect('k', 0), { x: 0, y: 0, w: 40, h: 20 });
});

test('invariant-1: store rect readers return null for out-of-range indexes instead of a fabricated zero rect', () => {
  const store = buildGeometryStore();
  store.register('c', { nodeIds: [1], originX: 10, originY: 20 });
  assert.equal(store.getRelativeRect('c', 5), null);
  assert.equal(store.getAbsoluteRect('c', 5), null, 'bound out-of-range absolute must be null, matching getRelativeRect');
  assert.equal(store.getBoundingClientRect('c', 5), null);
  assert.equal(store.clientRect('c', 5), null);

  store.set('k', { relativeRects: new Float32Array([1, 2, 3, 4]), absoluteRects: new Float32Array([9, 9, 9, 9]) });
  assert.equal(store.getRelativeRect('k', 3), null);
  assert.equal(store.getAbsoluteRect('k', 3), null);

  assert.equal(store.getRelativeRect('missing', 0), null);
  assert.equal(store.getAbsoluteRect('missing', 0), null);
  assert.deepEqual(store.getClientRects('missing'), []);
});

test('invariant-1: store localIndex validation is consistent across all rect readers', () => {
  const store = buildGeometryStore();
  store.set('k', { relativeRects: new Float32Array([0, 0, 40, 20]), absoluteRects: new Float32Array([10, 10, 40, 20]) });
  for (const bad of [-1, 1.5, NaN, Infinity, 1n]) {
    assert.throws(() => store.getRelativeRect('k', bad), RangeError, `getRelativeRect(${String(bad)})`);
    assert.throws(() => store.getAbsoluteRect('k', bad), RangeError, `getAbsoluteRect(${String(bad)})`);
    assert.throws(() => store.clientRect('k', bad), RangeError, `clientRect(${String(bad)}) must not collapse to slot 0`);
    assert.throws(() => store.getBoundingClientRect('k', bad), RangeError, `getBoundingClientRect(${String(bad)})`);
  }
  // Omitted / null / 0 keep the historical slot-0 behaviour callers rely on.
  assert.deepEqual(store.clientRect('k'), { x: 10, y: 10, w: 40, h: 20 });
  assert.deepEqual(store.clientRect('k', null), { x: 10, y: 10, w: 40, h: 20 });
  assert.deepEqual(store.getBoundingClientRect('k', undefined), { x: 10, y: 10, w: 40, h: 20 });
});

test('invariant-1: store rect readers tolerate hostile keys without throwing', () => {
  const store = buildGeometryStore();
  store.set('k', { relativeRects: new Float32Array([1, 2, 3, 4]) });
  const hostileStore = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'store') throw new Error('trap-store');
      return undefined;
    },
  });
  assert.doesNotThrow(() => store.getRelativeRect(hostileStore));
  assert.equal(store.getRelativeRect(hostileStore), null);
  assert.doesNotThrow(() => store.getClientRects(hostileStore));
  assert.deepEqual(store.getClientRects(hostileStore), []);
  assert.doesNotThrow(() => store.getAbsoluteRect(hostileStore));
  for (const key of [undefined, null, NaN, 10n, {}, [], Symbol('k')]) {
    assert.doesNotThrow(() => store.getRelativeRect(key), `getRelativeRect(${String(key)})`);
    assert.doesNotThrow(() => store.getClientRects(key), `getClientRects(${String(key)})`);
  }
});

test('invariant-1: store register tolerates null/non-object bindings and malformed tables', () => {
  const store = buildGeometryStore();
  const nullBound = store.register('a', null);
  assert.ok(nullBound && nullBound.table, 'null binding registers with a fresh empty table');
  assert.deepEqual(nullBound.nodeIds, []);

  const badBound = store.register('b', 42);
  assert.ok(badBound && badBound.table);

  const badTable = store.register('c', { table: {}, nodeIds: [7, 8] });
  assert.notEqual(badTable.table, undefined);
  assert.equal(badTable.table.localRects.length, 8, 'malformed table is replaced by a fresh table sized to nodeIds');
  assert.deepEqual(badTable.nodeIds, [7, 8]);

  // Valid table passthrough is preserved (bridges share tables by reference).
  const shared = createGeometryTable({ nodeIds: [1] });
  const wrapped = store.register('d', { nodeIds: [1], table: shared, transforms: { 0: 'none' } });
  assert.equal(wrapped.table, shared);
  assert.equal(store.getBinding('d').table, shared);
  assert.equal(store.getBinding('missing'), null);
});

test('invariant-1: store setOriginResolver ignores non-functions and survives throwing resolvers', () => {
  const store = buildGeometryStore();
  store.register('c', { nodeIds: [1] });
  assert.doesNotThrow(() => store.setOriginResolver(42));
  assert.doesNotThrow(() => store.setOriginResolver(null));
  assert.doesNotThrow(() => store.syncFromSoA('c', { boxIds: [1], boxRect: [0, 0, 10, 10], fullSnapshot: true }));

  store.setOriginResolver(() => { throw new Error('origin-boom'); });
  let table;
  assert.doesNotThrow(() => { table = store.syncFromSoA('c', { boxIds: [1], boxRect: [0, 0, 10, 10], fullSnapshot: true }); });
  assert.equal(table.localRects[2], 10, 'throwing origin resolver falls back to bound origin, sync still applies rects');

  store.setOriginResolver(() => ({ x: 100, y: 200 }));
  const moved = store.syncFromSoA('c', { boxIds: [1], boxRect: [0, 0, 10, 10], fullSnapshot: true });
  assert.equal(moved.originX, 100);
  assert.equal(moved.originY, 200);
});

test('invariant-1: store onCommit/subscribe/has/delete tolerate hostile events and listeners', () => {
  const store = buildGeometryStore();
  store.register('c', { nodeIds: [1] });
  const ev = throwingGetter('instanceId', 'instanceId');
  assert.doesNotThrow(() => store.onCommit(ev, {}), 'throwing event getter must not crash onCommit');

  let hits = 0;
  store.subscribe(() => { throw new Error('listener-boom'); });
  store.subscribe(() => { hits += 1; });
  assert.doesNotThrow(() => store.onCommit(null, null));
  assert.equal(hits, 1, 'throwing listener does not block later listeners');

  assert.doesNotThrow(() => store.subscribe(42));
  const unsub = store.subscribe(() => { hits += 1; });
  unsub();
  store.onCommit(null, null);
  assert.equal(hits, 2, 'non-function subscribe is ignored; unsubscribed listener no longer fires');

  assert.equal(store.has('__proto__'), false);
  store.set('__proto__', { relativeRects: new Float32Array([1, 2, 3, 4]) });
  assert.equal(store.has('__proto__'), true);
  assert.deepEqual(store.getRelativeRect('__proto__', 0), { x: 1, y: 2, w: 3, h: 4 });
  assert.equal(store.delete('__proto__'), true);
  assert.equal(store.get('__proto__'), undefined);
});

test('invariant-1: store updateOrigin/getClientRects/transformMode stay consistent on hostile input', () => {
  const store = buildGeometryStore();
  store.register('c', { nodeIds: [1, 2], originX: 1, originY: 2 });
  assert.doesNotThrow(() => store.updateOrigin('c', NaN, Infinity, 'x', hostileToPrimitive()));
  assert.equal(store.getBinding('c').table.originX, 1, 'non-finite origin components are ignored, not written');
  assert.equal(store.updateOrigin('missing', 1, 2), false);
  assert.equal(store.updateOrigin('c', 5, 6), true);
  assert.equal(store.getBinding('c').table.originX, 5);

  assert.doesNotThrow(() => store.getClientRects(null));
  assert.deepEqual(store.getClientRects(null), []);
  assert.equal(store.transformMode('missing'), TRANSFORM_NONE);
  assert.deepEqual(store.nonAxisAlignedNodes('missing'), []);
});

test('invariant-1: setTableOrigin ignores non-finite components (existing contract preserved)', () => {
  const table = createGeometryTable({ nodeIds: [1], originX: 3, originY: 4 });
  setTableOrigin(table, NaN, Infinity, -Infinity, undefined);
  assert.equal(table.originX, 3);
  assert.equal(table.originY, 4);
  setTableOrigin(table, 30, 40);
  assert.equal(table.originX, 30);
  assert.equal(table.originY, 40);
});
