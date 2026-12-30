// M92/M223: final-form wx package gate validations — wasm export surface,
// .wasm.br brotli artifacts, and game.json bundleLimits metadata.
// Fail-closed unit tests: no threshold is relaxed anywhere; passing a
// stub / corrupt / relaxed artifact must fail, never silently pass.
// M223: the single unified core (audit-wasm/audit_core.wasm + .wasm.br) is the
// only audit wasm; the retired standalone layout/font shaper wasm fails closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_WASM_BR_PACKAGE_PATHS,
  AUDIT_CORE_WASM_PACKAGE_PATHS,
  AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES,
  AUDIT_WASM_FINAL_FORM,
  AUDIT_WASM_FINAL_FORM_CORE_PROFILES,
  AUDIT_WASM_MIN_BYTES,
  PackageGateError,
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  isCanonicalAuditWasmPackagePath,
  isNonCanonicalWasmPath,
  isWasmBrPackagePath,
  normalizeBundleLimitsMetadata,
  resolveWasmFinalFormExpectation,
  runPackageGate,
  validateWasmBrFinalForm,
  validateWasmModuleFinalForm,
} from '../../tools/wx-package-gate/package-gate.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V4_EXPORTS,
  AUDIT_CORE_V4_NAMESPACE_EXPORTS,
  AUDIT_CORE_V4_REQUIRED_EXPORTS,
} from '../../src/platform/wx/wx-wasm-loader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const CORE_DIST = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v4/audit_core.wasm');
const CORE_BR_DIST = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v4/audit_core.wasm.br');
const CORE_DIST_V3 = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v3/audit_core.wasm');
const CORE_BR_DIST_V3 = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v3/audit_core.wasm.br');

const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};
const CORE_PATH = AUDIT_CORE_WASM_PACKAGE_PATHS.core;
const CORE_BR_PATH = AUDIT_CORE_WASM_BR_PACKAGE_PATHS['core-br'];
const COMMITTED_CORE_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_DIST))).length;

function loadPrimaryWasm() {
  return {
    core: fs.readFileSync(CORE_DIST),
    coreBr: fs.readFileSync(CORE_BR_DIST),
  };
}

// Minimal hand-built wasm modules for negative cases (no toolchain needed).
function uleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}
function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}
function vecName(s) {
  const bytes = [...Buffer.from(s, 'utf8')];
  return [...uleb(bytes.length), ...bytes];
}
function minimalWasm({ exportsList = [], importsList = [] } = {}) {
  const parts = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const localFns = exportsList.filter((e) => e.kind === 0x00).length;
  const hasMemory = exportsList.some((e) => e.kind === 0x02);
  // Sections must appear in canonical order: type(1), import(2),
  // function(3), memory(5), export(7), code(10).
  if (localFns > 0 || importsList.some((i) => (i.kind ?? 0x00) === 0x00)) {
    parts.push(...section(1, [0x01, 0x60, 0x00, 0x00]));
  }
  if (importsList.length > 0) {
    const payload = [...uleb(importsList.length)];
    for (const imp of importsList) payload.push(...vecName(imp.module), ...vecName(imp.name), imp.kind ?? 0x00, 0x00);
    parts.push(...section(2, payload));
  }
  if (localFns > 0) {
    parts.push(...section(3, [...uleb(localFns), ...Array.from({ length: localFns }, () => 0x00)]));
  }
  if (hasMemory) {
    parts.push(...section(5, [0x01, 0x00, 0x01]));
  }
  if (exportsList.length > 0) {
    const payload = [...uleb(exportsList.length)];
    let fnCursor = importsList.filter((i) => (i.kind ?? 0x00) === 0x00).length;
    let memCursor = importsList.filter((i) => i.kind === 0x02).length;
    for (const e of exportsList) {
      const index = e.index ?? (e.kind === 0x00 ? fnCursor++ : e.kind === 0x02 ? memCursor++ : 0);
      payload.push(...vecName(e.name), e.kind, ...uleb(index));
    }
    parts.push(...section(7, payload));
  }
  if (localFns > 0) {
    // Function body: size, locals vec (0 entries), end opcode.
    const bodies = Array.from({ length: localFns }, () => [0x00, 0x0b]);
    const codePayload = [...uleb(bodies.length)];
    for (const b of bodies) codePayload.push(...uleb(b.length), ...b);
    parts.push(...section(10, codePayload));
  }
  return Buffer.from(parts);
}
// A function-type export needs a real function; index-kind exports point at
// a declared table/memory/global. For kind-mismatch cases we declare a
// memory export named like a function instead.
function wasmWithMemoryNamed(name) {
  const parts = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // memory section: 1 memory, limits flags 0x00 min 1
  parts.push(...section(5, [0x01, 0x00, 0x01]));
  parts.push(...section(7, [0x01, ...vecName(name), 0x02, 0x00]));
  return Buffer.from(parts);
}

test('M92/M223 pinned final-form surface mirrors the wx-wasm-loader audit-core dual profile exactly (v3 176/178 + v4 194/196)', () => {
  assert.deepEqual(Object.keys(AUDIT_WASM_FINAL_FORM), ['core']);
  // ABI v3 pinned profile.
  const profiles = AUDIT_WASM_FINAL_FORM_CORE_PROFILES;
  assert.deepEqual(Object.keys(profiles).sort(), ['3', '4']);
  assert.equal(profiles[3].abiVersion, 3);
  assert.equal(profiles[3].capabilities, 0x1ffe);
  assert.equal(profiles[3].requiredCapabilitiesMask, 0x111e);
  assert.equal(profiles[3].allowedExports.length, 178);
  assert.equal(profiles[3].requiredNames.length, 176);
  assert.deepEqual([...profiles[3].allNames], [...AUDIT_CORE_EXPORTS]);
  assert.deepEqual([...profiles[3].requiredNames], [...AUDIT_CORE_REQUIRED_EXPORTS]);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 176);
  assert.equal(AUDIT_CORE_EXPORTS.length, 178);
  // ABI v4 pinned profile (top-level AUDIT_WASM_FINAL_FORM.core fields are v4).
  assert.equal(AUDIT_CORE_V4_REQUIRED_EXPORTS.length, 194);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 196);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.core.allNames], [...AUDIT_CORE_V4_EXPORTS]);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.core.requiredNames], [...AUDIT_CORE_V4_REQUIRED_EXPORTS]);
  assert.deepEqual([...profiles[4].allNames], [...AUDIT_CORE_V4_EXPORTS]);
  assert.deepEqual([...profiles[4].requiredNames], [...AUDIT_CORE_V4_REQUIRED_EXPORTS]);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.abiVersion, 4);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.capabilities, 0x7ffe);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredCapabilitiesMask, 0x711e);
  assert.equal(Object.prototype.hasOwnProperty.call(AUDIT_WASM_FINAL_FORM.core, 'optionalExports'), false);
  for (const name of ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr']) {
    assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredNames.includes(name), true, `M349: ${name} is required (v4)`);
    assert.equal(profiles[3].requiredNames.includes(name), true, `M349: ${name} is required (v3)`);
  }
  assert.deepEqual({ ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS }, {
    'core-br': 'audit-wasm/audit_core.wasm.br',
  });
  assert.equal(isWasmBrPackagePath('audit-wasm/audit_core.wasm.br'), true);
  assert.equal(isWasmBrPackagePath('audit-wasm/audit_core.wasm'), false);
  assert.equal(AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES, 16 * 1024 * 1024);
  // Retired standalone profiles no longer resolve.
  assert.throws(
    () => resolveWasmFinalFormExpectation('layout', undefined),
    (err) => err instanceof PackageGateError && err.code === 'INVALID_ARGUMENTS',
  );
  assert.throws(
    () => resolveWasmFinalFormExpectation('font', undefined),
    (err) => err instanceof PackageGateError && err.code === 'INVALID_ARGUMENTS',
  );

  // Overrides may only add requirements / shrink the allowed surface.
  const widenedAllowed = (() => {
    try {
      resolveWasmFinalFormExpectation('core', { allowedExports: ['memory', 'rogue_export'] });
      return false;
    } catch (err) {
      return err.code === 'INVALID_ARGUMENTS';
    }
  })();
  assert.equal(widenedAllowed, true, 'widening allowedExports must be rejected');
  const tightened = resolveWasmFinalFormExpectation('core', {
    requiredExports: [{ name: '__heap_base', kind: 'global' }],
    allowedExports: ['memory'],
  });
  assert.ok(tightened.requiredExports.some((r) => r.name === '__heap_base'));
  assert.ok(tightened.allowedExports.includes('memory'));
  // Dropping a pinned required export from the override list is ignored:
  // the pin still applies (relaxation impossible).
  const pinned = resolveWasmFinalFormExpectation('core', { requiredExports: [] });
  assert.deepEqual([...pinned.requiredNames].sort(), [...AUDIT_CORE_V4_REQUIRED_EXPORTS].sort());

  // M92-R2: re-listing a pinned required export with its pinned kind (or
  // no kind) is accepted; a contradictory kind throws INVALID_ARGUMENTS
  // instead of silently keeping the pin (hides caller bugs otherwise).
  const relisted = resolveWasmFinalFormExpectation('core', {
    requiredExports: [{ name: 'memory', kind: 'memory' }, { name: 'air_layout_abi_version' }],
  });
  assert.equal(relisted.requiredExports.find((r) => r.name === 'memory').kind, 'memory');
  assert.throws(
    () => resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'memory', kind: 'function' }] }),
    (err) => err.code === 'INVALID_ARGUMENTS' && /memory/.test(err.message),
  );
  assert.throws(
    () => resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'fs_parse_face', kind: 'memory' }] }),
    (err) => err.code === 'INVALID_ARGUMENTS',
  );
});

test('M92 validateWasmModuleFinalForm: real core dist passes; stubs/corrupt/imports/wrong-surface fail closed', () => {
  const { core } = loadPrimaryWasm();
  const coreVerdict = validateWasmModuleFinalForm(core, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(coreVerdict.pass, true, coreVerdict.message);
  assert.equal(coreVerdict.importCount, 0);
  assert.equal(coreVerdict.exportCount, COMMITTED_CORE_EXPORT_COUNT);

  // Zero-filled stub (the classic "renamed placeholder" trap).
  const stub = validateWasmModuleFinalForm(Buffer.alloc(60000, 0), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(stub.pass, false);
  assert.equal(stub.code, 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC');

  // Truncated / tiny inputs.
  assert.equal(validateWasmModuleFinalForm(Buffer.from([0x00, 0x61]), AUDIT_WASM_FINAL_FORM.core).code, 'AUDIT_WASM_FINAL_FORM_TRUNCATED');
  assert.equal(validateWasmModuleFinalForm('not bytes', AUDIT_WASM_FINAL_FORM.core).pass, false);
  assert.equal(validateWasmModuleFinalForm(null, AUDIT_WASM_FINAL_FORM.core).pass, false);

  // Compiles but missing most pinned exports (tiny valid module).
  const sparse = validateWasmModuleFinalForm(
    minimalWasm({ exportsList: [{ name: 'memory', kind: 0x02 }] }),
    { requiredExports: AUDIT_WASM_FINAL_FORM.core.requiredExports },
  );
  assert.equal(sparse.pass, false);
  assert.equal(sparse.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');

  // Imports present -> hard fail even with a complete export surface.
  const withImports = validateWasmModuleFinalForm(
    minimalWasm({
      importsList: [{ module: 'env', name: 'host' }],
      exportsList: [{ name: 'memory', kind: 0x02 }],
    }),
    { requiredExports: [], allowedExports: null },
  );
  assert.equal(withImports.pass, false);
  assert.equal(withImports.code, 'AUDIT_WASM_FINAL_FORM_HAS_IMPORTS');

  // Wrong export kind (memory where a function is required).
  const wrongKind = validateWasmModuleFinalForm(
    wasmWithMemoryNamed('air_layout_abi_version'),
    { requiredExports: [{ name: 'air_layout_abi_version', kind: 'function' }], allowedExports: null },
  );
  assert.equal(wrongKind.pass, false);
  assert.equal(wrongKind.code, 'AUDIT_WASM_FINAL_FORM_EXPORT_KIND_MISMATCH');

  // Unexpected export outside the pinned surface.
  const extra = validateWasmModuleFinalForm(
    minimalWasm({
      exportsList: [
        { name: 'air_layout_abi_version', kind: 0x00 },
        { name: 'rogue_export', kind: 0x00 },
      ],
    }),
    {
      requiredExports: [{ name: 'air_layout_abi_version', kind: 'function' }],
      allowedExports: ['air_layout_abi_version'],
    },
  );
  assert.equal(extra.pass, false);
  assert.equal(extra.code, 'AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS');

  // M92-R2: malformed expected entries fail closed instead of being
  // skipped into a "nothing required" pass over an arbitrary module.
  for (const badExpected of [
    { requiredExports: [{ name: '' }] },
    { requiredExports: [{ name: null }] },
    { requiredExports: [{ name: 42 }] },
    { requiredExports: [{}] },
    { requiredExports: [null] },
    { requiredExports: 'air_layout_abi_version' },
    { requiredExports: [], allowedExports: 'memory' },
    null,
    [],
  ]) {
    const verdict = validateWasmModuleFinalForm(core, badExpected);
    assert.equal(verdict.pass, false, `malformed expectation must fail: ${JSON.stringify(badExpected)}`);
    assert.equal(verdict.code, 'AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION');
  }
  // String-form required entries (shorthand) remain valid input.
  const shorthand = validateWasmModuleFinalForm(
    minimalWasm({ exportsList: [{ name: 'memory', kind: 0x02 }] }),
    { requiredExports: ['memory'], allowedExports: null },
  );
  assert.equal(shorthand.pass, true, shorthand.message);
});

test('M92 validateWasmBrFinalForm: brotli twin passes; plain-bytes/corrupt/oversized/stub fail closed', () => {
  const { core } = loadPrimaryWasm();
  const br = brotliCompressSync(core);
  const ok = validateWasmBrFinalForm(br, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(ok.pass, true, ok.message);
  assert.equal(ok.decompressedBytes, core.length);

  // Plain .wasm bytes stored under the .br name must fail (not a brotli stream).
  const plainPassthrough = validateWasmBrFinalForm(core, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(plainPassthrough.pass, false);

  // Corrupt brotli stream.
  const corrupt = validateWasmBrFinalForm(Buffer.from([0xff, 0xff, 0xff, 0x00, 0x11, 0x22]), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(corrupt.pass, false);
  assert.equal(corrupt.code, 'AUDIT_WASM_BR_DECOMPRESS_FAILED');

  // Empty artifact.
  assert.equal(validateWasmBrFinalForm(Buffer.alloc(0), AUDIT_WASM_FINAL_FORM.core).code, 'AUDIT_WASM_BR_EMPTY');

  // Brotli of a stub: decompresses fine but is far under the size floor.
  const stubBr = brotliCompressSync(Buffer.alloc(1000, 0));
  const stubVerdict = validateWasmBrFinalForm(stubBr, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(stubVerdict.pass, false);
  assert.equal(stubVerdict.code, 'AUDIT_WASM_BR_TOO_SMALL');

  // Tightened expectation with an extra required export fails via the inner
  // module check.
  const crossWired = validateWasmBrFinalForm(
    br,
    resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'rogue_required_export' }] }),
  );
  assert.equal(crossWired.pass, false);
  assert.equal(crossWired.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');

  // Invalid decompression budget is rejected, never silently lifted.
  const badBudget = validateWasmBrFinalForm(br, AUDIT_WASM_FINAL_FORM.core, { maxDecompressedBytes: -1 });
  assert.equal(badBudget.pass, false);
  assert.equal(badBudget.code, 'AUDIT_WASM_BR_INVALID_BUDGET');
});

test('M349 content-info trio is required: absent/partial trio fails closed, full v4 trio passes, rogue extras rejected', () => {
  const expectation = {
    requiredExports: AUDIT_WASM_FINAL_FORM.core.requiredExports,
    allowedExports: AUDIT_WASM_FINAL_FORM.core.allowedExports,
  };
  const CONTENT_INFO = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];
  const fnExport = (name) => ({ name, kind: 0x00 });
  const memoryExport = { name: 'memory', kind: 0x02 };
  // M375/M380 R2: top-level AUDIT_WASM_FINAL_FORM.core is the ABI v4 profile (191 namespace).
  const baseNames = [...AUDIT_CORE_V4_NAMESPACE_EXPORTS, 'air_core_abi_version', 'air_core_capabilities'];
  const fullWasm = minimalWasm({ exportsList: [...baseNames.map(fnExport), memoryExport] });
  const fullVerdict = validateWasmModuleFinalForm(fullWasm, expectation);
  assert.equal(fullVerdict.pass, true, fullVerdict.message);
  assert.equal(fullVerdict.exportCount, 194);
  assert.equal(Object.prototype.hasOwnProperty.call(fullVerdict, 'optionalExports'), false);

  // Trio-less surface (legacy 175-export base) fails closed with all 3 missing.
  const absentNames = baseNames.filter((name) => !CONTENT_INFO.includes(name));
  const absentWasm = minimalWasm({ exportsList: [...absentNames.map(fnExport), memoryExport] });
  const absentVerdict = validateWasmModuleFinalForm(absentWasm, expectation);
  assert.equal(absentVerdict.pass, false);
  assert.equal(absentVerdict.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');
  assert.equal(absentVerdict.missingExports.length, 3);
  for (const name of CONTENT_INFO) assert.ok(absentVerdict.missingExports.includes(name));

  // Partial trio (1 or 2 of 3) fails closed listing only the missing names.
  for (const keep of [1, 2]) {
    const partialNames = [...absentNames, ...CONTENT_INFO.slice(0, keep)];
    const partialWasm = minimalWasm({ exportsList: [...partialNames.map(fnExport), memoryExport] });
    const verdict = validateWasmModuleFinalForm(partialWasm, expectation);
    assert.equal(verdict.pass, false);
    assert.equal(verdict.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');
    assert.equal(verdict.missingExports.length, 3 - keep);
    assert.deepEqual([...verdict.missingExports].sort(), CONTENT_INFO.slice(keep).sort());
  }

  // Wrong-kind content-info export fails closed (memory exported under the name).
  const wrongKindWasm = minimalWasm({
    exportsList: [
      ...baseNames.filter((name) => name !== 'air_style_content_ptr').map(fnExport),
      { name: 'air_style_content_ptr', kind: 0x02, index: 0 },
      memoryExport,
    ],
  });
  const wrongKindVerdict = validateWasmModuleFinalForm(wrongKindWasm, expectation);
  assert.equal(wrongKindVerdict.pass, false);
  assert.equal(wrongKindVerdict.code, 'AUDIT_WASM_FINAL_FORM_EXPORT_KIND_MISMATCH');

  // Allowed surface is not widened: full 196 + a rogue export fails closed.
  const rogueWasm = minimalWasm({
    exportsList: [...baseNames.map(fnExport), fnExport('rogue_export'), memoryExport],
  });
  const rogueVerdict = validateWasmModuleFinalForm(rogueWasm, expectation);
  assert.equal(rogueVerdict.pass, false);
  assert.equal(rogueVerdict.code, 'AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS');
});

test('M92 normalizeBundleLimitsMetadata: tighten-only, unknown/malformed rejected, absent stays {}', () => {
  assert.deepEqual(normalizeBundleLimitsMetadata(null), {});
  assert.deepEqual(normalizeBundleLimitsMetadata({}), {});
  assert.deepEqual(normalizeBundleLimitsMetadata({ bundleLimits: {} }), {});
  assert.deepEqual(
    normalizeBundleLimitsMetadata({ bundleLimits: { mainBytes: 1000, totalBytes: 2000 } }),
    { mainBytes: 1000, totalBytes: 2000 },
  );
  // Exactly at the platform defaults is allowed (not a relaxation).
  assert.deepEqual(
    normalizeBundleLimitsMetadata({ bundleLimits: { mainBytes: 4 * 1024 * 1024 } }),
    { mainBytes: 4 * 1024 * 1024 },
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: { mainBytes: 4 * 1024 * 1024 + 1 } }),
    (err) => err.code === 'BUNDLE_LIMITS_METADATA_RELAXATION_FORBIDDEN',
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: { totalBytes: 31 * 1024 * 1024 } }),
    (err) => err.code === 'BUNDLE_LIMITS_METADATA_RELAXATION_FORBIDDEN',
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: { bogusLimit: 1 } }),
    (err) => err.code === 'INVALID_BUNDLE_LIMITS_METADATA',
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: { mainBytes: 0 } }),
    (err) => err.code === 'INVALID_BUNDLE_LIMITS_METADATA',
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: { mainBytes: 1.5 } }),
    (err) => err.code === 'INVALID_BUNDLE_LIMITS_METADATA',
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: 'wide open' }),
    (err) => err.code === 'INVALID_BUNDLE_LIMITS_METADATA',
  );
  assert.throws(
    () => normalizeBundleLimitsMetadata({ bundleLimits: null }),
    (err) => err.code === 'INVALID_BUNDLE_LIMITS_METADATA',
  );
});

function gateForFiles(files, options = {}, manifest = MANIFEST) {
  return evaluateWxPackageSizes(inspectWxPackageFiles(files, { manifest }), options);
}

function goodCoreFiles(coreBytes) {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: coreBytes.length, bytesContent: coreBytes },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ];
}

test('M92 package gate: real core dist wasm + brotli twin pass final-form when bytes are readable', () => {
  const { core, coreBr } = loadPrimaryWasm();
  const files = [
    ...goodCoreFiles(core),
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
  ];
  const gate = gateForFiles(files, { requireAuditWasm: true });
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  const plain = gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core' && c.packagePath === CORE_PATH);
  assert.equal(plain.pass, true);
  assert.equal(plain.finalForm.performed, true);
  assert.equal(plain.finalForm.importCount, 0);
  const br = gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core-br' && c.packagePath === CORE_BR_PATH);
  assert.ok(br, 'wasm.br check for core-br must exist');
  assert.equal(br.pass, true, br.message);
  assert.equal(br.finalForm.performed, true);
  assert.equal(br.finalForm.artifactKind, 'wasm.br');
  assert.equal(gate.auditWasmPlacement.wasmBrFiles.length, 1);
  assert.equal(gate.auditWasmPlacement.wasmBrMaxDecompressedBytes, AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES);
});

test('M92 package gate: zero-filled stub core and corrupt/twin-mismatched .br fail closed via evaluate', () => {
  const { core, coreBr } = loadPrimaryWasm();

  // Stub sized above the floor but with no readable module content.
  const stubCore = Buffer.alloc(AUDIT_WASM_MIN_BYTES + 10000, 0);
  const stubGate = gateForFiles(goodCoreFiles(stubCore), { requireAuditWasm: true });
  assert.equal(stubGate.pass, false);
  assert.ok(stubGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC' && f.name === 'core'));

  // Valid plain core, but the .br twin carries a *different* module.
  const otherBr = brotliCompressSync(Buffer.alloc(AUDIT_WASM_MIN_BYTES + 10000, 0x61));
  const mismatched = gateForFiles([
    ...goodCoreFiles(core),
    { path: CORE_BR_PATH, bytes: otherBr.length, bytesContent: otherBr },
  ], { requireAuditWasm: true });
  assert.equal(mismatched.pass, false);
  assert.ok(mismatched.failures.some((f) => f.file === CORE_BR_PATH));

  // Corrupt .br stream.
  const corruptBr = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
  const corruptGate = gateForFiles([
    ...goodCoreFiles(core),
    { path: CORE_BR_PATH, bytes: corruptBr.length, bytesContent: corruptBr },
  ], { requireAuditWasm: true });
  assert.equal(corruptGate.pass, false);
  assert.ok(corruptGate.failures.some((f) => f.code === 'AUDIT_WASM_BR_DECOMPRESS_FAILED'));

  // M325 canonical rule: a misplaced core-named .br outside the canonical
  // twin path is rejected by the generic non-canonical wasm rule.
  const wrongPlace = gateForFiles([
    ...goodCoreFiles(core),
    { path: 'audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { requireAuditWasm: true });
  assert.equal(wrongPlace.pass, false);
  assert.ok(wrongPlace.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'audit_core.wasm.br'));
  assert.equal(wrongPlace.auditWasmPlacement.nonCanonicalWasmFiles.length, 1);
  assert.equal(wrongPlace.auditWasmPlacement.nonCanonicalWasmFiles[0].path, 'audit_core.wasm.br');

  // M325: any other non-canonical .wasm.br (e.g. a former standalone kernel
  // twin) fails closed under the same canonical rule.
  const retiredKernel = gateForFiles([
    ...goodCoreFiles(core),
    { path: 'audit_layout_kernel.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { requireAuditWasm: true });
  assert.equal(retiredKernel.pass, false);
  assert.ok(retiredKernel.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'audit_layout_kernel.wasm.br'));

  const brInMain = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true }, { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] });
  assert.equal(brInMain.pass, false);
  assert.ok(brInMain.failures.some((f) => f.code === 'AUDIT_WASM_BR_WRONG_PACKAGE'));

  // Unreadable .br (pure {path, bytes} manifest): fail-closed NOT_VERIFIED.
  const unreadable = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: core.length },
    { path: CORE_BR_PATH, bytes: coreBr.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(unreadable.pass, false);
  assert.ok(unreadable.failures.some((f) => f.code === 'AUDIT_WASM_BR_NOT_VERIFIED'));

  // Plain unreadable manifest keeps sizing-only verdict (performed=false).
  const plainUnreadable = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: core.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(plainUnreadable.pass, true, JSON.stringify(plainUnreadable.failures));
  const coreCheck = plainUnreadable.auditWasmPlacement.checks.find((c) => c.logicalName === 'core');
  assert.equal(coreCheck.finalForm.performed, false);
});

test('M92 bundleLimits metadata folds into effective limits and relaxed metadata throws fail-closed', () => {
  const { core } = loadPrimaryWasm();
  const files = goodCoreFiles(core);

  const tightenedManifest = {
    ...MANIFEST,
    bundleLimits: { mainBytes: 100 },
  };
  const tightened = gateForFiles(files, { requireAuditWasm: true }, tightenedManifest);
  assert.equal(tightened.limits.mainBytes, 100);
  assert.equal(tightened.pass, false);
  assert.ok(tightened.failures.some((f) => f.code === 'MAIN_PACKAGE_OVER_LIMIT'));
  assert.deepEqual(tightened.auditWasmPlacement.bundleLimitsMetadata, { mainBytes: 100 });

  // Relaxed metadata is a structural error, never a widened gate.
  const relaxedManifest = {
    ...MANIFEST,
    bundleLimits: { mainBytes: 8 * 1024 * 1024 },
  };
  assert.throws(
    () => gateForFiles(files, { requireAuditWasm: true }, relaxedManifest),
    (err) => err.code === 'BUNDLE_LIMITS_METADATA_RELAXATION_FORBIDDEN',
  );

  // Unknown metadata keys are rejected too.
  const bogusManifest = { ...MANIFEST, bundleLimits: { subpackageBytes: 1 } };
  assert.throws(
    () => gateForFiles(files, { requireAuditWasm: true }, bogusManifest),
    (err) => err.code === 'INVALID_BUNDLE_LIMITS_METADATA',
  );

  // No metadata: defaults unchanged.
  const plain = gateForFiles(files, { requireAuditWasm: true });
  assert.equal(plain.limits.mainBytes, 4 * 1024 * 1024);
  assert.deepEqual(plain.auditWasmPlacement.bundleLimitsMetadata, {});
});

test('M92 dir-level end-to-end: real core dist staged in audit-wasm passes; stub file fails', () => {
  const { core, coreBr } = loadPrimaryWasm();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm92-final-form-dir-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'game.js'), Buffer.alloc(133, 0x62));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm'), core);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm.br'), coreBr);

    const ok = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(ok.pass, true, JSON.stringify(ok.failures));

    // Replace the core wasm with a same-size zero stub: placement and
    // size still pass, final-form content must fail closed.
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm'), Buffer.alloc(core.length, 0));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.name === 'core' && f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M92 collectAuditWasmPlacement surfaces wasm.br companions with attribution', () => {
  const { core, coreBr } = loadPrimaryWasm();
  const files = [
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: core },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ];
  const attributed = inspectWxPackageFiles(files, { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.wasmBrFiles.length, 1);
  assert.equal(placement.wasmBrFiles[0].logicalName, 'core-br');
  assert.equal(placement.wasmBrFiles[0].artifactKind, 'wasm.br');
  assert.equal(placement.wasmBrFiles[0].ownerType, 'subpackage');
  assert.equal(placement.wasmBrFiles[0].subpackageRoot, 'audit-wasm');
  // M325 canonical rule: the misplaced main-root .br is surfaced in the
  // non-canonical wasm list so evaluate rejects it fail-closed.
  assert.equal(placement.nonCanonicalWasmFiles.length, 1);
  assert.equal(placement.nonCanonicalWasmFiles[0].path, 'audit_core.wasm.br');
  assert.equal(placement.nonCanonicalWasmFiles[0].ownerType, 'main');
  assert.equal(isCanonicalAuditWasmPackagePath('audit-wasm/audit_core.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('audit-wasm/audit_core.wasm.br'), false, 'canonical twin is allowed');
  assert.equal(isNonCanonicalWasmPath('audit_core.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('games/x/audit_core.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('audit_layout_kernel.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('games/x/audit_font_shaper.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('kernel.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('audit-wasm/layout_kernel.wasm.br'), true);
  assert.equal(isNonCanonicalWasmPath('audit-wasm/audit_core.wasm'), false);
  assert.equal(isNonCanonicalWasmPath('game.js'), false);
});

test('M92-R2 declared bytes must equal readable content length (plain and .br)', () => {
  const { core, coreBr } = loadPrimaryWasm();

  // Reviewer probe: core declared 60,000 B over the real dist bytes must NOT
  // pass on the declared number while real bytes validate.
  const underDeclared = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: 60000, bytesContent: core },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(underDeclared.pass, false);
  assert.ok(underDeclared.failures.some((f) => f.code === 'AUDIT_WASM_DECLARED_SIZE_MISMATCH' && f.name === 'core'));

  // Over-declared plain twin fails the same way (floor checks read the
  // declared number; content validation must not legitimize it).
  const overDeclared = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: core.length + 10000, bytesContent: core },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(overDeclared.pass, false);
  assert.ok(overDeclared.failures.some((f) => f.code === 'AUDIT_WASM_DECLARED_SIZE_MISMATCH' && f.name === 'core'));

  // .br twin with a lying declared size fails before content validation.
  const brUnderDeclared = gateForFiles([
    ...goodCoreFiles(core),
    { path: CORE_BR_PATH, bytes: 100, bytesContent: coreBr },
  ], { requireAuditWasm: true });
  assert.equal(brUnderDeclared.pass, false);
  assert.ok(brUnderDeclared.failures.some((f) => f.code === 'AUDIT_WASM_BR_DECLARED_SIZE_MISMATCH'));

  // Exact declared==readable stays green, and the verdict records both.
  const exact = gateForFiles(goodCoreFiles(core), { requireAuditWasm: true });
  assert.equal(exact.pass, true, JSON.stringify(exact.failures));
  const coreCheck = exact.auditWasmPlacement.checks.find((c) => c.logicalName === 'core');
  assert.equal(coreCheck.finalForm.declaredBytes, core.length);
  assert.equal(coreCheck.finalForm.readableBytes, core.length);
});

test('M92-R2/M325 stray audit core .wasm.br anywhere outside the canonical twin path fails closed under the canonical wasm rule', () => {
  const { core, coreBr } = loadPrimaryWasm();

  // Stray in a game subpackage (not main, not audit-wasm).
  const inGameSub = gateForFiles([
    ...goodCoreFiles(core),
    { path: 'games/audit-smoke/audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { requireAuditWasm: true });
  assert.equal(inGameSub.pass, false);
  assert.ok(inGameSub.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'games/audit-smoke/audit_core.wasm.br'));

  // Rejection is by path even when unreadable (pure {path, bytes}): the
  // plain core keeps the sizing-only verdict, so the stray is the sole failure.
  const unreadableStray = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: core.length },
    { path: 'audit_core.wasm.br', bytes: coreBr.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(unreadableStray.pass, false);
  assert.ok(unreadableStray.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'audit_core.wasm.br'));
  assert.equal(unreadableStray.failures.filter((f) => f.code === 'NON_CANONICAL_WASM_PRESENT').length, 1);
  assert.equal(unreadableStray.failures.filter((f) => f.code.startsWith('AUDIT_WASM')).length, 0);

  // M325: any non-canonical .wasm.br (e.g. a probe artifact kernel.wasm.br) is
  // rejected by the canonical rule; no basename is exempt.
  const probeBr = gateForFiles([
    ...goodCoreFiles(core),
    { path: 'kernel.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { requireAuditWasm: true });
  assert.equal(probeBr.pass, false);
  assert.ok(probeBr.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'kernel.wasm.br'));
  assert.equal(probeBr.auditWasmPlacement.nonCanonicalWasmFiles.length, 1);
});

test('M92 runPackageGate forwards final-form options without relaxing limits', () => {
  const { core, coreBr } = loadPrimaryWasm();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm92-run-gate-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm'), core);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm.br'), coreBr);
    const gate = runPackageGate({ dir: tmp, requireAuditWasm: true });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(gate.auditWasmPlacement.checks.filter((c) => c.finalForm && c.finalForm.performed).length, 2);
    // Relaxing via runPackageGate limits still throws.
    assert.throws(
      () => runPackageGate({ dir: tmp, limits: { mainBytes: 99 * 1024 * 1024 } }),
      (err) => err.code === 'LIMITS_RELAXATION_FORBIDDEN' || err.code === 'INVALID_LIMITS',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
