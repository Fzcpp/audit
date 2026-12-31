/**
 * M202 negative matrix + ABI lifecycle for `crates/audit-svg-kernel`:
 * wasm module shape, 9-export surface, session/handle contract, input
 * staging caps, atomic set_input, and typed SVG1 decode / option errors.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  el,
  text,
  packSvg1,
  buildSvg1,
  nodeRow,
  wordView,
  minimalSvg1Words,
  SVG1_MAGIC,
  SVG1_VERSION,
  HEADER_WORDS,
  NODE_STRIDE,
  ATTR_STRIDE,
  STYLE_STRIDE,
  CUSTOM_STRIDE,
} from './svg1-pack.mjs';
import {
  wasmBytes,
  wasmModule,
  wasmExports,
  WASM_PATH,
  EXPECTED_FUNCTION_EXPORTS,
  EXPECTED_ALL_EXPORTS,
  ABI_VERSION,
  CAP_SVG,
  SVG1_ERROR,
  OPTION_ERROR,
  STATUS_OK,
  STATUS_BAD_HANDLE,
  STATUS_INVALID_ARGUMENT,
  STATUS_BAD_POINTER,
  STATUS_INPUT_NOT_SET,
  newSession,
  freeSession,
  stageWords,
  readOutput,
  runRust,
} from './svg-kernel-wasm.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = join(HERE, '..', '..', 'crates', 'audit-svg-kernel');

function statusOf(words) {
  const r = runRust(words);
  return { setStatus: r.setStatus, lastStatus: r.setLastStatus, serializeStatus: r.serializeStatus };
}

function assertSetError(name, words, expectedCode) {
  const r = runRust(words);
  assert.equal(r.setStatus, expectedCode, `${name}: expected status ${expectedCode}, got ${r.setStatus}`);
  assert.equal(r.setLastStatus, expectedCode, `${name}: last_status must record ${expectedCode}`);
}

function assertSetOk(name, words) {
  const r = runRust(words);
  assert.equal(r.setStatus, STATUS_OK, `${name}: set_input status`);
  assert.equal(r.serializeStatus, STATUS_OK, `${name}: serialize status`);
  return r;
}

// Base packed stream with nodes, attrs, styles, customs, string pool, options.
function packBase() {
  const pathNode = el('path', { d: 'M0 0', fill: 'red', style: 'stroke: blue; --x: #fff' }, [text('hi')]);
  const root = el('svg', { viewBox: '0 0 10 10' }, [pathNode]);
  const words = packSvg1(root, {
    width: 24,
    color: '#123456',
    customProps: { '--p': '#111' },
    resolveStyle: new Map([[pathNode, { fill: '#0f0', 'font-size': '12px' }]]),
  });
  return { root, pathNode, words };
}

test('wasm module shape: valid header, 0 imports, unified core exposes 15 air_svg_* exports and memory', () => {
  const bytes = readFileSync(WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  assert.ok(bytes.length > 0, WASM_PATH + " must exist and be non-empty");
  assert.deepEqual(Array.from(bytes.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], "wasm magic + version 1");
  assert.deepEqual(WebAssembly.Module.imports(module), [], "wasm32 build must have 0 imports");
  const exports = WebAssembly.Module.exports(module);
  assert.equal(exports.filter((e) => e.kind === "function" && e.name.startsWith("air_svg_")).length, 15, "15 air_svg_* functions on unified core");
  assert.equal(exports.filter((e) => e.kind === "memory" && e.name === "memory").length, 1, "1 memory export");
  assert.equal(wasmExports.air_svg_abi_version(), ABI_VERSION);
  assert.equal(ABI_VERSION, 1);
  assert.equal(CAP_SVG, 0x200);
});test('crate hygiene: contract constants and export names stay pinned in source/README', () => {
  const libRs = readFileSync(join(CRATE_DIR, 'src', 'lib.rs'), 'utf8').replace(/\r\n?/g, '\n');
  const coreRs = readFileSync(join(CRATE_DIR, 'src', 'core_embed.rs'), 'utf8').replace(/\r\n?/g, '\n');
  const readme = readFileSync(join(CRATE_DIR, 'README.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.match(libRs, /pub const ABI_VERSION: u32 = 1;/);
  assert.match(libRs, /pub const CAP_SVG: u32 = 0x200;/);
  assert.match(libRs, /pub const SVG1_MAGIC: u32 = 0x3147_5653;/);
  assert.match(libRs, /pub const SVG1_VERSION: u32 = 1;/);
  assert.match(libRs, /pub const SVG1_HEADER_WORDS: usize = 20;/);
  assert.match(libRs, /pub const SVG1_NODE_STRIDE: usize = 16;/);
  assert.match(libRs, /pub const SVG1_ATTR_STRIDE: usize = 3;/);
  assert.match(libRs, /pub const SVG1_STYLE_STRIDE: usize = 3;/);
  assert.match(libRs, /pub const SVG1_CUSTOM_STRIDE: usize = 2;/);
  assert.match(libRs, /pub const SVG1_STRING_POOL_MAX_BYTES: usize = 64 \* 1024 \* 1024;/);
  for (const name of EXPECTED_FUNCTION_EXPORTS) {
    assert.ok(coreRs.includes(`"${name}"`), `core_embed.rs must list export ${name}`);
    assert.ok(readme.includes(name), `README.md must document export ${name}`);
  }
  assert.match(coreRs, /pub const EXPORT_FUNCTION_COUNT: usize = 9;/);
  assert.match(coreRs, /pub const CAPABILITY_BIT: u32 = crate::CAP_SVG;/);
});

test('session lifecycle: new/free handles, bad handle statuses, handle reuse', () => {
  const h1 = newSession();
  assert.notEqual(h1, 0);
  assert.equal(wasmExports.air_svg_last_status(h1), STATUS_OK);
  assert.equal(freeSession(h1), STATUS_OK);
  assert.equal(freeSession(h1), STATUS_BAD_HANDLE);
  assert.equal(freeSession(0), STATUS_BAD_HANDLE);
  const h2 = newSession();
  assert.equal(h2, h1, 'freed handle slot is reused');
  freeSession(h2);

  assert.equal(wasmExports.air_svg_serialize(0), STATUS_BAD_HANDLE);
  assert.equal(wasmExports.air_svg_last_status(0), STATUS_BAD_HANDLE);
  assert.equal(wasmExports.air_svg_output_len(0), 0);
  assert.equal(wasmExports.air_svg_output_ptr(0), 0);
  const ptr = stageWords(minimalSvg1Words());
  assert.equal(wasmExports.air_svg_set_input(0, ptr, minimalSvg1Words().length), STATUS_BAD_HANDLE);
  assert.equal(wasmExports.air_svg_set_input(999, ptr, 3), STATUS_BAD_HANDLE);
});

test('serialize before set_input returns STATUS_INPUT_NOT_SET; output buffer empty', () => {
  const h = newSession();
  try {
    assert.equal(wasmExports.air_svg_output_ptr(h), 0);
    assert.equal(wasmExports.air_svg_output_len(h), 0);
    assert.equal(wasmExports.air_svg_serialize(h), STATUS_INPUT_NOT_SET);
    assert.equal(wasmExports.air_svg_last_status(h), STATUS_INPUT_NOT_SET);
    assert.equal(wasmExports.air_svg_output_ptr(h), 0);
  } finally {
    freeSession(h);
  }
});

test('minimal svg snapshot serializes to the standalone xmlns-only root', () => {
  const words = minimalSvg1Words();
  const r = assertSetOk('minimal', words);
  assert.equal(r.text, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal(r.bytes.length, r.text.length);
});

test('input staging: ensure cap (64 MiB fail-closed), null ptr, out-of-bounds ptr, empty input', () => {
  assert.notEqual(wasmExports.air_svg_input_ensure(16), 0);
  assert.equal(wasmExports.air_svg_input_ensure(64 * 1024 * 1024 + 4), 0, 'over 64 MiB must fail closed');

  const h = newSession();
  try {
    assert.equal(wasmExports.air_svg_set_input(h, 0, 4), STATUS_INVALID_ARGUMENT);
    assert.equal(wasmExports.air_svg_last_status(h), STATUS_INVALID_ARGUMENT);
    // out-of-bounds pointer (4 words starting at the last 4 bytes)
    const memLen = wasmExports.memory.buffer.byteLength;
    assert.equal(wasmExports.air_svg_set_input(h, memLen - 4, 4), STATUS_BAD_POINTER);
    assert.equal(wasmExports.air_svg_last_status(h), STATUS_BAD_POINTER);
    // zero-word input decodes as a truncated header
    assert.equal(wasmExports.air_svg_set_input(h, 0, 0), SVG1_ERROR.TRUNCATED_HEADER);
    assert.equal(wasmExports.air_svg_last_status(h), SVG1_ERROR.TRUNCATED_HEADER);
  } finally {
    freeSession(h);
  }
});

test('set_input rejects word counts over the 64 MiB cap with typed 123 before reading', () => {
  const h = newSession();
  try {
    const words = minimalSvg1Words();
    const ptr = stageWords(words);
    const overCap = 16 * 1024 * 1024 + 1;
    assert.equal(wasmExports.air_svg_set_input(h, ptr, overCap), SVG1_ERROR.INPUT_TOO_LARGE);
    assert.equal(wasmExports.air_svg_last_status(h), SVG1_ERROR.INPUT_TOO_LARGE);
    assert.equal(wasmExports.air_svg_set_input(h, ptr, 0xffffffff), SVG1_ERROR.INPUT_TOO_LARGE);
    // the session stays usable for a valid snapshot afterwards
    assert.equal(wasmExports.air_svg_set_input(h, ptr, words.length), STATUS_OK);
    assert.equal(wasmExports.air_svg_serialize(h), STATUS_OK);
    assert.equal(
      new TextDecoder().decode(readOutput(h).bytes),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
  } finally {
    freeSession(h);
  }
});

test('set_input is atomic: a failed snapshot keeps the previous input and output', () => {
  const h = newSession();
  try {
    const good = minimalSvg1Words();
    const ptr = stageWords(good);
    assert.equal(wasmExports.air_svg_set_input(h, ptr, good.length), STATUS_OK);
    assert.equal(wasmExports.air_svg_serialize(h), STATUS_OK);
    const before = readOutput(h).bytes;

    const bad = wordView(good).setU32(0, 0xdeadbeef).toWords();
    const ptr2 = stageWords(bad);
    assert.equal(wasmExports.air_svg_set_input(h, ptr2, bad.length), SVG1_ERROR.BAD_MAGIC);
    assert.equal(wasmExports.air_svg_last_status(h), SVG1_ERROR.BAD_MAGIC);
    // previous snapshot still serializes identically
    assert.equal(wasmExports.air_svg_serialize(h), STATUS_OK);
    assert.deepEqual(Array.from(readOutput(h).bytes), Array.from(before));
  } finally {
    freeSession(h);
  }
});

test('multi-session isolation: interleaved inputs, independent outputs and free', () => {
  const h1 = newSession();
  const h2 = newSession();
  try {
    assert.notEqual(h1, h2);
    const w1 = minimalSvg1Words();
    const w2 = packSvg1(el('svg', { viewBox: '0 0 8 8' }, [el('rect', { width: '2', height: '2' })]));
    const p1 = stageWords(w1);
    assert.equal(wasmExports.air_svg_set_input(h1, p1, w1.length), STATUS_OK);
    const p2 = stageWords(w2);
    assert.equal(wasmExports.air_svg_set_input(h2, p2, w2.length), STATUS_OK);
    assert.equal(wasmExports.air_svg_serialize(h1), STATUS_OK);
    assert.equal(wasmExports.air_svg_serialize(h2), STATUS_OK);
    const o1 = new TextDecoder().decode(readOutput(h1).bytes);
    const o2 = new TextDecoder().decode(readOutput(h2).bytes);
    assert.equal(o1, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    assert.match(o2, /width="8" height="8"/);
    assert.equal(freeSession(h1), STATUS_OK);
    assert.equal(wasmExports.air_svg_serialize(h2), STATUS_OK);
    assert.match(new TextDecoder().decode(readOutput(h2).bytes), /<rect width="2" height="2"\/>/);
  } finally {
    freeSession(h1);
    freeSession(h2);
  }
});

test('unaligned input pointer is decoded byte-wise without alignment assumptions', () => {
  const words = minimalSvg1Words();
  const byteLen = words.length * 4;
  const base = wasmExports.air_svg_input_ensure(byteLen + 8);
  assert.notEqual(base, 0);
  const unaligned = base + 1;
  const view = new DataView(wasmExports.memory.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(unaligned + i * 4, words[i] >>> 0, true);
  const h = newSession();
  try {
    assert.equal(wasmExports.air_svg_set_input(h, unaligned, words.length), STATUS_OK);
    assert.equal(wasmExports.air_svg_serialize(h), STATUS_OK);
    assert.equal(new TextDecoder().decode(readOutput(h).bytes), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  } finally {
    freeSession(h);
  }
});

test('deterministic output across repeated runs', () => {
  const { words } = packBase();
  const a = runRust(words);
  const b = runRust(words);
  assert.equal(a.setStatus, STATUS_OK);
  assert.equal(a.serializeStatus, STATUS_OK);
  assert.deepEqual(Array.from(a.bytes), Array.from(b.bytes));
});

// ---------- SVG1 decode negative matrix ----------

test('header negative matrix: magic/version/flags/totalWords/reserved/options/sections/gap', () => {
  const { words } = packBase();
  const v = () => wordView(words);

  assertSetError('bad magic', v().setU32(0, 0x31475654).toWords(), SVG1_ERROR.BAD_MAGIC);
  assertSetError('bad version', v().setU32(1, 2).toWords(), SVG1_ERROR.UNSUPPORTED_VERSION);
  assertSetError('unknown flag bit4', v().setU32(2, 0x10).toWords(), SVG1_ERROR.UNKNOWN_FLAGS);
  assertSetError('totalWords mismatch', v().setU32(3, words.length + 1).toWords(), SVG1_ERROR.TOTAL_WORDS_MISMATCH);
  assertSetError('reserved0 nonzero', v().setU32(15, 7).toWords(), SVG1_ERROR.RESERVED_WORD_NON_ZERO);

  // option id / flag consistency
  assertSetError('flag clear id nonzero', v().setU32(2, v().u32(2) & ~1).toWords(), SVG1_ERROR.OPTION_FIELD_INCONSISTENT);
  assertSetError('flag set id zero', v().setU32(16, 0).toWords(), SVG1_ERROR.OPTION_FIELD_INCONSISTENT);
  assertSetError('option id out of range', v().setU32(17, 999).toWords(), SVG1_ERROR.OPTION_FIELD_INCONSISTENT);

  // sections
  assertSetError('node offset in header', v().setU32(5, 10).toWords(), SVG1_ERROR.SECTION_OUT_OF_BOUNDS);
  assertSetError('pool offset out of bounds', v().setU32(13, words.length).toWords(), SVG1_ERROR.SECTION_OUT_OF_BOUNDS);
  assertSetError('attr overlaps nodes', v().setU32(7, v().u32(5)).toWords(), SVG1_ERROR.SECTION_OVERLAP);

  // gap word: append an uncovered non-zero word
  const gap = words.slice();
  gap.push(0x1234);
  gap[3] = gap.length;
  assertSetError('gap word nonzero', gap, SVG1_ERROR.GAP_WORD_NON_ZERO);

  // pool word count off by +1 (extra zero word appended)
  const poolPlus = words.slice();
  poolPlus.push(0);
  poolPlus[3] = poolPlus.length;
  poolPlus[14] = v().u32(14) + 1;
  assertSetError('pool size mismatch', poolPlus, SVG1_ERROR.STRING_POOL_SIZE_MISMATCH);
});

test('string pool negative matrix: padding, utf8, duplicate, size cap', () => {
  // minimal: strings = ['svg'] (3 bytes + 1 pad byte)
  const min = minimalSvg1Words();
  const v = () => wordView(min);
  const poolOff = v().u32(13);
  const padSet = v().setU32(poolOff + 1, (v().u32(poolOff + 1) | 0xff000000) >>> 0).toWords();
  assertSetError('pool padding nonzero', padSet, SVG1_ERROR.STRING_POOL_PADDING_NON_ZERO);

  const badUtf8 = v().setU32(poolOff + 1, 0x0000feff).toWords();
  assertSetError('invalid utf8', badUtf8, SVG1_ERROR.INVALID_UTF8);

  const dup = buildSvg1({
    nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1 })],
    strings: ['svg', 'svg'],
  });
  assertSetError('duplicate string', dup, SVG1_ERROR.DUPLICATE_STRING);

  const huge = v().setU32(poolOff, 64 * 1024 * 1024 + 1).toWords();
  assertSetError('string pool too large', huge, SVG1_ERROR.STRING_POOL_TOO_LARGE);
});

test('node row negative matrix: root, parent, types, ranges, reserved', () => {
  const { words } = packBase();
  const v = () => wordView(words);
  const nodeOff = v().u32(5);
  const row = (i) => nodeOff + i * NODE_STRIDE;

  // root parent must be -1
  assertSetError('root parent 0', v().setI32(row(0), 0).toWords(), SVG1_ERROR.ROOT_INVALID);
  // root tag must be svg
  const rootWrongTag = buildSvg1({
    nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 2 })],
    strings: ['svg', 'g'],
  });
  assertSetError('root tag not svg', rootWrongTag, SVG1_ERROR.ROOT_INVALID);
  const rootNotElement = buildSvg1({
    nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 3, textStringId: 1 })],
    strings: ['hello'],
  });
  assertSetError('root not element', rootNotElement, SVG1_ERROR.ROOT_INVALID);

  // child row parent must be < row
  assertSetError('parent >= row', v().setI32(row(1), 5).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  assertSetError('non-root parent -1', v().setI32(row(1), -1).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  // flags/reserved
  assertSetError('node flags nonzero', v().setU32(row(1) + 13, 1).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  assertSetError('node reserved0', v().setU32(row(1) + 14, 1).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  assertSetError('node reserved1', v().setU32(row(1) + 15, 1).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  // node type
  assertSetError('bad node type', v().setU32(row(1) + 4, 2).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  // element with text id
  assertSetError('element textStringId', v().setU32(row(1) + 8, 1).toWords(), SVG1_ERROR.NODE_ROW_INVALID);
  // element tag uppercase
  const upper = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 1 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 1, tagStringId: 2 }),
    ],
    strings: ['svg', 'G'],
  });
  assertSetError('uppercase tag', upper, SVG1_ERROR.NODE_ROW_INVALID);
  // element tag empty
  const emptyTag = buildSvg1({
    nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1 })],
    strings: [''],
  });
  assertSetError('empty root tag', emptyTag, SVG1_ERROR.NODE_ROW_INVALID);
  // text node with tag / no text / children
  const textWithTag = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 1 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 3, tagStringId: 2, textStringId: 3 }),
    ],
    strings: ['svg', 't', 'hi'],
  });
  assertSetError('text with tag', textWithTag, SVG1_ERROR.NODE_ROW_INVALID);
  const textNoId = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 1 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 3, textStringId: 0 }),
    ],
    strings: ['svg'],
  });
  assertSetError('text no string id', textNoId, SVG1_ERROR.NODE_ROW_INVALID);
  const textWithChild = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 1 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 3, textStringId: 2, childStart: 1, childCount: 1 }),
    ],
    strings: ['svg', 'hi'],
  });
  assertSetError('text with child', textWithChild, SVG1_ERROR.NODE_ROW_INVALID);
  // attr range overflow
  const { words: withAttrs } = (() => {
    const words = packBase().words;
    return { words };
  })();
  const va = () => wordView(withAttrs);
  const nodeOffA = va().u32(5);
  assertSetError(
    'attr range overflow',
    va().setU32(nodeOffA + NODE_STRIDE + 7, 999).toWords(),
    SVG1_ERROR.NODE_ROW_INVALID,
  );
});

test('child link negative matrix: range, parent mismatch, duplicate, orphan', () => {
  // child range out of bounds
  const range = buildSvg1({
    nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 2 })],
    strings: ['svg'],
  });
  assertSetError('child range oob', range, SVG1_ERROR.CHILD_LINK_INVALID);

  // child parent mismatch: node 2 claims parent 1 but root lists both
  const mismatch = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 2 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 1, tagStringId: 2 }),
      nodeRow({ parent: 1, nodeId: 2, nodeType: 1, tagStringId: 2 }),
    ],
    strings: ['svg', 'g'],
  });
  assertSetError('child parent mismatch', mismatch, SVG1_ERROR.CHILD_LINK_INVALID);

  // duplicate child reference
  const dup = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 2 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 1, tagStringId: 2 }),
      nodeRow({ parent: 0, nodeId: 2, nodeType: 1, tagStringId: 2 }),
    ],
    strings: ['svg', 'g'],
  });
  // overwrite the second child index to point at row 1 again
  const dv = wordView(dup);
  const nodeOff = dv.u32(5);
  dv.setU32(nodeOff + NODE_STRIDE, 1); // root.child_start stays 1; child rows are 1,2 → make child_start 1 count 2 and rewrite row 2's parent? simpler: set root child_start=1 count=2 with children 1,2 is valid; instead set count 2 start 1 and make node rows: children indices are implicit 1..3? No: CSR children are indices child_start..child_start+count = 1,2. To duplicate, set child_start=1, count=2 with nodeCount=2 → out of range. Use nodeCount=3 and child_start=1 count=2 gives children 1,2 distinct.
  // Build a real duplicate: 3 nodes, root children are row indices 1 and 1 -> needs count=2 start=1 but indices are consecutive 1,2, so duplicates cannot be expressed via CSR except by overlapping ranges? Two parents listing the same child:
  const sharedChild = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 2 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 1, tagStringId: 2, childStart: 3, childCount: 1 }),
      nodeRow({ parent: 0, nodeId: 2, nodeType: 1, tagStringId: 2, childStart: 3, childCount: 1 }),
      nodeRow({ parent: 1, nodeId: 3, nodeType: 1, tagStringId: 2 }),
    ],
    strings: ['svg', 'g'],
  });
  assertSetError('shared child duplicate', sharedChild, SVG1_ERROR.CHILD_LINK_INVALID);

  // orphan node
  const orphan = buildSvg1({
    nodes: [
      nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: 1 }),
      nodeRow({ parent: 0, nodeId: 1, nodeType: 1, tagStringId: 2 }),
      nodeRow({ parent: 0, nodeId: 2, nodeType: 1, tagStringId: 2 }),
    ],
    strings: ['svg', 'g'],
  });
  assertSetError('orphan node', orphan, SVG1_ERROR.CHILD_LINK_INVALID);
});

function chainNodes(count) {
  const nodes = [];
  nodes.push(nodeRow({
    parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, childStart: 1, childCount: count > 1 ? 1 : 0,
  }));
  for (let i = 1; i < count; i += 1) {
    nodes.push(nodeRow({
      parent: i - 1,
      nodeId: i,
      nodeType: 1,
      tagStringId: 1,
      childStart: i + 1,
      childCount: i < count - 1 ? 1 : 0,
    }));
  }
  return nodes;
}

test('tree depth > 512 rejected fail-closed', () => {
  // 514 nodes: root at depth 0, last node at depth 513 (> MAX_DEPTH 512)
  const tooDeep = buildSvg1({ nodes: chainNodes(514), strings: ['svg'] });
  assertSetError('tree too deep', tooDeep, SVG1_ERROR.TREE_TOO_DEEP);
  // 513 nodes: last node at depth 512 is accepted
  const atLimit = buildSvg1({ nodes: chainNodes(513), strings: ['svg'] });
  assertSetOk('depth 512', atLimit);
});

test('attr/style/custom row negative matrix', () => {
  const mk = ({ attrs = [], styles = [], customs = [], strings = ['svg', 'x', 'y'] } = {}) => buildSvg1({
    nodes: [nodeRow({
      parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1,
      attrStart: 0, attrCount: attrs.length,
      styleStart: 0, styleCount: styles.length,
      customStart: 0, customCount: customs.length,
    })],
    attrs,
    styles,
    customs,
    strings,
  });

  assertSetError('attr name id 0', mk({ attrs: [[0, 2, 0]] }), SVG1_ERROR.ATTR_ROW_INVALID);
  assertSetError('attr value id 0', mk({ attrs: [[2, 0, 0]] }), SVG1_ERROR.ATTR_ROW_INVALID);
  assertSetError('attr id out of range', mk({ attrs: [[99, 2, 0]] }), SVG1_ERROR.ATTR_ROW_INVALID);
  assertSetError('attr flags bit1', mk({ attrs: [[2, 3, 2]] }), SVG1_ERROR.ATTR_ROW_INVALID);
  assertSetError('attr colon flag missing', mk({ attrs: [[2, 3, 0]], strings: ['svg', 'xlink:href', 'y'] }), SVG1_ERROR.ATTR_ROW_INVALID);
  assertSetError('attr colon flag unexpected', mk({ attrs: [[2, 3, 1]] }), SVG1_ERROR.ATTR_ROW_INVALID);

  assertSetError('style prop id 0', mk({ styles: [[0, 2, 0]] }), SVG1_ERROR.STYLE_ROW_INVALID);
  assertSetError('style value id 0', mk({ styles: [[2, 0, 0]] }), SVG1_ERROR.STYLE_ROW_INVALID);
  assertSetError('style flags nonzero', mk({ styles: [[2, 3, 1]] }), SVG1_ERROR.STYLE_ROW_INVALID);

  assertSetError('custom name not --', mk({ customs: [[2, 3]], strings: ['svg', 'paper', 'x'] }), SVG1_ERROR.CUSTOM_ROW_INVALID);
  assertSetError('custom value id 0', mk({ customs: [[2, 0]], strings: ['svg', '--x'] }), SVG1_ERROR.CUSTOM_ROW_INVALID);
  assertSetError('custom id out of range', mk({ customs: [[9, 2]] }), SVG1_ERROR.CUSTOM_ROW_INVALID);
});


test('wasm32 usize wrap: 0xFFFFFFFF row counts return typed 116/118 instead of trap or accept', () => {
  // Base doc carries one attr, one style and one custom row. For each range set
  // start=1 with count=0xFFFFFFFF: start+count wraps to 0 in 32-bit usize, so an
  // unchecked wasm32 build accepts the row (or traps later on slice 1..0).
  const base = buildSvg1({
    nodes: [nodeRow({
      parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1,
      attrStart: 0, attrCount: 1,
      styleStart: 0, styleCount: 1,
      customStart: 0, customCount: 1,
    })],
    attrs: [[2, 3, 0]],
    styles: [[2, 3, 0]],
    customs: [[4, 3]],
    strings: ['svg', 'fill', '#fff', '--x'],
  });
  assertSetOk('overflow base', base);
  const row = wordView(base).u32(5);
  const withRange = (startOff, countOff) => {
    const dv = wordView(base);
    dv.setU32(row + startOff, 1);
    dv.setU32(row + countOff, 0xFFFFFFFF);
    return dv.toWords();
  };
  assertSetError('attr count wrap', withRange(6, 7), SVG1_ERROR.NODE_ROW_INVALID);
  assertSetError('style count wrap', withRange(9, 10), SVG1_ERROR.NODE_ROW_INVALID);
  assertSetError('custom count wrap', withRange(11, 12), SVG1_ERROR.NODE_ROW_INVALID);
  assertSetError('child count wrap', withRange(1, 2), SVG1_ERROR.CHILD_LINK_INVALID);
});

test('option errors: invalid width/height/color/overrideColor map to 200..203', () => {
  const mkOpt = ({ width = null, height = null, color = null, overrideColor = null } = {}) => {
    const strings = ['svg'];
    const sid = (s) => { strings.push(s); return strings.length; };
    let flags = 0;
    let wId = 0; let hId = 0; let cId = 0; let oId = 0;
    if (width !== null) { flags |= 1; wId = sid(width); }
    if (height !== null) { flags |= 2; hId = sid(height); }
    if (color !== null) { flags |= 4; cId = sid(color); }
    if (overrideColor !== null) { flags |= 8; oId = sid(overrideColor); }
    return buildSvg1({
      flags,
      nodes: [nodeRow({ parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1 })],
      strings,
      widthStringId: wId,
      heightStringId: hId,
      colorStringId: cId,
      overrideColorStringId: oId,
    });
  };
  for (const bad of ['wide', '-5', '', '   ', '5em', '1.2.3']) {
    assertSetError(`width ${JSON.stringify(bad)}`, mkOpt({ width: bad }), OPTION_ERROR.INVALID_WIDTH_OPTION);
    assertSetError(`height ${JSON.stringify(bad)}`, mkOpt({ height: bad }), OPTION_ERROR.INVALID_HEIGHT_OPTION);
  }
  assertSetError('color unsafe', mkOpt({ color: 'javascript:alert(1)' }), OPTION_ERROR.INVALID_COLOR_OPTION);
  assertSetError('color empty', mkOpt({ color: '' }), OPTION_ERROR.INVALID_COLOR_OPTION);
  assertSetError('color unresolved var', mkOpt({ color: 'var(--missing)' }), OPTION_ERROR.INVALID_COLOR_OPTION);
  assertSetError('overrideColor currentColor', mkOpt({ overrideColor: 'currentColor' }), OPTION_ERROR.INVALID_OVERRIDE_COLOR_OPTION);
  assertSetError('overrideColor unsafe', mkOpt({ overrideColor: 'url(x)' }), OPTION_ERROR.INVALID_OVERRIDE_COLOR_OPTION);

  // valid edge strings accepted (JS normalizeDimOption accepts 0px / .5%)
  for (const ok of ['48', '48px', '50%', '0px', '.5%']) {
    assertSetOk(`width ${ok}`, mkOpt({ width: ok }));
  }
  assertSetOk('color currentColor is treated as none', mkOpt({ color: 'currentColor' }));
});

test('valid root with all option kinds resolves color var against root CustomRows', () => {
  const strings = ['svg', '--ink', '#123456', 'var(--ink)', '#00ff00', '48'];
  const words = buildSvg1({
    flags: 4 | 8 | 1,
    nodes: [nodeRow({
      parent: -1, nodeId: 0, nodeType: 1, tagStringId: 1, customStart: 0, customCount: 1,
    })],
    customs: [[2, 3]],
    strings,
    widthStringId: 6,
    colorStringId: 4,
    overrideColorStringId: 5,
  });
  const r = assertSetOk('root custom var option', words);
  assert.equal(r.text, '<svg xmlns="http://www.w3.org/2000/svg" color="#00ff00" width="48"/>');
});

// ---------- header stringCount (word 12) bounds ----------

function stageWordsOn(exports, words) {
  const ptr = exports.air_svg_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'staging buffer must be available');
  const view = new DataView(exports.memory.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(ptr + i * 4, words[i] >>> 0, true);
  return ptr;
}

function freshKernel() {
  return new WebAssembly.Instance(wasmModule, {}).exports;
}

test('header stringCount above stringPoolWordCount returns typed 110 without trap or instance poisoning', () => {
  const base = minimalSvg1Words();
  const poolWords = wordView(base).u32(14);
  assert.equal(poolWords, 2, 'minimal pool: byteLength word + one padded data word');
  const extremes = [
    poolWords + 1,
    0x00100000,
    0x00ffffff,
    0x04000000,
    0x10000000,
    0x40000000,
    0x7fffffff,
    0x80000000,
    0xfffffffe,
    0xffffffff,
  ];

  for (const value of extremes) {
    const h = newSession();
    assert.notEqual(h, 0);
    try {
      const bad = wordView(base).setU32(12, value).toWords();
      const ptr = stageWords(bad);
      assert.equal(
        wasmExports.air_svg_set_input(h, ptr, bad.length),
        SVG1_ERROR.STRING_POOL_SIZE_MISMATCH,
        `stringCount 0x${value.toString(16)} must be typed 110`,
      );
      assert.equal(wasmExports.air_svg_last_status(h), SVG1_ERROR.STRING_POOL_SIZE_MISMATCH);
      // the same handle and the shared instance stay usable after rejection
      const good = minimalSvg1Words();
      const gptr = stageWords(good);
      assert.equal(wasmExports.air_svg_set_input(h, gptr, good.length), STATUS_OK);
      assert.equal(wasmExports.air_svg_serialize(h), STATUS_OK);
      assert.equal(
        new TextDecoder().decode(readOutput(h).bytes),
        '<svg xmlns="http://www.w3.org/2000/svg"/>',
      );
    } finally {
      freeSession(h);
    }
  }

  // A pristine instance hit with 0xFFFFFFFF keeps session_new/set_input alive
  // (the pre-fix trap poisoned every later call on the shared instance).
  const ex = freshKernel();
  const badWords = wordView(base).setU32(12, 0xffffffff).toWords();
  const h = ex.air_svg_session_new();
  assert.notEqual(h, 0);
  const badPtr = stageWordsOn(ex, badWords);
  assert.equal(ex.air_svg_set_input(h, badPtr, badWords.length), SVG1_ERROR.STRING_POOL_SIZE_MISMATCH);
  assert.equal(ex.air_svg_last_status(h), SVG1_ERROR.STRING_POOL_SIZE_MISMATCH);
  const goodPtr = stageWordsOn(ex, base);
  assert.equal(ex.air_svg_set_input(h, goodPtr, base.length), STATUS_OK);
  assert.equal(ex.air_svg_serialize(h), STATUS_OK);
  const h2 = ex.air_svg_session_new();
  assert.notEqual(h2, 0);
  assert.equal(ex.air_svg_session_free(h2), STATUS_OK);
  assert.equal(ex.air_svg_session_free(h), STATUS_OK);
});

test('header stringCount memory-amplification guard: huge counts on a tiny blob do not grow linear memory', () => {
  const base = minimalSvg1Words();
  for (const value of [0x04000000, 0x00100000, 0x00ffffff, 0xffffffff]) {
    const ex = freshKernel();
    const h = ex.air_svg_session_new();
    assert.notEqual(h, 0);
    try {
      const bad = wordView(base).setU32(12, value).toWords();
      const ptr = stageWordsOn(ex, bad);
      const before = ex.memory.buffer.byteLength;
      const status = ex.air_svg_set_input(h, ptr, bad.length);
      const after = ex.memory.buffer.byteLength;
      assert.equal(status, SVG1_ERROR.STRING_POOL_SIZE_MISMATCH, `stringCount 0x${value.toString(16)}`);
      assert.ok(
        after - before <= 1024 * 1024,
        `decoding stringCount 0x${value.toString(16)} grew memory by ${after - before} B (before ${before}, after ${after})`,
      );
      const good = minimalSvg1Words();
      const gptr = stageWordsOn(ex, good);
      assert.equal(ex.air_svg_set_input(h, gptr, good.length), STATUS_OK);
      assert.equal(ex.air_svg_serialize(h), STATUS_OK);
    } finally {
      ex.air_svg_session_free(h);
    }
  }
});

test('single-word mutation sweep: no header/row/pool word mutation traps the kernel', () => {
  const { words: richWords } = packBase();
  const docs = [minimalSvg1Words(), richWords];
  const values = [0, 1, 0x00100000, 0x40000000, 0x7fffffff, 0x80000000, 0xffffffff];
  const ex = freshKernel();
  for (const base of docs) {
    for (let i = 0; i < base.length; i += 1) {
      for (const value of values) {
        const mutated = base.slice();
        mutated[i] = value >>> 0;
        const h = ex.air_svg_session_new();
        assert.notEqual(h, 0);
        try {
          const ptr = stageWordsOn(ex, mutated);
          const status = ex.air_svg_set_input(h, ptr, mutated.length);
          assert.equal(ex.air_svg_last_status(h), status);
          assert.ok(
            status === STATUS_OK || (status >= 100 && status <= 123) || (status >= 200 && status <= 203),
            `unexpected status ${status} for word ${i} = 0x${value.toString(16)}`,
          );
          if (status === STATUS_OK) {
            const ser = ex.air_svg_serialize(h);
            assert.ok(
              ser === STATUS_OK || (ser >= 200 && ser <= 203),
              `unexpected serialize status ${ser} for word ${i} = 0x${value.toString(16)}`,
            );
          }
        } finally {
          ex.air_svg_session_free(h);
        }
      }
    }
  }
});
