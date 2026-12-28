/**
 * 纯 JS WebGL2 mock（无第三方依赖、无 node: 依赖），记录全部 GL 调用与 VAO/buffer/texture/状态。
 * 支持按 GLES 3.0 instanced vertex fetch 语义从 VAO 属性快照 + VBO 字节还原每个实例的属性值
 * （fetchInstancedAttribute），并建模 getParameter/isEnabled/colorMask/blendEquation/scissor 等共享上下文状态。
 */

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
    STENCIL_VALUE_MASK: 0x0b93,
    STENCIL_REF: 0x0b97,
    STENCIL_FUNC: 0x0b92,
    STENCIL_FAIL: 0x0b94,
    STENCIL_PASS_DEPTH_FAIL: 0x0b95,
    STENCIL_PASS_DEPTH_PASS: 0x0b96,
    STENCIL_WRITEMASK: 0x0b98,
    EQUAL: 0x0202,
    ALWAYS: 0x0207,
    KEEP: 0x1e00,
    INVERT: 0x150a,
    REPLACE: 0x1e01,
  };

  const calls = [];
  const byMethod = Object.create(null);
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
    stencilMask: 0xff,
    stencilFunc: { func: 0x0207, ref: 0, mask: 0xff },
    stencilOp: { sfail: 0x1e00, dpfail: 0x1e00, dppass: 0x1e00 },
    clearCalls: [],
    programsUsed: [],
    draws: [],
    uploads: [],
    texUploads: [],
    vaos: new Map(),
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
    deleteVertexArray: (vao) => {
      state.vaos.delete(vao);
    },
    createBuffer: () => makeHandle('Buffer', { data: null, bytes: new Uint8Array(0), byteLength: 0 }),
    deleteBuffer: (buf) => {
      if (buf) buf.deleted = true;
    },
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
      Object.assign(a, {
        size,
        type,
        normalized,
        stride,
        offset,
        buffer: state.arrayBuffer,
      });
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
      const vaoAttribs = [];
      const rec = state.vaos.get(state.boundVao);
      if (rec) {
        for (const [loc, a] of rec.attribs) {
          if (!a.enabled) continue;
          vaoAttribs.push({
            location: loc,
            size: a.size,
            type: a.type,
            normalized: a.normalized,
            stride: a.stride,
            offset: a.offset,
            divisor: a.divisor || 0,
            buffer: a.buffer || null,
          });
        }
      }
      state.draws.push({
        type: 'drawArraysInstanced',
        mode,
        first,
        count,
        instances: instanceCount,
        vao: state.boundVao,
        program: state.currentProgram,
        vaoAttribs,
      });
    },
    createShader: (type) => makeHandle('Shader', { type, source: '', compiled: true }),
    shaderSource: (shader, source) => {
      shader.source = source;
    },
    compileShader: (shader) => {
      shader.compiled = gl.compileOk && !gl.failCompile;
    },
    getShaderParameter: (shader, pname) => {
      if (pname === constants.COMPILE_STATUS) return shader.compiled !== false;
      return true;
    },
    getShaderInfoLog: (shader) => (shader.compiled === false ? gl.shaderInfoLogText : ''),
    deleteShader: (shader) => {
      shader.deleted = true;
    },
    createProgram: () => makeHandle('Program', { shaders: [], linked: true, uniforms: new Map() }),
    attachShader: (program, shader) => {
      program.shaders.push(shader);
    },
    detachShader: () => {},
    linkProgram: (program) => {
      program.linked = gl.linkOk && !gl.failLink;
    },
    getProgramParameter: (program, pname) => {
      if (pname === constants.LINK_STATUS) return program.linked !== false;
      return true;
    },
    getProgramInfoLog: (program) => (program.linked === false ? gl.programInfoLogText : ''),
    deleteProgram: (program) => {
      program.deleted = true;
    },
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
    uniform1i: (loc, v0) => {
      if (loc) state[`uniform_${loc.name}`] = v0;
    },
    uniform1f: (loc, v0) => {
      if (loc) state[`uniform_${loc.name}`] = v0;
    },
    uniform2f: (loc, v0, v1) => {
      if (loc) state[`uniform_${loc.name}`] = [v0, v1];
    },
    viewport: (x, y, w, h) => {
      state.viewport = [x, y, w, h];
    },
    clearColor: (r, g, b, a) => {
      state.clearColor = [r, g, b, a];
    },
    clear: (mask) => {
      state.clearCalls.push(mask);
    },
    enable: (cap) => {
      state.enabledCaps.add(cap);
    },
    disable: (cap) => {
      state.enabledCaps.delete(cap);
    },
    isEnabled: (cap) => state.enabledCaps.has(cap),
    blendFunc: (sf, df) => {
      state.blendFunc = [sf, df, sf, df];
    },
    blendFuncSeparate: (sr, dr, sa, da) => {
      state.blendFunc = [sr, dr, sa, da];
    },
    blendEquation: (mode) => {
      state.blendEquation = mode;
      state.blendEquationAlpha = mode;
    },
    blendEquationSeparate: (modeRGB, modeAlpha) => {
      state.blendEquation = modeRGB;
      state.blendEquationAlpha = modeAlpha;
    },
    colorMask: (r, g, b, a) => {
      state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
    },
    scissor: (x, y, w, h) => {
      state.scissor = [x, y, w, h];
    },
    stencilMask: (mask) => {
      state.stencilMask = Number(mask) & 0xff;
    },
    stencilFunc: (func, ref, mask) => {
      state.stencilFunc = { func, ref: Number(ref) & 0xff, mask: Number(mask) & 0xff };
    },
    stencilOp: (sfail, dpfail, dppass) => {
      state.stencilOp = { sfail, dpfail, dppass };
    },
    activeTexture: (unit) => {
      state.activeTextureUnit = unit;
    },
    bindTexture: (target, tex) => {
      if (tex !== null && tex !== undefined && typeof tex !== 'object') {
        if (!state.invalidTextureBinds) state.invalidTextureBinds = [];
        state.invalidTextureBinds.push(tex);
      }
      if (!state.textureUnits.has(state.activeTextureUnit)) state.textureUnits.set(state.activeTextureUnit, {});
      state.textureUnits.get(state.activeTextureUnit)[target] = tex || null;
    },
    createTexture: () => makeHandle('Texture', { width: 0, height: 0, immutable: false, storageLevels: 0, uploads: [] }),
    deleteTexture: (tex) => {
      if (tex) tex.deleted = true;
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
    pixelStorei: () => {},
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
        case constants.STENCIL_WRITEMASK: return state.stencilMask;
        case constants.STENCIL_FUNC: return state.stencilFunc.func;
        case constants.STENCIL_REF: return state.stencilFunc.ref;
        case constants.STENCIL_VALUE_MASK: return state.stencilFunc.mask;
        case constants.STENCIL_FAIL: return state.stencilOp.sfail;
        case constants.STENCIL_PASS_DEPTH_FAIL: return state.stencilOp.dpfail;
        case constants.STENCIL_PASS_DEPTH_PASS: return state.stencilOp.dppass;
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

/**
 * GLES 3.0 instanced vertex fetch simulation for one recorded draw call:
 * element = floor(instanceIndex / divisor) for instanced attribs, byteBase = offset + element * stride.
 */
export function fetchInstancedAttribute(draw, location, instanceIndex) {
  if (!draw || !Array.isArray(draw.vaoAttribs)) return null;
  const a = draw.vaoAttribs.find((x) => x.location === location);
  if (!a) return null;
  const buf = a.buffer;
  if (!buf || !buf.bytes) return null;
  const divisor = a.divisor || 0;
  const element = divisor > 0 ? Math.floor(instanceIndex / divisor) : 0;
  const byteBase = a.offset + element * (a.stride || 0);
  if (byteBase + a.size * 4 > buf.bytes.byteLength) return null;
  const f32 = new Float32Array(buf.bytes.buffer, buf.bytes.byteOffset + byteBase, a.size);
  return Array.from(f32);
}

export function fetchLocationByName(draw, attribs, name) {
  const spec = attribs.find((a) => a.name === name);
  if (!spec) return null;
  return spec.location;
}
