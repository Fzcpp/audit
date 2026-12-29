import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';

import {
  EXPECTED_EXPORTS,
  EXPECTED_EXPORT_COUNT,
  GATE_SCHEMA,
  evaluateCoreGate,
  formatReport,
  namespaceOf,
  normalizeExpectedList,
  parseExpectFileDocument,
  parseWasm,
  sha256Hex,
} from '../../tools/air-core-gate/core-gate.mjs';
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

const DIST_CRATES = [
  'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
  'crates/audit-style-kernel/dist/audit_style_kernel.wasm',
  'crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm',
  'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
];

function passingExports() {
  return EXPECTED_EXPORTS.map((e) => ({ name: e.name, kind: e.kind }));
}

function passingWasm(overrides = {}) {
  const funcs = passingExports().filter((e) => e.kind === 'function');
  return buildWasm({
    exports: passingExports(),
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(1);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(0x7e);
      return [0x0b]; // () -> (): bare end
    }),
    ...overrides,
  });
}

test('M111 expected list is exactly 112 with the two air_core_* functions pinned', () => {
  assert.equal(EXPECTED_EXPORT_COUNT, 112);
  assert.equal(EXPECTED_EXPORTS.length, 112);
  const names = EXPECTED_EXPORTS.map((e) => e.name);
  assert.equal(new Set(names).size, 112, 'expected names must be unique');
  assert.ok(names.includes('air_core_abi_version'));
  assert.ok(names.includes('air_core_capabilities'));
  assert.deepEqual(
    EXPECTED_EXPORTS.filter((e) => e.kind !== 'function').map((e) => `${e.name}:${e.kind}`),
    ['memory:memory', '__data_end:global', '__heap_base:global'],
  );
  const counts = {};
  for (const e of EXPECTED_EXPORTS) counts[e.namespace] = (counts[e.namespace] ?? 0) + 1;
  assert.deepEqual(counts, { core: 2, layout: 34, style: 15, render: 43, font: 15, host: 3 });
});

test('M111 expected list anchors to the four committed dist wasm export tables', () => {
  const expected = new Map(EXPECTED_EXPORTS.map((e) => [e.name, e.kind]));
  const union = new Map();
  for (const rel of DIST_CRATES) {
    const bytes = fs.readFileSync(path.join(AUDIT_DIR, rel));
    const parsed = parseWasm(bytes);
    assert.deepEqual(parsed.errors, [], `${rel} must parse cleanly`);
    assert.equal(parsed.imports.length, 0, `${rel} must have 0 imports`);
    assert.equal(parsed.memories.length, 1, `${rel} must define exactly 1 memory`);
    // Cross-check the hand parser against the platform parser.
    const platform = WebAssembly.Module.exports(new WebAssembly.Module(bytes))
      .map((e) => `${e.name}:${e.kind}`).sort();
    const mine = parsed.exports.map((e) => `${e.name}:${e.kind}`).sort();
    assert.deepEqual(mine, platform, `${rel}: hand parser disagrees with WebAssembly.Module`);
    for (const e of parsed.exports) {
      const prev = union.get(e.name);
      assert.ok(prev === undefined || prev === e.kind, `kind conflict on ${e.name} across crates`);
      union.set(e.name, e.kind);
    }
  }
  assert.equal(union.size, 110);
  const absentFromDists = EXPECTED_EXPORTS.filter((e) => !union.has(e.name)).map((e) => e.name).sort();
  assert.deepEqual(absentFromDists, ['air_core_abi_version', 'air_core_capabilities']);
  const extraInDists = [...union.keys()].filter((n) => !expected.has(n)).sort();
  assert.deepEqual(extraInDists, []);
  for (const [name, kind] of union) assert.equal(expected.get(name), kind, `kind drift on ${name}`);
});

test('M111 namespaceOf buckets every prefixed family', () => {
  assert.equal(namespaceOf('air_core_abi_version'), 'core');
  assert.equal(namespaceOf('air_layout_session_new'), 'layout');
  assert.equal(namespaceOf('air_style_resolve'), 'style');
  assert.equal(namespaceOf('air_render_build'), 'render');
  assert.equal(namespaceOf('fs_parse_face'), 'font');
  assert.equal(namespaceOf('memory'), 'host');
  assert.equal(namespaceOf('__heap_base'), 'host');
  assert.equal(namespaceOf('something_else'), 'other');
});

test('M111 synthetic passing module: all checks pass, deterministic report shape', async () => {
  const wasm = passingWasm();
  // The fixture must be a real, instantiable module.
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
  assert.equal(instance.exports.memory instanceof WebAssembly.Memory, true);

  const report = await evaluateCoreGate(wasm, { inputLabel: 'core.wasm' });
  assert.equal(report.schema, GATE_SCHEMA);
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
  assert.equal(report.header.magicOk, true);
  assert.equal(report.header.version, 1);
  assert.equal(report.imports.count, 0);
  assert.equal(report.memory.count, 1);
  assert.equal(report.exports.expectedCount, 112);
  assert.equal(report.exports.actualCount, 112);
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

test('M111 current dist wasm fails the unified gate as a strict subset (missing only)', async () => {
  const layout = fs.readFileSync(path.join(AUDIT_DIR, DIST_CRATES[0]));
  const report = await evaluateCoreGate(layout, { inputLabel: 'audit_layout_kernel.wasm' });
  assert.equal(report.pass, false);
  assert.deepEqual(report.exports.extra, []);
  assert.ok(report.exports.missing.includes('air_core_abi_version'));
  assert.ok(report.exports.missing.includes('air_style_resolve'));
  assert.equal(report.exports.namespaces.layout.present, 34);
  assert.equal(report.exports.namespaces.core.present, 0);
  // Everything except the export set itself passes on a healthy dist wasm.
  for (const c of report.checks.filter((x) => x.name !== 'exports')) {
    assert.equal(c.ok, true, `${c.name} should pass on the layout dist: ${c.detail}`);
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

test('M111 ABI probe: calls air_core_* on the synthetic module; profile mismatch and bad returns fail', async () => {
  const funcs = passingExports().filter((e) => e.kind === 'function');
  const bodies = funcs.map((e) => {
    if (e.name === 'air_core_abi_version') return signedConstReturnBody(1);
    if (e.name === 'air_core_capabilities') return signedConstReturnBody(0x7e);
    return [0x0b];
  });
  const wasm = buildWasm({
    exports: passingExports(),
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: bodies,
  });
  const ok = await evaluateCoreGate(wasm, { probeAbi: true });
  assert.equal(ok.pass, true, JSON.stringify(ok.failures));
  assert.deepEqual(ok.abiProbe, { status: 'ok', abiVersion: 1, capabilities: 0x7e, error: null });

  const noProbe = await evaluateCoreGate(wasm, { probeAbi: false });
  assert.equal(noProbe.abiProbe, null);
  assert.equal(noProbe.checks.some((c) => c.name === 'abiProbe'), false);

  // Probe values that disagree with the ABI v1 profile fail closed (abi/caps
  // assertion); the static export set still matches so only the probe fails.
  const mismatchBodies = funcs.map((e) => {
    if (e.name === 'air_core_abi_version') return signedConstReturnBody(3);
    if (e.name === 'air_core_capabilities') return signedConstReturnBody(42);
    return [0x0b];
  });
  const mismatchWasm = buildWasm({
    exports: passingExports(),
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: mismatchBodies,
  });
  const mismatch = await evaluateCoreGate(mismatchWasm, { probeAbi: true });
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.abiProbe.status, 'abi-mismatch');
  assert.equal(mismatch.abiProbe.abiVersion, 3);
  assert.equal(mismatch.abiProbe.capabilities, 42);
  assert.ok(mismatch.failures.some((f) => f.code === 'abi-probe:abi-mismatch'));

  // air_core_* missing -> probe reports missing-export and fails closed.
  const missing = passingExports().filter((e) => e.name !== 'air_core_abi_version');
  const rMissing = await evaluateCoreGate(
    buildWasm({
      exports: missing,
      globals: 2,
      valueReturningExports: ['air_core_capabilities'],
      functionBodies: bodies.filter((_, i) => funcs[i].name !== 'air_core_abi_version'),
    }),
    { probeAbi: true },
  );
  assert.equal(rMissing.pass, false);
  assert.equal(rMissing.abiProbe.status, 'missing-export');
  assert.ok(rMissing.failures.some((f) => f.code === 'abi-probe:missing-export'));

  // Negative return -> invalid-return, never coerced to a pass.
  const badReturnWasm = buildProbableBadReturnModule();
  const rBad = await evaluateCoreGate(badReturnWasm, { probeAbi: true });
  assert.equal(rBad.pass, false);
  assert.equal(rBad.abiProbe.status, 'invalid-return');
  assert.ok(rBad.failures.some((f) => f.code === 'abi-probe:invalid-return'));
});

function buildProbableBadReturnModule() {
  // (func (export "air_core_abi_version") (result i32) (i32.const -1))
  // (func (export "air_core_capabilities") (result i32) (i32.const 0))
  // (memory (export "memory") 1)
  // Built with the shared fixture builder (correct LEB section sizes).
  return buildWasm({
    exports: [
      { name: 'air_core_abi_version', kind: 'function' },
      { name: 'air_core_capabilities', kind: 'function' },
      { name: 'memory', kind: 'memory' },
    ],
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: [
      [0x41, 0x7f, 0x0b], // i32.const -1; end
      [0x41, 0x00, 0x0b], // i32.const 0; end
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
  const opts = { inputLabel: 'core.wasm', brMode: 'required', brBytes: brotliCompressSync(wasm), probeAbi: true };
  const a = await evaluateCoreGate(wasm, opts);
  const b = await evaluateCoreGate(wasm, { ...opts });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.pass, true, JSON.stringify(a.failures));
});

test('M111 API misuse throws (bad brMode, malformed expected) instead of passing vacuously', async () => {
  await assert.rejects(() => evaluateCoreGate(passingWasm(), { brMode: 'sometimes' }), /brMode/);
  await assert.rejects(
    () => evaluateCoreGate(passingWasm(), { expected: ['x', 'x'] }),
    /重复/,
  );
});

// --- M111-r1 P1-1 regression: section order + export index spaces --------

function structureFailure(report) {
  return report.failures.find((f) => f.code === 'export-index-out-of-range' || f.code === 'section-order');
}

test('M111-r1 export function index 999 (only 109 defined) fails closed', async () => {
  const exports = passingExports().map((e) =>
    (e.name === 'air_core_abi_version' ? { ...e, index: 999 } : e));
  const wasm = passingWasm({ exports });
  // The platform loader must reject this binary -- the gate may not pass it.
  assert.throws(() => new WebAssembly.Module(wasm), /out of bounds/);
  const report = await evaluateCoreGate(wasm);
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(report.failures.some((f) => f.code === 'export-index-out-of-range'));
  assert.deepEqual(report.structure.exportIndexErrors, [
    { name: 'air_core_abi_version', kind: 'function', index: 999, spaceSize: 109 },
  ]);
  assert.deepEqual(report.structure.sectionOrderErrors, []);
});

test('M111-r1 export memory index 7 (only 1 memory) fails closed', async () => {
  const exports = passingExports().map((e) =>
    (e.name === 'memory' ? { ...e, index: 7 } : e));
  const wasm = passingWasm({ exports });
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
  // Hand-assembled out-of-order module: export (7) before memory (5).
  // A custom expect list keeps every other check green so section-order
  // is the sole reason for failure; the platform loader rejects it too.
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
    // code section (id 10) with one empty body: count 1, body size 2 (0 locals + end)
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
  // __heap_base at global index 5 with only 2 defined globals.
  const badGlobal = passingExports().map((e) =>
    (e.name === '__heap_base' ? { ...e, index: 5 } : e));
  const wasmBadGlobal = passingWasm({ exports: badGlobal });
  assert.throws(() => new WebAssembly.Module(wasmBadGlobal), /out of bounds/);
  const rBad = await evaluateCoreGate(wasmBadGlobal);
  assert.equal(rBad.pass, false);
  assert.deepEqual(rBad.structure.exportIndexErrors, [
    { name: '__heap_base', kind: 'global', index: 5, spaceSize: 2 },
  ]);

  // Table space: 1 defined table; exporting index 3 must fail, index 0 passes.
  const base = passingExports();
  const rBadTable = await evaluateCoreGate(buildWasm({
    exports: [...base, { name: 'tbl', kind: 'table', index: 3 }],
    tables: [{ min: 0 }],
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
  }));
  assert.equal(rBadTable.pass, false);
  assert.deepEqual(rBadTable.structure.exportIndexErrors, [
    { name: 'tbl', kind: 'table', index: 3, spaceSize: 1 },
  ]);
});
