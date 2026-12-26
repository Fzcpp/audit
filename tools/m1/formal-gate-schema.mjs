// M1 formal gate report dry-run schema (docs/06 §2.3/§8 M1, docs/01 INV-20).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
// The schema is the strict, canonical report shape for an M1 formal window
// report. Numeric thresholds live in src/perf-gate/evaluator.mjs (M1_THRESHOLDS)
// and are referenced here, never redefined or relaxed.

import { M1_THRESHOLDS, M1_GATE_IDS } from '../../src/perf-gate/evaluator.mjs';
import {
  M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS,
  M1_FORMAL_BOOT_PREWARM_TIMING_KEYS,
  validateM1BootPrewarmDisclosure,
} from './boot-prewarm-disclosure.mjs';

export const M1_FORMAL_SCHEMA_VERSION = 'audit-m1-formal-gate-report/1';
export const M1_FORMAL_REPORT_KIND = 'audit-m1-formal-gate-report';
export const M1_FORMAL_MILESTONE = 'M1';
// 正式 vsChrome 门只能对官方黄金语料（原版 Chrome 渲染同一游戏源码，M335
// official-golden-capture.mjs 的 OFFICIAL_GOLDEN_KIND 口径）求差；capture
// runner 自产的 dom-mirror 合成参考证据永远不得静默充当正式 golden。
export const M1_FORMAL_GOLDEN_KIND = 'official-golden';

export const M1_FORMAL_EVIDENCE_LAYER_KEYS = Object.freeze([
  'measured',
  'estimatedOrInference',
  'unverified',
]);

export const M1_FORMAL_REQUIRED_OUTER_META_FIELDS = Object.freeze([
  'drainTimedOut',
  'slotsBeforeLock',
  'preSlotsBeforeLock',
  'postSlotsBeforeRelease',
  'preChromeCount',
  'postChromeCount',
  'foreignChromeMax',
  'foreignAccountingConsistent',
  'lockCreatedByWrapper',
  'lockHeldThroughout',
  'lockMissingDuringRunCount',
  'outerLockMissingCount',
  'lockReleased',
  'lockExistsAfterRelease',
  'scriptExitCode',
  'pageErrorsTotal',
  'contextsOpenAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
  'contextTrackingValid',
  'probesPass',
  'preLockProbeRequired',
  'allLoadsOk',
  'maxLoadPctObserved',
  'functionalPass',
  'sampleCounts',
  'probes',
]);

export const M1_FORMAL_RENDER_SCALE_LIMITS = Object.freeze({
  maxRenderScale: 2,
  maxPixels: 2200000,
});

/**
 * 默认渲染倍率公式（与 docs/00 H2、typora src/page/boot.js computeRenderScaleFor 一致）：
 * s = min(2, max(1, dpr))；仅当 w*s*(h*s) 超 220 万像素预算时按 s *= 0.9 收缩。
 * 注意：极大视口下循环收缩结果可低于 1（与 boot.js 逐位一致），报告必须如实记录该值，
 * 不得自行下调；390×844（M1 目标视口）DPR1→1、DPR2→2 未触顶预算。
 * @param {{ dpr: number, width: number, height: number }} input
 * @returns {number}
 */
export function computeM1ExpectedRenderScale({ dpr, width, height }) {
  let s = Math.min(M1_FORMAL_RENDER_SCALE_LIMITS.maxRenderScale, Math.max(1, dpr));
  while (s > 1 && width * s * (height * s) > M1_FORMAL_RENDER_SCALE_LIMITS.maxPixels) s *= 0.9;
  return s;
}

export const M1_FORMAL_GATE_FIELDS = Object.freeze({
  coldMountFrameMs: Object.freeze({
    gateId: M1_GATE_IDS.coldMountFrameMs,
    path: 'coldMount.frameMs',
    op: '<=',
    limit: M1_THRESHOLDS.coldMountFrameMs,
  }),
  hudL1KernelStep: Object.freeze({
    gateId: M1_GATE_IDS.hudL1KernelStep,
    path: 'hudL1.kernelStep',
    op: '===',
    limit: M1_THRESHOLDS.hudL1.kernelStep,
  }),
  hudL1MeasureText: Object.freeze({
    gateId: M1_GATE_IDS.hudL1MeasureText,
    path: 'hudL1.measureText',
    op: '===',
    limit: M1_THRESHOLDS.hudL1.measureText,
  }),
  hudL1SlotJsMs: Object.freeze({
    gateId: M1_GATE_IDS.hudL1SlotJsMs,
    path: 'hudL1.slotJsMs',
    op: '<=',
    limit: M1_THRESHOLDS.hudL1.slotJsMs,
  }),
  maxBoxDelta: Object.freeze({
    gateId: M1_GATE_IDS.maxBoxDelta,
    path: 'box.maxBoxDelta',
    op: '<=',
    limit: M1_THRESHOLDS.box,
  }),
  vsChromePaint: Object.freeze({
    gateId: M1_GATE_IDS.vsChromePaint,
    path: 'vsChrome.paint',
    op: '<=',
    limit: M1_THRESHOLDS.vsChrome.paint,
  }),
  vsChromeBlob: Object.freeze({
    gateId: M1_GATE_IDS.vsChromeBlob,
    path: 'vsChrome.blob',
    op: '<=',
    limit: M1_THRESHOLDS.vsChrome.blob,
  }),
  vsChromeInkMass: Object.freeze({
    gateId: M1_GATE_IDS.vsChromeInkMass,
    path: 'vsChrome.inkMass',
    op: '<=',
    limit: M1_THRESHOLDS.vsChrome.inkMass,
  }),
  vsChromeInk: Object.freeze({
    gateId: M1_GATE_IDS.vsChromeInk,
    path: 'vsChrome.ink',
    op: '<=',
    limit: M1_THRESHOLDS.vsChrome.ink,
  }),
  irVsOldDeltaGt4: Object.freeze({
    gateId: M1_GATE_IDS.irVsOldDeltaGt4,
    path: 'irVsOld.deltaGt4',
    op: '===',
    limit: M1_THRESHOLDS.irVsOld.deltaGt4,
  }),
  irVsOldMaxDelta: Object.freeze({
    gateId: M1_GATE_IDS.irVsOldMaxDelta,
    path: 'irVsOld.maxDelta',
    op: '<=',
    limit: M1_THRESHOLDS.irVsOld.maxDelta,
  }),
  glDrawBattleNoBackdrop: Object.freeze({
    gateId: M1_GATE_IDS.glDrawBattleNoBackdrop,
    path: 'glDraw.battleNoBackdrop',
    op: '<=',
    limit: M1_THRESHOLDS.glDraw.battleNoBackdrop,
  }),
  glDrawBattleTwoBackdrops: Object.freeze({
    gateId: M1_GATE_IDS.glDrawBattleTwoBackdrops,
    path: 'glDraw.battleTwoBackdrops',
    op: '<=',
    limit: M1_THRESHOLDS.glDraw.battleTwoBackdrops,
  }),
  glDrawScrollPrebakedBackdrop: Object.freeze({
    gateId: M1_GATE_IDS.glDrawScrollPrebakedBackdrop,
    path: 'glDraw.scrollPrebakedBackdrop',
    op: '<=',
    limit: M1_THRESHOLDS.glDraw.scrollPrebakedBackdrop,
  }),
  glDrawScrollLiveBackdrop: Object.freeze({
    gateId: M1_GATE_IDS.glDrawScrollLiveBackdrop,
    path: 'glDraw.scrollLiveBackdrop',
    op: '<=',
    limit: M1_THRESHOLDS.glDraw.scrollLiveBackdrop,
  }),
  scrollDrawMsLiveBackdrop: Object.freeze({
    gateId: M1_GATE_IDS.scrollDrawMsLiveBackdrop,
    path: 'scroll.liveBackdrop.drawMsMean',
    op: '<=',
    limit: M1_THRESHOLDS.scrollDrawMsMean.liveBackdrop,
  }),
  scrollDrawMsPrebakedBackdrop: Object.freeze({
    gateId: M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
    path: 'scroll.prebakedBackdrop.drawMsMean',
    op: '<=',
    limit: M1_THRESHOLDS.scrollDrawMsMean.prebakedBackdrop,
  }),
});

const VERIFIED_FIELDS = [
  'schemaVersion',
  'kind',
  'milestone',
  'generatedAt',
  'windowValid',
  'exclusiveWindow',
  'capabilities',
  'capabilities.textRendering',
  'capabilities.sceneHasText',
  'textMode',
  'textMode.ink',
  'textMode.inkMass',
  'sceneKind',
  'sceneType',
  'pureVector',
  'vectorOnly',
  'hasText',
  'notApplicable',
  'inkApplicable',
  'inkMassApplicable',
  'vsChrome.inkApplicable',
  'vsChrome.inkMassApplicable',
  'outerMeta',
  ...M1_FORMAL_REQUIRED_OUTER_META_FIELDS.map((key) => `outerMeta.${key}`),
  'outerMeta.lockHeldThroughoutOuterRun',
  'outerMeta.probes.preWindow',
  'outerMeta.probes.preWindow.pass',
  'outerMeta.probes.preWindow.ratioValues',
  'outerMeta.probes.postWindow',
  'outerMeta.probes.postWindow.pass',
  'outerMeta.probes.postWindow.ratioValues',
  'outerMeta.probes.preLock',
  'outerMeta.probes.preLock.pass',
  'outerMeta.probes.preLock.maxDeviationPct',
  'outerMeta.probes.preLock.ratioValues',
  'outerMeta.postDriftRatio',
  'outerMeta.inLockPostDriftRatio',
  'outerMeta.outerPostDriftRatio',
  'outerMeta.sampleCounts.cold-deck',
  'outerMeta.sampleCounts.cold-battle',
  'outerMeta.sampleCounts.steady-deck',
  'outerMeta.sampleCounts.steady-battle',
  'environment',
  'environment.chrome.version',
  'environment.gpu',
  'environment.viewport',
  'environment.viewport.width',
  'environment.viewport.height',
  'environment.dprs',
  'evidenceLayers',
  'evidenceLayers.measured',
  'evidenceLayers.estimatedOrInference',
  'evidenceLayers.unverified',
  'disclosure',
  'disclosure.tierCounts',
  'disclosure.tierCounts.slotPatch',
  'disclosure.tierCounts.componentLocal',
  'disclosure.tierCounts.domFallback',
  'disclosure.tierCounts.pinnedL3',
  'disclosure.dprReadback',
  'disclosure.dprReadback.1',
  'disclosure.dprReadback.2',
  'disclosure.dprReadback.1.devicePixelRatio',
  'disclosure.dprReadback.1.renderScale',
  'disclosure.dprReadback.2.devicePixelRatio',
  'disclosure.dprReadback.2.renderScale',
  'disclosure.golden',
  'disclosure.golden.provenance',
  'disclosure.golden.goldenKind',
  'disclosure.glCounting',
  'disclosure.glCounting.source',
  'disclosure.glCounting.threeExcluded',
  'disclosure.glCounting.method',
  'disclosure.bootPrewarm',
  'disclosure.bootPrewarm.bootPrewarmMs',
  ...M1_FORMAL_BOOT_PREWARM_TIMING_KEYS.map((key) => `disclosure.bootPrewarm.timingsMs.${key}`),
  ...M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS.map((key) => `disclosure.bootPrewarm.negativeVerification.${key}`),
  'disclosure.bootPrewarm.boundary.includedIn20msGate',
  'disclosure.bootPrewarm.boundary.countedInColdMountSyncMs',
  'disclosure.bootPrewarm.boundary.completedBeforeFirstMount',
  'coldMount',
  'coldMount.frameMs',
  'coldMount.frameMs.max',
  'coldMount.frameMs.samples',
  'coldMount.rowT',
  'coldMount.wallToSettled',
  'coldMount.syncMs',
  'hudL1',
  'hudL1.kernelStep',
  'hudL1.measureText',
  'hudL1.slotJsMs',
  'hudL1.slotJsMs.median',
  'hudL1.slotJsMs.max',
  'hudL1.slotJsMs.samples',
  'box',
  'box.maxBoxDelta',
  'box.rectDiffCount',
  'box.onlyReference',
  'box.onlyAdapted',
  'vsChrome',
  'vsChrome.paint',
  'vsChrome.blob',
  'vsChrome.inkMass',
  'vsChrome.ink',
  'irVsOld',
  'irVsOld.deltaGt4',
  'irVsOld.maxDelta',
  'glDraw',
  'glDraw.battleNoBackdrop',
  'glDraw.battleTwoBackdrops',
  'glDraw.scrollPrebakedBackdrop',
  'glDraw.scrollLiveBackdrop',
  'scroll',
  'scroll.liveBackdrop.drawMsMean',
  'scroll.prebakedBackdrop.drawMsMean',
  'scroll.gpuMs',
  'scroll.frameIntervalP95',
];

export const M1_FORMAL_VERIFIED_FIELDS = Object.freeze(VERIFIED_FIELDS);

const UNREADABLE = Symbol('m1-formal-schema-unreadable');
const SAMPLE_COUNT_BLOCKS = Object.freeze(['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return UNREADABLE;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeNumber(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function readArray(value) {
  try {
    if (!Array.isArray(value)) return { ok: false, reason: 'not-array' };
    const len = value.length;
    if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) return { ok: false, reason: 'bad-length' };
    const items = [];
    for (let i = 0; i < len; i += 1) {
      const item = safeGet(value, i);
      if (item === UNREADABLE) return { ok: false, reason: 'unreadable' };
      items.push(item);
    }
    return { ok: true, len, items };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function describe(value) {
  if (value === UNREADABLE) return '[unreadable]';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function readField(obj, key, path, err) {
  if (!isPlainObject(obj)) return { present: false, unreadable: false };
  if (!hasOwn(obj, key)) return { present: false, unreadable: false };
  const value = safeGet(obj, key);
  if (value === UNREADABLE) {
    err(path, 'unreadable-field', `${path} 无法读取（getter 抛错）`);
    return { present: true, unreadable: true };
  }
  if (value === undefined) return { present: false, unreadable: false };
  return { present: true, unreadable: false, value };
}

function requireField(obj, key, path, err) {
  const field = readField(obj, key, path, err);
  if (!field.present) {
    if (!field.unreadable) err(path, 'missing-field', `缺少必需字段 ${path}`);
    return null;
  }
  if (field.unreadable) return null;
  return field;
}

function requireNumber(obj, key, path, predicate, typeDesc, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return false;
  if (!predicate(field.value)) {
    err(path, 'invalid-type', `${path} 必须为${typeDesc}（收到 ${describe(field.value)}）`);
    return false;
  }
  return true;
}

function requireString(obj, key, path, err, { allowEmpty = false } = {}) {
  const field = requireField(obj, key, path, err);
  if (!field) return false;
  if (typeof field.value !== 'string' || (!allowEmpty && field.value.length === 0)) {
    err(path, 'invalid-type', `${path} 必须为${allowEmpty ? '' : '非空'}字符串（收到 ${describe(field.value)}）`);
    return false;
  }
  return true;
}

function requireBoolean(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return false;
  if (typeof field.value !== 'boolean') {
    err(path, 'invalid-type', `${path} 必须为布尔值（收到 ${describe(field.value)}）`);
    return false;
  }
  return true;
}

function requireExactString(obj, key, expected, err) {
  const field = requireField(obj, key, key, err);
  if (!field) return;
  if (typeof field.value !== 'string') {
    err(key, 'invalid-type', `${key} 必须为字符串（收到 ${describe(field.value)}）`);
    return;
  }
  if (field.value !== expected) {
    err(key, 'invalid-value', `${key} 必须等于 ${JSON.stringify(expected)}（收到 ${JSON.stringify(field.value)}）`);
  }
}

function requireStrictTrue(obj, key, err) {
  const field = requireField(obj, key, key, err);
  if (!field) return;
  if (field.value !== true) {
    err(key, typeof field.value === 'boolean' ? 'invalid-value' : 'invalid-type', `${key} 必须为布尔 true（正式窗强制）`);
  }
}

function requireStrictBooleanValue(obj, key, path, expected, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  if (typeof field.value !== 'boolean') {
    err(path, 'invalid-type', `${path} 必须为布尔值（收到 ${describe(field.value)}）`);
    return;
  }
  if (field.value !== expected) {
    err(path, 'invalid-value', `${path} 必须为布尔 ${expected}（正式窗强制，收到 ${field.value}）`);
  }
}

function requireZero(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  if (!isNonNegativeInteger(field.value)) {
    err(path, 'invalid-type', `${path} 必须为非负整数（收到 ${describe(field.value)}）`);
    return;
  }
  if (field.value !== 0) {
    err(path, 'invalid-value', `${path} 必须等于 0（正式窗强制，收到 ${describe(field.value)}）`);
  }
}

function readOwnFieldNoErr(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return null;
  const value = safeGet(obj, key);
  if (value === UNREADABLE || value === undefined) return null;
  return { value };
}

function readViewportForRenderScale(report) {
  const env = readOwnFieldNoErr(report, 'environment');
  if (!env || !isPlainObject(env.value)) return null;
  const viewport = readOwnFieldNoErr(env.value, 'viewport');
  if (!viewport || !isPlainObject(viewport.value)) return null;
  const widthField = readOwnFieldNoErr(viewport.value, 'width');
  const heightField = readOwnFieldNoErr(viewport.value, 'height');
  if (!widthField || !heightField) return null;
  const width = widthField.value;
  const height = heightField.value;
  if (!(isFiniteNumber(width) && width > 0 && isFiniteNumber(height) && height > 0)) return null;
  return { width, height };
}

function arrayIncludesSafe(arr, token) {
  try {
    return Array.isArray(arr) && arr.includes(token);
  } catch {
    return false;
  }
}

function mentionsInkExemption(value) {
  if (value === true) return true;
  if (Array.isArray(value)) return arrayIncludesSafe(value, 'ink') || arrayIncludesSafe(value, 'inkMass');
  if (isPlainObject(value)) {
    if (safeGet(value, 'ink') === true || safeGet(value, 'inkMass') === true) return true;
    if (safeGet(value, 'inkApplicable') === false || safeGet(value, 'inkMassApplicable') === false) return true;
    const nestedVsChrome = safeGet(value, 'vsChrome');
    if (isPlainObject(nestedVsChrome)
      && (safeGet(nestedVsChrome, 'inkApplicable') === false || safeGet(nestedVsChrome, 'inkMassApplicable') === false)) {
      return true;
    }
  }
  return false;
}

// M1 硬门要求 ink ≤0.5 与 inkMass ≤0.15 始终实测；报告自报的
// capabilities.textRendering=false / textMode:'disabled' / 纯矢量声明等
// 在通用门引擎里可触发 notApplicable 豁免，正式 schema 必须显式拒绝。
function validateNoExemptionDeclarations(report, err) {
  const capabilitiesField = readField(report, 'capabilities', 'capabilities', err);
  if (capabilitiesField && !capabilitiesField.unreadable && capabilitiesField.present) {
    if (!isPlainObject(capabilitiesField.value)) {
      err('capabilities', 'invalid-type', `capabilities 若提供必须为对象（收到 ${describe(capabilitiesField.value)}）`);
    } else {
      const caps = capabilitiesField.value;
      const textRendering = readField(caps, 'textRendering', 'capabilities.textRendering', err);
      if (textRendering && !textRendering.unreadable && textRendering.present && textRendering.value === false) {
        err('capabilities.textRendering', 'exemption-not-allowed', '正式 M1 报告禁止 capabilities.textRendering=false（不得豁免 ink/inkMass 硬门）');
      }
      const sceneHasText = readField(caps, 'sceneHasText', 'capabilities.sceneHasText', err);
      if (sceneHasText && !sceneHasText.unreadable && sceneHasText.present && sceneHasText.value === false) {
        err('capabilities.sceneHasText', 'exemption-not-allowed', '正式 M1 报告禁止 capabilities.sceneHasText=false（不得豁免 ink/inkMass 硬门）');
      }
    }
  }

  const textMode = readField(report, 'textMode', 'textMode', err);
  if (textMode && !textMode.unreadable && textMode.present) {
    if (textMode.value === 'disabled') {
      err('textMode', 'exemption-not-allowed', '正式 M1 报告禁止 textMode="disabled"（不得豁免 ink/inkMass 硬门）');
    } else if (isPlainObject(textMode.value)) {
      for (const metric of ['ink', 'inkMass']) {
        const sub = readField(textMode.value, metric, `textMode.${metric}`, err);
        if (sub && !sub.unreadable && sub.present && sub.value === 'disabled') {
          err(`textMode.${metric}`, 'exemption-not-allowed', `正式 M1 报告禁止 textMode.${metric}="disabled"（不得豁免 ink/inkMass 硬门）`);
        }
      }
    }
  }

  for (const key of ['sceneKind', 'sceneType']) {
    const field = readField(report, key, key, err);
    if (field && !field.unreadable && field.present && field.value === 'vector-only') {
      err(key, 'exemption-not-allowed', `正式 M1 报告禁止 ${key}="vector-only"（不得豁免 ink/inkMass 硬门）`);
    }
  }
  for (const key of ['pureVector', 'vectorOnly']) {
    const field = readField(report, key, key, err);
    if (field && !field.unreadable && field.present && field.value === true) {
      err(key, 'exemption-not-allowed', `正式 M1 报告禁止 ${key}=true（不得豁免 ink/inkMass 硬门）`);
    }
  }
  const hasText = readField(report, 'hasText', 'hasText', err);
  if (hasText && !hasText.unreadable && hasText.present && hasText.value === false) {
    err('hasText', 'exemption-not-allowed', '正式 M1 报告禁止 hasText=false（不得豁免 ink/inkMass 硬门）');
  }
  for (const key of ['inkApplicable', 'inkMassApplicable']) {
    const field = readField(report, key, key, err);
    if (field && !field.unreadable && field.present && field.value === false) {
      err(key, 'exemption-not-allowed', `正式 M1 报告禁止 ${key}=false（不得豁免 ink/inkMass 硬门）`);
    }
  }
  const vsChrome = readField(report, 'vsChrome', 'vsChrome', err);
  if (vsChrome && !vsChrome.unreadable && vsChrome.present && isPlainObject(vsChrome.value)) {
    for (const key of ['inkApplicable', 'inkMassApplicable']) {
      const field = readField(vsChrome.value, key, `vsChrome.${key}`, err);
      if (field && !field.unreadable && field.present && field.value === false) {
        err(`vsChrome.${key}`, 'exemption-not-allowed', `正式 M1 报告禁止 vsChrome.${key}=false（不得豁免 ink/inkMass 硬门）`);
      }
    }
  }
  const notApplicable = readField(report, 'notApplicable', 'notApplicable', err);
  if (notApplicable && !notApplicable.unreadable && notApplicable.present && mentionsInkExemption(notApplicable.value)) {
    err('notApplicable', 'exemption-not-allowed', '正式 M1 报告禁止通过 notApplicable 豁免 ink/inkMass 硬门');
  }
}

function validateOuterMeta(report, err) {
  const metaField = requireField(report, 'outerMeta', 'outerMeta', err);
  if (!metaField) return;
  const meta = metaField.value;
  if (!isPlainObject(meta)) {
    err('outerMeta', 'invalid-type', 'outerMeta 必须为原始干净窗元数据对象');
    return;
  }

  const boolFields = [
    'drainTimedOut',
    'lockCreatedByWrapper',
    'lockReleased',
    'lockExistsAfterRelease',
    'contextTrackingValid',
    'functionalPass',
    'probesPass',
    'allLoadsOk',
  ];
  for (const key of boolFields) {
    requireBoolean(meta, key, `outerMeta.${key}`, err);
  }

  const countFields = [
    'slotsBeforeLock',
    'preSlotsBeforeLock',
    'preChromeCount',
    'postChromeCount',
    'lockMissingDuringRunCount',
    'foreignChromeMax',
    'scriptExitCode',
    'pageErrorsTotal',
    'contextsOpenAtEnd',
    'openContextsAfterClose',
    'contextLeakMax',
  ];
  for (const key of countFields) {
    requireNumber(meta, key, `outerMeta.${key}`, isNonNegativeInteger, '非负整数', err);
  }
  requireZero(meta, 'postSlotsBeforeRelease', 'outerMeta.postSlotsBeforeRelease', err);
  requireZero(meta, 'outerLockMissingCount', 'outerMeta.outerLockMissingCount', err);
  requireStrictBooleanValue(meta, 'foreignAccountingConsistent', 'outerMeta.foreignAccountingConsistent', true, err);
  requireStrictBooleanValue(meta, 'preLockProbeRequired', 'outerMeta.preLockProbeRequired', true, err);
  requireNumber(meta, 'maxLoadPctObserved', 'outerMeta.maxLoadPctObserved', isNonNegativeNumber, '非负有限数值', err);

  // lockHeldThroughout 允许 lockHeldThroughoutOuterRun 别名，但至少一个必须是布尔值
  const held = readField(meta, 'lockHeldThroughout', 'outerMeta.lockHeldThroughout', err);
  const heldOuter = readField(meta, 'lockHeldThroughoutOuterRun', 'outerMeta.lockHeldThroughoutOuterRun', err);
  let heldValid = false;
  if (held.present && !held.unreadable) {
    if (typeof held.value !== 'boolean') err('outerMeta.lockHeldThroughout', 'invalid-type', 'outerMeta.lockHeldThroughout 必须为布尔值');
    else heldValid = true;
  }
  if (heldOuter.present && !heldOuter.unreadable) {
    if (typeof heldOuter.value !== 'boolean') err('outerMeta.lockHeldThroughoutOuterRun', 'invalid-type', 'outerMeta.lockHeldThroughoutOuterRun 必须为布尔值');
    else heldValid = true;
  }
  if (!heldValid && !held.present && !heldOuter.present) {
    err('outerMeta.lockHeldThroughout', 'missing-field', '缺少 outerMeta.lockHeldThroughout（或 lockHeldThroughoutOuterRun）');
  }

  // post-drift：允许 postDriftRatio 单字段，或 inLockPostDriftRatio + outerPostDriftRatio 双字段
  const postDrift = readField(meta, 'postDriftRatio', 'outerMeta.postDriftRatio', err);
  let postDriftValid = false;
  if (postDrift.present && !postDrift.unreadable) {
    if (isFiniteNumber(postDrift.value) && postDrift.value > 0) postDriftValid = true;
    else err('outerMeta.postDriftRatio', 'invalid-type', 'outerMeta.postDriftRatio 必须为正有限数值');
  }
  const inLockDrift = readField(meta, 'inLockPostDriftRatio', 'outerMeta.inLockPostDriftRatio', err);
  const outerDrift = readField(meta, 'outerPostDriftRatio', 'outerMeta.outerPostDriftRatio', err);
  const checkDriftValue = (field, path) => {
    if (!field.present || field.unreadable) return false;
    if (!(isFiniteNumber(field.value) && field.value > 0)) {
      err(path, 'invalid-type', `${path} 必须为正有限数值（收到 ${describe(field.value)}）`);
      return false;
    }
    return true;
  };
  const inLockValid = checkDriftValue(inLockDrift, 'outerMeta.inLockPostDriftRatio');
  const outerValid = checkDriftValue(outerDrift, 'outerMeta.outerPostDriftRatio');
  if (!postDriftValid) {
    if (!inLockDrift.present && !inLockDrift.unreadable && !inLockValid) {
      err('outerMeta.inLockPostDriftRatio', 'missing-field', '缺少 outerMeta.inLockPostDriftRatio（或 postDriftRatio）');
    }
    if (!outerDrift.present && !outerDrift.unreadable && !outerValid) {
      err('outerMeta.outerPostDriftRatio', 'missing-field', '缺少 outerMeta.outerPostDriftRatio（或 postDriftRatio）');
    }
  }

  // sampleCounts：四块最小样本计数均必须存在
  const sampleField = requireField(meta, 'sampleCounts', 'outerMeta.sampleCounts', err);
  if (sampleField) {
    if (!isPlainObject(sampleField.value)) {
      err('outerMeta.sampleCounts', 'invalid-type', 'outerMeta.sampleCounts 必须为对象');
    } else {
      for (const block of SAMPLE_COUNT_BLOCKS) {
        requireNumber(
          sampleField.value,
          block,
          `outerMeta.sampleCounts.${block}`,
          isNonNegativeInteger,
          '非负整数',
          err,
        );
      }
    }
  }

  // probes
  const probesField = requireField(meta, 'probes', 'outerMeta.probes', err);
  if (probesField && !isPlainObject(probesField.value)) {
    err('outerMeta.probes', 'invalid-type', 'outerMeta.probes 必须为对象');
  } else if (probesField) {
    const probes = probesField.value;
    validateProbe(probes, 'preWindow', 'outerMeta.probes.preWindow', err, { requirePass: true });
    validateProbe(probes, 'postWindow', 'outerMeta.probes.postWindow', err, { requirePass: true });
    validateProbe(probes, 'preLock', 'outerMeta.probes.preLock', err, {
      requirePass: false,
      requireMaxDeviationPct: true,
    });
  }
}

function validateProbe(probes, key, path, err, { requirePass, requireMaxDeviationPct = false }) {
  const field = requireField(probes, key, path, err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err(path, 'invalid-type', `${path} 必须为对象`);
    return;
  }
  const probe = field.value;
  if (requirePass) requireBoolean(probe, 'pass', `${path}.pass`, err);
  else if (hasOwn(probe, 'pass')) requireBoolean(probe, 'pass', `${path}.pass`, err);
  if (requireMaxDeviationPct) {
    requireNumber(probe, 'maxDeviationPct', `${path}.maxDeviationPct`, isFiniteNumber, '有限数值', err);
  }
  const ratioField = requireField(probe, 'ratioValues', `${path}.ratioValues`, err);
  if (!ratioField) return;
  const ratioArray = readArray(ratioField.value);
  if (!ratioArray.ok) {
    err(`${path}.ratioValues`, 'invalid-type', `${path}.ratioValues 必须为数值数组`);
    return;
  }
  if (ratioArray.len === 0) {
    err(`${path}.ratioValues`, 'invalid-value', `${path}.ratioValues 不能为空数组`);
    return;
  }
  for (let i = 0; i < ratioArray.items.length; i += 1) {
    const item = ratioArray.items[i];
    if (!isFiniteNumber(item)) {
      err(`${path}.ratioValues`, 'invalid-type', `${path}.ratioValues[${i}] 必须为有限数值（收到 ${describe(item)}）`);
      return;
    }
  }
}

function validateEnvironment(report, err) {
  const envField = requireField(report, 'environment', 'environment', err);
  if (!envField) return;
  const env = envField.value;
  if (!isPlainObject(env)) {
    err('environment', 'invalid-type', 'environment 必须为对象');
    return;
  }
  const chromeField = requireField(env, 'chrome', 'environment.chrome', err);
  if (chromeField) {
    if (!isPlainObject(chromeField.value)) {
      err('environment.chrome', 'invalid-type', 'environment.chrome 必须为对象');
    } else {
      requireString(chromeField.value, 'version', 'environment.chrome.version', err);
    }
  }
  const gpuField = requireField(env, 'gpu', 'environment.gpu', err);
  if (gpuField) {
    if (!isPlainObject(gpuField.value)) {
      err('environment.gpu', 'invalid-type', 'environment.gpu 必须为对象');
    } else {
      const gpu = gpuField.value;
      const unmasked = hasOwn(gpu, 'unmaskedRenderer') ? safeGet(gpu, 'unmaskedRenderer') : undefined;
      const renderer = hasOwn(gpu, 'renderer') ? safeGet(gpu, 'renderer') : undefined;
      const unmaskedOk = typeof unmasked === 'string' && unmasked.length > 0;
      const rendererOk = typeof renderer === 'string' && renderer.length > 0;
      if (!unmaskedOk && !rendererOk) {
        err('environment.gpu', 'missing-field', 'environment.gpu 至少需要非空 unmaskedRenderer 或 renderer');
      }
    }
  }
  const viewportField = requireField(env, 'viewport', 'environment.viewport', err);
  if (viewportField) {
    if (!isPlainObject(viewportField.value)) {
      err('environment.viewport', 'invalid-type', 'environment.viewport 必须为对象');
    } else {
      requireNumber(viewportField.value, 'width', 'environment.viewport.width', (v) => isFiniteNumber(v) && v > 0, '正有限数值', err);
      requireNumber(viewportField.value, 'height', 'environment.viewport.height', (v) => isFiniteNumber(v) && v > 0, '正有限数值', err);
    }
  }
  const dprsField = requireField(env, 'dprs', 'environment.dprs', err);
  if (dprsField) {
    const dprArray = readArray(dprsField.value);
    if (!dprArray.ok) {
      err('environment.dprs', 'invalid-type', 'environment.dprs 必须为数值数组');
    } else if (!dprArray.items.includes(1) || !dprArray.items.includes(2)) {
      err('environment.dprs', 'invalid-value', 'environment.dprs 必须同时包含 DPR=1 与 DPR=2（双测硬要求）');
    }
  }
}

function validateEvidenceLayers(report, err) {
  const layersField = requireField(report, 'evidenceLayers', 'evidenceLayers', err);
  if (!layersField) return;
  const layers = layersField.value;
  if (!isPlainObject(layers)) {
    err('evidenceLayers', 'invalid-type', 'evidenceLayers 必须为对象');
    return;
  }
  for (const key of M1_FORMAL_EVIDENCE_LAYER_KEYS) {
    const path = `evidenceLayers.${key}`;
    const field = requireField(layers, key, path, err);
    if (!field) continue;
    const arr = readArray(field.value);
    if (!arr.ok) {
      err(path, 'invalid-type', `${path} 必须为字符串数组`);
      continue;
    }
    if (key === 'measured' && arr.len === 0) {
      err(path, 'invalid-value', `${path} 不能为空数组（正式报告至少需一条实测/代码实证说明）`);
      continue;
    }
    for (let i = 0; i < arr.items.length; i += 1) {
      if (!isNonEmptyString(arr.items[i])) {
        err(path, 'invalid-type', `${path}[${i}] 必须为非空字符串（收到 ${describe(arr.items[i])}）`);
        break;
      }
    }
  }
}

function validateDisclosure(report, err) {
  const disclosureField = requireField(report, 'disclosure', 'disclosure', err);
  if (!disclosureField) return;
  const disclosure = disclosureField.value;
  if (!isPlainObject(disclosure)) {
    err('disclosure', 'invalid-type', 'disclosure 必须为对象');
    return;
  }

  const tierField = requireField(disclosure, 'tierCounts', 'disclosure.tierCounts', err);
  if (tierField) {
    if (!isPlainObject(tierField.value)) {
      err('disclosure.tierCounts', 'invalid-type', 'disclosure.tierCounts 必须为对象');
    } else {
      for (const key of ['slotPatch', 'componentLocal', 'domFallback', 'pinnedL3']) {
        requireNumber(tierField.value, key, `disclosure.tierCounts.${key}`, isNonNegativeInteger, '非负整数', err);
      }
    }
  }

  const dprField = requireField(disclosure, 'dprReadback', 'disclosure.dprReadback', err);
  if (dprField) {
    if (!isPlainObject(dprField.value)) {
      err('disclosure.dprReadback', 'invalid-type', 'disclosure.dprReadback 必须为对象（键 "1"/"2"）');
    } else {
      for (const key of ['1', '2']) {
        const path = `disclosure.dprReadback.${key}`;
        const entryField = requireField(dprField.value, key, path, err);
        if (!entryField) continue;
        if (!isPlainObject(entryField.value)) {
          err(path, 'invalid-type', `${path} 必须为对象`);
          continue;
        }
        const dprPath = `${path}.devicePixelRatio`;
        const dprEntry = requireField(entryField.value, 'devicePixelRatio', dprPath, err);
        if (dprEntry) {
          if (!isFiniteNumber(dprEntry.value)) {
            err(dprPath, 'invalid-type', `${dprPath} 必须为有限数值`);
          } else if (dprEntry.value !== Number(key)) {
            err(dprPath, 'invalid-value', `${dprPath} 必须等于 ${key}（实际回读 DPR 双测）`);
          }
        }
        const scalePath = `${path}.renderScale`;
        const scaleField = requireField(entryField.value, 'renderScale', scalePath, err);
        if (scaleField) {
          const scale = scaleField.value;
          if (!isFiniteNumber(scale)) {
            err(scalePath, 'invalid-type', `${scalePath} 必须为有限数值（收到 ${describe(scale)}）`);
          } else if (scale <= 0) {
            err(scalePath, 'invalid-value', `${scalePath} 必须为正数（收到 ${describe(scale)}）`);
          } else {
            const viewport = readViewportForRenderScale(report);
            if (viewport) {
              const dpr = Number(key);
              const expected = computeM1ExpectedRenderScale({ dpr, width: viewport.width, height: viewport.height });
              if (Math.abs(scale - expected) > 1e-6) {
                err(
                  scalePath,
                  'invalid-value',
                  `${scalePath} 必须等于默认公式 min(2,max(1,dpr))（像素预算 ${M1_FORMAL_RENDER_SCALE_LIMITS.maxPixels}）的 ${expected}（DPR=${dpr}, viewport=${viewport.width}x${viewport.height}，收到 ${describe(scale)}）`,
                );
              }
            }
          }
        }
      }
    }
  }

  const goldenField = requireField(disclosure, 'golden', 'disclosure.golden', err);
  if (goldenField) {
    if (!isPlainObject(goldenField.value)) {
      err('disclosure.golden', 'invalid-type', 'disclosure.golden 必须为对象');
    } else {
      const provField = requireField(goldenField.value, 'provenance', 'disclosure.golden.provenance', err);
      if (provField) {
        if (typeof provField.value !== 'string') {
          err('disclosure.golden.provenance', 'invalid-type', 'disclosure.golden.provenance 必须为字符串');
        } else if (provField.value !== 'official-chrome') {
          err('disclosure.golden.provenance', 'invalid-value', 'golden 只能溯源原版 Chrome：provenance 必须等于 "official-chrome"');
        }
      }
      const kindField = requireField(goldenField.value, 'goldenKind', 'disclosure.golden.goldenKind', err);
      if (kindField) {
        if (typeof kindField.value !== 'string') {
          err('disclosure.golden.goldenKind', 'invalid-type', 'disclosure.golden.goldenKind 必须为字符串');
        } else if (kindField.value !== M1_FORMAL_GOLDEN_KIND) {
          err(
            'disclosure.golden.goldenKind',
            'invalid-value',
            `golden 必须是官方黄金语料：goldenKind 必须等于 ${JSON.stringify(M1_FORMAL_GOLDEN_KIND)}（dom-mirror 等合成参考证据不得冒充正式 golden，收到 ${JSON.stringify(kindField.value)}）`,
          );
        }
      }
    }
  }

  const glField = requireField(disclosure, 'glCounting', 'disclosure.glCounting', err);
  if (glField) {
    if (!isPlainObject(glField.value)) {
      err('disclosure.glCounting', 'invalid-type', 'disclosure.glCounting 必须为对象');
    } else {
      requireString(glField.value, 'source', 'disclosure.glCounting.source', err);
      const threeField = requireField(glField.value, 'threeExcluded', 'disclosure.glCounting.threeExcluded', err);
      if (threeField) {
        if (typeof threeField.value !== 'boolean') {
          err('disclosure.glCounting.threeExcluded', 'invalid-type', 'disclosure.glCounting.threeExcluded 必须为布尔值');
        } else if (threeField.value !== true) {
          err('disclosure.glCounting.threeExcluded', 'invalid-value', 'GL 计数必须显式剔除 Three（threeExcluded=true）');
        }
      }
      requireString(glField.value, 'method', 'disclosure.glCounting.method', err);
    }
  }

  // M470: disclosure.bootPrewarm 为可选 schema 扩展（旧 4 键 disclosure 保持兼容）；
  // 一旦提供必须为实测分项披露，缺项/未测/篡改负向核验或门边界一律拒绝。
  if (hasOwn(disclosure, 'bootPrewarm')) {
    const bootValue = safeGet(disclosure, 'bootPrewarm');
    if (bootValue === UNREADABLE) {
      err(M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH, 'unreadable-field', `${M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH} 无法读取（getter 抛错）`);
    } else {
      const bootResult = validateM1BootPrewarmDisclosure(bootValue, {
        basePath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
        source: 'schema',
      });
      if (!bootResult.ok) {
        for (const e of bootResult.errors) err(e.path, e.code, e.message);
      }
    }
  }
}

function validatePeakValue(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  const value = field.value;
  if (typeof value === 'number') {
    if (!isNonNegativeNumber(value)) {
      err(path, 'invalid-type', `${path} 必须为非负有限数值（收到 ${describe(value)}）`);
    }
    return;
  }
  if (!isPlainObject(value)) {
    err(path, 'invalid-type', `${path} 必须为峰值数值或含 max 的统计对象（收到 ${describe(value)}）`);
    return;
  }
  const maxPath = `${path}.max`;
  requireNumber(value, 'max', maxPath, isNonNegativeNumber, '非负有限数值', err);
  if (hasOwn(value, 'samples')) {
    validateSamplesArray(value, 'samples', `${path}.samples`, err);
  }
}

function validateSamplesArray(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  const arr = readArray(field.value);
  if (!arr.ok) {
    err(path, 'invalid-type', `${path} 必须为非负有限数值数组`);
    return;
  }
  if (arr.len === 0) {
    err(path, 'invalid-value', `${path} 不能为空数组`);
    return;
  }
  for (let i = 0; i < arr.items.length; i += 1) {
    const item = arr.items[i];
    if (!isNonNegativeNumber(item)) {
      err(path, 'invalid-type', `${path}[${i}] 必须为非负有限数值（收到 ${describe(item)}）`);
      return;
    }
  }
}

function validateColdMount(report, err) {
  const field = requireField(report, 'coldMount', 'coldMount', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('coldMount', 'invalid-type', 'coldMount 必须为对象');
    return;
  }
  const cm = field.value;
  validatePeakValue(cm, 'frameMs', 'coldMount.frameMs', err);
  requireNumber(cm, 'rowT', 'coldMount.rowT', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(cm, 'wallToSettled', 'coldMount.wallToSettled', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(cm, 'syncMs', 'coldMount.syncMs', isNonNegativeNumber, '非负有限数值', err);
}

function validateHudL1(report, err) {
  const field = requireField(report, 'hudL1', 'hudL1', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('hudL1', 'invalid-type', 'hudL1 必须为对象');
    return;
  }
  const hud = field.value;
  requireNumber(hud, 'kernelStep', 'hudL1.kernelStep', isNonNegativeInteger, '非负整数计数', err);
  requireNumber(hud, 'measureText', 'hudL1.measureText', isNonNegativeInteger, '非负整数计数', err);
  const slotField = requireField(hud, 'slotJsMs', 'hudL1.slotJsMs', err);
  if (!slotField) return;
  if (!isPlainObject(slotField.value)) {
    err('hudL1.slotJsMs', 'invalid-type', 'hudL1.slotJsMs 必须为统计对象（median/max/samples）');
    return;
  }
  const slot = slotField.value;
  requireNumber(slot, 'median', 'hudL1.slotJsMs.median', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(slot, 'max', 'hudL1.slotJsMs.max', isNonNegativeNumber, '非负有限数值', err);
  validateSamplesArray(slot, 'samples', 'hudL1.slotJsMs.samples', err);
}

function validateBox(report, err) {
  const field = requireField(report, 'box', 'box', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('box', 'invalid-type', 'box 必须为对象');
    return;
  }
  const box = field.value;
  requireNumber(box, 'maxBoxDelta', 'box.maxBoxDelta', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(box, 'rectDiffCount', 'box.rectDiffCount', isNonNegativeInteger, '非负整数', err);
  requireNumber(box, 'onlyReference', 'box.onlyReference', isNonNegativeInteger, '非负整数', err);
  requireNumber(box, 'onlyAdapted', 'box.onlyAdapted', isNonNegativeInteger, '非负整数', err);
}

function validateVsChrome(report, err) {
  const field = requireField(report, 'vsChrome', 'vsChrome', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('vsChrome', 'invalid-type', 'vsChrome 必须为对象');
    return;
  }
  const vs = field.value;
  requireNumber(vs, 'paint', 'vsChrome.paint', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(vs, 'blob', 'vsChrome.blob', isNonNegativeInteger, '非负整数', err);
  requireNumber(vs, 'inkMass', 'vsChrome.inkMass', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(vs, 'ink', 'vsChrome.ink', isNonNegativeNumber, '非负有限数值', err);
}

function validateIrVsOld(report, err) {
  const field = requireField(report, 'irVsOld', 'irVsOld', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('irVsOld', 'invalid-type', 'irVsOld 必须为对象');
    return;
  }
  const ir = field.value;
  requireNumber(ir, 'deltaGt4', 'irVsOld.deltaGt4', isNonNegativeInteger, '非负整数像素数', err);
  requireNumber(ir, 'maxDelta', 'irVsOld.maxDelta', isNonNegativeNumber, '非负有限数值', err);
}

function validateGlDraw(report, err) {
  const field = requireField(report, 'glDraw', 'glDraw', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('glDraw', 'invalid-type', 'glDraw 必须为对象');
    return;
  }
  const gl = field.value;
  for (const key of ['battleNoBackdrop', 'battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop']) {
    requireNumber(gl, key, `glDraw.${key}`, isNonNegativeNumber, '非负有限数值', err);
  }
}

function validateScroll(report, err) {
  const field = requireField(report, 'scroll', 'scroll', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('scroll', 'invalid-type', 'scroll 必须为对象');
    return;
  }
  const scroll = field.value;
  for (const key of ['liveBackdrop', 'prebakedBackdrop']) {
    const path = `scroll.${key}`;
    const segmentField = requireField(scroll, key, path, err);
    if (!segmentField) continue;
    if (!isPlainObject(segmentField.value)) {
      err(path, 'invalid-type', `${path} 必须为对象`);
      continue;
    }
    requireNumber(segmentField.value, 'drawMsMean', `${path}.drawMsMean`, isNonNegativeNumber, '非负有限数值', err);
  }
  requireNumber(scroll, 'gpuMs', 'scroll.gpuMs', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(scroll, 'frameIntervalP95', 'scroll.frameIntervalP95', isNonNegativeNumber, '非负有限数值', err);
}

/**
 * 校验 M1 正式门报告 schema（纯只读、失败关闭）。
 * @param {object} report
 * @returns {{ ok: boolean, schemaVersion: string, errorCount: number, errors: Array<{path: string, code: string, message: string}> }}
 */
export function validateM1ReportSchema(report) {
  const errors = [];
  const err = (path, code, message) => {
    errors.push({ path, code, message });
  };
  const result = () => ({
    ok: errors.length === 0,
    schemaVersion: M1_FORMAL_SCHEMA_VERSION,
    errorCount: errors.length,
    errors,
  });

  if (!isPlainObject(report)) {
    err('$', 'invalid-report', `M1 正式门报告必须为纯对象（收到 ${describe(report)}）`);
    return result();
  }

  requireExactString(report, 'schemaVersion', M1_FORMAL_SCHEMA_VERSION, err);
  requireExactString(report, 'kind', M1_FORMAL_REPORT_KIND, err);
  requireExactString(report, 'milestone', M1_FORMAL_MILESTONE, err);

  const generatedAtField = requireField(report, 'generatedAt', 'generatedAt', err);
  if (generatedAtField) {
    if (typeof generatedAtField.value !== 'string' || generatedAtField.value.trim().length === 0) {
      err('generatedAt', 'invalid-type', 'generatedAt 必须为非空时间字符串');
    } else if (Number.isNaN(Date.parse(generatedAtField.value))) {
      err('generatedAt', 'invalid-value', 'generatedAt 必须为可解析的时间字符串');
    }
  }

  requireStrictTrue(report, 'windowValid', err);
  requireStrictTrue(report, 'exclusiveWindow', err);

  validateNoExemptionDeclarations(report, err);
  validateOuterMeta(report, err);
  validateEnvironment(report, err);
  validateEvidenceLayers(report, err);
  validateDisclosure(report, err);
  validateColdMount(report, err);
  validateHudL1(report, err);
  validateBox(report, err);
  validateVsChrome(report, err);
  validateIrVsOld(report, err);
  validateGlDraw(report, err);
  validateScroll(report, err);

  return result();
}

export const M1_FORMAL_SCHEMA = Object.freeze({
  schemaVersion: M1_FORMAL_SCHEMA_VERSION,
  kind: M1_FORMAL_REPORT_KIND,
  milestone: M1_FORMAL_MILESTONE,
  goldenKind: M1_FORMAL_GOLDEN_KIND,
  evidenceLayers: M1_FORMAL_EVIDENCE_LAYER_KEYS,
  requiredOuterMetaFields: M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
  gateFields: M1_FORMAL_GATE_FIELDS,
  verifiedFields: M1_FORMAL_VERIFIED_FIELDS,
  renderScaleLimits: M1_FORMAL_RENDER_SCALE_LIMITS,
  thresholds: M1_THRESHOLDS,
});
