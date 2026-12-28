// Buffer-refresh contract for KernelSoaRenderBridge: kernel SoA typed-array
// views must never be read stale across a wasm memory.grow / buffer swap, must
// never throw after the old buffer is detached (structuredClone transfer), and
// a shrunk frame must never leak stale tail rows from a previous larger frame.
// Pure Node only: mock wasm memory objects + a real WebAssembly.Memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createKernelSoaRenderBridge } from '../../src/render-plan/soa/kernel-soa-bridge.mjs';

const STRIDE12 = 12;
const COLS = ['nodeIds', 'x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH', 'baselineY', 'flags', 'lineCount'];

const ROWS_A = [
  { nodeKey: 'a0', nodeId: 11, x: 100, y: 10, w: 30, h: 40 },
  { nodeKey: 'a1', nodeId: 12, x: 200, y: 20, w: 50, h: 60 },
  { nodeKey: 'a2', nodeId: 13, x: 300, y: 30, w: 70, h: 80 },
];
const ROWS_B = [
  { nodeKey: 'b0', nodeId: 21, x: 900, y: 90, w: 11, h: 12 },
  { nodeKey: 'b1', nodeId: 22, x: 950, y: 95, w: 13, h: 14 },
];

// SoA whose numeric columns are subarrays of ONE shared backing Float32Array,
// mimicking a kernel session that hands out views over a single buffer.
function makeSharedBufferSoa(rows, { capacity = null, countOverride = null, backing = null } = {}) {
  const cap = capacity !== null ? capacity : rows.length;
  const count = countOverride !== null ? countOverride : rows.length;
  const store = backing || new Float32Array(COLS.length * cap);
  const soa = { boxCount: count, stride: STRIDE12, nodeKeys: rows.slice(0, count).map((r) => r.nodeKey) };
  COLS.forEach((name, ci) => {
    soa[name] = store.subarray(ci * cap, ci * cap + count);
  });
  const col = (name) => soa[name];
  rows.forEach((r, i) => {
    col('nodeIds')[i] = r.nodeId;
    col('x')[i] = r.x;
    col('y')[i] = r.y;
    col('w')[i] = r.w;
    col('h')[i] = r.h;
    col('contentX')[i] = r.x + 4;
    col('contentY')[i] = r.y + 4;
    col('contentW')[i] = r.w - 8;
    col('contentH')[i] = r.h - 8;
    col('baselineY')[i] = 14;
    col('flags')[i] = 3;
    col('lineCount')[i] = 1;
  });
  return { soa, backing: store, capacity: cap };
}

function makeRawSoa(memory, rows) {
  const raw = new Float32Array(memory.buffer, 0, rows.length * STRIDE12);
  rows.forEach((r, i) => {
    const p = i * STRIDE12;
    raw[p] = r.nodeId;
    raw[p + 1] = r.x;
    raw[p + 2] = r.y;
    raw[p + 3] = r.w;
    raw[p + 4] = r.h;
    raw[p + 5] = r.x + 4;
    raw[p + 6] = r.y + 4;
    raw[p + 7] = r.w - 8;
    raw[p + 8] = r.h - 8;
    raw[p + 9] = 14;
    raw[p + 10] = 3;
    raw[p + 11] = 1;
  });
  return {
    soa: { boxCount: rows.length, stride: STRIDE12, raw, nodeKeys: rows.map((r) => r.nodeKey) },
    raw,
  };
}

function rectsOf(planResult) {
  return (planResult.drawItems || []).map((it) => [...it.rect]);
}

test('buffer swap: bridge reads NEW buffer data after the old buffer is detached (structuredClone transfer)', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const first = makeSharedBufferSoa(ROWS_A);
  const planA = bridge.commitFrame({ boxesSoA: first.soa });
  assert.deepEqual(rectsOf(planA), ROWS_A.map((r) => [r.x, r.y, r.w, r.h]));
  const oldBuffer = first.backing.buffer;
  assert.equal(bridge._lastKernelBuffer, oldBuffer);

  // Simulate memory.grow + transfer of the old buffer: every view over it detaches.
  structuredClone(oldBuffer, { transfer: [oldBuffer] });
  assert.equal(oldBuffer.byteLength, 0);
  assert.equal(first.soa.x.length, 0, 'old column view must be detached after transfer');

  const second = makeSharedBufferSoa(ROWS_B);
  let planB;
  assert.doesNotThrow(() => { planB = bridge.commitFrame({ boxesSoA: second.soa }); });
  assert.deepEqual(rectsOf(planB), ROWS_B.map((r) => [r.x, r.y, r.w, r.h]), 'must read NEW buffer data, not stale/detached A rows');
  assert.equal(bridge._lastKernelBuffer, second.backing.buffer);
  assert.ok(bridge.bufferRefreshCount >= 1, 'buffer swap must be detected as a refresh');
});

test('buffer swap via update(): stale A views are forgotten and B values reach the pool', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const first = makeSharedBufferSoa(ROWS_A);
  const writtenA = bridge.update(first.soa);
  assert.equal(writtenA.boxCount, 3);
  assert.equal(bridge.getPoolF32()[0], ROWS_A[0].x);

  structuredClone(first.backing.buffer, { transfer: [first.backing.buffer] });
  const second = makeSharedBufferSoa(ROWS_B);
  let writtenB;
  assert.doesNotThrow(() => { writtenB = bridge.update(second.soa); });
  assert.equal(writtenB.boxCount, 2);
  // Slot 0 now holds B row 0 (fresh slot claim order follows the new SoA).
  const pool = bridge.getPoolF32();
  assert.equal(pool[0], ROWS_B[0].x);
  assert.equal(pool[1], ROWS_B[0].y);
});

test('real WebAssembly.Memory grow: zero-copy raw view detaches, re-created view reads new rows', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8, memory });
  const first = makeRawSoa(memory, ROWS_A);
  const planA = bridge.commitFrame({ boxesSoA: first.soa });
  assert.deepEqual(rectsOf(planA), ROWS_A.map((r) => [r.x, r.y, r.w, r.h]));
  const oldBuffer = memory.buffer;

  memory.grow(1);
  assert.notEqual(memory.buffer, oldBuffer);
  assert.equal(first.raw.length, 0, 'pre-grow zero-copy view must be detached (length 0)');

  const second = makeRawSoa(memory, ROWS_B);
  let planB;
  assert.doesNotThrow(() => { planB = bridge.commitFrame({ boxesSoA: second.soa }); });
  assert.deepEqual(rectsOf(planB), ROWS_B.map((r) => [r.x, r.y, r.w, r.h]));
  assert.equal(bridge._lastKernelBuffer, memory.buffer);
});

test('mock memory object: .buffer replaced between calls (simulated grow) is picked up via { memory } provider', () => {
  const first = makeSharedBufferSoa(ROWS_A);
  const mockMemory = { buffer: first.backing.buffer };
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8, memory: mockMemory });
  assert.deepEqual(rectsOf(bridge.commitFrame({ boxesSoA: first.soa })), ROWS_A.map((r) => [r.x, r.y, r.w, r.h]));

  const second = makeSharedBufferSoa(ROWS_B);
  mockMemory.buffer = second.backing.buffer; // memory.grow replaced the buffer
  structuredClone(first.backing.buffer, { transfer: [first.backing.buffer] });
  let planB;
  assert.doesNotThrow(() => { planB = bridge.commitFrame({ boxesSoA: second.soa }); });
  assert.deepEqual(rectsOf(planB), ROWS_B.map((r) => [r.x, r.y, r.w, r.h]));
  assert.equal(bridge._lastKernelBuffer, second.backing.buffer);
});

test('getBuffer provider: re-read every frame, throwing resolver is fail-soft', () => {
  const first = makeSharedBufferSoa(ROWS_A);
  let currentBuffer = first.backing.buffer;
  let explode = false;
  const bridge = createKernelSoaRenderBridge({
    capacitySlots: 8,
    getBuffer: () => {
      if (explode) throw new Error('buffer gone');
      return currentBuffer;
    },
  });
  assert.deepEqual(rectsOf(bridge.commitFrame({ boxesSoA: first.soa })), ROWS_A.map((r) => [r.x, r.y, r.w, r.h]));

  const second = makeSharedBufferSoa(ROWS_B);
  currentBuffer = second.backing.buffer;
  assert.deepEqual(rectsOf(bridge.commitFrame({ boxesSoA: second.soa })), ROWS_B.map((r) => [r.x, r.y, r.w, r.h]));
  assert.equal(bridge._lastKernelBuffer, second.backing.buffer);

  explode = true;
  let planC;
  assert.doesNotThrow(() => { planC = bridge.commitFrame({ boxesSoA: second.soa }); });
  assert.deepEqual(rectsOf(planC), ROWS_B.map((r) => [r.x, r.y, r.w, r.h]), 'throwing resolver must not break the frame');
  assert.ok(bridge.bufferRefreshError instanceof Error);
});

test('detached source with no live replacement: fail-soft empty frame, never throws', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const first = makeSharedBufferSoa(ROWS_A);
  bridge.update(first.soa);
  structuredClone(first.backing.buffer, { transfer: [first.backing.buffer] });
  // Re-submit the SAME (now detached) SoA object: no provider, no fresh view.
  let written;
  assert.doesNotThrow(() => { written = bridge.update(first.soa); });
  assert.equal(written.boxCount, 0);
  assert.equal(written.writtenBoxes, 0);
  let plan;
  assert.doesNotThrow(() => { plan = bridge.commitFrame(); });
  assert.equal(plan.drawItems.length, 0);
});

test('shrink: boxCount 3 -> 1 over the same backing never reads stale tail rows', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const big = makeSharedBufferSoa(ROWS_A);
  assert.equal(bridge.commitFrame({ boxesSoA: big.soa }).drawItems.length, 3);

  // Same backing, shorter views + smaller count: tail values still exist in
  // memory at indices 1..2 but must not be read.
  const small = makeSharedBufferSoa(ROWS_A.slice(0, 1), { capacity: 3, countOverride: 1, backing: big.backing });
  const plan = bridge.commitFrame({ boxesSoA: small.soa });
  assert.equal(plan.drawItems.length, 1);
  assert.deepEqual(rectsOf(plan), [[ROWS_A[0].x, ROWS_A[0].y, ROWS_A[0].w, ROWS_A[0].h]]);
  assert.equal(plan.stats.instanceCount, 1);
  assert.equal(bridge._lastBoxCount, 1);
});

test('shrink with unshrunk long columns: boxCount alone bounds the read (no stale tail)', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const big = makeSharedBufferSoa(ROWS_A);
  bridge.commitFrame({ boxesSoA: big.soa });
  // Kernel forgot to subarray: columns still length 3, only boxCount shrank.
  const shrunkCount = { ...big.soa, boxCount: 1, nodeKeys: big.soa.nodeKeys.slice(0, 1) };
  const plan = bridge.commitFrame({ boxesSoA: shrunkCount });
  assert.equal(plan.drawItems.length, 1);
  assert.deepEqual(rectsOf(plan), [[ROWS_A[0].x, ROWS_A[0].y, ROWS_A[0].w, ROWS_A[0].h]]);
});

test('grow in count over a swapped buffer: larger frame fully read from new buffer', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const first = makeSharedBufferSoa(ROWS_B);
  assert.equal(bridge.commitFrame({ boxesSoA: first.soa }).drawItems.length, 2);
  structuredClone(first.backing.buffer, { transfer: [first.backing.buffer] });
  const second = makeSharedBufferSoa(ROWS_A);
  const plan = bridge.commitFrame({ boxesSoA: second.soa });
  assert.equal(plan.drawItems.length, 3);
  assert.deepEqual(rectsOf(plan), ROWS_A.map((r) => [r.x, r.y, r.w, r.h]));
});

test('plain-array SoA (no typed views) still works and is unaffected by refresh tracking', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const plain = {
    boxCount: 1,
    stride: STRIDE12,
    nodeKeys: ['p0'],
    nodeIds: [41],
    x: [5], y: [6], w: [7], h: [8],
    contentX: [9], contentY: [10], contentW: [11], contentH: [12],
    baselineY: [14], flags: [3], lineCount: [1],
  };
  const plan = bridge.commitFrame({ boxesSoA: plain });
  assert.deepEqual(rectsOf(plan), [[5, 6, 7, 8]]);
});
