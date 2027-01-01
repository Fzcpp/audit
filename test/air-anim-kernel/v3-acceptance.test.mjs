/**
 * Terminal ABI5 acceptance (ADR-033): `anim-kernel-adapter.mjs` accepts only
 * unified core ABI v5 (`crates/audit-core/dist/audit_core.wasm`, caps
 * 0x7ffffffe, CAP_ANIM 0x400) and rejects retired ABI 1-4 profiles fail-closed.
 * Covers:
 *   - real dist core binding through core handle, alias keys, wasmBytes,
 *     wasmModule, Uint8Array, exports+memory and bootstrap (abi 5);
 *   - fail-closed negatives: non-ABI5 core ABI versions via synthetic probe
 *     values (never loading retired artifacts), retired `options.abi` loader
 *     profiles, ABI5 known capability mask 0x7ffffffe, reserved/unknown bits,
 *     missing CAP_ANIM, wrapper/probe mask disagreement, export gaps and
 *     memory conflicts;
 *   - parity: ABI5 adapter sampling and transition registry output match the
 *     JS oracle and are deterministic across two independent core instances.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  loadCoreWasm,
  CORE_ABI_VERSION,
  resolveCoreAbiProfile,
  validateCoreCapabilities,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  setValueCoreAdapterProvider,
  getValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  ANIM_KERNEL_ABI_VERSION,
  ANIM_KERNEL_CAPABILITY,
  ANIM_KERNEL_CORE_ABI_VERSION,
  ANIM_KERNEL_CORE_ABI_VERSION_V5,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_KNOWN_CAPABILITIES,
  ANIM_KERNEL_KNOWN_CAPABILITIES_V5,
  ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI,
  ANIM_KERNEL_REQUIRED_EXPORTS,
  ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  createAnimTransitionRegistry,
  decodeRowOverrides,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  isAnimKernelAdapter,
  packUst1SideTables,
  resolveAnimKernelAdapter,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  makeStringPool,
  animationEntry,
  transitionEntry,
  transformRow,
  encodeUst1Doc,
  decodeUst1Doc,
  makeStyleRow,
  decodeSampleRow,
} from './wasm.mjs';
import {
  runJsVisitWithKeyframes,
  createTransitionRegistry as createTransitionRegistryOracle,
  assertSampleMatches,
  decodeStatic,
  captureComputedForRegistry,
  animationStyleFromRow,
  assertStrictDecode,
} from './oracle.mjs';

const CORE_V5_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);

let cachedCore = null;
const initialValueCoreProvider = getValueCoreAdapterProvider();

function loadCoreV5() {
  if (cachedCore === null) {
    cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_V5_WASM_PATH), abi: 5 });
    setValueCoreAdapterProvider({ exports: cachedCore.exports, memory: cachedCore.memory });
  }
  return cachedCore;
}

test.after(() => {
  setValueCoreAdapterProvider(initialValueCoreProvider);
});

/** Build a synthetic core wrapper around real dist anim exports. */
function fakeCore(options = {}) {
  const base = loadCoreV5().exports;
  const exportsObj = { memory: base.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = base[name];
  exportsObj.air_core_abi_version = options.coreAbi !== undefined
    ? () => options.coreAbi
    : base.air_core_abi_version;
  exportsObj.air_core_capabilities = options.coreCaps !== undefined
    ? () => options.coreCaps
    : base.air_core_capabilities;
  if (options.overrideExports) Object.assign(exportsObj, options.overrideExports);
  if (options.removeExport) delete exportsObj[options.removeExport];
  const capabilities = options.wrapperCaps !== undefined
    ? options.wrapperCaps
    : (options.coreCaps !== undefined ? options.coreCaps : loadCoreV5().capabilities);
  return {
    exports: exportsObj,
    memory: options.memory !== undefined ? options.memory : base.memory,
    capabilities,
  };
}

function fakeV5(options = {}) {
  return fakeCore(options);
}

function expectError(fn, code, label, check) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AnimKernelAdapterError, `${label}: expected AnimKernelAdapterError, got ${error && error.name}`);
    assert.equal(error.code, code, `${label}: code ${error.code} !== ${code} (${error.message})`);
    if (typeof check === 'function') check(error);
    return true;
  });
}

function keyframesForJs(keyframes) {
  const out = {};
  for (const kf of keyframes) {
    const frames = kf.frames.map((f) => {
      const declarations = typeof f.declarations === 'string'
        ? Object.fromEntries(f.declarations.split(';').map((s) => s.split(':').map((p) => p.trim())).filter((p) => p.length === 2))
        : { ...f.declarations };
      if (f.timingFunction) declarations['animation-timing-function'] = f.timingFunction;
      return { offset: f.offset, declarations };
    });
    out[kf.name.trim().toLowerCase()] = frames;
  }
  return out;
}

function applyRegistryOverridesToStaticFields(staticFields, overrides) {
  const out = {
    opacity: staticFields.opacity,
    transform: staticFields.transform.slice(),
    color: staticFields.color.slice(),
    bgColor: staticFields.bgColor.slice(),
    borderColor: staticFields.borderColor.slice(),
    borderWidths: staticFields.borderWidths.slice(),
    borderWidth: staticFields.borderWidth,
    borderStyle: staticFields.borderStyle,
    radius: staticFields.radius.slice(),
    visibility: staticFields.visibility,
    boxShadow: staticFields.boxShadow.map((l) => ({ ...l, color: l.color.slice() })),
    textShadow: staticFields.textShadow.map((l) => ({ ...l, color: l.color.slice() })),
  };
  if (!overrides) return out;
  if (overrides.opacity !== undefined) out.opacity = overrides.opacity;
  if (overrides.transform !== undefined) out.transform = overrides.transform.slice();
  if (overrides.color !== undefined) out.color = overrides.color.slice();
  if (overrides.bgColor !== undefined) out.bgColor = overrides.bgColor.slice();
  if (overrides.borderColor !== undefined) out.borderColor = overrides.borderColor.slice();
  if (overrides.borderWidth !== undefined) {
    out.borderWidth = overrides.borderWidth;
    out.borderWidths = [overrides.borderWidth, overrides.borderWidth, overrides.borderWidth, overrides.borderWidth];
  }
  if (overrides.borderStyle !== undefined) out.borderStyle = overrides.borderStyle;
  if (overrides.radius !== undefined) out.radius = overrides.radius.slice();
  if (overrides.visibility !== undefined) out.visibility = overrides.visibility;
  if (overrides.shadow !== undefined) out.boxShadow = overrides.shadow.map((l) => ({ ...l, color: l.color.slice() }));
  return out;
}

// ---------------------------------------------------------------------------
// Exported contract
// ---------------------------------------------------------------------------

test('exported contract: ABI v5 is the only supported core ABI with known mask 0x7ffffffe', () => {
  assert.equal(CORE_ABI_VERSION, 5);
  assert.equal(ANIM_KERNEL_ABI_VERSION, 1);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION, 5);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS], [5]);
  assert.equal(ANIM_KERNEL_CAPABILITY, 0x400);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.deepEqual({ ...ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI }, { 5: 0x7ffffffe });
  assert.equal(ANIM_KERNEL_REQUIRED_EXPORTS.length, 12);
});

// ---------------------------------------------------------------------------
// Positive acceptance: real dist core
// ---------------------------------------------------------------------------

test('accepts the real dist unified core (abi 5, caps 0x7ffffffe) through every source shape', () => {
  const core = loadCoreV5();
  assert.equal(core.exports.air_core_abi_version(), 5);
  assert.equal(core.exports.air_anim_abi_version(), 1);
  assert.equal(core.capabilities, 0x7ffffffe);
  assert.equal(core.exports.air_core_capabilities(), core.capabilities);

  const adapter = createAnimKernelAdapter({ core });
  assert.equal(isAnimKernelAdapter(adapter), true);
  assert.equal(adapter.schema, 'anim-kernel-adapter/1');
  assert.equal(adapter.namespace, 'anim');
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilities, core.capabilities);
  assert.equal(adapter.capabilities & ANIM_KERNEL_CAPABILITY, ANIM_KERNEL_CAPABILITY);
  assert.equal(adapter.capabilityBit, 0x400);
  assert.equal(adapter.hasCapability(), true);
  const report = adapter.report();
  assert.equal(report.coreAbiVersion, 5);
  assert.equal(report.capabilities, core.capabilities);
  assert.equal(report.abiVersion, 1);
  assert.ok(report.memoryByteLength > 0);

  assert.equal(resolveAnimKernelAdapter(adapter), adapter);
  for (const key of ['core', 'unifiedCore', 'animCore', 'binding']) {
    const resolved = resolveAnimKernelAdapter({ [key]: core });
    assert.equal(isAnimKernelAdapter(resolved), true, key);
    assert.equal(resolved.coreAbiVersion, 5, key);
  }
  const viaExports = resolveAnimKernelAdapter({ exports: core.exports, memory: core.memory });
  assert.equal(viaExports.coreAbiVersion, 5);
  assert.equal(viaExports.capabilities, core.capabilities);

  const v5Bytes = readFileSync(CORE_V5_WASM_PATH);
  assert.equal(createAnimKernelAdapter({ wasmBytes: v5Bytes }).coreAbiVersion, 5);
  assert.equal(createAnimKernelAdapter({ wasmModule: new WebAssembly.Module(v5Bytes) }).coreAbiVersion, 5);
  assert.equal(resolveAnimKernelAdapter(new Uint8Array(v5Bytes)).coreAbiVersion, 5);

  const boot = { bindings: { anim: core } };
  const viaBoot = createAnimKernelAdapter({ bootstrap: boot });
  assert.equal(viaBoot.coreAbiVersion, 5);
  assert.equal(viaBoot.capabilities, core.capabilities);

  const registry = createAnimTransitionRegistry({ core });
  assert.equal(registry.size, 0);
  registry.dispose();
});

// ---------------------------------------------------------------------------
// Fail-closed negatives
// ---------------------------------------------------------------------------

test('fail-closed: ABI 1-4 profiles and non-ABI5 core version probes are rejected with expected 5 / supported [5]', () => {
  const masksByAbi = { 1: 0x7e, 2: 0xffe, 3: 0x1ffe, 4: 0x7ffe };
  for (const [abi, caps] of Object.entries(masksByAbi)) {
    const numericAbi = Number(abi);
    expectError(
      () => createAnimKernelAdapter({ core: fakeV5({ coreAbi: numericAbi, coreCaps: caps }) }),
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      `synthetic core abi ${abi}`,
      (error) => {
        assert.equal(error.actual, numericAbi);
        assert.equal(error.expected, 5);
        assert.deepEqual([...error.supported], [5]);
        assert.equal(error.namespace, 'anim');
      },
    );
  }

  for (const abi of [0, 6, 7]) {
    expectError(
      () => createAnimKernelAdapter({ core: fakeV5({ coreAbi: abi, coreCaps: 0x7ffffffe }) }),
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      `synthetic core abi ${abi}`,
      (error) => {
        assert.equal(error.actual, abi);
        assert.equal(error.expected, 5);
      },
    );
  }

  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ coreAbi: 'x' }) }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'string abi probe',
  );

  // The loader rejects legacy options.abi profiles with typed codes.
  const bytes = readFileSync(CORE_V5_WASM_PATH);
  for (const abi of [1, 2, 3, 4]) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: bytes, abi }),
      (err) => err && err.code === 'CORE_LOADER_INVALID_OPTIONS',
      `loadCoreWasm abi ${abi}`,
    );
    assert.throws(
      () => resolveCoreAbiProfile(abi),
      (err) => err && err.code === 'CORE_LOADER_INVALID_OPTIONS',
      `resolveCoreAbiProfile abi ${abi}`,
    );
    assert.throws(
      () => validateCoreCapabilities(0x7ffffffe, { abi }),
      (err) => err && err.code === 'CORE_LOADER_INVALID_OPTIONS',
      `validateCoreCapabilities abi ${abi}`,
    );
  }
});

test('fail-closed: ABI5 capability masks (0x7ffffffe), unknown/reserved bits, missing CAP_ANIM and wrapper mismatches', () => {
  for (const mask of [0x80000000, 0x80000400, 0xffffffff]) {
    expectError(
      () => createAnimKernelAdapter({ core: fakeV5({ coreCaps: mask }) }),
      ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
      `unknown bits ${mask.toString(16)}`,
    );
  }
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ coreCaps: 0x7fffffff }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'reserved bit 0',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ coreCaps: 0x7ffffbfe }) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'ABI5 no CAP_ANIM',
    (error) => {
      assert.equal(error.capabilityBit, 0x400);
      assert.equal(error.capabilities, 0x7ffffbfe);
    },
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ wrapperCaps: 0x7ffffffa }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_MISMATCH,
    'wrapper mismatch',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ wrapperCaps: 0x80000400 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'wrapper unknown bits',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ wrapperCaps: 'x' }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'wrapper non-number',
  );
  const minimal = createAnimKernelAdapter({ core: fakeV5({ coreCaps: 0x400 }) });
  assert.equal(minimal.capabilities, 0x400);
  assert.equal(minimal.coreAbiVersion, 5);
  const full = createAnimKernelAdapter({ core: fakeV5({ coreCaps: 0x7ffffffe }) });
  assert.equal(full.capabilities, 0x7ffffffe);
  assert.equal(full.coreAbiVersion, 5);
});

test('fail-closed: core probes, exports, namespace ABI and memory conflicts', () => {
  const core = loadCoreV5();
  const noProbes = { memory: core.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) noProbes[name] = core.exports[name];
  expectError(
    () => createAnimKernelAdapter({ core: { exports: noProbes, memory: core.memory } }),
    ANIM_KERNEL_ERROR.CORE_PROBES_MISSING,
    'missing probes',
  );
  for (const missing of ['air_anim_sample', 'air_anim_session_new', 'air_anim_set_keyframes', 'air_anim_abi_version']) {
    expectError(
      () => createAnimKernelAdapter({ core: fakeV5({ removeExport: missing }) }),
      ANIM_KERNEL_ERROR.MISSING_EXPORTS,
      `missing ${missing}`,
    );
  }
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ overrideExports: { air_anim_abi_version: () => 2 } }) }),
    ANIM_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    'anim namespace abi 2',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ overrideExports: { air_anim_abi_version: () => 'x' } }) }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'anim abi non-number',
  );
  const otherMemory = { buffer: new ArrayBuffer(65536) };
  expectError(
    () => createAnimKernelAdapter({ core: fakeV5({ memory: otherMemory }) }),
    ANIM_KERNEL_ERROR.MEMORY_MISMATCH,
    'memory identity mismatch',
  );
});

// ---------------------------------------------------------------------------
// Parity: dist adapter output equals JS oracle and is source-independent
// ---------------------------------------------------------------------------

test('ABI5 sampling parity: adapter output matches JS oracle and across independent core handles', () => {
  const adapterA = createAnimKernelAdapter({ core: loadCoreV5() });
  const adapterB = createAnimKernelAdapter({ wasmBytes: readFileSync(CORE_V5_WASM_PATH) });
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' }),
      animationEntry(pool, { name: 'move', duration: 1, timing: 'linear' }),
    ] }],
    transforms: [transformRow([1, 0, 0, 1, 5, 6])],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'fade', frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] },
    { name: 'move', frames: [
      { offset: 0, timingFunction: 'steps(4, end)', declarations: {
        transform: 'translateX(0px) rotate(0deg)', 'border-width': '0px', 'border-radius': '0px', 'border-style': 'solid', visibility: 'hidden',
      } },
      { offset: 1, declarations: {
        transform: 'translateX(40px) rotate(90deg)', 'border-width': '8px', 'border-radius': '12px', 'border-style': 'dashed', visibility: 'visible',
      } },
    ] },
  ];
  const rows = [
    makeStyleRow({ opacity: 0.9, animationsRef: 1 }),
    makeStyleRow({ transformRef: 1, borderWidths: [2, 2, 2, 2], radius: [4, 4, 4, 4], borderStyle: 1, visibility: 1, animationsRef: 1 }),
  ];
  const nodes = [
    { nodeId: 10, styleRow: 0, pseudo: 0 },
    { nodeId: 11, styleRow: 1, pseudo: 0 },
  ];
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const ust1 = packUst1SideTables(decoded);
  const keyframesWords = encodeKey1Keyframes({ keyframes });
  const kfByLower = keyframesForJs(keyframes);
  for (const t of [0, 125, 250, 500, 750, 1000]) {
    const input = { ust1, keyframes: keyframesWords, styleRows: rows, nodeRows: nodes, timeMs: t, flags: 1 };
    const resA = adapterA.sampleOnce(input);
    const resB = adapterB.sampleOnce(input);
    assert.equal(resA.status, 0, `sample status t=${t}`);
    assert.equal(resA.rows.length, 2, `row count t=${t}`);
    assert.deepEqual(
      resA.rows.map((r) => Array.from(r)),
      resB.rows.map((r) => Array.from(r)),
      `handle A rows == handle B rows t=${t}`,
    );
    assert.deepEqual(Array.from(resA.sideTablesWords), Array.from(resB.sideTablesWords), `side words t=${t}`);
    assert.deepEqual(resA.sideTables, resB.sideTables, `side tables t=${t}`);
    const tables = resA.sideTables ? resA.sideTables.tables : decoded.tables;
    for (let i = 0; i < rows.length; i += 1) {
      assertStrictDecode(assert, resA.rows[i], tables, `strict t=${t} row=${i}`);
      const actual = decodeSampleRow(resA.rows[i], tables);
      const ours = decodeSampleRowFields(resA.rows[i], resA.sideTables ? resA.sideTables : decoded);
      assertSampleMatches(assert, ours, actual, `fields t=${t} row=${i}`);
      const js = runJsVisitWithKeyframes({
        row: rows[i],
        tables: decoded.tables,
        strings: decoded.strings,
        keyframesByLowerName: kfByLower,
        timeMs: t,
        registry: createTransitionRegistryOracle(),
        nodeObj: {},
        pseudoKey: '',
        flags: 1,
      });
      assertSampleMatches(assert, actual, js.final, `ABI5 adapter vs oracle t=${t} row=${i}`);
    }
    assert.deepEqual(
      decodeRowOverrides(rows[0], resA.rows[0], tables),
      decodeRowOverrides(rows[0], resB.rows[0], tables),
      `overrides deterministic t=${t}`,
    );
  }
});

test('ABI5 transition registry parity: matches JS oracle across frames', () => {
  const adapter = createAnimKernelAdapter({ core: loadCoreV5() });
  const oracleRegistry = createTransitionRegistryOracle();
  const registry = createAnimTransitionRegistry({ adapter: adapter });
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      transitionEntry(pool, { property: 'all', duration: 0.5, timing: 'linear' }),
      transitionEntry(pool, { property: 'background', duration: 0.25, timing: 'linear' }),
      transitionEntry(pool, { property: 'opacity', duration: 0.2, delay: 0.1, timing: 'linear' }),
    ] }],
    transforms: [transformRow([1, 0, 0, 1, 0, 0])],
    strings: pool.strings,
  };
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const animRow = decoded.tables.animations[0];
  const transitionRecords = animationStyleFromRow(animRow, decoded.strings).transitions;
  const base = {
    opacity: 1,
    transformRef: 1,
    color: [0, 0, 0, 1],
    bgColor: [0, 0, 0, 1],
    borderColor: [0, 0, 0, 1],
    borderWidths: [0, 0, 0, 0],
    borderStyle: 1,
    radius: [0, 0, 0, 0],
    visibility: 0,
    animationsRef: 1,
  };
  const next = {
    ...base,
    opacity: 0.2,
    color: [1, 0, 0, 1],
    bgColor: [0, 1, 0, 1],
    borderColor: [0, 0, 1, 1],
    borderWidths: [4, 4, 4, 4],
    borderStyle: 2,
    radius: [8, 8, 8, 8],
    visibility: 1,
  };
  const frames = [
    { t: 0, style: base },
    { t: 100, style: next },
    { t: 200, style: next },
    { t: 350, style: next },
    { t: 500, style: next },
    { t: 700, style: next },
    { t: 900, style: next },
    { t: 950, style: base },
    { t: 1100, style: base },
  ];
  const nodeAdapter = {};
  const nodeOracle = {};
  try {
    for (const frame of frames) {
      const row = makeStyleRow(frame.style);
      const staticFields = decodeStatic(row, decoded.tables);
      const computed = captureComputedForRegistry(staticFields);
      const oracleResult = oracleRegistry.advance({
        node: nodeOracle, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0,
      });
      const resAdapter = registry.advance({
        node: nodeAdapter, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0,
      });
      assert.equal(resAdapter.runningCount, oracleResult.runningCount, `runningCount t=${frame.t}`);
      const overrideKeys = resAdapter.overrides ? Object.keys(resAdapter.overrides).length : 0;
      assert.equal(resAdapter.trackCount, overrideKeys, `trackCount == override keys t=${frame.t}`);
      assert.ok(resAdapter.trackCount <= oracleResult.trackCount, `trackCount t=${frame.t}`);
      const oracleStyle = applyRegistryOverridesToStaticFields(staticFields, oracleResult.overrides);
      const adapterStyle = applyRegistryOverridesToStaticFields(staticFields, resAdapter.overrides);
      assertSampleMatches(assert, adapterStyle, oracleStyle, `registry parity t=${frame.t}`);
    }
  } finally {
    registry.clear();
    registry.dispose();
  }
});
