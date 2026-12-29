// M1484: WebGL2 stencil clip stack bit-plane operator (stencilclipop).
//
// Tests drive `createStencilClipStack` against a pure-JS SOFTWARE STENCIL
// FRAMEBUFFER SIMULATOR (64x64, one 8-bit stencil byte per pixel). The mock GL
// honors stencilMask (per-face), stencilFunc (ALWAYS/NEVER/EQUAL/...),
// stencilOp (KEEP/ZERO/REPLACE/INVERT/INCR/DECR/INCR_WRAP/DECR_WRAP),
// stencilOpSeparate FRONT/BACK, colorMask, DEPTH_TEST/BLEND/CULL_FACE/SCISSOR_TEST
// enables and scissor boxes, and rasterizes drawArrays triangles with barycentric
// edge functions + the GL top-left fill rule (watertight shared edges). This
// executes the real stencil op sequences end-to-end and lets every assertion be
// checked against analytic pixel containment.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  MAX_NESTED_STENCIL_DEPTH,
  STENCIL_BIT_COUNT,
  STENCIL_CLIP_ERROR_CODES,
  STENCIL_CLIP_SHAPE_KINDS,
  STENCIL_CLIP_FILL_RULES,
  createStencilClipStack,
  triangulateSimplePolygon,
  polygonSignedArea,
  normalizeClipShape,
} from '../../src/air-render/stencil-clip.mjs';

// ---------------------------------------------------------------------------
// Software stencil framebuffer simulator (mock WebGL2 subset)
// ---------------------------------------------------------------------------

const GL = Object.freeze({
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  KEEP: 0x1e00,
  ZERO: 0,
  REPLACE: 0x1e01,
  INCR: 0x1e02,
  DECR: 0x1e03,
  INVERT: 0x150a,
  INCR_WRAP: 0x8507,
  DECR_WRAP: 0x8508,
  NEVER: 0x0200,
  LESS: 0x0201,
  EQUAL: 0x0202,
  LEQUAL: 0x0203,
  GREATER: 0x0204,
  NOTEQUAL: 0x0205,
  GEQUAL: 0x0206,
  ALWAYS: 0x0207,
  TRIANGLES: 0x0004,
  FRONT: 0x0404,
  BACK: 0x0405,
  COLOR_WRITEMASK: 0x0c23,
  STENCIL_WRITEMASK: 0x0b98,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  STENCIL_FUNC: 0x0b92,
  STENCIL_REF: 0x0b97,
  STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94,
  STENCIL_PASS_DEPTH_FAIL: 0x0b95,
  STENCIL_PASS_DEPTH_PASS: 0x0b96,
  STENCIL_BACK_FUNC: 0x8800,
  STENCIL_BACK_REF: 0x8ca3,
  STENCIL_BACK_VALUE_MASK: 0x8ca4,
  STENCIL_BACK_FAIL: 0x8801,
  STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802,
  STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
  SCISSOR_BOX: 0x0c10,
  VIEWPORT: 0x0ba2,
});

function passesStencilFunc(func, ref, mask, value) {
  const s = value & mask;
  const r = ref & mask;
  switch (func) {
    case GL.NEVER: return false;
    case GL.LESS: return s < r;
    case GL.EQUAL: return s === r;
    case GL.LEQUAL: return s <= r;
    case GL.GREATER: return s > r;
    case GL.NOTEQUAL: return s !== r;
    case GL.GEQUAL: return s >= r;
    case GL.ALWAYS: return true;
    default: throw new Error(`mock GL: unsupported stencil func ${func}`);
  }
}

function applyStencilOp(op, old, ref) {
  switch (op) {
    case GL.KEEP: return old;
    case GL.ZERO: return 0;
    case GL.REPLACE: return ref & 0xff;
    case GL.INCR: return old === 0xff ? 0xff : old + 1;
    case GL.DECR: return old === 0 ? 0 : old - 1;
    case GL.INVERT: return (~old) & 0xff;
    case GL.INCR_WRAP: return (old + 1) & 0xff;
    case GL.DECR_WRAP: return (old + 0xff) & 0xff;
    default: throw new Error(`mock GL: unsupported stencil op ${op}`);
  }
}

function createSoftwareGL({ width = 64, height = 64 } = {}) {
  const W = width;
  const H = height;
  const stencil = new Uint8Array(W * H);
  const color = new Uint16Array(W * H);
  const enabled = new Map([
    [GL.STENCIL_TEST, false],
    [GL.DEPTH_TEST, false],
    [GL.BLEND, false],
    [GL.SCISSOR_TEST, false],
    [GL.CULL_FACE, false],
  ]);
  const state = {
    front: { func: GL.ALWAYS, ref: 0, mask: 0xff, writeMask: 0xff, op: { sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.KEEP } },
    back: { func: GL.ALWAYS, ref: 0, mask: 0xff, writeMask: 0xff, op: { sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.KEEP } },
    colorMask: [true, true, true, true],
    scissor: [0, 0, W, H],
    viewport: [0, 0, W, H],
  };
  const calls = [];
  const drawLog = [];
  let currentVertices = null;
  let colorTag = 0;

  function applyFace(face, mutate) {
    if (face === GL.FRONT) mutate(state.front);
    else if (face === GL.BACK) mutate(state.back);
    else {
      mutate(state.front);
      mutate(state.back);
    }
  }

  function edgeFn(ax, ay, bx, by, px, py) {
    return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  }

  function isTopLeft(dx, dy) {
    return dy < 0 || (dy === 0 && dx < 0);
  }

  function rasterizeTriangle(p0, p1, p2) {
    let a = p0;
    let b = p1;
    let c = p2;
    const area2 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (!Number.isFinite(area2) || area2 === 0) return;
    const frontFacing = area2 > 0;
    if (!frontFacing) {
      const tmp = b;
      b = c;
      c = tmp;
    }
    if (enabled.get(GL.CULL_FACE) && !frontFacing) return; // default cullFace(BACK)
    const face = frontFacing ? state.front : state.back;
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x) - 0.5));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(a.x, b.x, c.x) - 0.5));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y) - 0.5));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(a.y, b.y, c.y) - 0.5));
    const edges = [
      { ax: a.x, ay: a.y, bx: b.x, by: b.y, dx: b.x - a.x, dy: b.y - a.y, tl: isTopLeft(b.x - a.x, b.y - a.y) },
      { ax: b.x, ay: b.y, bx: c.x, by: c.y, dx: c.x - b.x, dy: c.y - b.y, tl: isTopLeft(c.x - b.x, c.y - b.y) },
      { ax: c.x, ay: c.y, bx: a.x, by: a.y, dx: a.x - c.x, dy: a.y - c.y, tl: isTopLeft(a.x - c.x, a.y - c.y) },
    ];
    const stencilOn = enabled.get(GL.STENCIL_TEST);
    const scissorOn = enabled.get(GL.SCISSOR_TEST);
    const [sx, sy, sw, sh] = state.scissor;
    const anyColor = state.colorMask[0] || state.colorMask[1] || state.colorMask[2] || state.colorMask[3];
    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        if (scissorOn && (px < sx || py < sy || px >= sx + sw || py >= sy + sh)) continue;
        const cx = px + 0.5;
        const cy = py + 0.5;
        let inside = true;
        for (const e of edges) {
          const v = edgeFn(e.ax, e.ay, e.bx, e.by, cx, cy);
          if (!(v > 0 || (v === 0 && e.tl))) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
        const idx = py * W + px;
        let stencilPass = true;
        if (stencilOn) {
          const old = stencil[idx];
          stencilPass = passesStencilFunc(face.func, face.ref, face.mask, old);
          const op = stencilPass ? face.op.dppass : face.op.sfail;
          const next = applyStencilOp(op, old, face.ref);
          stencil[idx] = (old & (~face.writeMask & 0xff)) | (next & face.writeMask & 0xff);
        }
        if (stencilPass && anyColor) color[idx] = colorTag || 1;
      }
    }
  }

  const gl = {
    ...GL,
    width: W,
    height: H,
    stencil,
    color,
    calls,
    drawLog,
    setVertices(vertices) {
      currentVertices = vertices;
    },
    setColorTag(tag) {
      colorTag = tag;
    },
    snapshotState() {
      return {
        enabled: {
          stencilTest: enabled.get(GL.STENCIL_TEST),
          depthTest: enabled.get(GL.DEPTH_TEST),
          blend: enabled.get(GL.BLEND),
          cullFace: enabled.get(GL.CULL_FACE),
          scissorTest: enabled.get(GL.SCISSOR_TEST),
        },
        colorMask: state.colorMask.slice(),
        front: { func: state.front.func, ref: state.front.ref, mask: state.front.mask, writeMask: state.front.writeMask, op: { ...state.front.op } },
        back: { func: state.back.func, ref: state.back.ref, mask: state.back.mask, writeMask: state.back.writeMask, op: { ...state.back.op } },
        scissor: state.scissor.slice(),
        viewport: state.viewport.slice(),
      };
    },
    enable(cap) {
      if (enabled.has(cap)) enabled.set(cap, true);
      calls.push({ op: 'enable', args: [cap] });
    },
    disable(cap) {
      if (enabled.has(cap)) enabled.set(cap, false);
      calls.push({ op: 'disable', args: [cap] });
    },
    isEnabled(cap) {
      return enabled.has(cap) ? enabled.get(cap) : false;
    },
    colorMask(r, g, b, a) {
      state.colorMask = [!!r, !!g, !!b, !!a];
      calls.push({ op: 'colorMask', args: state.colorMask.slice() });
    },
    stencilMask(mask) {
      const m = mask & 0xff;
      state.front.writeMask = m;
      state.back.writeMask = m;
      calls.push({ op: 'stencilMask', args: [m] });
    },
    stencilMaskSeparate(face, mask) {
      const m = mask & 0xff;
      applyFace(face, (f) => {
        f.writeMask = m;
      });
      calls.push({ op: 'stencilMaskSeparate', args: [face, m] });
    },
    stencilFunc(func, ref, mask) {
      const r = ref & 0xff;
      const m = mask & 0xff;
      state.front.func = func;
      state.front.ref = r;
      state.front.mask = m;
      state.back.func = func;
      state.back.ref = r;
      state.back.mask = m;
      calls.push({ op: 'stencilFunc', args: [func, r, m] });
    },
    stencilFuncSeparate(face, func, ref, mask) {
      const r = ref & 0xff;
      const m = mask & 0xff;
      applyFace(face, (f) => {
        f.func = func;
        f.ref = r;
        f.mask = m;
      });
      calls.push({ op: 'stencilFuncSeparate', args: [face, func, r, m] });
    },
    stencilOp(sfail, dpfail, dppass) {
      const op = { sfail, dpfail, dppass };
      state.front.op = { ...op };
      state.back.op = { ...op };
      calls.push({ op: 'stencilOp', args: [sfail, dpfail, dppass] });
    },
    stencilOpSeparate(face, sfail, dpfail, dppass) {
      applyFace(face, (f) => {
        f.op = { sfail, dpfail, dppass };
      });
      calls.push({ op: 'stencilOpSeparate', args: [face, sfail, dpfail, dppass] });
    },
    scissor(x, y, w, h) {
      state.scissor = [x, y, w, h];
      calls.push({ op: 'scissor', args: [x, y, w, h] });
    },
    viewport(x, y, w, h) {
      state.viewport = [x, y, w, h];
      calls.push({ op: 'viewport', args: [x, y, w, h] });
    },
    getParameter(pname) {
      switch (pname) {
        case GL.COLOR_WRITEMASK: return state.colorMask.slice();
        case GL.STENCIL_WRITEMASK: return state.front.writeMask;
        case GL.STENCIL_BACK_WRITEMASK: return state.back.writeMask;
        case GL.STENCIL_FUNC: return state.front.func;
        case GL.STENCIL_REF: return state.front.ref;
        case GL.STENCIL_VALUE_MASK: return state.front.mask;
        case GL.STENCIL_FAIL: return state.front.op.sfail;
        case GL.STENCIL_PASS_DEPTH_FAIL: return state.front.op.dpfail;
        case GL.STENCIL_PASS_DEPTH_PASS: return state.front.op.dppass;
        case GL.STENCIL_BACK_FUNC: return state.back.func;
        case GL.STENCIL_BACK_REF: return state.back.ref;
        case GL.STENCIL_BACK_VALUE_MASK: return state.back.mask;
        case GL.STENCIL_BACK_FAIL: return state.back.op.sfail;
        case GL.STENCIL_BACK_PASS_DEPTH_FAIL: return state.back.op.dpfail;
        case GL.STENCIL_BACK_PASS_DEPTH_PASS: return state.back.op.dppass;
        case GL.SCISSOR_BOX: return state.scissor.slice();
        case GL.VIEWPORT: return state.viewport.slice();
        case GL.STENCIL_TEST: return enabled.get(GL.STENCIL_TEST);
        case GL.DEPTH_TEST: return enabled.get(GL.DEPTH_TEST);
        case GL.BLEND: return enabled.get(GL.BLEND);
        case GL.SCISSOR_TEST: return enabled.get(GL.SCISSOR_TEST);
        case GL.CULL_FACE: return enabled.get(GL.CULL_FACE);
        default: return null;
      }
    },
    drawArrays(mode, first, count) {
      if (mode !== GL.TRIANGLES) throw new Error(`mock GL: only TRIANGLES supported, got ${mode}`);
      drawLog.push({
        mode,
        first,
        count,
        state: gl.snapshotState(),
      });
      const verts = currentVertices;
      if (!verts || count < 3) return;
      const start = first * 2;
      for (let i = 0; i + 2 < count; i += 3) {
        const p0 = { x: verts[start + i * 2], y: verts[start + i * 2 + 1] };
        const p1 = { x: verts[start + (i + 1) * 2], y: verts[start + (i + 1) * 2 + 1] };
        const p2 = { x: verts[start + (i + 2) * 2], y: verts[start + (i + 2) * 2 + 1] };
        if (!Number.isFinite(p0.x) || !Number.isFinite(p0.y) || !Number.isFinite(p1.x) || !Number.isFinite(p1.y) || !Number.isFinite(p2.x) || !Number.isFinite(p2.y)) {
          throw new Error('mock GL: non-finite vertex');
        }
        rasterizeTriangle(p0, p1, p2);
      }
    },
  };
  return gl;
}

// ---------------------------------------------------------------------------
// Test helpers: harness, geometry, analytic classifiers, grid assertions
// ---------------------------------------------------------------------------

function rectVertices(x, y, w, h) {
  const x1 = x + w;
  const y1 = y + h;
  return new Float32Array([
    x, y, x1, y, x1, y1,
    x, y, x1, y1, x, y1,
  ]);
}

function flattenPoints(triangles) {
  const out = new Float32Array(triangles.length * 6);
  let o = 0;
  for (const tri of triangles) {
    for (const p of tri) {
      out[o] = p[0];
      out[o + 1] = p[1];
      o += 2;
    }
  }
  return out;
}

function createHarness(stackOptions = {}, glOptions = {}) {
  const gl = createSoftwareGL(glOptions);
  const drawGeometry = (vertices, mode) => {
    assert.ok(vertices instanceof Float32Array, 'drawGeometry vertices must be a Float32Array');
    assert.equal(mode, gl.TRIANGLES, 'drawGeometry mode must be TRIANGLES');
    gl.setVertices(vertices);
    gl.drawArrays(mode, 0, vertices.length / 2);
  };
  const stack = createStencilClipStack(gl, { drawGeometry, ...stackOptions });
  return { gl, stack, drawGeometry };
}

function drawRect(gl, drawGeometry, x, y, w, h, tag) {
  gl.setColorTag(tag);
  drawGeometry(rectVertices(x, y, w, h), gl.TRIANGLES);
  gl.setColorTag(0);
}

function clearLog(gl) {
  gl.calls.length = 0;
  gl.drawLog.length = 0;
}

function snapshotBytes(typedArray) {
  return Uint8Array.from(typedArray);
}

function hasNoStencil(gl) {
  for (let i = 0; i < gl.stencil.length; i += 1) {
    if (gl.stencil[i] !== 0) return false;
  }
  return true;
}

function hasNoColor(gl) {
  for (let i = 0; i < gl.color.length; i += 1) {
    if (gl.color[i] !== 0) return false;
  }
  return true;
}

function distancePointSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function minDistanceToPolygonEdges(x, y, points) {
  let best = Infinity;
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const d = distancePointSegment(x, y, a[0], a[1], b[0], b[1]);
    if (d < best) best = d;
  }
  return best;
}

function pointInPolygonEvenOdd(x, y, points) {
  let inside = false;
  const n = points.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = points[i][0];
    const yi = points[i][1];
    const xj = points[j][0];
    const yj = points[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInPolygonNonzero(x, y, points) {
  let winding = 0;
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const side = (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]);
    if (a[1] <= y) {
      if (b[1] > y && side > 0) winding += 1;
    } else if (b[1] <= y && side < 0) {
      winding -= 1;
    }
  }
  return winding !== 0;
}

function circleClassifier(cx, cy, r, margin = 0.75) {
  return (x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    if (Math.abs(d - r) < margin) return undefined;
    return d < r;
  };
}

function ellipseClassifier(cx, cy, rx, ry, margin = 0.75) {
  return (x, y) => {
    const t = Math.hypot((x - cx) / rx, (y - cy) / ry);
    const dist = (t - 1) * Math.min(rx, ry);
    if (Math.abs(dist) < margin) return undefined;
    return t < 1;
  };
}

function rectClassifier(x0, y0, w, h, margin = 0.75) {
  return (x, y) => {
    const nearX = Math.abs(x - x0) < margin || Math.abs(x - (x0 + w)) < margin;
    const nearY = Math.abs(y - y0) < margin || Math.abs(y - (y0 + h)) < margin;
    const outside = x < x0 - margin || x > x0 + w + margin || y < y0 - margin || y > y0 + h + margin;
    if (outside) return false;
    if (nearX || nearY) return undefined;
    return true;
  };
}

function polygonClassifier(points, rule = 'evenodd', margin = 0.75) {
  return (x, y) => {
    if (minDistanceToPolygonEdges(x, y, points) < margin) return undefined;
    return rule === 'nonzero' ? pointInPolygonNonzero(x, y, points) : pointInPolygonEvenOdd(x, y, points);
  };
}

function roundedRectClassifier(x0, y0, w, h, radii, margin = 0.75) {
  // radii CSS order TL, TR, BR, BL in a y-up rect.
  const corners = [
    { cx: x0 + radii[0][0], cy: y0 + h - radii[0][1], rx: radii[0][0], ry: radii[0][1], region: (x, y) => x < x0 + radii[0][0] && y > y0 + h - radii[0][1] },
    { cx: x0 + w - radii[1][0], cy: y0 + h - radii[1][1], rx: radii[1][0], ry: radii[1][1], region: (x, y) => x > x0 + w - radii[1][0] && y > y0 + h - radii[1][1] },
    { cx: x0 + w - radii[2][0], cy: y0 + radii[2][1], rx: radii[2][0], ry: radii[2][1], region: (x, y) => x > x0 + w - radii[2][0] && y < y0 + radii[2][1] },
    { cx: x0 + radii[3][0], cy: y0 + radii[3][1], rx: radii[3][0], ry: radii[3][1], region: (x, y) => x < x0 + radii[3][0] && y < y0 + radii[3][1] },
  ];
  return (x, y) => {
    if (x < x0 - margin || x > x0 + w + margin || y < y0 - margin || y > y0 + h + margin) return false;
    for (const c of corners) {
      if (c.rx > 0 && c.ry > 0 && c.region(x, y)) {
        const t = Math.hypot((x - c.cx) / c.rx, (y - c.cy) / c.ry);
        const eps = margin / Math.min(c.rx, c.ry);
        if (Math.abs(t - 1) < eps) return undefined;
        return t < 1;
      }
    }
    if (x < x0 || x > x0 + w || y < y0 || y > y0 + h) return undefined;
    if (x < x0 + margin || x > x0 + w - margin || y < y0 + margin || y > y0 + h - margin) return undefined;
    return true;
  };
}

function andClassifiers(...classifiers) {
  return (x, y) => {
    let ambiguous = false;
    for (const c of classifiers) {
      const v = c(x, y);
      if (v === false) return false;
      if (v === undefined) ambiguous = true;
    }
    return ambiguous ? undefined : true;
  };
}

function notClassifier(classifier) {
  return (x, y) => {
    const v = classifier(x, y);
    return v === undefined ? undefined : !v;
  };
}

function assertColorGrid(gl, classify, expectedTag, label) {
  let checked = 0;
  let inside = 0;
  for (let py = 0; py < gl.height; py += 1) {
    for (let px = 0; px < gl.width; px += 1) {
      const expected = classify(px + 0.5, py + 0.5);
      if (expected === undefined) continue;
      checked += 1;
      const tag = gl.color[py * gl.width + px];
      if (expected) {
        inside += 1;
        assert.equal(tag, expectedTag, `${label}: pixel (${px},${py}) center (${px + 0.5},${py + 0.5}) expected tag ${expectedTag}, got ${tag}`);
      } else {
        assert.equal(tag, 0, `${label}: pixel (${px},${py}) center (${px + 0.5},${py + 0.5}) expected no draw, got tag ${tag}`);
      }
    }
  }
  assert.ok(checked > 200, `${label}: expected meaningful pixel sample, checked ${checked}`);
  assert.ok(inside > 0, `${label}: expected at least one inside pixel`);
}

function assertInsideColor(gl, classify, expectedTag, label) {
  let checked = 0;
  for (let py = 0; py < gl.height; py += 1) {
    for (let px = 0; px < gl.width; px += 1) {
      if (classify(px + 0.5, py + 0.5) !== true) continue;
      checked += 1;
      const tag = gl.color[py * gl.width + px];
      assert.equal(tag, expectedTag, `${label}: pixel (${px},${py}) expected tag ${expectedTag}, got ${tag}`);
    }
  }
  assert.ok(checked > 20, `${label}: expected meaningful positive sample, checked ${checked}`);
}

function assertStencilGrid(gl, classify, expectedValue, label) {
  for (let py = 0; py < gl.height; py += 1) {
    for (let px = 0; px < gl.width; px += 1) {
      const expected = classify(px + 0.5, py + 0.5);
      if (expected === undefined) continue;
      const value = gl.stencil[py * gl.width + px];
      const want = expected ? expectedValue : 0;
      assert.equal(value, want, `${label}: pixel (${px},${py}) expected stencil ${want}, got ${value}`);
    }
  }
}

// Raw draws against the simulator (no clip stack) for simulator self-tests and
// triangulation checks.
function rawDrawTriangles(gl, triangles) {
  const flat = flattenPoints(triangles);
  gl.setVertices(flat);
  gl.drawArrays(gl.TRIANGLES, 0, flat.length / 2);
}

function rawDrawRect(gl, x, y, w, h) {
  gl.setVertices(rectVertices(x, y, w, h));
  gl.drawArrays(gl.TRIANGLES, 0, 6);
}

function setAmbientState(gl) {
  gl.colorMask(true, true, true, false);
  gl.stencilMask(0x55);
  gl.stencilFunc(gl.LEQUAL, 3, 0x0f);
  gl.stencilOp(gl.REPLACE, gl.INCR, gl.DECR);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.enable(gl.CULL_FACE);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(2, 2, 60, 60);
  gl.stencilFuncSeparate(gl.BACK, gl.GREATER, 5, 0x3c);
  gl.stencilMaskSeparate(gl.BACK, 0xa5);
  gl.stencilOpSeparate(gl.BACK, gl.INVERT, gl.ZERO, gl.KEEP);
  clearLog(gl);
  return gl.snapshotState();
}

// Common shapes.
const RECT_LARGE = Object.freeze({ kind: 'rect', rect: [8, 8, 48, 48] });
const RECT_MID = Object.freeze({ kind: 'rect', rect: [14, 14, 36, 36] });
const CIRCLE_CENTER = Object.freeze({ kind: 'circle', cx: 32, cy: 32, rx: 20 });
const L_SHAPE_POINTS = Object.freeze([[8, 8], [40, 8], [40, 22], [22, 22], [22, 52], [8, 52]]);
const U_SHAPE_POINTS = Object.freeze([[10, 8], [54, 8], [54, 54], [42, 54], [42, 22], [22, 22], [22, 54], [10, 54]]);

function starSimplePoints(cx, cy, outerR, innerR, spikes = 5) {
  const pts = [];
  for (let i = 0; i < spikes * 2; i += 1) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = Math.PI / 2 + (i * Math.PI) / spikes;
    pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
  }
  return pts;
}

function pentagramPoints(cx, cy, r, spikes = 5) {
  // Star polygon {5/2}: connect every second vertex (step 4*pi/5) so the
  // closed path self-intersects and leaves a central pentagon hole under even-odd.
  const pts = [];
  for (let i = 0; i < spikes; i += 1) {
    const angle = Math.PI / 2 + (i * 4 * Math.PI) / spikes;
    pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
  }
  return pts;
}

// ---------------------------------------------------------------------------
// 1. API surface & source hygiene
// ---------------------------------------------------------------------------

test('exports expose the documented stencil clip operator surface and constants', () => {
  assert.equal(MAX_NESTED_STENCIL_DEPTH, 7);
  assert.equal(STENCIL_BIT_COUNT, 8);
  assert.deepEqual([...STENCIL_CLIP_SHAPE_KINDS], ['polygon', 'rect', 'inset', 'circle', 'ellipse']);
  assert.deepEqual([...STENCIL_CLIP_FILL_RULES], ['nonzero', 'evenodd']);
  assert.equal(typeof createStencilClipStack, 'function');
  assert.equal(typeof triangulateSimplePolygon, 'function');
  assert.equal(typeof polygonSignedArea, 'function');
  assert.equal(typeof normalizeClipShape, 'function');
  assert.equal(STENCIL_CLIP_ERROR_CODES.STACK_UNDERFLOW, 'ERR_STENCIL_CLIP_STACK_UNDERFLOW');
  assert.equal(STENCIL_CLIP_ERROR_CODES.SELF_INTERSECTING_NONZERO, 'ERR_STENCIL_CLIP_SELF_INTERSECTING_NONZERO');
  // 7 active levels use bits 0..6 (0x01..0x40); bit 7 (0x80) is spare.
  assert.equal(1 << (MAX_NESTED_STENCIL_DEPTH - 1), 0x40);
  assert.ok((1 << (MAX_NESTED_STENCIL_DEPTH - 1)) < 0x80);
});

test('source hygiene: pure ESM, LF endings, zero node: imports, zero DOM globals, zero eval', () => {
  const raw = readFileSync(new URL('../../src/air-render/stencil-clip.mjs', import.meta.url), 'utf8');
  assert.ok(raw.length > 1000, 'source file should be non-trivial');
  assert.ok(!raw.includes('\r'), 'source must use LF line endings');
  assert.ok(!/from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:/.test(raw), 'no node: imports');
  assert.ok(!/^\s*import\s/m.test(raw), 'module has zero imports (standalone)');
  assert.ok(!/\beval\s*\(/.test(raw), 'no eval(');
  assert.ok(!/\bnew\s+Function\s*\(/.test(raw), 'no new Function(');
  assert.ok(!/["'][A-Za-z]:[\\/]/.test(raw), 'no hardcoded drive paths');
  const codeOnly = raw
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const forbidden = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLCanvasElement', 'WebGL2RenderingContext', 'ImageData', 'OffscreenCanvas', 'requestAnimationFrame', 'getComputedStyle'];
  for (const ident of forbidden) {
    assert.ok(!new RegExp(`\\b${ident}\\b`).test(codeOnly), `forbidden DOM global identifier '${ident}'`);
  }
  assert.ok(!/\.innerHTML\b/.test(codeOnly), 'no innerHTML');
});

test('factory validates gl, drawGeometry, hooks and maxDepth', () => {
  const gl = createSoftwareGL();
  const drawGeometry = () => {};
  assert.throws(() => createStencilClipStack(null, { drawGeometry }), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_GL);
  assert.throws(() => createStencilClipStack({}, { drawGeometry }), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_GL);
  assert.throws(() => createStencilClipStack(gl, null), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_OPTIONS);
  assert.throws(() => createStencilClipStack(gl, {}), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_DRAW_CALLBACK);
  assert.throws(() => createStencilClipStack(gl, { drawGeometry, clearStencilBit: 1 }), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_OPTIONS);
  assert.throws(() => createStencilClipStack(gl, { drawGeometry, setClipScissor: 'x' }), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_OPTIONS);
  assert.throws(() => createStencilClipStack(gl, { drawGeometry, triangulate: {} }), (err) => err instanceof TypeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_OPTIONS);
  for (const badDepth of [0, 8, 1.5, '3', NaN, -1]) {
    assert.throws(
      () => createStencilClipStack(gl, { drawGeometry, maxDepth: badDepth }),
      (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_OPTIONS,
      `maxDepth=${String(badDepth)} rejected`,
    );
  }
  const stack = createStencilClipStack(gl, { drawGeometry, maxDepth: 3 });
  assert.equal(stack.getState().maxDepth, 3);
  assert.equal(stack.getActiveMask(), 0);
  assert.equal(stack.getState().depth, 0);
});

// ---------------------------------------------------------------------------
// 2. Shape validation (fail-closed before touching GL)
// ---------------------------------------------------------------------------

test('invalid shape inputs throw RangeError before touching GL state or stack', () => {
  const { gl, stack } = createHarness();
  assert.equal(gl.calls.length, 0);
  const cases = [
    { shape: null, code: 'INVALID_SHAPE' },
    { shape: 42, code: 'INVALID_SHAPE' },
    { shape: 'rect', code: 'INVALID_SHAPE' },
    { shape: {}, code: 'INVALID_SHAPE' },
    { shape: { kind: 'triangle' }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon' }, code: 'INVALID_POLYGON' },
    { shape: { kind: 'polygon', points: [[0, 0], [1, 1]] }, code: 'INVALID_POLYGON' },
    { shape: { kind: 'polygon', points: [[0, 0], [10, 0], [NaN, 5]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', points: [[0, 0], [10, 0], [Infinity, 5]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', points: [[0, 0], [10, 0], ['5', 5]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', points: [[0, 0], [5, 0], [10, 0]] }, code: 'DEGENERATE_POLYGON' },
    { shape: { kind: 'polygon', points: [[0, 0], [10, 0], [10, 10]], fillRule: 'winding' }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', points: [[8, 8], [40, 40], [40, 8], [8, 40]] }, code: 'SELF_INTERSECTING_NONZERO' },
    { shape: { kind: 'polygon', points: [[8, 8], [40, 40], [40, 8], [8, 40]], fillRule: 'nonzero' }, code: 'SELF_INTERSECTING_NONZERO' },
    { shape: { kind: 'polygon', triangles: [] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', triangles: [[[0, 0], [1, 0]]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', triangles: [[[0, 0], [1, 0], [0, NaN]]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'polygon', triangles: [[[0, 0], [1, 0], [2, 0]]] }, code: 'DEGENERATE_POLYGON' },
    { shape: { kind: 'rect' }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'rect', rect: [0, 0, 10] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'rect', rect: [0, 0, 10, NaN] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'rect', rect: [0, 0, -5, 10] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'rect', rect: [0, 0, 0, 10] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'rect', rect: [0, 0, 10, 10], radii: [[0, 0]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'inset', rect: [0, 0, 10, 10], radii: [[-1, 0], [0, 0], [0, 0], [0, 0]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'inset', rect: [0, 0, 10, 10], radii: [[0, 'a'], [0, 0], [0, 0], [0, 0]] }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'circle', cx: 32, cy: 32, rx: NaN }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'circle', cx: 32, cy: 32, rx: 0 }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'ellipse', cx: 32, cy: 32, rx: 10 }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'ellipse', cx: 32, cy: 32, rx: 10, ry: -2 }, code: 'INVALID_SHAPE' },
    { shape: { kind: 'rect', rect: [10, 10, 20, 20], bounds: [10, 10, 20] }, code: 'INVALID_BOUNDS' },
    { shape: { kind: 'rect', rect: [10, 10, 20, 20], bounds: [12, 10, 20, 20] }, code: 'INVALID_BOUNDS' },
    { shape: { kind: 'rect', rect: [10, 10, 20, 20], bounds: [10, 10, Infinity, 20] }, code: 'INVALID_BOUNDS' },
    { shape: { kind: 'circle', cx: 32, cy: 32, rx: 10, bounds: [24, 22, 16, 20] }, code: 'INVALID_BOUNDS' },
  ];
  for (const { shape, code } of cases) {
    assert.throws(
      () => stack.push(shape),
      (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES[code],
      `shape ${JSON.stringify(shape)} must throw ${code}`,
    );
    assert.equal(gl.calls.length, 0, 'no GL calls on invalid push');
    assert.equal(gl.drawLog.length, 0, 'no drawArrays on invalid push');
    assert.equal(stack.getState().depth, 0, 'stack depth unchanged after invalid push');
    assert.equal(stack.getActiveMask(), 0);
  }
  // withClip validates every shape before touching GL.
  assert.throws(
    () => stack.withClip([RECT_LARGE, { kind: 'circle', cx: 0, cy: 0, rx: -1 }], () => {}),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_SHAPE,
  );
  assert.equal(gl.calls.length, 0, 'withClip does not touch GL when a later shape is invalid');
  assert.equal(stack.getState().depth, 0);
  // withClip callback / empty array validation.
  assert.throws(() => stack.withClip(RECT_LARGE, null), (err) => err instanceof TypeError);
  assert.throws(() => stack.withClip([], () => {}), (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_SHAPE);
  assert.equal(gl.calls.length, 0);
});

test('pop on an empty stack throws underflow without touching GL', () => {
  const { gl, stack } = createHarness();
  assert.throws(
    () => stack.pop(),
    (err) => err instanceof Error && err.code === STENCIL_CLIP_ERROR_CODES.STACK_UNDERFLOW,
  );
  assert.equal(gl.calls.length, 0);
  assert.equal(gl.drawLog.length, 0);
  assert.equal(stack.getState().depth, 0);
});

test('normalizeClipShape accepts covering bounds and flattens every shape kind into triangles', () => {
  const padded = normalizeClipShape({ kind: 'rect', rect: [10, 10, 20, 20], bounds: [5, 6, 30, 40] });
  assert.deepEqual(padded.bounds, [5, 6, 30, 40]);
  assert.equal(padded.triangles.length, 4, 'rect flattens to a 4-triangle center fan');
  const exact = normalizeClipShape({ kind: 'rect', rect: [10, 10, 20, 20], bounds: [10, 10, 20, 20] });
  assert.deepEqual(exact.bounds, [10, 10, 20, 20]);
  const shapes = [
    { kind: 'polygon', points: L_SHAPE_POINTS, fillRule: 'nonzero' },
    { kind: 'polygon', points: L_SHAPE_POINTS, fillRule: 'evenodd' },
    { kind: 'rect', rect: [10, 10, 20, 20] },
    { kind: 'inset', rect: [10, 10, 20, 20], radii: [[6, 6], [0, 0], [4, 4], [6, 6]] },
    { kind: 'circle', cx: 32, cy: 32, rx: 12 },
    { kind: 'ellipse', cx: 32, cy: 32, rx: 14, ry: 8 },
  ];
  for (const shape of shapes) {
    const normalized = normalizeClipShape(shape);
    assert.ok(normalized.triangles.length > 0, `${shape.kind} has triangles`);
    assert.ok(normalized.bounds[2] > 0 && normalized.bounds[3] > 0);
    const [bx, by, bw, bh] = normalized.bounds;
    // Even-odd polygons use an exterior-origin fan whose individual triangles reach
    // outside the shape bounds (the XOR cancels outside); every other shape's
    // triangles stay inside the shape bounds.
    const exteriorFan = shape.kind === 'polygon' && shape.fillRule === 'evenodd';
    let area = 0;
    for (const tri of normalized.triangles) {
      const triArea = Math.abs(polygonSignedArea(tri));
      if (triArea > 0) {
        area += triArea;
        if (!exteriorFan) {
          for (const p of tri) {
            assert.ok(p[0] >= bx - 1e-9 && p[0] <= bx + bw + 1e-9, `${shape.kind} triangle vertex x within bounds`);
            assert.ok(p[1] >= by - 1e-9 && p[1] <= by + bh + 1e-9, `${shape.kind} triangle vertex y within bounds`);
          }
        }
      }
    }
    assert.ok(area > 0, `${shape.kind} total triangle area > 0`);
    if (shape.kind === 'polygon' && shape.points) {
      for (const p of shape.points) {
        assert.ok(p[0] >= bx - 1e-9 && p[0] <= bx + bw + 1e-9, 'polygon point x within bounds');
        assert.ok(p[1] >= by - 1e-9 && p[1] <= by + bh + 1e-9, 'polygon point y within bounds');
      }
    }
  }
});

test('arc segment counts satisfy >= 8 per quarter circle and radii follow CSS overlap reduction', () => {
  const small = normalizeClipShape({ kind: 'circle', cx: 10, cy: 10, rx: 2 });
  assert.equal(small.triangles.length, 8 * 4, 'tiny radius clamps to 8 segments per quarter circle');
  const medium = normalizeClipShape({ kind: 'circle', cx: 32, cy: 32, rx: 10 });
  assert.equal(medium.triangles.length, 10 * 4, 'radius 10 -> 10 segments per quarter circle');
  const huge = normalizeClipShape({ kind: 'ellipse', cx: 100, cy: 100, rx: 100, ry: 50 });
  assert.equal(huge.triangles.length, 64 * 4, 'large radius clamps to 64 segments per quarter circle');
  const rounded = normalizeClipShape({ kind: 'rect', rect: [0, 0, 40, 40], radii: [[30, 30], [30, 30], [30, 30], [30, 30]] });
  // Adjacent horizontal radii sum to 60 > 40 -> uniform factor 2/3 -> radii 20.
  for (const [rx, ry] of rounded.radii) {
    assert.ok(Math.abs(rx - 20) < 1e-9, `clamped rx=${rx}`);
    assert.ok(Math.abs(ry - 20) < 1e-9, `clamped ry=${ry}`);
  }
  // Per-quarter segments for radius 20: 20 per corner arc x 4 (dedupe drops nothing on a 40x40 pill).
  assert.ok(rounded.triangles.length >= 8 * 4, 'rounded rect has at least 8 segments per corner');
});

// ---------------------------------------------------------------------------
// 3. Single-shape clipping against analytic containment
// ---------------------------------------------------------------------------

test('single circle / ellipse / inset / round-rect clips pass exactly the analytic interior', () => {
  // Circle
  {
    const { gl, stack, drawGeometry } = createHarness();
    const shape = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
    const classify = circleClassifier(32, 32, 18);
    const pushResult = stack.push(shape);
    assert.equal(pushResult.mode, 'stencil');
    assert.equal(pushResult.level, 0);
    assert.equal(pushResult.bit, 1);
    assert.equal(pushResult.depth, 1);
    assertStencilGrid(gl, classify, 0x01, 'circle push stencil bit0');
    stack.pop();
    assert.ok(hasNoStencil(gl), 'circle pop clears bit0');
    const res = stack.withClip(shape, () => {
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 3);
      return 'drawn';
    });
    assert.equal(res, 'drawn');
    assertColorGrid(gl, classify, 3, 'circle clip');
  }
  // Ellipse (rx != ry)
  {
    const { gl, stack, drawGeometry } = createHarness();
    const classify = ellipseClassifier(32, 32, 22, 12);
    stack.withClip({ kind: 'ellipse', cx: 32, cy: 32, rx: 22, ry: 12 }, () => {
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 4);
    });
    assertColorGrid(gl, classify, 4, 'ellipse clip');
  }
  // Inset with per-corner radii (CSS order TL, TR, BR, BL)
  {
    const { gl, stack, drawGeometry } = createHarness();
    const radii = [[14, 14], [0, 0], [10, 6], [14, 14]];
    const classify = roundedRectClassifier(8, 8, 48, 48, radii);
    stack.withClip({ kind: 'inset', rect: [8, 8, 48, 48], radii }, () => {
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 5);
    });
    assertColorGrid(gl, classify, 5, 'rounded inset clip');
  }
  // Plain rect
  {
    const { gl, stack, drawGeometry } = createHarness();
    stack.withClip({ kind: 'rect', rect: [10, 12, 20, 30] }, () => {
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 6);
    });
    assertColorGrid(gl, rectClassifier(10, 12, 20, 30), 6, 'rect clip');
  }
});

test('single polygon clip nonzero concave L-shape matches point-in-polygon', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const classify = polygonClassifier(L_SHAPE_POINTS, 'nonzero');
  const pushResult = stack.push({ kind: 'polygon', points: L_SHAPE_POINTS });
  assert.equal(pushResult.fillRule, 'nonzero');
  assert.equal(pushResult.triangleCount, L_SHAPE_POINTS.length - 2);
  assertStencilGrid(gl, classify, 0x01, 'L-shape push stencil');
  stack.pop();
  assert.ok(hasNoStencil(gl));
  stack.withClip({ kind: 'polygon', points: L_SHAPE_POINTS, fillRule: 'nonzero' }, () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 7);
  });
  assertColorGrid(gl, classify, 7, 'L-shape nonzero clip');
  // Concave notch pixel (40,40) is outside the L: must not be drawn.
  assert.equal(gl.color[40 * 64 + 40], 0, 'concave notch pixel outside L-shape');
});

test('polygon clip evenodd pentagram fan yields a star with a central hole', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const points = pentagramPoints(32, 32, 27);
  const classify = polygonClassifier(points, 'evenodd');
  stack.withClip({ kind: 'polygon', points, fillRule: 'evenodd' }, () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 8);
  });
  assertColorGrid(gl, classify, 8, 'pentagram evenodd clip');
  // Center pentagon hole: inside the star outline's convex hull but even-odd outside.
  assert.equal(pointInPolygonEvenOdd(32, 32, points), false, 'analytically the pentagram center is a hole');
  assert.equal(gl.color[32 * 64 + 32], 0, 'pentagram center hole pixel must not be drawn');
  // A point on a star arm must be drawn.
  assert.equal(pointInPolygonEvenOdd(32.5, 54.5, points), true, 'pixel (32,54) center lies on a star arm');
  assert.equal(gl.color[54 * 64 + 32], 8, 'pentagram arm pixel drawn');
  // Far outside pixels must have stencil 0 after push/pop (fan cancellation is global).
  stack.push({ kind: 'polygon', points, fillRule: 'evenodd' });
  for (const [px, py] of [[0, 0], [63, 63], [0, 63], [63, 0], [4, 32], [60, 32]]) {
    assert.equal(gl.stencil[py * 64 + px], 0, `far pixel (${px},${py}) has no residual stencil bit`);
  }
  stack.pop();
  assert.ok(hasNoStencil(gl), 'pentagram pop clears bit');
});

test('polygon clip evenodd concave clockwise polygon matches exact parity grid', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ccw = U_SHAPE_POINTS.map((p) => [p[0], p[1]]);
  const cw = ccw.slice().reverse();
  assert.ok(polygonSignedArea(ccw) > 0, 'U-shape fixture is CCW');
  assert.ok(polygonSignedArea(cw) < 0, 'reversed U-shape is CW');
  const classify = polygonClassifier(cw, 'evenodd');
  stack.withClip({ kind: 'polygon', points: cw, fillRule: 'evenodd' }, () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 9);
  });
  assertColorGrid(gl, classify, 9, 'clockwise U-shape evenodd');
  // Notch between the U arms (32, 40) must not be drawn.
  assert.equal(gl.color[40 * 64 + 32], 0, 'U-shape notch stays undrawn');
  assert.equal(gl.color[14 * 64 + 14], 9, 'U-shape left arm drawn');
  assert.equal(gl.color[14 * 64 + 50], 9, 'U-shape bottom-right foot drawn');
});

test('polygon clip evenodd self-intersecting bowtie matches analytic parity', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const bowtie = [[8, 8], [52, 52], [52, 8], [8, 52]];
  const classify = polygonClassifier(bowtie, 'evenodd');
  stack.withClip({ kind: 'polygon', points: bowtie, fillRule: 'evenodd' }, () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 10);
  });
  assertColorGrid(gl, classify, 10, 'bowtie evenodd clip');
  // Left and right triangles of the bowtie are filled; top/bottom wedges are not.
  assert.equal(gl.color[20 * 64 + 12], 10, 'left lobe pixel drawn');
  assert.equal(gl.color[20 * 64 + 46], 10, 'right lobe pixel drawn');
  assert.equal(gl.color[52 * 64 + 30], 0, 'top wedge outside bowtie not drawn');
  assert.equal(gl.color[10 * 64 + 30], 0, 'bottom wedge outside bowtie not drawn');
});

test('polygon explicit triangles override draws parity ring with a hole', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const outer = [[8, 8], [56, 8], [56, 56], [8, 56]];
  const inner = [[20, 20], [44, 20], [44, 44], [20, 44]];
  const triangles = [
    [[8, 8], [56, 8], [56, 56]],
    [[8, 8], [56, 56], [8, 56]],
    [[20, 20], [44, 20], [44, 44]],
    [[20, 20], [44, 44], [20, 44]],
  ];
  const classify = andClassifiers(polygonClassifier(outer, 'evenodd'), notClassifier(polygonClassifier(inner, 'evenodd')));
  stack.withClip({ kind: 'polygon', triangles }, () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 11);
  });
  assertColorGrid(gl, classify, 11, 'explicit triangle ring');
  assert.equal(gl.color[32 * 64 + 32], 0, 'ring hole pixel not drawn');
  assert.equal(gl.color[14 * 64 + 14], 11, 'ring band pixel drawn');
});

// ---------------------------------------------------------------------------
// 4. Nested intersection semantics
// ---------------------------------------------------------------------------

test('two nested overlapping clips produce exact intersection, not symmetric difference', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const circle = { kind: 'circle', cx: 32, cy: 32, rx: 20 };
  const rect = { kind: 'rect', rect: [14, 14, 36, 36] };
  const classify = andClassifiers(circleClassifier(32, 32, 20), rectClassifier(14, 14, 36, 36));
  let innerDescriptor;
  stack.withClip(circle, () => {
    stack.withClip(rect, (desc) => {
      innerDescriptor = desc;
      assert.equal(desc.activeMask, 0x03, 'two active levels -> mask 0x03');
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 12);
    });
  });
  assert.equal(innerDescriptor.stencilMask, 0);
  assert.equal(innerDescriptor.ref, 0x03);
  assert.equal(innerDescriptor.mask, 0x03);
  assertColorGrid(gl, classify, 12, 'two-clip intersection');
  // Symmetric difference witnesses (in exactly one shape) must NOT be drawn.
  assert.equal(gl.color[15 * 64 + 15], 0, 'rect corner outside circle (XOR region) not drawn');
  assert.equal(gl.color[51 * 64 + 32], 0, 'circle cap outside rect (XOR region) not drawn');
  assert.equal(gl.color[30 * 64 + 30], 12, 'intersection pixel drawn');
  assert.ok(hasNoStencil(gl));
});

test('three nested overlapping clips produce exact intersection of all three', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const circle = { kind: 'circle', cx: 32, cy: 32, rx: 22 };
  const rect = { kind: 'rect', rect: [12, 12, 40, 40] };
  const lShape = { kind: 'polygon', points: L_SHAPE_POINTS, fillRule: 'nonzero' };
  const classify = andClassifiers(
    circleClassifier(32, 32, 22),
    rectClassifier(12, 12, 40, 40),
    polygonClassifier(L_SHAPE_POINTS, 'nonzero'),
  );
  stack.withClip(circle, () => {
    stack.withClip(rect, () => {
      stack.withClip(lShape, (desc) => {
        assert.equal(desc.activeMask, 0x07);
        assert.equal(desc.activeStencilDepth, 3);
        assert.deepEqual([...desc.bits], [1, 2, 4]);
        drawRect(gl, drawGeometry, 0, 0, 64, 64, 13);
      });
    });
  });
  assertColorGrid(gl, classify, 13, 'three-clip intersection');
  // In exactly two of three shapes: (14,14) in rect + L, outside circle -> not drawn.
  assert.equal(gl.color[14 * 64 + 14], 0, 'pixel in two of three clips is excluded');
  // In all three: (18,18) center (18.5,18.5) in circle, rect and L -> drawn.
  assert.equal(gl.color[18 * 64 + 18], 13, 'pixel in all three clips drawn');
  assert.ok(hasNoStencil(gl));
});

test('nested ring-with-hole clip plus inner circle intersects exactly; circle inside hole draws nothing', () => {
  // Part A: square ring (explicit triangles) clipped by a circle spanning hole + rim.
  {
    const { gl, stack, drawGeometry } = createHarness();
    const outer = [[8, 8], [56, 8], [56, 56], [8, 56]];
    const inner = [[20, 20], [44, 20], [44, 44], [20, 44]];
    const ring = {
      kind: 'polygon',
      triangles: [
        [[8, 8], [56, 8], [56, 56]],
        [[8, 8], [56, 56], [8, 56]],
        [[20, 20], [44, 20], [44, 44]],
        [[20, 20], [44, 44], [20, 44]],
      ],
    };
    const circle = { kind: 'circle', cx: 32, cy: 32, rx: 20 };
    const classify = andClassifiers(
      polygonClassifier(outer, 'evenodd'),
      notClassifier(polygonClassifier(inner, 'evenodd')),
      circleClassifier(32, 32, 20),
    );
    stack.withClip(ring, () => {
      stack.withClip(circle, () => {
        drawRect(gl, drawGeometry, 0, 0, 64, 64, 14);
      });
    });
    assertColorGrid(gl, classify, 14, 'ring ∩ circle');
    assert.equal(gl.color[32 * 64 + 32], 0, 'hole center inside inner circle stays undrawn');
    assert.equal(gl.color[48 * 64 + 32], 14, 'rim band pixel inside circle drawn');
  }
  // Part B: pentagram (even-odd star with hole) + circle entirely inside the hole.
  {
    const { gl, stack, drawGeometry } = createHarness();
    const star = pentagramPoints(32, 32, 27);
    const starClassify = polygonClassifier(star, 'evenodd');
    stack.withClip({ kind: 'polygon', points: star, fillRule: 'evenodd' }, () => {
      stack.withClip({ kind: 'circle', cx: 32, cy: 32, rx: 5 }, (desc) => {
        assert.equal(desc.activeMask, 0x03);
        drawRect(gl, drawGeometry, 0, 0, 64, 64, 15);
      });
    });
    assert.ok(hasNoColor(gl), 'inner circle wholly inside the star hole draws no pixels');
    // Now an inner circle that reaches the star arms.
    clearLog(gl);
    gl.color.fill(0);
    const classify = andClassifiers(starClassify, circleClassifier(32, 32, 16));
    stack.withClip({ kind: 'polygon', points: star, fillRule: 'evenodd' }, () => {
      stack.withClip({ kind: 'circle', cx: 32, cy: 32, rx: 16 }, () => {
        drawRect(gl, drawGeometry, 0, 0, 64, 64, 16);
      });
    });
    assertColorGrid(gl, classify, 16, 'pentagram ∩ circle');
    assert.equal(gl.color[32 * 64 + 32], 0, 'pentagram hole center still excluded');
  }
});

// ---------------------------------------------------------------------------
// 5. Content state & pop semantics
// ---------------------------------------------------------------------------

test('content draw state uses stencilMask 0 and EQUAL(activeMask); content never mutates stencil', () => {
  const { gl, stack, drawGeometry } = createHarness();
  stack.push(RECT_LARGE);
  stack.push(CIRCLE_CENTER);
  const stackState = stack.getState();
  assert.equal(stackState.depth, 2);
  assert.equal(stackState.activeMask, 0x03);
  assert.deepEqual(stackState.bits, [1, 2]);
  const stencilBefore = snapshotBytes(gl.stencil);
  const prePrepareState = gl.snapshotState();

  const desc = stack.prepareForContentDraw();
  assert.equal(desc.stencilTest, true);
  assert.equal(desc.stencilFunc, gl.EQUAL);
  assert.equal(desc.ref, 0x03);
  assert.equal(desc.mask, 0x03);
  assert.equal(desc.stencilMask, 0);
  assert.deepEqual(desc.stencilOp, [gl.KEEP, gl.KEEP, gl.KEEP]);
  assert.equal(desc.activeMask, 0x03);
  assert.equal(desc.depth, 2);
  assert.equal(desc.overflow, false);
  assert.equal(desc.mode, 'stencil');

  const atPrepare = gl.snapshotState();
  assert.equal(atPrepare.enabled.stencilTest, true);
  assert.equal(atPrepare.front.func, gl.EQUAL);
  assert.equal(atPrepare.front.ref, 0x03);
  assert.equal(atPrepare.front.mask, 0x03);
  assert.equal(atPrepare.front.writeMask, 0);
  assert.deepEqual(atPrepare.front.op, { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.KEEP });

  clearLog(gl);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 21);
  assert.equal(gl.drawLog.length, 1);
  const during = gl.drawLog[0].state;
  assert.equal(during.enabled.stencilTest, true);
  assert.equal(during.front.func, gl.EQUAL);
  assert.equal(during.front.ref, 0x03);
  assert.equal(during.front.mask, 0x03);
  assert.equal(during.front.writeMask, 0, 'stencilMask must be 0 during content draw');
  assert.deepEqual(during.front.op, { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.KEEP });
  assert.deepEqual(snapshotBytes(gl.stencil), stencilBefore, 'content draw never mutates the stencil framebuffer');
  assertColorGrid(gl, andClassifiers(rectClassifier(8, 8, 48, 48), circleClassifier(32, 32, 20)), 21, 'content under two clips');

  desc.restore();
  // restore() returns to the state captured when prepareForContentDraw ran (ambient after pushes).
  assert.deepEqual(gl.snapshotState(), prePrepareState, 'descriptor.restore() restores pre-prepare state');
  const afterRestore = gl.snapshotState();
  assert.equal(afterRestore.enabled.stencilTest, false);
  assert.equal(afterRestore.front.func, gl.ALWAYS);
  assert.equal(afterRestore.front.writeMask, 0xff);
  assert.deepEqual(snapshotBytes(gl.stencil), stencilBefore);
  stack.pop();
  stack.pop();
  assert.ok(hasNoStencil(gl));
  assert.equal(stack.getState().depth, 0);
});

test('pop restores parent content stencil state; final pop returns outer scope to normal drawing', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = gl.snapshotState();
  const outer = { kind: 'circle', cx: 32, cy: 32, rx: 24 };
  const inner = { kind: 'rect', rect: [24, 24, 16, 16] };
  const outerClass = circleClassifier(32, 32, 24);
  const innerClass = rectClassifier(24, 24, 16, 16);

  stack.push(outer);
  assert.deepEqual(gl.snapshotState(), ambient, 'push restores ambient GL state');
  let desc = stack.prepareForContentDraw();
  assert.equal(desc.ref, 0x01);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 31);
  // Inner push on top of content state keeps the content state intact after return.
  const contentState = gl.snapshotState();
  stack.push(inner);
  assert.deepEqual(gl.snapshotState(), contentState, 'nested push restores its entry (parent content) state');
  desc = stack.prepareForContentDraw();
  assert.equal(desc.ref, 0x03);
  assert.equal(desc.stencilMask, 0);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 32);

  // While inner is active: intersection carries tag 32, outer-only pixels keep tag 31.
  assertInsideColor(gl, andClassifiers(outerClass, innerClass), 32, 'inner content overlap');
  assertInsideColor(gl, andClassifiers(outerClass, notClassifier(innerClass)), 31, 'outer-only region keeps tag 31');
  assert.equal(gl.color[32 * 64 + 14], 31, 'pixel outside inner clip untouched by inner content draw');
  assert.equal(gl.color[30 * 64 + 30], 32, 'pixel inside both clips got inner tag');
  assert.equal(gl.color[10 * 64 + 56], 0, 'pixel outside outer clip never drawn');

  // Pop inner: parent content stencil state is restored on GL.
  const innerPop = stack.pop();
  assert.equal(innerPop.mode, 'stencil');
  assert.equal(innerPop.bit, 0x02);
  assert.equal(innerPop.activeMask, 0x01);
  const afterInnerPop = gl.snapshotState();
  assert.equal(afterInnerPop.enabled.stencilTest, true);
  assert.equal(afterInnerPop.front.func, gl.EQUAL);
  assert.equal(afterInnerPop.front.ref, 0x01, 'parent stencilRef restored');
  assert.equal(afterInnerPop.front.mask, 0x01, 'parent stencilFunc mask restored');
  assert.equal(afterInnerPop.front.writeMask, 0, 'content draw never writes stencil');
  assert.deepEqual(afterInnerPop.front.op, { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.KEEP });
  assert.deepEqual(afterInnerPop.colorMask, ambient.colorMask, 'ambient colorMask preserved');
  // Content overlay applies the parent EQUAL mask to both stencil faces; back-face
  // ambient state returns byte-identically on the final pop (asserted below).
  assert.deepEqual(afterInnerPop.back, { func: gl.EQUAL, ref: 0x01, mask: 0x01, writeMask: 0, op: { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.KEEP } }, 'back face enforces parent content mask');
  assert.deepEqual(afterInnerPop.scissor, ambient.scissor);
  assert.equal(afterInnerPop.enabled.depthTest, ambient.enabled.depthTest);
  assert.equal(afterInnerPop.enabled.blend, ambient.enabled.blend);
  assert.equal(afterInnerPop.enabled.cullFace, ambient.enabled.cullFace);
  assert.equal(afterInnerPop.enabled.scissorTest, ambient.enabled.scissorTest);

  // Inner bit (0x02) was cleared; outer bit (0x01) remains set inside the outer clip.
  for (let py = 0; py < 64; py += 1) {
    for (let px = 0; px < 64; px += 1) {
      const v = gl.stencil[py * 64 + px];
      assert.ok((v & 0x02) === 0, `bit1 cleared at (${px},${py}) got ${v}`);
      assert.ok(v === 0 || v === 0x01, `only outer bit remains at (${px},${py}) got ${v}`);
    }
  }

  // Outer scope draws with the parent mask: whole-fb content is clipped to the outer circle.
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 33);
  assertColorGrid(gl, outerClass, 33, 'outer content drawn unclipped by inner after inner pop');
  assert.equal(gl.color[30 * 64 + 30], 33);
  assert.equal(gl.color[10 * 64 + 56], 0);

  // Pop outer: stack empty, ambient state restored byte-identically, stencil cleared.
  const outerPop = stack.pop();
  assert.equal(outerPop.mode, 'stencil');
  assert.equal(outerPop.bit, 0x01);
  assert.equal(outerPop.activeMask, 0);
  assert.deepEqual(gl.snapshotState(), ambient, 'final pop restores entry ambient state byte-identically');
  assert.ok(hasNoStencil(gl), 'all bits cleared after final pop');
  // Unclipped content now draws everywhere.
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 34);
  for (let i = 0; i < gl.color.length; i += 1) {
    assert.equal(gl.color[i], 34, `pixel ${i} drawn unclipped after final pop`);
  }
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
});

test('withClip nested calls restore outer mask, return callback value, and unwind fully', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = gl.snapshotState();
  const A = { kind: 'rect', rect: [8, 8, 48, 48] };
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 16 };
  const classA = rectClassifier(8, 8, 48, 48);
  const classB = circleClassifier(32, 32, 16);
  let outerSeen = 0;
  let innerSeen = 0;
  const result = stack.withClip(A, (outer) => {
    outerSeen += 1;
    assert.equal(outer.stencilTest, true);
    assert.equal(outer.ref, 0x01);
    assert.equal(outer.mask, 0x01);
    assert.equal(outer.stencilMask, 0);
    assert.equal(outer.activeMask, 0x01);
    assert.deepEqual([...outer.bits], [0x01]);
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 41);
    const innerResult = stack.withClip(B, (inner) => {
      innerSeen += 1;
      assert.equal(inner.ref, 0x03);
      assert.equal(inner.mask, 0x03);
      assert.equal(inner.activeMask, 0x03);
      assert.deepEqual([...inner.bits], [0x01, 0x02]);
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 42);
      return 'inner-value';
    });
    assert.equal(innerResult, 'inner-value');
    // Inner withClip restored the outer content stencil state.
    const st = gl.snapshotState();
    assert.equal(st.enabled.stencilTest, true);
    assert.equal(st.front.func, gl.EQUAL);
    assert.equal(st.front.ref, 0x01);
    assert.equal(st.front.mask, 0x01);
    assert.equal(st.front.writeMask, 0);
    assert.equal(stack.getState().depth, 1);
    // Intersection got tag 42; A\B kept tag 41.
    assertInsideColor(gl, andClassifiers(classA, classB), 42, 'inner draw under A ∩ B');
    assertInsideColor(gl, andClassifiers(classA, notClassifier(classB)), 41, 'outer-only draw kept');
    assert.equal(gl.color[10 * 64 + 56], 0, 'outside outer clip stays undrawn');
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 43);
    return 'outer-value';
  });
  assert.equal(result, 'outer-value');
  assert.equal(outerSeen, 1);
  assert.equal(innerSeen, 1);
  assert.deepEqual(gl.snapshotState(), ambient, 'ambient state restored after nested withClip');
  assert.ok(hasNoStencil(gl), 'stencil cleared after nested withClip');
  assertColorGrid(gl, classA, 43, 'outer final draw after inner withClip');
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
});

test('withClip accepts an array of shapes and balances all pops in reverse', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = gl.snapshotState();
  const shapes = [
    { kind: 'rect', rect: [8, 8, 48, 48] },
    { kind: 'circle', cx: 32, cy: 32, rx: 20 },
    { kind: 'rect', rect: [16, 16, 32, 32] },
  ];
  let seenMask = null;
  let seenDepth = null;
  const res = stack.withClip(shapes, (desc) => {
    seenMask = desc.activeMask;
    seenDepth = desc.depth;
    assert.deepEqual([...desc.bits], [1, 2, 4]);
    assert.equal(desc.stencilMask, 0);
    assert.equal(desc.ref, 0x07);
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 51);
    return 123;
  });
  assert.equal(res, 123);
  assert.equal(seenMask, 0x07);
  assert.equal(seenDepth, 3);
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);
  const classify = andClassifiers(rectClassifier(8, 8, 48, 48), circleClassifier(32, 32, 20), rectClassifier(16, 16, 32, 32));
  assertColorGrid(gl, classify, 51, 'three shapes via withClip array');
});

test('seventh nested push stays exact in stencil; eighth returns fbo-overflow without GL work; pops stay balanced', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = gl.snapshotState();
  const shapes = [
    { kind: 'circle', cx: 30, cy: 32, rx: 22 },
    { kind: 'circle', cx: 34, cy: 32, rx: 22 },
    { kind: 'circle', cx: 32, cy: 30, rx: 22 },
    { kind: 'circle', cx: 32, cy: 34, rx: 22 },
    { kind: 'rect', rect: [14, 14, 36, 36] },
    { kind: 'rect', rect: [16, 10, 30, 44] },
    { kind: 'circle', cx: 32, cy: 32, rx: 20 },
  ];
  const classifiers = [
    circleClassifier(30, 32, 22),
    circleClassifier(34, 32, 22),
    circleClassifier(32, 30, 22),
    circleClassifier(32, 34, 22),
    rectClassifier(14, 14, 36, 36),
    rectClassifier(16, 10, 30, 44),
    circleClassifier(32, 32, 20),
  ];
  for (let k = 0; k < 7; k += 1) {
    const r = stack.push(shapes[k]);
    assert.equal(r.mode, 'stencil', `push ${k + 1} uses stencil`);
    assert.equal(r.level, k);
    assert.equal(r.depth, k + 1);
    assert.equal(r.bit, 1 << k);
    assert.equal(r.activeMask, (1 << (k + 1)) - 1);
  }
  // Bit planes 0..6 are independent: (9,32) lies only in shape 0; core lies in all 7.
  assert.equal(gl.stencil[32 * 64 + 9], 0x01, 'pixel only in first circle keeps exactly bit0');
  assert.equal(gl.stencil[32 * 64 + 32], 0x7f, 'core pixel has all seven bits set');
  assert.equal(stack.getState().activeStencilDepth, 7);
  assert.equal(stack.getState().overflow, false);
  assert.deepEqual(gl.snapshotState(), ambient);

  // 8th nested push: overflow marker, zero GL calls, stack stays balanced.
  const callsBefore = gl.calls.length;
  const drawsBefore = gl.drawLog.length;
  const overflow = stack.push({ kind: 'rect', rect: [20, 20, 24, 24] });
  assert.equal(overflow.mode, 'fbo-overflow');
  assert.equal(overflow.reason, 'clip-depth-exceeded');
  assert.equal(overflow.depth, 8);
  assert.equal(overflow.level, null);
  assert.equal(overflow.bit, 0);
  assert.equal(overflow.activeMask, 0x7f);
  assert.equal(overflow.maxDepth, MAX_NESTED_STENCIL_DEPTH);
  assert.equal(gl.calls.length, callsBefore, 'overflow push performs zero GL calls');
  assert.equal(gl.drawLog.length, drawsBefore, 'overflow push performs zero draws');
  assert.equal(stack.getState().depth, 8);
  assert.equal(stack.getState().activeStencilDepth, 7);
  assert.equal(stack.getState().overflowDepth, 1);
  assert.equal(stack.getState().overflow, true);
  assert.deepEqual(gl.snapshotState(), ambient);

  // Content under 7 stencil levels (+ drifting 8th) stays exact with activeMask 0x7f.
  const desc = stack.prepareForContentDraw();
  assert.equal(desc.stencilTest, true);
  assert.equal(desc.ref, 0x7f);
  assert.equal(desc.mask, 0x7f);
  assert.equal(desc.stencilMask, 0);
  assert.equal(desc.overflow, true);
  assert.equal(desc.mode, 'fbo-overflow');
  assert.equal(desc.activeStencilDepth, 7);
  assert.equal(desc.overflowDepth, 1);
  assert.deepEqual([...desc.bits], [1, 2, 4, 8, 16, 32, 64]);
  const sevenWay = andClassifiers(...classifiers);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 61);
  assertColorGrid(gl, sevenWay, 61, 'seven-level stencil intersection');
  assert.equal(gl.color[32 * 64 + 32], 61, 'core pixel drawn under 7 levels');
  desc.restore();
  assert.deepEqual(gl.snapshotState(), ambient);

  // Pop overflow frame: marker, no GL work, activeMask unchanged.
  const callsBeforePop = gl.calls.length;
  const popOverflow = stack.pop();
  assert.equal(popOverflow.mode, 'fbo-overflow');
  assert.equal(popOverflow.depth, 8);
  assert.equal(popOverflow.activeMask, 0x7f);
  assert.equal(gl.calls.length, callsBeforePop, 'overflow pop performs zero GL calls');
  assert.equal(stack.getState().depth, 7);
  assert.equal(stack.getState().activeStencilDepth, 7);
  assert.equal(stack.getState().overflowDepth, 0);
  assert.equal(gl.stencil[32 * 64 + 9], 0x01);
  assert.equal(gl.stencil[32 * 64 + 32], 0x7f);

  // Pop remaining 7 levels in reverse; last pop empties stack and restores ambient.
  for (let k = 6; k >= 0; k -= 1) {
    const p = stack.pop();
    assert.equal(p.mode, 'stencil');
    assert.equal(p.level, k);
    assert.equal(p.bit, 1 << k);
    assert.equal(p.activeMask, (1 << k) - 1);
    assert.equal(gl.stencil[32 * 64 + 32], (1 << k) - 1, `core stencil after popping level ${k}`);
  }
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
  assert.ok(hasNoStencil(gl), 'all stencil bits cleared after balanced pops');
  assert.deepEqual(gl.snapshotState(), ambient);

  // withClip with 7 shapes is exact; withClip with 8 shapes flags overflow and balances pops.
  gl.color.fill(0);
  clearLog(gl);
  stack.withClip(shapes, (d) => {
    assert.equal(d.overflow, false);
    assert.equal(d.activeMask, 0x7f);
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 62);
  });
  assertColorGrid(gl, sevenWay, 62, 'withClip 7 shapes');
  assert.equal(stack.getState().depth, 0);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);

  gl.color.fill(0);
  clearLog(gl);
  const res8 = stack.withClip([...shapes, { kind: 'circle', cx: 32, cy: 32, rx: 24 }], (d) => {
    assert.equal(d.overflow, true);
    assert.equal(d.overflowDepth, 1);
    assert.equal(d.activeStencilDepth, 7);
    assert.equal(d.activeMask, 0x7f);
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 63);
    return 'overflow-callback';
  });
  assert.equal(res8, 'overflow-callback');
  assertColorGrid(gl, sevenWay, 63, 'withClip 8 shapes still exact on stencil levels');
  assert.equal(stack.getState().depth, 0);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);
});

test('pushEmpty forces NEVER content (zero pixels) while keeping ancestor stencil bits intact', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = gl.snapshotState();
  const A = { kind: 'rect', rect: [8, 8, 48, 48] };
  assert.equal(stack.push(A).bit, 0x01);
  const empty = stack.pushEmpty();
  assert.equal(empty.mode, 'empty');
  assert.equal(empty.reason, 'empty-clip');
  assert.equal(empty.depth, 2);
  assert.equal(empty.level, null);
  assert.equal(empty.bit, 0);
  assert.equal(empty.activeMask, 0x01);
  assert.equal(gl.stencil[32 * 64 + 32], 0x01, 'empty push does not disturb ancestor bit');
  assert.equal(stack.getState().emptyDepth, 1);
  assert.equal(stack.getState().empty, true);

  const desc = stack.prepareForContentDraw();
  assert.equal(desc.mode, 'empty');
  assert.equal(desc.empty, true);
  assert.equal(desc.stencilTest, true);
  assert.equal(desc.stencilFunc, gl.NEVER);
  assert.equal(desc.ref, 0);
  assert.equal(desc.mask, 0xff);
  assert.equal(desc.stencilMask, 0);
  assert.equal(desc.activeMask, 0x01);
  assert.deepEqual(desc.stencilOp, [gl.KEEP, gl.KEEP, gl.KEEP]);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 111);
  assert.ok(hasNoColor(gl), 'empty clip NEVER paints no pixels');
  desc.restore();

  // An empty frame consumes no stencil bit: the next stencil level gets the next bit.
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
  const rB = stack.push(B);
  assert.equal(rB.mode, 'stencil');
  assert.equal(rB.level, 1);
  assert.equal(rB.bit, 0x02);
  assert.equal(rB.depth, 3);

  // Empty still dominates: content stays NEVER even with active stencil bits 0x03.
  const desc2 = stack.prepareForContentDraw();
  assert.equal(desc2.mode, 'empty');
  assert.equal(desc2.activeMask, 0x03);
  assert.equal(desc2.stencilFunc, gl.NEVER);
  assert.deepEqual([...desc2.bits], [1, 2]);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 112);
  assert.ok(hasNoColor(gl), 'empty frame dominates nested stencil bits');
  desc2.restore();

  // Pop B -> empty still active -> NEVER; pop empty -> parent A EQUAL 0x01; pop A -> ambient.
  const popB = stack.pop();
  assert.equal(popB.mode, 'stencil');
  const afterPopB = gl.snapshotState();
  assert.equal(afterPopB.front.func, gl.NEVER);
  assert.equal(afterPopB.front.writeMask, 0);
  const popEmpty = stack.pop();
  assert.equal(popEmpty.mode, 'empty');
  const afterPopEmpty = gl.snapshotState();
  assert.equal(afterPopEmpty.front.func, gl.EQUAL);
  assert.equal(afterPopEmpty.front.ref, 0x01);
  assert.equal(afterPopEmpty.front.mask, 0x01);
  assert.equal(afterPopEmpty.front.writeMask, 0);
  const popA = stack.pop();
  assert.equal(popA.mode, 'stencil');
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getState().emptyDepth, 0);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);
});

test('withClip unwinds stack, stencil and GL state when drawSubtreeFn throws', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = setAmbientState(gl);
  const A = { kind: 'rect', rect: [8, 8, 48, 48] };
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
  const boom = new Error('subtree draw exploded');
  assert.throws(
    () => stack.withClip(A, (outer) => {
      assert.equal(outer.ref, 0x01);
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 71);
      stack.withClip(B, () => {
        drawRect(gl, drawGeometry, 0, 0, 64, 64, 72);
        throw boom;
      });
      assert.fail('unreachable after inner throw');
    }),
    (err) => err === boom,
  );
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
  assert.deepEqual(gl.snapshotState(), ambient, 'ambient GL state restored byte-identically after throw');
  assert.ok(hasNoStencil(gl), 'stencil framebuffer cleared by unwinding pops');

  // Subsequent withClip works and clips correctly.
  gl.color.fill(0);
  clearLog(gl);
  stack.withClip(A, () => {
    stack.withClip(B, () => {
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 73);
    });
  });
  assertColorGrid(gl, andClassifiers(rectClassifier(8, 8, 48, 48), circleClassifier(32, 32, 18)), 73, 'clipping works after exception unwind');
  assert.deepEqual(gl.snapshotState(), ambient);
  assert.ok(hasNoStencil(gl));
  assert.equal(stack.getState().depth, 0);
});

test('ambient GL state (colorMask, stencilMask 0x55, LEQUAL func, back-face, DEPTH_TEST, CULL_FACE, scissor) restored byte-identically', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const ambient = setAmbientState(gl);
  const A = { kind: 'rect', rect: [10, 10, 44, 44] };
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
  const C = { kind: 'polygon', points: [[16, 16], [48, 16], [48, 30], [30, 30], [30, 48], [16, 48]], fillRule: 'evenodd' };

  const r1 = stack.push(A);
  assert.equal(r1.mode, 'stencil');
  assert.deepEqual(gl.snapshotState(), ambient, 'after push A');
  const r2 = stack.push(B);
  assert.equal(r2.bit, 2);
  assert.deepEqual(gl.snapshotState(), ambient, 'after push B');
  const r3 = stack.push(C);
  assert.equal(r3.bit, 4);
  assert.deepEqual(gl.snapshotState(), ambient, 'after push C (even-odd fan with ambient CULL_FACE on)');

  const desc = stack.prepareForContentDraw();
  const during = gl.snapshotState();
  assert.equal(during.enabled.stencilTest, true);
  assert.equal(during.front.func, gl.EQUAL);
  assert.equal(during.front.ref, 0x07);
  assert.equal(during.front.mask, 0x07);
  assert.equal(during.front.writeMask, 0);
  assert.equal(during.front.op.sfail, gl.KEEP);
  assert.deepEqual(during.colorMask, ambient.colorMask, 'content overlay leaves colorMask alone');
  assert.deepEqual(
    during.back,
    { func: gl.EQUAL, ref: 0x07, mask: 0x07, writeMask: 0, op: { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.KEEP } },
    'content overlay enforces the active mask on both stencil faces',
  );
  assert.deepEqual(during.scissor, ambient.scissor);
  assert.equal(during.enabled.cullFace, ambient.enabled.cullFace);

  drawRect(gl, drawGeometry, 0, 0, 64, 64, 81); // content under 3 active clips with ambient state
  const classify = andClassifiers(
    rectClassifier(10, 10, 44, 44),
    circleClassifier(32, 32, 18),
    polygonClassifier(C.points, 'evenodd'),
  );
  assertColorGrid(gl, classify, 81, 'content under ambient state + 3 clips');
  assert.deepEqual(gl.snapshotState(), during, 'content draw leaves the content overlay state unchanged');
  desc.restore();
  assert.deepEqual(gl.snapshotState(), ambient, 'after descriptor.restore()');

  stack.pop();
  const afterPopC = gl.snapshotState();
  assert.equal(afterPopC.enabled.stencilTest, true, 'parent content state keeps stencil test on');
  assert.equal(afterPopC.front.func, gl.EQUAL);
  assert.equal(afterPopC.front.ref, 0x03);
  assert.equal(afterPopC.front.mask, 0x03);
  assert.equal(afterPopC.front.writeMask, 0);
  assert.deepEqual(
    afterPopC.back,
    { func: gl.EQUAL, ref: 0x03, mask: 0x03, writeMask: 0, op: { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.KEEP } },
    'back face returns to parent content mask after pop',
  );
  assert.deepEqual(afterPopC.colorMask, ambient.colorMask);
  assert.deepEqual(afterPopC.scissor, ambient.scissor);
  assert.equal(afterPopC.enabled.depthTest, ambient.enabled.depthTest);
  assert.equal(afterPopC.enabled.blend, ambient.enabled.blend);
  assert.equal(afterPopC.enabled.cullFace, ambient.enabled.cullFace);
  assert.equal(afterPopC.enabled.scissorTest, ambient.enabled.scissorTest);
  stack.pop();
  assert.equal(gl.snapshotState().front.ref, 0x01);
  stack.pop();
  assert.deepEqual(gl.snapshotState(), ambient, 'after final pop: ambient byte-identical (front + back + colorMask + scissor + enables)');
  assert.ok(hasNoStencil(gl));

  // Exception path also restores ambient byte-identically.
  gl.color.fill(0);
  clearLog(gl);
  assert.throws(() => stack.withClip([A, B], () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 82);
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(gl.snapshotState(), ambient, 'after withClip throw: ambient byte-identical');
  assert.ok(hasNoStencil(gl));
  assert.equal(stack.getState().depth, 0);
});

test('minimal mock without getParameter/isEnabled restores deterministic defaults via explicit setters', () => {
  const calls = [];
  const shadow = {
    enabled: new Map(),
    colorMask: [true, true, true, true],
    stencilWriteMask: 0xff,
    stencilFunc: { func: GL.ALWAYS, ref: 0, mask: 0xff },
    stencilOp: { sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.KEEP },
  };
  const gl = {
    ...GL,
    enable(cap) {
      shadow.enabled.set(cap, true);
      calls.push(['enable', cap]);
    },
    disable(cap) {
      shadow.enabled.set(cap, false);
      calls.push(['disable', cap]);
    },
    colorMask(...args) {
      shadow.colorMask = args.map(Boolean);
      calls.push(['colorMask', ...args]);
    },
    stencilMask(m) {
      shadow.stencilWriteMask = m & 0xff;
      calls.push(['stencilMask', m]);
    },
    stencilFunc(f, r, m) {
      shadow.stencilFunc = { func: f, ref: r & 0xff, mask: m & 0xff };
      calls.push(['stencilFunc', f, r, m]);
    },
    stencilOp(a, b, c) {
      shadow.stencilOp = { sfail: a, dpfail: b, dppass: c };
      calls.push(['stencilOp', a, b, c]);
    },
  };
  assert.equal(typeof gl.getParameter, 'undefined');
  assert.equal(typeof gl.isEnabled, 'undefined');
  const drawn = [];
  const drawGeometry = (vertices, mode) => {
    drawn.push({ count: vertices.length / 2, mode });
  };
  const stack = createStencilClipStack(gl, { drawGeometry });
  const pushRes = stack.push({ kind: 'rect', rect: [4, 4, 10, 10] });
  assert.equal(pushRes.mode, 'stencil');
  assert.equal(drawn.length, 2, 'push draws clear quad + coverage triangles');
  // push's finally restored deterministic WebGL defaults via explicit setters.
  assert.deepEqual(shadow.colorMask, [true, true, true, true]);
  assert.equal(shadow.stencilWriteMask, 0xff);
  assert.deepEqual(shadow.stencilFunc, { func: GL.ALWAYS, ref: 0, mask: 0xff });
  assert.deepEqual(shadow.stencilOp, { sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.KEEP });
  assert.equal(shadow.enabled.get(GL.STENCIL_TEST), false);
  assert.equal(shadow.enabled.get(GL.DEPTH_TEST), false);
  assert.equal(shadow.enabled.get(GL.BLEND), false);
  assert.equal(shadow.enabled.get(GL.CULL_FACE), false);
  assert.equal(shadow.enabled.get(GL.SCISSOR_TEST), false);
  const tail = calls.slice(-9).map((c) => c[0]);
  assert.deepEqual(tail, ['colorMask', 'disable', 'disable', 'disable', 'disable', 'stencilMask', 'stencilFunc', 'stencilOp', 'disable']);

  // Content helper applies overlay then restores via explicit setters.
  const desc = stack.prepareForContentDraw();
  assert.equal(desc.stencilTest, true);
  assert.equal(desc.ref, 1);
  assert.equal(shadow.stencilFunc.func, GL.EQUAL);
  assert.equal(shadow.stencilFunc.ref, 1);
  assert.equal(shadow.stencilFunc.mask, 1);
  assert.equal(shadow.stencilWriteMask, 0);
  assert.deepEqual(shadow.stencilOp, { sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.KEEP });
  desc.restore();
  assert.deepEqual(shadow.stencilFunc, { func: GL.ALWAYS, ref: 0, mask: 0xff });
  assert.equal(shadow.stencilWriteMask, 0xff);

  // pop clears via bbox quad and restores defaults once the stack empties.
  stack.pop();
  assert.equal(drawn.length, 3, 'pop draws bbox clear quad');
  assert.deepEqual(shadow.colorMask, [true, true, true, true]);
  assert.equal(shadow.stencilFunc.func, GL.ALWAYS);
  assert.equal(shadow.stencilWriteMask, 0xff);
  assert.equal(shadow.enabled.get(GL.STENCIL_TEST), false);

  // withClip throw still unwinds without getParameter.
  assert.throws(() => stack.withClip({ kind: 'rect', rect: [4, 4, 10, 10] }, () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(shadow.enabled.get(GL.STENCIL_TEST), false);
  assert.equal(shadow.stencilFunc.func, GL.ALWAYS);
  assert.equal(shadow.stencilWriteMask, 0xff);
  assert.equal(stack.getState().depth, 0);
});

test('clearStencilBit and setClipScissor hooks run with mask-build state applied', () => {
  const gl = createSoftwareGL();
  const drawGeometry = (vertices, mode) => {
    gl.setVertices(vertices);
    gl.drawArrays(mode, 0, vertices.length / 2);
  };
  const clearCalls = [];
  const scissorCalls = [];
  const stack = createStencilClipStack(gl, {
    drawGeometry,
    clearStencilBit: (ctx) => {
      clearCalls.push({
        level: ctx.level,
        bit: ctx.bit,
        bounds: ctx.bounds.slice(),
        phase: ctx.phase,
        state: gl.snapshotState(),
      });
      drawGeometry(rectVertices(ctx.bounds[0], ctx.bounds[1], ctx.bounds[2], ctx.bounds[3]), gl.TRIANGLES);
    },
    setClipScissor: (bounds) => {
      scissorCalls.push({ bounds: bounds.slice(), state: gl.snapshotState() });
    },
  });
  const ambient = gl.snapshotState();
  const shape = { kind: 'circle', cx: 32, cy: 32, rx: 16 };

  const pushRes = stack.push(shape);
  assert.equal(pushRes.mode, 'stencil');
  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0].phase, 'push');
  assert.equal(clearCalls[0].level, 0);
  assert.equal(clearCalls[0].bit, 1);
  assert.deepEqual(clearCalls[0].bounds, [16, 16, 32, 32]);
  const cs = clearCalls[0].state;
  assert.deepEqual(cs.colorMask, [false, false, false, false]);
  assert.equal(cs.enabled.stencilTest, true);
  assert.equal(cs.enabled.depthTest, false);
  assert.equal(cs.enabled.blend, false);
  assert.equal(cs.enabled.cullFace, false);
  assert.equal(cs.enabled.scissorTest, false);
  assert.equal(cs.front.writeMask, 1);
  assert.equal(cs.front.func, gl.ALWAYS);
  assert.equal(cs.front.ref, 0);
  assert.equal(cs.front.mask, 0xff);
  assert.deepEqual(cs.front.op, { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.ZERO });
  assert.equal(scissorCalls.length, 1);
  assert.deepEqual(scissorCalls[0].bounds, [16, 16, 32, 32]);
  const ss = scissorCalls[0].state;
  assert.equal(ss.front.writeMask, 1);
  assert.equal(ss.front.func, gl.ALWAYS);
  assert.equal(ss.front.ref, 0);
  assert.equal(ss.front.mask, 0);
  assert.deepEqual(ss.front.op, { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.INVERT });
  assert.deepEqual(gl.snapshotState(), ambient);
  assertStencilGrid(gl, circleClassifier(32, 32, 16), 0x01, 'hook push stencil');

  stack.withClip(shape, () => {
    gl.setColorTag(91);
    drawGeometry(rectVertices(0, 0, 64, 64), gl.TRIANGLES);
    gl.setColorTag(0);
  });
  assert.equal(clearCalls.length, 3, 'withClip push + pop clear callbacks');
  assert.equal(clearCalls[1].phase, 'push');
  assert.equal(clearCalls[1].level, 1);
  assert.equal(clearCalls[1].bit, 2);
  assert.equal(clearCalls[2].phase, 'pop');
  assert.equal(clearCalls[2].level, 1);
  assert.equal(clearCalls[2].bit, 2);
  assert.equal(clearCalls[2].state.front.writeMask, 2);
  assert.deepEqual(clearCalls[2].state.front.op, { sfail: gl.KEEP, dpfail: gl.KEEP, dppass: gl.ZERO });
  assert.equal(scissorCalls.length, 2, 'one setClipScissor per push coverage pass');

  const popOuter = stack.pop();
  assert.equal(popOuter.bit, 1);
  assert.equal(clearCalls.length, 4);
  assert.equal(clearCalls[3].phase, 'pop');
  assert.equal(clearCalls[3].level, 0);
  assert.equal(clearCalls[3].bit, 1);
  assert.deepEqual(clearCalls[3].bounds, [16, 16, 32, 32]);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);
  assertColorGrid(gl, circleClassifier(32, 32, 16), 91, 'hook clip color');
});

test('triangulate option overrides ear clipping for nonzero polygons and validates its result', () => {
  const calls = [];
  const { gl, stack, drawGeometry } = createHarness({
    triangulate: (points) => {
      calls.push(points.map((p) => [p[0], p[1]]));
      return triangulateSimplePolygon(points);
    },
  });
  stack.withClip({ kind: 'polygon', points: L_SHAPE_POINTS, fillRule: 'nonzero' }, () => {
    drawRect(gl, drawGeometry, 0, 0, 64, 64, 92);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, L_SHAPE_POINTS.length);
  assertColorGrid(gl, polygonClassifier(L_SHAPE_POINTS, 'nonzero'), 92, 'custom triangulate clip');
  assert.ok(hasNoStencil(gl));

  // Invalid override result fails closed before GL.
  const { gl: gl2, stack: stack2 } = createHarness({
    triangulate: () => [[[0, 0], [1, 0]]],
  });
  assert.throws(
    () => stack2.push({ kind: 'polygon', points: L_SHAPE_POINTS, fillRule: 'nonzero' }),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.TRIANGULATION_FAILED,
  );
  assert.equal(gl2.calls.length, 0);
  assert.equal(stack2.getState().depth, 0);

  // Override is NOT consulted for explicit triangles or even-odd polygons.
  const { stack: stack3 } = createHarness({
    triangulate: () => {
      throw new Error('override should not be called');
    },
  });
  stack3.push({ kind: 'polygon', points: pentagramPoints(32, 32, 20), fillRule: 'evenodd' });
  stack3.pop();
  stack3.push({ kind: 'polygon', triangles: [[[1, 1], [10, 1], [10, 10]]] });
  stack3.pop();
  assert.equal(stack3.getState().depth, 0);
});

test('custom maxDepth lowers the stencil depth budget and overflows at the next level', () => {
  const { gl, stack, drawGeometry } = createHarness({ maxDepth: 2 });
  const A = { kind: 'rect', rect: [8, 8, 48, 48] };
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
  const C = { kind: 'rect', rect: [20, 20, 24, 24] };
  const ambient = gl.snapshotState();
  assert.equal(stack.push(A).mode, 'stencil');
  assert.equal(stack.push(B).bit, 0x02);
  const callsBefore = gl.calls.length;
  const overflow = stack.push(C);
  assert.equal(overflow.mode, 'fbo-overflow');
  assert.equal(overflow.depth, 3);
  assert.equal(overflow.activeMask, 0x03);
  assert.equal(gl.calls.length, callsBefore);
  // Invalid shape at overflow depth still fails before pushing an overflow frame.
  assert.throws(() => stack.push({ kind: 'circle', cx: 0, cy: 0, rx: -1 }), (err) => err instanceof RangeError);
  assert.equal(stack.getState().depth, 3, 'failed invalid push did not add overflow frame');
  const desc = stack.prepareForContentDraw();
  assert.equal(desc.ref, 0x03);
  assert.equal(desc.overflow, true);
  drawRect(gl, drawGeometry, 0, 0, 64, 64, 93);
  desc.restore();
  assertColorGrid(gl, andClassifiers(rectClassifier(8, 8, 48, 48), circleClassifier(32, 32, 18)), 93, 'maxDepth=2 clips exact');
  assert.equal(stack.pop().mode, 'fbo-overflow');
  assert.equal(stack.pop().bit, 0x02);
  assert.equal(stack.pop().bit, 0x01);
  assert.equal(stack.getState().depth, 0);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);
});

test('push failure inside drawGeometry restores GL state and leaves the stack untouched', () => {
  const gl = createSoftwareGL();
  let failCoverage = false;
  let coverageDraws = 0;
  const drawGeometry = (vertices, mode) => {
    const isQuad = vertices.length === 12; // 6 vertices = bbox clear quad
    if (!isQuad) {
      coverageDraws += 1;
      if (failCoverage) throw new Error('coverage draw failed');
    }
    gl.setVertices(vertices);
    gl.drawArrays(mode, 0, vertices.length / 2);
  };
  const stack = createStencilClipStack(gl, { drawGeometry });
  const ambient = gl.snapshotState();
  const A = { kind: 'rect', rect: [8, 8, 48, 48] };
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
  stack.push(A);
  assert.equal(stack.getState().depth, 1);
  const stencilBefore = snapshotBytes(gl.stencil);
  const stateBefore = gl.snapshotState();
  failCoverage = true;
  assert.throws(() => stack.push(B), /coverage draw failed/);
  assert.equal(stack.getState().depth, 1, 'failed push did not add a frame');
  assert.equal(stack.getActiveMask(), 0x01);
  assert.deepEqual(gl.snapshotState(), stateBefore, 'failed push restored entry GL state');
  assert.deepEqual(snapshotBytes(gl.stencil), stencilBefore, 'failed push left stencil unchanged');
  failCoverage = false;
  const res = stack.push(B);
  assert.equal(res.mode, 'stencil');
  assert.equal(res.bit, 0x02);
  stack.pop();
  stack.pop();
  assert.equal(stack.getState().depth, 0);
  assert.ok(hasNoStencil(gl));
  assert.deepEqual(gl.snapshotState(), ambient);
  assert.ok(coverageDraws >= 2);
});

test('self-intersecting polygon: nonzero rejected fail-closed while the same polygon works with evenodd', () => {
  const { gl, stack, drawGeometry } = createHarness();
  const bowtie = [[8, 8], [52, 52], [52, 8], [8, 52]];
  assert.throws(
    () => stack.push({ kind: 'polygon', points: bowtie, fillRule: 'nonzero' }),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.SELF_INTERSECTING_NONZERO,
  );
  assert.equal(gl.calls.length, 0);
  assert.equal(gl.drawLog.length, 0);
  assert.equal(stack.getState().depth, 0);
  const res = stack.push({ kind: 'polygon', points: bowtie, fillRule: 'evenodd' });
  assert.equal(res.mode, 'stencil');
  assert.equal(res.fillRule, 'evenodd');
  stack.pop();
  assert.ok(hasNoStencil(gl));
  // Explicit triangles override also bypasses ear clipping (parity semantics).
  const out = stack.withClip(
    { kind: 'polygon', triangles: [[[8, 8], [52, 8], [52, 52]], [[8, 8], [52, 52], [8, 52]]] },
    () => {
      drawRect(gl, drawGeometry, 0, 0, 64, 64, 95);
      return true;
    },
  );
  assert.equal(out, true);
  assertColorGrid(gl, rectClassifier(8, 8, 44, 44), 95, 'explicit triangles square coverage');
});

test('prepareForContentDraw on an empty stack performs no GL calls and reports stencilTest false', () => {
  const { gl, stack } = createHarness();
  const ambient = gl.snapshotState();
  const desc = stack.prepareForContentDraw();
  assert.equal(desc.stencilTest, false);
  assert.equal(desc.activeMask, 0);
  assert.equal(desc.depth, 0);
  assert.equal(desc.overflow, false);
  assert.equal(desc.mode, 'none');
  assert.equal(gl.calls.length, 0, 'no GL calls when stack is empty');
  desc.restore();
  assert.equal(gl.calls.length, 0);
  assert.deepEqual(gl.snapshotState(), ambient);
});

// ---------------------------------------------------------------------------
// 6. Triangulation & fan theorem unit tests
// ---------------------------------------------------------------------------

test('triangulateSimplePolygon handles concave L, U and star-shaped simple polygons (n-2 triangles, area sum = shoelace)', () => {
  const cases = [
    { name: 'L-shape CCW', points: L_SHAPE_POINTS },
    { name: 'L-shape CW', points: L_SHAPE_POINTS.slice().reverse() },
    { name: 'U-shape CCW', points: U_SHAPE_POINTS },
    { name: 'U-shape CW', points: U_SHAPE_POINTS.slice().reverse() },
    { name: 'simple 5-point star', points: starSimplePoints(32, 32, 24, 10) },
    { name: 'concave arrow', points: [[10, 32], [32, 46], [54, 32], [38, 32], [32, 14], [26, 32]] },
  ];
  for (const { name, points } of cases) {
    const tris = triangulateSimplePolygon(points);
    assert.equal(tris.length, points.length - 2, `${name}: n-2 triangles`);
    const polyArea = polygonSignedArea(points);
    let sign = 0;
    let areaSum = 0;
    for (const tri of tris) {
      assert.equal(tri.length, 3);
      const ta = polygonSignedArea(tri);
      assert.ok(Math.abs(ta) > 1e-9, `${name}: triangle non-degenerate`);
      const triSign = Math.sign(ta);
      if (sign === 0) sign = triSign;
      assert.equal(triSign, sign, `${name}: all triangles share orientation`);
      areaSum += ta;
    }
    assert.equal(sign, Math.sign(polyArea), `${name}: triangle orientation matches polygon orientation`);
    assert.ok(Math.abs(areaSum - polyArea) < 1e-9, `${name}: signed area sum ${areaSum} equals shoelace ${polyArea}`);
  }
});

test('triangulateSimplePolygon triangles rasterized with INVERT equal point-in-polygon for concave L and U', () => {
  for (const [name, points] of [['L', L_SHAPE_POINTS], ['U', U_SHAPE_POINTS]]) {
    const gl = createSoftwareGL();
    const tris = triangulateSimplePolygon(points);
    gl.enable(gl.STENCIL_TEST);
    gl.colorMask(false, false, false, false);
    gl.stencilMask(0xff);
    gl.stencilFunc(gl.ALWAYS, 0, 0);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
    rawDrawTriangles(gl, tris);
    assertStencilGrid(gl, polygonClassifier(points, 'nonzero', 0.5), 0xff, `${name}-shape ear-clip INVERT parity`);
    const notch = name === 'L' ? [40, 40] : [32, 40];
    assert.equal(gl.stencil[notch[1] * 64 + notch[0]], 0, `${name}-shape notch pixel has no stencil`);
  }
});

test('triangulateSimplePolygon handles collinear edge vertices and preserves clockwise orientation', () => {
  const withCollinear = [[0, 0], [1, 0], [2, 0], [4, 0], [4, 4], [2, 4], [0, 4]];
  const tris = triangulateSimplePolygon(withCollinear);
  assert.ok(tris.length >= 2);
  let sum = 0;
  for (const tri of tris) {
    const a = polygonSignedArea(tri);
    assert.ok(a > 0, 'CCW input yields CCW triangles');
    sum += a;
  }
  assert.ok(Math.abs(sum - 16) < 1e-9, `area sum ${sum} equals square area 16`);
  const gl = createSoftwareGL();
  gl.enable(gl.STENCIL_TEST);
  gl.colorMask(false, false, false, false);
  gl.stencilMask(0xff);
  gl.stencilFunc(gl.ALWAYS, 0, 0);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
  rawDrawTriangles(gl, tris);
  assertStencilGrid(gl, rectClassifier(0, 0, 4, 4, 0.25), 0xff, 'collinear square parity');

  const cw = [[0, 0], [0, 4], [2, 4], [4, 4], [4, 0]];
  const cwTris = triangulateSimplePolygon(cw);
  let cwSum = 0;
  for (const tri of cwTris) {
    const a = polygonSignedArea(tri);
    assert.ok(a < 0, 'CW input yields CW triangles');
    cwSum += a;
  }
  assert.ok(Math.abs(cwSum - polygonSignedArea(cw)) < 1e-9, 'CW shoelace area preserved');

  // Closing duplicate point is tolerated.
  const closed = triangulateSimplePolygon([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]);
  assert.equal(closed.length, 2);
  // Consecutive duplicates are tolerated too.
  const dup = triangulateSimplePolygon([[0, 0], [0, 0], [10, 0], [10, 10], [0, 10]]);
  assert.equal(dup.length, 2);
});

test('triangulateSimplePolygon rejects invalid, degenerate and self-intersecting inputs with RangeError', () => {
  const badCases = [
    { points: null, code: 'INVALID_POLYGON' },
    { points: [[0, 0], [1, 1]], code: 'INVALID_POLYGON' },
    { points: [[0, 0], [1, 0], [NaN, 1]], code: 'INVALID_SHAPE' },
    { points: [[0, 0], [1, 0], [2, 0]], code: 'DEGENERATE_POLYGON' },
    { points: [[1, 1], [1, 1], [1, 1], [1, 1]], code: 'DEGENERATE_POLYGON' },
    { points: [[8, 8], [40, 40], [40, 8], [8, 40]], code: 'INVALID_POLYGON' },
  ];
  for (const { points, code } of badCases) {
    assert.throws(
      () => triangulateSimplePolygon(points),
      (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES[code],
      `triangulateSimplePolygon(${JSON.stringify(points)}) must throw ${code}`,
    );
  }
});

test('polygonSignedArea matches known shoelace values and orientation', () => {
  assert.equal(polygonSignedArea([[0, 0], [2, 0], [2, 3], [0, 3]]), 6);
  assert.equal(polygonSignedArea([[0, 0], [0, 3], [2, 3], [2, 0]]), -6);
  assert.equal(polygonSignedArea([[0, 0], [4, 0], [0, 2]]), 4);
  assert.throws(
    () => polygonSignedArea([[0, 0], [1, 1]]),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_POLYGON,
  );
  assert.throws(() => polygonSignedArea([[0, 0], [1, 0], [0, Infinity]]), RangeError);
});

// ---------------------------------------------------------------------------
// 7. Software simulator self-tests (so module tests are not vacuous)
// ---------------------------------------------------------------------------

test('software simulator honours stencil ops, per-bit masks, functions and colorMask', () => {
  const gl = createSoftwareGL();
  gl.enable(gl.STENCIL_TEST);
  gl.colorMask(false, false, false, false);
  const drawAll = () => rawDrawRect(gl, 0, 0, 64, 64);

  // Partial write masks combine only masked bits.
  gl.stencilMask(0xf0);
  gl.stencilFunc(gl.ALWAYS, 0xa0, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xa0), 'REPLACE with mask 0xf0 writes high nibble');
  gl.stencilMask(0x0f);
  gl.stencilFunc(gl.ALWAYS, 0x05, 0xff);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xa5), 'REPLACE with mask 0x0f writes low nibble only');
  gl.stencilFunc(gl.ALWAYS, 0, 0);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR_WRAP);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xa6), 'INCR_WRAP increments low nibble 5->6');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.DECR_WRAP);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xa5), 'DECR_WRAP decrements low nibble 6->5');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xaa), 'INVERT toggles masked bits (0xa5 -> 0xaa)');
  gl.stencilMask(0xf0);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.ZERO);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x0a), 'ZERO clears only masked high nibble');
  gl.stencilMask(0xff);
  gl.stencilFunc(gl.ALWAYS, 0x11, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  drawAll();
  gl.stencilFunc(gl.ALWAYS, 0, 0);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x12), 'INCR');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.DECR);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x11), 'DECR');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x11), 'KEEP');

  // Saturating INCR/DECR and wraps at byte boundaries.
  gl.stencilFunc(gl.ALWAYS, 0xff, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  drawAll();
  gl.stencilFunc(gl.ALWAYS, 0, 0);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xff), 'INCR saturates at 0xff');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR_WRAP);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x00), 'INCR_WRAP wraps 0xff -> 0x00');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.DECR);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x00), 'DECR saturates at 0');
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.DECR_WRAP);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xff), 'DECR_WRAP wraps 0x00 -> 0xff');

  // stencilFunc NEVER fails -> sfail op runs; EQUAL gates dppass vs sfail.
  gl.stencilFunc(gl.NEVER, 0, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.ZERO);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0xff), 'NEVER fails the test; sfail=KEEP leaves 0xff');
  gl.stencilOp(gl.REPLACE, gl.KEEP, gl.KEEP);
  gl.stencilFunc(gl.NEVER, 0x55, 0xff);
  drawAll();
  assert.ok(gl.stencil.every((v) => v === 0x55), 'sfail=REPLACE writes ref on NEVER');
  gl.stencilFunc(gl.EQUAL, 0x55, 0xff);
  gl.stencilOp(gl.ZERO, gl.KEEP, gl.REPLACE);
  rawDrawRect(gl, 0, 0, 32, 64);
  assert.ok(gl.stencil.every((v) => v === 0x55), 'EQUAL passes; dppass=REPLACE keeps 0x55');
  gl.stencilFunc(gl.EQUAL, 0x44, 0xff);
  rawDrawRect(gl, 0, 0, 32, 64);
  for (let py = 0; py < 64; py += 1) {
    for (let px = 0; px < 64; px += 1) {
      assert.equal(gl.stencil[py * 64 + px], px < 32 ? 0x00 : 0x55, `EQUAL fails on drawn half; sfail=ZERO clears (${px},${py})`);
    }
  }

  // colorMask gates color writes; stencil test gates content.
  gl.stencilMask(0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  gl.stencilFunc(gl.ALWAYS, 0xff, 0xff);
  rawDrawRect(gl, 0, 0, 32, 64);
  gl.stencilFunc(gl.EQUAL, 0xff, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
  gl.colorMask(true, true, true, false);
  gl.setColorTag(0);
  rawDrawRect(gl, 0, 0, 64, 64);
  for (let py = 0; py < 64; py += 1) {
    for (let px = 0; px < 64; px += 1) {
      assert.equal(gl.color[py * 64 + px], px < 32 ? 1 : 0, `color at (${px},${py}) respects stencil EQUAL and colorMask`);
    }
  }
  gl.setColorTag(9);
  gl.colorMask(false, false, false, false);
  gl.stencilFunc(gl.ALWAYS, 0, 0xff);
  rawDrawRect(gl, 0, 0, 64, 64);
  for (let i = 0; i < gl.color.length; i += 1) {
    assert.equal(gl.color[i], (i % 64) < 32 ? 1 : 0, 'colorMask(false) blocks color writes');
  }
});

test('software simulator honours stencilOpSeparate FRONT/BACK and cull face state', () => {
  const gl = createSoftwareGL();
  gl.enable(gl.STENCIL_TEST);
  gl.colorMask(false, false, false, false);
  gl.stencilMask(0xff);
  gl.stencilFunc(gl.ALWAYS, 0x5a, 0xff);
  gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INVERT);
  gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.REPLACE);
  // Front-facing CCW triangle on the left half: INVERT 0 -> 0xff.
  rawDrawTriangles(gl, [[[4, 4], [28, 4], [28, 28]]]);
  // Back-facing CW triangle on the right half: REPLACE 0 -> 0x5a.
  rawDrawTriangles(gl, [[[36, 4], [36, 28], [60, 28]]]);
  assert.equal(gl.stencil[8 * 64 + 20], 0xff, 'CCW triangle uses FRONT op INVERT');
  assert.equal(gl.stencil[8 * 64 + 38], 0x5a, 'CW triangle uses BACK op REPLACE');
  assert.equal(gl.stencil[24 * 64 + 40], 0x5a, 'CW triangle interior written by BACK op');

  // With CULL_FACE enabled, back-facing CW triangles are culled.
  gl.enable(gl.CULL_FACE);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.ZERO);
  gl.stencilFunc(gl.ALWAYS, 0, 0);
  rawDrawRect(gl, 0, 0, 64, 64);
  gl.stencilFunc(gl.ALWAYS, 0x5a, 0xff);
  gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INVERT);
  gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.REPLACE);
  rawDrawTriangles(gl, [[[36, 36], [36, 60], [60, 60]]]); // CW -> culled
  assert.equal(gl.stencil[52 * 64 + 40], 0, 'back-facing triangle culled when CULL_FACE enabled');
  rawDrawTriangles(gl, [[[4, 36], [28, 36], [28, 60]]]); // CCW -> front, INVERT
  assert.equal(gl.stencil[45 * 64 + 20], 0xff, 'front-facing triangle drawn with FRONT op under CULL_FACE');
  assert.equal(gl.stencil[45 * 64 + 10], 0, 'pixel outside front triangle stays untouched');
});

test('software simulator top-left rule keeps shared triangle edges watertight under INVERT', () => {
  const gl = createSoftwareGL();
  gl.enable(gl.STENCIL_TEST);
  gl.colorMask(false, false, false, false);
  gl.stencilMask(0xff);
  gl.stencilFunc(gl.ALWAYS, 0, 0);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
  // Square [0,4]x[0,4] split along the diagonal (0,0)-(4,4); pixel centers
  // (0.5,0.5), (1.5,1.5), ... lie exactly on the shared edge.
  rawDrawTriangles(gl, [
    [[0, 0], [4, 0], [4, 4]],
    [[0, 0], [4, 4], [0, 4]],
  ]);
  for (let py = 0; py < 4; py += 1) {
    for (let px = 0; px < 4; px += 1) {
      assert.equal(gl.stencil[py * 64 + px], 0xff, `shared-edge pixel (${px},${py}) covered exactly once`);
    }
  }
  assert.equal(gl.stencil[0 * 64 + 4], 0, 'pixel outside the square untouched');
  assert.equal(gl.stencil[4 * 64 + 0], 0, 'pixel outside the square untouched');
});
