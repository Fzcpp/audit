/**
 * HOTC09 directed test: anim-kernel sampler hotpath keeps per-frame packing and
 * output row slicing allocation-lean while preserving field-for-field output
 * and returning independent result objects/row buffers per sample.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CORE_ABI_VERSION_V5,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_NODE_STRIDE_WORDS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  packNodeRows,
  packStyleRows,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

const CORE_V5_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);

let cachedV5 = null;
function loadV5Core() {
  if (cachedV5 === null) cachedV5 = loadCoreWasm({ wasmBytes: readFileSync(CORE_V5_WASM_PATH), abi: CORE_ABI_VERSION_V5 });
  return cachedV5;
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  return new Uint32Array(buf)[0] >>> 0;
}

function makeStyleRow(opacity) {
  const row = new Uint32Array(128);
  row[75] = 1;
  row[76] = f32Bits(16);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[86] = 0;
  row[87] = 0;
  for (let i = 0; i < 4; i += 1) {
    row[93 + i] = f32Bits(i === 3 ? 1 : 0);
    row[97 + i] = f32Bits(i === 3 ? 1 : 0);
  }
  return row;
}

function emptySideTables() {
  const tables = createSideTables();
  tables.animations = [];
  tables.transforms = [];
  tables.shadows = [];
  return encodeUst1({ tables, strings: [], styleCount: 0 });
}

function wordSnapshot(row) {
  assert.ok(row instanceof Uint32Array);
  return Array.from(row);
}

test('packNodeRows: descriptor packing matches flat words and keeps exact validation messages', () => {
  const packed = packNodeRows([{ nodeId: 1, styleRow: 0, pseudo: '::before' }]);
  assert.equal(packed.length, ANIM_KERNEL_NODE_STRIDE_WORDS);
  assert.deepEqual(Array.from(packed), [0xffffffff, 0, 0, 1, 0, 1, 0, 0]);

  const full = packNodeRows([{
    parent: 2, childStart: 3, childCount: 4, nodeId: 5, styleRow: 6, pseudo: 2,
  }]);
  assert.deepEqual(Array.from(full), [2, 3, 4, 5, 6, 2, 0, 0]);

  const expectError = (nodes, code, message) => {
    assert.throws(
      () => packNodeRows(nodes),
      (error) => {
        assert.ok(error instanceof AnimKernelAdapterError, `expected adapter error, got ${error}`);
        assert.equal(error.code, code);
        assert.ok(error.message.includes(message), `message ${JSON.stringify(error.message)} should include ${JSON.stringify(message)}`);
        return true;
      },
    );
  };
  expectError([{ parent: 1.5 }], ANIM_KERNEL_ERROR.INVALID_TREE, 'node row 0 parent must be an i32 integer, got number 1.5');
  expectError([{ childStart: -1 }], ANIM_KERNEL_ERROR.INVALID_TREE, 'node row 0 childStart must be a u32 integer, got number -1');
  expectError([{ childCount: 2 ** 32 }], ANIM_KERNEL_ERROR.INVALID_TREE, 'node row 0 childCount must be a u32 integer');
  expectError([{ nodeId: 0.25 }], ANIM_KERNEL_ERROR.INVALID_TREE, 'node row 0 nodeId must be an i32 integer, got number 0.25');
  expectError([{ styleRow: 'x' }], ANIM_KERNEL_ERROR.INVALID_TREE, 'node row 0 styleRow must be a u32 integer, got string');
  expectError([{}, { parent: 1.5 }], ANIM_KERNEL_ERROR.INVALID_TREE, 'node row 1 parent must be an i32 integer');
});

test('sample: two row tables keep per-row offsets and independent result objects/buffers across frames', () => {
  const core = loadV5Core();
  const adapter = createAnimKernelAdapter({ core });
  const rowA = makeStyleRow(0.25);
  const rowB = makeStyleRow(0.75);
  const nodeRows = [{ nodeId: 1, styleRow: 0 }, { nodeId: 2, styleRow: 1 }];

  const ust1 = emptySideTables();
  const first = adapter.sampleOnce({ ust1, timeMs: 0, styleRows: [rowA, rowB], nodeRows, flags: 1 });
  assert.equal(first.status, 0);
  assert.equal(first.rows.length, 2);
  assert.ok(first.rows[0] instanceof Uint32Array && first.rows[0].length === 128);
  assert.ok(first.rows[1] instanceof Uint32Array && first.rows[1].length === 128);
  assert.notEqual(first.rows[0], first.rows[1], 'each sampled row is its own buffer');
  assert.equal(first.rows[0][84], f32Bits(0.25), 'row 0 keeps style row 0 fields');
  assert.equal(first.rows[1][84], f32Bits(0.75), 'row 1 keeps style row 1 fields');

  // Input packing is unchanged: flat style rows carry the same words the
  // sampler received per node row.
  const flat = packStyleRows([rowA, rowB]);
  assert.equal(flat.length, 2 * 128);

  const second = adapter.sampleOnce({ ust1, timeMs: 0, styleRows: [rowA, rowB], nodeRows, flags: 1 });
  assert.notEqual(second, first, 'each sample returns a fresh result object');
  assert.notEqual(second.rows, first.rows, 'each sample returns a fresh rows array');
  assert.notEqual(second.rows[0], first.rows[0], 'each sample returns fresh row buffers');
  assert.notEqual(second.rows[1], first.rows[1], 'each sample returns fresh row buffers');
  assert.deepEqual(wordSnapshot(second.rows[0]), wordSnapshot(first.rows[0]));
  assert.deepEqual(wordSnapshot(second.rows[1]), wordSnapshot(first.rows[1]));

  // Mutating a returned row must not leak into the next frame or the sibling.
  const firstRowBefore = wordSnapshot(first.rows[0]);
  const firstRow1Before = wordSnapshot(first.rows[1]);
  second.rows[0][84] = 0xdeadbeef;
  second.rows[0][0] = 0x12345678;
  const third = adapter.sampleOnce({ ust1, timeMs: 0, styleRows: [rowA, rowB], nodeRows, flags: 1 });
  assert.deepEqual(wordSnapshot(third.rows[0]), firstRowBefore, 'mutated prior result does not poison the next sample');
  assert.deepEqual(wordSnapshot(third.rows[1]), firstRow1Before);
  assert.deepEqual(wordSnapshot(first.rows[0]), firstRowBefore, 'earlier sample result is not overwritten by later frames');
  assert.deepEqual(wordSnapshot(first.rows[1]), firstRow1Before);
});

test('sample: reused session keeps per-call row isolation and empty row tables stay empty', () => {
  const core = loadV5Core();
  const adapter = createAnimKernelAdapter({ core });
  const session = adapter.createSession();
  try {
    session.setSideTables(emptySideTables());
    const row = makeStyleRow(0.5);
    const a = session.sample({ timeMs: 100, styleRows: [row], nodeRows: [{ nodeId: 7, styleRow: 0 }], flags: 1 });
    const aSnap = wordSnapshot(a.rows[0]);
    assert.equal(a.rows[0][84], f32Bits(0.5), 'single node row reads row 0 at offset 0');
    const b = session.sample({ timeMs: 200, styleRows: [row], nodeRows: [{ nodeId: 8, styleRow: 0 }], flags: 1 });
    assert.notEqual(a.rows[0], b.rows[0]);
    assert.deepEqual(wordSnapshot(a.rows[0]), aSnap, 'prior frame row kept intact after reuse');
    assert.deepEqual(wordSnapshot(b.rows[0]), aSnap);
    assert.equal(a.timeMs, 100);
    assert.equal(b.timeMs, 200);

    const empty = session.sample({ timeMs: 0, styleRows: [], nodeRows: [], flags: 1 });
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.sideTablesWords.length, 0);
  } finally {
    session.dispose();
  }
});
