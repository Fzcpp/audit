import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-canvas-host/texture-presenter.mjs', import.meta.url);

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
  UNSIGNED_BYTE: 0x1401,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  VIEWPORT: 0x0ba2,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005,
});

function createStrictGl() {
  const calls = [];
  const store = new Map([
    [C.UNPACK_ALIGNMENT, 4],
    [C.UNPACK_FLIP_Y_WEBGL, false],
    [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [C.UNPACK_SKIP_PIXELS, 0],
    [C.UNPACK_SKIP_ROWS, 0],
  ]);
  let activeUnit = 0;
  let nextId = 1;
  const boundByUnit = new Map();
  const viewport = [0, 0, 640, 480];
  const caps = new Map();
  const gl = {
    ...C,
    drawingBufferWidth: 640,
    drawingBufferHeight: 480,
    calls,
    get activeUnit() { return activeUnit; },
    callsTo(method) { return calls.filter((c) => c.method === method); },
    createTexture() {
      const tex = { id: nextId++, deleted: false };
      calls.push({ method: 'createTexture', args: [] });
      return tex;
    },
    deleteTexture(tex) { if (tex) tex.deleted = true; },
    activeTexture(unitEnum) { activeUnit = unitEnum - C.TEXTURE0; },
    bindTexture(target, tex) {
      assert.equal(target, C.TEXTURE_2D);
      boundByUnit.set(activeUnit, tex || null);
    },
    getParameter(pname) {
      if (pname === C.ACTIVE_TEXTURE) return C.TEXTURE0 + activeUnit;
      if (pname === C.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) || null;
      if (pname === C.MAX_TEXTURE_SIZE) return 4096;
      if (pname === C.VIEWPORT) return viewport.slice();
      if (store.has(pname)) return store.get(pname);
      return null;
    },
    pixelStorei(pname, value) { store.set(pname, value); },
    texParameteri() {},
    texStorage2D(target, levels, internalFormat, width, height) {
      const tex = boundByUnit.get(activeUnit);
      assert.ok(tex, 'texStorage2D requires bound texture');
      tex.storage = { levels, internalFormat, width, height };
    },
    texSubImage2D(...args) {
      calls.push({ method: 'texSubImage2D', args });
      const tex = boundByUnit.get(activeUnit);
      assert.ok(tex && tex.storage, 'texSubImage2D requires allocated storage');
    },
    isEnabled(cap) { return Boolean(caps.get(cap)); },
    enable(cap) { caps.set(cap, true); },
    disable(cap) { caps.set(cap, false); },
    createShader() { return { compiled: true }; },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() { return true; },
    getShaderInfoLog() { return ''; },
    deleteShader() {},
    createProgram() { return { linked: true, values: new Map() }; },
    attachShader() {},
    linkProgram() {},
    getProgramParameter() { return true; },
    getProgramInfoLog() { return ''; },
    deleteProgram() {},
    useProgram() {},
    getUniformLocation(program, name) { return { program, name }; },
    uniform1i() {},
    uniform1f() {},
    uniform4f() {},
    createBuffer() { return {}; },
    deleteBuffer() {},
    bindBuffer() {},
    bufferData() {},
    createVertexArray() { return {}; },
    bindVertexArray() {},
    deleteVertexArray() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    viewport() {},
    scissor() {},
    blendFunc() {},
    blendFuncSeparate() {},
    blendEquation() {},
    blendEquationSeparate() {},
    drawArrays(...args) { calls.push({ method: 'drawArrays', args }); },
    detachShader() {},
    bindAttribLocation() {},
  };
  return gl;
}

function createFakeCanvas(width = 64, height = 48) {
  const ctx = {
    canvas: null,
    getImageData(x, y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
  };
  const canvas = {
    tagName: 'CANVAS',
    width,
    height,
    getContext(kind) { return kind === '2d' ? ctx : null; },
  };
  ctx.canvas = canvas;
  return canvas;
}

test('ADR-037 source has no swallow catches, FALLBACK_GL, or cached-backing fallback tables and base SHA resolves', () => {
  const source = readFileSync(fileURLToPath(SRC_URL), 'utf8');
  assert.equal(/\r/.test(source), false, 'pure LF line endings');
  assert.equal(/catch\s*\{\s*\}/.test(source), false, 'no empty catch blocks');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\/\*[\s\S]*?\*\/\s*\}/.test(source), false, 'no comment-only catches');
  assert.equal(source.includes('FALLBACK_GL'), false, 'FALLBACK_GL table removed');
  assert.equal(source.includes('lastKnownBacking'), false, 'lastKnownBacking cache removed');
  assert.equal(source.includes('lastKnownBackendElement'), false, 'lastKnownBackendElement cache removed');
  assert.ok(BASE_SHA.length === 40);
});

test('ADR-037 normal dirty optimization contract preserved: unchanged version token skips redundant upload', () => {
  const gl = createStrictGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createFakeCanvas(32, 32);
  canvas.__drawVersion = () => 7;
  const r1 = presenter.upload(canvas);
  assert.equal(r1.uploaded, true);
  const r2 = presenter.upload(canvas);
  assert.equal(r2.uploaded, false);
  assert.equal(r2.reason, 'unchanged');
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'unchanged skip is optimization, not fallback');
});

test('mutation negative: peekDirtyRect throw fails closed with cause and NEVER falls back to full-canvas upload', () => {
  const gl = createStrictGl();
  const canvas = createFakeCanvas(64, 64);
  const ctx = canvas.getContext('2d');
  const el = {};
  const raw = new Error('peekDirtyRect boom');
  let resets = 0;
  const backend = {
    getOrCreateHostCanvas() { return canvas; },
    getDirtyVersion() { return el.v; },
    peekDirtyRect() { if (el.v > 1) throw raw; return { x: 0, y: 0, width: 4, height: 4 }; },
    getRawContext2D() { return ctx; },
    resetDirtyRects() { resets += 1; },
  };
  const presenter = createCanvasTexturePresenter({ gl, backend });
  el.v = 1;
  presenter.upload(el);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  el.v = 2;

  assert.throws(
    () => presenter.upload(el),
    (err) => {
      assert.equal(err.name, 'AirCanvasHostError');
      assert.equal(err.code, CODES.UPLOAD_FAILED);
      assert.equal(err.cause, raw);
      return true;
    },
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'fallback full upload NEVER invoked after peekDirtyRect failure');
  assert.equal(resets, 1, 'dirty rect never reset on failed upload');
});

test('mutation negative: getImageData throw fails closed with cause and NEVER falls back to full upload', () => {
  const gl = createStrictGl();
  const canvas = createFakeCanvas(64, 64);
  const ctx = canvas.getContext('2d');
  const raw = new Error('getImageData tainted');
  const origGetImageData = ctx.getImageData;
  let resets = 0;
  const backend = {
    getOrCreateHostCanvas() { return canvas; },
    getDirtyVersion(el) { return el.v; },
    peekDirtyRect() { return { x: 1, y: 1, width: 8, height: 8 }; },
    getRawContext2D() { return ctx; },
    resetDirtyRects() { resets += 1; },
  };
  const el = { v: 1 };
  const presenter = createCanvasTexturePresenter({ gl, backend });
  presenter.upload(el);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(resets, 1);
  ctx.getImageData = () => { throw raw; };
  void origGetImageData;

  el.v = 2;
  assert.throws(
    () => presenter.upload(el),
    (err) => err.code === CODES.UPLOAD_FAILED && err.cause === raw,
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'full-canvas upload fallback NEVER invoked');
  assert.equal(resets, 1);
});

test('mutation negative: getDirtyVersion DISPOSED or plain throw never falls through to __drawVersion or always-upload', () => {
  for (const failure of [new Error('version boom'), Object.assign(new Error('backend gone'), { code: CODES.DISPOSED })]) {
    const gl = createStrictGl();
    let drawVersionReads = 0;
    const canvas = createFakeCanvas(16, 16);
    canvas.__drawVersion = () => { drawVersionReads += 1; return 99; };
    const el = {};
    let dirtyCalls = 0;
    let armed = false;
    const backend = {
      getOrCreateHostCanvas() { return canvas; },
      getDirtyVersion() {
        dirtyCalls += 1;
        if (armed) throw failure;
        return 1;
      },
    };
    const presenter = createCanvasTexturePresenter({ gl, backend });
    presenter.upload(el);
    armed = true;
    assert.equal(gl.callsTo('texSubImage2D').length, 1);
    assert.throws(
      () => presenter.upload(el),
      (err) => err.code === CODES.UPLOAD_FAILED && err.cause === failure,
    );
    assert.equal(dirtyCalls, 2, 'dirtyCalls counted');
    assert.equal(drawVersionReads, 0, 'never falls through to canvas.__drawVersion');
    assert.equal(gl.callsTo('texSubImage2D').length, 1, 'always-upload fallback NEVER invoked');
  }
});

test('mutation negative: disposed backend syncElement/getHostCanvas never resurrects cached backing', () => {
  const gl = createStrictGl();
  const canvas = createFakeCanvas(16, 16);
  const el = {};
  const disposedErr = Object.assign(new Error('backend disposed'), { code: CODES.DISPOSED });
  let disposed = false;
  const backend = {
    syncElement() { if (disposed) throw disposedErr; },
    getOrCreateHostCanvas() { if (disposed) throw disposedErr; return canvas; },
    getHostCanvas() { if (disposed) throw disposedErr; return canvas; },
    getDirtyVersion() { return 1; },
    getCanvasElements() { if (disposed) throw disposedErr; return [el]; },
  };
  const presenter = createCanvasTexturePresenter({ gl, backend });
  presenter.upload(el);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);

  disposed = true;
  assert.throws(() => presenter.upload(el), (err) => err.code === CODES.DISPOSED || (err.code === CODES.UPLOAD_FAILED && err.cause === disposedErr));
  assert.throws(
    () => presenter.uploadAll(backend),
    (err) => err.code === CODES.UPLOAD_FAILED || err.code === CODES.BACKING_UNAVAILABLE,
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'cached backing NEVER re-uploaded after backend dispose');
});

test('mutation negative: injected gl.getParameter throw during built-in draw viewport fails typed and NEVER presents stale texture', () => {
  const gl = createStrictGl();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeCanvas(32, 32), { frameId: 1 });
  const okDraw = presenter.draw({ builtIn: true, viewport: [0, 0, 32, 32] });
  assert.equal(okDraw.ok, true);
  assert.equal(gl.callsTo('drawArrays').length, 1);

  const raw = new Error('GL context lost on getParameter');
  gl.getParameter = (pname) => {
    if (pname === C.VIEWPORT) throw raw;
    if (pname === C.ACTIVE_TEXTURE) return C.TEXTURE0;
    if (pname === C.TEXTURE_BINDING_2D) return null;
    return null;
  };
  assert.throws(
    () => presenter.draw({ builtIn: true }),
    (err) => {
      assert.equal(err.name, 'AirCanvasHostError');
      assert.equal(err.code, CODES.DRAW_FAILED);
      assert.equal(err.cause, raw);
      return true;
    },
  );
  assert.equal(gl.callsTo('drawArrays').length, 1, 'drawArrays NEVER invoked after getParameter failure');
});

test('BASE_SHA is a real commit containing the original texture-presenter module', () => {
  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-canvas-host/texture-presenter.mjs`], { encoding: 'utf8' });
  assert.ok(baseSource.includes('export function createCanvasTexturePresenter'));
  assert.ok(baseSource.includes('lastKnownBacking'), 'BASE_SHA baseline had the removed fallback');
});
