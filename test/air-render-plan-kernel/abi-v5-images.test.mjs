import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  REPO_ROOT,
  SceneBuilder,
  assertParity,
  runKernelTables,
} from './helpers.mjs';

const ABI_V5_WASM_PATH = process.env.AUDIT_RENDER_ABI_V5_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v5', 'audit_render_plan_kernel.wasm');

const ABI_V5_SKIP = existsSync(ABI_V5_WASM_PATH)
  ? false
  : `abi-v5 wasm not built at ${ABI_V5_WASM_PATH} (cargo build --offline --release --target wasm32-unknown-unknown --features abi-v5 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v5/audit_render_plan_kernel.wasm)`;

function abiV5Test(name, fn) {
  test(name, { skip: ABI_V5_SKIP }, fn);
}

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
    const bytes = readFileSync(ABI_V5_WASM_PATH);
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

abiV5Test('abi-v5 export surface: 73 functions / 76 exports, 0 imports, stride probes', () => {
  const kernel = abiV5Kernel();
  assert.equal(kernel.imports.length, 0);
  assert.equal(kernel.exports.length, 76, 'total exports = 73 functions + 3 linker');
  const functionNames = kernel.exports
    .map((entry) => entry.name)
    .filter((name) => name !== 'memory' && name !== '__data_end' && name !== '__heap_base');
  assert.equal(functionNames.length, 73);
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

abiV5Test('abi-v5 resource staging fails closed: malformed rows, duplicates, cap, pointer, handle', () => {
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

abiV5Test('abi-v5 build rejects resource_id beyond the staged UST1 string pool', () => {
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

abiV5Test('abi-v5 parity: legacy background image resolved + gradient precedence + border order', () => {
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
    assertParity(scene, result, 'legacy background image resolved');
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].role, 13);
    assert.equal(meta[0].resourceRow, 1);
    assert.equal(meta[0].resourceId, 1);
    assert.equal(meta[0].flags, 0);
    assert.equal(meta[0].layerCount, 0);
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
    assertParity(scene, result, 'gradient wins over image');
    assert.equal(result.itemCount, 1);
    assert.equal(result.imageItemCount, 0);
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
    assertParity(scene, result, 'legacy image + border');
    assert.equal(result.itemCount, 2);
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 4. IMG node binding + object-fit / object-position parity (role 14)
// ---------------------------------------------------------------------------

abiV5Test('abi-v5 parity: IMG object-fit geometry matrix + legacy quad', () => {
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
    assertParity(scene, result, `IMG ${c.label}`);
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
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 5. Inline SVG node binding + subtree suppression (role 15)
// ---------------------------------------------------------------------------

abiV5Test('abi-v5 parity: inline SVG quad suppresses subtree; without binding legacy walk runs', () => {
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
    assertParity(scene, result, 'inline svg binding');
    assert.equal(result.itemCount, 1);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].role, 15);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.SVG);
    assert.equal(meta[0].resourceRow, 1);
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
    assertParity(scene, result, 'inline svg without binding');
    assert.equal(result.itemCount, 1);
    assert.equal(result.imageItemCount, 0);
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 6. backgroundLayers url layers parity (reverse order, unresolved skip, legacy)
// ---------------------------------------------------------------------------

abiV5Test('abi-v5 parity: backgroundLayers url layers reverse order, mixed gradient+url, unresolved skip', () => {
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
    assertParity(scene, result, 'mixed bg url layers');
    assert.equal(result.itemCount, 3);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].itemIndex, 2);
    assert.equal(meta[0].layerIndex, 0);
    assert.equal(meta[0].layerCount, 3);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.LAYER);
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
    assertParity(scene, result, 'multi-url one resolved');
    assert.equal(result.itemCount, 2);
    const meta = decodeImageItems(result);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].layerIndex, 0);
    assert.equal(meta[0].layerCount, 2);
    assert.equal(meta[0].flags, IMAGE_ITEM_FLAG.LAYER);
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
    assertParity(scene, result, 'single url layer legacy path');
    assert.equal(result.itemCount, 1);
    const meta = decodeImageItems(result);
    assert.equal(meta[0].layerCount, 0);
    assert.equal(meta[0].flags, 0);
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
    assertParity(scene, result, 'all-unresolved multi-url fallback');
    assert.equal(result.itemCount, 1);
    assert.equal(result.imageItemCount, 0);
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 7. Word 119 negatives + item word contract
// ---------------------------------------------------------------------------

abiV5Test('abi-v5 negatives: word 119 feature 12 fallbacks, out-of-range ref, malformed images row', () => {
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
