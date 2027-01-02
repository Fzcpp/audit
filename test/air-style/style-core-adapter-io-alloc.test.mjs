// M781: style-core-adapter hot-path equivalence + allocation regression.
// The adapter's resolve() hot path must keep the exact output shape/bytes
// (records, errors, sideBytes, sideRowCounts, status) while no longer
// allocating per-call argument arrays, readProp wrappers or result objects
// inside its export-call helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_CORE_ABI_VERSION,
  STYLE_CORE_ADAPTER_ERROR,
  STYLE_CORE_FUNCTION_EXPORTS,
  STYLE_CORE_KNOWN_CAPABILITIES,
  STYLE_CORE_RECORD_WORDS,
  STYLE_CORE_SIDE_TABLE_COUNT,
  STYLE_KERNEL_ABI_VERSION,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
  getStyleCoreRowIndex,
} from '../../src/air-style/style-core-adapter.mjs';

const APR1_BYTES = Uint8Array.from([0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0]);
const TREE_BYTES = Uint8Array.from([0x41, 0x53, 0x54, 0x31, 1, 0, 0, 0]);
const SST1_BYTES = Uint8Array.from([
  0x53, 0x53, 0x54, 0x31, 1, 0, 0, 0, 12, 0, 0, 0,
]);
const PAGE = 65536;
const RECORDS_OFFSET = 8192;
const INPUT_PTR = 1024;

function makeMock(options = {}) {
  const memory = options.memory || new WebAssembly.Memory({ initial: 1 });
  const nodeCount = options.nodeCount === undefined ? 3 : options.nodeCount;
  const errors = options.errors ? options.errors.slice() : new Array(nodeCount).fill(0);
  const state = {
    memory,
    nodeCount,
    errors,
    sideBytes: options.sideBytes === undefined ? SST1_BYTES.slice() : new Uint8Array(options.sideBytes),
    sideRowCounts: options.sideRowCounts
      ? options.sideRowCounts.slice()
      : [1, 2, 3, 4, 5, 6, 7, 0, 9, 10, 11, 12],
    sessionSeq: 0,
    sessions: new Map(),
    inputPtr: INPUT_PTR,
    calls: [],
    overrides: { ...(options.overrides || {}) },
  };

  function log(name, args) {
    state.calls.push({ name, args: Array.from(args) });
  }
  const sessionOf = (handle) => state.sessions.get(handle >>> 0) || null;

  function canonicalErrorsOffset(n) {
    return RECORDS_OFFSET + n * STYLE_CORE_RECORD_WORDS * 4;
  }
  function canonicalSideOffset(n) {
    return canonicalErrorsOffset(n) + n * 4;
  }

  function computeOutput() {
    const count = state.nodeCount;
    const sideBytes = state.sideBytes;
    return {
      nodeCount: count,
      errors: state.errors.slice(),
      sideBytes,
      sideRowCounts: state.sideRowCounts,
      stylesPtr: count > 0 ? RECORDS_OFFSET : 0,
      errorsPtr: count > 0 ? canonicalErrorsOffset(count) : 0,
      sidePtr: sideBytes.length > 0 ? canonicalSideOffset(count) : 0,
      sideLen: sideBytes.length,
    };
  }

  function writeCanonicalOutput(out) {
    const n = out.nodeCount;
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

  const outputOf = (handle) => {
    const session = sessionOf(handle);
    return session && session.resolved ? session.output : null;
  };

  const exportsObj = {
    memory,
    air_style_abi_version() {
      log('air_style_abi_version', arguments);
      return STYLE_KERNEL_ABI_VERSION;
    },
    air_style_session_new() {
      log('air_style_session_new', arguments);
      if (state.overrides.throwOn === 'air_style_session_new') throw new Error('session_new boom');
      if (state.overrides.sessionNewReturn !== undefined) return state.overrides.sessionNewReturn;
      state.sessionSeq += 1;
      const handle = state.sessionSeq;
      state.sessions.set(handle, { rules: null, tree: null, resolved: false, output: null });
      return handle;
    },
    air_style_session_free(handle) {
      log('air_style_session_free', arguments);
      const session = sessionOf(handle);
      if (session) {
        session.resolved = false;
        session.output = null;
      }
    },
    air_style_input_ensure(len) {
      log('air_style_input_ensure', arguments);
      if (state.overrides.throwOn === 'air_style_input_ensure') throw new Error('ensure boom');
      if (state.overrides.inputEnsureReturn !== undefined) return state.overrides.inputEnsureReturn;
      return state.inputPtr;
    },
    air_style_input_ptr() {
      log('air_style_input_ptr', arguments);
      if (state.overrides.throwOn === 'air_style_input_ptr') throw new Error('input_ptr boom');
      if (state.overrides.inputPtrReturn !== undefined) return state.overrides.inputPtrReturn;
      return state.inputPtr;
    },
    air_style_register_rules(handle, ptr, len) {
      log('air_style_register_rules', arguments);
      if (state.overrides.throwOn === 'air_style_register_rules') throw new Error('register boom');
      if (state.overrides.registerRulesStatus !== undefined) return state.overrides.registerRulesStatus;
      const session = sessionOf(handle);
      if (!session) return 10;
      const buffer = memory.buffer;
      if (len > 0 && (ptr === 0 || ptr + len > buffer.byteLength)) return 11;
      session.rules = len === 0 ? new Uint8Array(0) : new Uint8Array(buffer, ptr, len).slice();
      session.resolved = false;
      session.output = null;
      return 0;
    },
    air_style_set_tree(handle, ptr, len) {
      log('air_style_set_tree', arguments);
      if (state.overrides.throwOn === 'air_style_set_tree') throw new Error('set_tree boom');
      if (state.overrides.setTreeStatus !== undefined) return state.overrides.setTreeStatus;
      const session = sessionOf(handle);
      if (!session) return 10;
      const buffer = memory.buffer;
      if (len > 0 && (ptr === 0 || ptr + len > buffer.byteLength)) return 11;
      session.tree = len === 0 ? new Uint8Array(0) : new Uint8Array(buffer, ptr, len).slice();
      session.resolved = false;
      session.output = null;
      return 0;
    },
    air_style_resolve(handle) {
      log('air_style_resolve', arguments);
      if (state.overrides.throwOn === 'air_style_resolve') throw new Error('resolve boom');
      if (state.overrides.resolveStatus !== undefined) return state.overrides.resolveStatus;
      const session = sessionOf(handle);
      if (!session) return 10;
      if (!session.rules) return 20;
      if (!session.tree) return 21;
      const out = computeOutput();
      if (out.nodeCount > 0) writeCanonicalOutput(out);
      session.output = out;
      session.resolved = true;
      return 0;
    },
    air_style_node_count(handle) {
      log('air_style_node_count', arguments);
      if (state.overrides.nodeCountReturn !== undefined) return state.overrides.nodeCountReturn;
      const out = outputOf(handle);
      return out ? out.nodeCount : 0;
    },
    air_style_recomputed_count(handle) {
      log('air_style_recomputed_count', arguments);
      if (state.overrides.recomputedCountReturn !== undefined) return state.overrides.recomputedCountReturn;
      const out = outputOf(handle);
      return out ? out.errors.filter((code) => code === 0).length : 0;
    },
    air_style_styles_ptr(handle) {
      log('air_style_styles_ptr', arguments);
      if (state.overrides.stylesPtrReturn !== undefined) return state.overrides.stylesPtrReturn;
      const out = outputOf(handle);
      return out ? out.stylesPtr : 0;
    },
    air_style_errors_ptr(handle) {
      log('air_style_errors_ptr', arguments);
      if (state.overrides.errorsPtrReturn !== undefined) return state.overrides.errorsPtrReturn;
      const out = outputOf(handle);
      return out ? out.errorsPtr : 0;
    },
    air_style_side_bytes_ptr(handle) {
      log('air_style_side_bytes_ptr', arguments);
      if (state.overrides.sidePtrReturn !== undefined) return state.overrides.sidePtrReturn;
      const out = outputOf(handle);
      return out ? out.sidePtr : 0;
    },
    air_style_side_bytes_len(handle) {
      log('air_style_side_bytes_len', arguments);
      if (state.overrides.sideLenReturn !== undefined) return state.overrides.sideLenReturn;
      const out = outputOf(handle);
      return out ? out.sideLen : 0;
    },
    air_style_side_row_count(handle, kind) {
      log('air_style_side_row_count', arguments);
      if (state.overrides.sideRowCountThrow === kind) throw new Error('side_row_count boom');
      if (state.overrides.sideRowCountReturn !== undefined) return state.overrides.sideRowCountReturn;
      const out = outputOf(handle);
      if (!out) return 0;
      return out.sideRowCounts[kind] === undefined ? 0 : out.sideRowCounts[kind];
    },
    air_core_abi_version() {
      log('air_core_abi_version', arguments);
      return STYLE_CORE_ABI_VERSION;
    },
    air_core_capabilities() {
      log('air_core_capabilities', arguments);
      return STYLE_CORE_KNOWN_CAPABILITIES;
    },
  };
  for (const name of STYLE_CORE_FUNCTION_EXPORTS) {
    assert.equal(typeof exportsObj[name], 'function', `mock must implement ${name}`);
  }
  return { exports: exportsObj, state, memory, calls: state.calls };
}

function snapshot(out) {
  return {
    status: out.status,
    rulesStatus: out.rulesStatus,
    treeStatus: out.treeStatus,
    abiVersion: out.abiVersion,
    nodeCount: out.nodeCount,
    recomputedCount: out.recomputedCount,
    errorCount: out.errorCount,
    ok: out.ok,
    errors: Array.from(out.errors),
    sideBytes: Array.from(out.sideBytes),
    sideRowCounts: Array.from(out.sideRowCounts),
    nodeErrors: out.nodeErrors.map((e) => ({ ...e })),
    records: out.records.map((row) => ({ words: Array.from(row), index: getStyleCoreRowIndex(row) })),
    keys: Object.keys(out).sort(),
  };
}

test('M781 resolve() preserves exact out shape, records, errors and sideBytes bytes', () => {
  const mock = makeMock({ nodeCount: 4, errors: [0, 1, 0, 2] });
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const out = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
  try {
    assert.deepEqual(Object.keys(out).sort(), [
      'abiVersion', 'errorCount', 'errors', 'nodeCount', 'nodeErrors', 'ok',
      'recomputedCount', 'records', 'rulesStatus', 'sideBytes', 'sideRowCounts',
      'status', 'treeStatus',
    ]);
    assert.equal(out.status, 0);
    assert.equal(out.rulesStatus, 0);
    assert.equal(out.treeStatus, 0);
    assert.equal(out.abiVersion, STYLE_KERNEL_ABI_VERSION);
    assert.equal(out.nodeCount, 4);
    assert.equal(out.recomputedCount, 2);
    assert.equal(out.ok, false);
    assert.equal(out.errorCount, 2);
    assert.deepEqual(Array.from(out.errors), [0, 1, 0, 2]);
    assert.equal(out.records.length, 4);
    for (let i = 0; i < 4; i += 1) {
      const row = out.records[i];
      assert.ok(row instanceof Uint32Array);
      assert.equal(row.length, STYLE_CORE_RECORD_WORDS);
      assert.equal(row[0], 0x1000 + i);
      assert.equal(row[1], 4);
      assert.equal(row[2], [0, 1, 0, 2][i]);
      assert.equal(row[STYLE_CORE_RECORD_WORDS - 1], 0xabc00000 + i);
      assert.equal(getStyleCoreRowIndex(row), i);
    }
    assert.ok(out.sideBytes instanceof Uint8Array);
    assert.deepEqual(Array.from(out.sideBytes), Array.from(SST1_BYTES));
    assert.deepEqual(Array.from(out.sideRowCounts), [1, 2, 3, 4, 5, 6, 7, 0, 9, 10, 11, 12]);
    assert.equal(out.sideRowCounts.length, STYLE_CORE_SIDE_TABLE_COUNT);
    assert.deepEqual(out.nodeErrors.map((e) => e.nodeIndex), [1, 3]);
    assert.deepEqual(out.nodeErrors.map((e) => e.code), [1, 2]);
    assert.ok(out.nodeErrors.every((e) => Object.isFrozen(e)));
  } finally {
    adapter.dispose();
  }
});

test('M781 resolve() tolerates missing allowNodeErrors / explicit options and empty node counts', () => {
  const mock = makeMock({ nodeCount: 2, errors: [1, 0] });
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  try {
    assert.throws(
      () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
      (err) => err instanceof StyleCoreAdapterError
        && err.code === STYLE_CORE_ADAPTER_ERROR.NODE_NON_REPRESENTABLE
        && err.nodeIndex === 0,
    );
    const out = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
    assert.equal(out.nodeCount, 2);
    assert.equal(out.ok, false);
    assert.deepEqual(Array.from(out.errors), [1, 0]);
    const rowsBefore = snapshot(out);
    out.records[0][0] = 0xdeadbeef;
    out.sideBytes[0] = 0xff;
    out.errors[0] = 99;
    assert.equal(out.records[0][0], 0xdeadbeef);
    // A second call must produce fresh, unsullied outputs and fresh row index tags.
    const again = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
    assert.notEqual(again.records[0], out.records[0]);
    assert.equal(again.records[0][0], 0x1000);
    assert.equal(again.sideBytes[0], 0x53);
    assert.equal(again.errors[0], 1);
    assert.equal(rowsBefore.records[0].words[0], 0x1000);
    assert.equal(getStyleCoreRowIndex(again.records[1]), 1);

    const emptyMock = makeMock({
      nodeCount: 0,
      errors: [],
      sideBytes: new Uint8Array(0),
      sideRowCounts: new Array(STYLE_CORE_SIDE_TABLE_COUNT).fill(0),
    });
    const emptyAdapter = createStyleCoreAdapter({ exports: emptyMock.exports, memory: emptyMock.memory });
    const empty = emptyAdapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES });
    assert.equal(empty.nodeCount, 0);
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.records, []);
    assert.deepEqual(empty.errors, []);
    assert.deepEqual(empty.nodeErrors, []);
    assert.equal(empty.errorCount, 0);
    assert.deepEqual(Array.from(empty.sideBytes), []);
    assert.deepEqual(Array.from(empty.sideRowCounts), new Array(STYLE_CORE_SIDE_TABLE_COUNT).fill(0));
    emptyAdapter.dispose();
  } finally {
    adapter.dispose();
  }
});

test('M781 export-call errors stay typed/fail-closed with the same message and details', () => {
  const mock = makeMock();
  mock.state.overrides.sideRowCountThrow = 5;
  let throwSideLen = false;
  const originalSideLen = mock.exports.air_style_side_bytes_len;
  mock.exports.air_style_side_bytes_len = function wrappedSideLen(handle) {
    if (throwSideLen) throw new Error('side boom');
    return originalSideLen.call(this, handle);
  };
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  try {
    assert.throws(
      () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
      (err) => {
        assert.ok(err instanceof StyleCoreAdapterError);
        assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED);
        assert.equal(err.details.exportName, 'air_style_side_row_count');
        assert.equal(err.details.operation, 'air_style_side_row_count');
        assert.ok(err.cause instanceof Error);
        assert.ok(err.message.startsWith('style core adapter: air_style_side_row_count() threw:'));
        return true;
      },
    );
    mock.state.overrides.sideRowCountThrow = undefined;
    throwSideLen = true;
    assert.throws(
      () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
      (err) => err.code === STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED
        && err.details.exportName === 'air_style_side_bytes_len',
    );
    throwSideLen = false;
    mock.state.overrides.nodeCountReturn = 1.5;
    assert.throws(
      () => adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES }),
      (err) => err.code === STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION
        && err.details.exportName === 'air_style_node_count'
        && /non-integer value 1\.5/.test(err.message),
    );
  } finally {
    adapter.dispose();
  }
});

test('M781 resolve() hot path avoids per-call argument arrays and readProp wrappers', () => {
  const source = readFileSync(
    new URL('../../src/air-style/style-core-adapter.mjs', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(!source.includes('.apply('), 'export calls must not route through apply(name, args)');
  assert.ok(!source.includes('invokeU32('), 'invokeU32 arg-array wrapper must stay retired');
  assert.ok(!source.includes('[handle]'), 'no per-call [handle] argument arrays');
  assert.ok(!source.includes('[handle, kind]'), 'no per-call [handle, kind] argument arrays');
  assert.ok(!source.includes('function readProp(memory'), 'memory buffer read must not allocate a readProp wrapper');
  const cmbStart = source.indexOf('function currentMemoryBuffer(memory)');
  const cmbEnd = source.indexOf('\n}\n', cmbStart);
  assert.ok(cmbStart >= 0, 'currentMemoryBuffer helper present');
  assert.ok(!source.slice(cmbStart, cmbEnd).includes('readProp'), 'currentMemoryBuffer must read memory.buffer directly');
  assert.ok(source.includes('callU32_0('), 'fixed-arity export call helpers present');
  assert.ok(source.includes('callU32_3('), '3-arg fixed-arity export call helper present');

  const mock = makeMock({ nodeCount: 3, errors: [0, 0, 0] });
  const observed = [];
  for (const name of STYLE_CORE_FUNCTION_EXPORTS) {
    const fn = mock.exports[name];
    mock.exports[name] = function observedExport() {
      observed.push({ name, self: this, argc: arguments.length, a0: arguments[0], a1: arguments[1], a2: arguments[2] });
      return fn.apply(this, arguments);
    };
  }
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  try {
    const out = adapter.resolve({ rules: APR1_BYTES, tree: TREE_BYTES });
    assert.equal(out.ok, true);
    assert.equal(out.nodeCount, 3);
    const byName = new Map();
    for (const entry of observed) {
      assert.equal(entry.self, mock.exports, `${entry.name} called with the exports object as this`);
      if (!byName.has(entry.name)) byName.set(entry.name, entry);
    }
    assert.equal(byName.get('air_style_input_ensure').argc, 1);
    assert.equal(byName.get('air_style_input_ensure').a0, APR1_BYTES.length);
    assert.equal(byName.get('air_style_input_ptr').argc, 0);
    assert.equal(byName.get('air_style_register_rules').argc, 3);
    assert.equal(byName.get('air_style_register_rules').a0, 1);
    assert.equal(byName.get('air_style_register_rules').a1, INPUT_PTR);
    assert.equal(byName.get('air_style_register_rules').a2, APR1_BYTES.length);
    assert.equal(byName.get('air_style_set_tree').argc, 3);
    assert.equal(byName.get('air_style_set_tree').a2, TREE_BYTES.length);
    assert.equal(byName.get('air_style_resolve').argc, 1);
    assert.equal(byName.get('air_style_node_count').argc, 1);
    assert.equal(byName.get('air_style_recomputed_count').argc, 1);
    assert.equal(byName.get('air_style_styles_ptr').argc, 1);
    assert.equal(byName.get('air_style_errors_ptr').argc, 1);
    assert.equal(byName.get('air_style_side_bytes_ptr').argc, 1);
    assert.equal(byName.get('air_style_side_bytes_len').argc, 1);
    const rowCountCalls = observed.filter((entry) => entry.name === 'air_style_side_row_count');
    assert.equal(rowCountCalls.length, STYLE_CORE_SIDE_TABLE_COUNT);
    for (let kind = 0; kind < STYLE_CORE_SIDE_TABLE_COUNT; kind += 1) {
      assert.equal(rowCountCalls[kind].argc, 2);
      assert.equal(rowCountCalls[kind].a0, 1);
      assert.equal(rowCountCalls[kind].a1, kind);
    }
    assert.equal(byName.get('air_style_session_new').argc, 0);
    assert.equal(byName.get('air_style_session_free').argc, 1);
  } finally {
    adapter.dispose();
  }
});

test('M781 session.dispose() cleans session state and throws typed EXPORT_CALL_FAILED when session_free throws', () => {
  const mock = makeMock({ nodeCount: 1 });
  const rootCause = new Error('session_free boom');
  mock.exports.air_style_session_free = () => { throw rootCause; };
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const session = adapter.createSession();
  assert.throws(
    () => session.dispose(),
    (err) => err instanceof StyleCoreAdapterError
      && err.code === STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED
      && err.cause === rootCause
      && err.exportName === 'air_style_session_free',
  );
  assert.equal(session.disposed, true);
  assert.equal(session.handle, 0);
  assert.equal(adapter.stats().live, 0);
  assert.equal(session.dispose(), false);
  assert.equal(adapter.dispose(), true);
});

test('M781 adapter.dispose({ force: true }) marks adapter disposed and throws typed error when session_free throws', () => {
  const mock = makeMock({ nodeCount: 1 });
  const rootCause = new Error('forced session_free boom');
  mock.exports.air_style_session_free = () => { throw rootCause; };
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  const session = adapter.createSession();
  assert.throws(
    () => adapter.dispose({ force: true }),
    (err) => err instanceof StyleCoreAdapterError
      && err.code === STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED
      && err.operation === 'dispose'
      && err.cause instanceof StyleCoreAdapterError
      && err.cause.cause === rootCause,
  );
  assert.equal(adapter.disposed, true);
  assert.equal(session.disposed, true);
  assert.equal(adapter.stats().live, 0);
  assert.equal(adapter.dispose(), false);
});

test('M781 throwing property getters and byte-getter traps fail closed with preserved cause', () => {
  const cause = new Error('rules getter boom');
  assert.throws(
    () => createStyleCoreAdapter({ get exports() { throw cause; } }),
    (err) => err instanceof StyleCoreAdapterError
      && err.code === STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && err.cause === cause,
  );

  const mock = makeMock({ nodeCount: 1 });
  const adapter = createStyleCoreAdapter({ exports: mock.exports, memory: mock.memory });
  try {
    assert.throws(
      () => adapter.resolve({ get rules() { throw cause; }, tree: TREE_BYTES }),
      (err) => err instanceof StyleCoreAdapterError
        && err.code === STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
        && err.key === 'rules'
        && err.cause === cause,
    );
    const revocable = Proxy.revocable(new Uint8Array(4), {});
    revocable.revoke();
    assert.throws(() => adapter.resolve(revocable.proxy, TREE_BYTES));
    assert.equal(adapter.stats().live, 0);
  } finally {
    adapter.dispose();
  }
});
