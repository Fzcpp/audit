// Column-map contract tests for src/render-plan/soa/draw-plan-from-soa.mjs (M1377).
// Pure Node only. Every SoA column carries a distinct, range-disjoint sentinel per row so any
// column-index swap (w<->h, x<->y, content fields, flags<->lineCount) or stride mismatch fails
// an exact per-field assertion. Self-contained helpers: no shared fixtures or test utils.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDrawPlanFromSoa,
  commitSceneBuilderFromSoa,
  soaColumnSnapshot,
  VEC_STRIDE,
} from '../../src/render-plan/soa/draw-plan-from-soa.mjs';
import {
  DEFAULT_KERNEL_SOA_COLUMNS,
  INSTANCE_FIELD_BYTE_OFFSETS,
  computeSoaFieldPatches,
  readKernelSoa,
} from '../../src/render-plan/soa/instance-mapping.mjs';
import { buildDrawPlan } from '../../src/render-plan/order.mjs';

const KEYS = ['k0', 'k1', 'k2', 'k3', 'k4'];
const COUNT = KEYS.length;
const PRIM_KIND_BY_MODE = ['fill', 'ring', 'gradient', 'dashRing'];
const CUSTOM_STRIDE = 17;
const CUSTOM_COLUMNS = Object.freeze({
  nodeId: 16,
  x: 4,
  y: 11,
  w: 2,
  h: 14,
  contentX: 7,
  contentY: 0,
  contentW: 12,
  contentH: 5,
  baselineY: 9,
  boxFlags: 6,
  lineCount: 15,
});

// Per-row values for every kernel SoA column; ranges are mutually disjoint across columns
// (x 10..38, y 300..352, w 50..62, h 70..90, contentY 2000..2068, contentW 3000..3016,
// contentH 4000..4024, baselineY 5000..5076, boxFlags 60000..60148, nodeId 100..104,
// contentX 1000..1044, lineCount 2..6) so a cross-column read can never match by accident.
function sentinels(i) {
  return {
    nodeId: 100 + i,
    x: 10 + i * 7,
    y: 300 + i * 13,
    w: 50 + i * 3,
    h: 70 + i * 5,
    contentX: 1000 + i * 11,
    contentY: 2000 + i * 17,
    contentW: 3000 + i * 4,
    contentH: 4000 + i * 6,
    baselineY: 5000 + i * 19,
    boxFlags: 60000 + i * 37,
    lineCount: 2 + i,
    color: [0.125 + i * 0.0625, 0.25 + i * 0.03125, 0.5 + i * 0.046875, 0.75 + i * 0.0625],
    borderRadius: 3 + i * 2,
    opacity: 0.5 + i * 0.05,
    subFlags: i + 1,
    primMode: i % 4,
  };
}

function mappingForSpecs() {
  const map = {};
  KEYS.forEach((key, i) => {
    const s = sentinels(i);
    map[key] = {
      id: `item-${i}`,
      colorRgba: s.color,
      borderRadius: s.borderRadius,
      opacity: s.opacity,
      subFlags: s.subFlags,
      primKind: PRIM_KIND_BY_MODE[s.primMode],
    };
  });
  return map;
}

function makeSeparateSoa() {
  const rows = KEYS.map((_, i) => sentinels(i));
  return {
    boxCount: COUNT,
    nodeKeys: KEYS.slice(),
    nodeIds: rows.map((r) => r.nodeId),
    x: rows.map((r) => r.x),
    y: rows.map((r) => r.y),
    w: rows.map((r) => r.w),
    h: rows.map((r) => r.h),
    contentX: rows.map((r) => r.contentX),
    contentY: rows.map((r) => r.contentY),
    contentW: rows.map((r) => r.contentW),
    contentH: rows.map((r) => r.contentH),
    baselineY: rows.map((r) => r.baselineY),
    flags: rows.map((r) => r.boxFlags),
    lineCount: rows.map((r) => r.lineCount),
  };
}

function makeDefaultStrideRaw() {
  const raw = new Float32Array(COUNT * 12);
  for (let i = 0; i < COUNT; i += 1) {
    const s = sentinels(i);
    const base = i * 12;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.nodeId] = s.nodeId;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.x] = s.x;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.y] = s.y;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.w] = s.w;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.h] = s.h;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.contentX] = s.contentX;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.contentY] = s.contentY;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.contentW] = s.contentW;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.contentH] = s.contentH;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.baselineY] = s.baselineY;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.boxFlags] = s.boxFlags;
    raw[base + DEFAULT_KERNEL_SOA_COLUMNS.lineCount] = s.lineCount;
  }
  return raw;
}

function makeCustomRaw() {
  const raw = new Float32Array(COUNT * CUSTOM_STRIDE);
  // Decoy fill: any stray read via the kernel stride-12 default columns or a wrong stride lands
  // in 90000..90516 instead of a sentinel.
  for (let i = 0; i < COUNT; i += 1) {
    for (let c = 0; c < CUSTOM_STRIDE; c += 1) raw[i * CUSTOM_STRIDE + c] = 90000 + i * 100 + c;
  }
  for (let i = 0; i < COUNT; i += 1) {
    const s = sentinels(i);
    const base = i * CUSTOM_STRIDE;
    raw[base + CUSTOM_COLUMNS.nodeId] = s.nodeId;
    raw[base + CUSTOM_COLUMNS.x] = s.x;
    raw[base + CUSTOM_COLUMNS.y] = s.y;
    raw[base + CUSTOM_COLUMNS.w] = s.w;
    raw[base + CUSTOM_COLUMNS.h] = s.h;
    raw[base + CUSTOM_COLUMNS.contentX] = s.contentX;
    raw[base + CUSTOM_COLUMNS.contentY] = s.contentY;
    raw[base + CUSTOM_COLUMNS.contentW] = s.contentW;
    raw[base + CUSTOM_COLUMNS.contentH] = s.contentH;
    raw[base + CUSTOM_COLUMNS.baselineY] = s.baselineY;
    raw[base + CUSTOM_COLUMNS.boxFlags] = s.boxFlags;
    raw[base + CUSTOM_COLUMNS.lineCount] = s.lineCount;
  }
  return raw;
}

function assertColumnFields(item, i, key) {
  const s = sentinels(i);
  assert.equal(item.nodeKey, key);
  assert.equal(item.nodeId, s.nodeId);
  assert.equal(item.soaIndex, i);
  assert.deepEqual(item.rect, [s.x, s.y, s.w, s.h]);
  assert.equal(item.width, s.w);
  assert.equal(item.height, s.h);
  assert.notEqual(item.width, item.height, 'w/h sentinels are distinct; a column swap must not pass');
  assert.deepEqual(item.contentRect, [s.contentX, s.contentY, s.contentW, s.contentH]);
  assert.notEqual(item.contentRect[2], item.contentRect[3], 'contentW/contentH sentinels are distinct');
  assert.equal(item.baselineY, s.baselineY);
  assert.equal(item.lineCount, s.lineCount);
  assert.equal(Object.isFrozen(item.rect), true);
  assert.equal(Object.isFrozen(item.contentRect), true);
}

function assertItemMatchesSentinels(item, i, key, spec = mappingForSpecs()[key]) {
  const s = sentinels(i);
  assertColumnFields(item, i, key);
  assert.equal(item.id, spec.id);
  assert.equal(item.opacity, spec.opacity);
  assert.equal(item.subFlags, spec.subFlags);
  assert.equal(item.primMode, s.primMode);
  assert.equal(item.primitiveKind, PRIM_KIND_BY_MODE[s.primMode]);
  assert.equal(item.programFamily, 'vec-a');
  assert.equal(item.blendMode, 'straight-alpha');
  assert.equal(item.stride, VEC_STRIDE);
}

function assertSnapshotRows(snap) {
  assert.equal(snap.length, COUNT);
  for (let i = 0; i < COUNT; i += 1) {
    const s = sentinels(i);
    assert.deepEqual(snap[i], {
      nodeKey: KEYS[i],
      nodeId: s.nodeId,
      x: s.x,
      y: s.y,
      w: s.w,
      h: s.h,
      contentX: s.contentX,
      contentY: s.contentY,
      contentW: s.contentW,
      contentH: s.contentH,
      baselineY: s.baselineY,
      flags: s.boxFlags,
      lineCount: s.lineCount,
      rect: [s.x, s.y, s.w, s.h],
    });
  }
}

test('column-map: 5 sentinel rows in separate SoA arrays land on their matching draw-item fields', () => {
  const soa = makeSeparateSoa();
  const mapping = mappingForSpecs();
  const result = buildDrawPlanFromSoa(soa, mapping);
  assert.equal(result.drawItems.length, COUNT);
  assert.equal(result.stats.instanceCount, COUNT);
  for (let i = 0; i < COUNT; i += 1) {
    assertItemMatchesSentinels(result.drawItems[i], i, KEYS[i], mapping[KEYS[i]]);
  }
  assertSnapshotRows(soaColumnSnapshot(soa));
  // No custom column map supplied anywhere: result.columns stays unset.
  assert.equal(result.columns, undefined);
});

test('column-map: spec color/borderRadius/params reach instance patches from the matching row', () => {
  const soa = makeSeparateSoa();
  const mapping = mappingForSpecs();
  const normalized = readKernelSoa(soa);
  for (let i = 0; i < COUNT; i += 1) {
    const s = sentinels(i);
    const patches = computeSoaFieldPatches(normalized, i, mapping[KEYS[i]], { stride: VEC_STRIDE });
    const valuesAt = (offset) => {
      const patch = patches.find((p) => p.byteOffset === offset);
      assert.ok(patch, `row ${i}: patch at byteOffset ${offset}`);
      return patch.values;
    };
    assert.deepEqual(
      valuesAt(INSTANCE_FIELD_BYTE_OFFSETS.vec.rect),
      [s.x, s.y, s.x + s.w, s.y + s.h].map(Math.fround),
      `row ${i}: rect edges stay [x, y, x+w, y+h]`,
    );
    assert.deepEqual(valuesAt(INSTANCE_FIELD_BYTE_OFFSETS.vec.color), s.color.map(Math.fround));
    const r = Math.fround(s.borderRadius);
    assert.deepEqual(valuesAt(INSTANCE_FIELD_BYTE_OFFSETS.vec.r01), [r, r, r, r]);
    assert.deepEqual(valuesAt(INSTANCE_FIELD_BYTE_OFFSETS.vec.r23), [r, r, r, r]);
    assert.deepEqual(valuesAt(INSTANCE_FIELD_BYTE_OFFSETS.vec.primParam), [s.primMode + s.subFlags * 256]);
  }
});

test('column-map: default stride-12 interleaved raw buffer reads every kernel column (raw and rawFloat32)', () => {
  const mapping = mappingForSpecs();
  const raw = makeDefaultStrideRaw();
  const soa = { boxCount: COUNT, stride: 12, nodeKeys: KEYS.slice(), raw };
  const result = buildDrawPlanFromSoa(soa, mapping);
  assert.equal(result.drawItems.length, COUNT);
  for (let i = 0; i < COUNT; i += 1) assertItemMatchesSentinels(result.drawItems[i], i, KEYS[i]);
  assertSnapshotRows(soaColumnSnapshot(soa));

  // boxCount is derived from raw.length / stride and nodeKeys fall back to the nodeId column
  // when both are omitted.
  const bare = readKernelSoa({ stride: 12, raw });
  assert.equal(bare.boxCount, COUNT);
  assert.deepEqual(bare.nodeKeys, KEYS.map((_, i) => sentinels(i).nodeId));
  assert.deepEqual(KEYS.map((_, i) => bare.x(i)), KEYS.map((_, i) => sentinels(i).x));

  // rawFloat32 (any array-like typed array) takes precedence over a stale/zero raw column buffer.
  const decoyRaw = new Float32Array(raw.length);
  const viaFloat32 = buildDrawPlanFromSoa(
    { stride: 12, nodeKeys: KEYS.slice(), raw: decoyRaw, rawFloat32: Float64Array.from(raw) },
    mapping,
  );
  assert.equal(viaFloat32.drawItems.length, COUNT);
  for (let i = 0; i < COUNT; i += 1) assertItemMatchesSentinels(viaFloat32.drawItems[i], i, KEYS[i]);
});

test('column-map: custom-stride raw buffer with permuted columns maps every field (options.columns)', () => {
  const soa = { boxCount: COUNT, stride: CUSTOM_STRIDE, nodeKeys: KEYS.slice(), raw: makeCustomRaw() };
  const mapping = mappingForSpecs();
  const result = buildDrawPlanFromSoa(soa, mapping, { columns: CUSTOM_COLUMNS });
  assert.equal(result.drawItems.length, COUNT);
  for (let i = 0; i < COUNT; i += 1) assertItemMatchesSentinels(result.drawItems[i], i, KEYS[i]);
  assert.deepEqual(result.columns, CUSTOM_COLUMNS);
  assertSnapshotRows(soaColumnSnapshot(soa, { columns: CUSTOM_COLUMNS }));

  // Explicit options.columns wins over a source-level columns map.
  const sourceIgnored = { ...soa, columns: { x: 99 } };
  const overridden = buildDrawPlanFromSoa(sourceIgnored, mapping, { columns: CUSTOM_COLUMNS });
  for (let i = 0; i < COUNT; i += 1) assertItemMatchesSentinels(overridden.drawItems[i], i, KEYS[i]);
  assert.deepEqual(overridden.columns, CUSTOM_COLUMNS);
});

test('column-map: source-level boxesSoA.columns applies and is reported on the result', () => {
  const soa = {
    boxCount: COUNT,
    stride: CUSTOM_STRIDE,
    nodeKeys: KEYS.slice(),
    raw: makeCustomRaw(),
    columns: CUSTOM_COLUMNS,
  };
  const result = buildDrawPlanFromSoa(soa, mappingForSpecs());
  assert.equal(result.drawItems.length, COUNT);
  for (let i = 0; i < COUNT; i += 1) assertItemMatchesSentinels(result.drawItems[i], i, KEYS[i]);
  assert.deepEqual(result.columns, CUSTOM_COLUMNS);
  assertSnapshotRows(soaColumnSnapshot(soa));
});

test('column-map: out-of-stride or invalid column indices fail closed instead of reading another column', () => {
  const raw = new Float32Array(12);
  const soa = { boxCount: 1, stride: 12, nodeKeys: ['a'], raw };
  const mapping = { a: {} };
  assert.throws(() => buildDrawPlanFromSoa(soa, mapping, { columns: { w: 12 } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, mapping, { columns: { h: 13 } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, mapping, { columns: { x: -1 } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, mapping, { columns: { x: 1.5 } }), RangeError);
  // A custom-stride layout declaring column indices >= its stride is rejected, never clamped.
  const soa6 = { boxCount: 1, stride: 6, nodeKeys: ['a'], raw: new Float32Array(6) };
  assert.throws(() => buildDrawPlanFromSoa(soa6, mapping, { columns: CUSTOM_COLUMNS }), RangeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa6, mapping, { columns: CUSTOM_COLUMNS }), RangeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, mapping, { columns: { x: 12 } }), RangeError);
  assert.throws(() => soaColumnSnapshot(soa, { columns: { x: 12 } }), RangeError);
});

test('column-map: commitSceneBuilderFromSoa 3-arg options { columns } forwards the custom column map', () => {
  const raw = makeCustomRaw();
  const soa = { boxCount: COUNT, stride: CUSTOM_STRIDE, nodeKeys: KEYS.slice(), raw };
  const mapping = mappingForSpecs();
  const slim = (items) => items.map((it) => ({
    nodeKey: it.nodeKey,
    rect: it.rect,
    width: it.width,
    height: it.height,
    contentRect: it.contentRect,
    baselineY: it.baselineY,
    lineCount: it.lineCount,
    opacity: it.opacity,
    subFlags: it.subFlags,
  }));
  const expected = slim(buildDrawPlanFromSoa(soa, mapping, { columns: CUSTOM_COLUMNS }).drawItems);

  // Regression: the 3rd-argument options form previously dropped columns, so readKernelSoa
  // fell back to stride-12 kernel columns and every rect field came from the wrong column.
  const threeArg = commitSceneBuilderFromSoa(soa, mapping, { columns: CUSTOM_COLUMNS });
  assert.deepEqual(slim(threeArg.drawItems), expected);
  assert.deepEqual(threeArg.columns, CUSTOM_COLUMNS);
  for (let i = 0; i < COUNT; i += 1) assertItemMatchesSentinels(threeArg.drawItems[i], i, KEYS[i]);

  // Explicit 4-argument form agrees field-for-field; explicit options.columns wins over a
  // source-level columns map there as well.
  const fourArg = commitSceneBuilderFromSoa(soa, mapping, {}, { columns: CUSTOM_COLUMNS });
  assert.deepEqual(slim(fourArg.drawItems), expected);
  assert.deepEqual(fourArg.columns, CUSTOM_COLUMNS);
  const fourArgOverride = commitSceneBuilderFromSoa(
    { ...soa, columns: { x: 99 } },
    mapping,
    {},
    { columns: CUSTOM_COLUMNS },
  );
  assert.deepEqual(slim(fourArgOverride.drawItems), expected);
  assert.deepEqual(fourArgOverride.columns, CUSTOM_COLUMNS);

  // Source-level columns flow through the 3-arg options form and are reported on the result.
  const sourceCols = commitSceneBuilderFromSoa({ ...soa, columns: CUSTOM_COLUMNS }, mapping);
  assert.deepEqual(slim(sourceCols.drawItems), expected);
  assert.deepEqual(sourceCols.columns, CUSTOM_COLUMNS);
});

test('column-map: inactive/overflow slots skip rows without shifting remaining rows off their columns', () => {
  const soa = makeSeparateSoa();
  const mapping = mappingForSpecs();

  // Mapping false and unmapped rows are skipped; surviving rows keep their own soaIndex columns.
  const skipped = buildDrawPlanFromSoa(soa, { k0: mapping.k0, k2: false });
  assert.equal(skipped.drawItems.length, 1);
  assert.equal(skipped.unmappedCount, 4);
  assertItemMatchesSentinels(skipped.drawItems[0], 0, 'k0', mapping.k0);

  // mapUnmapped:true maps missing keys as bare specs, but an explicit false stays skipped.
  const unmapped = buildDrawPlanFromSoa(soa, { k0: mapping.k0, k2: false }, { mapUnmapped: true });
  assert.deepEqual(unmapped.drawItems.map((it) => it.nodeKey), ['k0', 'k1', 'k3', 'k4']);
  assert.equal(unmapped.unmappedCount, 1);
  const unmappedRows = [[0, 0], [1, 1], [2, 3], [3, 4]];
  for (const [pos, row] of unmappedRows) {
    assertColumnFields(unmapped.drawItems[pos], row, KEYS[row]);
  }
  // Rows mapped through mapUnmapped:true carry the default bare spec (only mapped rows keep spec fields).
  assert.equal(unmapped.drawItems[0].id, 'item-0');
  assert.equal(unmapped.drawItems[1].id, 'soa:string:k1');
  assert.equal(unmapped.drawItems[2].id, 'soa:string:k3');

  // capacitySlots overflow: rows past capacity are counted and excluded, not shifted.
  const capped = buildDrawPlanFromSoa(soa, mapping, { capacitySlots: 3 });
  assert.equal(capped.drawItems.length, 3);
  assert.equal(capped.overflowCount, 2);
  assert.deepEqual(capped.overflowKeys, ['k3', 'k4']);
  assert.equal(capped.stats.instanceCount, 3);
  for (let i = 0; i < 3; i += 1) assertItemMatchesSentinels(capped.drawItems[i], i, KEYS[i], mapping[KEYS[i]]);

  // Sparse explicit slots keep their gap (0 and 2) with no compaction or aliasing.
  const sparse = buildDrawPlanFromSoa(soa, {
    k0: { ...mapping.k0, instanceSlot: 0 },
    k1: false,
    k2: false,
    k3: false,
    k4: { ...mapping.k4, instanceSlot: 2 },
  });
  assert.deepEqual(sparse.drawItems.map((it) => [it.nodeKey, it.slotIndexInPool]), [['k0', 0], ['k4', 2]]);
  assertItemMatchesSentinels(sparse.drawItems[0], 0, 'k0', mapping.k0);
  assertItemMatchesSentinels(sparse.drawItems[1], 4, 'k4', mapping.k4);

  // Kernel boxFlags is informational, not an inactivity flag: zeroed flags still draw items.
  const zeroFlags = makeSeparateSoa();
  zeroFlags.flags = zeroFlags.flags.map(() => 0);
  const zeroFlagsResult = buildDrawPlanFromSoa(zeroFlags, mapping);
  assert.equal(zeroFlagsResult.drawItems.length, COUNT);
  assert.deepEqual(zeroFlagsResult.drawItems.map((it) => it.rect[0]), KEYS.map((_, i) => sentinels(i).x));

  // visible:false and opacity:0 items keep their own column values in drawItems but are
  // suppressed from the plan (hiddenCount) without disturbing the visible items' columns.
  const hiddenMapping = mappingForSpecs();
  hiddenMapping.k1 = { ...hiddenMapping.k1, visible: false };
  hiddenMapping.k3 = { ...hiddenMapping.k3, opacity: 0 };
  const hidden = buildDrawPlanFromSoa(soa, hiddenMapping);
  assert.equal(hidden.drawItems.length, COUNT);
  for (let i = 0; i < COUNT; i += 1) {
    assertItemMatchesSentinels(hidden.drawItems[i], i, KEYS[i], hiddenMapping[KEYS[i]]);
  }
  assert.equal(hidden.drawItems[1].visible, false);
  assert.equal(hidden.plan.stats.hiddenCount, 2);
  assert.equal(hidden.stats.instanceCount, 3);
  const drawnKeys = hidden.plan.commands.flatMap((cmd) => (cmd.items ? cmd.items.map((it) => it.nodeKey) : []));
  assert.deepEqual(drawnKeys, ['k0', 'k2', 'k4']);
});

test('column-map: draw-item shape keys match downstream buildDrawPlan/buildOrderIb consumers', () => {
  const soa = makeSeparateSoa();
  const mapping = mappingForSpecs();
  mapping.k2 = { ...mapping.k2, positioned: true, zIndex: 4, localOrder: 2 };
  const result = buildDrawPlanFromSoa(soa, mapping);

  const requiredKeys = [
    'id', 'slotId', 'instanceSlot', 'slotIndexInPool', 'nodeKey', 'nodeId', 'soaIndex',
    'primitiveKind', 'primMode', 'programFamily', 'blendMode', 'textureSet', 'samplerMode',
    'scissorId', 'fragVariant', 'clipSetId', 'targetId', 'positioned', 'subOrder', 'visible',
    'stride', 'rect', 'width', 'height', 'contentRect', 'baselineY', 'lineCount', 'orderPath',
  ];
  result.drawItems.forEach((item, i) => {
    for (const key of requiredKeys) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(item, key),
        true,
        `draw item ${String(item.nodeKey)} missing consumed key ${key}`,
      );
    }
    assert.equal(Array.isArray(item.rect), true);
    assert.equal(item.rect.length, 4);
    assert.equal(Array.isArray(item.contentRect), true);
    assert.equal(item.contentRect.length, 4);
    assert.equal(Array.isArray(item.orderPath), true);
    assert.equal(Array.isArray(item.textureSet), true);
    assert.equal(item.textureSet.length, 2);
    assert.equal(typeof item.slotId, 'number');
    assert.equal(typeof item.nodeId, 'number');
    assert.equal(item.positioned, i === 2);
  });
  assert.equal(result.drawItems[2].positioned, true);
  assert.equal(result.drawItems[2].zIndex, 4);
  assert.equal(result.drawItems[2].localOrder, 2);

  // The draw item array feeds order.mjs buildDrawPlan directly and every field survives onto
  // the planned command items that renderer/order-ib consume.
  const plan = buildDrawPlan(result.drawItems, { clipInterner: result.clipInterner });
  assert.equal(plan.stats.instanceCount, COUNT);
  const plannedItems = plan.commands
    .filter((cmd) => cmd.kind !== 'barrier')
    .flatMap((cmd) => cmd.items);
  assert.equal(plannedItems.length, COUNT);
  const byKey = new Map(plannedItems.map((it) => [it.nodeKey, it]));
  for (let i = 0; i < COUNT; i += 1) {
    const s = sentinels(i);
    const it = byKey.get(KEYS[i]);
    assert.ok(it, `planned item for ${KEYS[i]}`);
    assert.deepEqual(it.rect, [s.x, s.y, s.w, s.h]);
    assert.equal(it.width, s.w);
    assert.equal(it.height, s.h);
    assert.deepEqual(it.contentRect, [s.contentX, s.contentY, s.contentW, s.contentH]);
    assert.equal(it.baselineY, s.baselineY);
    assert.equal(it.lineCount, s.lineCount);
    assert.equal(it.primMode, s.primMode);
    assert.equal(it.opacity, mapping[KEYS[i]].opacity);
  }
  assert.ok(result.ib.runs.length >= 1);
  assert.equal(result.ib.runs[0].stride, VEC_STRIDE);
  assert.equal(result.drawSubmissions.draws[0].stride, VEC_STRIDE);
  const drawInstances = result.drawSubmissions.draws.reduce((n, d) => n + d.count, 0);
  assert.equal(drawInstances, COUNT);
});
