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

/**
 * 纯函数：校验 window.__audit 诊断快照。
 * @param {any} snap
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateDiagnosticsSnapshot(snap) {
  const errors = [];
  if (!isPlainObjectLike(snap)) {
    return { ok: false, errors: ['snapshot must be a non-null object'] };
  }

  for (const key of DIAGNOSTIC_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(snap, key) || snap[key] === undefined) {
      errors.push(`missing required field: ${key}`);
    }
  }

  if (snap.engine !== AUDIT_ENGINE_TAG) {
    errors.push(`engine must be "${AUDIT_ENGINE_TAG}", got ${JSON.stringify(snap.engine)}`);
  }
  if (typeof snap.ready !== 'boolean') {
    errors.push('ready must be boolean');
  }

  for (const key of ['frameCount', 'layoutCount', 'drawnBoxes', 'drawnTextRuns', 'drawnGlyphs', 'drawCalls']) {
    if (!isNonNegInt(snap[key])) {
      errors.push(`${key} must be an integer >= 0`);
    }
  }

  if (!isPlainObjectLike(snap.nonBlankSample)) {
    errors.push('nonBlankSample must be an object');
  } else {
    const r = snap.nonBlankSample.alphaPixelRatio;
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 1) {
      errors.push('nonBlankSample.alphaPixelRatio must be a finite number in [0, 1]');
    }
  }

  if (!Array.isArray(snap.renderedRuns)) {
    errors.push('renderedRuns must be an array');
  } else {
    for (let i = 0; i < snap.renderedRuns.length; i++) {
      const run = snap.renderedRuns[i];
      if (!isPlainObjectLike(run)) {
        errors.push(`renderedRuns[${i}] must be an object`);
        continue;
      }
      if (!RENDERED_RUN_KINDS.includes(run.kind)) {
        errors.push(`renderedRuns[${i}].kind must be "box"|"text"|"image"`);
      }
      if (!Array.isArray(run.rect) || run.rect.length !== 4 || !run.rect.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        errors.push(`renderedRuns[${i}].rect must be [x, y, w, h] of 4 finite numbers`);
      }
      if (run.text !== undefined && typeof run.text !== 'string') {
        errors.push(`renderedRuns[${i}].text must be a string when present`);
      }
      if (!isNonNegInt(run.instanceIndex)) {
        errors.push(`renderedRuns[${i}].instanceIndex must be an integer >= 0`);
      }
      if ('occluded' in run) {
        errors.push(`renderedRuns[${i}] must not carry self-reported 'occluded' (gates compute occlusion independently)`);
      }
    }
  }

  if (!isPlainObjectLike(snap.lastFrame)) {
    errors.push('lastFrame must be an object');
  } else {
    for (const key of LAST_FRAME_REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(snap.lastFrame, key) || snap.lastFrame[key] === undefined) {
        errors.push(`lastFrame.${key} must be present (use null when unmeasured, never omit)`);
      }
    }
    for (const key of LAST_FRAME_TIMING_FIELDS) {
      if (!isNullableNonNegNumber(snap.lastFrame[key])) {
        errors.push(`lastFrame.${key} must be null or a finite number >= 0`);
      }
    }
    for (const key of ['instanceCount', 'drawCalls', 'textureUploads']) {
      if (!isNonNegInt(snap.lastFrame[key])) {
        errors.push(`lastFrame.${key} must be an integer >= 0`);
      }
    }
  }

  if (!isPlainObjectLike(snap.timing)) {
    errors.push('timing must be an object');
  } else {
    for (const key of TIMING_REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(snap.timing, key) || !isNullableNonNegNumber(snap.timing[key])) {
        errors.push(`timing.${key} must be present and either null or a finite number >= 0`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
