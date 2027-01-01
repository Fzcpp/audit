import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter, PRESENTER_QUAD_VERTEX_SHADER, PRESENTER_QUAD_FRAGMENT_SHADER } from '../../src/air-canvas-host/texture-presenter.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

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

function createQuadGl(opts = {}) {
  const state = {
    currentProgram: opts.currentProgram || null,
    boundVao: opts.boundVao || null,
    arrayBuffer: opts.arrayBuffer || null,
    activeUnit: opts.activeUnit || 3,
    texturesByUnit: new Map(opts.texturesByUnit || [[3, opts.boundTexture || { tag: 'caller-unit3-tex' }]]),
    viewport: (opts.viewport || [10, 20, 640, 480]).slice(),
    scissorBox: (opts.scissorBox || [1, 2, 30, 40]).slice(),
    enabled: new Set(opts.enabled || [C.DEPTH_TEST, C.CULL_FACE]),
    blendFunc: (opts.blendFunc || [C.SRC_ALPHA, C.ONE_MINUS_SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA]).slice(),
    blendEq: (opts.blendEq || [C.FUNC_ADD, C.FUNC_ADD]).slice(),
    unpack: new Map([
      [C.UNPACK_ALIGNMENT, opts.unpackAlignment || 4],
      [C.UNPACK_FLIP_Y_WEBGL, false],
      [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
      [C.UNPACK_SKIP_PIXELS, 0],
      [C.UNPACK_SKIP_ROWS, 0],
    ]),
  };

  const calls = [];
  const programs = [];
  const shaders = [];
  const buffers = [];
  const vaos = [];
  const textures = [];
  const draws = [];
  let nextId = 1;
  let failNextDraw = null;

  function rec(method, args) {
    calls.push({ method, args: Array.from(args) });
  }

  function currentTexture() {
    return state.texturesByUnit.get(state.activeUnit) || null;
  }

  function uniformLoc(program, name) {
    if (!program.uniforms) program.uniforms = new Map();
    if (!program.uniforms.has(name)) program.uniforms.set(name, { program: program.id, name });
    return program.uniforms.get(name);
  }

  const gl = {
    ...C,
    drawingBufferWidth: opts.drawingBufferWidth || 800,
    drawingBufferHeight: opts.drawingBufferHeight || 600,
    state,
    calls,
    programs,
    shaders,
    buffers,
    vaos,
    textures,
    draws,
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    resetCalls() {
      calls.length = 0;
    },
    injectDrawFailure(err) {
      failNextDraw = err || new Error('injected drawArrays failure');
    },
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
    enable(cap) {
      rec('enable', arguments);
      state.enabled.add(cap);
    },
    disable(cap) {
      rec('disable', arguments);
      state.enabled.delete(cap);
    },
    activeTexture(unitEnum) {
      rec('activeTexture', arguments);
      state.activeUnit = unitEnum - C.TEXTURE0;
    },
    bindTexture(target, tex) {
      rec('bindTexture', arguments);
      assert.equal(target, C.TEXTURE_2D);
      state.texturesByUnit.set(state.activeUnit, tex || null);
    },
    createTexture() {
      rec('createTexture', arguments);
      const tex = { id: nextId++, deleted: false, subUploads: [], params: {} };
      textures.push(tex);
      return tex;
    },
    deleteTexture(tex) {
      rec('deleteTexture', arguments);
      if (tex) tex.deleted = true;
    },
    texStorage2D(target, levels, internalFormat, w, h) {
      rec('texStorage2D', arguments);
      const tex = currentTexture();
      assert.ok(tex, 'texStorage2D requires bound texture');
      tex.storage = { levels, internalFormat, w, h };
    },
    texSubImage2D(...args) {
      rec('texSubImage2D', args);
      const tex = currentTexture();
      assert.ok(tex, 'texSubImage2D requires bound texture');
      tex.subUploads.push(args);
    },
    texParameteri(target, pname, value) {
      rec('texParameteri', arguments);
      const tex = currentTexture();
      if (tex) tex.params[pname] = value;
    },
    pixelStorei(pname, value) {
      rec('pixelStorei', arguments);
      state.unpack.set(pname, value);
    },
    createShader(type) {
      rec('createShader', arguments);
      const s = { id: nextId++, kind: 'shader', type, source: '', deleted: false, compileFailed: opts.compileFail === true };
      shaders.push(s);
      return s;
    },
    shaderSource(shader, source) {
      rec('shaderSource', arguments);
      shader.source = source;
    },
    compileShader(shader) {
      rec('compileShader', arguments);
      shader.compiled = !shader.compileFailed;
    },
    getShaderParameter(shader, pname) {
      rec('getShaderParameter', arguments);
      if (pname === C.COMPILE_STATUS) return shader.compiled === true;
      return true;
    },
    getShaderInfoLog(shader) {
      rec('getShaderInfoLog', arguments);
      return shader.compiled ? '' : 'injected shader compile error';
    },
    deleteShader(shader) {
      rec('deleteShader', arguments);
      if (shader) shader.deleted = true;
    },
    createProgram() {
      rec('createProgram', arguments);
      const p = { id: nextId++, kind: 'program', shaders: [], linked: false, linkFailed: opts.linkFail === true, deleted: false, uniforms: new Map(), uniformValues: new Map() };
      programs.push(p);
      return p;
    },
    attachShader(program, shader) {
      rec('attachShader', arguments);
      program.shaders.push(shader);
    },
    detachShader(program, shader) {
      rec('detachShader', arguments);
      program.shaders = program.shaders.filter((s) => s !== shader);
    },
    linkProgram(program) {
      rec('linkProgram', arguments);
      program.linked = !program.linkFailed;
    },
    getProgramParameter(program, pname) {
      rec('getProgramParameter', arguments);
      if (pname === C.LINK_STATUS) return program.linked === true;
      return true;
    },
    getProgramInfoLog(program) {
      rec('getProgramInfoLog', arguments);
      return program.linked ? '' : 'injected program link error';
    },
    deleteProgram(program) {
      rec('deleteProgram', arguments);
      if (program) program.deleted = true;
    },
    useProgram(program) {
      rec('useProgram', arguments);
      state.currentProgram = program || null;
    },
    getUniformLocation(program, name) {
      rec('getUniformLocation', arguments);
      return uniformLoc(program, name);
    },
    uniform1i(loc, value) {
      rec('uniform1i', arguments);
      if (loc) state.currentProgram.uniformValues.set(loc.name, value);
    },
    uniform1f(loc, value) {
      rec('uniform1f', arguments);
      if (loc) state.currentProgram.uniformValues.set(loc.name, value);
    },
    uniform4f(loc, a, b, c, d) {
      rec('uniform4f', arguments);
      if (loc) state.currentProgram.uniformValues.set(loc.name, [a, b, c, d]);
    },
    createBuffer() {
      rec('createBuffer', arguments);
      const b = { id: nextId++, kind: 'buffer', data: null, deleted: false };
      buffers.push(b);
      return b;
    },
    deleteBuffer(buffer) {
      rec('deleteBuffer', arguments);
      if (buffer) buffer.deleted = true;
    },
    bindBuffer(target, buffer) {
      rec('bindBuffer', arguments);
      if (target === C.ARRAY_BUFFER) state.arrayBuffer = buffer || null;
    },
    bufferData(target, data, usage) {
      rec('bufferData', arguments);
      assert.equal(target, C.ARRAY_BUFFER);
      assert.ok(state.arrayBuffer, 'bufferData requires ARRAY_BUFFER binding');
      state.arrayBuffer.data = data;
      state.arrayBuffer.usage = usage;
    },
    createVertexArray() {
      if (opts.noVao) return undefined;
      rec('createVertexArray', arguments);
      const v = { id: nextId++, kind: 'vao', attribs: new Map(), deleted: false };
      vaos.push(v);
      return v;
    },
    deleteVertexArray(vao) {
      rec('deleteVertexArray', arguments);
      if (vao) vao.deleted = true;
    },
    bindVertexArray(vao) {
      rec('bindVertexArray', arguments);
      state.boundVao = vao || null;
    },
    enableVertexAttribArray(loc) {
      rec('enableVertexAttribArray', arguments);
    },
    vertexAttribPointer(loc, size, type, normalized, stride, offset) {
      rec('vertexAttribPointer', arguments);
    },
    viewport(x, y, w, h) {
      rec('viewport', arguments);
      state.viewport = [x, y, w, h];
    },
    scissor(x, y, w, h) {
      rec('scissor', arguments);
      state.scissorBox = [x, y, w, h];
    },
    blendFunc(src, dst) {
      rec('blendFunc', arguments);
      state.blendFunc = [src, dst, src, dst];
    },
    blendFuncSeparate(sr, dr, sa, da) {
      rec('blendFuncSeparate', arguments);
      state.blendFunc = [sr, dr, sa, da];
    },
    blendEquation(mode) {
      rec('blendEquation', arguments);
      state.blendEq = [mode, mode];
    },
    blendEquationSeparate(rgb, a) {
      rec('blendEquationSeparate', arguments);
      state.blendEq = [rgb, a];
    },
    drawArrays(mode, first, count) {
      rec('drawArrays', arguments);
      if (failNextDraw) {
        const err = failNextDraw;
        failNextDraw = null;
        throw err;
      }
      const p = state.currentProgram;
      draws.push({
        mode,
        first,
        count,
        program: p,
        vao: state.boundVao,
        buffer: state.arrayBuffer,
        texture: currentTexture(),
        activeUnit: state.activeUnit,
        viewport: state.viewport.slice(),
        blendEnabled: state.enabled.has(C.BLEND),
        depthEnabled: state.enabled.has(C.DEPTH_TEST),
        cullEnabled: state.enabled.has(C.CULL_FACE),
        scissorEnabled: state.enabled.has(C.SCISSOR_TEST),
        blendFunc: state.blendFunc.slice(),
        uniforms: p ? Object.fromEntries(p.uniformValues.entries()) : {},
      });
    },
  };

  if (opts.noVao) {
    delete gl.createVertexArray;
    delete gl.bindVertexArray;
    delete gl.deleteVertexArray;
  }
  return gl;
}

function uploadOne(gl, extraOpts = {}, presentOpts = {}) {
  const presenter = createCanvasTexturePresenter({ gl, ...presentOpts });
  const canvas = createFakeHostCanvas(320, 180);
  presenter.upload(canvas, { frameId: 1 });
  return { presenter, canvas };
}

test('built-in draw lazily compiles self-contained GLSL ES 3.00 program, sets up VAO/buffer and draws TRIANGLE_STRIP(4)', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  assert.equal(gl.programs.length, 0, 'program is lazy: upload alone creates none');

  const res = presenter.draw({ gl, builtIn: true });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'builtInQuad');
  assert.equal(res.mode, 'builtInQuad');
  assert.equal(res.handle, presenter.getTextureHandle());

  assert.equal(gl.callsTo('createShader').length, 2);
  assert.equal(gl.shaders.length, 2);
  assert.ok(gl.shaders.every((s) => s.deleted === true), 'shader objects detached/deleted after link');
  assert.equal(gl.programs.length, 1);
  assert.equal(gl.programs[0].linked, true);
  assert.match(PRESENTER_QUAD_VERTEX_SHADER, /^#version 300 es/);
  assert.match(PRESENTER_QUAD_FRAGMENT_SHADER, /^#version 300 es/);
  assert.match(PRESENTER_QUAD_FRAGMENT_SHADER, /uTexture/);
  assert.match(PRESENTER_QUAD_FRAGMENT_SHADER, /uUvRect/);
  assert.doesNotMatch(PRESENTER_QUAD_FRAGMENT_SHADER, /node:|window\.|document\./);

  assert.equal(gl.vaos.length, 1);
  assert.equal(gl.buffers.length, 1);
  const bufData = gl.buffers[0].data;
  assert.ok(bufData instanceof Float32Array);
  assert.equal(bufData.length, 16, '4 vertices x (pos.xy + uv.xy)');
  assert.deepEqual(Array.from(bufData), [-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]);

  const ptrs = gl.callsTo('vertexAttribPointer');
  assert.equal(ptrs.length, 2);
  assert.deepEqual(ptrs[0].args, [0, 2, C.FLOAT, false, 16, 0]);
  assert.deepEqual(ptrs[1].args, [1, 2, C.FLOAT, false, 16, 8]);

  assert.equal(gl.draws.length, 1);
  const d = gl.draws[0];
  assert.deepEqual([d.mode, d.first, d.count], [C.TRIANGLE_STRIP, 0, 4]);
  assert.equal(d.program, gl.programs[0]);
  assert.equal(d.vao, gl.vaos[0]);
  assert.equal(d.texture, presenter.getTextureHandle());
});

test('built-in draw reuses cached program/buffer/VAO across repeated draws without recompiling', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  for (let i = 0; i < 5; i += 1) {
    const r = presenter.draw({ builtIn: true });
    assert.equal(r.ok, true);
  }
  assert.equal(gl.programs.length, 1);
  assert.equal(gl.buffers.length, 1);
  assert.equal(gl.vaos.length, 1);
  assert.equal(gl.callsTo('createShader').length, 2);
  assert.equal(gl.callsTo('linkProgram').length, 1);
  assert.equal(gl.callsTo('bufferData').length, 1);
  assert.equal(gl.draws.length, 5);
  assert.equal(presenter.getStats().builtInDrawCalls, 5);
  assert.equal(presenter.getStats().builtInProgramCreations, 1);
  assert.equal(presenter.getStats().builtInProgramsActive, 1);
});

test('presenter.draw(presentCtx) uses presenter texture handle (never assembly handle) and presentCtx viewport/dpr', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const assemblyHandle = { renderFrame: function renderFrame() {}, tag: 'assembly-handle' };
  const fakeRenderer = { drawPlan() {} };

  const out = presenter.draw({
    presenter,
    handle: assemblyHandle,
    renderer: fakeRenderer,
    gl,
    viewport: { width: 400, height: 200, dpr: 2 },
    frameIndex: 7,
  });

  assert.equal(out.ok, true);
  assert.equal(out.handle, presenter.getTextureHandle());
  assert.notEqual(out.handle, assemblyHandle);
  assert.deepEqual(gl.draws[0].viewport, [0, 0, 800, 400], 'CSS viewport multiplied by dpr');
  assert.deepEqual(out.viewport, [0, 0, 800, 400]);
});

test('built-in draw binds texture on requested unit, sets uTexture sampler uniform and restores unit bindings', () => {
  const gl = createQuadGl({ activeUnit: 5, texturesByUnit: new Map([[0, { tag: 'u0' }], [5, { tag: 'u5' }]]) });
  const prevU0 = gl.state.texturesByUnit.get(0);
  const prevU5 = gl.state.texturesByUnit.get(5);
  const { presenter } = uploadOne(gl, {}, { unit: 0 });
  const texHandle = presenter.getTextureHandle();

  presenter.draw({ builtIn: true, unit: 2 });
  assert.equal(gl.draws[0].activeUnit, 2);
  assert.equal(gl.draws[0].texture, texHandle);
  assert.equal(gl.draws[0].uniforms.uTexture, 2);
  assert.equal(gl.draws[0].viewport[0], 10, 'caller VIEWPORT preserved when viewport not specified');

  assert.equal(gl.state.activeUnit, 5);
  assert.equal(gl.state.texturesByUnit.get(0), prevU0);
  assert.equal(gl.state.texturesByUnit.get(2) || null, null, 'draw unit 2 prior null binding restored');
  assert.equal(gl.state.texturesByUnit.get(5), prevU5);
});

test('built-in draw viewport supports raw array, explicit dpr, and falls back to drawingBuffer dimensions', () => {
  const gl = createQuadGl({ viewport: [0, 0, 0, 0], drawingBufferWidth: 1024, drawingBufferHeight: 768 });
  const { presenter } = uploadOne(gl);

  const a = presenter.draw({ builtIn: true, viewport: [5, 6, 300, 150] });
  assert.deepEqual(a.viewport, [5, 6, 300, 150]);

  const b = presenter.draw({ builtIn: true, viewport: { width: 320, height: 180, dpr: 1.5 } });
  assert.deepEqual(b.viewport, [0, 0, 480, 270]);

  const c = presenter.draw({ builtIn: true });
  assert.deepEqual(c.viewport, [0, 0, 1024, 768], 'falls back to drawingBuffer when GL viewport empty');
});

test('built-in draw maps top-left opts.rect into bottom-left GL viewport coordinates', () => {
  const gl = createQuadGl({ viewport: [0, 0, 800, 600] });
  const { presenter } = uploadOne(gl);
  const res = presenter.draw({ builtIn: true, rect: [10, 20, 300, 100] });
  assert.deepEqual(res.viewport, [10, 600 - (20 + 100), 300, 100]);
});

test('built-in draw configures premultiplied alpha blend, disables depth/cull/scissor, and honors blend:false and opacity', () => {
  const gl = createQuadGl({ enabled: [C.DEPTH_TEST, C.CULL_FACE, C.SCISSOR_TEST] });
  const { presenter } = uploadOne(gl);

  presenter.draw({ builtIn: true, opacity: 0.5 });
  const d0 = gl.draws[0];
  assert.equal(d0.blendEnabled, true);
  assert.deepEqual(d0.blendFunc, [C.ONE, C.ONE_MINUS_SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA]);
  assert.equal(d0.depthEnabled, false);
  assert.equal(d0.cullEnabled, false);
  assert.equal(d0.scissorEnabled, false);
  assert.equal(d0.uniforms.uOpacity, 0.5);

  presenter.draw({ builtIn: true, blend: false, opacity: 1 });
  assert.equal(gl.draws[1].blendEnabled, false);
});

test('built-in draw default uvRect and premultiply uniforms follow flipY and premultiplyAlpha conventions', () => {
  for (const [flipY, premultiplyAlpha, expectedUv, expectedPremul] of [
    [false, false, [0, 1, 1, 0], 1],
    [true, false, [0, 0, 1, 1], 1],
    [false, true, [0, 1, 1, 0], 0],
  ]) {
    const gl = createQuadGl();
    const { presenter } = uploadOne(gl, {}, { flipY, premultiplyAlpha });
    presenter.draw({ builtIn: true });
    assert.deepEqual(gl.draws[0].uniforms.uUvRect, expectedUv);
    assert.equal(gl.draws[0].uniforms.uPremultiply, expectedPremul);
    assert.equal(gl.draws[0].uniforms.uAlphaFromRed, 0);

    presenter.draw({ builtIn: true, uvRect: [0, 0.25, 1, 0.75] });
    assert.deepEqual(gl.draws[1].uniforms.uUvRect, [0, 0.25, 1, 0.75]);
  }
});

test('built-in draw with format r8 samples red channel as alpha and skips double premultiply', () => {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl, format: 'r8' });
  presenter.upload(createFakeHostCanvas(16, 16), { frameId: 1 });
  presenter.draw({ builtIn: true });
  assert.equal(gl.draws[0].uniforms.uAlphaFromRed, 1);
  assert.equal(gl.draws[0].uniforms.uPremultiply, 0);
});

test('built-in draw restores pre-existing program, VAO, ARRAY_BUFFER, units, viewport, blend and caps on success', () => {
  const prevProgram = { tag: 'prev-program' };
  const prevVao = { tag: 'prev-vao' };
  const prevBuf = { tag: 'prev-buffer' };
  const prevTexU0 = { tag: 'prev-tex-u0' };
  const prevTexU7 = { tag: 'prev-tex-u7' };
  const gl = createQuadGl({
    currentProgram: prevProgram,
    boundVao: prevVao,
    arrayBuffer: prevBuf,
    activeUnit: 7,
    texturesByUnit: new Map([[0, prevTexU0], [7, prevTexU7]]),
    viewport: [3, 4, 555, 333],
    scissorBox: [9, 8, 77, 66],
    enabled: [C.DEPTH_TEST, C.SCISSOR_TEST],
    blendFunc: [C.SRC_ALPHA, C.ONE, C.ONE, C.ZERO],
    blendEq: [C.MAX || 0x8008, 0x8008],
  });
  const { presenter } = uploadOne(gl, {}, { unit: 0 });

  presenter.draw({ builtIn: true, viewport: { width: 100, height: 50 } });

  assert.equal(gl.state.currentProgram, prevProgram);
  assert.equal(gl.state.boundVao, prevVao);
  assert.equal(gl.state.arrayBuffer, prevBuf);
  assert.equal(gl.state.activeUnit, 7);
  assert.equal(gl.state.texturesByUnit.get(0), prevTexU0);
  assert.equal(gl.state.texturesByUnit.get(7), prevTexU7);
  assert.deepEqual(gl.state.viewport, [3, 4, 555, 333]);
  assert.deepEqual(gl.state.scissorBox, [9, 8, 77, 66]);
  assert.equal(gl.isEnabled(C.BLEND), false, 'BLEND was disabled before draw and is disabled again');
  assert.equal(gl.isEnabled(C.DEPTH_TEST), true);
  assert.equal(gl.isEnabled(C.SCISSOR_TEST), true);
  assert.equal(gl.isEnabled(C.CULL_FACE), false);
  assert.deepEqual(gl.state.blendFunc, [C.SRC_ALPHA, C.ONE, C.ONE, C.ZERO]);
  assert.deepEqual(gl.state.blendEq, [0x8008, 0x8008]);
});

test('built-in draw restores full GL state when drawArrays throws and wraps failure in DRAW_FAILED', () => {
  const prevProgram = { tag: 'caller-prog' };
  const prevTex = { tag: 'caller-tex' };
  const gl = createQuadGl({
    currentProgram: prevProgram,
    activeUnit: 4,
    texturesByUnit: new Map([[4, prevTex]]),
    viewport: [11, 22, 333, 444],
    enabled: [C.BLEND, C.DEPTH_TEST],
  });
  const { presenter } = uploadOne(gl);
  const raw = new Error('gpu draw lost context');
  gl.injectDrawFailure(raw);

  assert.throws(
    () => presenter.draw({ builtIn: true, viewport: [0, 0, 99, 99] }),
    (err) => {
      assert.equal(err.name, 'AirCanvasHostError');
      assert.equal(err.code, CODES.DRAW_FAILED);
      assert.equal(err.target, 'builtInQuad');
      assert.equal(err.cause, raw);
      return true;
    },
  );

  assert.equal(gl.state.currentProgram, prevProgram);
  assert.equal(gl.state.activeUnit, 4);
  assert.equal(gl.state.texturesByUnit.get(4), prevTex);
  assert.deepEqual(gl.state.viewport, [11, 22, 333, 444]);
  assert.equal(gl.isEnabled(C.BLEND), true);
  assert.equal(gl.isEnabled(C.DEPTH_TEST), true);
  assert.equal(presenter.getStats().lastError.code, CODES.DRAW_FAILED);

  presenter.draw({ builtIn: true });
  assert.equal(gl.draws.length, 1, 'retry after failure succeeds and program is still cached');
});

test('shader compile failure throws DRAW_FAILED (builtInQuadProgram), cleans up partial resources and allows retry', () => {
  const gl = createQuadGl({ compileFail: true });
  const { presenter } = uploadOne(gl);
  const texCountBefore = gl.textures.length;

  assert.throws(
    () => presenter.draw({ builtIn: true }),
    (err) => err.code === CODES.DRAW_FAILED && err.target === 'builtInQuadProgram' && /compile failed/.test(err.message),
  );
  assert.equal(presenter.getStats().builtInProgramsActive, 0);
  assert.ok(gl.shaders.every((s) => s.deleted), 'failed shader cleaned up');
  assert.equal(gl.textures.length, texCountBefore, 'texture handles untouched by failed program compile');
  assert.equal(gl.draws.length, 0);

  for (const s of gl.shaders) s.compileFail = false;
  gl.shaders.length = 0;
  // Simulate driver recovering compile health on the fake.
  const origCreateShader = gl.createShader;
  gl.createShader = function createShaderRecovered(type) {
    const s = origCreateShader.call(this, type);
    s.compileFailed = false;
    return s;
  };
  const out = presenter.draw({ builtIn: true });
  assert.equal(out.ok, true);
  assert.equal(presenter.getStats().builtInProgramCreations, 1);
});

test('program link failure throws DRAW_FAILED and deletes partially linked program and shaders', () => {
  const gl = createQuadGl({ linkFail: true });
  const { presenter } = uploadOne(gl);
  assert.throws(
    () => presenter.draw({ builtIn: true }),
    (err) => err.code === CODES.DRAW_FAILED && err.target === 'builtInQuadProgram' && /link failed/.test(err.message),
  );
  assert.equal(gl.programs.length, 1);
  assert.equal(gl.programs[0].deleted, true);
  assert.ok(gl.shaders.every((s) => s.deleted));
  assert.equal(presenter.getStats().builtInProgramsActive, 0);
});

test('upload-only or incomplete gl missing built-in quad methods throws structured GL_REQUIRED', () => {
  const uploadOnly = {
    TEXTURE_2D: C.TEXTURE_2D,
    createTexture: () => ({}),
    deleteTexture() {},
    texStorage2D() {},
    texSubImage2D() {},
    bindTexture() {},
    activeTexture() {},
    pixelStorei() {},
    getParameter: () => null,
  };
  const uploadOnlyPresenter = createCanvasTexturePresenter({ gl: uploadOnly });
  assert.throws(
    () => uploadOnlyPresenter.draw({ gl: uploadOnly, builtIn: true }),
    (err) => err.code === CODES.GL_REQUIRED && Array.isArray(err.missing) && err.missing.includes('createShader'),
  );

  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const incomplete = { ...gl, linkProgram: undefined };
  assert.throws(
    () => presenter.draw({ gl: incomplete, builtIn: true }),
    (err) => {
      assert.equal(err.code, CODES.GL_REQUIRED);
      assert.ok(Array.isArray(err.missing) && err.missing.includes('linkProgram'));
      return true;
    },
  );
  assert.equal(gl.draws.length, 0);
});

test('explicit gl:null in built-in draw throws GL_REQUIRED even when presenter has a valid options.gl', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  assert.throws(
    () => presenter.draw({ gl: null, builtIn: true }),
    (err) => err.code === CODES.GL_REQUIRED,
  );
  assert.throws(
    () => createCanvasTexturePresenter({}),
    (err) => err.code === CODES.GL_REQUIRED,
  );
});

test('built-in draw without ready texture or backing throws TEXTURE_NOT_READY, while opts.textureHandle draws directly', () => {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl });
  assert.throws(
    () => presenter.draw({ gl, viewport: { width: 100, height: 100 } }),
    (err) => err.code === CODES.TEXTURE_NOT_READY,
  );
  assert.equal(gl.draws.length, 0);

  const externalTex = { external: true };
  const res = presenter.draw({ gl, builtIn: true, textureHandle: externalTex });
  assert.equal(res.ok, true);
  assert.equal(gl.draws[0].texture, externalTex);
});

test('built-in draw auto-uploads supplied backing once when not ready and keeps frameId / dirty skip semantics', () => {
  const gl = createQuadGl();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 120, height: 60 });
  const ctx = backend.getContext(el, '2d');
  ctx.fillRect(0, 0, 10, 10);

  const presenter = createCanvasTexturePresenter({ gl, backend });
  const r1 = presenter.draw({ gl, viewport: { width: 120, height: 60 }, canvasEl: el, frameId: 'f1' });
  assert.equal(r1.ok, true);
  assert.equal(presenter.getTextureInfo().ready, true);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.draws.length, 1);

  presenter.draw({ gl, canvasEl: el, frameId: 'f1' });
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'same frameId skips re-upload during draw');
  assert.equal(gl.draws.length, 2);

  ctx.fillRect(20, 20, 5, 5);
  presenter.draw({ gl, canvasEl: el, frameId: 'f2' });
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(gl.draws.length, 3);

  // Non-built-in draw entry points never implicitly upload:
  const p2 = createCanvasTexturePresenter({ gl, backend });
  assert.throws(() => p2.draw({ drawFn: () => 'x' }), (err) => err.code === CODES.TEXTURE_NOT_READY);
  assert.throws(() => p2.draw({ renderer: { compositeLayer: () => 1 } }), (err) => err.code === CODES.TEXTURE_NOT_READY);
  assert.throws(() => p2.draw({}), (err) => err.code === CODES.TEXTURE_NOT_READY);
  p2.upload(createFakeHostCanvas(120, 60), { frameId: 1 });
  assert.throws(() => p2.draw({}), (err) => err.code === CODES.DRAW_TARGET_UNSUPPORTED);
});

test('presenter.draw({ canvasEl }) without viewport or gl auto-uploads and draws with current GL viewport', () => {
  const gl = createQuadGl({ viewport: [0, 0, 640, 360] });
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 50, height: 40 });
  backend.getContext(el, '2d').fillRect(0, 0, 5, 5);
  const presenter = createCanvasTexturePresenter({ gl, backend });

  const out = presenter.draw({ canvasEl: el });
  assert.equal(out.ok, true);
  assert.equal(out.via, 'builtInQuad');
  assert.deepEqual(out.viewport, [0, 0, 640, 360]);
  assert.equal(gl.draws.length, 1);
});

test('built-in draw auto-upload with opts.upload:true forces re-check via markDirty and direct source canvas', () => {
  const gl = createQuadGl();
  const host = createFakeHostCanvas(40, 40);
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.draw({ builtIn: true, source: host });
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);

  presenter.draw({ builtIn: true, source: host, upload: true });
  assert.equal(gl.callsTo('texSubImage2D').length, 2, 'raw host canvas has no dirty token so upload:true re-uploads');
  assert.equal(gl.callsTo('texStorage2D').length, 1);

  presenter.markDirty(host);
  presenter.draw({ builtIn: true, source: host });
  assert.equal(gl.callsTo('texSubImage2D').length, 3, 'markDirty forces upload even on subsequent draw');
});

test('drawGameTexture hook signature (handle, info, opts) can invoke opts.drawBuiltIn without host GL code', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const hostDrawGameTexture = (handle, info, opts) => opts.drawBuiltIn({ viewport: { width: info.width, height: info.height, dpr: 1 }, opacity: 0.75 });

  const res = presenter.draw({ drawFn: hostDrawGameTexture, rect: [0, 0, 320, 180] });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'builtInQuad');
  assert.equal(res.handle, presenter.getTextureHandle());
  assert.equal(gl.draws.length, 1);
  assert.deepEqual(gl.draws[0].viewport, [0, 0, 320, 180]);
  assert.equal(gl.draws[0].uniforms.uOpacity, 0.75);
});

test('presenter exposes draw, drawBuiltIn, drawQuad, present and builtIn:true option to built-in quad path', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  assert.equal(presenter.drawBuiltIn({ viewport: [0, 0, 10, 10] }).ok, true);
  assert.equal(presenter.drawQuad({ viewport: [0, 0, 10, 10] }).ok, true);
  assert.equal(presenter.present({ presenter, gl, viewport: { width: 10, height: 10 } }).ok, true);
  assert.equal(presenter.draw({ builtIn: true, viewport: [0, 0, 10, 10] }).ok, true);
  assert.equal(gl.draws.length, 4);
});

test('draw dispatch precedence: drawFn and renderer drawTextureQuad/compositeLayer win unless builtIn:true, bare {} still unsupported', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const calls = [];

  presenter.draw({ gl, drawFn: () => { calls.push('drawFn'); return 'fn'; } });
  presenter.draw({ gl, renderer: { drawTextureQuad: () => { calls.push('quad'); } } });
  presenter.draw({ gl, renderer: { compositeLayer: () => { calls.push('layer'); } } });
  assert.deepEqual(calls, ['drawFn', 'quad', 'layer']);
  assert.equal(gl.draws.length, 0, 'explicit drawFn/renderer targets never fall into built-in GL pass');

  presenter.draw({ builtIn: true, drawFn: () => { calls.push('should-not-run'); } });
  assert.equal(gl.draws.length, 1, 'builtIn:true overrides drawFn');

  assert.throws(() => presenter.draw({}), (err) => err.code === CODES.DRAW_TARGET_UNSUPPORTED);
  assert.equal(presenter.draw().via, 'builtInQuad', 'no-arg presenter.draw() draws the uploaded texture via built-in GL quad');
});

test('dispose releases built-in program, buffer and VAO once, blocks draw with DISPOSED, and dispose stays idempotent', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  presenter.draw({ builtIn: true });
  const program = gl.programs[0];
  const buffer = gl.buffers[0];
  const vao = gl.vaos[0];

  assert.equal(presenter.dispose(), true);
  assert.equal(program.deleted, true);
  assert.equal(buffer.deleted, true);
  assert.equal(vao.deleted, true);
  assert.equal(presenter.getStats().builtInProgramsActive, 0);
  assert.equal(presenter.getStats().disposed, true);
  assert.equal(presenter.dispose(), false);

  for (const fn of [() => presenter.draw({ builtIn: true }), () => presenter.drawBuiltIn(), () => presenter.upload(createFakeHostCanvas(4, 4))]) {
    assert.throws(fn, (err) => err.code === CODES.DISPOSED);
  }
});

test('per-entry dispose(target) keeps shared built-in program alive for remaining uploaded entries', () => {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const c1 = createFakeHostCanvas(10, 10);
  const c2 = createFakeHostCanvas(20, 20);
  presenter.upload(c1, { key: 'a', frameId: 1 });
  presenter.upload(c2, { key: 'b', frameId: 1 });
  presenter.draw({ builtIn: true });
  const prog = gl.programs[0];

  assert.equal(presenter.dispose(c1), true);
  assert.equal(prog.deleted, false, 'shared program survives entry disposal');
  assert.equal(presenter.draw({ builtIn: true }).ok, true, 'falls back to remaining ready entry');
  assert.equal(presenter.getStats().builtInProgramsActive, 1);
});

test('built-in draw supports separate injected gl contexts with per-context programs and cleans all on dispose', () => {
  const gl1 = createQuadGl();
  const gl2 = createQuadGl();
  const { presenter } = uploadOne(gl1);
  presenter.draw({ builtIn: true });
  presenter.draw({ gl: gl2, builtIn: true, viewport: [0, 0, 50, 50] });

  assert.equal(gl1.programs.length, 1);
  assert.equal(gl2.programs.length, 1);
  assert.notEqual(gl1.programs[0], gl2.programs[0]);
  assert.equal(presenter.getStats().builtInProgramsActive, 2);

  presenter.dispose();
  assert.equal(gl1.programs[0].deleted, true);
  assert.equal(gl2.programs[0].deleted, true);
});

test('built-in draw works on WebGL2 contexts without VAO extension objects (default VAO path)', () => {
  const gl = createQuadGl({ noVao: true });
  const { presenter } = uploadOne(gl);
  const res = presenter.draw({ builtIn: true, viewport: [0, 0, 64, 64] });
  assert.equal(res.ok, true);
  assert.equal(gl.vaos.length, 0);
  assert.equal(gl.draws.length, 1);
  assert.equal(gl.draws[0].vao, null);
});

test('built-in draw with textureManager and non-zero defaultUnit invalidates manager bind cache and preserves unit bindings', () => {
  const gl = createQuadGl();
  const managerTex = gl.createTexture();
  const cacheInvalidations = [];
  const manager = {
    createTexture() { return 7; },
    updateSubTexture() { return 0; },
    getTextureHandle(id) { return id === 7 ? managerTex : null; },
    release() { return true; },
    has(id) { return id === 7; },
    invalidateBindCache() { cacheInvalidations.push(true); },
  };
  gl.activeTexture(C.TEXTURE0 + 2);
  gl.bindTexture(C.TEXTURE_2D, managerTex);
  gl.activeTexture(C.TEXTURE0);
  const prevUnit0 = { tag: 'caller-u0' };
  gl.bindTexture(C.TEXTURE_2D, prevUnit0);

  const presenter = createCanvasTexturePresenter({ gl, textureManager: manager, unit: 2 });
  presenter.upload(createFakeHostCanvas(24, 24), { frameId: 1 });
  const before = cacheInvalidations.length;
  presenter.draw({ builtIn: true });

  assert.ok(cacheInvalidations.length > before, 'manager bind cache invalidated after built-in draw');
  assert.equal(gl.state.texturesByUnit.get(0), prevUnit0, 'unit 0 binding preserved');
  assert.equal(gl.state.texturesByUnit.get(2), managerTex);
});

test('M546-R1 P1-1 builtIn:true on a full presentCtx binds presenter texture, never assembly handle', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const presenterHandle = presenter.getTextureHandle();
  const assemblyHandle = { renderFrame() {}, renderer: { drawPlan() {} }, tag: 'assembly-handle' };
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const presentCtx = {
    presenter,
    handle: assemblyHandle,
    renderer: assemblyHandle.renderer,
    gl,
    backend,
    doc: null,
    mode: 'canvas2d',
    timestamp: 16,
    viewport: { width: 320, height: 180, dpr: 1 },
    info: presenter.getTextureInfo(),
    frameIndex: 1,
  };
  const uploadsBefore = presenter.getStats().uploadCalls;
  const out = presenter.draw({ ...presentCtx, builtIn: true });
  assert.equal(out.ok, true);
  assert.equal(out.via, 'builtInQuad');
  assert.equal(out.handle, presenterHandle);
  assert.notEqual(out.handle, assemblyHandle);
  assert.equal(gl.draws.length, 1);
  assert.equal(gl.draws[0].texture, presenterHandle);
  assert.notEqual(gl.draws[0].texture, assemblyHandle);
  assert.equal(gl.callsTo('bindTexture').some((c) => c.args[1] === assemblyHandle), false, 'assembly handle never bound as a WebGL texture');
  assert.equal(presenter.getStats().uploadCalls, uploadsBefore, 'presentCtx backend alone does not trigger implicit upload');
  const out2 = presenter.draw(presentCtx);
  assert.equal(out2.ok, true);
  assert.equal(out2.handle, presenterHandle);
  assert.equal(gl.draws[1].texture, presenterHandle);
});

test('M546-R1 P1-2 ready texture + presentCtx/minimal backend draws without re-upload or BACKING_UNAVAILABLE', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const handle = presenter.getTextureHandle();
  const minimalBackend = {
    getContext() { return null; },
    toDataURL() { return 'data:,'; },
  };
  const statsBefore = presenter.getStats();
  const texStorageBefore = gl.callsTo('texStorage2D').length;
  const texSubBefore = gl.callsTo('texSubImage2D').length;
  const presentCtx = {
    presenter,
    handle: { assembly: true },
    renderer: {},
    gl,
    backend: minimalBackend,
    viewport: { width: 100, height: 100, dpr: 1 },
    frameIndex: 3,
  };
  const out = presenter.draw(presentCtx);
  assert.equal(out.ok, true);
  assert.equal(out.handle, handle);
  const out2 = presenter.draw({ ...presentCtx, builtIn: true, backend: minimalBackend });
  assert.equal(out2.ok, true);
  assert.equal(out2.handle, handle);
  const out3 = presenter.draw({ presenter, gl, backend: minimalBackend, viewport: { width: 50, height: 50, dpr: 2 } });
  assert.equal(out3.ok, true);
  const out4 = presenter.draw({ backend: minimalBackend });
  assert.equal(out4.ok, true);
  assert.equal(out4.handle, handle);
  const statsAfter = presenter.getStats();
  assert.equal(statsAfter.uploadCalls, statsBefore.uploadCalls, 'backend-only presentCtx never triggers upload');
  assert.equal(statsAfter.textures, statsBefore.textures);
  assert.equal(gl.callsTo('texStorage2D').length, texStorageBefore);
  assert.equal(gl.callsTo('texSubImage2D').length, texSubBefore);
  assert.equal(gl.draws.length, 4);
  assert.ok(gl.draws.every((d) => d.texture === handle));
  assert.deepEqual(gl.draws[2].viewport, [0, 0, 100, 100]);
});

test('M546-R1 P1-2 presentCtx draw does not allocate/upload backend offscreen primary when texture already ready', () => {
  const gl = createQuadGl();
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const offscreenEl = createVirtualCanvasElement({ width: 10, height: 10 });
  const mainEl = createVirtualCanvasElement({ width: 64, height: 32 });
  backend.getContext(offscreenEl, '2d').fillRect(0, 0, 2, 2);
  backend.getContext(mainEl, '2d').fillRect(0, 0, 64, 32);
  assert.equal(backend.getPrimaryElement(), offscreenEl);
  const presenter = createCanvasTexturePresenter({ gl, backend });
  const uploaded = presenter.upload(mainEl, { backend, frameId: 1 });
  assert.equal(uploaded.uploaded, true);
  assert.equal(uploaded.width, 64);
  assert.equal(presenter.getStats().textures, 1);
  const before = presenter.getStats();
  const presentCtx = {
    presenter,
    handle: { assembly: true },
    renderer: {},
    gl,
    backend,
    viewport: { width: 640, height: 360, dpr: 1 },
    frameIndex: 1,
  };
  const a = presenter.draw(presentCtx);
  const b = presenter.draw(presentCtx);
  const c = presenter.draw({ ...presentCtx, builtIn: true });
  const after = presenter.getStats();
  assert.equal(a.ok && b.ok && c.ok, true);
  assert.equal(a.handle, presenter.getTextureHandle());
  assert.equal(a.width, 64);
  assert.equal(a.height, 32);
  assert.equal(after.textures, before.textures, 'no offscreen entry created by presentCtx draw');
  assert.equal(after.storageAllocations, before.storageAllocations, 'no extra GPU texture allocated');
  assert.equal(after.uploadCalls, before.uploadCalls);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.draws.length, 3);
  assert.ok(gl.draws.every((d) => d.texture === uploaded.handle));
  assert.deepEqual(gl.draws[0].viewport, [0, 0, 640, 360]);
});

test('M546-R1 P1-2 explicit source B uploads and binds B entry handle instead of primary A', () => {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(32, 32);
  const canvasB = createFakeHostCanvas(64, 64);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  assert.equal(presenter.getTextureInfo().width, 32);
  assert.equal(presenter.getTextureHandle(), rA.handle);
  const out = presenter.draw({ builtIn: true, source: canvasB });
  assert.equal(out.ok, true);
  assert.equal(out.via, 'builtInQuad');
  assert.equal(out.width, 64);
  assert.equal(out.height, 64);
  assert.notEqual(out.handle, rA.handle);
  assert.equal(gl.textures.length, 2);
  assert.equal(out.handle, gl.textures[1]);
  assert.equal(gl.draws[0].texture, gl.textures[1]);
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(presenter.getTextureInfo().width, 32, 'primary entry remains A for getTextureInfo');
  assert.equal(presenter.getTextureHandle(), rA.handle);

  const repeat = presenter.draw({ builtIn: true, source: canvasB });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.handle, out.handle);
  assert.equal(gl.draws[1].texture, out.handle);
  assert.equal(gl.callsTo('texSubImage2D').length, 2, 'already-ready raw source draw does not re-upload');

  const forced = presenter.draw({ builtIn: true, source: canvasB, upload: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.handle, out.handle);
  assert.equal(gl.callsTo('texSubImage2D').length, 3, 'opts.upload:true forces raw source re-upload');

  presenter.markDirty(canvasB);
  const dirty = presenter.draw({ builtIn: true, source: canvasB });
  assert.equal(dirty.ok, true);
  assert.equal(dirty.handle, out.handle);
  assert.equal(gl.callsTo('texSubImage2D').length, 4, 'markDirty forces raw source re-upload');

  canvasB.width = 80;
  canvasB.height = 48;
  const resized = presenter.draw({ builtIn: true, source: canvasB });
  assert.equal(resized.ok, true);
  assert.equal(resized.width, 80);
  assert.equal(resized.height, 48);
  assert.equal(gl.callsTo('texStorage2D').length, 3, 'size change reallocates B storage');
  assert.equal(gl.draws[4].texture, resized.handle);
});

test('M546-R1 P1-2 explicit canvasEl/element B binds B entry handle when A is primary and both are uploaded', () => {
  const gl = createQuadGl();
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const elA = createVirtualCanvasElement({ width: 32, height: 32 });
  const elB = createVirtualCanvasElement({ width: 64, height: 64 });
  backend.getContext(elA, '2d').fillRect(0, 0, 32, 32);
  backend.getContext(elB, '2d').fillRect(0, 0, 64, 64);
  const presenter = createCanvasTexturePresenter({ gl, backend });
  const rA = presenter.upload(elA, { backend, frameId: 1 });
  const rB = presenter.upload(elB, { backend, frameId: 1 });
  assert.notEqual(rA.handle, rB.handle);
  assert.equal(presenter.getTextureHandle(), rA.handle, 'A stays primary');
  const beforeSub = gl.callsTo('texSubImage2D').length;
  const out = presenter.draw({ builtIn: true, canvasEl: elB, frameId: 1 });
  assert.equal(out.ok, true);
  assert.equal(out.handle, rB.handle);
  assert.equal(out.width, 64);
  assert.equal(gl.draws[0].texture, rB.handle);
  assert.equal(gl.callsTo('texSubImage2D').length, beforeSub, 'unchanged backend canvas B skips re-upload but still binds B');
  const out2 = presenter.draw({ builtIn: true, element: elB });
  assert.equal(out2.ok, true);
  assert.equal(out2.handle, rB.handle);
  assert.equal(gl.draws[1].texture, rB.handle);
  assert.equal(gl.callsTo('texSubImage2D').length, beforeSub + 1, 'backend dirty-version change re-uploads B entry, still binding B');
});

test('M546-R1 P1-2 upload:false disables implicit upload and resolves existing explicit backing entry', () => {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(16, 16);
  const canvasB = createFakeHostCanvas(24, 24);
  assert.throws(
    () => presenter.draw({ builtIn: true, source: canvasA, upload: false }),
    (err) => err.code === CODES.TEXTURE_NOT_READY,
  );
  assert.equal(gl.textures.length, 0);
  presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  const beforeSub = gl.callsTo('texSubImage2D').length;
  const out = presenter.draw({ builtIn: true, source: canvasB, upload: false });
  assert.equal(out.ok, true);
  assert.equal(out.handle, rB.handle);
  assert.equal(out.width, 24);
  assert.equal(gl.callsTo('texSubImage2D').length, beforeSub);
});

test('M546-R2 explicit source/canvasEl/element with upload:false and not-ready target throws TEXTURE_NOT_READY, never binds primary A', () => {
  const gl = createQuadGl();
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const elA = createVirtualCanvasElement({ width: 32, height: 32 });
  const elB = createVirtualCanvasElement({ width: 96, height: 48 });
  backend.getContext(elA, '2d').fillRect(0, 0, 32, 32);
  const ctxB = backend.getContext(elB, '2d');
  ctxB.fillRect(0, 0, 96, 48);
  const hostB = ctxB.canvas;
  const presenter = createCanvasTexturePresenter({ gl, backend });
  const rA = presenter.upload(elA, { backend, frameId: 1 });
  assert.equal(rA.uploaded, true);
  assert.equal(presenter.getTextureHandle(), rA.handle, 'A is the ready primary entry');
  const drawsBefore = gl.draws.length;
  const bindsABefore = gl.callsTo('bindTexture').filter((c) => c.args[1] === rA.handle).length;
  const statsBefore = presenter.getStats();
  const attempts = [
    () => presenter.draw({ builtIn: true, source: hostB, upload: false }),
    () => presenter.draw({ builtIn: true, canvasEl: hostB, upload: false }),
    () => presenter.draw({ builtIn: true, source: elB, upload: false }),
    () => presenter.draw({ builtIn: true, canvasEl: elB, upload: false }),
    () => presenter.draw({ builtIn: true, element: elB, upload: false }),
  ];
  for (const attempt of attempts) {
    assert.throws(attempt, (err) => err.code === CODES.TEXTURE_NOT_READY);
  }
  assert.equal(gl.draws.length, drawsBefore, 'no draw issued for a not-ready explicit backing');
  assert.equal(
    gl.callsTo('bindTexture').filter((c) => c.args[1] === rA.handle).length,
    bindsABefore,
    'primary A texture never bound for backing B by the rejected draws',
  );
  assert.equal(presenter.getStats().builtInDrawCalls, statsBefore.builtInDrawCalls);
  assert.equal(presenter.getStats().uploadCalls, statsBefore.uploadCalls, 'upload:false never uploaded');
  const out = presenter.draw({ builtIn: true });
  assert.equal(out.ok, true);
  assert.equal(out.handle, rA.handle, 'no-backing draw still resolves the primary texture');
  assert.equal(out.width, 32);
});

test('M546-R2 previously uploaded backing made not-ready (zero-size) with upload:false throws TEXTURE_NOT_READY, never binds primary A', () => {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(32, 32);
  const canvasB = createFakeHostCanvas(96, 48);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  assert.equal(rB.uploaded, true);
  assert.notEqual(rB.handle, rA.handle);
  canvasB.width = 0;
  canvasB.height = 0;
  const zero = presenter.upload(canvasB, { frameId: 2 });
  assert.equal(zero.uploaded, false);
  assert.equal(zero.reason, 'zero-size');
  assert.equal(zero.handle, null);
  const drawsBefore = gl.draws.length;
  assert.throws(
    () => presenter.draw({ builtIn: true, source: canvasB, upload: false }),
    (err) => err.code === CODES.TEXTURE_NOT_READY,
  );
  assert.throws(
    () => presenter.draw({ builtIn: true, canvasEl: canvasB, upload: false }),
    (err) => err.code === CODES.TEXTURE_NOT_READY,
  );
  assert.equal(gl.draws.length, drawsBefore, 'not-ready explicit backing B draws nothing');
  const rawBinds = gl.callsTo('bindTexture').filter((c) => c.args[1] === rA.handle);
  assert.equal(rawBinds.length, 1, 'primary A handle only bound by its own upload path, never by the rejected draws');
  const out = presenter.draw({ builtIn: true });
  assert.equal(out.ok, true);
  assert.equal(out.handle, rA.handle, 'no-backing draw still resolves the primary texture');
});

test('M546-R2 upload:false resolves ready explicit backing B consistently across source/canvasEl/element forms', () => {
  const gl = createQuadGl();
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const elA = createVirtualCanvasElement({ width: 32, height: 32 });
  const elB = createVirtualCanvasElement({ width: 96, height: 48 });
  backend.getContext(elA, '2d').fillRect(0, 0, 32, 32);
  const ctxB = backend.getContext(elB, '2d');
  ctxB.fillRect(0, 0, 96, 48);
  const hostB = ctxB.canvas;
  const presenter = createCanvasTexturePresenter({ gl, backend });
  const rA = presenter.upload(elA, { backend, frameId: 1 });
  const rB = presenter.upload(elB, { backend, frameId: 1 });
  assert.equal(rB.uploaded, true);
  assert.notEqual(rB.handle, rA.handle);
  const subsBefore = gl.callsTo('texSubImage2D').length;
  const forms = [
    { builtIn: true, source: hostB, upload: false },
    { builtIn: true, canvasEl: hostB, upload: false },
    { builtIn: true, source: elB, upload: false },
    { builtIn: true, canvasEl: elB, upload: false },
    { builtIn: true, element: elB, upload: false },
  ];
  for (const form of forms) {
    const out = presenter.draw(form);
    assert.equal(out.ok, true);
    assert.equal(out.handle, rB.handle);
    assert.equal(out.width, 96);
    assert.equal(out.height, 48);
  }
  assert.equal(gl.callsTo('texSubImage2D').length, subsBefore, 'upload:false never re-uploads a ready backing');
  assert.equal(gl.draws.length, forms.length);
  assert.ok(gl.draws.every((d) => d.texture === rB.handle), 'every form binds B, never primary A');
});

test('M546-R1 P2-1 drawBuiltIn/drawQuad/present aliases and draw() accept documented built-in options', () => {
  const gl = createQuadGl({ viewport: [0, 0, 200, 100] });
  const { presenter } = uploadOne(gl);
  const a = presenter.drawBuiltIn({ opacity: 0.5 });
  assert.equal(a.ok, true);
  assert.equal(a.via, 'builtInQuad');
  assert.equal(gl.draws[0].uniforms.uOpacity, 0.5);

  const b = presenter.drawBuiltIn({ rect: [10, 20, 30, 40] });
  assert.equal(b.ok, true);
  assert.deepEqual(b.viewport, [10, 40, 30, 40]);

  const c = presenter.drawBuiltIn({ blend: false });
  assert.equal(c.ok, true);
  assert.equal(c.blend, false);
  assert.equal(gl.draws[2].blendEnabled, false);

  const d = presenter.drawBuiltIn({ uvRect: [0, 0.25, 1, 0.75] });
  assert.equal(d.ok, true);
  assert.deepEqual(gl.draws[3].uniforms.uUvRect, [0, 0.25, 1, 0.75]);

  const e = presenter.drawQuad({ opacity: 0.25, viewport: [0, 0, 20, 20], uvRect: [0, 0, 1, 1] });
  assert.equal(e.ok, true);
  assert.equal(gl.draws[4].uniforms.uOpacity, 0.25);
  assert.deepEqual(gl.draws[4].viewport, [0, 0, 20, 20]);

  const f = presenter.present({ opacity: 0.75 });
  assert.equal(f.ok, true);
  assert.equal(gl.draws[5].uniforms.uOpacity, 0.75);

  const g = presenter.draw({ opacity: 0.1 });
  assert.equal(g.ok, true);
  assert.equal(gl.draws[6].uniforms.uOpacity, 0.1);

  const h = presenter.draw({ rect: [0, 0, 10, 10] });
  assert.equal(h.ok, true);
  assert.deepEqual(h.viewport, [0, 90, 10, 10]);
  assert.equal(gl.draws.length, 8);
});

test('M546-R1 P2-2 drawFn drawBuiltIn bridge forwards outer rect, uvRect, viewport and opacity while overrides win', () => {
  const gl = createQuadGl({ viewport: [0, 0, 200, 100] });
  const { presenter } = uploadOne(gl);
  let received = null;
  const out = presenter.draw({
    drawFn(handle, info, opts) {
      received = { handle, width: info.width };
      return opts.drawBuiltIn({});
    },
    rect: [0, 0, 300, 150],
    uvRect: [0, 0.25, 1, 0.75],
    viewport: [5, 6, 320, 180],
    opacity: 0.4,
  });
  assert.equal(received.handle, presenter.getTextureHandle());
  assert.equal(received.width, 320);
  assert.equal(out.ok, true);
  const d0 = gl.draws[0];
  assert.deepEqual(d0.viewport, [5, 6, 320, 180]);
  assert.deepEqual(d0.uniforms.uUvRect, [0, 0.25, 1, 0.75]);
  assert.equal(d0.uniforms.uOpacity, 0.4);

  const out2 = presenter.draw({
    drawFn: (handle, info, opts) => opts.drawBuiltIn({ opacity: 0.9, uvRect: [0, 0, 1, 1] }),
    rect: [0, 0, 300, 150],
    uvRect: [0, 0.25, 1, 0.75],
    viewport: [5, 6, 320, 180],
    opacity: 0.4,
  });
  assert.equal(out2.ok, true);
  const d1 = gl.draws[1];
  assert.deepEqual(d1.viewport, [5, 6, 320, 180]);
  assert.deepEqual(d1.uniforms.uUvRect, [0, 0, 1, 1]);
  assert.equal(d1.uniforms.uOpacity, 0.9);

  const out3 = presenter.draw({
    drawFn: (handle, info, opts) => opts.drawBuiltIn({ rect: [10, 10, 20, 20] }),
    rect: [0, 0, 300, 150],
  });
  assert.equal(out3.ok, true);
  assert.deepEqual(gl.draws[2].viewport, [10, 70, 20, 20]);
});

test('M546-R1 P2-3 validateBuiltInGl requires enable/disable and reports them in GL_REQUIRED missing', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  const noEnable = { ...gl, enable: undefined };
  assert.throws(
    () => presenter.draw({ gl: noEnable, builtIn: true }),
    (err) => {
      assert.equal(err.code, CODES.GL_REQUIRED);
      assert.ok(Array.isArray(err.missing) && err.missing.includes('enable'));
      return true;
    },
  );
  const noDisable = { ...gl, disable: undefined };
  assert.throws(
    () => presenter.draw({ gl: noDisable, builtIn: true }),
    (err) => err.code === CODES.GL_REQUIRED && Array.isArray(err.missing) && err.missing.includes('disable'),
  );
  assert.equal(gl.draws.length, 0);
});

test('M546-R1 P2-4 falsy compile/link status 0 fails validation with DRAW_FAILED builtInQuadProgram', () => {
  const gl = createQuadGl();
  const { presenter } = uploadOne(gl);
  gl.getShaderParameter = (shader, pname) => (pname === C.COMPILE_STATUS ? 0 : true);
  assert.throws(
    () => presenter.draw({ builtIn: true }),
    (err) => err.code === CODES.DRAW_FAILED && err.target === 'builtInQuadProgram' && /compile failed/.test(err.message),
  );
  assert.equal(presenter.getStats().builtInProgramsActive, 0);
  assert.ok(gl.shaders.every((s) => s.deleted));
  assert.equal(gl.draws.length, 0);

  const gl2 = createQuadGl();
  const presenter2 = createCanvasTexturePresenter({ gl: gl2 });
  presenter2.upload(createFakeHostCanvas(32, 32), { frameId: 1 });
  gl2.getProgramParameter = (program, pname) => (pname === C.LINK_STATUS ? 0 : true);
  assert.throws(
    () => presenter2.draw({ builtIn: true }),
    (err) => err.code === CODES.DRAW_FAILED && err.target === 'builtInQuadProgram' && /link failed/.test(err.message),
  );
  assert.equal(presenter2.getStats().builtInProgramsActive, 0);
  assert.ok(gl2.programs[0].deleted);
  assert.ok(gl2.shaders.every((s) => s.deleted));
  assert.equal(gl2.draws.length, 0);
});
