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

function isPlainObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}

function isNullableNonNegNumber(v) {
  return v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
}

const READ_FAILED = Symbol('diagnostics-contract:read-failed');

function safeRead(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeHas(obj, key) {
  try {
    return key in obj;
  } catch {
    return false;
  }
}

function safeArrayRead(arr, index) {
  try {
    return arr[index];
  } catch {
    return READ_FAILED;
  }
}

function safeArrayLength(arr) {
  try {
    return arr.length;
  } catch {
    return READ_FAILED;
  }
}

function isArrayGuarded(v) {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

function isObjectGuarded(v) {
  try {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}

function describeValue(v) {
  if (v === READ_FAILED) return 'unreadable value';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'bigint') return `${v.toString()}n`;
  if (typeof v === 'symbol') return v.toString();
  if (typeof v === 'function') return '[function]';
  if (v !== null && typeof v === 'object') return Array.isArray(v) ? '[array]' : '[object]';
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return '[unserializable]';
  }
}

/**
 * 纯函数：校验 window.__audit 诊断快照。永不抛错——抛错的 getter / 代理、
 * BigInt 或循环引用等敌意输入一律转为结构化校验错误（绝不以异常冒充失败）。
 * @param {any} snap
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateDiagnosticsSnapshot(snap) {
  const errors = [];
  if (!isObjectGuarded(snap)) {
    return { ok: false, errors: ['snapshot must be a non-null object'] };
  }

  const fields = {};
  for (const key of DIAGNOSTIC_REQUIRED_FIELDS) {
    const value = safeRead(snap, key);
    fields[key] = value;
    if (!safeHasOwn(snap, key) || value === undefined || value === READ_FAILED) {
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

  if (!isObjectGuarded(fields.nonBlankSample)) {
    errors.push('nonBlankSample must be an object');
  } else {
    const r = safeRead(fields.nonBlankSample, 'alphaPixelRatio');
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 1) {
      errors.push('nonBlankSample.alphaPixelRatio must be a finite number in [0, 1]');
    }
  }

  if (!isArrayGuarded(fields.renderedRuns)) {
    errors.push('renderedRuns must be an array');
  } else {
    const runsLength = safeArrayLength(fields.renderedRuns);
    if (!Number.isInteger(runsLength) || runsLength < 0) {
      errors.push('renderedRuns must be an array');
    } else {
      for (let i = 0; i < runsLength; i++) {
        const run = safeArrayRead(fields.renderedRuns, i);
        if (!isObjectGuarded(run)) {
          errors.push(`renderedRuns[${i}] must be an object`);
          continue;
        }
        const kind = safeRead(run, 'kind');
        if (!RENDERED_RUN_KINDS.includes(kind)) {
          errors.push(`renderedRuns[${i}].kind must be "box"|"text"|"image"`);
        }
        const rect = safeRead(run, 'rect');
        if (!isArrayGuarded(rect) || safeArrayLength(rect) !== 4) {
          errors.push(`renderedRuns[${i}].rect must be [x, y, w, h] of 4 finite numbers`);
        } else {
          let rectOk = true;
          for (let j = 0; j < 4; j++) {
            const n = safeArrayRead(rect, j);
            if (typeof n !== 'number' || !Number.isFinite(n)) {
              rectOk = false;
              break;
            }
          }
          if (!rectOk) {
            errors.push(`renderedRuns[${i}].rect must be [x, y, w, h] of 4 finite numbers`);
          }
        }
        const text = safeRead(run, 'text');
        if (text !== undefined && typeof text !== 'string') {
          errors.push(`renderedRuns[${i}].text must be a string when present`);
        }
        if (!isNonNegInt(safeRead(run, 'instanceIndex'))) {
          errors.push(`renderedRuns[${i}].instanceIndex must be an integer >= 0`);
        }
        if (safeHas(run, 'occluded')) {
          errors.push(`renderedRuns[${i}] must not carry self-reported 'occluded' (gates compute occlusion independently)`);
        }
      }
    }
  }

  if (!isObjectGuarded(fields.lastFrame)) {
    errors.push('lastFrame must be an object');
  } else {
    const lastFrame = fields.lastFrame;
    const lastFrameFields = {};
    for (const key of LAST_FRAME_REQUIRED_FIELDS) {
      const value = safeRead(lastFrame, key);
      lastFrameFields[key] = value;
      if (!safeHasOwn(lastFrame, key) || value === undefined || value === READ_FAILED) {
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

  if (!isObjectGuarded(fields.timing)) {
    errors.push('timing must be an object');
  } else {
    const timing = fields.timing;
    for (const key of TIMING_REQUIRED_FIELDS) {
      const value = safeRead(timing, key);
      if (!safeHasOwn(timing, key) || !isNullableNonNegNumber(value)) {
        errors.push(`timing.${key} must be present and either null or a finite number >= 0`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
