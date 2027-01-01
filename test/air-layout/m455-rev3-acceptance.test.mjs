// M455: layout kernel + JS layout bridge StyleRecord v2 rev 3 acceptance
// (`background-clip: text`, word 126 bit 20; known mask 0x1fffff; rev 4 and
// bits 21..31 rejected fail-closed; rev 2 still rejects bit 20).
//
// Pins:
//   - Rust layout kernel `air_layout_set_tree` accepts rev3 rows (status 0,
//     layout output uses the record width) and rejects rev4 / rev3 bit 21 /
//     rev2 bit 20 fail-closed;
//   - JS bridge (`rust-layout.mjs`) consumes rev3 rows and rejects rev4 /
//     rev3 reserved bits / rev2 bit 20 (fallback to default style);
//   - layout engine cache (`engine.mjs`) accepts rev3, misses on a valid rev3
//     mutation, and falls back when a rev3 row turns invalid.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { setDefaultLayoutWasmSource, createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { el, text, charMeasurer } from './helpers.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);

const VP = { width: 800, height: 600 };
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = Math.fround(v);
  return u32Scratch[0] >>> 0;
}

const W = Object.freeze({
  rev: 0,
  displayOverride: 120,
  textOverflow: 121,
  vaUnit: 122,
  vaValue: 123,
  transformPctFlags: 125,
  extrasFlags: 126,
  extrasRef: 127,
});

function revWords(rev, fields, mutate) {
  const words = encodeStyleRecordV2(fields);
  words[W.rev] = rev;
  if (mutate) mutate(words);
  return words;
}

function v2Node(words, kids = []) {
  return { tag: 'DIV', nodeType: 1, children: kids, childNodes: kids, styleRecordV2: words };
}

function layoutRust(root, callOptions = {}) {
  const engine = createRustLayout();
  try {
    return engine.layoutTree(root, { viewport: { ...VP }, ...callOptions });
  } finally {
    engine.dispose();
  }
}

// --- raw wasm ABI probe (isolates the Rust kernel decoder from the JS bridge) ---

const OUTPUT_STRIDE = 136;
class Arena {
  constructor(api) {
    this.api = api;
    this.base = 0;
    this.cursor = 0;
    this.capacity = 0;
  }
  reset(bytes) {
    this.base = this.api.air_layout_input_ensure_capacity(bytes) >>> 0;
    assert.notEqual(this.base, 0, 'air_layout_input_ensure_capacity returned 0');
    this.capacity = this.api.air_layout_input_capacity() >>> 0;
    this.cursor = 0;
  }
  alloc(bytes, align = 4) {
    const a = Math.max(1, align);
    this.cursor = Math.ceil(this.cursor / a) * a;
    assert.ok(this.cursor + bytes <= this.capacity, `arena overflow ${this.cursor} + ${bytes} > ${this.capacity}`);
    const ptr = this.base + this.cursor;
    this.cursor += Math.max(bytes, 1);
    return ptr;
  }
  putU32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setUint32(ptr + i * 4, values[i] >>> 0, true);
    return ptr;
  }
  putI32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setInt32(ptr + i * 4, values[i], true);
    return ptr;
  }
  putF32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat32(ptr + i * 4, values[i], true);
    return ptr;
  }
  putU16(values) {
    const ptr = this.alloc(values.length * 2, 2);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setUint16(ptr + i * 2, values[i], true);
    return ptr;
  }
  putHeader(nodeCount, styleCount) {
    const ptr = this.alloc(48, 4);
    const view = new DataView(this.api.memory.buffer);
    view.setUint32(ptr + 0, 2, true);
    view.setUint32(ptr + 4, 1, true);
    view.setFloat32(ptr + 8, VP.width, true);
    view.setFloat32(ptr + 12, VP.height, true);
    view.setFloat32(ptr + 16, 16, true);
    view.setUint32(ptr + 20, nodeCount, true);
    view.setUint32(ptr + 24, styleCount, true);
    view.setUint32(ptr + 28, 0, true);
    view.setUint32(ptr + 32, 0xffffffff, true);
    view.setFloat32(ptr + 36, 0, true);
    view.setFloat32(ptr + 40, 0, true);
    view.setFloat32(ptr + 44, 1, true);
    return ptr;
  }
}

function kernelSetTree(api, childRowWords) {
  const rootRow = encodeStyleRecordV2({ display: 'block', width: 400, height: 100 });
  const flat = new Uint32Array(256);
  flat.set(rootRow, 0);
  flat.set(childRowWords, 128);
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0, 'session_new');
  const arena = new Arena(api);
  arena.reset(4096 + flat.length * 4 + 2 * 64);
  const headerPtr = arena.putHeader(2, 2);
  const parentPtr = arena.putI32([-1, 0]);
  const stylePtr = arena.putU32([0, 1]);
  const flagsPtr = arena.putU32([0, 0]);
  const textRunPtr = arena.putU32([0xffffffff, 0xffffffff]);
  const intrinsicWPtr = arena.putF32([0, 0]);
  const intrinsicHPtr = arena.putF32([0, 0]);
  const colSpanPtr = arena.putU16([1, 1]);
  const rowSpanPtr = arena.putU16([1, 1]);
  const externalPtr = arena.putU32([0, 1]);
  const styleTablePtr = arena.putU32(flat);
  const status = api.air_layout_set_tree(
    handle,
    headerPtr,
    parentPtr,
    stylePtr,
    flagsPtr,
    textRunPtr,
    intrinsicWPtr,
    intrinsicHPtr,
    colSpanPtr,
    rowSpanPtr,
    externalPtr,
    styleTablePtr,
  ) >>> 0;
  return { handle, status, arena };
}

function kernelChildWidth(api, handle, arena) {
  arena.reset(256);
  const headerPtr = arena.putHeader(2, 2);
  const relayoutStatus = api.air_layout_relayout(handle, headerPtr, 0, 0) >>> 0;
  assert.equal(relayoutStatus, 0, 'relayout');
  const count = api.air_layout_output_count(handle) >>> 0;
  assert.equal(count, 2, 'output row count');
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  const view = new DataView(api.memory.buffer);
  return view.getFloat32(ptr + 1 * OUTPUT_STRIDE + 16, true);
}

test('M455 Rust layout kernel accepts rev3 rows and rejects rev4 / bit 21 / rev2 bit 20', () => {
  const api = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;

  const rev3Child = revWords(3, { display: 'block', width: 123, height: 45 }, (w) => {
    w[W.extrasFlags] = 1 | (1 << 7) | (1 << 20);
    w[W.extrasRef] = 0;
  });
  const ok = kernelSetTree(api, rev3Child);
  try {
    assert.equal(ok.status, 0, 'rev3 row accepted by air_layout_set_tree');
    assert.equal(kernelChildWidth(api, ok.handle, ok.arena), 123, 'rev3 row layout width consumed');
  } finally {
    api.air_layout_session_free(ok.handle);
  }

  const cases = [
    ['rev4', revWords(4, { display: 'block', width: 123, height: 45 })],
    ['rev3 reserved bit 21', revWords(3, { display: 'block', width: 123, height: 45 }, (w) => {
      w[W.extrasFlags] = 1 << 21;
    })],
    ['rev2 bit 20', revWords(2, { display: 'block', width: 123, height: 45 }, (w) => {
      w[W.extrasFlags] = 1 << 20;
    })],
    ['rev3 textGradient presence mismatch', revWords(3, { display: 'block', width: 123, height: 45 }, (w) => {
      w[W.extrasFlags] = 1 << 10;
      w[W.extrasRef] = 0;
    })],
  ];
  for (const [label, row] of cases) {
    const run = kernelSetTree(api, row);
    try {
      assert.notEqual(run.status, 0, `${label}: rejected fail-closed`);
    } finally {
      api.air_layout_session_free(run.handle);
    }
  }
});

test('M455 JS layout bridge accepts rev3 rows layout-identically to rev1/rev2', () => {
  const rev1 = revWords(1, { display: 'block', width: 123, height: 45 }, (w) => {
    w[W.displayOverride] = 2; // block
    w[W.vaUnit] = 1;
    w[W.vaValue] = f32Bits(3);
  });
  const rev2 = revWords(2, { display: 'block', width: 123, height: 45 }, (w) => {
    w[W.displayOverride] = 2;
    w[W.vaUnit] = 1;
    w[W.vaValue] = f32Bits(3);
    w[W.extrasFlags] = 1 | (1 << 7);
  });
  const rev3 = revWords(3, { display: 'block', width: 123, height: 45 }, (w) => {
    w[W.displayOverride] = 2;
    w[W.vaUnit] = 1;
    w[W.vaValue] = f32Bits(3);
    w[W.extrasFlags] = 1 | (1 << 7) | (1 << 20);
  });
  const boxes = [rev1, rev2, rev3].map((words) => {
    const child = v2Node(words);
    const root = v2Node(revWords(3, { display: 'block', width: 400, height: 100 }), [child]);
    return layoutRust(root).nodes.get(child);
  });
  for (const box of boxes) {
    assert.equal(box.w, 123, 'rev3 width consumed');
    assert.equal(box.h, 45, 'rev3 height consumed');
  }
  assert.equal(boxes[2].x, boxes[0].x, 'rev3 x equals rev1');
  assert.equal(boxes[2].y, boxes[0].y, 'rev3 y equals rev1');

  const rejected = [
    ['rev4', revWords(4, { display: 'block', width: 123, height: 45 })],
    ['rev3 bit 21', revWords(3, { display: 'block', width: 123, height: 45 }, (w) => { w[W.extrasFlags] = 1 << 21; })],
    ['rev2 bit 20', revWords(2, { display: 'block', width: 123, height: 45 }, (w) => { w[W.extrasFlags] = 1 << 20; })],
  ];
  for (const [label, words] of rejected) {
    const child = v2Node(words);
    const root = v2Node(revWords(3, { display: 'block', width: 400, height: 100 }), [child]);
    assert.notEqual(layoutRust(root).nodes.get(child).w, 123, `${label}: record not consumed`);
  }
});

test('M455 layout engine cache accepts rev3 and misses on rev3 mutations', () => {
  const child = v2Node(revWords(3, { display: 'block', width: 100, height: 40 }, (w) => {
    w[W.extrasFlags] = 1 << 20;
  }));
  const root = v2Node(revWords(3, { display: 'block', width: 400, height: 100 }), [child]);
  const engine = createLayoutEngine();
  const opts = { viewport: { ...VP } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 100);
  assert.equal(engine.layoutTree(root, opts), r1, 'unchanged rev3 inputs hit');
  assert.equal(engine.getStats().layoutPasses, 1);

  child.styleRecordV2[W.extrasFlags] = 1 | (1 << 7) | (1 << 20);
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'valid rev3 extras mutation misses');
  assert.equal(r2.nodes.get(child).w, 100);
  assert.equal(engine.getStats().layoutPasses, 2);

  child.styleRecordV2[W.extrasFlags] = 1 << 21; // invalid rev3 reserved bit
  const r3 = engine.layoutTree(root, opts);
  assert.notEqual(r3, r2, 'rev3 validity flip misses');
  assert.equal(engine.getStats().layoutPasses, 3);
  assert.notEqual(r3.nodes.get(child).w, 100, 'invalid rev3 record is not consumed');
});

test('M455 resolver-emitted rev3 row flows through the layout engine', () => {
  const t = text('hi', { fontSize: 10, lineHeight: 20 });
  assert.equal(t.styleRecordV2.length, 128, 'text() builds a 128-word StyleRecord v2 row');
  const root = v2Node(revWords(3, { display: 'block', width: 800, height: 100 }), [t]);
  const engine = createLayoutEngine();
  const out = engine.layoutTree(root, { viewport: { ...VP }, measureTextRun: charMeasurer(10, 20) });
  const box = out.nodes.get(t);
  assert.equal(box.w, 20, 'text width comes from the v2 fontSize row (2 chars x 10px)');
  assert.equal(box.x, 0, 'text child starts at the root content box origin');
  assert.equal(box.y, 0, 'text child starts at the root content box origin');
  assert.equal(box.lines.length, 1, 'one line for the short run');
  assert.equal(box.lines[0].text, 'hi');
  assert.equal(box.lines[0].w, 20, 'measured line width from the 10px fontSize row');

  // The v2 fontSize row reaches layout: the same run with an empty row (default
  // 16px font) produces a different text box height and line offset.
  const plain = text('hi', {});
  const plainRoot = v2Node(revWords(3, { display: 'block', width: 800, height: 100 }), [plain]);
  const plainOut = createLayoutEngine().layoutTree(plainRoot, {
    viewport: { ...VP },
    measureTextRun: charMeasurer(10, 20),
  });
  assert.notEqual(
    plainOut.nodes.get(plain).h,
    box.h,
    'explicit v2 fontSize row changes the laid-out text box height',
  );
  assert.notEqual(
    plainOut.nodes.get(plain).lines[0].y,
    box.lines[0].y,
    'explicit v2 fontSize row shifts the line inside the text box',
  );
  assert.equal(el({ display: 'block', width: 40 }).styleRecordV2.length, 128, 'el() also emits a v2 row');
});
