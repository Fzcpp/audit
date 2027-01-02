import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-canvas-host/texture-presenter.mjs';
import { createFakeHostCanvas } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const SRC_DIR = join(ROOT, 'src/air-canvas-host');

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', 'audit-tower-base:src/air-canvas-host/texture-presenter.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  // Rewrite relative import specifiers so the temp copy resolves the same
  // sibling modules as the worktree source.
  const rewritten = source.replace(/(from\s+['"])(\.\.?\/[^'"]+)(['"])/g, (match, pre, spec, post) => {
    const target = resolve(SRC_DIR, spec);
    return `${pre}${pathToFileURL(target).href}${post}`;
  });
  const dir = mkdtempSync(join(tmpdir(), 'texture-presenter-baseline-'));
  const file = join(dir, 'texture-presenter-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  try {
    return {
      mod: await import(pathToFileURL(file).href),
      cleanup() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

const C = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  MAX_TEXTURE_SIZE: 0x0d33,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  TRIANGLE_STRIP: 0x0005,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ARRAY_BUFFER_BINDING: 0x8894,
  VIEWPORT: 0x0ba2,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  ONE: 1,
  ZERO: 0,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  SCISSOR_BOX: 0x0c10,
});

const GL_METHODS = [
  'getParameter', 'isEnabled', 'getError', 'enable', 'disable', 'activeTexture', 'bindTexture',
  'createTexture', 'deleteTexture', 'texStorage2D', 'texSubImage2D', 'texParameteri', 'pixelStorei',
  'createShader', 'shaderSource', 'compileShader', 'getShaderParameter', 'getShaderInfoLog',
  'deleteShader', 'createProgram', 'attachShader', 'detachShader', 'linkProgram',
  'getProgramParameter', 'getProgramInfoLog', 'deleteProgram', 'useProgram', 'getUniformLocation',
  'uniform1i', 'uniform1f', 'uniform4f', 'createBuffer', 'deleteBuffer', 'bindBuffer', 'bufferData',
  'createVertexArray', 'deleteVertexArray', 'bindVertexArray', 'enableVertexAttribArray',
  'vertexAttribPointer', 'viewport', 'scissor', 'blendFunc', 'blendFuncSeparate', 'blendEquation',
  'blendEquationSeparate', 'drawArrays',
];

function createRecordingGl(opts = {}) {
  const state = {
    currentProgram: null,
    boundVao: null,
    arrayBuffer: null,
    activeUnit: 3,
    texturesByUnit: new Map([[3, { tag: 'caller-unit3-tex' }]]),
    viewport: [10, 20, 640, 480],
    scissorBox: [1, 2, 30, 40],
    enabled: new Set([C.DEPTH_TEST, C.CULL_FACE]),
    blendFunc: [C.SRC_ALPHA, C.ONE_MINUS_SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA],
    blendEq: [C.FUNC_ADD, C.FUNC_ADD],
    unpack: new Map([
      [C.UNPACK_ALIGNMENT, 4],
      [C.UNPACK_FLIP_Y_WEBGL, false],
      [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
      [C.UNPACK_SKIP_PIXELS, 0],
      [C.UNPACK_SKIP_ROWS, 0],
    ]),
  };
  const callerTexture = state.texturesByUnit.get(3);
  const resourceSet = new WeakSet([callerTexture]);
  const calls = [];
  const ids = new WeakMap();
  let nextId = 1;
  let nextObjectId = 1;

  function norm(value) {
    if (value === null) return null;
    const t = typeof value;
    if (t === 'undefined') return { __undefined: true };
    if (t === 'number' || t === 'string' || t === 'boolean') return value;
    if (t === 'bigint') return `${String(value)}n`;
    if (t !== 'object' && t !== 'function') return String(value);
    if (Array.isArray(value)) return value.map(norm);
    if (ArrayBuffer.isView(value)) return { view: value.constructor.name, values: Array.from(value, norm) };
    let id = ids.get(value);
    if (id === undefined) {
      id = nextId;
      nextId += 1;
      ids.set(value, id);
    }
    return { ref: id, kind: t === 'function' ? 'function' : (resourceSet.has(value) ? 'resource' : 'object') };
  }

  function describe(value, seen = new WeakSet()) {
    if (value === null) return null;
    const t = typeof value;
    if (t === 'undefined') return { __undefined: true };
    if (t === 'number' || t === 'string' || t === 'boolean') return value;
    if (t !== 'object' && t !== 'function') return String(value);
    if (t === 'function' || resourceSet.has(value)) return norm(value);
    if (Array.isArray(value)) return value.map((v) => describe(v, seen));
    if (ArrayBuffer.isView(value)) return { view: value.constructor.name, values: Array.from(value, norm) };
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = describe(value[key], seen);
    return out;
  }

  function markResource(value) {
    if (value && (typeof value === 'object' || typeof value === 'function')) resourceSet.add(value);
    return value;
  }

  function currentTexture() {
    return state.texturesByUnit.get(state.activeUnit) || null;
  }

  function uniformLoc(program, name) {
    if (!program.uniforms) program.uniforms = new Map();
    if (!program.uniforms.has(name)) program.uniforms.set(name, { program: program.id, name });
    return program.uniforms.get(name);
  }

  const raw = {
    getParameter(pname) {
      switch (pname) {
        case C.ACTIVE_TEXTURE: return C.TEXTURE0 + state.activeUnit;
        case C.TEXTURE_BINDING_2D: return currentTexture();
        case C.CURRENT_PROGRAM: return state.currentProgram;
        case C.VERTEX_ARRAY_BINDING: return state.boundVao;
        case C.ARRAY_BUFFER_BINDING: return state.arrayBuffer;
        case C.VIEWPORT: return state.viewport.slice();
        case C.SCISSOR_BOX: return state.scissorBox.slice();
        case C.BLEND_SRC_RGB: return state.blendFunc[0];
        case C.BLEND_DST_RGB: return state.blendFunc[1];
        case C.BLEND_SRC_ALPHA: return state.blendFunc[2];
        case C.BLEND_DST_ALPHA: return state.blendFunc[3];
        case C.BLEND_EQUATION_RGB: return state.blendEq[0];
        case C.BLEND_EQUATION_ALPHA: return state.blendEq[1];
        case C.UNPACK_ALIGNMENT:
        case C.UNPACK_FLIP_Y_WEBGL:
        case C.UNPACK_PREMULTIPLY_ALPHA_WEBGL:
        case C.UNPACK_SKIP_PIXELS:
        case C.UNPACK_SKIP_ROWS:
          return state.unpack.get(pname);
        case C.MAX_TEXTURE_SIZE: return 4096;
        default: return null;
      }
    },
    isEnabled(cap) {
      return state.enabled.has(cap);
    },
    getError() {
      return 0;
    },
    enable(cap) {
      state.enabled.add(cap);
    },
    disable(cap) {
      state.enabled.delete(cap);
    },
    activeTexture(unitEnum) {
      state.activeUnit = unitEnum - C.TEXTURE0;
    },
    bindTexture(target, tex) {
      if (target !== C.TEXTURE_2D) throw new Error(`unexpected bindTexture target ${String(target)}`);
      state.texturesByUnit.set(state.activeUnit, tex || null);
    },
    createTexture() {
      const tex = markResource({ resource: 'texture', id: nextObjectId++, deleted: false, subUploads: [], params: {} });
      return tex;
    },
    deleteTexture(tex) {
      if (tex) tex.deleted = true;
    },
    texStorage2D(target, levels, internalFormat, w, h) {
      const tex = currentTexture();
      if (!tex) throw new Error('texStorage2D requires bound texture');
      tex.storage = { levels, internalFormat, w, h };
    },
    texSubImage2D(...args) {
      const tex = currentTexture();
      if (!tex) throw new Error('texSubImage2D requires bound texture');
      tex.subUploads.push(args);
    },
    texParameteri(target, pname, value) {
      const tex = currentTexture();
      if (tex) tex.params[pname] = value;
    },
    pixelStorei(pname, value) {
      state.unpack.set(pname, value);
    },
    createShader(type) {
      return markResource({
        resource: 'shader',
        id: nextObjectId++,
        kind: 'shader',
        type,
        source: '',
        deleted: false,
        compiled: false,
      });
    },
    shaderSource(shader, source) {
      shader.source = source;
    },
    compileShader(shader) {
      shader.compiled = true;
    },
    getShaderParameter(shader, pname) {
      if (pname === C.COMPILE_STATUS) return shader.compiled === true;
      return true;
    },
    getShaderInfoLog(shader) {
      return shader.compiled ? '' : 'injected shader compile error';
    },
    deleteShader(shader) {
      if (shader) shader.deleted = true;
    },
    createProgram() {
      return markResource({
        resource: 'program',
        id: nextObjectId++,
        kind: 'program',
        shaders: [],
        linked: false,
        deleted: false,
        uniforms: new Map(),
        uniformValues: new Map(),
      });
    },
    attachShader(program, shader) {
      program.shaders.push(shader);
    },
    detachShader(program, shader) {
      program.shaders = program.shaders.filter((s) => s !== shader);
    },
    linkProgram(program) {
      program.linked = true;
    },
    getProgramParameter(program, pname) {
      if (pname === C.LINK_STATUS) return program.linked === true;
      return true;
    },
    getProgramInfoLog(program) {
      return program.linked ? '' : 'injected program link error';
    },
    deleteProgram(program) {
      if (program) program.deleted = true;
    },
    useProgram(program) {
      state.currentProgram = program || null;
    },
    getUniformLocation(program, name) {
      return uniformLoc(program, name);
    },
    uniform1i(loc, value) {
      if (loc) state.currentProgram.uniformValues.set(loc.name, value);
    },
    uniform1f(loc, value) {
      if (loc) state.currentProgram.uniformValues.set(loc.name, value);
    },
    uniform4f(loc, a, b, c, d) {
      if (loc) state.currentProgram.uniformValues.set(loc.name, [a, b, c, d]);
    },
    createBuffer() {
      return markResource({ resource: 'buffer', id: nextObjectId++, kind: 'buffer', data: null, deleted: false });
    },
    deleteBuffer(buffer) {
      if (buffer) buffer.deleted = true;
    },
    bindBuffer(target, buffer) {
      if (target === C.ARRAY_BUFFER) state.arrayBuffer = buffer || null;
    },
    bufferData(target, data, usage) {
      if (!state.arrayBuffer) throw new Error('bufferData requires ARRAY_BUFFER binding');
      state.arrayBuffer.data = data;
      state.arrayBuffer.usage = usage;
    },
    createVertexArray() {
      return markResource({ resource: 'vao', id: nextObjectId++, kind: 'vao', attribs: new Map(), deleted: false });
    },
    deleteVertexArray(vao) {
      if (vao) vao.deleted = true;
    },
    bindVertexArray(vao) {
      state.boundVao = vao || null;
    },
    enableVertexAttribArray(loc) {
      void loc;
    },
    vertexAttribPointer(loc, size, type, normalized, stride, offset) {
      void loc; void size; void type; void normalized; void stride; void offset;
    },
    viewport(x, y, w, h) {
      state.viewport = [x, y, w, h];
    },
    scissor(x, y, w, h) {
      state.scissorBox = [x, y, w, h];
    },
    blendFunc(src, dst) {
      state.blendFunc = [src, dst, src, dst];
    },
    blendFuncSeparate(sr, dr, sa, da) {
      state.blendFunc = [sr, dr, sa, da];
    },
    blendEquation(mode) {
      state.blendEq = [mode, mode];
    },
    blendEquationSeparate(rgb, a) {
      state.blendEq = [rgb, a];
    },
    drawArrays(mode, first, count) {
      void mode; void first; void count;
    },
  };

  const gl = {};
  const omit = new Set(opts.omit || []);
  const nullConstants = new Set(opts.nullConstants || []);
  const accessor = opts.defineAccessor || null;
  for (const key of Object.keys(C)) {
    if (omit.has(key)) continue;
    if (accessor && accessor.name === key) continue;
    gl[key] = nullConstants.has(key) ? null : C[key];
  }
  if (accessor) {
    Object.defineProperty(gl, accessor.name, {
      get: accessor.get,
      set: accessor.set,
      enumerable: true,
      configurable: true,
    });
  }
  gl.drawingBufferWidth = 800;
  gl.drawingBufferHeight = 600;
  for (const method of GL_METHODS) {
    const fn = raw[method];
    gl[method] = function recordedGlMethod(...args) {
      calls.push({ method, args: args.map(norm) });
      return fn.apply(raw, args);
    };
  }
  if (opts.frozen === true) Object.freeze(gl);
  return { gl, calls, norm, describe };
}

function captureFlow(createPresenter, makeEnv, flow) {
  const env = typeof makeEnv === 'function' ? makeEnv() : { mockOptions: makeEnv };
  const rec = createRecordingGl(env.mockOptions || {});
  const canvas = createFakeHostCanvas(320, 180);
  const ctx2d = canvas.getContext('2d');
  const results = [];
  const push = (fn) => {
    try {
      results.push({ ok: true, value: rec.describe(fn()) });
    } catch (err) {
      results.push({
        ok: false,
        error: {
          name: err && err.name,
          code: err && err.code,
          message: err && err.message,
        },
      });
    }
  };
  const presenter = createPresenter({ gl: rec.gl });
  flow({ push, presenter, gl: rec.gl, canvas, ctx2d, control: env });
  return { calls: rec.calls.slice(), results };
}

function assertParity(t, label, makeEnv, flow) {
  const base = captureFlow(t.baselineMod.createCanvasTexturePresenter, makeEnv, flow);
  const cur = captureFlow(currentMod.createCanvasTexturePresenter, makeEnv, flow);
  assert.deepEqual(cur.calls, base.calls, `${label}: GL call sequence and arguments must be identical`);
  assert.deepEqual(cur.results, base.results, `${label}: presenter results must be identical`);
  assert.ok(cur.calls.length > 0, `${label}: expected recorded GL calls`);
}

function typicalPresentFlow({ push, presenter, gl, canvas, ctx2d }) {
  ctx2d.fillRect(0, 0, 16, 16);
  push(() => presenter.upload(canvas, { frameId: 1 }));
  push(() => presenter.present({ presenter, gl, viewport: { width: 320, height: 180, dpr: 2 } }));
  push(() => presenter.present({ gl, viewport: { width: 320, height: 180, dpr: 2 }, opacity: 0.75, uvRect: [0, 0, 1, 1], blend: false }));
  push(() => presenter.draw({ gl }));
  push(() => presenter.draw({ gl, builtIn: true, rect: [0, 0, 160, 90], opacity: 0.5 }));
  push(() => presenter.getStats());
}

let baselineMod;
let cleanupBaseline = null;

test.before(async () => {
  const loaded = await loadBaselineModule();
  baselineMod = loaded.mod;
  cleanupBaseline = loaded.cleanup;
});

test.after(() => {
  if (cleanupBaseline) cleanupBaseline();
});

test('texture-presenter exports are unchanged from audit-tower-base', () => {
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
});

test('frozen constant mock: typical present GL call sequence matches audit-tower-base item by item', (t) => {
  t.baselineMod = baselineMod;
  assertParity(t, 'frozen-constants', { frozen: true }, typicalPresentFlow);
});

test('mutable mock: writable enum value is re-read after mutation and stays identical to audit-tower-base', (t) => {
  t.baselineMod = baselineMod;
  assertParity(t, 'mutable-writable', { frozen: false }, ({ push, presenter, gl, canvas, ctx2d }) => {
    ctx2d.fillRect(0, 0, 16, 16);
    push(() => presenter.upload(canvas, { frameId: 1 }));
    push(() => presenter.draw({ gl, rect: [0, 0, 160, 90] }));
    gl.VIEWPORT = C.VIEWPORT + 0x100;
    push(() => presenter.draw({ gl, rect: [0, 0, 160, 90] }));
    gl.VIEWPORT = C.VIEWPORT;
    push(() => presenter.draw({ gl, rect: [0, 0, 160, 90] }));
    push(() => presenter.present({ presenter, gl, viewport: { width: 320, height: 180, dpr: 1 } }));
    push(() => presenter.getStats());
  });
});

test('missing or null VIEWPORT / MAX_TEXTURE_SIZE constants fail closed with GL_REQUIRED instead of fallback (ADR-037)', () => {
  for (const mode of ['omit', 'null']) {
    const rec = createRecordingGl({ frozen: false });
    const canvas = createFakeHostCanvas(320, 180);
    const presenter = currentMod.createCanvasTexturePresenter({ gl: rec.gl });
    presenter.upload(canvas, { frameId: 1 });
    if (mode === 'omit') delete rec.gl.VIEWPORT;
    else rec.gl.VIEWPORT = null;
    const drawsBefore = rec.calls.filter((c) => c.method === 'drawArrays').length;
    assert.throws(
      () => presenter.draw({ gl: rec.gl, rect: [0, 0, 160, 90] }),
      (err) => err.name === 'AirCanvasHostError' && err.code === 'ERR_AIR_CANVAS_GL_REQUIRED',
    );
    assert.equal(rec.calls.filter((c) => c.method === 'drawArrays').length, drawsBefore, 'no quad draw issued on missing VIEWPORT enum');
  }
  for (const mockOpts of [
    { frozen: true, omit: ['MAX_TEXTURE_SIZE'] },
    { frozen: true, nullConstants: ['MAX_TEXTURE_SIZE'] },
  ]) {
    const rec = createRecordingGl(mockOpts);
    const canvas = createFakeHostCanvas(320, 180);
    const presenter = currentMod.createCanvasTexturePresenter({ gl: rec.gl });
    assert.throws(
      () => presenter.upload(canvas, { frameId: 1 }),
      (err) => err.name === 'AirCanvasHostError' && err.code === 'ERR_AIR_CANVAS_GL_REQUIRED',
    );
    assert.equal(rec.calls.filter((c) => c.method === 'texSubImage2D').length, 0, 'no texture upload on missing MAX_TEXTURE_SIZE enum');
  }
});

test('accessor-backed enum is never cached and matches audit-tower-base across changing values', (t) => {
  t.baselineMod = baselineMod;
  const makeEnv = () => {
    let viewportEnum = C.VIEWPORT;
    return {
      mockOptions: {
        frozen: true,
        defineAccessor: { name: 'VIEWPORT', get: () => viewportEnum },
      },
      setViewportEnum(value) {
        viewportEnum = value;
      },
    };
  };
  assertParity(t, 'accessor-viewport', makeEnv, ({ push, presenter, gl, canvas, ctx2d, control }) => {
    ctx2d.fillRect(0, 0, 16, 16);
    push(() => presenter.upload(canvas, { frameId: 1 }));
    push(() => presenter.draw({ gl, rect: [0, 0, 160, 90] }));
    control.setViewportEnum(C.VIEWPORT + 0x100);
    push(() => presenter.draw({ gl, rect: [0, 0, 160, 90] }));
    control.setViewportEnum(C.VIEWPORT);
    push(() => presenter.draw({ gl, rect: [0, 0, 160, 90] }));
    push(() => presenter.getStats());
  });
});

test('frozen constant mock: repeated per-frame present keeps the exact GL call sequence of audit-tower-base', (t) => {
  t.baselineMod = baselineMod;
  assertParity(t, 'frozen-repeated-frames', { frozen: true }, ({ push, presenter, gl, canvas, ctx2d }) => {
    ctx2d.fillRect(0, 0, 16, 16);
    push(() => presenter.upload(canvas, { frameId: 1 }));
    for (let frame = 0; frame < 4; frame += 1) {
      push(() => presenter.present({ presenter, gl, viewport: { width: 320, height: 180, dpr: 2 } }));
    }
    push(() => presenter.getStats());
  });
});
