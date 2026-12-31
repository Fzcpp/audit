// M142: StyleRecord v2 schema rev 1 consumption in the layout kernel.
//
// Covers words 120..125 (displayOverride, textOverflow, verticalAlign unit/value,
// fontChainId, transformPctFlags) alongside rev 0 records:
//   - rev 0 parity: rev 1 words produce the same layout/output as the AIRS side
//     table fields (1 display override, 18 text-overflow/ellipsis, 19 transform
//     pct flags, 20 numeric vertical-align);
//   - precedence: non-zero rev 1 words win over conflicting AIRS fields, unset
//     rev 1 words fall back to AIRS during migration;
//   - strict validation: enum/unit/value/flag/reserved/schema errors fail closed
//     atomically in set_tree and apply_delta.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const NAN32 = 0x7fc00000;

const OUTPUT_STRIDE = 136;
const LINE_STRIDE = 40;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_FLAGS_OUT = 116;
const OUT_OFF_TRANSFORM_PCT_FLAGS = 124;
const OUT_OFF_EXTERNAL_NODE_ID = 132;
const LINE_OFF_NODE_ROW = 0;
const LINE_OFF_END_CHAR = 12;
const LINE_OFF_FLAGS = 36;
const LINE_OFF_W = 24;

const ERR_OK = 0;
const ERR_STYLE_DECODE = 11;

const OUT_FLAG_ELLIPSIS = 1 << 4;
const OUT_FLAG_PCT_TRANSFORM = 1 << 7;
const LINE_FLAG_ELLIPSIS = 1 << 2;
const NODE_HAS_TEXT = 1 << 0;

const W_SCHEMA_REV = 0;
const W_DISPLAY = 1;
const W_OVERFLOW = 4;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_LINE_HEIGHT_KIND = 77;
const W_LINE_HEIGHT_VALUE = 78;
const W_WHITE_SPACE = 80;
const W_TRANSFORM_REF = 110;
const W_REV1_DISPLAY_OVERRIDE = 120;
const W_REV1_TEXT_OVERFLOW = 121;
const W_REV1_VERTICAL_ALIGN_UNIT = 122;
const W_REV1_VERTICAL_ALIGN_VALUE = 123;
const W_REV1_FONT_CHAIN_ID = 124;
const W_REV1_TRANSFORM_PCT_FLAGS = 125;
const W_REV1_RESERVED_0 = 126;
const W_REV1_RESERVED_1 = 127;

const SCHEMA_REV_0 = 0;
const SCHEMA_REV_1 = 1;
const UNIT_PX = 1;
const LINE_HEIGHT_KIND_PX = 2;
const DISPLAY_BLOCK = 2;
const DISPLAY_INLINE_BLOCK = 4;
const DISPLAY_TABLE = 9;
const DISPLAY_TABLE_CELL = 13;
const WHITE_SPACE_NOWRAP = 2;
const OVERFLOW_HIDDEN = 2;

const SIDE_MAGIC = 0x41495253;
const SIDE_VERSION = 1;
const F_DISPLAY_OVERRIDE = 1;
const F_TEXT_OVERFLOW = 18;
const F_TRANSFORM_PCT_FLAGS = 19;
const F_VERTICAL_ALIGN = 20;
const D_TABLE_ROW = 14;
const SIDE_TEXT_OVERFLOW_CLIP = 1;
const SIDE_TEXT_OVERFLOW_ELLIPSIS = 2;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}

function newWords() {
  return new Array(128).fill(0);
}

function setPx(words, unitWord, valueWord, value) {
  words[unitWord] = UNIT_PX;
  words[valueWord] = f32Bits(value);
}

function makeRev1(words) {
  words[W_SCHEMA_REV] = SCHEMA_REV_1;
  return words;
}

function blockStyle(width, height) {
  const words = newWords();
  words[W_DISPLAY] = DISPLAY_BLOCK;
  setPx(words, W_WIDTH_UNIT, W_WIDTH_VALUE, width);
  setPx(words, W_HEIGHT_UNIT, W_HEIGHT_VALUE, height);
  return words;
}

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), {});
  return instance.exports;
}

function makeArena(api) {
  let pos = 0;
  const view = () => new DataView(api.memory.buffer);
  return {
    api,
    reserve(bytes) {
      const base = api.air_layout_input_ensure_capacity(bytes + 64);
      assert.notEqual(base, 0);
      assert.equal(base % 4, 0);
      pos = base;
    },
    alloc(bytes) {
      pos = (pos + 3) & ~3;
      const ptr = pos;
      pos += bytes;
      return ptr;
    },
    zero(ptr, bytes) {
      new Uint8Array(api.memory.buffer, ptr, bytes).fill(0);
    },
    bytes(ptr, data) {
      new Uint8Array(api.memory.buffer, ptr, data.length).set(data);
    },
    u32(ptr, value) {
      view().setUint32(ptr, value >>> 0, true);
    },
    i32(ptr, value) {
      view().setInt32(ptr, value | 0, true);
    },
    f32(ptr, value) {
      view().setFloat32(ptr, value, true);
    },
    u16(ptr, value) {
      view().setUint16(ptr, value, true);
    },
  };
}

function writeHeader(arena, ptr, opts) {
  const {
    nodeCount,
    styleCount,
    textRunCount = 0,
    fontAssetId = FONT_ASSET_NONE,
    viewportW = 300,
    viewportH = 200,
  } = opts;
  arena.zero(ptr, 48);
  arena.u32(ptr, V2_ABI_VERSION);
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, viewportW);
  arena.f32(ptr + 12, viewportH);
  arena.f32(ptr + 16, 16);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, textRunCount);
  arena.u32(ptr + 32, fontAssetId);
  arena.f32(ptr + 36, 0);
  arena.f32(ptr + 40, 0);
  arena.f32(ptr + 44, 1);
}

function writeStyleWords(arena, ptr, words) {
  arena.zero(ptr, 512);
  for (let word = 0; word < 128; word += 1) {
    if (words[word] !== 0) arena.u32(ptr + word * 4, words[word]);
  }
}

function writeSession(api, arena, { styles, nodes, textRunCount = 0, viewportW = 300, viewportH = 200, expectOk = true }) {
  const n = nodes.length;
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: n, styleCount: styles.length, textRunCount, viewportW, viewportH });
  const parent = arena.alloc(Math.max(1, n) * 4);
  const styleId = arena.alloc(Math.max(1, n) * 4);
  const flags = arena.alloc(Math.max(1, n) * 4);
  const textRunId = arena.alloc(Math.max(1, n) * 4);
  const intrinsicW = arena.alloc(Math.max(1, n) * 4);
  const intrinsicH = arena.alloc(Math.max(1, n) * 4);
  const colSpan = arena.alloc(Math.max(1, n) * 2);
  const rowSpan = arena.alloc(Math.max(1, n) * 2);
  const external = arena.alloc(Math.max(1, n) * 4);
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    arena.i32(parent + i * 4, node.parent);
    arena.u32(styleId + i * 4, node.style);
    arena.u32(flags + i * 4, node.flags || 0);
    arena.u32(textRunId + i * 4, node.textRunId === undefined ? NONE_TEXT_RUN : node.textRunId);
    arena.f32(intrinsicW + i * 4, 0);
    arena.f32(intrinsicH + i * 4, 0);
    arena.u16(colSpan + i * 2, 1);
    arena.u16(rowSpan + i * 2, 1);
    arena.u32(external + i * 4, node.external);
  }
  const styleTable = arena.alloc(Math.max(1, styles.length) * 512);
  for (let i = 0; i < styles.length; i += 1) writeStyleWords(arena, styleTable + i * 512, styles[i]);
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  const rc = api.air_layout_set_tree(
    handle,
    header,
    parent,
    styleId,
    flags,
    textRunId,
    intrinsicW,
    intrinsicH,
    colSpan,
    rowSpan,
    external,
    styleTable,
  );
  if (expectOk) assert.equal(rc, ERR_OK, 'set_tree succeeds');
  return { handle, header, rc };
}

function sideStream(records) {
  const out = [SIDE_MAGIC, SIDE_VERSION, records.length];
  for (const [styleId, fields] of records) {
    out.push(styleId, fields.length);
    for (const [fieldId, payload] of fields) out.push(fieldId, payload.length, ...payload);
  }
  return out;
}

function writeSideWords(arena, list) {
  const ptr = arena.alloc(list.length * 4);
  for (let i = 0; i < list.length; i += 1) arena.u32(ptr + i * 4, list[i]);
  return ptr;
}

function setSide(api, arena, handle, records) {
  const list = sideStream(records);
  const ptr = writeSideWords(arena, list);
  assert.equal(api.air_layout_set_side_tables(handle, ptr, list.length), ERR_OK, 'side tables accepted');
}

function relayout(api, session) {
  assert.equal(api.air_layout_relayout(session.handle, session.header, 0, 0), ERR_OK, 'relayout succeeds');
}

function writeTextDesc(arena, ptr, opts) {
  const {
    runId = 0,
    bytesPtr,
    bytesLen,
    fontAssetId = FONT_ASSET_NONE,
    advancesPtr = 0,
    advancesLen = 0,
    metrics = null,
  } = opts;
  arena.zero(ptr, 72);
  arena.u32(ptr, runId);
  arena.u32(ptr + 8, bytesPtr);
  arena.u32(ptr + 12, bytesLen);
  arena.u32(ptr + 16, fontAssetId);
  arena.u32(ptr + 20, NAN32);
  arena.u32(ptr + 24, 1);
  arena.u32(ptr + 28, advancesPtr);
  arena.u32(ptr + 32, advancesLen);
  arena.u32(ptr + 36, metrics ? 1 : 0);
  if (metrics) {
    arena.f32(ptr + 40, metrics.ascent);
    arena.f32(ptr + 44, metrics.descent);
    arena.f32(ptr + 48, metrics.normalLineHeight);
    arena.f32(ptr + 52, metrics.lineAscent);
    arena.f32(ptr + 56, metrics.lineBoxHeight);
    arena.u32(ptr + 60, NAN32);
    arena.f32(ptr + 64, metrics.xHeight);
  }
}

function stageTextRun(api, arena, handle, text, advances, metrics, runId = 0) {
  const bytes = Buffer.from(text, 'utf8');
  const bytesPtr = arena.alloc(bytes.length);
  arena.bytes(bytesPtr, bytes);
  const advancesPtr = arena.alloc(advances.length * 4);
  for (let i = 0; i < advances.length; i += 1) arena.f32(advancesPtr + i * 4, advances[i]);
  const desc = arena.alloc(72);
  writeTextDesc(arena, desc, {
    runId,
    bytesPtr,
    bytesLen: bytes.length,
    advancesPtr,
    advancesLen: advances.length,
    metrics,
  });
  assert.equal(api.air_layout_stage_text_run(handle, desc), ERR_OK, 'stage text run succeeds');
}

function readRows(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  const dv = new DataView(api.memory.buffer);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * OUTPUT_STRIDE;
    rows.push({
      rectBorder: [0, 1, 2, 3].map((k) => dv.getFloat32(base + OUT_OFF_RECT_BORDER + k * 4, true)),
      flagsOut: dv.getUint32(base + OUT_OFF_FLAGS_OUT, true) >>> 0,
      transformPctFlags: dv.getUint32(base + OUT_OFF_TRANSFORM_PCT_FLAGS, true) >>> 0,
      externalNodeId: dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true) >>> 0,
    });
  }
  return rows;
}

function readLines(api, handle) {
  const count = api.air_layout_lines_count(handle) >>> 0;
  const ptr = api.air_layout_lines_ptr(handle) >>> 0;
  const dv = new DataView(api.memory.buffer);
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * LINE_STRIDE;
    lines.push({
      nodeRow: dv.getUint32(base + LINE_OFF_NODE_ROW, true) >>> 0,
      endChar: dv.getUint32(base + LINE_OFF_END_CHAR, true) >>> 0,
      flags: dv.getUint32(base + LINE_OFF_FLAGS, true) >>> 0,
      w: dv.getFloat32(base + LINE_OFF_W, true),
    });
  }
  return lines;
}

function snapshot(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const outPtr = api.air_layout_output_ptr(handle) >>> 0;
  const output = count > 0 ? Array.from(new Uint8Array(api.memory.buffer, outPtr, count * OUTPUT_STRIDE)) : [];
  const lineCount = api.air_layout_lines_count(handle) >>> 0;
  const linePtr = api.air_layout_lines_ptr(handle) >>> 0;
  const lines = lineCount > 0 ? Array.from(new Uint8Array(api.memory.buffer, linePtr, lineCount * LINE_STRIDE)) : [];
  return { output, lines, count, lineCount };
}

function near(actual, expected, tol, what) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${what}: expected ${expected} ± ${tol}, got ${actual}`,
  );
}

async function relayoutOnce(api, arena, spec) {
  const session = writeSession(api, arena, spec);
  if (spec.side) setSide(api, arena, session.handle, spec.side);
  if (spec.textRuns) {
    for (const run of spec.textRuns) {
      stageTextRun(api, arena, session.handle, run.text, run.advances, run.metrics, run.runId || 0);
    }
  }
  relayout(api, session);
  return session;
}

// ---------------------------------------------------------------------------
// 1. displayOverride (word 120) parity + precedence
// ---------------------------------------------------------------------------

function tableFixture(makeRow) {
  const table = newWords();
  table[W_DISPLAY] = DISPLAY_TABLE;
  setPx(table, W_WIDTH_UNIT, W_WIDTH_VALUE, 200);
  const cell1 = newWords();
  cell1[W_DISPLAY] = DISPLAY_TABLE_CELL;
  setPx(cell1, W_WIDTH_UNIT, W_WIDTH_VALUE, 100);
  setPx(cell1, W_HEIGHT_UNIT, W_HEIGHT_VALUE, 10);
  const cell2 = newWords();
  cell2[W_DISPLAY] = DISPLAY_TABLE_CELL;
  setPx(cell2, W_WIDTH_UNIT, W_WIDTH_VALUE, 80);
  setPx(cell2, W_HEIGHT_UNIT, W_HEIGHT_VALUE, 15);
  return {
    styles: [blockStyle(300, 20), table, makeRow(), cell1, cell2],
    nodes: [
      { parent: -1, style: 0, external: 20 },
      { parent: 0, style: 1, external: 21 },
      { parent: 1, style: 2, external: 22 },
      { parent: 2, style: 3, external: 23 },
      { parent: 2, style: 4, external: 24 },
    ],
  };
}

test('rev1 word120 displayOverride table-row matches AIRS field 1 and wins over conflicts', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);

  const rev0Row = () => {
    const words = newWords();
    words[W_DISPLAY] = DISPLAY_BLOCK;
    return words;
  };
  const rev1Row = () => {
    const words = rev0Row();
    words[W_SCHEMA_REV] = SCHEMA_REV_1;
    words[W_REV1_DISPLAY_OVERRIDE] = D_TABLE_ROW;
    return words;
  };

  arena.reserve(131072);
  const rev0Fixture = tableFixture(rev0Row);
  const rev0 = await relayoutOnce(api, arena, {
    ...rev0Fixture,
    side: [[2, [[F_DISPLAY_OVERRIDE, [D_TABLE_ROW]]]]],
  });
  const rev1Fixture = tableFixture(rev1Row);
  const rev1 = await relayoutOnce(api, arena, rev1Fixture);
  assert.deepEqual(snapshot(api, rev1.handle), snapshot(api, rev0.handle), 'rev1 displayOverride parity with AIRS field 1');
  const rev1Rows = readRows(api, rev1.handle);
  near(rev1Rows[3].rectBorder[2], (100 * 200) / 180, 1e-3, 'cell1 auto width');
  near(rev1Rows[4].rectBorder[2], (80 * 200) / 180, 1e-3, 'cell2 auto width');

  // Conflicting AIRS display override (table-cell, 21) must not beat rev1 word120.
  const conflictFixture = tableFixture(rev1Row);
  const conflict = await relayoutOnce(api, arena, {
    ...conflictFixture,
    side: [[2, [[F_DISPLAY_OVERRIDE, [21]]]]],
  });
  assert.deepEqual(snapshot(api, conflict.handle), snapshot(api, rev1.handle), 'rev1 displayOverride wins over conflicting AIRS');

  api.air_layout_session_free(rev0.handle);
  api.air_layout_session_free(rev1.handle);
  api.air_layout_session_free(conflict.handle);
});

// ---------------------------------------------------------------------------
// 2. transformPctFlags (word 125) precedence + fallback
// ---------------------------------------------------------------------------

test('rev1 word125 transformPctFlags wins over AIRS field 19 and falls back when unset', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(131072);

  const makeChild = (rev1, flags) => {
    const words = blockStyle(10, 10);
    if (rev1) words[W_SCHEMA_REV] = SCHEMA_REV_1;
    words[W_TRANSFORM_REF] = 7;
    if (flags !== undefined) words[W_REV1_TRANSFORM_PCT_FLAGS] = flags;
    return words;
  };
  const nodes = [
    { parent: -1, style: 0, external: 100 },
    { parent: 0, style: 1, external: 101 },
    { parent: 0, style: 2, external: 102 },
    { parent: 0, style: 3, external: 103 },
  ];
  const styles = [
    blockStyle(200, 100),
    makeChild(true, 9), // rev1 nonzero (9) vs AIRS 1 -> rev1 wins
    makeChild(true, 0), // rev1 zero -> AIRS 9 fallback
    makeChild(false, undefined), // rev0 -> AIRS 9 parity
  ];
  const session = await relayoutOnce(api, arena, {
    styles,
    nodes,
    side: [
      [1, [[F_TRANSFORM_PCT_FLAGS, [1]]]],
      [2, [[F_TRANSFORM_PCT_FLAGS, [9]]]],
      [3, [[F_TRANSFORM_PCT_FLAGS, [9]]]],
    ],
  });
  const rows = readRows(api, session.handle);
  assert.equal(rows[1].transformPctFlags, 9, 'rev1 word125 wins over conflicting AIRS field 19');
  assert.equal((rows[1].flagsOut & OUT_FLAG_PCT_TRANSFORM) !== 0, true);
  assert.equal(rows[2].transformPctFlags, 9, 'rev1 zero falls back to AIRS field 19');
  assert.equal((rows[2].flagsOut & OUT_FLAG_PCT_TRANSFORM) !== 0, true);
  assert.equal(rows[3].transformPctFlags, 9, 'rev0 uses AIRS field 19 unchanged');
  assert.equal((rows[3].flagsOut & OUT_FLAG_PCT_TRANSFORM) !== 0, true);

  // rev1-only row without any AIRS field 19 still emits its flags.
  const rev1Only = await relayoutOnce(api, arena, {
    styles: [blockStyle(200, 100), makeChild(true, 5)],
    nodes: nodes.slice(0, 2),
  });
  const onlyRows = readRows(api, rev1Only.handle);
  assert.equal(onlyRows[1].transformPctFlags, 5);
  assert.equal((onlyRows[1].flagsOut & OUT_FLAG_PCT_TRANSFORM) !== 0, true);

  api.air_layout_session_free(session.handle);
  api.air_layout_session_free(rev1Only.handle);
});

// ---------------------------------------------------------------------------
// 3. textOverflow (word 121) ellipsis parity + precedence
// ---------------------------------------------------------------------------

function ellipsisFixture(rev1Mode) {
  const root = newWords();
  root[W_DISPLAY] = DISPLAY_BLOCK;
  setPx(root, W_WIDTH_UNIT, W_WIDTH_VALUE, 32);
  root[W_OVERFLOW] = OVERFLOW_HIDDEN;
  root[W_WHITE_SPACE] = WHITE_SPACE_NOWRAP;
  const textStyle = newWords();
  textStyle[W_DISPLAY] = DISPLAY_INLINE_BLOCK;
  textStyle[W_WHITE_SPACE] = WHITE_SPACE_NOWRAP;
  if (rev1Mode !== undefined) {
    textStyle[W_SCHEMA_REV] = SCHEMA_REV_1;
    textStyle[W_REV1_TEXT_OVERFLOW] = rev1Mode;
  }
  return {
    styles: [root, textStyle],
    nodes: [
      { parent: -1, style: 0, external: 100 },
      { parent: 0, style: 1, external: 101, flags: NODE_HAS_TEXT, textRunId: 0 },
    ],
    textRunCount: 1,
    textRuns: [{
      text: 'abcdef',
      advances: [10, 10, 10, 10, 10, 10],
      metrics: { ascent: 14, descent: 4, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, xHeight: 7 },
    }],
  };
}

test('rev1 word121 textOverflow ellipsis matches AIRS field 18 and clip wins over conflicting AIRS', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(131072);

  const rev0 = await relayoutOnce(api, arena, {
    ...ellipsisFixture(undefined),
    side: [[1, [[F_TEXT_OVERFLOW, [SIDE_TEXT_OVERFLOW_ELLIPSIS, f32Bits(10)]]]]],
  });
  const rev1 = await relayoutOnce(api, arena, {
    ...ellipsisFixture(SIDE_TEXT_OVERFLOW_ELLIPSIS),
    side: [[1, [[F_TEXT_OVERFLOW, [SIDE_TEXT_OVERFLOW_ELLIPSIS, f32Bits(10)]]]]],
  });
  const rev0Snap = snapshot(api, rev0.handle);
  const rev1Snap = snapshot(api, rev1.handle);
  assert.deepEqual(rev1Snap.output, rev0Snap.output, 'rev1 ellipsis output parity with AIRS field 18');
  assert.deepEqual(rev1Snap.lines, rev0Snap.lines, 'rev1 ellipsis line parity with AIRS field 18');
  const rows = readRows(api, rev1.handle);
  const lines = readLines(api, rev1.handle);
  assert.notEqual(rows[1].flagsOut & OUT_FLAG_ELLIPSIS, 0, 'rev1 ellipsis sets node flag');
  assert.notEqual(lines[0].flags & LINE_FLAG_ELLIPSIS, 0, 'rev1 ellipsis sets line flag');
  assert.equal(lines[0].endChar, 3, '2 kept chars + virtual ellipsis slot');
  assert.equal(rows[1].externalNodeId, 101);

  // rev1 clip wins over conflicting AIRS ellipsis (with advance): no truncation.
  const clip = await relayoutOnce(api, arena, {
    ...ellipsisFixture(SIDE_TEXT_OVERFLOW_CLIP),
    side: [[1, [[F_TEXT_OVERFLOW, [SIDE_TEXT_OVERFLOW_ELLIPSIS, f32Bits(10)]]]]],
  });
  const clipRows = readRows(api, clip.handle);
  assert.equal(clipRows[1].flagsOut & OUT_FLAG_ELLIPSIS, 0, 'rev1 clip suppresses AIRS ellipsis');
  near(clipRows[1].rectBorder[2], 60, 1e-3, 'clip keeps full text width');
  assert.equal(readLines(api, clip.handle)[0].endChar, 6);

  // rev1 ellipsis wins over AIRS clip payload while still using its advance hint.
  const ellipsisOverride = await relayoutOnce(api, arena, {
    ...ellipsisFixture(SIDE_TEXT_OVERFLOW_ELLIPSIS),
    side: [[1, [[F_TEXT_OVERFLOW, [SIDE_TEXT_OVERFLOW_CLIP, f32Bits(10)]]]]],
  });
  assert.notEqual(readRows(api, ellipsisOverride.handle)[1].flagsOut & OUT_FLAG_ELLIPSIS, 0);
  assert.equal(readLines(api, ellipsisOverride.handle)[0].endChar, 3);

  api.air_layout_session_free(rev0.handle);
  api.air_layout_session_free(rev1.handle);
  api.air_layout_session_free(clip.handle);
  api.air_layout_session_free(ellipsisOverride.handle);
});

// ---------------------------------------------------------------------------
// 4. numeric verticalAlign (words 122/123) parity + precedence
// ---------------------------------------------------------------------------

function valignFixture(rev1) {
  const root = newWords();
  root[W_DISPLAY] = DISPLAY_BLOCK;
  setPx(root, W_WIDTH_UNIT, W_WIDTH_VALUE, 200);
  root[W_LINE_HEIGHT_KIND] = LINE_HEIGHT_KIND_PX;
  root[W_LINE_HEIGHT_VALUE] = f32Bits(20);
  const textStyle = newWords();
  textStyle[W_DISPLAY] = DISPLAY_INLINE_BLOCK;
  textStyle[W_LINE_HEIGHT_KIND] = LINE_HEIGHT_KIND_PX;
  textStyle[W_LINE_HEIGHT_VALUE] = f32Bits(20);
  const ibStyle = newWords();
  ibStyle[W_DISPLAY] = DISPLAY_INLINE_BLOCK;
  setPx(ibStyle, W_WIDTH_UNIT, W_WIDTH_VALUE, 10);
  setPx(ibStyle, W_HEIGHT_UNIT, W_HEIGHT_VALUE, 20);
  ibStyle[W_LINE_HEIGHT_KIND] = LINE_HEIGHT_KIND_PX;
  ibStyle[W_LINE_HEIGHT_VALUE] = f32Bits(20);
  if (rev1) {
    ibStyle[W_SCHEMA_REV] = SCHEMA_REV_1;
    ibStyle[W_REV1_VERTICAL_ALIGN_UNIT] = rev1.unit;
    if (rev1.value !== undefined) ibStyle[W_REV1_VERTICAL_ALIGN_VALUE] = f32Bits(rev1.value);
  }
  return {
    styles: [root, textStyle, ibStyle],
    nodes: [
      { parent: -1, style: 0, external: 100 },
      { parent: 0, style: 1, external: 101, flags: NODE_HAS_TEXT, textRunId: 0 },
      { parent: 0, style: 2, external: 102 },
    ],
    textRunCount: 1,
    textRuns: [{
      text: 'X',
      advances: [10],
      metrics: { ascent: 30, descent: 5, normalLineHeight: 35, lineAscent: 30, lineBoxHeight: 35, xHeight: 10 },
    }],
  };
}

test('rev1 words122/123 numeric verticalAlign match AIRS field 20 and win conflicts', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(131072);

  const baseline = await relayoutOnce(api, arena, valignFixture(undefined));
  const baselineY = readRows(api, baseline.handle)[2].rectBorder[1];

  const rev0 = await relayoutOnce(api, arena, {
    ...valignFixture(undefined),
    side: [[2, [[F_VERTICAL_ALIGN, [1, f32Bits(5)]]]]],
  });
  near(baselineY - readRows(api, rev0.handle)[2].rectBorder[1], 5, 1e-3, 'AIRS 5px raise');

  const rev1 = await relayoutOnce(api, arena, valignFixture({ unit: 1, value: 5 }));
  near(baselineY - readRows(api, rev1.handle)[2].rectBorder[1], 5, 1e-3, 'rev1 5px raise');
  assert.deepEqual(snapshot(api, rev1.handle), snapshot(api, rev0.handle), 'rev1 verticalAlign parity with AIRS field 20');

  const conflict = await relayoutOnce(api, arena, {
    ...valignFixture({ unit: 1, value: 5 }),
    side: [[2, [[F_VERTICAL_ALIGN, [1, f32Bits(9)]]]]],
  });
  near(baselineY - readRows(api, conflict.handle)[2].rectBorder[1], 5, 1e-3, 'rev1 wins over AIRS 9px');

  // rev1 unit 0 (unset) falls back to AIRS 9px.
  const fallback = await relayoutOnce(api, arena, {
    ...valignFixture({ unit: 0 }),
    side: [[2, [[F_VERTICAL_ALIGN, [1, f32Bits(9)]]]]],
  });
  near(baselineY - readRows(api, fallback.handle)[2].rectBorder[1], 9, 1e-3, 'rev1 unit 0 falls back to AIRS 9px');

  api.air_layout_session_free(baseline.handle);
  api.air_layout_session_free(rev0.handle);
  api.air_layout_session_free(rev1.handle);
  api.air_layout_session_free(conflict.handle);
  api.air_layout_session_free(fallback.handle);
});

// ---------------------------------------------------------------------------
// 5. Strict validation + apply_delta atomic rev1 consumption
// ---------------------------------------------------------------------------

function singleNodeStyles(mutate) {
  const style = blockStyle(100, 50);
  mutate(style);
  return [style];
}

test('rev1 strict validation fails closed atomically in set_tree and apply_delta', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  const nodes = [{ parent: -1, style: 0, external: 1 }];

  const invalidCases = [
    ['displayOverride 22', (w) => { makeRev1(w); w[W_REV1_DISPLAY_OVERRIDE] = 22; }],
    ['textOverflow 3', (w) => { makeRev1(w); w[W_REV1_TEXT_OVERFLOW] = 3; }],
    ['verticalAlign unit 7', (w) => { makeRev1(w); w[W_REV1_VERTICAL_ALIGN_UNIT] = 7; }],
    ['verticalAlign unit 0 + value', (w) => { makeRev1(w); w[W_REV1_VERTICAL_ALIGN_UNIT] = 0; w[W_REV1_VERTICAL_ALIGN_VALUE] = 1; }],
    ['verticalAlign NaN value', (w) => { makeRev1(w); w[W_REV1_VERTICAL_ALIGN_UNIT] = 1; w[W_REV1_VERTICAL_ALIGN_VALUE] = NAN32; }],
    ['transformPctFlags 0x10', (w) => { makeRev1(w); w[W_REV1_TRANSFORM_PCT_FLAGS] = 0x10; }],
    ['rev1 reserved 126', (w) => { makeRev1(w); w[W_REV1_RESERVED_0] = 1; }],
    ['rev1 reserved 127', (w) => { makeRev1(w); w[W_REV1_RESERVED_1] = 1; }],
    ['rev0 word120 nonzero', (w) => { w[W_REV1_DISPLAY_OVERRIDE] = 1; }],
    ['unsupported rev4', (w) => { w[W_SCHEMA_REV] = 4; }],
  ];
  for (const [label, mutate] of invalidCases) {
    arena.reserve(4096);
    const result = writeSession(api, arena, {
      styles: singleNodeStyles(mutate),
      nodes,
      expectOk: false,
    });
    assert.equal(result.rc, ERR_STYLE_DECODE, `${label} must fail closed with STYLE_DECODE`);
    assert.equal(api.air_layout_output_count(result.handle), 0);
    api.air_layout_session_free(result.handle);
  }

  // Fully populated rev1 record is accepted and drives layout.
  arena.reserve(65536);
  const validStyles = singleNodeStyles((w) => {
    makeRev1(w);
    w[W_REV1_DISPLAY_OVERRIDE] = 2; // block
    w[W_REV1_TEXT_OVERFLOW] = 1; // clip
    w[W_REV1_VERTICAL_ALIGN_UNIT] = 1; // px
    w[W_REV1_VERTICAL_ALIGN_VALUE] = f32Bits(3);
    w[W_REV1_FONT_CHAIN_ID] = 42;
    w[W_REV1_TRANSFORM_PCT_FLAGS] = 9;
  });
  const valid = await relayoutOnce(api, arena, { styles: validStyles, nodes });
  const rows = readRows(api, valid.handle);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].rectBorder, [0, 0, 100, 50]);
  assert.equal(rows[0].transformPctFlags, 9);
  assert.equal((rows[0].flagsOut & OUT_FLAG_PCT_TRANSFORM) !== 0, true);

  // Failed set_tree keeps the prior committed output untouched.
  const beforeInvalidTree = snapshot(api, valid.handle);
  arena.reserve(8192);
  const badTreeHandle = valid.handle;
  // Reuse valid handle with a freshly allocated invalid tree through raw set_tree.
  {
    const styles = singleNodeStyles((w) => {
      makeRev1(w);
      w[W_REV1_VERTICAL_ALIGN_UNIT] = 0;
      w[W_REV1_VERTICAL_ALIGN_VALUE] = 1;
    });
    const header = arena.alloc(48);
    writeHeader(arena, header, { nodeCount: 1, styleCount: 1 });
    const parent = arena.alloc(4);
    const styleId = arena.alloc(4);
    const flags = arena.alloc(4);
    const textRunId = arena.alloc(4);
    const iw = arena.alloc(4);
    const ih = arena.alloc(4);
    const cs = arena.alloc(2);
    const rs = arena.alloc(2);
    const ext = arena.alloc(4);
    arena.i32(parent, -1);
    arena.u32(styleId, 0);
    arena.u32(flags, 0);
    arena.u32(textRunId, NONE_TEXT_RUN);
    arena.f32(iw, 0);
    arena.f32(ih, 0);
    arena.u16(cs, 1);
    arena.u16(rs, 1);
    arena.u32(ext, 1);
    const styleTable = arena.alloc(512);
    writeStyleWords(arena, styleTable, styles[0]);
    const rc = api.air_layout_set_tree(
      badTreeHandle, header, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, styleTable,
    );
    assert.equal(rc, ERR_STYLE_DECODE, 'invalid rev1 set_tree rejected');
  }
  assert.deepEqual(snapshot(api, valid.handle), beforeInvalidTree, 'failed set_tree keeps prior output');

  // apply_delta accepts a rev1 style upsert and clears output until relayout.
  arena.reserve(8192);
  const deltaWords = singleNodeStyles((w) => {
    makeRev1(w);
    w[W_REV1_TRANSFORM_PCT_FLAGS] = 5;
  })[0];
  const upsertIds = arena.alloc(4);
  arena.u32(upsertIds, 0);
  const upsertWordsPtr = arena.alloc(512);
  writeStyleWords(arena, upsertWordsPtr, deltaWords);
  const delta = arena.alloc(116);
  arena.zero(delta, 116);
  arena.u32(delta + 48, upsertIds);
  arena.u32(delta + 52, upsertWordsPtr);
  arena.u32(delta + 88, 1);
  assert.equal(api.air_layout_apply_delta(valid.handle, delta), ERR_OK, 'rev1 style upsert accepted');
  assert.equal(api.air_layout_output_count(valid.handle), 0, 'delta clears output until relayout');
  assert.equal(api.air_layout_relayout_viewport(valid.handle, 0, 0, 300, 200, 0, 0, 1), ERR_OK, 'relayout after delta');
  const deltaRows = readRows(api, valid.handle);
  assert.equal(deltaRows[0].transformPctFlags, 5);
  assert.equal((deltaRows[0].flagsOut & OUT_FLAG_PCT_TRANSFORM) !== 0, true);

  // Invalid rev1 upsert fails closed atomically (output preserved, code STYLE_DECODE).
  const beforeBadDelta = snapshot(api, valid.handle);
  const badWords = singleNodeStyles((w) => {
    makeRev1(w);
    w[W_REV1_TEXT_OVERFLOW] = 3;
  })[0];
  const badWordsPtr = arena.alloc(512);
  writeStyleWords(arena, badWordsPtr, badWords);
  const badDelta = arena.alloc(116);
  arena.zero(badDelta, 116);
  arena.u32(badDelta + 48, upsertIds);
  arena.u32(badDelta + 52, badWordsPtr);
  arena.u32(badDelta + 88, 1);
  assert.equal(api.air_layout_apply_delta(valid.handle, badDelta), ERR_STYLE_DECODE, 'invalid rev1 upsert rejected');
  assert.deepEqual(snapshot(api, valid.handle), beforeBadDelta, 'failed delta keeps prior output');

  api.air_layout_session_free(valid.handle);
});
