// M211/M234/M239/M244: pin test for the committed core ABI v2 artifact
// crates/audit-core/dist-v2/audit_core.wasm (+ deterministic .wasm.br twin +
// manifest), built with `build-wasm.mjs --abi 2 --deterministic` from the
// `abi-v2` Cargo feature (M199 §7 dual-artifact compatibility window C1):
//   159 exports = 156 functions + memory / __data_end / __heap_base,
//   0 imports, ABI version 2, capabilities 0xffe (bits 1..11).
// M234 rebuilt both committed artifacts deterministically against the
// current kernels (M213 font arena zero-copy, M224 ust1 gridTracks, M231
// render-plan filters/backdrop/text-shadow): v2 grows by the two M231
// render-plan text-shadow output exports (render 50 -> 52, functions
// 154 -> 156, exports 157 -> 159). M239 rebuilt both profiles against the
// merged kernels carrying the M229 layout UST1 side-table consumer (layout
// still 40 functions, no export drift: v2 stays 159 exports / 156
// functions / ABI 2 / 0xffe). M244 rebuilt both profiles again against the
// M236 style kernel (gridTracks emission + env() safe-area support, style
// still 15 functions; audit-anim-kernel source build repaired in the same
// change): no export drift (159 / 156 / ABI 2 / 0xffe). M251 added the
// additive core ABI v3 profile (v2 stays 159 / 156 / ABI 2 / 0xffe) and
// rebuilt all three profiles; M257 rebuilt all three profiles against the
// M252 style kernel (content/counter resolution + always-on validation; the
// default-off `content-info` feature is not enabled in v1/v2, so style
// still 15 `air_style_*`; M289 enables it only in `abi-v3`): no export drift (159 / 156 / ABI 2 / 0xffe).
// M261 rebuilt all three profiles against the M258 render-plan
// pseudo-element slice (node kind 2 ::before/::after, item words 68/69,
// role 8, feature codes 25..28; render stays 52 `air_render_*`): no export
// drift (159 / 156 / ABI 2 / 0xffe).
// M267 rebuilt all three profiles against the M262 render-plan S2a kernel
// (mirror reattach contract, halo semantics and feature-gated cfg(abi-v2)
// clip-shape attachment to pseudo/text/descendant items; render stays 52
// `air_render_*`): no export drift (159 / 156 / ABI 2 / 0xffe).
// M295 rebuilt all three profiles deterministically against the current
// base kernels (M271 layout text gaps, M272 style facade gap closure +
// fail-closed gridStyle alignment, after adding the audit-anim-kernel
// `contract.rs` path include for the M272 values.rs `crate::contract::*`
// lookups; render stays 52 `air_render_*`): no export drift (159 / 156 /
// ABI 2 / 0xffe).
// M307 enabled `audit-anim-kernel/anim-v2` in the core `abi-v2` feature
// (inherited by `abi-v3`) and rebuilt `dist-v2`/`dist-v3` deterministically:
// the linked `air_anim_sample` now accepts flag bits 2 (`ANC1` context) and
// 3 (`ANM1` metadata); export surface unchanged (159 / 156 / ABI 2 / 0xffe,
// 12 `air_anim_*` functions). The v1 `dist/` artifact is untouched.
// M331 rebuilt `dist-v2`/`dist-v3` deterministically against the merged
// M309 style kernel (extras-only fail-closed + facade getters, existing
// outputs only): export surface unchanged (159 / 156 / ABI 2 / 0xffe, style
// still 15 `air_style_*`); the v1 `dist/` artifact stays untouched.
// M374 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M346 render-plan KG-vis visibility slice and M369 style kernel
// (W3.5 S4b StyleRecord v2 rev2 extras slots): export surface unchanged
// (159 / 156 / ABI 2 / 0xffe, style still 15 `air_style_*`); the v1 `dist/`
// artifact stays untouched.
// M382 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M378 render-plan S2f conic/repeating/unit-context slice (render
// abi-v6 default-off in the core, render dist 165900 B / sha256 `f3288340…`):
// export surface unchanged (159 / 156 / ABI 2 / 0xffe, style still 15
// `air_style_*`); the v1 `dist/` artifact stays untouched.
// The committed v1
// dist/ artifact stays the default profile (112 exports / 109 functions /
// ABI 1 / caps 0x7e; M227, M224, M234, M239, M244, M251, M257, M261 and
// M267 rebuilt both profiles together from the same base, v1 export surface
// unchanged).
//
// `tools/air-core-gate/core-gate.mjs` and `src/air-kernel-core/core-loader.mjs`
// pin the same post-M231 159-export v2 surface (M238), so the real-artifact
// gate evaluations below run against the default --abi 2 pinned table and
// cross-check it against the verify-wasm v2 table.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EXPECTED_EXPORTS_V2,
  EXPECTED_EXPORTS_V3,
  EXPECTED_EXPORT_COUNT_V2,
  EXPECTED_EXPORT_COUNT_V3,
  GATE_SCHEMA,
  evaluateCoreGate,
  formatReport,
} from '../../tools/air-core-gate/core-gate.mjs';
import { validateCoreManifest } from '../../tools/wasm-pack/core-pack.mjs';
import {
  EXPECTED_FUNCTION_EXPORTS_V2,
  verifyCoreWasm,
} from '../../crates/audit-core/scripts/verify-wasm.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_V2_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm');
const CORE_V2_BR_DIST = `${CORE_V2_DIST}.br`;
const CORE_V2_MANIFEST = path.join(path.dirname(CORE_V2_DIST), 'wasm-core-pack.manifest.json');
const CORE_V1_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const VERIFY_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const BUILD_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'build-wasm.mjs');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');

const PINNED_ABI_VERSION_V2 = 2;
const PINNED_CAPABILITIES_V2 = 0xffe;
const PINNED_EXPORT_COUNTS_V2 = {
  anim: 12,
  core: 2,
  font: 15,
  hit: 11,
  host: 3,
  layout: 40,
  render: 52,
  style: 15,
  svg: 9,
};
// 156 function exports (verify-wasm v2 table) + memory / __data_end /
// __heap_base = 159 exports; cross-checked against the gate's default pinned
// v2 table (see the first test) and also usable via --expect-file.
const V2_EXPECTED_EXPORTS_159 = Object.freeze([
  ...EXPECTED_FUNCTION_EXPORTS_V2.map((name) => ({ name, kind: 'function' })),
  { name: 'memory', kind: 'memory' },
  { name: '__data_end', kind: 'global' },
  { name: '__heap_base', kind: 'global' },
]);
const GATE_V2_OPTIONS = Object.freeze({ abi: 2 });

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

test('M211/M234 core ABI v2 dist pin: gate passes on real dist-v2 artifact (159 exports, abi 2, caps 0xffe) with committed brotli twin', async () => {
  const bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  const brBytes = readBytes(CORE_V2_BR_DIST, 'committed dist-v2 brotli twin');
  const report = await evaluateCoreGate(bytes, {
    ...GATE_V2_OPTIONS,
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
  assert.equal(report.header.versionOk, true);
  assert.equal(report.imports.count, 0);
  assert.deepEqual(report.imports.entries, []);

  assert.equal(report.memory.count, 1);
  assert.equal(report.memory.exportedCount, 1);
  assert.equal(report.memory.entries.length, 1);
  assert.equal(report.memory.entries[0].imported, false);
  assert.equal(report.memory.entries[0].memory64, false);
  assert.equal(report.memory.entries[0].shared, false);

  assert.equal(V2_EXPECTED_EXPORTS_159.length, 159);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V2.length, 156);
  assert.equal(EXPECTED_EXPORT_COUNT_V2, 159);
  assert.equal(EXPECTED_EXPORTS_V2.length, 159);
  assert.deepEqual(
    EXPECTED_EXPORTS_V2.map((e) => `${e.name}:${e.kind}`).sort(),
    V2_EXPECTED_EXPORTS_159.map((e) => `${e.name}:${e.kind}`).sort(),
    'default pinned core-gate v2 table must equal the verify-wasm v2 surface',
  );
  assert.equal(report.exports.expectedCount, 159);
  assert.equal(report.exports.actualCount, 159);
  assert.equal(report.exports.uniqueActualCount, 159);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.kindMismatches, []);
  assert.deepEqual(report.exports.duplicates, []);
  for (const [ns, expected] of Object.entries(PINNED_EXPORT_COUNTS_V2)) {
    assert.deepEqual(
      report.exports.namespaces[ns],
      { expected, present: expected },
      `namespace ${ns} must be fully present`,
    );
  }
  assert.deepEqual(
    Object.keys(report.exports.namespaces).sort(),
    Object.keys(PINNED_EXPORT_COUNTS_V2).sort(),
  );

  assert.deepEqual(report.abiProfile, {
    abi: 2,
    abiVersion: PINNED_ABI_VERSION_V2,
    capabilities: PINNED_CAPABILITIES_V2,
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: PINNED_ABI_VERSION_V2,
    capabilities: PINNED_CAPABILITIES_V2,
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

  assert.deepEqual(report.structure, {
    sectionOrderErrors: [],
    exportIndexErrors: [],
    importTypeIndexErrors: [],
    codeCountErrors: [],
    startIndexErrors: [],
    globalTypeErrors: [],
    globalInitOperandErrors: [],
    globalInitTypeMismatches: [],
  });

  const text = formatReport(report);
  assert.match(text, /pass=true/);
  assert.match(text, /imports=0 memories=1/);
  assert.match(text, /exports expected=159 actual=159/);
  assert.match(text, /brTwin mode=auto status=ok/);
  assert.match(text, /abiProbe status=ok abiVersion=2 capabilities=4094/);
});

test('M211 core ABI v2 dist pin: required brotli mode passes with the committed twin and fails without it', async () => {
  const bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  const brBytes = readBytes(CORE_V2_BR_DIST, 'committed dist-v2 brotli twin');
  const withTwin = await evaluateCoreGate(bytes, {
    ...GATE_V2_OPTIONS,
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
    ...GATE_V2_OPTIONS,
    inputLabel: 'audit_core.wasm',
    brMode: 'required',
    probeAbi: true,
  });
  assert.equal(withoutTwin.pass, false);
  assert.equal(withoutTwin.brTwin.status, 'missing-required');
});

test('M211 core ABI v2 dist pin: committed .wasm.br twin round-trips and matches the core-pack manifest', () => {
  const bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  const brBytes = readBytes(CORE_V2_BR_DIST, 'committed dist-v2 brotli twin');
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  assert.equal(fs.existsSync(CORE_V2_MANIFEST), true, `committed dist-v2 manifest must exist: ${CORE_V2_MANIFEST}`);
  const manifest = JSON.parse(fs.readFileSync(CORE_V2_MANIFEST, 'utf8').replace(/\r\n?/g, '\n'));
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
    readFile: (rel) => fs.readFileSync(path.join(path.dirname(CORE_V2_DIST), rel)),
    expectedBytes: bytes,
  });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.roundTripVerified, true);
});

test('M211/M234 core ABI v2 dist pin: direct WebAssembly instantiation probes live namespace ABI versions and session lifecycles', async () => {
  const bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);

  const exported = WebAssembly.Module.exports(module);
  assert.equal(exported.length, 159);
  const functionCount = exported.filter((entry) => entry.kind === 'function').length;
  assert.equal(functionCount, 156);
  const exportedNames = exported.map((entry) => entry.name);
  for (const name of [
    'air_render_text_shadow_count',
    'air_render_text_shadow_ptr',
  ]) {
    assert.ok(exportedNames.includes(name), `dist-v2 must export ${name}`);
  }

  const instance = await WebAssembly.instantiate(module, {});
  const exports = instance.exports;
  assert.equal(exports.air_core_abi_version(), 2);
  assert.equal(exports.air_core_capabilities(), 0xffe);

  // Namespace ABI versions are independent of the core ABI version.
  assert.equal(exports.air_layout_abi_version(), 2);
  assert.equal(exports.air_style_abi_version(), 1);
  assert.equal(exports.air_render_abi_version(), 3);
  assert.equal(exports.air_hit_abi_version(), 1);
  assert.equal(exports.air_svg_abi_version(), 1);
  assert.equal(exports.air_anim_abi_version(), 1);

  // Live session lifecycle through the three new v2 namespaces (0 ok, 1 bad handle).
  for (const prefix of ['hit', 'svg', 'anim']) {
    const newFn = exports[`air_${prefix}_session_new`];
    const freeFn = exports[`air_${prefix}_session_free`];
    assert.equal(typeof newFn, 'function', `air_${prefix}_session_new`);
    assert.equal(typeof freeFn, 'function', `air_${prefix}_session_free`);
    const handle = newFn();
    assert.ok(Number.isInteger(handle) && handle > 0, `air_${prefix}_session_new must return a nonzero handle`);
    assert.equal(freeFn(handle), 0, `air_${prefix}_session_free(handle)`);
    assert.equal(freeFn(handle), 1, `air_${prefix}_session_free double free`);
  }

  // The four v1 namespaces keep their v1 session behavior in the v2 core.
  const layoutHandle = exports.air_layout_session_new();
  assert.ok(Number.isInteger(layoutHandle) && layoutHandle > 0);
  exports.air_layout_session_free(layoutHandle);
  const styleHandle = exports.air_style_session_new();
  assert.ok(Number.isInteger(styleHandle) && styleHandle > 0);
  exports.air_style_session_free(styleHandle);
  const renderHandle = exports.air_render_session_new();
  assert.ok(Number.isInteger(renderHandle) && renderHandle > 0);
  assert.equal(exports.air_render_session_free(renderHandle), 1);

  // Additive layout / render abi-v2 exports are live and callable.
  assert.equal(exports.air_layout_glyphs_stride(), 64);
  assert.equal(exports.air_layout_glyphs_count(0), 0);
  assert.equal(exports.air_layout_text_out_len(0), 0);
  assert.equal(exports.air_render_clip_table_height(0), 0);
  assert.equal(exports.air_render_clip_table_len(0), 0);
  assert.equal(exports.air_render_draw_item_count(0), 0);
  assert.equal(exports.air_render_text_shadow_count(0), 0);
  assert.equal(exports.air_render_text_shadow_ptr(0), 0);
});

test('M211/M234 core ABI v2 dist pin: verify-wasm / build-wasm --verify-only / check-core CLI agree on dist-v2', () => {
  const bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');

  const summarize = verifyCoreWasm(bytes, { abi: 2 });
  assert.equal(summarize.abi, 2);
  assert.equal(summarize.exportCount, 159);
  assert.equal(summarize.functions.length, 156);
  assert.equal(summarize.abiVersion, 2);
  assert.equal(summarize.capabilities, 0xffe);
  assert.equal(summarize.imports, 0);
  assert.equal(summarize.memories, 1);
  assert.throws(() => verifyCoreWasm(bytes, { abi: 1 }), /function export mismatch: expected 109, got 156/);

  const verifyCli = runNode(VERIFY_CLI, ['--abi', '2', CORE_V2_DIST]);
  assert.equal(verifyCli.status, 0, `${verifyCli.stdout}\n${verifyCli.stderr}`);
  const verifyJson = JSON.parse(verifyCli.stdout);
  assert.equal(verifyJson.abi, 2);
  assert.equal(verifyJson.exportCount, 159);
  assert.equal(verifyJson.functions.length, 156);
  assert.equal(verifyJson.abiVersion, 2);
  assert.equal(verifyJson.capabilities, 0xffe);

  const buildCli = runNode(BUILD_CLI, ['--verify-only', '--abi', '2']);
  assert.equal(buildCli.status, 0, `${buildCli.stdout}\n${buildCli.stderr}`);
  const buildJson = JSON.parse(buildCli.stdout);
  assert.equal(buildJson.mode, 'verify-only');
  assert.equal(buildJson.abi, 2);
  assert.equal(buildJson.exportCount, 159);
  assert.equal(buildJson.abiVersion, 2);
  assert.equal(buildJson.capabilities, 0xffe);

  withTempDir('m234-core-v2-expect-', (dir) => {
    const expectPath = path.join(dir, 'expected-v2-159.json');
    fs.writeFileSync(expectPath, `${JSON.stringify({ exports: V2_EXPECTED_EXPORTS_159 })}\n`);
    const gateCli = runNode(CHECK_CORE_CLI, [
      CORE_V2_DIST, '--abi', '2', '--br-required', '--probe-abi', '--expect-file', expectPath,
    ]);
    assert.equal(gateCli.status, 0, `${gateCli.stdout}\n${gateCli.stderr}`);
    assert.match(gateCli.stdout, /abiProfile abi=2 abiVersion=2 capabilities=4094/);
    assert.match(gateCli.stdout, /exports expected=159 actual=159/);
    assert.match(gateCli.stdout, /brTwin mode=required status=ok/);
    assert.match(gateCli.stdout, /abiProbe status=ok abiVersion=2 capabilities=4094/);

    // M238: the default pinned gate carries the 159-export v2 surface, so
    // dist-v2 passes --abi 2 without any --expect-file override.
    const pinnedCli = runNode(CHECK_CORE_CLI, [CORE_V2_DIST, '--abi', '2', '--br-required', '--probe-abi']);
    assert.equal(EXPECTED_EXPORT_COUNT_V2, 159);
    assert.equal(pinnedCli.status, 0, `${pinnedCli.stdout}\n${pinnedCli.stderr}`);
    assert.match(pinnedCli.stdout, /exports expected=159 actual=159/);
    assert.match(pinnedCli.stdout, /brTwin mode=required status=ok/);
    assert.match(pinnedCli.stdout, /abiProbe status=ok abiVersion=2 capabilities=4094/);
  });
});

test('M211/M234 v1 dist unchanged: committed v1 artifact still pins 112 exports / abi 1 / 0x7e and carries no v2 exports', async () => {
  const v1Bytes = readBytes(CORE_V1_DIST, 'committed v1 dist wasm');
  const v2Bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  assert.notDeepEqual(v1Bytes, v2Bytes, 'v1 and v2 artifacts must be distinct builds');

  const v1 = verifyCoreWasm(v1Bytes, { abi: 1 });
  assert.equal(v1.abi, 1);
  assert.equal(v1.exportCount, 112);
  assert.equal(v1.functions.length, 109);
  assert.equal(v1.abiVersion, 1);
  assert.equal(v1.capabilities, 0x7e);
  assert.equal(v1.imports, 0);
  assert.equal(v1.memories, 1);
  assert.throws(() => verifyCoreWasm(v1Bytes, { abi: 2 }), /function export mismatch: expected 156, got 109/);

  const report = await evaluateCoreGate(v1Bytes, { probeAbi: true });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.equal(report.exports.expectedCount, 112);
  assert.equal(report.exports.actualCount, 112);
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: 1,
    capabilities: 0x7e,
    error: null,
  });

  const { instance } = await WebAssembly.instantiate(v1Bytes, {});
  const exports = instance.exports;
  assert.equal(exports.air_core_abi_version(), 1);
  assert.equal(exports.air_core_capabilities(), 0x7e);
  const names = Object.keys(exports);
  assert.equal(names.length, 112);
  for (const added of [
    'air_layout_glyphs_count',
    'air_layout_set_text_options',
    'air_layout_text_out_ptr',
    'air_render_set_side_tables',
    'air_render_clip_table_ptr',
    'air_render_draw_items_ptr',
    'air_render_text_shadow_count',
    'air_render_text_shadow_ptr',
    'air_hit_abi_version',
    'air_svg_abi_version',
    'air_anim_abi_version',
  ]) {
    assert.equal(names.includes(added), false, `v1 dist must not export ${added}`);
  }
  // Since M211 only added the opt-in `abi-v2` feature, the default v1
  // profile keeps its exact export surface: 112 = 109 functions + 3 linker.
  const v2 = verifyCoreWasm(v2Bytes, { abi: 2 });
  const v2FunctionNames = new Set(v2.functions);
  const v1FunctionNames = new Set(v1.functions);
  for (const name of v1FunctionNames) {
    assert.ok(v2FunctionNames.has(name), `v2 artifact must preserve v1 export ${name}`);
  }
  assert.equal(v2FunctionNames.size - v1FunctionNames.size, 47);
});

test('M251 core ABI v2 dist pin: dist-v2 is rejected under --abi 3 and the v3 table stays strictly additive', async () => {
  const bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  assert.equal(EXPECTED_EXPORT_COUNT_V3, 175);
  assert.equal(EXPECTED_EXPORTS_V3.length, 175);
  assert.equal(EXPECTED_EXPORTS_V3.filter((e) => e.kind === 'function').length, 172);

  // v2 is a strict subset of v3: 16 added handoff exports.
  const v2Names = new Set(EXPECTED_EXPORTS_V2.map((e) => e.name));
  const v3Names = new Set(EXPECTED_EXPORTS_V3.map((e) => e.name));
  for (const name of v2Names) assert.ok(v3Names.has(name), `v3 must keep v2 export ${name}`);
  assert.equal(v3Names.size - v2Names.size, 16);

  const asV3 = await evaluateCoreGate(bytes, { abi: 3, probeAbi: true });
  assert.equal(asV3.pass, false);
  assert.ok(asV3.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(asV3.exports.missing.length, 16);
  assert.equal(asV3.abiProbe.status, 'abi-mismatch');
  assert.throws(() => verifyCoreWasm(bytes, { abi: 3 }), /function export mismatch: expected 172, got 156/);

  // v2 stays green under --abi 2 (159 exports / abi 2 / 0xffe).
  const asV2 = await evaluateCoreGate(bytes, { abi: 2, probeAbi: true });
  assert.equal(asV2.pass, true, JSON.stringify(asV2.failures));
  assert.deepEqual(asV2.abiProfile, { abi: 2, abiVersion: 2, capabilities: 0xffe });
});
