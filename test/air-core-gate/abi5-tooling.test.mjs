// ABI 5-only tooling / gate tests (ported from retired abi-v2-tooling.test.mjs).
// Pure Node, no Rust toolchain invocation: uses committed dist and synthetic
// fixtures, and checks core-gate / check-core / verify-wasm / build-wasm ABI 5
// profile selection and fail-closed negatives.
// ABI 3/4 references in this file are rejection-only fail-closed pins: the gate
// accepts ABI 5 only, and no positive legacy-profile test remains.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ABI_PROFILES,
  EXPECTED_EXPORTS,
  EXPECTED_EXPORTS_V5,
  EXPECTED_EXPORT_COUNT,
  EXPECTED_EXPORT_COUNT_V5,
  KNOWN_CAPABILITIES_V5,
  evaluateCoreGate,
  formatReport,
  namespaceOf,
  resolveAbiProfile,
} from '../../tools/air-core-gate/core-gate.mjs';
import { parseArgs as parseGateArgs } from '../../tools/air-core-gate/check-core.mjs';
import {
  ABI_PROFILES as VERIFY_ABI_PROFILES,
  EXPECTED_ABI_VERSION_V5,
  EXPECTED_FUNCTION_EXPORTS_V5,
  KNOWN_CAPABILITIES_V5 as VERIFY_KNOWN_CAPABILITIES_V5,
  resolveAbiProfile as resolveVerifyProfile,
  verifyCoreWasm,
} from '../../crates/audit-core/scripts/verify-wasm.mjs';
import {
  buildCargoArgs,
  parseBuildArgs,
} from '../../crates/audit-core/scripts/build-wasm.mjs';
import {
  CORE_ABI_PROFILES as LOADER_ABI_PROFILES,
  CORE_CAPABILITY_BITS_V5,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_NAMESPACE_EXPORTS_V5,
  CORE_REQUIRED_EXPORTS_V5,
  resolveCoreAbiProfile,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_CAP_V5,
  CORE_KNOWN_MASK_V5,
  CORE_NAMESPACE_CAP_V5,
  CORE_NAMESPACE_PREFIX_V5,
} from '../../src/air-kernel-core/capability-router.mjs';
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const VERIFY_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const BUILD_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'build-wasm.mjs');
const CHECK_CORE_CLI = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');
const V5_CORE_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

const V5_HOST_EXPORTS = Object.freeze([
  { name: 'memory', kind: 'memory' },
]);

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function runNode(script, args, timeout = 60000) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
}

function syntheticExports(overrides = {}) {
  return (overrides.exports ?? EXPECTED_EXPORTS).map((e) => (
    typeof e === 'string' ? { name: e, kind: 'function' } : { name: e.name, kind: e.kind }
  ));
}

function syntheticWasm(overrides = {}, exportOverrides = {}) {
  const exports = syntheticExports(exportOverrides);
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

function readV5Dist() {
  assert.equal(fs.existsSync(V5_CORE_DIST), true, `committed v5 dist must exist: ${V5_CORE_DIST}`);
  return fs.readFileSync(V5_CORE_DIST);
}

test('ABI 5 expected tables: core-gate 324+1=325, verify-wasm 325, caps 0x7ffffffe, cross-tool agreement', () => {
  assert.deepEqual(Object.keys(ABI_PROFILES), ['5']);
  assert.equal(EXPECTED_EXPORT_COUNT, 325);
  assert.equal(EXPECTED_EXPORT_COUNT_V5, 325);
  assert.equal(EXPECTED_EXPORTS_V5, EXPECTED_EXPORTS);
  assert.equal(EXPECTED_EXPORTS.length, 325);
  assert.equal(new Set(EXPECTED_EXPORTS.map((e) => e.name)).size, 325);

  const counts = {};
  for (const entry of EXPECTED_EXPORTS) counts[entry.namespace] = (counts[entry.namespace] ?? 0) + 1;
  assert.deepEqual(counts, {
    core: 2,
    arena: 7,
    layout: 54,
    style: 104,
    render: 101,
    font: 18,
    hit: 11,
    svg: 15,
    anim: 12,
    host: 1,
  });
  assert.equal(EXPECTED_EXPORTS.filter((e) => e.kind === 'function').length, 324);
  assert.equal(EXPECTED_EXPORTS.filter((e) => e.kind === 'global').length, 0);
  assert.deepEqual(
    EXPECTED_EXPORTS.filter((e) => e.kind !== 'function').map((e) => `${e.name}:${e.namespace}`),
    ['memory:host'],
  );

  assert.equal(ABI_PROFILES[5].abi, 5);
  assert.equal(ABI_PROFILES[5].abiVersion, 5);
  assert.equal(ABI_PROFILES[5].capabilities, 0x7ffffffe);
  assert.equal(ABI_PROFILES[5].knownCapabilities, 0x7ffffffe);
  assert.equal(KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal(ABI_PROFILES[5].functionCount, 324);
  assert.equal(ABI_PROFILES[5].exportCount, 325);
  assert.equal(ABI_PROFILES[5].optionalExports.length, 0);
  assert.equal(resolveAbiProfile(5), ABI_PROFILES[5]);
  assert.equal(resolveAbiProfile(undefined), ABI_PROFILES[5]);
  for (const legacyAbi of [1, 2, 3, 4, 6, '5']) {
    assert.throws(() => resolveAbiProfile(legacyAbi), /abi/);
  }

  assert.equal(EXPECTED_ABI_VERSION_V5, 5);
  assert.equal(VERIFY_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal(EXPECTED_FUNCTION_EXPORTS_V5.length, 324);
  assert.equal(VERIFY_ABI_PROFILES[5].functionCount, 324);
  assert.equal(VERIFY_ABI_PROFILES[5].exportCount, 325);
  assert.equal(VERIFY_ABI_PROFILES[5].capabilities, 0x7ffffffe);
  assert.equal(resolveVerifyProfile(5), VERIFY_ABI_PROFILES[5]);
  assert.throws(() => resolveVerifyProfile(6), /ABI profile/);

  const sorted = (list) => [...list].sort();
  assert.deepEqual(sorted(EXPECTED_FUNCTION_EXPORTS_V5), sorted(CORE_FUNCTION_EXPORTS_V5));
  assert.deepEqual(sorted(CORE_FUNCTION_EXPORTS_V5), sorted(LOADER_ABI_PROFILES[5].functionExports));
  assert.deepEqual(sorted(CORE_FUNCTION_EXPORTS_V5), sorted(LOADER_ABI_PROFILES[5].functionExports));
  for (const [ns, list] of Object.entries(CORE_NAMESPACE_EXPORTS_V5)) {
    for (const name of list) assert.equal(namespaceOf(name), ns, `${name} namespace`);
  }
  for (const name of CORE_FUNCTION_EXPORTS_V5) {
    assert.notEqual(namespaceOf(name), 'host', `${name} must not be classified as host`);
  }
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 324);
  assert.equal(CORE_REQUIRED_EXPORTS_V5.length, 325);
  assert.equal(CORE_REQUIRED_EXPORTS_V5[324], 'memory');
  assert.equal(resolveCoreAbiProfile(5), LOADER_ABI_PROFILES[5]);
  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, 0x7ffffffe);
  assert.equal(CORE_KNOWN_MASK_V5, 0x7ffffffe);
  assert.equal(CORE_CAP_V5.ARENA_HANDOFF, 0x1000);
  assert.equal(CORE_NAMESPACE_CAP_V5.arena, 0x1000);
  assert.equal(CORE_NAMESPACE_PREFIX_V5.arena, 'air_arena_');
});

test('ABI 5 verifyCoreWasm and verify-wasm CLI --abi 5 accept dist and reject wrong abi/caps/surface', () => {
  const bytes = readV5Dist();
  const verified = verifyCoreWasm(bytes, { abi: 5 });
  assert.equal(verified.abi, 5);
  assert.equal(verified.exportCount, 325);
  assert.equal(verified.functionCount, 324);
  assert.equal(verified.abiVersion, 5);
  assert.equal(verified.capabilities, 0x7ffffffe);
  assert.equal(Object.hasOwn(verified, 'optionalFunctionExports'), false);

  assert.throws(
    () => verifyCoreWasm(syntheticWasm({ capabilities: 0xffe }), { abi: 5 }),
    /air_core_capabilities\(\)=4094, expected 2147483646/,
  );
  assert.throws(
    () => verifyCoreWasm(syntheticWasm({ abiVersion: 2 }), { abi: 5 }),
    /air_core_abi_version\(\)=2, expected 5/,
  );

  const legacySurface = [
    ...EXPECTED_FUNCTION_EXPORTS_V5.slice(0, 156).map((name) => ({ name, kind: 'function' })),
    ...V5_HOST_EXPORTS,
  ];
  const v2LikeBytes = syntheticWasm({ abiVersion: 2, capabilities: 0xffe }, { exports: legacySurface });
  assert.throws(() => verifyCoreWasm(v2LikeBytes, { abi: 5 }), /function export mismatch: expected 324, got 156/);

  withTempDir('abi5-verify-cli-', (dir) => {
    const ok = runNode(VERIFY_CLI, ['--abi', '5', V5_CORE_DIST]);
    assert.equal(ok.status, 0, ok.stderr);
    const json = JSON.parse(ok.stdout);
    assert.equal(json.abi, 5);
    assert.equal(json.exportCount, 325);
    assert.equal(json.abiVersion, 5);
    assert.equal(json.capabilities, 0x7ffffffe);

    const defaultToV5 = runNode(VERIFY_CLI, ['--abi=5']);
    assert.equal(defaultToV5.status, 0, defaultToV5.stderr);
    assert.equal(JSON.parse(defaultToV5.stdout).abi, 5);

    const legacyPath = path.join(dir, 'legacy_surface.wasm');
    fs.writeFileSync(legacyPath, v2LikeBytes);
    const wrong = runNode(VERIFY_CLI, ['--abi', '5', legacyPath]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /function export mismatch/);

    const badAbi = runNode(VERIFY_CLI, ['--abi', '6', V5_CORE_DIST]);
    assert.equal(badAbi.status, 1);
    assert.match(badAbi.stderr, /--abi/);
  });
});

test('ABI 5 build-wasm args and --verify-only CLI select dist without any --features flag', () => {
  const args = parseBuildArgs(['--abi', '5', '--out-dir', path.join('out', 'custom-v5'), '--deterministic']);
  assert.equal(args.abi, 5);
  assert.equal(args.deterministic, true);
  assert.ok(args.outDir.endsWith(path.join('out', 'custom-v5')));

  const defaultOut = parseBuildArgs(['--abi=5']);
  assert.equal(defaultOut.abi, 5);
  assert.ok(defaultOut.outDir.endsWith(path.join('crates', 'audit-core', 'dist')));

  const cargoArgs = buildCargoArgs({ abi: 5 });
  assert.ok(cargoArgs.includes('--locked'));
  assert.ok(cargoArgs.includes('--offline'));
  assert.equal(cargoArgs.includes('--features'), false, 'unified core has no abi-v5 meta-feature; build args must omit --features');
  assert.equal(cargoArgs.join(' ').includes('abi-v5'), false);

  assert.throws(() => parseBuildArgs(['--abi', '6']), /--abi/);
  assert.throws(() => buildCargoArgs({ abi: 6 }), /core ABI profile/);
  assert.throws(() => parseBuildArgs(['--deterministic', '--verify-only']), /mutually exclusive/);

  withTempDir('abi5-build-verify-', (dir) => {
    fs.writeFileSync(path.join(dir, 'audit_core.wasm'), syntheticWasm());
    const ok = runNode(BUILD_CLI, ['--verify-only', '--abi', '5', '--out-dir', dir]);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.mode, 'verify-only');
    assert.equal(parsed.abi, 5);
    assert.equal(parsed.exportCount, 325);
    assert.equal(parsed.abiVersion, 5);
    assert.equal(parsed.capabilities, 0x7ffffffe);

    const missing = runNode(BUILD_CLI, ['--verify-only', '--abi', '5', '--out-dir', path.join(dir, 'missing')]);
    assert.equal(missing.status, 1);
  });
});

test('ABI 5 core-gate passes synthetic 325-export abi 5 / 0x7ffffffe module and dist', async () => {
  const report = await evaluateCoreGate(syntheticWasm(), { abi: 5, probeAbi: true, brMode: 'off' });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.abiProfile, { abi: 5, abiVersion: 5, capabilities: 0x7ffffffe });
  assert.equal(report.exports.expectedCount, 325);
  assert.equal(report.exports.actualCount, 325);
  assert.equal(report.exports.optionalCount, 0);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.deepEqual(report.exports.namespaces, {
    anim: { expected: 12, present: 12 },
    arena: { expected: 7, present: 7 },
    core: { expected: 2, present: 2 },
    font: { expected: 18, present: 18 },
    hit: { expected: 11, present: 11 },
    host: { expected: 1, present: 1 },
    layout: { expected: 54, present: 54 },
    render: { expected: 101, present: 101 },
    style: { expected: 104, present: 104 },
    svg: { expected: 15, present: 15 },
  });
  assert.deepEqual(report.abiProbe, {
    status: 'ok',
    abiVersion: 5,
    capabilities: 0x7ffffffe,
    error: null,
  });

  const text = formatReport(report);
  assert.match(text, /abiProfile abi=5 abiVersion=5 capabilities=2147483646/);
  assert.match(text, /exports expected=325 actual=325/);

  const distReport = await evaluateCoreGate(readV5Dist(), { abi: 5, probeAbi: true, brMode: 'off' });
  assert.equal(distReport.pass, true, JSON.stringify(distReport.failures));
  assert.equal(distReport.abiProbe.capabilities, 0x7ffffffe);

  for (const legacyAbi of [1, 2, 3, 4]) {
    await assert.rejects(() => evaluateCoreGate(readV5Dist(), { abi: legacyAbi }), TypeError);
  }
});

test('ABI 5 core-gate negatives: missing exports, extra export, abi/caps mismatch', async () => {
  for (const omit of [
    'air_arena_segment_ptr',
    'air_layout_text_measure',
    'air_style_inline_parse_css_text',
    'air_render_group_bounds_compute',
    'fs_atlas_plan',
    'air_hit_test',
    'air_svg_query_run',
    'air_anim_sample',
  ]) {
    const exports = EXPECTED_EXPORTS.filter((e) => e.name !== omit);
    const report = await evaluateCoreGate(syntheticWasm({}, { exports }), { abi: 5 });
    assert.equal(report.pass, false, `omitting ${omit} must fail`);
    assert.deepEqual(report.exports.missing, [omit]);
    assert.ok(report.failures.some((f) => f.code === 'exports-missing'));
  }

  const extra = [...EXPECTED_EXPORTS, { name: 'air_core_extra_probe', kind: 'function', namespace: 'core' }];
  const extraReport = await evaluateCoreGate(syntheticWasm({}, { exports: extra }), { abi: 5 });
  assert.equal(extraReport.pass, false);
  assert.deepEqual(extraReport.exports.extra, ['air_core_extra_probe']);
  assert.ok(extraReport.failures.some((f) => f.code === 'exports-extra'));

  const wrongCaps = await evaluateCoreGate(syntheticWasm({ capabilities: 0x7ffe }), { abi: 5, probeAbi: true });
  assert.equal(wrongCaps.pass, false);
  assert.equal(wrongCaps.abiProbe.status, 'abi-mismatch');
  assert.ok(wrongCaps.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));

  const wrongAbi = await evaluateCoreGate(syntheticWasm({ abiVersion: 4 }), { abi: 5, probeAbi: true });
  assert.equal(wrongAbi.pass, false);
  assert.equal(wrongAbi.abiProbe.status, 'abi-mismatch');
});

test('ABI 5 check-core CLI and parseArgs: --abi 5 passes, retired ABI 1-4 and unknown ABI fail with exit 2', () => {
  withTempDir('abi5-check-core-', (dir) => {
    const v5Path = path.join(dir, 'core_v5.wasm');
    fs.writeFileSync(v5Path, syntheticWasm());
    const jsonOut = path.join(dir, 'report.json');
    const ok = runNode(CHECK_CORE_CLI, [v5Path, '--abi', '5', '--probe-abi', '--br-off', '--json-out', jsonOut]);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /abiProfile abi=5 abiVersion=5 capabilities=2147483646/);
    assert.match(ok.stdout, /exports expected=325 actual=325/);
    assert.match(ok.stdout, /abiProbe status=ok abiVersion=5 capabilities=2147483646/);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(report.pass, true);
    assert.deepEqual(report.abiProfile, { abi: 5, abiVersion: 5, capabilities: 0x7ffffffe });
    assert.equal(report.exports.namespaces.arena.expected, 7);

    const defaultOk = runNode(CHECK_CORE_CLI, [V5_CORE_DIST, '--probe-abi', '--br-auto']);
    assert.equal(defaultOk.status, 0, `${defaultOk.stdout}\n${defaultOk.stderr}`);

    const legacyPath = path.join(dir, 'legacy_surface.wasm');
    const legacyExports = [
      ...EXPECTED_FUNCTION_EXPORTS_V5.slice(0, 156).map((name) => ({ name, kind: 'function' })),
      ...V5_HOST_EXPORTS,
    ];
    fs.writeFileSync(legacyPath, syntheticWasm({ abiVersion: 2, capabilities: 0xffe }, { exports: legacyExports }));
    const wrong = runNode(CHECK_CORE_CLI, [legacyPath, '--abi', '5', '--br-off']);
    assert.equal(wrong.status, 1, `${wrong.stdout}\n${wrong.stderr}`);
    assert.match(wrong.stdout, /FAIL exports-missing/);

    for (const badAbi of ['1', '2', '3', '4', '6']) {
      const bad = runNode(CHECK_CORE_CLI, [v5Path, '--abi', badAbi, '--br-off']);
      assert.equal(bad.status, 2, `abi ${badAbi} must exit 2: ${bad.stderr}`);
    }
  });

  assert.equal(parseGateArgs(['x.wasm']).abi, 5);
  assert.equal(parseGateArgs(['x.wasm', '--abi', '5']).abi, 5);
  assert.equal(parseGateArgs(['--abi=5', 'x.wasm']).abi, 5);
  for (const badAbi of ['1', '2', '3', '4', '6']) {
    assert.throws(() => parseGateArgs(['x.wasm', '--abi', badAbi]), /--abi/);
    assert.throws(() => parseGateArgs([`--abi=${badAbi}`, 'x.wasm']), /--abi/);
  }
  assert.throws(() => parseGateArgs(['x.wasm', '--abi', '5', '--abi', '5']), /重复/);
});
