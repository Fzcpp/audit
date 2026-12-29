// Phase F: precompiled APR1 rule tables (.apr1) are subpackage-only; placement
// in the main package is a hard fail when the audit placement check is enabled.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  inspectWxPackageFiles,
  isPrecompiledRulesPackagePath,
} from '../../tools/wx-package-gate/package-gate.mjs';

const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};

function gateFor(files, options = {}, manifest = MANIFEST) {
  return evaluateWxPackageSizes(inspectWxPackageFiles(files, { manifest }), options);
}

function goodFiles() {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: 'audit-wasm/audit_layout_kernel.wasm', bytes: 548377 },
    { path: 'audit-wasm/audit_font_shaper.wasm', bytes: 176642 },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ];
}

test('Phase F: isPrecompiledRulesPackagePath classifies .apr1 case-insensitively', () => {
  assert.equal(isPrecompiledRulesPackagePath('rules.apr1'), true);
  assert.equal(isPrecompiledRulesPackagePath('games/audit-smoke/rules.apr1'), true);
  assert.equal(isPrecompiledRulesPackagePath('games\\audit-smoke\\RULES.APR1'), true);
  assert.equal(isPrecompiledRulesPackagePath('games/audit-smoke/keyframes.json'), false);
  assert.equal(isPrecompiledRulesPackagePath('games/audit-smoke/ui.faf1'), false);
  assert.equal(isPrecompiledRulesPackagePath('apr1'), false);
});

test('Phase F: .apr1 in the main package fails closed with PRECOMPILED_RULES_IN_MAIN_PACKAGE', () => {
  const inMain = gateFor([...goodFiles(), { path: 'rules.apr1', bytes: 512 }], { requireAuditWasm: true, auditWasmMode: 'legacy-two-wasm' });
  assert.equal(inMain.pass, false);
  assert.ok(inMain.failures.some((f) => f.code === 'PRECOMPILED_RULES_IN_MAIN_PACKAGE'));
  assert.equal(inMain.auditWasmPlacement.precompiledRulesInMain.length, 1);
  assert.equal(inMain.auditWasmPlacement.precompiledRulesInMain[0].path, 'rules.apr1');

  const nestedMain = gateFor([...goodFiles(), { path: 'fonts/sub/x.APR1', bytes: 128 }], { requireAuditWasm: true, auditWasmMode: 'legacy-two-wasm' });
  assert.equal(nestedMain.pass, false);
  assert.ok(nestedMain.failures.some((f) => f.code === 'PRECOMPILED_RULES_IN_MAIN_PACKAGE'));

  // Historical compat: without the audit placement check enabled, a stray
  // main .apr1 keeps the legacy sizing-only verdict (placement applies once
  // audit wasm is declared/required, same as FontAsset).
  const legacy = gateFor([
    { path: 'game.js', bytes: 100 },
    { path: 'rules.apr1', bytes: 512 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ]);
  assert.equal(legacy.auditWasmPlacement.enabled, false);
  assert.equal(legacy.pass, true, JSON.stringify(legacy.failures));
});

test('Phase F: .apr1 inside a game subpackage passes and is tagged subpackage', () => {
  const inSub = gateFor([
    ...goodFiles(),
    { path: 'games/audit-smoke/rules.apr1', bytes: 512 },
    { path: 'games/audit-smoke/keyframes.json', bytes: 64 },
  ], { requireAuditWasm: true, auditWasmMode: 'legacy-two-wasm' });
  assert.equal(inSub.pass, true, JSON.stringify(inSub.failures));
  assert.equal(inSub.auditWasmPlacement.precompiledRulesInMain.length, 0);
  assert.equal(inSub.auditWasmPlacement.precompiledRulesFiles.length, 1);
  assert.equal(inSub.auditWasmPlacement.precompiledRulesFiles[0].path, 'games/audit-smoke/rules.apr1');
  assert.equal(inSub.auditWasmPlacement.precompiledRulesFiles[0].ownerType, 'subpackage');
  assert.equal(inSub.auditWasmPlacement.precompiledRulesFiles[0].subpackageRoot, 'games/audit-smoke');

  const attributed = inspectWxPackageFiles([
    ...goodFiles(),
    { path: 'games/audit-smoke/rules.apr1', bytes: 512 },
  ], { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.precompiledRulesInMain.length, 0);
  assert.equal(placement.precompiledRulesFiles.length, 1);
});
