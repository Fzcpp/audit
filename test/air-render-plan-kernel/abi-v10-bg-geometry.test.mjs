// M424 GEOM-2 G2-b: abi-v10 background-layer geometry table — the kernel
// consumes the UST1 `backgroundLayers` per-layer geometry fields (size_kind /
// size_x / size_y / position_x / position_y / repeat_x / repeat_y / clip /
// origin), resolves the positioning area / positioned image rect / per-tile
// rects with the same math as JS `resolveLayerTileRects` /
// `resolveLayerImageGeometry` (`src/air-assembly/background-geometry.mjs`) and
// exposes per-tile rows through `air_render_bg_geometry_count` / `_ptr` /
// `_stride_floats` (stride 24 f32:
// `[nodeId, layerIndex, layerCount, tileIndex, tileCount, layerKind,
// sizeKind, repeatX, repeatY, clip, origin, flags, tileRect x/y/w/h,
// areaRect x/y/w/h, imageRect x/y/w/h]`).
// Runs against the committed unified core `crates/audit-core/dist/audit_core.wasm`
// (Core ABI 5, render abi 3); all tests run unconditionally.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  REPO_ROOT,
  STYLE_STRIDE_U32,
  SceneBuilder,
  runKernelTables,
} from './helpers.mjs';

const ABI_V10_CORE_WASM_PATH = path.join(
  REPO_ROOT,
  'crates',
  'audit-core',
  'dist',
  'audit_core.wasm',
);


const STATUS_OK = 0;
const STATUS_UNSUPPORTED_FEATURE = 3;
const BG_GEOMETRY_STRIDE_FLOATS = 24;
const BG_GEOMETRY_OFF = Object.freeze({
  NODE_ID: 0,
  LAYER_INDEX: 1,
  LAYER_COUNT: 2,
  TILE_INDEX: 3,
  TILE_COUNT: 4,
  LAYER_KIND: 5,
  SIZE_KIND: 6,
  REPEAT_X: 7,
  REPEAT_Y: 8,
  CLIP: 9,
  ORIGIN: 10,
  FLAGS: 11,
  TILE_RECT: 12,
  AREA_RECT: 16,
  IMAGE_RECT: 20,
});
const BG_GEOMETRY_FLAG = Object.freeze({
  KEEP_LEGACY: 1,
  EMPTY: 2,
  TILE_BUDGET: 4,
  CLIP_TEXT: 8,
});
const BG_SIZE_KIND = Object.freeze({ unset: 0, auto: 1, cover: 2, contain: 3, explicit: 4 });
const BG_REPEAT = Object.freeze({ unset: 0, repeat: 1, noRepeat: 2, space: 3, round: 4 });
const BG_CLIP = Object.freeze({ unset: 0, borderBox: 1, paddingBox: 2, contentBox: 3, text: 4 });
const BG_ORIGIN = Object.freeze({ unset: 0, borderBox: 1, paddingBox: 2, contentBox: 3 });
const POSITION_KEYWORD = Object.freeze({ 1: 'left', 2: 'right', 3: 'top', 4: 'bottom', 5: 'center' });
const REPEAT_KEYWORD = Object.freeze({ 0: 'repeat', 1: 'repeat', 2: 'no-repeat', 3: 'space', 4: 'round' });
const ORIGIN_KEYWORD = Object.freeze({ 0: null, 1: 'border-box', 2: 'padding-box', 3: 'content-box' });
const CLIP_KEYWORD = Object.freeze({
  0: null, 1: 'border-box', 2: 'padding-box', 3: 'content-box', 4: 'text',
});

let kernelPromise = null;
function abiV10Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V10_CORE_WASM_PATH);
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

let valueCoreAdapterPromise = null;
function valueCoreAdapter() {
  if (!valueCoreAdapterPromise) {
    const instance = new WebAssembly.Instance(abiV10Kernel().module, {});
    valueCoreAdapterPromise = createValueCoreAdapter({
      exports: instance.exports,
      memory: instance.exports.memory,
    });
  }
  return valueCoreAdapterPromise;
}
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(valueCoreAdapter());
});

test.after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

const unsetLen = () => ({ unit: 0, value: 0, pxTerm: 0 });
const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const keywordAxis = (keyword) => ({ kind: 1, keyword, unit: 0, value: 0, pxTerm: 0 });
const lengthAxis = (unit, value) => ({ kind: 2, keyword: 0, unit, value, pxTerm: 0 });
const edgeAxis = (keyword, unit, value) => ({ kind: 3, keyword, unit, value, pxTerm: 0 });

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

function linearRow() {
  return {
    kind: 1,
    angle: len(1, 180),
    center: { x: unsetLen(), y: unsetLen() },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops: [
      { offset: len(2, 0), color: [1, 0, 0, 1] },
      { offset: len(2, 100), color: [0, 0, 1, 1] },
    ],
  };
}

function ust1Layer(overrides = {}) {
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

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

function encodeDoc(doc) {
  return bytesToWords(encodeUst1(doc));
}

function freeHandle(kernel, result) {
  kernel.wasm.air_render_session_free(result.handle);
}

function readProtocolError(kernel, handle) {
  const length = kernel.wasm.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, length).slice());
}

function bgGeometryRows(result) {
  const out = [];
  for (let i = 0; i < result.bgGeometryCount; i += 1) {
    const base = i * result.bgGeometryStride;
    out.push(Array.from(result.bgGeometry.subarray(base, base + result.bgGeometryStride)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// JS oracle geometry mapping (same numeric inputs the kernel receives)
// ---------------------------------------------------------------------------

function jsLength(unit, value, pxTerm = 0) {
  switch (unit) {
    case 1: return { value, unit: 'px' };
    case 2: return { value, unit: '%' };
    case 3: return { value, unit: 'em' };
    case 4: return { value, unit: 'rem' };
    case 5: return { value, unit: 'vw' };
    case 6: return { value, unit: 'vh' };
    case 8: return { value: 0, unit: 'calc', expression: `${value}% + ${pxTerm}px` };
    case 9: return { value, unit: 'ch' };
    default: return null;
  }
}

function jsSize(layer) {
  if (layer.sizeKind === BG_SIZE_KIND.cover) return { kind: 'cover' };
  if (layer.sizeKind === BG_SIZE_KIND.contain) return { kind: 'contain' };
  if (layer.sizeKind === BG_SIZE_KIND.explicit) {
    return {
      kind: 'length',
      width: jsLength(layer.sizeX.unit, layer.sizeX.value, layer.sizeX.pxTerm),
      height: jsLength(layer.sizeY.unit, layer.sizeY.value, layer.sizeY.pxTerm),
    };
  }
  return { kind: 'length', width: null, height: null };
}

function jsPositionAxis(axis) {
  if (axis.kind === 1) {
    return { type: 'keyword', keyword: POSITION_KEYWORD[axis.keyword], offset: null };
  }
  if (axis.kind === 2) {
    return { type: 'length', length: jsLength(axis.unit, axis.value, axis.pxTerm) };
  }
  if (axis.kind === 3) {
    return {
      type: 'keyword',
      keyword: POSITION_KEYWORD[axis.keyword],
      offset: jsLength(axis.unit, axis.value, axis.pxTerm),
    };
  }
  return { type: 'length', length: { value: 0, unit: '%' } };
}

function jsGeometry(layer) {
  return {
    size: jsSize(layer),
    position: { x: jsPositionAxis(layer.positionX), y: jsPositionAxis(layer.positionY) },
    repeat: { x: REPEAT_KEYWORD[layer.repeatX], y: REPEAT_KEYWORD[layer.repeatY] },
    origin: ORIGIN_KEYWORD[layer.origin],
    clip: CLIP_KEYWORD[layer.clip],
  };
}

function close(actual, expected, eps = 1e-4, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: got ${actual} expected ${expected}`,
  );
}

function assertRect(actual, expected, label) {
  for (let i = 0; i < 4; i += 1) close(actual[i], expected[i], 1e-4, `${label}[${i}]`);
}

function runCase({
  rect = [10, 20, 100, 80],
  border = [0, 0, 0, 0],
  padding = [0, 0, 0, 0],
  layer,
  fontSize = null,
  rootFontSize = 16,
  viewport = { width: 300, height: 200 },
  natural = null,
}) {
  const kernel = abiV10Kernel();
  const b = new SceneBuilder(viewport);
  if (natural !== null) {
    b.addResource({
      resourceId: 1,
      nodeId: -1,
      quadKind: 0,
      naturalWidth: natural.width,
      naturalHeight: natural.height,
    });
  }
  const style = { bgLayersRef: 0, borderWidths: border, paddingWidths: padding };
  if (fontSize !== null) style.fontSize = fontSize;
  b.addElement({ nodeId: 41, rect, style });
  const scene = b.buildJsScene();
  scene.tables.styles[114] = 1;

  const doc = baseDoc();
  doc.strings = ['https://example.invalid/a.png'];
  doc.tables.gradients = [linearRow()];
  doc.tables.backgroundLayers = [{ layers: [layer] }];
  if (layer.kind === 3) {
    doc.tables.images = [{
      resourceId: 1,
      intrinsicWidth: 0,
      intrinsicHeight: 0,
      objectFit: 0,
      objectPositionX: unsetAxis(),
      objectPositionY: unsetAxis(),
    }];
  }
  const options = {
    ust1Words: encodeDoc(doc),
    resourcesWords: scene.resourcesWords,
    context: { rootFontSize, maxGradientRepeatTiles: 512 },
  };
  const result = runKernelTables(kernel, scene.viewport, scene.tables, options);
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  assert.equal(result.bgGeometryStride, BG_GEOMETRY_STRIDE_FLOATS);
  const rows = bgGeometryRows(result);

  const box = { x: rect[0], y: rect[1], w: rect[2], h: rect[3] };
  const geometry = {
    borderInsets: { top: border[0], right: border[1], bottom: border[2], left: border[3] },
    paddingInsets: { top: padding[0], right: padding[1], bottom: padding[2], left: padding[3] },
  };
  const ctx = {
    fontSize: fontSize ?? 16,
    rootFontSize,
    viewport: { width: viewport.width, height: viewport.height },
  };
  const geom = jsGeometry(layer);
  const jsTiles = resolveLayerTileRects(box, geom, geometry, natural, ctx);
  const jsImg = resolveLayerImageGeometry(box, geom, geometry, natural, ctx);

  const baseFlags = layer.clip === BG_CLIP.text ? BG_GEOMETRY_FLAG.CLIP_TEXT : 0;
  let expectedTiles = [];
  let expectedFlags = baseFlags;
  let expectedTileCount = 0;
  if (jsTiles === null) {
    expectedFlags = baseFlags | BG_GEOMETRY_FLAG.KEEP_LEGACY;
  } else if (jsTiles.length === 0) {
    expectedFlags = baseFlags | BG_GEOMETRY_FLAG.EMPTY;
  } else {
    expectedTiles = jsTiles;
    expectedTileCount = jsTiles.length;
  }
  const expectedRows = expectedTileCount > 0 ? expectedTileCount : 1;
  assert.equal(rows.length, expectedRows, 'row count');
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    assert.equal(r[BG_GEOMETRY_OFF.NODE_ID], 41, 'nodeId');
    assert.equal(r[BG_GEOMETRY_OFF.LAYER_INDEX], 0, 'layerIndex');
    assert.equal(r[BG_GEOMETRY_OFF.LAYER_COUNT], 1, 'layerCount');
    assert.equal(r[BG_GEOMETRY_OFF.LAYER_KIND], layer.kind, 'layerKind');
    assert.equal(r[BG_GEOMETRY_OFF.SIZE_KIND], layer.sizeKind, 'sizeKind');
    assert.equal(r[BG_GEOMETRY_OFF.REPEAT_X], layer.repeatX, 'repeatX');
    assert.equal(r[BG_GEOMETRY_OFF.REPEAT_Y], layer.repeatY, 'repeatY');
    assert.equal(r[BG_GEOMETRY_OFF.CLIP], layer.clip, 'clip');
    assert.equal(r[BG_GEOMETRY_OFF.ORIGIN], layer.origin, 'origin');
    // The JS oracle conflates the default full-box null with the tile-budget
    // null; the kernel additionally sets TILE_BUDGET for the budget case.
    const flagsNoBudget = r[BG_GEOMETRY_OFF.FLAGS] & ~BG_GEOMETRY_FLAG.TILE_BUDGET;
    assert.equal(flagsNoBudget, expectedFlags, 'flags');
    if (r[BG_GEOMETRY_OFF.FLAGS] & BG_GEOMETRY_FLAG.TILE_BUDGET) {
      assert.equal(jsTiles, null, 'TILE_BUDGET only when JS returned null');
    }
    if (expectedTileCount > 0) {
      assert.equal(r[BG_GEOMETRY_OFF.TILE_INDEX], i, 'tileIndex');
      assert.equal(r[BG_GEOMETRY_OFF.TILE_COUNT], expectedTileCount, 'tileCount');
      assertRect(
        r.slice(BG_GEOMETRY_OFF.TILE_RECT, BG_GEOMETRY_OFF.TILE_RECT + 4),
        [expectedTiles[i].x, expectedTiles[i].y, expectedTiles[i].w, expectedTiles[i].h],
        `tile ${i}`,
      );
    } else {
      assert.equal(r[BG_GEOMETRY_OFF.TILE_INDEX], 0, 'tileIndex');
      assert.equal(r[BG_GEOMETRY_OFF.TILE_COUNT], 0, 'tileCount');
      assertRect(r.slice(BG_GEOMETRY_OFF.TILE_RECT, BG_GEOMETRY_OFF.TILE_RECT + 4), [0, 0, 0, 0], 'tile');
    }
    const area = r.slice(BG_GEOMETRY_OFF.AREA_RECT, BG_GEOMETRY_OFF.AREA_RECT + 4);
    const image = r.slice(BG_GEOMETRY_OFF.IMAGE_RECT, BG_GEOMETRY_OFF.IMAGE_RECT + 4);
    if (jsImg === null) {
      assertRect(area, [0, 0, 0, 0], 'area (null image geometry)');
      assertRect(image, [0, 0, 0, 0], 'image (null image geometry)');
    } else {
      assertRect(area, [jsImg.area.x, jsImg.area.y, jsImg.area.w, jsImg.area.h], 'area');
      assertRect(
        image,
        [jsImg.imageRect.x, jsImg.imageRect.y, jsImg.imageRect.w, jsImg.imageRect.h],
        'image',
      );
    }
  }
  freeHandle(kernel, result);
  return { rows, jsTiles, jsImg };
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

test('abi-v10: unified core export surface 324 functions / 325 exports (101 air_render_*) and geometry stride 24', () => {
  const kernel = abiV10Kernel();
  assert.equal(kernel.exports.length, 325, 'total exports');
  assert.equal(kernel.exports.filter((e) => e.kind === 'function').length, 324, 'function exports');
  assert.equal(kernel.imports.length, 0, 'imports');
  const names = kernel.exports.map((e) => e.name);
  const funcExports = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(funcExports.filter((n) => n.startsWith('air_render_')).length, 101, 'air_render_ function exports');
  assert.equal(kernel.exports.filter((e) => e.kind === 'memory').length, 1, 'memory exports');
  assert.ok(kernel.exports.some((e) => e.kind === 'memory' && e.name === 'memory'), 'memory export named memory');
  assert.equal(kernel.exports.filter((e) => e.kind === 'global').length, 0, 'global exports');
  for (const required of [
    'air_render_bg_geometry_count',
    'air_render_bg_geometry_ptr',
    'air_render_bg_geometry_stride_floats',
  ]) {
    assert.ok(names.includes(required), `missing export ${required}`);
  }
  assert.equal(kernel.wasm.air_render_abi_version(), 3);
  assert.equal(kernel.wasm.air_render_bg_geometry_stride_floats(), 24);
  // Existing table strides stay untouched.
  assert.equal(kernel.wasm.air_render_item_stride_floats(), 72);
  assert.equal(kernel.wasm.air_render_instance_stride_floats(), 44);
  assert.equal(kernel.wasm.air_render_batch_stride_u32(), 8);
  assert.equal(kernel.wasm.air_render_bg_layer_info_stride_floats(), 12);
  assert.equal(kernel.wasm.air_render_filter_matrix_stride_floats(), 20);
  // Invalid handle probes fail closed.
  assert.equal(kernel.wasm.air_render_bg_geometry_count(0), 0);
  assert.equal(kernel.wasm.air_render_bg_geometry_count(999), 0);
  assert.equal(kernel.wasm.air_render_bg_geometry_ptr(0), 0);
  assert.equal(kernel.wasm.air_render_bg_geometry_ptr(999), 0);
});

// ---------------------------------------------------------------------------
// 2. Geometry parity vs JS resolveLayerTileRects / resolveLayerImageGeometry
// ---------------------------------------------------------------------------

test('abi-v10 parity: default geometry keeps legacy full-box paint', () => {
  // No border insets: area = box = clip area, one full-box tile -> JS null
  // (KeepLegacy). With border insets the padding-box is the positioning area
  // and the single tile is emitted with the padding-box rect.
  runCase({ layer: ust1Layer() });
  runCase({
    border: [4, 6, 8, 10],
    layer: ust1Layer(),
  });
});

test('abi-v10 parity: explicit size / position / repeat tile matrix', () => {
  const cases = [
    {
      label: '40x30 no-repeat 20% 10%',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 40),
        sizeY: len(1, 30),
        positionX: lengthAxis(2, 20),
        positionY: lengthAxis(2, 10),
        repeatX: BG_REPEAT.noRepeat,
        repeatY: BG_REPEAT.noRepeat,
      }),
    },
    {
      label: '40x30 repeat both',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 40),
        sizeY: len(1, 30),
        repeatX: BG_REPEAT.repeat,
        repeatY: BG_REPEAT.repeat,
      }),
    },
    {
      label: 'space x / round y',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 30),
        sizeY: len(1, 25),
        repeatX: BG_REPEAT.space,
        repeatY: BG_REPEAT.round,
      }),
    },
    {
      label: 'right bottom keywords',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 40),
        sizeY: len(1, 30),
        positionX: keywordAxis(2),
        positionY: keywordAxis(4),
        repeatX: BG_REPEAT.noRepeat,
        repeatY: BG_REPEAT.noRepeat,
      }),
    },
    {
      label: 'center center + edge offsets',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 40),
        sizeY: len(1, 30),
        positionX: edgeAxis(2, 1, 10),
        positionY: edgeAxis(4, 1, 5),
        repeatX: BG_REPEAT.noRepeat,
        repeatY: BG_REPEAT.noRepeat,
      }),
    },
    {
      label: 'border-box origin + content-box clip',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 40),
        sizeY: len(1, 30),
        origin: BG_ORIGIN.borderBox,
        clip: BG_CLIP.contentBox,
        repeatX: BG_REPEAT.repeat,
        repeatY: BG_REPEAT.repeat,
      }),
    },
    {
      label: 'padding-box origin + text clip',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 40),
        sizeY: len(1, 30),
        origin: BG_ORIGIN.paddingBox,
        clip: BG_CLIP.text,
        repeatX: BG_REPEAT.noRepeat,
        repeatY: BG_REPEAT.noRepeat,
      }),
    },
    {
      label: 'empty explicit size',
      layer: ust1Layer({
        sizeKind: BG_SIZE_KIND.explicit,
        sizeX: len(1, 0),
        sizeY: len(1, 30),
        origin: BG_ORIGIN.borderBox,
      }),
    },
  ];
  for (const c of cases) {
    runCase({
      border: [4, 6, 8, 10],
      padding: [1, 2, 3, 4],
      layer: c.layer,
    });
  }
});

test('abi-v10 parity: cover / contain natural size and unit context', () => {
  // Gradient layer (no natural) cover -> area size.
  runCase({
    layer: ust1Layer({ sizeKind: BG_SIZE_KIND.cover, repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat }),
  });
  // Image layer (kind 3) with natural 200x100 -> contain 100x50 in 100x80 area
  // with border-box origin; cover scales to 160x80 and clips to full box.
  const imageLayer = (sizeKind) => ust1Layer({
    kind: 3,
    gradientRef: 0,
    imageRef: 1,
    sizeKind,
    origin: BG_ORIGIN.borderBox,
    repeatX: BG_REPEAT.noRepeat,
    repeatY: BG_REPEAT.noRepeat,
  });
  runCase({
    natural: { width: 200, height: 100 },
    layer: imageLayer(BG_SIZE_KIND.contain),
  });
  runCase({
    natural: { width: 200, height: 100 },
    layer: imageLayer(BG_SIZE_KIND.cover),
  });
  // Units: em / rem / vw / vh / ch / linear (calc 50% + 5px) for size and a
  // percentage position.
  const unitLayers = [
    ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit, sizeX: len(3, 2), sizeY: len(1, 30),
      repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat,
    }),
    ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit, sizeX: len(4, 1), sizeY: len(1, 30),
      repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat,
    }),
    ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit, sizeX: len(5, 10), sizeY: len(1, 30),
      repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat,
    }),
    ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit, sizeX: len(6, 10), sizeY: len(1, 30),
      repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat,
    }),
    ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit, sizeX: len(9, 2), sizeY: len(1, 30),
      repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat,
    }),
    ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit, sizeX: len(8, 50, 5), sizeY: len(1, 30),
      repeatX: BG_REPEAT.noRepeat, repeatY: BG_REPEAT.noRepeat,
    }),
  ];
  for (const layer of unitLayers) {
    runCase({
      rect: [0, 0, 200, 200],
      fontSize: 20,
      rootFontSize: 32,
      viewport: { width: 300, height: 200 },
      layer,
    });
  }
});

test('abi-v10: tiled repeat emits one row per tile and clip-text flag', () => {
  const { rows } = runCase({
    rect: [0, 0, 100, 80],
    layer: ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit,
      sizeX: len(1, 40),
      sizeY: len(1, 40),
      repeatX: BG_REPEAT.repeat,
      repeatY: BG_REPEAT.repeat,
      origin: BG_ORIGIN.borderBox,
      clip: BG_CLIP.text,
    }),
  });
  assert.equal(rows.length, 6, '3 x intervals * 2 y intervals');
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(rows[i][BG_GEOMETRY_OFF.TILE_INDEX], i);
    assert.equal(rows[i][BG_GEOMETRY_OFF.TILE_COUNT], 6);
    assert.equal(rows[i][BG_GEOMETRY_OFF.FLAGS], BG_GEOMETRY_FLAG.CLIP_TEXT);
  }
});

test('abi-v10: tile-budget exceeded emits keep-legacy + budget summary row', () => {
  const { rows } = runCase({
    rect: [0, 0, 4000, 4000],
    layer: ust1Layer({
      sizeKind: BG_SIZE_KIND.explicit,
      sizeX: len(1, 1),
      sizeY: len(1, 1),
      repeatX: BG_REPEAT.repeat,
      repeatY: BG_REPEAT.repeat,
      origin: BG_ORIGIN.borderBox,
    }),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0][BG_GEOMETRY_OFF.TILE_COUNT], 0);
  assert.equal(
    rows[0][BG_GEOMETRY_OFF.FLAGS],
    BG_GEOMETRY_FLAG.KEEP_LEGACY | BG_GEOMETRY_FLAG.TILE_BUDGET,
  );
});

// ---------------------------------------------------------------------------
// 3. Fail-closed padding unit / hidden / failed build
// ---------------------------------------------------------------------------

test('abi-v10: non-px padding fails closed with feature 30', () => {
  const kernel = abiV10Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({ nodeId: 41, rect: [0, 0, 100, 80], style: { bgLayersRef: 0 } });
  const scene = b.buildJsScene();
  scene.tables.styles[114] = 1;
  scene.tables.styles[27] = 2; // padding-top unit = percent
  // Encode 5.0 as f32 bits in word 28.
  const f32 = new Float32Array([5]);
  scene.tables.styles[28] = new Uint32Array(f32.buffer)[0];
  const doc = baseDoc();
  doc.tables.gradients = [linearRow()];
  doc.tables.backgroundLayers = [{ layers: [ust1Layer()] }];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
    context: { rootFontSize: 16, maxGradientRepeatTiles: 512 },
  });
  assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(result.unsupportedFeature, 30);
  assert.equal(result.unsupportedNode, 41);
  assert.equal(result.bgGeometryCount, 0);
  freeHandle(kernel, result);
});

test('abi-v10: hidden node and plain node emit no rows; failed build clears table', () => {
  const kernel = abiV10Kernel();
  // Hidden element (visibility word 87 = 1) resolves no backgroundLayers.
  const bHidden = new SceneBuilder({ width: 300, height: 200 });
  bHidden.addElement({
    nodeId: 41,
    rect: [0, 0, 100, 80],
    style: { bgLayersRef: 0, visibility: 'hidden' },
  });
  const hiddenScene = bHidden.buildJsScene();
  hiddenScene.tables.styles[114] = 1;
  const doc = baseDoc();
  doc.tables.gradients = [linearRow()];
  doc.tables.backgroundLayers = [{ layers: [ust1Layer()] }];
  const hiddenResult = runKernelTables(kernel, hiddenScene.viewport, hiddenScene.tables, {
    ust1Words: encodeDoc(doc),
    context: { rootFontSize: 16, maxGradientRepeatTiles: 512 },
  });
  assert.equal(hiddenResult.status, STATUS_OK, readProtocolError(kernel, hiddenResult.handle));
  assert.equal(hiddenResult.bgGeometryCount, 0);
  freeHandle(kernel, hiddenResult);

  // Plain node without word 114 -> no rows.
  const bPlain = new SceneBuilder({ width: 300, height: 200 });
  bPlain.addElement({ nodeId: 41, rect: [0, 0, 100, 80], style: {} });
  const plainScene = bPlain.buildJsScene();
  const plainResult = runKernelTables(kernel, plainScene.viewport, plainScene.tables, {});
  assert.equal(plainResult.status, STATUS_OK);
  assert.equal(plainResult.bgGeometryCount, 0);
  freeHandle(kernel, plainResult);

  // Successful build then NaN viewport -> protocol error clears the table.
  const bOk = new SceneBuilder({ width: 300, height: 200 });
  bOk.addElement({ nodeId: 41, rect: [0, 0, 100, 80], style: { bgLayersRef: 0 } });
  const okScene = bOk.buildJsScene();
  okScene.tables.styles[114] = 1;
  const okResult = runKernelTables(kernel, okScene.viewport, okScene.tables, {
    ust1Words: encodeDoc(doc),
    context: { rootFontSize: 16, maxGradientRepeatTiles: 512 },
  });
  assert.equal(okResult.status, STATUS_OK);
  assert.equal(okResult.bgGeometryCount, 1);
  assert.equal(kernel.wasm.air_render_set_viewport(okResult.handle, NaN, 200, 1, 0, 0), STATUS_OK);
  assert.notEqual(kernel.wasm.air_render_build(okResult.handle), STATUS_OK);
  assert.equal(kernel.wasm.air_render_bg_geometry_count(okResult.handle), 0);
  freeHandle(kernel, okResult);
});
