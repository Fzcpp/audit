import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  EXPECTED_EXPORTS,
  evaluateCoreGate,
  normalizeExpectedList,
  parseWasm,
} from '../../tools/air-core-gate/core-gate.mjs';
import {
  buildWasm,
  codeSection,
  constReturnBody,
  exportSection,
  functionSection,
  headerBytes,
  memorySection,
  rawSection,
  typeSection,
  uleb,
} from './fixtures.mjs';

const GLOBAL_EXPECTED = normalizeExpectedList(['memory:memory', 'only_func:function']);

function section(id, payload) {
  return Buffer.concat([uleb(id), uleb(payload.length), payload]);
}

function rawGlobals(entries) {
  // entries: [{type: number[]|number, mutable?, init: number[]}] (init without end)
  const parts = [uleb(entries.length)];
  for (const g of entries) {
    const typeBytes = Array.isArray(g.type) ? g.type : [g.type];
    parts.push(Buffer.from(typeBytes), Buffer.from([g.mutable ?? 0]), Buffer.from(g.init), Buffer.from([0x0b]));
  }
  return section(6, Buffer.concat(parts));
}

// One defined function (type 0, body `end`), one memory, exports memory +
// only_func, optional globals / start section / custom list of function
// types + bodies.
function moduleWithGlobals(globalEntries, options = {}) {
  const {
    functionTypeIndexes = [0],
    codeBodies = functionTypeIndexes.map(() => [0x0b]),
    startIndex = null,
  } = options;
  const parts = [
    headerBytes(),
    typeSection(),
    functionSection(functionTypeIndexes),
    memorySection(),
  ];
  if (globalEntries !== null) parts.push(rawGlobals(globalEntries));
  parts.push(exportSection([
    { name: 'memory', kind: 'memory', index: 0 },
    { name: 'only_func', kind: 'function', index: 0 },
  ]));
  if (startIndex !== null) parts.push(section(8, uleb(startIndex)));
  if (codeBodies !== null) parts.push(codeSection(codeBodies));
  return Buffer.concat(parts);
}

function platformAccepts(wasm) {
  try {
    new WebAssembly.Module(wasm);
    return true;
  } catch {
    return false;
  }
}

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

// --- function/code count agreement ----------------------------------------

test('M111-r3 function/code count mismatch fails closed (code 2 vs fn 1, code absent, fn absent code 1)', async () => {
  const fn1code2 = moduleWithGlobals(null, { codeBodies: [[0x0b], [0x0b]] });
  assert.throws(() => new WebAssembly.Module(fn1code2), /function body count 2 mismatch/);
  const parsed2 = parseWasm(fn1code2);
  assert.deepEqual(parsed2.errors, []);
  const report2 = await evaluateCoreGate(fn1code2, { expected: GLOBAL_EXPECTED });
  assert.equal(report2.pass, false, JSON.stringify(report2.failures));
  assert.equal(report2.checks.find((c) => c.name === 'structure').ok, false);
  assert.deepEqual(report2.structure.codeCountErrors, [{ functionCount: 1, codeCount: 2 }]);
  assert.ok(report2.failures.some((f) => f.code === 'function-code-count-mismatch'));

  const fn1NoCode = moduleWithGlobals(null, { codeBodies: null });
  assert.throws(() => new WebAssembly.Module(fn1NoCode), /code section is absent/);
  const parsedNo = parseWasm(fn1NoCode);
  assert.deepEqual(parsedNo.errors, []);
  const reportNo = await evaluateCoreGate(fn1NoCode, { expected: GLOBAL_EXPECTED });
  assert.equal(reportNo.pass, false, JSON.stringify(reportNo.failures));
  assert.deepEqual(reportNo.structure.codeCountErrors, [{ functionCount: 1, codeCount: 0 }]);
  assert.ok(reportNo.failures.some((f) => f.code === 'function-code-count-mismatch'));

  const fn0code1 = Buffer.concat([
    headerBytes(),
    typeSection(),
    memorySection(),
    exportSection([{ name: 'memory', kind: 'memory', index: 0 }]),
    codeSection([[0x0b]]),
  ]);
  assert.throws(() => new WebAssembly.Module(fn0code1), /function body count 1 mismatch \(0 expected\)/);
  const parsed0 = parseWasm(fn0code1);
  assert.deepEqual(parsed0.errors, []);
  const report0 = await evaluateCoreGate(fn0code1, { expected: normalizeExpectedList(['memory:memory']) });
  assert.equal(report0.pass, false, JSON.stringify(report0.failures));
  assert.deepEqual(report0.structure.codeCountErrors, [{ functionCount: 0, codeCount: 1 }]);

  const zeroZero = Buffer.concat([
    headerBytes(),
    typeSection(),
    memorySection(),
    exportSection([{ name: 'memory', kind: 'memory', index: 0 }]),
  ]);
  assert.ok(new WebAssembly.Module(zeroZero) instanceof WebAssembly.Module);
  const reportZero = await evaluateCoreGate(zeroZero, { expected: normalizeExpectedList(['memory:memory']) });
  assert.equal(reportZero.pass, true, JSON.stringify(reportZero.failures));
  assert.deepEqual(reportZero.structure.codeCountErrors, []);
});

test('M111-r3 code body size 0 / overrun fails parse closed', async () => {
  const base = [
    headerBytes(),
    typeSection(),
    functionSection([0]),
    memorySection(),
    exportSection([
      { name: 'memory', kind: 'memory', index: 0 },
      { name: 'only_func', kind: 'function', index: 0 },
    ]),
  ];
  const size0 = Buffer.concat([...base, rawSection(10, Buffer.from([1, 0]))]);
  assert.throws(() => new WebAssembly.Module(size0));
  const parsed0 = parseWasm(size0);
  assert.equal(parsed0.errors.length, 1);
  assert.equal(parsed0.errors[0].code, 'invalid-code-body');
  const report0 = await evaluateCoreGate(size0, { expected: GLOBAL_EXPECTED });
  assert.equal(report0.pass, false);
  assert.equal(report0.checks.find((c) => c.name === 'parse').ok, false);

  const overrun = Buffer.concat([...base, rawSection(10, Buffer.from([1, 5, 0x00]))]);
  const parsedOver = parseWasm(overrun);
  assert.equal(parsedOver.errors.length, 1);
  assert.equal(parsedOver.errors[0].code, 'truncated');
  const reportOver = await evaluateCoreGate(overrun, { expected: GLOBAL_EXPECTED });
  assert.equal(reportOver.pass, false);
  assert.equal(reportOver.checks.find((c) => c.name === 'parse').ok, false);
});

// --- start section ---------------------------------------------------------

test('M111-r3 start section function index is range-checked; valid start passes', async () => {
  const bad = moduleWithGlobals(null, { startIndex: 9 });
  assert.throws(() => new WebAssembly.Module(bad), /function index 9 out of bounds/);
  const parsed = parseWasm(bad);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.startFunctionIndex, 9);
  const report = await evaluateCoreGate(bad, { expected: GLOBAL_EXPECTED });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.equal(report.checks.find((c) => c.name === 'structure').ok, false);
  assert.deepEqual(report.structure.startIndexErrors, [{ index: 9, spaceSize: 1 }]);
  assert.ok(report.failures.some((f) => f.code === 'start-index-out-of-range'));

  const good = moduleWithGlobals(null, { startIndex: 0 });
  assert.ok(new WebAssembly.Module(good) instanceof WebAssembly.Module);
  const reportGood = await evaluateCoreGate(good, { expected: GLOBAL_EXPECTED });
  assert.equal(reportGood.pass, true, JSON.stringify(reportGood.failures));
  assert.deepEqual(reportGood.structure.startIndexErrors, []);
});

// --- global.get in const expressions --------------------------------------

test('M111-r3 global.get out-of-range / forward / mutable fail closed; earlier immutable passes', async () => {
  const oobEntries = [
    { type: [0x7f], init: [0x41, 0] },
    { type: [0x7f], init: [0x23, 5] },
  ];
  const oob = moduleWithGlobals(oobEntries);
  assert.throws(() => new WebAssembly.Module(oob), /Invalid global index: 5/);
  const parsedOob = parseWasm(oob);
  assert.deepEqual(parsedOob.errors, []);
  const reportOob = await evaluateCoreGate(oob, { expected: GLOBAL_EXPECTED });
  assert.equal(reportOob.pass, false, JSON.stringify(reportOob.failures));
  assert.deepEqual(reportOob.structure.globalInitOperandErrors, [
    { global: 1, op: 'global.get', index: 5, spaceSize: 1 },
  ]);
  assert.deepEqual(reportOob.structure.globalInitTypeMismatches, []);
  assert.ok(reportOob.failures.some((f) => f.code === 'global-init-operand-out-of-range'));

  const selfRef = moduleWithGlobals([{ type: [0x7f], init: [0x23, 0] }]);
  assert.throws(() => new WebAssembly.Module(selfRef), /Invalid global index: 0/);
  const reportSelf = await evaluateCoreGate(selfRef, { expected: GLOBAL_EXPECTED });
  assert.equal(reportSelf.pass, false);
  assert.deepEqual(reportSelf.structure.globalInitOperandErrors, [
    { global: 0, op: 'global.get', index: 0, spaceSize: 0 },
  ]);

  const forwardRef = moduleWithGlobals([
    { type: [0x7f], init: [0x23, 1] },
    { type: [0x7f], init: [0x41, 0] },
  ]);
  assert.throws(() => new WebAssembly.Module(forwardRef), /Invalid global index: 1/);
  const reportForward = await evaluateCoreGate(forwardRef, { expected: GLOBAL_EXPECTED });
  assert.equal(reportForward.pass, false);
  assert.deepEqual(reportForward.structure.globalInitOperandErrors, [
    { global: 0, op: 'global.get', index: 1, spaceSize: 0 },
  ]);

  const mutableGet = moduleWithGlobals([
    { type: [0x7f], mutable: 1, init: [0x41, 7] },
    { type: [0x7f], init: [0x23, 0] },
  ]);
  assert.throws(() => new WebAssembly.Module(mutableGet), /mutable globals cannot be used/);
  const reportMutable = await evaluateCoreGate(mutableGet, { expected: GLOBAL_EXPECTED });
  assert.equal(reportMutable.pass, false, JSON.stringify(reportMutable.failures));
  assert.deepEqual(reportMutable.structure.globalInitOperandErrors, [
    { global: 1, op: 'global.get-mutable', index: 0, spaceSize: 1 },
  ]);
  assert.deepEqual(reportMutable.structure.globalInitTypeMismatches, []);

  const validGet = moduleWithGlobals([
    { type: [0x7f], init: [0x41, 7] },
    { type: [0x7f], init: [0x23, 0] },
  ]);
  assert.ok(new WebAssembly.Module(validGet) instanceof WebAssembly.Module);
  const reportValid = await evaluateCoreGate(validGet, { expected: GLOBAL_EXPECTED });
  assert.equal(reportValid.pass, true, JSON.stringify(reportValid.failures));
  assert.deepEqual(reportValid.structure.globalInitOperandErrors, []);

  const wrongTypeGet = moduleWithGlobals([
    { type: [0x7f], init: [0x41, 7] },
    { type: [0x7d], init: [0x23, 0] },
  ]);
  assert.throws(() => new WebAssembly.Module(wrongTypeGet), /expected f32, got i32/);
  const reportWrongType = await evaluateCoreGate(wrongTypeGet, { expected: GLOBAL_EXPECTED });
  assert.equal(reportWrongType.pass, false);
  assert.deepEqual(reportWrongType.structure.globalInitTypeMismatches, [
    { global: 1, declared: 'f32', produced: 'i32' },
  ]);
  assert.deepEqual(reportWrongType.structure.globalInitOperandErrors, []);
});

// --- declared-vs-produced init typing -------------------------------------

test('M111-r3 global init declared-vs-produced type mismatch fails closed (numeric consts, multi-result, extended-const)', async () => {
  const f32InI32 = moduleWithGlobals([{ type: [0x7f], init: [0x43, 0, 0, 0, 0] }]);
  assert.throws(() => new WebAssembly.Module(f32InI32), /expected i32, got f32/);
  const parsed = parseWasm(f32InI32);
  assert.deepEqual(parsed.errors, []);
  const report = await evaluateCoreGate(f32InI32, { expected: GLOBAL_EXPECTED });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.deepEqual(report.structure.globalInitTypeMismatches, [
    { global: 0, declared: 'i32', produced: 'f32' },
  ]);
  assert.ok(report.failures.some((f) => f.code === 'global-init-type-mismatch'));

  const i32InI64 = moduleWithGlobals([{ type: [0x7e], init: [0x41, 0] }]);
  assert.throws(() => new WebAssembly.Module(i32InI64), /expected i64, got i32/);
  const rI64 = await evaluateCoreGate(i32InI64, { expected: GLOBAL_EXPECTED });
  assert.equal(rI64.pass, false);
  assert.deepEqual(rI64.structure.globalInitTypeMismatches, [
    { global: 0, declared: 'i64', produced: 'i32' },
  ]);

  const twoResults = moduleWithGlobals([{ type: [0x7f], init: [0x41, 1, 0x41, 2] }]);
  assert.throws(() => new WebAssembly.Module(twoResults));
  const rTwo = await evaluateCoreGate(twoResults, { expected: GLOBAL_EXPECTED });
  assert.equal(rTwo.pass, false);
  assert.deepEqual(rTwo.structure.globalInitTypeMismatches, [
    { global: 0, declared: 'i32', produced: 'i32,i32' },
  ]);

  const mixedAdd = moduleWithGlobals([
    { type: [0x7f], init: [0x41, 1, 0x43, 0, 0, 0, 0, 0x6a] },
  ]);
  assert.throws(() => new WebAssembly.Module(mixedAdd));
  const rMixed = await evaluateCoreGate(mixedAdd, { expected: GLOBAL_EXPECTED });
  assert.equal(rMixed.pass, false, JSON.stringify(rMixed.failures));
  assert.equal(rMixed.structure.globalInitTypeMismatches.length, 1);
  assert.equal(rMixed.structure.globalInitTypeMismatches[0].global, 0);
  assert.equal(rMixed.structure.globalInitTypeMismatches[0].declared, 'i32');

  const underflowAdd = moduleWithGlobals([{ type: [0x7f], init: [0x6a] }]);
  assert.throws(() => new WebAssembly.Module(underflowAdd));
  const rUnder = await evaluateCoreGate(underflowAdd, { expected: GLOBAL_EXPECTED });
  assert.equal(rUnder.pass, false);
  assert.equal(rUnder.structure.globalInitTypeMismatches.length, 1);

  const f64Const = moduleWithGlobals([{ type: [0x7c], init: [0x44, 0, 0, 0, 0, 0, 0, 0, 0] }]);
  assert.ok(new WebAssembly.Module(f64Const) instanceof WebAssembly.Module);
  const rF64 = await evaluateCoreGate(f64Const, { expected: GLOBAL_EXPECTED });
  assert.equal(rF64.pass, true, JSON.stringify(rF64.failures));

  const i64Add = moduleWithGlobals([{ type: [0x7e], init: [0x42, 1, 0x42, 2, 0x7c] }]);
  assert.ok(new WebAssembly.Module(i64Add) instanceof WebAssembly.Module);
  const rAdd = await evaluateCoreGate(i64Add, { expected: GLOBAL_EXPECTED });
  assert.equal(rAdd.pass, true, JSON.stringify(rAdd.failures));
});

// --- ref.null / ref.func operands + reference subtyping -------------------

test('M111-r3 ref.func / ref.null operand ranges and declared heap index fail closed', async () => {
  const refFuncOob = moduleWithGlobals([{ type: [0x70], init: [0xd2, 9] }]);
  assert.throws(() => new WebAssembly.Module(refFuncOob), /function index 9 out of bounds/);
  const parsed = parseWasm(refFuncOob);
  assert.deepEqual(parsed.errors, []);
  const report = await evaluateCoreGate(refFuncOob, { expected: GLOBAL_EXPECTED });
  assert.equal(report.pass, false, JSON.stringify(report.failures));
  assert.deepEqual(report.structure.globalInitOperandErrors, [
    { global: 0, op: 'ref.func', index: 9, spaceSize: 1 },
  ]);
  assert.deepEqual(report.structure.globalInitTypeMismatches, []);
  assert.ok(report.failures.some((f) => f.code === 'global-init-operand-out-of-range'));

  const declaredHeapOob = moduleWithGlobals([{ type: [0x63, 0x09], init: [0xd0, 0x09] }]);
  assert.throws(() => new WebAssembly.Module(declaredHeapOob), /Type index 9 is out of bounds/);
  const reportHeap = await evaluateCoreGate(declaredHeapOob, { expected: GLOBAL_EXPECTED });
  assert.equal(reportHeap.pass, false, JSON.stringify(reportHeap.failures));
  assert.deepEqual(reportHeap.structure.globalTypeErrors, [
    { global: 0, heapIndex: 9, spaceSize: 2 },
  ]);
  assert.deepEqual(reportHeap.structure.globalInitOperandErrors, [
    { global: 0, op: 'ref.null', index: 9, spaceSize: 2 },
  ]);
  assert.ok(reportHeap.failures.some((f) => f.code === 'global-type-index-out-of-range'));

  const unknownAbstract = moduleWithGlobals([{ type: [0x70], init: [0xd0, 0x68] }]);
  assert.throws(() => new WebAssembly.Module(unknownAbstract));
  const reportUnknown = await evaluateCoreGate(unknownAbstract, { expected: GLOBAL_EXPECTED });
  assert.equal(reportUnknown.pass, false, JSON.stringify(reportUnknown.failures));
  assert.deepEqual(reportUnknown.structure.globalInitOperandErrors, [
    { global: 0, op: 'ref.null', index: -24, spaceSize: 0 },
  ]);
});

test('M111-r3 reference const typing matches WebAssembly.Module across the pinned heap matrix', async () => {
  const cases = [
    // accepted by the platform and the gate
    { type: [0x70], init: [0xd0, 0x70], accept: true }, // funcref <- ref.null func
    { type: [0x70], init: [0xd0, 0x73], accept: true }, // funcref <- ref.null nofunc
    { type: [0x70], init: [0xd2, 0x00], accept: true }, // funcref <- ref.func 0
    { type: [0x6e], init: [0xd0, 0x71], accept: true }, // anyref <- ref.null none
    { type: [0x6e], init: [0xd0, 0x6c], accept: true }, // anyref <- ref.null i31
    { type: [0x6d], init: [0xd0, 0x6b], accept: true }, // eqref <- ref.null struct
    { type: [0x69], init: [0xd0, 0x74], accept: true }, // exnref <- ref.null noexn
    { type: [0x63, 0x70], init: [0xd2, 0x00], accept: true }, // (ref null func) <- ref.func 0
    { type: [0x64, 0x70], init: [0xd2, 0x00], accept: true }, // (ref func) <- ref.func 0
    { type: [0x64, 0x00], init: [0xd2, 0x00], accept: true }, // (ref 0) <- ref.func 0
    { type: [0x63, 0x00], init: [0xd0, 0x00], accept: true }, // (ref null 0) <- ref.null 0
    // rejected by the platform and the gate
    { type: [0x70], init: [0xd0, 0x6e], accept: false }, // funcref <- ref.null any
    { type: [0x70], init: [0xd0, 0x71], accept: false }, // funcref <- ref.null none
    { type: [0x6e], init: [0xd0, 0x6f], accept: false }, // anyref <- ref.null extern
    { type: [0x69], init: [0xd0, 0x6d], accept: false }, // exnref <- ref.null eq
    { type: [0x74], init: [0xd0, 0x69], accept: false }, // nullexnref <- ref.null exn
    { type: [0x64, 0x70], init: [0xd0, 0x70], accept: false }, // (ref func) <- nullable ref.null
    { type: [0x64, 0x00], init: [0xd0, 0x00], accept: false }, // (ref 0) <- nullable ref.null
    { type: [0x73], init: [0xd2, 0x00], accept: false }, // nullfuncref <- ref.func 0
  ];
  for (const [i, c] of cases.entries()) {
    const wasm = moduleWithGlobals([{ type: c.type, init: c.init }]);
    const platform = platformAccepts(wasm);
    assert.equal(platform, c.accept, `case ${i}: platform verdict differs from pinned matrix (${JSON.stringify(c)})`);
    const report = await evaluateCoreGate(wasm, { expected: GLOBAL_EXPECTED });
    assert.equal(report.pass, c.accept, `case ${i}: gate verdict differs from platform (${JSON.stringify(c)}): ${JSON.stringify(report.failures)}`);
    assert.deepEqual(report.structure.globalInitOperandErrors, [], `case ${i}: unexpected operand error`);
    if (c.accept) {
      assert.deepEqual(report.failures, [], `case ${i}`);
      assert.deepEqual(report.structure.globalInitTypeMismatches, [], `case ${i}`);
    } else {
      assert.equal(report.structure.globalInitTypeMismatches.length, 1, `case ${i}`);
      assert.ok(report.failures.some((f) => f.code === 'global-init-type-mismatch'), `case ${i}`);
    }
  }
});

// --- documented limitations (pinned so they stay explicit) ----------------

test('M111-r3 documented limitations pinned: invalid body bytecode and non-empty start signature pass the static gate; probe-abi catches loader rejection', async () => {
  const source = fs.readFileSync(new URL('../../tools/air-core-gate/core-gate.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('binaries no engine can instantiate never pass'), false,
    'the umbrella instantiation-safety claim must stay removed from the header');
  assert.match(source, /NOT a general instantiation-safety verdict/);
  assert.match(source, /L1 function body bytecode/);
  assert.match(source, /L2 type-section entry contents/);
  assert.match(source, /--probe-abi/);

  // L1: an invalid opcode inside a function body is skipped by size, so the
  // static gate passes while the platform loader rejects; --probe-abi fails.
  const funcs = passingExports().filter((e) => e.kind === 'function');
  const bodies = funcs.map((e) => {
    if (e.name === 'air_core_abi_version') return constReturnBody(3);
    if (e.name === 'air_core_capabilities') return constReturnBody(42);
    return [0x0b];
  });
  bodies[2] = [0xff];
  const badBody = passingWasm({ functionBodies: bodies });
  assert.throws(() => new WebAssembly.Module(badBody), /Invalid opcode 0xff/);
  const staticReport = await evaluateCoreGate(badBody);
  assert.equal(staticReport.pass, true, JSON.stringify(staticReport.failures));
  assert.deepEqual(staticReport.failures, []);
  const probeReport = await evaluateCoreGate(badBody, { probeAbi: true });
  assert.equal(probeReport.pass, false);
  assert.equal(probeReport.abiProbe.status, 'instantiate-failed');
  assert.ok(probeReport.failures.some((f) => f.code === 'abi-probe:instantiate-failed'));

  // L2/L4: the start target's signature is not walked; an in-range start
  // index on a (i32) -> () function passes the static gate while the
  // platform rejects "non-zero parameter or return count".
  const badStartSignature = moduleWithGlobals(null, {
    functionTypeIndexes: [0, 1],
    codeBodies: [[0x0b], [0x41, 0x00, 0x0b]],
    startIndex: 1,
  });
  assert.throws(() => new WebAssembly.Module(badStartSignature), /invalid start function: non-zero parameter or return count/);
  const startReport = await evaluateCoreGate(badStartSignature, { expected: GLOBAL_EXPECTED });
  assert.equal(startReport.pass, true, JSON.stringify(startReport.failures));
  assert.deepEqual(startReport.structure.startIndexErrors, []);
});
