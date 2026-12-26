// M442: wx 挂载渲染器（最小 WebGL2 实例化路径）单测（L1-static-host-shim 口径）。
// 覆盖：注入 canvas / wx host / gl 三种入口与上下文属性、共享 GLSL ES 3.00 源码、
// boot 静态资源边界、ensureInstanceBuffer/ensureParamTexture 延迟分配、
// 脏区间 5 参 bufferSubData、按段 scissor（含 dpr 换算）+ drawArraysInstanced 精确调用序列、
// primMode 0/1/2/5 预检计数与不支持模式 fail-closed（零 GL 调用）、非法 primMode/渐变行/字形索引、
// 真实 MountDrawPlan presets（fill/ring/gradient/progress/text）集成、M431 计时口径
// （注入 clock 实测 / 非法 clock 保持 null）、timer query 可选 gpuMs、dispose 幂等与资源账本、
// 初始化失败全量清理、源码守卫（零 node: 导入、零 document/window/eval/TextEncoder/WebAssembly 依赖）。
// 纯 Node 单测，不启动模拟器 / 浏览器 / 真机，不占锁，不改其他 wx 模块。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CLEAR_COLOR,
  FRAME_MS_STATUS,
  GL_COUNTER_MODE,
  PARAM_TEXTURE_ROWS,
  SUPPORTED_PRIM_MODES,
  WX_MOUNT_RENDERER_BACKEND,
  WX_MOUNT_RENDERER_ERROR_CODES,
  WX_MOUNT_RENDERER_EVIDENCE_LAYER,
  WX_MOUNT_RENDERER_SCHEMA_VERSION,
  WxMountRendererError,
  createWxMountRenderer,
  freshWxFrameRecord,
  inspectWxDrawPlan,
} from '../../src/platform/wx/wx-mount-renderer.mjs';
import {
  PRIM_MODE,
  V_ATTRS,
  V_FLOATS,
  V_OFFSETS,
  V_STRIDE,
  packFillInstance,
  packGradientInstance,
  packRingInstance,
} from '../../prototypes/mountir/batch/instance-layout.mjs';
import { PARAM_TEXELS_PER_ROW } from '../../prototypes/mountir/batch/param-table.mjs';
import {
  FRAGMENT_SHADER,
  PRIM_MODE_GLYPH,
  VERTEX_SHADER,
} from '../../prototypes/mountir/shaders.mjs';
import {
  ATLAS_BASE_HEIGHT,
  ATLAS_WIDTH,
  atlasRectUniform,
  createFallbackGlyphMetrics,
} from '../../prototypes/mountir/text-atlas.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const MODULE_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-mount-renderer.mjs');
const CODES = WX_MOUNT_RENDERER_ERROR_CODES;

const GL = Object.freeze({
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  DYNAMIC_DRAW: 0x88e8,
  FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  COLOR_BUFFER_BIT: 0x4000,
  TEXTURE0: 0x84c0,
  TEXTURE1: 0x84c1,
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  CLAMP_TO_EDGE: 0x812f,
  UNPACK_ALIGNMENT: 0x0cf5,
  RGBA32F: 0x8814,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  SCISSOR_TEST: 0x0c11,
  VENDOR: 0x1f00,
  RENDERER: 0x1f01,
  VERSION: 0x1f02,
  SHADING_LANGUAGE_VERSION: 0x8b8c,
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_VERTEX_ATTRIBS: 0x8869,
  QUERY_RESULT: 0x8866,
  QUERY_RESULT_AVAILABLE: 0x8867,
});

const TIMER_EXT_CONSTANTS = Object.freeze({
  TIME_ELAPSED_EXT: 0x88bf,
  GPU_DISJOINT_EXT: 0x8fbb,
});
const UNMASKED_RENDERER_WEBGL = 0x9246;

function createFakeGl2(config = {}) {
  const calls = [];
  const resources = { shaders: [], programs: [], buffers: [], textures: [], vertexArrays: [], queries: [] };
  let nextId = 1;
  const parameters = {
    [GL.VERSION]: 'WebGL 2.0 (fake)',
    [GL.SHADING_LANGUAGE_VERSION]: 'WebGL GLSL ES 3.00 (fake)',
    [GL.VENDOR]: 'Fake Vendor',
    [GL.RENDERER]: 'Fake Renderer',
    [GL.MAX_TEXTURE_SIZE]: 2048,
    [GL.MAX_VERTEX_ATTRIBS]: 16,
    ...(config.parameters || {}),
  };
  const extensions = { ...(config.extensions || {}) };
  const throwOn = new Set(config.throwOn || []);
  const failDeleteKinds = new Set(config.failDeleteKinds || []);

  const log = (name, ...args) => {
    calls.push({ name, args });
    if (throwOn.has(name)) throw new Error(`fake GL ${name} failed`);
  };
  const make = (kind, extra = {}) => {
    const object = { id: nextId, kind, deleted: false, ...extra };
    nextId += 1;
    const bucket = kind === 'vao' ? 'vertexArrays' : (kind === 'query' ? 'queries' : `${kind}s`);
    resources[bucket].push(object);
    return object;
  };
  const markDeleted = (object, kind) => {
    if (!object) return;
    if (failDeleteKinds.has(kind)) throw new Error(`fake delete ${kind} failed`);
    object.deleted = true;
  };
  const gl = {
    ...GL,
    createShader(type) {
      log('createShader', type);
      return make('shader', { type });
    },
    shaderSource(shader, source) { log('shaderSource', shader, source); },
    compileShader(shader) { log('compileShader', shader); },
    getShaderParameter(shader, pname) {
      log('getShaderParameter', shader, pname);
      if (pname === GL.COMPILE_STATUS) {
        const label = shader.type === GL.VERTEX_SHADER ? 'vertex' : 'fragment';
        return !(config.compileFail && config.compileFail[label]);
      }
      return true;
    },
    getShaderInfoLog(shader) {
      log('getShaderInfoLog', shader);
      const label = shader.type === GL.VERTEX_SHADER ? 'vertex' : 'fragment';
      return (config.compileFail && config.compileFail[label]) || '';
    },
    deleteShader(shader) {
      log('deleteShader', shader);
      markDeleted(shader, 'shader');
    },
    createProgram() {
      log('createProgram');
      return make('program');
    },
    attachShader(program, shader) { log('attachShader', program, shader); },
    linkProgram(program) { log('linkProgram', program); },
    getProgramParameter(program, pname) {
      log('getProgramParameter', program, pname);
      if (pname === GL.LINK_STATUS) return !config.linkFail;
      return true;
    },
    getProgramInfoLog(program) {
      log('getProgramInfoLog', program);
      return config.linkFail || '';
    },
    deleteProgram(program) {
      log('deleteProgram', program);
      markDeleted(program, 'program');
    },
    useProgram(program) { log('useProgram', program); },
    getUniformLocation(program, name) {
      log('getUniformLocation', program, name);
      if (Array.isArray(config.missingUniforms) && config.missingUniforms.includes(name)) return null;
      return { id: nextId++, kind: 'uniform', name };
    },
    uniform1f(loc, x) { log('uniform1f', loc && loc.name, [x]); },
    uniform1i(loc, x) { log('uniform1i', loc && loc.name, [x]); },
    uniform2f(loc, x, y) { log('uniform2f', loc && loc.name, [x, y]); },
    uniform4f(loc, x, y, z, w) { log('uniform4f', loc && loc.name, [x, y, z, w]); },
    createBuffer() {
      log('createBuffer');
      return make('buffer');
    },
    bindBuffer(target, buffer) { log('bindBuffer', target, buffer); },
    bufferData(target, dataOrSize, usage) {
      log('bufferData', target, dataOrSize, usage);
    },
    bufferSubData(target, offset, data, srcOffset, length) {
      log('bufferSubData', target, offset, data, srcOffset, length);
    },
    deleteBuffer(buffer) {
      log('deleteBuffer', buffer);
      markDeleted(buffer, 'buffer');
    },
    createVertexArray() {
      log('createVertexArray');
      return make('vao');
    },
    bindVertexArray(vao) { log('bindVertexArray', vao); },
    deleteVertexArray(vao) {
      log('deleteVertexArray', vao);
      markDeleted(vao, 'vertexArray');
    },
    enableVertexAttribArray(index) { log('enableVertexAttribArray', index); },
    vertexAttribPointer(index, size, type, normalized, stride, offset) {
      log('vertexAttribPointer', index, size, type, normalized, stride, offset);
    },
    vertexAttribDivisor(index, divisor) { log('vertexAttribDivisor', index, divisor); },
    createTexture() {
      log('createTexture');
      return make('texture');
    },
    activeTexture(unit) { log('activeTexture', unit); },
    bindTexture(target, texture) { log('bindTexture', target, texture); },
    texParameteri(target, pname, param) { log('texParameteri', target, pname, param); },
    pixelStorei(pname, param) { log('pixelStorei', pname, param); },
    texImage2D(...args) { log('texImage2D', ...args); },
    texSubImage2D(...args) { log('texSubImage2D', ...args); },
    deleteTexture(texture) {
      log('deleteTexture', texture);
      markDeleted(texture, 'texture');
    },
    viewport(x, y, w, h) { log('viewport', x, y, w, h); },
    disable(cap) { log('disable', cap); },
    enable(cap) { log('enable', cap); },
    blendFuncSeparate(sr, dr, sa, da) { log('blendFuncSeparate', sr, dr, sa, da); },
    colorMask(r, g, b, a) { log('colorMask', r, g, b, a); },
    clearColor(r, g, b, a) { log('clearColor', r, g, b, a); },
    clear(mask) { log('clear', mask); },
    scissor(x, y, w, h) { log('scissor', x, y, w, h); },
    drawArraysInstanced(mode, first, count, instances) {
      log('drawArraysInstanced', mode, first, count, instances);
    },
    getParameter(pname) {
      log('getParameter', pname);
      if (pname === TIMER_EXT_CONSTANTS.GPU_DISJOINT_EXT) return Boolean(config.disjoint);
      return Object.prototype.hasOwnProperty.call(parameters, pname) ? parameters[pname] : null;
    },
    getExtension(name) {
      log('getExtension', name);
      return extensions[name] || null;
    },
    finish() { log('finish'); },
    createQuery() {
      log('createQuery');
      return make('query');
    },
    beginQuery(target, query) { log('beginQuery', target, query); },
    endQuery(target) { log('endQuery', target); },
    getQueryParameter(query, pname) {
      log('getQueryParameter', query, pname);
      if (pname === GL.QUERY_RESULT_AVAILABLE) return config.queryAvailable !== false;
      if (pname === GL.QUERY_RESULT) return typeof config.queryResult === 'number' ? config.queryResult : 0;
      return 0;
    },
    deleteQuery(query) {
      log('deleteQuery', query);
      markDeleted(query, 'query');
    },
  };
  const byName = (name) => calls.filter((c) => c.name === name);
  const clear = () => { calls.length = 0; };
  return { gl, calls, resources, byName, clear };
}

function createInjectableCanvas(gl, extra = {}) {
  const contextCalls = [];
  const canvas = {
    width: extra.width === undefined ? 0 : extra.width,
    height: extra.height === undefined ? 0 : extra.height,
    contextCalls,
    getContext(kind, attrs) {
      contextCalls.push([kind, attrs]);
      return kind === 'webgl2' ? gl : null;
    },
  };
  if (extra.style) canvas.style = {};
  return canvas;
}

function sequenceClock(values) {
  let index = 0;
  const fn = () => {
    if (index >= values.length) throw new Error(`fake clock exhausted at call ${index + 1}`);
    const value = values[index];
    index += 1;
    fn.calls.push(value);
    return value;
  };
  fn.calls = [];
  return fn;
}

function captureError(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

function expectRendererError(fn, code) {
  const error = captureError(fn);
  assert.ok(error instanceof WxMountRendererError, `expected WxMountRendererError(${code}), got ${error && error.stack ? error.stack : error}`);
  assert.equal(error.code, code);
  assert.equal(error.errCode, code);
  return error;
}

function instanceWithPrimMode(primMode, { subFlags = 0, paramRow, glyphIndex } = {}) {
  const inst = packFillInstance({ rect: [0, 0, 10, 10], radii: 0, color: [1, 1, 1, 1], opacity: 1 });
  inst[V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3] = primMode + subFlags * 256;
  if (paramRow !== undefined) inst[V_OFFSETS.HOLE_COV_PARAM / 4 + 3] = paramRow;
  if (glyphIndex !== undefined) inst[V_OFFSETS.AUX0 / 4] = glyphIndex;
  return inst;
}

function fourModeInstances() {
  const fill = packFillInstance({ rect: [4, 6, 120, 40], radii: 8, color: [0.2, 0.4, 0.6, 0.9], opacity: 0.9 });
  const ring = packRingInstance({ rect: [4, 50, 120, 40], radii: 6, color: [0.3, 0.5, 0.7, 1], insets: 3 });
  const gradient = packGradientInstance({ rect: [4, 94, 120, 40], radii: 4, paramRow: 3, opacity: 1 });
  const glyph = instanceWithPrimMode(PRIM_MODE_GLYPH, { glyphIndex: 65 });
  return { fill, ring, gradient, glyph };
}

function makePlan({ slots, segments, ranges = null, dirtyOnce = true }) {
  const slotF32 = new Float32Array(slots.length * V_FLOATS);
  for (let i = 0; i < slots.length; i += 1) {
    if (slots[i]) slotF32.set(slots[i], i * V_FLOATS);
  }
  const plan = {
    pool: { capacity: slots.length, slotCount: slots.length, slotF32 },
    flushCalls: 0,
    pendingRanges: ranges,
    flushUploads() {
      plan.flushCalls += 1;
      if (!plan.pendingRanges) return [];
      const out = plan.pendingRanges;
      if (dirtyOnce) plan.pendingRanges = [];
      return out;
    },
    getDrawSegments() {
      return segments.map((seg) => ({ ...seg, poolSlots: seg.poolSlots ? seg.poolSlots.slice() : undefined }));
    },
  };
  return plan;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function createRendererWithPlan(plan, overrides = {}) {
  const fake = createFakeGl2(overrides.glConfig);
  const canvas = overrides.canvas || createInjectableCanvas(fake.gl, overrides.canvasExtra);
  const rendererOptions = overrides.rendererOptions || {};
  const options = {
    canvas,
    drawPlanHost: { drawPlan: plan },
    cssWidth: overrides.cssWidth === undefined ? 390 : overrides.cssWidth,
    cssHeight: overrides.cssHeight === undefined ? 844 : overrides.cssHeight,
    dpr: overrides.dpr === undefined ? 1 : overrides.dpr,
    ...rendererOptions,
  };
  if (overrides.injectGl !== false) options.gl = fake.gl;
  if (Object.prototype.hasOwnProperty.call(overrides, 'clock')) {
    if (overrides.clock !== undefined) options.clock = overrides.clock;
  } else if (!Object.prototype.hasOwnProperty.call(rendererOptions, 'clock')) {
    options.clock = sequenceClock([1, 2, 3]);
  }
  const renderer = createWxMountRenderer(options);
  return { fake, canvas, renderer };
}

function buildRealMountPlan() {
  const packBundle = {
    bundleId: 'm442-wx-renderer-pack-check',
    templates: [{
      name: 'packCheck',
      templateId: 'mountir.m442.pack-check',
      componentShapeKey: 'm442.pack-check/v1',
      group: 'packCheck',
      nodes: [
        { id: 'fillNode', kind: 'rect', box: [10, 20, 80, 40], radii: 6, color: [0.2, 0.4, 0.6, 0.9], opacity: 0.9, group: 'packCheck' },
        { id: 'ringNode', kind: 'ring', box: [12, 22, 76, 36], radii: 5, insets: 3, color: [0.3, 0.5, 0.7, 1], opacity: 1, group: 'packCheck' },
        { id: 'gradNode', kind: 'gradient', box: [14, 24, 72, 32], radii: 4, group: 'packCheck', gradient: { angleDeg: 180, stops: [{ color: [0.4, 0.6, 0.8, 1], pos: 0 }, { color: [0.1, 0.2, 0.3, 1], pos: 1 }] } },
        { id: 'barNode', kind: 'progress', box: [10, 70, 60, 10], radii: 3, trackColor: [0.1, 0.12, 0.2, 1], fillColor: [0.35, 0.78, 1, 1], progress: 0.5, opacity: 1, group: 'packCheck', slot: { name: 'progress', type: 'progress', initial: 0.5 } },
        { id: 'labelNode', kind: 'text', box: [10, 90, 60, 20], text: 'A1', fontSize: 16, charAdvance: 10, maxChars: 3, align: 'center', textColor: [1, 0.9, 0.7, 1], opacity: 1, group: 'packCheck', slot: { name: 'label', type: 'text', fixedWidth: 60 } },
      ],
    }],
  };
  const normalized = normalizeBundle(packBundle);
  const runtime = createRuntime({ advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex] });
  const drawPlan = new MountDrawPlan({ bundle: normalized, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity: 256 });
  drawPlan.mount([{ template: 'packCheck', key: 'p0', x: 0, y: 0 }]);
  return { drawPlan, normalized };
}

test('M442 wx-mount-renderer source guard: zero node: imports, no DOM/window/document globals, no eval/Function/TextEncoder/WebAssembly, reuses shared mountIR shaders', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  const codeOnly = stripComments(src);
  assert.equal(/from\s+['"]node:/.test(codeOnly), false, 'module must not import node: builtins');
  assert.equal(/import\s*\(\s*['"]node:/.test(codeOnly), false, 'module must not dynamic-import node: builtins');
  assert.equal(/\brequire\s*\(/.test(codeOnly), false, 'module must not call require()');
  assert.equal(/\beval\s*\(/.test(codeOnly), false, 'module must not call eval()');
  assert.equal(/\bnew\s+Function\b/.test(codeOnly), false, 'module must not call new Function');
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(codeOnly), false, 'module must not depend on TextEncoder/TextDecoder');
  assert.equal(/\bWebAssembly\b|\bWXWebAssembly\b/.test(codeOnly), false, 'renderer must not touch wasm hosts');
  assert.equal(/\bdocument\b/.test(codeOnly), false, 'module code must not reference document');
  assert.equal(/\bwindow\b/.test(codeOnly), false, 'module code must not reference window');
  assert.equal(/\bcreateElement\b/.test(codeOnly), false, 'module code must not create DOM elements');
  assert.equal(/\brequestAnimationFrame\b/.test(codeOnly), false, 'module code must not schedule rAF itself');
  for (const rel of [
    '../../../prototypes/mountir/shaders.mjs',
    '../../../prototypes/mountir/batch/instance-layout.mjs',
    '../../../prototypes/mountir/batch/param-table.mjs',
    '../../../prototypes/mountir/text-atlas.mjs',
  ]) {
    assert.ok(src.includes(rel), `module must reuse shared mountIR dependency ${rel}`);
  }
  assert.equal(src.includes("'#version 300 es'"), false, 'module must not embed a private shader copy');
  assert.equal(src.includes('drawArraysInstanced'), true);
  assert.equal(typeof globalThis.document, 'undefined', 'Node test environment has no document global');
  assert.equal(typeof globalThis.window, 'undefined', 'Node test environment has no window global');
  assert.equal(WX_MOUNT_RENDERER_SCHEMA_VERSION, 'audit-wx-mount-renderer/1');
  assert.equal(WX_MOUNT_RENDERER_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(WX_MOUNT_RENDERER_BACKEND, 'webgl2-instanced');
  assert.equal(GL_COUNTER_MODE, 'internal');
  assert.deepEqual([...SUPPORTED_PRIM_MODES], [0, 1, 2, 5]);
  assert.deepEqual(freshWxFrameRecord().backend, 'webgl2-instanced');
  assert.equal(freshWxFrameRecord().frameMs, null);
  assert.equal(freshWxFrameRecord().frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
});

test('M442 injects a wx-native canvas (no style), requests webgl2 once with minimal attributes, and records boot resource boundary', () => {
  const fake = createFakeGl2();
  const canvas = createInjectableCanvas(fake.gl);
  const { renderer } = createRendererWithPlan(makePlan({ slots: [], segments: [], ranges: [] }), { canvas, injectGl: false, glConfig: {} });
  assert.equal(canvas.contextCalls.length, 1, 'getContext must be called exactly once');
  assert.equal(canvas.contextCalls[0][0], 'webgl2');
  assert.deepEqual(canvas.contextCalls[0][1], {
    alpha: false,
    antialias: true,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(canvas, 'style'), false, 'wx-native canvas without style must work');
  assert.equal(canvas.width, 390);
  assert.equal(canvas.height, 844);
  assert.equal(renderer.cssWidth, 390);
  assert.equal(renderer.cssHeight, 844);
  assert.equal(renderer.dpr, 1);
  assert.equal(renderer.contextAttributes.preserveDrawingBuffer, false);
  assert.equal(renderer.gpuInfo.version, 'WebGL 2.0 (fake)');
  assert.equal(renderer.gpuInfo.gpuTimerQuerySupported, false);
  assert.equal(renderer.state.maxTextureSize, 2048);
  assert.equal(renderer.state.maxVertexAttribs, 16);
  assert.equal(renderer.maxTextureSize, 2048);
  assert.equal(renderer.state.backdropMode, 'none');
  assert.deepEqual(renderer.getGlLedger(), {
    created: { buffers: 1, textures: 2, vertexArrays: 1, shaders: 2, programs: 1, queries: 0 },
    live: { buffers: 1, textures: 2, vertexArrays: 1, shaders: 2, programs: 1, queries: 0 },
    deleted: 0,
    deleteErrors: [],
  });
  const caps = renderer.getRendererCaps();
  assert.equal(caps.backend, 'webgl2-instanced');
  assert.equal(caps.glCounterMode, 'internal');
  assert.equal(caps.atlasWidth, ATLAS_WIDTH);
  assert.equal(caps.atlasHeight, ATLAS_BASE_HEIGHT);
  assert.equal(caps.clockSource, 'injected');
  assert.equal(caps.canvasSource, 'injected');
  assert.equal(caps.contextSource, 'canvas');
  assert.deepEqual(caps.degradedFeatures, []);
  assert.equal(caps.glyphPages, null);
  renderer.dispose();
});

test('M442 host.createCanvas() is the only canvas acquisition path when canvas is omitted; injected gl skips getContext; style canvas gets css sizes', () => {
  const fake = createFakeGl2();
  const canvas = createInjectableCanvas(fake.gl);
  let createCount = 0;
  const renderer = createWxMountRenderer({
    host: { createCanvas() { createCount += 1; return canvas; } },
    drawPlanHost: { drawPlan: makePlan({ slots: [], segments: [] }) },
    cssWidth: 320,
    cssHeight: 480,
    dpr: 3,
    clock: sequenceClock([1, 2, 3]),
  });
  assert.equal(createCount, 1, 'host.createCanvas must be called exactly once');
  assert.equal(canvas.contextCalls.length, 1);
  assert.equal(canvas.contextCalls[0][1].preserveDrawingBuffer, false);
  assert.equal(canvas.width, 960);
  assert.equal(canvas.height, 1440);
  assert.equal(renderer.getRendererCaps().canvasSource, 'host');
  assert.equal(renderer.getRendererCaps().dpr, 3);
  renderer.dispose();

  const fake2 = createFakeGl2();
  const throwingCanvas = {
    width: 320,
    height: 240,
    getContext() { throw new Error('getContext must not be called when options.gl is injected'); },
  };
  const injected = createWxMountRenderer({
    canvas: throwingCanvas,
    gl: fake2.gl,
    drawPlanHost: { drawPlan: makePlan({ slots: [], segments: [] }) },
    clock: sequenceClock([1, 2, 3]),
  });
  assert.equal(injected.cssWidth, 320, 'css size defaults to canvas.width/dpr when not provided');
  assert.equal(injected.cssHeight, 240);
  assert.equal(injected.getRendererCaps().contextSource, 'injected');
  assert.equal(injected.getRendererCaps().preserveDrawingBuffer, false);
  injected.dispose();

  const fake3 = createFakeGl2();
  const styleCanvas = createInjectableCanvas(fake3.gl, { style: true });
  const styled = createWxMountRenderer({
    canvas: styleCanvas,
    drawPlanHost: { drawPlan: makePlan({ slots: [], segments: [] }) },
    cssWidth: 390,
    cssHeight: 844,
    dpr: 2,
    preserveDrawingBuffer: true,
    antialias: false,
    clearColor: [0, 0, 0, 1],
    clock: sequenceClock([1, 2, 3]),
  });
  assert.equal(styleCanvas.style.width, '390px');
  assert.equal(styleCanvas.style.height, '844px');
  assert.equal(styleCanvas.width, 780);
  assert.equal(styleCanvas.height, 1688);
  assert.equal(styleCanvas.contextCalls[0][1].preserveDrawingBuffer, true);
  assert.equal(styleCanvas.contextCalls[0][1].antialias, false);
  assert.equal(styled.contextAttributes.preserveDrawingBuffer, true);
  assert.equal(styled.getRendererCaps().preserveDrawingBuffer, true);
  styled.dispose();
});

test('M442 options and context validation fail-closed with explicit error codes', () => {
  const validPlan = makePlan({ slots: [], segments: [] });
  const fake = createFakeGl2();
  const validCanvas = createInjectableCanvas(fake.gl);
  expectRendererError(() => createWxMountRenderer(null), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10, bogus: 1 }), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas }), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlan: validPlan, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: null }), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: null, drawPlanHostx: 1 }), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.CANVAS_UNAVAILABLE);
  expectRendererError(() => createWxMountRenderer({ canvas: {}, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.CANVAS_UNAVAILABLE);
  expectRendererError(() => createWxMountRenderer({ host: {}, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.CANVAS_UNAVAILABLE);
  expectRendererError(() => createWxMountRenderer({ host: { createCanvas() { throw new Error('host boom'); } }, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.HOST_CREATE_CANVAS_FAILED);
  expectRendererError(() => createWxMountRenderer({ host: { createCanvas() { return null; } }, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.CANVAS_UNAVAILABLE);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 0, cssHeight: 10 }), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: -5 }), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan } }), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10, dpr: 0 }), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10, clearColor: [1, 2, 3] }), CODES.INVALID_CLEAR_COLOR);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10, antialias: 'yes' }), CODES.INVALID_OPTIONS);
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10, preserveDrawingBuffer: 1 }), CODES.INVALID_OPTIONS);
  for (const badClock of [null, 123, 'clock', {}]) {
    expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10, clock: badClock }), CODES.INVALID_CLOCK);
  }
  expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, gl: 'not-a-gl', drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.INVALID_OPTIONS);

  // webgl2 unavailable / throwing.
  const nullCanvas = {
    width: 0,
    height: 0,
    getContext(kind) { return kind === 'webgl2' ? null : null; },
  };
  expectRendererError(() => createWxMountRenderer({ canvas: nullCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.WEBGL2_CONTEXT_UNAVAILABLE);
  const throwCanvas = { width: 0, height: 0, getContext() { throw new Error('context boom'); } };
  expectRendererError(() => createWxMountRenderer({ canvas: throwCanvas, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.WEBGL2_CONTEXT_UNAVAILABLE);

  // Incomplete GL: minimal WebGL1-like object lacks WebGL2 methods/constants.
  const glIncomplete = expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, gl: {}, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.GL_INCOMPLETE);
  assert.ok(Array.isArray(glIncomplete.missingMethods));
  assert.ok(glIncomplete.missingMethods.includes('drawArraysInstanced'));
  assert.ok(glIncomplete.missingMethods.includes('createVertexArray'));
  assert.ok(glIncomplete.missingMethods.includes('vertexAttribDivisor'));
  assert.ok(Array.isArray(glIncomplete.missingConstants));
  assert.ok(glIncomplete.missingConstants.includes('RGBA32F'));
  assert.ok(glIncomplete.missingConstants.includes('TRIANGLE_STRIP'));

  // Missing a single method is still fail-closed.
  const fakeNear = createFakeGl2();
  const nearGl = { ...fakeNear.gl };
  delete nearGl.deleteTexture;
  const near = expectRendererError(() => createWxMountRenderer({ canvas: validCanvas, gl: nearGl, drawPlanHost: { drawPlan: validPlan }, cssWidth: 10, cssHeight: 10 }), CODES.GL_INCOMPLETE);
  assert.deepEqual(near.missingMethods, ['deleteTexture']);

  // Invalid glyphCanvas at boot (validated after boot resources are created): cleanup removes everything.
  expectRendererError(() => createWxMountRenderer({
    canvas: validCanvas,
    gl: fake.gl,
    drawPlanHost: { drawPlan: validPlan },
    cssWidth: 10,
    cssHeight: 10,
    glyphCanvas: { width: 512, height: 432 },
  }), CODES.INVALID_GLYPH_SOURCE);
  assert.equal(fake.resources.shaders.length, 2);
  for (const resource of [
    ...fake.resources.shaders, ...fake.resources.programs, ...fake.resources.buffers,
    ...fake.resources.textures, ...fake.resources.vertexArrays,
  ]) {
    assert.equal(resource.deleted, true, `boot failure must delete ${resource.kind}#${resource.id}`);
  }
});

test('M442 shader sources are the shared GLSL ES 3.00 mountIR shaders and boot resources are the static quad/VAO/1x1 placeholders', () => {
  const { fake, renderer } = createRendererWithPlan(makePlan({ slots: [], segments: [] }), { glConfig: {} });
  const shaderSourceCalls = fake.byName('shaderSource');
  assert.equal(shaderSourceCalls.length, 2);
  assert.equal(shaderSourceCalls[0].args[1], VERTEX_SHADER);
  assert.equal(shaderSourceCalls[1].args[1], FRAGMENT_SHADER);
  assert.deepEqual(fake.byName('createShader').map((c) => c.args[0]), [GL.VERTEX_SHADER, GL.FRAGMENT_SHADER]);
  assert.ok(VERTEX_SHADER.includes('#version 300 es'));
  assert.ok(VERTEX_SHADER.includes('layout(location = 0) in vec2 a_pos'));
  assert.ok(VERTEX_SHADER.includes('layout(location = 13) in vec4 a_aux2'));
  assert.ok(FRAGMENT_SHADER.includes('#version 300 es'));
  assert.ok(FRAGMENT_SHADER.includes('texelFetch(u_paramTex'));
  assert.ok(FRAGMENT_SHADER.includes('texture(u_glyphTex'));
  for (const mode of [0, 1, 2, 5]) {
    assert.ok(FRAGMENT_SHADER.includes(`primMode == ${mode}`), `fragment shader has primMode ${mode} branch`);
  }
  assert.ok(FRAGMENT_SHADER.includes('discard;'));
  const attach = fake.byName('attachShader');
  assert.equal(attach.length, 2);
  assert.equal(attach[0].args[1].kind, 'shader');
  assert.equal(attach[1].args[1].kind, 'shader');
  const link = fake.byName('linkProgram');
  assert.equal(link.length, 1);
  assert.equal(link[0].args[0].kind, 'program');

  // Boot uniforms.
  const uniforms = fake.calls.filter((c) => c.name.startsWith('uniform'));
  const uniformFor = (name) => uniforms.filter((c) => c.args[0] === name).map((c) => c.args[1]);
  assert.deepEqual(uniformFor('u_canvas'), [[390, 844]]);
  assert.deepEqual(uniformFor('u_scale'), [[1]]);
  assert.deepEqual(uniformFor('u_paramTex'), [[0]]);
  assert.deepEqual(uniformFor('u_glyphTex'), [[1]]);
  assert.deepEqual(uniformFor('u_atlasRect'), [atlasRectUniform(ATLAS_WIDTH, ATLAS_BASE_HEIGHT)]);

  // Boot buffers: single static quad VBO (32 B); no target-capacity buffer at boot.
  const bufferDataCalls = fake.byName('bufferData');
  assert.equal(bufferDataCalls.length, 1);
  assert.equal(bufferDataCalls[0].args[0], GL.ARRAY_BUFFER);
  assert.deepEqual(Array.from(bufferDataCalls[0].args[1]), [0, 0, 1, 0, 0, 1, 1, 1]);
  assert.equal(bufferDataCalls[0].args[2], GL.STATIC_DRAW);
  assert.equal(fake.byName('createBuffer').length, 1);

  // Boot VAO shell: attribute 0 only.
  assert.deepEqual(fake.byName('enableVertexAttribArray').map((c) => c.args[0]), [0]);
  assert.deepEqual(fake.byName('vertexAttribPointer').map((c) => c.args), [[0, 2, GL.FLOAT, false, 0, 0]]);
  assert.deepEqual(fake.byName('vertexAttribDivisor').map((c) => c.args), [[0, 0]]);

  // Boot textures: two 1x1 placeholders (RGBA32F param blank, RGBA glyph blank) + parameter state.
  const texImageCalls = fake.byName('texImage2D');
  assert.equal(texImageCalls.length, 2);
  assert.deepEqual(texImageCalls[0].args.slice(0, 8), [GL.TEXTURE_2D, 0, GL.RGBA32F, 1, 1, 0, GL.RGBA, GL.FLOAT]);
  assert.ok(texImageCalls[0].args[8] instanceof Float32Array);
  assert.equal(texImageCalls[0].args[8].length, 4);
  assert.deepEqual(texImageCalls[1].args.slice(0, 8), [GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.deepEqual(Array.from(texImageCalls[1].args[8]), [255, 255, 255, 255]);
  assert.equal(fake.byName('createTexture').length, 2);
  const pixelStorei = fake.byName('pixelStorei').map((c) => c.args);
  assert.deepEqual(pixelStorei, [
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
  ]);
  const texParams = fake.byName('texParameteri').map((c) => c.args);
  assert.equal(texParams.length, 8);
  assert.deepEqual(texParams.slice(0, 4), [
    [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST],
    [GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST],
    [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE],
    [GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE],
  ]);
  assert.deepEqual(texParams.slice(4), [
    [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR],
    [GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.LINEAR],
    [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE],
    [GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE],
  ]);
  assert.deepEqual(fake.byName('activeTexture').map((c) => c.args[0]), [GL.TEXTURE0, GL.TEXTURE1, GL.TEXTURE0]);
  // No FBO / readPixels / backdrop at boot or ever on this path.
  assert.equal(fake.byName('bindFramebuffer').length, 0);
  assert.equal(fake.byName('readPixels').length, 0);
  assert.equal(renderer.state.instanceBufferAllocated, false);
  assert.equal(renderer.state.paramTextureAllocated, false);
  assert.equal(renderer.state.paramTextureBootBlank, true);
  renderer.dispose();
});

test('M442 glyphCanvas boot upload uses canvas overload and u_atlasRect follows the actual dimensions', () => {
  const glyphCanvas = { width: 1024, height: 1296, getContext() { return null; } };
  const { fake, renderer } = createRendererWithPlan(makePlan({ slots: [], segments: [] }), {
    glConfig: {},
    rendererOptions: { glyphCanvas },
  });
  const texImageCalls = fake.byName('texImage2D');
  assert.equal(texImageCalls.length, 2);
  assert.deepEqual(texImageCalls[1].args, [GL.TEXTURE_2D, 0, GL.RGBA, GL.RGBA, GL.UNSIGNED_BYTE, glyphCanvas]);
  const atlasUniform = fake.byName('uniform4f').filter((c) => c.args[0] === 'u_atlasRect');
  assert.equal(atlasUniform.length, 1);
  assert.deepEqual(atlasUniform[0].args[1], atlasRectUniform(1024, 1296));
  assert.equal(renderer.state.glyphAtlasWidth, 1024);
  assert.equal(renderer.state.glyphAtlasHeight, 1296);
  assert.equal(renderer.getRendererCaps().atlasWidth, 1024);
  assert.equal(renderer.getRendererCaps().atlasHeight, 1296);
  renderer.dispose();
});

test('M442 uploadGlyphAtlas / uploadGlyphCell / setGlyphAtlasRect guard sources and update GL state', () => {
  const { fake, renderer } = createRendererWithPlan(makePlan({ slots: [], segments: [] }), { glConfig: {} });
  fake.clear();

  const bytes = new Uint8Array(16).fill(7);
  const uploaded = renderer.uploadGlyphAtlas(bytes, { width: 2, height: 2 });
  assert.deepEqual({ width: uploaded.width, height: uploaded.height, kind: uploaded.kind }, { width: 2, height: 2, kind: 'bytes' });
  assert.deepEqual(uploaded.rect, atlasRectUniform(2, 2));
  const texCall = fake.byName('texImage2D')[0];
  assert.deepEqual(texCall.args, [GL.TEXTURE_2D, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, bytes]);
  assert.deepEqual(fake.byName('activeTexture').map((c) => c.args[0]), [GL.TEXTURE1, GL.TEXTURE0]);
  assert.equal(fake.byName('bindTexture')[0].args[0], GL.TEXTURE_2D);
  assert.equal(fake.byName('bindTexture')[0].args[1].kind, 'texture');
  const atlasUniform = fake.byName('uniform4f').filter((c) => c.args[0] === 'u_atlasRect')[0];
  assert.deepEqual(atlasUniform.args[1], atlasRectUniform(2, 2));
  assert.equal(renderer.state.glyphAtlasWidth, 2);
  assert.equal(renderer.state.glyphAtlasHeight, 2);

  fake.clear();
  const canvasAtlas = { width: 512, height: 432, getContext() { return null; } };
  const uploadedCanvas = renderer.uploadGlyphAtlas(canvasAtlas);
  assert.equal(uploadedCanvas.kind, 'canvas');
  assert.deepEqual(fake.byName('texImage2D')[0].args, [GL.TEXTURE_2D, 0, GL.RGBA, GL.RGBA, GL.UNSIGNED_BYTE, canvasAtlas]);

  fake.clear();
  const cell = { width: 32, height: 72, getContext() { return null; } };
  const cellResult = renderer.uploadGlyphCell(cell, 64, 144);
  assert.deepEqual(cellResult, { x: 64, y: 144, width: 32, height: 72 });
  assert.deepEqual(fake.byName('texSubImage2D')[0].args, [GL.TEXTURE_2D, 0, 64, 144, GL.RGBA, GL.UNSIGNED_BYTE, cell]);
  assert.deepEqual(fake.byName('activeTexture').map((c) => c.args[0]), [GL.TEXTURE1, GL.TEXTURE0]);
  assert.deepEqual(fake.byName('pixelStorei').map((c) => c.args), [
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
  ]);

  fake.clear();
  const rectSet = renderer.setGlyphAtlasRect(1024, 1296);
  assert.deepEqual(rectSet.rect, atlasRectUniform(1024, 1296));
  assert.deepEqual(fake.byName('uniform4f')[0].args[1], atlasRectUniform(1024, 1296));
  assert.equal(renderer.state.glyphAtlasWidth, 1024);

  // Validation failures do not touch GL or state.
  fake.clear();
  expectRendererError(() => renderer.uploadGlyphAtlas(new Uint8Array(16), { width: 1, height: 1 }), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.uploadGlyphAtlas({ width: 2, height: 2 }, { width: 2, height: 2 }), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.uploadGlyphAtlas(new Uint8Array(16)), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.uploadGlyphAtlas(null), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.uploadGlyphCell(bytes, 0, 0), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.uploadGlyphCell(cell, -1, 0), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.uploadGlyphCell(cell, 0, 1.5), CODES.INVALID_GLYPH_SOURCE);
  expectRendererError(() => renderer.setGlyphAtlasRect(0, 432), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => renderer.setGlyphAtlasRect(512, NaN), CODES.INVALID_DIMENSIONS);
  assert.equal(fake.calls.length, 0, 'rejected glyph uploads must not issue GL calls');
  assert.equal(renderer.state.glyphAtlasWidth, 1024);
  renderer.dispose();
});

test('M442 ensureParamTexture allocates 32 RGBA32F rows lazily and updateParamRows uploads clamped rows', () => {
  const { fake, renderer } = createRendererWithPlan(makePlan({ slots: [], segments: [] }), { glConfig: {} });
  assert.equal(renderer.state.paramTextureAllocated, false);
  assert.equal(renderer.state.paramTextureBootBlank, true);
  fake.clear();

  const alloc = renderer.ensureParamTexture();
  const floatsPerRow = PARAM_TEXELS_PER_ROW * 4;
  assert.deepEqual(alloc, { rows: PARAM_TEXTURE_ROWS, bytes: PARAM_TEXTURE_ROWS * floatsPerRow * 4 });
  const texImageCalls = fake.byName('texImage2D');
  assert.equal(texImageCalls.length, 1);
  assert.deepEqual(texImageCalls[0].args.slice(0, 8), [GL.TEXTURE_2D, 0, GL.RGBA32F, PARAM_TEXELS_PER_ROW, PARAM_TEXTURE_ROWS, 0, GL.RGBA, GL.FLOAT]);
  assert.ok(texImageCalls[0].args[8] instanceof Float32Array);
  assert.equal(texImageCalls[0].args[8].length, PARAM_TEXTURE_ROWS * PARAM_TEXELS_PER_ROW * 4);
  assert.equal(renderer.state.paramTextureAllocated, true);
  assert.equal(renderer.state.paramTextureRows, 32);
  assert.equal(renderer.state.paramTextureBootBlank, false);
  assert.deepEqual(renderer.ensureParamTexture(), alloc, 'second ensureParamTexture is a no-op');
  assert.equal(fake.byName('texImage2D').length, 1);

  fake.clear();
  const rows = new Float32Array(2 * floatsPerRow);
  rows.fill(0.5, 0, floatsPerRow);
  rows.fill(0.25, floatsPerRow, floatsPerRow * 2);
  const updated = renderer.updateParamRows(rows);
  assert.deepEqual(updated, { rows: 2, bytes: 2 * floatsPerRow * 4 });
  const sub = fake.byName('texSubImage2D');
  assert.equal(sub.length, 1);
  assert.deepEqual(sub[0].args.slice(0, 7), [GL.TEXTURE_2D, 0, 0, 0, PARAM_TEXELS_PER_ROW, 2, GL.RGBA]);
  assert.equal(sub[0].args[7], GL.FLOAT);
  assert.ok(sub[0].args[8] instanceof Float32Array);
  assert.equal(sub[0].args[8].length, 2 * floatsPerRow);
  assert.equal(sub[0].args[8][0], 0.5);
  assert.equal(sub[0].args[8][floatsPerRow], 0.25);

  fake.clear();
  const fortyRows = new Float32Array(40 * floatsPerRow);
  const clamped = renderer.updateParamRows(fortyRows);
  assert.equal(clamped.rows, 32, 'row upload clamps to the 32-row param texture');
  assert.equal(fake.byName('texSubImage2D')[0].args[5], 32);
  assert.equal(fake.byName('texSubImage2D')[0].args[8].length, 32 * floatsPerRow);

  fake.clear();
  assert.deepEqual(renderer.updateParamRows(null), { rows: 0, bytes: 0 });
  assert.deepEqual(renderer.updateParamRows(new Float32Array(0)), { rows: 0, bytes: 0 });
  assert.equal(fake.byName('texSubImage2D').length, 0);
  expectRendererError(() => renderer.updateParamRows(123), CODES.INVALID_PARAM_ROWS);
  renderer.dispose();

  // updateParamRows before ensureParamTexture auto-allocates the table first.
  const ctx2 = createRendererWithPlan(makePlan({ slots: [], segments: [] }), { glConfig: {} });
  ctx2.fake.clear();
  ctx2.renderer.updateParamRows(new Float32Array(floatsPerRow));
  assert.equal(ctx2.fake.byName('texImage2D').length, 1, 'updateParamRows lazily allocates param texture');
  assert.equal(ctx2.fake.byName('texSubImage2D').length, 1);
  ctx2.renderer.dispose();
});

test('M442 ensureInstanceBuffer allocates on demand, grows, wires 13 vec4 instance attributes with divisor 1', () => {
  const { fake, renderer } = createRendererWithPlan(makePlan({ slots: [], segments: [] }), { glConfig: {} });
  assert.deepEqual(renderer.getInstanceBufferState(), { allocated: false, capacity: 0, bytes: 0 });
  fake.clear();

  const alloc = renderer.ensureInstanceBuffer(8);
  assert.deepEqual(alloc, { capacity: 8, bytes: 8 * V_STRIDE });
  const bufferDataCalls = fake.byName('bufferData');
  assert.equal(bufferDataCalls.length, 1);
  assert.deepEqual(bufferDataCalls[0].args, [GL.ARRAY_BUFFER, 8 * V_STRIDE, GL.DYNAMIC_DRAW]);
  const enabled = fake.byName('enableVertexAttribArray').map((c) => c.args[0]);
  assert.deepEqual(enabled, V_ATTRS.map((a) => a.location));
  const divisors = fake.byName('vertexAttribDivisor').map((c) => c.args);
  assert.equal(divisors.length, 13);
  for (const [index, divisor] of divisors) {
    assert.ok(index >= 1 && index <= 13);
    assert.equal(divisor, 1);
  }
  const pointers = fake.byName('vertexAttribPointer').map((c) => c.args);
  assert.equal(pointers.length, 13);
  for (let i = 0; i < V_ATTRS.length; i += 1) {
    assert.deepEqual(pointers[i], [V_ATTRS[i].location, 4, GL.FLOAT, false, V_STRIDE, V_ATTRS[i].offset]);
  }
  assert.equal(fake.byName('createBuffer').length, 1);
  assert.deepEqual(renderer.getInstanceBufferState(), { allocated: true, capacity: 8, bytes: 8 * V_STRIDE });
  assert.equal(renderer.state.instanceBufferAllocated, true);
  assert.equal(renderer.state.instanceBufferCapacity, 8);
  assert.equal(renderer.state.instanceBufferBytes, 8 * V_STRIDE);

  fake.clear();
  assert.deepEqual(renderer.ensureInstanceBuffer(8), alloc);
  assert.equal(fake.byName('bufferData').length, 0, 'same capacity is a no-op');
  assert.equal(fake.byName('createBuffer').length, 0, 'instance buffer object is reused');

  fake.clear();
  const grown = renderer.ensureInstanceBuffer(16);
  assert.deepEqual(grown, { capacity: 16, bytes: 16 * V_STRIDE });
  assert.deepEqual(fake.byName('bufferData')[0].args, [GL.ARRAY_BUFFER, 16 * V_STRIDE, GL.DYNAMIC_DRAW]);
  assert.equal(fake.byName('createBuffer').length, 0);
  assert.equal(fake.byName('vertexAttribPointer').length, 13, 'growth rewires all 13 instance attribute pointers (offsets reset)');
  assert.equal(renderer.getGlLedger().created.buffers, 2, 'quad VBO + instance VBO');

  for (const bad of [0, -1, NaN, 'x', null, undefined]) {
    expectRendererError(() => renderer.ensureInstanceBuffer(bad), CODES.INVALID_CAPACITY);
  }
  renderer.dispose();
});

test('M442 renderFrame emits exact GL sequence, dirty-range 5-arg bufferSubData, scissor/dpr math, draw counts and M431 timing measurement', () => {
  const { fill, ring, gradient, glyph } = fourModeInstances();
  const fill2 = packFillInstance({ rect: [20, 160, 60, 24], radii: 2, color: [0.9, 0.1, 0.2, 1] });
  const slots = [fill, ring, gradient, glyph, fill2];
  const plan = makePlan({
    slots,
    segments: [
      { firstInstance: 0, count: 3, scissorRect: null, scissorId: 0, poolSlots: [0, 1, 2] },
      { firstInstance: 3, count: 2, scissorRect: [10, 20, 100, 50], scissorId: 7, poolSlots: [3, 4] },
    ],
    ranges: [
      { byteOffset: 0, byteLength: 3 * V_STRIDE },
      { byteOffset: 3 * V_STRIDE, byteLength: 2 * V_STRIDE },
    ],
  });
  const clock = sequenceClock([10, 12.5, 20]);
  const { fake, renderer } = createRendererWithPlan(plan, { cssWidth: 390, cssHeight: 844, dpr: 2, clock });

  renderer.ensureInstanceBuffer(8);
  fake.clear();
  const summary = renderer.renderFrame('first-frame');

  const expectedNames = [
    'viewport', 'disable', 'disable', 'disable', 'enable', 'blendFuncSeparate', 'colorMask', 'clearColor', 'clear',
    'useProgram', 'activeTexture', 'bindTexture', 'activeTexture', 'bindTexture',
    'bindBuffer', 'bufferSubData', 'bufferSubData',
    'bindVertexArray', 'disable', 'bindBuffer', 'drawArraysInstanced',
    'enable', 'scissor', 'bindBuffer', ...Array(13).fill('vertexAttribPointer'), 'drawArraysInstanced',
    'disable', 'bindVertexArray', 'activeTexture',
  ];
  assert.deepEqual(fake.calls.map((c) => c.name), expectedNames, 'frame GL call sequence must match the mountIR draw order');

  const viewportCall = fake.byName('viewport')[0];
  assert.deepEqual(viewportCall.args, [0, 0, 780, 1688]);
  assert.deepEqual(fake.byName('disable').map((c) => c.args[0]).slice(0, 3), [GL.DEPTH_TEST, GL.CULL_FACE, GL.STENCIL_TEST]);
  assert.deepEqual(fake.byName('enable').map((c) => c.args[0]), [GL.BLEND, GL.SCISSOR_TEST]);
  assert.deepEqual(fake.byName('blendFuncSeparate')[0].args, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.deepEqual(fake.byName('colorMask')[0].args, [true, true, true, true]);
  assert.deepEqual(fake.byName('clearColor')[0].args, [...DEFAULT_CLEAR_COLOR]);
  assert.deepEqual(fake.byName('clear').map((c) => c.args[0]), [GL.COLOR_BUFFER_BIT]);
  assert.equal(fake.byName('useProgram').length, 1);
  assert.deepEqual(fake.byName('activeTexture').map((c) => c.args[0]), [GL.TEXTURE0, GL.TEXTURE1, GL.TEXTURE0]);
  assert.equal(fake.byName('scissor').length, 1);
  assert.deepEqual(fake.byName('scissor')[0].args, [20, Math.round((844 - 20 - 50) * 2), 200, 100]);
  assert.deepEqual(fake.byName('disable').map((c) => c.args[0]), [GL.DEPTH_TEST, GL.CULL_FACE, GL.STENCIL_TEST, GL.SCISSOR_TEST, GL.SCISSOR_TEST]);

  // Dirty upload ranges: 5-arg bufferSubData over a Uint8Array view of slotF32.
  const subCalls = fake.byName('bufferSubData');
  assert.equal(subCalls.length, 2);
  const slotBytes = new Uint8Array(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, plan.pool.slotF32.byteLength);
  assert.deepEqual(subCalls.map((c) => c.args[1]), [0, 3 * V_STRIDE]);
  for (const call of subCalls) {
    const [target, dstOffset, data, srcOffset, length] = call.args;
    assert.equal(target, GL.ARRAY_BUFFER);
    assert.ok(data instanceof Uint8Array);
    assert.equal(data.buffer, slotBytes.buffer);
    assert.equal(data.byteOffset, slotBytes.byteOffset);
    assert.equal(srcOffset, dstOffset);
    assert.deepEqual(Array.from(data.subarray(srcOffset, srcOffset + length)), Array.from(slotBytes.subarray(dstOffset, dstOffset + length)));
  }
  assert.deepEqual(subCalls.map((c) => c.args[4]), [3 * V_STRIDE, 2 * V_STRIDE]);

  // Draw calls: one drawArraysInstanced per segment; second segment rewires 13 instance attributes for firstInstance=3.
  const draws = fake.byName('drawArraysInstanced');
  assert.deepEqual(draws.map((c) => c.args), [
    [GL.TRIANGLE_STRIP, 0, 4, 3],
    [GL.TRIANGLE_STRIP, 0, 4, 2],
  ]);
  const framePointers = fake.byName('vertexAttribPointer');
  assert.equal(framePointers.length, 13);
  for (let i = 0; i < V_ATTRS.length; i += 1) {
    assert.deepEqual(framePointers[i].args, [V_ATTRS[i].location, 4, GL.FLOAT, false, V_STRIDE, 3 * V_STRIDE + V_ATTRS[i].offset]);
  }
  assert.deepEqual(clock.calls, [10, 12.5, 20], 'measured frame reads the injected clock exactly three times');

  assert.equal(summary.reason, 'first-frame');
  assert.equal(summary.frameSeq, 1);
  assert.equal(summary.backend, 'webgl2-instanced');
  assert.equal(summary.frameMs, 10);
  assert.equal(summary.uploadMs, 2.5);
  assert.equal(summary.drawMs, 7.5);
  assert.equal(summary.frameMsStatus, 'measured');
  assert.equal(summary.clockSource, 'injected');
  assert.equal(summary.clockError, null);
  assert.equal(summary.gpuMs, null);
  assert.equal(summary.drawCallsTotal, 2);
  assert.deepEqual(summary.draws, { drawArrays: 0, drawArraysInstanced: 2, drawElements: 0, drawElementsInstanced: 0 });
  assert.equal(summary.instancesDrawn, 5);
  assert.equal(summary.drawSegments, 2);
  assert.equal(summary.useProgram, 1);
  assert.equal(summary.programSwitches, 1);
  assert.equal(summary.bindFramebuffer, 0);
  assert.equal(summary.bufferSubDataCalls, 2);
  assert.equal(summary.bufferSubDataBytes, 5 * V_STRIDE);
  assert.deepEqual(summary.bufferSubDataRanges, [
    { byteOffset: 0, byteLength: 3 * V_STRIDE },
    { byteOffset: 3 * V_STRIDE, byteLength: 2 * V_STRIDE },
  ]);
  assert.equal(summary.bufferDataCalls, 0);
  assert.equal(summary.bufferDataBytes, 0);
  assert.equal(summary.scissorCalls, 1);
  assert.equal(summary.clearCalls, 1);
  assert.equal(summary.readPixelsCalls, 0);
  assert.equal(summary.finishCalls, 0);
  assert.equal(summary.texImage2DCalls, 0);
  assert.equal(summary.texSubImage2DCalls, 0);
  assert.deepEqual(summary.primModeCounts, { 0: 2, 1: 1, 2: 1, 5: 1 });
  assert.deepEqual(summary.unsupportedPrimModes, {});
  assert.deepEqual(summary.degradedFeatures, []);
  assert.equal(fake.byName('bindFramebuffer').length, 0);
  assert.equal(fake.byName('readPixels').length, 0);

  // State + M431-compatible measurement snapshot.
  assert.equal(renderer.state.framesSubmitted, 1);
  assert.equal(renderer.state.rejectedFrames, 0);
  assert.equal(renderer.state.lastFrame, summary);
  assert.equal(renderer.state.firstFrame, summary);
  assert.equal(renderer.state.frameHistory.length, 1);
  assert.equal(renderer.state.frameMs, 10);
  assert.equal(renderer.state.frameMsStatus, 'measured');
  assert.equal(renderer.state.totalDrawCalls, 2);
  assert.equal(renderer.state.totalInstancesDrawn, 5);
  assert.equal(renderer.state.lastDrawCallsTotal, 2);
  assert.equal(renderer.state.lastInstancesDrawn, 5);
  assert.equal(renderer.state.lastDrawSegments, 2);
  assert.deepEqual(renderer.state.lastPrimModeCounts, { 0: 2, 1: 1, 2: 1, 5: 1 });
  const measurement = renderer.getFrameMeasurement();
  assert.equal(measurement.schemaVersion, 'audit-wx-mount-renderer/1');
  assert.equal(measurement.backend, 'webgl2-instanced');
  assert.equal(measurement.frameSeq, 1);
  assert.equal(measurement.framesSubmitted, 1);
  assert.equal(measurement.frameMs, 10);
  assert.equal(measurement.frameMsStatus, 'measured');
  assert.equal(measurement.measured, true);
  assert.equal(measurement.clockSource, 'injected');
  assert.equal(measurement.clockError, null);
  assert.equal(measurement.drawMs, 7.5);
  assert.equal(measurement.uploadMs, 2.5);
  assert.equal(measurement.gpuMs, null);
  assert.equal(measurement.drawCallsTotal, 2);
  assert.equal(measurement.instancesDrawn, 5);
  assert.equal(measurement.drawSegments, 2);
  assert.deepEqual(measurement.primModeCounts, { 0: 2, 1: 1, 2: 1, 5: 1 });
  assert.equal(measurement.rendererCaps.backend, 'webgl2-instanced');
  assert.equal(measurement.rendererCaps.dpr, 2);

  // Second renderer with no dirty ranges on its first frame: no bufferSubData; offsets oscillate so
  // both segments rewire 13 instance attributes; second frame timing/state accumulate.
  const { fill: f2a, ring: r2a, gradient: g2a, glyph: gl2a } = fourModeInstances();
  const fill2b = packFillInstance({ rect: [20, 160, 60, 24], radii: 2, color: [0.9, 0.1, 0.2, 1] });
  const plan2 = makePlan({
    slots: [f2a, r2a, g2a, gl2a, fill2b],
    segments: [
      { firstInstance: 0, count: 3, scissorRect: null, scissorId: 0, poolSlots: [0, 1, 2] },
      { firstInstance: 3, count: 2, scissorRect: [10, 20, 100, 50], scissorId: 7, poolSlots: [3, 4] },
    ],
    ranges: null,
  });
  const clockB = sequenceClock([30, 30.5, 31.5, 30, 30.5, 31.5]);
  const ctxB = createRendererWithPlan(plan2, { cssWidth: 390, cssHeight: 844, dpr: 2, clock: clockB });
  ctxB.renderer.ensureInstanceBuffer(8);
  plan2.pendingRanges = [{ byteOffset: 0, byteLength: 5 * V_STRIDE }];
  ctxB.fake.clear();
  const summary1 = ctxB.renderer.renderFrame('frame-1');
  assert.equal(summary1.bufferSubDataCalls, 1);
  ctxB.fake.clear();
  const summary2 = ctxB.renderer.renderFrame('frame-2');
  assert.equal(ctxB.fake.byName('bufferSubData').length, 0, 'clean frame issues no bufferSubData');
  assert.equal(ctxB.fake.byName('vertexAttribPointer').length, 26, 'alternating firstInstance rewires attributes per segment');
  assert.equal(summary2.bufferSubDataCalls, 0);
  assert.equal(summary2.bufferSubDataBytes, 0);
  assert.deepEqual(summary2.bufferSubDataRanges, []);
  assert.equal(summary2.drawCallsTotal, 2);
  assert.equal(summary2.instancesDrawn, 5);
  assert.equal(summary2.frameSeq, 2);
  assert.equal(summary2.frameMs, 1.5);
  assert.equal(summary2.uploadMs, 0.5);
  assert.equal(summary2.drawMs, 1);
  assert.equal(ctxB.renderer.state.framesSubmitted, 2);
  assert.equal(ctxB.renderer.state.firstFrame, summary1);
  assert.equal(ctxB.renderer.state.lastFrame, summary2);
  assert.equal(ctxB.renderer.state.frameHistory.length, 2);
  assert.equal(ctxB.renderer.state.totalDrawCalls, 4);
  assert.equal(ctxB.renderer.state.totalInstancesDrawn, 10);
  assert.deepEqual(clockB.calls, [30, 30.5, 31.5, 30, 30.5, 31.5]);
  ctxB.renderer.dispose();
  renderer.dispose();
});

test('M442 placeholder plan (0 segments) renders without an instance buffer; missing buffer/overflow/malformed upload ranges fail before any GL call', () => {
  const placeholder = {
    enginePlaceholder: true,
    pool: { capacity: 0, slotCount: 0, slotF32: null },
    flushUploads() { return []; },
    getDrawSegments() { return []; },
  };
  const ctx = createRendererWithPlan(placeholder, { clock: sequenceClock([0, 0.25, 1]) });
  ctx.fake.clear();
  const placeholderSummary = ctx.renderer.renderFrame('boot-placeholder');
  assert.equal(placeholderSummary.drawCallsTotal, 0);
  assert.equal(placeholderSummary.drawSegments, 0);
  assert.equal(placeholderSummary.instancesDrawn, 0);
  assert.equal(placeholderSummary.bufferSubDataCalls, 0);
  assert.equal(placeholderSummary.clearCalls, 1);
  assert.equal(placeholderSummary.frameMs, 1);
  assert.equal(placeholderSummary.frameMsStatus, 'measured');
  assert.equal(ctx.fake.byName('drawArraysInstanced').length, 0);
  assert.equal(ctx.renderer.state.instanceBufferAllocated, false);
  ctx.renderer.dispose();

  const { fill } = fourModeInstances();
  const segments = [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }];
  const single = makePlan({ slots: [fill], segments, ranges: [{ byteOffset: 0, byteLength: V_STRIDE }] });

  // No instance buffer: rejected before flushUploads and before any GL call.
  const noBuf = createRendererWithPlan(single);
  noBuf.fake.clear();
  const noBufErr = expectRendererError(() => noBuf.renderer.renderFrame('no-buffer'), CODES.INSTANCE_BUFFER_MISSING);
  assert.equal(noBufErr.field, 'instanceBuffer');
  assert.equal(noBuf.fake.calls.length, 0, 'missing instance buffer must reject before any GL call');
  assert.equal(single.flushCalls, 0, 'missing instance buffer must reject before flushUploads consumes dirty state');
  assert.equal(noBuf.renderer.state.rejectedFrames, 1);
  assert.equal(noBuf.renderer.state.framesSubmitted, 0);
  assert.equal(noBuf.renderer.state.lastRejected.code, CODES.INSTANCE_BUFFER_MISSING);
  assert.equal(noBuf.renderer.getFrameMeasurement().measured, false);
  assert.equal(noBuf.renderer.getFrameMeasurement().frameMs, null);
  noBuf.renderer.dispose();

  // Overflow: 1 instance planned, capacity 0-like allocation of 1 vs plan with 2 instances.
  const twoSlots = makePlan({
    slots: [fill, fill],
    segments: [{ firstInstance: 0, count: 2, scissorRect: null, poolSlots: [0, 1] }],
    ranges: [{ byteOffset: 0, byteLength: 2 * V_STRIDE }],
  });
  const overflow = createRendererWithPlan(twoSlots);
  overflow.renderer.ensureInstanceBuffer(1);
  overflow.fake.clear();
  const overflowErr = expectRendererError(() => overflow.renderer.renderFrame('overflow'), CODES.INSTANCE_BUFFER_OVERFLOW);
  assert.equal(overflowErr.details.capacity, 1);
  assert.equal(overflowErr.details.count, 2);
  assert.equal(overflow.fake.calls.length, 0);
  assert.equal(twoSlots.flushCalls, 0);
  overflow.renderer.dispose();

  // Malformed upload ranges.
  const badRangePlan = makePlan({
    slots: [fill],
    segments,
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE + 8 }],
  });
  const badRange = createRendererWithPlan(badRangePlan);
  badRange.renderer.ensureInstanceBuffer(4);
  badRange.fake.clear();
  expectRendererError(() => badRange.renderer.renderFrame('bad-range'), CODES.INVALID_UPLOAD_RANGE);
  assert.equal(badRange.fake.calls.length, 0);
  assert.equal(badRange.renderer.state.rejectedFrames, 1);
  badRange.renderer.dispose();

  const invalidRangeShapePlan = makePlan({ slots: [fill], segments, ranges: [{ byteOffset: 0.5, byteLength: 4 }] });
  const badShape = createRendererWithPlan(invalidRangeShapePlan);
  badShape.renderer.ensureInstanceBuffer(4);
  badShape.fake.clear();
  expectRendererError(() => badShape.renderer.renderFrame('bad-shape'), CODES.INVALID_UPLOAD_RANGE);
  assert.equal(badShape.fake.calls.length, 0);
  badShape.renderer.dispose();

  // Upload range beyond GPU buffer capacity (within slotF32 bytes).
  const bigSlots = makePlan({
    slots: new Array(10).fill(fill),
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: 5 * V_STRIDE }],
  });
  const gpuSmall = createRendererWithPlan(bigSlots);
  gpuSmall.renderer.ensureInstanceBuffer(4);
  gpuSmall.fake.clear();
  expectRendererError(() => gpuSmall.renderer.renderFrame('gpu-overflow'), CODES.INSTANCE_BUFFER_OVERFLOW);
  assert.equal(gpuSmall.fake.calls.length, 0);
  gpuSmall.renderer.dispose();

  // flushUploads throwing / returning non-array.
  const throwingPlan = {
    pool: { slotCount: 0, slotF32: null },
    getDrawSegments: () => [],
    flushUploads() { throw new Error('flush boom'); },
  };
  const throwCtx = createRendererWithPlan(throwingPlan);
  throwCtx.fake.clear();
  const flushErr = expectRendererError(() => throwCtx.renderer.renderFrame('flush-throw'), CODES.INVALID_DRAW_PLAN);
  assert.match(flushErr.message, /flush boom/);
  assert.equal(throwCtx.fake.calls.length, 0);
  throwCtx.renderer.dispose();

  const nonArrayPlan = {
    pool: { slotCount: 0, slotF32: null },
    getDrawSegments: () => [],
    flushUploads: () => ({ nope: true }),
  };
  const nonArrayCtx = createRendererWithPlan(nonArrayPlan);
  nonArrayCtx.fake.clear();
  expectRendererError(() => nonArrayCtx.renderer.renderFrame('flush-non-array'), CODES.INVALID_DRAW_PLAN);
  assert.equal(nonArrayCtx.fake.calls.length, 0);
  nonArrayCtx.renderer.dispose();

  // GL call throwing mid-frame surfaces GL_FRAME_FAILED and does not submit a frame.
  const glFail = createRendererWithPlan(makePlan({ slots: [fill], segments, ranges: [{ byteOffset: 0, byteLength: V_STRIDE }] }), {
    glConfig: { throwOn: ['drawArraysInstanced'] },
  });
  glFail.renderer.ensureInstanceBuffer(4);
  glFail.fake.clear();
  const glErr = expectRendererError(() => glFail.renderer.renderFrame('gl-throw'), CODES.GL_FRAME_FAILED);
  assert.match(glErr.message, /drawArraysInstanced failed/);
  assert.equal(glFail.renderer.state.framesSubmitted, 0);
  assert.equal(glFail.renderer.state.rejectedFrames, 1);
  assert.equal(glFail.renderer.state.lastRejected.code, CODES.GL_FRAME_FAILED);
  glFail.renderer.dispose();
});

test('M442 unsupported primModes (3/4/other) fail closed before any GL call or flushUploads, with structured error and cumulative counters', () => {
  assert.equal(PRIM_MODE.DASH_RING, 3);
  assert.equal(PRIM_MODE.SHADOW_TEXTURE, 4);
  assert.equal(PRIM_MODE_GLYPH, 5);
  const { fill, gradient } = fourModeInstances();
  const dash = instanceWithPrimMode(3, { subFlags: 5 });
  const shadow = instanceWithPrimMode(4);
  const bogus = instanceWithPrimMode(7);
  const plan = makePlan({
    slots: [fill, dash, shadow, bogus, gradient],
    segments: [{ firstInstance: 0, count: 5, scissorRect: null, poolSlots: [0, 1, 2, 3, 4] }],
    ranges: [{ byteOffset: 0, byteLength: 5 * V_STRIDE }],
  });
  const inspection = inspectWxDrawPlan(plan);
  assert.equal(inspection.ok, false);
  assert.equal(inspection.code, CODES.UNSUPPORTED_PRIM_MODE);
  assert.equal(inspection.segmentCount, 1);
  assert.equal(inspection.instanceCount, 5);
  assert.deepEqual(inspection.primModeCounts, { 0: 1, 1: 0, 2: 1, 5: 0 });
  assert.deepEqual(inspection.unsupportedPrimModes, { 3: 1, 4: 1, 7: 1 });
  assert.equal(inspection.firstUnsupported.primMode, 3);
  assert.equal(inspection.firstUnsupported.rawPrimModeWord, 3 + 5 * 256);
  assert.equal(inspection.firstUnsupported.segmentIndex, 0);
  assert.equal(inspection.firstUnsupported.instanceIndex, 1);
  assert.equal(inspection.firstUnsupported.poolSlot, 1);
  assert.deepEqual(inspection.details.supportedPrimModes, [0, 1, 2, 5]);
  assert.deepEqual(inspection.details.unsupportedPrimModes, { 3: 1, 4: 1, 7: 1 });

  const { fake, renderer } = createRendererWithPlan(plan);
  renderer.ensureInstanceBuffer(8);
  fake.clear();
  const error = expectRendererError(() => renderer.renderFrame('reject-unsupported'), CODES.UNSUPPORTED_PRIM_MODE);
  assert.equal(error.primMode, 3);
  assert.equal(error.segmentIndex, 0);
  assert.equal(error.instanceIndex, 1);
  assert.equal(error.poolSlot, 1);
  assert.deepEqual(error.supportedPrimModes, [0, 1, 2, 5]);
  assert.deepEqual(error.details.unsupportedPrimModes, { 3: 1, 4: 1, 7: 1 });
  assert.deepEqual(error.details.primModeCounts, { 0: 1, 1: 0, 2: 1, 5: 0 });
  assert.match(error.message, /unsupported primMode 3 at segment 0 instance 1 \(poolSlot 1\)/);
  assert.equal(fake.calls.length, 0, 'unsupported primMode must fail closed with zero GL calls');
  assert.equal(plan.flushCalls, 0, 'unsupported primMode must fail closed before flushUploads consumes dirty state');

  assert.equal(renderer.state.framesSubmitted, 0);
  assert.equal(renderer.state.rejectedFrames, 1);
  assert.deepEqual(renderer.state.unsupportedPrimModes, { 3: 1, 4: 1, 7: 1 });
  assert.deepEqual(renderer.state.lastUnsupported, {
    reason: 'reject-unsupported',
    primMode: 3,
    rawPrimModeWord: 3 + 5 * 256,
    segmentIndex: 0,
    instanceIndex: 1,
    poolSlot: 1,
    unsupportedPrimModes: { 3: 1, 4: 1, 7: 1 },
    primModeCounts: { 0: 1, 1: 0, 2: 1, 5: 0 },
  });
  assert.equal(renderer.state.lastRejected.reason, 'reject-unsupported');
  assert.equal(renderer.state.lastRejected.code, CODES.UNSUPPORTED_PRIM_MODE);
  assert.equal(renderer.getFrameMeasurement().measured, false);
  assert.equal(renderer.getFrameMeasurement().frameMs, null);
  assert.equal(renderer.getFrameMeasurement().frameMsStatus, 'not-measured');

  // Repeated rejection accumulates lifetime counters and still issues no GL calls.
  expectRendererError(() => renderer.renderFrame('reject-again'), CODES.UNSUPPORTED_PRIM_MODE);
  assert.equal(renderer.state.rejectedFrames, 2);
  assert.deepEqual(renderer.state.unsupportedPrimModes, { 3: 2, 4: 2, 7: 2 });
  assert.equal(fake.calls.length, 0);
  assert.equal(plan.flushCalls, 0);

  // Swapping in a supported plan recovers; lifetime rejection counters stay recorded.
  const hostPlan = makePlan({ slots: [fill], segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }], ranges: [] });
  const fake2 = createFakeGl2();
  const canvas2 = createInjectableCanvas(fake2.gl);
  const host2 = { drawPlan: plan };
  const recoverRenderer = createWxMountRenderer({
    canvas: canvas2,
    gl: fake2.gl,
    drawPlanHost: host2,
    cssWidth: 100,
    cssHeight: 100,
    clock: sequenceClock([1, 2, 3, 4, 5, 6]),
  });
  recoverRenderer.ensureInstanceBuffer(8);
  fake2.clear();
  expectRendererError(() => recoverRenderer.renderFrame('reject'), CODES.UNSUPPORTED_PRIM_MODE);
  assert.equal(fake2.calls.length, 0);
  host2.drawPlan = hostPlan;
  fake2.clear();
  const recovered = recoverRenderer.renderFrame('recover');
  assert.equal(recovered.drawCallsTotal, 1);
  assert.equal(recovered.instancesDrawn, 1);
  assert.equal(recoverRenderer.state.framesSubmitted, 1);
  assert.equal(recoverRenderer.state.rejectedFrames, 1);
  assert.deepEqual(recoverRenderer.state.unsupportedPrimModes, { 3: 1, 4: 1, 7: 1 });
  assert.equal(recoverRenderer.state.lastUnsupported.reason, 'reject');
  recoverRenderer.dispose();
});

test('M442 non-finite primMode, out-of-range gradient paramRow and non-finite glyph index fail closed with counters', () => {
  // Non-finite primMode word.
  const badPrim = packFillInstance({ rect: [0, 0, 10, 10], radii: 0, color: [1, 1, 1, 1] });
  badPrim[V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3] = NaN;
  const planNaN = makePlan({
    slots: [badPrim],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });
  const ctxNaN = createRendererWithPlan(planNaN);
  ctxNaN.renderer.ensureInstanceBuffer(4);
  ctxNaN.fake.clear();
  const nanErr = expectRendererError(() => ctxNaN.renderer.renderFrame('nan-prim'), CODES.INVALID_PRIM_MODE_VALUE);
  assert.equal(nanErr.details.poolSlot, 0);
  assert.equal(nanErr.details.instanceIndex, 0);
  assert.equal(ctxNaN.fake.calls.length, 0);
  assert.equal(planNaN.flushCalls, 0);
  assert.equal(ctxNaN.renderer.state.invalidPrimModeValues, 1);
  assert.equal(ctxNaN.renderer.state.rejectedFrames, 1);
  assert.equal(ctxNaN.renderer.state.lastRejected.code, CODES.INVALID_PRIM_MODE_VALUE);
  ctxNaN.renderer.dispose();

  // Gradient paramRow outside [0, 32) or non-integer.
  for (const [row, label] of [[32, 'row 32'], [40, 'row 40'], [-1, 'row -1'], [1.5, 'row 1.5']]) {
    const grad = instanceWithPrimMode(PRIM_MODE.GRADIENT, { paramRow: row });
    const plan = makePlan({
      slots: [grad],
      segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
      ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
    });
    const ctx = createRendererWithPlan(plan);
    ctx.renderer.ensureInstanceBuffer(4);
    ctx.fake.clear();
    const err = expectRendererError(() => ctx.renderer.renderFrame(`grad-${label}`), CODES.INVALID_GRADIENT_PARAM_ROW);
    assert.equal(err.details.paramRow, row);
    assert.equal(err.details.maxRows, 32);
    assert.equal(ctx.fake.calls.length, 0, `gradient ${label} must fail before any GL call`);
    assert.equal(ctx.renderer.state.invalidGradientRows, 1);
    ctx.renderer.dispose();
  }

  // Valid gradient rows at the edges still render.
  for (const row of [0, 31]) {
    const grad = instanceWithPrimMode(PRIM_MODE.GRADIENT, { paramRow: row });
    const plan = makePlan({
      slots: [grad],
      segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
      ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
    });
    const ctx = createRendererWithPlan(plan);
    ctx.renderer.ensureInstanceBuffer(4);
    ctx.fake.clear();
    const summary = ctx.renderer.renderFrame(`grad-row-${row}`);
    assert.equal(summary.drawCallsTotal, 1);
    assert.deepEqual(summary.primModeCounts, { 0: 0, 1: 0, 2: 1, 5: 0 });
    ctx.renderer.dispose();
  }

  // Non-finite glyph index fails closed; -1 is the shader's discard sentinel and stays drawable.
  const badGlyph = instanceWithPrimMode(PRIM_MODE_GLYPH, { glyphIndex: NaN });
  const planGlyph = makePlan({
    slots: [badGlyph],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });
  const ctxGlyph = createRendererWithPlan(planGlyph);
  ctxGlyph.renderer.ensureInstanceBuffer(4);
  ctxGlyph.fake.clear();
  expectRendererError(() => ctxGlyph.renderer.renderFrame('nan-glyph'), CODES.INVALID_GLYPH_INDEX);
  assert.equal(ctxGlyph.fake.calls.length, 0);
  assert.equal(ctxGlyph.renderer.state.invalidGlyphIndices, 1);
  ctxGlyph.renderer.dispose();

  const discardGlyph = instanceWithPrimMode(PRIM_MODE_GLYPH, { glyphIndex: -1 });
  const planDiscard = makePlan({
    slots: [discardGlyph],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });
  const ctxDiscard = createRendererWithPlan(planDiscard);
  ctxDiscard.renderer.ensureInstanceBuffer(4);
  ctxDiscard.fake.clear();
  const discardSummary = ctxDiscard.renderer.renderFrame('discard-glyph');
  assert.equal(discardSummary.instancesDrawn, 1);
  assert.deepEqual(discardSummary.primModeCounts, { 0: 0, 1: 0, 2: 0, 5: 1 });
  ctxDiscard.renderer.dispose();
});

test('M442 timing: injected clocks round4, fail-closed null frameMs for non-finite/throwing/non-monotonic clocks, default performance clock measured', () => {
  const { fill } = fourModeInstances();
  const makeGradPlan = () => makePlan({
    slots: [fill],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });

  // Rounding: frameMs=4.00004, uploadMs=1.23456, drawMs=2.76548.
  const roundCtx = createRendererWithPlan(makeGradPlan(), { clock: sequenceClock([0, 1.23456, 4.00004]) });
  roundCtx.renderer.ensureInstanceBuffer(4);
  roundCtx.fake.clear();
  const rounded = roundCtx.renderer.renderFrame('rounded');
  assert.equal(rounded.frameMs, 4);
  assert.equal(rounded.uploadMs, 1.2346);
  assert.equal(rounded.drawMs, 2.7655);
  assert.equal(rounded.frameMsStatus, 'measured');
  assert.equal(roundCtx.renderer.getFrameMeasurement().measured, true);
  roundCtx.renderer.dispose();

  // Constant injected clock: real readings, zero deltas are measured values.
  const zeroCtx = createRendererWithPlan(makeGradPlan(), { clock: () => 5 });
  zeroCtx.renderer.ensureInstanceBuffer(4);
  zeroCtx.fake.clear();
  const zeroSummary = zeroCtx.renderer.renderFrame('zero-delta');
  assert.equal(zeroSummary.frameMs, 0);
  assert.equal(zeroSummary.uploadMs, 0);
  assert.equal(zeroSummary.drawMs, 0);
  assert.equal(zeroSummary.frameMsStatus, 'measured');
  assert.equal(zeroCtx.renderer.getFrameMeasurement().measured, true);
  zeroCtx.renderer.dispose();

  // Object clock { now() } is accepted.
  let tick = 100;
  const objClock = { now: () => { tick += 2; return tick; } };
  const objCtx = createRendererWithPlan(makeGradPlan(), { clock: objClock });
  objCtx.renderer.ensureInstanceBuffer(4);
  objCtx.fake.clear();
  const objSummary = objCtx.renderer.renderFrame('object-clock');
  assert.equal(objSummary.frameMs, 4);
  assert.equal(objSummary.frameMsStatus, 'measured');
  assert.equal(objSummary.clockSource, 'injected');
  objCtx.renderer.dispose();

  // Fail-closed clock cases: frame draws, timing stays null/not-measured (never 0).
  const cases = [
    ['non-finite', () => NaN, /non-finite/],
    ['throwing', () => { throw new Error('clock boom'); }, /clock boom/],
    ['non-monotonic', sequenceClock([10, 9, 8]), /non-monotonic/],
    ['negative', sequenceClock([-1, 2, 3]), /negative/],
    ['exhausted', sequenceClock([1]), /exhausted/],
  ];
  for (const [label, clockFn, pattern] of cases) {
    const ctx = createRendererWithPlan(makeGradPlan(), { clock: clockFn });
    ctx.renderer.ensureInstanceBuffer(4);
    ctx.fake.clear();
    const summary = ctx.renderer.renderFrame(`clock-${label}`);
    assert.equal(summary.frameMs, null, `${label}: frameMs must stay null`);
    assert.equal(summary.uploadMs, null);
    assert.equal(summary.drawMs, null);
    assert.equal(summary.frameMsStatus, 'not-measured');
    assert.equal(summary.clockSource, 'injected');
    assert.match(summary.clockError, pattern);
    assert.equal(summary.drawCallsTotal, 1, `${label}: rendering still submits the frame`);
    assert.equal(summary.instancesDrawn, 1);
    const measurement = ctx.renderer.getFrameMeasurement();
    assert.equal(measurement.measured, false);
    assert.equal(measurement.frameMs, null);
    assert.equal(measurement.frameMsStatus, 'not-measured');
    assert.match(measurement.clockError, pattern);
    assert.equal(ctx.renderer.state.frameMs, null);
    assert.equal(ctx.renderer.state.frameMsStatus, 'not-measured');
    ctx.renderer.dispose();
  }

  // Default clock: Node exposes performance.now -> source 'performance' and a real finite reading.
  const defaultCtx = createRendererWithPlan(makeGradPlan(), { clock: undefined });
  defaultCtx.renderer.ensureInstanceBuffer(4);
  defaultCtx.fake.clear();
  const defaultSummary = defaultCtx.renderer.renderFrame('default-clock');
  assert.equal(defaultSummary.clockSource, 'performance');
  assert.equal(defaultSummary.frameMsStatus, 'measured');
  assert.equal(typeof defaultSummary.frameMs, 'number');
  assert.ok(Number.isFinite(defaultSummary.frameMs) && defaultSummary.frameMs >= 0);
  assert.equal(defaultCtx.renderer.state.clockSource, 'performance');
  assert.equal(defaultCtx.renderer.getFrameMeasurement().measured, true);
  defaultCtx.renderer.dispose();
});

test('M442 real MountDrawPlan presets (fill/ring/gradient/progress/text) render one draw per segment through the fake GL', () => {
  const { drawPlan } = buildRealMountPlan();
  const expectedSegments = drawPlan.getDrawSegments();
  const slotCount = drawPlan.pool.slotCount;
  assert.ok(slotCount > 0, 'real plan has instances');
  assert.ok(expectedSegments.length > 0, 'real plan has draw segments');
  const labelComponent = drawPlan.components.find((c) => c.bindings && c.bindings.has('label'));
  const glyphQuadCount = labelComponent.bindings.get('label').quadPoolSlots.length;
  assert.ok(glyphQuadCount >= 2, 'text label produces glyph quads');

  const inspection = inspectWxDrawPlan(drawPlan);
  assert.equal(inspection.ok, true, `real MountDrawPlan must pass wx preflight: ${inspection.message}`);
  assert.equal(inspection.segmentCount, expectedSegments.length);
  assert.equal(inspection.instanceCount, slotCount);
  assert.equal(inspection.primModeCounts[5], glyphQuadCount);
  assert.ok(inspection.primModeCounts[0] >= 1, 'fill instances present');
  assert.ok(inspection.primModeCounts[1] >= 1, 'ring instances present');
  assert.ok(inspection.primModeCounts[2] >= 1, 'gradient instances present');
  assert.deepEqual(inspection.unsupportedPrimModes, {});

  const fake = createFakeGl2();
  const canvas = createInjectableCanvas(fake.gl);
  const clock = sequenceClock([2, 3, 5]);
  const renderer = createWxMountRenderer({
    canvas,
    gl: fake.gl,
    drawPlanHost: { drawPlan },
    cssWidth: 390,
    cssHeight: 844,
    dpr: 2,
    clock,
  });
  renderer.ensureInstanceBuffer(drawPlan.pool.capacity);
  fake.clear();
  const summary = renderer.renderFrame('real-plan-first');

  assert.equal(summary.drawSegments, expectedSegments.length);
  assert.equal(summary.drawCallsTotal, expectedSegments.length, 'one drawArraysInstanced per draw segment');
  assert.equal(summary.draws.drawArraysInstanced, expectedSegments.length);
  assert.equal(summary.instancesDrawn, slotCount);
  assert.deepEqual(summary.primModeCounts, inspection.primModeCounts);
  assert.deepEqual(fake.byName('drawArraysInstanced').map((c) => c.args[3]), expectedSegments.map((s) => s.count));
  for (const call of fake.byName('drawArraysInstanced')) {
    assert.deepEqual(call.args.slice(0, 3), [GL.TRIANGLE_STRIP, 0, 4]);
  }
  const subCalls = fake.byName('bufferSubData');
  assert.equal(subCalls.length, 1, 'first frame uploads the full pool as one merged range');
  assert.equal(subCalls[0].args[1], 0);
  assert.equal(subCalls[0].args[3], 0);
  assert.equal(subCalls[0].args[4], slotCount * V_STRIDE);
  const poolBytes = new Uint8Array(drawPlan.pool.slotF32.buffer, drawPlan.pool.slotF32.byteOffset, slotCount * V_STRIDE);
  assert.deepEqual(Array.from(subCalls[0].args[2].subarray(0, slotCount * V_STRIDE)), Array.from(poolBytes));
  assert.equal(summary.frameMs, 3);
  assert.equal(summary.uploadMs, 1);
  assert.equal(summary.drawMs, 2);
  assert.equal(summary.frameMsStatus, 'measured');
  assert.equal(summary.scissorCalls, expectedSegments.filter((s) => s.scissorRect).length);
  assert.equal(fake.byName('bindFramebuffer').length, 0);
  assert.equal(fake.byName('readPixels').length, 0);

  // Full glyph atlas upload then a clean second frame (no dirty ranges -> no bufferSubData).
  const atlasCanvas = { width: ATLAS_WIDTH, height: ATLAS_BASE_HEIGHT, getContext() { return null; } };
  renderer.uploadGlyphAtlas(atlasCanvas);
  fake.clear();
  const second = renderer.renderFrame('real-plan-second');
  assert.equal(fake.byName('bufferSubData').length, 0);
  assert.equal(second.drawCallsTotal, expectedSegments.length);
  assert.equal(second.instancesDrawn, slotCount);
  assert.equal(second.bufferSubDataCalls, 0);
  assert.equal(renderer.state.framesSubmitted, 2);
  assert.equal(renderer.getFrameMeasurement().frameSeq, 2);
  assert.equal(renderer.getFrameMeasurement().drawCallsTotal, expectedSegments.length);
  renderer.dispose();
});

test('M442 dispose() deletes every ledger object once, is idempotent, and blocks later renderer calls', () => {
  const { fill } = fourModeInstances();
  const plan = makePlan({
    slots: [fill],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });
  const { fake, renderer } = createRendererWithPlan(plan);
  renderer.ensureInstanceBuffer(4);
  renderer.ensureParamTexture();
  renderer.uploadGlyphCell({ width: 32, height: 72, getContext() { return null; } }, 0, 0);
  renderer.renderFrame('before-dispose');
  const before = renderer.getGlLedger();
  assert.deepEqual(before.created, { buffers: 2, textures: 2, vertexArrays: 1, shaders: 2, programs: 1, queries: 0 });
  assert.deepEqual(before.live, before.created);
  assert.equal(before.deleted, 0);
  const allResources = [
    ...fake.resources.shaders, ...fake.resources.programs, ...fake.resources.buffers,
    ...fake.resources.textures, ...fake.resources.vertexArrays,
  ];
  assert.equal(allResources.length, 8);
  fake.clear();

  const result = renderer.dispose();
  assert.deepEqual(result, { alreadyDisposed: false, disposedGl: 8, deleteErrors: [] });
  assert.deepEqual(fake.calls.map((c) => c.name), [
    'deleteVertexArray', 'deleteBuffer', 'deleteBuffer', 'deleteTexture', 'deleteTexture', 'deleteProgram', 'deleteShader', 'deleteShader',
  ]);
  const deletedArgs = fake.calls.map((c) => c.args[0]);
  for (const resource of allResources) {
    assert.equal(resource.deleted, true, `${resource.kind}#${resource.id} must be deleted`);
    assert.equal(deletedArgs.filter((arg) => arg === resource).length, 1, `${resource.kind}#${resource.id} deleted exactly once`);
  }
  const after = renderer.getGlLedger();
  assert.deepEqual(after.created, before.created);
  assert.deepEqual(after.live, { buffers: 0, textures: 0, vertexArrays: 0, shaders: 0, programs: 0, queries: 0 });
  assert.equal(after.deleted, 8);
  assert.equal(renderer.state.disposed, true);
  assert.equal(renderer.state.dispose.calls, 1);
  assert.equal(renderer.state.dispose.disposedGl, 8);

  fake.clear();
  const second = renderer.dispose();
  assert.deepEqual(second, { alreadyDisposed: true, disposedGl: 0, deleteErrors: [] });
  assert.equal(fake.calls.length, 0, 'second dispose issues no GL calls');
  assert.equal(renderer.state.dispose.calls, 1);

  // Post-dispose calls fail closed with RENDERER_DISPOSED.
  for (const [api, fn] of [
    ['renderFrame', () => renderer.renderFrame('after')],
    ['ensureInstanceBuffer', () => renderer.ensureInstanceBuffer(4)],
    ['ensureParamTexture', () => renderer.ensureParamTexture()],
    ['updateParamRows', () => renderer.updateParamRows(new Float32Array(128))],
    ['setViewportAndUniforms', () => renderer.setViewportAndUniforms(10, 10, 1)],
    ['setGlyphAtlasRect', () => renderer.setGlyphAtlasRect(512, 432)],
    ['uploadGlyphAtlas', () => renderer.uploadGlyphAtlas(new Uint8Array(4), { width: 1, height: 1 })],
    ['uploadGlyphCell', () => renderer.uploadGlyphCell({ width: 32, height: 72, getContext() { return null; } }, 0, 0)],
    ['resetFrameStats', () => renderer.resetFrameStats()],
  ]) {
    const error = expectRendererError(fn, CODES.RENDERER_DISPOSED);
    assert.equal(error.field, api);
    assert.match(error.message, new RegExp(`${api}: wx mount renderer is already disposed`));
  }
  assert.equal(fake.calls.length, 0, 'post-dispose calls issue no GL calls');
  assert.equal(typeof renderer.getFrameMeasurement(), 'object');
  assert.deepEqual(renderer.getInstanceBufferState(), { allocated: false, capacity: 0, bytes: 0 });

  // Delete failures are collected, not thrown; remaining objects still get deleted.
  const fakeFail = createFakeGl2({ failDeleteKinds: ['texture'] });
  const canvasFail = createInjectableCanvas(fakeFail.gl);
  const rendererFail = createWxMountRenderer({
    canvas: canvasFail,
    gl: fakeFail.gl,
    drawPlanHost: { drawPlan: makePlan({ slots: [], segments: [] }) },
    cssWidth: 100,
    cssHeight: 100,
    clock: sequenceClock([1, 2, 3]),
  });
  const failResult = rendererFail.dispose();
  assert.equal(failResult.alreadyDisposed, false);
  assert.equal(failResult.disposedGl, 5, '2 textures failed to delete; remaining 5 of 7 objects deleted');
  assert.equal(failResult.deleteErrors.length, 2);
  assert.ok(failResult.deleteErrors.every((entry) => entry.kind === 'textures' && entry.method === 'deleteTexture'));
  assert.deepEqual(rendererFail.getGlLedger().live, { buffers: 0, textures: 0, vertexArrays: 0, shaders: 0, programs: 0, queries: 0 });
  assert.equal(rendererFail.state.dispose.deleteErrors, 2);
  assert.deepEqual(rendererFail.dispose(), { alreadyDisposed: true, disposedGl: 0, deleteErrors: [] });
});

test('M442 init failures clean up every created GL object and surface the right error code', () => {
  const validPlan = makePlan({ slots: [], segments: [] });
  const allDeleted = (fake) => {
    const all = [
      ...fake.resources.shaders, ...fake.resources.programs, ...fake.resources.buffers,
      ...fake.resources.textures, ...fake.resources.vertexArrays, ...fake.resources.queries,
    ];
    return all.every((r) => r.deleted === true);
  };

  // Fragment shader compile failure.
  const fakeCompile = createFakeGl2({ compileFail: { fragment: 'bad fragment' } });
  const canvasCompile = createInjectableCanvas(fakeCompile.gl);
  const compileError = expectRendererError(() => createWxMountRenderer({
    canvas: canvasCompile, gl: fakeCompile.gl, drawPlanHost: { drawPlan: validPlan }, cssWidth: 100, cssHeight: 100,
  }), CODES.SHADER_COMPILE_FAILED);
  assert.match(compileError.message, /bad fragment/);
  assert.equal(compileError.field, 'fragment');
  assert.equal(fakeCompile.byName('deleteShader').length, 2, 'both vertex and fragment shaders deleted after compile failure');
  assert.equal(fakeCompile.byName('deleteProgram').length, 0);
  assert.equal(allDeleted(fakeCompile), true);

  // Program link failure.
  const fakeLink = createFakeGl2({ linkFail: 'link mismatch' });
  const canvasLink = createInjectableCanvas(fakeLink.gl);
  const linkError = expectRendererError(() => createWxMountRenderer({
    canvas: canvasLink, gl: fakeLink.gl, drawPlanHost: { drawPlan: validPlan }, cssWidth: 100, cssHeight: 100,
  }), CODES.PROGRAM_LINK_FAILED);
  assert.match(linkError.message, /link mismatch/);
  assert.equal(fakeLink.byName('deleteProgram').length, 1);
  assert.equal(fakeLink.byName('deleteShader').length, 2);
  assert.equal(allDeleted(fakeLink), true);

  // Missing uniform location after boot resources were created: everything is deleted.
  const fakeUniform = createFakeGl2({ missingUniforms: ['u_atlasRect'] });
  const canvasUniform = createInjectableCanvas(fakeUniform.gl);
  const uniformError = expectRendererError(() => createWxMountRenderer({
    canvas: canvasUniform, gl: fakeUniform.gl, drawPlanHost: { drawPlan: validPlan }, cssWidth: 100, cssHeight: 100,
  }), CODES.UNIFORM_LOCATION_MISSING);
  assert.deepEqual(uniformError.missingUniforms, ['u_atlasRect']);
  assert.equal(fakeUniform.byName('deleteBuffer').length, 1);
  assert.equal(fakeUniform.byName('deleteVertexArray').length, 1);
  assert.equal(fakeUniform.byName('deleteTexture').length, 2);
  assert.equal(fakeUniform.byName('deleteProgram').length, 1);
  assert.equal(fakeUniform.byName('deleteShader').length, 2);
  assert.equal(allDeleted(fakeUniform), true);
  assert.equal(fakeUniform.resources.shaders.length + fakeUniform.resources.buffers.length + fakeUniform.resources.textures.length + fakeUniform.resources.vertexArrays.length + fakeUniform.resources.programs.length, 7);

  // Invalid glyphCanvas after textures were created.
  const fakeGlyph = createFakeGl2();
  const canvasGlyph = createInjectableCanvas(fakeGlyph.gl);
  expectRendererError(() => createWxMountRenderer({
    canvas: canvasGlyph, gl: fakeGlyph.gl, drawPlanHost: { drawPlan: validPlan }, cssWidth: 100, cssHeight: 100, glyphCanvas: { width: 512, height: 432 },
  }), CODES.INVALID_GLYPH_SOURCE);
  assert.equal(allDeleted(fakeGlyph), true);
  assert.equal(fakeGlyph.byName('deleteBuffer').length, 1);
  assert.equal(fakeGlyph.byName('deleteTexture').length, 2);
});

test('M442 timer query extension: gpuMs only via real query results, finish accounting, unavailable query dropped without hanging', () => {
  const { fill } = fourModeInstances();
  const makePlanWith = () => makePlan({
    slots: [fill],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });

  const timerExtensions = () => ({ EXT_disjoint_timer_query_webgl2: { ...TIMER_EXT_CONSTANTS } });

  // Available query: syncGpu=true -> finish + query result in ms.
  const ctx = createRendererWithPlan(makePlanWith(), {
    glConfig: { extensions: timerExtensions(), queryAvailable: true, queryResult: 2_500_000, disjoint: false },
  });
  assert.equal(ctx.renderer.gpuInfo.gpuTimerQuerySupported, true);
  ctx.renderer.ensureInstanceBuffer(4);
  ctx.fake.clear();
  const summary = ctx.renderer.renderFrame('gpu-frame', { syncGpu: true });
  assert.equal(summary.gpuMs, 2.5);
  assert.equal(summary.finishCalls, 1);
  assert.equal(ctx.fake.byName('finish').length, 1);
  assert.equal(ctx.fake.byName('createQuery').length, 1);
  assert.equal(ctx.fake.byName('beginQuery').length, 1);
  assert.equal(ctx.fake.byName('endQuery').length, 1);
  assert.equal(ctx.fake.byName('deleteQuery').length, 1);
  const queryParams = ctx.fake.byName('getQueryParameter').map((c) => c.args[1]);
  assert.ok(queryParams.includes(GL.QUERY_RESULT_AVAILABLE));
  assert.ok(queryParams.includes(GL.QUERY_RESULT));
  assert.deepEqual(ctx.renderer.getGlLedger().live.queries, 0);
  assert.equal(ctx.renderer.getGlLedger().created.queries, 1);
  assert.equal(ctx.renderer.getGlLedger().deleted >= 1, true);
  assert.equal(ctx.renderer.getFrameMeasurement().gpuMs, 2.5);
  ctx.renderer.dispose();

  // Disjoint GPU timer invalidates the reading; gpuMs stays null.
  const disjointCtx = createRendererWithPlan(makePlanWith(), {
    glConfig: { extensions: timerExtensions(), queryAvailable: true, queryResult: 9_000_000, disjoint: true },
  });
  disjointCtx.renderer.ensureInstanceBuffer(4);
  disjointCtx.fake.clear();
  const disjointSummary = disjointCtx.renderer.renderFrame('disjoint', { syncGpu: true });
  assert.equal(disjointSummary.gpuMs, null);
  assert.equal(disjointSummary.finishCalls, 1);
  disjointCtx.renderer.dispose();

  // Query never available: blocked poll drops the query instead of spinning; gpuMs null.
  const stuckCtx = createRendererWithPlan(makePlanWith(), {
    glConfig: { extensions: timerExtensions(), queryAvailable: false, queryResult: 1 },
  });
  stuckCtx.renderer.ensureInstanceBuffer(4);
  stuckCtx.fake.clear();
  const stuckSummary = stuckCtx.renderer.renderFrame('stuck', { syncGpu: true });
  assert.equal(stuckSummary.gpuMs, null);
  assert.equal(stuckSummary.finishCalls, 1);
  assert.equal(stuckCtx.fake.byName('deleteQuery').length, 1, 'unavailable blocked query is dropped');
  assert.equal(stuckCtx.fake.byName('createQuery').length, 1);
  assert.deepEqual(stuckCtx.renderer.getGlLedger().live.queries, 0);
  stuckCtx.renderer.dispose();

  // No extension: syncGpu still calls finish, never creates queries, gpuMs null.
  const noExtCtx = createRendererWithPlan(makePlanWith());
  noExtCtx.renderer.ensureInstanceBuffer(4);
  noExtCtx.fake.clear();
  const noExtSummary = noExtCtx.renderer.renderFrame('no-ext', { syncGpu: true });
  assert.equal(noExtSummary.gpuMs, null);
  assert.equal(noExtSummary.finishCalls, 1);
  assert.equal(noExtCtx.fake.byName('createQuery').length, 0);
  assert.equal(noExtCtx.fake.byName('finish').length, 1);
  noExtCtx.renderer.dispose();

  // Non-sync frames queue a query; poll resolves it on a later frame; dispose cleans pending queries.
  const pendingCtx = createRendererWithPlan(makePlanWith(), {
    glConfig: { extensions: timerExtensions(), queryAvailable: false, queryResult: 4_000_000 },
  });
  pendingCtx.renderer.ensureInstanceBuffer(4);
  pendingCtx.fake.clear();
  const p1 = pendingCtx.renderer.renderFrame('pending-1');
  assert.equal(p1.gpuMs, null);
  assert.equal(pendingCtx.renderer.getGlLedger().live.queries, 1, 'unsynced frame leaves one pending query');
  const disposeResult = pendingCtx.renderer.dispose();
  assert.equal(pendingCtx.fake.byName('deleteQuery').length, 1, 'dispose deletes pending query');
  assert.equal(disposeResult.disposedGl, 9, '8 boot/mount objects + 1 pending query');
  assert.deepEqual(pendingCtx.renderer.getGlLedger().live, { buffers: 0, textures: 0, vertexArrays: 0, shaders: 0, programs: 0, queries: 0 });
});

test('M442 setViewportAndUniforms updates canvas/style/uniforms/getters and subsequent scissor uses the new dpr and css height', () => {
  const { fill } = fourModeInstances();
  const plan = makePlan({
    slots: [fill],
    segments: [{ firstInstance: 0, count: 1, scissorRect: [10, 20, 100, 50], poolSlots: [0], scissorId: 3 }],
    ranges: [{ byteOffset: 0, byteLength: V_STRIDE }],
  });
  const fake = createFakeGl2();
  const canvas = createInjectableCanvas(fake.gl, { style: true });
  const renderer = createWxMountRenderer({
    canvas,
    gl: fake.gl,
    drawPlanHost: { drawPlan: plan },
    cssWidth: 390,
    cssHeight: 844,
    dpr: 2,
    clock: sequenceClock([1, 2, 3, 4, 5, 6]),
  });
  renderer.ensureInstanceBuffer(4);
  fake.clear();
  const resized = renderer.setViewportAndUniforms(800, 600, 1.5);
  assert.deepEqual(resized, { cssWidth: 800, cssHeight: 600, dpr: 1.5, pixelWidth: 1200, pixelHeight: 900 });
  assert.equal(canvas.style.width, '800px');
  assert.equal(canvas.style.height, '600px');
  assert.equal(canvas.width, 1200);
  assert.equal(canvas.height, 900);
  assert.equal(renderer.cssWidth, 800);
  assert.equal(renderer.cssHeight, 600);
  assert.equal(renderer.dpr, 1.5);
  assert.equal(renderer.getRendererCaps().dpr, 1.5);
  const uniforms = fake.calls.filter((c) => c.name.startsWith('uniform'));
  assert.deepEqual(uniforms.filter((c) => c.args[0] === 'u_canvas').map((c) => c.args[1]), [[800, 600]]);
  assert.deepEqual(uniforms.filter((c) => c.args[0] === 'u_scale').map((c) => c.args[1]), [[1.5]]);

  fake.clear();
  const summary = renderer.renderFrame('after-resize');
  assert.deepEqual(fake.byName('viewport')[0].args, [0, 0, 1200, 900]);
  assert.deepEqual(fake.byName('scissor')[0].args, [15, Math.round((600 - 20 - 50) * 1.5), 150, 75]);
  assert.equal(summary.drawCallsTotal, 1);
  assert.equal(summary.scissorCalls, 1);
  assert.equal(summary.frameMs, 2);
  assert.equal(summary.uploadMs, 1);
  assert.equal(summary.drawMs, 1);

  expectRendererError(() => renderer.setViewportAndUniforms(0, 600, 1), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => renderer.setViewportAndUniforms(800, -1, 1), CODES.INVALID_DIMENSIONS);
  expectRendererError(() => renderer.setViewportAndUniforms(800, 600, 0), CODES.INVALID_DIMENSIONS);
  renderer.dispose();
});

test('M442 inspectWxDrawPlan rejects malformed plans without throwing and accepts the empty placeholder plan', () => {
  const expectInvalid = (plan, fragment) => {
    const result = inspectWxDrawPlan(plan);
    assert.equal(result.ok, false);
    assert.equal(result.code, CODES.INVALID_DRAW_PLAN);
    if (fragment) assert.match(result.message, fragment);
    return result;
  };
  expectInvalid(null, /drawPlan must be an object/);
  expectInvalid(undefined, /drawPlan must be an object/);
  expectInvalid(42, /drawPlan must be an object/);
  expectInvalid({}, /getDrawSegments\(\) and flushUploads\(\)/);
  expectInvalid({ getDrawSegments() { throw new Error('seg fail'); }, flushUploads() { return []; } }, /seg fail/);
  expectInvalid({ getDrawSegments: () => 'nope', flushUploads() { return []; }, pool: {} }, /must return an array/);
  expectInvalid({ getDrawSegments: () => [], flushUploads() { return []; } }, /drawPlan\.pool must be an object/);
  expectInvalid({ getDrawSegments: () => [null], flushUploads() { return []; }, pool: {} }, /segment 0 must be an object/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: -1, count: 1 }], flushUploads() { return []; }, pool: {} }, /firstInstance must be a non-negative integer/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 1.5 }], flushUploads() { return []; }, pool: {} }, /count must be a non-negative integer/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 1, scissorRect: [1, 2, 3] }], flushUploads() { return []; }, pool: {} }, /scissorRect must be/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 1 }], flushUploads() { return []; }, pool: { slotCount: 1, slotF32: null } }, /pool\.slotF32 is unavailable/);
  const slotF32 = new Float32Array(V_FLOATS);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 2, poolSlots: [0, 1] }], flushUploads() { return []; }, pool: { slotCount: 1, slotF32 } }, /poolSlot 1 exceeds pool\.slotCount 1/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 1, poolSlots: [-1] }], flushUploads() { return []; }, pool: { slotCount: 1, slotF32 } }, /poolSlots\[0\] must be a non-negative integer/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 1, poolSlots: [1] }], flushUploads() { return []; }, pool: { slotF32 } }, /exceeds pool\.slotF32 length/);
  expectInvalid({ getDrawSegments: () => [{ firstInstance: 0, count: 1, poolSlots: [0] }], flushUploads() { return []; }, pool: { slotCount: 0, slotF32 } }, /exceeds pool\.slotCount 0/);

  const empty = inspectWxDrawPlan({ pool: { slotCount: 0, slotF32: null }, flushUploads: () => [], getDrawSegments: () => [] });
  assert.equal(empty.ok, true);
  assert.equal(empty.segmentCount, 0);
  assert.equal(empty.instanceCount, 0);
  assert.deepEqual(empty.segments, []);
  assert.deepEqual(empty.primModeCounts, { 0: 0, 1: 0, 2: 0, 5: 0 });
  assert.deepEqual(empty.unsupportedPrimModes, {});
  assert.equal(empty.firstUnsupported, null);
  assert.equal(empty.firstInvalid, null);
});

test('M442 resetFrameStats clears frame/measurement stats without resetting lifetime frame sequence; next frame measures again', () => {
  const { fill } = fourModeInstances();
  const plan = makePlan({
    slots: [fill],
    segments: [{ firstInstance: 0, count: 1, scissorRect: null, poolSlots: [0] }],
    ranges: null,
  });
  const { fake, renderer } = createRendererWithPlan(plan, { clock: sequenceClock([1, 2, 5, 10, 11, 14]) });
  renderer.ensureInstanceBuffer(4);
  fake.clear();
  const first = renderer.renderFrame('before-reset');
  assert.equal(first.frameMs, 4);
  renderer.resetFrameStats();
  assert.equal(renderer.state.framesSubmitted, 1, 'lifetime frame count survives resetFrameStats');
  assert.equal(renderer.state.lastFrame, null);
  assert.equal(renderer.state.firstFrame, null);
  assert.equal(renderer.state.frameHistory.length, 0);
  assert.equal(renderer.state.frameMs, null);
  assert.equal(renderer.state.frameMsStatus, 'not-measured');
  assert.equal(renderer.state.totalDrawCalls, 0);
  assert.equal(renderer.state.totalInstancesDrawn, 0);
  assert.equal(renderer.state.lastDrawCallsTotal, 0);
  assert.deepEqual(renderer.state.lastPrimModeCounts, {});
  const afterReset = renderer.getFrameMeasurement();
  assert.equal(afterReset.measured, false);
  assert.equal(afterReset.frameMs, null);
  assert.equal(afterReset.frameMsStatus, 'not-measured');
  assert.equal(afterReset.drawCallsTotal, 0);
  const second = renderer.renderFrame('after-reset');
  assert.equal(second.frameSeq, 2);
  assert.equal(second.frameMs, 4);
  assert.equal(second.uploadMs, 1);
  assert.equal(second.drawMs, 3);
  assert.equal(second.frameMsStatus, 'measured');
  assert.equal(renderer.state.framesSubmitted, 2);
  assert.equal(renderer.getFrameMeasurement().measured, true);
  assert.equal(renderer.getFrameMeasurement().frameMs, 4);
  renderer.dispose();
});
