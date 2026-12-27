import { createFboPool } from './fbo-pool.mjs';

const GL_FALLBACK = Object.freeze({
  FLUSH: 0xaa11,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  VIEWPORT: 0x0ba2,
  COLOR_BUFFER_BIT: 0x4000,
  COLOR_CLEAR_VALUE: 0x0c22,
  NEAREST: 0x2600,
  TRIANGLE_STRIP: 0x0005,
  BLEND: 0x0be2,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  SCISSOR_TEST: 0x0c11,
  SCISSOR_BOX: 0x0c10,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  FUNC_ADD: 0x8006,
  FRAGMENT_SHADER: 0x8b30,
  VERTEX_SHADER: 0x8b31,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ACTIVE_TEXTURE: 0x84e0,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
});

function enumOf(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

function callIf(gl, method, ...args) {
  if (typeof gl[method] === 'function') return gl[method](...args);
  return undefined;
}

function safeGetParameter(gl, pname) {
  if (typeof gl.getParameter !== 'function' || pname === undefined) return undefined;
  try {
    return gl.getParameter(pname);
  } catch {
    return undefined;
  }
}

export const MAX_GAUSSIAN_KERNEL_RADIUS = 64;
export const MAX_GAUSSIAN_KERNEL_TAPS = MAX_GAUSSIAN_KERNEL_RADIUS * 2 + 1;

export function buildSeparableKernel(sigma, radius) {
  const s = Number(sigma);
  if (sigma === undefined || sigma === null || (Number.isFinite(s) && s <= 0)) {
    return [1];
  }
  if (!Number.isFinite(s)) {
    throw new RangeError(`buildSeparableKernel: sigma must be finite, got ${String(sigma)}`);
  }
  let r = radius === undefined ? Math.ceil(s * 3) : radius;
  if (!Number.isFinite(r) || r < 0) {
    throw new RangeError(`buildSeparableKernel: radius must be >= 0, got ${String(radius)}`);
  }
  r = Math.floor(r);
  if (r === 0) return [1];
  if (r > MAX_GAUSSIAN_KERNEL_RADIUS) {
    throw new RangeError(`buildSeparableKernel: radius ${r} exceeds maximum ${MAX_GAUSSIAN_KERNEL_RADIUS}`);
  }

  const denom = 2 * s * s;
  const weights = new Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i += 1) {
    const w = Math.exp(-(i * i) / denom);
    weights[i + r] = w;
    sum += w;
  }
  if (sum <= 0) return [1];
  for (let i = 0; i < weights.length; i += 1) {
    weights[i] = weights[i] / sum;
  }
  const half = (weights.length - 1) >> 1;
  for (let i = 1; i <= half; i += 1) {
    const sym = (weights[half - i] + weights[half + i]) / 2;
    weights[half - i] = sym;
    weights[half + i] = sym;
  }
  const sum2 = weights.reduce((a, b) => a + b, 0);
  const centerIdx = half;
  weights[centerIdx] += 1 - sum2;
  return weights;
}

export function buildDualKawasePasses(blurPx, levels = 2, baseSize) {
  const b = blurPx === undefined ? 0 : Number(blurPx);
  if (!Number.isFinite(b) || b < 0) {
    throw new RangeError(`buildDualKawasePasses: blurPx must be a non-negative finite number, got ${String(blurPx)}`);
  }
  if (!Number.isInteger(levels) || levels < 0) {
    throw new RangeError(`buildDualKawasePasses: levels must be a non-negative integer, got ${String(levels)}`);
  }
  const passes = [];
  const down = [];
  const up = [];
  const bw = baseSize && Number.isFinite(baseSize.width) ? baseSize.width : undefined;
  const bh = baseSize && Number.isFinite(baseSize.height) ? baseSize.height : undefined;

  if (b === 0 || levels === 0) {
    attachPlanMeta(passes, down, up, 0, b);
    return passes;
  }

  const effectiveLevels = levels;
  const strength = Math.max(0.5, Math.min(8, (b / 8) || 1));

  for (let i = 1; i <= effectiveLevels; i += 1) {
    const scale = 1 / 2 ** i;
    const p = {
      index: passes.length,
      type: 'downsample',
      kind: 'down',
      direction: 'down',
      level: i,
      scale,
      divisor: 2 ** i,
      offset: 0.5 + (i - 1) * 0.5 * strength,
      blurPx: b,
    };
    if (bw !== undefined) p.width = Math.max(1, Math.ceil(bw * scale));
    if (bh !== undefined) p.height = Math.max(1, Math.ceil(bh * scale));
    passes.push(p);
    down.push(p);
  }

  for (let i = effectiveLevels - 1; i >= 0; i -= 1) {
    const scale = i === 0 ? 1 : 1 / 2 ** i;
    const p = {
      index: passes.length,
      type: 'upsample',
      kind: 'up',
      direction: 'up',
      level: i + 1,
      targetLevel: i,
      scale,
      divisor: i === 0 ? 1 : 2 ** i,
      offset: 0.5 + i * 0.5 * strength,
      blurPx: b,
    };
    if (bw !== undefined) p.width = Math.max(1, Math.ceil(bw * scale));
    if (bh !== undefined) p.height = Math.max(1, Math.ceil(bh * scale));
    passes.push(p);
    up.push(p);
  }

  attachPlanMeta(passes, down, up, effectiveLevels, b);
  return passes;
}

function attachPlanMeta(passes, down, up, effectiveLevels, blurPx) {
  Object.defineProperties(passes, {
    passes: { value: passes, enumerable: false },
    down: { value: down, enumerable: false },
    downPasses: { value: down, enumerable: false },
    up: { value: up, enumerable: false },
    upPasses: { value: up, enumerable: false },
    levels: { value: effectiveLevels, enumerable: false },
    blurPx: { value: blurPx, enumerable: false },
  });
}

export function normalizeRect(rect, label = 'rect') {
  if (Array.isArray(rect) || ArrayBuffer.isView(rect)) {
    if (rect.length < 4) throw new RangeError(`${label}: array rect needs 4 numbers [x, y, width, height]`);
    return [Number(rect[0]), Number(rect[1]), Number(rect[2]), Number(rect[3])];
  }
  if (rect && typeof rect === 'object') {
    const x = Number(rect.x !== undefined ? rect.x : (rect.left !== undefined ? rect.left : 0));
    const y = Number(rect.y !== undefined ? rect.y : (rect.top !== undefined ? rect.top : 0));
    const w = Number(rect.width !== undefined ? Number(rect.width) : Number(rect.w));
    const h = Number(rect.height !== undefined ? Number(rect.height) : Number(rect.h));
    return [x, y, w, h];
  }
  throw new TypeError(`${label}: expected { x, y, width, height } or [x, y, width, height]`);
}

export function normalizeRadii(radius, width, height) {
  const maxR = Math.max(0, Math.min(width, height) / 2);
  const norm = (v) => {
    if (v === undefined || v === null) return 0;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new RangeError(`normalizeRadii: radius must be finite, got ${String(v)}`);
    return Math.max(0, Math.min(maxR, n));
  };
  if (typeof radius === 'number') {
    const r = norm(radius);
    return [r, r, r, r];
  }
  if (Array.isArray(radius) || ArrayBuffer.isView(radius)) {
    if (radius.length >= 4) return [norm(radius[0]), norm(radius[1]), norm(radius[2]), norm(radius[3])];
    if (radius.length === 1) return [norm(radius[0]), norm(radius[0]), norm(radius[0]), norm(radius[0])];
    if (radius.length === 2) {
      const a = norm(radius[0]);
      const b = norm(radius[1]);
      return [a, b, a, b];
    }
    if (radius.length === 3) {
      const a = norm(radius[0]);
      const b = norm(radius[1]);
      const c = norm(radius[2]);
      return [a, b, c, b];
    }
  }
  if (radius && typeof radius === 'object') {
    return [
      norm(radius.topLeft !== undefined ? radius.topLeft : radius.tl),
      norm(radius.topRight !== undefined ? radius.topRight : radius.tr),
      norm(radius.bottomRight !== undefined ? radius.bottomRight : radius.br),
      norm(radius.bottomLeft !== undefined ? radius.bottomLeft : radius.bl),
    ];
  }
  return [0, 0, 0, 0];
}

export function normalizeTintColor(tintColor) {
  if (tintColor === undefined || tintColor === null) return [0, 0, 0, 0];
  if (Array.isArray(tintColor) || ArrayBuffer.isView(tintColor)) {
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    const r = num(tintColor[0]);
    const g = num(tintColor[1]);
    const b = num(tintColor[2]);
    // A missing alpha defaults to opaque; a present but non-finite alpha is a caller bug and
    // must not silently become fully opaque (same fail-closed rule as the RGB channels above).
    const a = tintColor.length > 3 && tintColor[3] !== undefined && tintColor[3] !== null
      ? Number(tintColor[3])
      : 1;
    if (!Number.isFinite(a)) {
      throw new RangeError(`normalizeTintColor: alpha must be finite, got ${String(tintColor[3])}`);
    }
    const scale = Math.max(r, g, b) > 1.0001 ? 1 / 255 : 1;
    return [
      clamp01(r * scale),
      clamp01(g * scale),
      clamp01(b * scale),
      clamp01(a),
    ];
  }
  if (typeof tintColor === 'string') {
    const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(tintColor.trim());
    if (hex) {
      let h = hex[1];
      if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
      const r = parseInt(h.slice(0, 2), 16) / 255;
      const g = parseInt(h.slice(2, 4), 16) / 255;
      const b = parseInt(h.slice(4, 6), 16) / 255;
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
    throw new TypeError(`normalizeTintColor: unsupported color string '${tintColor}'`);
  }
  if (typeof tintColor === 'object' && !ArrayBuffer.isView(tintColor)) {
    return normalizeTintColor([
      tintColor.r !== undefined ? tintColor.r : tintColor.red,
      tintColor.g !== undefined ? tintColor.g : tintColor.green,
      tintColor.b !== undefined ? tintColor.b : tintColor.blue,
      tintColor.a !== undefined ? tintColor.a : tintColor.alpha !== undefined ? tintColor.alpha : 1,
    ]);
  }
  throw new TypeError('normalizeTintColor: unsupported tintColor format');
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Direct-plan helpers (backdropFilterPassPlan / runBackdropPass) use the same accepted
// algorithm names as createBackdropBlurPass, but fail closed instead of silently defaulting.
function resolvePlanAlgorithm(value) {
  if (value === undefined || value === null || value === '') return 'kawase';
  const name = String(value).trim().toLowerCase();
  if (name === 'gaussian') return 'gaussian';
  if (name === 'kawase' || name === 'dual-kawase' || name === 'dualkawase') return 'kawase';
  throw new RangeError(`algorithm must be 'kawase' or 'gaussian', got ${String(value)}`);
}

/**
 * JS reference for BACKDROP_COMPOSITE_FRAGMENT's premultiplied over composite.
 * `bg` is premultiplied RGBA sampled from the screen/offscreen target; `tintColor` is
 * NON-premultiplied RGBA. Matches the GLSL:
 *   t = clamp01(tintColor.a)
 *   srcPremultRgb = tintColor.rgb * t + bg.rgb * (1 - t)
 *   srcA = t + bg.a * (1 - t)
 *   k = clamp01(coverage) * opacity
 *   result = [srcPremultRgb * k, srcA * k]
 * The fragment is then blended with (ONE, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA).
 */
export function computeBackdropComposite({
  bg = [0, 0, 0, 0],
  tintColor = [0, 0, 0, 0],
  coverage = 1,
  opacity = 1,
} = {}) {
  const t = clamp01(Number(tintColor[3]) || 0);
  const k = clamp01(Number(coverage) || 0) * (Number(opacity) || 0);
  const inv = 1 - t;
  const bgR = Number(bg[0]) || 0;
  const bgG = Number(bg[1]) || 0;
  const bgB = Number(bg[2]) || 0;
  const bgA = Number(bg[3]) || 0;
  return [
    ((Number(tintColor[0]) || 0) * t + bgR * inv) * k,
    ((Number(tintColor[1]) || 0) * t + bgG * inv) * k,
    ((Number(tintColor[2]) || 0) * t + bgB * inv) * k,
    (t + bgA * inv) * k,
  ];
}

/**
 * Backdrop pass plan. All rects are page pixels with top-left origin.
 * `uvClamp` / `kClamp` are page-normalized top-left UV of the element border box.
 * `sourceUvRect` is the blur window mapped into page-texture UV with GL orientation (v = 0 at bottom).
 * `windowUvClamp` is the kClamp border box in canonical window UV (0,0 = window bottom-left,
 * 1,1 = window top-right) used by every internal blur pass.
 * `passes` mirrors exactly the pass chain runBackdropPass executes (before the final composite):
 * one half-resolution downsample copy followed by the blur chain when blurPx > 0, empty when blurPx = 0.
 */
export function backdropFilterPassPlan({
  rect,
  radius = 0,
  blurPx = 0,
  viewportWidth,
  viewportHeight,
  levels = 2,
  algorithm = 'kawase',
} = {}) {
  if (!rect) throw new TypeError('backdropFilterPassPlan: rect is required');
  const [rx, ry, rw, rh] = normalizeRect(rect, 'rect');
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw < 0 || rh < 0) {
    throw new RangeError(`backdropFilterPassPlan: invalid rect [${[rx, ry, rw, rh].join(', ')}]`);
  }
  const vw = Number(viewportWidth !== undefined ? viewportWidth : rw);
  const vh = Number(viewportHeight !== undefined ? viewportHeight : rh);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
    throw new RangeError(`backdropFilterPassPlan: viewportWidth/viewportHeight must be > 0, got ${String(vw)}x${String(vh)}`);
  }
  const b = Number(blurPx === undefined || blurPx === null ? 0 : blurPx);
  if (!Number.isFinite(b) || b < 0) {
    throw new RangeError(`backdropFilterPassPlan: blurPx must be >= 0, got ${String(blurPx)}`);
  }
  const algo = resolvePlanAlgorithm(algorithm);

  const clampedRect = [
    Math.max(0, Math.min(vw, rx)),
    Math.max(0, Math.min(vh, ry)),
    0,
    0,
  ];
  const right = Math.max(0, Math.min(vw, rx + rw));
  const bottom = Math.max(0, Math.min(vh, ry + rh));
  clampedRect[2] = Math.max(0, right - clampedRect[0]);
  clampedRect[3] = Math.max(0, bottom - clampedRect[1]);

  const reach = b > 0 ? Math.ceil(b * 1.5) + 2 : 2;
  const winX0 = Math.max(0, Math.floor(clampedRect[0] - reach));
  const winY0 = Math.max(0, Math.floor(clampedRect[1] - reach));
  const winX1 = Math.min(vw, Math.ceil(clampedRect[0] + clampedRect[2] + reach));
  const winY1 = Math.min(vh, Math.ceil(clampedRect[1] + clampedRect[3] + reach));
  const winW = Math.max(0, winX1 - winX0);
  const winH = Math.max(0, winY1 - winY0);
  const windowRect = [winX0, winY0, winW, winH];
  const empty = clampedRect[2] <= 0 || clampedRect[3] <= 0 || winW <= 0 || winH <= 0;

  const radii = normalizeRadii(radius, clampedRect[2], clampedRect[3]);
  const uvClamp = [
    clampedRect[0] / vw,
    clampedRect[1] / vh,
    (clampedRect[0] + clampedRect[2]) / vw,
    (clampedRect[1] + clampedRect[3]) / vh,
  ];
  const glUv = (px, py) => [px / vw, 1 - py / vh];
  const sourceUvRect = empty
    ? [0, 0, 0, 0]
    : [
      glUv(winX0, winY1)[0],
      glUv(winX0, winY1)[1],
      glUv(winX1, winY0)[0],
      glUv(winX1, winY0)[1],
    ];
  const windowUvClamp = empty
    ? [0, 0, 0, 0]
    : [
      (clampedRect[0] - winX0) / winW,
      1 - (clampedRect[1] + clampedRect[3] - winY0) / winH,
      (clampedRect[0] + clampedRect[2] - winX0) / winW,
      1 - (clampedRect[1] - winY0) / winH,
    ];

  const halfW = Math.max(1, Math.ceil(winW / 2));
  const halfH = Math.max(1, Math.ceil(winH / 2));

  const passes = [];
  if (!empty && b > 0) {
    passes.push({
      index: passes.length,
      kind: 'copy',
      type: 'snapshot-downsample',
      passType: 'snapshot-downsample',
      direction: 'down',
      level: 0,
      scale: 1,
      width: halfW,
      height: halfH,
      offset: 0,
    });
    if (algo === 'kawase') {
      const chain = buildDualKawasePasses(b, levels, { width: halfW, height: halfH });
      for (const p of chain) {
        passes.push({
          index: passes.length,
          kind: p.kind,
          type: p.type,
          passType: p.type,
          direction: p.direction,
          level: p.level,
          scale: p.scale,
          width: p.width,
          height: p.height,
          offset: p.offset,
        });
      }
    } else {
      passes.push({
        index: passes.length,
        kind: 'gaussianH',
        type: 'gaussian-horizontal',
        passType: 'gaussian-horizontal',
        direction: 'horizontal',
        level: 0,
        scale: 1,
        width: halfW,
        height: halfH,
        offset: 0,
      });
      passes.push({
        index: passes.length,
        kind: 'gaussianV',
        type: 'gaussian-vertical',
        passType: 'gaussian-vertical',
        direction: 'vertical',
        level: 0,
        scale: 1,
        width: halfW,
        height: halfH,
        offset: 0,
      });
    }
  }
  const downPasses = passes.filter((p) => p.kind === 'down');
  const upPasses = passes.filter((p) => p.kind === 'up');

  return {
    rect: [rx, ry, rw, rh],
    clampedRect,
    windowRect,
    region: windowRect,
    width: winW,
    height: winH,
    halfWidth: halfW,
    halfHeight: halfH,
    radius: radii[0],
    radii,
    blurPx: b,
    reach,
    levels: b > 0 && algo === 'kawase' ? levels : 0,
    algorithm: algo,
    viewportWidth: vw,
    viewportHeight: vh,
    uvClamp,
    kClamp: uvClamp,
    windowUvClamp,
    sourceUvRect,
    compositeUvRect: sourceUvRect,
    passes,
    downPasses,
    upPasses,
    empty,
    needsCopy: false,
  };
}

const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const COPY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
out vec4 outColor;
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  outColor = texture(u_texture, uv);
}
`;

const GAUSSIAN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_uvClamp;
uniform vec2 u_texelSize;
uniform vec2 u_step;
uniform float u_weights[129];
uniform int u_radius;
out vec4 outColor;
vec2 mapWindowUv(vec2 windowUv) {
  vec2 clamped = clamp(windowUv, u_uvClamp.xy, u_uvClamp.zw);
  return u_uvRect.xy + clamped * (u_uvRect.zw - u_uvRect.xy);
}
void main() {
  vec4 sum = texture(u_texture, mapWindowUv(v_uv)) * u_weights[u_radius];
  for (int i = 1; i <= 64; i++) {
    if (i > u_radius) break;
    vec2 offset = u_step * u_texelSize * float(i);
    sum += texture(u_texture, mapWindowUv(v_uv - offset)) * u_weights[u_radius - i];
    sum += texture(u_texture, mapWindowUv(v_uv + offset)) * u_weights[u_radius + i];
  }
  outColor = sum;
}
`;

const DUAL_KAWASE_DOWN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_uvClamp;
uniform vec2 u_texelSize;
uniform float u_offset;
out vec4 outColor;
vec2 mapWindowUv(vec2 windowUv) {
  vec2 clamped = clamp(windowUv, u_uvClamp.xy, u_uvClamp.zw);
  return u_uvRect.xy + clamped * (u_uvRect.zw - u_uvRect.xy);
}
void main() {
  vec2 halfStep = u_texelSize * (u_offset + 0.5);
  vec4 sum = texture(u_texture, mapWindowUv(v_uv)) * 4.0;
  sum += texture(u_texture, mapWindowUv(v_uv - halfStep));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(halfStep.x, -halfStep.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(-halfStep.x, halfStep.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + halfStep));
  outColor = sum / 8.0;
}
`;

const DUAL_KAWASE_UP_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_uvClamp;
uniform vec2 u_texelSize;
uniform float u_offset;
out vec4 outColor;
vec2 mapWindowUv(vec2 windowUv) {
  vec2 clamped = clamp(windowUv, u_uvClamp.xy, u_uvClamp.zw);
  return u_uvRect.xy + clamped * (u_uvRect.zw - u_uvRect.xy);
}
void main() {
  // Symmetric 12-weight 8-tap kernel (sum = 12, centroid = (0, 0)):
  // (-2,0):1, (-1,-1):2, (0,-2):1, (1,-1):2, (2,0):1, (1,1):2, (0,2):1, (-1,1):2.
  vec2 stepUv = u_texelSize * (u_offset + 0.5);
  vec4 sum = texture(u_texture, mapWindowUv(v_uv + vec2(-2.0 * stepUv.x, 0.0)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(-stepUv.x, -stepUv.y))) * 2.0;
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(0.0, -2.0 * stepUv.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(stepUv.x, -stepUv.y))) * 2.0;
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(2.0 * stepUv.x, 0.0)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(stepUv.x, stepUv.y))) * 2.0;
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(0.0, 2.0 * stepUv.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(-stepUv.x, stepUv.y))) * 2.0;
  outColor = sum / 12.0;
}
`;

const BACKDROP_COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_quadRect;
uniform vec4 u_rect;
uniform vec4 u_window;
uniform vec4 u_radius;
uniform vec4 u_tintColor;
uniform float u_opacity;
out vec4 outColor;

float roundedBoxSdf(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - (halfSize - vec2(r));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float cornerRadiusFor(vec2 localPos, vec2 size) {
  float r = u_radius.x;
  if (localPos.x > size.x - r && localPos.y < r) r = u_radius.y;
  else if (localPos.x > size.x - r && localPos.y >= size.y - r) r = u_radius.z;
  else if (localPos.x <= r && localPos.y >= size.y - r) r = u_radius.w;
  return r;
}

void main() {
  vec2 frag = vec2(u_quadRect.x + v_uv.x * u_quadRect.z, u_quadRect.y + (1.0 - v_uv.y) * u_quadRect.w);
  vec2 localPos = frag - u_rect.xy;
  if (localPos.x < 0.0 || localPos.y < 0.0 || localPos.x > u_rect.z || localPos.y > u_rect.w) discard;
  float r = cornerRadiusFor(localPos, u_rect.zw);
  float d = roundedBoxSdf(localPos - u_rect.zw * 0.5, u_rect.zw * 0.5, r);
  float coverage = clamp(0.5 - d, 0.0, 1.0);
  float k = coverage * u_opacity;
  if (k <= 0.0) discard;
  vec2 windowUv = vec2((frag.x - u_window.x) / u_window.z, 1.0 - (frag.y - u_window.y) / u_window.w);
  vec2 uv = u_uvRect.xy + clamp(windowUv, 0.0, 1.0) * (u_uvRect.zw - u_uvRect.xy);
  vec4 bg = texture(u_texture, uv);
  float t = u_tintColor.a;
  vec3 srcPremultRgb = u_tintColor.rgb * t + bg.rgb * (1.0 - t);
  float srcA = t + bg.a * (1.0 - t);
  outColor = vec4(srcPremultRgb * k, srcA * k);
}
`;

// Group-layer composite vertex stage: attributeless unit quad (TRIANGLE_STRIP, gl_VertexID
// 0..3 -> (0,0),(1,0),(0,1),(1,1)). Quad coordinates become layer-local pixel coordinates
// (origin at the layer content top-left, y down, 0..layerSize), `u_matrix` (column-major 3x3)
// maps them to parent-target page coordinates, and `u_viewport` (the fixed parent target
// viewport [x, y, w, h]) projects page coordinates into clip space the same way the layer FBO
// captured them: window = (vp.x + page.x, vp.y + vp.h - page.y), NDC in [-1, 1].
const GROUP_LAYER_VERTEX = `#version 300 es
precision highp float;
uniform mat3 u_matrix;
uniform vec2 u_layerSize;
uniform vec4 u_viewport;
out vec2 v_uv;
void main() {
  vec2 q = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  v_uv = q;
  vec2 localPx = vec2(q.x, 1.0 - q.y) * u_layerSize;
  vec2 page = (u_matrix * vec3(localPx, 1.0)).xy;
  vec2 win = vec2(u_viewport.x + page.x, u_viewport.y + u_viewport.w - page.y);
  vec2 ndc = ((win - u_viewport.xy) / u_viewport.zw) * 2.0 - 1.0;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const GROUP_LAYER_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform float u_opacity;
uniform vec4 u_uvRect;
uniform vec4 u_radius;
uniform vec2 u_layerSizePx;
out vec4 outColor;
float roundedBoxSdf(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - (halfSize - vec2(r));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
float cornerRadiusFor(vec2 localPos, vec2 size) {
  float r = u_radius.x;
  if (localPos.x > size.x - r && localPos.y < r) r = u_radius.y;
  else if (localPos.x > size.x - r && localPos.y >= size.y - r) r = u_radius.z;
  else if (localPos.x <= r && localPos.y >= size.y - r) r = u_radius.w;
  return r;
}
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  vec4 src = texture(u_texture, uv);
  float a = clamp(src.a, 0.0, 1.0);
  vec2 size = u_layerSizePx;
  vec2 localPos = vec2(v_uv.x, 1.0 - v_uv.y) * size;
  float maxR = max(u_radius.x, max(u_radius.y, max(u_radius.z, u_radius.w)));
  float coverage = 1.0;
  if (maxR > 0.0 && size.x > 0.0 && size.y > 0.0) {
    float r = cornerRadiusFor(localPos, size);
    float d = roundedBoxSdf(localPos - size * 0.5, size * 0.5, r);
    coverage = clamp(0.5 - d, 0.0, 1.0);
  }
  outColor = vec4(clamp(src.rgb, 0.0, 1.0), a) * u_opacity * coverage;
}
`;

export const shaderSources = Object.freeze({
  fullscreenVertex: FULLSCREEN_VERTEX,
  vertex: FULLSCREEN_VERTEX,
  quadVertex: FULLSCREEN_VERTEX,
  groupLayerVertex: GROUP_LAYER_VERTEX,
  copyFragment: COPY_FRAGMENT,
  gaussianHorizontalFragment: GAUSSIAN_FRAGMENT,
  gaussianVerticalFragment: GAUSSIAN_FRAGMENT,
  separableBlurHorizontalFragment: GAUSSIAN_FRAGMENT,
  separableBlurVerticalFragment: GAUSSIAN_FRAGMENT,
  dualKawaseDownFragment: DUAL_KAWASE_DOWN_FRAGMENT,
  dualKawaseUpFragment: DUAL_KAWASE_UP_FRAGMENT,
  backdropCompositeFragment: BACKDROP_COMPOSITE_FRAGMENT,
  roundedCompositeFragment: BACKDROP_COMPOSITE_FRAGMENT,
  groupLayerFragment: GROUP_LAYER_FRAGMENT,
});

export const shaders = shaderSources;

const PROGRAM_CACHE = new WeakMap();
const INTERNAL_POOLS = new WeakMap();
const INTERNAL_POOL_BUCKET = 32;

function getInternalPool(gl, needWidth, needHeight) {
  const needW = Math.ceil(Math.max(needWidth, 64) / INTERNAL_POOL_BUCKET) * INTERNAL_POOL_BUCKET;
  const needH = Math.ceil(Math.max(needHeight, 64) / INTERNAL_POOL_BUCKET) * INTERNAL_POOL_BUCKET;
  let pool = INTERNAL_POOLS.get(gl);
  if (!pool) {
    pool = createFboPool({
      gl,
      maxWidth: Math.max(4096, needW),
      maxHeight: Math.max(4096, needH),
      bucketSize: INTERNAL_POOL_BUCKET,
    });
    INTERNAL_POOLS.set(gl, pool);
  } else if (needW > pool.maxWidth || needH > pool.maxHeight) {
    pool.resize(Math.max(needW, pool.maxWidth), Math.max(needH, pool.maxHeight));
  }
  return pool;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (typeof gl.getShaderParameter === 'function') {
    const ok = gl.getShaderParameter(shader, enumOf(gl, 'COMPILE_STATUS'));
    if (ok === false) {
      const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '';
      callIf(gl, 'deleteShader', shader);
      throw new Error(`blur: shader compile failed: ${String(log || '')}`);
    }
  }
  return shader;
}

function createProgram(gl, fragmentSource, vertexSource = FULLSCREEN_VERTEX) {
  const program = gl.createProgram();
  let vs = null;
  let fs = null;
  try {
    vs = compileShader(gl, enumOf(gl, 'VERTEX_SHADER'), vertexSource);
    fs = compileShader(gl, enumOf(gl, 'FRAGMENT_SHADER'), fragmentSource);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (typeof gl.deleteShader === 'function') {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      vs = null;
      fs = null;
    }
    if (typeof gl.getProgramParameter === 'function') {
      const ok = gl.getProgramParameter(program, enumOf(gl, 'LINK_STATUS'));
      if (ok === false) {
        const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '';
        callIf(gl, 'deleteProgram', program);
        throw new Error(`blur: program link failed: ${String(log || '')}`);
      }
    }
  } catch (err) {
    if (vs) callIf(gl, 'deleteShader', vs);
    if (fs) callIf(gl, 'deleteShader', fs);
    callIf(gl, 'deleteProgram', program);
    throw err;
  }
  return program;
}

export function createCompositePrograms(gl) {
  if (!gl || typeof gl.createProgram !== 'function' || typeof gl.createShader !== 'function') {
    return null;
  }
  const cached = PROGRAM_CACHE.get(gl);
  if (cached) return cached;
  if (typeof gl.attachShader !== 'function' || typeof gl.shaderSource !== 'function') {
    return null;
  }
  const programs = {
    copy: createProgram(gl, COPY_FRAGMENT),
    gaussianH: createProgram(gl, GAUSSIAN_FRAGMENT),
    gaussianV: createProgram(gl, GAUSSIAN_FRAGMENT),
    down: createProgram(gl, DUAL_KAWASE_DOWN_FRAGMENT),
    up: createProgram(gl, DUAL_KAWASE_UP_FRAGMENT),
    composite: createProgram(gl, BACKDROP_COMPOSITE_FRAGMENT),
    groupLayer: createProgram(gl, GROUP_LAYER_FRAGMENT, GROUP_LAYER_VERTEX),
    locations: new Map(),
  };
  PROGRAM_CACHE.set(gl, programs);
  return programs;
}

function uniformLoc(gl, programs, key, name) {
  let map = programs.locations.get(key);
  if (!map) {
    map = new Map();
    programs.locations.set(key, map);
  }
  if (map.has(name)) return map.get(name);
  const loc = typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(programs[key], name) : null;
  map.set(name, loc);
  return loc;
}

function setUniform4f(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform4f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform4f(loc, v[0], v[1], v[2], v[3]);
}

function setUniform2f(gl, programs, key, name, x, y) {
  if (!programs || typeof gl.uniform2f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform2f(loc, x, y);
}

function setUniform1f(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1f(loc, v);
}

function setUniform1i(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1i !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1i(loc, v);
}

function setUniform1fv(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1fv !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1fv(loc, v);
}

function snapshotGLState(gl) {
  const drawRaw = safeGetParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
  const mergedRaw = drawRaw !== undefined ? drawRaw : safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING'));
  const drawFb = mergedRaw === undefined ? null : mergedRaw;
  const readRaw = safeGetParameter(gl, enumOf(gl, 'READ_FRAMEBUFFER_BINDING'));
  const readFb = readRaw === undefined ? drawFb : readRaw;
  const vpRaw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  const viewport = vpRaw && vpRaw.length >= 4 ? [vpRaw[0], vpRaw[1], vpRaw[2], vpRaw[3]] : null;
  const scissorRaw = safeGetParameter(gl, enumOf(gl, 'SCISSOR_BOX'));
  const scissorBox = scissorRaw && scissorRaw.length >= 4
    ? [Number(scissorRaw[0]), Number(scissorRaw[1]), Number(scissorRaw[2]), Number(scissorRaw[3])]
    : null;
  const activeRaw = safeGetParameter(gl, enumOf(gl, 'ACTIVE_TEXTURE'));
  const texture0 = enumOf(gl, 'TEXTURE0');
  const activeTex = activeRaw === undefined ? texture0 : activeRaw;

  // Read TEXTURE0 binding explicitly so the caller's active unit cannot alias it.
  callIf(gl, 'activeTexture', texture0);
  const unit0Raw = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  let activeRawTex;
  if (activeTex !== texture0) {
    callIf(gl, 'activeTexture', activeTex);
    activeRawTex = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  }
  callIf(gl, 'activeTexture', activeTex);

  const progRaw = safeGetParameter(gl, enumOf(gl, 'CURRENT_PROGRAM'));
  const vaoRaw = safeGetParameter(gl, enumOf(gl, 'VERTEX_ARRAY_BINDING'));
  const clearRaw = safeGetParameter(gl, enumOf(gl, 'COLOR_CLEAR_VALUE'));
  const clearColor = clearRaw && clearRaw.length >= 4
    ? [Number(clearRaw[0]), Number(clearRaw[1]), Number(clearRaw[2]), Number(clearRaw[3])]
    : null;
  const caps = {};
  const canQueryCaps = typeof gl.isEnabled === 'function';
  for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']) {
    caps[key] = canQueryCaps ? Boolean(callIf(gl, 'isEnabled', enumOf(gl, key))) : undefined;
  }
  const blend = [
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_EQUATION_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_EQUATION_ALPHA')),
  ];
  return {
    drawFb,
    readFb,
    viewport,
    scissorBox,
    activeTex,
    unit0Binding: unit0Raw === undefined ? null : unit0Raw,
    activeBinding: activeRawTex === undefined ? null : activeRawTex,
    prog: progRaw === undefined ? null : progRaw,
    vao: vaoRaw === undefined ? null : vaoRaw,
    clearColor,
    caps,
    blend,
  };
}

function restoreGLState(gl, saved) {
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  callIf(gl, 'bindFramebuffer', drawTarget, saved.drawFb || null);
  if (saved.readFb !== undefined) {
    callIf(gl, 'bindFramebuffer', readTarget, saved.readFb);
  }
  if (saved.viewport) {
    callIf(gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.scissorBox) {
    callIf(gl, 'scissor', saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
  }
  callIf(gl, 'useProgram', saved.prog || null);
  if (saved.vao !== null && typeof gl.bindVertexArray === 'function') {
    callIf(gl, 'bindVertexArray', saved.vao || null);
  }
  if (saved.clearColor && typeof gl.clearColor === 'function') {
    gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
  }
  for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']) {
    if (saved.caps[key] === undefined) continue;
    if (saved.caps[key]) callIf(gl, 'enable', enumOf(gl, key));
    else callIf(gl, 'disable', enumOf(gl, key));
  }
  const b = saved.blend;
  const rgbSrc = b[0];
  const rgbDst = b[1];
  if (rgbSrc !== undefined && rgbSrc !== null && rgbDst !== undefined && rgbDst !== null) {
    const srcAlpha = b[2] === undefined || b[2] === null ? rgbSrc : b[2];
    const dstAlpha = b[3] === undefined || b[3] === null ? rgbDst : b[3];
    if (typeof gl.blendFuncSeparate === 'function') {
      callIf(gl, 'blendFuncSeparate', rgbSrc, rgbDst, srcAlpha, dstAlpha);
    } else if (typeof gl.blendFunc === 'function') {
      gl.blendFunc(rgbSrc, rgbDst);
    }
  }
  if (b[4] !== undefined && b[4] !== null) {
    if (typeof gl.blendEquationSeparate === 'function') {
      callIf(gl, 'blendEquationSeparate', b[4], b[5] === undefined || b[5] === null ? b[4] : b[5]);
    } else if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(b[4]);
    }
  }
  callIf(gl, 'activeTexture', texture0);
  callIf(gl, 'bindTexture', textureTarget, saved.unit0Binding);
  if (saved.activeTex !== undefined && saved.activeTex !== texture0) {
    callIf(gl, 'activeTexture', saved.activeTex);
    callIf(gl, 'bindTexture', textureTarget, saved.activeBinding);
  }
  if (saved.activeTex !== undefined) callIf(gl, 'activeTexture', saved.activeTex);
}

function drawQuad(gl, state, count = 4) {
  callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, count);
  state.drawCalls += 1;
}

/**
 * Runs the backdrop snapshot -> blur chain -> rounded composite for a page-space region.
 *
 * Coordinate contract:
 * - `region`, `rect`, `windowRect`, `radii` are page pixels (top-left origin) in the viewport
 *   frame, which may be a negative-offset layer viewport (docs/03 6.2): page (x, y) maps to
 *   framebuffer window coordinates x = viewport.x + x, y = viewport.y + viewport.height - y.
 * - When no `sourceTexture` is given, the snapshot is copied from the caller's saved DRAW
 *   framebuffer mapped through the saved viewport. The snapshot FBO is cleared to transparent
 *   before the copy, so window pixels clipped outside the source bounds stay transparent in the
 *   snapshot (`result.snapshot.clipped`), even when the pooled snapshot texture is reused. The
 *   copy is clipped to the source attachment bounds: `sourceBounds: [x0, y0, x1, y1]` (window
 *   pixels), else `sourceWidth`/`sourceHeight` (attachment size, bounds `[0, 0, w, h]`), else
 *   the saved viewport's window extent `[vx, vy, vx + vw, vy + vh]`.
 * - Snapshot window pixels are addressed with `u_uvRect = [0, 0, ww/texW, wh/texH]`: pixel
 *   `(w, h)` of the blur window always lands at snapshot texel `(w, h)` (copyTexSubImage2D
 *   writes the clipped source rect at offset `(copyX0 - srcX0, copyY0 - srcY0)`, which keeps
 *   window-local coordinates aligned with snapshot texels), while clipped regions are the
 *   cleared transparent texels `[0, dstX)` / `[dstX + copyW, ww)`.
 * - Every internal pass and the final composite use window-local UV clamped to kClamp mapped
 *   through the same `[0, ...]`-anchored `u_uvRect`, so clipping never shifts the blur source.
 * - `targetFramebuffer` composites into the clipped rect sub-viewport (page coordinates mapped
 *   via `targetViewport` / saved viewport, with optional `targetOriginX`/`targetOriginY`).
 *   The default framebuffer composites over the full saved viewport with page-coordinate
 *   `u_quadRect = [0, 0, viewport.width, viewport.height]`.
 */
export function runBackdropPass(options = {}) {
  const {
    gl,
    sourceTexture = null,
    region,
    radius = 0,
    blurPx = 0,
    tintColor = [0, 0, 0, 0],
    levels = 2,
  } = options;
  if (!gl || typeof gl !== 'object') throw new TypeError('runBackdropPass: gl is required');
  const fboPool = options.fboPool || null;
  const algorithm = resolvePlanAlgorithm(options.algorithm);

  const vpRaw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  const viewportWidth = options.viewportWidth !== undefined
    ? options.viewportWidth
    : vpRaw && vpRaw.length >= 4
      ? vpRaw[2]
      : undefined;
  const viewportHeight = options.viewportHeight !== undefined
    ? options.viewportHeight
    : vpRaw && vpRaw.length >= 4
      ? vpRaw[3]
      : undefined;

  let opacity = 1;
  if (options.opacity !== undefined) {
    opacity = Number(options.opacity);
    if (!Number.isFinite(opacity)) {
      throw new RangeError(`runBackdropPass: opacity must be finite, got ${String(options.opacity)}`);
    }
    opacity = opacity < 0 ? 0 : opacity > 1 ? 1 : opacity;
  }
  const tint = normalizeTintColor(tintColor);
  const plan = backdropFilterPassPlan({
    rect: region,
    radius,
    blurPx,
    viewportWidth,
    viewportHeight,
    levels,
    algorithm,
  });
  plan.needsCopy = !sourceTexture;
  const [wx, wy, ww, wh] = plan.windowRect;

  const earlyRelease = options.earlyRelease === true;
  // Live-canvas snapshot ordering (M746): `liveCanvas` reports whether the backdrop was
  // snapshotted from the default (live canvas) framebuffer; `snapshotFlushed` records that the
  // pre-snapshot flush() ran. Both are pure reporting fields (no GL reads) so empty/sourceless
  // passes stay byte-identical apart from these two fields. Hosts that own frame ordering must
  // still call the pass after the live canvas content is drawn (M735 link 3).
  const result = {
    passCount: 0,
    drawCalls: 0,
    skipped: false,
    blurPx: plan.blurPx,
    region: plan.windowRect,
    windowRect: plan.windowRect,
    clampedRect: plan.clampedRect,
    uvClamp: plan.uvClamp,
    windowUvClamp: plan.windowUvClamp,
    sourceUvRect: plan.sourceUvRect,
    passes: [],
    acquired: 0,
    released: 0,
    peakInUse: 0,
    earlyRelease,
    tintColor: tint,
    plan,
    liveCanvas: !sourceTexture,
    snapshotFlushed: false,
    snapshotSource: sourceTexture ? 'sourceTexture' : 'live-canvas',
  };

  if (plan.empty) {
    result.skipped = true;
    return result;
  }

  const pool = fboPool || getInternalPool(
    gl,
    Math.max(plan.viewportWidth, ww, plan.halfWidth),
    Math.max(plan.viewportHeight, wh, plan.halfHeight),
  );

  const saved = snapshotGLState(gl);
  const savedViewport = saved.viewport || [0, 0, plan.viewportWidth, plan.viewportHeight];
  const acquiredHandles = new Set();
  const state = { drawCalls: 0 };

  const acquireTracked = (w, h) => {
    const handle = pool.acquire({ width: w, height: h, needDepth: false });
    acquiredHandles.add(handle);
    result.acquired += 1;
    if (result.acquired - result.released > result.peakInUse) {
      result.peakInUse = result.acquired - result.released;
    }
    return handle;
  };

  const releaseTracked = (handle) => {
    try {
      pool.release(handle);
      result.released += 1;
    } catch {
      // pool may have been resized/disposed externally
    }
    acquiredHandles.delete(handle);
  };

  try {
    const programs = options.programs || createCompositePrograms(gl);
    if (!programs) throw new Error('runBackdropPass: composite programs are unavailable');
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
    const textureTarget = enumOf(gl, 'TEXTURE_2D');
    const texture0 = enumOf(gl, 'TEXTURE0');

    const disablePassCaps = () => {
      callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
      callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
      callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
      callIf(gl, 'disable', enumOf(gl, 'BLEND'));
    };

    const bindInput = (unit, tex) => {
      callIf(gl, 'activeTexture', texture0 + unit);
      callIf(gl, 'bindTexture', textureTarget, tex);
    };

    const drawPassTo = (programKey, dstHandle, dstW, dstH, srcTex, uniforms) => {
      callIf(gl, 'bindFramebuffer', drawTarget, dstHandle.framebuffer);
      callIf(gl, 'viewport', 0, 0, dstW, dstH);
      disablePassCaps();
      callIf(gl, 'useProgram', programs[programKey]);
      bindInput(0, srcTex);
      setUniform1i(gl, programs, programKey, 'u_texture', 0);
      setUniform4f(gl, programs, programKey, 'u_uvRect', uniforms.uvRect);
      if (uniforms.uvClamp) setUniform4f(gl, programs, programKey, 'u_uvClamp', uniforms.uvClamp);
      if (uniforms.texelSize) {
        setUniform2f(gl, programs, programKey, 'u_texelSize', uniforms.texelSize[0], uniforms.texelSize[1]);
      }
      if (uniforms.offset !== undefined) setUniform1f(gl, programs, programKey, 'u_offset', uniforms.offset);
      if (uniforms.weights) {
        setUniform1fv(gl, programs, programKey, 'u_weights', uniforms.weights);
        setUniform1i(gl, programs, programKey, 'u_radius', uniforms.radius);
        setUniform2f(gl, programs, programKey, 'u_step', uniforms.step[0], uniforms.step[1]);
      }
      drawQuad(gl, state);
    };

    let working;
    if (sourceTexture) {
      working = {
        texture: sourceTexture,
        uvRect: plan.sourceUvRect.slice(),
        logicalW: plan.viewportWidth,
        logicalH: plan.viewportHeight,
      };
    } else {
      const snapHandle = acquireTracked(ww, wh);
      // Page -> saved framebuffer window coordinates (GL bottom-left origin):
      // windowX = vx + pageX, windowY = vy + vh - pageY. For a full-screen viewport this is
      // [wx, vh - (wy + wh)]; for a negative-offset layer viewport it is [vx + wx, vy + vh - (wy + wh)].
      const srcX0 = savedViewport[0] + wx;
      const srcY0 = savedViewport[1] + savedViewport[3] - (wy + wh);
      let boundsX0 = savedViewport[0];
      let boundsY0 = savedViewport[1];
      let boundsX1 = savedViewport[0] + savedViewport[2];
      let boundsY1 = savedViewport[1] + savedViewport[3];
      if (options.sourceBounds !== undefined && options.sourceBounds !== null) {
        const sb = options.sourceBounds;
        if (!Array.isArray(sb) && !ArrayBuffer.isView(sb)) {
          throw new TypeError('runBackdropPass: sourceBounds must be [x0, y0, x1, y1]');
        }
        if (sb.length < 4) {
          throw new RangeError('runBackdropPass: sourceBounds must have 4 entries [x0, y0, x1, y1]');
        }
        boundsX0 = Number(sb[0]);
        boundsY0 = Number(sb[1]);
        boundsX1 = Number(sb[2]);
        boundsY1 = Number(sb[3]);
      } else if (options.sourceWidth !== undefined || options.sourceHeight !== undefined) {
        boundsX0 = 0;
        boundsY0 = 0;
        boundsX1 = options.sourceWidth !== undefined ? Number(options.sourceWidth) : savedViewport[2];
        boundsY1 = options.sourceHeight !== undefined ? Number(options.sourceHeight) : savedViewport[3];
      }
      if (![boundsX0, boundsY0, boundsX1, boundsY1].every(Number.isFinite)) {
        throw new RangeError('runBackdropPass: sourceBounds/sourceWidth/sourceHeight must be finite numbers');
      }
      const copyX0 = Math.max(srcX0, boundsX0);
      const copyY0 = Math.max(srcY0, boundsY0);
      const copyX1 = Math.min(srcX0 + ww, boundsX1);
      const copyY1 = Math.min(srcY0 + wh, boundsY1);
      const copyW = Math.max(0, copyX1 - copyX0);
      const copyH = Math.max(0, copyY1 - copyY0);
      const dstX = copyX0 - srcX0;
      const dstY = copyY0 - srcY0;
      result.snapshot = {
        framebuffer: snapHandle.framebuffer,
        texture: snapHandle.texture,
        width: ww,
        height: wh,
        textureWidth: snapHandle.width,
        textureHeight: snapHandle.height,
        sourceX: srcX0,
        sourceY: srcY0,
        sourceBounds: [boundsX0, boundsY0, boundsX1, boundsY1],
        copyX: copyX0,
        copyY: copyY0,
        copyWidth: copyW,
        copyHeight: copyH,
        dstX,
        dstY,
        clipped: copyW !== ww || copyH !== wh,
      };
      // Pooled snapshot textures may still hold pixels from a previous owner: clear the whole
      // color attachment to transparent so clipped / unwritten window pixels are transparent
      // (never stale pool content). SCISSOR_TEST must be off for the clear and is restored by
      // restoreGLState in the outer finally; clearColor is captured/restored the same way.
      callIf(gl, 'bindFramebuffer', drawTarget, snapHandle.framebuffer);
      callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
      if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
      callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT'));
      const canCopy = typeof gl.copyTexSubImage2D === 'function';
      const canBlit = typeof gl.blitFramebuffer === 'function';
      if (!canCopy && !canBlit) {
        throw new Error('runBackdropPass: gl.copyTexSubImage2D or gl.blitFramebuffer is required for framebuffer snapshots');
      }
      if (copyW > 0 && copyH > 0) {
        // Live-canvas ordering (M746, from M731 P0 / M733 P1 / M735 B1): the backdrop source is
        // usually the shared live WebGL2 canvas the game just painted this tick (default
        // framebuffer). Issue flush() so the game pass is submitted before the snapshot copy
        // reads the drawing buffer; the per-item sequential snapshot already reads the target
        // after earlier items composited, so no cross-frame stale capture is possible here.
        callIf(gl, 'flush');
        result.snapshotFlushed = true;
        // Copy from the caller's DRAW framebuffer (explicit null for the default framebuffer).
        // READ_FRAMEBUFFER must never be the snapshot FBO: its color attachment is the copy target
        // texture, which would form a WebGL2 feedback loop (INVALID_OPERATION).
        if (canCopy) {
          callIf(gl, 'bindFramebuffer', readTarget, saved.drawFb || null);
          callIf(gl, 'activeTexture', texture0);
          callIf(gl, 'bindTexture', textureTarget, snapHandle.texture);
          gl.copyTexSubImage2D(textureTarget, 0, dstX, dstY, copyX0, copyY0, copyW, copyH);
          callIf(gl, 'bindTexture', textureTarget, null);
        } else {
          callIf(gl, 'bindFramebuffer', readTarget, saved.drawFb || null);
          callIf(gl, 'bindFramebuffer', drawTarget, snapHandle.framebuffer);
          // SCISSOR_TEST applies to blit destination window coordinates; a caller scissor box
          // (e.g. leftover element clip) would discard the snapshot. Disabled for the blit and
          // restored by restoreGLState in the outer finally.
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          gl.blitFramebuffer(
            copyX0,
            copyY0,
            copyX0 + copyW,
            copyY0 + copyH,
            dstX,
            dstY,
            dstX + copyW,
            dstY + copyH,
            enumOf(gl, 'COLOR_BUFFER_BIT'),
            enumOf(gl, 'NEAREST'),
          );
        }
      }
      working = {
        handle: snapHandle,
        texture: snapHandle.texture,
        // Window-local UV (0..1) maps linearly to snapshot texels [0, ww) x [0, wh): texel
        // (w, h) is always window pixel (w, h), because copyTexSubImage2D places the clipped
        // copy at (dstX, dstY) = (copyX0 - srcX0, copyY0 - srcY0) and the cleared transparent
        // texels represent the clipped-out window border.
        uvRect: [0, 0, ww / snapHandle.width, wh / snapHandle.height],
        logicalW: ww,
        logicalH: wh,
      };
    }

    for (const step of plan.passes) {
      const dst = acquireTracked(step.width, step.height);
      let programKey;
      const uniforms = { uvRect: working.uvRect.slice() };
      if (step.kind === 'copy') {
        programKey = 'copy';
      } else if (step.kind === 'gaussianH' || step.kind === 'gaussianV') {
        const sigma = plan.blurPx / 2;
        const radiusCap = Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.ceil(sigma * 3));
        const kernel = buildSeparableKernel(sigma, radiusCap);
        const kernelRadius = Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.max(1, (kernel.length - 1) >> 1));
        programKey = step.kind;
        uniforms.uvClamp = plan.windowUvClamp;
        uniforms.texelSize = [1 / Math.max(1, working.logicalW), 1 / Math.max(1, working.logicalH)];
        uniforms.weights = new Float32Array(kernel);
        uniforms.radius = kernelRadius;
        uniforms.step = step.kind === 'gaussianH' ? [1, 0] : [0, 1];
      } else {
        programKey = step.kind === 'down' ? 'down' : 'up';
        uniforms.uvClamp = plan.windowUvClamp;
        uniforms.texelSize = [1 / Math.max(1, working.logicalW), 1 / Math.max(1, working.logicalH)];
        uniforms.offset = step.offset;
      }
      drawPassTo(programKey, dst, step.width, step.height, working.texture, uniforms);
      result.passCount += 1;
      result.passes.push({
        kind: step.kind,
        passType: step.kind === 'copy' ? (sourceTexture ? 'snapshot-downsample' : 'window-snapshot') : step.passType,
        width: step.width,
        height: step.height,
        target: dst,
      });
      const consumedHandle = working.handle || null;
      working = {
        handle: dst,
        texture: dst.texture,
        uvRect: [0, 0, step.width / dst.width, step.height / dst.height],
        logicalW: step.width,
        logicalH: step.height,
      };
      if (earlyRelease && consumedHandle) releaseTracked(consumedHandle);
    }

    const targetFramebuffer = options.targetFramebuffer !== undefined
      ? options.targetFramebuffer
      : (saved.drawFb || null);
    const [crx, cry, crw, crh] = plan.clampedRect;
    let compViewport;
    let compQuadRect;
    if (targetFramebuffer) {
      let tv;
      if (options.targetViewport !== undefined && options.targetViewport !== null) {
        const rawTv = options.targetViewport;
        if (Array.isArray(rawTv) || ArrayBuffer.isView(rawTv)) {
          if (rawTv.length < 4) throw new RangeError('runBackdropPass: targetViewport must have 4 entries [x, y, width, height]');
          tv = [Number(rawTv[0]), Number(rawTv[1]), Number(rawTv[2]), Number(rawTv[3])];
        } else if (typeof rawTv === 'object') {
          tv = [
            Number(rawTv.x !== undefined ? rawTv.x : 0),
            Number(rawTv.y !== undefined ? rawTv.y : 0),
            rawTv.width !== undefined ? Number(rawTv.width) : plan.viewportWidth,
            rawTv.height !== undefined ? Number(rawTv.height) : plan.viewportHeight,
          ];
        } else {
          throw new TypeError('runBackdropPass: targetViewport must be [x, y, width, height] or { x, y, width, height }');
        }
        if (!tv.every(Number.isFinite)) {
          throw new RangeError(`runBackdropPass: targetViewport must be finite, got [${tv.join(', ')}]`);
        }
      } else if (saved.drawFb === targetFramebuffer && saved.viewport) tv = saved.viewport.slice();
      else tv = [0, 0, plan.viewportWidth, plan.viewportHeight];
      const originX = options.targetOriginX !== undefined && options.targetOriginX !== null ? Number(options.targetOriginX) : 0;
      const originY = options.targetOriginY !== undefined && options.targetOriginY !== null ? Number(options.targetOriginY) : 0;
      if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
        throw new RangeError(`runBackdropPass: targetOriginX/targetOriginY must be finite, got ${String(options.targetOriginX)}/${String(options.targetOriginY)}`);
      }
      compViewport = [
        tv[0] + crx - originX,
        tv[1] + tv[3] - (cry - originY) - crh,
        crw,
        crh,
      ];
      compQuadRect = [crx, cry, crw, crh];
      callIf(gl, 'bindFramebuffer', drawTarget, targetFramebuffer);
    } else {
      // Default framebuffer: draw over the whole saved viewport. The quad spans page coordinates
      // [0, 0, viewport.width, viewport.height] (page origin is the viewport's top-left, not the
      // window origin; a non-zero viewport origin only shifts where the viewport rasterizes).
      compViewport = [savedViewport[0], savedViewport[1], savedViewport[2], savedViewport[3]];
      compQuadRect = [0, 0, savedViewport[2], savedViewport[3]];
      callIf(gl, 'bindFramebuffer', drawTarget, null);
    }
    callIf(gl, 'viewport', compViewport[0], compViewport[1], compViewport[2], compViewport[3]);
    disablePassCaps();
    callIf(gl, 'enable', enumOf(gl, 'BLEND'));
    if (typeof gl.blendEquationSeparate === 'function') {
      gl.blendEquationSeparate(enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));
    } else if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(enumOf(gl, 'FUNC_ADD'));
    }
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(
        enumOf(gl, 'ONE'),
        enumOf(gl, 'ONE_MINUS_SRC_ALPHA'),
        enumOf(gl, 'ONE'),
        enumOf(gl, 'ONE_MINUS_SRC_ALPHA'),
      );
    } else if (typeof gl.blendFunc === 'function') {
      gl.blendFunc(enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'));
    }
    callIf(gl, 'useProgram', programs.composite);
    bindInput(0, working.texture);
    setUniform1i(gl, programs, 'composite', 'u_texture', 0);
    setUniform4f(gl, programs, 'composite', 'u_uvRect', working.uvRect);
    setUniform4f(gl, programs, 'composite', 'u_quadRect', compQuadRect);
    setUniform4f(gl, programs, 'composite', 'u_rect', plan.clampedRect);
    setUniform4f(gl, programs, 'composite', 'u_window', plan.windowRect);
    setUniform4f(gl, programs, 'composite', 'u_radius', plan.radii);
    setUniform4f(gl, programs, 'composite', 'u_tintColor', result.tintColor);
    setUniform1f(gl, programs, 'composite', 'u_opacity', opacity);
    drawQuad(gl, state);
    result.passCount += 1;
    result.passes.push({
      kind: 'composite',
      passType: 'rounded-backdrop-composite',
      width: crw,
      height: crh,
      target: targetFramebuffer || 'default-framebuffer',
    });
    result.drawCalls = state.drawCalls;
    result.compositeViewport = compViewport;
    result.compositeQuadRect = compQuadRect;
    result.targetFramebuffer = targetFramebuffer;
    return result;
  } finally {
    for (const handle of Array.from(acquiredHandles)) {
      releaseTracked(handle);
    }
    restoreGLState(gl, saved);
  }
}
