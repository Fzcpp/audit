import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';

import {
  ABI_PROFILES,
  EXPECTED_EXPORTS,
  EXPECTED_EXPORTS_V5,
  EXPECTED_EXPORT_COUNT,
  EXPECTED_EXPORT_COUNT_V5,
  GATE_SCHEMA,
  KNOWN_CAPABILITIES_V5,
  evaluateCoreGate,
  formatReport,
  namespaceOf,
  normalizeExpectedList,
  parseExpectFileDocument,
  parseWasm,
  resolveAbiProfile,
  sha256Hex,
} from '../../tools/air-core-gate/core-gate.mjs';
import {
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_REQUIRED_EXPORTS_V5,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  buildWasm,
  codeSection,
  customSection,
  datacountSection,
  exportSection,
  functionSection,
  headerBytes,
  memorySection,
  rawSection,
  signedConstReturnBody,
  typeSection,
} from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const DIST_V5_REL = 'crates/audit-core/dist-v5/audit_core.wasm';
const DIST_V5_PATH = path.join(AUDIT_DIR, DIST_V5_REL);

function passingExports() {
  return EXPECTED_EXPORTS.map((e) => ({ name: e.name, kind: e.kind }));
}

function passingWasm({ abiVersion = 5, capabilities = KNOWN_CAPABILITIES_V5, ...overrides } = {}) {
  const exportsList = overrides.exports ?? passingExports();
  const funcs = exportsList.filter((e) => e.kind === 'function');
  return buildWasm({
    globals: 0,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    ...overrides,
    exports: exportsList,
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
  });
}

function partialNamespaceWasm(namespaces) {
  const keep = new Set(namespaces);
  const entries = EXPECTED_EXPORTS.filter((e) => e.namespace !== 'core' && (e.namespace === 'host' || keep.has(e.namespace)));
  return buildWasm({
    exports: entries.map((e) => ({ name: e.name, kind: e.kind })),
    globals: 0,
    functionBodies: entries.filter((e) => e.kind === 'function').map(() => [0x0b]),
  });
}

test('ABI 5 expected list pins 322 entries (321 functions + 1 host) and agrees with core-loader *_V5 tables', () => {
  assert.equal(EXPECTED_EXPORT_COUNT, 322);
  assert.equal(EXPECTED_EXPORT_COUNT_V5, EXPECTED_EXPORT_COUNT);
  assert.equal(EXPECTED_EXPORTS.length, 322);
  assert.equal(EXPECTED_EXPORTS_V5, EXPECTED_EXPORTS);
  const names = EXPECTED_EXPORTS.map((e) => e.name);
  assert.equal(new Set(names).size, 322, 'expected names must be unique');
  assert.ok(names.includes('air_core_abi_version'));
  assert.ok(names.includes('air_core_capabilities'));
  assert.deepEqual(
    EXPECTED_EXPORTS.filter((e) => e.kind !== 'function').map((e) => `${e.name}:${e.kind}`),
    ['memory:memory'],
  );
  assert.equal(EXPECTED_EXPORTS.filter((e) => e.kind === 'global').length, 0);
  const counts = {};
  for (const e of EXPECTED_EXPORTS) counts[e.namespace] = (counts[e.namespace] ?? 0) + 1;
  assert.deepEqual(counts, {
    core: 2,
    arena: 7,
    layout: 54,
    style: 101,
    render: 101,
    font: 18,
    hit: 11,
    svg: 15,
    anim: 12,
    host: 1,
  });
  assert.deepEqual(Object.keys(counts).sort(), [
    'anim', 'arena', 'core', 'font', 'hit', 'host', 'layout', 'render', 'style', 'svg',
  ]);

  const gateFns = EXPECTED_EXPORTS.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  assert.deepEqual(gateFns, [...CORE_FUNCTION_EXPORTS_V5].sort());
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 321);
  assert.deepEqual(
    EXPECTED_EXPORTS.map((e) => e.name).sort(),
    [...CORE_REQUIRED_EXPORTS_V5].sort(),
  );

  assert.deepEqual(Object.keys(ABI_PROFILES), ['5']);
  assert.equal(ABI_PROFILES[5].abi, 5);
  assert.equal(ABI_PROFILES[5].abiVersion, 5);
  assert.equal(ABI_PROFILES[5].capabilities, KNOWN_CAPABILITIES_V5);
  assert.equal(KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal(ABI_PROFILES[5].exportCount, 322);
  assert.equal(ABI_PROFILES[5].functionCount, 321);
  assert.equal(ABI_PROFILES[5].optionalExportCount, 0);
  assert.equal(resolveAbiProfile(undefined), ABI_PROFILES[5]);
  assert.equal(resolveAbiProfile(null), ABI_PROFILES[5]);
  assert.equal(resolveAbiProfile(5), ABI_PROFILES[5]);
});

test('gate resolveAbiProfile and evaluateCoreGate reject retired abi 1, 2, 3 and 4 with TypeError', async () => {
  for (const abi of [1, 2, 3, 4, 0, 6, '5', true]) {
    assert.throws(() => resolveAbiProfile(abi), TypeError);
    await assert.rejects(evaluateCoreGate(passingWasm(), { abi }), TypeError);
  }
});

test('ABI 5 expected list anchors exactly to committed crates/audit-core/dist-v5/audit_core.wasm', () => {
  const bytes = fs.readFileSync(DIST_V5_PATH);
  const parsed = parseWasm(bytes);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.imports.length, 0, 'dist-v5 must have 0 imports');
  assert.equal(parsed.memories.length, 1, 'dist-v5 must define exactly 1 memory');

  const platform = WebAssembly.Module.exports(new WebAssembly.Module(bytes))
    .map((e) => `${e.name}:${e.kind}`).sort();
  const mine = parsed.exports.map((e) => `${e.name}:${e.kind}`).sort();
  assert.equal(platform.length, 322);
  assert.equal(platform.filter((entry) => entry.endsWith(':global')).length, 0);
  assert.deepEqual(mine, platform, 'hand parser must agree with WebAssembly.Module on dist-v5');

  const expectedMap = new Map(EXPECTED_EXPORTS.map((e) => [e.name, e.kind]));
  assert.equal(expectedMap.size, 322);
  for (const e of parsed.exports) {
    assert.equal(expectedMap.get(e.name), e.kind, `kind drift on ${e.name}`);
  }
  assert.equal(mine.length, expectedMap.size);
});

test('M111 namespaceOf buckets every ABI 5 prefixed family and host exports', () => {
  assert.equal(namespaceOf('air_core_abi_version'), 'core');
  assert.equal(namespaceOf('air_core_capabilities'), 'core');
  assert.equal(namespaceOf('air_arena_segment_ptr'), 'arena');
  assert.equal(namespaceOf('air_layout_session_new'), 'layout');
  assert.equal(namespaceOf('air_style_resolve'), 'style');
  assert.equal(namespaceOf('air_render_build'), 'render');
  assert.equal(namespaceOf('fs_parse_face'), 'font');
  assert.equal(namespaceOf('air_hit_test'), 'hit');
  assert.equal(namespaceOf('air_svg_serialize'), 'svg');
  assert.equal(namespaceOf('air_anim_sample'), 'anim');
  assert.equal(namespaceOf('memory'), 'host');
  assert.equal(namespaceOf('__data_end'), 'host');
  assert.equal(namespaceOf('__heap_base'), 'host');
  assert.equal(namespaceOf('something_else'), 'other');
});

test('gate passes on committed dist-v5 with probeAbi and optional br twin', async () => {
  const bytes = fs.readFileSync(DIST_V5_PATH);
  const report = await evaluateCoreGate(bytes, {
    abi: 5,
    inputLabel: 'audit_core.wasm',
    probeAbi: true,
  });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.equal(report.abiProfile.abi, 5);
  assert.equal(report.abiProfile.abiVersion, 5);
  assert.equal(report.abiProfile.capabilities, 0x7ffffffe);
  assert.deepEqual(report.abiProbe, { status: 'ok', abiVersion: 5, capabilities: 0x7ffffffe, error: null });
  assert.equal(report.exports.expectedCount, 322);
  assert.equal(report.exports.actualCount, 322);
  assert.deepEqual(report.exports.missing, []);
  assert.deepEqual(report.exports.extra, []);
  assert.equal(report.exports.optionalCount, 0);
  assert.equal(report.exports.optionalGroupPresent, false);
  assert.match(formatReport(report), /pass=true/);

  const twinPath = `${DIST_V5_PATH}.br`;
  if (fs.existsSync(twinPath)) {
    const withTwin = await evaluateCoreGate(bytes, {
      abi: 5,
      probeAbi: true,
      brMode: 'required',
      brBytes: fs.readFileSync(twinPath),
    });
    assert.equal(withTwin.pass, true, JSON.stringify(withTwin.failures));
    assert.equal(withTwin.brTwin.status, 'ok');
    assert.equal(withTwin.brTwin.roundTripOk, true);
  }
});

test('M111 synthetic passing ABI 5 module: all checks pass, deterministic report shape', async () => {
  const wasm = passingWasm();
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
  assert.equal(instance.exports.memory instanceof WebAssembly.Memory, true);
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(instance.exports.air_core_capabilities(), 0x7ffffffe);

  const report = await evaluateCoreGate(wasm, { inputLabel: 'core.wasm', abi: 5 });
  assert.equal(report.schema, GATE_SCHEMA);
  assert.equal(report.evidenceLevel, 'L1-static-bytes');
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.checks.map((c) => `${c.name}=${c.ok}`), [
    'header=true', 'parse=true', 'imports=true', 'memory=true', 'exports=true', 'structure=true', 'brTwin=true',
  ]);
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
  assert.deepEqual(report.abiProfile, { abi: 5, abiVersion: 5, capabilities: 0x7ffffffe });
  assert.equal(report.header.magicOk, true);
  assert.equal(report.header.version, 1);
  assert.equal(report.imports.count, 0);
  assert.equal(report.memory.count, 1);
  assert.equal(report.exports.expectedCount, 322);
  assert.equal(report.exports.actualCount, 322);
  assert.equal(report.exports.optionalCount, 0);
  assert.equal(report.exports.optionalGroupPresent, false);
  assert.equal(report.brTwin.status, 'absent');
  assert.equal(report.abiProbe, null);
  assert.equal(report.input.sha256, sha256Hex(wasm));
  assert.match(formatReport(report), /pass=true/);
});

test('M111 bad magic / bad version / truncated header fail closed with codes', async () => {
  const badMagic = await evaluateCoreGate(passingWasm({ magicBytes: [0x00, 0x61, 0x73, 0x21] }));
  assert.equal(badMagic.pass, false);
  assert.ok(badMagic.failures.some((f) => f.code === 'bad-magic'));
  assert.equal(badMagic.header.magicOk, false);

  const badVersion = await evaluateCoreGate(passingWasm({ version: 2 }));
  assert.equal(badVersion.pass, false);
  assert.ok(badVersion.failures.some((f) => f.code === 'bad-version'));
  assert.equal(badVersion.header.version, 2);

  const truncated = await evaluateCoreGate(Buffer.from([0x00, 0x61, 0x73]));
  assert.equal(truncated.pass, false);
  assert.ok(truncated.failures.some((f) => f.code === 'truncated-header'));
  assert.equal(truncated.checks.find((c) => c.name === 'memory').ok, false);
  assert.ok(truncated.failures.some((f) => f.code === 'memory-count'));
});

test('M111 truncated section body is a coded parse failure, never a pass', async () => {
  const wasm = passingWasm();
  const cut = wasm.subarray(0, wasm.length - 3);
  const report = await evaluateCoreGate(cut);
  assert.equal(report.pass, false);
  assert.ok(report.failures.some((f) => f.code.startsWith('parse:')));
  assert.equal(report.checks.find((c) => c.name === 'parse').ok, false);
});

test('M111 any import fails the zero-import check (function, memory, global)', async () => {
  const withFnImport = await evaluateCoreGate(buildWasm({
    imports: [{ module: 'env', name: 'f', kind: 'function' }],
    exports: [{ name: 'memory', kind: 'memory' }, { name: 'x', kind: 'function', index: 1 }],
    functionBodies: [[0x0b]],
  }));
  assert.equal(withFnImport.pass, false);
  assert.equal(withFnImport.checks.find((c) => c.name === 'imports').ok, false);
  assert.ok(withFnImport.failures.some((f) => f.code === 'imports-present'));
  assert.deepEqual(withFnImport.imports.entries, [{ module: 'env', name: 'f', kind: 'function' }]);

  const withMemImport = await evaluateCoreGate(buildWasm({
    imports: [{ module: 'env', name: 'mem', kind: 'memory', min: 1 }],
    memories: [],
    exports: [],
  }));
  assert.equal(withMemImport.memory.count, 1, 'imported memory still counts toward the total');
  assert.equal(withMemImport.memory.entries[0].imported, true);
  assert.equal(withMemImport.checks.find((c) => c.name === 'imports').ok, false);
});

test('M111 memory gate: zero and two memories fail; memory64/shared fail', async () => {
  const zero = await evaluateCoreGate(buildWasm({ memories: [], exports: [] }));
  assert.equal(zero.memory.count, 0);
  assert.equal(zero.checks.find((c) => c.name === 'memory').ok, false);
  assert.ok(zero.failures.some((f) => f.code === 'memory-count'));

  const two = await evaluateCoreGate(buildWasm({ memories: [{ min: 1 }, { min: 1 }], exports: [] }));
  assert.equal(two.memory.count, 2);
  assert.ok(two.failures.some((f) => f.code === 'memory-count'));

  const mem64 = await evaluateCoreGate(buildWasm({
    memories: [{ min: 1, limitsFlags: 0x04 }],
    exports: [],
  }));
  assert.equal(mem64.checks.find((c) => c.name === 'memory').ok, false);
  assert.ok(mem64.failures.some((f) => f.code === 'memory-flags'));
  assert.equal(mem64.memory.entries[0].memory64, true);
});

test('M111 export gate: missing, extra, kind-mismatch and duplicate exports each fail', async () => {
  const missing = passingExports().filter((e) => e.name !== 'air_core_capabilities');
  const rMissing = await evaluateCoreGate(passingWasm({ exports: missing }));
  assert.equal(rMissing.pass, false);
  assert.deepEqual(rMissing.exports.missing, ['air_core_capabilities']);
  assert.ok(rMissing.failures.some((f) => f.code === 'exports-missing'));

  const rExtra = await evaluateCoreGate(passingWasm({
    exports: [...passingExports(), { name: 'zzz_extra', kind: 'function' }],
  }));
  assert.equal(rExtra.pass, false);
  assert.deepEqual(rExtra.exports.extra, ['zzz_extra']);
  assert.ok(rExtra.failures.some((f) => f.code === 'exports-extra'));

  const kindFlipped = passingExports().map((e) =>
    (e.name === 'memory' ? { name: 'memory', kind: 'function' } : e));
  const rKind = await evaluateCoreGate(passingWasm({ exports: kindFlipped }));
  assert.equal(rKind.pass, false);
  assert.deepEqual(rKind.exports.kindMismatches, [{ name: 'memory', expected: 'memory', actual: 'function' }]);
  assert.ok(rKind.failures.some((f) => f.code === 'exports-kind-mismatch'));

  const rDup = await evaluateCoreGate(passingWasm({
    exports: [...passingExports(), { name: 'air_core_abi_version', kind: 'function' }],
  }));
  assert.equal(rDup.pass, false);
  assert.deepEqual(rDup.exports.duplicates, ['air_core_abi_version']);
  assert.ok(rDup.failures.some((f) => f.code === 'exports-duplicate'));
});

test('synthetic partial-namespace and ABI 1-4 artifacts fail the unified gate on missing exports (strict subset)', async () => {
  const layoutOnly = partialNamespaceWasm(['layout']);
  assert.ok(new WebAssembly.Module(layoutOnly) instanceof WebAssembly.Module);
  const report = await evaluateCoreGate(layoutOnly, { inputLabel: 'layout-only.wasm' });
  assert.equal(report.pass, false);
  assert.deepEqual(report.exports.extra, []);
  assert.equal(report.exports.missing.length, 322 - 54 - 1);
  assert.ok(report.exports.missing.includes('air_core_abi_version'));
  assert.ok(report.exports.missing.includes('air_style_resolve'));
  assert.equal(report.exports.namespaces.layout.present, 54);
  assert.equal(report.exports.namespaces.layout.expected, 54);
  assert.equal(report.exports.namespaces.core.present, 0);
  for (const c of report.checks.filter((x) => x.name !== 'exports')) {
    assert.equal(c.ok, true, `${c.name} should pass on a clean partial module: ${c.detail}`);
  }

  // Synthetic wasm carrying ABI 1-4 probe values with only that era's namespaces fails on missing ABI 5 exports.
  for (const namespaces of [
    ['layout', 'style', 'render', 'font'],
    ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim'],
  ]) {
    const partial = partialNamespaceWasm(namespaces);
    const r = await evaluateCoreGate(partial, { probeAbi: true });
    assert.equal(r.pass, false);
    assert.ok(r.exports.missing.length > 0);
    assert.ok(r.failures.some((f) => f.code === 'exports-missing'));
    assert.equal(r.abiProbe.status, 'missing-export');
  }
});

test('M111 brotli twin: absent-auto passes, absent-required fails, corrupt fails, good twin reports sizes', async () => {
  const wasm = passingWasm();

  const autoAbsent = await evaluateCoreGate(wasm, { brMode: 'auto' });
  assert.equal(autoAbsent.pass, true);
  assert.equal(autoAbsent.brTwin.status, 'absent');

  const requiredAbsent = await evaluateCoreGate(wasm, { brMode: 'required' });
  assert.equal(requiredAbsent.pass, false);
  assert.equal(requiredAbsent.brTwin.status, 'missing-required');
  assert.ok(requiredAbsent.failures.some((f) => f.code === 'br-twin-missing'));

  const offAbsent = await evaluateCoreGate(wasm, { brMode: 'off' });
  assert.equal(offAbsent.pass, true);
  assert.equal(offAbsent.brTwin.status, 'disabled');

  const goodTwin = brotliCompressSync(wasm);
  const good = await evaluateCoreGate(wasm, { brMode: 'required', brBytes: goodTwin });
  assert.equal(good.pass, true);
  assert.equal(good.brTwin.status, 'ok');
  assert.equal(good.brTwin.roundTripOk, true);
  assert.equal(good.brTwin.originalBytes, wasm.length);
  assert.equal(good.brTwin.compressedBytes, goodTwin.length);
  assert.equal(good.brTwin.sha256, sha256Hex(goodTwin));
  assert.ok(good.brTwin.savedBytes > 0);
  assert.ok(good.brTwin.ratio < 1);

  const otherTwin = brotliCompressSync(Buffer.from('not the same wasm at all'));
  const mismatch = await evaluateCoreGate(wasm, { brMode: 'auto', brBytes: otherTwin });
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.brTwin.status, 'mismatch');
  assert.ok(mismatch.failures.some((f) => f.code === 'br-roundtrip-mismatch'));

  const corrupt = await evaluateCoreGate(wasm, {
    brMode: 'auto',
    brBytes: Buffer.from([0xff, 0xff, 0xff, 0xff]),
  });
  assert.equal(corrupt.pass, false);
  assert.equal(corrupt.brTwin.status, 'decompress-failed');
  assert.ok(corrupt.failures.some((f) => f.code === 'br-decompress-failed'));
});

test('M111 ABI probe: calls air_core_* on ABI 5 modules; ABI 1-4 / caps mismatch / bad returns fail closed', async () => {
  const wasm = passingWasm();
  const ok = await evaluateCoreGate(wasm, { probeAbi: true, abi: 5 });
  assert.equal(ok.pass, true, JSON.stringify(ok.failures));
  assert.deepEqual(ok.abiProbe, { status: 'ok', abiVersion: 5, capabilities: 0x7ffffffe, error: null });

  const noProbe = await evaluateCoreGate(wasm, { probeAbi: false });
  assert.equal(noProbe.abiProbe, null);
  assert.equal(noProbe.checks.some((c) => c.name === 'abiProbe'), false);

  // ABI 1, 2, 3 and 4 probe words with their legacy masks fail the ABI 5 probe on
  // a module whose export names/kinds still match (so only abiProbe fails).
  for (const [abiVersion, mask] of [[1, 0x7e], [2, 0xffe], [3, 0x1ffe], [4, 0x7ffe]]) {
    const mismatch = await evaluateCoreGate(passingWasm({ abiVersion, capabilities: mask }), { probeAbi: true });
    assert.equal(mismatch.pass, false);
    assert.equal(mismatch.abiProbe.status, 'abi-mismatch');
    assert.equal(mismatch.abiProbe.abiVersion, abiVersion);
    assert.equal(mismatch.abiProbe.capabilities, mask);
    assert.ok(mismatch.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));
    assert.deepEqual(mismatch.exports.missing, []);
    assert.equal(mismatch.checks.find((c) => c.name === 'exports').ok, true);
  }

  // Wrong capability word on an abi=5 module also fails the probe (static export set still passes).
  const wrongCaps = await evaluateCoreGate(passingWasm({ capabilities: 0x7e }), { probeAbi: true });
  assert.equal(wrongCaps.pass, false);
  assert.equal(wrongCaps.abiProbe.status, 'abi-mismatch');
  assert.equal(wrongCaps.abiProbe.abiVersion, 5);
  assert.equal(wrongCaps.abiProbe.capabilities, 0x7e);

  // air_core_* missing -> probe reports missing-export and fails closed.
  const missing = passingExports().filter((e) => e.name !== 'air_core_abi_version');
  const rMissing = await evaluateCoreGate(passingWasm({ exports: missing }), { probeAbi: true });
  assert.equal(rMissing.pass, false);
  assert.equal(rMissing.abiProbe.status, 'missing-export');
  assert.ok(rMissing.failures.some((f) => f.code === 'abi-probe:missing-export'));

  // Negative return -> invalid-return, never coerced to a pass.
  const rBad = await evaluateCoreGate(buildProbableBadReturnModule(), { probeAbi: true });
  assert.equal(rBad.pass, false);
  assert.equal(rBad.abiProbe.status, 'invalid-return');
  assert.ok(rBad.failures.some((f) => f.code === 'abi-probe:invalid-return'));
});

function buildProbableBadReturnModule() {
  return buildWasm({
    exports: [
      { name: 'air_core_abi_version', kind: 'function' },
      { name: 'air_core_capabilities', kind: 'function' },
      { name: 'memory', kind: 'memory' },
    ],
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: [
      [0x41, 0x7f, 0x0b],
      [0x41, 0x00, 0x0b],
    ],
  });
}

test('M111 normalizeExpectedList / parseExpectFileDocument strictness', () => {
  assert.deepEqual(
    normalizeExpectedList(['a', 'b:function', { name: 'c', kind: 'memory' }]).map((e) => `${e.name}:${e.kind}`),
    ['a:null', 'b:function', 'c:memory'],
  );
  assert.throws(() => normalizeExpectedList([]), /非空数组/);
  assert.throws(() => normalizeExpectedList(['a', 'a']), /重复/);
  assert.throws(() => normalizeExpectedList(['a:bogus']), /kind/);
  assert.throws(() => normalizeExpectedList([{ name: 'a', kind: 'bogus' }]), /kind/);
  assert.throws(() => normalizeExpectedList([42]), /必须是字符串/);
  assert.throws(() => normalizeExpectedList('nope'), /非空数组/);
  assert.equal(parseExpectFileDocument(['x']).length, 1);
  assert.equal(parseExpectFileDocument({ exports: ['x', 'y'] }).length, 2);
  assert.throws(() => parseExpectFileDocument({ nope: [] }), /exports/);
  assert.throws(() => parseExpectFileDocument(42), /exports/);
});

test('M111 custom expected list drives the export comparison (name-only entries)', async () => {
  const wasm = buildWasm({
    exports: [
      { name: 'memory', kind: 'memory' },
      { name: 'only_func', kind: 'function' },
    ],
    functionBodies: [[0x0b]],
  });
  const expected = normalizeExpectedList(['memory', 'only_func']);
  const report = await evaluateCoreGate(wasm, { expected });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.equal(report.exports.expectedCount, 2);
});

test('M111 determinism: identical inputs yield byte-identical JSON reports', async () => {
  const wasm = passingWasm();
  const opts = { inputLabel: 'core.wasm', abi: 5, brMode: 'required', brBytes: brotliCompressSync(wasm), probeAbi: true };
  const a = await evaluateCoreGate(wasm, opts);
  const b = await evaluateCoreGate(wasm, { ...opts });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.pass, true, JSON.stringify(a.failures));
});

test('M111 API misuse throws (bad brMode, malformed expected, non-bytes) instead of passing vacuously', async () => {
  await assert.rejects(() => evaluateCoreGate(passingWasm(), { brMode: 'sometimes' }), /brMode/);
  await assert.rejects(
    () => evaluateCoreGate(passingWasm(), { expected: ['x', 'x'] }),
    /重复/,
  );
  assert.throws(() => parseWasm('not-bytes'), TypeError);
});

// --- M111-r1 P1-1 regression: section order + export index spaces --------

function structureFailure(report) {
  return report.failures.find((f) => f.code === 'export-index-out-of-range' || f.code === 'section-order');
}

test('M111-r1 export function index 999 (only 321 defined) fails closed', async () => {
  const exportsList = passingExports().map((e) =>
    (e.name === 'air_core_abi_version' ? { ...e, index: 999 } : e));
  const wasm = passingWasm({ exports: exportsList });
  assert.throws(() => new WebAssembly.Module(wasm), /out of bounds/);
  const report = await evaluateCoreGate(wasm);
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(report.failures.some((f) => f.code === 'export-index-out-of-range'));
  assert.deepEqual(report.structure.exportIndexErrors, [
    { name: 'air_core_abi_version', kind: 'function', index: 999, spaceSize: 321 },
  ]);
  assert.deepEqual(report.structure.sectionOrderErrors, []);
  assert.ok(structureFailure(report));
});

test('M111-r1 export memory index 7 (only 1 memory) fails closed', async () => {
  const exportsList = passingExports().map((e) =>
    (e.name === 'memory' ? { ...e, index: 7 } : e));
  const wasm = passingWasm({ exports: exportsList });
  assert.throws(() => new WebAssembly.Module(wasm), /invalid exported memory index 7/);
  const report = await evaluateCoreGate(wasm);
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(report.failures.some((f) => f.code === 'export-index-out-of-range'));
  assert.deepEqual(report.structure.exportIndexErrors, [
    { name: 'memory', kind: 'memory', index: 7, spaceSize: 1 },
  ]);
});

test('M111-r1 export-before-memory section order fails with section-order', async () => {
  const wasm = Buffer.concat([
    headerBytes(),
    typeSection(),
    functionSection([0]),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
    memorySection([{ min: 1 }]),
    codeSection([[0x0b]]),
  ]);
  assert.throws(() => new WebAssembly.Module(wasm), /CompileError|invalid exported memory/);
  const report = await evaluateCoreGate(wasm, {
    expected: normalizeExpectedList(['memory:memory', 'only_func:function']),
  });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(report.failures.some((f) => f.code === 'section-order'));
  assert.equal(report.structure.sectionOrderErrors.length, 1);
  assert.match(report.structure.sectionOrderErrors[0].message, /memory/);
});

test('M111-r1 datacount in its legal slot (after element, before code) passes structure', async () => {
  const wasm = Buffer.concat([
    headerBytes(),
    typeSection(),
    customSection('name', Buffer.from([0x00])),
    functionSection([0]),
    memorySection([{ min: 1 }]),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
    datacountSection(0),
    rawSection(10, Buffer.from([0x01, 0x02, 0x00, 0x0b])),
  ]);
  assert.ok(new WebAssembly.Module(wasm) instanceof WebAssembly.Module);
  const report = await evaluateCoreGate(wasm, {
    expected: normalizeExpectedList(['memory:memory', 'only_func:function']),
  });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, true);
});

test('M111-r1 global/table export indexes are validated against measured spaces', async () => {
  const wasmBadGlobal = buildWasm({
    exports: [
      { name: 'memory', kind: 'memory' },
      { name: 'only_func', kind: 'function' },
      { name: 'g', kind: 'global', index: 5 },
    ],
    globals: 2,
    functionBodies: [[0x0b]],
  });
  assert.throws(() => new WebAssembly.Module(wasmBadGlobal), /out of bounds/);
  const rBad = await evaluateCoreGate(wasmBadGlobal, {
    expected: normalizeExpectedList(['memory:memory', 'only_func:function', 'g:global']),
  });
  assert.equal(rBad.pass, false);
  assert.deepEqual(rBad.structure.exportIndexErrors, [
    { name: 'g', kind: 'global', index: 5, spaceSize: 2 },
  ]);

  const base = passingExports();
  const rBadTable = await evaluateCoreGate(buildWasm({
    exports: [...base, { name: 'tbl', kind: 'table', index: 3 }],
    tables: [{ min: 0 }],
    globals: 0,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: base.filter((e) => e.kind === 'function').map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(5);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(0x7ffffffe);
      return [0x0b];
    }),
  }));
  assert.equal(rBadTable.pass, false);
  assert.deepEqual(rBadTable.structure.exportIndexErrors, [
    { name: 'tbl', kind: 'table', index: 3, spaceSize: 1 },
  ]);
});

test('synthetic ABI 1-4 wasm files in a cleaned os.tmpdir() directory fail the gate (never touching crates/ or worktree)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm572-gate-synth-'));
  try {
    for (const [abi, mask] of [[1, 0x7e], [2, 0xffe], [3, 0x1ffe], [4, 0x7ffe]]) {
      // Small module exporting only the two core probes and memory.
      const wasm = buildWasm({
        exports: [
          { name: 'air_core_abi_version', kind: 'function' },
          { name: 'air_core_capabilities', kind: 'function' },
          { name: 'memory', kind: 'memory' },
        ],
        valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
        functionBodies: [signedConstReturnBody(abi), signedConstReturnBody(mask)],
      });
      const file = path.join(dir, `abi-${abi}.wasm`);
      fs.writeFileSync(file, wasm);
      assert.ok(fs.existsSync(file));
      const report = await evaluateCoreGate(fs.readFileSync(file), { probeAbi: true });
      assert.equal(report.pass, false);
      assert.ok(report.exports.missing.length > 0);
      assert.equal(report.abiProbe.status, 'abi-mismatch');
      assert.equal(report.abiProbe.abiVersion, abi);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  assert.equal(fs.existsSync(dir), false);
});
