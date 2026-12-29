// M1460/M1491/M196: pure package-gate unit tests for audit wasm placement +
// FontAsset subpackage-only placement. No Chrome / WeChat CLI involved.
// Phase E canonical layout: audit wasm lives in the dedicated `audit-wasm`
// subpackage (never in main); the main package stays tiny. Since M186/M196 the
// default final form is the single unified core; this file exercises the
// explicit `legacy-two-wasm` mode that keeps validating the legacy
// layout/font pair at its canonical paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_WASM_MIN_BYTES,
  AUDIT_WASM_MODES,
  AUDIT_WASM_PACKAGE_PATHS,
  AUDIT_WASM_SUBPACKAGE_ROOT,
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  isFontAssetPackagePath,
  isLegacyTyporaWasmPath,
  resolveAuditWasmMinBytes,
  shouldCheckAuditWasmPlacement,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { parseCheckWxPackageArgs } from '../../tools/wx-package-gate/check-wx-package.mjs';
import {
  WX_ENTRY_AUDIT_WASM_PATHS,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
} from '../../src/platform/wx/wx-entry.mjs';

const MiB = 1024 * 1024;
const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};
const LAYOUT_PATH = 'audit-wasm/audit_layout_kernel.wasm';
const FONT_PATH = 'audit-wasm/audit_font_shaper.wasm';
const LEGACY = Object.freeze({ auditWasmMode: AUDIT_WASM_MODES.legacyTwoWasm });

function gateFor(files, options = {}, manifest = MANIFEST) {
  return evaluateWxPackageSizes(inspectWxPackageFiles(files, { manifest }), options);
}

function goodFiles() {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: LAYOUT_PATH, bytes: 548377 },
    { path: FONT_PATH, bytes: 176642 },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
    { path: 'games/audit-smoke/ui.faf1', bytes: 4096 },
  ];
}

test('M1491 helpers: subpackage wasm canonical paths, classifiers and placement collector', () => {
  assert.equal(isFontAssetPackagePath('games/x/ui.faf1'), true);
  assert.equal(isFontAssetPackagePath('games/x/ui.fontasset'), true);
  assert.equal(isFontAssetPackagePath('games/x/ui.ttf'), false);
  assert.equal(isLegacyTyporaWasmPath('layout_kernel.wasm'), true);
  assert.equal(isLegacyTyporaWasmPath('nested/layout_kernel.wasm'), true);
  assert.equal(isLegacyTyporaWasmPath('audit_layout_kernel.wasm'), false);
  assert.equal(isLegacyTyporaWasmPath('audit-wasm/audit_layout_kernel.wasm'), false);
  assert.equal(AUDIT_WASM_SUBPACKAGE_ROOT, 'audit-wasm');
  assert.equal(AUDIT_WASM_SUBPACKAGE_ROOT, WX_ENTRY_AUDIT_WASM_SUBPACKAGE);
  assert.equal(AUDIT_WASM_PACKAGE_PATHS.layout, 'audit-wasm/audit_layout_kernel.wasm');
  assert.equal(AUDIT_WASM_PACKAGE_PATHS.font, 'audit-wasm/audit_font_shaper.wasm');
  assert.deepEqual({ ...AUDIT_WASM_PACKAGE_PATHS }, { ...WX_ENTRY_AUDIT_WASM_PATHS });
  assert.equal(AUDIT_WASM_MIN_BYTES, 50000);

  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: false }), false);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: true }), true);
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1, auditWasm: true }] }),
    true,
  );
  // Bare legacy entries without the audit flag keep sizing-only verdicts.
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1 }] }),
    false,
  );
  const attributed = inspectWxPackageFiles(goodFiles(), { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.auditFiles.length, 2);
  for (const file of placement.auditFiles) {
    assert.equal(file.ownerType, 'subpackage');
    assert.equal(file.subpackageRoot, 'audit-wasm');
  }
  assert.equal(placement.fontAssetsInMain.length, 0);
});

test('M1460 min-bytes override only tightens (relaxation forbidden)', () => {
  assert.deepEqual(resolveAuditWasmMinBytes(undefined), { core: 50000, layout: 50000, font: 50000 });
  assert.deepEqual(resolveAuditWasmMinBytes({ core: 60000 }), { core: 60000, layout: 50000, font: 50000 });
  assert.deepEqual(resolveAuditWasmMinBytes({ layout: 60000 }), { core: 50000, layout: 60000, font: 50000 });
  assert.throws(() => resolveAuditWasmMinBytes({ layout: 49999 }), /放宽|RELAXATION/);
  assert.throws(() => resolveAuditWasmMinBytes({ core: 49999 }), /放宽|RELAXATION/);
  assert.throws(() => resolveAuditWasmMinBytes({ bogus: 1 }), /未知/);
});

test('M1491 audit-wasm subpackage wasm passes with manifest sizes while main stays tiny', () => {
  const gate = gateFor(goodFiles(), {
    ...LEGACY,
    requireAuditWasm: true,
    wasmManifestEntries: [
      { logicalName: 'layout', packagePath: LAYOUT_PATH, bytes: 548377 },
      { logicalName: 'font', packagePath: FONT_PATH, bytes: 176642 },
    ],
  });
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.exitCode, 0);
  assert.equal(gate.auditWasmPlacement.enabled, true);
  assert.equal(gate.auditWasmPlacement.mode, 'legacy-two-wasm');
  assert.equal(gate.auditWasmPlacement.modeSource, 'option');
  const checks = gate.auditWasmPlacement.checks.filter((c) => c.logicalName === 'layout' || c.logicalName === 'font');
  assert.equal(checks.length, 2);
  for (const check of checks) {
    assert.equal(check.pass, true);
    assert.equal(check.ownerType, 'subpackage');
    assert.equal(check.packagePath.startsWith('audit-wasm/'), true);
  }
  const wasmSub = gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm');
  assert.ok(wasmSub && wasmSub.bytes >= 548377 + 176642 + 133);
  assert.ok(gate.actual.mainBytes < 1000, `main package must stay tiny: ${gate.actual.mainBytes}`);
});

test('M1460 manifest-driven enablement: declared audit wasm sizes are verified', () => {
  const files = goodFiles().map((f) => (
    f.path === FONT_PATH ? { ...f, bytes: 176643 } : f
  ));
  const gate = gateFor(files, {
    wasmManifestEntries: [
      { packagePath: LAYOUT_PATH, bytes: 548377, auditWasm: true },
      { packagePath: FONT_PATH, bytes: 176642, auditWasm: true },
    ],
  });
  assert.equal(gate.auditWasmPlacement.enabled, true, 'manifest listing audit wasm must enable the check');
  assert.equal(gate.auditWasmPlacement.mode, 'legacy-two-wasm', 'legacy canonical manifest entries select explicit legacy mode');
  assert.equal(gate.auditWasmPlacement.modeSource, 'manifest');
  assert.equal(gate.pass, false);
  assert.ok(gate.failures.some((f) => f.code === 'AUDIT_WASM_SIZE_MISMATCH'));
});

test('M1491 missing / tiny-stub / main-root placed audit wasm fail closed when required', () => {
  const missing = gateFor(goodFiles().filter((f) => f.path !== FONT_PATH), { ...LEGACY, requireAuditWasm: true });
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.some((f) => f.code === 'AUDIT_WASM_MISSING'));

  const tiny = gateFor(
    goodFiles().map((f) => (f.path === LAYOUT_PATH ? { ...f, bytes: 1024 } : f)),
    { ...LEGACY, requireAuditWasm: true },
  );
  assert.equal(tiny.pass, false);
  assert.ok(tiny.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL'));

  const raisedFloor = gateFor(goodFiles(), {
    ...LEGACY,
    requireAuditWasm: true,
    auditWasmMinBytes: { font: 200000 },
  });
  assert.equal(raisedFloor.pass, false);
  assert.ok(raisedFloor.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'font'));

  // Main-root wasm (legacy M1460 placement) no longer satisfies the canonical
  // subpackage paths: canonical audit-wasm entries are missing + wrong package.
  const mainRoot = gateFor([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: 'audit_layout_kernel.wasm', bytes: 548377 },
    { path: 'audit_font_shaper.wasm', bytes: 176642 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { ...LEGACY, requireAuditWasm: true });
  assert.equal(mainRoot.pass, false);
  assert.ok(mainRoot.failures.some((f) => f.code === 'AUDIT_WASM_MISSING'));

  // A package that does not declare the audit-wasm subpackage attributes those
  // files to main -> AUDIT_WASM_WRONG_PACKAGE (never silently accepted).
  const wrongManifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
  const wrongPackage = gateFor(goodFiles(), { ...LEGACY, requireAuditWasm: true }, wrongManifest);
  assert.equal(wrongPackage.pass, false);
  assert.ok(wrongPackage.failures.some((f) => f.code === 'AUDIT_WASM_WRONG_PACKAGE'));
});

test('M1460 legacy typora wasm anywhere in the package fails when enabled', () => {
  const gate = gateFor([...goodFiles(), { path: 'layout_kernel.wasm', bytes: 733959 }], { ...LEGACY, requireAuditWasm: true });
  assert.equal(gate.pass, false);
  assert.ok(gate.failures.some((f) => f.code === 'LEGACY_WASM_PRESENT'));
  assert.equal(gate.auditWasmPlacement.legacyWasmFiles.length, 1);

  const nestedLegacy = gateFor([...goodFiles(), { path: 'audit-wasm/layout_kernel.wasm', bytes: 733959 }], { ...LEGACY, requireAuditWasm: true });
  assert.equal(nestedLegacy.pass, false);
  assert.ok(nestedLegacy.failures.some((f) => f.code === 'LEGACY_WASM_PRESENT'));

  // M92: the brotli twin of the legacy artifact is equally forbidden.
  const legacyBr = gateFor([...goodFiles(), { path: 'audit-wasm/layout_kernel.wasm.br', bytes: 733959 }], { ...LEGACY, requireAuditWasm: true });
  assert.equal(legacyBr.pass, false);
  assert.ok(legacyBr.failures.some((f) => f.code === 'LEGACY_WASM_PRESENT'));
  assert.equal(isLegacyTyporaWasmPath('audit-wasm/layout_kernel.wasm.br'), true);
});

test('M1460 FontAsset in main fails; in subpackage passes; disabled keeps legacy verdict', () => {
  const inMain = gateFor([...goodFiles(), { path: 'rogue.faf1', bytes: 999 }], { ...LEGACY, requireAuditWasm: true });
  assert.equal(inMain.pass, false);
  assert.ok(inMain.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));

  const inMainFontasset = gateFor([...goodFiles(), { path: 'fonts/rogue.fontasset', bytes: 999 }], { ...LEGACY, requireAuditWasm: true });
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
  const over = gateFor([...goodFiles(), { path: 'pad.bin', bytes: 4 * MiB }], { ...LEGACY, requireAuditWasm: true });
  assert.equal(over.pass, false);
  assert.ok(over.failures.some((f) => f.code === 'MAIN_PACKAGE_OVER_LIMIT'));

  // Normal subpackages are officially uncapped (ADR-029): a 4 MiB+ normal
  // subpackage passes while the total stays under 30 MiB.
  const bigNormal = gateFor(
    [...goodFiles(), { path: 'games/audit-smoke/pad.bin', bytes: 4 * MiB }],
    { ...LEGACY, requireAuditWasm: true },
  );
  assert.equal(bigNormal.pass, true, JSON.stringify(bigNormal.failures));
  const bigSub = bigNormal.actual.allSubpackages.find((s) => s.root === 'games/audit-smoke');
  assert.equal(bigSub.limitBytes, null);
  assert.equal(bigSub.pass, true);

  // Total >30 MiB still fails via the official total cap.
  const overTotal = gateFor(
    [...goodFiles(), { path: 'games/audit-smoke/pad.bin', bytes: 30 * MiB }],
    { ...LEGACY, requireAuditWasm: true },
  );
  assert.equal(overTotal.pass, false);
  assert.ok(overTotal.failures.some((f) => f.code === 'TOTAL_PACKAGE_OVER_LIMIT'));

  // Pad so the MAIN total sits just above the 3.8 MiB warn line but below 4 MiB.
  const mainBase = 100 + 50;
  const warnPad = Math.floor(3.85 * MiB) - mainBase;
  const warnOnly = gateFor(
    [...goodFiles(), { path: 'pad.bin', bytes: warnPad }],
    { ...LEGACY, requireAuditWasm: true },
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

test('M196 CLI args: --audit-wasm-mode selects explicit core/legacy mode fail-closed', () => {
  assert.equal(parseCheckWxPackageArgs(['--dir', 'pkg']).auditWasmMode, null);
  assert.equal(parseCheckWxPackageArgs(['--dir', 'pkg', '--audit-wasm-mode', 'legacy-two-wasm']).auditWasmMode, 'legacy-two-wasm');
  assert.equal(parseCheckWxPackageArgs(['--dir', 'pkg', '--audit-wasm-mode=core']).auditWasmMode, 'core');
  assert.throws(() => parseCheckWxPackageArgs(['--dir', 'pkg', '--audit-wasm-mode', 'bogus']), /取值非法|仅支持/);
  assert.throws(
    () => parseCheckWxPackageArgs(['--dir', 'pkg', '--audit-wasm-mode', 'core', '--audit-wasm-mode', 'core']),
    /重复/,
  );
});

test('M1491 dir-level end-to-end via evaluate on a temp package dir (audit-wasm subpackage)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1460-gate-dir-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'game.js'), Buffer.alloc(133, 0x62));
    // M92: dir inspections carry readable bytes, so the final-form content
    // check now runs here. Stage the real dist wasm (60,000 B zero stubs no
    // longer satisfy final-form content) and assert the placement verdict
    // plus the performed final-form checks.
    const layoutBytes = fs.readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm'));
    const fontBytes = fs.readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'crates/audit-font-shaper/dist/audit_font_shaper.wasm'));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_layout_kernel.wasm'), layoutBytes);
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'audit_font_shaper.wasm'), fontBytes);
    fs.writeFileSync(path.join(tmp, 'games', 'audit-smoke', 'ui.faf1'), Buffer.alloc(1234, 0x63));
    const ok = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { ...LEGACY, requireAuditWasm: true });
    assert.equal(ok.pass, true, JSON.stringify(ok.failures));
    assert.equal(ok.auditWasmPlacement.enabled, true);
    assert.equal(ok.auditWasmPlacement.mode, 'legacy-two-wasm');
    assert.ok(ok.actual.mainBytes < 5000, `main must stay tiny: ${ok.actual.mainBytes}`);
    assert.equal(ok.actual.allSubpackages.find((s) => s.root === 'audit-wasm').bytes, 133 + layoutBytes.length + fontBytes.length);
    for (const name of ['layout', 'font']) {
      const check = ok.auditWasmPlacement.checks.find((c) => c.logicalName === name);
      assert.equal(check.finalForm.performed, true, `${name} final-form must be performed for dir input`);
      assert.equal(check.finalForm.importCount, 0);
    }

    fs.writeFileSync(path.join(tmp, 'rogue.faf1'), Buffer.alloc(10, 0x64));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { ...LEGACY, requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
