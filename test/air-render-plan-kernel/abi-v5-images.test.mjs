// Runs against the committed unified core `crates/audit-core/dist/audit_core.wasm` (ABI 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  INSTANCE_STRIDE_FLOATS,
  WASM_PATH,
  SceneBuilder,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  runKernelTables,
} from './helpers.mjs';

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;
const STATUS_INVALID_ARGUMENT = 4;
const STATUS_INVALID_HANDLE = 1;

const URL_A = 'https://example.invalid/a.png';
const URL_B = 'https://example.invalid/b.png';
const SVG_KEY = 'svg:n1:default';

let kernelPromise = null;
function abiV5Kernel() {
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

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

function encodeDoc(doc) {
  return bytesToWords(encodeUst1(doc));
}

function runScene(scene, doc, kernel) {
  const options = {
    resourcesWords: scene.resourcesWords,
    blendRows: scene.blendRows,
  };
  if (doc) options.ust1Words = encodeDoc(doc);
  return runKernelTables(kernel, scene.viewport, scene.tables, options);
}

function readProtocolError(kernel, handle) {
  const len = kernel.wasm.air_render_protocol_error_len(handle);
  if (len === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, len).slice());
}

function freeHandle(kernel, result) {
  kernel.wasm.air_render_session_free(result.handle);
}

function assertArrayClose(actual, expected, label, tolerance = 1e-4) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

function assertKernelPlanIntegrity(result, expectedItemCount, label) {
  assert.equal(
    result.status,
    STATUS_OK,
    `${label}: kernel build status ${result.status} (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assert.equal(result.itemCount, expectedItemCount, `${label}: item count`);
  assert.equal(result.instanceCount, result.itemCount, `${label}: instance count`);
  assert.equal(result.items.length, result.itemCount * ITEM_STRIDE_FLOATS, `${label}: item table length`);
  assert.equal(
    result.itemMatrices.length,
    result.itemCount * ITEM_MATRIX_STRIDE_FLOATS,
    `${label}: item matrix table length`,
  );
  assert.equal(
    result.instances.length,
    result.itemCount * INSTANCE_STRIDE_FLOATS,
    `${label}: instance buffer length`,
  );
  assert.equal(result.drawItemCount, result.itemCount, `${label}: draw map length`);
  assert.deepEqual(
    Array.from(result.drawItems),
    Array.from({ length: result.itemCount }, (_, i) => i),
    `${label}: identity draw map`,
  );
  for (const value of result.items) assert.ok(Number.isFinite(value), `${label}: item float finite`);
  for (const value of result.itemMatrices) assert.ok(Number.isFinite(value), `${label}: matrix float finite`);
  for (const value of result.instances) assert.ok(Number.isFinite(value), `${label}: instance float finite`);
  const batches = decodeBatchRows(result.batches);
  let nextInstance = 0;
  for (const batch of batches) {
    assert.equal(batch.firstInstance, nextInstance, `${label}: batch firstInstance`);
    assert.equal(
      batch.byteOffset,
      batch.firstInstance * INSTANCE_STRIDE_FLOATS * 4,
      `${label}: batch byteOffset`,
    );
    assert.equal(
      batch.byteLength,
      batch.instanceCount * INSTANCE_STRIDE_FLOATS * 4,
      `${label}: batch byteLength`,
    );
    nextInstance += batch.instanceCount;
  }
  assert.equal(nextInstance, result.instanceCount, `${label}: batches cover every instance`);
  const grad = result.gradTable;
  assert.equal(grad.present, grad.stopCount > 0, `${label}: grad table presence`);
  assert.equal(grad.len, grad.width * 4, `${label}: grad table width*4`);
  assert.equal(grad.usedTexels, grad.stopCount * 2, `${label}: grad table used texels`);
  if (grad.present) {
    assert.equal(grad.version, 1, `${label}: grad table version`);
    assert.ok(grad.width >= grad.usedTexels, `${label}: grad table capacity`);
  } else {
    assert.equal(grad.len, 0, `${label}: absent grad table len`);
    assert.equal(grad.version, 0, `${label}: absent grad table version`);
  }
  for (const value of grad.data) assert.ok(Number.isFinite(value), `${label}: grad table float finite`);
}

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

const unsetLen = () => ({ unit: 0, value: 0, pxTerm: 0 });
const len = (unit, value) => ({ unit, value, pxTerm: 0 });
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const keywordAxis = (keyword) => ({ kind: 1, keyword, unit: 0, value: 0, pxTerm: 0 });
const lengthAxis = (unit, value) => ({ kind: 2, keyword: 0, unit, value, pxTerm: 0 });
const edgeAxis = (keyword, unit, value) => ({ kind: 3, keyword, unit, value, pxTerm: 0 });

const stopPct = (pct, color) => ({ offset: len(2, pct), color });

function linearRow(angleDeg, stops) {
  return {
    kind: 1,
    angle: len(1, angleDeg),
    center: { x: unsetLen(), y: unsetLen() },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops,
  };
}

function imageRow({ resourceId = 0, objectFit = 0, x = unsetAxis(), y = unsetAxis() } = {}) {
  return {
    resourceId,
    intrinsicWidth: 0,
    intrinsicHeight: 0,
    objectFit,
    objectPositionX: x,
    objectPositionY: y,
  };
}

function bgLayer(overrides = {}) {
  return {
    kind: 2,
    color: [0, 0, 0, 0],
    gradientRef: 1,
    imageRef: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    positionX: unsetAxis(),
    positionY: unsetAxis(),
    repeatX: 0,
    repeatY: 0,
    clip: 0,
    origin: 0,
    attachment: 0,
    ...overrides,
  };
}

function decodeImageItems(result) {
  const rows = [];
  const stride = result.imageItemStride || 12;
  for (let i = 0; i < result.imageItemCount; i += 1) {
    const b = i * stride;
    rows.push({
      itemIndex: result.imageItems[b],
      nodeId: result.imageItems[b + 1],
      role: result.imageItems[b + 2],
      resourceRow: result.imageItems[b + 3],
      resourceId: result.imageItems[b + 4],
      layerIndex: result.imageItems[b + 5],
      layerCount: result.imageItems[b + 6],
      objectFit: result.imageItems[b + 7],
      flags: result.imageItems[b + 8],
      pseudo: result.imageItems[b + 9],
      reserved0: result.imageItems[b + 10],
      reserved1: result.imageItems[b + 11],
    });
  }
  return rows;
}

const IMAGE_ITEM_FLAG = Object.freeze({
  OBJECT_FIT_GEOMETRY: 1 << 0,
  PLACEHOLDER: 1 << 1,
  SVG: 1 << 2,
  LAYER: 1 << 3,
});

const linearGrad = {
  kind: 'linear',
  angle: 90,
  stops: [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ],
};

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

test('abi-v5 export surface: unified core export contract, 0 imports, stride probes', () => {
  const kernel = abiV5Kernel();
  assert.equal(kernel.imports.length, 0);
  assert.equal(kernel.exports.length, 325, 'unified core total exports');
  const functionNames = kernel.exports
    .filter((entry) => entry.kind === 'function')
    .map((entry) => entry.name);
  assert.equal(functionNames.length, 324, 'unified core function exports');
  assert.equal(
    functionNames.filter((name) => name.startsWith('air_render_')).length,
    101,
    'unified core air_render_* exports',
  );
  const memoryExports = kernel.exports.filter((entry) => entry.kind === 'memory');
  assert.equal(memoryExports.length, 1, 'unified core memory exports');
  assert.equal(memoryExports[0].name, 'memory');
  assert.equal(
    kernel.exports.filter((entry) => entry.kind === 'global').length,
    0,
    'unified core global exports',
  );
  for (const name of [
    'air_render_set_resources',
    'air_render_resource_stride_u32',
    'air_render_image_item_count',
    'air_render_image_item_ptr',
    'air_render_image_item_stride_floats',
  ]) {
    assert.ok(functionNames.includes(name), `missing export ${name}`);
  }
  assert.equal(kernel.wasm.air_render_abi_version(), 3);
  assert.equal(kernel.wasm.air_render_resource_stride_u32(), 16);
  assert.equal(kernel.wasm.air_render_image_item_stride_floats(), 12);
});

// ---------------------------------------------------------------------------
// 2. Resource staging validation negatives
// ---------------------------------------------------------------------------

test('abi-v5 resource staging fails closed: malformed rows, duplicates, cap, pointer, handle', () => {
  const kernel = abiV5Kernel();
  const e = kernel.wasm;
  const handle = e.air_render_session_new();
  assert.notEqual(handle, 0);

  function stage(words, rowCount) {
    const count = rowCount === undefined ? words.length / 16 : rowCount;
    let ptr = 0;
    if (words.length > 0) {
      ptr = e.air_render_input_ensure_capacity(words.length * 4);
      new Uint32Array(e.memory.buffer, ptr, words.length).set(words);
    }
    return e.air_render_set_resources(handle, ptr, count);
  }
  function validRow() {
    const row = new Array(16).fill(0);
    row[0] = 1;
    row[1] = 0xffffffff;
    row[2] = 0;
    row[3] = 4;
    row[4] = 65536;
    row[11] = 1;
    return row;
  }
  assert.equal(stage(validRow()), STATUS_OK);
  assert.equal(readProtocolError(kernel, handle), '');

  const badFlags = validRow();
  badFlags[11] = 2;
  assert.equal(stage(badFlags), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-row-invalid');

  const badReserved = validRow();
  badReserved[14] = 1;
  assert.equal(stage(badReserved), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-row-invalid');

  const badKind = validRow();
  badKind[2] = 3;
  assert.equal(stage(badKind), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-row-invalid');

  const badBinding = validRow();
  badBinding[2] = 1;
  badBinding[1] = 0xffffffff;
  assert.equal(stage(badBinding), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-row-invalid');

  const dup = validRow().concat(validRow());
  assert.equal(stage(dup), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-duplicate');

  const nodeA = validRow();
  nodeA[1] = 9;
  nodeA[2] = 1;
  const nodeB = validRow();
  nodeB[0] = 2;
  nodeB[1] = 9;
  nodeB[2] = 1;
  assert.equal(stage(nodeA.concat(nodeB)), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-duplicate');

  // Row cap fails before touching the pointer.
  assert.equal(e.air_render_set_resources(handle, 0, 262145), STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, handle), 'resource-limit-exceeded');
  // Null pointer with rows -> invalid argument; handle 0 -> invalid handle.
  assert.equal(e.air_render_set_resources(handle, 0, 1), STATUS_INVALID_ARGUMENT);
  const ptr = e.air_render_input_ensure_capacity(16 * 4);
  new Uint32Array(e.memory.buffer, ptr, 16).set(validRow());
  assert.equal(e.air_render_set_resources(0, ptr, 1), STATUS_INVALID_HANDLE);
  // Clearing with 0 rows succeeds.
  assert.equal(stage([]), STATUS_OK);
  e.air_render_session_free(handle);
});

test('abi-v5 build rejects resource_id beyond the staged UST1 string pool', () => {
  const kernel = abiV5Kernel();
  const b = new SceneBuilder({ width: 200, height: 120 });
  b.addElement({ nodeId: 1, rect: [0, 0, 40, 40], style: {} });
  b.setStrings([URL_A]);
  b.addResource({ resourceId: 2, nodeId: -1, quadKind: 0, textureRef: 2 });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  const r = runScene(scene, doc, kernel);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(readProtocolError(kernel, r.handle), 'resource-string-ref-out-of-range');
  freeHandle(kernel, r);
});

// ---------------------------------------------------------------------------
// 3. Legacy background image (role 13)
// ---------------------------------------------------------------------------

test('abi-v5 parity: legacy background image resolved + gradient precedence + border order', () => {
  const kernel = abiV5Kernel();

  // Resolved legacy background image (word 119 -> images row -> resource).
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A]);
    b.addResource({
      resourceId: 1,
      nodeId: -1,
      quadKind: 0,
      textureRef: 7,
      page: 65536,
      uvRect: [0.25, 0.1, 0.75, 0.9],
    });
    b.addElement({
      nodeId: 20,
      rect: [10, 20, 100, 60],
      style: { bgImageResId: URL_A, imagesRef: 0 },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 1 })];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 1, 'legacy background image resolved');
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].role, 13);
    assert.equal(meta[0].resourceRow, 1);
    assert.equal(meta[0].resourceId, 1);
    assert.equal(meta[0].flags, 0);
    assert.equal(meta[0].layerCount, 0);

    // Kernel plan: one TEXTURE_QUAD background-image item carrying the element
    // rect, resolved texture ref/page and the resource's uvRect.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [[4, 13, 20]], 'legacy image item');
    assert.deepEqual(decoded[0].rect, [10, 20, 100, 60], 'legacy image rect');
    assert.equal(decoded[0].textureRef, 7, 'legacy image texture ref');
    assert.equal(decoded[0].texOrAtlasPage, 65536, 'legacy image atlas page');
    assertArrayClose(decoded[0].uvRect, [0.25, 0.1, 0.75, 0.9], 'legacy image uvRect');
    assertArrayClose(decoded[0].color, [1, 1, 1, 1], 'legacy image tint');
    assert.equal(decoded[0].auxHandle, -1, 'legacy image has no aux handle');
    assert.equal(decoded[0].flags, 0, 'legacy image item flags');
    assert.equal(result.gradTable.present, false, 'no gradient table');
    freeHandle(kernel, result);
  }

  // Placeholder page-0 quad: images row resource_id 1 but no staged resource
  // row (JS v2 meta placeholder shape; asserted directly against the kernel).
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A]);
    b.addElement({
      nodeId: 21,
      rect: [10, 20, 100, 60],
      style: { imagesRef: 0 },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 1 })];
    const result = runScene(scene, doc, kernel);
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(result.itemCount, 1);
    const item = result.items.subarray(0, 72);
    assert.equal(item[0], 4);
    assert.equal(item[1], 13);
    assert.equal(item[26], 0);
    assert.equal(item[67], 1);
    assert.equal(item[25], 0);
    assert.deepEqual(Array.from(item.subarray(33, 37)), [0, 0, 1, 1]);
    const meta = decodeImageItems(result);
    assert.equal(meta[0].resourceRow, 0);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.PLACEHOLDER);
    freeHandle(kernel, result);
  }

  // Gradient (word 108) wins over the word-119 image.
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    const gradHandle = b.addGradient(linearGrad);
    b.setStrings([URL_A]);
    b.addResource({ resourceId: 1, nodeId: -1, quadKind: 0, textureRef: 7, page: 65536 });
    b.addElement({
      nodeId: 22,
      rect: [0, 0, 100, 60],
      style: { gradRef: gradHandle, bgImageResId: URL_A, imagesRef: 0 },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.gradients = [linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.images = [imageRow({ resourceId: 1 })];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 1, 'gradient wins over image');
    assert.equal(result.itemCount, 1);
    assert.equal(result.imageItemCount, 0);

    // Gradient precedence: the legacy background gradient paints and the
    // word-119 image never produces a quad.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [[2, 4, 22]], 'gradient item only');
    assert.deepEqual(decoded[0].rect, [0, 0, 100, 60], 'gradient rect');
    assert.deepEqual(decoded[0].extra, [90, 0, 2, 0], 'linear 90deg stop slice');
    assertArrayClose(decoded[0].color, [1, 0, 0, 1], 'first stop color');
    assert.equal(result.gradTable.stopCount, 2, 'gradient stop count');
    assertArrayClose(
      Array.from(result.gradTable.data.subarray(0, 8)),
      [1, 0, 0, 1, 0, 0, 0, 0],
      'gradient stop 0',
    );
    assertArrayClose(
      Array.from(result.gradTable.data.subarray(8, 16)),
      [0, 0, 1, 1, 1, 0, 0, 0],
      'gradient stop 1',
    );
    freeHandle(kernel, result);
  }

  // Border-only box paints after the legacy image (JS emit order).
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A]);
    b.addResource({ resourceId: 1, nodeId: -1, quadKind: 0, textureRef: 7, page: 65536 });
    b.addElement({
      nodeId: 23,
      rect: [0, 0, 100, 60],
      style: {
        bgImageResId: URL_A,
        imagesRef: 0,
        borderWidths: [2, 2, 2, 2],
        borderStyle: 'solid',
        borderColor: [1, 1, 0, 1],
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 1 })];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 2, 'legacy image + border');
    assert.equal(result.itemCount, 2);

    // Image paints first, then the border-only box on top.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [
      [4, 13, 23],
      [1, 2, 23],
    ], 'image then border order');
    assert.deepEqual(decoded[0].rect, [0, 0, 100, 60], 'image rect');
    assert.equal(decoded[0].textureRef, 7, 'image texture ref');
    assertArrayClose(decoded[0].uvRect, [0, 0, 1, 1], 'image uvRect');
    assertArrayClose(decoded[1].color, [0, 0, 0, 0], 'border-only box transparent fill');
    assertArrayClose(decoded[1].borderColor, [1, 1, 0, 1], 'border color');
    assert.equal(decoded[1].borderWidth, 2, 'border width');
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 4. IMG node binding + object-fit / object-position parity (role 14)
// ---------------------------------------------------------------------------

test('abi-v5 parity: IMG object-fit geometry matrix + legacy quad', () => {
  const kernel = abiV5Kernel();

  const cases = [
    {
      label: 'contain centered',
      objectFit: 'contain',
      objectPosition: '50% 50%',
      fitAxis: lengthAxis(2, 50),
      posX: lengthAxis(2, 50),
      posY: lengthAxis(2, 50),
      fitCode: 2,
      style: { objectFit: 'contain', objectPosition: '50% 50%' },
      natural: [40, 40],
      rect: [0, 0, 100, 80],
      borderWidths: [10, 10, 10, 10],
    },
    {
      label: 'cover centered',
      fitCode: 3,
      posX: lengthAxis(2, 50),
      posY: lengthAxis(2, 50),
      style: { objectFit: 'cover', objectPosition: '50% 50%' },
      natural: [100, 100],
      rect: [0, 0, 100, 50],
      borderWidths: [0, 0, 0, 0],
    },
    {
      label: 'none at 0px 0px',
      fitCode: 4,
      posX: lengthAxis(1, 0),
      posY: lengthAxis(1, 0),
      style: { objectFit: 'none', objectPosition: '0px 0px' },
      natural: [40, 40],
      rect: [0, 0, 80, 60],
      borderWidths: [0, 0, 0, 0],
    },
    {
      label: 'scale-down centered',
      fitCode: 5,
      posX: unsetAxis(),
      posY: unsetAxis(),
      style: { objectFit: 'scale-down', objectPosition: '50% 50%' },
      natural: [200, 100],
      rect: [0, 0, 80, 60],
      borderWidths: [0, 0, 0, 0],
    },
    {
      label: 'fill right 10px bottom 5px',
      fitCode: 1,
      posX: edgeAxis(2, 1, 10),
      posY: edgeAxis(4, 1, 5),
      style: { objectFit: 'fill', objectPosition: 'right 10px bottom 5px' },
      natural: [40, 40],
      rect: [0, 0, 100, 80],
      borderWidths: [10, 10, 10, 10],
    },
    {
      label: 'legacy quad (no object-fit)',
      fitCode: null,
      posX: unsetAxis(),
      posY: unsetAxis(),
      style: {},
      natural: [40, 40],
      rect: [0, 0, 100, 50],
      borderWidths: [0, 0, 0, 0],
      expectNoImagesRef: true,
    },
    {
      label: 'legacy quad (unknown natural)',
      fitCode: 3,
      posX: unsetAxis(),
      posY: unsetAxis(),
      style: { objectFit: 'cover', objectPosition: '50% 50%' },
      natural: null,
      rect: [0, 0, 100, 50],
      borderWidths: [0, 0, 0, 0],
    },
  ];

  for (const c of cases) {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A]);
    b.addResource({
      resourceId: 1,
      nodeId: 5,
      quadKind: 1,
      textureRef: 3,
      page: 65536,
      uvRect: [0.0, 0.0, 1.0, 1.0],
      naturalWidth: c.natural ? c.natural[0] : 0,
      naturalHeight: c.natural ? c.natural[1] : 0,
    });
    b.addElement({
      nodeId: 5,
      rect: c.rect,
      tagName: 'IMG',
      attributes: { src: URL_A },
      style: {
        ...c.style,
        ...(c.expectNoImagesRef ? {} : { imagesRef: 0 }),
        ...(c.borderWidths[0] > 0
          ? { borderWidths: c.borderWidths, borderStyle: 'solid', borderColor: [1, 0, 0, 1] }
          : {}),
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A];
    if (!c.expectNoImagesRef) {
      doc.tables.images = [imageRow({
        resourceId: 0,
        objectFit: c.fitCode ?? 0,
        x: c.posX,
        y: c.posY,
      })];
    }
    const result = runScene(scene, doc, kernel);
    const hasBorder = c.borderWidths[0] > 0;
    assertKernelPlanIntegrity(result, hasBorder ? 2 : 1, `IMG ${c.label}`);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1, `IMG ${c.label}: one image item`);
    assert.equal(meta[0].role, 14);
    assert.equal(meta[0].nodeId, 5);
    if (c.fitCode !== null && c.natural) {
      assert.equal(meta[0].objectFit, c.fitCode, `IMG ${c.label}: object-fit code`);
      assert.equal(
        meta[0].flags,
        IMAGE_ITEM_FLAG.OBJECT_FIT_GEOMETRY,
        `IMG ${c.label}: geometry flag`,
      );
    } else {
      assert.equal(meta[0].flags, 0, `IMG ${c.label}: legacy quad flag`);
    }

    // Independent CSS object-fit geometry derivation: content box, fitted size,
    // object-position offset, clipping to the content box, and the UV crop of
    // the source image that remains visible.
    const bw = c.borderWidths;
    const content = [
      c.rect[0] + bw[3],
      c.rect[1] + bw[0],
      c.rect[2] - bw[1] - bw[3],
      c.rect[3] - bw[0] - bw[2],
    ];
    const decoded = decodeItemRows(result.items);
    const imageItem = decoded[decoded.length - 1];
    assert.equal(imageItem.kind, 4, `IMG ${c.label}: TEXTURE_QUAD`);
    assert.equal(imageItem.role, 14, `IMG ${c.label}: image role`);
    assert.equal(imageItem.textureRef, 3, `IMG ${c.label}: texture ref`);
    assertArrayClose(imageItem.color, [1, 1, 1, 1], `IMG ${c.label}: tint`);
    if (hasBorder) {
      assert.equal(decoded.length, 2, `IMG ${c.label}: border box + image`);
      assert.equal(decoded[0].role, 2, `IMG ${c.label}: border box first`);
      assert.equal(decoded[0].borderWidth, bw[0], `IMG ${c.label}: border width`);
      assert.equal(imageItem.clipRect !== null, true, `IMG ${c.label}: image clipped to content box`);
    }
    if (c.fitCode !== null && c.natural) {
      const natW = c.natural[0];
      const natH = c.natural[1];
      let drawW = content[2];
      let drawH = content[3];
      if (c.fitCode === 2) {
        const s = Math.min(content[2] / natW, content[3] / natH);
        drawW = natW * s;
        drawH = natH * s;
      } else if (c.fitCode === 3) {
        const s = Math.max(content[2] / natW, content[3] / natH);
        drawW = natW * s;
        drawH = natH * s;
      } else if (c.fitCode === 4) {
        drawW = natW;
        drawH = natH;
      } else if (c.fitCode === 5) {
        const s = Math.min(1, content[2] / natW, content[3] / natH);
        drawW = natW * s;
        drawH = natH * s;
      }
      // object-position: explicit px/percent/edge axes, else centered (50%).
      // Edge keywords: left/top = 1/3 anchor at start; right/bottom = 2/4 anchor
      // at the end, so their px offset is subtracted from the free space.
      const resolveAxis = (axis, box, drawn) => {
        if (axis.kind === 2) return (box - drawn) * (axis.value / 100);
        if (axis.kind === 3) {
          if (axis.keyword === 1 || axis.keyword === 3) return axis.value;
          if (axis.keyword === 2 || axis.keyword === 4) return (box - drawn) - axis.value;
        }
        return (box - drawn) / 2;
      };
      const posX = resolveAxis(c.posX, content[2], drawW);
      const posY = resolveAxis(c.posY, content[3], drawH);
      const left = content[0] + posX;
      const top = content[1] + posY;
      const visLeft = Math.max(left, content[0]);
      const visTop = Math.max(top, content[1]);
      const visRight = Math.min(left + drawW, content[0] + content[2]);
      const visBottom = Math.min(top + drawH, content[1] + content[3]);
      assertArrayClose(
        imageItem.rect,
        [visLeft, visTop, visRight - visLeft, visBottom - visTop],
        `IMG ${c.label}: fitted rect`,
      );
      assertArrayClose(
        imageItem.uvRect,
        [
          (visLeft - left) / drawW,
          (visTop - top) / drawH,
          (visRight - left) / drawW,
          (visBottom - top) / drawH,
        ],
        `IMG ${c.label}: uv crop`,
      );
      assertArrayClose(
        imageItem.clipRect,
        [content[0], content[1], content[2], content[3]],
        `IMG ${c.label}: content clip`,
      );
    } else {
      // Legacy quad path: full element rect, no geometry crop or clip.
      assertArrayClose(imageItem.rect, c.rect, `IMG ${c.label}: legacy rect`);
      assertArrayClose(imageItem.uvRect, [0, 0, 1, 1], `IMG ${c.label}: legacy uvRect`);
      assert.equal(imageItem.clipRect, null, `IMG ${c.label}: legacy unclipped`);
    }
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 5. Inline SVG node binding + subtree suppression (role 15)
// ---------------------------------------------------------------------------

test('abi-v5 parity: inline SVG quad suppresses subtree; without binding legacy walk runs', () => {
  const kernel = abiV5Kernel();

  // With svg binding: one SVG quad, child box suppressed.
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([SVG_KEY]);
    b.addResource({
      resourceId: 1,
      nodeId: 7,
      quadKind: 2,
      textureRef: 9,
      page: 131072,
      uvRect: [0.0, 0.0, 1.0, 1.0],
    });
    const root = b.addElement({
      nodeId: 7,
      rect: [0, 0, 120, 60],
      tagName: 'svg',
      svgKey: SVG_KEY,
      style: {},
    });
    b.addElement({
      nodeId: 8,
      parent: root,
      rect: [10, 10, 20, 20],
      style: { bgColor: [1, 0, 0, 1] },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [SVG_KEY];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 1, 'inline svg binding');
    assert.equal(result.itemCount, 1);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].role, 15);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.SVG);
    assert.equal(meta[0].resourceRow, 1);

    // One SVG quad replaces the subtree: the child box (node 8) is suppressed
    // and the SVG item covers the bound node's rect with its atlas page.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [[4, 15, 7]], 'svg quad only');
    assert.deepEqual(decoded[0].rect, [0, 0, 120, 60], 'svg rect');
    assert.equal(decoded[0].textureRef, 9, 'svg texture ref');
    assert.equal(decoded[0].texOrAtlasPage, 131072, 'svg atlas page');
    assertArrayClose(decoded[0].uvRect, [0, 0, 1, 1], 'svg uvRect');
    assert.equal(decoded[0].clipRect, null, 'svg quad unclipped');
    freeHandle(kernel, result);
  }

  // Without binding: legacy walk paints the child box.
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    const root = b.addElement({
      nodeId: 7,
      rect: [0, 0, 120, 60],
      tagName: 'svg',
      svgKey: SVG_KEY,
      style: {},
    });
    b.addElement({
      nodeId: 8,
      parent: root,
      rect: [10, 10, 20, 20],
      style: { bgColor: [1, 0, 0, 1] },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [SVG_KEY];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 1, 'inline svg without binding');
    assert.equal(result.itemCount, 1);
    assert.equal(result.imageItemCount, 0);

    // Without an svg resource binding the legacy walk paints the child's box
    // (node 8) and emits no image item.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [[1, 1, 8]], 'child background box');
    assert.deepEqual(decoded[0].rect, [10, 10, 20, 20], 'child box rect');
    assertArrayClose(decoded[0].color, [1, 0, 0, 1], 'child box color');
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 6. backgroundLayers url layers parity (reverse order, unresolved skip, legacy)
// ---------------------------------------------------------------------------

test('abi-v5 parity: backgroundLayers url layers reverse order, mixed gradient+url, unresolved skip', () => {
  const kernel = abiV5Kernel();

  // Mixed url + gradient + unresolved url (layer path taken because gradient).
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    const gradHandle = b.addGradient(linearGrad);
    b.setStrings([URL_A, URL_B]);
    b.addResource({
      resourceId: 1,
      nodeId: -1,
      quadKind: 0,
      textureRef: 4,
      page: 65536,
      uvRect: [0.0, 0.0, 0.5, 0.5],
    });
    b.addElement({
      nodeId: 30,
      rect: [0, 0, 200, 100],
      style: {
        bgColor: [0.1, 0.2, 0.3, 0.5],
        bgLayersRef: 0,
        backgroundLayers: [
          { type: 'url', url: URL_A },
          { type: 'gradient', gradient: linearGrad },
          { type: 'url', url: URL_B },
        ],
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A, URL_B];
    doc.tables.gradients = [linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.images = [imageRow({ resourceId: 1 }), imageRow({ resourceId: 2 })];
    doc.tables.backgroundLayers = [{
      layers: [
        bgLayer({ kind: 3, gradientRef: 0, imageRef: 1 }),
        bgLayer({ kind: 2, gradientRef: 1, imageRef: 0 }),
        bgLayer({ kind: 3, gradientRef: 0, imageRef: 2 }),
      ],
    }];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 3, 'mixed bg url layers');
    assert.equal(result.itemCount, 3);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].itemIndex, 2);
    assert.equal(meta[0].layerIndex, 0);
    assert.equal(meta[0].layerCount, 3);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.LAYER);

    // Bottom-to-top: background color box, the gradient layer, then the
    // resolved url layer as a TEXTURE_QUAD; the unresolved url layer is skipped.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role]), [[1, 1], [2, 4], [4, 13]], 'bg, gradient, url layer');
    assert.deepEqual(decoded[0].rect, [0, 0, 200, 100], 'background box rect');
    assertArrayClose(decoded[0].color, [0.1, 0.2, 0.3, 0.5], 'background box color');
    assert.deepEqual(decoded[1].extra, [90, 0, 2, 0], 'gradient angle + stop slice');
    assertArrayClose(decoded[1].color, [1, 0, 0, 1], 'gradient first stop');
    assert.equal(result.gradTable.stopCount, 2, 'gradient stop count');
    assert.deepEqual(decoded[2].rect, [0, 0, 200, 100], 'url layer rect');
    assert.equal(decoded[2].textureRef, 4, 'url layer texture ref');
    assert.equal(decoded[2].texOrAtlasPage, 65536, 'url layer atlas page');
    assertArrayClose(decoded[2].uvRect, [0, 0, 0.5, 0.5], 'url layer uvRect');
    assertArrayClose(decoded[2].color, [1, 1, 1, 1], 'url layer tint');
    freeHandle(kernel, result);
  }

  // Multi-url with one resolved layer (no gradient): layer path, unresolved
  // layer skipped, resolved layer carries layer index 0 / count 2.
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A, URL_B]);
    b.addResource({
      resourceId: 1,
      nodeId: -1,
      quadKind: 0,
      textureRef: 4,
      page: 65536,
    });
    b.addElement({
      nodeId: 31,
      rect: [0, 0, 100, 60],
      style: {
        bgColor: [0.2, 0.2, 0.2, 1],
        bgLayersRef: 0,
        backgroundLayers: [
          { type: 'url', url: URL_A },
          { type: 'url', url: URL_B },
        ],
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A, URL_B];
    doc.tables.images = [imageRow({ resourceId: 1 }), imageRow({ resourceId: 2 })];
    doc.tables.backgroundLayers = [{
      layers: [
        bgLayer({ kind: 3, gradientRef: 0, imageRef: 1 }),
        bgLayer({ kind: 3, gradientRef: 0, imageRef: 2 }),
      ],
    }];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 2, 'multi-url one resolved');
    assert.equal(result.itemCount, 2);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].layerIndex, 0);
    assert.equal(meta[0].layerCount, 2);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.LAYER);

    // Solid background box first, then the single resolved url layer; the
    // unresolved second url layer contributes no quad.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role]), [[1, 1], [4, 13]], 'bg box then url layer');
    assert.deepEqual(decoded[0].rect, [0, 0, 100, 60], 'background box rect');
    assertArrayClose(decoded[0].color, [0.2, 0.2, 0.2, 1], 'background box color');
    assert.deepEqual(decoded[1].rect, [0, 0, 100, 60], 'url layer rect');
    assert.equal(decoded[1].textureRef, 4, 'url layer texture ref');
    assert.equal(decoded[1].texOrAtlasPage, 65536, 'url layer atlas page');
    assertArrayClose(decoded[1].uvRect, [0, 0, 1, 1], 'url layer uvRect');
    assert.equal(decoded[1].nodeId, 31, 'url layer node id');
    freeHandle(kernel, result);
  }

  // Single url layer + word 119 legacy ref: JS takes the legacy path; resolved
  // resource -> one legacy background-image quad (no LAYER flag).
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A]);
    b.addResource({
      resourceId: 1,
      nodeId: -1,
      quadKind: 0,
      textureRef: 4,
      page: 65536,
      uvRect: [0.0, 0.0, 1.0, 1.0],
    });
    b.addElement({
      nodeId: 32,
      rect: [0, 0, 100, 60],
      style: {
        bgImageResId: URL_A,
        imagesRef: 0,
        bgLayersRef: 0,
        backgroundLayers: [{ type: 'url', url: URL_A }],
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 1 })];
    doc.tables.backgroundLayers = [{
      layers: [bgLayer({ kind: 3, gradientRef: 0, imageRef: 1 })],
    }];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 1, 'single url layer legacy path');
    assert.equal(result.itemCount, 1);
    const meta = decodeImageItems(result);
    assert.equal(meta[0].layerCount, 0);
    assert.equal(meta[0].flags, 0);

    // Legacy word-119 path wins for a single url layer: one background-image
    // quad without the LAYER flag.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [[4, 13, 32]], 'legacy image quad');
    assert.deepEqual(decoded[0].rect, [0, 0, 100, 60], 'legacy quad rect');
    assert.equal(decoded[0].textureRef, 4, 'legacy quad texture ref');
    assert.equal(decoded[0].texOrAtlasPage, 65536, 'legacy quad atlas page');
    assertArrayClose(decoded[0].uvRect, [0, 0, 1, 1], 'legacy quad uvRect');
    freeHandle(kernel, result);
  }

  // All-unresolved multi-url without gradient: JS layerPrepared null -> solid
  // background box only (no TEXTURE_QUAD).
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings([URL_A, URL_B]);
    b.addElement({
      nodeId: 33,
      rect: [0, 0, 100, 60],
      style: {
        bgColor: [1, 0, 0, 1],
        bgLayersRef: 0,
        backgroundLayers: [
          { type: 'url', url: URL_A },
          { type: 'url', url: URL_B },
        ],
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = [URL_A, URL_B];
    doc.tables.images = [imageRow({ resourceId: 1 }), imageRow({ resourceId: 2 })];
    doc.tables.backgroundLayers = [{
      layers: [
        bgLayer({ kind: 3, gradientRef: 0, imageRef: 1 }),
        bgLayer({ kind: 3, gradientRef: 0, imageRef: 2 }),
      ],
    }];
    const result = runScene(scene, doc, kernel);
    assertKernelPlanIntegrity(result, 1, 'all-unresolved multi-url fallback');
    assert.equal(result.itemCount, 1);
    assert.equal(result.imageItemCount, 0);

    // Every url layer is unresolved, so only the solid background box paints
    // and no TEXTURE_QUAD is emitted.
    const decoded = decodeItemRows(result.items);
    assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [[1, 1, 33]], 'background box only');
    assert.deepEqual(decoded[0].rect, [0, 0, 100, 60], 'background box rect');
    assertArrayClose(decoded[0].color, [1, 0, 0, 1], 'background box color');
    assert.equal(result.gradTable.present, false, 'no gradient table');
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 7. Word 119 negatives + item word contract
// ---------------------------------------------------------------------------

test('abi-v5 negatives: word 119 feature 12 fallbacks, out-of-range ref, malformed images row', () => {
  const kernel = abiV5Kernel();
  const makeScene = (style) => {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 11, rect: [0, 0, 50, 50], style });
    return b.buildJsScene();
  };

  // No UST1 staged -> feature 12.
  {
    const scene = makeScene({ imagesRef: 0 });
    const r = runKernelTables(kernel, scene.viewport, scene.tables, {
      resourcesWords: scene.resourcesWords,
      blendRows: scene.blendRows,
    });
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 12);
    freeHandle(kernel, r);
  }
  // Empty images table -> feature 12.
  {
    const scene = makeScene({ imagesRef: 0 });
    const doc = baseDoc();
    doc.strings = [URL_A];
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 12);
    freeHandle(kernel, r);
  }
  // Out-of-range ref -> protocol images-ref-out-of-range.
  {
    const scene = makeScene({ imagesRef: 1 });
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 1 })];
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(kernel, r.handle), 'images-ref-out-of-range');
    freeHandle(kernel, r);
  }
  // One-axis object-position -> images-row-invalid.
  {
    const scene = makeScene({ imagesRef: 0 });
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 1, x: lengthAxis(2, 50), y: unsetAxis() })];
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(kernel, r.handle), 'images-row-invalid');
    freeHandle(kernel, r);
  }
  // object-fit 0..5 decode; resource_id 0 emits no item.
  for (let fit = 0; fit <= 5; fit += 1) {
    const scene = makeScene({ imagesRef: 0 });
    const doc = baseDoc();
    doc.strings = [URL_A];
    doc.tables.images = [imageRow({ resourceId: 0, objectFit: fit })];
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK, `fit ${fit}: ${readProtocolError(kernel, r.handle)}`);
    assert.equal(r.itemCount, 0, `fit ${fit}`);
    freeHandle(kernel, r);
  }
});
