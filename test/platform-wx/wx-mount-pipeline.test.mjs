// M454: wx mount pipeline（内核布局 → drawPlan → 渲染器上传/首帧 → withMountTiming 计时）单测
// （L1-static-host-shim 口径，纯 Node，fake canvas/GL2/kernelSession/clock/log；不启动模拟器/
// 浏览器/真机，不占锁，不改 reports JSON）。
// 覆盖：引擎入口导出与 bundle 体积/源扫描；mount 调用顺序（kernel mountTree → createRenderer
// → 上传实例缓冲/参数纹理/参数行/字形图集 → renderFrame → dispose 删除 GL 账本 → kernel 树释放）；
// 真实 MountDrawPlan + OwnRustKernelMountController 伪内核路径产出的 segments/instances/box 统计；
// 注入 clock 的首帧 frameMs 与 withMountTiming 集成（record.frameMs 由 M450 同源 clock 实测，
// 非渲染器自报/伪造）；第二帧经 pipeline.renderFrame 与 facade 清脏；缺 canvas/WebGL2/kernel/
// 条目/clock 非法或日志抛错全部 fail-closed 且清理资源；dispose 幂等；零 node:/零 DOM 依赖。
// M472：bundle 体积断言按 M460 §5 分口径——engine bundle 只对 1.7 MiB 顾问线
// （源 M460 §5.2）断言；4/3.8 MiB 主包预算改以临时目录真实 build-wx 探针包的
// gateActual.mainBytes 校验（package-gate.mjs:20-29），不改包门阈值、不放宽硬门。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { bundleEngine } from '../../tools/wx-build/engine-bundle.mjs';
import * as engineEntry from '../../tools/wx-build/engine-entry.mjs';
import * as mountPipelineModule from '../../src/platform/wx/wx-mount-pipeline.mjs';
import {
  WX_MOUNT_PIPELINE_DEFAULT_CAPACITY,
  WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT,
  WX_MOUNT_PIPELINE_ERROR_CODES,
  WX_MOUNT_PIPELINE_EVIDENCE_LAYER,
  WX_MOUNT_PIPELINE_LOG_PREFIX,
  WX_MOUNT_PIPELINE_SCHEMA_VERSION,
  WxMountPipelineError,
  createWxMountPipeline,
} from '../../src/platform/wx/wx-mount-pipeline.mjs';
import {
  FRAME_MS_STATUS,
  MOUNT_TIMING_LOG_PREFIX,
  RENDERER_STATUS,
  withMountTiming,
} from '../../src/platform/wx/wx-engine-mount-timing.mjs';
import {
  WX_MOUNT_RENDERER_ERROR_CODES,
  WxMountRendererError,
} from '../../src/platform/wx/wx-mount-renderer.mjs';
import { PARAM_TEXELS_PER_ROW } from '../../prototypes/mountir/batch/param-table.mjs';
import { V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { ATLAS_BASE_HEIGHT, ATLAS_WIDTH } from '../../prototypes/mountir/text-atlas.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const PIPELINE_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-mount-pipeline.mjs');
const ENGINE_ENTRY_PATH = path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-entry.mjs');
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';
const PIPELINE_REL = 'src/platform/wx/wx-mount-pipeline.mjs';
const CODES = WX_MOUNT_PIPELINE_ERROR_CODES;
const RENDERER_CODES = WX_MOUNT_RENDERER_ERROR_CODES;
const PIPELINE_EXPORT_NAMES = [
  'WX_MOUNT_PIPELINE_SCHEMA_VERSION',
  'WX_MOUNT_PIPELINE_EVIDENCE_LAYER',
  'WX_MOUNT_PIPELINE_LOG_PREFIX',
  'WX_MOUNT_PIPELINE_DEFAULT_CAPACITY',
  'WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT',
  'WX_MOUNT_PIPELINE_ERROR_CODES',
  'WxMountPipelineError',
  'createWxMountPipeline',
];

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
});

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function parseScriptKinds(code, label) {
  assert.doesNotThrow(() => acornParse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: must parse as ES2018`);
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? token may remain`);
  assert.equal(questionDot, 0, `${label}: no ?. token may remain`);
}

function makeLogSink() {
  const lines = [];
  const log = (line) => { lines.push(String(line)); };
  log.lines = lines;
  return log;
}

function makeSteppingClock(start = 0, step = 1) {
  let current = start;
  const fn = () => {
    const value = current;
    current += step;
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

function expectPipelineError(fn, code, field) {
  const error = captureError(fn);
  assert.ok(error instanceof WxMountPipelineError, `expected WxMountPipelineError(${code}), got ${error && error.stack ? error.stack : error}`);
  assert.equal(error.code, code);
  assert.equal(error.errCode, code);
  if (field !== undefined) assert.equal(error.field, field);
  return error;
}

function createFakeGl2(config = {}) {
  const order = config.order || null;
  const calls = [];
  const resources = { shaders: [], programs: [], buffers: [], textures: [], vertexArrays: [] };
  let nextId = 1;
  const throwOn = new Set(config.throwOn || []);
  const parameters = {
    [GL.VERSION]: 'WebGL 2.0 (fake m454)',
    [GL.SHADING_LANGUAGE_VERSION]: 'WebGL GLSL ES 3.00 (fake m454)',
    [GL.VENDOR]: 'Fake Vendor',
    [GL.RENDERER]: 'Fake Renderer',
    [GL.MAX_TEXTURE_SIZE]: 2048,
    [GL.MAX_VERTEX_ATTRIBS]: 16,
  };
  const log = (name, ...args) => {
    const call = { name, args, orderIndex: order ? order.length : calls.length };
    calls.push(call);
    if (order) order.push(`gl:${name}`);
    if (throwOn.has(name)) throw new Error(`fake GL ${name} failed`);
    return call;
  };
  const make = (kind, bucket) => {
    const object = { id: nextId, kind, deleted: false };
    nextId += 1;
    resources[bucket].push(object);
    return object;
  };
  const markDeleted = (object) => {
    if (object) object.deleted = true;
  };
  const gl = {
    ...GL,
    createShader(type) { log('createShader', type); return make('shader', 'shaders'); },
    shaderSource(shader, source) { log('shaderSource', shader, source); },
    compileShader(shader) { log('compileShader', shader); },
    getShaderParameter() { log('getShaderParameter'); return true; },
    getShaderInfoLog() { log('getShaderInfoLog'); return ''; },
    deleteShader(shader) { log('deleteShader', shader); markDeleted(shader); },
    createProgram() { log('createProgram'); return make('program', 'programs'); },
    attachShader(program, shader) { log('attachShader', program, shader); },
    linkProgram(program) { log('linkProgram', program); },
    getProgramParameter() { log('getProgramParameter'); return true; },
    getProgramInfoLog() { log('getProgramInfoLog'); return ''; },
    deleteProgram(program) { log('deleteProgram', program); markDeleted(program); },
    useProgram(program) { log('useProgram', program); },
    getUniformLocation(program, name) { log('getUniformLocation', program, name); return { id: nextId++, name }; },
    uniform1f() { log('uniform1f'); },
    uniform1i() { log('uniform1i'); },
    uniform2f() { log('uniform2f'); },
    uniform4f() { log('uniform4f'); },
    createBuffer() { log('createBuffer'); return make('buffer', 'buffers'); },
    bindBuffer(target, buffer) { log('bindBuffer', target, buffer); },
    bufferData(target, data, usage) { log('bufferData', target, data, usage); },
    bufferSubData(target, offset, data, srcOffset, length) { log('bufferSubData', target, offset, data, srcOffset, length); },
    deleteBuffer(buffer) { log('deleteBuffer', buffer); markDeleted(buffer); },
    createVertexArray() { log('createVertexArray'); return make('vao', 'vertexArrays'); },
    bindVertexArray(vao) { log('bindVertexArray', vao); },
    deleteVertexArray(vao) { log('deleteVertexArray', vao); markDeleted(vao); },
    enableVertexAttribArray(index) { log('enableVertexAttribArray', index); },
    vertexAttribPointer(index, size, type, normalized, stride, offset) { log('vertexAttribPointer', index, size, type, normalized, stride, offset); },
    vertexAttribDivisor(index, divisor) { log('vertexAttribDivisor', index, divisor); },
    createTexture() { log('createTexture'); return make('texture', 'textures'); },
    activeTexture(unit) { log('activeTexture', unit); },
    bindTexture(target, texture) { log('bindTexture', target, texture); },
    texParameteri(target, pname, param) { log('texParameteri', target, pname, param); },
    pixelStorei(pname, param) { log('pixelStorei', pname, param); },
    texImage2D(...args) { log('texImage2D', ...args); },
    texSubImage2D(...args) { log('texSubImage2D', ...args); },
    deleteTexture(texture) { log('deleteTexture', texture); markDeleted(texture); },
    viewport(x, y, w, h) { log('viewport', x, y, w, h); },
    disable(cap) { log('disable', cap); },
    enable(cap) { log('enable', cap); },
    blendFuncSeparate(sr, dr, sa, da) { log('blendFuncSeparate', sr, dr, sa, da); },
    colorMask(r, g, b, a) { log('colorMask', r, g, b, a); },
    clearColor(r, g, b, a) { log('clearColor', r, g, b, a); },
    clear(mask) { log('clear', mask); },
    scissor(x, y, w, h) { log('scissor', x, y, w, h); },
    drawArraysInstanced(mode, first, count, instances) { log('drawArraysInstanced', mode, first, count, instances); },
    getParameter(pname) {
      log('getParameter', pname);
      return Object.prototype.hasOwnProperty.call(parameters, pname) ? parameters[pname] : null;
    },
    getExtension(name) {
      log('getExtension', name);
      return null;
    },
    finish() { log('finish'); },
  };
  const byName = (name) => calls.filter((c) => c.name === name);
  const firstBy = (predicate) => calls.find(predicate) || null;
  const allResources = () => [
    ...resources.shaders, ...resources.programs, ...resources.buffers, ...resources.textures, ...resources.vertexArrays,
  ];
  const liveCounts = () => ({
    shaders: resources.shaders.filter((r) => !r.deleted).length,
    programs: resources.programs.filter((r) => !r.deleted).length,
    buffers: resources.buffers.filter((r) => !r.deleted).length,
    textures: resources.textures.filter((r) => !r.deleted).length,
    vertexArrays: resources.vertexArrays.filter((r) => !r.deleted).length,
  });
  return { gl, calls, resources, byName, firstBy, allResources, liveCounts };
}

function createInjectableCanvas(gl, order, extra = {}) {
  const contextCalls = [];
  const canvas = {
    width: extra.width === undefined ? 0 : extra.width,
    height: extra.height === undefined ? 0 : extra.height,
    contextCalls,
    getContext(kind, attrs) {
      contextCalls.push([kind, attrs]);
      if (order) order.push('canvas.getContext');
      if (extra.failContext) return null;
      return kind === 'webgl2' ? gl : null;
    },
  };
  return canvas;
}

function parsePx(value) {
  if (typeof value !== 'string') return null;
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value.trim());
  return match ? Number(match[1]) : null;
}

function descriptorToSoa(descriptor) {
  const nodes = Array.isArray(descriptor && descriptor.nodes) ? descriptor.nodes : [];
  const byKey = new Map();
  for (const node of nodes) byKey.set(node.key, node);
  const rects = new Map();
  const visiting = new Set();
  const rectOf = (key) => {
    if (rects.has(key)) return rects.get(key);
    const node = byKey.get(key);
    if (!node || visiting.has(key)) return { x: 0, y: 0, w: 0, h: 0 };
    visiting.add(key);
    const style = node.style || {};
    const hasParent = node.parentKey !== null && node.parentKey !== undefined;
    const parent = hasParent ? rectOf(node.parentKey) : { x: 0, y: 0 };
    const left = parsePx(style.left);
    const top = parsePx(style.top);
    const width = parsePx(style.width);
    const height = parsePx(style.height);
    const rect = {
      x: parent.x + (left === null ? 0 : left),
      y: parent.y + (top === null ? 0 : top),
      w: width === null ? 0 : width,
      h: height === null ? 0 : height,
    };
    visiting.delete(key);
    rects.set(key, rect);
    return rect;
  };
  const count = nodes.length;
  const soa = {
    nodeKeys: nodes.map((node) => node.key),
    x: new Float32Array(count),
    y: new Float32Array(count),
    w: new Float32Array(count),
    h: new Float32Array(count),
    contentX: new Float32Array(count),
    contentY: new Float32Array(count),
    contentW: new Float32Array(count),
    contentH: new Float32Array(count),
    lineCount: new Int32Array(count),
    flags: new Int32Array(count),
  };
  for (let i = 0; i < count; i += 1) {
    const rect = rectOf(nodes[i].key);
    soa.x[i] = rect.x;
    soa.y[i] = rect.y;
    soa.w[i] = rect.w;
    soa.h[i] = rect.h;
    soa.contentX[i] = rect.x;
    soa.contentY[i] = rect.y;
    soa.contentW[i] = rect.w;
    soa.contentH[i] = rect.h;
  }
  return soa;
}

function createFakeKernelSession(options = {}) {
  const calls = [];
  const trees = new Map();
  const order = options.order || null;
  const session = {
    calls,
    trees,
    mountTree(treeKey, descriptor) {
      const nodeCount = Array.isArray(descriptor && descriptor.nodes) ? descriptor.nodes.length : 0;
      calls.push({ method: 'mountTree', treeKey, nodeCount, viewport: descriptor ? descriptor.viewport : null });
      if (order) order.push('kernel.mountTree');
      if (options.throwOnMount) throw new Error(options.throwOnMount);
      const soa = descriptorToSoa(descriptor);
      if (options.status !== undefined && options.status !== 0) {
        return {
          status: options.status,
          boxesSoA: soa,
          boxCount: soa.nodeKeys.length,
          viewport: descriptor.viewport,
          needsFull: true,
          kind: 'full',
          resyncRecovered: false,
        };
      }
      trees.set(treeKey, true);
      return {
        status: 0,
        boxesSoA: soa,
        boxCount: soa.nodeKeys.length,
        viewport: descriptor.viewport,
        needsFull: false,
        kind: 'full',
        resyncRecovered: false,
      };
    },
    hasTree(treeKey) {
      return trees.has(treeKey);
    },
    dispose(treeKey) {
      calls.push({ method: 'dispose', treeKey });
      if (order) order.push('kernel.dispose');
      return trees.delete(treeKey);
    },
  };
  return session;
}

function makePanelBundleSpec() {
  return {
    bundleId: 'm454-wx-pipeline-panel',
    templates: [{
      name: 'panel',
      templateId: 'mountir.m454.panel',
      componentShapeKey: 'm454.panel/v1',
      group: 'panel',
      nodes: [
        { id: 'fillNode', kind: 'rect', box: [10, 20, 80, 40], radii: 6, color: [0.2, 0.4, 0.6, 0.9], opacity: 0.9, group: 'panel' },
        { id: 'ringNode', kind: 'ring', box: [12, 22, 76, 36], radii: 5, insets: 3, color: [0.3, 0.5, 0.7, 1], opacity: 1, group: 'panel' },
        {
          id: 'gradNode',
          kind: 'gradient',
          box: [14, 24, 72, 32],
          radii: 4,
          group: 'panel',
          gradient: {
            angleDeg: 180,
            stops: [
              { color: [0.4, 0.6, 0.8, 1], pos: 0 },
              { color: [0.1, 0.2, 0.3, 1], pos: 1 },
            ],
          },
        },
        {
          id: 'barNode',
          kind: 'progress',
          box: [10, 70, 60, 10],
          radii: 3,
          trackColor: [0.1, 0.12, 0.2, 1],
          fillColor: [0.35, 0.78, 1, 1],
          progress: 0.5,
          opacity: 1,
          group: 'panel',
          slot: { name: 'progress', type: 'progress', initial: 0.5 },
        },
        {
          id: 'labelNode',
          kind: 'text',
          box: [10, 90, 60, 20],
          text: 'A1',
          fontSize: 16,
          charAdvance: 10,
          maxChars: 3,
          align: 'center',
          textColor: [1, 0.9, 0.7, 1],
          opacity: 1,
          group: 'panel',
          slot: { name: 'label', type: 'text', fixedWidth: 60 },
        },
      ],
    }],
  };
}

function makeEntries() {
  return [
    { template: 'panel', key: 'p0', x: 0, y: 0 },
    { template: 'panel', key: 'p1', x: 20, y: 80 },
  ];
}

function createHarness(overrides = {}) {
  const order = [];
  const fake = overrides.fake || createFakeGl2({ order, throwOn: overrides.throwOn || [] });
  const canvas = overrides.canvas || createInjectableCanvas(fake.gl, order, overrides.canvasExtra || {});
  const session = overrides.kernelSession || createFakeKernelSession({ order, ...(overrides.kernelOptions || {}) });
  const clock = overrides.clock === undefined ? makeSteppingClock(0, 1) : overrides.clock;
  const log = overrides.log === undefined ? makeLogSink() : overrides.log;
  const useHost = overrides.useHost === true;
  const pipelineOptions = {
    bundle: overrides.bundle === undefined ? makePanelBundleSpec() : overrides.bundle,
    clock,
    log,
    treeKey: 'm454-tree',
    ...(overrides.pipelineOptions || {}),
  };
  if (useHost) {
    let createCanvasCalls = 0;
    pipelineOptions.host = {
      createCanvas() {
        createCanvasCalls += 1;
        return canvas;
      },
    };
    pipelineOptions.__createCanvasCalls = () => createCanvasCalls;
  } else {
    pipelineOptions.canvas = canvas;
  }
  if (overrides.useKernelExports) {
    delete pipelineOptions.kernelSession;
    pipelineOptions.kernelExports = overrides.kernelExports;
  } else if (!Object.prototype.hasOwnProperty.call(pipelineOptions, 'kernelSession')) {
    pipelineOptions.kernelSession = session;
  }
  const createCanvasCallsGetter = pipelineOptions.__createCanvasCalls;
  delete pipelineOptions.__createCanvasCalls;
  const pipeline = createWxMountPipeline(pipelineOptions);
  return { order, fake, canvas, session, clock, log, pipeline, createCanvasCalls: createCanvasCallsGetter || null };
}

function assertGlCleaned(fake, label) {
  const live = fake.liveCounts();
  assert.deepEqual(live, { shaders: 0, programs: 0, buffers: 0, textures: 0, vertexArrays: 0 }, `${label}: every GL ledger object must be deleted`);
  for (const resource of fake.allResources()) {
    assert.equal(resource.deleted, true, `${label}: resource ${resource.kind}#${resource.id} must be deleted`);
  }
}

test('M454 source guard and pipeline constants: zero node:/DOM globals, reuses mountir kernel/draw-plan, LF source', () => {
  assert.equal(WX_MOUNT_PIPELINE_SCHEMA_VERSION, 'audit-wx-mount-pipeline/1');
  assert.equal(WX_MOUNT_PIPELINE_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(WX_MOUNT_PIPELINE_LOG_PREFIX, '[audit-wx-pipeline]');
  assert.equal(WX_MOUNT_PIPELINE_DEFAULT_CAPACITY, 4096);
  assert.deepEqual({ ...WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT }, { width: 390, height: 844, dpr: 1 });
  assert.ok(Object.isFrozen(WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT));
  assert.equal(CODES.INVALID_CANVAS, 'WX_MOUNT_PIPELINE_INVALID_CANVAS');
  assert.equal(CODES.KERNEL_UNAVAILABLE, 'WX_MOUNT_PIPELINE_KERNEL_UNAVAILABLE');
  assert.equal(CODES.KERNEL_MOUNT_FAILED, 'WX_MOUNT_PIPELINE_KERNEL_MOUNT_FAILED');
  assert.equal(CODES.PIPELINE_DISPOSED, 'WX_MOUNT_PIPELINE_DISPOSED');
  assert.equal(new WxMountPipelineError('x', 'CODE_X').code, 'CODE_X');
  assert.ok(new WxMountPipelineError('x', 'CODE_X') instanceof Error);

  const src = fs.readFileSync(PIPELINE_PATH, 'utf8');
  const codeOnly = stripComments(src);
  assert.equal(sourceHas(codeOnly, /\bfrom\s+['"]node:/), false, 'must not import node: builtins');
  assert.equal(sourceHas(codeOnly, /\bimport\s*\(\s*['"]node:/), false, 'must not dynamic-import node: builtins');
  assert.equal(sourceHas(codeOnly, /\brequire\s*\(/), false, 'must not call require()');
  assert.equal(sourceHas(codeOnly, /\beval\s*\(/), false, 'must not call eval()');
  assert.equal(sourceHas(codeOnly, /\bnew\s+Function\b/), false, 'must not call new Function');
  assert.equal(sourceHas(codeOnly, /\bTextEncoder\b|\bTextDecoder\b/), false, 'must not depend on TextEncoder/TextDecoder');
  assert.equal(sourceHas(codeOnly, /\bWebAssembly\b|\bWXWebAssembly\b/), false, 'pipeline must leave wasm hosts to injected kernel exports');
  assert.equal(sourceHas(codeOnly, /\bdocument\b/), false, 'module code must not reference document');
  assert.equal(sourceHas(codeOnly, /\bwindow\b/), false, 'module code must not reference window');
  assert.equal(sourceHas(codeOnly, /\bperformance\b/), false, 'module code must not read performance directly');
  assert.equal(sourceHas(codeOnly, /\bcreateElement\b/), false, 'module code must not create DOM elements');
  assert.equal(sourceHas(codeOnly, /\brequestAnimationFrame\b/), false, 'module code must not schedule rAF itself');
  for (const rel of [
    './wx-mount-renderer.mjs',
    '../../../prototypes/mountir/draw-plan.mjs',
    '../../../prototypes/mountir/own-kernel-session.mjs',
    '../../../prototypes/mountir/template-compiler.mjs',
    '../../../prototypes/mountir/text-atlas.mjs',
    '../../../prototypes/mountir/batch/param-table.mjs',
    '../../runtime/slots-update.mjs',
  ]) {
    assert.ok(src.includes(rel), `module must reuse shared dependency ${rel}`);
  }
  assert.equal(sourceHas(src, /from\s+['"](?!\.)/), false, 'all imports must stay relative');
  assert.equal(src.includes('\r'), false, 'source must stay LF');
  assert.equal(typeof globalThis.document, 'undefined', 'Node test environment has no document global');
  assert.equal(typeof globalThis.window, 'undefined', 'Node test environment has no window global');
  assert.deepEqual(scanSourceText(src, PIPELINE_REL), [], 'module must satisfy wx source scan');
});

function sourceHas(source, regex) {
  return regex.test(source);
}

test('M454 mount wires kernel layout -> drawPlan -> renderer uploads -> renderFrame -> dispose in exact order', () => {
  const glyphCanvas = { width: ATLAS_WIDTH, height: ATLAS_BASE_HEIGHT, getContext() { return null; } };
  const harness = createHarness({ pipelineOptions: { gameId: 'demo', glyphCanvas } });
  const { order, fake, canvas, session, log, pipeline } = harness;
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof globalThis.window, 'undefined');

  const mounted = pipeline.mount(makeEntries());

  assert.equal(mounted.ok, true);
  assert.equal(mounted.status, 'mounted');
  assert.equal(mounted.schemaVersion, WX_MOUNT_PIPELINE_SCHEMA_VERSION);
  assert.equal(mounted.evidenceLayer, WX_MOUNT_PIPELINE_EVIDENCE_LAYER);
  assert.equal(mounted.renderer, pipeline.renderer, 'mount result must expose the stable withMountTiming-compatible facade');
  assert.equal(mounted.gameId, 'demo');
  assert.equal(mounted.logged, true);

  // 内核先于渲染器：kernel mountTree → 渲染器取 webgl2 → shader/program 创建 → 上传 → draw。
  const iKernel = order.indexOf('kernel.mountTree');
  const iContext = order.indexOf('canvas.getContext');
  const iCreateShader = order.indexOf('gl:createShader');
  const dynamicUpload = fake.firstBy((c) => c.name === 'bufferData' && c.args[2] === GL.DYNAMIC_DRAW);
  const paramTextureUpload = fake.firstBy((c) => c.name === 'texImage2D' && c.args[2] === GL.RGBA32F && c.args[3] === PARAM_TEXELS_PER_ROW && c.args[4] === 32);
  const paramRowsUpload = fake.firstBy((c) => c.name === 'texSubImage2D');
  const glyphUpload = fake.firstBy((c) => c.name === 'texImage2D' && c.args.length === 6);
  const drawCall = fake.firstBy((c) => c.name === 'drawArraysInstanced');
  assert.ok(iKernel >= 0 && iContext > iKernel, 'kernel layout must run before renderer context creation');
  assert.ok(iCreateShader > iContext, 'renderer creates shaders after getContext');
  assert.ok(dynamicUpload && dynamicUpload.orderIndex > iCreateShader, 'instance buffer upload after renderer creation');
  assert.ok(paramTextureUpload && paramTextureUpload.orderIndex > dynamicUpload.orderIndex, 'param texture upload after instance buffer');
  assert.ok(paramRowsUpload && paramRowsUpload.orderIndex > paramTextureUpload.orderIndex, 'param rows upload after param texture');
  assert.ok(glyphUpload && glyphUpload.orderIndex > paramRowsUpload.orderIndex, 'glyph atlas upload after param rows');
  assert.ok(drawCall && drawCall.orderIndex > glyphUpload.orderIndex, 'first renderFrame draw after all uploads');
  const deletesBeforeDraw = fake.calls.filter((c) => c.name.startsWith('delete') && c.orderIndex < drawCall.orderIndex);
  assert.equal(deletesBeforeDraw.length, 0, 'no GL delete may happen before the first frame');

  // 内核调用：一次 mountTree（treeKey 透传）与 viewport。
  assert.equal(session.calls.length, 1);
  assert.equal(session.calls[0].method, 'mountTree');
  assert.equal(session.calls[0].treeKey, 'm454-tree');
  assert.deepEqual({ ...session.calls[0].viewport }, { width: 390, height: 844, dpr: 1 });
  assert.ok(session.calls[0].nodeCount >= 13, 'descriptor must include root + 2 components x (comp + 5 nodes)');
  assert.deepEqual(canvas.contextCalls.map((c) => c[0]), ['webgl2']);

  // stats / drawPlan 结果。
  const stats = mounted.stats;
  assert.equal(stats.ok, true);
  assert.equal(stats.backend, 'webgl2-instanced');
  assert.equal(stats.bundleId, 'm454-wx-pipeline-panel');
  assert.equal(stats.templateCount, 1);
  assert.equal(stats.components, 2);
  assert.equal(stats.capacity, 4096);
  assert.ok(stats.instances > 0, 'kernel draw list must produce pool instances');
  assert.equal(stats.instances, mounted.drawPlan.pool.slotCount);
  assert.ok(stats.boxes >= 13, `expected kernel boxes >= 13, got ${stats.boxes}`);
  assert.ok(stats.drawSegments >= 1);
  assert.equal(stats.segments.length, stats.drawSegments);
  assert.equal(stats.drawSegments, mounted.drawSegments.length);
  assert.equal(stats.renderedSegments, stats.drawSegments);
  assert.equal(stats.drawCallsTotal, stats.drawSegments, 'one drawArraysInstanced per draw segment');
  assert.equal(stats.instancesDrawn, stats.instances);
  assert.ok(stats.primModeCounts[0] > 0, 'fill instances present');
  assert.ok(stats.primModeCounts[1] > 0, 'ring instances present');
  assert.ok(stats.primModeCounts[2] > 0, 'gradient instances present');
  assert.ok(stats.primModeCounts[5] > 0, 'glyph instances present');
  assert.equal(stats.kernel.treeKey, 'm454-tree');
  assert.ok(stats.kernel.mountSegments && typeof stats.kernel.mountSegments.totalMs === 'number');
  assert.deepEqual(stats.upload.instanceBuffer, { capacity: 4096, bytes: 4096 * V_STRIDE });
  assert.deepEqual(stats.upload.paramTexture, { rows: 32, bytes: 32 * PARAM_TEXELS_PER_ROW * 4 * 4 });
  assert.deepEqual(stats.upload.paramRows, { rows: 1, bytes: 128 * 4 });
  assert.deepEqual(stats.upload.glyphAtlas, { uploaded: true, width: ATLAS_WIDTH, height: ATLAS_BASE_HEIGHT, kind: 'canvas' });

  // 计时：3 次 clock 读数（0,1,2）→ frameMs=2，uploadMs=1，drawMs=1。
  assert.equal(stats.frameMs, 2);
  assert.equal(stats.frameMsStatus, FRAME_MS_STATUS.MEASURED);
  assert.equal(stats.uploadMs, 1);
  assert.equal(stats.drawMs, 1);
  assert.equal(stats.clockSource, 'injected');
  const measurement = pipeline.getFrameMeasurement();
  assert.equal(measurement.measured, true);
  assert.equal(measurement.frameMs, 2);
  assert.equal(measurement.frameSeq, 1);
  assert.equal(measurement.drawCallsTotal, stats.drawSegments);
  assert.equal(measurement.rendererCaps.backend, 'webgl2-instanced');

  // GL 实际上传/绘制参数与 stats 一致。
  assert.equal(dynamicUpload.args[1], 4096 * V_STRIDE);
  const subCalls = fake.byName('bufferSubData');
  assert.equal(subCalls.length, 1, 'first frame uploads the full pool as one range');
  assert.deepEqual([subCalls[0].args[0], subCalls[0].args[1], subCalls[0].args[3], subCalls[0].args[4]], [GL.ARRAY_BUFFER, 0, 0, stats.instances * V_STRIDE]);
  assert.equal(subCalls[0].args[2] instanceof Uint8Array, true);
  const drawCalls = fake.byName('drawArraysInstanced');
  assert.equal(drawCalls.length, stats.drawSegments);
  assert.deepEqual(drawCalls.map((c) => c.args[3]).reduce((a, b) => a + b, 0), stats.instances);
  assert.equal(fake.byName('readPixels').length, 0, 'no readPixels in frame path');
  assert.equal(glyphUpload.args[5], glyphCanvas, 'glyph atlas canvas overload receives the injected canvas');
  assert.equal(glyphUpload.args[2], GL.RGBA);
  assert.equal(glyphUpload.args[3], GL.RGBA);
  assert.equal(glyphUpload.args[4], GL.UNSIGNED_BYTE);

  // 日志行与 facade。
  assert.equal(mounted.logLine, `[audit-wx-pipeline] mount game=demo drawSegments=${stats.drawSegments} instances=${stats.instances} components=2 frameMs=2 frameMsStatus=measured backend=webgl2-instanced`);
  assert.deepEqual(log.lines, [mounted.logLine]);
  assert.equal(stats.logLine, mounted.logLine);
  assert.equal(fake.liveCounts().buffers >= 2, true);

  // 第二帧经 pipeline.renderFrame（与 facade 同一路径）：无脏区间、frameSeq 递增。
  const second = pipeline.renderFrame('tick');
  assert.equal(second.frameSeq, 2);
  assert.equal(second.drawCallsTotal, stats.drawSegments);
  assert.equal(second.bufferSubDataCalls, 0, 'second frame has no dirty upload ranges');
  assert.equal(pipeline.state.framesRendered, 2);
  assert.equal(pipeline.getFrameMeasurement().frameSeq, 2);
  assert.equal(fake.byName('bufferSubData').length, 1);
  const orderAfterTick = order.length;
  assert.ok(orderAfterTick > 0);

  // dispose：先 GL 账本 delete，再释放 kernel 树；幂等；之后调用 fail-closed。
  const createdTotal = fake.allResources().length;
  const disposed = pipeline.dispose();
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.rendererDisposed, true);
  assert.equal(disposed.controllerDisposed, true);
  assert.deepEqual(disposed.deleteErrors, []);
  assert.equal(disposed.disposedGl, createdTotal);
  assert.equal(disposed.framesRendered, 2);
  assertGlCleaned(fake, 'after dispose');
  const firstDelete = fake.firstBy((c) => c.name.startsWith('delete'));
  assert.ok(firstDelete && firstDelete.orderIndex > drawCall.orderIndex, 'deletes happen after first frame');
  assert.deepEqual(session.calls.map((c) => c.method), ['mountTree', 'dispose']);
  assert.equal(session.calls[1].treeKey, 'm454-tree');
  const iKernelDispose = order.indexOf('kernel.dispose');
  const lastDelete = fake.calls.filter((c) => c.name.startsWith('delete')).slice(-1)[0];
  assert.ok(iKernelDispose > lastDelete.orderIndex, 'kernel tree disposal happens after GL ledger deletes');
  assert.equal(fake.liveCounts().buffers, 0);

  const again = pipeline.dispose();
  assert.equal(again.alreadyDisposed, true);
  assert.equal(again.disposedGl, 0);
  assert.equal(pipeline.getRenderer(), null);
  assert.equal(pipeline.getGlLedger(), null);
  assert.equal(pipeline.getRendererCaps(), null);
  const renderError = expectPipelineError(() => pipeline.renderFrame('late'), CODES.PIPELINE_DISPOSED, 'renderFrame');
  assert.ok(renderError.message.includes('disposed'));
  expectPipelineError(() => pipeline.mount(makeEntries()), CODES.PIPELINE_DISPOSED, 'mount');
  assert.equal(pipeline.getFrameMeasurement().frameMs, null);
  assert.equal(pipeline.getFrameMeasurement().measured, false);
});

test('M454 host.createCanvas path, glyphAtlas bytes upload and optional log (no logger means silent but stats.logLine present)', () => {
  const atlasBytes = new Uint8Array(4 * 2 * 4).fill(127);
  const harness = createHarness({
    useHost: true,
    log: null,
    pipelineOptions: { glyphAtlas: { bytes: atlasBytes, width: 4, height: 2 }, viewport: { width: 320, height: 640, dpr: 2 } },
  });
  const { fake, canvas, pipeline } = harness;
  assert.equal(harness.createCanvasCalls(), 0, 'host.createCanvas must stay lazy until mount');
  const mounted = pipeline.mount(makeEntries());
  assert.equal(harness.createCanvasCalls(), 1, 'renderer obtains the canvas through host.createCanvas once');
  assert.deepEqual(canvas.contextCalls.map((c) => c[0]), ['webgl2']);
  const attrs = canvas.contextCalls[0][1];
  assert.equal(attrs.alpha, false);
  assert.equal(attrs.depth, false);
  assert.equal(attrs.preserveDrawingBuffer, false);
  assert.equal(canvas.width, 640);
  assert.equal(canvas.height, 1280);

  assert.equal(mounted.logged, false, 'no logger injected => no log emission');
  assert.equal(typeof mounted.logLine, 'string');
  assert.ok(mounted.logLine.startsWith(`${WX_MOUNT_PIPELINE_LOG_PREFIX} mount game=null `));
  assert.ok(mounted.logLine.endsWith('backend=webgl2-instanced'));
  assert.equal(mounted.stats.logged, false);
  assert.equal(mounted.stats.logLine, mounted.logLine);
  assert.deepEqual(mounted.stats.viewport, { width: 320, height: 640, dpr: 2 });
  assert.deepEqual(mounted.stats.upload.glyphAtlas, { uploaded: true, width: 4, height: 2, kind: 'bytes' });

  const glyphBytesCall = fake.firstBy((c) => c.name === 'texImage2D' && c.args.length === 9 && c.args[2] === GL.RGBA && c.args[8] === atlasBytes);
  assert.ok(glyphBytesCall, 'byte atlas must be uploaded via 9-arg texImage2D');
  assert.deepEqual([glyphBytesCall.args[3], glyphBytesCall.args[4]], [4, 2]);
  assert.equal(mounted.frame.scissorCalls >= 0, true);
  assert.equal(typeof mounted.rendererCaps.canvasSource, 'string');
  assert.equal(mounted.rendererCaps.canvasSource, 'host');

  const disposed = pipeline.dispose();
  assert.equal(disposed.rendererDisposed, true);
  assertGlCleaned(fake, 'host path dispose');
});

test('M454 withMountTiming integration: facade renderer yields measured frameMs from the same injected clock (never self-reported)', () => {
  const harness = createHarness({ pipelineOptions: { gameId: 'demo' } });
  const { fake, session, clock, log: pipelineLog, pipeline } = harness;
  const timingLog = makeLogSink();
  let mountResult = null;
  const outcome = withMountTiming({
    gameId: 'demo',
    clock,
    log: timingLog,
    renderer: pipeline.renderer,
    mount(timer) {
      mountResult = pipeline.mount(makeEntries());
      timer.setMetric('boxes', mountResult.stats.boxes);
      return mountResult;
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.error, null);
  assert.equal(outcome.result, mountResult);
  assert.equal(outcome.result.renderer, pipeline.renderer);
  assert.equal(outcome.logged, true);
  assert.deepEqual(timingLog.lines, [outcome.logLine]);
  assert.deepEqual(pipelineLog.lines, [mountResult.logLine]);

  const record = outcome.record;
  assert.equal(record.gameId, 'demo');
  assert.equal(record.clock, 'injected');
  assert.equal(record.renderer, RENDERER_STATUS.WIRED);
  assert.equal(record.frameMsStatus, FRAME_MS_STATUS.MEASURED);
  assert.equal(record.frameMsMeasured, true);
  assert.equal(record.frameMs, 4, 'withMountTiming measures frame:start(5) -> frame:end(9) around facade.renderFrame');
  assert.equal(record.syncMs, 4, 'syncMs covers mount:start(0) -> mount:end(4) incl. the pipeline first frame');
  assert.equal(record.boxes, mountResult.stats.boxes);
  assert.equal(record.fieldStatus.frameMs, 'measured');
  assert.equal(mountResult.stats.frameMs, 2, 'pipeline first frame measured separately (0,1,2)');
  assert.equal(mountResult.stats.frameMsStatus, FRAME_MS_STATUS.MEASURED);
  assert.equal(clock.calls.length, 10, 'clock readings: mount start, first frame x3, mount end, frame start, second frame x3, frame end');
  assert.ok(outcome.logLine.startsWith(`${MOUNT_TIMING_LOG_PREFIX} mount game=demo syncMs=4 frameMs=4 frameMsStatus=measured `));
  assert.ok(!outcome.logLine.includes('frameMs=null'));
  assert.equal(fake.byName('drawArraysInstanced').length, 2 * mountResult.stats.drawSegments, 'pipeline first frame + timing frame');
  assert.equal(pipeline.getFrameMeasurement().frameSeq, 2, 'facade.renderFrame advances the renderer frame sequence');
  assert.equal(pipeline.state.framesRendered, 2);

  const disposed = pipeline.dispose();
  assert.equal(disposed.disposedGl > 0, true);
  assertGlCleaned(fake, 'timing integration dispose');
  assert.deepEqual(session.calls.map((c) => c.method), ['mountTree', 'dispose']);
});

test('M454 create-time validation fails closed with structured codes for missing canvas/kernel/options', () => {
  const base = { canvas: { getContext() { return null; } }, kernelSession: createFakeKernelSession(), bundle: makePanelBundleSpec() };
  expectPipelineError(() => createWxMountPipeline(), CODES.INVALID_OPTIONS, 'options');
  expectPipelineError(() => createWxMountPipeline(null), CODES.INVALID_OPTIONS, 'options');
  expectPipelineError(() => createWxMountPipeline([]), CODES.INVALID_OPTIONS, 'options');
  expectPipelineError(() => createWxMountPipeline({ ...base, unknownKey: 1 }), CODES.INVALID_OPTIONS, 'unknownKey');
  expectPipelineError(() => createWxMountPipeline({ kernelSession: base.kernelSession, bundle: base.bundle }), CODES.INVALID_CANVAS, 'canvas');
  expectPipelineError(() => createWxMountPipeline({ ...base, canvas: {} }), CODES.INVALID_CANVAS, 'canvas');
  expectPipelineError(() => createWxMountPipeline({ ...base, canvas: null, host: {} }), CODES.INVALID_CANVAS, 'host');
  expectPipelineError(() => createWxMountPipeline({ canvas: base.canvas, bundle: base.bundle }), CODES.KERNEL_UNAVAILABLE, 'kernelSession');
  expectPipelineError(() => createWxMountPipeline({ ...base, kernelExports: {} }), CODES.INVALID_OPTIONS, 'kernelSession');
  expectPipelineError(() => createWxMountPipeline({ ...base, kernelSession: 'session' }), CODES.INVALID_KERNEL, 'kernelSession');
  {
    const error = expectPipelineError(() => createWxMountPipeline({ ...base, kernelSession: { mountTree() {} } }), CODES.INVALID_KERNEL, 'kernelSession');
    assert.deepEqual(error.missingMethods, ['hasTree', 'dispose']);
  }
  expectPipelineError(() => createWxMountPipeline({ ...base, kernelSession: undefined, kernelExports: 7 }), CODES.INVALID_KERNEL, 'kernelExports');
  expectPipelineError(() => createWxMountPipeline({ ...base, bundle: undefined }), CODES.INVALID_BUNDLE, 'bundle');
  expectPipelineError(() => createWxMountPipeline({ ...base, bundle: 42 }), CODES.INVALID_BUNDLE, 'bundle');
  expectPipelineError(() => createWxMountPipeline({ ...base, capacity: 0 }), CODES.INVALID_CAPACITY, 'capacity');
  expectPipelineError(() => createWxMountPipeline({ ...base, capacity: 1.5 }), CODES.INVALID_CAPACITY, 'capacity');
  expectPipelineError(() => createWxMountPipeline({ ...base, viewport: { width: 0, height: 100 } }), CODES.INVALID_OPTIONS, 'viewport.width');
  expectPipelineError(() => createWxMountPipeline({ ...base, viewport: { width: 100, height: 100, dpr: -1 } }), CODES.INVALID_OPTIONS, 'viewport.dpr');
  expectPipelineError(() => createWxMountPipeline({ ...base, viewport: { width: 100, height: 100, extra: 1 } }), CODES.INVALID_OPTIONS, 'viewport');
  expectPipelineError(() => createWxMountPipeline({ ...base, clock: 'now' }), CODES.INVALID_CLOCK, 'clock');
  expectPipelineError(() => createWxMountPipeline({ ...base, log: 'sink' }), CODES.INVALID_LOG, 'log');
  expectPipelineError(() => createWxMountPipeline({ ...base, glyphCanvas: {} }), CODES.INVALID_GLYPH_SOURCE, 'glyphCanvas');
  expectPipelineError(() => createWxMountPipeline({ ...base, glyphAtlas: { bytes: new Uint8Array(3), width: 2, height: 2 } }), CODES.INVALID_GLYPH_SOURCE, 'glyphAtlas');
  expectPipelineError(() => createWxMountPipeline({ ...base, glyphAtlas: { bytes: 'nope', width: 2, height: 2 } }), CODES.INVALID_GLYPH_SOURCE, 'glyphAtlas');
  expectPipelineError(() => createWxMountPipeline({ ...base, glyphCanvas: { getContext() {} }, glyphAtlas: { bytes: new Uint8Array(16), width: 2, height: 2 } }), CODES.INVALID_OPTIONS, 'glyphCanvas');
  expectPipelineError(() => createWxMountPipeline({ ...base, clearColor: [1, 2, 3] }), CODES.INVALID_OPTIONS, 'clearColor');
  expectPipelineError(() => createWxMountPipeline({ ...base, antialias: 'yes' }), CODES.INVALID_OPTIONS, 'antialias');
  expectPipelineError(() => createWxMountPipeline({ ...base, preserveDrawingBuffer: 1 }), CODES.INVALID_OPTIONS, 'preserveDrawingBuffer');
  expectPipelineError(() => createWxMountPipeline({ ...base, gameId: 'bad id' }), CODES.INVALID_OPTIONS, 'gameId');
  expectPipelineError(() => createWxMountPipeline({ ...base, treeKey: '' }), CODES.INVALID_OPTIONS, 'treeKey');
  expectPipelineError(() => createWxMountPipeline({ ...base, textProvider: 'tp' }), CODES.INVALID_OPTIONS, 'textProvider');
  expectPipelineError(() => createWxMountPipeline({ ...base, layoutOptions: [] }), CODES.INVALID_OPTIONS, 'layoutOptions');
  expectPipelineError(() => createWxMountPipeline({ ...base, ownsSession: 'yes' }), CODES.INVALID_OPTIONS, 'ownsSession');
  expectPipelineError(() => createWxMountPipeline({ ...base, gl: 'gl' }), CODES.INVALID_OPTIONS, 'gl');

  const pipeline = createWxMountPipeline(base);
  expectPipelineError(() => pipeline.renderFrame('early'), CODES.NOT_MOUNTED, 'renderFrame');
  expectPipelineError(() => pipeline.renderer.renderFrame('early'), CODES.NOT_MOUNTED, 'renderFrame');
  assert.equal(pipeline.getFrameMeasurement().frameMs, null);
  assert.equal(pipeline.getFrameMeasurement().measured, false);
  assert.equal(pipeline.getFrameMeasurement().frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
  assert.equal(pipeline.getRenderer(), null);
  assert.equal(pipeline.getStats(), null);
  expectPipelineError(() => pipeline.mount('entries'), CODES.INVALID_ENTRIES, 'entries');
  expectPipelineError(() => pipeline.mount([null]), CODES.INVALID_ENTRIES, 'entries');
  expectPipelineError(() => pipeline.mount([{ template: 'missing', key: 'x' }]), CODES.INVALID_ENTRIES, 'template');
  expectPipelineError(() => pipeline.mount([], 'opts'), CODES.INVALID_OPTIONS, 'options');
  expectPipelineError(() => pipeline.mount([], { extra: true }), CODES.INVALID_OPTIONS, 'extra');
});

test('M454 kernel failures, invalid exports and mount-time errors fail closed before any renderer/GL allocation', () => {
  {
    const harness = createHarness({ kernelOptions: { throwOnMount: 'fake kernel mountTree boom' } });
    const error = expectPipelineError(() => harness.pipeline.mount(makeEntries()), CODES.KERNEL_MOUNT_FAILED, 'kernelSession');
    assert.equal(error.stage, 'kernel-mount');
    assert.ok(error.cause.includes('fake kernel mountTree boom'));
    assert.equal(harness.canvas.contextCalls.length, 0, 'renderer must not be created after kernel failure');
    assert.equal(harness.fake.calls.length, 0, 'no GL calls after kernel failure');
    assert.equal(harness.pipeline.state.mounted, false);
    assert.equal(harness.pipeline.state.lastError.code, CODES.KERNEL_MOUNT_FAILED);
    assert.equal(harness.pipeline.state.lastError.message.includes('fake kernel mountTree boom'), true);
    assert.deepEqual(harness.session.calls.map((c) => c.method), ['mountTree']);
  }
  {
    const harness = createHarness({ kernelOptions: { status: 2 } });
    const error = expectPipelineError(() => harness.pipeline.mount(makeEntries()), CODES.KERNEL_MOUNT_FAILED, 'kernelSession');
    assert.equal(error.stage, 'kernel-mount');
    assert.equal(error.status, 2);
    assert.equal(harness.canvas.contextCalls.length, 0);
    assert.equal(harness.fake.calls.length, 0);
    assert.equal(harness.pipeline.state.mounted, false);
  }
  {
    const harness = createHarness({ useKernelExports: true, kernelExports: { notARealExport: true } });
    const error = expectPipelineError(() => harness.pipeline.mount(makeEntries()), CODES.KERNEL_UNAVAILABLE, 'kernelSession');
    assert.equal(error.stage, 'kernel-setup');
    assert.ok(error.cause.length > 0);
    assert.equal(harness.canvas.contextCalls.length, 0);
    assert.equal(harness.fake.calls.length, 0);
  }
  {
    const harness = createHarness({ bundle: { bundleId: 'broken', templates: [{ name: 'panel' }] } });
    const error = captureError(() => harness.pipeline.mount(makeEntries()));
    assert.ok(error instanceof WxMountPipelineError, `expected pipeline error for broken bundle, got ${error && error.stack ? error.stack : error}`);
    assert.ok([CODES.INVALID_BUNDLE, CODES.INVALID_ENTRIES].includes(error.code), `unexpected code ${error.code}`);
    assert.equal(harness.canvas.contextCalls.length, 0);
    assert.equal(harness.fake.calls.length, 0);
  }
});

test('M454 WebGL2 unavailable fails closed, disposes the kernel tree and never leaks renderer resources', () => {
  const harness = createHarness({ canvasExtra: { failContext: true } });
  const error = captureError(() => harness.pipeline.mount(makeEntries()));
  assert.ok(error instanceof WxMountRendererError, `expected WxMountRendererError, got ${error && error.stack ? error.stack : error}`);
  assert.equal(error.code, RENDERER_CODES.WEBGL2_CONTEXT_UNAVAILABLE);
  assert.equal(harness.canvas.contextCalls.length, 1);
  assert.deepEqual(harness.canvas.contextCalls.map((c) => c[0]), ['webgl2']);
  assert.equal(harness.fake.calls.length, 0, 'no GL resource may be created without a context');
  assert.deepEqual(harness.session.calls.map((c) => c.method), ['mountTree', 'dispose'], 'kernel tree must be disposed on renderer failure');
  assert.equal(harness.session.calls[1].treeKey, 'm454-tree');
  assert.equal(harness.pipeline.state.mounted, false);
  assert.equal(harness.pipeline.state.lastError.code, RENDERER_CODES.WEBGL2_CONTEXT_UNAVAILABLE);
  assert.equal(harness.pipeline.getRenderer(), null);
  assert.equal(harness.pipeline.getGlLedger(), null);
  const disposed = harness.pipeline.dispose();
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.rendererDisposed, false, 'failed mount already cleaned up');
  assert.equal(disposed.controllerDisposed, false);
  assert.equal(harness.pipeline.dispose().alreadyDisposed, true);
  expectPipelineError(() => harness.pipeline.mount(makeEntries()), CODES.PIPELINE_DISPOSED, 'mount');
});

test('M454 GL failure during first renderFrame disposes renderer ledger + kernel tree and rethrows the renderer error', () => {
  const harness = createHarness({ throwOn: ['drawArraysInstanced'] });
  const error = captureError(() => harness.pipeline.mount(makeEntries()));
  assert.ok(error instanceof WxMountRendererError, `expected WxMountRendererError, got ${error && error.stack ? error.stack : error}`);
  assert.equal(error.code, RENDERER_CODES.GL_FRAME_FAILED);
  assert.ok(error.message.includes('drawArraysInstanced failed'));
  assert.equal(harness.canvas.contextCalls.length, 1);
  assert.ok(harness.fake.allResources().length > 0, 'renderer created GL resources before the frame failure');
  assertGlCleaned(harness.fake, 'GL frame failure cleanup');
  assert.deepEqual(harness.session.calls.map((c) => c.method), ['mountTree', 'dispose']);
  assert.equal(harness.pipeline.state.mounted, false);
  assert.equal(harness.pipeline.state.lastError.code, RENDERER_CODES.GL_FRAME_FAILED);
  assert.equal(harness.pipeline.getRenderer(), null);
  assert.equal(harness.pipeline.getFrameMeasurement().measured, false);
  const disposed = harness.pipeline.dispose();
  assert.equal(disposed.rendererDisposed, false);
  assert.equal(disposed.disposedGl, 0);
  assert.equal(harness.pipeline.dispose().alreadyDisposed, true);
});

test('M454 logger failure cleans up mounted resources (fail-closed) and allows a clean retry after the failure', () => {
  let shouldThrow = true;
  const lines = [];
  const log = (line) => {
    if (shouldThrow) throw new Error('sink exploded');
    lines.push(String(line));
  };
  const harness = createHarness({ log });
  const error = expectPipelineError(() => harness.pipeline.mount(makeEntries()), CODES.LOG_FAILED, 'log');
  assert.ok(error.cause.includes('sink exploded'));
  assertGlCleaned(harness.fake, 'logger failure cleanup');
  assert.deepEqual(harness.session.calls.map((c) => c.method), ['mountTree', 'dispose']);
  assert.equal(harness.pipeline.state.mounted, false);
  assert.equal(harness.pipeline.state.lastError.code, CODES.LOG_FAILED);
  assert.equal(harness.pipeline.getRenderer(), null);

  // 失败清理后 state 未 disposed：同一 pipeline 可再次 mount，资源重新创建并可正常 dispose。
  shouldThrow = false;
  const retried = harness.pipeline.mount(makeEntries());
  assert.equal(retried.ok, true);
  assert.equal(retried.logged, true);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], retried.logLine);
  assert.equal(harness.pipeline.state.mounted, true);
  const disposed = harness.pipeline.dispose();
  assert.equal(disposed.rendererDisposed, true);
  assert.equal(disposed.controllerDisposed, true);
  assertGlCleaned(harness.fake, 'retry dispose');
  assert.deepEqual(harness.session.calls.map((c) => c.method), ['mountTree', 'dispose', 'mountTree', 'dispose']);
});

test('M454 double mount fails closed; clock failures keep frameMs null/not-measured (never fabricated 0)', () => {
  {
    const harness = createHarness();
    const mounted = harness.pipeline.mount(makeEntries());
    assert.equal(mounted.ok, true);
    const error = expectPipelineError(() => harness.pipeline.mount(makeEntries()), CODES.ALREADY_MOUNTED, 'mount');
    assert.ok(error.message.includes('already mounted'));
    harness.pipeline.dispose();
  }
  {
    const harness = createHarness({ clock: () => Number.NaN });
    const mounted = harness.pipeline.mount(makeEntries());
    assert.equal(mounted.ok, true);
    assert.equal(mounted.stats.frameMs, null);
    assert.equal(mounted.stats.frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
    assert.equal(mounted.stats.uploadMs, null);
    assert.equal(mounted.stats.drawMs, null);
    assert.ok(typeof mounted.stats.frameMeasurement.clockError === 'string');
    assert.equal(mounted.frameMeasurement.measured, false);
    assert.equal(mounted.frameMeasurement.frameMs, null);
    assert.ok(mounted.logLine.includes(' frameMs=null frameMsStatus=not-measured '));
    assert.equal(mounted.logLine.includes('frameMs=0'), false, 'null frameMs must never be printed as 0');
    const live = mounted.frame.frameMs;
    assert.equal(live, null);
    harness.pipeline.dispose();
  }
  {
    const harness = createHarness({ clock: () => { throw new Error('clock dead'); } });
    const mounted = harness.pipeline.mount(makeEntries());
    assert.equal(mounted.stats.frameMs, null);
    assert.equal(mounted.stats.frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
    assert.ok(String(mounted.frameMeasurement.clockError).includes('clock dead'));
    assert.equal(mounted.frameMeasurement.measured, false);
    harness.pipeline.dispose();
  }
  {
    // 注入 clock 对象形式 { now() } 同样可用并实测 frameMs。
    let current = 10;
    const clockObject = { now() { const value = current; current += 0.5; return value; } };
    const harness = createHarness({ clock: clockObject });
    const mounted = harness.pipeline.mount(makeEntries());
    assert.equal(mounted.stats.frameMs, 1);
    assert.equal(mounted.stats.frameMsStatus, FRAME_MS_STATUS.MEASURED);
    assert.equal(mounted.stats.uploadMs, 0.5);
    assert.equal(mounted.stats.drawMs, 0.5);
    harness.pipeline.dispose();
  }
});

test('M1491 engine-entry AIR1 cutover: pipeline API is no longer re-exported; real bundle stays ES2018/scan-clean and under the 4 MiB subpackage budget', () => {
  // Blueprint §6.5 retired export surface: the legacy mount pipeline module
  // still exists on disk (deleted later in Phase E PR-G) and its own tests
  // above import it directly, but engine-entry.mjs must not re-export it.
  for (const name of PIPELINE_EXPORT_NAMES) {
    assert.equal(Object.prototype.hasOwnProperty.call(engineEntry, name), false, `engine-entry must not re-export legacy ${name}`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(engineEntry, 'mountPipeline'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(engineEntry, 'createWxMountPipeline'), false);
  for (const name of ['createWxAirBoot', 'createWxEntry', 'createWxAirHost', 'createWxFontShaper', 'bootWxAuditEngine']) {
    assert.equal(typeof engineEntry[name], 'function', `engine-entry must export AIR1 ${name}`);
  }

  const entrySrc = fs.readFileSync(ENGINE_ENTRY_PATH, 'utf8');
  assert.equal(entrySrc.includes('wx-mount-pipeline.mjs'), false, 'engine-entry must not import the legacy pipeline module');
  assert.equal(entrySrc.includes('export * as mountPipeline'), false);
  assert.equal(/\bfrom\s+['"]node:/.test(entrySrc), false, 'engine-entry must stay zero node: imports');
  assert.deepEqual(scanSourceText(entrySrc, 'tools/wx-build/engine-entry.mjs'), [], 'engine-entry must satisfy wx source scan');

  const bundle = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
  const modulePaths = bundle.modules.map((m) => m.path);
  for (const rel of [
    'src/platform/wx/wx-air-boot.mjs',
    'src/platform/wx/wx-entry.mjs',
    'src/platform/wx/wx-air-host.mjs',
    'src/platform/wx/wx-air-font.mjs',
    'src/air-assembly/assembly.mjs',
  ]) {
    assert.ok(modulePaths.includes(rel), `real engine bundle closure must include ${rel}`);
  }
  for (const rel of [
    PIPELINE_REL,
    'src/platform/wx/wx-mount-renderer.mjs',
    'src/platform/wx/wx-engine-mount-timing.mjs',
    'prototypes/mountir/draw-plan.mjs',
    'prototypes/mountir/own-kernel-session.mjs',
    'prototypes/mountir/template-compiler.mjs',
    'src/runtime/slots-update.mjs',
  ]) {
    assert.equal(modulePaths.includes(rel), false, `real engine bundle closure must not include legacy ${rel}`);
  }
  // Phase E M1491: the bundle is the audit-engine subpackage root game.js, so
  // its budget is the 4 MiB subpackage hard limit (package-gate DEFAULT_LIMITS
  // unchanged) while main stays launcher-only.
  assert.ok(
    bundle.bytes < 4 * 1024 * 1024,
    `engine bundle ${bundle.bytes} B must stay under the 4 MiB subpackage hard limit`,
  );
  parseScriptKinds(bundle.code, 'real engine bundle');
  assert.deepEqual(scanSourceText(bundle.code, 'audit-engine/game.js'), [], 'real engine bundle must satisfy wx-ir-audit source rules');

  const sandbox = { module: { exports: {} }, exports: {} };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(bundle.code, ctx, { filename: 'audit-engine/game.js' });
  const ex = sandbox.module.exports;
  for (const name of PIPELINE_EXPORT_NAMES) {
    assert.equal(Object.prototype.hasOwnProperty.call(ex, name), false, `bundle must not export legacy ${name}`);
  }
  assert.equal(typeof ex.createWxAirBoot, 'function');
  assert.equal(typeof ex.createWxEntry, 'function');
  assert.equal(typeof ex.bootWxAuditEngine, 'function');
  assert.equal(ex.WX_AIR_BOOT_SCHEMA_VERSION, 'audit-wx-air-boot/1');
});
