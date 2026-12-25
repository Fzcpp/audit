import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IR_METRICS_SCHEMA_VERSION,
  CANONICAL_METRIC_FIELDS,
  TIER_KEYS,
  percentileSorted,
  summarizeValues,
  normalizeTierCounts,
  tierCountsToNumberMap,
  normalizeFrame,
  aggregateMetrics,
  deltaMetrics,
  buildReportMetrics,
  adaptMetrics,
} from '../../tools/harness/metrics-adapter.mjs';

const approx = (actual, expected, eps = 1e-9, msg) => {
  assert.equal(typeof actual, 'number', `${msg || 'value'} should be number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${msg || 'value'}: expected ${expected}, got ${actual}`);
};

test('percentileSorted / summarizeValues：mean/p50/p95/p99/min/max 与缺失/非有限计数', () => {
  assert.equal(percentileSorted([], 0.5), null);
  assert.equal(percentileSorted([5], 0.5), 5);
  assert.equal(percentileSorted([1, 2, 3, 4], 0.5), 2.5);
  approx(percentileSorted([1, 2, 3, 4], 0.95), 3.85);
  approx(percentileSorted([1, 2, 3, 4], 0.99), 3.97);
  assert.throws(() => percentileSorted([1], 1.1), /percentile q/);

  const stats = summarizeValues([10, 20, 30, 40]);
  assert.equal(stats.count, 4);
  assert.equal(stats.validCount, 4);
  assert.equal(stats.nullCount, 0);
  assert.equal(stats.nonFiniteCount, 0);
  assert.equal(stats.invalidCount, 0);
  assert.equal(stats.mean, 25);
  assert.equal(stats.p50, 25);
  approx(stats.p95, 38.5);
  approx(stats.p99, 39.7);
  assert.equal(stats.min, 10);
  assert.equal(stats.max, 40);
  assert.equal(stats.sum, 100);

  const dirty = summarizeValues([10, null, undefined, NaN, Infinity, '5']);
  assert.equal(dirty.count, 6);
  assert.equal(dirty.validCount, 1);
  assert.equal(dirty.nullCount, 2);
  assert.equal(dirty.nonFiniteCount, 3);
  assert.equal(dirty.invalidCount, 5);
  assert.equal(dirty.mean, 10);
  assert.equal(dirty.p50, 10);
  assert.equal(dirty.max, 10);

  const empty = summarizeValues([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.validCount, 0);
  assert.equal(empty.mean, null);
  assert.equal(empty.p50, null);
  assert.equal(empty.p95, null);
  assert.equal(empty.max, null);
});

test('normalizeTierCounts / tierCountsToNumberMap：语义键与 l1/l2/l3 别名 + 数值键映射', () => {
  assert.deepEqual(normalizeTierCounts({ slotPatch: 3, componentLocal: 4, domFallback: 5, pinnedL3: 1 }), {
    slotPatch: 3,
    componentLocal: 4,
    domFallback: 5,
    pinnedL3: 1,
  });
  assert.deepEqual(normalizeTierCounts({ l1: 7, l2: 2, l3: 1, pinnedComponents: 3 }), {
    slotPatch: 7,
    componentLocal: 2,
    domFallback: 1,
    pinnedL3: 3,
  });
  assert.deepEqual(normalizeTierCounts({ 1: 8, 2: 9, 3: 0 }), {
    slotPatch: 8,
    componentLocal: 9,
    domFallback: 0,
    pinnedL3: null,
  });
  assert.deepEqual(normalizeTierCounts(null), {
    slotPatch: null,
    componentLocal: null,
    domFallback: null,
    pinnedL3: null,
  });
  assert.deepEqual(tierCountsToNumberMap({ slotPatch: 8, componentLocal: 9, domFallback: 0, pinnedL3: 1 }), {
    1: 8,
    2: 9,
    3: 0,
  });
  assert.deepEqual(TIER_KEYS, ['slotPatch', 'componentLocal', 'domFallback', 'pinnedL3']);
});

test('normalizeFrame：嵌套 gl/domain/ir/row 展平、别名、缺失为 null、NaN 保留、tier/extensions', () => {
  const raw = {
    frameIndex: 2,
    segment: 'cold-deck',
    frameMs: 12.5,
    drawMs: NaN,
    layoutMs: 'not-a-number',
    syncLayoutMs: 3.5,
    wallToSettledMs: 41,
    row: { t: 115.7, firstPaint: 8.2 },
    runBuilds: 1,
    collectMs: 4.4,
    gl: {
      glDrawCallsUi: 12,
      glDrawCallsUiDirect: 7,
      glDrawCallsUiBuildRun: 5,
      glDrawCallsOther: 30,
      glDrawCallsUnknown: 2,
      fboSwitches: 4,
      programSwitches: 6,
      uniformCalls: 18,
      instanceRangeResubmits: 1,
      texUploads: 2,
    },
    domain: { kernelStepCalls: 3, canvasMeasureTextCalls: 0 },
    ir: {
      slotPatchesTotal: 11,
      collectItemAllocs: 0,
      cascadeVisitedNodes: 4,
    },
    tierCounts: { l1: 2, l2: 1, l3: 0, pinnedComponents: 0, kernelSteps: 3, patchSlots: 11, fullTreeScans: 0 },
    extra: { scenario: 'unit', customCounter: 7 },
  };
  const frame = normalizeFrame(raw);
  assert.equal(frame.frameIndex, 2);
  assert.equal(frame.segment, 'cold-deck');
  assert.equal(frame.frameMs, 12.5);
  assert.ok(Number.isNaN(frame.drawMs), 'NaN 保留给上方拒绝，不静默变 0');
  assert.equal(frame.layoutMs, null, '非 number 归一为 null');
  assert.equal(frame.syncMs, null, 'syncLayoutMs 不得冒充 syncMs');
  assert.equal(frame.syncLayoutMs, 3.5);
  assert.equal(frame.rowT, 115.7);
  assert.equal(frame.rowFirstPaint, 8.2);
  assert.equal(frame.wallToSettled, 41);
  assert.equal(frame.runBuilds, 1);
  assert.equal(frame.collectMs, 4.4);
  assert.equal(frame.glDrawCallsUi, 12);
  assert.equal(frame.glDrawCallsUiDirect, 7);
  assert.equal(frame.glDrawCallsUiBuildRun, 5);
  assert.equal(frame.glDrawCallsOther, 30);
  assert.equal(frame.glDrawCallsUnknown, 2);
  assert.equal(frame.fboSwitches, 4);
  assert.equal(frame.programSwitches, 6);
  assert.equal(frame.uniformCalls, 18);
  assert.equal(frame.instanceRangeResubmits, 1);
  assert.equal(frame.texUploads, 2);
  assert.equal(frame.kernelStepCalls, 3);
  assert.equal(frame.canvasMeasureTextCalls, 0);
  assert.equal(frame.slotPatchesTotal, 11);
  assert.equal(frame.collectItemAllocs, 0);
  assert.equal(frame.cascadeVisitedNodes, 4);
  assert.equal(frame.layoutKernelSteps, 3, 'tierCounts.kernelSteps 回填扩展位');
  assert.equal(frame.fullTreeScans, 0);
  assert.deepEqual(frame.tierCounts, { slotPatch: 2, componentLocal: 1, domFallback: 0, pinnedL3: 0 });
  assert.deepEqual(frame.tierCountsByNumber, { 1: 2, 2: 1, 3: 0 });
  assert.deepEqual(frame.extensions, { scenario: 'unit', customCounter: 7 });
  // 未提供字段为 null，而不是 0
  assert.equal(frame.paintMs, null);
  assert.equal(frame.gpuMs, null);
  assert.equal(frame.kernelMs, null);
  assert.equal(frame.irInstanceDrawCalls, null);

  // 直接 tierCounts 数字键 + aliases
  const frame2 = normalizeFrame({
    frameMs: 1,
    tierCounts: { 1: 5, 2: 6, 3: 0, pinnedL3: 2 },
    glDrawCallsUi: 9,
  });
  assert.equal(frame2.glDrawCallsUi, 9);
  assert.deepEqual(frame2.tierCounts, { slotPatch: 5, componentLocal: 6, domFallback: 0, pinnedL3: 2 });
  assert.equal(frame2.segment, null);
  assert.throws(() => normalizeFrame(null), /expects a raw frame object/);
  assert.throws(() => normalizeFrame([]), /expects a raw frame object/);
});

test('aggregateMetrics：逐字段 mean/p50/p95/max + valid/null/nonFinite 计数 + tierCounts 聚合', () => {
  const frames = [
    { frameMs: 10, drawMs: 1, kernelStepCalls: 0, canvasMeasureTextCalls: 0, layoutMs: 5, tierCounts: { slotPatch: 1, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 20, drawMs: 2, kernelStepCalls: 0, canvasMeasureTextCalls: 0, layoutMs: NaN, tierCounts: { slotPatch: 2, componentLocal: 1, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 30, drawMs: null, kernelStepCalls: 1, canvasMeasureTextCalls: 0, layoutMs: 7, tierCounts: { slotPatch: 0, componentLocal: 0, domFallback: 1, pinnedL3: 0 } },
    { frameMs: 40, drawMs: 4, kernelStepCalls: 0, canvasMeasureTextCalls: 2, layoutMs: 9, tierCounts: { slotPatch: 3, componentLocal: 0, domFallback: 0, pinnedL3: 1 } },
  ];
  const agg = aggregateMetrics(frames);
  assert.equal(agg.sampleCount, 4);
  for (const field of ['frameMs', 'drawMs', 'layoutMs', 'syncMs', 'wallToSettled', 'rowT', 'kernelStepCalls', 'canvasMeasureTextCalls', 'glDrawCallsUi', 'glDrawCallsOther', 'runBuilds', 'collectMs']) {
    assert.ok(agg.metrics[field], `缺少指标 ${field}`);
  }
  assert.deepEqual(agg.fields, CANONICAL_METRIC_FIELDS.slice());
  assert.equal(agg.metrics.frameMs.mean, 25);
  assert.equal(agg.metrics.frameMs.p50, 25);
  approx(agg.metrics.frameMs.p95, 38.5);
  assert.equal(agg.metrics.frameMs.max, 40);
  assert.equal(agg.metrics.frameMs.min, 10);
  assert.equal(agg.metrics.frameMs.sum, 100);
  assert.equal(agg.metrics.frameMs.validCount, 4);

  assert.equal(agg.metrics.drawMs.validCount, 3);
  assert.equal(agg.metrics.drawMs.nullCount, 1);
  approx(agg.metrics.drawMs.mean, 7 / 3);
  assert.equal(agg.metrics.drawMs.p50, 2);
  approx(agg.metrics.drawMs.p95, 3.8);
  assert.equal(agg.metrics.drawMs.max, 4);

  assert.equal(agg.metrics.layoutMs.validCount, 3);
  assert.equal(agg.metrics.layoutMs.nonFiniteCount, 1, 'NaN 样本计入 nonFiniteCount，供 gate 拒绝');
  assert.equal(agg.metrics.layoutMs.invalidCount, 1);
  assert.equal(agg.metrics.layoutMs.mean, 7);

  assert.equal(agg.metrics.kernelStepCalls.sum, 1);
  assert.equal(agg.metrics.kernelStepCalls.mean, 0.25);
  assert.equal(agg.metrics.kernelStepCalls.max, 1);
  assert.equal(agg.metrics.canvasMeasureTextCalls.sum, 2);
  assert.equal(agg.metrics.syncMs.validCount, 0);
  assert.equal(agg.metrics.syncMs.mean, null);

  assert.equal(agg.tierCounts.slotPatch.mean, 1.5);
  assert.equal(agg.tierCounts.domFallback.sum, 1);
  assert.equal(agg.tierCounts.pinnedL3.max, 1);
  assert.equal(agg.tierCountsByNumber[1], agg.tierCounts.slotPatch);

  const empty = aggregateMetrics([]);
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.metrics.frameMs.validCount, 0);
  assert.equal(empty.metrics.frameMs.mean, null);
  assert.equal(empty.tierCounts.slotPatch.mean, null);
  assert.throws(() => aggregateMetrics(null), /frames must be an array/);
});

test('deltaMetrics：严格等长配对逐帧差，mean/p50/p95/max 与缺失/非有限传播', () => {
  const before = [
    { frameMs: 10, drawMs: 1, tierCounts: { slotPatch: 1, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 20, drawMs: 2, tierCounts: { slotPatch: 2, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 30, drawMs: null, tierCounts: { slotPatch: 3, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 40, drawMs: 4, tierCounts: { slotPatch: 4, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
  ];
  const after = [
    { frameMs: 12, drawMs: 2, tierCounts: { slotPatch: 2, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 19, drawMs: 1, tierCounts: { slotPatch: 2, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 33, drawMs: 5, tierCounts: { slotPatch: 4, componentLocal: 1, domFallback: 0, pinnedL3: 0 } },
    { frameMs: 40, drawMs: 4, tierCounts: { slotPatch: 4, componentLocal: 0, domFallback: 0, pinnedL3: 0 } },
  ];
  const delta = deltaMetrics(before, after);
  assert.equal(delta.pairCount, 4);
  const fm = delta.metrics.frameMs;
  assert.equal(fm.validCount, 4);
  assert.equal(fm.mean, 1); // diffs: 2,-1,3,0 → mean 1
  assert.equal(fm.p50, 1);
  approx(fm.p95, 2.85);
  assert.equal(fm.min, -1, 'delta 允许负值（表示变快）');
  assert.equal(fm.max, 3);
  const dm = delta.metrics.drawMs;
  assert.equal(dm.validCount, 3);
  assert.equal(dm.nullCount, 1, '任一臂 null → 配对差 null');
  assert.equal(dm.mean, 0); // 1,-1,0
  assert.equal(dm.max, 1);
  assert.equal(delta.tierCounts.slotPatch.validCount, 4);
  assert.equal(delta.tierCounts.slotPatch.mean, 0.5);
  assert.equal(delta.tierCounts.componentLocal.max, 1);

  assert.throws(() => deltaMetrics(before, after.slice(0, 3)), /equal sample counts/);
  assert.throws(() => deltaMetrics(null, after), /frames must be an array/);

  // NaN 传播
  const nanDelta = deltaMetrics([{ frameMs: 10 }], [{ frameMs: NaN }]);
  assert.equal(nanDelta.metrics.frameMs.validCount, 0);
  assert.equal(nanDelta.metrics.frameMs.nonFiniteCount, 1);
  assert.equal(nanDelta.metrics.frameMs.mean, null);
});

test('buildReportMetrics / adaptMetrics：合并 lastFrame + glSnapshot + domainSnapshot + irSnapshot + tiers', () => {
  assert.equal(adaptMetrics, buildReportMetrics);
  assert.equal(IR_METRICS_SCHEMA_VERSION, 1);

  const report = buildReportMetrics({
    source: 'unit-harness',
    tag: 'cold-deck',
    frames: [
      {
        frameMs: 10,
        drawMs: 2,
        layoutMs: 3,
        collectMs: 1.5,
        runBuilds: 1,
        syncMs: 4,
        row: { t: 120, firstPaint: 9 },
        wallToSettledMs: 45,
        tierCounts: { l1: 2, l2: 1, l3: 0 },
      },
      {
        frameMs: 20,
        drawMs: 2,
        layoutMs: 4,
        collectMs: 2.5,
        runBuilds: 0,
        syncMs: 6,
        row: { t: 80, firstPaint: 7 },
        wallToSettledMs: 35,
        tierCounts: { l1: 1, l2: 0, l3: 1, pinnedL3: 0 },
      },
    ],
    glSnapshot: {
      frames: [
        { frame: 1, glDrawCallsUi: 3, glDrawCallsUiDirect: 3, glDrawCallsUiBuildRun: 0, glDrawCallsOther: 10, glDrawCallsUnknown: 0, fboSwitches: 2, programSwitches: 3, uniformCalls: 7, instanceRangeResubmits: 0, texUploads: 1 },
        { frame: 2, glDrawCallsUi: 5, glDrawCallsUiDirect: 2, glDrawCallsUiBuildRun: 3, glDrawCallsOther: 12, glDrawCallsUnknown: 1, fboSwitches: 4, programSwitches: 5, uniformCalls: 9, instanceRangeResubmits: 1, texUploads: 2 },
      ],
    },
    domainSnapshot: {
      frames: [
        { frame: 1, kernelStepCalls: 1, canvasMeasureTextCalls: 0 },
        { frame: 2, kernelStepCalls: 0, canvasMeasureTextCalls: 2 },
      ],
    },
    irSnapshot: {
      frames: [
        { frame: 1, slotPatchesTotal: 5, collectItemAllocs: 2, irInstanceDrawCalls: 3 },
        { frame: 2, slotPatchesTotal: 8, collectItemAllocs: 0, irInstanceDrawCalls: 5 },
      ],
    },
    tierCounts: { slotPatch: 1, componentLocal: 0, domFallback: 0, pinnedL3: 0 },
    windowValid: true,
    window: { preChromeCount: 0, lockHeldThroughout: true },
    env: { chromeVersion: 'test' },
    extensions: { scenario: 'unit' },
  }, { extraFields: ['customMetric'] });

  assert.equal(report.irMetricsSchemaVersion, 1);
  assert.equal(report.source, 'unit-harness');
  assert.equal(report.tag, 'cold-deck');
  assert.equal(report.sampleCount, 2);
  assert.equal(report.windowValid, true);
  assert.deepEqual(report.window, { preChromeCount: 0, lockHeldThroughout: true });
  assert.deepEqual(report.env, { chromeVersion: 'test' });
  assert.deepEqual(report.extensions, { scenario: 'unit' });

  for (const field of [
    'frameMs', 'drawMs', 'layoutMs', 'syncMs', 'wallToSettled', 'rowT', 'rowFirstPaint',
    'runBuilds', 'collectMs', 'gpuMs', 'buildRunMs',
    'kernelStepCalls', 'canvasMeasureTextCalls',
    'glDrawCallsUi', 'glDrawCallsUiDirect', 'glDrawCallsUiBuildRun', 'glDrawCallsOther', 'glDrawCallsUnknown',
    'fboSwitches', 'programSwitches', 'uniformCalls', 'instanceRangeResubmits', 'texUploads',
    'slotPatchesTotal', 'collectItemAllocs', 'irInstanceDrawCalls',
  ]) {
    assert.ok(report.metrics[field], `报告 metrics 缺少 ${field}`);
  }
  assert.equal(report.metrics.frameMs.mean, 15);
  assert.equal(report.metrics.frameMs.p50, 15);
  assert.equal(report.metrics.frameMs.max, 20);
  approx(report.metrics.frameMs.p95, 19.5);
  assert.equal(report.metrics.drawMs.mean, 2);
  assert.equal(report.metrics.layoutMs.mean, 3.5);
  assert.equal(report.metrics.syncMs.mean, 5);
  assert.equal(report.metrics.wallToSettled.mean, 40);
  assert.equal(report.metrics.wallToSettled.max, 45);
  assert.equal(report.metrics.rowT.mean, 100);
  assert.equal(report.metrics.rowFirstPaint.mean, 8);
  assert.equal(report.metrics.runBuilds.mean, 0.5);
  assert.equal(report.metrics.collectMs.mean, 2);
  assert.equal(report.metrics.kernelStepCalls.mean, 0.5);
  assert.equal(report.metrics.kernelStepCalls.sum, 1);
  assert.equal(report.metrics.canvasMeasureTextCalls.sum, 2);
  assert.equal(report.metrics.glDrawCallsUi.mean, 4);
  assert.equal(report.metrics.glDrawCallsUi.sum, 8);
  assert.equal(report.metrics.glDrawCallsUiBuildRun.sum, 3);
  assert.equal(report.metrics.glDrawCallsOther.mean, 11);
  assert.equal(report.metrics.glDrawCallsUnknown.sum, 1);
  assert.equal(report.metrics.fboSwitches.sum, 6);
  assert.equal(report.metrics.programSwitches.sum, 8);
  assert.equal(report.metrics.uniformCalls.mean, 8);
  assert.equal(report.metrics.instanceRangeResubmits.sum, 1);
  assert.equal(report.metrics.texUploads.sum, 3);
  assert.equal(report.metrics.slotPatchesTotal.sum, 13);
  assert.equal(report.metrics.collectItemAllocs.mean, 1);

  // 逐帧合并结果
  assert.equal(report.frames.length, 2);
  assert.equal(report.frames[0].glDrawCallsUi, 3);
  assert.equal(report.frames[0].kernelStepCalls, 1);
  assert.equal(report.frames[0].slotPatchesTotal, 5);
  assert.equal(report.frames[0].rowT, 120);
  assert.equal(report.frames[0].wallToSettled, 45);
  assert.equal(report.frames[0].syncMs, 4);
  assert.equal(report.frames[1].glDrawCallsUiBuildRun, 3);
  assert.equal(report.frames[1].canvasMeasureTextCalls, 2);
  assert.equal(report.frames[1].irInstanceDrawCalls, 5);

  // tierCounts：逐帧各自 tierCounts 优先于顶层 tierCounts
  assert.deepEqual(report.frames[0].tierCounts, { slotPatch: 2, componentLocal: 1, domFallback: 0, pinnedL3: null });
  assert.deepEqual(report.frames[1].tierCounts, { slotPatch: 1, componentLocal: 0, domFallback: 1, pinnedL3: 0 });
  assert.equal(report.tierCounts.slotPatch.mean, 1.5);
  assert.equal(report.tierCounts.domFallback.max, 1);
  assert.deepEqual(report.frames[0].tierCountsByNumber, { 1: 2, 2: 1, 3: 0 });
});

test('buildReportMetrics 支持数组输入、顶层 tierCounts 回填、extensions/extra 与缺失样本', () => {
  const report = buildReportMetrics([
    { frameMs: 8, gl: { glDrawCallsUi: 2, glDrawCallsOther: 4 }, domain: { kernelStepCalls: 0, canvasMeasureTextCalls: 0 } },
    { frameMs: 12, gl: { glDrawCallsUi: 4, glDrawCallsOther: 6 }, domain: { kernelStepCalls: 1, canvasMeasureTextCalls: 3 } },
  ], { source: 'array-input', extraFields: ['custom'] });
  assert.equal(report.source, 'array-input');
  assert.equal(report.sampleCount, 2);
  assert.equal(report.metrics.frameMs.mean, 10);
  assert.equal(report.metrics.glDrawCallsUi.mean, 3);
  assert.equal(report.metrics.glDrawCallsOther.mean, 5);
  assert.equal(report.metrics.kernelStepCalls.sum, 1);
  assert.equal(report.metrics.canvasMeasureTextCalls.sum, 3);
  assert.equal(report.windowValid, null);

  const withTopTiers = buildReportMetrics({
    frames: [{ frameMs: 1 }, { frameMs: 2 }],
    tierCounts: { slotPatch: 4, componentLocal: 2, domFallback: 1, pinnedL3: 0 },
    extensions: { a: 1 },
    extra: { b: 2 },
  });
  assert.equal(withTopTiers.frames[0].tierCounts.slotPatch, 4);
  assert.equal(withTopTiers.tierCounts.slotPatch.mean, 4);
  assert.equal(withTopTiers.tierCounts.pinnedL3.mean, 0);
  assert.deepEqual(withTopTiers.extensions, { a: 1, b: 2 });

  // 输入为空 → 0 样本、所有 stats null（供 gate 以 0 匹配样本失败）
  const empty = buildReportMetrics({ frames: [] });
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.metrics.frameMs.validCount, 0);
  assert.equal(empty.metrics.frameMs.mean, null);
  assert.equal(empty.tierCounts.slotPatch.mean, null);
});


test('M210 buildReportMetrics：outerMeta / exclusiveWindow 仅在显式提供时透传，缺省绝不写入 null 键', () => {
  const outerMeta = { windowValid: true, probes: { preWindow: { pass: true, ratioValues: [1] } } };
  const withMeta = buildReportMetrics({
    frames: [{ frameMs: 10 }],
    windowValid: true,
    outerMeta,
    exclusiveWindow: true,
  });
  assert.equal(withMeta.outerMeta, outerMeta);
  assert.equal(withMeta.exclusiveWindow, true);
  assert.equal(Object.prototype.hasOwnProperty.call(withMeta, 'outerMeta'), true);

  const withoutMeta = buildReportMetrics({ frames: [{ frameMs: 10 }], windowValid: true });
  assert.equal(Object.prototype.hasOwnProperty.call(withoutMeta, 'outerMeta'), false, '缺省不得含 outerMeta 键（null 会被 perf-gate 判为已提供但失败关闭）');
  assert.equal(Object.prototype.hasOwnProperty.call(withoutMeta, 'exclusiveWindow'), false);

  const arrayInput = buildReportMetrics([{ frameMs: 10 }]);
  assert.equal(Object.prototype.hasOwnProperty.call(arrayInput, 'outerMeta'), false);

  // 显式传 outerMeta: null 时原样透传（由 perf-gate 失败关闭，不在 adapter 洗白）
  const explicitNull = buildReportMetrics({ frames: [{ frameMs: 10 }], outerMeta: null });
  assert.equal(explicitNull.outerMeta, null);
});
