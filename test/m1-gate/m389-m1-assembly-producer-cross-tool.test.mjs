// M389: M1 assembly CLI (M380 tools/m1/assemble-m1-bundle.mjs) and the
// standalone M1 producer CLI (tools/m1/produce-formal-gate-report.mjs) must
// stay consistent on the same bundle. Pure Node end-to-end conformance test:
// synthetic fixtures in a temp dir only (t.after cleanup), no browser, no
// reports/ writes, no changes to existing code/thresholds. All fixture
// numbers are synthetic values used only to exercise assembly / producer /
// evaluator logic; they are NOT measured evidence. If the two CLIs ever
// drift apart, the deepEqual assertions below turn red.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  assembleM1Bundle,
} from '../../tools/m1/assemble-m1-bundle.mjs';
import {
  produceM1FormalGateReport,
  M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
} from '../../tools/m1/formal-gate-producer.mjs';
import {
  evaluateM1FormalGateReport,
  M1_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  assembleM1FormalMeasurementBundle,
} from '../../tools/m1/formal-bundle-assembly.mjs';
import {
  makeFormalEnvManifest,
  makeValidOuterMeta,
  makeValidMeasurementBundle,
  deepFreeze,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ASSEMBLE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'assemble-m1-bundle.mjs');
const PRODUCE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'produce-formal-gate-report.mjs');
const EVALUATE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'evaluate-formal-gate-report.mjs');
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回对象必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m1-m389-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return fn(dir);
}

function writeJson(dir, name, value) {
  const filePath = path.join(dir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), 'utf8');
  return filePath;
}

function listTree(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(rel);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

function runCliFile(cliPath, args, options = {}) {
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
  });
  assert.equal(res.error, undefined, `spawn ${path.basename(cliPath)} 不得出错: ${res.error && res.error.message}`);
  return res;
}

function runAssemble(args, options) {
  return runCliFile(ASSEMBLE_CLI, args, options);
}

function runProduce(args, options) {
  return runCliFile(PRODUCE_CLI, args, options);
}

function runEvaluate(args, options) {
  return runCliFile(EVALUATE_CLI, args, options);
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function assertVerdictConsistent(left, right, label) {
  assert.deepEqual(left, right, `${label}: verdict 必须逐字段一致`);
  assert.equal(left.formalPass, right.formalPass, `${label}: formalPass`);
  assert.equal(left.accepted, right.accepted, `${label}: accepted`);
  assert.deepEqual(left.gates, right.gates, `${label}: gates`);
  assert.deepEqual(left.thresholds, right.thresholds, `${label}: thresholds`);
  assert.deepEqual(left.summary, right.summary, `${label}: summary`);
  assert.deepEqual(left.rejectedReasons, right.rejectedReasons, `${label}: rejectedReasons`);
  assert.deepEqual(left.window, right.window, `${label}: window`);
}

function fileTextsSnapshot(files) {
  const snap = new Map();
  for (const [name, filePath] of Object.entries(files)) {
    snap.set(name, fs.readFileSync(filePath, 'utf8'));
  }
  return snap;
}

function assertFilesUnchanged(snap, files, label) {
  for (const [name, filePath] of Object.entries(files)) {
    assert.equal(fs.readFileSync(filePath, 'utf8'), snap.get(name), `${label}: 输入文件 ${name} 不得被修改`);
  }
}

// ---------------------------------------------------------------------------
// Fixtures (synthetic; same shapes as the M380 suite, rebuilt locally so this
// conformance file stands on its own if M380 fixtures change).
// ---------------------------------------------------------------------------

function makeRawVisualArms(manifest = makeFormalEnvManifest()) {
  return {
    box: {
      source: 'chrome-dom-boxes',
      environment: structuredClone(manifest),
      perDpr: {
        1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
        2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
      },
    },
    vsChrome: {
      goldenProvenance: 'official-chrome',
      goldenKind: 'official-golden',
      goldenEnvironment: structuredClone(manifest),
      perDpr: {
        1: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
        2: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
      },
    },
    irVsOld: {
      arm: 'old-pipeline',
      settled: true,
      environment: structuredClone(manifest),
      perDpr: {
        1: { deltaGt4: 0, maxDelta: 1 },
        2: { deltaGt4: 0, maxDelta: 1 },
      },
    },
  };
}

function makeSources(mutator) {
  const b = makeValidMeasurementBundle();
  const input = {
    outerMeta: makeValidOuterMeta(),
    generatedAt: FIXED_GENERATED_AT,
    manifest: makeFormalEnvManifest(),
    visual: structuredClone(makeRawVisualArms()),
    coldMount: structuredClone(b.coldMount),
    hudL1: structuredClone(b.hudL1),
    glDraw: structuredClone(b.glDraw),
    scroll: structuredClone(b.scroll),
    environment: structuredClone(b.environment),
    evidenceLayers: structuredClone(b.evidenceLayers),
    disclosure: {
      ...structuredClone(b.disclosure),
      golden: { provenance: 'official-chrome', goldenKind: 'official-golden' },
    },
  };
  if (typeof mutator === 'function') mutator(input);
  return input;
}

function writeFixtureFiles(dir, sources, prefix = '') {
  return {
    outerMeta: writeJson(dir, `${prefix}outerMeta.json`, sources.outerMeta),
    manifest: writeJson(dir, `${prefix}manifest.json`, sources.manifest),
    visual: writeJson(dir, `${prefix}visual.json`, sources.visual),
    coldMount: writeJson(dir, `${prefix}coldMount.json`, sources.coldMount),
    hudL1: writeJson(dir, `${prefix}hudL1.json`, sources.hudL1),
    glDraw: writeJson(dir, `${prefix}glDraw.json`, sources.glDraw),
    scroll: writeJson(dir, `${prefix}scroll.json`, sources.scroll),
    environment: writeJson(dir, `${prefix}environment.json`, sources.environment),
    evidenceLayers: writeJson(dir, `${prefix}evidenceLayers.json`, sources.evidenceLayers),
    disclosure: writeJson(dir, `${prefix}disclosure.json`, sources.disclosure),
  };
}

function armArgsFromFiles(files) {
  return [
    '--outer-meta', files.outerMeta,
    '--manifest', files.manifest,
    '--visual', files.visual,
    '--cold-mount', files.coldMount,
    '--hud-l1', files.hudL1,
    '--gl-draw', files.glDraw,
    '--scroll', files.scroll,
    '--environment', files.environment,
    '--evidence-layers', files.evidenceLayers,
    '--disclosure', files.disclosure,
  ];
}

function expectedBundle() {
  const bundle = structuredClone(makeValidMeasurementBundle());
  bundle.generatedAt = FIXED_GENERATED_AT;
  return bundle;
}

// ---------------------------------------------------------------------------
// 1. Pure-function cross-tool conformance on the same bundle object
// ---------------------------------------------------------------------------

test('m389: 纯函数装配 CLI 与独立 producer 在同一 bundle 上 report/verdict/schema 逐字段一致；M347 直调等价', () => {
  const sources = makeSources();
  const sourcesSnapshot = JSON.stringify(sources);
  const frozenSources = deepFreeze(structuredClone(sources));

  const assembled = assembleM1Bundle(frozenSources, { report: true });
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(assembled.stage, 'complete');
  assert.equal(assembled.formalPass, true);
  assert.equal(JSON.stringify(frozenSources), sourcesSnapshot, 'assembleM1Bundle 不得修改输入');
  assert.equal(assembled.bundle.schemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(assembled.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(assembled.bundle, expectedBundle());
  assert.equal('measurements' in assembled.bundle, false, 'bundle 为顶层 7 段平铺形态（无 measurements 容器）');
  assert.equal('outerMeta' in assembled.bundle, false, 'bundle 不携带 outerMeta');

  // M347 direct assembly must produce the identical bundle.
  const direct347 = assembleM1FormalMeasurementBundle({
    outerMeta: cloneJson(sources.outerMeta),
    generatedAt: FIXED_GENERATED_AT,
    manifest: cloneJson(sources.manifest),
    box: cloneJson(sources.visual.box),
    vsChrome: cloneJson(sources.visual.vsChrome),
    irVsOld: cloneJson(sources.visual.irVsOld),
    coldMount: cloneJson(sources.coldMount),
    hudL1: cloneJson(sources.hudL1),
    glDraw: cloneJson(sources.glDraw),
    scroll: cloneJson(sources.scroll),
    environment: cloneJson(sources.environment),
    evidenceLayers: cloneJson(sources.evidenceLayers),
    disclosure: cloneJson(sources.disclosure),
  });
  assert.equal(direct347.ok, true, JSON.stringify(direct347.errors));
  assert.deepEqual(assembled.bundle, direct347.bundle, 'M380 装配 bundle 必须与 M347 直调 bundle 逐字段一致');

  // Standalone producer consuming the SAME bundle object (JSON round-trip to
  // drop frozen references) must yield identical report/schema/verdict.
  const standalone = produceM1FormalGateReport({
    outerMeta: cloneJson(sources.outerMeta),
    bundle: cloneJson(assembled.bundle),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(standalone.ok, true, JSON.stringify(standalone.errors));
  assert.deepEqual(standalone.report, assembled.report, 'report 必须逐字段一致');
  assert.deepEqual(standalone.schema, assembled.schema, 'schema 必须逐字段一致');
  assertVerdictConsistent(standalone.verdict, assembled.verdict, 'producer vs assembly');

  // Independent re-evaluation of the produced report must agree too.
  const reevaluated = evaluateM1FormalGateReport(cloneJson(assembled.report));
  assertVerdictConsistent(reevaluated, assembled.verdict, 'independent evaluator vs assembly');
  assert.equal(assembled.verdict.formalPass, true);
  assert.equal(assembled.verdict.accepted, true);
  assert.equal(assembled.verdict.summary.totalCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(assembled.verdict.summary.passedCount, M1_FORMAL_REQUIRED_GATE_COUNT);

  // Frozen outputs are independent copies: mutating a copy must not leak back
  // into the frozen originals, and the originals refuse writes.
  assert.notEqual(standalone.report, assembled.report);
  assert.notEqual(standalone.report.coldMount, assembled.report.coldMount);
  const tamperedCopy = cloneJson(assembled.report);
  tamperedCopy.coldMount.frameMs.max = 999;
  assert.equal(assembled.report.coldMount.frameMs.max, expectedBundle().coldMount.frameMs.max);
  assert.throws(() => { assembled.report.coldMount.frameMs.max = 1; }, TypeError);
  assert.throws(() => { assembled.bundle.coldMount.rowT = 1; }, TypeError);
  assert.throws(() => { assembled.verdict.gates[0].status = 'x'; }, TypeError);
  assertDeepFrozen(assembled);
  // 诚实口径：独立 producer（formal-gate-producer.mjs）不深冻结其返回 ——
  // 它不声明该保证，CLI 落盘前靠 JSON 序列化冻结内容。本测试只锁 M380
  // 装配侧的深冻结与独立副本，不替 producer 虚构深冻结口径。
  assert.equal(Object.isFrozen(standalone.report), false, '独立 producer 返回未深冻结（既有口径，不在本 mission 改）');
  assert.equal(Object.isFrozen(standalone.report.coldMount), false);
  assert.equal(standalone.report.coldMount.frameMs.max, assembled.report.coldMount.frameMs.max);
});

test('m389: 纯函数诚实 reject 两路同 bundle 同 verdict（formalPass=false、gate-failed 一致）', () => {
  const sources = makeSources((inp) => {
    inp.coldMount = {
      frameMs: { max: 26, samples: [24, 26] },
      rowT: 23.4,
      wallToSettled: 45.6,
      syncMs: 5.1,
    };
  });
  const assembled = assembleM1Bundle(sources, { report: true });
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(assembled.formalPass, false);
  assert.equal(assembled.report.coldMount.frameMs.max, 26, '诚实保留超门实测值，不改写成通过值');

  const standalone = produceM1FormalGateReport({
    outerMeta: cloneJson(sources.outerMeta),
    bundle: cloneJson(assembled.bundle),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(standalone.ok, true, JSON.stringify(standalone.errors));
  assert.deepEqual(standalone.report, assembled.report);
  assert.deepEqual(standalone.schema, assembled.schema);
  assertVerdictConsistent(standalone.verdict, assembled.verdict, 'reject producer vs assembly');
  assert.equal(standalone.verdict.formalPass, false);
  assert.equal(standalone.verdict.accepted, false);
  const gateFailed = standalone.verdict.rejectedReasons.find((r) => r.code === 'gate-failed');
  assert.ok(gateFailed, JSON.stringify(standalone.verdict.rejectedReasons));
  assert.ok(gateFailed.failedGateIds.includes('cold-mount-frame-ms'), JSON.stringify(gateFailed));
  assert.equal(standalone.verdict.gates.find((g) => g.gateId === 'cold-mount-frame-ms').status, 'fail');
  assertDeepFrozen(assembled);
  assert.equal(Object.isFrozen(standalone.report), false, '独立 producer 返回未深冻结（既有口径，不在本 mission 改）');
  assert.equal(standalone.report.coldMount.frameMs.max, 26);
});

test('m389: 纯函数输入只读——深冻结输入不被修改、返回值与输入不共享引用、缺失/畸形 generatedAt 两路一致拒绝', () => {
  const sources = makeSources();
  const snapshot = JSON.stringify(sources);
  const frozen = deepFreeze(structuredClone(sources));

  let assembled;
  assert.doesNotThrow(() => { assembled = assembleM1Bundle(frozen, { report: true }); }, '深冻结输入不得抛错');
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(JSON.stringify(frozen), snapshot, '深冻结输入不得被修改');
  assert.notEqual(assembled.bundle.environment, frozen.environment, 'bundle.environment 不得与输入共享引用');
  assert.notEqual(assembled.bundle.disclosure, frozen.disclosure, 'bundle.disclosure 不得与输入共享引用');
  assert.notEqual(assembled.bundle.coldMount, frozen.coldMount, 'bundle.coldMount 不得与输入共享引用');
  assert.notEqual(assembled.outerMeta, frozen.outerMeta, 'outerMeta 不得与输入共享引用');
  // A JSON round-trip copy is the only way the standalone path sees the same
  // bundle; it must still match field-for-field.
  const roundTripped = cloneJson(assembled.bundle);
  assert.notEqual(roundTripped, assembled.bundle);
  assert.deepEqual(roundTripped, assembled.bundle);

  // Empty generatedAt: the standalone producer must reject (never substitute
  // now), and the assembly CLI path must reject the same way.
  const emptyGenStandalone = produceM1FormalGateReport({
    outerMeta: cloneJson(sources.outerMeta),
    bundle: cloneJson(assembled.bundle),
    generatedAt: '',
  });
  assert.equal(emptyGenStandalone.ok, false, '空 generatedAt 必须被 producer 拒绝');
  assert.ok(
    emptyGenStandalone.errors.some((e) => e.code === 'invalid-generated-at' && e.path === 'generatedAt'),
    JSON.stringify(emptyGenStandalone.errors),
  );
  const emptyGenAssembled = assembleM1Bundle(
    makeSources((inp) => { inp.generatedAt = ''; }),
    { report: true },
  );
  assert.equal(emptyGenAssembled.ok, false, '空 generatedAt 必须被装配 CLI 拒绝');
  assert.ok(
    emptyGenAssembled.errors.some((e) => e.code === 'invalid-generated-at' && e.path === 'generatedAt'),
    JSON.stringify(emptyGenAssembled.errors),
  );
});

// ---------------------------------------------------------------------------
// 2. CLI end-to-end: --bundle-out consumed by the standalone producer CLI
// ---------------------------------------------------------------------------

test('m389: CLI 端到端 PASS——assemble --report 的 bundle-out 被独立 producer CLI 消费后 report/verdict 深等且 exit 同为 0', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const inputSnap = fileTextsSnapshot(files);
    const assembleReport = path.join(dir, 'out', 'assemble-report.json');
    const assembleVerdict = path.join(dir, 'out', 'assemble-verdict.json');
    const assembleBundle = path.join(dir, 'out', 'assemble-bundle.json');

    const assembled = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', assembleReport,
      '--verdict-out', assembleVerdict,
      '--bundle-out', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(assembled.status, 0, `stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
    assert.ok(assembled.stderr.includes('verdict: formalPass=true gates=17/17 rejected=none'), assembled.stderr);
    assertFilesUnchanged(inputSnap, files, 'assemble PASS');

    const bundle = readJsonFile(assembleBundle);
    const report = readJsonFile(assembleReport);
    const verdict = readJsonFile(assembleVerdict);
    assert.deepEqual(bundle, expectedBundle());
    assert.equal(report.generatedAt, FIXED_GENERATED_AT);
    assert.equal(verdict.formalPass, true);
    assert.equal(verdict.accepted, true);

    // The standalone producer CLI consumes the very same --bundle-out file.
    const produceReport = path.join(dir, 'out', 'produce-report.json');
    const produceVerdict = path.join(dir, 'out', 'produce-verdict.json');
    const produced = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', produceReport,
      '--verdict-out', produceVerdict,
    ], { cwd: dir });
    assert.equal(produced.status, 0, `stdout=${produced.stdout}\nstderr=${produced.stderr}`);
    assert.equal(produced.stderr.trim(), 'verdict: formalPass=true gates=17/17 rejected=none');
    assert.deepEqual(readJsonFile(produceReport), report, '独立 producer CLI 报告必须与 assemble --report 逐字段一致');
    assertVerdictConsistent(readJsonFile(produceVerdict), verdict, 'CLI PASS producer vs assembly');
    assert.equal(fs.readFileSync(assembleBundle, 'utf8'), JSON.stringify(bundle, null, 2) + '\n', 'bundle-out 不得被 producer CLI 改写');

    // The independent evaluator CLI on the assemble report agrees as well.
    const evaluated = runEvaluate(['--report', assembleReport], { cwd: dir });
    assert.equal(evaluated.status, 0, `stdout=${evaluated.stdout}\nstderr=${evaluated.stderr}`);
    assertVerdictConsistent(JSON.parse(evaluated.stdout), verdict, 'evaluator CLI vs assembly verdict');

    // No reports/ writes and no leftover temp files anywhere in the sandbox.
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
    assert.deepEqual(listTree(dir).filter((p) => p.includes('tmp-')), [], '不得残留临时写盘文件');
    assertFilesUnchanged(inputSnap, files, 'PASS 终查');
  });
});

test('m389: CLI 端到端诚实 REJECT——两 CLI 同 bundle 同报告同 verdict 且 exit 同为 1', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources((inp) => {
      inp.coldMount = {
        frameMs: { max: 26, samples: [24, 26] },
        rowT: 23.4,
        wallToSettled: 45.6,
        syncMs: 5.1,
      };
    });
    const files = writeFixtureFiles(dir, sources);
    const inputSnap = fileTextsSnapshot(files);
    const assembleReport = path.join(dir, 'out', 'reject-report.json');
    const assembleVerdict = path.join(dir, 'out', 'reject-verdict.json');
    const assembleBundle = path.join(dir, 'out', 'reject-bundle.json');

    const assembled = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', assembleReport,
      '--verdict-out', assembleVerdict,
      '--bundle-out', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(assembled.status, 1, `stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
    assert.ok(assembled.stderr.includes('verdict: formalPass=false'), assembled.stderr);
    assert.ok(assembled.stderr.includes('rejected=gate-failed'), assembled.stderr);

    const report = readJsonFile(assembleReport);
    const verdict = readJsonFile(assembleVerdict);
    assert.equal(report.coldMount.frameMs.max, 26, '诚实保留超门实测值');

    const produceReport = path.join(dir, 'out', 'produce-reject-report.json');
    const produceVerdict = path.join(dir, 'out', 'produce-reject-verdict.json');
    const produced = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', produceReport,
      '--verdict-out', produceVerdict,
    ], { cwd: dir });
    assert.equal(produced.status, 1, `stdout=${produced.stdout}\nstderr=${produced.stderr}`);
    assert.ok(produced.stderr.includes('verdict: formalPass=false'), produced.stderr);
    assert.ok(produced.stderr.includes('rejected=gate-failed'), produced.stderr);
    assert.deepEqual(readJsonFile(produceReport), report, 'REJECT 时独立 producer 报告必须与 assemble 逐字段一致');
    assertVerdictConsistent(readJsonFile(produceVerdict), verdict, 'CLI REJECT producer vs assembly');

    const evaluated = runEvaluate(['--report', assembleReport], { cwd: dir });
    assert.equal(evaluated.status, 1, `stdout=${evaluated.stdout}\nstderr=${evaluated.stderr}`);
    assertVerdictConsistent(JSON.parse(evaluated.stdout), verdict, 'evaluator CLI REJECT vs assembly verdict');

    assertFilesUnchanged(inputSnap, files, 'REJECT');
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
  });
});

// ---------------------------------------------------------------------------
// 3. Mutation teeth: one tampered bundle field must break the conformance
// ---------------------------------------------------------------------------

test('m389: 变异验牙——篡改 bundle 一字段后两路报告分叉且判定翻转为 REJECT（删除断言即转红）', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const assembleReport = path.join(dir, 'out', 'base-report.json');
    const assembleVerdict = path.join(dir, 'out', 'base-verdict.json');
    const assembleBundle = path.join(dir, 'out', 'base-bundle.json');
    const base = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', assembleReport,
      '--verdict-out', assembleVerdict,
      '--bundle-out', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(base.status, 0, `stdout=${base.stdout}\nstderr=${base.stderr}`);
    const baseReport = readJsonFile(assembleReport);
    const baseVerdict = readJsonFile(assembleVerdict);

    // Tamper exactly one numeric field in the emitted bundle copy.
    const tamperedBundle = cloneJson(readJsonFile(assembleBundle));
    tamperedBundle.coldMount.frameMs.max = 26;
    const tamperedBundlePath = writeJson(dir, 'out/tampered-bundle.json', tamperedBundle);

    const tamperedReport = path.join(dir, 'out', 'tampered-report.json');
    const tamperedVerdict = path.join(dir, 'out', 'tampered-verdict.json');
    const tampered = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', tamperedBundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', tamperedReport,
      '--verdict-out', tamperedVerdict,
    ], { cwd: dir });
    assert.equal(tampered.status, 1, `stdout=${tampered.stdout}\nstderr=${tampered.stderr}`);

    const tamperedReportJson = readJsonFile(tamperedReport);
    const tamperedVerdictJson = readJsonFile(tamperedVerdict);
    // The conformance assertions used above MUST now fail: this is the tooth.
    assert.notDeepEqual(tamperedReportJson, baseReport, '篡改后报告必须与基线分叉（否则一致性断言无牙）');
    assert.equal(tamperedReportJson.coldMount.frameMs.max, 26);
    assert.equal(tamperedVerdictJson.formalPass, false);
    assert.equal(baseVerdict.formalPass, true);
    assert.notDeepEqual(tamperedVerdictJson.gates, baseVerdict.gates);
    assert.equal(
      tamperedVerdictJson.gates.find((g) => g.gateId === 'cold-mount-frame-ms').status,
      'fail',
    );
    // And the verdict fingerprint helper from M380 must also see the drift.
    const tamperedGateFailed = tamperedVerdictJson.rejectedReasons.find((r) => r.code === 'gate-failed');
    assert.ok(tamperedGateFailed && tamperedGateFailed.failedGateIds.includes('cold-mount-frame-ms'));

    // A second tamper (glDraw over the locked limit) must also flip to REJECT
    // through the standalone path, proving the conformance is not one-field luck.
    const glTampered = cloneJson(readJsonFile(assembleBundle));
    glTampered.glDraw.battleNoBackdrop = 41;
    const glBundlePath = writeJson(dir, 'out/gl-tampered-bundle.json', glTampered);
    const glReport = path.join(dir, 'out', 'gl-tampered-report.json');
    const glVerdict = path.join(dir, 'out', 'gl-tampered-verdict.json');
    const glRun = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', glBundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', glReport,
      '--verdict-out', glVerdict,
    ], { cwd: dir });
    assert.equal(glRun.status, 1, `stdout=${glRun.stdout}\nstderr=${glRun.stderr}`);
    const glVerdictJson = readJsonFile(glVerdict);
    assert.equal(glVerdictJson.formalPass, false);
    assert.equal(
      glVerdictJson.gates.find((g) => g.gateId === 'gl-draw-battle-no-backdrop').status,
      'fail',
    );
    assert.notDeepEqual(readJsonFile(glReport), baseReport);
  });
});

test('m389: CLI 输入只读与 reports/ 拒绝——两 CLI 均拒绝写 reports/ 且输入文件逐字节不变', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const inputSnap = fileTextsSnapshot(files);
    const assembleBundleOut = path.join(dir, 'out', 'ro-bundle.json');
    const assembled = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', path.join(dir, 'out', 'ro-report.json'),
      '--verdict-out', path.join(dir, 'out', 'ro-verdict.json'),
      '--bundle-out', assembleBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(assembled.status, 0, `stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
    const bundleText = fs.readFileSync(assembleBundleOut, 'utf8');

    // Standalone producer must refuse a reports/ target by default, writing nothing.
    const reportsReport = path.join(dir, 'reports', 'm1', 'm389-never-write.json');
    const refused = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', assembleBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', reportsReport,
    ], { cwd: dir });
    assert.equal(refused.status, 2, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
    assert.ok(refused.stderr.includes('reports/'), refused.stderr);
    assert.equal(fs.existsSync(reportsReport), false);

    // Assembly CLI must likewise refuse reports/ for --bundle-out by default.
    const refusedBundle = path.join(dir, 'reports', 'm1', 'm389-bundle-never-write.json');
    const refusedAssemble = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', path.join(dir, 'out', 'ro2-report.json'),
      '--bundle-out', refusedBundle,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(refusedAssemble.status, 2, `stdout=${refusedAssemble.stdout}\nstderr=${refusedAssemble.stderr}`);
    assert.ok(refusedAssemble.stderr.includes('reports/'), refusedAssemble.stderr);
    assert.equal(fs.existsSync(refusedBundle), false);
    assert.equal(fs.existsSync(path.join(dir, 'out', 'ro2-report.json')), false, '拒绝必须先于任何落盘');

    assertFilesUnchanged(inputSnap, files, 'reports 拒绝');
    assert.equal(fs.readFileSync(assembleBundleOut, 'utf8'), bundleText, 'bundle-out 输入只读');
  });
});
