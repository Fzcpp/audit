// Shared deterministic fakes for air-web-boot tests (pure Node, no eval).
// The WebGL2 mock below is adapted from test/air-assembly/mock-gl.mjs so this test
// directory runs standalone in a clean temporary copy (no node_modules, no other test dirs).

import fs from 'node:fs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { fileURLToPath } from 'node:url';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const WASM_URL = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);

export function readFontShaperWasm() {
  return new Uint8Array(fs.readFileSync(WASM_URL));
}

const LAYOUT_WASM_URL = new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url);

export function readLayoutWasm() {
  return new Uint8Array(fs.readFileSync(LAYOUT_WASM_URL));
}

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);

export function readCoreWasm() {
  return new Uint8Array(fs.readFileSync(CORE_WASM_URL));
}

setDefaultLayoutWasmSource(readLayoutWasm());

export function utf8Bytes(text) {
  return Uint8Array.from(Buffer.from(String(text), 'utf8'));
}

// ---- GL mock (records calls and simulates instanced vertex fetch / texture upload) ----
export function createMockGL2(overrides = {}) {
  const constants = {
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    SCISSOR_TEST: 0x0c11,
    STENCIL_TEST: 0x0b90,
    BLEND: 0x0be2,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    FUNC_ADD: 0x8006,
    MAX: 0x8008,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA32F: 0x8814,
    MAX_TEXTURE_SIZE: 0x0d33,
    VERTEX_ARRAY_BINDING: 0x85b5,
    ARRAY_BUFFER_BINDING: 0x8894,
    ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069,
    CURRENT_PROGRAM: 0x8b8d,
    VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    SCISSOR_BOX: 0x0c10,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_SKIP_PIXELS: 0x0cf4,
    UNPACK_SKIP_ROWS: 0x0cf6,
  };

  const calls = [];
  const byMethod = Object.create(null);
  const pixelStore = new Map([
    [constants.UNPACK_ALIGNMENT, 4],
    [constants.UNPACK_FLIP_Y_WEBGL, false],
    [constants.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [constants.UNPACK_SKIP_PIXELS, 0],
    [constants.UNPACK_SKIP_ROWS, 0],
  ]);
  const state = {
    currentProgram: null,
    boundVao: null,
    arrayBuffer: null,
    activeTextureUnit: constants.TEXTURE0,
    textureUnits: new Map(),
    enabledCaps: new Set(),
    blendFunc: null,
    blendEquation: constants.FUNC_ADD,
    blendEquationAlpha: constants.FUNC_ADD,
    colorMask: [true, true, true, true],
    clearColor: null,
    viewport: [0, 0, 300, 150],
    scissor: null,
    clearCalls: [],
    programsUsed: [],
    draws: [],
    uploads: [],
    texUploads: [],
    vaos: new Map(),
    deletedTextures: [],
  };

  let idSeq = 1;
  function makeHandle(kind, extra) {
    return { __mockGlObject: true, kind, id: idSeq++, ...(extra || {}) };
  }
  function getVaoRecord(vao) {
    if (!vao) return null;
    let rec = state.vaos.get(vao);
    if (!rec) {
      rec = { attribs: new Map(), elementBuffer: null };
      state.vaos.set(vao, rec);
    }
    return rec;
  }
  function record(method, args, result) {
    calls.push({ method, args, result });
    if (!byMethod[method]) byMethod[method] = [];
    byMethod[method].push(args);
  }
  function toBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (Array.isArray(data)) return new Uint8Array(data);
    return new Uint8Array(0);
  }

  const gl = {
    ...constants,
    calls,
    byMethod,
    state,
    failCompile: false,
    failLink: false,
    shaderInfoLogText: overrides.shaderInfoLogText || 'MOCK_SHADER_COMPILE_ERROR_LOG',
    programInfoLogText: overrides.programInfoLogText || 'MOCK_PROGRAM_LINK_ERROR_LOG',
    compileOk: true,
    linkOk: true,
    callsOf(name) {
      return byMethod[name] || [];
    },
    clearCallLog() {
      calls.length = 0;
      for (const key of Object.keys(byMethod)) delete byMethod[key];
    },
  };

  const methods = {
    createVertexArray: () => {
      const vao = makeHandle('VertexArray');
      getVaoRecord(vao);
      return vao;
    },
    bindVertexArray: (vao) => {
      state.boundVao = vao || null;
      getVaoRecord(state.boundVao);
    },
    deleteVertexArray: (vao) => { state.vaos.delete(vao); },
    createBuffer: () => makeHandle('Buffer', { data: null, bytes: new Uint8Array(0), byteLength: 0 }),
    deleteBuffer: (buf) => { if (buf) buf.deleted = true; },
    bindBuffer: (target, buf) => {
      if (target === constants.ARRAY_BUFFER) state.arrayBuffer = buf || null;
      if (target === constants.ELEMENT_ARRAY_BUFFER && state.boundVao) {
        getVaoRecord(state.boundVao).elementBuffer = buf || null;
      }
    },
    bufferData: (target, sizeOrData, usage) => {
      const buf = target === constants.ARRAY_BUFFER ? state.arrayBuffer : (state.boundVao ? getVaoRecord(state.boundVao).elementBuffer : null);
      if (buf) {
        if (typeof sizeOrData === 'number') {
          buf.byteLength = sizeOrData;
          buf.bytes = new Uint8Array(sizeOrData);
          buf.data = null;
        } else if (sizeOrData && sizeOrData.byteLength !== undefined) {
          const src = toBytes(sizeOrData);
          buf.byteLength = src.byteLength;
          buf.bytes = new Uint8Array(src);
          buf.data = sizeOrData;
        }
        buf.usage = usage;
      }
    },
    bufferSubData: (target, dstByteOffset, data) => {
      const buf = target === constants.ARRAY_BUFFER ? state.arrayBuffer : null;
      const src = toBytes(data);
      if (buf) {
        if (!buf.subUploads) buf.subUploads = [];
        buf.subUploads.push({ dstByteOffset, byteLength: src.byteLength, data });
        if (!buf.bytes || buf.bytes.length < dstByteOffset + src.byteLength) {
          const grown = new Uint8Array(Math.max(dstByteOffset + src.byteLength, buf.bytes ? buf.bytes.length : 0));
          if (buf.bytes) grown.set(buf.bytes);
          buf.bytes = grown;
          buf.byteLength = grown.length;
        }
        buf.bytes.set(src, dstByteOffset);
      }
      state.uploads.push({ target, dstByteOffset, byteLength: src.byteLength, data });
    },
    enableVertexAttribArray: (loc) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.enabled = true;
      rec.attribs.set(loc, a);
    },
    disableVertexAttribArray: (loc) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.enabled = false;
      rec.attribs.set(loc, a);
    },
    vertexAttribPointer: (loc, size, type, normalized, stride, offset) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      Object.assign(a, { size, type, normalized, stride, offset, buffer: state.arrayBuffer });
      rec.attribs.set(loc, a);
    },
    vertexAttribDivisor: (loc, divisor) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.divisor = divisor;
      rec.attribs.set(loc, a);
    },
    drawArrays: (mode, first, count) => {
      state.draws.push({ type: 'drawArrays', mode, first, count, instances: 1 });
    },
    drawArraysInstanced: (mode, first, count, instanceCount) => {
      state.draws.push({ type: 'drawArraysInstanced', mode, first, count, instances: instanceCount });
    },
    createShader: (type) => makeHandle('Shader', { type, source: '', compiled: true }),
    shaderSource: (shader, source) => { shader.source = source; },
    compileShader: (shader) => { shader.compiled = gl.compileOk && !gl.failCompile; },
    getShaderParameter: (shader, pname) => {
      if (pname === constants.COMPILE_STATUS) return shader.compiled !== false;
      return true;
    },
    getShaderInfoLog: (shader) => (shader.compiled === false ? gl.shaderInfoLogText : ''),
    deleteShader: (shader) => { shader.deleted = true; },
    createProgram: () => makeHandle('Program', { shaders: [], linked: true, uniforms: new Map() }),
    attachShader: (program, shader) => { program.shaders.push(shader); },
    detachShader: () => {},
    linkProgram: (program) => { program.linked = gl.linkOk && !gl.failLink; },
    getProgramParameter: (program, pname) => {
      if (pname === constants.LINK_STATUS) return program.linked !== false;
      return true;
    },
    getProgramInfoLog: (program) => (program.linked === false ? gl.programInfoLogText : ''),
    deleteProgram: (program) => { program.deleted = true; },
    useProgram: (program) => {
      state.currentProgram = program || null;
      state.programsUsed.push(program || null);
    },
    getUniformLocation: (program, name) => {
      if (!program.uniforms.has(name)) {
        program.uniforms.set(name, { __mockUniform: true, program: program.id, name });
      }
      return program.uniforms.get(name);
    },
    uniform1i: (loc, v0) => { if (loc) state[`uniform_${loc.name}`] = v0; },
    uniform1f: (loc, v0) => { if (loc) state[`uniform_${loc.name}`] = v0; },
    uniform2f: (loc, v0, v1) => { if (loc) state[`uniform_${loc.name}`] = [v0, v1]; },
    viewport: (x, y, w, h) => { state.viewport = [x, y, w, h]; },
    clearColor: (r, g, b, a) => { state.clearColor = [r, g, b, a]; },
    clear: (mask) => { state.clearCalls.push(mask); },
    enable: (cap) => { state.enabledCaps.add(cap); },
    disable: (cap) => { state.enabledCaps.delete(cap); },
    isEnabled: (cap) => state.enabledCaps.has(cap),
    blendFunc: (sf, df) => { state.blendFunc = [sf, df, sf, df]; },
    blendFuncSeparate: (sr, dr, sa, da) => { state.blendFunc = [sr, dr, sa, da]; },
    blendEquation: (mode) => {
      state.blendEquation = mode;
      state.blendEquationAlpha = mode;
    },
    blendEquationSeparate: (modeRGB, modeAlpha) => {
      state.blendEquation = modeRGB;
      state.blendEquationAlpha = modeAlpha;
    },
    colorMask: (r, g, b, a) => { state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]; },
    scissor: (x, y, w, h) => { state.scissor = [x, y, w, h]; },
    activeTexture: (unit) => { state.activeTextureUnit = unit; },
    bindTexture: (target, tex) => {
      if (!state.textureUnits.has(state.activeTextureUnit)) state.textureUnits.set(state.activeTextureUnit, {});
      state.textureUnits.get(state.activeTextureUnit)[target] = tex || null;
    },
    createTexture: () => makeHandle('Texture', { width: 0, height: 0, immutable: false, storageLevels: 0, uploads: [] }),
    deleteTexture: (tex) => {
      if (tex) tex.deleted = true;
      state.deletedTextures.push(tex);
    },
    texStorage2D: (target, levels, internalFormat, width, height) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      if (tex) {
        tex.immutable = true;
        tex.storageLevels = levels;
        tex.internalFormat = internalFormat;
        tex.allocatedWidth = width;
        tex.allocatedHeight = height;
        tex.width = width;
        tex.height = height;
      }
    },
    texSubImage2D: (...args) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      const pixels = args[args.length - 1];
      const byteLength = pixels && pixels.byteLength !== undefined ? pixels.byteLength : 0;
      if (tex) tex.uploads.push(args);
      state.texUploads.push({ args, byteLength });
    },
    texParameteri: (target, pname, param) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      if (tex) {
        if (!tex.params) tex.params = {};
        tex.params[pname] = param;
      }
    },
    pixelStorei: (pname, value) => { pixelStore.set(pname, value); },
    getError: () => 0,
    getParameter: (pname) => {
      switch (pname) {
        case constants.VERTEX_ARRAY_BINDING: return state.boundVao;
        case constants.ARRAY_BUFFER_BINDING: return state.arrayBuffer;
        case constants.ACTIVE_TEXTURE: return state.activeTextureUnit;
        case constants.TEXTURE_BINDING_2D: {
          const u = state.textureUnits.get(state.activeTextureUnit);
          return u ? (u[constants.TEXTURE_2D] || null) : null;
        }
        case constants.CURRENT_PROGRAM: return state.currentProgram;
        case constants.VIEWPORT: return state.viewport ? state.viewport.slice() : [0, 0, 300, 150];
        case constants.COLOR_WRITEMASK: return state.colorMask.slice();
        case constants.BLEND_SRC_RGB: return state.blendFunc ? state.blendFunc[0] : constants.ONE;
        case constants.BLEND_DST_RGB: return state.blendFunc ? state.blendFunc[1] : constants.ZERO;
        case constants.BLEND_SRC_ALPHA: return state.blendFunc ? state.blendFunc[2] : constants.ONE;
        case constants.BLEND_DST_ALPHA: return state.blendFunc ? state.blendFunc[3] : constants.ZERO;
        case constants.BLEND_EQUATION_RGB: return state.blendEquation;
        case constants.BLEND_EQUATION_ALPHA: return state.blendEquationAlpha;
        case constants.SCISSOR_BOX: return state.scissor ? state.scissor.slice() : [0, 0, 300, 150];
        case constants.UNPACK_ALIGNMENT:
        case constants.UNPACK_FLIP_Y_WEBGL:
        case constants.UNPACK_PREMULTIPLY_ALPHA_WEBGL:
        case constants.UNPACK_SKIP_PIXELS:
        case constants.UNPACK_SKIP_ROWS:
          return pixelStore.get(pname);
        default: return undefined;
      }
    },
  };

  for (const [name, fn] of Object.entries(methods)) {
    gl[name] = (...args) => {
      const result = fn(...args);
      record(name, args, result);
      return result;
    };
  }
  return gl;
}

// ---- fake host canvases and browser-like env ----
export function createFake2DContext(canvas) {
  const ops = [];
  const ctx = {
    canvas,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    font: '10px sans-serif',
    ops,
    clearRect(...args) { ops.push({ op: 'clearRect', args }); },
    fillRect(...args) { ops.push({ op: 'fillRect', args }); },
    strokeRect(...args) { ops.push({ op: 'strokeRect', args }); },
    fillText(...args) { ops.push({ op: 'fillText', args }); },
    strokeText(...args) { ops.push({ op: 'strokeText', args }); },
    drawImage(...args) { ops.push({ op: 'drawImage', args }); },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    rect() {},
    fill() {},
    stroke() {},
    save() {},
    restore() {},
    translate() {},
    scale() {},
    rotate() {},
    setTransform() {},
    transform() {},
    clip() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
    putImageData() {},
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    createPattern() { return {}; },
    setLineDash() {},
    getLineDash() { return []; },
  };
  return ctx;
}

export function createFakeHostCanvas(width = 300, height = 150) {
  const canvas = {
    tagName: 'CANVAS',
    nodeName: 'CANVAS',
    __isFakeHostCanvas: true,
    width,
    height,
    _ctx: null,
    getContext(kind) {
      if (kind === '2d') {
        if (!this._ctx) this._ctx = createFake2DContext(this);
        return this._ctx;
      }
      return null;
    },
    toDataURL(type) {
      return `data:${type || 'image/png'};base64,AAAA`;
    },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height };
    },
  };
  return canvas;
}

export function createFakeEnv(options = {}) {
  const gl = options.gl || createMockGL2({});
  const clock = { now: options.startTime === undefined ? 1000 : options.startTime };
  const raf = new Map();
  const cancelled = [];
  const hostCanvases = [];
  const screenCanvases = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  const rAFMs = new Map();
  let nextRafId = 1;
  let nextTimerId = 1;

  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }
  function removeListener(map, type, fn) {
    const list = map.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  let viewport = {
    width: options.width === undefined ? 640 : options.width,
    height: options.height === undefined ? 480 : options.height,
    dpr: options.dpr === undefined ? 1 : options.dpr,
  };

  const screenCanvas = {
    tagName: 'CANVAS',
    id: '',
    width: viewport.width,
    height: viewport.height,
    getContext(kind) {
      if (kind === 'webgl2') return options.webgl2 === null ? null : gl;
      return null;
    },
    addEventListener(type, fn) { addListener(screenCanvas.__listeners, type, fn); },
    removeEventListener(type, fn) { removeListener(screenCanvas.__listeners, type, fn); },
    __listeners: new Map(),
    getBoundingClientRect() {
      return { left: 0, top: 0, width: screenCanvas.width, height: screenCanvas.height, right: screenCanvas.width, bottom: screenCanvas.height };
    },
    dispatch(type, event) {
      const list = [...(screenCanvas.__listeners.get(type) || [])];
      for (const fn of list) fn({ type, ...event });
    },
  };

  const fontFaces = [];
  const fontFacesAdded = [];
  const realDocument = {
    fonts: {
      add(face) {
        fontFacesAdded.push(face);
        return face;
      },
    },
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') {
        const canvas = createFakeHostCanvas(300, 150);
        hostCanvases.push(canvas);
        return canvas;
      }
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
  };

  const documentObj = {
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') {
        screenCanvases.push(screenCanvas);
        return screenCanvas;
      }
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
    body: {
      children: [],
      appendChild(node) {
        this.children.push(node);
        return node;
      },
    },
    addEventListener(type, fn) { addListener(documentListeners, type, fn); },
    removeEventListener(type, fn) { removeListener(documentListeners, type, fn); },
  };

  class FakeFontFace {
    constructor(family, source) {
      this.family = family;
      this.source = source;
      this.status = 'unloaded';
      fontFaces.push(this);
    }
    load() {
      this.status = 'loaded';
      return Promise.resolve(this);
    }
  }

  function createCanvas(w, h) {
    const canvas = createFakeHostCanvas(w, h);
    hostCanvases.push(canvas);
    return canvas;
  }

  const env = {
    document: documentObj,
    realDocument,
    FontFace: options.FontFace === null ? undefined : (options.FontFace || FakeFontFace),
    window: {
      get innerWidth() { return viewport.width; },
      get innerHeight() { return viewport.height; },
      get devicePixelRatio() { return viewport.dpr; },
      addEventListener(type, fn) { addListener(windowListeners, type, fn); },
      removeEventListener(type, fn) { removeListener(windowListeners, type, fn); },
    },
    performance: { now() { clock.now += 1; return clock.now; } },
    requestAnimationFrame(cb) {
      const id = nextRafId;
      nextRafId += 1;
      raf.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      cancelled.push(id);
      raf.delete(id);
    },
    setTimeout(cb, delay) {
      const id = nextTimerId;
      nextTimerId += 1;
      rAFMs.set(id, { cb, due: clock.now + (Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) { rAFMs.delete(id); },
    globalThis: {},
    fetch(url) {
      if (typeof options.fetch === 'function') return options.fetch(url);
      const table = options.files || {};
      if (Object.prototype.hasOwnProperty.call(table, url)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(String(table[url])),
          arrayBuffer: () => Promise.resolve(utf8Bytes(table[url]).buffer),
        });
      }
      return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve(''), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    },
    createCanvas(w, h) { return createCanvas(w, h); },
  };

  function drainRaf(timestamp) {
    const entries = [...raf.entries()];
    raf.clear();
    const ts = typeof timestamp === 'number' ? timestamp : clock.now;
    let ran = 0;
    for (const [, cb] of entries) {
      ran += 1;
      cb(ts);
    }
    return { ran, pending: raf.size };
  }

  function setViewport(next) {
    viewport = { ...viewport, ...next };
    screenCanvas.width = viewport.width;
    screenCanvas.height = viewport.height;
  }

  return {
    env,
    gl,
    clock,
    screenCanvas,
    hostCanvases,
    screenCanvases,
    raf,
    cancelled,
    drainRaf,
    setViewport,
    windowListeners,
    documentListeners,
    fontFaces,
    fontFacesAdded,
    getViewport: () => ({ ...viewport }),
  };
}

// Minimal valid TrueType font builder (same deterministic fixture shape used by air-assembly tests):
// maps A(65)->glyph1 adv=600, V(86)->glyph2 adv=620, U+4E00->glyph3 adv=1000; hhea ascent=800,
// descent=-200, lineGap=0; kern (1,2) = -50 units.
export function buildTestTtf({ unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };

  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0);
    pushU16(b, 8); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    const starts = [65, 86, 0x4e00];
    const deltas = [1 - 65, 2 - 86, 3 - 0x4e00];
    for (const e of [...starts, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [...starts, 0xffff]) pushU16(b, s);
    for (const d of [...deltas, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
  });

  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });

  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, 4);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= 4; i += 1) pushU16(b, 0);
  });

  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });

  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

/** Fake AirHostPlatform with manual frame queue and input/resize subscriber lists. */
export function createFakeHost(options = {}) {
  const gl = options.gl || createMockGL2({});
  const clock = { now: options.startTime === undefined ? 2000 : options.startTime };
  let viewport = {
    width: options.width === undefined ? 800 : options.width,
    height: options.height === undefined ? 600 : options.height,
    dpr: options.dpr === undefined ? 1 : options.dpr,
  };
  const frames = new Map();
  let nextFrameId = 1;
  const state = {
    inputSubscribers: [],
    resizeSubscribers: [],
    published: [],
    loadFontCalls: [],
    cancelledFrames: [],
    fetchCalls: [],
    screenCanvasCreated: 0,
    disposed: false,
  };
  const screenCanvas = options.screenCanvas || createFakeHostCanvas(viewport.width, viewport.height);

  const host = {
    __state: state,
    hostStats: state,
    getScreenCanvas() {
      state.screenCanvasCreated += 1;
      return screenCanvas;
    },
    getWebGL2Context() {
      if (options.webgl2 === null) throw new Error('WebGL2 required: no fallback');
      if (options.webgl2Error) throw options.webgl2Error;
      return options.gl || gl;
    },
    getViewport() { return { ...viewport }; },
    now() {
      clock.now += 1;
      return clock.now;
    },
    requestFrame(cb) {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      state.cancelledFrames.push(id);
      frames.delete(id);
    },
    loadFont(family, bytes) {
      state.loadFontCalls.push({ family, bytes });
      if (typeof options.loadFont === 'function') return options.loadFont(family, bytes);
      return Promise.resolve({ family });
    },
    rasterizeGlyph(codePoint, font) {
      if (typeof options.rasterizeGlyph === 'function') return options.rasterizeGlyph(codePoint, font);
      const sizePx = font && Number.isFinite(font.sizePx) ? font.sizePx : 16;
      return { key: `${font && font.family ? font.family : 'font'}|${codePoint}`, codePoint, width: Math.ceil(sizePx) + 2, height: Math.ceil(sizePx) + 2, advancePx: sizePx * 0.5, data: new Uint8Array(4) };
    },
    decodeImage(src) {
      return Promise.resolve({ image: { src }, width: 1, height: 1 });
    },
    fetchBytes(url) {
      state.fetchCalls.push(url);
      if (typeof options.fetchBytes === 'function') return Promise.resolve(options.fetchBytes(url));
      return Promise.reject(new Error(`fetchBytes unavailable for ${url}`));
    },
    onInput(cb) {
      state.inputSubscribers.push(cb);
      return () => {
        const idx = state.inputSubscribers.indexOf(cb);
        if (idx >= 0) state.inputSubscribers.splice(idx, 1);
      };
    },
    onResize(cb) {
      state.resizeSubscribers.push(cb);
      return () => {
        const idx = state.resizeSubscribers.indexOf(cb);
        if (idx >= 0) state.resizeSubscribers.splice(idx, 1);
      };
    },
    createDocumentShim(factory) {
      return typeof factory === 'function' ? factory(host) : {};
    },
    publishDiagnostics(snapshot) {
      state.published.push(snapshot);
      return snapshot;
    },
    readDiagnostics() {
      return state.published.length ? state.published[state.published.length - 1] : null;
    },
    dispose() {
      state.disposed = true;
    },
  };

  function drainFrames(timestamp) {
    const entries = [...frames.entries()];
    frames.clear();
    const ts = typeof timestamp === 'number' ? timestamp : clock.now;
    let ran = 0;
    for (const [, cb] of entries) {
      ran += 1;
      cb(ts);
    }
    return { ran, pending: frames.size };
  }

  function emitInput(event) {
    const subs = [...state.inputSubscribers];
    for (const cb of subs) cb(event);
    return subs.length;
  }

  function emitResize(next) {
    viewport = { ...viewport, ...(next || {}) };
    const subs = [...state.resizeSubscribers];
    for (const cb of subs) cb({ ...viewport });
    return subs.length;
  }

  return { host, state, gl, drainFrames, emitInput, emitResize, pendingFrames: () => frames.size, setViewport(next) { viewport = { ...viewport, ...next }; } };
}

/** Recording evaluator for game script execution (no eval). */
export function createRecordingEvaluator(handlers = {}) {
  const calls = [];
  function evaluate(code, win, meta) {
    const record = {
      code: String(code),
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      win,
      thisIsWindow: this === win,
    };
    calls.push(record);
    if (typeof handlers.before === 'function') handlers.before(record);
    if (typeof handlers.run === 'function') return handlers.run(record);
    return undefined;
  }
  return { evaluate, calls };
}

/** Fetch map for injected fetchText/fetchBytes: resolves exact URLs, records requests. */
export function createFetchTable(files = {}, options = {}) {
  const requests = [];
  const table = { ...files };
  function lookup(url) {
    if (Object.prototype.hasOwnProperty.call(table, url)) return table[url];
    return null;
  }
  function fetchText(url) {
    requests.push({ kind: 'text', url });
    const hit = lookup(url);
    if (hit === null) {
      if (options.missing === 'response') return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
      return Promise.reject(new Error(`404 ${url}`));
    }
    if (hit instanceof Error) return Promise.reject(hit);
    return Promise.resolve(String(hit));
  }
  function fetchBytes(url) {
    requests.push({ kind: 'bytes', url });
    const hit = lookup(url);
    if (hit === null) return Promise.reject(new Error(`404 ${url}`));
    if (hit instanceof Error) return Promise.reject(hit);
    if (hit instanceof Uint8Array) return Promise.resolve(hit);
    return Promise.resolve(utf8Bytes(String(hit)));
  }
  return { fetchText, fetchBytes, requests, table };
}

/** Stub AIR1 assembly factory for boot pipeline tests (records calls and drives renderer hooks). */
export function createStubAssemblyFactory(options = {}) {
  const events = options.events || [];
  const instances = [];
  let factoryCount = 0;

  async function createStubAssembly(assemblyOptions) {
    factoryCount += 1;
    const record = {
      options: assemblyOptions,
      renderFrameCalls: [],
      beginFrameOptions: [],
      layoutTreeCalls: 0,
      disposeCalls: 0,
      rendererDisposed: 0,
    };
    const doc = buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : '');
    const root = doc.documentElement;
    const layoutNodesBuilder = typeof options.buildLayoutNodes === 'function'
      ? options.buildLayoutNodes
      : (assemblyDoc) => {
        const nodes = new Map();
        if (assemblyDoc && assemblyDoc.body) {
          nodes.set(assemblyDoc.documentElement, { x: 0, y: 0, w: 800, h: 600 });
          nodes.set(assemblyDoc.body, { x: 0, y: 0, w: 800, h: 600 });
        }
        return nodes;
      };
    const renderer = {
      beginFrame(frameOptions) {
        record.beginFrameOptions.push({ ...(frameOptions || {}) });
        events.push('assembly:beginFrame');
        if (typeof options.onBeginFrame === 'function') options.onBeginFrame(frameOptions, record);
        return renderer;
      },
      drawPlan() {
        events.push('assembly:drawPlan');
        return { drawCalls: 1, instanceCount: 1 };
      },
      endFrame() {
        events.push('assembly:endFrame');
      },
      dispose() {
        record.rendererDisposed += 1;
        events.push('assembly:rendererDispose');
      },
    };
    const layoutEngine = {
      layoutTree(layoutRoot, ctx) {
        record.layoutTreeCalls += 1;
        const nodes = layoutNodesBuilder(doc, layoutRoot, ctx);
        if (typeof options.onLayout === 'function') options.onLayout(nodes, record, layoutRoot);
        return { nodes, source: 'stub', stats: {} };
      },
    };
    const handle = {
      version: 'stub-assembly/1',
      doc,
      root,
      renderer,
      layoutEngine,
      record,
      renderFrame(timestamp) {
        record.renderFrameCalls.push(timestamp);
        events.push('assembly:renderFrame');
        if (typeof options.onRenderFrame === 'function') {
          const out = options.onRenderFrame(timestamp, handle, record);
          if (out !== undefined) return out;
        }
        if (options.skipLayout !== true) layoutEngine.layoutTree(root, { timestamp });
        renderer.beginFrame({ timestamp, plan: {}, packed: {}, viewport: { width: 800, height: 600, dpr: 1 } });
        renderer.drawPlan({ instances: new Float32Array(0), count: 0 }, { instanceCount: 0 }, { timestamp });
        if (assemblyOptions.composite && typeof assemblyOptions.composite.composite === 'function') {
          assemblyOptions.composite.composite({ timestamp, plan: { boxes: [] }, packed: { instanceCount: 0 }, viewport: {} });
        }
        renderer.endFrame({ timestamp });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() {
        return { renders: record.renderFrameCalls.length, stub: true };
      },
      diagnostics() {
        return { engine: 'stub', frameCount: record.renderFrameCalls.length };
      },
      ready: Promise.resolve({ ok: true, loaded: false }),
      dispose() {
        record.disposeCalls += 1;
        events.push('assembly:dispose');
        renderer.dispose();
      },
    };
    instances.push(handle);
    return handle;
  }

  createStubAssembly.instances = instances;
  createStubAssembly.getFactoryCount = () => factoryCount;
  return createStubAssembly;
}

/** Stub canvas presenter recording upload/draw/dispose calls. */
export function createStubPresenterFactory(options = {}) {
  const events = options.events || [];
  const instances = [];
  function createPresenter(presenterOptions) {
    const record = {
      options: presenterOptions,
      uploadCalls: [],
      drawCalls: [],
      disposeCalls: 0,
    };
    const state = { uploaded: false, ready: false, width: 0, height: 0 };
    const presenter = {
      record,
      upload(target, uploadOptions) {
        record.uploadCalls.push({ target, options: uploadOptions });
        events.push('presenter:upload');
        state.uploaded = true;
        state.ready = true;
        state.width = target && typeof target.width === 'number' ? target.width : 300;
        state.height = target && typeof target.height === 'number' ? target.height : 150;
        return { ok: true, uploaded: true, skipped: false, width: state.width, height: state.height, texId: 1 };
      },
      getTextureInfo() {
        return { ready: state.ready, handle: state.ready ? { mockTexture: true } : null, width: state.width, height: state.height, texId: state.ready ? 1 : null };
      },
      drawReady: () => state.ready,
      draw(drawOptions) {
        record.drawCalls.push(drawOptions);
        events.push('presenter:draw');
        if (drawOptions && typeof drawOptions.drawFn === 'function') {
          const out = drawOptions.drawFn({ mockTexture: true }, this.getTextureInfo(), drawOptions);
          return out === undefined ? { drawn: true } : out;
        }
        return { drawn: true };
      },
      getStats() {
        return { uploadCalls: record.uploadCalls.length, drawCalls: record.drawCalls.length, disposed: record.disposeCalls > 0 };
      },
      dispose() {
        record.disposeCalls += 1;
        events.push('presenter:dispose');
      },
    };
    instances.push(presenter);
    return presenter;
  }
  createPresenter.instances = instances;
  return createPresenter;
}


// ---- W3.2 test adapter ----------------------------------------------------
// The real air-web-boot is always fail-closed prebaked (rules.apr1 +
// keyframes.json) and rejects legacy shaper/font/CSS-text options. Tests in
// this directory that exercise unrelated boot pipeline behavior use this
// adapter: inline <style> texts / options.cssTexts are baked offline into a
// precompiled rule table, a missing rules.apr1 + keyframes.json fetch is
// synthesized from the fetched HTML, legacy options are stripped, the
// unified core wasm is injected for the real assembly, and a default baked
// test FontAsset is injected for real-assembly boots (M313, see below). The
// fail-closed contract itself is covered by web-prebake-default.test.mjs and
// m76-web-boot-hotpath.test.mjs, which import the real factory.
import {
  createAirGameBoot as createRealAirGameBoot,
} from '../../src/air-web-boot/boot.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const LEGACY_BOOT_OPTION_KEYS = [
  'shaperWasmBytes', 'shaper', 'fontBytes', 'fontFaces', 'fontFamilies',
  'metricsProvider', 'rasterizeGlyph', 'rasterizeMissingGlyphs', 'legacyWasm',
  'allowCssTextCompile',
];

// M313: the legacy 0.5em/1.2em deterministic metric fallback is gone (M273);
// a real-assembly boot without a baked FontAsset fails closed in the assembly
// font engine. Tests that exercise unrelated boot behavior get a default
// baked test FontAsset mirroring the old fallback geometry (0.5em advance,
// 0.8em/0.2em ascent/descent, no line gap) so generic text/layout boxes keep
// their baseline values. Explicit fontAsset/fontAssets options win, and stub
// assemblies (`deps.createAssembly`) keep the option surface verbatim for the
// boot option-forwarding tests.
const DEFAULT_TEST_FONT_ASSET_CACHE = new Map();

function bootTestCollectFontCodePoints(sources) {
  const seen = new Set();
  // Printable ASCII is always covered: tests mutate textContent at runtime
  // and fetched HTML is not known when the boot is created.
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else if (typeof source === 'string') {
      addString(source);
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function bootTestDefaultFontAsset(sources) {
  const codePoints = bootTestCollectFontCodePoints(sources);
  const key = codePoints.join(',');
  let bytes = DEFAULT_TEST_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    DEFAULT_TEST_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

function bootTestHasExplicitFontAsset(nextInput, nextOptions) {
  for (const source of [nextInput, nextOptions]) {
    if (!source || typeof source !== 'object') continue;
    if (source.fontAsset !== undefined && source.fontAsset !== null) return true;
    if (source.fontAssets !== undefined && source.fontAssets !== null) return true;
    if (source.fontAssetFamily !== undefined && source.fontAssetFamily !== null) return true;
    if (source.fontAssetUrl !== undefined && source.fontAssetUrl !== null) return true;
    if (source.fontAssetsUrl !== undefined && source.fontAssetsUrl !== null) return true;
  }
  return false;
}

function bootTestInjectDefaultFontAsset(nextInput, nextOptions, sources) {
  if (bootTestHasExplicitFontAsset(nextInput, nextOptions)) return;
  const deps = nextOptions.deps && typeof nextOptions.deps === 'object' ? nextOptions.deps : null;
  if (deps && typeof deps.createAssembly === 'function') return;
  nextOptions.fontAsset = bootTestDefaultFontAsset(sources);
}

let cachedCoreWasm = null;
function bootTestCoreWasm() {
  if (cachedCoreWasm === null) cachedCoreWasm = readCoreWasm();
  return cachedCoreWasm;
}

function bootTestExtractStyleTexts(html) {
  const out = [];
  if (typeof html !== 'string') return out;
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(html)) !== null) out.push(match[1]);
  return out;
}

function bootTestIsRulesUrl(url) {
  return typeof url === 'string' && /(?:^|\/)rules\.apr1(?:$|\?)/.test(url);
}
function bootTestIsKeyframesUrl(url) {
  return typeof url === 'string' && /(?:^|\/)keyframes\.json(?:$|\?)/.test(url);
}

function bootTestBakedFor(html, extraTexts) {
  const texts = [...bootTestExtractStyleTexts(html), ...(extraTexts || [])];
  if (texts.length === 0) {
    return { table: { version: 1, rules: [] }, bytes: bakeCssTextsToPrecompiledTable([]).bytes, keyframes: [] };
  }
  const baked = bakeCssTextsToPrecompiledTable(texts);
  return { table: baked.table, bytes: baked.bytes, keyframes: baked.keyframes };
}

function bootTestHasExplicitPrebake(input, opts) {
  return (opts.prebake !== undefined && opts.prebake !== null)
    || (opts.precompiledRules !== undefined && opts.precompiledRules !== null)
    || (opts.precompiledRulesUrl !== undefined && opts.precompiledRulesUrl !== null)
    || (opts.keyframes !== undefined && opts.keyframes !== null)
    || (opts.keyframesUrl !== undefined && opts.keyframesUrl !== null)
    || (opts.keyframesOf !== undefined && opts.keyframesOf !== null)
    || (opts.getKeyframes !== undefined && opts.getKeyframes !== null);
}

function bootTestHasExplicitWasm(opts) {
  return ['coreWasm', 'coreWasmUrl', 'unifiedCore'].some((key) => opts[key] !== undefined && opts[key] !== null);
}

function bootTestLooksLikeApr1(value) {
  if (!(value instanceof Uint8Array) || value.byteLength < 16) return false;
  return value[0] === 0x41 && value[1] === 0x50 && value[2] === 0x52 && value[3] === 0x31;
}

function bootTestLooksLikeKeyframesSidecar(text) {
  if (typeof text !== 'string') return false;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && parsed.version === 1 && Array.isArray(parsed.keyframes);
  } catch {
    return false;
  }
}

function bootTestIsBytesLike(value) {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value) || Array.isArray(value);
}

function bootTestIsPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

function bootTestShouldStripLegacy(key, value) {
  if (value === undefined || value === null) return false;
  switch (key) {
    case 'shaperWasmBytes':
    case 'fontBytes':
      return bootTestIsBytesLike(value);
    case 'shaper':
      return typeof value === 'function' || bootTestIsPlainObject(value);
    case 'fontFaces':
      return Array.isArray(value) && value.every((entry) => bootTestIsPlainObject(entry));
    case 'fontFamilies': {
      const chain = Array.isArray(value) ? value : [value];
      return chain.every((entry) => typeof entry === 'string'
        || (Array.isArray(entry) && entry.every((name) => typeof name === 'string'))
        || bootTestIsPlainObject(entry));
    }
    case 'rasterizeGlyph':
    case 'metricsProvider':
      return typeof value === 'function' || bootTestIsPlainObject(value);
    case 'rasterizeMissingGlyphs':
    case 'legacyWasm':
    case 'allowCssTextCompile':
      return typeof value === 'boolean';
    default:
      return true;
  }
}

function bootTestCleanInput(input) {
  const nextInput = { ...input };
  const nextOptions = input.options && typeof input.options === 'object' ? { ...input.options } : {};
  for (const key of LEGACY_BOOT_OPTION_KEYS) {
    if (bootTestShouldStripLegacy(key, nextInput[key])) delete nextInput[key];
    if (bootTestShouldStripLegacy(key, nextOptions[key])) delete nextOptions[key];
  }
  return { nextInput, nextOptions };
}

export function createAirGameBoot(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return createRealAirGameBoot(input);
  if (input.options !== undefined && input.options !== null
    && (typeof input.options !== 'object' || Array.isArray(input.options))) {
    return createRealAirGameBoot(input);
  }
  let opts;
  try {
    opts = input.options && typeof input.options === 'object' ? input.options : {};
  } catch {
    return createRealAirGameBoot(input);
  }
  const extraCssTexts = [];
  if (Array.isArray(opts.cssTexts)) {
    for (const entry of opts.cssTexts) {
      if (typeof entry === 'string' && entry.trim() !== '') extraCssTexts.push(entry);
    }
  }
  const hasExplicitRules = (opts.prebake !== undefined && opts.prebake !== null)
    || (opts.precompiledRules !== undefined && opts.precompiledRules !== null)
    || (opts.precompiledRulesUrl !== undefined && opts.precompiledRulesUrl !== null);
  if (hasExplicitRules) {
    const { nextInput, nextOptions } = bootTestCleanInput(input);
    const explicitHtml = typeof nextOptions.html === 'string'
      ? nextOptions.html
      : (typeof nextInput.html === 'string' ? nextInput.html : null);
    bootTestInjectDefaultFontAsset(nextInput, nextOptions, [explicitHtml, extraCssTexts]);
    nextInput.options = nextOptions;
    return createRealAirGameBoot(nextInput);
  }
  const hasExplicitKeyframes = (opts.keyframes !== undefined && opts.keyframes !== null)
    || (opts.keyframesUrl !== undefined && opts.keyframesUrl !== null)
    || (opts.keyframesOf !== undefined && opts.keyframesOf !== null)
    || (opts.getKeyframes !== undefined && opts.getKeyframes !== null);
  const { nextInput, nextOptions } = bootTestCleanInput(input);
  delete nextOptions.cssTexts;
  delete nextInput.cssTexts;

  const inlineHtml = typeof nextOptions.html === 'string'
    ? nextOptions.html
    : (typeof nextInput.html === 'string' ? nextInput.html : null);
  bootTestInjectDefaultFontAsset(nextInput, nextOptions, [inlineHtml, extraCssTexts]);
  let capturedHtml = inlineHtml;
  let cachedBaked = inlineHtml !== null ? bootTestBakedFor(inlineHtml, extraCssTexts) : null;
  const bakedForCaptured = () => {
    if (cachedBaked === null) cachedBaked = bootTestBakedFor(capturedHtml, extraCssTexts);
    return cachedBaked;
  };

  const baseUrl = nextInput.baseUrl !== undefined ? nextInput.baseUrl : nextOptions.baseUrl;
  const origFetchText = nextInput.fetchText || nextOptions.fetchText || null;
  const origFetchBytes = nextInput.fetchBytes || nextOptions.fetchBytes || null;
  const bakedKeyframesText = () => JSON.stringify({
    format: 'audit-web-keyframes/1',
    version: 1,
    keyframes: bakedForCaptured().keyframes,
  });
  const fetchText = async (url, ...rest) => {
    if (!hasExplicitKeyframes && bootTestIsKeyframesUrl(url)) {
      if (origFetchText) {
        try {
          const text = await origFetchText(url, ...rest);
          if (bootTestLooksLikeKeyframesSidecar(text)) return text;
        } catch {
          // fall through to baked sidecar
        }
      }
      return bakedKeyframesText();
    }
    if (origFetchText) {
      const text = await origFetchText(url, ...rest);
      if (capturedHtml === null && typeof text === 'string' && url === baseUrl) {
        capturedHtml = text;
        cachedBaked = null;
      }
      return text;
    }
    throw new Error('no fetchText available for ' + String(url));
  };
  const fetchBytes = async (url, ...rest) => {
    if (bootTestIsRulesUrl(url)) {
      if (origFetchBytes) {
        try {
          const value = await origFetchBytes(url, ...rest);
          if (bootTestLooksLikeApr1(value)) return value;
        } catch {
          // fall through to baked rules
        }
      }
      return bakedForCaptured().bytes;
    }
    if (origFetchBytes) return origFetchBytes(url, ...rest);
    throw new Error('no fetchBytes available for ' + String(url));
  };
  if (nextOptions.html === undefined && nextInput.html === undefined && baseUrl) {
    nextInput.fetchText = fetchText;
    nextInput.fetchBytes = fetchBytes;
  } else {
    const baked = bakedForCaptured();
    nextOptions.precompiledRules = baked.table;
    if (!hasExplicitKeyframes) nextOptions.keyframes = baked.keyframes;
    if (origFetchBytes) nextInput.fetchBytes = fetchBytes;
    if (origFetchText) nextInput.fetchText = fetchText;
  }

  const deps = nextOptions.deps && typeof nextOptions.deps === 'object' ? nextOptions.deps : null;
  const usesCustomAssembly = Boolean(deps && typeof deps.createAssembly === 'function');
  if (!usesCustomAssembly && !bootTestHasExplicitWasm(nextOptions) && nextInput.coreWasm === undefined) {
    nextOptions.coreWasm = bootTestCoreWasm();
  }
  nextInput.options = nextOptions;
  return createRealAirGameBoot(nextInput);
}
