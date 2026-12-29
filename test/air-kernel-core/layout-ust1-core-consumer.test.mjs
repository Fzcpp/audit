/**
 * M239 unified-core layout UST1 side-table consumer acceptance test (pure
 * Node, read-only on committed artifacts).
 *
 * The M234/M238 committed core artifacts (`dist/audit_core.wasm` v1 and
 * `dist-v2/audit_core.wasm` v2) still embedded the pre-M229 layout kernel,
 * which rejected UST1 side-table streams with status 36 (InvalidRecord) even
 * though `src/air-layout/rust-layout.mjs` already emits UST1 by default.
 * M239 rebuilt both profiles deterministically against the merged kernels
 * (M229 layout UST1 consumer, M224 ust1, M231 render-plan, M213 font); this
 * test pins the end-to-end layout side-table path through the committed core
 * wasm (M244 rebuilt both profiles again against the M236 style kernel;
 * the UST1 layout path pinned here is unchanged):
 *   - a UST1 stream produced by `src/air-contracts/ust1-codec.mjs` is
 *     accepted by `air_layout_set_side_tables` (status 0) in both the v1 and
 *     v2 core profiles, relayout succeeds, and the grid boxes are
 *     byte-identical to the legacy AIRS stream arm;
 *   - the UST1 gridTracks actually drive geometry (children are laid out in
 *     the grid columns, not stretched to the 300px container);
 *   - invalid UST1 streams still fail closed: newer header version,
 *     truncated stream, flipped checksum and out-of-range StyleRecord ref
 *     words return status 36 and leave the previous side table intact.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const ERR_OK = 0;
const ERR_INVALID_RECORD = 36;
const OUTPUT_STRIDE = 136;

const W_DISPLAY = 1;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_ROW_GAP_UNIT = 51;
const W_ROW_GAP_VALUE = 52;
const W_COLUMN_GAP_UNIT = 53;
const W_COLUMN_GAP_VALUE = 54;
const W_GRID_TRACKS_REF = 115;
const UNIT_PX = 1;
const DISPLAY_BLOCK = 2;
const DISPLAY_GRID = 7;

const SIDE_MAGIC = 0x41495253;
const SIDE_VERSION = 1;
const F_GRID_TEMPLATE_COLUMNS = 2;
const F_GRID_TEMPLATE_ROWS = 3;
const F_GRID_AUTO_FLOW = 6;
const F_GRID_COLUMN_START = 7;
const F_GRID_COLUMN_END = 8;
const T_AUTO = 1;
const T_LENGTH = 2;
const T_FR = 3;
const T_MINMAX = 6;
const T_REPEAT = 8;
const T_LINE_NAMES = 9;

const UST1_TABLE_KINDS = [
  'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
  'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
];

const CORES = [
  ['v1 dist', '../../crates/audit-core/dist/audit_core.wasm'],
  ['v2 dist-v2', '../../crates/audit-core/dist-v2/audit_core.wasm'],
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

function ust1Words(tables, strings = [], canonical = false) {
  const bytes = encodeUst1({ tables, strings, styleCount: 0 }, { canonical });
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

async function instantiateCore(relative) {
  const url = new URL(relative, import.meta.url);
  const { instance } = await WebAssembly.instantiate(readFileSync(url), {});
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

function snapshotRows(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  const bytes = new Uint8Array(count * OUTPUT_STRIDE);
  if (count > 0 && ptr !== 0) {
    bytes.set(new Uint8Array(api.memory.buffer, ptr, count * OUTPUT_STRIDE));
  }
  return bytes;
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
      autoFlow: 2,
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
  const styles = [0, 1, 2].map((index) => (arena, ptr) => {
    if (index === 0) {
      styleBase(arena, ptr);
      arena.u32(ptr + W_DISPLAY * 4, DISPLAY_GRID);
      arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
      arena.f32(ptr + W_WIDTH_VALUE * 4, 300);
      arena.u32(ptr + W_COLUMN_GAP_UNIT * 4, UNIT_PX);
      arena.f32(ptr + W_COLUMN_GAP_VALUE * 4, 10);
      arena.u32(ptr + W_ROW_GAP_UNIT * 4, UNIT_PX);
      arena.f32(ptr + W_ROW_GAP_VALUE * 4, 4);
      arena.u32(ptr + W_GRID_TRACKS_REF * 4, 1);
    } else {
      styleBlock(arena, ptr, null, 20);
      arena.u32(ptr + W_GRID_TRACKS_REF * 4, 2);
    }
  });
  return {
    styles,
    nodes: [
      { parent: -1, style: 0, external: 10 },
      { parent: 0, style: 1, external: 11 },
      { parent: 0, style: 2, external: 12 },
    ],
    airs,
    ust1: ust1Words(tables, ['main'], false),
  };
}

function runWire(api, corpus, words) {
  const arena = makeArena(api);
  arena.reserve(16384);
  const session = writeSession(api, arena, { styles: corpus.styles, nodes: corpus.nodes });
  const ptr = writeSideWords(arena, words);
  const setRc = api.air_layout_set_side_tables(session.handle, ptr, words.length) >>> 0;
  const relayoutRc = setRc === ERR_OK ? relayout(api, session) : null;
  const rows = relayoutRc === ERR_OK ? snapshotRows(api, session.handle) : null;
  const boxes = relayoutRc === ERR_OK ? readBoxes(api, session.handle, corpus.nodes.length) : null;
  return { arena, session, setRc, relayoutRc, rows, boxes };
}

for (const [label, relative] of CORES) {
  test(`M239 ${label} core accepts UST1 layout side tables with AIRS parity`, async () => {
    const api = await instantiateCore(relative);
    const corpus = gridCorpus();
    const airs = runWire(api, corpus, corpus.airs);
    const ust1 = runWire(api, corpus, corpus.ust1);

    assert.equal(airs.setRc, ERR_OK, 'legacy AIRS stream baseline accepted');
    assert.equal(airs.relayoutRc, ERR_OK, 'legacy AIRS relayout succeeds');
    assert.equal(ust1.setRc, ERR_OK, 'UST1 side-table stream accepted (pre-M229 cores returned 36)');
    assert.equal(ust1.relayoutRc, ERR_OK, 'UST1 relayout succeeds');
    assert.deepEqual(ust1.rows, airs.rows, 'UST1 output rows byte-identical to legacy AIRS arm');

    const container = ust1.boxes.get(10);
    const first = ust1.boxes.get(11);
    const second = ust1.boxes.get(12);
    assert.deepEqual(container, [0, 0, 300, 20]);
    assert.ok(first[2] < container[2], 'gridTracks split the 300px container into columns');
    assert.equal(second[0], first[0] + first[2] + 10, 'column gap 10px separates the two grid items');
    assert.equal(first[3], second[3], 'both grid items share the 20px row');
    assert.deepEqual(Array.from(ust1.boxes.entries()), Array.from(airs.boxes.entries()));

    api.air_layout_session_free(airs.session.handle);
    api.air_layout_session_free(ust1.session.handle);
  });

  test(`M239 ${label} core rejects corrupt UST1 side-table streams fail-closed`, async () => {
    const api = await instantiateCore(relative);
    const corpus = gridCorpus();
    const arena = makeArena(api);
    arena.reserve(16384);
    const session = writeSession(api, arena, { styles: corpus.styles, nodes: corpus.nodes });

    const goodPtr = writeSideWords(arena, corpus.ust1);
    assert.equal(api.air_layout_set_side_tables(session.handle, goodPtr, corpus.ust1.length), ERR_OK);
    assert.equal(relayout(api, session), ERR_OK);
    const boxesBefore = readBoxes(api, session.handle, corpus.nodes.length);

    const newer = corpus.ust1.slice();
    newer[1] = 2;
    const newerPtr = writeSideWords(arena, newer);
    assert.equal(api.air_layout_set_side_tables(session.handle, newerPtr, newer.length), ERR_INVALID_RECORD);

    const truncated = corpus.ust1.slice(0, corpus.ust1.length - 5);
    const truncPtr = writeSideWords(arena, truncated);
    assert.equal(api.air_layout_set_side_tables(session.handle, truncPtr, truncated.length), ERR_INVALID_RECORD);

    const badChecksum = corpus.ust1.slice();
    badChecksum[14] = (badChecksum[14] ^ 1) >>> 0;
    const badPtr = writeSideWords(arena, badChecksum);
    assert.equal(api.air_layout_set_side_tables(session.handle, badPtr, badChecksum.length), ERR_INVALID_RECORD);

    // Failed stream updates are atomic: the previous UST1 side table stays
    // active and relayout still produces the prior boxes.
    assert.equal(relayout(api, session), ERR_OK);
    assert.deepEqual(readBoxes(api, session.handle, corpus.nodes.length), boxesBefore);

    // Out-of-range StyleRecord ref word (style 1 word 115 -> 99 while the
    // stream has two gridTracks rows) rejects atomically at set_tree/relayout.
    const dv = new DataView(api.memory.buffer);
    dv.setUint32(session.styleTable + 512 + W_GRID_TRACKS_REF * 4, 99, true);
    assert.equal(api.air_layout_set_tree(...session.setTreeArgs), ERR_OK);
    assert.equal(api.air_layout_output_count(session.handle), 0, 'set_tree clears the previous output');
    assert.equal(api.air_layout_set_side_tables(session.handle, goodPtr, corpus.ust1.length), ERR_INVALID_RECORD,
      'set_side_tables validates the patched StyleRecord ref words against the UST1 row counts');
    assert.equal(relayout(api, session), ERR_INVALID_RECORD,
      'relayout rejects out-of-range UST1 refs fail-closed');
    assert.equal(api.air_layout_output_count(session.handle), 0, 'failed relayout produced no partial output');
    api.air_layout_session_free(session.handle);
  });
}
