import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function srcModuleUrl(relativeName) {
  const candidates = [
    new URL(`../../src/air-composite/${relativeName}`, import.meta.url),
    new URL(`../src/air-composite/${relativeName}`, import.meta.url),
    new URL(`./src/air-composite/${relativeName}`, import.meta.url),
    new URL(`./air-composite/${relativeName}`, import.meta.url),
    new URL(`./${relativeName}`, import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(fileURLToPath(url))) return url.href;
  }
  return candidates[0].href;
}

export function srcDirPath() {
  const candidates = [
    new URL('../../src/air-composite/', import.meta.url),
    new URL('../src/air-composite/', import.meta.url),
    new URL('./src/air-composite/', import.meta.url),
    new URL('./air-composite/', import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(fileURLToPath(url))) return fileURLToPath(url);
  }
  return fileURLToPath(candidates[0]);
}

export const GL_CONSTANTS = Object.freeze({
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  TEXTURE_2D: 0x0de1,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE0: 0x84c0,
  TEXTURE1: 0x84c1,
  TEXTURE5: 0x84c5,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  RGBA8: 0x8058,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  RGBA32F: 0x8814,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  FRAMEBUFFER_UNSUPPORTED: 0x8cdd,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  DEPTH24_STENCIL8: 0x88f0,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  VIEWPORT: 0x0ba2,
  SCISSOR_BOX: 0x0c10,
  COLOR_CLEAR_VALUE: 0x0c22,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
  TRIANGLES: 0x0004,
  TRIANGLE_STRIP: 0x0005,
  BLEND: 0x0be2,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  SCISSOR_TEST: 0x0c11,
  CULL_FACE: 0x0b44,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  FUNC_ADD: 0x8006,
  FUNC_SUBTRACT: 0x800a,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  FRAGMENT_SHADER: 0x8b30,
  VERTEX_SHADER: 0x8b31,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  MAX_TEXTURE_SIZE: 0x0d33,
});

const UNIFORM_SAMPLER_TYPES = new Set(['sampler2D', 'sampler2DArray', 'sampler3D', 'samplerCube']);
const UNIFORM_ARRAY_RE = /uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\])?\s*;/g;

function parseUniforms(source) {
  const code = String(source).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  const declarations = [];
  let m;
  UNIFORM_ARRAY_RE.lastIndex = 0;
  while ((m = UNIFORM_ARRAY_RE.exec(code)) !== null) {
    declarations.push({ type: m[1], name: m[2], size: m[3] !== undefined ? Number(m[3]) : 1 });
  }
  // Real WebGL drivers optimize uniforms that are never referenced in shader code away, so
  // getUniformLocation returns null for them. Mirror that: only uniforms referenced outside
  // their declaration are active.
  const body = code.replace(UNIFORM_ARRAY_RE, ' ');
  return declarations.filter((u) => new RegExp(`\\b${u.name}\\b`).test(body));
}

function texStorageFor(owner) {
  return owner && owner.storage ? owner.storage : null;
}

export function createMockGL(options = {}) {
  const gl = { ...GL_CONSTANTS };
  const calls = [];
  const errors = [];
  let nextId = 1;
  const state = {
    framebuffers: { draw: null, read: null },
    viewport: [0, 0, options.defaultViewportWidth || 1280, options.defaultViewportHeight || 800],
    scissorBox: [0, 0, options.defaultViewportWidth || 1280, options.defaultViewportHeight || 800],
    activeTexture: GL_CONSTANTS.TEXTURE0,
    texturesByUnit: new Map(),
    currentProgram: null,
    boundVao: null,
    renderbuffer: null,
    enabled: new Set(),
    blendFunc: [GL_CONSTANTS.ONE, GL_CONSTANTS.ZERO, GL_CONSTANTS.ONE, GL_CONSTANTS.ZERO],
    blendEquation: [GL_CONSTANTS.FUNC_ADD, GL_CONSTANTS.FUNC_ADD],
    clearColor: [0, 0, 0, 0],
    drawHistory: [],
    copyHistory: [],
    blitHistory: [],
    clearHistory: [],
    programs: new Set(),
    textures: new Set(),
    framebuffersCreated: new Set(),
    renderbuffers: new Set(),
    shaders: new Set(),
  };
  if (options.initialFramebuffer) state.framebuffers.draw = options.initialFramebuffer;

  function record(method, args) {
    calls.push({ method, args: Array.from(args) });
  }

  function error(code, method, message) {
    errors.push({ code, method, message });
  }

  function currentTextureBinding() {
    const unit = state.activeTexture;
    if (!state.texturesByUnit.has(unit)) state.texturesByUnit.set(unit, null);
    return state.texturesByUnit.get(unit);
  }

  function setCurrentTextureBinding(tex) {
    state.texturesByUnit.set(state.activeTexture, tex);
  }

  function textureBindingForUnit(unit) {
    return state.texturesByUnit.has(unit) ? state.texturesByUnit.get(unit) : null;
  }

  function resolveFramebuffer(target) {
    if (target === gl.FRAMEBUFFER) return { fb: state.framebuffers.draw, kind: 'both' };
    if (target === gl.DRAW_FRAMEBUFFER) return { fb: state.framebuffers.draw, kind: 'draw' };
    if (target === gl.READ_FRAMEBUFFER) return { fb: state.framebuffers.read, kind: 'read' };
    return null;
  }

  function checkFramebufferComplete(fb) {
    if (!fb) return gl.FRAMEBUFFER_COMPLETE;
    if (options.framebufferStatus) return options.framebufferStatus;
    const color = fb.attachments.get(gl.COLOR_ATTACHMENT0);
    if (!color) return gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
    const storage = texStorageFor(color);
    if (!storage) return gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
    return gl.FRAMEBUFFER_COMPLETE;
  }

  function isMockObject(value, kind) {
    return Boolean(value) && typeof value === 'object' && value.__mockKind === kind;
  }

  function validateUniformLocation(method, loc) {
    if (!loc || loc.__mockKind !== 'uniformLocation') {
      error('INVALID_OPERATION', method, 'uniform argument is not a valid WebGLUniformLocation');
      return false;
    }
    if (!loc.program || state.currentProgram !== loc.program) {
      error('INVALID_OPERATION', method, `uniform location ${loc.name} does not belong to the current program`);
      return false;
    }
    if (!loc.program.linked) {
      error('INVALID_OPERATION', method, 'current program is not linked');
      return false;
    }
    if (!loc.program.uniforms.has(loc.name)) {
      error('INVALID_OPERATION', method, `uniform ${loc.name} is not declared by the current program`);
      return false;
    }
    return true;
  }

  function recordUniform(method, loc, value, isSampler) {
    if (!validateUniformLocation(method, loc)) return;
    loc.program.uniformValues.set(loc.name, value);
    if (isSampler) {
      if (!Number.isInteger(value) || value < 0 || value > 31) {
        error('INVALID_VALUE', method, `sampler unit ${String(value)} out of range`);
        return;
      }
      loc.program.samplerUnits.set(loc.name, gl.TEXTURE0 + value);
    }
  }

  function checkDrawValidity(method) {
    const program = state.currentProgram;
    if (!program) {
      error('INVALID_OPERATION', method, 'drawArrays with no program bound');
      return false;
    }
    if (!program.linked) {
      error('INVALID_OPERATION', method, 'drawArrays with unlinked program');
      return false;
    }
    const drawFb = state.framebuffers.draw;
    if (drawFb) {
      const status = checkFramebufferComplete(drawFb);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        error('INVALID_FRAMEBUFFER_OPERATION', method, `draw target framebuffer incomplete (0x${status.toString(16)})`);
        return false;
      }
      const attached = new Set();
      for (const tex of drawFb.attachments.values()) {
        if (tex) attached.add(tex);
      }
      for (const [name, unit] of program.samplerUnits.entries()) {
        const boundTex = textureBindingForUnit(unit);
        if (boundTex && attached.has(boundTex)) {
          error('INVALID_OPERATION', method, `feedback loop: texture bound to sampler ${name} (unit ${unit - gl.TEXTURE0}) is attached to the draw framebuffer`);
          return false;
        }
      }
    }
    return true;
  }

  const methods = {
    createFramebuffer() {
      const fb = { __mockKind: 'framebuffer', id: nextId++, attachments: new Map(), renderbuffers: new Map() };
      state.framebuffersCreated.add(fb);
      return fb;
    },
    createTexture() {
      const tex = { __mockKind: 'texture', id: nextId++, storage: null, params: new Map(), copies: [] };
      state.textures.add(tex);
      return tex;
    },
    createRenderbuffer() {
      const rb = { __mockKind: 'renderbuffer', id: nextId++, storage: null };
      state.renderbuffers.add(rb);
      return rb;
    },
    createShader(type) {
      const shader = { __mockKind: 'shader', id: nextId++, type, source: '', compiled: false, infoLog: '' };
      state.shaders.add(shader);
      return shader;
    },
    createProgram() {
      const program = {
        __mockKind: 'program',
        id: nextId++,
        shaders: [],
        linked: false,
        uniforms: new Map(),
        uniformValues: new Map(),
        samplerUnits: new Map(),
        infoLog: '',
      };
      state.programs.add(program);
      return program;
    },
    createVertexArray() {
      return { __mockKind: 'vao', id: nextId++ };
    },
    createBuffer() {
      return { __mockKind: 'buffer', id: nextId++ };
    },
    deleteFramebuffer(fb) {
      if (!fb) return;
      if (state.framebuffers.draw === fb) state.framebuffers.draw = null;
      if (state.framebuffers.read === fb) state.framebuffers.read = null;
      state.framebuffersCreated.delete(fb);
    },
    deleteTexture(tex) {
      if (!tex) return;
      for (const [unit, bound] of Array.from(state.texturesByUnit.entries())) {
        if (bound === tex) state.texturesByUnit.set(unit, null);
      }
      state.textures.delete(tex);
    },
    deleteRenderbuffer(rb) {
      if (!rb) return;
      if (state.renderbuffer === rb) state.renderbuffer = null;
      state.renderbuffers.delete(rb);
    },
    deleteShader(shader) {
      state.shaders.delete(shader);
    },
    deleteProgram(program) {
      if (state.currentProgram === program) state.currentProgram = null;
      state.programs.delete(program);
    },
    deleteVertexArray(vao) {
      if (state.boundVao === vao) state.boundVao = null;
    },
    bindFramebuffer(target, fb) {
      if (fb !== null && fb !== undefined && !isMockObject(fb, 'framebuffer')) {
        error('INVALID_OPERATION', 'bindFramebuffer', 'argument is not a WebGLFramebuffer or null');
        return;
      }
      const normalized = fb === undefined ? null : fb;
      if (target === gl.FRAMEBUFFER) {
        state.framebuffers.draw = normalized;
        state.framebuffers.read = normalized;
      } else if (target === gl.DRAW_FRAMEBUFFER) {
        state.framebuffers.draw = normalized;
      } else if (target === gl.READ_FRAMEBUFFER) {
        state.framebuffers.read = normalized;
      } else {
        error('INVALID_ENUM', 'bindFramebuffer', `unknown target 0x${Number(target).toString(16)}`);
      }
    },
    bindRenderbuffer(target, rb) {
      if (target !== gl.RENDERBUFFER) {
        error('INVALID_ENUM', 'bindRenderbuffer', 'target must be RENDERBUFFER');
        return;
      }
      if (rb !== null && rb !== undefined && !isMockObject(rb, 'renderbuffer')) {
        error('INVALID_OPERATION', 'bindRenderbuffer', 'argument is not a WebGLRenderbuffer or null');
        return;
      }
      state.renderbuffer = rb === undefined ? null : rb;
    },
    bindTexture(target, tex) {
      if (target !== gl.TEXTURE_2D) {
        error('INVALID_ENUM', 'bindTexture', 'mock supports TEXTURE_2D only');
        return;
      }
      if (tex !== null && tex !== undefined && !isMockObject(tex, 'texture')) {
        error('INVALID_OPERATION', 'bindTexture', 'argument is not a WebGLTexture or null');
        return;
      }
      setCurrentTextureBinding(tex === undefined ? null : tex);
    },
    activeTexture(unit) {
      if (typeof unit !== 'number' || unit < gl.TEXTURE0 || unit > gl.TEXTURE0 + 31) {
        error('INVALID_ENUM', 'activeTexture', `invalid texture unit 0x${Number(unit).toString(16)}`);
        return;
      }
      state.activeTexture = unit;
    },
    framebufferTexture2D(target, attachment, textarget, texture, level) {
      if (textarget !== gl.TEXTURE_2D) {
        error('INVALID_ENUM', 'framebufferTexture2D', 'mock supports TEXTURE_2D only');
        return;
      }
      if (texture !== null && texture !== undefined && !isMockObject(texture, 'texture')) {
        error('INVALID_OPERATION', 'framebufferTexture2D', 'texture is not a WebGLTexture');
        return;
      }
      const resolved = resolveFramebuffer(target);
      if (!resolved) {
        error('INVALID_ENUM', 'framebufferTexture2D', 'invalid target');
        return;
      }
      const fb = resolved.kind === 'read' ? state.framebuffers.read : state.framebuffers.draw;
      if (!fb) {
        error('INVALID_OPERATION', 'framebufferTexture2D', 'no framebuffer bound');
        return;
      }
      if (level !== 0) {
        error('INVALID_VALUE', 'framebufferTexture2D', 'level must be 0');
        return;
      }
      fb.attachments.set(attachment, texture === undefined ? null : texture);
    },
    framebufferRenderbuffer(target, attachment, rbtarget, rb) {
      if (rbtarget !== gl.RENDERBUFFER) {
        error('INVALID_ENUM', 'framebufferRenderbuffer', 'renderbuffertarget must be RENDERBUFFER');
        return;
      }
      const resolved = resolveFramebuffer(target);
      if (!resolved) {
        error('INVALID_ENUM', 'framebufferRenderbuffer', 'invalid target');
        return;
      }
      const fb = resolved.kind === 'read' ? state.framebuffers.read : state.framebuffers.draw;
      if (!fb) {
        error('INVALID_OPERATION', 'framebufferRenderbuffer', 'no framebuffer bound');
        return;
      }
      fb.renderbuffers.set(attachment, rb === undefined ? null : rb);
    },
    texStorage2D(target, levels, internalformat, width, height) {
      if (target !== gl.TEXTURE_2D) {
        error('INVALID_ENUM', 'texStorage2D', 'mock supports TEXTURE_2D only');
        return;
      }
      const tex = currentTextureBinding();
      if (!tex) {
        error('INVALID_OPERATION', 'texStorage2D', 'no texture bound to the active texture unit');
        return;
      }
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        error('INVALID_VALUE', 'texStorage2D', `invalid storage size ${width}x${height}`);
        return;
      }
      tex.storage = { levels, internalformat, width, height };
    },
    texImage2D(target, level, internalformat, width, height) {
      if (target !== gl.TEXTURE_2D) {
        error('INVALID_ENUM', 'texImage2D', 'mock supports TEXTURE_2D only');
        return;
      }
      const tex = currentTextureBinding();
      if (!tex) {
        error('INVALID_OPERATION', 'texImage2D', 'no texture bound to the active texture unit');
        return;
      }
      tex.storage = { levels: level + 1, internalformat, width, height };
    },
    texParameteri(target, pname, value) {
      const tex = currentTextureBinding();
      if (!tex) {
        error('INVALID_OPERATION', 'texParameteri', 'no texture bound to the active texture unit');
        return;
      }
      tex.params.set(pname, value);
    },
    renderbufferStorage(target, internalformat, width, height) {
      if (target !== gl.RENDERBUFFER) {
        error('INVALID_ENUM', 'renderbufferStorage', 'target must be RENDERBUFFER');
        return;
      }
      if (!state.renderbuffer) {
        error('INVALID_OPERATION', 'renderbufferStorage', 'no renderbuffer bound');
        return;
      }
      state.renderbuffer.storage = { internalformat, width, height };
    },
    checkFramebufferStatus(target) {
      const resolved = resolveFramebuffer(target);
      if (!resolved) {
        error('INVALID_ENUM', 'checkFramebufferStatus', 'invalid target');
        return 0;
      }
      if (resolved.kind === 'read') return checkFramebufferComplete(state.framebuffers.read);
      return checkFramebufferComplete(state.framebuffers.draw);
    },
    viewport(x, y, w, h) {
      if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) {
        error('INVALID_VALUE', 'viewport', `invalid viewport ${w}x${h}`);
        return;
      }
      state.viewport = [x, y, w, h];
    },
    scissor(x, y, w, h) {
      state.scissorBox = [x, y, w, h];
    },
    clearColor(r, g, b, a) {
      state.clearColor = [r, g, b, a];
    },
    clear(mask) {
      const drawFb = state.framebuffers.draw;
      if (drawFb) {
        const status = checkFramebufferComplete(drawFb);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
          error('INVALID_FRAMEBUFFER_OPERATION', 'clear', `clear target framebuffer incomplete (0x${status.toString(16)})`);
          return;
        }
      }
      state.clearHistory.push({
        mask,
        framebuffer: drawFb,
        viewport: state.viewport.slice(),
        clearColor: state.clearColor.slice(),
        scissorTest: state.enabled.has(gl.SCISSOR_TEST),
      });
    },
    enable(cap) {
      state.enabled.add(cap);
    },
    disable(cap) {
      state.enabled.delete(cap);
    },
    isEnabled(cap) {
      return state.enabled.has(cap);
    },
    blendFunc(src, dst) {
      state.blendFunc = [src, dst, src, dst];
    },
    blendFuncSeparate(srcRGB, dstRGB, srcA, dstA) {
      state.blendFunc = [srcRGB, dstRGB, srcA, dstA];
    },
    blendEquation(mode) {
      state.blendEquation = [mode, mode];
    },
    blendEquationSeparate(rgb, alpha) {
      state.blendEquation = [rgb, alpha];
    },
    useProgram(p) {
      if (p === null || p === undefined) {
        state.currentProgram = null;
        return;
      }
      if (!isMockObject(p, 'program')) {
        error('INVALID_OPERATION', 'useProgram', 'argument is not a WebGLProgram or null');
        return;
      }
      if (!p.linked) {
        error('INVALID_OPERATION', 'useProgram', 'program is not linked');
        return;
      }
      state.currentProgram = p;
    },
    bindVertexArray(vao) {
      if (vao !== null && vao !== undefined && !isMockObject(vao, 'vao')) {
        error('INVALID_OPERATION', 'bindVertexArray', 'argument is not a WebGLVertexArrayObject or null');
        return;
      }
      state.boundVao = vao === undefined ? null : vao;
    },
    drawBuffers() {},
    getParameter(pname) {
      switch (pname) {
        case gl.FRAMEBUFFER_BINDING:
        case gl.DRAW_FRAMEBUFFER_BINDING:
          return state.framebuffers.draw;
        case gl.READ_FRAMEBUFFER_BINDING:
          return state.framebuffers.read;
        case gl.VIEWPORT:
          return new Int32Array(state.viewport);
        case gl.SCISSOR_BOX:
          return new Int32Array(state.scissorBox);
        case gl.TEXTURE_BINDING_2D:
          return currentTextureBinding();
        case gl.ACTIVE_TEXTURE:
          return state.activeTexture;
        case gl.CURRENT_PROGRAM:
          return state.currentProgram;
        case gl.VERTEX_ARRAY_BINDING:
          return state.boundVao;
        case gl.RENDERBUFFER_BINDING:
          return state.renderbuffer;
        case gl.BLEND_SRC_RGB:
          return state.blendFunc[0];
        case gl.BLEND_DST_RGB:
          return state.blendFunc[1];
        case gl.BLEND_SRC_ALPHA:
          return state.blendFunc[2];
        case gl.BLEND_DST_ALPHA:
          return state.blendFunc[3];
        case gl.BLEND_EQUATION_RGB:
          return state.blendEquation[0];
        case gl.BLEND_EQUATION_ALPHA:
          return state.blendEquation[1];
        case gl.COLOR_CLEAR_VALUE:
          return state.clearColor.slice();
        case gl.MAX_TEXTURE_SIZE:
          return 16384;
        default:
          return null;
      }
    },
    shaderSource(shader, source) {
      if (!isMockObject(shader, 'shader')) return;
      shader.source = String(source);
    },
    compileShader(shader) {
      if (!isMockObject(shader, 'shader')) return;
      const valid = shader.source.startsWith('#version 300 es\n');
      shader.compiled = valid;
      shader.infoLog = valid ? '' : 'shader must start with #version 300 es';
    },
    getShaderParameter(shader, pname) {
      if (pname === gl.COMPILE_STATUS) return Boolean(shader && shader.compiled);
      return true;
    },
    getShaderInfoLog(shader) {
      return shader && shader.infoLog ? shader.infoLog : '';
    },
    attachShader(program, shader) {
      if (!isMockObject(program, 'program') || !isMockObject(shader, 'shader')) {
        error('INVALID_OPERATION', 'attachShader', 'invalid program or shader');
        return;
      }
      program.shaders.push(shader);
    },
    linkProgram(program) {
      if (!isMockObject(program, 'program')) return;
      const vs = program.shaders.find((s) => s.type === gl.VERTEX_SHADER);
      const fs = program.shaders.find((s) => s.type === gl.FRAGMENT_SHADER);
      const ok = Boolean(vs && fs && vs.compiled && fs.compiled);
      program.linked = ok;
      program.uniforms.clear();
      program.samplerUnits.clear();
      program.uniformValues.clear();
      if (!ok) {
        program.infoLog = 'missing compiled vertex or fragment shader';
        return;
      }
      program.infoLog = '';
      for (const shader of [vs, fs]) {
        for (const u of parseUniforms(shader.source)) {
          program.uniforms.set(u.name, u);
        }
      }
    },
    getProgramParameter(program, pname) {
      if (pname === gl.LINK_STATUS) return Boolean(program && program.linked);
      return true;
    },
    getProgramInfoLog(program) {
      return program && program.infoLog ? program.infoLog : '';
    },
    getUniformLocation(program, name) {
      if (!isMockObject(program, 'program')) {
        error('INVALID_OPERATION', 'getUniformLocation', 'program is null or invalid');
        return null;
      }
      if (!program.linked) {
        error('INVALID_OPERATION', 'getUniformLocation', 'program is not linked');
        return null;
      }
      if (!program.uniforms.has(name)) return null;
      return { __mockKind: 'uniformLocation', program, name };
    },
    uniform1f(loc, v) {
      recordUniform('uniform1f', loc, v, false);
    },
    uniform1i(loc, v) {
      const decl = loc && loc.program && loc.program.uniforms.get(loc.name);
      const isSampler = Boolean(decl && UNIFORM_SAMPLER_TYPES.has(decl.type));
      recordUniform('uniform1i', loc, v, isSampler);
    },
    uniform2f(loc, x, y) {
      recordUniform('uniform2f', loc, [x, y], false);
    },
    uniform2fv(loc, v) {
      recordUniform('uniform2fv', loc, Array.from(v), false);
    },
    uniform4f(loc, x, y, z, w) {
      recordUniform('uniform4f', loc, [x, y, z, w], false);
    },
    uniform1fv(loc, v) {
      recordUniform('uniform1fv', loc, Array.from(v), false);
    },
    uniformMatrix3fv(loc, transpose, v) {
      recordUniform('uniformMatrix3fv', loc, Array.from(v), false);
    },
    drawArrays(mode, first, count) {
      if (!checkDrawValidity('drawArrays')) return;
      const program = state.currentProgram;
      const textures = {};
      for (const [name, unit] of program.samplerUnits.entries()) {
        textures[name] = textureBindingForUnit(unit);
      }
      const uniforms = {};
      for (const [name, value] of program.uniformValues.entries()) {
        uniforms[name] = Array.isArray(value) ? value.slice() : value;
      }
      state.drawHistory.push({
        mode,
        first,
        count,
        program,
        programId: program.id,
        framebuffer: state.framebuffers.draw,
        viewport: state.viewport.slice(),
        vao: state.boundVao,
        textures,
        uniforms,
        blendEnabled: state.enabled.has(gl.BLEND),
        blendFunc: state.blendFunc.slice(),
        blendEquation: state.blendEquation.slice(),
        scissorTest: state.enabled.has(gl.SCISSOR_TEST),
        stencilTest: state.enabled.has(gl.STENCIL_TEST),
        depthTest: state.enabled.has(gl.DEPTH_TEST),
        cullFaceEnabled: state.enabled.has(gl.CULL_FACE),
      });
    },
    copyTexSubImage2D(target, level, xoffset, yoffset, x, y, width, height) {
      if (target !== gl.TEXTURE_2D) {
        error('INVALID_ENUM', 'copyTexSubImage2D', 'mock supports TEXTURE_2D only');
        return;
      }
      const tex = currentTextureBinding();
      if (!tex) {
        error('INVALID_OPERATION', 'copyTexSubImage2D', 'no destination texture bound to active unit');
        return;
      }
      if (!tex.storage) {
        error('INVALID_OPERATION', 'copyTexSubImage2D', 'destination texture has no storage');
        return;
      }
      const readFb = state.framebuffers.read;
      if (readFb) {
        const status = checkFramebufferComplete(readFb);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
          error('INVALID_FRAMEBUFFER_OPERATION', 'copyTexSubImage2D', 'read framebuffer incomplete');
          return;
        }
        const attached = readFb.attachments.get(gl.COLOR_ATTACHMENT0);
        if (attached === tex) {
          error('INVALID_OPERATION', 'copyTexSubImage2D', 'feedback loop: read framebuffer color attachment is the copy destination texture');
          return;
        }
        const src = texStorageFor(attached);
        if (src && (x < 0 || y < 0 || x + width > src.width || y + height > src.height)) {
          error('INVALID_VALUE', 'copyTexSubImage2D', 'source region outside read framebuffer attachment');
          return;
        }
      } else if (x < 0 || y < 0 || width <= 0 || height <= 0) {
        error('INVALID_VALUE', 'copyTexSubImage2D', 'invalid source region');
        return;
      }
      if (xoffset < 0 || yoffset < 0 || xoffset + width > tex.storage.width || yoffset + height > tex.storage.height) {
        error('INVALID_VALUE', 'copyTexSubImage2D', 'destination region outside texture storage');
        return;
      }
      if (level !== 0) {
        error('INVALID_VALUE', 'copyTexSubImage2D', 'level must be 0');
        return;
      }
      const entry = {
        texture: tex,
        readFramebuffer: readFb,
        srcX: x,
        srcY: y,
        width,
        height,
        dstX: xoffset,
        dstY: yoffset,
        activeUnit: state.activeTexture,
      };
      state.copyHistory.push(entry);
      tex.copies.push(entry);
    },
    blitFramebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter) {
      const readFb = state.framebuffers.read;
      const drawFb = state.framebuffers.draw;
      if (readFb && readFb === drawFb) {
        error('INVALID_OPERATION', 'blitFramebuffer', 'source and destination framebuffer are the same');
        return;
      }
      const ndx0 = Math.min(dx0, dx1);
      const ndy0 = Math.min(dy0, dy1);
      const ndx1 = Math.max(dx0, dx1);
      const ndy1 = Math.max(dy0, dy1);
      // OpenGL ES 3.0: when SCISSOR_TEST is enabled the scissor box clips the blit in
      // destination window coordinates; otherwise the whole destination rect is written.
      const scissorTest = state.enabled.has(gl.SCISSOR_TEST);
      const scissorBox = state.scissorBox.slice();
      let w0 = ndx0;
      let h0 = ndy0;
      let w1 = ndx1;
      let h1 = ndy1;
      if (scissorTest) {
        w0 = Math.max(w0, scissorBox[0]);
        h0 = Math.max(h0, scissorBox[1]);
        w1 = Math.min(w1, scissorBox[0] + scissorBox[2]);
        h1 = Math.min(h1, scissorBox[1] + scissorBox[3]);
      }
      const writtenWidth = Math.max(0, w1 - w0);
      const writtenHeight = Math.max(0, h1 - h0);
      const entry = {
        readFramebuffer: readFb,
        drawFramebuffer: drawFb,
        src: [sx0, sy0, sx1, sy1],
        dst: [dx0, dy0, dx1, dy1],
        mask,
        filter,
        scissorTest,
        scissorBox,
        writtenWidth,
        writtenHeight,
        writtenPixels: writtenWidth * writtenHeight,
      };
      state.blitHistory.push(entry);
    },
    bindBuffer() {},
    deleteBuffer() {},
    scissorClear() {},
  };

  for (const [name, fn] of Object.entries(methods)) {
    gl[name] = function (...args) {
      record(name, args);
      return fn.apply(this, args);
    };
  }

  return {
    gl,
    calls,
    state,
    errors,
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    clearCalls() {
      calls.length = 0;
    },
    clearErrors() {
      errors.length = 0;
    },
    createFramebuffer() {
      return gl.createFramebuffer();
    },
    createTexture() {
      return gl.createTexture();
    },
    lastDraw() {
      return state.drawHistory.length > 0 ? state.drawHistory[state.drawHistory.length - 1] : null;
    },
    drawsWithProgram(program) {
      return state.drawHistory.filter((d) => d.program === program);
    },
  };
}

export function approxEqual(actual, expected, eps = 1e-9, label = 'value') {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${label}: expected ${expected} ± ${eps}, got ${actual}`);
  }
}

export function approxArray(actual, expected, eps = 1e-9, label = 'array') {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    throw new Error(`${label}: length mismatch (${actual && actual.length} vs ${expected.length})`);
  }
  for (let i = 0; i < expected.length; i += 1) {
    approxEqual(actual[i], expected[i], eps, `${label}[${i}]`);
  }
}
