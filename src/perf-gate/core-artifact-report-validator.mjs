/**
 * Unified-core artifact report validator (pure JS, browser-safe).
 *
 * Validates the *form and claims* of structured reports describing the
 * single unified persistent-core artifact (`audit_core.wasm` +
 * `audit_core.wasm.br`, ADR-030) before any number in them is trusted as
 * evidence. The report contract (`audit-core-artifact/1`) is:
 *
 * - `core` / `coreBr`  fixed artifact names `audit_core.wasm` /
 *   `audit_core.wasm.br` (the brotli twin must be derived from `core`).
 * - `rawBytes` / `brotliBytes`  positive integer byte sizes of the raw and
 *   brotli artifacts (`originalBytes` / `compressedBytes` accepted as
 *   aliases, mirroring the core-pack manifest naming; two different values
 *   for one size conflict and fail closed). `savedBytes`, when published,
 *   must equal `rawBytes - brotliBytes` exactly.
 * - `exportCount` must be exactly 112, `importCount` exactly 0 and
 *   `memoryCount` exactly 1 (single shared memory).
 * - `capabilities` is the `air_core_capabilities` u32 bitmask and must be
 *   exactly the expected mask 126 (LAYOUT|STYLE|RENDER|FONT|
 *   SHARED_MEMORY|ZERO_COPY_ARENA, reserved bit 0 clear, no unknown bits).
 * - `budgets`, when published, must carry exactly the three budget fields
 *   (`rawBytes`, `brotliBytes`, `singlePackageBytes`), each a positive
 *   integer at or below the official 4 MiB package limit; the recomputed
 *   budget verdict is AND-ed with any declared `budgetsPass` / `pass`.
 *
 * Fail-closed doctrine (mirrors final-form-report-validator.mjs):
 * - The report is snapshotted first by descriptor-based cloning: accessor
 *   keys, symbol keys, cycles, non-plain objects and non-finite numbers are
 *   recorded as problems and never invoked/trusted. All checks read only
 *   the acyclic snapshot, so hostile getters cannot throw through or drift
 *   between a first and a second read.
 * - Unknown keys fail closed at every level (top level and `budgets`);
 *   missing or mistyped required fields fail closed with no JS truthiness
 *   coercion (`"112"`, `true`, `null` never pass a numeric gate).
 * - Drift never washes green: a declared `pass: true` is only believed when
 *   every recomputed check (names, sizes, counts, capabilities, budgets)
 *   agrees. This is an L1-static-bytes artifact report: it never makes a
 *   clean-window or perf claim, so `windowValid: true` / `perfClaim: true`
 *   are forged evidence.
 * - No threshold can be relaxed here: there is deliberately no options
 *   surface. Budgets may only be tightened below the official limit.
 *
 * Scope note: this validator checks the report's declared artifact facts
 * for internal coherence and against the pinned expectations above. It
 * does not re-read the wasm bytes (byte-level round-trip and budget
 * recomputation against files live in tools/wasm-pack/core-pack.mjs
 * `validateCoreManifest`); `sha256` / `brotliSha256`, when published, are
 * format-checked only.
 *
 * @module src/perf-gate/core-artifact-report-validator.mjs
 */

const READ_FAILED = Symbol('core-artifact-validator-read-failed');

function hasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  } catch {
    return false;
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function formatValue(value) {
  if (value === READ_FAILED) return '[unreadable]';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === undefined) return 'undefined';
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : String(value);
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

// ---------------------------------------------------------------------------
// Snapshot cloning: descriptor-based, never invokes getters, cycle-safe.
// (Same doctrine as final-form-report-validator.mjs cloneEvidence.)
// ---------------------------------------------------------------------------

const MAX_SNAPSHOT_DEPTH = 32;
const MAX_SNAPSHOT_NODES = 20000;

function cloneEvidence(value) {
  const problems = [];
  const state = { nodes: 0, depth: 0, tooMany: false };
  const cloned = cloneNode(value, 'report', state, problems, new Set());
  return { value: cloned, problems };
}

function cloneNode(value, label, state, problems, ancestors) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      problems.push(`${label} is a non-finite number (${String(value)}); recorded as null`);
      return null;
    }
    return value;
  }
  if (value === undefined) {
    problems.push(`${label} is undefined; recorded as null`);
    return null;
  }
  if (typeof value !== 'object') {
    problems.push(`${label} is a ${typeof value} (not plain JSON data); recorded as null`);
    return null;
  }
  if (ancestors.has(value)) {
    problems.push(`${label} contains a cycle; recorded as null`);
    return null;
  }
  if (state.nodes >= MAX_SNAPSHOT_NODES) {
    if (!state.tooMany) {
      problems.push(`report exceeds ${MAX_SNAPSHOT_NODES} snapshot nodes; truncated to null`);
      state.tooMany = true;
    }
    return null;
  }
  if (state.depth >= MAX_SNAPSHOT_DEPTH) {
    problems.push(`${label} exceeds max snapshot depth ${MAX_SNAPSHOT_DEPTH}; recorded as null`);
    return null;
  }
  state.nodes += 1;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let symbols = [];
      try {
        symbols = Object.getOwnPropertySymbols(value);
      } catch {
        symbols = [];
      }
      if (symbols.length > 0) problems.push(`${label} must not have symbol keys`);
      let names = [];
      try {
        names = Object.getOwnPropertyNames(value);
      } catch {
        names = [];
      }
      for (const key of names) {
        if (key === 'length') continue;
        if (/^\d+$/.test(key) && Number(key) < value.length) continue;
        problems.push(`${label} has an extra own property ${formatValue(key)} (not an array element); skipped`);
      }
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        let desc;
        try {
          desc = Object.getOwnPropertyDescriptor(value, i);
        } catch {
          desc = undefined;
        }
        if (!desc) {
          problems.push(`${label}[${i}] is a sparse array hole; recorded as null`);
          out.push(null);
          continue;
        }
        if (desc.get !== undefined || desc.set !== undefined) {
          problems.push(`${label}[${i}] is an accessor (getter/setter); recorded as null`);
          out.push(null);
          continue;
        }
        state.depth += 1;
        out.push(cloneNode(desc.value, `${label}[${i}]`, state, problems, ancestors));
        state.depth -= 1;
      }
      return out;
    }
    if (!isPlainObject(value)) {
      problems.push(`${label} is not a plain object/array; recorded as null`);
      return null;
    }
    let symbols = [];
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) problems.push(`${label} must not have symbol keys`);
    let names = [];
    try {
      names = Object.getOwnPropertyNames(value);
    } catch {
      names = [];
    }
    const out = {};
    for (const key of names) {
      let desc;
      try {
        desc = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        continue;
      }
      if (!desc) continue;
      if (desc.get !== undefined || desc.set !== undefined) {
        problems.push(`${label}.${key} is an accessor (getter/setter); skipped`);
        continue;
      }
      if (!desc.enumerable) continue;
      state.depth += 1;
      const child = cloneNode(desc.value, `${label}.${key}`, state, problems, ancestors);
      state.depth -= 1;
      Object.defineProperty(out, key, {
        value: child,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } catch (err) {
    problems.push(`${label} could not be cloned: ${err && err.message ? err.message : String(err)}`);
    return null;
  } finally {
    ancestors.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Public constants (pinned expectations; no relaxation surface).
// ---------------------------------------------------------------------------

export const CORE_ARTIFACT_REPORT_SCHEMA = 'audit-core-artifact/1';

export const CORE_ARTIFACT_FILE = 'audit_core.wasm';
export const CORE_ARTIFACT_BR_FILE = 'audit_core.wasm.br';

export const CORE_ARTIFACT_EXPECTED_EXPORT_COUNT = 112;
export const CORE_ARTIFACT_EXPECTED_IMPORT_COUNT = 0;
export const CORE_ARTIFACT_EXPECTED_MEMORY_COUNT = 1;

// Capability bits mirror the JS core capability contract
// (air_core_capabilities probe): bit 0 reserved, bits 1..6 known.
export const CORE_ARTIFACT_CAPABILITIES = deepFreeze({
  RESERVED: 1 << 0,
  LAYOUT: 1 << 1,
  STYLE: 1 << 2,
  RENDER: 1 << 3,
  FONT: 1 << 4,
  SHARED_MEMORY: 1 << 5,
  ZERO_COPY_ARENA: 1 << 6,
});

export const CORE_ARTIFACT_KNOWN_CAPABILITY_MASK = deepFreeze(
  CORE_ARTIFACT_CAPABILITIES.LAYOUT
  | CORE_ARTIFACT_CAPABILITIES.STYLE
  | CORE_ARTIFACT_CAPABILITIES.RENDER
  | CORE_ARTIFACT_CAPABILITIES.FONT
  | CORE_ARTIFACT_CAPABILITIES.SHARED_MEMORY
  | CORE_ARTIFACT_CAPABILITIES.ZERO_COPY_ARENA,
);

/** The unified core must advertise every known capability bit. */
export const CORE_ARTIFACT_EXPECTED_CAPABILITIES = CORE_ARTIFACT_KNOWN_CAPABILITY_MASK;

// WeChat official package hard limit (bytes): main package and standalone
// subpackage are both 4 MiB. Budgets may only be tightened below this.
export const CORE_ARTIFACT_PACKAGE_LIMIT_BYTES = 4 * 1024 * 1024; // 4194304

export const CORE_ARTIFACT_DEFAULT_BUDGETS = deepFreeze({
  rawBytes: CORE_ARTIFACT_PACKAGE_LIMIT_BYTES,
  brotliBytes: CORE_ARTIFACT_PACKAGE_LIMIT_BYTES,
  singlePackageBytes: CORE_ARTIFACT_PACKAGE_LIMIT_BYTES,
});

const BUDGET_KEYS = deepFreeze(['rawBytes', 'brotliBytes', 'singlePackageBytes']);
const SHA256_RE = /^[0-9a-f]{64}$/;

const ALLOWED_KEYS = deepFreeze([
  'schema',
  'core',
  'coreBr',
  'rawBytes',
  'originalBytes',
  'brotliBytes',
  'compressedBytes',
  'savedBytes',
  'sha256',
  'brotliSha256',
  'exportCount',
  'importCount',
  'memoryCount',
  'capabilities',
  'budgets',
  'budgetsPass',
  'evidenceLevel',
  'pass',
  'windowValid',
  'perfClaim',
]);

function own(obj, key) {
  if (!isPlainObject(obj) && !safeIsArray(obj)) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  try {
    const value = obj[key];
    return value === undefined ? undefined : value;
  } catch {
    return READ_FAILED;
  }
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isUint32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

// Resolve one size field that may be published under a canonical name or a
// core-pack alias. Two published values for one size conflict fail closed.
function resolveSize(root, canonical, alias, label, errors) {
  const direct = own(root, canonical);
  const aliased = own(root, alias);
  if (direct !== undefined && aliased !== undefined && direct !== aliased) {
    errors.push({
      code: 'core-size-conflict',
      path: canonical,
      message: `${canonical} (${formatValue(direct)}) and its alias ${alias} (${formatValue(aliased)}) publish different values for ${label}; refusing to pick one`,
    });
    return { value: null, present: true };
  }
  const value = direct !== undefined ? direct : aliased;
  return { value: value === undefined ? null : value, present: value !== undefined };
}

function checkExactCount(root, key, expected, invalidCode, driftCode, errors) {
  const value = own(root, key);
  if (!isNonNegativeInt(value)) {
    errors.push({
      code: invalidCode,
      path: key,
      message: `${key} must be a non-negative integer (got ${formatValue(value)}); missing/mistyped counts fail closed`,
    });
    return null;
  }
  if (value !== expected) {
    errors.push({
      code: driftCode,
      path: key,
      message: `${key} is ${value} but the unified core artifact must publish exactly ${expected}; the declaration has drifted from the pinned artifact shape`,
    });
  }
  return value;
}

function checkClaimForbidden(root, key, forgedCode, notBooleanCode, errors) {
  const value = own(root, key);
  if (value === undefined) return null;
  if (typeof value !== 'boolean') {
    errors.push({ code: notBooleanCode, path: key, message: `${key} must be a boolean when present (got ${formatValue(value)})` });
    return null;
  }
  if (value === true) {
    errors.push({
      code: forgedCode,
      path: key,
      message: `${key} claims true; a static core artifact report is L1-static-bytes evidence and never makes a clean-window or perf claim`,
    });
  }
  return value;
}

function validateBudgets(root, sizes, errors) {
  const declared = own(root, 'budgets');
  let effective = { ...CORE_ARTIFACT_DEFAULT_BUDGETS };
  let budgetsUsable = true;
  if (declared !== undefined) {
    if (!isPlainObject(declared)) {
      errors.push({ code: 'core-budget-invalid', path: 'budgets', message: `budgets must be a plain object when present (got ${formatValue(declared)})` });
      budgetsUsable = false;
    } else {
      for (const key of Object.keys(declared)) {
        if (!BUDGET_KEYS.includes(key)) {
          errors.push({ code: 'core-unknown-key', path: `budgets.${key}`, message: `budgets has unknown key ${formatValue(key)} (allowed: ${BUDGET_KEYS.join(', ')})` });
          budgetsUsable = false;
        }
      }
      effective = {};
      for (const key of BUDGET_KEYS) {
        if (!hasOwn(declared, key)) {
          errors.push({ code: 'core-budget-invalid', path: `budgets.${key}`, message: `budgets.${key} is missing; a published budgets block must carry exactly the three budget fields` });
          budgetsUsable = false;
          effective[key] = CORE_ARTIFACT_DEFAULT_BUDGETS[key];
          continue;
        }
        const value = declared[key];
        if (!isPositiveInt(value)) {
          errors.push({ code: 'core-budget-invalid', path: `budgets.${key}`, message: `budgets.${key} must be a positive integer (got ${formatValue(value)})` });
          budgetsUsable = false;
          effective[key] = CORE_ARTIFACT_DEFAULT_BUDGETS[key];
          continue;
        }
        if (value > CORE_ARTIFACT_PACKAGE_LIMIT_BYTES) {
          errors.push({
            code: 'core-budget-invalid',
            path: `budgets.${key}`,
            message: `budgets.${key} ${value} exceeds the official ${CORE_ARTIFACT_PACKAGE_LIMIT_BYTES} B package limit; budgets may only be tightened, never relaxed`,
          });
          budgetsUsable = false;
        }
        effective[key] = value;
      }
    }
  }
  const { rawBytes, brotliBytes } = sizes;
  let budgetsPass = null;
  if (rawBytes !== null && brotliBytes !== null) {
    budgetsPass = rawBytes <= effective.rawBytes
      && brotliBytes <= effective.brotliBytes
      && brotliBytes <= effective.singlePackageBytes;
    if (!budgetsPass) {
      const exceeded = [];
      if (rawBytes > effective.rawBytes) exceeded.push(`rawBytes ${rawBytes} > ${effective.rawBytes}`);
      if (brotliBytes > effective.brotliBytes) exceeded.push(`brotliBytes ${brotliBytes} > ${effective.brotliBytes}`);
      if (brotliBytes > effective.singlePackageBytes) exceeded.push(`singlePackageBytes ${brotliBytes} > ${effective.singlePackageBytes}`);
      errors.push({
        code: 'core-budget-exceeded',
        path: 'budgets',
        message: `core artifact sizes exceed the published budgets (${exceeded.join('; ')}); the recomputed verdict fails closed regardless of any declared pass`,
      });
    }
  }
  const declaredPass = own(root, 'budgetsPass');
  if (declaredPass !== undefined) {
    if (typeof declaredPass !== 'boolean') {
      errors.push({ code: 'core-budget-pass-invalid', path: 'budgetsPass', message: `budgetsPass must be a boolean when present (got ${formatValue(declaredPass)})` });
    } else if (budgetsPass !== null && declaredPass !== budgetsPass) {
      errors.push({
        code: 'core-budget-pass-mismatch',
        path: 'budgetsPass',
        message: `budgetsPass=${declaredPass} disagrees with the recomputed budget verdict ${budgetsPass}; self-declared and recomputed values are AND-ed, neither can wash the other green`,
      });
    }
  }
  return budgetsUsable ? budgetsPass : budgetsPass;
}

/**
 * Validate a unified-core artifact report. Never throws.
 *
 * @param {*} report  Parsed structured report (plain JSON data expected).
 * @returns {{
 *   valid: boolean,
 *   schema: string|null,
 *   kind: 'core-artifact',
 *   coreFile: string|null,
 *   brotliFile: string|null,
 *   rawBytes: number|null,
 *   brotliBytes: number|null,
 *   savedBytes: number|null,
 *   sha256: string|null,
 *   brotliSha256: string|null,
 *   exportCount: number|null,
 *   importCount: number|null,
 *   memoryCount: number|null,
 *   capabilities: number|null,
 *   budgetsPass: boolean|null,
 *   windowValid: false,
 *   perfClaim: false,
 *   errors: Array<{code: string, path: string, message: string}>,
 *   warnings: Array<{code: string, path: string, message: string}>,
 * }}
 * `valid` means form-valid, verdict-passed and claim-coherent with zero
 * errors (warnings allowed). `savedBytes` is the recomputed
 * `rawBytes - brotliBytes` (null when either size is unusable).
 */
export function validateCoreArtifactReport(report) {
  const errors = [];
  const warnings = [];
  const snapshot = cloneEvidence(report);
  if (snapshot.problems.length > 0) {
    errors.push({
      code: 'report-malformed',
      path: 'report',
      message: `report is not clean plain JSON data (${snapshot.problems.length} problem(s)); first: ${snapshot.problems[0]}`,
    });
  }
  const root = snapshot.value;
  const base = {
    valid: false,
    schema: null,
    kind: 'core-artifact',
    coreFile: null,
    brotliFile: null,
    rawBytes: null,
    brotliBytes: null,
    savedBytes: null,
    sha256: null,
    brotliSha256: null,
    exportCount: null,
    importCount: null,
    memoryCount: null,
    capabilities: null,
    budgetsPass: null,
    windowValid: false,
    perfClaim: false,
    errors,
    warnings,
  };
  if (!isPlainObject(root)) {
    errors.push({ code: 'report-not-object', path: 'report', message: `report must be a plain object (got ${formatValue(root)})` });
    return deepFreeze(base);
  }

  for (const key of Object.keys(root)) {
    if (!ALLOWED_KEYS.includes(key)) {
      errors.push({
        code: 'core-unknown-key',
        path: key,
        message: `report has unknown key ${formatValue(key)} (allowed: ${ALLOWED_KEYS.join(', ')})`,
      });
    }
  }

  const schemaValue = own(root, 'schema');
  const schema = typeof schemaValue === 'string' ? schemaValue : null;
  base.schema = schema;
  if (schemaValue === undefined) {
    errors.push({ code: 'core-schema-mismatch', path: 'schema', message: `schema is missing; a core artifact report must declare ${formatValue(CORE_ARTIFACT_REPORT_SCHEMA)} explicitly` });
  } else if (schema !== CORE_ARTIFACT_REPORT_SCHEMA) {
    errors.push({
      code: 'core-schema-mismatch',
      path: 'schema',
      message: `schema must be ${formatValue(CORE_ARTIFACT_REPORT_SCHEMA)} (got ${formatValue(schemaValue)}); an unrecognized artifact schema cannot be trusted as core evidence`,
    });
  }

  const coreValue = own(root, 'core');
  if (coreValue === CORE_ARTIFACT_FILE) {
    base.coreFile = coreValue;
  } else {
    errors.push({ code: 'core-name-mismatch', path: 'core', message: `core must be ${formatValue(CORE_ARTIFACT_FILE)} (got ${formatValue(coreValue)})` });
  }
  const brValue = own(root, 'coreBr');
  if (brValue === CORE_ARTIFACT_BR_FILE) {
    base.brotliFile = brValue;
  } else {
    errors.push({
      code: 'core-name-mismatch',
      path: 'coreBr',
      message: `coreBr must be the brotli twin ${formatValue(CORE_ARTIFACT_BR_FILE)} (got ${formatValue(brValue)}); the twin name is derived from core and must not be rewritten`,
    });
  }

  const rawResolved = resolveSize(root, 'rawBytes', 'originalBytes', 'the raw audit_core.wasm size', errors);
  if (!isPositiveInt(rawResolved.value)) {
    errors.push({
      code: 'core-raw-size-invalid',
      path: 'rawBytes',
      message: `rawBytes (alias originalBytes) must be a positive integer byte size (got ${formatValue(rawResolved.value)})`,
    });
  } else {
    base.rawBytes = rawResolved.value;
  }
  const brotliResolved = resolveSize(root, 'brotliBytes', 'compressedBytes', 'the brotli audit_core.wasm.br size', errors);
  if (!isPositiveInt(brotliResolved.value)) {
    errors.push({
      code: 'core-brotli-size-invalid',
      path: 'brotliBytes',
      message: `brotliBytes (alias compressedBytes) must be a positive integer byte size (got ${formatValue(brotliResolved.value)})`,
    });
  } else {
    base.brotliBytes = brotliResolved.value;
  }

  if (base.rawBytes !== null && base.brotliBytes !== null) {
    base.savedBytes = base.rawBytes - base.brotliBytes;
    if (base.brotliBytes > base.rawBytes) {
      errors.push({
        code: 'core-brotli-exceeds-raw',
        path: 'brotliBytes',
        message: `brotliBytes ${base.brotliBytes} exceeds rawBytes ${base.rawBytes}; a brotli twin larger than its raw artifact indicates drifted size fields`,
      });
    }
    const declaredSaved = own(root, 'savedBytes');
    if (declaredSaved !== undefined && declaredSaved !== base.savedBytes) {
      errors.push({
        code: 'core-saved-bytes-drift',
        path: 'savedBytes',
        message: `savedBytes ${formatValue(declaredSaved)} disagrees with the recomputed rawBytes - brotliBytes (${base.savedBytes})`,
      });
    }
  } else if (own(root, 'savedBytes') !== undefined) {
    errors.push({
      code: 'core-saved-bytes-drift',
      path: 'savedBytes',
      message: 'savedBytes is published but rawBytes/brotliBytes are unusable, so the saving cannot be recomputed',
    });
  }

  const sha256Value = own(root, 'sha256');
  if (sha256Value !== undefined) {
    if (typeof sha256Value === 'string' && SHA256_RE.test(sha256Value)) {
      base.sha256 = sha256Value;
    } else {
      errors.push({ code: 'core-sha256-invalid', path: 'sha256', message: `sha256 must be a 64-character lowercase hex string when present (got ${formatValue(sha256Value)})` });
    }
  }
  const brotliSha256Value = own(root, 'brotliSha256');
  if (brotliSha256Value !== undefined) {
    if (typeof brotliSha256Value === 'string' && SHA256_RE.test(brotliSha256Value)) {
      base.brotliSha256 = brotliSha256Value;
    } else {
      errors.push({ code: 'core-brotli-sha256-invalid', path: 'brotliSha256', message: `brotliSha256 must be a 64-character lowercase hex string when present (got ${formatValue(brotliSha256Value)})` });
    }
  }

  base.exportCount = checkExactCount(
    root, 'exportCount', CORE_ARTIFACT_EXPECTED_EXPORT_COUNT,
    'core-export-count-invalid', 'core-export-count-drift', errors,
  );
  base.importCount = checkExactCount(
    root, 'importCount', CORE_ARTIFACT_EXPECTED_IMPORT_COUNT,
    'core-import-count-invalid', 'core-import-count-drift', errors,
  );
  base.memoryCount = checkExactCount(
    root, 'memoryCount', CORE_ARTIFACT_EXPECTED_MEMORY_COUNT,
    'core-memory-count-invalid', 'core-memory-count-drift', errors,
  );

  const capabilitiesValue = own(root, 'capabilities');
  if (!isUint32(capabilitiesValue)) {
    errors.push({
      code: 'core-capabilities-invalid',
      path: 'capabilities',
      message: `capabilities must be an unsigned 32-bit integer bitmask (got ${formatValue(capabilitiesValue)})`,
    });
  } else {
    const mask = capabilitiesValue >>> 0;
    base.capabilities = mask;
    if ((mask & CORE_ARTIFACT_CAPABILITIES.RESERVED) !== 0) {
      errors.push({
        code: 'core-capabilities-reserved-bit',
        path: 'capabilities',
        message: `capabilities ${mask} sets the reserved bit 0; reserved bits must be 0`,
      });
    }
    const unknownBits = (mask & ~CORE_ARTIFACT_KNOWN_CAPABILITY_MASK) >>> 0;
    // (mask is a u32; JS bitwise ops are signed-32, hence the >>> 0 above.)
    if (unknownBits !== 0) {
      errors.push({
        code: 'core-capabilities-unknown-bits',
        path: 'capabilities',
        message: `capabilities ${mask} carries unknown bits 0x${unknownBits.toString(16)} outside the known mask ${CORE_ARTIFACT_KNOWN_CAPABILITY_MASK}; refusing to trust an unrecognised mask`,
      });
    }
    if (mask !== CORE_ARTIFACT_EXPECTED_CAPABILITIES) {
      errors.push({
        code: 'core-capabilities-drift',
        path: 'capabilities',
        message: `capabilities ${mask} disagrees with the expected unified-core mask ${CORE_ARTIFACT_EXPECTED_CAPABILITIES} (layout|style|render|font|shared-memory|zero-copy-arena); a partial-capability artifact is not the unified core`,
      });
    }
  }

  base.budgetsPass = validateBudgets(root, base, errors);

  const evidenceLevel = own(root, 'evidenceLevel');
  if (evidenceLevel !== undefined && evidenceLevel !== 'L1-static-bytes') {
    errors.push({
      code: 'core-evidence-level-mismatch',
      path: 'evidenceLevel',
      message: `evidenceLevel must be 'L1-static-bytes' when present (got ${formatValue(evidenceLevel)}); byte-level artifact facts cannot claim a higher evidence layer`,
    });
  }

  checkClaimForbidden(root, 'windowValid', 'claim-windowValid-forged', 'windowValid-not-boolean', errors);
  checkClaimForbidden(root, 'perfClaim', 'claim-perfClaim-forged', 'perfClaim-not-boolean', errors);

  const passValue = own(root, 'pass');
  if (passValue !== true) {
    errors.push({
      code: 'verdict-not-passed',
      path: 'pass',
      message: `pass must be true for a trusted core artifact report (got ${formatValue(passValue)})`,
    });
  }

  base.valid = errors.length === 0;
  return deepFreeze(base);
}
