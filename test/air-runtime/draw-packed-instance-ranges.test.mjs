// M853 (A1b): when the kernel draw map is NOT the identity (draw-excluded
// items such as blend-group boundary markers or backdrop-blur heads), the
// compacted `drawPacked` stream must carry its own draw-order
// `itemInstanceRanges` (contiguous starts, per-draw-item counts copied from
// the source item rows, sum === drawPacked.instanceCount), so renderer
// consumers that read `packed.itemInstanceRanges` on the object they draw
// stay aligned with the compacted stream.
//
// Real committed dist wasm, pure Node.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import {
  createRenderPlanCoreAdapter,
  KERNEL_EXPANDED_INSTANCE_STREAM,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_MODULE = new WebAssembly.Module(V5_WASM);
const VP = Object.freeze({ width: 200, height: 120, dpr: 1 });

function instantiateCore() {
  const instance = new WebAssembly.Instance(V5_MODULE, {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function styleRow(fields, paint = {}) {
  const row = encodeStyleRecordV2(fields);
  const bg = paint.bgColor ?? [0, 0, 0, 0];
  const color = paint.color ?? [0, 0, 0, 1];
  const borderColor = paint.borderColor ?? [0, 0, 0, 1];
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bg[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
  }
  row[86] = paint.borderStyle ?? 0;
  if (paint.rev2 !== undefined) {
    row[0] = 2;
    row[126] = paint.rev2 >>> 0;
  }
  for (const [word, value] of Object.entries(paint.word ?? {})) row[Number(word)] = value >>> 0;
  return row;
}

function element(nodeId, parent = null) {
  const node = {
    nodeType: 1, nodeId, tagName: 'DIV', parentNode: parent, childNodes: [],
    textContent: '', className: '', attributes: {}, style: {}, flags: 0,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function runBuild(input) {
  const adapter = createRenderPlanCoreAdapter(instantiateCore());
  try {
    return adapter.buildPlan(input);
  } finally {
    adapter.dispose();
  }
}

// rev2: mixBlendMode multiply (code 1) | isolation isolate (1 << 5) on the
// middle child emits group-open / group-close markers, so drawItems excludes
// indices 1 and 3.
function blendGroupBuild() {
  const root = element(1);
  const blended = element(2, root);
  const plain = element(3, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [blended, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], rev2: 1 | (1 << 5) })],
    [plain, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [blended, { x: 10, y: 10, width: 50, height: 30 }],
    [plain, { x: 70, y: 10, width: 50, height: 30 }],
  ]);
  return runBuild({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
}

function assertDrawRangesMatchSource(res, label) {
  const drawSources = [];
  for (let d = 0; d < res.drawItems.length; d += 1) drawSources.push(res.drawItems[d]);
  const srcRanges = res.packed.itemInstanceRanges;
  const drawRanges = res.drawPacked.itemInstanceRanges;
  assert.ok(drawRanges instanceof Uint32Array, `${label}: drawPacked.itemInstanceRanges is a Uint32Array`);
  assert.equal(drawRanges.length, res.drawItems.length * 2, `${label}: range table length == 2 * drawItems`);
  assert.equal(res.drawPacked.itemInstanceRangeCount, res.drawItems.length, `${label}: range count == drawItems.length`);
  let cursor = 0;
  for (let d = 0; d < drawSources.length; d += 1) {
    const src = drawSources[d];
    assert.equal(drawRanges[d * 2], cursor, `${label}: draw row ${d} start contiguous`);
    assert.equal(drawRanges[d * 2 + 1], srcRanges[src * 2 + 1], `${label}: draw row ${d} count == source item count`);
    cursor += srcRanges[src * 2 + 1];
  }
  assert.equal(cursor, res.drawPacked.instanceCount, `${label}: ranges sum == drawPacked.instanceCount`);
  // drawPacked buffer really is the source rows concatenated in draw order.
  const stride = INSTANCE_STRIDE_FLOATS;
  const fullBuf = res.packed.buffer;
  const drawBuf = res.drawPacked.buffer;
  let off = 0;
  for (let d = 0; d < drawSources.length; d += 1) {
    const src = drawSources[d];
    const st = srcRanges[src * 2];
    const ct = srcRanges[src * 2 + 1];
    const expected = fullBuf.subarray(st * stride, (st + ct) * stride);
    const actual = drawBuf.subarray(off * stride, (off + ct) * stride);
    assert.deepEqual(Array.from(actual), Array.from(expected), `${label}: draw item ${d} instances`);
    off += ct;
  }
}

test('M853 A1b: non-identity draw map (blend group markers) -> drawPacked draw-order ranges', () => {
  const res = blendGroupBuild();
  assert.equal(res.itemCount, 5, 'group markers are items');
  assert.deepEqual(Array.from(res.drawItems), [0, 2, 4], 'non-identity draw map: markers excluded');
  assert.equal(res.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM);
  assert.equal(res.drawPlan.items.length, 3);
  assert.equal(res.drawPacked.instanceCount, 3, 'identity kernel stream compacted for the draw view');
  assert.equal(res.drawPacked.gradTable, res.packed.gradTable);
  assert.equal(res.drawPacked.clipTable, res.packed.clipTable);
  assertDrawRangesMatchSource(res, 'blend-group');
  // Batches decode only for the full-plan stream; the compacted draw view is
  // re-grouped by the renderer from its own instances + item meta.
});

test('M853 A1b: non-identity draw map with a multi-instance (expanded) source item keeps counts per draw item', () => {
  // Blended child carries a non-uniform per-side border: the kernel expands
  // it to fill + strips (count > 1), so the draw view compacts multiple rows.
  const root = element(1);
  const blended = element(2, root);
  const plain = element(3, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [blended, styleRow(
      { display: 'block', opacity: 1, borderTopWidth: 2, borderRightWidth: 4, borderBottomWidth: 6, borderLeftWidth: 8 },
      { bgColor: [1, 0, 0, 1], borderStyle: 1, borderColor: [0.1, 0.2, 0.3, 0.4], rev2: 1 | (1 << 5) },
    )],
    [plain, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [blended, { x: 10, y: 10, width: 50, height: 30 }],
    [plain, { x: 70, y: 10, width: 50, height: 30 }],
  ]);
  const res = runBuild({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.deepEqual(Array.from(res.drawItems), [0, 2, 4], 'non-identity draw map');
  const srcRanges = res.packed.itemInstanceRanges;
  const multi = res.items.some((_, i) => srcRanges[i * 2 + 1] > 1);
  assert.equal(multi, true, 'fixture must produce a kernel-expanded multi-instance item');
  assertDrawRangesMatchSource(res, 'blend-group-expanded');
  assert.equal(res.drawPacked.instanceCount, res.packed.instanceCount - srcRanges[1] - srcRanges[3], 'markers carry 1 instance each');
});

test('M853 A1b: identity draw map keeps packed as drawPacked (ranges already in item order)', () => {
  const root = element(1);
  const child = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [child, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [child, { x: 10, y: 10, width: 50, height: 30 }],
  ]);
  const res = runBuild({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.deepEqual(Array.from(res.drawItems), [0, 1], 'identity draw map');
  assert.equal(res.drawPacked, res.packed, 'identity map reuses packed (no compaction)');
  assert.equal(res.drawPacked.itemInstanceRanges, res.packed.itemInstanceRanges);
  assert.equal(res.drawPacked.itemInstanceRangeCount, res.items.length);
  assert.equal(res.drawPacked.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM);
  let cursor = 0;
  for (let i = 0; i < res.items.length; i += 1) {
    assert.equal(res.drawPacked.itemInstanceRanges[i * 2], cursor, 'identity ranges contiguous');
    cursor += res.drawPacked.itemInstanceRanges[i * 2 + 1];
  }
  assert.equal(cursor, res.drawPacked.instanceCount);
});
