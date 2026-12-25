import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  runMountIRE2EAssembly,
  E2E_ASSEMBLY_SCHEMA,
  E2E_EVIDENCE_LEVEL,
  E2E_REMAINING_BROWSER_GAPS,
} from '../../prototypes/mountir/e2e-assembly.mjs';
import { createSyntheticAdvanceTable, createTextMeasurementProvider } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { buildMinimalTtf } from '../font-shaper-rs/fixture.mjs';
import { runOwnKernelSummary } from '../../tools/mountir/own-kernel-summary.mjs';
import { findBaselineWasmPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

const AIR1_PATH = new URL('../../reports/compiled-ir/bin/clash-royale.air1', import.meta.url);
const air1Bytes = () => fs.readFileSync(AIR1_PATH);

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, spaceAdvance: 6 });
}

test('M211 source safety: e2e-assembly.mjs is pure browser-safe LF ESM with honesty constants', () => {
  const raw = fs.readFileSync(new URL('../../prototypes/mountir/e2e-assembly.mjs', import.meta.url), 'utf8');
  assert.equal(raw.includes('\r'), false, 'e2e-assembly.mjs must use LF line endings');
  assert.doesNotMatch(raw, /from\s+['"]node:/, 'e2e-assembly.mjs must not import node:*');
  assert.doesNotMatch(raw, /\bnew\s+TextEncoder\b|\bnew\s+TextDecoder\b/, 'e2e-assembly.mjs must not instantiate TextEncoder/Decoder');
  assert.equal(/(?:^|[^\w$])eval\s*\(/.test(raw), false, 'e2e-assembly.mjs must not contain eval(');
  assert.equal(/new\s+Function\b/.test(raw), false, 'e2e-assembly.mjs must not contain new Function');
  assert.equal(raw.includes('WebAssembly.'), false, 'e2e-assembly.mjs delegates wasm loading to kernel/session.mjs');
  assert.equal(E2E_ASSEMBLY_SCHEMA, 'audit-mountir-e2e-assembly/1');
  assert.equal(E2E_EVIDENCE_LEVEL.mode, 'pure-node-webassembly');
  assert.equal(E2E_EVIDENCE_LEVEL.browserLaunched, false);
  assert.equal(E2E_EVIDENCE_LEVEL.browserWindowValid, false);
  assert.equal(E2E_EVIDENCE_LEVEL.formalM1MilestoneGate, false);
  assert.ok(E2E_REMAINING_BROWSER_GAPS.length >= 4);
});

test('M211 e2e assembly (self-contained, no external oracle): AIR1 -> own-rust kernel -> M95 SoA render bridge -> M98 fragment pipeline -> slot/structure patches -> dispose session fallback -> invalid input rejection', async () => {
  const report = await runMountIRE2EAssembly({
    ownKernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
    air1Bytes: air1Bytes(),
  });

  assert.equal(report.schema, E2E_ASSEMBLY_SCHEMA);
  assert.equal(report.mode, 'pure-node-webassembly');
  assert.equal(report.kernelMode, 'own-rust');
  assert.equal(report.browserLaunched, false);
  assert.equal(report.evidence.browserWindowValid, false);
  assert.equal(report.evidence.formalM1MilestoneGate, false);
  assert.equal(report.evidence.browserLaunched, false);
  assert.ok(report.remainingBrowserGates.length >= 4);
  assert.ok(report.remainingBrowserGates.some((g) => /Chrome windowValid=true/.test(g)));
  assert.equal(report.pass, true, `stages=${JSON.stringify(report.stages)}`);
  assert.ok(Object.values(report.stages).every((v) => v === true), JSON.stringify(report.stages));

  // Stage 1: AIR1 template load through the mandatory own-rust kernel path (no browser).
  const s1 = report.air1TemplateLoad;
  assert.equal(s1.kernelMode, 'own-rust');
  assert.equal(s1.resolvedFromAir1, true);
  assert.equal(s1.templateCount, 2);
  assert.equal(s1.templates[0].name, 'air1T0');
  assert.equal(s1.templates[0].nodeCount, 17);
  assert.equal(s1.templates[0].slotCount, 8);
  assert.equal(s1.templates[1].name, 'air1T1');
  assert.ok(s1.kernelBoxCount > 0);
  assert.equal(s1.kernelStatus, 0);
  assert.ok(s1.mountTreeCalls >= 1);
  assert.ok(s1.auditStepFullCalls >= 1);
  assert.ok(s1.kernelVsCleanFullMaxErrPx <= 0.05);
  assert.ok(s1.drawPlanVsKernelMaxErrPx <= 0.05);
  assert.equal(s1.sessionCountAfterMount, 1, 'mount leaves exactly one live own-kernel session');
  assert.equal(s1.sessionCountAfterCleanFull, 1, 'Clean Full oracle creates+disposes its tree without leaking sessions');

  // Stage 2: kernel boxesSoA driven through M95 KernelSoaRenderBridge into pool/draw plan/GPU mock.
  const soaInit = report.kernelSoaBridge.initial;
  assert.equal(soaInit.ok, true, JSON.stringify(soaInit));
  assert.ok(soaInit.leafCount > 0);
  assert.equal(soaInit.mappedCount, soaInit.leafCount);
  assert.equal(soaInit.overflowCount, 0);
  assert.equal(soaInit.drawCalls, 1);
  assert.equal(soaInit.planItemCount, soaInit.leafCount);
  assert.equal(soaInit.gpuDrawnCount, soaInit.leafCount);
  assert.equal(soaInit.gpuMatchedCount, soaInit.leafCount);
  assert.ok(soaInit.planRectMaxDiffPx <= 0.001);
  assert.ok(soaInit.gpuRectMaxDiffPx <= 0.001);
  assert.equal(report.kernelSoaBridge.afterL1.ok, true);
  assert.equal(report.kernelSoaBridge.afterL1.dirtyBytes, 0, 'L1 fixed-width text update changes zero kernel geometry bytes');
  assert.equal(report.kernelSoaBridge.afterL1.changedBoxes, 0);
  assert.ok(report.kernelSoaBridge.afterL1.stableSlotsChecked > 0);
  assert.equal(report.kernelSoaBridge.afterL1.stableSlots, true);
  assert.equal(report.kernelSoaBridge.afterL2.ok, true);
  assert.ok(report.kernelSoaBridge.afterL2.changedBoxes > 0);
  assert.ok(report.kernelSoaBridge.afterL2.dirtyBytes > 0);
  assert.ok(report.kernelSoaBridge.afterL2.gpuUploadBytes > 0);
  assert.equal(report.kernelSoaBridge.afterProgress.ok, true);
  assert.ok(report.kernelSoaBridge.afterProgress.changedBoxes > 0);
  assert.equal(report.kernelSoaBridge.afterStructuralAdd.ok, true);
  assert.equal(report.kernelSoaBridge.afterStructuralAdd.leafCount, soaInit.leafCount + 3, 'air1T1 contributes 3 leaf boxes');
  assert.equal(report.kernelSoaBridge.afterStructuralRemove.ok, true);
  assert.equal(report.kernelSoaBridge.afterStructuralRemove.leafCount, soaInit.leafCount);

  // Stage 3: M98 fragment pipeline wired into the mountIR controller (L1 fixed frame + L2 wrap).
  const l1 = report.fragmentPipeline.l1;
  assert.equal(l1.route, 'textOnly-l1');
  assert.equal(l1.tier, 1);
  assert.equal(l1.executorCalls, 1);
  assert.equal(l1.executorTier, 1);
  assert.equal(l1.kernelUpdateDeltaDelta, 0);
  assert.equal(l1.kernelAuditStepDelta, 0);
  assert.equal(l1.kernelMountTreeDelta, 0);
  assert.equal(l1.compTextMatches, true);
  assert.equal(l1.drawPlanGlyphCodesMatch, true);
  assert.deepEqual(l1.glyphCodes, l1.expectedGlyphCodes);
  assert.equal(l1.domText, '12');
  assert.equal(l1.pipelineStats.textOnlyL1Count, 1);
  assert.equal(l1.pipelineStats.l2DeltaTriggers, 0);
  assert.equal(l1.pipelineStats.innerHtmlFullWrites, 0);
  assert.equal(l1.providerAdmissionTier, 1);
  assert.equal(l1.pendingL1TextForKernel, true, 'fixed-width L1 text stays pending in kernel model until the next kernel step');
  assert.equal(l1.m95DirtyBytesAfterL1, 0);
  assert.equal(l1.kernelVsCleanFullMaxErrPx, 0);
  assert.equal(l1.drawPlanVsKernelMaxErrPx, 0);

  const l2 = report.fragmentPipeline.l2;
  assert.equal(l2.stylePatchKernelKind, 'delta');
  assert.equal(l2.stylePatchKernelUpdateDeltaDelta, 1);
  assert.equal(l2.pendingL1FlushedIntoModel, true, 'pending L1 text is merged into the kernel model at the next style patch');
  assert.equal(l2.modelTextAfterStylePatch, '12');
  assert.equal(l2.route, 'textOnly-l2');
  assert.equal(l2.tier, 2);
  assert.equal(l2.l2CallbackCount, 1);
  assert.equal(l2.l2Callback.tier, 2);
  assert.equal(l2.l2Callback.kernelResultKind, 'delta');
  assert.equal(l2.kernelUpdateDeltaDelta, 1);
  assert.equal(l2.kernelAuditStepDelta, 1);
  assert.equal(l2.kernelResultKind, 'delta');
  assert.equal(l2.boxHeightGrew, true);
  assert.ok(l2.boxHeightAfterPx > l2.boxHeightBeforePx);
  assert.ok(l2.lineCountAfterL2 >= 2);
  assert.equal(l2.compTextMatches, true);
  assert.equal(l2.modelTextMatches, true);
  assert.equal(l2.domText, 'wrap these words now please keep wrapping');
  assert.equal(l2.pipelineStats.textOnlyL2Count, 1);
  assert.ok(l2.pipelineStats.l2DeltaTriggers >= 1);
  assert.equal(l2.pipelineStats.innerHtmlFullWrites, 0);
  assert.ok(l2.m95ChangedBoxesAfterL2 > 0);
  assert.ok(l2.m95DirtyBytesAfterL2 > 0);
  assert.ok(l2.m95GpuUploadBytesAfterL2 > 0);
  assert.equal(l2.kernelVsCleanFullMaxErrPx, 0);
  assert.equal(l2.drawPlanVsKernelMaxErrPx, 0);

  // Stage 4: progress slot, translate, structural add/remove through own kernel + M95.
  const prog = report.slotPatchAndStructure.progress;
  assert.equal(prog.applicable, true);
  assert.equal(prog.ok, true, JSON.stringify(prog));
  assert.equal(prog.stylePatchKernelKind, 'delta');
  assert.equal(prog.reportOkAfterStylePatch, true);
  assert.equal(prog.reportOkAfterProgressUpdate, true);
  assert.equal(prog.updateTier, 1);
  assert.equal(prog.updateKernelCalled, false);
  assert.ok(prog.fillRectMaxErrPx <= 0.05, `fill max err ${prog.fillRectMaxErrPx}`);
  assert.ok(prog.drawPlanVsKernelMaxErrPx <= 0.05);

  const tr = report.slotPatchAndStructure.translate;
  assert.equal(tr.ok, true, JSON.stringify(tr));
  assert.equal(tr.translateTier, 1);
  assert.equal(tr.placementOffsetYAfterTranslate, -24);
  assert.equal(tr.placementOffsetYAfterPatch, -24);
  assert.equal(tr.placementOffsetYAfterBack, 0);
  assert.equal(tr.logicalShiftPx, -24);
  assert.equal(tr.reportOkAfterTranslate, true);
  assert.equal(tr.reportOkAfterTranslateAndPatch, true);
  assert.equal(tr.reportOkAfterTranslateBack, true);
  assert.ok(tr.rectMaxErrAfterTranslateAndPatchPx <= 0.05);

  const ar = report.slotPatchAndStructure.addRemove;
  assert.equal(ar.ok, true, JSON.stringify(ar));
  assert.equal(ar.addKernelKind, 'delta');
  assert.equal(ar.addKernelUpdateDeltaDelta, 1);
  assert.equal(ar.reportOkAfterAdd, true);
  assert.equal(ar.leafCountAfterAdd, soaInit.leafCount + 3);
  assert.equal(ar.removeKernelKind, 'delta');
  assert.equal(ar.reportOkAfterRemove, true);
  assert.equal(ar.m95LeafCountAfterRemove, soaInit.leafCount);

  // Stage 5: invalid inputs honestly rejected and state intact.
  const inv = report.invalidInputs;
  assert.equal(inv.ok, true, JSON.stringify(inv));
  assert.equal(inv.stateIntactAfterErrors, true);
  for (const key of [
    'truncatedAir1Throws',
    'wrongMagicAir1Throws',
    'missingKernelWasmRejects',
    'invalidKernelWasmRejects',
    'unknownTemplateMountThrows',
    'unknownComponentThrows',
    'unknownSlotThrows',
    'badTextTypeThrows',
    'unsupportedPatchOpThrows',
    'unknownTreeKeyThrows',
  ]) {
    assert.equal(inv.cases[key].threw, true, `${key} must throw/reject`);
    assert.equal(inv.cases[key].messageOk, true, `${key} message: ${inv.cases[key].message}`);
    assert.ok(inv.cases[key].message && inv.cases[key].message.length > 0);
  }
  assert.equal(inv.progressCase.threw, true);
  assert.equal(inv.progressCase.messageOk, true);

  // Stage 6: dispose -> audit_session_count falls back to 0, no leaks, honest post-dispose rejection.
  const d = report.disposeSessionFallback;
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.sessionCountBeforeDispose, 1);
  assert.equal(d.sessionCountAfterDispose, 0);
  assert.ok(d.auditSessionFreeCallsDelta >= 1);
  assert.equal(d.sessionDisposed, true);
  assert.equal(d.sessionTreesAfterDispose, 0);
  assert.equal(d.bridgeDisposed, true);
  assert.equal(d.bridgeTreesAfterDispose, 0);
  assert.equal(d.bridgeOwnedTreeKeysAfterDispose, 0);
  assert.equal(d.controllerDisposed, true);
  assert.equal(d.hasMountedTreeAfterDispose, false);
  assert.equal(d.postDisposeUpdateThrows, true);
  assert.equal(d.postDisposePatchThrows, true);
  assert.equal(d.postDisposeMountThrows, true);
  assert.equal(d.postDisposeControllerUpdateThrows, true);
  assert.equal(d.sharedSessionCycles.length, 3);
  for (const cycle of d.sharedSessionCycles) {
    assert.equal(cycle.mountOk, true);
    assert.equal(cycle.reportOk, true);
    assert.equal(cycle.countMounted, 1);
    assert.equal(cycle.countDisposed, 0);
    assert.equal(cycle.sharedTreesAfterDispose, 0);
    assert.equal(cycle.sharedStillAlive, true);
    assert.equal(cycle.controllerDisposed, true);
  }
  assert.equal(d.sharedDisposedBeforeCleanup, false);
  assert.equal(d.sharedCountAfterDisposeAll, 0);

  // Self-contained run: external baseline oracle absent must be recorded as skipped without weakening pass.
  assert.equal(report.baseline.present, false);
  assert.equal(report.baseline.skipped, true);
  assert.equal(report.baseline.ok, true);
  assert.match(report.baseline.skipReason, /optional oracle/);
});

test('M211 e2e assembly with real FontShaper (code-constructed TTF fixture, no OS font or external oracle needed)', async () => {
  const provider = await createTextMeasurementProvider({
    fontBytes: buildMinimalTtf({ unitsPerEm: 1000, includeKern: true }),
    fontShaperWasmBytes: readFontShaperWasm(),
    fontSizePx: 24,
  });
  assert.equal(provider.kind, 'font-shaper-rs');
  const report = await runMountIRE2EAssembly({
    ownKernelWasmBytes: readOwnKernelWasm(),
    textProvider: provider,
    air1Bytes: air1Bytes(),
  });
  assert.equal(report.pass, true, `stages=${JSON.stringify(report.stages)}`);
  assert.equal(report.fontShaper.active, true);
  assert.equal(report.fontShaper.providerKind, 'font-shaper-rs');
  assert.equal(report.fontShaper.ok, true);
  assert.equal(report.fontShaper.probeAdvanceCount, 4);
  assert.ok(report.fontShaper.probeWidth > 0);
  assert.equal(report.inputs.fontProviderKind, 'font-shaper-rs');
  assert.equal(report.fragmentPipeline.l1.route, 'textOnly-l1');
  assert.equal(report.fragmentPipeline.l1.tier, 1);
  assert.equal(report.fragmentPipeline.l2.route, 'textOnly-l2');
  assert.equal(report.fragmentPipeline.l2.boxHeightGrew, true);
});

test('M211 e2e assembly baseline LK2 comparison (optional oracle; skipped only when baseline wasm is absent)', async (t) => {
  const baselinePath = findBaselineWasmPath();
  if (!baselinePath) {
    t.skip('baseline LK2 wasm not present (optional oracle)');
    return;
  }
  const report = await runMountIRE2EAssembly({
    ownKernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
    baselineWasmBytes: fs.readFileSync(baselinePath),
    air1Bytes: air1Bytes(),
  });
  assert.equal(report.pass, true, `stages=${JSON.stringify(report.stages)}`);
  assert.equal(report.baseline.present, true);
  assert.equal(report.baseline.skipped, false);
  assert.equal(report.baseline.ok, true, JSON.stringify(report.baseline));
  assert.ok(report.baseline.comparisons.length >= 5);
  assert.ok(report.baseline.maxAbsDiffPx <= 0.05);
  assert.ok(report.baseline.contentMaxAbsDiffPx <= 0.05);
  for (const cmp of report.baseline.comparisons) {
    assert.equal(cmp.skipped, false, `${cmp.label} must not skip when baseline wasm is present`);
    assert.equal(cmp.ok, true, `${cmp.label} max=${cmp.maxAbsDiffPx}`);
    assert.ok(cmp.maxAbsDiffPx <= 0.05);
    assert.ok(cmp.contentMaxAbsDiffPx <= 0.05);
    assert.equal(cmp.lk2OwnedKeysAfterRelease, 0, `${cmp.label} releases all baseline LK2 tree keys`);
  }
});

test('M211 e2e assembly requires the own-rust kernel path and rejects missing/mismatched inputs instead of falling back silently', async () => {
  const kernel = readOwnKernelWasm();
  const air1 = air1Bytes();
  await assert.rejects(() => runMountIRE2EAssembly(null), /options must be an object/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel, air1Bytes: air1, kernelMode: 'prototype' }), /own-rust/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel, air1Bytes: air1, kernelMode: 0 }), /own-rust/);
  await assert.rejects(() => runMountIRE2EAssembly({ air1Bytes: air1 }), /ownKernelWasmBytes is required/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: new Uint8Array(0), air1Bytes: air1 }), /ownKernelWasmBytes is required/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: 'not-bytes', air1Bytes: air1 }), /must be a Uint8Array/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel }), /air1Bytes is required/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel, air1Bytes: air1, fontBytes: new Uint8Array([1, 2, 3]) }), /must be supplied together/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel, air1Bytes: air1, textProvider: { kind: 'broken' } }), /measureForSlot/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel, air1Bytes: air1, textProvider: syntheticProvider(), air1TemplateIndices: [99] }), /out of range/);
  await assert.rejects(() => runMountIRE2EAssembly({ ownKernelWasmBytes: kernel, air1Bytes: new Uint8Array(0), textProvider: syntheticProvider() }), /too small|header/);
});

test('M211 own-kernel summary tool defaults to own-rust + e2e assembly and never claims browser windowValid or M1 milestone', async () => {
  const summary = await runOwnKernelSummary({ forceSynthetic: true, seed: 20261225 });
  assert.equal(summary.mode, 'pure-node-webassembly');
  assert.equal(summary.browserLaunched, false);
  assert.equal(summary.pass, true);
  assert.ok(summary.e2eAssembly, 'summary includes the end-to-end assembly report');
  assert.equal(summary.e2eAssembly.schema, E2E_ASSEMBLY_SCHEMA);
  assert.equal(summary.e2eAssembly.kernelMode, 'own-rust');
  assert.equal(summary.e2eAssembly.pass, true, `stages=${JSON.stringify(summary.e2eAssembly.stages)}`);
  assert.equal(summary.e2eAssembly.inputs.ownKernelWasmBytes, readOwnKernelWasm().byteLength);
  assert.equal(summary.e2eAssembly.inputs.fontProviderKind, 'synthetic-advance-table');
  assert.equal(summary.e2eAssembly.inputs.baselinePresent, Boolean(summary.baselineLk2Comparison.baselinePresent));
  assert.ok(Object.values(summary.e2eAssembly.stages).every((v) => v === true));

  assert.equal(summary.gateClaims.browserWindowValid, false);
  assert.equal(summary.gateClaims.formalM1MilestoneGate, false);
  assert.equal(summary.gateClaims.evidenceLevel.mode, 'pure-node-webassembly');
  assert.equal(summary.gateClaims.evidenceLevel.browserLaunched, false);
  assert.equal(summary.gateClaims.evidenceLevel.browserWindowValid, false);
  assert.equal(summary.gateClaims.evidenceLevel.formalM1MilestoneGate, false);
  assert.equal(summary.gateClaims.remainingBrowserGates.length, E2E_REMAINING_BROWSER_GAPS.length);
  assert.equal(summary.gateClaims.remainingBrowserGates.length >= 4, true);
});
