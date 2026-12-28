import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CULL_MARGIN,
  DEFAULT_CULL_MARGIN,
  cullByViewport,
  cullItemsByViewport,
  filterVisibleItems,
  isRectVisible,
  normalizeRect,
  normalizeViewport,
  validateCullMargin,
} from '../../src/render-plan/visibility.mjs';

// Public-contract hardening invariants for visibility.mjs: hostile inputs
// (throwing getters/proxies, throwing coercion hooks, revoked proxies,
// overflow-to-Infinity bounds, -0 spellings, non-object opts) must fail
// closed with the documented TypeError/RangeError classes or stay visible
// per the conservative-culling contract, never leak raw getter/coercion
// errors or non-finite bounds. Documented valid behavior is unchanged.

const VP = { x: 0, y: 0, width: 100, height: 100 };

function hostile() {
  return {
    [Symbol.toPrimitive]() { throw new Error('bang-prim'); },
    valueOf() { throw new Error('bang-value'); },
    toString() { throw new Error('bang-string'); },
  };
}

function withGetter(obj, key) {
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() { throw new Error(`bang-${key}`); },
  });
  return obj;
}

function assertClosed(fn, label) {
  assert.throws(
    fn,
    (err) => err instanceof TypeError || err instanceof RangeError,
    label,
  );
}

function assertRangeError(fn, label) {
  assert.throws(fn, (err) => err instanceof RangeError, label);
}

function assertFiniteRect(rect, label) {
  for (const key of ['x0', 'y0', 'x1', 'y1', 'width', 'height']) {
    assert.equal(Number.isFinite(rect[key]), true, `${label}: ${key} must be finite`);
  }
  assert.equal(Object.isFrozen(rect), true, `${label}: normalized rect is frozen`);
}

test('invariant: validateCullMargin never invokes hostile coercion and normalizes -0', () => {
  assertRangeError(() => validateCullMargin(hostile()), 'hostile margin');
  assertRangeError(() => validateCullMargin(Symbol('m')), 'symbol margin');
  assertRangeError(() => validateCullMargin(5n), 'bigint margin');
  assertRangeError(() => validateCullMargin('5'), 'string margin');
  assertRangeError(() => validateCullMargin(true), 'boolean margin');
  assertRangeError(() => validateCullMargin({ valueOf: () => 5 }), 'valueOf margin must not coerce');
  assertRangeError(() => validateCullMargin(Infinity), 'infinite margin');
  assertRangeError(() => validateCullMargin(Number.NaN), 'NaN margin');
  assertRangeError(() => validateCullMargin(-1), 'negative margin');

  const zero = validateCullMargin(-0);
  assert.equal(zero, 0);
  assert.equal(Object.is(zero, -0), false, '-0 margin canonicalizes to +0');
  assert.equal(validateCullMargin(undefined), DEFAULT_CULL_MARGIN);
  assert.equal(validateCullMargin(null), DEFAULT_CULL_MARGIN);
  assert.equal(validateCullMargin(0), 0);
  assert.equal(CULL_MARGIN, 96);
  assert.equal(DEFAULT_CULL_MARGIN, 96);
});

test('invariant: rect/viewport normalization fails closed on hostile access and overflow', () => {
  assertRangeError(() => normalizeRect({ x: '0', y: 0, width: 10, height: 10 }), 'string x');
  assertRangeError(() => normalizeRect({ x: 0, y: 0, width: true, height: 10 }), 'boolean width');
  assertRangeError(() => normalizeRect({ x: 0n, y: 0, width: 10, height: 10 }), 'bigint x');
  assertRangeError(() => normalizeRect({ x: { valueOf: () => 5 }, y: 0, width: 10, height: 10 }), 'valueOf x');
  assertRangeError(() => normalizeRect(['0', 0, 10, 10]), 'string array element');
  assertRangeError(() => normalizeRect([0, , 10, 10]), 'sparse array element');

  // Overflow: x + w past the finite range must throw instead of producing
  // Infinity bounds/widths, in every accepted shape.
  assertRangeError(() => normalizeRect({ x: 1e308, y: 0, width: 1e308, height: 10 }), 'plain overflow');
  assertRangeError(() => normalizeRect([1e308, 0, 1e308, 10]), 'array overflow');
  assertRangeError(() => normalizeRect(new Float64Array([1e308, 0, 1e308, 10])), 'typed overflow');
  assertRangeError(() => normalizeViewport({ x: 1e308, y: 0, width: 1e308, height: 10 }), 'viewport plain overflow');
  assertRangeError(() => normalizeViewport([1e308, 0, 1e308, 10]), 'viewport array overflow');

  // Throwing getters and revoked proxies fail closed as TypeError/RangeError.
  const getterRect = withGetter({ y: 0, width: 10, height: 10 }, 'x');
  assertClosed(() => normalizeRect(getterRect), 'rect x getter');
  const getterVp = withGetter({ y: 0, width: 10, height: 10 }, 'x');
  assertClosed(() => normalizeViewport(getterVp), 'viewport x getter');
  const revoked = Proxy.revocable({ x: 0, y: 0, width: 10, height: 10 }, {});
  revoked.revoke();
  assertClosed(() => normalizeRect(revoked.proxy), 'revoked rect proxy');
  assertClosed(() => normalizeViewport(revoked.proxy), 'revoked viewport proxy');
  const revokedOpts = Proxy.revocable({}, {});
  revokedOpts.revoke();
  assertClosed(() => cullItemsByViewport([], VP, revokedOpts.proxy), 'revoked opts proxy');
});

test('invariant: hostile labels never leak coercion errors; -0 bounds canonicalize', () => {
  const hostileLabel = { toString() { throw new Error('bang-label'); } };
  assertClosed(() => normalizeRect('bad', hostileLabel), 'hostile label on bad rect');
  assertClosed(() => normalizeViewport(null, hostileLabel), 'hostile label on bad viewport');
  // A valid rect never needs the label, so the hostile label is inert here.
  assertFiniteRect(normalizeRect([0, 0, 10, 10], hostileLabel), 'valid rect, hostile label');
  assert.throws(() => normalizeRect('bad', ''), TypeError);
  assert.throws(() => normalizeRect('bad', 5), TypeError);

  const rect = normalizeRect({ x: -0, y: -0, width: 10, height: 10 });
  assert.deepEqual(rect, { x0: 0, y0: 0, x1: 10, y1: 10, width: 10, height: 10 });
  for (const key of ['x0', 'y0', 'x1', 'y1', 'width', 'height']) {
    assert.equal(Object.is(rect[key], -0), false, `${key} must not be -0`);
  }
  const vp = normalizeViewport({ x: -0, y: -0, width: 10, height: 10 });
  assert.equal(Object.is(vp.x0, -0), false);
  assert.equal(Object.is(vp.y0, -0), false);
  assertFiniteRect(rect, 'canonical rect');
});

test('invariant: cullItemsByViewport opts validation is fail-closed but null-tolerant', () => {
  const far = { id: 'far', slotId: 9, rect: [500, 0, 10, 10] };

  // Documented tolerance: omitted / undefined / null opts use defaults.
  assert.equal(cullItemsByViewport([far], VP).cullMargin, 96);
  assert.equal(cullItemsByViewport([far], VP, undefined).cullMargin, 96);
  const nullOpts = cullItemsByViewport([far], VP, null);
  assert.equal(nullOpts.cullMargin, 96);
  assert.deepEqual(nullOpts.culled.map((e) => e.reason), ['outside-viewport']);

  // Non-object opts are a contract violation, not silently ignored.
  assert.throws(() => cullItemsByViewport([], VP, 'x'), TypeError);
  assert.throws(() => cullItemsByViewport([], VP, 5), TypeError);
  assert.throws(() => cullItemsByViewport([], VP, true), TypeError);
  assert.throws(() => cullItemsByViewport([], VP, () => {}), TypeError);

  // Hostile opts access fails closed as TypeError/RangeError.
  assertClosed(
    () => cullItemsByViewport([], VP, new Proxy({}, { get() { throw new Error('bang-get'); } })),
    'hostile opts proxy',
  );
  const marginGetter = withGetter({}, 'cullMargin');
  assertClosed(() => cullItemsByViewport([], VP, marginGetter), 'cullMargin getter');
  const aliasGetter = withGetter({}, 'margin');
  assertClosed(() => cullItemsByViewport([], VP, aliasGetter), 'margin getter');
  const clipGetter = withGetter({ cullMargin: 0 }, 'clipAware');
  assertClosed(() => cullItemsByViewport([], VP, clipGetter), 'clipAware getter');

  // Alias resolution: cullMargin wins when set; a null cullMargin falls
  // through to the margin alias; an unread margin alias is never touched.
  assert.equal(cullItemsByViewport([], VP, { cullMargin: 5, margin: 0 }).cullMargin, 5);
  assert.equal(cullItemsByViewport([], VP, { cullMargin: undefined, margin: 0 }).cullMargin, 0);
  assert.equal(cullItemsByViewport([], VP, { cullMargin: null, margin: 0 }).cullMargin, 0);
  assert.equal(cullItemsByViewport([], VP, { cullMargin: null }).cullMargin, 96);
  assert.equal(cullItemsByViewport([], VP, { margin: null }).cullMargin, 96);
  const unreadAlias = { cullMargin: 0 };
  withGetter(unreadAlias, 'margin');
  assert.equal(cullItemsByViewport([], VP, unreadAlias).cullMargin, 0);
  assertRangeError(() => cullItemsByViewport([], VP, { cullMargin: -1, margin: 0 }), 'invalid cullMargin wins');
  assertRangeError(() => cullItemsByViewport([], VP, { margin: '5' }), 'invalid margin alias');
  assert.equal(cullItemsByViewport([], VP, { clipAware: 1 }).clipAware, false);
});

test('invariant: hostile item access fails closed; unprovable rects stay visible', () => {
  // visible/id/slotId getters fail closed as TypeError on the cull path.
  const visThrew = withGetter({ id: 'v', slotId: 1, rect: [0, 0, 10, 10] }, 'visible');
  assertClosed(() => cullItemsByViewport([visThrew], VP, { cullMargin: 0 }), 'visible getter');
  const idThrew = withGetter({ slotId: 1, rect: [500, 0, 10, 10] }, 'id');
  assertClosed(() => cullItemsByViewport([idThrew], VP, { cullMargin: 0 }), 'id getter');
  const slotThrew = withGetter({ id: 's', rect: [500, 0, 10, 10] }, 'slotId');
  assertClosed(() => cullItemsByViewport([slotThrew], VP, { cullMargin: 0 }), 'slotId getter');

  // rect/geometry getters make the bounds unprovable: conservative contract
  // keeps the item visible and counted unbounded, even with valid geometry.
  const rectThrew = withGetter({ id: 'r', slotId: 2, geometry: [500, 0, 10, 10] }, 'rect');
  const rectResult = cullItemsByViewport([rectThrew], VP, { cullMargin: 0 });
  assert.deepEqual(rectResult.visible, [rectThrew]);
  assert.equal(rectResult.unboundedCount, 1);
  const geoThrew = withGetter({ id: 'g', slotId: 3 }, 'geometry');
  const geoResult = cullItemsByViewport([geoThrew], VP, { cullMargin: 0 });
  assert.deepEqual(geoResult.visible, [geoThrew]);
  assert.equal(geoResult.unboundedCount, 1);

  // Overflow bounds are likewise unprovable: stay visible, never culled on
  // Infinity arithmetic.
  const overflowRect = { id: 'ov', slotId: 4, rect: [1e308, 0, 1e308, 10] };
  const overflowResult = cullItemsByViewport([overflowRect], VP, { cullMargin: 0 });
  assert.deepEqual(overflowResult.visible, [overflowRect]);
  assert.equal(overflowResult.unboundedCount, 1);
  const overflowGeo = { id: 'og', slotId: 5, geometry: [1e308, 0, 1e308, 10] };
  const overflowGeoResult = cullItemsByViewport([overflowGeo], VP, { cullMargin: 0 });
  assert.deepEqual(overflowGeoResult.visible, [overflowGeo]);
  assert.equal(overflowGeoResult.unboundedCount, 1);
});

test('invariant: items sequence access fails closed; -0 slot ids canonicalize', () => {
  const lengthThrew = new Proxy([], {
    get(t, p) { if (p === 'length') throw new Error('bang-length'); return Reflect.get(t, p); },
  });
  assertClosed(() => cullItemsByViewport(lengthThrew, VP), 'items.length getter');

  const elemThrew = new Proxy([{ id: 'a', slotId: 1, rect: [0, 0, 10, 10] }], {
    get(t, p) { if (p === '0') throw new Error('bang-elem'); return Reflect.get(t, p); },
  });
  assertClosed(() => cullItemsByViewport(elemThrew, VP, { cullMargin: 0 }), 'items[0] getter');

  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assertClosed(() => cullItemsByViewport(revoked.proxy, VP), 'revoked items proxy');

  // Sparse holes and non-object entries keep the labeled TypeError.
  assert.throws(
    () => cullItemsByViewport([{ id: 'a', slotId: 1, rect: [0, 0, 10, 10] }, , { id: 'b', slotId: 2, rect: [0, 0, 10, 10] }], VP),
    (err) => err instanceof TypeError && /items\[1\]/.test(err.message),
  );
  assert.throws(() => cullItemsByViewport([() => {}], VP), TypeError);
  assert.throws(() => cullItemsByViewport('no', VP), TypeError);
  assert.throws(() => cullItemsByViewport(null, VP), TypeError);

  // -0 slot ids canonicalize to +0 in culled entries and culledSlotIds,
  // while slotId 0 stays listed (only null/undefined are dropped).
  const negZero = cullItemsByViewport(
    [{ id: 'z', slotId: -0, rect: [500, 0, 10, 10] }],
    VP,
    { cullMargin: 0 },
  );
  assert.equal(Object.is(negZero.culled[0].slotId, -0), false);
  assert.equal(Object.is(negZero.culledSlotIds[0], -0), false);
  assert.deepEqual(negZero.culledSlotIds, [0]);
  const zeroSlot = cullItemsByViewport(
    [{ id: 'z0', slotId: 0, rect: [500, 0, 10, 10] }],
    VP,
    { cullMargin: 0 },
  );
  assert.deepEqual(zeroSlot.culledSlotIds, [0]);
});

test('invariant: documented valid behavior is unchanged', () => {
  // Inclusive-edge intersection with default 96px margin.
  assert.equal(isRectVisible({ x0: 100, y0: 0, x1: 120, y1: 10 }, VP, 0), true);
  assert.equal(isRectVisible({ x0: 100.001, y0: 0, x1: 120, y1: 10 }, VP, 0), false);
  assert.equal(isRectVisible({ x0: 150, y0: 0, x1: 160, y1: 10 }, VP), true);
  assert.equal(isRectVisible({ x0: 197, y0: 0, x1: 200, y1: 10 }, VP), false);
  assert.equal(isRectVisible([0, 0, 0, 0], VP, 0), true);

  // Inverted / negative-size rects and x0-form viewports still normalize by flipping.
  assert.deepEqual(normalizeRect({ x0: 10, y0: 10, x1: 0, y1: 0 }), { x0: 0, y0: 0, x1: 10, y1: 10, width: 10, height: 10 });
  assert.deepEqual(normalizeRect([10, 10, -5, -5]), { x0: 5, y0: 5, x1: 10, y1: 10, width: 5, height: 5 });
  assert.deepEqual(normalizeViewport([100, 0, -50, 50]), { x0: 50, y0: 0, x1: 100, y1: 50, width: 50, height: 50 });
  assert.deepEqual(normalizeViewport({ x0: 100, y0: 100, x1: 0, y1: 0 }), { x0: 0, y0: 0, x1: 100, y1: 100, width: 100, height: 100 });
  assertRangeError(() => normalizeViewport({ x: 0, y: 0, width: -1, height: 10 }), 'negative viewport width');
  assert.equal(normalizeViewport(new Int32Array([0, 0, 100, 100])).width, 100);

  // Conservative culling: missing/invalid rect stays visible; hidden culled first.
  const items = [
    { id: 'in', slotId: 1, rect: [10, 10, 10, 10] },
    { id: 'out', slotId: 2, rect: [500, 0, 10, 10] },
    { id: 'none', slotId: 3 },
    { id: 'bad', slotId: 4, rect: [1, 2] },
    { id: 'hid', slotId: 5, rect: [0, 0, 10, 10], visible: false },
    { id: 'geo', slotId: 6, geometry: [500, 0, 10, 10] },
  ];
  const snapshot = JSON.stringify(items);
  const result = cullItemsByViewport(items, VP, { cullMargin: 0 });
  assert.equal(JSON.stringify(items), snapshot, 'inputs are not mutated');
  assert.deepEqual(result.visible.map((i) => i.id), ['in', 'none', 'bad']);
  assert.deepEqual(result.culled.map((e) => [e.id, e.reason]), [
    ['out', 'outside-viewport'],
    ['hid', 'hidden'],
    ['geo', 'outside-viewport'],
  ]);
  assert.equal(result.unboundedCount, 2);
  assert.equal(result.zeroAreaCount, 0);

  // rect wins over geometry; world/transform still apply to geometry only.
  const moved = {
    id: 'moved', slotId: 7, geometry: [300, 10, 50, 50], world: [1, 0, 0, 1, -250, 0],
  };
  assert.equal(cullItemsByViewport([moved], VP, { cullMargin: 0 }).visibleCount, 1);
  const rectWins = { id: 'rw', slotId: 8, rect: [10, 10, 10, 10], geometry: [500, 0, 10, 10], world: 'bad' };
  assert.equal(cullItemsByViewport([rectWins], VP, { cullMargin: 0 }).visibleCount, 1);

  // clipAware tightening is unchanged: clip-empty and zero-area cull,
  // overflow painters and unbounded items stay visible.
  const aware = cullItemsByViewport([
    { id: 'clip-empty', slotId: 11, rect: [0, 0, 100, 100], clipRect: [200, 200, 10, 10] },
    { id: 'flat', slotId: 12, rect: [10, 10, 0, 10] },
    { id: 'spill', slotId: 13, rect: [10, 10, 0, 10], paintOutsideRect: true },
    { id: 'none2', slotId: 14 },
  ], VP, { cullMargin: 0, clipAware: true });
  assert.deepEqual(aware.visible.map((i) => i.id), ['spill', 'none2']);
  assert.deepEqual(aware.culled.map((e) => e.reason), ['zero-area', 'zero-area']);
  assert.equal(aware.zeroAreaCount, 2);
  assert.equal(aware.clipAware, true);

  // Aliases and empty input.
  assert.equal(filterVisibleItems, cullItemsByViewport);
  assert.equal(cullByViewport, cullItemsByViewport);
  assert.deepEqual(cullItemsByViewport([], VP).visible, []);

  // Frozen inputs still work and results stay fresh per call.
  const frozen = Object.freeze([Object.freeze({ id: 'f', slotId: 1, rect: Object.freeze([500, 0, 10, 10]) })]);
  assert.equal(cullItemsByViewport(frozen, VP, { cullMargin: 0 }).culledCount, 1);
  const a = cullItemsByViewport([], VP);
  const b = cullItemsByViewport([], VP);
  assert.notEqual(a.visible, b.visible);
  assert.notEqual(a.viewport, b.viewport);
});
