import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  ITEM_OFF,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  REPO_ROOT,
  WASM_PATH,
  f32Bits,
  stylePair,
} from './helpers.mjs';

const STATUS_OK = 0;
const STATUS_INVALID_HANDLE = 1;
const STATUS_PROTOCOL_ERROR = 2;

const ADDED_V3_EXPORTS = [
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
];

const ABI_V3_WASM_PATH = process.env.AUDIT_RENDER_ABI_V3_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v3', 'audit_render_plan_kernel.wasm');

function makeNode(parent, childStart, childCount, nodeId, styleRow, rect) {
  const row = new Uint32Array(NODE_STRIDE_U32);
  row[0] = parent >>> 0;
  row[1] = childStart;
  row[2] = childCount;
  row[3] = nodeId;
  row[4] = styleRow;
  row[5] = 0xffffffff;
  row[6] = 0;
  row[7] = 1;
  [rect[0], rect[1], rect[2], rect[3]].forEach((v, i) => {
    row[8 + i] = f32Bits(v);
  });
  return row;
}

// Stage several tables in one Render slot region (each ensure_capacity call
// resets the slot cursor to the slot base, so inputs of one call are laid out
// contiguously).
function stageMany(e, tables) {
  const totalWords = tables.reduce((sum, words) => sum + words.length, 0);
  const ptr = e.air_render_input_ensure_capacity(totalWords * 4);
  assert.notEqual(ptr, 0);
  const view = new Uint32Array(e.memory.buffer, ptr, totalWords);
  const ptrs = [];
  let offset = 0;
  for (const words of tables) {
    if (words.length > 0) {
      view.set(words, offset);
      ptrs.push(ptr + offset * 4);
    } else {
      ptrs.push(0);
    }
    offset += words.length;
  }
  return ptrs;
}

function readProtocolError(e, handle) {
  const length = e.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = e.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(e.memory.buffer, ptr, length));
}

function itemSnapshot(e, handle) {
  const count = e.air_render_item_count(handle);
  if (count === 0) return { count: 0, items: [] };
  const ptr = e.air_render_items_ptr(handle);
  const items = new Float32Array(
    e.memory.buffer,
    ptr,
    count * ITEM_STRIDE_FLOATS,
  ).slice();
  return { count, items: Array.from(items) };
}

test('committed feature-off dist stays at 46 exports / 43 functions (no abi-v3 exports)', () => {
  const bytes = readFileSync(WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  const exportsList = WebAssembly.Module.exports(module);
  const funcs = exportsList.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  assert.equal(imports.length, 0);
  assert.equal(exportsList.length, 46);
  assert.equal(funcs.length, 43);
  for (const added of ADDED_V3_EXPORTS) {
    assert.ok(!funcs.includes(added), `feature-off dist must not export ${added}`);
  }
  const instance = new WebAssembly.Instance(module, {});
  assert.equal(instance.exports.air_render_abi_version(), 3);
});

test(
  'abi-v3 wasm: 55 functions / 58 exports, handoff negatives fail closed, rev1 style rows accepted',
  {
    skip: existsSync(ABI_V3_WASM_PATH)
      ? false
      : `abi-v3 wasm not built at ${ABI_V3_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v3/audit_render_plan_kernel.wasm)`,
  },
  () => {
    const module = new WebAssembly.Module(readFileSync(ABI_V3_WASM_PATH));
    const imports = WebAssembly.Module.imports(module);
    const exportsList = WebAssembly.Module.exports(module);
    const funcs = exportsList.filter((e) => e.kind === 'function').map((e) => e.name).sort();
    assert.equal(imports.length, 0);
    assert.equal(exportsList.length, 58);
    assert.equal(funcs.length, 55);
    for (const added of ADDED_V3_EXPORTS) {
      assert.ok(funcs.includes(added), `abi-v3 artifact must export ${added}`);
    }
    const e = new WebAssembly.Instance(module, {}).exports;
    assert.equal(e.air_render_abi_version(), 3);

    // --- Staged scene: root + 2 children (child 3 z-index -5 paints first). ---
    const nodes = new Uint32Array([
      ...makeNode(-1, 0, 2, 1, 0, [0, 0, 200, 100]),
      ...makeNode(0, 0, 0, 2, 1, [10, 10, 20, 20]),
      ...makeNode(0, 0, 0, 3, 2, [40, 10, 20, 20]),
    ]);
    const children = new Uint32Array([1, 2]);
    const rootStyle = Array.from(stylePair({ bgColor: [0.5, 0.5, 0.5, 1] }).row);
    const childStyle = Array.from(stylePair({ bgColor: [1, 0, 0, 1], zIndex: 0 }).row);
    const childStyleNeg = Array.from(stylePair({ bgColor: [0, 1, 0, 1], zIndex: -5 }).row);
    const rev0Styles = new Uint32Array([...rootStyle, ...childStyle, ...childStyleNeg]);

    const makeSession = () => {
      const handle = e.air_render_session_new();
      assert.notEqual(handle, 0);
      assert.equal(e.air_render_set_viewport(handle, 300, 200, 1, 0, 0), STATUS_OK);
      const [nodesPtr, childrenPtr] = stageMany(e, [nodes, children]);
      assert.equal(
        e.air_render_set_tree(handle, nodesPtr, nodes.length, childrenPtr, children.length),
        STATUS_OK,
      );
      return handle;
    };
    const stageStyles = (handle, styles) => {
      const [stylesPtr] = stageMany(e, [styles]);
      assert.equal(e.air_render_set_styles(handle, stylesPtr, styles.length), STATUS_OK);
    };

    const handle = makeSession();
    stageStyles(handle, rev0Styles);
    assert.equal(e.air_render_build(handle), STATUS_OK);
    const baseline = itemSnapshot(e, handle);
    assert.equal(baseline.count, 3);
    const nodeOrder = baseline.items
      .filter((_, i) => i % ITEM_STRIDE_FLOATS === ITEM_OFF.NODE_ID)
      .map((v) => Math.trunc(v));
    assert.deepEqual(nodeOrder, [1, 3, 2]);
    assert.equal(readProtocolError(e, handle), '');
    assert.equal(e.air_render_last_status(handle), STATUS_OK);

    // --- Handoff segment negatives: no publish export exists in the
    // standalone render kernel, so every segment id fails closed without
    // touching staged inputs, outputs or last_status. ---
    const expectHandoffFail = (call, label) => {
      assert.equal(call(), STATUS_PROTOCOL_ERROR, label);
      assert.equal(readProtocolError(e, handle), 'handoff-invalid-id', label);
      assert.equal(e.air_render_last_status(handle), STATUS_OK, label);
      assert.deepEqual(itemSnapshot(e, handle), baseline, `${label}: outputs changed`);
    };
    expectHandoffFail(() => e.air_render_set_styles_from_segment(handle, 0), 'styles id 0');
    expectHandoffFail(() => e.air_render_set_styles_from_segment(handle, 123), 'styles unknown');
    expectHandoffFail(() => e.air_render_set_side_tables_from_segment(handle, 0), 'side tables id 0');
    expectHandoffFail(() => e.air_render_set_side_tables_from_segment(handle, 123), 'side tables unknown');
    expectHandoffFail(() => e.air_render_set_tree_from_segments(handle, 0, 0), 'tree ids 0');
    expectHandoffFail(() => e.air_render_set_tree_from_segments(handle, 1, 2), 'tree unknown');

    // Invalid session handles return STATUS_INVALID_HANDLE (1).
    for (const bad of [0, 999]) {
      assert.equal(e.air_render_set_styles_from_segment(bad, 0), STATUS_INVALID_HANDLE);
      assert.equal(e.air_render_set_side_tables_from_segment(bad, 0), STATUS_INVALID_HANDLE);
      assert.equal(e.air_render_set_tree_from_segments(bad, 0, 0), STATUS_INVALID_HANDLE);
    }

    // The staged scene still builds identically after the failed handoff calls.
    assert.equal(e.air_render_build(handle), STATUS_OK);
    assert.deepEqual(itemSnapshot(e, handle), baseline);
    assert.equal(e.air_render_session_free(handle), 1);

    // --- StyleRecord rev1 acceptance under abi-v3 (words 120..125 payload). ---
    const rev1Styles = new Uint32Array(rev0Styles);
    // rev1 child rows: schema rev 1 + non-zero payload words 120..125.
    for (const row of [1, 2]) {
      const base = row * 128;
      rev1Styles[base] = 1;
      for (let w = 120; w <= 125; w += 1) {
        rev1Styles[base + w] = (w - 119) * 3;
      }
    }
    const rev1Handle = makeSession();
    stageStyles(rev1Handle, rev1Styles);
    assert.equal(e.air_render_build(rev1Handle), STATUS_OK);
    assert.equal(readProtocolError(e, rev1Handle), '');
    assert.deepEqual(
      itemSnapshot(e, rev1Handle),
      baseline,
      'rev1 payload words do not change render output',
    );
    assert.equal(e.air_render_session_free(rev1Handle), 1);

    // rev >= 2, rev1 reserved words 126/127 and rev0 payload words 120..125
    // fail closed as protocol errors and clear outputs.
    const badCases = [
      ['rev2', (row) => { row[0] = 2; }],
      ['rev max', (row) => { row[0] = 0xffffffff; }],
      ['rev1 word126', (row) => { row[0] = 1; row[126] = 1; }],
      ['rev1 word127', (row) => { row[0] = 1; row[127] = 1; }],
      ['rev0 word120', (row) => { row[120] = 1; }],
      ['rev0 word125', (row) => { row[125] = 1; }],
    ];
    for (const [label, mutate] of badCases) {
      const bad = new Uint32Array(rev0Styles);
      mutate(bad);
      const h = makeSession();
      stageStyles(h, bad);
      assert.equal(e.air_render_build(h), STATUS_PROTOCOL_ERROR, label);
      assert.equal(readProtocolError(e, h), 'style-record-invalid', label);
      assert.equal(e.air_render_item_count(h), 0, `${label}: outputs cleared`);
      assert.equal(e.air_render_session_free(h), 1);
    }
  },
);
