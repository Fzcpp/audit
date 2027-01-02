// M130: pure JS style kernel namespace adapter driven by injected unified-core
// exports/memory (and standalone style exports). Mock exports cover session
// lifecycle, registerRules/setTree/resolve, 128-word record/error/SST1 byte
// readers, fail-closed ABI 5 / capability / memory validation, and the unbound /
// report interface whose default resolver is 'kernel'.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_CORE_ADAPTER_ERROR,
  STYLE_CORE_ADAPTER_NAME,
  STYLE_CORE_ABI_VERSION,
  STYLE_CORE_ABI_VERSION_V5,
  STYLE_CORE_APR1_ERROR,
  STYLE_CORE_CAPABILITY,
  STYLE_CORE_DEFAULT_RESOLVER,
  STYLE_CORE_FUNCTION_EXPORTS,
  STYLE_CORE_KNOWN_CAPABILITIES,
  STYLE_CORE_KNOWN_CAPABILITIES_V5,
  STYLE_CORE_NODE_ERROR,
  STYLE_CORE_RECORD_WORDS,
  STYLE_CORE_REQUIRED_EXPORTS,
  STYLE_CORE_SIDE_TABLE_COUNT,
  STYLE_CORE_SIDE_TABLE_KINDS,
  STYLE_CORE_STATUS,
  STYLE_CORE_SUPPORTED_ABI_VERSIONS,
  STYLE_CORE_TREE_ERROR,
  STYLE_KERNEL_ABI_VERSION,
  StyleCoreAdapterError,
  apr1StatusToJsErrorName,
  createStyleCoreAdapter,
  describeStyleCoreNodeError,
  getStyleCoreAdapterReport,
  isStyleCoreAdapter,
  resolveStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import { CORE_ABI_VERSION, CORE_STYLE_EXPORTS, CORE_STYLE_EXPORTS_V5 } from '../../src/air-kernel-core/core-loader.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { el } from './helpers.mjs';

const DEFAULT_CAPS = STYLE_CORE_KNOWN_CAPABILITIES;
const PAGE = 65536;
const RECORDS_OFFSET = 8192;
const INPUT_PTR = 1024;
const INPUT_CAPACITY = 4096;
const APR1_BYTES = Uint8Array.from([0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0]);
const TREE_BYTES = Uint8Array.from([0x41, 0x53, 0x54, 0x31, 1, 0, 0, 0]);
const SST1_BYTES = Uint8Array.from([
  0x53, 0x53, 0x54, 0x31, 1, 0, 0, 0, 12, 0, 0, 0,
]);

function expectAdapterError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleCoreAdapterError, `expected StyleCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'StyleCoreAdapterError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) {
      const result = check(err);
      assert.notEqual(result, false, `extra check failed for ${code}: ${err.message}`);
    }
    return true;
  });
}

function makeMock(options = {}) {
  const memory = options.memory || new WebAssembly.Memory({ initial: 1 });
  const nodeCount = options.nodeCount === undefined ? 3 : options.nodeCount;
  const errors = options.errors ? options.errors.slice() : new Array(nodeCount).fill(0);
  const state = {
    memory,
    nodeCount,
    errors,
    recomputedCount: options.recomputedCount === undefined ? null : options.recomputedCount,
    sideBytes: options.sideBytes === undefined ? SST1_BYTES.slice() : new Uint8Array(options.sideBytes),
    sideRowCounts: options.sideRowCounts
      ? options.sideRowCounts.slice()
      : [1, 2, 3, 4, 5, 6, 7, 0, 9, 10, 11, 12],
    sessionSeq: 0,
    sessions: new Map(),
    inputPtr: INPUT_PTR,
    inputCapacity: INPUT_CAPACITY,
    calls: [],
    overrides: { ...(options.overrides || {}) },
    growOnEnsure: options.growOnEnsure === true,
    growOnResolve: options.growOnResolve === true,
    grewOnEnsure: false,
    grewOnResolve: false,
    freedCalls: 0,
  };
  if (state.errors.length !== state.nodeCount) throw new Error('mock errors length must match nodeCount');

  const log = (name, args) => state.calls.push({ name, args: Array.from(args) });
  const sessionOf = (handle) => state.sessions.get(handle >>> 0) || null;

  function readInput(ptr, len) {
    if (len === 0) return new Uint8Array(0);
    if (ptr === 0) return null;
    const buffer = memory.buffer;
    if (!Number.isSafeInteger(ptr + len) || ptr + len > buffer.byteLength) return null;
    return new Uint8Array(buffer, ptr, len).slice();
  }

  function growToFit(requiredBytes) {
    if (memory.buffer.byteLength >= requiredBytes) return;
    if (typeof memory.grow !== 'function') throw new Error('mock memory cannot grow');
    const pages = Math.ceil((requiredBytes - memory.buffer.byteLength) / PAGE);
    memory.grow(pages);
  }

  function canonicalErrorsOffset(n) {
    return RECORDS_OFFSET + n * STYLE_CORE_RECORD_WORDS * 4;
  }

  function canonicalSideOffset(n) {
    return canonicalErrorsOffset(n) + n * 4;
  }

  function computeOutput() {
    const count = state.overrides.outputNodeCount === undefined
      ? state.nodeCount
      : state.overrides.outputNodeCount;
    let rowErrors;
    if (state.overrides.outputErrors !== undefined) {
      rowErrors = state.overrides.outputErrors.slice();
    } else if (state.overrides.outputNodeCount !== undefined) {
      rowErrors = new Array(count).fill(0);
    } else {
      rowErrors = state.errors.slice();
    }
    const recomputed = state.overrides.outputRecomputed !== undefined
      ? state.overrides.outputRecomputed
      : (state.recomputedCount === null
        ? rowErrors.filter((code) => code === 0).length
        : state.recomputedCount);
    const sideBytes = state.overrides.outputSideBytes !== undefined
      ? new Uint8Array(state.overrides.outputSideBytes)
      : state.sideBytes;
    const sideRowCounts = state.overrides.outputSideRowCounts !== undefined
      ? state.overrides.outputSideRowCounts.slice()
      : state.sideRowCounts;
    const stylesPtr = state.overrides.stylesPtrReturn === undefined
      ? (count > 0 ? RECORDS_OFFSET : 0)
      : state.overrides.stylesPtrReturn;
    const errorsPtr = state.overrides.errorsPtrReturn === undefined
      ? (count > 0 ? canonicalErrorsOffset(count) : 0)
      : state.overrides.errorsPtrReturn;
    const sidePtr = state.overrides.sidePtrReturn === undefined
      ? (sideBytes.length > 0 ? canonicalSideOffset(count) : 0)
      : state.overrides.sidePtrReturn;
    const sideLen = state.overrides.sideLenReturn === undefined
      ? sideBytes.length
      : state.overrides.sideLenReturn;
    return {
      nodeCount: count,
      errors: rowErrors,
      recomputed,
      sideBytes,
      sideRowCounts,
      stylesPtr,
      errorsPtr,
      sidePtr,
      sideLen,
    };
  }

  function writeCanonicalOutput(out) {
    const n = out.nodeCount;
    growToFit(canonicalSideOffset(n) + out.sideBytes.length + 16);
    const buffer = memory.buffer;
    const records = new Uint32Array(buffer, RECORDS_OFFSET, n * STYLE_CORE_RECORD_WORDS);
    for (let i = 0; i < n; i += 1) {
      const base = i * STYLE_CORE_RECORD_WORDS;
      records[base] = 0x1000 + i;
      records[base + 1] = n;
      records[base + 2] = out.errors[i] >>> 0;
      for (let w = 3; w < STYLE_CORE_RECORD_WORDS - 1; w += 1) {
        records[base + w] = ((0x10000 * (i + 1)) + w) >>> 0;
      }
      records[base + STYLE_CORE_RECORD_WORDS - 1] = 0xabc00000 + i;
    }
    const errView = new Uint32Array(buffer, canonicalErrorsOffset(n), n);
    for (let i = 0; i < n; i += 1) errView[i] = out.errors[i] >>> 0;
    if (out.sideBytes.length > 0) {
      new Uint8Array(buffer, canonicalSideOffset(n), out.sideBytes.length).set(out.sideBytes);
    }
  }

  function outputOf(handle) {
    const session = sessionOf(handle);
    if (!session || !session.resolved || !session.output) return null;
    return session.output;
  }

  const exportsObj = {
    memory,
    air_style_abi_version() {
      log('air_style_abi_version', []);
      if (state.overrides.throwOn === 'air_style_abi_version') throw new Error('abi boom');
      return state.overrides.styleAbiVersion === undefined ? STYLE_KERNEL_ABI_VERSION : state.overrides.styleAbiVersion;
    },
    air_style_session_new() {
      log('air_style_session_new', []);
      if (state.overrides.throwOn === 'air_style_session_new') throw new Error('session_new boom');
      if (state.overrides.sessionNewReturn !== undefined) return state.overrides.sessionNewReturn;
      state.sessionSeq += 1;
      const handle = state.sessionSeq;
      state.sessions.set(handle, { rules: null, tree: null, resolved: false, output: null });
      return handle;
    },
    air_style_session_free(handle) {
      log('air_style_session_free', [handle]);
      state.freedCalls += 1;
      if (state.overrides.throwOn === 'air_style_session_free') throw new Error('free boom');
      const session = sessionOf(handle);
      if (session) {
        session.resolved = false;
        session.output = null;
      }
    },
    air_style_input_ensure(len) {
      log('air_style_input_ensure', [len]);
      if (state.overrides.throwOn === 'air_style_input_ensure') throw new Error('ensure boom');
      if (state.overrides.inputEnsureReturn !== undefined) return state.overrides.inputEnsureReturn;
      if (state.growOnEnsure && !state.grewOnEnsure && typeof memory.grow === 'function') {
        state.grewOnEnsure = true;
        memory.grow(1);
      }
      if (len > state.inputCapacity) throw new Error('mock input scratch capacity exceeded');
      return state.inputPtr;
    },
    air_style_input_ptr() {
      log('air_style_input_ptr', []);
      if (state.overrides.throwOn === 'air_style_input_ptr') throw new Error('input_ptr boom');
      if (state.overrides.inputPtrReturn !== undefined) return state.overrides.inputPtrReturn;
      return state.inputPtr;
    },
    air_style_register_rules(handle, ptr, len) {
      log('air_style_register_rules', [handle, ptr, len]);
      if (state.overrides.throwOn === 'air_style_register_rules') throw new Error('register boom');
      const session = sessionOf(handle);
      if (!session) return STYLE_CORE_STATUS.BAD_HANDLE;
      if (state.overrides.registerRulesStatus !== undefined) return state.overrides.registerRulesStatus;
      const bytes = readInput(ptr, len);
      if (bytes === null) return STYLE_CORE_STATUS.OUT_OF_BOUNDS;
      session.rules = bytes;
      session.tree = session.tree;
      session.resolved = false;
      session.output = null;
      return 0;
    },
    air_style_set_tree(handle, ptr, len) {
      log('air_style_set_tree', [handle, ptr, len]);
      if (state.overrides.throwOn === 'air_style_set_tree') throw new Error('set_tree boom');
      const session = sessionOf(handle);
      if (!session) return STYLE_CORE_STATUS.BAD_HANDLE;
      if (state.overrides.setTreeStatus !== undefined) return state.overrides.setTreeStatus;
      const bytes = readInput(ptr, len);
      if (bytes === null) return STYLE_CORE_STATUS.OUT_OF_BOUNDS;
      session.tree = bytes;
      session.resolved = false;
      session.output = null;
      return 0;
    },
    air_style_resolve(handle) {
      log('air_style_resolve', [handle]);
      if (state.overrides.throwOn === 'air_style_resolve') throw new Error('resolve boom');
      const session = sessionOf(handle);
      if (!session) return STYLE_CORE_STATUS.BAD_HANDLE;
      if (state.overrides.resolveStatus !== undefined) {
        session.resolved = false;
        session.output = null;
        return state.overrides.resolveStatus;
      }
      if (!session.rules) return STYLE_CORE_STATUS.RULES_NOT_SET;
      if (!session.tree) return STYLE_CORE_STATUS.TREE_NOT_SET;
      if (state.growOnResolve && !state.grewOnResolve && typeof memory.grow === 'function') {
        state.grewOnResolve = true;
        memory.grow(1);
      }
      const out = computeOutput();
      if (out.nodeCount > 0 && out.nodeCount <= 100 && state.overrides.skipWrite !== true) {
        writeCanonicalOutput(out);
      }
      session.output = out;
      session.resolved = true;
      return 0;
    },
    air_style_node_count(handle) {
      log('air_style_node_count', [handle]);
      if (state.overrides.throwOn === 'air_style_node_count') throw new Error('node_count boom');
      if (state.overrides.nodeCountReturn !== undefined) return state.overrides.nodeCountReturn;
      const out = outputOf(handle);
      return out ? out.nodeCount : 0;
    },
    air_style_styles_ptr(handle) {
      log('air_style_styles_ptr', [handle]);
      if (state.overrides.throwOn === 'air_style_styles_ptr') throw new Error('styles_ptr boom');
      if (state.overrides.stylesPtrReturn !== undefined) return state.overrides.stylesPtrReturn;
      const out = outputOf(handle);
      return out ? out.stylesPtr : 0;
    },
    air_style_errors_ptr(handle) {
      log('air_style_errors_ptr', [handle]);
      if (state.overrides.throwOn === 'air_style_errors_ptr') throw new Error('errors_ptr boom');
      if (state.overrides.errorsPtrReturn !== undefined) return state.overrides.errorsPtrReturn;
      const out = outputOf(handle);
      return out ? out.errorsPtr : 0;
    },
    air_style_recomputed_count(handle) {
      log('air_style_recomputed_count', [handle]);
      if (state.overrides.throwOn === 'air_style_recomputed_count') throw new Error('recomputed boom');
      if (state.overrides.recomputedCountReturn !== undefined) return state.overrides.recomputedCountReturn;
      const out = outputOf(handle);
      return out ? out.recomputed : 0;
    },
    air_style_side_bytes_ptr(handle) {
      log('air_style_side_bytes_ptr', [handle]);
      if (state.overrides.throwOn === 'air_style_side_bytes_ptr') throw new Error('side_ptr boom');
      if (state.overrides.sidePtrReturn !== undefined) return state.overrides.sidePtrReturn;
      const out = outputOf(handle);
      return out ? out.sidePtr : 0;
    },
    air_style_side_bytes_len(handle) {
      log('air_style_side_bytes_len', [handle]);
      if (state.overrides.throwOn === 'air_style_side_bytes_len') throw new Error('side_len boom');
      if (state.overrides.sideLenReturn !== undefined) return state.overrides.sideLenReturn;
      const out = outputOf(handle);
      return out ? out.sideLen : 0;
    },
    air_style_side_row_count(handle, kind) {
      log('air_style_side_row_count', [handle, kind]);
      if (state.overrides.sideRowCountThrow === kind) throw new Error('side_row_count boom');
      if (state.overrides.sideRowCountReturn !== undefined) return state.overrides.sideRowCountReturn;
      const out = outputOf(handle);
      if (!out) return 0;
      return out.sideRowCounts[kind] === undefined ? 0 : out.sideRowCounts[kind];
    },
  };

  if (options.includeCoreProbes !== false) {
    exportsObj.air_core_abi_version = function coreAbiVersion() {
      log('air_core_abi_version', []);
      if (state.overrides.throwOn === 'air_core_abi_version') throw new Error('core abi boom');
      return state.overrides.coreAbiVersion === undefined ? STYLE_CORE_ABI_VERSION : state.overrides.coreAbiVersion;
    };
    exportsObj.air_core_capabilities = function coreCapabilities() {
      log('air_core_capabilities', []);
      if (state.overrides.throwOn === 'air_core_capabilities') throw new Error('core caps boom');
      return state.overrides.coreCaps === undefined ? DEFAULT_CAPS : state.overrides.coreCaps;
    };
  }

  return { exports: exportsObj, state, memory, calls: state.calls };
}

function styleOnly(exportsObj) {
  const out = {};
  for (const name of STYLE_CORE_FUNCTION_EXPORTS) {
    if (typeof exportsObj[name] === 'function') out[name] = exportsObj[name];
  }
  return out;
}

function withCore(exportsObj, abiFn, capsFn) {
  const out = { ...exportsObj };
  if (abiFn !== undefined) out.air_core_abi_version = abiFn;
  if (capsFn !== undefined) out.air_core_capabilities = capsFn;
  return out;
}

function coreFuncs(mock) {
  return withCore(styleOnly(mock.exports), () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS);
}

test('M130 module contract: constants align with contracts, core-loader and ABI surface', () => {
  assert.equal(STYLE_CORE_ADAPTER_NAME, 'style-core-adapter');
  assert.equal(STYLE_CORE_DEFAULT_RESOLVER, 'kernel');
  assert.equal(STYLE_CORE_ABI_VERSION, 5);
  assert.equal(STYLE_CORE_ABI_VERSION, STYLE_CORE_ABI_VERSION_V5);
  assert.equal(STYLE_CORE_ABI_VERSION, CORE_ABI_VERSION);
  assert.equal(STYLE_KERNEL_ABI_VERSION, 1);
  assert.equal(STYLE_CORE_RECORD_WORDS, 128);
  assert.equal(STYLE_CORE_RECORD_WORDS, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(STYLE_CORE_SIDE_TABLE_COUNT, 12);
  assert.equal(STYLE_CORE_SIDE_TABLE_COUNT, SIDE_TABLE_KIND.length);
  assert.deepEqual(STYLE_CORE_SIDE_TABLE_KINDS, SIDE_TABLE_KIND);

  assert.deepEqual(STYLE_CORE_CAPABILITY, Object.freeze({
    RESERVED: 1,
    LAYOUT: 2,
    STYLE: 4,
    RENDER: 8,
    FONT: 16,
    SHARED_MEMORY: 32,
    ZERO_COPY_ARENA: 64,
    TEXT: 0x80,
    HIT_TEST: 0x100,
    SVG: 0x200,
    ANIM: 0x400,
    RENDER_EXT: 0x800,
    ARENA_HANDOFF: 0x1000,
    RENDER_FILTERS_GROUPS: 0x2000,
    RENDER_RESOURCES: 0x4000,
    RENDER_FILTER_MATRIX: 0x400000,
    RENDER_BG_GEOMETRY: 0x800000,
    LAYOUT_STICKY_V1: 0x1000000,
    STYLE_SELECTOR_QUERY: 0x2000000,
    RENDER_FILTER_STEP_MATRIX: 0x4000000,
    RENDER_BG_CONIC: 0x8000000,
    RENDER_GROUP_BOUNDS: 0x10000000,
    STYLE_VALUES_PARSE: 0x20000000,
    STYLE_INLINE_PARSE: 0x40000000,
  }));
  assert.equal(STYLE_CORE_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.equal(STYLE_CORE_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal(STYLE_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...STYLE_CORE_SUPPORTED_ABI_VERSIONS], [STYLE_CORE_ABI_VERSION]);

  assert.equal(STYLE_CORE_FUNCTION_EXPORTS.length, 15);
  assert.equal(new Set(STYLE_CORE_FUNCTION_EXPORTS).size, 15);
  for (const name of STYLE_CORE_FUNCTION_EXPORTS) {
    assert.ok(name.startsWith('air_style_'), `${name} must stay in the air_style_* namespace`);
  }
  assert.ok(STYLE_CORE_FUNCTION_EXPORTS.every((name) => CORE_STYLE_EXPORTS.includes(name)));
  assert.ok(STYLE_CORE_FUNCTION_EXPORTS.every((name) => CORE_STYLE_EXPORTS_V5.includes(name)));
  assert.equal(STYLE_CORE_REQUIRED_EXPORTS.length, 16);
  assert.equal(STYLE_CORE_REQUIRED_EXPORTS[0], 'memory');
  assert.deepEqual([...STYLE_CORE_REQUIRED_EXPORTS.slice(1)], [...STYLE_CORE_FUNCTION_EXPORTS]);

  assert.deepEqual(STYLE_CORE_STATUS, Object.freeze({
    OK: 0,
    BAD_HANDLE: 10,
    OUT_OF_BOUNDS: 11,
    RULES_NOT_SET: 20,
    TREE_NOT_SET: 21,
    TREE_ERROR_BASE: 100,
  }));
  assert.deepEqual(STYLE_CORE_APR1_ERROR, Object.freeze({
    TRUNCATED: 1,
    BAD_MAGIC: 2,
    BAD_VERSION: 3,
    BAD_FLAGS: 4,
    LIMIT: 5,
    BAD_TAG: 6,
    BAD_VALUE: 7,
    NON_FINITE: 8,
    TRAILING: 9,
  }));
  assert.deepEqual(STYLE_CORE_TREE_ERROR, Object.freeze({
    MAGIC: 1,
    VERSION: 2,
    TRUNCATED: 3,
    LIMIT: 4,
    BAD_PARENT: 5,
    BAD_KIND: 6,
    BAD_FLAG: 7,
  }));
  assert.deepEqual(STYLE_CORE_NODE_ERROR, Object.freeze({
    NONE: 0,
    NON_REPRESENTABLE: 1,
    UNSUPPORTED: 2,
  }));

  const cause = new Error('root');
  const error = new StyleCoreAdapterError('message', 'CODE', { status: 4, expected: 1, actual: 2, cause });
  assert.equal(error.name, 'StyleCoreAdapterError');
  assert.equal(error.code, 'CODE');
  assert.equal(error.status, 4);
  assert.equal(error.expected, 1);
  assert.equal(error.actual, 2);
  assert.equal(error.cause, cause);
  assert.ok(Object.isFrozen(error.details));
  assert.equal(new StyleCoreAdapterError('m', 'C').status, null);

  assert.deepEqual(describeStyleCoreNodeError(0), { code: 0, name: 'NONE', errorCode: null, message: null });
  const nonRep = describeStyleCoreNodeError(1);
  assert.equal(nonRep.name, 'NON_REPRESENTABLE');
  assert.equal(nonRep.errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_NON_REPRESENTABLE);
  const unsupported = describeStyleCoreNodeError(2);
  assert.equal(unsupported.name, 'UNSUPPORTED');
  assert.equal(unsupported.errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED);
  const unknown = describeStyleCoreNodeError(9);
  assert.equal(unknown.name, 'UNKNOWN');
  assert.equal(unknown.errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_ERROR);
  assert.equal(describeStyleCoreNodeError(-1).name, 'UNKNOWN');
  assert.ok(Object.isFrozen(unknown));

  assert.equal(apr1StatusToJsErrorName(1), 'RangeError');
  assert.equal(apr1StatusToJsErrorName(2), 'RangeError');
  assert.equal(apr1StatusToJsErrorName(6), 'TypeError');
  assert.equal(apr1StatusToJsErrorName(7), 'TypeError');
  assert.equal(apr1StatusToJsErrorName(9), 'RangeError');
  assert.equal(apr1StatusToJsErrorName(0), null);
  assert.equal(apr1StatusToJsErrorName(10), null);
  assert.equal(apr1StatusToJsErrorName(1.5), null);
  assert.equal(apr1StatusToJsErrorName('x'), null);
});

test('M130 unbound interface: no source returns null and reports kernel default mode', () => {
  assert.equal(resolveStyleCoreAdapter(), null);
  assert.equal(resolveStyleCoreAdapter(undefined), null);
  assert.equal(resolveStyleCoreAdapter(null), null);
  assert.equal(resolveStyleCoreAdapter({}), null);
  assert.equal(resolveStyleCoreAdapter({ unrelated: true }), null);
  assert.equal(resolveStyleCoreAdapter({ exports: undefined, memory: null }), null);
  assert.equal(resolveStyleCoreAdapter({ memory: null }), null);

  expectAdapterError(() => createStyleCoreAdapter(), STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE);
  expectAdapterError(() => createStyleCoreAdapter(null), STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE);
  expectAdapterError(() => createStyleCoreAdapter({}), STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE);
  expectAdapterError(() => createStyleCoreAdapter({ unrelated: 1 }), STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE);
  for (const bad of ['nope', 42, true, 5n, Symbol('s')]) {
    expectAdapterError(() => resolveStyleCoreAdapter(bad), STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, (err) => err.type === typeof bad);
    expectAdapterError(() => createStyleCoreAdapter(bad), STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    expectAdapterError(() => getStyleCoreAdapterReport(bad), STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
  }

  const expectedFallback = {
    namespace: 'style',
    adapter: 'style-core-adapter',
    available: false,
    active: false,
    useCore: false,
    fallback: true,
    reason: 'no-core-source',
    defaultResolver: 'kernel',
    mode: 'kernel',
    source: null,
    abiVersion: 1,
    coreAbiVersion: null,
    capabilities: null,
    hasStyleCapability: false,
    recordWords: 128,
    sideTableCount: 12,
    memoryBytes: 0,
    sessions: { live: 0, totalAllocated: 0, totalFreed: 0 },
    disposed: false,
  };
  for (const options of [undefined, null, {}, { unrelated: 1 }, { exports: null, memory: null }]) {
    const report = getStyleCoreAdapterReport(options);
    assert.deepEqual({ ...report, sessions: { ...report.sessions } }, expectedFallback);
    assert.ok(Object.isFrozen(report));
    assert.ok(Object.isFrozen(report.sessions));
  }

  // The standalone kernel resolver still works without a bound core adapter;
  // the adapter itself never reports a JS resolver fallback.
  const resolver = createKernelTestHarness([]);
  try {
    const node = el('div');
    const result = resolver.resolveTree(node, { viewport: { width: 100, height: 100 } });
    assert.ok(result.stylesV2.has(node));
    assert.equal(resolveStyleCoreAdapter(), null);
  } finally {
    resolver.dispose();
  }
});

test('M130 unified-core injection: exports+memory, wrappers, aliases, instance and raw exports', () => {
  const cases = [];
  {
    const mock = makeMock();
    cases.push({
      label: '{ exports, memory }',
      mock,
      make: () => createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory }),
      source: 'exports',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'styleExports + options.memory',
      mock,
      make: () => createStyleCoreAdapter({ styleExports: funcs, memory: mock.memory }),
      source: 'styleExports',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'exports + wasmExports aliases same identity',
      mock,
      make: () => createStyleCoreAdapter({ styleExports: funcs, wasmExports: funcs, memory: mock.memory }),
      source: 'styleExports',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'core wrapper',
      mock,
      make: () => createStyleCoreAdapter({ core: { exports: funcs, memory: mock.memory } }),
      source: 'core',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'unifiedCore wrapper with capabilities mask',
      mock,
      make: () => createStyleCoreAdapter({
        unifiedCore: { exports: funcs, memory: mock.memory, capabilities: DEFAULT_CAPS },
      }),
      source: 'unifiedCore',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'styleCore wrapper with { mask } capabilities',
      mock,
      make: () => createStyleCoreAdapter({
        styleCore: { exports: funcs, memory: mock.memory, capabilities: { mask: DEFAULT_CAPS } },
      }),
      source: 'styleCore',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'styleCore wrapper with airCoreCapabilities alias',
      mock,
      make: () => createStyleCoreAdapter({
        styleCore: { exports: funcs, memory: mock.memory, airCoreCapabilities: DEFAULT_CAPS },
      }),
      source: 'styleCore',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'instance wrapper + memory option',
      mock,
      make: () => createStyleCoreAdapter({ instance: { exports: funcs }, memory: mock.memory }),
      source: 'instance',
    });
  }
  {
    const mock = makeMock();
    const funcs = coreFuncs(mock);
    cases.push({
      label: 'exports + memory on same exports object',
      mock,
      make: () => {
        const withMemory = { ...funcs, memory: mock.memory };
        return createStyleCoreAdapter({ exports: withMemory, memory: mock.memory });
      },
      source: 'exports',
    });
  }
  {
    const mock = makeMock();
    cases.push({
      label: 'raw exports table direct',
      mock,
      make: () => createStyleCoreAdapter(mock.exports),
      source: 'rawExports',
    });
  }
  {
    const mock = makeMock();
    cases.push({
      label: 'M99 core handle { exports, memory, capabilities }',
      mock,
      make: () => resolveStyleCoreAdapter({
        exports: mock.exports,
        memory: mock.memory,
        capabilities: DEFAULT_CAPS,
      }),
      source: 'exports',
    });
  }
  {
    const mock = makeMock();
    cases.push({
      label: 'resolveStyleCoreAdapter raw exports table',
      mock,
      make: () => resolveStyleCoreAdapter(mock.exports),
      source: 'rawExports',
    });
  }

  let baseline = null;
  for (const entry of cases) {
    const adapter = entry.make();
    assert.ok(isStyleCoreAdapter(adapter), entry.label);
    assert.equal(adapter.namespace, 'style', entry.label);
    assert.equal(adapter.mode, 'unified-core', entry.label);
    assert.equal(adapter.abiVersion, STYLE_KERNEL_ABI_VERSION, entry.label);
    assert.equal(adapter.coreAbiVersion, STYLE_CORE_ABI_VERSION, entry.label);
    assert.equal(adapter.capabilities, DEFAULT_CAPS, entry.label);
    assert.equal(adapter.source, entry.source, entry.label);
    assert.equal(typeof adapter.exports, 'object', entry.label);
    assert.equal(adapter.exports.air_style_session_new, entry.mock.exports.air_style_session_new, entry.label);
    assert.equal(adapter.memory, entry.mock.memory, entry.label);
    assert.equal(adapter.disposed, false, entry.label);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.STYLE), true, entry.label);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.SHARED_MEMORY), (DEFAULT_CAPS & STYLE_CORE_CAPABILITY.SHARED_MEMORY) !== 0, entry.label);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.LAYOUT), (DEFAULT_CAPS & STYLE_CORE_CAPABILITY.LAYOUT) !== 0, entry.label);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.RESERVED), false, entry.label);
    assert.equal(adapter.hasCapability(0), false, entry.label);
    assert.equal(adapter.hasCapability('4'), false, entry.label);
    assert.equal(adapter.hasCapability(1.5), false, entry.label);
    assert.equal(adapter.hasCapability(-4), false, entry.label);

    const report = adapter.report();
    assert.deepEqual(adapter.describe(), report);
    assert.deepEqual({ ...report, sessions: { ...report.sessions } }, {
      namespace: 'style',
      adapter: 'style-core-adapter',
      available: true,
      active: true,
      useCore: true,
      fallback: false,
      reason: null,
      defaultResolver: STYLE_CORE_DEFAULT_RESOLVER,
      mode: 'unified-core',
      source: entry.source,
      abiVersion: STYLE_KERNEL_ABI_VERSION,
      coreAbiVersion: STYLE_CORE_ABI_VERSION,
      capabilities: DEFAULT_CAPS,
      hasStyleCapability: true,
      recordWords: 128,
      sideTableCount: 12,
      memoryBytes: entry.mock.memory.buffer.byteLength,
      sessions: { live: 0, totalAllocated: 0, totalFreed: 0 },
      disposed: false,
    }, entry.label);
    assert.ok(Object.isFrozen(report), entry.label);
    assert.ok(Object.isFrozen(adapter), entry.label);

    const out = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES });
    assert.equal(out.nodeCount, 3, entry.label);
    assert.equal(out.ok, true, entry.label);
    assert.equal(out.records.length, 3, entry.label);
    assert.equal(out.sideBytes.length, SST1_BYTES.length, entry.label);
    if (baseline === null) {
      baseline = {
        nodeCount: out.nodeCount,
        recomputedCount: out.recomputedCount,
        records: out.records.map((row) => Array.from(row)),
        errors: out.errors.slice(),
        sideBytes: Array.from(out.sideBytes),
        sideRowCounts: out.sideRowCounts.slice(),
      };
    } else {
      assert.equal(out.nodeCount, baseline.nodeCount, entry.label);
      assert.equal(out.recomputedCount, baseline.recomputedCount, entry.label);
      assert.deepEqual(out.records.map((row) => Array.from(row)), baseline.records, entry.label);
      assert.deepEqual(out.errors, baseline.errors, entry.label);
      assert.deepEqual(Array.from(out.sideBytes), baseline.sideBytes, entry.label);
      assert.deepEqual(out.sideRowCounts, baseline.sideRowCounts, entry.label);
    }

    assert.equal(adapter.dispose(), true, entry.label);
    assert.equal(adapter.dispose(), false, entry.label);
    assert.equal(adapter.disposed, true, entry.label);
    const disposedReport = adapter.report();
    assert.equal(disposedReport.disposed, true, entry.label);
    assert.equal(disposedReport.available, true, entry.label);
    assert.equal(disposedReport.active, false, entry.label);
    assert.equal(disposedReport.useCore, false, entry.label);
    assert.equal(disposedReport.fallback, true, entry.label);
    assert.equal(disposedReport.reason, 'disposed', entry.label);
    expectAdapterError(
      () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
      STYLE_CORE_ADAPTER_ERROR.DISPOSED,
      (err) => err.operation === 'resolve',
    );
    expectAdapterError(() => adapter.createSession(), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  }
});

test('M130 standalone style injection (no unified-core probes) and unified-surface detection', () => {
  const mock = makeMock({ includeCoreProbes: false });
  const funcs = styleOnly(mock.exports);
  const standalone = createStyleCoreAdapter({ exports: funcs, memory: mock.memory });
  assert.equal(standalone.mode, 'standalone');
  assert.equal(standalone.coreAbiVersion, null);
  assert.equal(standalone.capabilities, null);
  assert.equal(standalone.hasCapability(STYLE_CORE_CAPABILITY.STYLE), false);
  const standaloneReport = standalone.report();
  assert.equal(standaloneReport.mode, 'standalone');
  assert.equal(standaloneReport.hasStyleCapability, false);
  assert.equal(standaloneReport.available, true);
  assert.equal(standaloneReport.fallback, false);
  assert.equal(standaloneReport.defaultResolver, 'kernel');
  assert.equal(standalone.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }).nodeCount, 3);
  assert.equal(standalone.dispose(), true);

  const rawStandalone = createStyleCoreAdapter(mock.exports);
  assert.equal(rawStandalone.mode, 'standalone');
  assert.equal(rawStandalone.source, 'rawExports');
  assert.equal(rawStandalone.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }).ok, true);
  assert.equal(rawStandalone.dispose(), true);

  // Minimal valid mask without the style bit is rejected; the style bit alone passes.
  const styleOnlyMock = makeMock();
  const sfuncs = styleOnly(styleOnlyMock.exports);
  for (const mask of [
    STYLE_CORE_CAPABILITY.STYLE,
    STYLE_CORE_CAPABILITY.STYLE | STYLE_CORE_CAPABILITY.SHARED_MEMORY,
    STYLE_CORE_KNOWN_CAPABILITIES,
  ]) {
    const adapter = createStyleCoreAdapter({
      exports: withCore(sfuncs, () => STYLE_CORE_ABI_VERSION, () => mask),
      memory: styleOnlyMock.memory,
    });
    assert.equal(adapter.capabilities, mask);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.STYLE), true);
    assert.equal(adapter.dispose(), true);
  }

  // Explicit core wrapper / probes / other namespaces require the unified-core contract.
  expectAdapterError(
    () => createStyleCoreAdapter({ core: { exports: sfuncs, memory: styleOnlyMock.memory } }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
    (err) => err.explicitCore === true && err.missing.includes('air_core_abi_version')
      && err.missing.includes('air_core_capabilities'),
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      unifiedCore: { exports: sfuncs, memory: styleOnlyMock.memory, capabilities: DEFAULT_CAPS },
    }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: { ...sfuncs, air_core_abi_version: () => 1 },
      memory: styleOnlyMock.memory,
    }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_capabilities',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: { ...sfuncs, air_core_capabilities: () => DEFAULT_CAPS },
      memory: styleOnlyMock.memory,
    }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_abi_version',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: { ...sfuncs, air_core_abi_version: 1, air_core_capabilities: () => DEFAULT_CAPS },
      memory: styleOnlyMock.memory,
    }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
  );
  for (const otherKey of ['air_layout_session_new', 'air_render_build', 'fs_parse_face']) {
    expectAdapterError(
      () => createStyleCoreAdapter({
        exports: { ...sfuncs, [otherKey]: () => 0 },
        memory: styleOnlyMock.memory,
      }),
      STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
      (err) => err.missing.length === 2,
    );
  }
});

test('M130 unified-core ABI/capability checks fail closed', () => {
  const mock = makeMock();
  const funcs = styleOnly(mock.exports);
  const mem = mock.memory;

  // Retired core ABI 1–4 are rejected fail-closed with their historical masks.
  for (const [abi, mask] of [
    [1, 0x7e],
    [1, 0x1004],
    [2, 0xffe],
    [3, 0x1ffe],
    [3, 0x1000 | STYLE_CORE_CAPABILITY.STYLE],
    [4, 0x7ffe],
    [4, 0x6000 | STYLE_CORE_CAPABILITY.STYLE],
  ]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => abi, () => mask), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
      (err) => err.expected === STYLE_CORE_ABI_VERSION
        && err.abiVersion === abi
        && Array.isArray(err.supported)
        && err.supported.length === 1
        && err.supported[0] === STYLE_CORE_ABI_VERSION,
    );
  }
  for (const abi of [6, 0, -1, 1.5, '5', null, undefined]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => abi, () => DEFAULT_CAPS), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
      (err) => err.expected === STYLE_CORE_ABI_VERSION && err.abiVersion === abi && Array.isArray(err.supported),
    );
  }
  // Only ABI 5 (known mask 0x7ffffffe) is accepted; any known subset mask with
  // bit 0 clear and the STYLE bit set is valid on an ABI 5 core.
  for (const mask of [
    STYLE_CORE_CAPABILITY.STYLE,
    DEFAULT_CAPS,
    0xfffffe,
    0x7ffe,
    STYLE_CORE_KNOWN_CAPABILITIES,
    STYLE_CORE_KNOWN_CAPABILITIES & ~0x800000,
  ]) {
    const adapter = createStyleCoreAdapter({
      exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => mask),
      memory: mem,
    });
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.coreAbiVersion, STYLE_CORE_ABI_VERSION);
    assert.equal(adapter.capabilities, mask);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.STYLE), true);
    assert.equal(adapter.dispose(), true);
  }
  for (const mask of [0x80000000, 0x80000004, STYLE_CORE_KNOWN_CAPABILITIES + 0x80000000]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => mask), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'unknown-bits' && err.unknownBits !== 0,
    );
  }
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: withCore(funcs, () => { throw new Error('abi boom'); }, () => DEFAULT_CAPS),
      memory: mem,
    }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_abi_version' && err.cause.message === 'abi boom',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => { throw new Error('caps boom'); }),
      memory: mem,
    }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_capabilities' && err.cause.message === 'caps boom',
  );

  const badMasks = [NaN, Infinity, -Infinity, -1, 1.5, 0x100000000, '4', {}, [], null, undefined, true, 4n];
  for (const mask of badMasks) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => mask), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'not-u32' && Object.is(err.capabilities, mask),
    );
  }
  for (const mask of [STYLE_CORE_CAPABILITY.RESERVED, 0x7f, 0xffffffff, STYLE_CORE_CAPABILITY.RESERVED | STYLE_CORE_CAPABILITY.STYLE]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => mask), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'reserved-bit-set' && err.capabilities === (mask >>> 0),
    );
  }
  for (const mask of [0x80000002 + STYLE_CORE_CAPABILITY.STYLE, 0x80000004, STYLE_CORE_KNOWN_CAPABILITIES + 0x80000000]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => mask), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'unknown-bits' && err.unknownBits !== 0 && err.capabilities === (mask >>> 0),
    );
  }
  for (const mask of [0, STYLE_CORE_CAPABILITY.LAYOUT, 0x3a, 0x7a]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => mask), memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.CAPABILITY_UNSUPPORTED,
      (err) => err.namespace === 'style'
        && err.requiredBit === STYLE_CORE_CAPABILITY.STYLE
        && err.capabilities === mask
        && err.reason === 'namespace-bit-missing',
    );
  }

  // Wrapper capability checks: mismatch, invalid, multiple wrappers and hostile getters.
  expectAdapterError(
    () => createStyleCoreAdapter({
      unifiedCore: { exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS), memory: mem, capabilities: STYLE_CORE_CAPABILITY.STYLE },
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'wrapper-vs-export' && err.expected === DEFAULT_CAPS && err.actual === STYLE_CORE_CAPABILITY.STYLE,
  );
  for (const bad of ['0x04', -1, 1.5, {}, { mask: '4' }, true]) {
    expectAdapterError(
      () => createStyleCoreAdapter({
        unifiedCore: { exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS), memory: mem, capabilities: bad },
      }),
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    );
  }
  expectAdapterError(
    () => createStyleCoreAdapter({
      unifiedCore: { exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS), memory: mem, capabilities: 0x7f },
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'reserved-bit-set',
  );
  const sharedWrapperExports = withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS);
  expectAdapterError(
    () => createStyleCoreAdapter({
      styleCore: { exports: sharedWrapperExports, memory: mem, capabilities: STYLE_CORE_CAPABILITY.STYLE },
      core: { exports: sharedWrapperExports, memory: mem, capabilities: DEFAULT_CAPS },
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'wrapper-mismatch',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      unifiedCore: {
        exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS),
        memory: mem,
        get capabilities() { throw new Error('caps getter boom'); },
      },
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'getter-threw' && err.cause.message === 'caps getter boom',
  );
  // Top-level core-handle capabilities (M99 shape) are cross-checked against probes.
  const coreHandleExports = withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS);
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: coreHandleExports,
      memory: mem,
      capabilities: STYLE_CORE_CAPABILITY.STYLE,
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'wrapper-vs-export'
      && err.expected === DEFAULT_CAPS
      && err.actual === STYLE_CORE_CAPABILITY.STYLE,
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: coreHandleExports,
      memory: mem,
      airCoreCapabilities: '0x04',
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'not-u32' && err.source === 'options.airCoreCapabilities',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: coreHandleExports,
      memory: mem,
      capabilities: 0x7f,
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'reserved-bit-set',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      unifiedCore: {
        exports: withCore(funcs, () => STYLE_CORE_ABI_VERSION, () => DEFAULT_CAPS),
        memory: mem,
        capabilities: { get mask() { throw new Error('mask getter boom'); } },
      },
    }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'mask-getter' && err.cause.message === 'mask getter boom',
  );

  // Core probes receive the exports object as `this`.
  const boundMock = makeMock({ includeCoreProbes: false });
  const boundFuncs = styleOnly(boundMock.exports);
  let abiThis = null;
  let capsThis = null;
  const boundExports = {
    ...boundFuncs,
    _abi: STYLE_CORE_ABI_VERSION,
    _caps: STYLE_CORE_CAPABILITY.STYLE | STYLE_CORE_CAPABILITY.ZERO_COPY_ARENA,
    air_core_abi_version() { abiThis = this; return this._abi; },
    air_core_capabilities() { capsThis = this; return this._caps; },
  };
  const boundAdapter = createStyleCoreAdapter({ exports: boundExports, memory: boundMock.memory });
  assert.equal(abiThis, boundExports);
  assert.equal(capsThis, boundExports);
  assert.equal(boundAdapter.capabilities, STYLE_CORE_CAPABILITY.STYLE | STYLE_CORE_CAPABILITY.ZERO_COPY_ARENA);
  assert.equal(boundAdapter.dispose(), true);
});

test('M130 style ABI and export checks fail closed', () => {
  const mock = makeMock();
  const funcs = coreFuncs(mock);
  const mem = mock.memory;

  for (const drop of ['air_style_resolve', 'air_style_styles_ptr', 'air_style_session_new']) {
    const missingFuncs = { ...funcs };
    delete missingFuncs[drop];
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: missingFuncs, memory: mem }),
      STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      (err) => err.missing.length === 1 && err.missing[0] === drop,
    );
  }
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: { ...funcs, air_style_resolve: 42 },
      memory: mem,
    }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_style_resolve'),
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: {}, memory: mem }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    (err) => err.missing.length === 15
      && err.missing.every((name) => STYLE_CORE_FUNCTION_EXPORTS.includes(name)),
  );

  for (const version of [2, 0, 1.5, '1', null]) {
    expectAdapterError(
      () => createStyleCoreAdapter({
        exports: { ...funcs, air_style_abi_version: () => version },
        memory: mem,
      }),
      STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
      (err) => err.expected === 1 && err.abiVersion === version,
    );
  }
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: { ...funcs, air_style_abi_version: () => { throw new Error('style abi boom'); } },
      memory: mem,
    }),
    STYLE_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED,
    (err) => err.cause.message === 'style abi boom',
  );

  const hostileExports = { ...funcs };
  Object.defineProperty(hostileExports, 'air_style_resolve', {
    enumerable: true,
    get() { throw new Error('resolve getter boom'); },
  });
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: hostileExports, memory: mem }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
    (err) => err.exportName === 'air_style_resolve' && err.cause.message === 'resolve getter boom',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ get exports() { throw new Error('options exports boom'); } }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'exports' && err.cause.message === 'options exports boom',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: 42, memory: mem }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
    (err) => err.source === 'exports' && err.reason === 'not-object',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ core: { exports: 5, memory: mem } }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
    (err) => err.source === 'core' && err.reason === 'invalid-nested-exports',
  );

  // Conflicting bindings fail closed; identical normalized bindings/aliases are one binding.
  const otherMock = makeMock();
  const otherFuncs = coreFuncs(otherMock);
  expectAdapterError(
    () => createStyleCoreAdapter({
      styleExports: funcs,
      core: { exports: otherFuncs, memory: otherMock.memory },
      memory: mem,
    }),
    STYLE_CORE_ADAPTER_ERROR.INJECTION_CONFLICT,
    (err) => err.conflict.length === 2 && err.conflict[0] === 'core' && err.conflict[1] === 'styleExports',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      styleExports: funcs,
      styleInstance: { exports: otherFuncs },
      memory: mem,
    }),
    STYLE_CORE_ADAPTER_ERROR.INJECTION_CONFLICT,
    (err) => err.conflict.length === 2 && err.conflict[0] === 'styleExports' && err.conflict[1] === 'styleInstance',
  );
  const sameBinding = createStyleCoreAdapter({
    styleExports: funcs,
    core: { exports: funcs, memory: mem },
  });
  assert.equal(sameBinding.mode, 'unified-core');
  assert.equal(sameBinding.source, 'core');
  assert.equal(sameBinding.dispose(), true);
});

test('M130 memory validation and conflict checks fail closed', () => {
  const mock = makeMock();
  const funcs = coreFuncs(mock);
  const mem = mock.memory;

  expectAdapterError(
    () => createStyleCoreAdapter({ exports: funcs }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );
  expectAdapterError(
    () => createStyleCoreAdapter(styleOnly(mock.exports)),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );

  for (const badMemory of [42, 'nope', {}, new Uint8Array(8), new ArrayBuffer(64), { buffer: new ArrayBuffer(0) }, { buffer: new Uint8Array(8) }, { buffer: 'nope' }]) {
    expectAdapterError(
      () => createStyleCoreAdapter({ exports: funcs, memory: badMemory }),
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      (err) => err.source === 'options.memory' && typeof err.reason === 'string',
    );
  }
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: funcs, memory: { get buffer() { throw new Error('buffer boom'); } } }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'buffer-getter' && err.cause.message === 'buffer boom',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ memory: null }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE,
  );

  const exportsWithThrowingMemory = { ...funcs };
  Object.defineProperty(exportsWithThrowingMemory, 'memory', {
    enumerable: true,
    get() { throw new Error('exports memory boom'); },
  });
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: exportsWithThrowingMemory }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'exports-memory-getter' && err.cause.message === 'exports memory boom',
  );

  // Memory conflicts: exports.memory vs options.memory and wrapper memory vs options.memory.
  const otherMock = makeMock();
  const withMemory = { ...funcs, memory: mem };
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: withMemory, memory: otherMock.memory }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'conflict'
      && err.sources.length === 2
      && err.sources[0] === 'exports.memory'
      && err.sources[1] === 'options.memory',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({
      core: { exports: funcs, memory: mem },
      memory: otherMock.memory,
    }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
    (err) => err.sources.length === 2
      && err.sources[0] === 'injected.core.memory'
      && err.sources[1] === 'options.memory',
  );
  const sameMemory = createStyleCoreAdapter({ exports: withMemory, memory: mem });
  assert.equal(sameMemory.mode, 'unified-core');
  assert.equal(sameMemory.dispose(), true);

  // Memory-only injections fail closed.
  const validPlainMemory = { buffer: new ArrayBuffer(PAGE) };
  expectAdapterError(
    () => createStyleCoreAdapter({ memory: validPlainMemory }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    (err) => err.reason === 'memory-without-exports'
      && err.missing.length === 15
      && err.missing.every((name) => STYLE_CORE_FUNCTION_EXPORTS.includes(name)),
  );
  expectAdapterError(
    () => resolveStyleCoreAdapter({ memory: validPlainMemory }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ memory: 42 }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    (err) => err.source === 'options.memory' && err.reason === 'not-object',
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ memory: validPlainMemory, sharedMemory: otherMock.memory }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'conflict'
      && err.sources[0] === 'options.memory'
      && err.sources[1] === 'options.sharedMemory',
  );

  // Plain memory-like objects and real WebAssembly.Memory both pass validation.
  const plainMock = makeMock({ memory: validPlainMemory });
  const plainAdapter = createStyleCoreAdapter({ exports: plainMock.exports, memory: validPlainMemory });
  assert.equal(plainAdapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }).nodeCount, 3);
  assert.equal(plainAdapter.dispose(), true);
});

test('M130 session lifecycle: create, registerRules, setTree, resolve, read outputs, dispose', () => {
  const mock = makeMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });

  const session = adapter.createSession();
  assert.equal(session.handle, 1);
  assert.equal(session.disposed, false);
  assert.equal(session.resolved, false);
  assert.deepEqual({ ...adapter.stats() }, { namespace: 'style', live: 1, totalAllocated: 1, totalFreed: 0, disposed: false });
  assert.deepEqual({ ...adapter.report().sessions }, { live: 1, totalAllocated: 1, totalFreed: 0 });

  expectAdapterError(
    () => session.readOutputs(),
    STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED,
    (err) => err.operation === 'readOutputs',
  );
  for (const method of ['readRecords', 'readErrors', 'readSideBytes', 'readSideRowCounts']) {
    expectAdapterError(() => session[method](), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);
  }

  assert.equal(session.registerRules(APR1_BYTES), session);
  assert.equal(session.resolved, false);
  let call = mock.calls.find((entry) => entry.name === 'air_style_register_rules');
  assert.deepEqual(call.args, [1, INPUT_PTR, APR1_BYTES.length]);
  assert.ok(mock.calls.some((entry) => entry.name === 'air_style_input_ensure' && entry.args[0] === APR1_BYTES.length));
  assert.ok(mock.calls.some((entry) => entry.name === 'air_style_input_ptr'));
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, INPUT_PTR, APR1_BYTES.length)), Array.from(APR1_BYTES));
  assert.deepEqual(Array.from(mock.state.sessions.get(1).rules), Array.from(APR1_BYTES));

  assert.equal(session.setTree(TREE_BYTES), session);
  call = mock.calls.find((entry) => entry.name === 'air_style_set_tree');
  assert.deepEqual(call.args, [1, INPUT_PTR, TREE_BYTES.length]);
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, INPUT_PTR, TREE_BYTES.length)), Array.from(TREE_BYTES));
  assert.deepEqual(Array.from(mock.state.sessions.get(1).tree), Array.from(TREE_BYTES));
  assert.equal(session.resolved, false);
  expectAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);

  assert.equal(session.resolve(), session);
  assert.equal(session.resolved, true);
  assert.deepEqual(mock.calls.find((entry) => entry.name === 'air_style_resolve').args, [1]);

  const out = session.readOutputs();
  assert.equal(out.status, 0);
  assert.equal(out.rulesStatus, 0);
  assert.equal(out.treeStatus, 0);
  assert.equal(out.abiVersion, 1);
  assert.equal(out.nodeCount, 3);
  assert.equal(out.recomputedCount, 3);
  assert.equal(out.ok, true);
  assert.equal(out.errorCount, 0);
  assert.deepEqual(out.nodeErrors, []);
  assert.deepEqual(out.errors, [0, 0, 0]);
  assert.equal(out.records.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(out.records[i] instanceof Uint32Array);
    assert.equal(out.records[i].length, 128);
    assert.equal(out.records[i][0], 0x1000 + i);
    assert.equal(out.records[i][1], 3);
    assert.equal(out.records[i][2], 0);
    assert.equal(out.records[i][3], ((0x10000 * (i + 1)) + 3) >>> 0);
    assert.equal(out.records[i][126], ((0x10000 * (i + 1)) + 126) >>> 0);
    assert.equal(out.records[i][127], 0xabc00000 + i);
  }
  assert.ok(out.sideBytes instanceof Uint8Array);
  assert.deepEqual(Array.from(out.sideBytes), Array.from(SST1_BYTES));
  assert.deepEqual(out.sideRowCounts, [1, 2, 3, 4, 5, 6, 7, 0, 9, 10, 11, 12]);
  for (let kind = 0; kind < 12; kind += 1) {
    assert.ok(mock.calls.some((entry) => entry.name === 'air_style_side_row_count'
      && entry.args[0] === 1 && entry.args[1] === kind));
  }

  // Readers return copied data: mutating one result never leaks into the next read.
  out.records[0][0] = 0xdeadbeef;
  out.errors[0] = 99;
  out.sideBytes[0] = 0;
  out.sideRowCounts[0] = 1234;
  assert.equal(session.readRecords()[0][0], 0x1000);
  assert.deepEqual(session.readErrors(), [0, 0, 0]);
  assert.deepEqual(Array.from(session.readSideBytes()), Array.from(SST1_BYTES));
  assert.deepEqual(session.readSideRowCounts(), [1, 2, 3, 4, 5, 6, 7, 0, 9, 10, 11, 12]);

  // A successful mutation resets the resolved state.
  session.registerRules(APR1_BYTES);
  assert.equal(session.resolved, false);
  expectAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);
  session.setTree(TREE_BYTES);
  session.resolve();
  assert.equal(session.resolved, true);

  assert.equal(session.dispose(), true);
  assert.equal(session.dispose(), false);
  assert.equal(mock.state.freedCalls, 1);
  assert.deepEqual(mock.calls.filter((entry) => entry.name === 'air_style_session_free').map((entry) => entry.args), [[1]]);
  assert.equal(session.handle, 0);
  assert.equal(session.disposed, true);
  assert.equal(session.resolved, false);
  assert.deepEqual({ ...adapter.stats() }, { namespace: 'style', live: 0, totalAllocated: 1, totalFreed: 1, disposed: false });
  for (const method of ['readOutputs', 'readRecords', 'readErrors', 'readSideBytes', 'readSideRowCounts']) {
    expectAdapterError(() => session[method](), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  }
  expectAdapterError(() => session.registerRules(APR1_BYTES), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  expectAdapterError(() => session.setTree(TREE_BYTES), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  expectAdapterError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.DISPOSED);

  // Second session gets a fresh handle.
  const second = adapter.createSession();
  assert.equal(second.handle, 2);
  second.registerRules(APR1_BYTES).setTree(TREE_BYTES).resolve();
  assert.equal(second.readOutputs().nodeCount, 3);
  assert.equal(second.dispose(), true);
  assert.equal(adapter.stats().totalAllocated, 2);
  assert.equal(adapter.stats().totalFreed, 2);

  assert.equal(adapter.dispose(), true);
  assert.equal(adapter.dispose(), false);
  assert.equal(adapter.disposed, true);
  assert.equal(adapter.stats().disposed, true);
  expectAdapterError(() => adapter.createSession(), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.DISPOSED,
  );
});

test('M130 session node errors, zero-row outputs and adapter leak guard', () => {
  const mock = makeMock({
    nodeCount: 3,
    errors: [0, 1, 0],
    sideBytes: [0x53, 0x53, 0x54, 0x31, 2, 0, 0, 0, 12, 0, 0, 0, 9],
    sideRowCounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  });
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const out = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
  assert.equal(out.ok, false);
  assert.equal(out.errorCount, 1);
  assert.deepEqual(out.errors, [0, 1, 0]);
  assert.equal(out.recomputedCount, 2);
  assert.equal(out.nodeErrors.length, 1);
  const nodeErr = out.nodeErrors[0];
  assert.equal(nodeErr.nodeIndex, 1);
  assert.equal(nodeErr.code, 1);
  assert.equal(nodeErr.name, 'NON_REPRESENTABLE');
  assert.equal(nodeErr.errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_NON_REPRESENTABLE);
  assert.ok(nodeErr.message.includes('non-representable'));
  assert.ok(Object.isFrozen(nodeErr));
  // Raw side bytes stay format-agnostic (version byte 2 passes through untouched).
  assert.deepEqual(Array.from(out.sideBytes), [0x53, 0x53, 0x54, 0x31, 2, 0, 0, 0, 12, 0, 0, 0, 9]);
  assert.deepEqual(out.sideRowCounts, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

  // Zero node rows and zero side bytes are valid; no pointers are read.
  const emptyMock = makeMock({
    nodeCount: 0,
    errors: [],
    sideBytes: [],
    sideRowCounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  });
  const emptyAdapter = createStyleCoreAdapter({ exports: emptyMock.exports, memory: emptyMock.memory });
  const empty = emptyAdapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES });
  assert.equal(empty.nodeCount, 0);
  assert.equal(empty.recomputedCount, 0);
  assert.deepEqual(empty.records, []);
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(empty.nodeErrors, []);
  assert.equal(empty.ok, true);
  assert.equal(empty.sideBytes.byteLength, 0);
  assert.deepEqual(empty.sideRowCounts, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(emptyAdapter.dispose(), true);

  // Adapter leak guard and forced disposal.
  const live = adapter.createSession();
  expectAdapterError(
    () => adapter.dispose(),
    STYLE_CORE_ADAPTER_ERROR.LIVE_SESSIONS,
    (err) => err.live === 1 && Array.isArray(err.handles) && err.handles[0] === live.handle,
  );
  assert.equal(adapter.disposed, false);
  live.registerRules(APR1_BYTES).setTree(TREE_BYTES).resolve();
  assert.equal(live.readOutputs().nodeCount, 3);
  assert.equal(live.dispose(), true);
  assert.equal(adapter.dispose(), true);

  const forceMock = makeMock();
  const forceAdapter = createStyleCoreAdapter({ exports: forceMock.exports, memory: forceMock.memory });
  const a = forceAdapter.createSession();
  const b = forceAdapter.createSession();
  assert.equal(a.handle, 1);
  assert.equal(b.handle, 2);
  assert.equal(forceAdapter.dispose({ force: true }), true);
  assert.equal(a.disposed, true);
  assert.equal(b.disposed, true);
  assert.equal(forceMock.state.freedCalls, 2);
  assert.deepEqual({ ...forceAdapter.stats() }, { namespace: 'style', live: 0, totalAllocated: 2, totalFreed: 2, disposed: true });
  assert.equal(forceAdapter.report().disposed, true);
  assert.equal(forceAdapter.report().reason, 'disposed');
  expectAdapterError(() => a.readOutputs(), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  assert.equal(emptyAdapter.dispose(), false);

  // Session free throwing still marks the session disposed and removes it from live tracking.
  const freeThrowMock = makeMock();
  const freeThrowAdapter = createStyleCoreAdapter({ exports: freeThrowMock.exports, memory: freeThrowMock.memory });
  const doomed = freeThrowAdapter.createSession();
  freeThrowMock.state.overrides.throwOn = 'air_style_session_free';
  expectAdapterError(
    () => doomed.dispose(),
    STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
    (err) => err.exportName === 'air_style_session_free' && err.cause.message === 'free boom',
  );
  assert.equal(doomed.disposed, true);
  assert.equal(doomed.handle, 0);
  assert.equal(freeThrowAdapter.stats().live, 0);
  assert.equal(freeThrowAdapter.stats().totalFreed, 1);
  assert.equal(doomed.dispose(), false);
  assert.equal(freeThrowMock.state.freedCalls, 1);
  assert.equal(freeThrowAdapter.dispose(), true);
});

test('M130 one-shot adapter.resolve: argument forms, errors and session cleanup', () => {
  const mock = makeMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });

  const viaObject = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES });
  assert.equal(viaObject.nodeCount, 3);
  assert.equal(viaObject.ok, true);
  assert.equal(adapter.stats().totalAllocated, 1);
  assert.equal(adapter.stats().totalFreed, 1);
  assert.equal(adapter.stats().live, 0);
  assert.equal(mock.state.freedCalls, 1);
  assert.deepEqual(Array.from(mock.state.sessions.get(1).rules), Array.from(APR1_BYTES));

  const viaPositional = adapter.resolve(APR1_BYTES, TREE_BYTES);
  assert.equal(viaPositional.nodeCount, 3);
  assert.equal(adapter.stats().totalAllocated, 2);
  assert.equal(adapter.stats().totalFreed, 2);

  const viaBytesAliases = adapter.resolve({ rulesBytes: APR1_BYTES, treeBytes: TREE_BYTES });
  assert.equal(viaBytesAliases.ok, true);
  assert.equal(adapter.stats().live, 0);

  // Accepts ArrayBuffer and ArrayBufferView byte inputs.
  const rulesCopy = APR1_BYTES.slice();
  const treeBuffer = TREE_BYTES.slice().buffer;
  const viaArrayBuffer = adapter.resolve({ rules: rulesCopy.buffer, tree: treeBuffer });
  assert.equal(viaArrayBuffer.nodeCount, 3);
  const dataView = new DataView(APR1_BYTES.slice().buffer);
  assert.equal(adapter.resolve({ rules: dataView, tree: TREE_BYTES }).ok, true);
  assert.equal(mock.state.freedCalls, 5);
  assert.equal(adapter.stats().live, 0);

  // Missing/malformed arguments fail before allocating a session.
  for (const args of [
    [{}],
    [undefined],
    [null],
    [APR1_BYTES],
    [APR1_BYTES, undefined],
    [{ tree: TREE_BYTES }],
    [{ rules: APR1_BYTES }],
    ['nope'],
    [42],
  ]) {
    expectAdapterError(
      () => adapter.resolve(...args),
      STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    );
  }
  assert.equal(adapter.stats().totalAllocated, 5);

  expectAdapterError(
    () => adapter.resolve({ rules: 'bad', tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
    (err) => err.label === 'rules',
  );
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: [1, 2, 3] }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
    (err) => err.label === 'tree',
  );
  expectAdapterError(
    () => adapter.resolve({ rules: null, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  expectAdapterError(
    () => adapter.resolve({ get rules() { throw new Error('rules getter boom'); }, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'rules' && err.cause.message === 'rules getter boom',
  );
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES, get allowNodeErrors() { throw new Error('allow boom'); } }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'allowNodeErrors' && err.cause.message === 'allow boom',
  );
  // The two invalid-bytes one-shots above each allocated then released a session.
  assert.equal(adapter.stats().totalAllocated, 7);
  assert.equal(adapter.stats().totalFreed, 7);
  assert.equal(adapter.stats().live, 0);

  // Node errors fail closed unless allowNodeErrors: true; the session is always freed.
  mock.state.errors = [0, 2, 0];
  const before = mock.state.freedCalls;
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED,
    (err) => err.operation === 'resolve'
      && err.rowErrorCode === 2
      && err.nodeIndex === 1
      && err.nodeCount === 3
      && err.nodeErrors.length === 1,
  );
  assert.equal(mock.state.freedCalls, before + 1);
  assert.equal(adapter.stats().live, 0);
  const allowed = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
  assert.equal(allowed.ok, false);
  assert.equal(allowed.nodeErrors.length, 1);
  assert.equal(allowed.nodeErrors[0].errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED);
  assert.equal(mock.state.freedCalls, before + 2);

  mock.state.errors = [0, 1, 0];
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.NODE_NON_REPRESENTABLE,
  );
  mock.state.errors = [0, 9, 0];
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.NODE_ERROR,
    (err) => err.nodeErrors[0].name === 'UNKNOWN',
  );
  assert.equal(mock.state.freedCalls, before + 4);
  assert.equal(adapter.stats().live, 0);

  // Failures inside registerRules/setTree/resolve/readOutputs still free the session.
  mock.state.errors = [0, 0, 0];
  const failFreedBefore = mock.state.freedCalls;
  mock.state.overrides.registerRulesStatus = 2;
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED,
  );
  delete mock.state.overrides.registerRulesStatus;
  mock.state.overrides.setTreeStatus = 101;
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
  );
  delete mock.state.overrides.setTreeStatus;
  mock.state.overrides.resolveStatus = 21;
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.TREE_NOT_SET,
  );
  delete mock.state.overrides.resolveStatus;
  mock.state.overrides.stylesPtrReturn = 0;
  expectAdapterError(
    () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  delete mock.state.overrides.stylesPtrReturn;
  assert.equal(mock.state.freedCalls, failFreedBefore + 4);
  assert.equal(adapter.stats().live, 0);
  assert.equal(adapter.dispose(), true);
});

test('M130 status mapping: APR1, AST1 and resolve statuses', () => {
  const mock = makeMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const session = adapter.createSession();

  const apr1Names = {
    1: 'TRUNCATED',
    2: 'BAD_MAGIC',
    3: 'BAD_VERSION',
    4: 'BAD_FLAGS',
    5: 'LIMIT',
    6: 'BAD_TAG',
    7: 'BAD_VALUE',
    8: 'NON_FINITE',
    9: 'TRAILING',
  };
  for (let status = 1; status <= 9; status += 1) {
    mock.state.overrides.registerRulesStatus = status;
    expectAdapterError(
      () => session.registerRules(APR1_BYTES),
      STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED,
      (err) => err.operation === 'registerRules'
        && err.status === status
        && err.apr1Code === status
        && err.apr1Name === apr1Names[status]
        && err.jsKind === (status === 6 || status === 7 ? 'TypeError' : 'RangeError'),
    );
  }
  mock.state.overrides.registerRulesStatus = 10;
  expectAdapterError(
    () => session.registerRules(APR1_BYTES),
    STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE,
    (err) => err.operation === 'registerRules' && err.status === 10,
  );
  mock.state.overrides.registerRulesStatus = 11;
  expectAdapterError(
    () => session.registerRules(APR1_BYTES),
    STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS,
    (err) => err.operation === 'registerRules' && err.status === 11,
  );
  mock.state.overrides.registerRulesStatus = 12;
  expectAdapterError(
    () => session.registerRules(APR1_BYTES),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.operation === 'registerRules' && err.status === 12,
  );
  delete mock.state.overrides.registerRulesStatus;

  const treeNames = {
    1: 'MAGIC',
    2: 'VERSION',
    3: 'TRUNCATED',
    4: 'LIMIT',
    5: 'BAD_PARENT',
    6: 'BAD_KIND',
    7: 'BAD_FLAG',
  };
  for (let treeCode = 1; treeCode <= 7; treeCode += 1) {
    mock.state.overrides.setTreeStatus = 100 + treeCode;
    expectAdapterError(
      () => session.setTree(TREE_BYTES),
      STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
      (err) => err.operation === 'setTree'
        && err.status === 100 + treeCode
        && err.treeCode === treeCode
        && err.treeName === treeNames[treeCode],
    );
  }
  mock.state.overrides.setTreeStatus = 100;
  expectAdapterError(
    () => session.setTree(TREE_BYTES),
    STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
    (err) => err.treeCode === 0 && err.treeName === 'UNKNOWN',
  );
  mock.state.overrides.setTreeStatus = 10;
  expectAdapterError(() => session.setTree(TREE_BYTES), STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE);
  mock.state.overrides.setTreeStatus = 11;
  expectAdapterError(() => session.setTree(TREE_BYTES), STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS);
  mock.state.overrides.setTreeStatus = 50;
  expectAdapterError(() => session.setTree(TREE_BYTES), STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
  delete mock.state.overrides.setTreeStatus;

  // ADR-037 fail-closed: failed upload invalidates resolved state so stale outputs never serve.
  session.registerRules(APR1_BYTES);
  session.setTree(TREE_BYTES);
  session.resolve();
  assert.equal(session.resolved, true);
  mock.state.overrides.registerRulesStatus = 2;
  expectAdapterError(() => session.registerRules(APR1_BYTES), STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED);
  delete mock.state.overrides.registerRulesStatus;
  assert.equal(session.resolved, false);
  expectAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);
  session.resolve();
  assert.equal(session.resolved, true);
  mock.state.overrides.setTreeStatus = 101;
  expectAdapterError(() => session.setTree(TREE_BYTES), STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED);
  delete mock.state.overrides.setTreeStatus;
  assert.equal(session.resolved, false);
  expectAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);
  session.resolve();

  // Resolve statuses.
  mock.state.overrides.resolveStatus = 10;
  expectAdapterError(
    () => session.resolve(),
    STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE,
    (err) => err.operation === 'resolve' && err.status === 10,
  );
  assert.equal(session.resolved, false);
  // Re-resolve successfully before the next status case.
  delete mock.state.overrides.resolveStatus;
  session.resolve();
  assert.equal(session.resolved, true);
  mock.state.overrides.resolveStatus = 20;
  expectAdapterError(
    () => session.resolve(),
    STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
    (err) => err.operation === 'resolve' && err.status === 20,
  );
  assert.equal(session.resolved, false);
  delete mock.state.overrides.resolveStatus;
  session.resolve();
  mock.state.overrides.resolveStatus = 21;
  expectAdapterError(
    () => session.resolve(),
    STYLE_CORE_ADAPTER_ERROR.TREE_NOT_SET,
    (err) => err.operation === 'resolve' && err.status === 21,
  );
  assert.equal(session.resolved, false);
  delete mock.state.overrides.resolveStatus;
  session.resolve();
  mock.state.overrides.resolveStatus = 7;
  expectAdapterError(
    () => session.resolve(),
    STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED,
    (err) => err.operation === 'resolve' && err.status === 7,
  );
  // A failed resolve never exposes stale outputs.
  assert.equal(session.resolved, false);
  expectAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);
  delete mock.state.overrides.resolveStatus;
  session.resolve();
  assert.equal(session.readOutputs().nodeCount, 3);

  assert.equal(session.dispose(), true);
  assert.equal(adapter.dispose(), true);
});

test('M130 input staging: bytes copy, zero-length input, bounds and memory growth', () => {
  const mock = makeMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const session = adapter.createSession();

  // Input bytes are staged at the returned pointer and passed as (handle, ptr, len).
  const rules = Uint8Array.from([1, 2, 3, 4, 5]);
  const tree = new Uint8Array(TREE_BYTES);
  session.registerRules(rules);
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, INPUT_PTR, rules.length)), [1, 2, 3, 4, 5]);
  assert.deepEqual(Array.from(mock.state.sessions.get(1).rules), [1, 2, 3, 4, 5]);
  session.setTree(tree);
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, INPUT_PTR, tree.length)), Array.from(TREE_BYTES));
  assert.deepEqual(Array.from(mock.state.sessions.get(1).tree), Array.from(TREE_BYTES));

  // Zero-length input passes (ptr, 0) without a bounds check or copy.
  const zeroMock = makeMock();
  const zeroAdapter = createStyleCoreAdapter({ exports: zeroMock.exports, memory: zeroMock.memory });
  const zeroSession = zeroAdapter.createSession();
  assert.equal(zeroSession.registerRules(new Uint8Array(0)), zeroSession);
  const zeroCall = zeroMock.calls.find((entry) => entry.name === 'air_style_register_rules');
  assert.equal(zeroCall.args[2], 0);
  assert.equal(zeroMock.calls.some((entry) => entry.name === 'air_style_input_ensure' && entry.args[0] === 0), true);
  assert.equal(zeroSession.dispose(), true);
  assert.equal(zeroAdapter.dispose(), true);

  // input_ensure/input_ptr disagreement fails closed before register_rules.
  const mismatchMock = makeMock();
  mismatchMock.state.overrides.inputPtrReturn = INPUT_PTR + 1;
  const mismatchAdapter = createStyleCoreAdapter({ exports: mismatchMock.exports, memory: mismatchMock.memory });
  const mismatchSession = mismatchAdapter.createSession();
  expectAdapterError(
    () => mismatchSession.registerRules(APR1_BYTES),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.ptr === INPUT_PTR && err.inputPtr === INPUT_PTR + 1,
  );
  assert.equal(mismatchMock.calls.some((entry) => entry.name === 'air_style_register_rules'), false);
  assert.equal(mismatchSession.dispose(), true);
  assert.equal(mismatchAdapter.dispose(), true);

  // Pointer 0 with non-empty input fails closed.
  const zeroPtrMock = makeMock();
  zeroPtrMock.state.overrides.inputEnsureReturn = 0;
  zeroPtrMock.state.overrides.inputPtrReturn = 0;
  const zeroPtrAdapter = createStyleCoreAdapter({ exports: zeroPtrMock.exports, memory: zeroPtrMock.memory });
  const zeroPtrSession = zeroPtrAdapter.createSession();
  expectAdapterError(
    () => zeroPtrSession.registerRules(APR1_BYTES),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  zeroPtrSession.dispose();
  zeroPtrAdapter.dispose();

  // Input scratch exceeding memory fails closed (inclusive boundary accepted).
  const boundsMock = makeMock();
  const boundsAdapter = createStyleCoreAdapter({ exports: boundsMock.exports, memory: boundsMock.memory });
  const boundsSession = boundsAdapter.createSession();
  boundsMock.state.overrides.inputEnsureReturn = PAGE - 5;
  boundsMock.state.overrides.inputPtrReturn = PAGE - 5;
  expectAdapterError(
    () => boundsSession.registerRules(new Uint8Array(10)),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.ptr === PAGE - 5 && err.length === 10 && err.memoryBytes === PAGE,
  );
  assert.equal(boundsMock.calls.some((entry) => entry.name === 'air_style_register_rules'), false);
  // Exactly to the end of memory succeeds.
  assert.equal(boundsSession.registerRules(new Uint8Array(5)), boundsSession);
  assert.deepEqual(boundsMock.calls.find((entry) => entry.name === 'air_style_register_rules').args, [1, PAGE - 5, 5]);
  assert.equal(boundsSession.dispose(), true);
  assert.equal(boundsAdapter.dispose(), true);

  // input_ensure throwing maps to EXPORT_CALL_FAILED.
  const throwMock = makeMock();
  throwMock.state.overrides.throwOn = 'air_style_input_ensure';
  const throwAdapter = createStyleCoreAdapter({ exports: throwMock.exports, memory: throwMock.memory });
  const throwSession = throwAdapter.createSession();
  expectAdapterError(
    () => throwSession.registerRules(APR1_BYTES),
    STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
    (err) => err.exportName === 'air_style_input_ensure' && err.cause.message === 'ensure boom',
  );
  throwSession.dispose();
  throwAdapter.dispose();

  // Memory growth during input_ensure detaches the old buffer; the adapter re-reads the new one.
  const growMock = makeMock({ growOnEnsure: true });
  const oldBuffer = growMock.memory.buffer;
  assert.equal(oldBuffer.byteLength, PAGE);
  const growAdapter = createStyleCoreAdapter({ exports: growMock.exports, memory: growMock.memory });
  const growSession = growAdapter.createSession();
  growSession.registerRules(APR1_BYTES);
  assert.equal(growMock.memory.buffer.byteLength, PAGE * 2);
  assert.equal(growMock.memory.buffer === oldBuffer, false);
  assert.equal(oldBuffer.byteLength, 0, 'old memory buffer must be detached after grow');
  assert.deepEqual(Array.from(new Uint8Array(growMock.memory.buffer, INPUT_PTR, APR1_BYTES.length)), Array.from(APR1_BYTES));
  assert.deepEqual(Array.from(growMock.state.sessions.get(1).rules), Array.from(APR1_BYTES));
  assert.equal(growSession.dispose(), true);
  assert.equal(growAdapter.dispose(), true);

  // Memory growth during resolve: readers use the grown buffer and return fresh copies.
  const growResolveMock = makeMock({ growOnResolve: true });
  const growResolveOld = growResolveMock.memory.buffer;
  const growResolveAdapter = createStyleCoreAdapter({
    exports: growResolveMock.exports,
    memory: growResolveMock.memory,
  });
  const growOut = growResolveAdapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES });
  assert.equal(growResolveMock.memory.buffer.byteLength, PAGE * 2);
  assert.equal(growResolveOld.byteLength, 0);
  assert.equal(growOut.nodeCount, 3);
  assert.equal(growOut.records[0][127], 0xabc00000);
  assert.deepEqual(Array.from(growOut.sideBytes), Array.from(SST1_BYTES));
  assert.equal(growResolveAdapter.report().memoryBytes, PAGE * 2);
  assert.equal(growResolveAdapter.dispose(), true);

  session.dispose();
  adapter.dispose();
});

test('M130 output reader ABI checks: pointers, alignment, bounds, numeric returns and throwing exports', () => {
  const mock = makeMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const session = adapter.createSession();
  session.registerRules(APR1_BYTES).setTree(TREE_BYTES).resolve();

  const cases = [
    { overrides: { stylesPtrReturn: 0 }, check: (err) => err.ptr === undefined || err.exportName === undefined },
    { overrides: { stylesPtrReturn: RECORDS_OFFSET + 2 } },
    { overrides: { stylesPtrReturn: PAGE - 16 } },
    { overrides: { errorsPtrReturn: 0 } },
    { overrides: { errorsPtrReturn: RECORDS_OFFSET + 6 } },
    { overrides: { errorsPtrReturn: PAGE - 4 } },
    { overrides: { sidePtrReturn: 0 } },
    { overrides: { sidePtrReturn: PAGE - 4 } },
  ];
  for (const entry of cases) {
    Object.assign(mock.state.overrides, entry.overrides);
    expectAdapterError(
      () => session.readOutputs(),
      STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    );
    for (const key of Object.keys(entry.overrides)) delete mock.state.overrides[key];
  }
  // Zero side length with pointer 0 is valid.
  mock.state.overrides.sideLenReturn = 0;
  mock.state.overrides.sidePtrReturn = 0;
  const zeroSide = session.readOutputs();
  assert.equal(zeroSide.sideBytes.byteLength, 0);
  delete mock.state.overrides.sideLenReturn;
  delete mock.state.overrides.sidePtrReturn;

  // Large node count overflows the memory bounds check.
  mock.state.overrides.nodeCountReturn = 1000;
  expectAdapterError(
    () => session.readOutputs(),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  delete mock.state.overrides.nodeCountReturn;

  // Non-integer / non-number export returns fail closed.
  for (const bad of [1.5, '3', NaN, null]) {
    mock.state.overrides.nodeCountReturn = bad;
    expectAdapterError(
      () => session.readOutputs(),
      STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
      (err) => err.exportName === 'air_style_node_count' && Object.is(err.actual, bad),
    );
  }
  delete mock.state.overrides.nodeCountReturn;
  mock.state.overrides.stylesPtrReturn = 1.5;
  expectAdapterError(
    () => session.readOutputs(),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.exportName === 'air_style_styles_ptr',
  );
  delete mock.state.overrides.stylesPtrReturn;
  mock.state.overrides.sideRowCountReturn = 'x';
  expectAdapterError(
    () => session.readOutputs(),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.exportName === 'air_style_side_row_count',
  );
  delete mock.state.overrides.sideRowCountReturn;

  // Throwing exports surface as EXPORT_CALL_FAILED with exportName and cause.
  for (const name of ['air_style_node_count', 'air_style_styles_ptr', 'air_style_side_bytes_len', 'air_style_side_row_count']) {
    if (name === 'air_style_side_row_count') {
      mock.state.overrides.sideRowCountThrow = 5;
      expectAdapterError(
        () => session.readOutputs(),
        STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
        (err) => err.exportName === 'air_style_side_row_count' && err.cause.message === 'side_row_count boom',
      );
      delete mock.state.overrides.sideRowCountThrow;
      continue;
    }
    mock.state.overrides.throwOn = name;
    expectAdapterError(
      () => session.readOutputs(),
      STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
      (err) => err.exportName === name && err.cause instanceof Error,
    );
    delete mock.state.overrides.throwOn;
  }

  // Invalid bytes fail closed without consuming the session.
  expectAdapterError(
    () => session.registerRules('bad'),
    STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
    (err) => err.label === 'rules',
  );
  assert.equal(adapter.stats().live, 1);

  // Session allocation failures and duplicate live handles fail closed.
  const dupMock = makeMock();
  dupMock.state.overrides.sessionNewReturn = 1;
  const dupAdapter = createStyleCoreAdapter({ exports: dupMock.exports, memory: dupMock.memory });
  const first = dupAdapter.createSession();
  assert.equal(first.handle, 1);
  expectAdapterError(
    () => dupAdapter.createSession(),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.exportName === 'air_style_session_new',
  );
  first.dispose();
  dupAdapter.dispose();

  const zeroHandleMock = makeMock();
  zeroHandleMock.state.overrides.sessionNewReturn = 0;
  const zeroHandleAdapter = createStyleCoreAdapter({ exports: zeroHandleMock.exports, memory: zeroHandleMock.memory });
  expectAdapterError(
    () => zeroHandleAdapter.createSession(),
    STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
    (err) => err.exportName === 'air_style_session_new',
  );
  zeroHandleAdapter.dispose();

  const throwingNewMock = makeMock();
  throwingNewMock.state.overrides.throwOn = 'air_style_session_new';
  const throwingNewAdapter = createStyleCoreAdapter({
    exports: throwingNewMock.exports,
    memory: throwingNewMock.memory,
  });
  expectAdapterError(
    () => throwingNewAdapter.createSession(),
    STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
    (err) => err.cause.message === 'session_new boom',
  );
  throwingNewAdapter.dispose();

  assert.equal(session.dispose(), true);
  assert.equal(adapter.dispose(), true);
});

test('M130 adapter dispose error propagation', () => {
  const mock = makeMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const session = adapter.createSession();
  session.registerRules(APR1_BYTES).setTree(TREE_BYTES).resolve();
  mock.state.overrides.throwOn = 'air_style_session_free';
  expectAdapterError(
    () => adapter.dispose({ force: true }),
    STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
    (err) => err.exportName === 'air_style_session_free',
  );
  assert.equal(adapter.disposed, true);
  assert.equal(session.disposed, true);
  assert.equal(adapter.stats().live, 0);
  assert.equal(adapter.stats().totalFreed, 1);
  assert.equal(adapter.report().disposed, true);
  assert.equal(adapter.dispose({ force: true }), false);
});

test('M130 report/fallback helper and dispose wiring', () => {
  const mock = makeMock();
  const options = {
    core: { exports: coreFuncs(mock), memory: mock.memory },
  };
  const report = getStyleCoreAdapterReport(options);
  const adapter = createStyleCoreAdapter(options);
  assert.deepEqual({ ...report, sessions: { ...report.sessions } }, {
    ...adapter.report(),
    sessions: { ...adapter.report().sessions },
  });
  assert.equal(report.available, true);
  assert.equal(report.active, true);
  assert.equal(report.useCore, true);
  assert.equal(report.fallback, false);
  assert.equal(report.source, 'core');
  assert.equal(report.mode, 'unified-core');
  assert.equal(report.memoryBytes, PAGE);
  assert.deepEqual({ ...report.sessions }, { live: 0, totalAllocated: 0, totalFreed: 0 });

  // resolve/create pass an existing adapter through; disposed adapters fail closed.
  assert.equal(resolveStyleCoreAdapter(adapter), adapter);
  assert.equal(createStyleCoreAdapter(adapter), adapter);
  assert.equal(isStyleCoreAdapter(adapter), true);
  assert.equal(isStyleCoreAdapter(null), false);
  assert.equal(isStyleCoreAdapter({}), false);
  assert.equal(isStyleCoreAdapter(mock.exports), false);

  // Invalid options through the report helper still throw fail-closed errors.
  expectAdapterError(
    () => getStyleCoreAdapterReport({ exports: styleOnly(mock.exports) }),
    STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  expectAdapterError(
    () => getStyleCoreAdapterReport({ exports: {}, memory: mock.memory }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  // `getStyleCoreAdapterReport(adapter)` reports live session counts.
  const session = adapter.createSession();
  const liveReport = getStyleCoreAdapterReport(adapter);
  assert.deepEqual({ ...liveReport.sessions }, { live: 1, totalAllocated: 1, totalFreed: 0 });
  session.dispose();
  assert.equal(adapter.dispose(), true);

  expectAdapterError(() => resolveStyleCoreAdapter(adapter), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  expectAdapterError(() => createStyleCoreAdapter(adapter), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  const disposedReport = getStyleCoreAdapterReport(adapter);
  assert.equal(disposedReport.disposed, true);
  assert.equal(disposedReport.active, false);
  assert.equal(disposedReport.useCore, false);
  assert.equal(disposedReport.fallback, true);
  assert.equal(disposedReport.reason, 'disposed');
  assert.equal(disposedReport.defaultResolver, 'kernel');

  const forceMock = makeMock();
  const forceAdapter = createStyleCoreAdapter({
    exports: forceMock.exports,
    memory: forceMock.memory,
  });
  expectAdapterError(
    () => forceAdapter.dispose({ get force() { throw new Error('force boom'); } }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'force' && err.cause.message === 'force boom',
  );
  expectAdapterError(
    () => forceAdapter.dispose('force'),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'disposeOptions' && err.type === 'string',
  );
  assert.equal(forceAdapter.disposed, false);
  assert.equal(forceAdapter.dispose(), true);
});

test('M471 style-core-adapter accepts the committed dist (abi 5 / caps 0x7ffffffe)', () => {
  const bytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)));
  const adapter = createStyleCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  try {
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, 0x7ffffffe);
    assert.equal(adapter.hasCapability(STYLE_CORE_CAPABILITY.STYLE), true);
    assert.equal(adapter.selectorParseAvailable, true);
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});
