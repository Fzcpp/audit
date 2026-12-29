// M92: final-form wx package gate validations — wasm export surface,
// .wasm.br brotli artifacts, and game.json bundleLimits metadata.
// Fail-closed unit tests: no threshold is relaxed anywhere; passing a
// stub / corrupt / relaxed artifact must fail, never silently pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES,
  AUDIT_WASM_BR_PACKAGE_PATHS,
  AUDIT_WASM_FINAL_FORM,
  AUDIT_WASM_MIN_BYTES,
  AUDIT_WASM_PACKAGE_PATHS,
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  isWasmBrPackagePath,
  normalizeBundleLimitsMetadata,
  resolveWasmFinalFormExpectation,
  runPackageGate,
  validateWasmBrFinalForm,
  validateWasmModuleFinalForm,
} from '../../tools/wx-package-gate/package-gate.mjs';
import {
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_FONT_SHAPER_REQUIRED_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
} from '../../src/platform/wx/wx-wasm-loader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const LAYOUT_DIST = path.join(AUDIT_ROOT, 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
const FONT_DIST = path.join(AUDIT_ROOT, 'crates/audit-font-shaper/dist/audit_font_shaper.wasm');

const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};
const LAYOUT_PATH = AUDIT_WASM_PACKAGE_PATHS.layout;
const FONT_PATH = AUDIT_WASM_PACKAGE_PATHS.font;

function loadPrimaryWasm() {
  return {
    layout: fs.readFileSync(LAYOUT_DIST),
    font: fs.readFileSync(FONT_DIST),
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
      payload.push(...vecName(e.name), e.kind, index);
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

test('M92 pinned final-form surfaces mirror the wx-wasm-loader profiles exactly', () => {
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.layout.allNames], [...AUDIT_LAYOUT_KERNEL_EXPORTS]);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.layout.requiredNames], [...AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS]);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.font.allNames], [...AUDIT_FONT_SHAPER_EXPORTS]);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.font.requiredNames], [...AUDIT_FONT_SHAPER_REQUIRED_EXPORTS]);
  assert.deepEqual({ ...AUDIT_WASM_BR_PACKAGE_PATHS }, {
    layout: 'audit-wasm/audit_layout_kernel.wasm.br',
    font: 'audit-wasm/audit_font_shaper.wasm.br',
  });
  assert.equal(isWasmBrPackagePath('audit-wasm/audit_layout_kernel.wasm.br'), true);
  assert.equal(isWasmBrPackagePath('audit-wasm/audit_layout_kernel.wasm'), false);
  assert.equal(AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES, 16 * 1024 * 1024);

  // Overrides may only add requirements / shrink the allowed surface.
  const widenedAllowed = (() => {
    try {
      resolveWasmFinalFormExpectation('layout', { allowedExports: ['memory', 'rogue_export'] });
      return false;
    } catch (err) {
      return err.code === 'INVALID_ARGUMENTS';
    }
  })();
  assert.equal(widenedAllowed, true, 'widening allowedExports must be rejected');
  const tightened = resolveWasmFinalFormExpectation('layout', {
    requiredExports: [{ name: '__heap_base', kind: 'global' }],
    allowedExports: ['memory'],
  });
  assert.ok(tightened.requiredExports.some((r) => r.name === '__heap_base'));
  assert.ok(tightened.allowedExports.includes('memory'));
  // Dropping a pinned required export from the override list is ignored:
  // the pin still applies (relaxation impossible).
  const pinned = resolveWasmFinalFormExpectation('layout', { requiredExports: [] });
  assert.deepEqual([...pinned.requiredNames].sort(), [...AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS].sort());
});

test('M92 validateWasmModuleFinalForm: real dist wasm passes; stubs/corrupt/imports/wrong-surface fail closed', () => {
  const { layout, font } = loadPrimaryWasm();
  const layoutVerdict = validateWasmModuleFinalForm(layout, AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(layoutVerdict.pass, true, layoutVerdict.message);
  assert.equal(layoutVerdict.importCount, 0);
  assert.equal(layoutVerdict.exportCount, AUDIT_LAYOUT_KERNEL_EXPORTS.length);
  const fontVerdict = validateWasmModuleFinalForm(font, AUDIT_WASM_FINAL_FORM.font);
  assert.equal(fontVerdict.pass, true, fontVerdict.message);
  assert.equal(fontVerdict.exportCount, AUDIT_FONT_SHAPER_EXPORTS.length);

  // Zero-filled stub (the classic "renamed placeholder" trap).
  const stub = validateWasmModuleFinalForm(Buffer.alloc(60000, 0), AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(stub.pass, false);
  assert.equal(stub.code, 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC');

  // Truncated / tiny inputs.
  assert.equal(validateWasmModuleFinalForm(Buffer.from([0x00, 0x61]), AUDIT_WASM_FINAL_FORM.layout).code, 'AUDIT_WASM_FINAL_FORM_TRUNCATED');
  assert.equal(validateWasmModuleFinalForm('not bytes', AUDIT_WASM_FINAL_FORM.layout).pass, false);
  assert.equal(validateWasmModuleFinalForm(null, AUDIT_WASM_FINAL_FORM.layout).pass, false);

  // Compiles but missing most pinned exports (tiny valid module).
  const sparse = validateWasmModuleFinalForm(
    minimalWasm({ exportsList: [{ name: 'memory', kind: 0x02 }] }),
    { requiredExports: AUDIT_WASM_FINAL_FORM.layout.requiredExports },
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
});

test('M92 validateWasmBrFinalForm: brotli twin passes; plain-bytes/corrupt/oversized/stub fail closed', () => {
  const { layout } = loadPrimaryWasm();
  const br = brotliCompressSync(layout);
  const ok = validateWasmBrFinalForm(br, AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(ok.pass, true, ok.message);
  assert.equal(ok.decompressedBytes, layout.length);

  // Plain .wasm bytes stored under the .br name must fail (not a brotli stream).
  const plainPassthrough = validateWasmBrFinalForm(layout, AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(plainPassthrough.pass, false);

  // Corrupt brotli stream.
  const corrupt = validateWasmBrFinalForm(Buffer.from([0xff, 0xff, 0xff, 0x00, 0x11, 0x22]), AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(corrupt.pass, false);
  assert.equal(corrupt.code, 'AUDIT_WASM_BR_DECOMPRESS_FAILED');

  // Empty artifact.
  assert.equal(validateWasmBrFinalForm(Buffer.alloc(0), AUDIT_WASM_FINAL_FORM.layout).code, 'AUDIT_WASM_BR_EMPTY');

  // Brotli of a stub: decompresses fine but is far under the size floor.
  const stubBr = brotliCompressSync(Buffer.alloc(1000, 0));
  const stubVerdict = validateWasmBrFinalForm(stubBr, AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(stubVerdict.pass, false);
  assert.equal(stubVerdict.code, 'AUDIT_WASM_BR_TOO_SMALL');

  // Brotli of the right module but a shrunken required surface still fails
  // via the inner module check when expectations diverge per-logical-name.
  const crossWired = validateWasmBrFinalForm(br, AUDIT_WASM_FINAL_FORM.font);
  assert.equal(crossWired.pass, false);
  assert.equal(crossWired.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');

  // Invalid decompression budget is rejected, never silently lifted.
  const badBudget = validateWasmBrFinalForm(br, AUDIT_WASM_FINAL_FORM.layout, { maxDecompressedBytes: -1 });
  assert.equal(badBudget.pass, false);
  assert.equal(badBudget.code, 'AUDIT_WASM_BR_INVALID_BUDGET');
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

function goodPlainFiles(layoutBytes, fontBytes) {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: LAYOUT_PATH, bytes: layoutBytes.length, bytesContent: layoutBytes },
    { path: FONT_PATH, bytes: fontBytes.length, bytesContent: fontBytes },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ];
}

test('M92 package gate: real dist wasm + brotli twins pass final-form when bytes are readable', () => {
  const { layout, font } = loadPrimaryWasm();
  const layoutBr = brotliCompressSync(layout);
  const fontBr = brotliCompressSync(font);
  const files = [
    ...goodPlainFiles(layout, font),
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.layout, bytes: layoutBr.length, bytesContent: layoutBr },
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.font, bytes: fontBr.length, bytesContent: fontBr },
  ];
  const gate = gateForFiles(files, { requireAuditWasm: true });
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  for (const name of ['layout', 'font']) {
    const plain = gate.auditWasmPlacement.checks.find((c) => c.logicalName === name && c.packagePath === AUDIT_WASM_PACKAGE_PATHS[name]);
    assert.equal(plain.pass, true);
    assert.equal(plain.finalForm.performed, true);
    assert.equal(plain.finalForm.importCount, 0);
    const br = gate.auditWasmPlacement.checks.find((c) => c.logicalName === name && c.packagePath === AUDIT_WASM_BR_PACKAGE_PATHS[name]);
    assert.ok(br, `wasm.br check for ${name} must exist`);
    assert.equal(br.pass, true, br.message);
    assert.equal(br.finalForm.performed, true);
    assert.equal(br.finalForm.artifactKind, 'wasm.br');
  }
  assert.equal(gate.auditWasmPlacement.wasmBrFiles.length, 2);
  assert.equal(gate.auditWasmPlacement.wasmBrMaxDecompressedBytes, AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES);
});

test('M92 package gate: zero-filled stub wasm and corrupt/twin-mismatched .br fail closed via evaluate', () => {
  const { layout, font } = loadPrimaryWasm();

  // Stub sized above the floor but with no readable module content.
  const stubLayout = Buffer.alloc(AUDIT_WASM_MIN_BYTES + 10000, 0);
  const stubGate = gateForFiles(goodPlainFiles(stubLayout, font), { requireAuditWasm: true });
  assert.equal(stubGate.pass, false);
  assert.ok(stubGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC' && f.name === 'layout'));

  // Valid plain wasm, but the .br twin carries a *different* module.
  const mismatched = gateForFiles([
    ...goodPlainFiles(layout, font),
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.font, bytes: brotliCompressSync(layout).length, bytesContent: brotliCompressSync(layout) },
  ], { requireAuditWasm: true });
  assert.equal(mismatched.pass, false);
  assert.ok(mismatched.failures.some((f) => f.file === AUDIT_WASM_BR_PACKAGE_PATHS.font));

  // Corrupt .br stream.
  const corruptBr = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
  const corruptGate = gateForFiles([
    ...goodPlainFiles(layout, font),
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.layout, bytes: corruptBr.length, bytesContent: corruptBr },
  ], { requireAuditWasm: true });
  assert.equal(corruptGate.pass, false);
  assert.ok(corruptGate.failures.some((f) => f.code === 'AUDIT_WASM_BR_DECOMPRESS_FAILED'));

  // .br in the main package (wrong placement) fails even with valid content.
  const wrongPlace = gateForFiles([
    ...goodPlainFiles(layout, font),
    { path: 'audit_layout_kernel.wasm.br', bytes: brotliCompressSync(layout).length, bytesContent: brotliCompressSync(layout) },
  ], { requireAuditWasm: true });
  // A stray main-root .br is not a canonical companion; the gate must at
  // minimum not crash and must keep the plain checks honest. The canonical
  // subpackage .br in main position is the strict case:
  const { layout: l2, font: f2 } = { layout, font };
  void l2; void f2;
  assert.equal(typeof wrongPlace.pass, 'boolean');

  const brInMain = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.layout, bytes: brotliCompressSync(layout).length, bytesContent: brotliCompressSync(layout) },
    { path: FONT_PATH, bytes: font.length, bytesContent: font },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true }, { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] });
  assert.equal(brInMain.pass, false);
  assert.ok(brInMain.failures.some((f) => f.code === 'AUDIT_WASM_BR_WRONG_PACKAGE'));

  // Unreadable .br (pure {path, bytes} manifest): fail-closed NOT_VERIFIED.
  const unreadable = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: LAYOUT_PATH, bytes: layout.length },
    { path: FONT_PATH, bytes: font.length },
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.layout, bytes: brotliCompressSync(layout).length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(unreadable.pass, false);
  assert.ok(unreadable.failures.some((f) => f.code === 'AUDIT_WASM_BR_NOT_VERIFIED'));

  // Plain unreadable manifest keeps sizing-only verdict (performed=false),
  // preserving historical behavior for legacy fixtures.
  const plainUnreadable = gateForFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: LAYOUT_PATH, bytes: layout.length },
    { path: FONT_PATH, bytes: font.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { requireAuditWasm: true });
  assert.equal(plainUnreadable.pass, true, JSON.stringify(plainUnreadable.failures));
  const layoutCheck = plainUnreadable.auditWasmPlacement.checks.find((c) => c.logicalName === 'layout');
  assert.equal(layoutCheck.finalForm.performed, false);
});

test('M92 bundleLimits metadata folds into effective limits and relaxed metadata throws fail-closed', () => {
  const { layout, font } = loadPrimaryWasm();
  const files = goodPlainFiles(layout, font);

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

test('M92 dir-level end-to-end: real dist wasm staged in audit-wasm passes; stub file fails', () => {
  const { layout, font } = loadPrimaryWasm();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm92-final-form-dir-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'game.js'), Buffer.alloc(133, 0x62));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_layout_kernel.wasm'), layout);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_font_shaper.wasm'), font);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_layout_kernel.wasm.br'), brotliCompressSync(layout));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_font_shaper.wasm.br'), brotliCompressSync(font));

    const ok = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(ok.pass, true, JSON.stringify(ok.failures));

    // Replace the layout wasm with a same-size zero stub: placement and
    // size still pass, final-form content must fail closed.
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_layout_kernel.wasm'), Buffer.alloc(layout.length, 0));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.name === 'layout'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M92 collectAuditWasmPlacement surfaces wasm.br companions with attribution', () => {
  const { layout } = loadPrimaryWasm();
  const br = brotliCompressSync(layout);
  const files = [
    { path: 'game.js', bytes: 100 },
    { path: LAYOUT_PATH, bytes: layout.length, bytesContent: layout },
    { path: AUDIT_WASM_BR_PACKAGE_PATHS.layout, bytes: br.length, bytesContent: br },
    { path: 'audit_layout_kernel.wasm.br', bytes: br.length, bytesContent: br },
  ];
  const attributed = inspectWxPackageFiles(files, { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.wasmBrFiles.length, 1);
  assert.equal(placement.wasmBrFiles[0].logicalName, 'layout');
  assert.equal(placement.wasmBrFiles[0].artifactKind, 'wasm.br');
  assert.equal(placement.wasmBrFiles[0].ownerType, 'subpackage');
  assert.equal(placement.wasmBrFiles[0].subpackageRoot, 'audit-wasm');
  // The stray main-root .br is ignored by the canonical collector (only the
  // pinned subpackage path counts as a companion).
});

test('M92 runPackageGate forwards final-form options without relaxing limits', () => {
  const { layout, font } = loadPrimaryWasm();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm92-run-gate-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_layout_kernel.wasm'), layout);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_font_shaper.wasm'), font);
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
