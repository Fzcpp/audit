import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDrawPlan, compareDrawItems, planItemIds } from '../../src/render-plan/order.mjs';

function mk(overrides = {}) {
  const { slotId: _slotId, ...rest } = overrides;
  return {
    id: overrides.id !== undefined ? overrides.id : `item-${overrides.slotId}`,
    slotId: overrides.slotId !== undefined ? overrides.slotId : 1,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [0],
    positioned: false,
    zClass: 'zero',
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...rest,
  };
}

function drawIds(plan) {
  const ids = [];
  for (const cmd of plan.commands) {
    if (!cmd.items) continue;
    for (const item of cmd.items) ids.push(item.id);
  }
  return ids;
}

test('order invariant: sparse islandChain holes fail with the labeled TypeError', () => {
  assert.throws(
    () => buildDrawPlan([mk({ id: 's1', slotId: 1, orderPath: [0], islandChain: [,] })]),
    (err) => err instanceof TypeError && /islandChain\[0\]/.test(err.message),
  );
  assert.throws(
    () => buildDrawPlan([mk({ id: 's2', slotId: 2, orderPath: [0], islandChain: [{ kind: 'group', id: 1 }, ,] })]),
    (err) => err instanceof TypeError && /islandChain\[1\]/.test(err.message),
  );
});

test('order invariant: nested __proto__ snapshot keys stay own properties without polluting prototypes', () => {
  const item = mk({ id: 'p1', slotId: 10, orderPath: [0] });
  item.extra = JSON.parse('{"__proto__":{"polluted":"yes"},"a":1}');
  const plan = buildDrawPlan([item]);
  const snap = plan.commands.find((cmd) => cmd.items).items[0];
  assert.equal(Object.prototype.hasOwnProperty.call(snap.extra, '__proto__'), true);
  assert.deepEqual(Object.keys(snap.extra).sort(), ['__proto__', 'a']);
  assert.equal(Object.getPrototypeOf(snap.extra), Object.prototype);
  assert.equal(snap.extra.polluted, undefined);
  assert.deepEqual(snap.extra.__proto__, { polluted: 'yes' });
  assert.equal({}.polluted, undefined, 'global Object.prototype must stay unpolluted');
});

test('order invariant: throwing accessors fail closed with TypeError instead of leaking the raw error', () => {
  const boom = (label) => { throw new Error(label); };

  const idThrew = mk({ id: 'g', slotId: 20, orderPath: [0] });
  Object.defineProperty(idThrew, 'id', {
    enumerable: true, configurable: true, get: () => boom('boom-id'),
  });
  assert.throws(() => buildDrawPlan([idThrew]), TypeError);

  const visibleThrew = mk({ id: 'v', slotId: 21, orderPath: [0] });
  Object.defineProperty(visibleThrew, 'visible', {
    enumerable: true, configurable: true, get: () => boom('boom-visible'),
  });
  assert.throws(() => buildDrawPlan([visibleThrew]), TypeError);

  assert.throws(
    () => buildDrawPlan([mk({ id: 'o', slotId: 22, orderPath: [0] })], {
      get reorderNonOverlapping() { throw new Error('boom-opts'); },
    }),
    TypeError,
  );
});

test('order invariant: planItemIds accepts only well-shaped plans and ids', () => {
  assert.throws(() => planItemIds(null), TypeError);
  assert.throws(() => planItemIds(undefined), TypeError);
  assert.throws(() => planItemIds({}), TypeError);
  assert.throws(() => planItemIds({ commands: 'ab' }), TypeError);
  assert.throws(() => planItemIds({ commands: [null] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: 'ab' }] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: 42 }] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: [null] }] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: [{ id: 10n }] }] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: [{ id: NaN }] }] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: [{ id: Infinity }] }] }), TypeError);
  assert.throws(() => planItemIds({ commands: [{ items: [{}] }] }), TypeError);

  const plan = buildDrawPlan([mk({ id: 'keep', slotId: 30, orderPath: [0] })]);
  assert.deepEqual(planItemIds(plan), ['keep']);
  assert.deepEqual(planItemIds({ commands: [{ kind: 'barrier' }, { items: [{ id: -0 }] }] }), [0]);
});

test('order invariant: compareDrawItems normalizes -0 id comparison to positive zero', () => {
  const result = compareDrawItems({ id: -0 }, { id: 0 });
  assert.equal(Object.is(result, -0), false);
  assert.equal(result, 0);
  assert.equal(compareDrawItems({ id: 0 }, { id: -0 }), 0);
});

test('order invariant: sparse items holes still throw the labeled TypeError (valid-behavior guard)', () => {
  const sparse = [mk({ id: 's0', slotId: 40, orderPath: [0] }), , mk({ id: 's2', slotId: 41, orderPath: [2] })];
  assert.throws(
    () => buildDrawPlan(sparse),
    (err) => err instanceof TypeError && /items\[1\]/.test(err.message),
  );
  const holeyPath = [mk({ id: 'sp', slotId: 42, orderPath: [0, , 2] })];
  assert.throws(() => buildDrawPlan(holeyPath), RangeError);
  assert.deepEqual(drawIds(buildDrawPlan([mk({ id: 'ok', slotId: 43, orderPath: [0] })])), ['ok']);
});
