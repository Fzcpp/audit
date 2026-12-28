import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as runMountir from '../../tools/mountir/run-mountir.mjs';
import { buildMarkdownReport } from '../../tools/mountir/render-report.mjs';
import {
  buildMountirMeasurementBundle,
  renderMeasurementBundleMarkdown,
} from '../../tools/mountir/mountir-bundle.mjs';
import { normalizeM1MeasurementBundle } from '../../tools/m1/formal-gate-producer.mjs';
import { validateM1ReportSchema } from '../../tools/m1/formal-gate-schema.mjs';
import { evaluateM1Gates } from '../../src/perf-gate/evaluator.mjs';
import { makeGoodReport } from '../m1-gate/helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORTS_DIR = path.join(AUDIT_DIR, 'reports');
const COMMITTED_RESULTS_PATH = path.join(REPORTS_DIR, 'mountir', 'mountir-results.json');
const LEGACY_PROTOTYPE_TEETH_NOTE = 'Synthetic standalone wasm module exporting kernel_step loaded via WebAssembly.instantiate AFTER prototype measurement; prototype L1/cold/scroll windows themselves loaded 0 wasm modules.';
const OWN_RUST_TEETH_NOTE = 'Synthetic standalone wasm module exporting kernel_step loaded via WebAssembly.instantiate AFTER measurement windows; this page runs kernelMode=own-rust (own layout kernel wasm is loaded at boot and exports audit_step, not kernel_step), so the kernel_step wrapper counts 0 own-kernel calls; own-kernel activity is evidenced by hudBurst[*].ownKernelEvidence controller counters.';

function buildOwnRustReportResults() {
  const r = structuredClone(JSON.parse(fs.readFileSync(COMMITTED_RESULTS_PATH, 'utf8')));
  // The committed results were recorded on the local Windows host; this fixture represents
  // the M243 remote Tencent Cloud own-rust run, so set its provenance fields explicitly.
  r.windowDeclaration = '腾讯云 Linux（audit-tencent，Ubuntu 24.04）非独占参考窗实测；非正式达标窗。';
  r.slot = {
    ...r.slot,
    lockScope: 'remote audit-with-browser-lock (flock /tmp/audit-remote-browser.lock); local Windows .team/slots and chrome.lock untouched',
  };
  r.environment = { ...r.environment, platform: 'linux', remoteLinux: true };
  r.kernelMode = 'own-rust';
  r.ownRust = {
    kernelMode: 'own-rust',
    kernelWasm: { path: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', bytes: 677514, sha256: 'f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6' },
    fontShaperWasm: { path: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', bytes: 120527, sha256: 'ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e' },
    font: { path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bytes: 759720, sha256: 'ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280', source: 'os-system-font (read-only, not committed)' },
    textProviderKind: 'font-shaper-rs',
    kernelModeLive: 'own-rust',
  };
  const ownRustBoot = {
    kernelMode: 'own-rust',
    kernelWasmUrl: '/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    kernelWasmByteLength: 677514,
    fontShaperWasmUrl: '/crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    fontShaperWasmByteLength: 120527,
    fontSource: '/__mountir-font',
    fontByteLength: 759720,
    textProviderKind: 'font-shaper-rs',
  };
  r.kernelModeBoot = {
    dpr1: ownRustBoot,
    dpr2: ownRustBoot,
    kernelModeLiveDpr1: 'own-rust',
    kernelModeLiveDpr2: 'own-rust',
  };
  for (const dpr of ['1', '2']) {
    const ev = r.dprEvidence[dpr];
    ev.kernelModeLive = 'own-rust';
    ev.ownRustBoot = ownRustBoot;
    ev.coldMount.kernelPathEvidence.ownKernel = {
      treeKey: `mountir-page-${dpr}`,
      kernelBoxCount: 241,
      kernelStatus: 0,
      kernelCounters: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1, auditStepFullCalls: 1, auditStepDeltaCalls: 0 },
    };
    const hub = r.hudBurst[dpr];
    hub.kernelModeAtPage = 'own-rust';
    hub.pageBoot = { kernelModeLive: 'own-rust', ownRustBoot };
    hub.ownKernelEvidence = {
      kernelLoaded: true,
      source: 'own-kernel-controller counters (MountIRKernelBridge.snapshotCounters)',
      countersBefore600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
      countersAfter600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
      deltaDuring600Burst: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
      totalCallsDuring600Burst: 0,
      maxPerFrameCallsDelta: 0,
      deltaDuringBatchK100: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
      deltaDuringCalibrationK1000: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
    };
  }
  r.kernelStepTeeth = { ok: true, wasmInstantiateDeltaDuringTeeth: 1, kernelStepWrappedCallDelta: 1, returnedValue: 0, wasmByteLength: 44, note: OWN_RUST_TEETH_NOTE };
  return r;
}

function makeLowRafHighSyncResults(syncMsByDpr = { '1': 67.2, '2': 77.0 }, frameSamplesByDpr = { '1': [0.4, 0.31, 0.28, 0.33], '2': [0.5, 0.47, 0.45, 0.48] }) {
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    const samples = frameSamplesByDpr[dpr];
    const slotSamples = d === 1 ? [0.029, 0.031, 0.028, 0.03] : [0.033, 0.042, 0.035, 0.036];
    dprEvidence[dpr] = {
      dpr: d,
      coldMount: {
        peakFrameMsWindow: Math.max(...samples),
        frameMsSamplesWithFirstFrame: samples,
        rowT: d === 1 ? 654.3 : 1451.3,
        wallToSettled: d === 1 ? 817.5 : 2696.9,
        coldSyncMs: syncMsByDpr[dpr],
        mountTiming: { syncTotalMs: syncMsByDpr[dpr], mountInstancesMs: d === 1 ? 65.1 : 72.8 },
        kernelPathEvidence: { ownKernel: { kernelBoxCount: 241, kernelCounters: { mountTreeCalls: 1 } } },
      },
      viewportActual: {
        innerWidth: 390, innerHeight: 844, devicePixelRatio: d,
        canvasCssWidth: 390, canvasCssHeight: 844, canvasBackingWidth: 390 * d, canvasBackingHeight: 844 * d,
      },
      gpuInfo: {
        vendor: 'Google Inc. (Google)', renderer: 'WebKit WebGL',
        unmaskedVendor: 'Google Inc. (Google)',
        unmaskedRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
      kernelModeLive: 'own-rust',
      ownRustBoot: { kernelMode: 'own-rust', textProviderKind: 'font-shaper-rs' },
      pageErrors: [],
    };
    hudBurst[dpr] = {
      dpr: d,
      iterations: 600,
      kernelPathEvidence: {
        wasmInstantiateCallsTotal: 1, wasmInstantiateStreamingCallsTotal: 0, kernelStepWrappedCallsTotal: 0,
        canvasMeasureTextCallsTotalDuringScenario: 0,
      },
      batchAmortizedK100: {
        runs: slotSamples.map((v, idx) => ({ repetition: idx, K: 100, totalMs: v * 100, amortizedPerSlotMs: v })),
        amortizedMsStats: { mean: slotSamples.reduce((a, b) => a + b, 0) / slotSamples.length, max: Math.max(...slotSamples) },
      },
      burst600TierCountsDelta: {
        l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0, pinnedComponents: 0, circuitOpened: 0, fullTreeScans: 0,
      },
      ownKernelEvidence: {
        kernelLoaded: true,
        source: 'own-kernel-controller counters (MountIRKernelBridge.snapshotCounters)',
        deltaDuring600Burst: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
        totalCallsDuring600Burst: 0,
        maxPerFrameCallsDelta: 0,
        deltaDuringBatchK100: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
        deltaDuringCalibrationK1000: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
      },
      pageBoot: { kernelModeLive: 'own-rust', ownRustBoot: { textProviderKind: 'font-shaper-rs' } },
      pageErrors: [],
    };
  }
  return {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: '2026-12-25T12:00:00.000Z',
    kernelMode: 'own-rust',
    windowDeclaration: '腾讯云 Linux (audit-tencent) 非独占参考窗实测；非正式达标窗。',
    browserVersion: '140.0.7339.16',
    chromeExecutable: 'playwright-default',
    environment: { platform: 'linux', release: '6.8.0-45-generic', node: 'v22.14.0', host: 'VM-0-15-ubuntu', remoteLinux: true, browserLockWrapper: 'audit-with-browser-lock', executionHost: 'audit-tencent' },
    slot: { lockScope: 'remote audit-with-browser-lock (flock /tmp/audit-remote-browser.lock); local Windows .team/slots and chrome.lock untouched' },
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', bytes: 677514, sha256: 'f'.repeat(64) },
      fontShaperWasm: { path: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', bytes: 120527, sha256: 'e'.repeat(64) },
      font: { path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bytes: 759720, sha256: 'd'.repeat(64), source: 'os-system-font (read-only, not committed)' },
      textProviderKind: 'font-shaper-rs',
    },
    dprEvidence,
    hudBurst,
  };
}

test('R4 P1: own-rust rendered report avoids legacy M35 claims and surfaces own-kernel evidence', () => {
  const own = buildOwnRustReportResults();
  const md = buildMarkdownReport(own);

  // Must not carry any stale M35 prototype claims that contradict the own-kernel evidence.
  for (const forbidden of [
    '不加载任何 wasm 内核',
    'm35-mountir',
    'git add -f',
    '20.1–21.4',
    '历史作废数据声明',
    '修订版 R2',
    'M35',
    'prototype L1/cold/scroll windows themselves loaded 0 wasm modules',
  ]) {
    assert.equal(md.includes(forbidden), false, `own-rust report must not contain stale prototype text: ${forbidden}`);
  }

  // Must present the honest own-rust title and own-kernel evidence.
  assert.ok(md.includes('# M243 · mountIR own-rust'), 'own-rust title names M243 + own-rust');
  assert.ok(md.includes('腾讯云 Linux'), 'remote own-rust report still declares the remote window');
  assert.ok(md.includes('kernelModeLive'), 'own-rust boot evidence rendered');
  assert.ok(md.includes('f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6'), 'own kernel wasm sha256 rendered');
  assert.ok(md.includes('ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e'), 'FontShaper wasm sha256 rendered');
  assert.ok(md.includes('font-shaper-rs'), 'text provider kind rendered');
  assert.ok(md.includes('kernelBoxCount=241'), 'cold mount kernelBoxCount rendered');
  assert.ok(md.includes('mountTreeCalls=1'), 'cold mount mountTreeCalls rendered');
  assert.ok(md.includes('auditStepFullCalls=1'), 'cold mount auditStepFullCalls rendered');
  assert.ok(md.includes('own-kernel 控制器调用增量'), 'HUD own-kernel counter row rendered');
  assert.ok(md.includes('M1 冷挂载 ≤20ms 门应以 `syncMs` 口径判定'), 'cold-mount gate semantics disclosed honestly');
  assert.equal(md.includes('波动跨 20ms 线的区间'), false, 'own-rust syncMs narrative must not reuse M35 20ms-band claim');

  // A legacy prototype teeth note carried in old raw results must not leak into the own-rust report.
  const withLegacyNote = buildOwnRustReportResults();
  withLegacyNote.kernelStepTeeth.note = LEGACY_PROTOTYPE_TEETH_NOTE;
  const mdLegacy = buildMarkdownReport(withLegacyNote);
  assert.equal(mdLegacy.includes('prototype L1/cold/scroll windows themselves loaded 0 wasm modules'), false, 'legacy teeth note must be replaced/omitted in own-rust rendering');
  assert.ok(mdLegacy.includes('own-rust'), 'own-rust report keeps own-rust context');

  // Local own-rust run renders local window claims without Tencent remote wording.
  const localOwn = buildOwnRustReportResults();
  localOwn.windowDeclaration = '本地 Windows 非独占参考窗实测；非正式达标窗。';
  localOwn.slot = { ...localOwn.slot, lockScope: 'local-windows-.team/slots' };
  localOwn.environment = { ...localOwn.environment, platform: 'win32', remoteLinux: false };
  const localMd = buildMarkdownReport(localOwn);
  assert.ok(localMd.includes('本地非独占参考窗'));
  assert.equal(localMd.includes('m35-mountir'), false);
  assert.equal(localMd.includes('不加载任何 wasm 内核'), false);
});

test('R4 P1: prototype-mode report rendering for committed M35 results stays byte-identical to the on-disk report', () => {
  const committed = JSON.parse(fs.readFileSync(COMMITTED_RESULTS_PATH, 'utf8'));
  const md = buildMarkdownReport(structuredClone(committed));
  const onDisk = fs.readFileSync(path.join(REPORTS_DIR, 'mountir', 'MOUNTIR-PROTOTYPE-REPORT.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(md, onDisk);
});

test('R4 P1: kernelStepTeeth.note depends on kernelMode (own-rust page states own kernel is loaded; prototype keeps legacy note)', async () => {
  const proto = createMountIRPageApi({ kernelMode: 'prototype' });
  const protoTeeth = await proto.runKernelStepWrapperTeethCheck();
  assert.match(protoTeeth.note, /prototype L1\/cold\/scroll windows themselves loaded 0 wasm modules/);

  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const own = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await own.ready;
  try {
    const ownTeeth = await own.runKernelStepWrapperTeethCheck();
    assert.equal(typeof ownTeeth.ok, 'boolean', 'teeth check still returns a structured result (wrapper probe teeth itself needs the browser DOM)');
    assert.match(ownTeeth.note, /own-rust/);
    assert.match(ownTeeth.note, /audit_step/);
    assert.equal(ownTeeth.note.includes('loaded 0 wasm modules'), false, 'own-rust teeth note must not claim 0 wasm modules');
    assert.equal(ownTeeth.note.includes(LEGACY_PROTOTYPE_TEETH_NOTE), false);
  } finally {
    own.dispose();
  }
});

test('R4 P2-1: coldMount.frameMs.max conservatively maps max(raw rAF samples, syncMs) and cannot false-pass the M1 cold-mount gate', () => {
  const results = makeLowRafHighSyncResults();
  const bundle = buildMountirMeasurementBundle(results);

  assert.equal(bundle.coldMount.frameMs.max, 77, 'frameMs.max must be at least syncMs (77ms), not the 0.5ms rAF render peak');
  assert.equal(bundle.coldMount.frameMs.rawRenderOnlyMax, 0.5, 'raw render-only peak kept separately for transparency');
  assert.deepEqual(bundle.coldMount.frameMs.rawRenderOnlySamples, [0.4, 0.31, 0.28, 0.33, 0.5, 0.47, 0.45, 0.48]);
  assert.deepEqual(bundle.coldMount.frameMs.samples, [0.4, 0.31, 0.28, 0.33, 0.5, 0.47, 0.45, 0.48, 67.2, 77]);
  assert.equal(Math.max(...bundle.coldMount.frameMs.samples), bundle.coldMount.frameMs.max, 'samples max must equal conservative max so the M1 evaluator accepts it as consistent');
  assert.equal(bundle.coldMount.syncMs, 77);
  assert.equal(bundle.coldMount.perDpr['1'].frameMs.conservativeMax, 67.2);
  assert.equal(bundle.coldMount.perDpr['2'].frameMs.conservativeMax, 77);
  assert.match(bundle.coldMount.definitions.frameMs, /syncMs/);
  assert.match(bundle.coldMount.definitions.frameMs, /conservative/i);
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('syncMs') && (s.includes('frameMs') || s.includes('rAF'))), 'unverified layer must disclose frameMs vs syncMs semantics');
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('0.5') && s.includes('77')), 'unverified layer names raw render-only peak vs syncMs');

  const md = renderMeasurementBundleMarkdown(bundle);
  assert.ok(md.includes('77'), 'bundle markdown shows conservative frameMs.max');
  assert.ok(md.includes('syncMs'), 'bundle markdown explains syncMs');

  // Measured fields still schema-valid and the gate must NOT read pass at 0.5ms.
  const report = makeGoodReport();
  report.coldMount = structuredClone(bundle.coldMount);
  report.hudL1 = structuredClone(bundle.hudL1);
  report.environment = structuredClone(bundle.environment);
  report.evidenceLayers = structuredClone(bundle.evidenceLayers);
  report.disclosure.tierCounts = structuredClone(bundle.disclosure.tierCounts);
  report.disclosure.dprReadback = structuredClone(bundle.disclosure.dprReadback);
  const schema = validateM1ReportSchema(report);
  assert.equal(schema.ok, true, JSON.stringify(schema.errors));
  const verdict = evaluateM1Gates(report);
  const gate = verdict.gates.find((g) => g.gateId === 'cold-mount-frame-ms');
  assert.ok(gate, 'cold-mount-frame-ms gate present');
  assert.notEqual(gate.status, 'pass', 'cold-mount gate must not pass while syncMs is 67-77ms');
  assert.equal(gate.measured, 77, 'gate reads the conservative frameMs.max');
  assert.equal(gate.reason, 'threshold-exceeded');

  // Mapping is max(samples, syncMs), so higher rAF samples are not clamped down.
  const slowRaf = buildMountirMeasurementBundle(makeLowRafHighSyncResults({ '1': 12.4, '2': 11.8 }, { '1': [25.5, 20, 22, 21], '2': [26, 24, 23, 22] }));
  assert.equal(slowRaf.coldMount.frameMs.max, 26);
  // And lower syncMs than samples still reports the sync bound when syncMs is the max.
  const midSync = buildMountirMeasurementBundle(makeLowRafHighSyncResults({ '1': 12.4, '2': 11.8 }));
  assert.equal(midSync.coldMount.frameMs.max, 12.4);

  // M237 normalizer preserves the conservative value unchanged.
  const stripped = structuredClone(bundle);
  for (const key of ['windowDeclaration', 'windowValid', 'exclusiveWindow', 'chromeLockHeld', 'formalWindow', 'formalM1MilestoneGate']) delete stripped[key];
  const norm = normalizeM1MeasurementBundle(stripped);
  assert.equal(norm.ok, true, JSON.stringify(norm.errors));
  assert.equal(norm.measurements.coldMount.frameMs.max, 77);
});

test('R4 P2-2: --post-process-only honors resolveOutMountirDir reports guard and --allow-reports-write opt-in', () => {
  const withoutFlag = runMountir.parsePostProcessArgs(['--post-process-only', 'raw.json', '--out-dir', 'some-out']);
  assert.equal(withoutFlag.allowReportsWrite, false);
  const withFlag = runMountir.parsePostProcessArgs(['--post-process-only', 'raw.json', '--out-dir', 'some-out', '--allow-reports-write']);
  assert.equal(withFlag.allowReportsWrite, true);

  const guardTarget = path.join(REPORTS_DIR, 'mountir-r4-postprocess-guard-do-not-create');
  const dotTarget = path.join(REPORTS_DIR, 'mountir', '..', 'mountir-r4-postprocess-guard-dot');
  assert.equal(fs.existsSync(guardTarget), false);
  assert.equal(fs.existsSync(dotTarget), false);
  try {
    for (const target of [guardTarget, dotTarget]) {
      const res = spawnSync(process.execPath, ['tools/mountir/run-mountir.mjs', '--post-process-only', COMMITTED_RESULTS_PATH, '--out-dir', target], {
        cwd: AUDIT_DIR,
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.notEqual(res.status, 0, `post-process into reports/ must be refused (target=${target})`);
      assert.match(`${res.stderr || ''}\n${res.stdout || ''}`, /refusing --out-dir inside committed reports\//);
      assert.equal(fs.existsSync(target), false, `refused post-process must not create ${target}`);
    }
  } finally {
    try { fs.rmSync(guardTarget, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dotTarget, { recursive: true, force: true }); } catch {}
  }

  // Non-reports out dir still works for post-process-only.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm243-r4-postprocess-'));
  try {
    const outDir = path.join(tmpDir, 'out');
    const res = spawnSync(process.execPath, ['tools/mountir/run-mountir.mjs', '--post-process-only', COMMITTED_RESULTS_PATH, '--out-dir', outDir], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(res.status, 0, `post-process into temp out dir must succeed: ${res.stderr}`);
    assert.ok(fs.existsSync(path.join(outDir, 'mountir-results.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'MOUNTIR-PROTOTYPE-REPORT.md')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R4 Minor: remote ssh exec timeout covers browser-lock wait + run budget (no cleanup race with wrapper timeout)', () => {
  const script = runMountir.buildRemoteRunScript('/tmp/m243-mountir-R4AbC1');
  assert.ok(script.includes('AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900'));
  assert.ok(script.includes('timeout --kill-after=15s 600s /usr/local/bin/node tools/mountir/run-mountir.mjs'));
  assert.ok(runMountir.REMOTE_BROWSER_LOCK_TIMEOUT_SEC >= 900);
  assert.ok(runMountir.REMOTE_RUN_TIMEOUT_SEC >= 600);
  assert.ok(
    runMountir.REMOTE_SSH_EXEC_TIMEOUT_MS >= (runMountir.REMOTE_BROWSER_LOCK_TIMEOUT_SEC + runMountir.REMOTE_RUN_TIMEOUT_SEC) * 1000,
    'ssh exec timeout must cover lock wait + run timeout so remote cleanup is not raced',
  );
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'mountir', 'run-mountir.mjs'), 'utf8');
  assert.ok(src.includes('timeoutMs: REMOTE_SSH_EXEC_TIMEOUT_MS'), 'runRemoteMountir must use the aligned ssh timeout constant');
  assert.ok(src.includes('${REMOTE_RUN_TIMEOUT_SEC}s'), 'remote script timeout must use REMOTE_RUN_TIMEOUT_SEC');
  assert.ok(src.includes('AUDIT_BROWSER_LOCK_TIMEOUT_SEC=${REMOTE_BROWSER_LOCK_TIMEOUT_SEC}'), 'remote lock env must use REMOTE_BROWSER_LOCK_TIMEOUT_SEC');
});
