import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as runMountir from '../../tools/mountir/run-mountir.mjs';
import {
  buildMountirMeasurementBundle,
  renderMeasurementBundleMarkdown,
  medianOf,
  MOUNTIR_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  MOUNTIR_MEASUREMENT_BUNDLE_KIND,
} from '../../tools/mountir/mountir-bundle.mjs';
import {
  normalizeM1MeasurementBundle,
  produceM1FormalGateReport,
  M1_MEASUREMENT_SECTION_NAMES,
} from '../../tools/m1/formal-gate-producer.mjs';
import { validateM1ReportSchema } from '../../tools/m1/formal-gate-schema.mjs';
import { makeGoodReport, makeValidOuterMeta } from '../m1-gate/helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORTS_DIR = path.join(AUDIT_DIR, 'reports');
const FIXED_GENERATED_AT = '2026-12-25T12:00:00.000Z';
const GPU_TEXT = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeOwnRustResults() {
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    const samples = d === 1 ? [4.25, 0.31, 0.28, 0.33] : [6.5, 0.52, 0.47, 0.5];
    const slotSamples = d === 1 ? [0.012, 0.015, 0.011, 0.014] : [0.021, 0.024, 0.02, 0.022];
    dprEvidence[dpr] = {
      dpr: d,
      coldMount: {
        peakFrameMsWindow: Math.max(...samples),
        frameMsSamplesWithFirstFrame: samples,
        rowT: d === 1 ? 31.5 : 44.25,
        wallToSettled: d === 1 ? 210.5 : 290.25,
        coldSyncMs: d === 1 ? 22.4 : 18.75,
        mountTiming: { syncTotalMs: d === 1 ? 22.5 : 18.8 },
        kernelPathEvidence: { ownKernel: { kernelBoxCount: 211, kernelCounters: { mountTreeCalls: 1 } } },
      },
      viewportActual: {
        innerWidth: 390,
        innerHeight: 844,
        devicePixelRatio: d,
        canvasCssWidth: 390,
        canvasCssHeight: 844,
        canvasBackingWidth: 390 * d,
        canvasBackingHeight: 844 * d,
        crossOriginIsolated: false,
      },
      gpuInfo: {
        vendor: 'Google Inc. (Google)',
        renderer: 'WebKit WebGL',
        unmaskedVendor: 'Google Inc. (Google)',
        unmaskedRenderer: GPU_TEXT,
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
      kernelModeLive: 'own-rust',
      ownRustBoot: {
        kernelMode: 'own-rust',
        kernelWasmUrl: '/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
        fontShaperWasmUrl: '/crates/audit-font-shaper/dist/audit_font_shaper.wasm',
        fontSource: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        textProviderKind: 'font-shaper-rs',
      },
      pageErrors: [],
    };
    hudBurst[dpr] = {
      dpr: d,
      iterations: 600,
      kernelPathEvidence: {
        wasmInstantiateCallsTotal: 1,
        wasmInstantiateStreamingCallsTotal: 0,
        kernelStepWrappedCallsTotal: 0,
        canvasMeasureTextCallsTotalDuringScenario: 0,
        runtimeMetricsDelta: { l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0 },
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
        countersBefore600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        countersAfter600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        deltaDuring600Burst: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
        totalCallsDuring600Burst: 0,
        maxPerFrameCallsDelta: 0,
        deltaDuringBatchK100: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
        deltaDuringCalibrationK1000: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
      },
      pageBoot: {
        kernelModeLive: 'own-rust',
        ownRustBoot: { textProviderKind: 'font-shaper-rs' },
      },
      pageErrors: [],
    };
  }
  return {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: FIXED_GENERATED_AT,
    kernelMode: 'own-rust',
    windowDeclaration: '腾讯云 Linux (audit-tencent) 非独占参考窗实测（远端一次只开 1 个 Chromium，不占用本机 Windows chrome.lock / slots）；非正式达标窗。',
    browserVersion: '140.0.7339.16',
    chromeExecutable: 'playwright-default',
    environment: {
      platform: 'linux',
      release: '6.8.0-45-generic',
      node: 'v22.14.0',
      host: 'VM-0-15-ubuntu',
      remoteLinux: true,
      browserLockWrapper: 'audit-with-browser-lock',
      executionHost: 'audit-tencent',
    },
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

test('M243 parseArgs: --kernel-mode own-rust accepted, default prototype + default out dir under out/ (never reports/mountir)', () => {
  const defaults = runMountir.parseArgs([]);
  assert.equal(defaults.kernelMode, 'prototype');
  assert.equal(defaults.allowReportsWrite, false);
  assert.equal(defaults.remote, false);
  assert.equal(defaults.remoteHost, 'audit-tencent');
  assert.equal(defaults.kernelWasmPath, '');
  assert.equal(defaults.fontShaperWasmPath, '');
  assert.equal(defaults.outDir, path.join(AUDIT_DIR, 'out', 'mountir'));
  const relToReports = path.relative(path.join(AUDIT_DIR, 'reports'), defaults.outDir);
  assert.ok(relToReports.startsWith('..') || path.isAbsolute(relToReports), 'default out dir must not be inside reports/');

  assert.equal(runMountir.parseArgs(['--kernel-mode', 'own-rust']).kernelMode, 'own-rust');
  assert.equal(runMountir.parseArgs(['--kernel-mode', 'prototype']).kernelMode, 'prototype');
  assert.throws(() => runMountir.parseArgs(['--kernel-mode']), /--kernel-mode requires a value/);
  assert.throws(() => runMountir.parseArgs(['--kernel-mode', 'typora-rust']), /--kernel-mode must be one of prototype\|own-rust/);
  assert.throws(() => runMountir.parseArgs(['--kernel-mode', '--remote']), /--kernel-mode requires a value/);

  const remote = runMountir.parseArgs(['--remote', '--host', 'audit-tencent', '--kernel-mode', 'own-rust', '--out-dir', 'out/x', '--allow-reports-write']);
  assert.equal(remote.remote, true);
  assert.equal(remote.kernelMode, 'own-rust');
  assert.equal(remote.allowReportsWrite, true);
  assert.equal(remote.outDir, path.resolve('out/x'));
  assert.throws(() => runMountir.parseArgs(['--host', 'bad host;rm']), /invalid --host alias/);
  assert.throws(() => runMountir.parseArgs(['--remote-font', '/usr/share/x;rm -rf /']), /unsafe --remote-font path/);
  assert.equal(runMountir.parseArgs(['--remote-font', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']).remoteFontPath, '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
});

test('M243 resolveOutMountirDir refuses committed reports/ by default (lexical, dot-segment, case variant, junction) and allows out/ + explicit opt-in', async (t) => {
  const { resolveOutMountirDir } = runMountir;
  assert.throws(() => resolveOutMountirDir(path.join(REPORTS_DIR, 'mountir')), /refusing --out-dir inside committed reports/);
  assert.throws(() => resolveOutMountirDir(path.join(REPORTS_DIR, 'mountir', '..', 'other')), /refusing --out-dir inside committed reports/);
  assert.equal(resolveOutMountirDir(path.join(AUDIT_DIR, 'out', 'm243-ok')), path.join(AUDIT_DIR, 'out', 'm243-ok'));
  assert.equal(resolveOutMountirDir(path.join(REPORTS_DIR, 'mountir'), { allowReportsWrite: true }), path.join(REPORTS_DIR, 'mountir'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm243-out-guard-'));
  const linkPath = path.join(tmpRoot, 'reports-link');
  try {
    try {
      fs.symlinkSync(REPORTS_DIR, linkPath, 'junction');
    } catch {
      try { fs.symlinkSync(REPORTS_DIR, linkPath, 'dir'); } catch { t.skip('cannot create directory symlink/junction on this host'); return; }
    }
    assert.throws(() => resolveOutMountirDir(path.join(linkPath, 'mountir')), /refusing --out-dir inside committed reports/);
    assert.throws(() => resolveOutMountirDir(path.join(linkPath)), /refusing --out-dir inside committed reports/);
  } finally {
    try { fs.unlinkSync(linkPath); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
});

test('M243 buildPrototypePath: prototype URL unchanged; own-rust carries ?kernelMode=own-rust plus own kernel/font-shaper wasm and font paths', () => {
  assert.equal(runMountir.buildPrototypePath({ kernelMode: 'prototype' }), '/prototypes/mountir/index.html');
  assert.equal(runMountir.buildPrototypePath({}), '/prototypes/mountir/index.html');

  const defaultOwn = new URL(runMountir.buildPrototypePath({ kernelMode: 'own-rust' }), 'http://127.0.0.1:1234');
  assert.equal(defaultOwn.pathname, '/prototypes/mountir/index.html');
  assert.equal(defaultOwn.searchParams.get('kernelMode'), 'own-rust');
  assert.equal(defaultOwn.searchParams.get('kernelWasm'), '/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
  assert.equal(defaultOwn.searchParams.get('fontShaperWasm'), '/crates/audit-font-shaper/dist/audit_font_shaper.wasm');
  assert.equal(defaultOwn.searchParams.get('font'), null);

  const withFont = new URL(runMountir.buildPrototypePath({ kernelMode: 'own-rust', fontUrl: '/__mountir-font' }), 'http://127.0.0.1:1234');
  assert.equal(withFont.searchParams.get('font'), '/__mountir-font');

  const custom = new URL(runMountir.buildPrototypePath({
    kernelMode: 'own-rust',
    kernelWasmUrl: '/crates/custom/k.wasm',
    fontShaperWasmUrl: '/crates/custom/s.wasm',
  }), 'http://127.0.0.1:1234');
  assert.equal(custom.searchParams.get('kernelWasm'), '/crates/custom/k.wasm');
  assert.equal(custom.searchParams.get('fontShaperWasm'), '/crates/custom/s.wasm');
});

test('M243 resolveOwnRustAssets: own-rust records committed wasm bytes/sha256 + OS font hash; refuses missing/outside-audit wasm', () => {
  const proto = runMountir.resolveOwnRustAssets(runMountir.parseArgs([]));
  assert.equal(proto.protoPath, '/prototypes/mountir/index.html');
  assert.equal(proto.ownRust, null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm243-font-fixture-'));
  const tmpFont = path.join(tmpDir, 'fixture.ttf');
  fs.writeFileSync(tmpFont, Buffer.from('not-a-real-ttf-fixture-bytes-for-hash-only'));
  try {
    const assets = runMountir.resolveOwnRustAssets(runMountir.parseArgs(['--kernel-mode', 'own-rust', '--font', tmpFont]));
    assert.equal(assets.ownRust.kernelMode, 'own-rust');
    const kernelBuf = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'));
    const shaperBuf = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
    assert.equal(assets.ownRust.kernelWasm.path, 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
    assert.equal(assets.ownRust.kernelWasm.bytes, kernelBuf.byteLength);
    assert.equal(assets.ownRust.kernelWasm.sha256, sha256(kernelBuf));
    assert.equal(assets.ownRust.fontShaperWasm.bytes, shaperBuf.byteLength);
    assert.equal(assets.ownRust.fontShaperWasm.sha256, sha256(shaperBuf));
    assert.equal(assets.ownRust.font.path, tmpFont);
    assert.equal(assets.ownRust.font.bytes, Buffer.byteLength('not-a-real-ttf-fixture-bytes-for-hash-only'));
    assert.equal(assets.ownRust.font.sha256, sha256(Buffer.from('not-a-real-ttf-fixture-bytes-for-hash-only')));
    const url = new URL(assets.protoPath, 'http://127.0.0.1:1234');
    assert.equal(url.searchParams.get('kernelMode'), 'own-rust');
    assert.equal(url.searchParams.get('kernelWasm'), '/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
    assert.equal(url.searchParams.get('fontShaperWasm'), '/crates/audit-font-shaper/dist/audit_font_shaper.wasm');
    assert.equal(url.searchParams.get('font'), '/__mountir-font');
    assert.equal(assets.fontAbsPath, tmpFont);

    assert.throws(() => runMountir.resolveOwnRustAssets(runMountir.parseArgs(['--kernel-mode', 'own-rust', '--font', path.join(tmpDir, 'missing.ttf')])), /explicit font path not found/);
    assert.throws(() => runMountir.resolveOwnRustAssets(runMountir.parseArgs(['--kernel-mode', 'own-rust', '--kernel-wasm', path.join(tmpDir, 'outside.wasm')])), /not found/);
    fs.writeFileSync(path.join(tmpDir, 'outside.wasm'), Buffer.from([0, 97, 115, 109]));
    assert.throws(() => runMountir.resolveOwnRustAssets(runMountir.parseArgs(['--kernel-mode', 'own-rust', '--kernel-wasm', path.join(tmpDir, 'outside.wasm')])), /must live under audit/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M243 remote staging subset: includes browser modules, committed wasms, AIR1 fixtures and every static relative import', () => {
  const files = runMountir.computeAuditSubsetFileList();
  const required = [
    'package.json',
    'prototypes/mountir/index.html',
    'prototypes/mountir/mountir.mjs',
    'prototypes/mountir/own-kernel-session.mjs',
    'tools/mountir/run-mountir.mjs',
    'tools/mountir/mountir-bundle.mjs',
    'tools/mountir/render-report.mjs',
    'tools/compiler/from-m0a.mjs',
    'kernel/session.mjs',
    'src/runtime/slots-update.mjs',
    'src/font-shaper-rs/index.mjs',
    'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    'reports/compiled-ir/bin/clash-royale.air1',
    'reports/m0a/m0a-results.json',
  ];
  for (const rel of required) assert.ok(files.includes(rel), `staging list must include ${rel}`);
  assert.deepEqual(files, files.slice().sort(), 'staging list must be sorted');
  assert.ok(files.every((f) => !f.startsWith('/') && !f.includes('\\') && !f.split('/').includes('..')), 'staging list must use safe relative posix paths');

  const included = new Set(files);
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let checked = 0;
  for (const rel of files) {
    if (!rel.endsWith('.mjs') && !rel.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(AUDIT_DIR, rel), 'utf8');
    let m;
    while ((m = re.exec(src)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = path.relative(AUDIT_DIR, path.resolve(path.dirname(path.join(AUDIT_DIR, rel)), spec)).split(path.sep).join('/');
      assert.ok(included.has(target), `staging list missing static import target ${target} (from ${rel})`);
      checked += 1;
    }
  }
  assert.ok(checked > 50, `expected to check many relative imports, got ${checked}`);
});

test('M243 buildRemoteRunScript: runs inside remote audit-with-browser-lock, never touches local .team/chrome.lock; rejects unsafe dirs', () => {
  const script = runMountir.buildRemoteRunScript('/tmp/m243-mountir-AbC123');
  assert.ok(script.includes('audit-with-browser-lock timeout'));
  assert.ok(script.includes('AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900'));
  assert.ok(script.includes('PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright'));
  assert.ok(script.includes('NODE_PATH=/opt/audit-runner-tools/node_modules'));
  assert.ok(script.includes('AUDIT_MOUNTIR_INSIDE_BROWSER_LOCK=1'));
  assert.ok(script.includes('/usr/local/bin/node tools/mountir/run-mountir.mjs --remote-linux --kernel-mode own-rust --out-dir "$REMOTE_DIR/out" --tools-node-modules /opt/audit-runner-tools/node_modules'));
  assert.equal(script.includes('chrome.lock'), false, 'remote script must not acquire or fabricate a local chrome.lock');
  assert.equal(script.includes('.team/slots'), false, 'remote script must not touch local .team/slots');

  assert.throws(() => runMountir.buildRemoteRunScript('/tmp/m243-mountir-ok; rm -rf /'), /Unsafe remoteDir/);
  assert.throws(() => runMountir.buildRemoteRunScript('/home/ubuntu/audit-work/x'), /Unsafe remoteDir/);
  assert.throws(() => runMountir.buildRemoteRunScript('/tmp/m243-mountir-ok', { remoteFontPath: "/usr/share/x'; rm -rf /" }), /unsafe remoteFontPath/);
  const withFont = runMountir.buildRemoteRunScript('/tmp/m243-mountir-AbC123', { remoteFontPath: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf' });
  assert.ok(withFont.includes("--font '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'"));
  assert.equal(typeof runMountir.runRemoteMountir, 'function', 'remote orchestrator exported for inspection/tests');
});

test('M243 createTarBufferFromDir/extractTarBufferToDir round-trip nested out/ tar (regression: stdio ignore + absolute -C path)', (t) => {
  assert.equal(typeof runMountir.extractTarBufferToDir, 'function');
  assert.equal(typeof runMountir.createTarBufferFromDir, 'function');
  try {
    execFileSync('tar', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    t.skip('tar binary unavailable on this host');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm243-tar-helper-'));
  try {
    const srcDir = path.join(root, 'out');
    const dstDir = path.join(root, 'nested', 'm243-remote-own-rust');
    fs.mkdirSync(path.join(srcDir, 'screenshots'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'mountir-results.json'), '{"ok":true}\n');
    fs.writeFileSync(path.join(srcDir, 'MOUNTIR-MEASUREMENT-BUNDLE.md'), '# 中文报告\n');
    fs.writeFileSync(path.join(srcDir, 'screenshots', 'dpr1-initial.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(70000, 3)]));
    const tarBytes = runMountir.createTarBufferFromDir(srcDir);
    assert.ok(Buffer.isBuffer(tarBytes) && tarBytes.length > 0 && tarBytes.length % 512 === 0);
    const extracted = runMountir.extractTarBufferToDir(tarBytes, dstDir);
    assert.ok(extracted.includes('mountir-results.json'));
    assert.ok(extracted.includes('screenshots'));
    assert.equal(fs.readFileSync(path.join(dstDir, 'mountir-results.json'), 'utf8'), '{"ok":true}\n');
    assert.equal(fs.readFileSync(path.join(dstDir, 'MOUNTIR-MEASUREMENT-BUNDLE.md'), 'utf8'), '# 中文报告\n');
    assert.deepEqual(fs.readFileSync(path.join(dstDir, 'screenshots', 'dpr1-initial.png')).subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(fs.statSync(path.join(dstDir, 'screenshots', 'dpr1-initial.png')).size, 70008);
    assert.throws(() => runMountir.extractTarBufferToDir(Buffer.alloc(0), dstDir), /empty\/non-Buffer tar input/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M243 buildMountirMeasurementBundle maps own-rust browser results into audit-m1-measurement-bundle/1 fields with honest nulls', () => {
  const results = makeOwnRustResults();
  const bundle = buildMountirMeasurementBundle(results);

  assert.equal(bundle.schemaVersion, MOUNTIR_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal(bundle.kind, MOUNTIR_MEASUREMENT_BUNDLE_KIND);
  assert.equal(bundle.kernelMode, 'own-rust');
  assert.equal(bundle.windowValid, false);
  assert.equal(bundle.exclusiveWindow, false);
  assert.equal(bundle.chromeLockHeld, false);
  assert.equal(bundle.formalWindow, false);
  assert.match(bundle.windowDeclaration, /非独占/);
  assert.match(bundle.windowDeclaration, /非正式/);

  // coldMount: conservative frameMs.max = max(raw rAF samples/peaks, syncMs 22.4); raw rAF samples preserved separately.
  assert.equal(bundle.coldMount.frameMs.max, 22.4);
  assert.equal(bundle.coldMount.frameMs.rawRenderOnlyMax, 6.5);
  assert.deepEqual(bundle.coldMount.frameMs.rawRenderOnlySamples, [4.25, 0.31, 0.28, 0.33, 6.5, 0.52, 0.47, 0.5]);
  assert.deepEqual(bundle.coldMount.frameMs.samples, [4.25, 0.31, 0.28, 0.33, 6.5, 0.52, 0.47, 0.5, 22.4, 18.75]);
  assert.equal(bundle.coldMount.rowT, 44.25);
  assert.equal(bundle.coldMount.wallToSettled, 290.25);
  assert.equal(bundle.coldMount.syncMs, 22.4);
  assert.equal(bundle.coldMount.perDpr['1'].syncMs, 22.4);
  assert.equal(bundle.coldMount.perDpr['2'].syncMs, 18.75);

  // hudL1: own kernel counters are the kernelStep source; max across DPRs; slotJsMs samples from K=100 runs.
  assert.equal(bundle.hudL1.kernelStep, 0);
  assert.equal(bundle.hudL1.measureText, 0);
  assert.equal(bundle.hudL1.kernelMode, 'own-rust');
  assert.equal(bundle.hudL1.kernelLoaded, true);
  assert.match(bundle.hudL1.kernelEvidenceSource, /own-kernel-controller/);
  const expectedSlotSamples = [0.012, 0.015, 0.011, 0.014, 0.021, 0.024, 0.02, 0.022];
  assert.deepEqual(bundle.hudL1.slotJsMs.samples, expectedSlotSamples);
  assert.equal(bundle.hudL1.slotJsMs.median, medianOf(expectedSlotSamples));
  assert.equal(bundle.hudL1.slotJsMs.max, 0.024);
  assert.equal(bundle.hudL1.perDpr['1'].slotJsMs.max, 0.015);
  assert.equal(bundle.hudL1.perDpr['2'].slotJsMs.max, 0.024);

  // tierCounts aggregated over both DPR 600-bursts.
  assert.deepEqual(bundle.disclosure.tierCounts, { slotPatch: 2400, componentLocal: 0, domFallback: 0, pinnedL3: 0 });
  assert.equal(bundle.disclosure.tierCountsSemantics.rawPerDpr['1'].l1, 1200);
  assert.equal(bundle.disclosure.tierCountsSemantics.rawPerDpr['2'].patchSlots, 1200);

  // dprReadback from actual canvas backing / css ratio.
  assert.deepEqual(bundle.disclosure.dprReadback['1'], {
    devicePixelRatio: 1, renderScale: 1, canvasCssWidth: 390, canvasCssHeight: 844, canvasBackingWidth: 390, canvasBackingHeight: 844, innerWidth: 390, innerHeight: 844, renderScaleDerivation: 'canvasBackingWidth / canvasCssWidth',
  });
  assert.equal(bundle.disclosure.dprReadback['2'].devicePixelRatio, 2);
  assert.equal(bundle.disclosure.dprReadback['2'].renderScale, 2);
  assert.equal(bundle.disclosure.dprReadback['2'].canvasBackingWidth, 780);
  assert.equal(bundle.disclosure.golden, null);
  assert.equal(bundle.disclosure.glCounting, null);

  // environment.
  assert.equal(bundle.environment.chrome.version, '140.0.7339.16');
  assert.equal(bundle.environment.gpu.unmaskedRenderer, GPU_TEXT);
  assert.deepEqual(bundle.environment.viewport, { width: 390, height: 844 });
  assert.deepEqual(bundle.environment.dprs, [1, 2]);
  assert.equal(bundle.environment.kernelMode, 'own-rust');
  assert.equal(bundle.environment.textProviderKind, 'font-shaper-rs');
  assert.equal(bundle.environment.referenceWindow.windowValid, false);
  assert.equal(bundle.environment.referenceWindow.chromeLockHeld, false);
  assert.equal(bundle.environment.kernelWasm.bytes, 677514);

  // unmeasured gates are explicit null, never fabricated numbers.
  for (const name of ['box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll']) {
    assert.equal(bundle[name], null, `${name} must be null`);
    assert.ok(bundle.unmeasuredSections[name], `unmeasuredSections must explain ${name}`);
  }

  // evidence layers present + honest non-formal labeling.
  assert.ok(bundle.evidenceLayers.measured.length >= 4);
  assert.ok(bundle.evidenceLayers.measured.every((s) => typeof s === 'string' && s.length > 0));
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('windowValid=true') || s.includes('windowValid=false') || s.includes('正式窗')));
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('box / vsChrome / irVsOld / glDraw / scroll')));

  const md = renderMeasurementBundleMarkdown(bundle);
  assert.ok(md.includes('非正式参考窗'));
  assert.ok(md.includes('glDraw'));
  assert.ok(md.includes('windowValid=`false`'));
});

test('M243 bundle never hides non-zero kernelStep/measureText or dpr errors (no clamping/fabrication) and fails closed on missing inputs', () => {
  const results = makeOwnRustResults();
  results.hudBurst['2'].ownKernelEvidence.totalCallsDuring600Burst = 3;
  results.hudBurst['1'].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario = 2;
  const bundle = buildMountirMeasurementBundle(results);
  assert.equal(bundle.hudL1.kernelStep, 3, 'non-zero own kernel calls during L1 burst must be preserved');
  assert.equal(bundle.hudL1.measureText, 2, 'non-zero measureText must be preserved');

  const missingDpr = makeOwnRustResults();
  delete missingDpr.dprEvidence['2'];
  assert.throws(() => buildMountirMeasurementBundle(missingDpr), /results\.dprEvidence\[2\]/);

  const missingSamples = makeOwnRustResults();
  delete missingSamples.dprEvidence['1'].coldMount.frameMsSamplesWithFirstFrame;
  assert.throws(() => buildMountirMeasurementBundle(missingSamples), /frameMsSamplesWithFirstFrame/);

  const noOwnEvidence = makeOwnRustResults();
  delete noOwnEvidence.hudBurst['1'].ownKernelEvidence;
  assert.throws(() => buildMountirMeasurementBundle(noOwnEvidence), /ownKernelEvidence/);

  const notLoaded = makeOwnRustResults();
  notLoaded.hudBurst['1'].ownKernelEvidence.kernelLoaded = false;
  assert.throws(() => buildMountirMeasurementBundle(notLoaded), /kernelLoaded must be true/);

  const wrongBoot = makeOwnRustResults();
  wrongBoot.hudBurst['1'].pageBoot.kernelModeLive = 'prototype';
  assert.throws(() => buildMountirMeasurementBundle(wrongBoot), /pageBoot\.kernelModeLive must be 'own-rust'/);

  const dprMismatch = makeOwnRustResults();
  dprMismatch.dprEvidence['2'].viewportActual.devicePixelRatio = 1;
  assert.throws(() => buildMountirMeasurementBundle(dprMismatch), /DPR2 readback mismatch/);

  const noGpu = makeOwnRustResults();
  noGpu.dprEvidence['1'].gpuInfo = {};
  assert.throws(() => buildMountirMeasurementBundle(noGpu), /lacks unmaskedRenderer\/renderer/);
});

test('M243 prototype-mode bundle marks kernelLoaded=false and explicitly warns kernelStep=0 is not own-kernel evidence', () => {
  const results = makeOwnRustResults();
  results.kernelMode = 'prototype';
  results.ownRust = null;
  for (const dpr of ['1', '2']) {
    const hub = results.hudBurst[dpr];
    delete hub.ownKernelEvidence;
    hub.pageBoot = { kernelModeLive: 'prototype', ownRustBoot: null };
    hub.kernelPathEvidence.wasmInstantiateCallsTotal = 0;
    hub.kernelPathEvidence.kernelStepWrappedCallsTotal = 0;
  }
  const bundle = buildMountirMeasurementBundle(results);
  assert.equal(bundle.kernelMode, 'prototype');
  assert.equal(bundle.hudL1.kernelLoaded, false);
  assert.equal(bundle.hudL1.kernelStep, 0);
  assert.match(bundle.hudL1.kernelEvidenceSource, /prototype page: no layout kernel loaded/);
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('非 own-rust')));
});

test('M243 M237 producer consumption: bundle schema identity accepted, non-formal window rejected fail-closed, measured fields schema-valid', () => {
  const bundle = buildMountirMeasurementBundle(makeOwnRustResults());

  const norm = normalizeM1MeasurementBundle(bundle);
  assert.equal(norm.ok, false, 'reference-window bundle must not be accepted as a formal measurement bundle');
  assert.equal(norm.identityOk, true, 'bundle identity (schemaVersion/kind) must be recognized');
  assert.equal(norm.bundleSchemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal(norm.measurements, null, 'window conflicts reject the bundle before measurements are normalized');
  assert.equal(norm.errors.some((e) => e.code === 'bundle-schema-unsupported'), false);
  assert.equal(norm.errors.some((e) => e.code === 'missing-measurement'), false);
  for (const code of norm.errors.map((e) => e.code)) assert.equal(code, 'bundle-window-conflict');
  const conflictPaths = norm.errors.map((e) => e.path);
  assert.ok(conflictPaths.includes('bundle.windowDeclaration'));
  assert.ok(conflictPaths.includes('bundle.windowValid'));
  assert.ok(conflictPaths.includes('bundle.exclusiveWindow'));
  assert.ok(conflictPaths.includes('bundle.chromeLockHeld'));
  assert.ok(conflictPaths.includes('bundle.formalWindow'));
  assert.equal(bundle.windowValid, false);
  assert.equal(bundle.exclusiveWindow, false);

  // Even with a synthetic valid outerMeta, the producer must never turn this bundle into a formal report.
  const produced = produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, false);
  assert.equal(produced.report, null);
  assert.equal(produced.verdict, null);
  assert.ok(produced.errors.some((e) => e.code === 'bundle-window-conflict' && e.path === 'bundle.windowDeclaration'));

  // Without window-claim keys, all 7 measurement sections + companions normalize cleanly (schemaVersion/kind/fields consumable).
  const stripped = structuredClone(bundle);
  for (const key of ['windowDeclaration', 'windowValid', 'exclusiveWindow', 'chromeLockHeld', 'formalWindow', 'formalM1MilestoneGate']) {
    delete stripped[key];
  }
  const normStripped = normalizeM1MeasurementBundle(stripped);
  assert.equal(normStripped.ok, true, JSON.stringify(normStripped.errors));
  assert.equal(normStripped.identityOk, true);
  assert.deepEqual(Object.keys(normStripped.measurements).sort(), [...M1_MEASUREMENT_SECTION_NAMES].sort());
  assert.equal(normStripped.measurements.box, null);
  assert.equal(normStripped.measurements.glDraw, null);
  assert.equal(normStripped.measurements.coldMount.frameMs.max, bundle.coldMount.frameMs.max);
  assert.equal(normStripped.measurements.hudL1.kernelStep, 0);
  assert.equal(normStripped.environment.chrome.version, '140.0.7339.16');
  assert.equal(normStripped.disclosure.tierCounts.slotPatch, 2400);
  assert.equal(normStripped.evidenceLayers.measured.length, bundle.evidenceLayers.measured.length);

  // Measured fields themselves are M237 schema-compatible when placed into an otherwise-valid report shape.
  const report = makeGoodReport();
  report.coldMount = structuredClone(bundle.coldMount);
  report.hudL1 = structuredClone(bundle.hudL1);
  report.environment = structuredClone(bundle.environment);
  report.evidenceLayers = structuredClone(bundle.evidenceLayers);
  report.disclosure.tierCounts = structuredClone(bundle.disclosure.tierCounts);
  report.disclosure.dprReadback = structuredClone(bundle.disclosure.dprReadback);
  const schema = validateM1ReportSchema(report);
  assert.equal(schema.ok, true, `measured bundle fields must satisfy M237 schema: ${JSON.stringify(schema.errors)}`);

  // If the honest null sections were carried into a report, schema rejects every unmeasured gate (no silent pass).
  const producedPartial = produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle: stripped,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(producedPartial.ok, false);
  assert.equal(producedPartial.report, null);
  const schemaErrorPaths = producedPartial.errors.filter((e) => e.source === 'schema').map((e) => e.path);
  for (const unmeasured of ['box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll']) {
    assert.ok(schemaErrorPaths.includes(unmeasured), `null ${unmeasured} must be rejected by the formal schema`);
  }
  assert.ok(schemaErrorPaths.includes('disclosure.golden'), 'null golden must be rejected by the formal schema');
  assert.ok(schemaErrorPaths.includes('disclosure.glCounting'), 'null glCounting must be rejected by the formal schema');
  assert.equal(schemaErrorPaths.includes('coldMount'), false);
  assert.equal(schemaErrorPaths.includes('hudL1'), false);
});

test('M262-R2 run-mountir AIR1 accounting: gate residual requires raw - mountBake - lazyDelta === 0 and consistency', () => {
  const { computeAir1MeasureTextAccounting } = runMountir;
  assert.equal(typeof computeAir1MeasureTextAccounting, 'function', 'run-mountir must export the AIR1 accounting helper for regression tests');

  // Real-AIR1 repro (R1 P1-1): subset {'0'} bake=1, updates '7'/'12' lazily bake 3, raw=4.
  const repro = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 4,
    glyphAtlasBakeMeasureTextCallsDuringMount: 1,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
  });
  assert.equal(repro.measureTextDeltaDuringMountAndUpdates, 0);
  assert.equal(repro.accountingConsistent, true);
  assert.equal(repro.glyphAtlasLazyBakeMeasureTextCallsTotal, 3);

  // Gate-shape mirror of dpr{1,2}.realM27Air1BoxesIndependentOk: boxes + residual 0 + consistent.
  const gatePass = (air1) => air1.boxesOk === true && air1.maxAbsDiffPx <= 0.01 && air1.measureTextDeltaDuringMountAndUpdates === 0 && air1.glyphAtlasAccountingConsistent !== false;
  assert.equal(gatePass({ boxesOk: true, maxAbsDiffPx: 0, ...repro }), true);

  // An unexplained runtime measureText (positive residual) must fail the gate.
  const unexplained = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 7,
    glyphAtlasBakeMeasureTextCallsDuringMount: 1,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
  });
  assert.equal(unexplained.measureTextDeltaDuringMountAndUpdates, 3);
  assert.equal(gatePass({ boxesOk: true, maxAbsDiffPx: 0, ...unexplained }), false);

  // Probe under-count (negative residual) must fail closed.
  const inconsistent = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 2,
    glyphAtlasBakeMeasureTextCallsDuringMount: 1,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
  });
  assert.equal(inconsistent.accountingConsistent, false);
  assert.equal(gatePass({ boxesOk: true, maxAbsDiffPx: 0, ...inconsistent }), false);

  // Scenario source must actually use the three-term accounting (guards against reverting to
  // the raw-minus-mountBake-only formula that broke the browser gate).
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'mountir', 'run-mountir.mjs'), 'utf8');
  assert.ok(src.includes('glyphAtlasLazyBakeMeasureTextCallsDelta'), 'AIR1 scenario must disclose the lazy-bake delta');
  assert.ok(src.includes('glyphAtlasLazyBakeMeasureTextCallsTotal'), 'AIR1 scenario must disclose the lazy-bake total');
  assert.ok(src.includes('measureTextRawDelta - glyphAtlasBake - glyphAtlasLazyBakeDelta'), 'AIR1 residual must subtract mount bake AND lazy delta');
});

test('M243 new/updated mountir files stay LF and browser-safe (no node:, eval, new Function)', () => {
  const bundleSrc = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'mountir', 'mountir-bundle.mjs'), 'utf8');
  assert.equal(bundleSrc.includes('\r'), false, 'mountir-bundle.mjs must use LF');
  assert.doesNotMatch(bundleSrc, /from\s+['"]node:/);
  assert.equal(/(?:^|[^\w$])eval\s*\(/.test(bundleSrc), false);
  assert.equal(/new\s+Function\b/.test(bundleSrc), false);

  for (const rel of [
    'tools/mountir/run-mountir.mjs',
    'test/mountir-kernel/run-mountir-own-rust-bundle.test.mjs',
    'prototypes/mountir/index.html',
    'prototypes/mountir/mountir.mjs',
  ]) {
    const raw = fs.readFileSync(path.join(AUDIT_DIR, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use LF line endings`);
  }

  const html = fs.readFileSync(path.join(AUDIT_DIR, 'prototypes', 'mountir', 'index.html'), 'utf8');
  assert.ok(html.includes("params.get('kernelMode') === 'own-rust'"));
  assert.ok(html.includes("resolveSameOriginUrl('kernelWasm'"));
  assert.ok(html.includes("resolveSameOriginUrl('fontShaperWasm'"));
  assert.ok(html.includes('window.__mountIROwnRustBoot'));
  assert.doesNotMatch(html, /from\s+['"]node:/);
});
