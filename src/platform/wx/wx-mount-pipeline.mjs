// audit wx 挂载管道（M454；纯 JS，零 node: 导入，零 document/window 全局依赖）。
//
// 证据层级声明：L1-static-host-shim——本模块只在注入 canvas/host/GL/kernelSession/clock/log
// 的纯 Node（L1-mock）环境验证「内核布局 → drawPlan → 渲染器上传 → 首帧 → 计时/释放」调用
// 顺序与 fail-closed 契约；L1 通过不等于微信开发者工具模拟器（L3）或真机 JSVM（L4）结论
// （docs/07 §8.2）。未在模拟器/浏览器/真机实跑。
//
// 最小挂载链路（对齐 M439 wx-renderer-plan §3.1 / §3.2 与 M454）：
//   1. normalizeBundle → createRuntime → MountDrawPlan（capacity 默认 4096，不预分配 GL）。
//   2. 注入 kernelSession（或 kernelExports → createAuditKernelSessionSync）经
//      OwnRustKernelMountController.createSync / mount 产出内核布局（mountTree）与
//      applyKernelDrawList 后的实例池 / drawSegments。
//   3. createWxMountRenderer（canvas/host + 可选 gl/dpr/clock）→ ensureInstanceBuffer /
//      ensureParamTexture / updateParamRows / 可选 uploadGlyphAtlas（glyphCanvas 或
//      glyphAtlas 字节表）→ renderFrame('cold-mount-sync-first-frame')。
//   4. 返回与 M431/M450 withMountTiming 兼容的 renderer 门面（稳定对象，暴露 renderFrame，
//      mount 前调用 fail-closed）与 stats；frameMs 只来自 M442 渲染器用注入 clock 的实测
//      读数，不可读/非有限/回退时保持 null + frameMsStatus='not-measured'，绝不用 0 冒充。
//   5. dispose() 幂等：先 renderer.dispose()（GL 账本逐项 delete）再 controller.dispose()
//      （释放 kernel 树；注入的 kernelSession 默认不被销毁，只有 kernelExports 自建会话才
//      由 controller 拥有）；任何 mount 阶段失败都清理已创建资源并抛出结构化错误。
// - 缺 canvas/host、缺 kernelSession/kernelExports、WebGL2 不可用、内核 mountTree 抛错/
//   返回非 OK 状态、drawPlan/renderer 失败全部 fail-closed；不触碰 DOM/window/performance
//   全局（时钟由注入 clock 或渲染器自带回退决定）。
// - 不建 FBO / 不做 backdrop / 不 readPixels / 不调度 rAF（沿用 M442 渲染器边界）。

import {
  FRAME_MS_STATUS as RENDERER_FRAME_MS_STATUS,
  WX_MOUNT_RENDERER_BACKEND,
  WX_MOUNT_RENDERER_SCHEMA_VERSION,
  createWxMountRenderer,
  WxMountRendererError,
} from './wx-mount-renderer.mjs';
import { PARAM_TEXELS_PER_ROW } from '../../../prototypes/mountir/batch/param-table.mjs';
import { MountDrawPlan } from '../../../prototypes/mountir/draw-plan.mjs';
import { createFallbackGlyphMetrics } from '../../../prototypes/mountir/text-atlas.mjs';
import { normalizeBundle } from '../../../prototypes/mountir/template-compiler.mjs';
import { OwnRustKernelMountController } from '../../../prototypes/mountir/own-kernel-session.mjs';
import { createRuntime } from '../../runtime/slots-update.mjs';

export const WX_MOUNT_PIPELINE_SCHEMA_VERSION = 'audit-wx-mount-pipeline/1';
export const WX_MOUNT_PIPELINE_EVIDENCE_LAYER = 'L1-static-host-shim';
export const WX_MOUNT_PIPELINE_LOG_PREFIX = '[audit-wx-pipeline]';
export const WX_MOUNT_PIPELINE_DEFAULT_CAPACITY = 4096;
export const WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT = Object.freeze({ width: 390, height: 844, dpr: 1 });

export const WX_MOUNT_PIPELINE_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_MOUNT_PIPELINE_INVALID_OPTIONS',
  INVALID_BUNDLE: 'WX_MOUNT_PIPELINE_INVALID_BUNDLE',
  INVALID_ENTRIES: 'WX_MOUNT_PIPELINE_INVALID_ENTRIES',
  INVALID_CANVAS: 'WX_MOUNT_PIPELINE_INVALID_CANVAS',
  INVALID_KERNEL: 'WX_MOUNT_PIPELINE_INVALID_KERNEL',
  KERNEL_UNAVAILABLE: 'WX_MOUNT_PIPELINE_KERNEL_UNAVAILABLE',
  KERNEL_MOUNT_FAILED: 'WX_MOUNT_PIPELINE_KERNEL_MOUNT_FAILED',
  INVALID_CLOCK: 'WX_MOUNT_PIPELINE_INVALID_CLOCK',
  INVALID_LOG: 'WX_MOUNT_PIPELINE_INVALID_LOG',
  INVALID_CAPACITY: 'WX_MOUNT_PIPELINE_INVALID_CAPACITY',
  INVALID_GLYPH_SOURCE: 'WX_MOUNT_PIPELINE_INVALID_GLYPH_SOURCE',
  LOG_FAILED: 'WX_MOUNT_PIPELINE_LOG_FAILED',
  MOUNT_FAILED: 'WX_MOUNT_PIPELINE_MOUNT_FAILED',
  ALREADY_MOUNTED: 'WX_MOUNT_PIPELINE_ALREADY_MOUNTED',
  NOT_MOUNTED: 'WX_MOUNT_PIPELINE_NOT_MOUNTED',
  PIPELINE_DISPOSED: 'WX_MOUNT_PIPELINE_DISPOSED',
});

export class WxMountPipelineError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'WxMountPipelineError';
    this.code = code || 'WX_MOUNT_PIPELINE_ERROR';
    this.errCode = this.code;
    if (details && typeof details === 'object') {
      for (const key of ['field', 'cause', 'stage', 'status', 'missingMethods', 'index', 'template']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
      this.details = details;
    }
  }
}

const CODES = WX_MOUNT_PIPELINE_ERROR_CODES;
const ALLOWED_OPTION_KEYS = Object.freeze([
  'canvas', 'host', 'gl', 'bundle', 'kernelSession', 'kernelExports', 'clock', 'log',
  'textProvider', 'glyphCanvas', 'glyphAtlas', 'capacity', 'viewport', 'clearColor',
  'preserveDrawingBuffer', 'antialias', 'gameId', 'treeKey', 'ownsSession', 'layoutOptions',
]);
const KERNEL_SESSION_METHODS = Object.freeze(['mountTree', 'hasTree', 'dispose']);
const GAME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VIEWPORT_KEYS = Object.freeze(['width', 'height', 'dpr']);
const CONTROLLER_SEGMENT_KEYS = Object.freeze([
  'totalMs', 'drawPlanMountMs', 'expandComponentListMs', 'bridgeLayoutFullMs',
  'mirrorSyncMs', 'poolSyncMs', 'applyKernelDrawListMs', 'poolSyncExcludingApplyMs',
  'otherMs', 'poolStatDrawItemCount',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errorMessage = (e) => (e && typeof e.message === 'string' ? e.message : String(e));
const isByteSource = (v) => v instanceof Uint8Array || (ArrayBuffer.isView(v) && v.BYTES_PER_ELEMENT === 1 && typeof v.length === 'number');
const isPositiveInteger = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isPositiveFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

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
  throw new WxMountPipelineError(message, code, details || {});
}

function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'null';
  if (Number.isInteger(value)) return String(value);
  const rounded = Math.round(value * 10000) / 10000;
  let text = rounded.toFixed(4);
  text = text.replace(/0+$/, '').replace(/\.$/, '');
  return text === '-0' ? '0' : text;
}

function resolveCanvasOption(options) {
  const hasCanvas = options.canvas !== undefined && options.canvas !== null;
  const hasHost = options.host !== undefined && options.host !== null;
  if (hasCanvas) {
    const canvas = options.canvas;
    if (typeof canvas !== 'object' || typeof canvas.getContext !== 'function') {
      fail(
        `createWxMountPipeline: options.canvas must expose getContext(type, attrs), got ${describeValue(canvas)}`,
        CODES.INVALID_CANVAS,
        { field: 'canvas' },
      );
    }
    return { canvas, host: null };
  }
  if (hasHost) {
    const host = options.host;
    if (typeof host !== 'object' || typeof host.createCanvas !== 'function') {
      fail(
        `createWxMountPipeline: options.host must expose createCanvas(), got ${describeValue(host)}`,
        CODES.INVALID_CANVAS,
        { field: 'host' },
      );
    }
    return { canvas: null, host };
  }
  fail(
    'createWxMountPipeline: options.canvas (with getContext) or options.host (with createCanvas) is required',
    CODES.INVALID_CANVAS,
    { field: 'canvas' },
  );
  return null;
}

function resolveKernelOption(options) {
  const hasSession = options.kernelSession !== undefined && options.kernelSession !== null;
  const hasExports = options.kernelExports !== undefined && options.kernelExports !== null;
  if (hasSession && hasExports) {
    fail(
      'createWxMountPipeline: pass either options.kernelSession or options.kernelExports, not both',
      CODES.INVALID_OPTIONS,
      { field: 'kernelSession' },
    );
  }
  if (!hasSession && !hasExports) {
    fail(
      'createWxMountPipeline: options.kernelSession or options.kernelExports is required',
      CODES.KERNEL_UNAVAILABLE,
      { field: 'kernelSession' },
    );
  }
  if (hasSession) {
    const session = options.kernelSession;
    if (typeof session !== 'object' || Array.isArray(session)) {
      fail(
        `createWxMountPipeline: options.kernelSession must be an object, got ${describeValue(session)}`,
        CODES.INVALID_KERNEL,
        { field: 'kernelSession' },
      );
    }
    const missingMethods = [];
    for (const name of KERNEL_SESSION_METHODS) {
      let callable = false;
      try {
        callable = typeof session[name] === 'function';
      } catch (e) {
        callable = false;
      }
      if (!callable) missingMethods.push(name);
    }
    if (missingMethods.length > 0) {
      fail(
        `createWxMountPipeline: options.kernelSession must expose callable ${KERNEL_SESSION_METHODS.join(', ')} (missing: ${missingMethods.join(', ')})`,
        CODES.INVALID_KERNEL,
        { field: 'kernelSession', missingMethods },
      );
    }
    return { kernelSession: session, kernelExports: null };
  }
  const kernelExports = options.kernelExports;
  if (typeof kernelExports !== 'object' || Array.isArray(kernelExports)) {
    fail(
      `createWxMountPipeline: options.kernelExports must be an exports object (or { exports }), got ${describeValue(kernelExports)}`,
      CODES.INVALID_KERNEL,
      { field: 'kernelExports' },
    );
  }
  return { kernelSession: null, kernelExports };
}

function resolveViewportOption(raw) {
  if (raw === undefined || raw === null) {
    return Object.freeze({
      width: WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT.width,
      height: WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT.height,
      dpr: WX_MOUNT_PIPELINE_DEFAULT_VIEWPORT.dpr,
    });
  }
  if (!isPlainObject(raw)) {
    fail(
      `createWxMountPipeline: options.viewport must be a plain object { width, height, dpr? }, got ${describeValue(raw)}`,
      CODES.INVALID_OPTIONS,
      { field: 'viewport' },
    );
  }
  for (const key of Object.keys(raw)) {
    if (!VIEWPORT_KEYS.includes(key)) {
      fail(
        `createWxMountPipeline: options.viewport has unknown key "${key}" (allowed: ${VIEWPORT_KEYS.join(', ')})`,
        CODES.INVALID_OPTIONS,
        { field: 'viewport' },
      );
    }
  }
  const dpr = raw.dpr === undefined ? 1 : raw.dpr;
  if (!isPositiveFinite(raw.width)) {
    fail(`createWxMountPipeline: options.viewport.width must be a positive finite number, got ${describeValue(raw.width)}`, CODES.INVALID_OPTIONS, { field: 'viewport.width' });
  }
  if (!isPositiveFinite(raw.height)) {
    fail(`createWxMountPipeline: options.viewport.height must be a positive finite number, got ${describeValue(raw.height)}`, CODES.INVALID_OPTIONS, { field: 'viewport.height' });
  }
  if (!isPositiveFinite(dpr)) {
    fail(`createWxMountPipeline: options.viewport.dpr must be a positive finite number, got ${describeValue(dpr)}`, CODES.INVALID_OPTIONS, { field: 'viewport.dpr' });
  }
  return Object.freeze({ width: raw.width, height: raw.height, dpr });
}

function resolveGlyphOptions(options) {
  const hasCanvas = options.glyphCanvas !== undefined && options.glyphCanvas !== null;
  const hasAtlas = options.glyphAtlas !== undefined && options.glyphAtlas !== null;
  if (hasCanvas && hasAtlas) {
    fail('createWxMountPipeline: pass either options.glyphCanvas or options.glyphAtlas, not both', CODES.INVALID_OPTIONS, { field: 'glyphCanvas' });
  }
  if (hasCanvas) {
    const canvas = options.glyphCanvas;
    if (typeof canvas !== 'object' || typeof canvas.getContext !== 'function') {
      fail(
        `createWxMountPipeline: options.glyphCanvas must be a canvas-like object exposing getContext, got ${describeValue(canvas)}`,
        CODES.INVALID_GLYPH_SOURCE,
        { field: 'glyphCanvas' },
      );
    }
    return { glyphCanvas: canvas, glyphAtlas: null };
  }
  if (hasAtlas) {
    const atlas = options.glyphAtlas;
    if (!isPlainObject(atlas)) {
      fail(`createWxMountPipeline: options.glyphAtlas must be a plain object { bytes, width, height }, got ${describeValue(atlas)}`, CODES.INVALID_GLYPH_SOURCE, { field: 'glyphAtlas' });
    }
    const { bytes, width, height } = atlas;
    if (!isPositiveInteger(width) || !isPositiveInteger(height)) {
      fail(`createWxMountPipeline: options.glyphAtlas width/height must be positive integers, got ${describeValue(width)}x${describeValue(height)}`, CODES.INVALID_GLYPH_SOURCE, { field: 'glyphAtlas' });
    }
    if (!isByteSource(bytes)) {
      fail(`createWxMountPipeline: options.glyphAtlas.bytes must be a Uint8Array-like byte source, got ${describeValue(bytes)}`, CODES.INVALID_GLYPH_SOURCE, { field: 'glyphAtlas' });
    }
    if (bytes.length !== width * height * 4) {
      fail(`createWxMountPipeline: options.glyphAtlas.bytes length ${bytes.length} must equal width*height*4 = ${width * height * 4}`, CODES.INVALID_GLYPH_SOURCE, { field: 'glyphAtlas' });
    }
    return { glyphCanvas: null, glyphAtlas: { bytes, width, height } };
  }
  return { glyphCanvas: null, glyphAtlas: null };
}

function resolveClockOption(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'function') return raw;
  if (isPlainObject(raw) && typeof raw.now === 'function') return raw;
  fail(
    `createWxMountPipeline: options.clock must be a function or an object exposing now(), got ${describeValue(raw)}`,
    CODES.INVALID_CLOCK,
    { field: 'clock' },
  );
  return undefined;
}

function resolveLogOption(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'function') {
    fail(`createWxMountPipeline: options.log must be a function, got ${describeValue(raw)}`, CODES.INVALID_LOG, { field: 'log' });
  }
  return raw;
}

function resolveClearColorOption(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    fail(`createWxMountPipeline: options.clearColor must be [r, g, b, a] finite numbers, got ${describeValue(raw)}`, CODES.INVALID_OPTIONS, { field: 'clearColor' });
  }
  return Object.freeze([raw[0], raw[1], raw[2], raw[3]]);
}

function normalizePipelineBundle(rawBundle) {
  if (rawBundle.templates && !Array.isArray(rawBundle.templates) && Array.isArray(rawBundle.order)) return rawBundle;
  let normalized;
  try {
    normalized = normalizeBundle(rawBundle);
  } catch (e) {
    fail(`mount: normalizeBundle failed: ${errorMessage(e)}`, CODES.INVALID_BUNDLE, { field: 'bundle', cause: errorMessage(e) });
  }
  if (!normalized || typeof normalized !== 'object' || !normalized.templates || Array.isArray(normalized.templates) || !Array.isArray(normalized.order)) {
    fail('mount: normalized bundle must expose templates map and order array', CODES.INVALID_BUNDLE, { field: 'bundle' });
  }
  return normalized;
}

function normalizeEntries(bundle, entries) {
  if (!Array.isArray(entries)) {
    fail(`mount(entries): entries must be an array, got ${describeValue(entries)}`, CODES.INVALID_ENTRIES, { field: 'entries' });
  }
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (!isPlainObject(item)) {
      fail(`mount(entries): entry ${i} must be a plain object, got ${describeValue(item)}`, CODES.INVALID_ENTRIES, { field: 'entries', index: i });
    }
    const templateName = item.template || item.templateName || item.name;
    if (typeof templateName !== 'string' || templateName.length === 0) {
      fail(`mount(entries): entry ${i} must expose a non-empty template/templateName/name string`, CODES.INVALID_ENTRIES, { field: 'template', index: i });
    }
    if (!Object.prototype.hasOwnProperty.call(bundle.templates, templateName)) {
      fail(`mount(entries): entry ${i} references unknown template '${templateName}'`, CODES.INVALID_ENTRIES, { field: 'template', index: i, template: templateName });
    }
  }
  return entries;
}

function pickControllerSegments(segments) {
  if (!isPlainObject(segments)) return null;
  const out = {};
  for (const key of CONTROLLER_SEGMENT_KEYS) {
    const value = segments[key];
    out[key] = typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  return out;
}

function buildMountLogLine(gameId, stats) {
  return [
    WX_MOUNT_PIPELINE_LOG_PREFIX,
    'mount',
    `game=${gameId === null ? 'null' : gameId}`,
    `drawSegments=${stats.drawSegments}`,
    `instances=${stats.instances}`,
    `components=${stats.components}`,
    `frameMs=${formatNumber(stats.frameMs)}`,
    `frameMsStatus=${stats.frameMsStatus}`,
    `backend=${stats.backend}`,
  ].join(' ');
}

function emptyFrameMeasurement() {
  return {
    schemaVersion: WX_MOUNT_RENDERER_SCHEMA_VERSION,
    backend: WX_MOUNT_RENDERER_BACKEND,
    frameSeq: 0,
    framesSubmitted: 0,
    frameMs: null,
    frameMsStatus: RENDERER_FRAME_MS_STATUS.NOT_MEASURED,
    measured: false,
    clockSource: null,
    clockError: null,
    drawMs: null,
    uploadMs: null,
    gpuMs: null,
    drawCallsTotal: 0,
    instancesDrawn: 0,
    drawSegments: 0,
    primModeCounts: {},
    rendererCaps: null,
  };
}

export function createWxMountPipeline(options) {
  if (!isPlainObject(options)) {
    fail(`createWxMountPipeline: options must be a plain object, got ${describeValue(options)}`, CODES.INVALID_OPTIONS, { field: 'options' });
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.includes(key)) {
      fail(
        `createWxMountPipeline: unknown option "${key}" (allowed: ${ALLOWED_OPTION_KEYS.join(', ')})`,
        CODES.INVALID_OPTIONS,
        { field: key },
      );
    }
  }

  const canvasOption = resolveCanvasOption(options);
  const kernelOption = resolveKernelOption(options);
  if (options.bundle === undefined || options.bundle === null || !isPlainObject(options.bundle)) {
    fail(`createWxMountPipeline: options.bundle must be a plain bundle spec/normalized object, got ${describeValue(options.bundle)}`, CODES.INVALID_BUNDLE, { field: 'bundle' });
  }
  const rawBundle = options.bundle;
  if (options.gl !== undefined && options.gl !== null && typeof options.gl !== 'object') {
    fail(`createWxMountPipeline: options.gl must be an object, got ${describeValue(options.gl)}`, CODES.INVALID_OPTIONS, { field: 'gl' });
  }
  const glOption = options.gl === undefined ? undefined : options.gl;
  const viewport = resolveViewportOption(options.viewport);
  const capacity = options.capacity === undefined ? WX_MOUNT_PIPELINE_DEFAULT_CAPACITY : options.capacity;
  if (!isPositiveInteger(capacity)) {
    fail(`createWxMountPipeline: options.capacity must be a positive safe integer, got ${describeValue(capacity)}`, CODES.INVALID_CAPACITY, { field: 'capacity' });
  }
  const clockOption = resolveClockOption(options.clock);
  const logOption = resolveLogOption(options.log);
  const glyphOption = resolveGlyphOptions(options);
  const clearColor = resolveClearColorOption(options.clearColor);
  for (const key of ['preserveDrawingBuffer', 'antialias']) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') {
      fail(`createWxMountPipeline: options.${key} must be a boolean, got ${describeValue(options[key])}`, CODES.INVALID_OPTIONS, { field: key });
    }
  }
  const preserveDrawingBuffer = options.preserveDrawingBuffer;
  const antialias = options.antialias;
  let gameId = null;
  if (options.gameId !== undefined && options.gameId !== null) {
    if (typeof options.gameId !== 'string' || !GAME_ID_RE.test(options.gameId)) {
      fail(
        `createWxMountPipeline: options.gameId must be a log-safe token matching ${GAME_ID_RE}, got ${describeValue(options.gameId)}`,
        CODES.INVALID_OPTIONS,
        { field: 'gameId' },
      );
    }
    gameId = options.gameId;
  }
  let treeKey;
  if (options.treeKey !== undefined && options.treeKey !== null) {
    if (typeof options.treeKey !== 'string' || options.treeKey.length === 0) {
      fail(`createWxMountPipeline: options.treeKey must be a non-empty string, got ${describeValue(options.treeKey)}`, CODES.INVALID_OPTIONS, { field: 'treeKey' });
    }
    treeKey = options.treeKey;
  }
  let textProvider;
  if (options.textProvider !== undefined && options.textProvider !== null) {
    if (typeof options.textProvider !== 'object') {
      fail(`createWxMountPipeline: options.textProvider must be an object with measureForSlot/advanceFor, got ${describeValue(options.textProvider)}`, CODES.INVALID_OPTIONS, { field: 'textProvider' });
    }
    textProvider = options.textProvider;
  }
  let layoutOptions;
  if (options.layoutOptions !== undefined && options.layoutOptions !== null) {
    if (!isPlainObject(options.layoutOptions)) {
      fail(`createWxMountPipeline: options.layoutOptions must be a plain object, got ${describeValue(options.layoutOptions)}`, CODES.INVALID_OPTIONS, { field: 'layoutOptions' });
    }
    layoutOptions = options.layoutOptions;
  }
  let ownsSession;
  if (options.ownsSession !== undefined && options.ownsSession !== null) {
    if (typeof options.ownsSession !== 'boolean') {
      fail(`createWxMountPipeline: options.ownsSession must be a boolean, got ${describeValue(options.ownsSession)}`, CODES.INVALID_OPTIONS, { field: 'ownsSession' });
    }
    ownsSession = options.ownsSession;
  }

  const glyphMetrics = createFallbackGlyphMetrics();
  const state = {
    schemaVersion: WX_MOUNT_PIPELINE_SCHEMA_VERSION,
    evidenceLayer: WX_MOUNT_PIPELINE_EVIDENCE_LAYER,
    gameId,
    mounted: false,
    disposed: false,
    mountAttempts: 0,
    framesRendered: 0,
    lastError: null,
    lastFrame: null,
    lastStats: null,
    lastDispose: null,
  };
  let activeRenderer = null;
  let activeController = null;

  function mount(entries, mountOptions) {
    if (state.disposed) {
      fail('mount: wx mount pipeline is already disposed', CODES.PIPELINE_DISPOSED, { field: 'mount' });
    }
    if (state.mounted) {
      fail('mount: wx mount pipeline is already mounted (create a new pipeline per mount)', CODES.ALREADY_MOUNTED, { field: 'mount' });
    }
    const opts = mountOptions === undefined || mountOptions === null ? {} : mountOptions;
    if (!isPlainObject(opts)) {
      fail(`mount: options must be a plain object, got ${describeValue(opts)}`, CODES.INVALID_OPTIONS, { field: 'options' });
    }
    const unknownKeys = Object.keys(opts);
    if (unknownKeys.length > 0) {
      fail(`mount: unexpected option "${unknownKeys[0]}" (mount() takes no options)`, CODES.INVALID_OPTIONS, { field: unknownKeys[0] });
    }
    state.mountAttempts += 1;
    let runtime = null;
    let drawPlan = null;
    let controller = null;
    let rawRenderer = null;
    try {
      const bundle = normalizePipelineBundle(rawBundle);
      const entriesList = normalizeEntries(bundle, entries);
      runtime = createRuntime({ advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex] });
      drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity, kernelController: null });

      const controllerOptions = {};
      if (layoutOptions) {
        for (const key of Object.keys(layoutOptions)) controllerOptions[key] = layoutOptions[key];
      }
      if (treeKey !== undefined) controllerOptions.treeKey = treeKey;
      try {
        controller = OwnRustKernelMountController.createSync({
          kernelSession: kernelOption.kernelSession,
          kernelExports: kernelOption.kernelExports,
          textProvider,
          bundle,
          runtime,
          drawPlan,
          glyphMetrics,
          viewport,
          ownsSession,
          options: controllerOptions,
        });
      } catch (e) {
        fail(
          `mount: kernel session/controller setup failed: ${errorMessage(e)}`,
          CODES.KERNEL_UNAVAILABLE,
          { field: 'kernelSession', stage: 'kernel-setup', cause: errorMessage(e) },
        );
      }

      try {
        controller.mount(entriesList, { width: viewport.width, height: viewport.height, dpr: viewport.dpr });
      } catch (e) {
        fail(
          `mount: kernel layout failed: ${errorMessage(e)}`,
          CODES.KERNEL_MOUNT_FAILED,
          { field: 'kernelSession', stage: 'kernel-mount', cause: errorMessage(e) },
        );
      }
      const kernelResult = controller.lastKernelResult;
      if (!kernelResult || kernelResult.ok !== true) {
        fail(
          `mount: kernel layout returned non-OK status ${kernelResult ? String(kernelResult.status) : 'null'}`,
          CODES.KERNEL_MOUNT_FAILED,
          { field: 'kernelSession', stage: 'kernel-mount', status: kernelResult ? kernelResult.status : null },
        );
      }
      drawPlan._needsInitialFullUpload = true;

      const rendererOptions = {
        drawPlanHost: { drawPlan },
        cssWidth: viewport.width,
        cssHeight: viewport.height,
        dpr: viewport.dpr,
      };
      if (canvasOption.canvas) rendererOptions.canvas = canvasOption.canvas;
      else rendererOptions.host = canvasOption.host;
      if (glOption !== undefined) rendererOptions.gl = glOption;
      if (clockOption !== undefined) rendererOptions.clock = clockOption;
      if (clearColor !== undefined) rendererOptions.clearColor = clearColor;
      if (preserveDrawingBuffer !== undefined) rendererOptions.preserveDrawingBuffer = preserveDrawingBuffer;
      if (antialias !== undefined) rendererOptions.antialias = antialias;
      rawRenderer = createWxMountRenderer(rendererOptions);

      const instanceBuffer = rawRenderer.ensureInstanceBuffer(drawPlan.pool.capacity);
      const paramTexture = rawRenderer.ensureParamTexture();
      const paramRowList = bundle.paramRows && Array.isArray(bundle.paramRows.rows) ? bundle.paramRows.rows : [];
      let paramRowsUpload = { rows: 0, bytes: 0 };
      if (paramRowList.length > 0) {
        const floatsPerRow = PARAM_TEXELS_PER_ROW * 4;
        const paramFloat32 = new Float32Array(paramRowList.length * floatsPerRow);
        for (let i = 0; i < paramRowList.length; i += 1) {
          const row = paramRowList[i];
          if (row && typeof row.length === 'number') {
            const copyCount = Math.min(floatsPerRow, row.length);
            for (let j = 0; j < copyCount; j += 1) paramFloat32[i * floatsPerRow + j] = row[j];
          }
        }
        paramRowsUpload = rawRenderer.updateParamRows(paramFloat32);
      }
      let glyphAtlasUpload = null;
      if (glyphOption.glyphCanvas) {
        glyphAtlasUpload = rawRenderer.uploadGlyphAtlas(glyphOption.glyphCanvas);
      } else if (glyphOption.glyphAtlas) {
        glyphAtlasUpload = rawRenderer.uploadGlyphAtlas(glyphOption.glyphAtlas.bytes, {
          width: glyphOption.glyphAtlas.width,
          height: glyphOption.glyphAtlas.height,
        });
      }

      const frame = rawRenderer.renderFrame('cold-mount-sync-first-frame');
      drawPlan.clearRuntimeDirtyForAll();
      const drawSegments = drawPlan.getDrawSegments();
      const frameMeasurement = rawRenderer.getFrameMeasurement();
      const rendererCaps = rawRenderer.getRendererCaps();

      const stats = {
        schemaVersion: WX_MOUNT_PIPELINE_SCHEMA_VERSION,
        evidenceLayer: WX_MOUNT_PIPELINE_EVIDENCE_LAYER,
        ok: true,
        status: 'mounted',
        gameId,
        backend: WX_MOUNT_RENDERER_BACKEND,
        viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr },
        bundleId: typeof bundle.bundleId === 'string' ? bundle.bundleId : null,
        templateCount: bundle.order.length,
        components: drawPlan.components.length,
        capacity: drawPlan.pool.capacity,
        instances: drawPlan.pool.slotCount,
        boxes: kernelResult.boxCount,
        drawSegments: drawSegments.length,
        segments: drawSegments.map((seg) => ({
          programKind: seg.programKind,
          scissorId: seg.scissorId,
          scissorRect: Array.isArray(seg.scissorRect) ? seg.scissorRect.slice() : null,
          firstInstance: seg.firstInstance,
          count: seg.count,
        })),
        frameMs: frame.frameMs,
        frameMsStatus: frame.frameMsStatus,
        drawMs: frame.drawMs,
        uploadMs: frame.uploadMs,
        gpuMs: frame.gpuMs,
        clockSource: frame.clockSource,
        drawCallsTotal: frame.drawCallsTotal,
        instancesDrawn: frame.instancesDrawn,
        renderedSegments: frame.drawSegments,
        primModeCounts: { ...(frame.primModeCounts || {}) },
        upload: {
          instanceBuffer: { capacity: instanceBuffer.capacity, bytes: instanceBuffer.bytes },
          paramTexture: { rows: paramTexture.rows, bytes: paramTexture.bytes },
          paramRows: { rows: paramRowsUpload.rows, bytes: paramRowsUpload.bytes },
          glyphAtlas: glyphAtlasUpload
            ? { uploaded: true, width: glyphAtlasUpload.width, height: glyphAtlasUpload.height, kind: glyphAtlasUpload.kind }
            : { uploaded: false, width: null, height: null, kind: null },
        },
        kernel: {
          treeKey: typeof controller.treeKey === 'string' ? controller.treeKey : null,
          boxCount: kernelResult.boxCount,
          mountSegments: pickControllerSegments(controller.lastMountSegments),
        },
        framesRendered: 1,
        frameMeasurement,
        rendererCaps,
        logLine: '',
        logged: false,
      };

      const logLine = buildMountLogLine(gameId, stats);
      stats.logLine = logLine;
      if (logOption !== null) {
        try {
          logOption(logLine);
        } catch (e) {
          fail(`mount: options.log threw: ${errorMessage(e)}`, CODES.LOG_FAILED, { field: 'log', cause: errorMessage(e) });
        }
        stats.logged = true;
      }

      activeRenderer = rawRenderer;
      activeController = controller;
      state.mounted = true;
      state.framesRendered = 1;
      state.lastError = null;
      state.lastFrame = frame;
      state.lastStats = stats;

      return {
        ok: true,
        status: 'mounted',
        schemaVersion: WX_MOUNT_PIPELINE_SCHEMA_VERSION,
        evidenceLayer: WX_MOUNT_PIPELINE_EVIDENCE_LAYER,
        gameId,
        renderer: rendererFacade,
        rawRenderer,
        drawPlan,
        controller,
        drawSegments,
        frame,
        frameMeasurement,
        rendererCaps,
        stats,
        logLine,
        logged: stats.logged,
      };
    } catch (e) {
      if (rawRenderer !== null) {
        try {
          rawRenderer.dispose();
        } catch (disposeError) {
          void disposeError;
        }
      }
      if (controller !== null) {
        try {
          controller.dispose();
        } catch (disposeError) {
          void disposeError;
        }
      }
      if (drawPlan !== null && typeof drawPlan.reset === 'function') {
        try {
          drawPlan.reset();
        } catch (resetError) {
          void resetError;
        }
      }
      state.mounted = false;
      state.framesRendered = 0;
      state.lastStats = null;
      state.lastFrame = null;
      state.lastError = {
        code: e && typeof e.code === 'string' ? e.code : CODES.MOUNT_FAILED,
        message: errorMessage(e),
      };
      if (e instanceof WxMountPipelineError || e instanceof WxMountRendererError) throw e;
      throw new WxMountPipelineError(`mount: unexpected failure: ${errorMessage(e)}`, CODES.MOUNT_FAILED, { field: 'mount', cause: errorMessage(e) });
    }
  }

  function renderFrame(reason = 'frame', frameOptions = {}) {
    if (state.disposed) {
      fail('renderFrame: wx mount pipeline is already disposed', CODES.PIPELINE_DISPOSED, { field: 'renderFrame' });
    }
    if (!state.mounted || activeRenderer === null) {
      fail('renderFrame: wx mount pipeline is not mounted', CODES.NOT_MOUNTED, { field: 'renderFrame' });
    }
    const summary = activeRenderer.renderFrame(reason, frameOptions);
    state.framesRendered += 1;
    state.lastFrame = summary;
    return summary;
  }

  function dispose() {
    if (state.disposed) {
      return {
        alreadyDisposed: true,
        disposedGl: 0,
        deleteErrors: [],
        rendererDisposed: false,
        controllerDisposed: false,
        framesRendered: state.framesRendered,
      };
    }
    state.disposed = true;
    const renderer = activeRenderer;
    const controller = activeController;
    activeRenderer = null;
    activeController = null;
    state.mounted = false;
    let disposedGl = 0;
    let deleteErrors = [];
    let rendererDisposed = false;
    let controllerDisposed = false;
    if (renderer !== null) {
      try {
        const result = renderer.dispose();
        rendererDisposed = true;
        disposedGl = result && typeof result.disposedGl === 'number' ? result.disposedGl : 0;
        deleteErrors = result && Array.isArray(result.deleteErrors) ? result.deleteErrors.slice() : [];
      } catch (e) {
        deleteErrors = [{ kind: 'renderer', method: 'dispose', message: errorMessage(e) }];
      }
    }
    if (controller !== null) {
      try {
        controller.dispose();
        controllerDisposed = true;
      } catch (e) {
        deleteErrors.push({ kind: 'controller', method: 'dispose', message: errorMessage(e) });
      }
    }
    const summary = {
      alreadyDisposed: false,
      disposedGl,
      deleteErrors,
      rendererDisposed,
      controllerDisposed,
      framesRendered: state.framesRendered,
    };
    state.lastDispose = summary;
    return summary;
  }

  function getFrameMeasurement() {
    if (activeRenderer === null) return emptyFrameMeasurement();
    return activeRenderer.getFrameMeasurement();
  }

  function getRendererCaps() {
    return activeRenderer === null ? null : activeRenderer.getRendererCaps();
  }

  function getGlLedger() {
    return activeRenderer === null ? null : activeRenderer.getGlLedger();
  }

  function getRenderer() {
    return activeRenderer;
  }

  function getStats() {
    return state.lastStats;
  }

  const rendererFacade = Object.freeze({
    renderFrame(reason, frameOptions) {
      return renderFrame(reason, frameOptions);
    },
    getFrameMeasurement() {
      return getFrameMeasurement();
    },
    getRendererCaps() {
      return getRendererCaps();
    },
    getGlLedger() {
      return getGlLedger();
    },
    dispose() {
      return dispose();
    },
  });

  return {
    schemaVersion: WX_MOUNT_PIPELINE_SCHEMA_VERSION,
    evidenceLayer: WX_MOUNT_PIPELINE_EVIDENCE_LAYER,
    gameId,
    renderer: rendererFacade,
    state,
    mount,
    renderFrame,
    dispose,
    getStats,
    getFrameMeasurement,
    getRendererCaps,
    getGlLedger,
    getRenderer,
  };
}
