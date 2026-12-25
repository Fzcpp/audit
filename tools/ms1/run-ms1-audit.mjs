import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMs1Pipeline } from './pipeline.mjs';
import { runAllMs1Scenarios } from './run-scenarios.mjs';
import { detectOwnRustKernel } from './rust-kernel-adapter.mjs';

export const MS1_SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(MS1_SCRIPT_DIR, '..', '..');

function toLf(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

function isMeasuredIrEntry(entry) {
  return Boolean(entry) && typeof entry.deltaGt4 === 'number' && Number.isFinite(entry.deltaGt4)
    && typeof entry.maxDelta === 'number' && Number.isFinite(entry.maxDelta)
    && typeof entry.pass === 'boolean';
}

function readJsonSafe(absPath) {
  if (!fs.existsSync(absPath)) return { present: false, pathLabel: null, data: null };
  try {
    const raw = toLf(fs.readFileSync(absPath, 'utf8'));
    return { present: true, data: JSON.parse(raw) };
  } catch (err) {
    return { present: false, parseError: err && err.message ? err.message : String(err), data: null, unreadable: true };
  }
}

function walkFiles(dir, predicate = () => true, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'target') continue;
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function gitExec(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: toLf(stdout) };
  } catch (err) {
    return { ok: false, stdout: '', error: err && err.message ? err.message : String(err) };
  }
}

export function parseMs1AuditCliArgs(argv = process.argv.slice(2)) {
  const out = { outDir: path.join(DEFAULT_AUDIT_DIR, 'reports', 'ms1'), skipGateTests: false };
  const takeValue = (flag, index) => {
    const value = argv[index];
    if (value === undefined || value === null || value === '' || String(value).startsWith('--')) {
      throw new Error(`${flag} requires a non-empty value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--out') {
      out.outDir = path.resolve(takeValue('--out', ++i));
    } else if (token === '--audit-dir') {
      out.auditDir = path.resolve(takeValue('--audit-dir', ++i));
    } else if (token === '--skip-gate-tests') {
      out.skipGateTests = true;
    } else if (token === '--help' || token === '-h') {
      out.help = true;
    } else {
      throw new Error(`unknown argument: ${token}`);
    }
  }
  return out;
}

function collectGate1(auditDir) {
  const srcDir = path.join(auditDir, 'src');
  const srcFiles = walkFiles(srcDir, (f) => f.endsWith('.mjs') || f.endsWith('.js')).sort();
  const nodeImportMatches = [];
  const nodeImportSpecifiers = new Set();
  const importRe = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"`])((?:node:)[^'"`]*)\1/g;
  const requireRe = /\brequire\s*\(\s*(['"`])((?:node:)[^'"`]*)\1\s*\)/g;

  for (const file of srcFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const text = toLf(raw).split('\n');
    text.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      const rel = path.relative(auditDir, file).replace(/\\/g, '/');
      let m;
      importRe.lastIndex = 0;
      while ((m = importRe.exec(line)) !== null) {
        nodeImportMatches.push({ file: rel, line: idx + 1, specifier: m[2], snippet: trimmed.slice(0, 160) });
        nodeImportSpecifiers.add(m[2]);
      }
      requireRe.lastIndex = 0;
      while ((m = requireRe.exec(line)) !== null) {
        nodeImportMatches.push({ file: rel, line: idx + 1, specifier: m[2], snippet: trimmed.slice(0, 160) });
        nodeImportSpecifiers.add(m[2]);
      }
    });
  }

  const cratesDir = path.join(auditDir, 'crates');
  const committedWasmInCrates = walkFiles(cratesDir, (f) => f.endsWith('.wasm')).map((f) => path.relative(auditDir, f).replace(/\\/g, '/'));

  const lsFiles = gitExec(['ls-files'], auditDir);
  const trackedFiles = lsFiles.ok ? lsFiles.stdout.split('\n').filter(Boolean) : [];
  const trackedTargetFiles = trackedFiles.filter((f) => /(^|\/)target\//.test(f));
  const trackedFontBinaryFiles = trackedFiles.filter((f) => /\.(ttf|otf|woff|woff2|ttc|eot)$/i.test(f));

  const gate1Pass = srcFiles.length > 0 && nodeImportMatches.length === 0 && trackedTargetFiles.length === 0 && trackedFontBinaryFiles.length === 0;
  return {
    id: 1,
    name: '独立自包含与运行时零 node: 导入',
    status: gate1Pass ? 'pass' : 'fail',
    runtimeSrcScannedFileCount: srcFiles.length,
    runtimeSrcNodeImportCount: nodeImportMatches.length,
    runtimeSrcNodeImportSpecifiers: Array.from(nodeImportSpecifiers).sort(),
    runtimeSrcNodeImports: nodeImportMatches,
    cratesWasmPresentInCheckout: committedWasmInCrates,
    cratesWasmCount: committedWasmInCrates.length,
    gitLsFilesCheckedCount: trackedFiles.length,
    trackedTargetPathCount: trackedTargetFiles.length,
    trackedTargetPaths: trackedTargetFiles.slice(0, 20),
    trackedFontBinaryCount: trackedFontBinaryFiles.length,
    trackedFontBinaryPaths: trackedFontBinaryFiles.slice(0, 20),
    evidenceFiles: ['src/', 'crates/'],
  };
}

function runSingleNodeTestFile(auditDir, relFile, envExtra) {
  const absFile = path.join(auditDir, relFile);
  const res = spawnSync(process.execPath, ['--test', absFile], {
    cwd: auditDir,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180000,
    env: { ...process.env, ...(envExtra || {}) },
  });
  const out = toLf(String(res.stdout || '') + '\n' + String(res.stderr || ''));
  const readMetric = (label) => {
    const m = out.match(new RegExp('^ℹ ' + label + '\\s+(\\d+)', 'm')) || out.match(new RegExp('# ' + label + '\\s+(\\d+)', 'm'));
    return m ? Number(m[1]) : null;
  };
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  const failedMatch = out.match(/(?:✖|not ok) ([^\n]+)/);
  return {
    file: relFile,
    executed: true,
    exitCode,
    passed: exitCode === 0,
    tests: readMetric('tests'),
    pass: readMetric('pass'),
    fail: readMetric('fail'),
    skipped: readMetric('skipped'),
    firstFailure: exitCode === 0 ? null : (failedMatch ? failedMatch[1].slice(0, 200) : out.slice(-400)),
  };
}

function collectGate2(auditDir, options) {
  const kernelDir = path.join(auditDir, 'crates', 'audit-layout-kernel');
  const fontShaperDir = path.join(auditDir, 'crates', 'audit-font-shaper');
  const kernelWasm = path.join(kernelDir, 'dist', 'audit_layout_kernel.wasm');
  const kernelSession = path.join(auditDir, 'kernel', 'session.mjs');
  const kernelTestsDir = path.join(auditDir, 'test', 'kernel');
  const fontWasm = path.join(fontShaperDir, 'dist', 'audit_font_shaper.wasm');
  const fontLoaderCandidates = [
    path.join(auditDir, 'src', 'font-shaper-rs', 'index.mjs'),
    path.join(auditDir, 'src', 'font-shaper', 'index.mjs'),
  ].filter((p) => fs.existsSync(p));

  const kernelTests = fs.existsSync(kernelTestsDir)
    ? fs.readdirSync(kernelTestsDir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `test/kernel/${f}`)
    : [];
  const fontTestCandidates = [
    path.join(auditDir, 'test', 'font-shaper-rs'),
    path.join(auditDir, 'test', 'font-shaper'),
  ].filter((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
  const fontTests = fontTestCandidates.flatMap((dir) =>
    fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.relative(auditDir, path.join(dir, f)).replace(/\\/g, '/')));
  const ms1KernelTestRel = 'test/ms1/rust-kernel-integration.test.mjs';
  const ms1KernelTestPresent = fs.existsSync(path.join(auditDir, ms1KernelTestRel));

  const kernelMerged = fs.existsSync(kernelWasm) && fs.existsSync(kernelSession);
  const fontMerged = fs.existsSync(fontWasm) && fontLoaderCandidates.length > 0;

  const perFileResults = [];
  if (!options.skipGateTests) {
    const filesToRun = [];
    if (kernelMerged) filesToRun.push(...kernelTests);
    if (fontMerged) filesToRun.push(...fontTests);
    if (kernelMerged && ms1KernelTestPresent) filesToRun.push(ms1KernelTestRel);
    for (const rel of filesToRun) {
      perFileResults.push(runSingleNodeTestFile(auditDir, rel, options.testEnv || null));
    }
  }

  const crateTestFiles = perFileResults.filter((r) => r.file !== ms1KernelTestRel);
  const ms1M71Result = perFileResults.find((r) => r.file === ms1KernelTestRel) || null;
  const anyExecutedFailure = perFileResults.some((r) => r.exitCode !== 0 || (typeof r.fail === 'number' && r.fail > 0));
  const totalPass = perFileResults.reduce((acc, r) => acc + (r.pass || 0), 0);
  const totalFail = perFileResults.reduce((acc, r) => acc + (r.fail || 0), 0);
  const totalSkipped = perFileResults.reduce((acc, r) => acc + (r.skipped || 0), 0);
  const totalTests = perFileResults.reduce((acc, r) => acc + (r.tests || 0), 0);

  let status;
  const missingComponents = [];
  if (!kernelMerged) missingComponents.push('m71-layout-kernel');
  if (!fontMerged) missingComponents.push('m72-font-shaper');
  if (!kernelMerged && !fontMerged) status = 'pending-m71';
  else if (!kernelMerged) status = anyExecutedFailure ? 'fail' : 'pending-m71';
  else if (!fontMerged) status = anyExecutedFailure ? 'fail' : 'pending-m72';
  else {
    status = !options.skipGateTests && perFileResults.length > 0 && !anyExecutedFailure ? 'pass' : 'fail';
  }

  const siblingInnerAuditDir = path.resolve(auditDir, '..', '..', 'audit');
  const siblingFontWasm = path.join(siblingInnerAuditDir, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
  const siblingNote = !fontMerged && fs.existsSync(siblingFontWasm)
    ? '相邻主检出内层 audit 仓（独立 git 工作树）已存在 M72 audit_font_shaper.wasm，但尚未合入当前 Tower worktree 基线，本闸仅按当前 checkout 存在性判定'
    : null;

  return {
    id: 2,
    name: '自有 Rust 内核与自有字体 shaping',
    status,
    missingComponents,
    pendingTag: status.startsWith('pending-') ? status : null,
    layoutKernel: {
      crateDirPresent: fs.existsSync(kernelDir),
      cargoTomlPresent: fs.existsSync(path.join(kernelDir, 'Cargo.toml')),
      wasmPresent: fs.existsSync(kernelWasm),
      wasmRelativePath: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
      jsSessionPresent: fs.existsSync(kernelSession),
      jsSessionRelativePath: 'kernel/session.mjs',
      merged: kernelMerged,
      testFilesPresent: kernelTests,
      testFileCount: kernelTests.length,
    },
    fontShaper: {
      crateDirPresent: fs.existsSync(fontShaperDir),
      cargoTomlPresent: fs.existsSync(path.join(fontShaperDir, 'Cargo.toml')),
      wasmPresent: fs.existsSync(fontWasm),
      wasmRelativePath: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
      jsLoaderRelativePaths: fontLoaderCandidates.map((p) => path.relative(auditDir, p).replace(/\\/g, '/')),
      merged: fontMerged,
      testFilesPresent: fontTests,
      testFileCount: fontTests.length,
    },
    crateTestsRun: {
      executed: perFileResults.length > 0,
      fileCount: perFileResults.length,
      totalTests,
      totalPass,
      totalFail,
      totalSkipped,
      allExitZero: perFileResults.length > 0 && !anyExecutedFailure,
      perFileResults,
    },
    crateOnlySummary: {
      fileCount: crateTestFiles.length,
      allExitZero: crateTestFiles.length > 0 && crateTestFiles.every((r) => r.exitCode === 0),
    },
    ms1KernelIntegrationTest: ms1M71Result || {
      file: ms1KernelTestRel,
      executed: false,
      passed: false,
      reason: kernelMerged ? (options.skipGateTests ? 'skipped by --skip-gate-tests' : 'file missing') : 'M71 kernel not merged in this checkout (condition test also skipped in test runner)',
    },
    siblingCheckoutObservation: siblingNote,
    evidenceFiles: [
      'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
      'kernel/session.mjs',
      'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    ],
  };
}

async function collectGate3(auditDir) {
  const pipeline = await createMs1Pipeline({ auditDir });
  const scenarios = await runAllMs1Scenarios(createMs1Pipeline);

  const aOk = scenarios.A.openDeckTwoWrites.mergedDomCommitCalls === 1
    && scenarios.A.pureTextFiveWrites.mergedDomCommitCalls === 1
    && scenarios.A.pureTextFiveWrites.mergedReconcileCalls === 0
    && scenarios.A.pureTextFiveWrites.fingerprintMatchesTarget === true
    && scenarios.A.mixedClassAndTextFiveWrites.mergedDomCommitCalls === 1
    && scenarios.A.mixedClassAndTextFiveWrites.finalDomContainsLastSuffix === true;

  const bOk = scenarios.B.l1WritesDelta === scenarios.B.totalSlotUpdates
    && scenarios.B.layoutDeltaCallsDelta === 0
    && scenarios.B.kernelStepCountDelta === 0
    && scenarios.B.bridgeSendDeltaRequestsDelta === 0
    && scenarios.B.incrementalVsFullPoolBaselinePct < 10;

  const cOk = scenarios.C.pureScrollPhaseBeforeMidRead.kernelDeltaCalls === 0
    && scenarios.C.pureScrollPhaseAfterMidRead.kernelDeltaCalls === 0
    && scenarios.C.midGeometryRead.guardSyncFlushDelta === 1
    && scenarios.C.midGeometryRead.errorPx < 0.01
    && scenarios.C.finalGeometryRead.errorPx < 0.01;

  const dOk = scenarios.D.transitionInterruptionsExact === 200
    && scenarios.D.allTargetsByteIdenticalViaM14 === true
    && scenarios.D.negativeControlChainDiffDetectedResidual === true;

  const airOk = pipeline.air1Packages.compiledIr.ok === true
    && pipeline.air1Packages.compiledIr.validationOk === true
    && pipeline.compiledCardAir1.validationOk === true;

  return {
    id: 3,
    name: '端到端组装真实数据流（场景 A–D，纯 Node）',
    status: airOk && aOk && bOk && cOk && dOk ? 'pass' : 'fail',
    l2Mode: pipeline.l2Mode,
    l2BridgePresent: Boolean(pipeline.l2Bridge),
    air1Loading: {
      compiledIr: {
        ok: pipeline.air1Packages.compiledIr.ok,
        validationOk: pipeline.air1Packages.compiledIr.validationOk,
        byteLength: pipeline.air1Packages.compiledIr.byteLength || 0,
        templateCount: pipeline.air1Packages.compiledIr.templateCount || 0,
        slotCount: pipeline.air1Packages.compiledIr.slotCount || 0,
      },
      lk2Prebake: {
        present: pipeline.air1Packages.lk2Prebake.present,
        ok: pipeline.air1Packages.lk2Prebake.ok,
        validationOk: pipeline.air1Packages.lk2Prebake.validationOk,
        byteLength: pipeline.air1Packages.lk2Prebake.byteLength || 0,
        templateCount: pipeline.air1Packages.lk2Prebake.templateCount || 0,
        slotCount: pipeline.air1Packages.lk2Prebake.slotCount || 0,
      },
      pipelineCompiledStateAir1: {
        validationOk: pipeline.compiledCardAir1.validationOk,
        byteLength: pipeline.compiledCardAir1.byteLength,
        stateCount: pipeline.compiledCardAir1.stateCount,
      },
      sceneInitialDrawCalls: pipeline.sceneBuilder._lastResult.stats.drawCalls,
      sceneInitialInstancedDrawCalls: pipeline.sceneBuilder._lastResult.stats.instancedDrawCalls,
      sceneInitialInstanceCount: pipeline.sceneBuilder._lastResult.stats.instanceCount,
    },
    checks: { air1Packages: airOk, scenarioA: aOk, scenarioB: bOk, scenarioC: cOk, scenarioD: dOk },
    scenarios,
    evidenceFiles: ['tools/ms1/pipeline.mjs', 'tools/ms1/run-scenarios.mjs', 'test/ms1/integration-assembly.test.mjs'],
  };
}

function collectGate4(auditDir) {
  const pgPath = path.join(auditDir, 'reports', 'pixel-gates', 'pixel-gates-results.json');
  const divPath = path.join(auditDir, 'reports', 'divergences', 'results.json');
  const gsPath = path.join(auditDir, 'reports', 'golden-selftest', 'remote-results.json');
  const spPath = path.join(auditDir, 'reports', 'state-patches', 'state-patches-results.json');
  const fbPath = path.join(auditDir, 'reports', 'font-bake', 'font-bake-results.json');

  const pgRel = 'reports/pixel-gates/pixel-gates-results.json';
  const divRel = 'reports/divergences/results.json';
  const gsRel = 'reports/golden-selftest/remote-results.json';

  const pg = readJsonSafe(pgPath);
  let pixelGates = { status: pg.unreadable ? 'unreadable' : 'missing', file: pgRel };
  if (pg.unreadable) pixelGates.parseError = pg.parseError;
  if (pg.present && pg.data) {
    const j = pg.data;
    const rows = [];
    const dprs = j.perDpr || {};
    for (const dprKey of Object.keys(dprs).sort()) {
      const dprData = dprs[dprKey];
      const summary = (j.summary && j.summary[dprKey]) || {};
      const comps = dprData.comparisons || {};
      for (const arm of ['irOriginal', 'irAlignedTemplate', 'oldPipeline']) {
        const vsChrome = (comps[`${arm}.vsChrome`] || (arm === 'oldPipeline' ? dprData.oldPipeline?.vsChrome : null));
        const irVsOld = comps[`${arm}.irVsOld`] || null;
        const sumVc = summary[`${arm}.vsChrome`] || null;
        const sumIo = summary[`${arm}.irVsOld`] || null;
        if (vsChrome || irVsOld) {
          rows.push({
            dpr: dprData.dpr ?? dprKey,
            arm,
            vsChrome: vsChrome ? {
              paint: vsChrome.paint,
              blob: vsChrome.blob ?? vsChrome.blobCount,
              maxBoxDelta: vsChrome.maxBoxDelta ?? vsChrome.boxVsChrome?.maxBoxDelta ?? null,
              maxDeltaReference: vsChrome.maxDeltaReference ?? null,
              ink: vsChrome.ink ?? null,
              inkMass: vsChrome.inkMass ?? null,
              pass: sumVc ? sumVc.pass : (vsChrome.pass ?? null),
            } : null,
            irVsOld: irVsOld ? {
              deltaGt4: irVsOld['delta>4'] ?? irVsOld.deltaGt4Pixels ?? sumIo?.deltaGt4 ?? null,
              deltaGt4Pixels: irVsOld.deltaGt4Pixels ?? irVsOld['delta>4'] ?? null,
              maxDelta: irVsOld.maxDelta ?? sumIo?.maxDelta ?? null,
              diffPixels: irVsOld.diffPixels ?? sumIo?.diffPixels ?? null,
              pass: irVsOld.pass ?? sumIo?.pass ?? null,
            } : (sumIo ? {
              deltaGt4: sumIo.deltaGt4 ?? null,
              maxDelta: sumIo.maxDelta ?? null,
              diffPixels: sumIo.diffPixels ?? null,
              pass: sumIo.pass ?? null,
            } : null),
            drawCalls: dprData.arms && dprData.arms[arm] && dprData.arms[arm].glCounts
              ? dprData.arms[arm].glCounts.drawCallsTotal
              : (arm === 'oldPipeline' && dprData.oldPipeline?.glCounts ? dprData.oldPipeline.glCounts.drawCallsTotal : null),
          });
        }
      }
    }
    const irRows = rows.filter((r) => r.irVsOld);
    const allIrDeltaGt4Zero = irRows.length > 0 && irRows.every((r) => isMeasuredIrEntry(r.irVsOld) && r.irVsOld.deltaGt4 === 0);
    const allIrMaxDeltaLe2 = irRows.length > 0 && irRows.every((r) => isMeasuredIrEntry(r.irVsOld) && r.irVsOld.maxDelta <= 2);
    const chromeRows = rows.filter((r) => r.vsChrome && r.arm !== 'oldPipeline');
    const allChromePaintBlobPass = chromeRows.length > 0 && chromeRows.every((r) => r.vsChrome.pass === true && r.vsChrome.paint <= 0.005 && r.vsChrome.blob <= 16);
    pixelGates = {
      status: rows.length > 0 ? 'collected' : 'empty',
      file: pgRel,
      mission: j.mission,
      browserVersion: j.environment?.browserVersion || null,
      host: j.environment?.os || null,
      fixtureScopeNote: 'M47 纯矢量夹具（无文本节点，ink/inkMass 为 notApplicable）；非皇战真实页面集成像素门',
      rows,
      checks: { irVsOldDeltaGt4AllZero: allIrDeltaGt4Zero, irVsOldMaxDeltaAllLe2: allIrMaxDeltaLe2, vsChromePaintAndBlobPass: allChromePaintBlobPass },
    };
  }

  const div = readJsonSafe(divPath);
  let divergences = { status: div.unreadable ? 'unreadable' : 'missing', file: divRel };
  if (div.unreadable) divergences.parseError = div.parseError;
  if (div.present && div.data) {
    const j = div.data;
    let chromePass = 0, chromeTotal = 0, typoPass = 0, typoTotal = 0;
    for (const c of j.cases || []) {
      chromePass += c.chromeSummary?.passCount || 0;
      chromeTotal += c.chromeSummary?.total || 0;
      typoPass += c.typoSummary?.passCount || 0;
      typoTotal += c.typoSummary?.total || 0;
    }
    const divCaseCount = (j.cases || []).length;
    divergences = {
      status: divCaseCount > 0 ? 'collected' : 'empty',
      file: divRel,
      mission: j.mission,
      totalCases: j.summary?.totalCases ?? (j.cases || []).length,
      confirmedCases: j.summary?.confirmedCases ?? null,
      notReproducedCases: j.summary?.notReproducedCases ?? null,
      overallConfirmedCases: j.summary?.overallConfirmedCases ?? null,
      totalConfirmedChecks: j.summary?.totalConfirmedChecks ?? null,
      totalChecks: j.summary?.totalChecks ?? null,
      independentChecksConfirmed: j.summary?.independentConfirmedChecks ?? null,
      independentChecksTotal: j.summary?.independentTotalChecks ?? null,
      chromePassCount: chromePass,
      chromeTotalCount: chromeTotal,
      chromeAllPass: chromeTotal > 0 && chromePass === chromeTotal,
      typoraPassCount: typoPass,
      typoraTotalCount: typoTotal,
      chromiumVersion: j.meta?.chromiumVersion || null,
      wxOnlyUncoveredNote: 'M33 未覆盖微信真机专属 A6.3/A6.4（wx.loadFont 与 wx 假 style fontVariantNumeric）',
    };
  }

  const gs = readJsonSafe(gsPath);
  let goldenSelftest = { status: gs.unreadable ? 'unreadable' : 'missing', file: gsRel };
  if (gs.unreadable) goldenSelftest.parseError = gs.parseError;
  if (gs.present && gs.data) {
    const j = gs.data;
    let positivePass = 0, positiveTotal = 0, negativeTotal = 0, negativeExpectedFailOk = 0, cliPositivePass = 0, cliNegativeRejected = 0, cliTotal = 0;
    for (const c of j.cases || []) {
      positiveTotal += 1;
      if (c.positive?.pass) positivePass += 1;
      for (const neg of c.negatives || []) {
        negativeTotal += 1;
        if (neg.pass === false) negativeExpectedFailOk += 1;
      }
    }
    for (const cli of j.cliChecks || []) {
      cliTotal += 1;
      if (cli.tag === 'positive' && cli.exitCode === 0) cliPositivePass += 1;
      if (cli.tag !== 'positive' && cli.exitCode !== 0) cliNegativeRejected += 1;
    }
    goldenSelftest = {
      status: (positiveTotal > 0 || cliTotal > 0) ? 'collected' : 'empty',
      file: gsRel,
      overallPass: j.overallPass === true,
      positivePass,
      positiveTotal,
      negativeTotal,
      negativeRejectedCount: negativeExpectedFailOk,
      negativeAllRejected: negativeTotal > 0 && negativeExpectedFailOk === negativeTotal,
      cliChecksTotal: cliTotal,
      cliPositiveExit0Count: cliPositivePass,
      cliNegativeExitNonZeroCount: cliNegativeRejected,
      browserVersion: j.browserVersion || null,
    };
  }

  const sp = readJsonSafe(spPath);
  const statePatches = sp.present && sp.data
    ? { status: 'collected', file: 'reports/state-patches/state-patches-results.json', totals: sp.data.totals || null, invariants: sp.data.invariants || null }
    : { status: 'missing', file: 'reports/state-patches/state-patches-results.json' };

  const fb = readJsonSafe(fbPath);
  const fontBake = fb.present && fb.data
    ? { status: 'collected', file: 'reports/font-bake/font-bake-results.json', summary: fb.data.summary || fb.data.totals || null }
    : { status: 'missing', file: 'reports/font-bake/font-bake-results.json' };

  const anyCollected = pixelGates.status === 'collected' || divergences.status === 'collected' || goldenSelftest.status === 'collected';
  return {
    id: 4,
    name: '像素与行为已合入证据汇总',
    status: anyCollected ? 'evidence-collected-with-scope-limits' : 'missing',
    pixelGates,
    divergences,
    goldenSelftest,
    statePatches,
    fontBake,
    scopeLimitNote: '以上证据均来自已合入的离线/合成夹具/远端 Chromium 报告；尚未完成 MS1 组装管线在正式浏览器窗对皇战真实手牌/HUD 的集成像素与行为对拍',
  };
}

function collectGate5(auditDir, gate2, gate3) {
  const baselineRel = 'reports/baseline/c8b2f04-four-blocks.json';
  const baseline = readJsonSafe(path.join(auditDir, baselineRel));

  const windowValidActual = baseline.present && baseline.data ? baseline.data.windowValid : null;
  const summary = baseline.present && baseline.data ? baseline.data.summary || {} : {};

  const knownUnmet = [
    {
      item: `M34 c8b2f04 干净窗四块切屏基线 windowValid=${windowValidActual}`,
      evidenceFile: baselineRel,
      actual: {
        windowValid: windowValidActual,
        status: baseline.data ? baseline.data.status : null,
        formalAttemptsExecuted: summary.formalAttemptsExecuted ?? null,
        formalAttemptsWindowValidTrue: summary.formalAttemptsWindowValidTrue ?? null,
        coldDeckFrameMsRefMedian: summary.coldDeckFrameMsRefMedian ?? null,
        coldBattleFrameMsRefMedian: summary.coldBattleFrameMsRefMedian ?? null,
        steadyDeckFrameMsRefMedian: summary.steadyDeckFrameMsRefMedian ?? null,
        steadyBattleFrameMsRefMedian: summary.steadyBattleFrameMsRefMedian ?? null,
        attempt1FailedChecks: summary.attempt1FailedChecks || [],
        attempt2FailedChecks: summary.attempt2FailedChecks || [],
      },
      impact: '四块切屏不能引用当前 c8b2f04 实测作为干净基线，仍只能标历史 eb90fb9 参照并注明待重测',
    },
    {
      item: 'MS1 组装管线冷挂载正式窗与真实浏览器 L1/滚动/innerHTML 帧时序未达标/未测',
      evidenceFile: baselineRel,
      actual: { status: 'not-measured-in-formal-browser-window' },
      impact: '纯 Node 数据流指标不能替代点击到完整上屏总墙钟 row.t / syncMs / frameMs 双口径',
    },

    {
      item: 'M47 像素门为纯矢量夹具（无文本节点，ink/inkMass 为 notApplicable），非 MS1 组装场景像素达标证据',
      evidenceFile: 'reports/pixel-gates/pixel-gates-results.json',
      actual: { fixtureScope: 'vector-only fixture' },
      impact: '组装管线的文本、真实游戏 DOM 与多场景像素对拍仍待浏览器窗完成',
    },
    {
      item: 'M33 8 组分歧中 6 组 confirmed、2 组在 pageChecks 下未复现，且 typora 仅通过 41/93（Chrome 通过 93/93）',
      evidenceFile: 'reports/divergences/results.json',
      actual: { status: 'divergences-known-not-fixed-by-ms1-harness' },
      impact: 'M33 证明分歧存在与 Chrome 原生行为基线，不代表 typora 已修复这些分歧',
    },
  ];

  if (!gate2.layoutKernel.merged || gate2.status === 'pending-m71') {
    knownUnmet.splice(2, 0, {
      item: '自有 Rust 内核（M71）未合入当前 checkout',
      evidenceFile: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
      actual: { status: gate2.status, wasmPresent: gate2.layoutKernel.wasmPresent, sessionPresent: gate2.layoutKernel.jsSessionPresent },
      impact: 'M71 条件测试 test/ms1/rust-kernel-integration.test.mjs 按设计 skip；需待 M71 合入后由 Chief 在主工作树补跑',
    });
  }
  if (!gate2.fontShaper.merged) {
    knownUnmet.splice(gate2.layoutKernel.merged ? 2 : 3, 0, {
      item: '自有字体 shaping crate（M72）未合入当前 checkout',
      evidenceFile: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
      actual: { status: gate2.fontShaper.wasmPresent ? 'wasm-present-but-loader-missing' : 'missing-in-this-checkout', wasmPresent: gate2.fontShaper.wasmPresent },
      impact: '闸 2 如实标明缺少 M72（pending-m72 或 pending-m71），不借用相邻内层 git 仓产物冒充本分支已合入',
    });
  }
  if (gate2.layoutKernel.merged && gate2.fontShaper.merged && gate2.status === 'fail') {
    knownUnmet.push({
      item: '自有内核/字体 crate 测试或 M73 M71 集成测试未通过',
      evidenceFile: 'kernel/session.mjs',
      actual: gate2.crateTestsRun.perFileResults.filter((r) => !r.passed),
      impact: '测试 exitCode 非 0 或 fail>0，闸 2 如实标 fail',
    });
  }

  const pgForGate5 = readJsonSafe(path.join(auditDir, 'reports', 'pixel-gates', 'pixel-gates-results.json'));
  if (pgForGate5.present && pgForGate5.data && pgForGate5.data.summary) {
    // Impact tail derives from the irAlignedTemplate entries actually present in the
    // evidence (per DPR bucket); a bucket without that arm is reported as unmeasured,
    // never upgraded to the hardcoded delta>4=0 / maxDelta=0 claim.
    const alignedImpactParts = Object.keys(pgForGate5.data.summary).map((key) => {
      const bucket = pgForGate5.data.summary[key];
      const aligned = bucket ? bucket['irAlignedTemplate.irVsOld'] : null;
      if (!aligned) return key + ' 未测（证据无 irAlignedTemplate.irVsOld）';
      if (!isMeasuredIrEntry(aligned)) return key + ' 未测（irAlignedTemplate.irVsOld 字段缺失）';
      return key + ' delta>4=' + aligned.deltaGt4 + ' / maxDelta=' + aligned.maxDelta + ' / pass=' + aligned.pass;
    });
    const alignedImpact = alignedImpactParts.length > 0 ? alignedImpactParts.join('；') : '无数据';
    for (const dprKey of Object.keys(pgForGate5.data.summary)) {
      const dprSummary = pgForGate5.data.summary[dprKey] || {};
      for (const arm of ['irOriginal', 'irAlignedTemplate']) {
        const entry = dprSummary[arm + '.irVsOld'];
        if (entry && entry.pass === false) {
          knownUnmet.push({
            item: 'pixel-gates ' + dprKey + ' ' + arm + '.irVsOld 未通过内部停稳门（delta>4 / maxDelta 超标）',
            evidenceFile: 'reports/pixel-gates/pixel-gates-results.json',
            actual: { dpr: dprKey, arm, deltaGt4: entry.deltaGt4 ?? null, maxDelta: entry.maxDelta ?? null, diffPixels: entry.diffPixels ?? null, pass: entry.pass },
            impact: '存在未过内部停稳门的对比臂；对齐模板臂 irAlignedTemplate 实测：' + alignedImpact,
          });
        }
      }
    }
  }

  const browserPendingChecklist = [
    {
      id: 'ms1-integrated-chrome-pixel-battle-deck',
      title: 'MS1 组装管线皇战手牌/HUD 在 Chrome 原版 vs IR 适配版对拍（DPR 1 与 DPR 2，含文本 ink/inkMass）',
      cwdLabel: 'audit/ 根目录（在正式 Chrome 槽协议下执行）',
      cli: 'node tools/pixel-gates/run-pixel-gates.mjs --out out/ms1-integrated-pixel --typora-root <typora-wt-audit路径> --audit-root <audit绝对路径> --samples 64',
      remoteAlternativeCli: 'node tools/pixel-gates/run-remote.mjs --out out/ms1-pixel-remote --samples 64',
      reasonPending: '当前环境按铁律禁止启动 Chrome/浏览器；M47 既有结果仅为纯矢量夹具（ink/inkMass=notApplicable），非组装管线对拍',
      lockSlotRequirement: '确定性像素门占 1 个 .team/slots 槽（≤2），不占 chrome.lock（正式计时除外）',
    },
    {
      id: 'm34-clean-window-four-blocks-window-valid',
      title: 'M34 c8b2f04 四块切屏干净持锁计时窗重测（必须 windowValid=true）',
      cwdLabel: '主工作树根目录（wrapper 自动申请/释放独占 chrome.lock）',
      cli: 'node audit/tools/bench-baseline/wrapper.mjs --run-tag ms1-clean-attempt-1 --work-dir audit/out/ms1-bench-attempt1 --result-out audit/out/ms1-bench-attempt1/result.json --typora-root <typora-wt-audit路径> --games-root <games路径>',
      reasonPending: '当前 M34 报告 windowValid=' + String(windowValidActual) + '，所有读数仅作无效窗参考',
      lockSlotRequirement: '独占持 chrome.lock，排空 preSlots=0、preChromeCount=0、foreignChromeMax=0，post/pre 探针漂移在 ±25% 内',
    },
    {
      id: 'ms1-cold-mount-and-l1-clean-window',
      title: 'MS1 冷挂载峰值 frameMs ≤20ms、点击总墙钟（row.t/syncMs）与 L1 单槽 JS ≤0.05ms 正式窗计时',
      cwdLabel: '主工作树根目录（持独占 chrome.lock）',
      cli: 'node audit/tools/bench-baseline/wrapper.mjs --run-tag ms1-cold-l1-formal --work-dir audit/out/ms1-cold-l1 --result-out audit/out/ms1-cold-l1/result.json --cold-pairs 8 --steady-pairs 8 --steady-cycles 2 --typora-root <typora-wt-audit路径> --games-root <games路径>',
      reasonPending: 'Node 同步任务内 L1 槽更新与无头数据流测试不产生正式浏览器窗 frameMs / row.t / GPU 帧耗时',
      lockSlotRequirement: '独占 chrome.lock，双口径同时报告 frameMs 与 row.t/syncMs，附 tierCounts',
    },
    {
      id: 'ms1-harness-browser-integration',
      title: '把 tools/ms1/pipeline.mjs 的皇战 5 手牌 + HUD + 滚动 + innerHTML 场景接入真实浏览器页面（IR 保留态实例批 vs 原版 DOM）做正式像素/盒对拍',
      cwdLabel: 'audit/ 根目录',
      cli: 'node tools/mountir/run-mountir.mjs --out-dir out/ms1-mountir-browser',
      reasonPending: '现有 mountIR 浏览器原型入口可跑浏览器挂载对拍；MS1 组装场景浏览器夹具入口待 Chief 在正式窗口接线后执行',
      lockSlotRequirement: '占 1 个 slot 做盒/像素对拍；计时部分另走 chrome.lock',
    },
    {
      id: 'm57-golden-compare-positive-negative-live',
      title: 'M57 golden-compare 远端 Chrome 正负例自测重放（真实 Chrome golden 与负例拦截）',
      cwdLabel: '腾讯云 audit-tencent（远端 Chromium 140，浏览器锁包装器）',
      cli: 'node audit/tools/golden-compare/run-remote-selftest.mjs',
      reasonPending: 'Node 验收只引用已合入的 remote-results.json；不重新启动浏览器',
      lockSlotRequirement: '远端使用浏览器锁包装器；本地需占 slot',
    },
    {
      id: 'm33-divergences-live-recheck',
      title: '8 组基线分歧正式 Chrome 复测（build-page 完整引擎 + shim-inject 交叉核对）',
      cwdLabel: '腾讯云 audit-tencent（远端 /usr/local/bin/audit-with-browser-lock）',
      cli: 'node audit/tools/repro/run-live/run-all.mjs --remote-run --cases-dir /tmp/ms1-cases --typora-root /tmp/ms1-typ --esbuild-dir /tmp/ms1-esbuild --build-dir /tmp/ms1-build-main --out-dir /tmp/ms1-out-main --typora-method build-page',
      reasonPending: '只读引用既有 M33 报告；本任务不启动浏览器或 SSH 远端',
      lockSlotRequirement: '远端浏览器锁包装器',
    },
    {
      id: 'font-bake-browser-canvas-kerning',
      title: '离线字体 advance/kern 烘焙（Chromium canvas fontKerning 真实度量）',
      cwdLabel: '腾讯云 audit-tencent（远端浏览器锁包装器）',
      cli: 'node audit/tools/font-baker/run-font-bake.mjs --out audit/out/ms1-font-bake',
      reasonPending: '字体像素度量依赖浏览器 canvas，本任务纯 Node 不启动浏览器',
      lockSlotRequirement: '远端 audit-with-browser-lock',
    },
  ];

  return {
    id: 5,
    name: '已知留门与未达标项清单',
    status: 'open-items-documented',
    m34WindowValidActual: windowValidActual,
    knownUnmet,
    pendingBrowserWindowChecklist: browserPendingChecklist,
    noteOnMs1Scenarios: {
      l1KernelStepZero: gate3.scenarios.B.kernelStepCountDelta === 0,
      scenarioACommitCoalesced: gate3.scenarios.A.pureTextFiveWrites.mergedDomCommitCalls === 1,
    },
  };
}

function collectGate6(repoRoot, auditDir, defaultOutDir) {
  const ls = gitExec(['rev-parse', '--show-toplevel'], repoRoot);
  const top = ls.ok ? path.resolve(ls.stdout.trim()) : repoRoot;
  const relAudit = path.relative(top, auditDir).replace(/\\/g, '/') || 'audit';
  const statusRes = gitExec(['status', '--short', '-uall', '--', relAudit, 'audit-lab'], top);
  const lines = statusRes.stdout.split('\n').filter((l) => l.trim().length > 0);

  const outRelFromTop = path.relative(top, defaultOutDir).replace(/\\/g, '/');
  const allowedMs1Prefixes = [relAudit + '/tools/ms1', relAudit + '/test/ms1', relAudit + '/reports/ms1', outRelFromTop].filter(Boolean);

  const unexpected = [];
  const ms1Owned = [];
  for (const line of lines) {
    const filePart = line.slice(3).replace(/^"|"$/g, '');
    const isMs1 = allowedMs1Prefixes.some((p) => filePart === p || filePart.startsWith(p + '/'));
    if (isMs1) ms1Owned.push({ status: line.slice(0, 2), file: filePart });
    else unexpected.push(line);
  }

  return {
    id: 6,
    name: 'Git 卫生（audit/ 与 audit-lab/ 无意外未跟踪垃圾）',
    status: statusRes.ok && unexpected.length === 0 ? 'pass' : (statusRes.ok ? 'fail' : 'unavailable'),
    gitStatusAvailable: statusRes.ok,
    totalChangedOrUntrackedEntries: lines.length,
    ms1ScopeEntries: ms1Owned,
    unexpectedEntries: unexpected,
    unexpectedCount: unexpected.length,
    ms1ScopeFileCount: ms1Owned.length,
    note: '严格只应出现 audit/tools/ms1、audit/test/ms1、audit/reports/ms1（或自定义 --out 目录）下的 M73 文件',
  };
}

function formatNum(v, digits = 4) {
  if (v === null || v === undefined || typeof v !== 'number' || Number.isNaN(v)) return 'N/A';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function renderMarkdownReport(results) {
  const { gates } = results;
  const g1 = gates.gate1;
  const g2 = gates.gate2;
  const g3 = gates.gate3;
  const g4 = gates.gate4;
  const g5 = gates.gate5;
  const g6 = gates.gate6;

  const lines = [];
  const push = (s = '') => lines.push(s);

  push('# MS1 里程碑六道闸端到端组装验收报告（M73）');
  push('');
  push('> 本报告由 `node tools/ms1/run-ms1-audit.mjs` 自动生成，所有数字由脚本实时读取文件或运行真实管线计算填入。');
  push('> 本次验收**纯 Node 运行**（含 WebAssembly.instantiate 在 Node 内跑真实 LK2 wasm），未启动 Chrome / Playwright / 浏览器窗。');
  push('> 证据分层：代码路径与 Node 数据流结果标【代码实证】；推算比值标【估算/推断】；未在正式浏览器干净窗跑出的性能/像素指标一律标【未证实待验】。');
  push('');
  push('## 六道闸总览');
  push('');
  push('| 闸 | 名称 | 状态 | 关键结论 |');
  push('| --- | --- | --- | --- |');
  push(`| 闸 1 | ${g1.name} | ${g1.status} | 运行时 src/ 扫描 ${g1.runtimeSrcScannedFileCount} 个文件，真实 node: 导入 **${g1.runtimeSrcNodeImportCount}** 处；git ls-files 中 target/ **${g1.trackedTargetPathCount}** 个、字体二进制 **${g1.trackedFontBinaryCount}** 个 |`);
  push(`| 闸 2 | ${g2.name} | ${g2.status} | M71 自有布局内核 wasm=${g2.layoutKernel.wasmPresent ? '存在' : '缺失'}、session.mjs=${g2.layoutKernel.jsSessionPresent ? '存在' : '缺失'}；M72 字体 shaper wasm=${g2.fontShaper.wasmPresent ? '存在' : '缺失'} |`);
  push(`| 闸 3 | ${g3.name} | ${g3.status} | L2 模式 **${g3.l2Mode}**；场景 A/B/C/D 通过：${[g3.checks.scenarioA, g3.checks.scenarioB, g3.checks.scenarioC, g3.checks.scenarioD].map((v) => (v ? '✓' : '✗')).join(' / ')} |`);
  push(`| 闸 4 | ${g4.name} | ${g4.status} | pixel-gates=${g4.pixelGates.status}、divergences=${g4.divergences.status}、golden-selftest=${g4.goldenSelftest.status}；像素残差未过内部增强门见 4.1 与闸 5 |`);
  push(`| 闸 5 | ${g5.name} | ${g5.status} | M34 windowValid 实际值 = **${g5.m34WindowValidActual}**；已知未达标项 ${g5.knownUnmet.length} 项；待正式浏览器窗清单 ${g5.pendingBrowserWindowChecklist.length} 项 |`);
  push(`| 闸 6 | ${g6.name} | ${g6.status} | git status（-uall）变更/未跟踪文件共 ${g6.totalChangedOrUntrackedEntries} 个，M73 范围内 ${g6.ms1ScopeFileCount} 个，范围外意外文件 **${g6.unexpectedCount}** 个 |`);
  push('');

  push('## 闸 1：独立自包含与运行时 `node:` 导入核查');
  push('');
  push('| 检查项 | 实测值 | 结论 |');
  push('| --- | --- | --- |');
  push(`| src/ 扫描 .mjs/.js 文件数 | ${g1.runtimeSrcScannedFileCount} | — |`);
  push(`| 真实 import node:* 语句数（排除注释） | ${g1.runtimeSrcNodeImportCount} | ${g1.runtimeSrcNodeImportCount === 0 ? '通过（0 个 node: 导入）' : '存在导入，如实列出'} |`);
  push(`| 本 checkout crates/ 下 .wasm 产物 | ${g1.cratesWasmCount} 个 | ${g1.cratesWasmCount === 0 ? '当前 Tower 基线尚无 crates/ 产物' : g1.cratesWasmPresentInCheckout.join(', ')} |`);
  push(`| git ls-files 跟踪 target/ 路径数 | ${g1.trackedTargetPathCount} | ${g1.trackedTargetPathCount === 0 ? '通过（无编译 target 入库）' : '未通过'} |`);
  push(`| git ls-files 跟踪字体二进制（ttf/otf/woff/woff2/ttc/eot）数 | ${g1.trackedFontBinaryCount} | ${g1.trackedFontBinaryCount === 0 ? '通过（无字体二进制入库，ADR-004 合规）' : '未通过'} |`);
  push('');

  push('## 闸 2：自有 Rust 布局内核（M71）与字体 Shaper（M72）');
  push('');
  push(`当前状态：**${g2.status}**${g2.missingComponents.length ? `（缺失组件：${g2.missingComponents.join(', ')}）` : ''}`);
  push('');
  push('| 组件 | crate 目录 | Cargo.toml | dist wasm | JS 绑定/入口 | 测试文件数 |');
  push('| --- | --- | --- | --- | --- | --- |');
  push(`| audit-layout-kernel (M71) | ${g2.layoutKernel.crateDirPresent ? '有' : '无'} | ${g2.layoutKernel.cargoTomlPresent ? '有' : '无'} | ${g2.layoutKernel.wasmPresent ? '存在' : '缺失'} | ${g2.layoutKernel.jsSessionPresent ? 'kernel/session.mjs 存在' : '缺失'} | ${g2.layoutKernel.testFileCount} |`);
  push(`| audit-font-shaper (M72) | ${g2.fontShaper.crateDirPresent ? '有' : '无'} | ${g2.fontShaper.cargoTomlPresent ? '有' : '无'} | ${g2.fontShaper.wasmPresent ? '存在' : '缺失'} | ${g2.fontShaper.jsLoaderRelativePaths.join(', ') || '缺失'} | ${g2.fontShaper.testFileCount} |`);
  push('');
  push('### 2.1 各测试文件实测结果（逐文件独立 node --test 运行）');
  push('');
  push('| 测试文件 | 已执行 | exitCode | tests | pass | fail | skipped | 文件级结论 |');
  push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  if (g2.crateTestsRun.perFileResults.length === 0) {
    push('| — | false | — | — | — | — | — | 当前 checkout 无已合入的 M71/M72 测试可跑 |');
  } else {
    for (const r of g2.crateTestsRun.perFileResults) {
      push(`| \`${r.file}\` | ${r.executed} | ${r.exitCode} | ${r.tests ?? '—'} | ${r.pass ?? '—'} | ${r.fail ?? '—'} | ${r.skipped ?? '—'} | ${r.passed ? 'pass' : 'fail'} |`);
    }
  }
  push('');
  push(`汇总：执行文件 ${g2.crateTestsRun.fileCount} 个，tests=${g2.crateTestsRun.totalTests}，pass=${g2.crateTestsRun.totalPass}，fail=${g2.crateTestsRun.totalFail}，skipped=${g2.crateTestsRun.totalSkipped}。闸 2 status 严格由组件存在性与上述测试 exitCode 共同决定（全部齐备且 exitCode 全为 0 → pass；测试非 0 → fail；只缺 M71 → pending-m71；只缺 M72 → pending-m72）。`);
  if (g2.siblingCheckoutObservation) {
    push('');
    push(`补充事实（只读观察，不用于判 pass）：${g2.siblingCheckoutObservation}。`);
  }
  push('');
  push('- 条件测试补跑说明：`test/ms1/rust-kernel-integration.test.mjs` 已按真实 `session.mjs` 导出协议（`createAuditKernelSession` → `mountTree(treeKey, descriptor)` / `updateDelta(treeKey, patch)` / `dispose(treeKey)`，处理 `needsFull`/`status` 触发 `mountTree` 重建）实现；基线 `src/lk2/session.mjs` 每个 poolKey 在使用前先检查 `ownedTreeKeys()` 并按需 `acquireTreeKey(key)`。M71 未合入时该测试 `t.skip(\'M71 own Rust kernel not merged yet in this checkout\')`。**待 M71 合入后由 Chief 在主工作树运行 `cd audit && AUDIT_TYPORA_ROOT=<typora-wt-audit路径> node --test test/ms1/rust-kernel-integration.test.mjs` 补跑**。严禁伪造 wasm。');
  push('');
  push('## 闸 3：端到端组装真实数据流（纯 Node）');
  push('');
  push(`L2 运行模式：**${g3.l2Mode}**（l2Bridge 挂载=${g3.l2BridgePresent}；real-lk2 为真实 LK2 wasm + M48 bridge，fallback-stub 为无外部 typora wasm 时的优雅回退）。`);
  push('');
  push('### 1) AIR1 包校验与装载 + 场景组装与 draw plan');
  push('');
  push('| 包 / 指标 | 结果 |');
  push('| --- | --- |');
  const air = g3.air1Loading;
  push(`| reports/compiled-ir/bin/clash-royale.air1 | M67 validateAir1Bytes ok=${air.compiledIr.validationOk}，M27 装载 ok=${air.compiledIr.ok}，字节=${air.compiledIr.byteLength}，模板=${air.compiledIr.templateCount}，槽=${air.compiledIr.slotCount} |`);
  push(`| reports/lk2-prebake/bin/clash-royale.air1 | ${air.lk2Prebake.present ? `present=true，M67 ok=${air.lk2Prebake.validationOk}，M27 装载 ok=${air.lk2Prebake.ok}，字节=${air.lk2Prebake.byteLength}，模板=${air.lk2Prebake.templateCount}，槽=${air.lk2Prebake.slotCount}` : 'present=false（文件不存在，未伪造）'} |`);
  push(`| M50 state-baker → M37 compileAir1Package → M67/M27 状态补丁包 | validateAir1Bytes ok=${air.pipelineCompiledStateAir1.validationOk}，字节=${air.pipelineCompiledStateAir1.byteLength}，状态补丁数=${air.pipelineCompiledStateAir1.stateCount} |`);
  push(`| 初始场景（5 手牌 + 计时器 HUD，含槽绑定与状态）draw plan | draw calls=${air.sceneInitialDrawCalls}，instanced draw calls=${air.sceneInitialInstancedDrawCalls}，实例数=${air.sceneInitialInstanceCount}（scene-assembler 合并为共享批次） |`);
  push('');

  const a = g3.scenarios.A;
  push('### 2) 场景 A：同帧 innerHTML 写合并与槽 patch 短路');
  push('');
  push('| 子场景 | 合并前（逐次提交）DOM 提交次数 | 合并后（commit-coalescer）DOM 提交次数 | 合并次数 coalesced | DOM 提交次数比值（后/前） | DOM 工作量比值（后/前） | 备注 |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  push(`| openDeck 连续 2 次 innerHTML（首次 5 张 + 仅 1 张选中/文本变化） | ${a.openDeckTwoWrites.unmergedDomCommitCalls} | **${a.openDeckTwoWrites.mergedDomCommitCalls}** | ${a.openDeckTwoWrites.mergedCoalescedCount} | ${formatNum(a.openDeckTwoWrites.domCommitRatio, 2)} | ${a.openDeckTwoWrites.mergedDomOps}/${a.openDeckTwoWrites.unmergedDomOps}（${formatNum(a.openDeckTwoWrites.domWorkloadRatio, 2)}） | 首次空基线写入分类为 ${a.openDeckTwoWrites.writeActions[0]}，第二次为 ${a.openDeckTwoWrites.writeActions[1]}；合并后按最终 intent 执行 1 次真实提交 |`);
  push(`| 已挂载列表同帧连续 5 次纯文本 innerHTML | ${a.pureTextFiveWrites.unmergedDomCommitCalls} | **${a.pureTextFiveWrites.mergedDomCommitCalls}** | ${a.pureTextFiveWrites.mergedCoalescedCount} | ${formatNum(a.pureTextFiveWrites.domCommitReductionRatio, 2)} | **${a.pureTextFiveWrites.beforeAfterDomWorkRatio}**（文本槽写 ${a.pureTextFiveWrites.mergedTextWrites} 次 vs ${a.pureTextFiveWrites.unmergedTextWrites} 次） | 5 次分类均为 ${a.pureTextFiveWrites.writeActions[0]}（slot 类型 ${a.pureTextFiveWrites.slotKinds[0].join(',')}），合并后 ` + '`reconcileCalls=0`，纯文本短路，`layoutDelta=0`，DOM `treeFingerprint` 与目标完全一致 |');
  push(`| 对照：5 次含 class（稀有度/选中态）+ 文本变化的 innerHTML | ${a.mixedClassAndTextFiveWrites.unmergedDomCommitCalls} | **${a.mixedClassAndTextFiveWrites.mergedDomCommitCalls}** | ${a.mixedClassAndTextFiveWrites.mergedCoalescedCount} | ${formatNum(a.mixedClassAndTextFiveWrites.mergedDomCommitCalls / a.mixedClassAndTextFiveWrites.unmergedDomCommitCalls, 2)} | ${a.mixedClassAndTextFiveWrites.mergedDomOps}/${a.mixedClassAndTextFiveWrites.unmergedDomOps} | 含 class 状态变化（非纯文本短路）：合并后走槽 patch（path=${a.mixedClassAndTextFiveWrites.mergedPath}），只提交最后一次选中的 class+text（${a.mixedClassAndTextFiveWrites.mergedDomOps} 次槽写），最终 DOM 包含最后一次文本=${a.mixedClassAndTextFiveWrites.finalDomContainsLastSuffix} |`);
  push('');
  push('> 口径说明【代码实证】：`classifyFragmentUpdate` 在同骨架 class+text 变化时同样返回 `patch-slots`（而非 `planReconcile`）；纯文本差异与含 class 状态差异在上面分别标注，没有混为一谈。');
  push('> 模板选择说明：胶水层在 `classifyFragmentUpdate` 中选择单动态 class 槽模板（`class="${cls}"`），只是为了显式确定走 `patch-slots` 还是 `keyed-reconcile` 分支；模块内 `matchesPartsPattern` 本身支持多 slot 分段匹配（多动态 class 槽同样返回 `patch-slots`），场景 A 结论与该模板选择无关。');
  push('');

  const b = g3.scenarios.B;
  push('### 3) 场景 B：L1 HUD 定宽数值槽更新（计时器 + 圣水共 600 次）');
  push('');
  push('| 指标 | 实测值 | 硬门 / 期望 |');
  push('| --- | --- | --- |');
  push(`| L1 槽更新总次数（计时器 ${b.timerUpdates} + 圣水 ${b.elixirUpdates}） | ${b.totalSlotUpdates}（L1 接受 ${b.l1TierAcceptedWrites}） | 600 次全走 L1 |`);
  push(`| L1 槽更新触发布局 sendDelta 次数 | **${b.layoutDeltaCallsDelta}**（含 L2 bridge deltaRequests 增量 ${b.bridgeSendDeltaRequestsDelta}、scheduler kernelDelta 增量与 layoutDeltaCalls 字段增量 ${b.layoutDeltaCallsFieldDelta}） | 严格 0 |`);
  push(`| L1 槽更新触发 kernel_step 次数（lk2 session 包装计数） | **${b.kernelStepCountDelta}** | 严格 0 |`);
  push(`| mock WebGL2 真实 bufferSubData 调用次数 / 上传字节 | ${b.bufferSubDataCallsInMockGL} 次 / **${b.bufferSubDataBytesInMockGL} B**（单次最大 ${b.maxSingleBufferSubDataBytes} B） | 仅上传脏字节区间 |`);
  push(`| pipeline 统计 uploadedBytes 增量 | ${b.pipelineUploadedBytesFieldDelta} B（与 mock GL 记录完全一致=${b.pipelineUploadedBytesFieldDelta === b.bufferSubDataBytesInMockGL}） | — |`);
  push(`| 增量上传总字节 / 每帧全量重传实例池基线（${b.totalGpuPoolByteLength}B × 600） | **${b.incrementalVsFullPoolBaselinePct.toFixed(4)}%**（基线 ${b.fullPoolUploadBaselineBytes} B） | 远小于 100%（实测 <5%） |`);
  push(`| 纯 L1 槽更新 K=${b.timing.pureSlotK} 同同步任务批摊薄均摊耗时 | **${formatNum(b.timing.pureSlotAmortizedPerUpdateMs, 5)} ms/次**（批中位数折算 ${formatNum(b.timing.pureSlotBatchMedianPerUpdateMs, 5)} ms） | M1 单槽 JS ≤${b.timing.hardGateSlotJsMs} ms（Node 内数据流口径，非浏览器正式窗【未证实待验】） |`);
  push(`| 含 M53 text-pack 字形打包 + uploader staging 写入的管线 L1 路径均摊 | ${formatNum(b.timing.pipelineFullSlotPathAmortizedMs, 5)} ms/次（K=${b.timing.K}，${b.timing.pipelineBatchRepetitions} 批共 ${formatNum(b.timing.pipelineFullSlotPathElapsedMs, 2)} ms） | 如实列出，与纯 M20 槽更新分开 |`);
  push(`| M68 evaluateM1Gates 对 HUD L1 三项子集判定 | gateSubsetPass=${b.m1PerfGateEvaluation.gateSubsetPass}（passed ${b.m1PerfGateEvaluation.passedCount}/3，partial=true） | kernel-step / measureText / slotJsMs 按数值容差判定 |`);
  push('');
  push(`> Timer 精度说明：${b.timing.timerNote}。`);
  push('');

  const c = g3.scenarios.C;
  push('### 4) 场景 C：G0 滚动平移与同步几何读守卫');
  push('');
  push('| 阶段 | kernel delta / sendDelta 次数 | kernel_step 次数 | syncReadGuard.syncFlushCount | 读数 y（px） | 公式预期 y（px） | 误差（px） |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  push(`| 初始干净几何读 | 0 | 0 | ${c.initialCleanRead.guardSyncFlushCountBefore}→${c.initialCleanRead.guardSyncFlushCountAfter} | ${c.initialCleanRead.rectY} | ${c.initialCleanRead.rectY} | ${c.initialCleanRead.errorPx} |`);
  push(`| 纯滚动前 15 次（scrollTop 0→60） | **${c.pureScrollPhaseBeforeMidRead.kernelDeltaCalls}** | **${c.pureScrollPhaseBeforeMidRead.kernelSteps}** | 未增加 | — | — | — |`);
  push(`| 中途插入第 1 次 geometry-read（scrollTop=${c.midGeometryRead.scrollTopAtRead}） | ${c.midGeometryRead.kernelDeltaCallsDuringRead}（G0 origin 本地 flush） | ${c.midGeometryRead.kernelStepsDuringRead} | **${c.midGeometryRead.guardSyncFlushBefore}→${c.midGeometryRead.guardSyncFlushAfter}**（增量 **+${c.midGeometryRead.guardSyncFlushDelta}**，立即 flush） | ${c.midGeometryRead.rectY} | ${c.midGeometryRead.expectedFormulaY}（相对盒 y0=${c.midGeometryRead.relativeRectY0} 平移后） | **${c.midGeometryRead.errorPx}**（<0.01） |`);
  push(`| 继续纯滚动后 15 次（scrollTop 60→120） | **${c.pureScrollPhaseAfterMidRead.kernelDeltaCalls}** | **${c.pureScrollPhaseAfterMidRead.kernelSteps}** | 未增加 | — | — | — |`);
  push(`| 最终 geometry-read（scrollTop=${c.finalScrollTop}） | 0 | 0 | ${c.midGeometryRead.guardSyncFlushAfter}→${c.finalGeometryRead.guardSyncFlushCountAfter}（仅本次 pending origin 触发 +1） | ${c.finalGeometryRead.rectY} | ${c.finalGeometryRead.expectedFormulaNoDoubleCount} | **${c.finalGeometryRead.errorPx}**（无重复叠加偏移） |`);
  push('');

  const d = g3.scenarios.D;
  push('### 5) 场景 D：状态补丁幂等与过渡打断');
  push('');
  push(`- M50 \`buildIdempotentStatePatches\` 生成 4 个状态（normal / selected / disabled / selected-disabled），可变字段 ${d.mutableFieldNames.map((m) => `\`${m}\``).join('、')}（含自定义 fieldDescriptors 映射的 \`rarityCode\` u32 与 \`selectedFlag\` u8 槽位），每个补丁覆盖 **${d.targetComparisons[0].entryCount}** 个字节写条目。`);
  push(`- 执行 **${d.randomStateSequenceSteps}** 步随机状态切换 + M52 TransitionManager 颜色插值，其中前 **${d.transitionInterruptionsExact}** 步在过渡中点（35ms / 100ms，未停稳）立即被下一次状态/过渡打断，其余 **${d.transitionSettledSteps}** 步插值到停稳；另在独立块上执行 **${d.pureRandomStateSwitches}** 步纯随机状态切换。`);
  push('- 最终对 4 个目标状态分别应用 statePatch，全部通过真实 `src/ir/slots.mjs` 的 `applySlotOps`（opcode `APPLY_STATE_PATCH`）写入，并与「从初始基准块直接应用该状态补丁」逐字节比较：');
  push('');
  push('| 最终目标状态 | 补丁条目数 | 与基准直应用 M14 逐字节相等 | 与基准直应用 baker 逐字节相等 | 跨任意前置状态顺序无关 |');
  push('| --- | --- | --- | --- | --- |');
  for (const t of d.targetComparisons) {
    push(`| ${t.stateKey} | ${t.entryCount} | ${t.equalsDirectFromBaseM14 ? 'true' : 'false'} | ${t.equalsDirectFromBaseBaker ? 'true' : 'false'} | ${t.orderIndependentViaOtherStates ? 'true' : 'false'} |`);
  }
  push('');
  push(`- **负向对照验证**：${d.negativeControlNote}。本脚本实测 \`negativeControlChainDiffDetectedResidual\` **=${d.negativeControlChainDiffDetectedResidual}**（确认测试确实能抓出残留）。`);
  push('');

  push('## 闸 4：像素与行为已合入证据汇总（只读，不手改）');
  push('');
  const pg = g4.pixelGates;
  if (pg.status === 'missing') {
    push(`- pixel-gates：**missing**（未找到 \`${pg.file}\`）。`);
  } else if (pg.status === 'unreadable') {
    push(`- pixel-gates：**unreadable**（\`${pg.file}\` 解析失败：${pg.parseError || 'unknown'}）。`);
  } else if (pg.status === 'empty') {
    push(`- pixel-gates：**empty**（\`${pg.file}\` 可解析但无可用对比行，不能计作已收集证据）。`);
  } else {
    push(`### 4.1 M47 pixel-gates（\`${pg.file}\`）`);
    push('');
    push(`- 环境：Chromium ${pg.browserVersion || 'N/A'}（${pg.host || 'N/A'}）；**范围边界**：${pg.fixtureScopeNote}`);
    push('');
    push('| DPR | 对比臂 | vsChrome paint | vsChrome blob | vsChrome maxBoxDelta | vsChrome 是否过门 | irVsOld delta>4 | irVsOld maxDelta | irVsOld diffPixels | draw calls |');
    push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of pg.rows) {
      push(`| ${r.dpr} | ${r.arm} | ${r.vsChrome ? (r.vsChrome.paint ?? '—') : '—'} | ${r.vsChrome ? (r.vsChrome.blob ?? '—') : '—'} | ${r.vsChrome && r.vsChrome.maxBoxDelta != null ? r.vsChrome.maxBoxDelta : '—'} | ${r.vsChrome ? (r.vsChrome.pass ?? '—') : '—'} | **${r.irVsOld ? (r.irVsOld.deltaGt4 ?? '—') : '—'}** | ${r.irVsOld ? (r.irVsOld.maxDelta ?? '—') : '—'} | ${r.irVsOld ? (r.irVsOld.diffPixels ?? '—') : '—'} | ${r.drawCalls != null ? r.drawCalls : '—'} |`);
    }
    push('');
    const irRows = pg.rows.filter((r) => r.irVsOld);
    const irFailingRows = irRows.filter((r) => r.irVsOld.pass === false || (isMeasuredIrEntry(r.irVsOld) && (r.irVsOld.deltaGt4 !== 0 || r.irVsOld.maxDelta > 2)));
    push('核对结论【代码实证】：');
    const chromeRows = pg.rows.filter((r) => r.vsChrome && r.arm !== 'oldPipeline');
    const chromeDesc = chromeRows.map((r) => `DPR${r.dpr} ${r.arm}: paint=${r.vsChrome.paint ?? '—'}, blob=${r.vsChrome.blob ?? '—'}, maxBoxDelta=${r.vsChrome.maxBoxDelta ?? '—'}`).join('；');
    const chromeAllZero = chromeRows.length > 0 && chromeRows.every((r) => r.vsChrome.paint === 0 && r.vsChrome.blob === 0 && r.vsChrome.maxBoxDelta === 0);
    push(`- **vsChrome paint/blob**：全部门通过 = **${pg.checks.vsChromePaintAndBlobPass}**（${chromeDesc || '无 vsChrome 行'}；ink/inkMass 因纯矢量夹具无文本节点为 notApplicable；paint/blob/maxBoxDelta 全 0 = ${chromeAllZero}）。`);
    push(`- **irVsOld（内部增强门 delta>4=0 / maxDelta≤2）**：全部通过 = **${pg.checks.irVsOldDeltaGt4AllZero && pg.checks.irVsOldMaxDeltaAllLe2}**。分组实测：`);
    for (const arm of ['irOriginal', 'irAlignedTemplate']) {
      const armRows = irRows.filter((r) => r.arm === arm);
      const desc = armRows.map((r) => isMeasuredIrEntry(r.irVsOld)
        ? `DPR${r.dpr}: delta>4=${r.irVsOld.deltaGt4}, maxDelta=${r.irVsOld.maxDelta}, pass=${r.irVsOld.pass}`
        : `DPR${r.dpr}: 未测（irVsOld 字段缺失）`).join('；');
      const armAllPass = armRows.length > 0 && armRows.every((r) => isMeasuredIrEntry(r.irVsOld) && r.irVsOld.deltaGt4 === 0 && r.irVsOld.maxDelta <= 2);
      push(`  - **${arm}**：${desc}（全过=${armAllPass}）。`);
    }
    if (irFailingRows.length > 0) {
      const failSummary = irFailingRows.map((r) => isMeasuredIrEntry(r.irVsOld)
        ? `DPR${r.dpr} 的 ${r.arm} 未过内部 irVsOld 门（delta>4=${r.irVsOld.deltaGt4}，maxDelta=${r.irVsOld.maxDelta}）`
        : `DPR${r.dpr} 的 ${r.arm} irVsOld 字段缺失（未测）`).join('；');
      const alignedRows = irRows.filter((r) => r.arm === 'irAlignedTemplate');
      const alignedPassDesc = alignedRows.length > 0
        ? alignedRows.map((r) => isMeasuredIrEntry(r.irVsOld)
          ? `DPR${r.dpr}: delta>4=${r.irVsOld.deltaGt4}, maxDelta=${r.irVsOld.maxDelta}, pass=${r.irVsOld.pass}`
          : `DPR${r.dpr}: 未测（irVsOld 字段缺失）`).join('；')
        : '无数据';
      const alignedAllPass = alignedRows.length > 0 && alignedRows.every((r) => isMeasuredIrEntry(r.irVsOld) && r.irVsOld.deltaGt4 === 0 && r.irVsOld.maxDelta <= 2);
      push(`- **未达标警示**：${failSummary}。对齐模板臂 \`irAlignedTemplate\` 实测为 ${alignedPassDesc}（全过=${alignedAllPass}）。本报告绝不把该残差写成全部通过。`);
    }
    push('- 口径区分：JSON 中的 `rawDiffGt4Pixels` 是未白化参考梯度的原始像素差，与官方白化参考梯度后的 `paint` 和内部 `delta>4` 口径不同，上表严格取官方 `paint`/`blob` 与 irVsOld `delta>4`。');
  }
  push('');

  const dv = g4.divergences;
  push('### 4.2 M33 8 组差异 Chrome 实测（divergences）');
  push('');
  if (dv.status === 'missing') {
    push(`- **missing**（未找到 \`${dv.file}\`）。`);
  } else if (dv.status === 'unreadable') {
    push(`- **unreadable**（\`${dv.file}\` 解析失败：${dv.parseError || 'unknown'}）。`);
  } else if (dv.status === 'empty') {
    push(`- **empty**（\`${dv.file}\` 可解析但无可用用例，不能计作已收集证据）。`);
  } else {
    push(`| 指标 | 实测值（来自 \`${dv.file}\`） |`);
    push('| --- | --- |');
    push(`| Chrome 原生通过 / 总检查项 | **${dv.chromePassCount} / ${dv.chromeTotalCount}**（chromeAllPass=${dv.chromeAllPass}） |`);
    push(`| typora 原版通过 / 总检查项 | ${dv.typoraPassCount} / ${dv.typoraTotalCount} |`);
    push(`| 用例总数 / confirmed / page 未复现 / overallConfirmed | ${dv.totalCases} / ${dv.confirmedCases} / ${dv.notReproducedCases} / ${dv.overallConfirmedCases} |`);
    push(`| 确认的分歧检查项 / 总检查项 | ${dv.totalConfirmedChecks} / ${dv.totalChecks} |`);
    push(`| 独立探针确认分歧 / 独立探针总数 | ${dv.independentChecksConfirmed} / ${dv.independentChecksTotal} |`);
    push(`| 浏览器版本 | ${dv.chromiumVersion || 'N/A'} |`);
  }
  push('');

  const gs = g4.goldenSelftest;
  push('### 4.3 M57 golden-compare 正负例自测');
  push('');
  if (gs.status === 'missing') {
    push(`- **missing**（未找到 \`${gs.file}\`）。`);
  } else if (gs.status === 'unreadable') {
    push(`- **unreadable**（\`${gs.file}\` 解析失败：${gs.parseError || 'unknown'}）。`);
  } else if (gs.status === 'empty') {
    push(`- **empty**（\`${gs.file}\` 可解析但无可用正例/CLI 检查，不能计作已收集证据）。`);
  } else {
    push(`- overallPass=**${gs.overallPass}**；正例通过 **${gs.positivePass}/${gs.positiveTotal}**；负例被正确拒绝 **${gs.negativeRejectedCount}/${gs.negativeTotal}**（negativeAllRejected=${gs.negativeAllRejected}）；CLI 检查共 ${gs.cliChecksTotal} 项（正例 exit=0 有 ${gs.cliPositiveExit0Count} 项，负例 exit≠0 拒绝有 ${gs.cliNegativeExitNonZeroCount} 项）。（来源 \`${gs.file}\`）`);
  }
  push('');
  push('### 4.4 其它已合入证据文件状态');
  push('');
  push(`- state-patches 报告：${g4.statePatches.status}（\`${g4.statePatches.file}\`）。`);
  push(`- font-bake 报告：${g4.fontBake.status}（\`${g4.fontBake.file}\`）。`);
  push(`- 总体边界声明：${g4.scopeLimitNote}。`);
  push('');

  push('## 闸 5：已知留门与未达标项清单（诚实红线）');
  push('');
  push('| 未达标 / 未测项 | 证据文件（相对 audit/） | 实测 / 当前值 | 影响 |');
  push('| --- | --- | --- | --- |');
  for (const item of g5.knownUnmet) {
    push(`| ${item.item} | \`${item.evidenceFile}\` | \`${JSON.stringify(item.actual)}\` | ${item.impact} |`);
  }
  push('');
  push('### 待正式浏览器窗执行清单（本次未执行，附精确 CLI）');
  push('');
  for (let i = 0; i < g5.pendingBrowserWindowChecklist.length; i += 1) {
    const item = g5.pendingBrowserWindowChecklist[i];
    push(`${i + 1}. **${item.title}**`);
    push(`   - 工作目录：${item.cwdLabel}；锁/槽要求：${item.lockSlotRequirement}`);
    push(`   - 未执行原因：${item.reasonPending}`);
    push('   - CLI：');
    push('     ```bash');
    push(`     ${item.cli}`);
    if (item.remoteAlternativeCli) push(`     # 远端替代命令：${item.remoteAlternativeCli}`);
    push('     ```');
  }
  push('');

  push('## 闸 6：Git 卫生');
  push('');
  push(`- 检查范围：git status --short -uall 下 audit/ 与 audit-lab/（gitStatusAvailable=${g6.gitStatusAvailable}）。`);
  push(`- 变更/未跟踪文件总数：${g6.totalChangedOrUntrackedEntries}，其中属于 M73 scope（tools/ms1、test/ms1、reports/ms1）的文件：**${g6.ms1ScopeFileCount}**，范围外意外文件：**${g6.unexpectedCount}**。`);
  if (g6.ms1ScopeEntries.length > 0) {
    push('- M73 范围文件清单：');
    for (const entry of g6.ms1ScopeEntries) push(`  - \`${entry.status}\` ${entry.file}`);
  }
  if (g6.unexpectedEntries.length > 0) {
    push('- 范围外文件（需 Chief 核查）：');
    for (const line of g6.unexpectedEntries) push(`  - \`${line}\``);
  }
  push('');

  push('---');
  push('');
  push('## 复跑与补跑说明');
  push('');
  push('- 重新生成六道闸报告（纯 Node，默认写 `reports/ms1/`）：`cd audit && node tools/ms1/run-ms1-audit.mjs`（可传 `--out <dir>`，JSON 正文内不写机器绝对路径）。');
  push('- 运行本 harness 集成测试：`cd audit && node --test test/ms1/*.test.mjs`。');
  push('- 全量纯 Node 测试：`cd audit && npm test`（M71 未合入时 `rust-kernel-integration` 中的 1 项按预期 skip）。');
  push('');

  return lines.join('\n');
}

export async function runMs1Audit(options = {}) {
  const auditDir = path.resolve(options.auditDir || DEFAULT_AUDIT_DIR);
  const outDir = path.resolve(options.outDir || path.join(auditDir, 'reports', 'ms1'));
  const repoRoot = path.dirname(auditDir);

  const gate1 = collectGate1(auditDir);
  const gate2 = collectGate2(auditDir, { skipGateTests: options.skipGateTests === true });
  const gate3 = await collectGate3(auditDir);
  const gate4 = collectGate4(auditDir);
  const gate5 = collectGate5(auditDir, gate2, gate3);
  const gate6 = collectGate6(repoRoot, auditDir, outDir);

  const results = {
    schemaVersion: 'audit-ms1-audit-1',
    mission: 'M73',
    milestone: 'MS1',
    executionMode: 'pure-node-no-browser',
    pathConvention: '所有路径均相对 audit/ 根目录（仓库相对标签），不含机器绝对路径',
    summary: {
      gate1Status: gate1.status,
      gate2Status: gate2.status,
      gate3Status: gate3.status,
      gate4Status: gate4.status,
      gate5Status: gate5.status,
      gate6Status: gate6.status,
      m34WindowValid: gate5.m34WindowValidActual,
      m71MergedInCheckout: gate2.layoutKernel.wasmPresent && gate2.layoutKernel.jsSessionPresent,
      ms1DataFlowScenariosPass: gate3.status === 'pass',
    },
    gates: { gate1, gate2, gate3, gate4, gate5, gate6 },
  };

  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'ms1-audit-results.json');
  const mdPath = path.join(outDir, 'MS1-AUDIT-REPORT.md');
  const jsonText = `${JSON.stringify(results, null, 2)}\n`;
  const mdText = `${toLf(renderMarkdownReport(results)).replace(/\n+$/, '')}\n`;
  fs.writeFileSync(jsonPath, jsonText, 'utf8');
  fs.writeFileSync(mdPath, mdText, 'utf8');

  return { jsonPath, mdPath, results };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseMs1AuditCliArgs(argv);
  if (args.help) {
    process.stdout.write('Usage: node tools/ms1/run-ms1-audit.mjs [--out <dir>] [--audit-dir <dir>] [--skip-gate-tests]\n');
    return;
  }
  const { results } = await runMs1Audit({
    outDir: args.outDir,
    auditDir: args.auditDir,
    skipGateTests: args.skipGateTests,
  });
  process.stdout.write(
    `MS1 audit written: ${results.summary.gate1Status} / ${results.summary.gate2Status} / ${results.summary.gate3Status} / ${results.summary.gate4Status} / M34 windowValid=${results.summary.m34WindowValid} / git unexpected=${results.gates.gate6.unexpectedCount}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
