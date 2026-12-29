/**
 * M212: style kernel inputs are decoded zero-copy from slices borrowed out of
 * the shared `audit-arena` Style slot. Raw input pointers are validated
 * fail-closed against the live slot window (out-of-slot / null / oversized /
 * stale relocation -> status 11, in-window misaligned -> status 12) while
 * valid staged inputs stay byte-identical and failed inputs leave the previous
 * session state untouched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree } from './tree-encode.mjs';
import { instantiateKernel, runKernel } from './wasm.mjs';

const STATUS_OK = 0;
const STATUS_BAD_HANDLE = 10;
const STATUS_OUT_OF_BOUNDS = 11;
const STATUS_INPUT_MISALIGNED = 12;
const TREE_ERROR_TRUNCATED = 103;
const SLOT_ALIGN = 64;
const INPUT_ALIGN = 4;
const VIEWPORT = { width: 1000, height: 800 };

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function greenRules() {
  return rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00', width: '10px' } }]);
}

function redRules() {
  return rulesToApr1([{ selector: '.ok', declarations: { color: '#ff0000', width: '10px' } }]);
}

function singleNodeTree() {
  return encodeTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT });
}

/** Stage `bytes` in the shared Style slot and write them at `offset`. */
function stageBytes(ex, bytes, offset = 0) {
  const base = ex.air_style_input_ensure(bytes.length + offset) >>> 0;
  assert.notEqual(base, 0, 'air_style_input_ensure returned 0');
  assert.equal(base % SLOT_ALIGN, 0, 'Style slot base is 64-byte aligned');
  if (bytes.length > 0) {
    new Uint8Array(ex.memory.buffer, base + offset, bytes.length).set(bytes);
  }
  return { base, ptr: (base + offset) >>> 0 };
}

function readSession(ex, handle) {
  const nodeCount = ex.air_style_node_count(handle) >>> 0;
  const records = [];
  const stylesPtr = ex.air_style_styles_ptr(handle) >>> 0;
  if (nodeCount > 0 && stylesPtr !== 0) {
    const flat = new Uint32Array(ex.memory.buffer, stylesPtr, nodeCount * 128);
    for (let i = 0; i < nodeCount; i += 1) records.push(flat.slice(i * 128, (i + 1) * 128));
  }
  const errors = [];
  const errorsPtr = ex.air_style_errors_ptr(handle) >>> 0;
  if (nodeCount > 0 && errorsPtr !== 0) {
    const view = new Uint32Array(ex.memory.buffer, errorsPtr, nodeCount);
    for (let i = 0; i < nodeCount; i += 1) errors.push(view[i]);
  }
  const sidePtr = ex.air_style_side_bytes_ptr(handle) >>> 0;
  const sideLen = ex.air_style_side_bytes_len(handle) >>> 0;
  const sideBytes =
    sidePtr !== 0 && sideLen > 0
      ? new Uint8Array(ex.memory.buffer, sidePtr, sideLen).slice()
      : new Uint8Array(0);
  return { nodeCount, records, errors, sideBytes, stylesPtr, errorsPtr };
}

function sessionSnapshot(ex, handle) {
  const out = readSession(ex, handle);
  return { nodeCount: out.nodeCount, records: out.records, errors: out.errors, sideBytes: out.sideBytes };
}

test('M212 arena-borrowed inputs resolve identically and are independent of later slot writes', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const rules = greenRules();
  const tree = singleNodeTree();

  // Baseline through the public runKernel helper (stages through the same
  // Style slot).
  const baseline = await runKernel(rules, tree);
  assert.equal(baseline.rulesStatus, 0);
  assert.equal(baseline.treeStatus, 0);
  assert.equal(baseline.status, 0);
  assert.equal(baseline.records[1][94], 0x3f800000, 'color #00ff00 -> G channel 1.0');

  const session = ex.air_style_session_new();
  assert.notEqual(session, 0);
  try {
    const rulesStage = stageBytes(ex, rules);
    assert.equal(ex.air_style_input_ptr(), rulesStage.base);
    assert.equal(ex.air_style_register_rules(session, rulesStage.ptr, rules.length), STATUS_OK);
    // register/set_tree borrow the slot slice only; the staging base stays put.
    assert.equal(ex.air_style_input_ptr(), rulesStage.base);

    const treeStage = stageBytes(ex, tree);
    assert.equal(ex.air_style_set_tree(session, treeStage.ptr, tree.length), STATUS_OK);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);

    const out = readSession(ex, session);
    assert.equal(out.nodeCount, baseline.nodeCount);
    assert.deepEqual(out.errors, baseline.errors);
    assert.deepEqual(out.records, baseline.records);
    assert.deepEqual(out.sideBytes, baseline.sideBytes);

    // Overwriting the slot bytes after registration does not affect the
    // resolved session: the input blob is never aliased across calls.
    const zeros = new Uint8Array(tree.length).fill(0);
    const overwrite = stageBytes(ex, zeros);
    assert.equal(overwrite.base % SLOT_ALIGN, 0);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    assert.deepEqual(sessionSnapshot(ex, session), {
      nodeCount: baseline.nodeCount,
      records: baseline.records,
      errors: baseline.errors,
      sideBytes: baseline.sideBytes,
    });
  } finally {
    ex.air_style_session_free(session);
  }
});

test('M212 out-of-slot pointers fail closed with status 11 and leave session state untouched', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const rules = greenRules();
  const tree = singleNodeTree();
  const session = ex.air_style_session_new();
  try {
    const rulesStage = stageBytes(ex, rules);
    assert.equal(ex.air_style_register_rules(session, rulesStage.ptr, rules.length), STATUS_OK);
    const treeStage = stageBytes(ex, tree);
    assert.equal(ex.air_style_set_tree(session, treeStage.ptr, tree.length), STATUS_OK);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    const before = sessionSnapshot(ex, session);
    const live = readSession(ex, session);

    const memBytes = ex.memory.buffer.byteLength;
    const slotBase = ex.air_style_input_ptr() >>> 0;
    const outOfSlot = [
      ['heap records pointer', live.stylesPtr],
      ['heap errors pointer', live.errorsPtr],
      ['null pointer', 0],
      ['pointer below Style slot', (slotBase - 4) >>> 0],
      ['pointer beyond wasm memory', (memBytes + 16) >>> 0],
      ['memory end', memBytes >>> 0],
    ];
    for (const [label, ptr] of outOfSlot) {
      assert.equal(
        ex.air_style_register_rules(session, ptr, 8),
        STATUS_OUT_OF_BOUNDS,
        `register_rules ${label} -> 11`,
      );
      assert.equal(
        ex.air_style_set_tree(session, ptr, 8),
        STATUS_OUT_OF_BOUNDS,
        `set_tree ${label} -> 11`,
      );
    }
    // Unsigned 32-bit overflow spans are rejected as out-of-bounds too.
    assert.equal(ex.air_style_register_rules(session, 0xfffffff0, 64), STATUS_OUT_OF_BOUNDS);
    assert.equal(ex.air_style_set_tree(session, 0xffffffff, 2), STATUS_OUT_OF_BOUNDS);

    // Atomicity: previous rules/tree/output stay untouched.
    assert.deepEqual(sessionSnapshot(ex, session), before);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    assert.deepEqual(sessionSnapshot(ex, session), before);
  } finally {
    ex.air_style_session_free(session);
  }
});

test('M212 misaligned in-window pointers report status 12; 4-byte aligned offsets are accepted', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const rules = greenRules();
  const tree = singleNodeTree();
  const session = ex.air_style_session_new();
  try {
    const stage = stageBytes(ex, rules);
    assert.equal(ex.air_style_register_rules(session, stage.ptr, rules.length), STATUS_OK);
    const treeStage = stageBytes(ex, tree);
    assert.equal(ex.air_style_set_tree(session, treeStage.ptr, tree.length), STATUS_OK);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    const before = sessionSnapshot(ex, session);

    // Valid blob placed at misaligned in-window offsets 1..3: must be rejected
    // specifically as misaligned (status 12), not as a decode error.
    for (const offset of [1, 2, 3]) {
      const misRules = stageBytes(ex, rules, offset);
      assert.equal(misRules.ptr % INPUT_ALIGN !== 0, true);
      assert.equal(
        ex.air_style_register_rules(session, misRules.ptr, rules.length),
        STATUS_INPUT_MISALIGNED,
        `register_rules offset ${offset} -> 12`,
      );
      const misTree = stageBytes(ex, tree, offset);
      assert.equal(
        ex.air_style_set_tree(session, misTree.ptr, tree.length),
        STATUS_INPUT_MISALIGNED,
        `set_tree offset ${offset} -> 12`,
      );
    }
    assert.deepEqual(sessionSnapshot(ex, session), before, 'misaligned rejections are atomic');

    // A 4-byte aligned in-window offset is accepted.
    const alignedRules = stageBytes(ex, rules, INPUT_ALIGN);
    assert.equal(alignedRules.ptr % INPUT_ALIGN, 0);
    assert.equal(ex.air_style_register_rules(session, alignedRules.ptr, rules.length), STATUS_OK);
    const alignedTree = stageBytes(ex, tree, INPUT_ALIGN);
    assert.equal(ex.air_style_set_tree(session, alignedTree.ptr, tree.length), STATUS_OK);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    assert.deepEqual(sessionSnapshot(ex, session), before);
  } finally {
    ex.air_style_session_free(session);
  }
});

test('M212 oversized and truncated inputs fail closed atomically', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const rules = greenRules();
  const tree = singleNodeTree();
  const session = ex.air_style_session_new();
  try {
    const rulesStage = stageBytes(ex, rules);
    assert.equal(ex.air_style_register_rules(session, rulesStage.ptr, rules.length), STATUS_OK);
    const treeStage = stageBytes(ex, tree);
    assert.equal(ex.air_style_set_tree(session, treeStage.ptr, tree.length), STATUS_OK);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    const before = sessionSnapshot(ex, session);

    // Oversized spans: past the 64 MiB arena cap / slot capacity.
    const big = stageBytes(ex, rules);
    assert.equal(ex.air_style_register_rules(session, big.base, 0xffffffff), STATUS_OUT_OF_BOUNDS);
    assert.equal(
      ex.air_style_register_rules(session, big.base, 10 * 1024 * 1024),
      STATUS_OUT_OF_BOUNDS,
    );
    assert.equal(
      ex.air_style_set_tree(session, big.base, 10 * 1024 * 1024),
      STATUS_OUT_OF_BOUNDS,
    );

    // Truncated blobs inside the live slot reach the decoders and fail with
    // their typed errors (APR1 1 = truncated, AST1 103 = truncated tree).
    const truncatedRules = rules.subarray(0, rules.length - 1);
    const truncRulesStage = stageBytes(ex, truncatedRules);
    assert.equal(
      ex.air_style_register_rules(session, truncRulesStage.ptr, truncatedRules.length),
      1,
      'truncated APR1 in-window -> decoder status 1',
    );
    const truncatedTree = tree.subarray(0, tree.length - 1);
    const truncTreeStage = stageBytes(ex, truncatedTree);
    assert.equal(
      ex.air_style_set_tree(session, truncTreeStage.ptr, truncatedTree.length),
      TREE_ERROR_TRUNCATED,
      'truncated AST1 in-window -> decoder status 103',
    );

    // Atomicity: the previous resolved state is intact.
    assert.deepEqual(sessionSnapshot(ex, session), before);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    assert.deepEqual(sessionSnapshot(ex, session), before);
  } finally {
    ex.air_style_session_free(session);
  }
});

test('M212 stale pointers after Style slot relocation fail closed; the relocated slot works', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const rules = greenRules();
  const tree = singleNodeTree();
  const session = ex.air_style_session_new();
  try {
    const first = stageBytes(ex, rules);
    assert.equal(ex.air_style_register_rules(session, first.ptr, rules.length), STATUS_OK);

    // Grow the Style slot: the arena reallocates and moves the slot base.
    const grownBase = ex.air_style_input_ensure(1 << 20) >>> 0;
    assert.notEqual(grownBase, 0);
    assert.equal(grownBase, ex.air_style_input_ptr());
    assert.notEqual(grownBase, first.base, 'relocation must move the Style slot base');

    // Pre-relocation pointers are stale and rejected as out-of-bounds.
    assert.equal(
      ex.air_style_register_rules(session, first.ptr, rules.length),
      STATUS_OUT_OF_BOUNDS,
      'stale rules pointer -> 11',
    );
    assert.equal(
      ex.air_style_set_tree(session, first.ptr, tree.length),
      STATUS_OUT_OF_BOUNDS,
      'stale set_tree pointer -> 11',
    );

    // The relocated slot still accepts fresh staged inputs end-to-end.
    new Uint8Array(ex.memory.buffer, grownBase, rules.length).set(rules);
    assert.equal(ex.air_style_register_rules(session, grownBase, rules.length), STATUS_OK);
    const treeStage = stageBytes(ex, tree);
    assert.equal(ex.air_style_set_tree(session, treeStage.ptr, tree.length), STATUS_OK);
    assert.equal(ex.air_style_resolve(session), STATUS_OK);
    const out = readSession(ex, session);
    assert.equal(out.records[1][94], 0x3f800000, 'relocated slot resolves the green rule');
    assert.deepEqual(out.errors, [0, 0]);
  } finally {
    ex.air_style_session_free(session);
  }
});

test('M212 zero-length inputs stay accepted at any pointer and bad handle is reported first', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const rules = redRules();
  const stage = stageBytes(ex, rules);
  const memBytes = ex.memory.buffer.byteLength;
  const session = ex.air_style_session_new();
  try {
    // Bad handle precedes pointer validation.
    assert.equal(ex.air_style_register_rules(0, 0, 8), STATUS_BAD_HANDLE);
    assert.equal(ex.air_style_set_tree(0, stage.ptr, rules.length), STATUS_BAD_HANDLE);
    assert.equal(ex.air_style_register_rules(0, stage.ptr, rules.length), STATUS_BAD_HANDLE);

    // len == 0 never dereferences ptr: any pointer (null, out-of-window,
    // misaligned, u32::MAX) decodes as an empty blob.
    for (const ptr of [0, 1, stage.base + 1, memBytes + 16, 0xffffffff]) {
      assert.equal(ex.air_style_register_rules(session, ptr >>> 0, 0), 1, 'empty APR1 -> 1');
      assert.equal(ex.air_style_set_tree(session, ptr >>> 0, 0), 103, 'empty AST1 -> 103');
    }
    assert.equal(ex.air_style_resolve(session), 20, 'resolve still reports rules not set');
  } finally {
    ex.air_style_session_free(session);
  }
});
