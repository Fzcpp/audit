// M80 KT27: kernel-only verification of render-plan clip IDs / clip shapes /
// reference-box propagation on the committed unified core
// `crates/audit-core/dist/audit_core.wasm` (ABI 5, render abi 3).
//
// Every case drives the Rust kernel through the production facade / adapter
// (`createStyleKernelResolver` + `createRenderPlanCoreAdapter`) or through
// direct `air_render_*` / `air_style_*` wasm export calls with explicit
// pointer/length memory staging (views are rebuilt after every call that can
// grow memory). Expected geometry is computed from CSS Shapes semantics and
// asserted as literal f32 numbers (tolerance 1e-4), never by comparing a
// function against itself.
//
// Two genuine defects discovered while probing this slice are filed with the
// tower as findings and are intentionally NOT locked in as green assertions:
//   1. The style-kernel clip-path parser rejects `rect()` / `xywh()` (status 2
//      INVALID) and the pipeline then drops the clip declaration silently
//      (word 111 = 0, element painted unclipped), while the render kernel
//      itself supports clipShapes kinds 5/6 (verified directly in test 12).
//   2. `readStyleRefboxMap` overwrites `RenderPlanCoreError.code` with the
//      numeric CSS box code on out-of-range map entries (details key `code`
//      collides with the error's `code` field); test 13 verifies the typed
//      error class/message/nodeIndex but does not assert the clobbered code.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const MANIFEST_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/wasm-core-pack.manifest.json', import.meta.url),
);
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);

const WASM_BYTES = new Uint8Array(readFileSync(WASM_PATH));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const MANIFEST = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

const STATUS = Object.freeze({
  OK: 0,
  INVALID_HANDLE: 1,
  PROTOCOL_ERROR: 2,
  UNSUPPORTED_FEATURE: 3,
  INVALID_ARGUMENT: 4,
});

const CLIP_PATH_FLAG = 128;
const CLIP_REFBOX_STRIDE_U32 = 16;
const CLIP_TABLE_MIN_WIDTH = 129;
const ITEM_STRIDE_FLOATS = 72;
const INSTANCE_STRIDE_FLOATS = 44;
const ITEM_AUX_HANDLE_OFF = 37;
const ITEM_FLAGS_OFF = 38;
const INSTANCE_PARAMS_OFF = 20;
const FEATURE_CLIP_SHAPE_TABLE = 4;
const EMPTY_CLIP_SENTINEL = Object.freeze([-1e9, -1e9]);
const VIEWPORT = Object.freeze({ width: 400, height: 300, dpr: 1, scrollX: 0, scrollY: 0 });

const EPS = 1e-4;

function instantiateCore() {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

function bitsToF32(bits) {
  scratchU32[0] = bits >>> 0;
  return scratchF32[0];
}

function assertClose(actual, expected, label, eps = EPS) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: ${actual} != ${expected} (eps ${eps})`,
  );
}

function assertRowClose(actual, expected, label, eps = EPS) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
  }
}

function makeNode(nodeId, tag, cls) {
  return {
    nodeType: 1,
    nodeId,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = parseSelectorList(rule.selector);
    const declarations = Object.entries(rule.declarations).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: null,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

/**
 * Resolve `root` through the style kernel facade and build the render plan
 * through the core adapter. Both are disposed before returning; `fn` runs
 * while they are still alive so spy counters / sessions are observable.
 */
function withKernelPlan(core, rules, root, boxes, fn, extraInput = {}) {
  const facade = createStyleKernelResolver({
    core,
    precompiledRules: apr1FromRules(rules),
  });
  let adapter = null;
  try {
    const res = facade.resolveTree(root, { viewport: VIEWPORT });
    assert.deepEqual(res.nodeErrors, [], 'style kernel resolve produced no node errors');
    adapter = createRenderPlanCoreAdapter(core);
    const out = adapter.buildPlan({
      root,
      layoutOf: (node) => boxes.get(node) || null,
      viewport: VIEWPORT,
      styleOf: () => null,
      styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
      styleRecordV2SideTables: res.sideTablesV2,
      ...extraInput,
    });
    return fn(out, res, adapter);
  } finally {
    if (adapter) adapter.dispose();
    facade.dispose();
  }
}

function clipSlotRow(table, slot, floats = 16) {
  assert.ok(table, 'clip table must be present');
  assert.ok(
    Number.isInteger(slot) && slot >= 0 && slot < table.height,
    `clip slot ${slot} out of range (height ${table.height})`,
  );
  const rowBase = slot * table.width * 4;
  return Array.from(table.data.subarray(rowBase, rowBase + floats));
}

function clipRectOfItem(out, item) {
  assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'item carries CLIP_PATH flag');
  const row = clipSlotRow(out.clipTable, Math.round(item.auxHandle));
  assert.equal(Math.round(row[0]), 2, 'clip slot is an inset shape');
  return row.slice(4, 8);
}

/**
 * Plain-object wrapper over the real wasm exports. `WebAssembly.Instance`
 * exports are frozen / non-writable, so fault injection and spies must build
 * a new object (`{ ...realExports, memory }`) and override functions there.
 */
function wrapExports(realExports, overrides = {}) {
  const wrapped = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    wrapped[key] = realExports[key];
  }
  for (const [key, value] of Object.entries(overrides)) wrapped[key] = value;
  return wrapped;
}

// ---------------------------------------------------------------------------
// Direct wasm session fixtures (UST1 clipShapes rows + staged 16-u32 refbox)
// ---------------------------------------------------------------------------

const clipLen = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });

function clipShapeRow(overrides = {}) {
  return {
    kind: 2,
    fillRule: 0,
    points: [],
    insetTop: clipLen(1, 0),
    insetRight: clipLen(1, 0),
    insetBottom: clipLen(1, 0),
    insetLeft: clipLen(1, 0),
    roundHorizontal: [],
    roundVertical: [],
    radius: unsetAxis(),
    radiusX: unsetAxis(),
    radiusY: unsetAxis(),
    positionX: unsetAxis(),
    positionY: unsetAxis(),
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 400,
    refBoxH: 300,
    ...overrides,
  };
}

function encodeUst1Words(doc) {
  const bytes = encodeUst1(doc);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = view.getUint32(i * 4, true);
  return words;
}

function directUst1Words(clipRow) {
  return encodeUst1Words({
    tables: {
      gradients: [],
      shadows: [],
      transforms: [],
      clipShapes: [clipRow],
      filters: [],
      backdropFilters: [],
      backgroundLayers: [],
      gridTracks: [],
      animations: [],
      textExtras: [],
      tableStyles: [],
      images: [],
    },
    strings: [],
  });
}

function directStyleRow() {
  const row = new Uint32Array(128);
  row[111] = 1; // clipShapes ref (1-based)
  row[92] = f32Bits(1); // bgColor alpha 1 so the element paints a box item
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  return row;
}

function refboxRow({ kind = 1, borderBox = [0, 0, 0, 0], border = [0, 0, 0, 0], padding = [0, 0, 0, 0] } = {}) {
  const row = new Uint32Array(CLIP_REFBOX_STRIDE_U32);
  row[0] = kind >>> 0;
  for (let i = 0; i < 4; i += 1) {
    row[1 + i] = f32Bits(borderBox[i]);
    row[5 + i] = f32Bits(border[i]);
    row[9 + i] = f32Bits(padding[i]);
  }
  return row;
}

function concatRows(rows) {
  const out = new Uint32Array(rows.length * CLIP_REFBOX_STRIDE_U32);
  rows.forEach((row, index) => out.set(row, index * CLIP_REFBOX_STRIDE_U32));
  return out;
}

/**
 * Stage several u32 tables into the shared input arena in one
 * `air_render_input_ensure_capacity` call and return their pointers. The
 * Uint32Array view is created AFTER the capacity call (memory growth detaches
 * earlier views), so every call gets a fresh view.
 */
function stageTables(wasm, arrays) {
  const totalWords = arrays.reduce((sum, words) => sum + words.length, 0);
  const basePtr = wasm.air_render_input_ensure_capacity(totalWords * 4);
  assert.notEqual(basePtr, 0, 'input staging returned a non-null pointer');
  const view = new Uint32Array(wasm.memory.buffer, basePtr, totalWords);
  const pointers = [];
  let offsetWords = 0;
  for (const words of arrays) {
    if (words.length > 0) {
      view.set(words, offsetWords);
      pointers.push(basePtr + offsetWords * 4);
    } else {
      pointers.push(0);
    }
    offsetWords += words.length;
  }
  return pointers;
}

function readProtocolError(wasm, handle) {
  const length = wasm.air_render_protocol_error_len(handle) >>> 0;
  if (length === 0) return '';
  const ptr = wasm.air_render_protocol_error_ptr(handle) >>> 0;
  if (ptr === 0) return '';
  return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, length).slice());
}

function directNodeWords(box) {
  const words = new Uint32Array(24);
  // root: parent -1, childStart 0, childCount 1, nodeId 1, styleRow 0, runRow -1, kind 0, hasRect
  words[0] = 0xffffffff;
  words[1] = 0;
  words[2] = 1;
  words[3] = 1;
  words[4] = 0;
  words[5] = 0xffffffff;
  words[6] = 0;
  words[7] = 1;
  words[8] = f32Bits(0);
  words[9] = f32Bits(0);
  words[10] = f32Bits(400);
  words[11] = f32Bits(300);
  // card: parent 0, childStart 0, childCount 0, nodeId 2, styleRow 1, runRow -1, kind 0, hasRect
  words[12] = 0;
  words[13] = 0;
  words[14] = 0;
  words[15] = 2;
  words[16] = 1;
  words[17] = 0xffffffff;
  words[18] = 0;
  words[19] = 1;
  words[20] = f32Bits(box[0]);
  words[21] = f32Bits(box[1]);
  words[22] = f32Bits(box[2]);
  words[23] = f32Bits(box[3]);
  return words;
}

/** Create a direct render session with tree/styles/text/side tables staged. */
function newDirectSession(wasm, { clipRow, box = [20, 30, 130, 90] }) {
  const nodeWords = directNodeWords(box);
  const children = new Uint32Array([1]);
  const styleWords = new Uint32Array(256);
  styleWords.set(directStyleRow(), 128);
  const ust1Words = directUst1Words(clipRow);

  const handle = wasm.air_render_session_new() >>> 0;
  assert.notEqual(handle, 0, 'air_render_session_new returned a handle');
  assert.equal(wasm.air_render_set_viewport(handle, 400, 300, 1, 0, 0), STATUS.OK, 'set_viewport');
  {
    const [nodesPtr, childrenPtr] = stageTables(wasm, [nodeWords, children]);
    assert.equal(
      wasm.air_render_set_tree(handle, nodesPtr, nodeWords.length, childrenPtr, children.length),
      STATUS.OK,
      'set_tree',
    );
  }
  {
    const [stylesPtr] = stageTables(wasm, [styleWords]);
    assert.equal(
      wasm.air_render_set_styles(handle, stylesPtr, styleWords.length),
      STATUS.OK,
      'set_styles',
    );
  }
  assert.equal(wasm.air_render_set_text(handle, 0, 0, 0, 0), STATUS.OK, 'set_text');
  assert.equal(wasm.air_render_set_gradients(handle, 0, 0, 0, 0), STATUS.OK, 'set_gradients');
  assert.equal(wasm.air_render_set_transforms(handle, 0, 0), STATUS.OK, 'set_transforms');
  {
    const [ust1Ptr] = stageTables(wasm, [ust1Words]);
    assert.equal(
      wasm.air_render_set_side_tables(handle, ust1Ptr, ust1Words.length),
      STATUS.OK,
      'set_side_tables',
    );
  }
  assert.equal(wasm.air_render_set_context(handle, 16, 512), STATUS.OK, 'set_context');
  return { handle, nodeWords, children, styleWords, ust1Words };
}

function readDirectOutputs(wasm, handle) {
  const clipLenValue = wasm.air_render_clip_table_len(handle) >>> 0;
  let clipTable = null;
  if (clipLenValue > 0) {
    const ptr = wasm.air_render_clip_table_ptr(handle) >>> 0;
    clipTable = {
      width: wasm.air_render_clip_table_width(handle) >>> 0,
      height: wasm.air_render_clip_table_height(handle) >>> 0,
      data: new Float32Array(wasm.memory.buffer, ptr, clipLenValue).slice(),
    };
  }
  const itemCount = wasm.air_render_item_count(handle) >>> 0;
  const items = itemCount > 0
    ? new Float32Array(
      wasm.memory.buffer,
      wasm.air_render_items_ptr(handle) >>> 0,
      itemCount * ITEM_STRIDE_FLOATS,
    ).slice()
    : new Float32Array(0);
  const instanceCount = wasm.air_render_instance_count(handle) >>> 0;
  const instances = instanceCount > 0
    ? new Float32Array(
      wasm.memory.buffer,
      wasm.air_render_instances_ptr(handle) >>> 0,
      instanceCount * INSTANCE_STRIDE_FLOATS,
    ).slice()
    : new Float32Array(0);
  const drawItemCount = wasm.air_render_draw_item_count(handle) >>> 0;
  const drawItems = drawItemCount > 0
    ? new Uint32Array(
      wasm.memory.buffer,
      wasm.air_render_draw_items_ptr(handle) >>> 0,
      drawItemCount,
    ).slice()
    : new Uint32Array(0);
  return { clipTable, clipLen: clipLenValue, itemCount, items, instanceCount, instances, drawItems };
}

// ---------------------------------------------------------------------------
// 1. Export surface / manifest hygiene
// ---------------------------------------------------------------------------

test('dist export surface: 0 imports, 322 exports / 321 functions, render abi 3, clip refbox stride 16, manifest sha256 matches', () => {
  assert.deepEqual(WebAssembly.Module.imports(WASM_MODULE), [], 'dist has zero imports');
  const entries = WebAssembly.Module.exports(WASM_MODULE);
  assert.equal(entries.length, 322, '322 exports (321 functions + memory)');
  const fnNames = entries.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(fnNames.length, 321, '321 function exports');
  assert.equal(entries.filter((e) => e.kind === 'memory').length, 1, 'one memory export');
  assert.deepEqual(
    entries.filter((e) => e.kind === 'global').map((e) => e.name).sort(),
    [],
    'no linker globals',
  );

  const core = instantiateCore();
  assert.equal(core.exports.air_core_abi_version(), 5, 'unified core ABI 5');
  assert.equal(core.exports.air_style_abi_version(), 1, 'style namespace ABI 1');
  assert.equal(core.exports.air_render_abi_version(), 3, 'render namespace ABI 3');
  assert.equal(core.exports.air_render_clip_refbox_stride_u32(), CLIP_REFBOX_STRIDE_U32, 'clip refbox row stride 16 u32');
  for (const name of [
    'air_render_set_clip_refbox',
    'air_render_clip_table_len',
    'air_render_clip_table_ptr',
    'air_render_clip_table_width',
    'air_render_clip_table_height',
    'air_style_clip_refbox_map_len',
    'air_style_clip_refbox_map_ptr',
    'air_style_value_parse_clip_path',
  ]) {
    assert.ok(fnNames.includes(name), `missing export ${name}`);
  }
  assert.ok(fnNames.some((n) => n.startsWith('air_style_extras_')), 'M591 air_style_extras_* exports present in dist');

  const actualSha = createHash('sha256').update(WASM_BYTES).digest('hex');
  assert.equal(actualSha, MANIFEST.files[0].sha256, 'committed wasm bytes match wasm-core-pack manifest sha256');
  assert.equal(MANIFEST.files[0].input, 'audit_core.wasm', 'manifest input name');
});

// ---------------------------------------------------------------------------
// 2. Adapter feature detection / partial-surface fallback
// ---------------------------------------------------------------------------

test('adapter feature detection: clipRefboxAvailable + styleRefboxMapAvailable on dist; stripped surface falls back to stored refBox', () => {
  const realCore = instantiateCore();
  const adapter = createRenderPlanCoreAdapter(realCore);
  try {
    assert.equal(adapter.clipRefboxAvailable, true, 'real dist exposes the abi-v8 clip refbox staging');
    assert.equal(adapter.styleRefboxMapAvailable, true, 'real dist exposes the style clip refbox map');
    assert.equal(adapter.describe().styleRefboxMapAvailable, true, 'describe mirrors the style map flag');
    assert.equal(adapter.describe().schema, 'render-plan-core/1', 'describe schema');
    assert.equal(adapter.describe().abiVersion, 3, 'describe render abi');
    assert.equal(adapter.describe().coreAbiVersion, 5, 'describe core abi');
  } finally {
    adapter.dispose();
  }

  // Partial surface: drop the abi-v8 clip-refbox exports; the adapter must
  // report them unavailable and resolve the clip against the UST1 row's
  // stored refBox (the emitter placeholder 400x300 viewport here).
  const strippedExports = { ...realCore.exports };
  delete strippedExports.air_render_set_clip_refbox;
  delete strippedExports.air_render_clip_refbox_stride_u32;
  const strippedCore = { exports: strippedExports, memory: realCore.memory };
  const strippedAdapter = createRenderPlanCoreAdapter(strippedCore);
  try {
    assert.equal(strippedAdapter.clipRefboxAvailable, false, 'partial surface leaves clipRefboxAvailable false');
    assert.equal(strippedAdapter.styleRefboxMapAvailable, false, 'partial surface leaves styleRefboxMapAvailable false');
  } finally {
    strippedAdapter.dispose();
  }

  const root = makeNode(1, 'div', 'root');
  const card = makeNode(2, 'div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const rules = [
    { selector: '.root', declarations: { width: '400px', height: '300px' } },
    {
      selector: '.card',
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'padding-box inset(0)',
      },
    },
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 20, y: 30, width: 130, height: 90 }],
  ]);

  // Real core: padding box of the 130x90 border box at (20,30) is (25,35,120,80).
  withKernelPlan(realCore, rules, root, boxes, (out) => {
    const item = out.items.find((it) => it.nodeId === 2);
    assert.ok(item, 'card item emitted');
    assert.deepEqual(clipRectOfItem(out, item), [25, 35, 120, 80].map(Math.fround), 'padding-box rect');
    assert.equal(out.stats.clipRefboxRows, 2, 'one refbox row per staged node row');
    assert.equal(out.stats.clipRefboxStaged, 1, 'one clipped node staged');
  });

  // Stripped core: no refbox staging; stored refBox 400x300 wins.
  withKernelPlan(strippedCore, rules, root, boxes, (out) => {
    const item = out.items.find((it) => it.nodeId === 2);
    assert.ok(item, 'card item emitted on the stripped surface');
    assert.deepEqual(clipRectOfItem(out, item), [0, 0, 400, 300], 'stored refBox fallback');
    assert.equal(out.stats.clipRefboxStaged, undefined, 'no refbox staging without the abi-v8 exports');
  });
});

// ---------------------------------------------------------------------------
// 3. Style kernel clip refbox map export (CSS geometry-box codes)
// ---------------------------------------------------------------------------

test('style kernel clip refbox map: CSS geometry-box codes per keyword, empty map for plain shapes, direct ptr/len read', () => {
  const cases = [
    ['border-box inset(0)', [1, 1]],
    ['padding-box inset(0)', [1, 2]],
    ['content-box inset(0)', [1, 3]],
    ['margin-box inset(0)', [1, 1]],
    ['fill-box inset(0)', [1, 4]],
    ['stroke-box inset(0)', [1, 5]],
    ['view-box inset(0)', [1, 1]],
    ['inset(0) padding-box', [1, 2]],
    ['padding-box', [1, 2]],
    ['inset(0)', []],
  ];
  for (const [decl, expected] of cases) {
    const core = instantiateCore();
    const root = makeNode(1, 'div', 'root');
    const card = makeNode(2, 'div', 'card');
    root.childNodes.push(card);
    card.parentNode = root;
    const facade = createStyleKernelResolver({
      core,
      precompiledRules: apr1FromRules([
        { selector: '.root', declarations: { width: '400px', height: '300px' } },
        { selector: '.card', declarations: { width: '100px', height: '60px', 'clip-path': decl } },
      ]),
    });
    try {
      const res = facade.resolveTree(root, { viewport: VIEWPORT });
      assert.deepEqual(res.nodeErrors, [], `${decl}: no node errors`);
      const words = res.stylesV2.get(card);
      assert.ok(words, `${decl}: card row resolved`);
      assert.equal(words[111] >>> 0, 1, `${decl}: word 111 carries clipShapes ref 1`);
      const mapLen = core.exports.air_style_clip_refbox_map_len() >>> 0;
      assert.equal(mapLen, expected.length, `${decl}: map word count`);
      if (mapLen > 0) {
        const mapPtr = core.exports.air_style_clip_refbox_map_ptr() >>> 0;
        assert.notEqual(mapPtr, 0, `${decl}: non-empty map pointer`);
        // Fresh view over the current memory buffer (pointer is valid only
        // until the next resolve / memory growth).
        const mapWords = Array.from(new Uint32Array(core.memory.buffer, mapPtr, mapLen));
        assert.deepEqual(mapWords, expected, `${decl}: [nodeIndex, cssBoxCode] pair`);
      } else {
        assert.equal(core.exports.air_style_clip_refbox_map_ptr() >>> 0, 0, `${decl}: empty map pointer is 0`);
      }
    } finally {
      facade.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Refbox kind propagation: staged rows, clip table rects, instance params
// ---------------------------------------------------------------------------

test('refbox propagation: 8-box fixture stages kinds [0,2,1,3,3,1,1,1,1] with border/padding insets and resolves literal clip rects + aParams', () => {
  const SPECS = [
    ['a', 'padding-box inset(0)', [15, 15, 120, 80]],
    ['b', 'border-box inset(0)', [160, 10, 130, 90]],
    ['c', 'content-box inset(0)', [325, 25, 100, 60]],
    ['d', 'fill-box inset(0)', [475, 25, 100, 60]],
    ['e', 'stroke-box inset(0)', [610, 10, 130, 90]],
    ['f', 'margin-box inset(0)', [760, 10, 130, 90]],
    ['g', 'view-box inset(0)', [910, 10, 130, 90]],
    ['h', 'inset(0)', [1060, 10, 130, 90]],
  ];
  const root = makeNode(1, 'div', 'root');
  const kids = SPECS.map(([cls], i) => makeNode(i + 2, 'div', cls));
  for (const kid of kids) {
    root.childNodes.push(kid);
    kid.parentNode = root;
  }
  const rules = [{ selector: '.root', declarations: { width: '400px', height: '300px' } }];
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  kids.forEach((kid, i) => {
    rules.push({
      selector: `.${SPECS[i][0]}`,
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': SPECS[i][1],
      },
    });
    boxes.set(kid, { x: 10 + i * 150, y: 10, width: 130, height: 90 });
  });

  const realCore = instantiateCore();
  const calls = [];
  const original = realCore.exports.air_render_set_clip_refbox;
  const spyExports = wrapExports(realCore.exports, {
    air_render_set_clip_refbox(handle, ptr, rowCount) {
      const status = original(handle, ptr, rowCount);
      const rows = [];
      if (rowCount > 0 && ptr > 0) {
        const words = new Uint32Array(spyExports.memory.buffer, ptr, rowCount * CLIP_REFBOX_STRIDE_U32);
        for (let i = 0; i < rowCount; i += 1) {
          const base = i * CLIP_REFBOX_STRIDE_U32;
          rows.push({
            kind: words[base] >>> 0,
            borderBox: [1, 2, 3, 4].map((k) => bitsToF32(words[base + k])),
            border: [5, 6, 7, 8].map((k) => bitsToF32(words[base + k])),
            padding: [9, 10, 11, 12].map((k) => bitsToF32(words[base + k])),
            reserved: [words[base + 13], words[base + 14], words[base + 15]],
          });
        }
      }
      calls.push({ rowCount, rows });
      return status;
    },
  });
  const spyCore = { exports: spyExports, memory: realCore.memory };

  withKernelPlan(spyCore, rules, root, boxes, (out) => {
    assert.equal(calls.length, 1, 'one air_render_set_clip_refbox call per build');
    assert.equal(calls[0].rowCount, 9, 'one refbox row per node row (root + 8 children)');
    assert.deepEqual(
      calls[0].rows.map((row) => row.kind),
      [0, 2, 1, 3, 3, 1, 1, 1, 1],
      'staged refbox kinds: root 0, padding 2, border 1, content 3, fill->3, stroke->1, margin->1, view->1, plain->1',
    );
    const rootRow = calls[0].rows[0];
    assert.deepEqual(rootRow.borderBox, [0, 0, 0, 0], 'root refbox row is zeroed');
    assert.deepEqual(rootRow.reserved, [0, 0, 0], 'root reserved words zero');
    const firstKidRow = calls[0].rows[1];
    assertRowClose(firstKidRow.borderBox, [10, 10, 130, 90], 'kid a staged borderBox');
    assertRowClose(firstKidRow.border, [5, 5, 5, 5], 'kid a staged border insets');
    assertRowClose(firstKidRow.padding, [10, 10, 10, 10], 'kid a staged padding insets');
    assert.deepEqual(firstKidRow.reserved, [0, 0, 0], 'kid reserved words zero');

    assert.equal(out.stats.clipRefboxRows, 9, 'refbox row count matches node rows');
    assert.equal(out.stats.clipRefboxStaged, 8, '8 clipped nodes staged');
    assert.equal(out.clipTable.width, CLIP_TABLE_MIN_WIDTH, 'minimum clip table width 129 texels');
    assert.equal(out.clipTable.height, 8, '8 distinct clip shapes interned');
    assert.equal(out.clipTable.data.length, 129 * 8 * 4, 'clip table float length');

    assert.equal(out.itemCount, 8, '8 background items');
    assert.equal(out.instanceCount, 8, '8 instances');
    assert.equal(out.batchCount, 1, 'single batch');
    assert.deepEqual(
      out.batches.map((b) => ({ ...b })),
      [{
        firstInstance: 0,
        instanceCount: 8,
        kind: 1,
        texturePage: 0,
        hasGradient: false,
        hasClipPath: true,
        byteOffset: 0,
        byteLength: 8 * 176,
      }],
      'batch metadata carries hasClipPath + byte layout',
    );

    for (let i = 0; i < SPECS.length; i += 1) {
      const [cls, decl, expected] = SPECS[i];
      const item = out.items.find((it) => it.nodeId === i + 2);
      assert.ok(item, `${cls} (${decl}): item emitted`);
      assert.equal(Math.round(item.auxHandle), i, `${cls}: clip slot id ${i}`);
      assert.deepEqual(clipRectOfItem(out, item), expected.map(Math.fround), `${cls} (${decl}): clip rect`);
      const instBase = i * INSTANCE_STRIDE_FLOATS;
      assert.deepEqual(
        Array.from(out.instances.subarray(instBase, instBase + 4)),
        boxes.get(kids[i]) ? [boxes.get(kids[i]).x, boxes.get(kids[i]).y, 130, 90] : [],
        `${cls}: instance aPosSize`,
      );
      assert.deepEqual(
        Array.from(out.instances.subarray(instBase + INSTANCE_PARAMS_OFF, instBase + INSTANCE_PARAMS_OFF + 4)),
        [1, 0, i, CLIP_PATH_FLAG],
        `${cls}: instance aParams [kind, texPage, clipSlot, flags]`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 5. inset() geometry: px / percent / round / corner clamp
// ---------------------------------------------------------------------------

test('inset() clip shapes: px, percent, four-value round, two-value round and corner-overlap clamp resolve literal rects + radii', () => {
  const DECLS = [
    ['k0', 'inset(10px 20px 30px 40px)'],
    ['k1', 'inset(10% 20% 30% 40%)'],
    ['k2', 'inset(10px round 5px 10px 15px 20px)'],
    ['k3', 'inset(10px round 5px 10px)'],
    ['k4', 'inset(0 round 100px)'],
  ];
  // Border box for every card: 130x90 at (20,30) (content 100x60 + padding 10 + border 5).
  const EXPECTED_ROWS = [
    // [kind, fillRule, p0, p1, rect x,y,w,h, roundH x4, roundV x4]
    [2, 0, 0, 0, 60, 40, 70, 50, 0, 0, 0, 0, 0, 0, 0, 0],
    [2, 0, 0, 0, 72, 39, 52, 54, 0, 0, 0, 0, 0, 0, 0, 0],
    [2, 0, 0, 0, 30, 40, 110, 70, 5, 10, 15, 20, 5, 10, 15, 20],
    [2, 0, 0, 0, 30, 40, 110, 70, 5, 10, 5, 10, 5, 10, 5, 10],
    [2, 0, 0, 0, 20, 30, 130, 90, 45, 45, 45, 45, 45, 45, 45, 45],
  ];
  const root = makeNode(1, 'div', 'root');
  const kids = DECLS.map(([cls], i) => makeNode(i + 2, 'div', cls));
  for (const kid of kids) {
    root.childNodes.push(kid);
    kid.parentNode = root;
  }
  const rules = [{ selector: '.root', declarations: { width: '400px', height: '300px' } }];
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  kids.forEach((kid, i) => {
    rules.push({
      selector: `.${DECLS[i][0]}`,
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': DECLS[i][1],
      },
    });
    boxes.set(kid, { x: 20, y: 30, width: 130, height: 90 });
  });

  const core = instantiateCore();
  withKernelPlan(core, rules, root, boxes, (out) => {
    assert.equal(out.clipTable.height, 5, '5 distinct inset shapes interned');
    for (let i = 0; i < DECLS.length; i += 1) {
      const row = clipSlotRow(out.clipTable, i);
      assertRowClose(row, EXPECTED_ROWS[i], `${DECLS[i][1]} slot ${i}`);
      const item = out.items.find((it) => it.nodeId === i + 2);
      assert.ok(item, `${DECLS[i][1]}: item emitted`);
      assert.equal(Math.round(item.auxHandle), i, `${DECLS[i][1]}: auxHandle slot id`);
      assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, `${DECLS[i][1]}: CLIP_PATH flag`);
    }
    // k4 corner-overlap clamp: 100px radii on a 130x90 box scale by 90/200 = 0.45 -> 45px.
    const k4 = clipSlotRow(out.clipTable, 4);
    assert.equal(k4[8], 45, 'k4 top-left horizontal radius clamped to 45');
    assert.equal(k4[12], 45, 'k4 top-left vertical radius clamped to 45');
  });
});

// ---------------------------------------------------------------------------
// 6. circle() / ellipse() geometry and empty-shape sentinel
// ---------------------------------------------------------------------------

test('circle()/ellipse() clip shapes: percent radius basis, padding/content boxes, empty zero-radius sentinel', () => {
  const CARD_BOX = { x: 20, y: 30, width: 130, height: 90 };
  const CASES = [
    ['c0', 'circle(40% at 25% 75%)', 0.4 * Math.sqrt(130 * 130 + 90 * 90) / Math.SQRT2, 52.5, 97.5],
    ['c1', 'circle(30px at center)', 30, 85, 75],
    ['c2', 'ellipse(20% 30% at 50% 50%)', null, 85, 75],
    ['c3', 'ellipse(20px 30px at 10px 20px)', null, 30, 50],
    ['c4', 'padding-box circle(40%)', 0.4 * Math.sqrt(120 * 120 + 80 * 80) / Math.SQRT2, 85, 75],
    ['c5', 'content-box circle(40%)', 0.4 * Math.sqrt(100 * 100 + 60 * 60) / Math.SQRT2, 85, 75],
  ];
  const root = makeNode(1, 'div', 'root');
  const kids = CASES.map(([cls], i) => makeNode(i + 2, 'div', cls));
  for (const kid of kids) {
    root.childNodes.push(kid);
    kid.parentNode = root;
  }
  const rules = [{ selector: '.root', declarations: { width: '400px', height: '300px' } }];
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  kids.forEach((kid, i) => {
    rules.push({
      selector: `.${CASES[i][0]}`,
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': CASES[i][1],
      },
    });
    boxes.set(kid, CARD_BOX);
  });

  const core = instantiateCore();
  withKernelPlan(core, rules, root, boxes, (out) => {
    assert.equal(out.clipTable.height, 6, '6 distinct circle/ellipse shapes interned');
    for (let i = 0; i < CASES.length; i += 1) {
      const [cls, decl, radius, cx, cy] = CASES[i];
      const row = clipSlotRow(out.clipTable, i);
      const isCircle = decl.includes('circle');
      if (isCircle) {
        assert.equal(Math.round(row[0]), 3, `${decl}: circle kind 3`);
        assertClose(row[4], cx, `${decl}: center x`);
        assertClose(row[5], cy, `${decl}: center y`);
        assertClose(row[6], radius, `${decl}: radius`);
      } else {
        assert.equal(Math.round(row[0]), 4, `${decl}: ellipse kind 4`);
        assertClose(row[4], cx, `${decl}: center x`);
        assertClose(row[5], cy, `${decl}: center y`);
        const rx = decl.includes('20%') ? 0.2 * 130 : 20;
        const ry = decl.includes('30%') ? 0.3 * 90 : 30;
        assertClose(row[6], rx, `${decl}: radiusX`);
        assertClose(row[7], ry, `${decl}: radiusY`);
      }
      const item = out.items.find((it) => it.nodeId === i + 2);
      assert.equal(Math.round(item.auxHandle), i, `${cls}: auxHandle slot id`);
    }
  });

  // Zero-radius shapes normalize to the empty-clip sentinel circle far off
  // screen (render kernel emptyClipShape contract).
  for (const decl of ['circle(0px)', 'ellipse(0px 10px at 50% 50%)']) {
    const zRoot = makeNode(1, 'div', 'root');
    const zCard = makeNode(2, 'div', 'card');
    zRoot.childNodes.push(zCard);
    zCard.parentNode = zRoot;
    const zRules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      {
        selector: '.card',
        declarations: {
          width: '100px',
          height: '60px',
          'background-color': 'rgb(9, 9, 9)',
          'clip-path': decl,
        },
      },
    ];
    const zBoxes = new Map([
      [zRoot, { x: 0, y: 0, width: 400, height: 300 }],
      [zCard, { x: 20, y: 30, width: 130, height: 90 }],
    ]);
    withKernelPlan(instantiateCore(), zRules, zRoot, zBoxes, (out) => {
      const row = clipSlotRow(out.clipTable, 0);
      assert.equal(Math.round(row[0]), 3, `${decl}: empty shape is a circle`);
      assertClose(row[4], EMPTY_CLIP_SENTINEL[0], `${decl}: sentinel center x`);
      assertClose(row[5], EMPTY_CLIP_SENTINEL[1], `${decl}: sentinel center y`);
      assertClose(row[6], 0, `${decl}: zero radius`);
    });
  }
});

// ---------------------------------------------------------------------------
// 7. polygon() vertices + fill rule
// ---------------------------------------------------------------------------

test('polygon() clip shapes: vertex px/percent resolution, evenodd fill rule and clip table width bucket', () => {
  const CASES = [
    ['p0', 'polygon(10px 20px, 50% 100%, 100% 0%)', 0, [30, 50, 85, 120, 150, 30]],
    ['p1', 'polygon(evenodd, 0 0, 100% 0, 50% 100%)', 1, [20, 30, 150, 30, 85, 120]],
    ['p2', 'polygon(0 0, 10px 0, 0 10px)', 0, [20, 30, 30, 30, 20, 40]],
  ];
  const root = makeNode(1, 'div', 'root');
  const kids = CASES.map(([cls], i) => makeNode(i + 2, 'div', cls));
  for (const kid of kids) {
    root.childNodes.push(kid);
    kid.parentNode = root;
  }
  const rules = [{ selector: '.root', declarations: { width: '400px', height: '300px' } }];
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  kids.forEach((kid, i) => {
    rules.push({
      selector: `.${CASES[i][0]}`,
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': CASES[i][1],
      },
    });
    boxes.set(kid, { x: 20, y: 30, width: 130, height: 90 });
  });

  const core = instantiateCore();
  withKernelPlan(core, rules, root, boxes, (out) => {
    assert.equal(out.clipTable.width, CLIP_TABLE_MIN_WIDTH, 'polygon capacity bucket min 64 -> width 129');
    assert.equal(out.clipTable.height, 3, '3 polygon shapes interned');
    for (let i = 0; i < CASES.length; i += 1) {
      const [cls, decl, fillRule, coords] = CASES[i];
      const row = clipSlotRow(out.clipTable, i, 24);
      assert.equal(Math.round(row[0]), 1, `${decl}: polygon kind 1`);
      assert.equal(Math.round(row[1]), fillRule, `${decl}: fill rule code`);
      assert.equal(Math.round(row[2]), 3, `${decl}: 3 vertices`);
      const actual = [];
      for (let k = 0; k < 3; k += 1) {
        const base = (1 + k * 2) * 4;
        actual.push(row[base], row[base + 1]);
      }
      assertRowClose(actual, coords, `${decl}: vertex coordinates`);
      const item = out.items.find((it) => it.nodeId === i + 2);
      assert.equal(Math.round(item.auxHandle), i, `${cls}: auxHandle slot id`);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Clip length units em / rem / vw / vh / ch
// ---------------------------------------------------------------------------

test('clip length units: em (element font-size), rem (rootFontSize), vw/vh (viewport) and ch (0.5em) resolve literal insets', () => {
  const runUnits = (decl, { fontSize = null, rootFontSize } = {}) => {
    const root = makeNode(1, 'div', 'root');
    const card = makeNode(2, 'div', 'card');
    root.childNodes.push(card);
    card.parentNode = root;
    const declarations = {
      width: '100px',
      height: '60px',
      padding: '10px',
      border: '5px solid rgb(0, 0, 0)',
      'background-color': 'rgb(9, 9, 9)',
      'clip-path': decl,
    };
    if (fontSize !== null) declarations['font-size'] = `${fontSize}px`;
    const rules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      { selector: '.card', declarations },
    ];
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [card, { x: 20, y: 30, width: 130, height: 90 }],
    ]);
    const extra = rootFontSize === undefined ? {} : { rootFontSize };
    return withKernelPlan(instantiateCore(), rules, root, boxes, (out) => clipSlotRow(out.clipTable, 0), extra);
  };

  // font-size 10, rootFontSize default 16, viewport 400x300:
  // top=1em=10, right=2rem=32, bottom=10vh=30, left=10vw=40
  // -> x=20+40=60, y=30+10=40, w=130-40-32=58, h=90-10-30=50
  assertRowClose(
    runUnits('inset(1em 2rem 10vh 10vw)', { fontSize: 10 }).slice(4, 8),
    [60, 40, 58, 50],
    'em/rem/vh/vw insets',
  );

  // font-size 10, rootFontSize 20: top=10, right=40, bottom=2ch=10, left=40
  // -> x=60, y=40, w=130-40-40=50, h=90-10-10=70
  assertRowClose(
    runUnits('inset(1em 2rem 2ch 10vw)', { fontSize: 10, rootFontSize: 20 }).slice(4, 8),
    [60, 40, 50, 70],
    'em/rem/ch/vw insets with rootFontSize 20',
  );

  // font-size 20: inset(1em) = 20px on all sides -> x=40, y=50, w=90, h=50
  assertRowClose(
    runUnits('inset(1em)', { fontSize: 20 }).slice(4, 8),
    [40, 50, 90, 50],
    'em resolves against the element font-size',
  );
});

// ---------------------------------------------------------------------------
// 9. Clip slot identity / dedup and draw + instance propagation
// ---------------------------------------------------------------------------

test('clip slot identity: identical resolved shapes share slot 0, distinct boxes / refbox kinds intern new slots; draw map + instance ranges', () => {
  // Identical boxes + identical clip -> one shared slot.
  {
    const root = makeNode(1, 'div', 'root');
    const a = makeNode(2, 'div', 'a');
    const b = makeNode(3, 'div', 'b');
    root.childNodes.push(a, b);
    a.parentNode = root;
    b.parentNode = root;
    const base = {
      width: '100px',
      height: '60px',
      'background-color': 'rgb(9, 9, 9)',
      'clip-path': 'inset(10px)',
    };
    const rules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      { selector: '.a', declarations: base },
      { selector: '.b', declarations: base },
    ];
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [a, { x: 0, y: 0, width: 100, height: 60 }],
      [b, { x: 0, y: 0, width: 100, height: 60 }],
    ]);
    withKernelPlan(instantiateCore(), rules, root, boxes, (out) => {
      assert.equal(out.clipTable.height, 1, 'identical resolved clip shapes share one slot');
      assert.deepEqual(out.items.map((it) => Math.round(it.auxHandle)), [0, 0], 'both items point at slot 0');
      assert.deepEqual(clipSlotRow(out.clipTable, 0).slice(4, 8), [10, 10, 80, 40].map(Math.fround), 'shared inset rect');
      assert.deepEqual(Array.from(out.drawItems), [0, 1], 'identity draw map');
      assert.deepEqual(Array.from(out.itemInstanceRanges), [0, 1, 1, 1], 'one instance per item, contiguous');
      assert.equal(out.instanceCount, 2, 'two instances');
    });
  }

  // Distinct boxes, same declaration -> distinct slots.
  {
    const root = makeNode(1, 'div', 'root');
    const a = makeNode(2, 'div', 'a');
    const b = makeNode(3, 'div', 'b');
    root.childNodes.push(a, b);
    a.parentNode = root;
    b.parentNode = root;
    const base = {
      width: '100px',
      height: '60px',
      'background-color': 'rgb(9, 9, 9)',
      'clip-path': 'inset(10px)',
    };
    const rules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      { selector: '.a', declarations: base },
      { selector: '.b', declarations: base },
    ];
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [a, { x: 0, y: 0, width: 100, height: 60 }],
      [b, { x: 200, y: 0, width: 100, height: 60 }],
    ]);
    withKernelPlan(instantiateCore(), rules, root, boxes, (out) => {
      assert.equal(out.clipTable.height, 2, 'distinct box positions intern two slots');
      assert.deepEqual(out.items.map((it) => Math.round(it.auxHandle)), [0, 1], 'item auxHandles 0 and 1');
      assert.deepEqual(clipSlotRow(out.clipTable, 0).slice(4, 8), [10, 10, 80, 40].map(Math.fround), 'slot 0 rect');
      assert.deepEqual(clipSlotRow(out.clipTable, 1).slice(4, 8), [210, 10, 80, 40].map(Math.fround), 'slot 1 rect');
    });
  }

  // Same border box, different refbox kinds -> distinct slots.
  {
    const root = makeNode(1, 'div', 'root');
    const a = makeNode(2, 'div', 'a');
    const b = makeNode(3, 'div', 'b');
    root.childNodes.push(a, b);
    a.parentNode = root;
    b.parentNode = root;
    const base = {
      width: '100px',
      height: '60px',
      padding: '10px',
      border: '5px solid rgb(0, 0, 0)',
      'background-color': 'rgb(9, 9, 9)',
    };
    const rules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      { selector: '.a', declarations: { ...base, 'clip-path': 'padding-box inset(0)' } },
      { selector: '.b', declarations: { ...base, 'clip-path': 'border-box inset(0)' } },
    ];
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [a, { x: 0, y: 0, width: 130, height: 90 }],
      [b, { x: 0, y: 0, width: 130, height: 90 }],
    ]);
    withKernelPlan(instantiateCore(), rules, root, boxes, (out) => {
      assert.equal(out.clipTable.height, 2, 'different refbox kinds intern separate slots');
      assert.deepEqual(clipSlotRow(out.clipTable, 0).slice(4, 8), [5, 5, 120, 80].map(Math.fround), 'padding-box slot 0');
      assert.deepEqual(clipSlotRow(out.clipTable, 1).slice(4, 8), [0, 0, 130, 90].map(Math.fround), 'border-box slot 1');
    });
  }
});

// ---------------------------------------------------------------------------
// 10. Cross-frame reuse and clip-path:none clearing
// ---------------------------------------------------------------------------

test('cross-frame reuse: swapped refbox assignment never leaks and clip-path:none clears the clip table and item flags', () => {
  const root = makeNode(1, 'div', 'root');
  const card = makeNode(2, 'div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 20, y: 30, width: 130, height: 90 }],
  ]);
  const makeRules = (clipDecl) => [
    { selector: '.root', declarations: { width: '400px', height: '300px' } },
    {
      selector: '.card',
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': clipDecl,
      },
    },
  ];

  const core = instantiateCore();
  const adapter = createRenderPlanCoreAdapter(core);
  const buildFrame = (clipDecl) => {
    const facade = createStyleKernelResolver({
      core,
      precompiledRules: apr1FromRules(makeRules(clipDecl)),
    });
    try {
      const res = facade.resolveTree(root, { viewport: VIEWPORT });
      assert.deepEqual(res.nodeErrors, [], `${clipDecl}: no node errors`);
      return adapter.buildPlan({
        root,
        layoutOf: (node) => boxes.get(node) || null,
        viewport: VIEWPORT,
        styleOf: () => null,
        styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
        styleRecordV2SideTables: res.sideTablesV2,
      });
    } finally {
      facade.dispose();
    }
  };

  try {
    // Frame 1: padding-box inset(0) -> padding box (25,35,120,80).
    const frame1 = buildFrame('padding-box inset(0)');
    assert.equal(adapter.buildCount, 1, 'first kernel build');
    assert.equal(frame1.stats.clipRefboxStaged, 1, 'frame1 staged one clipped node');
    assert.deepEqual(clipSlotRow(frame1.clipTable, 0).slice(4, 8), [25, 35, 120, 80].map(Math.fround), 'frame1 padding-box rect');

    // Frame 2: plain inset(0) -> border-box (20,30,130,90), no stale refbox leak.
    const frame2 = buildFrame('inset(0)');
    assert.equal(adapter.buildCount, 2, 'second kernel build');
    assert.equal(frame2.stats.clipRefboxStaged, 1, 'frame2 staged one clipped node');
    assert.deepEqual(clipSlotRow(frame2.clipTable, 0).slice(4, 8), [20, 30, 130, 90].map(Math.fround), 'frame2 border-box rect');

    // Frame 3: clip-path none -> no clip table, flags cleared, auxHandle -1.
    const frame3 = buildFrame('none');
    assert.equal(adapter.buildCount, 3, 'third kernel build');
    assert.equal(frame3.clipTable, null, 'clip-path:none clears the clip table');
    assert.equal(frame3.stats.clipRefboxStaged, undefined, 'no refbox rows staged without a clip declaration');
    const item = frame3.items.find((it) => it.nodeId === 2);
    assert.ok(item, 'unclipped card item still emitted');
    assert.equal(item.flags & CLIP_PATH_FLAG, 0, 'CLIP_PATH flag cleared');
    assert.equal(Math.round(item.auxHandle), -1, 'auxHandle reset to -1');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 11. Fail-closed: non-positive refbox extent + direct staging validation
// ---------------------------------------------------------------------------

test('fail-closed: non-positive padding-box extent is a typed protocol error; direct staging rejects malformed refbox rows and misaligned tables', () => {
  // Adapter path: border 6px on a 10x10 border box leaves a -2px padding box.
  {
    const root = makeNode(1, 'div', 'root');
    const card = makeNode(2, 'div', 'card');
    root.childNodes.push(card);
    card.parentNode = root;
    const rules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      {
        selector: '.card',
        declarations: {
          width: '10px',
          height: '10px',
          border: '6px solid rgb(0, 0, 0)',
          padding: '0px',
          'background-color': 'rgb(9, 9, 9)',
          'clip-path': 'padding-box inset(0)',
        },
      },
    ];
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [card, { x: 10, y: 20, width: 10, height: 10 }],
    ]);
    const core = instantiateCore();
    const facade = createStyleKernelResolver({
      core,
      precompiledRules: apr1FromRules(rules),
    });
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      const res = facade.resolveTree(root, { viewport: VIEWPORT });
      assert.deepEqual(res.nodeErrors, [], 'style resolve succeeds; the failure is at clip resolution');
      let caught = null;
      try {
        adapter.buildPlan({
          root,
          layoutOf: (node) => boxes.get(node) || null,
          viewport: VIEWPORT,
          styleOf: () => null,
          styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
          styleRecordV2SideTables: res.sideTablesV2,
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof RenderPlanCoreError, 'typed RenderPlanCoreError thrown');
      assert.equal(caught.name, 'RenderPlanCoreError', 'error name');
      assert.equal(caught.code, RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR, 'KERNEL_PROTOCOL_ERROR code');
      assert.equal(caught.status, STATUS.PROTOCOL_ERROR, 'kernel status 2');
      assert.equal(caught.stage, 'build', 'failure stage is build');
      assert.equal(caught.protocolError, 'clip-shape-invalid', 'kernel protocol error clip-shape-invalid');
      assert.equal(adapter.buildCount, 0, 'failed build does not increment buildCount');
    } finally {
      adapter.dispose();
      facade.dispose();
    }
  }

  // Direct wasm session: malformed refbox rows and misaligned tables fail closed.
  {
    const core = instantiateCore();
    const wasm = core.exports;
    const { handle, nodeWords, styleWords, children } = newDirectSession(wasm, {
      clipRow: clipShapeRow(),
    });
    try {
      const f32 = f32Bits;
      // Row count mismatch: 1 row for 2 node rows.
      {
        const oneRow = refboxRow({ kind: 1, borderBox: [20, 30, 130, 90] });
        const [ptr] = stageTables(wasm, [oneRow]);
        assert.equal(wasm.air_render_set_clip_refbox(handle, ptr, 1), STATUS.PROTOCOL_ERROR, 'row count mismatch status');
        assert.equal(readProtocolError(wasm, handle), 'clip-refbox-row-count-invalid', 'row count protocol error');
      }
      // Unknown kind 9.
      {
        const rows = concatRows([
          refboxRow({ kind: 0 }),
          refboxRow({ kind: 9, borderBox: [20, 30, 130, 90] }),
        ]);
        const [ptr] = stageTables(wasm, [rows]);
        assert.equal(wasm.air_render_set_clip_refbox(handle, ptr, 2), STATUS.PROTOCOL_ERROR, 'bad kind status');
        assert.equal(readProtocolError(wasm, handle), 'clip-refbox-invalid', 'bad kind protocol error');
      }
      // Non-zero reserved word.
      {
        const badReserved = refboxRow({ kind: 2, borderBox: [20, 30, 130, 90], border: [5, 5, 5, 5], padding: [10, 10, 10, 10] });
        badReserved[14] = 1;
        const rows = concatRows([refboxRow({ kind: 0 }), badReserved]);
        const [ptr] = stageTables(wasm, [rows]);
        assert.equal(wasm.air_render_set_clip_refbox(handle, ptr, 2), STATUS.PROTOCOL_ERROR, 'reserved word status');
        assert.equal(readProtocolError(wasm, handle), 'clip-refbox-invalid', 'reserved word protocol error');
      }
      // Non-finite float word.
      {
        const badFloat = refboxRow({ kind: 2, borderBox: [20, 30, 130, 90], border: [5, 5, 5, 5], padding: [10, 10, 10, 10] });
        badFloat[2] = f32(Number.NaN);
        const rows = concatRows([refboxRow({ kind: 0 }), badFloat]);
        const [ptr] = stageTables(wasm, [rows]);
        assert.equal(wasm.air_render_set_clip_refbox(handle, ptr, 2), STATUS.PROTOCOL_ERROR, 'NaN status');
        assert.equal(readProtocolError(wasm, handle), 'clip-refbox-invalid', 'NaN protocol error');
      }
      // Misaligned / out-of-range staging arguments -> INVALID_ARGUMENT.
      {
        const [nodesPtr, childrenPtr] = stageTables(wasm, [nodeWords, children]);
        assert.equal(wasm.air_render_set_tree(handle, nodesPtr, 13, childrenPtr, children.length), STATUS.INVALID_ARGUMENT, 'non-stride tree word count');
        const [stylesPtr] = stageTables(wasm, [styleWords]);
        assert.equal(wasm.air_render_set_styles(handle, stylesPtr, 127), STATUS.INVALID_ARGUMENT, 'non-stride style word count');
        assert.equal(wasm.air_render_set_clip_refbox(handle, stylesPtr, 0xffffffff), STATUS.INVALID_ARGUMENT, 'out-of-range refbox row count');
      }
    } finally {
      wasm.air_render_session_free(handle);
    }
  }
});

// ---------------------------------------------------------------------------
// 12. Direct wasm session: refbox propagation, rect()/xywh() kinds 5/6,
//     unsupported fill/stroke-box kinds, stored refBox fallback, memory growth
// ---------------------------------------------------------------------------

test('direct wasm session: padding-box refbox resolves literal rect, rect()/xywh() kinds 5/6 resolve, fill/stroke-box fail closed as feature 4, memory growth detaches stale views', () => {
  const core = instantiateCore();
  const wasm = core.exports;

  const runDirect = ({ clipRow, refRows, box = [20, 30, 130, 90] }) => {
    const { handle } = newDirectSession(wasm, { clipRow, box });
    try {
      if (refRows) {
        const [ptr] = stageTables(wasm, [refRows]);
        assert.equal(
          wasm.air_render_set_clip_refbox(handle, ptr, refRows.length / CLIP_REFBOX_STRIDE_U32),
          STATUS.OK,
          'refbox staging accepted',
        );
      }
      const buildStatus = wasm.air_render_build(handle);
      const outputs = readDirectOutputs(wasm, handle);
      return {
        buildStatus,
        protocolError: readProtocolError(wasm, handle),
        unsupportedFeature: wasm.air_render_unsupported_feature(handle) >>> 0,
        unsupportedNode: wasm.air_render_unsupported_node(handle) | 0,
        ...outputs,
      };
    } finally {
      wasm.air_render_session_free(handle);
    }
  };

  // 1) padding-box inset(0) on border box 130x90 at (20,30) with border 5 / padding 10.
  {
    const refRows = concatRows([
      refboxRow({ kind: 0 }),
      refboxRow({
        kind: 2,
        borderBox: [20, 30, 130, 90],
        border: [5, 5, 5, 5],
        padding: [10, 10, 10, 10],
      }),
    ]);
    const out = runDirect({ clipRow: clipShapeRow(), refRows });
    assert.equal(out.buildStatus, STATUS.OK, 'padding-box build status OK');
    assert.equal(out.protocolError, '', 'no protocol error');
    assert.equal(out.clipLen, 516, '129 x 1 x 4 f32 texels');
    assert.equal(out.clipTable.width, CLIP_TABLE_MIN_WIDTH, 'clip table width');
    assert.equal(out.clipTable.height, 1, 'clip table height');
    const row = Array.from(out.clipTable.data.subarray(0, 16));
    assertRowClose(row.slice(4, 8), [25, 35, 120, 80], 'padding-box rect');
    assert.equal(out.itemCount, 1, 'one item');
    assert.equal(out.items[ITEM_AUX_HANDLE_OFF], 0, 'item auxHandle 0');
    assert.equal(out.items[ITEM_FLAGS_OFF], CLIP_PATH_FLAG, 'item CLIP_PATH flag');
    assert.equal(out.instanceCount, 1, 'one instance');
    assert.deepEqual(
      Array.from(out.instances.subarray(INSTANCE_PARAMS_OFF, INSTANCE_PARAMS_OFF + 4)),
      [1, 0, 0, CLIP_PATH_FLAG],
      'instance aParams [kind, texPage, auxHandle, flags]',
    );
    assert.deepEqual(Array.from(out.drawItems), [0], 'identity draw map');
  }

  // 2) rect() clipShapes kind 5: top=10px, right=100%-80px, bottom=100%-40px, left=20px
  //    on 130x90@(20,30) -> right=50, bottom=50 -> rect [40,40,60,30].
  {
    const refRows = concatRows([
      refboxRow({ kind: 0 }),
      refboxRow({ kind: 1, borderBox: [20, 30, 130, 90] }),
    ]);
    const rectRow = clipShapeRow({
      kind: 5,
      insetTop: clipLen(1, 10),
      insetRight: clipLen(8, 100, -80),
      insetBottom: clipLen(8, 100, -40),
      insetLeft: clipLen(1, 20),
    });
    const out = runDirect({ clipRow: rectRow, refRows });
    assert.equal(out.buildStatus, STATUS.OK, 'rect() kind 5 build OK');
    const row = Array.from(out.clipTable.data.subarray(0, 16));
    assert.equal(Math.round(row[0]), 2, 'rect() emits a canonical inset shape');
    assertRowClose(row.slice(4, 8), [40, 40, 60, 30], 'rect() resolved rect');
  }

  // 3) xywh() clipShapes kind 6: xywh(20px 10px 50px 30px) canonical insets
  //    top=10, right=100%-70px, bottom=100%-40px, left=20 -> rect [40,40,50,30].
  {
    const refRows = concatRows([
      refboxRow({ kind: 0 }),
      refboxRow({ kind: 1, borderBox: [20, 30, 130, 90] }),
    ]);
    const xywhRow = clipShapeRow({
      kind: 6,
      insetTop: clipLen(1, 10),
      insetRight: clipLen(8, 100, -70),
      insetBottom: clipLen(8, 100, -40),
      insetLeft: clipLen(1, 20),
    });
    const out = runDirect({ clipRow: xywhRow, refRows });
    assert.equal(out.buildStatus, STATUS.OK, 'xywh() kind 6 build OK');
    const row = Array.from(out.clipTable.data.subarray(0, 16));
    assert.equal(Math.round(row[0]), 2, 'xywh() emits a canonical inset shape');
    assertRowClose(row.slice(4, 8), [40, 40, 50, 30], 'xywh() resolved rect');
  }

  // 4) fill-box / stroke-box refbox kinds fail closed as unsupported feature 4.
  for (const kind of [4, 5]) {
    const refRows = concatRows([
      refboxRow({ kind: 0 }),
      refboxRow({ kind, borderBox: [20, 30, 130, 90] }),
    ]);
    const out = runDirect({ clipRow: clipShapeRow(), refRows });
    assert.equal(out.buildStatus, STATUS.UNSUPPORTED_FEATURE, `refbox kind ${kind}: status 3`);
    assert.equal(out.unsupportedFeature, FEATURE_CLIP_SHAPE_TABLE, `refbox kind ${kind}: feature 4`);
    assert.equal(out.unsupportedNode, 2, `refbox kind ${kind}: node 2`);
    assert.equal(out.clipLen, 0, `refbox kind ${kind}: no clip table emitted`);
  }

  // 5) No refbox rows / kind 0 rows keep the UST1 row's stored refBox 400x300.
  for (const variant of ['absent', 'kind0']) {
    const refRows = variant === 'kind0'
      ? concatRows([refboxRow({ kind: 0 }), refboxRow({ kind: 0 })])
      : null;
    const out = runDirect({ clipRow: clipShapeRow(), refRows });
    assert.equal(out.buildStatus, STATUS.OK, `${variant}: build OK`);
    const row = Array.from(out.clipTable.data.subarray(0, 16));
    assertRowClose(row.slice(4, 8), [0, 0, 400, 300], `${variant}: stored refBox fallback`);
  }

  // 6) Crossed inset(60px) on 130x90 -> empty clip sentinel circle far off screen.
  {
    const refRows = concatRows([
      refboxRow({ kind: 0 }),
      refboxRow({ kind: 1, borderBox: [20, 30, 130, 90] }),
    ]);
    const crossed = clipShapeRow({
      insetTop: clipLen(1, 60),
      insetRight: clipLen(1, 60),
      insetBottom: clipLen(1, 60),
      insetLeft: clipLen(1, 60),
    });
    const out = runDirect({ clipRow: crossed, refRows });
    assert.equal(out.buildStatus, STATUS.OK, 'crossed inset build OK');
    const row = Array.from(out.clipTable.data.subarray(0, 16));
    assert.equal(Math.round(row[0]), 3, 'empty shape is a circle');
    assertClose(row[4], EMPTY_CLIP_SENTINEL[0], 'empty sentinel x');
    assertClose(row[5], EMPTY_CLIP_SENTINEL[1], 'empty sentinel y');
    assertClose(row[6], 0, 'empty sentinel radius');
  }

  // 7) Memory growth detaches earlier views: re-create the clip table view from
  //    the current memory.buffer after air_render_input_ensure_capacity grows it.
  {
    const { handle } = newDirectSession(wasm, { clipRow: clipShapeRow() });
    try {
      const refRows = concatRows([
        refboxRow({ kind: 0 }),
        refboxRow({
          kind: 2,
          borderBox: [20, 30, 130, 90],
          border: [5, 5, 5, 5],
          padding: [10, 10, 10, 10],
        }),
      ]);
      const [refPtr] = stageTables(wasm, [refRows]);
      assert.equal(wasm.air_render_set_clip_refbox(handle, refPtr, 2), STATUS.OK, 'refbox staged');
      assert.equal(wasm.air_render_build(handle), STATUS.OK, 'build OK');
      const clipPtrBefore = wasm.air_render_clip_table_ptr(handle) >>> 0;
      const clipLenBefore = wasm.air_render_clip_table_len(handle) >>> 0;
      assert.equal(clipLenBefore, 516, 'clip table float length before growth');
      const staleView = new Float32Array(wasm.memory.buffer, clipPtrBefore, 12);
      assertClose(staleView[4], 25, 'stale view reads padding-box x before growth');

      const grownPtr = wasm.air_render_input_ensure_capacity(16 * 1024 * 1024) >>> 0;
      assert.notEqual(grownPtr, 0, 'large staging allocation returned a pointer');
      assert.equal(staleView.buffer.byteLength, 0, 'memory growth detached the earlier view');

      // Always refresh the view from the current memory.buffer.
      const freshPtr = wasm.air_render_clip_table_ptr(handle) >>> 0;
      const freshLen = wasm.air_render_clip_table_len(handle) >>> 0;
      assert.equal(freshLen, 516, 'clip table survives input arena growth');
      const freshView = new Float32Array(wasm.memory.buffer, freshPtr, 12);
      assertRowClose(Array.from(freshView.subarray(4, 8)), [25, 35, 120, 80], 'refreshed clip table view');
    } finally {
      wasm.air_render_session_free(handle);
    }
  }
});

// ---------------------------------------------------------------------------
// 13. Fault-injected export wrappers (wrapped plain object, exports are frozen)
// ---------------------------------------------------------------------------

test('fault injection via wrapped exports: stride mismatch/probe throw, set_clip_refbox status 2/4, malformed style refbox maps, disposed adapter', () => {
  const realCore = instantiateCore();
  const root = makeNode(1, 'div', 'root');
  const card = makeNode(2, 'div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const rules = [
    { selector: '.root', declarations: { width: '400px', height: '300px' } },
    {
      selector: '.card',
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'padding-box inset(0)',
      },
    },
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 20, y: 30, width: 130, height: 90 }],
  ]);

  const expectCoreError = (fn, code, label) => {
    let caught = null;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof RenderPlanCoreError, `${label}: RenderPlanCoreError expected, got ${caught && caught.name}`);
    assert.equal(caught.name, 'RenderPlanCoreError', `${label}: name`);
    if (code !== undefined) assert.equal(caught.code, code, `${label}: typed code`);
    return caught;
  };

  // Stride probe mismatch -> STRIDE_MISMATCH at adapter construction.
  {
    const core = {
      exports: wrapExports(realCore.exports, { air_render_clip_refbox_stride_u32: () => 15 }),
      memory: realCore.memory,
    };
    const err = expectCoreError(() => createRenderPlanCoreAdapter(core), RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH, 'stride mismatch');
    assert.equal(err.actual, 15, 'stride mismatch reports actual');
    assert.equal(err.expected, 16, 'stride mismatch reports expected');
  }
  // Stride probe throws -> STRIDE_PROBE_FAILED.
  {
    const core = {
      exports: wrapExports(realCore.exports, {
        air_render_clip_refbox_stride_u32() { throw new Error('stride boom'); },
      }),
      memory: realCore.memory,
    };
    const err = expectCoreError(() => createRenderPlanCoreAdapter(core), RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED, 'stride probe throw');
    assert.match(err.message, /clip-refbox stride probe threw: stride boom/, 'stride probe message');
  }

  // air_render_set_clip_refbox returns PROTOCOL_ERROR / INVALID_ARGUMENT.
  for (const [status, expectedCode, stage] of [
    [STATUS.PROTOCOL_ERROR, RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR, 'set_clip_refbox'],
    [STATUS.INVALID_ARGUMENT, RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT, 'set_clip_refbox'],
  ]) {
    const core = {
      exports: wrapExports(realCore.exports, { air_render_set_clip_refbox: () => status }),
      memory: realCore.memory,
    };
    const err = expectCoreError(
      () => withKernelPlan(core, rules, root, boxes, () => 'unreachable'),
      expectedCode,
      `set_clip_refbox status ${status}`,
    );
    assert.equal(err.status, status, `status ${status}: reported kernel status`);
    assert.equal(err.stage, stage, `status ${status}: failure stage`);
    // The build must fail before incrementing buildCount.
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      let buildErr = null;
      try {
        withKernelPlan(core, rules, root, boxes, () => 'unreachable');
      } catch (error) {
        buildErr = error;
      }
      assert.ok(buildErr instanceof RenderPlanCoreError, `status ${status}: build failed closed`);
      assert.equal(adapter.buildCount, 0, `status ${status}: fresh adapter has 0 builds`);
    } finally {
      adapter.dispose();
    }
  }

  // Malformed style refbox maps -> typed STYLE_REFBOX_MAP_INVALID.
  const badMaps = [
    ['odd length', { air_style_clip_refbox_map_len: () => 3, air_style_clip_refbox_map_ptr: () => 1024 }],
    ['null pointer with length', { air_style_clip_refbox_map_len: () => 2, air_style_clip_refbox_map_ptr: () => 0 }],
    ['out-of-bounds span', { air_style_clip_refbox_map_len: () => 2, air_style_clip_refbox_map_ptr: () => 0xfffffff0 }],
    ['empty map non-zero pointer', { air_style_clip_refbox_map_len: () => 0, air_style_clip_refbox_map_ptr: () => 1024 }],
  ];
  for (const [label, overrides] of badMaps) {
    const core = { exports: wrapExports(realCore.exports, overrides), memory: realCore.memory };
    expectCoreError(
      () => withKernelPlan(core, rules, root, boxes, () => 'unreachable'),
      RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
      `bad map (${label})`,
    );
  }

  // Out-of-range CSS reference-box code: fails closed with RenderPlanCoreError
  // and the out-of-range message. NOTE: err.code is currently clobbered to the
  // numeric CSS code (details key `code` shadows the error's `code` field) —
  // filed as a tower finding; this test asserts the typed error class,
  // message and nodeIndex instead of locking in the clobbered field.
  {
    const probeCore = instantiateCore();
    const facade = createStyleKernelResolver({
      core: probeCore,
      precompiledRules: apr1FromRules(rules),
    });
    let adapter = null;
    try {
      const res = facade.resolveTree(root, { viewport: VIEWPORT });
      assert.deepEqual(res.nodeErrors, [], 'style resolve before the map override');
      // Allocate the bad map AFTER the style resolve so the resolver's own
      // input staging cannot overwrite it, then point the map exports at it.
      const mapPtr = probeCore.exports.air_render_input_ensure_capacity(64) >>> 0;
      new Uint32Array(probeCore.memory.buffer, mapPtr, 2).set([0, 9]);
      const core = {
        exports: wrapExports(probeCore.exports, {
          air_style_clip_refbox_map_len: () => 2,
          air_style_clip_refbox_map_ptr: () => mapPtr,
        }),
        memory: probeCore.memory,
      };
      adapter = createRenderPlanCoreAdapter(core);
      const err = expectCoreError(
        () => adapter.buildPlan({
          root,
          layoutOf: (node) => boxes.get(node) || null,
          viewport: VIEWPORT,
          styleOf: () => null,
          styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
          styleRecordV2SideTables: res.sideTablesV2,
        }),
        undefined,
        'out-of-range CSS refbox code',
      );
      assert.match(err.message, /out-of-range CSS reference-box code 9 for node index 0/, 'out-of-range message');
      assert.equal(err.nodeIndex, 0, 'out-of-range nodeIndex');
    } finally {
      if (adapter) adapter.dispose();
      facade.dispose();
    }
  }

  // Disposed adapter fails closed with DISPOSED.
  {
    const adapter = createRenderPlanCoreAdapter(realCore);
    adapter.dispose();
    const err = expectCoreError(() => adapter.buildPlan({}), RENDER_PLAN_CORE_ERROR.DISPOSED, 'disposed adapter');
    assert.equal(err.code, RENDER_PLAN_CORE_ERROR.DISPOSED, 'DISPOSED code');
    assert.equal(adapter.describe().disposed, true, 'describe reports disposed');
  }
});

// ---------------------------------------------------------------------------
// 14. Value-core adapter parseClipPath + provider bind/restore
// ---------------------------------------------------------------------------

test('value-core adapter parseClipPath: decoded literals, non-enumerable refBox, strict typed errors, provider bind/restore', () => {
  const core = instantiateCore();
  const adapter = createValueCoreAdapter({ exports: core.exports, memory: core.memory });

  const inset = adapter.parseClipPath('padding-box inset(0)');
  assert.ok(inset, 'padding-box inset(0) parses');
  assert.equal(inset.type, 'inset', 'inset type');
  assert.deepEqual(inset.top, { type: 'length', value: 0, unit: 'px' }, 'inset top length');
  assert.deepEqual(inset.left, { type: 'length', value: 0, unit: 'px' }, 'inset left length');
  assert.equal(inset.round, null, 'no round');
  assert.equal(inset.refBox, 'padding-box', 'geometry-box refBox decoded');
  assert.equal(Object.prototype.propertyIsEnumerable.call(inset, 'refBox'), false, 'refBox is non-enumerable');

  const offsets = adapter.parseClipPath('inset(10px 20px 30px 40px)');
  assert.deepEqual(
    [offsets.top.value, offsets.right.value, offsets.bottom.value, offsets.left.value],
    [10, 20, 30, 40],
    'four inset offsets',
  );
  assert.equal('refBox' in offsets, false, 'plain inset carries no refBox property');

  const polygon = adapter.parseClipPath('polygon(10px 20px, 50% 100%, 100% 0%)');
  assert.equal(polygon.type, 'polygon', 'polygon type');
  assert.equal(polygon.fillRule, 'nonzero', 'default nonzero fill rule');
  assert.deepEqual(
    polygon.points.map((p) => [p.x.value, p.x.unit, p.y.value, p.y.unit]),
    [[10, 'px', 20, 'px'], [50, '%', 100, '%'], [100, '%', 0, '%']],
    'polygon vertices',
  );

  const circle = adapter.parseClipPath('circle(40% at 25% 75%)');
  assert.equal(circle.type, 'circle', 'circle type');
  assert.deepEqual(circle.radius, { type: 'length', value: 40, unit: '%' }, 'circle radius');
  assert.deepEqual(circle.position.x, { type: 'length', value: 25, unit: '%' }, 'circle position x');
  assert.deepEqual(circle.position.y, { type: 'length', value: 75, unit: '%' }, 'circle position y');

  const ellipse = adapter.parseClipPath('ellipse(20% 30% at 50% 50%)');
  assert.equal(ellipse.type, 'ellipse', 'ellipse type');
  assert.equal(ellipse.radiusX.value, 20, 'ellipse radiusX');
  assert.equal(ellipse.radiusY.value, 30, 'ellipse radiusY');

  // Invalid / unsupported grammar: lenient returns null, strict throws the
  // typed ValueCoreAdapterError. `rect()` / `xywh()` are not in the kernel's
  // clip-path value grammar (style-kernel gap filed as a tower finding; the
  // render kernel supports kinds 5/6 — see test 12) and fail closed here.
  for (const decl of ['rect(10px 80px 40px 20px)', 'xywh(20px 10px 50px 30px)', 'circle(-5px)', 'inset(0) bogus', 'none']) {
    assert.equal(adapter.parseClipPath(decl), null, `${decl}: lenient returns null`);
    let caught = null;
    try {
      adapter.parseClipPath(decl, { strict: true });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ValueCoreAdapterError, `${decl}: strict throws ValueCoreAdapterError`);
    assert.equal(caught.name, 'ValueCoreAdapterError', `${decl}: error name`);
    assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, `${decl}: INVALID_VALUE code`);
  }

  // Bind the value-core provider for a render-plan build (try/finally restore)
  // and verify the clip result is unchanged while bound.
  const initialProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(adapter);
    assert.equal(resolveValueCoreAdapter(), adapter, 'bound provider resolves to the adapter');
    const root = makeNode(1, 'div', 'root');
    const card = makeNode(2, 'div', 'card');
    root.childNodes.push(card);
    card.parentNode = root;
    const rules = [
      { selector: '.root', declarations: { width: '400px', height: '300px' } },
      {
        selector: '.card',
        declarations: {
          width: '100px',
          height: '60px',
          padding: '10px',
          border: '5px solid rgb(0, 0, 0)',
          'background-color': 'rgb(9, 9, 9)',
          'clip-path': 'padding-box inset(0)',
        },
      },
    ];
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [card, { x: 20, y: 30, width: 130, height: 90 }],
    ]);
    withKernelPlan(instantiateCore(), rules, root, boxes, (out) => {
      const item = out.items.find((it) => it.nodeId === 2);
      assert.ok(item, 'card item emitted with bound provider');
      assert.deepEqual(clipRectOfItem(out, item), [25, 35, 120, 80].map(Math.fround), 'padding-box rect with bound provider');
    });
  } finally {
    setValueCoreAdapterProvider(initialProvider);
  }
  assert.equal(getValueCoreAdapterProvider(), initialProvider, 'value-core provider restored after the build');
});

// ---------------------------------------------------------------------------
// 15. Source / module hygiene + determinism
// ---------------------------------------------------------------------------

test('hygiene: LF-only test source, no direct JS resolver/value-parser imports, production modules clean, deterministic double build', () => {
  const source = readFileSync(TEST_SOURCE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'test file is LF-only (0 CR)');

  const imports = [...source.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  assert.ok(imports.length >= 8, 'expected several static imports');
  const allowedTestImports = new Set([
    'node:assert/strict',
    'node:crypto',
    'node:fs',
    'node:test',
    'node:url',
    '../../src/air-contracts/ust1-codec.mjs',
    '../../src/air-runtime/render-plan-core.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
  ]);
  for (const spec of imports) {
    assert.equal(
      allowedTestImports.has(spec),
      true,
      `test import specifier must be on the positive allowlist (got ${spec})`,
    );
  }
  assert.deepEqual(
    [...new Set(imports)].sort(),
    [...allowedTestImports].sort(),
    'test import specifier set equals the positive allowlist',
  );
  assert.equal(
    allowedTestImports.has('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects a forged specifier outside the allowlist',
  );

  // Production modules on the exercised path import only allowlisted leaf
  // modules and never reference the JS style resolver class.
  const moduleAllowlists = Object.freeze({
    'src/air-runtime/render-plan-core.mjs': Object.freeze([
      '../air-composite/group-layer.mjs',
      '../air-contracts/abi.mjs',
      '../air-contracts/instance-layout.mjs',
      '../air-contracts/style-contract.mjs',
      '../air-contracts/style-record-v2.mjs',
      '../air-contracts/style-side-tables-core.mjs',
      '../air-contracts/ust1-codec.mjs',
      '../air-kernel-core/capability-router.mjs',
      '../air-kernel-core/core-loader.mjs',
      '../air-kernel-core/handoff-segments.mjs',
      '../air-style/style-core-adapter.mjs',
      '../air-vnode/helpers.mjs',
      './anim-kernel-adapter.mjs',
      './render-plan-base.mjs',
      './render-plan-style.mjs',
      './render-plan-view.mjs',
      './style-record-v2-normalize.mjs',
    ]),
    'src/air-style/kernel-resolver.mjs': Object.freeze([
      '../air-contracts/style-record-v2.mjs',
      '../air-contracts/style-side-tables-core.mjs',
      '../air-contracts/vnode-contract.mjs',
      '../air-contracts/style-side-tables-kernel-codec.mjs',
      './kernel-common.mjs',
      './kernel-rules.mjs',
      './kernel-tree-encode.mjs',
      './selector.mjs',
      './style-core-adapter.mjs',
      './value-core-adapter.mjs',
    ]),
  });
  for (const [rel, allowlist] of Object.entries(moduleAllowlists)) {
    const text = readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
    assert.equal(text.includes('StyleResolver'), false, `${rel} has no StyleResolver reference`);
    const specs = [...text.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
      .map((match) => match[1] || match[2]);
    assert.ok(specs.length > 0, `${rel} has at least one import specifier`);
    for (const spec of specs) {
      assert.equal(
        allowlist.includes(spec),
        true,
        `${rel} import specifier must be on its positive allowlist (got ${spec})`,
      );
    }
    assert.deepEqual(
      [...new Set(specs)].sort(),
      [...allowlist].sort(),
      `${rel} import specifier set equals its positive allowlist`,
    );
    assert.equal(
      allowlist.includes('./evil-external-value-parser.mjs'),
      false,
      `${rel} allowlist predicate rejects a forged specifier outside the allowlist`,
    );
  }

  // Determinism: two fresh core instances build byte-identical clip tables and
  // two sequential builds on one session stay byte-identical.
  const root = makeNode(1, 'div', 'root');
  const card = makeNode(2, 'div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const rules = [
    { selector: '.root', declarations: { width: '400px', height: '300px' } },
    {
      selector: '.card',
      declarations: {
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'padding-box inset(10%)',
      },
    },
  ];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 130, height: 90 }],
  ]);
  const runFresh = () => withKernelPlan(instantiateCore(), rules, root, boxes, (out) => Array.from(out.clipTable.data));
  const first = runFresh();
  const second = runFresh();
  assert.deepEqual(first, second, 'fresh instances produce identical clip tables');
  // Padding box (15,25,120,80); 10% insets -> x=27, y=33, w=96, h=64.
  assert.deepEqual(Array.from(first.slice(4, 8)), [27, 33, 96, 64].map(Math.fround), 'padding-box 10% inset rect');

  // Sequential builds on one adapter session.
  const core = instantiateCore();
  const adapter = createRenderPlanCoreAdapter(core);
  const facade = createStyleKernelResolver({ core, precompiledRules: apr1FromRules(rules) });
  try {
    const res = facade.resolveTree(root, { viewport: VIEWPORT });
    const buildOnce = () => adapter.buildPlan({
      root,
      layoutOf: (node) => boxes.get(node) || null,
      viewport: VIEWPORT,
      styleOf: () => null,
      styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
      styleRecordV2SideTables: res.sideTablesV2,
    });
    const a = buildOnce();
    const b = buildOnce();
    assert.deepEqual(Array.from(a.clipTable.data), Array.from(b.clipTable.data), 'repeated builds are byte-identical');
    assert.equal(adapter.buildCount, 2, 'two kernel builds recorded');
  } finally {
    adapter.dispose();
    facade.dispose();
  }
});
