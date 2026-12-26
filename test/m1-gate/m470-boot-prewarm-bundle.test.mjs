// M470 tests: M1 formal bundle/report assembly carries and validates M443
// disclosure.bootPrewarm (audit-m1-boot-prewarm-disclosure/1, docs/06 §2.4.3 /
// ADR-025) fail-closed, and report/verdict/summary surface bootPrewarmMs.
//
// Pure Node, synthetic fixtures only (no browser, no real reports/ writes, no
// real .team locks; temp team dirs in os.tmpdir() with ownership-rename release).
// Synthetic numbers are fixture values only; never measured evidence.
//
// Schema extension is optional: legacy 4-key disclosures stay valid; once
// disclosure.bootPrewarm is present it must be a verified measured disclosure
// with all five timing items, negative verification zeros and gate-boundary
// flags, otherwise assembly/producer/schema/evaluator reject without fabricating 0.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_BOOT_PREWARM,
  M1_FORMAL_BOOT_PREWARM_BOUNDARY,
  M1_FORMAL_BOOT_PREWARM_ERROR_CODES,
  M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  M1_FORMAL_BOOT_PREWARM_ITEMS,
  M1_FORMAL_BOOT_PREWARM_KIND,
  M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS,
  M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION,
  M1_FORMAL_BOOT_PREWARM_TIMING_KEYS,
  M1_FORMAL_BOOT_PREWARM_TOOL,
  M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS,
  M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS,
  summarizeM1BootPrewarmDisclosure,
  validateM1BootPrewarmDisclosure,
} from '../../tools/m1/boot-prewarm-disclosure.mjs';
import {
  ENGINE_BOOT_PREWARM_ALLOWED_IDS,
  ENGINE_BOOT_PREWARM_FORBIDDEN_IDS,
} from '../../tools/mountir/boot-prewarm-manifest.mjs';
import {
  M1_BOOT_PREWARM_BOUNDARY,
  M1_BOOT_PREWARM_ITEMS,
  M1_BOOT_PREWARM_KIND,
  M1_BOOT_PREWARM_NEGATIVE_KEYS,
  M1_BOOT_PREWARM_SCHEMA_VERSION,
  M1_BOOT_PREWARM_TIMING_KEYS,
  M1_BOOT_PREWARM_TOOL,
  buildM1BootPrewarmDisclosure,
} from '../../tools/m1/formal-window-run.mjs';
import { assembleM1FormalMeasurementBundle } from '../../tools/m1/formal-bundle-assembly.mjs';
import {
  assembleM1Bundle,
  verdictFingerprint,
  verdictFingerprintsMatch,
} from '../../tools/m1/assemble-m1-bundle.mjs';
import {
  M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  produceM1FormalGateReport,
} from '../../tools/m1/formal-gate-producer.mjs';
import {
  M1_FORMAL_VERIFIED_FIELDS,
  validateM1ReportSchema,
} from '../../tools/m1/formal-gate-schema.mjs';
import {
  evaluateM1FormalGateReport,
  renderM1FormalVerdictMarkdown,
} from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  runM1FormalWindowLaunch,
} from '../../tools/m1/formal-window-launch.mjs';
import {
  FIXED_GENERATED_AT,
  assertDeepFrozen,
  cloneJson,
  makeFakeCallbacks,
  makeOutcomeFacts,
  makeRunnerDeps,
  makeSpyFs,
  makeTempTeam,
  makeTrackedDrivers,
  makeVirtualClock,
  releasedLockFiles,
} from './m421-helpers.mjs';
import {
  cloneBundle,
  deepFreeze,
  deletePath,
  makeFormalEnvManifest,
  makeGoodReport,
  makeValidMeasurementBundle,
  makeValidOuterMeta,
  setPath,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const TOOL_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'boot-prewarm-disclosure.mjs');
const MANIFEST_PATH = path.join(AUDIT_DIR, 'tools', 'mountir', 'boot-prewarm-manifest.mjs');
const TOKEN = 'm470-boot-token-0123456789abcdef01234567';

function makeBootPrewarmInput(overrides = {}) {
  return {
    bootPrewarmMs: 12.5,
    moduleLoadMs: 4.5,
    wasmLayoutMs: 1.25,
    wasmFontMs: 2,
    kernelEmptyStepMs: 3.75,
    webglShaderMs: 1,
    templateLevelWarmupPoints: 0,
    wasmInstantiateCallsDuringMountIR: 0,
    templateDataTouched: false,
    templatesCompiled: 0,
    glyphAtlasBuilt: false,
    includedIn20msGate: false,
    countedInColdMountSyncMs: false,
    completedBeforeFirstMount: true,
    clock: 'injected',
    ...overrides,
  };
}

function makeM430ShapedBootPrewarm() {
  return {
    ok: true,
    bootPrewarmMs: 12.5,
    timingsMs: {
      moduleLoadMs: 4.5,
      wasmLayoutMs: 1.25,
      wasmFontMs: 2,
      kernelEmptyStepMs: 3.75,
      webglShaderMs: 1,
    },
    negativeVerification: {
      templateLevelWarmupPoints: 0,
      wasmInstantiateCallsDuringMountIR: 0,
      templateDataTouched: false,
      templatesCompiled: 0,
      glyphAtlasBuilt: false,
    },
    boundary: {
      templateDataTouched: false,
      templatesCompiled: 0,
      templateLayoutPerformed: false,
      templateDrawPerformed: false,
      glyphAtlasBuilt: false,
      includedIn20msGate: false,
      countedInColdMountSyncMs: false,
      completedBeforeFirstMount: true,
    },
    clock: 'injected',
  };
}

function makeLegacyMountirBootPrewarm({ measured = true } = {}) {
  return {
    schema: 'mountir-boot-prewarm-disclosure/1',
    stage: 'engine-level-boot-prewarm',
    measured,
    evidenceCompleteAll: measured,
    includedIn20msGate: false,
    excludedFrom20msGate: true,
    countedInColdMountSyncMs: false,
    countedInColdMountFrameMs: false,
    coldMountGateTimingStart: 'mountIR-invocation',
    coldMountFrameMsRule: 'conservative max(raw rAF frameMs samples, reported per-DPR peak, cold syncMs max over DPR1/DPR2)',
    coldMountFrameMsStillConservativeMax: true,
    boundary: 'Engine-level boot prewarm is allowed and disclosed separately; it is NOT counted toward the M1 cold-mount <=20ms gate.',
    allowed: [...ENGINE_BOOT_PREWARM_ALLOWED_IDS],
    forbidden: [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS],
    performed: measured ? ['module-load', 'wasm-compile'] : [],
    forbiddenPerformed: [],
    bootPrewarmMs: measured ? 412.5 : null,
    bootPrewarmMsPerDpr: measured ? { 1: 412.5, 2: 368.25 } : { 1: null, 2: null },
    perDpr: measured
      ? {
        1: {
          bootPrewarmMs: 412.5,
          stageTimingsMs: { moduleLoad: 1 },
          performed: ['module-load'],
          skipped: [],
          kernelMode: 'own-rust',
          evidenceComplete: true,
          evidence: {},
          boundaryViolations: [],
        },
        2: {
          bootPrewarmMs: 368.25,
          stageTimingsMs: { moduleLoad: 0.9 },
          performed: ['wasm-compile'],
          skipped: [],
          kernelMode: 'own-rust',
          evidenceComplete: true,
          evidence: {},
          boundaryViolations: [],
        },
      }
      : { 1: null, 2: null },
    gate: { includedIn20msGate: false, countedInColdMountSyncMs: false, countedInColdMountFrameMs: false },
  };
}

function makeCanonicalBootPrewarm(source = 'option', overrides = {}) {
  return buildM1BootPrewarmDisclosure(makeBootPrewarmInput(overrides), { source });
}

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

function makeM347Input(mutator) {
  const b = makeValidMeasurementBundle();
  const arms = makeRawVisualArms();
  const input = {
    outerMeta: makeValidOuterMeta(),
    generatedAt: FIXED_GENERATED_AT,
    manifest: makeFormalEnvManifest(),
    box: arms.box,
    vsChrome: arms.vsChrome,
    irVsOld: arms.irVsOld,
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

function makeBootBundle(mutator) {
  return cloneBundle((b) => {
    b.disclosure.bootPrewarm = cloneJson(makeCanonicalBootPrewarm('option'));
    if (typeof mutator === 'function') mutator(b);
  });
}

function makeBootReport(mutator) {
  const report = structuredClone(makeGoodReport());
  report.disclosure.bootPrewarm = cloneJson(makeCanonicalBootPrewarm('option'));
  if (typeof mutator === 'function') mutator(report);
  return report;
}

function produceWith(bundle, extra = {}) {
  return produceM1FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle,
    generatedAt: FIXED_GENERATED_AT,
    ...extra,
  });
}

function hasError(errors, code, pathPrefix) {
  return errors.some((e) => e.code === code && (pathPrefix === undefined || e.path === pathPrefix || e.path.startsWith(pathPrefix)));
}

function makeLockRuntime() {
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs();
  return {
    clock,
    spyFs,
    fsCalls: calls,
    lock: {
      fs: spyFs,
      now: clock.now,
      sleep: clock.sleep,
      token: TOKEN,
      pid: 4321,
      healthPollMs: 0,
      drainPollMs: 10000,
      drainMaxMs: 20000,
      setTimeout: () => 1,
      clearTimeout: () => {},
    },
  };
}

// ---------------------------------------------------------------------------
// 1. constants + browser-safe source hygiene + M443 contract parity
// ---------------------------------------------------------------------------

test('m470 constants/source hygiene: browser-safe module parity with M443 schema/timing/negative/boundary contract', () => {
  const src = fs.readFileSync(TOOL_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'boot-prewarm-disclosure.mjs must be LF-only');
  assert.equal(/\bfrom\s+['"]node:/.test(src), false, 'bundle/report 侧模块必须 browser-safe，不得导入 node:*');
  assert.equal(/\bimport\s*\(/.test(src), false, '不得动态 import');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|child_process|writeFileSync|mkdirSync/.test(src), false, '纯校验模块不得启动浏览器/写盘');
  assert.ok(src.includes('validateM1BootPrewarmDisclosure'));
  assert.ok(src.includes('summarizeM1BootPrewarmDisclosure'));
  assert.ok(
    src.includes("from '../mountir/boot-prewarm-manifest.mjs'"),
    'legacy M252 清单校验必须直接绑定 tools/mountir/boot-prewarm-manifest.mjs 单一事实源',
  );
  const manifestSrc = fs.readFileSync(MANIFEST_PATH, 'utf8');
  assert.equal(/\bimport\s/.test(manifestSrc), false, 'M252 manifest 必须保持零 import（browser-safe 共享清单）');
  assert.equal(/\brequire\s*\(/.test(manifestSrc), false);
  assert.deepEqual([...M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS], [...ENGINE_BOOT_PREWARM_ALLOWED_IDS]);
  assert.deepEqual([...M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS], [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS]);
  assert.equal(M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS.some((id) => M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS.includes(id)), false, 'M252 允许/禁止清单必须互斥');
  assert.ok(M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS.length > 0);
  assert.ok(M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS.includes('glyph-atlas-rasterize'));
  assert.equal(M1_FORMAL_BOOT_PREWARM.legacyAllowedIds, M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS);
  assert.equal(M1_FORMAL_BOOT_PREWARM.legacyForbiddenIds, M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS);

  assert.equal(M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH, 'disclosure.bootPrewarm');
  assert.equal(M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION, 'audit-m1-boot-prewarm-disclosure/1');
  assert.equal(M1_FORMAL_BOOT_PREWARM_KIND, 'audit-m1-boot-prewarm-disclosure');
  assert.equal(M1_FORMAL_BOOT_PREWARM_TOOL, 'audit-m1-boot-prewarm');
  assert.equal(M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION, M1_BOOT_PREWARM_SCHEMA_VERSION);
  assert.equal(M1_FORMAL_BOOT_PREWARM_KIND, M1_BOOT_PREWARM_KIND);
  assert.equal(M1_FORMAL_BOOT_PREWARM_TOOL, M1_BOOT_PREWARM_TOOL);
  assert.deepEqual([...M1_FORMAL_BOOT_PREWARM_TIMING_KEYS], [...M1_BOOT_PREWARM_TIMING_KEYS]);
  assert.deepEqual([...M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS], [...M1_BOOT_PREWARM_NEGATIVE_KEYS]);
  assert.deepEqual(cloneJson(M1_FORMAL_BOOT_PREWARM_ITEMS), cloneJson(M1_BOOT_PREWARM_ITEMS));
  assert.deepEqual(cloneJson(M1_FORMAL_BOOT_PREWARM_BOUNDARY), cloneJson(M1_BOOT_PREWARM_BOUNDARY));
  assert.equal(M1_FORMAL_BOOT_PREWARM_BOUNDARY.includedIn20msGate, false);
  assert.equal(M1_FORMAL_BOOT_PREWARM_BOUNDARY.countedInColdMountSyncMs, false);
  assert.equal(M1_FORMAL_BOOT_PREWARM_BOUNDARY.completedBeforeFirstMount, true);
  assert.ok(Object.isFrozen(M1_FORMAL_BOOT_PREWARM));
  assert.ok(Object.isFrozen(M1_FORMAL_BOOT_PREWARM_TIMING_KEYS));
  assert.ok(Object.isFrozen(M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS));
  assert.equal(M1_FORMAL_BOOT_PREWARM.errorCodes.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN);
});

// ---------------------------------------------------------------------------
// 2. validator: canonical passthrough / raw normalization / no fabrication
// ---------------------------------------------------------------------------

test('m470 validator: canonical M443 output passes value-for-value; flat and M430 raw normalize to M443 canonical; summary keeps truth', () => {
  const rawFlat = makeBootPrewarmInput();
  const canonical = buildM1BootPrewarmDisclosure(rawFlat, { source: 'option' });
  const canonicalSnapshot = JSON.stringify(canonical);

  const fromCanonical = validateM1BootPrewarmDisclosure(canonical, { basePath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH, source: 'ignored-for-preserved' });
  assert.equal(fromCanonical.ok, true, JSON.stringify(fromCanonical.errors));
  assert.deepEqual(fromCanonical.errors, []);
  assert.deepEqual(fromCanonical.value, canonical, 'canonical 已实测披露必须真值逐字段传递');
  assert.notEqual(fromCanonical.value, canonical, '返回独立副本，不得共享引用');
  assert.equal(JSON.stringify(canonical), canonicalSnapshot, 'validator 不得修改输入');

  const fromFlat = validateM1BootPrewarmDisclosure(rawFlat, { source: 'option' });
  assert.equal(fromFlat.ok, true, JSON.stringify(fromFlat.errors));
  assert.deepEqual(fromFlat.value, canonical, 'flat raw 归一化结果必须与 M443 builder 逐字段一致');

  const rawM430 = makeM430ShapedBootPrewarm();
  const builtM430 = buildM1BootPrewarmDisclosure(rawM430, { source: 'm430' });
  const fromM430 = validateM1BootPrewarmDisclosure(rawM430, { source: 'm430' });
  assert.equal(fromM430.ok, true, JSON.stringify(fromM430.errors));
  assert.deepEqual(fromM430.value, builtM430, 'M430-shaped raw 归一化结果必须与 M443 builder 一致');

  const summary = summarizeM1BootPrewarmDisclosure(canonical);
  assert.equal(summary.measured, true);
  assert.equal(summary.source, 'option');
  assert.equal(summary.bootPrewarmMs, 12.5);
  assert.deepEqual(summary.timingsMs, {
    moduleLoadMs: 4.5,
    wasmLayoutMs: 1.25,
    wasmFontMs: 2,
    kernelEmptyStepMs: 3.75,
    webglShaderMs: 1,
  });
  assert.equal(summary.templateLevelWarmupPoints, 0);
  assert.equal(summary.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(summary.templateDataTouched, false);
  assert.equal(summary.templatesCompiled, 0);
  assert.equal(summary.glyphAtlasBuilt, false);
  assert.equal(summary.includedIn20msGate, false);
  assert.equal(summary.countedInColdMountSyncMs, false);
  assert.equal(summary.completedBeforeFirstMount, true);
  assert.equal(summarizeM1BootPrewarmDisclosure(null), null);
});

test('m470 validator fail-closed: missing/null/unmeasured rejected with value null (no fabricated 0)', () => {
  for (const input of [undefined, null]) {
    const res = validateM1BootPrewarmDisclosure(input);
    assert.equal(res.ok, false);
    assert.equal(res.value, null);
    assert.ok(hasError(res.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING, 'disclosure.bootPrewarm'));
  }
  for (const input of ['x', 42, [], true]) {
    const res = validateM1BootPrewarmDisclosure(input);
    assert.equal(res.ok, false);
    assert.equal(res.value, null);
    assert.ok(hasError(res.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'disclosure.bootPrewarm'));
  }
  const unmeasured = buildM1BootPrewarmDisclosure(undefined, { source: 'none' });
  assert.equal(unmeasured.status, 'unmeasured');
  const res = validateM1BootPrewarmDisclosure(unmeasured);
  assert.equal(res.ok, false);
  assert.equal(res.value, null, 'unmeasured 披露不得被当作正式实测值');
  assert.ok(hasError(res.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm'));
  assert.ok(hasError(res.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.timingsMs.moduleLoadMs'), JSON.stringify(res.errors));
  assert.ok(hasError(res.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'), JSON.stringify(res.errors));
});

// ---------------------------------------------------------------------------
// 3. validator: tampered negatives / gate boundary / items / canonical markers
// ---------------------------------------------------------------------------

test('m470 validator negatives have teeth: missing items, tampered negative verification, gate inclusion, items/markers', () => {
  const cases = [
    ['delete timingsMs.wasmFontMs', (d) => { delete d.timingsMs.wasmFontMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.timingsMs.wasmFontMs'],
    ['delete bootPrewarmMs', (d) => { delete d.bootPrewarmMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'],
    ['delete templateLevelWarmupPoints', (d) => { delete d.negativeVerification.templateLevelWarmupPoints; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'],
    ['delete wasmInstantiateCallsDuringMountIR', (d) => { delete d.negativeVerification.wasmInstantiateCallsDuringMountIR; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR'],
    ['templateLevelWarmupPoints=1', (d) => { d.negativeVerification.templateLevelWarmupPoints = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'],
    ['wasmInstantiateCallsDuringMountIR=3', (d) => { d.negativeVerification.wasmInstantiateCallsDuringMountIR = 3; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR'],
    ['templateDataTouched=true', (d) => { d.negativeVerification.templateDataTouched = true; d.boundary.templateDataTouched = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'disclosure.bootPrewarm.negativeVerification.templateDataTouched'],
    ['templatesCompiled=1', (d) => { d.negativeVerification.templatesCompiled = 1; d.boundary.templatesCompiled = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'disclosure.bootPrewarm.negativeVerification.templatesCompiled'],
    ['glyphAtlasBuilt=true', (d) => { d.negativeVerification.glyphAtlasBuilt = true; d.boundary.glyphAtlasBuilt = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'disclosure.bootPrewarm.negativeVerification.glyphAtlasBuilt'],
    ['templateLayoutPerformed=true', (d) => { d.negativeVerification.templateLayoutPerformed = true; d.boundary.templateLayoutPerformed = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'disclosure.bootPrewarm.negativeVerification.templateLayoutPerformed'],
    ['includedIn20msGate=true (top+boundary)', (d) => { d.includedIn20msGate = true; d.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'disclosure.bootPrewarm.boundary.includedIn20msGate'],
    ['countedInColdMountSyncMs=true', (d) => { d.countedInColdMountSyncMs = true; d.boundary.countedInColdMountSyncMs = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'disclosure.bootPrewarm.boundary.countedInColdMountSyncMs'],
    ['completedBeforeFirstMount=false', (d) => { d.boundary.completedBeforeFirstMount = false; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'disclosure.bootPrewarm.boundary.completedBeforeFirstMount'],
    ['boundary only includedIn20msGate=true (conflict)', (d) => { d.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.boundary.includedIn20msGate'],
    ['status=unmeasured', (d) => { d.status = 'unmeasured'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm.status'],
    ['measured=false', (d) => { d.measured = false; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm.measured'],
    ['verified=false', (d) => { d.verified = false; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm.verified'],
    ['schemaVersion wrong', (d) => { d.schemaVersion = 'audit-m1-boot-prewarm-disclosure/2'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'disclosure.bootPrewarm.schemaVersion'],
    ['kind wrong', (d) => { d.kind = 'not-boot-prewarm'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'disclosure.bootPrewarm.kind'],
    ['tool wrong', (d) => { d.tool = 'not-boot-prewarm'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'disclosure.bootPrewarm.tool'],
    ['items[0].ms tampered', (d) => { d.items[0].ms = 99; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.items[0].ms'],
    ['items missing wasmLayoutMs', (d) => { d.items = d.items.filter((item) => item.msKey !== 'wasmLayoutMs'); }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.items'],
    ['boundary.scope wrong', (d) => { d.boundary.scope = 'template-prewarm'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.boundary.scope'],
    ['negativeVerification.verified=false', (d) => { d.negativeVerification.verified = false; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'disclosure.bootPrewarm.negativeVerification.verified'],
    ['errors non-empty', (d) => { d.errors = [{ code: 'x' }]; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'disclosure.bootPrewarm.errors'],
    ['missing non-empty', (d) => { d.missing = ['wasmLayoutMs']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm.missing'],
  ];
  for (const [label, mutate, expectedCode, expectedPath] of cases) {
    const disclosure = cloneJson(makeCanonicalBootPrewarm());
    mutate(disclosure);
    const res = validateM1BootPrewarmDisclosure(disclosure);
    assert.equal(res.ok, false, `${label}: must fail closed`);
    assert.equal(res.value, null, `${label}: 失败不得产出披露值`);
    assert.ok(
      res.errors.some((e) => e.code === expectedCode && e.path === expectedPath),
      `${label}: expected ${expectedCode}@${expectedPath}, got ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }

  // bad value types & NaN/Infinity -> INVALID_ITEM, no fabrication
  for (const bad of ['12.5', -0.5, Number.NaN, Number.POSITIVE_INFINITY, true, {}, []]) {
    const res = validateM1BootPrewarmDisclosure(makeCanonicalBootPrewarm('option', { bootPrewarmMs: bad }));
    assert.equal(res.ok, false, `bootPrewarmMs=${String(bad)} must fail`);
    assert.ok(hasError(res.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'), JSON.stringify(res.errors));
  }
  // flat/nested timing & negative conflicts
  const conflictTiming = makeBootPrewarmInput({ timingsMs: { moduleLoadMs: 9, wasmLayoutMs: 1.25, wasmFontMs: 2, kernelEmptyStepMs: 3.75, webglShaderMs: 1 } });
  const conflictRes = validateM1BootPrewarmDisclosure(conflictTiming, { source: 'option' });
  assert.equal(conflictRes.ok, false);
  assert.ok(hasError(conflictRes.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.timingsMs.moduleLoadMs'));
  const conflictNeg = makeBootPrewarmInput({ negativeVerification: { ...makeM430ShapedBootPrewarm().negativeVerification, templateLevelWarmupPoints: 2 } });
  const conflictNegRes = validateM1BootPrewarmDisclosure(conflictNeg, { source: 'option' });
  assert.equal(conflictNegRes.ok, false);
  assert.ok(hasError(conflictNegRes.errors, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'));
  // number-only object (only bootPrewarmMs): fail-closed missing all five items
  const numberOnly = validateM1BootPrewarmDisclosure({ bootPrewarmMs: 9.5 });
  assert.equal(numberOnly.ok, false);
  for (const key of M1_FORMAL_BOOT_PREWARM_TIMING_KEYS) {
    assert.ok(numberOnly.errors.some((e) => e.code === M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM && e.path === `disclosure.bootPrewarm.timingsMs.${key}`), key);
  }
});

// ---------------------------------------------------------------------------
// 3b. legacy M252 mountir disclosure compatibility (existing reports/tests)
// ---------------------------------------------------------------------------

test('m470 legacy M252 mountir disclosure compatibility: accepted with gate boundary, never fabricates M443 fields; tampered legacy rejected', () => {
  for (const measured of [true, false]) {
    const legacy = makeLegacyMountirBootPrewarm({ measured });
    const res = validateM1BootPrewarmDisclosure(cloneJson(legacy));
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(res.value, legacy, 'legacy shape 必须真值保留，不得转成/伪造 M443 分项');

    const report = structuredClone(makeGoodReport());
    report.disclosure.bootPrewarm = cloneJson(legacy);
    const schema = validateM1ReportSchema(report);
    assert.equal(schema.ok, true, JSON.stringify(schema.errors));
    const verdict = evaluateM1FormalGateReport(report);
    assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
    assert.equal(verdict.summary.bootPrewarmMeasured, measured);
    assert.equal(verdict.summary.bootPrewarmMs, measured ? 412.5 : null);
    assert.equal(verdict.summary.templateLevelWarmupPoints, null, 'M252 legacy 无 M443 负向核验字段，不得伪造 0');
    assert.equal(verdict.summary.wasmInstantiateCallsDuringMountIR, null);
    assert.equal(verdict.summary.bootPrewarmIncludedIn20msGate, false);
    assert.deepEqual(verdict.summary.bootPrewarm.timingsMs, {
      moduleLoadMs: null,
      wasmLayoutMs: null,
      wasmFontMs: null,
      kernelEmptyStepMs: null,
      webglShaderMs: null,
    });
  }

  const legacy = makeLegacyMountirBootPrewarm({ measured: true });
  const bundle = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
    inp.disclosure.bootPrewarm = cloneJson(legacy);
  }));
  assert.equal(bundle.ok, true, JSON.stringify(bundle.errors));
  assert.deepEqual(bundle.bundle.disclosure.bootPrewarm, legacy);
  const produced = produceWith(cloneBundle((b) => { b.disclosure.bootPrewarm = cloneJson(legacy); }));
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.deepEqual(produced.report.disclosure.bootPrewarm, legacy);
  assert.equal(produced.verdict.summary.bootPrewarmMeasured, true);
  assert.equal(produced.verdict.summary.bootPrewarmMs, 412.5);

  const cases = [
    ['includedIn20msGate=true', (d) => { d.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'includedIn20msGate'],
    ['excludedFrom20msGate=false', (d) => { d.excludedFrom20msGate = false; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'excludedFrom20msGate'],
    ['bootPrewarmMs mismatch with perDpr max', (d) => { d.bootPrewarmMs = 99; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'bootPrewarmMs'],
    ['forbiddenPerformed non-empty', (d) => { d.forbiddenPerformed = ['glyph-atlas-rasterize']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'forbiddenPerformed'],
    ['performed contains forbidden id', (d) => { d.performed = ['glyph-atlas-rasterize']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'performed'],
    ['perDpr boundaryViolations non-empty', (d) => { d.perDpr['1'].boundaryViolations = ['target template compile at boot']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'perDpr.1.boundaryViolations'],
    ['schema wrong', (d) => { d.schema = 'mountir-boot-prewarm-disclosure/2'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'schema'],
    ['measured=false with fabricated ms', (d) => { d.measured = false; d.perDpr = { 1: null, 2: null }; d.bootPrewarmMsPerDpr = { 1: null, 2: null }; d.bootPrewarmMs = 12; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'bootPrewarmMs'],
  ];
  for (const [label, mutate, expectedCode, expectedSuffix] of cases) {
    const disclosure = cloneJson(legacy);
    mutate(disclosure);
    const res = validateM1BootPrewarmDisclosure(disclosure);
    assert.equal(res.ok, false, `${label}: legacy tamper must fail closed`);
    assert.equal(res.value, null, `${label}: failure must not emit a disclosure value`);
    assert.ok(
      res.errors.some((e) => e.code === expectedCode && e.path === `disclosure.bootPrewarm.${expectedSuffix}`),
      `${label}: expected ${expectedCode}@disclosure.bootPrewarm.${expectedSuffix}, got ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3c. legacy M252 tampered allow/forbid manifests fail closed at every layer
// ---------------------------------------------------------------------------

test('m470 legacy M252 tampered allow/forbid manifests fail closed: omitted/self-declared lists, forbidden or non-canonical performed, measured=false performed', () => {
  const suffix = (pathTail) => `disclosure.bootPrewarm.${pathTail}`;
  const tamperCases = [
    ['allowed omitted with forbidden performed', (d) => { delete d.allowed; d.performed = ['mount-tree-target-template']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'allowed'],
    ['forbidden omitted', (d) => { delete d.forbidden; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'forbidden'],
    ['forbidden emptied', (d) => { d.forbidden = []; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'forbidden'],
    ['allowed self-declared forbidden-only list (reviewer proof)', (d) => { d.allowed = ['glyph-atlas-rasterize', 'mount-tree-target-template']; d.forbidden = []; d.performed = ['glyph-atlas-rasterize', 'mount-tree-target-template']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'allowed'],
    ['allowed incomplete (missing canonical allowed ids)', (d) => { d.allowed = ['module-load', 'wasm-compile']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'allowed'],
    ['allowed widened with forbidden id and performed uses it', (d) => { d.allowed = [...ENGINE_BOOT_PREWARM_ALLOWED_IDS, 'mount-tree-target-template']; d.performed = ['mount-tree-target-template']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'performed'],
    ['performed forbidden id with canonical manifests', (d) => { d.performed = ['mount-tree-target-template']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'performed'],
    ['performed non-canonical id wasm-layout', (d) => { d.performed = ['wasm-layout']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'performed'],
    ['performed omitted', (d) => { delete d.performed; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'performed'],
    ['perDpr.1.performed forbidden id', (d) => { d.perDpr['1'].performed = ['mount-tree-target-template']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'perDpr.1.performed'],
    ['perDpr.2.performed non-canonical id', (d) => { d.perDpr['2'].performed = ['wasm-layout']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'perDpr.2.performed'],
    ['perDpr.2.performed omitted', (d) => { delete d.perDpr['2'].performed; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'perDpr.2.performed'],
    ['measured=false with performed non-empty', (d) => { d.measured = false; d.bootPrewarmMs = null; d.bootPrewarmMsPerDpr = { 1: null, 2: null }; d.perDpr = { 1: null, 2: null }; d.performed = ['module-load']; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'performed'],
    ['measured=false with perDpr.1.performed non-empty', (d) => { d.measured = false; d.bootPrewarmMs = null; d.bootPrewarmMsPerDpr = { 1: null, 2: null }; d.performed = []; d.perDpr = { 1: { bootPrewarmMs: null, performed: ['module-load'], boundaryViolations: [] }, 2: null }; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'perDpr.1.performed'],
    ['allowed non-array', (d) => { d.allowed = 'module-load'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'allowed'],
    ['forbidden non-array', (d) => { d.forbidden = 'mount-tree-target-template'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'forbidden'],
  ];

  for (const [label, mutate, expectedCode, expectedTail] of tamperCases) {
    const disclosure = cloneJson(makeLegacyMountirBootPrewarm({ measured: true }));
    mutate(disclosure);
    const res = validateM1BootPrewarmDisclosure(disclosure);
    assert.equal(res.ok, false, `${label}: legacy tamper must fail closed at validator`);
    assert.equal(res.value, null, `${label}: failure must not emit a disclosure value`);
    assert.ok(
      hasError(res.errors, expectedCode, suffix(expectedTail)),
      `${label}: validator expected ${expectedCode}@${suffix(expectedTail)}, got ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );

    const report = structuredClone(makeGoodReport());
    const reportDisclosure = cloneJson(makeLegacyMountirBootPrewarm({ measured: true }));
    mutate(reportDisclosure);
    report.disclosure.bootPrewarm = reportDisclosure;

    const schema = validateM1ReportSchema(report);
    assert.equal(schema.ok, false, `${label}: schema must reject tampered legacy disclosure`);
    assert.ok(
      hasError(schema.errors, expectedCode, suffix(expectedTail)),
      `${label}: schema expected ${expectedCode}@${suffix(expectedTail)}, got ${JSON.stringify(schema.errors.map((e) => `${e.code}@${e.path}`))}`,
    );

    const badVerdict = evaluateM1FormalGateReport(report);
    assert.equal(badVerdict.summary.overallPass, true, `${label}: 硬门引擎本身不应被 bootPrewarm 披露校验改动`);
    assert.equal(badVerdict.schema.ok, false, `${label}: evaluator schema must reject`);
    assert.equal(badVerdict.formalPass, false, `${label}: tampered legacy disclosure must not formally pass`);
    assert.equal(badVerdict.accepted, false, label);
    const codes = badVerdict.rejectedReasons.map((reason) => reason.code);
    assert.ok(codes.includes('schema-invalid'), `${label}: ${codes.join(',')}`);
    assert.ok(codes.includes('boot-prewarm-invalid'), `${label}: ${codes.join(',')}`);
    assert.ok(
      badVerdict.schema.errors.some((e) => e.code === expectedCode && e.path === suffix(expectedTail)),
      `${label}: evaluator schema code ${expectedCode}@${suffix(expectedTail)}`,
    );
    assert.equal(badVerdict.summary.bootPrewarmMeasured, false, `${label}: 不得伪造成已测`);
    assert.equal(badVerdict.summary.bootPrewarmMs, null, `${label}: 不得伪造 bootPrewarmMs`);
    assert.equal(badVerdict.summary.templateLevelWarmupPoints, null, `${label}: 不得伪造负向核验 0`);
    assert.equal(badVerdict.summary.wasmInstantiateCallsDuringMountIR, null, `${label}: 不得伪造负向核验 0`);
    assert.equal(badVerdict.summary.bootPrewarm, null, `${label}: 非法 legacy 披露不得进入摘要`);
    assert.ok(badVerdict.summaryMarkdown.includes('REJECT'), `${label}: markdown must reject`);
    assert.ok(badVerdict.summaryMarkdown.includes('boot-prewarm-invalid'), `${label}: markdown must surface boot-prewarm-invalid`);

    const assembled = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
      const legacy = cloneJson(makeLegacyMountirBootPrewarm({ measured: true }));
      mutate(legacy);
      inp.disclosure.bootPrewarm = legacy;
    }));
    assert.equal(assembled.ok, false, `${label}: bundle assembly must reject tampered legacy disclosure`);
    assert.equal(assembled.bundle, null, `${label}: bundle must be null`);
    assert.ok(
      hasError(assembled.errors, expectedCode, suffix(expectedTail)),
      `${label}: assembly expected ${expectedCode}@${suffix(expectedTail)}, got ${JSON.stringify(assembled.errors.map((e) => `${e.code}@${e.path}`))}`,
    );

    const produced = produceWith(cloneBundle((b) => {
      const legacy = cloneJson(makeLegacyMountirBootPrewarm({ measured: true }));
      mutate(legacy);
      b.disclosure.bootPrewarm = legacy;
    }));
    assert.equal(produced.ok, false, `${label}: producer must reject tampered legacy disclosure`);
    assert.equal(produced.report, null, `${label}: report must be null`);
    assert.equal(produced.verdict, null, `${label}: verdict must be null`);
    assert.ok(
      hasError(produced.errors, expectedCode, suffix(expectedTail)),
      `${label}: producer expected ${expectedCode}@${suffix(expectedTail)}, got ${JSON.stringify(produced.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. M347 bundle assembly: preserve + validate bootPrewarm (optional extension)
// ---------------------------------------------------------------------------

test('m470 bundle assembly: valid canonical bootPrewarm passes value-for-value; raw flat normalizes; legacy 4-key disclosure remains valid', () => {
  const canonical = makeCanonicalBootPrewarm('option');
  const input = makeM347Input((inp) => {
    inp.disclosure.bootPrewarm = structuredClone(canonical);
  });
  const snapshot = JSON.stringify(input);
  const res = assembleM1FormalMeasurementBundle(input);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.errors, []);
  assert.equal(JSON.stringify(input), snapshot, '装配不得修改输入');
  assert.deepEqual(res.bundle.disclosure.bootPrewarm, canonical, 'bundle 必须真值保留 disclosure.bootPrewarm');
  assert.notEqual(res.bundle.disclosure.bootPrewarm, input.disclosure.bootPrewarm, 'bundle 不得与输入共享引用');
  assertDeepFrozen(res);
  assert.equal(res.bundle.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(res.bundle.disclosure.glCounting.threeExcluded, true);

  // Raw flat measured provider shape is normalized to canonical M443 shape
  const raw = makeBootPrewarmInput();
  const rawRes = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
    inp.disclosure.bootPrewarm = structuredClone(raw);
  }));
  assert.equal(rawRes.ok, true, JSON.stringify(rawRes.errors));
  assert.deepEqual(
    rawRes.bundle.disclosure.bootPrewarm,
    buildM1BootPrewarmDisclosure(raw, { source: 'bundle-assembly' }),
  );

  // Legacy 4-key disclosure (no bootPrewarm) stays valid; no fabrication
  const legacy = assembleM1FormalMeasurementBundle(makeM347Input());
  assert.equal(legacy.ok, true, JSON.stringify(legacy.errors));
  assert.equal(Object.prototype.hasOwnProperty.call(legacy.bundle.disclosure, 'bootPrewarm'), false);
});

test('m470 bundle assembly fail-closed: null/unmeasured/missing-item/tampered negatives/gate/items/snake alias reject with no bundle', () => {
  const cases = [
    ['bootPrewarm=null', (inp) => { inp.disclosure.bootPrewarm = null; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING, 'disclosure.bootPrewarm'],
    ['bootPrewarm unmeasured canonical', (inp) => { inp.disclosure.bootPrewarm = buildM1BootPrewarmDisclosure(undefined, { source: 'none' }); }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm'],
    ['missing timingsMs.wasmLayoutMs', (inp) => { delete inp.disclosure.bootPrewarm.timingsMs.wasmLayoutMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.timingsMs.wasmLayoutMs'],
    ['missing bootPrewarmMs', (inp) => { delete inp.disclosure.bootPrewarm.bootPrewarmMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'],
    ['templateLevelWarmupPoints=1', (inp) => { inp.disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'],
    ['wasmInstantiateCallsDuringMountIR=3', (inp) => { inp.disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR = 3; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR'],
    ['includedIn20msGate=true', (inp) => { inp.disclosure.bootPrewarm.includedIn20msGate = true; inp.disclosure.bootPrewarm.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'disclosure.bootPrewarm.boundary.includedIn20msGate'],
    ['boundary conflict includedIn20msGate', (inp) => { inp.disclosure.bootPrewarm.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.boundary.includedIn20msGate'],
    ['items[0].ms tampered', (inp) => { inp.disclosure.bootPrewarm.items[0].ms = 7; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.items'],
    ['schemaVersion wrong', (inp) => { inp.disclosure.bootPrewarm.schemaVersion = 'audit-m1-boot-prewarm-disclosure/9'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'disclosure.bootPrewarm.schemaVersion'],
    ['bootPrewarm not object', (inp) => { inp.disclosure.bootPrewarm = 'x'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'disclosure.bootPrewarm'],
    ['snake alias boot_prewarm', (inp) => { inp.disclosure.boot_prewarm = makeCanonicalBootPrewarm('option'); }, 'snake-case-alias', 'disclosure.boot_prewarm'],
  ];
  for (const [label, mutate, expectedCode, expectedPath] of cases) {
    const res = assembleM1FormalMeasurementBundle(makeM347Input((inp) => {
      inp.disclosure.bootPrewarm = cloneJson(makeCanonicalBootPrewarm('option'));
      mutate(inp);
    }));
    assert.equal(res.ok, false, `${label}: assembly must reject`);
    assert.equal(res.bundle, null, `${label}: bundle must be null`);
    assert.equal(res.outerMeta, null, `${label}: outerMeta must be null`);
    assert.ok(
      hasError(res.errors, expectedCode, expectedPath),
      `${label}: expected ${expectedCode}@${expectedPath}, got ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 5. M1 producer: report/schema/verdict carry bootPrewarm; tampered rejects
// ---------------------------------------------------------------------------

test('m470 producer: valid bootPrewarm passes into report/schema/verdict/summary/markdown; raw flat normalizes; legacy unchanged', () => {
  const canonical = makeCanonicalBootPrewarm('option');
  const bundle = makeBootBundle();
  const res = produceWith(bundle);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.schema.ok, true, JSON.stringify(res.schema.errors));
  assert.equal(res.verdict.formalPass, true, JSON.stringify(res.verdict.rejectedReasons));
  assert.deepEqual(res.report.disclosure.bootPrewarm, canonical);
  assert.deepEqual(res.verdict.disclosure.bootPrewarm, canonical);
  assert.equal(res.verdict.summary.bootPrewarmMeasured, true);
  assert.equal(res.verdict.summary.bootPrewarmMs, 12.5);
  assert.equal(res.verdict.summary.templateLevelWarmupPoints, 0);
  assert.equal(res.verdict.summary.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.verdict.summary.bootPrewarmIncludedIn20msGate, false);
  assert.deepEqual(res.verdict.summary.bootPrewarm.timingsMs, {
    moduleLoadMs: 4.5,
    wasmLayoutMs: 1.25,
    wasmFontMs: 2,
    kernelEmptyStepMs: 3.75,
    webglShaderMs: 1,
  });
  assert.equal(res.verdict.summary.bootPrewarm.templateDataTouched, false);
  assert.equal(res.verdict.summary.bootPrewarm.templatesCompiled, 0);
  assert.equal(res.verdict.summary.bootPrewarm.glyphAtlasBuilt, false);
  assert.equal(res.verdict.summary.bootPrewarm.includedIn20msGate, false);
  assert.equal(res.verdict.summary.bootPrewarm.countedInColdMountSyncMs, false);
  assert.equal(res.verdict.summary.bootPrewarm.completedBeforeFirstMount, true);
  const md = renderM1FormalVerdictMarkdown(res.verdict);
  assert.ok(md.includes('bootPrewarm：bootPrewarmMs=12.5'));
  assert.ok(md.includes('moduleLoadMs=4.5'));
  assert.ok(md.includes('kernelEmptyStepMs=3.75'));
  assert.ok(md.includes('templateLevelWarmupPoints=0'));
  assert.ok(md.includes('wasmInstantiateCallsDuringMountIR=0'));
  assert.ok(md.includes('includedIn20msGate=false'));
  assert.ok(md.includes('## bootPrewarmMs 分项清单'));
  assert.ok(md.includes('| `wasmLayoutMs` | 1.25 |'));
  assert.ok(md.includes('| `bootPrewarmMs` | 12.5 |'));
  assert.equal(md.includes('REJECT'), false);

  // Raw flat bundle disclosure is normalized by the producer too
  const raw = makeBootPrewarmInput();
  const rawBundle = cloneBundle((b) => { b.disclosure.bootPrewarm = structuredClone(raw); });
  const rawRes = produceWith(rawBundle);
  assert.equal(rawRes.ok, true, JSON.stringify(rawRes.errors));
  assert.deepEqual(
    rawRes.report.disclosure.bootPrewarm,
    buildM1BootPrewarmDisclosure(raw, { source: 'producer' }),
  );

  // Companion disclosure identical -> accepted; conflicting companion -> reject
  const companion = cloneBundle((b) => { b.disclosure.bootPrewarm = structuredClone(canonical); });
  const sameCompanion = produceWith(companion, { disclosure: structuredClone(companion.disclosure) });
  assert.equal(sameCompanion.ok, true, JSON.stringify(sameCompanion.errors));
  assert.deepEqual(sameCompanion.report.disclosure.bootPrewarm, canonical);
  const legacyDisclosure = structuredClone(makeGoodReport().disclosure);
  const conflict = produceWith(companion, { disclosure: legacyDisclosure });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e) => e.code === 'conflict' && e.path === 'disclosure'), JSON.stringify(conflict.errors));

  // Legacy bundle without bootPrewarm keeps exact legacy report shape (no injected key)
  const legacy = makeValidMeasurementBundle();
  const legacyRes = produceWith(legacy);
  assert.equal(legacyRes.ok, true, JSON.stringify(legacyRes.errors));
  assert.equal(Object.prototype.hasOwnProperty.call(legacyRes.report.disclosure, 'bootPrewarm'), false);
  const expectedLegacy = structuredClone(makeGoodReport());
  expectedLegacy.generatedAt = FIXED_GENERATED_AT;
  assert.deepEqual(legacyRes.report, expectedLegacy);
  assert.equal(legacyRes.verdict.summary.bootPrewarmMeasured, false);
  assert.equal(legacyRes.verdict.summary.bootPrewarmMs, null);
  assert.equal(legacyRes.verdict.summary.templateLevelWarmupPoints, null);
  assert.equal(legacyRes.verdict.summary.wasmInstantiateCallsDuringMountIR, null);
  assert.equal(legacyRes.verdict.summary.bootPrewarmIncludedIn20msGate, null);
  assert.equal(legacyRes.verdict.disclosure.bootPrewarm, null);
});

test('m470 producer rejects tampered/unmeasured/missing bootPrewarm in bundle with zero report emitted', () => {
  const cases = [
    ['templateLevelWarmupPoints=1', (b) => { b.disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'],
    ['wasmInstantiateCallsDuringMountIR=3', (b) => { b.disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR = 3; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR'],
    ['includedIn20msGate=true', (b) => { b.disclosure.bootPrewarm.includedIn20msGate = true; b.disclosure.bootPrewarm.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'disclosure.bootPrewarm.boundary.includedIn20msGate'],
    ['delete timingsMs.webglShaderMs', (b) => { delete b.disclosure.bootPrewarm.timingsMs.webglShaderMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.timingsMs.webglShaderMs'],
    ['delete bootPrewarmMs', (b) => { delete b.disclosure.bootPrewarm.bootPrewarmMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'],
    ['unmeasured canonical', (b) => { b.disclosure.bootPrewarm = buildM1BootPrewarmDisclosure(undefined, { source: 'none' }); }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm'],
    ['bootPrewarm=null', (b) => { b.disclosure.bootPrewarm = null; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING, 'disclosure.bootPrewarm'],
    ['schemaVersion wrong', (b) => { b.disclosure.bootPrewarm.schemaVersion = 'nope'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'disclosure.bootPrewarm.schemaVersion'],
    ['items[1].ms tampered', (b) => { b.disclosure.bootPrewarm.items[1].ms = 9; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.items'],
    ['boundary.scope wrong', (b) => { b.disclosure.bootPrewarm.boundary.scope = 'template-level'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.boundary.scope'],
  ];
  for (const [label, mutate, expectedCode, expectedPath] of cases) {
    const bundle = makeBootBundle(mutate);
    const res = produceWith(bundle);
    assert.equal(res.ok, false, `${label}: producer must reject`);
    assert.equal(res.report, null, `${label}: report must be null`);
    assert.equal(res.schema, null, `${label}: schema must be null`);
    assert.equal(res.verdict, null, `${label}: verdict must be null`);
    assert.ok(
      hasError(res.errors, expectedCode, expectedPath),
      `${label}: expected ${expectedCode}@${expectedPath}, got ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 6. schema: optional extension with teeth
// ---------------------------------------------------------------------------

test('m470 schema: valid bootPrewarm accepted; legacy accepted; tampered/missing/unmeasured rejected with exact path/code', () => {
  assert.equal(validateM1ReportSchema(makeGoodReport()).ok, true, 'legacy report without bootPrewarm stays valid');
  const good = makeBootReport();
  const goodSchema = validateM1ReportSchema(good);
  assert.equal(goodSchema.ok, true, JSON.stringify(goodSchema.errors));

  for (const path of [
    'disclosure.bootPrewarm',
    'disclosure.bootPrewarm.bootPrewarmMs',
    ...M1_FORMAL_BOOT_PREWARM_TIMING_KEYS.map((key) => `disclosure.bootPrewarm.timingsMs.${key}`),
    ...M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS.map((key) => `disclosure.bootPrewarm.negativeVerification.${key}`),
    'disclosure.bootPrewarm.boundary.includedIn20msGate',
    'disclosure.bootPrewarm.boundary.countedInColdMountSyncMs',
    'disclosure.bootPrewarm.boundary.completedBeforeFirstMount',
  ]) {
    assert.ok(M1_FORMAL_VERIFIED_FIELDS.includes(path), `VERIFIED_FIELDS 缺少 ${path}`);
  }

  const cases = [
    ['templateLevelWarmupPoints=1', (r) => { r.disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'],
    ['wasmInstantiateCallsDuringMountIR=3', (r) => { r.disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR = 3; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR'],
    ['includedIn20msGate=true', (r) => { r.disclosure.bootPrewarm.includedIn20msGate = true; r.disclosure.bootPrewarm.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'disclosure.bootPrewarm.boundary.includedIn20msGate'],
    ['delete timingsMs.webglShaderMs', (r) => { delete r.disclosure.bootPrewarm.timingsMs.webglShaderMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.timingsMs.webglShaderMs'],
    ['delete bootPrewarmMs', (r) => { delete r.disclosure.bootPrewarm.bootPrewarmMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'],
    ['unmeasured canonical', (r) => { r.disclosure.bootPrewarm = buildM1BootPrewarmDisclosure(undefined, { source: 'none' }); }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'disclosure.bootPrewarm'],
    ['bootPrewarm=null', (r) => { r.disclosure.bootPrewarm = null; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING, 'disclosure.bootPrewarm'],
    ['status wrong', (r) => { r.disclosure.bootPrewarm.status = 'invalid'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'disclosure.bootPrewarm.status'],
    ['schemaVersion wrong', (r) => { r.disclosure.bootPrewarm.schemaVersion = 'audit-m1-boot-prewarm-disclosure/2'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'disclosure.bootPrewarm.schemaVersion'],
    ['items[0].ms tampered', (r) => { r.disclosure.bootPrewarm.items[0].ms = 9; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.items'],
    ['boundary.scope wrong', (r) => { r.disclosure.bootPrewarm.boundary.scope = 'template'; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.boundary.scope'],
    ['top-level negative conflicts with negativeVerification', (r) => { r.disclosure.bootPrewarm.templateLevelWarmupPoints = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'],
    ['negativeVerification.templateDataTouched=true', (r) => { r.disclosure.bootPrewarm.negativeVerification.templateDataTouched = true; r.disclosure.bootPrewarm.boundary.templateDataTouched = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'disclosure.bootPrewarm.negativeVerification.templateDataTouched'],
    ['bootPrewarmMs negative', (r) => { r.disclosure.bootPrewarm.bootPrewarmMs = -1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'disclosure.bootPrewarm.bootPrewarmMs'],
    ['bootPrewarm non-object', (r) => { r.disclosure.bootPrewarm = 42; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'disclosure.bootPrewarm'],
  ];
  for (const [label, mutate, expectedCode, expectedPath] of cases) {
    const report = makeBootReport(mutate);
    const schema = validateM1ReportSchema(report);
    assert.equal(schema.ok, false, `${label}: schema must reject`);
    assert.ok(
      hasError(schema.errors, expectedCode, expectedPath),
      `${label}: expected ${expectedCode}@${expectedPath}, got ${JSON.stringify(schema.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 7. evaluator: verdict/summary/markdown display + rejection
// ---------------------------------------------------------------------------

test('m470 evaluator: valid bootPrewarm surfaced in verdict/summary/markdown; legacy stays null; tampered rejected without fabricating 0', () => {
  const canonical = makeCanonicalBootPrewarm('option');
  const good = makeBootReport();
  const verdict = evaluateM1FormalGateReport(good);
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  assert.equal(verdict.schema.ok, true);
  assert.deepEqual(verdict.disclosure.bootPrewarm, canonical);
  assert.equal(verdict.summary.bootPrewarmMeasured, true);
  assert.equal(verdict.summary.bootPrewarmMs, 12.5);
  assert.equal(verdict.summary.templateLevelWarmupPoints, 0);
  assert.equal(verdict.summary.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(verdict.summary.bootPrewarmIncludedIn20msGate, false);
  assert.deepEqual(verdict.summary.bootPrewarm.timingsMs, canonical.timingsMs);
  assert.equal(verdict.summary.bootPrewarm.measured, true);
  assert.equal(verdict.summary.bootPrewarm.source, 'option');
  assert.ok(verdict.summaryMarkdown.includes('bootPrewarm：bootPrewarmMs=12.5'));
  assert.ok(verdict.summaryMarkdown.includes('moduleLoadMs=4.5'));
  assert.ok(verdict.summaryMarkdown.includes('wasmLayoutMs=1.25'));
  assert.ok(verdict.summaryMarkdown.includes('wasmFontMs=2'));
  assert.ok(verdict.summaryMarkdown.includes('kernelEmptyStepMs=3.75'));
  assert.ok(verdict.summaryMarkdown.includes('webglShaderMs=1'));
  assert.ok(verdict.summaryMarkdown.includes('templateLevelWarmupPoints=0'));
  assert.ok(verdict.summaryMarkdown.includes('wasmInstantiateCallsDuringMountIR=0'));
  assert.ok(verdict.summaryMarkdown.includes('includedIn20msGate=false'));
  assert.ok(verdict.summaryMarkdown.includes('## bootPrewarmMs 分项清单'));
  assert.ok(verdict.summaryMarkdown.includes('| `kernelEmptyStepMs` | 3.75 |'));
  assert.equal(verdict.summaryMarkdown.includes('REJECT'), false);

  // Legacy report (no bootPrewarm) remains formalPass; summary stays explicit null/false
  const legacyVerdict = evaluateM1FormalGateReport(makeGoodReport());
  assert.equal(legacyVerdict.formalPass, true, JSON.stringify(legacyVerdict.rejectedReasons));
  assert.equal(legacyVerdict.disclosure.bootPrewarm, null);
  assert.equal(legacyVerdict.summary.bootPrewarmMeasured, false);
  assert.equal(legacyVerdict.summary.bootPrewarmMs, null);
  assert.equal(legacyVerdict.summary.templateLevelWarmupPoints, null);
  assert.equal(legacyVerdict.summary.wasmInstantiateCallsDuringMountIR, null);
  assert.equal(legacyVerdict.summary.bootPrewarmIncludedIn20msGate, null);
  assert.equal(legacyVerdict.summary.bootPrewarm, null);
  assert.ok(legacyVerdict.summaryMarkdown.includes('bootPrewarm：未披露'));
  assert.equal(legacyVerdict.summaryMarkdown.includes('## bootPrewarmMs 分项清单'), false);

  const cases = [
    ['templateLevelWarmupPoints=1', (r) => { r.disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints = 1; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN],
    ['wasmInstantiateCallsDuringMountIR=3', (r) => { r.disclosure.bootPrewarm.negativeVerification.wasmInstantiateCallsDuringMountIR = 3; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR],
    ['includedIn20msGate=true', (r) => { r.disclosure.bootPrewarm.includedIn20msGate = true; r.disclosure.bootPrewarm.boundary.includedIn20msGate = true; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN],
    ['delete timingsMs.wasmFontMs', (r) => { delete r.disclosure.bootPrewarm.timingsMs.wasmFontMs; }, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM],
  ];
  for (const [label, mutate, expectedCode] of cases) {
    const report = makeBootReport(mutate);
    const badVerdict = evaluateM1FormalGateReport(report);
    assert.equal(badVerdict.summary.overallPass, true, `${label}: 硬门引擎本身不应被 bootPrewarm 披露校验改动`);
    assert.equal(badVerdict.schema.ok, false, `${label}: schema must reject`);
    assert.equal(badVerdict.formalPass, false, `${label}: formalPass must be false`);
    assert.equal(badVerdict.accepted, false, label);
    const codes = badVerdict.rejectedReasons.map((reason) => reason.code);
    assert.ok(codes.includes('schema-invalid'), `${label}: ${codes.join(',')}`);
    assert.ok(codes.includes('boot-prewarm-invalid'), `${label}: ${codes.join(',')}`);
    assert.ok(badVerdict.schema.errors.some((e) => e.code === expectedCode), `${label}: schema code ${expectedCode}`);
    assert.equal(badVerdict.summary.bootPrewarmMeasured, false, `${label}: 不得伪造成已测`);
    assert.equal(badVerdict.summary.bootPrewarmMs, null, `${label}: 不得伪造 bootPrewarmMs`);
    assert.equal(badVerdict.summary.templateLevelWarmupPoints, null, `${label}: 不得伪造负向核验 0`);
    assert.equal(badVerdict.summary.wasmInstantiateCallsDuringMountIR, null, `${label}: 不得伪造负向核验 0`);
    assert.ok(badVerdict.summaryMarkdown.includes('REJECT'));
    assert.ok(badVerdict.summaryMarkdown.includes('boot-prewarm-invalid'));
  }
});

// ---------------------------------------------------------------------------
// 8. M380 assemble-m1-bundle + verdict fingerprint
// ---------------------------------------------------------------------------

test('m470 assemble-m1-bundle cross-tool: valid bootPrewarm flows bundle->report->verdict; tampered rejects at assemble; fingerprint covers bootPrewarm', () => {
  const canonical = makeCanonicalBootPrewarm('option');
  const sources = makeSources((inp) => {
    inp.disclosure.bootPrewarm = structuredClone(canonical);
  });
  const snapshot = JSON.stringify(sources);
  const res = assembleM1Bundle(sources, { report: true });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.stage, 'complete');
  assert.equal(res.formalPass, true);
  assert.equal(JSON.stringify(sources), snapshot, 'assembleM1Bundle 不得修改输入');
  assert.deepEqual(res.bundle.disclosure.bootPrewarm, canonical);
  assert.deepEqual(res.report.disclosure.bootPrewarm, canonical);
  assert.deepEqual(res.verdict.disclosure.bootPrewarm, canonical);
  assert.equal(res.verdict.summary.bootPrewarmMeasured, true);
  assert.equal(res.verdict.summary.bootPrewarmMs, 12.5);
  assert.equal(res.verdict.summary.templateLevelWarmupPoints, 0);
  assert.equal(res.verdict.summary.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.verdict.summary.bootPrewarmIncludedIn20msGate, false);
  assertDeepFrozen(res);

  const raw = makeBootPrewarmInput();
  const rawRes = assembleM1Bundle(makeSources((inp) => {
    inp.disclosure.bootPrewarm = structuredClone(raw);
  }), { report: true });
  assert.equal(rawRes.ok, true, JSON.stringify(rawRes.errors));
  assert.equal(rawRes.bundle.disclosure.bootPrewarm.schemaVersion, M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION);
  assert.equal(rawRes.report.disclosure.bootPrewarm.bootPrewarmMs, 12.5);
  assert.equal(rawRes.verdict.disclosure.bootPrewarm.bootPrewarmMs, 12.5);
  assert.deepEqual(rawRes.report.disclosure.bootPrewarm.timingsMs, canonical.timingsMs);

  const tampered = assembleM1Bundle(makeSources((inp) => {
    const boot = structuredClone(makeCanonicalBootPrewarm('option'));
    boot.negativeVerification.templateLevelWarmupPoints = 1;
    inp.disclosure.bootPrewarm = boot;
  }), { report: true });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.stage, 'assemble');
  assert.equal(tampered.bundle, null);
  assert.equal(tampered.report, null);
  assert.equal(tampered.verdict, null);
  assert.ok(
    tampered.errors.some((e) => e.code === M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN && e.path === 'disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints'),
    JSON.stringify(tampered.errors),
  );

  // verdictFingerprint must notice bootPrewarm tampering (M389 cross-check teeth)
  const verdict = res.verdict;
  const clone = cloneJson(verdict);
  assert.equal(verdictFingerprintsMatch(verdict, clone), true);
  const bootMsMut = cloneJson(verdict);
  bootMsMut.disclosure.bootPrewarm.bootPrewarmMs = 99;
  assert.equal(verdictFingerprintsMatch(verdict, bootMsMut), false, 'bootPrewarmMs 篡改必须被 verdict fingerprint 捕获');
  const negMut = cloneJson(verdict);
  negMut.disclosure.bootPrewarm.negativeVerification.templateLevelWarmupPoints = 1;
  assert.equal(verdictFingerprintsMatch(verdict, negMut), false, '负向核验篡改必须被 verdict fingerprint 捕获');
  assert.notEqual(verdictFingerprint(bootMsMut), verdictFingerprint(verdict));
});

// ---------------------------------------------------------------------------
// 9. End-to-end M388 runner + M369 orchestrator + bundle/producer/evaluator
// ---------------------------------------------------------------------------

test('m470 end-to-end launcher/runner: bootPrewarm option flows through bundle/report/verdict/summary without touching outerMeta', async (t) => {
  const team = makeTempTeam(t, 'm470-boot-');
  const runtime = makeLockRuntime();
  const deps = makeRunnerDeps();
  const tracked = makeTrackedDrivers(deps);
  const res = await runM1FormalWindowLaunch({
    dryRun: false,
    teamDir: team.teamDir,
    generatedAt: FIXED_GENERATED_AT,
    drivers: tracked.drivers,
    callbacks: makeFakeCallbacks(),
    outcomeFacts: makeOutcomeFacts(),
    lock: runtime.lock,
    bootPrewarm: makeBootPrewarmInput(),
  });
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.exitCode, M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.PASS);
  assert.equal(res.windowValid, true);
  assert.equal(res.formalPass, true);
  assert.equal(res.bootPrewarmMs, 12.5);
  assert.equal(res.templateLevelWarmupPoints, 0);
  assert.equal(res.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.bootPrewarmSource, 'option');

  const reportBoot = res.runner.report.disclosure.bootPrewarm;
  assert.ok(reportBoot, 'report.disclosure.bootPrewarm 必须存在（§2.4.3）');
  assert.deepEqual(cloneJson(reportBoot), cloneJson(res.bootPrewarm), 'report 必须真值保留 runner plan.bootPrewarm');
  assert.equal(res.runner.bundle.disclosure.bootPrewarm.bootPrewarmMs, 12.5);
  assert.deepEqual(cloneJson(res.runner.bundle.disclosure.bootPrewarm), cloneJson(res.bootPrewarm));
  assert.deepEqual(cloneJson(res.runner.verdict.disclosure.bootPrewarm), cloneJson(res.bootPrewarm));
  assert.equal(res.runner.verdict.formalPass, true, JSON.stringify(res.runner.verdict.rejectedReasons));
  assert.equal(res.runner.verdict.summary.bootPrewarmMeasured, true);
  assert.equal(res.runner.verdict.summary.bootPrewarmMs, 12.5);
  assert.equal(res.runner.verdict.summary.templateLevelWarmupPoints, 0);
  assert.equal(res.runner.verdict.summary.wasmInstantiateCallsDuringMountIR, 0);
  assert.equal(res.runner.verdict.summary.bootPrewarmIncludedIn20msGate, false);
  assert.deepEqual(res.runner.verdict.summary.bootPrewarm.timingsMs, {
    moduleLoadMs: 4.5,
    wasmLayoutMs: 1.25,
    wasmFontMs: 2,
    kernelEmptyStepMs: 3.75,
    webglShaderMs: 1,
  });
  assert.ok(res.runner.verdict.summaryMarkdown.includes('bootPrewarm：bootPrewarmMs=12.5'));
  assert.ok(res.runner.verdict.summaryMarkdown.includes('## bootPrewarmMs 分项清单'));
  assert.ok(res.runner.verdict.summaryMarkdown.includes('| `moduleLoadMs` | 4.5 |'));
  assert.equal(Object.prototype.hasOwnProperty.call(res.runner.outerMeta, 'bootPrewarm'), false, 'outerMeta 严格快照不得注入 bootPrewarm');
  assert.equal(Object.prototype.hasOwnProperty.call(res.runner.outerMeta, 'bootPrewarmMs'), false);
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedLockFiles(team.teamDir).length, 1);
  assert.equal(runtime.fsCalls.openSync.filter((c) => c.flags === 'wx').length, 1);
});
