import { performance } from 'node:perf_hooks';

import { applySlotOps } from '../../src/ir/slots.mjs';
import { TransitionManager } from '../../src/transition/color-tween.mjs';
import {
  applyBakedPatchToBlock,
  normalizeInstanceBlock,
  blocksByteIdentical,
} from '../state-baker/state-patch-core.mjs';
import { buildIdempotentCardStates } from './pipeline.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickClock(clock) {
  if (typeof clock === 'function') return clock;
  return () => performance.now();
}

export async function runScenarioA(createPipeline) {
  const pipeline1 = await createPipeline();
  const h1 = pipeline1.buildHandHtml();
  const h2 = pipeline1.buildHandHtml({ selectedIndex: 1, selectedLabelSuffix: '·选中', rarityForSelected: 'epic' });

  const unmergedPipeline1 = await createPipeline();
  const unmergedOpenDeck = unmergedPipeline1.commitUnmergedSequence([h1, h2]);

  const w1 = pipeline1.applyWrite({ type: 'innerHTML', html: h1 });
  const w2 = pipeline1.applyWrite({ type: 'innerHTML', html: h2 });
  const flushOpenDeck = pipeline1.flushFrame();

  const pipeline2Unmerged = await createPipeline();
  const pipeline2Merged = await createPipeline();
  const baseHtml = pipeline2Merged.buildHandHtml();
  pipeline2Unmerged.applyWrite({ type: 'innerHTML', html: baseHtml });
  pipeline2Unmerged.flushFrame();
  pipeline2Merged.applyWrite({ type: 'innerHTML', html: baseHtml });
  pipeline2Merged.flushFrame();

  const textWrites5 = [1, 2, 3, 4, 5].map((k) => baseHtml.replace('骑士</span>', `骑士·${k}</span>`));
  const unmergedText5 = pipeline2Unmerged.commitUnmergedSequence(textWrites5);

  const writeResults5 = textWrites5.map((html) => pipeline2Merged.applyWrite({ type: 'innerHTML', html }));
  const flushText5 = pipeline2Merged.flushFrame();
  const lastFragText5 = pipeline2Merged.fragmentLog[pipeline2Merged.fragmentLog.length - 1];

  const mixedWrites5 = [1, 2, 3, 4, 5].map((k) => pipeline2Merged.buildHandHtml({
    selectedIndex: k % 2 === 1 ? 1 : 2,
    selectedLabelSuffix: `·s${k}`,
    rarityForSelected: k % 2 === 1 ? 'rare' : 'epic',
  }));
  const pipeline3Unmerged = await createPipeline();
  const pipeline3Merged = await createPipeline();
  pipeline3Unmerged.applyWrite({ type: 'innerHTML', html: baseHtml });
  pipeline3Unmerged.flushFrame();
  pipeline3Merged.applyWrite({ type: 'innerHTML', html: baseHtml });
  pipeline3Merged.flushFrame();
  const unmergedMixed5 = pipeline3Unmerged.commitUnmergedSequence(mixedWrites5);
  for (const html of mixedWrites5) pipeline3Merged.applyWrite({ type: 'innerHTML', html });
  const flushMixed5 = pipeline3Merged.flushFrame();
  const lastFragMixed5 = pipeline3Merged.fragmentLog[pipeline3Merged.fragmentLog.length - 1];

  return {
    openDeckTwoWrites: {
      writeActions: [w1.action, w2.action],
      mergedDomCommitCalls: flushOpenDeck.domCommitCalls,
      mergedReconcileCalls: flushOpenDeck.reconcileCalls,
      mergedCoalescedCount: flushOpenDeck.coalescer.coalescedCount,
      mergedDomOps: pipeline1.fragmentLog[pipeline1.fragmentLog.length - 1].domOpCount,
      unmergedDomCommitCalls: unmergedOpenDeck.commits,
      unmergedDomOps: unmergedOpenDeck.totalDomOps,
      unmergedPerWrite: unmergedOpenDeck.perWrite,
      domCommitRatio: flushOpenDeck.domCommitCalls / Math.max(1, unmergedOpenDeck.commits),
      domWorkloadRatio: flushOpenDeck.domCommitCalls > 0
        ? (pipeline1.fragmentLog[pipeline1.fragmentLog.length - 1].domOpCount / Math.max(1, unmergedOpenDeck.totalDomOps))
        : 0,
    },
    pureTextFiveWrites: {
      writeActions: writeResults5.map((r) => r.action),
      slotUpdateCounts: writeResults5.map((r) => r.slotUpdateCount),
      slotKinds: writeResults5.map((r) => r.slotKinds),
      unmergedDomCommitCalls: unmergedText5.commits,
      unmergedDomOps: unmergedText5.totalDomOps,
      unmergedTextWrites: unmergedText5.totalTextWrites,
      mergedDomCommitCalls: flushText5.domCommitCalls,
      mergedReconcileCalls: flushText5.reconcileCalls,
      mergedCoalescedCount: flushText5.coalescer.coalescedCount,
      mergedSlotUpdates: lastFragText5.slotUpdateCount || 0,
      mergedTextWrites: lastFragText5.textWrites || 0,
      mergedStateWrites: lastFragText5.stateWrites || 0,
      pureTextShortCircuit: lastFragText5.pureTextOnly === true,
      fingerprintMatchesTarget: lastFragText5.fingerprintMatchesTarget === true,
      layoutDeltaCalls: flushText5.layoutDeltaCalls,
      kernelSteps: flushText5.kernelSteps,
      domCommitReductionRatio: flushText5.domCommitCalls / Math.max(1, unmergedText5.commits),
      slotWriteReductionRatio: (lastFragText5.domOpCount || 0) / Math.max(1, unmergedText5.totalDomOps),
      beforeAfterDomWorkRatio: `${lastFragText5.domOpCount || 0}/${unmergedText5.totalDomOps}`,
    },
    mixedClassAndTextFiveWrites: {
      unmergedDomCommitCalls: unmergedMixed5.commits,
      unmergedDomOps: unmergedMixed5.totalDomOps,
      mergedDomCommitCalls: flushMixed5.domCommitCalls,
      mergedReconcileCalls: flushMixed5.reconcileCalls,
      mergedCoalescedCount: flushMixed5.coalescer.coalescedCount,
      mergedPath: lastFragMixed5.path || 'reconcile-bridge',
      mergedAction: lastFragMixed5.action,
      mergedDomOps: lastFragMixed5.domOpCount || 0,
      hasStateChange: lastFragMixed5.hasStateChange === true,
      finalDomContainsLastSuffix: pipeline3Merged.getVirtualDomHtml().includes('·s5'),
    },
  };
}

export async function runScenarioB(createPipeline, timingOptions = {}) {
  const pipeline = await createPipeline();
  pipeline.flushFrame();

  const counterStart = pipeline.snapshotCounters();
  const glSubDataStart = pipeline.gl.callsTo('bufferSubData').length;
  const rawUpdates = timingOptions.updatesPerKind;
  if (rawUpdates !== undefined && (!Number.isInteger(rawUpdates) || rawUpdates < 0)) {
    throw new RangeError(`runScenarioB: timingOptions.updatesPerKind must be a non-negative integer, got ${rawUpdates}`);
  }
  const updatesPerKind = rawUpdates === undefined ? 300 : rawUpdates;

  for (let i = 0; i < updatesPerKind; i += 1) {
    const sec = 120 - (i % 120);
    const text = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    pipeline.applyWrite({ type: 'set-hud-text', target: 'timer', text });
    pipeline.applyWrite({ type: 'set-hud-text', target: 'elixir', text: String(4 + (i % 2)) });
    if (i % 3 === 2) pipeline.flushFrame();
  }
  const finalFlush = pipeline.flushFrame();

  const counterEnd = pipeline.snapshotCounters();
  const subCalls = pipeline.gl.callsTo('bufferSubData').slice(glSubDataStart);
  let mockGlSubDataBytes = 0;
  let maxSingleSubDataBytes = 0;
  for (const c of subCalls) {
    const view = c.args[2];
    const len = view && typeof view.byteLength === 'number' ? view.byteLength : Number(c.args[3] || 0);
    mockGlSubDataBytes += len;
    if (len > maxSingleSubDataBytes) maxSingleSubDataBytes = len;
  }
  const incrementalUploadedBytes = counterEnd.uploadedBytes - counterStart.uploadedBytes;
  const fullPoolUploadBaselineBytes = pipeline.totalGpuPoolByteLength * updatesPerKind * 2;
  const timerPoolFullUploadBytes = 2048 * updatesPerKind * 2;
  const ratioToFullPoolPct = (incrementalUploadedBytes / Math.max(1, fullPoolUploadBaselineBytes)) * 100;
  const ratioToTimerPoolPct = (incrementalUploadedBytes / Math.max(1, timerPoolFullUploadBytes)) * 100;

  const l1WritesDelta = counterEnd.l1Writes - counterStart.l1Writes;
  const kernelStepDelta = counterEnd.kernelStepCount - counterStart.kernelStepCount;
  const kernelStepsFieldDelta = counterEnd.kernelSteps - counterStart.kernelSteps;
  const layoutDeltaDelta = (counterEnd.layoutDeltaCalls - counterStart.layoutDeltaCalls)
    + (counterEnd.bridgeDeltaRequests - counterStart.bridgeDeltaRequests)
    + (counterEnd.schedulerKernelDeltaCalls - counterStart.schedulerKernelDeltaCalls);

  const clock = pickClock(timingOptions.clock);
  const K = 100;
  const batchRepetitions = timingOptions.batchRepetitions || 20;
  const warmupBatches = timingOptions.warmupBatches === undefined ? 5 : timingOptions.warmupBatches;
  for (let b = 0; b < warmupBatches; b += 1) {
    for (let i = 0; i < K; i += 1) {
      pipeline.applyWrite({ type: 'set-hud-text', target: 'timer', text: `${b % 2}:${String(i % 60).padStart(2, '0')}` });
    }
    pipeline.uploader.clearDirty();
  }
  pipeline.uploader.clearDirty();

  const batchDurationsMs = [];
  const wallStart = clock();
  for (let b = 0; b < batchRepetitions; b += 1) {
    const batchStart = clock();
    for (let i = 0; i < K; i += 1) {
      const sec = 120 - ((b * K + i) % 120);
      pipeline.applyWrite({ type: 'set-hud-text', target: 'timer', text: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` });
    }
    const batchEnd = clock();
    batchDurationsMs.push(batchEnd - batchStart);
    pipeline.uploader.clearDirty();
  }
  const wallElapsedMs = clock() - wallStart;

  const kAmortized = pipeline.batchAmortizedDurationMs(wallElapsedMs, batchRepetitions, K, {
    timerResolutionMs: 0.1,
    crossOriginIsolated: false,
  });
  const sortedBatch = batchDurationsMs.slice().sort((a, b) => a - b);
  const batchMedianMs = sortedBatch.length ? sortedBatch[Math.floor(sortedBatch.length / 2)] : 0;
  const perUpdateFromBatchMedianMs = batchMedianMs / K;
  const measuredBatchClock = pipeline.measureBatchLoop(batchRepetitions, K, () => {
    pipeline.applyWrite({ type: 'set-hud-text', target: 'timer', text: '1:59' });
  }, { clock: () => clock(), timerResolutionMs: 0.1, updatesPerFnCall: 1 });
  pipeline.uploader.clearDirty();

  // Measure single-slot pure L1 updates (no staging/GL flush, no log allocation) with K=100 amortization
  const pureSlotK = 100;
  const pureSlotBatches = 40;
  const timerCycleStrings = Array.from({ length: 120 }, (_, i) => {
    const sec = 120 - i;
    return `${Math.floor(sec/60)}:${String(sec%60).padStart(2,'0')}`;
  });
  for (let b = 0; b < 5; b += 1) {
    for (let i = 0; i < pureSlotK; i += 1) pipeline.runtime.updateTextSlot(pipeline.timerHandle, 'timerText', timerCycleStrings[i % timerCycleStrings.length]);
    pipeline.runtime.clearDirty(pipeline.timerHandle);
  }
  const pureBatchDurations = [];
  const pureWallStart = clock();
  for (let b = 0; b < pureSlotBatches; b += 1) {
    const s0 = clock();
    for (let i = 0; i < pureSlotK; i += 1) {
      pipeline.runtime.updateTextSlot(pipeline.timerHandle, 'timerText', timerCycleStrings[(b * pureSlotK + i) % timerCycleStrings.length]);
    }
    pureBatchDurations.push(clock() - s0);
    pipeline.runtime.clearDirty(pipeline.timerHandle);
  }
  const pureWallMs = clock() - pureWallStart;
  const pureAmort = pipeline.batchAmortizedDurationMs(pureWallMs, pureSlotBatches, pureSlotK, { timerResolutionMs: 0.001 });
  const sortedPure = pureBatchDurations.slice().sort((a, b) => a - b);

  const perfGate = pipeline.runM1PerfGateSnapshot({
    windowValid: true,
    exclusiveWindow: true,
    hudL1: { slotJsMs: pureAmort.perUpdateMs },
  });

  return {
    totalSlotUpdates: updatesPerKind * 2,
    timerUpdates: updatesPerKind,
    elixirUpdates: updatesPerKind,
    l1WritesDelta,
    l1TierAcceptedWrites: counterEnd.l1Writes - counterStart.l1Writes,
    layoutDeltaCallsDelta: layoutDeltaDelta,
    layoutDeltaCallsFieldDelta: counterEnd.layoutDeltaCalls - counterStart.layoutDeltaCalls,
    kernelStepsDelta: kernelStepsFieldDelta,
    kernelStepCountDelta: kernelStepDelta,
    bridgeSendDeltaRequestsDelta: counterEnd.bridgeDeltaRequests - counterStart.bridgeDeltaRequests,
    bridgeKernelDeltaCallsDelta: counterEnd.bridgeKernelDeltaCalls - counterStart.bridgeKernelDeltaCalls,
    bufferSubDataCallsInMockGL: subCalls.length,
    bufferSubDataBytesInMockGL: mockGlSubDataBytes,
    maxSingleBufferSubDataBytes: maxSingleSubDataBytes,
    pipelineUploadedBytesFieldDelta: incrementalUploadedBytes,
    finalFlushUploadedBytes: finalFlush.uploadedBytes,
    totalGpuPoolByteLength: pipeline.totalGpuPoolByteLength,
    scenePoolByteLength: pipeline.poolByteLength,
    fullPoolUploadBaselineBytes,
    timerPoolFullUploadBaselineBytes: timerPoolFullUploadBytes,
    incrementalVsFullPoolBaselinePct: ratioToFullPoolPct,
    incrementalVsFixedPoolSlotBaselinePct: ratioToTimerPoolPct,
    timing: {
      K,
      pipelineBatchRepetitions: batchRepetitions,
      pipelineFullSlotPathElapsedMs: wallElapsedMs,
      pipelineFullSlotPathAmortizedMs: kAmortized.perUpdateMs,
      pipelineFullSlotPathBatchMedianMs: batchMedianMs,
      pureSlotK,
      pureSlotBatchRepetitions: pureSlotBatches,
      pureSlotTotalElapsedMs: pureWallMs,
      pureSlotAmortizedPerUpdateMs: pureAmort.perUpdateMs,
      pureSlotBatchMedianPerUpdateMs: sortedPure.length ? sortedPure[Math.floor(sortedPure.length / 2)] / pureSlotK : 0,
      timerResolutionMs: pureAmort.timerResolutionMs,
      quantizationWarning: pureAmort.quantizationWarning,
      timerNote: 'Node v20+ performance.now() 实际分辨率约 1us (0.001ms)，此处 timerResolutionMs 取保守 0.001ms；纯 L1 槽更新路径为 runtime.updateTextSlot（M20 定宽隔离槽 SET_F32/SET_U32 + content 字符串驻留表），管线级路径另含 M53 text-pack 字形实例打包与 uploader staging 写入（不含 GL flush）。measureBatchLoop 固定写同值会触发 same-value 短路，仅作探针记录不作均摊依据',
      measureBatchLoopProbeResult: measuredBatchClock && typeof measuredBatchClock === 'object'
        ? { perUpdateMs: measuredBatchClock.perUpdateMs ?? null, summary: measuredBatchClock.summary ? { median: measuredBatchClock.summary.median } : null }
        : null,
      hardGateSlotJsMs: pipeline.M1_THRESHOLDS.hudL1.slotJsMs,
    },
    m1PerfGateEvaluation: perfGate,
  };
}

export async function runScenarioC(createPipeline) {
  const pipeline = await createPipeline();
  pipeline.flushFrame();

  const beforeStart = pipeline.snapshotCounters();
  const initialCleanRead = pipeline.applyWrite({ type: 'geometry-read', index: 0 });
  const afterInitialCleanRead = pipeline.snapshotCounters();

  for (let i = 1; i <= 15; i += 1) {
    pipeline.applyWrite({ type: 'scroll', scrollTop: i * 4 });
  }
  const after15Writes = pipeline.snapshotCounters();
  const pureScroll15KernelDelta = after15Writes.scrollSchedulerKernelDeltaCalls - beforeStart.scrollSchedulerKernelDeltaCalls;
  const pureScroll15KernelSteps = after15Writes.kernelStepCount - beforeStart.kernelStepCount;

  const guardSyncBeforeMidRead = pipeline.syncReadGuard.syncFlushCount;
  const midRead = pipeline.applyWrite({ type: 'geometry-read', index: 0 });

  for (let i = 16; i <= 30; i += 1) {
    pipeline.applyWrite({ type: 'scroll', scrollTop: i * 4 });
  }
  const after30Writes = pipeline.snapshotCounters();
  const pureScrollRemainingKernelDelta = after30Writes.scrollSchedulerKernelDeltaCalls - after15Writes.scrollSchedulerKernelDeltaCalls;
  const pureScrollRemainingKernelSteps = after30Writes.kernelStepCount - after15Writes.kernelStepCount;
  const guardCleanHitsBeforeFinalRead = pipeline.syncReadGuard.cleanReadHits;

  const finalRead = pipeline.applyWrite({ type: 'geometry-read', index: 0 });
  const afterFinalCleanRead = pipeline.applyWrite({ type: 'geometry-read', index: 0 });

  const totalScrollLog = pipeline.scrollLog.slice();
  const pureScrollKernelDeltaSum = totalScrollLog.reduce((acc, item) => acc + (item.kernelDeltaCalls || 0), 0);

  return {
    totalScrollWrites: 30,
    finalScrollTop: pipeline.scrollCoord.scrollTop,
    initialCleanRead: {
      guardSyncFlushCountBefore: beforeStart.guardSyncFlushCount,
      guardSyncFlushCountAfter: afterInitialCleanRead.guardSyncFlushCount,
      errorPx: initialCleanRead.maxErrorPx,
      rectY: initialCleanRead.rect.y,
    },
    pureScrollPhaseBeforeMidRead: {
      kernelDeltaCalls: pureScroll15KernelDelta,
      kernelSteps: pureScroll15KernelSteps,
      scrollCoordinatorKernelDeltaCalls: totalScrollLog.slice(0, 15).reduce((a, x) => a + (x.kernelDeltaCalls || 0), 0),
    },
    midGeometryRead: {
      guardSyncFlushBefore: guardSyncBeforeMidRead,
      guardSyncFlushAfter: midRead.guardSyncFlushCount,
      guardSyncFlushDelta: midRead.guardSyncFlushDelta,
      guardFlushed: midRead.guardFlushed,
      rectY: midRead.rect.y,
      absoluteRectY: midRead.absoluteRect.y0,
      expectedFormulaY: midRead.expectedScreenY,
      relativeRectY0: midRead.relativeRect.y0,
      errorPx: midRead.maxErrorPx,
      errors: midRead.errors,
      kernelDeltaCallsDuringRead: midRead.layoutDeltaCallsDuringRead,
      kernelStepsDuringRead: midRead.kernelStepsDuringRead,
      scrollTopAtRead: midRead.scrollTop,
    },
    pureScrollPhaseAfterMidRead: {
      kernelDeltaCalls: pureScrollRemainingKernelDelta,
      kernelSteps: pureScrollRemainingKernelSteps,
      guardCleanHitsBeforeFinalRead,
    },
    finalGeometryRead: {
      rectY: finalRead.rect.y,
      absoluteRectY: finalRead.absoluteRect.y0,
      expectedFormulaY: finalRead.expectedScreenY,
      expectedFormulaNoDoubleCount: pipeline.listOrigin.y - 120,
      errorPx: finalRead.maxErrorPx,
      guardSyncFlushCountAfter: finalRead.guardSyncFlushCount,
      guardFlushed: finalRead.guardFlushed,
      guardCleanReadHitsAfterSubsequentCleanRead: pipeline.syncReadGuard.cleanReadHits,
      afterFinalCleanReadGuardSyncFlushCount: afterFinalCleanRead.guardSyncFlushCount,
    },
    totalScrollKernelDeltaCalls: pureScrollKernelDeltaSum,
    totalGuardSyncFlushCountAtEnd: pipeline.syncReadGuard.syncFlushCount,
  };
}

export async function runScenarioD() {
  const baked = buildIdempotentCardStates();
  const base = baked.defaultInstanceBlock;

  const applyViaM14 = (block, patchOrEntries) => {
    const norm = normalizeInstanceBlock(block);
    const entries = Array.isArray(patchOrEntries) ? patchOrEntries : patchOrEntries.entries;
    applySlotOps(
      { f32: norm.f32, u32: norm.u32, u16: norm.u16, u8: norm.u8 },
      [{ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: entries }],
      [],
    );
    return norm;
  };

  const rng = mulberry32(0x20261224);
  const stateColors = baked.patches.map((p) => p.entries
    .filter((e) => String(e.fieldKey).startsWith('color:rgba['))
    .sort((a, b) => a.byteOffset - b.byteOffset)
    .map((e) => e.value));
  const firstColorEntry = baked.patches[0].entries.find((e) => e.fieldKey === 'color:rgba[0]');
  const colorByteOffset = firstColorEntry ? firstColorEntry.byteOffset : 208;

  const work = normalizeInstanceBlock(base);
  const mgr = new TransitionManager({ capacity: 8 });
  let nowMs = 0;
  let interruptionCount = 0;
  let settledCount = 0;
  let rngTransitions = 0;
  const transitionDirtyRangeCount = [];

  for (let i = 0; i < 1000; i += 1) {
    const nextState = Math.floor(rng() * 4);
    const fromColor = [
      work.f32[colorByteOffset / 4],
      work.f32[colorByteOffset / 4 + 1],
      work.f32[colorByteOffset / 4 + 2],
      work.f32[colorByteOffset / 4 + 3],
    ];
    mgr.startProperty(work.f32, colorByteOffset, fromColor, stateColors[nextState], {
      duration: 100,
      easing: 'linear',
      premul: true,
    }, nowMs, { fromCurrent: true });

    const midFlight = i < 200;
    const dt = midFlight ? 35 : 130;
    nowMs += dt;
    const dirty = mgr.tick(nowMs);
    transitionDirtyRangeCount.push(mgr.dirtyCount || 0);
    void dirty;
    if (dt < 100) interruptionCount += 1;
    else settledCount += 1;
    rngTransitions += 1;

    applySlotOps(
      { f32: work.f32, u32: work.u32, u16: work.u16, u8: work.u8 },
      [{ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: baked.patches[nextState].entries }],
      [],
    );
  }

  const targetComparisons = baked.patches.map((patch) => {
    const afterSequence = applyViaM14(work, patch);
    const directFromBaseM14 = applyViaM14(base, patch);
    const directFromBaseBaker = applyBakedPatchToBlock(base, patch);
    const interleavedWithOtherState = applyViaM14(
      applyViaM14(applyViaM14(base, baked.patches[(patch.stateId + 1) % 4]), baked.patches[(patch.stateId + 2) % 4]),
      patch,
    );
    return {
      stateKey: patch.stateKey,
      stateId: patch.stateId,
      entryCount: patch.entries.length,
      equalsDirectFromBaseM14: blocksByteIdentical(afterSequence, directFromBaseM14),
      equalsDirectFromBaseBaker: blocksByteIdentical(afterSequence, directFromBaseBaker),
      orderIndependentViaOtherStates: blocksByteIdentical(interleavedWithOtherState, directFromBaseM14),
    };
  });

  // Extra state-only 1000 random transitions on a separate clean work block (pure state switches + transitions settled to end)
  const workPure = normalizeInstanceBlock(base);
  const rng2 = mulberry32(0x77771111);
  for (let i = 0; i < 1000; i += 1) {
    const s = Math.floor(rng2() * 4);
    const norm = applyViaM14(workPure, baked.patches[s]);
    workPure.f32.set(norm.f32);
    workPure.u32.set(norm.u32);
    workPure.u16.set(norm.u16);
    workPure.u8.set(norm.u8);
  }
  const pureFinalTargetIdx = 3;
  const pureAfterRandomToFinal = applyViaM14(workPure, baked.patches[pureFinalTargetIdx]);
  const pureDirectFinal = applyBakedPatchToBlock(base, baked.patches[pureFinalTargetIdx]);

  // Negative control: non-idempotent chain-diff patch leaves stale state from earlier state
  const baseSimple = { color: 'rgb(255,170,40)', opacity: '1', transform: 'matrix(1,0,0,1,0,0)' };
  const stA = { color: 'rgb(10,200,50)', opacity: '1', transform: 'matrix(1,0,0,1,0,0)' };
  const stB = { color: 'rgb(255,170,40)', opacity: '0.5', transform: 'matrix(1,0,0,1,0,0)' };
  const negBaked = buildIdempotentCardStates([
    { stateKey: 'normal', stateId: 0, fields: baseSimple },
    { stateKey: 'selected', stateId: 1, fields: stA },
    { stateKey: 'disabled', stateId: 2, fields: stB },
    { stateKey: 'selected-disabled', stateId: 3, fields: stB },
  ]);
  const chainDiffOnlyOpacity = negBaked.patches[2].entries.filter((e) => e.fieldKey === 'opacity');
  const negAfterA = applyViaM14(negBaked.defaultInstanceBlock, negBaked.patches[1].entries);
  const negChainDiffResult = applyViaM14(negAfterA, chainDiffOnlyOpacity);
  const negDirectB = applyBakedPatchToBlock(negBaked.defaultInstanceBlock, negBaked.patches[2]);
  const negativeControlDetectedResidual = !blocksByteIdentical(negChainDiffResult, negDirectB);

  return {
    statesCount: baked.patches.length,
    mutableFieldNames: baked.mutableFieldNames,
    randomStateSequenceSteps: rngTransitions,
    pureRandomStateSwitches: 1000,
    transitionInterruptionsExact: interruptionCount,
    transitionSettledSteps: settledCount,
    transitionDurationMs: 100,
    interruptStepMs: 35,
    settleStepMs: 130,
    targetComparisons,
    allTargetsByteIdenticalViaM14: targetComparisons.every((t) => t.equalsDirectFromBaseM14 && t.equalsDirectFromBaseBaker && t.orderIndependentViaOtherStates),
    pureRandomSequenceFinalByteIdentical: blocksByteIdentical(pureAfterRandomToFinal, pureDirectFinal),
    negativeControlChainDiffDetectedResidual: negativeControlDetectedResidual,
    negativeControlNote: '链式差分只写 B 相对 A 改变的 opacity 字段，未回写从 A 到 B 恢复基准值的 color，M14 applySlotOps 应用后残留 A 的 color，blocksByteIdentical 返回 false；而幂等 statePatch 全量覆盖所有可变字段，任意序列后应用最终补丁均逐字节一致',
  };
}

export async function runAllMs1Scenarios(createPipeline) {
  const [scenarioA, scenarioB, scenarioC] = [await runScenarioA(createPipeline), await runScenarioB(createPipeline), await runScenarioC(createPipeline)];
  const scenarioD = await runScenarioD();
  return { A: scenarioA, B: scenarioB, C: scenarioC, D: scenarioD };
}
