// Pin test: the committed tools/air-core-gate must validate the real
// committed unified-core artifact crates/audit-core/dist/audit_core.wasm.
//
// Unlike core-gate.test.mjs (which drives the gate against hand-built
// synthetic modules plus the four standalone kernel dists), this file
// pins the *current* audit-core dist bytes end to end:
//   exports 112, imports 0, memory 1, capabilities 0x7e, deterministic report,
//   plus the committed brotli twin audit_core.wasm.br (M173: present and
//   round-tripping in both auto and required modes; twin+wasm refreshed
//   by M179 for the M175/M176/M177 arena-backed kernels, by M195 for
//   the M180 font arena + M182 style UST1 payload kernels, by M227
//   after M209 layout zero-copy inputs + M210 render-plan abi-v2
//   shadows/backgroundLayers, by M224 against the renumbered
//   audit-ust1 gridTracks mask, by M234 against the M213 font /
//   M224 ust1 / M231 render-plan kernels, by M239 against the
//   M229 layout UST1 side-table consumer kernel, by M244 against the
//   M236 style kernel (gridTracks + env() safe-area, 15 `air_style_*`
//   unchanged) after the tower-approved audit-anim-kernel `grid.rs` path
//   include fix, by M251 for the additive core ABI v3 handoff profile
//   (v1 stays 112 exports / abi 1 / 0x7e), by M257 against the
//   M252 style kernel (content/counter resolution + always-on validation;
//   the default-off `content-info` feature adds no exports to the v1 core,
//   style still 15 `air_style_*`; M289 enables it only in `abi-v3`), by M261 against the M258
//   render-plan pseudo-element slice (node kind 2 ::before/::after, item
//   words 68/69, role 8, feature codes 25..28; render still 43
//   `air_render_*`), and by M267 against the M262 render-plan S2a kernel
//   (mirror reattach contract, halo semantics and feature-gated cfg(abi-v2)
//   clip-shape attachment to pseudo/text/descendant items via
//   WalkCtx.inherited_clip_shape; render still 43 `air_render_*`), and by
//   M295 against the current base kernels (M271 layout soft-hyphen line-end
//   / text-align justify / ellipsis provider-glyph contract, M272 style
//   facade gap closure + fail-closed gridStyle alignment; required adding
//   the audit-anim-kernel `contract.rs` path include for the M272
//   values.rs `crate::contract::*` lookups). Export surface stays 112 /
//   abi 1 / 0x7e — size/sha are provenance in README/ABI/manifest, not
//   pinned here). M307 enabled `audit-anim-kernel/anim-v2` in the core
//   `abi-v2` feature and rebuilt only `dist-v2`/`dist-v3`; this v1 artifact
//   is unchanged (still 112 / abi 1 / 0x7e). M331 likewise rebuilt only
//   `dist-v2`/`dist-v3` against the M309 style kernel; this v1 artifact
//   stays the M295 build (112 / abi 1 / 0x7e). M374 likewise rebuilt only
//   `dist-v2`/`dist-v3`/`dist-v4` against the M346/M369 kernels, and M382
//   rebuilt the same three profiles against the M378 render kernel; this v1
//   artifact stays the M295 build (112 / abi 1 / 0x7e).
//
// The static pass proves the byte-level structure (magic/version, zero
// imports, single memory32, exact 112-export pin, section order / index
// spaces) via the hand-rolled parser in core-gate.mjs; the ABI probe
// additionally instantiates the module with zero imports and calls
// air_core_abi_version() / air_core_capabilities(), pinning
// abiVersion=1 and capabilities=0x7e (126). The report bytes are
// asserted identical across repeated evaluations so any drift in the
// gate or the artifact turns this test red.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  EXPECTED_EXPORT_COUNT,
  GATE_SCHEMA,
  evaluateCoreGate,
  formatReport,
  parseWasm,
} from '../../tools/air-core-gate/core-gate.mjs';
import { validateCoreManifest } from '../../tools/wasm-pack/core-pack.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const CORE_BR_DIST = `${CORE_DIST}.br`;
const CORE_DIST_LABEL = 'audit_core.wasm';
const CORE_BR_LABEL = 'audit_core.wasm.br';

// Pinned for core ABI version 1 (crates/audit-core/src/lib.rs):
// bits 1..6 = layout | style | render-plan | font | shared-memory |
// zero-copy-arena; bit 0 and bits 7..31 are reserved.
const PINNED_ABI_VERSION = 1;
const PINNED_CAPABILITIES = 0x7e;
const PINNED_EXPORT_COUNTS_BY_NAMESPACE = {
  core: 2,
  font: 15,
  host: 3,
  layout: 34,
  render: 43,
  style: 15,
};

function readCoreDist() {
  assert.equal(fs.existsSync(CORE_DIST), true, `committed core dist must exist: ${CORE_DIST}`);
  const bytes = fs.readFileSync(CORE_DIST);
  assert.ok(bytes.length > 0, 'committed core dist must be non-empty');
  return bytes;
}

function readCoreBrDist() {
  assert.equal(fs.existsSync(CORE_BR_DIST), true, `committed core brotli twin must exist: ${CORE_BR_DIST}`);
  const bytes = fs.readFileSync(CORE_BR_DIST);
  assert.ok(bytes.length > 0, 'committed core brotli twin must be non-empty');
  return bytes;
}

test('M173 core dist pin: gate passes on the real audit_core.wasm (exports 112, imports 0, memory 1) with committed brotli twin', async () => {
  const bytes = readCoreDist();
  const brBytes = readCoreBrDist();
  const report = await evaluateCoreGate(bytes, {
    inputLabel: CORE_DIST_LABEL,
    brMode: 'auto',
    brBytes,
    brLabel: CORE_BR_LABEL,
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

  // The report describes exactly the committed bytes (no path/timestamp leakage).
  assert.equal(report.input.label, CORE_DIST_LABEL);
  assert.equal(report.input.bytes, bytes.length);

  // Header: \0asm + version 1.
  assert.equal(report.header.magicOk, true);
  assert.equal(report.header.version, 1);
  assert.equal(report.header.versionOk, true);

  // Zero imports of any kind.
  assert.equal(report.imports.count, 0);
  assert.deepEqual(report.imports.entries, []);

  // Exactly one memory32, not shared, and it is the exported `memory`.
  assert.equal(report.memory.count, 1);
  assert.equal(report.memory.exportedCount, 1);
  assert.equal(report.memory.entries.length, 1);
  assert.equal(report.memory.entries[0].imported, false);
  assert.equal(report.memory.entries[0].memory64, false);
  assert.equal(report.memory.entries[0].shared, false);

  // Exact 112-export pin: nothing missing, extra, kind-mismatched or duplicated.
  assert.equal(EXPECTED_EXPORT_COUNT, 112);
  assert.equal(report.exports.expectedCount, 112);
  assert.equal(report.exports.actualCount, 112);
  assert.equal(report.exports.uniqueActualCount, 112);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.kindMismatches, []);
  assert.deepEqual(report.exports.duplicates, []);
  for (const [ns, expected] of Object.entries(PINNED_EXPORT_COUNTS_BY_NAMESPACE)) {
    assert.deepEqual(
      report.exports.namespaces[ns],
      { expected, present: expected },
      `namespace ${ns} must be fully present`,
    );
  }
  assert.deepEqual(
    Object.keys(report.exports.namespaces).sort(),
    Object.keys(PINNED_EXPORT_COUNTS_BY_NAMESPACE).sort(),
  );

  // M173: the brotli twin is committed next to the dist and must
  // round-trip to the exact committed wasm bytes in auto mode.
  assert.equal(fs.existsSync(CORE_BR_DIST), true, 'M173 committed .wasm.br twin must exist');
  assert.equal(report.brTwin.mode, 'auto');
  assert.equal(report.brTwin.label, CORE_BR_LABEL);
  assert.equal(report.brTwin.status, 'ok');
  assert.equal(report.brTwin.roundTripOk, true);
  assert.equal(report.brTwin.bytes, brBytes.length);
  assert.equal(report.brTwin.compressedBytes, brBytes.length);
  assert.equal(report.brTwin.decompressedBytes, bytes.length);
  assert.equal(report.brTwin.originalBytes, bytes.length);
  assert.ok(brBytes.length < bytes.length, 'brotli twin must be smaller than the raw wasm');
  // Independent round-trip: inflate the twin without the gate.
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  // Static structure is clean.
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
  assert.match(text, /exports expected=112 actual=112/);
  assert.match(text, /brTwin mode=auto status=ok/);
  assert.match(text, /abiProbe status=ok abiVersion=1 capabilities=126/);
});

test('M173 core dist pin: required brotli mode passes with the committed twin and fails without it', async () => {
  const bytes = readCoreDist();
  const brBytes = readCoreBrDist();
  const withTwin = await evaluateCoreGate(bytes, {
    inputLabel: CORE_DIST_LABEL,
    brMode: 'required',
    brBytes,
    brLabel: CORE_BR_LABEL,
    probeAbi: true,
  });
  assert.equal(withTwin.pass, true, JSON.stringify(withTwin.failures));
  assert.equal(withTwin.brTwin.mode, 'required');
  assert.equal(withTwin.brTwin.status, 'ok');
  assert.equal(withTwin.brTwin.roundTripOk, true);

  // Missing twin in required mode must fail closed (mutation tooth:
  // removing the twin bytes flips pass to false).
  const withoutTwin = await evaluateCoreGate(bytes, {
    inputLabel: CORE_DIST_LABEL,
    brMode: 'required',
    probeAbi: true,
  });
  assert.equal(withoutTwin.pass, false);
  assert.equal(withoutTwin.brTwin.status, 'missing-required');
});

test('M173 core dist pin: committed .wasm.br twin round-trips and matches the core-pack manifest', () => {
  const bytes = readCoreDist();
  const brBytes = readCoreBrDist();
  assert.deepEqual(brotliDecompressSync(brBytes), bytes);

  const manifestPath = path.join(path.dirname(CORE_DIST), 'wasm-core-pack.manifest.json');
  assert.equal(fs.existsSync(manifestPath), true, `committed core-pack manifest must exist: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/\r\n?/g, '\n'));
  const check = validateCoreManifest(manifest, {
    readFile: (rel) => fs.readFileSync(path.join(path.dirname(CORE_DIST), rel)),
    expectedBytes: bytes,
  });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.roundTripVerified, true);
});

test('M147 core dist pin: ABI probe returns abiVersion 1 and capabilities 0x7e', async () => {
  const bytes = readCoreDist();
  const report = await evaluateCoreGate(bytes, {
    inputLabel: CORE_DIST_LABEL,
    brMode: 'auto',
    brBytes: readCoreBrDist(),
    brLabel: CORE_BR_LABEL,
    probeAbi: true,
  });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: PINNED_ABI_VERSION,
    capabilities: PINNED_CAPABILITIES,
    error: null,
  });

  // Cross-check the probe against a direct instantiation so a gate-side
  // probe regression cannot silently mask a capability change.
  const { instance } = await WebAssembly.instantiate(bytes, {});
  assert.equal(typeof instance.exports.air_core_abi_version, 'function');
  assert.equal(typeof instance.exports.air_core_capabilities, 'function');
  assert.equal(instance.exports.air_core_abi_version(), PINNED_ABI_VERSION);
  assert.equal(instance.exports.air_core_capabilities(), PINNED_CAPABILITIES);
  assert.equal(PINNED_CAPABILITIES, 126);
});

test('M147 core dist pin: hand parser agrees with WebAssembly.Module on the real dist', () => {
  const bytes = readCoreDist();
  const parsed = parseWasm(bytes);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.imports.length, 0);
  assert.equal(parsed.memories.length, 1);
  assert.equal(parsed.exports.length, 112);

  const platformExports = WebAssembly.Module.exports(new WebAssembly.Module(bytes))
    .map((e) => `${e.name}:${e.kind}`)
    .sort();
  const mine = parsed.exports.map((e) => `${e.name}:${e.kind}`).sort();
  assert.deepEqual(mine, platformExports);
  assert.equal(platformExports.length, 112);
  assert.deepEqual(
    WebAssembly.Module.imports(new WebAssembly.Module(bytes)),
    [],
  );
});

test('M147 core dist pin: report is byte-for-byte deterministic across evaluations', async () => {
  const bytes = readCoreDist();
  const brBytes = readCoreBrDist();
  const opts = {
    inputLabel: CORE_DIST_LABEL, brMode: 'auto', brBytes, brLabel: CORE_BR_LABEL, probeAbi: true,
  };
  const a = await evaluateCoreGate(bytes, opts);
  const b = await evaluateCoreGate(bytes, { ...opts });
  assert.equal(a.pass, true, JSON.stringify(a.failures));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(formatReport(a), formatReport(b));

  // The static-only verdict (no probe) must agree on pass/counts and stay
  // deterministic too, so the pin does not depend on probe instantiation.
  const staticOpts = {
    inputLabel: CORE_DIST_LABEL, brMode: 'auto', brBytes, brLabel: CORE_BR_LABEL,
  };
  const s1 = await evaluateCoreGate(bytes, staticOpts);
  const s2 = await evaluateCoreGate(bytes, { ...staticOpts });
  assert.equal(s1.pass, true, JSON.stringify(s1.failures));
  assert.equal(s1.abiProbe, null);
  assert.equal(JSON.stringify(s1), JSON.stringify(s2));
});
