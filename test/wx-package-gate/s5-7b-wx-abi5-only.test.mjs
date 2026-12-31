// M485 (S5-7b): wx core ABI 5-only contract. The loader, build-wx staged-core
// validation and package gate admit exactly ABI 5 (dist-v5: 322 required /
// 322 allowed exports = 319 namespace functions + 2 core ABI + memory, 0
// linker globals, caps known/required 0x7ffffffe) and reject ABI 4 (synthetic
// retired ABI 4 cores, caps 0x7ffe) and older cores with typed errors. No dual
// ABI 4/5 branch, ABI 4 pin or *_V4 alias remains. L1-static-host-shim (pure
// Node mock/byte-host tests; no simulator/browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as loader from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WASM_CORE_ABI_PROFILES,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_CAPABILITY_BITS_V5,
  WX_WASM_CORE_PROFILE,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_SUPPORTED_ABI_VERSIONS,
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
  loadWxCoreWasm,
  validateWasmExports,
  verifyCoreWasmAbi,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  WxBuildError,
  auditCoreDistWasmPath,
  validateAuditCoreArtifact,
} from '../../tools/wx-build/build-wx.mjs';
import { brotliCompressSync } from 'node:zlib';
import { buildWasm, customSection, signedConstReturnBody } from '../air-core-gate/fixtures.mjs';
import {
  AUDIT_CORE_FINAL_FORM_ABI_VERSION,
  AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5,
  AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK,
  AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5,
  AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES,
  AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5,
  AUDIT_WASM_FINAL_FORM,
  AUDIT_WASM_FINAL_FORM_CORE_PROFILES,
  evaluateWxPackageSizes,
  inspectWxPackageFiles,
  resolveWasmFinalFormExpectation,
  validateWasmBrFinalForm,
  validateWasmModuleFinalForm,
} from '../../tools/wx-package-gate/package-gate.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const DIST_V5_BR = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm.br');
// In-memory synthetic retired-ABI fixtures (never written to disk): the ABI
// 5 committed dist/dist-v2/dist-v3/dist-v4 artifacts are deleted, so retired
// profile rejection is proven with synthetic modules carrying the ABI 5
// export surface with `air_core_abi_version()` returning 4/3/2/1 (or an
// ABI 4-shaped export surface missing the 119 additive v5 functions).
function syntheticRetiredCore(abiVersion, capabilities, { omitAdditive = false } = {}) {
  const names = omitAdditive
    ? AUDIT_CORE_EXPORTS.filter((n) => !loader.AUDIT_CORE_V5_ADDITIVE_EXPORTS.includes(n))
    : AUDIT_CORE_EXPORTS;
  const exports = names
    .filter((n) => n !== '__data_end' && n !== '__heap_base')
    .map((name) => ({ name, kind: name === 'memory' ? 'memory' : 'function' }));
  exports.push({ name: '__data_end', kind: 'global' }, { name: '__heap_base', kind: 'global' });
  const funcs = exports.filter((e) => e.kind === 'function');
  const bytes = buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
    extraSections: [customSection('synthetic-pad', Buffer.alloc(60000, 0x61))],
  });
  return { bytes, br: brotliCompressSync(bytes), names: exports.map((e) => e.name) };
}

const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};
const CORE_PATH = 'audit-wasm/audit_core.wasm';
const CORE_BR_PATH = 'audit-wasm/audit_core.wasm.br';

function makeBytePathHost(entries) {
  const calls = [];
  return {
    calls,
    host: {
      instantiate(packagePath, imports) {
        calls.push(packagePath);
        if (!Object.prototype.hasOwnProperty.call(entries, packagePath) || entries[packagePath] === null) {
          return Promise.reject(new Error(`missing ${packagePath}`));
        }
        return WebAssembly.instantiate(entries[packagePath], imports || {});
      },
    },
  };
}

function makeCoreExports(names, { abi, caps } = {}) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  if (abi !== undefined) out.air_core_abi_version = () => abi;
  if (caps !== undefined) out.air_core_capabilities = () => caps;
  return out;
}

function corePackageFiles(core, coreBr) {
  return [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: core.length, bytesContent: core },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ];
}

const isLoaderCode = (code) => (e) => e instanceof WxWasmLoaderError && e.code === code && e.errCode === code;

test('M485 wx loader pins and profile tables are ABI 5-only (no ABI 4 pin or alias)', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 5);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK, 0x7ffffffe);
  assert.deepEqual([...WX_WASM_CORE_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(WX_WASM_CORE_CAPABILITY_BITS_V5.STYLE_SELECTOR_QUERY, 0x2000000);
  assert.equal(WX_WASM_CORE_CAPABILITY_BITS_V5.LAYOUT_STICKY_V1, 0x1000000);

  assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.length, 319);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 322);
  assert.equal(AUDIT_CORE_EXPORTS.length, 322);
  assert.equal(new Set(AUDIT_CORE_EXPORTS).size, 322);

  assert.deepEqual(Object.keys(WASM_EXPORT_PROFILES), ['audit-core']);
  const profile = WASM_EXPORT_PROFILES[WX_WASM_CORE_PROFILE];
  assert.equal(profile.abiVersion, 5);
  assert.equal(profile.expectedExportCount, 322);
  assert.equal(profile.requiredExportCount, 322);
  assert.equal(profile.exportNames, AUDIT_CORE_EXPORTS);
  assert.equal(profile.requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES), ['5']);
  assert.equal(WASM_CORE_ABI_PROFILES[5], profile);
  assert.equal(WASM_CORE_ABI_PROFILES[4], undefined);

  for (const retired of [
    'WX_WASM_CORE_ABI_VERSION_V4',
    'WX_WASM_CORE_CAPABILITY_MASK_V4',
    'WX_WASM_CORE_CAPABILITY_BITS_V4',
    'WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V4',
    'AUDIT_CORE_V4_EXPORTS',
    'AUDIT_CORE_V4_NAMESPACE_EXPORTS',
    'AUDIT_CORE_V4_REQUIRED_EXPORTS',
    'AUDIT_CORE_V4_RENDER_ADDITIVE_EXPORTS',
    'resolveCoreAbiProfileName',
    'WX_WASM_CORE_PROFILE_FAMILY',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(loader, retired), false, `retired ABI 4 surface ${retired} must be gone`);
  }
});

test('M485 wx loader admits only ABI 5 cores and rejects ABI 4 (dist-v4) with typed errors', async () => {
  const v5Bytes = new Uint8Array(fs.readFileSync(DIST_V5));
  const v5Entries = WebAssembly.Module.exports(new WebAssembly.Module(v5Bytes));
  assert.equal(v5Entries.length, 322, 'committed dist-v5 exports 322 names');
  assert.equal(v5Entries.filter((e) => e.kind === 'function').length, 321, 'committed dist-v5 exports 321 functions');
  assert.equal(v5Entries.filter((e) => e.kind === 'memory').length, 1, 'committed dist-v5 exports exactly one memory');
  assert.equal(v5Entries.filter((e) => e.kind === 'global').length, 0, 'committed dist-v5 exports 0 linker globals');
  const host5 = makeBytePathHost({ [CORE_PATH]: v5Bytes });
  const res5 = await loadWxCoreWasm({ host: host5.host, brFallback: false });
  assert.equal(res5.coreAbiVersion, 5);
  assert.equal(res5.capabilities, 0x7ffffffe);
  assert.equal(res5.exportCount, 322);
  assert.equal(res5.profile, 'audit-core');
  assert.equal(res5.expectedExports.length, 322);

  const v4Artifact = syntheticRetiredCore(4, 0x7ffe, { omitAdditive: true });
  const host4 = makeBytePathHost({ [CORE_PATH]: v4Artifact.bytes });
  await assert.rejects(
    () => loadWxCoreWasm({ host: host4.host, brFallback: false }),
    (e) => isLoaderCode(WX_WASM_ERROR_CODES.MISSING_EXPORTS)(e) && e.missing.length === 119,
  );
  assert.deepEqual(host4.calls, [CORE_PATH], 'ABI 4 export-surface failure must not be masked by a .br retry');

  for (const abiVersion of [3, 2, 1]) {
    const { bytes } = syntheticRetiredCore(abiVersion, 0x7e, { omitAdditive: true });
    const host = makeBytePathHost({ [CORE_PATH]: bytes });
    await assert.rejects(
      () => loadWxCoreWasm({ host: host.host, brFallback: false }),
      isLoaderCode(WX_WASM_ERROR_CODES.MISSING_EXPORTS),
    );
  }

  // ABI 4 probe / caps fail closed on verifyCoreWasmAbi with CORE_ABI_INVALID.
  const v4FullMock = makeCoreExports(AUDIT_CORE_EXPORTS, { abi: 4, caps: 0x7ffe });
  assert.throws(
    () => verifyCoreWasmAbi(v4FullMock, 'abi4'),
    (e) => isLoaderCode(WX_WASM_ERROR_CODES.CORE_ABI_INVALID)(e) && e.phase === 'core-abi',
  );
  assert.throws(
    () => verifyCoreWasmAbi(makeCoreExports(AUDIT_CORE_EXPORTS, { abi: 5, caps: 0x7ffe }), 'abi5-v4caps'),
    isLoaderCode(WX_WASM_ERROR_CODES.CORE_ABI_INVALID),
  );
  assert.deepEqual(
    verifyCoreWasmAbi(makeCoreExports(AUDIT_CORE_EXPORTS, { abi: 5, caps: 0x7ffffffe }), 'abi5-ok'),
    { abiVersion: 5, capabilities: 0x7ffffffe },
  );

  // ABI 4 surface mock (205 names = 200 v4 base functions + 2 core ABI +
  // memory + 2 linker globals, missing the 119 v5 slice exports) fails
  // the ABI 5 strict profile with the 119 v5 slice exports missing.
  const v4ExportNames = WebAssembly.Module.exports(new WebAssembly.Module(v4Artifact.bytes)).map((e) => e.name);
  assert.equal(v4ExportNames.length, 205);
  const v4SurfaceMock = makeCoreExports(v4ExportNames, { abi: 4, caps: 0x7ffe });
  assert.throws(
    () => validateWasmExports(v4SurfaceMock, { profile: 'audit-core' }),
    (e) => isLoaderCode(WX_WASM_ERROR_CODES.MISSING_EXPORTS)(e) && e.missing.length === 119,
  );
});

test('M485 build-wx staged-core validation is ABI 5-only (dist-v5 passes, dist-v4 fails typed)', () => {
  const v5 = fs.readFileSync(DIST_V5);
  const v5Br = fs.readFileSync(DIST_V5_BR);
  const ok = validateAuditCoreArtifact(v5, v5Br);
  assert.equal(ok.profile, 'audit-core');
  assert.equal(ok.abiVersion, 5);
  assert.equal(ok.capabilities, 0x7ffffffe);
  assert.equal(ok.exportCount, 322);
  assert.equal(ok.expectedExportCount, 322);
  assert.equal(ok.importCount, 0);

  const { bytes: v4, br: v4Br } = syntheticRetiredCore(4, 0x7ffe);
  assert.throws(
    () => validateAuditCoreArtifact(v4, v4Br),
    (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_AUDIT_CORE_ABI',
  );
  assert.throws(
    () => validateAuditCoreArtifact(v4, v4Br, 'abi4-retired-core'),
    (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_AUDIT_CORE_ABI' && /expected 5/.test(e.message),
  );

  // The staged default core pair still resolves to dist-v5.
  assert.match(auditCoreDistWasmPath('wasm').replace(/\\/g, '/'), /crates\/audit-core\/dist-v5\/audit_core\.wasm$/);
  assert.match(auditCoreDistWasmPath('br').replace(/\\/g, '/'), /crates\/audit-core\/dist-v5\/audit_core\.wasm\.br$/);
});

test('M485 package-gate final-form contract is ABI 5-only (dist-v5 passes, dist-v4 fails typed)', () => {
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5, 0x7ffffffe);
  assert.deepEqual(Object.keys(AUDIT_WASM_FINAL_FORM_CORE_PROFILES), ['5']);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[4], undefined);
  const p5 = AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5];
  assert.equal(p5.abiVersion, 5);
  assert.equal(p5.capabilities, 0x7ffffffe);
  assert.equal(p5.requiredCapabilitiesMask, 0x7ffffffe);
  assert.equal(p5.requiredNames.length, 322);
  assert.equal(p5.allowedExports.length, 322);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.abiVersion, 5);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 322);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.abiProfiles, AUDIT_WASM_FINAL_FORM_CORE_PROFILES);

  const expectation = resolveWasmFinalFormExpectation('core');
  const v5 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectation);
  assert.equal(v5.pass, true, v5.message);
  assert.equal(v5.exportCount, 322);
  const v5Br = validateWasmBrFinalForm(fs.readFileSync(DIST_V5_BR), resolveWasmFinalFormExpectation('core-br'));
  assert.equal(v5Br.pass, true, v5Br.message);

  const v4Fixture = syntheticRetiredCore(4, 0x7ffe);
  const v4 = validateWasmModuleFinalForm(v4Fixture.bytes, expectation);
  assert.equal(v4.pass, false);
  assert.equal(v4.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  const v4Br = validateWasmBrFinalForm(v4Fixture.br, resolveWasmFinalFormExpectation('core-br'));
  assert.equal(v4Br.pass, false);
  assert.equal(v4Br.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  for (const [abiVersion, caps] of [[3, 0x1ffe], [2, 0xffe], [1, 0x7e]]) {
    const { bytes } = syntheticRetiredCore(abiVersion, caps);
    const verdict = validateWasmModuleFinalForm(bytes, expectation);
    assert.equal(verdict.pass, false);
    assert.equal(verdict.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  }

  // A probe override that widens the expectation to ABI 4 caps still fails the
  // ABI 5 core closed (0x7ffffffe carries bits outside the v4 known mask).
  const v5WithV4Caps = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), {
    requiredExports: p5.requiredExports,
    allowedExports: p5.allowedExports,
    abiVersion: 5,
    capabilities: 0x7ffe,
    requiredCapabilitiesMask: 0x711e,
  });
  assert.equal(v5WithV4Caps.pass, false);
  assert.equal(v5WithV4Caps.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_INVALID');
});

test('M485 package gate admits a dist-v5 package and rejects a dist-v4 package end-to-end', () => {
  const v5 = fs.readFileSync(DIST_V5);
  const v5Br = fs.readFileSync(DIST_V5_BR);
  const pass5 = evaluateWxPackageSizes(
    inspectWxPackageFiles(corePackageFiles(v5, v5Br), { manifest: MANIFEST }),
    { requireAuditWasm: true },
  );
  assert.equal(pass5.pass, true, JSON.stringify(pass5.failures));
  const coreCheck = pass5.auditWasmPlacement.checks.find((c) => c.logicalName === 'core');
  assert.equal(coreCheck.pass, true);
  assert.equal(coreCheck.finalForm.performed, true);
  assert.equal(coreCheck.finalForm.exportCount, 322);

  const { bytes: v4, br: v4Br } = syntheticRetiredCore(4, 0x7ffe);
  const fail4 = evaluateWxPackageSizes(
    inspectWxPackageFiles(corePackageFiles(v4, v4Br), { manifest: MANIFEST }),
    { requireAuditWasm: true },
  );
  assert.equal(fail4.pass, false);
  assert.ok(fail4.failures.some((f) => f.name === 'core' && f.code === 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH'));
  assert.ok(fail4.failures.some((f) => f.name === 'core-br' && f.code === 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH'));
});
