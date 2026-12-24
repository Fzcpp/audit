import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDrawPlan,
  compareDrawItems,
  planItemIds,
} from '../../src/render-plan/order.mjs';
import { createClipSetInterner } from '../../src/render-plan/batch-key.mjs';

let implicitSlot = 100;

function mk(overrides = {}) {
  const slotId = overrides.slotId !== undefined ? overrides.slotId : implicitSlot++;
  const item = {
    id: overrides.id !== undefined ? overrides.id : `item-${slotId}`,
    slotId,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [slotId],
    positioned: false,
    zClass: 'zero',
    subOrder: 0,
    renderGroupChain: [],
    passIsland: null,
    liveBarrier: false,
    canvasBarrier: false,
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    scissorId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
  };
  if (overrides.clipChain !== undefined && overrides.clipSetId === undefined) item.clipSetId = undefined;
  return item;
}

const BASE_STATS = Object.freeze({
  drawCalls: 0,
  instancedDrawCalls: 0,
  instanceCount: 0,
  batches: 0,
  barrierCount: 0,
  singleDrawCalls: 0,
  canvasDrawCalls: 0,
  liveDrawCalls: 0,
  canvasBarrierCount: 0,
  liveBarrierCount: 0,
  hiddenCount: 0,
});

function assertStats(plan, expected) {
  assert.deepEqual(plan.stats, { ...BASE_STATS, ...expected });
  assert.equal(plan.barrierCount, plan.commands.filter((cmd) => cmd.kind === 'barrier').length);
  assert.equal(plan.barrierCount, plan.stats.barrierCount);
}

function drawIds(plan) {
  const ids = [];
  for (const cmd of plan.commands) {
    if (!cmd.items) continue;
    for (const item of cmd.items) ids.push(item.id);
  }
  return ids;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function serializePlan(plan) {
  return JSON.stringify(plan, (key, value) => {
    if (ArrayBuffer.isView(value)) return Array.from(value);
    if (value instanceof Map) return Array.from(value.entries());
    return value;
  });
}

test('two-bucket stable partition preserves DFS order with negative-z, textPass and nativeControl phases', () => {
  const items = [
    mk({ id: 'pos-badge', slotId: 7, orderPath: [0, 1], positioned: true, zClass: 'positive' }),
    mk({ id: 'text-pass', slotId: 6, orderPath: [0, 0], positioned: true, textPass: true }),
    mk({ id: 'root-2', slotId: 8, orderPath: [1], positioned: false }),
    mk({ id: 'host-box', slotId: 3, orderPath: [0], positioned: true, subOrder: 0 }),
    mk({ id: 'neg-fill', slotId: 5, orderPath: [0, 0], positioned: true, zClass: 'negative' }),
    mk({ id: 'host-parts', slotId: 4, orderPath: [0], positioned: true, subOrder: 1, primitiveKind: 'nativeControl' }),
    mk({ id: 'flow-child', slotId: 2, orderPath: [0, 0], positioned: false }),
  ];
  const snapshot = JSON.stringify(items);
  const plan = buildDrawPlan(items);
  assert.deepEqual(drawIds(plan), [
    'root-2',
    'flow-child',
    'host-box',
    'host-parts',
    'neg-fill',
    'text-pass',
    'pos-badge',
  ]);
  assert.equal(JSON.stringify(items), snapshot);
  assertStats(plan, { drawCalls: 3, instancedDrawCalls: 3, instanceCount: 7, batches: 3 });

  const hostRun = plan.commands.find((cmd) => cmd.items && cmd.items.some((item) => item.id === 'host-box'));
  assert.equal(hostRun.items.some((item) => item.id === 'text-pass'), false, 'textPass must not merge into host run');
  const textPassRun = plan.commands.find((cmd) => cmd.items && cmd.items.some((item) => item.id === 'text-pass'));
  assert.deepEqual(textPassRun.items.map((item) => item.id), ['text-pass']);

  assert.equal(compareDrawItems(
    { id: 'same', orderPath: 0, positioned: false, zClass: 'zero', subOrder: 0 },
    { id: 'same', orderPath: [0], positioned: false, zClass: 'zero', subOrder: 0 },
  ), 0);
  assert.ok(compareDrawItems(
    { id: 'host', orderPath: [0], positioned: true, zClass: 'zero', subOrder: 0 },
    { id: 'neg', orderPath: [0], positioned: true, zClass: 'negative', subOrder: 0 },
  ) < 0, 'host box sorts before its own negative-z child when paths collide');
});

test('P1-1 negative fixtures: real DFS orderPath yields host -> neg1 -> neg2 -> textPass and host before descendants', () => {
  for (const textPassPath of [[0], [0, 0]]) {
    const items = [
      mk({ id: 'host-box', slotId: 1, orderPath: [0], zClass: 'zero' }),
      mk({ id: 'text-pass', slotId: 2, orderPath: textPassPath, textPass: true }),
      mk({ id: 'neg1', slotId: 3, orderPath: [0, 0], zClass: 'negative' }),
      mk({ id: 'neg2', slotId: 4, orderPath: [0, 1], zClass: 'negative' }),
    ];
    const scrambled = [items[2], items[0], items[3], items[1]];
    const plan = buildDrawPlan(scrambled);
    assert.deepEqual(drawIds(plan), ['host-box', 'neg1', 'neg2', 'text-pass'], `textPass path ${JSON.stringify(textPassPath)}`);
    const hostCmd = plan.commands.find((cmd) => cmd.items && cmd.items.some((item) => item.id === 'host-box'));
    assert.equal(hostCmd.items.some((item) => item.id === 'text-pass'), false);
    const tpCmd = plan.commands.find((cmd) => cmd.items && cmd.items.some((item) => item.id === 'text-pass'));
    assert.deepEqual(tpCmd.items.map((item) => item.id), ['text-pass']);
    assert.equal(plan.commands.some((cmd) => cmd.kind === 'barrier' && cmd.barrierKind === 'group-chain'), false);
  }

  const siblingItems = [
    mk({ id: 'normal-z0', slotId: 10, orderPath: [0, 0], positioned: true, zClass: 'zero' }),
    mk({ id: 'negative-z-1', slotId: 11, orderPath: [0, 1], positioned: true, zClass: 'negative' }),
  ];
  assert.deepEqual(drawIds(buildDrawPlan(siblingItems.slice().reverse())), ['negative-z-1', 'normal-z0']);

  const samePathItems = [
    mk({ id: 'host-box', slotId: 12, orderPath: [0], positioned: true, zClass: 'zero' }),
    mk({ id: 'neg-child', slotId: 13, orderPath: [0], positioned: true, zClass: 'negative' }),
  ];
  assert.deepEqual(drawIds(buildDrawPlan(samePathItems.slice().reverse())), ['host-box', 'neg-child']);

  const numericItems = [
    mk({ id: 'z5', slotId: 14, orderPath: [0], positioned: true, zClass: 5 }),
    mk({ id: 'z1', slotId: 15, orderPath: [1], positioned: true, zClass: 1 }),
  ];
  assert.deepEqual(drawIds(buildDrawPlan(numericItems.slice().reverse())), ['z1', 'z5']);

  const zIndexItems = [
    mk({ id: 'z10', slotId: 16, orderPath: [0], positioned: true, zIndex: 10 }),
    mk({ id: 'z2', slotId: 17, orderPath: [1], positioned: true, zIndex: 2 }),
  ];
  assert.deepEqual(drawIds(buildDrawPlan(zIndexItems)), ['z2', 'z10'], 'numeric zIndex compares numerically among same-phase siblings, like numeric zClass');

  const flowOrder = buildDrawPlan([
    mk({ id: 'flow', slotId: 30, orderPath: [0, 0], zClass: 'zero' }),
    mk({ id: 'tp', slotId: 31, orderPath: [0], textPass: true }),
    mk({ id: 'host', slotId: 32, orderPath: [0], zClass: 'zero' }),
  ]);
  assert.deepEqual(drawIds(flowOrder), ['host', 'tp', 'flow'], 'textPass stays before flow children in the same bucket');

  const explicitSeq = buildDrawPlan([
    mk({ id: 'tp', slotId: 20, orderPath: [9], textPass: true, dfsIndex: 3 }),
    mk({ id: 'h', slotId: 21, orderPath: [9], dfsIndex: 0 }),
    mk({ id: 'n2', slotId: 22, orderPath: [9, 1], zClass: 'negative', dfsIndex: 2 }),
    mk({ id: 'n1', slotId: 23, orderPath: [9, 0], zClass: 'negative', dfsIndex: 1 }),
  ]);
  assert.deepEqual(drawIds(explicitSeq), ['h', 'n1', 'n2', 'tp']);
});

test('N=113 adjacent same-batchKey items merge into one instanced command carrying 113 slot indices', () => {
  const expectedSlots = [];
  const items = [];
  for (let i = 0; i < 113; i += 1) {
    const slotId = 500 + ((i * 37) % 113);
    expectedSlots.push(slotId);
    items.push(mk({ id: `n-${i}`, slotId, orderPath: [i] }));
  }
  const plan = buildDrawPlan(items.slice().reverse());
  assert.equal(plan.commands.length, 1);
  const cmd = plan.commands[0];
  assert.equal(cmd.kind, 'instanced');
  assert.equal(cmd.count, 113);
  assert.ok(cmd.instanceIndices instanceof Uint32Array);
  assert.deepEqual(Array.from(cmd.instanceIndices), expectedSlots);
  assert.deepEqual(cmd.items.map((entry) => entry.id), items.map((entry) => entry.id));
  assert.equal(cmd.batchKeyWords.length, 3);
  assert.equal(cmd.clipSetId, 0);
  assert.equal(cmd.scissorId, 0);
  assert.equal(cmd.passIslandId, 0);
  assert.equal(cmd.primMode, 0);
  assertStats(plan, { drawCalls: 1, instancedDrawCalls: 1, instanceCount: 113, batches: 1 });

  const arrayPlan = buildDrawPlan(items.slice(0, 3), { instanceIndices: 'array' });
  assert.ok(Array.isArray(arrayPlan.commands[0].instanceIndices));
  assert.deepEqual(arrayPlan.commands[0].instanceIndices, expectedSlots.slice(0, 3));
});

test('per-instance primMode stays out of batchKey and merges under the same program family', () => {
  const items = [
    mk({ id: 'p0', slotId: 1, orderPath: [0], primMode: 0 }),
    mk({ id: 'p1', slotId: 2, orderPath: [1], primMode: 1 }),
    mk({ id: 'p2', slotId: 3, orderPath: [2], primMode: 2 }),
    mk({ id: 'q1', slotId: 4, orderPath: [3], primMode: 1, clipSetId: 4 }),
    mk({ id: 'q2', slotId: 5, orderPath: [4], primMode: 1, clipSetId: 4 }),
  ];
  const plan = buildDrawPlan(items);
  assert.equal(plan.commands.length, 2);
  assert.equal(plan.commands[0].count, 3);
  assert.equal(plan.commands[0].primMode, null, 'mixed primMode reports null while still batching');
  assert.equal(plan.commands[1].count, 2);
  assert.equal(plan.commands[1].primMode, 1);
  assertStats(plan, { drawCalls: 2, instancedDrawCalls: 2, instanceCount: 5, batches: 2 });
});

test('interleaved clipSetId / textureSet / program / blend changes split runs without cross-boundary merging', () => {
  const items = [
    mk({ id: 'c1', slotId: 14, orderPath: [4], programFamily: 'tex-b', textureSet: [1, 0], clipSetId: 1 }),
    mk({ id: 'a1', slotId: 10, orderPath: [0], clipSetId: 1, textureSet: [1, 0] }),
    mk({ id: 'a2', slotId: 11, orderPath: [1], clipSetId: 1, textureSet: [1, 0] }),
    mk({ id: 'b1', slotId: 12, orderPath: [2], clipSetId: 1, textureSet: [2, 7] }),
    mk({ id: 'a3', slotId: 13, orderPath: [3], clipSetId: 1, textureSet: [1, 0] }),
    mk({ id: 'c2', slotId: 15, orderPath: [5], programFamily: 'tex-b', textureSet: [1, 0], clipSetId: 1 }),
    mk({ id: 'd1', slotId: 16, orderPath: [6], programFamily: 'tex-b', textureSet: [1, 0], clipSetId: 1, blendMode: 'premult-accumulate' }),
    mk({ id: 'a4', slotId: 17, orderPath: [7], clipSetId: 1, textureSet: [1, 0] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'instanced', 'instanced', 'instanced', 'instanced', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [2, 1, 1, 2, 1, 1]);
  assert.deepEqual(plan.commands.map((cmd) => Array.from(cmd.instanceIndices)), [
    [10, 11],
    [12],
    [13],
    [14, 15],
    [16],
    [17],
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.clipSetId), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.textureSet), [
    [1, 0], [2, 7], [1, 0], [1, 0], [1, 0], [1, 0],
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.programFamily), [
    'vec-a', 'vec-a', 'vec-a', 'tex-b', 'tex-b', 'vec-a',
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.blendMode), [
    'straight-alpha', 'straight-alpha', 'straight-alpha', 'straight-alpha', 'premult-accumulate', 'straight-alpha',
  ]);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[2].batchKeyWords);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[5].batchKeyWords);
  assert.notDeepEqual(plan.commands[0].batchKeyWords, plan.commands[1].batchKeyWords);
  assert.notDeepEqual(plan.commands[0].batchKeyWords, plan.commands[3].batchKeyWords);
  assert.notDeepEqual(plan.commands[3].batchKeyWords, plan.commands[4].batchKeyWords);
  assert.equal(plan.commands[1].batchKey.auxTexId, 7);
  assert.equal(plan.commands[1].batchKey.samplerMode, 2);
  assertStats(plan, { drawCalls: 6, instancedDrawCalls: 6, instanceCount: 8, batches: 6 });

  const aliasPlan = buildDrawPlan([
    mk({ id: 'clip', slotId: 20, orderPath: [0], programFamily: 'clip:text', textureSet: [3, 4] }),
  ]);
  assert.equal(aliasPlan.commands[0].programFamily, 'clip-text-b');
  assert.equal(aliasPlan.commands[0].batchKey.programKind, 2);
  assert.deepEqual(aliasPlan.commands[0].textureSet, [3, 4]);
});

test('single-flagged items stay isolated while same-key neighbors still batch', () => {
  const items = [
    mk({ id: 's1', slotId: 1, orderPath: [0] }),
    mk({ id: 's2', slotId: 2, orderPath: [1], single: true }),
    mk({ id: 's3', slotId: 3, orderPath: [2] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'single', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [1, 1, 1]);
  assertStats(plan, { drawCalls: 3, instancedDrawCalls: 2, instanceCount: 3, batches: 3, singleDrawCalls: 1 });
});

test('sibling pass islands emit LIFO open/close barriers and never batch across distinct islands', () => {
  const items = [
    mk({ id: 'a1', slotId: 1, orderPath: [0], passIsland: { kind: 'opacity', id: 1 } }),
    mk({ id: 'a2', slotId: 2, orderPath: [1], passIsland: { kind: 'group', id: 1 } }),
    mk({ id: 'b1', slotId: 3, orderPath: [2], passIsland: { kind: 'mask', id: 1 } }),
    mk({ id: 'b2', slotId: 4, orderPath: [3], passIsland: { kind: 'mask', id: 1 } }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), [
    'barrier', 'instanced', 'barrier', 'barrier', 'instanced', 'barrier',
  ]);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'pass-island-open', 'pass-island-close', 'pass-island-open', 'pass-island-close',
  ]);
  const runA = plan.commands[1];
  const runB = plan.commands[4];
  assert.deepEqual(Array.from(runA.instanceIndices), [1, 2]);
  assert.deepEqual(Array.from(runB.instanceIndices), [3, 4]);
  assert.equal(plan.commands[0].passIslandId, 1 * 64 + 1);
  assert.equal(plan.commands[0].passIslandKind, 'group');
  assert.equal(plan.commands[2].passIslandId, 1 * 64 + 1);
  assert.equal(plan.commands[3].passIslandId, 2 * 64 + 1);
  assert.equal(plan.commands[3].passIslandKind, 'mask');
  assert.equal(runA.passIslandId, 1 * 64 + 1);
  assert.equal(runB.passIslandId, 2 * 64 + 1);
  assert.deepEqual(runA.batchKeyWords, runB.batchKeyWords);
  assertStats(plan, { drawCalls: 2, instancedDrawCalls: 2, instanceCount: 4, batches: 2, barrierCount: 4 });
});

test('nested pass islands close/reopen in LIFO order (outer 1 -> inner 2 -> outer 1)', () => {
  const island1 = { kind: 'group', id: 1 };
  const island2 = { kind: 'mask', id: 2 };
  const plan = buildDrawPlan([
    mk({ id: 'o2', slotId: 3, orderPath: [2], passIsland: island1 }),
    mk({ id: 'i1', slotId: 2, orderPath: [1], islandChain: [island1, island2] }),
    mk({ id: 'o1', slotId: 1, orderPath: [0], passIsland: island1 }),
  ]);
  assert.deepEqual(drawIds(plan), ['o1', 'i1', 'o2']);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => `${cmd.barrierKind}:${cmd.passIslandId}`), [
    'pass-island-open:65',
    'pass-island-open:130',
    'pass-island-close:130',
    'pass-island-close:65',
  ]);
  assertStats(plan, { drawCalls: 3, instancedDrawCalls: 3, instanceCount: 3, batches: 3, barrierCount: 4 });

  const chainPlan = buildDrawPlan([
    mk({ id: 'outer-a', slotId: 10, orderPath: [0], renderGroupChain: ['g1'], passIsland: island1 }),
    mk({ id: 'inner', slotId: 11, orderPath: [1], renderGroupChain: ['g1', 'child'], passIsland: island2 }),
    mk({ id: 'outer-b', slotId: 12, orderPath: [2], renderGroupChain: ['g1'], passIsland: island1 }),
  ]);
  assert.deepEqual(chainPlan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => `${cmd.barrierKind}:${cmd.passIslandId}`), [
    'pass-island-open:65',
    'pass-island-open:130',
    'pass-island-close:130',
    'pass-island-close:65',
  ]);
  assert.equal(chainPlan.commands.some((cmd) => cmd.barrierKind === 'group-chain'), false);
});

test('renderGroupChain prefix changes drive the island stack without generic group-chain barriers', () => {
  const items = [
    mk({ id: 'g1', slotId: 1, orderPath: [0], renderGroupChain: ['g1'] }),
    mk({ id: 'g2', slotId: 2, orderPath: [1], renderGroupChain: ['g1', 'child'] }),
    mk({ id: 'g3', slotId: 3, orderPath: [2], renderGroupChain: ['g1'] }),
  ];
  const plan = buildDrawPlan(items.slice().reverse());
  assert.deepEqual(drawIds(plan), ['g1', 'g2', 'g3']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), [
    'barrier', 'instanced', 'barrier', 'instanced', 'barrier', 'instanced', 'barrier',
  ]);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'pass-island-open', 'pass-island-open', 'pass-island-close', 'pass-island-close',
  ]);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.groupChain), [
    ['g1'], ['g1', 'child'], ['g1', 'child'], ['g1'],
  ]);
  assert.equal(plan.commands.some((cmd) => cmd.barrierKind === 'group-chain'), false);
  assertStats(plan, { drawCalls: 3, instancedDrawCalls: 3, instanceCount: 3, batches: 3, barrierCount: 4 });
});

test('hard barriers (canvas/live/backdrop/barrier) close the open island stack before splitting', () => {
  const island1 = { kind: 'group', id: 1 };
  const plan = buildDrawPlan([
    mk({ id: 'a1', slotId: 1, orderPath: [0], renderGroupChain: ['g1'], passIsland: island1 }),
    mk({ id: 'cv', slotId: 2, orderPath: [1], renderGroupChain: ['g1'], passIsland: island1, canvasBarrier: true }),
    mk({ id: 'a2', slotId: 3, orderPath: [2], renderGroupChain: ['g1'], passIsland: island1 }),
    { id: 'bd', orderPath: [3], barrier: 'backdrop', renderGroupChain: ['g1'], passIsland: island1 },
    mk({ id: 'a3', slotId: 4, orderPath: [4], renderGroupChain: ['g1'], passIsland: island1 }),
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), [
    'barrier', 'instanced', 'barrier', 'canvas', 'barrier', 'instanced', 'barrier', 'barrier', 'barrier', 'instanced', 'barrier',
  ]);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'pass-island-open',
    'pass-island-close',
    'pass-island-open',
    'pass-island-close',
    'backdrop',
    'pass-island-open',
    'pass-island-close',
  ]);
  assert.deepEqual(drawIds(plan), ['a1', 'cv', 'a2', 'a3']);
  assert.equal(plan.commands.find((cmd) => cmd.kind === 'barrier' && cmd.barrierKind === 'backdrop').itemId, 'bd');
  assertStats(plan, {
    drawCalls: 4,
    instancedDrawCalls: 3,
    instanceCount: 4,
    batches: 3,
    barrierCount: 7,
    canvasDrawCalls: 1,
    canvasBarrierCount: 1,
  });

  const backdropIsland = buildDrawPlan([
    mk({ id: 'x1', slotId: 10, orderPath: [0], renderGroupChain: ['g1'], passIsland: island1 }),
    mk({ id: 'x2', slotId: 11, orderPath: [1], renderGroupChain: ['g1'], passIsland: { kind: 'backdrop', id: 5 } }),
    mk({ id: 'x3', slotId: 12, orderPath: [2], renderGroupChain: ['g1'], passIsland: island1 }),
  ]);
  assert.deepEqual(backdropIsland.commands.map((cmd) => (cmd.kind === 'barrier' ? `${cmd.barrierKind}:${cmd.passIslandId}` : `draw:${cmd.items[0].id}`)), [
    'pass-island-open:65',
    'draw:x1',
    'pass-island-close:65',
    'pass-island-open:261',
    'draw:x2',
    'pass-island-close:261',
    'pass-island-open:65',
    'draw:x3',
    'pass-island-close:65',
  ]);
  assertStats(backdropIsland, { drawCalls: 3, instancedDrawCalls: 3, instanceCount: 3, batches: 3, barrierCount: 6 });
});

test('explicit barrier items and backdrop islands are barrier commands and split same-key runs', () => {
  const explicit = buildDrawPlan([
    mk({ id: 'r1', slotId: 1, orderPath: [0] }),
    { id: 'bd', orderPath: [1], barrier: 'backdrop' },
    mk({ id: 'r2', slotId: 2, orderPath: [2] }),
  ]);
  assert.deepEqual(explicit.commands.map((cmd) => cmd.kind), ['instanced', 'barrier', 'instanced']);
  assert.equal(explicit.commands[1].barrierKind, 'backdrop');
  assert.equal(explicit.commands[1].itemId, 'bd');
  assert.equal(explicit.commands[1].count, 0);
  assert.deepEqual(Array.from(explicit.commands[1].instanceIndices), []);
  assertStats(explicit, { drawCalls: 2, instancedDrawCalls: 2, instanceCount: 2, batches: 2, barrierCount: 1 });

  const backdropIsland = buildDrawPlan([
    mk({ id: 'x1', slotId: 10, orderPath: [0] }),
    mk({ id: 'x2', slotId: 11, orderPath: [1], passIsland: { kind: 'backdrop', id: 5 } }),
    mk({ id: 'x3', slotId: 12, orderPath: [2] }),
  ]);
  assert.deepEqual(backdropIsland.commands.map((cmd) => cmd.kind), [
    'instanced', 'barrier', 'instanced', 'barrier', 'instanced',
  ]);
  assert.deepEqual(backdropIsland.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'pass-island-open', 'pass-island-close',
  ]);
  assert.equal(backdropIsland.commands[1].passIslandId, 4 * 64 + 5);
  assert.equal(backdropIsland.commands[1].passIslandKind, 'backdrop');
  assert.deepEqual(Array.from(backdropIsland.commands[0].instanceIndices), [10]);
  assert.deepEqual(Array.from(backdropIsland.commands[2].instanceIndices), [11]);
  assert.deepEqual(Array.from(backdropIsland.commands[4].instanceIndices), [12]);
  assertStats(backdropIsland, { drawCalls: 3, instancedDrawCalls: 3, instanceCount: 3, batches: 3, barrierCount: 2 });
});

test('canvas and live items isolate neighbors without inflating barrierCount', () => {
  const items = [
    mk({ id: 'c1', slotId: 1, orderPath: [0] }),
    mk({ id: 'cv', slotId: 2, orderPath: [1], canvasBarrier: true, primitiveKind: 'canvas' }),
    mk({ id: 'c2', slotId: 3, orderPath: [2] }),
    mk({ id: 'lv', slotId: 4, orderPath: [3], liveBarrier: true, primitiveKind: 'live' }),
    mk({ id: 'c3', slotId: 5, orderPath: [4] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'canvas', 'instanced', 'live', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => Array.from(cmd.instanceIndices)), [[1], [2], [3], [4], [5]]);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[2].batchKeyWords);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[4].batchKeyWords);
  assert.equal(plan.barrierCount, 0);
  assert.equal(plan.commands.filter((cmd) => cmd.kind === 'barrier').length, 0);
  assertStats(plan, {
    drawCalls: 5,
    instancedDrawCalls: 3,
    instanceCount: 5,
    batches: 3,
    barrierCount: 0,
    canvasDrawCalls: 1,
    liveDrawCalls: 1,
    canvasBarrierCount: 1,
    liveBarrierCount: 1,
  });
});

test('equal clip chains with different array references intern to the same clipSetId and merge; changed values do not', () => {
  const entry = deepFreeze({
    flags: 1,
    rect: deepFreeze([10, 20, 100, 50]),
    radii: deepFreeze([6, 6, 6, 6, 6, 6, 6, 6]),
    world: deepFreeze([1, 0, 0, 1, 0, 0]),
  });
  const cloneEntry = {
    flags: 1,
    rect: [10, 20, 100, 50],
    radii: [6, 6, 6, 6, 6, 6, 6, 6],
    world: [1, 0, 0, 1, 0, 0],
  };
  const changedEntry = {
    flags: 1,
    rect: [10, 20, 100, 50],
    radii: [6, 6, 6, 6, 6, 6, 6, 6.01],
    world: [1, 0, 0, 1, 0, 0],
  };
  const items = [
    mk({ id: 'i1', slotId: 1, orderPath: [0], clipChain: deepFreeze([entry]) }),
    mk({ id: 'i2', slotId: 2, orderPath: [1], clipChain: deepFreeze([cloneEntry]) }),
    mk({ id: 'i3', slotId: 3, orderPath: [2], clipChain: deepFreeze([changedEntry]) }),
    mk({ id: 'i4', slotId: 4, orderPath: [3], clipChain: deepFreeze([cloneEntry]) }),
  ];
  const snapshot = JSON.stringify(items);
  const interner = createClipSetInterner();
  const plan = buildDrawPlan(items, { clipInterner: interner });
  assert.equal(JSON.stringify(items), snapshot);
  assert.equal(interner.size, 2);
  assert.equal(plan.commands.length, 3);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'instanced', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [2, 1, 1]);
  assert.deepEqual(Array.from(plan.commands[0].instanceIndices), [1, 2]);
  assert.deepEqual(Array.from(plan.commands[1].instanceIndices), [3]);
  assert.deepEqual(Array.from(plan.commands[2].instanceIndices), [4]);
  const idA = plan.commands[0].clipSetId;
  const idB = plan.commands[1].clipSetId;
  assert.ok(idA > 0 && idB > 0 && idA !== idB);
  assert.equal(plan.commands[0].batchKeyWords[1], idA);
  assert.notDeepEqual(plan.commands[0].batchKeyWords, plan.commands[1].batchKeyWords);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[2].batchKeyWords);

  assert.throws(
    () => buildDrawPlan([mk({ id: 'no-interner', slotId: 20, orderPath: [0], clipChain: [cloneEntry] })]),
    /clipInterner/,
  );
});

test('buildDrawPlan is immutable, deterministic across calls and input permutations, and skips hidden items', () => {
  const makeFixture = () => [
    deepFreeze(mk({
      id: 'a', slotId: 5, orderPath: [0], positioned: false,
      clipChain: [deepFreeze({ flags: 1, rect: [0, 0, 50, 50], radii: [4, 4, 4, 4, 4, 4, 4, 4] })],
    })),
    deepFreeze(mk({ id: 'b', slotId: 2, orderPath: [1], positioned: true, zClass: 'negative', primMode: 1, passIsland: { kind: 'group', id: 3 } })),
    deepFreeze(mk({ id: 'c', slotId: 9, orderPath: [1], positioned: true, textPass: true, passIsland: { kind: 'group', id: 3 }, primMode: 2 })),
    deepFreeze(mk({ id: 'd', slotId: 4, orderPath: [2], textureSet: [2, 9], blendMode: 'premult-accumulate', scissorId: 3 })),
    deepFreeze({ id: 'bar', orderPath: [2], barrier: 'backdrop' }),
    deepFreeze(mk({ id: 'e', slotId: 1, orderPath: [3], canvasBarrier: true })),
    deepFreeze(mk({ id: 'f', slotId: 8, orderPath: [4], liveBarrier: true, passIsland: { kind: 'backdrop', id: 4 } })),
  ];
  const items = makeFixture();
  const snapshotBefore = JSON.stringify(items);
  const plan1 = buildDrawPlan(items, { clipInterner: createClipSetInterner() });
  const plan2 = buildDrawPlan(items, { clipInterner: createClipSetInterner() });
  assert.equal(JSON.stringify(items), snapshotBefore);
  assert.deepEqual(plan1, plan2);
  assert.equal(serializePlan(plan1), serializePlan(plan2));

  const permuted = items.slice().sort((x, y) => String(y.id).localeCompare(String(x.id)));
  const plan3 = buildDrawPlan(permuted, { clipInterner: createClipSetInterner() });
  assert.equal(serializePlan(plan3), serializePlan(plan1));
  assert.deepEqual(plan3.stats, plan1.stats);

  const hiddenPlan = buildDrawPlan([
    mk({ id: 'v1', slotId: 1, orderPath: [0] }),
    mk({ id: 'v2', slotId: 2, orderPath: [1], visible: false }),
    mk({ id: 'v3', slotId: 3, orderPath: [2] }),
  ]);
  assert.deepEqual(drawIds(hiddenPlan), ['v1', 'v3']);
  assert.deepEqual(Array.from(hiddenPlan.commands[0].instanceIndices), [1, 3]);
  assert.equal(hiddenPlan.stats.instanceCount, 2);
  assert.equal(hiddenPlan.stats.hiddenCount, 1);

  assert.throws(() => buildDrawPlan([
    mk({ id: 'dup', slotId: 1, orderPath: [0] }),
    mk({ id: 'dup', slotId: 2, orderPath: [1] }),
  ]), /duplicate item id/);
  assert.throws(() => buildDrawPlan([
    mk({ id: 's1', slotId: 1, orderPath: [0] }),
    mk({ id: 's2', slotId: 1, orderPath: [1] }),
  ]), /duplicate slotId/);
  assert.throws(() => buildDrawPlan([mk({ id: 'bad-visible', slotId: 1, orderPath: [0], visible: 'yes' })]), TypeError);
  assert.throws(() => buildDrawPlan('not-an-array'), TypeError);
  assert.equal(planItemIds(plan1).length, 6);
});

test('P1-1 reviewer repro A/B: task-book fields only, nonzero-z host textPass and numeric orderPath', () => {
  const itemsA = [
    { id: 'root-sibling', slotId: 10, orderPath: [0], positioned: false, zClass: 'zero' },
    { id: 'host', slotId: 1, orderPath: [0, 0], positioned: true, zIndex: 2 },
    { id: 'neg-child', slotId: 2, orderPath: [0, 0, 0], positioned: true, zIndex: -1 },
    { id: 'text-pass', slotId: 3, orderPath: [0, 0], positioned: true, textPass: true },
    { id: 'next-el', slotId: 4, orderPath: [0, 1], positioned: true, zIndex: 0 },
  ];
  const expected = ['root-sibling', 'host', 'neg-child', 'text-pass', 'next-el'];
  const planA = buildDrawPlan(itemsA);
  assert.deepEqual(drawIds(planA), expected);
  const textCommands = planA.commands.filter((cmd) => cmd.items && cmd.items.some((item) => item.id === 'text-pass'));
  assert.equal(textCommands.length, 1);
  assert.deepEqual(textCommands[0].items.map((item) => item.id), ['text-pass']);
  assert.equal(
    planA.commands.some((cmd) => cmd.items && cmd.items.some((item) => item.id === 'text-pass')
      && cmd.items.some((item) => item.id === 'next-el' || item.id === 'host')),
    false,
  );
  assert.deepEqual(drawIds(buildDrawPlan(itemsA.slice().reverse())), expected);

  const itemsPositiveString = itemsA.map((item) => {
    if (item.id === 'host') return { ...item, zIndex: undefined, zClass: 'positive' };
    if (item.id === 'neg-child') return { ...item, zIndex: undefined, zClass: 'negative' };
    if (item.id === 'next-el') return { ...item, zIndex: undefined, zClass: 'zero' };
    return item;
  });
  assert.deepEqual(drawIds(buildDrawPlan(itemsPositiveString)), expected);

  const itemsB = [
    { id: 'tp', slotId: 12, orderPath: 12, positioned: true, textPass: true },
    { id: 'neg', slotId: 11, orderPath: 11, positioned: true, zClass: 'negative' },
    { id: 'host', slotId: 10, orderPath: 10, positioned: true },
  ];
  assert.deepEqual(drawIds(buildDrawPlan(itemsB)), ['host', 'neg', 'tp']);

  const dfsSeqB = buildDrawPlan([
    { id: 'tp', slotId: 22, orderPath: 12, positioned: true, textPass: true },
    { id: 'host', slotId: 20, orderPath: 10, positioned: true },
    { id: 'neg', slotId: 21, orderPath: 11, positioned: true, zIndex: -1 },
  ]);
  assert.deepEqual(drawIds(dfsSeqB), ['host', 'neg', 'tp']);
});

test('P1-2 reviewer repro: passIsland-only siblings switch flat; inner-first group chain opens non-zero islands', () => {
  const island1 = { kind: 'opacity', id: 1 };
  const island2 = { kind: 'opacity', id: 2 };
  const island3 = { kind: 'opacity', id: 3 };
  const flatPlan = buildDrawPlan([
    mk({ id: 'a', slotId: 1, orderPath: [0], passIsland: island1 }),
    mk({ id: 'b', slotId: 2, orderPath: [1], passIsland: island2 }),
    mk({ id: 'c', slotId: 3, orderPath: [2], passIsland: island1 }),
  ]);
  assert.deepEqual(flatPlan.commands.map((cmd) => (cmd.kind === 'barrier'
    ? `${cmd.barrierKind}:${cmd.passIslandId}/${cmd.targetId}`
    : `draw:${cmd.items.map((item) => item.id).join(',')}`)), [
    'pass-island-open:65/1',
    'draw:a',
    'pass-island-close:65/1',
    'pass-island-open:66/2',
    'draw:b',
    'pass-island-close:66/2',
    'pass-island-open:65/1',
    'draw:c',
    'pass-island-close:65/1',
  ]);

  const cardsPlan = buildDrawPlan([
    mk({ id: 'cardA', slotId: 1, orderPath: [0], passIsland: island1 }),
    mk({ id: 'cardB', slotId: 2, orderPath: [1], passIsland: island2 }),
    mk({ id: 'cardC', slotId: 3, orderPath: [2], passIsland: island3 }),
  ]);
  assert.deepEqual(cardsPlan.commands.map((cmd) => (cmd.kind === 'barrier'
    ? `${cmd.barrierKind}:${cmd.passIslandId}/${cmd.targetId}`
    : `draw:${cmd.items.map((item) => item.id).join(',')}`)), [
    'pass-island-open:65/1',
    'draw:cardA',
    'pass-island-close:65/1',
    'pass-island-open:66/2',
    'draw:cardB',
    'pass-island-close:66/2',
    'pass-island-open:67/3',
    'draw:cardC',
    'pass-island-close:67/3',
  ]);
  for (const cmd of cardsPlan.commands) {
    if (cmd.kind !== 'barrier') continue;
    assert.ok(cmd.passIslandId > 0);
    assert.ok(cmd.targetId > 0);
  }

  const innerFirstPlan = buildDrawPlan([
    mk({ id: 'inner-1', slotId: 1, orderPath: [0], renderGroupChain: ['g1', 'g2'], passIsland: { kind: 'opacity', id: 2 } }),
    mk({ id: 'outer-1', slotId: 2, orderPath: [1], renderGroupChain: ['g1'], passIsland: { kind: 'opacity', id: 1 } }),
  ]);
  assert.deepEqual(innerFirstPlan.commands.map((cmd) => (cmd.kind === 'barrier'
    ? `${cmd.barrierKind}:${cmd.passIslandId}/${cmd.targetId}/${JSON.stringify(cmd.groupChain)}`
    : `draw:${cmd.items.map((item) => item.id).join(',')}`)), [
    'pass-island-open:65/1/["g1"]',
    'pass-island-open:66/2/["g1","g2"]',
    'draw:inner-1',
    'pass-island-close:66/2/["g1","g2"]',
    'draw:outer-1',
    'pass-island-close:65/1/["g1"]',
  ]);
  for (const cmd of innerFirstPlan.commands) {
    if (cmd.kind !== 'barrier') continue;
    assert.ok(cmd.passIslandId > 0);
    assert.ok(cmd.targetId > 0);
  }

  const parentNested = buildDrawPlan([
    mk({ id: 'outer', slotId: 1, orderPath: [0], passIsland: island1 }),
    mk({ id: 'inner', slotId: 2, orderPath: [1], passIsland: { kind: 'mask', id: 2 }, parentPassIslandId: 65 }),
    mk({ id: 'outer-2', slotId: 3, orderPath: [2], passIsland: island1 }),
  ]);
  assert.deepEqual(parentNested.commands.map((cmd) => (cmd.kind === 'barrier'
    ? `${cmd.barrierKind}:${cmd.passIslandId}`
    : `draw:${cmd.items.map((item) => item.id).join(',')}`)), [
    'pass-island-open:65',
    'draw:outer',
    'pass-island-open:130',
    'draw:inner',
    'pass-island-close:130',
    'draw:outer-2',
    'pass-island-close:65',
  ]);

  const nullInGroup = buildDrawPlan([
    mk({ id: 'outer-a', slotId: 1, orderPath: [0], renderGroupChain: ['g1'], passIsland: { kind: 'opacity', id: 1 } }),
    mk({ id: 'outer-b', slotId: 2, orderPath: [1], renderGroupChain: ['g1'], passIsland: null }),
  ]);
  assert.deepEqual(drawIds(nullInGroup), ['outer-a', 'outer-b']);
  assert.deepEqual(nullInGroup.commands.map((cmd) => cmd.kind), ['barrier', 'instanced', 'barrier']);
  assert.equal(nullInGroup.commands[1].passIslandId, 65);
  assert.deepEqual(nullInGroup.commands[1].items.map((item) => item.id), ['outer-a', 'outer-b']);
  assert.deepEqual(nullInGroup.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => `${cmd.barrierKind}:${cmd.passIslandId}`), [
    'pass-island-open:65',
    'pass-island-close:65',
  ]);
});

test('P2-6 renderGroupChain accepts baseline {kind, key, value} tokens with stable non-zero islands', () => {
  const objectKey = {};
  const otherObjectKey = {};
  const plan = buildDrawPlan([
    mk({ id: 'a', slotId: 1, orderPath: [0], renderGroupChain: [{ kind: 'opacity', key: 'node1', value: 0.5 }] }),
    mk({ id: 'b', slotId: 2, orderPath: [1], renderGroupChain: [{ kind: 'opacity', key: 'node1', value: 0.5 }, { kind: 'mask', key: objectKey }] }),
    mk({ id: 'c', slotId: 3, orderPath: [2], renderGroupChain: [{ kind: 'opacity', key: 'node1', value: 0.25 }] }),
  ]);
  assert.deepEqual(drawIds(plan), ['a', 'b', 'c']);
  const barriers = plan.commands.filter((cmd) => cmd.kind === 'barrier');
  assert.deepEqual(barriers.map((cmd) => cmd.barrierKind), [
    'pass-island-open', 'pass-island-open', 'pass-island-close', 'pass-island-close',
  ]);
  assert.deepEqual(barriers[0].groupChain, ['opacity:node1']);
  assert.equal(barriers[1].groupChain[0], 'opacity:node1');
  assert.match(barriers[1].groupChain[1], /^mask:obj#\d+$/);
  assert.equal(barriers[2].groupChain[1], barriers[1].groupChain[1]);
  for (const cmd of barriers) {
    assert.ok(cmd.passIslandId > 0);
    assert.ok(cmd.targetId > 0);
  }

  const maskTokenOf = (key) => {
    const p = buildDrawPlan([mk({ id: `item-${key === objectKey ? 'same' : 'other'}`, slotId: 1, orderPath: [0], renderGroupChain: [{ kind: 'mask', key }] })]);
    return p.commands.find((cmd) => cmd.kind === 'barrier').groupChain[0];
  };
  const tokenA = maskTokenOf(objectKey);
  const tokenB = maskTokenOf(objectKey);
  const tokenOther = maskTokenOf(otherObjectKey);
  assert.match(tokenA, /^mask:obj#\d+$/);
  assert.equal(tokenA, tokenB, 'same object key keeps stable token');
  assert.notEqual(tokenA, tokenOther, 'different object keys get distinct tokens');
});

test('P1-1 explicit passIsland/targetId are preserved under the same renderGroupChain prefix', () => {
  const items = [
    { id: 'x1', slotId: 1, orderPath: [0], renderGroupChain: ['g1'], passIsland: { kind: 'opacity', id: 10 } },
    { id: 'x2', slotId: 2, orderPath: [1], renderGroupChain: ['g1'], passIsland: { kind: 'opacity', id: 20 } },
  ];
  for (const withTargets of [false, true]) {
    const input = withTargets
      ? items.map((item, idx) => ({ ...item, targetId: idx === 0 ? 10 : 20 }))
      : items;
    const plan = buildDrawPlan(input);
    assert.deepEqual(plan.commands.map((cmd) => (cmd.kind === 'barrier'
      ? `${cmd.barrierKind}:${cmd.passIslandId}/${cmd.targetId}`
      : `draw:${cmd.items.map((item) => item.id).join(',')}`)), [
      'pass-island-open:74/10',
      'draw:x1',
      'pass-island-close:74/10',
      'pass-island-open:84/20',
      'draw:x2',
      'pass-island-close:84/20',
    ]);
    const drawCommands = plan.commands.filter((cmd) => cmd.kind === 'instanced');
    assert.equal(drawCommands.length, 2, 'different explicit passIsland ids must never merge into one command');
    assert.deepEqual(drawCommands.map((cmd) => cmd.count), [1, 1]);
    assert.deepEqual(drawCommands.map((cmd) => cmd.batchKey.targetId), [10, 20]);
    assert.deepEqual(drawCommands.map((cmd) => cmd.passIslandId), [74, 84]);
  }

  const cachePlan = buildDrawPlan([
    { id: 'c1', slotId: 1, orderPath: [0], renderGroupChain: ['g1'], passIsland: { kind: 'cache', id: 5 } },
    { id: 'c2', slotId: 2, orderPath: [1], renderGroupChain: ['g1'], passIsland: { kind: 'cache', id: 6 } },
  ]);
  const cacheDraws = cachePlan.commands.filter((cmd) => cmd.kind === 'instanced');
  assert.equal(cacheDraws.length, 2);
  assert.deepEqual(cacheDraws.map((cmd) => cmd.batchKey.targetId), [5, 6]);
  assert.deepEqual(cacheDraws.map((cmd) => cmd.passIslandId), [5 * 64 + 5, 5 * 64 + 6]);
});
