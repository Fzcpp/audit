// M1460/M1491/M196/M223: pure package-gate unit tests for audit wasm placement +
// FontAsset subpackage-only placement. No Chrome / WeChat CLI involved.
// Phase E canonical layout: audit wasm lives in the dedicated `audit-wasm`
// subpackage (never in main); the main package stays tiny. M223 final form:
// the single unified core audit-wasm/audit_core.wasm(+.wasm.br) is the only
// audit wasm; the retired standalone layout/font shaper wasm fails closed
// anywhere in a package.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_WASM_BR_PACKAGE_PATHS,
  AUDIT_CORE_WASM_PACKAGE_PATHS,
  AUDIT_WASM_MIN_BYTES,
  AUDIT_WASM_PLACEMENT_MODE,
  AUDIT_WASM_SUBPACKAGE_ROOT,
  CANONICAL_AUDIT_WASM_PACKAGE_PATHS,
  PackageGateError,
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  isCanonicalAuditWasmPackagePath,
  isFontAssetPackagePath,
  isNonCanonicalWasmPath,
  isWasmArtifactPath,
  resolveAuditWasmMinBytes,
  shouldCheckAuditWasmPlacement,
} from '../../tools/wx-package-gate/package-gate.mjs';
import * as gateModule from '../../tools/wx-package-gate/package-gate.mjs';
import { parseCheckWxPackageArgs } from '../../tools/wx-package-gate/check-wx-package.mjs';
import {
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
} from '../../src/platform/wx/wx-entry.mjs';

const MiB = 1024 * 1024;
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

function gateFor(files, options = {}, manifest = MANIFEST) {
  return evaluateWxPackageSizes(inspectWxPackageFiles(files, { manifest }), options);
}

function goodFiles() {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: 60000 },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
    { path: 'games/audit-smoke/ui.faf1', bytes: 4096 },
  ];
}

test('M1491/M223/M325 helpers: canonical wasm rule helpers, classifiers and placement collector', () => {
  assert.equal(isFontAssetPackagePath('games/x/ui.faf1'), true);
  assert.equal(isFontAssetPackagePath('games/x/ui.fontasset'), true);
  assert.equal(isFontAssetPackagePath('games/x/ui.ttf'), false);
  // M325 canonical wasm rule: only audit-wasm/audit_core.wasm[.br] allowed.
  assert.deepEqual([...CANONICAL_AUDIT_WASM_PACKAGE_PATHS], [CORE_PATH, CORE_BR_PATH]);
  assert.equal(AUDIT_WASM_PLACEMENT_MODE, 'core');
  assert.equal(isWasmArtifactPath(CORE_PATH), true);
  assert.equal(isWasmArtifactPath(CORE_BR_PATH), true);
  assert.equal(isWasmArtifactPath('games/x/audit_font_shaper.wasm'), true);
  assert.equal(isWasmArtifactPath('game.js'), false);
  assert.equal(isWasmArtifactPath('fonts/ui.ttf'), false);
  assert.equal(isCanonicalAuditWasmPackagePath(CORE_PATH), true);
  assert.equal(isCanonicalAuditWasmPackagePath(CORE_BR_PATH), true);
  assert.equal(isCanonicalAuditWasmPackagePath('/audit-wasm/audit_core.wasm'), true);
  assert.equal(isCanonicalAuditWasmPackagePath('audit-wasm/audit_layout_kernel.wasm'), false);
  assert.equal(isCanonicalAuditWasmPackagePath('audit_core.wasm'), false);
  assert.equal(isCanonicalAuditWasmPackagePath('Audit-Wasm/audit_core.wasm'), false, 'canonical paths are exact-case');
  assert.equal(isCanonicalAuditWasmPackagePath('games/x/audit_core.wasm'), false);
  // Every non-canonical wasm (former legacy typora/standalone names, arbitrary
  // probe names, misplaced audit core twins) is rejected by the one rule.
  for (const rel of [
    'layout_kernel.wasm',
    'nested/layout_kernel.wasm',
    'layout_kernel.wasm.br',
    'audit_layout_kernel.wasm',
    'audit-wasm/audit_layout_kernel.wasm',
    'audit_font_shaper.wasm',
    'games/x/audit_font_shaper.wasm.br',
    'audit-wasm/audit_layout_kernel.wasm.br',
    'audit_core.wasm',
    'audit_core.wasm.br',
    'games/x/audit_core.wasm.br',
    'kernel.wasm.br',
    'custom/probe.wasm',
    'custom.WASM',
    'x.wasm.BR',
  ]) {
    assert.equal(isNonCanonicalWasmPath(rel), true, `${rel} must be classified non-canonical wasm`);
  }
  for (const rel of [CORE_PATH, CORE_BR_PATH, 'game.js', 'audit-wasm/game.js', 'fonts/ui.ttf', 'games/x/rules.apr1']) {
    assert.equal(isNonCanonicalWasmPath(rel), false, `${rel} must not be classified non-canonical wasm`);
  }
  // The retired per-legacy-name rejection surfaces and mode switch are gone.
  for (const name of [
    'STANDALONE_KERNEL_WASM_BASENAMES',
    'LEGACY_TYPORA_WASM_BASENAME',
    'isStandaloneKernelWasmPath',
    'isLegacyTyporaWasmPath',
    'isStrayAuditWasmBrPath',
    'AUDIT_WASM_MODES',
    'resolveAuditWasmMode',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(gateModule, name), false, `${name} must be removed (M325 canonical rule)`);
  }
  assert.equal(AUDIT_WASM_SUBPACKAGE_ROOT, 'audit-wasm');
  assert.equal(AUDIT_WASM_SUBPACKAGE_ROOT, WX_ENTRY_AUDIT_WASM_SUBPACKAGE);
  assert.deepEqual({ ...AUDIT_CORE_WASM_PACKAGE_PATHS }, { core: 'audit-wasm/audit_core.wasm' });
  assert.deepEqual({ ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS }, { 'core-br': 'audit-wasm/audit_core.wasm.br' });
  assert.deepEqual({ ...AUDIT_CORE_WASM_PACKAGE_PATHS }, { core: WX_ENTRY_AUDIT_CORE_WASM_PATHS.core });
  assert.deepEqual({ ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS }, { 'core-br': WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr });
  assert.equal(AUDIT_WASM_MIN_BYTES, 50000);

  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: false }), false);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: true }), true);
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditWasm: true }] }),
    true,
  );
  // Bare entries without the audit flag keep sizing-only verdicts.
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1 }] }),
    false,
  );
  // Retired legacy path entries never enable the core placement check.
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1, legacyTwoWasm: true }] }),
    false,
  );
  const attributed = inspectWxPackageFiles(goodFiles(), { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.auditFiles.length, 1);
  assert.equal(placement.auditFiles[0].logicalName, 'core');
  for (const file of placement.auditFiles) {
    assert.equal(file.ownerType, 'subpackage');
    assert.equal(file.subpackageRoot, 'audit-wasm');
  }
  assert.equal(placement.nonCanonicalWasmFiles.length, 0);
  assert.equal(placement.fontAssetsInMain.length, 0);
});

test('M1460/M223 min-bytes override only tightens the unified core floor (relaxation forbidden)', () => {
  assert.deepEqual(resolveAuditWasmMinBytes(undefined), { core: 50000 });
  assert.deepEqual(resolveAuditWasmMinBytes({ core: 60000 }), { core: 60000 });
  assert.throws(() => resolveAuditWasmMinBytes({ core: 49999 }), /放宽|RELAXATION/);
  assert.throws(() => resolveAuditWasmMinBytes({ layout: 60000 }), /未知|仅允许 core/);
  assert.throws(() => resolveAuditWasmMinBytes({ font: 60000 }), /未知|仅允许 core/);
  assert.throws(() => resolveAuditWasmMinBytes({ bogus: 1 }), /未知|仅允许 core/);
});

test('M325 retired auditWasmMode option: any value throws INVALID_ARGUMENTS eagerly (no mode switch)', () => {
  const inspection = inspectWxPackageFiles([{ path: 'game.js', bytes: 10 }]);
  for (const bad of ['core', 'legacy-two-wasm', 'legacy', 'bogus', '', 42]) {
    assert.throws(
      () => evaluateWxPackageSizes(inspection, { auditWasmMode: bad }),
      (e) => e instanceof PackageGateError && e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
      `auditWasmMode ${JSON.stringify(bad)} must throw fail-closed`,
    );
  }
  assert.doesNotThrow(() => evaluateWxPackageSizes(inspection, { auditWasmMode: undefined }));
  assert.doesNotThrow(() => evaluateWxPackageSizes(inspection, { auditWasmMode: null }));
});

test('M1491/M223 audit-wasm subpackage unified core passes with manifest sizes while main stays tiny', () => {
  const gate = gateFor(goodFiles(), {
    requireAuditWasm: true,
    wasmManifestEntries: [
      { logicalName: 'core', packagePath: CORE_PATH, bytes: 60000 },
    ],
  });
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.exitCode, 0);
  assert.equal(gate.auditWasmPlacement.enabled, true);
  assert.equal(gate.auditWasmPlacement.mode, 'core');
  const checks = gate.auditWasmPlacement.checks.filter((c) => c.logicalName === 'core');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].pass, true);
  assert.equal(checks[0].ownerType, 'subpackage');
  assert.equal(checks[0].packagePath, CORE_PATH);
  const wasmSub = gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm');
  assert.ok(wasmSub && wasmSub.bytes >= 60000 + 133);
  assert.ok(gate.actual.mainBytes < 1000, `main package must stay tiny: ${gate.actual.mainBytes}`);
});

test('M1460 manifest-driven enablement: declared audit core sizes are verified', () => {
  const files = goodFiles().map((f) => (
    f.path === CORE_PATH ? { ...f, bytes: 60001 } : f
  ));
  const gate = gateFor(files, {
    wasmManifestEntries: [
      { packagePath: CORE_PATH, bytes: 60000, auditWasm: true },
    ],
  });
  assert.equal(gate.auditWasmPlacement.enabled, true, 'manifest listing audit wasm must enable the check');
  assert.equal(gate.auditWasmPlacement.mode, 'core');
  assert.equal(gate.pass, false);
  assert.ok(gate.failures.some((f) => f.code === 'AUDIT_WASM_SIZE_MISMATCH'));
});

test('M1491/M223 missing / tiny-stub / wrong-package unified core fails closed when required', () => {
  const missing = gateFor(goodFiles().filter((f) => f.path !== CORE_PATH), { requireAuditWasm: true });
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));

  const tiny = gateFor(
    goodFiles().map((f) => (f.path === CORE_PATH ? { ...f, bytes: 1024 } : f)),
    { requireAuditWasm: true },
  );
  assert.equal(tiny.pass, false);
  assert.ok(tiny.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'core'));

  const raisedFloor = gateFor(goodFiles(), {
    requireAuditWasm: true,
    auditWasmMinBytes: { core: 65000 },
  });
  assert.equal(raisedFloor.pass, false);
  assert.ok(raisedFloor.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'core'));

  // A package that does not declare the audit-wasm subpackage attributes the
  // core file to main -> AUDIT_WASM_WRONG_PACKAGE (never silently accepted).
  const wrongManifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
  const wrongPackage = gateFor(goodFiles(), { requireAuditWasm: true }, wrongManifest);
  assert.equal(wrongPackage.pass, false);
  assert.ok(wrongPackage.failures.some((f) => f.code === 'AUDIT_WASM_WRONG_PACKAGE' && f.name === 'core'));
});

test('M325 canonical wasm rule: any wasm anywhere except audit-wasm/audit_core.wasm[.br] fails closed unconditionally', () => {
  // Unconditional: no requireAuditWasm, no manifest declaration needed, and
  // no basename allowlist — every non-canonical .wasm / .wasm.br is rejected.
  for (const rel of [
    LAYOUT_PATH,
    FONT_PATH,
    'audit_layout_kernel.wasm',
    'audit_font_shaper.wasm',
    'games/audit-smoke/audit_layout_kernel.wasm',
    'games/audit-smoke/audit_font_shaper.wasm.br',
    'audit-wasm/audit_layout_kernel.wasm.br',
    'layout_kernel.wasm',
    'nested/layout_kernel.wasm',
    'audit-wasm/layout_kernel.wasm',
    'audit-wasm/layout_kernel.wasm.br',
    'audit_core.wasm',
    'audit_core.wasm.br',
    'games/audit-smoke/audit_core.wasm.br',
    'kernel.wasm.br',
    'games/audit-smoke/probe.wasm',
    'Audit-Wasm/audit_core.wasm',
  ]) {
    for (const options of [{}, { requireAuditWasm: true }]) {
      const gate = gateFor([
        { path: 'game.js', bytes: 100 },
        { path: 'game.json', bytes: 50 },
        { path: 'games/audit-smoke/package.bin', bytes: 200 },
        { path: rel, bytes: 60000 },
      ], options);
      assert.equal(gate.pass, false, `${rel} (${JSON.stringify(options)}) must fail closed`);
      assert.ok(
        gate.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === rel),
        `${rel} must report NON_CANONICAL_WASM_PRESENT: ${JSON.stringify(gate.failures)}`,
      );
      assert.ok(gate.auditWasmPlacement.nonCanonicalWasmFiles.some((f) => f.path === rel));
      assert.deepEqual([...gate.auditWasmPlacement.canonicalWasmPaths], [CORE_PATH, CORE_BR_PATH]);
    }
  }

  // A main-root package carrying the retired pair fails with both the
  // canonical-rule rejection and the missing unified core.
  const mainRoot = gateFor([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: 'audit_layout_kernel.wasm', bytes: 548377 },
    { path: 'audit_font_shaper.wasm', bytes: 176642 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { requireAuditWasm: true });
  assert.equal(mainRoot.pass, false);
  assert.ok(mainRoot.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'audit_layout_kernel.wasm'));
  assert.ok(mainRoot.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'audit_font_shaper.wasm'));
  assert.ok(mainRoot.failures.some((f) => f.code === 'AUDIT_WASM_MISSING'));

  // The canonical path itself stays legal even when the check is disabled
  // (sizing-only verdict, no placement failure from the canonical rule).
  const canonicalOnly = gateFor([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: 60000 },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ]);
  assert.equal(canonicalOnly.auditWasmPlacement.nonCanonicalWasmFiles.length, 0);
  assert.equal(canonicalOnly.pass, true, JSON.stringify(canonicalOnly.failures));
});

test('M1460 FontAsset in main fails; in subpackage passes; disabled keeps legacy verdict', () => {
  const inMain = gateFor([...goodFiles(), { path: 'rogue.faf1', bytes: 999 }], { requireAuditWasm: true });
  assert.equal(inMain.pass, false);
  assert.ok(inMain.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));

  const inMainFontasset = gateFor([...goodFiles(), { path: 'fonts/rogue.fontasset', bytes: 999 }], { requireAuditWasm: true });
  assert.equal(inMainFontasset.pass, false);
  assert.ok(inMainFontasset.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));

  // Backward compat: without audit wasm declared/required, a plain package
  // (even carrying a stray .faf1 in main) keeps the historical verdict.
  const legacy = gateFor([
    { path: 'game.js', bytes: 100 },
    { path: 'rogue.faf1', bytes: 999 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ]);
  assert.equal(legacy.auditWasmPlacement.enabled, false);
  assert.equal(legacy.pass, true, JSON.stringify(legacy.failures));
});

test('official size budgets still bind when audit wasm present (main 4 MiB + total 30 MiB + main warn line; normal sub uncapped)', () => {
  const over = gateFor([...goodFiles(), { path: 'pad.bin', bytes: 4 * MiB }], { requireAuditWasm: true });
  assert.equal(over.pass, false);
  assert.ok(over.failures.some((f) => f.code === 'MAIN_PACKAGE_OVER_LIMIT'));

  // Normal subpackages are officially uncapped (ADR-029): a 4 MiB+ normal
  // subpackage passes while the total stays under 30 MiB.
  const bigNormal = gateFor(
    [...goodFiles(), { path: 'games/audit-smoke/pad.bin', bytes: 4 * MiB }],
    { requireAuditWasm: true },
  );
  assert.equal(bigNormal.pass, true, JSON.stringify(bigNormal.failures));
  const bigSub = bigNormal.actual.allSubpackages.find((s) => s.root === 'games/audit-smoke');
  assert.equal(bigSub.limitBytes, null);
  assert.equal(bigSub.pass, true);

  // Total >30 MiB still fails via the official total cap.
  const overTotal = gateFor(
    [...goodFiles(), { path: 'games/audit-smoke/pad.bin', bytes: 30 * MiB }],
    { requireAuditWasm: true },
  );
  assert.equal(overTotal.pass, false);
  assert.ok(overTotal.failures.some((f) => f.code === 'TOTAL_PACKAGE_OVER_LIMIT'));

  // Pad so the MAIN total sits just above the 3.8 MiB warn line but below 4 MiB.
  const mainBase = 100 + 50;
  const warnPad = Math.floor(3.85 * MiB) - mainBase;
  const warnOnly = gateFor(
    [...goodFiles(), { path: 'pad.bin', bytes: warnPad }],
    { requireAuditWasm: true },
  );
  assert.equal(warnOnly.pass, true, JSON.stringify(warnOnly.failures));
  assert.ok(warnOnly.warnings.some((w) => w.code === 'MAIN_PACKAGE_HEADROOM_WARNING'));
});

test('M1460 CLI args: --require-audit-wasm boolean flag parsing', () => {
  const on = parseCheckWxPackageArgs(['--dir', 'pkg', '--require-audit-wasm']);
  assert.equal(on.requireAuditWasm, true);
  const off = parseCheckWxPackageArgs(['--dir', 'pkg']);
  assert.equal(off.requireAuditWasm, false);
  assert.throws(() => parseCheckWxPackageArgs(['--dir', 'pkg', '--require-audit-wasm', '--require-audit-wasm']), /重复/);
  assert.throws(() => parseCheckWxPackageArgs(['--dir', 'pkg', '--require-audit-wasm=true']), /不接受取值/);
  assert.throws(() => parseCheckWxPackageArgs(['--dir', 'pkg', '--bogus-flag']), /未知/);
});

test('M325 CLI args: --audit-wasm-mode was removed and is rejected as an unknown argument', () => {
  assert.equal('auditWasmMode' in parseCheckWxPackageArgs(['--dir', 'pkg']), false);
  for (const argv of [
    ['--dir', 'pkg', '--audit-wasm-mode', 'core'],
    ['--dir', 'pkg', '--audit-wasm-mode', 'legacy-two-wasm'],
    ['--dir', 'pkg', '--audit-wasm-mode', 'legacy'],
    ['--dir', 'pkg', '--audit-wasm-mode', 'bogus'],
    ['--dir', 'pkg', '--audit-wasm-mode=core'],
  ]) {
    assert.throws(() => parseCheckWxPackageArgs(argv), /未知或不支持/, `argv ${JSON.stringify(argv)} must be rejected`);
  }
});

test('M1491/M223 dir-level end-to-end via evaluate on a temp package dir (unified core pair in audit-wasm subpackage)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1460-gate-dir-'));
  try {
    const auditRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const coreBytes = fs.readFileSync(path.join(auditRoot, 'crates/audit-core/dist-v3/audit_core.wasm'));
    const coreBrBytes = fs.readFileSync(path.join(auditRoot, 'crates/audit-core/dist-v3/audit_core.wasm.br'));
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'game.js'), Buffer.alloc(133, 0x62));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm'), coreBytes);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_core.wasm.br'), coreBrBytes);
    fs.writeFileSync(path.join(tmp, 'games', 'audit-smoke', 'ui.faf1'), Buffer.alloc(1234, 0x63));
    const ok = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(ok.pass, true, JSON.stringify(ok.failures));
    assert.equal(ok.auditWasmPlacement.enabled, true);
    assert.equal(ok.auditWasmPlacement.mode, 'core');
    assert.ok(ok.actual.mainBytes < 5000, `main must stay tiny: ${ok.actual.mainBytes}`);
    assert.equal(ok.actual.allSubpackages.find((s) => s.root === 'audit-wasm').bytes, 133 + coreBytes.length + coreBrBytes.length);
    for (const name of ['core', 'core-br']) {
      const check = ok.auditWasmPlacement.checks.find((c) => c.logicalName === name);
      assert.ok(check, `check for ${name} present`);
      assert.equal(check.pass, true, JSON.stringify(check));
      assert.equal(check.finalForm.performed, true, `${name} final-form must be performed for dir input`);
      assert.equal(check.finalForm.importCount, 0);
    }

    // Dropping in any non-canonical wasm (e.g. a retired standalone shaper)
    // flips the verdict closed under the canonical wasm rule.
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_font_shaper.wasm'), coreBytes);
    const withKernel = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(withKernel.pass, false);
    assert.ok(withKernel.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT'));
    fs.rmSync(path.join(tmp, 'audit-wasm', 'audit_font_shaper.wasm'));

    fs.writeFileSync(path.join(tmp, 'rogue.faf1'), Buffer.alloc(10, 0x64));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
