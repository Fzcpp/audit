import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CORE_ARTIFACT_REPORT_SCHEMA,
  CORE_ARTIFACT_FILE,
  CORE_ARTIFACT_BR_FILE,
  CORE_ARTIFACT_EXPECTED_EXPORT_COUNT,
  CORE_ARTIFACT_EXPECTED_IMPORT_COUNT,
  CORE_ARTIFACT_EXPECTED_MEMORY_COUNT,
  CORE_ARTIFACT_CAPABILITIES,
  CORE_ARTIFACT_KNOWN_CAPABILITY_MASK,
  CORE_ARTIFACT_EXPECTED_CAPABILITIES,
  CORE_ARTIFACT_PACKAGE_LIMIT_BYTES,
  CORE_ARTIFACT_DEFAULT_BUDGETS,
  validateCoreArtifactReport,
} from '../../src/perf-gate/core-artifact-report-validator.mjs';

const RAW = 1728000;
const BROTLI = 520000;
const SHA = 'a'.repeat(64);
const BROTLI_SHA = 'b'.repeat(64);

function buildCoreReport(overrides = {}) {
  return {
    schema: CORE_ARTIFACT_REPORT_SCHEMA,
    core: CORE_ARTIFACT_FILE,
    coreBr: CORE_ARTIFACT_BR_FILE,
    rawBytes: RAW,
    brotliBytes: BROTLI,
    savedBytes: RAW - BROTLI,
    sha256: SHA,
    brotliSha256: BROTLI_SHA,
    exportCount: CORE_ARTIFACT_EXPECTED_EXPORT_COUNT,
    importCount: CORE_ARTIFACT_EXPECTED_IMPORT_COUNT,
    memoryCount: CORE_ARTIFACT_EXPECTED_MEMORY_COUNT,
    capabilities: CORE_ARTIFACT_EXPECTED_CAPABILITIES,
    budgets: { ...CORE_ARTIFACT_DEFAULT_BUDGETS },
    budgetsPass: true,
    evidenceLevel: 'L1-static-bytes',
    pass: true,
    ...overrides,
  };
}

function codesOf(res) {
  return res.errors.map((entry) => entry.code);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// --- happy paths ----------------------------------------------------------

test('M110 happy path: synthetic unified-core report validates with recomputed sizes frozen', () => {
  const res = validateCoreArtifactReport(buildCoreReport());
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.kind, 'core-artifact');
  assert.equal(res.schema, CORE_ARTIFACT_REPORT_SCHEMA);
  assert.equal(res.coreFile, 'audit_core.wasm');
  assert.equal(res.brotliFile, 'audit_core.wasm.br');
  assert.equal(res.rawBytes, RAW);
  assert.equal(res.brotliBytes, BROTLI);
  assert.equal(res.savedBytes, RAW - BROTLI);
  assert.equal(res.sha256, SHA);
  assert.equal(res.brotliSha256, BROTLI_SHA);
  assert.equal(res.exportCount, 112);
  assert.equal(res.importCount, 0);
  assert.equal(res.memoryCount, 1);
  assert.equal(res.capabilities, 126);
  assert.equal(res.budgetsPass, true);
  assert.equal(res.windowValid, false);
  assert.equal(res.perfClaim, false);
  assert.deepEqual(res.warnings, []);
  assert.ok(Object.isFrozen(res));
  assert.ok(Object.isFrozen(res.errors));
});

test('M110 happy path: core-pack alias names (originalBytes/compressedBytes) validate; optional fields may be omitted', () => {
  const report = buildCoreReport({
    originalBytes: RAW,
    compressedBytes: BROTLI,
  });
  delete report.rawBytes;
  delete report.brotliBytes;
  delete report.savedBytes;
  delete report.sha256;
  delete report.brotliSha256;
  delete report.budgets;
  delete report.evidenceLevel;
  const res = validateCoreArtifactReport(report);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.rawBytes, RAW);
  assert.equal(res.brotliBytes, BROTLI);
  assert.equal(res.savedBytes, RAW - BROTLI);
  assert.equal(res.sha256, null);
  assert.equal(res.budgetsPass, true, 'default official budgets apply when none are published');

  // Both names published with the same value also validate. Note the raw
  // value is within the default budget here.
  const both = buildCoreReport({ originalBytes: RAW, compressedBytes: BROTLI });
  assert.equal(validateCoreArtifactReport(both).valid, true);
});

test('M110 happy path: tighter published budgets validate when sizes fit them', () => {
  const report = buildCoreReport({
    budgets: { rawBytes: RAW, brotliBytes: BROTLI, singlePackageBytes: BROTLI },
  });
  const res = validateCoreArtifactReport(report);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.budgetsPass, true);
});

test('M110 constants mirror the pinned artifact expectations (no relaxation surface)', () => {
  assert.equal(CORE_ARTIFACT_REPORT_SCHEMA, 'audit-core-artifact/1');
  assert.equal(CORE_ARTIFACT_FILE, 'audit_core.wasm');
  assert.equal(CORE_ARTIFACT_BR_FILE, 'audit_core.wasm.br');
  assert.equal(CORE_ARTIFACT_EXPECTED_EXPORT_COUNT, 112);
  assert.equal(CORE_ARTIFACT_EXPECTED_IMPORT_COUNT, 0);
  assert.equal(CORE_ARTIFACT_EXPECTED_MEMORY_COUNT, 1);
  assert.deepEqual({ ...CORE_ARTIFACT_CAPABILITIES }, {
    RESERVED: 1, LAYOUT: 2, STYLE: 4, RENDER: 8, FONT: 16, SHARED_MEMORY: 32, ZERO_COPY_ARENA: 64,
  });
  assert.equal(CORE_ARTIFACT_KNOWN_CAPABILITY_MASK, 126);
  assert.equal(CORE_ARTIFACT_EXPECTED_CAPABILITIES, 126);
  assert.equal(CORE_ARTIFACT_PACKAGE_LIMIT_BYTES, 4194304);
  assert.deepEqual({ ...CORE_ARTIFACT_DEFAULT_BUDGETS }, {
    rawBytes: 4194304, brotliBytes: 4194304, singlePackageBytes: 4194304,
  });
  assert.ok(Object.isFrozen(CORE_ARTIFACT_CAPABILITIES));
  assert.ok(Object.isFrozen(CORE_ARTIFACT_DEFAULT_BUDGETS));
});

// --- schema / names ---------------------------------------------------------

test('M110 schema and artifact names: missing/unknown schema and renamed artifacts fail closed', () => {
  const noSchema = buildCoreReport();
  delete noSchema.schema;
  let res = validateCoreArtifactReport(noSchema);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('core-schema-mismatch'));

  for (const badSchema of ['audit-core-artifact/2', 'air-sample-runner/1', 1, true, null]) {
    res = validateCoreArtifactReport(buildCoreReport({ schema: badSchema }));
    assert.equal(res.valid, false, String(badSchema));
    assert.ok(codesOf(res).includes('core-schema-mismatch'), JSON.stringify(res.errors));
  }

  for (const badCore of ['audit_layout_kernel.wasm', 'core.wasm', 'audit_core.wasm.br', '', 42, null]) {
    res = validateCoreArtifactReport(buildCoreReport({ core: badCore }));
    assert.equal(res.valid, false, String(badCore));
    assert.ok(codesOf(res).includes('core-name-mismatch'));
    assert.equal(res.coreFile, null);
  }

  for (const badBr of ['audit_core.wasm', 'audit_core.br', 'audit_core.wasm.BR', '', null]) {
    res = validateCoreArtifactReport(buildCoreReport({ coreBr: badBr }));
    assert.equal(res.valid, false, String(badBr));
    assert.ok(codesOf(res).includes('core-name-mismatch'));
    assert.equal(res.brotliFile, null);
  }
});

// --- sizes ------------------------------------------------------------------

test('M110 sizes: missing, mistyped, zero, negative and non-integer sizes fail closed', () => {
  for (const bad of [undefined, null, 0, -1, 1.5, '1728000', true, NaN, Infinity, {}, []]) {
    const report = buildCoreReport();
    if (bad === undefined) delete report.rawBytes;
    else report.rawBytes = bad;
    const res = validateCoreArtifactReport(report);
    assert.equal(res.valid, false, `rawBytes=${String(bad)}`);
    assert.ok(codesOf(res).includes('core-raw-size-invalid'), JSON.stringify(res.errors));
    assert.equal(res.rawBytes, null);
    assert.equal(res.savedBytes, null);
  }
  for (const bad of [undefined, null, 0, -520000, '520000', NaN]) {
    const report = buildCoreReport();
    if (bad === undefined) delete report.brotliBytes;
    else report.brotliBytes = bad;
    const res = validateCoreArtifactReport(report);
    assert.equal(res.valid, false, `brotliBytes=${String(bad)}`);
    assert.ok(codesOf(res).includes('core-brotli-size-invalid'), JSON.stringify(res.errors));
  }
});

test('M110 sizes: canonical/alias conflicts, savedBytes drift and brotli>raw fail closed', () => {
  // raw alias conflict
  let res = validateCoreArtifactReport(buildCoreReport({ originalBytes: RAW + 1 }));
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('core-size-conflict'));

  // brotli alias conflict
  res = validateCoreArtifactReport(buildCoreReport({ compressedBytes: BROTLI - 1 }));
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('core-size-conflict'));

  // savedBytes drift (and non-integer junk)
  for (const badSaved of [0, RAW - BROTLI + 1, '1208000', null]) {
    res = validateCoreArtifactReport(buildCoreReport({ savedBytes: badSaved }));
    assert.equal(res.valid, false, String(badSaved));
    assert.ok(codesOf(res).includes('core-saved-bytes-drift'), JSON.stringify(res.errors));
  }

  // brotli larger than raw
  res = validateCoreArtifactReport(buildCoreReport({ rawBytes: 1000, brotliBytes: 2000, savedBytes: -1000 }));
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('core-brotli-exceeds-raw'), JSON.stringify(res.errors));
});

test('M110 hashes: malformed sha256 / brotliSha256 fail closed; valid digests pass', () => {
  for (const bad of ['xyz', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 42, null, {}]) {
    const res = validateCoreArtifactReport(buildCoreReport({ sha256: bad }));
    assert.equal(res.valid, false, typeof bad === 'string' ? bad.slice(0, 12) : String(bad));
    assert.ok(codesOf(res).includes('core-sha256-invalid'));
    assert.equal(res.sha256, null);
  }
  for (const bad of ['nope', 'B'.repeat(64), 0, null]) {
    const res = validateCoreArtifactReport(buildCoreReport({ brotliSha256: bad }));
    assert.equal(res.valid, false);
    assert.ok(codesOf(res).includes('core-brotli-sha256-invalid'));
  }
});

// --- counts -----------------------------------------------------------------

test('M110 counts: any export/import/memory drift from 112/0/1 fails closed', () => {
  for (const bad of [0, 1, 111, 113, 119, 1000]) {
    const res = validateCoreArtifactReport(buildCoreReport({ exportCount: bad }));
    assert.equal(res.valid, false, `exportCount=${bad}`);
    assert.ok(codesOf(res).includes('core-export-count-drift'), JSON.stringify(res.errors));
    assert.equal(res.exportCount, bad, 'the drifted value is echoed, validation still fails');
  }
  for (const bad of [1, 2, 37]) {
    const res = validateCoreArtifactReport(buildCoreReport({ importCount: bad }));
    assert.equal(res.valid, false, `importCount=${bad}`);
    assert.ok(codesOf(res).includes('core-import-count-drift'));
  }
  for (const bad of [0, 2, 4]) {
    const res = validateCoreArtifactReport(buildCoreReport({ memoryCount: bad }));
    assert.equal(res.valid, false, `memoryCount=${bad}`);
    assert.ok(codesOf(res).includes('core-memory-count-drift'));
  }
});

test('M110 counts: missing/fractional/string/boolean counts fail closed without coercion', () => {
  for (const key of ['exportCount', 'importCount', 'memoryCount']) {
    for (const bad of [undefined, null, 1.5, '112', true, NaN]) {
      const report = buildCoreReport();
      if (bad === undefined) delete report[key];
      else report[key] = bad;
      const res = validateCoreArtifactReport(report);
      assert.equal(res.valid, false, `${key}=${String(bad)}`);
      assert.ok(codesOf(res).includes(`core-${key === 'exportCount' ? 'export' : key === 'importCount' ? 'import' : 'memory'}-count-invalid`), JSON.stringify(res.errors));
    }
  }
});

// --- capabilities -----------------------------------------------------------

test('M110 capabilities: only the exact expected mask 126 passes', () => {
  // Each single missing namespace/feature bit drifts.
  for (const bit of [2, 4, 8, 16, 32, 64]) {
    const res = validateCoreArtifactReport(buildCoreReport({ capabilities: 126 & ~bit }));
    assert.equal(res.valid, false, `missing bit ${bit}`);
    assert.ok(codesOf(res).includes('core-capabilities-drift'), JSON.stringify(res.errors));
  }
  const zero = validateCoreArtifactReport(buildCoreReport({ capabilities: 0 }));
  assert.equal(zero.valid, false);
  assert.ok(codesOf(zero).includes('core-capabilities-drift'));
  assert.equal(zero.capabilities, 0);
});

test('M110 capabilities: reserved bit, unknown bits and non-u32 values fail closed', () => {
  const reserved = validateCoreArtifactReport(buildCoreReport({ capabilities: 127 }));
  assert.equal(reserved.valid, false);
  assert.ok(codesOf(reserved).includes('core-capabilities-reserved-bit'), JSON.stringify(reserved.errors));

  const unknown = validateCoreArtifactReport(buildCoreReport({ capabilities: 126 | (1 << 7) }));
  assert.equal(unknown.valid, false);
  assert.ok(codesOf(unknown).includes('core-capabilities-unknown-bits'), JSON.stringify(unknown.errors));

  const unknownOnly = validateCoreArtifactReport(buildCoreReport({ capabilities: 0x80000000 }));
  assert.equal(unknownOnly.valid, false);
  assert.ok(codesOf(unknownOnly).includes('core-capabilities-unknown-bits'));

  for (const bad of [undefined, null, -2, 126.5, '126', true, NaN, 0x100000000, {}]) {
    const report = buildCoreReport();
    if (bad === undefined) delete report.capabilities;
    else report.capabilities = bad;
    const res = validateCoreArtifactReport(report);
    assert.equal(res.valid, false, `capabilities=${String(bad)}`);
    assert.ok(codesOf(res).includes('core-capabilities-invalid'), JSON.stringify(res.errors));
    assert.equal(res.capabilities, null);
  }
});

// --- budgets ----------------------------------------------------------------

test('M110 budgets: published budget shape is exact and may only tighten below the official limit', () => {
  // Unknown / missing budget keys.
  const unknownKey = validateCoreArtifactReport(buildCoreReport({
    budgets: { ...CORE_ARTIFACT_DEFAULT_BUDGETS, gzipBytes: 4194304 },
  }));
  assert.equal(unknownKey.valid, false);
  assert.ok(codesOf(unknownKey).includes('core-unknown-key'));

  const missingKey = validateCoreArtifactReport(buildCoreReport({
    budgets: { rawBytes: 4194304, brotliBytes: 4194304 },
  }));
  assert.equal(missingKey.valid, false);
  assert.ok(codesOf(missingKey).includes('core-budget-invalid'));

  // Non-object budgets.
  for (const bad of [null, 42, 'tight', []]) {
    const res = validateCoreArtifactReport(buildCoreReport({ budgets: bad }));
    assert.equal(res.valid, false, String(bad));
    assert.ok(codesOf(res).includes('core-budget-invalid'), JSON.stringify(res.errors));
  }

  // Relaxing any budget above the official limit fails closed, even when
  // the artifact would fit the relaxed value.
  for (const key of ['rawBytes', 'brotliBytes', 'singlePackageBytes']) {
    const budgets = { ...CORE_ARTIFACT_DEFAULT_BUDGETS };
    budgets[key] = CORE_ARTIFACT_PACKAGE_LIMIT_BYTES + 1;
    const res = validateCoreArtifactReport(buildCoreReport({ budgets }));
    assert.equal(res.valid, false, key);
    assert.ok(codesOf(res).includes('core-budget-invalid'), JSON.stringify(res.errors));
  }

  // Mistyped budget values.
  for (const bad of [0, -1, 1.5, '4194304', null]) {
    const res = validateCoreArtifactReport(buildCoreReport({
      budgets: { rawBytes: bad, brotliBytes: 4194304, singlePackageBytes: 4194304 },
    }));
    assert.equal(res.valid, false, String(bad));
    assert.ok(codesOf(res).includes('core-budget-invalid'));
  }
});

test('M110 budgets: recomputed verdict AND-ed with declared pass; exceeding sizes fail closed', () => {
  // Sizes over a tightened budget fail even though pass claims true.
  const over = validateCoreArtifactReport(buildCoreReport({
    budgets: { rawBytes: RAW - 1, brotliBytes: 4194304, singlePackageBytes: 4194304 },
    budgetsPass: true,
  }));
  assert.equal(over.valid, false);
  assert.ok(codesOf(over).includes('core-budget-exceeded'), JSON.stringify(over.errors));
  assert.ok(codesOf(over).includes('core-budget-pass-mismatch'));
  assert.equal(over.budgetsPass, false);

  // Declared budgetsPass false while recomputation passes also conflicts.
  const underDeclared = validateCoreArtifactReport(buildCoreReport({ budgetsPass: false }));
  assert.equal(underDeclared.valid, false);
  assert.ok(codesOf(underDeclared).includes('core-budget-pass-mismatch'));

  // Non-boolean budgetsPass fails closed.
  const junk = validateCoreArtifactReport(buildCoreReport({ budgetsPass: 'yes' }));
  assert.equal(junk.valid, false);
  assert.ok(codesOf(junk).includes('core-budget-pass-invalid'));

  // Default budgets: an artifact over the official 4 MiB limit fails.
  const big = validateCoreArtifactReport(buildCoreReport({
    rawBytes: CORE_ARTIFACT_PACKAGE_LIMIT_BYTES + 1,
    brotliBytes: BROTLI,
    savedBytes: CORE_ARTIFACT_PACKAGE_LIMIT_BYTES + 1 - BROTLI,
  }));
  assert.equal(big.valid, false);
  assert.ok(codesOf(big).includes('core-budget-exceeded'), JSON.stringify(big.errors));
  assert.equal(big.budgetsPass, false);
});

// --- unknown keys / claims / verdict -----------------------------------------

test('M110 unknown keys fail closed at the top level', () => {
  for (const extra of [
    { functions: [] },
    { windowValidEvidence: {} },
    { hash: SHA },
    { exports: 112 },
  ]) {
    const res = validateCoreArtifactReport(buildCoreReport(extra));
    assert.equal(res.valid, false, JSON.stringify(extra));
    assert.ok(codesOf(res).includes('core-unknown-key'), JSON.stringify(res.errors));
    assert.equal(res.windowValid, false);
  }
});

test('M110 claims: windowValid/perfClaim true are forged; non-booleans and false pass verdict fail closed', () => {
  for (const [key, forged, notBool] of [
    ['windowValid', 'claim-windowValid-forged', 'windowValid-not-boolean'],
    ['perfClaim', 'claim-perfClaim-forged', 'perfClaim-not-boolean'],
  ]) {
    const forgedRes = validateCoreArtifactReport(buildCoreReport({ [key]: true }));
    assert.equal(forgedRes.valid, false);
    assert.ok(codesOf(forgedRes).includes(forged), JSON.stringify(forgedRes.errors));
    assert.equal(forgedRes.windowValid, false);
    assert.equal(forgedRes.perfClaim, false);

    const junkRes = validateCoreArtifactReport(buildCoreReport({ [key]: 1 }));
    assert.equal(junkRes.valid, false);
    assert.ok(codesOf(junkRes).includes(notBool));

    // Explicit false claims are coherent.
    assert.equal(validateCoreArtifactReport(buildCoreReport({ [key]: false })).valid, true);
  }

  for (const badPass of [false, undefined, 'true', 1, null]) {
    const report = buildCoreReport();
    if (badPass === undefined) delete report.pass;
    else report.pass = badPass;
    const res = validateCoreArtifactReport(report);
    assert.equal(res.valid, false, `pass=${String(badPass)}`);
    assert.ok(codesOf(res).includes('verdict-not-passed'));
  }

  for (const badLevel of ['L3-simulator', 'L4-real-device', 1]) {
    const res = validateCoreArtifactReport(buildCoreReport({ evidenceLevel: badLevel }));
    assert.equal(res.valid, false, String(badLevel));
    assert.ok(codesOf(res).includes('core-evidence-level-mismatch'));
  }
});

test('M110 non-object reports fail closed without throwing', () => {
  for (const bad of [null, undefined, 42, 'report', [], true]) {
    const res = validateCoreArtifactReport(bad);
    assert.equal(res.valid, false, String(bad));
    assert.equal(res.kind, 'core-artifact');
    assert.equal(res.windowValid, false);
    assert.equal(res.perfClaim, false);
    assert.ok(codesOf(res).includes('report-not-object'));
  }
});

// --- malformed evidence -----------------------------------------------------

test('M110 malformed evidence: getters, cycles, class instances and non-finite numbers fail closed without throwing', () => {
  let getterInvoked = 0;
  const withGetter = buildCoreReport();
  Object.defineProperty(withGetter, 'exportCount', {
    enumerable: true,
    get() {
      getterInvoked += 1;
      return 112;
    },
  });
  let res;
  assert.doesNotThrow(() => { res = validateCoreArtifactReport(withGetter); });
  assert.equal(getterInvoked, 0, 'getters must never be invoked by the validator');
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const cyclic = buildCoreReport();
  cyclic.self = cyclic;
  assert.doesNotThrow(() => { res = validateCoreArtifactReport(cyclic); });
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const withDate = buildCoreReport();
  withDate.when = new Date();
  assert.doesNotThrow(() => { res = validateCoreArtifactReport(withDate); });
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const withNaN = buildCoreReport();
  withNaN.rawBytes = NaN;
  assert.doesNotThrow(() => { res = validateCoreArtifactReport(withNaN); });
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));
  assert.ok(codesOf(res).includes('core-raw-size-invalid'));

  const withSymbol = buildCoreReport();
  withSymbol[Symbol('secret')] = 1;
  assert.doesNotThrow(() => { res = validateCoreArtifactReport(withSymbol); });
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);

  // A nested getter inside budgets is also never invoked.
  const nested = buildCoreReport();
  let nestedInvoked = 0;
  const budgetsWithGetter = { ...CORE_ARTIFACT_DEFAULT_BUDGETS };
  Object.defineProperty(budgetsWithGetter, 'rawBytes', {
    enumerable: true,
    get() {
      nestedInvoked += 1;
      return 4194304;
    },
  });
  nested.budgets = budgetsWithGetter;
  assert.doesNotThrow(() => { res = validateCoreArtifactReport(nested); });
  assert.equal(nestedInvoked, 0);
  assert.equal(res.valid, false);
});

test('M110 results are frozen snapshots independent of later input mutation', () => {
  const report = buildCoreReport();
  const res = validateCoreArtifactReport(report);
  report.exportCount = 999;
  report.budgets.rawBytes = 1;
  assert.equal(res.valid, true);
  assert.equal(res.exportCount, 112);
  assert.equal(res.budgetsPass, true);
  assert.throws(() => { res.exportCount = 999; }, TypeError);
});

// --- combined drift ---------------------------------------------------------

test('M110 combined drift: legacy four-kernel shape reported as the unified core fails closed on every axis', () => {
  // A report describing the pre-unification per-kernel artifacts (37-layout
  // export surface, one of four memories, no shared-memory/arena bits)
  // must not validate as the unified core.
  const legacy = buildCoreReport({
    core: 'audit_layout_kernel.wasm',
    coreBr: 'audit_layout_kernel.wasm.br',
    exportCount: 37,
    importCount: 0,
    memoryCount: 4,
    capabilities: CORE_ARTIFACT_CAPABILITIES.LAYOUT,
  });
  const res = validateCoreArtifactReport(legacy);
  assert.equal(res.valid, false);
  for (const code of [
    'core-name-mismatch',
    'core-export-count-drift',
    'core-memory-count-drift',
    'core-capabilities-drift',
  ]) {
    assert.ok(codesOf(res).includes(code), `${code} in ${JSON.stringify(codesOf(res))}`);
  }
});

test('M110 src/perf-gate stays browser-safe with the new validator (no node:, no process, LF)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const srcDir = path.resolve(here, '..', '..', 'src', 'perf-gate');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.includes('core-artifact-report-validator.mjs'));
  for (const file of files) {
    const raw = fs.readFileSync(path.join(srcDir, file), 'utf8');
    assert.ok(!raw.includes('\r'), `${file} must be pure LF`);
    assert.doesNotMatch(raw, /from\s+['"]node:/, `${file} must not import node:`);
    assert.doesNotMatch(raw, /\bprocess\b/, `${file} must not reference process`);
    assert.doesNotMatch(raw, /\beval\s*\(/);
    assert.doesNotMatch(raw, /new\s+Function\b/);
    assert.doesNotMatch(raw, /\bwindow\s*\./);
    assert.doesNotMatch(raw, /\bdocument\s*\./);
  }
});
