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
  validateWasmUrl,
} from '../../tools/wx-build/build-wx.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';
import * as wxEntryModule from '../../src/platform/wx/wx-entry.mjs';
import {
  AUDIT_CORE_V5_EXPORTS,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_PROFILE,
  cleanPackageWasmPath,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  AUDIT_CORE_WASM_PACKAGE_PATHS,
  evaluateWxPackageSizes,
  inspectWxPackageFiles,
  inspectWxPackageDir,
} from '../../tools/wx-package-gate/package-gate.mjs';
import * as gateModule from '../../tools/wx-package-gate/package-gate.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_BR_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm.br');
const CORE_DIST_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_DIST))).length;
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

test('M1491/M326 canonical audit wasm paths match the AIR1 runtime loader constants exactly (single unified core)', () => {
  assert.equal(AUDIT_CORE_WASM_PACKAGE_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');
  assert.equal(cleanPackageWasmPath(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core), 'audit-wasm/audit_core.wasm');
  assert.equal(cleanPackageWasmPath(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr), 'audit-wasm/audit_core.wasm.br');
  // M223: the retired standalone two-wasm package-path exports are gone.
  assert.equal(Object.prototype.hasOwnProperty.call(wxEntryModule, 'WX_ENTRY_AUDIT_WASM_PATHS'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(wxEntryModule, 'WX_ENTRY_DEFAULT_FONT_WASM_PATH'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(gateModule, 'AUDIT_WASM_PACKAGE_PATHS'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(gateModule, 'AUDIT_WASM_BR_PACKAGE_PATHS'), false);
  // M326 strict canonical allowlist: validateWasmUrl accepts only the canonical
  // core pair and rejects every other wasm path (no per-legacy-name helpers).
  assert.equal(validateWasmUrl(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core), WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(validateWasmUrl(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr), WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
  for (const bad of [
    'audit-wasm/audit_layout_kernel.wasm',
    'audit-wasm/audit_font_shaper.wasm',
    'audit-wasm/other.wasm',
    'layout_kernel.wasm',
    'layout_kernel.wasm.br',
    'custom.wasm',
    'native/kernel.wasm.br',
  ]) {
    assert.throws(
      () => validateWasmUrl(bad),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL',
      `non-canonical wasm path must be rejected: ${bad}`,
    );
  }
});
test('M186/M341 default staging: default real build stages ONLY the unified audit_core.wasm + .wasm.br twin at the audit-core loader paths', () => {
  withTempDir('m186-wasm-default-', (tmp) => {
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wx',
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(buildInfo.buildMode, 'engine-bundle');
    assert.equal(buildInfo.probeOnly, false);
    assert.equal(buildInfo.engineBundle.dest, 'audit-engine/game.js');
    // M223: the gate audit-placement check is enabled and validates the single
    // unified core pair (core / core-br) fail-closed.
    assert.equal(gate.auditWasmPlacement.enabled, true);
    assert.equal(gate.auditWasmPlacement.mode, 'core');
    assert.deepEqual(gate.auditWasmPlacement.checks.map((c) => c.logicalName).sort(), ['core', 'core-br']);
    assert.equal(gate.auditWasmPlacement.checks.every((c) => c.pass === true), true, JSON.stringify(gate.auditWasmPlacement.checks));
    assert.ok(buildInfo.auditCore, 'buildInfo.auditCore must record the validated core pair');
    assert.equal(buildInfo.auditCore.validated, true);
    assert.equal(buildInfo.auditCore.profile, WX_WASM_CORE_PROFILE);
    assert.equal(WX_WASM_CORE_PROFILE, 'audit-core');
    assert.equal(buildInfo.auditCore.exports, CORE_DIST_EXPORT_COUNT);
    assert.equal(buildInfo.auditCore.expectedExports, AUDIT_CORE_V5_EXPORTS.length);
    assert.equal(buildInfo.auditCore.imports, 0);
    assert.equal(buildInfo.auditCore.abiVersion, 5);
    assert.equal(buildInfo.auditCore.capabilities, WX_WASM_CORE_CAPABILITY_MASK);
    assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffffffe);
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
    // M326: no per-legacy-name fields remain on the auditWasm manifest block.
    assert.deepEqual(
      Object.keys(buildInfo.auditWasm).sort(),
      ['corePaths', 'stageAuditWasm', 'stagingMode'],
    );
    assert.deepEqual(buildInfo.auditWasm.corePaths, WX_ENTRY_AUDIT_CORE_WASM_PATHS);
    assert.equal(fs.existsSync(path.join(outDir, 'layout_kernel.wasm')), false, 'legacy typora wasm must not ship');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm/audit_layout_kernel.wasm')), false, 'legacy layout kernel must not be staged by default');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm/audit_font_shaper.wasm')), false, 'legacy font shaper must not be staged by default');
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

test('M326 strict wasm staging allowlist: retired/unknown wasm option keys and stage values are rejected fail-closed before any write', () => {
  withTempDir('m326-wasm-options-', (tmp) => {
    for (const badOpts of [
      { stageAuditWasm: 'legacy-two-wasm' },
      { stageAuditWasm: 'legacy' },
      { stageLegacyAuditWasm: true },
      { stageLegacyAuditWasm: false },
      { layoutWasmPath: path.join(tmp, 'x.wasm') },
      { fontWasmPath: path.join(tmp, 'x.wasm') },
      { auditWasmOverrides: { layout: path.join(tmp, 'x.wasm') } },
      { auditWasmOverrides: { font: path.join(tmp, 'x.wasm') } },
    ]) {
      assert.throws(
        () => buildWxPackage({
          cwd: tmp,
          synthetic: true,
          gameId: 'audit-smoke',
          outDir: 'out/legacy',
          ...badOpts,
        }),
        (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM',
        JSON.stringify(Object.keys(badOpts)),
      );
      assert.equal(fs.existsSync(path.join(tmp, 'out', 'legacy')), false, 'rejected wasm options must not create output');
    }
  });
});
test('M1460 manifest schema for old keys unchanged (additive fields only)', () => {
  withTempDir('m1460-schema-', (tmp) => {
    const { buildInfo } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/schema',
      probeOnly: true,
    });
    for (const key of ['schemaVersion', 'evidenceLayer', 'outDir', 'appId', 'subpackages', 'air1', 'assets', 'files', 'markerFile', 'buildMode', 'probeOnly']) {
      assert.ok(Object.prototype.hasOwnProperty.call(buildInfo, key), `buildInfo.${key} must remain`);
    }
    assert.equal(buildInfo.buildMode, 'probe-only');
    assert.equal(buildInfo.probeOnly, true);
    assert.deepEqual(buildInfo.subpackages, [{ name: 'audit-smoke', root: 'games/audit-smoke' }]);
    assert.deepEqual(buildInfo.wasmFiles, [], 'probe-only build stages no wasm but still reports the additive field');
    assert.deepEqual(buildInfo.fontAssets, []);
    assert.equal(buildInfo.auditWasm.stageAuditWasm, false);
  });
});

test('M326 explicit wasmSources must be the canonical core artifacts; missing core slots are filled from dist-v5', () => {
  withTempDir('m326-fill-', (tmp) => {
    const custom = path.join(tmp, 'custom.wasm');
    fs.writeFileSync(custom, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    const isInvalidWasmUrl = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL';
    assert.throws(
      () => buildWxPackage({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        outDir: 'out/fill-bad',
        probeOnly: true,
        stageAuditWasm: true,
        wasmSources: [custom],
      }),
      isInvalidWasmUrl,
      'non-canonical wasm source must be rejected',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'fill-bad')), false, 'rejected wasm source must not create output');

    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/fill',
      probeOnly: true,
      stageAuditWasm: true,
      wasmSources: [CORE_DIST],
    });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(buildInfo.wasmFiles.length, 2);
    assert.equal(buildInfo.wasmFiles[0].packagePath, WX_BUILD_AUDIT_CORE_WASM_PATHS.core, 'canonical core asset keeps its slot');
    assert.equal(buildInfo.wasmFiles[0].logicalName, 'core');
    assert.equal(buildInfo.wasmFiles[0].auditWasm, true);
    assert.equal(buildInfo.wasmFiles[0].auditCore, true);
    assert.equal(buildInfo.wasmFiles[1].packagePath, WX_BUILD_AUDIT_CORE_WASM_PATHS.coreBr, 'missing canonical br slot filled from dist-v5');
    assert.equal(buildInfo.wasmFiles[1].logicalName, 'core-br');
    assert.equal(buildInfo.wasmFiles[1].auditWasm, true);
    assert.equal(buildInfo.wasmFiles[1].auditCore, true);
    assert.equal(
      sha256Hex(fs.readFileSync(path.join(outDir, WX_BUILD_AUDIT_CORE_WASM_PATHS.core))),
      sha256Hex(fs.readFileSync(CORE_DIST)),
    );
    assert.equal(
      sha256Hex(fs.readFileSync(path.join(outDir, WX_BUILD_AUDIT_CORE_WASM_PATHS.coreBr))),
      sha256Hex(fs.readFileSync(CORE_BR_DIST)),
    );
    assert.equal(fs.existsSync(path.join(outDir, 'custom.wasm')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm/audit_layout_kernel.wasm')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm/audit_font_shaper.wasm')), false);
  });
});

test('M326 auditWasmOverrides only accepts the canonical core override { core, coreBr }; layout/font overrides are rejected fail-closed', () => {
  withTempDir('m326-override-', (tmp) => {
    const fakeLayout = path.join(tmp, 'fake-layout.wasm');
    const fakeFont = path.join(tmp, 'fake-font.wasm');
    fs.writeFileSync(fakeLayout, Buffer.alloc(60000, 0x61));
    fs.writeFileSync(fakeFont, Buffer.alloc(60000, 0x62));
    for (const auditWasmOverrides of [{ layout: fakeLayout }, { font: fakeFont }, { layout: fakeLayout, font: fakeFont }]) {
      assert.throws(
        () => buildWxPackage({
          cwd: tmp,
          synthetic: true,
          gameId: 'audit-smoke',
          outDir: 'out/override',
          auditWasmOverrides,
        }),
        (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM',
        JSON.stringify(Object.keys(auditWasmOverrides)),
      );
      assert.equal(fs.existsSync(path.join(tmp, 'out', 'override')), false, 'rejected override must not create output');
    }
  });
});
test('M326 strict canonical wasm allowlist rejects non-canonical wasm sources/dests/wasmUrls in plan (fail-closed)', () => {
  withTempDir('m326-allowlist-', (tmp) => {
    const isInvalidWasmUrl = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL';
    const legacy = path.join(tmp, 'layout_kernel.wasm');
    fs.writeFileSync(legacy, Buffer.alloc(1024, 0x61));
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', wasmSources: [legacy] }),
      isInvalidWasmUrl,
    );
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', wasmUrls: ['layout_kernel.wasm'] }),
      isInvalidWasmUrl,
    );
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', wasmUrls: ['sub/layout_kernel.wasm'] }),
      isInvalidWasmUrl,
    );
    // Non-canonical array sources / destinations / wasmUrls outside the core pair.
    for (const extra of [
      { wasmSources: [path.join(tmp, 'custom.wasm')] },
      { wasmSources: [path.join(tmp, 'audit_layout_kernel.wasm')] },
      { wasmSources: [CORE_DIST], wasmUrls: ['native/kernel.wasm.br'] },
      { wasmSources: [CORE_DIST], wasmUrls: [WX_BUILD_AUDIT_CORE_WASM_PATHS.coreBr] },
      { wasmUrls: ['kernel.wasm.br'] },
      { wasmUrls: [WX_BUILD_AUDIT_CORE_WASM_PATHS.core] },
      { wasmUrls: [WX_BUILD_AUDIT_CORE_WASM_PATHS.coreBr] },
    ]) {
      assert.throws(
        () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', ...extra }),
        isInvalidWasmUrl,
        JSON.stringify(extra),
      );
    }
    // M341: retired single-value M288 compat fields fail closed as unknown wasm options.
    for (const legacyOpts of [
      { wasmSource: 'host/audit_core.wasm' },
      { wasmUrl: WX_BUILD_AUDIT_CORE_WASM_PATHS.core },
    ]) {
      assert.throws(
        () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', ...legacyOpts }),
        (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM',
        JSON.stringify(legacyOpts),
      );
    }
    assert.equal(fs.existsSync(path.join(tmp, 'out')), false, 'failed plan must not create output');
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
      probeOnly: true,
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
    const seed = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'seed-game', outDir: 'out/seed', probeOnly: true });
    const air1 = fs.readFileSync(path.join(seed.outDir, 'games', 'seed-game', 'package.bin'));
    fs.writeFileSync(a, air1);
    fs.writeFileSync(b, air1);
    const { buildInfo, gate, outDir } = buildWxPackage({
      cwd: tmp,
      ir: [a, b],
      gameId: undefined,
      outDir: 'out/multi',
      probeOnly: true,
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
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad1', probeOnly: true,
        fontAssets: [{ bytes: new Uint8Array([1]), fileName: 'x.faf1', subpackage: 'nope' }],
      }),
      isFontAssetErr,
    );
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad2', probeOnly: true,
        fontAssets: [{ bytes: new Uint8Array([1]), fileName: 'x.ttf' }],
      }),
      isFontAssetErr,
    );
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad3', probeOnly: true,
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
      probeOnly: true,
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

test('M341 probe-only mode is explicit only: probe-only build stages no audit wasm; default real build stages the canonical core', () => {
  withTempDir('m341-probe-explicit-', (tmp) => {
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe-explicit',
      probeOnly: true,
    });
    assert.equal(gate.pass, true);
    assert.equal(buildInfo.buildMode, 'probe-only');
    assert.equal(buildInfo.probeOnly, true);
    assert.equal(buildInfo.engineBundle, undefined);
    assert.equal(buildInfo.auditWasm.stageAuditWasm, false);
    assert.equal(buildInfo.auditWasm.stagingMode, 'none');
    assert.deepEqual(buildInfo.wasmFiles, [], 'explicit probe-only builds stay wasm-free by default');
    assert.equal(fs.existsSync(path.join(buildInfo.outDir, 'audit-wasm')), false);
    assert.equal(fs.existsSync(path.join(buildInfo.outDir, 'audit_layout_kernel.wasm')), false);
  });
});

test('M341 stageAuditWasm=false is rejected in real builds; probe-only builds stay wasm-free', () => {
  withTempDir('m341-optout-', (tmp) => {
    assert.throws(
      () => buildWxPackage({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        outDir: 'out/optout',
        stageAuditWasm: false,
      }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'optout')), false, 'rejected real-build opt-out must not create output');
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe',
      probeOnly: true,
    });
    assert.equal(gate.pass, true);
    assert.equal(buildInfo.buildMode, 'probe-only');
    assert.equal(gate.auditWasmPlacement.enabled, false, 'probe-only build must not force audit placement');
    assert.deepEqual(buildInfo.wasmFiles, []);
    assert.deepEqual(buildInfo.assets, []);
  });
});

test('M326/M341 audit-wasm staging mode policy: default real build always core; probe-only explicit and wasm-free unless core requested', () => {
  assert.equal(auditWasmStagingMode({}), 'core');
  assert.equal(auditWasmStagingMode({ engineBundle: true }), 'core');
  assert.equal(auditWasmStagingMode({ engineEntry: 'engine/main.mjs' }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: true }), 'core');
  assert.equal(auditWasmStagingMode({ stageAuditWasm: 'core' }), 'core');
  // Canonical audit_core.wasm(.br) sources / core overrides select core mode.
  assert.equal(auditWasmStagingMode({ wasmSources: ['host/audit_core.wasm'], engineBundle: true }), 'core');
  assert.equal(auditWasmStagingMode({ wasmSources: ['host/audit_core.wasm.br'] }), 'core');
  assert.equal(auditWasmStagingMode({ auditWasmOverrides: { core: 'x.wasm' } }), 'core');
  assert.equal(auditWasmStagingMode({ auditWasmOverrides: { coreBr: 'x.wasm.br' } }), 'core');
  // Probe-only evidence/test builds stay wasm-free unless the canonical core is explicitly requested.
  assert.equal(auditWasmStagingMode({ probeOnly: true }), 'none');
  assert.equal(auditWasmStagingMode({ probeOnly: true, stageAuditWasm: false }), 'none');
  assert.equal(auditWasmStagingMode({ probeOnly: true, stageAuditWasm: 'never' }), 'none');
  assert.equal(auditWasmStagingMode({ probeOnly: true, stageAuditWasm: true }), 'core');
  assert.equal(auditWasmStagingMode({ probeOnly: true, wasmSources: ['host/audit_core.wasm'] }), 'core');
  assert.equal(auditWasmStagingMode({ probeOnly: true, auditWasmOverrides: { core: 'x.wasm' } }), 'core');
  // Real builds reject the wasm-free opt-out: the canonical core is mandatory.
  const isInvalidWasm = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM';
  for (const opts of [
    { stageAuditWasm: false },
    { stageAuditWasm: 'never' },
    { stageAuditWasm: false, engineBundle: true },
    { stageAuditWasm: 'never', engineEntry: 'engine/main.mjs' },
  ]) {
    assert.throws(() => auditWasmStagingMode(opts), isInvalidWasm, JSON.stringify(opts));
  }
  // Build-mode conflicts and invalid probeOnly values fail closed.
  const isInvalidMode = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_BUILD_MODE';
  for (const opts of [
    { probeOnly: true, engineBundle: true },
    { probeOnly: true, engineEntry: 'engine/main.mjs' },
    { engineBundle: false },
    { probeOnly: 'yes' },
    { probeOnly: 1 },
  ]) {
    assert.throws(() => auditWasmStagingMode(opts), isInvalidMode, JSON.stringify(opts));
  }
  // Retired/unknown wasm option keys and invalid stage values fail closed.
  for (const opts of [
    { stageAuditWasm: 'legacy-two-wasm' },
    { stageAuditWasm: 'legacy' },
    { stageLegacyAuditWasm: true },
    { stageLegacyAuditWasm: false },
    { layoutWasmPath: 'x.wasm' },
    { fontWasmPath: 'x.wasm' },
    { wasmSource: 'host/custom.wasm' },
    { wasmUrl: 'kernel.wasm.br' },
    { auditWasmOverrides: { layout: 'x.wasm' } },
    { auditWasmOverrides: { font: 'x.wasm' }, engineBundle: true },
  ]) {
    assert.throws(() => auditWasmStagingMode(opts), isInvalidWasm, JSON.stringify(opts));
  }
  // Any non-canonical wasm source / destination / wasmUrl fails closed.
  const isInvalidWasmUrl = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL';
  for (const opts of [
    { wasmSources: ['host/audit_layout_kernel.wasm'] },
    { wasmSources: ['host/audit_layout_kernel.wasm', 'host/audit_font_shaper.wasm'], engineBundle: true },
    { wasmSources: ['host/custom.wasm'] },
    { wasmSources: ['host/audit_core.wasm'], wasmUrls: ['native/kernel.wasm.br'] },
    { wasmUrls: ['kernel.wasm.br'] },
    { wasmUrls: ['audit-wasm/other.wasm'] },
    { wasmUrls: ['audit-wasm/audit_core.wasm'] },
  ]) {
    assert.throws(() => auditWasmStagingMode(opts), isInvalidWasmUrl, JSON.stringify(opts));
  }
});

test('M326 strict wasm staging allowlist is enforced fail-closed in plan and CLI (exit 2, no output)', () => {
  const isInvalidWasm = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM';
  const isInvalidWasmUrl = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL';
  withTempDir('m326-strict-plan-', (tmp) => {
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        engineBundle: true,
        stageLegacyAuditWasm: true,
      }),
      isInvalidWasm,
      'plan must reject retired wasm option keys before any write',
    );
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        engineEntry: 'engine/main.mjs',
        auditWasmOverrides: { layout: 'x.wasm' },
      }),
      isInvalidWasm,
    );
    const legacy = path.join(tmp, 'layout_kernel.wasm');
    fs.writeFileSync(legacy, Buffer.alloc(1024, 0x61));
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        engineBundle: true,
        wasmSources: [legacy],
      }),
      isInvalidWasmUrl,
    );
    assert.throws(
      () => planWxBuild({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        engineBundle: true,
        wasmSources: [CORE_DIST],
        wasmUrls: ['native/kernel.wasm.br'],
      }),
      isInvalidWasmUrl,
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out')), false, 'rejected plan must not create output');
    assert.equal(fs.existsSync(path.join(tmp, 'wx-build.marker.json')), false);
  });

  // CLI: --legacy-two-wasm is no longer a known option (usage error exit 2).
  for (const argv of [
    ['--synthetic', '--game', 'audit-smoke', '--engine-bundle', '--legacy-two-wasm'],
    ['--synthetic', '--legacy-two-wasm', '--engine-entry', 'engine/main.mjs'],
    ['--synthetic', '--legacy-two-wasm'],
  ]) {
    assert.throws(() => parseBuildWxArgs(argv), /unknown option: --legacy-two-wasm/);
  }
  const streams = { stdout: { write() {} }, stderr: { write() {} } };
  assert.equal(
    runCli(['--synthetic', '--game', 'audit-smoke', '--engine-bundle', '--legacy-two-wasm'], { ...streams, cwd: os.tmpdir() }),
    2,
    'CLI must exit 2 (usage error) for the removed switch',
  );
  withTempDir('m326-strict-cli-', (tmp) => {
    assert.equal(
      runCli(['--synthetic', '--game', 'audit-smoke', '--wasm', path.join(tmp, 'layout_kernel.wasm'), '--out', 'out/cli'], { ...streams, cwd: tmp }),
      2,
      'CLI must exit 2 for a non-canonical --wasm source',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli')), false, 'rejected CLI run must not create output');
  });
});
test('M186 validateAuditCoreArtifact: real committed pair passes; fake wasm / bad ABI / br mismatch / corrupt br fail closed', () => {
  const core = fs.readFileSync(CORE_DIST);
  const br = fs.readFileSync(CORE_BR_DIST);
  const ok = validateAuditCoreArtifact(core, br);
  assert.equal(ok.profile, WX_WASM_CORE_PROFILE);
  assert.equal(WX_WASM_CORE_PROFILE, 'audit-core');
  assert.equal(ok.exportCount, CORE_DIST_EXPORT_COUNT);
  assert.equal(ok.expectedExportCount, AUDIT_CORE_V5_EXPORTS.length);
  assert.equal(ok.importCount, 0);
  assert.equal(ok.abiVersion, 5);
  assert.equal(ok.capabilities, WX_WASM_CORE_CAPABILITY_MASK);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffffffe);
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
  // A valid wasm module that is not the audit-core surface (e.g. a minimal
  // standalone module exporting one function) fails the core export contract.
  const nonCoreWasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x66, 0x6f, 0x6f, 0x00, 0x00,
    0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
  ]);
  assert.throws(
    () => validateAuditCoreArtifact(nonCoreWasm, brotliCompressSync(nonCoreWasm)),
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
      'stub core override must fail the build-time audit-core export validation',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out')), false, 'failed plan must not create output');
  });
});
