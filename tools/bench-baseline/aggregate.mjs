import { FOUR_BLOCKS, summarize, median, roundTo, mutuallyExclusiveBare, mutuallyExclusiveTraced } from './stats.mjs';
import { DEFAULT_WINDOW_POLICY } from './lock-lib.mjs';

export const EB90FB9_LEDGER = Object.freeze({
  commit: 'eb90fb9',
  windowValid: true,
  viewport: '390x844',
  dpr: 1,
  source: '.team/work/perf/hflush1-ab-report-eb90fb9.md; audit/docs/06-QUALITY-GATES-AND-MILESTONES.md §1.1',
  frameMs: Object.freeze({ 'cold-deck': 97.5, 'cold-battle': 48.6, 'steady-deck': 72.0, 'steady-battle': 34.2 }),
  Lp: Object.freeze({ 'cold-deck': 47.9, 'cold-battle': 25.9, 'steady-deck': 39.65, 'steady-battle': 22.25 }),
  K: Object.freeze({ 'cold-deck': 9.9, 'cold-battle': 4.2, 'steady-deck': 9.2, 'steady-battle': 2.4 }),
  wasmMs: Object.freeze({ 'cold-deck': 5.2, 'cold-battle': 2.7, 'steady-deck': 4.45, 'steady-battle': 1.35 }),
  C: Object.freeze({ 'cold-deck': 16.4, 'cold-battle': 7.4, 'steady-deck': 12.65, 'steady-battle': 3.85 }),
  D: Object.freeze({ 'cold-deck': 22.8, 'cold-battle': 11.0, 'steady-deck': 8.95, 'steady-battle': 4.8 }),
  remainderMs: Object.freeze({ 'cold-deck': 0.6, 'cold-battle': 0.2, 'steady-deck': 0.6, 'steady-battle': 0.1 }),
  syncMs: Object.freeze({ 'cold-deck': 10.9, 'cold-battle': 9.3, 'steady-deck': 6.0, 'steady-battle': 5.7 }),
  rowT: Object.freeze({ 'cold-deck': 115.7, 'cold-battle': 72.7, 'steady-deck': 86.95, 'steady-battle': 53.35 }),
  rafGapApprox: Object.freeze({ 'cold-deck': 6.8, 'cold-battle': 13.9, 'steady-deck': 10.45, 'steady-battle': 14.2 }),
});

export const SAMPLE_VALIDITY_RULES = Object.freeze({
  excludeIf: [
    'record.excluded === true（事先声明的协议外标记）',
    'assertOk !== true（目标屏未通过业务可见性断言）',
    'targetVisibleEnd !== true（采样结束时目标屏不可见）',
    'peak.frameMs 非有限数值（未捕获到任何有效绘制帧）',
    'loadPct 为有限数值且 >= maxLoadPct（60%）',
  ],
  neverExcludeBy: '绝不按 frameMs 快慢或结果好坏剔除样本；不做事后挑绿重采样。',
  warmupDiscards: '非正式预备样本（如点击定位预热页）在采集前单独标记为 role=warmup，绝不混入正式 records。',
});

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function resolveMaxLoadPct(value) {
  return isFiniteNum(value) && value >= 0
    ? Math.min(value, DEFAULT_WINDOW_POLICY.maxLoadPct)
    : DEFAULT_WINDOW_POLICY.maxLoadPct;
}

export function partitionSamples(records, options = {}) {
  const maxLoadPct = resolveMaxLoadPct(options?.maxLoadPct);
  const kept = [];
  const excluded = [];
  for (const r of records || []) {
    const reasons = [];
    if (!r || typeof r !== 'object') { reasons.push('record-not-object'); }
    else {
      if (r.excluded === true) reasons.push(`explicit-excluded:${r.excludeReason || 'unspecified'}`);
      if (r.assertOk !== true) reasons.push('assertOk-false');
      if (r.targetVisibleEnd !== true) reasons.push('targetVisibleEnd-false');
      if (!r.peak || !isFiniteNum(r.peak.frameMs)) reasons.push('peak-frameMs-missing');
      const loadPct = r.loadPct;
      if (loadPct !== null && loadPct !== undefined && !isFiniteNum(loadPct)) reasons.push('loadPct-invalid');
      else if (isFiniteNum(loadPct) && loadPct >= maxLoadPct) reasons.push(`loadPct>=${maxLoadPct}`);
      if (!FOUR_BLOCKS.includes(r.block)) reasons.push('unknown-block');
    }
    if (reasons.length) excluded.push({ sampleId: r?.sampleId ?? null, block: r?.block ?? null, reasons });
    else kept.push(r);
  }
  return { kept, excluded };
}

function statsOf(list, getter, digits = 3) {
  return summarize(list.map((x) => getter(x)), digits);
}

export function summarizeBlockRecords(block, list, options = {}) {
  const mode = options.mode || 'bare';
  const frameVals = list.map((r) => Number(r.peak.frameMs));
  const layoutVals = list.map((r) => Number(r.peak.layoutMs));
  const paintVals = list.map((r) => Number(r.peak.paintMs ?? 0));
  const collectVals = list.map((r) => Number(r.peak.collectMs));
  const drawVals = list.map((r) => Number(r.peak.drawMs ?? 0));
  const cVals = list.map((r) => Number(r.peak.collectMs));
  const dVals = list.map((r) => Number(r.peak.paintMs) - Number(r.peak.collectMs));
  const remainderVals = list.map((r) => Number(r.peak.frameMs) - Number(r.peak.layoutMs) - Number(r.peak.paintMs));
  const lpBareVals = list.map((r) => Number(r.peak.layoutMs));
  const syncVals = list.map((r) => Number(r.syncMs));
  const pointerUpVals = list.map((r) => r.pointerUpSyncMs);
  const rowTVals = list.map((r) => Number(r.rowT));
  const wallVals = list.map((r) => r.wallToSettled);
  const gapPerSample = list.map((r) => Number(r.rowT) - Number(r.peak.frameMs) - Number(r.syncMs));
  const kpVals = mode === 'trace'
    ? list.map((r) => Number(r.peakTraceSum?.kernelMs ?? 0))
    : null;
  const lpTracedVals = mode === 'trace'
    ? list.map((r) => Number(r.peak.layoutMs) - Number(r.peakTraceSum?.kernelMs ?? 0))
    : null;
  const wasmVals = mode === 'trace'
    ? list.map((r) => Number(r.peakTraceSum?.wasmMs ?? 0))
    : null;
  const prepVals = mode === 'trace'
    ? list.map((r) => Number(r.peakTraceSum?.prepMs ?? 0))
    : null;

  const out = {
    block,
    mode,
    sampleCount: list.length,
    n: list.length,
    frameMs: statsOf(list, (r) => r.peak.frameMs),
    layoutMs: statsOf(list, (r) => r.peak.layoutMs),
    paintMs: statsOf(list, (r) => r.peak.paintMs),
    collectMs: statsOf(list, (r) => r.peak.collectMs),
    drawMs: statsOf(list, (r) => r.peak.drawMs),
    gpuMs: statsOf(list, (r) => r.peak.gpuMs ?? 0),
    backdropMs: statsOf(list, (r) => r.peak.diagBackdropMs ?? 0),
    backdropN: statsOf(list, (r) => r.peak.diagBackdropN ?? 0, 2),
    syncMs: statsOf(list, (r) => r.syncMs),
    pointerUpSyncMs: { ...summarize(pointerUpVals), requestedN: list.length },
    rowT: statsOf(list, (r) => r.rowT),
    wallToSettled: { ...summarize(wallVals), requestedN: list.length },
    gapMsPerSample: summarize(gapPerSample),
    gapMsFromMedians: roundTo(median(rowTVals) - median(frameVals) - median(syncVals), 3),
    exclusive: mode === 'trace'
      ? {
          Lp: summarize(lpTracedVals),
          K: summarize(kpVals),
          C: summarize(cVals),
          D: summarize(dVals),
          remainderMs: summarize(remainderVals),
          wasmMsSubsetOfK: summarize(wasmVals),
          prepMsSubsetOfLpApprox: summarize(prepVals),
        }
      : {
          layoutMs: summarize(layoutVals),
          C: summarize(cVals),
          D: summarize(dVals),
          remainderMs: summarize(remainderVals),
          layoutMsIncludesKernelMs: true,
          lpExactAvailable: false,
          lpUnavailableReason: '裸跑未开启 __typoraLayoutTrace，lastFrame 无 kernelMs 字段；精确 Lp=layoutMs-kernelMs 仅在另附插桩诊断轮给出，不得把裸跑 layoutMs 冒称 Lp。',
          note: '裸跑 __typoraLayoutTrace 未开启，lastFrame 不含 kernelMs；K/Lp 精确拆分仅在另附插桩诊断轮给出。Lp(裸)=layoutMs 未扣 K，非互斥同口径时请用互斥四项 layoutMs+C+D+remainderMs=frameMs。',
          LpUpperBoundEqualsLayoutMs: summarize(lpBareVals),
        },
    longFrames: {
      over16_7: frameVals.filter((v) => v > 16.7).length,
      over25: frameVals.filter((v) => v > 25).length,
      over40: frameVals.filter((v) => v > 40).length,
    },
    syncOver16_7: syncVals.filter((v) => v > 16.7).length,
    sampleIds: list.map((r) => r.sampleId),
  };
  if (mode === 'trace') {
    const perSampleExclusive = list.map((r) => mutuallyExclusiveTraced(r.peak, r.peakTraceSum || {}));
    out.perSampleMaxAbsIdentityResidual = roundTo(Math.max(0, ...perSampleExclusive.map((x) => Math.abs(x.identityResidual))), 6);
  } else {
    const perSampleExclusive = list.map((r) => mutuallyExclusiveBare(r.peak));
    out.perSampleMaxAbsIdentityResidual = roundTo(Math.max(0, ...perSampleExclusive.map((x) => Math.abs(x.identityResidual))), 6);
  }
  return out;
}

export function buildLedgerComparison(bareBlocks) {
  const rows = [];
  for (const block of FOUR_BLOCKS) {
    const b = bareBlocks?.[block] || null;
    const curFrame = b?.frameMs?.median ?? null;
    const histFrame = EB90FB9_LEDGER.frameMs[block];
    rows.push({
      block,
      currentFrameMsMedian: curFrame,
      eb90fb9FrameMsMedian: histFrame,
      frameMsDiffMs: curFrame !== null ? roundTo(curFrame - histFrame, 3) : null,
      frameMsChangePct: curFrame !== null ? roundTo(((curFrame - histFrame) / histFrame) * 100, 2) : null,
      frameMsRatio: curFrame !== null ? roundTo(curFrame / histFrame, 4) : null,
      currentSyncMsMedian: b?.syncMs?.median ?? null,
      eb90fb9SyncMsMedian: EB90FB9_LEDGER.syncMs[block],
      currentRowTMedian: b?.rowT?.median ?? null,
      eb90fb9RowTMedian: EB90FB9_LEDGER.rowT[block],
      currentWallToSettledMedian: b?.wallToSettled?.median ?? null,
    });
  }
  const ratios = rows.map((r) => r.frameMsRatio).filter((x) => x !== null);
  const geoHostFactor = ratios.length === 4
    ? roundTo(Math.exp(ratios.reduce((s, r) => s + Math.log(r), 0) / ratios.length), 4)
    : null;
  return {
    historicalCommit: EB90FB9_LEDGER.commit,
    currentNote: '#254 (squash 0425afe) 之后的锁定基线 c8b2f04；跨窗口非配对比较只作趋势对照，不作单变量 A/B 裁决。',
    geometricMeanFrameRatioVsEb90fb9: geoHostFactor,
    rows,
  };
}

export function aggregateFourBlocks(records, options = {}) {
  const { kept, excluded } = partitionSamples(records, options);
  const blocks = {};
  for (const block of FOUR_BLOCKS) {
    blocks[block] = summarizeBlockRecords(block, kept.filter((r) => r.block === block), options);
  }
  const sampleCounts = {};
  for (const block of FOUR_BLOCKS) sampleCounts[block] = blocks[block].sampleCount;
  const aggregate = {
    schemaVersion: 1,
    mode: options.mode || 'bare',
    label: options.label || 'four-blocks',
    generatedAt: new Date().toISOString(),
    totalRecordsInput: Array.isArray(records) ? records.length : 0,
    keptSamples: kept.length,
    excludedCount: excluded.length,
    excludedSamples: excluded,
    sampleCounts,
    validityRules: SAMPLE_VALIDITY_RULES,
    blocks,
  };
  if ((options.mode || 'bare') === 'bare') {
    aggregate.comparisonVsEb90fb9 = buildLedgerComparison(blocks);
  }
  return aggregate;
}

function checkStatConsistency(stat, label, problems) {
  if (!stat || typeof stat !== 'object') { problems.push(`${label}: missing stat`); return; }
  if (!Number.isInteger(stat.n) || stat.n < 0) { problems.push(`${label}: invalid n=${stat.n}`); return; }
  if (stat.n === 0) {
    for (const k of ['median', 'p50', 'p95', 'min', 'max']) {
      if (stat[k] !== null) problems.push(`${label}: n=0 but ${k}!=null`);
    }
    return;
  }
  for (const k of ['median', 'p50', 'p95', 'min', 'max']) {
    if (!isFiniteNum(stat[k])) problems.push(`${label}: ${k} is not finite number`);
  }
  if (stat.p50 !== stat.median) problems.push(`${label}: p50(${stat.p50}) !== median(${stat.median})`);
  if (!(stat.min <= stat.p50 && stat.p50 <= stat.median && stat.median <= stat.max)) {
    problems.push(`${label}: min<=median<=max violated`);
  }
  if (!(stat.min <= stat.p95 && stat.p95 <= stat.max)) {
    problems.push(`${label}: min<=p95<=max violated`);
  }
}

export function validateFourBlockAggregate(aggregate, options = {}) {
  const problems = [];
  if (!aggregate || typeof aggregate !== 'object') {
    return { ok: false, problems: ['aggregate is not an object'] };
  }
  const mode = aggregate.mode || 'bare';
  if (aggregate.blocks === null || typeof aggregate.blocks !== 'object') {
    return { ok: false, problems: ['aggregate.blocks missing'] };
  }
  for (const block of FOUR_BLOCKS) {
    const b = aggregate.blocks[block];
    if (!b) { problems.push(`missing block ${block}`); continue; }
    if (aggregate.sampleCounts?.[block] !== b.sampleCount) {
      problems.push(`${block}: sampleCounts(${aggregate.sampleCounts?.[block]}) != block.sampleCount(${b.sampleCount})`);
    }
    const metrics = [
      'frameMs', 'layoutMs', 'paintMs', 'collectMs', 'drawMs', 'syncMs', 'pointerUpSyncMs', 'rowT', 'wallToSettled', 'gapMsPerSample',
    ];
    for (const m of metrics) {
      if (m === 'pointerUpSyncMs' && !b.pointerUpSyncMs) continue;
      checkStatConsistency(b[m], `${block}.${m}`, problems);
    }
    if (b.pointerUpSyncMs) {
      if (Number.isInteger(b.pointerUpSyncMs.requestedN) && b.pointerUpSyncMs.requestedN !== b.sampleCount) {
        problems.push(`${block}: pointerUpSyncMs.requestedN(${b.pointerUpSyncMs.requestedN}) != sampleCount(${b.sampleCount})`);
      }
      if (b.pointerUpSyncMs.n > b.sampleCount) {
        problems.push(`${block}: pointerUpSyncMs.n(${b.pointerUpSyncMs.n}) > sampleCount(${b.sampleCount})`);
      }
    }
    if (b.wallToSettled.n !== b.sampleCount) {
      problems.push(`${block}: wallToSettled.n(${b.wallToSettled.n}) != sampleCount(${b.sampleCount})`);
    }
    for (const m of ['frameMs', 'layoutMs', 'collectMs', 'syncMs', 'rowT']) {
      if (b[m].n !== b.sampleCount) problems.push(`${block}.${m}.n(${b[m].n}) != sampleCount(${b.sampleCount})`);
    }
    for (const [m, st] of Object.entries(b.exclusive || {})) {
      if (st && typeof st === 'object' && Number.isInteger(st.n)) checkStatConsistency(st, `${block}.exclusive.${m}`, problems);
    }
    if (!(b.perSampleMaxAbsIdentityResidual >= 0 && b.perSampleMaxAbsIdentityResidual <= 0.05)) {
      problems.push(`${block}: perSampleMaxAbsIdentityResidual too large (${b.perSampleMaxAbsIdentityResidual})`);
    }
    if (options.checkMinimums !== false) {
      const defaultMin = DEFAULT_WINDOW_POLICY.minSampleCounts[block] ?? 0;
      const providedMin = (options.minSampleCounts || {})[block];
      const minN = (typeof providedMin === 'number' && Number.isInteger(providedMin) && providedMin >= 0)
        ? Math.max(defaultMin, providedMin)
        : defaultMin;
      if (b.sampleCount < minN) problems.push(`${block}: sampleCount ${b.sampleCount} < minimum ${minN}`);
    }
  }
  if (aggregate.excludedCount !== (Array.isArray(aggregate.excludedSamples) ? aggregate.excludedSamples.length : -1)) {
    problems.push('excludedCount != excludedSamples.length');
  }
  if ((aggregate.keptSamples + aggregate.excludedCount) !== aggregate.totalRecordsInput) {
    problems.push('keptSamples + excludedCount != totalRecordsInput');
  }
  return { ok: problems.length === 0, problems };
}
