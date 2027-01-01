// M390 GEOM-1: abi-v8 clip-path resolution slice — rect()/xywh() clip kinds,
// em/rem/vw/vh/ch length units through the element font size / root font
// size / viewport context, and per-node clip reference box / border / padding
// insets staged through `air_render_set_clip_refbox`, compared against the
// JS clip-path oracle (`air-assembly/clip-path.mjs` `parseBasicClipPath` +
// `resolveClipPathForBox`) and `ClipShapeTableBuilder`.
// Runs against the committed unified core `crates/audit-core/dist/audit_core.wasm`
// (ABI 5, which links abi-v2..abi-v13 including the abi-v8 clip slice).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  parseBasicClipPath,
  resolveClipPathForBox,
} from '../../src/air-assembly/clip-path.mjs';
import { ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  WASM_PATH,
  SceneBuilder,
  f32Bits,
  runKernelTables,
} from './helpers.mjs';

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;
const CLIP_REFBOX_STRIDE_U32 = 16;
const FEATURE_CLIP_SHAPE_TABLE = 4;

let kernelPromise = null;
function abiV8Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    kernelPromise = {
      bytes,
      module,
      imports: WebAssembly.Module.imports(module),
      exports: WebAssembly.Module.exports(module),
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return kernelPromise;
}

let priorValueCoreProvider = null;
test.before(() => {
  const kernel = abiV8Kernel();
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(
    createValueCoreAdapter({ exports: kernel.wasm, memory: kernel.wasm.memory }),
  );
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// ---------------------------------------------------------------------------
// UST1 fixtures
// ---------------------------------------------------------------------------

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });

function baseDoc() {
  return {
    tables: {
      gradients: [],
      shadows: [],
      transforms: [],
      clipShapes: [],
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
  };
}

function clipRow(overrides = {}) {
  return {
    kind: 2,
    fillRule: 0,
    points: [],
    insetTop: unsetLen(),
    insetRight: unsetLen(),
    insetBottom: unsetLen(),
    insetLeft: unsetLen(),
    roundHorizontal: [],
    roundVertical: [],
    radius: unsetAxis(),
    radiusX: unsetAxis(),
    radiusY: unsetAxis(),
    positionX: unsetAxis(),
    positionY: unsetAxis(),
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 300,
    refBoxH: 200,
    ...overrides,
  };
}

function polygonRow(points, refBox, fillRule = 0) {
  return clipRow({
    kind: 1,
    fillRule,
    points: points.map(([x, y]) => ({ x, y })),
    refBoxX: refBox[0],
    refBoxY: refBox[1],
    refBoxW: refBox[2],
    refBoxH: refBox[3],
  });
}

function insetRow(kind, insets, refBox) {
  return clipRow({
    kind,
    insetTop: insets[0],
    insetRight: insets[1],
    insetBottom: insets[2],
    insetLeft: insets[3],
    refBoxX: refBox[0],
    refBoxY: refBox[1],
    refBoxW: refBox[2],
    refBoxH: refBox[3],
  });
}

function circleRow({ radius, positionX, positionY }, refBox) {
  return clipRow({
    kind: 3,
    radius,
    positionX,
    positionY,
    refBoxX: refBox[0],
    refBoxY: refBox[1],
    refBoxW: refBox[2],
    refBoxH: refBox[3],
  });
}

function encodeDoc(doc) {
  const bytes = encodeUst1(doc);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

function readProtocolError(kernel, handle) {
  const length = kernel.wasm.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, length).slice());
}

/**
 * One staged per-node clip reference box row (16 u32 words):
 * `[kind, borderBox x/y/w/h, border insets t/r/b/l, padding insets t/r/b/l,
 * reserved x3]`. Floats are f32 bit patterns.
 */
function refboxRow({
  kind = 1,
  borderBox = [0, 0, 0, 0],
  border = [0, 0, 0, 0],
  padding = [0, 0, 0, 0],
} = {}) {
  const row = new Uint32Array(CLIP_REFBOX_STRIDE_U32);
  row[0] = kind >>> 0;
  for (let i = 0; i < 4; i += 1) {
    row[1 + i] = f32Bits(borderBox[i]);
    row[5 + i] = f32Bits(border[i]);
    row[9 + i] = f32Bits(padding[i]);
  }
  return row;
}

/** Concatenate per-node refbox rows (one per node row index). */
function stageRefboxRows(rows) {
  const out = new Uint32Array(rows.length * CLIP_REFBOX_STRIDE_U32);
  rows.forEach((row, index) => out.set(row, index * CLIP_REFBOX_STRIDE_U32));
  return out;
}

/** `encodeUst1` linear-length encoding of `calc(pct% + pxTerm px)`. */
const linear = (pct, pxTerm) => len(8, pct, pxTerm);

function decodeClipShapeFromTable(table, slot) {
  if (!table || !Number.isInteger(slot) || slot < 0 || slot >= table.height) return null;
  const { data, width } = table;
  const rowBase = slot * width * 4;
  if (rowBase + 4 > data.length) return null;
  const kind = Math.round(data[rowBase]);
  const fillRule = Math.round(data[rowBase + 1]);
  const pointCount = Math.round(data[rowBase + 2]);
  if (kind === 1) {
    if (pointCount < 3) return null;
    const points = [];
    for (let i = 0; i < pointCount; i += 1) {
      const base = rowBase + (1 + i * 2) * 4;
      points.push([data[base], data[base + 1]]);
    }
    return { type: 'polygon', fillRule: fillRule === 1 ? 'evenodd' : 'nonzero', points };
  }
  if (kind === 2) {
    return {
      type: 'inset',
      rect: [data[rowBase + 4], data[rowBase + 5], data[rowBase + 6], data[rowBase + 7]],
      round: {
        horizontal: [data[rowBase + 8], data[rowBase + 9], data[rowBase + 10], data[rowBase + 11]],
        vertical: [data[rowBase + 12], data[rowBase + 13], data[rowBase + 14], data[rowBase + 15]],
      },
    };
  }
  if (kind === 3) {
    return { type: 'circle', center: [data[rowBase + 4], data[rowBase + 5]], radius: data[rowBase + 6] };
  }
  if (kind === 4) {
    return {
      type: 'ellipse',
      center: [data[rowBase + 4], data[rowBase + 5]],
      radiusX: data[rowBase + 6],
      radiusY: data[rowBase + 7],
    };
  }
  return null;
}

function closeNumber(actual, expected, label, eps = 1e-3) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected} (eps ${eps})`);
}

/** Compare one kernel clip-table shape to the JS oracle's resolved shape. */
function assertShapeParity(kernelShape, jsShape, label) {
  assert.ok(jsShape, `${label}: JS oracle must resolve`);
  assert.ok(kernelShape, `${label}: kernel shape must decode`);
  assert.equal(kernelShape.type, jsShape.type, `${label}: type`);
  if (jsShape.type === 'polygon') {
    assert.equal(kernelShape.fillRule, jsShape.fillRule, `${label}: fillRule`);
    assert.equal(kernelShape.points.length, jsShape.points.length, `${label}: point count`);
    for (let i = 0; i < jsShape.points.length; i += 1) {
      closeNumber(kernelShape.points[i][0], jsShape.points[i].x, `${label}.points[${i}].x`);
      closeNumber(kernelShape.points[i][1], jsShape.points[i].y, `${label}.points[${i}].y`);
    }
    return;
  }
  if (jsShape.type === 'inset') {
    const r = jsShape.rect;
    closeNumber(kernelShape.rect[0], r.x, `${label}.rect.x`);
    closeNumber(kernelShape.rect[1], r.y, `${label}.rect.y`);
    closeNumber(kernelShape.rect[2], r.w, `${label}.rect.w`);
    closeNumber(kernelShape.rect[3], r.h, `${label}.rect.h`);
    const jsH = jsShape.round ? jsShape.round.horizontal : [0, 0, 0, 0];
    const jsV = jsShape.round ? (jsShape.round.vertical || jsShape.round.horizontal) : [0, 0, 0, 0];
    for (let i = 0; i < 4; i += 1) {
      closeNumber(kernelShape.round.horizontal[i], jsH[i], `${label}.round.h[${i}]`);
      closeNumber(kernelShape.round.vertical[i], jsV[i], `${label}.round.v[${i}]`);
    }
    return;
  }
  if (jsShape.type === 'circle') {
    closeNumber(kernelShape.center[0], jsShape.center.x, `${label}.center.x`);
    closeNumber(kernelShape.center[1], jsShape.center.y, `${label}.center.y`);
    closeNumber(kernelShape.radius, jsShape.radius, `${label}.radius`);
    return;
  }
  closeNumber(kernelShape.center[0], jsShape.center.x, `${label}.center.x`);
  closeNumber(kernelShape.center[1], jsShape.center.y, `${label}.center.y`);
  closeNumber(kernelShape.radiusX, jsShape.radiusX, `${label}.radiusX`);
  closeNumber(kernelShape.radiusY, jsShape.radiusY, `${label}.radiusY`);
}

function clipTableFloats(kernel, handle) {
  const len = kernel.wasm.air_render_clip_table_len(handle);
  if (len === 0) return { width: 0, height: 0, data: new Float32Array(0) };
  const ptr = kernel.wasm.air_render_clip_table_ptr(handle);
  return {
    width: kernel.wasm.air_render_clip_table_width(handle),
    height: kernel.wasm.air_render_clip_table_height(handle),
    data: new Float32Array(kernel.wasm.memory.buffer, ptr, len).slice(),
  };
}

/** Compare the kernel clip table payload to `ClipShapeTableBuilder` oracle. */
function assertClipTableParity(kernelTable, oracleShapes, label) {
  const builder = new ClipShapeTableBuilder();
  for (const shape of oracleShapes) {
    assert.notEqual(builder.addShape(shape), -1, `${label}: oracle shape must intern`);
  }
  const expected = builder.build();
  assert.equal(kernelTable.height, expected.height, `${label}: height`);
  assert.equal(kernelTable.width, expected.width, `${label}: width`);
  const usedFloats = expected.width * expected.height * 4;
  assert.equal(kernelTable.data.length, usedFloats, `${label}: float length`);
  for (let i = 0; i < usedFloats; i += 1) {
    closeNumber(kernelTable.data[i], expected.data[i], `${label}.texel[${i}]`);
  }
}

const VIEWPORT = { width: 300, height: 200, dpr: 1, scrollX: 0, scrollY: 0 };

function buildSingleClipScene({ rect, clipShapeRef = 0, fontSize = 10 }) {
  const b = new SceneBuilder(VIEWPORT);
  b.addElement({ nodeId: 1, rect: [0, 0, 300, 200], style: { bgColor: [0.5, 0.5, 0.5, 1] } });
  b.addElement({
    nodeId: 2,
    parent: 0,
    rect,
    style: {
      clipShapeRef,
      fontSize,
      bgColor: [1, 0, 0, 1],
    },
  });
  return b;
}

function runScene(kernel, scene, options = {}) {
  return runKernelTables(kernel, scene.viewport, scene.tables, options);
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

test('abi-v8: unified core export contract, stride 16, 0 imports', () => {
  const kernel = abiV8Kernel();
  assert.equal(kernel.imports.length, 0);
  assert.equal(kernel.exports.length, 325, 'unified core total exports');
  const functionNames = kernel.exports
    .filter((e) => e.kind === 'function')
    .map((e) => e.name);
  assert.equal(functionNames.length, 324, 'unified core function exports');
  assert.equal(
    functionNames.filter((name) => name.startsWith('air_render_')).length,
    101,
    'unified core air_render_* exports',
  );
  const memoryExports = kernel.exports.filter((e) => e.kind === 'memory');
  assert.equal(memoryExports.length, 1, 'unified core memory exports');
  assert.equal(memoryExports[0].name, 'memory');
  assert.equal(
    kernel.exports.filter((e) => e.kind === 'global').length,
    0,
    'unified core global exports',
  );
  for (const required of [
    'air_render_set_clip_refbox',
    'air_render_clip_refbox_stride_u32',
  ]) {
    assert.ok(functionNames.includes(required), `missing export ${required}`);
  }
  assert.equal(kernel.wasm.air_render_abi_version(), 3);
  assert.equal(kernel.wasm.air_render_clip_refbox_stride_u32(), CLIP_REFBOX_STRIDE_U32);
});

// ---------------------------------------------------------------------------
// 2. rect() / xywh() parity vs the JS clip-path oracle
// ---------------------------------------------------------------------------

test('abi-v8 parity: rect() clip kind matches JS resolveClipPathForBox', () => {
  const kernel = abiV8Kernel();
  const box = { x: 10, y: 20, w: 100, h: 50 };
  // rect(top right bottom left) = rect(10px 80px 40px 20px): canonical
  // inset offsets top=10px, right=100%-80px, bottom=100%-40px, left=20px.
  const decl = 'rect(10px 80px 40px 20px)';
  const jsShape = resolveClipPathForBox(parseBasicClipPath(decl), box, { fontSize: 10 });

  const b = buildSingleClipScene({ rect: [box.x, box.y, box.w, box.h] });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.clipShapes = [insetRow(5, [
    len(1, 10),
    linear(100, -80),
    linear(100, -40),
    len(1, 20),
  ], [0, 0, 300, 200])];

  // Per-node border-box row: the clip row's stored refBox is the viewport
  // default, so the staged border-box row must drive resolution. Node 0 is
  // the root (no clip -> kind 0), node 1 is the clipped element.
  const refbox = stageRefboxRows([
    refboxRow({ kind: 0 }),
    refboxRow({ kind: 1, borderBox: [box.x, box.y, box.w, box.h] }),
  ]);
  const result = runScene(kernel, scene, {
    ust1Words: encodeDoc(doc),
    clipRefboxRows: refbox,
  });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  assert.equal(result.clipTable.height, 1);
  const kernelShape = decodeClipShapeFromTable(result.clipTable, 0);
  assertShapeParity(kernelShape, jsShape, 'rect');
  // Expected rect (10+20, 20+10, 100-20-20, 50-10-10) = (30, 30, 60, 30).
  closeNumber(kernelShape.rect[0], 30, 'rect.x');
  closeNumber(kernelShape.rect[1], 30, 'rect.y');
  closeNumber(kernelShape.rect[2], 60, 'rect.w');
  closeNumber(kernelShape.rect[3], 30, 'rect.h');
  assertClipTableParity(clipTableFloats(kernel, result.handle), [jsShape], 'rect');
  kernel.wasm.air_render_session_free(result.handle);
});

test('abi-v8 parity: xywh() clip kind matches JS resolveClipPathForBox', () => {
  const kernel = abiV8Kernel();
  const box = { x: 10, y: 20, w: 100, h: 50 };
  const decl = 'xywh(20px 10px 50px 30px)';
  const jsShape = resolveClipPathForBox(parseBasicClipPath(decl), box, { fontSize: 10 });

  const b = buildSingleClipScene({ rect: [box.x, box.y, box.w, box.h] });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  // parseRectOrXywh synthesizes inset(y, 100% - x - w, 100% - y - h, x).
  doc.tables.clipShapes = [insetRow(6, [
    len(1, 10),
    linear(100, -70),
    linear(100, -40),
    len(1, 20),
  ], [0, 0, 300, 200])];
  const refbox = stageRefboxRows([
    refboxRow({ kind: 0 }),
    refboxRow({ kind: 1, borderBox: [box.x, box.y, box.w, box.h] }),
  ]);
  const result = runScene(kernel, scene, {
    ust1Words: encodeDoc(doc),
    clipRefboxRows: refbox,
  });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const kernelShape = decodeClipShapeFromTable(result.clipTable, 0);
  assertShapeParity(kernelShape, jsShape, 'xywh');
  closeNumber(kernelShape.rect[0], 30, 'xywh.x');
  closeNumber(kernelShape.rect[1], 30, 'xywh.y');
  closeNumber(kernelShape.rect[2], 50, 'xywh.w');
  closeNumber(kernelShape.rect[3], 30, 'xywh.h');
  assertClipTableParity(clipTableFloats(kernel, result.handle), [jsShape], 'xywh');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 3. em / rem / vw / vh / ch units parity vs the JS clip-path oracle
// ---------------------------------------------------------------------------

test('abi-v8 parity: em/rem/vw/vh/ch units resolve through font size, root font size and viewport', () => {
  const kernel = abiV8Kernel();
  const box = { x: 10, y: 20, w: 100, h: 50 };
  const ctx = { fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } };

  const polygonDecl = 'polygon(2em 1rem, 10vw 10vh, 2ch 5px)';
  const jsPolygon = resolveClipPathForBox(parseBasicClipPath(polygonDecl), box, ctx);

  const circleDecl = 'circle(3em at 1em 50%)';
  const jsCircle = resolveClipPathForBox(parseBasicClipPath(circleDecl), box, ctx);

  const b = new SceneBuilder(VIEWPORT);
  b.addElement({ nodeId: 1, rect: [0, 0, 300, 200], style: { bgColor: [0.5, 0.5, 0.5, 1] } });
  b.addElement({
    nodeId: 2,
    parent: 0,
    rect: [box.x, box.y, box.w, box.h],
    style: { clipShapeRef: 0, fontSize: 10, bgColor: [1, 0, 0, 1] },
  });
  b.addElement({
    nodeId: 3,
    parent: 0,
    rect: [box.x, box.y, box.w, box.h],
    style: { clipShapeRef: 1, fontSize: 10, bgColor: [0, 1, 0, 1] },
  });
  const scene = b.buildJsScene();
  const refBox = [box.x, box.y, box.w, box.h];
  const doc = baseDoc();
  doc.tables.clipShapes = [
    polygonRow([
      [len(3, 2), len(4, 1)], // 2em, 1rem
      [len(5, 10), len(6, 10)], // 10vw, 10vh
      [len(9, 2), len(1, 5)], // 2ch, 5px
    ], refBox, 1),
    circleRow({
      radius: { kind: 1, keyword: 0, unit: 3, value: 3, pxTerm: 0 }, // 3em
      positionX: { kind: 2, keyword: 0, unit: 3, value: 1, pxTerm: 0 }, // 1em
      positionY: { kind: 2, keyword: 0, unit: 2, value: 50, pxTerm: 0 }, // 50%
    }, refBox),
  ];
  const result = runScene(kernel, scene, {
    ust1Words: encodeDoc(doc),
    context: { rootFontSize: 16, maxGradientRepeatTiles: 512 },
  });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  assert.equal(result.clipTable.height, 2);
  assertShapeParity(decodeClipShapeFromTable(result.clipTable, 0), jsPolygon, 'polygon-units');
  assertShapeParity(decodeClipShapeFromTable(result.clipTable, 1), jsCircle, 'circle-units');
  assertClipTableParity(clipTableFloats(kernel, result.handle), [jsPolygon, jsCircle], 'units');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 4. padding-box / content-box reference boxes via staged refbox rows
// ---------------------------------------------------------------------------

test('abi-v8 parity: padding-box / content-box reference boxes match JS referenceInsets resolution', () => {
  const kernel = abiV8Kernel();
  const box = { x: 10, y: 20, w: 100, h: 50 };
  const insets = {
    border: { top: 2, right: 3, bottom: 4, left: 5 },
    padding: { top: 6, right: 7, bottom: 8, left: 9 },
  };
  const jsPadding = resolveClipPathForBox(
    parseBasicClipPath('padding-box inset(10%)'),
    box,
    { fontSize: 10, referenceInsets: insets },
  );
  const jsContent = resolveClipPathForBox(
    parseBasicClipPath('content-box inset(10%)'),
    box,
    { fontSize: 10, referenceInsets: insets },
  );
  assert.ok(jsPadding, 'JS padding-box oracle resolves');
  assert.ok(jsContent, 'JS content-box oracle resolves');

  const b = new SceneBuilder(VIEWPORT);
  b.addElement({ nodeId: 1, rect: [0, 0, 300, 200], style: { bgColor: [0.5, 0.5, 0.5, 1] } });
  b.addElement({
    nodeId: 2,
    parent: 0,
    rect: [box.x, box.y, box.w, box.h],
    style: { clipShapeRef: 0, fontSize: 10, bgColor: [1, 0, 0, 1] },
  });
  b.addElement({
    nodeId: 3,
    parent: 0,
    rect: [box.x, box.y, box.w, box.h],
    style: { clipShapeRef: 0, fontSize: 10, bgColor: [0, 1, 0, 1] },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  // One shared clip row storing the viewport refBox (emitter default); the
  // per-node staged rows must override it with the padding / content boxes.
  doc.tables.clipShapes = [
    insetRow(2, [len(2, 10), len(2, 10), len(2, 10), len(2, 10)], [0, 0, 300, 200]),
  ];
  const border = [insets.border.top, insets.border.right, insets.border.bottom, insets.border.left];
  const padding = [insets.padding.top, insets.padding.right, insets.padding.bottom, insets.padding.left];
  const refboxRows = stageRefboxRows([
    refboxRow({ kind: 0 }),
    refboxRow({ kind: 2, borderBox: [box.x, box.y, box.w, box.h], border, padding }),
    refboxRow({ kind: 3, borderBox: [box.x, box.y, box.w, box.h], border, padding }),
  ]);

  const result = runScene(kernel, scene, {
    ust1Words: encodeDoc(doc),
    clipRefboxRows: refboxRows,
  });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  assert.equal(result.clipTable.height, 2);
  const kernelPadding = decodeClipShapeFromTable(result.clipTable, 0);
  const kernelContent = decodeClipShapeFromTable(result.clipTable, 1);
  assertShapeParity(kernelPadding, jsPadding, 'padding-box');
  assertShapeParity(kernelContent, jsContent, 'content-box');
  // Padding box is (15, 22, 92, 44); 10% insets -> rect (24.2, 26.4, 73.6, 35.2).
  closeNumber(kernelPadding.rect[0], 24.2, 'padding.x');
  closeNumber(kernelPadding.rect[1], 26.4, 'padding.y');
  closeNumber(kernelPadding.rect[2], 73.6, 'padding.w');
  closeNumber(kernelPadding.rect[3], 35.2, 'padding.h');
  assertClipTableParity(
    clipTableFloats(kernel, result.handle),
    [jsPadding, jsContent],
    'padding-content',
  );
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 5. Fail-closed parity and staging validation
// ---------------------------------------------------------------------------

test('abi-v8 fail-closed: xywh negative extent, fill-box refbox, staging validation', () => {
  const kernel = abiV8Kernel();
  const box = { x: 10, y: 20, w: 100, h: 50 };
  // calc(10% - 1000px) on a 100px box resolves to -990px: JS fails closed (null).
  const jsNegative = resolveClipPathForBox(
    parseBasicClipPath('xywh(0px 0px calc(10% - 1000px) 10px)'),
    box,
    { fontSize: 10 },
  );
  assert.equal(jsNegative, null, 'JS oracle fails closed on negative xywh extent');

  const b = buildSingleClipScene({ rect: [box.x, box.y, box.w, box.h] });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  // xywh offsets: top=0, right=100%-0-(-990)=90%+1000px, bottom=100%-10px, left=0.
  doc.tables.clipShapes = [insetRow(6, [
    len(1, 0),
    linear(90, 1000),
    linear(100, -10),
    len(1, 0),
  ], [0, 0, 300, 200])];
  const refbox = stageRefboxRows([
    refboxRow({ kind: 0 }),
    refboxRow({ kind: 1, borderBox: [box.x, box.y, box.w, box.h] }),
  ]);
  const negativeResult = runScene(kernel, scene, {
    ust1Words: encodeDoc(doc),
    clipRefboxRows: refbox,
  });
  assert.equal(negativeResult.status, STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, negativeResult.handle), 'clip-shape-invalid');
  assert.equal(negativeResult.clipTable, null);
  kernel.wasm.air_render_session_free(negativeResult.handle);

  // fill-box / stroke-box reference boxes fail closed as unsupported feature 4
  // (JS resolveReferenceBox returns null for both).
  for (const kind of [4, 5]) {
    const doc2 = baseDoc();
    doc2.tables.clipShapes = [insetRow(2, [len(2, 10), len(2, 10), len(2, 10), len(2, 10)], [0, 0, 300, 200])];
    const row = stageRefboxRows([
      refboxRow({ kind: 0 }),
      refboxRow({ kind, borderBox: [box.x, box.y, box.w, box.h] }),
    ]);
    const r = runScene(kernel, scene, { ust1Words: encodeDoc(doc2), clipRefboxRows: row });
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, `refbox kind ${kind}`);
    assert.equal(r.unsupportedFeature, FEATURE_CLIP_SHAPE_TABLE);
    assert.equal(r.unsupportedNode, 2);
    assert.equal(r.clipTable, null);
    kernel.wasm.air_render_session_free(r.handle);
  }

  // Staging validation: invalid kind / reserved word / non-finite / row count.
  const handle = kernel.wasm.air_render_session_new();
  assert.notEqual(handle, 0);
  assert.equal(kernel.wasm.air_render_set_viewport(handle, 300, 200, 1, 0, 0), STATUS_OK);
  const sceneTables = scene.tables;
  const stage = (words) => {
    const ptr = kernel.wasm.air_render_input_ensure_capacity(words.length * 4);
    new Uint32Array(kernel.wasm.memory.buffer, ptr, words.length).set(words);
    return ptr;
  };
  assert.equal(
    kernel.wasm.air_render_set_tree(handle, stage(sceneTables.nodes), sceneTables.nodes.length, stage(sceneTables.children), sceneTables.children.length),
    STATUS_OK,
  );
  assert.equal(
    kernel.wasm.air_render_set_styles(handle, stage(sceneTables.styles), sceneTables.styles.length),
    STATUS_OK,
  );
  const badKind = stageRefboxRows([refboxRow({ kind: 0 }), refboxRow({ kind: 9, borderBox: [box.x, box.y, box.w, box.h] })]);
  assert.equal(kernel.wasm.air_render_set_clip_refbox(handle, stage(badKind), 2), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'clip-refbox-invalid');
  const badReserved = refboxRow({ kind: 1, borderBox: [box.x, box.y, box.w, box.h] });
  badReserved[14] = 1;
  const badReservedRows = stageRefboxRows([refboxRow({ kind: 0 }), badReserved]);
  assert.equal(kernel.wasm.air_render_set_clip_refbox(handle, stage(badReservedRows), 2), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'clip-refbox-invalid');
  const badFloat = refboxRow({ kind: 1, borderBox: [box.x, box.y, box.w, box.h] });
  badFloat[2] = f32Bits(Number.NaN);
  const badFloatRows = stageRefboxRows([refboxRow({ kind: 0 }), badFloat]);
  assert.equal(kernel.wasm.air_render_set_clip_refbox(handle, stage(badFloatRows), 2), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'clip-refbox-invalid');
  // Row count must equal the staged node count (2 nodes here).
  const oneRow = refboxRow({ kind: 1, borderBox: [box.x, box.y, box.w, box.h] });
  assert.equal(kernel.wasm.air_render_set_clip_refbox(handle, stage(oneRow), 1), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'clip-refbox-row-count-invalid');
  kernel.wasm.air_render_session_free(handle);
});
