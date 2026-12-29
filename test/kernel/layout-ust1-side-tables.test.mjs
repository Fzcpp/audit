// Layout kernel UST1 side-table consumer (air_layout_set_side_tables wasm-level):
// UST1 stream decode through StyleRecord ref words, fail-closed negatives
// (unknown/newer version, truncation, bad checksum, out-of-range refs, layout
// stride), canonical vs insertion-order acceptance, and JS/Rust parity against
// the legacy AIRS field stream on a shared corpus.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const ERR_OK = 0;
const ERR_INVALID_RECORD = 36;
const OUTPUT_STRIDE = 136;
const LINE_STRIDE = 40;

const W_DISPLAY = 1;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_ROW_GAP_UNIT = 51;
const W_ROW_GAP_VALUE = 52;
const W_COLUMN_GAP_UNIT = 53;
const W_COLUMN_GAP_VALUE = 54;
const W_DISPLAY_OVERRIDE = 120;
const W_TRANSFORM_REF = 110;
const W_GRID_TRACKS_REF = 115;
const W_TABLE_STYLES_REF = 118;
const UNIT_PX = 1;
const DISPLAY_BLOCK = 2;
const DISPLAY_GRID = 7;
const DISPLAY_TABLE = 9;
const DISPLAY_TABLE_CELL = 13;
const DISPLAY_TABLE_ROW_CODE = 14;

const SIDE_MAGIC = 0x41495253;
const SIDE_VERSION = 1;
const F_DISPLAY_OVERRIDE = 1;
const F_GRID_TEMPLATE_COLUMNS = 2;
const F_GRID_TEMPLATE_ROWS = 3;
const F_GRID_AUTO_COLUMNS = 4;
const F_GRID_AUTO_ROWS = 5;
const F_GRID_AUTO_FLOW = 6;
const F_GRID_COLUMN_START = 7;
const F_GRID_COLUMN_END = 8;
const F_GRID_ROW_START = 9;
const F_GRID_ROW_END = 10;
const F_TABLE_LAYOUT = 13;
const F_BORDER_COLLAPSE = 14;
const F_BORDER_SPACING = 15;
const F_CAPTION_SIDE = 16;
const F_EMPTY_CELLS = 17;
const F_TRANSFORM_PCT_FLAGS = 19;
const T_AUTO = 1;
const T_LENGTH = 2;
const T_FR = 3;
const T_MINMAX = 6;
const T_REPEAT = 8;
const T_LINE_NAMES = 9;
const UST1_MAGIC = 0x31545355;

const UST1_TABLE_KINDS = [
  'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
  'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
];

function emptyTables() {
  const tables = {};
  for (const kind of UST1_TABLE_KINDS) tables[kind] = [];
  return tables;
}

function trackNode(kind, extra = {}) {
  return {
    kind,
    unit: 0,
    value: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
    ...extra,
  };
}

function trackLength(px) {
  return trackNode(T_LENGTH, { unit: UNIT_PX, value: px });
}

function trackFr(fr) {
  return trackNode(T_FR, { value: fr });
}

function ust1Doc(tables, strings = []) {
  return { tables, strings, styleCount: 0 };
}

function ust1Words(tables, strings = [], canonical = false) {
  const bytes = encodeUst1(ust1Doc(tables, strings), { canonical });
  return bytesToWords(bytes);
}

function bytesToWords(bytes) {
  assert.equal(bytes.length % 4, 0);
  const words = new Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) {
    words[i] = (bytes[i * 4] | (bytes[i * 4 + 1] << 8) | (bytes[i * 4 + 2] << 16) | (bytes[i * 4 + 3] << 24)) >>> 0;
  }
  return words;
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  return new Uint32Array(buf)[0];
}

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), {});
  return instance.exports;
}

function makeArena(api) {
  let pos = 0;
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
    u32(ptr, value) {
      new DataView(api.memory.buffer).setUint32(ptr, value >>> 0, true);
    },
    i32(ptr, value) {
      new DataView(api.memory.buffer).setInt32(ptr, value | 0, true);
    },
    f32(ptr, value) {
      new DataView(api.memory.buffer).setFloat32(ptr, value, true);
    },
    u16(ptr, value) {
      new DataView(api.memory.buffer).setUint16(ptr, value, true);
    },
    words(ptr, list) {
      const view = new DataView(api.memory.buffer);
      for (let i = 0; i < list.length; i += 1) view.setUint32(ptr + i * 4, list[i] >>> 0, true);
    },
  };
}

function writeHeader(arena, ptr, { nodeCount, styleCount, viewportW = 300, viewportH = 600 }) {
  arena.u32(ptr, V2_ABI_VERSION);
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, viewportW);
  arena.f32(ptr + 12, viewportH);
  arena.f32(ptr + 16, 16);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, 0);
  arena.u32(ptr + 32, FONT_ASSET_NONE);
  arena.f32(ptr + 36, 0);
  arena.f32(ptr + 40, 0);
  arena.f32(ptr + 44, 1);
}

function styleBase(arena, ptr) {
  arena.zero(ptr, 512);
}

function styleBlock(arena, ptr, width, height) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_BLOCK);
  if (width !== undefined && width !== null) {
    arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_WIDTH_VALUE * 4, width);
  }
  if (height !== undefined && height !== null) {
    arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_HEIGHT_VALUE * 4, height);
  }
}

function styleDisplay(arena, ptr, display) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, display);
}

function styleWord(arena, ptr, word, value) {
  arena.u32(ptr + word * 4, value >>> 0);
}

function sideStream(records) {
  const out = [SIDE_MAGIC, SIDE_VERSION, records.length];
  for (const [styleId, fields] of records) {
    out.push(styleId, fields.length);
    for (const [fieldId, payload] of fields) {
      out.push(fieldId, payload.length, ...payload);
    }
  }
  return out;
}

function writeSideWords(arena, list) {
  const ptr = arena.alloc(list.length * 4);
  arena.words(ptr, list);
  return ptr;
}

function writeSession(api, arena, { styles, nodes }) {
  const n = nodes.length;
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: n, styleCount: styles.length });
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
    arena.u32(flags + i * 4, 0);
    arena.u32(textRunId + i * 4, NONE_TEXT_RUN);
    arena.f32(intrinsicW + i * 4, 0);
    arena.f32(intrinsicH + i * 4, 0);
    arena.u16(colSpan + i * 2, 1);
    arena.u16(rowSpan + i * 2, 1);
    arena.u32(external + i * 4, node.external);
  }
  const styleTable = arena.alloc(styles.length * 512);
  for (let i = 0; i < styles.length; i += 1) {
    styles[i](arena, styleTable + i * 512);
  }
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  const setTreeArgs = [
    handle, header, parent, styleId, flags, textRunId,
    intrinsicW, intrinsicH, colSpan, rowSpan, external, styleTable,
  ];
  const rc = api.air_layout_set_tree(...setTreeArgs);
  assert.equal(rc, ERR_OK, 'set_tree succeeds');
  return { handle, header, styleTable, setTreeArgs };
}

function relayout(api, session) {
  return api.air_layout_relayout(session.handle, session.header, 0, 0) >>> 0;
}

function outputSnapshot(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  const lineCount = api.air_layout_lines_count(handle) >>> 0;
  const linesPtr = api.air_layout_lines_ptr(handle) >>> 0;
  const bytes = new Uint8Array(count * OUTPUT_STRIDE);
  if (count > 0 && ptr !== 0) bytes.set(new Uint8Array(api.memory.buffer, ptr, count * OUTPUT_STRIDE));
  const lineBytes = new Uint8Array(lineCount * LINE_STRIDE);
  if (lineCount > 0 && linesPtr !== 0) lineBytes.set(new Uint8Array(api.memory.buffer, linesPtr, lineCount * LINE_STRIDE));
  return { rows: bytes, lines: lineBytes };
}

function readBoxes(api, handle, nodeCount) {
  const rows = new Map();
  const count = api.air_layout_output_count(handle) >>> 0;
  assert.equal(count, nodeCount);
  const outPtr = api.air_layout_output_ptr(handle) >>> 0;
  const dv = new DataView(api.memory.buffer);
  for (let i = 0; i < count; i += 1) {
    const base = outPtr + i * OUTPUT_STRIDE;
    const external = dv.getUint32(base + 132, true);
    rows.set(external, [0, 1, 2, 3].map((k) => dv.getFloat32(base + 8 + k * 4, true)));
  }
  return rows;
}

function readOutputFlags(api, handle) {
  const rows = new Map();
  const count = api.air_layout_output_count(handle) >>> 0;
  const outPtr = api.air_layout_output_ptr(handle) >>> 0;
  const dv = new DataView(api.memory.buffer);
  for (let i = 0; i < count; i += 1) {
    const base = outPtr + i * OUTPUT_STRIDE;
    const external = dv.getUint32(base + 132, true);
    rows.set(external, {
      flags: dv.getUint32(base + 116, true) >>> 0,
      transformPctFlags: dv.getUint32(base + 124, true) >>> 0,
    });
  }
  return rows;
}

function assertRect(actual, expected, label, eps = 1e-3) {
  assert.ok(actual, `${label} box exists`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= eps,
      `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

// Shared corpus: each case builds identical style words for the AIRS and UST1
// arms (refs are ignored by the AIRS decode), plus an AIRS stream and a UST1 doc.
function gridCorpusStyles(arena, ptr, index) {
  if (index === 0) {
    styleBase(arena, ptr);
    arena.u32(ptr + W_DISPLAY * 4, DISPLAY_GRID);
    arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_WIDTH_VALUE * 4, 300);
    arena.u32(ptr + W_COLUMN_GAP_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_COLUMN_GAP_VALUE * 4, 10);
    arena.u32(ptr + W_ROW_GAP_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_ROW_GAP_VALUE * 4, 4);
    styleWord(arena, ptr, W_GRID_TRACKS_REF, 1);
    return;
  }
  if (index === 1) {
    styleBlock(arena, ptr, null, 20);
    styleWord(arena, ptr, W_GRID_TRACKS_REF, 2);
    return;
  }
  styleBlock(arena, ptr, null, 20);
  styleWord(arena, ptr, W_GRID_TRACKS_REF, 2);
}

function gridCorpus() {
  const cols = trackNode(T_REPEAT, {
    countKind: 1,
    count: 2,
    tracks: [trackNode(T_MINMAX, { min: trackLength(50), max: trackFr(1) })],
  });
  const tracks = [cols, trackNode(T_LINE_NAMES, { nameIds: [1] }), trackNode(T_AUTO)];
  const tables = emptyTables();
  tables.gridTracks = [
    {
      axis: 3,
      tracks,
      columnTracks: tracks,
      rowTracks: [trackLength(20)],
      autoFlow: 2, // column
      columnStart: { kind: 1, value: 2, name: 0 },
      columnEnd: { kind: 1, value: 3, name: 0 },
      flags: 1,
    },
    { axis: 1, tracks: [trackNode(T_AUTO)], columnTracks: [], rowTracks: [] },
  ];
  const airs = sideStream([
    [0, [
      [F_GRID_TEMPLATE_COLUMNS, [3,
        T_REPEAT, 1, 2, 1, T_MINMAX, T_LENGTH, UNIT_PX, f32Bits(50), T_FR, f32Bits(1),
        T_LINE_NAMES, 1, 4, ...[...'main'].map((c) => c.charCodeAt(0)),
        T_AUTO]],
      [F_GRID_TEMPLATE_ROWS, [1, T_LENGTH, UNIT_PX, f32Bits(20)]],
      [F_GRID_AUTO_FLOW, [1]],
      [F_GRID_COLUMN_START, [1, 2]],
      [F_GRID_COLUMN_END, [1, 3]],
    ]],
    [1, [[F_GRID_TEMPLATE_COLUMNS, [1, T_AUTO]]]],
    [2, [[F_GRID_TEMPLATE_COLUMNS, [1, T_AUTO]]]],
  ]);
  const ust1 = ust1Words(tables, ['main'], false);
  return {
    styles: [0, 1, 2].map((i) => (arena, ptr) => gridCorpusStyles(arena, ptr, i)),
    nodes: [
      { parent: -1, style: 0, external: 10 },
      { parent: 0, style: 1, external: 11 },
      { parent: 0, style: 2, external: 12 },
    ],
    airs,
    ust1,
    ust1Canonical: ust1Words(tables, ['main'], true),
  };
}

function gridAutoCorpus() {
  const tables = emptyTables();
  tables.gridTracks = [{
    axis: 1,
    tracks: [trackNode(T_AUTO)],
    columnTracks: [],
    rowTracks: [],
    autoColumns: [trackLength(50)],
    autoRows: [trackLength(30)],
    flags: 1,
  }];
  const airs = sideStream([
    [0, [
      [F_GRID_TEMPLATE_COLUMNS, [1, T_AUTO]],
      [F_GRID_AUTO_COLUMNS, [1, T_LENGTH, UNIT_PX, f32Bits(50)]],
      [F_GRID_AUTO_ROWS, [1, T_LENGTH, UNIT_PX, f32Bits(30)]],
    ]],
  ]);
  return {
    styles: [
      (arena, ptr) => {
        styleBase(arena, ptr);
        arena.u32(ptr + W_DISPLAY * 4, DISPLAY_GRID);
        arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_WIDTH_VALUE * 4, 300);
        arena.u32(ptr + W_COLUMN_GAP_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_COLUMN_GAP_VALUE * 4, 10);
        arena.u32(ptr + W_ROW_GAP_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_ROW_GAP_VALUE * 4, 0);
        styleWord(arena, ptr, W_GRID_TRACKS_REF, 1);
      },
      (arena, ptr) => {
        styleBlock(arena, ptr, null, 25);
      },
    ],
    nodes: [
      { parent: -1, style: 0, external: 20 },
      { parent: 0, style: 1, external: 21 },
    ],
    airs,
    ust1: ust1Words(tables, [], false),
    ust1Canonical: ust1Words(tables, [], true),
  };
}

function tableCorpus() {
  const tables = emptyTables();
  tables.tableStyles = [{
    tableLayout: 2,
    borderCollapse: 2,
    borderSpacingX: { unit: UNIT_PX, value: 5 },
    borderSpacingY: { unit: UNIT_PX, value: 3 },
    borderSpacingCount: 2,
    captionSide: 2,
    emptyCells: 2,
  }];
  const airs = sideStream([
    [1, [[F_DISPLAY_OVERRIDE, [DISPLAY_TABLE_ROW_CODE]]]],
    [0, [
      [F_TABLE_LAYOUT, [2]],
      [F_BORDER_COLLAPSE, [2]],
      [F_BORDER_SPACING, [2, UNIT_PX, f32Bits(5), UNIT_PX, f32Bits(3)]],
      [F_CAPTION_SIDE, [2]],
      [F_EMPTY_CELLS, [2]],
    ]],
  ]);
  const makeRev1Override = (arena, ptr) => {
    arena.u32(ptr, 1); // rev1
    arena.u32(ptr + W_DISPLAY_OVERRIDE * 4, DISPLAY_TABLE_ROW_CODE);
  };
  return {
    styles: [
      (arena, ptr) => {
        styleBase(arena, ptr);
        arena.u32(ptr + W_DISPLAY * 4, DISPLAY_TABLE);
        arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_WIDTH_VALUE * 4, 200);
        styleWord(arena, ptr, W_TABLE_STYLES_REF, 1);
      },
      (arena, ptr) => {
        styleDisplay(arena, ptr, DISPLAY_BLOCK);
        makeRev1Override(arena, ptr);
      },
      (arena, ptr) => {
        styleBase(arena, ptr);
        arena.u32(ptr + W_DISPLAY * 4, DISPLAY_TABLE_CELL);
        arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_WIDTH_VALUE * 4, 100);
        arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_HEIGHT_VALUE * 4, 10);
      },
      (arena, ptr) => {
        styleBase(arena, ptr);
        arena.u32(ptr + W_DISPLAY * 4, DISPLAY_TABLE_CELL);
        arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_WIDTH_VALUE * 4, 80);
        arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
        arena.f32(ptr + W_HEIGHT_VALUE * 4, 15);
      },
    ],
    nodes: [
      { parent: -1, style: 0, external: 30 },
      { parent: 0, style: 1, external: 31 },
      { parent: 1, style: 2, external: 32 },
      { parent: 1, style: 3, external: 33 },
    ],
    airs,
    ust1: ust1Words(tables, [], false),
    ust1Canonical: ust1Words(tables, [], true),
  };
}

function transformCorpus() {
  const tables = emptyTables();
  tables.transforms = [
    {
      matrix: [1, 0, 0, 1, 0, 0],
      originX: { unit: 0, value: 0 },
      originY: { unit: 0, value: 0 },
      originZ: { unit: 0, value: 0 },
      translatePercentX: 10,
      translatePercentY: 0,
      translatePercentCrossX: 0,
      translatePercentCrossY: 0,
      perspective: { unit: 0, value: 0 },
    },
    {
      matrix: [1, 0, 0, 1, 0, 0],
      originX: { unit: 0, value: 0 },
      originY: { unit: 0, value: 0 },
      originZ: { unit: 0, value: 0 },
      translatePercentX: 0,
      translatePercentY: 25,
      translatePercentCrossX: 0,
      translatePercentCrossY: 0,
      perspective: { unit: 0, value: 0 },
    },
  ];
  const airs = sideStream([
    [1, [[F_TRANSFORM_PCT_FLAGS, [1]]]],
    [2, [[F_TRANSFORM_PCT_FLAGS, [2]]]],
  ]);
  return {
    styles: [
      (arena, ptr) => styleBlock(arena, ptr, 200, 80),
      (arena, ptr) => {
        styleBlock(arena, ptr, 20, 10);
        styleWord(arena, ptr, W_TRANSFORM_REF, 1);
      },
      (arena, ptr) => {
        styleBlock(arena, ptr, 20, 10);
        styleWord(arena, ptr, W_TRANSFORM_REF, 2);
      },
    ],
    nodes: [
      { parent: -1, style: 0, external: 40 },
      { parent: 0, style: 1, external: 41 },
      { parent: 0, style: 2, external: 42 },
    ],
    airs,
    ust1: ust1Words(tables, [], false),
    ust1Canonical: ust1Words(tables, [], true),
  };
}

function runArm(api, corpus, wire) {
  const arena = makeArena(api);
  arena.reserve(16384);
  const session = writeSession(api, arena, { styles: corpus.styles, nodes: corpus.nodes });
  const words = wire === 'canonical' ? corpus.ust1Canonical : (wire === 'ust1' ? corpus.ust1 : corpus.airs);
  const ptr = words.length > 0 ? writeSideWords(arena, words) : 0;
  assert.equal(api.air_layout_set_side_tables(session.handle, ptr, words.length), ERR_OK, `${wire}: side tables accepted`);
  assert.equal(relayout(api, session), ERR_OK, `${wire}: relayout succeeds`);
  const snapshot = outputSnapshot(api, session.handle);
  const boxes = readBoxes(api, session.handle, corpus.nodes.length);
  const flags = readOutputFlags(api, session.handle);
  const handle = session.handle;
  return { snapshot, boxes, flags, handle, api };
}

const PARITY_CORPUS = [
  // canonicalSafe=false: canonical UST1 sorts/dedups rows and renumbers 1-based
  // row ids, so multi-row StyleRecord refs would need remapping (M165 hazard).
  ['grid tracks/placement/repeat/line-names', gridCorpus, false],
  ['grid autoColumns/autoRows extension', gridAutoCorpus, true],
  ['table display override + tableStyles', tableCorpus, true],
  ['transform percent flags', transformCorpus, false],
];

for (const [name, build, canonicalSafe] of PARITY_CORPUS) {
  test(`UST1 parity: ${name} matches legacy AIRS results byte-for-byte`, async () => {
    const api = await instantiateKernel();
    const corpus = build();
    const airs = runArm(api, corpus, 'airs');
    const ust1 = runArm(api, corpus, 'ust1');
    const canonical = runArm(api, corpus, 'canonical');
    assert.deepEqual(Array.from(ust1.snapshot.rows), Array.from(airs.snapshot.rows), `${name}: rows identical`);
    assert.deepEqual(Array.from(ust1.snapshot.lines), Array.from(airs.snapshot.lines), `${name}: lines identical`);
    if (canonicalSafe) {
      assert.deepEqual(Array.from(canonical.snapshot.rows), Array.from(airs.snapshot.rows),
        `${name}: canonical UST1 rows identical`);
      assert.deepEqual(Array.from(canonical.snapshot.lines), Array.from(airs.snapshot.lines),
        `${name}: canonical UST1 lines identical`);
    } else {
      // Canonical stream still decodes; it may renumber rows so only acceptance is pinned.
      assert.equal(canonical.handle !== 0, true);
    }
    assert.equal(ust1.handle !== 0, true);
    api.air_layout_session_free(airs.handle);
    api.air_layout_session_free(ust1.handle);
    api.air_layout_session_free(canonical.handle);
  });
}

test('UST1 grid: synthesized/decoded rows drive geometry and reject fail-closed stream corruption', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const corpus = gridCorpus();
  const session = writeSession(api, arena, { styles: corpus.styles, nodes: corpus.nodes });

  // Valid UST1 grid stream applies.
  const goodPtr = writeSideWords(arena, corpus.ust1);
  assert.equal(api.air_layout_set_side_tables(session.handle, goodPtr, corpus.ust1.length), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK);
  const boxes = readBoxes(api, session.handle, 3);
  assert.ok(boxes.get(11));
  assert.equal(boxes.get(11)[0], 0);

  // Unknown/newer version fails closed and keeps the previous side table.
  const newer = corpus.ust1.slice();
  newer[1] = 2;
  const newerPtr = writeSideWords(arena, newer);
  assert.equal(api.air_layout_set_side_tables(session.handle, newerPtr, newer.length), ERR_INVALID_RECORD);
  // Truncated stream fails closed.
  const truncated = corpus.ust1.slice(0, corpus.ust1.length - 5);
  const truncPtr = writeSideWords(arena, truncated);
  assert.equal(api.air_layout_set_side_tables(session.handle, truncPtr, truncated.length), ERR_INVALID_RECORD);
  // Bad checksum fails closed.
  const badChecksum = corpus.ust1.slice();
  badChecksum[14] = (badChecksum[14] ^ 1) >>> 0;
  const badPtr = writeSideWords(arena, badChecksum);
  assert.equal(api.air_layout_set_side_tables(session.handle, badPtr, badChecksum.length), ERR_INVALID_RECORD);
  // Failed updates are atomic: relayout still succeeds with the previous stream.
  assert.equal(relayout(api, session), ERR_OK);
  const boxesAfter = readBoxes(api, session.handle, 3);
  assert.deepEqual(boxesAfter.get(11), boxes.get(11), 'previous UST1 side table retained after rejection');
  api.air_layout_session_free(session.handle);
});

test('UST1 refs: out-of-range StyleRecord ref words fail closed atomically', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const corpus = gridCorpus();
  const session = writeSession(api, arena, { styles: corpus.styles, nodes: corpus.nodes });

  // Style row 1 references gridTracks row 2, but a stream with only 1 row is offered.
  const tables = emptyTables();
  tables.gridTracks = [{
    axis: 1,
    tracks: [trackNode(T_AUTO)],
    columnTracks: [],
    rowTracks: [],
  }];
  const oneRow = ust1Words(tables, [], false);
  const oneRowPtr = writeSideWords(arena, oneRow);
  assert.equal(api.air_layout_set_side_tables(session.handle, oneRowPtr, oneRow.length), ERR_INVALID_RECORD,
    'ref word 115 pointing past gridTracks rowCount is rejected');
  // The previous (empty) side table state is untouched; a valid stream still works.
  assert.equal(api.air_layout_set_side_tables(session.handle, 0, 0), ERR_OK);

  // Full stream accepted, then a style update whose ref points out of range is
  // rejected at relayout (fail-closed before any output/cache mutation).
  const fullPtr = writeSideWords(arena, corpus.ust1);
  assert.equal(api.air_layout_set_side_tables(session.handle, fullPtr, corpus.ust1.length), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK);
  // Patch the in-memory style table: style 1 ref word 115 -> 99 (out of range).
  const dv = new DataView(api.memory.buffer);
  dv.setUint32(session.styleTable + 1 * 512 + W_GRID_TRACKS_REF * 4, 99, true);
  assert.equal(api.air_layout_set_tree(...session.setTreeArgs), ERR_OK);
  assert.equal(api.air_layout_output_count(session.handle), 0, 'set_tree clears the previous output');
  assert.equal(relayout(api, session), ERR_INVALID_RECORD, 'relayout rejects out-of-range refs fail-closed');
  assert.equal(api.air_layout_output_count(session.handle), 0, 'failed relayout produced no partial output');
  api.air_layout_session_free(session.handle);
});

test('UST1 clear semantics: empty word slice clears the side table', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const corpus = gridCorpus();
  const session = writeSession(api, arena, { styles: corpus.styles, nodes: corpus.nodes });
  const ptr = writeSideWords(arena, corpus.ust1);
  assert.equal(api.air_layout_set_side_tables(session.handle, ptr, corpus.ust1.length), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK);
  assert.equal(api.air_layout_set_side_tables(session.handle, 0, 0), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK, 'empty slice clears the UST1 side table (legacy clear semantics)');
  api.air_layout_session_free(session.handle);
});

// ---------------------------------------------------------------------------
// UST1 length units: linear % calc resolves; ch fails closed per field
// ---------------------------------------------------------------------------

function lengthUnitTables() {
  const tables = emptyTables();
  tables.gridTracks = [
    {
      axis: 1,
      tracks: [{ ...trackNode(T_LENGTH, { unit: 8, value: 50 }), pxTerm: 10 }],
      columnTracks: [],
      rowTracks: [],
    },
    {
      axis: 3,
      tracks: [trackNode(T_LENGTH, { unit: 9, value: 10 })],
      columnTracks: [trackNode(T_LENGTH, { unit: 9, value: 10 })],
      rowTracks: [trackNode(T_LENGTH, { unit: 1, value: 20 })],
    },
  ];
  tables.tableStyles = [{
    tableLayout: 2,
    borderCollapse: 1,
    borderSpacingX: { unit: 9, value: 2 },
    borderSpacingY: { unit: 0, value: 0 },
    borderSpacingCount: 1,
    captionSide: 1,
    emptyCells: 1,
  }];
  return tables;
}

test('UST1 length units: linear percentage calc tracks resolve (no px coercion)', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const words = ust1Words(lengthUnitTables(), [], false);
  const styles = [
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_GRID);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 300);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 100);
      styleWord(a, p, W_GRID_TRACKS_REF, 1);
    },
    (a, p) => styleBlock(a, p, null, 10),
  ];
  const nodes = [
    { parent: -1, style: 0, external: 50 },
    { parent: 0, style: 1, external: 51 },
  ];
  const session = writeSession(api, arena, { styles, nodes });
  const ptr = writeSideWords(arena, words);
  assert.equal(api.air_layout_set_side_tables(session.handle, ptr, words.length), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK);
  const boxes = readBoxes(api, session.handle, 2);
  // calc(50% + 10px) of the 300px grid available width = 160px.
  assertRect(boxes.get(51), [0, 0, 160, 10], 'linear calc track column');
  api.air_layout_session_free(session.handle);
});

test('UST1 length units: ch grid tracks fail closed per field and keep row tracks', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const words = ust1Words(lengthUnitTables(), [], false);
  const styles = [
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_GRID);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 300);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 100);
      styleWord(a, p, W_GRID_TRACKS_REF, 2);
    },
    (a, p) => styleBlock(a, p, null, 10),
  ];
  const nodes = [
    { parent: -1, style: 0, external: 60 },
    { parent: 0, style: 1, external: 61 },
    { parent: 0, style: 1, external: 62 },
  ];
  const session = writeSession(api, arena, { styles, nodes });
  const ptr = writeSideWords(arena, words);
  assert.equal(api.air_layout_set_side_tables(session.handle, ptr, words.length), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK);
  const boxes = readBoxes(api, session.handle, 3);
  const first = boxes.get(61);
  const second = boxes.get(62);
  assert.ok(first[2] > 100, `ch column track must not coerce to a 10px fixed track (got width ${first[2]})`);
  assertRect(first, [0, 0, 300, 10], 'ch columns dropped, auto column stretches');
  assertRect(second, [0, 20, 300, 10], 'template rows 20px still applied');
  api.air_layout_session_free(session.handle);
});

test('UST1 length units: ch table border-spacing fails closed per field, table styles still apply', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const words = ust1Words(lengthUnitTables(), [], false);
  const styles = [
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_TABLE);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 200);
      styleWord(a, p, W_TABLE_STYLES_REF, 1);
    },
    (a, p) => {
      styleDisplay(a, p, DISPLAY_BLOCK);
      a.u32(p, 1); // rev1
      styleWord(a, p, W_DISPLAY_OVERRIDE, DISPLAY_TABLE_ROW_CODE);
    },
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_TABLE_CELL);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 100);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 10);
    },
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_TABLE_CELL);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 80);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 10);
    },
  ];
  const nodes = [
    { parent: -1, style: 0, external: 70 },
    { parent: 0, style: 1, external: 71 },
    { parent: 1, style: 2, external: 72 },
    { parent: 1, style: 3, external: 73 },
  ];
  const session = writeSession(api, arena, { styles, nodes });
  const ptr = writeSideWords(arena, words);
  assert.equal(api.air_layout_set_side_tables(session.handle, ptr, words.length), ERR_OK);
  assert.equal(relayout(api, session), ERR_OK);
  const boxes = readBoxes(api, session.handle, 4);
  // ch border-spacing dropped (no spacing) while fixed table layout still applies.
  assertRect(boxes.get(72), [0, 0, 100, 10], 'cell1 fixed layout, ch spacing dropped');
  assertRect(boxes.get(73), [100, 0, 80, 10], 'cell2 fixed layout, ch spacing dropped');
  api.air_layout_session_free(session.handle);
});
