import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  LKO2_MAGIC_BYTES,
  LKO2_STATUS_OK,
  LKO2_STATUS_PROTOCOL_ERROR,
  LKO2_STATUS_RESYNC,
  LKO2_VERSION,
  Lko2DecodeError,
  RESULT_STATS_FIELDS,
  createResultSoA,
  decodeLko2,
  peekLko2Header,
  readResultToSoA,
} from '../../src/lk2/result.mjs';

const STATS = [11, 22, 33, 44, 55, 66, 77, 88];

function encodeBoxes(w, boxes) {
  w.varint(boxes.length);
  for (const box of boxes) {
    w.varint(box.id);
    w.u8(box.flags === undefined ? 3 : box.flags);
    for (const value of box.rect) w.f32(value);
    for (const value of box.content) w.f32(value);
  }
}

function encodeLines(w, groups) {
  w.varint(groups.length);
  for (const group of groups) {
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
}

function buildResult({
  status = 0,
  frameId = 1,
  flags = 1,
  stats = STATS,
  removedIds = [],
  boxes = [],
  lines = [],
} = {}) {
  const w = new ByteWriter(256);
  for (const byte of LKO2_MAGIC_BYTES) w.u8(byte);
  w.u16(LKO2_VERSION);
  w.u8(status);
  w.u32(frameId);
  w.u8(flags);
  for (const value of stats) w.varint(value);
  if (status !== 0) {
    if (flags & 1) {
      w.varint(0);
      w.varint(0);
    } else {
      w.varint(0);
      w.varint(0);
      w.varint(0);
    }
  } else if (flags & 1) {
    encodeBoxes(w, boxes);
    encodeLines(w, lines);
  } else {
    w.varint(removedIds.length);
    for (const id of removedIds) w.varint(id);
    encodeBoxes(w, boxes);
    encodeLines(w, lines);
  }
  return w.finish().slice();
}

function sampleFull() {
  return buildResult({
    frameId: 7,
    flags: 1,
    stats: STATS,
    boxes: [
      { id: 10, flags: 3, rect: [1.5, 2.25, 100, 40.5], content: [3.5, 4.25, 90, 30.5] },
      { id: 20, flags: 3, rect: [-5, -6, 0, 7], content: [0, 0, 0, 0] },
    ],
    lines: [
      {
        id: 10,
        rev: 3,
        lines: [
          { start: 0, end: 4, x: 1, width: 50.5, baseline: 12.25 },
          { start: 4, end: 7, x: 2, width: 30, baseline: 32 },
        ],
      },
      { id: 20, rev: 0, lines: [] },
    ],
  });
}

function sampleDelta() {
  return buildResult({
    frameId: 8,
    flags: 0,
    removedIds: [30, 40],
    boxes: [
      { id: 10, flags: 1, rect: [9, 8, 7, 6], content: [0, 0, 0, 0] },
      { id: 20, flags: 2, rect: [0, 0, 0, 0], content: [1, 2, 3, 4] },
    ],
    lines: [{ id: 20, rev: 5, lines: [{ start: 0, end: 2, x: 3, width: 4, baseline: 5 }] }],
  });
}

test('peekLko2Header reads header/stats without touching SoA and honors expectedFrameId', () => {
  const full = sampleFull();
  const header = peekLko2Header(full);
  assert.equal(header.status, 0);
  assert.equal(header.frameId, 7);
  assert.equal(header.flags, 1);
  assert.equal(header.fullSnapshot, true);
  assert.deepEqual(RESULT_STATS_FIELDS.map((key) => header.stats[key]), STATS);
  assert.equal(header.headerEnd, 20);
  assert.equal(peekLko2Header(full, { expectedFrameId: 7 }).frameId, 7);
  assert.throws(() => peekLko2Header(full, { expectedFrameId: 8 }), (error) => error.code === 'FRAME_ID_MISMATCH');
  const err = buildResult({ status: 2, frameId: 55, flags: 1, stats: new Array(8).fill(0) });
  assert.equal(peekLko2Header(err).status, 2);
  assert.equal(peekLko2Header(err).frameId, 55);
  // Header peek deliberately ignores malformed payload bytes after the header.
  const trailing = new Uint8Array(full.length + 1);
  trailing.set(full);
  assert.equal(peekLko2Header(trailing).status, 0);
  assert.throws(() => peekLko2Header(full.subarray(0, 6)), /truncated/i);
  const backing = new ArrayBuffer(256);
  new Uint8Array(backing).set(full, 32);
  assert.equal(peekLko2Header(32, full.byteLength, { memory: { buffer: backing } }).frameId, 7);
});

test('decodeLko2 object mode parses full, delta, empty, and error frames', () => {
  const full = decodeLko2(sampleFull());
  assert.equal(full.status, LKO2_STATUS_OK);
  assert.equal(full.frameId, 7);
  assert.equal(full.flags, 1);
  assert.equal(full.fullSnapshot, true);
  assert.equal(full.boxCount, 2);
  assert.equal(full.lineGroupCount, 2);
  assert.equal(full.lineCount, 2);
  assert.equal(full.removedCount, 0);
  assert.deepEqual(RESULT_STATS_FIELDS.map((key) => full.stats[key]), STATS);
  assert.deepEqual(full.boxes[0], { id: 10, flags: 3, rect: [1.5, 2.25, 100, 40.5], content: [3.5, 4.25, 90, 30.5] });
  assert.deepEqual(full.boxes[1].rect, [-5, -6, 0, 7]);
  assert.deepEqual(full.lines[0], {
    id: 10,
    rev: 3,
    lines: [
      { start: 0, end: 4, x: 1, width: 50.5, baseline: 12.25 },
      { start: 4, end: 7, x: 2, width: 30, baseline: 32 },
    ],
  });
  assert.deepEqual(full.lines[1], { id: 20, rev: 0, lines: [] });

  const delta = decodeLko2(sampleDelta());
  assert.equal(delta.fullSnapshot, false);
  assert.deepEqual(delta.removedIds, [30, 40]);
  assert.equal(delta.removedCount, 2);
  assert.deepEqual(delta.boxes.map((box) => [box.id, box.flags]), [[10, 1], [20, 2]]);
  assert.deepEqual(delta.lines[0].lines[0], { start: 0, end: 2, x: 3, width: 4, baseline: 5 });

  const empty = decodeLko2(buildResult({ frameId: 9, flags: 1, stats: new Array(8).fill(0), boxes: [], lines: [] }));
  assert.equal(empty.boxCount, 0);
  assert.equal(empty.lineGroupCount, 0);
  assert.ok(empty.boxes.length === 0 && empty.lines.length === 0 && empty.removedIds.length === 0);

  const errorFull = buildResult({ status: LKO2_STATUS_PROTOCOL_ERROR, frameId: 12, flags: 1, stats: new Array(8).fill(0) });
  assert.throws(() => decodeLko2(errorFull), (error) => {
    assert.ok(error instanceof Lko2DecodeError);
    assert.equal(error.code, 'NONZERO_STATUS');
    assert.equal(error.status, 2);
    assert.equal(error.frameId, 12);
    assert.match(error.message, /status=2.*protocol_error/);
    return true;
  });
  const allowed = decodeLko2(errorFull, { allowNonZeroStatus: true });
  assert.equal(allowed.status, 2);
  assert.equal(allowed.boxCount, 0);
  assert.equal(allowed.lineCount, 0);
  assert.deepEqual(allowed.boxes, []);

  const errorDeltaShape = buildResult({ status: LKO2_STATUS_RESYNC, frameId: 13, flags: 0, stats: new Array(8).fill(0) });
  const allowedDelta = decodeLko2(errorDeltaShape, { allowNonZeroStatus: true });
  assert.equal(allowedDelta.status, 1);
  assert.equal(allowedDelta.fullSnapshot, false);
  assert.equal(allowedDelta.removedCount, 0);
  assert.throws(() => decodeLko2(errorDeltaShape), /status=1.*resync/);

  assert.throws(() => decodeLko2(sampleFull(), { expectedFrameId: 8 }), (error) => {
    assert.equal(error.code, 'FRAME_ID_MISMATCH');
    assert.equal(error.frameId, 7);
    return true;
  });
  assert.equal(decodeLko2(sampleFull(), { expectedFrameId: 7 }).frameId, 7);
});

test('readResultToSoA writes boxes/lines/stats directly into preallocated SoA with idToSlot mapping', () => {
  const idToSlot = new Uint32Array(32);
  idToSlot[10] = 2; // slot 1
  idToSlot[20] = 4; // slot 3
  const soa = createResultSoA({ capacity: 4, lineCapacity: 8, idToSlot });
  const summary = readResultToSoA(sampleFull(), soa);
  assert.equal(summary.status, 0);
  assert.equal(summary.frameId, 7);
  assert.equal(summary.flags, 1);
  assert.equal(summary.fullSnapshot, true);
  assert.equal(summary.boxCount, 2);
  assert.equal(summary.lineGroupCount, 2);
  assert.equal(summary.lineCount, 2);
  assert.equal(summary.removedCount, 0);
  assert.equal(summary.frameStamp, 1);
  assert.deepEqual(RESULT_STATS_FIELDS.map((key) => summary.stats[key]), STATS);
  assert.deepEqual(Array.from(soa.stats), STATS);
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'boxes'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'lines'), false);

  assert.equal(soa.boxIds[1], 10);
  assert.equal(soa.boxFlags[1], 3);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [1.5, 2.25, 100, 40.5]);
  assert.deepEqual(Array.from(soa.boxContent.slice(4, 8)), [3.5, 4.25, 90, 30.5]);
  assert.equal(soa.boxIds[3], 20);
  assert.deepEqual(Array.from(soa.boxRect.slice(12, 16)), [-5, -6, 0, 7]);
  assert.equal(soa.boxDirtyStamp[1], 1);
  assert.equal(soa.boxDirtyStamp[3], 1);
  assert.equal(soa.boxDirtyStamp[0], 0);
  assert.equal(soa.boxDirtyStamp[2], 0);

  assert.equal(soa.lineNodeIds[1], 10);
  assert.equal(soa.lineNodeRev[1], 3);
  assert.equal(soa.nodeLineOffset[1], 0);
  assert.equal(soa.nodeLineCount[1], 2);
  assert.equal(soa.lineDirtyStamp[1], 1);
  assert.deepEqual(Array.from(soa.lineStart.slice(0, 2)), [0, 4]);
  assert.deepEqual(Array.from(soa.lineEnd.slice(0, 2)), [4, 7]);
  assert.deepEqual(Array.from(soa.lineX.slice(0, 2)), [1, 2]);
  assert.deepEqual(Array.from(soa.lineWidth.slice(0, 2)), [50.5, 30]);
  assert.deepEqual(Array.from(soa.lineBaseline.slice(0, 2)), [12.25, 32]);
  assert.equal(soa.lineNodeIds[3], 20);
  assert.equal(soa.nodeLineCount[3], 0);
  assert.equal(soa.nodeLineOffset[3], 2);

  // Delta frame: removed ids, sparse box flags, one line group; stale slots untouched.
  const deltaSummary = readResultToSoA(sampleDelta(), soa);
  assert.equal(deltaSummary.frameId, 8);
  assert.equal(deltaSummary.fullSnapshot, false);
  assert.equal(deltaSummary.frameStamp, 2);
  assert.equal(deltaSummary.removedCount, 2);
  assert.equal(deltaSummary.boxCount, 2);
  assert.equal(deltaSummary.lineGroupCount, 1);
  assert.equal(deltaSummary.lineCount, 1);
  assert.deepEqual(Array.from(soa.removedIds.slice(0, 2)), [30, 40]);
  assert.deepEqual(Array.from(soa.removedSlots.slice(0, 2)), [0xffffffff, 0xffffffff]);
  assert.equal(soa.boxIds[1], 10);
  assert.equal(soa.boxFlags[1], 1);
  assert.deepEqual(Array.from(soa.boxRect.slice(4, 8)), [9, 8, 7, 6]);
  assert.equal(soa.boxDirtyStamp[1], 2);
  assert.equal(soa.boxIds[3], 20);
  assert.equal(soa.boxFlags[3], 2);
  assert.deepEqual(Array.from(soa.boxContent.slice(12, 16)), [1, 2, 3, 4]);
  assert.equal(soa.boxDirtyStamp[3], 2);
  assert.equal(soa.lineNodeIds[3], 20);
  assert.equal(soa.lineNodeRev[3], 5);
  assert.equal(soa.nodeLineCount[3], 1);
  assert.equal(soa.nodeLineOffset[3], 0);
  assert.deepEqual(Array.from(soa.lineStart.slice(0, 1)), [0]);
  assert.deepEqual(Array.from(soa.lineBaseline.slice(0, 1)), [5]);
  // Slot 0 was never written in either frame.
  assert.equal(soa.boxDirtyStamp[0], 0);
  assert.equal(soa.lineDirtyStamp[0], 0);
});

test('readResultToSoA supports sequential mode, byte/pointer overloads, and removed slot mapping', () => {
  const seq = createResultSoA({ capacity: 4, lineCapacity: 4 });
  const summary = readResultToSoA(sampleFull(), 0 + sampleFull().byteLength, seq);
  assert.equal(summary.boxCount, 2);
  assert.equal(seq.boxIds[0], 10);
  assert.equal(seq.boxIds[1], 20);
  assert.equal(seq.lineNodeIds[0], 10);
  assert.equal(seq.lineNodeIds[1], 20);
  assert.equal(seq.boxDirtyStamp[0], 1);
  assert.equal(seq.boxDirtyStamp[1], 1);
  assert.equal(seq.boxDirtyStamp[2], 0);

  const idToSlot = new Uint32Array(64);
  idToSlot[30] = 3; // slot 2
  idToSlot[40] = 5; // slot 4 (removed never needs in-capacity slot)
  const mapped = createResultSoA({ capacity: 2, lineCapacity: 4, idToSlot });
  // node 10 -> slot 0, node 20 -> slot 1
  idToSlot[10] = 1;
  idToSlot[20] = 2;
  readResultToSoA(sampleDelta(), mapped);
  assert.deepEqual(Array.from(mapped.removedIds.slice(0, 2)), [30, 40]);
  assert.deepEqual(Array.from(mapped.removedSlots.slice(0, 2)), [2, 4]);

  const backing = new ArrayBuffer(1024);
  const frame = sampleDelta();
  new Uint8Array(backing).set(frame, 128);
  const ptrSoa = createResultSoA({
    capacity: 2,
    lineCapacity: 4,
    idToSlot: Uint32Array.from({ length: 21 }, (_, id) => (id === 10 ? 1 : id === 20 ? 2 : 0)),
  });
  const ptrSummary = readResultToSoA(128, frame.byteLength, ptrSoa, { memory: { buffer: backing } });
  assert.equal(ptrSummary.status, 0);
  assert.equal(ptrSummary.frameId, 8);
  assert.equal(ptrSoa.boxIds[0], 10);
  assert.equal(ptrSoa.boxIds[1], 20);
  assert.deepEqual(Array.from(ptrSoa.boxRect.slice(0, 4)), [9, 8, 7, 6]);
  assert.throws(() => readResultToSoA(128, frame.byteLength, ptrSoa), /options\.memory/);
  assert.throws(() => readResultToSoA(1020, frame.byteLength, ptrSoa, { memory: { buffer: backing } }), /exceeds wasm memory/);
  assert.throws(() => readResultToSoA(frame, frame.byteLength + 1, ptrSoa), /exceeds source length/);

  const made = createResultSoA(4);
  assert.equal(made.capacity, 4);
  assert.equal(made.lineCapacity, 16);
  assert.equal(made.boxRect.length, 16);
  assert.equal(made.lineStart.length, 16);
});

test('readResultToSoA rejects overflow, unmapped ids, bad SoA shape, and error frames', () => {
  const full = sampleFull();
  const tooSmall = createResultSoA({ capacity: 1, lineCapacity: 8 });
  assert.throws(() => readResultToSoA(full, tooSmall), (error) => {
    assert.equal(error.code, 'SOA_CAPACITY');
    assert.match(error.message, /capacity/);
    return true;
  });

  const tooFewLines = createResultSoA({
    capacity: 4,
    lineCapacity: 1,
    idToSlot: Uint32Array.from({ length: 21 }, (_, id) => (id === 10 ? 2 : id === 20 ? 4 : 0)),
  });
  assert.throws(() => readResultToSoA(full, tooFewLines), /lineCapacity|total line count/i);

  const unmapped = createResultSoA({
    capacity: 4,
    lineCapacity: 8,
    idToSlot: Uint32Array.from({ length: 21 }, (_, id) => (id === 10 ? 2 : 0)),
  });
  assert.throws(() => readResultToSoA(full, unmapped), (error) => {
    assert.equal(error.code, 'ID_UNMAPPED');
    assert.match(error.message, /node id 20/);
    return true;
  });

  const shortMap = createResultSoA({
    capacity: 4,
    lineCapacity: 8,
    idToSlot: new Uint32Array(5),
  });
  assert.throws(() => readResultToSoA(full, shortMap), /out of SoA idToSlot range/);

  const slotOverflow = createResultSoA({
    capacity: 2,
    lineCapacity: 8,
    idToSlot: Uint32Array.from({ length: 21 }, (_, id) => (id === 10 ? 1 : id === 20 ? 3 : 0)),
  });
  assert.throws(() => readResultToSoA(full, slotOverflow), /slot 2.*capacity 2/);

  assert.throws(() => readResultToSoA(full, {}), /boxIds|preallocated/i);
  const broken = createResultSoA({ capacity: 2, lineCapacity: 8 });
  const savedRect = broken.boxRect;
  broken.boxRect = new Float32Array(4);
  assert.throws(() => readResultToSoA(full, broken), /boxRect/);
  broken.boxRect = savedRect;
  broken.capacity = -1;
  assert.throws(() => readResultToSoA(full, broken), /capacity/);

  const errorFrame = buildResult({ status: 2, frameId: 55, flags: 1, stats: new Array(8).fill(0) });
  const soa = createResultSoA({ capacity: 4, lineCapacity: 8 });
  readResultToSoA(sampleFull(), soa);
  const before = { boxId: soa.boxIds[0], rect: Array.from(soa.boxRect.slice(0, 4)), stamp: soa.frameStamp };
  assert.throws(() => readResultToSoA(errorFrame, soa), (error) => {
    assert.equal(error.code, 'NONZERO_STATUS');
    assert.equal(error.status, 2);
    assert.match(error.message, /status=2/);
    return true;
  });
  assert.equal(soa.boxIds[0], before.boxId);
  assert.deepEqual(Array.from(soa.boxRect.slice(0, 4)), before.rect);
  assert.equal(soa.frameStamp, before.stamp);

  const allowed = readResultToSoA(errorFrame, soa, { allowNonZeroStatus: true });
  assert.equal(allowed.status, 2);
  assert.equal(allowed.boxCount, 0);
  assert.equal(allowed.lineCount, 0);
  assert.equal(soa.status, 2);
  assert.equal(soa.frameId, 55);
  assert.deepEqual(Array.from(soa.stats), new Array(8).fill(0));
  assert.equal(soa.frameStamp, before.stamp, 'error frames must not dirty SoA stamps');
  assert.equal(soa.boxIds[0], before.boxId);
});

test('malformed LKO2 frames fail with clear truncation/magic/flags/count errors', () => {
  const full = sampleFull();
  assert.throws(() => decodeLko2(full.subarray(0, 4)), (error) => {
    assert.ok(error instanceof Lko2DecodeError);
    assert.equal(error.code, 'TRUNCATED');
    return true;
  });
  assert.throws(() => readResultToSoA(full.subarray(0, 24), createResultSoA(2)), /truncated/i);

  const badMagic = full.slice();
  badMagic[3] = 0x33;
  assert.throws(() => decodeLko2(badMagic), (error) => {
    assert.equal(error.code, 'BAD_MAGIC');
    assert.match(error.message, /magic/);
    return true;
  });

  const badVersion = full.slice();
  new DataView(badVersion.buffer, badVersion.byteOffset, badVersion.byteLength).setUint16(4, 3, true);
  assert.throws(() => decodeLko2(badVersion), /version 3.*expected 2/);

  const badStatus = full.slice();
  badStatus[6] = 3;
  assert.throws(() => decodeLko2(badStatus), /invalid status 3/);

  const badFlags = full.slice();
  badFlags[11] = 0x02;
  assert.throws(() => decodeLko2(badFlags), /output flags/);

  const badFullBoxFlags = buildResult({ flags: 1, boxes: [{ id: 1, flags: 1, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }], lines: [] });
  assert.throws(() => decodeLko2(badFullBoxFlags), (error) => {
    assert.equal(error.code, 'BAD_BOX_FLAGS');
    assert.match(error.message, /invalid for full=true/);
    return true;
  });
  const badDeltaBoxFlags = buildResult({ flags: 0, boxes: [{ id: 1, flags: 0, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }], lines: [] });
  assert.throws(() => decodeLko2(badDeltaBoxFlags), /invalid for full=false/);
  const reservedBoxFlags = buildResult({ flags: 1, boxes: [{ id: 1, flags: 7, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }], lines: [] });
  assert.throws(() => decodeLko2(reservedBoxFlags), /reserved flags bits/);

  const zeroId = buildResult({ flags: 1, boxes: [{ id: 0, flags: 3, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }], lines: [] });
  assert.throws(() => decodeLko2(zeroId), /invalid node id 0/);
  const sentinelId = buildResult({ flags: 1, boxes: [{ id: 0xffffffff, flags: 3, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }], lines: [] });
  assert.throws(() => decodeLko2(sentinelId), /invalid node id/);

  const trailing = full.slice();
  const extended = new Uint8Array(trailing.length + 1);
  extended.set(trailing);
  assert.throws(() => decodeLko2(extended), (error) => {
    assert.equal(error.code, 'TRAILING_BYTES');
    assert.match(error.message, /trailing 1 byte/);
    return true;
  });
  assert.throws(() => readResultToSoA(extended, createResultSoA(2)), /trailing 1 byte/);

  assert.throws(() => decodeLko2(full.subarray(0, full.length - 1)), (error) => {
    assert.equal(error.code, 'TRUNCATED');
    return true;
  });

  const manyBoxes = buildResult({
    flags: 1,
    boxes: [{ id: 1, flags: 3, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }, { id: 2, flags: 3, rect: [0, 0, 0, 0], content: [0, 0, 0, 0] }],
    lines: [],
  });
  assert.throws(() => decodeLko2(manyBoxes, { maxCount: 1 }), (error) => {
    assert.equal(error.code, 'COUNT_TOO_LARGE');
    assert.match(error.message, /box count 2 exceeds limit 1/);
    return true;
  });

  const buf = new ArrayBuffer(64);
  const view = new Uint8Array(buf);
  view.set(full.subarray(0, 20));
  // box_count varint at offset 20 (header 12 + 8 stats) -> 0x80 0x80 0x80 0x80 0x80 (unterminated)
  const headerBytes = new ByteWriter(32);
  for (const byte of LKO2_MAGIC_BYTES) headerBytes.u8(byte);
  headerBytes.u16(LKO2_VERSION);
  headerBytes.u8(0);
  headerBytes.u32(1);
  headerBytes.u8(1);
  for (let i = 0; i < 8; i += 1) headerBytes.varint(0);
  const unterminated = new Uint8Array(headerBytes.length + 5);
  unterminated.set(headerBytes.finish());
  unterminated.set([0x80, 0x80, 0x80, 0x80, 0x80], headerBytes.length);
  assert.throws(() => decodeLko2(unterminated), (error) => {
    assert.equal(error.code, 'VARINT_OVERFLOW');
    return true;
  });

  const overflowVarint = new Uint8Array(headerBytes.length + 5);
  overflowVarint.set(headerBytes.finish());
  overflowVarint.set([0xff, 0xff, 0xff, 0xff, 0x10], headerBytes.length);
  assert.throws(() => decodeLko2(overflowVarint), /varint overflow/i);

  const badErrorFrame = buildResult({ status: 2, flags: 1, stats: new Array(8).fill(0) });
  const dv = new DataView(badErrorFrame.buffer, badErrorFrame.byteOffset, badErrorFrame.byteLength);
  const last = badErrorFrame.byteLength - 1;
  dv.setUint8(last, 1);
  assert.throws(() => decodeLko2(badErrorFrame, { allowNonZeroStatus: true }), /zero box\/line counts/);
});

test('M153 adversarial: duplicate removed/box/line ids are rejected before touching SoA', () => {
  const dupBoxes = buildResult({
    flags: 1,
    boxes: [
      { id: 5, flags: 3, rect: [0, 0, 1, 1], content: [0, 0, 1, 1] },
      { id: 5, flags: 3, rect: [9, 9, 9, 9], content: [9, 9, 9, 9] },
    ],
    lines: [],
  });
  assert.throws(() => decodeLko2(dupBoxes), (error) => {
    assert.equal(error.code, 'DUPLICATE_ID');
    assert.match(error.message, /box\[1\]: duplicate node id 5/);
    return true;
  });

  const dupLines = buildResult({
    flags: 1,
    boxes: [],
    lines: [
      { id: 5, rev: 1, lines: [{ start: 0, end: 1, x: 1, width: 2, baseline: 3 }] },
      { id: 5, rev: 2, lines: [{ start: 0, end: 2, x: 4, width: 5, baseline: 6 }] },
    ],
  });
  assert.throws(() => decodeLko2(dupLines), (error) => {
    assert.equal(error.code, 'DUPLICATE_ID');
    assert.match(error.message, /line\[1\]: duplicate node id 5/);
    return true;
  });

  const w = new ByteWriter(256);
  for (const byte of LKO2_MAGIC_BYTES) w.u8(byte);
  w.u16(LKO2_VERSION);
  w.u8(0);
  w.u32(1);
  w.u8(0);
  for (let i = 0; i < 8; i += 1) w.varint(0);
  w.varint(3);
  w.varint(7);
  w.varint(7);
  w.varint(8);
  w.varint(0);
  w.varint(0);
  const dupRemoved = w.finish().slice();
  assert.throws(() => decodeLko2(dupRemoved), (error) => {
    assert.equal(error.code, 'DUPLICATE_ID');
    assert.match(error.message, /removed\[1\]: duplicate node id 7/);
    return true;
  });

  const soa = createResultSoA({ capacity: 8, lineCapacity: 8 });
  readResultToSoA(sampleFull(), soa);
  const beforeRect = Array.from(soa.boxRect);
  const beforeStamp = soa.frameStamp;
  const beforeIds = Array.from(soa.boxIds);
  assert.throws(() => readResultToSoA(dupBoxes, soa), (error) => error.code === 'DUPLICATE_ID');
  assert.deepEqual(Array.from(soa.boxRect), beforeRect);
  assert.equal(soa.frameStamp, beforeStamp);
  assert.deepEqual(Array.from(soa.boxIds), beforeIds);
});
