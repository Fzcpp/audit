// M26: sync wx build/loader/boot with final-form ABI (M2 layout kernel
// residuals + M4 texture manager fold) and optimize hot paths.
// Evidence layer: L1-static-host-shim / L1-file-bytes (pure Node; no DevTools).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  BOOT_PREWARM_WASM_PATHS,
  bootWxAuditEngine,
} from '../../tools/wx-build/engine-entry.mjs';
import { WX_ENTRY_AUDIT_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';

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

test('M26: stale 59-export comment is gone from wx-air-boot (37-export sync)', () => {
  assert.equal(BOOT_SRC.includes('(59 exports)'), false);
  assert.ok(BOOT_SRC.includes('37 exports'));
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

test('M26: prewarm instantiates layout+font concurrently; bootPrewarmMs is wall clock (max), stages from bootStart', async () => {
  assert.equal(BOOT_PREWARM_WASM_PATHS.layout, WX_ENTRY_AUDIT_WASM_PATHS.layout);
  const layoutExp = fakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const fontExp = fakeExports(AUDIT_FONT_SHAPER_EXPORTS);
  const started = [];
  const clock = { now: () => performance.now(), source: 'injected' };
  const host = {
    instantiate(p) {
      started.push(p);
      if (p === WX_ENTRY_AUDIT_WASM_PATHS.layout) {
        return new Promise((r) => setTimeout(() => r({ instance: { exports: layoutExp } }), 80));
      }
      if (p === WX_ENTRY_AUDIT_WASM_PATHS.font) {
        return new Promise((r) => setTimeout(() => r({ instance: { exports: fontExp } }), 5));
      }
      return Promise.reject(new Error(`unexpected ${p}`));
    },
  };
  const t0 = performance.now();
  const result = await bootWxAuditEngine({ host, clock, moduleLoadStartMs: t0, log: () => undefined });
  const wall = performance.now() - t0;
  assert.equal(result.ok, true);
  assert.deepEqual(new Set(started), new Set([WX_ENTRY_AUDIT_WASM_PATHS.layout, WX_ENTRY_AUDIT_WASM_PATHS.font]));
  // Parallel proof: bootPrewarmMs tracks the MAX stage (layout 80ms), not the
  // sequential sum/layout+font (80+5+overhead); font (5ms delay) settles long
  // before layout ends, so its from-bootStart stamp stays far below layout's.
  assert.ok(result.bootPrewarmMs >= 60, `bootPrewarmMs ${result.bootPrewarmMs}ms should cover the 80ms layout delay`);
  assert.ok(result.wasmFontMs < result.wasmLayoutMs, 'font settles before layout in parallel prewarm');
  assert.ok(result.bootPrewarmMs < result.wasmLayoutMs + result.wasmFontMs + 30, `wall ${wall.toFixed(1)}ms / boot ${result.bootPrewarmMs}ms should not be the sequential sum`);
  assert.ok(result.wasmLayoutMs >= 50, `layout stage ${result.wasmLayoutMs}ms`);
  assert.equal(result.layout.exportCount, 37);
  assert.equal(result.font.exportCount, 18);
  assert.ok(ENGINE_ENTRY_SRC.includes('Promise.all'));
});

test('M26: parallel prewarm failure precedence is deterministic (layout dominates, font still started)', async () => {
  const layoutExp = fakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const started = [];
  const host = {
    instantiate(p) {
      started.push(p);
      if (p === WX_ENTRY_AUDIT_WASM_PATHS.layout) return Promise.resolve({ instance: { exports: layoutExp } });
      return Promise.reject(new Error('font boom'));
    },
  };
  await assert.rejects(
    bootWxAuditEngine({ host, clock: { now: () => performance.now(), source: 'injected' }, log: () => undefined }),
    (e) => e.code === 'WX_ENGINE_BOOT_WASM_FONT_FAILED' && e.stage === 'wasm-font',
  );
  assert.equal(started.length, 2, 'font failure path still exercised layout concurrently');

  const started2 = [];
  await assert.rejects(
    bootWxAuditEngine({
      host: { instantiate(p) { started2.push(p); return Promise.reject(new Error('boom')); } },
      clock: { now: () => performance.now(), source: 'injected' },
      log: () => undefined,
    }),
    (e) => e.code === 'WX_ENGINE_BOOT_WASM_LAYOUT_FAILED' && e.stage === 'wasm-layout',
  );
  assert.equal(started2.length, 2, 'both stages start even when layout fails');
});
