// M1269 texture-presenter-dirty: repeated-draw dirty semantics + UNPACK restore.
// Self-contained mock GL — no shared helpers.mjs import (keeps this file
// independent of fixture changes under concurrent wave-24 work).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';

const C = Object.freeze({
  TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0, MAX_TEXTURE_SIZE: 0x0d33,
  TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601, NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812f, REPEAT: 0x2900,
  RGBA: 0x1908, RGBA8: 0x8058, R8: 0x8229, RED: 0x1903,
  UNSIGNED_BYTE: 0x1401, UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4, UNPACK_SKIP_ROWS: 0x0cf6,
  VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005, CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5, ARRAY_BUFFER_BINDING: 0x8894,
  VIEWPORT: 0x0ba2, BLEND: 0x0be2, DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11, ONE: 0x0001, ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006, BLEND_SRC_RGB: 0x80c9, BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb, BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009, BLEND_EQUATION_ALPHA: 0x883d, SCISSOR_BOX: 0x0c10,
});
const UNPACK_KEYS = [
  C.UNPACK_ALIGNMENT, C.UNPACK_FLIP_Y_WEBGL, C.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
  C.UNPACK_SKIP_PIXELS, C.UNPACK_SKIP_ROWS,
];

function createMockGL(initialUnpack = {}) {
  const calls = [];
  const textures = [];
  const boundByUnit = new Map();
  const store = new Map([
    [C.UNPACK_ALIGNMENT, 4], [C.UNPACK_SKIP_PIXELS, 0], [C.UNPACK_SKIP_ROWS, 0],
    [C.UNPACK_FLIP_Y_WEBGL, false], [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  for (const [k, v] of Object.entries(initialUnpack)) store.set(Number(k), v);
  let activeUnit = 0, nextHandleId = 1, nextObjId = 1;
  let failNextSub = null;
  const viewportState = [0, 0, 800, 600];
  const caps = new Map();
  const gl = {
    ...C, calls, textures, boundByUnit, pixelStore: store,
    drawingBufferWidth: 800, drawingBufferHeight: 600,
    get activeUnit() { return activeUnit; },
    callsTo(m) { return calls.filter((c) => c.method === m); },
    resetCalls() { calls.length = 0; },
    injectSubImageFailure(err) { failNextSub = err || new Error('injected texSubImage2D failure'); },
    createTexture() {
      calls.push({ method: 'createTexture', args: [], activeUnit });
      const h = { handleId: nextHandleId++, deleted: false, immutable: false, storage: null, params: {}, subUploads: [] };
      textures.push(h); return h;
    },
    deleteTexture(h) {
      calls.push({ method: 'deleteTexture', args: [h], activeUnit });
      if (h) h.deleted = true;
      for (const [u, b] of boundByUnit.entries()) if (b === h) boundByUnit.set(u, null);
    },
    activeTexture(unitEnum) {
      calls.push({ method: 'activeTexture', args: [unitEnum], activeUnit });
      if (typeof unitEnum !== 'number' || unitEnum < C.TEXTURE0 || unitEnum >= C.TEXTURE0 + 32) {
        throw new Error(`mock gl: invalid activeTexture ${String(unitEnum)}`);
      }
      activeUnit = unitEnum - C.TEXTURE0;
    },
    bindTexture(target, h) {
      calls.push({ method: 'bindTexture', args: [target, h], activeUnit });
      if (target !== C.TEXTURE_2D) throw new Error(`mock gl: bindTexture target ${String(target)}`);
      if (h && h.deleted) throw new Error('mock gl: bindTexture deleted handle');
      boundByUnit.set(activeUnit, h || null);
    },
    getParameter(pname) {
      calls.push({ method: 'getParameter', args: [pname], activeUnit });
      switch (pname) {
        case C.ACTIVE_TEXTURE: return C.TEXTURE0 + activeUnit;
        case C.TEXTURE_BINDING_2D: return boundByUnit.get(activeUnit) || null;
        case C.UNPACK_ALIGNMENT: case C.UNPACK_SKIP_PIXELS: case C.UNPACK_SKIP_ROWS:
        case C.UNPACK_FLIP_Y_WEBGL: case C.UNPACK_PREMULTIPLY_ALPHA_WEBGL:
          return store.get(pname);
        case C.MAX_TEXTURE_SIZE: return 4096;
        case C.VIEWPORT: return Int32Array.from(viewportState);
        case C.CURRENT_PROGRAM: return gl.__program || null;
        case C.VERTEX_ARRAY_BINDING: return gl.__vao || null;
        case C.ARRAY_BUFFER_BINDING: return gl.__buffer || null;
        case C.BLEND_SRC_RGB: return C.ONE;
        case C.BLEND_DST_RGB: return C.ONE_MINUS_SRC_ALPHA;
        case C.BLEND_SRC_ALPHA: return C.ONE;
        case C.BLEND_DST_ALPHA: return C.ONE_MINUS_SRC_ALPHA;
        case C.BLEND_EQUATION_RGB: return C.FUNC_ADD;
        case C.BLEND_EQUATION_ALPHA: return C.FUNC_ADD;
        case C.SCISSOR_BOX: return Int32Array.from(viewportState);
        default: return null;
      }
    },
    pixelStorei(pname, value) {
      calls.push({ method: 'pixelStorei', args: [pname, value], activeUnit });
      if (!store.has(pname)) throw new Error(`mock gl: unsupported pixelStorei ${String(pname)}`);
      if (pname === C.UNPACK_ALIGNMENT && ![1, 2, 4, 8].includes(value)) {
        throw new Error(`mock gl: invalid UNPACK_ALIGNMENT ${String(value)}`);
      }
      store.set(pname, value);
    },
    texParameteri(target, pname, value) {
      calls.push({ method: 'texParameteri', args: [target, pname, value], activeUnit });
      const b = boundByUnit.get(activeUnit);
      if (!b || b.deleted) throw new Error('mock gl: texParameteri without bound texture');
      b.params[pname] = value;
    },
    texStorage2D(target, levels, internalformat, width, height) {
      calls.push({ method: 'texStorage2D', args: [target, levels, internalformat, width, height], activeUnit });
      const b = boundByUnit.get(activeUnit);
      if (!b || b.deleted) throw new Error('mock gl: texStorage2D without bound texture');
      if (b.immutable) throw new Error('mock gl: texStorage2D on immutable texture');
      if (internalformat !== C.RGBA8 && internalformat !== C.R8) throw new Error(`mock gl: internalformat ${String(internalformat)}`);
      b.immutable = true; b.storage = { levels, internalformat, width, height };
    },
    texSubImage2D(target, level, ...rest) {
      calls.push({ method: 'texSubImage2D', args: [target, level, ...rest], activeUnit });
      if (failNextSub) { const e = failNextSub; failNextSub = null; throw e; }
      const b = boundByUnit.get(activeUnit);
      if (!b || b.deleted || !b.immutable || !b.storage) throw new Error('mock gl: texSubImage2D before texStorage2D');
      if (rest.length !== 5 && rest.length !== 7) throw new Error(`mock gl: texSubImage2D arg count ${rest.length + 2}`);
      const source = rest[rest.length - 1];
      if (!source || typeof source.width !== 'number' || typeof source.height !== 'number') {
        throw new Error('mock gl: texSubImage2D source needs numeric width/height');
      }
      b.subUploads.push({
        overload: rest.length === 5 ? '7-arg' : '9-arg',
        x: rest[0], y: rest[1],
        width: rest.length === 5 ? source.width : rest[2],
        height: rest.length === 5 ? source.height : rest[3],
        source, unpack: Object.fromEntries(store), activeUnit,
      });
    },
    texImage2D() { calls.push({ method: 'texImage2D', args: [...arguments], activeUnit }); },
    // Built-in quad surface (present()/draw path).
    viewport(x, y, w, h) { calls.push({ method: 'viewport', args: [x, y, w, h], activeUnit }); viewportState.length = 0; viewportState.push(x, y, w, h); },
    drawArrays(mode, first, count) { calls.push({ method: 'drawArrays', args: [mode, first, count], activeUnit }); },
    useProgram(p) { calls.push({ method: 'useProgram', args: [p], activeUnit }); gl.__program = p; },
    getUniformLocation(program, name) { calls.push({ method: 'getUniformLocation', args: [program, name], activeUnit }); return { name }; },
    uniform1i(loc, v) { calls.push({ method: 'uniform1i', args: [loc, v], activeUnit }); },
    uniform1f(loc, v) { calls.push({ method: 'uniform1f', args: [loc, v], activeUnit }); },
    uniform4f(loc, a, b, c, d) { calls.push({ method: 'uniform4f', args: [loc, a, b, c, d], activeUnit }); },
    enable(cap) { calls.push({ method: 'enable', args: [cap], activeUnit }); caps.set(cap, true); },
    disable(cap) { calls.push({ method: 'disable', args: [cap], activeUnit }); caps.set(cap, false); },
    isEnabled(cap) { return Boolean(caps.get(cap)); },
    blendFunc(s, d) { calls.push({ method: 'blendFunc', args: [s, d], activeUnit }); },
    blendFuncSeparate(a, b, c, d) { calls.push({ method: 'blendFuncSeparate', args: [a, b, c, d], activeUnit }); },
    blendEquation(m) { calls.push({ method: 'blendEquation', args: [m], activeUnit }); },
    blendEquationSeparate(a, b) { calls.push({ method: 'blendEquationSeparate', args: [a, b], activeUnit }); },
    scissor(x, y, w, h) { calls.push({ method: 'scissor', args: [x, y, w, h], activeUnit }); },
    createProgram() { calls.push({ method: 'createProgram', args: [], activeUnit }); return { id: nextObjId++ }; },
    createShader() { calls.push({ method: 'createShader', args: [], activeUnit }); return { id: nextObjId++ }; },
    shaderSource() {}, compileShader() {}, attachShader() {}, linkProgram() {},
    detachShader() {}, deleteShader() {}, deleteProgram() {},
    getShaderParameter() { return true; }, getProgramParameter() { return true; },
    getShaderInfoLog() { return ''; }, getProgramInfoLog() { return ''; },
    createBuffer() { calls.push({ method: 'createBuffer', args: [], activeUnit }); const b = { id: nextObjId++ }; gl.__buffer = b; return b; },
    bindBuffer(target, b) { calls.push({ method: 'bindBuffer', args: [target, b], activeUnit }); if (target === C.ARRAY_BUFFER) gl.__buffer = b; },
    bufferData() {}, deleteBuffer() {},
    createVertexArray() { calls.push({ method: 'createVertexArray', args: [], activeUnit }); const v = { id: nextObjId++ }; gl.__vao = v; return v; },
    bindVertexArray(v) { calls.push({ method: 'bindVertexArray', args: [v], activeUnit }); gl.__vao = v; },
    deleteVertexArray() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {},
    bindAttribLocation() {},
  };
  return gl;
}

function createHostCanvas(width = 64, height = 48) {
  const canvas = {
    tagName: 'CANVAS', width, height, _drawVersion: 0,
    getContext() { return canvas._ctx || (canvas._ctx = createCtx(canvas)); },
  };
  return canvas;
}
function createCtx(canvas) {
  const ctx = {
    canvas, ops: [],
    getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
  };
  for (const name of ['fillRect', 'clearRect', 'fillText', 'drawImage', 'putImageData']) {
    ctx[name] = (...a) => { ctx.ops.push({ name, args: a }); canvas._drawVersion += 1; };
  }
  return ctx;
}

function unpackState(store) {
  return {
    alignment: store.get(C.UNPACK_ALIGNMENT),
    flipY: store.get(C.UNPACK_FLIP_Y_WEBGL),
    premul: store.get(C.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
    skipPixels: store.get(C.UNPACK_SKIP_PIXELS),
    skipRows: store.get(C.UNPACK_SKIP_ROWS),
  };
}
function assertUnpackRestored(store, before, msg) {
  assert.deepEqual(unpackState(store), before, msg || 'UNPACK_* pixelStore state must be restored after presenter upload');
}
function setCallerUnpack(gl, { alignment = 8, flipY = true, premul = true, skipPixels = 7, skipRows = 9 } = {}) {
  gl.pixelStorei(C.UNPACK_ALIGNMENT, alignment);
  gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, flipY);
  gl.pixelStorei(C.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premul);
  gl.pixelStorei(C.UNPACK_SKIP_PIXELS, skipPixels);
  gl.pixelStorei(C.UNPACK_SKIP_ROWS, skipRows);
  return { alignment, flipY, premul, skipPixels, skipRows };
}

// ---------------------------------------------------------------- (a)/(b)/(c) dirty
test('dirty: first upload -> texSubImage2D once with current source; no-op present -> no redundant upload; new draw -> MUST re-upload', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createHostCanvas(64, 48);
  canvas._ctx = createCtx(canvas);
  canvas.__drawVersion = () => canvas._drawVersion;

  const r1 = presenter.upload(canvas);
  assert.equal(r1.ok, true); assert.equal(r1.uploaded, true);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D')[0].args.length, 7, '7-arg source overload');
  assert.equal(gl.callsTo('texSubImage2D')[0].args[6], canvas, 'source is the current canvas');
  assert.equal(gl.callsTo('texStorage2D').length, 1);

  // (b) no new draw -> no redundant upload
  const r2 = presenter.upload(canvas);
  assert.equal(r2.uploaded, false); assert.equal(r2.reason, 'unchanged');
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'no redundant texSubImage2D without new draw');
  assert.equal(presenter.getStats().skippedUnchanged, 1);

  // (c) new draw bumps version -> MUST upload again (dirty not stuck false)
  canvas._ctx.fillRect(0, 0, 8, 8);
  const r3 = presenter.upload(canvas);
  assert.equal(r3.uploaded, true, 'new draw after present MUST re-upload');
  assert.equal(r3.reason, 'uploaded');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(gl.callsTo('texStorage2D').length, 1, 'same size reuses immutable storage');

  // and the immediately following no-draw present skips again
  const r4 = presenter.upload(canvas);
  assert.equal(r4.uploaded, false);
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
});

test('dirty: markDirty forces next upload even when version token unchanged, exactly once', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createHostCanvas(32, 32);
  canvas.__drawVersion = () => canvas._drawVersion;

  presenter.upload(canvas);
  assert.equal(presenter.markDirty(canvas), true);
  const r = presenter.upload(canvas);
  assert.equal(r.uploaded, true, 'markDirty must force a re-upload');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  const r2 = presenter.upload(canvas);
  assert.equal(r2.uploaded, false, 'forceNextUpload consumed after successful upload');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
});

test('dirty: explicit frameId/version boundaries — same token skips, next token uploads, string token works', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createHostCanvas(16, 16);
  presenter.upload(canvas, { frameId: 10 });
  assert.equal(presenter.upload(canvas, { frameId: 10 }).uploaded, false);
  assert.equal(presenter.upload(canvas, { frameId: 11 }).uploaded, true);
  assert.equal(presenter.upload(canvas, 11).uploaded, false, 'positional shorthand same frameId skips');
  assert.equal(presenter.upload(canvas, { frameId: 'f2' }).uploaded, true);
  assert.equal(presenter.upload(canvas, { version: 'f2' }).uploaded, false, 'version alias shares the explicit token');
  assert.equal(gl.callsTo('texSubImage2D').length, 3);
});

test('dirty: failed texSubImage2D keeps dirty (forceNextUpload) so next present retries the upload', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createHostCanvas(24, 24);
  canvas.__drawVersion = () => canvas._drawVersion;
  presenter.upload(canvas);
  canvas._ctx.fillRect(0, 0, 4, 4); // version bump
  gl.injectSubImageFailure(new Error('boom'));
  assert.throws(() => presenter.upload(canvas), (err) => err.code === CODES.UPLOAD_FAILED);
  assert.equal(gl.callsTo('texSubImage2D').length, 2, 'failed attempt recorded');
  // No new draw, but the failed upload must not be forgotten:
  const retry = presenter.upload(canvas);
  assert.equal(retry.uploaded, true, 'retry after failed upload MUST upload (dirty not cleared on failure)');
  assert.equal(gl.callsTo('texSubImage2D').length, 3);
});

// ---------------------------------------------------------------- (d) UNPACK restore
test('unpack: flipY/premultiply presenter restores caller UNPACK_FLIP_Y/PREMULTIPLY/ALIGNMENT/SKIP_* after first (allocate) upload', () => {
  const gl = createMockGL();
  const before = setCallerUnpack(gl);
  const presenter = createCanvasTexturePresenter({ gl, flipY: true, premultiplyAlpha: true });
  presenter.upload(createHostCanvas(20, 20), { frameId: 1 });
  // During upload the presenter must have applied its own contract...
  const during = gl.textures[0].subUploads[0].unpack;
  assert.equal(during[C.UNPACK_FLIP_Y_WEBGL], true);
  assert.equal(during[C.UNPACK_PREMULTIPLY_ALPHA_WEBGL], true);
  assert.equal(during[C.UNPACK_ALIGNMENT], 1);
  assert.equal(during[C.UNPACK_SKIP_PIXELS], 0);
  assert.equal(during[C.UNPACK_SKIP_ROWS], 0);
  // ...and afterwards the caller's (Three.js-visible) state is intact.
  assertUnpackRestored(gl.pixelStore, before, 'presenter must not leak UNPACK_FLIP_Y/PREMUL/ALIGNMENT=1 into subsequent caller/Three.js uploads');
});

test('unpack: default presenter (flipY:false) restores caller true/true/8/7/9 after re-upload (second uploadSource path)', () => {
  const gl = createMockGL();
  const canvas = createHostCanvas(20, 20);
  const presenter = createCanvasTexturePresenter({ gl }); // flipY false, premul false
  presenter.upload(canvas, { frameId: 1 });
  const before = setCallerUnpack(gl);
  const r = presenter.upload(canvas, { frameId: 2 }); // exercises uploadSource(), not allocateStorage()
  assert.equal(r.uploaded, true);
  const during = gl.textures[0].subUploads[1].unpack;
  assert.equal(during[C.UNPACK_FLIP_Y_WEBGL], false);
  assert.equal(during[C.UNPACK_PREMULTIPLY_ALPHA_WEBGL], false);
  assert.equal(during[C.UNPACK_ALIGNMENT], 1);
  assertUnpackRestored(gl.pixelStore, before, 'uploadSource must restore caller UNPACK state');
});

test('unpack: resize reallocation also restores caller UNPACK state', () => {
  const gl = createMockGL();
  const canvas = createHostCanvas(20, 20);
  const presenter = createCanvasTexturePresenter({ gl, flipY: true });
  presenter.upload(canvas, { frameId: 1 });
  const before = setCallerUnpack(gl);
  canvas.width = 40; canvas.height = 10;
  const r = presenter.upload(canvas, { frameId: 2 });
  assert.equal(r.uploaded, true); assert.equal(r.reason, 'resized');
  assertUnpackRestored(gl.pixelStore, before);
});

test('unpack: failed upload restores caller UNPACK state (finally), and next retry also restores', () => {
  const gl = createMockGL();
  const canvas = createHostCanvas(16, 16);
  const presenter = createCanvasTexturePresenter({ gl, flipY: true, premultiplyAlpha: true });
  const before = setCallerUnpack(gl);
  gl.injectSubImageFailure(new Error('boom'));
  assert.throws(() => presenter.upload(canvas, { frameId: 1 }), (err) => err.code === CODES.UPLOAD_FAILED);
  assertUnpackRestored(gl.pixelStore, before, 'UNPACK must be restored even when texSubImage2D throws');
  const r = presenter.upload(canvas, { frameId: 2 });
  assert.equal(r.uploaded, true);
  assertUnpackRestored(gl.pixelStore, before);
});

test('unpack: present()/draw built-in path that uploads also restores caller UNPACK state', () => {
  const gl = createMockGL();
  const canvas = createHostCanvas(32, 32);
  const presenter = createCanvasTexturePresenter({ gl, flipY: true, premultiplyAlpha: true });
  const before = setCallerUnpack(gl);
  const out = presenter.present({ builtIn: true, source: canvas, gl });
  assert.equal(out.ok, true);
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'present uploaded the explicit backing');
  assertUnpackRestored(gl.pixelStore, before, 'present() auto-upload must not leak UNPACK state to Three.js');
});

test('unpack: missing or throwing gl.getParameter fails closed with GL_REQUIRED and never uploads (ADR-037)', () => {
  const canvas = createHostCanvas(10, 10);
  const missingGl = createMockGL();
  missingGl.getParameter = undefined;
  const missingPresenter = createCanvasTexturePresenter({ gl: missingGl, flipY: true, premultiplyAlpha: true });
  assert.throws(
    () => missingPresenter.upload(canvas, { frameId: 1 }),
    (err) => err.name === 'AirCanvasHostError' && err.code === CODES.GL_REQUIRED,
  );
  assert.equal(missingGl.callsTo('texSubImage2D').length, 0, 'no upload proceeds on fallback snapshot path');

  const throwingGl = createMockGL();
  const raw = new Error('getParameter context lost');
  throwingGl.getParameter = () => { throw raw; };
  const throwingPresenter = createCanvasTexturePresenter({ gl: throwingGl, flipY: true, premultiplyAlpha: true });
  assert.throws(
    () => throwingPresenter.upload(canvas, { frameId: 1 }),
    (err) => err.name === 'AirCanvasHostError' && err.code === CODES.GL_REQUIRED && err.cause === raw,
  );
  assert.equal(throwingGl.callsTo('texSubImage2D').length, 0);
});

test('dirty+unpack: dirtyVersion numeric canvas signal (documented in header) is honored', () => {
  const gl = createMockGL();
  const canvas = createHostCanvas(16, 16);
  canvas.dirtyVersion = 3;
  const presenter = createCanvasTexturePresenter({ gl });
  assert.equal(presenter.upload(canvas).uploaded, true);
  assert.equal(presenter.upload(canvas).uploaded, false, 'same dirtyVersion skips');
  canvas.dirtyVersion = 4;
  assert.equal(presenter.upload(canvas).uploaded, true, 'bumped dirtyVersion re-uploads');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
});
