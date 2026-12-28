// M1460: pure package-gate unit tests for audit wasm placement +
// FontAsset subpackage-only placement. No Chrome / WeChat CLI involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AUDIT_WASM_MIN_BYTES,
  AUDIT_WASM_PACKAGE_PATHS,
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

const MiB = 1024 * 1024;
const MANIFEST = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };

function gateFor(files, options = {}) {
  return evaluateWxPackageSizes(inspectWxPackageFiles(files, { manifest: MANIFEST }), options);
}

function goodFiles() {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: 'audit_layout_kernel.wasm', bytes: 548377 },
    { path: 'audit_font_shaper.wasm', bytes: 176642 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
    { path: 'games/audit-smoke/ui.faf1', bytes: 4096 },
  ];
}

test('M1460 helpers: path classifiers and placement collector', () => {
  assert.equal(isFontAssetPackagePath('games/x/ui.faf1'), true);
  assert.equal(isFontAssetPackagePath('games/x/ui.fontasset'), true);
  assert.equal(isFontAssetPackagePath('games/x/ui.ttf'), false);
  assert.equal(isLegacyTyporaWasmPath('layout_kernel.wasm'), true);
  assert.equal(isLegacyTyporaWasmPath('nested/layout_kernel.wasm'), true);
  assert.equal(isLegacyTyporaWasmPath('audit_layout_kernel.wasm'), false);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: false }), false);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: true }), true);
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: 'audit_layout_kernel.wasm', bytes: 1, auditWasm: true }] }),
    true,
  );
  // Bare legacy entries without the audit flag keep sizing-only verdicts.
  assert.equal(
    shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: 'audit_layout_kernel.wasm', bytes: 1 }] }),
    false,
  );
  const attributed = goodFiles().map((f) => (f.path.startsWith('games/audit-smoke/')
    ? { ...f, ownerType: 'subpackage', subpackageRoot: 'games/audit-smoke' }
    : f));
  const placement = collectAuditWasmPlacement(attributed, [{ root: 'games/audit-smoke', rootPrefix: 'games/audit-smoke/' }]);
  assert.equal(placement.auditFiles.length, 2);
  assert.equal(placement.fontAssetsInMain.length, 0);
  assert.equal(AUDIT_WASM_PACKAGE_PATHS.layout, 'audit_layout_kernel.wasm');
  assert.equal(AUDIT_WASM_PACKAGE_PATHS.font, 'audit_font_shaper.wasm');
  assert.equal(AUDIT_WASM_MIN_BYTES, 50000);
});

test('M1460 min-bytes override only tightens (relaxation forbidden)', () => {
  assert.deepEqual(resolveAuditWasmMinBytes(undefined), { layout: 50000, font: 50000 });
  assert.deepEqual(resolveAuditWasmMinBytes({ layout: 60000 }), { layout: 60000, font: 50000 });
  assert.throws(() => resolveAuditWasmMinBytes({ layout: 49999 }), /放宽|RELAXATION/);
  assert.throws(() => resolveAuditWasmMinBytes({ bogus: 1 }), /未知/);
});

test('M1460 well-placed audit wasm + subpackage FontAsset passes with manifest sizes', () => {
  const gate = gateFor(goodFiles(), {
    requireAuditWasm: true,
    wasmManifestEntries: [
      { logicalName: 'layout', packagePath: 'audit_layout_kernel.wasm', bytes: 548377 },
      { logicalName: 'font', packagePath: 'audit_font_shaper.wasm', bytes: 176642 },
    ],
  });
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.exitCode, 0);
  assert.equal(gate.auditWasmPlacement.enabled, true);
  assert.equal(gate.auditWasmPlacement.checks.filter((c) => c.pass).length, 2);
});

test('M1460 manifest-driven enablement: declared audit wasm sizes are verified', () => {
  const files = goodFiles().map((f) => (
    f.path === 'audit_font_shaper.wasm' ? { ...f, bytes: 176643 } : f
  ));
  const gate = gateFor(files, {
    wasmManifestEntries: [
      { packagePath: 'audit_layout_kernel.wasm', bytes: 548377, auditWasm: true },
      { packagePath: 'audit_font_shaper.wasm', bytes: 176642, auditWasm: true },
    ],
  });
  assert.equal(gate.auditWasmPlacement.enabled, true, 'manifest listing audit wasm must enable the check');
  assert.equal(gate.pass, false);
  assert.ok(gate.failures.some((f) => f.code === 'AUDIT_WASM_SIZE_MISMATCH'));
});

test('M1460 missing / tiny-stub / misplaced audit wasm fail closed when required', () => {
  const missing = gateFor(goodFiles().filter((f) => f.path !== 'audit_font_shaper.wasm'), { requireAuditWasm: true });
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.some((f) => f.code === 'AUDIT_WASM_MISSING'));

  const tiny = gateFor(
    goodFiles().map((f) => (f.path === 'audit_layout_kernel.wasm' ? { ...f, bytes: 1024 } : f)),
    { requireAuditWasm: true },
  );
  assert.equal(tiny.pass, false);
  assert.ok(tiny.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL'));

  const raisedFloor = gateFor(goodFiles(), {
    requireAuditWasm: true,
    auditWasmMinBytes: { font: 200000 },
  });
  assert.equal(raisedFloor.pass, false);
  assert.ok(raisedFloor.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'font'));
});

test('M1460 legacy typora wasm anywhere in the package fails when enabled', () => {
  const gate = gateFor([...goodFiles(), { path: 'layout_kernel.wasm', bytes: 733959 }], { requireAuditWasm: true });
  assert.equal(gate.pass, false);
  assert.ok(gate.failures.some((f) => f.code === 'LEGACY_WASM_PRESENT'));
  assert.equal(gate.auditWasmPlacement.legacyWasmFiles.length, 1);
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

test('M1460 size budgets still bind when audit wasm present (main warn line advisory)', () => {
  const over = gateFor([...goodFiles(), { path: 'pad.bin', bytes: 4 * MiB }], { requireAuditWasm: true });
  assert.equal(over.pass, false);
  assert.ok(over.failures.some((f) => f.code === 'MAIN_PACKAGE_OVER_LIMIT'));

  // Pad so the MAIN total sits just above the 3.8 MiB warn line but below 4 MiB.
  const warnPad = Math.floor(3.85 * MiB) - (100 + 548377 + 176642);
  const warnOnly = gateFor(
    [
      { path: 'game.js', bytes: 100 },
      { path: 'audit_layout_kernel.wasm', bytes: 548377 },
      { path: 'audit_font_shaper.wasm', bytes: 176642 },
      { path: 'pad.bin', bytes: warnPad },
    ],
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

test('M1460 dir-level end-to-end via evaluate on a temp package dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1460-gate-dir-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit_layout_kernel.wasm'), Buffer.alloc(60000, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit_font_shaper.wasm'), Buffer.alloc(60000, 0x62));
    fs.writeFileSync(path.join(tmp, 'games', 'audit-smoke', 'ui.faf1'), Buffer.alloc(1234, 0x63));
    const ok = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(ok.pass, true, JSON.stringify(ok.failures));
    assert.equal(ok.auditWasmPlacement.enabled, true);

    fs.writeFileSync(path.join(tmp, 'rogue.faf1'), Buffer.alloc(10, 0x64));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
