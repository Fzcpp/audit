// M456: pin test for the core ABI v5 profile (core-gate + verify-wasm tables)
// and the committed artifact crates/audit-core/dist-v5/audit_core.wasm (+
// deterministic .wasm.br twin + manifest), built with
// `build-wasm.mjs --abi 5 --deterministic` from the `abi-v5` Cargo feature
// (implies `abi-v4`, enables `audit-render-plan-kernel/abi-v10`, which
// implies render abi-v9 -> abi-v8 -> abi-v7 -> abi-v6 -> abi-v5 -> abi-v4 ->
// abi-v3 -> abi-v2, plus layout text-layout-v1 + sticky-v1, style
// selector-parse + selector-query, SVG svg-query and font atlas-plan):
//   242 exports = 239 functions + memory / __data_end / __heap_base,
//   0 imports, ABI version 5, capabilities 0x3fffffe (bits 1..25; bit 24
//   CAP_LAYOUT_STICKY_V1 0x1000000, bit 25 CAP_STYLE_SELECTOR_QUERY
//   0x2000000).
//   239 functions = core 2 + arena 7 + layout 53 + style 33 + render 88 +
//   font 18 + hit 11 + svg 15 + anim 12; + 3 linker = 242 exports.
//   The 46 additive v5 exports over v4 are 5 layout text-layout + 4 layout
//   sticky-v1 + 8 style selector-parse + 5 style selector-query + 15 render
//   (4 S2f + 3 S2i Stage B + 2 GEOM-1 clip + 3 COMP-1 filter-matrix +
//   3 GEOM-2 bg-geometry) + 6 SVG query + 3 font atlas-plan.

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
  CAP_LAYOUT_STICKY_V1,
  CAP_RENDER_BG_GEOMETRY,
  CAP_RENDER_FILTER_MATRIX,
  CAP_RENDER_S2F_CONTEXT,
  CAP_STYLE_SELECTOR_QUERY,
  EXPECTED_EXPORTS_V4,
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
  CAP_RENDER_BG_GEOMETRY as VERIFY_CAP_RENDER_BG_GEOMETRY,
  CAP_RENDER_FILTER_MATRIX as VERIFY_CAP_RENDER_FILTER_MATRIX,
  CAP_RENDER_S2F_CONTEXT as VERIFY_CAP_RENDER_S2F_CONTEXT,
  CAP_STYLE_SELECTOR_QUERY as VERIFY_CAP_STYLE_SELECTOR_QUERY,
  EXPECTED_ABI_VERSION_V5,
  EXPECTED_FUNCTION_EXPORTS_V4,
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
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_V5_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_V5_BR_DIST = `${CORE_V5_DIST}.br`;
const CORE_V5_MANIFEST = path.join(path.dirname(CORE_V5_DIST), 'wasm-core-pack.manifest.json');
const CORE_V4_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');

const PINNED_ABI_VERSION_V5 = 5;
const PINNED_CAPABILITIES_V5 = 0x3fffffe;
const PINNED_EXPORT_COUNTS_V5 = {
  anim: 12,
  arena: 7,
  core: 2,
  font: 18,
  hit: 11,
  host: 3,
  layout: 53,
  render: 88,
  style: 33,
  svg: 15,
};

// The 6 render exports added over the previous (M396/M435) v5 surface:
// 3 COMP-1 filter-matrix (render abi-v9, M415) + 3 GEOM-2 bg-geometry
// (render abi-v10, M424). v5 as a whole adds 15 render exports over v4.
const V5_ADDED_RENDER_NAMES = Object.freeze([
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
  'air_render_filter_matrix_count',
  'air_render_filter_matrix_ptr',
  'air_render_filter_matrix_stride_floats',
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
]);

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
  const capabilities = overrides.capabilities ?? 0x3fffffe;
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

test('M456 core ABI v5 tables: 242 exports / 239 functions / caps 0x3fffffe; gate and verify-wasm agree', () => {
  const profile = ABI_PROFILES[5];
  assert.ok(profile, 'core-gate ABI_PROFILES[5] must exist');
  assert.equal(resolveAbiProfile(5), profile);
  assert.throws(() => resolveAbiProfile(6), /abi/);

  assert.equal(profile.abi, 5);
  assert.equal(profile.abiVersion, 5);
  assert.equal(profile.capabilities, 0x3fffffe);
  assert.equal(profile.knownCapabilities, 0x3fffffe);
  assert.equal(profile.functionCount, 239);
  assert.equal(profile.exportCount, 242);
  assert.equal(profile.optionalExports.length, 0);
  assert.equal(profile.optionalExportCount, 0);
  assert.equal(profile.exportCountWithOptional, 242);
  assert.equal(profile.functionCountWithOptional, 239);
  assert.equal(EXPECTED_EXPORT_COUNT_V5, 242);
  assert.equal(EXPECTED_EXPORTS_V5.length, 242);
  assert.equal(EXPECTED_EXPORTS_V5.filter((e) => e.kind === 'function').length, 239);
  assert.equal(new Set(EXPECTED_EXPORTS_V5.map((e) => e.name)).size, 242);

  assert.equal(CAP_RENDER_FILTER_MATRIX, 0x400000);
  assert.equal(CAP_RENDER_BG_GEOMETRY, 0x800000);
  assert.equal(CAP_RENDER_FILTER_MATRIX, 1 << 22);
  assert.equal(CAP_RENDER_BG_GEOMETRY, 1 << 23);
  assert.equal(CAP_LAYOUT_STICKY_V1, 0x1000000);
  assert.equal(CAP_STYLE_SELECTOR_QUERY, 0x2000000);
  assert.equal(CAP_LAYOUT_STICKY_V1, 1 << 24);
  assert.equal(CAP_STYLE_SELECTOR_QUERY, 1 << 25);
  assert.equal(KNOWN_CAPABILITIES_V5, 0x3fffffe);
  assert.equal((KNOWN_CAPABILITIES_V5 & 0x01), 0, 'bit 0 stays reserved');
  assert.equal((KNOWN_CAPABILITIES_V5 & ~0x3fffffe), 0, 'bits 26..31 stay reserved');

  // Cross-tool v5 table agreement (core-gate vs verify-wasm).
  assert.equal(VERIFY_KNOWN_CAPABILITIES_V5, KNOWN_CAPABILITIES_V5);
  assert.equal(EXPECTED_ABI_VERSION_V5, 5);
  assert.equal(VERIFY_CAP_RENDER_FILTER_MATRIX, CAP_RENDER_FILTER_MATRIX);
  assert.equal(VERIFY_CAP_RENDER_BG_GEOMETRY, CAP_RENDER_BG_GEOMETRY);
  assert.equal(VERIFY_CAP_RENDER_S2F_CONTEXT, CAP_RENDER_S2F_CONTEXT);
  assert.equal(VERIFY_CAP_LAYOUT_STICKY_V1, CAP_LAYOUT_STICKY_V1);
  assert.equal(VERIFY_CAP_STYLE_SELECTOR_QUERY, CAP_STYLE_SELECTOR_QUERY);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V5.length, 239);
  assert.equal(LAYOUT_FUNCTION_EXPORTS_V5.length, 53);
  assert.equal(STYLE_FUNCTION_EXPORTS_V5.length, 33);
  assert.equal(RENDER_FUNCTION_EXPORTS_V5.length, 88);
  assert.deepEqual(
    EXPECTED_EXPORTS_V5.filter((e) => e.kind === 'function').map((e) => e.name).sort(),
    [...EXPECTED_FUNCTION_EXPORTS_V5].sort(),
    'core-gate v5 function table must equal the verify-wasm v5 surface',
  );

  // v5 is strictly additive over v4: 46 added names, 15 of them render
  // exports (4 S2f + 3 S2i Stage B + 2 GEOM-1 clip + 3 COMP-1 filter-matrix
  // + 3 GEOM-2 bg-geometry), 9 layout (5 text-layout + 4 sticky-v1) and 13
  // style (8 selector-parse + 5 selector-query).
  const v4Names = new Set(EXPECTED_EXPORTS_V4.map((e) => e.name));
  const added = EXPECTED_EXPORTS_V5.filter((e) => !v4Names.has(e.name)).map((e) => e.name).sort();
  assert.equal(added.length, 46);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V5.length - EXPECTED_FUNCTION_EXPORTS_V4.length, 46);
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

  // build-wasm --abi 5 maps to dist-v5 and --features abi-v5.
  assert.ok(DEFAULT_OUT_DIRS[5].endsWith(path.join('crates', 'audit-core', 'dist-v5')));
  assert.equal(parseBuildArgs(['--abi', '5']).abi, 5);
  assert.ok(parseBuildArgs(['--abi', '5']).outDir.endsWith(path.join('crates', 'audit-core', 'dist-v5')));
  const args = buildCargoArgs({ abi: 5 });
  assert.equal(args[args.indexOf('--features') + 1], 'abi-v5');
  assert.throws(() => parseBuildArgs(['--abi', '6']), /--abi/);
  assert.throws(() => buildCargoArgs({ abi: 6 }), /unsupported core ABI profile/);
});

test('M456 core ABI v5 dist pin: committed dist-v5 passes the gate (242 exports, abi 5, 0x3fffffe) with twin and manifest', async () => {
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
  assert.equal(report.exports.expectedCount, 242);
  assert.equal(report.exports.actualCount, 242);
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
  assert.match(text, /exports expected=242 actual=242/);
  assert.match(text, /abiProbe status=ok abiVersion=5 capabilities=67108862/);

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

test('M456 core ABI v5 dist pin: v4 and v5 profiles reject each other fail-closed', async () => {
  const v5Bytes = readBytes(CORE_V5_DIST, 'committed dist-v5 wasm');
  const v4Bytes = readBytes(CORE_V4_DIST, 'committed dist-v4 wasm');

  const v5AsV4 = await evaluateCoreGate(v5Bytes, { abi: 4 });
  assert.equal(v5AsV4.pass, false);
  assert.ok(v5AsV4.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(v5AsV4.exports.extra.length, 46);

  const v4AsV5 = await evaluateCoreGate(v4Bytes, { abi: 5 });
  assert.equal(v4AsV5.pass, false);
  assert.ok(v4AsV5.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(v4AsV5.exports.missing.length, 46);

  const verified = verifyCoreWasm(v5Bytes, { abi: 5 });
  assert.equal(verified.abi, 5);
  assert.equal(verified.exportCount, 242);
  assert.equal(verified.functionCount, 239);
  assert.equal(verified.abiVersion, 5);
  assert.equal(verified.capabilities, 0x3fffffe);
  assert.throws(() => verifyCoreWasm(v5Bytes, { abi: 4 }), /function export mismatch: expected 193, got 239/);
  assert.throws(() => verifyCoreWasm(v4Bytes, { abi: 5 }), /function export mismatch: expected 239, got 193/);
});

test('M456 core ABI v5 synthetic module: wrong abi/caps and missing new render exports fail closed', async () => {
  const wasm = v5PassingWasm();
  const report = await evaluateCoreGate(wasm, { abi: 5, probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.abiProfile, { abi: 5, abiVersion: 5, capabilities: 0x3fffffe });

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
  assert.equal(verified.exportCount, 242);
  assert.equal(verified.functionCount, 239);
  assert.equal(verified.capabilities, 0x3fffffe);
});

test('M456 check-core CLI --abi 5: committed dist-v5 passes with --probe-abi; invalid --abi 6 exits 2', () => {
  const ok = runNode(CHECK_CORE_CLI, [CORE_V5_DIST, '--abi', '5', '--probe-abi', '--br-off']);
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.match(ok.stdout, /abiProfile abi=5 abiVersion=5 capabilities=67108862/);
  assert.match(ok.stdout, /exports expected=242 actual=242/);
  assert.match(ok.stdout, /abiProbe status=ok abiVersion=5 capabilities=67108862/);

  const v5AsV4 = runNode(CHECK_CORE_CLI, [CORE_V5_DIST, '--abi', '4', '--br-off']);
  assert.equal(v5AsV4.status, 1, `${v5AsV4.stdout}\n${v5AsV4.stderr}`);
  assert.match(v5AsV4.stdout, /FAIL exports-extra/);

  const v4AsV5 = runNode(CHECK_CORE_CLI, [CORE_V4_DIST, '--abi', '5', '--br-off']);
  assert.equal(v4AsV5.status, 1, `${v4AsV5.stdout}\n${v4AsV5.stderr}`);
  assert.match(v4AsV5.stdout, /FAIL exports-missing/);

  const bad = runNode(CHECK_CORE_CLI, [CORE_V5_DIST, '--abi', '6', '--br-off']);
  assert.equal(bad.status, 2, bad.stderr);
});
