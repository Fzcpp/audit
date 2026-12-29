// M26: sync wx build/loader/boot with final-form ABI (M2 layout kernel
// residuals + M4 texture manager fold) and optimize hot paths.
// Evidence layer: L1-static-host-shim / L1-file-bytes (pure Node; no DevTools).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  BOOT_PREWARM_PROFILES,
  BOOT_PREWARM_WASM_PATHS,
  bootWxAuditEngine,
} from '../../tools/wx-build/engine-entry.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS, WX_ENTRY_AUDIT_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAYOUT_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_DIST = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const LOADER_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-wasm-loader.mjs'), 'utf8');
const BOOT_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-air-boot.mjs'), 'utf8');
const ENGINE_ENTRY_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-entry.mjs'), 'utf8');

function distExports(p) {
  return WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(p))).map((e) => e.name);
}

function fakeExports(names) {
  const out = {};
  for (const n of names) {
    if (n === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (n.startsWith('__')) out[n] = 0;
    else if (n === 'air_core_abi_version') out[n] = () => 1;
    else if (n === 'air_core_capabilities') out[n] = () => 0x7e;
    else out[n] = () => 0;
  }
  return out;
}

test('M26: wx export profiles exactly match current committed dist after M2 (37 layout / 18 font)', () => {
  // M429 budget-only policy: no exact-byte pin — dist size is provenance only
  // (current committed layout dist is 888573 B; it legitimately drifts on
  // every Rust rebuild). The real gate is the export-profile + 0-import
  // structural assertions below; size only has to stay a valid wasm module
  // comfortably inside the official 4 MiB independent-subpackage limit
  // (src/perf-gate/core-artifact-report-validator.mjs
  // CORE_ARTIFACT_PACKAGE_LIMIT_BYTES), the same budget-only shape as
  // test/air-style-kernel/hygiene.test.mjs (< 2 MiB PoC budget there).
  const layoutBytes = fs.readFileSync(LAYOUT_DIST);
  assert.ok(layoutBytes.length > 0, 'layout dist must exist and be non-empty');
  assert.deepEqual(
    Array.from(layoutBytes.slice(0, 8)),
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    'layout dist must be a valid wasm module (magic + version 1)',
  );
  assert.ok(
    layoutBytes.length < 4 * 1024 * 1024,
    `layout dist size budget (actual ${layoutBytes.length} B; official independent-subpackage limit 4 MiB)`,
  );
  assert.deepEqual(
    WebAssembly.Module.imports(new WebAssembly.Module(layoutBytes)),
    [],
    'layout dist must stay import-free (0 imports)',
  );
  assert.deepEqual(distExports(LAYOUT_DIST).sort(), [...AUDIT_LAYOUT_KERNEL_EXPORTS].sort());
  assert.deepEqual(distExports(FONT_DIST).sort(), [...AUDIT_FONT_SHAPER_EXPORTS].sort());
  assert.equal(WASM_EXPORT_PROFILES['audit-layout-kernel'].expectedExportCount, 37);
  assert.equal(WASM_EXPORT_PROFILES['audit-font-shaper'].expectedExportCount, 18);
  // M2 added no new wasm exports (residuals are internal ABI behavior).
  assert.equal(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.length, 35);
  assert.ok(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.includes('air_layout_set_tree_flat_styles'));
  assert.ok(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.includes('air_layout_register_font_asset'));
});

test('M186: wx-air-boot pins the unified 112-export audit-core profile (stale 59-export comment gone)', () => {
  assert.equal(BOOT_SRC.includes('(59 exports)'), false);
  assert.ok(BOOT_SRC.includes('112-export'));
  assert.ok(BOOT_SRC.includes('audit-core'));
});

test('M26: loader resolveExpectedExports shares frozen profile list (no per-load copy) and stays Set-based', () => {
  assert.ok(LOADER_SRC.includes('expectedNames = WASM_EXPORT_PROFILES[profileName].requiredExports'));
  assert.ok(LOADER_SRC.includes('const seen = new Set()'));
  assert.ok(LOADER_SRC.includes('WASM_PROFILE_NAMES'));
  assert.ok(LOADER_SRC.includes('HOST_KIND_SET'));
  // behavioral: extra expectedExports merge dedupes against the profile, order stable
  const layout = fakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const ok = validateWasmExports(layout, {
    profile: 'audit-layout-kernel',
    expectedExports: ['memory', 'air_layout_abi_version'],
  });
  assert.equal(ok, layout);
  assert.throws(
    () => validateWasmExports(layout, { profile: 'audit-layout-kernel', expectedExports: ['no_such_export'] }),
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
  assert.equal(result.core.exportCount, 112);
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
