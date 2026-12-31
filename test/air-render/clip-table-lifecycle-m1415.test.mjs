// M1415: clip table texture lifecycle + tree-authoritative clip inheritance.
//
// Pure Node (mock GL only, no browser). Covers:
//  - UNPACK_* pixel-store pinning/restoration on clip & gradient table uploads
//    (a shared WebGL2 context left by Three.js has UNPACK_FLIP_Y_WEBGL=true,
//    which flips multi-row clip tables so slot s reads row h-1-s);
//  - height/capacity recreations never rebind the deleted album texture;
//  - clip GL-state cache keyed on the builder owner (stable across 16->32
//    row growth) with no height-switching texture churn between slices;
//  - sequential slices (brand 1 shape -> seg6 2 shapes -> brand -> 17 shapes
//    -> 33 shapes -> seg6 again) draw with the LIVE table matching the slice;
//  - JS equivalent of the shader texelFetch polygon coverage over the
//    uploaded texels (interior 1, cut-corner outside 0);
//  - cross-slice ancestor clip inheritance (real buildRenderPlan + sliced
//    draw view) and renderer true-ancestry resolution for hand-built plans
//    carrying nodeParentIds / nodeClipShapes;
//  - backdrop-blur items carry resolved clip geometry (own + inherited) for
//    the backdrop-blur pass mask.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ClipShapeTableBuilder,
  clipShapeCoveragePx,
  ensureClipTableGLTexture,
  ensureGradientTableGLTexture,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  CLIP_SHAPE_KIND,
  CLIP_TABLE_WIDTH,
  INSTANCE_FLAGS,
  TEXTURE_UNIT_CLIP,
  TEXTURE_UNIT_GRAD,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  parseBasicClipPath,
  resolveClipPathForBox,
} from '../../src/air-assembly/clip-path.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 900, scrollX: 0, scrollY: 0, dpr: 1 });
const CLIP_FLAG = INSTANCE_FLAGS.CLIP_PATH;
const LOC_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').location;
const LOC_POS_SIZE = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').location;

// M1398 geometry (clash 1000x900 menu).
const ARENA_BOX = Object.freeze({ x: 710, y: 541.32, w: 240, h: 66.96 });
const ARENA_CSS = 'polygon(0 0, 100% 0, 100% 52.96px, 226px 100%, 0 100%)';
const ARENA_POINTS = [
  [710, 541.32], [950, 541.32], [950, 594.28], [936, 608.28], [710, 608.28],
];
const PROFILE_BOX = Object.freeze({ x: 710, y: 622.28, w: 240, h: 180.52 });
const PROFILE_CSS = 'polygon(0 0, 100% 0, 100% 166.52px, 226px 100%, 0 100%)';
const PROFILE_POINTS = [
  [710, 622.28], [950, 622.28], [950, 788.8], [936, 802.8], [710, 802.8],
];
const BRAND_BOX = Object.freeze({ x: 370, y: 330, w: 200, h: 64 });
const BRAND_CSS = 'polygon(0 0, 100% 0, 100% 44px, 180px 100%, 0 100%)';
const BRAND_POINTS = [
  [370, 330], [570, 330], [570, 374], [550, 394], [370, 394],
];
// Deck sidebar fixture (tall box whose bbox overlaps the fixed battle bar).
const SIDEBAR_BOX = Object.freeze({ x: 628, y: 100, w: 332, h: 789 });
const SIDEBAR_CSS = 'polygon(0 0, 100% 0, 100% 749px, 292px 100%, 0 100%)';
const SIDEBAR_POINTS = [
  [628, 100], [960, 100], [960, 849], [920, 889], [628, 889],
];

const GL_ENUMS = Object.freeze({
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

// Three.js leftover shared-context pixel-store state: a multi-row clip table
// uploaded with these values would be flipped vertically (slot s reads row
// h-1-s) and row-strided/skipped.
function threePixelStore() {
  return {
    [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
    [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
    [GL_ENUMS.UNPACK_ROW_LENGTH]: 140,
    [GL_ENUMS.UNPACK_SKIP_ROWS]: 1,
    [GL_ENUMS.UNPACK_SKIP_PIXELS]: 2,
    [GL_ENUMS.UNPACK_ALIGNMENT]: 8,
  };
}

const PINNED_PIXEL_STORE = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 0,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 0,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 0,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 4,
});

const CLEAN_TRACKED_PIXEL_STORE = Object.freeze({
  flipY: false,
  premultiply: false,
  rowLength: 0,
  skipRows: 0,
  skipPixels: 0,
  alignment: 4,
});

// Mock GL wrapper (mock-gl.mjs itself is untouched): models UNPACK_* pixel
// store state (getParameter returns it, texSubImage2D honors FLIP_Y /
// ROW_LENGTH / SKIP_* / ALIGNMENT over a per-texture float row store), tracks
// deleted textures and records live bindings + draw-time clip-unit state.
function createInstrumentedGL(initialPixelStore = {}) {
  const gl = createMockGL2();
  const enums = { ...GL_ENUMS };
  Object.assign(gl, enums);

  const pixelStore = {
    [enums.UNPACK_FLIP_Y_WEBGL]: false,
    [enums.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
    [enums.UNPACK_ROW_LENGTH]: 0,
    [enums.UNPACK_SKIP_ROWS]: 0,
    [enums.UNPACK_SKIP_PIXELS]: 0,
    [enums.UNPACK_ALIGNMENT]: 4,
    ...initialPixelStore,
  };
  const deletedTextures = new Set();
  const deletedBindings = [];
  const uploads = [];
  const draws = [];

  const origDeleteTexture = gl.deleteTexture;
  const origBindTexture = gl.bindTexture;
  const origPixelStorei = gl.pixelStorei;
  const origGetParameter = gl.getParameter;
  const origTexSubImage2D = gl.texSubImage2D;
  const origDrawArraysInstanced = gl.drawArraysInstanced;

  const activeUnit = () => gl.state.activeTextureUnit;
  const unitBinding = (unit) => {
    const units = gl.state.textureUnits.get(unit);
    return units ? (units[gl.TEXTURE_2D] || null) : null;
  };
  const currentTexture = () => unitBinding(activeUnit());

  gl.pixelStorei = (pname, value) => {
    pixelStore[pname] = value;
    return origPixelStorei(pname, value);
  };

  gl.getParameter = (pname) => {
    if (Object.prototype.hasOwnProperty.call(pixelStore, pname)) return pixelStore[pname];
    return origGetParameter(pname);
  };

  gl.bindTexture = (target, texture) => {
    const unit = activeUnit();
    if (texture && deletedTextures.has(texture)) {
      deletedBindings.push({ unit: unit - gl.TEXTURE0, texture });
    }
    return origBindTexture(target, texture);
  };

  gl.deleteTexture = (texture) => {
    if (texture) deletedTextures.add(texture);
    return origDeleteTexture(texture);
  };

  gl.texSubImage2D = (...args) => {
    const [, , xoffset, yoffset, width, height] = args;
    const pixels = args[args.length - 1];
    const tex = currentTexture();
    const stateAtUpload = {
      flipY: pixelStore[enums.UNPACK_FLIP_Y_WEBGL] === true,
      premultiply: pixelStore[enums.UNPACK_PREMULTIPLY_ALPHA_WEBGL] === true,
      rowLength: Number(pixelStore[enums.UNPACK_ROW_LENGTH]) || 0,
      skipRows: Number(pixelStore[enums.UNPACK_SKIP_ROWS]) || 0,
      skipPixels: Number(pixelStore[enums.UNPACK_SKIP_PIXELS]) || 0,
      alignment: Number(pixelStore[enums.UNPACK_ALIGNMENT]) || 4,
    };
    uploads.push({ tex, width, height, xoffset, yoffset, ...stateAtUpload });
    if (tex && pixels && pixels.BYTES_PER_ELEMENT === 4 && pixels.length > 0) {
      const texWidth = Math.max(1, Number(tex.width) || width);
      const texHeight = Math.max(1, Number(tex.height) || height);
      const rowFloats = texWidth * 4;
      if (!tex.texRows) tex.texRows = [];
      while (tex.texRows.length < texHeight) tex.texRows.push(new Float32Array(rowFloats));
      for (let r = 0; r < tex.texRows.length; r += 1) {
        if (!tex.texRows[r]) tex.texRows[r] = new Float32Array(rowFloats);
        else if (tex.texRows[r].length !== rowFloats) tex.texRows[r] = new Float32Array(rowFloats);
      }
      const src = pixels instanceof Float32Array
        ? pixels
        : new Float32Array(pixels.buffer, pixels.byteOffset, Math.floor(pixels.length));
      const rowStrideFloats = Math.max(stateAtUpload.rowLength > 0 ? stateAtUpload.rowLength : width, width) * 4;
      for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
        const srcRow = stateAtUpload.skipRows + rowIndex;
        const dstRow = yoffset + (stateAtUpload.flipY ? (height - 1 - rowIndex) : rowIndex);
        if (dstRow < 0 || dstRow >= tex.texRows.length) continue;
        const row = tex.texRows[dstRow];
        const srcBase = srcRow * rowStrideFloats + stateAtUpload.skipPixels * 4;
        for (let k = 0; k < width * 4 && k < row.length; k += 1) {
          const v = src[srcBase + k];
          row[k] = typeof v === 'number' && Number.isFinite(v) ? v : 0;
        }
      }
    }
    return origTexSubImage2D(...args);
  };

  gl.drawArraysInstanced = (...args) => {
    const clipTexture = unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
    const result = origDrawArraysInstanced(...args);
    const drawRecord = gl.state.draws[gl.state.draws.length - 1];
    const count = args[3];
    const instances = [];
    for (let i = 0; i < count; i += 1) {
      const params = fetchInstancedAttribute(drawRecord, LOC_PARAMS, i);
      const posSize = fetchInstancedAttribute(drawRecord, LOC_POS_SIZE, i);
      instances.push({
        params: params ? params.map((v) => Math.round(v)) : null,
        posSize: posSize ? Array.from(posSize) : null,
      });
    }
    draws.push({
      clipTexture,
      clipTextureDeleted: clipTexture ? deletedTextures.has(clipTexture) : false,
      clipTextureHeight: clipTexture ? Number(clipTexture.height) || 0 : 0,
      clipTextureRows: clipTexture && clipTexture.texRows ? clipTexture.texRows : null,
      clipUnitBinding: clipTexture,
      instanceCount: count,
      instances,
    });
    return result;
  };

  const env = {
    gl,
    enums,
    pixelStore,
    deletedTextures,
    deletedBindings,
    uploads,
    draws,
    planDrawStart: 0,
    unitBinding,
    clipUnitBinding: () => unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP),
    gradUnitBinding: () => unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_GRAD),
    setPixelStore: (pname, value) => gl.pixelStorei(pname, value),
    snapshotPixelStore: () => ({ ...pixelStore }),
    clearLog: () => {
      uploads.length = 0;
      draws.length = 0;
      deletedBindings.length = 0;
      env.planDrawStart = 0;
    },
  };
  gl.__airTestEnv = env;
  return env;
}

// Shader-equivalent clipShapeCoverage() over uploaded RGBA32F texels: texel
// (0, slot) is [kind, fillRule, pointCount, 0]; vertex i is at texel
// (1 + 2i, slot). Polygon branch mirrors shaders.mjs lines 650-686.
function evalCoverageFromTexels(rows, slot, px, py, dpr = 1) {
  if (!rows || !rows[slot]) return null;
  const row = rows[slot];
  const kind = Math.round(row[0]);
  const fillRule = Math.round(row[1]);
  const pointCount = Math.round(row[2]);
  if (kind === CLIP_SHAPE_KIND.POLYGON) {
    if (pointCount < 3) return 0;
    const n = Math.min(pointCount, 64);
    let minDist = 1e9;
    let inside = false;
    let winding = 0;
    let prevBase = (1 + (n - 1) * 2) * 4;
    let prevX = row[prevBase];
    let prevY = row[prevBase + 1];
    for (let i = 0; i < n; i += 1) {
      const base = (1 + i * 2) * 4;
      const curX = row[base];
      const curY = row[base + 1];
      const abx = curX - prevX;
      const aby = curY - prevY;
      const len2 = abx * abx + aby * aby;
      let segT = len2 > 0 ? ((px - prevX) * abx + (py - prevY) * aby) / len2 : 0;
      segT = Math.min(1, Math.max(0, segT));
      const edgeD = Math.hypot(px - (prevX + abx * segT), py - (prevY + aby * segT));
      if (edgeD < minDist) minDist = edgeD;
      if (fillRule > 0.5) {
        if ((prevY > py) !== (curY > py)
          && px < ((curX - prevX) * (py - prevY)) / (curY - prevY) + prevX) {
          inside = !inside;
        }
      } else {
        const cross = (px - prevX) * (curY - prevY) - (py - prevY) * (curX - prevX);
        if (prevY <= py) {
          if (curY > py && cross > 0) winding += 1;
        } else if (curY <= py && cross < 0) {
          winding -= 1;
        }
      }
      prevX = curX;
      prevY = curY;
    }
    inside = fillRule > 0.5 ? inside : winding !== 0;
    return Math.min(1, Math.max(0, 0.5 - (inside ? -minDist : minDist) * dpr));
  }
  return 1;
}

function extractRowShape(rows, slot) {
  const row = rows ? rows[slot] : null;
  if (!row) return null;
  const kind = Math.round(row[0]);
  const fillRule = Math.round(row[1]);
  const pointCount = Math.round(row[2]);
  const points = [];
  if (kind === CLIP_SHAPE_KIND.POLYGON) {
    for (let i = 0; i < pointCount; i += 1) {
      const base = (1 + i * 2) * 4;
      points.push([row[base], row[base + 1]]);
    }
  }
  return { kind, fillRule, pointCount, points };
}

function toPointPairs(points) {
  return points.map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.x), Number(p.y)]));
}

function assertPolygonClose(actual, expected, label = '') {
  const a = toPointPairs(actual);
  const e = toPointPairs(expected);
  assert.equal(a.length, e.length, `${label}: vertex count (actual ${JSON.stringify(a)})`);
  for (let i = 0; i < e.length; i += 1) {
    assert.ok(
      Math.abs(a[i][0] - e[i][0]) <= 1e-4 && Math.abs(a[i][1] - e[i][1]) <= 1e-4,
      `${label}: vertex ${i} expected (${e[i][0]}, ${e[i][1]}) got (${a[i][0]}, ${a[i][1]})`,
    );
  }
}

function clipExtrasFor(css, box) {
  const clipPath = parseBasicClipPath(css);
  const resolvedClipPath = resolveClipPathForBox(clipPath, box, {
    fontSize: 16,
    rootFontSize: 16,
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
  });
  assert.ok(resolvedClipPath && resolvedClipPath.type === 'polygon', `clip-path resolves to polygon: ${css}`);
  return { clipPath, resolvedClipPath, clipBox: { x: box.x, y: box.y, w: box.w, h: box.h } };
}

function el(nodeId, rect, style, children = []) {
  return { nodeId, nodeType: 1, tagName: 'DIV', rect, style, childNodes: children };
}

function textNode(nodeId, rect, style, text = 'AB') {
  return { nodeId, nodeType: 3, tagName: '#TEXT', rect, style, textContent: text, childNodes: [] };
}

function buildDomPlan(root, extrasByNode, textRunsProvider = null) {
  return buildRenderPlan({
    root,
    styleOf: (node) => node.style || null,
    layoutOf: (node) => node.rect || null,
    boxExtrasOf: (node) => (extrasByNode && extrasByNode.get(node)) || null,
    textRunsProvider: textRunsProvider || undefined,
    viewport: VIEWPORT,
  });
}

function buildBrandPlan() {
  const root = el(1, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const brand = el(2, BRAND_BOX, { bgColor: [0.9, 0.4, 0.1, 1] }, []);
  root.childNodes.push(brand);
  const extras = new Map([[brand, clipExtrasFor(BRAND_CSS, BRAND_BOX)]]);
  return buildDomPlan(root, extras);
}

// seg6: .arena-plate (slot0 polygon) owns 14 child boxes (15 items total
// inheriting slot0) + .profile-card background (slot1 polygon) + unclipped
// exit button = 16 clipped instances across 2 clip rows.
function buildSeg6Plan() {
  const root = el(10, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const plateChildren = [];
  for (let i = 0; i < 14; i += 1) {
    plateChildren.push(el(
      12 + i,
      { x: 714 + (i % 7) * 30, y: 546 + Math.floor(i / 7) * 30, w: 20, h: 20 },
      { bgColor: [0.2, 0.4, 0.8, 1] },
      [],
    ));
  }
  const plate = el(11, ARENA_BOX, { bgColor: [0.1, 0.2, 0.3, 1] }, plateChildren);
  const profile = el(26, PROFILE_BOX, { bgColor: [0.3, 0.2, 0.1, 1] }, []);
  const exitButton = el(27, { x: 10, y: 10, w: 100, h: 40 }, { bgColor: [1, 0, 0, 1] }, []);
  root.childNodes.push(plate, profile, exitButton);
  const extras = new Map([
    [plate, clipExtrasFor(ARENA_CSS, ARENA_BOX)],
    [profile, clipExtrasFor(PROFILE_CSS, PROFILE_BOX)],
  ]);
  return buildDomPlan(root, extras);
}

function buildManyShapesPlan(count) {
  const root = el(300, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const extras = new Map();
  for (let i = 0; i < count; i += 1) {
    const box = { x: 10 + i * 24, y: 10, w: 16, h: 16 };
    const node = el(301 + i, box, { bgColor: [0.1, 0.7, 0.3, 1] }, []);
    root.childNodes.push(node);
    extras.set(node, clipExtrasFor('polygon(0 0, 100% 0, 100% 100%, 0 100%)', box));
  }
  return buildDomPlan(root, extras);
}

function buildProfileTextPlan() {
  const root = el(100, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const glyphRectA = { x: 720, y: 640, w: 30, h: 22 };
  const glyphRectB = { x: 760, y: 640, w: 30, h: 22 };
  const text = textNode(102, { x: 720, y: 640, w: 140, h: 22 }, { color: [1, 1, 1, 1], fontSize: 16 });
  const childBox = el(103, { x: 730, y: 700, w: 80, h: 30 }, { bgColor: [0.4, 0.8, 0.4, 1] }, []);
  const profile = el(101, PROFILE_BOX, { bgColor: [0.3, 0.2, 0.1, 1] }, [text, childBox]);
  root.childNodes.push(profile);
  const extras = new Map([[profile, clipExtrasFor(PROFILE_CSS, PROFILE_BOX)]]);
  const plan = buildDomPlan(root, extras, (node) => {
    if (node !== text) return null;
    return {
      runs: [{
        text: 'AB',
        rect: { x: 720, y: 640, w: 140, h: 22 },
        glyphs: [
          { rect: glyphRectA, uvs: [0, 0, 0.5, 1], textureRef: 0 },
          { rect: glyphRectB, uvs: [0.5, 0, 1, 1], textureRef: 0 },
        ],
      }],
    };
  });
  return { plan, glyphRectA, glyphRectB, childBoxRect: { x: 730, y: 700, w: 80, h: 30 } };
}

function drawPlanThroughRenderer(renderer, plan, ctx = {}) {
  if (renderer && renderer._testEnvMarker) { /* no-op */ }
  const packed = packRenderPlan(plan);
  const view = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    packed,
  };
  if (renderer && renderer.gl && renderer.gl.__airTestEnv) {
    renderer.gl.__airTestEnv.planDrawStart = renderer.gl.__airTestEnv.draws.length;
  }
  return renderer.drawPlan(view, packed, ctx);
}

function drawSliceThroughRenderer(renderer, plan, start, end, ctx = {}, textures = undefined) {
  const items = plan.items.slice(start, end);
  const packed = packRenderPlan({ items, gradTable: plan.gradTable });
  const view = {
    ...plan,
    items,
    itemCount: items.length,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    packed,
    ...(textures !== undefined ? { textures } : {}),
  };
  if (renderer && renderer.gl && renderer.gl.__airTestEnv) {
    renderer.gl.__airTestEnv.planDrawStart = renderer.gl.__airTestEnv.draws.length;
  }
  return renderer.drawPlan(view, packed, ctx);
}

// Stencil clip draws split a batch into clip-state runs; tests inspect the
// logical plan draw by merging the runs of the most recent drawPlan call.
function mergedLastDraw(env) {
  assert.ok(env.draws.length > 0, 'expected a drawArraysInstanced call');
  const last = env.draws[env.draws.length - 1];
  // Stencil clip draws split one drawPlan call into clip-state runs; merge the
  // runs of the most recent drawPlan call (tracked from planDrawStart).
  const draws = env.draws;
  const start = Math.min(Number.isInteger(env.planDrawStart) ? env.planDrawStart : 0, draws.length - 1);
  if (start === draws.length - 1) return last;
  const instances = [];
  for (let i = start; i < draws.length; i += 1) instances.push(...draws[i].instances);
  return {
    ...last,
    instanceCount: instances.length,
    instances,
  };
}

function clippedInstancesOf(draw) {
  return draw.instances.filter((inst) => inst.params && (inst.params[3] & CLIP_FLAG) !== 0);
}

function centerOf(posSize) {
  return [posSize[0] + posSize[2] / 2, posSize[1] + posSize[3] / 2];
}

function assertTrackedUploadPinned(upload, label) {
  assert.equal(upload.flipY, false, `${label}: UNPACK_FLIP_Y_WEBGL pinned false at upload`);
  assert.equal(upload.premultiply, false, `${label}: UNPACK_PREMULTIPLY_ALPHA_WEBGL pinned false`);
  assert.equal(upload.rowLength, 0, `${label}: UNPACK_ROW_LENGTH pinned 0`);
  assert.equal(upload.skipRows, 0, `${label}: UNPACK_SKIP_ROWS pinned 0`);
  assert.equal(upload.skipPixels, 0, `${label}: UNPACK_SKIP_PIXELS pinned 0`);
  assert.equal(upload.alignment, 4, `${label}: UNPACK_ALIGNMENT pinned 4`);
}

function assertPixelStoreEquals(env, expected, label) {
  for (const [name, enumValue] of Object.entries(env.enums)) {
    if (!Object.prototype.hasOwnProperty.call(expected, enumValue)) continue;
    assert.equal(env.pixelStore[enumValue], expected[enumValue], `${label}: ${name} restored to ${expected[enumValue]}`);
  }
}

test('M1415 unpack pinning: clip/gradient uploads pin the tight unpack tuple and restore caller pixel store', () => {
  const foreign = threePixelStore();
  const env = createInstrumentedGL(foreign);
  const { gl } = env;
  const builder = new ClipShapeTableBuilder();
  const shapes = [];
  for (let i = 0; i < 15; i += 1) {
    const x0 = 10 + i * 10;
    const shape = {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [[x0, 10], [x0 + 8, 10], [x0 + 8, 18], [x0, 18]],
    };
    shapes.push(shape);
    builder.addShape(shape);
  }
  const state = {};
  const res = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.ok(res.texture, 'clip texture created');
  assert.equal(res.height, 15);
  const clipUploads = env.uploads.filter((u) => u.tex === res.texture);
  assert.equal(clipUploads.length, 1, 'one upload for the fresh texture');
  assertTrackedUploadPinned(clipUploads[0], 'clip upload');
  // Rows are NOT flipped: slot s holds polygon s (a FLIP_Y upload would put
  // slot 14-s at row s).
  const rows = res.texture.texRows;
  for (let s = 0; s < 15; s += 1) {
    const rowShape = extractRowShape(rows, s);
    assert.equal(rowShape.kind, CLIP_SHAPE_KIND.POLYGON, `row ${s}: polygon kind`);
    assert.equal(rowShape.pointCount, 4, `row ${s}: 4 vertices`);
    assertPolygonClose(rowShape.points, shapes[s].points, `row ${s}`);
    assert.equal(evalCoverageFromTexels(rows, s, 14 + s * 10, 14, 1), 1, `row ${s}: interior coverage 1`);
    assert.equal(
      evalCoverageFromTexels(rows, s, 14 + ((s + 1) % 15) * 10, 14, 1),
      0,
      `row ${s}: another slot's interior is outside (no vertical flip)`,
    );
  }
  assertPixelStoreEquals(env, foreign, 'clip upload');

  // Negative control: the mock GL really models vertical flip — a raw upload
  // with UNPACK_FLIP_Y_WEBGL=true into a fresh texture reverses the rows, so
  // the row assertions above would fail without the pinned tuple.
  const flippedTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + 3);
  gl.bindTexture(gl.TEXTURE_2D, flippedTex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 256, 16);
  gl.pixelStorei(env.enums.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(env.enums.UNPACK_ROW_LENGTH, 0);
  gl.pixelStorei(env.enums.UNPACK_SKIP_ROWS, 0);
  gl.pixelStorei(env.enums.UNPACK_SKIP_PIXELS, 0);
  gl.pixelStorei(env.enums.UNPACK_ALIGNMENT, 4);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CLIP_TABLE_WIDTH, 15, gl.RGBA, gl.FLOAT, builder.build().data);
  assertPolygonClose(extractRowShape(flippedTex.texRows, 0).points, shapes[14].points,
    'negative control: FLIP_Y upload places source row 14 at row 0');
  // Restore the Three-style foreign state for the gradient upload below.
  for (const [pname, value] of Object.entries(foreign)) gl.pixelStorei(Number(pname), value);

  // Gradient table upload: same pin/restore contract (multi-texel data).
  const gradData = new Float32Array([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
  const gradTable = { data: gradData, width: 4, height: 1, version: 1 };
  const gradRes = ensureGradientTableGLTexture(gl, gradTable, {});
  assert.ok(gradRes.texture, 'gradient texture created');
  const gradUploads = env.uploads.filter((u) => u.tex === gradRes.texture);
  assert.equal(gradUploads.length, 1);
  assertTrackedUploadPinned(gradUploads[0], 'gradient upload');
  assert.equal(gradUploads[0].width, 4);
  assert.deepEqual(Array.from(gradRes.texture.texRows[0].slice(0, 8)), [1, 0, 0, 1, 0, 0, 0, 0]);
  assertPixelStoreEquals(env, foreign, 'gradient upload');

  // Foreign binding on the borrowed unit is restored (M1312 contract kept).
  const foreignShadow = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignShadow);
  const second = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(second.texture, res.texture, 'same table/owner reuses its texture');
  assert.equal(env.unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP), foreignShadow, 'foreign clip-unit binding restored');
  assertPixelStoreEquals(env, foreign, 'repeat clip upload');
});

test('M1415 unpack pinning + borrowed binding restore survive an upload failure', () => {
  const foreign = threePixelStore();
  const env = createInstrumentedGL(foreign);
  const { gl } = env;
  const foreignShadow = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignShadow);
  gl.activeTexture(gl.TEXTURE0 + 4);
  const state = {};
  const builder = new ClipShapeTableBuilder();
  builder.addShape({ type: 'polygon', fillRule: 'nonzero', points: [[0, 0], [10, 0], [10, 10], [0, 10]] });
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = () => { throw new Error('simulated clip table upload failure'); };
  assert.throws(() => ensureClipTableGLTexture(gl, builder.build(), state), /simulated clip table upload failure/);
  gl.texSubImage2D = origSub;
  assertPixelStoreEquals(env, foreign, 'clip failure path');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 4, 'ACTIVE_TEXTURE restored after failure');
  assert.equal(env.unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP), foreignShadow, 'borrowed clip-unit binding restored after failure');

  const gradState = {};
  const grad = { data: new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), width: 2, height: 1, version: 1 };
  const origSub2 = gl.texSubImage2D;
  gl.texSubImage2D = () => { throw new Error('simulated gradient table upload failure'); };
  assert.throws(() => ensureGradientTableGLTexture(gl, grad, gradState), /simulated gradient table upload failure/);
  gl.texSubImage2D = origSub2;
  assertPixelStoreEquals(env, foreign, 'gradient failure path');
  assert.equal(env.unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP), foreignShadow, 'clip unit untouched after gradient failure');
});

test('M1415 recreate never rebinds the deleted table texture (clip height 1->2->1 and gradient width growth)', () => {
  const env = createInstrumentedGL();
  const { gl } = env;
  const baseShape = () => ({ type: 'polygon', fillRule: 'nonzero', points: [[10, 10], [60, 10], [60, 60], [10, 60]] });
  const tallShape = () => ({ type: 'polygon', fillRule: 'nonzero', points: [[100, 100], [180, 100], [180, 180], [100, 180]] });
  const oneRow = new ClipShapeTableBuilder({ initialRows: 1 });
  oneRow.addShape(baseShape());
  const twoRows = new ClipShapeTableBuilder({ initialRows: 2 });
  twoRows.addShape(baseShape());
  twoRows.addShape(tallShape());

  const state = {};
  const first = ensureClipTableGLTexture(gl, oneRow.build(), state);
  assert.ok(first.texture);
  assert.equal(first.height, 1);
  // Simulate the renderer's frame binding: the unit currently holds the old
  // table texture when the height change triggers recreation (prevBinding is
  // exactly the texture about to be deleted).
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, first.texture);
  env.clearLog();

  const second = ensureClipTableGLTexture(gl, twoRows.build(), state);
  assert.notEqual(second.texture, first.texture, 'capacity 1->2 allocates a fresh texture');
  assert.equal(env.deletedTextures.has(first.texture), true, 'old texture deleted');
  assert.equal(env.unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP), second.texture,
    'borrowed clip unit ends on the LIVE new texture, not the deleted old one');
  assert.equal(env.deletedBindings.length, 0, 'no bindTexture call ever targets a deleted texture');
  assertTrackedUploadPinned(env.uploads[env.uploads.length - 1], 'recreated clip upload');
  assertPolygonClose(extractRowShape(second.texture.texRows, 1).points, tallShape().points, 'row 1 after 1->2');

  // 2->1 recreation: same contract in reverse.
  env.clearLog();
  gl.bindTexture(gl.TEXTURE_2D, second.texture);
  const third = ensureClipTableGLTexture(gl, oneRow.build(), state);
  assert.notEqual(third.texture, second.texture);
  assert.equal(env.deletedTextures.has(second.texture), true);
  assert.equal(env.unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_CLIP), third.texture);
  assert.equal(env.deletedBindings.length, 0, '2->1 recreation never rebinds the deleted texture');

  // Gradient table: width growth recreates and never restores the deleted one.
  const gradState = {};
  const g1 = ensureGradientTableGLTexture(gl, { data: new Float32Array(8), width: 2, height: 1, version: 1 }, gradState);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, g1.texture);
  env.clearLog();
  const g2 = ensureGradientTableGLTexture(gl, { data: new Float32Array(16), width: 4, height: 1, version: 1 }, gradState);
  assert.notEqual(g2.texture, g1.texture);
  assert.equal(env.deletedTextures.has(g1.texture), true);
  assert.equal(env.unitBinding(gl.TEXTURE0 + TEXTURE_UNIT_GRAD), g2.texture,
    'gradient unit ends on the live new texture, not the deleted old one');
  assert.equal(env.deletedBindings.length, 0, 'gradient recreate never binds a deleted texture');
});

test('M1415 renderer height transitions 1->2, 2->1, 1->17, 17->2 on one renderer with Three leftover flipY', () => {
  const foreign = threePixelStore();
  const env = createInstrumentedGL(foreign);
  const { gl } = env;
  const renderer = createWebGL2Renderer({ gl, width: 1000, height: 900, dpr: 1 });
  env.clearLog();
  const arenaResolved = clipExtrasFor(ARENA_CSS, ARENA_BOX).resolvedClipPath;
  const profileResolved = clipExtrasFor(PROFILE_CSS, PROFILE_BOX).resolvedClipPath;
  const brandResolved = clipExtrasFor(BRAND_CSS, BRAND_BOX).resolvedClipPath;

  renderer.beginFrame({ clear: false });
  try {
    // 1 shape (brand).
    const uploadStart1 = env.uploads.length;
    drawPlanThroughRenderer(renderer, buildBrandPlan());
    assertPixelStoreEquals(env, foreign, 'after brand draw');
    for (const up of env.uploads.slice(uploadStart1)) assertTrackedUploadPinned(up, 'brand upload');
    const brandDraw = mergedLastDraw(env);
    assert.equal(brandDraw.clipTextureDeleted, false);
    assert.equal(brandDraw.instanceCount, 1);
    assert.equal(env.deletedBindings.length, 0);
    const brandRows = brandDraw.clipTextureRows;
    assertPolygonClose(extractRowShape(brandRows, 0).points, brandResolved.points, 'brand row 0');
    assert.equal(evalCoverageFromTexels(brandRows, 0, 450, 350, 1), 1, 'brand interior coverage 1');
    assert.equal(evalCoverageFromTexels(brandRows, 0, 568, 392, 1), 0, 'brand cut corner outside coverage 0');
    const brandTexture = brandDraw.clipTexture;

    // 1->2: seg6 two-polygon repack (slot0 arena inherited by 15 items +
    // slot1 profile card 1 item + unclipped exit button).
    const uploadStart2 = env.uploads.length;
    drawPlanThroughRenderer(renderer, buildSeg6Plan());
    assertPixelStoreEquals(env, foreign, 'after seg6 draw');
    for (const up of env.uploads.slice(uploadStart2)) assertTrackedUploadPinned(up, 'seg6 upload');
    const seg6Draw = mergedLastDraw(env);
    assert.equal(seg6Draw.instanceCount, 17, '15 arena items + 1 profile card + 1 exit button');
    assert.equal(seg6Draw.clipTextureDeleted, false, 'seg6 draw samples a LIVE clip texture');
    assert.equal(env.deletedTextures.has(seg6Draw.clipTexture), false);
    assert.equal(env.deletedBindings.length, 0);
    assert.ok(seg6Draw.clipTextureHeight >= 2, `clip texture allocated for >= 2 rows, got ${seg6Draw.clipTextureHeight}`);
    assert.equal(seg6Draw.clipTexture, brandTexture,
      'same builder capacity (16 rows) refreshes rows in ONE texture: no height-switch recreate mid-frame');
    const seg6Rows = seg6Draw.clipTextureRows;
    const row0 = extractRowShape(seg6Rows, 0);
    const row1 = extractRowShape(seg6Rows, 1);
    assert.equal(row0.kind, CLIP_SHAPE_KIND.POLYGON);
    assert.equal(row1.kind, CLIP_SHAPE_KIND.POLYGON);
    assertPolygonClose(row0.points, ARENA_POINTS, 'seg6 row 0 (arena)');
    assertPolygonClose(row1.points, PROFILE_POINTS, 'seg6 row 1 (profile)');
    assertPolygonClose(row0.points, arenaResolved.points, 'seg6 row 0 equals resolved arena');
    assertPolygonClose(row1.points, profileResolved.points, 'seg6 row 1 equals resolved profile');
    // Shader-equivalent texelFetch coverage over the UPLOADED texels (a
    // FLIP_Y upload would swap rows 0/1 and make every interior probe 0).
    assert.equal(evalCoverageFromTexels(seg6Rows, 0, 800, 570, 1), 1, 'arena interior (800,570) coverage 1');
    assert.equal(evalCoverageFromTexels(seg6Rows, 0, 948, 606, 1), 0, 'arena cut-corner (948,606) coverage 0');
    assert.equal(evalCoverageFromTexels(seg6Rows, 1, 800, 700, 1), 1, 'profile interior (800,700) coverage 1');
    assert.equal(evalCoverageFromTexels(seg6Rows, 1, 948, 800, 1), 0, 'profile cut-corner (948,800) coverage 0');
    // 16 clip-flagged instances; slot0 = 15 arena items, slot1 = profile card.
    const clipped = clippedInstancesOf(seg6Draw);
    assert.equal(clipped.length, 16, '16 clip-flagged instances');
    const slotCounts = new Map();
    for (const inst of clipped) {
      const slot = inst.params[2];
      slotCounts.set(slot, (slotCounts.get(slot) || 0) + 1);
      const [cx, cy] = centerOf(inst.posSize);
      assert.equal(evalCoverageFromTexels(seg6Rows, slot, cx, cy, 1), 1,
        `instance at [${inst.posSize.map((v) => +v.toFixed(1))}] slot ${slot} center covered`);
    }
    assert.equal(slotCounts.get(0), 15, '15 arena-subtree instances share slot 0');
    assert.equal(slotCounts.get(1), 1, 'profile card keeps its own slot 1');
    assert.equal(seg6Draw.instances[15].params[2], 1, 'profile card background is slot 1');
    const exitParams = seg6Draw.instances[16].params;
    assert.equal(exitParams[3] & CLIP_FLAG, 0, 'unclipped exit button stays unclipped');
    assert.equal(exitParams[2], -1, 'unclipped exit button auxHandle untouched');
    // Every clipped instance's own center is inside its own item rect; the
    // profile card center is OUTSIDE the arena polygon (proves slots are not
    // aliased/cross-sampled).
    assert.equal(evalCoverageFromTexels(seg6Rows, 0, 800, 700, 1), 0, 'arena row does not cover profile center');

    // 2->1: brand slice again after the two-row table.
    drawPlanThroughRenderer(renderer, buildBrandPlan());
    assertPixelStoreEquals(env, foreign, 'after brand 2->1 draw');
    const brandAgain = mergedLastDraw(env);
    assert.equal(brandAgain.clipTextureDeleted, false);
    assert.equal(brandAgain.clipTexture, brandTexture, '2->1 slices keep the same capacity-16 texture live');
    assertPolygonClose(extractRowShape(brandAgain.clipTextureRows, 0).points, BRAND_POINTS, 'brand after 2->1');
    assert.equal(evalCoverageFromTexels(brandAgain.clipTextureRows, 0, 450, 350, 1), 1);
    assert.equal(evalCoverageFromTexels(brandAgain.clipTextureRows, 0, 568, 392, 1), 0);
    assert.equal(clippedInstancesOf(brandAgain).length, 1);
    const twoRowTexBeforeGrowth = brandAgain.clipTexture;

    // 1->17: capacity growth 16->32 rows recreates the texture; old texture is
    // deleted and never bound again, new texture is live with all 17 rows.
    drawPlanThroughRenderer(renderer, buildManyShapesPlan(17));
    assertPixelStoreEquals(env, foreign, 'after 17-shape draw');
    const manyDraw = mergedLastDraw(env);
    assert.equal(manyDraw.clipTextureDeleted, false, '17-shape draw samples a LIVE texture');
    assert.notEqual(manyDraw.clipTexture, twoRowTexBeforeGrowth, 'capacity growth 16->32 allocates a new texture');
    assert.equal(env.deletedTextures.has(twoRowTexBeforeGrowth), true, 'old 16-row texture deleted');
    assert.equal(env.deletedBindings.length, 0, 'zero bindTexture calls on deleted textures across all transitions');
    const manyRows = manyDraw.clipTextureRows;
    assert.equal(manyDraw.clipTextureHeight >= 17, true, `allocated >= 17 rows, got ${manyDraw.clipTextureHeight}`);
    assert.equal(clippedInstancesOf(manyDraw).length, 17);
    for (let i = 0; i < 17; i += 1) {
      const expectedBox = { x: 10 + i * 24, y: 10, w: 16, h: 16 };
      const expectedPoints = [[expectedBox.x, expectedBox.y], [expectedBox.x + 16, expectedBox.y], [expectedBox.x + 16, expectedBox.y + 16], [expectedBox.x, expectedBox.y + 16]];
      const rowShape = extractRowShape(manyRows, i);
      assert.equal(rowShape.kind, CLIP_SHAPE_KIND.POLYGON, `row ${i} polygon kind`);
      assertPolygonClose(rowShape.points, expectedPoints, `17-shape row ${i}`);
      assert.equal(evalCoverageFromTexels(manyRows, i, expectedBox.x + 8, expectedBox.y + 8, 1), 1, `17-shape row ${i} interior`);
      assert.equal(evalCoverageFromTexels(manyRows, i, expectedBox.x - 2, expectedBox.y + 8, 1), 0, `17-shape row ${i} outside`);
      const inst = manyDraw.instances[i];
      assert.equal(inst.params[3] & CLIP_FLAG, CLIP_FLAG, `instance ${i} clipped`);
      assert.equal(inst.params[2], i, `instance ${i} slot equals its polygon row`);
      const [cx, cy] = centerOf(inst.posSize);
      assert.equal(evalCoverageFromTexels(manyRows, inst.params[2], cx, cy, 1), 1, `instance ${i} covered by its slot`);
    }

    // 17->2: after growth the builder capacity is 32 rows, so the seg6 slice
    // refreshes rows in the SAME 32-row texture without shrinking/recreating.
    drawPlanThroughRenderer(renderer, buildSeg6Plan());
    assertPixelStoreEquals(env, foreign, 'after seg6 post-growth');
    const seg6Again = mergedLastDraw(env);
    assert.equal(seg6Again.clipTexture, manyDraw.clipTexture, 'post-growth slice reuses the capacity-32 texture');
    assert.equal(seg6Again.clipTextureDeleted, false);
    assertPolygonClose(extractRowShape(seg6Again.clipTextureRows, 0).points, ARENA_POINTS, 'post-growth row 0');
    assertPolygonClose(extractRowShape(seg6Again.clipTextureRows, 1).points, PROFILE_POINTS, 'post-growth row 1');
    assert.equal(evalCoverageFromTexels(seg6Again.clipTextureRows, 0, 800, 570, 1), 1);
    assert.equal(evalCoverageFromTexels(seg6Again.clipTextureRows, 0, 948, 606, 1), 0);
    assert.equal(evalCoverageFromTexels(seg6Again.clipTextureRows, 1, 800, 700, 1), 1);
    assert.equal(evalCoverageFromTexels(seg6Again.clipTextureRows, 1, 948, 800, 1), 0);

    // Whole-frame invariants.
    for (const draw of env.draws) {
      assert.equal(draw.clipTextureDeleted, false, 'no drawArraysInstanced ever samples a deleted clip texture');
    }
    assert.equal(env.deletedBindings.length, 0, 'never binds a deleted texture to any unit');
  } finally {
    renderer.endFrame();
    renderer.dispose();
  }
});

test('M1415 16->32 growth (17 shapes) and 33 shapes: every slot row valid and instance slot matches its polygon', () => {
  const foreign = threePixelStore();
  for (const shapeCount of [17, 33]) {
    const env = createInstrumentedGL(foreign);
    const renderer = createWebGL2Renderer({ gl: env.gl, width: 1000, height: 900, dpr: 1 });
    env.clearLog();
    renderer.beginFrame({ clear: false });
    try {
      const plan = buildManyShapesPlan(shapeCount);
      drawPlanThroughRenderer(renderer, plan);
      assertPixelStoreEquals(env, foreign, `${shapeCount} shapes after draw`);
      const draw = mergedLastDraw(env);
      assert.equal(draw.clipTextureDeleted, false);
      assert.equal(env.deletedBindings.length, 0);
      assert.equal(draw.instanceCount, shapeCount);
      assert.equal(clippedInstancesOf(draw).length, shapeCount);
      assert.ok(draw.clipTextureHeight >= shapeCount, `${shapeCount}: texture allocated for ${shapeCount} rows`);
      const rows = draw.clipTextureRows;
      for (let s = 0; s < shapeCount; s += 1) {
        const rowShape = extractRowShape(rows, s);
        assert.equal(rowShape.kind, CLIP_SHAPE_KIND.POLYGON, `${shapeCount}: row ${s} kind`);
        assert.equal(rowShape.pointCount, 4, `${shapeCount}: row ${s} vertex count`);
        const box = { x: 10 + s * 24, y: 10, w: 16, h: 16 };
        assertPolygonClose(rowShape.points, [
          [box.x, box.y], [box.x + 16, box.y], [box.x + 16, box.y + 16], [box.x, box.y + 16],
        ], `${shapeCount}: row ${s} points`);
        assert.equal(evalCoverageFromTexels(rows, s, box.x + 8, box.y + 8, 1), 1, `${shapeCount}: row ${s} interior coverage`);
        const other = (s + 1) % shapeCount;
        const otherBox = { x: 10 + other * 24, y: 10, w: 16, h: 16 };
        assert.equal(evalCoverageFromTexels(rows, s, otherBox.x + 8, otherBox.y + 8, 1), 0, `${shapeCount}: row ${s} does not cover slot ${other}`);
        const inst = draw.instances[s];
        assert.equal(inst.params[3] & CLIP_FLAG, CLIP_FLAG, `${shapeCount}: instance ${s} carries CLIP_PATH`);
        assert.equal(inst.params[2], s, `${shapeCount}: instance ${s} clip slot matches its polygon row`);
        const [cx, cy] = centerOf(inst.posSize);
        assert.equal(evalCoverageFromTexels(rows, inst.params[2], cx, cy, 1), 1, `${shapeCount}: instance ${s} covered by assigned slot`);
      }
      for (const d of env.draws) assert.equal(d.clipTextureDeleted, false);
    } finally {
      renderer.endFrame();
      renderer.dispose();
    }
  }
});

test('M1415 sequential slices: slice A brand (1 shape) then slice B seg6 (2 shapes) samples slice B polygons, not slice A stale rows', () => {
  const foreign = threePixelStore();
  const env = createInstrumentedGL(foreign);
  const renderer = createWebGL2Renderer({ gl: env.gl, width: 1000, height: 900, dpr: 1 });
  env.clearLog();
  renderer.beginFrame({ clear: false });
  try {
    // Slice A: one-shape brand polygon.
    drawPlanThroughRenderer(renderer, buildBrandPlan());
    const drawA = mergedLastDraw(env);
    assert.equal(drawA.clipTextureDeleted, false);
    assertPolygonClose(extractRowShape(drawA.clipTextureRows, 0).points, BRAND_POINTS, 'slice A row 0');
    assert.equal(evalCoverageFromTexels(drawA.clipTextureRows, 0, 450, 350, 1), 1, 'slice A brand interior');
    assert.equal(evalCoverageFromTexels(drawA.clipTextureRows, 0, 568, 392, 1), 0, 'slice A brand cut corner');
    const tableTexture = drawA.clipTexture;

    // A foreign Three-style draw between slices re-dirties UNPACK_* on the
    // shared context (the pytest drain path). Slice B must still upload with
    // the pinned tuple and sample its own polygons.
    env.setPixelStore(env.enums.UNPACK_FLIP_Y_WEBGL, true);
    env.setPixelStore(env.enums.UNPACK_ROW_LENGTH, 140);
    env.setPixelStore(env.enums.UNPACK_SKIP_ROWS, 1);
    env.setPixelStore(env.enums.UNPACK_SKIP_PIXELS, 2);
    const uploadStart = env.uploads.length;
    drawPlanThroughRenderer(renderer, buildSeg6Plan());
    assertPixelStoreEquals(env, foreign, 'slice B restores foreign pixel store');
    for (const up of env.uploads.slice(uploadStart)) assertTrackedUploadPinned(up, 'slice B upload');

    const drawB = mergedLastDraw(env);
    assert.equal(drawB.clipTextureDeleted, false, 'slice B clip texture live');
    assert.equal(drawB.clipTexture, tableTexture, 'slice B refreshes the same capacity-16 texture');
    const rowsB = drawB.clipTextureRows;
    assertPolygonClose(extractRowShape(rowsB, 0).points, ARENA_POINTS, 'slice B row 0 (arena)');
    assertPolygonClose(extractRowShape(rowsB, 1).points, PROFILE_POINTS, 'slice B row 1 (profile)');
    assert.equal(evalCoverageFromTexels(rowsB, 0, 800, 570, 1), 1, 'slice B arena interior');
    assert.equal(evalCoverageFromTexels(rowsB, 0, 948, 606, 1), 0, 'slice B arena cut corner');
    assert.equal(evalCoverageFromTexels(rowsB, 1, 800, 700, 1), 1, 'slice B profile interior');
    assert.equal(evalCoverageFromTexels(rowsB, 1, 948, 800, 1), 0, 'slice B profile cut corner');
    // Slice A's brand polygon (row 0 previously) is NOT what slice B samples:
    // the brand interior (450,350) is outside the arena polygon.
    assert.equal(evalCoverageFromTexels(rowsB, 0, 450, 350, 1), 0, 'slice B does not sample slice A brand polygon');
    const clippedB = clippedInstancesOf(drawB);
    assert.equal(clippedB.length, 16);
    for (const inst of clippedB) {
      const [cx, cy] = centerOf(inst.posSize);
      assert.equal(evalCoverageFromTexels(rowsB, inst.params[2], cx, cy, 1), 1, 'every slice B clip center covered by its own slot');
    }
    assert.equal(env.deletedBindings.length, 0);
  } finally {
    renderer.endFrame();
    renderer.dispose();
  }

  // Cross-frame ordering: seg6 first in a new frame still binds the live
  // table with its own polygons (no stale brand row from the prior frame).
  env.clearLog();
  const renderer2 = createWebGL2Renderer({ gl: env.gl, width: 1000, height: 900, dpr: 1 });
  env.clearLog();
  renderer2.beginFrame({ clear: false });
  try {
    drawPlanThroughRenderer(renderer2, buildSeg6Plan());
    const draw = mergedLastDraw(env);
    assert.equal(draw.clipTextureDeleted, false);
    assert.equal(evalCoverageFromTexels(draw.clipTextureRows, 0, 800, 570, 1), 1);
    assert.equal(evalCoverageFromTexels(draw.clipTextureRows, 1, 800, 700, 1), 1);
    assert.equal(evalCoverageFromTexels(draw.clipTextureRows, 0, 948, 606, 1), 0);
    assert.equal(evalCoverageFromTexels(draw.clipTextureRows, 1, 948, 800, 1), 0);
  } finally {
    renderer2.endFrame();
    renderer2.dispose();
  }
});

test('M1415 cross-slice ancestor clip inheritance: parent polygon box in slice 1, child text/box items in slice 2', () => {
  const env = createInstrumentedGL();
  const renderer = createWebGL2Renderer({ gl: env.gl, width: 1000, height: 900, dpr: 1 });
  env.clearLog();
  const { plan, glyphRectA, glyphRectB, childBoxRect } = buildProfileTextPlan();
  const profileResolved = clipExtrasFor(PROFILE_CSS, PROFILE_BOX).resolvedClipPath;

  // Plan-level tree ancestry metadata is published for clip-bearing plans.
  assert.ok(plan.nodeParentIds, 'plan publishes nodeParentIds');
  assert.ok(plan.nodeClipShapes, 'plan publishes nodeClipShapes');
  assert.equal(String(plan.nodeParentIds['101']), '100', 'profile card parent is root');
  assert.equal(String(plan.nodeParentIds['102']), '101', 'text node parent is profile card');
  assert.equal(String(plan.nodeParentIds['103']), '101', 'child box parent is profile card');
  assert.ok(plan.nodeClipShapes['101'], 'profile card is a clip owner');
  assertPolygonClose(plan.nodeClipShapes['101'].points, PROFILE_POINTS, 'nodeClipShapes[101]');

  // Descendant items keep clean legacy metadata (M745 pin: no resolvedClipPath
  // copied onto plain descendants); the renderer resolves their clip through
  // the plan-level tree ancestry maps below.
  const profileBgIndex = plan.items.findIndex((it) => it.nodeId === 101 && it.role === 'background');
  const glyphItems = plan.items.filter((it) => it.role === 'glyph');
  const childBoxItem = plan.items.find((it) => it.nodeId === 103);
  assert.ok(profileBgIndex >= 0);
  assert.equal(glyphItems.length, 2, 'two text glyph items');
  assert.ok(childBoxItem, 'child box item emitted');
  for (const it of [...glyphItems, childBoxItem]) {
    assert.equal(it.resolvedClipPath, undefined, `descendant item node ${it.nodeId} carries no own clip metadata`);
  }
  assert.ok(plan.items[profileBgIndex].resolvedClipPath, 'profile card keeps its own resolvedClipPath');

  // Slice 2 contains only the descendants: the ancestor box item is absent.
  const sliceStart = profileBgIndex + 1;
  const sliceItems = plan.items.slice(sliceStart);
  assert.equal(sliceItems.some((it) => it.nodeId === 101), false, 'ancestor box item is not in slice 2');
  assert.ok(sliceItems.some((it) => it.role === 'glyph'), 'glyph children are in slice 2');

  renderer.beginFrame({ clear: false });
  try {
    const atlasTexture = env.gl.createTexture();
    drawSliceThroughRenderer(renderer, plan, sliceStart, plan.items.length, {}, [atlasTexture]);
    const draw = mergedLastDraw(env);
    assert.equal(draw.clipTextureDeleted, false);
    assert.equal(draw.instanceCount, sliceItems.length);
    const clipped = clippedInstancesOf(draw);
    assert.equal(clipped.length, sliceItems.length, 'every slice-2 child item carries CLIP_PATH');
    const rows = draw.clipTextureRows;
    const slots = new Set();
    for (const inst of clipped) {
      const slot = inst.params[2];
      slots.add(slot);
      const [cx, cy] = centerOf(inst.posSize);
      assert.equal(evalCoverageFromTexels(rows, slot, cx, cy, 1), 1, 'child center is inside the ancestor polygon');
      assert.equal(evalCoverageFromTexels(rows, slot, 948, 800, 1), 0, 'profile cut corner outside point coverage 0');
    }
    assert.equal(slots.size, 1, 'all slice-2 children use the ancestor polygon slot');
    const slot = [...slots][0];
    const rowShape = extractRowShape(rows, slot);
    assert.equal(rowShape.kind, CLIP_SHAPE_KIND.POLYGON);
    assertPolygonClose(rowShape.points, PROFILE_POINTS, 'slice-2 clip slot polygon equals parent polygon');
    assertPolygonClose(rowShape.points, profileResolved.points, 'slice-2 clip slot polygon equals resolved parent');

    // Child glyph rects sit inside the polygon (all corners covered).
    const rects = [glyphRectA, glyphRectB, childBoxRect];
    for (const r of rects) {
      for (const [cornerX, cornerY] of [
        [r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h],
      ]) {
        assert.equal(evalCoverageFromTexels(rows, slot, cornerX, cornerY, 1), 1, `corner (${cornerX},${cornerY}) covered`);
      }
    }
    // CPU reference agrees with the texel coverage at the same probes.
    const resolvedForPx = { type: 'polygon', fillRule: 'nonzero', points: PROFILE_POINTS.map(([x, y]) => ({ x, y })) };
    assert.equal(clipShapeCoveragePx(resolvedForPx, 735, 651), 1);
    assert.equal(clipShapeCoveragePx(resolvedForPx, 948, 800), 0);
  } finally {
    renderer.endFrame();
    renderer.dispose();
  }
});

test('M1415 renderer tree ancestry: hand-built plan with nodeParentIds/nodeClipShapes resolves unseen ancestor and ignores overlapping fixed sibling', () => {
  const env = createInstrumentedGL();
  const renderer = createWebGL2Renderer({ gl: env.gl, width: 1000, height: 900, dpr: 1 });
  env.clearLog();
  const sidebarExtras = clipExtrasFor(SIDEBAR_CSS, SIDEBAR_BOX);
  const sidebarShape = sidebarExtras.resolvedClipPath;

  // Slice items: a child box inside the (absent) clipped sidebar + a
  // full-width fixed bar sibling whose bbox overlaps the sidebar's bbox.
  // Neither item carries resolvedClipPath; only the plan-level tree maps say
  // the child (202) descends from the clip owner (201) and the bar (203) is
  // a sibling under the root (100).
  const childItem = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 202,
    rect: [650, 600, 100, 60],
    color: [0, 1, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
  };
  const barItem = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 203,
    rect: [0, 821, 1000, 79],
    color: [0.05, 0.06, 0.08, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
  };
  const items = [childItem, barItem];
  const nodeParentIds = { 100: -1, 201: 100, 202: 201, 203: 100 };
  const nodeClipShapes = { 201: sidebarShape };
  const packed = packRenderPlan({ items });
  const view = {
    items,
    itemCount: items.length,
    instances: packed.buffer,
    count: items.length,
    instanceCount: items.length,
    nodeParentIds,
    nodeClipShapes,
  };
  renderer.beginFrame({ clear: false });
  try {
    renderer.drawPlan(view, packed, {});
    const draw = mergedLastDraw(env);
    assert.equal(draw.instanceCount, 2);
    const childInst = draw.instances[0];
    const barInst = draw.instances[1];
    assert.equal(childInst.params[3] & CLIP_FLAG, CLIP_FLAG, 'child resolved through real ancestry');
    assert.equal(childInst.params[2], 0, 'child clip slot is the ancestor polygon row');
    assert.equal(barInst.params[3] & CLIP_FLAG, 0, 'overlapping fixed sibling inherits NO clip');
    assert.equal(barInst.params[2], -1, 'bar auxHandle untouched');
    const rows = draw.clipTextureRows;
    assertPolygonClose(extractRowShape(rows, 0).points, SIDEBAR_POINTS, 'ancestor polygon row 0');
    assert.equal(evalCoverageFromTexels(rows, 0, 700, 630, 1), 1, 'child box center covered by ancestor polygon');
    // The bar center (500,860) is outside the sidebar polygon: clipping it
    // with the sidebar shape (the old bbox heuristic false positive) would
    // discard the bar's background.
    assert.equal(evalCoverageFromTexels(rows, 0, 500, 860, 1), 0, 'bar center outside sidebar polygon');
  } finally {
    renderer.endFrame();
    renderer.dispose();
  }
});

test('M1415 backdrop-blur items carry resolved clip geometry (own clip-path and inherited ancestor) for the blur pass mask', () => {
  const root = el(500, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const clipped = el(501, { x: 0, y: 0, w: 1000, h: 900 }, {}, [
    el(502, { x: 620, y: 620, w: 320, h: 190 }, { bgColor: [0, 0, 0, 0.2], backdropBlur: 8 }, []),
  ]);
  const ownClipNode = el(503, PROFILE_BOX, { bgColor: [0, 0, 0, 0.2], backdropBlur: 6 }, []);
  root.childNodes.push(clipped, ownClipNode);
  const extras = new Map([
    [clipped, clipExtrasFor(SIDEBAR_CSS, SIDEBAR_BOX)],
    [ownClipNode, clipExtrasFor(PROFILE_CSS, PROFILE_BOX)],
  ]);
  const plan = buildDomPlan(root, extras);
  const blurItems = plan.items.filter((it) => it.kind === RENDER_KIND.BACKDROP_BLUR);
  assert.equal(blurItems.length, 2, 'two backdrop-blur items');

  // Child backdrop-blur inherits the ancestor sidebar polygon.
  const inheritedBlur = blurItems.find((it) => it.nodeId === 502);
  assert.ok(inheritedBlur.resolvedClipPath, 'child backdrop-blur item carries inherited resolvedClipPath');
  assertPolygonClose(inheritedBlur.resolvedClipPath.points, SIDEBAR_POINTS, 'inherited blur clip polygon');
  const inheritedMirror = plan.backdropBlurs.find((b) => b.nodeId === 502);
  assert.ok(inheritedMirror && inheritedMirror.resolvedClipPath, 'backdropBlurs mirror carries inherited resolvedClipPath');
  assertPolygonClose(inheritedMirror.resolvedClipPath.points, SIDEBAR_POINTS, 'mirror inherited clip polygon');

  // Own clip-path backdrop-blur carries its own polygon.
  const ownBlur = blurItems.find((it) => it.nodeId === 503);
  assert.ok(ownBlur.resolvedClipPath, 'own-clip backdrop-blur item carries resolvedClipPath');
  assertPolygonClose(ownBlur.resolvedClipPath.points, PROFILE_POINTS, 'own blur clip polygon');
  const ownMirror = plan.backdropBlurs.find((b) => b.nodeId === 503);
  assert.ok(ownMirror && ownMirror.resolvedClipPath, 'backdropBlurs mirror carries own resolvedClipPath');
  assertPolygonClose(ownMirror.resolvedClipPath.points, PROFILE_POINTS, 'mirror own clip polygon');

  // clip-free plans keep their prior field set (no ancestry maps).
  const plainRoot = el(600, { x: 0, y: 0, w: 100, h: 100 }, {});
  plainRoot.childNodes.push(el(601, { x: 0, y: 0, w: 50, h: 50 }, { bgColor: [1, 0, 0, 1] }, []));
  const plainPlan = buildDomPlan(plainRoot, null);
  assert.equal('nodeParentIds' in plainPlan, false, 'clip-free plans publish no ancestry maps');
  assert.equal('nodeClipShapes' in plainPlan, false);
});

test('M1415 clip table row layout: polygon vertices live at texel (1+2i, slot) and CPU coverage matches the texel evaluator', () => {
  // Guard the shader data layout contract for slot>=1 (texelFetch column
  // coordinates) on both convex and concave polygons.
  const concave = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [[0, 0], [100, 0], [100, 100], [50, 40], [0, 100]],
  };
  const builder = new ClipShapeTableBuilder();
  builder.addShape({ type: 'polygon', fillRule: 'nonzero', points: ARENA_POINTS.map(([x, y]) => [x, y]) });
  builder.addShape(concave);
  const descriptor = builder.build();
  assert.equal(descriptor.width, CLIP_TABLE_WIDTH);
  assert.equal(descriptor.height, 2);
  const rowBase = CLIP_TABLE_WIDTH * 4;
  assert.equal(descriptor.data[rowBase], CLIP_SHAPE_KIND.POLYGON, 'slot 1 row starts at slot*width');
  assert.equal(descriptor.data[rowBase + 2], 5, 'slot 1 polygon header pointCount');
  assert.deepEqual(Array.from(descriptor.data.slice(rowBase + 4, rowBase + 6)), [0, 0], 'slot 1 vertex 0 at texel (1,1)');
  assert.deepEqual(Array.from(descriptor.data.slice(rowBase + 12, rowBase + 14)), [100, 0], 'slot 1 vertex 1 at texel (3,1)');
  assert.equal(clipShapeCoveragePx(concave, 20, 30), 1, 'concave interior (left horn) covered');
  assert.equal(clipShapeCoveragePx(concave, 80, 30), 1, 'concave interior (right horn) covered');
  assert.equal(clipShapeCoveragePx(concave, 50, 70), 0, 'concave notch outside');
  assert.equal(clipShapeCoveragePx(concave, 50, 20), 1, 'concave interior above notch');
  // Same probes through the uploaded texel evaluator (single-row upload).
  const env = createInstrumentedGL();
  const res = ensureClipTableGLTexture(env.gl, descriptor, {});
  const rows = res.texture.texRows;
  assert.equal(evalCoverageFromTexels(rows, 1, 20, 30, 1), 1);
  assert.equal(evalCoverageFromTexels(rows, 1, 80, 30, 1), 1);
  assert.equal(evalCoverageFromTexels(rows, 1, 50, 70, 1), 0);
  assert.equal(evalCoverageFromTexels(rows, 1, 50, 20, 1), 1);
  assert.equal(evalCoverageFromTexels(rows, 0, 800, 570, 1), 1);
  assert.equal(evalCoverageFromTexels(rows, 0, 948, 606, 1), 0);
});

test('M1415 draw-slice plan view preserves tree ancestry maps for sliced draws', () => {
  // Guard against future slice helpers dropping the ancestry fields: a
  // createDrawRenderPlan view and a manual slice keep nodeParentIds /
  // nodeClipShapes so descendants are still clipped after slicing.
  const { plan } = buildProfileTextPlan();
  const drawView = createDrawRenderPlan(plan);
  assert.ok(drawView.nodeParentIds, 'createDrawRenderPlan keeps nodeParentIds');
  assert.ok(drawView.nodeClipShapes, 'createDrawRenderPlan keeps nodeClipShapes');
  const start = plan.items.findIndex((it) => it.nodeId === 101) + 1;
  const env = createInstrumentedGL();
  const renderer = createWebGL2Renderer({ gl: env.gl, width: 1000, height: 900, dpr: 1 });
  env.clearLog();
  renderer.beginFrame({ clear: false });
  try {
    // Even if the sliced items were stripped of their stamped resolvedClipPath,
    // the plan-level tree maps resolve the ancestor polygon in another slice.
    const items = plan.items.slice(start).map((it) => {
      const copy = { ...it };
      delete copy.resolvedClipPath;
      delete copy.clipBox;
      return copy;
    });
    const packed = packRenderPlan({ items });
    const atlasTexture = env.gl.createTexture();
    const view = {
      ...drawView,
      items,
      itemCount: items.length,
      instances: packed.buffer,
      count: items.length,
      instanceCount: items.length,
      textures: [atlasTexture],
    };
    renderer.drawPlan(view, packed, {});
    const draw = mergedLastDraw(env);
    const clipped = clippedInstancesOf(draw);
    assert.equal(clipped.length, items.length, 'tree ancestry resolves every stripped descendant');
    const rows = draw.clipTextureRows;
    for (const inst of clipped) {
      const slot = inst.params[2];
      assertPolygonClose(extractRowShape(rows, slot).points, PROFILE_POINTS, 'resolved ancestor polygon row');
      const [cx, cy] = centerOf(inst.posSize);
      assert.equal(evalCoverageFromTexels(rows, slot, cx, cy, 1), 1);
    }
  } finally {
    renderer.endFrame();
    renderer.dispose();
  }
});
