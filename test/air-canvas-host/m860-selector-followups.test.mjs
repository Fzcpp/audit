import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M860 follow-ups after M795 (presenter selector unification):
// - G1 backend getContext: alias spellings ({ canvasEl } / { element } /
//   { __raw } / { hostCanvas } / { source } / { backing } / { mainCanvas } /
//   host canvas) of an already-tracked canvas minted a SECOND record,
//   backing and context instead of returning the cached context; the same
//   fork applied to webgl2 passthroughs. Record lookups (lookupRecord)
//   likewise knew only { canvas } / { element }.
// - G2 presenter markDirty/dispose/readbacks: the { canvasEl } spelling
//   resolved for readbacks but not markDirty/dispose, { mainCanvas } /
//   { source } / { hostCanvas } / { backing } resolved nowhere, and
//   { entry } / { result } wrappers resolved nowhere (the quad resolver
//   special-cased them, every other surface missed them).
// - G3 legacy draw({ handle }) wrapper objects ({ entry } / { result } /
//   { canvasEl }) failed TEXTURE_NOT_READY instead of resolving their entry.
// - G4 built-in draw ignored entry selectors entirely ({ entryId } /
//   { texId } / { handle: <upload result> } / { texture } drew the primary
//   texture, stale selectors drew it too) and the drawFn bridge dropped the
//   outer draw's selection, so drawFn for entry B calling
//   opts.drawBuiltIn({}) bound the primary texture A.

function setupTwo() {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(20, 20);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  return { gl, presenter, canvasA, canvasB, rA, rB };
}

const BACKING_FIELDS = ['canvasEl', 'element', 'canvas', 'mainCanvas', 'elementOrCanvas', 'canvasElement', 'source', 'hostCanvas', 'backing'];
const HOST_CARRYING_FIELDS = new Set(['canvas', 'hostCanvas', 'source', 'backing']);

test('M860 G1 backend getContext returns the cached context for every alias spelling', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 10, height: 10 });
  const ctx = backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  assert.equal(backend.getStats().trackedElements, 1);

  const spellings = [
    ['host canvas', host],
    ['{ canvasEl: el }', { canvasEl: el }],
    ['{ element: el }', { element: el }],
    ['{ canvas: el }', { canvas: el }],
    ['{ mainCanvas: el }', { mainCanvas: el }],
    ['{ elementOrCanvas: el }', { elementOrCanvas: el }],
    ['{ canvasElement: el }', { canvasElement: el }],
    ['{ __raw: el }', { __raw: el }],
    ['{ canvasEl: host }', { canvasEl: host }],
    ['{ canvas: host }', { canvas: host }],
    ['{ hostCanvas: host }', { hostCanvas: host }],
    ['{ source: host }', { source: host }],
    ['{ backing: host }', { backing: host }],
    ['{ __raw: host }', { __raw: host }],
  ];
  for (const [label, spelling] of spellings) {
    assert.equal(backend.getContext(spelling, '2d'), ctx, `getContext(${label}) returns the cached context`);
  }
  assert.equal(backend.getStats().trackedElements, 1, 'no alias minted a second record');
  assert.equal(factory.created.length, 1, 'no alias minted a second backing');
});

test('M860 G1 backend getContext canonicalizes an unknown wrapped element to the element record', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 7, height: 7 });

  const ctx = backend.getContext({ canvasEl: el }, '2d');
  assert.ok(ctx, 'wrapped unknown element still gets a context');
  assert.equal(backend.getDirtyVersion(el), backend.getDirtyVersion({ canvasEl: el }), 'element and wrapper share one version');
  assert.equal(backend.getContext(el, '2d'), ctx, 'direct spelling returns the same context');
  assert.equal(backend.getStats().trackedElements, 1);
  assert.equal(factory.created.length, 1);
});

test('M860 G1 backend webgl2 getContext through an alias shares the passthrough record', () => {
  const glCanvas = createFakeHostCanvas(4, 4);
  const fakeGl = { canvas: glCanvas };
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => fakeGl,
  });
  const el = createVirtualCanvasElement({ width: 4, height: 4 });

  assert.equal(backend.getContext(el, 'webgl2'), fakeGl);
  assert.equal(backend.getContext({ canvasEl: el }, 'webgl2'), fakeGl, 'alias returns the same passthrough gl');
  assert.equal(backend.getStats().trackedElements, 1, 'alias minted no second record');
  assert.equal(backend.getStats().webgl2Passthroughs, 1, 'alias minted no second passthrough');
});

test('M860 G1 backend record lookups resolve the full backing-field vocabulary', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 12, height: 12 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);

  for (const field of BACKING_FIELDS) {
    const wrapped = { [field]: HOST_CARRYING_FIELDS.has(field) ? host : el };
    assert.equal(backend.getHostCanvas(wrapped), host, `getHostCanvas({ ${field} }) resolves`);
    assert.equal(backend.getDirtyVersion(wrapped), backend.getDirtyVersion(el), `getDirtyVersion({ ${field} }) matches`);
  }
});

test('M860 r2 backend mutually-wrapping wrappers fail structured, never RangeError', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const a = {};
  const b = {};
  a.canvasEl = b;
  b.canvasEl = a;
  assert.throws(
    () => backend.getContext(a, '2d'),
    (err) => !(err instanceof RangeError) && err.code === CODES.INVALID_ELEMENT,
    'mutual wrappers answer the structured INVALID_ELEMENT error',
  );
  const self = {};
  self.canvasEl = self;
  assert.throws(
    () => backend.getContext(self, '2d'),
    (err) => !(err instanceof RangeError) && err.code === CODES.INVALID_ELEMENT,
    'self-wrapping input fails structured',
  );
  const cycle = {};
  const rawCycle = { __raw: cycle };
  cycle.__raw = rawCycle;
  assert.throws(
    () => backend.getContext(rawCycle, '2d'),
    (err) => !(err instanceof RangeError) && err.code === CODES.INVALID_ELEMENT,
    '__raw mutual cycle fails structured',
  );
  assert.equal(backend.getStats().trackedElements, 0, 'dead wrappers minted no record');
  assert.equal(factory.created.length, 0, 'dead wrappers minted no backing');
});

test('M860 r2 backend multi-field hybrid prefers the tracked field over a dead first field', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 10, height: 10 });
  const ctx = backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  assert.equal(backend.getStats().trackedElements, 1);

  assert.equal(backend.getContext({ canvas: {}, canvasEl: el }, '2d'), ctx, 'dead { canvas } ahead of tracked { canvasEl } returns cached ctx');
  assert.equal(backend.getContext({ canvas: {}, source: host }, '2d'), ctx, 'dead { canvas } ahead of tracked host { source } returns cached ctx');
  assert.equal(backend.getContext({ canvas: { canvasEl: el } }, '2d'), ctx, 'dead-shaped first field resolving to el returns cached ctx');
  assert.equal(backend.getStats().trackedElements, 1, 'hybrid minted no second record');
  assert.equal(factory.created.length, 1, 'hybrid minted no second backing');
});

test('M860 G2 presenter markDirty/dispose/readbacks resolve every backing-field wrapper', () => {
  for (const field of BACKING_FIELDS) {
    const { presenter, canvasB, rB } = setupTwo();
    const wrapped = { [field]: canvasB };
    assert.equal(presenter.getTextureInfo(wrapped).width, 20, `{ ${field} } readback describes B`);
    assert.equal(presenter.getTextureHandle(wrapped), rB.handle, `{ ${field} } handle resolves B`);
    assert.equal(presenter.markDirty(wrapped), true, `markDirty({ ${field} }) dirties B`);
    assert.equal(presenter.dispose(wrapped), true, `dispose({ ${field} }) releases B`);
    assert.equal(presenter.drawReady(rB), false, `{ ${field} } dispose took B down`);
  }
});

test('M860 G2 presenter { entry } / { result } wrappers resolve on every selector surface', () => {
  for (const field of ['entry', 'result']) {
    const { presenter, rA, rB } = setupTwo();
    const wrapped = { [field]: rB };
    assert.equal(presenter.getTextureInfo(wrapped).width, 20, `{ ${field}: rB } info describes B`);
    assert.equal(presenter.getTextureHandle(wrapped), rB.handle, `{ ${field}: rB } handle resolves B`);
    assert.equal(presenter.drawReady(wrapped), true, `{ ${field}: rB } ready`);
    assert.equal(presenter.markDirty(wrapped), true, `markDirty({ ${field}: rB }) dirties B`);
    assert.equal(presenter.dispose(wrapped), true, `dispose({ ${field}: rB }) releases B`);
    assert.equal(presenter.drawReady(rB), false);
    assert.equal(presenter.drawReady(rA), true, 'sibling A untouched');
  }
});

test('M860 G2 guarded wrapped selectors keep naming precedence (stale inner resolves nothing)', () => {
  const { gl, presenter, canvasB, rB } = setupTwo();
  const stale = gl.createTexture();

  assert.equal(presenter.getTextureInfo({ canvasEl: { entryId: 99999, canvas: canvasB } }).ready, false, 'stale wrapped entryId guards');
  assert.equal(presenter.markDirty({ canvasEl: { entryId: 99999 } }), false);
  assert.equal(presenter.getTextureInfo({ entry: { entryId: 99999, handle: rB.handle } }).ready, false, 'stale wrapped entryId decides over its live handle');
  assert.equal(presenter.getTextureInfo({ handle: stale }).ready, false, 'bare stale handle stays not-ready');
  assert.equal(presenter.getTextureInfo({ entry: { entryId: rB.entryId, canvasEl: canvasB } }).width, 20);
});

test('M860 G3 legacy draw({ handle }) resolves wrapper-shaped handles to their entry', () => {
  const { presenter, canvasB, rA, rB } = setupTwo();
  const seen = [];
  const drawFn = (handle, info) => { seen.push({ handle, width: info.width }); return 'ok'; };

  for (const [label, handle] of [
    ['{ entry: rB }', { entry: rB }],
    ['{ result: rB }', { result: rB }],
    ['{ canvasEl: canvasB }', { canvasEl: canvasB }],
    ['{ mainCanvas: canvasB }', { mainCanvas: canvasB }],
    ['{ handle: rB } (upload result as handle field)', { handle: rB }],
  ]) {
    seen.length = 0;
    assert.equal(presenter.draw({ drawFn, handle }), 'ok', `${label} draws`);
    assert.equal(seen.at(-1).handle, rB.handle, `${label} resolves B live handle`);
    assert.equal(seen.at(-1).width, 20, `${label} pairs B info`);
  }

  let quadHandle = null;
  presenter.draw({ renderer: { drawTextureQuad: (h) => { quadHandle = h; } }, handle: { entry: rB } });
  assert.equal(quadHandle, rB.handle, 'drawTextureQuad receives B handle from { entry } wrapper');

  presenter.draw({ drawFn });
  assert.equal(seen.at(-1).handle, rA.handle);
  assert.equal(seen.at(-1).width, 10);
});

test('M860 G2/G3 mutually-wrapping selector objects resolve without hanging', () => {
  const { presenter, canvasB, rB } = setupTwo();
  const a = {};
  const b = { canvasEl: a };
  a.canvasEl = b;
  a.entry = b;
  assert.equal(presenter.getTextureInfo(a).ready, false);
  assert.equal(presenter.markDirty(a), false);
  const c = { canvasEl: canvasB };
  c.entry = c;
  assert.equal(presenter.getTextureInfo(c).width, 20, 'self-wrapping valid selector still resolves B');
  assert.equal(presenter.drawReady(rB), true);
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


function setupTwoQuad() {
  const gl = createQuadGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(20, 20);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  return { gl, presenter, canvasA, canvasB, rA, rB };
}

test('M860 G4 built-in draw binds the entry named by explicit selectors', () => {
  const { presenter, rA, rB } = setupTwoQuad();

  for (const [label, opts] of [
    ['{ entryId }', { entryId: rB.entryId }],
    ['{ entryId, upload:false }', { entryId: rB.entryId, upload: false }],
    ['{ texId }', { texId: rB.texId }],
    ['{ handle: live handle }', { handle: rB.handle }],
    ['{ handle: upload result }', { handle: rB }],
    ['{ texture }', { texture: rB.texture }],
    ['{ entry: rB }', { entry: rB }],
    ['{ result: rB }', { result: rB }],
    ['{ key: "", entryId }', { key: '', entryId: rB.entryId }],
  ]) {
    const res = presenter.drawBuiltIn(opts);
    assert.equal(res.handle, rB.handle, `${label} binds B`);
    assert.equal(res.width, 20, `${label} reports B width`);
  }

  assert.equal(presenter.drawBuiltIn({}).handle, rA.handle, 'no selector keeps the primary');
  assert.equal(
    presenter.present({ presenter, viewport: [0, 0, 10, 10] }).handle,
    rA.handle,
    'present-context draw without a selector keeps the primary',
  );
});

test('M860 G4 built-in draw explicit unmatched selectors are TEXTURE_NOT_READY, never primary', () => {
  const { gl, presenter, rB } = setupTwoQuad();
  const staleHandle = gl.createTexture();
  const staleTex = gl.createTexture();
  assert.equal(presenter.dispose(rB), true);
  const drawsBefore = gl.draws.length;

  for (const [label, opts] of [
    ['stale { entryId }', { entryId: 99999 }],
    ['stale { texId }', { texId: 99999 }],
    ['stale { handle }', { handle: staleHandle }],
    ['stale { texture }', { texture: staleTex }],
    ['disposed upload result as handle', { handle: rB }],
  ]) {
    assert.throws(
      () => presenter.drawBuiltIn(opts),
      (err) => err.code === 'ERR_AIR_CANVAS_TEXTURE_NOT_READY',
      `${label} fails TEXTURE_NOT_READY`,
    );
  }
  assert.equal(gl.draws.length, drawsBefore, 'no stale selector reached the GL draw');
});

test('M860 G4 built-in textureHandle/glTexture remain outright raw-handle overrides', () => {
  const { presenter, canvasA, rA, rB } = setupTwoQuad();

  assert.equal(presenter.drawBuiltIn({ textureHandle: rB.handle }).handle, rB.handle, 'textureHandle override binds B handle');
  assert.equal(presenter.drawBuiltIn({ glTexture: rB.handle }).handle, rB.handle, 'glTexture override binds B handle');
  assert.equal(
    presenter.drawBuiltIn({ textureHandle: rA.handle, entryId: rB.entryId }).handle,
    rA.handle,
    'textureHandle wins over entryId selector',
  );
  assert.equal(
    presenter.drawBuiltIn({ canvasEl: canvasA, entryId: rB.entryId }).handle,
    rA.handle,
    'explicit backing entry wins over a conflicting selector',
  );
});

test('M860 G4 drawFn drawBuiltIn bridge forwards the outer draw selection', () => {
  const { presenter, rA, rB } = setupTwoQuad();

  const out = presenter.draw({
    drawFn: (handle, info, opts) => {
      assert.equal(handle, rB.handle, 'drawFn receives B handle');
      assert.equal(info.width, 20, 'drawFn receives B info');
      return opts.drawBuiltIn({});
    },
    handle: rB,
  });
  assert.equal(out.handle, rB.handle, 'bridge binds B, not the primary');
  assert.equal(out.width, 20);

  const out2 = presenter.draw({
    drawFn: (handle, info, opts) => opts.drawBuiltIn({}),
    handle: { entryId: rB.entryId },
  });
  assert.equal(out2.handle, rB.handle, '{ entryId } outer selection forwards to the bridge');

  const out3 = presenter.draw({
    drawFn: (handle, info, opts) => opts.drawBuiltIn({ textureHandle: rA.handle }),
    handle: rB,
  });
  assert.equal(out3.handle, rA.handle, 'inner textureHandle override wins over forwarded selection');

  const out4 = presenter.draw({ drawFn: (handle, info, opts) => opts.drawBuiltIn({}), rect: [0, 0, 10, 10] });
  assert.equal(out4.handle, rA.handle, 'no outer selection keeps the primary bridge draw');
});
