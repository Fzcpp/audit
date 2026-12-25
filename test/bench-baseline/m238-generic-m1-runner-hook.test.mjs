import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { PROBE_METHOD_SEGMENTED_V2 } from '../../tools/bench-baseline/probe-sampling.mjs';
import {
  PROTOCOL_POLICY,
  OUTER_CPU_PROBE_ISOLATION,
  parseWrapperArgs,
  runWrapper,
} from '../../tools/bench-baseline/wrapper.mjs';
import { evaluateWindowValid } from '../../tools/bench-baseline/lock-lib.mjs';
import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  M1_SAMPLE_COUNT_ALIASES,
  M1_SAMPLE_COUNT_BLOCKS,
  M1_SAMPLE_COUNT_SCENARIO_MAP,
  extractCustomRunnerWindowFields,
  resolveM1SampleCounts,
  validateOuterMetaAgainstM1Schema,
} from '../../tools/bench-baseline/m1-runner-hook.mjs';
import { validateM1ReportSchema } from '../../tools/m1/formal-gate-schema.mjs';
import { makeGoodReport } from '../m1-gate/helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER_PATH = path.resolve(TEST_DIR, '..', '..', 'tools', 'bench-baseline', 'wrapper.mjs');

const CLEAN_RATIOS = Object.freeze({
  timer9MedUs: 1.01,
  elixir3MedUs: 0.99,
  idle16TotalUs: 1.02,
  deckUs: 1.0,
  battleUs: 1.01,
  aggregate18Us: 1.012,
});

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
  return filePath;
}

function makePassingProbe(label, primaryUs = 15000) {
  return {
    mode: 'kernel_step-38frame-41fca03-segmented-median-v2',
    method: PROBE_METHOD_SEGMENTED_V2,
    label,
    pass: true,
    maxDeviationPct: 3.1,
    ratios: { ...CLEAN_RATIOS },
    ratioValues: Object.values(CLEAN_RATIOS),
    primaryUs,
  };
}

function makeFakeDeps({
  teamRoot,
  chromeCount = 0,
  drainResult = null,
  probeOverrides = {},
} = {}) {
  let cpuCalls = 0;
  const deps = {
    getMainCheckoutRoot: () => teamRoot,
    resolveTyporaRoot: () => path.join(teamRoot, 'typora'),
    resolveGamesRoot: () => path.join(teamRoot, 'games'),
    loadBaselineManifest: () => ({ commit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e' }),
    checkTyporaBaselineIntegrity: () => ({
      ok: true,
      head: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e',
      expectedCommit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e',
      commitMatch: true,
      gitStatusClean: true,
      wasmSha256Match: true,
    }),
    runKernelProbeForWindow: ({ label }) => makePassingProbe(label),
    runOuterCpuProbe: ({ label }) => {
      cpuCalls += 1;
      return {
        ok: true,
        probe: {
          mode: 'node-cpu-workload-fixed-segmented-median-v2',
          method: PROBE_METHOD_SEGMENTED_V2,
          label,
          primaryMs: cpuCalls === 1 ? 1.9 : 1.92,
          primaryUs: cpuCalls === 1 ? 1900 : 1920,
          maxDeviationPct: 2,
          hostLoadPctDuringProbe: 4,
          pass: true,
        },
        error: null,
        exitCode: 0,
        signal: null,
        timedOut: false,
        childPid: 20000 + cpuCalls,
        isolation: OUTER_CPU_PROBE_ISOLATION,
      };
    },
    getChromeProcessCount: () => chromeCount,
    drainForExclusiveLock: async () => drainResult || {
      drained: true,
      drainTimedOut: false,
      waitForQuietSec: 0,
      startMs: Date.now(),
      endMs: Date.now(),
      lastSample: { ts: new Date().toISOString(), elapsedSec: 0, lockExists: false, activeSlots: 0, chromeProcs: 0, ok: true },
      samples: [],
    },
    runPostChromeDrain: async () => ({ postChromeCount: 0, postChromeDrainWaitMs: 0 }),
    ...probeOverrides,
  };
  return deps;
}

function makeCustomCli({
  workDir,
  runnerScript,
  runnerArgs = [],
  sampleCountsJson = '',
  runTag = 'm238-fake',
}) {
  const argv = [
    'node', 'wrapper.mjs',
    '--run-tag', runTag,
    '--work-dir', workDir,
    '--chrome', '',
    '--runner-script', runnerScript,
  ];
  for (const a of runnerArgs) argv.push('--runner-args', a);
  if (sampleCountsJson) argv.push('--sample-counts-json', sampleCountsJson);
  return parseWrapperArgs(argv);
}

const FAKE_CHILD_SOURCE = `import fs from 'node:fs';
const args = process.argv.slice(2);
const readFlag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const payloadPath = readFlag('--payload');
const evidencePath = readFlag('--evidence');
const payload = payloadPath && fs.existsSync(payloadPath) ? JSON.parse(fs.readFileSync(payloadPath, 'utf8')) : {};
const lockPath = process.env.M1_WRAPPER_CHROME_LOCK_PATH;
const evidence = {
  argv: args,
  cwd: process.cwd(),
  env: {
    jsonOut: process.env.M1_WRAPPER_RUNNER_JSON_OUT || null,
    workDir: process.env.M1_WRAPPER_WORK_DIR || null,
    runTag: process.env.M1_WRAPPER_RUN_TAG || null,
    token: process.env.M1_WRAPPER_TOKEN || null,
    lockPid: process.env.M1_WRAPPER_LOCK_PID || null,
    lockPath: lockPath || null,
    typoraRoot: process.env.M1_WRAPPER_TYPORA_ROOT || null,
    gamesRoot: process.env.M1_WRAPPER_GAMES_ROOT || null,
    runnerScript: process.env.M1_WRAPPER_RUNNER_SCRIPT || null,
    chromePath: Object.prototype.hasOwnProperty.call(process.env, 'M1_WRAPPER_CHROME_PATH') ? process.env.M1_WRAPPER_CHROME_PATH : null,
    sampleCountsJson: Object.prototype.hasOwnProperty.call(process.env, 'M1_WRAPPER_SAMPLE_COUNTS_JSON') ? process.env.M1_WRAPPER_SAMPLE_COUNTS_JSON : null,
  },
  lockExistsDuringRun: !!(lockPath && fs.existsSync(lockPath)),
  lockContent: lockPath && fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : null,
};
if (evidencePath) fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
const jsonOut = process.env.M1_WRAPPER_RUNNER_JSON_OUT;
if (payload.lockTamperRenameTo && lockPath && fs.existsSync(lockPath)) fs.renameSync(lockPath, payload.lockTamperRenameTo);
if (payload.exitCode && payload.exitCode !== 0) {
  process.stderr.write('fake-child-boom\\n');
  if (payload.writeResultBeforeExit && jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(payload.result || {}));
  process.exit(payload.exitCode);
}
if (jsonOut && !payload.skipResultFile) fs.writeFileSync(jsonOut, JSON.stringify(payload.result || {}));
console.log('fake-child-stdout-ok');
`;

function makeGoodCustomResult({ sampleCounts } = {}) {
  const bare = {
    pageErrorsTotal: 0,
    lockMissingDuringRunCount: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    functionalPass: true,
    baselineIntegrityAfter: { ok: true, source: 'fake-child' },
  };
  if (sampleCounts !== undefined) bare.sampleCounts = sampleCounts;
  return {
    bare,
    loadMetrics: { allLoadsOk: true, maxLoadPctObserved: 8.5 },
    foreignSummary: {
      foreignChromeMax: 0,
      foreignCheckCount: 3,
      foreignProcessListFailureCount: 0,
      foreignAccountingConsistent: true,
    },
    foreignChromeMax: 0,
    environment: {
      chrome: { version: '159.0.8154.113', headless: true },
      gpu: { unmaskedRenderer: 'fake-gpu' },
      viewport: { width: 390, height: 844 },
      dprs: [1, 2],
    },
    gameCommit: 'fake-game-commit',
    loadSamples: [],
    traceDiagnostic: null,
  };
}

function runSchemaAgainstOuterMeta(outerMeta) {
  const report = makeGoodReport();
  report.outerMeta = outerMeta;
  report.windowValid = outerMeta.windowValid === true;
  report.exclusiveWindow = true;
  return validateM1ReportSchema(report);
}

test('M238 wrapper 参数解析：默认基线参数不变，M1 hook 参数可配置且仅与 --runner-script 搭配', () => {
  const def = parseWrapperArgs(['node', 'wrapper.mjs']);
  assert.equal(def.runnerScript, '');
  assert.deepEqual(def.runnerArgs, []);
  assert.equal(def.sampleCountsJson, '');
  assert.equal(def.coldPairs, 8);
  assert.equal(def.steadyPairs, 8);
  assert.equal(def.steadyCycles, 2);
  assert.equal(def.tracePairs, 2);
  assert.equal(def.seed, 1592594996);
  assert.equal(def.skipTraceDiagnostic, false);
  assert.equal(def.skipBuild, false);
  assert.equal(def.probeMethod, PROBE_METHOD_SEGMENTED_V2);
  assert.deepEqual(def.runnerArgs, []);

  const custom = parseWrapperArgs([
    'node', 'wrapper.mjs',
    '--runner-script', 'path/to/m1-runner.mjs',
    '--runner-args', '--alpha',
    '--runner-args', '--beta=2',
    '--runner-args-json', '["--gamma","值 with space"]',
    '--sample-counts-json', 'counts.json',
  ]);
  assert.equal(custom.runnerScript, 'path/to/m1-runner.mjs');
  assert.deepEqual(custom.runnerArgs, ['--alpha', '--beta=2', '--gamma', '值 with space']);
  assert.equal(custom.sampleCountsJson, 'counts.json');

  assert.throws(() => parseWrapperArgs(['node', 'wrapper.mjs', '--runner-args', 'x']), /只能与 --runner-script/);
  assert.throws(() => parseWrapperArgs(['node', 'wrapper.mjs', '--sample-counts-json', 'c.json']), /只能与 --runner-script/);
  assert.throws(() => parseWrapperArgs(['node', 'wrapper.mjs', '--runner-script']), /需要一个值/);
  assert.throws(() => parseWrapperArgs(['node', 'wrapper.mjs', '--runner-script', 'x', '--runner-args']), /需要一个值/);
  assert.throws(() => parseWrapperArgs(['node', 'wrapper.mjs', '--runner-script', 'x', '--runner-args-json', '[1]']), /JSON 字符串数组/);
  assert.throws(() => parseWrapperArgs(['node', 'wrapper.mjs', '--runner-script', 'x', '--runner-args-json', 'not-json']), /JSON 字符串数组/);

  // 冻结阈值与四块最小样本数原样不变
  assert.equal(PROTOCOL_POLICY.probeRatioMin, 0.75);
  assert.equal(PROTOCOL_POLICY.probeRatioMax, 1.25);
  assert.equal(PROTOCOL_POLICY.preLockProbeMaxDeviationPct, 25);
  assert.equal(PROTOCOL_POLICY.driftRatioMin, 0.75);
  assert.equal(PROTOCOL_POLICY.driftRatioMax, 1.25);
  assert.equal(PROTOCOL_POLICY.maxLoadPct, 60);
  assert.deepEqual(PROTOCOL_POLICY.minSampleCounts, {
    'cold-deck': 8,
    'cold-battle': 8,
    'steady-deck': 16,
    'steady-battle': 16,
  });
});

test('M238 sampleCounts 映射：canonical 直通、M1 场景别名映射、侧车优先、缺失/非法按 0 诚实失败', () => {
  assert.deepEqual([...M1_SAMPLE_COUNT_BLOCKS], ['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
  assert.deepEqual(M1_SAMPLE_COUNT_SCENARIO_MAP, {
    'm1-cold-mount': 'cold-deck',
    'm1-hud-l1-burst': 'cold-battle',
    'm1-scroll-prebaked-backdrop': 'steady-deck',
    'm1-scroll-live-backdrop': 'steady-battle',
  });
  assert.deepEqual(M1_SAMPLE_COUNT_ALIASES['cold-deck'], ['m1-cold-mount']);

  const canonical = { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 };
  const r1 = resolveM1SampleCounts({ runnerSampleCounts: canonical });
  assert.deepEqual(r1.sampleCounts, canonical);
  assert.deepEqual(r1.missingBlocks, []);
  assert.deepEqual(r1.invalidEntries, []);
  assert.deepEqual(r1.problems, []);
  assert.equal(r1.provenance['cold-deck'].source, 'runner-result');
  assert.equal(r1.provenance['cold-deck'].key, 'cold-deck');

  const scenarioCounts = {
    'm1-cold-mount': 12,
    'm1-hud-l1-burst': 10,
    'm1-scroll-prebaked-backdrop': 20,
    'm1-scroll-live-backdrop': 24,
  };
  const r2 = resolveM1SampleCounts({ runnerSampleCounts: scenarioCounts });
  assert.deepEqual(r2.sampleCounts, { 'cold-deck': 12, 'cold-battle': 10, 'steady-deck': 20, 'steady-battle': 24 });
  assert.equal(r2.provenance['cold-deck'].key, 'm1-cold-mount');
  assert.equal(r2.provenance['steady-battle'].key, 'm1-scroll-live-backdrop');
  assert.deepEqual(r2.problems, []);

  // 侧车覆盖 runner；canonical 键优先于同源别名；未覆盖的块回落到 runner
  const r3 = resolveM1SampleCounts({
    runnerSampleCounts: { ...canonical, 'cold-deck': 99 },
    sidecarSampleCounts: { 'm1-cold-mount': 8, 'cold-deck': 0, 'steady-deck': 16 },
  });
  assert.equal(r3.sampleCounts['cold-deck'], 0, '同源内 canonical 键优先于 M1 别名');
  assert.equal(r3.provenance['cold-deck'].source, 'sample-counts-json');
  assert.equal(r3.sampleCounts['cold-battle'], 16, '侧车未覆盖的块回落 runner canonical');
  assert.equal(r3.provenance['cold-battle'].source, 'runner-result');
  assert.equal(r3.sampleCounts['steady-deck'], 16);
  assert.equal(r3.sampleCounts['steady-battle'], 32);

  const r4 = resolveM1SampleCounts({
    runnerSampleCounts: {
      'm1-cold-mount': 8,
      'm1-hud-l1-burst': 4.5,
      'm1-scroll-prebaked-backdrop': -1,
      'm1-scroll-live-backdrop': '32',
    },
  });
  assert.deepEqual(r4.sampleCounts, { 'cold-deck': 8, 'cold-battle': 0, 'steady-deck': 0, 'steady-battle': 0 });
  assert.equal(r4.invalidEntries.length, 3);
  assert.ok(r4.problems.some((p) => p.includes('cold-battle')));
  assert.equal(evaluateWindowValid({ sampleCounts: r4.sampleCounts }, PROTOCOL_POLICY).failedChecks.includes('sampleCountsMeetMinimum'), true);

  const r5 = resolveM1SampleCounts({ runnerSampleCounts: { 'cold-deck': 16 } });
  assert.deepEqual(r5.missingBlocks, ['cold-battle', 'steady-deck', 'steady-battle']);
  assert.deepEqual(r5.sampleCounts, { 'cold-deck': 16, 'cold-battle': 0, 'steady-deck': 0, 'steady-battle': 0 });
  assert.equal(r5.problems.length, 3);
  assert.equal(Object.keys(r5.sampleCounts).length, 4, '始终产出四个 canonical 键以保持 schema 形状');

  const r6 = resolveM1SampleCounts({ runnerSampleCounts: ['bad'], sidecarSampleCounts: 'bad' });
  assert.equal(r6.problems.filter((p) => p.includes('必须为对象')).length, 2);
  assert.deepEqual(r6.missingBlocks, [...M1_SAMPLE_COUNT_BLOCKS]);
  assert.equal(evaluateWindowValid({ sampleCounts: r6.sampleCounts }, PROTOCOL_POLICY).windowValid, false);
});

test('M238 自定义 runner 结果抽取：嵌套/平铺兼容，缺字段失败关闭不造数', () => {
  const nested = extractCustomRunnerWindowFields(makeGoodCustomResult({ sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }));
  assert.deepEqual(nested.problems, []);
  assert.equal(nested.pageErrorsTotal, 0);
  assert.equal(nested.lockMissingDuringRunCount, 0);
  assert.equal(nested.contextsOpenAtEnd, 0);
  assert.equal(nested.contextTrackingValid, true);
  assert.equal(nested.functionalPass, true);
  assert.equal(nested.allLoadsOk, true);
  assert.equal(nested.maxLoadPctObserved, 8.5);
  assert.equal(nested.foreignChromeMax, 0);
  assert.equal(nested.foreignAccountingConsistent, true);
  assert.equal(nested.foreignCheckCount, 3);
  assert.equal(nested.foreignProcessListFailureCount, 0);
  assert.equal(nested.gameCommit, 'fake-game-commit');

  const flat = extractCustomRunnerWindowFields({
    pageErrorsTotal: 0,
    lockMissingDuringRunCount: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: { 'm1-cold-mount': 16, 'm1-hud-l1-burst': 16, 'm1-scroll-prebaked-backdrop': 32, 'm1-scroll-live-backdrop': 32 },
    loadMetrics: { allLoadsOk: true, maxLoadPctObserved: 9.5 },
    foreignSummary: { foreignAccountingConsistent: true },
    foreignChromeMax: 0,
  });
  assert.deepEqual(flat.problems, []);
  assert.deepEqual(flat.sampleCounts, { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 });
  assert.equal(flat.sampleCountsProvenance['cold-deck'].key, 'm1-cold-mount');
  assert.equal(flat.sampleCountsProvenance['cold-deck'].source, 'runner-result');
  assert.equal(flat.maxLoadPctObserved, 9.5);

  const missing = extractCustomRunnerWindowFields({});
  assert.equal(missing.pageErrorsTotal, -1);
  assert.equal(missing.lockMissingDuringRunCount, -1);
  assert.equal(missing.contextsOpenAtEnd, -1);
  assert.equal(missing.openContextsAfterClose, -1);
  assert.equal(missing.contextLeakMax, -1);
  assert.equal(missing.contextTrackingValid, false);
  assert.equal(missing.functionalPass, false);
  assert.equal(missing.allLoadsOk, false);
  assert.equal(missing.maxLoadPctObserved, null);
  assert.equal(missing.foreignChromeMax, -1);
  assert.equal(missing.foreignAccountingConsistent, false);
  assert.deepEqual(missing.sampleCounts, { 'cold-deck': 0, 'cold-battle': 0, 'steady-deck': 0, 'steady-battle': 0 });
  assert.ok(missing.problems.length >= 10);
  assert.notEqual(extractCustomRunnerWindowFields(null).problems.length, 0);

  const badLoad = extractCustomRunnerWindowFields({ ...makeGoodCustomResult({ sampleCounts: { 'cold-deck': 1, 'cold-battle': 1, 'steady-deck': 1, 'steady-battle': 1 } }), loadMetrics: { allLoadsOk: 'true', maxLoadPctObserved: -3 } });
  assert.equal(badLoad.allLoadsOk, false);
  assert.equal(badLoad.maxLoadPctObserved, null);
  assert.equal(badLoad.problems.some((p) => p.includes('allLoadsOk')), true);
  assert.equal(badLoad.problems.some((p) => p.includes('maxLoadPctObserved')), true);

  const sidecarWins = extractCustomRunnerWindowFields(
    makeGoodCustomResult({ sampleCounts: { 'cold-deck': 1, 'cold-battle': 1, 'steady-deck': 1, 'steady-battle': 1 } }),
    { sampleCountsSidecar: { 'm1-cold-mount': 16, 'm1-hud-l1-burst': 16, 'm1-scroll-prebaked-backdrop': 32, 'm1-scroll-live-backdrop': 32 } },
  );
  assert.deepEqual(sidecarWins.sampleCounts, { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 });
  assert.equal(sidecarWins.sampleCountsProvenance['cold-deck'].source, 'sample-counts-json');
  assert.deepEqual(sidecarWins.problems, []);
});

test('M238 端到端 fake-child：M1 runner 仅替换内层命令，外层排空/持锁/探针/释放不变，outerMeta 通过 M219 schema', async (t) => {
  const root = makeTempDir(t, 'audit-m238-fake-ok-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const workDir = path.join(root, 'work');
  const childScript = path.join(root, 'fake-m1-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const payloadPath = writeJson(path.join(root, 'child-payload.json'), { result: makeGoodCustomResult() });
  const evidencePath = path.join(root, 'child-evidence.json');
  const sidecarPath = writeJson(path.join(root, 'sample-counts.json'), {
    'm1-cold-mount': 16,
    'm1-hud-l1-burst': 16,
    'm1-scroll-prebaked-backdrop': 32,
    'm1-scroll-live-backdrop': 32,
  });

  const cli = makeCustomCli({
    workDir,
    runnerScript: childScript,
    runnerArgs: ['--payload', payloadPath, '--evidence', evidencePath, '--extra-flag=1'],
    sampleCountsJson: sidecarPath,
    runTag: 'm238-fake-ok',
  });
  const r = await runWrapper(cli, makeFakeDeps({ teamRoot: root }));

  assert.equal(r.exitCode, 0);
  const meta = r.outerMeta;
  assert.equal(meta.windowValid, true, `failedChecks=${JSON.stringify(meta.windowValidFailedChecks)} fatalError=${meta.fatalError}`);
  assert.deepEqual(meta.windowValidFailedChecks, []);
  assert.equal(meta.mission, 'M1');
  assert.equal(meta.runnerKind, 'custom-m1');
  assert.equal(meta.runnerScript, childScript);
  assert.deepEqual(meta.runnerArgs, ['--payload', payloadPath, '--evidence', evidencePath, '--extra-flag=1']);
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.drainTimedOut, false);
  assert.equal(meta.slotsBeforeLock, 0);
  assert.equal(meta.preSlotsBeforeLock, 0);
  assert.equal(meta.postSlotsBeforeRelease, 0);
  assert.equal(meta.preChromeCount, 0);
  assert.equal(meta.postChromeCount, 0);
  assert.equal(meta.foreignChromeMax, 0);
  assert.equal(meta.foreignAccountingConsistent, true);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.equal(meta.lockHeldThroughout, true);
  assert.equal(meta.lockHeldThroughoutOuterRun, true);
  assert.equal(meta.lockMissingDuringRunCount, 0);
  assert.equal(meta.outerLockMissingCount, 0);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.maxLoadPctObserved, 8.5);
  assert.equal(meta.functionalPass, true);
  assert.deepEqual(meta.sampleCounts, { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 });
  assert.equal(meta.inLockPostDriftRatio, 1);
  assert.equal(meta.outerPostDriftRatio, 1.0105);
  assert.equal(meta.postDriftRatio, 1.0105);
  assert.equal(meta.buildInfo, null);
  assert.equal(fs.existsSync(path.join(workDir, 'build')), false, '自定义 M1 模式不得构建 clash-royale 基线包');
  assert.equal(meta.m1Hook.runnerKind, 'custom-m1');
  assert.deepEqual(meta.m1Hook.problems, []);
  assert.deepEqual(meta.m1Hook.sampleCountsMissingBlocks, []);
  assert.deepEqual(meta.m1Hook.sampleCountsProvenance['cold-deck'], { source: 'sample-counts-json', key: 'm1-cold-mount' });
  assert.deepEqual(meta.m1Hook.sampleCountsProvenance['steady-battle'], { source: 'sample-counts-json', key: 'm1-scroll-live-backdrop' });

  // outerMeta 通过 M219 validateM1ReportSchema 的全部 outerMeta 约束（整份 good report 替换 outerMeta 后 ok）
  assert.equal(meta.m1SchemaValidation.ok, true, JSON.stringify(meta.m1SchemaValidation.errors));
  assert.equal(meta.m1SchemaValidation.nonOuterMetaErrorCount > 0, true, '骨架报告其余顶层字段不应被误算进 outerMeta 校验');
  const schema = runSchemaAgainstOuterMeta(meta);
  assert.equal(schema.ok, true, JSON.stringify(schema.errors));
  const clean = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(clean.windowValid, true, JSON.stringify(clean.failedChecks));
  assert.deepEqual(clean.failedChecks, []);
  assert.deepEqual(evaluateWindowValid(meta, PROTOCOL_POLICY).failedChecks, []);

  // 锁在临时 teamDir 内真实创建并 rename 释放；chrome.lock 不再存在
  assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  const released = fs.readdirSync(teamDir).filter((n) => n.startsWith('chrome.lock.released-'));
  assert.equal(released.length, 1);
  assert.equal(meta.lockReleaseInfo.lockReleased, true);

  // fake child 确实收到 wrapper 注入的参数/环境变量/锁
  const ev = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.deepEqual(ev.argv, ['--payload', payloadPath, '--evidence', evidencePath, '--extra-flag=1']);
  assert.equal(ev.env.jsonOut, path.join(workDir, 'runner-result.json'));
  assert.equal(ev.env.workDir, workDir);
  assert.equal(ev.env.runTag, 'm238-fake-ok');
  assert.match(ev.env.token, /^[0-9a-f]{32}$/);
  assert.equal(crypto.createHash('sha256').update(ev.env.token).digest('hex').slice(0, 12), meta.tokenSha256Prefix);
  assert.equal(ev.env.lockPid, String(meta.wrapperPid));
  assert.equal(ev.env.lockPath, path.join(teamDir, 'chrome.lock'));
  assert.equal(ev.env.typoraRoot, path.join(root, 'typora'));
  assert.equal(ev.env.gamesRoot, path.join(root, 'games'));
  assert.equal(ev.env.runnerScript, childScript);
  assert.equal(ev.env.chromePath, null);
  assert.equal(ev.env.sampleCountsJson, sidecarPath);
  assert.equal(ev.lockExistsDuringRun, true);
  const lockPayload = JSON.parse(ev.lockContent);
  assert.equal(lockPayload.task, 'M1');
  assert.equal(lockPayload.owner, 'audit-m1-custom-runner');
  assert.equal(lockPayload.pid, meta.wrapperPid);
  assert.equal(lockPayload.token, ev.env.token);
  assert.match(fs.readFileSync(path.join(workDir, 'runner-console.log'), 'utf8'), /fake-child-stdout-ok/);

  // fullReport 保留 M1 runner 信息且默认字段不被篡改
  const resultJson = JSON.parse(fs.readFileSync(path.join(workDir, 'm1-clean-window-result.json'), 'utf8'));
  assert.equal(resultJson.runnerKind, 'custom-m1');
  assert.equal(resultJson.mission, 'M1');
  assert.equal(resultJson.windowValid, true);
  assert.equal(resultJson.buildVerification, null);
  assert.equal(resultJson.m1Runner.script, childScript);
  assert.deepEqual(resultJson.m1Runner.args, ['--payload', payloadPath, '--evidence', evidencePath, '--extra-flag=1']);
  assert.equal(resultJson.m1Runner.result.bare.functionalPass, true);
  assert.equal(resultJson.outerMeta.tokenSha256Prefix, meta.tokenSha256Prefix);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workDir, 'outerMeta.json'), 'utf8')).sampleCounts, meta.sampleCounts);
});

test('M238 fake-child 非零退出且不产出结果 JSON：scriptExitCode 如实落盘、窗口失败关闭、锁仍释放', async (t) => {
  const root = makeTempDir(t, 'audit-m238-fake-exit-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const workDir = path.join(root, 'work');
  const childScript = path.join(root, 'fake-exit-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const payloadPath = writeJson(path.join(root, 'child-payload.json'), { exitCode: 7, skipResultFile: true });

  const cli = makeCustomCli({ workDir, runnerScript: childScript, runnerArgs: ['--payload', payloadPath], runTag: 'm238-fake-exit' });
  const r = await runWrapper(cli, makeFakeDeps({ teamRoot: root }));
  const meta = r.outerMeta;

  assert.equal(r.exitCode, 1);
  assert.equal(meta.scriptExitCode, 7);
  assert.equal(meta.windowValid, false);
  assert.equal(meta.windowValidFailedChecks.includes('scriptExitCodeZero'), true);
  assert.equal(meta.windowValidFailedChecks.includes('functionalPass'), true);
  assert.equal(meta.windowValidFailedChecks.includes('contextsClosedCleanly'), true);
  assert.equal(meta.windowValidFailedChecks.includes('sampleCountsMeetMinimum'), true);
  assert.equal(meta.windowValidFailedChecks.includes('allLoadsOk'), true);
  assert.equal(meta.windowValidFailedChecks.includes('foreignAccountingConsistent'), true);
  assert.match(meta.fatalError, /runner 未产出/);
  assert.equal(meta.contextsOpenAtEnd, -1);
  assert.equal(meta.maxLoadPctObserved, null);
  assert.equal(meta.foreignAccountingConsistent, false);
  assert.deepEqual(meta.sampleCounts, {});
  assert.equal(meta.m1Hook.resultPresent, false);
  assert.equal(meta.m1SchemaValidation.ok, false);
  const errPaths = meta.m1SchemaValidation.errors.map((e) => e.path);
  assert.ok(errPaths.includes('outerMeta.foreignAccountingConsistent'));
  assert.ok(errPaths.includes('outerMeta.maxLoadPctObserved'));
  assert.ok(errPaths.includes('outerMeta.sampleCounts.cold-deck'));
  assert.equal(runSchemaAgainstOuterMeta(meta).ok, false);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(fs.readdirSync(teamDir).filter((n) => n.startsWith('chrome.lock.released-')).length, 1);
});

test('M238 sampleCounts 缺失/不足诚实失败：schema 形状仍合法但 sampleCountsMeetMinimum 失败', async (t) => {
  const root = makeTempDir(t, 'audit-m238-counts-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const childScript = path.join(root, 'fake-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const payloadPath = writeJson(path.join(root, 'child-payload.json'), { result: makeGoodCustomResult() });

  // 1) 缺全部 sampleCounts 且无侧车：四块按 0 计入，schema 形状合法但窗口失败
  const workDirA = path.join(root, 'work-a');
  const cliA = makeCustomCli({ workDir: workDirA, runnerScript: childScript, runnerArgs: ['--payload', payloadPath], runTag: 'm238-missing-counts' });
  const rA = await runWrapper(cliA, makeFakeDeps({ teamRoot: root }));
  const metaA = rA.outerMeta;
  assert.equal(rA.exitCode, 1);
  assert.equal(metaA.windowValid, false);
  assert.deepEqual(metaA.windowValidFailedChecks, ['sampleCountsMeetMinimum']);
  assert.deepEqual(metaA.sampleCounts, { 'cold-deck': 0, 'cold-battle': 0, 'steady-deck': 0, 'steady-battle': 0 });
  assert.deepEqual(metaA.m1Hook.sampleCountsMissingBlocks, ['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
  assert.equal(metaA.m1Hook.problems.length, 4);
  assert.equal(metaA.m1SchemaValidation.ok, true, '四块键以 0 存在时 M219 形状仍合法（最小样本门由窗口判定负责）');
  assert.equal(validateOuterMetaAgainstM1Schema(metaA).ok, true);
  assert.equal(runSchemaAgainstOuterMeta(metaA).errors.some((e) => String(e.path).startsWith('outerMeta')), false);
  assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);

  // 2) 侧车给出但不足最小值（cold-deck 4 < 8, steady-battle 15 < 16）：失败关闭
  const sidecarB = writeJson(path.join(root, 'counts-insufficient.json'), {
    'cold-deck': 4,
    'cold-battle': 8,
    'steady-deck': 16,
    'steady-battle': 15,
  });
  const workDirB = path.join(root, 'work-b');
  const cliB = makeCustomCli({ workDir: workDirB, runnerScript: childScript, runnerArgs: ['--payload', payloadPath], sampleCountsJson: sidecarB, runTag: 'm238-short-counts' });
  const rB = await runWrapper(cliB, makeFakeDeps({ teamRoot: root }));
  const metaB = rB.outerMeta;
  assert.equal(metaB.windowValid, false);
  assert.deepEqual(metaB.windowValidFailedChecks, ['sampleCountsMeetMinimum']);
  assert.deepEqual(metaB.sampleCounts, { 'cold-deck': 4, 'cold-battle': 8, 'steady-deck': 16, 'steady-battle': 15 });
  assert.equal(metaB.m1SchemaValidation.ok, true);
  assert.equal(metaB.m1Hook.sampleCountsProvenance['cold-deck'].source, 'sample-counts-json');

  // 3) runner 直接上报 M1 场景键也能映射为 canonical 四块并通过窗口
  const payloadC = writeJson(path.join(root, 'child-payload-scenario.json'), {
    result: makeGoodCustomResult({
      sampleCounts: {
        'm1-cold-mount': 16,
        'm1-hud-l1-burst': 16,
        'm1-scroll-prebaked-backdrop': 32,
        'm1-scroll-live-backdrop': 32,
      },
    }),
  });
  const workDirC = path.join(root, 'work-c');
  const cliC = makeCustomCli({ workDir: workDirC, runnerScript: childScript, runnerArgs: ['--payload', payloadC], runTag: 'm238-scenario-map' });
  const rC = await runWrapper(cliC, makeFakeDeps({ teamRoot: root }));
  assert.equal(rC.exitCode, 0);
  assert.equal(rC.outerMeta.windowValid, true, JSON.stringify(rC.outerMeta.windowValidFailedChecks));
  assert.deepEqual(rC.outerMeta.sampleCounts, { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 });
  assert.equal(rC.outerMeta.m1Hook.sampleCountsProvenance['cold-deck'].source, 'runner-result');
  assert.equal(rC.outerMeta.m1Hook.sampleCountsProvenance['cold-deck'].key, 'm1-cold-mount');
  assert.equal(runSchemaAgainstOuterMeta(rC.outerMeta).ok, true);
});

test('M238 锁被 fake-child 破坏时失败关闭：outerLockMissingCount/lockHeldThroughout/lockReleased 均如实反映', async (t) => {
  const root = makeTempDir(t, 'audit-m238-lock-tamper-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const workDir = path.join(root, 'work');
  const childScript = path.join(root, 'fake-tamper-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const stolenPath = path.join(teamDir, 'chrome.lock.stolen-by-fake-child');
  const payloadPath = writeJson(path.join(root, 'child-payload.json'), {
    lockTamperRenameTo: stolenPath,
    result: makeGoodCustomResult({
      sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    }),
  });
  const cli = makeCustomCli({ workDir, runnerScript: childScript, runnerArgs: ['--payload', payloadPath], runTag: 'm238-lock-tamper' });
  const r = await runWrapper(cli, makeFakeDeps({ teamRoot: root }));
  const meta = r.outerMeta;

  assert.equal(r.exitCode, 1);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.ok(meta.outerLockMissingCount >= 1);
  assert.equal(meta.lockHeldThroughout, false);
  assert.equal(meta.lockHeldThroughoutOuterRun, false);
  assert.equal(meta.lockReleased, false);
  assert.equal(meta.lockReleaseInfo.lockReleased, false);
  assert.equal(meta.lockReleaseInfo.reason, 'lock-missing-before-release');
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.windowValid, false);
  for (const check of ['lockHeldThroughout', 'lockMissingDuringRunCountZero', 'lockReleased']) {
    assert.ok(meta.windowValidFailedChecks.includes(check), `应包含失败检查 ${check}`);
  }
  assert.equal(meta.m1SchemaValidation.ok, false);
  assert.ok(meta.m1SchemaValidation.errors.some((e) => e.path === 'outerMeta.outerLockMissingCount' && e.code === 'invalid-value'));
  assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  assert.equal(fs.existsSync(stolenPath), true, 'wrapper 不得删除/覆盖非本 wrapper 名下文件的改名结果');
});

test('M238 已存在 chrome.lock 时原子建锁 EEXIST 失败关闭：不覆盖不释放他人锁，不启动 fake-child', async (t) => {
  const root = makeTempDir(t, 'audit-m238-lock-exists-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  const foreignContent = JSON.stringify({ owner: 'someone-else', task: 'M999', pid: 1, token: 'deadbeefdeadbeef' }) + '\n';
  fs.writeFileSync(lockPath, foreignContent, 'utf8');
  const workDir = path.join(root, 'work');
  const childScript = path.join(root, 'fake-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const evidencePath = path.join(root, 'child-evidence.json');
  const payloadPath = writeJson(path.join(root, 'child-payload.json'), { result: makeGoodCustomResult() });
  const cli = makeCustomCli({ workDir, runnerScript: childScript, runnerArgs: ['--payload', payloadPath, '--evidence', evidencePath], runTag: 'm238-lock-exists' });
  const r = await runWrapper(cli, makeFakeDeps({ teamRoot: root }));

  assert.equal(r.exitCode, 98);
  assert.equal(r.outerMeta.lockCreatedByWrapper, false);
  assert.equal(r.outerMeta.scriptExitCode, 98);
  assert.match(r.outerMeta.fatalError, /EEXIST|chrome\.lock/);
  assert.equal(r.outerMeta.windowValid, false);
  assert.equal(r.outerMeta.lockExistsAfterRelease, true);
  assert.equal(r.outerMeta.windowValidFailedChecks.includes('lockCreatedByWrapper'), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), foreignContent, '他人 chrome.lock 必须原样保留');
  assert.equal(fs.readdirSync(teamDir).filter((n) => n.includes('released')).length, 0);
  assert.equal(fs.existsSync(evidencePath), false, '建锁失败时不得启动 fake-child');
});

test('M238 排空超时不建锁：exitCode=99、drainTimedOut=true、不跑 pre-lock 探针也不启动 fake-child', async (t) => {
  const root = makeTempDir(t, 'audit-m238-drain-timeout-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const workDir = path.join(root, 'work');
  const childScript = path.join(root, 'fake-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const evidencePath = path.join(root, 'child-evidence.json');
  const payloadPath = writeJson(path.join(root, 'child-payload.json'), { result: makeGoodCustomResult() });
  let probeCalls = 0;
  const deps = makeFakeDeps({
    teamRoot: root,
    drainResult: {
      drained: false,
      drainTimedOut: true,
      waitForQuietSec: 20,
      startMs: Date.now() - 20000,
      endMs: Date.now(),
      lastSample: { ts: new Date().toISOString(), elapsedSec: 20, lockExists: false, activeSlots: 1, chromeProcs: 0, ok: false },
      samples: [{ ts: new Date().toISOString(), elapsedSec: 20, lockExists: false, activeSlots: 1, chromeProcs: 0, ok: false }],
    },
    probeOverrides: { runKernelProbeForWindow: ({ label }) => { probeCalls += 1; return makePassingProbe(label); } },
  });
  const cli = makeCustomCli({ workDir, runnerScript: childScript, runnerArgs: ['--payload', payloadPath, '--evidence', evidencePath], runTag: 'm238-drain-timeout' });
  const r = await runWrapper(cli, deps);

  assert.equal(r.exitCode, 99);
  assert.equal(r.outerMeta.drainTimedOut, true);
  assert.equal(r.outerMeta.waitForQuietSec, 20);
  assert.equal(r.outerMeta.lockCreatedByWrapper, false);
  assert.equal(r.outerMeta.scriptExitCode, 99);
  assert.equal(r.outerMeta.windowValid, false);
  assert.equal(r.outerMeta.windowValidFailedChecks.includes('drainTimedOutFalse'), true);
  assert.equal(probeCalls, 0, '排空超时不得继续 pre-lock 探针');
  assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  assert.equal(fs.existsSync(evidencePath), false);
  assert.equal(r.outerMeta.m1SchemaValidation, undefined);
});

test('M238 参数/侧车错误在锁外失败关闭：不存在 runner-script、非法 sample-counts-json、无 runner-script 的 runner-args', async (t) => {
  const root = makeTempDir(t, 'audit-m238-args-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(teamDir, { recursive: true });
  const childScript = path.join(root, 'fake-child.mjs');
  fs.writeFileSync(childScript, FAKE_CHILD_SOURCE, 'utf8');
  const baseCli = makeCustomCli({ workDir: path.join(root, 'work'), runnerScript: childScript });

  const badJsonPath = path.join(root, 'bad.json');
  fs.writeFileSync(badJsonPath, '{not json', 'utf8');
  const arrayPath = path.join(root, 'array.json');
  fs.writeFileSync(arrayPath, '[1,2,3]', 'utf8');

  await assert.rejects(
    () => runWrapper({ ...baseCli, runnerScript: path.join(root, 'no-such-script.mjs') }, makeFakeDeps({ teamRoot: root })),
    /--runner-script 不存在或不是文件/,
  );
  await assert.rejects(
    () => runWrapper({ ...baseCli, sampleCountsJson: badJsonPath }, makeFakeDeps({ teamRoot: root })),
    /--sample-counts-json 无法读取或不是合法 JSON/,
  );
  await assert.rejects(
    () => runWrapper({ ...baseCli, sampleCountsJson: arrayPath }, makeFakeDeps({ teamRoot: root })),
    /--sample-counts-json 必须为 JSON 对象/,
  );
  await assert.rejects(
    () => runWrapper({ ...baseCli, runnerScript: '', runnerArgs: ['x'] }, makeFakeDeps({ teamRoot: root })),
    /只能与 --runner-script 一起使用/,
  );
  await assert.rejects(
    () => runWrapper({ ...baseCli, runnerScript: '', sampleCountsJson: arrayPath }, makeFakeDeps({ teamRoot: root })),
    /只能与 --runner-script 一起使用/,
  );
  assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false, '参数错误必须在建锁前失败');
  assert.deepEqual(fs.readdirSync(teamDir), []);
});

test('M238 默认基线代码路径与冻结策略保持原样：wrapper 仍硬编码 runner.mjs 四块参数并直接沿用 bare.sampleCounts', () => {
  const wrapperSrc = fs.readFileSync(WRAPPER_PATH, 'utf8');
  assert.ok(wrapperSrc.includes("fileURLToPath(new URL('./runner.mjs', import.meta.url))"), '默认基线 runner.mjs 入口必须保留');
  assert.ok(wrapperSrc.includes("'--cold-pairs', String(cli.coldPairs)"), '默认基线四块参数必须保留');
  assert.ok(wrapperSrc.includes("'--steady-pairs', String(cli.steadyPairs)"));
  assert.ok(wrapperSrc.includes("'--steady-cycles', String(cli.steadyCycles)"));
  assert.ok(wrapperSrc.includes("'--trace-pairs', String(cli.tracePairs)"));
  assert.ok(wrapperSrc.includes("'--reuse-build', '--expected-build-json', buildManifestPath"));
  assert.ok(wrapperSrc.includes('outerMeta.sampleCounts = b.sampleCounts || {};'), '默认基线四块 sampleCounts 语义不得被 M1 映射篡改');
  assert.ok(wrapperSrc.includes('owner: runnerKind === \'custom-m1\' ? \'audit-m1-custom-runner\' : \'audit-m34-baseline\''), '默认基线锁 owner 必须保持不变');
  assert.ok(wrapperSrc.includes("runKernelProbeForWindow({ label: `pre-window-${cli.runTag}`") || wrapperSrc.includes('D.runKernelProbeForWindow({ label: `pre-window-${cli.runTag}`'));
  assert.ok(wrapperSrc.includes('thresholdPct: 25'), 'preWindow/postWindow 探针阈值 25 不得放宽');
  assert.equal(wrapperSrc.includes('\r'), false, 'wrapper.mjs 必须保持纯 LF');
  const hookSrc = fs.readFileSync(path.resolve(TEST_DIR, '..', '..', 'tools', 'bench-baseline', 'm1-runner-hook.mjs'), 'utf8');
  assert.equal(hookSrc.includes('\r'), false, 'm1-runner-hook.mjs 必须保持纯 LF');
  assert.ok(!hookSrc.includes('node:'), 'm1-runner-hook.mjs 保持纯 JS，不引入 node: 内置模块');
  assert.ok(!/\beval\s*\(/.test(wrapperSrc) && !/\beval\s*\(/.test(hookSrc));
  assert.ok(!/new\s+Function\s*\(/.test(wrapperSrc) && !/new\s+Function\s*\(/.test(hookSrc));
});
