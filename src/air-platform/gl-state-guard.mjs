/**
 * WebGL2 UI pass 状态守卫：进入 UI 绘制前把 GL 状态切到「预乘 alpha 2D 叠加」档，
 * 退出时按快照恢复 3D 绘制状态。纯 JS、全 mock gl 可测、零依赖。
 *
 * UI pass 进入时强制状态：
 * - viewport(0, 0, width, height)（width/height 默认取 gl.drawingBufferWidth/Height）
 * - disable(DEPTH_TEST)、disable(CULL_FACE)；（STENCIL_TEST 由 `stencil` 参数决定，默认 true 即 disable）
 * - enable(BLEND)
 * - blendFuncSeparate(ONE, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)（预乘 alpha）
 * - colorMask(true, true, true, true)
 * - depthMask(false)
 * - bindFramebuffer(FRAMEBUFFER, null)
 *
 * 可选快照：默认对 SNAPSHOT_PARAMS 保存状态，afterUiPass 时只调用真实 WebGL2 API 恢复。
 * 每个 gl 上下文首次捕获时用 getParameter 播种缓存，并包装 viewport/enable/disable/
 * blendFunc/blendFuncSeparate/colorMask/depthMask/bindFramebuffer/deleteFramebuffer 保持缓存
 * 同步；之后稳态捕获直接读缓存（数组返回冻结副本），不再逐个 getParameter。上下文方法
 * 被外部替换或不可包装（frozen/代理）时自动退回逐项 getParameter 原路径，保证恢复正确。
 * - 布尔开关（BLEND、CULL_FACE、DEPTH_TEST、STENCIL_TEST、SCISSOR_TEST、RASTERIZER_DISCARD 等）→
 *   `value ? gl.enable(param) : gl.disable(param)`
 * - BLEND_SRC_RGB / BLEND_DST_RGB / BLEND_SRC_ALPHA / BLEND_DST_ALPHA → 合并为一次 `gl.blendFuncSeparate`；
 *   只快照其中任意一个因子时会自动补采同组 4 个因子，保证可完整恢复
 * - FRAMEBUFFER_BINDING→bindFramebuffer、VIEWPORT→viewport、COLOR_WRITEMASK→colorMask、
 *   DEPTH_WRITEMASK→depthMask
 * 恢复逐项 try/catch：单项失败不阻断其余参数恢复，全部尝试后若仍有失败再抛出聚合错误
 * （name='GlStateRestoreError'、code='GL_STATE_RESTORE_ERRORS'、errors=[{name,param,error}]），
 * `stats.restoreErrors` 按失败项累计。WebGL2RenderingContext 没有 setParameter，本模块不依赖任何非标准接口。
 * 传 `snapshotKeys: []` / `false` 可关闭快照。
 * 构造期校验 `options` 与 `snapshotKeys`（类型错误直接抛 TypeError，不静默降级）；
 * `beforeUiPass` 返回的快照数组与条目被冻结，`afterUiPass` 只接受数组快照或无参（弹栈）。
 */

export const SNAPSHOT_PARAMS = Object.freeze([
  'VIEWPORT',
  'SCISSOR_TEST',
  'BLEND',
  'BLEND_SRC_RGB',
  'BLEND_DST_RGB',
  'BLEND_SRC_ALPHA',
  'BLEND_DST_ALPHA',
  'COLOR_WRITEMASK',
  'DEPTH_WRITEMASK',
  'DEPTH_TEST',
  'CULL_FACE',
  'STENCIL_TEST',
  'FRAMEBUFFER_BINDING',
]);

const GL_CONSTANT_VALUES = Object.freeze({
  DEPTH_TEST: 0x0B71,
  CULL_FACE: 0x0B44,
  STENCIL_TEST: 0x0B90,
  BLEND: 0x0BE2,
  ONE: 1,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FRAMEBUFFER: 0x8D40,
  VIEWPORT: 0x0BA2,
  SCISSOR_TEST: 0x0C11,
  COLOR_WRITEMASK: 0x0C23,
  DEPTH_WRITEMASK: 0x0B72,
  BLEND_SRC_RGB: 0x80C9,
  BLEND_DST_RGB: 0x80C8,
  BLEND_SRC_ALPHA: 0x80CB,
  BLEND_DST_ALPHA: 0x80CA,
  FRAMEBUFFER_BINDING: 0x8CA6,
  DITHER: 0x0BD0,
  POLYGON_OFFSET_FILL: 0x8037,
  SAMPLE_ALPHA_TO_COVERAGE: 0x809E,
  SAMPLE_COVERAGE: 0x80A0,
  RASTERIZER_DISCARD: 0x8C89,
});

const PARAM_NAME_BY_VALUE = new Map(
  Object.entries(GL_CONSTANT_VALUES).map(([name, value]) => [value, name]),
);

const BOOLEAN_CAPABILITIES = new Set([
  'BLEND',
  'CULL_FACE',
  'DEPTH_TEST',
  'STENCIL_TEST',
  'SCISSOR_TEST',
  'DITHER',
  'POLYGON_OFFSET_FILL',
  'SAMPLE_ALPHA_TO_COVERAGE',
  'SAMPLE_COVERAGE',
  'RASTERIZER_DISCARD',
]);

const BLEND_FACTOR_NAMES = Object.freeze([
  'BLEND_SRC_RGB',
  'BLEND_DST_RGB',
  'BLEND_SRC_ALPHA',
  'BLEND_DST_ALPHA',
]);

const BLEND_FACTOR_SET = new Set(BLEND_FACTOR_NAMES);

function hasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readRequiredOption(options, key) {
  try {
    return options[key];
  } catch (err) {
    const wrapped = new TypeError(`createGlStateGuard requires options.${key} to be readable`);
    wrapped.cause = err;
    throw wrapped;
  }
}

function glConst(gl, name) {
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
    return hasOwn(GL_CONSTANT_VALUES, name) ? GL_CONSTANT_VALUES[name] : undefined;
  }
  const known = hasOwn(GL_CONSTANT_VALUES, name);
  let onGl;
  let readOk = false;
  try {
    onGl = gl ? gl[name] : undefined;
    readOk = true;
  } catch {
    onGl = undefined;
  }
  if (readOk && onGl !== undefined) {
    if (known) return onGl;
    try {
      let obj = gl;
      while (obj && obj !== Object.prototype) {
        if (hasOwn(obj, name)) return onGl;
        obj = Object.getPrototypeOf(obj);
      }
    } catch {
      // fall through to the built-in table
    }
    return undefined;
  }
  return known ? GL_CONSTANT_VALUES[name] : undefined;
}

function copySnapshotValue(value) {
  if (Array.isArray(value)) {
    try {
      const copy = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) copy[i] = value[i];
      return copy;
    } catch {
      return value.slice();
    }
  }
  if (ArrayBuffer.isView(value)) return Array.prototype.slice.call(value);
  return value;
}

function freezeSnapshotList(saved) {
  for (const entry of saved) {
    if (entry && typeof entry === 'object') {
      const value = entry.value;
      if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        try {
          Object.freeze(value);
        } catch {
          // detached / non-extensible views are left as-is
        }
      } else if (value && typeof value === 'object') {
        try {
          Object.freeze(value);
        } catch {
          // frozen or exotic objects are left as-is
        }
      }
      Object.freeze(entry);
    }
  }
  return Object.freeze(saved);
}

function finiteDim(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  return floored > 0 ? floored : 0;
}

function resolveDim(gl, explicit, glField, canvasField) {
  const fromExplicit = finiteDim(explicit);
  if (fromExplicit !== null) return fromExplicit;
  const fromGl = finiteDim(safeGet(gl, glField));
  if (fromGl !== null) return fromGl;
  const fromCanvas = finiteDim(safeGet(safeGet(gl, 'canvas'), canvasField));
  if (fromCanvas !== null) return fromCanvas;
  return 0;
}

// Per-context tracked cache of the SNAPSHOT_PARAMS values: the first capture
// seeds each requested param from getParameter, and state-mutating GL methods
// are wrapped once per context so later captures read the cache instead of
// polling. Contexts whose mutators cannot be wrapped fall back to the legacy
// per-capture getParameter path. The cache is bounded (GL enums are a small
// fixed set, custom snapshotKeys stop caching past the cap) and keyed by the
// context in a WeakMap so it never outlives the GL context.
const GL_STATE_TRACKERS = new WeakMap();
const MAX_TRACKED_GL_PARAMS = 256;
const DRAW_FRAMEBUFFER_ENUM = 0x8ca9;
const TRACKED_MUTATOR_METHODS = Object.freeze([
  'viewport',
  'enable',
  'disable',
  'blendFunc',
  'blendFuncSeparate',
  'colorMask',
  'depthMask',
  'bindFramebuffer',
  'deleteFramebuffer',
]);

function getGlTracker(gl) {
  let tracker = GL_STATE_TRACKERS.get(gl);
  if (!tracker) {
    tracker = { cache: new Map(), wrapped: false, untracked: false };
    GL_STATE_TRACKERS.set(gl, tracker);
  }
  return tracker;
}

function writeTrackedParam(tracker, param, value) {
  if (!tracker || tracker.untracked || param === undefined || param === null) return;
  const existing = tracker.cache.get(param);
  if (existing) {
    existing.value = copySnapshotValue(value);
    return;
  }
  if (tracker.cache.size >= MAX_TRACKED_GL_PARAMS) return;
  tracker.cache.set(param, { value: copySnapshotValue(value) });
}

function updateTrackerFromCall(gl, tracker, method, args) {
  if (!tracker || tracker.untracked) return;
  if (method === 'enable' || method === 'disable') {
    if (args.length < 1) return;
    writeTrackedParam(tracker, args[0], method === 'enable');
    return;
  }
  if (method === 'viewport') {
    if (args.length < 4) return;
    const x = Number(args[0]);
    const y = Number(args[1]);
    const w = Number(args[2]);
    const h = Number(args[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return;
    writeTrackedParam(tracker, glConst(gl, 'VIEWPORT'), [x, y, w, h]);
    return;
  }
  if (method === 'colorMask') {
    if (args.length < 4) return;
    writeTrackedParam(tracker, glConst(gl, 'COLOR_WRITEMASK'), [!!args[0], !!args[1], !!args[2], !!args[3]]);
    return;
  }
  if (method === 'depthMask') {
    if (args.length < 1) return;
    writeTrackedParam(tracker, glConst(gl, 'DEPTH_WRITEMASK'), !!args[0]);
    return;
  }
  if (method === 'blendFunc' || method === 'blendFuncSeparate') {
    if (args.length < (method === 'blendFunc' ? 2 : 4)) return;
    const srcRgb = args[0];
    const dstRgb = args[1];
    const srcAlpha = method === 'blendFunc' ? args[0] : args[2];
    const dstAlpha = method === 'blendFunc' ? args[1] : args[3];
    writeTrackedParam(tracker, glConst(gl, 'BLEND_SRC_RGB'), srcRgb);
    writeTrackedParam(tracker, glConst(gl, 'BLEND_DST_RGB'), dstRgb);
    writeTrackedParam(tracker, glConst(gl, 'BLEND_SRC_ALPHA'), srcAlpha);
    writeTrackedParam(tracker, glConst(gl, 'BLEND_DST_ALPHA'), dstAlpha);
    return;
  }
  if (method === 'bindFramebuffer') {
    if (args.length < 1) return;
    const target = args[0];
    const framebuffer = args[1] === undefined ? null : args[1];
    if (target === glConst(gl, 'FRAMEBUFFER') || target === DRAW_FRAMEBUFFER_ENUM) {
      writeTrackedParam(tracker, glConst(gl, 'FRAMEBUFFER_BINDING'), framebuffer);
    }
    return;
  }
  if (method === 'deleteFramebuffer') {
    const framebuffer = args[0];
    if (!framebuffer) return;
    const entry = tracker.cache.get(glConst(gl, 'FRAMEBUFFER_BINDING'));
    if (entry && entry.value === framebuffer) entry.value = null;
  }
}

function installGlTrackerWrappers(gl, tracker) {
  if (tracker.wrapped) return;
  tracker.wrapped = true;
  const installed = [];
  try {
    for (const method of TRACKED_MUTATOR_METHODS) {
      let original;
      try {
        original = gl[method];
      } catch {
        continue;
      }
      if (typeof original !== 'function') continue;
      const wrapped = function trackedGlStateMutator(...args) {
        const result = original.apply(gl, args);
        try {
          updateTrackerFromCall(gl, tracker, method, args);
        } catch {
          // Cache bookkeeping must never turn a successful GL call into a throw.
        }
        return result;
      };
      gl[method] = wrapped;
      if (gl[method] !== wrapped) throw new Error('GL state guard tracker wrapper was not installed');
      installed.push([method, wrapped, original]);
    }
    tracker.wrappers = installed;
  } catch {
    for (let i = installed.length - 1; i >= 0; i -= 1) {
      try {
        gl[installed[i][0]] = installed[i][2];
      } catch {
        // Best-effort rollback; captures fall back to raw getParameter reads.
      }
    }
    tracker.wrappers = [];
    tracker.untracked = true;
    tracker.cache.clear();
  }
}

// A host that swaps a GL mutator after the seed (proxy, instrumentation, test
// double) bypasses the cache. Detect it by identity and drop to the legacy
// per-capture getParameter path rather than restoring stale state.
function trackerWrappersIntact(gl, tracker) {
  for (const [method, wrapped] of tracker.wrappers) {
    let current;
    try {
      current = gl[method];
    } catch {
      current = undefined;
    }
    if (current !== wrapped) {
      tracker.untracked = true;
      tracker.cache.clear();
      return false;
    }
  }
  return true;
}

function trackerForCapture(gl) {
  const tracker = getGlTracker(gl);
  if (tracker.untracked) return null;
  if (!tracker.wrapped) installGlTrackerWrappers(gl, tracker);
  if (tracker.untracked) return null;
  if (!trackerWrappersIntact(gl, tracker)) return null;
  return tracker;
}

function readCachedParam(tracker, param) {
  if (!tracker || param === undefined || param === null) return undefined;
  const entry = tracker.cache.get(param);
  if (!entry) return undefined;
  return { value: copySnapshotValue(entry.value) };
}

/**
 * @param {object} options
 * @param {any} options.gl WebGL2RenderingContext 或等价 mock
 * @param {Array<string|number>|false} [options.snapshotKeys] 覆盖默认 SNAPSHOT_PARAMS；[]/false 关闭快照
 * @param {boolean} [options.stencil=true] true=UI pass 期间 disable STENCIL_TEST；false=保持原样（仍在快照内）
 * @param {boolean} [options.disableStencil] `stencil` 的别名
 * @param {number} [options.width] 覆盖 viewport 宽
 * @param {number} [options.height] 覆盖 viewport 高
 * @param {() => number} [options.now] 计时时钟注入（默认 Date.now）
 */
export function createGlStateGuard(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createGlStateGuard requires an options object');
  }
  const gl = readRequiredOption(options, 'gl');
  if (!gl || typeof gl !== 'object') {
    throw new TypeError('createGlStateGuard requires options.gl');
  }

  const disableStencilRaw = readRequiredOption(options, 'disableStencil');
  const stencilRaw = readRequiredOption(options, 'stencil');
  const stencilFlag = disableStencilRaw !== undefined ? !!disableStencilRaw : stencilRaw !== false;
  const nowRaw = readRequiredOption(options, 'now');
  const clock = typeof nowRaw === 'function' ? nowRaw : () => Date.now();

  const snapshotKeysRaw = readRequiredOption(options, 'snapshotKeys');
  let snapshotEntries;
  if (snapshotKeysRaw === false || snapshotKeysRaw === null || snapshotKeysRaw === undefined) {
    snapshotEntries = snapshotKeysRaw === undefined ? SNAPSHOT_PARAMS.slice() : null;
  } else if (Array.isArray(snapshotKeysRaw)) {
    snapshotEntries = snapshotKeysRaw.slice();
  } else {
    throw new TypeError('createGlStateGuard requires options.snapshotKeys to be an array, false, or null');
  }

  const stats = {
    uiPassCount: 0,
    beforeCount: 0,
    afterCount: 0,
    snapshotCaptures: 0,
    snapshotRestores: 0,
    snapshotErrors: 0,
    restoreErrors: 0,
    failures: 0,
    lastRunMs: null,
    totalRunMs: 0,
    maxRunMs: null,
  };

  const stack = [];

  function paramFor(entry) {
    if (typeof entry === 'string') {
      const value = glConst(gl, entry);
      return value === undefined ? null : { name: entry, param: value };
    }
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      const name = PARAM_NAME_BY_VALUE.get(entry) || String(entry);
      return { name, param: entry };
    }
    return null;
  }

  function captureSnapshot() {
    if (!snapshotEntries) return freezeSnapshotList([]);
    const resolvedList = [];
    const seen = new Set();
    let needsBlendGroup = false;
    for (const entry of snapshotEntries) {
      const resolved = paramFor(entry);
      if (!resolved || seen.has(resolved.param)) continue;
      seen.add(resolved.param);
      resolvedList.push(resolved);
      if (BLEND_FACTOR_SET.has(resolved.name)) needsBlendGroup = true;
    }
    if (needsBlendGroup) {
      for (const name of BLEND_FACTOR_NAMES) {
        const resolved = paramFor(name);
        if (!resolved || seen.has(resolved.param)) continue;
        seen.add(resolved.param);
        resolvedList.push(resolved);
      }
    }
    const getParameter = safeGet(gl, 'getParameter');
    const saved = [];
    if (typeof getParameter !== 'function') {
      for (let i = 0; i < resolvedList.length; i += 1) stats.snapshotErrors += 1;
      stats.snapshotCaptures += 1;
      return freezeSnapshotList(saved);
    }
    const tracker = resolvedList.length > 0 ? trackerForCapture(gl) : null;
    for (const resolved of resolvedList) {
      const cached = readCachedParam(tracker, resolved.param);
      if (cached) {
        saved.push({ name: resolved.name, param: resolved.param, value: cached.value });
        continue;
      }
      try {
        const value = getParameter.call(gl, resolved.param);
        writeTrackedParam(tracker, resolved.param, value);
        saved.push({ name: resolved.name, param: resolved.param, value: copySnapshotValue(value) });
      } catch (err) {
        stats.snapshotErrors += 1;
      }
    }
    stats.snapshotCaptures += 1;
    return freezeSnapshotList(saved);
  }

  function restoreEntry(entry) {
    const { name, param, value } = entry;
    if (BOOLEAN_CAPABILITIES.has(name)) {
      if (value) gl.enable(param);
      else gl.disable(param);
      return;
    }
    switch (name) {
      case 'FRAMEBUFFER_BINDING':
        gl.bindFramebuffer(glConst(gl, 'FRAMEBUFFER'), value);
        return;
      case 'VIEWPORT':
        if (value && typeof value.length === 'number' && value.length >= 4) {
          gl.viewport(value[0], value[1], value[2], value[3]);
          return;
        }
        throw new Error('GL state guard cannot restore VIEWPORT: invalid snapshot value');
      case 'COLOR_WRITEMASK':
        if (value && typeof value.length === 'number' && value.length >= 4) {
          gl.colorMask(!!value[0], !!value[1], !!value[2], !!value[3]);
          return;
        }
        throw new Error('GL state guard cannot restore COLOR_WRITEMASK: invalid snapshot value');
      case 'DEPTH_WRITEMASK':
        gl.depthMask(!!value);
        return;
      default:
        throw new Error(`GL state guard cannot restore parameter ${name}: unsupported WebGL2 parameter`);
    }
  }

  function restoreBlendFactors(blendSaved) {
    const values = BLEND_FACTOR_NAMES.map((name) => blendSaved.get(name));
    const missingIndex = values.indexOf(undefined);
    if (missingIndex >= 0) {
      throw new Error(
        `GL state guard cannot restore blend factor ${BLEND_FACTOR_NAMES[missingIndex]}: snapshot value missing`,
      );
    }
    if (typeof gl.blendFuncSeparate !== 'function') {
      throw new TypeError('GL state guard cannot restore blend factors: blendFuncSeparate unavailable');
    }
    gl.blendFuncSeparate(values[0], values[1], values[2], values[3]);
  }

  function restoreSnapshot(saved) {
    stats.snapshotRestores += 1;
    const errors = [];
    let length = 0;
    try {
      length = saved.length;
    } catch (error) {
      errors.push({ name: 'SNAPSHOT_ENTRY', param: null, error });
    }
    if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) length = 0;
    length = Math.floor(length);
    const records = [];
    for (let i = 0; i < length; i += 1) {
      try {
        records.push({ entry: saved[i], error: null });
      } catch (error) {
        records.push({ entry: null, error });
      }
    }
    const blendSaved = new Map();
    for (const record of records) {
      if (record.error) continue;
      try {
        const { entry } = record;
        if (entry && BLEND_FACTOR_SET.has(entry.name)) blendSaved.set(entry.name, entry.value);
      } catch (error) {
        if (!record.error) record.error = error;
      }
    }
    let blendRestored = false;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (record.error) {
        errors.push({ name: 'SNAPSHOT_ENTRY', param: null, error: record.error });
        continue;
      }
      const { entry } = record;
      let name;
      try {
        name = entry ? entry.name : undefined;
      } catch (error) {
        errors.push({ name: 'SNAPSHOT_ENTRY', param: null, error });
        continue;
      }
      if (BLEND_FACTOR_SET.has(name)) {
        if (blendRestored) continue;
        blendRestored = true;
        try {
          restoreBlendFactors(blendSaved);
        } catch (error) {
          errors.push({ name: 'BLEND_FACTORS', param: null, error });
        }
        continue;
      }
      try {
        restoreEntry(entry);
      } catch (error) {
        let param = null;
        try {
          param = entry ? entry.param : null;
        } catch {
          param = null;
        }
        errors.push({ name: typeof name === 'string' ? name : 'SNAPSHOT_ENTRY', param, error });
      }
    }
    if (errors.length > 0) {
      stats.restoreErrors += errors.length;
      const names = errors.map((entry) => entry.name).join(', ');
      const aggregate = new Error(
        `GL state guard failed to restore ${errors.length} parameter(s): ${names}`,
      );
      aggregate.name = 'GlStateRestoreError';
      aggregate.code = 'GL_STATE_RESTORE_ERRORS';
      aggregate.errors = errors;
      throw aggregate;
    }
  }

  function applyUiState() {
    const width = resolveDim(gl, safeGet(options, 'width'), 'drawingBufferWidth', 'width');
    const height = resolveDim(gl, safeGet(options, 'height'), 'drawingBufferHeight', 'height');
    gl.viewport(0, 0, width, height);
    gl.disable(glConst(gl, 'DEPTH_TEST'));
    gl.disable(glConst(gl, 'CULL_FACE'));
    if (stencilFlag) {
      gl.disable(glConst(gl, 'STENCIL_TEST'));
    }
    gl.enable(glConst(gl, 'BLEND'));
    gl.blendFuncSeparate(
      glConst(gl, 'ONE'),
      glConst(gl, 'ONE_MINUS_SRC_ALPHA'),
      glConst(gl, 'ONE'),
      glConst(gl, 'ONE_MINUS_SRC_ALPHA'),
    );
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.bindFramebuffer(glConst(gl, 'FRAMEBUFFER'), null);
  }

  function beforeUiPass() {
    stats.beforeCount += 1;
    const saved = captureSnapshot();
    stack.push(saved);
    try {
      applyUiState();
    } catch (err) {
      // Apply failed partway: drop this snapshot from the stack so isActive()
      // does not report a pass that never fully entered, then best-effort
      // restore the pre-pass state so the operations that already ran do not
      // leak UI state into the session, and propagate the apply error.
      const idx = stack.lastIndexOf(saved);
      if (idx >= 0) stack.splice(idx, 1);
      try {
        restoreSnapshot(saved);
      } catch {
        // 恢复失败不掩盖原始 apply 异常；失败项已计入 stats.restoreErrors
      }
      throw err;
    }
    return saved;
  }

  function afterUiPass(savedArg) {
    stats.afterCount += 1;
    let saved;
    if (arguments.length === 0 || savedArg === undefined) {
      saved = stack.pop() || [];
    } else if (Array.isArray(savedArg)) {
      const idx = stack.lastIndexOf(savedArg);
      if (idx >= 0) stack.splice(idx, 1);
      saved = savedArg;
    } else {
      throw new TypeError('GlStateGuard.afterUiPass requires a snapshot array or no argument');
    }
    restoreSnapshot(saved);
    return saved;
  }

  function recordTiming(elapsed) {
    stats.lastRunMs = elapsed;
    stats.totalRunMs += elapsed;
    if (stats.maxRunMs === null || elapsed > stats.maxRunMs) stats.maxRunMs = elapsed;
  }

  function runUiPass(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('GlStateGuard.runUiPass requires a callback function');
    }
    let start = 0;
    try {
      start = clock();
    } catch {
      start = 0;
    }
    const saved = beforeUiPass();
    stats.uiPassCount += 1;
    let result;
    let callbackError = null;
    let hasCallbackError = false;
    try {
      result = callback(gl);
    } catch (err) {
      callbackError = err;
      hasCallbackError = true;
    }
    let elapsed = 0;
    try {
      elapsed = clock() - start;
    } catch {
      elapsed = 0;
    }
    if (typeof elapsed === 'number' && Number.isFinite(elapsed)) {
      recordTiming(Math.max(0, elapsed));
    } else {
      try {
        recordTiming(0);
      } catch {
        // timing bookkeeping never blocks restore or the callback result
      }
    }
    if (hasCallbackError) {
      stats.failures += 1;
      try {
        afterUiPass(saved);
      } catch (restoreErr) {
        // 业务异常优先抛出；失败项已由 restoreSnapshot 逐项记入 stats.restoreErrors，其余参数已恢复
      }
      throw callbackError;
    }
    afterUiPass(saved);
    return result;
  }

  const STAT_KEYS = Object.freeze([
    'uiPassCount',
    'beforeCount',
    'afterCount',
    'snapshotCaptures',
    'snapshotRestores',
    'snapshotErrors',
    'restoreErrors',
    'failures',
    'lastRunMs',
    'totalRunMs',
    'maxRunMs',
  ]);

  function getStats() {
    const snapshot = {};
    for (const key of STAT_KEYS) snapshot[key] = stats[key];
    snapshot.activeDepth = stack.length;
    return snapshot;
  }

  function resetStats() {
    stats.uiPassCount = 0;
    stats.beforeCount = 0;
    stats.afterCount = 0;
    stats.snapshotCaptures = 0;
    stats.snapshotRestores = 0;
    stats.snapshotErrors = 0;
    stats.restoreErrors = 0;
    stats.failures = 0;
    stats.lastRunMs = null;
    stats.totalRunMs = 0;
    stats.maxRunMs = null;
  }

  return {
    gl,
    beforeUiPass,
    afterUiPass,
    runUiPass,
    getStats,
    resetStats,
    isActive: () => stack.length > 0,
  };
}
