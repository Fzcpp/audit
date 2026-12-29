// M1460: wx-build audit wasm staging + FontAsset subpackage placement.
// Pure Node only: no Chrome, no WeChat DevTools CLI. Temporary fixtures live
// under node:os tmpdir; real crates dist wasm are resolved relative to this
// test file (cross-platform CI safe, never hardcoded drive paths).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WxBuildError,
  buildWxPackage,
  planWxBuild,
} from '../../tools/wx-build/build-wx.mjs';
import { WX_ENTRY_AUDIT_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';
import { cleanPackageWasmPath } from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  AUDIT_WASM_PACKAGE_PATHS,
  evaluateWxPackageSizes,
  inspectWxPackageFiles,
  inspectWxPackageDir,
} from '../../tools/wx-package-gate/package-gate.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAYOUT_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const MiB = 1024 * 1024;

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

test('M1491 canonical audit wasm paths match the AIR1 runtime loader constants exactly', () => {
  assert.equal(AUDIT_WASM_PACKAGE_PATHS.layout, WX_ENTRY_AUDIT_WASM_PATHS.layout);
  assert.equal(AUDIT_WASM_PACKAGE_PATHS.font, WX_ENTRY_AUDIT_WASM_PATHS.font);
  assert.equal(WX_ENTRY_AUDIT_WASM_PATHS.layout, 'audit-wasm/audit_layout_kernel.wasm');
  assert.equal(WX_ENTRY_AUDIT_WASM_PATHS.font, 'audit-wasm/audit_font_shaper.wasm');
  assert.equal(cleanPackageWasmPath(WX_ENTRY_AUDIT_WASM_PATHS.layout), 'audit-wasm/audit_layout_kernel.wasm');
  assert.equal(cleanPackageWasmPath(WX_ENTRY_AUDIT_WASM_PATHS.font), 'audit-wasm/audit_font_shaper.wasm');
  // Legacy main-root placements are no longer canonical (Phase E M1491 subpackage layout).
  assert.notEqual(AUDIT_WASM_PACKAGE_PATHS.layout, 'audit_layout_kernel.wasm');
  assert.notEqual(AUDIT_WASM_PACKAGE_PATHS.font, 'audit_font_shaper.wasm');
});

test('M1460 explicit staging stages both real dist wasm at loader paths with matching sha256/bytes', () => {
  withTempDir('m1460-wasm-default-', (tmp) => {
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wx',
      stageAuditWasm: true,
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(gate.auditWasmPlacement.enabled, true);

    const layoutSrc = fs.readFileSync(LAYOUT_DIST);
    const fontSrc = fs.readFileSync(FONT_DIST);
    assert.ok(layoutSrc.byteLength > 50000 && fontSrc.byteLength > 50000);

    for (const [logicalName, distBytes] of [['layout', layoutSrc], ['font', fontSrc]]) {
      const pkgPath = AUDIT_WASM_PACKAGE_PATHS[logicalName];
      const staged = fs.readFileSync(path.join(outDir, pkgPath));
      assert.equal(staged.byteLength, distBytes.byteLength, `${pkgPath} bytes must match dist`);
      assert.equal(sha256Hex(staged), sha256Hex(distBytes), `${pkgPath} sha256 must match dist`);
      const entry = buildInfo.wasmFiles.find((f) => f.logicalName === logicalName);
      assert.ok(entry, `wasmFiles must list ${logicalName}`);
      assert.equal(entry.packagePath, pkgPath);
      assert.equal(entry.bytes, distBytes.byteLength);
      assert.equal(entry.sha256, sha256Hex(distBytes));
    }
    assert.equal(buildInfo.wasmFiles.length, 2);
    assert.equal(buildInfo.auditWasm.legacyWasmPresent, false);
    assert.equal(fs.existsSync(path.join(outDir, 'layout_kernel.wasm')), false, 'legacy typora wasm must not ship');
    assert.ok(buildInfo.files.includes(AUDIT_WASM_PACKAGE_PATHS.layout));
    assert.ok(buildInfo.files.includes(AUDIT_WASM_PACKAGE_PATHS.font));
    assert.equal(fs.existsSync(path.join(outDir, 'audit_layout_kernel.wasm')), false, 'audit wasm must not be staged at the main root');
    assert.equal(fs.existsSync(path.join(outDir, 'audit_font_shaper.wasm')), false, 'audit wasm must not be staged at the main root');
    // Budgets surface includes staged wasm bytes in the audit-wasm subpackage (main stays tiny).
    assert.equal(buildInfo.packageBudgets.wasmBytes, layoutSrc.byteLength + fontSrc.byteLength);
    const wasmSub = buildInfo.packageBudgets.subpackages.find((s) => s.root === 'audit-wasm');
    assert.ok(wasmSub, 'audit-wasm subpackage must be accounted');
    assert.equal(wasmSub.pass, true);
    assert.ok(wasmSub.bytes >= layoutSrc.byteLength + fontSrc.byteLength);
    assert.ok(buildInfo.packageBudgets.mainBytes < 200_000, 'main package must stay tiny (no staged wasm)');
    assert.equal(buildInfo.packageBudgets.mainLimitBytes, 4 * MiB);
  });
});

test('M1460 manifest schema for old keys unchanged (additive fields only)', () => {
  withTempDir('m1460-schema-', (tmp) => {
    const { buildInfo } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/schema',
      stageAuditWasm: false,
    });
    for (const key of ['schemaVersion', 'evidenceLayer', 'outDir', 'appId', 'subpackages', 'air1', 'assets', 'files', 'markerFile']) {
      assert.ok(Object.prototype.hasOwnProperty.call(buildInfo, key), `buildInfo.${key} must remain`);
    }
    assert.deepEqual(buildInfo.subpackages, [{ name: 'audit-smoke', root: 'games/audit-smoke' }]);
    assert.deepEqual(buildInfo.wasmFiles, [], 'opt-out stages no wasm but still reports the additive field');
    assert.deepEqual(buildInfo.fontAssets, []);
    assert.equal(buildInfo.auditWasm.stageAuditWasm, false);
  });
});

test('M1460 explicit wasmSources keep positions; missing audit slots are filled when staging requested', () => {
  withTempDir('m1460-fill-', (tmp) => {
    const custom = path.join(tmp, 'custom.wasm');
    fs.writeFileSync(custom, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/fill',
      stageAuditWasm: true,
      wasmSources: [custom],
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(buildInfo.wasmFiles[0].packagePath, 'custom.wasm', 'explicit asset keeps its dest/position');
    assert.equal(buildInfo.wasmFiles[0].logicalName, null);
    const logicals = buildInfo.wasmFiles.map((f) => f.logicalName);
    assert.ok(logicals.includes('layout') && logicals.includes('font'), 'both audit slots filled');
    assert.ok(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.layout)));
    assert.ok(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.font)));
    assert.equal(fs.existsSync(path.join(outDir, 'audit_layout_kernel.wasm')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'custom.wasm')), true);
  });
});

test('M1460 auditWasmOverrides substitute artifact bytes but do NOT bypass the final-form gate (M92-R2 contract)', () => {
  withTempDir('m1460-override-', (tmp) => {
    const fakeLayout = path.join(tmp, 'fake-layout.wasm');
    const fakeFont = path.join(tmp, 'fake-font.wasm');
    fs.writeFileSync(fakeLayout, Buffer.alloc(60000, 0x61));
    fs.writeFileSync(fakeFont, Buffer.alloc(60000, 0x62));
    const layoutSrc = fs.readFileSync(fakeLayout);
    const fontSrc = fs.readFileSync(fakeFont);
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/override',
      auditWasmOverrides: { layout: fakeLayout, font: fakeFont },
    });
    // Staging still substitutes the override bytes verbatim (bytes/sha256
    // accounting is exact), but the build gate now final-form-validates
    // the staged modules over the readable output dir: 60,000 B of filler
    // clears the historical 50,000 B size floor, yet is not a wasm module
    // at all, so both logical checks fail closed with BAD_MAGIC. This is
    // the documented M92-R2 contract -- overrides replace artifacts, never
    // expectations. Probe-only builds that need placeholder wasm must opt
    // out explicitly (stageAuditWasm:false / runGate:false).
    const layout = buildInfo.wasmFiles.find((f) => f.logicalName === 'layout');
    assert.equal(layout.bytes, layoutSrc.byteLength);
    assert.equal(layout.sha256, sha256Hex(layoutSrc));
    const font = buildInfo.wasmFiles.find((f) => f.logicalName === 'font');
    assert.equal(font.bytes, fontSrc.byteLength);
    assert.equal(font.sha256, sha256Hex(fontSrc));
    assert.equal(fs.readFileSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.layout)).equals(layoutSrc), true);
    assert.equal(fs.readFileSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.font)).equals(fontSrc), true);

    assert.equal(gate.pass, false, 'fake overrides must fail the build gate closed (M92-R2)');
    assert.equal(buildInfo.gatePass, false);
    for (const logicalName of ['layout', 'font']) {
      assert.ok(
        gate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC' && f.name === logicalName),
        `${logicalName} must fail final-form with BAD_MAGIC: ${JSON.stringify(gate.failures)}`,
      );
      const check = gate.auditWasmPlacement.checks.find((c) => c.logicalName === logicalName);
      assert.equal(check.pass, false);
      assert.equal(check.code, 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC');
      assert.equal(check.finalForm.performed, true);
    }
  });
});

test('M1460 legacy typora layout_kernel.wasm dest is rejected in plan (fail-closed)', () => {
  withTempDir('m1460-legacy-', (tmp) => {
    const legacy = path.join(tmp, 'layout_kernel.wasm');
    fs.writeFileSync(legacy, Buffer.alloc(1024, 0x61));
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', wasmSources: [legacy] }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL',
    );
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', wasmUrls: ['layout_kernel.wasm'] }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL',
    );
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', wasmUrls: ['sub/layout_kernel.wasm'] }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL',
    );
  });
});

test('M1460 FontAsset .faf1 lands ONLY inside the target subpackage, never main', () => {
  withTempDir('m1460-fontasset-', (tmp) => {
    const fontBytes = Buffer.from('FAF1-fake-font-asset-bytes-for-m1460');
    const hostFont = path.join(tmp, 'ui.faf1');
    fs.writeFileSync(hostFont, fontBytes);
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/fontasset',
      fontAssets: [{ filePath: hostFont, fileName: 'ui.faf1' }],
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    const expected = 'games/audit-smoke/ui.faf1';
    assert.ok(fs.existsSync(path.join(outDir, expected)), 'FontAsset must be staged in the subpackage');
    assert.equal(fs.existsSync(path.join(outDir, 'ui.faf1')), false, 'FontAsset must NOT be in main package root');
    assert.equal(buildInfo.fontAssets.length, 1);
    assert.equal(buildInfo.fontAssets[0].packagePath, expected);
    assert.equal(buildInfo.fontAssets[0].bytes, fontBytes.byteLength);
    assert.equal(buildInfo.fontAssets[0].sha256, sha256Hex(fontBytes));
    assert.equal(buildInfo.packageBudgets.fontAssetBytes, fontBytes.byteLength);
    assert.ok(buildInfo.packageBudgets.mainBytes < 4 * MiB);
    const sub = buildInfo.packageBudgets.subpackages.find((s) => s.root === 'games/audit-smoke');
    assert.ok(sub.bytes >= fontBytes.byteLength, 'FontAsset bytes count toward the subpackage budget');
    assert.ok(gate.auditWasmPlacement.fontAssetFiles.some((f) => f.path === expected));
    assert.equal(gate.auditWasmPlacement.fontAssetsInMain.length, 0);
  });
});

test('M1460 FontAsset bytes-form + explicit subpackage + relDir staging', () => {
  withTempDir('m1460-fontasset-bytes-', (tmp) => {
    const a = path.join(tmp, 'a.air1');
    const b = path.join(tmp, 'b.air1');
    // Reuse synthetic AIR1 bytes via a first build-free plan: write minimal
    // containers through buildWxPackage synthetic is single-game, so derive
    // two AIR1 files from the builder's own helper is unavailable here;
    // instead use --templates style by copying a synthetic package.bin.
    const seed = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'seed-game', outDir: 'out/seed', stageAuditWasm: false });
    const air1 = fs.readFileSync(path.join(seed.outDir, 'games', 'seed-game', 'package.bin'));
    fs.writeFileSync(a, air1);
    fs.writeFileSync(b, air1);
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      ir: [a, b],
      gameId: undefined,
      outDir: 'out/multi',
      auditWasmOverrides: {
        layout: LAYOUT_DIST,
        font: FONT_DIST,
      },
      fontAssets: [
        { bytes: new Uint8Array([1, 2, 3, 4, 5]), fileName: 'main.faf1', subpackage: 'b' },
        { bytes: Buffer.from('nested-fontasset'), fileName: 'nested.fontasset', subpackage: 'a', relDir: 'fonts' },
      ],
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'b', 'main.faf1')));
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'a', 'fonts', 'nested.fontasset')));
    assert.equal(fs.existsSync(path.join(outDir, 'main.faf1')), false);
    assert.equal(buildInfo.fontAssets.length, 2);
    assert.equal(buildInfo.fontAssets[0].gameId, 'b');
    assert.equal(buildInfo.fontAssets[1].packagePath, 'games/a/air1-placeholder'.replace('air1-placeholder', 'fonts/nested.fontasset'));
  });
});

test('M1460 FontAsset validation: unknown subpackage / bad name / main-package escape fail closed', () => {
  withTempDir('m1460-fontasset-bad-', (tmp) => {
    const isFontAssetErr = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_FONT_ASSET';
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad1',
        fontAssets: [{ bytes: new Uint8Array([1]), fileName: 'x.faf1', subpackage: 'nope' }],
      }),
      isFontAssetErr,
    );
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad2',
        fontAssets: [{ bytes: new Uint8Array([1]), fileName: 'x.ttf' }],
      }),
      isFontAssetErr,
    );
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad3',
        fontAssets: [{ bytes: new Uint8Array([1]), fileName: '../x.faf1' }],
      }),
      isFontAssetErr,
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'bad1')), false, 'no partial output on invalid FontAsset');
  });
});

test('M1460 oversize main package fails the gate (padded fixture, budget still enforced)', () => {
  withTempDir('m1460-oversize-', (tmp) => {
    const { outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/bigmain',
      stageAuditWasm: true,
    });
    fs.writeFileSync(path.join(outDir, 'pad.bin'), Buffer.alloc(4 * MiB, 0x62));
    const gate = evaluateWxPackageSizes(inspectWxPackageDir(outDir), {
      requireAuditWasm: true,
      wasmManifestEntries: [
        { packagePath: 'audit_layout_kernel.wasm', bytes: fs.statSync(LAYOUT_DIST).size, auditWasm: true },
        { packagePath: 'audit_font_shaper.wasm', bytes: fs.statSync(FONT_DIST).size, auditWasm: true },
      ],
    });
    assert.equal(gate.pass, false);
    assert.ok(gate.failures.some((f) => f.code === 'MAIN_PACKAGE_OVER_LIMIT'));
    // Audit wasm themselves are fine; size failure is the (only) reason.
    assert.ok(!gate.failures.some((f) => f.code.startsWith('AUDIT_WASM')));
  });
});

test('M1460 FontAsset hand-placed in main package fails gate when audit check enabled', () => {
  withTempDir('m1460-fontasset-main-', (tmp) => {
    const files = [
      { path: 'game.js', bytes: 100 },
      { path: 'game.json', bytes: 50 },
      { path: 'audit_layout_kernel.wasm', bytes: 60000 },
      { path: 'audit_font_shaper.wasm', bytes: 60000 },
      { path: 'rogue.faf1', bytes: 1234 },
      { path: 'games/audit-smoke/package.bin', bytes: 200 },
    ];
    const manifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
    const gate = evaluateWxPackageSizes(inspectWxPackageFiles(files, { manifest }), {
      requireAuditWasm: true,
    });
    assert.equal(gate.pass, false);
    assert.ok(gate.failures.some((f) => f.code === 'FONTASSET_IN_MAIN_PACKAGE'));
    assert.equal(gate.auditWasmPlacement.fontAssetsInMain.length, 1);
    assert.equal(gate.auditWasmPlacement.fontAssetsInMain[0].path, 'rogue.faf1');
  });
});

test('M1460 probe-only build without engine bundle stages no audit wasm (historical default)', () => {
  withTempDir('m1460-probe-default-', (tmp) => {
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe-default',
    });
    assert.equal(gate.pass, true);
    assert.equal(buildInfo.auditWasm.stageAuditWasm, false);
    assert.deepEqual(buildInfo.wasmFiles, [], 'probe-only builds stay wasm-free by default');
    assert.equal(fs.existsSync(path.join(buildInfo.outDir, 'audit_layout_kernel.wasm')), false);
  });
});

test('M1460 stageAuditWasm=false opt-out keeps declared-only semantics and gate disabled', () => {
  withTempDir('m1460-optout-', (tmp) => {
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/optout',
      stageAuditWasm: false,
    });
    assert.equal(gate.pass, true);
    assert.equal(gate.auditWasmPlacement.enabled, false, 'opt-out must not force audit placement');
    assert.deepEqual(buildInfo.wasmFiles, []);
    assert.deepEqual(buildInfo.assets, []);
  });
});
