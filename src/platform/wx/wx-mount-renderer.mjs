// audit wx 挂载渲染器（M442；纯 JS，零 node: 导入，零 document/window 全局依赖）。
//
// 证据层级声明：L1-static-host-shim——本模块只在注入 canvas/GL/clock 的纯 Node（L1-mock）
// 环境验证调用序列、上传/绘制、fail-closed 与 dispose 账本；L1 通过不等于微信开发者
// 工具模拟器（L3）或真机 JSVM（L4）结论（docs/07 §8.2）。未在模拟器/浏览器/真机实跑。
//
// 最小可用范围（对齐 M439 wx-renderer-plan §3.3 / T6.3 GL2 首段）：
// - 复用 prototypes/mountir 的 GLSL ES 3.00 shader（shaders.mjs）、208 B / 13 vec4 实例布局
//   （batch/instance-layout.mjs）、128 f32 参数表（batch/param-table.mjs）与图集 UV 矩形
//   （text-atlas.mjs），绘制 primMode 0 填充 / 1 环 / 2 线性渐变 / 5 字形 quad。
// - 输入是 MountDrawPlan 形状：{ pool: { slotF32, slotCount }, flushUploads(), getDrawSegments() }；
//   帧路径与 renderer.mjs 同序：脏区间 5 参 bufferSubData → 按段 scissor + drawArraysInstanced。
// - 不支持的原语模式（primMode 3 DASH_RING / 4 SHADOW_TEXTURE / 任意其他值）在发出任何 GL 调用
//   之前 fail-closed 抛 WxMountRendererError(UNSUPPORTED_PRIM_MODE) 并按模式累计计数；非有限
//   primMode、越界渐变 paramRow、非有限字形索引、越界实例/上传区间同样 fail-closed。
// - 不建 FBO / 不做 backdrop / 不 readPixels（backdropMode='none'）；无 GL1 CPU 展开后端
//   （webgl1-cpu-expand 为 M439 Phase 2，未在本次交付；webgl2 不可用时明确报错）。
// - 计数为调用点内部累计（glCounterMode='internal'），不 monkey-patch 宿主 gl（例外 R3）。
// - 计时走注入 clock（默认 performance.now → Date.now → 不可用）；不可读/非有限/回退时
//   frameMs 保持 null + frameMsStatus='not-measured'，绝不用 0 冒充（M431 契约）。
// - dispose() 幂等，按资源账本 deleteBuffer/deleteTexture/deleteVertexArray/deleteProgram/
//   deleteShader/deleteQuery 并清空 JS 引用（M439 §3.10 / R6 / R10）。

import {
  V_STRIDE,
  V_FLOATS,
  V_ATTRS,
  V_OFFSETS,
  PRIM_MODE,
} from '../../../prototypes/mountir/batch/instance-layout.mjs';
import { PARAM_TEXELS_PER_ROW } from '../../../prototypes/mountir/batch/param-table.mjs';
import { VERTEX_SHADER, FRAGMENT_SHADER, PRIM_MODE_GLYPH } from '../../../prototypes/mountir/shaders.mjs';
import { ATLAS_WIDTH, ATLAS_BASE_HEIGHT, atlasRectUniform } from '../../../prototypes/mountir/text-atlas.mjs';

export const WX_MOUNT_RENDERER_SCHEMA_VERSION = 'audit-wx-mount-renderer/1';
export const WX_MOUNT_RENDERER_EVIDENCE_LAYER = 'L1-static-host-shim';
export const WX_MOUNT_RENDERER_BACKEND = 'webgl2-instanced';
export const GL_COUNTER_MODE = 'internal';
export const PARAM_TEXTURE_ROWS = 32;
export const DEFAULT_CLEAR_COLOR = Object.freeze([0.05, 0.08, 0.15, 1]);
export const SUPPORTED_PRIM_MODES = Object.freeze([
  PRIM_MODE.FILL,
  PRIM_MODE.RING,
  PRIM_MODE.GRADIENT,
  PRIM_MODE_GLYPH,
]);
const SUPPORTED_PRIM_MODE_SET = new Set(SUPPORTED_PRIM_MODES);

export const FRAME_MS_STATUS = Object.freeze({
  MEASURED: 'measured',
  NOT_MEASURED: 'not-measured',
});

export const WX_MOUNT_RENDERER_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_MOUNT_RENDERER_INVALID_OPTIONS',
  INVALID_DIMENSIONS: 'WX_MOUNT_RENDERER_INVALID_DIMENSIONS',
  INVALID_CLOCK: 'WX_MOUNT_RENDERER_INVALID_CLOCK',
  INVALID_CLEAR_COLOR: 'WX_MOUNT_RENDERER_INVALID_CLEAR_COLOR',
  CANVAS_UNAVAILABLE: 'WX_MOUNT_RENDERER_CANVAS_UNAVAILABLE',
  HOST_CREATE_CANVAS_FAILED: 'WX_MOUNT_RENDERER_HOST_CREATE_CANVAS_FAILED',
  WEBGL2_CONTEXT_UNAVAILABLE: 'WX_MOUNT_RENDERER_WEBGL2_CONTEXT_UNAVAILABLE',
  GL_INCOMPLETE: 'WX_MOUNT_RENDERER_GL_INCOMPLETE',
  SHADER_COMPILE_FAILED: 'WX_MOUNT_RENDERER_SHADER_COMPILE_FAILED',
  PROGRAM_LINK_FAILED: 'WX_MOUNT_RENDERER_PROGRAM_LINK_FAILED',
  UNIFORM_LOCATION_MISSING: 'WX_MOUNT_RENDERER_UNIFORM_LOCATION_MISSING',
  INVALID_CAPACITY: 'WX_MOUNT_RENDERER_INVALID_CAPACITY',
  INVALID_PARAM_ROWS: 'WX_MOUNT_RENDERER_INVALID_PARAM_ROWS',
  INVALID_GLYPH_SOURCE: 'WX_MOUNT_RENDERER_INVALID_GLYPH_SOURCE',
  INVALID_DRAW_PLAN: 'WX_MOUNT_RENDERER_INVALID_DRAW_PLAN',
  INVALID_UPLOAD_RANGE: 'WX_MOUNT_RENDERER_INVALID_UPLOAD_RANGE',
  INSTANCE_BUFFER_MISSING: 'WX_MOUNT_RENDERER_INSTANCE_BUFFER_MISSING',
  INSTANCE_BUFFER_OVERFLOW: 'WX_MOUNT_RENDERER_INSTANCE_BUFFER_OVERFLOW',
  UNSUPPORTED_PRIM_MODE: 'WX_MOUNT_RENDERER_UNSUPPORTED_PRIM_MODE',
  INVALID_PRIM_MODE_VALUE: 'WX_MOUNT_RENDERER_INVALID_PRIM_MODE_VALUE',
  INVALID_GRADIENT_PARAM_ROW: 'WX_MOUNT_RENDERER_INVALID_GRADIENT_PARAM_ROW',
  INVALID_GLYPH_INDEX: 'WX_MOUNT_RENDERER_INVALID_GLYPH_INDEX',
  GL_FRAME_FAILED: 'WX_MOUNT_RENDERER_GL_FRAME_FAILED',
  RENDERER_DISPOSED: 'WX_MOUNT_RENDERER_DISPOSED',
});

export class WxMountRendererError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'WxMountRendererError';
    this.code = code || 'WX_MOUNT_RENDERER_ERROR';
    this.errCode = this.code;
    if (details && typeof details === 'object') {
      for (const key of [
        'field', 'segmentIndex', 'instanceIndex', 'poolSlot', 'primMode', 'rawPrimModeWord',
        'missingMethods', 'missingConstants', 'missingUniforms', 'supportedPrimModes',
        'unsupportedPrimModes', 'primModeCounts', 'paramRow', 'maxRows', 'log', 'cause',
      ]) {
        if (details[key] !== undefined) this[key] = details[key];
      }
      this.details = details;
    }
  }
}

const PRIM_MODE_FLOAT_OFFSET = V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3;
const GRADIENT_PARAM_ROW_FLOAT_OFFSET = V_OFFSETS.HOLE_COV_PARAM / 4 + 3;
const GLYPH_INDEX_FLOAT_OFFSET = V_OFFSETS.AUX0 / 4;
const MAX_TEXTURE_SIZE_ENUM = 0x0d33;
const MAX_VERTEX_ATTRIBS_ENUM = 0x8869;
const QUERY_RESULT_ENUM = 0x8866;
const QUERY_RESULT_AVAILABLE_ENUM = 0x8867;
const MAX_FRAME_HISTORY = 4000;

const REQUIRED_GL_METHODS = Object.freeze([
  'createShader', 'shaderSource', 'compileShader', 'getShaderParameter', 'getShaderInfoLog', 'deleteShader',
  'createProgram', 'attachShader', 'linkProgram', 'getProgramParameter', 'getProgramInfoLog', 'deleteProgram',
  'useProgram', 'getUniformLocation', 'uniform1f', 'uniform1i', 'uniform2f', 'uniform4f',
  'createBuffer', 'bindBuffer', 'bufferData', 'bufferSubData', 'deleteBuffer',
  'createVertexArray', 'bindVertexArray', 'deleteVertexArray',
  'enableVertexAttribArray', 'vertexAttribPointer', 'vertexAttribDivisor',
  'createTexture', 'activeTexture', 'bindTexture', 'texParameteri', 'pixelStorei',
  'texImage2D', 'texSubImage2D', 'deleteTexture',
  'viewport', 'disable', 'enable', 'blendFuncSeparate', 'colorMask', 'clearColor', 'clear', 'scissor',
  'drawArraysInstanced', 'getParameter', 'getExtension', 'finish',
]);

const REQUIRED_GL_CONSTANTS = Object.freeze([
  'VERTEX_SHADER', 'FRAGMENT_SHADER', 'COMPILE_STATUS', 'LINK_STATUS',
  'ARRAY_BUFFER', 'FLOAT', 'STATIC_DRAW', 'DYNAMIC_DRAW', 'TRIANGLE_STRIP',
  'DEPTH_TEST', 'CULL_FACE', 'STENCIL_TEST', 'BLEND', 'SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'ONE',
  'COLOR_BUFFER_BIT', 'TEXTURE0', 'TEXTURE1', 'TEXTURE_2D', 'TEXTURE_MIN_FILTER', 'TEXTURE_MAG_FILTER',
  'NEAREST', 'LINEAR', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T', 'CLAMP_TO_EDGE',
  'UNPACK_ALIGNMENT', 'UNPACK_PREMULTIPLY_ALPHA_WEBGL', 'UNPACK_FLIP_Y_WEBGL',
  'RGBA32F', 'RGBA', 'UNSIGNED_BYTE', 'SCISSOR_TEST',
]);

const ALLOWED_OPTION_KEYS = Object.freeze([
  'canvas', 'host', 'gl', 'drawPlanHost', 'drawPlan', 'cssWidth', 'cssHeight', 'dpr',
  'glyphCanvas', 'clearColor', 'preserveDrawingBuffer', 'antialias', 'clock',
]);

const round4 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errorMessage = (e) => (e && typeof e.message === 'string' ? e.message : String(e));
const isByteSource = (v) => v instanceof Uint8Array || (ArrayBuffer.isView(v) && v.BYTES_PER_ELEMENT === 1 && typeof v.length === 'number');

function describeValue(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
  if (typeof v === 'number') return `number(${String(v)})`;
  if (typeof v === 'function') return 'function';
  if (Array.isArray(v)) return 'array';
  return Object.prototype.toString.call(v);
}

function fail(message, code, details) {
  throw new WxMountRendererError(message, code, details || {});
}

function requirePositiveFinite(value, label, code) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(`${label} must be a positive finite number, got ${describeValue(value)}`, code, { field: label });
  }
  return value;
}

// primMode 与 subFlags 共用一个 f32：primMode + subFlags * 256（instance-layout primParam）。
// 与片元 shader 的 int(mod(v_meta.x, 256.0) + 0.5) 同式。
function decodePrimModeValue(rawPrim) {
  const wrapped = rawPrim - Math.floor(rawPrim / 256) * 256;
  return Math.round(wrapped);
}

function resolveClock(clockOption) {
  if (clockOption !== undefined) {
    if (typeof clockOption === 'function') return { source: 'injected', now: () => clockOption() };
    if (isPlainObject(clockOption) && typeof clockOption.now === 'function') return { source: 'injected', now: () => clockOption.now() };
    fail(
      `createWxMountRenderer: options.clock must be a function or an object exposing now(), got ${describeValue(clockOption)}`,
      WX_MOUNT_RENDERER_ERROR_CODES.INVALID_CLOCK,
      { field: 'clock' },
    );
  }
  if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
    return { source: 'performance', now: () => performance.now() };
  }
  if (typeof Date !== 'undefined' && Date && typeof Date.now === 'function') {
    return { source: 'date', now: () => Date.now() };
  }
  return { source: null, now: null };
}

function readClockSafe(clock) {
  if (!clock || typeof clock.now !== 'function') return { ok: false, value: null, error: 'clock-unavailable' };
  let value;
  try {
    value = clock.now();
  } catch (e) {
    return { ok: false, value: null, error: `clock threw: ${errorMessage(e)}` };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, value: null, error: `clock returned non-finite: ${String(value)}` };
  }
  if (value < 0) return { ok: false, value: null, error: `clock returned negative: ${value}` };
  return { ok: true, value, error: null };
}

function computeDurations(clock, t0, t1, t2) {
  const notMeasured = (error) => ({
    frameMs: null, uploadMs: null, drawMs: null,
    frameMsStatus: FRAME_MS_STATUS.NOT_MEASURED, clockError: error,
  });
  if (!clock || typeof clock.now !== 'function' || clock.source === null) return notMeasured('clock-unavailable');
  const error = !t0.ok ? t0.error : (!t1.ok ? t1.error : (!t2.ok ? t2.error : null));
  if (error) return notMeasured(error);
  const frameRaw = t2.value - t0.value;
  const uploadRaw = t1.value - t0.value;
  const drawRaw = t2.value - t1.value;
  if (!(frameRaw >= 0) || !(uploadRaw >= 0) || !(drawRaw >= 0)) return notMeasured('clock-non-monotonic');
  return {
    frameMs: round4(frameRaw),
    uploadMs: round4(uploadRaw),
    drawMs: round4(drawRaw),
    frameMsStatus: FRAME_MS_STATUS.MEASURED,
    clockError: null,
  };
}

function resolveContextAttributes(options) {
  const antialias = options.antialias === undefined ? true : options.antialias;
  const preserveDrawingBuffer = options.preserveDrawingBuffer === undefined ? false : options.preserveDrawingBuffer;
  if (typeof antialias !== 'boolean') {
    fail(`createWxMountRenderer: options.antialias must be a boolean, got ${describeValue(antialias)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'antialias' });
  }
  if (typeof preserveDrawingBuffer !== 'boolean') {
    fail(`createWxMountRenderer: options.preserveDrawingBuffer must be a boolean, got ${describeValue(preserveDrawingBuffer)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'preserveDrawingBuffer' });
  }
  return Object.freeze({
    alpha: false,
    antialias,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer,
  });
}

function resolveCanvas(options) {
  if (options.canvas !== undefined && options.canvas !== null) {
    const canvas = options.canvas;
    if (typeof canvas !== 'object' || typeof canvas.getContext !== 'function') {
      fail('createWxMountRenderer: options.canvas must expose getContext(type, attrs)', WX_MOUNT_RENDERER_ERROR_CODES.CANVAS_UNAVAILABLE, { field: 'canvas' });
    }
    return { canvas, canvasSource: 'injected' };
  }
  if (options.host !== undefined && options.host !== null) {
    const host = options.host;
    if (typeof host !== 'object' || typeof host.createCanvas !== 'function') {
      fail('createWxMountRenderer: options.host must expose createCanvas() (wx host or shim)', WX_MOUNT_RENDERER_ERROR_CODES.CANVAS_UNAVAILABLE, { field: 'host' });
    }
    let canvas;
    try {
      canvas = host.createCanvas();
    } catch (e) {
      fail(`createWxMountRenderer: host.createCanvas() threw: ${errorMessage(e)}`, WX_MOUNT_RENDERER_ERROR_CODES.HOST_CREATE_CANVAS_FAILED, { field: 'host' });
    }
    if (!canvas || typeof canvas !== 'object' || typeof canvas.getContext !== 'function') {
      fail('createWxMountRenderer: host.createCanvas() must return a canvas exposing getContext(type, attrs)', WX_MOUNT_RENDERER_ERROR_CODES.CANVAS_UNAVAILABLE, { field: 'host' });
    }
    return { canvas, canvasSource: 'host' };
  }
  fail('createWxMountRenderer: options.canvas or options.host.createCanvas is required', WX_MOUNT_RENDERER_ERROR_CODES.CANVAS_UNAVAILABLE, { field: 'canvas' });
}

function assertGlComplete(gl) {
  const missingMethods = [];
  for (const name of REQUIRED_GL_METHODS) {
    if (typeof gl[name] !== 'function') missingMethods.push(name);
  }
  const missingConstants = [];
  for (const name of REQUIRED_GL_CONSTANTS) {
    if (typeof gl[name] !== 'number') missingConstants.push(name);
  }
  if (missingMethods.length > 0 || missingConstants.length > 0) {
    fail(
      `createWxMountRenderer: GL context is missing WebGL2 methods/constants (methods: ${missingMethods.join(', ') || 'none'}; constants: ${missingConstants.join(', ') || 'none'})`,
      WX_MOUNT_RENDERER_ERROR_CODES.GL_INCOMPLETE,
      { field: 'gl', missingMethods, missingConstants },
    );
  }
}

function resolveGl(canvas, injectedGl, contextAttributes) {
  let gl = injectedGl;
  let contextSource = 'injected';
  if (gl === undefined || gl === null) {
    try {
      gl = canvas.getContext('webgl2', contextAttributes);
    } catch (e) {
      fail(`createWxMountRenderer: canvas.getContext('webgl2') threw: ${errorMessage(e)}`, WX_MOUNT_RENDERER_ERROR_CODES.WEBGL2_CONTEXT_UNAVAILABLE, { field: 'gl' });
    }
    if (!gl) {
      fail(
        'createWxMountRenderer: canvas.getContext("webgl2") returned null; minimal wx renderer requires WebGL2 (webgl1-cpu-expand backend is not part of this delivery)',
        WX_MOUNT_RENDERER_ERROR_CODES.WEBGL2_CONTEXT_UNAVAILABLE,
        { field: 'gl' },
      );
    }
    contextSource = 'canvas';
  } else if (typeof gl !== 'object') {
    fail(`createWxMountRenderer: options.gl must be a WebGL2 context object, got ${describeValue(gl)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'gl' });
  }
  assertGlComplete(gl);
  return { gl, contextSource };
}

function classifyGlyphSource(source, opts = {}) {
  if (source === null || source === undefined) {
    fail('glyph atlas source is required', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE, { field: 'source' });
  }
  if (isByteSource(source)) {
    const width = opts.width;
    const height = opts.height;
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      fail(
        `byte glyph source requires positive integer width/height, got ${describeValue(width)}x${describeValue(height)}`,
        WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE,
        { field: 'width/height' },
      );
    }
    if (source.length !== width * height * 4) {
      fail(
        `byte glyph source length ${source.length} must equal width*height*4 = ${width * height * 4}`,
        WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE,
        { field: 'source' },
      );
    }
    return { kind: 'bytes', width, height };
  }
  // docs/07 §6.2：纹理源必须是真 canvas（wx 原生对象带 getContext）或紧凑 Uint8Array；
  // 纯 { width, height } JS 包装壳/字面量在真机静默全透明，这里直接拒绝。
  if (typeof source === 'object' && typeof source.getContext === 'function') {
    const { width, height } = source;
    if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0 || typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
      fail(
        `canvas glyph source must expose positive numeric width/height, got ${describeValue(width)}x${describeValue(height)}`,
        WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE,
        { field: 'source' },
      );
    }
    return { kind: 'canvas', width: Math.floor(width), height: Math.floor(height) };
  }
  fail(
    'glyph source must be a native canvas-like object (getContext) or a compact Uint8Array with explicit width/height; plain JS wrappers are rejected',
    WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE,
    { field: 'source', sourceType: describeValue(source) },
  );
}

export function freshWxFrameRecord(reason) {
  return {
    reason: typeof reason === 'string' && reason.length > 0 ? reason : 'frame',
    backend: WX_MOUNT_RENDERER_BACKEND,
    frameMs: null,
    drawMs: null,
    uploadMs: null,
    gpuMs: null,
    frameMsStatus: FRAME_MS_STATUS.NOT_MEASURED,
    clockSource: null,
    clockError: null,
    drawCallsTotal: 0,
    draws: { drawArrays: 0, drawArraysInstanced: 0, drawElements: 0, drawElementsInstanced: 0 },
    instancesDrawn: 0,
    drawSegments: 0,
    useProgram: 0,
    programSwitches: 0,
    bindFramebuffer: 0,
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
    bufferSubDataRanges: [],
    bufferDataCalls: 0,
    bufferDataBytes: 0,
    scissorCalls: 0,
    clearCalls: 0,
    texImage2DCalls: 0,
    texSubImage2DCalls: 0,
    readPixelsCalls: 0,
    finishCalls: 0,
    primModeCounts: {},
    unsupportedPrimModes: {},
    degradedFeatures: [],
  };
}

// 纯数据预检（不触碰 GL、不调用 flushUploads，仅调用 getDrawSegments() 读取段列表）。
// 返回 { ok, code, message, details, segments, segmentCount, instanceCount, primModeCounts,
//        unsupportedPrimModes, invalidPrimModeValues, invalidGradientRows, invalidGlyphIndices,
//        firstUnsupported, firstInvalid }；不抛错，供渲染前预检与单测直接断言。
export function inspectWxDrawPlan(plan) {
  const result = {
    ok: false,
    code: null,
    message: null,
    details: null,
    segments: null,
    segmentCount: 0,
    instanceCount: 0,
    primModeCounts: {},
    unsupportedPrimModes: {},
    invalidPrimModeValues: 0,
    invalidGradientRows: 0,
    invalidGlyphIndices: 0,
    firstUnsupported: null,
    firstInvalid: null,
  };
  const invalidPlan = (message, details) => {
    result.code = WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DRAW_PLAN;
    result.message = message;
    result.details = details || null;
    return result;
  };
  if (plan === null || plan === undefined || typeof plan !== 'object') {
    return invalidPlan(`inspectWxDrawPlan: drawPlan must be an object, got ${describeValue(plan)}`, { field: 'drawPlan' });
  }
  if (typeof plan.getDrawSegments !== 'function' || typeof plan.flushUploads !== 'function') {
    return invalidPlan('inspectWxDrawPlan: drawPlan must expose getDrawSegments() and flushUploads()', { field: 'drawPlan' });
  }
  let rawSegments;
  try {
    rawSegments = plan.getDrawSegments();
  } catch (e) {
    return invalidPlan(`inspectWxDrawPlan: getDrawSegments() threw: ${errorMessage(e)}`, { field: 'getDrawSegments' });
  }
  if (!Array.isArray(rawSegments)) {
    return invalidPlan(`inspectWxDrawPlan: getDrawSegments() must return an array, got ${describeValue(rawSegments)}`, { field: 'getDrawSegments' });
  }
  const pool = plan.pool;
  if (!pool || typeof pool !== 'object') {
    return invalidPlan('inspectWxDrawPlan: drawPlan.pool must be an object', { field: 'pool' });
  }
  const slotF32 = pool.slotF32;
  const slotCount = typeof pool.slotCount === 'number' && Number.isInteger(pool.slotCount) && pool.slotCount >= 0
    ? pool.slotCount
    : null;
  const segments = [];
  const primModeCounts = { 0: 0, 1: 0, 2: 0, 5: 0 };
  const unsupported = {};
  let invalidPrimModeValues = 0;
  let invalidGradientRows = 0;
  let invalidGlyphIndices = 0;
  let firstInvalid = null;
  let firstUnsupported = null;
  let instanceCount = 0;

  for (let si = 0; si < rawSegments.length; si += 1) {
    const seg = rawSegments[si];
    if (seg === null || seg === undefined || typeof seg !== 'object') {
      return invalidPlan(`inspectWxDrawPlan: segment ${si} must be an object, got ${describeValue(seg)}`, { field: 'segments', segmentIndex: si });
    }
    const firstInstance = seg.firstInstance;
    const count = seg.count;
    if (!Number.isInteger(firstInstance) || firstInstance < 0) {
      return invalidPlan(`inspectWxDrawPlan: segment ${si} firstInstance must be a non-negative integer, got ${describeValue(firstInstance)}`, { field: 'firstInstance', segmentIndex: si });
    }
    if (!Number.isInteger(count) || count < 0) {
      return invalidPlan(`inspectWxDrawPlan: segment ${si} count must be a non-negative integer, got ${describeValue(count)}`, { field: 'count', segmentIndex: si });
    }
    let scissorRect = null;
    if (seg.scissorRect !== null && seg.scissorRect !== undefined) {
      if (!Array.isArray(seg.scissorRect) || seg.scissorRect.length !== 4
        || !seg.scissorRect.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        return invalidPlan(`inspectWxDrawPlan: segment ${si} scissorRect must be [x, y, w, h] finite numbers`, { field: 'scissorRect', segmentIndex: si });
      }
      scissorRect = [seg.scissorRect[0], seg.scissorRect[1], seg.scissorRect[2], seg.scissorRect[3]];
    }
    if (count > 0 && (slotF32 === null || slotF32 === undefined || typeof slotF32 !== 'object' || typeof slotF32.length !== 'number')) {
      return invalidPlan(`inspectWxDrawPlan: segment ${si} draws ${count} instances but pool.slotF32 is unavailable`, { field: 'pool.slotF32', segmentIndex: si });
    }
    const poolSlots = Array.isArray(seg.poolSlots) && seg.poolSlots.length === count ? seg.poolSlots : null;
    for (let k = 0; k < count; k += 1) {
      const instanceIndex = firstInstance + k;
      const poolSlot = poolSlots ? poolSlots[k] : instanceIndex;
      if (!Number.isInteger(poolSlot) || poolSlot < 0) {
        return invalidPlan(`inspectWxDrawPlan: segment ${si} poolSlots[${k}] must be a non-negative integer, got ${describeValue(poolSlot)}`, { field: 'poolSlots', segmentIndex: si, instanceIndex });
      }
      if (slotCount !== null && poolSlot >= slotCount) {
        return invalidPlan(`inspectWxDrawPlan: segment ${si} poolSlot ${poolSlot} exceeds pool.slotCount ${slotCount}`, { field: 'poolSlots', segmentIndex: si, instanceIndex, poolSlot });
      }
      const base = poolSlot * V_FLOATS;
      if (base + V_FLOATS > slotF32.length) {
        return invalidPlan(`inspectWxDrawPlan: segment ${si} poolSlot ${poolSlot} exceeds pool.slotF32 length ${slotF32.length}`, { field: 'pool.slotF32', segmentIndex: si, instanceIndex, poolSlot });
      }
      const rawPrim = slotF32[base + PRIM_MODE_FLOAT_OFFSET];
      if (typeof rawPrim !== 'number' || !Number.isFinite(rawPrim)) {
        invalidPrimModeValues += 1;
        if (!firstInvalid) {
          firstInvalid = {
            code: WX_MOUNT_RENDERER_ERROR_CODES.INVALID_PRIM_MODE_VALUE,
            message: `segment ${si} instance ${instanceIndex} (poolSlot ${poolSlot}) has non-finite primMode word ${String(rawPrim)}`,
            details: { segmentIndex: si, instanceIndex, poolSlot, rawPrimMode: String(rawPrim) },
          };
        }
        continue;
      }
      const primMode = decodePrimModeValue(rawPrim);
      if (SUPPORTED_PRIM_MODE_SET.has(primMode)) {
        primModeCounts[primMode] += 1;
        if (primMode === PRIM_MODE.GRADIENT) {
          const rawRow = slotF32[base + GRADIENT_PARAM_ROW_FLOAT_OFFSET];
          const row = typeof rawRow === 'number' && Number.isFinite(rawRow) ? Math.round(rawRow) : NaN;
          if (!Number.isFinite(row) || Math.abs(rawRow - row) > 0.001 || row < 0 || row >= PARAM_TEXTURE_ROWS) {
            invalidGradientRows += 1;
            if (!firstInvalid) {
              firstInvalid = {
                code: WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GRADIENT_PARAM_ROW,
                message: `segment ${si} instance ${instanceIndex} (poolSlot ${poolSlot}) gradient paramRow ${String(rawRow)} is outside [0, ${PARAM_TEXTURE_ROWS})`,
                details: { segmentIndex: si, instanceIndex, poolSlot, paramRow: typeof rawRow === 'number' && Number.isFinite(rawRow) ? rawRow : null, maxRows: PARAM_TEXTURE_ROWS },
              };
            }
          }
        } else if (primMode === PRIM_MODE_GLYPH) {
          const glyphIndex = slotF32[base + GLYPH_INDEX_FLOAT_OFFSET];
          if (typeof glyphIndex !== 'number' || !Number.isFinite(glyphIndex)) {
            invalidGlyphIndices += 1;
            if (!firstInvalid) {
              firstInvalid = {
                code: WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_INDEX,
                message: `segment ${si} instance ${instanceIndex} (poolSlot ${poolSlot}) has non-finite glyph index ${String(glyphIndex)}`,
                details: { segmentIndex: si, instanceIndex, poolSlot, glyphIndex: String(glyphIndex) },
              };
            }
          }
        }
      } else {
        unsupported[primMode] = (unsupported[primMode] || 0) + 1;
        if (!firstUnsupported) {
          firstUnsupported = {
            primMode,
            rawPrimModeWord: rawPrim,
            segmentIndex: si,
            instanceIndex,
            poolSlot,
          };
        }
      }
    }
    instanceCount += count;
    segments.push({ firstInstance, count, scissorRect });
  }

  result.segments = segments;
  result.segmentCount = segments.length;
  result.instanceCount = instanceCount;
  result.primModeCounts = primModeCounts;
  result.unsupportedPrimModes = unsupported;
  result.invalidPrimModeValues = invalidPrimModeValues;
  result.invalidGradientRows = invalidGradientRows;
  result.invalidGlyphIndices = invalidGlyphIndices;
  result.firstUnsupported = firstUnsupported;
  result.firstInvalid = firstInvalid;

  if (firstInvalid) {
    result.code = firstInvalid.code;
    result.message = firstInvalid.message;
    result.details = firstInvalid.details;
    return result;
  }
  if (firstUnsupported) {
    result.code = WX_MOUNT_RENDERER_ERROR_CODES.UNSUPPORTED_PRIM_MODE;
    result.message = `inspectWxDrawPlan: unsupported primMode ${firstUnsupported.primMode} at segment ${firstUnsupported.segmentIndex} instance ${firstUnsupported.instanceIndex} (poolSlot ${firstUnsupported.poolSlot}); supported primModes: ${SUPPORTED_PRIM_MODES.join(', ')}`;
    result.details = {
      ...firstUnsupported,
      unsupportedPrimModes: { ...unsupported },
      primModeCounts: { ...primModeCounts },
      supportedPrimModes: [...SUPPORTED_PRIM_MODES],
    };
    return result;
  }
  result.ok = true;
  return result;
}

export function createWxMountRenderer(options) {
  if (!isPlainObject(options)) {
    fail(`createWxMountRenderer: options must be a plain object, got ${describeValue(options)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'options' });
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.includes(key)) {
      fail(`createWxMountRenderer: unknown option "${key}" (allowed: ${ALLOWED_OPTION_KEYS.join(', ')})`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: key });
    }
  }

  let drawPlanHost;
  if (options.drawPlanHost !== undefined) {
    if (options.drawPlan !== undefined) {
      fail('createWxMountRenderer: pass either options.drawPlanHost or options.drawPlan, not both', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'drawPlanHost' });
    }
    if (options.drawPlanHost === null || typeof options.drawPlanHost !== 'object') {
      fail(`createWxMountRenderer: options.drawPlanHost must be an object exposing drawPlan, got ${describeValue(options.drawPlanHost)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'drawPlanHost' });
    }
    drawPlanHost = options.drawPlanHost;
  } else if (options.drawPlan !== undefined) {
    drawPlanHost = { drawPlan: options.drawPlan };
  } else {
    fail('createWxMountRenderer: options.drawPlanHost or options.drawPlan is required', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'drawPlanHost' });
  }

  const { canvas, canvasSource } = resolveCanvas(options);
  let scaleDpr = options.dpr === undefined ? 1 : requirePositiveFinite(options.dpr, 'dpr', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
  let cssWidthState = options.cssWidth === undefined
    ? (typeof canvas.width === 'number' && canvas.width > 0 ? canvas.width / scaleDpr : NaN)
    : options.cssWidth;
  let cssHeightState = options.cssHeight === undefined
    ? (typeof canvas.height === 'number' && canvas.height > 0 ? canvas.height / scaleDpr : NaN)
    : options.cssHeight;
  requirePositiveFinite(cssWidthState, 'cssWidth', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
  requirePositiveFinite(cssHeightState, 'cssHeight', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);

  let clearColor = DEFAULT_CLEAR_COLOR;
  if (options.clearColor !== undefined) {
    const cc = options.clearColor;
    if (!Array.isArray(cc) || cc.length !== 4 || !cc.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      fail(`createWxMountRenderer: options.clearColor must be [r, g, b, a] finite numbers, got ${describeValue(cc)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_CLEAR_COLOR, { field: 'clearColor' });
    }
    clearColor = Object.freeze([cc[0], cc[1], cc[2], cc[3]]);
  }

  const clock = resolveClock(options.clock);
  const contextAttributes = resolveContextAttributes(options);
  const { gl, contextSource } = resolveGl(canvas, options.gl, contextAttributes);

  if (canvas.style && typeof canvas.style === 'object') {
    canvas.style.width = `${cssWidthState}px`;
    canvas.style.height = `${cssHeightState}px`;
  }
  canvas.width = Math.round(cssWidthState * scaleDpr);
  canvas.height = Math.round(cssHeightState * scaleDpr);
  if (!(canvas.width > 0) || !(canvas.height > 0)) {
    fail(`createWxMountRenderer: canvas pixel size must be positive, got ${canvas.width}x${canvas.height}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS, { field: 'canvas' });
  }

  // ---- GL 资源账本（dispose 依据；内部计数不 wrap 宿主 gl） ----
  const ledger = {
    live: { buffers: [], textures: [], vertexArrays: [], shaders: [], programs: [], queries: [] },
    created: { buffers: 0, textures: 0, vertexArrays: 0, shaders: 0, programs: 0, queries: 0 },
    deleted: 0,
    deleteErrors: [],
  };
  const glTotals = {
    bufferDataCalls: 0,
    bufferDataBytes: 0,
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
    texImage2DCalls: 0,
    texSubImage2DCalls: 0,
    uniformCalls: 0,
    shaderCompileCalls: 0,
    programLinkCalls: 0,
  };

  function track(kind, object) {
    if (object === null || object === undefined) return object;
    ledger.live[kind].push(object);
    ledger.created[kind] += 1;
    return object;
  }

  function untrack(kind, object) {
    const arr = ledger.live[kind];
    const index = arr.indexOf(object);
    if (index >= 0) arr.splice(index, 1);
  }

  function deleteTracked(kind, object, method) {
    if (object === null || object === undefined) return;
    untrack(kind, object);
    try {
      gl[method](object);
      ledger.deleted += 1;
    } catch (e) {
      ledger.deleteErrors.push({ kind, method, message: errorMessage(e) });
    }
  }

  const pendingQueries = [];
  let lastGpuMs = null;

  function cleanupAllTracked() {
    for (const q of ledger.live.queries.slice()) deleteTracked('queries', q, 'deleteQuery');
    pendingQueries.length = 0;
    for (const v of ledger.live.vertexArrays.slice()) deleteTracked('vertexArrays', v, 'deleteVertexArray');
    for (const b of ledger.live.buffers.slice()) deleteTracked('buffers', b, 'deleteBuffer');
    for (const t of ledger.live.textures.slice()) deleteTracked('textures', t, 'deleteTexture');
    for (const p of ledger.live.programs.slice()) deleteTracked('programs', p, 'deleteProgram');
    for (const s of ledger.live.shaders.slice()) deleteTracked('shaders', s, 'deleteShader');
  }

  let vs = null;
  let fs = null;
  let program = null;
  let quadBuffer = null;
  let vao = null;
  let paramTexture = null;
  let glyphTexture = null;
  let instanceBuffer = null;
  let instanceBufferCapacity = 0;
  let glyphAtlasWidth = ATLAS_WIDTH;
  let glyphAtlasHeight = ATLAS_BASE_HEIGHT;
  let maxTextureSize = null;
  let maxVertexAttribs = null;
  let uCanvas;
  let uScale;
  let uParamTex;
  let uGlyphTex;
  let uAtlasRect;
  const attribOffsets = new Int32Array(V_ATTRS.length).fill(-1);

  function compileShader(type, source, label) {
    let shader;
    try {
      shader = track('shaders', gl.createShader(type));
      if (!shader) {
        fail(`${label} shader creation returned null`, WX_MOUNT_RENDERER_ERROR_CODES.SHADER_COMPILE_FAILED, { field: label });
      }
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      glTotals.shaderCompileCalls += 1;
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader);
        fail(`${label} shader compile failed: ${log}`, WX_MOUNT_RENDERER_ERROR_CODES.SHADER_COMPILE_FAILED, { field: label, log: String(log) });
      }
    } catch (e) {
      if (e instanceof WxMountRendererError) throw e;
      fail(`${label} shader setup threw: ${errorMessage(e)}`, WX_MOUNT_RENDERER_ERROR_CODES.SHADER_COMPILE_FAILED, { field: label });
    }
    return shader;
  }

  try {
    vs = compileShader(gl.VERTEX_SHADER, VERTEX_SHADER, 'vertex');
    fs = compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER, 'fragment');
    program = track('programs', gl.createProgram());
    if (!program) fail('program creation returned null', WX_MOUNT_RENDERER_ERROR_CODES.PROGRAM_LINK_FAILED, { field: 'program' });
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    glTotals.programLinkCalls += 1;
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      fail(`program link failed: ${log}`, WX_MOUNT_RENDERER_ERROR_CODES.PROGRAM_LINK_FAILED, { field: 'program', log: String(log) });
    }
  } catch (e) {
    cleanupAllTracked();
    throw e;
  }

  function safeGetParameter(pname) {
    try {
      return typeof gl.getParameter === 'function' ? gl.getParameter(pname) : null;
    } catch {
      return null;
    }
  }
  function safeGetExtension(name) {
    try {
      return typeof gl.getExtension === 'function' ? (gl.getExtension(name) || null) : null;
    } catch {
      return null;
    }
  }

  try {
  // Boot 只建引擎静态资源：静态 quad VBO + VAO 壳 + 两张 1x1 占位纹理；
  // 目标容量实例缓冲与 32 行参数纹理在首次 mount（定时窗内）由 ensureInstanceBuffer /
  // ensureParamTexture 分配（M252 §2.4.1 / M439 §3.3 第 3 点）。
  quadBuffer = track('buffers', gl.createBuffer());
  const quadData = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, quadData, gl.STATIC_DRAW);
  glTotals.bufferDataCalls += 1;
  glTotals.bufferDataBytes += quadData.byteLength;

  vao = track('vertexArrays', gl.createVertexArray());
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 0);
  gl.bindVertexArray(null);

  paramTexture = track('textures', gl.createTexture());
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, paramTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
  glTotals.texImage2DCalls += 1;

  glyphTexture = track('textures', gl.createTexture());
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  glyphAtlasWidth = ATLAS_WIDTH;
  glyphAtlasHeight = ATLAS_BASE_HEIGHT;
  if (options.glyphCanvas !== undefined && options.glyphCanvas !== null) {
    const source = classifyGlyphSource(options.glyphCanvas);
    if (source.kind !== 'canvas') {
      fail('createWxMountRenderer: options.glyphCanvas must be a canvas-like object (getContext)', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE, { field: 'glyphCanvas' });
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, options.glyphCanvas);
    glTotals.texImage2DCalls += 1;
    glyphAtlasWidth = source.width;
    glyphAtlasHeight = source.height;
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    glTotals.texImage2DCalls += 1;
  }
  gl.activeTexture(gl.TEXTURE0);

  const maxTextureSizeRaw = safeGetParameter(typeof gl.MAX_TEXTURE_SIZE === 'number' ? gl.MAX_TEXTURE_SIZE : MAX_TEXTURE_SIZE_ENUM);
  maxTextureSize = typeof maxTextureSizeRaw === 'number' && Number.isFinite(maxTextureSizeRaw) && maxTextureSizeRaw > 0 ? maxTextureSizeRaw : null;
  const maxVertexAttribsRaw = safeGetParameter(typeof gl.MAX_VERTEX_ATTRIBS === 'number' ? gl.MAX_VERTEX_ATTRIBS : MAX_VERTEX_ATTRIBS_ENUM);
  maxVertexAttribs = typeof maxVertexAttribsRaw === 'number' && Number.isFinite(maxVertexAttribsRaw) && maxVertexAttribsRaw > 0 ? maxVertexAttribsRaw : null;
  } catch (e) {
    cleanupAllTracked();
    throw e;
  }

  try {
    uCanvas = gl.getUniformLocation(program, 'u_canvas');
    uScale = gl.getUniformLocation(program, 'u_scale');
    uParamTex = gl.getUniformLocation(program, 'u_paramTex');
    uGlyphTex = gl.getUniformLocation(program, 'u_glyphTex');
    uAtlasRect = gl.getUniformLocation(program, 'u_atlasRect');
    const missingUniforms = [];
    if (uCanvas === null || uCanvas === undefined) missingUniforms.push('u_canvas');
    if (uScale === null || uScale === undefined) missingUniforms.push('u_scale');
    if (uParamTex === null || uParamTex === undefined) missingUniforms.push('u_paramTex');
    if (uGlyphTex === null || uGlyphTex === undefined) missingUniforms.push('u_glyphTex');
    if (uAtlasRect === null || uAtlasRect === undefined) missingUniforms.push('u_atlasRect');
    if (missingUniforms.length > 0) {
      fail(`program is missing uniform locations: ${missingUniforms.join(', ')}`, WX_MOUNT_RENDERER_ERROR_CODES.UNIFORM_LOCATION_MISSING, { field: 'uniforms', missingUniforms });
    }
  } catch (e) {
    cleanupAllTracked();
    if (e instanceof WxMountRendererError) throw e;
    fail(`uniform location setup threw: ${errorMessage(e)}`, WX_MOUNT_RENDERER_ERROR_CODES.UNIFORM_LOCATION_MISSING, { field: 'uniforms' });
  }

  gl.useProgram(program);
  gl.uniform2f(uCanvas, cssWidthState, cssHeightState);
  gl.uniform1f(uScale, scaleDpr);
  gl.uniform1i(uParamTex, 0);
  gl.uniform1i(uGlyphTex, 1);
  const initialRect = atlasRectUniform(glyphAtlasWidth, glyphAtlasHeight);
  gl.uniform4f(uAtlasRect, initialRect[0], initialRect[1], initialRect[2], initialRect[3]);
  glTotals.uniformCalls += 5;

  let timerExt = safeGetExtension('EXT_disjoint_timer_query_webgl2');
  let timerQuerySupported = Boolean(
    timerExt && typeof timerExt.TIME_ELAPSED_EXT === 'number' && typeof timerExt.GPU_DISJOINT_EXT === 'number'
    && typeof gl.createQuery === 'function' && typeof gl.beginQuery === 'function' && typeof gl.endQuery === 'function'
    && typeof gl.getQueryParameter === 'function' && typeof gl.deleteQuery === 'function',
  );

  const debugExt = safeGetExtension('WEBGL_debug_renderer_info');
  const gpuInfo = {
    vendor: safeGetParameter(gl.VENDOR),
    renderer: safeGetParameter(gl.RENDERER),
    version: safeGetParameter(gl.VERSION),
    shadingLanguageVersion: safeGetParameter(gl.SHADING_LANGUAGE_VERSION),
    unmaskedRenderer: debugExt && typeof debugExt.UNMASKED_RENDERER_WEBGL === 'number'
      ? safeGetParameter(debugExt.UNMASKED_RENDERER_WEBGL)
      : null,
    gpuTimerQuerySupported: timerQuerySupported,
  };

  const state = {
    schemaVersion: WX_MOUNT_RENDERER_SCHEMA_VERSION,
    evidenceLayer: WX_MOUNT_RENDERER_EVIDENCE_LAYER,
    backend: WX_MOUNT_RENDERER_BACKEND,
    disposed: false,
    framesSubmitted: 0,
    rejectedFrames: 0,
    firstFrame: null,
    lastFrame: null,
    frameHistory: [],
    frameSeq: 0,
    frameMs: null,
    frameMsStatus: FRAME_MS_STATUS.NOT_MEASURED,
    lastFrameMs: null,
    lastFrameMsStatus: FRAME_MS_STATUS.NOT_MEASURED,
    clockSource: clock.source,
    clockError: null,
    lastDrawCallsTotal: 0,
    lastInstancesDrawn: 0,
    lastDrawSegments: 0,
    lastPrimModeCounts: {},
    totalDrawCalls: 0,
    totalInstancesDrawn: 0,
    unsupportedPrimModes: {},
    invalidPrimModeValues: 0,
    invalidGradientRows: 0,
    invalidGlyphIndices: 0,
    lastUnsupported: null,
    lastRejected: null,
    maxTextureSize,
    maxVertexAttribs,
    instanceBufferAllocated: false,
    instanceBufferCapacity: 0,
    instanceBufferBytes: 0,
    paramTextureAllocated: false,
    paramTextureRows: 0,
    paramTextureBytes: 0,
    paramTextureBootBlank: true,
    glyphAtlasWidth,
    glyphAtlasHeight,
    backdropMode: 'none',
    glTotals,
    dispose: { calls: 0, disposedGl: 0, deleteErrors: 0 },
  };

  function assertNotDisposed(api) {
    if (state.disposed) {
      fail(`${api}: wx mount renderer is already disposed`, WX_MOUNT_RENDERER_ERROR_CODES.RENDERER_DISPOSED, { field: api });
    }
  }

  function getRendererCaps() {
    return {
      backend: WX_MOUNT_RENDERER_BACKEND,
      glVersion: gpuInfo.version,
      glslVersion: gpuInfo.shadingLanguageVersion,
      maxTextureSize: state.maxTextureSize,
      maxVertexAttribs: state.maxVertexAttribs,
      dpr: scaleDpr,
      atlasWidth: state.glyphAtlasWidth,
      atlasHeight: state.glyphAtlasHeight,
      glyphPages: null,
      degradedFeatures: [],
      glCounterMode: GL_COUNTER_MODE,
      preserveDrawingBuffer: contextAttributes.preserveDrawingBuffer,
      clockSource: clock.source,
      canvasSource,
      contextSource,
      gpuTimerQuerySupported: timerQuerySupported,
    };
  }

  function setInstanceOffset(instanceIndex) {
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    for (let i = 0; i < V_ATTRS.length; i += 1) {
      const attr = V_ATTRS[i];
      const byteOffset = instanceIndex * V_STRIDE + attr.offset;
      if (attribOffsets[i] !== byteOffset) {
        gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, V_STRIDE, byteOffset);
        attribOffsets[i] = byteOffset;
      }
    }
  }

  function ensureInstanceBuffer(capacity) {
    assertNotDisposed('ensureInstanceBuffer');
    const requested = Math.floor(Number(capacity));
    if (!Number.isFinite(requested) || requested <= 0) {
      fail(`ensureInstanceBuffer: capacity must be a positive integer, got ${describeValue(capacity)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_CAPACITY, { field: 'capacity' });
    }
    if (!instanceBuffer) instanceBuffer = track('buffers', gl.createBuffer());
    if (requested > instanceBufferCapacity) {
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, requested * V_STRIDE, gl.DYNAMIC_DRAW);
      glTotals.bufferDataCalls += 1;
      glTotals.bufferDataBytes += requested * V_STRIDE;
      instanceBufferCapacity = requested;
      attribOffsets.fill(-1);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
      for (const attr of V_ATTRS) {
        gl.enableVertexAttribArray(attr.location);
        gl.vertexAttribDivisor(attr.location, 1);
      }
      gl.bindVertexArray(null);
    }
    gl.bindVertexArray(vao);
    setInstanceOffset(0);
    gl.bindVertexArray(null);
    state.instanceBufferAllocated = true;
    state.instanceBufferCapacity = instanceBufferCapacity;
    state.instanceBufferBytes = instanceBufferCapacity * V_STRIDE;
    return { capacity: instanceBufferCapacity, bytes: state.instanceBufferBytes };
  }

  function ensureParamTexture() {
    assertNotDisposed('ensureParamTexture');
    if (state.paramTextureAllocated) {
      return { rows: PARAM_TEXTURE_ROWS, bytes: state.paramTextureBytes };
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paramTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    const paramData = new Float32Array(PARAM_TEXELS_PER_ROW * 4 * PARAM_TEXTURE_ROWS);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, PARAM_TEXELS_PER_ROW, PARAM_TEXTURE_ROWS, 0, gl.RGBA, gl.FLOAT, paramData);
    glTotals.texImage2DCalls += 1;
    state.paramTextureAllocated = true;
    state.paramTextureRows = PARAM_TEXTURE_ROWS;
    state.paramTextureBytes = paramData.byteLength;
    state.paramTextureBootBlank = false;
    return { rows: PARAM_TEXTURE_ROWS, bytes: state.paramTextureBytes };
  }

  function updateParamRows(paramRowsData) {
    assertNotDisposed('updateParamRows');
    if (!state.paramTextureAllocated) ensureParamTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paramTexture);
    if (paramRowsData === undefined || paramRowsData === null) return { rows: 0, bytes: 0 };
    if (typeof paramRowsData !== 'object' || typeof paramRowsData.length !== 'number') {
      fail(`updateParamRows: expected a Float32Array-like table, got ${describeValue(paramRowsData)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_PARAM_ROWS, { field: 'paramRowsData' });
    }
    if (paramRowsData.length === 0) return { rows: 0, bytes: 0 };
    const floatsPerRow = PARAM_TEXELS_PER_ROW * 4;
    const copyRows = Math.min(PARAM_TEXTURE_ROWS, Math.floor(paramRowsData.length / floatsPerRow));
    if (copyRows <= 0) return { rows: 0, bytes: 0 };
    const buf = new Float32Array(copyRows * floatsPerRow);
    for (let i = 0; i < buf.length; i += 1) buf[i] = paramRowsData[i];
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PARAM_TEXELS_PER_ROW, copyRows, gl.RGBA, gl.FLOAT, buf);
    glTotals.texSubImage2DCalls += 1;
    return { rows: copyRows, bytes: buf.byteLength };
  }

  function setGlyphAtlasRect(width, height) {
    assertNotDisposed('setGlyphAtlasRect');
    requirePositiveFinite(width, 'width', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
    requirePositiveFinite(height, 'height', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
    const rect = atlasRectUniform(width, height);
    gl.useProgram(program);
    gl.uniform4f(uAtlasRect, rect[0], rect[1], rect[2], rect[3]);
    glTotals.uniformCalls += 1;
    state.glyphAtlasWidth = width;
    state.glyphAtlasHeight = height;
    return { width, height, rect: rect.slice() };
  }

  function uploadGlyphAtlas(source, uploadOptions = {}) {
    assertNotDisposed('uploadGlyphAtlas');
    if (uploadOptions !== null && typeof uploadOptions !== 'object') {
      fail(`uploadGlyphAtlas: options must be an object, got ${describeValue(uploadOptions)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE, { field: 'options' });
    }
    const opts = uploadOptions || {};
    const info = classifyGlyphSource(source, opts);
    try {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      if (info.kind === 'bytes') {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, info.width, info.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      }
      glTotals.texImage2DCalls += 1;
      const rect = atlasRectUniform(info.width, info.height);
      gl.useProgram(program);
      gl.uniform4f(uAtlasRect, rect[0], rect[1], rect[2], rect[3]);
      glTotals.uniformCalls += 1;
      state.glyphAtlasWidth = info.width;
      state.glyphAtlasHeight = info.height;
    } finally {
      gl.activeTexture(gl.TEXTURE0);
    }
    return { width: info.width, height: info.height, kind: info.kind, rect: atlasRectUniform(info.width, info.height) };
  }

  // 懒烘焙单格：源起点恒 0、目标偏移 (x, y) 合法，不使用 UNPACK_SKIP_*（docs/07 §6.1）。
  function uploadGlyphCell(source, x, y) {
    assertNotDisposed('uploadGlyphCell');
    if (!Number.isInteger(x) || x < 0 || !Number.isInteger(y) || y < 0) {
      fail(`uploadGlyphCell: x/y must be non-negative integers, got ${describeValue(x)}, ${describeValue(y)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE, { field: 'x/y' });
    }
    const info = classifyGlyphSource(source);
    if (info.kind !== 'canvas') {
      fail('uploadGlyphCell: source must be a canvas-like cell (use uploadGlyphAtlas for full byte tables)', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_GLYPH_SOURCE, { field: 'source' });
    }
    try {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, source);
      glTotals.texSubImage2DCalls += 1;
    } finally {
      gl.activeTexture(gl.TEXTURE0);
    }
    return { x, y, width: info.width, height: info.height };
  }

  function setViewportAndUniforms(width, height, nextDpr) {
    assertNotDisposed('setViewportAndUniforms');
    requirePositiveFinite(width, 'width', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
    requirePositiveFinite(height, 'height', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
    requirePositiveFinite(nextDpr, 'dpr', WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DIMENSIONS);
    if (canvas.style && typeof canvas.style === 'object') {
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    canvas.width = Math.round(width * nextDpr);
    canvas.height = Math.round(height * nextDpr);
    cssWidthState = width;
    cssHeightState = height;
    scaleDpr = nextDpr;
    gl.useProgram(program);
    gl.uniform2f(uCanvas, width, height);
    gl.uniform1f(uScale, nextDpr);
    glTotals.uniformCalls += 2;
    return { cssWidth: width, cssHeight: height, dpr: nextDpr, pixelWidth: canvas.width, pixelHeight: canvas.height };
  }

  function pollGpuQueries(block = false) {
    if (!timerQuerySupported || pendingQueries.length === 0) return lastGpuMs;
    const resultAvailableEnum = typeof gl.QUERY_RESULT_AVAILABLE === 'number' ? gl.QUERY_RESULT_AVAILABLE : QUERY_RESULT_AVAILABLE_ENUM;
    const resultEnum = typeof gl.QUERY_RESULT === 'number' ? gl.QUERY_RESULT : QUERY_RESULT_ENUM;
    while (pendingQueries.length > 0) {
      const q = pendingQueries[0];
      let available = false;
      try {
        available = Boolean(gl.getQueryParameter(q, resultAvailableEnum));
      } catch {
        available = false;
      }
      if (!available) {
        if (!block) break;
        // block 模式下查询仍不可用：丢弃该查询避免死循环，gpuMs 保持上次有效值/null。
        pendingQueries.shift();
        deleteTracked('queries', q, 'deleteQuery');
        continue;
      }
      let ns = null;
      let disjoint = false;
      try {
        ns = gl.getQueryParameter(q, resultEnum);
        disjoint = Boolean(gl.getParameter(timerExt.GPU_DISJOINT_EXT));
      } catch {
        ns = null;
      }
      pendingQueries.shift();
      deleteTracked('queries', q, 'deleteQuery');
      if (!disjoint && typeof ns === 'number' && Number.isFinite(ns) && ns >= 0) lastGpuMs = ns / 1e6;
      if (!block && pendingQueries.length === 0) break;
    }
    return lastGpuMs;
  }

  function summarizeRecord(rec) {
    return {
      reason: rec.reason,
      frameSeq: rec.frameSeq,
      backend: rec.backend,
      frameMs: rec.frameMs,
      drawMs: rec.drawMs,
      uploadMs: rec.uploadMs,
      gpuMs: rec.gpuMs === null ? null : round4(rec.gpuMs),
      frameMsStatus: rec.frameMsStatus,
      clockSource: rec.clockSource,
      clockError: rec.clockError,
      drawCallsTotal: rec.drawCallsTotal,
      draws: { ...rec.draws },
      instancesDrawn: rec.instancesDrawn,
      drawSegments: rec.drawSegments,
      useProgram: rec.useProgram,
      programSwitches: rec.programSwitches,
      bindFramebuffer: rec.bindFramebuffer,
      bufferSubDataCalls: rec.bufferSubDataCalls,
      bufferSubDataBytes: rec.bufferSubDataBytes,
      bufferSubDataRanges: rec.bufferSubDataRanges.slice(),
      bufferDataCalls: rec.bufferDataCalls,
      bufferDataBytes: rec.bufferDataBytes,
      scissorCalls: rec.scissorCalls,
      clearCalls: rec.clearCalls,
      texImage2DCalls: rec.texImage2DCalls,
      texSubImage2DCalls: rec.texSubImage2DCalls,
      readPixelsCalls: rec.readPixelsCalls,
      finishCalls: rec.finishCalls,
      primModeCounts: { ...rec.primModeCounts },
      unsupportedPrimModes: { ...rec.unsupportedPrimModes },
      degradedFeatures: rec.degradedFeatures.slice(),
    };
  }

  function recordRejection(rec, code, message, details) {
    state.rejectedFrames += 1;
    state.lastRejected = {
      reason: rec.reason,
      code,
      message,
      details: details ? { ...details } : null,
    };
  }

  function accumulateInspectionCounters(inspection) {
    state.invalidPrimModeValues += inspection.invalidPrimModeValues;
    state.invalidGradientRows += inspection.invalidGradientRows;
    state.invalidGlyphIndices += inspection.invalidGlyphIndices;
    const modes = inspection.unsupportedPrimModes || {};
    for (const mode of Object.keys(modes)) {
      state.unsupportedPrimModes[mode] = (state.unsupportedPrimModes[mode] || 0) + modes[mode];
    }
  }

  function renderFrame(reason = 'frame', frameOptions = {}) {
    assertNotDisposed('renderFrame');
    if (frameOptions !== null && frameOptions !== undefined && typeof frameOptions !== 'object') {
      fail(`renderFrame: options must be an object, got ${describeValue(frameOptions)}`, WX_MOUNT_RENDERER_ERROR_CODES.INVALID_OPTIONS, { field: 'options' });
    }
    const syncGpu = Boolean(frameOptions && frameOptions.syncGpu === true);
    const rec = freshWxFrameRecord(reason);
    rec.clockSource = clock.source;
    const t0 = readClockSafe(clock);

    const reject = (code, message, details) => {
      recordRejection(rec, code, message, details);
      fail(message, code, details);
    };

    const currentPlan = drawPlanHost.drawPlan;
    const inspection = inspectWxDrawPlan(currentPlan);
    if (!inspection.ok) {
      accumulateInspectionCounters(inspection);
      if (inspection.code === WX_MOUNT_RENDERER_ERROR_CODES.UNSUPPORTED_PRIM_MODE) {
        state.lastUnsupported = {
          reason: rec.reason,
          primMode: inspection.firstUnsupported.primMode,
          rawPrimModeWord: inspection.firstUnsupported.rawPrimModeWord,
          segmentIndex: inspection.firstUnsupported.segmentIndex,
          instanceIndex: inspection.firstUnsupported.instanceIndex,
          poolSlot: inspection.firstUnsupported.poolSlot,
          unsupportedPrimModes: { ...inspection.unsupportedPrimModes },
          primModeCounts: { ...inspection.primModeCounts },
        };
      }
      reject(inspection.code, inspection.message, inspection.details);
    }
    const segments = inspection.segments;
    rec.drawSegments = segments.length;
    rec.primModeCounts = { ...inspection.primModeCounts };

    if (segments.length > 0 && !instanceBuffer) {
      reject(
        WX_MOUNT_RENDERER_ERROR_CODES.INSTANCE_BUFFER_MISSING,
        'renderFrame: GPU instance buffer not allocated; call ensureInstanceBuffer(capacity) during mount before rendering draw segments',
        { field: 'instanceBuffer', drawSegments: segments.length },
      );
    }
    for (let i = 0; i < segments.length; i += 1) {
      const end = segments[i].firstInstance + segments[i].count;
      if (end > instanceBufferCapacity) {
        reject(
          WX_MOUNT_RENDERER_ERROR_CODES.INSTANCE_BUFFER_OVERFLOW,
          `renderFrame: segment ${i} needs ${end} instances but GPU instance buffer capacity is ${instanceBufferCapacity}`,
          { segmentIndex: i, firstInstance: segments[i].firstInstance, count: segments[i].count, capacity: instanceBufferCapacity },
        );
      }
    }

    let uploadRanges;
    try {
      uploadRanges = currentPlan.flushUploads();
    } catch (e) {
      reject(WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DRAW_PLAN, `renderFrame: drawPlan.flushUploads() threw: ${errorMessage(e)}`, { field: 'flushUploads' });
    }
    if (!Array.isArray(uploadRanges)) {
      reject(WX_MOUNT_RENDERER_ERROR_CODES.INVALID_DRAW_PLAN, `renderFrame: drawPlan.flushUploads() must return an array of { byteOffset, byteLength }, got ${describeValue(uploadRanges)}`, { field: 'uploadRanges' });
    }
    if (uploadRanges.length > 0 && !instanceBuffer) {
      reject(
        WX_MOUNT_RENDERER_ERROR_CODES.INSTANCE_BUFFER_MISSING,
        'renderFrame: drawPlan reported dirty upload ranges but the GPU instance buffer is not allocated; call ensureInstanceBuffer(capacity) during mount',
        { field: 'instanceBuffer', uploadRanges: uploadRanges.length },
      );
    }
    const slotF32 = currentPlan.pool ? currentPlan.pool.slotF32 : null;
    const gpuBytes = instanceBufferCapacity * V_STRIDE;
    for (let i = 0; i < uploadRanges.length; i += 1) {
      const r = uploadRanges[i];
      if (!r || typeof r !== 'object' || !Number.isInteger(r.byteOffset) || r.byteOffset < 0 || !Number.isInteger(r.byteLength) || r.byteLength <= 0) {
        reject(
          WX_MOUNT_RENDERER_ERROR_CODES.INVALID_UPLOAD_RANGE,
          `renderFrame: upload range ${i} must be { byteOffset >= 0, byteLength > 0 } integers`,
          { rangeIndex: i },
        );
      }
      const end = r.byteOffset + r.byteLength;
      if (!slotF32 || typeof slotF32.byteLength !== 'number' || end > slotF32.byteLength) {
        reject(
          WX_MOUNT_RENDERER_ERROR_CODES.INVALID_UPLOAD_RANGE,
          `renderFrame: upload range ${i} [${r.byteOffset}, ${end}) exceeds pool.slotF32 bytes ${slotF32 && typeof slotF32.byteLength === 'number' ? slotF32.byteLength : 'unavailable'}`,
          { rangeIndex: i, byteOffset: r.byteOffset, byteLength: r.byteLength },
        );
      }
      if (end > gpuBytes) {
        reject(
          WX_MOUNT_RENDERER_ERROR_CODES.INSTANCE_BUFFER_OVERFLOW,
          `renderFrame: upload range ${i} [${r.byteOffset}, ${end}) exceeds GPU instance buffer bytes ${gpuBytes}`,
          { rangeIndex: i, byteOffset: r.byteOffset, byteLength: r.byteLength, gpuBytes },
        );
      }
    }

    const t1 = readClockSafe(clock);
    let query = null;
    let frameFailed = null;
    try {
      if (timerQuerySupported) {
        pollGpuQueries(false);
        try {
          query = gl.createQuery();
          if (query) {
            track('queries', query);
            gl.beginQuery(timerExt.TIME_ELAPSED_EXT, query);
          }
        } catch (e) {
          if (query) {
            deleteTracked('queries', query, 'deleteQuery');
            query = null;
          }
          timerQuerySupported = false;
        }
      }

      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.colorMask(true, true, true, true);
      gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
      rec.clearCalls += 1;

      gl.useProgram(program);
      rec.useProgram += 1;
      rec.programSwitches += 1;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, paramTexture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, glyphTexture);

      if (uploadRanges.length > 0) {
        const bytes = new Uint8Array(slotF32.buffer, slotF32.byteOffset, slotF32.byteLength);
        gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
        for (let i = 0; i < uploadRanges.length; i += 1) {
          const r = uploadRanges[i];
          gl.bufferSubData(gl.ARRAY_BUFFER, r.byteOffset, bytes, r.byteOffset, r.byteLength);
          rec.bufferSubDataCalls += 1;
          rec.bufferSubDataBytes += r.byteLength;
          rec.bufferSubDataRanges.push({ byteOffset: r.byteOffset, byteLength: r.byteLength });
          glTotals.bufferSubDataCalls += 1;
          glTotals.bufferSubDataBytes += r.byteLength;
        }
      }

      gl.bindVertexArray(vao);
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        if (seg.scissorRect) {
          gl.enable(gl.SCISSOR_TEST);
          const [sx, sy, sw, sh] = seg.scissorRect;
          gl.scissor(
            Math.round(sx * scaleDpr),
            Math.round((cssHeightState - sy - sh) * scaleDpr),
            Math.round(sw * scaleDpr),
            Math.round(sh * scaleDpr),
          );
          rec.scissorCalls += 1;
        } else {
          gl.disable(gl.SCISSOR_TEST);
        }
        setInstanceOffset(seg.firstInstance);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, seg.count);
        rec.drawCallsTotal += 1;
        rec.draws.drawArraysInstanced += 1;
        rec.instancesDrawn += seg.count;
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(null);
      gl.activeTexture(gl.TEXTURE0);

      if (query) {
        try {
          gl.endQuery(timerExt.TIME_ELAPSED_EXT);
          pendingQueries.push(query);
        } catch (e) {
          deleteTracked('queries', query, 'deleteQuery');
          query = null;
        }
      }
      if (syncGpu) {
        gl.finish();
        rec.finishCalls += 1;
        pollGpuQueries(true);
        rec.gpuMs = lastGpuMs;
      }
    } catch (e) {
      frameFailed = e;
    }
    if (frameFailed) {
      if (query && !pendingQueries.includes(query)) {
        deleteTracked('queries', query, 'deleteQuery');
      }
      const message = `renderFrame: GL call threw: ${errorMessage(frameFailed)}`;
      state.rejectedFrames += 1;
      state.lastRejected = { reason: rec.reason, code: WX_MOUNT_RENDERER_ERROR_CODES.GL_FRAME_FAILED, message, details: { cause: errorMessage(frameFailed) } };
      throw new WxMountRendererError(message, WX_MOUNT_RENDERER_ERROR_CODES.GL_FRAME_FAILED, { field: 'gl', cause: errorMessage(frameFailed) });
    }

    const t2 = readClockSafe(clock);
    const durations = computeDurations(clock, t0, t1, t2);
    rec.frameMs = durations.frameMs;
    rec.uploadMs = durations.uploadMs;
    rec.drawMs = durations.drawMs;
    rec.frameMsStatus = durations.frameMsStatus;
    rec.clockError = durations.clockError;

    state.framesSubmitted += 1;
    state.frameSeq += 1;
    rec.frameSeq = state.frameSeq;
    state.totalDrawCalls += rec.drawCallsTotal;
    state.totalInstancesDrawn += rec.instancesDrawn;
    const summary = summarizeRecord(rec);
    state.lastFrame = summary;
    if (state.firstFrame === null) state.firstFrame = summary;
    state.frameHistory.push(summary);
    if (state.frameHistory.length > MAX_FRAME_HISTORY) state.frameHistory.shift();
    state.frameMs = summary.frameMs;
    state.frameMsStatus = summary.frameMsStatus;
    state.lastFrameMs = summary.frameMs;
    state.lastFrameMsStatus = summary.frameMsStatus;
    state.clockError = summary.clockError;
    state.lastDrawCallsTotal = summary.drawCallsTotal;
    state.lastInstancesDrawn = summary.instancesDrawn;
    state.lastDrawSegments = summary.drawSegments;
    state.lastPrimModeCounts = { ...summary.primModeCounts };
    return summary;
  }

  function getFrameMeasurement() {
    const last = state.lastFrame;
    const frameMs = typeof state.frameMs === 'number' && Number.isFinite(state.frameMs) && state.frameMs >= 0 && state.frameMsStatus === FRAME_MS_STATUS.MEASURED
      ? state.frameMs
      : null;
    const measured = frameMs !== null;
    return {
      schemaVersion: WX_MOUNT_RENDERER_SCHEMA_VERSION,
      backend: WX_MOUNT_RENDERER_BACKEND,
      frameSeq: state.frameSeq,
      framesSubmitted: state.framesSubmitted,
      frameMs,
      frameMsStatus: measured ? FRAME_MS_STATUS.MEASURED : FRAME_MS_STATUS.NOT_MEASURED,
      measured,
      clockSource: clock.source,
      clockError: measured ? null : state.clockError,
      drawMs: measured && last ? last.drawMs : null,
      uploadMs: measured && last ? last.uploadMs : null,
      gpuMs: last ? last.gpuMs : null,
      drawCallsTotal: state.lastDrawCallsTotal,
      instancesDrawn: state.lastInstancesDrawn,
      drawSegments: state.lastDrawSegments,
      primModeCounts: { ...state.lastPrimModeCounts },
      rendererCaps: getRendererCaps(),
    };
  }

  function resetFrameStats() {
    assertNotDisposed('resetFrameStats');
    state.lastFrame = null;
    state.firstFrame = null;
    state.frameHistory.length = 0;
    state.frameMs = null;
    state.frameMsStatus = FRAME_MS_STATUS.NOT_MEASURED;
    state.lastFrameMs = null;
    state.lastFrameMsStatus = FRAME_MS_STATUS.NOT_MEASURED;
    state.clockError = null;
    state.totalDrawCalls = 0;
    state.totalInstancesDrawn = 0;
    state.lastDrawCallsTotal = 0;
    state.lastInstancesDrawn = 0;
    state.lastDrawSegments = 0;
    state.lastPrimModeCounts = {};
  }

  function getInstanceBufferState() {
    return {
      allocated: state.instanceBufferAllocated,
      capacity: state.instanceBufferCapacity,
      bytes: state.instanceBufferBytes,
    };
  }

  function getGlLedger() {
    return {
      created: { ...ledger.created },
      live: {
        buffers: ledger.live.buffers.length,
        textures: ledger.live.textures.length,
        vertexArrays: ledger.live.vertexArrays.length,
        shaders: ledger.live.shaders.length,
        programs: ledger.live.programs.length,
        queries: ledger.live.queries.length,
      },
      deleted: ledger.deleted,
      deleteErrors: ledger.deleteErrors.map((entry) => ({ ...entry })),
    };
  }

  function dispose() {
    if (state.disposed) {
      return { alreadyDisposed: true, disposedGl: 0, deleteErrors: [] };
    }
    state.disposed = true;
    state.dispose.calls += 1;
    const beforeDeleted = ledger.deleted;
    cleanupAllTracked();
    instanceBuffer = null;
    attribOffsets.fill(-1);
    state.frameHistory.length = 0;
    state.instanceBufferAllocated = false;
    state.instanceBufferCapacity = 0;
    state.instanceBufferBytes = 0;
    const disposedGl = ledger.deleted - beforeDeleted;
    state.dispose.disposedGl = disposedGl;
    state.dispose.deleteErrors = ledger.deleteErrors.length;
    return {
      alreadyDisposed: false,
      disposedGl,
      deleteErrors: ledger.deleteErrors.map((entry) => ({ ...entry })),
    };
  }

  return {
    gl,
    canvas,
    contextAttributes,
    gpuInfo,
    state,
    rendererCaps: getRendererCaps(),
    get cssWidth() { return cssWidthState; },
    get cssHeight() { return cssHeightState; },
    get dpr() { return scaleDpr; },
    maxTextureSize,
    getRendererCaps,
    renderFrame,
    getFrameMeasurement,
    pollGpuQueries,
    resetFrameStats,
    setViewportAndUniforms,
    setGlyphAtlasRect,
    uploadGlyphAtlas,
    uploadGlyphCell,
    ensureInstanceBuffer,
    ensureParamTexture,
    updateParamRows,
    getInstanceBufferState,
    getGlLedger,
    dispose,
  };
}
