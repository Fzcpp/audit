// M262 S2a: mirrors + item extras + text-shadow halo/stroke contract tests.
//
// Proves the documented S2a adapter mapping against the live JS oracle:
//   - boxes / textRuns / backdropBlurs / filters / texturePages mirrors
//     reconstructed from kernel items (+ staged runs) match `buildRenderPlan`;
//   - textShadow layers reattach from `air_render_text_shadow_*` (8 f32 rows)
//     and the reattached glyph items expand through the JS pack path
//     (`expandShadowSpecs` / `writeInstanceWithTextShadow`) to the same
//     instance buffer as the JS oracle;
//   - glyph strokes split into the hollow stroke copy + fill exactly like the
//     JS expansion;
//   - clip shapes reattach from the clip table (own element/pseudo/text shape
//     and tree-inherited ancestor shape), with byte-identical clip table +
//     instance buffers vs `packRenderPlan`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  expandShadowSpecs,
  writeInstanceWithTextShadow,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  REPO_ROOT,
  STYLE_STRIDE_U32,
  SceneBuilder,
  assertGradTableParity,
  assertParity,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  f32Bits,
  fround,
  loadKernel,
  projectJsBatch,
  projectJsItem,
  projectJsItemMatrix,
  runKernelTables,
} from './helpers.mjs';

const ABI_V2_WASM_PATH = process.env.AUDIT_RENDER_ABI_V2_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v2', 'audit_render_plan_kernel.wasm');
const ABI_V2_SKIP = existsSync(ABI_V2_WASM_PATH)
  ? false
  : `abi-v2 wasm not built at ${ABI_V2_WASM_PATH} (cargo build --offline --release --target wasm32-unknown-unknown --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v2/audit_render_plan_kernel.wasm)`;

function abiV2Test(name, fn) {
  test(name, { skip: ABI_V2_SKIP }, fn);
}

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;
const CLIP_PATH_FLAG = 128;
const TEXT_SHADOW_STRIDE_FLOATS = 8;
const INSTANCE_OFF_AUX_HANDLE = 22;
const INSTANCE_OFF_FLAGS = 23;
const ROLE_NAME = Object.freeze({
  1: 'background',
  2: 'border',
  3: 'glyph',
  4: 'gradient',
  5: 'shadow',
  6: 'backdrop-blur',
  7: 'filter',
  8: 'pseudo-content',
});
const PSEUDO_NAME = Object.freeze({ 0: null, 1: '::before', 2: '::after' });

let abiV2Promise = null;
function abiV2Kernel() {
  if (!abiV2Promise) {
    const bytes = readFileSync(ABI_V2_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    abiV2Promise = { bytes, module, wasm: new WebAssembly.Instance(module, {}).exports };
  }
  return abiV2Promise;
}

const featureOffPromise = loadKernel();

// ---------------------------------------------------------------------------
// UST1 fixture helpers (clip shapes, shadows, filters)
// ---------------------------------------------------------------------------

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const lenAxis = (unit, value) => ({ kind: 1, keyword: 0, unit, value, pxTerm: 0 });
const percentAxis = (value) => ({ kind: 2, keyword: 0, unit: 2, value, pxTerm: 0 });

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

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

const encodeDoc = (doc) => bytesToWords(encodeUst1(doc));

function clipShapeRow(overrides) {
  return {
    kind: 1,
    fillRule: 2,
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
    refBoxW: 1,
    refBoxH: 1,
    ...overrides,
  };
}

function clipPolygonRow(refBox, pointsPx, fillRule = 2) {
  return clipShapeRow({
    kind: 1,
    fillRule,
    points: pointsPx.map(([x, y]) => ({ x: len(1, x), y: len(1, y) })),
    refBoxX: refBox[0],
    refBoxY: refBox[1],
    refBoxW: refBox[2],
    refBoxH: refBox[3],
  });
}

function clipInsetRow(refBox, insetsPx) {
  return clipShapeRow({
    kind: 2,
    fillRule: 0,
    insetTop: len(1, insetsPx[0]),
    insetRight: len(1, insetsPx[1]),
    insetBottom: len(1, insetsPx[2]),
    insetLeft: len(1, insetsPx[3]),
    refBoxX: refBox[0],
    refBoxY: refBox[1],
    refBoxW: refBox[2],
    refBoxH: refBox[3],
  });
}

function clipCircleRow(refBox, radiusPx) {
  return clipShapeRow({
    kind: 3,
    fillRule: 0,
    radius: lenAxis(1, radiusPx),
    positionX: percentAxis(50),
    positionY: percentAxis(50),
    refBoxX: refBox[0],
    refBoxY: refBox[1],
    refBoxW: refBox[2],
    refBoxH: refBox[3],
  });
}

function filterStep(overrides) {
  return {
    kind: 1,
    value: 0,
    resourceId: 0,
    shadowRef: 0,
    offsetX: 0,
    offsetY: 0,
    blur: 0,
    color: [0, 0, 0, 1],
    ...overrides,
  };
}

function shadowRow(layers, { target = 1, boxLayers = 0, textLayers = 0 } = {}) {
  return {
    target,
    boxLayers,
    textLayers,
    layers: layers.map((layer) => ({
      offsetX: layer.x,
      offsetY: layer.y,
      blur: layer.blur,
      spread: layer.spread ?? 0,
      color: layer.color,
      inset: layer.inset === true,
    })),
  };
}

function styleWord(scene, styleRowIndex, word, value) {
  scene.tables.styles[styleRowIndex * STYLE_STRIDE_U32 + word] = value;
}

function runScene(kernel, scene, doc, options = {}) {
  return runKernelTables(kernel, scene.viewport, scene.tables, {
    ...(doc ? { ust1Words: encodeDoc(doc) } : {}),
    ...options,
  });
}

function readProtocolError(kernel, handle) {
  const length = kernel.wasm.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, length));
}

// ---------------------------------------------------------------------------
// S2a adapter mapping reconstruction (documented contract implementation)
// ---------------------------------------------------------------------------

function roundDeep(value) {
  if (Array.isArray(value)) return value.map(roundDeep);
  if (typeof value === 'number') return Number.isFinite(value) ? Math.fround(value) : value;
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = roundDeep(value[key]);
    return out;
  }
  return value;
}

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

/**
 * S2a mapping step 1: decode kernel items into plan-like items and reattach
 * the item extras the kernel carries in side tables:
 *  - matrix (6) + origin px from the item matrix table;
 *  - `textShadow` layers grouped from the text-shadow table rows
 *    (`[itemIndex, x, y, blur, r, g, b, a]`, authored layer order);
 *  - `resolvedClipPath` decoded from the clip table row addressed by
 *    `auxHandle` whenever item flags bit 7 (CLIP_PATH) is set.
 */
function planLikeFromKernel(result) {
  const items = decodeItemRows(result.items);
  const matrices = decodeItemMatrixRows(result.itemMatrices);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const matrixInfo = matrices[i];
    item.matrix = matrixInfo ? matrixInfo.matrix.slice() : [1, 0, 0, 1, 0, 0];
    if (matrixInfo && (matrixInfo.origin[0] !== 0 || matrixInfo.origin[1] !== 0)) {
      item.originPx = matrixInfo.origin.slice();
    }
    if ((item.flags & CLIP_PATH_FLAG) !== 0 && result.clipTable) {
      const shape = decodeClipShapeFromTable(result.clipTable, Math.round(item.auxHandle));
      if (shape) item.resolvedClipPath = shape;
    }
  }
  const textShadowCount = Math.floor((result.textShadows?.length ?? 0) / TEXT_SHADOW_STRIDE_FLOATS);
  for (let i = 0; i < textShadowCount; i += 1) {
    const base = i * TEXT_SHADOW_STRIDE_FLOATS;
    const itemIndex = Math.round(result.textShadows[base]);
    const item = items[itemIndex];
    if (!item) continue;
    const layer = {
      x: result.textShadows[base + 1],
      y: result.textShadows[base + 2],
      blur: result.textShadows[base + 3],
      color: [
        result.textShadows[base + 4],
        result.textShadows[base + 5],
        result.textShadows[base + 6],
        result.textShadows[base + 7],
      ],
    };
    if (Array.isArray(item.textShadow)) item.textShadow.push(layer);
    else item.textShadow = [layer];
  }
  return items;
}

function pseudoContentMap(builder) {
  const map = new Map();
  for (const rec of builder.nodes) {
    if (rec.kind === 2) map.set(`${rec.nodeId}:${rec.pseudo}`, rec.textContent ?? '');
  }
  return map;
}

/**
 * S2a mapping step 2: boxes mirror = BOX items whose role is background (1),
 * border (2) or pseudo-content placeholder (8). Gradient / shadow / composite
 * items are excluded (JS pushes only those roles into `boxes`).
 */
function reconstructBoxes(items, contentMap = new Map()) {
  const out = [];
  items.forEach((item, itemIndex) => {
    if (item.kind !== 1) return;
    if (item.role !== 1 && item.role !== 2 && item.role !== 8) return;
    const row = {
      nodeId: item.nodeId,
      itemIndex,
      role: ROLE_NAME[item.role],
      rect: item.rect.slice(),
      radius: item.radius.slice(),
    };
    if (item.radiusY) row.radiusY = item.radiusY.slice();
    row.color = item.color.slice();
    row.borderColor = item.borderColor.slice();
    row.borderWidth = item.borderWidth;
    const pseudo = PSEUDO_NAME[item.pseudo || 0];
    if (pseudo) row.pseudo = pseudo;
    if (item.placeholder === 1) {
      row.text = contentMap.get(`${item.nodeId}:${pseudo}`) ?? '';
      row.placeholder = true;
    }
    out.push(row);
  });
  return out;
}

/**
 * S2a mapping step 3: backdropBlurs / filters mirrors. Filter fields for the
 * supported subset (blur + exact-identity steps): filterAlpha/alpha = 1,
 * supported = true, needsOffscreenPass = blur > 0; backdrop carries the
 * resolved clip shape decoded from the clip table like JS `backdropMirror`.
 */
function reconstructBackdropBlurs(items) {
  const out = [];
  items.forEach((item, itemIndex) => {
    if (item.kind !== 8) return;
    const row = {
      nodeId: item.nodeId,
      itemIndex,
      bounds: item.rect.slice(),
      rect: item.rect.slice(),
      radius: item.radius.slice(),
      blur: item.extra[0],
      opacity: item.opacity,
    };
    if (item.radiusY) row.radiusY = item.radiusY.slice();
    const pseudo = PSEUDO_NAME[item.pseudo || 0];
    if (pseudo) row.pseudo = pseudo;
    if (item.resolvedClipPath) row.resolvedClipPath = item.resolvedClipPath;
    out.push(row);
  });
  return out;
}

function reconstructFilters(items) {
  const out = [];
  items.forEach((item, itemIndex) => {
    if (item.kind !== 9 || item.role !== 7) return;
    const blur = item.extra[0];
    const row = {
      nodeId: item.nodeId,
      itemIndex,
      bounds: item.rect.slice(),
      rect: item.rect.slice(),
      radius: item.radius.slice(),
      blur,
      opacity: item.opacity,
      filterAlpha: 1,
      alpha: 1,
      supported: true,
      needsOffscreenPass: blur > 0,
    };
    if (item.radiusY) row.radiusY = item.radiusY.slice();
    const pseudo = PSEUDO_NAME[item.pseudo || 0];
    if (pseudo) row.pseudo = pseudo;
    out.push(row);
  });
  return out;
}

/**
 * S2a mapping step 4: textRuns mirror from staged runs + the kernel GLYPH item
 * stream. Kernel emission order contract: GLYPH items for a node are a
 * subsequence of its staged run/glyph rows in run-chain order, glyph-row
 * order, skipping invalid/culled glyphs; every emitted item rect equals the
 * glyph screen rect. `instanceIndex` = first painted glyph item index;
 * `text` / `glyphCount` / `source` come from the staged rows (adapter-owned).
 */
function reconstructTextRuns(builder, scene, items) {
  const { scrollX, scrollY } = scene.viewport;
  const nodesByKey = new Map();
  for (const rec of builder.nodes) {
    if (rec.kind !== 1 && rec.kind !== 2) continue;
    if (!rec.jsRun || !Array.isArray(rec.jsRun.runs)) continue;
    const pseudoCode = rec.kind === 2 ? (rec.pseudo === '::after' ? 2 : 1) : 0;
    const key = `${rec.nodeId}:${pseudoCode}`;
    if (nodesByKey.has(key)) continue;
    const runs = rec.jsRun.runs.map((run) => {
      const r = run.rect;
      const screen = r ? [r[0] - scrollX, r[1] - scrollY, r[2], r[3]] : null;
      const glyphs = (run.glyphs ?? [])
        .filter((g) => g.rect && g.rect.every(Number.isFinite) && g.rect[2] > 0 && g.rect[3] > 0)
        .map((g) => [g.rect[0] - scrollX, g.rect[1] - scrollY, g.rect[2], g.rect[3]]);
      return { run, screen, glyphs, firstIndex: -1 };
    });
    const glyphFlat = [];
    runs.forEach((runInfo, runIdx) => {
      for (const screen of runInfo.glyphs) glyphFlat.push({ screen, runIdx });
    });
    nodesByKey.set(key, { rec, runs, glyphFlat, cursor: 0 });
  }
  items.forEach((item, itemIndex) => {
    if (item.kind !== 5) return;
    const key = `${item.nodeId}:${item.pseudo || 0}`;
    const info = nodesByKey.get(key);
    if (!info) return;
    const matches = (screen) => (
      Math.fround(screen[0]) === Math.fround(item.rect[0])
      && Math.fround(screen[1]) === Math.fround(item.rect[1])
      && Math.fround(screen[2]) === Math.fround(item.rect[2])
      && Math.fround(screen[3]) === Math.fround(item.rect[3])
    );
    while (info.cursor < info.glyphFlat.length && !matches(info.glyphFlat[info.cursor].screen)) {
      info.cursor += 1;
    }
    if (info.cursor >= info.glyphFlat.length) return;
    const matched = info.glyphFlat[info.cursor];
    info.cursor += 1;
    const runInfo = info.runs[matched.runIdx];
    if (runInfo.firstIndex < 0) runInfo.firstIndex = itemIndex;
  });
  const rows = [];
  for (const info of nodesByKey.values()) {
    for (const runInfo of info.runs) {
      if (runInfo.firstIndex < 0) continue;
      const row = {
        text: runInfo.run.text,
        rect: runInfo.screen,
        glyphCount: (runInfo.run.glyphs ?? []).length,
        source: 'air',
        instanceIndex: runInfo.firstIndex,
      };
      if (info.rec.kind === 2) {
        row.nodeId = info.rec.nodeId;
        row.pseudo = info.rec.pseudo;
      }
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.instanceIndex - b.instanceIndex);
  return rows;
}

function reconstructTexturePages(items) {
  const pages = new Set();
  for (const item of items) {
    pages.add(Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
  }
  return [...pages].sort((a, b) => a - b);
}

function jsTextShadowRows(plan) {
  const rows = [];
  plan.items.forEach((item, itemIndex) => {
    if (!Array.isArray(item.textShadow)) return;
    for (const layer of item.textShadow) {
      rows.push(itemIndex, layer.x, layer.y, layer.blur, layer.color[0], layer.color[1], layer.color[2], layer.color[3]);
    }
  });
  return rows.map((v) => {
    const f = Math.fround(v);
    return f === 0 ? 0 : f;
  });
}

/**
 * Halo / stroke expansion through the JS pack path: `expandShadowSpecs` over
 * each plan-like item then `writeInstanceWithTextShadow` into a fresh buffer
 * (no builders; fixtures carry no gradients/clip tables). Mirrors the
 * renderer `_repackLegacyPlanItems` writer.
 */
function expandAndPack(items) {
  const expansions = items.map((item) => expandShadowSpecs(item));
  let total = 0;
  for (const expansion of expansions) total += expansion.length;
  const buffer = new Float32Array(total * INSTANCE_STRIDE_FLOATS);
  let index = 0;
  for (const expansion of expansions) {
    for (const spec of expansion) {
      writeInstanceWithTextShadow(buffer, index, spec, undefined, undefined, undefined);
      index += 1;
    }
  }
  return { buffer, instanceCount: total };
}

function f32Bytes(view) {
  return Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
}

function compareExpandedBuffers(actual, expected, label, { allowUlp = false } = {}) {
  assert.equal(actual.instanceCount, expected.instanceCount, `${label}: expanded instance count`);
  if (!allowUlp) {
    assert.deepEqual(f32Bytes(actual.buffer), f32Bytes(expected.buffer), `${label}: expanded instance bytes`);
    return;
  }
  let maxDiff = 0;
  for (let i = 0; i < actual.buffer.length; i += 1) {
    const diff = Math.abs(actual.buffer[i] - expected.buffer[i]);
    if (diff > maxDiff) maxDiff = diff;
  }
  assert.ok(maxDiff < 1e-8, `${label}: expanded instance f32 precision drift ${maxDiff}`);
}

function buildOraclePlan(scene, extra = {}) {
  return buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    sideTables: scene.sideTables,
    viewport: scene.viewport,
    ...(scene.pseudoElements ? { pseudoElements: scene.pseudoElements } : {}),
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Feature-off (committed dist): boxes + textRuns mirrors, glyph strokes
// ---------------------------------------------------------------------------

test('mirrors: feature-off boxes + textRuns reconstruction and glyph stroke item parity vs JS oracle', async () => {
  const kernel = await featureOffPromise;
  const b = new SceneBuilder({ width: 320, height: 200, dpr: 2, scrollX: 4, scrollY: 6 });
  const gradientHandle = b.addGradient({
    kind: 'linear',
    angle: 90,
    stops: [
      { offset: 0, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ],
  });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 300, 180],
    style: {
      overflow: 'hidden',
      bgColor: [0.1, 0.1, 0.1, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [1, 1, 1, 1],
      radius: [5, 5, 5, 5],
    },
  });
  b.addElement({
    nodeId: 4,
    parent: root,
    rect: [10, 10, 120, 40],
    style: {
      gradRef: gradientHandle,
      borderWidths: [1, 1, 1, 1],
      borderStyle: 'solid',
      borderColor: [1, 1, 1, 1],
    },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    shareParentStyle: true,
    rect: [5, 5, 100, 50],
    runs: [
      {
        text: 'Hi',
        rect: [5, 5, 100, 20],
        glyphs: [
          { rect: [5, 5, 20, 20], uvs: [0, 0, 0.5, 1] },
          { rect: [400, 5, 20, 20], uvs: [0.5, 0, 1, 1] },
        ],
      },
      {
        text: 'Ok',
        rect: [5, 30, 60, 20],
        glyphs: [
          {
            rect: [5, 30, 20, 20],
            uvs: [0, 0, 0.25, 1],
            stroke: { width: 1.5, color: [1, 0, 0, 1] },
          },
          {
            rect: [25, 30, 20, 20],
            uvs: [0.25, 0, 0.5, 1],
            color: [0, 1, 0, 0],
            stroke: { width: 2, color: [0, 0, 1, 1] },
          },
        ],
      },
    ],
  });
  b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::after',
    rect: [200, 100, 60, 30],
    content: 'lbl',
    style: { bgColor: [0.2, 0.3, 0.4, 1], color: [1, 1, 1, 1] },
  });
  const scene = b.buildJsScene();
  const result = runScene(kernel, scene, null);
  assert.equal(result.status, STATUS_OK);
  const { plan } = assertParity(scene, result, 'boxes+textRuns');
  const items = planLikeFromKernel(result);

  // boxes mirror: background/border/placeholder BOX items only.
  const boxes = reconstructBoxes(items, pseudoContentMap(b));
  assert.deepEqual(boxes, roundDeep(plan.boxes), 'boxes mirror parity');
  assert.ok(boxes.some((row) => row.role === 'background'));
  assert.ok(boxes.some((row) => row.role === 'border'));
  assert.ok(boxes.some((row) => row.role === 'pseudo-content' && row.placeholder === true && row.text === 'lbl' && row.pseudo === '::after'));
  assert.ok(!boxes.some((row) => row.role === 'gradient' || row.role === 'shadow'), 'gradient/shadow items stay out of boxes');

  // textRuns mirror: first painted glyph instance index, run rect, glyphCount,
  // nodeId/pseudo only on pseudo content runs (JS shape).
  const textRuns = reconstructTextRuns(b, scene, items);
  assert.deepEqual(roundDeep(textRuns), roundDeep(plan.textRuns), 'textRuns mirror parity');
  assert.equal(textRuns.length, 2, 'two painted runs');

  // Glyph strokes are carried in item words 56..61 and packed with the
  // GLYPH_STROKE flag / aExtra / aBorderColor slot exactly like JS pack.
  const strokeRows = decodeItemRows(result.items).filter((row) => row.textStroke);
  assert.equal(strokeRows.length, 2);
  assert.deepEqual(strokeRows[0].textStroke, { width: 1.5, color: [1, 0, 0, 1] });
  assert.deepEqual(strokeRows[1].textStroke, { width: 2, color: [0, 0, 1, 1] });
  assert.equal(strokeRows[1].color[3], 0, 'hollow fill keeps stroke payload');

  assert.deepEqual(reconstructTexturePages(items), plan.texturePages, 'texturePages parity');
  kernel.wasm.air_render_session_free(result.handle);
});

test('mirrors: feature-off glyph stroke expansion matches JS expandShadowSpecs oracle', async () => {
  const kernel = await featureOffPromise;
  const b = new SceneBuilder({ width: 300, height: 160 });
  const root = b.addElement({ nodeId: 20, rect: [0, 0, 200, 100], style: { bgColor: [0.1, 0.1, 0.1, 1] } });
  b.addText({
    nodeId: 21,
    parent: root,
    style: { color: [0.2, 0.3, 0.4, 1] },
    rect: [10, 10, 160, 30],
    runs: [{
      text: 'Strokes',
      rect: [10, 10, 160, 30],
      glyphs: [
        // visible fill + stroke -> [hollow stroke copy, fill]
        { rect: [10, 10, 20, 20], uvs: [0, 0, 0.25, 1], stroke: { width: 2, color: [1, 0, 0, 1] } },
        // partial fill + stroke -> splits as well
        { rect: [30, 10, 20, 20], uvs: [0.25, 0, 0.5, 1], color: [0, 1, 0, 0.5], stroke: { width: 1.5, color: [0, 0, 1, 1] } },
        // hollow fill + stroke -> single stroked instance (shader band only)
        { rect: [50, 10, 20, 20], uvs: [0.5, 0, 0.75, 1], color: [1, 1, 1, 0], stroke: { width: 3, color: [1, 0, 1, 1] } },
        // plain glyph -> identity element
        { rect: [70, 10, 20, 20], uvs: [0.75, 0, 1, 1] },
      ],
    }],
  });
  const scene = b.buildJsScene();
  const result = runScene(kernel, scene, null);
  assert.equal(result.status, STATUS_OK);
  const { plan } = assertParity(scene, result, 'glyph stroke expansion');
  const kernelItems = planLikeFromKernel(result);

  const jsPack = expandAndPack(plan.items);
  const kernelPack = expandAndPack(kernelItems);
  assert.equal(jsPack.instanceCount, 7, 'box + 2 + 2 + 1 + 1 expanded instances');
  compareExpandedBuffers(kernelPack, jsPack, 'glyph stroke expansion');
  kernel.wasm.air_render_session_free(result.handle);
});

test('mirrors: feature-off shadow and clip side refs keep fail-closed feature codes', async () => {
  const kernel = await featureOffPromise;
  for (const [word, feature] of [[109, 2], [111, 4]]) {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 30, rect: [10, 10, 80, 40], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
    const scene = b.buildJsScene();
    styleWord(scene, 0, word, 1);
    const result = runScene(kernel, scene, null);
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE, `word ${word} feature status`);
    assert.equal(result.unsupportedFeature, feature, `word ${word} feature code`);
    assert.equal(result.itemCount, 0, `word ${word} clears outputs`);
    kernel.wasm.air_render_session_free(result.handle);
  }
});

// ---------------------------------------------------------------------------
// abi-v2: text-shadow reattachment + halo expansion parity
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 mirrors: text-shadow target 2/3 reattachment + halo expansion parity vs JS pack', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 400, height: 220 });
  const textLayerA = { x: 1, y: 2, blur: 0, color: [0, 0, 0, 1] };
  const textLayerB = { x: 0, y: 1, blur: 2, color: [1, 0.5, 0, 0.75] };
  const textLayerC = { x: -1, y: 3, blur: 12, color: [0.2, 0.4, 1, 0.5] };
  const boxLayer = { x: 2, y: 3, blur: 4, spread: 1, color: [0, 0, 1, 0.5] };
  const shadowHandle = b.addShadow([boxLayer]);
  // Parent 1: combined target 3 row (box + three text layers), opacity 1.
  const parent1 = b.addElement({
    nodeId: 40,
    rect: [0, 0, 140, 80],
    style: { bgColor: [0.2, 0.2, 0.2, 1], shadowRef: shadowHandle },
  });
  b.addText({
    nodeId: 41,
    parent: parent1,
    style: { textShadowRef: [textLayerA, textLayerB, textLayerC] },
    rect: [5, 5, 100, 25],
    runs: [{
      text: 'Halo',
      rect: [5, 5, 80, 25],
      glyphs: [
        { rect: [5, 5, 20, 20], uvs: [0, 0, 0.5, 1], stroke: { width: 2, color: [1, 0, 0, 1] } },
        { rect: [25, 5, 20, 20], uvs: [0.5, 0, 1, 1] },
      ],
    }],
  });
  // Parent 2: target 2 row + shared-style text child with opacity 0.8.
  const parent2 = b.addElement({
    nodeId: 42,
    parent: 0,
    rect: [160, 0, 140, 80],
    style: { bgColor: [0.3, 0.1, 0.1, 1], textShadowRef: [textLayerA, textLayerB] },
  });
  b.addText({
    nodeId: 43,
    parent: parent2,
    shareParentStyle: true,
    style: { opacity: 0.8 },
    rect: [165, 5, 80, 25],
    runs: [{
      text: 'T',
      rect: [165, 5, 20, 20],
      glyphs: [{ rect: [165, 5, 20, 20], uvs: [0, 0, 0.5, 1] }],
    }],
  });
  const scene = b.buildJsScene();
  // Parent 1 references the combined target 3 row; parent 2 + its text child
  // reference the target 2 row (1-based word 109 = handle + 1).
  scene.tables.styles[0 * STYLE_STRIDE_U32 + 109] = 1;
  scene.tables.styles[2 * STYLE_STRIDE_U32 + 109] = 2;
  scene.tables.styles[3 * STYLE_STRIDE_U32 + 109] = 2;
  const doc = baseDoc();
  doc.tables.shadows = [
    shadowRow([boxLayer, textLayerA, textLayerB, textLayerC], { target: 3, boxLayers: 1, textLayers: 3 }),
    shadowRow([textLayerA, textLayerB], { target: 2 }),
  ];
  const result = runScene(kernel, scene, doc);
  assert.equal(result.status, STATUS_OK, `status ${result.status} (${result.protocolError})`);
  const { plan } = assertParity(scene, result, 'text-shadow targets 2/3');

  // Reattachment: table rows are grouped by itemIndex in authored layer order
  // and carry [itemIndex, x, y, blur, r, g, b, a] with alpha scaled by the
  // glyph item opacity.
  assert.deepEqual(Array.from(result.textShadows), jsTextShadowRows(plan), 'text-shadow table parity');
  const kernelItems = planLikeFromKernel(result);
  const glyphItems = kernelItems.filter((item) => item.kind === 5);
  const jsGlyphItems = plan.items.filter((item) => item.kind === 5);
  assert.equal(glyphItems.length, jsGlyphItems.length);
  for (let i = 0; i < glyphItems.length; i += 1) {
    assert.deepEqual(
      glyphItems[i].textShadow ?? null,
      jsGlyphItems[i].textShadow ? roundDeep(jsGlyphItems[i].textShadow) : null,
      `glyph ${i} reattached textShadow layers`,
    );
  }

  // Halo expansion parity. Kernel-derived items match the JS oracle
  // byte-for-byte once reattached layer alpha is rounded to the table's f32
  // representation; against the unrounded JS plan the drift is bounded to
  // f32 alpha precision (< 1e-8).
  const jsF32Items = plan.items.map((item) => (
    Array.isArray(item.textShadow)
      ? {
        ...item,
        textShadow: item.textShadow.map((layer) => ({
          ...layer,
          color: [layer.color[0], layer.color[1], layer.color[2], Math.fround(layer.color[3])],
        })),
      }
      : item
  ));
  const jsF32Pack = expandAndPack(jsF32Items);
  const kernelPack = expandAndPack(kernelItems);
  compareExpandedBuffers(kernelPack, jsF32Pack, 'text-shadow halo expansion (f32 alpha)');
  const jsPack = expandAndPack(plan.items);
  compareExpandedBuffers(kernelPack, jsPack, 'text-shadow halo expansion vs unrounded oracle', { allowUlp: true });
  // taps per layer: blur 0 -> 1, blur 2 -> 24, blur 12 -> 24; 3 layers = 49
  // copies + fill for the two glyphs of parent 1, 2 layers (1 + 24 = 25) + 1
  // for parent 2 = 49 + 1 + 26 = 76 glyph-expanded instances plus box items
  // (parent1 outer shadow + bg, parent2 bg).
  assert.ok(kernelPack.instanceCount > plan.items.length, 'halo taps expand glyph items');
  kernel.wasm.air_render_session_free(result.handle);
});

abiV2Test('abi-v2 mirrors: text-shadow invisible layers drop, blur is f32-authored, halo clamps to 256px', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 160 });
  const visible = { x: 0, y: 1, blur: 2, color: [0, 0, 0, 1] };
  const transparent = { x: 4, y: 4, blur: 4, color: [1, 0, 0, 0] };
  const hugeBlur = { x: 1, y: 1, blur: 300, color: [0, 0, 1, 1] };
  const parent = b.addElement({ nodeId: 50, rect: [0, 0, 120, 60], style: { bgColor: [0.1, 0.1, 0.1, 1] } });
  b.addText({
    nodeId: 51,
    parent,
    style: { textShadowRef: [transparent, visible, hugeBlur] },
    rect: [5, 5, 60, 20],
    runs: [{
      text: 'Z',
      rect: [5, 5, 20, 20],
      glyphs: [{ rect: [5, 5, 20, 20], uvs: [0, 0, 1, 1] }],
    }],
  });
  const scene = b.buildJsScene();
  scene.tables.styles[0 * STYLE_STRIDE_U32 + 109] = 1;
  scene.tables.styles[1 * STYLE_STRIDE_U32 + 109] = 1;
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow([transparent, visible, hugeBlur], { target: 2 })];
  const result = runScene(kernel, scene, doc);
  assert.equal(result.status, STATUS_OK);
  const { plan } = assertParity(scene, result, 'text-shadow blur clamp');
  assert.deepEqual(Array.from(result.textShadows), jsTextShadowRows(plan), 'visible layers only, authored blur');
  const rows = Array.from(result.textShadows);
  assert.equal(rows.length, 16, 'two surviving layers (transparent dropped)');
  assert.equal(rows[3], 2, 'authored blur 2 kept');
  assert.equal(rows[11], 300, 'authored blur 300 kept in the table (scaledTextShadows has no upper clamp)');

  // Reattached item expansion clamps the blur to MAX_TEXT_SHADOW_BLUR_PX (256)
  // inside the JS pack normalizer, matching the oracle byte-for-byte.
  const kernelItems = planLikeFromKernel(result);
  const jsF32Items = plan.items.map((item) => (
    Array.isArray(item.textShadow)
      ? {
        ...item,
        textShadow: item.textShadow.map((layer) => ({
          ...layer,
          color: [layer.color[0], layer.color[1], layer.color[2], Math.fround(layer.color[3])],
        })),
      }
      : item
  ));
  compareExpandedBuffers(expandAndPack(kernelItems), expandAndPack(jsF32Items), 'blur clamp halo expansion');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// abi-v2: clip shape attachment + reattachment (own / text / pseudo / inherited)
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 mirrors: clip shape reattachment (own, shared text, pseudo content, tree-inherited) matches JS', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 320, height: 240 });
  const polyShape = { type: 'polygon', fillRule: 'evenodd', points: [[10, 20], [110, 20], [60, 70]] };
  const circleShape = { type: 'circle', center: [240, 140], radius: 20 };
  const insetShape = {
    type: 'inset',
    rect: [14, 124, 72, 32],
    round: { horizontal: [0, 0, 0, 0], vertical: [0, 0, 0, 0] },
  };
  const root = b.addElement({
    nodeId: 60,
    rect: [0, 0, 300, 180],
    style: {
      bgColor: [0.1, 0.1, 0.1, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [1, 1, 1, 1],
      clipShapeRef: 0,
      clipPath: { type: 'polygon', points: polyShape.points },
      resolvedClipPath: polyShape,
    },
  });
  // Shared-style text child: glyph items inherit the effective style's
  // resolved clip shape (JS `extrasItemFields(effectiveStyle)` spread).
  b.addText({
    nodeId: 61,
    parent: root,
    shareParentStyle: true,
    rect: [5, 5, 40, 20],
    runs: [{
      text: 'A',
      rect: [5, 5, 40, 20],
      glyphs: [{ rect: [5, 5, 20, 20], uvs: [0, 0, 1, 1] }],
    }],
  });
  // Child element without an own shape: backdrop + filter composite items and
  // the ordinary box all inherit the clipped ancestor's polygon.
  b.addElement({
    nodeId: 62,
    parent: root,
    rect: [20, 30, 100, 60],
    style: {
      bgColor: [0.3, 0.3, 0.3, 1],
      backdropFilterRef: 0,
      backdropFilter: [{ type: 'blur', value: 2 }],
      backdropBlur: 2,
    },
  });
  b.addElement({
    nodeId: 63,
    parent: root,
    rect: [140, 30, 100, 60],
    style: {
      bgColor: [0.4, 0.2, 0.2, 1],
      filterRef: 0,
      filter: [{ type: 'blur', value: 1.5 }],
    },
  });
  // ::before pseudo with own inset clip shape and content glyph run.
  b.addPseudo({
    nodeId: 60,
    parent: root,
    pseudo: '::before',
    rect: [10, 120, 80, 40],
    content: 'B',
    style: {
      bgColor: [0.5, 0.1, 0.1, 1],
      color: [1, 1, 1, 1],
      clipShapeRef: 1,
      clipPath: { type: 'inset' },
      resolvedClipPath: insetShape,
    },
    runs: [{
      text: 'B',
      rect: [14, 124, 20, 20],
      glyphs: [{ rect: [14, 124, 20, 20], uvs: [0, 0, 1, 1] }],
    }],
  });
  // ::after pseudo with own circle clip shape and non-empty content -> placeholder.
  b.addPseudo({
    nodeId: 60,
    parent: root,
    pseudo: '::after',
    rect: [200, 100, 80, 80],
    content: 'C',
    style: {
      bgColor: [0.1, 0.1, 0.5, 1],
      color: [1, 1, 1, 1],
      clipShapeRef: 2,
      clipPath: { type: 'circle', radius: 20 },
      resolvedClipPath: circleShape,
    },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.clipShapes = [
    clipPolygonRow([0, 0, 300, 180], [[10, 20], [110, 20], [60, 70]]),
    clipInsetRow([10, 120, 80, 40], [4, 4, 4, 4]),
    clipCircleRow([200, 100, 80, 80], 20),
  ];
  doc.tables.backdropFilters = [{ steps: [filterStep({ value: 2 })] }];
  doc.tables.filters = [{ steps: [filterStep({ value: 1.5 })] }];
  const result = runScene(kernel, scene, doc);
  assert.equal(result.status, STATUS_OK, `status ${result.status} (${result.protocolError})`);

  const plan = buildOraclePlan(scene);
  const packed = packRenderPlan(plan);
  const kernelItems = planLikeFromKernel(result);

  // Items: every non-clip field matches the JS projection; flags / auxHandle
  // are the post-pack clip slots, matching the packed instance aParams.
  assert.equal(kernelItems.length, plan.items.length, 'item count');
  assert.equal(result.instanceCount, plan.items.length, 'instance count');
  for (let i = 0; i < kernelItems.length; i += 1) {
    const projected = projectJsItem(plan.items[i]);
    projected.flags = Math.fround(packed.buffer[i * INSTANCE_STRIDE_FLOATS + INSTANCE_OFF_FLAGS]) || 0;
    const packedAux = Math.fround(packed.buffer[i * INSTANCE_STRIDE_FLOATS + INSTANCE_OFF_AUX_HANDLE]);
    projected.auxHandle = packedAux === 0 ? 0 : packedAux;
    const kernelRow = { ...kernelItems[i] };
    delete kernelRow.matrix;
    delete kernelRow.resolvedClipPath;
    assert.deepEqual(kernelRow, projected, `item ${i} row parity (packed clip slots)`);
  }
  assert.deepEqual(
    f32Bytes(result.instances),
    f32Bytes(packed.buffer),
    'instance buffer byte parity vs packRenderPlan (tree-inherited clip slots)',
  );
  assert.deepEqual(
    decodeItemMatrixRows(result.itemMatrices),
    plan.items.map((item) => {
      const row = projectJsItemMatrix(item);
      return { matrix: row.slice(0, 6), origin: row.slice(6, 8) };
    }),
    'item matrix parity',
  );
  assertGradTableParity({ gradTable: result.gradTable }, plan.gradTable, 'clip scene');

  // Clip table prefix parity vs JS ClipShapeTableBuilder (capacity rows unused).
  assert.ok(result.clipTable, 'kernel clip table present');
  assert.ok(packed.clipTable, 'JS pack clip table present');
  assert.equal(result.clipTable.width, packed.clipTable.width, 'clip table width');
  assert.equal(result.clipTable.height, packed.clipTable.height, 'clip table height');
  assert.equal(result.clipTable.height, 3, 'three interned shapes (polygon, inset, circle)');
  const usedFloats = result.clipTable.width * result.clipTable.height * 4;
  assert.equal(result.clipTable.len, usedFloats, 'clip table used length');
  assert.deepEqual(
    Array.from(result.clipTable.data),
    Array.from(packed.clipTable.data.subarray(0, usedFloats)),
    'clip table payload parity',
  );

  // Reattached per-item shapes: own element / shared text / pseudo content and
  // tree-inherited ancestor shape on descendant items.
  const shapeOf = (item) => (item.resolvedClipPath ? roundDeep(item.resolvedClipPath) : null);
  const jsShapeOf = (item) => (item.resolvedClipPath ? roundDeep(item.resolvedClipPath) : null);
  for (let i = 0; i < kernelItems.length; i += 1) {
    const jsItem = plan.items[i];
    if (jsItem.resolvedClipPath) {
      assert.deepEqual(shapeOf(kernelItems[i]), jsShapeOf(jsItem), `item ${i} own/inherited metadata shape`);
    }
  }
  // Items without JS metadata shape but inside the clipped tree still carry
  // the ancestor shape slot (JS pack applies it through nodeParentIds).
  const descendantBox = kernelItems.findIndex((item) => item.kind === 1 && item.nodeId === 62);
  assert.ok(descendantBox >= 0, 'descendant box item present');
  assert.ok((kernelItems[descendantBox].flags & CLIP_PATH_FLAG) !== 0, 'descendant box clipped by ancestor shape');
  assert.deepEqual(shapeOf(kernelItems[descendantBox]), roundDeep(polyShape), 'descendant box reattached ancestor shape');
  // Shared-style text glyph carries the polygon; pseudo content placeholder
  // carries the pseudo circle and content glyph carries the pseudo inset.
  const glyphItem = kernelItems.find((item) => item.kind === 5 && item.nodeId === 61);
  assert.deepEqual(shapeOf(glyphItem), roundDeep(polyShape), 'shared-style text glyph clip shape');
  const placeholderItem = kernelItems.find((item) => item.kind === 1 && item.role === 8 && item.pseudo === 2);
  assert.deepEqual(shapeOf(placeholderItem), roundDeep(circleShape), 'pseudo placeholder clip shape');
  const pseudoGlyph = kernelItems.find((item) => item.kind === 5 && item.pseudo === 1);
  assert.deepEqual(shapeOf(pseudoGlyph), roundDeep(insetShape), 'pseudo content glyph clip shape');
  const backdropItem = kernelItems.find((item) => item.kind === 8 && item.nodeId === 62);
  assert.deepEqual(shapeOf(backdropItem), roundDeep(polyShape), 'descendant backdrop inherited clip shape');
  const filterItem = kernelItems.find((item) => item.kind === 9 && item.role === 7 && item.nodeId === 63);
  assert.deepEqual(shapeOf(filterItem), roundDeep(polyShape), 'descendant filter inherited clip shape');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// abi-v2: backdropBlurs / filters mirrors
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 mirrors: backdropBlurs and filters mirror reconstruction vs JS oracle', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 340, height: 200 });
  const root = b.addElement({
    nodeId: 70,
    rect: [0, 0, 320, 180],
    style: { bgColor: [0.05, 0.05, 0.05, 1] },
  });
  b.addElement({
    nodeId: 71,
    parent: root,
    rect: [10, 20, 120, 60],
    style: {
      bgColor: [0.25, 0.5, 0.75, 0.8],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [0, 0, 0, 1],
      radius: [6, 6, 6, 6],
      backdropFilterRef: 0,
      backdropFilter: [{ type: 'blur', value: 2 }, { type: 'blur', value: 3 }],
      backdropBlur: Math.fround(Math.sqrt(13)),
      filterRef: 0,
      filter: [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1 }],
    },
  });
  b.addElement({
    nodeId: 72,
    parent: root,
    rect: [160, 20, 100, 60],
    style: {
      bgColor: [0.3, 0.3, 0.3, 1],
      filterRef: 1,
      filter: [{ type: 'grayscale', value: 0 }, { type: 'opacity', value: 1 }],
    },
  });
  b.addPseudo({
    nodeId: 70,
    parent: root,
    pseudo: '::after',
    rect: [160, 110, 80, 50],
    content: '',
    style: {
      bgColor: [0.4, 0.2, 0.4, 1],
      backdropFilterRef: 1,
      backdropFilter: [{ type: 'blur', value: 1.5 }],
      backdropBlur: 1.5,
    },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.backdropFilters = [
    { steps: [filterStep({ value: 2 }), filterStep({ value: 3 })] },
    { steps: [filterStep({ value: 1.5 })] },
  ];
  doc.tables.filters = [
    { steps: [filterStep({ value: 2 }), filterStep({ kind: 2, value: 1 })] },
    { steps: [filterStep({ kind: 4, value: 0 }), filterStep({ kind: 6, value: 1 })] },
  ];
  const result = runScene(kernel, scene, doc);
  assert.equal(result.status, STATUS_OK, `status ${result.status} (${result.protocolError})`);
  const { plan } = assertParity(scene, result, 'backdrop+filters mirrors');
  const kernelItems = planLikeFromKernel(result);

  assert.deepEqual(
    roundDeep(reconstructBackdropBlurs(kernelItems)),
    roundDeep(plan.backdropBlurs),
    'backdropBlurs mirror parity',
  );
  assert.deepEqual(
    roundDeep(reconstructFilters(kernelItems)),
    roundDeep(plan.filters),
    'filters mirror parity',
  );
  assert.equal(plan.backdropBlurs.length, 2, 'element + pseudo backdrop mirrors');
  assert.equal(plan.filters.length, 1, 'identity-only filter chain emits no mirror');
  assert.equal(plan.filters[0].filterAlpha, 1);
  assert.equal(plan.filters[0].alpha, 1);
  assert.equal(plan.filters[0].supported, true);
  assert.equal(plan.filters[0].needsOffscreenPass, true);
  assert.equal(plan.backdropBlurs[1].pseudo, '::after');

  // Draw map excludes composite markers (BACKDROP_BLUR + filter LAYER_QUAD)
  // and matches createDrawRenderPlan.
  const expectedDraw = [];
  plan.items.forEach((item, index) => {
    if (item.kind === 8) return;
    if (item.kind === 9 && item.role === 'filter') return;
    expectedDraw.push(index);
  });
  assert.deepEqual(Array.from(result.drawItems), expectedDraw, 'draw map parity');
  assert.equal(createDrawRenderPlan(plan).items.length, expectedDraw.length, 'draw plan count');
  assert.deepEqual(reconstructTexturePages(kernelItems), plan.texturePages, 'texturePages parity');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// abi-v2 negatives
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 mirrors: negative matrix (out-of-range refs, empty clip table, unsupported filter steps)', async () => {
  const kernel = abiV2Kernel();

  // clip-shape ref out of range -> protocol error, outputs cleared.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 80, rect: [10, 10, 100, 50], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
    const scene = b.buildJsScene();
    styleWord(scene, 0, 111, 2);
    const doc = baseDoc();
    doc.tables.clipShapes = [clipPolygonRow([10, 10, 100, 50], [[0, 0], [100, 0], [50, 50]])];
    const result = runScene(kernel, scene, doc);
    assert.equal(result.status, STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(kernel, result.handle), 'clip-shape-ref-out-of-range');
    assert.equal(result.itemCount, 0);
    kernel.wasm.air_render_session_free(result.handle);
  }
  // clipShapes ref with an empty table -> unsupported feature 4.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 81, rect: [10, 10, 100, 50], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
    const scene = b.buildJsScene();
    styleWord(scene, 0, 111, 1);
    const result = runScene(kernel, scene, baseDoc());
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(result.unsupportedFeature, 4);
    assert.equal(result.unsupportedNode, 81);
    kernel.wasm.air_render_session_free(result.handle);
  }
  // text-shadow shadow-ref out of range -> protocol error.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    const parent = b.addElement({ nodeId: 82, rect: [0, 0, 120, 60], style: { bgColor: [0.1, 0.1, 0.1, 1] } });
    b.addText({
      nodeId: 83,
      parent,
      style: {},
      rect: [5, 5, 40, 20],
      runs: [{ text: 'A', rect: [5, 5, 20, 20], glyphs: [{ rect: [5, 5, 20, 20], uvs: [0, 0, 1, 1] }] }],
    });
    const scene = b.buildJsScene();
    styleWord(scene, 1, 109, 2);
    const doc = baseDoc();
    doc.tables.shadows = [shadowRow([{ x: 0, y: 1, blur: 2, color: [0, 0, 0, 1] }], { target: 2 })];
    const result = runScene(kernel, scene, doc);
    assert.equal(result.status, STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(kernel, result.handle), 'shadow-ref-out-of-range');
    kernel.wasm.air_render_session_free(result.handle);
  }
  // Unsupported filter steps keep typed fail-closed codes.
  for (const [step, feature, withString] of [
    [filterStep({ kind: 10, resourceId: 1 }), 16, true],
    [filterStep({ kind: 11 }), 17, false],
    [filterStep({ kind: 2, value: 0.5 }), 18, false],
  ]) {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({
      nodeId: 84,
      rect: [10, 10, 80, 40],
      style: { bgColor: [0.2, 0.2, 0.2, 1], filterRef: 0, filter: [{ type: 'blur', value: 1 }] },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    if (withString) doc.strings = ['https://example.invalid/f.png'];
    doc.tables.filters = [{ steps: [step] }];
    const result = runScene(kernel, scene, doc);
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE, `feature ${feature} status`);
    assert.equal(result.unsupportedFeature, feature, `feature ${feature} code`);
    assert.equal(result.itemCount, 0, 'fail-closed clears outputs');
    kernel.wasm.air_render_session_free(result.handle);
  }
});
