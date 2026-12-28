import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as blurModule from '../../src/air-composite/blur.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M1476: polygon clip masks are no longer capped at 64 vertices — the
// composite shader reads vertices from an RGBA32F data texture with
// texelFetch (1 texel per point: [x, y, 0, 0]) up to the 4096-point domain
// ceiling, and an overflow fails the pass fast instead of silently skipping
// the backdrop blur (old `mask-polygon-too-large` per-item degradation).

const {
  normalizeBackdropMask,
  computeBackdropMaskCoverage,
  createCompositePrograms,
  MAX_MASK_POINTS,
  MASK_POINT_TEXTURE_UNIT,
} = blurModule;

const {
  createBackdropBlurPass,
  BACKDROP_BLUR_ERROR_CODES,
  computeBackdropBlurRegion,
} = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const indexModule = await import(srcModuleUrl('index.mjs'));

const UNPACK = Object.freeze({
  FLIP_Y: 0x9240,
  PREMULTIPLY_ALPHA: 0x9241,
  ROW_LENGTH: 0x0cf2,
  SKIP_ROWS: 0x0cf6,
  SKIP_PIXELS: 0x0cf4,
  ALIGNMENT: 0x0cf5,
});
const RGBA32F = 0x8814;
const RGBA = 0x1908;
const FLOAT = 0x1406;
const NEAREST = 0x2600;
const CLAMP_TO_EDGE = 0x812f;
const TEXTURE_MIN_FILTER = 0x2801;
const TEXTURE_MAG_FILTER = 0x2800;
const TEXTURE_WRAP_S = 0x2802;
const TEXTURE_WRAP_T = 0x2803;

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 0,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function polygonPoints(count, makeCoord = (i) => ({ x: i * 2 + 1, y: i * 3 + 2 })) {
  return Array.from({ length: count }, (_, i) => makeCoord(i));
}

function polygonMask(count, overrides = {}) {
  return { type: 'polygon', fillRule: 'nonzero', points: polygonPoints(count), ...overrides };
}

function wavyPolygon(count, { cx = 100, cy = 100, base = 68, amp = 18, waves = 5 } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const theta = (Math.PI * 2 * i) / count;
    const r = base + amp * Math.sin(waves * theta);
    return { x: cx + r * Math.cos(theta), y: cy + r * Math.sin(theta) };
  });
}

function starPolygon(count, { cx = 100, cy = 100, outer = 85, inner = 48 } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const theta = (Math.PI * 2 * i) / count;
    const r = i % 2 === 0 ? outer : inner;
    return { x: cx + r * Math.cos(theta), y: cy + r * Math.sin(theta) };
  });
}

// Recording mock layered on helpers.createMockGL: captures upload data,
// UNPACK pin/restore state, multi-row texel storage and max texture size.
function createRecordingEnv(options = {}) {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  const unpack = new Map([
    [UNPACK.FLIP_Y, false],
    [UNPACK.PREMULTIPLY_ALPHA, false],
    [UNPACK.ROW_LENGTH, 0],
    [UNPACK.SKIP_ROWS, 0],
    [UNPACK.SKIP_PIXELS, 0],
    [UNPACK.ALIGNMENT, 4],
  ]);
  gl.UNPACK_FLIP_Y_WEBGL = UNPACK.FLIP_Y;
  gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL = UNPACK.PREMULTIPLY_ALPHA;
  gl.UNPACK_ROW_LENGTH = UNPACK.ROW_LENGTH;
  gl.UNPACK_SKIP_ROWS = UNPACK.SKIP_ROWS;
  gl.UNPACK_SKIP_PIXELS = UNPACK.SKIP_PIXELS;
  gl.UNPACK_ALIGNMENT = UNPACK.ALIGNMENT;
  gl.FLOAT = FLOAT;
  gl.RGBA = RGBA;
  gl.RGBA32F = RGBA32F;
  const uploads = [];
  const origGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = function (pname) {
    if (unpack.has(pname)) return unpack.get(pname);
    if (pname === 0x0d33 && options.maxTextureSize !== undefined) return options.maxTextureSize;
    return origGetParameter(pname);
  };
  gl.pixelStorei = function (pname, value) {
    env.calls.push({ method: 'pixelStorei', args: [pname, value] });
    unpack.set(pname, value);
  };
  const snapshotUnpack = () => ({
    flipY: unpack.get(UNPACK.FLIP_Y),
    premultiplyAlpha: unpack.get(UNPACK.PREMULTIPLY_ALPHA),
    rowLength: unpack.get(UNPACK.ROW_LENGTH),
    skipRows: unpack.get(UNPACK.SKIP_ROWS),
    skipPixels: unpack.get(UNPACK.SKIP_PIXELS),
    alignment: unpack.get(UNPACK.ALIGNMENT),
  });
  const recordUpload = (method, texture, width, height, format, type) => {
    uploads.push({
      method,
      texture,
      width,
      height,
      format,
      type,
      activeUnit: env.state.activeTexture,
      unpackAtUpload: snapshotUnpack(),
      data: Float32Array.from(env.calls[env.calls.length - 1].args[env.calls[env.calls.length - 1].args.length - 1]),
    });
  };
  gl.texSubImage2D = function (target, level, x, y, width, height, format, type, data) {
    env.calls.push({ method: 'texSubImage2D', args: [target, level, x, y, width, height, format, type, data] });
    const tex = env.state.texturesByUnit.get(env.state.activeTexture) || null;
    if (!tex) {
      env.errors.push({ code: 'INVALID_OPERATION', method: 'texSubImage2D', message: 'no texture bound to the active unit' });
      return;
    }
    if (x < 0 || y < 0 || width <= 0 || height <= 0) {
      env.errors.push({ code: 'INVALID_VALUE', method: 'texSubImage2D', message: `invalid sub-rect ${x},${y},${width}x${height}` });
      return;
    }
    recordUpload('texSubImage2D', tex, width, height, format, type);
  };
  gl.texImage2D = function (target, level, internalformat, width, height, border, format, type, data) {
    env.calls.push({ method: 'texImage2D', args: Array.from(arguments) });
    const tex = env.state.texturesByUnit.get(env.state.activeTexture) || null;
    if (!tex) {
      env.errors.push({ code: 'INVALID_OPERATION', method: 'texImage2D', message: 'no texture bound to the active unit' });
      return;
    }
    tex.storage = { levels: level + 1, internalformat, width, height };
    if (data && typeof data.length === 'number') {
      recordUpload('texImage2D', tex, width, height, format, type);
    }
  };
  return { env, gl, uploads, unpack };
}

function setupPass(env) {
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { pool, pass: createBackdropBlurPass({ gl: env.gl, fboPool: pool }) };
}

function compositeDraws(env) {
  const compositeProg = createCompositePrograms(env.gl).composite;
  return env.drawsWithProgram(compositeProg);
}

// CPU mirror of the shader's texelFetch vertex loop: point i lives at
// ivec2(i % width, i / width), i.e. linear texel index i in a tightly packed
// RGBA32F row-major texture ([x, y, 0, 0]). Mirrors the nonzero winding and
// even-odd crossing tests of BACKDROP_COMPOSITE_FRAGMENT.maskSignedDistance.
function texelFetchXY(upload, texWidth, i) {
  const x = i % texWidth;
  const y = Math.floor(i / texWidth);
  const base = (y * texWidth + x) * 4;
  return [upload.data[base], upload.data[base + 1]];
}

function shaderMirrorContains(upload, texWidth, pointCount, fillRule, px, py) {
  if (pointCount < 3) return false;
  let inside = false;
  let winding = 0;
  let prev = texelFetchXY(upload, texWidth, pointCount - 1);
  for (let i = 0; i < MAX_MASK_POINTS; i += 1) {
    if (i >= pointCount) break;
    const cur = texelFetchXY(upload, texWidth, i);
    if (fillRule === 'evenodd') {
      if ((prev[1] > py) !== (cur[1] > py)
        && px < (cur[0] - prev[0]) * (py - prev[1]) / (cur[1] - prev[1]) + prev[0]) {
        inside = !inside;
      }
    } else {
      const cross = (px - prev[0]) * (cur[1] - prev[1]) - (py - prev[1]) * (cur[0] - prev[0]);
      if (prev[1] <= py) {
        if (cur[1] > py && cross > 0) winding += 1;
      } else if (cur[1] <= py && cross < 0) {
        winding -= 1;
      }
    }
    prev = cur;
  }
  return fillRule === 'evenodd' ? inside : winding !== 0;
}

// Independent JS ray-casting reference: cast a ray to +x and count crossings
// (even-odd parity over the right half-line). For a simple polygon this
// equals the nonzero winding verdict of the shader.
function rayCastContains(points, px, py) {
  let inside = false;
  const n = points.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = Number(points[i].x !== undefined ? points[i].x : points[i][0]);
    const yi = Number(points[i].y !== undefined ? points[i].y : points[i][1]);
    const xj = Number(points[j].x !== undefined ? points[j].x : points[j][0]);
    const yj = Number(points[j].y !== undefined ? points[j].y : points[j][1]);
    if ((yi > py) !== (yj > py)) {
      const xCross = xi + ((py - yi) / (yj - yi)) * (xj - xi);
      if (px < xCross) inside = !inside;
    }
  }
  return inside;
}

function nearAnyEdge(points, px, py, eps = 1e-6) {
  const n = points.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = Number(points[i].x !== undefined ? points[i].x : points[i][0]);
    const yi = Number(points[i].y !== undefined ? points[i].y : points[i][1]);
    const xj = Number(points[j].x !== undefined ? points[j].x : points[j][0]);
    const yj = Number(points[j].y !== undefined ? points[j].y : points[j][1]);
    const dx = xj - xi;
    const dy = yj - yi;
    const len = Math.hypot(dx, dy) || 1;
    const dist = Math.abs((px - xi) * dy - (py - yi) * dx) / len;
    if (dist < eps) return true;
  }
  return false;
}

test('core: MAX_MASK_POINTS is the 4096 domain ceiling and the sampler unit is not unit 0', () => {
  assert.equal(MAX_MASK_POINTS, 4096);
  assert.equal(indexModule.MAX_MASK_POINTS, MAX_MASK_POINTS);
  assert.equal(MASK_POINT_TEXTURE_UNIT, 1);
  assert.notEqual(MASK_POINT_TEXTURE_UNIT, 0, 'mask sampler unit must never alias u_texture on unit 0');
});

test('normalize + pass: 65/100/257/4096-point polygon masks composite without throwing or skipping', () => {
  for (const count of [65, 100, 257, 4096]) {
    const points = polygonPoints(count);
    const normalized = normalizeBackdropMask({ type: 'polygon', points });
    assert.equal(normalized.type, 'polygon');
    assert.equal(normalized.points.length, count, `${count}: all vertices survive normalization`);

    const geo = computeBackdropBlurRegion(
      makeItem({ resolvedClipPath: { type: 'polygon', points } }),
      { viewportWidth: 400, viewportHeight: 300 },
    );
    assert.equal(geo.skipped, false, `${count}: region helper does not skip the item`);
    assert.equal(geo.reason, null, `${count}: no skip reason`);
    assert.equal(geo.maskOversize, false);
    assert.equal(geo.maskType, 'polygon');
    assert.equal(geo.mask.points.length, count);
    assert.equal(geo.maskPointCount, count);

    // Plain helpers mock (no texSubImage2D): exercises the 9-arg texImage2D
    // upload fallback and records the full data buffer in env.calls.
    const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
    env.gl.viewport(0, 0, 400, 300);
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    const res = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points } })] });
    assert.equal(res.ok, true, `${count}: pass ok`);
    assert.equal(res.appliedCount, 1, `${count}: item applied, never skipped`);
    assert.equal(res.skippedCount, 0);
    assert.equal(res.items[0].skipped, false);
    assert.equal(res.items[0].maskType, 'polygon');
    assert.equal(res.items[0].mask.points.length, count);
    assert.equal(res.items[0].maskPointCount, count);
    assert.notEqual(res.items[0].reason, 'mask-polygon-too-large');
    assert.equal(env.errors.length, 0, `${count}: no GL errors`);

    const draws = env.drawsWithProgram(createCompositePrograms(env.gl).composite);
    assert.equal(draws.length, 1, `${count}: one composite draw`);
    assert.equal(draws[0].uniforms.u_maskType, 1);
    assert.equal(draws[0].uniforms.u_maskPointCount, count);
    assert.equal(draws[0].uniforms.u_maskPointsTex, MASK_POINT_TEXTURE_UNIT);
    assert.ok(draws[0].textures.u_maskPointsTex, `${count}: mask texture bound on the sampler unit`);

    const uploads = env.callsTo('texImage2D');
    assert.ok(uploads.length >= 1, `${count}: polygon vertices uploaded as a data texture`);
    const last = uploads[uploads.length - 1].args;
    const data = last[last.length - 1];
    assert.ok(data instanceof Float32Array, `${count}: upload carries a Float32Array`);
    assert.equal(last[2], RGBA32F);
    const lastIndex = count - 1;
    assert.equal(data[lastIndex * 4], points[lastIndex].x, `${count}: last vertex x uploaded`);
    assert.equal(data[lastIndex * 4 + 1], points[lastIndex].y, `${count}: last vertex y uploaded`);
    assert.equal(pool.getStats().inUse, 0);
  }
});

test('upload: every vertex index >= 64 lands in the RGBA32F texel table with exact x/y', () => {
  const count = 4096;
  const points = polygonPoints(count);
  const rec = createRecordingEnv();
  const { pool, pass } = setupPass(rec.env);
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points } })] });
  assert.equal(res.ok, true);
  assert.equal(rec.env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);

  assert.equal(rec.uploads.length, 1, 'one data-texture upload for the polygon');
  const upload = rec.uploads[0];
  assert.equal(upload.format, RGBA, 'upload format RGBA');
  assert.equal(upload.type, FLOAT, 'upload type FLOAT');
  assert.equal(upload.width, 4096, 'single-row 4096-texel table on a 16k-capable GPU');
  assert.equal(upload.height, 1);
  assert.equal(upload.data.length, upload.width * upload.height * 4);

  const storage = rec.env.callsTo('texStorage2D').find((c) => c.args[2] === RGBA32F);
  assert.ok(storage, 'storage allocated as RGBA32F');
  assert.equal(storage.args[3], 4096);
  assert.equal(storage.args[4], 1);
  const params = upload.texture.params;
  assert.equal(params.get(TEXTURE_MIN_FILTER), NEAREST);
  assert.equal(params.get(TEXTURE_MAG_FILTER), NEAREST);
  assert.equal(params.get(TEXTURE_WRAP_S), CLAMP_TO_EDGE);
  assert.equal(params.get(TEXTURE_WRAP_T), CLAMP_TO_EDGE);

  for (const index of [0, 63, 64, 65, 128, 257, 2048, 4095]) {
    const xy = texelFetchXY(upload, upload.width, index);
    assert.deepEqual(xy, [points[index].x, points[index].y], `vertex ${index} exact x/y in texel table`);
    assert.equal(upload.data[index * 4 + 2], 0, `vertex ${index} texel z stays 0`);
    assert.equal(upload.data[index * 4 + 3], 0, `vertex ${index} texel w stays 0`);
  }

  // Composite draw binds this exact texture on the dedicated unit.
  const draws = compositeDraws(rec.env);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].textures.u_maskPointsTex, upload.texture);
  assert.notEqual(draws[0].textures.u_texture, upload.texture);
});

test('shader loop mirror: texelFetch containment matches independent ray casting on 100-point polygons', () => {
  const cases = [
    { label: 'wavy non-convex 100-gon', points: wavyPolygon(100), fillRule: 'nonzero' },
    { label: 'star 100-gon (alternating radii)', points: starPolygon(100), fillRule: 'nonzero' },
    { label: 'wavy 100-gon evenodd', points: wavyPolygon(100, { base: 72, amp: 22, waves: 7 }), fillRule: 'evenodd' },
  ];
  for (const { label, points, fillRule } of cases) {
    const rec = createRecordingEnv();
    const { pool, pass } = setupPass(rec.env);
    const res = pass.apply({
      items: [makeItem({ resolvedClipPath: { type: 'polygon', fillRule, points } })],
    });
    assert.equal(res.ok, true, `${label}: pass ok`);
    assert.equal(rec.env.errors.length, 0, `${label}: no GL errors`);
    assert.equal(pool.getStats().inUse, 0);
    const upload = rec.uploads[0];
    assert.ok(upload, `${label}: uploaded`);
    const draw = compositeDraws(rec.env)[0];
    const texWidth = draw.uniforms.u_maskTexWidth;
    assert.equal(texWidth, upload.width, `${label}: shader row width matches allocation`);
    assert.equal(draw.uniforms.u_maskPointCount, 100);
    assert.equal(draw.uniforms.u_maskFillRule, fillRule === 'evenodd' ? 1 : 0);

    let compared = 0;
    let insideCount = 0;
    let outsideCount = 0;
    for (let gx = -10; gx <= 210; gx += 9) {
      for (let gy = -10; gy <= 210; gy += 11) {
        const px = gx + 0.37;
        const py = gy + 0.61;
        if (nearAnyEdge(points, px, py)) continue;
        const shader = shaderMirrorContains(upload, texWidth, 100, fillRule, px, py);
        const reference = rayCastContains(points, px, py);
        assert.equal(shader, reference, `${label}: containment mismatch at (${px}, ${py})`);
        compared += 1;
        if (shader) insideCount += 1;
        else outsideCount += 1;
      }
    }
    assert.ok(compared > 100, `${label}: sampled enough points (${compared})`);
    assert.ok(insideCount > 0 && outsideCount > 0, `${label}: both inside and outside sampled`);

    // JS coverage reference agrees for well-inside / well-outside points too.
    const mask = { type: 'polygon', fillRule, points };
    const centerInside = shaderMirrorContains(upload, texWidth, 100, fillRule, 100.01, 100.01);
    if (centerInside) {
      assert.equal(computeBackdropMaskCoverage(mask, 100.01, 100.01), 1, `${label}: JS coverage center inside`);
    }
    assert.equal(computeBackdropMaskCoverage(mask, -500, -500), 0, `${label}: JS coverage far outside`);
  }
});

test('vertices beyond index 63 change containment (old 64-vertex uniform would fail)', () => {
  // 100-vertex star polygon: truncated to the first 64 vertices (the old cap)
  // the closing chord vertex63->vertex0 cuts off the tail sector 64..99.
  const full = starPolygon(100, { cx: 100, cy: 100, outer: 90, inner: 50 });
  const truncated = full.slice(0, 64);
  const rec = createRecordingEnv();
  const { pass } = setupPass(rec.env);
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points: full } })] });
  assert.equal(res.ok, true);
  const upload = rec.uploads[0];
  const draw = compositeDraws(rec.env)[0];
  const texWidth = draw.uniforms.u_maskTexWidth;

  let diffPoint = null;
  for (let gx = 0; gx <= 200 && diffPoint === null; gx += 2) {
    for (let gy = 0; gy <= 200 && diffPoint === null; gy += 2) {
      const px = gx + 0.37;
      const py = gy + 0.61;
      if (nearAnyEdge(full, px, py)) continue;
      const fullRef = rayCastContains(full, px, py);
      const truncRef = rayCastContains(truncated, px, py);
      if (fullRef !== truncRef) diffPoint = { px, py, fullRef, truncRef };
    }
  }
  assert.ok(diffPoint, 'found a point whose containment depends on vertices beyond index 63');

  const mirrorFull = shaderMirrorContains(upload, texWidth, 100, 'nonzero', diffPoint.px, diffPoint.py);
  const mirrorTruncated = shaderMirrorContains(upload, texWidth, 64, 'nonzero', diffPoint.px, diffPoint.py);
  assert.equal(mirrorFull, diffPoint.fullRef, 'full 100-point loop matches ray casting');
  assert.equal(mirrorTruncated, diffPoint.truncRef, '64-point loop matches truncated ray casting');
  assert.notEqual(mirrorFull, mirrorTruncated, 'the texel table result depends on vertices >= 64');
  assert.equal(diffPoint.fullRef, true, 'the differing point is inside the full polygon');
  assert.equal(diffPoint.truncRef, false, 'and outside the 64-vertex truncation');
});

test('composite draw state: mask texture on dedicated unit, sampler never unit 0, UNPACK + ambient unit restored', () => {
  const count = 257;
  const points = polygonPoints(count);
  const rec = createRecordingEnv();
  const { gl } = rec;
  gl.viewport(0, 0, 400, 300);

  const sentinel = rec.env.createTexture();
  const hostTex0 = rec.env.createTexture();
  const maskUnitEnum = GL.TEXTURE0 + MASK_POINT_TEXTURE_UNIT;
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, hostTex0);
  gl.activeTexture(maskUnitEnum);
  gl.bindTexture(GL.TEXTURE_2D, sentinel);
  gl.pixelStorei(UNPACK.FLIP_Y, true);
  gl.pixelStorei(UNPACK.PREMULTIPLY_ALPHA, true);
  gl.pixelStorei(UNPACK.ROW_LENGTH, 7);
  gl.pixelStorei(UNPACK.SKIP_ROWS, 2);
  gl.pixelStorei(UNPACK.SKIP_PIXELS, 3);
  gl.pixelStorei(UNPACK.ALIGNMENT, 1);

  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points } })] });
  assert.equal(res.ok, true);
  assert.equal(rec.env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(rec.uploads.length, 1);

  // Upload pinned the tight unpack tuple (no flip/premultiply/row skew), then
  // restored the ambient Three.js-style UNPACK state exactly.
  const at = rec.uploads[0].unpackAtUpload;
  assert.equal(at.flipY, false, 'UNPACK_FLIP_Y pinned false during upload');
  assert.equal(at.premultiplyAlpha, false, 'UNPACK_PREMULTIPLY_ALPHA pinned false during upload');
  assert.equal(at.rowLength, 0, 'UNPACK_ROW_LENGTH pinned 0 during upload');
  assert.equal(at.skipRows, 0, 'UNPACK_SKIP_ROWS pinned 0 during upload');
  assert.equal(at.skipPixels, 0, 'UNPACK_SKIP_PIXELS pinned 0 during upload');
  assert.equal(at.alignment, 4, 'UNPACK_ALIGNMENT pinned 4 during upload');
  assert.equal(rec.unpack.get(UNPACK.FLIP_Y), true, 'ambient UNPACK_FLIP_Y restored');
  assert.equal(rec.unpack.get(UNPACK.PREMULTIPLY_ALPHA), true, 'ambient UNPACK_PREMULTIPLY_ALPHA restored');
  assert.equal(rec.unpack.get(UNPACK.ROW_LENGTH), 7, 'ambient UNPACK_ROW_LENGTH restored');
  assert.equal(rec.unpack.get(UNPACK.SKIP_ROWS), 2, 'ambient UNPACK_SKIP_ROWS restored');
  assert.equal(rec.unpack.get(UNPACK.SKIP_PIXELS), 3, 'ambient UNPACK_SKIP_PIXELS restored');
  assert.equal(rec.unpack.get(UNPACK.ALIGNMENT), 1, 'ambient UNPACK_ALIGNMENT restored');

  // Upload borrowed the dedicated mask unit and restored the foreign binding.
  assert.equal(rec.uploads[0].activeUnit, maskUnitEnum, 'upload borrowed the mask texture unit');
  assert.equal(rec.env.state.activeTexture, maskUnitEnum, 'ambient active unit restored');
  assert.equal(rec.env.state.texturesByUnit.get(maskUnitEnum), sentinel, 'foreign unit-1 binding restored after upload/draw');
  assert.equal(rec.env.state.texturesByUnit.get(GL.TEXTURE0), hostTex0, 'ambient unit-0 binding restored');

  const draws = compositeDraws(rec.env);
  assert.equal(draws.length, 1);
  const draw = draws[0];
  assert.equal(draw.uniforms.u_maskPointsTex, MASK_POINT_TEXTURE_UNIT, 'u_maskPointsTex sampler uniform set to mask unit');
  assert.equal(draw.program.samplerUnits.get('u_texture'), GL.TEXTURE0, 'u_texture stays on unit 0');
  assert.equal(draw.program.samplerUnits.get('u_maskPointsTex'), maskUnitEnum, 'mask sampler points at dedicated unit');
  assert.notEqual(draw.textures.u_maskPointsTex, draw.textures.u_texture, 'mask sampler never samples the background texture');
  assert.notEqual(draw.textures.u_maskPointsTex, hostTex0, 'mask sampler never samples the host unit-0 texture');
  assert.equal(draw.textures.u_maskPointsTex, rec.uploads[0].texture, 'mask texture bound during the composite draw');
  assert.equal(draw.uniforms.u_maskPointCount, count);
  assert.equal(draw.uniforms.u_maskTexWidth, rec.uploads[0].width);

  // Second apply with the identical static polygon: no re-upload (dirty
  // gating) yet the composite still binds the existing texture.
  const res2 = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points: points.map((p) => ({ x: p.x, y: p.y })) } })] });
  assert.equal(res2.ok, true);
  assert.equal(rec.uploads.length, 1, 'unchanged polygon data skips the texture upload');
  const draws2 = compositeDraws(rec.env);
  assert.equal(draws2.length, 2);
  assert.equal(draws2[1].textures.u_maskPointsTex, rec.uploads[0].texture);

  // Non-polygon masks draw with u_maskPointCount 0 and no mask texture.
  const before = rec.uploads.length;
  const res3 = pass.apply({
    items: [
      makeItem({ nodeId: 2, mask: { type: 'circle', center: { x: 60, y: 60 }, radius: 30 } }),
      makeItem({ nodeId: 3 }),
    ],
  });
  assert.equal(res3.ok, true);
  assert.equal(rec.uploads.length, before, 'non-polygon masks never upload a mask point table');
  const draws3 = compositeDraws(rec.env).slice(2);
  assert.equal(draws3.length, 2);
  assert.equal(draws3[0].uniforms.u_maskType, 3);
  assert.equal(draws3[0].uniforms.u_maskPointCount, 0);
  assert.equal(draws3[0].textures.u_maskPointsTex, null, 'non-polygon draw binds no mask texture (never the background)');
  assert.equal(draws3[1].uniforms.u_maskType, 0);
  assert.equal(draws3[1].uniforms.u_maskPointCount, 0);
  assert.equal(rec.env.errors.length, 0);
  assert.equal(rec.env.state.activeTexture, maskUnitEnum, 'ambient active unit still restored');
  assert.equal(rec.env.state.texturesByUnit.get(maskUnitEnum), sentinel, 'ambient unit-1 binding intact');
});

test('allocation hysteresis: capacity grows 64->128->512->4096 and old textures are deleted', () => {
  const rec = createRecordingEnv();
  const { gl } = rec;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });

  const p65 = starPolygon(65, { outer: 40, inner: 20 });
  const p100 = starPolygon(100, { outer: 40, inner: 20 });
  const p257 = starPolygon(257, { outer: 40, inner: 20 });
  const p4096 = starPolygon(4096, { outer: 40, inner: 20 });

  const applyPoints = (points) => {
    const res = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points } })] });
    assert.equal(res.ok, true);
    assert.equal(rec.env.errors.length, 0);
  };

  applyPoints(p65);
  assert.equal(rec.uploads.length, 1);
  assert.equal(rec.uploads[0].width, 128, 'first allocation rounds 65 up to a 128-texel capacity');
  const tex1 = rec.uploads[0].texture;
  const storageCountAfterFirst = rec.env.callsTo('texStorage2D').filter((c) => c.args[2] === RGBA32F).length;
  assert.equal(storageCountAfterFirst, 1);

  applyPoints(p100);
  assert.equal(rec.uploads.length, 2, 'different data uploads again');
  assert.equal(rec.uploads[1].texture, tex1, '100 points reuse the 128-texel texture');
  assert.equal(rec.env.callsTo('texStorage2D').filter((c) => c.args[2] === RGBA32F).length, 1, 'no reallocation within capacity');

  applyPoints(p257);
  assert.equal(rec.uploads.length, 3);
  assert.equal(rec.uploads[2].width, 512, '257 points grow to a 512-texel texture');
  const tex2 = rec.uploads[2].texture;
  assert.notEqual(tex2, tex1);
  assert.equal(rec.env.state.textures.has(tex1), false, 'replaced mask texture deleted (no GPU leak)');

  applyPoints(p4096);
  assert.equal(rec.uploads.length, 4);
  assert.equal(rec.uploads[3].width, 4096);
  assert.equal(rec.env.state.textures.has(tex2), false, 'second mask texture deleted on growth');
  assert.equal(rec.env.callsTo('texStorage2D').filter((c) => c.args[2] === RGBA32F).length, 3);
  assert.equal(pool.getStats().inUse, 0);
});

test('multi-row layout: MAX_TEXTURE_SIZE 2048 splits 4096 points into 2048x2 with u_maskTexWidth 2048', () => {
  const points = polygonPoints(4096);
  const rec = createRecordingEnv({ maxTextureSize: 2048 });
  const { gl } = rec;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points } })] });
  assert.equal(res.ok, true);
  assert.equal(rec.env.errors.length, 0);
  assert.equal(rec.uploads.length, 1);
  const upload = rec.uploads[0];
  assert.equal(upload.width, 2048);
  assert.equal(upload.height, 2);
  const draw = compositeDraws(rec.env)[0];
  assert.equal(draw.uniforms.u_maskTexWidth, 2048);
  for (const index of [0, 63, 64, 2047, 2048, 3000, 4095]) {
    assert.deepEqual(
      texelFetchXY(upload, upload.width, index),
      [points[index].x, points[index].y],
      `vertex ${index} fetched through the 2048-wide multi-row layout`,
    );
  }
  assert.equal(pool.getStats().inUse, 0);
});

test('>4096 points fails fast with a structured MASK_POINTS_EXCEEDED error, never skipped or drawn unmasked', () => {
  const manyPoints = polygonPoints(MAX_MASK_POINTS + 1);
  const oversizeMask = { type: 'polygon', points: manyPoints };

  assert.throws(
    () => normalizeBackdropMask(oversizeMask),
    (err) => err instanceof RangeError && /4096 point domain ceiling/.test(err.message),
    'normalizeBackdropMask rejects 4097 points with the 4096 ceiling message',
  );

  assert.throws(
    () => computeBackdropBlurRegion(makeItem({ resolvedClipPath: oversizeMask }), { viewportWidth: 400, viewportHeight: 300 }),
    (err) => err
      && err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED
      && err instanceof RangeError
      && /4097 points/.test(err.message)
      && /4096 point domain ceiling/.test(err.message),
    'region helper throws the structured overflow error',
  );

  const rec = createRecordingEnv();
  const { gl } = rec;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });

  // Default throwOnError: the whole pass rejects atomically before any GL work
  // (no earlier item composited, no skipped surrogate item, no unmasked blur).
  assert.throws(
    () => pass.apply({
      items: [
        makeItem({ nodeId: 1, resolvedClipPath: { type: 'polygon', points: polygonPoints(100) } }),
        makeItem({ nodeId: 2, resolvedClipPath: oversizeMask }),
      ],
    }),
    (err) => err
      && err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED
      && err.pointCount === MAX_MASK_POINTS + 1
      && err.maxMaskPoints === MAX_MASK_POINTS,
    'apply() throws MASK_POINTS_EXCEEDED for a 4097-point polygon',
  );
  assert.equal(rec.env.state.copyHistory.length, 0, 'no snapshot copy ran before the overflow rejection');
  assert.equal(compositeDraws(rec.env).length, 0, 'no composite draw (never unmasked blur)');
  assert.equal(rec.uploads.length, 0, 'no mask texture uploaded');
  assert.equal(pool.getStats().inUse, 0);

  // errorMode / throwOnError false returns the same structured failure.
  const res = pass.apply(
    { items: [makeItem({ nodeId: 1 }), makeItem({ nodeId: 2, resolvedClipPath: oversizeMask })] },
    { throwOnError: false },
  );
  assert.equal(res.ok, false);
  assert.equal(res.applied, false);
  assert.equal(res.code, BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED);
  assert.equal(res.reasonCode, BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED);
  assert.equal(res.appliedCount, 0, 'earlier sibling item was not composited (atomic pre-validation)');
  assert.equal(res.skippedCount, 0, 'overflow is not converted into a per-item skip');
  assert.equal(res.error.name, 'BackdropBlurPassError');
  assert.equal(res.error.code, BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED);
  assert.notEqual(res.items.length, 1);
  assert.equal(rec.env.state.copyHistory.length, 0);
  assert.equal(compositeDraws(rec.env).length, 0);
  assert.equal(pool.getStats().inUse, 0);

  // Factory-level return mode reports it too, never drawing the blur unmasked.
  const returnPass = createBackdropBlurPass({ gl, fboPool: pool, throwOnError: false });
  const res2 = returnPass.apply({ items: [makeItem({ resolvedClipPath: oversizeMask })] });
  assert.equal(res2.ok, false);
  assert.equal(res2.code, BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED);
  assert.equal(compositeDraws(rec.env).length, 0);
  assert.equal(rec.env.state.copyHistory.length, 0);

  // 4096 points is still valid (only 4097 overflows).
  const atCeiling = pass.apply({ items: [makeItem({ resolvedClipPath: { type: 'polygon', points: polygonPoints(MAX_MASK_POINTS) } })] });
  assert.equal(atCeiling.ok, true);
  assert.equal(atCeiling.appliedCount, 1);
  assert.equal(compositeDraws(rec.env).length, 1);
});

test('malformed polygon masks still fail closed and non-polygon masks are unaffected', () => {
  const badMasks = [
    ['two points', { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] }],
    ['nan x', { type: 'polygon', points: [{ x: 0, y: 0 }, { x: Number.NaN, y: 0 }, { x: 0, y: 10 }] }],
    ['infinite y', { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: Number.POSITIVE_INFINITY }] }],
    ['non-array points', { type: 'polygon', points: 'nope' }],
    ['bad fillRule', { type: 'polygon', fillRule: 'banana', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }] }],
  ];
  for (const [label, mask] of badMasks) {
    const rec = createRecordingEnv();
    const { gl } = rec;
    gl.viewport(0, 0, 400, 300);
    const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = createBackdropBlurPass({ gl, fboPool: pool });
    const res = pass.apply({ items: [makeItem({ mask })] }, { throwOnError: false });
    assert.equal(res.ok, false, `${label}: rejected`);
    assert.equal(res.code, BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM, `${label}: INVALID_ITEM code`);
    assert.equal(res.appliedCount, 0, `${label}: no item applied`);
    assert.equal(rec.env.state.copyHistory.length, 0, `${label}: rejected before any GL work`);
    assert.equal(compositeDraws(rec.env).length, 0, `${label}: no composite draw`);
    assert.equal(rec.uploads.length, 0, `${label}: nothing uploaded`);
    assert.equal(pool.getStats().inUse, 0, `${label}: no FBO leak`);
  }

  // Non-polygon masks keep their existing uniforms/branches; no mask texture.
  const rec = createRecordingEnv();
  const { gl } = rec;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  const res = pass.apply({
    items: [
      makeItem({ nodeId: 1, mask: { type: 'circle', center: { x: 60, y: 60 }, radius: 30 } }),
      makeItem({ nodeId: 2, mask: { type: 'ellipse', center: { x: 60, y: 60 }, radiusX: 40, radiusY: 12 } }),
      makeItem({
        nodeId: 3,
        mask: { type: 'inset', rect: { x: 0, y: 10, width: 120, height: 90 }, round: { horizontal: [12, 12, 12, 12] } },
      }),
      makeItem({ nodeId: 4 }),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 4);
  assert.equal(rec.uploads.length, 0, 'no mask point upload for non-polygon masks');
  assert.equal(rec.env.callsTo('texStorage2D').filter((c) => c.args[2] === RGBA32F).length, 0, 'no RGBA32F table allocated');
  const draws = compositeDraws(rec.env);
  assert.equal(draws.length, 4);
  assert.deepEqual(draws.map((d) => d.uniforms.u_maskType), [3, 4, 2, 0]);
  assert.ok(draws.every((d) => d.uniforms.u_maskPointCount === 0), 'polygon branch skipped (count 0)');
  assert.ok(draws.every((d) => d.uniforms.u_maskPointsTex === MASK_POINT_TEXTURE_UNIT), 'sampler still bound to dedicated unit');
  assert.ok(draws.every((d) => d.textures.u_maskPointsTex === null), 'no mask texture bound for non-polygon draws');
  assert.equal(rec.env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('shader source: no uniform vec2 u_maskPoints[64], texelFetch on u_maskPointsTex with 4096 loop bound', () => {
  const source = blurModule.shaderSources.backdropCompositeFragment;
  assert.equal(source.includes('uniform vec2 u_maskPoints'), false, 'u_maskPoints uniform array removed');
  assert.equal(source.includes('u_maskPoints['), false, 'no direct u_maskPoints indexing remains');
  assert.equal(source.includes('uniform vec2 u_maskPoints[64]'), false, 'old 64-point uniform declaration gone');
  assert.ok(source.includes('uniform sampler2D u_maskPointsTex'), 'declares u_maskPointsTex sampler');
  assert.ok(source.includes('uniform int u_maskTexWidth'), 'declares u_maskTexWidth row stride');
  assert.ok(source.includes('uniform int u_maskPointCount'), 'declares u_maskPointCount');
  assert.ok(
    source.includes('texelFetch(u_maskPointsTex, ivec2(i % u_maskTexWidth, i / u_maskTexWidth), 0)'),
    'vertex fetch uses texelFetch with integer coordinates',
  );
  assert.ok(source.includes(`for (int i = 0; i < ${MAX_MASK_POINTS}; i++)`), 'loop bound is the 4096 domain ceiling');
  assert.ok(source.includes('if (i >= u_maskPointCount) break;'), 'loop breaks at the active point count');
  assert.ok(source.includes('u_maskPointCount < 3'), 'degenerate polygon guard preserved');
  assert.ok(source.includes('vec2 prev = maskPointAt(u_maskPointCount - 1);'), 'closing edge fetches the last vertex from the table');

  // Linked program uniform table (mock parser mirrors real getUniformLocation).
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const programs = createCompositePrograms(env.gl);
  const uniformNames = Array.from(programs.composite.uniforms.keys());
  assert.ok(uniformNames.includes('u_maskPointsTex'));
  assert.ok(uniformNames.includes('u_maskTexWidth'));
  assert.ok(uniformNames.includes('u_maskPointCount'));
  assert.equal(uniformNames.includes('u_maskPoints'), false, 'no u_maskPoints uniform in the linked program');
  assert.equal(programs.composite.samplerUnits.get('u_maskPointsTex'), GL.TEXTURE0 + MASK_POINT_TEXTURE_UNIT, 'sampler seeded to the dedicated unit at program creation');
});
