// M456/M518: pin test for the core ABI v5 profile (core-gate + verify-wasm
// tables) and the committed artifact crates/audit-core/dist-v5/audit_core.wasm
// (+ deterministic .wasm.br twin + manifest), built with
// `build-wasm.mjs --abi 5 --deterministic` from the unified default build
// (no audit-core Cargo features; the kernel feature closure is pinned directly
// in [dependencies], enabling `audit-render-plan-kernel/abi-v13`, which
// implies render abi-v12 -> abi-v11 -> abi-v10 -> abi-v9 -> abi-v8 -> abi-v7
// -> abi-v6 -> abi-v5 -> abi-v4 -> abi-v3 -> abi-v2, plus layout
// text-layout-v1 + sticky-v1, style selector-parse + selector-query +
// values-parse + values-parse-ext + inline-parse + inline-parse-ext, SVG
// svg-query and font atlas-plan; M545 also drops the clip-parse-box-probe
// test probe air_style_clip_parse_box_kind from the core):
//   322 exports = 321 functions + memory (linker globals __data_end / __heap_base stripped),
//   0 imports, ABI version 5, capabilities 0x7ffffffe (bits 1..30; bit 26
//   CAP_RENDER_FILTER_STEP_MATRIX 0x4000000, bit 27 CAP_RENDER_BG_CONIC
//   0x8000000, bit 28 CAP_RENDER_GROUP_BOUNDS 0x10000000, bit 29
//   CAP_STYLE_VALUES_PARSE 0x20000000, bit 30 CAP_STYLE_INLINE_PARSE
//   0x40000000).
//   321 functions = core 2 + arena 7 + layout 54 + style 101 + render 101 +
//   font 18 + hit 11 + svg 15 + anim 12; + memory = 322 exports.
//   The 119 additive v5 exports over v4 are 5 layout text-layout + 4 layout
//   sticky-v1 + 8 style selector-parse + 5 style selector-query + 11 style
//   values-parse + 9 style values-parse-ext + 24 M142 VALABI value-kernel
//   exports + 11 style inline-parse + 3 style
//   inline-parse-ext + 2 style clip-geometry-box refbox map + 28 render (4 S2f + 3 S2i Stage B +
//   2 GEOM-1 clip + 3 COMP-1 filter-matrix + 3 GEOM-2 bg-geometry + 3 COMP-1a
//   filter-step-matrix + 3 COMP-1b bg-conic + 7 COMP-1d group-bounds) + 6 SVG
//   query + 3 font atlas-plan.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ABI_PROFILES,
  CAP_LAYOUT_STICKY_V1,
  CAP_RENDER_BG_CONIC,
  CAP_RENDER_BG_GEOMETRY,
  CAP_RENDER_FILTER_MATRIX,
  CAP_RENDER_FILTER_STEP_MATRIX,
  CAP_RENDER_GROUP_BOUNDS,
  CAP_RENDER_S2F_CONTEXT,
  CAP_STYLE_INLINE_PARSE,
  CAP_STYLE_SELECTOR_QUERY,
  CAP_STYLE_VALUES_PARSE,
  EXPECTED_EXPORTS_V5,
  EXPECTED_EXPORT_COUNT_V5,
  GATE_SCHEMA,
  KNOWN_CAPABILITIES_V5,
  evaluateCoreGate,
  formatReport,
  resolveAbiProfile,
} from '../../tools/air-core-gate/core-gate.mjs';
import { validateCoreManifest } from '../../tools/wasm-pack/core-pack.mjs';
import {
  CAP_LAYOUT_STICKY_V1 as VERIFY_CAP_LAYOUT_STICKY_V1,
  CAP_RENDER_BG_CONIC as VERIFY_CAP_RENDER_BG_CONIC,
  CAP_RENDER_BG_GEOMETRY as VERIFY_CAP_RENDER_BG_GEOMETRY,
  CAP_RENDER_FILTER_MATRIX as VERIFY_CAP_RENDER_FILTER_MATRIX,
  CAP_RENDER_FILTER_STEP_MATRIX as VERIFY_CAP_RENDER_FILTER_STEP_MATRIX,
  CAP_RENDER_GROUP_BOUNDS as VERIFY_CAP_RENDER_GROUP_BOUNDS,
  CAP_RENDER_S2F_CONTEXT as VERIFY_CAP_RENDER_S2F_CONTEXT,
  CAP_STYLE_INLINE_PARSE as VERIFY_CAP_STYLE_INLINE_PARSE,
  CAP_STYLE_SELECTOR_QUERY as VERIFY_CAP_STYLE_SELECTOR_QUERY,
  CAP_STYLE_VALUES_PARSE as VERIFY_CAP_STYLE_VALUES_PARSE,
  DEFAULT_DIST,
  EXPECTED_ABI_VERSION_V5,
  EXPECTED_FUNCTION_EXPORTS_V5,
  KNOWN_CAPABILITIES_V5 as VERIFY_KNOWN_CAPABILITIES_V5,
  LAYOUT_FUNCTION_EXPORTS_V5,
  RENDER_FUNCTION_EXPORTS_V5,
  STYLE_FUNCTION_EXPORTS_V5,
  verifyCoreWasm,
} from '../../crates/audit-core/scripts/verify-wasm.mjs';
import {
  DEFAULT_OUT_DIRS,
  buildCargoArgs,
  parseBuildArgs,
} from '../../crates/audit-core/scripts/build-wasm.mjs';
import { AUDIT_CORE_V5_ADDITIVE_EXPORTS } from '../../src/platform/wx/wx-wasm-loader.mjs';
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_V5_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_V5_BR_DIST = `${CORE_V5_DIST}.br`;
const CORE_V5_MANIFEST = path.join(path.dirname(CORE_V5_DIST), 'wasm-core-pack.manifest.json');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');
const BUILD_WASM_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'build-wasm.mjs');
const VERIFY_WASM_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const PINNED_DIST_V5_WASM_SHA256 = 'bbcd1aeb35d7ccc7c6928a365bbf64b8d149342b215345803b17af79f6017a19';

const PINNED_ABI_VERSION_V5 = 5;
const PINNED_CAPABILITIES_V5 = 0x7ffffffe;
const PINNED_EXPORT_COUNTS_V5 = {
  anim: 12,
  arena: 7,
  core: 2,
  font: 18,
  hit: 11,
  host: 1,
  layout: 54,
  render: 101,
  style: 101,
  svg: 15,
};

// M518: the 13 render exports added over the M456 v5 surface: 3 COMP-1a
// filter-step-matrix (render abi-v11, M478) + 3 COMP-1b bg-conic (render
// abi-v12, M488) + 7 COMP-1d group-bounds (render abi-v13, M506). v5 as a
// whole adds 28 render exports over v4.
const V5_ADDED_RENDER_NAMES = Object.freeze([
  'air_render_filter_step_matrix_count',
  'air_render_filter_step_matrix_ptr',
  'air_render_filter_step_matrix_stride_floats',
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
]);
// M518: the 22 style exports added over the M456 v5 surface: 11 values-parse
// (M489) + 11 inline-parse (M501).
const V5_ADDED_STYLE_VALUES_NAMES = Object.freeze([
  'air_style_value_abi_version',
  'air_style_value_parse_length',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_transform',
  'air_style_value_result_ptr',
  'air_style_value_result_count',
  'air_style_value_result_stride',
  'air_style_value_text_ptr',
  'air_style_value_text_len',
  'air_style_value_error_code',
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_font_style',
  'air_style_value_parse_gradient',
  'air_style_value_parse_object_position',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_transition_shorthand',
]);
const V5_ADDED_STYLE_INLINE_NAMES = Object.freeze([
  'air_style_inline_abi_version',
  'air_style_inline_parse_css_text',
  'air_style_inline_set_property',
  'air_style_inline_validate_longhand',
  'air_style_inline_is_dynamic',
  'air_style_inline_entry_count',
  'air_style_inline_entry_stride_u32',
  'air_style_inline_entry_ptr',
  'air_style_inline_text_pool_ptr',
  'air_style_inline_text_pool_len',
  'air_style_inline_error_code',
  'air_style_inline_serialize_entries',
  'air_style_inline_serialize_result_ptr',
  'air_style_inline_serialize_result_len',
]);
// M456: the 9 v5 feature exports added over the previous M439 surface: 4
// layout sticky-v1 (M423) + 5 style selector-query (M432).
const V5_ADDED_LAYOUT_STICKY_NAMES = Object.freeze([
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_layout_sticky_set_scroll',
]);
const V5_ADDED_STYLE_QUERY_NAMES = Object.freeze([
  'air_style_selector_query',
  'air_style_selector_query_abi_version',
  'air_style_selector_query_program_ensure',
  'air_style_selector_query_result_count',
  'air_style_selector_query_result_ptr',
]);
const V5_RENDER_EXPORTS_OVER_V4 = Object.freeze([
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
  'air_render_bg_layer_info_count',
  'air_render_bg_layer_info_ptr',
  'air_render_bg_layer_info_stride_floats',
  'air_render_clip_refbox_stride_u32',
  'air_render_filter_matrix_count',
  'air_render_filter_matrix_ptr',
  'air_render_filter_matrix_stride_floats',
  'air_render_item_instance_range_count',
  'air_render_item_instance_range_ptr',
  'air_render_item_instance_range_stride_u32',
  'air_render_set_clip_refbox',
  'air_render_set_context',
  'air_render_filter_step_matrix_count',
  'air_render_filter_step_matrix_ptr',
  'air_render_filter_step_matrix_stride_floats',
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
]);
// The 95 additive v5 function names over the retired v4 base surface come
// from wx AUDIT_CORE_V5_ADDITIVE_EXPORTS inside dist-v5 (the v4 unified core
// artifact is retired and deleted, so no dist-v4 file or historical
// verify-wasm v4 profile is consulted).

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

function v5PassingWasm(overrides = {}) {
  const exports = (overrides.exports ?? EXPECTED_EXPORTS_V5).map((e) => ({ name: e.name, kind: e.kind }));
  const funcs = exports.filter((e) => e.kind === 'function');
  const abiVersion = overrides.abiVersion ?? 5;
  const capabilities = overrides.capabilities ?? 0x7ffffffe;
  return buildWasm({
    exports,
    globals: 0,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

test('M456/M518/M531/M545/M142 core ABI v5 tables: 322 exports / 321 functions / caps 0x7ffffffe; gate and verify-wasm agree', () => {
  const profile = ABI_PROFILES[5];
  assert.ok(profile, 'core-gate ABI_PROFILES[5] must exist');
  assert.equal(resolveAbiProfile(5), profile);
  assert.throws(() => resolveAbiProfile(6), /abi/);
  assert.throws(() => resolveAbiProfile(4), /abi/);

  assert.equal(profile.abi, 5);
  assert.equal(profile.abiVersion, 5);
  assert.equal(profile.capabilities, 0x7ffffffe);
  assert.equal(profile.knownCapabilities, 0x7ffffffe);
  assert.equal(profile.functionCount, 321);
  assert.equal(profile.exportCount, 322);
  assert.equal(profile.optionalExports.length, 0);
  assert.equal(profile.optionalExportCount, 0);
  assert.equal(profile.exportCountWithOptional, 322);
  assert.equal(profile.functionCountWithOptional, 321);
  assert.equal(EXPECTED_EXPORT_COUNT_V5, 322);
  assert.equal(EXPECTED_EXPORTS_V5.length, 322);
  assert.equal(EXPECTED_EXPORTS_V5.filter((e) => e.kind === 'function').length, 321);
  assert.equal(new Set(EXPECTED_EXPORTS_V5.map((e) => e.name)).size, 322);

  assert.equal(CAP_RENDER_FILTER_MATRIX, 0x400000);
  assert.equal(CAP_RENDER_BG_GEOMETRY, 0x800000);
  assert.equal(CAP_RENDER_FILTER_MATRIX, 1 << 22);
  assert.equal(CAP_RENDER_BG_GEOMETRY, 1 << 23);
  assert.equal(CAP_LAYOUT_STICKY_V1, 0x1000000);
  assert.equal(CAP_STYLE_SELECTOR_QUERY, 0x2000000);
  assert.equal(CAP_LAYOUT_STICKY_V1, 1 << 24);
  assert.equal(CAP_STYLE_SELECTOR_QUERY, 1 << 25);
  assert.equal(CAP_RENDER_FILTER_STEP_MATRIX, 0x4000000);
  assert.equal(CAP_RENDER_BG_CONIC, 0x8000000);
  assert.equal(CAP_RENDER_GROUP_BOUNDS, 0x10000000);
  assert.equal(CAP_STYLE_VALUES_PARSE, 0x20000000);
  assert.equal(CAP_STYLE_INLINE_PARSE, 0x40000000);
  assert.equal(CAP_RENDER_FILTER_STEP_MATRIX, 1 << 26);
  assert.equal(CAP_RENDER_BG_CONIC, 1 << 27);
  assert.equal(CAP_RENDER_GROUP_BOUNDS, 1 << 28);
  assert.equal(CAP_STYLE_VALUES_PARSE, 1 << 29);
  assert.equal(CAP_STYLE_INLINE_PARSE, 1 << 30);
  assert.equal(KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal((KNOWN_CAPABILITIES_V5 & 0x01), 0, 'bit 0 stays reserved');
  assert.equal((KNOWN_CAPABILITIES_V5 & ~0x7ffffffe), 0, 'bit 31 stays reserved');

  // Cross-tool v5 table agreement (core-gate vs verify-wasm).
  assert.equal(VERIFY_KNOWN_CAPABILITIES_V5, KNOWN_CAPABILITIES_V5);
  assert.equal(EXPECTED_ABI_VERSION_V5, 5);
  assert.equal(VERIFY_CAP_RENDER_FILTER_MATRIX, CAP_RENDER_FILTER_MATRIX);
  assert.equal(VERIFY_CAP_RENDER_BG_GEOMETRY, CAP_RENDER_BG_GEOMETRY);
  assert.equal(VERIFY_CAP_RENDER_S2F_CONTEXT, CAP_RENDER_S2F_CONTEXT);
  assert.equal(VERIFY_CAP_LAYOUT_STICKY_V1, CAP_LAYOUT_STICKY_V1);
  assert.equal(VERIFY_CAP_STYLE_SELECTOR_QUERY, CAP_STYLE_SELECTOR_QUERY);
  assert.equal(VERIFY_CAP_RENDER_FILTER_STEP_MATRIX, CAP_RENDER_FILTER_STEP_MATRIX);
  assert.equal(VERIFY_CAP_RENDER_BG_CONIC, CAP_RENDER_BG_CONIC);
  assert.equal(VERIFY_CAP_RENDER_GROUP_BOUNDS, CAP_RENDER_GROUP_BOUNDS);
  assert.equal(VERIFY_CAP_STYLE_VALUES_PARSE, CAP_STYLE_VALUES_PARSE);
  assert.equal(VERIFY_CAP_STYLE_INLINE_PARSE, CAP_STYLE_INLINE_PARSE);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V5.length, 321);
  assert.equal(LAYOUT_FUNCTION_EXPORTS_V5.length, 54);
  assert.equal(STYLE_FUNCTION_EXPORTS_V5.length, 101);
  assert.equal(RENDER_FUNCTION_EXPORTS_V5.length, 101);
  assert.deepEqual(
    EXPECTED_EXPORTS_V5.filter((e) => e.kind === 'function').map((e) => e.name).sort(),
    [...EXPECTED_FUNCTION_EXPORTS_V5].sort(),
    'core-gate v5 function table must equal the verify-wasm v5 surface',
  );

  // v5 carries 119 additive names (28 render: 4 S2f + 3 S2i Stage B + 2 GEOM-1
  // clip + 3 COMP-1 filter-matrix + 3 GEOM-2 bg-geometry + 3 COMP-1a
  // filter-step-matrix + 3 COMP-1b bg-conic + 7 COMP-1d group-bounds), 9
  // layout (5 text-layout + 4 sticky-v1), 73 style (8 selector-parse + 5
  // selector-query + 11 values-parse + 9 values-parse-ext + 24 M142 VALABI +
  // 11 inline-parse + 3 inline-parse-ext + 2 clip-geometry-box refbox map; M545: the
  // clip-parse-box-probe test probe air_style_clip_parse_box_kind is not
  // compiled into the core) and 9 svg/font. Verified purely from dist-v5
  // pins and wx AUDIT_CORE_V5_ADDITIVE_EXPORTS (no deleted dist-v4 reads).
  assert.equal(AUDIT_CORE_V5_ADDITIVE_EXPORTS.length, 119);
  assert.equal(new Set(AUDIT_CORE_V5_ADDITIVE_EXPORTS).size, 119);
  const v5FnSet = new Set(EXPECTED_FUNCTION_EXPORTS_V5);
  for (const name of AUDIT_CORE_V5_ADDITIVE_EXPORTS) {
    assert.ok(v5FnSet.has(name), `additive export ${name} must be in dist-v5`);
  }
  const added = [...AUDIT_CORE_V5_ADDITIVE_EXPORTS].sort();
  assert.equal(added.length, 119);
  assert.equal(added.includes('air_style_clip_parse_box_kind'), false, 'M545: probe must be absent from dist-v5');
  assert.deepEqual(
    added.filter((name) => name.startsWith('air_render_')),
    [...V5_RENDER_EXPORTS_OVER_V4].sort(),
  );
  for (const name of V5_ADDED_RENDER_NAMES) {
    assert.ok(added.includes(name), `v5 must add render export ${name}`);
  }
  for (const name of V5_ADDED_LAYOUT_STICKY_NAMES) {
    assert.ok(added.includes(name), `v5 must add layout sticky export ${name}`);
  }
  for (const name of V5_ADDED_STYLE_QUERY_NAMES) {
    assert.ok(added.includes(name), `v5 must add style selector-query export ${name}`);
  }
  for (const name of V5_ADDED_STYLE_VALUES_NAMES) {
    assert.ok(added.includes(name), `v5 must add style values-parse export ${name}`);
  }
  for (const name of V5_ADDED_STYLE_INLINE_NAMES) {
    assert.ok(added.includes(name), `v5 must add style inline-parse export ${name}`);
  }

  // build-wasm defaults to ABI 5 -> dist-v5 with plain cargo build (no --features); --abi 1..4 retired.
  assert.deepEqual(Object.keys(DEFAULT_OUT_DIRS), ['5']);
  assert.ok(DEFAULT_OUT_DIRS[5].endsWith(path.join('crates', 'audit-core', 'dist-v5')));
  assert.equal(DEFAULT_DIST, CORE_V5_DIST);
  assert.equal(parseBuildArgs([]).abi, 5);
  assert.ok(parseBuildArgs([]).outDir.endsWith(path.join('crates', 'audit-core', 'dist-v5')));
  assert.equal(parseBuildArgs(['--abi', '5']).abi, 5);
  assert.ok(parseBuildArgs(['--abi', '5']).outDir.endsWith(path.join('crates', 'audit-core', 'dist-v5')));
  const args = buildCargoArgs({ abi: 5 });
  assert.equal(args.includes('--features'), false, 'unified core build omits --features');
  assert.equal(args.join(' ').includes('abi-v5'), false);
  for (const retired of ['1', '2', '3', '4']) {
    assert.throws(() => parseBuildArgs(['--abi', retired]), /ABI v1\.\.v4 unified core artifacts are retired/);
    assert.throws(() => buildCargoArgs({ abi: Number(retired) }), /unsupported core ABI profile/);
  }
  assert.throws(() => parseBuildArgs(['--abi', '6']), /--abi/);
  assert.throws(() => buildCargoArgs({ abi: 6 }), /unsupported core ABI profile/);
});

test('M456/M518/M531/M545/M142 core ABI v5 dist pin: committed dist-v5 passes the gate (322 exports, abi 5, 0x7ffffffe) with twin and manifest', async () => {
  const bytes = readBytes(CORE_V5_DIST, 'committed dist-v5 wasm');
  const brBytes = readBytes(CORE_V5_BR_DIST, 'committed dist-v5 brotli twin');
  const report = await evaluateCoreGate(bytes, {
    abi: 5,
    inputLabel: 'audit_core.wasm',
    brMode: 'auto',
    brBytes,
    brLabel: 'audit_core.wasm.br',
    probeAbi: true,
  });

  assert.equal(report.schema, GATE_SCHEMA);
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.equal(report.imports.count, 0);
  assert.equal(report.memory.count, 1);
  assert.equal(report.exports.expectedCount, 322);
  assert.equal(report.exports.actualCount, 322);
  assert.equal(report.exports.optionalCount, 0);
  assert.equal(report.exports.optionalGroupPresent, false);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  for (const [ns, expected] of Object.entries(PINNED_EXPORT_COUNTS_V5)) {
    assert.deepEqual(
      report.exports.namespaces[ns],
      { expected, present: expected },
      `namespace ${ns} must be fully present`,
    );
  }
  assert.deepEqual(report.abiProfile, {
    abi: 5,
    abiVersion: PINNED_ABI_VERSION_V5,
    capabilities: PINNED_CAPABILITIES_V5,
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: PINNED_ABI_VERSION_V5,
    capabilities: PINNED_CAPABILITIES_V5,
    error: null,
  });
  assert.equal(report.brTwin.status, 'ok');
  assert.equal(report.brTwin.roundTripOk, true);
  assert.ok(brBytes.length < bytes.length, 'brotli twin must be smaller than the raw wasm');
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  const text = formatReport(report);
  assert.match(text, /pass=true/);
  assert.match(text, /exports expected=322 actual=322/);
  assert.match(text, /abiProbe status=ok abiVersion=5 capabilities=2147483646/);

  assert.equal(fs.existsSync(CORE_V5_MANIFEST), true, `committed dist-v5 manifest must exist: ${CORE_V5_MANIFEST}`);
  const manifest = JSON.parse(fs.readFileSync(CORE_V5_MANIFEST, 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(manifest.schemaVersion, 'audit-wasm-core-pack/1');
  assert.equal(manifest.core, 'audit_core.wasm');
  assert.equal(manifest.pass, true);
  assert.equal(manifest.fileCount, 1);
  assert.equal(manifest.files[0].originalBytes, bytes.length);
  assert.equal(manifest.files[0].compressedBytes, brBytes.length);
  const check = validateCoreManifest(manifest, {
    readFile: (rel) => fs.readFileSync(path.join(path.dirname(CORE_V5_DIST), rel)),
    expectedBytes: bytes,
  });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.roundTripVerified, true);
});

test('M555 core ABI v5 dist pin: retired ABI 1-4 profiles and artifact dirs fail closed; dist-v5 byte-pinned', async () => {
  const v5Bytes = readBytes(CORE_V5_DIST, 'committed dist-v5 wasm');
  for (const retiredDir of ['dist', 'dist-v2', 'dist-v3', 'dist-v4']) {
    assert.equal(
      fs.existsSync(path.join(AUDIT_DIR, 'crates', 'audit-core', retiredDir)),
      false,
      `${retiredDir} must be deleted from the tree`,
    );
  }
  assert.equal(createHash('sha256').update(v5Bytes).digest('hex'), PINNED_DIST_V5_WASM_SHA256);

  // M483 S5-7a / M555: core-gate, verify-wasm, build-wasm and check-core are
  // all ABI 5-only; abi 1..4 are rejected as retired profile options.
  for (const retiredAbi of [1, 2, 3, 4]) {
    assert.throws(() => resolveAbiProfile(retiredAbi), /abi/);
    assert.throws(() => verifyCoreWasm(v5Bytes, { abi: retiredAbi }), /ABI v1\.\.v4 unified core artifacts are retired/);
  }

  // Mutated dist-v5 bytes (truncated module missing the 119 additive slice
  // exports is synthetic below; here a synthetic module omitting the 119
  // additive v5 functions) fails closed on exports-missing under ABI 5.
  const reducedWasm = v5PassingWasm({
    exports: EXPECTED_EXPORTS_V5.filter((e) => !AUDIT_CORE_V5_ADDITIVE_EXPORTS.includes(e.name)),
  });
  const reducedAsV5 = await evaluateCoreGate(reducedWasm, { abi: 5 });
  assert.equal(reducedAsV5.pass, false);
  assert.ok(reducedAsV5.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(reducedAsV5.exports.missing.length, 119);
  assert.throws(
    () => verifyCoreWasm(reducedWasm, { abi: 5 }),
    /function export mismatch: expected 321, got 202/,
  );

  const verified = verifyCoreWasm(v5Bytes, { abi: 5 });
  assert.equal(verified.abi, 5);
  assert.equal(verified.exportCount, 322);
  assert.equal(verified.functionCount, 321);
  assert.equal(verified.abiVersion, 5);
  assert.equal(verified.capabilities, 0x7ffffffe);
});

test('M456 core ABI v5 synthetic module: wrong abi/caps and missing new render exports fail closed', async () => {
  const wasm = v5PassingWasm();
  const report = await evaluateCoreGate(wasm, { abi: 5, probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.abiProfile, { abi: 5, abiVersion: 5, capabilities: 0x7ffffffe });

  const wrongCaps = await evaluateCoreGate(v5PassingWasm({ capabilities: 0xfffffe }), { abi: 5, probeAbi: true });
  assert.equal(wrongCaps.pass, false);
  assert.equal(wrongCaps.abiProbe.status, 'abi-mismatch');
  assert.ok(wrongCaps.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));

  const wrongAbi = await evaluateCoreGate(v5PassingWasm({ abiVersion: 4 }), { abi: 5, probeAbi: true });
  assert.equal(wrongAbi.pass, false);
  assert.equal(wrongAbi.abiProbe.status, 'abi-mismatch');

  for (const omit of [...V5_ADDED_RENDER_NAMES, ...V5_ADDED_LAYOUT_STICKY_NAMES, ...V5_ADDED_STYLE_QUERY_NAMES]) {
    const exports = EXPECTED_EXPORTS_V5.filter((e) => e.name !== omit);
    const missing = await evaluateCoreGate(v5PassingWasm({ exports }), { abi: 5 });
    assert.equal(missing.pass, false, `omitting ${omit} must fail`);
    assert.deepEqual(missing.exports.missing, [omit]);
  }

  const extra = [...EXPECTED_EXPORTS_V5, { name: 'air_core_extra_probe', kind: 'function' }];
  const extraReport = await evaluateCoreGate(v5PassingWasm({ exports: extra }), { abi: 5 });
  assert.equal(extraReport.pass, false);
  assert.deepEqual(extraReport.exports.extra, ['air_core_extra_probe']);

  // verify-wasm accepts the synthetic v5 module and rejects the v4 surface.
  const verified = verifyCoreWasm(wasm, { abi: 5 });
  assert.equal(verified.exportCount, 322);
  assert.equal(verified.functionCount, 321);
  assert.equal(verified.capabilities, 0x7ffffffe);
});

test('M456/M518/M555 CLI ABI 5-only: build/verify/check-core pass on dist-v5; --abi 1..4 fail closed', () => {
  const ok = runNode(CHECK_CORE_CLI, [CORE_V5_DIST, '--abi', '5', '--probe-abi', '--br-off']);
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.match(ok.stdout, /abiProfile abi=5 abiVersion=5 capabilities=2147483646/);
  assert.match(ok.stdout, /exports expected=322 actual=322/);
  assert.match(ok.stdout, /abiProbe status=ok abiVersion=5 capabilities=2147483646/);

  for (const args of [
    ['--verify-only'],
    ['--verify-only', '--abi', '5'],
  ]) {
    const verifiedOnly = runNode(BUILD_WASM_CLI, args);
    assert.equal(verifiedOnly.status, 0, `${verifiedOnly.stdout}\n${verifiedOnly.stderr}`);
  }
  for (const args of [[], ['--abi', '5'], [CORE_V5_DIST]]) {
    const verified = runNode(VERIFY_WASM_CLI, args);
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm555-abi5-pin-'));
  try {
    for (const retired of ['1', '2', '3', '4']) {
      const v5AsV4 = runNode(CHECK_CORE_CLI, [CORE_V5_DIST, '--abi', retired, '--br-off']);
      assert.equal(v5AsV4.status, 2, `${v5AsV4.stdout}\n${v5AsV4.stderr}`);

      const outDir = path.join(tmpRoot, `build-abi-${retired}`);
      const buildRetired = runNode(BUILD_WASM_CLI, ['--abi', retired, '--out-dir', outDir]);
      assert.notEqual(buildRetired.status, 0);
      assert.match(buildRetired.stderr, /ABI v1\.\.v4 unified core artifacts are retired/);
      assert.equal(fs.existsSync(outDir), false, `build --abi ${retired} must not write outDir`);

      const verifyRetired = runNode(VERIFY_WASM_CLI, ['--abi', retired, CORE_V5_DIST]);
      assert.notEqual(verifyRetired.status, 0);
      assert.match(verifyRetired.stderr, /ABI v1\.\.v4 unified core artifacts are retired/);
    }

    const bad = runNode(CHECK_CORE_CLI, [CORE_V5_DIST, '--abi', '6', '--br-off']);
    assert.equal(bad.status, 2, bad.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
