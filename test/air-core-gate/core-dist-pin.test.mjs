// Pin test: the committed tools/air-core-gate must validate the real
// committed unified-core artifact crates/audit-core/dist/audit_core.wasm.
//
// Unlike core-gate.test.mjs (which drives the gate against hand-built
// synthetic modules plus the four standalone kernel dists), this file
// pins the *current* audit-core dist bytes end to end:
//   exports 112, imports 0, memory 1, capabilities 0x7e, deterministic report.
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
import { fileURLToPath } from 'node:url';

import {
  EXPECTED_EXPORT_COUNT,
  GATE_SCHEMA,
  evaluateCoreGate,
  formatReport,
  parseWasm,
} from '../../tools/air-core-gate/core-gate.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CORE_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const CORE_DIST_LABEL = 'audit_core.wasm';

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

test('M147 core dist pin: gate passes on the real audit_core.wasm (exports 112, imports 0, memory 1)', async () => {
  const bytes = readCoreDist();
  const report = await evaluateCoreGate(bytes, {
    inputLabel: CORE_DIST_LABEL,
    brMode: 'auto',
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

  // No brotli twin is committed next to the dist today; auto mode accepts
  // its absence explicitly (the twin, if added later, must round-trip).
  assert.equal(report.brTwin.mode, 'auto');
  assert.equal(report.brTwin.status, 'absent');
  assert.equal(fs.existsSync(`${CORE_DIST}.br`), false, 'pin assumes no committed .wasm.br twin');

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
  assert.match(text, /abiProbe status=ok abiVersion=1 capabilities=126/);
});

test('M147 core dist pin: ABI probe returns abiVersion 1 and capabilities 0x7e', async () => {
  const bytes = readCoreDist();
  const report = await evaluateCoreGate(bytes, {
    inputLabel: CORE_DIST_LABEL,
    brMode: 'auto',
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
  const opts = { inputLabel: CORE_DIST_LABEL, brMode: 'auto', probeAbi: true };
  const a = await evaluateCoreGate(bytes, opts);
  const b = await evaluateCoreGate(bytes, { ...opts });
  assert.equal(a.pass, true, JSON.stringify(a.failures));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(formatReport(a), formatReport(b));

  // The static-only verdict (no probe) must agree on pass/counts and stay
  // deterministic too, so the pin does not depend on probe instantiation.
  const s1 = await evaluateCoreGate(bytes, { inputLabel: CORE_DIST_LABEL, brMode: 'auto' });
  const s2 = await evaluateCoreGate(bytes, { inputLabel: CORE_DIST_LABEL, brMode: 'auto' });
  assert.equal(s1.pass, true, JSON.stringify(s1.failures));
  assert.equal(s1.abiProbe, null);
  assert.equal(JSON.stringify(s1), JSON.stringify(s2));
});
