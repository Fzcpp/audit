// M380: pure-Node toothy tests for the M1 formal bundle assembly CLI
// (tools/m1/assemble-m1-bundle.mjs). No browser is launched and nothing is
// written under audit/reports/. All fixture numbers are synthetic values used
// only to exercise assembly / schema / gate / producer logic; they are NOT
// measured evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  USAGE,
  RAW_VISUAL_ARM_NAMES,
  VISUAL_EVIDENCE_MARKER_KEYS,
  SECTION_INPUT_KEYS,
  SOURCE_ALLOWED_KEYS,
  parseArgs,
  assembleM1Bundle,
  verdictFingerprint,
  verdictFingerprintsMatch,
  runCli,
} from '../../tools/m1/assemble-m1-bundle.mjs';
import {
  M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
  assembleM1FormalMeasurementBundle,
} from '../../tools/m1/formal-bundle-assembly.mjs';
import { normalizeVisualEvidence } from '../../tools/m1/visual-evidence-adapter.mjs';
import {
  M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  produceM1FormalGateReport,
} from '../../tools/m1/formal-gate-producer.mjs';
import {
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
  validateM1ReportSchema,
} from '../../tools/m1/formal-gate-schema.mjs';
import {
  evaluateM1FormalGateReport,
  M1_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeGoodReport,
  makeValidOuterMeta,
  makeValidMeasurementBundle,
  deepFreeze,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ASSEMBLE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'assemble-m1-bundle.mjs');
const PRODUCE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'produce-formal-gate-report.mjs');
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
  assert.equal(Object.isFrozen(value), true, '输出对象必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function hasError(result, code, errorPath) {
  return result.errors.some((e) => (code === undefined || e.code === code)
    && (errorPath === undefined || e.path === errorPath));
}

function rejectionSummary(result) {
  return JSON.stringify(result.errors.map((e) => `${e.code}@${e.path}`));
}

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m1-m380-'));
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

function runAssemble(args, options = {}) {
  return spawnSync(process.execPath, [ASSEMBLE_CLI, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
  });
}

function runProduce(args, options = {}) {
  return spawnSync(process.execPath, [PRODUCE_CLI, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
  });
}

// ---------------------------------------------------------------------------
// Fixtures (synthetic).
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
        1: {
          paint: 0.001,
          blob: 0,
          ink: 0.1,
          inkMass: 0.05,
          textRectsCount: 5,
          evaluatedInkMassBands: 3,
          textMismatches: 0,
        },
        2: {
          paint: 0.001,
          blob: 0,
          ink: 0.1,
          inkMass: 0.05,
          textRectsCount: 5,
          evaluatedInkMassBands: 3,
          textMismatches: 0,
        },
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

function makeVisualEvidence(manifest = makeFormalEnvManifest()) {
  const arms = makeRawVisualArms(manifest);
  const result = normalizeVisualEvidence({ manifest, ...arms });
  assert.equal(result.ok, true, 'base visual-evidence adapter must accept the m380 fixture arms');
  const shaped = structuredClone(result);
  shaped.measurements.disclosure.golden = {
    ...(shaped.measurements.disclosure.golden || {}),
    provenance: 'official-chrome',
    goldenKind: 'official-golden',
  };
  return shaped;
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

function expectedBundle() {
  const bundle = structuredClone(makeValidMeasurementBundle());
  bundle.generatedAt = FIXED_GENERATED_AT;
  return bundle;
}

function expectedReport() {
  const report = makeGoodReport();
  report.generatedAt = FIXED_GENERATED_AT;
  return report;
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

function makeDirtyOuterMeta() {
  const dirty = makeValidOuterMeta();
  delete dirty.windowValid;
  delete dirty.windowValidFailedChecks;
  dirty.maxLoadPctObserved = 70;
  dirty.allLoadsOk = false;
  return dirty;
}

function expectInputFail(sources, expected, options, label) {
  let res;
  assert.doesNotThrow(() => { res = assembleM1Bundle(sources, options); }, `${label}: 不得抛异常`);
  assert.equal(res.ok, false, `${label}: 必须拒绝`);
  assert.equal(res.stage, 'input', `${label}: stage 必须为 input（实际 ${res.stage}）`);
  assert.equal(res.bundle, null, label);
  assert.equal(res.report, null, label);
  assert.equal(res.verdict, null, label);
  assert.equal(res.formalPass, null, label);
  assert.ok(res.errors.length > 0, `${label}: 必须给出结构化错误`);
  if (expected && expected.code !== undefined) {
    assert.ok(
      res.errors.some((e) => e.code === expected.code && (expected.path === undefined || e.path === expected.path)),
      `${label}: 期望 ${expected.code}@${expected.path}，实际 ${rejectionSummary(res)}`,
    );
  }
  assertDeepFrozen(res);
  return res;
}

function expectAssembleFail(mutate, expected, label) {
  let res;
  const sources = makeSources(mutate);
  assert.doesNotThrow(() => { res = assembleM1Bundle(sources); }, `${label}: 不得抛异常`);
  assert.equal(res.ok, false, `${label}: 必须拒绝`);
  assert.equal(res.stage, 'assemble', `${label}: stage 必须为 assemble（实际 ${res.stage}）`);
  assert.equal(res.bundle, null, label);
  assert.equal(res.outerMeta, null, label);
  assert.equal(res.report, null, label);
  assert.equal(res.verdict, null, label);
  assert.equal(res.formalPass, null, label);
  assert.ok(res.errors.length > 0, `${label}: 必须给出结构化错误`);
  if (expected && expected.code !== undefined) {
    assert.ok(
      res.errors.some((e) => e.code === expected.code && (expected.path === undefined || e.path === expected.path)),
      `${label}: 期望 ${expected.code}@${expected.path}，实际 ${rejectionSummary(res)}`,
    );
  }
  assertDeepFrozen(res);
  return res;
}

// ---------------------------------------------------------------------------
// 1. Module purity, constants & parseArgs
// ---------------------------------------------------------------------------

test('m380: 模块纯 Node（仅 fs/path/url，无浏览器/chrome.lock/子进程，纯 LF），USAGE 覆盖关键参数', () => {
  const source = fs.readFileSync(ASSEMBLE_CLI, 'utf8');
  assert.equal(source.includes('\r'), false, 'assemble-m1-bundle.mjs 必须为纯 LF');
  assert.equal(/playwright|child_process|chrome\.lock|\.team\/slots|webdriver/i.test(source), false, '不得含浏览器/锁/子进程');
  const stripped = source.replace(/from 'node:(?:fs|path|url)'/g, '');
  assert.equal(/\bfrom\s+['"]node:/.test(stripped), false, 'node: 导入仅限 fs/path/url');
  assert.ok(/from 'node:fs'/.test(source));
  assert.ok(source.includes('assembleM1FormalMeasurementBundle'));
  assert.ok(source.includes('produceM1FormalGateReport'));
  assert.ok(source.includes('evaluateM1FormalGateReport'));
  assert.ok(source.includes('checkWritableTarget'));
  assert.ok(source.includes('m380tmp-'), '写盘必须走临时文件 + rename');
  for (const needle of [
    '--outer-meta', '--manifest', '--visual', '--mountir',
    '--cold-mount', '--hud-l1', '--gl-draw', '--scroll',
    '--environment', '--evidence-layers', '--disclosure', '--generated-at',
    '--out', '--report', '--bundle-out', '--verdict-out', '--verdict-format',
    '--allow-reports-write', '--help',
  ]) {
    assert.ok(USAGE.includes(needle), `USAGE 必须包含 ${needle}`);
  }
  assert.deepEqual(RAW_VISUAL_ARM_NAMES, ['box', 'vsChrome', 'irVsOld']);
  assert.deepEqual(SECTION_INPUT_KEYS, ['coldMount', 'hudL1', 'glDraw', 'scroll']);
  assert.deepEqual(VISUAL_EVIDENCE_MARKER_KEYS, ['schemaVersion', 'kind', 'ok', 'measurements', 'errors']);
  assert.deepEqual(SOURCE_ALLOWED_KEYS, [
    'outerMeta', 'generatedAt', 'manifest', 'visual', 'mountir',
    'coldMount', 'hudL1', 'glDraw', 'scroll',
    'environment', 'evidenceLayers', 'disclosure',
  ]);
  assert.ok(Object.isFrozen(RAW_VISUAL_ARM_NAMES));
  assert.ok(Object.isFrozen(SECTION_INPUT_KEYS));
  assert.ok(Object.isFrozen(SOURCE_ALLOWED_KEYS));
  assert.equal(typeof parseArgs, 'function');
  assert.equal(typeof assembleM1Bundle, 'function');
  assert.equal(typeof verdictFingerprint, 'function');
  assert.equal(typeof verdictFingerprintsMatch, 'function');
  assert.equal(typeof runCli, 'function');
});

test('m380: parseArgs 解析全部参数及默认值；未知/缺值/重复/互斥/缺必需/非 report 附加输出抛错', () => {
  const full = parseArgs([
    '--outer-meta', 'outer.json',
    '--manifest', 'manifest.json',
    '--visual', 'visual.json',
    '--cold-mount', 'cold.json',
    '--hud-l1', 'hud.json',
    '--gl-draw', 'gl.json',
    '--scroll', 'scroll.json',
    '--environment', 'environment.json',
    '--evidence-layers', 'layers.json',
    '--disclosure', 'disclosure.json',
    '--generated-at', FIXED_GENERATED_AT,
    '--report',
    '--out', 'report.json',
    '--bundle-out', 'bundle.json',
    '--verdict-out', 'verdict.json',
    '--verdict-format', 'markdown',
    '--allow-reports-write',
  ]);
  assert.equal(full.outerMetaPath, 'outer.json');
  assert.equal(full.manifestPath, 'manifest.json');
  assert.equal(full.visualPath, 'visual.json');
  assert.equal(full.mountirPath, null);
  assert.equal(full.coldMountPath, 'cold.json');
  assert.equal(full.hudL1Path, 'hud.json');
  assert.equal(full.glDrawPath, 'gl.json');
  assert.equal(full.scrollPath, 'scroll.json');
  assert.equal(full.environmentPath, 'environment.json');
  assert.equal(full.evidenceLayersPath, 'layers.json');
  assert.equal(full.disclosurePath, 'disclosure.json');
  assert.equal(full.generatedAt, FIXED_GENERATED_AT);
  assert.equal(full.report, true);
  assert.equal(full.outPath, 'report.json');
  assert.equal(full.bundleOutPath, 'bundle.json');
  assert.equal(full.verdictOutPath, 'verdict.json');
  assert.equal(full.verdictFormat, 'markdown');
  assert.equal(full.verdictFormatSet, true);
  assert.equal(full.allowReportsWrite, true);

  const mountirFull = parseArgs([
    '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi',
    '--environment', 'e', '--evidence-layers', 'l', '--disclosure', 'd',
  ]);
  assert.equal(mountirFull.mountirPath, 'mi');
  assert.equal(mountirFull.coldMountPath, null);
  assert.equal(mountirFull.report, false);
  assert.equal(mountirFull.outPath, null);
  assert.equal(mountirFull.bundleOutPath, null);
  assert.equal(mountirFull.verdictOutPath, null);
  assert.equal(mountirFull.verdictFormat, 'json');
  assert.equal(mountirFull.verdictFormatSet, false);
  assert.equal(mountirFull.allowReportsWrite, false);

  const baseTail = ['--environment', 'e', '--evidence-layers', 'l', '--disclosure', 'd'];
  assert.throws(() => parseArgs([]), /missing --outer-meta/);
  assert.throws(() => parseArgs(['--outer-meta', 'o']), /missing --manifest/);
  assert.throws(() => parseArgs(['--outer-meta', 'o', '--manifest', 'm']), /missing --visual/);
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--manifest', 'm', '--visual', 'v']),
    /missing --environment/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--environment', 'e']),
    /missing --evidence-layers/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--environment', 'e', '--evidence-layers', 'l']),
    /missing --disclosure/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', ...baseTail]),
    /missing --mountir/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v',
      '--cold-mount', 'c', ...baseTail,
    ]),
    /missing --hud-l1/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v',
      '--mountir', 'mi', '--cold-mount', 'c', ...baseTail,
    ]),
    /不能与/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail, '--nope']),
    /unknown argument --nope/,
  );
  assert.throws(() => parseArgs(['--outer-meta']), /requires a value/);
  assert.throws(() => parseArgs(['--outer-meta', '--manifest', 'm']), /requires a value/);
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail,
      '--report', '--verdict-format', 'xml',
    ]),
    /must be json or markdown/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail,
      '--verdict-out', 'v.json',
    ]),
    /requires --report/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail,
      '--bundle-out', 'b.json',
    ]),
    /requires --report/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail,
      '--verdict-format', 'markdown',
    ]),
    /requires --report/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--outer-meta', 'o2',
      '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail,
    ]),
    /重复提供/,
    '重复 --outer-meta 必须拒绝',
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--visual', 'v2', '--mountir', 'mi', ...baseTail,
    ]),
    /重复提供/,
    '重复 --visual 必须拒绝',
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--manifest', 'm', '--visual', 'v', '--mountir', 'mi', ...baseTail,
      '--report', '--verdict-format', 'json', '--verdict-format', 'markdown',
    ]),
    /重复提供/,
    '重复 --verdict-format 必须拒绝',
  );
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
});

// ---------------------------------------------------------------------------
// 2. Pure function: happy path / isolation / freezing
// ---------------------------------------------------------------------------

test('m380: 纯函数正常装配（原始三臂 / adapter visualEvidence / mountir 容器等价）→ 与 M347+M1 producer 逐字段一致、深冻结、不改输入', () => {
  const sources = makeSources();
  const snapshot = JSON.stringify(sources);
  const frozenSources = deepFreeze(sources);
  const res = assembleM1Bundle(frozenSources, { report: true });

  assert.equal(res.ok, true, rejectionSummary(res));
  assert.equal(res.stage, 'complete');
  assert.equal(res.reportRequested, true);
  assert.equal(res.formalPass, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(JSON.stringify(frozenSources), snapshot, '不得修改输入');
  assert.deepEqual(res.outerMeta, makeValidOuterMeta());
  assert.deepEqual(res.bundle, expectedBundle());
  assert.equal(res.bundle.schemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(res.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in res.bundle, false, 'bundle 不携带 outerMeta / 窗口自报');
  assert.equal('windowValid' in res.bundle, false);

  const directM347 = assembleM1FormalMeasurementBundle({
    outerMeta: cloneJson(frozenSources.outerMeta),
    generatedAt: FIXED_GENERATED_AT,
    manifest: cloneJson(frozenSources.manifest),
    box: cloneJson(frozenSources.visual.box),
    vsChrome: cloneJson(frozenSources.visual.vsChrome),
    irVsOld: cloneJson(frozenSources.visual.irVsOld),
    coldMount: cloneJson(frozenSources.coldMount),
    hudL1: cloneJson(frozenSources.hudL1),
    glDraw: cloneJson(frozenSources.glDraw),
    scroll: cloneJson(frozenSources.scroll),
    environment: cloneJson(frozenSources.environment),
    evidenceLayers: cloneJson(frozenSources.evidenceLayers),
    disclosure: cloneJson(frozenSources.disclosure),
  });
  assert.equal(directM347.ok, true, rejectionSummary(directM347));
  assert.equal(directM347.schemaVersion, M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION);
  assert.deepEqual(res.bundle, directM347.bundle);

  const directProduced = produceM1FormalGateReport({
    outerMeta: cloneJson(frozenSources.outerMeta),
    bundle: cloneJson(res.bundle),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(directProduced.ok, true, JSON.stringify(directProduced.errors));
  assert.deepEqual(res.report, directProduced.report);
  assert.deepEqual(res.verdict, directProduced.verdict);
  assert.deepEqual(res.schema, directProduced.schema);
  assert.deepEqual(res.report, expectedReport());
  assert.equal(res.report.schemaVersion, M1_FORMAL_SCHEMA_VERSION);
  assert.equal(res.report.kind, M1_FORMAL_REPORT_KIND);
  assert.equal(validateM1ReportSchema(res.report).ok, true);
  assert.equal(evaluateM1FormalGateReport(res.report).formalPass, true);
  assert.equal(res.verdict.formalPass, true);
  assert.equal(res.verdict.accepted, true);
  assert.equal(res.verdict.summary.totalCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(res.verdict.summary.passedCount, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.deepEqual(res.crossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });

  assertDeepFrozen(res);
  assert.throws(() => { res.bundle.coldMount.rowT = 1; }, TypeError);
  assert.throws(() => { res.report.coldMount.rowT = 1; }, TypeError);
  assert.throws(() => { res.verdict.gates[0].status = 'x'; }, TypeError);
  assert.notEqual(res.bundle.environment, frozenSources.environment, '输出不得与输入共享引用');
  assert.notEqual(res.bundle.disclosure, frozenSources.disclosure, '输出不得与输入共享引用');
  assert.notEqual(res.outerMeta, frozenSources.outerMeta, '输出不得与输入共享引用');

  // visualEvidence adapter result path produces the identical bundle/report.
  const evidenceSources = makeSources((inp) => {
    inp.visual = makeVisualEvidence();
  });
  const evidenceRes = assembleM1Bundle(evidenceSources, { report: true });
  assert.equal(evidenceRes.ok, true, rejectionSummary(evidenceRes));
  assert.deepEqual(evidenceRes.bundle, res.bundle);
  assert.deepEqual(evidenceRes.report, res.report);
  assert.deepEqual(evidenceRes.verdict, res.verdict);

  // mountir container path produces the identical bundle/report.
  const mountirSources = makeSources((inp) => {
    inp.mountir = {
      coldMount: inp.coldMount,
      hudL1: inp.hudL1,
      glDraw: inp.glDraw,
      scroll: inp.scroll,
    };
    delete inp.coldMount;
    delete inp.hudL1;
    delete inp.glDraw;
    delete inp.scroll;
  });
  const mountirRes = assembleM1Bundle(mountirSources, { report: true });
  assert.equal(mountirRes.ok, true, rejectionSummary(mountirRes));
  assert.deepEqual(mountirRes.bundle, res.bundle);
  assert.deepEqual(mountirRes.report, res.report);
  assert.deepEqual(mountirRes.verdict, res.verdict);

  // Bundle-only mode (no report requested).
  const bundleOnly = assembleM1Bundle(makeSources());
  assert.equal(bundleOnly.ok, true, rejectionSummary(bundleOnly));
  assert.equal(bundleOnly.reportRequested, false);
  assert.equal(bundleOnly.report, null);
  assert.equal(bundleOnly.schema, null);
  assert.equal(bundleOnly.verdict, null);
  assert.equal(bundleOnly.formalPass, null);
  assert.equal(bundleOnly.crossCheck, null);
  assert.deepEqual(bundleOnly.bundle, res.bundle);
  assertDeepFrozen(bundleOnly);

  // generatedAt omitted -> M347 defaults to a parseable current timestamp.
  const noGeneratedAt = makeSources((inp) => { delete inp.generatedAt; });
  const autoRes = assembleM1Bundle(noGeneratedAt);
  assert.equal(autoRes.ok, true, rejectionSummary(autoRes));
  assert.equal(Number.isNaN(Date.parse(autoRes.bundle.generatedAt)), false);
});

// ---------------------------------------------------------------------------
// 3. Pure function: wrapper-level input hardening / conflicts
// ---------------------------------------------------------------------------

test('m380: 纯函数输入校验与冲突拒绝（缺必需/重复来源/歧义 visual/缺臂/未知键/snake/自报/非普通对象/getter/symbol/__proto__/options）', () => {
  expectInputFail(makeSources((inp) => { delete inp.outerMeta; }), { code: 'missing-input', path: 'outerMeta' }, undefined, 'missing outerMeta');
  expectInputFail(makeSources((inp) => { delete inp.manifest; }), { code: 'missing-input', path: 'manifest' }, undefined, 'missing manifest');
  expectInputFail(makeSources((inp) => { delete inp.visual; }), { code: 'missing-input', path: 'visual' }, undefined, 'missing visual');
  expectInputFail(makeSources((inp) => { delete inp.environment; }), { code: 'missing-input', path: 'environment' }, undefined, 'missing environment');
  expectInputFail(makeSources((inp) => { delete inp.evidenceLayers; }), { code: 'missing-input', path: 'evidenceLayers' }, undefined, 'missing evidenceLayers');
  expectInputFail(makeSources((inp) => { delete inp.disclosure; }), { code: 'missing-input', path: 'disclosure' }, undefined, 'missing disclosure');
  expectInputFail(makeSources((inp) => { delete inp.coldMount; }), { code: 'missing-input', path: 'coldMount' }, undefined, 'missing coldMount');
  expectInputFail(makeSources((inp) => { delete inp.glDraw; }), { code: 'missing-input', path: 'glDraw' }, undefined, 'missing glDraw');

  expectInputFail(
    makeSources((inp) => { inp.mountir = { coldMount: cloneJson(inp.coldMount) }; }),
    { code: 'duplicate-input', path: 'mountir' },
    undefined,
    'mountir + separate section duplicate',
  );
  expectInputFail(
    makeSources((inp) => { delete inp.visual.irVsOld; }),
    { code: 'missing-visual-arm', path: 'visual.irVsOld' },
    undefined,
    'raw visual arms missing irVsOld',
  );
  expectInputFail(
    makeSources((inp) => { inp.visual.schemaVersion = 'audit-m1-visual-evidence/1'; }),
    { code: 'ambiguous-visual-source', path: 'visual' },
    undefined,
    'raw arms mixed with adapter result markers',
  );
  expectInputFail(
    makeSources((inp) => { inp.visual.extra = 1; }),
    { code: 'unexpected-field', path: 'visual.extra' },
    undefined,
    'raw arms container unknown field',
  );
  expectInputFail(
    makeSources((inp) => { inp.visual.ir_vs_old = inp.visual.irVsOld; delete inp.visual.irVsOld; }),
    { code: 'snake-case-alias', path: 'visual.ir_vs_old' },
    undefined,
    'raw arms container snake_case key',
  );
  expectInputFail(
    makeSources((inp) => { inp.visual = []; }),
    { code: 'invalid-type', path: 'visual' },
    undefined,
    'visual array',
  );
  expectInputFail(
    makeSources((inp) => { inp.visual = null; }),
    { code: 'invalid-type', path: 'visual' },
    undefined,
    'visual null',
  );

  expectInputFail(
    makeSources((inp) => { inp.extra = 1; }),
    { code: 'unexpected-field', path: 'extra' },
    undefined,
    'unknown source key',
  );
  expectInputFail(
    makeSources((inp) => { inp.cold_mount = cloneJson(inp.coldMount); }),
    { code: 'snake-case-alias', path: 'cold_mount' },
    undefined,
    'snake_case source key',
  );
  expectInputFail(
    makeSources((inp) => { inp.formalPass = true; }),
    { code: 'forbidden-self-attestation-field', path: 'formalPass' },
    undefined,
    'self-attestation source key',
  );
  expectInputFail(
    makeSources((inp) => { inp.generatedAt = 'not-a-date'; }),
    { code: 'invalid-generated-at', path: 'generatedAt' },
    undefined,
    'invalid generatedAt',
  );
  expectInputFail(
    makeSources((inp) => { inp.generatedAt = 123; }),
    { code: 'invalid-generated-at', path: 'generatedAt' },
    undefined,
    'non-string generatedAt',
  );

  expectInputFail(null, { code: 'invalid-type', path: '$' }, undefined, 'null sources');
  expectInputFail([], { code: 'invalid-type', path: '$' }, undefined, 'array sources');
  expectInputFail(makeSources(), { code: 'invalid-options', path: 'options' }, null, 'null options');
  expectInputFail(makeSources(), { code: 'unexpected-option', path: 'options.nope' }, { nope: true }, 'unknown option');
  expectInputFail(makeSources(), { code: 'invalid-option', path: 'options.report' }, { report: 'yes' }, 'non-boolean report option');
  expectInputFail(
    makeSources(),
    { code: 'invalid-option', path: 'options.evaluator' },
    { report: true, evaluator: 'not-a-function' },
    'non-function evaluator option',
  );
  expectInputFail(
    makeSources(),
    { code: 'invalid-option', path: 'options.evaluator' },
    { report: false, evaluator: () => ({}) },
    'evaluator without report',
  );

  const throwing = makeSources((inp) => { delete inp.generatedAt; });
  Object.defineProperty(throwing, 'generatedAt', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  expectInputFail(throwing, { code: 'unreadable-field', path: 'generatedAt' }, undefined, 'throwing sources getter');

  const armGetter = makeSources();
  Object.defineProperty(armGetter.visual, 'box', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  expectInputFail(armGetter, { code: 'unreadable-field', path: 'visual.box' }, undefined, 'throwing visual arm getter');

  const withSymbol = makeSources();
  withSymbol[Symbol('x')] = 1;
  expectInputFail(withSymbol, { code: 'unexpected-symbol-key', path: '$' }, undefined, 'symbol key on sources');

  const visualSymbol = makeSources();
  visualSymbol.visual[Symbol('x')] = 1;
  expectInputFail(visualSymbol, { code: 'unexpected-symbol-key', path: 'visual' }, undefined, 'symbol key on visual container');

  const rawSources = JSON.stringify(makeSources());
  const protoSources = JSON.parse(`{"__proto__":{"polluted":true},${rawSources.slice(1)}`);
  expectInputFail(protoSources, { code: 'forbidden-key', path: '__proto__' }, undefined, '__proto__ own key on sources');
  assert.equal({}.polluted, undefined, '不得污染 Object.prototype');

  const protoVisual = makeSources((inp) => {
    const raw = JSON.stringify(inp.visual);
    inp.visual = JSON.parse(`{"__proto__":{"polluted":true},${raw.slice(1)}`);
  });
  expectInputFail(protoVisual, { code: 'forbidden-key', path: 'visual.__proto__' }, undefined, '__proto__ own key on raw visual container');
  assert.equal({}.polluted, undefined, '不得污染 Object.prototype');
});

test('m380: 纯函数 M347 装配拒绝 stage=assemble（goldenKind/环境指纹/不完整臂/豁免字段/证据分层）与脏 outerMeta producer 拒绝 stage=producer', () => {
  expectAssembleFail(
    (inp) => { inp.disclosure.golden.goldenKind = 'dom-mirror'; },
    { code: 'golden-kind-invalid', path: 'disclosure.golden.goldenKind' },
    'disclosure goldenKind dom-mirror',
  );
  expectAssembleFail(
    (inp) => { inp.visual.vsChrome.goldenKind = 'dom-mirror'; },
    { code: 'golden-kind-invalid', path: 'vsChrome.goldenKind' },
    'vsChrome goldenKind dom-mirror',
  );
  expectAssembleFail(
    (inp) => { delete inp.visual.vsChrome.goldenKind; },
    { code: 'golden-kind-missing', path: 'vsChrome.goldenKind' },
    'vsChrome goldenKind missing',
  );
  expectAssembleFail(
    (inp) => { inp.visual.box.environment.chrome.version = '140.0.7339.16'; },
    { code: 'env-fingerprint-mismatch', path: 'box.environment.chrome.version' },
    'box arm environment chrome mismatch',
  );
  expectAssembleFail(
    (inp) => { inp.visual.irVsOld.environment.os.platform = 'linux'; },
    { code: 'env-fingerprint-mismatch', path: 'irVsOld.environment.os.platform' },
    'irVsOld arm os mismatch',
  );
  expectAssembleFail(
    (inp) => { inp.manifest = makeLinuxReferenceEnvManifest(); },
    { code: 'env-fingerprint-mismatch', path: 'environment.chrome.version' },
    'manifest linux reference mismatch',
  );
  expectAssembleFail(
    (inp) => { inp.disclosure.glCounting.threeExcluded = false; },
    { code: 'gl-three-not-excluded', path: 'disclosure.glCounting.threeExcluded' },
    'glCounting threeExcluded false',
  );
  expectAssembleFail(
    (inp) => { inp.glDraw.battleTwoBackdrops = null; },
    { code: 'invalid-type', path: 'glDraw.battleTwoBackdrops' },
    'glDraw null tier',
  );
  expectAssembleFail(
    (inp) => { inp.scroll.liveBackdrop.drawMsMean = null; },
    { code: 'invalid-type', path: 'scroll.liveBackdrop.drawMsMean' },
    'scroll null drawMsMean',
  );
  expectAssembleFail(
    (inp) => { inp.disclosure.tierCounts.slotPatch = -1; },
    { code: 'invalid-value', path: 'disclosure.tierCounts.slotPatch' },
    'tierCounts negative',
  );
  expectAssembleFail(
    (inp) => { inp.environment.dprs = [1]; },
    { code: 'invalid-value', path: 'environment.dprs' },
    'environment dprs missing DPR2',
  );
  expectAssembleFail(
    (inp) => { inp.evidenceLayers.measured = []; },
    { code: 'invalid-value', path: 'evidenceLayers.measured' },
    'evidenceLayers measured empty',
  );
  expectAssembleFail(
    (inp) => { inp.disclosure.notApplicable = true; },
    { code: 'forbidden-exemption-field', path: 'disclosure.notApplicable' },
    'disclosure exemption field',
  );
  expectAssembleFail(
    (inp) => {
      inp.visual = makeVisualEvidence();
      inp.visual.ok = false;
    },
    { code: 'visual-evidence-not-ok', path: 'visualEvidence.ok' },
    'visualEvidence ok=false',
  );
  expectAssembleFail(
    (inp) => {
      inp.visual = makeVisualEvidence();
      delete inp.visual.measurements.disclosure.golden.goldenKind;
    },
    { code: 'golden-kind-missing', path: 'visualEvidence.measurements.disclosure.golden.goldenKind' },
    'visualEvidence goldenKind missing',
  );
  expectAssembleFail(
    (inp) => {
      inp.visual = makeVisualEvidence();
      inp.visual.schemaVersion = 'audit-m1-visual-evidence/0';
    },
    { code: 'invalid-value', path: 'visualEvidence.schemaVersion' },
    'visualEvidence schemaVersion mismatch',
  );

  // Dirty but self-consistent outerMeta: M347 passes with a warning, producer rejects.
  const dirtyRes = assembleM1Bundle(makeSources((inp) => { inp.outerMeta = makeDirtyOuterMeta(); }), { report: true });
  assert.equal(dirtyRes.ok, false, '脏 outerMeta 必须被 producer 拒绝');
  assert.equal(dirtyRes.stage, 'producer');
  assert.notEqual(dirtyRes.bundle, null, '装配成功但 producer 拒绝时 bundle 仍可诊断');
  assert.notEqual(dirtyRes.outerMeta, null);
  assert.equal(dirtyRes.report, null);
  assert.equal(dirtyRes.verdict, null);
  assert.equal(dirtyRes.formalPass, null);
  assert.equal(dirtyRes.crossCheck, null);
  assert.ok(hasError(dirtyRes, 'outer-meta-window-invalid', 'outerMeta'), rejectionSummary(dirtyRes));
  assert.ok(dirtyRes.warnings.some((w) => /windowValid=false/.test(w)), JSON.stringify(dirtyRes.warnings));
  assertDeepFrozen(dirtyRes);
});

// ---------------------------------------------------------------------------
// 4. Pure function: evaluator verdict cross-check (fingerprint + injection)
// ---------------------------------------------------------------------------

test('m380: verdict 交叉复核——fingerprint 识别 formalPass/门状态/拒绝码/窗口字段/阈值/golden 不一致；注入 evaluator 不一致返回 evaluator-verdict-mismatch，抛错返回 evaluator-threw', () => {
  const sources = makeSources();
  const base = assembleM1Bundle(sources, { report: true });
  assert.equal(base.ok, true, rejectionSummary(base));
  const producedVerdict = base.verdict;
  assert.equal(producedVerdict.formalPass, true);
  assert.equal(producedVerdict.gates[0].status, 'pass');
  assert.equal(producedVerdict.window.windowValid, true);
  assert.equal(typeof producedVerdict.thresholds.coldMountFrameMs, 'number');
  assert.equal(verdictFingerprint(null), 'invalid');
  assert.equal(verdictFingerprint([]), 'invalid');
  assert.equal(
    verdictFingerprint({ formalPass: true }),
    verdictFingerprint({ formalPass: true, unknownFieldIgnored: 'yes' }),
    'fingerprint 只覆盖裁决语义字段',
  );

  const clone = cloneJson(producedVerdict);
  assert.equal(verdictFingerprintsMatch(producedVerdict, clone), true);
  assert.equal(verdictFingerprint(producedVerdict), verdictFingerprint(clone));

  const mutations = [
    ['formalPass', (v) => { v.formalPass = !v.formalPass; }],
    ['accepted', (v) => { v.accepted = !v.accepted; }],
    ['reportSchemaVersion', (v) => { v.reportSchemaVersion = `${v.reportSchemaVersion}-synthetic`; }],
    ['schema.errorCount', (v) => { v.schema.errorCount += 1; }],
    ['summary.passedCount', (v) => { v.summary.passedCount -= 1; }],
    ['summary.goldenKind', (v) => { v.summary.goldenKind = 'dom-mirror'; }],
    ['gate status', (v) => { v.gates[0].status = 'fail'; }],
    ['gate reason', (v) => { v.gates[0].reason = 'synthetic-reason'; }],
    ['gateId', (v) => { v.gates[0].gateId = `${v.gates[0].gateId}-synthetic`; }],
    ['rejectedReasons code', (v) => { v.rejectedReasons.push({ code: 'synthetic-extra-reason', message: 'x' }); }],
    ['window.windowValid', (v) => { v.window.windowValid = false; }],
    ['window.exclusiveWindow', (v) => { v.window.exclusiveWindow = !v.window.exclusiveWindow; }],
    ['window.source', (v) => { v.window.source = `${v.window.source}-synthetic`; }],
    ['window.verifiedWindowValid', (v) => { v.window.verifiedWindowValid = !v.window.verifiedWindowValid; }],
    ['window.verifiedExclusiveWindow', (v) => { v.window.verifiedExclusiveWindow = !v.window.verifiedExclusiveWindow; }],
    ['window.selfDeclaredWindowValid', (v) => { v.window.selfDeclaredWindowValid = v.window.selfDeclaredWindowValid === true ? false : true; }],
    ['window.selfDeclaredExclusiveWindow', (v) => { v.window.selfDeclaredExclusiveWindow = v.window.selfDeclaredExclusiveWindow === true ? false : true; }],
    ['window.failedChecks', (v) => { v.window.failedChecks = [...v.window.failedChecks, 'synthetic-check']; }],
    ['window.conflict', (v) => { v.window.conflict = !v.window.conflict; }],
    ['window.outerMetaPresent', (v) => { v.window.outerMetaPresent = !v.window.outerMetaPresent; }],
    ['thresholds.coldMountFrameMs', (v) => { v.thresholds.coldMountFrameMs += 100; }],
    ['disclosure.golden.goldenKind', (v) => { v.disclosure.golden.goldenKind = 'dom-mirror'; }],
    ['disclosure.golden.provenance', (v) => { v.disclosure.golden.provenance = 'dom-mirror'; }],
  ];
  for (const [label, mutate] of mutations) {
    const mutated = cloneJson(producedVerdict);
    mutate(mutated);
    assert.equal(verdictFingerprintsMatch(producedVerdict, mutated), false, `${label}: 必须判 mismatch`);
    assert.equal(verdictFingerprintsMatch(mutated, producedVerdict), false, `${label}: 反向同样 mismatch`);
    assert.notEqual(verdictFingerprint(mutated), verdictFingerprint(producedVerdict), label);
  }

  const mismatchEval = (report) => {
    const v = cloneJson(evaluateM1FormalGateReport(report));
    v.gates[0].status = 'fail';
    return v;
  };
  const mismatch = assembleM1Bundle(sources, { report: true, evaluator: mismatchEval });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.stage, 'evaluate');
  assert.ok(hasError(mismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(mismatch));
  assert.notEqual(mismatch.bundle, null, '装配成功的 bundle 仍可诊断');
  assert.notEqual(mismatch.outerMeta, null);
  assert.equal(mismatch.report, null);
  assert.equal(mismatch.verdict, null);
  assert.equal(mismatch.formalPass, null);
  assert.equal(mismatch.crossCheck, null);
  assertDeepFrozen(mismatch);

  const windowMismatch = assembleM1Bundle(sources, {
    report: true,
    evaluator: (report) => {
      const v = cloneJson(evaluateM1FormalGateReport(report));
      v.window.windowValid = !v.window.windowValid;
      return v;
    },
  });
  assert.equal(windowMismatch.ok, false);
  assert.equal(windowMismatch.stage, 'evaluate');
  assert.ok(hasError(windowMismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(windowMismatch));

  const reasonMismatch = assembleM1Bundle(sources, {
    report: true,
    evaluator: (report) => {
      const v = cloneJson(evaluateM1FormalGateReport(report));
      v.rejectedReasons.push({ code: 'synthetic-extra-reason', message: 'x' });
      return v;
    },
  });
  assert.equal(reasonMismatch.ok, false);
  assert.equal(reasonMismatch.stage, 'evaluate');
  assert.ok(hasError(reasonMismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(reasonMismatch));

  const thresholdMismatch = assembleM1Bundle(sources, {
    report: true,
    evaluator: (report) => {
      const v = cloneJson(evaluateM1FormalGateReport(report));
      v.thresholds.coldMountFrameMs = 999;
      return v;
    },
  });
  assert.equal(thresholdMismatch.ok, false);
  assert.equal(thresholdMismatch.stage, 'evaluate');
  assert.ok(hasError(thresholdMismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(thresholdMismatch));

  const throwing = assembleM1Bundle(sources, {
    report: true,
    evaluator: () => { throw new Error('synthetic-evaluator-boom'); },
  });
  assert.equal(throwing.ok, false);
  assert.equal(throwing.stage, 'evaluate');
  assert.ok(hasError(throwing, 'evaluator-threw', '$'), rejectionSummary(throwing));
  assert.ok(throwing.errors.some((e) => e.message.includes('synthetic-evaluator-boom')), rejectionSummary(throwing));
  assert.equal(throwing.report, null);
  assert.equal(throwing.verdict, null);
  assertDeepFrozen(throwing);

  const nonObject = assembleM1Bundle(sources, { report: true, evaluator: () => null });
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.stage, 'evaluate');
  assert.ok(hasError(nonObject, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(nonObject));

  const matched = assembleM1Bundle(sources, {
    report: true,
    evaluator: (report) => evaluateM1FormalGateReport(report),
  });
  assert.equal(matched.ok, true, rejectionSummary(matched));
  assert.deepEqual(matched.report, base.report);
  assert.deepEqual(matched.verdict, base.verdict);
  assert.deepEqual(matched.crossCheck, base.crossCheck);
});

// ---------------------------------------------------------------------------
// 5. CLI: default mode (stdout / out file / stdin / mountir / visualEvidence)
// ---------------------------------------------------------------------------

test('m380: CLI 默认模式 stdout bundle exit 0 且零落盘；--out 写普通 out/ 路径；stdin 输入；mountir 与 visualEvidence 文件等价', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const before = listTree(dir);

    const res = runAssemble([...armArgsFromFiles(files), '--generated-at', FIXED_GENERATED_AT], { cwd: dir });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout), expectedBundle());
    assert.ok(res.stderr.includes('bundle: ok schema=audit-m1-measurement-bundle/1 warnings=0'), res.stderr);
    assert.deepEqual(listTree(dir), before, '默认 stdout 输出不得落盘或写 reports/');

    const outPath = path.join(dir, 'out', 'bundle.json');
    const toFile = runAssemble([
      ...armArgsFromFiles(files),
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
    ], { cwd: dir });
    assert.equal(toFile.status, 0, `stdout=${toFile.stdout}\nstderr=${toFile.stderr}`);
    assert.equal(toFile.stdout, '');
    assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), expectedBundle());
    assert.deepEqual(listTree(path.dirname(outPath)).filter((p) => p.includes('m380tmp')), [], '写盘后不得残留临时文件');
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);

    const stdinArgs = armArgsFromFiles(files).map((token) => (token === files.visual ? '-' : token));
    const viaStdin = runAssemble([...stdinArgs, '--generated-at', FIXED_GENERATED_AT], {
      cwd: dir,
      input: JSON.stringify(sources.visual),
    });
    assert.equal(viaStdin.status, 0, `stdout=${viaStdin.stdout}\nstderr=${viaStdin.stderr}`);
    assert.deepEqual(JSON.parse(viaStdin.stdout), expectedBundle());

    const mountirSources = makeSources((inp) => {
      inp.mountir = {
        coldMount: inp.coldMount,
        hudL1: inp.hudL1,
        glDraw: inp.glDraw,
        scroll: inp.scroll,
      };
      delete inp.coldMount;
      delete inp.hudL1;
      delete inp.glDraw;
      delete inp.scroll;
    });
    const mountirPath = writeJson(dir, 'mountir.json', mountirSources.mountir);
    const mountirRes = runAssemble([
      '--outer-meta', files.outerMeta,
      '--manifest', files.manifest,
      '--visual', files.visual,
      '--mountir', mountirPath,
      '--environment', files.environment,
      '--evidence-layers', files.evidenceLayers,
      '--disclosure', files.disclosure,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(mountirRes.status, 0, `stdout=${mountirRes.stdout}\nstderr=${mountirRes.stderr}`);
    assert.deepEqual(JSON.parse(mountirRes.stdout), expectedBundle());

    const evidencePath = writeJson(dir, 'visualEvidence.json', makeVisualEvidence());
    const evidenceRes = runAssemble([
      '--outer-meta', files.outerMeta,
      '--manifest', files.manifest,
      '--visual', evidencePath,
      '--mountir', mountirPath,
      '--environment', files.environment,
      '--evidence-layers', files.evidenceLayers,
      '--disclosure', files.disclosure,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(evidenceRes.status, 0, `stdout=${evidenceRes.stdout}\nstderr=${evidenceRes.stderr}`);
    assert.deepEqual(JSON.parse(evidenceRes.stdout), expectedBundle());

    const auto = runAssemble(armArgsFromFiles(files), { cwd: dir });
    assert.equal(auto.status, 0, `stderr=${auto.stderr}`);
    assert.equal(Number.isNaN(Date.parse(JSON.parse(auto.stdout).generatedAt)), false);
  });
});

// ---------------------------------------------------------------------------
// 6. CLI: --report end-to-end -> exit 0, M1 producer CLI parity
// ---------------------------------------------------------------------------

test('m380: CLI --report 产出报告/裁决/bundle exit 0，与 M347+M1 producer 逐字段一致且与 M1 producer CLI 同报告同退出码', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const reportOut = path.join(dir, 'out', 'report.json');
    const verdictOut = path.join(dir, 'out', 'verdict.json');
    const bundleOut = path.join(dir, 'out', 'bundle.json');
    const res = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', reportOut,
      '--verdict-out', verdictOut,
      '--bundle-out', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.includes('bundle: ok schema=audit-m1-measurement-bundle/1 warnings=0'), res.stderr);
    assert.ok(res.stderr.includes('verdict: formalPass=true gates=17/17 rejected=none'), res.stderr);
    assert.deepEqual(listTree(path.join(dir, 'out')).filter((p) => p.includes('m380tmp')), [], '写盘后不得残留临时文件');

    const report = JSON.parse(fs.readFileSync(reportOut, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(verdictOut, 'utf8'));
    const bundle = JSON.parse(fs.readFileSync(bundleOut, 'utf8'));
    assert.deepEqual(bundle, expectedBundle());
    assert.deepEqual(report, expectedReport());
    assert.equal(report.schemaVersion, M1_FORMAL_SCHEMA_VERSION);
    assert.equal(report.kind, M1_FORMAL_REPORT_KIND);
    assert.equal(validateM1ReportSchema(report).ok, true, JSON.stringify(validateM1ReportSchema(report).errors));
    assert.equal(evaluateM1FormalGateReport(report).formalPass, true);
    assert.equal(verdict.formalPass, true);
    assert.equal(verdict.accepted, true);
    assert.equal(verdict.summary.passedCount, M1_FORMAL_REQUIRED_GATE_COUNT);
    assert.equal(verdict.summary.totalCount, M1_FORMAL_REQUIRED_GATE_COUNT);
    assert.deepEqual(verdict, produceM1FormalGateReport({
      outerMeta: cloneJson(sources.outerMeta),
      bundle: cloneJson(bundle),
      generatedAt: FIXED_GENERATED_AT,
    }).verdict);

    // M1 producer CLI accepts the emitted bundle and yields the same report/verdict & exit code.
    const m1ReportOut = path.join(dir, 'out', 'm1-report.json');
    const m1VerdictOut = path.join(dir, 'out', 'm1-verdict.json');
    const m1 = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', m1ReportOut,
      '--verdict-out', m1VerdictOut,
    ], { cwd: dir });
    assert.equal(m1.status, 0, `stdout=${m1.stdout}\nstderr=${m1.stderr}`);
    assert.equal(m1.stderr.trim(), 'verdict: formalPass=true gates=17/17 rejected=none');
    assert.ok(res.stderr.includes(m1.stderr.trim()), `stderr 摘要行应与 M1 producer CLI 一致: ${res.stderr}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(m1ReportOut, 'utf8')), report);
    assert.deepEqual(JSON.parse(fs.readFileSync(m1VerdictOut, 'utf8')), verdict);

    // Markdown verdict to stdout while the report goes to a file.
    const mdOut = path.join(dir, 'out', 'md-report.json');
    const mdRes = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', mdOut,
      '--verdict-out', '-',
      '--verdict-format', 'markdown',
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(mdRes.status, 0, `stdout=${mdRes.stdout}\nstderr=${mdRes.stderr}`);
    assert.ok(mdRes.stdout.includes('# M1 正式门报告 dry 裁决'), mdRes.stdout.slice(0, 400));
    assert.ok(mdRes.stdout.includes('PASS'));
    assert.ok(mdRes.stdout.includes('cold-mount-frame-ms'));
    assert.equal(JSON.parse(fs.readFileSync(mdOut, 'utf8')).schemaVersion, M1_FORMAL_SCHEMA_VERSION);

    // Bundle to stdout while the report goes to a file.
    const bundleStdoutReport = path.join(dir, 'out', 'bundle-stdout-report.json');
    const bundleStdout = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', bundleStdoutReport,
      '--bundle-out', '-',
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(bundleStdout.status, 0, `stdout=${bundleStdout.stdout}\nstderr=${bundleStdout.stderr}`);
    assert.deepEqual(JSON.parse(bundleStdout.stdout), expectedBundle());
    assert.equal(JSON.parse(fs.readFileSync(bundleStdoutReport, 'utf8')).schemaVersion, M1_FORMAL_SCHEMA_VERSION);
  });
});

// ---------------------------------------------------------------------------
// 7. CLI: honest REJECT exit 1 + M1 producer CLI parity
// ---------------------------------------------------------------------------

test('m380: CLI 红项 honest REJECT exit 1 并落盘诚实报告；M1 producer CLI 同输入同报告同 exit 1', (t) => {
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
    const reportOut = path.join(dir, 'out', 'reject-report.json');
    const verdictOut = path.join(dir, 'out', 'reject-verdict.json');
    const bundleOut = path.join(dir, 'out', 'reject-bundle.json');
    const res = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', reportOut,
      '--verdict-out', verdictOut,
      '--bundle-out', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.includes('verdict: formalPass=false'), res.stderr);
    assert.ok(res.stderr.includes('gate-failed'), res.stderr);

    const report = JSON.parse(fs.readFileSync(reportOut, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(verdictOut, 'utf8'));
    assert.equal(report.coldMount.frameMs.max, 26, '诚实保留超门实测值');
    assert.equal(validateM1ReportSchema(report).ok, true, '诚实拒绝报告仍须 schema 合法');
    assert.equal(evaluateM1FormalGateReport(report).formalPass, false);
    assert.equal(verdict.formalPass, false);
    assert.equal(verdict.accepted, false);
    const gateFailed = verdict.rejectedReasons.find((r) => r.code === 'gate-failed');
    assert.ok(gateFailed, JSON.stringify(verdict.rejectedReasons));
    assert.ok(gateFailed.failedGateIds.includes('cold-mount-frame-ms'), JSON.stringify(gateFailed));
    assert.equal(verdict.gates.find((g) => g.gateId === 'cold-mount-frame-ms').status, 'fail');

    const m1ReportOut = path.join(dir, 'out', 'm1-reject-report.json');
    const m1VerdictOut = path.join(dir, 'out', 'm1-reject-verdict.json');
    const m1 = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', m1ReportOut,
      '--verdict-out', m1VerdictOut,
    ], { cwd: dir });
    assert.equal(m1.status, 1, `stdout=${m1.stdout}\nstderr=${m1.stderr}`);
    assert.ok(m1.stderr.includes('verdict: formalPass=false'), m1.stderr);
    assert.ok(m1.stderr.includes('gate-failed'), m1.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(m1ReportOut, 'utf8')), report);
    assert.deepEqual(JSON.parse(fs.readFileSync(m1VerdictOut, 'utf8')), verdict);
  });
});

// ---------------------------------------------------------------------------
// 8. CLI: usage / IO / bad JSON / unknown arg / conflicts -> exit 2, no writes
// ---------------------------------------------------------------------------

test('m380: CLI 用法错误/缺文件/坏 JSON/未知参数/重复/stdout 与 stdin 冲突/同目标/输入覆盖 exit 2 且零落盘，--help 退出 0', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const before = listTree(dir);

    const noArgs = runAssemble([], { cwd: dir });
    assert.equal(noArgs.status, 2);
    assert.ok(noArgs.stderr.includes('missing --outer-meta'), noArgs.stderr);

    const noManifest = runAssemble(['--outer-meta', files.outerMeta], { cwd: dir });
    assert.equal(noManifest.status, 2);
    assert.ok(noManifest.stderr.includes('missing --manifest'), noManifest.stderr);

    const noVisual = runAssemble(['--outer-meta', files.outerMeta, '--manifest', files.manifest], { cwd: dir });
    assert.equal(noVisual.status, 2);
    assert.ok(noVisual.stderr.includes('missing --visual'), noVisual.stderr);

    const noSections = runAssemble([
      '--outer-meta', files.outerMeta,
      '--manifest', files.manifest,
      '--visual', files.visual,
      '--environment', files.environment,
      '--evidence-layers', files.evidenceLayers,
      '--disclosure', files.disclosure,
    ], { cwd: dir });
    assert.equal(noSections.status, 2);
    assert.ok(noSections.stderr.includes('missing --mountir'), noSections.stderr);

    const partialSections = runAssemble([
      '--outer-meta', files.outerMeta,
      '--manifest', files.manifest,
      '--visual', files.visual,
      '--cold-mount', files.coldMount,
      '--environment', files.environment,
      '--evidence-layers', files.evidenceLayers,
      '--disclosure', files.disclosure,
    ], { cwd: dir });
    assert.equal(partialSections.status, 2);
    assert.ok(partialSections.stderr.includes('missing --hud-l1'), partialSections.stderr);

    const mixed = runAssemble([
      ...armArgsFromFiles(files),
      '--mountir', files.coldMount,
    ], { cwd: dir });
    assert.equal(mixed.status, 2);
    assert.ok(mixed.stderr.includes('不能与'), mixed.stderr);

    const duplicate = runAssemble([
      '--outer-meta', files.outerMeta,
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
    ], { cwd: dir });
    assert.equal(duplicate.status, 2);
    assert.ok(duplicate.stderr.includes('重复提供'), duplicate.stderr);

    const unknown = runAssemble([...armArgsFromFiles(files), '--nope'], { cwd: dir });
    assert.equal(unknown.status, 2);
    assert.ok(unknown.stderr.includes('unknown argument --nope'), unknown.stderr);

    const missingValue = runAssemble(['--outer-meta'], { cwd: dir });
    assert.equal(missingValue.status, 2);
    assert.ok(missingValue.stderr.includes('requires a value'), missingValue.stderr);

    const badFormat = runAssemble([
      ...armArgsFromFiles(files), '--report', '--verdict-format', 'xml',
    ], { cwd: dir });
    assert.equal(badFormat.status, 2);
    assert.ok(badFormat.stderr.includes('must be json or markdown'), badFormat.stderr);

    const verdictWithoutReport = runAssemble([
      ...armArgsFromFiles(files), '--verdict-out', path.join(dir, 'v.json'),
    ], { cwd: dir });
    assert.equal(verdictWithoutReport.status, 2);
    assert.ok(verdictWithoutReport.stderr.includes('requires --report'), verdictWithoutReport.stderr);

    const bundleOutWithoutReport = runAssemble([
      ...armArgsFromFiles(files), '--bundle-out', path.join(dir, 'b.json'),
    ], { cwd: dir });
    assert.equal(bundleOutWithoutReport.status, 2);
    assert.ok(bundleOutWithoutReport.stderr.includes('requires --report'), bundleOutWithoutReport.stderr);

    const formatWithoutReport = runAssemble([
      ...armArgsFromFiles(files), '--verdict-format', 'markdown',
    ], { cwd: dir });
    assert.equal(formatWithoutReport.status, 2);
    assert.ok(formatWithoutReport.stderr.includes('requires --report'), formatWithoutReport.stderr);

    const missingFileArgs = armArgsFromFiles(files);
    missingFileArgs[1] = path.join(dir, 'nope.json');
    const missingFile = runAssemble([...missingFileArgs, '--out', path.join(dir, 'out', 'x.json')], { cwd: dir });
    assert.equal(missingFile.status, 2);
    assert.ok(missingFile.stderr.includes('cannot read input'), missingFile.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);

    const malformedPath = path.join(dir, 'bad.json');
    fs.writeFileSync(malformedPath, '{not json', 'utf8');
    const beforeMalformed = listTree(dir);
    const malformedArgs = armArgsFromFiles(files).map((token) => (token === files.visual ? malformedPath : token));
    const malformed = runAssemble([...malformedArgs, '--out', path.join(dir, 'out', 'x.json')], { cwd: dir });
    assert.equal(malformed.status, 2);
    assert.ok(malformed.stderr.includes('invalid JSON'), malformed.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);
    assert.deepEqual(listTree(dir), beforeMalformed);

    const bothStdout = runAssemble([
      ...armArgsFromFiles(files), '--report', '--out', '-', '--verdict-out', '-',
    ], { cwd: dir });
    assert.equal(bothStdout.status, 2);
    assert.ok(bothStdout.stderr.includes('stdout'), bothStdout.stderr);

    const twoStdin = runAssemble([
      '--outer-meta', '-', '--manifest', '-', '--visual', files.visual, '--mountir', files.coldMount,
      '--environment', files.environment, '--evidence-layers', files.evidenceLayers, '--disclosure', files.disclosure,
    ], { cwd: dir });
    assert.equal(twoStdin.status, 2);
    assert.ok(twoStdin.stderr.includes('stdin'), twoStdin.stderr);

    const sameTarget = path.join(dir, 'same.json');
    const sameRes = runAssemble([
      ...armArgsFromFiles(files), '--report', '--out', sameTarget, '--verdict-out', sameTarget,
    ], { cwd: dir });
    assert.equal(sameRes.status, 2);
    assert.ok(sameRes.stderr.includes('同一文件'), sameRes.stderr);
    assert.equal(fs.existsSync(sameTarget), false);

    const visualOriginal = fs.readFileSync(files.visual, 'utf8');
    const overwrite = runAssemble([...armArgsFromFiles(files), '--out', files.visual], { cwd: dir });
    assert.equal(overwrite.status, 2);
    assert.ok(overwrite.stderr.includes('overwrite input'), overwrite.stderr);
    assert.equal(fs.readFileSync(files.visual, 'utf8'), visualOriginal, '输入文件只读不得被覆盖');

    const outerOriginal = fs.readFileSync(files.outerMeta, 'utf8');
    const reportOut = path.join(dir, 'out', 'report.json');
    const overwriteBundle = runAssemble([
      ...armArgsFromFiles(files), '--report', '--out', reportOut, '--bundle-out', files.outerMeta,
    ], { cwd: dir });
    assert.equal(overwriteBundle.status, 2);
    assert.ok(overwriteBundle.stderr.includes('overwrite input'), overwriteBundle.stderr);
    assert.equal(fs.existsSync(reportOut), false, '输入覆盖拒绝先于任何落盘');
    assert.equal(fs.readFileSync(files.outerMeta, 'utf8'), outerOriginal);

    const help = runAssemble(['--help'], { cwd: dir });
    assert.equal(help.status, 0);
    for (const flag of ['--outer-meta', '--manifest', '--visual', '--mountir', '--cold-mount', '--report', '--allow-reports-write']) {
      assert.ok(help.stdout.includes(flag), flag);
    }
    const helpShort = runAssemble(['-h'], { cwd: dir });
    assert.equal(helpShort.status, 0);

    assert.equal(fs.existsSync(path.join(dir, 'out')), false);
    assert.equal(fs.existsSync(path.join(dir, 'v.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'b.json')), false);
    assert.deepEqual(listTree(dir).filter((p) => p !== 'bad.json'), before, '失败路径不得产生任何输出文件');
  });
});

test('m380: 写盘失败（父路径为文件）exit 2 且不产生半成品/临时文件残留', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not-a-directory', 'utf8');
    const firstOut = path.join(dir, 'out', 'first.json');
    const badVerdict = path.join(blocker, 'x.json');
    const res = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', firstOut,
      '--verdict-out', badVerdict,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(res.status, 2, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.includes('cannot write output'), res.stderr);
    assert.equal(fs.existsSync(firstOut), false, '任一目标写失败不得留下已 rename 的半成品');
    assert.deepEqual(listTree(dir).filter((p) => p.includes('m380tmp')), [], '失败路径不得残留临时文件');
    assert.equal(fs.readFileSync(blocker, 'utf8'), 'not-a-directory');
  });
});

// ---------------------------------------------------------------------------
// 9. CLI: assembly / producer rejection -> exit 2, structured errors, zero writes
// ---------------------------------------------------------------------------

test('m380: CLI 装配/producer/input 拒绝 exit 2、结构化错误且零落盘（缺臂/歧义/goldenKind/环境指纹/豁免/脏 outerMeta/坏 generatedAt）', (t) => {
  withTempDir(t, (dir) => {
    const cases = [
      {
        label: 'raw visual arms missing irVsOld',
        mutate: (inp) => { delete inp.visual.irVsOld; },
        need: ['M1 formal bundle assembly input rejected', 'missing-visual-arm', '"path": "visual.irVsOld"'],
      },
      {
        label: 'ambiguous visual container',
        mutate: (inp) => { inp.visual.schemaVersion = 'audit-m1-visual-evidence/1'; },
        need: ['M1 formal bundle assembly input rejected', 'ambiguous-visual-source', '"path": "visual"'],
      },
      {
        label: 'visual not an object',
        mutate: (inp) => { inp.visual = []; },
        need: ['invalid-type', '"path": "visual"'],
      },
      {
        label: 'self attestation smuggled in raw visual container',
        mutate: (inp) => { inp.visual.formalPass = true; },
        need: ['M1 formal bundle assembly input rejected', 'unexpected-field', '"path": "visual.formalPass"'],
      },
      {
        label: 'outerMeta windowValid=false',
        mutate: (inp) => { inp.outerMeta.windowValid = false; },
        need: ['M1 formal bundle assembly rejected input', 'outer-meta-window-declaration-conflict', '"path": "outerMeta.windowValid"'],
      },
      {
        label: 'disclosure goldenKind dom-mirror',
        mutate: (inp) => { inp.disclosure.golden.goldenKind = 'dom-mirror'; },
        need: ['M1 formal bundle assembly rejected input', 'golden-kind-invalid', '"path": "disclosure.golden.goldenKind"'],
      },
      {
        label: 'vsChrome arm goldenKind dom-mirror',
        mutate: (inp) => { inp.visual.vsChrome.goldenKind = 'dom-mirror'; },
        need: ['golden-kind-invalid', '"path": "vsChrome.goldenKind"'],
      },
      {
        label: 'box arm environment chrome mismatch',
        mutate: (inp) => { inp.visual.box.environment.chrome.version = '140.0.7339.16'; },
        need: ['env-fingerprint-mismatch', '"path": "box.environment.chrome.version"'],
      },
      {
        label: 'visualEvidence ok=false',
        mutate: (inp) => {
          inp.visual = makeVisualEvidence();
          inp.visual.ok = false;
        },
        need: ['visual-evidence-not-ok', '"path": "visualEvidence.ok"'],
      },
      {
        label: 'glDraw missing tier',
        mutate: (inp) => { delete inp.glDraw.battleNoBackdrop; },
        need: ['missing-field', '"path": "glDraw.battleNoBackdrop"'],
      },
      {
        label: 'evidenceLayers measured empty',
        mutate: (inp) => { inp.evidenceLayers.measured = []; },
        need: ['invalid-value', '"path": "evidenceLayers.measured"'],
      },
    ];

    let index = 0;
    for (const item of cases) {
      index += 1;
      const sources = makeSources(item.mutate);
      const files = writeFixtureFiles(dir, sources, `reject${index}-`);
      const outPath = path.join(dir, 'out', `reject-${index}.json`);
      const verdictPath = path.join(dir, 'out', `reject-verdict-${index}.json`);
      const bundleOut = path.join(dir, 'out', `reject-bundle-${index}.json`);
      const res = runAssemble([
        ...armArgsFromFiles(files),
        '--report',
        '--out', outPath,
        '--verdict-out', verdictPath,
        '--bundle-out', bundleOut,
        '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(res.status, 2, `${item.label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      for (const needle of item.need) {
        assert.ok(res.stderr.includes(needle), `${item.label}: stderr 应含 ${needle}\n${res.stderr}`);
      }
      assert.equal(fs.existsSync(outPath), false, `${item.label}: 拒绝时不得落盘报告`);
      assert.equal(fs.existsSync(verdictPath), false, `${item.label}: 拒绝时不得落盘裁决`);
      assert.equal(fs.existsSync(bundleOut), false, `${item.label}: 拒绝时不得落盘 bundle`);
    }

    // Dirty but self-consistent outerMeta: assembly passes with a warning, producer rejects -> exit 2.
    const dirtyFiles = writeFixtureFiles(dir, makeSources((inp) => { inp.outerMeta = makeDirtyOuterMeta(); }), 'dirty-');
    const dirtyOut = path.join(dir, 'out', 'dirty-report.json');
    const dirtyVerdict = path.join(dir, 'out', 'dirty-verdict.json');
    const dirtyBundleOut = path.join(dir, 'out', 'dirty-bundle.json');
    const dirtyRes = runAssemble([
      ...armArgsFromFiles(dirtyFiles),
      '--report',
      '--out', dirtyOut,
      '--verdict-out', dirtyVerdict,
      '--bundle-out', dirtyBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(dirtyRes.status, 2, `stdout=${dirtyRes.stdout}\nstderr=${dirtyRes.stderr}`);
    assert.ok(dirtyRes.stderr.includes('M1 formal report producer rejected input'), dirtyRes.stderr);
    assert.ok(dirtyRes.stderr.includes('outer-meta-window-invalid'), dirtyRes.stderr);
    assert.ok(dirtyRes.stderr.includes('"stage": "producer"'), dirtyRes.stderr);
    assert.equal(fs.existsSync(dirtyOut), false);
    assert.equal(fs.existsSync(dirtyVerdict), false);
    assert.equal(fs.existsSync(dirtyBundleOut), false);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '拒绝路径不得创建输出目录/半成品');

    const badGenFiles = writeFixtureFiles(dir, makeSources(), 'badgen-');
    const badGen = runAssemble([
      ...armArgsFromFiles(badGenFiles),
      '--generated-at', 'not-a-date',
      '--out', path.join(dir, 'out', 'gen.json'),
    ], { cwd: dir });
    assert.equal(badGen.status, 2, `stdout=${badGen.stdout}\nstderr=${badGen.stderr}`);
    assert.ok(badGen.stderr.includes('invalid-generated-at'), badGen.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);
  });
});

// ---------------------------------------------------------------------------
// 10. CLI: reports/ write gate + --allow-reports-write
// ---------------------------------------------------------------------------

test('m380: 默认拒绝写 reports/（相对/绝对/verdict-out/bundle-out/audit reports），先校验后落盘；--allow-reports-write 显式放行', (t) => {
  withTempDir(t, (dir) => {
    const files = writeFixtureFiles(dir, makeSources());
    const baseArgs = [...armArgsFromFiles(files), '--generated-at', FIXED_GENERATED_AT];

    const relTarget = path.join('reports', 'm1', 'm380-should-not-exist.json');
    const relRes = runAssemble([...baseArgs, '--out', relTarget], { cwd: dir });
    assert.equal(relRes.status, 2, `stdout=${relRes.stdout}\nstderr=${relRes.stderr}`);
    assert.ok(relRes.stderr.includes('reports/'), relRes.stderr);
    assert.equal(fs.existsSync(path.join(dir, relTarget)), false);

    const absTarget = path.join(dir, 'reports', 'm1', 'm380-abs.json');
    const absRes = runAssemble([...baseArgs, '--out', absTarget], { cwd: dir });
    assert.equal(absRes.status, 2, `stdout=${absRes.stdout}\nstderr=${absRes.stderr}`);
    assert.ok(absRes.stderr.includes('reports/'), absRes.stderr);
    assert.equal(fs.existsSync(absTarget), false);

    const okOut = path.join(dir, 'out', 'ok-report.json');
    const verdictRel = path.join('reports', 'm1', 'm380-verdict-should-not-exist.json');
    const mixedRes = runAssemble([...baseArgs, '--report', '--out', okOut, '--verdict-out', verdictRel], { cwd: dir });
    assert.equal(mixedRes.status, 2, `stdout=${mixedRes.stdout}\nstderr=${mixedRes.stderr}`);
    assert.equal(fs.existsSync(okOut), false, 'verdict-out 被拒绝时不得先写出 --out');
    assert.equal(fs.existsSync(path.join(dir, verdictRel)), false);

    const okOut2 = path.join(dir, 'out', 'ok-bundle-side.json');
    const bundleRel = path.join(dir, 'reports', 'm1', 'm380-bundle.json');
    const mixedBundle = runAssemble([...baseArgs, '--report', '--out', okOut2, '--bundle-out', bundleRel], { cwd: dir });
    assert.equal(mixedBundle.status, 2, `stdout=${mixedBundle.stdout}\nstderr=${mixedBundle.stderr}`);
    assert.equal(fs.existsSync(okOut2), false, 'bundle-out 被拒绝时不得先写出 --out');
    assert.equal(fs.existsSync(bundleRel), false);

    const auditReportsTarget = path.join(AUDIT_DIR, 'reports', 'm1', 'm380-never-write.json');
    assert.equal(fs.existsSync(auditReportsTarget), false);
    try {
      const auditRes = runAssemble([...baseArgs, '--out', auditReportsTarget], { cwd: dir });
      assert.equal(auditRes.status, 2, `stdout=${auditRes.stdout}\nstderr=${auditRes.stderr}`);
      assert.ok(auditRes.stderr.includes('reports/'), auditRes.stderr);
      assert.equal(fs.existsSync(auditReportsTarget), false);
    } finally {
      if (fs.existsSync(auditReportsTarget)) fs.rmSync(auditReportsTarget, { force: true });
    }

    const plainOut = path.join(dir, 'out', 'plain-bundle.json');
    const plain = runAssemble([...baseArgs, '--out', plainOut], { cwd: dir });
    assert.equal(plain.status, 0, `stdout=${plain.stdout}\nstderr=${plain.stderr}`);
    assert.ok(fs.existsSync(plainOut));

    const allowedOut = path.join(dir, 'reports', 'allowed-bundle.json');
    const refused = runAssemble([...baseArgs, '--out', allowedOut], { cwd: dir });
    assert.equal(refused.status, 2, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
    assert.equal(fs.existsSync(allowedOut), false);
    const allowed = runAssemble([...baseArgs, '--out', allowedOut, '--allow-reports-write'], { cwd: dir });
    assert.equal(allowed.status, 0, `stdout=${allowed.stdout}\nstderr=${allowed.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(allowedOut, 'utf8')).schemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);

    const allowedReport = path.join(dir, 'reports', 'm1', 'allowed-report.json');
    const allowedVerdict = path.join(dir, 'reports', 'm1', 'allowed-verdict.json');
    const allowedRep = runAssemble([
      ...baseArgs,
      '--report',
      '--out', allowedReport,
      '--verdict-out', allowedVerdict,
      '--allow-reports-write',
    ], { cwd: dir });
    assert.equal(allowedRep.status, 0, `stdout=${allowedRep.stdout}\nstderr=${allowedRep.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(allowedReport, 'utf8')).schemaVersion, M1_FORMAL_SCHEMA_VERSION);
    assert.equal(JSON.parse(fs.readFileSync(allowedVerdict, 'utf8')).formalPass, true);
    assert.deepEqual(
      listTree(path.join(dir, 'reports')).filter((p) => p.includes('m380-')),
      [],
      '拒绝用例不得留下任何 reports/ 文件',
    );
  });
});

// ---------------------------------------------------------------------------
// 11. CLI: Windows case-insensitive path guards (win32-only; skipped elsewhere)
// ---------------------------------------------------------------------------

test('m380: Windows 大小写不敏感路径不得绕过同目标/输入覆盖保护（win32-only）', { skip: process.platform !== 'win32' ? 'win32 case-insensitive filesystem test' : false }, (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const beforeTree = listTree(dir);

    const sameCaseOut = path.join(dir, 'out', 'Case.json');
    const sameCaseBundleOut = path.join(dir, 'out', 'case.json');
    const sameRes = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', sameCaseOut,
      '--bundle-out', sameCaseBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(sameRes.status, 2, `stdout=${sameRes.stdout}\nstderr=${sameRes.stderr}`);
    assert.equal(sameRes.stdout, '');
    assert.ok(sameRes.stderr.includes('同一文件'), sameRes.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '同目标（大小写变体）拒绝不得落盘/建目录');

    const verdictCaseOut = path.join(dir, 'out', 'Verdict.json');
    const verdictCaseVerdict = path.join(dir, 'out', 'verdict.JSON');
    const verdictSame = runAssemble([
      ...armArgsFromFiles(files),
      '--report',
      '--out', verdictCaseOut,
      '--verdict-out', verdictCaseVerdict,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(verdictSame.status, 2, `stdout=${verdictSame.stdout}\nstderr=${verdictSame.stderr}`);
    assert.equal(verdictSame.stdout, '');
    assert.ok(verdictSame.stderr.includes('同一文件'), verdictSame.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);

    const visualOriginal = fs.readFileSync(files.visual, 'utf8');
    const upperVisual = path.join(dir, 'VISUAL.JSON');
    assert.equal(fs.existsSync(upperVisual), true, '夹具：Windows 文件系统大小写不敏感');
    const overwriteVisual = runAssemble([
      ...armArgsFromFiles(files).map((token) => (token === files.visual ? upperVisual : token)),
      '--out', files.visual,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(overwriteVisual.status, 2, `stdout=${overwriteVisual.stdout}\nstderr=${overwriteVisual.stderr}`);
    assert.equal(overwriteVisual.stdout, '');
    assert.ok(overwriteVisual.stderr.includes('overwrite input'), overwriteVisual.stderr);
    assert.equal(fs.readFileSync(files.visual, 'utf8'), visualOriginal, '输入文件不得被大小写变体 --out 覆盖');

    const outerOriginal = fs.readFileSync(files.outerMeta, 'utf8');
    const upperOuter = path.join(dir, 'OUTERMETA.JSON');
    assert.equal(fs.existsSync(upperOuter), true, '夹具：Windows 文件系统大小写不敏感');
    const overwriteOuter = runAssemble([
      ...armArgsFromFiles(files).map((token) => (token === files.outerMeta ? upperOuter : token)),
      '--out', files.outerMeta,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(overwriteOuter.status, 2, `stdout=${overwriteOuter.stdout}\nstderr=${overwriteOuter.stderr}`);
    assert.equal(overwriteOuter.stdout, '');
    assert.ok(overwriteOuter.stderr.includes('overwrite input'), overwriteOuter.stderr);
    assert.equal(fs.readFileSync(files.outerMeta, 'utf8'), outerOriginal, 'outerMeta 输入不得被覆盖');

    const reportOut = path.join(dir, 'out', 'report.json');
    const bundleOutHitInput = runAssemble([
      ...armArgsFromFiles(files).map((token) => (token === files.visual ? upperVisual : token)),
      '--report',
      '--out', reportOut,
      '--bundle-out', files.visual,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(bundleOutHitInput.status, 2, `stdout=${bundleOutHitInput.stdout}\nstderr=${bundleOutHitInput.stderr}`);
    assert.equal(bundleOutHitInput.stdout, '');
    assert.ok(bundleOutHitInput.stderr.includes('overwrite input'), bundleOutHitInput.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '输入覆盖拒绝先于任何落盘');
    assert.equal(fs.readFileSync(files.visual, 'utf8'), visualOriginal);

    assert.deepEqual(listTree(dir), beforeTree, '不得产生任何文件或修改夹具');
  });
});

// ---------------------------------------------------------------------------
// 12. runCli exported function (in-process, real return codes)
// ---------------------------------------------------------------------------

test('m380: 导出函数 runCli 直接调用返回真实退出码并写 stdout/stderr（bundle 0 / report 0 / reject 1 / usage 2 / help 0）', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const makeIo = (extra = {}) => {
      const io = { out: '', err: '', cwd: dir, ...extra };
      io.stdout = { write(chunk) { io.out += chunk; } };
      io.stderr = { write(chunk) { io.err += chunk; } };
      return io;
    };

    const ioBundle = makeIo();
    const codeBundle = runCli([...armArgsFromFiles(files), '--generated-at', FIXED_GENERATED_AT], ioBundle);
    assert.equal(codeBundle, 0, ioBundle.err);
    assert.equal(JSON.parse(ioBundle.out).schemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
    assert.ok(ioBundle.err.includes('bundle: ok'));

    const ioReport = makeIo();
    const codeReport = runCli([...armArgsFromFiles(files), '--report', '--generated-at', FIXED_GENERATED_AT], ioReport);
    assert.equal(codeReport, 0, ioReport.err);
    assert.equal(JSON.parse(ioReport.out).schemaVersion, M1_FORMAL_SCHEMA_VERSION);
    assert.ok(ioReport.err.includes('verdict: formalPass=true gates=17/17 rejected=none'));

    const rejectFiles = writeFixtureFiles(dir, makeSources((inp) => {
      inp.coldMount = {
        frameMs: { max: 26, samples: [24, 26] },
        rowT: 23.4,
        wallToSettled: 45.6,
        syncMs: 5.1,
      };
    }), 'inprocess-reject-');
    const ioReject = makeIo();
    const codeReject = runCli([...armArgsFromFiles(rejectFiles), '--report', '--generated-at', FIXED_GENERATED_AT], ioReject);
    assert.equal(codeReject, 1, ioReject.err);
    assert.ok(ioReject.err.includes('verdict: formalPass=false'));

    const ioBad = makeIo();
    assert.equal(runCli(['--nope'], ioBad), 2);
    assert.ok(ioBad.err.includes('unknown argument --nope'));

    const ioHelp = makeIo();
    assert.equal(runCli(['--help'], ioHelp), 0);
    assert.ok(ioHelp.out.includes('usage: node tools/m1/assemble-m1-bundle.mjs'));
  });
});

test('m380: runCli 注入 evaluator 不一致 → exit 2 零落盘（evaluator-verdict-mismatch）；注入一致 evaluator → exit 0', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const makeIo = (extra = {}) => {
      const io = { out: '', err: '', cwd: dir, ...extra };
      io.stdout = { write(chunk) { io.out += chunk; } };
      io.stderr = { write(chunk) { io.err += chunk; } };
      return io;
    };
    const reportOut = path.join(dir, 'out', 'report.json');
    const verdictOut = path.join(dir, 'out', 'verdict.json');
    const bundleOut = path.join(dir, 'out', 'bundle.json');
    const args = [
      ...armArgsFromFiles(files),
      '--report',
      '--out', reportOut,
      '--verdict-out', verdictOut,
      '--bundle-out', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ];

    const mismatchIo = makeIo({
      evaluator: (report) => {
        const v = cloneJson(evaluateM1FormalGateReport(report));
        v.gates[0].status = 'fail';
        return v;
      },
    });
    const mismatchCode = runCli(args, mismatchIo);
    assert.equal(mismatchCode, 2, mismatchIo.err);
    assert.equal(mismatchIo.out, '');
    assert.ok(mismatchIo.err.includes('M1 evaluator cross-check rejected report'), mismatchIo.err);
    assert.ok(mismatchIo.err.includes('evaluator-verdict-mismatch'), mismatchIo.err);
    assert.ok(mismatchIo.err.includes('"stage": "evaluate"'), mismatchIo.err);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '交叉复核不一致不得创建输出目录/半成品');
    assert.deepEqual(JSON.parse(fs.readFileSync(files.visual, 'utf8')), sources.visual, '输入文件只读');

    const okIo = makeIo({ evaluator: (report) => evaluateM1FormalGateReport(report) });
    const okCode = runCli(args, okIo);
    assert.equal(okCode, 0, okIo.err);
    assert.ok(okIo.err.includes('verdict: formalPass=true gates=17/17 rejected=none'), okIo.err);
    assert.equal(JSON.parse(fs.readFileSync(reportOut, 'utf8')).schemaVersion, M1_FORMAL_SCHEMA_VERSION);
    assert.equal(JSON.parse(fs.readFileSync(verdictOut, 'utf8')).formalPass, true);
    assert.equal(JSON.parse(fs.readFileSync(bundleOut, 'utf8')).schemaVersion, M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'out')).filter((name) => name.includes('m380tmp')), []);
  });
});

// ---------------------------------------------------------------------------
// 13. Mutation teeth: control PASS vs mutated fixtures (exit 1 / exit 2)
// ---------------------------------------------------------------------------

test('m380: 变异验牙——基线 exit 0 对照下，多类篡改/红项分别 exit 1（honest reject）或 exit 2（fail-closed 拒绝）', (t) => {
  withTempDir(t, (dir) => {
    const controlFiles = writeFixtureFiles(dir, makeSources(), 'control-');
    const control = runAssemble([
      ...armArgsFromFiles(controlFiles),
      '--report',
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(control.status, 0, `stdout=${control.stdout}\nstderr=${control.stderr}`);
    assert.ok(control.stderr.includes('verdict: formalPass=true gates=17/17 rejected=none'), control.stderr);

    const exitTwoCases = [
      [
        'disclosure goldenKind dom-mirror',
        (inp) => { inp.disclosure.golden.goldenKind = 'dom-mirror'; },
        ['golden-kind-invalid', '"path": "disclosure.golden.goldenKind"'],
      ],
      [
        'vsChrome arm goldenKind dom-mirror',
        (inp) => { inp.visual.vsChrome.goldenKind = 'dom-mirror'; },
        ['golden-kind-invalid', '"path": "vsChrome.goldenKind"'],
      ],
      [
        'box arm environment chrome 140',
        (inp) => { inp.visual.box.environment.chrome.version = '140.0.7339.16'; },
        ['env-fingerprint-mismatch', '"path": "box.environment.chrome.version"'],
      ],
      [
        'manifest viewport 400x844 mismatch',
        (inp) => { inp.manifest.viewport.width = 400; },
        ['env-fingerprint-mismatch', '"path": "environment.viewport.width"'],
      ],
      [
        'glCounting threeExcluded false',
        (inp) => { inp.disclosure.glCounting.threeExcluded = false; },
        ['gl-three-not-excluded', '"path": "disclosure.glCounting.threeExcluded"'],
      ],
      [
        'scroll liveBackdrop drawMsMean null',
        (inp) => { inp.scroll.liveBackdrop.drawMsMean = null; },
        ['invalid-type', '"path": "scroll.liveBackdrop.drawMsMean"'],
      ],
      [
        'visualEvidence goldenKind missing',
        (inp) => {
          inp.visual = makeVisualEvidence();
          delete inp.visual.measurements.disclosure.golden.goldenKind;
        },
        ['golden-kind-missing', '"path": "visualEvidence.measurements.disclosure.golden.goldenKind"'],
      ],
      [
        'box arm snake_case per_dpr',
        (inp) => {
          inp.visual.box.per_dpr = inp.visual.box.perDpr;
          delete inp.visual.box.perDpr;
        },
        ['snake-case-alias', '"path": "box.per_dpr"'],
      ],
      [
        'box arm missing environment',
        (inp) => { delete inp.visual.box.environment; },
        ['missing-evidence', '"path": "box.environment"'],
      ],
      [
        'hudL1 kernelStep non-integer',
        (inp) => { inp.hudL1.kernelStep = 1.5; },
        ['invalid-value', '"path": "hudL1.kernelStep"'],
      ],
      [
        'evidenceLayers missing unverified',
        (inp) => { delete inp.evidenceLayers.unverified; },
        ['missing-field', '"path": "evidenceLayers.unverified"'],
      ],
    ];
    let i = 0;
    for (const [label, mutate, need] of exitTwoCases) {
      i += 1;
      const files = writeFixtureFiles(dir, makeSources(mutate), `case2-${i}-`);
      const outPath = path.join(dir, 'out', `case2-${i}.json`);
      const res = runAssemble([
        ...armArgsFromFiles(files),
        '--report',
        '--out', outPath,
        '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(res.status, 2, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      for (const needle of need) {
        assert.ok(res.stderr.includes(needle), `${label}: stderr 应含 ${needle}\n${res.stderr}`);
      }
      assert.equal(fs.existsSync(outPath), false, `${label}: 拒绝路径不得落盘`);
    }

    const setBothDpr = (arm, mutate) => {
      for (const dpr of ['1', '2']) mutate(arm.perDpr[dpr]);
    };
    const exitOneCases = [
      [
        'coldMount frameMs 26ms',
        (inp) => {
          inp.coldMount = {
            frameMs: { max: 26, samples: [24, 26] },
            rowT: 23.4,
            wallToSettled: 45.6,
            syncMs: 5.1,
          };
        },
        'cold-mount-frame-ms',
      ],
      ['hudL1 kernelStep 1', (inp) => { inp.hudL1.kernelStep = 1; }, 'hud-l1-kernel-step'],
      ['hudL1 measureText 1', (inp) => { inp.hudL1.measureText = 1; }, 'hud-l1-measure-text'],
      [
        'hudL1 slotJsMs 0.08ms',
        (inp) => {
          inp.hudL1.slotJsMs = { median: 0.08, max: 0.08, samples: [0.07, 0.08] };
        },
        'hud-l1-slot-js-ms',
      ],
      [
        'box maxBoxDelta 0.75px',
        (inp) => { setBothDpr(inp.visual.box, (e) => { e.maxBoxDelta = 0.75; }); },
        'box-max-delta',
      ],
      [
        'vsChrome paint 0.01',
        (inp) => { setBothDpr(inp.visual.vsChrome, (e) => { e.paint = 0.01; }); },
        'vs-chrome-paint',
      ],
      [
        'vsChrome inkMass 0.2',
        (inp) => { setBothDpr(inp.visual.vsChrome, (e) => { e.inkMass = 0.2; }); },
        'vs-chrome-ink-mass',
      ],
      [
        'vsChrome ink 0.6',
        (inp) => { setBothDpr(inp.visual.vsChrome, (e) => { e.ink = 0.6; }); },
        'vs-chrome-ink',
      ],
      [
        'irVsOld deltaGt4 1',
        (inp) => { setBothDpr(inp.visual.irVsOld, (e) => { e.deltaGt4 = 1; }); },
        'ir-vs-old-delta-gt4',
      ],
      [
        'irVsOld maxDelta 3',
        (inp) => { setBothDpr(inp.visual.irVsOld, (e) => { e.maxDelta = 3; }); },
        'ir-vs-old-max-delta',
      ],
      [
        'glDraw battleNoBackdrop 41',
        (inp) => { inp.glDraw.battleNoBackdrop = 41; },
        'gl-draw-battle-no-backdrop',
      ],
      [
        'glDraw battleTwoBackdrops 121',
        (inp) => { inp.glDraw.battleTwoBackdrops = 121; },
        'gl-draw-battle-two-backdrops',
      ],
      [
        'scroll liveBackdrop drawMsMean 2.5',
        (inp) => { inp.scroll.liveBackdrop.drawMsMean = 2.5; },
        'scroll-draw-ms-live-backdrop',
      ],
      [
        'scroll prebakedBackdrop drawMsMean 1.2',
        (inp) => { inp.scroll.prebakedBackdrop.drawMsMean = 1.2; },
        'scroll-draw-ms-prebaked-backdrop',
      ],
    ];
    let j = 0;
    for (const [label, mutate, gateId] of exitOneCases) {
      j += 1;
      const files = writeFixtureFiles(dir, makeSources(mutate), `case1-${j}-`);
      const outPath = path.join(dir, 'out', `case1-${j}.json`);
      const res = runAssemble([
        ...armArgsFromFiles(files),
        '--report',
        '--out', outPath,
        '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(res.status, 1, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.ok(res.stderr.includes('verdict: formalPass=false'), `${label}: ${res.stderr}`);
      assert.ok(res.stderr.includes('rejected=gate-failed'), `${label}: ${res.stderr}`);
      const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(validateM1ReportSchema(report).ok, true, `${label}: schema 必须合法`);
      const evaluation = evaluateM1FormalGateReport(report);
      assert.equal(evaluation.formalPass, false, `${label}: evaluator 必须 REJECT`);
      const gateFailed = evaluation.rejectedReasons.find((r) => r.code === 'gate-failed');
      assert.ok(gateFailed && gateFailed.failedGateIds.includes(gateId), `${label}: failedGateIds 应含 ${gateId}`);
    }
  });
});
