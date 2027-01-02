import test from 'node:test';
import assert from 'node:assert/strict';

import * as currentPublic from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  ANIM_KERNEL_CAPABILITY,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_STYLE_STRIDE_WORDS,
  AnimKernelAdapterError,
  isAnimKernelAdapterError,
  packStyleRows,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

function makeRow(seed) {
  const row = new Uint32Array(128);
  for (let w = 0; w < 128; w += 1) row[w] = (seed * 2654435761 + w * 40503) >>> 0;
  row[0] = seed >>> 0;
  return row;
}

function toPlainRow(row) {
  return Array.from(row, (v, i) => (i % 7 === 0 ? -v : v));
}

function expectedWordsFromRows(rows) {
  const out = [];
  for (const row of rows) {
    for (let w = 0; w < row.length; w += 1) out.push(row[w] >>> 0);
  }
  return out;
}

function captureRun(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return {
      ok: false,
      error,
      code: error && error.code,
      message: error && error.message,
      name: error && error.name,
      index: error && error.index,
      status: error && error.status,
      statusName: error && error.statusName,
      label: error && error.label,
    };
  }
}

function createRecordingAdapter() {
  const memory = new WebAssembly.Memory({ initial: 64 });
  const state = {
    nextHandle: 100,
    allocPtr: 1024,
    ensureCalls: [],
    sampleCalls: [],
    nextSampleStatus: 0,
    sessions: new Map(),
  };
  const exportsObj = {
    memory,
    air_core_abi_version: () => 5,
    air_core_capabilities: () => ANIM_KERNEL_CAPABILITY,
    air_anim_abi_version: () => 1,
    air_anim_session_new: () => {
      const handle = state.nextHandle++;
      state.sessions.set(handle, { outPtr: 0x200000 + (handle - 100) * 0x20000, outCount: 0 });
      return handle;
    },
    air_anim_session_free: () => 0,
    air_anim_input_ensure: (bytes) => {
      const base = state.allocPtr;
      state.allocPtr = (state.allocPtr + bytes + 1023) & ~1023;
      state.ensureCalls.push({ base, bytes });
      return base;
    },
    air_anim_set_side_tables: () => 0,
    air_anim_set_keyframes: () => 0,
    air_anim_sample: (handle, timeMs, stylesPtr, styleWords, nodesPtr, nodeWords, flags) => {
      if (flags === currentPublic.ANIM_KERNEL_SAMPLE_FLAGS.METADATA) return 2;
      const sess = state.sessions.get(handle);
      const stagedWords = styleWords > 0 ? Array.from(new Uint32Array(memory.buffer, stylesPtr, styleWords)) : [];
      const stagedNodes = nodeWords > 0 ? Array.from(new Uint32Array(memory.buffer, nodesPtr, nodeWords)) : [];
      state.sampleCalls.push({
        handle,
        timeMs,
        stylesPtr,
        styleWords,
        nodesPtr,
        nodeWords,
        flags,
        stagedWords,
        stagedNodes,
      });
      if (state.nextSampleStatus !== 0) {
        const s = state.nextSampleStatus;
        state.nextSampleStatus = 0;
        return s;
      }
      const nodeCount = nodeWords / 8;
      sess.outCount = nodeCount;
      if (nodeCount > 0) {
        const outView = new Uint32Array(memory.buffer, sess.outPtr, nodeCount * 128);
        outView.fill(0);
        for (let r = 0; r < nodeCount; r += 1) outView[r * 128] = r + 1;
      }
      return 0;
    },
    air_anim_styles_ptr: (handle) => state.sessions.get(handle).outPtr,
    air_anim_styles_count: (handle) => state.sessions.get(handle).outCount,
    air_anim_side_tables_ptr: () => 0,
    air_anim_side_tables_word_count: () => 0,
    air_anim_last_status: () => 0,
  };
  const adapter = currentPublic.createAnimKernelAdapter({
    exports: exportsObj,
    memory,
    capabilities: ANIM_KERNEL_CAPABILITY,
  });
  return { adapter, state };
}

const EXPECTED_PUBLIC_EXPORTS = [
  'ANIM_KERNEL_ABI_VERSION',
  'ANIM_KERNEL_ADAPTER_SCHEMA',
  'ANIM_KERNEL_ANIM_V2_PROBE_FLAGS',
  'ANIM_KERNEL_CAPABILITY',
  'ANIM_KERNEL_CONTEXT',
  'ANIM_KERNEL_CORE_ABI_VERSION',
  'ANIM_KERNEL_CORE_ABI_VERSION_V5',
  'ANIM_KERNEL_ERROR',
  'ANIM_KERNEL_KNOWN_CAPABILITIES',
  'ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI',
  'ANIM_KERNEL_KNOWN_CAPABILITIES_V5',
  'ANIM_KERNEL_METADATA',
  'ANIM_KERNEL_NAMESPACE',
  'ANIM_KERNEL_NODE_STRIDE_WORDS',
  'ANIM_KERNEL_OVERRIDE_BITS',
  'ANIM_KERNEL_OVERRIDE_MASK_KNOWN',
  'ANIM_KERNEL_REQUIRED_EXPORTS',
  'ANIM_KERNEL_SAMPLE_FLAGS',
  'ANIM_KERNEL_SAMPLE_FLAGS_ANIM_V2',
  'ANIM_KERNEL_SAMPLE_FLAGS_BASE',
  'ANIM_KERNEL_STATUS',
  'ANIM_KERNEL_STYLE_STRIDE_WORDS',
  'ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS',
  'ANIM_KERNEL_TRANSITION_KINDS',
  'ANIM_KERNEL_TRANSITION_MASK_KNOWN',
  'AnimKernelAdapterError',
  'buildAnimationsRowEntries',
  'createAnimKernelAdapter',
  'createAnimTransitionRegistry',
  'decodeAnimMetadataBlock',
  'decodeOutputSideTables',
  'decodeRowOverrides',
  'decodeSampleRowFields',
  'default',
  'encodeAnimContextTable',
  'encodeKey1Keyframes',
  'isAnimKernelAdapter',
  'isAnimKernelAdapterError',
  'keyframesFromLookup',
  'packNodeRows',
  'packStyleRows',
  'packUst1SideTables',
  'probeAnimV2Support',
  'pseudoCodeOf',
  'resolveAnimKernelAdapter',
  'validateAnimKernelCore',
];

test('M1060 public export surface is exact and writeStyleRowsInto stays module-private', () => {
  assert.deepEqual(Object.keys(currentPublic).sort(), EXPECTED_PUBLIC_EXPORTS);
  assert.equal(Object.prototype.hasOwnProperty.call(currentPublic, 'writeStyleRowsInto'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(currentPublic, '__writeStyleRowsIntoForTest'), false);
  assert.equal(typeof packStyleRows, 'function');
  assert.equal(packStyleRows.length, 1);
  assert.equal(ANIM_KERNEL_STYLE_STRIDE_WORDS, 128);
  assert.equal(ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS, 'ANIM_KERNEL_ADAPTER_INVALID_STYLE_ROWS');
});

test('M1060 packStyleRows packs concrete Uint32Array and plain rows word-for-word with u32 coercion and fresh copies', () => {
  assert.deepEqual(packStyleRows(undefined), new Uint32Array(0));
  assert.deepEqual(packStyleRows(null), new Uint32Array(0));
  assert.deepEqual(packStyleRows([]), new Uint32Array(0));

  const flat = makeRow(77);
  const flatCopy = packStyleRows(flat);
  assert.ok(flatCopy instanceof Uint32Array);
  assert.notEqual(flatCopy, flat, 'packStyleRows returns a slice copy, never the input buffer');
  assert.deepEqual(Array.from(flatCopy), Array.from(flat));
  flatCopy[0] = 0xdeadbeef;
  assert.equal(flat[0], 77, 'mutating packed output never mutates input row');

  const special = Array.from({ length: 128 }, (_, i) => (i === 0 ? -1 : i === 1 ? -3 : i * 5));
  const packedSpecial = packStyleRows([special]);
  assert.equal(packedSpecial.length, 128);
  assert.equal(packedSpecial[0], 0xffffffff);
  assert.equal(packedSpecial[1], 0xfffffffd);
  assert.equal(packedSpecial[2], 10);
  assert.equal(packedSpecial[127], 635);

  const mixed = [makeRow(11), toPlainRow(makeRow(22)), makeRow(33)];
  const packedMixed = packStyleRows(mixed);
  assert.ok(packedMixed instanceof Uint32Array);
  assert.equal(packedMixed.length, 384);
  assert.deepEqual(Array.from(packedMixed), expectedWordsFromRows(mixed));
});

test('M1060 session.sample stages writeStyleRowsInto output into linear memory across row-count boundaries and scratch shrink', () => {
  const { adapter, state } = createRecordingAdapter();
  const session = adapter.createSession();
  const rows = [makeRow(1), toPlainRow(makeRow(2)), makeRow(3)];
  const nodeRows = [
    { nodeId: 7, parent: -1, childStart: 0, childCount: 2, styleRow: 0, pseudo: '::before' },
    { nodeId: 8, parent: 0, childStart: 2, childCount: 0, styleRow: 2, pseudo: '::after' },
    { nodeId: 9 },
  ];

  const res3 = session.sample({ timeMs: 16, flags: 0, styleRows: rows, nodeRows });
  assert.equal(res3.status, 0);
  assert.equal(res3.rows.length, 3);
  assert.deepEqual(res3.rows.map((r) => r[0]), [1, 2, 3], 'decoded rows come from staged output region');

  const last3 = state.sampleCalls[state.sampleCalls.length - 1];
  assert.equal(last3.styleWords, 384);
  assert.equal(last3.nodeWords, 24);
  assert.equal(last3.nodesPtr - last3.stylesPtr, 384 * 4, 'node words follow style words immediately');
  assert.deepEqual(last3.stagedWords, expectedWordsFromRows(rows));
  assert.deepEqual(last3.stagedNodes, [
    0xffffffff, 0, 2, 7, 0, 1, 0, 0,
    0, 2, 0, 8, 2, 2, 0, 0,
    0xffffffff, 0, 0, 9, 0, 0, 0, 0,
  ]);

  for (const [label, inputRows, expectedWords] of [
    ['one row after 3 rows (scratch shrink)', [makeRow(42)], expectedWordsFromRows([makeRow(42)])],
    ['empty array', [], []],
    ['undefined rows', undefined, []],
    ['flat Uint32Array two rows', (() => { const f = new Uint32Array(256); f.set(makeRow(5), 0); f.set(makeRow(6), 128); return f; })(), expectedWordsFromRows([makeRow(5), makeRow(6)])],
  ]) {
    const r = session.sample({ timeMs: 32, flags: 0, styleRows: inputRows, nodeRows: [] });
    assert.equal(r.status, 0, label);
    const call = state.sampleCalls[state.sampleCalls.length - 1];
    assert.equal(call.styleWords, expectedWords.length, `${label}: staged word count`);
    assert.deepEqual(call.stagedWords, expectedWords, `${label}: staged words exact`);
    if (expectedWords.length === 0) assert.equal(call.stylesPtr, 0, `${label}: zero-length styles uses null ptr`);
    else assert.ok(call.stylesPtr > 0, `${label}: non-empty styles staged at non-zero ptr`);
  }

  const sampleCountBeforeDispose = state.sampleCalls.length;
  session.dispose();
  const afterDispose = captureRun(() => session.sample({ timeMs: 1, flags: 0, styleRows: rows, nodeRows }));
  assert.equal(afterDispose.ok, false, 'disposed session must reject sample');
  assert.equal(afterDispose.code, ANIM_KERNEL_ERROR.DISPOSED);
  assert.equal(state.sampleCalls.length, sampleCountBeforeDispose, 'disposed sample never reaches kernel');
});

test('M1060 invalid rows at index 0/1/middle/last throw typed INVALID_STYLE_ROWS before any wasm staging or sample call', () => {
  const { adapter, state } = createRecordingAdapter();
  const session = adapter.createSession();
  const badValues = [
    null,
    undefined,
    42,
    'not-a-row',
    { length: 128 },
    new Float32Array(128),
    makeRow(5).slice(0, 127),
    [...makeRow(6), 0],
    new Uint32Array(127),
    new Uint32Array(129),
    Array.from({ length: 129 }, (_, w) => w),
  ];
  const positions = [0, 1, 2, 4];

  for (const pos of positions) {
    for (let b = 0; b < badValues.length; b += 1) {
      const rows = [makeRow(10), toPlainRow(makeRow(20)), makeRow(30), toPlainRow(makeRow(40)), makeRow(50)];
      rows[pos] = badValues[b];

      const ensureBefore = state.ensureCalls.length;
      const sampleBefore = state.sampleCalls.length;
      const res = captureRun(() => session.sample({ timeMs: 10, flags: 0, styleRows: rows, nodeRows: [] }));
      assert.equal(res.ok, false, `expected throw at pos ${pos} bad=${b}`);
      assert.ok(res.error instanceof AnimKernelAdapterError);
      assert.ok(isAnimKernelAdapterError(res.error));
      assert.equal(res.name, 'AnimKernelAdapterError');
      assert.equal(res.code, ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS);
      assert.equal(res.index, pos, `invalid row index ${pos} surfaced on error`);
      assert.ok(res.message.includes(`style row ${pos}`), `message identifies failing row ${pos}: ${res.message}`);
      assert.equal(state.ensureCalls.length, ensureBefore, 'invalid rows never call air_anim_input_ensure');
      assert.equal(state.sampleCalls.length, sampleBefore, 'invalid rows never call air_anim_sample');
    }
  }

  for (const [label, badTop] of [
    ['non-array top-level', 42],
    ['misaligned flat Uint32Array', new Uint32Array(130)],
    ['string top-level', 'nope'],
  ]) {
    const res = captureRun(() => session.sample({ timeMs: 10, flags: 0, styleRows: badTop, nodeRows: [] }));
    assert.equal(res.ok, false, label);
    assert.equal(res.code, ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS, label);
  }
});

test('mutation negative: invalid nodeRows fields and kernel status 6 fail closed with typed error codes and never fake a sample result', () => {
  const { adapter, state } = createRecordingAdapter();
  const session = adapter.createSession();

  const badNode = captureRun(() => session.sample({
    timeMs: 10,
    flags: 0,
    styleRows: [makeRow(9)],
    nodeRows: [{ nodeId: 'not-an-integer' }],
  }));
  assert.equal(badNode.ok, false);
  assert.equal(badNode.code, ANIM_KERNEL_ERROR.INVALID_TREE);
  assert.equal(badNode.label, 'node row 0 nodeId');
  assert.equal(state.sampleCalls.length, 0, 'invalid nodeRows never reach air_anim_sample');

  state.nextSampleStatus = 6;
  const statusFail = captureRun(() => session.sample({
    timeMs: 10,
    flags: 0,
    styleRows: [makeRow(9)],
    nodeRows: [],
  }));
  assert.equal(statusFail.ok, false);
  assert.equal(statusFail.code, ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS);
  assert.equal(statusFail.status, 6);
  assert.equal(statusFail.statusName, 'INVALID_STYLE_ROWS');
  assert.equal(statusFail.error.details.operation, 'sample');
  assert.equal(state.sampleCalls.length, 1, 'kernel sample was actually invoked once');

  const okAfter = session.sample({ timeMs: 12, flags: 0, styleRows: [makeRow(10)], nodeRows: [] });
  assert.equal(okAfter.status, 0, 'non-zero status failure is not sticky on next valid sample');
  session.dispose();
});
