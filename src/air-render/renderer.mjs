/**
 * air-render WebGL2-only 实例化渲染核心。
 * - 只使用注入的 WebGL2RenderingContext（或同形 mock gl），能力不满足立即抛 Error("WebGL2 required")。
 * - 单位 quad（loc 0，divisor 0）+ 实例 VBO（loc 1..10，vec4，divisor 1，stride 160B）严格按契约配置。
 * - 预乘 alpha 混合 ONE / ONE_MINUS_SRC_ALPHA，关闭 DEPTH_TEST/STENCIL_TEST；片元内 aClipRect 裁剪。
 * - WebGL2 没有 baseInstance：每个 batch 绘制前在已绑定 VAO 上把实例属性指针重指向
 *   `first * INSTANCE_STRIDE_BYTES + offsetFloats * 4`，再 drawArraysInstanced(TRIANGLE_STRIP, 0, 4, n)。
 * - drawPlan 同时接受：
 *     RenderBatcher 输出 `{ instances, count, batches/ batchesInfo, gradTable }`；
 *     M520 air-runtime 新形状 `{ items, instances, count, textures, gradTable, ... }` + packed；
 *     M520 旧形状 RenderPlan `{ items, ... }` + packed `{ buffer, instanceCount, strideFloats, ... }`；
 *     裸 Float32Array（或对象 spec 数组）。
 *   旧 M520 plan item（flags 无阴影位 / gradient 无 stopBase）在绘制前按规范槽位重打包。
 * - 纹理句柄只来自 p.textures / options.textures / textureBindings / constructor textures（不把数值
 *   texturePages ID 列表当作句柄）；句柄必须是非 null 对象/函数（WebGLTexture 或 { handle } 包装），
 *   缺失时默认抛结构化 Error（code=ERR_AIR_RENDER_TEXTURE_MISSING），可选 missingTexturePolicy:'skip'。
 * - 共享上下文：beginFrame 快照、endFrame 还原 VAO/ARRAY_BUFFER/activeTexture/纹理单元 0,1/程序/viewport/
 *   colorMask/混合方程（RGB+Alpha）与因子（RGB+Alpha，blendFuncSeparate 还原）/caps/scissor 矩形；
 *   scissor 采用 GL 左下原点（top-left CSS y 转换为 pixelHeight-(y+h)*dpr）。
 * - 帧统计对象与 _lastClip 在构造函数分配并复用，lastFrame 双缓冲快照，稳态不新建统计对象。
 */

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  QUAD_ATTRIB,
  RENDER_KIND,
} from '../air-contracts/instance-layout.mjs';
import {
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  INSTANCE_FLAGS,
  TEXTURE_UNIT_MAIN,
  TEXTURE_UNIT_GRAD,
} from './shaders.mjs';
import {
  RenderBatcher,
  GradientTableBuilder,
  groupInstances,
  writeRenderInstance,
  ensureGradientTableGLTexture,
  normalizeGradientTableInput,
  unwrapTextureHandle,
  isTextureHandleLike,
  isTexturedRenderKind,
  nextPowerOfTwo,
} from './batch.mjs';

export const WEBGL2_REQUIRED_METHODS = Object.freeze([
  'createVertexArray',
  'bindVertexArray',
  'vertexAttribDivisor',
  'texStorage2D',
  'drawArraysInstanced',
]);

export const RENDER_ERROR_CODES = Object.freeze({
  TEXTURE_MISSING: 'ERR_AIR_RENDER_TEXTURE_MISSING',
});

const GL = Object.freeze({
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  ARRAY_BUFFER_BINDING: 0x8894,
  VERTEX_ARRAY_BINDING: 0x85b5,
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
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  FUNC_ADD: 0x8006,
  TEXTURE0: 0x84c0,
  TEXTURE_2D: 0x0de1,
  ONE: 1,
  ZERO: 0,
});

const QUAD_VERTICES = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
const UNKNOWN = Object.freeze({ unknownBinding: true });
const DEFAULT_CLEAR_COLOR = Object.freeze([0, 0, 0, 0]);
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const MAX_GRAD_TEXTURES = 8;
const PARAMS_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const CLIP_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aClipRect').offsetFloats;
const SHADOW_FLAG_MASK = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW;

function isObjectLike(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

function finiteNumber(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function firstDefined(...values) {
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] !== undefined) return values[i];
  }
  return undefined;
}

function firstNonNil(...values) {
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] !== undefined && values[i] !== null) return values[i];
  }
  return undefined;
}

export function assertWebGL2(gl) {
  if (!isObjectLike(gl)) throw new Error('WebGL2 required');
  for (const name of WEBGL2_REQUIRED_METHODS) {
    if (typeof gl[name] !== 'function') throw new Error('WebGL2 required');
  }
  return gl;
}

function safeDeleteShader(gl, shader) {
  if (shader && typeof gl.deleteShader === 'function') gl.deleteShader(shader);
}

export function compileShaderProgram(gl, vertexSource = MAIN_VERTEX_SHADER, fragmentSource = MAIN_FRAGMENT_SHADER) {
  assertWebGL2(gl);
  const compileOne = (type, label, source) => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error(`${label} shader creation failed`);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const infoLog = (typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '') || '';
      safeDeleteShader(gl, shader);
      const err = new Error(`${label} shader compile failed: ${infoLog}`);
      err.infoLog = infoLog;
      throw err;
    }
    return shader;
  };

  const vs = compileOne(gl.VERTEX_SHADER, 'vertex', vertexSource);
  let fs;
  try {
    fs = compileOne(gl.FRAGMENT_SHADER, 'fragment', fragmentSource);
  } catch (err) {
    safeDeleteShader(gl, vs);
    throw err;
  }

  const program = gl.createProgram();
  if (!program) {
    safeDeleteShader(gl, vs);
    safeDeleteShader(gl, fs);
    throw new Error('WebGL2 program creation failed');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const infoLog = (typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '') || '';
    if (typeof gl.deleteProgram === 'function') gl.deleteProgram(program);
    safeDeleteShader(gl, vs);
    safeDeleteShader(gl, fs);
    const err = new Error(`Program link failed: ${infoLog}`);
    err.infoLog = infoLog;
    throw err;
  }
  safeDeleteShader(gl, vs);
  safeDeleteShader(gl, fs);
  return program;
}

function resolveColor4(color, fallback) {
  const src = color || fallback;
  if (typeof src.length === 'number') {
    return [Number(src[0]) || 0, Number(src[1]) || 0, Number(src[2]) || 0, src[3] === undefined ? 1 : (Number(src[3]) || 0)];
  }
  return [
    Number(src.r) || 0,
    Number(src.g) || 0,
    Number(src.b) || 0,
    src.a === undefined ? 1 : (Number(src.a) || 0),
  ];
}

function sanitizeTextureHandle(entry) {
  const unwrapped = unwrapTextureHandle(entry);
  return isTextureHandleLike(unwrapped) ? unwrapped : null;
}

function lookupTexture(textures, page) {
  if (textures === null || textures === undefined) return null;
  let raw;
  if (typeof textures === 'function') {
    raw = textures(page);
  } else if (textures instanceof Map) {
    raw = textures.get(page);
  } else if (Array.isArray(textures) || ArrayBuffer.isView(textures)) {
    raw = Number.isInteger(page) && page >= 0 ? textures[page] : undefined;
  } else if (typeof textures === 'object') {
    if (typeof textures.get === 'function') raw = textures.get(page);
    else if (Object.prototype.hasOwnProperty.call(textures, page)) raw = textures[page];
  }
  return sanitizeTextureHandle(raw);
}

function makeEmptyFrameStats(frameIndex, instanceBufferBytes, timed) {
  return {
    frameMs: null,
    layoutMs: null,
    buildMs: null,
    uploadMs: timed ? 0 : null,
    drawMs: timed ? 0 : null,
    instanceCount: 0,
    drawCalls: 0,
    textureUploads: 0,
    programSwitches: 0,
    textureBinds: 0,
    clipChanges: 0,
    uploadBytes: 0,
    instanceUploadBytes: 0,
    textureUploadBytes: 0,
    instanceBufferBytes,
    frameIndex,
    missingTextures: 0,
    skippedBatches: 0,
  };
}

function resetFrameStats(stats, frameIndex, instanceBufferBytes, timed) {
  stats.frameMs = null;
  stats.layoutMs = null;
  stats.buildMs = null;
  stats.uploadMs = timed ? 0 : null;
  stats.drawMs = timed ? 0 : null;
  stats.instanceCount = 0;
  stats.drawCalls = 0;
  stats.textureUploads = 0;
  stats.programSwitches = 0;
  stats.textureBinds = 0;
  stats.clipChanges = 0;
  stats.uploadBytes = 0;
  stats.instanceUploadBytes = 0;
  stats.textureUploadBytes = 0;
  stats.instanceBufferBytes = instanceBufferBytes;
  stats.frameIndex = frameIndex;
  stats.missingTextures = 0;
  stats.skippedBatches = 0;
  return stats;
}

function planItemRequiresCanonicalization(item) {
  if (!item || typeof item !== 'object') return false;
  const flags = Math.round(finiteNumber(item.flags, 0));
  if (item.shadow && (flags & SHADOW_FLAG_MASK) === 0) return true;
  if ((item.kind === RENDER_KIND.LINEAR_GRAD || item.kind === RENDER_KIND.RADIAL_GRAD)
    && item.gradient && typeof item.gradient === 'object'
    && item.gradient.stopBase === undefined) {
    return true;
  }
  return false;
}

export class WebGL2InstancedRenderer {
  constructor(options = {}) {
    const gl = assertWebGL2(options.gl);
    this.gl = gl;
    this.dpr = options.dpr !== undefined ? Number(options.dpr) : 1;
    if (!Number.isFinite(this.dpr) || this.dpr <= 0) throw new RangeError('createWebGL2Renderer: dpr must be a positive finite number');
    const defaultW = gl.drawingBufferWidth ? gl.drawingBufferWidth / this.dpr : 800;
    const defaultH = gl.drawingBufferHeight ? gl.drawingBufferHeight / this.dpr : 600;
    this.width = options.width !== undefined ? Number(options.width) : defaultW;
    this.height = options.height !== undefined ? Number(options.height) : defaultH;
    if (!Number.isFinite(this.width) || this.width <= 0 || !Number.isFinite(this.height) || this.height <= 0) {
      throw new RangeError('createWebGL2Renderer: width and height must be positive finite numbers');
    }
    this._updatePixelSize();

    this._now = typeof options.now === 'function' ? options.now : null;
    this._frameIndex = 0;
    this._hasBegunOnce = false;
    this._inFrame = false;
    this._disposed = false;
    this._stateReadyThisFrame = false;
    this._savedState = null;
    this._scissorOn = false;

    this._textures = options.textures !== undefined ? options.textures : options.textureBindings;
    this._textureBindings = options.textureBindings !== undefined ? options.textureBindings : options.textures;
    this._missingTexturePolicy = options.missingTexturePolicy === 'skip' ? 'skip' : 'throw';
    this._boundPlan = null;
    this._boundPacked = null;
    this._frameTextures = null;
    this._frameTextureBindings = null;
    this._frameGradTable = undefined;

    this._gpuCapacityInstances = nextPowerOfTwo(Math.max(1, Math.floor(Number(options.initialCapacity) || 256)));
    this.instanceBufferBytes = nextPowerOfTwo(this._gpuCapacityInstances * INSTANCE_STRIDE_BYTES);

    this.batcher = options.batcher instanceof RenderBatcher
      ? options.batcher
      : new RenderBatcher({ initialCapacity: this._gpuCapacityInstances });

    this._ownsProgram = !options.program;
    this.program = options.program || compileShaderProgram(
      gl,
      options.vertexShader || MAIN_VERTEX_SHADER,
      options.fragmentShader || MAIN_FRAGMENT_SHADER,
    );

    this._uniforms = {
      viewport: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uViewport') : null,
      dpr: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uDpr') : null,
      texture: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uTexture') : null,
      gradTable: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uGradTable') : null,
    };

    this._gradStatesByData = new WeakMap();
    this._gradStateList = [];
    this._defaultGradTexture = this._createDefaultGradTexture();

    this.vao = gl.createVertexArray();
    this.quadBuffer = gl.createBuffer();
    this.instanceBuffer = gl.createBuffer();
    this._setupVao();
    this._vaoBound = false;

    this._stats = makeEmptyFrameStats(0, this.instanceBufferBytes, Boolean(this._now));
    this._lastFrameViews = [
      makeEmptyFrameStats(0, this.instanceBufferBytes, Boolean(this._now)),
      makeEmptyFrameStats(0, this.instanceBufferBytes, Boolean(this._now)),
    ];
    this._frameViewToggle = 0;
    this._lastFrameView = this._lastFrameViews[0];
    this.lastFrame = this._lastFrameView;

    this._lastClip = [0, 0, -1, 0];
    this._hasLastClip = false;
    this._gradTableCheckedThisFrame = new Set();
    this._uploadViewSource = null;
    this._uploadViewCount = -1;
    this._uploadView = null;

    this._fallbackBatches = [];
    this._fallbackPool = [];
    this._fallbackResult = {};
    this._fallbackOptions = {
      textures: undefined,
      gradTable: undefined,
      meta: undefined,
      batches: this._fallbackBatches,
      batchPool: this._fallbackPool,
      result: this._fallbackResult,
      gradientTableBuilder: undefined,
    };
    this._scanResult = { needGrad: false, hasTextured: false, texturedPage: -1, mixedPages: false };
    this._texResult = { handle: null, page: 0, missing: false };
    this._fallbackGradBuilder = new GradientTableBuilder();
    this._repackBuffer = null;
    this._repackBuilder = new GradientTableBuilder();

    this._resetFrameState(0);
  }

  _updatePixelSize() {
    this.pixelWidth = Math.max(1, Math.round(this.width * this.dpr));
    this.pixelHeight = Math.max(1, Math.round(this.height * this.dpr));
  }

  _createDefaultGradTexture() {
    const gl = this.gl;
    let prevActive;
    if (typeof gl.getParameter === 'function') {
      try {
        prevActive = gl.getParameter(GL.ACTIVE_TEXTURE);
      } catch (err) {
        prevActive = undefined;
      }
    }
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 2, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const seed = new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.FLOAT, seed);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (typeof gl.activeTexture === 'function') {
      gl.activeTexture(prevActive !== undefined && prevActive !== null ? prevActive : (gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0));
    }
    return tex;
  }

  _setupVao() {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(QUAD_ATTRIB.location);
    gl.vertexAttribPointer(
      QUAD_ATTRIB.location,
      QUAD_ATTRIB.size,
      gl.FLOAT,
      false,
      0,
      QUAD_ATTRIB.offsetFloats * FLOAT_BYTES,
    );
    gl.vertexAttribDivisor(QUAD_ATTRIB.location, QUAD_ATTRIB.divisor);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceBufferBytes, gl.DYNAMIC_DRAW);
    for (const attrib of INSTANCE_ATTRIBS) {
      gl.enableVertexAttribArray(attrib.location);
      gl.vertexAttribPointer(
        attrib.location,
        attrib.size,
        gl.FLOAT,
        false,
        INSTANCE_STRIDE_BYTES,
        attrib.offsetFloats * FLOAT_BYTES,
      );
      gl.vertexAttribDivisor(attrib.location, attrib.divisor);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  _resetFrameState(frameIndex) {
    resetFrameStats(this._stats, frameIndex, this.instanceBufferBytes, Boolean(this._now));
    this._frameStartMs = this._now ? this._now() : null;
    this._frameProgram = UNKNOWN;
    this._frameTexture = UNKNOWN;
    this._frameGradTexture = UNKNOWN;
    this._samplersProgram = UNKNOWN;
    this._uniformsDirty = true;
    this._vaoBoundThisFrame = false;
    this._stateReadyThisFrame = false;
    this._hasLastClip = false;
    this._lastClip[0] = 0;
    this._lastClip[1] = 0;
    this._lastClip[2] = -1;
    this._lastClip[3] = 0;
    this._scissorOn = false;
    this._uploadViewSource = null;
    this._uploadViewCount = -1;
    if (this._gradTableCheckedThisFrame) this._gradTableCheckedThisFrame.clear();
  }

  _startFrame() {
    if (!this._hasBegunOnce) {
      this._frameIndex = 0;
      this._hasBegunOnce = true;
    } else {
      this._frameIndex += 1;
    }
    this._inFrame = true;
    this._frameViewToggle = this._frameViewToggle === 0 ? 1 : 0;
    this._lastFrameView = this._lastFrameViews[this._frameViewToggle];
    this.lastFrame = this._lastFrameView;
    this._resetFrameState(this._frameIndex);
    this._savedState = this._snapshotContextState();
  }

  _snapshotContextState() {
    const gl = this.gl;
    if (typeof gl.getParameter !== 'function') return null;
    try {
      const activeTexture = gl.getParameter(GL.ACTIVE_TEXTURE);
      const textures = {};
      for (const unit of [TEXTURE_UNIT_MAIN, TEXTURE_UNIT_GRAD]) {
        if (typeof gl.activeTexture === 'function') gl.activeTexture((gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0) + unit);
        textures[unit] = gl.getParameter(GL.TEXTURE_BINDING_2D);
      }
      if (typeof gl.activeTexture === 'function') {
        gl.activeTexture(activeTexture !== undefined && activeTexture !== null ? activeTexture : (gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0));
      }
      const caps = {};
      if (typeof gl.isEnabled === 'function') {
        caps.DEPTH_TEST = Boolean(gl.isEnabled(gl.DEPTH_TEST !== undefined ? gl.DEPTH_TEST : GL.DEPTH_TEST));
        caps.CULL_FACE = Boolean(gl.isEnabled(gl.CULL_FACE !== undefined ? gl.CULL_FACE : GL.CULL_FACE));
        caps.SCISSOR_TEST = Boolean(gl.isEnabled(gl.SCISSOR_TEST !== undefined ? gl.SCISSOR_TEST : GL.SCISSOR_TEST));
        caps.STENCIL_TEST = Boolean(gl.isEnabled(gl.STENCIL_TEST !== undefined ? gl.STENCIL_TEST : GL.STENCIL_TEST));
        caps.BLEND = Boolean(gl.isEnabled(gl.BLEND !== undefined ? gl.BLEND : GL.BLEND));
      }
      const viewportRaw = gl.getParameter(GL.VIEWPORT);
      const colorMaskRaw = gl.getParameter(GL.COLOR_WRITEMASK);
      const scissorBoxRaw = gl.getParameter(GL.SCISSOR_BOX);
      return {
        valid: true,
        vao: gl.getParameter(GL.VERTEX_ARRAY_BINDING),
        arrayBuffer: gl.getParameter(GL.ARRAY_BUFFER_BINDING),
        activeTexture,
        textures,
        program: gl.getParameter(GL.CURRENT_PROGRAM),
        viewport: viewportRaw && typeof viewportRaw.length === 'number' ? Array.from(viewportRaw) : null,
        colorMask: colorMaskRaw && typeof colorMaskRaw.length === 'number' ? Array.from(colorMaskRaw) : null,
        scissorBox: scissorBoxRaw && typeof scissorBoxRaw.length === 'number' ? Array.from(scissorBoxRaw) : null,
        blendSrc: gl.getParameter(GL.BLEND_SRC_RGB),
        blendDst: gl.getParameter(GL.BLEND_DST_RGB),
        blendSrcAlpha: gl.getParameter(GL.BLEND_SRC_ALPHA),
        blendDstAlpha: gl.getParameter(GL.BLEND_DST_ALPHA),
        blendEquation: gl.getParameter(GL.BLEND_EQUATION_RGB),
        blendEquationAlpha: gl.getParameter(GL.BLEND_EQUATION_ALPHA),
        caps,
      };
    } catch (err) {
      return null;
    }
  }

  _restoreContextState() {
    const gl = this.gl;
    const saved = this._savedState;
    this._savedState = null;
    if (!saved || !saved.valid) {
      if (this._vaoBoundThisFrame) {
        if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(null);
        this._vaoBoundThisFrame = false;
      }
      if (typeof gl.activeTexture === 'function') {
        gl.activeTexture(gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0);
      }
      return;
    }
    if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(saved.vao !== undefined ? saved.vao : null);
    this._vaoBoundThisFrame = false;
    if (typeof gl.bindBuffer === 'function') gl.bindBuffer(gl.ARRAY_BUFFER !== undefined ? gl.ARRAY_BUFFER : 0x8892, saved.arrayBuffer !== undefined ? saved.arrayBuffer : null);
    const texture0Enum = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0;
    if (typeof gl.activeTexture === 'function' && typeof gl.bindTexture === 'function') {
      const target2d = gl.TEXTURE_2D !== undefined ? gl.TEXTURE_2D : GL.TEXTURE_2D;
      for (const unit of [TEXTURE_UNIT_MAIN, TEXTURE_UNIT_GRAD]) {
        gl.activeTexture(texture0Enum + unit);
        gl.bindTexture(target2d, saved.textures[unit] !== undefined ? saved.textures[unit] : null);
      }
      gl.activeTexture(saved.activeTexture !== undefined && saved.activeTexture !== null ? saved.activeTexture : texture0Enum);
    }
    if (this._frameProgram !== UNKNOWN && typeof gl.useProgram === 'function') {
      if (saved.program !== undefined && saved.program !== this._frameProgram) gl.useProgram(saved.program);
      else if ((saved.program === null || saved.program === undefined) && this._frameProgram !== null) gl.useProgram(null);
    }
    if (saved.viewport && typeof gl.viewport === 'function') gl.viewport(saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
    if (saved.colorMask && typeof gl.colorMask === 'function') gl.colorMask(saved.colorMask[0], saved.colorMask[1], saved.colorMask[2], saved.colorMask[3]);
    const blendOne = gl.ONE !== undefined ? gl.ONE : GL.ONE;
    const blendZero = gl.ZERO !== undefined ? gl.ZERO : GL.ZERO;
    const srcRGB = saved.blendSrc !== undefined && saved.blendSrc !== null ? saved.blendSrc : blendOne;
    const dstRGB = saved.blendDst !== undefined && saved.blendDst !== null ? saved.blendDst : blendZero;
    const srcAlpha = saved.blendSrcAlpha !== undefined && saved.blendSrcAlpha !== null ? saved.blendSrcAlpha : srcRGB;
    const dstAlpha = saved.blendDstAlpha !== undefined && saved.blendDstAlpha !== null ? saved.blendDstAlpha : dstRGB;
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(srcRGB, dstRGB, srcAlpha, dstAlpha);
    } else if (typeof gl.blendFunc === 'function') {
      gl.blendFunc(srcRGB, dstRGB);
    }
    const funcAdd = gl.FUNC_ADD !== undefined ? gl.FUNC_ADD : GL.FUNC_ADD;
    const eqRGB = saved.blendEquation !== undefined && saved.blendEquation !== null ? saved.blendEquation : funcAdd;
    const eqAlpha = saved.blendEquationAlpha !== undefined && saved.blendEquationAlpha !== null ? saved.blendEquationAlpha : eqRGB;
    if (typeof gl.blendEquationSeparate === 'function') {
      gl.blendEquationSeparate(eqRGB, eqAlpha);
    } else if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(eqRGB);
    }
    if (saved.scissorBox && typeof gl.scissor === 'function') {
      gl.scissor(saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
    }
    if (saved.caps && typeof gl.enable === 'function' && typeof gl.disable === 'function') {
      const capMap = {
        DEPTH_TEST: gl.DEPTH_TEST !== undefined ? gl.DEPTH_TEST : GL.DEPTH_TEST,
        CULL_FACE: gl.CULL_FACE !== undefined ? gl.CULL_FACE : GL.CULL_FACE,
        SCISSOR_TEST: gl.SCISSOR_TEST !== undefined ? gl.SCISSOR_TEST : GL.SCISSOR_TEST,
        STENCIL_TEST: gl.STENCIL_TEST !== undefined ? gl.STENCIL_TEST : GL.STENCIL_TEST,
        BLEND: gl.BLEND !== undefined ? gl.BLEND : GL.BLEND,
      };
      for (const name of ['BLEND', 'DEPTH_TEST', 'CULL_FACE', 'SCISSOR_TEST', 'STENCIL_TEST']) {
        if (saved.caps[name] === undefined) continue;
        if (saved.caps[name]) gl.enable(capMap[name]);
        else gl.disable(capMap[name]);
      }
    }
  }

  _applyRenderState() {
    const gl = this.gl;
    gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    if (gl.DEPTH_TEST !== undefined) gl.disable(gl.DEPTH_TEST);
    if (gl.CULL_FACE !== undefined) gl.disable(gl.CULL_FACE);
    if (gl.SCISSOR_TEST !== undefined) gl.disable(gl.SCISSOR_TEST);
    if (gl.STENCIL_TEST !== undefined) gl.disable(gl.STENCIL_TEST);
    this._scissorOn = false;
    gl.enable(gl.BLEND);
    if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(gl.FUNC_ADD !== undefined ? gl.FUNC_ADD : GL.FUNC_ADD);
    }
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (typeof gl.colorMask === 'function') gl.colorMask(true, true, true, true);
    this._stateReadyThisFrame = true;
  }

  _ensureVaoBound() {
    if (!this._vaoBoundThisFrame) {
      this.gl.bindVertexArray(this.vao);
      this._vaoBoundThisFrame = true;
    }
  }

  _useProgramTracked(program) {
    const gl = this.gl;
    if (program !== this._frameProgram) {
      gl.useProgram(program);
      this._frameProgram = program;
      this._stats.programSwitches += 1;
    }
    if (program === this.program && (this._samplersProgram !== program || this._uniformsDirty)) {
      this._applyProgramUniforms();
      this._samplersProgram = program;
      this._uniformsDirty = false;
    }
  }

  _applyProgramUniforms() {
    const gl = this.gl;
    const u = this._uniforms;
    if (u.viewport != null && typeof gl.uniform2f === 'function') gl.uniform2f(u.viewport, this.width, this.height);
    if (u.dpr != null && typeof gl.uniform1f === 'function') gl.uniform1f(u.dpr, this.dpr);
    if (u.texture != null && typeof gl.uniform1i === 'function') gl.uniform1i(u.texture, TEXTURE_UNIT_MAIN);
    if (u.gradTable != null && typeof gl.uniform1i === 'function') gl.uniform1i(u.gradTable, TEXTURE_UNIT_GRAD);
  }

  _bindMainTexture(texture) {
    const tex = texture == null ? null : texture;
    if (tex === null) return;
    if (tex !== this._frameTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameTexture = tex;
      this._stats.textureBinds += 1;
    }
  }

  _gradStateFor(data) {
    let state = this._gradStatesByData.get(data);
    if (!state) {
      state = { sourceData: data, texture: null, lastUsedFrame: this._frameIndex };
      this._gradStatesByData.set(data, state);
      this._gradStateList.push(state);
      if (this._gradStateList.length > MAX_GRAD_TEXTURES) this._evictGradStates(state);
    }
    state.lastUsedFrame = this._frameIndex;
    return state;
  }

  _evictGradStates(keep) {
    while (this._gradStateList.length > MAX_GRAD_TEXTURES) {
      let victimIndex = -1;
      let victimFrame = Infinity;
      for (let i = 0; i < this._gradStateList.length; i += 1) {
        const s = this._gradStateList[i];
        if (s === keep) continue;
        if (s.lastUsedFrame < victimFrame) {
          victimFrame = s.lastUsedFrame;
          victimIndex = i;
        }
      }
      if (victimIndex < 0) break;
      const victim = this._gradStateList.splice(victimIndex, 1)[0];
      this._gradStatesByData.delete(victim.sourceData);
      if (victim.texture && typeof this.gl.deleteTexture === 'function') this.gl.deleteTexture(victim.texture);
    }
  }

  _gradTextureFor(tableRef, forceUploadCheck) {
    if (tableRef === null || tableRef === undefined) return this._defaultGradTexture;
    let table = tableRef;
    if (isObjectLike(table) && !ArrayBuffer.isView(table) && typeof table.build === 'function' && !table.data) {
      table = table.build();
    }
    if (isObjectLike(table) && !ArrayBuffer.isView(table) && !table.data && !table.buffer && typeof table.length !== 'number') {
      const direct = sanitizeTextureHandle(table);
      return direct || this._defaultGradTexture;
    }
    const norm = normalizeGradientTableInput(table);
    if (!norm) return this._defaultGradTexture;
    if (!norm.isData) {
      const direct = sanitizeTextureHandle(norm.texture);
      return direct || this._defaultGradTexture;
    }
    const state = this._gradStateFor(norm.data);
    if (!forceUploadCheck
      && state.texture
      && state.uploadedData === norm.data
      && state.uploadedWidth === norm.width
      && state.uploadedHeight === norm.height
      && state.uploadedVersion === norm.version) {
      return state.texture;
    }
    const res = ensureGradientTableGLTexture(this.gl, norm, state);
    if (state.texture) this._frameGradTexture = state.texture;
    if (res.uploaded) {
      this._stats.textureUploads += 1;
      this._stats.textureUploadBytes += res.uploadBytes;
      this._stats.uploadBytes += res.uploadBytes;
    }
    return res.texture || this._defaultGradTexture;
  }

  _bindGradTexture(texture) {
    const tex = texture || this._defaultGradTexture;
    if (tex !== this._frameGradTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameGradTexture = tex;
    }
  }

  _applyViewportOption(viewport) {
    if (!viewport || typeof viewport !== 'object') return false;
    const w = finiteNumber(firstDefined(viewport.width, viewport.w), NaN);
    const h = finiteNumber(firstDefined(viewport.height, viewport.h), NaN);
    const hasSize = Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0;
    const dprRaw = finiteNumber(viewport.dpr, NaN);
    const ratio = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : this.dpr;
    if (!hasSize) {
      if (Number.isFinite(dprRaw) && dprRaw > 0 && dprRaw !== this.dpr) {
        this.resize(this.width, this.height, dprRaw);
        return true;
      }
      return false;
    }
    if (w !== this.width || h !== this.height || ratio !== this.dpr) {
      this.resize(w, h, ratio);
      return true;
    }
    return false;
  }

  beginFrame(options = {}) {
    if (this._disposed) throw new Error('air-render: renderer already disposed');
    const opts = options && typeof options === 'object' ? options : {};
    if (!this._inFrame) this._startFrame();
    else this._resetFrameState(this._frameIndex);

    if (opts.viewport) this._applyViewportOption(opts.viewport);
    this._boundPlan = opts.plan !== undefined && opts.plan !== null ? opts.plan : null;
    this._boundPacked = opts.packed !== undefined && opts.packed !== null ? opts.packed : null;
    this._frameTextures = opts.textures !== undefined ? opts.textures : (opts.textureBindings !== undefined ? opts.textureBindings : null);
    this._frameTextureBindings = opts.textureBindings !== undefined ? opts.textureBindings : null;
    this._frameGradTable = firstDefined(
      opts.gradTable,
      opts.packed && typeof opts.packed === 'object' ? opts.packed.gradTable : undefined,
      opts.plan && typeof opts.plan === 'object' ? opts.plan.gradTable : undefined,
    );

    this._applyRenderState();
    this._ensureVaoBound();

    const shouldClear = opts.clear === undefined ? true : Boolean(opts.clear);
    if (shouldClear) {
      const [r, g, b, a] = resolveColor4(opts.color, DEFAULT_CLEAR_COLOR);
      this.gl.clearColor(r, g, b, a);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    }
    this._syncLastFrame();
    return this;
  }

  resize(width, height, dpr = this.dpr) {
    const w = Number(width);
    const h = Number(height);
    const ratio = Number(dpr);
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 || !Number.isFinite(ratio) || ratio <= 0) {
      throw new RangeError('resize: width, height and dpr must be positive finite numbers');
    }
    this.width = w;
    this.height = h;
    this.dpr = ratio;
    this._updatePixelSize();
    this._uniformsDirty = true;
    this.gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    if (this._inFrame && this._frameProgram === this.program) {
      // Apply immediately for the program already active, but keep _uniformsDirty so the next draw that uses
      // the main program re-syncs uViewport/uDpr as well (covers callers that resize between drawPlan calls).
      this._applyProgramUniforms();
      this._samplersProgram = this.program;
    }
    return this;
  }

  _ensureInstanceBufferCapacity(count) {
    if (count <= this._gpuCapacityInstances) return;
    let nextCap = this._gpuCapacityInstances;
    while (nextCap < count) nextCap *= 2;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    this._gpuCapacityInstances = nextCap;
    this.instanceBufferBytes = nextPowerOfTwo(nextCap * INSTANCE_STRIDE_BYTES);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceBufferBytes, gl.DYNAMIC_DRAW);
    this._stats.instanceBufferBytes = this.instanceBufferBytes;
  }

  _uploadInstances(instances, count) {
    if (count <= 0) return;
    const gl = this.gl;
    const totalFloats = count * INSTANCE_STRIDE_FLOATS;
    let view = instances;
    if (instances.length !== totalFloats) {
      if (this._uploadViewSource === instances
        && this._uploadViewCount === count
        && this._uploadView) {
        view = this._uploadView;
      } else {
        view = instances.subarray(0, totalFloats);
        this._uploadViewSource = instances;
        this._uploadViewCount = count;
        this._uploadView = view;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
    const bytes = totalFloats * FLOAT_BYTES;
    this._stats.instanceUploadBytes += bytes;
    this._stats.uploadBytes += bytes;
  }

  _bindInstanceAttribOffsets(firstInstance) {
    const gl = this.gl;
    const baseBytes = firstInstance * INSTANCE_STRIDE_BYTES;
    for (const attrib of INSTANCE_ATTRIBS) {
      gl.vertexAttribPointer(
        attrib.location,
        attrib.size,
        gl.FLOAT,
        false,
        INSTANCE_STRIDE_BYTES,
        baseBytes + attrib.offsetFloats * FLOAT_BYTES,
      );
    }
  }

  _scanBatchInstances(instances, first, n) {
    const out = this._scanResult;
    out.needGrad = false;
    out.hasTextured = false;
    out.texturedPage = -1;
    out.mixedPages = false;
    for (let i = first; i < first + n; i += 1) {
      const base = i * INSTANCE_STRIDE_FLOATS;
      const kind = Math.round(instances[base + PARAMS_OFFSET]);
      if (kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD) out.needGrad = true;
      if (isTexturedRenderKind(kind)) {
        out.hasTextured = true;
        const page = Math.round(instances[base + PARAMS_OFFSET + 1]);
        if (out.texturedPage < 0) out.texturedPage = page;
        else if (out.texturedPage !== page) out.mixedPages = true;
      }
    }
    return out;
  }

  _resolveBatchTexture(batch, scan, textures) {
    const out = this._texResult;
    out.handle = null;
    out.page = batch.texturePage;
    out.missing = false;
    if (!scan.hasTextured) return out;
    if (batch.texture !== undefined && batch.texture !== null) {
      const handle = sanitizeTextureHandle(batch.texture);
      if (handle) {
        out.handle = handle;
        return out;
      }
    }
    let page = batch.texturePage !== undefined && batch.texturePage >= 0 ? batch.texturePage : scan.texturedPage;
    if (page < 0) page = 0;
    out.page = page;
    const handle = lookupTexture(textures, page);
    if (handle) {
      out.handle = handle;
      return out;
    }
    out.missing = true;
    return out;
  }

  _trackInstanceClips(instances, first, n) {
    const clip = this._lastClip;
    for (let i = 0; i < n; i += 1) {
      const base = (first + i) * INSTANCE_STRIDE_FLOATS + CLIP_OFFSET;
      const x = instances[base];
      const y = instances[base + 1];
      const w = instances[base + 2];
      const h = instances[base + 3];
      const disabled = w < 0 || h < 0;
      const lx = disabled ? 0 : x;
      const ly = disabled ? 0 : y;
      const lw = disabled ? -1 : w;
      const lh = disabled ? 0 : h;
      if (this._hasLastClip) {
        if (clip[0] !== lx || clip[1] !== ly || clip[2] !== lw || clip[3] !== lh) {
          this._stats.clipChanges += 1;
        }
      }
      clip[0] = lx;
      clip[1] = ly;
      clip[2] = lw;
      clip[3] = lh;
      this._hasLastClip = true;
    }
  }

  _applyBatchScissor(scissor) {
    const gl = this.gl;
    if (scissor && typeof scissor.length === 'number' && scissor.length >= 4 && gl.SCISSOR_TEST !== undefined) {
      if (!this._scissorOn) {
        gl.enable(gl.SCISSOR_TEST);
        this._scissorOn = true;
      }
      const dpr = this.dpr;
      const x = Math.round(Number(scissor[0]) * dpr);
      const y = Math.round(Number(scissor[1]) * dpr);
      const w = Math.max(0, Math.round(Number(scissor[2]) * dpr));
      const h = Math.max(0, Math.round(Number(scissor[3]) * dpr));
      // aClipRect/aPosSize use top-left CSS coordinates; GL scissor origin is bottom-left.
      const yGl = this.pixelHeight - (y + h);
      gl.scissor(x, yGl, w, h);
    } else if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }
  }

  _repackLegacyPlanItems(items, planGradTable) {
    const count = items.length;
    const needed = count * INSTANCE_STRIDE_FLOATS;
    if (!this._repackBuffer || this._repackBuffer.length < needed) {
      this._repackBuffer = new Float32Array(nextPowerOfTwo(Math.max(needed, 64 * INSTANCE_STRIDE_FLOATS)));
    }
    const builder = this._repackBuilder;
    builder.reset();
    for (let i = 0; i < count; i += 1) {
      writeRenderInstance(this._repackBuffer, i, items[i], builder);
    }
    return {
      data: this._repackBuffer,
      gradTable: builder.stopCount > 0 ? builder.build() : planGradTable,
    };
  }

  drawPlan(planArg, packedArg, ctxArg) {
    if (this._disposed) throw new Error('air-render: renderer already disposed');
    if (!this._inFrame) {
      this._startFrame();
      this._applyRenderState();
    } else if (!this._stateReadyThisFrame) {
      this._applyRenderState();
    }

    let plan = planArg;
    let packed = packedArg;
    if (plan === undefined || plan === null) {
      plan = this._boundPlan !== null ? this._boundPlan : {};
    } else if (this._boundPlan !== null && typeof plan === 'object' && !ArrayBuffer.isView(plan) && !Array.isArray(plan)) {
      let hasAnyKey = false;
      for (const key in plan) {
        hasAnyKey = true;
        break;
      }
      if (!hasAnyKey) plan = this._boundPlan;
    }
    if (packed === undefined || packed === null) packed = this._boundPacked;

    let ctxObj = {};
    if (ctxArg && typeof ctxArg === 'object' && !ArrayBuffer.isView(ctxArg) && !Array.isArray(ctxArg)) ctxObj = ctxArg;
    else if (typeof ctxArg === 'number') ctxObj = { count: ctxArg };
    else if (Array.isArray(ctxArg)) ctxObj = { meta: ctxArg };
    if (ctxObj.viewport) this._applyViewportOption(ctxObj.viewport);
    else if (ctxObj.width !== undefined && ctxObj.height !== undefined) {
      this._applyViewportOption({ width: ctxObj.width, height: ctxObj.height, dpr: ctxObj.dpr });
    }

    const packedObj = packed && typeof packed === 'object' && !ArrayBuffer.isView(packed) && !Array.isArray(packed) ? packed : null;
    let instances;
    let count;
    let meta;
    let batchesSource;
    let textures;
    let planGradTable;
    let planItems = null;

    if (ArrayBuffer.isView(plan) || Array.isArray(plan)) {
      instances = plan;
      meta = ctxObj.meta;
      if (typeof packed === 'number') count = packed;
      else if (ctxObj.count !== undefined) count = ctxObj.count;
      else if (Array.isArray(plan)) count = plan.length;
      else count = Math.floor(plan.length / INSTANCE_STRIDE_FLOATS);
      textures = firstNonNil(
        ctxObj.textures,
        this._frameTextures,
        this._textures,
        ctxObj.textureBindings,
        this._frameTextureBindings,
        this._textureBindings,
      );
      planGradTable = firstNonNil(ctxObj.gradTable, this._frameGradTable);
      batchesSource = firstDefined(ctxObj.batchesInfo, ctxObj.batches);
    } else {
      const q = plan && typeof plan === 'object' ? plan : {};
      const pk = packedObj || {};
      instances = firstDefined(q.instances, q.buffer, pk.instances, pk.buffer);
      let rawCount = firstDefined(q.count, q.instanceCount, pk.instanceCount, pk.count);
      if (rawCount === undefined) {
        if (ArrayBuffer.isView(instances)) rawCount = Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
        else if (Array.isArray(instances)) rawCount = instances.length;
        else rawCount = 0;
      }
      count = rawCount;
      planItems = Array.isArray(q.items) ? q.items : null;
      meta = q.meta !== undefined ? q.meta : (planItems !== null ? planItems : (pk.meta !== undefined ? pk.meta : ctxObj.meta));
      batchesSource = firstDefined(q.batchesInfo, q.batches, pk.batchesInfo, pk.batches, ctxObj.batchesInfo, ctxObj.batches);
      textures = firstNonNil(
        q.textures,
        ctxObj.textures,
        this._frameTextures,
        this._textures,
        q.textureBindings,
        ctxObj.textureBindings,
        this._frameTextureBindings,
        this._textureBindings,
      );
      planGradTable = firstNonNil(q.gradTable, pk.gradTable, ctxObj.gradTable, this._frameGradTable);
    }

    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`drawPlan: invalid instance count ${String(count)}`);
    }
    this._stats.instanceBufferBytes = this.instanceBufferBytes;
    if (count === 0) {
      this._syncLastFrame();
      return this.lastFrame;
    }

    if (ArrayBuffer.isView(instances)) {
      if (instances.length < count * INSTANCE_STRIDE_FLOATS) {
        throw new RangeError('drawPlan: instances buffer shorter than count * 40');
      }
    } else if (Array.isArray(instances)) {
      if (instances.length < count) throw new RangeError('drawPlan: instances array shorter than count');
    } else {
      throw new TypeError('drawPlan: instances Float32Array is required when count > 0');
    }

    let effectivePlanGradTable = planGradTable;
    let sourceInstances = instances;
    let legacyRepacked = false;
    if (planItems !== null && planItems.length === count) {
      let needsRepack = false;
      for (let i = 0; i < planItems.length; i += 1) {
        if (planItemRequiresCanonicalization(planItems[i])) {
          needsRepack = true;
          break;
        }
      }
      if (needsRepack) {
        const repacked = this._repackLegacyPlanItems(planItems, effectivePlanGradTable);
        sourceInstances = repacked.data;
        if (repacked.gradTable !== undefined) effectivePlanGradTable = repacked.gradTable;
        legacyRepacked = true;
      }
    }

    let batches = null;
    if (Array.isArray(batchesSource)) batches = batchesSource;
    else if (batchesSource && Array.isArray(batchesSource.batches)) batches = batchesSource.batches;

    let dataForUpload = sourceInstances;
    if (batches === null) {
      let groupResult;
      const groupOptions = this._fallbackOptions;
      groupOptions.textures = textures;
      groupOptions.gradTable = effectivePlanGradTable;
      groupOptions.meta = meta;
      if (ArrayBuffer.isView(sourceInstances)) {
        groupOptions.gradientTableBuilder = undefined;
      } else {
        this._fallbackGradBuilder.reset();
        groupOptions.gradientTableBuilder = this._fallbackGradBuilder;
      }
      groupResult = groupInstances(sourceInstances, count, groupOptions);
      batches = groupResult.batches;
      if (!ArrayBuffer.isView(sourceInstances)) {
        dataForUpload = groupResult.instances;
      }
      if (effectivePlanGradTable === undefined && groupResult.gradTable) {
        effectivePlanGradTable = groupResult.gradTable;
      }
    }

    let uploadData;
    if (ArrayBuffer.isView(dataForUpload)) {
      uploadData = dataForUpload instanceof Float32Array
        ? dataForUpload
        : new Float32Array(dataForUpload.buffer, dataForUpload.byteOffset, dataForUpload.length);
    } else {
      throw new TypeError('drawPlan: instances Float32Array is required when count > 0');
    }

    this._ensureInstanceBufferCapacity(count);
    const timingStart = this._now ? this._now() : null;
    this._uploadInstances(uploadData, count);
    if (this._now) this._stats.uploadMs += Math.max(0, this._now() - timingStart);
    const drawStart = this._now ? this._now() : null;

    const gl = this.gl;
    this._ensureVaoBound();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);

    for (let biIndex = 0; biIndex < batches.length; biIndex += 1) {
      const b = batches[biIndex];
      if (!b) continue;
      const first = b.firstInstance !== undefined ? b.firstInstance
        : (b.instanceOffset !== undefined ? b.instanceOffset
          : (b.start !== undefined ? b.start
            : (b.byteOffset !== undefined ? Math.round(b.byteOffset / INSTANCE_STRIDE_BYTES) : (b.offset || 0))));
      const n = b.count !== undefined ? b.count : (b.instanceCount || 0);
      if (n <= 0) continue;
      if (!Number.isInteger(first) || first < 0 || first + n > count) {
        throw new RangeError(`drawPlan: batch ${biIndex} range [${first}, ${first + n}) out of bounds for count ${count}`);
      }

      const scan = this._scanBatchInstances(uploadData, first, n);
      const program = b.program == null ? this.program : b.program;
      this._useProgramTracked(program);

      const texInfo = this._resolveBatchTexture(b, scan, textures);
      if (texInfo.missing) {
        this._stats.missingTextures += 1;
        if (this._missingTexturePolicy === 'skip') {
          this._stats.skippedBatches += 1;
          continue;
        }
        const err = new Error(`air-render: missing WebGLTexture for texture page ${String(texInfo.page)} (provide textures/textureBindings handles; numeric texturePages IDs are not handles)`);
        err.code = RENDER_ERROR_CODES.TEXTURE_MISSING;
        err.page = texInfo.page;
        throw err;
      }
      if (texInfo.handle) this._bindMainTexture(texInfo.handle);

      const needGrad = b.hasGradient === true || scan.needGrad;
      if (needGrad) {
        const tableRef = b.gradTable !== undefined ? b.gradTable : effectivePlanGradTable;
        const checkKey = tableRef === null || tableRef === undefined ? null : tableRef;
        let forceUploadCheck = true;
        if (checkKey !== null) {
          if (this._gradTableCheckedThisFrame.has(checkKey)) forceUploadCheck = false;
          else this._gradTableCheckedThisFrame.add(checkKey);
        }
        this._bindGradTexture(this._gradTextureFor(tableRef, forceUploadCheck));
      }

      this._applyBatchScissor(b.scissor);
      this._trackInstanceClips(uploadData, first, n);
      this._bindInstanceAttribOffsets(first);

      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      this._stats.drawCalls += 1;
      this._stats.instanceCount += n;
    }

    if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }

    if (this._now) this._stats.drawMs += Math.max(0, this._now() - drawStart);
    this._syncLastFrame();
    return this.lastFrame;
  }

  _syncLastFrame() {
    const s = this._stats;
    s.instanceBufferBytes = this.instanceBufferBytes;
    const v = this._lastFrameView;
    v.frameMs = s.frameMs;
    v.layoutMs = s.layoutMs;
    v.buildMs = s.buildMs;
    v.uploadMs = s.uploadMs;
    v.drawMs = s.drawMs;
    v.instanceCount = s.instanceCount;
    v.drawCalls = s.drawCalls;
    v.textureUploads = s.textureUploads;
    v.programSwitches = s.programSwitches;
    v.textureBinds = s.textureBinds;
    v.clipChanges = s.clipChanges;
    v.uploadBytes = s.uploadBytes;
    v.instanceUploadBytes = s.instanceUploadBytes;
    v.textureUploadBytes = s.textureUploadBytes;
    v.instanceBufferBytes = s.instanceBufferBytes;
    v.frameIndex = s.frameIndex;
    v.missingTextures = s.missingTextures;
    v.skippedBatches = s.skippedBatches;
  }

  endFrame() {
    const gl = this.gl;
    if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }
    if (this._now && this._frameStartMs !== null) {
      this._stats.frameMs = Math.max(0, this._now() - this._frameStartMs);
    }
    if (this._inFrame) {
      this._restoreContextState();
      this._inFrame = false;
    }
    this._syncLastFrame();
    return this.lastFrame;
  }

  getStats() {
    return this.lastFrame;
  }

  dispose() {
    if (this._disposed) return;
    const gl = this.gl;
    if (typeof gl.deleteVertexArray === 'function') gl.deleteVertexArray(this.vao);
    if (typeof gl.deleteBuffer === 'function') {
      gl.deleteBuffer(this.quadBuffer);
      gl.deleteBuffer(this.instanceBuffer);
    }
    if (this._ownsProgram && typeof gl.deleteProgram === 'function' && this.program) gl.deleteProgram(this.program);
    if (typeof gl.deleteTexture === 'function') {
      if (this._defaultGradTexture) gl.deleteTexture(this._defaultGradTexture);
      for (let i = 0; i < this._gradStateList.length; i += 1) {
        const state = this._gradStateList[i];
        if (state.texture) gl.deleteTexture(state.texture);
        state.texture = null;
      }
    }
    this._gradStateList.length = 0;
    this._disposed = true;
  }
}

export function createWebGL2Renderer(options) {
  return new WebGL2InstancedRenderer(options);
}
