import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDrawPlan,
  compareDrawItems,
  planItemIds,
} from '../../src/render-plan/order.mjs';
import {
  createClipSetInterner,
  normalizeBatchKey,
  packBatchKey,
} from '../../src/render-plan/batch-key.mjs';
import {
  readKernelSoa,
  resolveSoaMapping,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
} from '../../src/render-plan/soa/instance-mapping.mjs';
import { buildDrawPlanFromSoa } from '../../src/render-plan/soa/draw-plan-from-soa.mjs';

function mk(overrides = {}) {
  return {
    id: overrides.id !== undefined ? overrides.id : `item-${overrides.slotId}`,
    slotId: overrides.slotId,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [overrides.slotId],
    positioned: false,
    zClass: 'zero',
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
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

function serializePlan(plan) {
  return JSON.stringify(plan, (key, value) => {
    if (ArrayBuffer.isView(value)) return Array.from(value);
    if (value instanceof Map) return Array.from(value.entries());
    return value;
  });
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('adversarial: compareDrawItems antisymmetry holds without orderPath/id fallbacks', () => {
  const x = { id: 'x' };
  const y = { id: 'y' };
  const ab = compareDrawItems(x, y);
  const ba = compareDrawItems(y, x);
  assert.equal(Math.sign(ab), -Math.sign(ba), 'compare(x,y) and compare(y,x) must be opposites');
  assert.deepEqual(x, { id: 'x' });
  assert.deepEqual(y, { id: 'y' });

  const bareA = {};
  const bareB = {};
  assert.equal(compareDrawItems(bareA, bareB), 0, 'two totally bare items compare equal in both directions');
  assert.equal(compareDrawItems(bareB, bareA), 0);

  // Host-aware comparison needs the host entry present: without it the textPass
  // falls back to its own orderPath, still antisymmetrically. With the host
  // present as one of the compared pair the text anchors to the host path.
  const host = mk({ id: 'h', slotId: 1, orderPath: [0] });
  const tp = mk({ id: 't', slotId: 2, orderPath: [9], textPass: true, hostId: 'h' });
  const mid = mk({ id: 'm', slotId: 3, orderPath: [1] });
  assert.ok(compareDrawItems(tp, mid) > 0, 'absent host: tp orderPath [9] sorts after mid [1]');
  assert.ok(compareDrawItems(mid, tp) < 0);
  assert.ok(compareDrawItems(tp, host) > 0, 'host sorts before its own textPass');
  assert.ok(compareDrawItems(host, tp) < 0);
  assert.deepEqual(drawIds(buildDrawPlan([mid, tp, host])), ['h', 't', 'm']);
});

test('adversarial: textPass host chains resolve transitively and permutation-invariantly', () => {
  const A = mk({ id: 'A', slotId: 1, orderPath: [0] });
  const B = mk({ id: 'B', slotId: 2, orderPath: [2], textPass: true, hostId: 'A' });
  const C = mk({ id: 'C', slotId: 3, orderPath: [3], textPass: true, hostId: 'B' });
  const S = mk({ id: 'S', slotId: 4, orderPath: [1] });
  const T = mk({ id: 'T', slotId: 5, orderPath: [4] });
  const expected = ['A', 'B', 'C', 'S', 'T'];
  const orders = [
    [A, B, C, S, T],
    [C, B, A, S, T],
    [T, S, C, B, A],
  ];
  const serialized = orders.map((items) => serializePlan(buildDrawPlan(items)));
  for (const items of orders) assert.deepEqual(drawIds(buildDrawPlan(items)), expected);
  assert.equal(serialized[1], serialized[0]);
  assert.equal(serialized[2], serialized[0]);

  // Host cycle (B <-> C) resolves to the lexicographically smallest cycle orderPath,
  // identically under every input permutation.
  const cycB = mk({ id: 'B', slotId: 2, orderPath: [2], textPass: true, hostId: 'C' });
  const cycC = mk({ id: 'C', slotId: 3, orderPath: [3], textPass: true, hostId: 'B' });
  const cycS = mk({ id: 'S', slotId: 4, orderPath: [1] });
  const cycleOrders = [[cycB, cycC, cycS], [cycC, cycB, cycS], [cycS, cycB, cycC], [cycS, cycC, cycB]];
  const cycleSerialized = cycleOrders.map((items) => serializePlan(buildDrawPlan(items)));
  for (const items of cycleOrders) assert.deepEqual(drawIds(buildDrawPlan(items)), ['S', 'B', 'C']);
  for (const s of cycleSerialized) assert.equal(s, cycleSerialized[0]);

  // Self-hosted textPass keeps its own orderPath fallback.
  const X = mk({ id: 'X', slotId: 1, orderPath: [5], textPass: true, hostId: 'X' });
  const Y = mk({ id: 'Y', slotId: 2, orderPath: [0] });
  assert.deepEqual(drawIds(buildDrawPlan([X, Y])), ['Y', 'X']);
  assert.deepEqual(drawIds(buildDrawPlan([Y, X])), ['Y', 'X']);
});

test('adversarial: buildDrawPlan is permutation-invariant under seeded fuzz with fresh interners', () => {
  const gen = (rng) => {
    const n = 9;
    const slots = Array.from({ length: n }, (_, i) => i + 1);
    for (let i = n - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [slots[i], slots[j]] = [slots[j], slots[i]]; }
    const chains = [[], ['g1'], ['g1', 'c'], ['g2']];
    const items = [];
    for (let k = 0; k < n; k += 1) {
      const depth = rng() < 0.5 ? 1 : 2;
      const path = depth === 1 ? [Math.floor(rng() * 4)] : [Math.floor(rng() * 3), Math.floor(rng() * 3)];
      const item = mk({
        id: `i${k}`, slotId: slots[k], orderPath: path,
        positioned: rng() < 0.5,
        renderGroupChain: chains[Math.floor(rng() * chains.length)],
      });
      const r = rng();
      if (r < 0.2) item.zClass = 'negative';
      else if (r < 0.35) item.zClass = 'positive';
      else if (r < 0.5) item.textPass = true;
      if (item.textPass && rng() < 0.5) {
        const hostIdx = Math.floor(rng() * n);
        if (hostIdx !== k) item.hostId = `i${hostIdx}`;
      }
      if (rng() < 0.2) item.passIsland = { kind: rng() < 0.5 ? 'group' : 'mask', id: 1 + Math.floor(rng() * 3) };
      if (rng() < 0.25) item.clipChain = [{ rect: [k * 3, 0, 5, 5] }];
      if (item.clipChain !== undefined) item.clipSetId = undefined;
      if (rng() < 0.15) item.programFamily = 'tex-b';
      if (rng() < 0.1) item.single = true;
      items.push(item);
    }
    return items;
  };
  for (let seed = 0; seed < 300; seed += 1) {
    const rng = mulberry32(seed);
    const base = gen(rng);
    const clone = () => JSON.parse(JSON.stringify(base));
    const shuffled = clone();
    for (let i = shuffled.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
    const a = serializePlan(buildDrawPlan(clone(), { clipInterner: createClipSetInterner() }));
    const b = serializePlan(buildDrawPlan(shuffled, { clipInterner: createClipSetInterner() }));
    assert.equal(b, a, `permutation must not change plan (seed ${seed})`);
  }
});

test('adversarial: plan commands snapshot input items (post-build mutation cannot rewrite history)', () => {
  const item = mk({
    id: 'orig', slotId: 1, orderPath: [0],
    passIsland: { kind: 'group', id: 1 }, textureSet: [3, 0],
  });
  const plan = buildDrawPlan([item]);
  const wordsBefore = JSON.stringify(plan.commands.flatMap((c) => c.batchKeyWords || []));
  item.id = 'MUTATED';
  item.orderPath.push(99);
  item.passIsland.id = 63;
  item.textureSet[0] = 999;
  assert.equal(planItemIds(plan).join(','), 'orig');
  const drawCmd = plan.commands.find((c) => c.items && c.kind !== 'barrier');
  assert.equal(drawCmd.items[0].id, 'orig');
  assert.deepEqual(drawCmd.textureSet, [3, 0]);
  assert.equal(JSON.stringify(plan.commands.flatMap((c) => c.batchKeyWords || [])), wordsBefore);
});

test('adversarial: batchKey alias conflicts throw instead of silently picking one side', () => {
  assert.throws(() => normalizeBatchKey({ programFamily: 'vec-a', programKind: 2 }), RangeError);
  assert.equal(normalizeBatchKey({ programFamily: 'vec-a', programKind: 0 }).programKind, 0);
  assert.throws(
    () => normalizeBatchKey({ textureSet: { texBinding: 1, samplerMode: 'array' }, samplerMode: 'dual' }),
    RangeError,
  );
  assert.equal(
    normalizeBatchKey({ textureSet: { texBinding: 1, samplerMode: 'array' }, samplerMode: 'array' }).samplerMode,
    1,
  );
  assert.throws(() => normalizeBatchKey({ word0: 7, word1: 8, word2: 9, programKind: 2 }), RangeError);
  assert.throws(() => normalizeBatchKey({ word0: 7, word1: 8, word2: 9, clipSetId: 1 }), RangeError);
  assert.throws(() => packBatchKey({ word0: 7, word1: 8, word2: 9, programKind: 2 }), RangeError);
  assert.deepEqual(packBatchKey({ word0: 7, word1: 8, word2: 9 }), { word0: 7, word1: 8, word2: 9 });
  assert.deepEqual(
    packBatchKey({ word0: 7, word1: 8, word2: 9, programKind: 7 }),
    { word0: 7, word1: 8, word2: 9 },
    'consistent descriptive fields echo the same packed words',
  );
});

test('adversarial: clipSet interning is order-independent for a true FNV-1a collision pair', () => {
  // Rects 102422 and 27973 produce distinct canonical keys whose forward FNV-1a hashes collide.
  const chainI = [{ rect: [102422, 0, 10, 10] }];
  const chainJ = [{ rect: [27973, 0, 10, 10] }];
  const a = createClipSetInterner();
  const aI = a.internClipSet(chainI);
  const aJ = a.internClipSet(chainJ);
  const b = createClipSetInterner();
  const bJ = b.internClipSet(chainJ);
  const bI = b.internClipSet(chainI);
  assert.equal(aI, bI, 'colliding chain I keeps the same id in both intern orders');
  assert.equal(aJ, bJ, 'colliding chain J keeps the same id in both intern orders');
  assert.notEqual(aI, aJ);
  assert.ok(aI > 0 && aJ > 0);
  assert.equal(a.lookup(chainI), aI);
  assert.equal(a.lookup(chainJ), aJ);
});

test('adversarial: SoA duplicate nodeKey rows never share a pool slot', () => {
  const boxes = {
    boxCount: 2, nodeKeys: ['a', 'a'], nodeIds: [1, 2],
    x: [0, 100], y: [0, 0], w: [10, 10], h: [10, 10],
    contentX: [0, 100], contentY: [0, 0], contentW: [10, 10], contentH: [10, 10],
  };
  const soa = readKernelSoa(boxes);

  const objectResolved = resolveSoaMapping(boxes, { a: { instanceSlot: 3 } }, { normalizedSoa: soa });
  assert.equal(objectResolved.entries.length, 2);
  assert.notEqual(
    objectResolved.entries[0].slotIndexInPool,
    objectResolved.entries[1].slotIndexInPool,
    'duplicate nodeKeys must not alias onto the same explicit slot',
  );
  assert.equal(objectResolved.entries[0].overflow, false);
  assert.equal(objectResolved.entries[1].overflow, false);
  assert.equal(objectResolved.entries[0].slotIndexInPool, 3);
  assert.deepEqual(objectResolved.slotReassignments, [
    { nodeKey: 'a', fromSlot: 3, toSlot: objectResolved.entries[1].slotIndexInPool, reason: 'slot-conflict' },
  ]);

  let calls = 0;
  const fnMapping = () => { calls += 1; return calls === 1 ? { instanceSlot: 3, slotId: 30 } : { instanceSlot: 7, slotId: 70 }; };
  const fnResolved = resolveSoaMapping(boxes, fnMapping, { normalizedSoa: soa });
  assert.deepEqual(fnResolved.entries.map((e) => e.slotIndexInPool), [3, 7]);
  assert.deepEqual(fnResolved.entries.map((e) => e.slotId), [30, 70]);
  assert.deepEqual(fnResolved.slotReassignments, [], 'distinct explicit slots need no reassignment');

  let calls2 = 0;
  const fnMapping2 = () => { calls2 += 1; return calls2 === 1 ? { instanceSlot: 3, slotId: 30 } : { instanceSlot: 7, slotId: 70 }; };
  const written = writeSoaBoxesToInstancePool(boxes, fnMapping2);
  assert.equal(written.writtenBoxes, 2, 'both duplicate rows are written to their own slots');
  assert.equal(written.overflowCount, 0);

  const planResult = buildDrawPlanFromSoa(boxes, { a: { instanceSlot: 3 } });
  assert.equal(planResult.stats.instanceCount, 2);
  assert.equal(planResult.slotMap.size, 1, 'nodeKey->slot map keeps only one entry per key by contract');
  assert.equal(new Set(planResult.slotIdToPoolIndex.values()).size, 2);
});

test('adversarial: short nodeKeys column is an explicit error, not a silent undefined', () => {
  assert.throws(
    () => readKernelSoa({
      boxCount: 2, nodeKeys: ['a'], nodeId: [1, 2],
      x: [0, 0], y: [0, 0], w: [1, 1], h: [1, 1],
    }),
    /nodeKeys length .* < boxCount/,
  );
  const ok = readKernelSoa({
    boxCount: 2, nodeKeys: ['a', 'b'], nodeId: [1, 2],
    x: [0, 0], y: [0, 0], w: [1, 1], h: [1, 1],
  });
  assert.deepEqual(ok.nodeKeys, ['a', 'b']);
});

test('adversarial R2: packed words + consistent blendMode hybrid round-trips (P2-1)', () => {
  assert.deepEqual(
    packBatchKey({ word0: 0, word1: 0, word2: 0, blendMode: 'straight-alpha' }),
    { word0: 0, word1: 0, word2: 0 },
  );
  assert.deepEqual(
    packBatchKey({ word0: 0, word1: 0, word2: 0, blendMode: 0 }),
    { word0: 0, word1: 0, word2: 0 },
  );
  assert.deepEqual(
    packBatchKey({ word0: 0, word1: 0, word2: 0, blendMode: 'normal' }),
    { word0: 0, word1: 0, word2: 0 },
    'blendMode aliases normalize to the same state as the packed word',
  );
  assert.equal(normalizeBatchKey({ word0: 8192, word1: 0, word2: 0, blendMode: 'premult-over' }).blendState, 2);
  assert.equal(normalizeBatchKey({ word0: 8192, word1: 0, word2: 0, blendMode: 2 }).blendState, 2);
  assert.throws(
    () => packBatchKey({ word0: 8192, word1: 0, word2: 0, blendMode: 'straight-alpha' }),
    RangeError,
    'inconsistent blendMode still throws',
  );
  assert.throws(
    () => normalizeBatchKey({ word0: 0, word1: 0, word2: 0, blendMode: 'premult-over' }),
    RangeError,
  );
});

test('adversarial R2: plan items deep-snapshot nested caller fields (P2-2)', () => {
  const item = mk({
    id: 'orig', slotId: 1, orderPath: [0],
    passIsland: { kind: 'group', id: 1 }, textureSet: [3, 0],
    renderGroupChain: ['g1'], hostPath: [0],
    clipChain: [{ rect: [0, 0, 10, 10] }],
  });
  item.clipSetId = undefined;
  const plan = buildDrawPlan([item], { clipInterner: createClipSetInterner() });
  const drawCmd = plan.commands.find((c) => c.items && c.kind !== 'barrier');
  item.orderPath.push(99);
  item.textureSet[0] = 999;
  item.passIsland.id = 63;
  item.renderGroupChain.push('x');
  item.clipChain[0].rect[0] = 777;
  item.clipChain.push({ rect: [1, 1, 2, 2] });
  item.hostPath.push(88);
  const snap = drawCmd.items[0];
  assert.deepEqual(snap.orderPath, [0], 'orderPath slice survives caller push');
  assert.deepEqual(snap.textureSet, [3, 0]);
  assert.deepEqual(snap.passIsland, { kind: 'group', id: 1 });
  assert.deepEqual(snap.renderGroupChain, ['g1']);
  assert.deepEqual(snap.clipChain, [{ rect: [0, 0, 10, 10] }], 'clipChain deep copy survives rect/push mutation');
  assert.deepEqual(snap.hostPath, [0]);

  const item2 = mk({
    id: 'second', slotId: 2, orderPath: [1],
    islandChain: [{ kind: 'group', id: 2 }, { kind: 'mask', id: 3 }],
  });
  item2.passIsland = undefined;
  const plan2 = buildDrawPlan([item2]);
  const cmd2 = plan2.commands.find((c) => c.items && c.kind !== 'barrier');
  item2.islandChain[0].id = 99;
  item2.islandChain.push({ kind: 'filter', id: 5 });
  assert.deepEqual(cmd2.items[0].islandChain, [{ kind: 'group', id: 2 }, { kind: 'mask', id: 3 }]);
});

test('adversarial R2: duplicate nodeKey slotCache stabilizes, first row wins (P2-3)', () => {
  const boxes = {
    boxCount: 2, nodeKeys: ['a', 'a'], nodeIds: [1, 2],
    x: [0, 100], y: [0, 0], w: [10, 10], h: [10, 10],
    contentX: [0, 100], contentY: [0, 0], contentW: [10, 10], contentH: [10, 10],
  };
  const soa = readKernelSoa(boxes);
  const slotCache = new Map();
  const r1 = resolveSoaMapping(boxes, null, { normalizedSoa: soa, slotCache });
  const r2 = resolveSoaMapping(boxes, null, { normalizedSoa: soa, slotCache });
  const r3 = resolveSoaMapping(boxes, null, { normalizedSoa: soa, slotCache });
  assert.deepEqual(r1.entries.map((e) => e.slotIndexInPool), [0, 1]);
  assert.deepEqual(r2.entries.map((e) => e.slotIndexInPool), r1.entries.map((e) => e.slotIndexInPool),
    'second resolve with shared cache must not flip duplicate slots');
  assert.deepEqual(r3.entries.map((e) => e.slotIndexInPool), r1.entries.map((e) => e.slotIndexInPool));
  assert.equal(slotCache.get('a'), 0, 'first resolved row wins the cache write');
});

test('adversarial: empty inputs stay empty and extreme scales stay functional', () => {
  const emptyPlan = buildDrawPlan([]);
  assert.deepEqual(emptyPlan.commands, []);
  assert.equal(emptyPlan.stats.drawCalls, 0);
  assert.equal(emptyPlan.stats.instanceCount, 0);

  assert.throws(
    () => buildDrawPlan([{ id: 'e', slotId: 1, orderPath: [0], programFamily: 'vec-a', clipChain: [] }]),
    /clipInterner/,
    'empty clipChain without interner still fails loudly',
  );
  const withInterner = buildDrawPlan(
    [{ id: 'e', slotId: 1, orderPath: [0], programFamily: 'vec-a', clipChain: [] }],
    { clipInterner: createClipSetInterner() },
  );
  assert.equal(withInterner.commands[0].clipSetId, 0);

  const boxes = {
    boxCount: 1, nodeKeys: ['a'], nodeId: [7],
    x: [0], y: [0], w: [10], h: [10], contentX: [0], contentY: [0], contentW: [10], contentH: [10],
  };
  const soa = readKernelSoa(boxes);
  assert.throws(
    () => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxUv: Array(20).fill(0.5) }),
    RangeError,
    'oversized auxUv patch exceeds the tex stride and must throw',
  );
});
