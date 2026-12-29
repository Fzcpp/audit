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
import { brotliCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  WX_BUILD_AUDIT_CORE_WASM_PATHS,
  WxBuildError,
  auditWasmStagingMode,
  buildWxPackage,
  parseBuildWxArgs,
  planWxBuild,
  runCli,
  validateAuditCoreArtifact,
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
const CORE_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const CORE_BR_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm.br');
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

test('M186 default staging stages ONLY the unified audit_core.wasm + .wasm.br twin at the audit-core loader paths', () => {
  withTempDir('m186-wasm-default-', (tmp) => {
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wx',
      stageAuditWasm: true,
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    // The legacy gate audit-placement check only knows the layout/font canonical
    // paths, so a core-only package leaves it disabled; build-wx validates the
    // unified core pair fail-closed itself (112 exports / 0 imports / ABI / br twin).
    assert.equal(gate.auditWasmPlacement.enabled, false);
    assert.ok(buildInfo.auditCore, 'buildInfo.auditCore must record the validated core pair');
    assert.equal(buildInfo.auditCore.validated, true);
    assert.equal(buildInfo.auditCore.profile, 'audit-core');
    assert.equal(buildInfo.auditCore.exports, 112);
    assert.equal(buildInfo.auditCore.expectedExports, 112);
    assert.equal(buildInfo.auditCore.imports, 0);
    assert.equal(buildInfo.auditCore.abiVersion, 1);
    assert.equal(buildInfo.auditCore.capabilities, 0x7e);
    assert.equal(buildInfo.auditCore.br.matchesPlain, true);

    const coreSrc = fs.readFileSync(CORE_DIST);
    const coreBrSrc = fs.readFileSync(CORE_BR_DIST);
    assert.ok(coreSrc.byteLength > 50000 && coreBrSrc.byteLength > 50000);

    for (const [logicalName, pkgPath, distBytes] of [
      ['core', WX_BUILD_AUDIT_CORE_WASM_PATHS.core, coreSrc],
      ['core-br', WX_BUILD_AUDIT_CORE_WASM_PATHS.coreBr, coreBrSrc],
    ]) {
      const staged = fs.readFileSync(path.join(outDir, pkgPath));
      assert.equal(staged.byteLength, distBytes.byteLength, `${pkgPath} bytes must match dist`);
      assert.equal(sha256Hex(staged), sha256Hex(distBytes), `${pkgPath} sha256 must match dist`);
      const entry = buildInfo.wasmFiles.find((f) => f.logicalName === logicalName);
      assert.ok(entry, `wasmFiles must list ${logicalName}`);
      assert.equal(entry.packagePath, pkgPath);
      assert.equal(entry.bytes, distBytes.byteLength);
      assert.equal(entry.sha256, sha256Hex(distBytes));
      assert.equal(entry.auditWasm, true);
      assert.equal(entry.auditCore, true);
      assert.ok(buildInfo.files.includes(pkgPath));
    }
    assert.equal(buildInfo.wasmFiles.length, 2);
    assert.equal(buildInfo.auditWasm.stagingMode, 'core');
    assert.equal(buildInfo.auditWasm.legacyTwoWasm, false);
    assert.equal(buildInfo.auditWasm.legacyWasmPresent, false);
    assert.equal(fs.existsSync(path.join(outDir, 'layout_kernel.wasm')), false, 'legacy typora wasm must not ship');
    assert.equal(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.layout)), false, 'legacy layout kernel must not be staged by default');
    assert.equal(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.font)), false, 'legacy font shaper must not be staged by default');
    assert.equal(fs.existsSync(path.join(outDir, 'audit_core.wasm')), false, 'core wasm must not be staged at the main root');
    assert.equal(fs.existsSync(path.join(outDir, 'audit_core.wasm.br')), false, 'core wasm.br must not be staged at the main root');
    // Budgets surface includes staged core wasm bytes in the audit-wasm subpackage (main stays tiny).
    assert.equal(buildInfo.packageBudgets.wasmBytes, coreSrc.byteLength + coreBrSrc.byteLength);
    const wasmSub = buildInfo.packageBudgets.subpackages.find((s) => s.root === 'audit-wasm');
    assert.ok(wasmSub, 'audit-wasm subpackage must be accounted');
    assert.equal(wasmSub.pass, true);
    assert.ok(wasmSub.bytes >= coreSrc.byteLength + coreBrSrc.byteLength);
    assert.ok(buildInfo.packageBudgets.mainBytes < 200_000, 'main package must stay tiny (no staged wasm)');
    assert.equal(buildInfo.packageBudgets.mainLimitBytes, 4 * MiB);
  });
});

test('M186 legacy two-wasm staging stays explicit-only via stageAuditWasm:"legacy-two-wasm"', () => {
  withTempDir('m186-wasm-legacy-', (tmp) => {
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/legacy',
      stageAuditWasm: 'legacy-two-wasm',
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(gate.auditWasmPlacement.enabled, true);
    assert.equal(buildInfo.auditWasm.stagingMode, 'legacy-two-wasm');
    assert.equal(buildInfo.auditWasm.legacyTwoWasm, true);
    assert.equal(buildInfo.auditCore, null);
    assert.deepEqual(buildInfo.wasmFiles.map((f) => f.packagePath), [
      AUDIT_WASM_PACKAGE_PATHS.layout,
      AUDIT_WASM_PACKAGE_PATHS.font,
    ]);
    assert.ok(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.layout)));
    assert.ok(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.font)));
    assert.equal(fs.existsSync(path.join(outDir, WX_BUILD_AUDIT_CORE_WASM_PATHS.core)), false, 'core must not be staged in explicit legacy mode');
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

test('M186 explicit wasmSources keep positions; missing core slots are filled when staging requested', () => {
  withTempDir('m186-fill-', (tmp) => {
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
    assert.ok(logicals.includes('core') && logicals.includes('core-br'), 'both unified core slots filled');
    assert.ok(fs.existsSync(path.join(outDir, WX_BUILD_AUDIT_CORE_WASM_PATHS.core)));
    assert.ok(fs.existsSync(path.join(outDir, WX_BUILD_AUDIT_CORE_WASM_PATHS.coreBr)));
    assert.equal(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.layout)), false, 'legacy layout slot must not be filled in core mode');
    assert.equal(fs.existsSync(path.join(outDir, AUDIT_WASM_PACKAGE_PATHS.font)), false, 'legacy font slot must not be filled in core mode');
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
    const gate = evaluateWxPackageSizes(inspectWxPackageDir(outDir), {});
    assert.equal(gate.pass, false);
    assert.ok(gate.failures.some((f) => f.code === 'MAIN_PACKAGE_OVER_LIMIT'));
    // Staged unified core is fine; size failure is the (only) reason.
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

test('M186 audit-wasm staging mode policy: core default, explicit legacy two-wasm only', () => {
  assert.equal(auditWasmStagingMode({ engineBundle: true }), 'core');
  assert.equal(auditWasmStagingMode({ engineEntry: 'engine/main.mjs' }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: true }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: 'core' }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: 'legacy-two-wasm' }), 'legacy-two-wasm');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: 'legacy' }), 'legacy-two-wasm');
  // Explicit --wasm sources at the legacy canonical basenames select legacy
  // mode for probe-only builds; audit_core.wasm(.br) basenames select core.
  assert.equal(auditWasmStagingMode({ wasmSources: ['host/audit_layout_kernel.wasm', 'host/audit_font_shaper.wasm'] }), 'legacy-two-wasm');
  assert.equal(auditWasmStagingMode({ wasmSources: ['host/audit_core.wasm'], engineBundle: true }), 'core');
  assert.equal(auditWasmStagingMode({ wasmSources: ['host/audit_core.wasm.br'] }), 'core');
  // Legacy layout/font overrides select legacy mode; core override selects core mode.
  assert.equal(auditWasmStagingMode({ auditWasmOverrides: { layout: 'x.wasm' } }), 'legacy-two-wasm');
  assert.equal(auditWasmStagingMode({ auditWasmOverrides: { core: 'x.wasm' } }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: true, auditWasmOverrides: { layout: 'x.wasm' } }), 'legacy-two-wasm');
  // Probe-only / opt-out builds stay wasm-free.
  assert.equal(auditWasmStagingMode({}), 'none');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: false, engineBundle: true }), 'none');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: 'never', engineBundle: true }), 'none');
});

test('M186 r1 legacy two-wasm staging is rejected fail-closed with an engine bundle (policy/plan/CLI)', () => {
  const isReject = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_LEGACY_TWO_WASM_ENGINE_BUNDLE';
  // Every legacy-selecting option combination is rejected when an engine bundle is requested.
  for (const opts of [
    { stageLegacyAuditWasm: true, engineBundle: true },
    { stageLegacyAuditWasm: true, engineEntry: 'engine/main.mjs' },
    { stageAuditWasm: 'legacy-two-wasm', engineBundle: true },
    { stageAuditWasm: 'legacy', engineEntry: 'engine/main.mjs' },
    { auditWasmOverrides: { layout: 'x.wasm' }, engineBundle: true },
    { wasmSources: ['host/audit_layout_kernel.wasm'], engineBundle: true },
    { wasmSources: ['host/audit_layout_kernel.wasm', 'host/audit_font_shaper.wasm'], engineBundle: true },
  ]) {
    assert.throws(() => auditWasmStagingMode(opts), isReject, JSON.stringify(opts));
  }
  // Core mode / opt-out combinations remain accepted with an engine bundle.
  assert.equal(auditWasmStagingMode({ stageAuditWasm: 'core', engineBundle: true }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: false, engineBundle: true, stageLegacyAuditWasm: true }), 'none');

  withTempDir('m186-legacy-engine-bundle-', (tmp) => {
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        engineBundle: true,
        stageLegacyAuditWasm: true,
      }),
      isReject,
      'plan must reject legacy two-wasm staging with an engine bundle before any write',
    );
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        engineEntry: 'engine/main.mjs',
        auditWasmOverrides: { layout: 'x.wasm' },
      }),
      isReject,
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out')), false, 'rejected plan must not create output');
    assert.equal(fs.existsSync(path.join(tmp, 'wx-build.marker.json')), false);
  });

  // CLI parse-time usage error (exit 2) for --legacy-two-wasm + engine bundle.
  assert.throws(
    () => parseBuildWxArgs(['--synthetic', '--game', 'audit-smoke', '--engine-bundle', '--legacy-two-wasm']),
    /--legacy-two-wasm cannot be combined/,
  );
  assert.throws(
    () => parseBuildWxArgs(['--synthetic', '--legacy-two-wasm', '--engine-entry', 'engine/main.mjs']),
    /--legacy-two-wasm cannot be combined/,
  );
  const streams = { stdout: { write() {} }, stderr: { write() {} } };
  assert.equal(
    runCli(['--synthetic', '--game', 'audit-smoke', '--engine-bundle', '--legacy-two-wasm'], { ...streams, cwd: os.tmpdir() }),
    2,
    'CLI must exit 2 (usage error) for the rejected combination',
  );
});

test('M186 validateAuditCoreArtifact: real committed pair passes; fake wasm / bad ABI / br mismatch / corrupt br fail closed', () => {
  const core = fs.readFileSync(CORE_DIST);
  const br = fs.readFileSync(CORE_BR_DIST);
  const ok = validateAuditCoreArtifact(core, br);
  assert.equal(ok.profile, 'audit-core');
  assert.equal(ok.exportCount, 112);
  assert.equal(ok.expectedExportCount, 112);
  assert.equal(ok.importCount, 0);
  assert.equal(ok.abiVersion, 1);
  assert.equal(ok.capabilities, 0x7e);
  assert.equal(ok.decompressedBytes, core.byteLength);

  const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;
  // Non-wasm plain bytes.
  assert.throws(() => validateAuditCoreArtifact(Buffer.alloc(64, 0x61), br), isCode('WX_BUILD_AUDIT_CORE_INVALID'));
  // Empty inputs.
  assert.throws(() => validateAuditCoreArtifact(Buffer.alloc(0), br), (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM');
  assert.throws(() => validateAuditCoreArtifact(core, Buffer.alloc(0)), (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM');
  // br twin that decompresses to different bytes.
  assert.throws(
    () => validateAuditCoreArtifact(core, brotliCompressSync(Buffer.from('not the core bytes'))),
    isCode('WX_BUILD_AUDIT_CORE_BR_MISMATCH'),
  );
  // Corrupt brotli stream.
  assert.throws(
    () => validateAuditCoreArtifact(core, Buffer.from('definitely-not-brotli', 'utf8')),
    isCode('WX_BUILD_AUDIT_CORE_BR_INVALID'),
  );
  // Valid standalone font shaper wasm (18 exports, not 112) fails the core export contract.
  const font = fs.readFileSync(FONT_DIST);
  assert.throws(
    () => validateAuditCoreArtifact(font, brotliCompressSync(font)),
    isCode('WX_BUILD_AUDIT_CORE_EXPORTS'),
  );
});

test('M186 core override without a matching br twin fails plan fail-closed before any write', () => {
  withTempDir('m186-core-override-', (tmp) => {
    const fakeCore = path.join(tmp, 'audit_core.wasm');
    fs.writeFileSync(fakeCore, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', auditWasmOverrides: { core: fakeCore } }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_ASSET_NOT_FOUND',
      'missing <core.override>.br twin must fail closed',
    );
    const fakeBr = path.join(tmp, 'audit_core.wasm.br');
    fs.writeFileSync(fakeBr, brotliCompressSync(Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])));
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        auditWasmOverrides: { core: fakeCore, coreBr: fakeBr },
      }),
      (e) => e instanceof WxBuildError && (e.code === 'WX_BUILD_AUDIT_CORE_EXPORTS' || e.code === 'WX_BUILD_AUDIT_CORE_INVALID'),
      'stub core override must fail the build-time 112-export validation',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out')), false, 'failed plan must not create output');
  });
});
