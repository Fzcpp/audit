// M1473: unbounded dynamic clip polygon table (no 64-point cap).
//
// Pure Node (mock GL only, no browser). Covers:
//  1. constants/buckets: MAX_CLIP_POLYGON_POINTS = 4096 domain ceiling,
//     DEFAULT_CLIP_POLYGON_CAPACITY = 64 base bucket, CLIP_TABLE_WIDTH = 129,
//     clipTableWidthTexelsForMaxPoints power-of-two bucket widths, and the
//     shader loop ceiling + texelFetch addressing contract;
//  2. packing 3..4096 vertex polygons (gear / self-intersecting star) without
//     dropping or truncating, including mid-frame width growth that re-lays
//     out earlier rows and the last vertex texels 4080..4095 of a 4096-gon;
//  3. a pure-JS interpreter mirroring the GLSL clipShapeCoverage polygon loop
//     and texel addressing over the packed Float32Array table, checked against
//     an independent analytic point-in-polygon for 65..4096 vertices,
//     nonzero vs evenodd, and mutation-sensitive probes where vertices beyond
//     index 64 decide containment;
//  4. per-frame dynamic width growth: frame 1 (12-gon) -> frame 2 (300-gon)
//     widens + reallocates + re-uploads, frame 3 (20-gon) keeps the grown
//     width without reallocating, all draws sample correct slots;
//  5. M1415/M1462 preservation during width growth and growth failure: UNPACK
//     pin/restore, borrowed unit binding restore, deleted-texture safety, and
//     draw-time binding cache invalidation;
//  6. >4096 vertices fail fast with RangeError code
//     CLIP_POLYGON_POINTS_EXCEEDED (never an unclipped instance), plus
//     MAX_TEXTURE_SIZE resource-exhaustion RangeError CLIP_TABLE_TEXTURE_TOO_LARGE.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLIP_POLYGON_POINTS_EXCEEDED,
  ClipShapeTableBuilder,
  RenderBatcher,
  beginTableDrawPass,
  bindDrawTableTextures,
  clipShapeCoveragePx,
  createInstanceFields,
  endTableDrawPass,
  ensureClipTableGLTexture,
  getTableDrawBindings,
  groupInstances,
  normalizeResolvedClipShape,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import {
  CLIP_FILL_RULE,
  CLIP_SHAPE_KIND,
  CLIP_TABLE_LAYOUT,
  CLIP_TABLE_WIDTH,
  DEFAULT_CLIP_POLYGON_CAPACITY,
  INSTANCE_FLAGS,
  MAIN_FRAGMENT_SHADER,
  MAX_CLIP_POLYGON_POINTS,
  TEXTURE_UNIT_CLIP,
  clipTableWidthTexelsForMaxPoints,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const TAU = Math.PI * 2;
const CLIP_FLAG = INSTANCE_FLAGS.CLIP_PATH;
const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;

const UNPACK_ENUMS = Object.freeze({
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

function gcd(a, b) {
  let x = a;
  let y = b;
  while (y) {
    [x, y] = [y, x % y];
  }
  return x;
}

// Non-convex gear/star with alternating outer/inner radii (simple polygon).
function gearPolygon(vertexCount, { cx = 0, cy = 0, outerRadius = 100, innerRadius = 70, phase = 0 } = {}) {
  const points = [];
  for (let i = 0; i < vertexCount; i += 1) {
    const angle = phase + (TAU * i) / vertexCount;
    const radius = i % 2 === 0 ? outerRadius : innerRadius;
    points.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]);
  }
  return points;
}

// Self-intersecting regular star polygon {n/step}: vertices ordered by
// stepping around the circumcircle by `step` (gcd(step, n) must be 1).
function starPolygon(vertexCount, step, { cx = 0, cy = 0, radius = 100, phase = 0 } = {}) {
  assert.equal(gcd(step, vertexCount), 1, `step ${step} must be coprime with ${vertexCount}`);
  const points = [];
  for (let i = 0; i < vertexCount; i += 1) {
    const angle = phase + (TAU * ((i * step) % vertexCount)) / vertexCount;
    points.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]);
  }
  return points;
}

// Double-wound simple polygon: an even vertex count split into two identical
// loops (winding number 2 at the interior -> nonzero inside, evenodd outside).
function doubleWoundPolygon(vertexCount, opts = {}) {
  assert.equal(vertexCount % 2, 0);
  const half = gearPolygon(vertexCount / 2, opts);
  return [...half, ...half.map(([x, y]) => [x, y])];
}

// Rectangle perimeter polygon with n vertices evenly spaced clockwise from
// (0, 0). With n = 100 and w=200,h=100 the first 64 vertices stop at the
// bottom edge (122, 100) and close straight back to (0, 0), cutting off the
// lower-left corner; vertices 64..99 restore it.
function perimeterPolygon(vertexCount, { width: w = 200, height: h = 100 } = {}) {
  const perimeter = 2 * (w + h);
  const points = [];
  for (let i = 0; i < vertexCount; i += 1) {
    const s = (perimeter * i) / vertexCount;
    let x;
    let y;
    if (s <= w) {
      x = s;
      y = 0;
    } else if (s <= w + h) {
      x = w;
      y = s - w;
    } else if (s <= 2 * w + h) {
      x = w - (s - w - h);
      y = h;
    } else {
      x = 0;
      y = h - (s - 2 * w - h);
    }
    points.push([x, y]);
  }
  return points;
}

function polygonShape(points, fillRule = 'nonzero') {
  return { type: 'polygon', fillRule, points: points.map(([x, y]) => ({ x, y })) };
}

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function paramsAt(data, index) {
  const base = index * INSTANCE_STRIDE_FLOATS + OFF_PARAMS;
  return [data[base], data[base + 1], data[base + 2], data[base + 3]];
}

// ---------------------------------------------------------------------------
// Pure-JS reference interpreters
// ---------------------------------------------------------------------------

// Independent analytic point-in-polygon from the source vertex list (plain
// ray casting / winding number; never reads the packed table).
function independentPointInPolygon(points, fillRule, px, py) {
  let inside = false;
  let winding = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (fillRule === 'evenodd') {
      if ((yj > py) !== (yi > py) && px < ((xi - xj) * (py - yj)) / (yi - yj) + xj) inside = !inside;
    } else {
      const cross = (px - xj) * (yi - yj) - (py - yj) * (xi - xj);
      if (yj <= py) {
        if (yi > py && cross > 0) winding += 1;
      } else if (yi <= py && cross < 0) winding -= 1;
    }
  }
  return fillRule === 'evenodd' ? inside : winding !== 0;
}

function independentPolygonSignedDistance(points, fillRule, px, py) {
  let minDist = Infinity;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [ax, ay] = points[j];
    const [bx, by] = points[i];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.min(1, Math.max(0, t));
    const dist = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (dist < minDist) minDist = dist;
  }
  return independentPointInPolygon(points, fillRule, px, py) ? -minDist : minDist;
}

function independentCoverage(points, fillRule, px, py, dpr = 1) {
  const d = independentPolygonSignedDistance(points, fillRule, px, py);
  return Math.min(1, Math.max(0, 0.5 - d * dpr));
}

// Literal transliteration of the clipShapeCoverage() polygon branch in
// shaders.mjs (M1473): header texel row[0..3] = [kind, fillRule, pointCount, 0],
// vertex i at texel (1 + 2i) -> row[(1 + 2i) * 4], non-constant loop bound
// loopN = n = min(pointCount, ceiling) (equivalent to iterating [0, n)). Asserts
// every fetched texel stays inside the row bounds (no row-width overlap).
function evalPolygonCoverageFromRow(row, px, py, dpr = 1) {
  const kind = Math.round(row[0]);
  assert.equal(kind, CLIP_SHAPE_KIND.POLYGON, 'row header kind is polygon');
  const fillRule = Math.round(row[1]);
  const pointCount = Math.round(row[2]);
  if (pointCount < 3) return 0;
  const n = Math.min(pointCount, MAX_CLIP_POLYGON_POINTS);
  const texelXY = (index) => {
    const base = (1 + index * 2) * 4;
    assert.ok(base + 1 < row.length, `vertex ${index} texel (${1 + index * 2}) within row of ${row.length / 4} texels`);
    return [row[base], row[base + 1]];
  };
  let minDist = 1e9;
  let inside = false;
  let winding = 0;
  let [prevX, prevY] = texelXY(n - 1);
  for (let i = 0; i < MAX_CLIP_POLYGON_POINTS; i += 1) {
    if (i >= n) break;
    const [curX, curY] = texelXY(i);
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

// Evaluation over a ClipShapeTableBuilder descriptor (row stride = width texels).
function evalClipCoverageFromTable(table, slot, px, py, dpr = 1) {
  const rowBase = slot * table.width * 4;
  const row = table.data.subarray(rowBase, rowBase + table.width * 4);
  return evalPolygonCoverageFromRow(row, px, py, dpr);
}

// Evaluation over an uploaded mock-GL texture (texelFetch(x, slot) reads
// texRows[slot] at column x).
function evalClipCoverageFromTexture(texture, slot, px, py, dpr = 1) {
  assert.ok(texture && texture.texRows && texture.texRows[slot], `texture row ${slot} uploaded`);
  return evalPolygonCoverageFromRow(texture.texRows[slot], px, py, dpr);
}

function texelOfTexture(texture, slot, x) {
  const row = texture.texRows[slot];
  const base = x * 4;
  return [row[base], row[base + 1], row[base + 2], row[base + 3]];
}

// Verify one packed polygon row in a descriptor: header kind/fillRule/count
// plus every vertex at shader texel address (1 + 2i, slot).
function verifyPolygonRow(table, slot, points, fillRule, label, { reserveCheck = true } = {}) {
  const data = table.data;
  const width = table.width;
  const rowBase = slot * width * 4;
  assert.equal(Math.round(data[rowBase]), CLIP_SHAPE_KIND.POLYGON, `${label}: kind`);
  assert.equal(
    Math.round(data[rowBase + 1]),
    fillRule === 'evenodd' ? CLIP_FILL_RULE.EVENODD : CLIP_FILL_RULE.NONZERO,
    `${label}: fillRule`,
  );
  assert.equal(Math.round(data[rowBase + 2]), points.length, `${label}: pointCount preserved exactly`);
  assert.equal(data[rowBase + 3], 0, `${label}: header w zero`);
  for (let i = 0; i < points.length; i += 1) {
    const texel = 1 + i * 2;
    assert.ok(texel < width, `${label}: vertex ${i} texel ${texel} within row width ${width}`);
    const base = rowBase + texel * 4;
    assert.ok(
      Math.abs(data[base] - points[i][0]) <= 2e-4 && Math.abs(data[base + 1] - points[i][1]) <= 2e-4,
      `${label}: vertex ${i} expected (${points[i][0]}, ${points[i][1]}) got (${data[base]}, ${data[base + 1]})`,
    );
    assert.equal(data[base + 2], 0, `${label}: vertex ${i} texel z zero`);
    assert.equal(data[base + 3], 0, `${label}: vertex ${i} texel w zero`);
    if (reserveCheck && (i < 2 || i === points.length - 1 || i === 63 || i === 64)) {
      const reserved = rowBase + (texel + 1) * 4;
      assert.ok(reserved + 3 < (slot + 1) * width * 4, `${label}: reserved texel for vertex ${i} within row`);
      assert.deepEqual(
        [data[reserved], data[reserved + 1], data[reserved + 2], data[reserved + 3]],
        [0, 0, 0, 0],
        `${label}: reserved texel for vertex ${i} zeroed`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Instrumented mock GL: UNPACK pixel store, texture storage/upload tracking,
// row texel model, deleted-texture binding guard.
// ---------------------------------------------------------------------------

function threePixelStore() {
  return {
    [UNPACK_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
    [UNPACK_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
    [UNPACK_ENUMS.UNPACK_ROW_LENGTH]: 140,
    [UNPACK_ENUMS.UNPACK_SKIP_ROWS]: 1,
    [UNPACK_ENUMS.UNPACK_SKIP_PIXELS]: 2,
    [UNPACK_ENUMS.UNPACK_ALIGNMENT]: 8,
  };
}

function createClipGL({ pixelStore = {}, maxTextureSize = undefined } = {}) {
  const gl = createMockGL2();
  Object.assign(gl, UNPACK_ENUMS);
  const store = {
    [UNPACK_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
    [UNPACK_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
    [UNPACK_ENUMS.UNPACK_ROW_LENGTH]: 0,
    [UNPACK_ENUMS.UNPACK_SKIP_ROWS]: 0,
    [UNPACK_ENUMS.UNPACK_SKIP_PIXELS]: 0,
    [UNPACK_ENUMS.UNPACK_ALIGNMENT]: 4,
    ...pixelStore,
  };
  const deleted = new Set();
  const events = { storage: [], uploads: [], deleted: [], deletedBinds: [] };

  const origPixelStorei = gl.pixelStorei.bind(gl);
  const origGetParameter = gl.getParameter.bind(gl);
  const origDeleteTexture = gl.deleteTexture.bind(gl);
  const origBindTexture = gl.bindTexture.bind(gl);
  const origTexStorage2D = gl.texStorage2D.bind(gl);
  const origTexSubImage2D = gl.texSubImage2D.bind(gl);

  const activeTextureObj = () => {
    const unitMap = gl.state.textureUnits.get(gl.state.activeTextureUnit);
    return unitMap ? (unitMap[gl.TEXTURE_2D] || null) : null;
  };

  gl.pixelStorei = (pname, value) => {
    store[pname] = value;
    return origPixelStorei(pname, value);
  };
  gl.getParameter = (pname) => {
    const orig = origGetParameter(pname);
    if (Object.prototype.hasOwnProperty.call(store, pname)) return store[pname];
    if (maxTextureSize !== undefined && pname === gl.MAX_TEXTURE_SIZE) return maxTextureSize;
    return orig;
  };
  gl.deleteTexture = (tex) => {
    if (tex) {
      deleted.add(tex);
      events.deleted.push(tex);
    }
    return origDeleteTexture(tex);
  };
  gl.bindTexture = (target, tex) => {
    if (tex && deleted.has(tex)) {
      events.deletedBinds.push({ unit: gl.state.activeTextureUnit - gl.TEXTURE0, tex });
    }
    return origBindTexture(target, tex);
  };
  gl.texStorage2D = (target, levels, internalFormat, width, height) => {
    const result = origTexStorage2D(target, levels, internalFormat, width, height);
    const tex = activeTextureObj();
    if (tex) {
      tex.texRows = Array.from({ length: height }, () => new Float32Array(width * 4));
    }
    events.storage.push({ tex, width, height, levels, internalFormat });
    return result;
  };
  gl.texSubImage2D = (...args) => {
    const [, , xoffset, yoffset, width, height, , , pixels] = args;
    const tex = activeTextureObj();
    const snapshot = {
      flipY: store[UNPACK_ENUMS.UNPACK_FLIP_Y_WEBGL],
      premultiply: store[UNPACK_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL],
      rowLength: store[UNPACK_ENUMS.UNPACK_ROW_LENGTH],
      skipRows: store[UNPACK_ENUMS.UNPACK_SKIP_ROWS],
      skipPixels: store[UNPACK_ENUMS.UNPACK_SKIP_PIXELS],
      alignment: store[UNPACK_ENUMS.UNPACK_ALIGNMENT],
    };
    events.uploads.push({
      tex,
      width,
      height,
      xoffset,
      yoffset,
      ...snapshot,
      dataLength: pixels ? pixels.length : 0,
    });
    const result = origTexSubImage2D(...args);
    const tight = snapshot.flipY === false
      && snapshot.rowLength === 0
      && snapshot.skipRows === 0
      && snapshot.skipPixels === 0;
    if (tex && tex.texRows && pixels && tight) {
      for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
        const dstRow = yoffset + rowIndex;
        if (dstRow < 0 || dstRow >= tex.texRows.length) continue;
        const dst = tex.texRows[dstRow];
        const srcBase = rowIndex * width * 4;
        const copyFloats = Math.min(width * 4, dst.length);
        for (let k = 0; k < copyFloats; k += 1) {
          const v = pixels[srcBase + k];
          dst[k] = typeof v === 'number' && Number.isFinite(v) ? v : 0;
        }
      }
    }
    return result;
  };

  return {
    gl,
    store,
    events,
    deleted,
    unitBinding: (unitIndex) => {
      const units = gl.state.textureUnits.get(gl.TEXTURE0 + unitIndex);
      return units ? (units[gl.TEXTURE_2D] || null) : null;
    },
    clearEvents: () => {
      events.storage.length = 0;
      events.uploads.length = 0;
      events.deleted.length = 0;
      events.deletedBinds.length = 0;
    },
  };
}

function assertUploadPinned(upload, label) {
  assert.equal(upload.flipY, false, `${label}: UNPACK_FLIP_Y_WEBGL pinned false at upload`);
  assert.equal(upload.premultiply, false, `${label}: UNPACK_PREMULTIPLY_ALPHA_WEBGL pinned false`);
  assert.equal(upload.rowLength, 0, `${label}: UNPACK_ROW_LENGTH pinned 0`);
  assert.equal(upload.skipRows, 0, `${label}: UNPACK_SKIP_ROWS pinned 0`);
  assert.equal(upload.skipPixels, 0, `${label}: UNPACK_SKIP_PIXELS pinned 0`);
  assert.equal(upload.alignment, 4, `${label}: UNPACK_ALIGNMENT pinned 4`);
}

function assertPixelStoreEquals(env, expected, label) {
  for (const [name, enumValue] of Object.entries(UNPACK_ENUMS)) {
    if (!Object.prototype.hasOwnProperty.call(expected, enumValue)) continue;
    assert.equal(env.store[enumValue], expected[enumValue], `${label}: ${name} restored to ${expected[enumValue]}`);
  }
}

// ---------------------------------------------------------------------------
// 1. Constants, width buckets, shader seam
// ---------------------------------------------------------------------------

test('M1473 constants: 4096-point domain ceiling, 64-point base bucket, dynamic row widths, shader loop ceiling', () => {
  assert.equal(MAX_CLIP_POLYGON_POINTS, 4096, 'domain ceiling matches side-records/clip-path');
  assert.equal(DEFAULT_CLIP_POLYGON_CAPACITY, 64, 'base capacity bucket kept for legacy 129-texel rows');
  assert.equal(CLIP_TABLE_LAYOUT.TEXELS_PER_HEADER, 1, 'header is 1 texel');
  assert.equal(CLIP_TABLE_LAYOUT.POLYGON_TEXELS_PER_POINT, 2, '2 texels per polygon point (vertex + reserved)');
  assert.equal(CLIP_TABLE_WIDTH, 1 + 2 * DEFAULT_CLIP_POLYGON_CAPACITY);
  assert.equal(CLIP_TABLE_WIDTH, 129);

  const expected = [
    [0, 129], [1, 129], [3, 129], [64, 129],
    [65, 257], [128, 257],
    [129, 513], [256, 513],
    [257, 1025], [300, 1025], [512, 1025],
    [513, 2049], [1024, 2049],
    [1025, 4097], [2048, 4097],
    [2049, 8193], [4096, 8193],
  ];
  for (const [points, width] of expected) {
    assert.equal(clipTableWidthTexelsForMaxPoints(points), width, `width for ${points} points`);
  }
  for (const bad of [-1, NaN, Infinity, 4097, 4096.5]) {
    assert.throws(
      () => clipTableWidthTexelsForMaxPoints(bad),
      (err) => err instanceof RangeError,
      `clipTableWidthTexelsForMaxPoints(${String(bad)}) must throw`,
    );
  }

  // Shader seam: loop bound is the non-constant local loopN = n (n = header
  // point count clamped to the 4096 domain constant, no early-break needed);
  // the old constant MAX_CLIP_POINTS loop and the 64-point loop are both gone.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int MAX_CLIP_POINTS = 4096;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int n = min(pointCount, MAX_CLIP_POINTS);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int loopN = n;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < loopN; i++) {'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < MAX_CLIP_POINTS; i++)'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('if (i >= n) break;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (pointCount < 3) return 0.0;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec2 cur = texelFetch(uClipTable, ivec2(1 + i * 2, slot), 0).xy;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec2 prev = texelFetch(uClipTable, ivec2(1 + (n - 1) * 2, slot), 0).xy;'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < n; i++)'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('MAX_CLIP_POINTS = 64;'));

  // Structural syntax sanity: braces and parens balance once line comments
  // are stripped from the fragment source.
  const stripped = MAIN_FRAGMENT_SHADER.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n');
  const count = (src, re) => (src.match(re) || []).length;
  assert.equal(count(stripped, /\{/g), count(stripped, /\}/g), 'fragment shader braces balanced');
  assert.equal(count(stripped, /\(/g), count(stripped, /\)/g), 'fragment shader parens balanced');
});

// ---------------------------------------------------------------------------
// 2. Packing 3..4096 vertex polygons: no drop, no truncation, re-layout
// ---------------------------------------------------------------------------

test('M1473 packing: 3/64/65/128/257/1024/4096-vertex polygons pack in full through mid-frame width growth', () => {
  const specs = [
    { name: 'triangle3', points: [[10, 10], [110, 10], [60, 110]], fillRule: 'nonzero', width: 129, capacity: 64 },
    { name: 'gear64', points: gearPolygon(64), fillRule: 'nonzero', width: 129, capacity: 64 },
    { name: 'star65', points: starPolygon(65, 2), fillRule: 'nonzero', width: 257, capacity: 128 },
    { name: 'gear128', points: gearPolygon(128), fillRule: 'evenodd', width: 257, capacity: 128 },
    { name: 'star257', points: starPolygon(257, 2), fillRule: 'nonzero', width: 1025, capacity: 512 },
    { name: 'gear1024', points: gearPolygon(1024), fillRule: 'evenodd', width: 2049, capacity: 1024 },
    { name: 'gear4096', points: gearPolygon(4096), fillRule: 'nonzero', width: 8193, capacity: 4096 },
  ];
  const builder = new ClipShapeTableBuilder();
  const slots = [];
  for (const spec of specs) {
    const slot = builder.addShape(polygonShape(spec.points, spec.fillRule));
    assert.ok(slot >= 0, `${spec.name}: non-null clip slot (never dropped)`);
    assert.equal(slot, slots.length, `${spec.name}: sequential slot`);
    slots.push(slot);
    const desc = builder.build();
    assert.equal(desc.width, spec.width, `${spec.name}: row width bucket`);
    assert.equal(desc.width, clipTableWidthTexelsForMaxPoints(spec.points.length));
    assert.equal(desc.maxPolygonPoints, spec.capacity, `${spec.name}: capacity bucket`);
    assert.equal(builder.capacityPoints, spec.capacity);
    assert.equal(desc.height, slots.length);
  }

  const table = builder.build();
  const width = table.width;
  assert.equal(width, 8193, 'final row width for 4096-point capacity');
  assert.equal(table.maxPolygonPoints, 4096);
  assert.equal(table.shapeCount, 7);
  assert.equal(table.data.length, 16 * width * 4, 'backing array keeps 16-row capacity at new stride');

  for (let s = 0; s < specs.length; s += 1) {
    const spec = specs[s];
    verifyPolygonRow(table, s, spec.points, spec.fillRule, spec.name);
  }

  // 65-gon vertex 64 lives past the legacy 64-point row bound (texel 129 >
  // old 128), and the 4096-gon's final vertices 4080..4095 are all present at
  // the exact shader texel address (1 + 2i, slot).
  const star65Slot = slots[2];
  assert.equal(1 + 64 * 2, 129);
  const star65Base = star65Slot * width * 4 + 129 * 4;
  assert.ok(Math.abs(table.data[star65Base] - specs[2].points[64][0]) <= 2e-4);
  assert.ok(Math.abs(table.data[star65Base + 1] - specs[2].points[64][1]) <= 2e-4);

  const bigSlot = slots[6];
  const bigPoints = specs[6].points;
  assert.equal(1 + 4095 * 2, 8191, 'last vertex texel column');
  assert.ok(8191 < width && 8191 + 1 < width, 'last vertex + reserved texel fit the row');
  for (let i = 4080; i <= 4095; i += 1) {
    const base = bigSlot * width * 4 + (1 + i * 2) * 4;
    assert.ok(
      Math.abs(table.data[base] - bigPoints[i][0]) <= 2e-4 && Math.abs(table.data[base + 1] - bigPoints[i][1]) <= 2e-4,
      `4096-gon vertex ${i} packed at texel ${1 + i * 2}`,
    );
  }
  // Reserved texel paired with the very last vertex (texel 8192 == width-1).
  const lastReserved = bigSlot * width * 4 + 8192 * 4;
  assert.deepEqual(
    [table.data[lastReserved], table.data[lastReserved + 1], table.data[lastReserved + 2], table.data[lastReserved + 3]],
    [0, 0, 0, 0],
  );

  // Identical shape dedupes without changing the table.
  assert.equal(builder.addShape(polygonShape(specs[2].points)), star65Slot, 'identical 65-gon reuses its slot');
  assert.equal(builder.shapeCount, 7);

  // reset() keeps the grown bucket (grow-only, no per-frame shrink/thrash).
  builder.reset();
  const afterReset = builder.build();
  assert.equal(afterReset.shapeCount, 0);
  assert.equal(afterReset.height, 1);
  assert.equal(afterReset.width, 8193, 'reset keeps grown width');
  assert.equal(afterReset.maxPolygonPoints, 4096);
  assert.equal(builder.capacityRows, 16, 'reset keeps row capacity');
  const freshSlot = builder.addShape(polygonShape([[1, 1], [9, 1], [5, 8]]));
  const afterFresh = builder.build();
  assert.equal(freshSlot, 0);
  assert.equal(afterFresh.width, 8193, 'small polygon after reset reuses grown width');
  verifyPolygonRow(afterFresh, 0, [[1, 1], [9, 1], [5, 8]], 'nonzero', 'post-reset triangle');
});

test('M1473 mid-frame width + row growth: earlier rows re-layout to the new stride while row capacity doubles', () => {
  const builder = new ClipShapeTableBuilder({ initialRows: 2 });
  const gear5 = gearPolygon(5);
  const gear7 = gearPolygon(7, { outerRadius: 80, innerRadius: 50 });
  const gear300 = gearPolygon(300, { outerRadius: 120, innerRadius: 90 });
  assert.equal(builder.addShape(polygonShape(gear5)), 0);
  assert.equal(builder.addShape(polygonShape(gear7)), 1);
  assert.equal(builder.capacityRows, 2);
  assert.equal(builder.build().width, 129);

  // Adding the 300-gon widens the bucket 64 -> 512 points (width 129 -> 1025)
  // AND needs a third row (capacity 2 -> 4). Both existing rows must survive
  // the re-layout at the new stride.
  assert.equal(builder.addShape(polygonShape(gear300)), 2);
  const desc = builder.build();
  assert.equal(desc.width, 1025);
  assert.equal(desc.height, 3);
  assert.equal(desc.maxPolygonPoints, 512);
  assert.equal(builder.capacityRows, 4, 'row capacity doubled 2 -> 4');
  assert.equal(desc.data.length, 4 * 1025 * 4);
  verifyPolygonRow(desc, 0, gear5, 'nonzero', 're-laid-out slot 0');
  verifyPolygonRow(desc, 1, gear7, 'nonzero', 're-laid-out slot 1');
  verifyPolygonRow(desc, 2, gear300, 'nonzero', 'slot 2 (300-gon)');
  assert.equal(evalClipCoverageFromTable(desc, 0, 0, 0, 1), 1, 'slot 0 center inside after re-layout');
  assert.equal(evalClipCoverageFromTable(desc, 2, 0, 0, 1), 1, 'slot 2 center inside');
  assert.equal(evalClipCoverageFromTable(desc, 2, 150, 0, 1), 0, 'slot 2 outside');

  // Upload the grown table: width 1025, height 3, rows 0..2 land at y=slot.
  const env = createClipGL();
  const res = ensureClipTableGLTexture(env.gl, desc, {});
  assert.equal(env.events.storage.length, 1);
  assert.equal(env.events.storage[0].width, 1025);
  assert.equal(env.events.storage[0].height, 4, 'allocated for the 4-row backing capacity');
  assert.equal(env.events.uploads.length, 1);
  assert.equal(env.events.uploads[0].width, 1025);
  assert.equal(env.events.uploads[0].height, 3);
  assertUploadPinned(env.events.uploads[0], 'mid-frame growth upload');
  assert.equal(res.height, 3);
  assert.equal(evalClipCoverageFromTexture(res.texture, 0, 0, 0, 1), 1);
  assert.equal(evalClipCoverageFromTexture(res.texture, 2, 0, 0, 1), 1);
  assert.equal(evalClipCoverageFromTexture(res.texture, 2, 150, 0, 1), 0);
  assert.equal(Math.round(texelOfTexture(res.texture, 2, 0)[2]), 300, 'uploaded row 2 header count 300');
  const lastVertex = texelOfTexture(res.texture, 2, 1 + 299 * 2);
  assert.ok(Math.abs(lastVertex[0] - gear300[299][0]) <= 2e-4 && Math.abs(lastVertex[1] - gear300[299][1]) <= 2e-4);
});

// ---------------------------------------------------------------------------
// 3. GLSL-mirror interpreter vs independent analytic point-in-polygon
// ---------------------------------------------------------------------------

test('M1473 coverage: table interpreter agrees with independent analytic point-in-polygon up to 4096 vertices, vertices >64 decide containment', () => {
  const star65 = starPolygon(65, 2);
  const star257 = starPolygon(257, 2);
  const gear1024 = gearPolygon(1024);
  const double1024 = doubleWoundPolygon(1024);
  const rect100 = perimeterPolygon(100);

  const shapes = [
    { name: 'star65:nonzero', points: star65, fillRule: 'nonzero' },
    { name: 'star65:evenodd', points: star65, fillRule: 'evenodd' },
    { name: 'star257:nonzero', points: star257, fillRule: 'nonzero' },
    { name: 'star257:evenodd', points: star257, fillRule: 'evenodd' },
    { name: 'gear1024:nonzero', points: gear1024, fillRule: 'nonzero' },
    { name: 'gear1024:evenodd', points: gear1024, fillRule: 'evenodd' },
    { name: 'double1024:nonzero', points: double1024, fillRule: 'nonzero' },
    { name: 'double1024:evenodd', points: double1024, fillRule: 'evenodd' },
    { name: 'rect100:nonzero', points: rect100, fillRule: 'nonzero' },
    { name: 'gear4096:nonzero', points: gearPolygon(4096), fillRule: 'nonzero' },
  ];
  const builder = new ClipShapeTableBuilder();
  const slots = new Map();
  for (const entry of shapes) {
    const slot = builder.addShape(polygonShape(entry.points, entry.fillRule));
    assert.ok(slot >= 0, `${entry.name}: packed`);
    slots.set(entry.name, slot);
  }
  const table = builder.build();
  assert.equal(table.width, 8193, 'table sized for the 4096-gon');
  assert.equal(table.height, shapes.length);

  // Nonzero vs evenodd verdicts at the center: {odd/2} stars and double-wound
  // loops have even winding (nonzero inside, evenodd hole); the simple gears
  // have winding 1 (inside under both rules).
  const cov = (name, px, py) => evalClipCoverageFromTable(table, slots.get(name), px, py, 1);
  assert.equal(cov('star65:nonzero', 0, 0), 1, 'star65 center nonzero inside (winding -2)');
  assert.equal(cov('star65:evenodd', 0, 0), 0, 'star65 center evenodd hole');
  assert.equal(cov('star257:nonzero', 0, 0), 1);
  assert.equal(cov('star257:evenodd', 0, 0), 0);
  assert.equal(cov('gear1024:nonzero', 0, 0), 1);
  assert.equal(cov('gear1024:evenodd', 0, 0), 1);
  assert.equal(cov('double1024:nonzero', 0, 0), 1, 'double-wound winding -2 nonzero inside');
  assert.equal(cov('double1024:evenodd', 0, 0), 0, 'double-wound evenodd hole');
  assert.equal(clipShapeCoveragePx(polygonShape(star65, 'nonzero'), 0, 0), 1);
  assert.equal(clipShapeCoveragePx(polygonShape(star65, 'evenodd'), 0, 0), 0);

  // Radial probe grid over every shape: the table interpreter (reading the
  // packed Float32Array at the shader texel addresses) agrees with the
  // independent analytic evaluator built from the source vertices.
  const radii = [0, 20, 50, 75, 95, 99, 101, 130];
  const angleCount = 24;
  for (const entry of shapes) {
    if (entry.name.startsWith('rect100')) continue;
    const slot = slots.get(entry.name);
    for (let a = 0; a < angleCount; a += 1) {
      const angle = (TAU * (a + 0.37)) / angleCount;
      for (const radius of radii) {
        const px = Math.cos(angle) * radius;
        const py = Math.sin(angle) * radius;
        const fromTable = evalClipCoverageFromTable(table, slot, px, py, 1);
        const analytic = independentCoverage(entry.points, entry.fillRule, px, py, 1);
        assert.ok(
          Math.abs(fromTable - analytic) <= 1e-3,
          `${entry.name} probe (${px.toFixed(2)}, ${py.toFixed(2)}): table ${fromTable} vs analytic ${analytic}`,
        );
      }
    }
  }

  // Rectangle 100-gon grid probes (covers the perimeter-interpolated vertices).
  const rectSlot = slots.get('rect100:nonzero');
  const rectProbes = [[10, 90], [180, 90], [1, 1], [199, 99], [100, 50], [0, 50], [200, 50], [100, 0], [100, 100]];
  for (let x = -20; x <= 220; x += 20) {
    for (let y = -20; y <= 120; y += 20) rectProbes.push([x, y]);
  }
  for (const [px, py] of rectProbes) {
    const fromTable = evalClipCoverageFromTable(table, rectSlot, px, py, 1);
    const analytic = independentCoverage(rect100, 'nonzero', px, py, 1);
    assert.ok(
      Math.abs(fromTable - analytic) <= 1e-3,
      `rect100 probe (${px}, ${py}): table ${fromTable} vs analytic ${analytic}`,
    );
  }

  // Mutation-sensitive: (10, 90) is inside the 100-gon only because vertices
  // 64..99 (bottom-left edge and left side) are packed. A 64-vertex prefix
  // closes the perimeter early and classifies it outside.
  assert.equal(evalClipCoverageFromTable(table, rectSlot, 10, 90, 1), 1, '100-gon probe (10,90) inside with all vertices');
  assert.equal(independentCoverage(rect100, 'nonzero', 10, 90, 1), 1);
  assert.equal(
    independentCoverage(rect100.slice(0, 64), 'nonzero', 10, 90, 1),
    0,
    'first 64 vertices alone classify (10,90) outside',
  );
  const truncatedBuilder = new ClipShapeTableBuilder({ initialRows: 1 });
  const truncSlot = truncatedBuilder.addShape(polygonShape(rect100.slice(0, 64)));
  const truncTable = truncatedBuilder.build();
  assert.equal(truncTable.width, 129, '64-point shape uses the 64-point bucket');
  assert.equal(evalClipCoverageFromTable(truncTable, truncSlot, 10, 90, 1), 0, 'truncated 64-vertex table misses (10,90)');
  assert.equal(evalClipCoverageFromTable(table, rectSlot, 180, 90, 1), 1, 'probe (180,90) inside both');

  // Same mutation-sensitive property on the 1024-vertex gear: (0, -50) is
  // covered by the full gear, outside the first 64 vertices alone.
  const gearSlot = slots.get('gear1024:nonzero');
  assert.equal(evalClipCoverageFromTable(table, gearSlot, 0, -50, 1), 1, 'gear1024 probe (0,-50) inside with all vertices');
  assert.equal(independentCoverage(gear1024, 'nonzero', 0, -50, 1), 1);
  assert.equal(
    independentCoverage(gear1024.slice(0, 64), 'nonzero', 0, -50, 1),
    0,
    'first 64 gear vertices alone classify (0,-50) outside',
  );

  // CPU reference clipShapeCoveragePx cross-check against the table
  // interpreter for the large shapes on a sparse probe subset.
  for (const entry of shapes) {
    const slot = slots.get(entry.name);
    const probes = entry.name.startsWith('rect100')
      ? [[10, 90], [180, 90], [100, 50], [-10, 50]]
      : [[0, 0], [50, 20], [0, -50], [120, 0]];
    const shape = polygonShape(entry.points, entry.fillRule);
    for (const [px, py] of probes) {
      const fromTable = evalClipCoverageFromTable(table, slot, px, py, 1);
      const cpu = clipShapeCoveragePx(shape, px, py);
      assert.ok(
        Math.abs(fromTable - cpu) <= 5e-3,
        `${entry.name} CPU coverage at (${px}, ${py}): cpu ${cpu} vs table ${fromTable}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Per-frame dynamic width growth
// ---------------------------------------------------------------------------

test('M1473 dynamic width growth across frames: 12-gon -> 300-gon widens + recreates, 20-gon reuses grown width without thrash', () => {
  const env = createClipGL();
  const { gl, events } = env;
  const batcher = new RenderBatcher();
  const state = {};

  const drawFrame = (shape) => {
    batcher.begin();
    const idx = batcher.push(boxSpec({ resolvedClipPath: shape }));
    const built = batcher.build();
    const res = ensureClipTableGLTexture(gl, built.clipTable, state);
    return { idx, built, res };
  };

  // Frame 1: 12-point gear, base 64-point bucket -> width 129.
  const gear12 = gearPolygon(12);
  const f1 = drawFrame(polygonShape(gear12));
  assert.equal(f1.idx, 0);
  assert.equal(Math.round(paramsAt(f1.built.instances, 0)[2]), 0, 'instance auxHandle is clip row 0');
  assert.equal(Math.round(paramsAt(f1.built.instances, 0)[3]) & CLIP_FLAG, CLIP_FLAG, 'instance carries CLIP_PATH');
  assert.equal(f1.built.clipTable.width, 129);
  assert.equal(f1.built.clipTable.maxPolygonPoints, 64);
  assert.equal(events.storage.length, 1);
  assert.equal(events.storage[0].width, 129);
  assert.equal(events.storage[0].height, 16);
  assert.equal(events.uploads.length, 1);
  assert.equal(events.uploads[0].width, 129);
  assert.equal(events.uploads[0].height, 1);
  assertUploadPinned(events.uploads[0], 'frame 1 upload');
  const tex1 = f1.res.texture;
  assert.equal(tex1, events.storage[0].tex);
  assert.deepEqual(texelOfTexture(tex1, 0, 0).slice(0, 3), [CLIP_SHAPE_KIND.POLYGON, CLIP_FILL_RULE.NONZERO, 12]);
  const v11 = texelOfTexture(tex1, 0, 1 + 11 * 2);
  assert.ok(Math.abs(v11[0] - gear12[11][0]) <= 2e-4 && Math.abs(v11[1] - gear12[11][1]) <= 2e-4);
  assert.equal(evalClipCoverageFromTexture(tex1, 0, 0, 0, 1), 1, 'frame 1 center covered');
  assert.equal(evalClipCoverageFromTexture(tex1, 0, 0, 150, 1), 0, 'frame 1 outside');

  // Frame 2: 300-point gear needs the 512-point bucket -> width 1025,
  // immutable texture recreated (width 1025) and full table re-uploaded.
  const gear300 = gearPolygon(300);
  const f2 = drawFrame(polygonShape(gear300));
  assert.equal(f2.built.clipTable.width, 1025);
  assert.equal(f2.built.clipTable.maxPolygonPoints, 512);
  assert.equal(events.storage.length, 2, 'width growth allocates a fresh texture');
  assert.equal(events.storage[1].width, 1025);
  assert.equal(events.storage[1].height, 16);
  assert.equal(events.uploads.length, 2);
  assert.equal(events.uploads.at(-1).width, 1025, 're-upload uses the wider row width');
  assert.equal(events.uploads.at(-1).height, 1);
  assertUploadPinned(events.uploads.at(-1), 'frame 2 growth upload');
  assert.equal(env.deleted.has(tex1), true, 'old 129-wide texture deleted');
  assert.equal(f2.res.texture, events.storage[1].tex);
  assert.notEqual(f2.res.texture, tex1);
  assert.equal(events.deletedBinds.length, 0, 'no bind of a deleted clip texture');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), f2.res.texture, 'clip unit ends on the live replacement');
  const tex2 = f2.res.texture;
  assert.deepEqual(texelOfTexture(tex2, 0, 0).slice(0, 3), [CLIP_SHAPE_KIND.POLYGON, CLIP_FILL_RULE.NONZERO, 300]);
  const v64 = texelOfTexture(tex2, 0, 1 + 64 * 2);
  assert.ok(Math.abs(v64[0] - gear300[64][0]) <= 2e-4 && Math.abs(v64[1] - gear300[64][1]) <= 2e-4);
  const v299 = texelOfTexture(tex2, 0, 1 + 299 * 2);
  assert.ok(Math.abs(v299[0] - gear300[299][0]) <= 2e-4 && Math.abs(v299[1] - gear300[299][1]) <= 2e-4);
  assert.equal(evalClipCoverageFromTexture(tex2, 0, 0, 0, 1), 1, 'frame 2 center covered');
  assert.equal(evalClipCoverageFromTexture(tex2, 0, 0, 150, 1), 0, 'frame 2 outside');

  // Frame 3: 20-point gear stays in the grown 512-point bucket (width 1025):
  // in-place texSubImage2D refresh on the SAME texture, no reallocation.
  const gear20 = gearPolygon(20);
  const f3 = drawFrame(polygonShape(gear20));
  assert.equal(f3.built.clipTable.width, 1025, 'smaller frame keeps the grown width');
  assert.equal(f3.built.clipTable.maxPolygonPoints, 512);
  assert.equal(events.storage.length, 2, 'no texStorage2D thrash on smaller frame');
  assert.equal(events.uploads.length, 3);
  assert.equal(events.uploads.at(-1).width, 1025, 'in-place refresh uploads at the grown width');
  assert.equal(events.uploads.at(-1).height, 1);
  assert.equal(f3.res.texture, tex2, 'same texture handle reused');
  assert.equal(f3.res.uploaded, true, 'version change refreshes rows in place');
  assert.equal(events.deletedBinds.length, 0);
  assert.deepEqual(texelOfTexture(tex2, 0, 0).slice(0, 3), [CLIP_SHAPE_KIND.POLYGON, CLIP_FILL_RULE.NONZERO, 20]);
  const v19 = texelOfTexture(tex2, 0, 1 + 19 * 2);
  assert.ok(Math.abs(v19[0] - gear20[19][0]) <= 2e-4 && Math.abs(v19[1] - gear20[19][1]) <= 2e-4);
  assert.deepEqual(texelOfTexture(tex2, 0, 1 + 20 * 2), [0, 0, 0, 0], 'stale frame-2 vertices beyond pointCount are zeroed');
  assert.equal(evalClipCoverageFromTexture(tex2, 0, 0, 0, 1), 1, 'frame 3 center covered');
  assert.equal(evalClipCoverageFromTexture(tex2, 0, 0, 150, 1), 0, 'frame 3 outside');
  assert.equal(env.deleted.has(tex2), false, 'live texture never deleted');
});

// ---------------------------------------------------------------------------
// 5. M1415/M1462 preservation during width growth and failure
// ---------------------------------------------------------------------------

test('M1415/M1462 preserved: UNPACK pin/restore, unit binding restore, deleted-handle safety and draw-cache invalidation across width growth', () => {
  const foreign = threePixelStore();
  const env = createClipGL({ pixelStore: foreign });
  const { gl, events } = env;
  const T_MAIN = { label: 'T_MAIN' };
  const T_ICON = { label: 'T_ICON' };
  const T_SHADOW = { label: 'T_SHADOW' };
  gl.activeTexture(gl.TEXTURE0 + 0);
  gl.bindTexture(gl.TEXTURE_2D, T_MAIN);
  gl.activeTexture(gl.TEXTURE0 + 1);
  gl.bindTexture(gl.TEXTURE_2D, T_ICON);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, T_SHADOW);
  gl.activeTexture(gl.TEXTURE0 + 4);
  env.clearEvents();

  const builder = new ClipShapeTableBuilder();
  builder.addShape(polygonShape(gearPolygon(5)));
  const state = {};
  const first = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.ok(first.texture);
  assert.equal(events.storage.length, 1);
  assert.equal(events.uploads.length, 1);
  assertUploadPinned(events.uploads[0], 'initial upload');
  assertPixelStoreEquals(env, foreign, 'after initial upload');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 4, 'ACTIVE_TEXTURE restored after initial upload');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), T_SHADOW, 'foreign clip unit binding restored after initial upload');
  assert.equal(events.deletedBinds.length, 0);

  // Draw-time bind-once cache inside a pass (M1462).
  const token = beginTableDrawPass(gl);
  let bound = bindDrawTableTextures(gl, { clip: first.texture }, token);
  assert.deepEqual(bound, { gradBound: false, clipBound: true }, 'pass start binds the clip table');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), first.texture);
  bound = bindDrawTableTextures(gl, { clip: first.texture }, token);
  assert.deepEqual(bound, { gradBound: false, clipBound: false }, 'second bind in same pass is skipped');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + TEXTURE_UNIT_CLIP, 'draw-time bind leaves the table unit active');

  // Between draws a host pass may rebind the shared unit: re-seed the foreign
  // binding on unit 2 and a foreign active unit before the width-growth upload.
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, T_SHADOW);
  gl.activeTexture(gl.TEXTURE0 + 4);

  // Width growth 129 -> 1025 (300-gon): recreate + upload under foreign state.
  env.clearEvents();
  const beforeGrowth = getTableDrawBindings(gl);
  builder.addShape(polygonShape(gearPolygon(300)));
  const second = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.notEqual(second.texture, first.texture, 'width growth allocates a fresh texture');
  assert.equal(events.storage.length, 1);
  assert.equal(events.storage[0].width, 1025);
  assert.equal(events.storage[0].height, 16);
  assert.equal(events.uploads.length, 1);
  assert.equal(events.uploads[0].width, 1025);
  assert.equal(events.uploads[0].height, 2);
  assertUploadPinned(events.uploads[0], 'growth upload');
  assert.equal(env.deleted.has(first.texture), true, 'old texture deleted');
  assert.equal(events.deletedBinds.length, 0, 'growth upload never binds the deleted handle');
  assertPixelStoreEquals(env, foreign, 'after growth upload');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 4, 'ACTIVE_TEXTURE restored after growth upload');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), T_SHADOW, 'foreign clip binding restored after growth upload');
  const afterGrowth = getTableDrawBindings(gl);
  assert.equal(afterGrowth.clip.dirty, true, 'draw-time cache invalidated by growth upload');
  assert.equal(afterGrowth.stats.uploadInvalidations, beforeGrowth.stats.uploadInvalidations + 1);

  // Next draw in the SAME pass re-establishes the live replacement explicitly.
  bound = bindDrawTableTextures(gl, { clip: second.texture }, token);
  assert.deepEqual(bound, { gradBound: false, clipBound: true }, 'post-growth draw rebinds explicitly');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), second.texture, 'unit holds live replacement');
  bound = bindDrawTableTextures(gl, { clip: second.texture }, token);
  assert.deepEqual(bound, { gradBound: false, clipBound: false }, 'bind-once resumes after explicit rebind');
  assert.equal(events.deletedBinds.length, 0);

  // Re-seed the foreign unit/active state before the failing growth upload.
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, T_SHADOW);
  gl.activeTexture(gl.TEXTURE0 + 4);

  // Growth failure (600-gon -> width 2049): upload throws once; UNPACK,
  // ACTIVE_TEXTURE and the foreign binding still restore, retry succeeds
  // without ever binding a deleted handle.
  env.clearEvents();
  builder.addShape(polygonShape(gearPolygon(600)));
  const originalSub = gl.texSubImage2D;
  let failOnce = true;
  gl.texSubImage2D = (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated clip width-growth upload failure');
    }
    return originalSub(...args);
  };
  assert.throws(
    () => ensureClipTableGLTexture(gl, builder.build(), state),
    /simulated clip width-growth upload failure/,
  );
  gl.texSubImage2D = originalSub;
  assert.equal(env.deleted.has(second.texture), true, 'old texture deleted before failed growth upload');
  assert.equal(events.deletedBinds.length, 0, 'failed growth never binds deleted handle');
  assertPixelStoreEquals(env, foreign, 'after failed growth upload');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 4, 'ACTIVE_TEXTURE restored after failed growth');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), T_SHADOW, 'foreign clip binding restored after failed growth');
  assert.equal(getTableDrawBindings(gl).clip.dirty, true, 'failed upload still leaves binding cache dirty');

  env.clearEvents();
  const retry = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(retry.uploaded, true, 'retry completes the previously failed growth upload');
  assert.equal(retry.width, 2049);
  assert.equal(events.storage.length, 0, 'retry reuses the already allocated replacement texture');
  assert.equal(events.uploads.length, 1);
  assert.equal(events.uploads[0].width, 2049);
  assert.equal(events.uploads[0].height, 3);
  assertUploadPinned(events.uploads[0], 'growth retry upload');
  assertPixelStoreEquals(env, foreign, 'after growth retry');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 4, 'ACTIVE_TEXTURE restored after retry');
  assert.equal(env.unitBinding(TEXTURE_UNIT_CLIP), T_SHADOW, 'foreign clip binding restored after retry');
  assert.equal(events.deletedBinds.length, 0);

  // Unchanged ensure on the grown table is a zero-GL-call no-op (M1462).
  env.clearEvents();
  const callsBefore = gl.calls.length;
  const noop = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(noop.uploaded, false);
  assert.equal(noop.texture, retry.texture);
  assert.equal(gl.calls.length, callsBefore, 'unchanged grown table performs zero GL calls');

  endTableDrawPass(gl);
});

// ---------------------------------------------------------------------------
// 6. Over-domain >4096 fails fast (no unclipped instance) + resource handling
// ---------------------------------------------------------------------------

test('M1473 >4096 polygons fail fast with CLIP_POLYGON_POINTS_EXCEEDED and never produce unclipped instances', () => {
  const gear4096 = gearPolygon(4096);
  const oversize = gearPolygon(MAX_CLIP_POLYGON_POINTS + 1);
  const oversizeShape = polygonShape(oversize);

  const isOverflow = (err) => err instanceof RangeError
    && err.code === CLIP_POLYGON_POINTS_EXCEEDED
    && err.pointCount === MAX_CLIP_POLYGON_POINTS + 1
    && err.limit === MAX_CLIP_POLYGON_POINTS;

  assert.throws(() => normalizeResolvedClipShape(oversizeShape), isOverflow, 'normalize fails fast over the domain ceiling');
  assert.throws(
    () => normalizeResolvedClipShape(oversizeShape),
    /exceeding the supported domain limit 4096/,
    'diagnostic names the domain limit',
  );

  // Legal 4096-point polygon is accepted in full; 2-point / malformed shapes
  // keep returning null as before (ordinary fail-closed contract unchanged).
  const legal = normalizeResolvedClipShape(polygonShape(gear4096));
  assert.notEqual(legal, null);
  assert.equal(legal.points.length, 4096);
  assert.equal(clipShapeCoveragePx(polygonShape(gear4096), 0, 0), 1, '4096-gon center inside');
  assert.equal(normalizeResolvedClipShape({ type: 'polygon', points: [[0, 0], [1, 1]] }), null);
  assert.equal(normalizeResolvedClipShape({ type: 'bogus' }), null);
  assert.equal(normalizeResolvedClipShape({ type: 'circle', center: { x: 0, y: 0 }, radius: -1 }), null);

  // Builder rejects >4096 before allocating/growing anything.
  const builder = new ClipShapeTableBuilder();
  assert.throws(() => builder.addShape(oversizeShape), isOverflow);
  assert.equal(builder.shapeCount, 0, 'no row interned for the overflow shape');
  assert.equal(builder.capacityPoints, 64, 'capacity unchanged after rejected shape');
  assert.equal(builder.build().width, 129);

  // Instance fields and packers propagate the error (no silent unclipped pack).
  assert.throws(() => createInstanceFields(boxSpec({ resolvedClipPath: oversizeShape })), isOverflow);
  const batcher = new RenderBatcher();
  assert.throws(() => batcher.push(boxSpec({ resolvedClipPath: oversizeShape })), isOverflow);
  assert.equal(batcher.instanceCount, 0, 'batcher emitted no unclipped instance for the rejected polygon');
  assert.equal(batcher.clipTable.shapeCount, 0);
  assert.throws(() => groupInstances([boxSpec({ resolvedClipPath: oversizeShape })]), isOverflow);
  const scratch = new Float32Array(INSTANCE_STRIDE_FLOATS);
  assert.throws(
    () => writeRenderInstance(scratch, 0, boxSpec({ resolvedClipPath: oversizeShape }), undefined, builder),
    isOverflow,
  );
  assert.deepEqual(Array.from(scratch), new Array(INSTANCE_STRIDE_FLOATS).fill(0), 'instance buffer untouched after rejection');
  assert.throws(() => clipShapeCoveragePx(oversizeShape, 0, 0), isOverflow, 'CPU coverage never fails open to 1.0');
  const plan = {
    items: [{ kind: RENDER_KIND.BOX, nodeId: 1, rect: [0, 0, 10, 10], color: [1, 0, 0, 1], resolvedClipPath: oversizeShape }],
  };
  assert.throws(() => packRenderPlan(plan), isOverflow, 'packRenderPlan fails fast on >4096 clip geometry');

  // Resource exhaustion: a context whose MAX_TEXTURE_SIZE cannot hold the
  // 8193-texel row (4096-gon) throws a structured error instead of silently
  // keeping stale/empty texture data; an unlimited context uploads in full.
  const small = createClipGL({ maxTextureSize: 4096 });
  const bigBuilder = new ClipShapeTableBuilder({ initialRows: 1 });
  bigBuilder.addShape(polygonShape(gear4096));
  const bigDesc = bigBuilder.build();
  assert.equal(bigDesc.width, 8193);
  const stateSmall = {};
  assert.throws(
    () => ensureClipTableGLTexture(small.gl, bigDesc, stateSmall),
    (err) => err instanceof RangeError
      && err.code === 'CLIP_TABLE_TEXTURE_TOO_LARGE'
      && err.allocatedWidth === 8193
      && err.maxTextureSize === 4096,
    'MAX_TEXTURE_SIZE overflow fails fast with CLIP_TABLE_TEXTURE_TOO_LARGE',
  );
  assert.equal(small.events.storage.length, 0, 'no invalid texStorage2D issued');
  assert.equal(stateSmall.texture, undefined, 'no half-created texture handle retained');
  assert.equal(small.gl.state.activeTextureUnit, small.gl.TEXTURE0, 'borrow restored after size failure');
  assert.equal(small.events.deletedBinds.length, 0);
  assertPixelStoreEquals(small, {
    [UNPACK_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
    [UNPACK_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
    [UNPACK_ENUMS.UNPACK_ROW_LENGTH]: 0,
    [UNPACK_ENUMS.UNPACK_SKIP_ROWS]: 0,
    [UNPACK_ENUMS.UNPACK_SKIP_PIXELS]: 0,
    [UNPACK_ENUMS.UNPACK_ALIGNMENT]: 4,
  }, 'unpack restored after size failure');

  const unlimited = createClipGL();
  const stateBig = {};
  const bigRes = ensureClipTableGLTexture(unlimited.gl, bigDesc, stateBig);
  assert.equal(bigRes.uploaded, true);
  assert.equal(unlimited.events.storage.length, 1);
  assert.equal(unlimited.events.storage[0].width, 8193);
  assert.equal(unlimited.events.storage[0].height, 1);
  assert.equal(unlimited.events.uploads.length, 1);
  assert.equal(unlimited.events.uploads[0].width, 8193);
  assert.equal(unlimited.events.uploads[0].height, 1);
  assertUploadPinned(unlimited.events.uploads[0], '4096-gon upload');
  assert.deepEqual(texelOfTexture(bigRes.texture, 0, 0).slice(0, 3), [CLIP_SHAPE_KIND.POLYGON, CLIP_FILL_RULE.NONZERO, 4096]);
  const vLast = texelOfTexture(bigRes.texture, 0, 1 + 4095 * 2);
  assert.ok(Math.abs(vLast[0] - gear4096[4095][0]) <= 2e-4 && Math.abs(vLast[1] - gear4096[4095][1]) <= 2e-4);
  assert.equal(evalClipCoverageFromTexture(bigRes.texture, 0, 0, 0, 1), 1, 'uploaded 4096-gon center covered');
  assert.equal(evalClipCoverageFromTexture(bigRes.texture, 0, 0, 150, 1), 0, 'uploaded 4096-gon exterior');
});
