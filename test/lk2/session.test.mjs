import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  FLAG_TYPED_STYLE,
  buildDeltaFrame,
  buildDeltaInsertTemplate,
  buildFullFrame,
  compileFullFrame,
  normalizeDeltaOps,
  normalizeFullPayload,
  patchNodeIds,
} from '../../src/lk2/frame.mjs';
import {
  LKO2_MAGIC_BYTES,
  LKO2_STATUS_OK,
  LKO2_STATUS_PROTOCOL_ERROR,
  LKO2_STATUS_RESYNC,
  LKO2_VERSION,
  createResultSoA,
  decodeLko2,
  readResultToSoA,
} from '../../src/lk2/result.mjs';
import {
  Lk2Session,
  Lk2SessionError,
  applyDeltaOps,
  assertTreeKeyPoolDisjoint,
  createEmptyTreeState,
  createLk2Session,
  createLk2SessionFromWasm,
  instantiateLk2Wasm,
  validateWasmExports,
} from '../../src/lk2/session.mjs';
import { requireTypora } from './helpers.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function encodeLko2ForTest({ status = 0, frameId = 1, full = true, boxes = [], lines = [], removed = [], stats = new Array(8).fill(0) }) {
  const w = new ByteWriter(256);
  for (const byte of LKO2_MAGIC_BYTES) w.u8(byte);
  w.u16(LKO2_VERSION);
  w.u8(status);
  w.u32(frameId);
  w.u8(full ? 1 : 0);
  for (const value of stats) w.varint(value);
  if (status !== 0) {
    w.varint(0);
    w.varint(0);
    if (!full) w.varint(0);
    return w.finish().slice();
  }
  if (!full) {
    w.varint(removed.length);
    for (const id of removed) w.varint(id);
  }
  w.varint(boxes.length);
  for (const box of boxes) {
    w.varint(box.id);
    w.u8(box.flags);
    for (const v of box.rect) w.f32(v);
    for (const v of box.content) w.f32(v);
  }
  w.varint(lines.length);
  for (const group of lines) {
    w.varint(group.id);
    w.u32(group.rev || 0);
    w.varint(group.lines.length);
    for (const line of group.lines) {
      w.varint(line.start);
      w.varint(line.end);
      w.f32(line.x);
      w.f32(line.width);
      w.f32(line.baseline);
    }
  }
  return w.finish().slice();
}

function createFakeKernel(respond) {
  const buffer = new ArrayBuffer(128 * 1024);
  const resultAddress = 96 * 1024;
  const events = [];
  let nextAlloc = 1024;
  let callIndex = 0;
  const api = {
    memory: { buffer },
    alloc(len) {
      events.push({ type: 'alloc', len });
      const ptr = nextAlloc;
      nextAlloc += len + 16;
      if (nextAlloc >= resultAddress) throw new Error('fake kernel memory exhausted');
      return ptr;
    },
    kernel_step(ptr, len) {
      const input = new Uint8Array(buffer, ptr, len).slice();
      events.push({ type: 'step', ptr, len, input });
      const out = respond(input, callIndex);
      callIndex += 1;
      new Uint8Array(buffer, resultAddress, out.length).set(out);
      return out.length;
    },
    result_ptr() {
      events.push({ type: 'result_ptr' });
      return resultAddress;
    },
  };
  return { api, events };
}

function parseLightHeader(input) {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  return { kind: input[6], flags: input[7], frameId: view.getUint32(8, true) };
}

function minimalFullPayload(overrides = {}) {
  return {
    frameId: 1,
    flags: FLAG_TYPED_STYLE,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '200px', height: '100px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
    ...overrides,
  };
}

test('wasm export validation, bounded tree_key pool, ownership, and ABI alloc/step/result ordering', () => {
  assert.throws(() => validateWasmExports(null), (error) => error.code === 'WASM_ABI');
  assert.throws(() => validateWasmExports({}), /alloc|kernel_step|result_ptr/);
  assert.throws(() => validateWasmExports({ alloc() {}, kernel_step() {}, result_ptr() {} }), /memory/);
  assert.throws(() => createLk2Session(new Uint8Array([0, 97, 115, 109])), /createLk2SessionFromWasm/);

  const respond = (input) => {
    const { kind, frameId } = parseLightHeader(input);
    if (kind === 0) {
      return encodeLko2ForTest({ frameId, full: true, boxes: [{ id: 1, flags: 3, rect: [0, 0, 10, 20], content: [0, 0, 10, 20] }] });
    }
    return encodeLko2ForTest({ frameId, full: false, boxes: [{ id: 1, flags: 3, rect: [0, 0, 5, 6], content: [0, 0, 5, 6] }] });
  };
  const { api, events } = createFakeKernel(respond);
  const session = createLk2Session(api, { capacity: 8 });
  assert.deepEqual(Array.from(session.poolKeys), ['ir:l2:0', 'ir:l2:1', 'ir:l2:2', 'ir:l2:3', 'ir:l2:4', 'ir:l2:5', 'ir:l2:6', 'ir:l2:7']);
  assert.equal(session.activeTreeKey, 'ir:l2:0');
  assert.equal(session.treeKey, 'ir:l2:0');
  assert.deepEqual(session.ownedTreeKeys(), ['ir:l2:0']);

  const fullPayload = minimalFullPayload({ frameId: 10 });
  const fullSummary = session.sendFull(fullPayload);
  assert.equal(fullSummary.status, 0);
  assert.equal(fullSummary.frameId, 10);
  assert.equal(fullSummary.kind, 'full');
  assert.equal(fullSummary.healed, false);
  assert.deepEqual(fullSummary.attempts, [{ kind: 'full', frameId: 10, status: 0 }]);
  assert.equal(session.soa.boxIds[0], 1);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 10, 20]);
  const expectedFullBytes = buildFullFrame(fullPayload);
  assert.deepEqual(events[1].input, expectedFullBytes, 'session must transmit the exact Full frame bytes');

  const deltaPayload = { frameId: 11, viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] };
  const deltaSummary = session.sendDelta(deltaPayload);
  assert.equal(deltaSummary.status, 0);
  assert.equal(deltaSummary.frameId, 11);
  assert.equal(deltaSummary.kind, 'delta');
  assert.equal(deltaSummary.healed, false);
  assert.deepEqual(deltaSummary.attempts, [{ kind: 'delta', frameId: 11, status: 0 }]);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 5, 6]);
  assert.equal(session.soa.frameStamp, 2);
  const expectedDeltaBytes = buildDeltaFrame({ ...deltaPayload, treeKey: 'ir:l2:0' });
  assert.deepEqual(events[4].input, expectedDeltaBytes, 'session must transmit the exact Delta frame bytes');

  assert.deepEqual(events.map((event) => event.type), ['alloc', 'step', 'result_ptr', 'alloc', 'step', 'result_ptr']);
  assert.equal(events[0].len, expectedFullBytes.length);
  assert.equal(events[3].len, expectedDeltaBytes.length);
  assert.notEqual(events[1].ptr, events[4].ptr, 'each kernel_step must use a fresh alloc pointer');
  assert.equal(events[1].len, expectedFullBytes.length);
  assert.equal(events[4].len, expectedDeltaBytes.length);

  // Pool exhaustion and ownership
  assert.equal(session.acquireTreeKey(), 'ir:l2:1');
  assert.equal(session.activeTreeKey, 'ir:l2:1');
  assert.equal(session.acquireTreeKey('ir:l2:7'), 'ir:l2:7');
  assert.throws(() => session.acquireTreeKey('ir:l2:0'), (error) => error.code === 'TREE_KEY_IN_USE');
  for (let i = 2; i <= 6; i += 1) assert.equal(session.acquireTreeKey(), `ir:l2:${i}`);
  assert.throws(() => session.acquireTreeKey(), (error) => error.code === 'POOL_EXHAUSTED');
  assert.throws(() => session.sendFull({ ...minimalFullPayload(), treeKey: 'other:tree' }), (error) => error.code === 'TREE_KEY_NOT_IN_POOL');
  session.releaseTreeKey('ir:l2:1');
  assert.throws(() => session.sendFull({ ...minimalFullPayload(), treeKey: 'ir:l2:1' }), (error) => error.code === 'TREE_KEY_NOT_OWNED');
  assert.equal(session.acquireTreeKey(), 'ir:l2:1');

  assert.throws(() => assertTreeKeyPoolDisjoint(['ir:l2:0'], ['ir:l2:0']), (error) => error.code === 'TREE_KEY_OVERLAP');
  assert.equal(assertTreeKeyPoolDisjoint(['ir:l2:0'], ['createWasmKernel:tree']), true);
  assert.throws(() => createLk2Session(api, { forbiddenTreeKeys: ['ir:l2:3'] }), (error) => error.code === 'TREE_KEY_OVERLAP');
  const custom = createLk2Session(api, { treeKeys: ['app:a', 'app:b'], treeKey: 'app:b' });
  assert.deepEqual(Array.from(custom.poolKeys), ['app:a', 'app:b']);
  assert.equal(custom.activeTreeKey, 'app:b');
  assert.throws(() => createLk2Session(api, { treeKeys: ['a', 'a'] }), /unique/);
  assert.throws(() => createLk2Session(api, { treeKeys: [] }), /non-empty/);
});

test('fake kernel: non-OK Delta status=2 preserves committed SoA snapshot and marks awaiting_full', () => {
  const respond = (input) => {
    const { kind, frameId } = parseLightHeader(input);
    if (kind === 0) {
      return encodeLko2ForTest({
        frameId,
        full: true,
        stats: [1, 2, 3, 4, 5, 6, 7, 8],
        boxes: [{ id: 1, flags: 3, rect: [0, 0, 10, 20], content: [0, 0, 10, 20] }],
      });
    }
    return encodeLko2ForTest({ status: LKO2_STATUS_PROTOCOL_ERROR, frameId, full: true, stats: new Array(8).fill(0) });
  };
  const { api } = createFakeKernel(respond);
  const session = createLk2Session(api, { capacity: 8 });
  session.sendFull(minimalFullPayload({ frameId: 1 }));
  const soa = session.soa;
  const snapshot = () => ({
    status: soa.status,
    frameId: soa.frameId,
    flags: soa.flags,
    fullSnapshot: soa.fullSnapshot,
    boxCount: soa.boxCount,
    lineGroupCount: soa.lineGroupCount,
    lineCount: soa.lineCount,
    removedCount: soa.removedCount,
    frameStamp: soa.frameStamp,
    boxIds: Array.from(soa.boxIds),
    boxFlags: Array.from(soa.boxFlags),
    boxRect: Array.from(soa.boxRect),
    boxContent: Array.from(soa.boxContent),
    boxDirtyStamp: Array.from(soa.boxDirtyStamp),
    stats: Array.from(soa.stats),
  });
  const committed = snapshot();
  assert.equal(committed.status, 0);
  assert.deepEqual(committed.boxRect.slice(0, 4), [0, 0, 10, 20]);
  assert.deepEqual(committed.stats, [1, 2, 3, 4, 5, 6, 7, 8]);

  let caught = null;
  try {
    session.sendDelta({ frameId: 2, viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Lk2SessionError);
  assert.equal(caught.code, 'PROTOCOL_ERROR');
  assert.equal(caught.status, 2);
  assert.deepEqual(snapshot(), committed);
  assert.throws(() => session.sendDelta({ viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] }), (error) => error.code === 'AWAITING_FULL');
});

test('applyDeltaOps mirrors Rust state machine: monotonic ids, refs, upserts, order, moves, removals, reset', () => {
  const base = normalizeFullPayload({
    viewport: VIEWPORT,
    treeKey: 'state-test',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 1, styleId: 1, textRef: 1, tag: 'div' },
      { id: 3, parentId: 1, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    ],
  }).state;

  let state = applyDeltaOps(base, normalizeDeltaOps([
    { op: 'UpsertStyle', styleId: 2, style: { display: 'flex' } },
    { op: 'UpsertText', textId: 2, bundle: { ...EMPTY_TEXT, text: 'x' } },
    { op: 'InsertNode', record: { id: 4, parentId: 1, order: 2, styleId: 2, textRef: 2, tag: 'span' } },
  ]));
  assert.equal(base.nodes.size, 3, 'applyDeltaOps must not mutate base state');
  assert.equal(base.highWater, 3);
  assert.equal(state.nodes.size, 4);
  assert.equal(state.highWater, 4);
  assert.equal(state.nodes.get(4).tag, 'span');
  assert.equal(state.styles.get(2).display, 'flex');
  assert.equal(state.texts.get(2).text, 'x');

  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([
    { op: 'InsertNode', record: { id: 4, parentId: 1, styleId: 1, textRef: 1, tag: 'div' } },
  ])), (error) => error.code === 'NODE_ID_HIGH_WATER' && /highWater 4/.test(error.message));
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([
    { op: 'RemoveSubtree', nodeId: 2 },
    { op: 'InsertNode', record: { id: 5, parentId: 99, styleId: 1, textRef: 1, tag: 'div' } },
  ])), (error) => error.code === 'STATE_INVALID' && /parent 99/.test(error.message));
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([
    { op: 'RemoveSubtree', nodeId: 2 },
    { op: 'InsertNode', record: { id: 5, parentId: 1, styleId: 99, textRef: 1, tag: 'div' } },
  ])), (error) => error.code === 'STATE_INVALID' && /style_id 99/.test(error.message));
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([
    { op: 'RemoveSubtree', nodeId: 2 },
    { op: 'InsertNode', record: { id: 5, parentId: 1, styleId: 1, textRef: 99, tag: 'div' } },
  ])), (error) => error.code === 'STATE_INVALID' && /text_ref 99/.test(error.message));

  // Upsert immutability against committed state
  const idempotent = applyDeltaOps(state, normalizeDeltaOps([
    { op: 'UpsertStyle', styleId: 1, style: { display: 'block' } },
    { op: 'UpsertText', textId: 1, bundle: EMPTY_TEXT },
  ]));
  assert.equal(idempotent.nodes.size, 4);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([
    { op: 'UpsertStyle', styleId: 1, style: { display: 'grid' } },
  ])), (error) => error.code === 'UPSERT_IMMUTABLE' && /UpsertStyle 1/.test(error.message));
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([
    { op: 'UpsertText', textId: 1, bundle: { ...EMPTY_TEXT, text: 'y' } },
  ])), (error) => error.code === 'UPSERT_IMMUTABLE' && /UpsertText 1/.test(error.message));

  // SetChildrenOrder on a parent and on roots
  const reordered = applyDeltaOps(state, normalizeDeltaOps([{ op: 'SetChildrenOrder', parentId: 1, childIds: [4, 2, 3] }]));
  assert.deepEqual([2, 3, 4].map((id) => reordered.nodes.get(id).order), [1, 2, 0]);
  const rootsOrdered = applyDeltaOps(state, normalizeDeltaOps([
    { op: 'InsertNode', record: { id: 5, parentId: null, order: 5, styleId: 1, textRef: 1, tag: 'div' } },
  ]));
  const rootsSwapped = applyDeltaOps(rootsOrdered, normalizeDeltaOps([
    { op: 'SetChildrenOrder', parentId: null, childIds: [5, 1] },
  ]));
  assert.deepEqual(rootsSwapped.roots, [5, 1]);
  assert.equal(rootsSwapped.nodes.get(5).order, 0);
  assert.equal(rootsSwapped.nodes.get(1).order, 1);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'SetChildrenOrder', parentId: 1, childIds: [2, 3] }])), /expects 3 children/);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'SetChildrenOrder', parentId: 1, childIds: [2, 3, 99] }])), /not a current child/);

  // MoveNode: root moves, ordering, cycle rejection, missing refs
  const moved = applyDeltaOps(state, normalizeDeltaOps([{ op: 'MoveNode', nodeId: 3, parentId: null, order: 7 }]));
  assert.deepEqual(moved.roots, [1, 3]);
  assert.equal(moved.nodes.get(3).parentId, null);
  const nested = applyDeltaOps(state, normalizeDeltaOps([{ op: 'MoveNode', nodeId: 2, parentId: 3, order: 0 }]));
  assert.equal(nested.nodes.get(2).parentId, 3);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'MoveNode', nodeId: 1, parentId: 2, order: 0 }])), (error) => error.code === 'STATE_INVALID' && /cycle/i.test(error.message));
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'MoveNode', nodeId: 99, parentId: null, order: 0 }])), /node 99 does not exist/);

  // SetStyle / SetText / Invalidate references
  const styled = applyDeltaOps(state, normalizeDeltaOps([
    { op: 'SetStyle', nodeId: 2, styleId: 2 },
    { op: 'SetText', nodeId: 2, textRef: 2 },
    { op: 'Invalidate', kind: 2, nodeId: 2 },
  ]));
  assert.equal(styled.nodes.get(2).styleId, 2);
  assert.equal(styled.nodes.get(2).textRef, 2);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'SetStyle', nodeId: 2, styleId: 9 }])), /missing style_id 9/);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'SetText', nodeId: 2, textRef: 9 }])), /missing text_ref 9/);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'Invalidate', kind: 2, nodeId: 99 }])), /Invalidate node 99/);

  // RemoveSubtree removes descendants and keeps highWater as tombstone bound
  const removed = applyDeltaOps(state, normalizeDeltaOps([{ op: 'RemoveSubtree', nodeId: 1 }]));
  assert.equal(removed.nodes.size, 0);
  assert.deepEqual(removed.roots, []);
  assert.equal(removed.highWater, 4);
  assert.throws(() => applyDeltaOps(state, normalizeDeltaOps([{ op: 'RemoveSubtree', nodeId: 99 }])), /does not exist/);

  // Reset-only op clears state and highWater
  const reset = applyDeltaOps(state, [{ op: 0x0b }]);
  assert.equal(reset.nodes.size, 0);
  assert.equal(reset.styles.size, 0);
  assert.equal(reset.highWater, 0);
  assert.throws(() => applyDeltaOps(state, [{ op: 0x0b }, { op: 0x05, nodeId: 1, styleId: 1 }]), /Reset must be the only op/);
  assert.deepEqual(createEmptyTreeState(), { roots: [], styles: new Map(), texts: new Map(), nodes: new Map(), highWater: 0 });
});

test('real wasm: bytes/Module/Instance session creation and minimal Full box geometry into SoA', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  assert.equal(info.wasmBytes.byteLength, info.baseline.wasm.bytes);
  assert.equal(info.wasmSha256, info.baseline.wasm.sha256);
  const module = await WebAssembly.compile(info.wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);

  const exportsObj = await instantiateLk2Wasm(info.wasmBytes);
  for (const name of ['alloc', 'kernel_step', 'result_ptr', 'memory']) assert.ok(exportsObj[name], `export ${name}`);
  const exportsFromModule = await instantiateLk2Wasm(module);
  assert.ok(exportsFromModule.alloc && exportsFromModule.kernel_step && exportsFromModule.result_ptr && exportsFromModule.memory);

  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  assert.ok(session instanceof Lk2Session);
  const summary = session.sendFull(minimalFullPayload({ frameId: 1 }));
  assert.equal(summary.status, LKO2_STATUS_OK);
  assert.equal(summary.frameId, 1);
  assert.equal(summary.flags, 1);
  assert.equal(summary.fullSnapshot, true);
  assert.equal(summary.kind, 'full');
  assert.equal(summary.treeKey, 'ir:l2:0');
  assert.equal(summary.healed, false);
  assert.deepEqual(summary.attempts, [{ kind: 'full', frameId: 1, status: 0 }]);
  assert.equal(summary.boxCount, 1);
  assert.equal(summary.lineGroupCount, 1);
  assert.equal(summary.lineCount, 0);
  assert.equal(summary.removedCount, 0);
  assert.equal(summary.frameStamp, 1);
  for (const field of ['cacheHits', 'cacheMisses', 'invalidatedNodes', 'reflowNodes', 'templateHits', 'templateMisses', 'templateEntries', 'templateBytes']) {
    assert.equal(typeof summary.stats[field], 'number', `stats.${field}`);
  }
  assert.equal(summary.stats.templateEntries, 0);
  assert.equal(summary.stats.templateBytes, 0);
  assert.ok(summary.stats.reflowNodes >= 1);
  assert.deepEqual(Array.from(session.soa.stats), [
    summary.stats.cacheHits, summary.stats.cacheMisses, summary.stats.invalidatedNodes, summary.stats.reflowNodes,
    summary.stats.templateHits, summary.stats.templateMisses, summary.stats.templateEntries, summary.stats.templateBytes,
  ]);

  const soa = session.soa;
  assert.equal(soa.status, 0);
  assert.equal(soa.frameId, 1);
  assert.equal(soa.flags, 1);
  assert.equal(soa.fullSnapshot, true);
  assert.equal(soa.boxCount, 1);
  assert.equal(soa.lineGroupCount, 1);
  assert.equal(soa.lineCount, 0);
  assert.equal(soa.boxIds[0], 1);
  assert.equal(soa.boxFlags[0], 3);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 200, 100]);
  assert.deepEqual(Array.from(soa.boxContent.slice(0, 4)), [0, 0, 200, 100]);
  assert.equal(soa.boxDirtyStamp[0], 1);
  assert.equal(soa.lineNodeIds[0], 1);
  assert.equal(soa.lineNodeRev[0], 0);
  assert.equal(soa.nodeLineOffset[0], 0);
  assert.equal(soa.nodeLineCount[0], 0);
  assert.equal(soa.lineDirtyStamp[0], 1);

  const sessionFromModule = createLk2Session(module, { capacity: 8 });
  const fromModuleSummary = sessionFromModule.sendFull(minimalFullPayload({ frameId: 2, treeKey: 'ir:l2:0' }));
  assert.equal(fromModuleSummary.status, 0);
  assert.equal(sessionFromModule.soa.boxIds[0], 1);

  const sessionFromInstance = createLk2Session(new WebAssembly.Instance(module, {}), { capacity: 8 });
  const fromInstanceSummary = sessionFromInstance.sendFull(minimalFullPayload({ frameId: 3 }));
  assert.equal(fromInstanceSummary.status, 0);
  assert.equal(sessionFromInstance.soa.boxIds[0], 1);
});

test('real wasm: complex Full + SetChildrenOrder/MoveNode/RemoveSubtree update mapped SoA slots', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  const full = session.sendFull({
    frameId: 10,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [
      { id: 1, style: { display: 'block', width: '300px', height: '200px', paddingTop: '10px', paddingRight: '10px', paddingBottom: '10px', paddingLeft: '10px', boxSizing: 'content-box' } },
      { id: 2, style: { display: 'block', width: '100px', height: '40px' } },
      { id: 3, style: { display: 'block', width: '50%', height: '20px' } },
    ],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 1, styleId: 2, textRef: 1, tag: 'div' },
      { id: 3, parentId: 1, order: 0, styleId: 3, textRef: 1, tag: 'div' },
    ],
  });
  assert.equal(full.status, 0);
  assert.equal(full.boxCount, 3);
  assert.equal(full.lineGroupCount, 3);
  assert.equal(soa.boxIds[0], 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 320, 220]);
  assert.deepEqual(Array.from(soa.boxContent.slice(0, 4)), [10, 10, 300, 200]);
  assert.equal(soa.boxIds[1], 2);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [10, 30, 100, 40]);
  assert.equal(soa.boxIds[2], 3);
  assert.deepEqual(Array.from(soa.boxRect.slice(8, 12)), [10, 10, 150, 20]);

  // Reorder children of parent 1: [2, 3] puts node 2 first.
  const order = session.sendDelta({
    frameId: 11,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    ops: [{ op: 'SetChildrenOrder', parentId: 1, childIds: [2, 3] }],
  });
  assert.equal(order.status, 0);
  assert.equal(order.fullSnapshot, false);
  assert.equal(order.boxCount, 2);
  assert.equal(order.boxDirtyStamp, undefined);
  assert.equal(soa.boxIds[1], 2);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [10, 10, 100, 40]);
  assert.equal(soa.boxIds[2], 3);
  assert.deepEqual(Array.from(soa.boxRect.slice(8, 12)), [10, 50, 150, 20]);

  // Move node 2 after node 3 (order 2 > node 3 order 1) inside parent 1: order flips back.
  const move = session.sendDelta({
    frameId: 12,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    ops: [{ op: 'MoveNode', nodeId: 2, parentId: 1, order: 2 }],
  });
  assert.equal(move.status, 0);
  assert.ok(move.boxCount >= 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [10, 30, 100, 40]);
  assert.deepEqual(Array.from(soa.boxRect.slice(8, 12)), [10, 10, 150, 20]);

  // Remove node 2: returns removed id + mapped slot, box arrays untouched.
  const removed = session.sendDelta({
    frameId: 13,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    ops: [{ op: 'RemoveSubtree', nodeId: 2 }],
  });
  assert.equal(removed.status, 0);
  assert.equal(removed.removedCount, 1);
  assert.equal(removed.boxCount, 0);
  assert.equal(soa.removedIds[0], 2);
  assert.equal(soa.removedSlots[0], 1);
  assert.equal(soa.removedCount, 1);
  assert.equal(soa.boxDirtyStamp[1], 3);
});

test('real wasm: Delta SetStyle, InsertNode, SetText line SoA, and SetViewport/fallback viewport', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  const full = session.sendFull(minimalFullPayload({ frameId: 20 }));
  assert.equal(full.status, 0);

  const restyled = session.sendDelta({
    frameId: 21,
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertStyle', styleId: 2, style: { display: 'block', width: '150px', height: '100px' } },
      { op: 'SetStyle', nodeId: 1, styleId: 2 },
    ],
  });
  assert.equal(restyled.status, 0);
  assert.equal(restyled.boxCount, 1);
  assert.equal(restyled.lineGroupCount, 0);
  assert.equal(restyled.frameId, 21);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 150, 100]);
  assert.equal(soa.boxIds[1], 0, 'untouched slot stays empty');

  const inserted = session.sendDelta({
    frameId: 22,
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertStyle', styleId: 3, style: { display: 'block', width: '60px', height: '40px' } },
      { op: 'InsertNode', record: { id: 2, parentId: 1, order: 0, styleId: 3, textRef: 1, tag: 'div' } },
    ],
  });
  assert.equal(inserted.status, 0);
  assert.equal(inserted.boxCount, 1);
  assert.equal(inserted.removedCount, 0);
  assert.equal(soa.boxIds[0], 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 150, 100]);
  assert.equal(soa.boxIds[1], 2);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [0, 0, 60, 40]);
  assert.deepEqual(Array.from(soa.boxContent.slice(4, 8)), [0, 0, 60, 40]);

  const textBundle = {
    text: 'HELLO',
    inline: [{
      kind: 'text', width: 50, ascent: 14, descent: 4, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20,
      text: 'HELLO', textOffset: 0, advances: [10, 10, 10, 10, 10], advanceOnly: false, naturalLineHeight: 20,
    }],
    textMetrics: { width: 50, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
    fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
    metricsRev: 1,
  };
  const texted = session.sendDelta({
    frameId: 23,
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertText', textId: 2, bundle: textBundle },
      { op: 'SetText', nodeId: 2, textRef: 2 },
    ],
  });
  assert.equal(texted.status, 0);
  assert.equal(texted.boxCount, 0);
  assert.equal(texted.lineGroupCount, 1);
  assert.equal(texted.lineCount, 1);
  assert.equal(soa.lineNodeIds[1], 2);
  assert.equal(soa.nodeLineCount[1], 1);
  assert.equal(soa.nodeLineOffset[1], 0);
  assert.equal(soa.lineStart[0], 0);
  assert.equal(soa.lineEnd[0], 5);
  assert.equal(soa.lineX[0], 0);
  assert.equal(soa.lineWidth[0], 50);
  assert.equal(soa.lineBaseline[0], 14);

  // SetViewport + percentage root; subsequent delta without viewport inherits the last viewport.
  const session2 = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa2 = session2.soa;
  const pctFull = session2.sendFull({
    frameId: 30,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '50%', height: '10%' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(pctFull.status, 0);
  assert.deepEqual(Array.from(soa2.boxRect.slice(0, 4)), [0, 0, 400, 60]);

  const vpDelta = session2.sendDelta({
    frameId: 31,
    ops: [{ op: 'SetViewport', viewport: { width: 400, height: 300, dpr: 2 } }],
  });
  assert.equal(vpDelta.status, 0);
  assert.equal(vpDelta.boxCount, 1);
  assert.deepEqual(Array.from(soa2.boxRect.slice(0, 4)), [0, 0, 200, 30]);

  const fallbackVpDelta = session2.sendDelta({
    frameId: 32,
    ops: [
      { op: 'UpsertStyle', styleId: 2, style: { display: 'block', width: '25%', height: '10%' } },
      { op: 'SetStyle', nodeId: 1, styleId: 2 },
    ],
  });
  assert.equal(fallbackVpDelta.status, 0);
  assert.equal(fallbackVpDelta.boxCount, 1);
  assert.deepEqual(Array.from(soa2.boxRect.slice(0, 4)), [0, 0, 100, 30]);
});

test('real wasm: intrinsic, firstLine, transformCB Full matches decodeLko2 object mode and DataView SoA', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const payload = {
    frameId: 77,
    viewport: { width: 400, height: 300, dpr: 1 },
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [
      { id: 1, style: { display: 'block', width: '300px', fontFamily: 'sans-serif', fontSize: '14px', lineHeight: '20px' } },
      { id: 2, style: { display: 'inline-block', verticalAlign: 'top' } },
      { id: 3, style: { display: 'block', fontFamily: 'sans-serif', fontSize: '20px', lineHeight: '24px' } },
    ],
    texts: [
      { id: 1, bundle: EMPTY_TEXT },
      {
        id: 2,
        bundle: {
          text: 'Hi',
          inline: [{
            kind: 'text', width: 24, ascent: 16, descent: 4, strutAscent: 16, lineAscent: 16, lineBoxHeight: 24,
            text: 'Hi', textOffset: 0, advances: [12, 12], advanceOnly: false, naturalLineHeight: 24,
          }],
          textMetrics: { width: 24, ascent: 16, descent: 4, normalLineHeight: 24, xHeight: 8, strutAscent: 16, lineAscent: 16, lineBoxHeight: 24 },
          fontMetrics: { ascent: 16, descent: 4, strutAscent: 16, normalLineHeight: 24, lineAscent: 16, lineBoxHeight: 24, primaryNormalLineHeight: 24, primaryLineAscent: 16 },
          metricsRev: 2,
        },
      },
    ],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'span', intrinsic: [40, 20] },
      {
        id: 3, parentId: 1, order: 1, styleId: 3, textRef: 2, tag: 'div',
        firstLine: { styleId: 3, fontMetrics: { ascent: 16, descent: 4, strutAscent: 16, normalLineHeight: 24, lineAscent: 16, lineBoxHeight: 24, primaryNormalLineHeight: 24, primaryLineAscent: 16 } },
        transformContainingBlock: true,
      },
    ],
  };
  const frame = buildFullFrame(payload);
  const { instance } = await WebAssembly.instantiate(info.wasmBytes, {});
  const api = instance.exports;
  const pointer = api.alloc(frame.length);
  new Uint8Array(api.memory.buffer, pointer, frame.length).set(frame);
  const outLength = api.kernel_step(pointer, frame.length);
  assert.ok(outLength > 0);
  const outBytes = new Uint8Array(api.memory.buffer, api.result_ptr(), outLength).slice();

  const decoded = decodeLko2(outBytes, { expectedFrameId: 77 });
  assert.equal(decoded.status, 0);
  assert.equal(decoded.frameId, 77);
  assert.equal(decoded.fullSnapshot, true);
  assert.equal(decoded.boxCount, 3);
  assert.equal(decoded.lineGroupCount, 3);
  assert.equal(decoded.lineCount, 1);
  assert.deepEqual(decoded.boxes.map((box) => box.id), [1, 2, 3]);
  assert.deepEqual(decoded.boxes[0], { id: 1, flags: 3, rect: [0, 0, 300, 44], content: [0, 0, 300, 44] });
  assert.deepEqual(decoded.boxes[1], { id: 2, flags: 3, rect: [0, 0, 40, 20], content: [0, 0, 40, 20] });
  assert.deepEqual(decoded.boxes[2], { id: 3, flags: 3, rect: [0, 20, 300, 24], content: [0, 20, 300, 24] });
  assert.deepEqual(decoded.lines[2], { id: 3, rev: 0, lines: [{ start: 0, end: 2, x: 0, width: 24, baseline: 36 }] });

  const idToSlot = new Uint32Array(5);
  for (let id = 1; id <= 4; id += 1) idToSlot[id] = id;
  const soa = createResultSoA({ capacity: 4, lineCapacity: 8, idToSlot });
  const summary = readResultToSoA(outBytes, soa, { expectedFrameId: 77 });
  assert.equal(summary.boxCount, decoded.boxCount);
  assert.equal(summary.lineGroupCount, decoded.lineGroupCount);
  assert.equal(summary.lineCount, decoded.lineCount);
  assert.equal(summary.frameId, decoded.frameId);
  assert.deepEqual(summary.stats, decoded.stats);
  for (const box of decoded.boxes) {
    const slot = idToSlot[box.id] - 1;
    assert.equal(soa.boxIds[slot], box.id);
    assert.equal(soa.boxFlags[slot], box.flags);
    assert.deepEqual(Array.from(soa.boxRect.slice(slot * 4, slot * 4 + 4)), box.rect);
    assert.deepEqual(Array.from(soa.boxContent.slice(slot * 4, slot * 4 + 4)), box.content);
  }
  for (const group of decoded.lines) {
    const slot = idToSlot[group.id] - 1;
    assert.equal(soa.lineNodeIds[slot], group.id);
    assert.equal(soa.lineNodeRev[slot], group.rev);
    assert.equal(soa.nodeLineCount[slot], group.lines.length);
    const offset = soa.nodeLineOffset[slot];
    for (let i = 0; i < group.lines.length; i += 1) {
      const line = group.lines[i];
      assert.equal(soa.lineStart[offset + i], line.start);
      assert.equal(soa.lineEnd[offset + i], line.end);
      assert.equal(soa.lineX[offset + i], line.x);
      assert.equal(soa.lineWidth[offset + i], line.width);
      assert.equal(soa.lineBaseline[offset + i], line.baseline);
    }
  }
});

test('real wasm: status=1 resync on fresh delta self-heals with one Full retry', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const key = session.acquireTreeKey();
  assert.equal(key, 'ir:l2:1');

  // Direct evidence: Delta without a session returns status=1 resync with empty sections.
  const emptyDelta = buildDeltaFrame({ frameId: 500, viewport: VIEWPORT, treeKey: key, ops: [] });
  const raw = session.rawStep(emptyDelta, { soa: session.soa });
  assert.equal(raw.header.kind, 1);
  assert.equal(raw.result.status, LKO2_STATUS_RESYNC);
  assert.equal(raw.result.boxCount, 0);
  assert.equal(raw.result.lineGroupCount, 0);
  assert.equal(raw.result.lineCount, 0);
  assert.equal(raw.result.removedCount, 0);

  const healed = session.sendDelta({
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertStyle', styleId: 1, style: { display: 'block', width: '120px', height: '30px' } },
      { op: 'UpsertText', textId: 1, bundle: EMPTY_TEXT },
      { op: 'InsertNode', record: { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' } },
    ],
  });
  assert.equal(healed.status, 0);
  assert.equal(healed.healed, true);
  assert.equal(healed.kind, 'delta');
  assert.equal(healed.treeKey, key);
  assert.equal(healed.attempts.length, 2);
  assert.equal(healed.attempts[0].kind, 'delta');
  assert.equal(healed.attempts[0].status, LKO2_STATUS_RESYNC);
  assert.equal(healed.attempts[1].kind, 'full');
  assert.equal(healed.attempts[1].status, 0);
  assert.equal(healed.attempts[1].heal, true);
  assert.equal(healed.frameId, healed.attempts[1].frameId);
  assert.equal(healed.fullSnapshot, true);
  assert.equal(healed.boxCount, 1);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 120, 30]);

  const next = session.sendDelta({
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertStyle', styleId: 2, style: { display: 'block', width: '80px', height: '30px' } },
      { op: 'SetStyle', nodeId: 1, styleId: 2 },
    ],
  });
  assert.equal(next.status, 0);
  assert.equal(next.healed, false);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 80, 30]);
});

test('real wasm: protocol error (status=2) throws, marks awaiting_full, and Full self-heals', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  const full = session.sendFull({
    frameId: 1,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '100px', height: '100px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  assert.equal(full.status, 0);
  assert.equal(full.boxCount, 2);

  // Out-of-band raw Step removes node 2 from the wasm session while local bookkeeping still has it.
  const rawRemove = buildDeltaFrame({ frameId: 900, viewport: VIEWPORT, treeKey: 'ir:l2:0', ops: [{ op: 'RemoveSubtree', nodeId: 2 }] });
  const rawRemoved = session.rawStep(rawRemove, { soa });
  assert.equal(rawRemoved.result.status, 0);
  assert.equal(rawRemoved.result.removedCount, 1);

  const badFrame = buildDeltaFrame({
    frameId: 901, viewport: VIEWPORT, treeKey: 'ir:l2:0',
    ops: [{ op: 'SetStyle', nodeId: 2, styleId: 1 }],
  });
  const rawBad = session.rawStep(badFrame, { soa });
  assert.equal(rawBad.result.status, LKO2_STATUS_PROTOCOL_ERROR);
  assert.equal(rawBad.result.fullSnapshot, true);
  assert.equal(rawBad.result.boxCount, 0);
  assert.equal(rawBad.result.lineCount, 0);

  let caught = null;
  try {
    session.sendDelta({
      viewport: VIEWPORT,
      ops: [{ op: 'SetStyle', nodeId: 2, styleId: 1 }],
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Lk2SessionError);
  assert.equal(caught.code, 'PROTOCOL_ERROR');
  assert.equal(caught.status, 2);
  assert.equal(caught.attempts.length, 1);
  assert.equal(caught.attempts[0].status, 2);
  assert.match(caught.message, /status=2.*protocol_error|protocol_error/i);

  assert.throws(() => session.sendDelta({ viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] }), (error) => error.code === 'AWAITING_FULL');

  const healed = session.sendFull({
    frameId: 50,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '99px', height: '88px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(healed.status, 0);
  assert.equal(healed.boxCount, 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 99, 88]);

  const after = session.sendDelta({
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertStyle', styleId: 2, style: { display: 'block', width: '44px', height: '22px' } },
      { op: 'SetStyle', nodeId: 1, styleId: 2 },
    ],
  });
  assert.equal(after.status, 0);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 44, 22]);
});

test('real wasm: Reset clears tables/highWater, blocks Delta until Full, and allows low NodeIds again', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  session.sendFull({
    frameId: 1,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '50px', height: '50px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  const reset = session.sendReset();
  assert.equal(reset.status, 0);
  assert.equal(reset.fullSnapshot, false);
  assert.equal(reset.boxCount, 0);
  assert.equal(reset.lineGroupCount, 0);
  assert.deepEqual(reset.attempts, [{ kind: 'delta', frameId: reset.frameId, status: 0 }]);

  assert.throws(() => session.sendDelta({ viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] }), (error) => error.code === 'AWAITING_FULL');

  const fullAgain = session.sendFull({
    frameId: 10,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '70px', height: '30px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(fullAgain.status, 0);
  assert.equal(fullAgain.boxCount, 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 70, 30]);

  // Reset on a fresh key (no prior session) also returns status 0 and awaits Full.
  const freshKey = session.acquireTreeKey();
  const freshReset = session.sendReset(freshKey, { viewport: VIEWPORT });
  assert.equal(freshReset.status, 0);
});

test('real wasm: NodeId monotonic highWater rules for Delta InsertNode and Full replacement', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 16 });
  const soa = session.soa;
  const full = session.sendFull({
    frameId: 1,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [10],
    styles: [{ id: 1, style: { display: 'block', width: '100px', height: '100px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 10, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(full.status, 0);
  assert.equal(soa.boxIds[9], 10);
  assert.deepEqual(Array.from(soa.boxRect.slice(36, 40)), [0, 0, 100, 100]);

  assert.throws(() => session.sendDelta({
    viewport: VIEWPORT,
    ops: [{ op: 'InsertNode', record: { id: 9, parentId: 10, order: 0, styleId: 1, textRef: 1, tag: 'div' } }],
  }), (error) => error.code === 'NODE_ID_HIGH_WATER' && /highWater 10/.test(error.message));

  const inserted = session.sendDelta({
    frameId: 2,
    viewport: VIEWPORT,
    ops: [{ op: 'InsertNode', record: { id: 11, parentId: 10, order: 0, styleId: 1, textRef: 1, tag: 'div' } }],
  });
  assert.equal(inserted.status, 0);
  assert.equal(soa.boxIds[10], 11);

  // Full may reuse live NodeId 10 but must reject a brand-new id <= previous highWater (11).
  assert.throws(() => session.sendFull({
    frameId: 3,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [10, 5],
    styles: [{ id: 1, style: { display: 'block', width: '100px', height: '100px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 10, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 5, parentId: null, order: 1, styleId: 1, textRef: 1, tag: 'div' },
    ],
  }), (error) => error.code === 'NODE_ID_HIGH_WATER' && /NodeId 5/.test(error.message));

  const replaced = session.sendFull({
    frameId: 4,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [10, 12],
    styles: [{ id: 1, style: { display: 'block', width: '120px', height: '100px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 10, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 12, parentId: null, order: 1, styleId: 1, textRef: 1, tag: 'div', intrinsic: [30, 10] },
    ],
  });
  assert.equal(replaced.status, 0);
  assert.equal(replaced.boxCount, 2);
  assert.equal(soa.boxIds[9], 10);
  assert.equal(soa.boxIds[11], 12);
  assert.equal(soa.boxRect[36], 0);
  assert.equal(soa.boxRect[38], 120);

  const nextInsert = session.sendDelta({
    frameId: 5,
    viewport: VIEWPORT,
    ops: [{ op: 'InsertNode', record: { id: 13, parentId: 10, order: 0, styleId: 1, textRef: 1, tag: 'div' } }],
  });
  assert.equal(nextInsert.status, 0);
  assert.equal(soa.boxIds[12], 13);
});

test('real wasm: UpsertStyle/UpsertText idempotency vs content immutability', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  session.sendFull(minimalFullPayload({ frameId: 1 }));
  const style1 = { display: 'block', width: '200px', height: '100px' };

  const sameStyle = session.sendDelta({
    frameId: 2,
    viewport: VIEWPORT,
    ops: [{ op: 'UpsertStyle', styleId: 1, style: style1 }],
  });
  assert.equal(sameStyle.status, 0);
  assert.equal(sameStyle.boxCount, 0);

  assert.throws(() => session.sendDelta({
    viewport: VIEWPORT,
    ops: [{ op: 'UpsertStyle', styleId: 1, style: { display: 'block', width: '201px', height: '100px' } }],
  }), (error) => error.code === 'UPSERT_IMMUTABLE' && /UpsertStyle 1/.test(error.message));

  const sameText = session.sendDelta({
    frameId: 3,
    viewport: VIEWPORT,
    ops: [{ op: 'UpsertText', textId: 1, bundle: EMPTY_TEXT }],
  });
  assert.equal(sameText.status, 0);
  assert.throws(() => session.sendDelta({
    viewport: VIEWPORT,
    ops: [{ op: 'UpsertText', textId: 1, bundle: { ...EMPTY_TEXT, text: 'x' } }],
  }), (error) => error.code === 'UPSERT_IMMUTABLE' && /UpsertText 1/.test(error.message));

  const chained = session.sendDelta({
    frameId: 4,
    viewport: VIEWPORT,
    ops: [
      { op: 'UpsertStyle', styleId: 2, style: { display: 'block', width: '180px', height: '100px' } },
      { op: 'SetStyle', nodeId: 1, styleId: 2 },
    ],
  });
  assert.equal(chained.status, 0);
  assert.equal(chained.boxCount, 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 180, 100]);
});

test('real wasm: 5-byte slot patched InsertNode template executes against the kernel', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  const full = session.sendFull({
    frameId: 1,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [
      { id: 1, style: { display: 'block', width: '200px', height: '100px' } },
      { id: 2, style: { display: 'block', width: '50px', height: '30px' } },
    ],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(full.status, 0);

  const tpl = buildDeltaInsertTemplate({
    frameId: 77,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    nodes: [{ parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' }],
  });
  const patched = tpl.bytes.slice();
  patchNodeIds(patched, 2, tpl.slots);
  const raw = session.rawStep(patched, { soa });
  assert.equal(raw.header.frameId, 77);
  assert.equal(raw.result.status, 0);
  assert.equal(raw.result.boxCount, 1);
  assert.equal(raw.result.frameId, 77);
  assert.equal(soa.boxIds[0], 1);
  assert.equal(soa.boxIds[1], 2);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [0, 0, 50, 30]);

  // Local-parent chain template: root 4 with child 5 patched from parentLocalIndex=0.
  const chain = buildDeltaInsertTemplate({
    frameId: 78,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    nodes: [
      { parentLocalIndex: null, order: 5, styleId: 1, textRef: 1, tag: 'div' },
      { parentLocalIndex: 0, order: 0, styleId: 2, textRef: 1, tag: 'div' },
    ],
  });
  const chainPatched = chain.bytes.slice();
  patchNodeIds(chainPatched, 4, chain.slots);
  const chainRaw = session.rawStep(chainPatched, { soa });
  assert.equal(chainRaw.result.status, 0);
  assert.equal(chainRaw.result.boxCount, 2);
  assert.equal(soa.boxIds[3], 4);
  assert.equal(soa.boxIds[4], 5);
  assert.equal(soa.removedCount, 0);
});

test('real wasm: reused pool slot auto-Resets before Full and normalizes new low NodeIds', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8, poolSize: 2 });
  const soa = session.soa;
  const step = () => ({
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '61px', height: '31px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  const first = session.sendFull(step());
  assert.equal(first.status, 0);
  assert.equal(first.boxCount, 2);
  session.releaseTreeKey('ir:l2:0');
  assert.equal(session.activeTreeKey, null);
  assert.equal(session.acquireTreeKey('ir:l2:0'), 'ir:l2:0');
  const reused = session.sendFull(step());
  assert.equal(reused.status, 0);
  assert.equal(reused.boxCount, 2);
  assert.deepEqual(reused.attempts.map((attempt) => attempt.kind), ['reset', 'full']);
  assert.equal(reused.attempts[0].status, 0);
  assert.equal(reused.attempts[1].status, 0);
  assert.equal(soa.boxIds[0], 1);
  assert.equal(soa.boxIds[1], 2);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 61, 31]);

  // release({ reset: true }) sends Reset eagerly.
  session.releaseTreeKey('ir:l2:0', { reset: true });
  assert.equal(session.acquireTreeKey('ir:l2:0'), 'ir:l2:0');
  const third = session.sendFull({ ...step(), frameId: 99 });
  assert.equal(third.status, 0);
  assert.deepEqual(third.attempts.map((attempt) => attempt.kind), ['full']);
});

test('real wasm: typed styles with non-string font/extra values and large feature integers hash like Rust (P2-1)', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const styles = [
    { display: 'block', fontWeight: 700 },
    { display: 'block', fontSize: 14 },
    { display: 'block', letterSpacing: 2 },
    { display: 'block', fontKerning: true },
    { display: 'block', lang: 5 },
    { display: 'block', writingMode: 1 },
    { display: 'block', fontWeight: null },
    { display: 'block', fontFamily: 42, fontStyle: false },
    { display: 'block', fontFeatureSettings: '"tnum" 9007199254740993' },
    { display: 'block', fontFeatureSettings: '"tnum" 9223372036854775807' },
    { display: 'block', fontFeatureSettings: '"tnum" -9223372036854775808' },
    { display: 'block', fontFeatureSettings: '"tnum" 9223372036854775808' },
    { display: 'block', fontFeatureSettings: '"tnum" 007' },
    { display: 'block', fontWeight: '700' },
  ];
  let frameId = 100;
  for (const style of styles) {
    const label = JSON.stringify(style);
    const summary = session.sendFull({
      frameId: frameId++,
      viewport: VIEWPORT,
      treeKey: 'ir:l2:0',
      roots: [1],
      styles: [{ id: 1, style }],
      texts: [{ id: 1, bundle: EMPTY_TEXT }],
      nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
    });
    assert.equal(summary.status, LKO2_STATUS_OK, `typed style must be accepted by kernel: ${label}`);
    assert.equal(summary.boxCount, 1, `box output for ${label}`);
    assert.equal(summary.healed, false);
  }
});

test('real wasm: non-OK result frames never mutate committed session.soa (P2-2)', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 8 });
  const soa = session.soa;
  const snapshotSoA = () => ({
    status: soa.status,
    frameId: soa.frameId,
    flags: soa.flags,
    fullSnapshot: soa.fullSnapshot,
    boxCount: soa.boxCount,
    lineGroupCount: soa.lineGroupCount,
    lineCount: soa.lineCount,
    removedCount: soa.removedCount,
    frameStamp: soa.frameStamp,
    boxIds: Array.from(soa.boxIds),
    boxFlags: Array.from(soa.boxFlags),
    boxRect: Array.from(soa.boxRect),
    boxContent: Array.from(soa.boxContent),
    boxDirtyStamp: Array.from(soa.boxDirtyStamp),
    lineNodeIds: Array.from(soa.lineNodeIds),
    lineNodeRev: Array.from(soa.lineNodeRev),
    lineDirtyStamp: Array.from(soa.lineDirtyStamp),
    nodeLineOffset: Array.from(soa.nodeLineOffset),
    nodeLineCount: Array.from(soa.nodeLineCount),
    lineStart: Array.from(soa.lineStart),
    lineEnd: Array.from(soa.lineEnd),
    lineX: Array.from(soa.lineX),
    lineWidth: Array.from(soa.lineWidth),
    lineBaseline: Array.from(soa.lineBaseline),
    removedIds: Array.from(soa.removedIds),
    removedSlots: Array.from(soa.removedSlots),
    stats: Array.from(soa.stats),
  });

  const full = session.sendFull(minimalFullPayload({ frameId: 1 }));
  assert.equal(full.status, 0);
  const committed = snapshotSoA();
  assert.equal(committed.status, 0);
  assert.equal(committed.boxCount, 1);
  assert.deepEqual(committed.boxRect.slice(0, 4), [0, 0, 200, 100]);
  assert.deepEqual(committed.stats, [
    full.stats.cacheHits, full.stats.cacheMisses, full.stats.invalidatedNodes, full.stats.reflowNodes,
    full.stats.templateHits, full.stats.templateMisses, full.stats.templateEntries, full.stats.templateBytes,
  ]);

  // Inline Element node_id 999 is absent from wasm id_to_slot; validate_slot_refs rolls back and returns status=2.
  let caught = null;
  try {
    session.sendDelta({
      frameId: 2,
      viewport: VIEWPORT,
      ops: [
        { op: 'UpsertText', textId: 2, bundle: { ...EMPTY_TEXT, inline: [{ kind: 'element', nodeId: 999 }] } },
        { op: 'SetText', nodeId: 1, textRef: 2 },
      ],
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Lk2SessionError);
  assert.equal(caught.code, 'PROTOCOL_ERROR');
  assert.equal(caught.status, 2);
  assert.equal(caught.attempts.length, 1);
  assert.equal(caught.attempts[0].status, 2);
  assert.deepEqual(snapshotSoA(), committed, 'failed status=2 frame must leave committed SoA snapshot untouched');

  assert.throws(() => session.sendDelta({ viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 1, styleId: 1 }] }), (error) => error.code === 'AWAITING_FULL');

  const healed = session.sendFull({
    frameId: 50,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '99px', height: '88px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(healed.status, 0);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), [0, 0, 99, 88]);
  assert.equal(soa.status, 0);
  assert.equal(soa.boxCount, 1);
});

test('real wasm: custom sparse idToSlot mapping writes boxes to mapped slots', async (t) => {
  const info = requireTypora(t);
  if (!info) return;
  const idToSlot = new Uint32Array(101);
  idToSlot[100] = 2; // slot 1
  const soa = createResultSoA({ capacity: 4, lineCapacity: 8, idToSlot });
  const session = await createLk2SessionFromWasm(info.wasmBytes, { soa });
  const summary = session.sendFull({
    frameId: 1,
    viewport: VIEWPORT,
    treeKey: 'ir:l2:0',
    roots: [100],
    styles: [{ id: 1, style: { display: 'block', width: '33px', height: '22px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 100, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.equal(summary.status, 0);
  assert.equal(summary.boxCount, 1);
  assert.equal(soa.boxIds[1], 100);
  assert.equal(soa.boxIds[0], 0);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [0, 0, 33, 22]);
  assert.equal(soa.boxDirtyStamp[1], 1);
  assert.equal(soa.boxDirtyStamp[0], 0);
});
