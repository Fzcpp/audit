/**
 * `window.__audit` 只读诊断契约（供独立视觉门与性能门读取）。
 *
 * 诚实性红线：
 * - 绝不供引擎自报 `occluded` 豁免作弊——`renderedRuns` 任一项只要带有 `occluded` 字段即判校验失败；
 *   遮挡关系必须由独立视觉门根据 `rect` / 截图 / 像素自行计算。
 * - `lastFrame` 与 `timing` 中未采样 / 未测得的耗时字段必须写 `null`，**禁止**用 `0` 冒充缺失采样，
 *   也不得省略字段（字段必须存在，值为有限非负 number 或 null）。
 * - `bootPrewarmMs` 单列披露，不混入分包游戏首次挂载读数。
 */

export const AUDIT_GLOBAL_NAME = '__audit';
export const AUDIT_ENGINE_TAG = 'air-native';

export const DIAGNOSTIC_REQUIRED_FIELDS = Object.freeze([
  'engine',
  'ready',
  'frameCount',
  'layoutCount',
  'drawnBoxes',
  'drawnTextRuns',
  'drawnGlyphs',
  'drawCalls',
  'nonBlankSample',
  'renderedRuns',
  'lastFrame',
  'timing',
]);

export const LAST_FRAME_REQUIRED_FIELDS = Object.freeze([
  'frameMs',
  'layoutMs',
  'buildMs',
  'uploadMs',
  'drawMs',
  'instanceCount',
  'drawCalls',
  'textureUploads',
]);

export const LAST_FRAME_TIMING_FIELDS = Object.freeze([
  'frameMs',
  'layoutMs',
  'buildMs',
  'uploadMs',
  'drawMs',
]);

export const TIMING_REQUIRED_FIELDS = Object.freeze([
  'bootPrewarmMs',
  'mountMs',
  'firstFrameMs',
]);

export const RENDERED_RUN_KINDS = Object.freeze(['box', 'text', 'image']);

const DIAGNOSTICS_ERROR_CODES = Object.freeze({
  READ_FAILED: 'ERR_DIAGNOSTICS_READ_FAILED',
  HAS_OWN_FAILED: 'ERR_DIAGNOSTICS_HAS_OWN_FAILED',
  HAS_FAILED: 'ERR_DIAGNOSTICS_HAS_FAILED',
  INSPECT_FAILED: 'ERR_DIAGNOSTICS_INSPECT_FAILED',
});

class DiagnosticsContractError extends Error {
  constructor(message, code, cause, details) {
    super(message);
    this.name = 'DiagnosticsContractError';
    this.code = code;
    this.cause = cause;
    if (details !== undefined) this.details = details;
  }
}

function isArrayChecked(value, path) {
  try {
    return Array.isArray(value);
  } catch (err) {
    throw new DiagnosticsContractError(
      `failed to inspect array type for ${path}`,
      DIAGNOSTICS_ERROR_CODES.INSPECT_FAILED,
      err,
      { field: path, operation: 'Array.isArray' },
    );
  }
}

function isPlainObjectLike(v, path) {
  return v !== null && typeof v === 'object' && !isArrayChecked(v, path);
}

function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}

function isNullableNonNegNumber(v) {
  return v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
}

function readProperty(obj, key, path) {
  try {
    return obj[key];
  } catch (err) {
    throw new DiagnosticsContractError(
      `failed to read diagnostics field ${path}`,
      DIAGNOSTICS_ERROR_CODES.READ_FAILED,
      err,
      { field: path, operation: 'get' },
    );
  }
}

function hasOwnField(obj, key, path) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch (err) {
    throw new DiagnosticsContractError(
      `failed to inspect own diagnostics field ${path}`,
      DIAGNOSTICS_ERROR_CODES.HAS_OWN_FAILED,
      err,
      { field: path, operation: 'hasOwnProperty' },
    );
  }
}

function hasField(obj, key, path) {
  try {
    return key in obj;
  } catch (err) {
    throw new DiagnosticsContractError(
      `failed to check diagnostics field ${path}`,
      DIAGNOSTICS_ERROR_CODES.HAS_FAILED,
      err,
      { field: path, operation: 'in' },
    );
  }
}

function describeValue(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'bigint') return `${v.toString()}n`;
  if (typeof v === 'symbol') return v.toString();
  if (typeof v === 'function') return '[function]';
  if (v !== null && typeof v === 'object') return isArrayChecked(v, 'engine') ? '[array]' : '[object]';
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch (err) {
    throw new DiagnosticsContractError(
      'failed to serialize diagnostics value description',
      DIAGNOSTICS_ERROR_CODES.INSPECT_FAILED,
      err,
    );
  }
}

/**
 * 纯函数：校验 window.__audit 诊断快照。
 * 非异常性的字段缺失或类型不符（含 BigInt、循环引用、Symbol、非法数值等）返回结构化 `{ ok:false, errors }`；
 * 抛错的 getter、Proxy 陷阱异常、已撤销 Proxy 等内部/宿主异常按 ADR-037/038 fail-closed 抛带 `code`、`cause`
 * 与 `details.field` 的 DiagnosticsContractError，绝不吞错伪装为普通校验失败或放行。
 * @param {any} snap
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateDiagnosticsSnapshot(snap) {
  const errors = [];
  if (!isPlainObjectLike(snap, 'snapshot')) {
    return { ok: false, errors: ['snapshot must be a non-null object'] };
  }

  const fields = {};
  for (const key of DIAGNOSTIC_REQUIRED_FIELDS) {
    const value = readProperty(snap, key, key);
    fields[key] = value;
    if (!hasOwnField(snap, key, key) || value === undefined) {
      errors.push(`missing required field: ${key}`);
    }
  }

  if (fields.engine !== AUDIT_ENGINE_TAG) {
    errors.push(`engine must be "${AUDIT_ENGINE_TAG}", got ${describeValue(fields.engine)}`);
  }
  if (typeof fields.ready !== 'boolean') {
    errors.push('ready must be boolean');
  }

  for (const key of ['frameCount', 'layoutCount', 'drawnBoxes', 'drawnTextRuns', 'drawnGlyphs', 'drawCalls']) {
    if (!isNonNegInt(fields[key])) {
      errors.push(`${key} must be an integer >= 0`);
    }
  }

  if (!isPlainObjectLike(fields.nonBlankSample, 'nonBlankSample')) {
    errors.push('nonBlankSample must be an object');
  } else {
    const r = readProperty(fields.nonBlankSample, 'alphaPixelRatio', 'nonBlankSample.alphaPixelRatio');
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 1) {
      errors.push('nonBlankSample.alphaPixelRatio must be a finite number in [0, 1]');
    }
  }

  if (!isArrayChecked(fields.renderedRuns, 'renderedRuns')) {
    errors.push('renderedRuns must be an array');
  } else {
    const runsLength = readProperty(fields.renderedRuns, 'length', 'renderedRuns.length');
    if (!Number.isInteger(runsLength) || runsLength < 0) {
      errors.push('renderedRuns must be an array');
    } else {
      for (let i = 0; i < runsLength; i++) {
        const runPath = `renderedRuns[${i}]`;
        const run = readProperty(fields.renderedRuns, i, runPath);
        if (!isPlainObjectLike(run, runPath)) {
          errors.push(`${runPath} must be an object`);
          continue;
        }
        const kind = readProperty(run, 'kind', `${runPath}.kind`);
        if (!RENDERED_RUN_KINDS.includes(kind)) {
          errors.push(`${runPath}.kind must be "box"|"text"|"image"`);
        }
        const rect = readProperty(run, 'rect', `${runPath}.rect`);
        if (!isArrayChecked(rect, `${runPath}.rect`) || readProperty(rect, 'length', `${runPath}.rect.length`) !== 4) {
          errors.push(`${runPath}.rect must be [x, y, w, h] of 4 finite numbers`);
        } else {
          let rectOk = true;
          for (let j = 0; j < 4; j++) {
            const n = readProperty(rect, j, `${runPath}.rect[${j}]`);
            if (typeof n !== 'number' || !Number.isFinite(n)) {
              rectOk = false;
              break;
            }
          }
          if (!rectOk) {
            errors.push(`${runPath}.rect must be [x, y, w, h] of 4 finite numbers`);
          }
        }
        const text = readProperty(run, 'text', `${runPath}.text`);
        if (text !== undefined && typeof text !== 'string') {
          errors.push(`${runPath}.text must be a string when present`);
        }
        if (!isNonNegInt(readProperty(run, 'instanceIndex', `${runPath}.instanceIndex`))) {
          errors.push(`${runPath}.instanceIndex must be an integer >= 0`);
        }
        if (hasField(run, 'occluded', `${runPath}.occluded`)) {
          errors.push(`${runPath} must not carry self-reported 'occluded' (gates compute occlusion independently)`);
        }
      }
    }
  }

  if (!isPlainObjectLike(fields.lastFrame, 'lastFrame')) {
    errors.push('lastFrame must be an object');
  } else {
    const lastFrame = fields.lastFrame;
    const lastFrameFields = {};
    for (const key of LAST_FRAME_REQUIRED_FIELDS) {
      const path = `lastFrame.${key}`;
      const value = readProperty(lastFrame, key, path);
      lastFrameFields[key] = value;
      if (!hasOwnField(lastFrame, key, path) || value === undefined) {
        errors.push(`lastFrame.${key} must be present (use null when unmeasured, never omit)`);
      }
    }
    for (const key of LAST_FRAME_TIMING_FIELDS) {
      if (!isNullableNonNegNumber(lastFrameFields[key])) {
        errors.push(`lastFrame.${key} must be null or a finite number >= 0`);
      }
    }
    for (const key of ['instanceCount', 'drawCalls', 'textureUploads']) {
      if (!isNonNegInt(lastFrameFields[key])) {
        errors.push(`lastFrame.${key} must be an integer >= 0`);
      }
    }
  }

  if (!isPlainObjectLike(fields.timing, 'timing')) {
    errors.push('timing must be an object');
  } else {
    const timing = fields.timing;
    for (const key of TIMING_REQUIRED_FIELDS) {
      const path = `timing.${key}`;
      const value = readProperty(timing, key, path);
      if (!hasOwnField(timing, key, path) || !isNullableNonNegNumber(value)) {
        errors.push(`timing.${key} must be present and either null or a finite number >= 0`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
