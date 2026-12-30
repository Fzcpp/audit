// M367: pin test for the committed core ABI v4 artifact
// crates/audit-core/dist-v4/audit_core.wasm (+ deterministic .wasm.br twin +
// manifest), built with `build-wasm.mjs --abi 4 --deterministic` from the
// `abi-v4` Cargo feature (implies `abi-v3`, enables
// `audit-render-plan-kernel/abi-v5`, which implies render abi-v4 -> abi-v3 ->
// abi-v2):
//   196 exports = 193 functions + memory / __data_end / __heap_base,
//   0 imports, ABI version 4, capabilities 0x7ffe (bits 1..14; bit 13
//   CAP_RENDER_FILTERS_GROUPS 0x2000, bit 14 CAP_RENDER_RESOURCES 0x4000).
//   193 functions = core 2 + arena 7 + layout 44 + style 20 + render 73 +
//   font 15 + hit 11 + svg 9 + anim 12; + 3 linker = 196 exports.
//   The 3 style content-info exports are REQUIRED in the exact v4 surface
//   (no optional group), and the render namespace aggregates the 13 S2e
//   filters/groups exports (M297 render abi-v4) plus the 5 S2d
//   resources/image-item exports (M335 render abi-v5) = 73 render functions.
//   air_render_abi_version() stays 3; the v1/v2/v3 committed artifacts stay
//   byte-identical.
// M374 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M346 render-plan KG-vis visibility slice and M369 style kernel
// (W3.5 S4b StyleRecord v2 rev2 extras slots): export surface unchanged
// (196 exports / 193 functions / render 73 / style 20 / ABI 4 / 0x7ffe);
// the v1 `dist/` artifact stays untouched.
// M382 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M378 render-plan S2f conic/repeating/unit-context slice (render
// abi-v6 default-off in the core, render dist 165900 B / sha256 `f3288340…`):
// export surface unchanged (196 exports / 193 functions / render 73 /
// style 20 / ABI 4 / 0x7ffe); the v1 `dist/` artifact stays untouched.
//
// `tools/air-core-gate/core-gate.mjs` and
// `crates/audit-core/scripts/verify-wasm.mjs` pin the same 196-export v4
// surface, so the real-artifact gate evaluations below run against the
// default --abi 4 pinned table and cross-check it against the verify-wasm v4
// table.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ABI_PROFILES,
  CAP_RENDER_FILTERS_GROUPS,
  CAP_RENDER_RESOURCES,
  EXPECTED_EXPORTS_V2,
  EXPECTED_EXPORTS_V3,
  EXPECTED_EXPORTS_V4,
  EXPECTED_EXPORT_COUNT_V4,
  GATE_SCHEMA,
  KNOWN_CAPABILITIES_V4,
  evaluateCoreGate,
  formatReport,
  resolveAbiProfile,
} from '../../tools/air-core-gate/core-gate.mjs';
import { validateCoreManifest } from '../../tools/wasm-pack/core-pack.mjs';
import {
  CAP_RENDER_FILTERS_GROUPS as VERIFY_CAP_RENDER_FILTERS_GROUPS,
  CAP_RENDER_RESOURCES as VERIFY_CAP_RENDER_RESOURCES,
  EXPECTED_ABI_VERSION_V4,
  EXPECTED_FUNCTION_EXPORTS_V2,
  EXPECTED_FUNCTION_EXPORTS_V3,
  EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT,
  EXPECTED_FUNCTION_EXPORTS_V4,
  KNOWN_CAPABILITIES_V4 as VERIFY_KNOWN_CAPABILITIES_V4,
  RENDER_FUNCTION_EXPORTS_V4,
  STYLE_FUNCTION_EXPORTS_V4,
  verifyCoreWasm,
} from '../../crates/audit-core/scripts/verify-wasm.mjs';
import {
  DEFAULT_OUT_DIRS,
  buildCargoArgs,
  parseBuildArgs,
} from '../../crates/audit-core/scripts/build-wasm.mjs';
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_V4_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const CORE_V4_BR_DIST = `${CORE_V4_DIST}.br`;
const CORE_V4_MANIFEST = path.join(path.dirname(CORE_V4_DIST), 'wasm-core-pack.manifest.json');
const CORE_V3_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm');
const CORE_V2_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm');
const CORE_V1_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const VERIFY_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const BUILD_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'build-wasm.mjs');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');

const PINNED_ABI_VERSION_V4 = 4;
const PINNED_CAPABILITIES_V4 = 0x7ffe;
const PINNED_EXPORT_COUNTS_V4 = {
  anim: 12,
  arena: 7,
  core: 2,
  font: 15,
  hit: 11,
  host: 3,
  layout: 44,
  render: 73,
  style: 20,
  svg: 9,
};
// 193 function exports (verify-wasm v4 table: 175 v3-with-content + 18
// render abi-v4/abi-v5) + memory / __data_end / __heap_base = 196 exports.
const V4_EXPECTED_EXPORTS_196 = Object.freeze([
  ...EXPECTED_FUNCTION_EXPORTS_V4.map((name) => ({ name, kind: 'function' })),
  { name: 'memory', kind: 'memory' },
  { name: '__data_end', kind: 'global' },
  { name: '__heap_base', kind: 'global' },
]);
const GATE_V4_OPTIONS = Object.freeze({ abi: 4 });

// The 18 additive render exports: 13 S2e (render abi-v4, M297) + 5 S2d
// (render abi-v5, M335).
const V4_ADDED_RENDER_NAMES = Object.freeze([
  'air_render_filter_function_count',
  'air_render_filter_function_ptr',
  'air_render_filter_function_stride_floats',
  'air_render_filter_state_count',
  'air_render_filter_state_ptr',
  'air_render_filter_state_stride_floats',
  'air_render_filter_step_count',
  'air_render_filter_step_ptr',
  'air_render_filter_step_stride_floats',
  'air_render_group_count',
  'air_render_group_ptr',
  'air_render_group_stride_floats',
  'air_render_image_item_count',
  'air_render_image_item_ptr',
  'air_render_image_item_stride_floats',
  'air_render_resource_stride_u32',
  'air_render_set_blend',
  'air_render_set_resources',
]);

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function readBytes(target, label) {
  assert.equal(fs.existsSync(target), true, `${label} must exist: ${target}`);
  const bytes = fs.readFileSync(target);
  assert.ok(bytes.length > 0, `${label} must be non-empty`);
  return bytes;
}

function runNode(script, args, timeout = 60000) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
}

function v4PassingWasm(overrides = {}) {
  const exports = (overrides.exports ?? EXPECTED_EXPORTS_V4).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 4;
  const capabilities = overrides.capabilities ?? 0x7ffe;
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

function v4VerifyWasm(overrides = {}) {
  const exports = (overrides.exports ?? [
    ...EXPECTED_FUNCTION_EXPORTS_V4.map((name) => ({ name, kind: 'function' })),
    { name: 'memory', kind: 'memory' },
    { name: '__data_end', kind: 'global' },
    { name: '__heap_base', kind: 'global' },
  ]).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 4;
  const capabilities = overrides.capabilities ?? 0x7ffe;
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

test('M367 core ABI v4 dist pin: gate passes on real dist-v4 artifact (196 exports, abi 4, caps 0x7ffe) with committed brotli twin', async () => {
  const bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');
  const brBytes = readBytes(CORE_V4_BR_DIST, 'committed dist-v4 brotli twin');
  const report = await evaluateCoreGate(bytes, {
    ...GATE_V4_OPTIONS,
    inputLabel: 'audit_core.wasm',
    brMode: 'auto',
    brBytes,
    brLabel: 'audit_core.wasm.br',
    probeAbi: true,
  });

  assert.equal(report.schema, GATE_SCHEMA);
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(
    report.checks.map((c) => `${c.name}=${c.ok}`),
    [
      'header=true',
      'parse=true',
      'imports=true',
      'memory=true',
      'exports=true',
      'structure=true',
      'brTwin=true',
      'abiProbe=true',
    ],
  );
  assert.equal(report.input.label, 'audit_core.wasm');
  assert.equal(report.input.bytes, bytes.length);
  assert.equal(report.header.magicOk, true);
  assert.equal(report.header.version, 1);
  assert.equal(report.imports.count, 0);
  assert.deepEqual(report.imports.entries, []);

  assert.equal(report.memory.count, 1);
  assert.equal(report.memory.exportedCount, 1);
  assert.equal(report.memory.entries.length, 1);
  assert.equal(report.memory.entries[0].imported, false);
  assert.equal(report.memory.entries[0].memory64, false);
  assert.equal(report.memory.entries[0].shared, false);

  assert.equal(V4_EXPECTED_EXPORTS_196.length, 196);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V4.length, 193);
  assert.equal(EXPECTED_EXPORT_COUNT_V4, 196);
  assert.equal(EXPECTED_EXPORTS_V4.length, 196);
  assert.equal(EXPECTED_EXPORTS_V4.filter((e) => e.kind === 'function').length, 193);
  assert.equal(RENDER_FUNCTION_EXPORTS_V4.length, 73);
  assert.equal(STYLE_FUNCTION_EXPORTS_V4.length, 20);
  assert.deepEqual(
    EXPECTED_EXPORTS_V4.map((e) => `${e.name}:${e.kind}`).sort(),
    V4_EXPECTED_EXPORTS_196.map((e) => `${e.name}:${e.kind}`).sort(),
    'default pinned core-gate v4 table must equal the verify-wasm v4 surface',
  );
  assert.equal(report.exports.expectedCount, 196);
  assert.equal(report.exports.actualCount, 196);
  assert.equal(report.exports.uniqueActualCount, 196);
  // Exact single surface: no optional group under v4.
  assert.equal(report.exports.optionalCount, 0);
  assert.equal(report.exports.optionalGroupPresent, false);
  assert.equal(report.exports.optionalGroup.partial, false);
  assert.equal(report.exports.optionalGroup.expectedCount, 0);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.kindMismatches, []);
  assert.deepEqual(report.exports.duplicates, []);
  for (const [ns, expected] of Object.entries(PINNED_EXPORT_COUNTS_V4)) {
    assert.deepEqual(
      report.exports.namespaces[ns],
      { expected, present: expected },
      `namespace ${ns} must be fully present`,
    );
  }
  assert.deepEqual(
    Object.keys(report.exports.namespaces).sort(),
    Object.keys(PINNED_EXPORT_COUNTS_V4).sort(),
  );

  assert.deepEqual(report.abiProfile, {
    abi: 4,
    abiVersion: PINNED_ABI_VERSION_V4,
    capabilities: PINNED_CAPABILITIES_V4,
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: PINNED_ABI_VERSION_V4,
    capabilities: PINNED_CAPABILITIES_V4,
    error: null,
  });

  assert.equal(report.brTwin.mode, 'auto');
  assert.equal(report.brTwin.label, 'audit_core.wasm.br');
  assert.equal(report.brTwin.status, 'ok');
  assert.equal(report.brTwin.roundTripOk, true);
  assert.equal(report.brTwin.bytes, brBytes.length);
  assert.equal(report.brTwin.compressedBytes, brBytes.length);
  assert.equal(report.brTwin.decompressedBytes, bytes.length);
  assert.equal(report.brTwin.originalBytes, bytes.length);
  assert.ok(brBytes.length < bytes.length, 'brotli twin must be smaller than the raw wasm');
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  const text = formatReport(report);
  assert.match(text, /pass=true/);
  assert.match(text, /imports=0 memories=1/);
  assert.match(text, /exports expected=196 actual=196/);
  assert.match(text, /optional=0\/0 optionalPresent=false/);
  assert.match(text, /brTwin mode=auto status=ok/);
  assert.match(text, /abiProbe status=ok abiVersion=4 capabilities=32766/);
});

test('M367 core ABI v4 dist pin: required brotli mode passes with the committed twin and fails without it', async () => {
  const bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');
  const brBytes = readBytes(CORE_V4_BR_DIST, 'committed dist-v4 brotli twin');
  const withTwin = await evaluateCoreGate(bytes, {
    ...GATE_V4_OPTIONS,
    inputLabel: 'audit_core.wasm',
    brMode: 'required',
    brBytes,
    brLabel: 'audit_core.wasm.br',
    probeAbi: true,
  });
  assert.equal(withTwin.pass, true, JSON.stringify(withTwin.failures));
  assert.equal(withTwin.brTwin.mode, 'required');
  assert.equal(withTwin.brTwin.status, 'ok');
  assert.equal(withTwin.brTwin.roundTripOk, true);

  // Mutation tooth: removing the twin bytes flips pass to false.
  const withoutTwin = await evaluateCoreGate(bytes, {
    ...GATE_V4_OPTIONS,
    inputLabel: 'audit_core.wasm',
    brMode: 'required',
    probeAbi: true,
  });
  assert.equal(withoutTwin.pass, false);
  assert.equal(withoutTwin.brTwin.status, 'missing-required');
});

test('M367 core ABI v4 dist pin: committed .wasm.br twin round-trips and matches the core-pack manifest', () => {
  const bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');
  const brBytes = readBytes(CORE_V4_BR_DIST, 'committed dist-v4 brotli twin');
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  assert.equal(fs.existsSync(CORE_V4_MANIFEST), true, `committed dist-v4 manifest must exist: ${CORE_V4_MANIFEST}`);
  const manifest = JSON.parse(fs.readFileSync(CORE_V4_MANIFEST, 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(manifest.schemaVersion, 'audit-wasm-core-pack/1');
  assert.equal(manifest.core, 'audit_core.wasm');
  assert.equal(manifest.pass, true);
  assert.equal(manifest.budgetsPass, true);
  assert.equal(manifest.fileCount, 1);
  assert.equal(manifest.files[0].input, 'audit_core.wasm');
  assert.equal(manifest.files[0].output, 'audit_core.wasm.br');
  assert.equal(manifest.files[0].roundTrip, 'ok');
  assert.equal(manifest.files[0].originalBytes, bytes.length);
  assert.equal(manifest.files[0].compressedBytes, brBytes.length);

  const check = validateCoreManifest(manifest, {
    readFile: (rel) => fs.readFileSync(path.join(path.dirname(CORE_V4_DIST), rel)),
    expectedBytes: bytes,
  });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.roundTripVerified, true);
});

test('M367 core ABI v4 dist pin: direct WebAssembly instantiation probes live namespace ABI versions and the 18 aggregated render exports', async () => {
  const bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);

  const exported = WebAssembly.Module.exports(module);
  assert.equal(exported.length, 196);
  const functionCount = exported.filter((entry) => entry.kind === 'function').length;
  assert.equal(functionCount, 193);
  const exportedNames = exported.map((entry) => entry.name);
  for (const name of [
    // v3 handoff + content-info exports stay live under v4.
    'air_arena_handoff_abi_version',
    'air_arena_segment_count',
    'air_arena_segment_desc',
    'air_arena_segment_ptr',
    'air_arena_segment_validate',
    'air_arena_segment_release',
    'air_arena_segment_epoch',
    'air_style_publish_segments',
    'air_style_segment_id',
    'air_layout_publish_segments',
    'air_layout_segment_id',
    'air_layout_set_side_tables_ust1_from_segment',
    'air_layout_set_tree_from_segments',
    'air_render_set_side_tables_from_segment',
    'air_render_set_styles_from_segment',
    'air_render_set_tree_from_segments',
    'air_style_content_count',
    'air_style_content_len',
    'air_style_content_ptr',
    // 18 aggregated render abi-v4 (S2e) + abi-v5 (S2d) exports.
    ...V4_ADDED_RENDER_NAMES,
  ]) {
    assert.ok(exportedNames.includes(name), `dist-v4 must export ${name}`);
  }

  const instance = await WebAssembly.instantiate(module, {});
  const exports = instance.exports;
  assert.equal(exports.air_core_abi_version(), 4);
  assert.equal(exports.air_core_capabilities(), 0x7ffe);

  // Namespace ABI versions are independent of the core ABI version.
  assert.equal(exports.air_layout_abi_version(), 2);
  assert.equal(exports.air_style_abi_version(), 1);
  assert.equal(exports.air_render_abi_version(), 3);
  assert.equal(exports.air_hit_abi_version(), 1);
  assert.equal(exports.air_svg_abi_version(), 1);
  assert.equal(exports.air_anim_abi_version(), 1);
  assert.equal(exports.air_arena_handoff_abi_version(), 1);

  // Render v4/v5 stride getters and fresh-session counts.
  assert.equal(exports.air_render_group_stride_floats(), 12);
  assert.equal(exports.air_render_filter_state_stride_floats(), 8);
  assert.equal(exports.air_render_filter_step_stride_floats(), 4);
  assert.equal(exports.air_render_filter_function_stride_floats(), 12);
  assert.equal(exports.air_render_resource_stride_u32(), 16);
  assert.equal(exports.air_render_image_item_stride_floats(), 12);

  const renderHandle = exports.air_render_session_new();
  assert.ok(Number.isInteger(renderHandle) && renderHandle > 0);
  assert.equal(exports.air_render_group_count(renderHandle), 0);
  assert.equal(exports.air_render_filter_state_count(renderHandle), 0);
  assert.equal(exports.air_render_filter_step_count(renderHandle), 0);
  assert.equal(exports.air_render_filter_function_count(renderHandle), 0);
  assert.equal(exports.air_render_image_item_count(renderHandle), 0);
  // Invalid handle reads return 0 / null without trapping.
  assert.equal(exports.air_render_group_count(0), 0);
  assert.equal(exports.air_render_group_ptr(0), 0);
  assert.equal(exports.air_render_image_item_count(0), 0);
  assert.equal(exports.air_render_image_item_ptr(0), 0);
  // Empty staging calls clear with status 0 and never dereference null.
  assert.equal(exports.air_render_set_blend(renderHandle, 0, 0), 0);
  assert.equal(exports.air_render_set_resources(renderHandle, 0, 0), 0);
  assert.equal(exports.air_render_session_free(renderHandle), 1);

  // Live session lifecycle through the v2/v3 namespaces still works in v4.
  for (const prefix of ['hit', 'svg', 'anim']) {
    const handle = exports[`air_${prefix}_session_new`]();
    assert.ok(Number.isInteger(handle) && handle > 0, `air_${prefix}_session_new`);
    assert.equal(exports[`air_${prefix}_session_free`](handle), 0);
  }
  const layoutHandle = exports.air_layout_session_new();
  assert.ok(Number.isInteger(layoutHandle) && layoutHandle > 0);
  exports.air_layout_session_free(layoutHandle);
  const styleHandle = exports.air_style_session_new();
  assert.ok(Number.isInteger(styleHandle) && styleHandle > 0);
  assert.equal(exports.air_style_content_count(styleHandle), 0);
  assert.equal(exports.air_style_content_len(styleHandle), 0);
  assert.equal(exports.air_style_content_ptr(styleHandle), 0);
  exports.air_style_session_free(styleHandle);
});

test('M367 core ABI v4 dist pin: verify-wasm / build-wasm --verify-only / check-core CLI agree on dist-v4', () => {
  const bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');

  const summarize = verifyCoreWasm(bytes, { abi: 4 });
  assert.equal(summarize.abi, 4);
  assert.equal(summarize.exportCount, 196);
  assert.equal(summarize.functions.length, 193);
  assert.equal(summarize.functionCount, 193);
  assert.equal(summarize.abiVersion, 4);
  assert.equal(summarize.capabilities, 0x7ffe);
  assert.equal(summarize.imports, 0);
  assert.equal(summarize.memories, 1);
  assert.equal(summarize.optionalFunctionExports.allPresent, false);
  assert.equal(summarize.optionalFunctionExports.presentCount, 0);
  assert.throws(() => verifyCoreWasm(bytes, { abi: 3 }), /function export mismatch: expected 175, got 193/);
  assert.throws(() => verifyCoreWasm(bytes, { abi: 2 }), /function export mismatch: expected 156, got 193/);
  assert.throws(() => verifyCoreWasm(bytes, { abi: 1 }), /function export mismatch: expected 109, got 193/);

  const verifyCli = runNode(VERIFY_CLI, ['--abi', '4', CORE_V4_DIST]);
  assert.equal(verifyCli.status, 0, `${verifyCli.stdout}\n${verifyCli.stderr}`);
  const verifyJson = JSON.parse(verifyCli.stdout);
  assert.equal(verifyJson.abi, 4);
  assert.equal(verifyJson.exportCount, 196);
  assert.equal(verifyJson.functions.length, 193);
  assert.equal(verifyJson.abiVersion, 4);
  assert.equal(verifyJson.capabilities, 0x7ffe);

  const buildCli = runNode(BUILD_CLI, ['--verify-only', '--abi', '4']);
  assert.equal(buildCli.status, 0, `${buildCli.stdout}\n${buildCli.stderr}`);
  const buildJson = JSON.parse(buildCli.stdout);
  assert.equal(buildJson.mode, 'verify-only');
  assert.equal(buildJson.abi, 4);
  assert.equal(buildJson.exportCount, 196);
  assert.equal(buildJson.abiVersion, 4);
  assert.equal(buildJson.capabilities, 0x7ffe);

  withTempDir('m367-core-v4-expect-', (dir) => {
    const expectPath = path.join(dir, 'expected-v4-196.json');
    fs.writeFileSync(expectPath, `${JSON.stringify({ exports: V4_EXPECTED_EXPORTS_196 })}\n`);
    const gateCli = runNode(CHECK_CORE_CLI, [
      CORE_V4_DIST, '--abi', '4', '--br-required', '--probe-abi', '--expect-file', expectPath,
    ]);
    assert.equal(gateCli.status, 0, `${gateCli.stdout}\n${gateCli.stderr}`);
    assert.match(gateCli.stdout, /abiProfile abi=4 abiVersion=4 capabilities=32766/);
    assert.match(gateCli.stdout, /exports expected=196 actual=196/);
    assert.match(gateCli.stdout, /brTwin mode=required status=ok/);
    assert.match(gateCli.stdout, /abiProbe status=ok abiVersion=4 capabilities=32766/);

    // The default pinned gate carries the exact 196-export v4 surface, so
    // dist-v4 passes --abi 4 without any --expect-file override.
    const pinnedCli = runNode(CHECK_CORE_CLI, [CORE_V4_DIST, '--abi', '4', '--br-required', '--probe-abi']);
    assert.equal(EXPECTED_EXPORT_COUNT_V4, 196);
    assert.equal(pinnedCli.status, 0, `${pinnedCli.stdout}\n${pinnedCli.stderr}`);
    assert.match(pinnedCli.stdout, /exports expected=196 actual=196/);
    assert.match(pinnedCli.stdout, /optional=0\/0 optionalPresent=false/);
    assert.match(pinnedCli.stdout, /brTwin mode=required status=ok/);
    assert.match(pinnedCli.stdout, /abiProbe status=ok abiVersion=4 capabilities=32766/);
  });
});

test('M367 v4 dist separation: v1/v2/v3 artifacts are rejected under --abi 4 and dist-v4 is rejected under --abi 3/2/1', async () => {
  const v4Bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');
  const v3Bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');
  const v2Bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  const v1Bytes = readBytes(CORE_V1_DIST, 'committed dist wasm');
  assert.notDeepEqual(v4Bytes, v3Bytes, 'v4 and v3 artifacts must be distinct builds');
  assert.notDeepEqual(v4Bytes, v2Bytes, 'v4 and v2 artifacts must be distinct builds');
  assert.notDeepEqual(v4Bytes, v1Bytes, 'v4 and v1 artifacts must be distinct builds');

  const v4 = verifyCoreWasm(v4Bytes, { abi: 4 });
  const v4FunctionNames = new Set(v4.functions);
  const v3 = verifyCoreWasm(v3Bytes, { abi: 3 });
  const v3FunctionNames = new Set(v3.functions);
  for (const name of v3FunctionNames) {
    assert.ok(v4FunctionNames.has(name), `v4 artifact must preserve v3 export ${name}`);
  }
  assert.equal(v4FunctionNames.size - v3FunctionNames.size, 18);
  assert.deepEqual(
    [...v4FunctionNames].filter((name) => !v3FunctionNames.has(name)).sort(),
    [...V4_ADDED_RENDER_NAMES].sort(),
  );

  // Lower artifacts fail --abi 4 with the 18 missing render exports.
  const v3AsV4 = await evaluateCoreGate(v3Bytes, { abi: 4, probeAbi: true });
  assert.equal(v3AsV4.pass, false);
  assert.ok(v3AsV4.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(v3AsV4.exports.missing.length, 18);
  assert.deepEqual(v3AsV4.exports.missing, [...V4_ADDED_RENDER_NAMES].sort());
  assert.equal(v3AsV4.abiProbe.status, 'abi-mismatch');

  const v2AsV4 = await evaluateCoreGate(v2Bytes, { abi: 4, probeAbi: true });
  assert.equal(v2AsV4.pass, false);
  assert.equal(v2AsV4.exports.missing.length, 18 + 19);
  assert.equal(v2AsV4.abiProbe.status, 'abi-mismatch');

  // dist-v4 fails lower profiles with the extra exports + abi mismatch.
  const v4AsV3 = await evaluateCoreGate(v4Bytes, { abi: 3, probeAbi: true });
  assert.equal(v4AsV3.pass, false);
  assert.ok(v4AsV3.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(v4AsV3.exports.extra.length, 18);
  assert.equal(v4AsV3.abiProbe.status, 'abi-mismatch');

  const v4AsV2 = await evaluateCoreGate(v4Bytes, { abi: 2, probeAbi: true });
  assert.equal(v4AsV2.pass, false);
  assert.ok(v4AsV2.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(v4AsV2.exports.extra.length, 196 - 159);
  assert.equal(v4AsV2.abiProbe.status, 'abi-mismatch');

  const v4AsV1 = await evaluateCoreGate(v4Bytes, { probeAbi: true });
  assert.equal(v4AsV1.pass, false);
  assert.ok(v4AsV1.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(v4AsV1.exports.extra.length, 196 - 112);
  assert.equal(v4AsV1.abiProbe.status, 'abi-mismatch');

  assert.throws(() => verifyCoreWasm(v3Bytes, { abi: 4 }), /function export mismatch: expected 193, got 175/);
  assert.throws(() => verifyCoreWasm(v2Bytes, { abi: 4 }), /function export mismatch: expected 193, got 156/);
  assert.throws(() => verifyCoreWasm(v1Bytes, { abi: 4 }), /function export mismatch: expected 193, got 109/);
  assert.throws(() => verifyCoreWasm(v4Bytes, { abi: 3 }), /function export mismatch: expected 175, got 193/);
  assert.throws(() => verifyCoreWasm(v4Bytes, { abi: 2 }), /function export mismatch: expected 156, got 193/);
  assert.throws(() => verifyCoreWasm(v4Bytes, { abi: 1 }), /function export mismatch: expected 109, got 193/);
});

test('M367 core ABI v4 tooling: profile tables agree across core-gate and verify-wasm, build args map --abi 4 to dist-v4 + --features abi-v4', () => {
  const sorted = (list) => [...list].sort();
  const gateFn = (exports) => sorted(exports.filter((e) => e.kind === 'function').map((e) => e.name));

  assert.equal(CAP_RENDER_FILTERS_GROUPS, 0x2000);
  assert.equal(CAP_RENDER_RESOURCES, 0x4000);
  assert.equal(KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.equal(VERIFY_CAP_RENDER_FILTERS_GROUPS, CAP_RENDER_FILTERS_GROUPS);
  assert.equal(VERIFY_CAP_RENDER_RESOURCES, CAP_RENDER_RESOURCES);
  assert.equal(VERIFY_KNOWN_CAPABILITIES_V4, KNOWN_CAPABILITIES_V4);
  assert.equal(EXPECTED_ABI_VERSION_V4, 4);
  assert.equal(ABI_PROFILES[4].abi, 4);
  assert.equal(ABI_PROFILES[4].abiVersion, 4);
  assert.equal(ABI_PROFILES[4].capabilities, 0x7ffe);
  assert.equal(ABI_PROFILES[4].knownCapabilities, 0x7ffe);
  assert.equal(ABI_PROFILES[4].functionCount, 193);
  assert.equal(ABI_PROFILES[4].exportCount, 196);
  assert.equal(ABI_PROFILES[4].optionalExports.length, 0);
  assert.equal(ABI_PROFILES[4].optionalExportCount, 0);
  assert.equal(ABI_PROFILES[4].exportCountWithOptional, 196);
  assert.equal(ABI_PROFILES[4].functionCountWithOptional, 193);
  assert.deepEqual(ABI_PROFILES[4].exportsWithOptional, EXPECTED_EXPORTS_V4);
  assert.equal(resolveAbiProfile(4), ABI_PROFILES[4]);
  // M439/M456: core ABI v5 profile exists (242 exports / 239 functions /
  // 0x3fffffe); 6+ still fails closed.
  assert.equal(resolveAbiProfile(5), ABI_PROFILES[5]);
  assert.throws(() => resolveAbiProfile(6), /abi/);

  // Cross-tool v4 table agreement.
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V4.length, 193);
  assert.deepEqual(gateFn(EXPECTED_EXPORTS_V4), sorted(EXPECTED_FUNCTION_EXPORTS_V4));
  // v3 has 175 function exports with the optional content-info trio present
  // (172 base + 3), so v4 adds exactly the 18 render abi-v4/abi-v5 names.
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V4.length - EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.length, 18);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V3.length, 172);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.length, 175);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V4.length - EXPECTED_FUNCTION_EXPORTS_V2.length, 37);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V2.length, 156);
  assert.deepEqual(
    sorted(EXPECTED_FUNCTION_EXPORTS_V4.filter((name) => !EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.includes(name))),
    sorted(V4_ADDED_RENDER_NAMES),
  );

  // build-wasm --abi 4 maps to dist-v4 and --features abi-v4.
  assert.ok(DEFAULT_OUT_DIRS[4].endsWith(path.join('crates', 'audit-core', 'dist-v4')));
  const parsed = parseBuildArgs(['--abi', '4']);
  assert.equal(parsed.abi, 4);
  assert.ok(parsed.outDir.endsWith(path.join('crates', 'audit-core', 'dist-v4')));
  const deterministic = parseBuildArgs(['--abi=4', '--deterministic']);
  assert.equal(deterministic.deterministic, true);
  assert.equal(deterministic.outDir, parsed.outDir);
  const v4Args = buildCargoArgs({ abi: 4 });
  const featureIdx = v4Args.indexOf('--features');
  assert.ok(featureIdx >= 0);
  assert.equal(v4Args[featureIdx + 1], 'abi-v4');
  assert.ok(v4Args.includes('--locked'));
  assert.ok(v4Args.includes('--offline'));
  // M418: --abi 5 selects the abi-v5 / dist-v5 profile; --abi 6 fails closed.
  assert.equal(parseBuildArgs(['--abi', '5']).abi, 5);
  assert.equal(buildCargoArgs({ abi: 5 })[buildCargoArgs({ abi: 5 }).indexOf('--features') + 1], 'abi-v5');
  assert.throws(() => parseBuildArgs(['--abi', '6']), /--abi/);
  assert.throws(() => buildCargoArgs({ abi: 6 }), /unsupported core ABI profile/);
});

test('M367 core ABI v4 tooling: synthetic v4 module passes the gate and verify-wasm; wrong abi/caps/missing/extra fail closed', async () => {
  const wasm = v4PassingWasm();
  const report = await evaluateCoreGate(wasm, { abi: 4, probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.abiProfile, { abi: 4, abiVersion: 4, capabilities: 0x7ffe });
  assert.equal(report.exports.expectedCount, 196);
  assert.equal(report.exports.actualCount, 196);
  assert.equal(report.exports.optionalCount, 0);
  assert.equal(report.exports.optionalGroupPresent, false);
  assert.deepEqual(report.exports.namespaces, {
    anim: { expected: 12, present: 12 },
    arena: { expected: 7, present: 7 },
    core: { expected: 2, present: 2 },
    font: { expected: 15, present: 15 },
    hit: { expected: 11, present: 11 },
    host: { expected: 3, present: 3 },
    layout: { expected: 44, present: 44 },
    render: { expected: 73, present: 73 },
    style: { expected: 20, present: 20 },
    svg: { expected: 9, present: 9 },
  });

  // Wrong capability mask (v3 mask) and wrong abi version fail the probe.
  const wrongCaps = await evaluateCoreGate(v4PassingWasm({ capabilities: 0x1ffe }), { abi: 4, probeAbi: true });
  assert.equal(wrongCaps.pass, false);
  assert.equal(wrongCaps.abiProbe.status, 'abi-mismatch');
  assert.ok(wrongCaps.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));

  const wrongAbi = await evaluateCoreGate(v4PassingWasm({ abiVersion: 3 }), { abi: 4, probeAbi: true });
  assert.equal(wrongAbi.pass, false);
  assert.equal(wrongAbi.abiProbe.status, 'abi-mismatch');

  // Omitting any of the 18 new render exports fails closed as missing.
  for (const omit of V4_ADDED_RENDER_NAMES) {
    const exports = EXPECTED_EXPORTS_V4.filter((e) => e.name !== omit);
    const missing = await evaluateCoreGate(v4PassingWasm({ exports }), { abi: 4 });
    assert.equal(missing.pass, false, `omitting ${omit} must fail`);
    assert.deepEqual(missing.exports.missing, [omit]);
  }

  // An extra export fails closed.
  const extra = [...EXPECTED_EXPORTS_V4, { name: 'air_core_extra_probe', kind: 'function' }];
  const extraReport = await evaluateCoreGate(v4PassingWasm({ exports: extra }), { abi: 4 });
  assert.equal(extraReport.pass, false);
  assert.deepEqual(extraReport.exports.extra, ['air_core_extra_probe']);

  // verify-wasm: synthetic 193-function v4 module passes abi 4 and rejects
  // lower profiles; dropping a style content-info export fails because v4 has
  // no optional group (the trio is required).
  const synthetic = v4VerifyWasm();
  const verified = verifyCoreWasm(synthetic, { abi: 4 });
  assert.equal(verified.abi, 4);
  assert.equal(verified.exportCount, 196);
  assert.equal(verified.functionCount, 193);
  assert.equal(verified.abiVersion, 4);
  assert.equal(verified.capabilities, 0x7ffe);
  assert.throws(() => verifyCoreWasm(synthetic, { abi: 3 }), /function export mismatch: expected 175, got 193/);
  assert.throws(() => verifyCoreWasm(synthetic, { abi: 2 }), /function export mismatch: expected 156, got 193/);
  assert.throws(() => verifyCoreWasm(synthetic, { abi: 1 }), /function export mismatch: expected 109, got 193/);

  const withoutContent = v4VerifyWasm({
    exports: [
      ...EXPECTED_FUNCTION_EXPORTS_V4
        .filter((name) => name !== 'air_style_content_ptr')
        .map((name) => ({ name, kind: 'function' })),
      { name: 'memory', kind: 'memory' },
      { name: '__data_end', kind: 'global' },
      { name: '__heap_base', kind: 'global' },
    ],
  });
  assert.throws(
    () => verifyCoreWasm(withoutContent, { abi: 4 }),
    /function export mismatch: expected 193, got 192/,
  );
});
