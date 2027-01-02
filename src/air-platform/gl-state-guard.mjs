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
 * 可选快照：默认对 SNAPSHOT_PARAMS 逐个 getParameter 保存，afterUiPass 时只调用真实 WebGL2 API 恢复：
 * - 布尔开关（BLEND、CULL_FACE、DEPTH_TEST、STENCIL_TEST、SCISSOR_TEST、RASTERIZER_DISCARD 等）→
 *   `value ? gl.enable(param) : gl.disable(param)`
 * - BLEND_SRC_RGB / BLEND_DST_RGB / BLEND_SRC_ALPHA / BLEND_DST_ALPHA → 合并为一次 `gl.blendFuncSeparate`；
 *   只快照其中任意一个因子时会自动补采同组 4 个因子，保证可完整恢复
 * - FRAMEBUFFER_BINDING→bindFramebuffer、VIEWPORT→viewport、COLOR_WRITEMASK→colorMask、
 *   DEPTH_WRITEMASK→depthMask
 * ADR-037 零容错零回退：快照 getParameter 失败抛出 code='GL_STATE_SNAPSHOT_CAPTURE_FAILED'（带 cause）的
 * typed error（缺失 getParameter 抛 code='GL_STATE_GET_PARAMETER_UNAVAILABLE' 的 TypeError），绝不跳过参数继续；
 * gl 常量 / options / drawingBuffer / canvas / clock getter 抛错直接向上传播，绝不回退内置表或默认值。
 * 恢复阶段仍逐项尝试以恢复其余参数，任何失败收集后统一抛出聚合错误
 * （name='GlStateRestoreError'、code='GL_STATE_RESTORE_ERRORS'、cause=首个失败、errors=[{name,param,error}]），
 * `stats.restoreErrors` 按失败项累计；beforeUiPass apply 失败若恢复也失败，抛
 * code='GL_STATE_APPLY_AND_RESTORE_FAILED'（cause=apply 错误、restoreError=恢复聚合错误）。
 * WebGL2RenderingContext 没有 setParameter，本模块不依赖任何非标准接口。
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

const BLEND_FACTOR_NAMES = Object.freeze([
  'BLEND_SRC_RGB',
  'BLEND_DST_RGB',
  'BLEND_SRC_ALPHA',
  'BLEND_DST_ALPHA',
]);

const EMPTY_SNAPSHOT = Object.freeze([]);

function isBlendFactorName(name) {
  return name === 'BLEND_SRC_RGB'
    || name === 'BLEND_DST_RGB'
    || name === 'BLEND_SRC_ALPHA'
    || name === 'BLEND_DST_ALPHA';
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function readRequiredOption(options, key) {
  try {
    return options[key];
  } catch (err) {
    throw Object.assign(
      new TypeError(`createGlStateGuard requires options.${key} to be readable`, { cause: err }),
      { code: 'GL_STATE_OPTIONS_UNREADABLE' },
    );
  }
}

function glConst(gl, name) {
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
    return hasOwn(GL_CONSTANT_VALUES, name) ? GL_CONSTANT_VALUES[name] : undefined;
  }
  const known = hasOwn(GL_CONSTANT_VALUES, name);
  const onGl = gl ? gl[name] : undefined;
  if (onGl !== undefined) {
    if (known) return onGl;
    let obj = gl;
    while (obj && obj !== Object.prototype) {
      if (hasOwn(obj, name)) return onGl;
      obj = Object.getPrototypeOf(obj);
    }
    return undefined;
  }
  return known ? GL_CONSTANT_VALUES[name] : undefined;
}

function copySnapshotValue(value) {
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) copy[i] = value[i];
    return copy;
  }
  if (ArrayBuffer.isView(value)) return Array.prototype.slice.call(value);
  return value;
}

function freezeSnapshotList(saved) {
  for (let i = 0, len = saved.length; i < len; i += 1) {
    const entry = saved[i];
    if (entry !== null && typeof entry === 'object') {
      const value = entry.value;
      if (value !== null && typeof value === 'object') {
        Object.freeze(value);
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
  const fromGl = finiteDim(gl[glField]);
  if (fromGl !== null) return fromGl;
  const canvas = gl.canvas;
  const fromCanvas = finiteDim(canvas ? canvas[canvasField] : undefined);
  if (fromCanvas !== null) return fromCanvas;
  return 0;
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

  let cachedResolvedList = null;

  function getResolvedList() {
    if (cachedResolvedList !== null) return cachedResolvedList;
    const resolvedList = [];
    const seen = new Set();
    let needsBlendGroup = false;
    for (let i = 0, len = snapshotEntries.length; i < len; i += 1) {
      const resolved = paramFor(snapshotEntries[i]);
      if (!resolved || seen.has(resolved.param)) continue;
      seen.add(resolved.param);
      resolvedList.push(resolved);
      if (isBlendFactorName(resolved.name)) needsBlendGroup = true;
    }
    if (needsBlendGroup) {
      for (let i = 0; i < BLEND_FACTOR_NAMES.length; i += 1) {
        const resolved = paramFor(BLEND_FACTOR_NAMES[i]);
        if (!resolved || seen.has(resolved.param)) continue;
        seen.add(resolved.param);
        resolvedList.push(resolved);
      }
    }
    cachedResolvedList = resolvedList;
    return resolvedList;
  }

  function captureSnapshot() {
    if (!snapshotEntries) return EMPTY_SNAPSHOT;
    const resolvedList = getResolvedList();
    const count = resolvedList.length;
    if (count === 0) {
      stats.snapshotCaptures += 1;
      return EMPTY_SNAPSHOT;
    }
    const getParameter = gl.getParameter;
    if (typeof getParameter !== 'function') {
      stats.snapshotErrors += count;
      throw Object.assign(
        new TypeError('GL state guard cannot capture snapshot: gl.getParameter is unavailable'),
        { code: 'GL_STATE_GET_PARAMETER_UNAVAILABLE' },
      );
    }
    const saved = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const resolved = resolvedList[i];
      let value;
      try {
        value = getParameter.call(gl, resolved.param);
      } catch (err) {
        stats.snapshotErrors += 1;
        throw Object.assign(
          new Error(`GL state guard failed to read GL parameter ${resolved.name} (${resolved.param}): ${err && err.message ? err.message : String(err)}`, { cause: err }),
          { code: 'GL_STATE_SNAPSHOT_CAPTURE_FAILED', param: resolved.param, paramName: resolved.name },
        );
      }
      saved[i] = { name: resolved.name, param: resolved.param, value: copySnapshotValue(value) };
    }
    stats.snapshotCaptures += 1;
    return freezeSnapshotList(saved);
  }

  function restoreEntry(entry) {
    const { name, param, value } = entry;
    switch (name) {
      case 'BLEND':
      case 'CULL_FACE':
      case 'DEPTH_TEST':
      case 'STENCIL_TEST':
      case 'SCISSOR_TEST':
      case 'DITHER':
      case 'POLYGON_OFFSET_FILL':
      case 'SAMPLE_ALPHA_TO_COVERAGE':
      case 'SAMPLE_COVERAGE':
      case 'RASTERIZER_DISCARD':
        if (value) gl.enable(param);
        else gl.disable(param);
        return;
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

  function restoreBlendFactors(srcRgb, dstRgb, srcAlpha, dstAlpha) {
    if (srcRgb === undefined) {
      throw new Error('GL state guard cannot restore blend factor BLEND_SRC_RGB: snapshot value missing');
    }
    if (dstRgb === undefined) {
      throw new Error('GL state guard cannot restore blend factor BLEND_DST_RGB: snapshot value missing');
    }
    if (srcAlpha === undefined) {
      throw new Error('GL state guard cannot restore blend factor BLEND_SRC_ALPHA: snapshot value missing');
    }
    if (dstAlpha === undefined) {
      throw new Error('GL state guard cannot restore blend factor BLEND_DST_ALPHA: snapshot value missing');
    }
    if (typeof gl.blendFuncSeparate !== 'function') {
      throw new TypeError('GL state guard cannot restore blend factors: blendFuncSeparate unavailable');
    }
    gl.blendFuncSeparate(srcRgb, dstRgb, srcAlpha, dstAlpha);
  }

  function restoreSnapshot(saved) {
    stats.snapshotRestores += 1;
    let errors = null;
    let length = 0;
    try {
      length = saved.length;
    } catch (error) {
      errors = [{ name: 'SNAPSHOT_ENTRY', param: null, error }];
    }
    if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) length = 0;
    length = Math.floor(length);
    let recordErrors = null;
    if (length === 0) {
      if (errors !== null) {
        stats.restoreErrors += errors.length;
        throwRestoreAggregate(errors);
      }
      return;
    }
    if (Array.isArray(saved) && Object.isFrozen(saved)) {
      for (let i = 0; i < length; i += 1) {
        const entry = saved[i];
        if (entry !== null && typeof entry === 'object' && Object.isFrozen(entry)) continue;
        recordErrors = new Array(length);
        break;
      }
    } else {
      recordErrors = new Array(length);
    }
    const entries = new Array(length);
    for (let i = 0; i < length; i += 1) {
      try {
        entries[i] = saved[i];
      } catch (error) {
        entries[i] = null;
        if (recordErrors === null) recordErrors = new Array(length);
        recordErrors[i] = error;
      }
    }
    let blendSrcRgb;
    let blendDstRgb;
    let blendSrcAlpha;
    let blendDstAlpha;
    for (let i = 0; i < length; i += 1) {
      if (recordErrors !== null && recordErrors[i]) continue;
      try {
        const entry = entries[i];
        if (entry !== null && typeof entry === 'object') {
          const blendName = entry.name;
          if (isBlendFactorName(blendName)) {
            const blendValue = entry.value;
            if (blendName === 'BLEND_SRC_RGB') blendSrcRgb = blendValue;
            else if (blendName === 'BLEND_DST_RGB') blendDstRgb = blendValue;
            else if (blendName === 'BLEND_SRC_ALPHA') blendSrcAlpha = blendValue;
            else blendDstAlpha = blendValue;
          }
        }
      } catch (error) {
        if (recordErrors === null) recordErrors = new Array(length);
        if (!recordErrors[i]) recordErrors[i] = error;
      }
    }
    let blendRestored = false;
    for (let i = length - 1; i >= 0; i -= 1) {
      if (recordErrors !== null && recordErrors[i]) {
        if (errors === null) errors = [];
        errors.push({ name: 'SNAPSHOT_ENTRY', param: null, error: recordErrors[i] });
        continue;
      }
      const entry = entries[i];
      let name;
      try {
        name = entry ? entry.name : undefined;
      } catch (error) {
        if (errors === null) errors = [];
        errors.push({ name: 'SNAPSHOT_ENTRY', param: null, error });
        continue;
      }
      if (isBlendFactorName(name)) {
        if (blendRestored) continue;
        blendRestored = true;
        try {
          restoreBlendFactors(blendSrcRgb, blendDstRgb, blendSrcAlpha, blendDstAlpha);
        } catch (error) {
          if (errors === null) errors = [];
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
        } catch (paramErr) {
          if (errors === null) errors = [];
          errors.push({ name: 'SNAPSHOT_ENTRY', param: null, error: paramErr });
          continue;
        }
        if (errors === null) errors = [];
        errors.push({ name: typeof name === 'string' ? name : 'SNAPSHOT_ENTRY', param, error });
      }
    }
    if (errors !== null && errors.length > 0) {
      throwRestoreAggregate(errors);
    }
  }

  function throwRestoreAggregate(errors) {
    stats.restoreErrors += errors.length;
    const names = errors.map((entry) => entry.name).join(', ');
    const aggregate = new Error(
      `GL state guard failed to restore ${errors.length} parameter(s): ${names}`,
      { cause: errors[0].error },
    );
    aggregate.name = 'GlStateRestoreError';
    aggregate.code = 'GL_STATE_RESTORE_ERRORS';
    aggregate.errors = errors;
    throw aggregate;
  }

  function applyUiState() {
    const width = resolveDim(gl, options.width, 'drawingBufferWidth', 'width');
    const height = resolveDim(gl, options.height, 'drawingBufferHeight', 'height');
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
      const idx = stack.lastIndexOf(saved);
      if (idx >= 0) stack.splice(idx, 1);
      try {
        restoreSnapshot(saved);
      } catch (restoreErr) {
        throw Object.assign(
          new Error(`GL state guard apply failed and state restore failed: ${err && err.message ? err.message : String(err)}`, { cause: err }),
          { code: 'GL_STATE_APPLY_AND_RESTORE_FAILED', restoreError: restoreErr },
        );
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
    const start = clock();
    const saved = beforeUiPass();
    stats.uiPassCount += 1;
    let result;
    try {
      result = callback(gl);
    } catch (err) {
      stats.failures += 1;
      try {
        afterUiPass(saved);
      } catch (restoreErr) {
        throw Object.assign(
          new Error(`GL state guard callback failed and state restore failed: ${err && err.message ? err.message : String(err)}`, { cause: err }),
          { code: 'GL_STATE_CALLBACK_AND_RESTORE_FAILED', restoreError: restoreErr },
        );
      }
      throw err;
    }
    try {
      const elapsed = clock() - start;
      recordTiming(typeof elapsed === 'number' && Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0);
    } finally {
      afterUiPass(saved);
    }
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
