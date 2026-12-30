/**
 * M270 acceptance: `anim-kernel-adapter.mjs` accepts the unified core ABI v3
 * (`crates/audit-core/dist-v3/audit_core.wasm`, caps 0x1ffe incl. CAP_ANIM
 * 0x400) while keeping ABI v2 (`crates/audit-core/dist-v2/audit_core.wasm`,
 * caps 0xffe) handles working. M376/M384: core ABI v4
 * (`crates/audit-core/dist-v4/audit_core.wasm`, caps 0x7ffe) is accepted as
 * v3-or-better. Covers:
 *   - real dist-v3/dist-v4 core binding through core handle, wasmBytes, wasmModule,
 *     exports+memory and bootstrap;
 *   - fail-closed negatives: unsupported core ABI versions, per-ABI known
 *     capability masks (v2 0xffe / v3 0x1ffe / v4 0x7ffe), reserved/unknown bits,
 *     missing CAP_ANIM, wrapper/probe mask disagreement, export gaps and memory
 *     conflicts;
 *   - parity: v3 adapter sampling and transition registry output equals the
 *     v2 adapter and the JS oracle on the same corpus fixtures.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { bootstrapCore } from '../../src/air-kernel-core/core-bootstrap.mjs';
import {
  ANIM_KERNEL_ABI_VERSION,
  ANIM_KERNEL_CAPABILITY,
  ANIM_KERNEL_CORE_ABI_VERSION,
  ANIM_KERNEL_CORE_ABI_VERSION_V4,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_KNOWN_CAPABILITIES,
  ANIM_KERNEL_KNOWN_CAPABILITIES_V4,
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
  shadowLayer,
  shadowRow,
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

const CORE_V2_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url),
);
const CORE_V3_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url),
);
const CORE_V4_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url),
);

let cachedV2Core = null;
let cachedV3Core = null;
let cachedV4Core = null;

function loadV2Core() {
  if (cachedV2Core === null) {
    cachedV2Core = loadCoreWasm({ wasmBytes: readFileSync(CORE_V2_WASM_PATH), abi: 2 });
  }
  return cachedV2Core;
}

function loadV3Core() {
  if (cachedV3Core === null) {
    cachedV3Core = loadCoreWasm({ wasmBytes: readFileSync(CORE_V3_WASM_PATH), abi: 3 });
  }
  return cachedV3Core;
}

function loadV4Core() {
  if (cachedV4Core === null) {
    cachedV4Core = loadCoreWasm({ wasmBytes: readFileSync(CORE_V4_WASM_PATH), abi: 4 });
  }
  return cachedV4Core;
}

function v2Adapter() {
  return createAnimKernelAdapter({ core: loadV2Core() });
}

function v3Adapter() {
  return createAnimKernelAdapter({ core: loadV3Core() });
}

/** Build a fake unified-core wrapper around a real core's anim exports. */
function fakeCore(realCore, options = {}) {
  const base = realCore.exports;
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
    : (options.coreCaps !== undefined ? options.coreCaps : realCore.capabilities);
  return {
    exports: exportsObj,
    memory: options.memory !== undefined ? options.memory : base.memory,
    capabilities,
  };
}

function fakeV3(options = {}) {
  return fakeCore(loadV3Core(), options);
}

function fakeV2(options = {}) {
  return fakeCore(loadV2Core(), options);
}

function fakeV4(options = {}) {
  return fakeCore(loadV4Core(), options);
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

test('exported contract: v3 is current core ABI, supported [2,3,4], per-ABI known caps 0xffe/0x1ffe/0x7ffe', () => {
  assert.equal(ANIM_KERNEL_ABI_VERSION, 1);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION, 3);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION_V4, 4);
  assert.deepEqual([...ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS], [2, 3, 4]);
  assert.equal(ANIM_KERNEL_CAPABILITY, 0x400);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES, 0x1ffe);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.deepEqual({ ...ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI }, { 2: 0xffe, 3: 0x1ffe, 4: 0x7ffe });
  assert.equal(ANIM_KERNEL_REQUIRED_EXPORTS.length, 12);
});

// ---------------------------------------------------------------------------
// Positive acceptance: real dist-v3 core
// ---------------------------------------------------------------------------

test('accepts the real dist-v3 unified core (abi 3, caps 0x1ffe) through every source shape', () => {
  const core = loadV3Core();
  assert.equal(core.exports.air_core_abi_version(), 3);
  assert.equal(core.exports.air_anim_abi_version(), 1);
  assert.equal(core.capabilities, 0x1ffe);
  assert.equal(core.exports.air_core_capabilities(), core.capabilities);

  const adapter = createAnimKernelAdapter({ core });
  assert.equal(isAnimKernelAdapter(adapter), true);
  assert.equal(adapter.schema, 'anim-kernel-adapter/1');
  assert.equal(adapter.namespace, 'anim');
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.coreAbiVersion, 3);
  assert.equal(adapter.capabilities, core.capabilities);
  assert.equal(adapter.capabilities & ANIM_KERNEL_CAPABILITY, ANIM_KERNEL_CAPABILITY);
  assert.equal(adapter.capabilityBit, 0x400);
  assert.equal(adapter.hasCapability(), true);
  const report = adapter.report();
  assert.equal(report.coreAbiVersion, 3);
  assert.equal(report.capabilities, core.capabilities);
  assert.equal(report.abiVersion, 1);
  assert.ok(report.memoryByteLength > 0);

  // Alias keys and adapter passthrough.
  assert.equal(resolveAnimKernelAdapter(adapter), adapter);
  for (const key of ['core', 'unifiedCore', 'animCore', 'binding']) {
    const resolved = resolveAnimKernelAdapter({ [key]: core });
    assert.equal(isAnimKernelAdapter(resolved), true, key);
    assert.equal(resolved.coreAbiVersion, 3, key);
  }
  const viaExports = resolveAnimKernelAdapter({ exports: core.exports, memory: core.memory });
  assert.equal(viaExports.coreAbiVersion, 3);
  assert.equal(viaExports.capabilities, core.capabilities);

  // Raw wasm bytes / module / direct byte source go through loadCoreWasm (v3 profile).
  const v3Bytes = readFileSync(CORE_V3_WASM_PATH);
  assert.equal(createAnimKernelAdapter({ wasmBytes: v3Bytes }).coreAbiVersion, 3);
  assert.equal(createAnimKernelAdapter({ wasmModule: new WebAssembly.Module(v3Bytes) }).coreAbiVersion, 3);
  assert.equal(resolveAnimKernelAdapter(new Uint8Array(v3Bytes)).coreAbiVersion, 3);

  // Bootstrap result (abi 3) carrying the anim namespace binding.
  const boot = bootstrapCore(core, { abi: 3, require: ['anim'] });
  const viaBoot = createAnimKernelAdapter({ bootstrap: boot });
  assert.equal(viaBoot.coreAbiVersion, 3);
  assert.equal(viaBoot.capabilities, core.capabilities);

  // Transition registry binds the v3 core eagerly.
  const registry = createAnimTransitionRegistry({ core });
  assert.equal(registry.size, 0);
  registry.dispose();
});

test('ABI v2 handles stay accepted alongside v3 (0xffe known mask)', () => {
  const core = loadV2Core();
  assert.equal(core.exports.air_core_abi_version(), 2);
  assert.equal(core.exports.air_anim_abi_version(), 1);
  assert.equal(core.capabilities, 0xffe);
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.coreAbiVersion, 2);
  assert.equal(adapter.capabilities, 0xffe);
  assert.equal(createAnimKernelAdapter({ wasmBytes: readFileSync(CORE_V2_WASM_PATH) }).coreAbiVersion, 2);
  assert.equal(resolveAnimKernelAdapter(new Uint8Array(readFileSync(CORE_V2_WASM_PATH))).coreAbiVersion, 2);
  const boot = bootstrapCore(core, { abi: 2, require: ['anim'] });
  assert.equal(createAnimKernelAdapter({ bootstrap: boot }).coreAbiVersion, 2);
  // Minimal v2 mask carrying only CAP_ANIM is accepted.
  const minimal = createAnimKernelAdapter({ core: fakeV2({ coreCaps: 0x400 }) });
  assert.equal(minimal.capabilities, 0x400);
  assert.equal(minimal.coreAbiVersion, 2);
});

test('accepts the real dist-v4 unified core (abi 4, caps 0x7ffe) and keeps per-ABI masks', () => {
  const core = loadV4Core();
  assert.equal(core.exports.air_core_abi_version(), 4);
  assert.equal(core.exports.air_anim_abi_version(), 1);
  assert.equal(core.capabilities, 0x7ffe);
  assert.equal(core.exports.air_core_capabilities(), core.capabilities);

  const adapter = createAnimKernelAdapter({ core });
  assert.equal(isAnimKernelAdapter(adapter), true);
  assert.equal(adapter.schema, 'anim-kernel-adapter/1');
  assert.equal(adapter.namespace, 'anim');
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.coreAbiVersion, 4);
  assert.equal(adapter.capabilities, 0x7ffe);
  assert.equal(adapter.capabilities & ANIM_KERNEL_CAPABILITY, ANIM_KERNEL_CAPABILITY);
  assert.equal(adapter.capabilityBit, 0x400);
  assert.equal(adapter.hasCapability(), true);
  const report = adapter.report();
  assert.equal(report.coreAbiVersion, 4);
  assert.equal(report.capabilities, 0x7ffe);
  assert.equal(report.abiVersion, 1);
  assert.ok(report.memoryByteLength > 0);

  // Raw wasm bytes go through the dual-ABI core loader (v4 profile first).
  const v4Bytes = readFileSync(CORE_V4_WASM_PATH);
  assert.equal(createAnimKernelAdapter({ wasmBytes: v4Bytes }).coreAbiVersion, 4);
  assert.equal(createAnimKernelAdapter({ wasmModule: new WebAssembly.Module(v4Bytes) }).coreAbiVersion, 4);
  assert.equal(resolveAnimKernelAdapter(new Uint8Array(v4Bytes)).coreAbiVersion, 4);

  // Bootstrap result (abi 4) carrying the anim namespace binding.
  const boot = bootstrapCore(core, { abi: 4, require: ['anim'] });
  const viaBoot = createAnimKernelAdapter({ bootstrap: boot });
  assert.equal(viaBoot.coreAbiVersion, 4);
  assert.equal(viaBoot.capabilities, 0x7ffe);

  // v4 minimal mask carrying only CAP_ANIM is accepted; full 0x7ffe accepted.
  const minimal = createAnimKernelAdapter({ core: fakeV4({ coreCaps: 0x400 }) });
  assert.equal(minimal.coreAbiVersion, 4);
  assert.equal(minimal.capabilities, 0x400);
  const full = createAnimKernelAdapter({ core: fakeV4({ coreCaps: 0x7ffe }) });
  assert.equal(full.coreAbiVersion, 4);
  assert.equal(full.capabilities, 0x7ffe);

  // v3 stays on its 0x1ffe known mask: v4-only bits are unknown on v3.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x7ffe }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v3 rejects 0x7ffe',
  );
  // v4 rejects bits above 0x7ffe and masks lacking CAP_ANIM.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV4({ coreCaps: 0xfffe }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v4 unknown bits',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV4({ coreCaps: 0x7bfe }) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'v4 missing CAP_ANIM',
    (error) => {
      assert.equal(error.capabilityBit, 0x400);
      assert.equal(error.capabilities, 0x7bfe);
    },
  );
});

// ---------------------------------------------------------------------------
// Fail-closed negatives
// ---------------------------------------------------------------------------

test('fail-closed: unsupported core ABI versions are rejected with the supported list', () => {
  for (const abi of [0, 1, 5, 7]) {
    expectError(
      () => createAnimKernelAdapter({ core: fakeV3({ coreAbi: abi, coreCaps: 0x1ffe }) }),
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      `v3-shaped core abi ${abi}`,
      (error) => {
        assert.equal(error.actual, abi);
        assert.equal(error.expected, 3);
        assert.deepEqual([...error.supported], [2, 3, 4]);
        assert.equal(error.namespace, 'anim');
      },
    );
  }
  // v1 cores never carried air_anim_*: rejected as ABI mismatch.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV2({ coreAbi: 1, coreCaps: 0xffe }) }),
    ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    'v2-shaped core abi 1',
  );
  // Non-u32 probe results are malformed output.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ coreAbi: 'x' }) }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'string abi probe',
  );
});

test('fail-closed: per-ABI capability masks (v3 0x1ffe / v2 0xffe), reserved/unknown bits and missing CAP_ANIM', () => {
  // v3 unknown bit 0x2000 (beyond 0x1ffe).
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x2000 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v3 unknown bit only',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x1ffe | 0x2000 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v3 known + unknown bit',
  );
  // Reserved bit 0 always rejected.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x1fff }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v3 reserved bit',
  );
  // v3 without CAP_ANIM fails closed.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x1bfe }) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'v3 no CAP_ANIM',
    (error) => {
      assert.equal(error.capabilityBit, 0x400);
      assert.equal(error.capabilities, 0x1bfe);
    },
  );
  // v2 profile known mask is 0xffe: bit 12 (CAP_ARENA_HANDOFF) is unknown on v2.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV2({ coreCaps: 0x1ffe }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v2 with v3 arena bit',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV2({ coreCaps: 0xffe | 0x2000 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v2 unknown bit',
  );
  // v2 without CAP_ANIM.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV2({ coreCaps: 0xbfe }) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'v2 no CAP_ANIM',
  );
  // Wrapper mask must agree with the probe under the same ABI profile.
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ wrapperCaps: 0xffe }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_MISMATCH,
    'v3 wrapper mismatch',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ wrapperCaps: 0x3ffe }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v3 wrapper unknown bits',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ wrapperCaps: 'x' }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'v3 wrapper non-number',
  );
  // Minimal v3 mask carrying only CAP_ANIM is accepted.
  const minimal = createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x400 }) });
  assert.equal(minimal.capabilities, 0x400);
  assert.equal(minimal.coreAbiVersion, 3);
  // Full v3 mask incl. CAP_ARENA_HANDOFF accepted.
  const full = createAnimKernelAdapter({ core: fakeV3({ coreCaps: 0x1ffe }) });
  assert.equal(full.capabilities, 0x1ffe);
});

test('fail-closed: v3 core probes, exports, namespace ABI and memory conflicts', () => {
  const core = loadV3Core();
  // Missing air_core_* probes (standalone artifacts are not accepted).
  const noProbes = { memory: core.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) noProbes[name] = core.exports[name];
  expectError(
    () => createAnimKernelAdapter({ core: { exports: noProbes, memory: core.memory } }),
    ANIM_KERNEL_ERROR.CORE_PROBES_MISSING,
    'v3 missing probes',
  );
  for (const missing of ['air_anim_sample', 'air_anim_session_new', 'air_anim_set_keyframes', 'air_anim_abi_version']) {
    expectError(
      () => createAnimKernelAdapter({ core: fakeV3({ removeExport: missing }) }),
      ANIM_KERNEL_ERROR.MISSING_EXPORTS,
      `v3 missing ${missing}`,
    );
  }
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ overrideExports: { air_anim_abi_version: () => 2 } }) }),
    ANIM_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    'v3 anim namespace abi 2',
  );
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ overrideExports: { air_anim_abi_version: () => 'x' } }) }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'v3 anim abi non-number',
  );
  const otherMemory = { buffer: new ArrayBuffer(65536) };
  expectError(
    () => createAnimKernelAdapter({ core: fakeV3({ memory: otherMemory }) }),
    ANIM_KERNEL_ERROR.MEMORY_MISMATCH,
    'v3 memory identity mismatch',
  );
});

// ---------------------------------------------------------------------------
// Parity: v3 output equals v2 output and the JS oracle
// ---------------------------------------------------------------------------

test('v3 sampling parity: adapter output equals v2 adapter and JS oracle on animations/transforms/borders', () => {
  const adapterV2 = v2Adapter();
  const adapterV3 = v3Adapter();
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
  const bytes = encodeUst1Doc(doc);
  const decoded = decodeUst1Doc(bytes);
  const ust1 = packUst1SideTables(decoded);
  const keyframesWords = encodeKey1Keyframes({ keyframes });
  const kfByLower = keyframesForJs(keyframes);
  for (const t of [0, 125, 250, 500, 750, 1000]) {
    const input = { ust1, keyframes: keyframesWords, styleRows: rows, nodeRows: nodes, timeMs: t, flags: 1 };
    const resV2 = adapterV2.sampleOnce(input);
    const resV3 = adapterV3.sampleOnce(input);
    assert.equal(resV3.status, 0, `v3 sample status t=${t}`);
    assert.equal(resV3.rows.length, 2, `v3 row count t=${t}`);
    assert.deepEqual(
      resV3.rows.map((r) => Array.from(r)),
      resV2.rows.map((r) => Array.from(r)),
      `v3 rows == v2 rows t=${t}`,
    );
    assert.deepEqual(Array.from(resV3.sideTablesWords), Array.from(resV2.sideTablesWords), `v3 side words == v2 t=${t}`);
    assert.deepEqual(resV3.sideTables, resV2.sideTables, `v3 side tables == v2 t=${t}`);
    const tables = resV3.sideTables ? resV3.sideTables.tables : decoded.tables;
    const tablesV2 = resV2.sideTables ? resV2.sideTables.tables : decoded.tables;
    for (let i = 0; i < rows.length; i += 1) {
      assertStrictDecode(assert, resV3.rows[i], tables, `v3 strict t=${t} row=${i}`);
      const actual = decodeSampleRow(resV3.rows[i], tables);
      const ours = decodeSampleRowFields(resV3.rows[i], resV3.sideTables ? resV3.sideTables : decoded);
      assertSampleMatches(assert, ours, actual, `v3 fields t=${t} row=${i}`);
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
      assertSampleMatches(assert, actual, js.final, `v3 vs oracle t=${t} row=${i}`);
      assert.deepEqual(
        decodeRowOverrides(rows[i], resV3.rows[i], tables),
        decodeRowOverrides(rows[i], resV2.rows[i], tablesV2),
        `v3 overrides == v2 overrides t=${t} row=${i}`,
      );
    }
  }
});

test('v3 transition registry parity: matches v2 adapter registry and JS oracle across frames', () => {
  const adapterV2 = v2Adapter();
  const adapterV3 = v3Adapter();
  const oracleRegistry = createTransitionRegistryOracle();
  const registryV2 = createAnimTransitionRegistry({ adapter: adapterV2 });
  const registryV3 = createAnimTransitionRegistry({ adapter: adapterV3 });
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      transitionEntry(pool, { property: 'all', duration: 0.5, timing: 'linear' }),
      transitionEntry(pool, { property: 'background', duration: 0.25, timing: 'linear' }),
      transitionEntry(pool, { property: 'opacity', duration: 0.2, delay: 0.1, timing: 'linear' }),
    ] }],
    transforms: [transformRow([1, 0, 0, 1, 0, 0])],
    shadows: [shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1] })])],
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
    shadowRef: 1,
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
  const nodeV2 = {};
  const nodeV3 = {};
  const nodeOracle = {};
  for (const frame of frames) {
    const row = makeStyleRow(frame.style);
    const staticFields = decodeStatic(row, decoded.tables);
    const computed = captureComputedForRegistry(staticFields);
    const oracleResult = oracleRegistry.advance({
      node: nodeOracle, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0,
    });
    const resV2 = registryV2.advance({
      node: nodeV2, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0,
    });
    const resV3 = registryV3.advance({
      node: nodeV3, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0,
    });
    assert.deepEqual(resV3, resV2, `v3 registry result == v2 t=${frame.t}`);
    assert.equal(resV3.runningCount, oracleResult.runningCount, `runningCount t=${frame.t}`);
    const overrideKeys = resV3.overrides ? Object.keys(resV3.overrides).length : 0;
    assert.equal(resV3.trackCount, overrideKeys, `trackCount == override keys t=${frame.t}`);
    assert.ok(resV3.trackCount <= oracleResult.trackCount, `trackCount t=${frame.t}`);
    const oracleStyle = applyRegistryOverridesToStaticFields(staticFields, oracleResult.overrides);
    const adapterStyle = applyRegistryOverridesToStaticFields(staticFields, resV3.overrides);
    assertSampleMatches(assert, adapterStyle, oracleStyle, `v3 registry parity t=${frame.t}`);
  }
  registryV2.clear();
  registryV3.clear();
});
