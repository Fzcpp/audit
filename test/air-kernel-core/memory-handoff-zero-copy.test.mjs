// M67 (KT14): CoreArena / arena segment handoff ptr-len alignment and bounds
// safety on the unified ABI 5 core.
//
// Pure Node suite against the committed `crates/audit-core/dist/audit_core.wasm`
// present in this worktree (322 exports = 321 functions + memory;
// air_core_abi_version() == 5, air_core_capabilities() == 0x7ffffffe,
// air_arena_handoff_abi_version() == 1). It exercises the Rust kernel, the
// ABI 5 core handoff binding and the public adapters directly; it never imports
// the JS style oracle modules.
//
// Covered:
//   1. unified core surface pins (322 exports, 7 air_arena_* registry exports,
//      16 handoff exports, 64-byte aligned input slots, 64 MiB cap);
//   2. CoreArena input slot ptr/len alignment and exact align-up growth across
//      the font/style/layout/render slots (no doubling, no 4 KiB floor);
//   3. segment descriptor ptr/len/align safety: desc writes 32-byte LE records,
//      ptr%align == 0, zero-copy ptr identity, zero-length null ptr, bounds
//      fail-closed at the memory edge, out_ptr never written on error;
//   4. style -> layout -> render handoff chain: STYLE_ROWS / STYLE_UST1 /
//      LAYOUT_ROWS / LAYOUT_PSEUDO / LAYOUT_TREE_LINKS / LAYOUT_CHILDREN
//      descriptors + concrete grid geometry boxes (145/155/50/40) and style
//      record color/width words computed from CSS semantics;
//   5. concrete kernel value/geometry outputs: color (goldenrod, #12ab34cd,
//      hsl), length unit records, transform matrix (rotate 90deg / skew),
//      filter blur(2vw) -> 16px, easing sampling (linear 0.5, ease-in
//      0.3153568, ease 0.8024034);
//   6. segment lifecycle: monotonic ids, stale generation, single-use release,
//      epoch bumps, 64-entry table-full fail-closed;
//   7. negative / fail-closed cases: invalid ids, kind/len/align mismatches,
//      descriptor invariants, scratch/binding/capability/memory faults, and
//      fault-injected export wrappers (WebAssembly exports are non-writable, so
//      wrappers are plain `{ ...realExports, memory }` objects) asserting typed
//      errors or non-zero statuses;
//   8. source hygiene: LF-only test file, import-specifier allowlist,
//      deterministic no-skip execution.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_HANDOFF_ALL_EXPORTS,
  CORE_HANDOFF_CAPABILITY,
  CORE_HANDOFF_DESC_BYTES,
  CORE_HANDOFF_DESC_WORDS,
  CORE_HANDOFF_ERROR,
  CORE_HANDOFF_REQUIRED_EXPORTS,
  CoreHandoffError,
  SEGMENT_ERROR,
  SEGMENT_KIND,
  createCoreHandoffBinding,
  decodeSegmentDesc,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';import { createRustLayout, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  AnimKernelAdapterError,
  ANIM_KERNEL_ERROR,
  createAnimKernelAdapter,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { normalizeTextDecoration, normalizeTextShadowLayers, normalizeStyle, shadowHasPercentageLength } from '../../src/air-runtime/render-plan-style.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { encodeTreeV2 as encodeTree } from '../../src/air-style/kernel-tree-encode.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  animationEntry,
  decodeUst1Doc,
  encodeKey1,
  encodeUst1Doc,
  makeStringPool,
  makeStyleRow,
} from '../air-anim-kernel/wasm.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = readFileSync(WASM_URL);
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);

const MIB = 1024 * 1024;
const F32_EPS = 1e-4;

function freshExports() {
  return new WebAssembly.Instance(WASM_MODULE, {}).exports;
}

function u32(value) {
  return value >>> 0;
}

function f32Of(word) {
  return new Float32Array(new Uint32Array([word >>> 0]).buffer)[0];
}

function assertClose(actual, expected, label, eps = F32_EPS) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} +/- ${eps}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  );
}

function assertHandoffError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof CoreHandoffError,
      `expected CoreHandoffError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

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

function stageStyleBytes(ex, bytes) {
  const ptr = u32(ex.air_style_input_ensure(bytes.length));
  assert.ok(ptr > 0 && ptr % 4 === 0, 'air_style_input_ensure returns a 4-byte-aligned non-zero pointer');
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function gridSceneAst() {
  return {
    tagName: 'DIV',
    style: {
      width: '300px',
      display: 'grid',
      'grid-template-columns': '1fr 1fr',
      'column-gap': '10px',
      'background-color': '#123456',
    },
    childNodes: [
      { tagName: 'DIV', style: { height: '50px', 'background-color': '#abcdef' }, childNodes: [] },
      { tagName: 'DIV', style: { height: '40px', 'background-color': '#fedcba' }, childNodes: [] },
    ],
  };
}

function resolveGridStyle(ex) {
  const ast = gridSceneAst();
  const treeBytes = encodeTree(ast, { viewport: { width: 1000, height: 800 } });
  const rulesBytes = rulesToApr1([]);
  const handle = u32(ex.air_style_session_new());
  assert.notEqual(handle, 0, 'air_style_session_new returns a non-zero handle');
  assert.equal(ex.air_style_register_rules(handle, stageStyleBytes(ex, rulesBytes), rulesBytes.length), 0);
  assert.equal(ex.air_style_set_tree(handle, stageStyleBytes(ex, treeBytes), treeBytes.length), 0);
  assert.equal(ex.air_style_resolve(handle), 0);
  const nodeCount = u32(ex.air_style_node_count(handle));
  assert.equal(nodeCount, 3, 'grid scene has root + 2 children');
  const stylesPtr = u32(ex.air_style_styles_ptr(handle));
  assert.ok(stylesPtr > 0 && stylesPtr % 4 === 0, 'style rows pointer is 4-byte aligned');
  const records = [];
  for (let i = 0; i < nodeCount; i += 1) {
    records.push(new Uint32Array(ex.memory.buffer, stylesPtr + i * 512, 128).slice());
  }
  return { ast, handle, nodeCount, stylesPtr, records };
}

function makeLayoutDom(ast, records) {
  let index = 0;
  const build = (node) => {
    const dom = {
      tag: node.tagName,
      tagName: node.tagName,
      childNodes: [],
      children: [],
      styleRecordV2: records[index],
    };
    index += 1;
    dom.childNodes = (node.childNodes || []).map(build);
    return dom;
  };
  const root = build(ast);
  const wire = (node) => {
    node.children = node.childNodes.map((child) => {
      wire(child);
      return child;
    });
    return node;
  };
  wire(root);
  return root;
}

function boxesOf(result) {
  return [...result.nodes.values()].map((box) => [box.x, box.y, box.w, box.h]);
}

// ---------------------------------------------------------------------------
// 1. Unified core surface pins and CoreArena slot layout
// ---------------------------------------------------------------------------

test('dist unified core pins: 325 exports (324 fn + 1 memory), 7 arena registry exports, 16 handoff exports, 64-byte input slots', () => {
  const ex = freshExports();
  const moduleExports = WebAssembly.Module.exports(WASM_MODULE);
  assert.equal(WebAssembly.Module.imports(WASM_MODULE).length, 0, 'dist must have zero imports');
  assert.equal(moduleExports.length, 325, '324 functions + memory');
  assert.equal(moduleExports.filter((entry) => entry.kind === 'function').length, 324);
  const names = moduleExports.map((entry) => entry.name);
  assert.equal(names.filter((name) => name.startsWith('air_arena_')).length, 7);
  for (const name of CORE_HANDOFF_REQUIRED_EXPORTS) {
    assert.equal(typeof ex[name], 'function', `dist exports ${name}`);
  }
  for (const name of CORE_HANDOFF_ALL_EXPORTS) {
    assert.equal(typeof ex[name], 'function', `dist exports ${name}`);
  }
  assert.equal(u32(ex.air_core_abi_version()), 5);
  assert.equal(u32(ex.air_core_capabilities()), 0x7ffffffe);
  assert.equal(u32(ex.air_arena_handoff_abi_version()), 1);
  assert.equal(CORE_HANDOFF_CAPABILITY, 0x1000);
  assert.ok((u32(ex.air_core_capabilities()) & CORE_HANDOFF_CAPABILITY) !== 0);
  assert.equal(CORE_HANDOFF_DESC_WORDS, 8);
  assert.equal(CORE_HANDOFF_DESC_BYTES, 32);

  // Fresh CoreArena: all four slots start at capacity 0 on one shared 64-byte
  // aligned linear-memory base (linker globals no longer exported).
  const basePtrs = {
    font: u32(ex.fs_input_ptr()),
    style: u32(ex.air_style_input_ptr()),
    layout: u32(ex.air_layout_input_ptr()),
    render: u32(ex.air_render_input_ensure_capacity(0)),
  };
  assert.equal(basePtrs.font, basePtrs.style);
  assert.equal(basePtrs.style, basePtrs.layout);
  assert.equal(basePtrs.layout, basePtrs.render);
  assert.ok(basePtrs.font > 0 && basePtrs.font % 64 === 0, 'arena base is positive and 64-byte aligned in linear memory');
  assert.equal(u32(ex.fs_input_capacity()), 0);
  assert.equal(u32(ex.air_layout_input_capacity()), 0);
  assert.equal(u32(ex.air_render_input_capacity_u32()), 0);
});

test('CoreArena input slots: exact align-up growth (64 B), no doubling, no 4 KiB floor, 64 MiB cap fail-closed', () => {
  let ex = freshExports();
  // Layout slot: capacity 0 -> 64 -> 128 -> 192 -> 256 -> 1024 (exact align-up).
  assert.equal(u32(ex.air_layout_input_ensure_capacity(0)) > 0, true);
  assert.equal(u32(ex.air_layout_input_capacity()), 0);
  const p1 = u32(ex.air_layout_input_ensure_capacity(1));
  assert.equal(p1 % 64, 0, 'layout slot pointer is 64-byte aligned');
  assert.equal(u32(ex.air_layout_input_capacity()), 64);
  assert.equal(u32(ex.air_layout_input_ensure_capacity(64)), p1, 'fit does not relocate');
  assert.equal(u32(ex.air_layout_input_capacity()), 64);
  assert.equal(u32(ex.air_layout_input_ensure_capacity(65)) % 64, 0);
  assert.equal(u32(ex.air_layout_input_capacity()), 128);
  ex.air_layout_input_ensure_capacity(129);
  assert.equal(u32(ex.air_layout_input_capacity()), 192, 'exact align-up, not doubling to 256');
  ex.air_layout_input_ensure_capacity(193);
  assert.equal(u32(ex.air_layout_input_capacity()), 256);
  ex.air_layout_input_ensure_capacity(1000);
  assert.equal(u32(ex.air_layout_input_capacity()), 1024, 'alignUp(1000, 64) = 1024');

  // Font slot mirrors the same align-up equation (0 -> 64 -> 128 -> 192).
  ex = freshExports();
  assert.equal(u32(ex.fs_input_ensure_capacity(1)) % 64, 0);
  assert.equal(u32(ex.fs_input_capacity()), 64);
  ex.fs_input_ensure_capacity(65);
  assert.equal(u32(ex.fs_input_capacity()), 128);
  ex.fs_input_ensure_capacity(129);
  assert.equal(u32(ex.fs_input_capacity()), 192);

  // Style slot is byte-granular with the same 64-byte growth.
  ex = freshExports();
  const s1 = u32(ex.air_style_input_ensure(1));
  assert.equal(s1 % 64, 0);
  assert.equal(u32(ex.air_style_input_ptr()), s1);
  assert.equal(u32(ex.air_style_input_ensure(64)), s1);
  const s65 = u32(ex.air_style_input_ensure(65));
  assert.notEqual(s65, s1, 'growth past 64 B relocates the slot');
  assert.equal(s65 % 64, 0);

  // Render slot: u32-word staging with 64-byte granularity (16 words).
  ex = freshExports();
  const r1 = u32(ex.air_render_input_ensure_capacity(1));
  assert.equal(r1 % 64, 0);
  assert.equal(u32(ex.air_render_input_capacity_u32()), 16);
  ex.air_render_input_ensure_capacity(64);
  assert.equal(u32(ex.air_render_input_capacity_u32()), 16, '64 B fits the 16-word slot');
  ex.air_render_input_ensure_capacity(65);
  assert.equal(u32(ex.air_render_input_capacity_u32()), 32);
  ex.air_render_input_ensure_capacity(129);
  assert.equal(u32(ex.air_render_input_capacity_u32()), 48);

  // 64 MiB per-slot cap is fail-closed and leaves the capacity untouched.
  ex = freshExports();
  const full = u32(ex.air_layout_input_ensure_capacity(64 * MIB));
  assert.ok(full > 0 && full % 64 === 0);
  assert.equal(u32(ex.air_layout_input_capacity()), 64 * MIB);
  assert.equal(u32(ex.air_layout_input_ensure_capacity(64 * MIB + 1)), 0, 'over-cap returns 0');
  assert.equal(u32(ex.air_layout_input_capacity()), 64 * MIB, 'failed over-cap leaves capacity unchanged');
  assert.equal(u32(ex.air_render_input_ensure_capacity(64 * MIB + 1)), 0);
  assert.equal(u32(ex.fs_input_ensure_capacity(64 * MIB + 1)), 0);
  assert.equal(u32(ex.air_style_input_ensure(64 * MIB + 1)), 0);

  // The 64 MiB cap is shared across all four slots (logical arena total).
  ex = freshExports();
  assert.ok(u32(ex.air_layout_input_ensure_capacity(16 * MIB)) > 0);
  assert.ok(u32(ex.fs_input_ensure_capacity(16 * MIB)) > 0);
  assert.ok(u32(ex.air_style_input_ensure(16 * MIB)) > 0);
  assert.ok(u32(ex.air_render_input_ensure_capacity(16 * MIB)) > 0);
  assert.equal(u32(ex.air_layout_input_ensure_capacity(16 * MIB + 1)), 0, 'a fifth 64 B beyond 64 MiB fails closed');
  assert.equal(u32(ex.fs_input_ensure_capacity(16 * MIB + 1)), 0);
  assert.equal(u32(ex.air_style_input_ensure(16 * MIB + 1)), 0);
  assert.equal(u32(ex.air_render_input_ensure_capacity(16 * MIB + 1)), 0);
});

test('CoreArena slot offsets: fixed font/style/layout/render packing and repack deltas after growth', () => {
  // Fixed slot order FONT (0), STYLE (1), LAYOUT (2), RENDER (3):
  // offset[0] = 0, offset[i] = sum(capacities[0..i]). Any capacity change
  // repacks all four slots, so offsets are checked on one snapshot taken after
  // every ensure call in a step.
  let ex = freshExports();
  ex.fs_input_ensure_capacity(1); // font cap 64
  ex.air_style_input_ensure(1); // style cap 64
  ex.air_layout_input_ensure_capacity(1); // layout cap 64
  ex.air_render_input_ensure_capacity(1); // render cap 64
  const snap0 = {
    font: u32(ex.fs_input_ptr()),
    style: u32(ex.air_style_input_ptr()),
    layout: u32(ex.air_layout_input_ptr()),
    render: u32(ex.air_render_input_ensure_capacity(0)),
  };
  assert.equal(snap0.style - snap0.font, 64, 'style offset = font capacity 64');
  assert.equal(snap0.layout - snap0.font, 128, 'layout offset = font 64 + style 64');
  assert.equal(snap0.render - snap0.font, 192, 'render offset = font 64 + style 64 + layout 64');
  for (const ptr of Object.values(snap0)) assert.equal(ptr % 64, 0, 'slot base is 64-byte aligned');

  // Growing the font slot to 65536 B repacks: style offset becomes 65536,
  // layout 65536 + 64, render 65536 + 64 + 64.
  ex.fs_input_ensure_capacity(65536);
  const snap1 = {
    font: u32(ex.fs_input_ptr()),
    style: u32(ex.air_style_input_ptr()),
    layout: u32(ex.air_layout_input_ptr()),
    render: u32(ex.air_render_input_ensure_capacity(0)),
  };
  assert.equal(u32(ex.fs_input_capacity()), 65536);
  assert.equal(snap1.style - snap1.font, 65536, 'style offset equals the grown font capacity');
  assert.equal(snap1.layout - snap1.font, 65536 + 64);
  assert.equal(snap1.render - snap1.font, 65536 + 64 + 64);
  for (const ptr of Object.values(snap1)) assert.equal(ptr % 64, 0);

  // Growing the style slot to 128 B shifts layout and render by 64 B.
  ex.air_style_input_ensure(65);
  const snap2 = {
    font: u32(ex.fs_input_ptr()),
    style: u32(ex.air_style_input_ptr()),
    layout: u32(ex.air_layout_input_ptr()),
    render: u32(ex.air_render_input_ensure_capacity(0)),
  };
  assert.equal(snap2.layout - snap2.font, 65536 + 128);
  assert.equal(snap2.render - snap2.font, 65536 + 128 + 64);

  // Growing layout to 65537 B (capacity 65600) shifts render by the full new
  // layout capacity: render offset = 65536 + 128 + 65600.
  ex.air_layout_input_ensure_capacity(65537);
  assert.equal(u32(ex.air_layout_input_capacity()), 65600, 'alignUp(65537, 64) = 65600');
  const snap3 = {
    font: u32(ex.fs_input_ptr()),
    style: u32(ex.air_style_input_ptr()),
    layout: u32(ex.air_layout_input_ptr()),
    render: u32(ex.air_render_input_ensure_capacity(0)),
  };
  assert.equal(snap3.render - snap3.font, 65536 + 128 + 65600, 'render offset = sum of the three prior capacities');
  assert.equal(snap3.render % 64, 0, 'every slot base stays 64-byte aligned');
});

// ---------------------------------------------------------------------------
// 2. Segment descriptor ptr/len/align safety
// ---------------------------------------------------------------------------

test('segment desc: 32-byte LE descriptor, ptr%align == 0, zero-copy ptr identity, bounds fail-closed', () => {
  const ex = freshExports();
  const rulesBytes = rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00', width: '10px' } }]);
  const treeBytes = encodeTree(
    { tagName: 'DIV', style: {}, childNodes: [] },
    { viewport: { width: 1000, height: 800 } },
  );
  const handle = u32(ex.air_style_session_new());
  assert.equal(ex.air_style_register_rules(handle, stageStyleBytes(ex, rulesBytes), rulesBytes.length), 0);
  assert.equal(ex.air_style_set_tree(handle, stageStyleBytes(ex, treeBytes), treeBytes.length), 0);
  assert.equal(ex.air_style_resolve(handle), 0);
  assert.equal(ex.air_style_publish_segments(handle), 0);
  const rowsId = u32(ex.air_style_segment_id(handle, 1));
  const ust1Id = u32(ex.air_style_segment_id(handle, 2));
  assert.ok(rowsId > 0 && ust1Id > rowsId, 'published ids are 1-based and monotonic');

  const scratch = u32(ex.air_render_input_ensure_capacity(8));
  assert.ok(scratch > 0 && scratch % 4 === 0);

  // Rows descriptor: id=1, kind=1 STYLE_ROWS, slot=1 STYLE, owner_handle=1,
  // generation=1, ptr=air_style_styles_ptr, len=1 node * 512 B, align=4.
  assert.equal(ex.air_arena_segment_desc(rowsId, scratch), 0);
  const rowsWords = Array.from(new Uint32Array(ex.memory.buffer, scratch, 8));
  const stylesPtr = u32(ex.air_style_styles_ptr(handle));
  assert.deepEqual(rowsWords, [rowsId, 1, 1, handle, 1, stylesPtr, 512, 4]);
  assert.equal(rowsWords[5] % rowsWords[7], 0, 'descriptor ptr is aligned to the declared align');
  assert.equal(u32(ex.air_arena_segment_ptr(rowsId)), stylesPtr, 'segment ptr is the zero-copy styles buffer');

  // UST1 descriptor: kind=2, len = side_bytes_len (4-byte aligned), ptr identity.
  const sideLen = u32(ex.air_style_side_bytes_len(handle));
  const sidePtr = u32(ex.air_style_side_bytes_ptr(handle));
  assert.equal(ex.air_arena_segment_desc(ust1Id, scratch), 0);
  const ust1Words = Array.from(new Uint32Array(ex.memory.buffer, scratch, 8));
  assert.deepEqual(ust1Words, [ust1Id, 2, 1, handle, 1, sidePtr, sideLen, 4]);
  assert.equal(ust1Words[6] % 4, 0, 'UST1 side bytes length is 4-byte aligned');
  assert.equal(ust1Words[5] % 4, 0, 'UST1 ptr is 4-byte aligned');
  assert.equal(u32(ex.air_arena_segment_ptr(ust1Id)), sidePtr);

  // Bounds safety at the memory edge: desc validates out_ptr before lookup.
  const memoryBytes = ex.memory.buffer.byteLength;
  assert.equal(memoryBytes % 65536, 0, 'wasm memory is page-aligned');
  assert.equal(ex.air_arena_segment_desc(rowsId, memoryBytes - 32), 0, '[end-32, end) is a valid 32 B scratch');
  const edgeWords = Array.from(new Uint32Array(ex.memory.buffer, memoryBytes - 32, 8));
  assert.deepEqual(edgeWords, rowsWords, 'descriptor at the last 32 B is byte-identical');
  assert.equal(ex.air_arena_segment_desc(rowsId, memoryBytes - 33), SEGMENT_ERROR.MISALIGNED, 'end-33 is misaligned');
  assert.equal(ex.air_arena_segment_desc(rowsId, memoryBytes - 31), SEGMENT_ERROR.INVALID_ARGUMENT, 'end-31 overflows memory');
  assert.equal(ex.air_arena_segment_desc(rowsId, 0), SEGMENT_ERROR.INVALID_ARGUMENT, 'null out_ptr fails closed');
  assert.equal(ex.air_arena_segment_desc(rowsId, 0xffffffe0), SEGMENT_ERROR.INVALID_ARGUMENT);
  for (const offset of [1, 2, 3]) {
    assert.equal(ex.air_arena_segment_desc(rowsId, scratch + offset), SEGMENT_ERROR.MISALIGNED, `scratch+${offset} misaligned`);
  }

  // On any error out_ptr is never written (sentinel stays intact).
  const dv = new DataView(ex.memory.buffer, scratch, 32);
  dv.setUint32(0, 0xdeadbeef, true);
  assert.equal(ex.air_arena_segment_desc(9999, scratch + 1), SEGMENT_ERROR.MISALIGNED);
  assert.equal(dv.getUint32(0, true), 0xdeadbeef, 'misaligned desc leaves scratch untouched');
  assert.equal(ex.air_arena_segment_desc(9999, scratch), SEGMENT_ERROR.INVALID_ID);
  assert.equal(dv.getUint32(0, true), 0xdeadbeef, 'unknown-id desc leaves scratch untouched');
  assert.equal(ex.air_arena_segment_desc(0, scratch), SEGMENT_ERROR.INVALID_ID, 'id 0 is invalid');
  assert.equal(ex.air_arena_segment_desc(0xffffffff, scratch), SEGMENT_ERROR.INVALID_ID);

  // Growing memory moves the edge: the old edge scratch becomes interior and
  // the descriptor still reads back (views refreshed after the grow).
  ex.memory.grow(1);
  assert.equal(ex.memory.buffer.byteLength, memoryBytes + 65536);
  assert.equal(ex.air_arena_segment_desc(rowsId, memoryBytes - 32), 0);
  assert.deepEqual(Array.from(new Uint32Array(ex.memory.buffer, memoryBytes - 32, 8)), rowsWords);
  assert.equal(u32(ex.air_arena_segment_ptr(rowsId)), stylesPtr, 'grow does not move the session-owned buffer');

  ex.air_style_session_free(handle);
});

test('zero-length segments publish null ptr + len 0 and validate exactly; non-empty requires ptr%align == 0', () => {
  const ex = freshExports();
  const rulesBytes = rulesToApr1([]);
  const emptyTree = (() => {
    const buf = new ArrayBuffer(40);
    new Uint8Array(buf).set([0x41, 0x53, 0x54, 0x31], 0);
    const dv = new DataView(buf);
    dv.setUint32(4, 1, true);
    dv.setUint32(8, 0, true);
    dv.setFloat64(12, 1000, true);
    dv.setFloat64(20, 800, true);
    dv.setFloat64(28, 16, true);
    dv.setUint32(36, 0, true);
    return new Uint8Array(buf);
  })();
  const handle = u32(ex.air_style_session_new());
  assert.equal(ex.air_style_register_rules(handle, stageStyleBytes(ex, rulesBytes), rulesBytes.length), 0);
  assert.equal(ex.air_style_set_tree(handle, stageStyleBytes(ex, emptyTree), emptyTree.length), 0);
  assert.equal(ex.air_style_resolve(handle), 0);
  assert.equal(u32(ex.air_style_node_count(handle)), 0);
  assert.equal(u32(ex.air_style_styles_ptr(handle)), 0);
  assert.equal(ex.air_style_publish_segments(handle), 0);
  const rowsId = u32(ex.air_style_segment_id(handle, 1));
  const ust1Id = u32(ex.air_style_segment_id(handle, 2));
  assert.ok(rowsId > 0 && ust1Id > rowsId);

  const scratch = u32(ex.air_render_input_ensure_capacity(8));
  assert.equal(ex.air_arena_segment_desc(rowsId, scratch), 0);
  const rowsWords = Array.from(new Uint32Array(ex.memory.buffer, scratch, 8));
  assert.deepEqual(rowsWords, [rowsId, 1, 1, handle, 1, 0, 0, 4], 'empty STYLE_ROWS: null ptr, len 0, align 4');
  assert.equal(u32(ex.air_arena_segment_ptr(rowsId)), 0, 'zero-length segment ptr is null');
  assert.equal(ex.air_arena_segment_validate(rowsId, SEGMENT_KIND.STYLE_ROWS, 0, 4), SEGMENT_ERROR.OK);
  assert.equal(ex.air_arena_segment_validate(rowsId, SEGMENT_KIND.STYLE_ROWS, 4, 4), SEGMENT_ERROR.LEN_MISMATCH);
  assert.equal(ex.air_arena_segment_validate(rowsId, SEGMENT_KIND.STYLE_ROWS, 0, 8), SEGMENT_ERROR.MISALIGNED, 'requested align 8 > declared 4');
  assert.equal(ex.air_arena_segment_validate(rowsId, SEGMENT_KIND.STYLE_ROWS, 0, 3), SEGMENT_ERROR.MISALIGNED, 'non-power-of-two align');

  // Empty side-table stream still publishes a non-empty 4-aligned UST1 buffer.
  assert.equal(ex.air_arena_segment_desc(ust1Id, scratch), 0);
  const ust1Words = Array.from(new Uint32Array(ex.memory.buffer, scratch, 8));
  assert.equal(ust1Words[1], SEGMENT_KIND.STYLE_UST1);
  assert.ok(ust1Words[6] > 0, 'empty tree still encodes a UST1 header stream');
  assert.equal(ust1Words[6] % 4, 0);
  assert.equal(ust1Words[5] % 4, 0);
  assert.equal(ex.air_arena_segment_validate(ust1Id, SEGMENT_KIND.STYLE_UST1, ust1Words[6], 4), SEGMENT_ERROR.OK);

  // decodeSegmentDesc accepts the live descriptor and enforces ptr/align invariants.
  const desc = decodeSegmentDesc(rowsWords);
  assert.equal(desc.kindName, 'STYLE_ROWS');
  assert.equal(desc.slotName, 'STYLE');
  assert.equal(desc.ptr, 0);
  assert.equal(desc.len, 0);
  assert.equal(desc.align, 4);
  assertHandoffError(
    () => decodeSegmentDesc([1, 1, 1, 1, 1, 0, 512, 4]),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (err) => err.details.reason === 'ptr-zero-for-nonempty',
  );
  assertHandoffError(
    () => decodeSegmentDesc([1, 1, 1, 1, 1, 1026, 512, 4]),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (err) => err.details.reason === 'ptr-misaligned',
  );
  assertHandoffError(
    () => decodeSegmentDesc([1, 1, 1, 1, 1, 64, 0, 4]),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (err) => err.details.reason === 'ptr-nonzero-for-empty',
  );
  assertHandoffError(
    () => decodeSegmentDesc([1, 1, 1, 1, 1, 1024, 512, 3]),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (err) => err.details.reason === 'align',
  );

  ex.air_style_session_free(handle);
});

// ---------------------------------------------------------------------------
// 3. Style -> layout -> render handoff chain with concrete geometry values
// ---------------------------------------------------------------------------

test('style -> layout -> render handoff chain: grid geometry boxes and segment alignment/len per kind', () => {
  const ex = freshExports();
  const core = { exports: ex, memory: ex.memory };
  const binding = createCoreHandoffBinding(core, {
    descScratch: (words) => ex.air_render_input_ensure_capacity(words),
  });
  const { ast, handle, records } = resolveGridStyle(ex);
  assert.equal(ex.air_style_publish_segments(handle), 0);
  const rowsId = u32(ex.air_style_segment_id(handle, 1));
  const ust1Id = u32(ex.air_style_segment_id(handle, 2));
  assert.ok(rowsId > 0 && ust1Id > rowsId);

  const scratch = u32(ex.air_render_input_ensure_capacity(8));
  const rowsDesc = binding.desc(rowsId, scratch);
  assert.equal(rowsDesc.kind, SEGMENT_KIND.STYLE_ROWS);
  assert.equal(rowsDesc.slotName, 'STYLE');
  assert.equal(rowsDesc.len, 3 * 512, '3 nodes * 512 B STYLE_ROWS rows');
  assert.equal(rowsDesc.align, 4);
  assert.equal(rowsDesc.ptr % 4, 0);
  assert.equal(binding.validate(rowsId, SEGMENT_KIND.STYLE_ROWS, 3 * 512, 4), SEGMENT_ERROR.OK);

  const ust1Desc = binding.desc(ust1Id, scratch);
  assert.equal(ust1Desc.kind, SEGMENT_KIND.STYLE_UST1);
  assert.equal(ust1Desc.len % 4, 0);
  assert.equal(ust1Desc.ptr % 4, 0);
  assert.equal(binding.validate(ust1Id, SEGMENT_KIND.STYLE_UST1, ust1Desc.len, 4), SEGMENT_ERROR.OK);

  // Staged layout (side tables staged via UST1 bytes) and handoff layout must
  // agree bit-for-bit; CSS grid semantics: content 300 px, 2 columns with
  // column-gap 10 px -> 145 px tracks at x=0 and x=155; heights 50 / 40 px.
  const sideBytes = binding.bytes(ust1Id, scratch);
  const decodedSide = decodeUst1(sideBytes);
  assert.equal(decodedSide.tables.gridTracks.length, 1, 'one gridTracks side row emitted');
  const engine = createRustLayout({ layoutCore: core });
  const viewport = { width: 1000, height: 800 };
  const staged = engine.layoutTree(makeLayoutDom(ast, records), {
    viewport,
    styleRecordV2SideTables: decodedSide.tables,
  });
  const handoff = engine.layoutTree(makeLayoutDom(ast, records), {
    viewport,
    handoff: { styleRowsSegmentId: rowsId, styleUst1SegmentId: ust1Id, publishSegments: true },
  });
  const expectedBoxes = [[0, 0, 300, 50], [0, 0, 145, 50], [155, 0, 145, 40]];
  assert.deepEqual(boxesOf(staged), expectedBoxes, 'staged grid geometry');
  assert.deepEqual(boxesOf(handoff), expectedBoxes, 'handoff grid geometry matches staged');
  assert.deepEqual(handoff.segmentIds.byKind, {
    3: handoff.segmentIds.rowsId,
    4: handoff.segmentIds.linesId,
    5: handoff.segmentIds.glyphsId,
    6: handoff.segmentIds.textOutId,
    8: handoff.segmentIds.stickyId,
    9: handoff.segmentIds.pseudoId,
    10: handoff.segmentIds.clipWordsId,
    11: handoff.segmentIds.treeLinksId,
    12: handoff.segmentIds.childrenId,
  });

  // Every published layout segment obeys its declared kind alignment, and the
  // non-empty ones carry row-multiple lengths:
  // LAYOUT_ROWS 3 * 136 = 408, LAYOUT_PSEUDO 3 * 12 = 36, TREE_LINKS 3 * 48 = 144,
  // CHILDREN 2 * 4 = 8 (root's two children CSR entries).
  const expected = [
    ['rowsId', SEGMENT_KIND.LAYOUT_ROWS, 8, 408],
    ['linesId', SEGMENT_KIND.LAYOUT_LINES, 4, 0],
    ['glyphsId', SEGMENT_KIND.LAYOUT_GLYPHS, 8, 0],
    ['textOutId', SEGMENT_KIND.LAYOUT_TEXT_OUT, 1, 0],
    ['stickyId', SEGMENT_KIND.LAYOUT_STICKY, 4, 0],
    ['pseudoId', SEGMENT_KIND.LAYOUT_PSEUDO, 4, 36],
    ['clipWordsId', SEGMENT_KIND.LAYOUT_CLIP_WORDS, 4, 0],
    ['treeLinksId', SEGMENT_KIND.LAYOUT_TREE_LINKS, 4, 144],
    ['childrenId', SEGMENT_KIND.LAYOUT_CHILDREN, 4, 8],
  ];
  for (const [key, kind, align, len] of expected) {
    const id = handoff.segmentIds[key];
    assert.ok(id > 0, `${key} is published`);
    const desc = binding.desc(id, scratch);
    assert.equal(desc.kind, kind, `${key} kind`);
    assert.equal(desc.slotName, 'LAYOUT');
    assert.equal(desc.align, align, `${key} declared align`);
    assert.equal(desc.len, len, `${key} byte length`);
    if (len === 0) {
      assert.equal(desc.ptr, 0, `${key} empty segment uses null ptr`);
    } else {
      assert.equal(desc.ptr % align, 0, `${key} ptr is ${align}-byte aligned`);
    }
    assert.equal(binding.validate(id, kind, len, align), SEGMENT_ERROR.OK, `${key} validates exactly`);
  }
  const rowsSeg = binding.desc(handoff.segmentIds.rowsId, scratch);
  assert.equal(rowsSeg.len % 136, 0, 'LAYOUT_ROWS length is a multiple of 136 B');
  assert.equal(rowsSeg.len / 136, 3);

  // Render-plan core adapter consumes the published segments in one copy each.
  const renderCore = createRenderPlanCoreAdapter(core);
  assert.equal(renderCore.handoffAvailable, true);
  assert.equal(renderCore.coreAbiVersion, 5);
  assert.equal(renderCore.capabilities, 0x7ffffffe);
  assert.deepEqual(renderCore.setStylesFromSegment(rowsId), { ok: true, status: 0, segmentId: rowsId });
  assert.deepEqual(renderCore.setSideTablesFromSegment(ust1Id), { ok: true, status: 0, segmentId: ust1Id });
  assert.deepEqual(
    renderCore.setTreeFromSegments(handoff.segmentIds.treeLinksId, handoff.segmentIds.childrenId),
    { ok: true, status: 0, nodesSegmentId: handoff.segmentIds.treeLinksId, childrenSegmentId: handoff.segmentIds.childrenId },
  );

  ex.air_style_session_free(handle);
});

test('style record words and side tables carry concrete CSS semantics (color, width, grid gap)', () => {
  const ex = freshExports();
  const { handle, records } = resolveGridStyle(ex);
  const root = records[0];
  const childA = records[1];
  const childB = records[2];

  // Root: display:grid (code 7), width 300px (unit 1 px, value f32 300),
  // column-gap 10px, background #123456.
  assert.equal(root[STYLE_V2_WORD.DISPLAY], 7, 'display:grid enum code 7');
  assert.equal(root[STYLE_V2_WORD.WIDTH_UNIT], 1, 'width unit px');
  assertClose(f32Of(root[STYLE_V2_WORD.WIDTH_VALUE]), 300, 'width 300px');
  assert.equal(root[STYLE_V2_WORD.COLUMN_GAP_UNIT], 1);
  assertClose(f32Of(root[STYLE_V2_WORD.COLUMN_GAP_VALUE]), 10, 'column-gap 10px');
  assertClose(f32Of(root[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R]), 0x12 / 255, 'bg r #12');
  assertClose(f32Of(root[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G]), 0x34 / 255, 'bg g #34');
  assertClose(f32Of(root[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B]), 0x56 / 255, 'bg b #56');
  assertClose(f32Of(root[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A]), 1, 'bg a 1');

  // Children: block display (2), heights 50px / 40px, background #abcdef / #fedcba.
  assert.equal(childA[STYLE_V2_WORD.DISPLAY], 2, 'child display:block');
  assert.equal(childA[STYLE_V2_WORD.HEIGHT_UNIT], 1);
  assertClose(f32Of(childA[STYLE_V2_WORD.HEIGHT_VALUE]), 50, 'child A height 50px');
  assertClose(f32Of(childA[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R]), 0xab / 255, 'child A bg r');
  assertClose(f32Of(childA[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G]), 0xcd / 255, 'child A bg g');
  assertClose(f32Of(childA[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B]), 0xef / 255, 'child A bg b');
  assertClose(f32Of(childB[STYLE_V2_WORD.HEIGHT_VALUE]), 40, 'child B height 40px');
  assertClose(f32Of(childB[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R]), 0xfe / 255, 'child B bg r');
  assertClose(f32Of(childB[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G]), 0xdc / 255, 'child B bg g');
  assertClose(f32Of(childB[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B]), 0xba / 255, 'child B bg b');

  // Style core adapter returns the same rows and the decoded UST1 gridTracks row.
  const adapter = createStyleCoreAdapter({ exports: ex, memory: ex.memory });
  const session = adapter.createSession();
  const rulesBytes = rulesToApr1([]);
  const treeBytes = encodeTree(gridSceneAst(), { viewport: { width: 1000, height: 800 } });
  session.registerRules(rulesBytes);
  session.setTree(treeBytes);
  session.resolve();
  const out = session.readOutputs();
  assert.equal(out.nodeCount, 3);
  assert.equal(out.records.length, 3);
  assert.equal(out.records[0][STYLE_V2_WORD.DISPLAY], 7);
  assertClose(f32Of(out.records[1][STYLE_V2_WORD.HEIGHT_VALUE]), 50, 'adapter child A height');
  assert.ok(out.sideBytes.length > 0 && out.sideBytes.length % 4 === 0);
  assert.deepEqual([...out.sideRowCounts], [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0], 'one gridTracks row (kind index 7)');
  const decoded = decodeUst1(out.sideBytes);
  assert.equal(decoded.tables.gridTracks.length, 1);
  session.dispose();
  adapter.dispose();
  ex.air_style_session_free(handle);
});

test('style kernel resolver facade resolves concrete record words through the unified core', () => {
  const ex = freshExports();
  const core = { exports: ex, memory: ex.memory };
  const rulesBytes = rulesToApr1([{ selector: '.a', declarations: { color: '#ff0000', width: '10px' } }]);
  const resolver = createStyleKernelResolver({ core, precompiledRules: rulesBytes });
  try {
    assert.equal(resolver.mode, 'unified-core');
    assert.equal(resolver.abiVersion, 1);
    assert.equal(resolver.recordWords, 128);
    const root = {
      nodeType: 1,
      nodeId: 1,
      tagName: 'DIV',
      parentNode: null,
      childNodes: [],
      textContent: '',
      className: 'a',
      attributes: {},
      style: {},
      flags: 0,
    };
    const resolved = resolver.resolveTree(root, { viewport: { width: 800, height: 600, dpr: 1 } });
    assert.equal(resolved.nodeCount, 1);
    assert.deepEqual(resolved.nodeErrors, []);
    const rec = resolver.getStyleRecordV2(root);
    assert.equal(rec.length, 128);
    assertClose(f32Of(rec[STYLE_V2_PAINT_WORD.COLOR_R]), 1, 'resolved color r #ff0000');
    assertClose(f32Of(rec[STYLE_V2_PAINT_WORD.COLOR_G]), 0, 'resolved color g');
    assertClose(f32Of(rec[STYLE_V2_PAINT_WORD.COLOR_B]), 0, 'resolved color b');
    assertClose(f32Of(rec[STYLE_V2_PAINT_WORD.COLOR_A]), 1, 'resolved color a');
    assert.equal(rec[STYLE_V2_WORD.WIDTH_UNIT], 1, 'resolved width unit px');
    assertClose(f32Of(rec[STYLE_V2_WORD.WIDTH_VALUE]), 10, 'resolved width 10px');
  } finally {
    resolver.dispose();
  }
  assert.equal(resolver.disposed, true);
});

// ---------------------------------------------------------------------------
// 4. Concrete kernel values: color, length, transform, filter, easing
// ---------------------------------------------------------------------------

test('value kernel outputs: literal colors, length units, transform matrices and filter px resolution', () => {
  const ex = freshExports();
  const adapter = createValueCoreAdapter({ exports: ex, memory: ex.memory });

  // Named color table: goldenrod = #daa520.
  const goldenrod = adapter.parseColor('goldenrod');
  assert.ok(goldenrod);
  assertClose(goldenrod.r, 0xda / 255, 'goldenrod r');
  assertClose(goldenrod.g, 0xa5 / 255, 'goldenrod g');
  assertClose(goldenrod.b, 0x20 / 255, 'goldenrod b');
  assertClose(goldenrod.a, 1, 'goldenrod a');

  // 8-digit hex #12ab34cd -> r 0x12, g 0xab, b 0x34, a 0xcd.
  const hex = adapter.parseColor('#12ab34cd');
  assertClose(hex.r, 0x12 / 255, '#12ab34cd r');
  assertClose(hex.g, 0xab / 255, '#12ab34cd g');
  assertClose(hex.b, 0x34 / 255, '#12ab34cd b');
  assertClose(hex.a, 0xcd / 255, '#12ab34cd a');

  // hsl(120, 50%, 50%) -> rgb(0.25, 0.75, 0.25).
  const hsl = adapter.parseColor('hsl(120, 50%, 50%)');
  assertClose(hsl.r, 0.25, 'hsl r');
  assertClose(hsl.g, 0.75, 'hsl g');
  assertClose(hsl.b, 0.25, 'hsl b');
  assertClose(hsl.a, 1, 'hsl a');

  // color-mix(in srgb, red 25%, blue 75%) -> (0.25, 0, 0.75, 1).
  const mix = adapter.parseColor('color-mix(in srgb, red 25%, blue 75%)');
  assertClose(mix.r, 0.25, 'color-mix r');
  assertClose(mix.g, 0, 'color-mix g');
  assertClose(mix.b, 0.75, 'color-mix b');
  assertClose(mix.a, 1, 'color-mix a');

  // Length records: unit code + f32 value (0 px, 1 em, 2 rem, 4 %, 5 vw, 9 calc).
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  assert.deepEqual(adapter.parseLength('2em'), { value: 2, unit: 'em' });
  assert.deepEqual(adapter.parseLength('1rem'), { value: 1, unit: 'rem' });
  assert.deepEqual(adapter.parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(adapter.parseLength('2vw'), { value: 2, unit: 'vw' });
  assert.deepEqual(adapter.parseLength('0'), { value: 0, unit: 'px' });
  const calc = adapter.parseLength('calc(1px + 2px)');
  assert.equal(calc.unit, 'calc');
  assert.equal(calc.expression, 'calc(1px + 2px)');

  // Direct wasm length record: [unit=1 em, f32 2.0, NO_TEXT, 0].
  const staged = new TextEncoder().encode('2em');
  const ptr = u32(ex.air_style_input_ensure(staged.length));
  new Uint8Array(ex.memory.buffer, ptr, staged.length).set(staged);
  assert.equal(ex.air_style_value_parse_length(ptr, staged.length), 0);
  assert.equal(ex.air_style_value_error_code(), 0);
  assert.equal(u32(ex.air_style_value_result_count()), 1);
  assert.equal(u32(ex.air_style_value_result_stride()), 16);
  const lenPtr = u32(ex.air_style_value_result_ptr());
  assert.equal(lenPtr % 4, 0);
  const lenWords = Array.from(new Uint32Array(ex.memory.buffer, lenPtr, 4));
  assert.equal(lenWords[0], 1, 'unit code 1 = em');
  assertClose(f32Of(lenWords[1]), 2, 'em value 2');
  assert.equal(lenWords[2], 0xffffffff, 'NO_TEXT sentinel');
  assert.equal(lenWords[3], 0, 'reserved word 0');

  // Transform matrices: rotate(90deg) -> [0, 1, -1, 0, 0, 0];
  // translate(10px, 20px) scale(2) -> [2, 0, 0, 2, 10, 20].
  assert.deepEqual(adapter.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(adapter.parseTransform('rotate(0.25turn)'), [0, 1, -1, 0, 0, 0], '0.25turn = 90deg');
  assert.deepEqual(adapter.parseTransform('translate(10px, 20px) scale(2)'), [2, 0, 0, 2, 10, 20]);
  assert.deepEqual(adapter.parseTransform('matrix(1, 2, 3, 4, 5, 6)'), [1, 2, 3, 4, 5, 6]);
  const skew = adapter.parseTransform('skew(10deg, 20deg)');
  assertClose(skew[1], Math.tan((20 * Math.PI) / 180), 'skew matrix[1] = tan(ay) = tan(20deg)');
  assertClose(skew[2], Math.tan((10 * Math.PI) / 180), 'skew matrix[2] = tan(ax) = tan(10deg)');
  assert.equal(skew[0], 1);
  assert.equal(skew[3], 1);
  assert.deepEqual(adapter.parseTransform('translateX(50%)'), {
    matrix: [1, 0, 0, 1, 0, 0],
    pctW: [50, 0],
    pctH: [0, 0],
  });

  // Filter list: blur(2vw) at viewport 800 -> 2% * 800 = 16 px; brightness(150%)
  // -> 1.5; drop-shadow offsets resolved to px with color #ff0000.
  assert.deepEqual(adapter.parseFilterList('blur(2vw)', { lengthCtx: { viewport: { width: 800, height: 600 } } }), [
    { type: 'blur', value: 16 },
  ]);
  assert.deepEqual(adapter.parseFilterList('blur(2px) brightness(150%)'), [
    { type: 'blur', value: 2 },
    { type: 'brightness', value: 1.5 },
  ]);
  assert.deepEqual(adapter.parseFilterList('saturate(50%)'), [{ type: 'saturate', value: 0.5 }]);
  assert.deepEqual(adapter.parseFilterList('opacity(0.25)'), [{ type: 'opacity', value: 0.25 }]);
  const dropShadow = adapter.parseFilterList('drop-shadow(1px 2px 3px red)');
  assert.equal(dropShadow.length, 1);
  assert.equal(dropShadow[0].type, 'drop-shadow');
  assert.equal(dropShadow[0].offsetX, 1);
  assert.equal(dropShadow[0].offsetY, 2);
  assert.equal(dropShadow[0].blur, 3);
  assertClose(dropShadow[0].color.r, 1, 'drop-shadow r');
  assertClose(dropShadow[0].color.a, 1, 'drop-shadow a');

  // Memory growth between calls: the adapter re-reads memory.buffer and results
  // stay exact.
  ex.memory.grow(1);
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  const afterGrow = adapter.parseColor('goldenrod');
  assertClose(afterGrow.r, 0xda / 255, 'goldenrod r after memory.grow');
});

test('value kernel ext parsers and render-plan-style provider route: shadows, gradients, clip-path, font-style', () => {
  const ex = freshExports();
  const adapter = createValueCoreAdapter({ exports: ex, memory: ex.memory });

  // Shadow list: two layers with literal offsets and rgba color.
  const shadows = adapter.parseShadowList('1px 2px 3px rgba(255, 0, 0, 0.5), inset 0 0 2px black');
  assert.equal(shadows.length, 2);
  assert.equal(shadows[0].offsetX, 1);
  assert.equal(shadows[0].offsetY, 2);
  assert.equal(shadows[0].blur, 3);
  assert.equal(shadows[0].spread, 0);
  assert.equal(shadows[0].inset, false);
  assertClose(shadows[0].color.r, 1, 'shadow r');
  assertClose(shadows[0].color.a, 0.5, 'shadow a');
  assert.equal(shadows[1].inset, true);
  assert.equal(shadows[1].blur, 2);
  assert.deepEqual(adapter.parseShadowList('none'), []);

  // Font style: oblique 12deg -> 'oblique'; invalid falls back to 'normal' in the
  // adapter's non-strict contract.
  assert.equal(adapter.parseFontStyle('normal'), 'normal');
  assert.equal(adapter.parseFontStyle('italic'), 'italic');
  assert.equal(adapter.parseFontStyle('oblique 12deg'), 'oblique');
  assert.equal(adapter.parseFontStyle('bold'), null, 'non-keyword font-style is rejected (null), not coerced');

  // Gradient: linear-gradient(to right, ...) = 90deg with 2 stops at 0 and 1.
  const gradient = adapter.parseGradient('linear-gradient(to right, red 0%, blue 100%)');
  assert.equal(gradient.type, 'linear');
  assert.equal(gradient.angle, 90);
  assert.equal(gradient.stops.length, 2);
  assert.equal(gradient.stops[0].position, 0);
  assert.equal(gradient.stops[1].position, 1);
  assertClose(gradient.stops[0].color.r, 1, 'stop 0 r');
  assertClose(gradient.stops[1].color.b, 1, 'stop 1 b');

  // Clip path: inset(10% 20%) padding-box -> inset shape, refbox padding-box.
  const clip = adapter.parseClipPath('inset(10% 20%) padding-box');
  assert.equal(clip.type, 'inset');
  assert.deepEqual(clip.top, { type: 'length', value: 10, unit: '%' });
  assert.deepEqual(clip.right, { type: 'length', value: 20, unit: '%' });
  assert.deepEqual(clip.bottom, { type: 'length', value: 10, unit: '%' });
  assert.deepEqual(clip.left, { type: 'length', value: 20, unit: '%' });
  assert.equal(clip.round, null);

  // Background position/size canonical strings and animation shorthand fields.
  assert.equal(adapter.parseBackgroundPosition('left 10px top 20%, center'), 'left 10px top 20%, center center');
  assert.equal(adapter.parseBackgroundSize('cover, 10px 20%'), 'cover, 10px 20%');
  assert.equal(adapter.parseObjectPosition('right 10px'), 'right 10px');
  const anim = adapter.parseAnimationShorthand('fade 1s ease-in 0.5s 2 alternate');
  assert.equal(anim.name, 'fade');
  assert.equal(anim.duration, 1);
  assert.equal(anim.delay, 0.5);
  assert.equal(anim.timingFunction, 'ease-in');
  assert.equal(anim.iterationCount, 2);
  assert.equal(anim.direction, 'alternate');
  const transitions = adapter.parseTransitionShorthand('opacity 200ms linear 50ms, transform 1s ease');
  assert.equal(transitions.length, 2);
  assert.equal(transitions[0].property, 'opacity');
  assertClose(transitions[0].duration, 0.2, 'transition duration 200ms = 0.2s');
  assertClose(transitions[0].delay, 0.05, 'transition delay 50ms = 0.05s');
  assert.equal(transitions[0].timingFunction, 'linear');
  assert.equal(transitions[1].timingFunction, 'ease');

  // render-plan-style routes through the bound value adapter provider; provider
  // is restored in finally so later tests keep the initial provider.
  const initialProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(adapter);
    const deco = normalizeTextDecoration('underline solid 3px #ff0000', { fontSize: 16 });
    assert.deepEqual(deco.color, [1, 0, 0, 1], 'decoration color #ff0000');
    assert.equal(deco.thickness, 3, 'decoration thickness 3px');
    assert.equal(shadowHasPercentageLength('10% 2px 3px red'), true);
    assert.equal(shadowHasPercentageLength('2px 4px 6px rgb(100%, 0%, 0%)'), false);
    assert.deepEqual(normalizeTextShadowLayers('1px 2px 3px rgba(255, 0, 0, 0.5)'), [
      { x: 1, y: 2, blur: 3, color: [1, 0, 0, 0.5] },
    ]);
    assert.equal(normalizeStyle(null, undefined, { fontStyle: 'oblique 12deg' }).fontStyle, 'oblique');
  } finally {
    setValueCoreAdapterProvider(initialProvider);
  }
  assert.equal(getValueCoreAdapterProvider(), initialProvider, 'provider restored after try/finally');
});

test('animation kernel easing samples concrete CSS cubic-bezier values (linear 0.5, ease-in 0.3153568, ease 0.8024034)', () => {
  const ex = freshExports();
  const core = { exports: ex, memory: ex.memory };
  const adapter = createAnimKernelAdapter({ core });
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilities, 0x7ffffffe);
  assert.equal(adapter.hasCapability(0x400), true, 'CAP_ANIM bit set');

  const keyframes = [{
    name: 'fade',
    frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ],
  }];
  const samples = [
    ['linear', 500, 0.5],
    ['linear', 250, 0.25],
    ['linear', 0, 0],
    ['linear', 1000, 1],
    ['ease-in', 500, 0.3153568],
    ['ease', 500, 0.8024034],
  ];
  for (const [timing, timeMs, expected] of samples) {
    const pool = makeStringPool();
    const doc = encodeUst1Doc({
      animations: [{
        entries: [animationEntry(pool, {
          name: 'fade',
          duration: 1,
          delay: 0,
          timing,
          iterationCount: 1,
          direction: 'normal',
          fillMode: 'both',
          playState: 'running',
        })],
      }],
      strings: pool.strings,
    });
    const decoded = decodeUst1Doc(doc);
    const res = adapter.sampleOnce({
      ust1: packUst1SideTables(decoded),
      keyframes: encodeKey1Keyframes({ keyframes }),
      styleRows: [makeStyleRow({ opacity: 0.9, animationsRef: 1 })],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs,
      flags: 1,
    });
    assert.equal(res.status, 0, `sample status for ${timing}@${timeMs}`);
    assert.equal(res.rows.length, 1);
    const fields = decodeSampleRowFields(res.rows[0], res.sideTables || decoded);
    assertClose(fields.opacity, expected, `${timing} @ ${timeMs}ms opacity`, 1e-5);
  }

  // Direct wasm keyframes blob path parity with the adapter (same numbers).
  const pool = makeStringPool();
  const entry = animationEntry(pool, {
    name: 'fade',
    duration: 1,
    delay: 0,
    timing: 'linear',
    iterationCount: 1,
    direction: 'normal',
    fillMode: 'both',
    playState: 'running',
  });
  const doc = encodeUst1Doc({ animations: [{ entries: [entry] }], strings: pool.strings });
  const decoded = decodeUst1Doc(doc);
  const handle = u32(ex.air_anim_session_new());
  assert.notEqual(handle, 0);
  const sideWords = packUst1SideTables(decoded);
  const sidePtr = u32(ex.air_anim_input_ensure(sideWords.length * 4));
  new Uint8Array(ex.memory.buffer, sidePtr, sideWords.length * 4)
    .set(new Uint8Array(sideWords.buffer, sideWords.byteOffset, sideWords.length * 4));
  assert.equal(ex.air_anim_set_side_tables(handle, sidePtr, sideWords.length), 0);
  const keyWords = encodeKey1({ keyframes });
  const keyPtr = u32(ex.air_anim_input_ensure(keyWords.length * 4));
  new Uint8Array(ex.memory.buffer, keyPtr, keyWords.length * 4)
    .set(new Uint8Array(keyWords.buffer, keyWords.byteOffset, keyWords.length * 4));
  assert.equal(ex.air_anim_set_keyframes(handle, keyPtr, keyWords.length), 0);
  const row = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  const node = new Uint32Array([0xffffffff, 0, 0, 1, 0, 0, 0, 0]);
  const base = u32(ex.air_anim_input_ensure(128 * 4 + 8 * 4));
  new Uint8Array(ex.memory.buffer, base, 128 * 4)
    .set(new Uint8Array(row.buffer, row.byteOffset, 128 * 4));
  new Uint8Array(ex.memory.buffer, base + 128 * 4, 8 * 4)
    .set(new Uint8Array(node.buffer, node.byteOffset, 8 * 4));
  assert.equal(ex.air_anim_sample(handle, 500, base, 128, base + 128 * 4, 8, 1), 0);
  assert.equal(ex.air_anim_last_status(handle), 0);
  const count = u32(ex.air_anim_styles_count(handle));
  assert.equal(count, 1);
  const outPtr = u32(ex.air_anim_styles_ptr(handle));
  assert.equal(outPtr % 4, 0);
  const outRow = new Uint32Array(ex.memory.buffer, outPtr, 128).slice();
  assert.equal(outRow[83], 1, 'opacity kind present');
  assertClose(f32Of(outRow[84]), 0.5, 'direct wasm linear 500ms opacity');
  assert.equal(ex.air_anim_session_free(handle), 0);
});

// ---------------------------------------------------------------------------
// 5. Segment lifecycle: monotonic ids, stale generation, release, table full
// ---------------------------------------------------------------------------

test('segment lifecycle: monotonic ids, stale generation, single-use release, epoch bumps, 64-entry table full', () => {
  const ex = freshExports();
  const rulesBytes = rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00', width: '10px' } }]);
  const treeBytes = encodeTree(
    { tagName: 'DIV', style: {}, childNodes: [] },
    { viewport: { width: 1000, height: 800 } },
  );
  const stagedRules = stageStyleBytes(ex, rulesBytes);
  const stagedTree = stageStyleBytes(ex, treeBytes);
  void stagedRules;
  void stagedTree;
  const scratch = u32(ex.air_render_input_ensure_capacity(8));

  assert.equal(u32(ex.air_arena_segment_count()), 0);
  assert.equal(u32(ex.air_arena_segment_epoch()), 0);

  // 32 sessions x 2 style segments fill the 64-entry registry exactly.
  // (air_style_input_ensure resets the shared Style slot cursor, so each call
  // re-stages its bytes immediately before the kernel consumes them.)
  const sessions = [];
  for (let i = 0; i < 32; i += 1) {
    const s = u32(ex.air_style_session_new());
    assert.notEqual(s, 0);
    assert.equal(ex.air_style_register_rules(s, stageStyleBytes(ex, rulesBytes), rulesBytes.length), 0);
    assert.equal(ex.air_style_set_tree(s, stageStyleBytes(ex, treeBytes), treeBytes.length), 0);
    assert.equal(ex.air_style_resolve(s), 0);
    assert.equal(ex.air_style_publish_segments(s), 0, `publish ${i}`);
    sessions.push(s);
  }
  assert.equal(u32(ex.air_arena_segment_count()), 64);
  assert.equal(u32(ex.air_arena_segment_epoch()), 64, 'every publish batch bumps the epoch once');

  // 33rd publish hits the full table: status 31 + TABLE_FULL_OR_OOM(7) = 38,
  // no live entry evicted, no id stored.
  const h33 = u32(ex.air_style_session_new());
  assert.equal(ex.air_style_register_rules(h33, stageStyleBytes(ex, rulesBytes), rulesBytes.length), 0);
  assert.equal(ex.air_style_set_tree(h33, stageStyleBytes(ex, treeBytes), treeBytes.length), 0);
  assert.equal(ex.air_style_resolve(h33), 0);
  assert.equal(ex.air_style_publish_segments(h33), 31 + SEGMENT_ERROR.TABLE_FULL_OR_OOM);
  assert.equal(u32(ex.air_style_segment_id(h33, 1)), 0);
  assert.equal(u32(ex.air_style_segment_id(h33, 2)), 0);
  assert.equal(u32(ex.air_arena_segment_count()), 64);
  assert.equal(u32(ex.air_style_segment_id(sessions[0], 1)) > 0, true, 'prior live segment kept');
  assert.equal(u32(ex.air_style_segment_id(sessions[31], 2)) > 0, true, 'last live segment kept');

  // Stale generation: re-resolve session 0 marks its ids stale (code 5), ptr
  // goes null, segment_id reports 0, and republish allocates fresh monotonic ids.
  const s0 = sessions[0];
  const oldRows = u32(ex.air_style_segment_id(s0, 1));
  assert.equal(ex.air_arena_segment_desc(oldRows, scratch), 0);
  ex.air_style_resolve(s0);
  assert.equal(u32(ex.air_style_segment_id(s0, 1)), 0);
  assert.equal(ex.air_arena_segment_desc(oldRows, scratch), SEGMENT_ERROR.STALE_GENERATION);
  assert.equal(u32(ex.air_arena_segment_ptr(oldRows)), 0);
  assert.equal(ex.air_arena_segment_validate(oldRows, 1, 512, 4), SEGMENT_ERROR.STALE_GENERATION);
  // Release of a stale id fails closed with STALE_GENERATION.
  assert.equal(ex.air_arena_segment_release(oldRows), SEGMENT_ERROR.STALE_GENERATION);
  // Republish succeeds: old ids are reclaimed, new ids continue past 64.
  assert.equal(ex.air_style_publish_segments(s0), 0);
  const newRows = u32(ex.air_style_segment_id(s0, 1));
  const newUst1 = u32(ex.air_style_segment_id(s0, 2));
  assert.ok(newRows > 64 && newUst1 > newRows, 'republished ids are monotonic and never reused');

  // Release is single-use and bumps the epoch; the id is then INVALID_ID.
  const epochBefore = u32(ex.air_arena_segment_epoch());
  const countBefore = u32(ex.air_arena_segment_count());
  assert.equal(ex.air_arena_segment_release(newRows), SEGMENT_ERROR.OK);
  assert.equal(u32(ex.air_arena_segment_epoch()), epochBefore + 1, 'release bumps the epoch');
  assert.equal(u32(ex.air_arena_segment_count()), countBefore - 1);
  assert.equal(ex.air_arena_segment_release(newRows), SEGMENT_ERROR.INVALID_ID, 'second release fails');
  assert.equal(ex.air_arena_segment_desc(newRows, scratch), SEGMENT_ERROR.INVALID_ID);
  assert.equal(u32(ex.air_arena_segment_ptr(newRows)), 0);
  assert.equal(ex.air_arena_segment_validate(newRows, 1, 512, 4), SEGMENT_ERROR.INVALID_ID);
  assert.equal(u32(ex.air_style_segment_id(s0, 1)), 0, 'released id is cleared from the owner slot');

  // Unknown/zero ids fail closed on every registry export.
  for (const badId of [0, 424242, 0xffffffff]) {
    assert.equal(ex.air_arena_segment_desc(badId, scratch), SEGMENT_ERROR.INVALID_ID);
    assert.equal(ex.air_arena_segment_validate(badId, 1, 512, 4), SEGMENT_ERROR.INVALID_ID);
    assert.equal(ex.air_arena_segment_release(badId), SEGMENT_ERROR.INVALID_ID);
    assert.equal(u32(ex.air_arena_segment_ptr(badId)), 0);
  }

  for (const s of sessions.slice(1)) ex.air_style_session_free(s);
  ex.air_style_session_free(s0);
  ex.air_style_session_free(h33);
  assert.equal(u32(ex.air_arena_segment_count()), 0, 'freeing every session stales/clears the registry');
});

// ---------------------------------------------------------------------------
// 6. Negative / fail-closed and fault-injected export wrappers
// ---------------------------------------------------------------------------

test('binding fail-closed: capability, handoff ABI, missing export, memory mismatch and scratch validation', () => {
  const ex = freshExports();
  const core = { exports: ex, memory: ex.memory };
  // WebAssembly exports are non-writable: a fault wrapper is a plain spread copy.
  const descriptor = Object.getOwnPropertyDescriptor(ex, 'air_arena_segment_desc');
  assert.equal(descriptor.writable, false, 'wasm export properties are non-writable');
  assert.equal(descriptor.configurable, false);
  let assignThrew = false;
  try {
    ex.air_arena_segment_desc = () => 0;
  } catch {
    assignThrew = true;
  }
  assert.equal(assignThrew, true, 'assigning over a wasm export throws in strict mode');
  const wrap = (overrides = {}) => ({ ...ex, memory: ex.memory, ...overrides });

  // Capability mask without CAP_ARENA_HANDOFF (0x1000).
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: wrap({ air_core_capabilities: () => 0x7fffeffe }), memory: ex.memory }),
    CORE_HANDOFF_ERROR.CAPABILITY_MISSING,
    (err) => err.details.requiredBit === 0x1000,
  );
  // Reserved bit 0 and unknown high bit fail closed.
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: wrap({ air_core_capabilities: () => 0x7fffffff }), memory: ex.memory }),
    CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
    (err) => err.details.reason === 'reserved-bit-set',
  );
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: wrap({ air_core_capabilities: () => 0xfffffffe }), memory: ex.memory }),
    CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
    (err) => err.details.reason === 'unknown-bits',
  );
  // Retired ABI versions and wrong handoff ABI fail closed.
  for (const abi of [1, 2, 3, 4, 6]) {
    assertHandoffError(
      () => createCoreHandoffBinding({ exports: wrap({ air_core_abi_version: () => abi }), memory: ex.memory }),
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      (err) => err.details.actual === abi,
    );
  }
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: wrap({ air_arena_handoff_abi_version: () => 2 }), memory: ex.memory }),
    CORE_HANDOFF_ERROR.HANDOFF_ABI_MISMATCH,
    (err) => err.details.actual === 2,
  );
  // Missing arena export.
  const missing = wrap();
  delete missing.air_arena_segment_desc;
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: missing, memory: ex.memory }),
    CORE_HANDOFF_ERROR.MISSING_EXPORT,
    (err) => err.details.missing.includes('air_arena_segment_desc'),
  );
  // Memory disagreement / missing memory.
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: ex, memory: new WebAssembly.Memory({ initial: 1 }) }),
    CORE_HANDOFF_ERROR.MEMORY_INVALID,
    (err) => err.details.reason === 'memory-mismatch',
  );
  assertHandoffError(
    () => createCoreHandoffBinding({ exports: { ...ex, memory: undefined } }),
    CORE_HANDOFF_ERROR.MEMORY_INVALID,
  );
  assertHandoffError(() => createCoreHandoffBinding(null), CORE_HANDOFF_ERROR.INVALID_CORE);

  // Scratch validation: required, aligned, in-bounds, and mutually exclusive.
  const binding = createCoreHandoffBinding(core, {
    descScratch: (words) => ex.air_render_input_ensure_capacity(words),
  });
  const noScratch = createCoreHandoffBinding(core);
  assertHandoffError(() => noScratch.tryDesc(1), CORE_HANDOFF_ERROR.SCRATCH_REQUIRED);
  assertHandoffError(() => binding.tryDesc(1, 0), CORE_HANDOFF_ERROR.SCRATCH_INVALID);
  assertHandoffError(
    () => binding.tryDesc(1, 3),
    CORE_HANDOFF_ERROR.SCRATCH_INVALID,
    (err) => err.details.reason === 'misaligned',
  );
  assertHandoffError(
    () => binding.tryDesc(1, ex.memory.buffer.byteLength),
    CORE_HANDOFF_ERROR.SCRATCH_INVALID,
    (err) => err.details.reason === 'out-of-bounds',
  );
  assertHandoffError(() => binding.ptr(-1), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  assertHandoffError(() => binding.ptr('x'), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  assertHandoffError(() => binding.validate(1, 'bogus', 0, 4), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  assertHandoffError(() => binding.validate(1, 1, -1, 4), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  assertHandoffError(
    () => createCoreHandoffBinding(core, { descScratchPtr: 1024, descScratch: () => 1024 }),
    CORE_HANDOFF_ERROR.INVALID_OPTIONS,
  );
});

test('fault-injected export wrappers: nonzero status / typed errors on every handoff, value and render path', () => {
  const ex = freshExports();
  const wrap = (overrides = {}) => ({ ...ex, memory: ex.memory, ...overrides });

  // (a) Binding with a descriptor export that always returns INVALID_ARGUMENT (9).
  const fault9 = createCoreHandoffBinding(
    { exports: wrap({ air_arena_segment_desc: () => 9 }), memory: ex.memory },
    { descScratch: 1024 },
  );
  const try9 = fault9.tryDesc(1);
  assert.deepEqual({ ...try9 }, {
    ok: false,
    status: 9,
    code: 9,
    name: 'INVALID_ARGUMENT',
    segmentError: 9,
    segmentErrorName: 'INVALID_ARGUMENT',
  });
  assertHandoffError(
    () => fault9.desc(1),
    CORE_HANDOFF_ERROR.SEGMENT_ERROR,
    (err) => err.segmentError === 9 && err.segmentErrorName === 'INVALID_ARGUMENT' && err.status === 9,
  );

  // (b) Descriptor export returning success with a wrong id or unknown kind is
  // rejected fail-closed (DESC_INVALID) instead of silently accepted.
  const wrongId = createCoreHandoffBinding(
    {
      exports: wrap({
        air_arena_segment_desc: (id, ptr) => {
          new Uint32Array(ex.memory.buffer, ptr, 8).set([77, 1, 1, 1, 1, 1024, 512, 4]);
          return 0;
        },
      }),
      memory: ex.memory,
    },
    { descScratch: 1024 },
  );
  assertHandoffError(
    () => wrongId.tryDesc(1),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (err) => err.details.reason === 'id-mismatch' && err.details.id === 77,
  );
  const badKind = createCoreHandoffBinding(
    {
      exports: wrap({
        air_arena_segment_desc: (id, ptr) => {
          new Uint32Array(ex.memory.buffer, ptr, 8).set([id, 99, 1, 1, 1, 1024, 512, 4]);
          return 0;
        },
      }),
      memory: ex.memory,
    },
    { descScratch: 1024 },
  );
  assertHandoffError(
    () => badKind.tryDesc(1),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (err) => err.details.reason === 'kind' && err.details.kind === 99,
  );

  // (c) Validate / count / release wrappers propagate non-zero statuses and
  // raw counts without coercing them to success.
  const faultValidate = createCoreHandoffBinding(
    { exports: wrap({ air_arena_segment_validate: () => SEGMENT_ERROR.MISALIGNED }), memory: ex.memory },
  );
  assert.equal(faultValidate.validate(1, 'STYLE_ROWS', 512, 4), SEGMENT_ERROR.MISALIGNED);
  const faultCount = createCoreHandoffBinding(
    { exports: wrap({ air_arena_segment_count: () => 999999 }), memory: ex.memory },
  );
  assert.equal(faultCount.segmentCount(), 999999);

  // (d) Value adapter: status 2 (invalid) and status 11 (OOB) surface typed
  // ValueCoreAdapterError codes, never silent null in strict mode.
  const lenFault = createValueCoreAdapter({
    exports: wrap({ air_style_value_parse_length: () => 2, air_style_value_error_code: () => 2 }),
    memory: ex.memory,
  });
  assert.throws(
    () => lenFault.parseLength('12px', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE
      && err.status === 2,
  );
  assert.equal(lenFault.parseLength('12px'), null, 'non-strict invalid contract stays null');
  const colorFault = createValueCoreAdapter({
    exports: wrap({ air_style_value_parse_color: () => 11, air_style_value_error_code: () => 11 }),
    memory: ex.memory,
  });
  assert.throws(
    () => colorFault.parseColor('red', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && err.status === 11,
  );
  const throwFault = createValueCoreAdapter({
    exports: wrap({ air_style_value_parse_length: () => { throw new Error('kernel trap'); } }),
    memory: ex.memory,
  });
  assert.throws(
    () => throwFault.parseLength('12px'),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // (e) Direct value parse error statuses on the real core: 1 empty, 2 rejected,
  // 3 invalid UTF-8, 11 OOB span, 12 misaligned pointer; buffers cleared.
  const realEx = freshExports();
  const bad = new TextEncoder().encode('not-a-length');
  const badPtr = u32(realEx.air_style_input_ensure(bad.length));
  new Uint8Array(realEx.memory.buffer, badPtr, bad.length).set(bad);
  assert.equal(realEx.air_style_value_parse_length(badPtr, bad.length), 2);
  assert.equal(u32(realEx.air_style_value_error_code()), 2);
  assert.equal(u32(realEx.air_style_value_result_count()), 0);
  assert.equal(u32(realEx.air_style_value_result_ptr()), 0);
  assert.equal(realEx.air_style_value_parse_length(badPtr, 0), 1, 'empty input status 1');
  const badUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
  const utf8Ptr = u32(realEx.air_style_input_ensure(3));
  new Uint8Array(realEx.memory.buffer, utf8Ptr, 3).set(badUtf8);
  assert.equal(realEx.air_style_value_parse_length(utf8Ptr, 3), 3, 'invalid UTF-8 status 3');
  assert.equal(realEx.air_style_value_parse_length(badPtr + 1, bad.length - 1), 12, 'misaligned status 12');
  assert.equal(realEx.air_style_value_parse_length(realEx.memory.buffer.byteLength, 1), 11, 'OOB status 11');

  // (f) Render-plan core adapter handoff failures: typed HANDOFF_REJECTED with
  // protocolError + segmentError, INVALID_INPUT for id 0, and KERNEL_INVALID_HANDLE
  // for status 1. A fault-injected export returning 2 keeps the failure typed.
  const core = { exports: ex, memory: ex.memory };
  const renderCore = createRenderPlanCoreAdapter(core);
  assert.throws(
    () => renderCore.setStylesFromSegment(0),
    (err) => err instanceof RenderPlanCoreError && err.code === RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => renderCore.setStylesFromSegment(424242),
    (err) => err instanceof RenderPlanCoreError
      && err.code === RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED
      && err.protocolError === 'handoff-invalid-id'
      && err.segmentError === SEGMENT_ERROR.INVALID_ID
      && err.status === 2,
  );
  assert.throws(
    () => renderCore.setSideTablesFromSegment(424242),
    (err) => err instanceof RenderPlanCoreError
      && err.code === RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED
      && err.protocolError === 'handoff-invalid-id',
  );
  assert.throws(
    () => renderCore.setTreeFromSegments(424242, 424243),
    (err) => err instanceof RenderPlanCoreError
      && err.code === RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED
      && err.protocolError === 'handoff-invalid-id',
  );
  const rpFault2 = createRenderPlanCoreAdapter({
    exports: wrap({ air_render_set_styles_from_segment: () => 2 }),
    memory: ex.memory,
  });
  assert.throws(
    () => rpFault2.setStylesFromSegment(1),
    (err) => err instanceof RenderPlanCoreError
      && err.code === RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED
      && err.status === 2,
  );
  const rpHandleFault = createRenderPlanCoreAdapter({
    exports: wrap({ air_render_set_styles_from_segment: () => 1 }),
    memory: ex.memory,
  });
  assert.throws(
    () => rpHandleFault.setStylesFromSegment(1),
    (err) => err instanceof RenderPlanCoreError && err.code === RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_HANDLE,
  );

  // (g) Direct render export protocol errors on the real core: unknown id gives
  // status 2 + 'handoff-invalid-id' and leaves last_status at 0; bad handle 1.
  const rh = u32(ex.air_render_session_new());
  assert.notEqual(rh, 0);
  assert.equal(ex.air_render_set_styles_from_segment(rh, 424242), 2);
  const errLen = u32(ex.air_render_protocol_error_len(rh));
  const errPtr = u32(ex.air_render_protocol_error_ptr(rh));
  assert.equal(
    new TextDecoder().decode(new Uint8Array(ex.memory.buffer, errPtr, errLen)),
    'handoff-invalid-id',
  );
  assert.equal(ex.air_render_last_status(rh), 0);
  assert.equal(ex.air_render_set_styles_from_segment(0, 1), 1, 'invalid handle status 1');
  assert.equal(ex.air_render_session_free(rh), 1);

  // (h) Layout handoff consumer/producer failures: id 0 is INVALID, unknown id is
  // REJECTED (44 + INVALID_ID = 45), bad handle is 32, publish without output 33.
  const engine = createRustLayout({ layoutCore: core });
  const layoutHandle = u32(ex.air_layout_session_new());
  assert.equal(ex.air_layout_publish_segments(layoutHandle), 33, 'publish before layout is SESSION_NOT_READY');
  assert.equal(ex.air_layout_publish_segments(0), 32, 'publish with bad handle');
  assert.equal(u32(ex.air_layout_segment_id(0, 3)), 0);
  assert.throws(
    () => engine.layoutTree({ tag: 'DIV', tagName: 'DIV', childNodes: [], children: [], styleRecordV2: null }, {
      viewport: { width: 100, height: 100 },
      handoff: { styleRowsSegmentId: 0 },
    }),
    (err) => err instanceof RustLayoutError && err.code === 'AIR_LAYOUT_HANDOFF_INVALID',
  );
  assert.equal(ex.air_layout_session_free(layoutHandle), undefined, 'session_free is a void export');

  // (i) Animation adapter fault: invalid keyframes blob and out-of-range flags
  // throw typed AnimKernelAdapterError codes.
  const anim = createAnimKernelAdapter({ core });
  const pool = makeStringPool();
  const entry = animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' });
  const decoded = decodeUst1Doc(encodeUst1Doc({ animations: [{ entries: [entry] }], strings: pool.strings }));
  assert.throws(
    () => anim.sampleOnce({
      ust1: packUst1SideTables(decoded),
      keyframes: new Uint32Array([1, 2, 3]),
      styleRows: [makeStyleRow({ animationsRef: 1 })],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 0,
      flags: 1,
    }),
    (err) => err instanceof AnimKernelAdapterError && err.code === ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
  );
  assert.throws(
    () => anim.sampleOnce({ ust1: packUst1SideTables(decoded), timeMs: 0, styleRows: [], nodeRows: [], flags: 16 }),
    (err) => err instanceof AnimKernelAdapterError && err.code === ANIM_KERNEL_ERROR.INVALID_FLAGS,
  );
});

// ---------------------------------------------------------------------------
// 7. Hygiene: kernel-only imports, LF-only, deterministic execution
// ---------------------------------------------------------------------------

test('source hygiene: LF-only test file, no JS oracle imports, deterministic kernel-only paths', () => {
  const src = readFileSync(TEST_SOURCE_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'test file must stay LF-only (0 CR chars)');

  // Kernel-only imports: every static specifier must match the exact allowlist.
  const allowedImports = new Set([
    '../air-anim-kernel/wasm.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-contracts/ust1-codec.mjs',
    '../../src/air-style/kernel-tree-encode.mjs',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-kernel-core/handoff-segments.mjs',
    '../../src/air-layout/rust-layout.mjs',
    '../../src/air-runtime/anim-kernel-adapter.mjs',
    '../../src/air-runtime/render-plan-core.mjs',
    '../../src/air-runtime/render-plan-style.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../src/air-style/style-core-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    'node:assert/strict',
    'node:fs',
    'node:test',
    'node:url',
  ]);
  const specifiers = [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, 'test file has imports');
  for (const spec of specifiers) {
    assert.equal(allowedImports.has(spec), true, `test import ${spec} is allowlisted`);
  }
  assert.deepEqual(specifiers.slice().sort(), [...allowedImports].sort(), 'test imports match the exact kernel allowlist');
  assert.equal(allowedImports.has('./evil-external-value-parser.mjs'), false, 'allowlist rejects an unknown parser specifier');
  // The only style modules imported are the kernel adapters / selector / resolver facade.
  const styleImports = specifiers.filter((spec) => /air-style\//.test(spec));
  assert.deepEqual(styleImports.sort(), [
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/kernel-tree-encode.mjs',
    '../../src/air-style/selector.mjs',
    '../../src/air-style/style-core-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
  ], 'exactly five air-style imports (selector, style-core-adapter, value-core-adapter, kernel-resolver, kernel-tree-encode)');

  // No dynamic code generation and no test skips.
  assert.doesNotMatch(src, /\beval\s*\(/);
  assert.doesNotMatch(src, /\bnew\s+Function\s*\(/);
  assert.doesNotMatch(src, /\btest\.skip\b/);
  assert.doesNotMatch(src, /\bdescribe\.skip\b/);

  // The committed wasm artifact the tests load exists and has the pinned surface.
  assert.ok(WASM_BYTES.length > 0);
  assert.deepEqual(Array.from(WASM_BYTES.subarray(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const core = loadCoreWasm({ wasmBytes: WASM_BYTES, abi: 5 });
  assert.equal(core.capabilities, 0x7ffffffe);
  assert.equal(core.exports.air_core_abi_version(), 5);
});
