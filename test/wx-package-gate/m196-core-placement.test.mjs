// M196: single-core audit wasm placement/final-form gate tests. The default
// `core` mode accepts the canonical unified package
// (audit-wasm/audit_core.wasm + audit-wasm/audit_core.wasm.br, logical
// core/core-br) and rejects a missing core when requireAuditWasm; explicit
// `legacy-two-wasm` mode keeps validating the legacy layout/font pair.
// Pure Node, no Chrome / WeChat CLI involved.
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
  AUDIT_WASM_BR_PACKAGE_PATHS,
  AUDIT_WASM_FINAL_FORM,
  AUDIT_WASM_MIN_BYTES,
  AUDIT_WASM_MODES,
  AUDIT_WASM_PACKAGE_PATHS,
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  formatPackageGateReport,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  isStrayAuditWasmBrPath,
  resolveAuditWasmMinBytes,
  resolveAuditWasmMode,
  resolveWasmFinalFormExpectation,
  runPackageGate,
  shouldCheckAuditWasmPlacement,
  validateWasmBrFinalForm,
  validateWasmModuleFinalForm,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { runCli } from '../../tools/wx-package-gate/check-wx-package.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
} from '../../src/platform/wx/wx-wasm-loader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const CORE_DIST = path.join(AUDIT_ROOT, 'crates/audit-core/dist/audit_core.wasm');
const CORE_BR_DIST = path.join(AUDIT_ROOT, 'crates/audit-core/dist/audit_core.wasm.br');
const LAYOUT_DIST = path.join(AUDIT_ROOT, 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
const FONT_DIST = path.join(AUDIT_ROOT, 'crates/audit-font-shaper/dist/audit_font_shaper.wasm');

const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};
const CORE_PATH = 'audit-wasm/audit_core.wasm';
const CORE_BR_PATH = 'audit-wasm/audit_core.wasm.br';
const LAYOUT_PATH = 'audit-wasm/audit_layout_kernel.wasm';
const FONT_PATH = 'audit-wasm/audit_font_shaper.wasm';

let cachedDist = null;
function loadDist() {
  if (!cachedDist) {
    cachedDist = {
      core: fs.readFileSync(CORE_DIST),
      coreBr: fs.readFileSync(CORE_BR_DIST),
      layout: fs.readFileSync(LAYOUT_DIST),
      font: fs.readFileSync(FONT_DIST),
    };
  }
  return cachedDist;
}

function goodCoreFiles(core, coreBr) {
  const files = [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
  ];
  if (core) files.push({ path: CORE_PATH, bytes: core.length, bytesContent: core });
  if (coreBr) files.push({ path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr });
  files.push({ path: 'audit-wasm/game.js', bytes: 133 });
  files.push({ path: 'games/audit-smoke/package.bin', bytes: 200 });
  return files;
}

// Minimal valid wasm carrying exactly the required unified-core export surface
// (109 empty functions + memory) plus an opaque custom section padding it over
// the 50,000 B floor. Used to exercise the .br twin-mismatch path without
// needing a second 1.5 MB build.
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
function buildMinimalCoreSurfaceWasm(padToBytes) {
  const fnNames = [...AUDIT_CORE_NAMESPACE_EXPORTS, 'air_core_abi_version', 'air_core_capabilities'];
  const parts = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  parts.push(...section(1, [0x01, 0x60, 0x00, 0x00]));
  parts.push(...section(3, [...uleb(fnNames.length), ...Array.from({ length: fnNames.length }, () => 0x00)]));
  parts.push(...section(5, [0x01, 0x00, 0x01]));
  const exportPayload = [...uleb(fnNames.length + 1)];
  for (let i = 0; i < fnNames.length; i += 1) exportPayload.push(...vecName(fnNames[i]), 0x00, ...uleb(i));
  exportPayload.push(...vecName('memory'), 0x02, 0x00);
  parts.push(...section(7, exportPayload));
  const bodies = Array.from({ length: fnNames.length }, () => [0x00, 0x0b]);
  const codePayload = [...uleb(bodies.length)];
  for (const b of bodies) codePayload.push(...uleb(b.length), ...b);
  parts.push(...section(10, codePayload));
  const buf = Buffer.from(parts);
  if (padToBytes > buf.length) {
    const payloadLen = padToBytes - buf.length;
    parts.push(0x00, ...uleb(payloadLen), 0x00, ...Array(Math.max(0, payloadLen - 1)).fill(0));
  }
  return Buffer.from(parts);
}

test('M196 core constants, pinned 112-export profile and helper surfaces', () => {
  assert.deepEqual({ ...AUDIT_CORE_WASM_PACKAGE_PATHS }, { core: 'audit-wasm/audit_core.wasm' });
  assert.deepEqual({ ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS }, { 'core-br': 'audit-wasm/audit_core.wasm.br' });
  assert.equal(AUDIT_WASM_MODES.core, 'core');
  assert.equal(AUDIT_WASM_MODES.legacyTwoWasm, 'legacy-two-wasm');
  // Legacy canonical paths stay untouched for explicit legacy-two-wasm mode.
  assert.deepEqual({ ...AUDIT_WASM_PACKAGE_PATHS }, {
    layout: 'audit-wasm/audit_layout_kernel.wasm',
    font: 'audit-wasm/audit_font_shaper.wasm',
  });
  assert.deepEqual({ ...AUDIT_WASM_BR_PACKAGE_PATHS }, {
    layout: 'audit-wasm/audit_layout_kernel.wasm.br',
    font: 'audit-wasm/audit_font_shaper.wasm.br',
  });
  // The pinned core surface mirrors wx-wasm-loader's audit-core profile exactly.
  assert.equal(AUDIT_CORE_EXPORTS.length, 112);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.core.allNames], [...AUDIT_CORE_EXPORTS]);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.core.requiredNames], [...AUDIT_CORE_REQUIRED_EXPORTS]);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredExports.find((r) => r.name === 'memory').kind, 'memory');
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredExports.find((r) => r.name === 'air_core_abi_version').kind, 'function');

  assert.equal(AUDIT_WASM_MIN_BYTES, 50000);
  assert.deepEqual(resolveAuditWasmMinBytes(undefined), { core: 50000, layout: 50000, font: 50000 });
  assert.deepEqual(resolveAuditWasmMinBytes({ core: 80000 }), { core: 80000, layout: 50000, font: 50000 });
  assert.throws(() => resolveAuditWasmMinBytes({ core: 49999 }), /放宽|RELAXATION/);
  assert.throws(() => resolveAuditWasmMinBytes({ bogus: 1 }), /未知/);

  // core-br shares the pinned core surface; overrides stay tighten-only.
  const coreExp = resolveWasmFinalFormExpectation('core', undefined);
  const coreBrExp = resolveWasmFinalFormExpectation('core-br', undefined);
  assert.deepEqual([...coreBrExp.allNames], [...coreExp.allNames]);
  assert.deepEqual([...coreBrExp.requiredNames], [...coreExp.requiredNames]);
  assert.throws(() => resolveWasmFinalFormExpectation('bogus', undefined), (e) => e.code === 'INVALID_ARGUMENTS');
  assert.throws(
    () => resolveWasmFinalFormExpectation('core', { allowedExports: ['memory', 'rogue_export'] }),
    (e) => e.code === 'INVALID_ARGUMENTS',
  );
  assert.throws(
    () => resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'memory', kind: 'function' }] }),
    (e) => e.code === 'INVALID_ARGUMENTS',
  );
  const tightened = resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'extra_required_export' }] });
  assert.ok(tightened.requiredNames.includes('extra_required_export'));

  // Stray detection covers the unified core twin.
  assert.equal(isStrayAuditWasmBrPath(CORE_BR_PATH), false);
  assert.equal(isStrayAuditWasmBrPath('audit_core.wasm.br'), true);
  assert.equal(isStrayAuditWasmBrPath('games/x/audit_core.wasm.br'), true);
  assert.equal(isStrayAuditWasmBrPath('audit-wasm/audit_layout_kernel.wasm.br'), false);
  assert.equal(isStrayAuditWasmBrPath('kernel.wasm.br'), false);

  // Enablement recognizes core declarations (and still ignores bare entries).
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditWasm: true }] }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_BR_PATH, bytes: 1, auditWasm: true }] }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditCore: true }] }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1 }] }), false);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: true }), true);
});

test('M196 core profile: real dist audit_core.wasm(.br) passes; legacy modules cross-wired fail closed', () => {
  const { core, coreBr, layout } = loadDist();
  const verdict = validateWasmModuleFinalForm(core, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(verdict.pass, true, verdict.message);
  assert.equal(verdict.importCount, 0);
  assert.equal(verdict.exportCount, AUDIT_CORE_EXPORTS.length);
  const brVerdict = validateWasmBrFinalForm(coreBr, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(brVerdict.pass, true, brVerdict.message);
  assert.equal(brVerdict.decompressedBytes, core.length);
  assert.equal(AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES, 16 * 1024 * 1024);

  assert.equal(
    validateWasmModuleFinalForm(Buffer.alloc(60000, 0), AUDIT_WASM_FINAL_FORM.core).code,
    'AUDIT_WASM_FINAL_FORM_BAD_MAGIC',
  );
  // Cross-wired: the legacy layout module lacks the style/render/core surface.
  const layoutAsCore = validateWasmModuleFinalForm(layout, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(layoutAsCore.pass, false);
  assert.equal(layoutAsCore.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');
  // The unified core has exports outside the legacy layout surface.
  const coreAsLayout = validateWasmModuleFinalForm(core, AUDIT_WASM_FINAL_FORM.layout);
  assert.equal(coreAsLayout.pass, false);
  assert.equal(coreAsLayout.code, 'AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS');

  assert.equal(
    validateWasmBrFinalForm(Buffer.from([0xff, 0x00, 0x11]), AUDIT_WASM_FINAL_FORM.core).code,
    'AUDIT_WASM_BR_DECOMPRESS_FAILED',
  );
  assert.equal(
    validateWasmBrFinalForm(brotliCompressSync(Buffer.alloc(1000, 0)), AUDIT_WASM_FINAL_FORM.core).code,
    'AUDIT_WASM_BR_TOO_SMALL',
  );
});

test('M196 resolveAuditWasmMode: core default, manifest declarations, explicit legacy, invalid rejected', () => {
  assert.deepEqual(resolveAuditWasmMode({}), { mode: 'core', source: 'default' });
  assert.deepEqual(resolveAuditWasmMode({ manifestEntries: [] }), { mode: 'core', source: 'default' });
  assert.deepEqual(resolveAuditWasmMode({ auditWasmMode: 'core' }), { mode: 'core', source: 'option' });
  assert.deepEqual(
    resolveAuditWasmMode({ auditWasmMode: 'legacy-two-wasm', manifestEntries: [{ packagePath: CORE_PATH, auditWasm: true }] }),
    { mode: 'legacy-two-wasm', source: 'option' },
    'explicit option wins over manifest declarations',
  );
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditWasm: true }] }),
    { mode: 'core', source: 'manifest' },
  );
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditCore: true }] }),
    { mode: 'core', source: 'manifest' },
  );
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: CORE_BR_PATH, bytes: 1, auditWasm: true }] }),
    { mode: 'core', source: 'manifest' },
  );
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1, auditWasm: true }] }),
    { mode: 'legacy-two-wasm', source: 'manifest' },
  );
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: FONT_PATH, bytes: 1, fromGameJsonManifest: true }] }),
    { mode: 'legacy-two-wasm', source: 'manifest' },
  );
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1, legacyTwoWasm: true }] }),
    { mode: 'legacy-two-wasm', source: 'manifest' },
  );
  // Bare legacy entries without audit flags never select legacy mode.
  assert.deepEqual(
    resolveAuditWasmMode({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1 }] }),
    { mode: 'core', source: 'default' },
  );
  // Core declaration wins over a coexisting legacy declaration.
  assert.deepEqual(
    resolveAuditWasmMode({
      manifestEntries: [
        { packagePath: LAYOUT_PATH, bytes: 1, auditWasm: true, legacyTwoWasm: true },
        { packagePath: CORE_PATH, bytes: 1, auditWasm: true },
      ],
    }),
    { mode: 'core', source: 'manifest' },
  );
  for (const bad of ['bogus', 'legacy', '', true, 42]) {
    assert.throws(
      () => resolveAuditWasmMode({ auditWasmMode: bad }),
      (e) => e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
      `invalid auditWasmMode ${JSON.stringify(bad)} must throw fail-closed`,
    );
  }
});

test('M196 collectAuditWasmPlacement surfaces core / core-br with subpackage attribution', () => {
  const { core, coreBr } = loadDist();
  const files = [
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: core },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ];
  const attributed = inspectWxPackageFiles(files, { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.auditFiles.length, 1);
  assert.equal(placement.auditFiles[0].logicalName, 'core');
  assert.equal(placement.auditFiles[0].packagePath, CORE_PATH);
  assert.equal(placement.auditFiles[0].artifactKind, 'wasm');
  assert.equal(placement.auditFiles[0].ownerType, 'subpackage');
  assert.equal(placement.auditFiles[0].subpackageRoot, 'audit-wasm');
  assert.equal(placement.wasmBrFiles.length, 1);
  assert.equal(placement.wasmBrFiles[0].logicalName, 'core-br');
  assert.equal(placement.wasmBrFiles[0].packagePath, CORE_BR_PATH);
  assert.equal(placement.wasmBrFiles[0].artifactKind, 'wasm.br');
  assert.equal(placement.wasmBrFiles[0].ownerType, 'subpackage');
  assert.equal(placement.strayWasmBrFiles.length, 0);
});

test('M196 core default: core-only package passes with requireAuditWasm (final-form 112 exports, core-br twin)', () => {
  const { core, coreBr } = loadDist();
  const gate = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, coreBr), { manifest: MANIFEST }),
    { requireAuditWasm: true },
  );
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.exitCode, 0);
  assert.equal(gate.auditWasmPlacement.enabled, true);
  assert.equal(gate.auditWasmPlacement.mode, 'core');
  assert.equal(gate.auditWasmPlacement.modeSource, 'default');
  assert.deepEqual(gate.auditWasmPlacement.coreCanonicalPaths, { ...AUDIT_CORE_WASM_PACKAGE_PATHS });
  assert.deepEqual(gate.auditWasmPlacement.coreBrPackagePaths, { ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS });

  const coreCheck = gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core');
  assert.ok(coreCheck, 'core check must exist');
  assert.equal(coreCheck.pass, true, JSON.stringify(coreCheck));
  assert.equal(coreCheck.packagePath, CORE_PATH);
  assert.equal(coreCheck.ownerType, 'subpackage');
  assert.equal(coreCheck.finalForm.performed, true);
  assert.equal(coreCheck.finalForm.importCount, 0);
  assert.equal(coreCheck.finalForm.exportCount, AUDIT_CORE_EXPORTS.length);
  assert.equal(coreCheck.finalForm.declaredBytes, core.length);
  assert.equal(coreCheck.finalForm.readableBytes, core.length);

  const brCheck = gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core-br');
  assert.ok(brCheck, 'core-br check must exist');
  assert.equal(brCheck.pass, true, brCheck.message);
  assert.equal(brCheck.packagePath, CORE_BR_PATH);
  assert.equal(brCheck.finalForm.performed, true);
  assert.equal(brCheck.finalForm.artifactKind, 'wasm.br');
  assert.equal(brCheck.finalForm.decompressedBytes, core.length);
  assert.equal(brCheck.finalForm.exportCount, AUDIT_CORE_EXPORTS.length);
  assert.equal(gate.auditWasmPlacement.wasmBrFiles.length, 1);
  assert.equal(gate.auditWasmPlacement.wasmBrFiles[0].logicalName, 'core-br');
  assert.equal(gate.auditWasmPlacement.auditFiles.length, 1);
  assert.equal(gate.auditWasmPlacement.auditFiles[0].logicalName, 'core');

  const wasmSub = gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm');
  assert.ok(wasmSub && wasmSub.bytes >= core.length + coreBr.length);
  assert.ok(gate.actual.mainBytes < 1000, `main must stay tiny: ${gate.actual.mainBytes}`);
  assert.match(formatPackageGateReport(gate), /audit wasm placement: enabled=true mode=core \(default\)/);
});

test('M196 core default: core plain without the .br twin still passes (twin optional-if-present)', () => {
  const { core } = loadDist();
  const gate = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    { requireAuditWasm: true },
  );
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.auditWasmPlacement.checks.filter((c) => c.logicalName === 'core-br').length, 0);
  assert.equal(gate.auditWasmPlacement.wasmBrFiles.length, 0);
  assert.equal(gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core').pass, true);
});

test('M196 core default: missing core / wrong package / tiny stub / manifest size mismatch reject', () => {
  const { core } = loadDist();

  const missing = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core' && f.file === CORE_PATH));

  // Legacy layout/font package is not core: default mode rejects missing core.
  const legacyOnly = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: LAYOUT_PATH, bytes: 900000 },
    { path: FONT_PATH, bytes: 190000 },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(legacyOnly.pass, false);
  assert.equal(legacyOnly.auditWasmPlacement.mode, 'core');
  assert.ok(legacyOnly.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));

  // Package whose manifest omits the audit-wasm subpackage: canonical core file
  // is attributed to main -> WRONG_PACKAGE (never silently accepted).
  const wrongManifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
  const wrongPkg = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { manifest: wrongManifest }), { requireAuditWasm: true });
  assert.equal(wrongPkg.pass, false);
  assert.ok(wrongPkg.failures.some((f) => f.code === 'AUDIT_WASM_WRONG_PACKAGE' && f.name === 'core'));

  // Root-placed audit_core.wasm never satisfies the canonical subpackage path.
  const mainRoot = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'audit_core.wasm', bytes: core.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(mainRoot.pass, false);
  assert.ok(mainRoot.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));

  const tiny = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: 1024 },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(tiny.pass, false);
  assert.ok(tiny.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'core'));

  const raised = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    { requireAuditWasm: true, auditWasmMinBytes: { core: core.length + 1 } },
  );
  assert.equal(raised.pass, false);
  assert.ok(raised.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'core'));

  const mismatch = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    { wasmManifestEntries: [{ packagePath: CORE_PATH, bytes: core.length + 1, auditWasm: true }] },
  );
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.auditWasmPlacement.enabled, true);
  assert.equal(mismatch.auditWasmPlacement.mode, 'core');
  assert.equal(mismatch.auditWasmPlacement.modeSource, 'manifest');
  assert.ok(mismatch.failures.some((f) => f.code === 'AUDIT_WASM_SIZE_MISMATCH' && f.name === 'core'));
});

test('M196 core default: final-form rejects stub / legacy-renamed core / size lie / .br problems fail closed', () => {
  const { core, coreBr, layout } = loadDist();

  const stubGate = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: Buffer.alloc(core.length, 0) },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(stubGate.pass, false);
  assert.ok(stubGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC' && f.name === 'core'));

  const legacyAsCore = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: layout.length, bytesContent: layout },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(legacyAsCore.pass, false);
  assert.ok(legacyAsCore.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));

  const lie = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length + 100, bytesContent: core },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(lie.pass, false);
  assert.ok(lie.failures.some((f) => f.code === 'AUDIT_WASM_DECLARED_SIZE_MISMATCH' && f.name === 'core'));

  const corruptBr = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
  const corrupt = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: CORE_BR_PATH, bytes: corruptBr.length, bytesContent: corruptBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(corrupt.pass, false);
  assert.ok(corrupt.failures.some((f) => f.code === 'AUDIT_WASM_BR_DECOMPRESS_FAILED' && f.file === CORE_BR_PATH));

  // Valid core-profile .br that decompresses to different bytes than plain core
  // fails the twin agreement check (synthetic surface padded over the floor).
  const syntheticCore = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 10000);
  assert.ok(syntheticCore.length > AUDIT_WASM_MIN_BYTES);
  const syntheticBr = brotliCompressSync(syntheticCore);
  const mismatchBr = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: CORE_BR_PATH, bytes: syntheticBr.length, bytesContent: syntheticBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(mismatchBr.pass, false);
  assert.ok(mismatchBr.failures.some((f) => f.code === 'AUDIT_WASM_BR_PLAIN_MISMATCH' && f.name === 'core-br'));

  const unreadable = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length },
    { path: CORE_BR_PATH, bytes: coreBr.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(unreadable.pass, false);
  assert.ok(unreadable.failures.some((f) => f.code === 'AUDIT_WASM_BR_NOT_VERIFIED' && f.name === 'core-br'));
});

test('M196 core-br wrong-package / stray placement rejected', () => {
  const { core, coreBr } = loadDist();

  const wrongManifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
  const brInMain = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: core },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { manifest: wrongManifest }), { requireAuditWasm: true });
  assert.equal(brInMain.pass, false);
  assert.ok(brInMain.failures.some((f) => f.code === 'AUDIT_WASM_BR_WRONG_PACKAGE' && f.name === 'core-br'));

  const strayMain = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: 'audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(strayMain.pass, false);
  assert.ok(strayMain.failures.some((f) => f.code === 'AUDIT_WASM_BR_STRAY_PATH' && f.file === 'audit_core.wasm.br'));
  assert.equal(strayMain.auditWasmPlacement.strayWasmBrFiles.length, 1);

  const straySub = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: 'games/audit-smoke/audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(straySub.pass, false);
  assert.ok(straySub.failures.some((f) => f.code === 'AUDIT_WASM_BR_STRAY_PATH' && f.file === 'games/audit-smoke/audit_core.wasm.br'));
});

test('M196 explicit legacy-two-wasm: legacy pair passes only when declared; core default rejects it', () => {
  const { layout, font } = loadDist();
  const legacyFiles = [
    { path: 'game.js', bytes: 100 },
    { path: LAYOUT_PATH, bytes: layout.length, bytesContent: layout },
    { path: FONT_PATH, bytes: font.length, bytesContent: font },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ];
  const viaOption = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
    requireAuditWasm: true,
    auditWasmMode: 'legacy-two-wasm',
  });
  assert.equal(viaOption.pass, true, JSON.stringify(viaOption.failures));
  assert.equal(viaOption.auditWasmPlacement.mode, 'legacy-two-wasm');
  assert.equal(viaOption.auditWasmPlacement.modeSource, 'option');
  assert.deepEqual(viaOption.auditWasmPlacement.checks.map((c) => c.logicalName).sort(), ['font', 'layout']);
  for (const check of viaOption.auditWasmPlacement.checks) {
    assert.equal(check.pass, true, check.message);
    assert.equal(check.finalForm.performed, true);
    assert.equal(check.finalForm.importCount, 0);
  }

  const viaManifest = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
    wasmManifestEntries: [
      { packagePath: LAYOUT_PATH, bytes: layout.length, auditWasm: true, legacyTwoWasm: true },
      { packagePath: FONT_PATH, bytes: font.length, auditWasm: true, legacyTwoWasm: true },
    ],
  });
  assert.equal(viaManifest.pass, true, JSON.stringify(viaManifest.failures));
  assert.equal(viaManifest.auditWasmPlacement.enabled, true);
  assert.equal(viaManifest.auditWasmPlacement.mode, 'legacy-two-wasm');
  assert.equal(viaManifest.auditWasmPlacement.modeSource, 'manifest');

  // Default mode is core: without an explicit legacy declaration the legacy
  // pair is rejected for its missing core under requireAuditWasm.
  const asDefault = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(asDefault.pass, false);
  assert.equal(asDefault.auditWasmPlacement.mode, 'core');
  assert.equal(asDefault.auditWasmPlacement.modeSource, 'default');
  assert.ok(asDefault.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));

  const forcedCore = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
    requireAuditWasm: true,
    auditWasmMode: 'core',
  });
  assert.equal(forcedCore.pass, false);
  assert.equal(forcedCore.auditWasmPlacement.modeSource, 'option');
  assert.ok(forcedCore.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));
});

test('M196 auditWasmMode is validated eagerly even when the check is disabled', () => {
  const inspection = inspectWxPackageFiles([{ path: 'game.js', bytes: 10 }]);
  assert.throws(
    () => evaluateWxPackageSizes(inspection, { auditWasmMode: 'bogus' }),
    (e) => e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
  );
});

test('M196 wasmFinalForm overrides tighten the core pin fail-closed', () => {
  const { core } = loadDist();
  const withRequired = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    {
      requireAuditWasm: true,
      wasmFinalForm: { core: { requiredExports: [{ name: 'rogue_required_export', kind: 'function' }] } },
    },
  );
  assert.equal(withRequired.pass, false);
  assert.ok(withRequired.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));

  assert.throws(
    () => evaluateWxPackageSizes(
      inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
      { requireAuditWasm: true, wasmFinalForm: { core: { allowedExports: ['memory', 'rogue_export'] } } },
    ),
    (e) => e.code === 'INVALID_ARGUMENTS',
  );
});

test('M196 build-wx M186 manifest entries: core/core-br declare core mode; legacyTwoWasm entries declare legacy mode', () => {
  const { core, coreBr, layout, font } = loadDist();
  const coreGate = evaluateWxPackageSizes(inspectWxPackageFiles(goodCoreFiles(core, coreBr), { manifest: MANIFEST }), {
    wasmManifestEntries: [
      { logicalName: 'core', packagePath: CORE_PATH, dest: CORE_PATH, path: CORE_PATH, bytes: core.length, auditWasm: true, auditCore: true },
      { logicalName: 'core-br', packagePath: CORE_BR_PATH, dest: CORE_BR_PATH, path: CORE_BR_PATH, bytes: coreBr.length, auditWasm: true, auditCore: true },
    ],
  });
  assert.equal(coreGate.pass, true, JSON.stringify(coreGate.failures));
  assert.equal(coreGate.auditWasmPlacement.enabled, true);
  assert.equal(coreGate.auditWasmPlacement.mode, 'core');
  assert.equal(coreGate.auditWasmPlacement.modeSource, 'manifest');
  assert.equal(coreGate.auditWasmPlacement.checks.length, 2);
  for (const c of coreGate.auditWasmPlacement.checks) assert.equal(c.pass, true, c.message);

  const legacyFiles = [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: LAYOUT_PATH, bytes: layout.length, bytesContent: layout },
    { path: FONT_PATH, bytes: font.length, bytesContent: font },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ];
  const legacyGate = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
    wasmManifestEntries: [
      { logicalName: 'layout', packagePath: LAYOUT_PATH, dest: LAYOUT_PATH, path: LAYOUT_PATH, bytes: layout.length, auditWasm: true, legacyTwoWasm: true },
      { logicalName: 'font', packagePath: FONT_PATH, dest: FONT_PATH, path: FONT_PATH, bytes: font.length, auditWasm: true, legacyTwoWasm: true },
    ],
  });
  assert.equal(legacyGate.pass, true, JSON.stringify(legacyGate.failures));
  assert.equal(legacyGate.auditWasmPlacement.enabled, true);
  assert.equal(legacyGate.auditWasmPlacement.mode, 'legacy-two-wasm');
  assert.equal(legacyGate.auditWasmPlacement.modeSource, 'manifest');
  assert.equal(legacyGate.auditWasmPlacement.checks.length, 2);
  for (const c of legacyGate.auditWasmPlacement.checks) assert.equal(c.pass, true, c.message);
});

test('M196 dir-level end-to-end + CLI: real core dist passes; explicit legacy fails closed on core-only', () => {
  const { core, coreBr } = loadDist();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm196-core-dir-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'game.js'), Buffer.alloc(133, 0x62));
    fs.writeFileSync(path.join(tmp, CORE_PATH), core);
    fs.writeFileSync(path.join(tmp, CORE_BR_PATH), coreBr);
    fs.writeFileSync(path.join(tmp, 'games', 'audit-smoke', 'package.bin'), Buffer.alloc(200, 0x63));

    const gate = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(gate.auditWasmPlacement.mode, 'core');
    assert.equal(gate.auditWasmPlacement.modeSource, 'default');
    assert.ok(gate.auditWasmPlacement.checks.some((c) => c.logicalName === 'core' && c.finalForm.performed && c.finalForm.exportCount === 112));
    assert.ok(gate.auditWasmPlacement.checks.some((c) => c.logicalName === 'core-br' && c.finalForm.performed && c.finalForm.exportCount === 112));
    assert.ok(gate.actual.mainBytes < 5000, `main must stay tiny: ${gate.actual.mainBytes}`);
    assert.equal(gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm').bytes, 133 + core.length + coreBr.length);

    const run = runPackageGate({ dir: tmp, requireAuditWasm: true });
    assert.equal(run.pass, true, JSON.stringify(run.failures));
    assert.equal(run.auditWasmPlacement.mode, 'core');

    const legacyRun = runPackageGate({ dir: tmp, requireAuditWasm: true, auditWasmMode: 'legacy-two-wasm' });
    assert.equal(legacyRun.pass, false);
    assert.ok(legacyRun.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'layout'));
    assert.ok(legacyRun.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'font'));

    const sink = { write() {} };
    const jsonOut = path.join(tmp, 'out', 'core.json');
    const exitCode = runCli(['--dir', tmp, '--require-audit-wasm', '--json', jsonOut], { stdout: sink, stderr: sink });
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(parsed.pass, true);
    assert.equal(parsed.auditWasmPlacement.mode, 'core');
    assert.equal(parsed.cli.auditWasmMode, null);

    const legacyJson = path.join(tmp, 'out', 'legacy.json');
    const legacyExit = runCli(
      ['--dir', tmp, '--require-audit-wasm', '--audit-wasm-mode', 'legacy-two-wasm', '--json', legacyJson],
      { stdout: sink, stderr: sink },
    );
    assert.equal(legacyExit, 1);
    const legacyParsed = JSON.parse(fs.readFileSync(legacyJson, 'utf8'));
    assert.equal(legacyParsed.pass, false);
    assert.equal(legacyParsed.auditWasmPlacement.mode, 'legacy-two-wasm');
    assert.equal(legacyParsed.cli.auditWasmMode, 'legacy-two-wasm');

    // Tamper: replace core with an all-zero module of the same size -> fail closed.
    fs.writeFileSync(path.join(tmp, CORE_PATH), Buffer.alloc(core.length, 0));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.name === 'core' && f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
