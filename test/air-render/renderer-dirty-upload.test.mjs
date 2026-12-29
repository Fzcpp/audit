// M1447: instance VBO dirty-range upload via gpu-uploader.
//
// Pure Node, strict recording mock WebGL2 context (no third-party deps):
// - models bufferData allocation (null data zero-fills, matching WebGL) and
//   bufferSubData writes (bounds-checked against the allocated store AND the
//   tracked source view, supporting the WebGL2 3-arg and 5-arg overloads);
// - a separate reference CPU array simulation is fed from the source bytes and
//   must stay byte-identical to the mock's GPU-side buffer store after every
//   upload;
// - records bindBuffer/vertexAttribPointer/drawArraysInstanced with the
//   ARRAY_BUFFER binding observed at call time so dedup and the M989
//   "vertexAttribPointer captures the bound buffer" guarantee are verifiable.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const STRIDE_BYTES = INSTANCE_STRIDE_BYTES;
const STRIDE_FLOATS = INSTANCE_STRIDE_FLOATS;
const COLOR_FLOAT_OFFSET = 16;

function createStrictRecordGL() {
  const C = Object.freeze({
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
    FUNC_SUBTRACT: 0x800a,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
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
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_RENDERBUFFER_SIZE: 0x84e8,
    MAX_VIEWPORT_DIMS: 0x0d3a,
    MAX_VARYING_VECTORS: 0x8dfc,
    VERTEX_ARRAY_BINDING: 0x85b5,
    ARRAY_BUFFER_BINDING: 0x8894,
    ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069,
    CURRENT_PROGRAM: 0x8b8d,
    VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23,
    COLOR_CLEAR_VALUE: 0x0c22,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    BLEND_COLOR: 0x8005,
    SCISSOR_BOX: 0x0c10,
    FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca9,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    DEPTH_WRITEMASK: 0x0b70,
    DEPTH_FUNC: 0x0b74,
    CULL_FACE_MODE: 0x0b45,
    FRONT_FACE: 0x0b46,
    CCW: 0x0901,
    CW: 0x0900,
    LEQUAL: 0x0203,
    GREATER: 0x0204,
    BACK: 0x0405,
    FRONT: 0x0404,
  });

  let nextId = 1;
  function makeHandle(kind, extra) {
    return { __strictMock: true, kind, id: nextId++, ...(extra || {}) };
  }

  const state = {
    boundVao: null,
    currentProgram: null,
    arrayBuffer: null,
    activeTextureUnit: C.TEXTURE0,
    textureUnits: new Map(),
    enabledCaps: new Set(),
    blendSrc: C.ONE,
    blendDst: C.ZERO,
    blendSrcAlpha: C.ONE,
    blendDstAlpha: C.ZERO,
    blendEquation: C.FUNC_ADD,
    blendEquationAlpha: C.FUNC_ADD,
    blendColor: [0, 0, 0, 0],
    colorMask: [true, true, true, true],
    clearColor: [0, 0, 0, 0],
    viewport: [0, 0, 320, 240],
    scissorBox: [0, 0, 320, 240],
    depthMask: true,
    depthFunc: C.LEQUAL,
    cullFaceMode: C.BACK,
    frontFace: C.CCW,
    framebuffer: null,
    readFramebuffer: null,
    drawFramebuffer: null,
    vaos: new Map(),
    buffers: new Set(),
    textures: new Map(),
    programs: new Set(),
    sourceViewBounds: null,
  };

  const calls = {
    bindBuffer: [],
    bufferData: [],
    bufferSubData: [],
    vertexAttribPointer: [],
    drawArraysInstanced: [],
  };
  const events = [];

  function getVaoRecord(vao) {
    if (!vao) return null;
    let rec = state.vaos.get(vao);
    if (!rec) {
      rec = { attribs: new Map(), elementBuffer: null };
      state.vaos.set(vao, rec);
    }
    return rec;
  }

  function resolveSubDataBytes(srcData, srcOffset, length) {
    if (!ArrayBuffer.isView(srcData)) {
      throw new TypeError('strict mock: bufferSubData srcData must be an ArrayBufferView');
    }
    if (srcOffset === undefined && length === undefined) {
      return new Uint8Array(srcData.buffer, srcData.byteOffset, srcData.byteLength);
    }
    const elemSize = srcData.BYTES_PER_ELEMENT || 1;
    const off = srcOffset === undefined ? 0 : srcOffset;
    const len = length === undefined ? srcData.length - off : length;
    if (!Number.isInteger(off) || !Number.isInteger(len) || off < 0 || len < 0 || off + len > srcData.length) {
      throw new RangeError(`strict mock: bufferSubData source window [${off}, ${off + len}) out of bounds (length ${srcData.length})`);
    }
    return new Uint8Array(srcData.buffer, srcData.byteOffset + off * elemSize, len * elemSize);
  }

  const gl = {
    ...C,
    state,
    calls,
    events,
    clearLogs() {
      calls.bindBuffer.length = 0;
      calls.bufferData.length = 0;
      calls.bufferSubData.length = 0;
      calls.vertexAttribPointer.length = 0;
      calls.drawArraysInstanced.length = 0;
      events.length = 0;
    },
    trackSourceView(view) {
      if (!ArrayBuffer.isView(view)) throw new TypeError('trackSourceView expects a typed array view');
      state.sourceViewBounds = {
        buffer: view.buffer,
        byteOffset: view.byteOffset,
        byteEnd: view.byteOffset + view.byteLength,
      };
    },
    createVertexArray() {
      const vao = makeHandle('VertexArray');
      getVaoRecord(vao);
      return vao;
    },
    bindVertexArray(vao) {
      if (vao !== null && vao !== undefined && !state.vaos.has(vao)) {
        throw new Error('strict mock: bindVertexArray with unknown VAO');
      }
      state.boundVao = vao || null;
    },
    deleteVertexArray(vao) {
      state.vaos.delete(vao);
    },
    createBuffer() {
      const buf = makeHandle('Buffer', {
        bytes: new Uint8Array(0),
        byteLength: 0,
        usage: null,
        data: null,
        deleted: false,
      });
      state.buffers.add(buf);
      events.push({ method: 'createBuffer', buffer: buf });
      return buf;
    },
    deleteBuffer(buf) {
      if (buf) {
        buf.deleted = true;
        state.buffers.delete(buf);
      }
      events.push({ method: 'deleteBuffer', buffer: buf });
    },
    bindBuffer(target, buffer) {
      if (target !== C.ARRAY_BUFFER && target !== C.ELEMENT_ARRAY_BUFFER) {
        throw new Error(`strict mock: bindBuffer target must be ARRAY_BUFFER or ELEMENT_ARRAY_BUFFER, got ${target}`);
      }
      if (buffer !== null && buffer !== undefined && !state.buffers.has(buffer)) {
        throw new Error('strict mock: bindBuffer with unknown buffer handle');
      }
      const bound = buffer || null;
      if (target === C.ARRAY_BUFFER) state.arrayBuffer = bound;
      else if (state.boundVao) getVaoRecord(state.boundVao).elementBuffer = bound;
      calls.bindBuffer.push({ target, buffer: bound });
      events.push({ method: 'bindBuffer', target, buffer: bound });
    },
    bufferData(target, sizeOrData, usage) {
      if (target !== C.ARRAY_BUFFER) throw new Error(`strict mock: bufferData target must be ARRAY_BUFFER, got ${target}`);
      const buf = state.arrayBuffer;
      if (!buf || !state.buffers.has(buf)) throw new Error('strict mock: bufferData without a bound valid ARRAY_BUFFER');
      let byteLength;
      let bytes;
      if (typeof sizeOrData === 'number') {
        if (!Number.isInteger(sizeOrData) || sizeOrData < 0) throw new RangeError('strict mock: bufferData size must be a non-negative integer');
        byteLength = sizeOrData;
        // WebGL: a size-only allocation leaves a zero-initialized data store.
        bytes = new Uint8Array(byteLength);
        buf.data = null;
      } else if (ArrayBuffer.isView(sizeOrData)) {
        bytes = new Uint8Array(sizeOrData.buffer, sizeOrData.byteOffset, sizeOrData.byteLength).slice();
        byteLength = bytes.byteLength;
        buf.data = sizeOrData;
      } else {
        throw new TypeError('strict mock: bufferData expects a byte length or ArrayBufferView');
      }
      buf.bytes = bytes;
      buf.byteLength = byteLength;
      buf.usage = usage;
      calls.bufferData.push({ target, buffer: buf, byteLength, usage, isSizeAllocation: typeof sizeOrData === 'number' });
      events.push({ method: 'bufferData', buffer: buf, byteLength });
    },
    bufferSubData(target, dstByteOffset, srcData, srcOffset, length) {
      if (target !== C.ARRAY_BUFFER) throw new Error(`strict mock: bufferSubData target must be ARRAY_BUFFER, got ${target}`);
      const buf = state.arrayBuffer;
      if (!buf || !state.buffers.has(buf)) throw new Error('strict mock: bufferSubData without a bound valid ARRAY_BUFFER');
      if (!Number.isInteger(dstByteOffset) || dstByteOffset < 0) {
        throw new RangeError(`strict mock: bufferSubData dstByteOffset must be a non-negative integer, got ${dstByteOffset}`);
      }
      const view = resolveSubDataBytes(srcData, srcOffset, length);
      const bounds = state.sourceViewBounds;
      if (bounds && srcData.buffer === bounds.buffer
        && (srcData.byteOffset < bounds.byteOffset || srcData.byteOffset + srcData.byteLength > bounds.byteEnd)) {
        throw new RangeError('strict mock: bufferSubData source view reads past the tracked source view bounds');
      }
      const end = dstByteOffset + view.byteLength;
      if (end > buf.byteLength) {
        throw new RangeError(`strict mock: bufferSubData [${dstByteOffset}, ${end}) exceeds buffer byteLength ${buf.byteLength}`);
      }
      buf.bytes.set(view, dstByteOffset);
      const call = {
        target,
        dstByteOffset,
        byteLength: view.byteLength,
        boundBuffer: buf,
        data: srcData,
        dataBytes: view.slice(),
        overload: srcOffset !== undefined || length !== undefined ? '5-arg' : '3-arg',
      };
      calls.bufferSubData.push(call);
      events.push({ method: 'bufferSubData', dstByteOffset, byteLength: call.byteLength, buffer: buf });
      return call;
    },
    enableVertexAttribArray(location) {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(location) || { location };
      a.enabled = true;
      rec.attribs.set(location, a);
    },
    disableVertexAttribArray(location) {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(location) || { location };
      a.enabled = false;
      rec.attribs.set(location, a);
    },
    vertexAttribPointer(location, size, type, normalized, stride, offset) {
      const boundBuffer = state.arrayBuffer;
      if (!boundBuffer || !state.buffers.has(boundBuffer)) {
        throw new Error(`strict mock: vertexAttribPointer(loc ${location}) with no valid ARRAY_BUFFER bound`);
      }
      const rec = getVaoRecord(state.boundVao);
      if (rec) {
        const prev = rec.attribs.get(location) || { location };
        rec.attribs.set(location, {
          ...prev,
          location,
          size,
          type,
          normalized,
          stride,
          offset,
          buffer: boundBuffer,
        });
      }
      const entry = {
        location,
        size,
        type,
        normalized,
        stride,
        offset,
        boundBufferAtCall: boundBuffer,
        vao: state.boundVao,
      };
      calls.vertexAttribPointer.push(entry);
      events.push({ method: 'vertexAttribPointer', ...entry });
    },
    vertexAttribDivisor(location, divisor) {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(location) || { location };
      a.divisor = divisor;
      rec.attribs.set(location, a);
    },
    drawArraysInstanced(mode, first, count, instanceCount) {
      const rec = state.boundVao ? state.vaos.get(state.boundVao) : null;
      if (!rec) throw new Error('strict mock: drawArraysInstanced without a bound VAO');
      const vaoAttribs = [];
      for (const [, a] of rec.attribs) {
        if (a.enabled) vaoAttribs.push({ ...a });
      }
      const entry = {
        mode,
        first,
        count,
        instanceCount,
        program: state.currentProgram,
        vao: state.boundVao,
        arrayBufferAtDraw: state.arrayBuffer,
        vaoAttribs,
      };
      calls.drawArraysInstanced.push(entry);
      events.push({ method: 'drawArraysInstanced', instanceCount, arrayBufferAtDraw: state.arrayBuffer });
    },
    createShader(type) {
      return makeHandle('Shader', { type, source: '', compiled: true });
    },
    shaderSource(shader, source) {
      shader.source = source;
    },
    compileShader(shader) {
      shader.compiled = true;
    },
    getShaderParameter(shader, pname) {
      if (pname === C.COMPILE_STATUS) return shader.compiled !== false;
      return undefined;
    },
    getShaderInfoLog() {
      return '';
    },
    deleteShader(shader) {
      shader.deleted = true;
    },
    createProgram() {
      const program = makeHandle('Program', { uniforms: new Map() });
      state.programs.add(program);
      return program;
    },
    attachShader(program, shader) {
      if (!program.shaders) program.shaders = [];
      program.shaders.push(shader);
    },
    detachShader() {},
    linkProgram(program) {
      program.linked = true;
    },
    getProgramParameter(program, pname) {
      if (pname === C.LINK_STATUS) return program.linked !== false;
      return undefined;
    },
    getProgramInfoLog() {
      return '';
    },
    deleteProgram(program) {
      program.deleted = true;
      state.programs.delete(program);
    },
    useProgram(program) {
      state.currentProgram = program || null;
    },
    getUniformLocation(program, name) {
      if (!program.uniforms) program.uniforms = new Map();
      if (!program.uniforms.has(name)) program.uniforms.set(name, { __uniform: true, program, name });
      return program.uniforms.get(name);
    },
    uniform1i() {},
    uniform1f() {},
    uniform2f() {},
    createTexture() {
      const tex = makeHandle('Texture', { width: 0, height: 0, params: {}, uploads: [] });
      state.textures.set(tex, tex);
      return tex;
    },
    deleteTexture(tex) {
      if (tex) {
        tex.deleted = true;
        state.textures.delete(tex);
      }
    },
    activeTexture(unit) {
      state.activeTextureUnit = unit;
    },
    bindTexture(target, tex) {
      if (!state.textureUnits.has(state.activeTextureUnit)) state.textureUnits.set(state.activeTextureUnit, {});
      state.textureUnits.get(state.activeTextureUnit)[target] = tex || null;
    },
    texStorage2D(target, levels, internalFormat, width, height) {
      const unit = state.textureUnits.get(state.activeTextureUnit);
      const tex = unit ? unit[C.TEXTURE_2D] : null;
      if (tex) {
        tex.width = width;
        tex.height = height;
        tex.internalFormat = internalFormat;
        tex.storageLevels = levels;
      }
    },
    texSubImage2D(...args) {
      const unit = state.textureUnits.get(state.activeTextureUnit);
      const tex = unit ? unit[C.TEXTURE_2D] : null;
      if (tex) tex.uploads.push(args);
    },
    texParameteri(target, pname, param) {
      const unit = state.textureUnits.get(state.activeTextureUnit);
      const tex = unit ? unit[C.TEXTURE_2D] : null;
      if (tex) tex.params[pname] = param;
    },
    pixelStorei() {},
    viewport(x, y, w, h) {
      state.viewport = [x, y, w, h];
    },
    scissor(x, y, w, h) {
      state.scissorBox = [x, y, w, h];
    },
    clearColor(r, g, b, a) {
      state.clearColor = [r, g, b, a];
    },
    clear() {},
    enable(cap) {
      state.enabledCaps.add(cap);
    },
    disable(cap) {
      state.enabledCaps.delete(cap);
    },
    isEnabled(cap) {
      return state.enabledCaps.has(cap);
    },
    blendFunc(sf, df) {
      state.blendSrc = sf;
      state.blendDst = df;
      state.blendSrcAlpha = sf;
      state.blendDstAlpha = df;
    },
    blendFuncSeparate(sr, dr, sa, da) {
      state.blendSrc = sr;
      state.blendDst = dr;
      state.blendSrcAlpha = sa;
      state.blendDstAlpha = da;
    },
    blendEquation(mode) {
      state.blendEquation = mode;
      state.blendEquationAlpha = mode;
    },
    blendEquationSeparate(modeRGB, modeAlpha) {
      state.blendEquation = modeRGB;
      state.blendEquationAlpha = modeAlpha;
    },
    blendColor(r, g, b, a) {
      state.blendColor = [r, g, b, a];
    },
    colorMask(r, g, b, a) {
      state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
    },
    depthMask(value) {
      state.depthMask = Boolean(value);
    },
    depthFunc(fn) {
      state.depthFunc = fn;
    },
    cullFace(mode) {
      state.cullFaceMode = mode;
    },
    frontFace(mode) {
      state.frontFace = mode;
    },
    bindFramebuffer(target, fbo) {
      const bound = fbo || null;
      if (target === C.FRAMEBUFFER) {
        state.framebuffer = bound;
        state.readFramebuffer = bound;
        state.drawFramebuffer = bound;
      } else if (target === C.READ_FRAMEBUFFER) {
        state.readFramebuffer = bound;
      } else if (target === C.DRAW_FRAMEBUFFER) {
        state.drawFramebuffer = bound;
      }
    },
    getParameter(pname) {
      switch (pname) {
        case C.VERTEX_ARRAY_BINDING: return state.boundVao;
        case C.ARRAY_BUFFER_BINDING: return state.arrayBuffer;
        case C.ELEMENT_ARRAY_BUFFER_BINDING: {
          const rec = state.boundVao ? state.vaos.get(state.boundVao) : null;
          return rec ? rec.elementBuffer : null;
        }
        case C.ACTIVE_TEXTURE: return state.activeTextureUnit;
        case C.TEXTURE_BINDING_2D: {
          const unit = state.textureUnits.get(state.activeTextureUnit);
          return unit ? (unit[C.TEXTURE_2D] || null) : null;
        }
        case C.CURRENT_PROGRAM: return state.currentProgram;
        case C.VIEWPORT: return state.viewport.slice();
        case C.COLOR_WRITEMASK: return state.colorMask.slice();
        case C.COLOR_CLEAR_VALUE: return state.clearColor.slice();
        case C.BLEND_SRC_RGB: return state.blendSrc;
        case C.BLEND_DST_RGB: return state.blendDst;
        case C.BLEND_SRC_ALPHA: return state.blendSrcAlpha;
        case C.BLEND_DST_ALPHA: return state.blendDstAlpha;
        case C.BLEND_EQUATION_RGB: return state.blendEquation;
        case C.BLEND_EQUATION_ALPHA: return state.blendEquationAlpha;
        case C.BLEND_COLOR: return state.blendColor.slice();
        case C.SCISSOR_BOX: return state.scissorBox.slice();
        case C.FRAMEBUFFER_BINDING: return state.framebuffer;
        case C.READ_FRAMEBUFFER_BINDING: return state.readFramebuffer;
        case C.DRAW_FRAMEBUFFER_BINDING: return state.drawFramebuffer;
        case C.DEPTH_WRITEMASK: return state.depthMask;
        case C.DEPTH_FUNC: return state.depthFunc;
        case C.CULL_FACE_MODE: return state.cullFaceMode;
        case C.FRONT_FACE: return state.frontFace;
        case C.MAX_TEXTURE_SIZE: return 8192;
        case C.MAX_TEXTURE_IMAGE_UNITS: return 16;
        case C.MAX_RENDERBUFFER_SIZE: return 8192;
        case C.MAX_VIEWPORT_DIMS: return [8192, 8192];
        case C.MAX_VARYING_VECTORS: return 16;
        default: return undefined;
      }
    },
  };

  return gl;
}

// Independent reference CPU simulation of the GPU data store: bufferData(size)
// resets to zero bytes; expected source slices are written at recorded offsets.
function createCpuReference() {
  let bytes = new Uint8Array(0);
  return {
    allocate(size) {
      bytes = new Uint8Array(size);
    },
    write(offset, sourceBytes) {
      if (offset < 0 || offset + sourceBytes.byteLength > bytes.byteLength) {
        throw new RangeError(`reference write [${offset}, ${offset + sourceBytes.byteLength}) out of bounds (${bytes.byteLength})`);
      }
      bytes.set(sourceBytes, offset);
    },
    bytes() {
      return bytes;
    },
  };
}

function boxInstances(count, seed = 0) {
  const data = new Float32Array(count * STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    writeRenderInstance(data, i, {
      kind: RENDER_KIND.BOX,
      x: (seed + 1) * 11 + i * 13,
      y: seed * 3 + i * 7,
      w: 20 + i,
      h: 14 + (i % 5),
      color: [0.125 * ((i % 7) + 1), 0.25 + seed * 0.03125, 0.5, 1],
    });
  }
  return data;
}

function setColor(source, instanceIndex, rgba) {
  const base = instanceIndex * STRIDE_FLOATS + COLOR_FLOAT_OFFSET;
  for (let i = 0; i < 4; i += 1) source[base + i] = rgba[i];
}

function instanceBytes(source, instanceIndex) {
  if (source.BYTES_PER_ELEMENT === 4) {
    return new Uint8Array(source.buffer, source.byteOffset + instanceIndex * STRIDE_BYTES, STRIDE_BYTES);
  }
  return source.subarray(instanceIndex * STRIDE_BYTES, (instanceIndex + 1) * STRIDE_BYTES);
}

function applyExpectedUpload(model, call, source) {
  const expected = new Uint8Array(
    source.buffer,
    source.byteOffset + call.dstByteOffset,
    call.byteLength,
  );
  assert.deepEqual(call.dataBytes, expected, `uploaded payload [${call.dstByteOffset}, +${call.byteLength}) equals exact source bytes`);
  model.write(call.dstByteOffset, expected);
}

function renderFrame(gl, renderer, plan) {
  gl.clearLogs();
  renderer.beginFrame({ clear: false });
  renderer.drawPlan(typeof plan === 'function' ? plan() : plan);
  return renderer.endFrame();
}

function assertFrameUploadStats(stats, calls, expectedBytes, expectedCalls) {
  const actualBytes = calls.reduce((sum, call) => sum + call.byteLength, 0);
  assert.equal(actualBytes, expectedBytes, 'recorded bufferSubData bytes equal expected');
  if (expectedCalls !== undefined) assert.equal(calls.length, expectedCalls, 'recorded bufferSubData call count');
  assert.equal(stats.instanceUploadBytes, actualBytes, '_stats.instanceUploadBytes equals actual uploaded bytes');
  assert.equal(stats.uploadBytes, actualBytes, '_stats.uploadBytes equals actual uploaded bytes');
  assert.equal(stats.instanceUploadCalls, calls.length, '_stats.instanceUploadCalls equals actual call count');
}

function statsCounters(renderer) {
  return {
    instanceUploadBytes: renderer._stats.instanceUploadBytes,
    uploadBytes: renderer._stats.uploadBytes,
    instanceUploadCalls: renderer._stats.instanceUploadCalls,
  };
}

// Within one explicit beginFrame frame the stats counters accumulate across
// drawPlan calls, so per-drawPlan assertions compare the delta.
function assertUploadDelta(before, after, calls, expectedBytes, expectedCalls) {
  const actualBytes = calls.reduce((sum, call) => sum + call.byteLength, 0);
  assert.equal(actualBytes, expectedBytes, 'recorded bufferSubData bytes equal expected');
  if (expectedCalls !== undefined) assert.equal(calls.length, expectedCalls, 'recorded bufferSubData call count');
  assert.equal(after.instanceUploadBytes - before.instanceUploadBytes, actualBytes, 'instanceUploadBytes delta equals uploaded bytes');
  assert.equal(after.uploadBytes - before.uploadBytes, actualBytes, 'uploadBytes delta equals uploaded bytes');
  assert.equal(after.instanceUploadCalls - before.instanceUploadCalls, calls.length, 'instanceUploadCalls delta equals call count');
}

// Mirrors audit/src/air-web-boot/boot.mjs resetRendererFrameCaches today:
// resets the other renderer GL-state trackers but does NOT yet call
// invalidateBufferBindCache() (boot hookup is a follow-up), so the renderer's
// own entry invalidation must keep the bind target correct.
function simulateBootResetRendererFrameCaches(renderer) {
  if ('_vaoBoundThisFrame' in renderer) renderer._vaoBoundThisFrame = false;
  if ('_stateReadyThisFrame' in renderer) renderer._stateReadyThisFrame = false;
  if ('_frameProgram' in renderer) renderer._frameProgram = null;
  if ('_frameTexture' in renderer) renderer._frameTexture = null;
  if ('_frameGradTexture' in renderer) renderer._frameGradTexture = null;
  if ('_frameClipTexture' in renderer) renderer._frameClipTexture = null;
  if ('_samplersProgram' in renderer) renderer._samplersProgram = null;
  if ('_uniformsDirty' in renderer) renderer._uniformsDirty = true;
  if ('_foreignDirty' in renderer) renderer._foreignDirty = true;
  if ('_scissorOn' in renderer) renderer._scissorOn = false;
  if ('_hasLastClip' in renderer) renderer._hasLastClip = false;
  if ('_lastClip' in renderer && Array.isArray(renderer._lastClip)) {
    renderer._lastClip[0] = 0;
    renderer._lastClip[1] = 0;
    renderer._lastClip[2] = -1;
    renderer._lastClip[3] = 0;
  }
}

test('M1447/M10 first frame uploads exact used span (never capacity) from the gpu-uploader staging mirror and byte-identical GPU contents', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 256 });
  try {
    const capacityBytes = r.instanceBufferBytes;
    assert.equal(capacityBytes, 256 * STRIDE_BYTES, 'constructor allocates exact capacity bytes (256 * 176), no power-of-two rounding');
    assert.equal(r.instanceBuffer.byteLength, capacityBytes);
    const model = createCpuReference();
    model.allocate(capacityBytes);
    const source = boxInstances(5, 2);
    gl.trackSourceView(source);

    const stats = renderFrame(gl, r, { instances: source, count: 5, batchesInfo: [{ firstInstance: 0, count: 5 }] });
    assert.equal(gl.calls.bufferSubData.length, 1, 'one full-span upload on first draw');
    const call = gl.calls.bufferSubData[0];
    assert.equal(call.dstByteOffset, 0);
    assert.equal(call.byteLength, 5 * STRIDE_BYTES);
    assert.notEqual(call.byteLength, capacityBytes, 'capacity bytes are never uploaded');
    assert.equal(call.boundBuffer, r.instanceBuffer, 'upload targets the owned instanceBuffer');
    assert.ok(call.data instanceof Uint8Array, 'gpu-uploader uploads a subarray view of its byte staging mirror');
    assert.equal(call.data.length, 5 * STRIDE_BYTES);
    assert.equal(call.data.byteLength, 5 * STRIDE_BYTES);
    assert.equal(call.data.byteOffset % 4, 0);
    assert.equal(call.overload, '3-arg');
    applyExpectedUpload(model, call, source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes(), 'GPU buffer bytes equal reference CPU simulation');
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(source, i), `instance ${i} byte-identical on GPU`);
    }
    assert.ok(r.instanceBuffer.bytes.subarray(5 * STRIDE_BYTES).every((b) => b === 0), 'uninitialized capacity tail untouched');
    assertFrameUploadStats(stats, gl.calls.bufferSubData, 5 * STRIDE_BYTES, 1);
    const diag = r.instanceUploadStats;
    assert.equal(diag.uploads, 1);
    assert.equal(diag.bufferSubDataCalls, 1);
    assert.equal(diag.bytesUploaded, 5 * STRIDE_BYTES);
    assert.equal(diag.fullUploads, 1);
    assert.equal(diag.growthReallocations, 0);
    assert.equal(r.lastFrame, stats);
  } finally {
    r.dispose();
  }
});

test('M1447 automatic dirty tracking uploads only changed instance ranges with exact stats and byte-identical GPU contents', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 16 });
  try {
    const model = createCpuReference();
    model.allocate(r.instanceBufferBytes);
    const source = boxInstances(6, 1);
    gl.trackSourceView(source);
    const plan = () => ({ instances: source, count: 6, batchesInfo: [{ firstInstance: 0, count: 6 }] });

    const frame1 = renderFrame(gl, r, plan);
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].byteLength, 6 * STRIDE_BYTES);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], source);
    assertFrameUploadStats(frame1, gl.calls.bufferSubData, 6 * STRIDE_BYTES, 1);

    // Mutate one float inside instance 2 (color alpha) → one narrow instance range.
    setColor(source, 2, [0.5, 0.25, 0.125, 0.75]);
    const frame2 = renderFrame(gl, r, plan);
    assert.equal(gl.calls.bufferSubData.length, 1, 'one coalesced instance range');
    const c2 = gl.calls.bufferSubData[0];
    assert.equal(c2.dstByteOffset, 2 * STRIDE_BYTES);
    assert.equal(c2.byteLength, STRIDE_BYTES);
    assert.ok(c2.data instanceof Uint8Array);
    assert.equal(c2.data.length, STRIDE_BYTES);
    applyExpectedUpload(model, c2, source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    for (let i = 0; i < 6; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(source, i), `instance ${i} matches source`);
    }
    assertFrameUploadStats(frame2, gl.calls.bufferSubData, STRIDE_BYTES, 1);

    // Mutate instances 0 and 4: gap 3*STRIDE_BYTES > 64 → two separate instance ranges.
    setColor(source, 0, [0.9, 0.1, 0.2, 1]);
    setColor(source, 4, [0.1, 0.9, 0.2, 1]);
    const frame3 = renderFrame(gl, r, plan);
    assert.equal(gl.calls.bufferSubData.length, 2);
    assert.deepEqual(
      gl.calls.bufferSubData.map((c) => [c.dstByteOffset, c.byteLength]),
      [[0, STRIDE_BYTES], [4 * STRIDE_BYTES, STRIDE_BYTES]],
    );
    for (const call of gl.calls.bufferSubData) applyExpectedUpload(model, call, source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    for (let i = 0; i < 6; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(source, i), `instance ${i} matches after two-range update`);
    }
    assertFrameUploadStats(frame3, gl.calls.bufferSubData, 2 * STRIDE_BYTES, 2);

    // Idle redraw (identical bytes): no bufferSubData, zero stats, skipped counter increments.
    const beforeIdle = r.instanceUploadStats;
    const frame4 = renderFrame(gl, r, plan);
    assert.equal(gl.calls.bufferSubData.length, 0, 'unchanged redraw issues no bufferSubData');
    assert.equal(frame4.instanceUploadBytes, 0);
    assert.equal(frame4.uploadBytes, 0);
    assert.equal(frame4.instanceUploadCalls, 0);
    assert.equal(r.instanceUploadStats.skippedUnchanged, beforeIdle.skippedUnchanged + 1);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());

    const diag = r.instanceUploadStats;
    assert.equal(diag.uploads, 3);
    assert.equal(diag.bufferSubDataCalls, 4);
    assert.equal(diag.bytesUploaded, 6 * STRIDE_BYTES + STRIDE_BYTES + 2 * STRIDE_BYTES);
    assert.equal(diag.lastRangeCount, 0);
    assert.equal(diag.lastBytesUploaded, 0);
  } finally {
    r.dispose();
  }
});

test('M1447 explicit dirty ranges use gpu-uploader 64-byte gap merge, stay inside the source view bounds, and update the mirror', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 8 });
  try {
    const model = createCpuReference();
    model.allocate(r.instanceBufferBytes);
    const backing = boxInstances(10, 1);
    const viewOffsetFloats = 2 * STRIDE_FLOATS;
    const view = backing.subarray(viewOffsetFloats, viewOffsetFloats + 4 * STRIDE_FLOATS);
    const N = 4;
    const byteLimit = N * STRIDE_BYTES;
    gl.trackSourceView(view);
    const plan = (dirtyRanges) => ({
      instances: view,
      count: N,
      batchesInfo: [{ firstInstance: 0, count: N }],
      ...(dirtyRanges !== undefined ? { dirtyRanges } : {}),
    });

    // Initial full upload.
    renderFrame(gl, r, plan());
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].dstByteOffset, 0);
    assert.equal(gl.calls.bufferSubData[0].byteLength, byteLimit);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], view);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());

    // Gap == 64 merges: [4, 20) and [84, 100) → single [4, 100) upload.
    // Mutations stay inside safe float fields covered by the merged span.
    view[0 * STRIDE_FLOATS + 1] = 41.25;
    view[0 * STRIDE_FLOATS + 2] = 42.5;
    setColor(view, 0, [0.2, 0.4, 0.6, 0.8]);
    view[0 * STRIDE_FLOATS + 24] = 3.25;
    const gap64 = renderFrame(gl, r, plan([[4, 20], [84, 100]]));
    assert.equal(gl.calls.bufferSubData.length, 1, '<=64-byte gap merges into one bufferSubData');
    assert.equal(gl.calls.bufferSubData[0].dstByteOffset, 4);
    assert.equal(gl.calls.bufferSubData[0].byteLength, 96);
    assert.ok(gl.calls.bufferSubData[0].data instanceof Uint8Array);
    assert.equal(gl.calls.bufferSubData[0].data.length, 96, 'staging byte payload covers 96 bytes');
    applyExpectedUpload(model, gl.calls.bufferSubData[0], view);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    for (let i = 0; i < N; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(view, i), `instance ${i} byte-identical after merged upload`);
    }
    assertFrameUploadStats(gap64, gl.calls.bufferSubData, 96, 1);

    // Gap == 68 (>64) stays separate: [0, 16) and [84, 100) → two calls.
    view[0 * STRIDE_FLOATS + 1] = 51.5;
    view[0 * STRIDE_FLOATS + 24] = 4.5;
    const gap68 = renderFrame(gl, r, plan([[0, 16], [84, 100]]));
    assert.equal(gl.calls.bufferSubData.length, 2, '>64-byte gap stays separate');
    assert.deepEqual(
      gl.calls.bufferSubData.map((c) => [c.dstByteOffset, c.byteLength]),
      [[0, 16], [84, 16]],
    );
    for (const call of gl.calls.bufferSubData) applyExpectedUpload(model, call, view);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    for (let i = 0; i < N; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(view, i), `instance ${i} byte-identical after split upload`);
    }
    assertFrameUploadStats(gap68, gl.calls.bufferSubData, 32, 2);

    // Ranges clamp to [0, byteLimit): negative start, oversized end, and ranges
    // wholly beyond the source view (dropped). Payloads are view-relative.
    view[0 * STRIDE_FLOATS + 1] = 61.75;
    view[3 * STRIDE_FLOATS + (STRIDE_FLOATS - 1)] = 7.5; // last float of instance 3
    const clamped = renderFrame(gl, r, plan([[-100, 12], [520, 999999]]));
    assert.equal(gl.calls.bufferSubData.length, 2);
    assert.deepEqual(
      gl.calls.bufferSubData.map((c) => [c.dstByteOffset, c.byteLength]),
      [[0, 12], [520, 4 * STRIDE_BYTES - 520]],
    );
    for (const call of gl.calls.bufferSubData) applyExpectedUpload(model, call, view);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    for (let i = 0; i < N; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(view, i), `instance ${i} byte-identical after clamped upload`);
    }
    assertFrameUploadStats(clamped, gl.calls.bufferSubData, 12 + (4 * STRIDE_BYTES - 520), 2);

    const beyond = renderFrame(gl, r, plan([[1000, 2000]]));
    assert.equal(gl.calls.bufferSubData.length, 0, 'range wholly past the source view is dropped');
    assert.equal(beyond.instanceUploadBytes, 0);
    assert.equal(beyond.instanceUploadCalls, 0);

    const malformed = renderFrame(gl, r, plan([[NaN, 10], [30, 20], null]));
    assert.equal(gl.calls.bufferSubData.length, 0, 'malformed/dropped explicit ranges degrade to no upload');
    assert.equal(malformed.instanceUploadBytes, 0);

    // Explicit partial field update (color alpha of instance 1, bytes
    // STRIDE_BYTES + 76 .. + 80): the mirror must learn the written bytes so a
    // following auto redraw uploads 0.
    view[1 * STRIDE_FLOATS + 19] = 0.625;
    const fieldUpdate = renderFrame(gl, r, plan([[1 * STRIDE_BYTES + 76, 1 * STRIDE_BYTES + 80]]));
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].dstByteOffset, 1 * STRIDE_BYTES + 76);
    assert.equal(gl.calls.bufferSubData[0].byteLength, 4);
    assert.ok(gl.calls.bufferSubData[0].data instanceof Uint8Array);
    assert.equal(gl.calls.bufferSubData[0].data.byteLength, 4);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], view);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    assertFrameUploadStats(fieldUpdate, gl.calls.bufferSubData, 4, 1);

    const autoAfterExplicit = renderFrame(gl, r, plan());
    assert.equal(gl.calls.bufferSubData.length, 0, 'explicit upload updated the CPU mirror (auto redraw is idle)');
    assert.equal(autoAfterExplicit.instanceUploadBytes, 0);

    // Explicit dirty ranges are also accepted through the ctx argument form.
    view[1 * STRIDE_FLOATS + 1] = 71.125;
    gl.clearLogs();
    r.beginFrame({ clear: false });
    r.drawPlan(view, N, {
      batchesInfo: [{ firstInstance: 0, count: N }],
      dirtyRanges: [[4, 8]],
    });
    const ctxStats = r.endFrame();
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.deepEqual([gl.calls.bufferSubData[0].dstByteOffset, gl.calls.bufferSubData[0].byteLength], [4, 4]);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], view);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    assertFrameUploadStats(ctxStats, gl.calls.bufferSubData, 4, 1);
  } finally {
    r.dispose();
  }
});

test('M1447 64-byte gap merge boundary in _uploadInstances (<=64 merges, >64 separates)', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1, initialCapacity: 4 });
  try {
    const data = boxInstances(2, 1);
    gl.trackSourceView(data);

    gl.clearLogs();
    r._uploadInstances(data, 2, { dirtyRanges: [[0, 8], [72, 80], [136, 144], [200, 208], [300, 308]] });
    // 72-8=64 merge, 136-80=56 merge, 200-144=56 merge → [0, 208]; 300-208=92 > 64 stays separate.
    assert.deepEqual(
      gl.calls.bufferSubData.map((c) => [c.dstByteOffset, c.byteLength]),
      [[0, 208], [300, 8]],
    );

    gl.clearLogs();
    r._uploadInstances(data, 2, { dirtyRanges: [[0, 8], [76, 84]] });
    // 76-8=68 > 64 → two separate narrow ranges.
    assert.deepEqual(
      gl.calls.bufferSubData.map((c) => [c.dstByteOffset, c.byteLength]),
      [[0, 8], [76, 8]],
    );

    gl.clearLogs();
    r._uploadInstances(data, 2, { dirtyRanges: [[100, 120], [0, 16], [10, 20]] });
    // Overlapping/out-of-order entries sort and merge (gap 80 prevents joining the last).
    assert.deepEqual(
      gl.calls.bufferSubData.map((c) => [c.dstByteOffset, c.byteLength]),
      [[0, 20], [100, 20]],
    );
  } finally {
    r.dispose();
  }
});

test('M1447/M10 buffer growth retains the WebGLBuffer, grows exact capacity without power-of-two realloc, and re-uploads only dirty ranges', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 4 });
  try {
    const initialBytes = r.instanceBufferBytes;
    assert.equal(initialBytes, 4 * STRIDE_BYTES, 'exact initial capacity (4 * 176), no power-of-two rounding');
    const model = createCpuReference();
    model.allocate(initialBytes);
    const patternA = boxInstances(3, 1);
    gl.trackSourceView(patternA);
    const frame0 = renderFrame(gl, r, { instances: patternA, count: 3, batchesInfo: [{ firstInstance: 0, count: 3 }] });
    assert.equal(gl.calls.bufferSubData.length, 1);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], patternA);
    assert.equal(frame0.instanceBufferBytes, initialBytes);
    assert.equal(frame0.instanceUploadBytes, 3 * STRIDE_BYTES);

    // Frame 1: 20 instances force growth 4 -> 20 instances (3520 exact bytes).
    // The uploader's CPU staging mirror is preserved across the growth
    // bufferData; the first 3 instances match it, so only the changed 3..19
    // range is uploaded while the retained GPU store keeps earlier bytes.
    const grown = boxInstances(20, 1);
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(instanceBytes(grown, i), instanceBytes(patternA, i), `precondition: instance ${i} identical across frames`);
    }
    const oldBytes = model.bytes().slice();
    model.allocate(20 * STRIDE_BYTES);
    model.write(0, oldBytes.subarray(0, Math.min(oldBytes.length, 20 * STRIDE_BYTES)));
    gl.trackSourceView(grown);
    gl.clearLogs();
    r.beginFrame({ clear: false });
    const stats = r.drawPlan({ instances: grown, count: 20, batchesInfo: [{ firstInstance: 0, count: 20 }] });
    r.endFrame();
    assert.equal(r.instanceBufferBytes, 20 * STRIDE_BYTES);
    assert.equal(r.instanceBuffer.byteLength, 20 * STRIDE_BYTES);
    assert.equal(gl.calls.bufferData.length, 1, 'one bufferData reallocation');
    assert.equal(gl.calls.bufferData[0].buffer, r.instanceBuffer, 'same WebGLBuffer handle is retained across growth');
    assert.equal(gl.calls.bufferData[0].byteLength, 20 * STRIDE_BYTES);
    assert.equal(gl.calls.bufferData[0].isSizeAllocation, false, 'uploader grows by uploading the preserved staging mirror');
    assert.equal(gl.calls.bufferSubData.length, 1, 'post-growth upload is one coalesced dirty range');
    const growthUpload = gl.calls.bufferSubData[0];
    assert.equal(growthUpload.dstByteOffset, 3 * STRIDE_BYTES, 'unchanged prefix is not re-uploaded after growth');
    assert.equal(growthUpload.byteLength, 17 * STRIDE_BYTES);
    applyExpectedUpload(model, growthUpload, grown);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes(), 'post-growth GPU bytes equal reference CPU simulation (no stale bytes)');
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(grown, i), `instance ${i} byte-identical after growth`);
    }
    assert.ok(r.instanceBuffer.bytes.every((b, idx) => idx < 20 * STRIDE_BYTES ? true : b === 0), 'no stale tail beyond exact grown store');
    assertFrameUploadStats(stats, gl.calls.bufferSubData, 17 * STRIDE_BYTES, 1);
    assert.equal(stats.instanceBufferBytes, 20 * STRIDE_BYTES);
    assert.equal(r.instanceUploadStats.growthReallocations, 1);
    assert.equal(r.instanceUploadStats.fullUploads, 1, 'only the first frame uploaded the full used span');

    // Frame 2: smaller count never shrinks/reallocates; a single edited
    // instance uploads one narrow instance range while the rest of the grown
    // store stays intact.
    const prefix = grown.subarray(0, 5 * STRIDE_FLOATS);
    gl.trackSourceView(prefix);
    setColor(prefix, 1, [0.75, 0.5, 0.25, 1]);
    const stats2 = renderFrame(gl, r, { instances: prefix, count: 5, batchesInfo: [{ firstInstance: 0, count: 5 }] });
    assert.equal(gl.calls.bufferData.length, 0, 'no reallocation for smaller frame');
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.deepEqual(
      [gl.calls.bufferSubData[0].dstByteOffset, gl.calls.bufferSubData[0].byteLength],
      [1 * STRIDE_BYTES, STRIDE_BYTES],
    );
    applyExpectedUpload(model, gl.calls.bufferSubData[0], prefix);
    assert.equal(r.instanceBufferBytes, 20 * STRIDE_BYTES, 'capacity unchanged for smaller frame');
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(prefix, i), `instance ${i} matches edited prefix`);
    }
    for (let i = 5; i < 20; i += 1) {
      assert.deepEqual(instanceBytes(r.instanceBuffer.bytes, i), instanceBytes(grown, i), `instance ${i} retained beyond current count`);
    }
    assertFrameUploadStats(stats2, gl.calls.bufferSubData, STRIDE_BYTES, 1);
    assert.equal(r.instanceUploadStats.growthReallocations, 1);
  } finally {
    r.dispose();
  }
});

test('M1447 bindBuffer dedup skips redundant binds while ARRAY_BUFFER is instanceBuffer before every vertexAttribPointer and draw', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 16 });
  try {
    const source = boxInstances(3, 1);
    gl.trackSourceView(source);
    const batches = [0, 1, 2].map((i) => ({ firstInstance: i, count: 1 }));

    // Inside one explicit frame: upload bind + drawPlan bind + 3 batches × 11
    // attrib pointers collapse to ONE ARRAY_BUFFER bind.
    r.beginFrame({ clear: false });
    gl.clearLogs();
    r.drawPlan({ instances: source, count: 3, batchesInfo: batches });
    assert.equal(gl.calls.bindBuffer.length, 1, 'redundant consecutive binds deduplicated');
    assert.equal(gl.calls.bindBuffer[0].target, gl.ARRAY_BUFFER);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    assert.equal(gl.calls.drawArraysInstanced.length, 3);
    assert.equal(gl.calls.vertexAttribPointer.length, 3 * INSTANCE_ATTRIBS.length);
    for (const p of gl.calls.vertexAttribPointer) {
      assert.equal(p.boundBufferAtCall, r.instanceBuffer, `vertexAttribPointer loc ${p.location} observed instanceBuffer`);
    }
    for (const d of gl.calls.drawArraysInstanced) {
      assert.equal(d.arrayBufferAtDraw, r.instanceBuffer, 'draw issued with instanceBuffer bound');
      for (const a of d.vaoAttribs) {
        if (a.location >= 1) assert.equal(a.buffer, r.instanceBuffer, `draw VAO attrib ${a.location} captured instanceBuffer`);
      }
    }

    // Second drawPlan in the same frame with a partial change: each drawPlan
    // entry re-invalidates the ARRAY_BUFFER cache (M1447 R1 P1: foreign raw
    // binds may have happened between calls), so exactly ONE real bind is
    // issued for the entry (upload bind) and the post-upload/drawPlan/3×10
    // attrib binds still collapse onto it.
    setColor(source, 0, [0.3, 0.6, 0.9, 1]);
    gl.clearLogs();
    r.drawPlan({ instances: source, count: 3, batchesInfo: batches });
    assert.equal(gl.calls.bindBuffer.length, 1, 'one entry bind per drawPlan, internal binds deduped');
    assert.equal(gl.calls.bindBuffer[0].target, gl.ARRAY_BUFFER);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].dstByteOffset, 0);
    assert.equal(gl.calls.bufferSubData[0].byteLength, STRIDE_BYTES);
    assert.equal(gl.calls.bufferSubData[0].boundBuffer, r.instanceBuffer);
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    r.endFrame();

    // Standalone drawPlan under a foreign ambient ARRAY_BUFFER: instanceBuffer
    // is bound first, then ambient state is restored exactly.
    const foreign = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, foreign);
    gl.clearLogs();
    r.drawPlan({ instances: source, count: 3, batchesInfo: batches });
    assert.equal(gl.state.arrayBuffer, foreign, 'standalone drawPlan restores ambient ARRAY_BUFFER');
    assert.ok(gl.calls.bindBuffer.length >= 2, 'instanceBuffer bind + ambient restore bind');
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer, 'first bind in the standalone draw is instanceBuffer');
    assert.equal(gl.calls.bindBuffer[gl.calls.bindBuffer.length - 1].buffer, foreign, 'last bind restores foreign buffer');
    const firstAttribEvent = gl.events.findIndex((e) => e.method === 'vertexAttribPointer');
    const firstInstanceBindEvent = gl.events.findIndex((e) => e.method === 'bindBuffer' && e.buffer === r.instanceBuffer);
    assert.ok(firstInstanceBindEvent >= 0 && firstInstanceBindEvent < firstAttribEvent, 'instanceBuffer bound before vertexAttribPointer');
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);

    // Explicit frame after external raw bind + unchanged data (upload skipped):
    // the attrib bind must still be issued because frame start invalidates cache.
    gl.bindBuffer(gl.ARRAY_BUFFER, foreign);
    gl.clearLogs();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: source, count: 3, batchesInfo: batches });
    assert.equal(gl.calls.bufferSubData.length, 0, 'unchanged data issues no upload');
    assert.ok(gl.calls.bindBuffer.length >= 1, 'bind issued even when upload was skipped');
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    r.endFrame();
    assert.equal(gl.state.arrayBuffer, foreign, 'endFrame restores ambient ARRAY_BUFFER');

    // Mid-frame split-drain handoff: foreign game pass binds another buffer,
    // restoreRendererContextState rewinds, and the suffix draw re-binds
    // instanceBuffer before vertexAttribPointer.
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.clearLogs();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: source, count: 3, batchesInfo: batches });
    gl.bindBuffer(gl.ARRAY_BUFFER, foreign); // foreign game pass
    assert.equal(r.restoreRendererContextState(), true, 'pre-drain restore succeeds');
    assert.equal(gl.state.arrayBuffer, null, 'pre-AIR snapshot (null) rewound before resume');
    gl.clearLogs();
    r.drawPlan({ instances: source, count: 3, batchesInfo: batches });
    assert.equal(gl.calls.bufferSubData.length, 0, 'suffix draw uploads nothing (unchanged)');
    assert.ok(gl.calls.bindBuffer.length >= 1);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer, 'suffix draw re-binds instanceBuffer after handoff');
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1447 R1 P1 foreign raw ARRAY_BUFFER bind between in-frame drawPlans never poisons upload, growth, or vertexAttribPointer targets', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 4 });
  try {
    const model = createCpuReference();
    model.allocate(r.instanceBufferBytes);
    const source = boxInstances(4, 1);
    gl.trackSourceView(source);
    const plan = { instances: source, count: 4, batchesInfo: [{ firstInstance: 0, count: 4 }] };

    // Prefix drawPlan in an open explicit frame warms the ARRAY_BUFFER cache.
    r.beginFrame({ clear: false });
    gl.clearLogs();
    const prefixStats = r.drawPlan(plan);
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].boundBuffer, r.instanceBuffer);
    assert.equal(gl.calls.bindBuffer.length, 1);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    assertFrameUploadStats(prefixStats, gl.calls.bufferSubData, 4 * STRIDE_BYTES, 1);

    // Foreign code (Three.js / custom present hook) issues a raw bindBuffer of
    // its own 8192-byte VBO and leaves it bound between two AIR drawPlans.
    const other = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.bufferData(gl.ARRAY_BUFFER, 8192, gl.DYNAMIC_DRAW);
    assert.equal(other.byteLength, 8192);
    gl.clearLogs();

    // 1) Changed data in the fast-path suffix drawPlan: upload must target
    // instanceBuffer, first bind must be instanceBuffer, and all attribs/draws
    // must observe instanceBuffer.
    setColor(source, 1, [0.2, 0.4, 0.6, 0.8]);
    const beforeSuffix = statsCounters(r);
    const suffixStats = r.drawPlan(plan);
    assert.equal(gl.calls.bufferSubData.length, 1, 'mutated instance uploaded');
    assert.equal(gl.calls.bufferSubData[0].boundBuffer, r.instanceBuffer, 'bufferSubData targets instanceBuffer, not foreign other');
    assert.notEqual(gl.calls.bufferSubData[0].boundBuffer, other);
    assert.deepEqual(
      [gl.calls.bufferSubData[0].dstByteOffset, gl.calls.bufferSubData[0].byteLength],
      [STRIDE_BYTES, STRIDE_BYTES],
    );
    assert.equal(gl.calls.bindBuffer.length, 1, 'one entry bind per drawPlan, rest deduped');
    assert.equal(gl.calls.bindBuffer[0].target, gl.ARRAY_BUFFER);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer, 'first bind after foreign raw bind is instanceBuffer');
    assert.equal(other.byteLength, 8192, 'foreign VBO store untouched');
    assert.ok(other.bytes.every((b) => b === 0), 'foreign VBO bytes untouched');
    for (const p of gl.calls.vertexAttribPointer) {
      assert.equal(p.boundBufferAtCall, r.instanceBuffer, `attrib ${p.location} captured instanceBuffer`);
    }
    for (const d of gl.calls.drawArraysInstanced) {
      assert.equal(d.arrayBufferAtDraw, r.instanceBuffer, 'draw issued with instanceBuffer bound');
    }
    applyExpectedUpload(model, gl.calls.bufferSubData[0], source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    assertUploadDelta(beforeSuffix, suffixStats, gl.calls.bufferSubData, STRIDE_BYTES, 1);

    // 2) Unchanged data after another foreign raw bind: upload is skipped, yet
    // the entry still re-binds instanceBuffer before vertexAttribPointer/draws.
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.clearLogs();
    r.drawPlan(plan);
    assert.equal(gl.calls.bufferSubData.length, 0, 'unchanged data skips upload');
    assert.equal(gl.calls.bindBuffer.length, 1, 'entry re-binds even when upload was skipped');
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    assert.equal(other.byteLength, 8192);
    assert.ok(other.bytes.every((b) => b === 0));

    // 3) Growth after foreign raw bind: bufferData must reallocate
    // instanceBuffer (4→8 instances → 1408 exact bytes), never the foreign VBO.
    const grownSource = boxInstances(8, 1);
    gl.trackSourceView(grownSource);
    const preGrowBytes = model.bytes().slice();
    model.allocate(8 * STRIDE_BYTES);
    model.write(0, preGrowBytes.subarray(0, Math.min(preGrowBytes.length, 8 * STRIDE_BYTES)));
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.clearLogs();
    const beforeGrowth = statsCounters(r);
    const growthStats = r.drawPlan({ instances: grownSource, count: 8, batchesInfo: [{ firstInstance: 0, count: 8 }] });
    assert.equal(r.instanceBufferBytes, 8 * STRIDE_BYTES);
    assert.equal(r.instanceBuffer.byteLength, 8 * STRIDE_BYTES, 'instanceBuffer grown (same handle) to exact 8-instance bytes');
    assert.equal(other.byteLength, 8192, 'foreign VBO byteLength untouched by growth');
    assert.equal(gl.calls.bufferData.length, 1);
    assert.equal(gl.calls.bufferData[0].buffer, r.instanceBuffer, 'growth bufferData targets instanceBuffer');
    assert.equal(gl.calls.bufferData[0].byteLength, 8 * STRIDE_BYTES);
    assert.ok(gl.calls.bufferSubData.length >= 1);
    for (const c of gl.calls.bufferSubData) assert.equal(c.boundBuffer, r.instanceBuffer, 'post-growth uploads target instanceBuffer');
    assert.ok(gl.calls.bindBuffer.every((c) => c.buffer === r.instanceBuffer), 'all binds in growth draw target instanceBuffer');
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    for (const c of gl.calls.bufferSubData) applyExpectedUpload(model, c, grownSource);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    // Dirty runs: instance 1 (edited earlier) and instances 4..7 (new beyond
    // the preserved staging prefix) → two ranges, 5 instances / 2 calls.
    assertUploadDelta(beforeGrowth, growthStats, gl.calls.bufferSubData, 5 * STRIDE_BYTES, 2);
    assert.ok(other.bytes.every((b) => b === 0), 'foreign VBO bytes untouched by growth');
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1447 R1 P1 boot resetRendererFrameCaches-style boundary re-binds before suffix upload, attribs and draws', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 16 });
  try {
    const model = createCpuReference();
    model.allocate(r.instanceBufferBytes);
    const source = boxInstances(4, 2);
    gl.trackSourceView(source);
    const plan = { instances: source, count: 4, batchesInfo: [{ firstInstance: 0, count: 4 }] };

    r.beginFrame({ clear: false });
    gl.clearLogs();
    const prefixStats = r.drawPlan(plan); // prefix warms the bind cache
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bindBuffer.length, 1);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    assertFrameUploadStats(prefixStats, gl.calls.bufferSubData, 4 * STRIDE_BYTES, 1);

    // Foreign raw bind + boot.mjs resetRendererFrameCaches flags (without any
    // ARRAY_BUFFER cache hookup, as boot.mjs is today) inside the open frame.
    const other = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.bufferData(gl.ARRAY_BUFFER, 8192, gl.DYNAMIC_DRAW);
    simulateBootResetRendererFrameCaches(r);
    gl.clearLogs();
    setColor(source, 2, [0.15, 0.35, 0.55, 0.75]);
    const beforeSuffix = statsCounters(r);
    const stats = r.drawPlan(plan);
    assert.equal(gl.calls.bufferSubData.length, 1, 'suffix upload still happens');
    assert.equal(gl.calls.bufferSubData[0].boundBuffer, r.instanceBuffer, 'suffix upload targets instanceBuffer, not foreign other');
    assert.deepEqual(
      [gl.calls.bufferSubData[0].dstByteOffset, gl.calls.bufferSubData[0].byteLength],
      [2 * STRIDE_BYTES, STRIDE_BYTES],
    );
    assert.ok(gl.calls.bindBuffer.length >= 1);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer, 'suffix draw re-binds instanceBuffer after boot-style reset');
    assert.ok(gl.calls.bindBuffer.every((c) => c.buffer === r.instanceBuffer));
    assert.equal(other.byteLength, 8192);
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    applyExpectedUpload(model, gl.calls.bufferSubData[0], source);
    assert.deepEqual(r.instanceBuffer.bytes, model.bytes());
    assertUploadDelta(beforeSuffix, stats, gl.calls.bufferSubData, STRIDE_BYTES, 1);

    // Unchanged suffix after another foreign bind + boot-style reset: no
    // upload, but still re-binds before every attrib pointer and draw.
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    simulateBootResetRendererFrameCaches(r);
    gl.clearLogs();
    const beforeIdle = statsCounters(r);
    const idleStats = r.drawPlan(plan);
    assert.equal(gl.calls.bufferSubData.length, 0, 'unchanged suffix uploads nothing');
    assert.equal(idleStats.instanceUploadBytes - beforeIdle.instanceUploadBytes, 0);
    assert.equal(idleStats.instanceUploadCalls - beforeIdle.instanceUploadCalls, 0);
    assert.equal(gl.calls.bindBuffer.length, 1, 'unchanged suffix still re-binds once');
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    for (const p of gl.calls.vertexAttribPointer) assert.equal(p.boundBufferAtCall, r.instanceBuffer);
    for (const d of gl.calls.drawArraysInstanced) assert.equal(d.arrayBufferAtDraw, r.instanceBuffer);
    assert.ok(other.bytes.every((b) => b === 0));
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1447 R1 P1 direct _uploadInstances / _bindInstanceAttribOffsets / growth calls after a foreign raw bind always target instanceBuffer', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 4 });
  try {
    const source = boxInstances(4, 3);
    gl.trackSourceView(source);
    r.beginFrame({ clear: false });
    gl.clearLogs();
    r.drawPlan({ instances: source, count: 4, batchesInfo: [{ firstInstance: 0, count: 4 }] });
    assert.equal(gl.calls.bindBuffer.length, 1);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);

    const other = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.bufferData(gl.ARRAY_BUFFER, 8192, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, other); // leave the foreign VBO bound
    gl.clearLogs();

    // Direct _uploadInstances after foreign raw bind + mutated source.
    setColor(source, 0, [0.6, 0.4, 0.2, 1]);
    const uploaded = r._uploadInstances(source, 4);
    assert.equal(uploaded, STRIDE_BYTES);
    assert.equal(gl.calls.bindBuffer.length, 1, 'direct _uploadInstances entry re-binds');
    assert.equal(gl.calls.bindBuffer[0].target, gl.ARRAY_BUFFER);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].boundBuffer, r.instanceBuffer, 'direct _uploadInstances targets instanceBuffer, not other');
    assert.equal(other.byteLength, 8192);
    assert.ok(other.bytes.every((b) => b === 0));

    // Direct _bindInstanceAttribOffsets after another foreign raw bind.
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.clearLogs();
    r._bindInstanceAttribOffsets(2);
    assert.equal(gl.calls.bindBuffer.length, 1);
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer, 'direct _bindInstanceAttribOffsets re-binds instanceBuffer');
    assert.equal(gl.calls.vertexAttribPointer.length, INSTANCE_ATTRIBS.length);
    for (const p of gl.calls.vertexAttribPointer) {
      assert.equal(p.boundBufferAtCall, r.instanceBuffer, `attrib ${p.location} captured instanceBuffer`);
    }

    // Direct growth call after foreign raw bind: bufferData reallocates
    // instanceBuffer (4→10 capacity instances → 1760 exact bytes), never other.
    assert.equal(r.instanceBuffer.byteLength, 4 * STRIDE_BYTES);
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    gl.clearLogs();
    r._ensureInstanceBufferCapacity(10);
    assert.equal(gl.calls.bufferData.length, 1);
    assert.equal(gl.calls.bufferData[0].buffer, r.instanceBuffer, 'direct growth bufferData targets instanceBuffer');
    assert.equal(gl.calls.bufferData[0].byteLength, 10 * STRIDE_BYTES);
    assert.equal(r.instanceBuffer.byteLength, 10 * STRIDE_BYTES);
    assert.equal(other.byteLength, 8192, 'foreign VBO byteLength untouched by direct growth');
    assert.ok(other.bytes.every((b) => b === 0));
    assert.ok(gl.calls.bindBuffer.length >= 1);
    assert.ok(gl.calls.bindBuffer.every((c) => c.buffer === r.instanceBuffer));
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);

    // Public invalidation hook for future boot.mjs resetRendererFrameCaches
    // hookup: after it runs, the next cache-mediated bind is re-issued.
    assert.equal(typeof r.invalidateBufferBindCache, 'function');
    gl.bindBuffer(gl.ARRAY_BUFFER, other);
    r.invalidateBufferBindCache();
    gl.clearLogs();
    r._bindArrayBuffer(r.instanceBuffer);
    assert.equal(gl.calls.bindBuffer.length, 1, 'invalidateBufferBindCache forces the next bind');
    assert.equal(gl.calls.bindBuffer[0].buffer, r.instanceBuffer);
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1447 _uploadInstances clamps to view bounds for short views, skips count 0, and stats match actual bytes', () => {
  const gl = createStrictRecordGL();
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1, initialCapacity: 4 });
  try {
    // A one-instance view asked to upload three instances must never read past
    // the view: only the 176 available bytes are uploaded.
    const short = boxInstances(1, 3);
    gl.trackSourceView(short);
    gl.clearLogs();
    const bytes = r._uploadInstances(short, 3);
    assert.equal(bytes, STRIDE_BYTES);
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].dstByteOffset, 0);
    assert.equal(gl.calls.bufferSubData[0].byteLength, STRIDE_BYTES);
    assert.ok(gl.calls.bufferSubData[0].data instanceof Uint8Array);
    assert.equal(gl.calls.bufferSubData[0].data.length, STRIDE_BYTES);

    gl.clearLogs();
    assert.equal(r._uploadInstances(short, 0), 0, 'count 0 is a no-op');
    assert.equal(gl.calls.bufferSubData.length, 0);

    gl.clearLogs();
    const explicitBytes = r._uploadInstances(short, 1, { dirtyRanges: [[0, 99999]] });
    assert.equal(explicitBytes, STRIDE_BYTES, 'oversized dirty range clamps to the source view bounds');
    assert.equal(gl.calls.bufferSubData.length, 1);
    assert.equal(gl.calls.bufferSubData[0].byteLength, STRIDE_BYTES);
    assert.deepEqual(gl.calls.bufferSubData[0].dataBytes, new Uint8Array(short.buffer, short.byteOffset, STRIDE_BYTES));
  } finally {
    r.dispose();
  }
});
