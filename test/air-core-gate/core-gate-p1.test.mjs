import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXPECTED_EXPORTS,
  evaluateCoreGate,
  normalizeExpectedList,
  parseWasm,
} from '../../tools/air-core-gate/core-gate.mjs';
import {
  buildWasm,
  constReturnBody,
  codeSection,
  uleb,
  exportSection,
  functionSection,
  globalSection,
  headerBytes,
  memorySection,
  typeSection,
} from './fixtures.mjs';

function passingExports() {
  return EXPECTED_EXPORTS.map((e) => ({ name: e.name, kind: e.kind }));
}

function passingWasm(overrides = {}) {
  const funcs = passingExports().filter((e) => e.kind === 'function');
  return buildWasm({
    exports: passingExports(),
    globals: 0,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return constReturnBody(3);
      if (e.name === 'air_core_capabilities') return constReturnBody(42);
      return [0x0b];
    }),
    ...overrides,
  });
}

function rawGlobalSection(entries) {
  // entries: [{type, mutable, init}] init = instruction bytes without end.
  const parts = [uleb(entries.length)];
  for (const g of entries) {
    parts.push(Buffer.from([g.type, g.mutable ?? 0]), Buffer.from(g.init), Buffer.from([0x0b]));
  }
  return Buffer.concat([uleb(6), uleb(Buffer.concat(parts).length), Buffer.concat(parts)]);
}

function globalModule(globalEntries) {
  return Buffer.concat([
    headerBytes(),
    typeSection(),
    functionSection([0]),
    memorySection([{ min: 1 }]),
    rawGlobalSection(globalEntries),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
    codeSection([[0x0b]]),
  ]);
}

const GLOBAL_EXPECTED = normalizeExpectedList(['memory:memory', 'only_func:function']);

test('M111-r2 P1-A default-112 with NO function section fails closed (spaceSize 0)', async () => {
  const exports = passingExports();
  const wasm = Buffer.concat([
    headerBytes(),
    typeSection(),
    memorySection([{ min: 1 }]),
    globalSection(2),
    exportSection(exports.map((e) => ({ ...e, index: e.kind === 'function' ? 0 : undefined }))),
  ]);
  assert.throws(() => new WebAssembly.Module(wasm), /out of bounds/);
  const parsed = parseWasm(wasm);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.counts.defined.function, null, 'function section absent on clean parse');
  const report = await evaluateCoreGate(wasm);
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(report.failures.some((f) => f.code === 'export-index-out-of-range'));
  const fnErrors = report.structure.exportIndexErrors.filter((e) => e.kind === 'function');
  assert.equal(fnErrors.length, exports.filter((e) => e.kind === 'function').length);
  assert.ok(fnErrors.every((e) => e.spaceSize === 0 && e.index === 0));
  assert.deepEqual(report.structure.sectionOrderErrors, []);
});

test('M111-r2 P1-A default-298 with NO global section fails closed (spaceSize 0)', async () => {
  const funcs = passingExports().filter((e) => e.kind === 'function');
  const exportsWithGlobal = [...passingExports(), { name: 'g_probe', kind: 'global' }];
  const wasm = Buffer.concat([
    headerBytes(),
    typeSection(),
    functionSection(funcs.map((e) => (e.name === 'air_core_abi_version' || e.name === 'air_core_capabilities' ? 1 : 0))),
    memorySection([{ min: 1 }]),
    exportSection(exportsWithGlobal.map((e) => ({ ...e, index: e.kind === 'global' ? 0 : undefined }))),
    codeSection(funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return constReturnBody(3);
      if (e.name === 'air_core_capabilities') return constReturnBody(42);
      return [0x0b];
    })),
  ]);
  assert.throws(() => new WebAssembly.Module(wasm), /out of bounds/);
  const parsed = parseWasm(wasm);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.counts.defined.global, null, 'global section absent on clean parse');
  const report = await evaluateCoreGate(wasm);
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(report.failures.some((f) => f.code === 'export-index-out-of-range'));
  assert.deepEqual(report.structure.exportIndexErrors, [
    { name: 'g_probe', kind: 'global', index: 0, spaceSize: 0 },
  ]);
});

test('M111-r2 P1-A absent table section with a table export fails closed (spaceSize 0)', async () => {
  const wasm = Buffer.concat([
    headerBytes(),
    typeSection(),
    functionSection([0]),
    memorySection([{ min: 1 }]),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
      { name: 'tbl', kind: 'table', index: 0 },
    ]),
    codeSection([[0x0b]]),
  ]);
  assert.throws(() => new WebAssembly.Module(wasm), /out of bounds/);
  const parsed = parseWasm(wasm);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.counts.defined.table, null, 'table section absent on clean parse');
  const report = await evaluateCoreGate(wasm, {
    expected: normalizeExpectedList(['memory:memory', 'only_func:function', 'tbl:table']),
  });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.deepEqual(report.structure.exportIndexErrors, [
    { name: 'tbl', kind: 'table', index: 0, spaceSize: 0 },
  ]);
});

test('M111-r2 P1-A failed parse still skips index validation (no fabricated spaces)', () => {
  // Truncated function section: parse fails, defined count stays null,
  // and exportIndexErrors must stay empty rather than inventing space 0.
  const wasm = Buffer.concat([
    headerBytes(),
    typeSection(),
    Buffer.from([3, 5, 2, 0]), // function section declares 5 bytes, only 2 present
  ]);
  const parsed = parseWasm(wasm);
  assert.ok(parsed.errors.length > 0);
  assert.equal(parsed.counts.defined.function, null);
  assert.deepEqual(parsed.exportIndexErrors, []);
});

test('M111-r2 P1-B defined function type index 99 (2 types) fails closed; in-range passes', async () => {
  const wasmBad = Buffer.concat([
    headerBytes(),
    typeSection(),
    functionSection([99]),
    memorySection([{ min: 1 }]),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
    codeSection([[0x0b]]),
  ]);
  assert.throws(() => new WebAssembly.Module(wasmBad), /no signature at index 99/);
  const reportBad = await evaluateCoreGate(wasmBad, { expected: GLOBAL_EXPECTED });
  assert.equal(reportBad.pass, false, JSON.stringify(reportBad.failures));
  assert.equal(reportBad.checks.find((c) => c.name === 'structure').ok, false);
  assert.ok(reportBad.failures.some((f) => f.code === 'export-index-out-of-range'));
  assert.deepEqual(reportBad.structure.exportIndexErrors, [
    { name: null, kind: 'function', index: 0, typeIndex: 99, spaceSize: 2 },
  ]);
  assert.deepEqual(reportBad.structure.importTypeIndexErrors, []);

  const wasmOk = Buffer.concat([
    headerBytes(),
    typeSection(),
    functionSection([1]),
    memorySection([{ min: 1 }]),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
    codeSection([[0x41, 0x00, 0x0b]]), // () -> i32: i32.const 0; end
  ]);
  assert.ok(new WebAssembly.Module(wasmOk) instanceof WebAssembly.Module);
  const reportOk = await evaluateCoreGate(wasmOk, { expected: GLOBAL_EXPECTED });
  assert.equal(reportOk.pass, true, JSON.stringify(reportOk.failures));
  assert.deepEqual(reportOk.structure.exportIndexErrors, []);
});

test('M111-r2 P1-B function type index fails closed when the type section is absent (spaceSize 0)', async () => {
  const wasm = Buffer.concat([
    headerBytes(),
    functionSection([0]),
    memorySection([{ min: 1 }]),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
    codeSection([[0x0b]]),
  ]);
  assert.throws(() => new WebAssembly.Module(wasm), /no signature at index 0/);
  const parsed = parseWasm(wasm);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.typeCount, null, 'type section absent on clean parse');
  const report = await evaluateCoreGate(wasm, { expected: GLOBAL_EXPECTED });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.deepEqual(report.structure.exportIndexErrors, [
    { name: null, kind: 'function', index: 0, typeIndex: 0, spaceSize: 0 },
  ]);
});

test('M111-r2 P1-B imported function type index outside the type space is reported', async () => {
  const wasm = buildWasm({
    imports: [{ module: 'env', name: 'f', kind: 'function', typeIndex: 99 }],
    exports: [
      { name: 'memory', kind: 'memory' },
      { name: 'x', kind: 'function', index: 1 },
    ],
    functionBodies: [[0x0b]],
  });
  assert.throws(() => new WebAssembly.Module(wasm), /no signature at index 99/);
  const report = await evaluateCoreGate(wasm);
  assert.equal(report.pass, false);
  assert.deepEqual(report.structure.importTypeIndexErrors, [
    { module: 'env', name: 'f', typeIndex: 99, spaceSize: 2 },
  ]);
});

test('M111-r2 P1-B extended-const i32/i64 globals parse clean and pass (platform accepts)', async () => {
  const i32add = globalModule([{ type: 0x7f, init: [0x41, 1, 0x41, 2, 0x6a] }]);
  assert.ok(new WebAssembly.Module(i32add) instanceof WebAssembly.Module);
  const parsedAdd = parseWasm(i32add);
  assert.deepEqual(parsedAdd.errors, []);
  const reportAdd = await evaluateCoreGate(i32add, { expected: GLOBAL_EXPECTED });
  assert.equal(reportAdd.pass, true, JSON.stringify(reportAdd.failures));

  const i64mul = globalModule([{ type: 0x7e, init: [0x42, 2, 0x42, 3, 0x42, 4, 0x7e, 0x7c] }]);
  assert.ok(new WebAssembly.Module(i64mul) instanceof WebAssembly.Module);
  const reportMul = await evaluateCoreGate(i64mul, { expected: GLOBAL_EXPECTED });
  assert.equal(reportMul.pass, true, JSON.stringify(reportMul.failures));
});

test('M111-r2 P1-B v128.const global is accepted by parser and platform', async () => {
  const init = [0xfd, 0x0c, ...Array(16).fill(7)];
  const wasm = globalModule([{ type: 0x7b, init }]);
  assert.ok(new WebAssembly.Module(wasm) instanceof WebAssembly.Module);
  const parsed = parseWasm(wasm);
  assert.deepEqual(parsed.errors, []);
  const report = await evaluateCoreGate(wasm, { expected: GLOBAL_EXPECTED });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.equal(parsed.counts.defined.global, 1);
});

test('M111-r3 ref.null with multi-byte heap-type index 128 fails closed on range (M111-r2 shape parse stays clean)', async () => {
  const wasm = globalModule([{ type: 0x70, init: [0xd0, 0x80, 0x01] }]);
  assert.throws(() => new WebAssembly.Module(wasm), /Type index 128 is out of bounds/);
  const parsed = parseWasm(wasm);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.counts.defined.global, 1);
  assert.deepEqual(parsed.globalInitOperandErrors, [
    { global: 0, op: 'ref.null', index: 128, spaceSize: 2 },
  ]);
  const report = await evaluateCoreGate(wasm, { expected: GLOBAL_EXPECTED });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.deepEqual(report.structure.globalInitOperandErrors, [
    { global: 0, op: 'ref.null', index: 128, spaceSize: 2 },
  ]);
  assert.ok(report.failures.some((f) => f.code === 'global-init-operand-out-of-range'));
});

test('M111-r2 P1-B unsupported global init opcodes fail closed (f32.add, bad 0xfd lane)', async () => {
  const f32add = globalModule([{ type: 0x7d, init: [0x43, 0, 0, 0, 0, 0x43, 0, 0, 0, 0, 0x92] }]);
  assert.throws(() => new WebAssembly.Module(f32add), /not allowed in constant/);
  const parsedF32 = parseWasm(f32add);
  assert.equal(parsedF32.errors.length, 1);
  assert.equal(parsedF32.errors[0].code, 'unsupported-global-init');
  const reportF32 = await evaluateCoreGate(f32add, { expected: GLOBAL_EXPECTED });
  assert.equal(reportF32.pass, false);
  assert.equal(reportF32.checks.find((c) => c.name === 'parse').ok, false);
  assert.ok(reportF32.failures.some((f) => f.code === 'parse:unsupported-global-init'));

  const badLane = globalModule([{ type: 0x7b, init: [0xfd, 0x15, 0x01] }]);
  assert.throws(() => new WebAssembly.Module(badLane), /not allowed in constant/);
  const parsedLane = parseWasm(badLane);
  assert.equal(parsedLane.errors.length, 1);
  assert.equal(parsedLane.errors[0].code, 'unsupported-global-init');
});

test('M111-r2 P1-B default-112 fixture still passes with the widened walkers', async () => {
  const wasm = passingWasm();
  assert.ok(new WebAssembly.Instance(new WebAssembly.Module(wasm), {}) instanceof WebAssembly.Instance);
  const report = await evaluateCoreGate(wasm, { inputLabel: 'core.wasm' });
  assert.equal(report.pass, true, JSON.stringify(report.failures));
  assert.deepEqual(report.structure.importTypeIndexErrors, []);
});
