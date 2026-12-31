// M26/M223: sync wx build/loader/boot with the final-form ABI and optimize hot
// paths; the single unified audit-core profile is the only wasm profile.
// Evidence layer: L1-static-host-shim / L1-file-bytes (pure Node; no DevTools).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V5_EXPORTS,
  AUDIT_CORE_V5_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  BOOT_PREWARM_PROFILES,
  BOOT_PREWARM_WASM_PATHS,
  bootWxAuditEngine,
} from '../../tools/wx-build/engine-entry.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const LOADER_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-wasm-loader.mjs'), 'utf8');
const BOOT_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-air-boot.mjs'), 'utf8');
const ENGINE_ENTRY_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-entry.mjs'), 'utf8');

function fakeExports(names) {
  const out = {};
  for (const n of names) {
    if (n === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (n.startsWith('__')) out[n] = 0;
    else if (n === 'air_core_abi_version') out[n] = () => 5;
    else if (n === 'air_core_capabilities') out[n] = () => 0x7ffffffe;
    else out[n] = () => 0;
  }
  return out;
}

test('M26/M223/M232/M256/M386/M446: the audit-core profiles match the committed dist-v5 core (ABI v5 unified profile)', () => {
  const coreBytes = fs.readFileSync(CORE_DIST);
  assert.ok(coreBytes.length > 0, 'core dist must exist and be non-empty');
  assert.deepEqual(
    Array.from(coreBytes.slice(0, 8)),
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    'core dist must be a valid wasm module (magic + version 1)',
  );
  assert.deepEqual(
    WebAssembly.Module.imports(new WebAssembly.Module(coreBytes)),
    [],
    'core dist must stay import-free (0 imports)',
  );
  const coreModule = new WebAssembly.Module(coreBytes);
  const distEntries = WebAssembly.Module.exports(coreModule);
  const distNames = distEntries.map((e) => e.name);
  assert.equal(distNames.length, 322, 'committed dist-v5 exports 322 names');
  assert.equal(distEntries.filter((e) => e.kind === 'function').length, 321, 'committed dist-v5 exports 321 functions');
  assert.equal(distEntries.filter((e) => e.kind === 'memory').length, 1, 'committed dist-v5 exports exactly one memory');
  assert.equal(distEntries.filter((e) => e.kind === 'global').length, 0, 'committed dist-v5 exports 0 linker globals');
  assert.equal(AUDIT_CORE_EXPORTS.length, 322, 'pinned audit-core surface is 322 exports');
  for (const name of AUDIT_CORE_V5_REQUIRED_EXPORTS) assert.ok(distNames.includes(name), 'committed dist-v5 carries required export ' + name);
  for (const name of distNames) assert.ok(AUDIT_CORE_V5_EXPORTS.includes(name), 'committed dist-v5 export ' + name + ' is inside the pinned allowed surface');
  assert.deepEqual(Object.keys(WASM_EXPORT_PROFILES), ['audit-core']);
  assert.equal(WASM_EXPORT_PROFILES['audit-core'].expectedExportCount, AUDIT_CORE_EXPORTS.length);
  assert.equal(WASM_EXPORT_PROFILES['audit-core'].expectedExportCount, 322);
  assert.equal(WASM_EXPORT_PROFILES['audit-core'].requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 322);
  assert.equal(AUDIT_CORE_V5_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS.length, 322);
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_layout_set_tree_flat_styles'));
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_layout_register_font_asset'));
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_core_abi_version'));
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_core_capabilities'));
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_hit_test'));
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_anim_sample'));
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('air_svg_serialize'));
});

test('M186/M223/M232/M256: wx-air-boot pins the unified ABI v3 audit-core profile (176 required exports) and retired the standalone two-wasm mode', () => {
  assert.equal(BOOT_SRC.includes('(59 exports)'), false);
  assert.ok(BOOT_SRC.includes('ABI v3'));
  assert.ok(BOOT_SRC.includes('audit-core'));
  assert.equal(BOOT_SRC.includes('WX_AIR_LAYOUT_KERNEL_PACKAGE_PATH'), false);
  assert.equal(BOOT_SRC.includes('LAYOUT_WASM_FAILED'), false);
  assert.equal(BOOT_SRC.includes('WASM_SOURCE_CONFLICT'), false);
  assert.equal(BOOT_SRC.includes("'audit_layout_kernel.wasm'"), false);
  assert.equal(BOOT_SRC.includes("'audit-font-shaper'"), false);
  assert.equal(BOOT_SRC.includes('legacyTwoWasm'), false, 'M354 strict allowlist has no per-legacy-name rejection lists');
  assert.ok(BOOT_SRC.includes('WX_AIR_BOOT_OPTION_KEYS'), 'strict option allowlist is exported');
  assert.ok(BOOT_SRC.includes('rejectUnknownOptions'), 'unknown options fail closed');
  assert.equal(BOOT_SRC.includes('audit_layout_kernel.wasm'), false);
  assert.equal(ENGINE_ENTRY_SRC.includes('WX_ENTRY_AUDIT_WASM_PATHS'), false);
  assert.equal(ENGINE_ENTRY_SRC.includes('AUDIT_LAYOUT_KERNEL_EXPORTS'), false);
  assert.equal(ENGINE_ENTRY_SRC.includes('AUDIT_FONT_SHAPER_EXPORTS'), false);
});

test('M26: loader resolveExpectedExports shares frozen profile list (no per-load copy) and stays Set-based', () => {
  assert.ok(LOADER_SRC.includes('expectedNames = WASM_EXPORT_PROFILES[profileName].requiredExports'));
  assert.ok(LOADER_SRC.includes('const seen = new Set()'));
  assert.ok(LOADER_SRC.includes('WASM_PROFILE_NAMES'));
  assert.ok(LOADER_SRC.includes('HOST_KIND_SET'));
  // behavioral: extra expectedExports merge dedupes against the profile, order stable
  const core = fakeExports(AUDIT_CORE_EXPORTS);
  const ok = validateWasmExports(core, {
    profile: 'audit-core',
    expectedExports: ['memory', 'air_layout_abi_version'],
  });
  assert.equal(ok, core);
  assert.throws(
    () => validateWasmExports(core, { profile: 'audit-core', expectedExports: ['no_such_export'] }),
    /missing 1 expected export/,
  );
});

test('M186: prewarm instantiates the single unified core through the audit-core profile; timings measured from bootStart', async () => {
  assert.equal(BOOT_PREWARM_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(BOOT_PREWARM_PROFILES.core, 'audit-core');
  const coreExp = fakeExports(AUDIT_CORE_EXPORTS);
  const started = [];
  const clock = { now: () => performance.now(), source: 'injected' };
  const host = {
    instantiate(p) {
      started.push(p);
      if (p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core) {
        return new Promise((r) => setTimeout(() => r({ instance: { exports: coreExp } }), 40));
      }
      return Promise.reject(new Error(`unexpected ${p}`));
    },
  };
  const t0 = performance.now();
  const result = await bootWxAuditEngine({ host, clock, moduleLoadStartMs: t0, log: () => undefined });
  assert.equal(result.ok, true);
  assert.deepEqual(started, [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core], 'exactly one core instantiation');
  assert.ok(result.wasmCoreMs >= 25, `wasmCoreMs ${result.wasmCoreMs}ms should cover the 40ms delay`);
  assert.equal(typeof result.bootPrewarmMs, 'number');
  assert.ok(result.bootPrewarmMs >= result.wasmCoreMs);
  assert.equal(result.core.path, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(result.core.profile, 'audit-core');
  assert.equal(result.core.exportCount, AUDIT_CORE_EXPORTS.length);
  assert.equal(result.core.expectedExportCount, WASM_EXPORT_PROFILES['audit-core'].expectedExportCount);
  assert.equal(result.core.usedBrFallback, false);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'wasmLayoutMs'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'wasmFontMs'), false);
  assert.deepEqual(Object.keys(result.timingsMs).sort(), ['moduleLoadMs', 'wasmCoreMs']);
  assert.ok(ENGINE_ENTRY_SRC.includes('loadWxCoreWasm'));
});

test('M186: prewarm fails closed when plain+br core are missing and falls back to .wasm.br when plain fails', async () => {
  const coreExp = fakeExports(AUDIT_CORE_EXPORTS);
  const started = [];
  await assert.rejects(
    bootWxAuditEngine({
      host: { instantiate(p) { started.push(p); return Promise.reject(new Error('boom')); } },
      clock: { now: () => performance.now(), source: 'injected' },
      log: () => undefined,
    }),
    (e) => e.code === 'WX_ENGINE_BOOT_WASM_CORE_FAILED' && e.stage === 'wasm-core'
      && e.causeCode === 'WX_WASM_CORE_UNAVAILABLE'
      && e.cause && Array.isArray(e.cause.attempts) && e.cause.attempts.length === 2,
  );
  assert.deepEqual(started, [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr]);

  const startedBr = [];
  const brResult = await bootWxAuditEngine({
    host: {
      instantiate(p) {
        startedBr.push(p);
        if (p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr) return Promise.resolve({ instance: { exports: coreExp } });
        return Promise.reject(new Error('plain missing'));
      },
    },
    clock: { now: () => performance.now(), source: 'injected' },
    log: () => undefined,
  });
  assert.equal(brResult.ok, true);
  assert.equal(brResult.core.path, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
  assert.equal(brResult.core.usedBrFallback, true);
  assert.deepEqual(brResult.core.attemptedPaths, [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr]);
  assert.deepEqual(startedBr, [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr]);

  await assert.rejects(
    bootWxAuditEngine({
      host: { instantiate: () => Promise.resolve({ instance: { exports: { audit_session_new: () => 0 } } }) },
      clock: { now: () => performance.now(), source: 'injected' },
      log: () => undefined,
    }),
    (e) => e.code === 'WX_ENGINE_BOOT_WASM_CORE_FAILED' && e.causeCode === 'WX_WASM_MISSING_EXPORTS',
  );
});
