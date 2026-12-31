// M204/M234 ABI v1/v2 dual-profile tooling tests (pure Node, no Rust toolchain).
//
// M239 rebuilt both committed core artifacts against the M229 layout UST1
// side-table consumer kernel without any export-surface change (v1 112
// exports / abi 1 / 0x7e; v2 159 exports = 156 functions / abi 2 / 0xffe).
// M244 rebuilt both profiles against the M236 style kernel (gridTracks
// emission + env() safe-area support) after fixing the audit-anim-kernel
// source build (style `grid.rs` path include); export surfaces are again
// unchanged (style still 15 `air_style_*` functions in both profiles).
// M251 added the additive core ABI v3 profile (175 exports / 172 functions
// / ABI 3 / 0x1ffe) and rebuilt all three profiles; M257 rebuilt all three
// profiles against the M252 style kernel (content/counter resolution +
// always-on validation; default-off `content-info` feature not enabled in
// the core): export surfaces unchanged (v1 112 / abi 1 / 0x7e; v2 159 /
// 156 / abi 2 / 0xffe; v3 175 / 172 / abi 3 / 0x1ffe). M261 rebuilt all
// three profiles against the M258 render-plan pseudo-element slice (node
// kind 2 ::before/::after, item words 68/69, role 8, feature codes 25..28):
// export surfaces again unchanged (render-plan 43 / 52 / 55 under v1/v2/v3).
// M267 rebuilt all three profiles against the M262 render-plan S2a kernel
// (mirror reattach contract, halo semantics and feature-gated cfg(abi-v2)
// clip-shape attachment to pseudo/text/descendant items via
// WalkCtx.inherited_clip_shape): export surfaces again unchanged
// (render-plan 43 / 52 / 55 under v1/v2/v3).
// M295 rebuilt all three profiles against the current base kernels (M271
// layout text gaps justify/ellipsis/soft-hyphen, M272 style facade gap
// closure + fail-closed gridStyle alignment, after adding the
// audit-anim-kernel `contract.rs` path include for the M272 values.rs
// `crate::contract::*` lookups): export surfaces again unchanged
// (v1 112 / abi 1 / 0x7e; v2 159 / 156 / abi 2 / 0xffe; v3 178 = 175
// functions incl. the 3 content-info exports / abi 3 / 0x1ffe).
// M307 enabled `audit-anim-kernel/anim-v2` in the core `abi-v2` feature
// (inherited by `abi-v3`) and rebuilt only `dist-v2`/`dist-v3`
// deterministically: the linked `air_anim_sample` accepts flag bits 2/3
// (`ANC1`/`ANM1`) with no export or capability change; `dist/` (v1) stays
// the M295 artifact.
// M331 rebuilt only `dist-v2`/`dist-v3` deterministically against the merged
// M309 style kernel (extras-only fail-closed + facade getters, existing
// outputs only): export surfaces again unchanged (v2 159 / 156 / abi 2 /
// 0xffe; v3 178 = 175 functions / abi 3 / 0x1ffe); `dist/` (v1) stays the
// M295 artifact.
// M374 rebuilt only `dist-v2`/`dist-v3`/`dist-v4` deterministically against
// the merged M346 render-plan KG-vis visibility slice and M369 style kernel
// (W3.5 S4b StyleRecord v2 rev2 extras slots): export surfaces again
// unchanged (v2 159 / 156 / abi 2 / 0xffe; v3 178 = 175 functions / abi 3 /
// 0x1ffe; v4 196 = 193 functions / abi 4 / 0x7ffe); `dist/` (v1) stays the
// M295 artifact.
// M382 rebuilt only `dist-v2`/`dist-v3`/`dist-v4` deterministically against
// the merged M378 render-plan S2f conic/repeating/unit-context slice (render
// abi-v6 default-off in the core): export surfaces again unchanged (v2 159 /
// 156 / abi 2 / 0xffe; v3 178 = 175 functions / abi 3 / 0x1ffe; v4 196 = 193
// functions / abi 4 / 0x7ffe); `dist/` (v1) stays the M295 artifact.
// M289 enables `audit-style-kernel/content-info` inside core `abi-v3`: the 3
// `air_style_content_*` exports are a tolerated optional additive group
// (base 172 functions / 175 exports OR full trio 175 functions / 178
// exports; partial trio fails closed) with no capability-mask change.
//
// Covers the M199 §7-§8 dual-artifact compatibility window (C1):
//   - verify-wasm.mjs --abi 1|2 expected tables (v1 112 exports / abi 1 /
//     caps 0x7e; v2 159 exports = 156 functions + memory/__data_end/
//     __heap_base, abi 2, caps 0xffe bits 1..11; M234 added the two M231
//     render-plan text-shadow output exports to the v2 table)
//   - build-wasm.mjs --abi 1|2 --out-dir argument/feature mapping and
//     --verify-only profile selection (no cargo invocation here)
//   - core-gate.mjs / check-core.mjs --abi 1|2 profiles + probe asserting
//     abi/caps for the selected profile (core-gate pinned v2 table carries
//     the post-M231 156-function / 159-export surface)
//   - cross-tool table agreement with src/air-kernel-core/core-loader.mjs
//     (same post-M231 156-function pin; verify-wasm, core-gate and
//     core-loader agree on the full 159-export surface)
// The committed v1 dist artifact stays pinned at 112 / abi 1 / 0x7e.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ABI_PROFILES,
  CAP_ARENA_HANDOFF,
  EXPECTED_EXPORTS,
  EXPECTED_EXPORTS_V2,
  EXPECTED_EXPORTS_V3,
  EXPECTED_EXPORTS_V3_WITH_OPTIONAL,
  EXPECTED_EXPORT_COUNT,
  EXPECTED_EXPORT_COUNT_V2,
  EXPECTED_EXPORT_COUNT_V3,
  EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL,
  KNOWN_CAPABILITIES_V3,
  V3_OPTIONAL_EXPORT_GROUP,
  V3_OPTIONAL_EXPORT_GROUP_NAMES,
  evaluateCoreGate,
  formatReport,
  namespaceOf,
  resolveAbiProfile,
} from '../../tools/air-core-gate/core-gate.mjs';
import { parseArgs as parseGateArgs } from '../../tools/air-core-gate/check-core.mjs';
import {
  ANIM_FUNCTION_EXPORTS,
  ABI_PROFILES as VERIFY_ABI_PROFILES,
  ARENA_FUNCTION_EXPORTS,
  CAP_ANIM,
  CAP_ARENA_HANDOFF as VERIFY_CAP_ARENA_HANDOFF,
  CAP_HIT_TEST,
  CAP_RENDER_EXT,
  CAP_SVG,
  CAP_TEXT,
  EXPECTED_ABI_VERSION,
  EXPECTED_ABI_VERSION_V2,
  EXPECTED_ABI_VERSION_V3,
  EXPECTED_FUNCTION_EXPORTS,
  EXPECTED_FUNCTION_EXPORTS_V2,
  EXPECTED_FUNCTION_EXPORTS_V3,
  EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT,
  HIT_FUNCTION_EXPORTS,
  KNOWN_CAPABILITIES,
  KNOWN_CAPABILITIES_V2,
  KNOWN_CAPABILITIES_V3 as VERIFY_KNOWN_CAPABILITIES_V3,
  LAYOUT_FUNCTION_EXPORTS_V2,
  LAYOUT_FUNCTION_EXPORTS_V3,
  RENDER_FUNCTION_EXPORTS_V2,
  RENDER_FUNCTION_EXPORTS_V3,
  STYLE_CONTENT_INFO_FUNCTION_EXPORTS,
  STYLE_FUNCTION_EXPORTS_V3,
  SVG_FUNCTION_EXPORTS,
  resolveAbiProfile as resolveVerifyProfile,
  verifyCoreWasm,
} from '../../crates/audit-core/scripts/verify-wasm.mjs';
import {
  buildCargoArgs,
  parseBuildArgs,
} from '../../crates/audit-core/scripts/build-wasm.mjs';
import {
  CORE_ABI_PROFILES as LOADER_ABI_PROFILES,
  CORE_CAPABILITY_BITS_V2,
  CORE_CAPABILITY_BITS_V3,
  CORE_FUNCTION_EXPORTS,
  CORE_FUNCTION_EXPORTS_V2,
  CORE_FUNCTION_EXPORTS_V3,
  CORE_NAMESPACE_EXPORTS_V3,
  CORE_STYLE_CONTENT_INFO_EXPORTS,
  CORE_STYLE_EXPORTS_V3,
  CORE_REQUIRED_EXPORTS_V2,
  CORE_REQUIRED_EXPORTS_V3,
  resolveCoreAbiProfile,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_CAP_V2,
  CORE_CAP_V3,
  CORE_KNOWN_MASK_V2,
  CORE_KNOWN_MASK_V3,
  CORE_NAMESPACE_CAP_V2,
  CORE_NAMESPACE_CAP_V3,
  CORE_NAMESPACE_PREFIX_V2,
  CORE_NAMESPACE_PREFIX_V3,
} from '../../src/air-kernel-core/capability-router.mjs';
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const VERIFY_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const BUILD_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'build-wasm.mjs');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');
const V1_CORE_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function runNode(script, args, timeout = 60000) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
}

function v2PassingWasm(overrides = {}) {
  const exports = (overrides.exports ?? EXPECTED_EXPORTS_V2).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 2;
  const capabilities = overrides.capabilities ?? 0xffe;
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

// Synthetic 159-export module built from the verify-wasm v2 table (156
// functions + host triple), used to exercise verify-wasm / build-wasm.
function v2VerifyWasm(overrides = {}) {
  const exports = (overrides.exports ?? [
    ...EXPECTED_FUNCTION_EXPORTS_V2.map((name) => ({ name, kind: 'function' })),
    { name: 'memory', kind: 'memory' },
    { name: '__data_end', kind: 'global' },
    { name: '__heap_base', kind: 'global' },
  ]).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 2;
  const capabilities = overrides.capabilities ?? 0xffe;
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

function v3PassingWasm(overrides = {}) {
  const exports = (overrides.exports ?? EXPECTED_EXPORTS_V3).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 3;
  const capabilities = overrides.capabilities ?? 0x1ffe;
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

// Synthetic 175-export module built from the verify-wasm v3 table (172
// functions + host triple), used to exercise verify-wasm / build-wasm.
function v3VerifyWasm(overrides = {}) {
  const exports = (overrides.exports ?? [
    ...EXPECTED_FUNCTION_EXPORTS_V3.map((name) => ({ name, kind: 'function' })),
    { name: 'memory', kind: 'memory' },
    { name: '__data_end', kind: 'global' },
    { name: '__heap_base', kind: 'global' },
  ]).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 3;
  const capabilities = overrides.capabilities ?? 0x1ffe;
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

// Synthetic 178-export module = base 175 + the 3 optional content-info
// exports (M289).
function v3WithContentWasm(overrides = {}) {
  const exports = (overrides.exports ?? EXPECTED_EXPORTS_V3_WITH_OPTIONAL).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 3;
  const capabilities = overrides.capabilities ?? 0x1ffe;
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

// Synthetic 178-export verify-wasm module (175 functions + host triple).
function v3VerifyWasmWithContent(overrides = {}) {
  const exports = (overrides.exports ?? [
    ...EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.map((name) => ({ name, kind: 'function' })),
    { name: 'memory', kind: 'memory' },
    { name: '__data_end', kind: 'global' },
    { name: '__heap_base', kind: 'global' },
  ]).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 3;
  const capabilities = overrides.capabilities ?? 0x1ffe;
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

function readV1Dist() {
  assert.equal(fs.existsSync(V1_CORE_DIST), true, `committed v1 dist must exist: ${V1_CORE_DIST}`);
  return fs.readFileSync(V1_CORE_DIST);
}

// ---------------------------------------------------------------------------
// Expected tables
// ---------------------------------------------------------------------------

test('M204/M234 v2 expected tables: core-gate 156+3=159, verify-wasm 156+3=159, caps 0xffe', () => {
  assert.equal(EXPECTED_EXPORT_COUNT, 112);
  assert.equal(EXPECTED_EXPORT_COUNT_V2, 159);
  assert.equal(EXPECTED_EXPORTS_V2.length, 159);
  assert.equal(new Set(EXPECTED_EXPORTS_V2.map((e) => e.name)).size, 159);
  const counts = {};
  for (const entry of EXPECTED_EXPORTS_V2) counts[entry.namespace] = (counts[entry.namespace] ?? 0) + 1;
  assert.deepEqual(counts, {
    anim: 12,
    core: 2,
    font: 15,
    hit: 11,
    host: 3,
    layout: 40,
    render: 52,
    style: 15,
    svg: 9,
  });
  assert.equal(EXPECTED_EXPORTS_V2.filter((e) => e.kind === 'function').length, 156);
  assert.deepEqual(
    EXPECTED_EXPORTS_V2.filter((e) => e.kind !== 'function').map((e) => `${e.name}:${e.namespace}`),
    ['memory:host', '__data_end:host', '__heap_base:host'],
  );
  assert.deepEqual(ABI_PROFILES[1].capabilities, 0x7e);
  assert.deepEqual(ABI_PROFILES[2].capabilities, 0xffe);
  assert.equal(ABI_PROFILES[2].abiVersion, 2);
  assert.equal(ABI_PROFILES[2].functionCount, 156);
  assert.equal(ABI_PROFILES[2].exportCount, 159);
  assert.equal(resolveAbiProfile(1), ABI_PROFILES[1]);
  assert.equal(resolveAbiProfile(2), ABI_PROFILES[2]);
  assert.equal(resolveAbiProfile(3), ABI_PROFILES[3]);
  assert.equal(resolveAbiProfile(4), ABI_PROFILES[4]);
  assert.equal(resolveAbiProfile(5), ABI_PROFILES[5]);
  assert.equal(resolveAbiProfile(undefined), ABI_PROFILES[1]);
  assert.throws(() => resolveAbiProfile(6), /abi/);

  // verify-wasm tables
  assert.equal(EXPECTED_ABI_VERSION, 1);
  assert.equal(EXPECTED_ABI_VERSION_V2, 2);
  assert.equal(KNOWN_CAPABILITIES, 0x7e);
  assert.equal(KNOWN_CAPABILITIES_V2, 0xffe);
  assert.deepEqual(
    [CAP_TEXT, CAP_HIT_TEST, CAP_SVG, CAP_ANIM, CAP_RENDER_EXT],
    [0x80, 0x100, 0x200, 0x400, 0x800],
  );
  assert.equal(EXPECTED_FUNCTION_EXPORTS.length, 109);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V2.length, 156);
  assert.equal(LAYOUT_FUNCTION_EXPORTS_V2.length, 40);
  assert.equal(RENDER_FUNCTION_EXPORTS_V2.length, 52);
  assert.equal(HIT_FUNCTION_EXPORTS.length, 11);
  assert.equal(SVG_FUNCTION_EXPORTS.length, 9);
  assert.equal(ANIM_FUNCTION_EXPORTS.length, 12);
  assert.equal(VERIFY_ABI_PROFILES[1].exportCount, 112);
  assert.equal(VERIFY_ABI_PROFILES[2].exportCount, 159);
  assert.equal(VERIFY_ABI_PROFILES[2].functionCount, 156);
  for (const name of ['air_render_text_shadow_count', 'air_render_text_shadow_ptr']) {
    assert.ok(RENDER_FUNCTION_EXPORTS_V2.includes(name), `verify-wasm v2 render table must contain ${name}`);
    assert.ok(EXPECTED_FUNCTION_EXPORTS_V2.includes(name), `verify-wasm v2 union must contain ${name}`);
  }
  assert.equal(resolveVerifyProfile(2).abiVersion, 2);
  assert.throws(() => resolveVerifyProfile(0), /ABI profile/);

  // v1 is a strict subset of v2; the 47 added names are exactly the new
  // layout/render/hit/svg/anim exports and every new namespace is prefixed.
  const v1Names = new Set(EXPECTED_EXPORTS.map((e) => e.name));
  const v2Names = new Set(EXPECTED_EXPORTS_V2.map((e) => e.name));
  for (const name of v1Names) assert.ok(v2Names.has(name), `v2 must keep v1 export ${name}`);
  const added = [...v2Names].filter((name) => !v1Names.has(name)).sort();
  assert.equal(added.length, 47);
  for (const name of added) {
    assert.ok(
      name.startsWith('air_layout_')
        || name.startsWith('air_render_')
        || name.startsWith('air_hit_')
        || name.startsWith('air_svg_')
        || name.startsWith('air_anim_'),
      `unexpected added export ${name}`,
    );
  }
  // Same additive check against the verify-wasm 156-function v2 table.
  const verifyV1Names = new Set(EXPECTED_FUNCTION_EXPORTS);
  const verifyAdded = EXPECTED_FUNCTION_EXPORTS_V2.filter((name) => !verifyV1Names.has(name)).sort();
  assert.equal(verifyAdded.length, 47);
  assert.deepEqual(
    verifyAdded.filter((name) => name.startsWith('air_render_')),
    [
      'air_render_clip_table_height',
      'air_render_clip_table_len',
      'air_render_clip_table_ptr',
      'air_render_clip_table_width',
      'air_render_draw_item_count',
      'air_render_draw_items_ptr',
      'air_render_set_side_tables',
      'air_render_text_shadow_count',
      'air_render_text_shadow_ptr',
    ],
  );
  for (const name of HIT_FUNCTION_EXPORTS) assert.ok(name.startsWith('air_hit_'), name);
  for (const name of SVG_FUNCTION_EXPORTS) assert.ok(name.startsWith('air_svg_'), name);
  for (const name of ANIM_FUNCTION_EXPORTS) assert.ok(name.startsWith('air_anim_'), name);
});

test('M204/M234 cross-tool expected tables agree (verify-wasm = core-gate = core-loader, 159-export v2 surface)', () => {
  const sorted = (list) => [...list].sort();
  const gateFn = (exports) => sorted(exports.filter((e) => e.kind === 'function').map((e) => e.name));
  const gateHost = (exports) => sorted(exports.filter((e) => e.namespace === 'host').map((e) => e.name));

  assert.deepEqual(sorted(EXPECTED_FUNCTION_EXPORTS), sorted(CORE_FUNCTION_EXPORTS));
  assert.deepEqual(gateFn(EXPECTED_EXPORTS), sorted(CORE_FUNCTION_EXPORTS));
  assert.deepEqual(gateHost(EXPECTED_EXPORTS), ['__data_end', '__heap_base', 'memory']);

  assert.deepEqual(gateFn(EXPECTED_EXPORTS_V2), sorted(CORE_FUNCTION_EXPORTS_V2));
  assert.deepEqual(gateHost(EXPECTED_EXPORTS_V2), ['__data_end', '__heap_base', 'memory']);
  assert.equal(CORE_FUNCTION_EXPORTS_V2.length, 156);
  assert.equal(CORE_REQUIRED_EXPORTS_V2.length, 157);
  assert.equal(CORE_REQUIRED_EXPORTS_V2[156], 'memory');

  // M234: verify-wasm, core-gate and core-loader all carry the post-M231 v2
  // surface (156 functions, including the two text-shadow output exports).
  const verifyV2 = sorted(EXPECTED_FUNCTION_EXPORTS_V2);
  const pinnedV2 = sorted(CORE_FUNCTION_EXPORTS_V2);
  assert.equal(verifyV2.length, 156);
  assert.equal(pinnedV2.length, 156);
  assert.deepEqual(pinnedV2, gateFn(EXPECTED_EXPORTS_V2));
  assert.deepEqual(verifyV2, pinnedV2);
  for (const name of ['air_render_text_shadow_count', 'air_render_text_shadow_ptr']) {
    assert.ok(pinnedV2.includes(name), `core-loader v2 table must contain ${name}`);
    assert.ok(gateFn(EXPECTED_EXPORTS_V2).includes(name), `core-gate v2 table must contain ${name}`);
  }

  // Per-namespace classification agrees between core-loader lists and
  // core-gate namespaceOf for the v2 surface.
  for (const [ns, list] of Object.entries(LOADER_ABI_PROFILES[2].namespaceExports)) {
    for (const name of list) assert.equal(namespaceOf(name), ns, `${name} namespace`);
  }
  const loaderNamespaceCounts = {};
  for (const [ns, list] of Object.entries(LOADER_ABI_PROFILES[2].namespaceExports)) {
    loaderNamespaceCounts[ns] = list.length;
  }
  assert.deepEqual(loaderNamespaceCounts, {
    layout: 40,
    style: 15,
    render: 52,
    font: 15,
    hit: 11,
    svg: 9,
    anim: 12,
  });
  assert.equal(LOADER_ABI_PROFILES[2].functionExportCount, 156);
  assert.equal(LOADER_ABI_PROFILES[1].functionExportCount, 109);
  assert.equal(resolveCoreAbiProfile(2), LOADER_ABI_PROFILES[2]);

  // Capability constants agree across loader, router and verify-wasm.
  assert.equal(CORE_CAPABILITY_BITS_V2.KNOWN_MASK, 0xffe);
  assert.equal(CORE_CAP_V2.TEXT, CAP_TEXT);
  assert.equal(CORE_CAP_V2.HIT_TEST, CAP_HIT_TEST);
  assert.equal(CORE_CAP_V2.SVG, CAP_SVG);
  assert.equal(CORE_CAP_V2.ANIM, CAP_ANIM);
  assert.equal(CORE_CAP_V2.RENDER_EXT, CAP_RENDER_EXT);
  assert.equal(CORE_KNOWN_MASK_V2, 0xffe);
  assert.deepEqual(
    [CORE_NAMESPACE_CAP_V2.hit, CORE_NAMESPACE_CAP_V2.svg, CORE_NAMESPACE_CAP_V2.anim],
    [0x100, 0x200, 0x400],
  );
  assert.deepEqual(
    [CORE_NAMESPACE_PREFIX_V2.hit, CORE_NAMESPACE_PREFIX_V2.svg, CORE_NAMESPACE_PREFIX_V2.anim],
    ['air_hit_', 'air_svg_', 'air_anim_'],
  );
});

// ---------------------------------------------------------------------------
// verify-wasm
// ---------------------------------------------------------------------------

test('M204/M234 verifyCoreWasm v2 profile accepts a 159-export abi 2 / 0xffe module and rejects v1 on v2', () => {
  const v2Wasm = v2VerifyWasm();
  const v2 = verifyCoreWasm(v2Wasm, { abi: 2 });
  assert.equal(v2.abi, 2);
  assert.equal(v2.exportCount, 159);
  assert.equal(v2.functions.length, 156);
  assert.equal(v2.abiVersion, 2);
  assert.equal(v2.capabilities, 0xffe);
  assert.deepEqual(v2.exports.slice(-3), ['memory:memory', '__data_end:global', '__heap_base:global']);

  // v1 profile on the same bytes fails closed (109 vs 156 functions).
  assert.throws(() => verifyCoreWasm(v2Wasm, { abi: 1 }), /function export mismatch: expected 109, got 156/);

  // Committed v1 dist: default/abi 1 passes unchanged, abi 2 rejects it.
  const v1Dist = readV1Dist();
  const v1 = verifyCoreWasm(v1Dist, { abi: 1 });
  assert.equal(v1.abi, 1);
  assert.equal(v1.exportCount, 112);
  assert.equal(v1.functions.length, 109);
  assert.equal(v1.abiVersion, 1);
  assert.equal(v1.capabilities, 0x7e);
  assert.throws(() => verifyCoreWasm(v1Dist, { abi: 2 }), /function export mismatch: expected 156, got 109/);

  // v2 export set with v1 abi or v1 caps fails the value assertions.
  const wrongAbi = v2VerifyWasm({ abiVersion: 1 });
  assert.throws(() => verifyCoreWasm(wrongAbi, { abi: 2 }), /air_core_abi_version\(\)=1, expected 2/);
  const wrongCaps = v2VerifyWasm({ capabilities: 0x7e });
  assert.throws(() => verifyCoreWasm(wrongCaps, { abi: 2 }), /air_core_capabilities\(\)=126, expected 4094/);
});

test('M204 verify-wasm CLI --abi selects v1/v2 profile', () => {
  withTempDir('m204-verify-cli-', (dir) => {
    const v1Dist = readV1Dist();
    const okV1 = runNode(VERIFY_CLI, ['--abi', '1', V1_CORE_DIST]);
    assert.equal(okV1.status, 0, okV1.stderr);
    const v1Json = JSON.parse(okV1.stdout);
    assert.equal(v1Json.abi, 1);
    assert.equal(v1Json.exportCount, 112);
    assert.equal(v1Json.abiVersion, 1);
    assert.equal(v1Json.capabilities, 0x7e);

    // Default (no --abi) stays v1.
    const defaultV1 = runNode(VERIFY_CLI, [V1_CORE_DIST]);
    assert.equal(defaultV1.status, 0, defaultV1.stderr);
    assert.equal(JSON.parse(defaultV1.stdout).abi, 1);

    const v2Path = path.join(dir, 'audit_core.wasm');
    fs.writeFileSync(v2Path, v2VerifyWasm());
    const okV2 = runNode(VERIFY_CLI, ['--abi=2', v2Path]);
    assert.equal(okV2.status, 0, okV2.stderr);
    const v2Json = JSON.parse(okV2.stdout);
    assert.equal(v2Json.abi, 2);
    assert.equal(v2Json.exportCount, 159);
    assert.equal(v2Json.abiVersion, 2);
    assert.equal(v2Json.capabilities, 0xffe);

    const wrongProfile = runNode(VERIFY_CLI, ['--abi', '2', V1_CORE_DIST]);
    assert.equal(wrongProfile.status, 1);
    assert.match(wrongProfile.stderr, /function export mismatch/);
    const wrongV1OnV2 = runNode(VERIFY_CLI, ['--abi', '1', v2Path]);
    assert.equal(wrongV1OnV2.status, 1);
    const v3OnV1 = runNode(VERIFY_CLI, ['--abi', '3', V1_CORE_DIST]);
    assert.equal(v3OnV1.status, 1);
    assert.match(v3OnV1.stderr, /function export mismatch/);
    // M418: --abi 5 is a supported profile now (v5 surface); an unknown
    // --abi 6 fails closed as a usage error.
    const v5OnV1 = runNode(VERIFY_CLI, ['--abi', '5', V1_CORE_DIST]);
    assert.equal(v5OnV1.status, 1);
    assert.match(v5OnV1.stderr, /function export mismatch/);
    const badAbi = runNode(VERIFY_CLI, ['--abi', '6', V1_CORE_DIST]);
    assert.equal(badAbi.status, 1);
    assert.match(badAbi.stderr, /--abi/);
    assert.ok(v1Dist.length > 0);
  });
});

// ---------------------------------------------------------------------------
// build-wasm
// ---------------------------------------------------------------------------

test('M204 build-wasm args: --abi 2 selects dist-v2, --features abi-v2 and default v1 stays unchanged', () => {
  const v1 = parseBuildArgs([]);
  assert.equal(v1.abi, 1);
  assert.equal(v1.deterministic, false);
  assert.equal(v1.verifyOnly, false);
  assert.ok(v1.outDir.endsWith(path.join('crates', 'audit-core', 'dist')));

  const v2 = parseBuildArgs(['--abi', '2', '--out-dir', 'out/custom-v2', '--deterministic']);
  assert.equal(v2.abi, 2);
  assert.equal(v2.deterministic, true);
  assert.ok(v2.outDir.endsWith(path.join('out', 'custom-v2')));

  const defaultV2 = parseBuildArgs(['--abi=2']);
  assert.ok(defaultV2.outDir.endsWith(path.join('crates', 'audit-core', 'dist-v2')));
  assert.ok(defaultV2.outDir !== v1.outDir);

  const v1Args = buildCargoArgs({ abi: 1 });
  assert.equal(v1Args.includes('--features'), false);
  assert.equal(v1Args.includes('abi-v2'), false);
  assert.ok(v1Args.includes('--locked'));
  assert.ok(v1Args.includes('--offline'));

  const v2Args = buildCargoArgs({ abi: 2 });
  const featureIdx = v2Args.indexOf('--features');
  assert.ok(featureIdx >= 0);
  assert.equal(v2Args[featureIdx + 1], 'abi-v2');

  // M418: --abi 5 selects the abi-v5 / dist-v5 profile; --abi 6 fails closed.
  assert.equal(parseBuildArgs(['--abi', '5']).abi, 5);
  assert.equal(buildCargoArgs({ abi: 5 })[buildCargoArgs({ abi: 5 }).indexOf('--features') + 1], 'abi-v5');
  assert.throws(() => parseBuildArgs(['--abi', '6']), /--abi/);
  assert.throws(() => parseBuildArgs(['--deterministic', '--verify-only']), /mutually exclusive/);
  assert.throws(() => parseBuildArgs(['--out-dir']), /--out-dir/);
  assert.throws(() => parseBuildArgs(['--bogus']), /未知/);
  assert.throws(() => buildCargoArgs({ abi: 6 }), /core ABI profile/);
});

test('M204 build-wasm CLI --verify-only --abi/--out-dir verifies the right profile without cargo', () => {
  withTempDir('m204-build-verify-', (dir) => {
    fs.writeFileSync(path.join(dir, 'audit_core.wasm'), v2VerifyWasm());
    const v2Ok = runNode(BUILD_CLI, ['--verify-only', '--abi', '2', '--out-dir', dir]);
    assert.equal(v2Ok.status, 0, `${v2Ok.stdout}\n${v2Ok.stderr}`);
    const parsed = JSON.parse(v2Ok.stdout);
    assert.equal(parsed.mode, 'verify-only');
    assert.equal(parsed.abi, 2);
    assert.equal(parsed.exportCount, 159);
    assert.equal(parsed.abiVersion, 2);
    assert.equal(parsed.capabilities, 0xffe);

    const wrongProfile = runNode(BUILD_CLI, ['--verify-only', '--abi', '1', '--out-dir', dir]);
    assert.equal(wrongProfile.status, 1);
    assert.match(wrongProfile.stderr, /function export mismatch/);

    const v1Dir = path.join(dir, 'v1');
    fs.mkdirSync(v1Dir);
    fs.copyFileSync(V1_CORE_DIST, path.join(v1Dir, 'audit_core.wasm'));
    const v1Ok = runNode(BUILD_CLI, ['--verify-only', '--abi', '1', '--out-dir', v1Dir]);
    assert.equal(v1Ok.status, 0, v1Ok.stderr);
    assert.equal(JSON.parse(v1Ok.stdout).exportCount, 112);

    const missing = runNode(BUILD_CLI, ['--verify-only', '--abi', '2', '--out-dir', path.join(dir, 'missing')]);
    assert.equal(missing.status, 1);
  });
});

// ---------------------------------------------------------------------------
// core-gate / check-core
// ---------------------------------------------------------------------------

test('M204 core-gate --abi 2 profile passes the synthetic 159-export v2 module and asserts abi/caps', async () => {
  const v2Wasm = v2PassingWasm();
  const report = await evaluateCoreGate(v2Wasm, { abi: 2, probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.abiProfile, { abi: 2, abiVersion: 2, capabilities: 0xffe });
  assert.equal(report.exports.expectedCount, 159);
  assert.equal(report.exports.actualCount, 159);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.namespaces, {
    anim: { expected: 12, present: 12 },
    core: { expected: 2, present: 2 },
    font: { expected: 15, present: 15 },
    hit: { expected: 11, present: 11 },
    host: { expected: 3, present: 3 },
    layout: { expected: 40, present: 40 },
    render: { expected: 52, present: 52 },
    style: { expected: 15, present: 15 },
    svg: { expected: 9, present: 9 },
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: 2,
    capabilities: 0xffe,
    error: null,
  });

  // Default profile (abi 1) rejects the v2 module: 47 extra exports and,
  // with the probe, an abi/caps mismatch.
  const asV1 = await evaluateCoreGate(v2Wasm, { probeAbi: true });
  assert.equal(asV1.pass, false);
  assert.ok(asV1.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(asV1.exports.extra.length, 47);
  assert.equal(asV1.abiProbe.status, 'abi-mismatch');

  // v1 committed dist stays green under the default profile; --abi 2 rejects it.
  const v1Dist = readV1Dist();
  const v1Report = await evaluateCoreGate(v1Dist, { probeAbi: true });
  assert.equal(v1Report.pass, true, JSON.stringify(v1Report.failures));
  assert.equal(v1Report.exports.expectedCount, 112);
  assert.equal(v1Report.abiProbe.status, 'ok');
  const v1AsV2 = await evaluateCoreGate(v1Dist, { abi: 2 });
  assert.equal(v1AsV2.pass, false);
  assert.ok(v1AsV2.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(v1AsV2.exports.missing.length, 47);

  assert.throws(() => resolveAbiProfile(9), /abi/);
});

test('M204 core-gate v2 negatives: missing new-namespace exports, extra export, abi/caps mismatch', async () => {
  for (const omit of [
    'air_layout_glyphs_ptr',
    'air_render_draw_items_ptr',
    'air_hit_test',
    'air_svg_serialize',
    'air_anim_sample',
  ]) {
    const exports = EXPECTED_EXPORTS_V2.filter((e) => e.name !== omit);
    const wasm = v2PassingWasm({ exports });
    const report = await evaluateCoreGate(wasm, { abi: 2 });
    assert.equal(report.pass, false, `omitting ${omit} must fail`);
    assert.deepEqual(report.exports.missing, [omit]);
    assert.ok(report.failures.some((f) => f.code === 'exports-missing'));
  }

  const extra = [...EXPECTED_EXPORTS_V2, { name: 'air_core_extra_probe', kind: 'function' }];
  const extraReport = await evaluateCoreGate(v2PassingWasm({ exports: extra }), { abi: 2 });
  assert.equal(extraReport.pass, false);
  assert.deepEqual(extraReport.exports.extra, ['air_core_extra_probe']);

  const wrongCaps = await evaluateCoreGate(v2PassingWasm({ capabilities: 0x7e }), {
    abi: 2,
    probeAbi: true,
  });
  assert.equal(wrongCaps.pass, false);
  assert.equal(wrongCaps.abiProbe.status, 'abi-mismatch');
  assert.ok(wrongCaps.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));

  const wrongAbi = await evaluateCoreGate(v2PassingWasm({ abiVersion: 1 }), {
    abi: 2,
    probeAbi: true,
  });
  assert.equal(wrongAbi.pass, false);
  assert.equal(wrongAbi.abiProbe.status, 'abi-mismatch');
});

test('M204 check-core CLI --abi 2: exit codes, report profile and parseArgs', () => {
  withTempDir('m204-check-core-', (dir) => {
    const v2Path = path.join(dir, 'core_v2.wasm');
    fs.writeFileSync(v2Path, v2PassingWasm());
    const jsonOut = path.join(dir, 'report.json');
    const ok = runNode(CHECK_CORE_CLI, [v2Path, '--abi', '2', '--probe-abi', '--br-off', '--json-out', jsonOut]);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /abiProfile abi=2 abiVersion=2 capabilities=4094/);
    assert.match(ok.stdout, /exports expected=159 actual=159/);
    assert.match(ok.stdout, /abiProbe status=ok abiVersion=2 capabilities=4094/);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(report.pass, true);
    assert.deepEqual(report.abiProfile, { abi: 2, abiVersion: 2, capabilities: 0xffe });
    assert.equal(report.exports.namespaces.hit.expected, 11);

    // v1 committed dist under --abi 2 fails the gate (exit 1).
    const wrong = runNode(CHECK_CORE_CLI, [V1_CORE_DIST, '--abi', '2', '--br-off']);
    assert.equal(wrong.status, 1, `${wrong.stdout}\n${wrong.stderr}`);
    assert.match(wrong.stdout, /FAIL exports-missing/);

    // Invalid --abi is a structural error (exit 2). M439: --abi 5 is a
    // supported profile now (v5 surface); an unknown --abi 6 fails closed.
    const bad = runNode(CHECK_CORE_CLI, [v2Path, '--abi', '6']);
    assert.equal(bad.status, 2, bad.stderr);
  });

  assert.equal(parseGateArgs(['x.wasm']).abi, 1);
  assert.equal(parseGateArgs(['x.wasm', '--abi', '2']).abi, 2);
  assert.equal(parseGateArgs(['--abi=2', 'x.wasm']).abi, 2);
  assert.equal(parseGateArgs(['x.wasm', '--abi', '3']).abi, 3);
  assert.equal(parseGateArgs(['--abi=3', 'x.wasm']).abi, 3);
  assert.equal(parseGateArgs(['x.wasm', '--abi', '4']).abi, 4);
  assert.equal(parseGateArgs(['--abi=4', 'x.wasm']).abi, 4);
  assert.equal(parseGateArgs(['x.wasm', '--abi', '5']).abi, 5);
  assert.equal(parseGateArgs(['--abi=5', 'x.wasm']).abi, 5);
  assert.throws(() => parseGateArgs(['x.wasm', '--abi', '6']), /--abi/);
  assert.throws(() => parseGateArgs(['x.wasm', '--abi', '2', '--abi', '1']), /重复/);
});

// ---------------------------------------------------------------------------
// Core ABI v3 (M251): 172 functions + 3 linker = 175 exports / abi 3 / caps
// 0x1ffe (bit 12 CAP_ARENA_HANDOFF 0x1000); 16 additive handoff exports.
// ---------------------------------------------------------------------------

test('M251 v3 expected tables: core-gate 172+3=175, verify-wasm 172+3=175, caps 0x1ffe', () => {
  assert.equal(EXPECTED_EXPORT_COUNT_V3, 175);
  assert.equal(EXPECTED_EXPORTS_V3.length, 175);
  assert.equal(new Set(EXPECTED_EXPORTS_V3.map((e) => e.name)).size, 175);
  const counts = {};
  for (const entry of EXPECTED_EXPORTS_V3) counts[entry.namespace] = (counts[entry.namespace] ?? 0) + 1;
  assert.deepEqual(counts, {
    anim: 12,
    arena: 7,
    core: 2,
    font: 15,
    hit: 11,
    host: 3,
    layout: 44,
    render: 55,
    style: 17,
    svg: 9,
  });
  assert.equal(EXPECTED_EXPORTS_V3.filter((e) => e.kind === 'function').length, 172);
  assert.deepEqual(
    EXPECTED_EXPORTS_V3.filter((e) => e.kind !== 'function').map((e) => `${e.name}:${e.namespace}`),
    ['memory:host', '__data_end:host', '__heap_base:host'],
  );
  assert.equal(CAP_ARENA_HANDOFF, 0x1000);
  assert.equal(KNOWN_CAPABILITIES_V3, 0x1ffe);
  assert.deepEqual(ABI_PROFILES[3].capabilities, 0x1ffe);
  assert.deepEqual(ABI_PROFILES[3].knownCapabilities, 0x1ffe);
  assert.equal(ABI_PROFILES[3].abiVersion, 3);
  assert.equal(ABI_PROFILES[3].functionCount, 172);
  assert.equal(ABI_PROFILES[3].exportCount, 175);
  // M289: optional content-info group (all-or-nothing) -> 178 allowed.
  assert.equal(V3_OPTIONAL_EXPORT_GROUP.length, 3);
  assert.deepEqual([...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort(), [
    'air_style_content_count',
    'air_style_content_len',
    'air_style_content_ptr',
  ]);
  for (const entry of V3_OPTIONAL_EXPORT_GROUP) {
    assert.equal(entry.kind, 'function');
    assert.equal(entry.namespace, 'style');
  }
  assert.equal(EXPECTED_EXPORTS_V3_WITH_OPTIONAL.length, 178);
  assert.equal(EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL, 178);
  assert.equal(EXPECTED_EXPORTS_V3_WITH_OPTIONAL.filter((e) => e.kind === 'function').length, 175);
  assert.equal(ABI_PROFILES[3].optionalExportCount, 3);
  assert.equal(ABI_PROFILES[3].optionalExports.length, 3);
  assert.equal(ABI_PROFILES[3].exportCountWithOptional, 178);
  assert.equal(ABI_PROFILES[3].functionCountWithOptional, 175);
  assert.deepEqual(ABI_PROFILES[3].exportsWithOptional, EXPECTED_EXPORTS_V3_WITH_OPTIONAL);
  assert.equal(ABI_PROFILES[1].optionalExports.length, 0);
  assert.equal(ABI_PROFILES[2].optionalExports.length, 0);

  // verify-wasm tables
  assert.equal(EXPECTED_ABI_VERSION_V3, 3);
  assert.equal(VERIFY_KNOWN_CAPABILITIES_V3, 0x1ffe);
  assert.equal(VERIFY_CAP_ARENA_HANDOFF, 0x1000);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V3.length, 172);
  assert.equal(LAYOUT_FUNCTION_EXPORTS_V3.length, 44);
  assert.equal(STYLE_FUNCTION_EXPORTS_V3.length, 17);
  assert.equal(STYLE_CONTENT_INFO_FUNCTION_EXPORTS.length, 3);
  assert.deepEqual([...STYLE_CONTENT_INFO_FUNCTION_EXPORTS].sort(), [
    'air_style_content_count',
    'air_style_content_len',
    'air_style_content_ptr',
  ]);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.length, 175);
  assert.equal(VERIFY_ABI_PROFILES[3].optionalFunctionExports.length, 3);
  assert.equal(VERIFY_ABI_PROFILES[3].functionCountWithOptional, 175);
  assert.equal(VERIFY_ABI_PROFILES[3].exportCountWithOptional, 178);
  assert.equal(VERIFY_ABI_PROFILES[1].optionalFunctionExports.length, 0);
  assert.equal(VERIFY_ABI_PROFILES[2].optionalFunctionExports.length, 0);
  assert.equal(RENDER_FUNCTION_EXPORTS_V3.length, 55);
  assert.equal(ARENA_FUNCTION_EXPORTS.length, 7);
  assert.equal(VERIFY_ABI_PROFILES[3].exportCount, 175);
  assert.equal(VERIFY_ABI_PROFILES[3].functionCount, 172);
  assert.equal(VERIFY_ABI_PROFILES[3].abiVersion, 3);
  assert.equal(VERIFY_ABI_PROFILES[3].capabilities, 0x1ffe);
  assert.equal(resolveVerifyProfile(3).abiVersion, 3);
  assert.equal(resolveVerifyProfile(4).abiVersion, 4);
  // M418/M439/M456/M518: verify-wasm profile 5 exists (274 functions / 0x7ffffffe);
  // 6+ fails.
  assert.equal(resolveVerifyProfile(5).abiVersion, 5);
  assert.equal(VERIFY_ABI_PROFILES[5].capabilities, 0x7ffffffe);
  assert.equal(VERIFY_ABI_PROFILES[5].functionCount, 274);
  assert.equal(VERIFY_ABI_PROFILES[5].exportCount, 277);
  assert.throws(() => resolveVerifyProfile(6), /ABI profile/);

  // v3 is strictly additive over v2: 16 added names (7 arena + 4 layout +
  // 2 style + 3 render), all prefix-classified.
  const v2Names = new Set(EXPECTED_EXPORTS_V2.map((e) => e.name));
  const v3Names = new Set(EXPECTED_EXPORTS_V3.map((e) => e.name));
  for (const name of v2Names) assert.ok(v3Names.has(name), `v3 must keep v2 export ${name}`);
  const added = [...v3Names].filter((name) => !v2Names.has(name)).sort();
  assert.equal(added.length, 16);
  assert.deepEqual(
    added.filter((name) => name.startsWith('air_arena_')),
    [
      'air_arena_handoff_abi_version',
      'air_arena_segment_count',
      'air_arena_segment_desc',
      'air_arena_segment_epoch',
      'air_arena_segment_ptr',
      'air_arena_segment_release',
      'air_arena_segment_validate',
    ],
  );
  for (const name of added) {
    assert.ok(
      name.startsWith('air_arena_')
        || name.startsWith('air_layout_')
        || name.startsWith('air_style_')
        || name.startsWith('air_render_'),
      `unexpected added export ${name}`,
    );
  }
  const verifyV2Names = new Set(EXPECTED_FUNCTION_EXPORTS_V2);
  const verifyAdded = EXPECTED_FUNCTION_EXPORTS_V3.filter((name) => !verifyV2Names.has(name)).sort();
  assert.equal(verifyAdded.length, 16);
  assert.deepEqual(verifyAdded.filter((name) => name.startsWith('air_style_')), [
    'air_style_publish_segments',
    'air_style_segment_id',
  ]);
  assert.deepEqual(verifyAdded.filter((name) => name.startsWith('air_layout_')), [
    'air_layout_publish_segments',
    'air_layout_segment_id',
    'air_layout_set_side_tables_ust1_from_segment',
    'air_layout_set_tree_from_segments',
  ]);
  assert.deepEqual(verifyAdded.filter((name) => name.startsWith('air_render_')), [
    'air_render_set_side_tables_from_segment',
    'air_render_set_styles_from_segment',
    'air_render_set_tree_from_segments',
  ]);
});

test('M251/M349 cross-tool v3 expected tables agree (verify-wasm = core-gate = core-loader = router, 175-function v3 surface)', () => {
  const sorted = (list) => [...list].sort();
  const gateFn = (exports) => sorted(exports.filter((e) => e.kind === 'function').map((e) => e.name));
  const gateHost = (exports) => sorted(exports.filter((e) => e.namespace === 'host').map((e) => e.name));

  // M349: core-loader made the 3 style content-info exports REQUIRED in v3
  // (175 required functions = the core-gate v3 table with the optional group
  // present). The core-gate v3 profile still models them as an all-or-nothing
  // optional group (base 172 functions / 175 exports, +3 -> 178).
  assert.deepEqual(gateFn(EXPECTED_EXPORTS_V3_WITH_OPTIONAL), sorted(CORE_FUNCTION_EXPORTS_V3));
  assert.deepEqual(gateHost(EXPECTED_EXPORTS_V3_WITH_OPTIONAL), ['__data_end', '__heap_base', 'memory']);
  assert.equal(CORE_FUNCTION_EXPORTS_V3.length, 175);
  assert.equal(CORE_REQUIRED_EXPORTS_V3.length, 176);
  assert.equal(CORE_REQUIRED_EXPORTS_V3[175], 'memory');
  assert.deepEqual(sorted(EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT), sorted(CORE_FUNCTION_EXPORTS_V3));
  assert.deepEqual(sorted(EXPECTED_FUNCTION_EXPORTS_V3), sorted(CORE_FUNCTION_EXPORTS_V3.filter(
    (name) => !CORE_STYLE_CONTENT_INFO_EXPORTS.includes(name),
  )));

  for (const [ns, list] of Object.entries(CORE_NAMESPACE_EXPORTS_V3)) {
    for (const name of list) assert.equal(namespaceOf(name), ns, `${name} namespace`);
  }
  const loaderNamespaceCounts = {};
  for (const [ns, list] of Object.entries(LOADER_ABI_PROFILES[3].namespaceExports)) {
    loaderNamespaceCounts[ns] = list.length;
  }
  assert.deepEqual(loaderNamespaceCounts, {
    layout: 44,
    style: 20,
    render: 55,
    font: 15,
    hit: 11,
    svg: 9,
    anim: 12,
    arena: 7,
  });
  assert.equal(LOADER_ABI_PROFILES[3].functionExportCount, 175);
  assert.equal(LOADER_ABI_PROFILES[3].abiVersion, 3);
  assert.equal(CORE_STYLE_CONTENT_INFO_EXPORTS.length, 3);
  assert.equal(LOADER_ABI_PROFILES[3].optionalFunctionExports.length, 0);
  assert.equal(LOADER_ABI_PROFILES[3].optionalFunctionExportCount, 0);
  assert.equal(LOADER_ABI_PROFILES[3].functionExportCountWithOptional, 175);
  assert.equal(LOADER_ABI_PROFILES[3].functionExportsWithOptional, CORE_FUNCTION_EXPORTS_V3);
  assert.deepEqual([...CORE_STYLE_CONTENT_INFO_EXPORTS].sort(), [...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort());
  assert.deepEqual([...CORE_STYLE_CONTENT_INFO_EXPORTS].sort(), [...STYLE_CONTENT_INFO_FUNCTION_EXPORTS].sort());
  // M371 dropped the redundant router-side optional table; the content-info
  // trio is now required in the v3 surface (CORE_STYLE_EXPORTS_V3).
  assert.deepEqual(CORE_NAMESPACE_EXPORTS_V3.style, CORE_STYLE_EXPORTS_V3);
  assert.equal(CORE_STYLE_EXPORTS_V3.length, 20);
  assert.equal(resolveCoreAbiProfile(3), LOADER_ABI_PROFILES[3]);

  // Capability constants agree across loader, router and verify-wasm.
  assert.equal(CORE_CAPABILITY_BITS_V3.KNOWN_MASK, 0x1ffe);
  assert.equal(CORE_CAPABILITY_BITS_V3.ARENA_HANDOFF, 0x1000);
  assert.equal(CORE_CAP_V3.ARENA_HANDOFF, CAP_ARENA_HANDOFF);
  assert.equal(CORE_KNOWN_MASK_V3, 0x1ffe);
  assert.equal(CORE_NAMESPACE_CAP_V3.arena, 0x1000);
  assert.equal(CORE_NAMESPACE_PREFIX_V3.arena, 'air_arena_');
  // v2 shapes keep no arena namespace/prefix.
  assert.equal(CORE_NAMESPACE_CAP_V2.arena, undefined);
  assert.equal(CORE_NAMESPACE_PREFIX_V2.arena, undefined);
  assert.equal(CORE_CAP_V2.ARENA_HANDOFF, undefined);
});

test('M251 verifyCoreWasm v3 profile accepts a 175-export abi 3 / 0x1ffe module and rejects v1/v2 on v3', () => {
  const v3Wasm = v3VerifyWasm();
  const v3 = verifyCoreWasm(v3Wasm, { abi: 3 });
  assert.equal(v3.abi, 3);
  assert.equal(v3.exportCount, 175);
  assert.equal(v3.functions.length, 172);
  assert.equal(v3.functionCount, 172);
  assert.equal(v3.abiVersion, 3);
  assert.equal(v3.capabilities, 0x1ffe);
  assert.deepEqual(v3.exports.slice(-3), ['memory:memory', '__data_end:global', '__heap_base:global']);
  assert.equal(v3.optionalFunctionExports.allPresent, false);
  assert.equal(v3.optionalFunctionExports.presentCount, 0);
  assert.deepEqual(v3.optionalFunctionExports.missing, [...STYLE_CONTENT_INFO_FUNCTION_EXPORTS].sort());

  assert.throws(() => verifyCoreWasm(v3Wasm, { abi: 1 }), /function export mismatch: expected 109, got 172/);
  assert.throws(() => verifyCoreWasm(v3Wasm, { abi: 2 }), /function export mismatch: expected 156, got 172/);

  const v1Dist = readV1Dist();
  assert.throws(() => verifyCoreWasm(v1Dist, { abi: 3 }), /function export mismatch: expected 172, got 109/);

  const wrongAbi = v3VerifyWasm({ abiVersion: 2 });
  assert.throws(() => verifyCoreWasm(wrongAbi, { abi: 3 }), /air_core_abi_version\(\)=2, expected 3/);
  const wrongCaps = v3VerifyWasm({ capabilities: 0xffe });
  assert.throws(() => verifyCoreWasm(wrongCaps, { abi: 3 }), /air_core_capabilities\(\)=4094, expected 8190/);
});

test('M289 verifyCoreWasm v3 accepts 178-export content-info modules all-or-nothing and fails closed on a partial trio', () => {
  const fullWasm = v3VerifyWasmWithContent();
  const full = verifyCoreWasm(fullWasm, { abi: 3 });
  assert.equal(full.abi, 3);
  assert.equal(full.exportCount, 178);
  assert.equal(full.functions.length, 175);
  assert.equal(full.functionCount, 175);
  assert.equal(full.abiVersion, 3);
  assert.equal(full.capabilities, 0x1ffe);
  assert.equal(full.optionalFunctionExports.allPresent, true);
  assert.equal(full.optionalFunctionExports.presentCount, 3);
  assert.deepEqual(full.optionalFunctionExports.present, [...STYLE_CONTENT_INFO_FUNCTION_EXPORTS].sort());
  assert.deepEqual(full.optionalFunctionExports.missing, []);
  assert.deepEqual(full.exports.slice(-3), ['memory:memory', '__data_end:global', '__heap_base:global']);

  // Lower profiles reject the 178-export module.
  assert.throws(() => verifyCoreWasm(fullWasm, { abi: 2 }), /function export mismatch: expected 156, got 175/);
  assert.throws(() => verifyCoreWasm(fullWasm, { abi: 1 }), /function export mismatch: expected 109, got 175/);

  // Base 172-function / 175-export module stays valid under abi 3.
  assert.equal(verifyCoreWasm(v3VerifyWasm(), { abi: 3 }).exportCount, 175);

  // Partial content-info trio (1 or 2 of 3) fails closed, listing present
  // and missing names.
  for (const dropCount of [1, 2]) {
    const dropped = STYLE_CONTENT_INFO_FUNCTION_EXPORTS.slice(0, dropCount);
    const partial = v3VerifyWasmWithContent({
      exports: EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT
        .filter((name) => !dropped.includes(name))
        .map((name) => ({ name, kind: 'function' }))
        .concat([{ name: 'memory', kind: 'memory' }, { name: '__data_end', kind: 'global' }, { name: '__heap_base', kind: 'global' }]),
    });
    assert.throws(
      () => verifyCoreWasm(partial, { abi: 3 }),
      /optional function export group must be all-or-nothing: present \[.*\], missing \[.*\]/,
    );
  }

  // Explicit expectedFunctions stays exact (no implicit optional group).
  assert.throws(
    () => verifyCoreWasm(fullWasm, { abi: 3, expectedFunctions: EXPECTED_FUNCTION_EXPORTS_V3 }),
    /function export mismatch: expected 172, got 175/,
  );
  // Explicit optionalFunctionExports re-enables the group check.
  assert.equal(
    verifyCoreWasm(fullWasm, {
      abi: 3,
      expectedFunctions: EXPECTED_FUNCTION_EXPORTS_V3,
      optionalFunctionExports: STYLE_CONTENT_INFO_FUNCTION_EXPORTS,
    }).exportCount,
    178,
  );
});

test('M251 verify-wasm CLI --abi 3 selects the v3 profile', () => {
  withTempDir('m251-verify-cli-', (dir) => {
    const v3Path = path.join(dir, 'audit_core.wasm');
    fs.writeFileSync(v3Path, v3VerifyWasm());
    const okV3 = runNode(VERIFY_CLI, ['--abi=3', v3Path]);
    assert.equal(okV3.status, 0, okV3.stderr);
    const v3Json = JSON.parse(okV3.stdout);
    assert.equal(v3Json.abi, 3);
    assert.equal(v3Json.exportCount, 175);
    assert.equal(v3Json.abiVersion, 3);
    assert.equal(v3Json.capabilities, 0x1ffe);

    const wrongV2OnV3 = runNode(VERIFY_CLI, ['--abi', '2', v3Path]);
    assert.equal(wrongV2OnV3.status, 1);
    assert.match(wrongV2OnV3.stderr, /function export mismatch/);
    const wrongV3OnV1 = runNode(VERIFY_CLI, ['--abi', '3', V1_CORE_DIST]);
    assert.equal(wrongV3OnV1.status, 1);
    assert.match(wrongV3OnV1.stderr, /function export mismatch/);
    // M418: --abi 5 is a supported profile (v3 fails the v5 export surface);
    // an unknown --abi 6 fails closed as a usage error.
    const v5OnV3 = runNode(VERIFY_CLI, ['--abi', '5', v3Path]);
    assert.equal(v5OnV3.status, 1);
    assert.match(v5OnV3.stderr, /function export mismatch/);
    const badAbi = runNode(VERIFY_CLI, ['--abi', '6', v3Path]);
    assert.equal(badAbi.status, 1);
    assert.match(badAbi.stderr, /--abi/);
  });
});

test('M251 build-wasm args: --abi 3 selects dist-v3 and --features abi-v3', () => {
  const v3 = parseBuildArgs(['--abi', '3']);
  assert.equal(v3.abi, 3);
  assert.ok(v3.outDir.endsWith(path.join('crates', 'audit-core', 'dist-v3')));
  const defaultV3 = parseBuildArgs(['--abi=3', '--deterministic']);
  assert.equal(defaultV3.deterministic, true);
  assert.ok(defaultV3.outDir.endsWith(path.join('crates', 'audit-core', 'dist-v3')));
  const v1 = parseBuildArgs([]);
  const v2 = parseBuildArgs(['--abi', '2']);
  assert.notEqual(defaultV3.outDir, v1.outDir);
  assert.notEqual(defaultV3.outDir, v2.outDir);

  const v3Args = buildCargoArgs({ abi: 3 });
  const featureIdx = v3Args.indexOf('--features');
  assert.ok(featureIdx >= 0);
  assert.equal(v3Args[featureIdx + 1], 'abi-v3');
  assert.ok(v3Args.includes('--locked'));
  assert.ok(v3Args.includes('--offline'));
});

test('M251 build-wasm CLI --verify-only --abi 3 verifies the v3 profile without cargo', () => {
  withTempDir('m251-build-verify-', (dir) => {
    fs.writeFileSync(path.join(dir, 'audit_core.wasm'), v3VerifyWasm());
    const v3Ok = runNode(BUILD_CLI, ['--verify-only', '--abi', '3', '--out-dir', dir]);
    assert.equal(v3Ok.status, 0, `${v3Ok.stdout}\n${v3Ok.stderr}`);
    const parsed = JSON.parse(v3Ok.stdout);
    assert.equal(parsed.mode, 'verify-only');
    assert.equal(parsed.abi, 3);
    assert.equal(parsed.exportCount, 175);
    assert.equal(parsed.abiVersion, 3);
    assert.equal(parsed.capabilities, 0x1ffe);

    const wrongProfile = runNode(BUILD_CLI, ['--verify-only', '--abi', '2', '--out-dir', dir]);
    assert.equal(wrongProfile.status, 1);
    assert.match(wrongProfile.stderr, /function export mismatch/);
  });
});

test('M251 core-gate --abi 3 profile passes the synthetic 175-export v3 module and asserts abi/caps', async () => {
  const v3Wasm = v3PassingWasm();
  const report = await evaluateCoreGate(v3Wasm, { abi: 3, probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.abiProfile, { abi: 3, abiVersion: 3, capabilities: 0x1ffe });
  assert.equal(report.exports.expectedCount, 175);
  assert.equal(report.exports.actualCount, 175);
  assert.equal(report.exports.optionalCount, 0);
  assert.equal(report.exports.optionalGroupPresent, false);
  assert.equal(report.exports.optionalGroup.partial, false);
  assert.equal(report.exports.optionalGroup.expectedCount, 3);
  assert.equal(report.exports.optionalGroup.names.length, 3);
  assert.deepEqual(report.exports.optionalGroup.missingNames, [...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort());
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.namespaces, {
    anim: { expected: 12, present: 12 },
    arena: { expected: 7, present: 7 },
    core: { expected: 2, present: 2 },
    font: { expected: 15, present: 15 },
    hit: { expected: 11, present: 11 },
    host: { expected: 3, present: 3 },
    layout: { expected: 44, present: 44 },
    render: { expected: 55, present: 55 },
    style: { expected: 17, present: 17 },
    svg: { expected: 9, present: 9 },
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: 3,
    capabilities: 0x1ffe,
    error: null,
  });

  // Lower profiles reject the v3 module.
  const asV1 = await evaluateCoreGate(v3Wasm, { probeAbi: true });
  assert.equal(asV1.pass, false);
  assert.ok(asV1.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(asV1.exports.extra.length, 63);
  assert.equal(asV1.abiProbe.status, 'abi-mismatch');

  const asV2 = await evaluateCoreGate(v3Wasm, { abi: 2, probeAbi: true });
  assert.equal(asV2.pass, false);
  assert.ok(asV2.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(asV2.exports.extra.length, 16);
  assert.equal(asV2.abiProbe.status, 'abi-mismatch');

  // v1 committed dist stays green under v1/v2; --abi 3 rejects it (missing).
  const v1Dist = readV1Dist();
  const v1AsV3 = await evaluateCoreGate(v1Dist, { abi: 3, probeAbi: true });
  assert.equal(v1AsV3.pass, false);
  assert.ok(v1AsV3.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(v1AsV3.exports.missing.length, 63);
  assert.equal(v1AsV3.abiProbe.status, 'abi-mismatch');
});

test('M251 core-gate v3 negatives: missing added exports, extra export, abi/caps mismatch', async () => {
  for (const omit of [
    'air_arena_handoff_abi_version',
    'air_arena_segment_count',
    'air_arena_segment_desc',
    'air_arena_segment_ptr',
    'air_arena_segment_validate',
    'air_arena_segment_release',
    'air_arena_segment_epoch',
    'air_layout_publish_segments',
    'air_layout_segment_id',
    'air_layout_set_side_tables_ust1_from_segment',
    'air_layout_set_tree_from_segments',
    'air_style_publish_segments',
    'air_style_segment_id',
    'air_render_set_side_tables_from_segment',
    'air_render_set_styles_from_segment',
    'air_render_set_tree_from_segments',
  ]) {
    const exports = EXPECTED_EXPORTS_V3.filter((e) => e.name !== omit);
    const wasm = v3PassingWasm({ exports });
    const report = await evaluateCoreGate(wasm, { abi: 3 });
    assert.equal(report.pass, false, `omitting ${omit} must fail`);
    assert.deepEqual(report.exports.missing, [omit]);
    assert.ok(report.failures.some((f) => f.code === 'exports-missing'));
  }

  const extra = [...EXPECTED_EXPORTS_V3, { name: 'air_core_extra_probe', kind: 'function' }];
  const extraReport = await evaluateCoreGate(v3PassingWasm({ exports: extra }), { abi: 3 });
  assert.equal(extraReport.pass, false);
  assert.deepEqual(extraReport.exports.extra, ['air_core_extra_probe']);

  const wrongCaps = await evaluateCoreGate(v3PassingWasm({ capabilities: 0xffe }), {
    abi: 3,
    probeAbi: true,
  });
  assert.equal(wrongCaps.pass, false);
  assert.equal(wrongCaps.abiProbe.status, 'abi-mismatch');
  assert.ok(wrongCaps.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));

  const wrongAbi = await evaluateCoreGate(v3PassingWasm({ abiVersion: 2 }), {
    abi: 3,
    probeAbi: true,
  });
  assert.equal(wrongAbi.pass, false);
  assert.equal(wrongAbi.abiProbe.status, 'abi-mismatch');
});

test('M289 core-gate v3 accepts the 178-export content-info surface, reports optional presence, and rejects partial/extra', async () => {
  const fullWasm = v3WithContentWasm();
  const report = await evaluateCoreGate(fullWasm, { abi: 3, probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.checks.map((c) => `${c.name}=${c.ok}`), [
    'header=true', 'parse=true', 'imports=true', 'memory=true',
    'exports=true', 'structure=true', 'brTwin=true', 'abiProbe=true',
  ]);
  assert.equal(report.exports.expectedCount, 178);
  assert.equal(report.exports.actualCount, 178);
  assert.equal(report.exports.optionalCount, 3);
  assert.equal(report.exports.optionalGroupPresent, true);
  assert.equal(report.exports.optionalGroup.partial, false);
  assert.deepEqual(report.exports.optionalGroup.presentNames, [...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort());
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.equal(report.exports.namespaces.style.expected, 20);
  assert.equal(report.exports.namespaces.style.present, 20);
  const text = formatReport(report);
  assert.match(text, /exports expected=178 actual=178/);
  assert.match(text, /optional=3\/3 optionalPresent=true/);
  assert.match(text, /namespace style: present=20\/20/);

  // Base 175-export module still passes under the same gate profile.
  const baseReport = await evaluateCoreGate(v3PassingWasm(), { abi: 3, probeAbi: true });
  assert.equal(baseReport.pass, true, JSON.stringify(baseReport.failures));
  assert.equal(baseReport.exports.expectedCount, 175);
  assert.equal(baseReport.exports.optionalCount, 0);
  assert.equal(baseReport.exports.optionalGroupPresent, false);

  // Partial trio fails closed (1 or 2 of 3 present).
  for (const dropped of [
    ['air_style_content_ptr'],
    ['air_style_content_len', 'air_style_content_ptr'],
  ]) {
    const exports = EXPECTED_EXPORTS_V3_WITH_OPTIONAL.filter((e) => !dropped.includes(e.name));
    const partial = await evaluateCoreGate(v3WithContentWasm({ exports }), { abi: 3 });
    assert.equal(partial.pass, false);
    assert.ok(partial.failures.some((f) => f.code === 'exports-optional-partial'), JSON.stringify(partial.failures));
    assert.equal(partial.exports.optionalGroup.partial, true);
    assert.equal(partial.exports.optionalGroupPresent, false);
    assert.deepEqual(partial.exports.missing, [...dropped].sort());
    assert.deepEqual(partial.exports.optionalGroup.presentNames.sort(), [
      'air_style_content_count', 'air_style_content_len', 'air_style_content_ptr',
    ].filter((n) => !dropped.includes(n)).sort());
  }

  // An extra export outside the allowed 178-name surface still fails closed.
  const extra = [...EXPECTED_EXPORTS_V3_WITH_OPTIONAL, { name: 'air_style_content_extra', kind: 'function' }];
  const extraReport = await evaluateCoreGate(v3WithContentWasm({ exports: extra }), { abi: 3 });
  assert.equal(extraReport.pass, false);
  assert.deepEqual(extraReport.exports.extra, ['air_style_content_extra']);

  // Lower profiles reject the 178-export module.
  const asV2 = await evaluateCoreGate(fullWasm, { abi: 2, probeAbi: true });
  assert.equal(asV2.pass, false);
  assert.ok(asV2.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(asV2.exports.extra.length, 19);
  assert.equal(asV2.abiProbe.status, 'abi-mismatch');

  // Custom expected list stays exact: the base 175 list rejects the 178 module.
  const customBase = EXPECTED_EXPORTS_V3.map((e) => ({ name: e.name, kind: e.kind }));
  const customReport = await evaluateCoreGate(fullWasm, { abi: 3, expected: customBase });
  assert.equal(customReport.pass, false);
  assert.deepEqual(customReport.exports.extra, [...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort());
  assert.equal(customReport.exports.optionalCount, 0);
});

test('M251 check-core CLI --abi 3: exit codes, report profile and 175-export pin', () => {
  withTempDir('m251-check-core-', (dir) => {
    const v3Path = path.join(dir, 'core_v3.wasm');
    fs.writeFileSync(v3Path, v3PassingWasm());
    const jsonOut = path.join(dir, 'report.json');
    const ok = runNode(CHECK_CORE_CLI, [v3Path, '--abi', '3', '--probe-abi', '--br-off', '--json-out', jsonOut]);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /abiProfile abi=3 abiVersion=3 capabilities=8190/);
    assert.match(ok.stdout, /exports expected=175 actual=175/);
    assert.match(ok.stdout, /abiProbe status=ok abiVersion=3 capabilities=8190/);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(report.pass, true);
    assert.deepEqual(report.abiProfile, { abi: 3, abiVersion: 3, capabilities: 0x1ffe });
    assert.equal(report.exports.namespaces.arena.expected, 7);

    // A v2 module fails under --abi 3 (missing 16 exports).
    const v2Path = path.join(dir, 'core_v2.wasm');
    fs.writeFileSync(v2Path, v2PassingWasm());
    const v2AsV3 = runNode(CHECK_CORE_CLI, [v2Path, '--abi', '3', '--br-off']);
    assert.equal(v2AsV3.status, 1, `${v2AsV3.stdout}\n${v2AsV3.stderr}`);
    assert.match(v2AsV3.stdout, /FAIL exports-missing/);

    // The v3 module fails under --abi 2 (16 extra exports).
    const v3AsV2 = runNode(CHECK_CORE_CLI, [v3Path, '--abi', '2', '--br-off']);
    assert.equal(v3AsV2.status, 1, `${v3AsV2.stdout}\n${v3AsV2.stderr}`);
    assert.match(v3AsV2.stdout, /FAIL exports-extra/);

    // Invalid --abi is a structural error (exit 2). M439: --abi 5 is a
    // supported profile now (v5 surface); an unknown --abi 6 fails closed.
    const bad = runNode(CHECK_CORE_CLI, [v3Path, '--abi', '6']);
    assert.equal(bad.status, 2, bad.stderr);
  });
});
