import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CORE_VS_LEGACY_SCHEMA,
  CORE_VS_LEGACY_CONFIG,
  CORE_VS_LEGACY_ARMS,
  CORE_VS_LEGACY_INPUT_KEYS,
  CORE_VS_LEGACY_PLAN_INPUT_KEYS,
  CORE_VS_LEGACY_DEP_KEYS,
  CORE_ARTIFACT_KEYS,
  CORE_ARTIFACT_VERIFICATION,
  EXPECTED_CORE_EXPORT_COUNT,
  EXPECTED_CORE_IMPORT_COUNT,
  EXPECTED_CORE_MEMORY_COUNT,
  EXPECTED_CORE_CAPABILITIES,
  CORE_CAPABILITY_BITS,
  validateCoreArtifactMetadata,
  validateCoreVsLegacyConfig,
  buildCoreVsLegacyPlan,
  runCoreVsLegacyMeasurement,
} from '../../tools/air-perf/core-artifact.mjs';
import {
  CORE_VS_LEGACY_CLI_EXIT,
  CoreVsLegacyCliArgumentError,
  isReportsPath,
  resolveCoreVsLegacyOutPath,
  parseCoreVsLegacyArgs,
  formatCoreVsLegacyUsage,
  main,
} from '../../tools/air-perf/run-core-vs-legacy.mjs';
import {
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
} from '../../tools/air-perf/abba-runner.mjs';
import {
  CORE_ABI_VERSION,
  CORE_CAPABILITY_BITS_V5,
  CORE_FUNCTION_EXPORTS,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_MEMORY_EXPORT,
  CORE_WASM_RELATIVE_PATH,
} from '../../src/air-kernel-core/core-loader.mjs';

// No browser is launched anywhere in this file: executeRun / runSampleFn are
// injected mocks, and plan-only mode never imports the sample runner.

const HARDWARE_RENDERER = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';
const SOFTWARE_RENDERER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
const VALID_SHA256 = 'a'.repeat(64);

const LIVE_CORE_WASM_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', CORE_WASM_RELATIVE_PATH);

function probeLiveAbi5Core() {
  const bytes = fs.readFileSync(LIVE_CORE_WASM_PATH);
  const moduleObj = new WebAssembly.Module(bytes);
  const exportsList = WebAssembly.Module.exports(moduleObj);
  const importsList = WebAssembly.Module.imports(moduleObj);
  const functionNames = exportsList.filter((e) => e.kind === 'function').map((e) => e.name);
  const memoryNames = exportsList.filter((e) => e.kind === 'memory').map((e) => e.name);
  const instance = new WebAssembly.Instance(moduleObj, {});
  return {
    totalExports: exportsList.length,
    functionNames,
    memoryNames,
    importCount: importsList.length,
    abiVersion: instance.exports.air_core_abi_version(),
    capabilities: instance.exports.air_core_capabilities() >>> 0,
  };
}

const LIVE_CORE = probeLiveAbi5Core();

function validCoreArtifact(overrides = {}) {
  return {
    exportCount: EXPECTED_CORE_EXPORT_COUNT,
    importCount: EXPECTED_CORE_IMPORT_COUNT,
    memoryCount: EXPECTED_CORE_MEMORY_COUNT,
    capabilities: EXPECTED_CORE_CAPABILITIES,
    rawBytes: 1234567,
    brBytes: 234567,
    sha256: VALID_SHA256,
    label: 'audit_core.wasm',
    ...overrides,
  };
}

function validWindowMeta(overrides = {}) {
  return {
    chromeLockHeld: true,
    measurementCompleted: true,
    preCpuMs: 100,
    postCpuMs: 105,
    competingSlotsBefore: 0,
    competingSlotsAfter: 0,
    gpuRenderer: HARDWARE_RENDERER,
    bootErrors: [],
    pageErrors: [],
    ...overrides,
  };
}

function defaultTimings() {
  return {
    legacy: { frameMs: 10, layoutMs: 2, layoutRan: true, buildMs: 0, glUploadMs: 0.5, drawMs: 4, planMs: null },
    core: { frameMs: 20, layoutMs: 3, layoutRan: true, buildMs: 3, glUploadMs: 0.25, uploadMs: 0.25, drawMs: 5, backdropMs: null },
  };
}

function makeMockDriver({ timingsByArm = defaultTimings(), throwOnRunIndex = -1 } = {}) {
  const calls = [];
  const executeRun = async ({ run, arm, runIndex }) => {
    calls.push({ runIndex, arm, pairIndex: run.pairIndex, positionInBlock: run.positionInBlock });
    if (runIndex === throwOnRunIndex) throw new Error('mock executor boom');
    const base = timingsByArm && timingsByArm[arm] ? timingsByArm[arm] : { frameMs: 10 };
    return { timings: { ...base } };
  };
  return { executeRun, calls };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm124-core-vs-legacy-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function makeIo() {
  const out = [];
  const err = [];
  return {
    deps: { stdout: (line) => out.push(String(line)), stderr: (line) => err.push(String(line)) },
    out,
    err,
  };
}

function writeJsonFile(dir, name, obj) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
  return file;
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function passingSampleResult(options) {
  const isLegacy = String(options.gameId || '').includes('legacy');
  return {
    exitCode: 0,
    report: {
      schema: 'air-sample-runner/1',
      pass: true,
      windowValid: false,
      perfClaim: false,
      timings: {
        frameMs: isLegacy ? 10 : 20,
        layoutMs: 2,
        layoutRan: true,
        planMs: null,
        buildMs: 3,
        glUploadMs: 0.5,
        drawMs: 4,
        backdropMs: isLegacy ? null : 5,
        wallToSettled: 800,
      },
    },
  };
}

const LIVE_CAP_HEX = `0x${LIVE_CORE.capabilities.toString(16)}`;

test('M124 pinned unified-core expectations match the live ABI 5 core contract', () => {
  assert.equal(LIVE_CORE.abiVersion, CORE_ABI_VERSION);
  assert.equal(LIVE_CORE.abiVersion, 5);
  assert.equal(LIVE_CORE.importCount, 0);
  assert.deepEqual(LIVE_CORE.memoryNames, [CORE_MEMORY_EXPORT]);
  assert.equal(CORE_FUNCTION_EXPORTS.length, CORE_FUNCTION_EXPORT_COUNT);
  assert.equal(LIVE_CORE.functionNames.length, CORE_FUNCTION_EXPORT_COUNT);
  for (const name of CORE_FUNCTION_EXPORTS) {
    assert.ok(LIVE_CORE.functionNames.includes(name), `live core wasm must export ${name}`);
  }
  assert.equal(LIVE_CORE.capabilities, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
  assert.equal(LIVE_CAP_HEX, '0x7ffffffe');

  assert.equal(EXPECTED_CORE_EXPORT_COUNT, LIVE_CORE.totalExports);
  assert.equal(EXPECTED_CORE_EXPORT_COUNT >= CORE_FUNCTION_EXPORT_COUNT + 1, true);
  assert.equal(EXPECTED_CORE_IMPORT_COUNT, LIVE_CORE.importCount);
  assert.equal(EXPECTED_CORE_MEMORY_COUNT, LIVE_CORE.memoryNames.length);
  assert.equal(EXPECTED_CORE_CAPABILITIES, LIVE_CORE.capabilities);
  assert.equal(CORE_CAPABILITY_BITS.knownMask, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
  assert.equal(CORE_CAPABILITY_BITS.knownMask, 0x7ffffffe);
  assert.equal(CORE_CAPABILITY_BITS.layout, CORE_CAPABILITY_BITS_V5.LAYOUT);
  assert.equal(CORE_CAPABILITY_BITS.style, CORE_CAPABILITY_BITS_V5.STYLE);
  assert.equal(CORE_CAPABILITY_BITS.render, CORE_CAPABILITY_BITS_V5.RENDER);
  assert.equal(CORE_CAPABILITY_BITS.font, CORE_CAPABILITY_BITS_V5.FONT);
  assert.equal(CORE_CAPABILITY_BITS.sharedMemory, CORE_CAPABILITY_BITS_V5.SHARED_MEMORY);
  assert.equal(CORE_CAPABILITY_BITS.zeroCopyArena, CORE_CAPABILITY_BITS_V5.ZERO_COPY_ARENA);
  assert.equal(
    CORE_CAPABILITY_BITS.layout | CORE_CAPABILITY_BITS.style | CORE_CAPABILITY_BITS.render
    | CORE_CAPABILITY_BITS.font | CORE_CAPABILITY_BITS.sharedMemory | CORE_CAPABILITY_BITS.zeroCopyArena,
    0x7e,
  );
  assert.deepEqual([...CORE_VS_LEGACY_ARMS], ['legacy', 'core']);
  assert.equal(CORE_VS_LEGACY_SCHEMA, 'air-core-vs-legacy/1');
  assert.equal(CORE_VS_LEGACY_CONFIG, 'core-vs-legacy');
  assert.equal(CORE_ARTIFACT_VERIFICATION, 'metadata-only');
  assert.deepEqual([...CORE_ARTIFACT_KEYS], [
    'exportCount', 'importCount', 'memoryCount', 'capabilities', 'rawBytes', 'brBytes', 'sha256', 'label',
  ]);
  assert.equal(CORE_VS_LEGACY_INPUT_KEYS.includes('windowValid'), false);
  assert.equal(CORE_VS_LEGACY_INPUT_KEYS.includes('coreArtifact'), true);
  assert.equal(CORE_VS_LEGACY_PLAN_INPUT_KEYS.includes('windowMeta'), false);
});

test('M124 validateCoreArtifactMetadata accepts the live ABI 5 integrated-core metadata', () => {
  const meta = validCoreArtifact();
  const result = validateCoreArtifactMetadata(meta);
  assert.equal(result.valid, true);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.expected, {
    exportCount: LIVE_CORE.totalExports,
    importCount: 0,
    memoryCount: 1,
    capabilities: LIVE_CORE.capabilities,
  });
  assert.deepEqual(result.actual, meta);
  assert.deepEqual(result.artifact, meta);
  assert.equal(result.verification, 'metadata-only');
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.artifact), true);

  // Mutating the caller's object after validation cannot change the snapshot.
  meta.exportCount = 999;
  assert.equal(result.artifact.exportCount, LIVE_CORE.totalExports);
});

test('M124 validateCoreArtifactMetadata rejects forged counts, capabilities and sizes', () => {
  const total = LIVE_CORE.totalExports;
  const caps = LIVE_CORE.capabilities;
  const capsPattern = new RegExp(`capabilities must be exactly ${LIVE_CAP_HEX}`);
  const cases = [
    ['exportCount one below live', { exportCount: total - 1 }, new RegExp(`exportCount must be ${total}`)],
    ['exportCount one above live', { exportCount: total + 1 }, new RegExp(`exportCount must be ${total}`)],
    ['exportCount legacy ABI1 pin', { exportCount: 112 }, new RegExp(`exportCount must be ${total}`)],
    ['importCount 1', { importCount: 1 }, /importCount must be 0/],
    ['memoryCount 0', { memoryCount: 0 }, /memoryCount must be 1/],
    ['memoryCount 2', { memoryCount: 2 }, /memoryCount must be 1/],
    ['capabilities 0', { capabilities: 0 }, capsPattern],
    ['capabilities reserved bit', { capabilities: caps | 0x1 }, capsPattern],
    ['capabilities unknown bit', { capabilities: (caps | 0x80000000) >>> 0 }, capsPattern],
    ['capabilities legacy ABI1 mask', { capabilities: 0x7e }, capsPattern],
    ['capabilities missing font bit', { capabilities: caps & ~0x10 }, /missing capability bit\(s\): font/],
    ['rawBytes zero', { rawBytes: 0 }, /rawBytes must be a positive integer/],
    ['brBytes zero', { brBytes: 0 }, /brBytes must be a positive integer/],
    ['brBytes exceeds rawBytes', { rawBytes: 100, brBytes: 101 }, /must not exceed rawBytes/],
    ['sha256 uppercase', { sha256: 'A'.repeat(64) }, /sha256 must be a 64-character lowercase hex/],
    ['sha256 short', { sha256: 'abc' }, /sha256 must be a 64-character lowercase hex/],
    ['label path', { label: 'dist/audit_core.wasm' }, /label must be a non-empty string/],
    ['label empty', { label: '' }, /label must be a non-empty string/],
    ['exportCount fractional', { exportCount: total + 0.5 }, /exportCount must be a non-negative integer/],
    ['exportCount string', { exportCount: String(total) }, /exportCount must be a non-negative integer/],
    ['capabilities string', { capabilities: LIVE_CAP_HEX }, /capabilities must be a uint32/],
  ];
  for (const [label, overrides, pattern] of cases) {
    const result = validateCoreArtifactMetadata(validCoreArtifact(overrides));
    assert.equal(result.valid, false, label);
    assert.equal(result.artifact, null, label);
    assert.ok(result.reasons.some((r) => pattern.test(r)), `${label}: ${result.reasons.join(' | ')}`);
    assert.equal(result.verification, 'metadata-only', label);
  }
});

test('M124 validateCoreArtifactMetadata fails closed on missing, extra, accessor and non-plain metadata', () => {
  const missing = validateCoreArtifactMetadata(undefined);
  assert.equal(missing.valid, false);
  assert.ok(missing.reasons.some((r) => /coreArtifact is required/.test(r)));
  assert.deepEqual(missing.actual, {
    exportCount: null, importCount: null, memoryCount: null, capabilities: null,
    rawBytes: null, brBytes: null, sha256: null, label: null,
  });

  const missingField = validCoreArtifact();
  delete missingField.sha256;
  const missingFieldResult = validateCoreArtifactMetadata(missingField);
  assert.equal(missingFieldResult.valid, false);
  assert.ok(missingFieldResult.reasons.some((r) => /sha256 is required/.test(r)));

  const extra = validateCoreArtifactMetadata(validCoreArtifact({ windowValid: true }));
  assert.equal(extra.valid, false);
  assert.ok(extra.reasons.some((r) => /unknown key "windowValid"/.test(r)));

  const accessor = validCoreArtifact();
  Object.defineProperty(accessor, 'exportCount', {
    enumerable: true,
    get() { throw new Error('getter must never run'); },
  });
  const accessorResult = validateCoreArtifactMetadata(accessor);
  assert.equal(accessorResult.valid, false);
  assert.ok(accessorResult.reasons.some((r) => /accessor/.test(r)));

  const symbolKeyed = validCoreArtifact();
  symbolKeyed[Symbol('x')] = 1;
  const symbolResult = validateCoreArtifactMetadata(symbolKeyed);
  assert.equal(symbolResult.valid, false);
  assert.ok(symbolResult.reasons.some((r) => /symbol keys/.test(r)));

  for (const bad of [null, [], 'audit_core.wasm', 112, new Date()]) {
    const result = validateCoreArtifactMetadata(bad);
    assert.equal(result.valid, false, String(bad));
    assert.equal(result.artifact, null, String(bad));
  }
});

test('M124 validateCoreVsLegacyConfig pins A=legacy B=core and the ABBA bounds', () => {
  const defaults = validateCoreVsLegacyConfig({});
  assert.equal(defaults.valid, true);
  assert.deepEqual(defaults.arms, ['legacy', 'core']);
  assert.equal(defaults.pairs, ABBA_MIN_PAIRS);
  assert.equal(defaults.seed, ABBA_DEFAULT_SEED);

  const explicit = validateCoreVsLegacyConfig({ arms: ['legacy', 'core'], pairs: 20, seed: 7 });
  assert.equal(explicit.valid, true);
  assert.equal(explicit.pairs, 20);
  assert.equal(explicit.seed, 7);

  const rejected = [
    [{ arms: ['core', 'legacy'] }, /must be exactly \["legacy","core"\]/],
    [{ arms: ['legacy', 'legacy'] }, /must be exactly \["legacy","core"\]/],
    [{ arms: ['orig', 'air'] }, /must be exactly \["legacy","core"\]/],
    [{ arms: ['legacy'] }, /must be exactly \["legacy","core"\]/],
    [{ arms: 'core-vs-legacy' }, /must be exactly \["legacy","core"\]/],
    [{ pairs: 14 }, /pairs .* must be an integer in \[15, 1000\]/],
    [{ pairs: 1001 }, /pairs .* must be an integer in \[15, 1000\]/],
    [{ seed: -1 }, /seed must be an unsigned 32-bit integer/],
    [{ seed: 1.5 }, /seed must be an unsigned 32-bit integer/],
    [{ windowValid: true }, /unknown key "windowValid"/],
  ];
  for (const [input, pattern] of rejected) {
    const result = validateCoreVsLegacyConfig(input);
    assert.equal(result.valid, false, JSON.stringify(input));
    assert.ok(result.reasons.some((r) => pattern.test(r)), `${JSON.stringify(input)}: ${result.reasons.join(' | ')}`);
  }
});

test('M124 buildCoreVsLegacyPlan records schedule only and never claims a window', () => {
  const plan = buildCoreVsLegacyPlan({ coreArtifact: validCoreArtifact() });
  assert.equal(plan.schema, CORE_VS_LEGACY_SCHEMA);
  assert.equal(plan.config, 'core-vs-legacy');
  assert.equal(plan.mode, 'plan-only');
  assert.equal(plan.valid, true);
  assert.equal(plan.windowValid, false);
  assert.equal(plan.cleanWindowClaimed, false);
  assert.equal(plan.formalGate, false);
  assert.equal(plan.perfClaim, false);
  assert.deepEqual(plan.arms, ['legacy', 'core']);
  assert.equal(plan.plannedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(plan.executedCount, 0);
  assert.equal(plan.comparison, null);
  assert.equal(plan.coreArtifact.valid, true);
  assert.equal(plan.coreArtifact.verification, 'metadata-only');
  assert.deepEqual(plan.coreArtifact.artifact, validCoreArtifact());
  assert.deepEqual(plan.schedule.block, ['legacy', 'core', 'core', 'legacy']);
  assert.equal(Object.isFrozen(plan), true);

  const forged = buildCoreVsLegacyPlan({ coreArtifact: validCoreArtifact({ capabilities: 0 }) });
  assert.equal(forged.valid, false);
  assert.equal(forged.windowValid, false);
  assert.equal(forged.perfClaim, false);
  assert.equal(forged.coreArtifact.valid, false);
  assert.equal(forged.coreArtifact.artifact, null);
  assert.ok(forged.reasons.some((r) => new RegExp(`coreArtifact: .*capabilities must be exactly ${LIVE_CAP_HEX}`).test(r)));

  const missing = buildCoreVsLegacyPlan({});
  assert.equal(missing.valid, false);
  assert.ok(missing.reasons.some((r) => /coreArtifact is required/.test(r)));

  const swapped = buildCoreVsLegacyPlan({ arms: ['core', 'legacy'], coreArtifact: validCoreArtifact() });
  assert.equal(swapped.valid, false);
  assert.ok(swapped.reasons.some((r) => /must be exactly \["legacy","core"\]/.test(r)));
});

test('M124 runCoreVsLegacyMeasurement executes legacy-vs-core under a valid clean window', async () => {
  const { executeRun, calls } = makeMockDriver();
  const report = await runCoreVsLegacyMeasurement(
    { coreArtifact: validCoreArtifact(), windowMeta: validWindowMeta() },
    { executeRun, sleep: async () => {} },
  );
  assert.equal(report.schema, CORE_VS_LEGACY_SCHEMA);
  assert.equal(report.mode, 'executed');
  assert.equal(report.valid, true);
  assert.equal(report.windowValid, true);
  assert.equal(report.cleanWindowClaimed, true);
  assert.equal(report.formalGate, false);
  assert.equal(report.perfClaim, false);
  assert.deepEqual(report.arms, ['legacy', 'core']);
  assert.equal(report.coreArtifact.valid, true);
  assert.equal(report.coreArtifact.artifact.capabilities, LIVE_CORE.capabilities);
  assert.equal(report.hardware.schema, 'air-hardware-measure/1');
  assert.equal(report.hardware.valid, true);
  assert.equal(report.hardware.windowValid, true);
  assert.equal(report.executedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(report.plannedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(calls.length, ABBA_MIN_PAIRS * 4);
  // ABBA order A=legacy B=core: legacy, core, core, legacy per pair.
  assert.deepEqual(calls.slice(0, 4).map((c) => c.arm), ['legacy', 'core', 'core', 'legacy']);
  assert.equal(report.comparison.valid, true);
  assert.equal(report.comparison.windowValid, true);
  assert.equal(report.comparison.aArm, 'legacy');
  assert.equal(report.comparison.bArm, 'core');
  // Phases no mock arm published stay honest nulls, never fabricated 0
  // (planMs is null on both mock arms, backdropMs only on core, wallToSettled nowhere).
  assert.deepEqual(report.unmeasuredPhases, ['planMs', 'backdropMs', 'wallToSettled']);
  assert.equal(report.comparison.phases.wallToSettled.legacy.n, 0);
  assert.equal(report.comparison.phases.wallToSettled.legacy.p50, null);
  assert.equal(Object.isFrozen(report), true);
});

test('M124 forged artifact metadata refuses before any execution (executor never called)', async () => {
  const { executeRun, calls } = makeMockDriver();
  const report = await runCoreVsLegacyMeasurement(
    { coreArtifact: validCoreArtifact({ exportCount: 5, capabilities: 0 }), windowMeta: validWindowMeta() },
    { executeRun, sleep: async () => {} },
  );
  assert.equal(report.valid, false);
  assert.equal(report.windowValid, false);
  assert.equal(report.perfClaim, false);
  assert.equal(report.formalGate, false);
  assert.equal(report.comparison, null);
  assert.equal(report.executedCount, 0);
  assert.deepEqual(calls, []);
  assert.equal(report.coreArtifact.valid, false);
  assert.equal(report.coreArtifact.actual.exportCount, 5);
  assert.equal(report.coreArtifact.actual.capabilities, 0);
  assert.ok(report.reasons.some((r) => new RegExp(`coreArtifact: .*exportCount must be ${LIVE_CORE.totalExports}`).test(r)));
  assert.ok(report.reasons.some((r) => /coreArtifact: .*missing capability bit/.test(r)));
});

test('M124 invalid config or deps refuse before any execution', async () => {
  const swapped = makeMockDriver();
  const swappedReport = await runCoreVsLegacyMeasurement(
    { arms: ['core', 'legacy'], coreArtifact: validCoreArtifact(), windowMeta: validWindowMeta() },
    { executeRun: swapped.executeRun, sleep: async () => {} },
  );
  assert.equal(swappedReport.valid, false);
  assert.equal(swappedReport.windowValid, false);
  assert.deepEqual(swapped.calls, []);

  const noArtifact = await runCoreVsLegacyMeasurement(
    { windowMeta: validWindowMeta() },
    { executeRun: makeMockDriver().executeRun, sleep: async () => {} },
  );
  assert.equal(noArtifact.valid, false);
  assert.equal(noArtifact.comparison, null);
  assert.ok(noArtifact.reasons.some((r) => /coreArtifact is required/.test(r)));

  const windowClaim = makeMockDriver();
  const windowClaimReport = await runCoreVsLegacyMeasurement(
    { coreArtifact: validCoreArtifact(), windowMeta: validWindowMeta(), windowValid: true },
    { executeRun: windowClaim.executeRun, sleep: async () => {} },
  );
  assert.equal(windowClaimReport.valid, false);
  assert.equal(windowClaimReport.windowValid, false);
  assert.deepEqual(windowClaim.calls, []);
  assert.ok(windowClaimReport.reasons.some((r) => /unknown key "windowValid"/.test(r)));

  const noDriver = await runCoreVsLegacyMeasurement(
    { coreArtifact: validCoreArtifact(), windowMeta: validWindowMeta() },
    {},
  );
  assert.equal(noDriver.valid, false);
  assert.equal(noDriver.comparison, null);
  assert.ok(noDriver.reasons.some((r) => /deps\.executeRun must be a function/.test(r)));
});

test('M124 reference-only honesty: missing or dirty window keeps numbers but never windowValid', async () => {
  const noMeta = makeMockDriver();
  const noMetaReport = await runCoreVsLegacyMeasurement(
    { coreArtifact: validCoreArtifact() },
    { executeRun: noMeta.executeRun, sleep: async () => {} },
  );
  assert.equal(noMetaReport.valid, true);
  assert.equal(noMetaReport.windowValid, false);
  assert.equal(noMetaReport.perfClaim, false);
  assert.notEqual(noMetaReport.comparison, null);
  assert.equal(noMetaReport.comparison.phases.frameMs.legacy.n, ABBA_MIN_PAIRS * 2);

  const dirty = makeMockDriver();
  const dirtyReport = await runCoreVsLegacyMeasurement(
    {
      coreArtifact: validCoreArtifact(),
      windowMeta: validWindowMeta({ gpuRenderer: SOFTWARE_RENDERER }),
    },
    { executeRun: dirty.executeRun, sleep: async () => {} },
  );
  assert.equal(dirtyReport.valid, true);
  assert.equal(dirtyReport.windowValid, false);
  assert.equal(dirtyReport.gpu.isHardwareGpu, false);
  assert.ok(dirtyReport.reasons.some((r) => /clean window: .*gpuRenderer must be a non-empty hardware GPU/.test(r)));
});

test('M124 executor failure fails the whole report closed with no comparison', async () => {
  const { executeRun, calls } = makeMockDriver({ throwOnRunIndex: 3 });
  const report = await runCoreVsLegacyMeasurement(
    { coreArtifact: validCoreArtifact(), windowMeta: validWindowMeta() },
    { executeRun, sleep: async () => {} },
  );
  // The hardware runner refuses the wrapped result; our valid flag follows it.
  assert.equal(report.valid, false);
  assert.equal(report.windowValid, false);
  assert.equal(report.perfClaim, false);
  assert.equal(report.comparison, null);
  assert.ok(calls.length >= 1);
});

test('M124 CLI parse: pinned arms, required artifact, execute gating, reports refusal', () => {
  const plan = parseCoreVsLegacyArgs(['--core-artifact', 'core.json']);
  assert.equal(plan.execute, false);
  assert.deepEqual([plan.abbaA, plan.abbaB], ['legacy', 'core']);
  assert.equal(plan.pairs, ABBA_MIN_PAIRS);
  assert.equal(plan.seed, ABBA_DEFAULT_SEED);

  const invalid = [
    [[], /--core-artifact <file\.json> is required/],
    [['--core-artifact', 'core.json', '--abba-a', 'core', '--abba-b', 'legacy'], /must be exactly \["legacy","core"\]/],
    [['--core-artifact', 'core.json', '--abba-a', 'orig'], /must be exactly \["legacy","core"\]/],
    [['--core-artifact', 'core.json', '--arm-a-options', 'a.json'], /require --execute/],
    [['--core-artifact', 'core.json', '--window-meta', 'w.json'], /require --execute/],
    [['--core-artifact', 'core.json', '--execute'], /requires both --arm-a-options/],
    [['--core-artifact', 'core.json', '--execute', '--arm-a-options', 'a.json'], /requires both --arm-a-options/],
    [['--core-artifact', 'core.json', '--pairs', '14'], /out of range \[15, 1000\]/],
    [['--core-artifact', 'core.json', '--pairs', '1001'], /out of range \[15, 1000\]/],
    [['--core-artifact', 'core.json', '--seed', '-1'], /out of range/],
    [['--core-artifact', 'core.json', '--unknown'], /Unknown argument/],
    [['--core-artifact'], /requires a non-empty value/],
    [['--core-artifact', 'core.json', '--out', 'out/reports/result.json'], /reports\/ directory/],
    [['--core-artifact', 'core.json', '--out', 'out/REPORTS/result.json'], /reports\/ directory/],
  ];
  for (const [argv, pattern] of invalid) {
    assert.throws(
      () => parseCoreVsLegacyArgs(argv),
      (err) => err instanceof CoreVsLegacyCliArgumentError && pattern.test(err.message),
      JSON.stringify(argv),
    );
  }

  assert.equal(isReportsPath(path.join('x', 'reports', 'r.json')), true);
  assert.equal(isReportsPath(path.join('x', 'out', 'r.json')), false);
  assert.match(
    resolveCoreVsLegacyOutPath(path.join('some-dir'), 0),
    /core-vs-legacy-result\.json$/,
  );
  assert.match(formatCoreVsLegacyUsage(), /--core-artifact/);
  assert.match(formatCoreVsLegacyUsage(), /0x7ffffffe/);
});

test('M124 CLI plan-only writes a valid plan report and launches nothing', async (t) => {
  const dir = tmpDir(t);
  const coreFile = writeJsonFile(dir, 'core.json', validCoreArtifact());
  const outFile = path.join(dir, 'plan.json');
  const io = makeIo();
  let sampleCalls = 0;
  const code = await main(
    ['--core-artifact', coreFile, '--out', outFile],
    {
      ...io.deps,
      runSampleFn: async () => { sampleCalls += 1; throw new Error('must not run in plan-only mode'); },
    },
  );
  assert.equal(code, CORE_VS_LEGACY_CLI_EXIT.OK);
  assert.equal(sampleCalls, 0);
  const report = readJsonFile(outFile);
  assert.equal(report.schema, CORE_VS_LEGACY_SCHEMA);
  assert.equal(report.mode, 'plan-only');
  assert.equal(report.valid, true);
  assert.equal(report.windowValid, false);
  assert.equal(report.perfClaim, false);
  assert.equal(report.comparison, null);
  assert.equal(report.coreArtifact.valid, true);
  assert.ok(io.out.some((line) => /plan-only result/.test(line)));
});

test('M124 CLI refuses forged artifact metadata in both modes without executing', async (t) => {
  const dir = tmpDir(t);
  const forgedFile = writeJsonFile(dir, 'forged.json', validCoreArtifact({ capabilities: LIVE_CORE.capabilities | 0x1, importCount: 1 }));
  const io = makeIo();
  let sampleCalls = 0;
  const runSampleFn = async () => { sampleCalls += 1; return passingSampleResult({ gameId: 'legacy' }); };

  const planCode = await main(
    ['--core-artifact', forgedFile, '--out', path.join(dir, 'plan.json')],
    { ...io.deps, runSampleFn },
  );
  assert.equal(planCode, CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal(sampleCalls, 0);

  const armA = writeJsonFile(dir, 'a.json', { gameId: 'legacy-game' });
  const armB = writeJsonFile(dir, 'b.json', { gameId: 'core-game' });
  const execCode = await main(
    ['--core-artifact', forgedFile, '--execute', '--arm-a-options', armA, '--arm-b-options', armB, '--out', path.join(dir, 'exec.json')],
    { ...io.deps, runSampleFn },
  );
  assert.equal(execCode, CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal(sampleCalls, 0);
  assert.ok(io.err.some((line) => /invalid --core-artifact metadata/.test(line)));
  assert.ok(io.err.some((line) => new RegExp(`capabilities must be exactly ${LIVE_CAP_HEX}`).test(line)));
});

test('M124 CLI execute runs legacy-vs-core with mock sample runner (reference-only without window meta)', async (t) => {
  const dir = tmpDir(t);
  const coreFile = writeJsonFile(dir, 'core.json', validCoreArtifact());
  const armA = writeJsonFile(dir, 'a.json', { gameId: 'legacy-game' });
  const armB = writeJsonFile(dir, 'b.json', { gameId: 'core-game' });
  const outFile = path.join(dir, 'result.json');
  const io = makeIo();
  const seenGameIds = [];
  const code = await main(
    ['--core-artifact', coreFile, '--execute', '--arm-a-options', armA, '--arm-b-options', armB, '--out', outFile],
    {
      ...io.deps,
      sleep: async () => {},
      runSampleFn: async (options) => {
        seenGameIds.push(options.gameId);
        return passingSampleResult(options);
      },
    },
  );
  assert.equal(code, CORE_VS_LEGACY_CLI_EXIT.OK);
  assert.equal(seenGameIds.length, ABBA_MIN_PAIRS * 4);
  assert.deepEqual(seenGameIds.slice(0, 4), ['legacy-game', 'core-game', 'core-game', 'legacy-game']);

  const report = readJsonFile(outFile);
  assert.equal(report.schema, CORE_VS_LEGACY_SCHEMA);
  assert.equal(report.mode, 'executed');
  assert.equal(report.valid, true);
  // No --window-meta: numbers retained, claim never made.
  assert.equal(report.windowValid, false);
  assert.equal(report.perfClaim, false);
  assert.notEqual(report.comparison, null);
  assert.equal(report.comparison.aArm, 'legacy');
  assert.equal(report.comparison.bArm, 'core');
  assert.equal(report.coreArtifact.artifact.sha256, VALID_SHA256);
  assert.equal(report.evidence.armA.length, ABBA_MIN_PAIRS * 2);
  assert.equal(report.evidence.armB.length, ABBA_MIN_PAIRS * 2);
});

test('M124 CLI execute with valid window meta reaches windowValid; require flag gates exit', async (t) => {
  const dir = tmpDir(t);
  const coreFile = writeJsonFile(dir, 'core.json', validCoreArtifact());
  const armA = writeJsonFile(dir, 'a.json', { gameId: 'legacy-game' });
  const armB = writeJsonFile(dir, 'b.json', { gameId: 'core-game' });
  const windowFile = writeJsonFile(dir, 'window.json', validWindowMeta());
  const io = makeIo();
  const deps = {
    ...io.deps,
    sleep: async () => {},
    runSampleFn: async (options) => passingSampleResult(options),
  };

  const okFile = path.join(dir, 'ok.json');
  const okCode = await main(
    ['--core-artifact', coreFile, '--execute', '--arm-a-options', armA, '--arm-b-options', armB, '--window-meta', windowFile, '--out', okFile, '--require-valid-window'],
    deps,
  );
  assert.equal(okCode, CORE_VS_LEGACY_CLI_EXIT.OK);
  const okReport = readJsonFile(okFile);
  assert.equal(okReport.valid, true);
  assert.equal(okReport.windowValid, true);

  const refFile = path.join(dir, 'ref.json');
  const refCode = await main(
    ['--core-artifact', coreFile, '--execute', '--arm-a-options', armA, '--arm-b-options', armB, '--out', refFile, '--require-valid-window'],
    deps,
  );
  assert.equal(refCode, CORE_VS_LEGACY_CLI_EXIT.INVALID_RESULT);
  const refReport = readJsonFile(refFile);
  assert.equal(refReport.valid, true);
  assert.equal(refReport.windowValid, false);
});

test('M124 CLI help and argument errors use exit codes 0/2', async (t) => {
  const dir = tmpDir(t);
  const io = makeIo();
  const helpCode = await main(['--help'], io.deps);
  assert.equal(helpCode, CORE_VS_LEGACY_CLI_EXIT.OK);
  assert.ok(io.out.some((line) => /Usage:/.test(line)));

  const badCode = await main(['--core-artifact', path.join(dir, 'missing.json'), '--out', path.join(dir, 'x.json')], io.deps);
  assert.equal(badCode, CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS);
  assert.ok(io.err.some((line) => /cannot read --core-artifact file/.test(line)));
});

test('M124 dependency keys are exported and frozen', () => {
  assert.deepEqual([...CORE_VS_LEGACY_DEP_KEYS], ['executeRun', 'sleep', 'now']);
  assert.equal(Object.isFrozen(CORE_VS_LEGACY_INPUT_KEYS), true);
  assert.equal(Object.isFrozen(CORE_VS_LEGACY_ARMS), true);
  assert.equal(Object.isFrozen(CORE_CAPABILITY_BITS), true);
});
