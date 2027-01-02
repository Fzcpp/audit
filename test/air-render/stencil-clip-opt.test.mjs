import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-render/stencil-clip.mjs';

const BASELINE_COMMIT = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const BASELINE_TRACE_SHA256 = 'aa13ad37ac284f85476cb855107884ce130325cc020f8081129de7e1e518c697';
const BASELINE_STATES_SHA256 = 'a2ce18789948a90305814bb5ed88fa2f7855ed8a59dfc6cdc4fb787a655df700';

const GL_CONSTANTS = Object.freeze({
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  BLEND: 0x0be2,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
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
  FRONT: 0x0404,
  BACK: 0x0405,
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
});

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/air-render/stencil-clip.mjs`], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const url = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  return import(url);
}

function snapshotArg(value) {
  if (ArrayBuffer.isView(value)) return Array.from(value);
  if (Array.isArray(value)) return value.map(snapshotArg);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = snapshotArg(value[k]);
    return out;
  }
  return value;
}

function summarize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(summarize);
  if (ArrayBuffer.isView(value)) return Array.from(value);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = typeof value[key] === 'function' ? `[fn:${key}]` : summarize(value[key]);
  }
  return out;
}

function createSoftwareRecordingGl(options = {}) {
  const { frozenConstants = false, backReadable = true, ambientBackDistinct = true } = options;
  const W = 48;
  const H = 48;
  const stencil = new Uint8Array(W * H);
  const color = new Uint32Array(W * H);
  const enabled = new Set([GL_CONSTANTS.DEPTH_TEST, GL_CONSTANTS.BLEND]);
  const state = {
    front: {
      func: GL_CONSTANTS.LEQUAL,
      ref: 3,
      mask: 0xf3,
      writeMask: 0x5a,
      op: { sfail: GL_CONSTANTS.KEEP, dpfail: GL_CONSTANTS.INCR, dppass: GL_CONSTANTS.REPLACE },
    },
    back: {
      func: ambientBackDistinct ? GL_CONSTANTS.GREATER : GL_CONSTANTS.LEQUAL,
      ref: ambientBackDistinct ? 5 : 3,
      mask: ambientBackDistinct ? 0x3c : 0xf3,
      writeMask: ambientBackDistinct ? 0xa5 : 0x5a,
      op: ambientBackDistinct
        ? { sfail: GL_CONSTANTS.INVERT, dpfail: GL_CONSTANTS.ZERO, dppass: GL_CONSTANTS.KEEP }
        : { sfail: GL_CONSTANTS.KEEP, dpfail: GL_CONSTANTS.INCR, dppass: GL_CONSTANTS.REPLACE },
    },
    colorMask: [true, true, false, true],
    scissor: [2, 3, 40, 42],
  };
  const calls = [];
  const drawLog = [];
  let vertices = null;
  let tag = 0;

  function applyFace(face, fn) {
    if (face === GL_CONSTANTS.FRONT) fn(state.front);
    else if (face === GL_CONSTANTS.BACK) fn(state.back);
    else {
      fn(state.front);
      fn(state.back);
    }
  }

  function passFunc(func, ref, mask, val) {
    const s = val & mask;
    const r = ref & mask;
    switch (func) {
      case GL_CONSTANTS.NEVER: return false;
      case GL_CONSTANTS.LESS: return s < r;
      case GL_CONSTANTS.EQUAL: return s === r;
      case GL_CONSTANTS.LEQUAL: return s <= r;
      case GL_CONSTANTS.GREATER: return s > r;
      case GL_CONSTANTS.NOTEQUAL: return s !== r;
      case GL_CONSTANTS.GEQUAL: return s >= r;
      default: return true;
    }
  }

  function applyOp(op, old, ref) {
    switch (op) {
      case GL_CONSTANTS.ZERO: return 0;
      case GL_CONSTANTS.REPLACE: return ref & 0xff;
      case GL_CONSTANTS.INCR: return Math.min(0xff, old + 1);
      case GL_CONSTANTS.DECR: return Math.max(0, old - 1);
      case GL_CONSTANTS.INVERT: return (~old) & 0xff;
      default: return old;
    }
  }

  function edge(ax, ay, bx, by, px, py) {
    return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  }

  function topLeft(dx, dy) {
    return dy < 0 || (dy === 0 && dx < 0);
  }

  function raster(p0, p1, p2) {
    let a = p0;
    let b = p1;
    let c = p2;
    const area2 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (!Number.isFinite(area2) || area2 === 0) return;
    const front = area2 > 0;
    if (!front) {
      b = p2;
      c = p1;
    }
    const face = front ? state.front : state.back;
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x) - 0.5));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(a.x, b.x, c.x) - 0.5));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y) - 0.5));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(a.y, b.y, c.y) - 0.5));
    const edges = [
      [a.x, a.y, b.x, b.y, topLeft(b.x - a.x, b.y - a.y)],
      [b.x, b.y, c.x, c.y, topLeft(c.x - b.x, c.y - b.y)],
      [c.x, c.y, a.x, a.y, topLeft(a.x - c.x, a.y - c.y)],
    ];
    const stOn = enabled.has(GL_CONSTANTS.STENCIL_TEST);
    const scOn = enabled.has(GL_CONSTANTS.SCISSOR_TEST);
    const [sx, sy, sw, sh] = state.scissor;
    const anyColor = state.colorMask.some(Boolean);
    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        if (scOn && (px < sx || py < sy || px >= sx + sw || py >= sy + sh)) continue;
        const cx = px + 0.5;
        const cy = py + 0.5;
        let inside = true;
        for (const e of edges) {
          const v = edge(e[0], e[1], e[2], e[3], cx, cy);
          if (!(v > 0 || (v === 0 && e[4]))) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
        const idx = py * W + px;
        let ok = true;
        if (stOn) {
          const old = stencil[idx];
          ok = passFunc(face.func, face.ref, face.mask, old);
          const op = ok ? face.op.dppass : face.op.sfail;
          const next = applyOp(op, old, face.ref);
          stencil[idx] = (old & (~face.writeMask & 0xff)) | (next & face.writeMask & 0xff);
        }
        if (ok && anyColor) color[idx] = tag || 1;
      }
    }
  }

  function record(method, argsObj) {
    const args = [];
    for (let i = 0; i < argsObj.length; i += 1) args.push(snapshotArg(argsObj[i]));
    calls.push({ method, argc: argsObj.length, args });
  }

  const gl = {};
  if (frozenConstants) {
    const desc = {};
    for (const [k, v] of Object.entries(GL_CONSTANTS)) {
      desc[k] = { value: v, writable: false, configurable: false, enumerable: true };
    }
    Object.defineProperties(gl, desc);
  } else {
    Object.assign(gl, GL_CONSTANTS);
  }

  Object.assign(gl, {
    width: W,
    height: H,
    stencil,
    color,
    calls,
    drawLog,
    enable(...args) {
      record('enable', args);
      enabled.add(args[0]);
    },
    disable(...args) {
      record('disable', args);
      enabled.delete(args[0]);
    },
    isEnabled(...args) {
      record('isEnabled', args);
      return enabled.has(args[0]);
    },
    colorMask(...args) {
      record('colorMask', args);
      state.colorMask = [!!args[0], !!args[1], !!args[2], !!args[3]];
    },
    scissor(...args) {
      record('scissor', args);
      state.scissor = args.slice(0, 4).map(Number);
    },
    stencilMask(...args) {
      record('stencilMask', args);
      const m = args[0] & 0xff;
      state.front.writeMask = m;
      state.back.writeMask = m;
    },
    stencilMaskSeparate(...args) {
      record('stencilMaskSeparate', args);
      const [face, m] = args;
      applyFace(face, (f) => { f.writeMask = m & 0xff; });
    },
    stencilFunc(...args) {
      record('stencilFunc', args);
      const [func, ref, mask] = args;
      applyFace(GL_CONSTANTS.FRONT, (f) => {
        f.func = func;
        f.ref = ref & 0xff;
        f.mask = mask & 0xff;
      });
      state.back.func = func;
      state.back.ref = ref & 0xff;
      state.back.mask = mask & 0xff;
    },
    stencilFuncSeparate(...args) {
      record('stencilFuncSeparate', args);
      const [face, func, ref, mask] = args;
      applyFace(face, (f) => {
        f.func = func;
        f.ref = ref & 0xff;
        f.mask = mask & 0xff;
      });
    },
    stencilOp(...args) {
      record('stencilOp', args);
      const [sfail, dpfail, dppass] = args;
      applyFace(GL_CONSTANTS.FRONT, (f) => { f.op = { sfail, dpfail, dppass }; });
      state.back.op = { sfail, dpfail, dppass };
    },
    stencilOpSeparate(...args) {
      record('stencilOpSeparate', args);
      const [face, sfail, dpfail, dppass] = args;
      applyFace(face, (f) => { f.op = { sfail, dpfail, dppass }; });
    },
    getParameter(...args) {
      record('getParameter', args);
      switch (args[0]) {
        case GL_CONSTANTS.COLOR_WRITEMASK: return state.colorMask.slice();
        case GL_CONSTANTS.STENCIL_WRITEMASK: return state.front.writeMask;
        case GL_CONSTANTS.STENCIL_BACK_WRITEMASK: return state.back.writeMask;
        case GL_CONSTANTS.STENCIL_FUNC: return state.front.func;
        case GL_CONSTANTS.STENCIL_REF: return state.front.ref;
        case GL_CONSTANTS.STENCIL_VALUE_MASK: return state.front.mask;
        case GL_CONSTANTS.STENCIL_FAIL: return state.front.op.sfail;
        case GL_CONSTANTS.STENCIL_PASS_DEPTH_FAIL: return state.front.op.dpfail;
        case GL_CONSTANTS.STENCIL_PASS_DEPTH_PASS: return state.front.op.dppass;
        case GL_CONSTANTS.STENCIL_BACK_FUNC: return backReadable ? state.back.func : undefined;
        case GL_CONSTANTS.STENCIL_BACK_REF: return backReadable ? state.back.ref : undefined;
        case GL_CONSTANTS.STENCIL_BACK_VALUE_MASK: return backReadable ? state.back.mask : undefined;
        case GL_CONSTANTS.STENCIL_BACK_FAIL: return backReadable ? state.back.op.sfail : undefined;
        case GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_FAIL: return backReadable ? state.back.op.dpfail : undefined;
        case GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_PASS: return backReadable ? state.back.op.dppass : undefined;
        case GL_CONSTANTS.SCISSOR_BOX: return Int32Array.from(state.scissor);
        case GL_CONSTANTS.VIEWPORT: return new Int32Array([0, 0, W, H]);
        case GL_CONSTANTS.STENCIL_TEST: return enabled.has(GL_CONSTANTS.STENCIL_TEST);
        case GL_CONSTANTS.DEPTH_TEST: return enabled.has(GL_CONSTANTS.DEPTH_TEST);
        case GL_CONSTANTS.BLEND: return enabled.has(GL_CONSTANTS.BLEND);
        case GL_CONSTANTS.SCISSOR_TEST: return enabled.has(GL_CONSTANTS.SCISSOR_TEST);
        case GL_CONSTANTS.CULL_FACE: return enabled.has(GL_CONSTANTS.CULL_FACE);
        default: return undefined;
      }
    },
    drawArrays(mode, first, count) {
      record('drawArrays', [mode, first, count]);
      drawLog.push({
        mode,
        first,
        count,
        stencilBytes: createHash('sha256').update(stencil).digest('hex'),
        func: state.front.func,
        ref: state.front.ref,
        mask: state.front.mask,
      });
      if (!vertices || mode !== GL_CONSTANTS.TRIANGLES) return;
      for (let i = 0; i + 2 < count; i += 3) {
        const base = (first + i) * 2;
        raster(
          { x: vertices[base], y: vertices[base + 1] },
          { x: vertices[base + 2], y: vertices[base + 3] },
          { x: vertices[base + 4], y: vertices[base + 5] },
        );
      }
    },
    setVertices(v) { vertices = v; },
    setTag(t) { tag = t; },
    snapshotState() {
      return {
        enabled: Array.from(enabled).sort((a, b) => a - b),
        colorMask: state.colorMask.slice(),
        scissor: state.scissor.slice(),
        front: summarize(state.front),
        back: summarize(state.back),
        stencilHash: createHash('sha256').update(stencil).digest('hex'),
        colorHash: createHash('sha256').update(Buffer.from(color.buffer)).digest('hex'),
      };
    },
  });

  return gl;
}

const SHAPES = {
  rectOuter: { kind: 'rect', rect: [4, 4, 40, 40] },
  rectInner: { kind: 'rect', rect: [10, 10, 26, 26] },
  rectDisjoint: { kind: 'rect', rect: [30, 30, 30, 14] },
  roundedA: { kind: 'rect', rect: [6, 6, 36, 32], radii: [[8, 9], [4, 6], [10, 8], [5, 7]] },
  roundedB: { kind: 'inset', rect: [10, 12, 28, 26], radii: [[6, 6], [2, 2], [8, 5], [4, 4]] },
  circle: { kind: 'circle', cx: 24, cy: 24, rx: 15 },
  ellipse: { kind: 'ellipse', cx: 20, cy: 22, rx: 14, ry: 9 },
  polyNZ: { kind: 'polygon', fillRule: 'nonzero', points: [[6, 6], [42, 6], [42, 20], [22, 20], [22, 42], [6, 42]] },
  polyEO: { kind: 'polygon', fillRule: 'evenodd', points: [[8, 8], [40, 40], [40, 8], [8, 40]] },
};

function runFlow(mod, config) {
  const {
    label,
    glOpts = {},
    stackOpts = {},
    withHooks = true,
    mutableEnums = false,
  } = config;
  const gl = createSoftwareRecordingGl(glOpts);
  const trace = [];
  const steps = [];
  const options = { ...stackOpts };
  options.drawGeometry = (vertices, mode) => {
    trace.push({ hook: 'drawGeometry', len: vertices.length, mode, data: Array.from(vertices) });
    gl.setVertices(vertices);
    gl.drawArrays(mode, 0, vertices.length / 2);
  };
  if (withHooks) {
    options.clearStencilBit = (info) => {
      trace.push({ hook: 'clearStencilBit', level: info.level, bit: info.bit, bounds: info.bounds.slice(), phase: info.phase });
      const [x0, y0, w0, h0] = info.bounds;
      info.bounds[0] = -777;
      const x1 = x0 + w0;
      const y1 = y0 + h0;
      gl.stencilMask(info.bit);
      gl.stencilFunc(gl.ALWAYS, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.ZERO);
      gl.setVertices(new Float32Array([x0, y0, x1, y0, x1, y1, x0, y0, x1, y1, x0, y1]));
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };
    options.setClipScissor = (bounds) => {
      trace.push({ hook: 'setClipScissor', bounds: bounds.slice() });
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(bounds[0], bounds[1], bounds[2], bounds[3]);
      bounds[0] = -333;
    };
  }
  const stack = mod.createStencilClipStack(gl, options);

  function invoke(labelText, fn) {
    const before = gl.calls.length;
    const traceBefore = trace.length;
    let entry;
    try {
      const result = fn();
      entry = { label: labelText, ok: true, result: summarize(result) };
    } catch (err) {
      entry = { label: labelText, ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
    }
    entry.glCalls = gl.calls.slice(before);
    entry.trace = trace.slice(traceBefore);
    entry.state = summarize(stack.getState());
    entry.activeMask = stack.getActiveMask();
    entry.glState = gl.snapshotState();
    steps.push(entry);
  }

  invoke('initial', () => stack.getState());
  invoke('prepare empty stack', () => {
    const d = stack.prepareForContentDraw();
    const summary = summarize(d);
    d.restore();
    return summary;
  });

  invoke('push outer rect', () => stack.push(SHAPES.rectOuter));
  invoke('content draw under 1', () => {
    const d = stack.prepareForContentDraw();
    gl.setTag(11);
    gl.setVertices(new Float32Array([0, 0, 48, 0, 48, 48, 0, 0, 48, 48, 0, 48]));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('push rounded intersecting', () => stack.push(SHAPES.roundedA));
  invoke('push inner circle', () => stack.push(SHAPES.circle));
  invoke('content draw under 3 intersecting', () => {
    const d = stack.prepareForContentDraw();
    gl.setTag(12);
    gl.setVertices(new Float32Array([0, 0, 48, 0, 48, 48, 0, 0, 48, 48, 0, 48]));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('push disjoint clip', () => stack.push(SHAPES.rectDisjoint));
  invoke('prepare under disjoint intersection (stencil still active mask)', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pushEmpty explicit zero width', () => stack.pushEmpty([4, 4, 0, 10]));
  invoke('prepare under empty -> NEVER', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pushEmpty default bounds nested', () => stack.pushEmpty());
  invoke('prepare under double empty', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pop inner empty', () => stack.pop());
  invoke('pop first empty still NEVER via next', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pop first empty', () => stack.pop());
  invoke('pop disjoint back to intersection', () => stack.pop());
  invoke('pop circle', () => stack.pop());
  invoke('pop rounded', () => stack.pop());
  invoke('drawClipped nested under outer', () => stack.drawClipped(SHAPES.roundedB, (d) => {
    gl.setTag(21);
    gl.setVertices(new Float32Array([0, 0, 48, 0, 48, 48, 0, 0, 48, 48, 0, 48]));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return { mode: d.mode, ref: d.ref, bits: d.bits.slice() };
  }));
  invoke('withClip nested array inside outer', () => stack.withClip([SHAPES.polyNZ, SHAPES.ellipse], (d) => {
    gl.setTag(31);
    gl.setVertices(new Float32Array([0, 0, 48, 0, 48, 48, 0, 0, 48, 48, 0, 48]));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return { mode: d.mode, bits: d.bits.slice() };
  }));
  invoke('withClip throwing callback unwinds', () => stack.withClip([SHAPES.roundedB, SHAPES.polyEO], () => {
    throw new Error('intentional withClip failure');
  }));
  invoke('pop last outer', () => stack.pop());
  invoke('drawClipped fresh rounded', () => stack.drawClipped(SHAPES.roundedA, (d) => {
    gl.setTag(41);
    gl.setVertices(new Float32Array([0, 0, 48, 0, 48, 48, 0, 0, 48, 48, 0, 48]));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return { mode: d.mode, ref: d.ref };
  }));
  invoke('drawClipped throwing content restores', () => stack.drawClipped(SHAPES.polyEO, () => {
    throw new Error('intentional drawClipped failure');
  }));
  invoke('pushEmpty then drawClipped nested then pop', () => {
    stack.pushEmpty([1, 1, 0, 0]);
    const r = stack.drawClipped(SHAPES.roundedB, (d) => ({ mode: d.mode, empty: d.empty }));
    stack.pop();
    return r;
  });
  invoke('overflow push sequence', () => {
    const out = [];
    for (let i = 0; i < 10; i += 1) {
      out.push(stack.push({ kind: 'rect', rect: [2 + i, 2 + i, 44 - i * 2, 44 - i * 2] }));
    }
    return out.map((o) => ({ mode: o.mode, depth: o.depth, level: o.level, bit: o.bit, activeMask: o.activeMask }));
  });
  invoke('prepare during overflow', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pushEmpty on overflow', () => stack.pushEmpty([3, 3, 0, 5]));
  invoke('pop all overflow and frames', () => {
    const modes = [];
    while (stack.getState().depth > 0) modes.push(stack.pop().mode);
    return modes;
  });
  invoke('pop underflow', () => stack.pop());
  invoke('invalid shape leaves stack and GL untouched', () => stack.push({ kind: 'rect', rect: [0, 0, -3, 10] }));
  invoke('returned bounds mutation isolation', () => {
    const p = stack.push(SHAPES.rectInner);
    p.bounds[0] = 9999;
    const s = stack.getState();
    s.frames[0].bounds[1] = 8888;
    s.bits.push(999);
    const d = stack.prepareForContentDraw();
    d.bits.length = 0;
    d.restore();
    stack.pop();
    return { after: stack.getState(), fresh: stack.push(SHAPES.rectInner) };
  });
  invoke('cleanup mutation push', () => stack.pop());

  if (mutableEnums) {
    for (let round = 0; round < 3; round += 1) {
      invoke(`mutable enum round ${round}`, () => {
        gl.ALWAYS = GL_CONSTANTS.ALWAYS + 0x1000 * (round + 1);
        gl.EQUAL = GL_CONSTANTS.EQUAL + 0x1000 * (round + 1);
        gl.KEEP = GL_CONSTANTS.KEEP + 0x1000 * (round + 1);
        gl.ZERO = GL_CONSTANTS.ZERO + 0x1000 * (round + 1);
        gl.INVERT = GL_CONSTANTS.INVERT + 0x1000 * (round + 1);
        stack.push(SHAPES.rectInner);
        const d = stack.prepareForContentDraw();
        const f = d.stencilFunc;
        d.restore();
        stack.pop();
        return { f };
      });
    }
  }

  return { label, trace, steps, calls: gl.calls, finalState: gl.snapshotState() };
}

function sha256Of(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fullScenarioDigest(mod) {
  const configs = [
    { label: 'hooks + back distinct + mutable constants', glOpts: { backReadable: true, ambientBackDistinct: true }, withHooks: true },
    { label: 'no hooks default bbox quad + frozen constants', glOpts: { frozenConstants: true, backReadable: true, ambientBackDistinct: false }, withHooks: false },
    { label: 'hooks + back unreadable', glOpts: { backReadable: false, ambientBackDistinct: true }, withHooks: true },
    { label: 'maxDepth=3 overflow + hooks', glOpts: {}, stackOpts: { maxDepth: 3 }, withHooks: true },
    { label: 'overflow throw mode', glOpts: {}, stackOpts: { maxDepth: 2, overflowMode: 'throw' }, withHooks: false },
    { label: 'mutable enum values per frame', glOpts: { frozenConstants: false }, withHooks: false, mutableEnums: true },
  ];
  return configs.map((c) => runFlow(mod, c));
}

let baselinePromise = null;
function getBaseline() {
  if (!baselinePromise) baselinePromise = loadBaselineModule();
  return baselinePromise;
}

test('M993 export surface and pure browser ESM hygiene unchanged', async () => {
  const baseline = await getBaseline();
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baseline).sort());
  const raw = readFileSync(new URL('../../src/air-render/stencil-clip.mjs', import.meta.url), 'utf8');
  assert.equal(raw.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(raw), false);
});

test('M993 multi-level nested clips match pinned-sha baseline GL trace and stack state (deepStrictEqual + fixed sha256)', async () => {
  const baseline = await getBaseline();
  const baseRuns = fullScenarioDigest(baseline);
  const currRuns = fullScenarioDigest(currentMod);
  assert.equal(sha256Of(baseRuns.map((r) => r.calls)), BASELINE_TRACE_SHA256);
  assert.equal(sha256Of(baseRuns.map((r) => r.steps)), BASELINE_STATES_SHA256);
  assert.deepEqual(currRuns, baseRuns);
  assert.equal(sha256Of(currRuns.map((r) => r.calls)), BASELINE_TRACE_SHA256);
  assert.equal(sha256Of(currRuns.map((r) => r.steps)), BASELINE_STATES_SHA256);
});

test('M993 descriptor restore() snapshots never alias pooled entry/pop snapshots', async () => {
  const baseline = await getBaseline();
  for (const mod of [baseline, currentMod]) {
    const gl = createSoftwareRecordingGl({ backReadable: true, ambientBackDistinct: true });
    const stack = mod.createStencilClipStack(gl, {
      drawGeometry(vertices, mode) {
        gl.setVertices(vertices);
        gl.drawArrays(mode, 0, vertices.length / 2);
      },
    });
    gl.colorMask(false, true, false, true);
    gl.stencilMask(0x2a);
    const beforeAmbient = gl.snapshotState();
    const dOuter = stack.prepareForContentDraw();
    stack.push(SHAPES.roundedA);
    stack.pushEmpty([2, 2, 0, 4]);
    const dEmpty = stack.prepareForContentDraw();
    stack.push(SHAPES.circle);
    const dInner = stack.prepareForContentDraw();
    stack.pop();
    stack.pop();
    stack.pop();
    dInner.restore();
    dEmpty.restore();
    dOuter.restore();
    assert.deepEqual(gl.snapshotState(), beforeAmbient);
  }
});

test('M993 pixel coverage intersection, disjoint and rounded clip hit tests match analytic/baseline bytes', async () => {
  const baseline = await getBaseline();
  for (const mod of [baseline, currentMod]) {
    const gl = createSoftwareRecordingGl({ backReadable: true });
    const stack = mod.createStencilClipStack(gl, {
      drawGeometry(vertices, mode) {
        gl.setVertices(vertices);
        gl.drawArrays(mode, 0, vertices.length / 2);
      },
    });
    stack.push({ kind: 'rect', rect: [8, 8, 32, 32] });
    stack.push({ kind: 'rect', rect: [4, 4, 20, 20] });
    const d = stack.prepareForContentDraw();
    gl.setTag(77);
    gl.setVertices(new Float32Array([0, 0, 48, 0, 48, 48, 0, 0, 48, 48, 0, 48]));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    d.restore();
    let painted = 0;
    for (let py = 0; py < 48; py += 1) {
      for (let px = 0; px < 48; px += 1) {
        const x = px + 0.5;
        const y = py + 0.5;
        const expected = x >= 8 && x <= 24 && y >= 8 && y <= 24;
        if (expected) {
          assert.equal(gl.color[py * 48 + px], 77, `inside intersection at ${px},${py}`);
          painted += 1;
        } else if (x < 7 || x > 25 || y < 7 || y > 25) {
          assert.equal(gl.color[py * 48 + px], 0, `outside intersection at ${px},${py}`);
        }
      }
    }
    assert.ok(painted > 150, `expected non-trivial intersection area, got ${painted}`);
    stack.pop();
    stack.pop();
  }
});

// ---------------------------------------------------------------------------
// M1073: arity-specific call helpers, withClip/drawClipped allocation cuts
// ---------------------------------------------------------------------------

const M1073_HEAD_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';

async function loadM1073Baseline() {
  const source = execFileSync('git', ['show', `${M1073_HEAD_SHA}:src/air-render/stencil-clip.mjs`], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const mirrorDir = fileURLToPath(new URL('../../out/m1073-baseline-mirror/', import.meta.url));
  mkdirSync(mirrorDir, { recursive: true });
  const mirrorPath = `${mirrorDir}stencil-clip-${M1073_HEAD_SHA}.mjs`;
  writeFileSync(mirrorPath, source, 'utf8');
  try {
    return await import(pathToFileURL(mirrorPath).href);
  } finally {
    rmSync(mirrorPath, { force: true });
  }
}

function createM1073TraceGl(options = {}) {
  const {
    frozenConstants = false,
    backReadable = true,
    noIsEnabled = false,
    omitSeparate = false,
  } = options;
  const enabled = new Set([GL_CONSTANTS.DEPTH_TEST, GL_CONSTANTS.BLEND]);
  const numeric = new Map([
    [GL_CONSTANTS.STENCIL_FUNC, GL_CONSTANTS.LEQUAL],
    [GL_CONSTANTS.STENCIL_REF, 3],
    [GL_CONSTANTS.STENCIL_VALUE_MASK, 0xf3],
    [GL_CONSTANTS.STENCIL_FAIL, GL_CONSTANTS.KEEP],
    [GL_CONSTANTS.STENCIL_PASS_DEPTH_FAIL, GL_CONSTANTS.INCR],
    [GL_CONSTANTS.STENCIL_PASS_DEPTH_PASS, GL_CONSTANTS.REPLACE],
    [GL_CONSTANTS.STENCIL_WRITEMASK, 0x5a],
  ]);
  const backNumeric = new Map([
    [GL_CONSTANTS.STENCIL_BACK_FUNC, GL_CONSTANTS.GREATER],
    [GL_CONSTANTS.STENCIL_BACK_REF, 5],
    [GL_CONSTANTS.STENCIL_BACK_VALUE_MASK, 0x3c],
    [GL_CONSTANTS.STENCIL_BACK_FAIL, GL_CONSTANTS.INVERT],
    [GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_FAIL, GL_CONSTANTS.ZERO],
    [GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_PASS, GL_CONSTANTS.DECR],
    [GL_CONSTANTS.STENCIL_BACK_WRITEMASK, 0xa5],
  ]);
  const colorMask = [true, false, true, true];
  const scissorBox = [2, 4, 64, 96];
  const calls = [];

  const record = (method, args) => {
    calls.push({ method, argc: args.length, args: Array.from(args, snapshotArg) });
  };

  const gl = {};
  if (frozenConstants) {
    const desc = {};
    for (const [k, v] of Object.entries(GL_CONSTANTS)) {
      desc[k] = { value: v, writable: false, configurable: false, enumerable: true };
    }
    Object.defineProperties(gl, desc);
  } else {
    Object.assign(gl, GL_CONSTANTS);
  }

  const methods = {
    enable(cap) { record('enable', arguments); enabled.add(cap); },
    disable(cap) { record('disable', arguments); enabled.delete(cap); },
    colorMask() { record('colorMask', arguments); for (let i = 0; i < 4; i += 1) colorMask[i] = !!arguments[i]; },
    scissor() { record('scissor', arguments); for (let i = 0; i < 4; i += 1) scissorBox[i] = arguments[i]; },
    stencilMask(m) {
      record('stencilMask', arguments);
      numeric.set(GL_CONSTANTS.STENCIL_WRITEMASK, m);
      backNumeric.set(GL_CONSTANTS.STENCIL_BACK_WRITEMASK, m);
    },
    stencilFunc(f, r, m) {
      record('stencilFunc', arguments);
      numeric.set(GL_CONSTANTS.STENCIL_FUNC, f);
      numeric.set(GL_CONSTANTS.STENCIL_REF, r);
      numeric.set(GL_CONSTANTS.STENCIL_VALUE_MASK, m);
    },
    stencilOp(a, b, c) {
      record('stencilOp', arguments);
      numeric.set(GL_CONSTANTS.STENCIL_FAIL, a);
      numeric.set(GL_CONSTANTS.STENCIL_PASS_DEPTH_FAIL, b);
      numeric.set(GL_CONSTANTS.STENCIL_PASS_DEPTH_PASS, c);
    },
    getParameter(pname) {
      record('getParameter', arguments);
      if (pname === GL_CONSTANTS.COLOR_WRITEMASK) return colorMask.slice();
      if (pname === GL_CONSTANTS.SCISSOR_BOX) return Int32Array.from(scissorBox);
      if (numeric.has(pname)) return numeric.get(pname);
      if (backReadable && backNumeric.has(pname)) return backNumeric.get(pname);
      return undefined;
    },
    drawArrays() { record('drawArrays', arguments); },
  };
  if (!noIsEnabled) {
    methods.isEnabled = function isEnabled(cap) { record('isEnabled', arguments); return enabled.has(cap); };
  }
  if (!omitSeparate) {
    methods.stencilMaskSeparate = function stencilMaskSeparate(face, m) {
      record('stencilMaskSeparate', arguments);
      if (face === GL_CONSTANTS.BACK) backNumeric.set(GL_CONSTANTS.STENCIL_BACK_WRITEMASK, m);
      else {
        numeric.set(GL_CONSTANTS.STENCIL_WRITEMASK, m);
        if (face !== GL_CONSTANTS.FRONT) backNumeric.set(GL_CONSTANTS.STENCIL_BACK_WRITEMASK, m);
      }
    };
    methods.stencilFuncSeparate = function stencilFuncSeparate(face, f, r, m) {
      record('stencilFuncSeparate', arguments);
      const target = face === GL_CONSTANTS.BACK ? backNumeric : numeric;
      target.set(face === GL_CONSTANTS.BACK ? GL_CONSTANTS.STENCIL_BACK_FUNC : GL_CONSTANTS.STENCIL_FUNC, f);
      target.set(face === GL_CONSTANTS.BACK ? GL_CONSTANTS.STENCIL_BACK_REF : GL_CONSTANTS.STENCIL_REF, r);
      target.set(face === GL_CONSTANTS.BACK ? GL_CONSTANTS.STENCIL_BACK_VALUE_MASK : GL_CONSTANTS.STENCIL_VALUE_MASK, m);
    };
    methods.stencilOpSeparate = function stencilOpSeparate(face, a, b, c) {
      record('stencilOpSeparate', arguments);
      const target = face === GL_CONSTANTS.BACK ? backNumeric : numeric;
      target.set(face === GL_CONSTANTS.BACK ? GL_CONSTANTS.STENCIL_BACK_FAIL : GL_CONSTANTS.STENCIL_FAIL, a);
      target.set(face === GL_CONSTANTS.BACK ? GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_FAIL : GL_CONSTANTS.STENCIL_PASS_DEPTH_FAIL, b);
      target.set(face === GL_CONSTANTS.BACK ? GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_PASS : GL_CONSTANTS.STENCIL_PASS_DEPTH_PASS, c);
    };
  }
  Object.assign(gl, methods);

  return {
    gl,
    calls,
    snapshot() {
      const numObj = {};
      for (const [k, v] of numeric) numObj[k] = v;
      const backObj = {};
      for (const [k, v] of backNumeric) backObj[k] = v;
      return {
        enabled: Array.from(enabled).sort((a, b) => a - b),
        numeric: numObj,
        back: backObj,
        colorMask: colorMask.slice(),
        scissor: scissorBox.slice(),
      };
    },
  };
}

function runM1073Flow(mod, config) {
  const { glOpts = {}, stackOpts = {}, mode = 'standard', mutableEnums = false, swapMethods = false } = config;
  const traceGl = createM1073TraceGl(glOpts);
  const target = traceGl.gl;
  let gl = target;
  const enumReads = [];
  if (mode === 'proxy-enum-reads') {
    gl = new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(GL_CONSTANTS, prop)) {
          enumReads.push(prop);
        }
        return Reflect.get(t, prop, receiver);
      },
    });
  }

  const hooks = [];
  const draws = [];
  const options = { ...stackOpts };
  options.drawGeometry = (vertices, m) => {
    const copy = Array.from(vertices);
    draws.push({ len: copy.length, m, data: copy });
    if (config.throwInDraw) throw new Error('m1073-geom-throw');
  };
  if (mode === 'hooks') {
    options.clearStencilBit = (info) => {
      hooks.push({ phase: info.phase, level: info.level, bit: info.bit, bounds: Array.from(info.bounds) });
      info.bounds[0] = -555;
      gl.stencilMask(info.bit);
    };
    options.setClipScissor = (b) => {
      hooks.push({ scissor: Array.from(b) });
      gl.scissor(b[0], b[1], b[2], b[3]);
      b[2] = -999;
    };
  }

  const stack = mod.createStencilClipStack(gl, options);
  const steps = [];
  const invoke = (label, fn) => {
    const before = traceGl.calls.length;
    const hookBefore = hooks.length;
    const drawBefore = draws.length;
    let step;
    try {
      step = { label, ok: true, result: summarize(fn()) };
    } catch (err) {
      step = { label, ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
    }
    step.calls = traceGl.calls.slice(before);
    step.hooks = hooks.slice(hookBefore);
    step.draws = draws.slice(drawBefore);
    step.state = summarize(stack.getState());
    step.activeMask = stack.getActiveMask();
    step.glState = traceGl.snapshot();
    steps.push(step);
  };

  const rA = { kind: 'rect', rect: [8, 10, 30, 24] };
  const rRounded = { kind: 'rect', rect: [4, 6, 48, 36], radii: [[6, 6], [4, 4], [8, 8], [3, 3]] };
  const cShape = { kind: 'circle', cx: 24, cy: 24, rx: 11 };
  const pPoly = { kind: 'polygon', fillRule: 'nonzero', points: [[4, 4], [36, 4], [36, 16], [18, 16], [18, 36], [4, 36]] };

  invoke('initial getState', () => stack.getState());
  invoke('prepare on empty', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('push rA', () => stack.push(rA));
  invoke('push rounded', () => stack.push(rRounded));
  invoke('prepare nested 2', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pushEmpty nested', () => stack.pushEmpty([2, 2, 0, 5]));
  invoke('prepare under empty', () => {
    const d = stack.prepareForContentDraw();
    const s = summarize(d);
    d.restore();
    return s;
  });
  invoke('pop empty', () => stack.pop());
  invoke('pop rounded', () => stack.pop());

  invoke('withClip single fresh', () => stack.withClip(cShape, (d) => ({ mode: d.mode, ref: d.ref, bits: d.bits.slice() })));
  invoke('withClip array 3 shapes', () => stack.withClip([rA, pPoly, cShape], (d) => ({ mode: d.mode, bits: d.bits.slice() })));
  invoke('withClip overflow descriptor maxDepth', () => stack.withClip([rA, cShape, rRounded, pPoly], (d) => ({ mode: d.mode, overflow: d.overflow, depth: d.depth })));
  invoke('withClip callback throw unwinds', () => stack.withClip([rA, cShape], () => { throw new Error('m1073-withClip-throw'); }));
  invoke('pop outer rA', () => stack.pop());

  invoke('drawClipped fresh 1', () => stack.drawClipped(rA, (d) => ({ ref: d.ref, bits: d.bits.slice() })));
  invoke('drawClipped fresh 2 reuses frame slot', () => stack.drawClipped(cShape, (d) => {
    const st = stack.getState();
    return { ref: d.ref, depth: st.depth, bits: st.bits.slice(), frame0: st.frames[0].bounds.slice() };
  }));
  invoke('drawClipped nested under push', () => {
    stack.push(rA);
    try {
      return stack.drawClipped(cShape, (d) => ({ ref: d.ref }));
    } finally {
      stack.pop();
    }
  });
  invoke('drawClipped content throws cleans stack', () => stack.drawClipped(rRounded, () => { throw new Error('m1073-draw-throw'); }));
  invoke('pop underflow after cleanups', () => stack.pop());

  if (config.throwInDraw) {
    invoke('drawClipped geometry throws restores', () => stack.drawClipped(rA, () => 'never'));
    invoke('withClip geometry throws unwinds', () => stack.withClip([rA, cShape], () => 'never'));
  }

  if (swapMethods) {
    invoke('non-callable scissor and replaced enable', () => {
      target.scissor = 12345;
      target.enable = function customEnable(cap) {
        traceGl.calls.push({ method: 'customEnable', argc: arguments.length, args: [cap] });
      };
      const p = stack.push(rA);
      stack.pop();
      return { mode: p.mode };
    });
  }

  if (mutableEnums) {
    for (let round = 0; round < 3; round += 1) {
      invoke(`mutable enum round ${round}`, () => {
        const off = 0x8000 + round * 0x100;
        target.ALWAYS = GL_CONSTANTS.ALWAYS + off;
        target.EQUAL = GL_CONSTANTS.EQUAL + off;
        target.KEEP = GL_CONSTANTS.KEEP + off;
        target.ZERO = GL_CONSTANTS.ZERO + off;
        target.INVERT = GL_CONSTANTS.INVERT + off;
        target.TRIANGLES = GL_CONSTANTS.TRIANGLES + off;
        const p = stack.push(rA);
        const d = stack.prepareForContentDraw();
        const out = { pFunc: p.mode, dFunc: d.stencilFunc, op: d.stencilOp.slice() };
        d.restore();
        stack.pop();
        return out;
      });
    }
  }

  return {
    steps,
    hooks,
    draws,
    calls: traceGl.calls,
    enumReads,
    apiShape: {
      moduleExports: Object.keys(mod).sort(),
      stackKeys: Object.keys(stack).sort(),
      lengths: Object.fromEntries(Object.entries(stack).map(([k, v]) => [k, v.length])),
      exportLengths: Object.fromEntries(Object.entries(mod).filter(([, v]) => typeof v === 'function').map(([k, v]) => [k, v.length])),
    },
  };
}

test('M1073 public export names, fn.length and stack API arities match fixed HEAD baseline', async () => {
  const baseline = await loadM1073Baseline();
  const a = runM1073Flow(baseline, {});
  const b = runM1073Flow(currentMod, {});
  assert.deepEqual(b.apiShape, a.apiShape);
});

test('M1073 differential GL trace, hooks, draws and returns match HEAD baseline across hot-path modes', async () => {
  const baseline = await loadM1073Baseline();
  const configs = [
    ['frozen default bbox quad path', { glOpts: { frozenConstants: true, backReadable: true }, stackOpts: { maxDepth: 3 } }],
    ['hooks with bounds-mutating clearStencilBit and setClipScissor', { mode: 'hooks', glOpts: { frozenConstants: false, backReadable: true }, stackOpts: { maxDepth: 2 } }],
    ['minimal mock no isEnabled, no separate, back unreadable, mutable enums', {
      glOpts: { frozenConstants: false, backReadable: false, noIsEnabled: true, omitSeparate: true },
      mutableEnums: true,
    }],
    ['Proxy counting enum get traps + swapMethods dynamic lookup', {
      mode: 'proxy-enum-reads',
      glOpts: { frozenConstants: false, backReadable: true },
      swapMethods: true,
    }],
    ['overflow throw mode', { stackOpts: { maxDepth: 2, overflowMode: 'throw' }, glOpts: { frozenConstants: true } }],
    ['throwing drawGeometry unwinds push, withClip and drawClipped', {
      mode: 'hooks',
      throwInDraw: true,
      glOpts: { frozenConstants: true, backReadable: true },
    }],
  ];
  for (const [label, cfg] of configs) {
    const base = runM1073Flow(baseline, cfg);
    const curr = runM1073Flow(currentMod, cfg);
    assert.deepEqual(curr.steps, base.steps, `${label}: step results and GL calls must match`);
    assert.deepEqual(curr.calls, base.calls, `${label}: full GL call log must match`);
    assert.deepEqual(curr.hooks, base.hooks, `${label}: hook invocations must match`);
    assert.deepEqual(curr.draws, base.draws, `${label}: drawGeometry payloads must match`);
  }
});

test('M1073 non-function optional GL methods and Proxy method lookups stay per-call dynamic', async () => {
  const baseline = await loadM1073Baseline();
  for (const mod of [baseline, currentMod]) {
    const { gl, calls } = createM1073TraceGl({ frozenConstants: false, backReadable: true });
    gl.scissor = null;
    gl.stencilFuncSeparate = 42;
    gl.stencilOpSeparate = undefined;
    const stack = mod.createStencilClipStack(gl, { drawGeometry: () => {} });
    stack.push({ kind: 'rect', rect: [5, 5, 20, 20] });
    const d = stack.prepareForContentDraw();
    d.restore();
    stack.pop();
    assert.equal(stack.getState().depth, 0);
    assert.ok(calls.some((c) => c.method === 'stencilMask'), 'core stencil calls still emitted');
  }
  const base = runM1073Flow(baseline, { glOpts: { backReadable: true, omitSeparate: true }, swapMethods: true });
  const curr = runM1073Flow(currentMod, { glOpts: { backReadable: true, omitSeparate: true }, swapMethods: true });
  assert.deepEqual(curr.steps, base.steps);
});
