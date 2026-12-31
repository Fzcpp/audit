/**
 * M124: core-vs-legacy arm configuration + unified-core artifact metadata
 * validation for the air-perf ABBA/hardware measurement tooling.
 *
 * The unified persistent core (`crates/audit-core/dist-v5/audit_core.wasm`,
 * ABI 5, ADR-030) is the "core" arm; the per-kernel legacy artifacts are the
 * "legacy" arm. This module pins that arm configuration (exactly
 * ['legacy', 'core'], A=legacy / B=core in that order) and validates the
 * caller's unified-core artifact *metadata* before any paired measurement
 * is allowed to run:
 *
 *   exportCount  == live total export count of the committed ABI 5 core wasm,
 *                   measured with `WebAssembly.Module.exports` on the path
 *                   from `core-loader.mjs` (`CORE_WASM_RELATIVE_PATH`); never
 *                   a hardcoded integer, so linker-global changes cannot
 *                   drift the pin. The live contract check also requires all
 *                   CORE_FUNCTION_EXPORTS, memory=1, 0 imports, abi=5 and
 *                   capabilities=0x7ffffffe.
 *   importCount  == 0
 *   memoryCount  == 1
 *   capabilities == 0x7ffffffe (ABI 5 known mask bits 1..30, probed live via
 *                   `air_core_capabilities()`; bit 0 reserved and must be 0,
 *                   unknown bits are rejected)
 *   rawBytes     positive integer (uncompressed .wasm size)
 *   brBytes      positive integer, <= rawBytes (.wasm.br twin size)
 *   sha256       lowercase hex sha256 of the raw .wasm bytes
 *   label        short non-empty artifact label (no paths)
 *
 * Fail-closed contract (mirrors the M30/M65 doctrine): non-plain objects,
 * accessor/symbol keys, unknown keys, missing/wrong-typed/out-of-range
 * fields and any deviation from the pinned expectations are recorded as
 * reasons and reject the metadata. A forged or malformed artifact can
 * never reach the executor: `runCoreVsLegacyMeasurement` returns
 * valid:false / windowSafe:false with comparison:null without calling
 * `executeRun` at all.
 *
 * Honesty boundary: this is L1 *metadata* validation (`verification:
 * 'metadata-only'` in every artifact block). Self-consistent lying JSON
 * cannot be detected here -- byte-level proof stays with the air-core-gate
 * (`tools/air-core-gate/core-gate.mjs`). `windowValid` in every report is
 * the AND of (valid artifact metadata, valid config, the evaluated clean
 * window and a valid ABBA comparison) via the wrapped hardware runner;
 * `formalGate` and `perfClaim` are always false. Unmeasured phases stay
 * honest nulls in the comparison (never a fabricated 0).
 *
 * This module never launches a browser: execution goes through the
 * caller-injected `executeRun` (in production the M47 sample-runner
 * adapter, in tests a mock), exactly like the M65 hardware runner it wraps.
 *
 * Public surface:
 *   CORE_VS_LEGACY_SCHEMA            'air-core-vs-legacy/1'
 *   CORE_VS_LEGACY_ARMS              ['legacy', 'core']
 *   EXPECTED_CORE_*                  live-probed ABI 5 artifact expectations
 *   validateCoreArtifactMetadata(meta) -> { valid, reasons, expected, actual, artifact }
 *   validateCoreVsLegacyConfig(input)  -> { valid, reasons, arms, pairs, seed }
 *   buildCoreVsLegacyPlan(input)       -> frozen plan-only report
 *   runCoreVsLegacyMeasurement(input, deps) -> Promise<frozen report>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
  buildAbbaPairedSchedule,
} from './abba-runner.mjs';
import { ABBA_PAIRS_CAP } from './pure-stats.mjs';
import {
  HARDWARE_MEASURE_REPORT_SCHEMA,
  evaluateCleanWindowMetadata,
  runHardwareMeasurement,
} from './hardware-measure-runner.mjs';
import {
  CORE_ABI_VERSION,
  CORE_CAPABILITY_BITS as CORE_LOADER_CAPABILITY_BITS,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_FUNCTION_EXPORTS,
  CORE_MEMORY_EXPORT,
  CORE_WASM_RELATIVE_PATH,
} from '../../src/air-kernel-core/core-loader.mjs';

export const CORE_VS_LEGACY_SCHEMA = 'air-core-vs-legacy/1';
export const CORE_VS_LEGACY_CONFIG = 'core-vs-legacy';
export const CORE_VS_LEGACY_ARMS = Object.freeze(['legacy', 'core']);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CORE_WASM_ARTIFACT_PATH = path.resolve(REPO_ROOT, CORE_WASM_RELATIVE_PATH);

function probeLiveCoreContract() {
  const problems = [];
  const live = {
    ok: false,
    exportCount: null,
    functionCount: null,
    memoryCount: null,
    importCount: null,
    abiVersion: null,
    capabilities: null,
    missingFunctionExports: null,
    problems,
  };
  let bytes;
  try {
    bytes = fs.readFileSync(CORE_WASM_ARTIFACT_PATH);
  } catch (err) {
    problems.push(`cannot read live ABI ${CORE_ABI_VERSION} core wasm at ${CORE_WASM_RELATIVE_PATH}: ${err && err.message ? err.message : String(err)}`);
    return live;
  }
  let moduleObj;
  try {
    moduleObj = new WebAssembly.Module(bytes);
  } catch (err) {
    problems.push(`cannot compile live ABI ${CORE_ABI_VERSION} core wasm at ${CORE_WASM_RELATIVE_PATH}: ${err && err.message ? err.message : String(err)}`);
    return live;
  }
  const exportsList = WebAssembly.Module.exports(moduleObj);
  const importsList = WebAssembly.Module.imports(moduleObj);
  const exportNames = new Set(exportsList.map((entry) => entry.name));
  const functionNames = new Set(exportsList.filter((entry) => entry.kind === 'function').map((entry) => entry.name));
  live.exportCount = exportsList.length;
  live.functionCount = functionNames.size;
  live.memoryCount = exportsList.filter((entry) => entry.kind === 'memory').length;
  live.importCount = importsList.length;
  live.missingFunctionExports = CORE_FUNCTION_EXPORTS.filter((name) => !functionNames.has(name));

  if (live.importCount !== 0) {
    problems.push(`live core wasm imports ${live.importCount} item(s); the unified core must have 0 imports`);
  }
  if (live.functionCount !== CORE_FUNCTION_EXPORT_COUNT) {
    problems.push(`live core wasm exports ${live.functionCount} function(s); core-loader pins ${CORE_FUNCTION_EXPORT_COUNT}`);
  }
  if (live.missingFunctionExports.length > 0) {
    problems.push(`live core wasm is missing ${live.missingFunctionExports.length} required function export(s): ${live.missingFunctionExports.join(', ')}`);
  }
  if (live.memoryCount !== 1) {
    problems.push(`live core wasm exports ${live.memoryCount} memory export(s); exactly 1 (${CORE_MEMORY_EXPORT}) is required`);
  } else if (!exportNames.has(CORE_MEMORY_EXPORT)) {
    problems.push(`live core wasm memory export is not named "${CORE_MEMORY_EXPORT}"`);
  }

  try {
    const instance = new WebAssembly.Instance(moduleObj, {});
    const abiVersion = instance.exports.air_core_abi_version();
    const capabilities = instance.exports.air_core_capabilities() >>> 0;
    live.abiVersion = abiVersion;
    live.capabilities = capabilities;
    if (abiVersion !== CORE_ABI_VERSION) {
      problems.push(`live core wasm reports abi ${abiVersion}; ABI ${CORE_ABI_VERSION} is required`);
    }
    if ((capabilities & CORE_LOADER_CAPABILITY_BITS.RESERVED) !== 0) {
      problems.push(`live core wasm capabilities 0x${capabilities.toString(16)} set reserved bit 0`);
    }
    if (((capabilities & ~CORE_LOADER_CAPABILITY_BITS.KNOWN_MASK) >>> 0) !== 0) {
      problems.push(`live core wasm capabilities 0x${capabilities.toString(16)} carry bits outside the ABI ${CORE_ABI_VERSION} known mask 0x${CORE_LOADER_CAPABILITY_BITS.KNOWN_MASK.toString(16)}`);
    }
  } catch (err) {
    problems.push(`cannot instantiate live ABI ${CORE_ABI_VERSION} core wasm to probe abi/capabilities: ${err && err.message ? err.message : String(err)}`);
    return live;
  }

  live.ok = problems.length === 0;
  return live;
}

const LIVE_CORE_PROBE = probeLiveCoreContract();

export const EXPECTED_CORE_EXPORT_COUNT = LIVE_CORE_PROBE.exportCount;
export const EXPECTED_CORE_IMPORT_COUNT = LIVE_CORE_PROBE.importCount;
export const EXPECTED_CORE_MEMORY_COUNT = LIVE_CORE_PROBE.memoryCount;
export const EXPECTED_CORE_CAPABILITIES = LIVE_CORE_PROBE.capabilities;
export const EXPECTED_CORE_ABI_VERSION = LIVE_CORE_PROBE.abiVersion;
export const EXPECTED_CORE_FUNCTION_EXPORT_COUNT = LIVE_CORE_PROBE.functionCount;
const EXPECTED_CORE_CAPABILITIES_HEX = `0x${EXPECTED_CORE_CAPABILITIES.toString(16)}`;
const EXPECTED_CORE_KNOWN_MASK_HEX = `0x${CORE_LOADER_CAPABILITY_BITS.KNOWN_MASK.toString(16)}`;

const CAPABILITY_BIT_LABELS = Object.freeze([
  ['layout', 'LAYOUT'],
  ['style', 'STYLE'],
  ['render', 'RENDER'],
  ['font', 'FONT'],
  ['sharedMemory', 'SHARED_MEMORY'],
  ['zeroCopyArena', 'ZERO_COPY_ARENA'],
  ['text', 'TEXT'],
  ['hitTest', 'HIT_TEST'],
  ['svg', 'SVG'],
  ['anim', 'ANIM'],
  ['renderExt', 'RENDER_EXT'],
  ['arenaHandoff', 'ARENA_HANDOFF'],
  ['renderFiltersGroups', 'RENDER_FILTERS_GROUPS'],
  ['renderResources', 'RENDER_RESOURCES'],
  ['renderS2fContext', 'RENDER_S2F_CONTEXT'],
  ['renderS2iInstanceRange', 'RENDER_S2I_INSTANCE_RANGE'],
  ['renderGeomClip', 'RENDER_GEOM_CLIP'],
  ['layoutText', 'LAYOUT_TEXT'],
  ['styleSelectorParse', 'STYLE_SELECTOR_PARSE'],
  ['svgQuery', 'SVG_QUERY'],
  ['fontAtlasPlan', 'FONT_ATLAS_PLAN'],
  ['renderFilterMatrix', 'RENDER_FILTER_MATRIX'],
  ['renderBgGeometry', 'RENDER_BG_GEOMETRY'],
  ['layoutStickyV1', 'LAYOUT_STICKY_V1'],
  ['styleSelectorQuery', 'STYLE_SELECTOR_QUERY'],
  ['renderFilterStepMatrix', 'RENDER_FILTER_STEP_MATRIX'],
  ['renderBgConic', 'RENDER_BG_CONIC'],
  ['renderGroupBounds', 'RENDER_GROUP_BOUNDS'],
  ['styleValuesParse', 'STYLE_VALUES_PARSE'],
  ['styleInlineParse', 'STYLE_INLINE_PARSE'],
]);

export const CORE_CAPABILITY_BITS = Object.freeze({
  reserved: CORE_LOADER_CAPABILITY_BITS.RESERVED,
  ...Object.fromEntries(CAPABILITY_BIT_LABELS.map(([label, key]) => [label, CORE_LOADER_CAPABILITY_BITS[key]])),
  knownMask: CORE_LOADER_CAPABILITY_BITS.KNOWN_MASK,
});

const CAPABILITY_BIT_NAMES = Object.freeze(
  CAPABILITY_BIT_LABELS.map(([label, key]) => [label, CORE_LOADER_CAPABILITY_BITS[key]]),
);

export const CORE_ARTIFACT_KEYS = Object.freeze([
  'exportCount',
  'importCount',
  'memoryCount',
  'capabilities',
  'rawBytes',
  'brBytes',
  'sha256',
  'label',
]);
export const CORE_VS_LEGACY_CONFIG_KEYS = Object.freeze(['arms', 'pairs', 'seed']);
export const CORE_VS_LEGACY_PLAN_INPUT_KEYS = Object.freeze(['arms', 'pairs', 'seed', 'coreArtifact']);
export const CORE_VS_LEGACY_INPUT_KEYS = Object.freeze([
  'arms',
  'pairs',
  'seed',
  'coreArtifact',
  'windowMeta',
  'requireHardwareGpu',
  'cpuDriftTolerance',
]);
export const CORE_VS_LEGACY_DEP_KEYS = Object.freeze(['executeRun', 'sleep', 'now']);
export const CORE_ARTIFACT_VERIFICATION = 'metadata-only';
export const CORE_VS_LEGACY_FORMAL_GATE_NOTE = 'formalGate=false and perfClaim=false mark this report as NOT a formal milestone acceptance report; windowValid is true only when the unified-core artifact metadata is valid AND the enclosing hardware-GPU clean window was valid per the air-perf window protocol AND the ABBA comparison had enough paired rounds. Artifact validation is metadata-only (verification=metadata-only); byte-level proof stays with the air-core-gate.';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return String(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function snapshotPlainObject(obj, subject, reasons) {
  if (!isPlainObject(obj)) {
    reasons.push(`${subject} must be a plain object (Object.prototype or null prototype; got ${show(obj)})`);
    return null;
  }
  try {
    const symbols = Object.getOwnPropertySymbols(obj);
    if (symbols.length > 0) {
      reasons.push(`${subject} must not have symbol keys (got ${symbols.map((s) => String(s)).join(', ')})`);
      return null;
    }
    const accessors = [];
    for (const key of Object.getOwnPropertyNames(obj)) {
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) accessors.push(key);
    }
    if (accessors.length > 0) {
      reasons.push(`${subject} must not have accessor (getter/setter) keys (got ${accessors.join(', ')})`);
      return null;
    }
    const snap = Object.create(null);
    for (const key of Object.keys(obj)) snap[key] = obj[key];
    return snap;
  } catch (err) {
    reasons.push(`${subject} could not be inspected: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

function checkUnknownKeys(obj, allowed, subject, reasons) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      reasons.push(`${subject} has unknown key ${show(key)} (allowed: ${allowed.join(', ')})`);
    }
  }
}

function liveCoreContractReasons() {
  return LIVE_CORE_PROBE.problems.map((problem) => `live unified-core contract: ${problem}`);
}

function expectedCoreArtifact() {
  return {
    exportCount: EXPECTED_CORE_EXPORT_COUNT,
    importCount: EXPECTED_CORE_IMPORT_COUNT,
    memoryCount: EXPECTED_CORE_MEMORY_COUNT,
    capabilities: EXPECTED_CORE_CAPABILITIES,
  };
}

function emptyActualCoreArtifact() {
  return {
    exportCount: null,
    importCount: null,
    memoryCount: null,
    capabilities: null,
    rawBytes: null,
    brBytes: null,
    sha256: null,
    label: null,
  };
}

/**
 * Validate unified-core artifact metadata fail-closed. Never throws on
 * malformed input: every problem is recorded in `reasons` and `valid` is
 * false with `artifact: null`. `actual` echoes the sanitized field values
 * (null where missing/malformed) so a report can show expected-vs-actual
 * without trusting the caller's object after the call.
 */
export function validateCoreArtifactMetadata(meta, subject = 'coreArtifact') {
  const reasons = liveCoreContractReasons();
  const expected = expectedCoreArtifact();
  const actual = emptyActualCoreArtifact();
  if (meta === undefined) {
    reasons.push(`${subject} is required (unified-core artifact metadata must be supplied; a core-vs-legacy run without it is refused)`);
    return deepFreeze({ valid: false, reasons, expected, actual, artifact: null, verification: CORE_ARTIFACT_VERIFICATION });
  }
  const snap = snapshotPlainObject(meta, subject, reasons);
  if (snap === null) {
    return deepFreeze({ valid: false, reasons, expected, actual, artifact: null, verification: CORE_ARTIFACT_VERIFICATION });
  }
  checkUnknownKeys(snap, CORE_ARTIFACT_KEYS, subject, reasons);

  function countField(key, expectedValue) {
    const raw = snap[key];
    if (raw === undefined) {
      reasons.push(`${subject}.${key} is required (expected ${expectedValue}; got undefined)`);
      return;
    }
    if (!Number.isInteger(raw) || raw < 0) {
      reasons.push(`${subject}.${key} must be a non-negative integer (expected ${expectedValue}; got ${show(raw)})`);
      return;
    }
    actual[key] = raw;
    if (raw !== expectedValue) {
      reasons.push(`${subject}.${key} must be ${expectedValue} for the unified core artifact (got ${raw})`);
    }
  }
  countField('exportCount', EXPECTED_CORE_EXPORT_COUNT);
  countField('importCount', EXPECTED_CORE_IMPORT_COUNT);
  countField('memoryCount', EXPECTED_CORE_MEMORY_COUNT);

  const capabilitiesRaw = snap.capabilities;
  if (capabilitiesRaw === undefined) {
    reasons.push(`${subject}.capabilities is required (expected ${EXPECTED_CORE_CAPABILITIES_HEX} for ABI ${CORE_ABI_VERSION}; got undefined)`);
  } else if (!Number.isInteger(capabilitiesRaw) || capabilitiesRaw < 0 || capabilitiesRaw > 0xffffffff) {
    reasons.push(`${subject}.capabilities must be a uint32 integer bitmask (expected ${EXPECTED_CORE_CAPABILITIES_HEX}; got ${show(capabilitiesRaw)})`);
  } else {
    actual.capabilities = capabilitiesRaw;
    if (capabilitiesRaw !== EXPECTED_CORE_CAPABILITIES) {
      const bits = [];
      if ((capabilitiesRaw & CORE_CAPABILITY_BITS.reserved) !== 0) bits.push('sets reserved bit 0');
      const unknown = (capabilitiesRaw & ~CORE_CAPABILITY_BITS.knownMask) >>> 0;
      if (unknown !== 0) bits.push(`carries unknown bits 0x${unknown.toString(16)}`);
      const missing = CAPABILITY_BIT_NAMES
        .filter(([, bit]) => (capabilitiesRaw & bit) === 0)
        .map(([name]) => name);
      if (missing.length > 0) bits.push(`missing capability bit(s): ${missing.join(', ')}`);
      reasons.push(`${subject}.capabilities must be exactly ${EXPECTED_CORE_CAPABILITIES_HEX} for the ABI ${CORE_ABI_VERSION} unified core (known mask ${EXPECTED_CORE_KNOWN_MASK_HEX}; got 0x${capabilitiesRaw.toString(16)}${bits.length > 0 ? `: ${bits.join('; ')}` : ''})`);
    }
  }

  function sizeField(key, label) {
    const raw = snap[key];
    if (raw === undefined) {
      reasons.push(`${subject}.${key} is required (${label} size in bytes; got undefined)`);
      return;
    }
    if (!Number.isInteger(raw) || raw <= 0) {
      reasons.push(`${subject}.${key} must be a positive integer byte size (${label}; got ${show(raw)})`);
      return;
    }
    actual[key] = raw;
  }
  sizeField('rawBytes', 'uncompressed .wasm');
  sizeField('brBytes', 'brotli .wasm.br twin');
  if (actual.rawBytes !== null && actual.brBytes !== null && actual.brBytes > actual.rawBytes) {
    reasons.push(`${subject}.brBytes (${actual.brBytes}) must not exceed rawBytes (${actual.rawBytes}): the brotli twin of the core wasm cannot be larger than the raw artifact`);
  }

  const sha256Raw = snap.sha256;
  if (sha256Raw === undefined) {
    reasons.push(`${subject}.sha256 is required (lowercase hex sha256 of the raw .wasm bytes; got undefined)`);
  } else if (typeof sha256Raw !== 'string' || !/^[0-9a-f]{64}$/.test(sha256Raw)) {
    reasons.push(`${subject}.sha256 must be a 64-character lowercase hex sha256 digest (got ${show(sha256Raw)})`);
  } else {
    actual.sha256 = sha256Raw;
  }

  const labelRaw = snap.label;
  if (labelRaw === undefined) {
    reasons.push(`${subject}.label is required (short artifact label; got undefined)`);
  } else if (
    typeof labelRaw !== 'string'
    || labelRaw.length === 0
    || labelRaw.length > 128
    || /[/\\\u0000-\u001f\u007f]/.test(labelRaw)
  ) {
    reasons.push(`${subject}.label must be a non-empty string of at most 128 characters without path separators or control characters (got ${show(labelRaw)})`);
  } else {
    actual.label = labelRaw;
  }

  const valid = reasons.length === 0;
  const artifact = valid ? { ...actual } : null;
  return deepFreeze({ valid, reasons, expected, actual, artifact, verification: CORE_ARTIFACT_VERIFICATION });
}

function artifactReportBlock(validation) {
  return {
    provided: true,
    valid: validation.valid === true,
    reasons: validation.reasons.slice(),
    expected: { ...validation.expected },
    actual: { ...validation.actual },
    artifact: validation.artifact ? { ...validation.artifact } : null,
    verification: CORE_ARTIFACT_VERIFICATION,
  };
}

/**
 * Validate the fixed core-vs-legacy arm configuration. Input keys are
 * exactly arms/pairs/seed; arms default to (and must equal) exactly
 * ['legacy', 'core'] -- swapped, duplicated or custom labels fail closed.
 */
export function validateCoreVsLegacyConfig(input = {}, subject = 'input') {
  const reasons = [];
  const snap = snapshotPlainObject(input, subject, reasons);
  if (snap === null) {
    return deepFreeze({ valid: false, reasons, arms: null, pairs: null, seed: null });
  }
  checkUnknownKeys(snap, CORE_VS_LEGACY_CONFIG_KEYS, subject, reasons);

  let arms = null;
  const armsRaw = snap.arms === undefined ? CORE_VS_LEGACY_ARMS : snap.arms;
  if (!Array.isArray(armsRaw) || armsRaw.length !== 2 || typeof armsRaw[0] !== 'string' || typeof armsRaw[1] !== 'string') {
    reasons.push(`${subject}.arms must be exactly ${JSON.stringify([...CORE_VS_LEGACY_ARMS])} for the core-vs-legacy configuration (got ${show(armsRaw)})`);
  } else if (armsRaw[0] !== CORE_VS_LEGACY_ARMS[0] || armsRaw[1] !== CORE_VS_LEGACY_ARMS[1]) {
    reasons.push(`${subject}.arms must be exactly ${JSON.stringify([...CORE_VS_LEGACY_ARMS])} (A=legacy, B=core) for the core-vs-legacy configuration (got ${show(armsRaw)})`);
  } else {
    arms = [armsRaw[0], armsRaw[1]];
  }

  let pairs = null;
  const pairsRaw = snap.pairs === undefined ? ABBA_MIN_PAIRS : snap.pairs;
  if (!Number.isInteger(pairsRaw) || pairsRaw < ABBA_MIN_PAIRS || pairsRaw > ABBA_PAIRS_CAP) {
    reasons.push(`${subject}.pairs (ABBA pair blocks; each arm is sampled 2*pairs times) must be an integer in [${ABBA_MIN_PAIRS}, ${ABBA_PAIRS_CAP}] (got ${show(pairsRaw)})`);
  } else {
    pairs = pairsRaw;
  }

  let seed = null;
  const seedRaw = snap.seed === undefined ? ABBA_DEFAULT_SEED : snap.seed;
  if (!Number.isInteger(seedRaw) || seedRaw < 0 || seedRaw > 0xffffffff) {
    reasons.push(`${subject}.seed must be an unsigned 32-bit integer in [0, 4294967295] (got ${show(seedRaw)})`);
  } else {
    seed = seedRaw;
  }

  return deepFreeze({ valid: reasons.length === 0, reasons, arms, pairs, seed });
}

function buildScheduleForConfig(config) {
  if (!config || config.valid !== true) return null;
  const schedule = buildAbbaPairedSchedule({ arms: config.arms, pairs: config.pairs, seed: config.seed });
  return schedule && schedule.valid === true ? schedule : null;
}

/**
 * Build the plan-only core-vs-legacy report: validates the fixed arm
 * configuration and the core artifact metadata and records the ABBA
 * schedule. Executes nothing; windowValid/perfClaim stay false.
 */
export function buildCoreVsLegacyPlan(input = {}) {
  const reasons = [];
  const snap = snapshotPlainObject(input, 'input', reasons);
  let config = { valid: false, reasons: [], arms: null, pairs: null, seed: null };
  let artifactValidation = validateCoreArtifactMetadata(undefined);
  if (snap !== null) {
    checkUnknownKeys(snap, CORE_VS_LEGACY_PLAN_INPUT_KEYS, 'input', reasons);
    config = validateCoreVsLegacyConfig({ arms: snap.arms, pairs: snap.pairs, seed: snap.seed });
    artifactValidation = validateCoreArtifactMetadata(snap.coreArtifact);
  }
  const schedule = buildScheduleForConfig(config);
  const valid = snap !== null && reasons.length === 0 && config.valid === true && artifactValidation.valid === true && schedule !== null;
  const outReasons = reasons.slice();
  for (const r of config.reasons) outReasons.push(r);
  for (const r of artifactValidation.reasons) outReasons.push(`coreArtifact: ${r}`);
  if (snap !== null && config.valid === true && artifactValidation.valid === true && schedule === null) {
    outReasons.push('ABBA schedule could not be built for the validated configuration');
  }
  return deepFreeze({
    schema: CORE_VS_LEGACY_SCHEMA,
    tool: 'air-core-vs-legacy',
    config: CORE_VS_LEGACY_CONFIG,
    mode: 'plan-only',
    valid,
    windowValid: false,
    cleanWindowClaimed: false,
    formalGate: false,
    perfClaim: false,
    formalGateNote: CORE_VS_LEGACY_FORMAL_GATE_NOTE,
    arms: config.arms ? config.arms.slice() : null,
    pairs: config.pairs,
    seed: config.seed,
    coreArtifact: artifactReportBlock(artifactValidation),
    plannedCount: schedule ? schedule.runs.length : 0,
    executedCount: 0,
    measuredPhaseSamples: null,
    schedule,
    comparison: null,
    executedRuns: [],
    unmeasuredPhases: [],
    reasons: outReasons,
  });
}

function safeIsoFromNow(depSnap) {
  let ms = null;
  try {
    if (depSnap && typeof depSnap.now === 'function') ms = depSnap.now();
    else if (depSnap) ms = Date.now();
  } catch {
    ms = null;
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function buildCoreVsLegacyReport({
  valid,
  windowValid,
  cleanWindow,
  generatedAt,
  config,
  schedule,
  artifactValidation,
  hardwareResult,
  reasons,
}) {
  const cleanWindowBlock = cleanWindow === null || cleanWindow === undefined ? null : {
    provided: cleanWindow.provided === true,
    windowValid: cleanWindow.windowValid === true,
    reasons: Array.isArray(cleanWindow.reasons) ? cleanWindow.reasons.slice() : [],
    metrics: cleanWindow.metrics && typeof cleanWindow.metrics === 'object' ? { ...cleanWindow.metrics } : null,
  };
  const hwMetrics = (cleanWindowBlock && cleanWindowBlock.metrics) || {};
  const gpu = hardwareResult && hardwareResult.gpu && typeof hardwareResult.gpu === 'object'
    ? { ...hardwareResult.gpu }
    : {
      renderer: typeof hwMetrics.gpuRenderer === 'string' ? hwMetrics.gpuRenderer : null,
      isHardwareGpu: typeof hwMetrics.isHardwareGpu === 'boolean' ? hwMetrics.isHardwareGpu : null,
      requireHardwareGpu: typeof hwMetrics.requireHardwareGpu === 'boolean' ? hwMetrics.requireHardwareGpu : null,
    };
  return deepFreeze({
    schema: CORE_VS_LEGACY_SCHEMA,
    tool: 'air-core-vs-legacy',
    config: CORE_VS_LEGACY_CONFIG,
    mode: 'executed',
    valid: valid === true,
    windowValid: windowValid === true,
    cleanWindowClaimed: cleanWindowBlock ? cleanWindowBlock.windowValid === true : false,
    formalGate: false,
    perfClaim: false,
    formalGateNote: CORE_VS_LEGACY_FORMAL_GATE_NOTE,
    generatedAt: typeof generatedAt === 'string' ? generatedAt : null,
    arms: config && config.arms ? config.arms.slice() : (hardwareResult && Array.isArray(hardwareResult.arms) ? hardwareResult.arms.slice() : null),
    pairs: config && config.pairs !== null ? config.pairs : (hardwareResult ? hardwareResult.pairs : null),
    seed: config && config.seed !== null ? config.seed : (hardwareResult ? hardwareResult.seed : null),
    coreArtifact: artifactReportBlock(artifactValidation),
    legacyArm: { arm: CORE_VS_LEGACY_ARMS[0], artifactDeclared: false },
    plannedCount: schedule ? schedule.runs.length : (hardwareResult && typeof hardwareResult.plannedCount === 'number' ? hardwareResult.plannedCount : 0),
    executedCount: hardwareResult && typeof hardwareResult.executedCount === 'number' ? hardwareResult.executedCount : 0,
    measuredPhaseSamples: hardwareResult && typeof hardwareResult.measuredPhaseSamples === 'number' ? hardwareResult.measuredPhaseSamples : null,
    schedule: schedule || (hardwareResult ? hardwareResult.schedule : null),
    cleanWindow: cleanWindowBlock,
    windowMeta: hardwareResult && hardwareResult.windowMeta !== undefined
      ? hardwareResult.windowMeta
      : (cleanWindow && cleanWindow.snapshot !== undefined ? cleanWindow.snapshot : null),
    windowMetaProblems: hardwareResult && Array.isArray(hardwareResult.windowMetaProblems)
      ? hardwareResult.windowMetaProblems.slice()
      : (cleanWindow && Array.isArray(cleanWindow.problems) ? cleanWindow.problems.slice() : []),
    gpu,
    hardware: hardwareResult ? {
      schema: HARDWARE_MEASURE_REPORT_SCHEMA,
      tool: 'air-hardware-measure',
      valid: hardwareResult.valid === true,
      windowValid: hardwareResult.windowValid === true,
    } : null,
    comparison: hardwareResult ? hardwareResult.comparison : null,
    executedRuns: hardwareResult && Array.isArray(hardwareResult.executedRuns) ? hardwareResult.executedRuns : [],
    unmeasuredPhases: hardwareResult && Array.isArray(hardwareResult.unmeasuredPhases) ? hardwareResult.unmeasuredPhases.slice() : [],
    reasons: Array.isArray(reasons) ? reasons.slice() : [],
  });
}

/**
 * Run one core-vs-legacy ABBA measurement with an injected driver.
 *
 * input keys (CORE_VS_LEGACY_INPUT_KEYS; unknown keys fail closed):
 *   arms       must be exactly ['legacy', 'core'] when provided
 *              (default ['legacy', 'core'], A=legacy / B=core)
 *   pairs      ABBA pair blocks integer in [15, 1000] (default 15)
 *   seed       unsigned 32-bit scheduling seed (default 1592594996)
 *   coreArtifact unified-core artifact metadata, REQUIRED and validated
 *              fail-closed against the live ABI 5 core wasm contract
 *              (exportCount/importCount/memoryCount/capabilities probed from
 *              `CORE_WASM_RELATIVE_PATH` + raw/br sizes + sha256 + label);
 *              malformed/forged metadata refuses before any execution
 *   windowMeta raw clean-window metadata evaluated via the hardware
 *              runner's window protocol (missing => reference-only)
 *   requireHardwareGpu boolean (default true)
 *   cpuDriftTolerance optional protocol override (default 0.15); a
 *              cpuDriftTolerance inside windowMeta is ignored downstream
 *
 * deps keys (CORE_VS_LEGACY_DEP_KEYS):
 *   executeRun async ({ run, arm, runIndex }) => { timings } -- required
 *   sleep      optional (ms) => Promise
 *   now        optional () => epoch ms for report.generatedAt
 *
 * Returns a deep-frozen report (schema air-core-vs-legacy/1). Never throws
 * for invalid inputs/driver failures: failures produce valid:false,
 * windowValid:false, perfClaim:false, comparison:null with explicit
 * reasons, and `executeRun` is never called when the configuration or the
 * core artifact metadata is invalid.
 */
export async function runCoreVsLegacyMeasurement(input = {}, deps = {}) {
  const reasons = [];
  const inputSnap = snapshotPlainObject(input, 'input', reasons);
  let config = { valid: false, reasons: [], arms: null, pairs: null, seed: null };
  let artifactValidation = validateCoreArtifactMetadata(undefined);
  let requireHardwareGpu = true;
  let cpuDriftTolerance;
  let windowMetaRaw = null;

  const depReasons = [];
  const depSnap = snapshotPlainObject(deps, 'deps', depReasons);
  if (depSnap !== null) {
    checkUnknownKeys(depSnap, CORE_VS_LEGACY_DEP_KEYS, 'deps', depReasons);
    if (typeof depSnap.executeRun !== 'function') {
      depReasons.push('deps.executeRun must be a function ({ run, arm, runIndex }) => { timings }');
    }
    if (depSnap.sleep !== undefined && typeof depSnap.sleep !== 'function') {
      depReasons.push('deps.sleep must be a function (ms) => Promise when provided');
    }
    if (depSnap.now !== undefined && typeof depSnap.now !== 'function') {
      depReasons.push('deps.now must be a function () => epoch ms when provided');
    }
  }

  if (inputSnap !== null) {
    checkUnknownKeys(inputSnap, CORE_VS_LEGACY_INPUT_KEYS, 'input', reasons);
    config = validateCoreVsLegacyConfig({ arms: inputSnap.arms, pairs: inputSnap.pairs, seed: inputSnap.seed });
    artifactValidation = validateCoreArtifactMetadata(inputSnap.coreArtifact);
    if (inputSnap.requireHardwareGpu !== undefined) {
      if (typeof inputSnap.requireHardwareGpu !== 'boolean') {
        reasons.push(`input.requireHardwareGpu must be a boolean when provided (got ${show(inputSnap.requireHardwareGpu)})`);
      } else {
        requireHardwareGpu = inputSnap.requireHardwareGpu;
      }
    }
    if (inputSnap.cpuDriftTolerance !== undefined) {
      if (typeof inputSnap.cpuDriftTolerance !== 'number' || !Number.isFinite(inputSnap.cpuDriftTolerance) || inputSnap.cpuDriftTolerance < 0) {
        reasons.push(`input.cpuDriftTolerance must be a finite number >= 0 when provided (got ${show(inputSnap.cpuDriftTolerance)})`);
      } else {
        cpuDriftTolerance = inputSnap.cpuDriftTolerance;
      }
    }
    windowMetaRaw = inputSnap.windowMeta !== undefined ? inputSnap.windowMeta : null;
  }
  for (const r of config.reasons) reasons.push(r);
  for (const r of artifactValidation.reasons) reasons.push(`coreArtifact: ${r}`);
  for (const r of depReasons) reasons.push(r);

  const schedule = buildScheduleForConfig(config);
  const cleanWindow = evaluateCleanWindowMetadata(windowMetaRaw, { requireHardwareGpu, cpuDriftTolerance });
  const generatedAt = safeIsoFromNow(depSnap);

  if (reasons.length > 0) {
    // Fail closed before any execution: a forged core artifact or a
    // non core-vs-legacy arm configuration must never reach the driver.
    for (const r of cleanWindow.reasons) reasons.push(`clean window: ${r}`);
    return buildCoreVsLegacyReport({
      valid: false,
      windowValid: false,
      cleanWindow,
      generatedAt,
      config,
      schedule,
      artifactValidation,
      hardwareResult: null,
      reasons,
    });
  }

  const runnerDeps = { executeRun: depSnap.executeRun };
  if (typeof depSnap.sleep === 'function') runnerDeps.sleep = depSnap.sleep;
  if (typeof depSnap.now === 'function') runnerDeps.now = depSnap.now;

  let hardwareResult;
  try {
    hardwareResult = await runHardwareMeasurement(
      {
        arms: config.arms,
        pairs: config.pairs,
        seed: config.seed,
        windowMeta: windowMetaRaw,
        requireHardwareGpu,
        ...(cpuDriftTolerance !== undefined ? { cpuDriftTolerance } : {}),
      },
      runnerDeps,
    );
  } catch (err) {
    const outReasons = [`hardware measurement threw: ${err && err.message ? err.message : String(err)}`];
    for (const r of cleanWindow.reasons) outReasons.push(`clean window: ${r}`);
    return buildCoreVsLegacyReport({
      valid: false,
      windowValid: false,
      cleanWindow,
      generatedAt,
      config,
      schedule,
      artifactValidation,
      hardwareResult: null,
      reasons: outReasons,
    });
  }

  const valid = hardwareResult.valid === true && artifactValidation.valid === true;
  const windowValid = valid && hardwareResult.windowValid === true && cleanWindow.windowValid === true;
  const outReasons = [];
  for (const r of hardwareResult.reasons || []) outReasons.push(r);
  if (hardwareResult.valid === true && !windowValid && cleanWindow.windowValid !== true) {
    outReasons.push('reference-only: clean-window claim not made (see cleanWindow.reasons)');
  }
  return buildCoreVsLegacyReport({
    valid,
    windowValid,
    cleanWindow,
    generatedAt: typeof hardwareResult.generatedAt === 'string' ? hardwareResult.generatedAt : generatedAt,
    config,
    schedule: hardwareResult.schedule || schedule,
    artifactValidation,
    hardwareResult,
    reasons: outReasons,
  });
}
