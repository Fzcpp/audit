// M251: pin test for the committed core ABI v3 artifact
// crates/audit-core/dist-v3/audit_core.wasm (+ deterministic .wasm.br twin +
// manifest), built with `build-wasm.mjs --abi 3 --deterministic` from the
// `abi-v3` Cargo feature (implies `abi-v2`):
//   175 exports = 172 functions + memory / __data_end / __heap_base,
//   0 imports, ABI version 3, capabilities 0x1ffe (bits 1..12, bit 12
//   CAP_ARENA_HANDOFF 0x1000).
//   172 functions = core 2 + arena 7 + layout 44 + style 17 + render 55 +
//   font 15 + hit 11 + svg 9 + anim 12; + 3 linker = 175 exports.
// M257 rebuilt all three profiles deterministically against the M252 style
// kernel (content/counter resolution + always-on validation; default-off
// `content-info` feature not enabled in the core, style stays 17 under
// `abi-v3`): no export drift (175 / 172 / ABI 3 / 0x1ffe).
// M261 rebuilt all three profiles deterministically against the M258
// render-plan pseudo-element slice (node kind 2 ::before/::after, item
// words 68/69, role 8, feature codes 25..28; render stays 55 `air_render_*`
// under `abi-v3`): no export drift (175 / 172 / ABI 3 / 0x1ffe).
// M289 enables `audit-style-kernel/content-info` inside `abi-v3`: the 3
// content-info exports are an optional additive group (all 3 or none; base
// 172 functions / 175 exports stays valid, full trio = 175 functions / 178
// exports). The committed dist-v3 now carries the full trio:
//   178 exports = 175 functions + memory / __data_end / __heap_base,
//   175 functions = core 2 + arena 7 + layout 44 + style 20 + render 55 +
//   font 15 + hit 11 + svg 9 + anim 12.
// M267 rebuilt all three profiles deterministically against the M262
// render-plan S2a kernel (mirror reattach contract, halo semantics and
// feature-gated cfg(abi-v2) clip-shape attachment to pseudo/text/descendant
// items via WalkCtx.inherited_clip_shape; render stays 55 `air_render_*`
// under `abi-v3`): no export drift (175 / 172 / ABI 3 / 0x1ffe).
// M295 rebuilt all three profiles deterministically against the current
// base kernels (M271 layout text gaps justify/ellipsis/soft-hyphen, M272
// style facade gap closure + fail-closed gridStyle alignment, after adding
// the audit-anim-kernel `contract.rs` path include for the M272 values.rs
// `crate::contract::*` lookups): dist-v3 keeps the full content-info trio
// (178 exports / 175 functions / style 20 / ABI 3 / 0x1ffe).
// M307 enabled `audit-anim-kernel/anim-v2` in the core `abi-v2` feature
// (inherited by `abi-v3`) and rebuilt `dist-v2`/`dist-v3` deterministically:
// the linked `air_anim_sample` now accepts flag bits 2 (`ANC1` context) and
// 3 (`ANM1` metadata); export surface unchanged (178 = 175 functions /
// style 20 / ABI 3 / 0x1ffe, 12 `air_anim_*` functions). The v1 `dist/`
// artifact is untouched.
// M331 rebuilt `dist-v2`/`dist-v3` deterministically against the merged
// M309 style kernel (extras-only fail-closed + facade getters, existing
// outputs only): export surface unchanged (178 = 175 functions / style 20 /
// ABI 3 / 0x1ffe); the v1 `dist/` artifact stays untouched.
// M374 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M346 render-plan KG-vis visibility slice and M369 style kernel
// (W3.5 S4b StyleRecord v2 rev2 extras slots): export surface unchanged
// (178 = 175 functions / style 20 / ABI 3 / 0x1ffe); the v1 `dist/` artifact
// stays untouched.
// M382 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M378 render-plan S2f conic/repeating/unit-context slice (render
// abi-v6 default-off in the core, render dist 165900 B / sha256 `f3288340…`):
// export surface unchanged (178 = 175 functions / style 20 / ABI 3 /
// 0x1ffe); the v1 `dist/` artifact stays untouched.
//
// `tools/air-core-gate/core-gate.mjs` and `src/air-kernel-core/core-loader.mjs`
// pin the same 175-export v3 surface, so the real-artifact gate evaluations
// below run against the default --abi 3 pinned table and cross-check it
// against the verify-wasm v3 table.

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
  EXPECTED_EXPORTS_V3_WITH_OPTIONAL,
  EXPECTED_EXPORT_COUNT_V3,
  EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL,
  GATE_SCHEMA,
  V3_OPTIONAL_EXPORT_GROUP_NAMES,
  evaluateCoreGate,
  formatReport,
} from '../../tools/air-core-gate/core-gate.mjs';
import { validateCoreManifest } from '../../tools/wasm-pack/core-pack.mjs';
import {
  EXPECTED_FUNCTION_EXPORTS_V3,
  EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT,
  verifyCoreWasm,
} from '../../crates/audit-core/scripts/verify-wasm.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_V3_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm');
const CORE_V3_BR_DIST = `${CORE_V3_DIST}.br`;
const CORE_V3_MANIFEST = path.join(path.dirname(CORE_V3_DIST), 'wasm-core-pack.manifest.json');
const CORE_V2_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm');
const CORE_V1_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const VERIFY_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const BUILD_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'build-wasm.mjs');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');

const PINNED_ABI_VERSION_V3 = 3;
const PINNED_CAPABILITIES_V3 = 0x1ffe;
const PINNED_EXPORT_COUNTS_V3 = {
  anim: 12,
  arena: 7,
  core: 2,
  font: 15,
  hit: 11,
  host: 3,
  layout: 44,
  render: 55,
  style: 20,
  svg: 9,
};
// 175 function exports (verify-wasm v3-with-content table: 172 base + 3
// optional content-info) + memory / __data_end / __heap_base = 178 exports;
// cross-checked against the gate's default v3 table with the optional group
// present (see the first test) and also usable via --expect-file.
const V3_EXPECTED_EXPORTS_178 = Object.freeze([
  ...EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.map((name) => ({ name, kind: 'function' })),
  { name: 'memory', kind: 'memory' },
  { name: '__data_end', kind: 'global' },
  { name: '__heap_base', kind: 'global' },
]);
const GATE_V3_OPTIONS = Object.freeze({ abi: 3 });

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

test('M251/M289 core ABI v3 dist pin: gate passes on real dist-v3 artifact (178 exports, abi 3, caps 0x1ffe) with committed brotli twin', async () => {
  const bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');
  const brBytes = readBytes(CORE_V3_BR_DIST, 'committed dist-v3 brotli twin');
  const report = await evaluateCoreGate(bytes, {
    ...GATE_V3_OPTIONS,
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

  assert.equal(V3_EXPECTED_EXPORTS_178.length, 178);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V3.length, 172);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.length, 175);
  assert.equal(EXPECTED_EXPORT_COUNT_V3, 175);
  assert.equal(EXPECTED_EXPORTS_V3.length, 175);
  assert.equal(EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL, 178);
  assert.equal(EXPECTED_EXPORTS_V3_WITH_OPTIONAL.length, 178);
  assert.equal(V3_OPTIONAL_EXPORT_GROUP_NAMES.length, 3);
  assert.deepEqual(
    EXPECTED_EXPORTS_V3_WITH_OPTIONAL.map((e) => `${e.name}:${e.kind}`).sort(),
    V3_EXPECTED_EXPORTS_178.map((e) => `${e.name}:${e.kind}`).sort(),
    'default pinned core-gate v3 table with optional content-info must equal the verify-wasm v3-with-content surface',
  );
  assert.equal(report.exports.expectedCount, 178);
  assert.equal(report.exports.actualCount, 178);
  assert.equal(report.exports.uniqueActualCount, 178);
  assert.equal(report.exports.optionalCount, 3);
  assert.equal(report.exports.optionalGroupPresent, true);
  assert.deepEqual(report.exports.optionalGroup.names, [...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort());
  assert.deepEqual(report.exports.optionalGroup.presentNames, [...V3_OPTIONAL_EXPORT_GROUP_NAMES].sort());
  assert.deepEqual(report.exports.optionalGroup.missingNames, []);
  assert.equal(report.exports.optionalGroup.partial, false);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.kindMismatches, []);
  assert.deepEqual(report.exports.duplicates, []);
  for (const [ns, expected] of Object.entries(PINNED_EXPORT_COUNTS_V3)) {
    assert.deepEqual(
      report.exports.namespaces[ns],
      { expected, present: expected },
      `namespace ${ns} must be fully present`,
    );
  }
  assert.deepEqual(
    Object.keys(report.exports.namespaces).sort(),
    Object.keys(PINNED_EXPORT_COUNTS_V3).sort(),
  );

  assert.deepEqual(report.abiProfile, {
    abi: 3,
    abiVersion: PINNED_ABI_VERSION_V3,
    capabilities: PINNED_CAPABILITIES_V3,
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: PINNED_ABI_VERSION_V3,
    capabilities: PINNED_CAPABILITIES_V3,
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
  assert.match(text, /exports expected=178 actual=178/);
  assert.match(text, /optional=3\/3 optionalPresent=true/);
  assert.match(text, /brTwin mode=auto status=ok/);
  assert.match(text, /abiProbe status=ok abiVersion=3 capabilities=8190/);
});

test('M251 core ABI v3 dist pin: required brotli mode passes with the committed twin and fails without it', async () => {
  const bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');
  const brBytes = readBytes(CORE_V3_BR_DIST, 'committed dist-v3 brotli twin');
  const withTwin = await evaluateCoreGate(bytes, {
    ...GATE_V3_OPTIONS,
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
    ...GATE_V3_OPTIONS,
    inputLabel: 'audit_core.wasm',
    brMode: 'required',
    probeAbi: true,
  });
  assert.equal(withoutTwin.pass, false);
  assert.equal(withoutTwin.brTwin.status, 'missing-required');
});

test('M251 core ABI v3 dist pin: committed .wasm.br twin round-trips and matches the core-pack manifest', () => {
  const bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');
  const brBytes = readBytes(CORE_V3_BR_DIST, 'committed dist-v3 brotli twin');
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  assert.equal(fs.existsSync(CORE_V3_MANIFEST), true, `committed dist-v3 manifest must exist: ${CORE_V3_MANIFEST}`);
  const manifest = JSON.parse(fs.readFileSync(CORE_V3_MANIFEST, 'utf8').replace(/\r\n?/g, '\n'));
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
    readFile: (rel) => fs.readFileSync(path.join(path.dirname(CORE_V3_DIST), rel)),
    expectedBytes: bytes,
  });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.roundTripVerified, true);
});

test('M251 core ABI v3 dist pin: direct WebAssembly instantiation probes live namespace ABI versions and arena handoff exports', async () => {
  const bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);

  const exported = WebAssembly.Module.exports(module);
  assert.equal(exported.length, 178);
  const functionCount = exported.filter((entry) => entry.kind === 'function').length;
  assert.equal(functionCount, 175);
  const exportedNames = exported.map((entry) => entry.name);
  for (const name of [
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
  ]) {
    assert.ok(exportedNames.includes(name), `dist-v3 must export ${name}`);
  }

  const instance = await WebAssembly.instantiate(module, {});
  const exports = instance.exports;
  assert.equal(exports.air_core_abi_version(), 3);
  assert.equal(exports.air_core_capabilities(), 0x1ffe);

  // Namespace ABI versions are independent of the core ABI version.
  assert.equal(exports.air_layout_abi_version(), 2);
  assert.equal(exports.air_style_abi_version(), 1);
  assert.equal(exports.air_render_abi_version(), 3);
  assert.equal(exports.air_hit_abi_version(), 1);
  assert.equal(exports.air_svg_abi_version(), 1);
  assert.equal(exports.air_anim_abi_version(), 1);
  assert.equal(exports.air_arena_handoff_abi_version(), 1);

  // Live handoff registry smoke on a fresh instance: empty registry, invalid
  // ids report INVALID_ID (1), a null descriptor pointer reports
  // INVALID_ARGUMENT (9), and a misaligned pointer reports MISALIGNED (4).
  // out_ptr is validated before the segment id, so (0, 0) -> 9.
  assert.equal(exports.air_arena_segment_count(), 0);
  assert.equal(exports.air_arena_segment_epoch(), 0);
  assert.equal(exports.air_arena_segment_desc(0, 0), 9);
  assert.equal(exports.air_arena_segment_desc(1, 0), 9);
  assert.equal(exports.air_arena_segment_ptr(1), 0);
  assert.equal(exports.air_arena_segment_validate(1, 1, 0, 4), 1);
  assert.equal(exports.air_arena_segment_release(0), 1);
  assert.equal(exports.air_arena_segment_release(1), 1);
  const scratch = exports.air_render_input_ensure_capacity(8);
  assert.notEqual(scratch, 0);
  assert.equal(exports.air_arena_segment_desc(1, scratch + 1), 4);
  assert.equal(exports.air_arena_segment_desc(1, scratch), 1);
  assert.equal(exports.air_arena_segment_desc(0, scratch), 1);

  // Live session lifecycle through the v2 namespaces still works in v3.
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
  assert.equal(exports.air_style_content_count(0), 0);
  assert.equal(exports.air_style_content_len(0), 0);
  assert.equal(exports.air_style_content_ptr(0), 0);
  exports.air_style_session_free(styleHandle);
  const renderHandle = exports.air_render_session_new();
  assert.ok(Number.isInteger(renderHandle) && renderHandle > 0);
  assert.equal(exports.air_render_session_free(renderHandle), 1);
});

test('M251/M289 core ABI v3 dist pin: verify-wasm / build-wasm --verify-only / check-core CLI agree on dist-v3', () => {
  const bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');

  const summarize = verifyCoreWasm(bytes, { abi: 3 });
  assert.equal(summarize.abi, 3);
  assert.equal(summarize.exportCount, 178);
  assert.equal(summarize.functions.length, 175);
  assert.equal(summarize.functionCount, 175);
  assert.equal(summarize.abiVersion, 3);
  assert.equal(summarize.capabilities, 0x1ffe);
  assert.equal(summarize.imports, 0);
  assert.equal(summarize.memories, 1);
  assert.equal(summarize.optionalFunctionExports.allPresent, true);
  assert.equal(summarize.optionalFunctionExports.presentCount, 3);
  assert.throws(() => verifyCoreWasm(bytes, { abi: 2 }), /function export mismatch: expected 156, got 175/);
  assert.throws(() => verifyCoreWasm(bytes, { abi: 1 }), /function export mismatch: expected 109, got 175/);

  const verifyCli = runNode(VERIFY_CLI, ['--abi', '3', CORE_V3_DIST]);
  assert.equal(verifyCli.status, 0, `${verifyCli.stdout}\n${verifyCli.stderr}`);
  const verifyJson = JSON.parse(verifyCli.stdout);
  assert.equal(verifyJson.abi, 3);
  assert.equal(verifyJson.exportCount, 178);
  assert.equal(verifyJson.functions.length, 175);
  assert.equal(verifyJson.abiVersion, 3);
  assert.equal(verifyJson.capabilities, 0x1ffe);

  const buildCli = runNode(BUILD_CLI, ['--verify-only', '--abi', '3']);
  assert.equal(buildCli.status, 0, `${buildCli.stdout}\n${buildCli.stderr}`);
  const buildJson = JSON.parse(buildCli.stdout);
  assert.equal(buildJson.mode, 'verify-only');
  assert.equal(buildJson.abi, 3);
  assert.equal(buildJson.exportCount, 178);
  assert.equal(buildJson.abiVersion, 3);
  assert.equal(buildJson.capabilities, 0x1ffe);

  withTempDir('m251-core-v3-expect-', (dir) => {
    const expectPath = path.join(dir, 'expected-v3-178.json');
    fs.writeFileSync(expectPath, `${JSON.stringify({ exports: V3_EXPECTED_EXPORTS_178 })}\n`);
    const gateCli = runNode(CHECK_CORE_CLI, [
      CORE_V3_DIST, '--abi', '3', '--br-required', '--probe-abi', '--expect-file', expectPath,
    ]);
    assert.equal(gateCli.status, 0, `${gateCli.stdout}\n${gateCli.stderr}`);
    assert.match(gateCli.stdout, /abiProfile abi=3 abiVersion=3 capabilities=8190/);
    assert.match(gateCli.stdout, /exports expected=178 actual=178/);
    assert.match(gateCli.stdout, /brTwin mode=required status=ok/);
    assert.match(gateCli.stdout, /abiProbe status=ok abiVersion=3 capabilities=8190/);

    // The default pinned gate carries the base 175-export v3 surface with
    // the optional content-info trio accepted all-or-nothing, so dist-v3
    // (178 exports) passes --abi 3 without any --expect-file override.
    const pinnedCli = runNode(CHECK_CORE_CLI, [CORE_V3_DIST, '--abi', '3', '--br-required', '--probe-abi']);
    assert.equal(EXPECTED_EXPORT_COUNT_V3, 175);
    assert.equal(pinnedCli.status, 0, `${pinnedCli.stdout}\n${pinnedCli.stderr}`);
    assert.match(pinnedCli.stdout, /exports expected=178 actual=178/);
    assert.match(pinnedCli.stdout, /optional=3\/3 optionalPresent=true/);
    assert.match(pinnedCli.stdout, /brTwin mode=required status=ok/);
    assert.match(pinnedCli.stdout, /abiProbe status=ok abiVersion=3 capabilities=8190/);
  });
});

test('M251 v3 dist separation: v2/v1 artifacts are rejected under --abi 3 and dist-v3 is rejected under --abi 2', async () => {
  const v3Bytes = readBytes(CORE_V3_DIST, 'committed dist-v3 wasm');
  const v2Bytes = readBytes(CORE_V2_DIST, 'committed dist-v2 wasm');
  const v1Bytes = readBytes(CORE_V1_DIST, 'committed dist wasm');
  assert.notDeepEqual(v3Bytes, v2Bytes, 'v3 and v2 artifacts must be distinct builds');
  assert.notDeepEqual(v3Bytes, v1Bytes, 'v3 and v1 artifacts must be distinct builds');

  const v3 = verifyCoreWasm(v3Bytes, { abi: 3 });
  const v3FunctionNames = new Set(v3.functions);
  const v2 = verifyCoreWasm(v2Bytes, { abi: 2 });
  const v2FunctionNames = new Set(v2.functions);
  for (const name of v2FunctionNames) {
    assert.ok(v3FunctionNames.has(name), `v3 artifact must preserve v2 export ${name}`);
  }
  assert.equal(v3FunctionNames.size - v2FunctionNames.size, 19);
  const v2ExpectedNames = new Set(EXPECTED_EXPORTS_V2.map((e) => e.name));
  for (const name of v3FunctionNames) {
    if (name.startsWith('air_arena_')) {
      assert.equal(v2ExpectedNames.has(name), false, `v2 table must not contain ${name}`);
    }
  }

  const v2AsV3 = await evaluateCoreGate(v2Bytes, { abi: 3, probeAbi: true });
  assert.equal(v2AsV3.pass, false);
  assert.ok(v2AsV3.failures.some((f) => f.code === 'exports-missing'));
  assert.equal(v2AsV3.exports.missing.length, 16);
  assert.equal(v2AsV3.abiProbe.status, 'abi-mismatch');

  const v3AsV2 = await evaluateCoreGate(v3Bytes, { abi: 2, probeAbi: true });
  assert.equal(v3AsV2.pass, false);
  assert.ok(v3AsV2.failures.some((f) => f.code === 'exports-extra'));
  assert.equal(v3AsV2.exports.extra.length, 19);
  assert.equal(v3AsV2.abiProbe.status, 'abi-mismatch');

  assert.throws(() => verifyCoreWasm(v2Bytes, { abi: 3 }), /function export mismatch: expected 172, got 156/);
  assert.throws(() => verifyCoreWasm(v3Bytes, { abi: 2 }), /function export mismatch: expected 156, got 175/);
  assert.throws(() => verifyCoreWasm(v3Bytes, { abi: 1 }), /function export mismatch: expected 109, got 175/);
});
