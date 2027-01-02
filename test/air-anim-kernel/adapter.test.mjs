/**
 * M225 adapter tests: the unified-core animation kernel adapter
 * (`src/air-runtime/anim-kernel-adapter.mjs`) against the real unified core
 * (`crates/audit-core/dist/audit_core.wasm`, core ABI v5, caps 0x7ffffffe,
 * CAP_ANIM 0x400)
 * and the JS parity oracle (`./oracle.mjs`: production JS `sampleAnimatedStyle`
 * + `createTransitionRegistryOracle`).
 *
 * Covered:
 *   - fail-closed core validation (CAP_ANIM missing, probes missing, ABI
 *     mismatch, capability mask invalid/mismatched, missing exports, memory
 *     mismatch, malformed exports);
 *   - KEY1 / UST1 packing parity with the reference encoders and malformed
 *     inputs;
 *   - `air_anim_sample` parity through the adapter vs the JS oracle for
 *     animations, shadows/text-shadows, multi-node trees and transitions;
 *   - `decodeRowOverrides` / `decodeSampleRowFields` output decoding and
 *     malformed-output rejection;
 *   - adapter-backed transition registry parity vs the JS oracle registry.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  ANIM_KERNEL_ABI_VERSION,
  ANIM_KERNEL_CAPABILITY,
  ANIM_KERNEL_CORE_ABI_VERSION,
  ANIM_KERNEL_CORE_ABI_VERSION_V5,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_KNOWN_CAPABILITIES,
  ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI,
  ANIM_KERNEL_REQUIRED_EXPORTS,
  ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  createAnimTransitionRegistry,
  decodeOutputSideTables,
  decodeRowOverrides,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  isAnimKernelAdapter,
  isAnimKernelAdapterError,
  keyframesFromLookup,
  packNodeRows,
  packStyleRows,
  packUst1SideTables,
  pseudoCodeOf,
  resolveAnimKernelAdapter,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { setValueCoreAdapterProvider, getValueCoreAdapterProvider } from '../../src/air-style/value-core-adapter.mjs';
import { getStyleRecordV2Interner } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  AnimKernel,
  instantiateAnimKernel,
  encodeKey1,
  makeStringPool,
  animationEntry,
  transitionEntry,
  transformRow,
  shadowLayer,
  shadowRow,
  encodeUst1Doc,
  decodeUst1Doc,
  makeStyleRow,
  makeNodeRow,
  concatRows,
  outputTables,
  decodeSampleRow,
  SIDE_REF_NONE,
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

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);

let cachedCore = null;
const initialValueCoreProvider = getValueCoreAdapterProvider();

function loadRealCore() {
  if (cachedCore === null) {
    const core = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 5 });
    cachedCore = core;
    setValueCoreAdapterProvider({ exports: core.exports, memory: core.memory });
  }
  return cachedCore;
}

test.after(() => {
  setValueCoreAdapterProvider(initialValueCoreProvider);
});

function realAdapter() {
  return createAnimKernelAdapter({ core: loadRealCore() });
}

/** Build a fake unified-core wrapper around the real core exports. */
function fakeCore(options = {}) {
  const core = loadRealCore();
  const base = core.exports;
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
    : (options.coreCaps !== undefined ? options.coreCaps : core.capabilities);
  return { exports: exportsObj, memory: options.memory !== undefined ? options.memory : base.memory, capabilities };
}

function expectError(fn, code, label) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AnimKernelAdapterError, `${label}: expected AnimKernelAdapterError, got ${error && error.name}`);
    assert.equal(error.code, code, `${label}: code ${error.code} !== ${code} (${error.message})`);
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

// ---------------------------------------------------------------------------
// Validation / capability fail-closed
// ---------------------------------------------------------------------------

test('adapter validates the real unified core and reports CAP_ANIM ABI v5 binding', () => {
  const adapter = realAdapter();
  assert.equal(isAnimKernelAdapter(adapter), true);
  assert.equal(adapter.schema, 'anim-kernel-adapter/1');
  assert.equal(adapter.namespace, 'anim');
  assert.equal(adapter.abiVersion, ANIM_KERNEL_ABI_VERSION);
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilityBit, ANIM_KERNEL_CAPABILITY);
  assert.equal(ANIM_KERNEL_CAPABILITY, 0x400);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION, 5);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS], [5]);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.deepEqual({ ...ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI }, { 5: 0x7ffffffe });
  assert.equal(ANIM_KERNEL_REQUIRED_EXPORTS.length, 12);
  assert.equal(loadRealCore().exports.air_core_abi_version(), 5);
  const report = adapter.report();
  assert.equal(report.coreAbiVersion, 5);
  assert.equal(report.capabilities, 0x7ffffffe);
  assert.equal(report.capabilities & ANIM_KERNEL_CAPABILITY, ANIM_KERNEL_CAPABILITY);
  assert.ok(report.memoryByteLength > 0);
  assert.equal(adapter.hasCapability(), true);
  assert.equal(adapter.report().capabilities, loadRealCore().capabilities);
});

test('core ABI v5 (caps 0x7ffffffe) is accepted and retired ABI 1-4 versions are rejected fail-closed', () => {
  const adapter = createAnimKernelAdapter({ core: fakeCore({ coreAbi: 5, coreCaps: 0x7ffffffe }) });
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilities, 0x7ffffffe);
  assert.equal(adapter.hasCapability(), true);
  const minimal = createAnimKernelAdapter({ core: fakeCore({ coreAbi: 5, coreCaps: 0x400 }) });
  assert.equal(minimal.coreAbiVersion, 5);
  assert.equal(minimal.capabilities, 0x400);
  for (const retiredAbi of [1, 2, 3, 4]) {
    const mask = { 1: 0x7e, 2: 0xffe, 3: 0x1ffe, 4: 0x7ffe }[retiredAbi];
    expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreAbi: retiredAbi, coreCaps: mask }) }),
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH, `retired core abi ${retiredAbi}`);
  }
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreAbi: 5, coreCaps: 0x80000400 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID, 'v5 unknown bit 31');
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreAbi: 5, coreCaps: 0x7ffffbfe }) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING, 'v5 missing CAP_ANIM');
});

test('adapter source resolution: core, unifiedCore, exports+memory, bootstrap binding, wasmBytes, adapter passthrough', () => {
  const core = loadRealCore();
  assert.equal(resolveAnimKernelAdapter(null), null);
  assert.equal(resolveAnimKernelAdapter(undefined), null);
  const binding = { exports: core.exports, memory: core.memory, capabilities: core.capabilities };
  const boot = { bindings: { anim: binding } };
  const a = resolveAnimKernelAdapter({ core });
  assert.equal(isAnimKernelAdapter(a), true);
  assert.equal(resolveAnimKernelAdapter(a), a, 'adapter passthrough');
  assert.equal(resolveAnimKernelAdapter({ adapter: a }), a);
  // `{ adapter: <core source> }` resolves like `{ core }` / `{ unifiedCore }`.
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ adapter: core })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ adapter: binding })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ adapter: { exports: core.exports, memory: core.memory } })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ unifiedCore: core })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ animCore: core })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ binding: core })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ exports: core.exports, memory: core.memory })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ bootstrap: boot })), true);
  assert.equal(isAnimKernelAdapter(resolveAnimKernelAdapter({ wasmBytes: readFileSync(CORE_WASM_PATH) })), true);
  assert.equal(isAnimKernelAdapter(createAnimKernelAdapter({ adapter: a })), true);
  expectError(() => createAnimKernelAdapter(), ANIM_KERNEL_ERROR.INVALID_SOURCE, 'create without source');
  expectError(() => createAnimKernelAdapter({}), ANIM_KERNEL_ERROR.INVALID_SOURCE, 'empty options');
});

test('capability check is fail-closed: core without CAP_ANIM throws CAPABILITY_MISSING', () => {
  const maskWithoutAnim = 0x3fe;
  const core = fakeCore({ coreCaps: maskWithoutAnim });
  expectError(() => createAnimKernelAdapter({ core }), ANIM_KERNEL_ERROR.CAPABILITY_MISSING, 'no CAP_ANIM');
  const adapter = (() => {
    try {
      createAnimKernelAdapter({ core });
    } catch (error) {
      assert.equal(error.namespace, 'anim');
      assert.equal(error.capabilityBit, 0x400);
      assert.equal(error.capabilities, maskWithoutAnim);
      return error;
    }
    return null;
  })();
  assert.ok(adapter);
  // A binding wrapper without the anim namespace binding is rejected too.
  const noAnimBoot = { bindings: { anim: null } };
  expectError(() => createAnimKernelAdapter({ bootstrap: noAnimBoot }), ANIM_KERNEL_ERROR.CAPABILITY_MISSING, 'binding without anim');
});

test('validation rejects missing probes, ABI mismatch, invalid masks, export gaps and memory conflicts', () => {
  const noProbes = { exports: {}, memory: loadRealCore().memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) noProbes.exports[name] = loadRealCore().exports[name];
  noProbes.exports.memory = loadRealCore().memory;
  expectError(() => createAnimKernelAdapter({ core: { exports: noProbes.exports, memory: loadRealCore().memory } }),
    ANIM_KERNEL_ERROR.CORE_PROBES_MISSING, 'missing probes');
  for (const badAbi of [1, 2, 3, 4]) {
    expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreAbi: badAbi }) }),
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH, `core abi ${badAbi}`);
  }
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreCaps: 0x80000000 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID, 'unknown capability bit');
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreCaps: 0xfff }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID, 'reserved bit set');
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ coreCaps: 0xffe, wrapperCaps: 0x7fe }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_MISMATCH, 'wrapper/probe mismatch');
  for (const missing of ['air_anim_sample', 'air_anim_session_new', 'air_anim_set_keyframes']) {
    expectError(() => createAnimKernelAdapter({ core: fakeCore({ removeExport: missing }) }),
      ANIM_KERNEL_ERROR.MISSING_EXPORTS, `missing ${missing}`);
  }
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ overrideExports: { air_anim_abi_version: () => 2 } }) }),
    ANIM_KERNEL_ERROR.ABI_VERSION_MISMATCH, 'anim abi 2');
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ overrideExports: { air_anim_abi_version: () => 'x' } }) }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'anim abi non-number');
  const otherMemory = { buffer: new ArrayBuffer(65536) };
  expectError(() => createAnimKernelAdapter({ core: fakeCore({ memory: otherMemory }) }),
    ANIM_KERNEL_ERROR.MEMORY_MISMATCH, 'memory identity mismatch');
  expectError(() => createAnimKernelAdapter({ core: { exports: loadRealCore().exports, memory: null } }),
    ANIM_KERNEL_ERROR.MEMORY_INVALID, 'missing memory');
  expectError(() => createAnimKernelAdapter({ core: { exports: null, memory: loadRealCore().memory } }),
    ANIM_KERNEL_ERROR.INVALID_SOURCE, 'null exports is not a core source');
});

// ---------------------------------------------------------------------------
// KEY1 / UST1 / row packing
// ---------------------------------------------------------------------------

test('KEY1 encoder matches the reference test encoder byte-for-byte', () => {
  const specs = [
    { keyframes: [{ name: 'fade', frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] }] },
    { keyframes: [
      { name: 'spin', frames: [
        { offset: 0, timingFunction: 'linear', declarations: { transform: 'rotate(0deg)', 'background-color': 'rgb(255, 0, 0)' } },
        { offset: 1, timingFunction: 'steps(2, end)', declarations: { transform: 'rotate(90deg)', 'background-color': 'rgb(0, 0, 255)' } },
      ] },
      { name: 'fade', frames: [
        { offset: 0, declarations: 'opacity: 0; border-radius: 10px' },
        { offset: 0.5, declarations: { opacity: '0.5' } },
        { offset: 1, declarations: { opacity: '1' } },
      ] },
    ] },
    { keyframes: [{ name: '淡出', frames: [{ offset: 0, declarations: { opacity: '1' } }] }] },
  ];
  for (const spec of specs) {
    const ours = encodeKey1Keyframes(spec);
    const ref = encodeKey1(spec);
    assert.deepEqual(Array.from(ours), Array.from(ref), 'KEY1 words match reference encoder');
  }
  // Prebuilt words pass through as a copy.
  const words = encodeKey1(specs[0]);
  const copy = encodeKey1Keyframes(words);
  assert.deepEqual(Array.from(copy), Array.from(words));
  assert.notEqual(copy, words);
});

test('KEY1 encoder rejects malformed specs fail-closed', () => {
  const bad = [
    [{ keyframes: [{ name: '', frames: [{ offset: 0, declarations: {} }] }] }, 'empty name'],
    [{ keyframes: [{ name: 'a', frames: [] }] }, 'empty frames'],
    [{ keyframes: [{ name: 'a', frames: [{ offset: 1.5, declarations: {} }] }] }, 'offset > 1'],
    [{ keyframes: [{ name: 'a', frames: [{ offset: Number.NaN, declarations: {} }] }] }, 'nan offset'],
    [{ keyframes: [{ name: 'a', frames: [{ offset: 0, declarations: [] }] }] }, 'array declarations'],
    [{ keyframes: [{ name: 'a', frames: [{ offset: 0, declarations: {}, timingFunction: 5 }] }] }, 'non-string timing'],
    [{ keyframes: [{ name: 'a', frames: [{ offset: 0, declarations: {} }] }, { name: 'A', frames: [{ offset: 0, declarations: {} }] }] }, 'duplicate name'],
    [{ keyframes: [{ name: 'a\uD800', frames: [{ offset: 0, declarations: {} }] }] }, 'lone surrogate'],
    [null, 'null spec'],
  ];
  for (const [spec, label] of bad) {
    expectError(() => encodeKey1Keyframes(spec), ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, label);
  }
});

test('keyframesFromLookup gathers producer frames, skips missing/empty entries and fails closed on lookup faults', () => {
  const frames = [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ];
  const lookup = (name) => {
    if (name === 'fade' || name === 'FADE') return frames;
    if (name === 'empty') return [];
    if (name === 'boom') throw new Error('hostile');
    return null;
  };
  const spec = keyframesFromLookup(lookup, ['fade', 'FADE', 'missing', 'empty', '', null, 3, 'fade']);
  assert.equal(spec.keyframes.length, 1);
  assert.equal(spec.keyframes[0].name, 'fade');
  assert.equal(spec.keyframes[0].frames, frames);
  assert.deepEqual(keyframesFromLookup(null, ['fade']), { keyframes: [] });

  expectError(() => keyframesFromLookup(lookup, ['boom']), ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, 'hostile lookup fault');
  assert.throws(
    () => keyframesFromLookup(lookup, ['fade', 'boom']),
    (err) => err && err.code === ANIM_KERNEL_ERROR.INVALID_KEYFRAMES && err.cause instanceof Error && err.cause.message === 'hostile',
  );
});

test('UST1 packer round-trips decoded docs, converts ASV2 containers and preserves non-canonical flag', () => {
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' }),
      transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' }),
    ] }],
    transforms: [transformRow([1, 0, 0, 1, 5, 6])],
    shadows: [shadowRow(1, [shadowLayer({ x: 1, y: 2, blur: 3, spread: 0, color: [1, 0, 0, 0.5] })])],
    strings: pool.strings,
  };
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const words = packUst1SideTables(decoded);
  assert.equal(words[4] & 1, 0, 'canonical flag clear');
  assert.equal(Array.isArray(words), false);
  const round = decodeOutputSideTables(words);
  assert.deepEqual(round.tables, decoded.tables);
  assert.deepEqual(round.strings, decoded.strings);
  // bytes / words passthrough
  const bytes = encodeUst1Doc(doc);
  const fromBytes = packUst1SideTables(bytes);
  assert.deepEqual(Array.from(fromBytes), Array.from(words));
  const fromWords = packUst1SideTables(words);
  assert.deepEqual(Array.from(fromWords), Array.from(words));
  assert.notEqual(fromWords, words);
  // null -> valid empty UST1 document
  const emptyWords = packUst1SideTables(null);
  const empty = decodeOutputSideTables(emptyWords);
  assert.equal(empty.tables.animations.length, 0);
  assert.equal(empty.strings.length, 0);
  // ASV2 container path (resolver-style container + interner maps)
  const tables = createSideTables();
  tables.animations = [decoded.tables.animations[0]];
  tables.transforms = [decoded.tables.transforms[0]];
  tables.shadows = [decoded.tables.shadows[0]];
  const interner = getStyleRecordV2Interner(tables);
  interner.keyframes.set('fade', 1);
  interner.properties.set('opacity', 2);
  const asv2Words = packUst1SideTables(tables);
  const asv2Decoded = decodeOutputSideTables(asv2Words);
  assert.deepEqual(asv2Decoded.tables.animations, tables.animations);
  assert.deepEqual(asv2Decoded.strings, ['fade', 'opacity']);
  // ASV2 container with an unresolved string id fails closed
  interner.keyframes.clear();
  expectError(() => packUst1SideTables(tables), ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES, 'missing interner key');
});

test('row packers: 128-word style rows, 8-word node rows, pseudo mapping', () => {
  const row = makeStyleRow({ opacity: 0.5, animationsRef: 1 });
  const flat = packStyleRows([row, row]);
  assert.equal(flat.length, 256);
  assert.deepEqual(Array.from(flat.slice(0, 128)), Array.from(row));
  expectError(() => packStyleRows([row.slice(0, 100)]), ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS, 'short row');
  expectError(() => packStyleRows(new Uint32Array(129)), ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS, 'unaligned flat');

  const nodes = packNodeRows([
    { nodeId: 7, styleRow: 0, pseudo: '::before' },
    { nodeId: 8, styleRow: 1, pseudo: 'after', parent: 0, childStart: 0, childCount: 0 },
  ]);
  assert.equal(nodes.length, 16);
  assert.equal(nodes[0], 0xffffffff, 'parent -1');
  assert.equal(nodes[3], 7);
  assert.equal(nodes[5], 1, '::before -> pseudo 1');
  assert.equal(nodes[8], 0, 'parent 0');
  assert.equal(nodes[13], 2, 'after -> pseudo 2');
  assert.equal(pseudoCodeOf(undefined), 0);
  assert.equal(pseudoCodeOf('::after'), 2);
  assert.equal(pseudoCodeOf('none'), 0);
  expectError(() => pseudoCodeOf('::placeholder'), ANIM_KERNEL_ERROR.INVALID_INPUT, 'unsupported pseudo');
  expectError(() => packNodeRows([{ nodeId: 1.5 }]), ANIM_KERNEL_ERROR.INVALID_TREE, 'non-integer node id');
  expectError(() => packNodeRows([{ nodeId: 1, pseudo: 3 }]), ANIM_KERNEL_ERROR.INVALID_INPUT, 'pseudo 3');
});

// ---------------------------------------------------------------------------
// Sampling parity through the adapter vs JS oracle
// ---------------------------------------------------------------------------

function adapterCheckOne({
  adapter,
  doc,
  keyframes,
  styleRow,
  timeMs,
  flags = 3,
  nodeId = 1,
  pseudo = 0,
  registry,
  nodeObj = {},
  prefix = '',
}) {
  const bytes = encodeUst1Doc(doc);
  const decoded = decodeUst1Doc(bytes);
  const ust1Words = packUst1SideTables(decoded);
  const keyframesWords = keyframes ? encodeKey1Keyframes({ keyframes }) : null;
  const node = makeNodeRow({ nodeId, styleRow: 0, pseudo });
  const res = adapter.sampleOnce({
    ust1: ust1Words,
    keyframes: keyframesWords,
    styleRows: [styleRow],
    nodeRows: [node],
    timeMs,
    flags,
  });
  assert.equal(res.status, 0, `sample status (${prefix})`);
  const tables = res.sideTables ? res.sideTables.tables : decoded.tables;
  assertStrictDecode(assert, res.rows[0], tables, `strict ${prefix}`);
  const actual = decodeSampleRow(res.rows[0], tables);
  const ours = decodeSampleRowFields(res.rows[0], res.sideTables ? res.sideTables : decoded);
  assertSampleMatches(assert, ours, actual, `decodeSampleRowFields ${prefix}`);
  const js = runJsVisitWithKeyframes({
    row: styleRow,
    tables: decoded.tables,
    strings: decoded.strings,
    keyframesByLowerName: keyframesForJs(keyframes || []),
    timeMs,
    registry: registry || createTransitionRegistryOracle(),
    nodeObj,
    pseudoKey: pseudo === 1 ? '::before' : (pseudo === 2 ? '::after' : ''),
    flags,
  });
  assertSampleMatches(assert, actual, js.final, prefix || `t=${timeMs}`);
  return { res, decoded, tables, actual, ours, js };
}

function applyOverridesToStatic(staticFields, overrides) {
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
  if (overrides.borderWidths !== undefined) {
    out.borderWidths = overrides.borderWidths.slice();
    out.borderWidth = overrides.borderWidth;
  }
  if (overrides.borderStyle !== undefined) out.borderStyle = overrides.borderStyle;
  if (overrides.radius !== undefined) out.radius = overrides.radius.slice();
  if (overrides.visibility !== undefined) out.visibility = overrides.visibility;
  if (overrides.shadowRef !== undefined) out.boxShadow = overrides.shadowRef.map((l) => ({ ...l, color: l.color.slice() }));
  if (overrides.textShadowRef !== undefined) out.textShadow = overrides.textShadowRef.map((l) => ({ ...l, color: l.color.slice() }));
  return out;
}

test('adapter animation parity vs oracle: opacity/delay/fill/iteration/direction/paused', async () => {
  const adapter = realAdapter();
  const kernel = new AnimKernel(await instantiateAnimKernel());
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'fade', duration: 1, delay: 0.2, timing: 'linear', iterationCount: 1, direction: 'normal', fillMode: 'both', playState: 'running' }),
    ] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'fade', frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] },
  ];
  const styleRow = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  for (const t of [0, 100, 200, 250, 700, 1200, 1500]) {
    const out = adapterCheckOne({ adapter, doc, keyframes, styleRow, timeMs: t, flags: 1, prefix: `fade t=${t}` });
    const overrides = decodeRowOverrides(styleRow, out.res.rows[0], out.tables);
    const staticFields = decodeSampleRow(styleRow, out.decoded.tables);
    const applied = applyOverridesToStatic(staticFields, overrides);
    assertSampleMatches(assert, applied, out.actual, `overrides-to-row t=${t}`);
  }
  // Direct raw-kernel cross-check of the packed inputs (same parity fixture).
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, encodeUst1Doc(doc)), 0);
    assert.equal(kernel.setKeyframes(handle, encodeKey1Keyframes({ keyframes })), 0);
    const res = kernel.sample(handle, 700, concatRows([styleRow]), concatRows([makeNodeRow({ nodeId: 1, styleRow: 0 })]), 1);
    assert.equal(res.status, 0);
    const adapterRes = adapter.sampleOnce({
      ust1: packUst1SideTables(decodeUst1Doc(encodeUst1Doc(doc))),
      keyframes: encodeKey1Keyframes({ keyframes }),
      styleRows: [styleRow],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 700,
      flags: 1,
    });
    assert.deepEqual(Array.from(adapterRes.rows[0]), Array.from(res.rows[0]), 'adapter row equals raw kernel output');
  } finally {
    kernel.freeSession(handle);
  }
});

test('adapter animation parity vs oracle: colors, currentColor, transforms, border, radius, visibility, shadows', async () => {
  const adapter = realAdapter();
  // Colors + currentColor + premultiplied alpha.
  let pool = makeStringPool();
  let doc = { animations: [{ entries: [animationEntry(pool, { name: 'accent', duration: 1, timing: 'linear' })] }], strings: pool.strings };
  let keyframes = [
    { name: 'accent', frames: [
      { offset: 0, declarations: { color: 'rgb(255, 0, 0)', 'background-color': 'currentColor', 'border-color': 'currentColor' } },
      { offset: 1, declarations: { color: 'rgb(0, 0, 255)', 'background-color': 'currentColor', 'border-color': 'currentColor' } },
    ] },
  ];
  const colorRow = makeStyleRow({ color: [0.25, 0.5, 0.75, 1], bgColor: [0.1, 0.1, 0.1, 1], borderColor: [0.2, 0.2, 0.2, 1], animationsRef: 1 });
  for (const t of [0, 250, 500, 750, 1000]) {
    adapterCheckOne({ adapter, doc, keyframes, styleRow: colorRow, timeMs: t, flags: 1, prefix: `accent t=${t}` });
  }
  // Transform / border / radius / visibility / border-style + step easing.
  pool = makeStringPool();
  doc = { animations: [{ entries: [animationEntry(pool, { name: 'move', duration: 1, timing: 'linear' })] }], transforms: [transformRow([1, 0, 0, 1, 5, 6])], strings: pool.strings };
  keyframes = [
    { name: 'move', frames: [
      { offset: 0, timingFunction: 'steps(4, end)', declarations: {
        transform: 'translateX(0px) rotate(0deg)', 'border-width': '0px', 'border-radius': '0px', 'border-style': 'solid', visibility: 'hidden',
      } },
      { offset: 1, declarations: {
        transform: 'translateX(100px) rotate(90deg)', 'border-width': '8px', 'border-radius': '12px', 'border-style': 'dashed', visibility: 'visible',
      } },
    ] },
  ];
  const moveRow = makeStyleRow({ transformRef: 1, borderWidths: [2, 2, 2, 2], radius: [4, 4, 4, 4], borderStyle: 1, visibility: 1, animationsRef: 1 });
  for (const t of [0, 125, 250, 500, 750, 1000]) {
    adapterCheckOne({ adapter, doc, keyframes, styleRow: moveRow, timeMs: t, flags: 1, prefix: `move t=${t}` });
  }
  // Box-shadow / text-shadow layers + inset mismatch + to-none.
  pool = makeStringPool();
  doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'glow', duration: 1, timing: 'linear' })] }],
    shadows: [shadowRow(3, [
      shadowLayer({ x: 2, y: 4, blur: 6, spread: 1, color: [1, 0, 0, 0.5] }),
      shadowLayer({ x: 1, y: 1, blur: 2, spread: 0, color: [0.2, 0.4, 0.6, 0.8] }),
    ], { boxLayers: 1, textLayers: 1 })],
    strings: pool.strings,
  };
  keyframes = [{ name: 'glow', frames: [
    { offset: 0, declarations: { 'box-shadow': '0px 0px 0px rgba(0, 0, 0, 0)', 'text-shadow': '0px 0px 0px rgba(255, 255, 255, 0)' } },
    { offset: 1, declarations: { 'box-shadow': '4px 8px 12px 2px rgba(0, 0, 0, 0.5)', 'text-shadow': '2px 3px 4px rgba(255, 0, 0, 1)' } },
  ] }];
  const shadowRowStyle = makeStyleRow({ shadowRef: 1, animationsRef: 1 });
  for (const t of [0, 250, 500, 750, 1000]) {
    const out = adapterCheckOne({ adapter, doc, keyframes, styleRow: shadowRowStyle, timeMs: t, flags: 1, prefix: `glow t=${t}` });
    const overrides = decodeRowOverrides(shadowRowStyle, out.res.rows[0], out.tables);
    const staticFields = decodeSampleRow(shadowRowStyle, out.decoded.tables);
    const applied = applyOverridesToStatic(staticFields, overrides);
    assertSampleMatches(assert, applied, out.actual, `shadow overrides-to-row t=${t}`);
  }
  // Multi-record composition + endpoint synthesis + missing keyframes.
  pool = makeStringPool();
  doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'a', duration: 1, timing: 'linear' }),
      animationEntry(pool, { name: 'b', duration: 1, timing: 'linear' }),
    ] }],
    strings: pool.strings,
  };
  keyframes = [
    { name: 'a', frames: [{ offset: 0, declarations: { opacity: '0.2' } }, { offset: 1, declarations: { opacity: '0.8' } }] },
    { name: 'b', frames: [{ offset: 0.5, declarations: { opacity: '1' } }] },
  ];
  for (const t of [0, 100, 250, 500, 750, 1000]) {
    adapterCheckOne({ adapter, doc, keyframes, styleRow: makeStyleRow({ opacity: 0.4, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `compose t=${t}` });
  }
});

test('adapter multi-node sampling parity: parent/child tree rows and worked pseudo codes', () => {
  const adapter = realAdapter();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' }),
      transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' }),
    ] }],
    strings: pool.strings,
  };
  const keyframes = [{ name: 'fade', frames: [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ] }];
  const rowA = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const rowB = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const res = adapter.sampleOnce({
    ust1: packUst1SideTables(decoded),
    keyframes: encodeKey1Keyframes({ keyframes }),
    styleRows: [rowA, rowB],
    nodeRows: [
      { nodeId: 10, styleRow: 0, pseudo: 0 },
      { nodeId: 11, styleRow: 1, pseudo: '::before', parent: 0 },
      { nodeId: 12, styleRow: 1, pseudo: '::after' },
    ],
    timeMs: 500,
    flags: 1,
  });
  assert.equal(res.rows.length, 3);
  const values = res.rows.map((row) => decodeSampleRowFields(row, res.sideTables || decoded).opacity);
  for (const v of values) assert.ok(Math.abs(v - 0.5) < 1e-6, `sampled opacity ${v}`);
  // Empty tree sample returns zero rows.
  const empty = adapter.sampleOnce({ ust1: packUst1SideTables(decoded), timeMs: 0, styleRows: [], nodeRows: [], flags: 1 });
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.sideTablesWords.length, 0);
});

test('adapter transition sampling parity: stateful registry across frames vs JS oracle', () => {
  const adapter = realAdapter();
  const registry = createTransitionRegistryOracle();
  const nodeObj = {};
  const pool = makeStringPool();
  const doc = { animations: [{ entries: [transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' })] }], strings: pool.strings };
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const session = adapter.createSession();
  session.setSideTables(packUst1SideTables(decoded));
  try {
    const frames = [
      { t: 0, opacity: 1.0 },
      { t: 100, opacity: 0.0 },
      { t: 300, opacity: 0.0 },
      { t: 350, opacity: 1.0 },
      { t: 550, opacity: 1.0 },
      { t: 800, opacity: 1.0 },
      { t: 900, opacity: 1.0 },
    ];
    for (const frame of frames) {
      const row = makeStyleRow({ opacity: frame.opacity, animationsRef: 1 });
      const res = session.sample({
        timeMs: frame.t,
        styleRows: [row],
        nodeRows: [{ nodeId: 42, styleRow: 0 }],
        flags: 2,
      });
      const tables = res.sideTables ? res.sideTables.tables : decoded.tables;
      const actual = decodeSampleRow(res.rows[0], tables);
      const js = runJsVisitWithKeyframes({
        row, tables: decoded.tables, strings: decoded.strings, keyframesByLowerName: {},
        timeMs: frame.t, registry, nodeObj, pseudoKey: '', flags: 2,
      });
      assertSampleMatches(assert, actual, js.final, `transition t=${frame.t}`);
      const overrides = decodeRowOverrides(row, res.rows[0], tables);
      const applied = applyOverridesToStatic(decodeSampleRow(row, decoded.tables), overrides);
      assertSampleMatches(assert, applied, js.final, `transition overrides t=${frame.t}`);
    }
  } finally {
    session.dispose();
  }
});

// ---------------------------------------------------------------------------
// Adapter-backed transition registry
// ---------------------------------------------------------------------------

test('adapter transition registry matches the JS oracle registry across frames', () => {
  const adapter = realAdapter();
  const oracleRegistry = createTransitionRegistryOracle();
  const adapterRegistry = createAnimTransitionRegistry({ adapter });
  const nodeObj = {};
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
  const animStyle = animationStyleFromRow(animRow, decoded.strings);
  const transitionRecords = animStyle.transitions;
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
    { t: 1400, style: base },
    { t: 2000, style: base },
  ];
  for (const frame of frames) {
    const row = makeStyleRow(frame.style);
    const staticFields = decodeStatic(row, decoded.tables);
    const computed = captureComputedForRegistry(staticFields);
    const oracleResult = oracleRegistry.advance({
      node: nodeObj, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0,
    });
    const adapterResult = adapterRegistry.advance({
      node: nodeObj, pseudo: '', computed, transitionRecords, timeMs: frame.t, startMs: 0, animKernelAdapter: adapter,
    });
    assert.equal(adapterResult.runningCount, oracleResult.runningCount, `runningCount t=${frame.t}`);
    // anim-v2 ANM1 metadata exposes the real started/retargeted/settled counters.
    assert.equal(adapterResult.startedCount, oracleResult.startedCount, `startedCount t=${frame.t}`);
    assert.equal(adapterResult.retargetedCount, oracleResult.retargetedCount, `retargetedCount t=${frame.t}`);
    assert.equal(adapterResult.settledCount, oracleResult.settledCount, `settledCount t=${frame.t}`);
    // trackCount comes from the ANM1 node record (active tracks after the visit)
    // and overrideMask keeps discrete static-equal overrides, so it matches both
    // the override keys and the JS oracle track count.
    const overrideKeys = adapterResult.overrides ? Object.keys(adapterResult.overrides).length : 0;
    assert.equal(adapterResult.trackCount, overrideKeys, `trackCount == override keys t=${frame.t}`);
    assert.equal(adapterResult.trackCount, oracleResult.trackCount, `trackCount == oracle t=${frame.t}: ${adapterResult.trackCount} vs ${oracleResult.trackCount}`);
    // inspect().tracks comes from the ANM1 active track snapshots and matches the
    // JS oracle registry tracks (property, timingFunction, timing, from/to).
    const oracleInspected = oracleRegistry.inspect(nodeObj, '');
    const adapterInspected = adapterRegistry.inspect(nodeObj, '');
    assert.equal(adapterInspected.tracks.length, oracleInspected.tracks.length, `tracks length t=${frame.t}`);
    for (let i = 0; i < adapterInspected.tracks.length; i += 1) {
      const a = adapterInspected.tracks[i];
      const o = oracleInspected.tracks[i];
      assert.equal(a.property, o.property, `track[${i}] property t=${frame.t}`);
      assert.equal(a.timingFunction, o.timingFunction, `track[${i}] timingFunction t=${frame.t}`);
      assert.ok(Math.abs(a.startTimeMs - o.startTimeMs) <= 1e-9, `track[${i}] startTimeMs t=${frame.t}`);
      assert.ok(Math.abs(a.durationMs - o.durationMs) <= 1e-6, `track[${i}] durationMs t=${frame.t}`);
      assert.ok(Math.abs(a.delayMs - o.delayMs) <= 1e-6, `track[${i}] delayMs t=${frame.t}`);
      assert.deepEqual(a.from, o.from, `track[${i}] from t=${frame.t}`);
      assert.deepEqual(a.to, o.to, `track[${i}] to t=${frame.t}`);
    }
    const oracleStyle = applyRegistryOverridesToStaticFields(staticFields, oracleResult.overrides);
    const adapterStyle = applyRegistryOverridesToStaticFields(staticFields, adapterResult.overrides);
    assertSampleMatches(assert, adapterStyle, oracleStyle, `registry parity t=${frame.t}`);
  }
  assert.ok(adapterRegistry.size >= 1);
  const inspected = adapterRegistry.inspect(nodeObj, '');
  assert.ok(inspected && inspected.computed && Array.isArray(inspected.tracks));
  assert.equal(adapterRegistry.pruneUnvisited(new Set([nodeObj])), 0);
  assert.ok(adapterRegistry.size >= 1);
  assert.equal(adapterRegistry.pruneUnvisited(new Set()), 1);
  assert.equal(adapterRegistry.size, 0);
  assert.equal(adapterRegistry.inspect(nodeObj, ''), null);
  adapterRegistry.clear();
});

test('adapter transition registry: transform-only and box-shadow-only changes refresh side tables (P1-1 regression)', () => {
  const adapter = realAdapter();
  // Transform-only transition: the synthetic row words, strings and transition
  // entries stay identical; only the transform table matrix changes, so the
  // input signature must cover tables.transforms and refresh setSideTables.
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [transitionEntry(pool, { property: 'transform', duration: 0.4, timing: 'linear' })] }],
    transforms: [transformRow([1, 0, 0, 1, 0, 0]), transformRow([1, 0, 0, 1, 100, 0])],
    strings: pool.strings,
  };
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const records = animationStyleFromRow(decoded.tables.animations[0], decoded.strings).transitions;
  const oracleRegistry = createTransitionRegistryOracle();
  const adapterRegistry = createAnimTransitionRegistry({ adapter });
  const nodeObj = {};
  for (const frame of [{ t: 0, ref: 1 }, { t: 100, ref: 2 }, { t: 200, ref: 2 }, { t: 300, ref: 2 }, { t: 600, ref: 2 }]) {
    const row = makeStyleRow({ transformRef: frame.ref, animationsRef: 1 });
    const staticFields = decodeStatic(row, decoded.tables);
    const computed = captureComputedForRegistry(staticFields);
    const oracleResult = oracleRegistry.advance({
      node: nodeObj, pseudo: '', computed, transitionRecords: records, timeMs: frame.t, startMs: 0,
    });
    const adapterResult = adapterRegistry.advance({
      node: nodeObj, pseudo: '', computed, transitionRecords: records, timeMs: frame.t, startMs: 0, animKernelAdapter: adapter,
    });
    assert.equal(adapterResult.runningCount, oracleResult.runningCount, `transform runningCount t=${frame.t}`);
    if (frame.t === 200) {
      assert.ok(adapterResult.overrides && adapterResult.overrides.transform, 'transform override present at 200ms');
      const m = adapterResult.overrides.transform;
      assert.ok(Math.abs(m[0] - 1) < 1e-6 && Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && Math.abs(m[3] - 1) < 1e-6, 'matrix linear part');
      assert.ok(Math.abs(m[4] - 25) < 1e-4, `matrix@200ms tx ${m[4]} (expected 25)`);
      assert.ok(Math.abs(m[5]) < 1e-6, 'matrix@200ms ty 0');
    }
    if (oracleResult.overrides && oracleResult.overrides.transform) {
      assert.ok(adapterResult.overrides && adapterResult.overrides.transform, `adapter transform override t=${frame.t}`);
      for (let i = 0; i < 6; i += 1) {
        assert.ok(Math.abs(adapterResult.overrides.transform[i] - oracleResult.overrides.transform[i]) < 1e-4, `matrix[${i}] t=${frame.t}`);
      }
    } else {
      assert.equal(adapterResult.overrides ? adapterResult.overrides.transform : undefined, undefined, `no transform override t=${frame.t}`);
    }
    const oracleStyle = applyRegistryOverridesToStaticFields(staticFields, oracleResult.overrides);
    const adapterStyle = applyRegistryOverridesToStaticFields(staticFields, adapterResult.overrides);
    assertSampleMatches(assert, adapterStyle, oracleStyle, `transform registry parity t=${frame.t}`);
  }
  adapterRegistry.clear();

  // Box-shadow-only transition: same layer count, changed offsets/blur/color.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [transitionEntry(pool2, { property: 'box-shadow', duration: 0.4, timing: 'linear' })] }],
    shadows: [
      shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [1, 0, 0, 0.5] })]),
      shadowRow(1, [shadowLayer({ x: 8, y: 4, blur: 4, spread: 0, color: [0, 0, 1, 0.5] })]),
    ],
    strings: pool2.strings,
  };
  const decoded2 = decodeUst1Doc(encodeUst1Doc(doc2));
  const records2 = animationStyleFromRow(decoded2.tables.animations[0], decoded2.strings).transitions;
  const oracle2 = createTransitionRegistryOracle();
  const adapter2 = createAnimTransitionRegistry({ adapter });
  const nodeObj2 = {};
  for (const frame of [{ t: 0, ref: 1 }, { t: 100, ref: 2 }, { t: 200, ref: 2 }, { t: 600, ref: 2 }]) {
    const row = makeStyleRow({ shadowRef: frame.ref, animationsRef: 1 });
    const staticFields = decodeStatic(row, decoded2.tables);
    const computed = captureComputedForRegistry(staticFields);
    const oracleResult = oracle2.advance({
      node: nodeObj2, pseudo: '', computed, transitionRecords: records2, timeMs: frame.t, startMs: 0,
    });
    const adapterResult = adapter2.advance({
      node: nodeObj2, pseudo: '', computed, transitionRecords: records2, timeMs: frame.t, startMs: 0, animKernelAdapter: adapter,
    });
    assert.equal(adapterResult.runningCount, oracleResult.runningCount, `shadow runningCount t=${frame.t}`);
    if (frame.t === 200) {
      assert.ok(adapterResult.overrides && Array.isArray(adapterResult.overrides.shadow), 'shadow override present at 200ms');
      assert.equal(adapterResult.overrides.shadow.length, 1);
      const layer = adapterResult.overrides.shadow[0];
      assert.ok(Math.abs(layer.x - 2) < 1e-4, `shadow x ${layer.x} (expected 2)`);
      assert.ok(Math.abs(layer.y - 1) < 1e-4, `shadow y ${layer.y} (expected 1)`);
      assert.ok(Math.abs(layer.blur - 1) < 1e-4, `shadow blur ${layer.blur} (expected 1)`);
      assert.ok(Math.abs(layer.spread) < 1e-6, 'shadow spread 0');
      assert.ok(Math.abs(layer.color[0] - 0.75) < 1e-4, `shadow color r ${layer.color[0]}`);
      assert.ok(Math.abs(layer.color[2] - 0.25) < 1e-4, `shadow color b ${layer.color[2]}`);
      assert.ok(Math.abs(layer.color[3] - 0.5) < 1e-4, `shadow color a ${layer.color[3]}`);
      assert.equal(layer.inset, false);
    }
    if (!oracleResult.overrides || !oracleResult.overrides.shadow) {
      assert.equal(adapterResult.overrides ? adapterResult.overrides.shadow : undefined, undefined, `no shadow override t=${frame.t}`);
    }
    const oracleStyle = applyRegistryOverridesToStaticFields(staticFields, oracleResult.overrides);
    const adapterStyle = applyRegistryOverridesToStaticFields(staticFields, adapterResult.overrides);
    assertSampleMatches(assert, adapterStyle, oracleStyle, `shadow registry parity t=${frame.t}`);
  }
  adapter2.clear();
});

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

test('adapter transition registry: no core yields an inert registry; bad core fails closed; invalid input is inert', () => {
  const inert = createAnimTransitionRegistry();
  const node = {};
  const computed = {
    opacity: 1, transform: [1, 0, 0, 1, 0, 0], color: [0, 0, 0, 1], bgColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 1],
    borderWidth: 0, borderStyle: 0, radius: [0, 0, 0, 0], visibility: 0, shadow: [],
  };
  const r1 = inert.advance({ node, pseudo: '', computed, transitionRecords: null, timeMs: 0, startMs: 0 });
  assert.deepEqual(r1, { overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0 });
  assert.equal(inert.size, 0);
  const rInvalid = inert.advance({ node, timeMs: 0 });
  assert.equal(rInvalid.overrides, null);
  // `{ adapter: <core source> }` is accepted like `{ core }` / `{ unifiedCore }`.
  const viaAdapterOption = createAnimTransitionRegistry({ adapter: loadRealCore() });
  assert.equal(viaAdapterOption.advance({ node, pseudo: '', computed, transitionRecords: null, timeMs: 0, startMs: 0 }).overrides, null);
  assert.equal(viaAdapterOption.size, 1);
  viaAdapterOption.dispose();
  // Explicit core lacking CAP_ANIM fails closed at construction.
  expectError(() => createAnimTransitionRegistry({ core: fakeCore({ coreCaps: 0x3fe }) }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING, 'registry bad core');
  // advance() with an injected core lacking CAP_ANIM fails closed too.
  const viaInput = createAnimTransitionRegistry();
  expectError(() => viaInput.advance({
    node, pseudo: '', computed, transitionRecords: null, timeMs: 0, startMs: 0,
    animKernelAdapter: fakeCore({ coreCaps: 0x3fe }),
  }), ANIM_KERNEL_ERROR.CAPABILITY_MISSING, 'advance bad core');
  // resolveAdapter hook returning a valid core enables sampling lazily.
  const lazy = createAnimTransitionRegistry({ resolveAdapter: () => loadRealCore() });
  const r0 = lazy.advance({ node, pseudo: '', computed, transitionRecords: null, timeMs: 0, startMs: 0 });
  assert.equal(r0.overrides, null);
  assert.equal(lazy.size, 1);
  assert.equal(lazy.inspect(node, '').tracks.length, 0);
  lazy.dispose();
  assert.equal(lazy.size, 0);
});

// ---------------------------------------------------------------------------
// Session / negative matrix
// ---------------------------------------------------------------------------

test('session lifecycle and kernel status errors map to typed adapter errors', () => {
  const adapter = realAdapter();
  const session = adapter.createSession();
  const pool = makeStringPool();
  const doc = { animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' })] }], strings: pool.strings };
  const bytes = encodeUst1Doc(doc);
  const row = makeStyleRow({ animationsRef: 1 });
  const node = { nodeId: 1, styleRow: 0 };

  expectError(() => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 1 }),
    ANIM_KERNEL_ERROR.SIDE_TABLES_NOT_SET, 'sample before side tables');
  expectError(() => session.setSideTables(new Uint8Array(0)), ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES, 'empty UST1');
  const corrupt = bytes.slice();
  corrupt[14 * 4] ^= 0xff;
  expectError(() => session.setSideTables(corrupt), ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES, 'corrupt checksum');
  // Canonical UST1 streams are rejected by the kernel.
  const canonicalWords = packUst1SideTables(bytes);
  assert.equal(session.setSideTables(bytes), 0);
  // invalid keyframes: offset out of range is rejected by our packer before the kernel
  expectError(() => session.setKeyframes(encodeKey1({ keyframes: [{ name: 'fade', frames: [{ offset: 2, declarations: { opacity: '0' } }] }] })),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, 'kernel rejects bad KEY1');
  // Sample flag bit2 (ANC1 context) is accepted with the default context.
  const ctxSample = session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 4 });
  assert.equal(ctxSample.status, 0);
  assert.equal(ctxSample.flags, 4);
  assert.equal(ctxSample.rows.length, 1);
  assert.equal(ctxSample.metadata, null);
  // Sample flag bit3 appends the ANM1 metadata block.
  const metaSample = session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 1 | 8 });
  assert.equal(metaSample.metadata.nodeCount, 1);
  assert.equal(metaSample.metadata.nodes[0].nodeId, 1);
  // Unknown flag bits (5..31) stay rejected (bit 2 is CONTEXT).
  expectError(() => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 16 }),
    ANIM_KERNEL_ERROR.INVALID_FLAGS, 'bad flags');
  expectError(() => session.sample({ timeMs: Number.NaN, styleRows: [row], nodeRows: [node], flags: 1 }),
    ANIM_KERNEL_ERROR.INVALID_TIME, 'non-finite time');
  const badRow = makeStyleRow({ animationsRef: 1 });
  badRow[0] = 4;
  expectError(() => session.sample({ timeMs: 0, styleRows: [badRow], nodeRows: [node], flags: 1 }),
    ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS, 'bad schema rev');
  const badNodes = new Uint32Array([0xffffffff, 0, 0, 1, 0, 3, 0, 0]);
  expectError(() => session.sample({ timeMs: 0, styleRows: [row], nodeRows: badNodes, flags: 1 }),
    ANIM_KERNEL_ERROR.INVALID_TREE, 'pseudo 3 raw tree');
  // A failed sample leaves the previous outputs untouched and the session usable.
  assert.equal(session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 1 }).rows.length, 1);
  assert.equal(session.dispose(), true);
  assert.equal(session.dispose(), false);
  expectError(() => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 1 }),
    ANIM_KERNEL_ERROR.DISPOSED, 'use after dispose');
});

test('malformed output is rejected fail-closed (out-of-bounds pointers, row count mismatch, garbage UST1)', () => {
  const pool = makeStringPool();
  const doc = { animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' })] }], strings: pool.strings };
  const row = makeStyleRow({ animationsRef: 1 });
  const node = { nodeId: 1, styleRow: 0 };
  const baseInput = {
    ust1: packUst1SideTables(decodeUst1Doc(encodeUst1Doc(doc))),
    keyframes: encodeKey1Keyframes({ keyframes: [
      { name: 'fade', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] },
    ] }),
    styleRows: [row],
    nodeRows: [node],
    timeMs: 500,
    flags: 1,
  };
  // Styles pointer out of bounds.
  const badPtr = createAnimKernelAdapter({
    core: fakeCore({ overrideExports: { air_anim_styles_ptr: () => 0x7fffff00 } }),
  });
  expectError(() => badPtr.sampleOnce(baseInput), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'styles ptr oob');
  // Row count disagrees with node rows.
  const badCount = createAnimKernelAdapter({
    core: fakeCore({ overrideExports: { air_anim_styles_count: () => 2 } }),
  });
  expectError(() => badCount.sampleOnce(baseInput), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'row count mismatch');
  // Side-table pointer reuses the style row words -> malformed UST1 stream.
  const core = loadRealCore();
  const badSide = createAnimKernelAdapter({
    core: fakeCore({ overrideExports: {
      air_anim_side_tables_word_count: () => 128,
      air_anim_side_tables_ptr: (handle) => core.exports.air_anim_styles_ptr(handle),
    } }),
  });
  expectError(() => badSide.sampleOnce(baseInput), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'garbage UST1 output');
  // Side-table pointer returning 0 for a non-zero count.
  const nullSide = createAnimKernelAdapter({
    core: fakeCore({ overrideExports: {
      air_anim_side_tables_word_count: () => 4,
      air_anim_side_tables_ptr: () => 0,
    } }),
  });
  expectError(() => nullSide.sampleOnce(baseInput), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'null side ptr');
  // decodeOutputSideTables on garbage words throws.
  expectError(() => decodeOutputSideTables(new Uint32Array(16)), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'garbage decode');
  assert.equal(decodeOutputSideTables(new Uint32Array(0)), null);
});

test('decodeRowOverrides rejects malformed output rows and reports malformed refs', () => {
  const row = makeStyleRow({ opacity: 1 });
  const out = new Uint32Array(row);
  out[86] = 9; // invalid border style enum
  expectError(() => decodeRowOverrides(row, out, null), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'bad borderStyle');
  const out2 = new Uint32Array(row);
  out2[84] = 0x7fc00000; // NaN opacity value
  out2[83] = 1;
  expectError(() => decodeRowOverrides(row, out2, null), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'NaN opacity');
  const out3 = new Uint32Array(row);
  out3[110] = 9; // transform ref out of range (no tables)
  expectError(() => decodeRowOverrides(row, out3, null), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'transform ref oob');
  const out4 = new Uint32Array(row);
  out4[109] = 1; // shadow ref out of range (no tables)
  expectError(() => decodeRowOverrides(row, out4, null), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'shadow ref oob');
  expectError(() => decodeRowOverrides(row, row.slice(0, 12), null), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'short row');
  assert.equal(decodeRowOverrides(row, row, null), null, 'identical rows -> no overrides');
});

test('decodeRowOverrides detects each paint override and reference change', () => {
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'all', duration: 1, timing: 'linear' })] }],
    transforms: [transformRow([1, 0, 0, 1, 2, 3])],
    shadows: [shadowRow(1, [shadowLayer({ x: 1, y: 1, blur: 1, spread: 0, color: [1, 0, 0, 1] })])],
    strings: pool.strings,
  };
  const keyframes = [{ name: 'all', frames: [
    { offset: 0, declarations: {
      opacity: '1', color: 'rgb(255, 0, 0)', 'background-color': 'rgb(0, 255, 0)', 'border-color': 'rgb(0, 0, 255)',
      'border-width': '4px', 'border-style': 'dashed', 'border-radius': '8px', visibility: 'hidden',
      transform: 'translateX(10px)', 'box-shadow': '2px 2px 2px rgb(0, 0, 255)',
    } },
    { offset: 1, declarations: {
      opacity: '1', color: 'rgb(255, 0, 0)', 'background-color': 'rgb(0, 255, 0)', 'border-color': 'rgb(0, 0, 255)',
      'border-width': '4px', 'border-style': 'dashed', 'border-radius': '8px', visibility: 'hidden',
      transform: 'translateX(10px)', 'box-shadow': '2px 2px 2px rgb(0, 0, 255)',
    } },
  ] }];
  const styleRow = makeStyleRow({ opacity: 0.5, animationsRef: 1, transformRef: 1, shadowRef: 1 });
  const adapter = realAdapter();
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const res = adapter.sampleOnce({
    ust1: packUst1SideTables(decoded),
    keyframes: encodeKey1Keyframes({ keyframes }),
    styleRows: [styleRow],
    nodeRows: [{ nodeId: 1, styleRow: 0 }],
    timeMs: 0,
    flags: 1,
  });
  const tables = res.sideTables ? res.sideTables.tables : decoded.tables;
  const overrides = decodeRowOverrides(styleRow, res.rows[0], tables);
  assert.ok(overrides);
  for (const key of ['opacity', 'transform', 'color', 'bgColor', 'borderColor', 'borderWidths', 'borderWidth', 'borderStyle', 'radius', 'visibility', 'shadowRef', 'textShadowRef']) {
    assert.ok(overrides[key] !== undefined, `override ${key} present`);
  }
  assert.equal(overrides.borderStyle, 2);
  assert.equal(overrides.visibility, 1);
  assert.equal(overrides.transform.length, 6);
  assert.ok(Math.abs(overrides.transform[4] - 10) < 1e-4);
  assert.equal(overrides.shadowRef.length, 1);
  assert.equal(overrides.shadowRef[0].inset, false);
  // Applying the overrides to the static row reproduces the sampled output row.
  const staticFields = decodeSampleRow(styleRow, decoded.tables);
  const applied = applyOverridesToStatic(staticFields, overrides);
  const sampled = decodeSampleRowFields(res.rows[0], res.sideTables ? res.sideTables : decoded);
  assertSampleMatches(assert, applied, sampled, 'full override set');
});
