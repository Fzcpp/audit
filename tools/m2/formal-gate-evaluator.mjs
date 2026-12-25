// M2 formal gate report evaluator (docs/06 §2.3/§4/§8 M2 hard gates, §8.2 circuit,
// §2.4.2 formal env; docs/01 INV-20).
// Pure JS, read-only, no node:* imports, no DOM/browser access, no file writes.
//
// Verdict = strict formal report schema (formal-gate-schema.mjs)
//          AND outerMeta-backed clean-window re-verification (evaluateCleanWindow;
//              self-reported windowValid/exclusiveWindow is never trusted alone)
//          AND every M2 gate:
//              cold-deck frameMs / wallToSettled distributions, intervalRuling,
//              P0 snapshot/events, 9-game pageErrors sweep, circuit drill
//              (L3 pin / zero IR retry / offscreen unpin / O(slots) probe),
//              env manifest, evidenceLayers, regions/liveFields disclosure.
//
// Fail-closed: missing / null / wrong type / ignored-array entries / unknown
// missing states are rejected; nothing defaults to 0 or green. Thresholds are
// locked to M2_THRESHOLDS; options.thresholds may only tighten them (any
// loosening attempt is ignored with a warning), and options can never provide
// the window evidence or relax the exclusive-window requirement.
//
// Interval boundary rule (docs/06 §2.3), applied to worst = max(median, p95):
//   worst <= target (20 / 40)          -> target-pass (inclusive)
//   target < worst <= upper (25 / 50)  -> upper-edge, accepted only with an
//                                         explicit upperEdgePass=true plus
//                                         approvedBy + decisionRef (DECISIONS
//                                         record) in report.intervalRuling
//   worst > upper                      -> no-go, always rejected

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  M2_THRESHOLDS,
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_GATE_IDS,
  M2_GATE_IDS,
  M2_INTERVAL_ZONES,
  M2_FORMAL_VERIFIED_FIELDS,
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  M2_FORMAL_ENV_RULES,
  M2_FORMAL_CIRCUIT_RULES,
  M2_FORMAL_EVIDENCE_LAYER_KEYS,
  snapshotM2Report,
  validateM2ReportSnapshot,
  isM2SnapshotUnreadable,
  validateM2ReportSchema,
  toM2FormalCircuitSection,
  M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION,
} from './formal-gate-schema.mjs';

export {
  M2_THRESHOLDS,
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_GATE_IDS,
  M2_GATE_IDS,
  M2_INTERVAL_ZONES,
  M2_FORMAL_VERIFIED_FIELDS,
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  validateM2ReportSchema,
  toM2FormalCircuitSection,
  M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION,
};

export const M2_FORMAL_VERDICT_SCHEMA_VERSION = 'audit-m2-formal-gate-verdict/1';
export const M2_FORMAL_REQUIRED_GATE_COUNT = Object.keys(M2_FORMAL_GATE_IDS).length;

const M2_FORMAL_GAME_SET = new Set(M2_FORMAL_GAMES);

const PAGE_ERROR_TOTAL_FIELDS = Object.freeze([
  ['pageErrorsTotal', 'pageErrors'],
  ['nonFavicon404Total', 'nonFavicon404'],
  ['unhandledRejectionsTotal', 'unhandledRejections'],
  ['whiteScreenCount', 'whiteScreens'],
  ['crashCount', 'crashes'],
]);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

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
    return undefined;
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

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isNonWhitespaceString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Read one field of an already-snapshotted object; recognizes the schema's
// internal unreadable marker without touching the original input again.
function snapField(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, unreadable: false, value: undefined };
  const raw = safeGet(obj, key);
  if (isM2SnapshotUnreadable(raw)) return { present: true, unreadable: true, value: undefined };
  if (raw === undefined) return { present: false, unreadable: false, value: undefined };
  return { present: true, unreadable: false, value: raw };
}

function ownVal(obj, key) {
  const f = snapField(obj, key);
  return f.present && !f.unreadable ? f.value : undefined;
}

function ownObj(obj, key) {
  const v = ownVal(obj, key);
  return isPlainObject(v) ? v : null;
}

function ownArr(obj, key) {
  const v = ownVal(obj, key);
  return Array.isArray(v) ? v : null;
}

function safeText(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // fall through
  }
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function mdCell(value) {
  return safeText(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// Raw read for caller options (not snapshotted, so guard getters/proxies).
function readRawField(obj, key) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return { present: false, unreadable: false };
  let has;
  try {
    has = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return { present: true, unreadable: true };
  }
  if (!has) return { present: false, unreadable: false };
  let value;
  try {
    value = obj[key];
  } catch {
    return { present: true, unreadable: true };
  }
  if (value === undefined) return { present: false, unreadable: false };
  return { present: true, unreadable: false, value };
}

// ---------------------------------------------------------------------------
// Tighten-only threshold resolution.
// options.thresholds = { frameMs: { target?, upper? }, wallToSettled: { target?, upper? } }
// Any non-number / negative / looser value is ignored with a warning and the
// official M2_THRESHOLDS value is kept. Snake_case or unknown keys are ignored.
// ---------------------------------------------------------------------------

function resolveStrictThresholds(userThresholds) {
  const warnings = [];
  const official = M2_THRESHOLDS;
  if (userThresholds === undefined || userThresholds === null) {
    return { thresholds: official, warnings };
  }
  if (!isPlainObject(userThresholds)) {
    warnings.push(`options.thresholds 非对象（${typeof userThresholds}），已忽略并锁定官方 M2_THRESHOLDS`);
    return { thresholds: official, warnings };
  }

  const resolveOne = (metric, key) => {
    const off = official[metric][key];
    const sectionF = readRawField(userThresholds, metric);
    if (sectionF.unreadable) {
      warnings.push(`阈值覆盖 ${metric} 无法读取（getter 抛错），已忽略并使用官方值 ${off}`);
      return off;
    }
    if (!sectionF.present) return off;
    const section = sectionF.value;
    if (!isPlainObject(section)) {
      warnings.push(`阈值覆盖 ${metric} 非对象，已忽略并使用官方值 ${off}`);
      return off;
    }
    const keyF = readRawField(section, key);
    if (keyF.unreadable) {
      warnings.push(`阈值覆盖 ${metric}.${key} 无法读取（getter 抛错），已忽略并使用官方值 ${off}`);
      return off;
    }
    if (!keyF.present) return off;
    const raw = keyF.value;
    if (!isFiniteNumber(raw) || raw < 0) {
      warnings.push(`阈值覆盖 ${metric}.${key}=${safeText(raw)} 非非负有限数值，已忽略并使用官方值 ${off}`);
      return off;
    }
    if (raw > off) {
      warnings.push(`阈值覆盖 ${metric}.${key}=${raw} 比官方硬门 ${off} 更宽松（禁止放宽），已忽略并保持官方值 ${off}`);
      return off;
    }
    if (raw < off) {
      warnings.push(`阈值 ${metric}.${key} 采用更严格覆盖值 ${raw}（官方硬门为 ${off}）`);
    }
    return raw;
  };

  const frameTarget = resolveOne('frameMs', 'target');
  const frameUpper = resolveOne('frameMs', 'upper');
  const wallTarget = resolveOne('wallToSettled', 'target');
  const wallUpper = resolveOne('wallToSettled', 'upper');

  const clampTargetUpper = (metric, target, upper) => {
    if (target > upper) {
      warnings.push(`阈值 ${metric}.target=${target} 高于收紧后的 ${metric}.upper=${upper}，已按更严的 upper 同步 target`);
      return upper;
    }
    return target;
  };

  const thresholds = deepFreeze({
    frameMs: { target: clampTargetUpper('frameMs', frameTarget, frameUpper), upper: frameUpper },
    wallToSettled: { target: clampTargetUpper('wallToSettled', wallTarget, wallUpper), upper: wallUpper },
  });
  return { thresholds, warnings };
}

function inspectOptions(options, warnings) {
  if (options === null || options === undefined || typeof options !== 'object') return undefined;
  const tF = readRawField(options, 'thresholds');
  if (tF.unreadable) {
    warnings.push('options.thresholds 无法读取（getter 抛错），已忽略并锁定官方 M2_THRESHOLDS');
  }
  const reqExcl = readRawField(options, 'requireExclusiveWindow');
  if (reqExcl.present && !reqExcl.unreadable && reqExcl.value === false) {
    warnings.push('options.requireExclusiveWindow=false 已忽略：M2 正式门始终要求 outerMeta 实测独占锁证据');
  }
  const optMeta = readRawField(options, 'outerMeta');
  if (optMeta.present) {
    warnings.push('options.outerMeta 已忽略：窗口证据只认报告自带的 outerMeta 原始元数据');
  }
  return tF.present && !tF.unreadable ? tF.value : undefined;
}

// ---------------------------------------------------------------------------
// Window context (outerMeta re-verification, same §4.3 semantics as M1).
// ---------------------------------------------------------------------------

function triBool(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function evaluateWindowContext(snapshot) {
  const outerMetaF = snapField(snapshot, 'outerMeta');
  const outerMeta = outerMetaF.present && !outerMetaF.unreadable && isPlainObject(outerMetaF.value) ? outerMetaF.value : null;
  const outerMetaPresent = outerMeta !== null;
  const reportWinF = snapField(snapshot, 'windowValid');
  const reportExclF = snapField(snapshot, 'exclusiveWindow');
  const reportWin = reportWinF.present && !reportWinF.unreadable ? reportWinF.value : undefined;
  const reportExcl = reportExclF.present && !reportExclF.unreadable ? reportExclF.value : undefined;
  const selfDeclaredWindowValid = triBool(reportWin);
  const selfDeclaredExclusiveWindow = triBool(reportExcl);

  if (!outerMetaPresent) {
    return {
      windowValid: false,
      exclusiveWindow: false,
      source: 'self-declared',
      verifiedWindowValid: null,
      verifiedExclusiveWindow: null,
      selfDeclaredWindowValid,
      selfDeclaredExclusiveWindow,
      failedChecks: [],
      conflict: false,
      message: '缺少可复核的 outerMeta 原始干净窗元数据（自报 windowValid/exclusiveWindow 不可采信）',
      outerMetaPresent: false,
    };
  }

  let res;
  try {
    res = evaluateCleanWindow({ outerMeta });
  } catch {
    res = { windowValid: false, exclusiveWindow: false, failedChecks: ['evaluateCleanWindow-threw'] };
  }
  const verifiedWindowValid = res.windowValid === true;
  const verifiedExclusiveWindow = res.exclusiveWindow === true;
  const failedChecks = Array.isArray(res.failedChecks) ? res.failedChecks.slice() : [];

  const metaWinF = snapField(outerMeta, 'windowValid');
  const metaExclF = snapField(outerMeta, 'exclusiveWindow');
  const metaWin = metaWinF.present && !metaWinF.unreadable ? metaWinF.value : undefined;
  const metaExcl = metaExclF.present && !metaExclF.unreadable ? metaExclF.value : undefined;
  const metaWinInvalid = metaWinF.unreadable || (metaWinF.present && metaWin !== true && metaWin !== false);
  const metaExclInvalid = metaExclF.unreadable || (metaExclF.present && metaExcl !== true && metaExcl !== false);
  const metaSelfWinTrue = metaWin === true;
  const metaSelfWinFalse = metaWin === false;
  const metaSelfExclFalse = metaExcl === false;
  const reportWinInvalid = reportWinF.unreadable || (reportWinF.present && reportWin !== true && reportWin !== false);
  const reportExclInvalid = reportExclF.unreadable || (reportExclF.present && reportExcl !== true && reportExcl !== false);

  const windowValid = verifiedWindowValid && reportWin === true && !reportWinInvalid && !metaSelfWinFalse && !metaWinInvalid;
  const exclusiveWindow = verifiedExclusiveWindow && reportExcl === true && !reportExclInvalid && !metaSelfExclFalse && !metaExclInvalid;

  const conflictReport = reportWin === true && !verifiedWindowValid;
  const conflictMeta = metaSelfWinTrue && !verifiedWindowValid;
  const conflict = conflictReport || conflictMeta;

  const parts = [];
  if (conflictReport) {
    parts.push(`report.windowValid=true 与 outerMeta 实测复核失败冲突（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
  } else if (!verifiedWindowValid) {
    parts.push(`outerMeta 实测复核 windowValid=false（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
  }
  if (conflictMeta && !conflictReport) parts.push('outerMeta.windowValid=true 与其实测失败字段冲突');
  if (metaSelfWinFalse && verifiedWindowValid) parts.push('outerMeta.windowValid=false 自报更保守');
  if (metaWinInvalid) parts.push('outerMeta.windowValid 异形值拒绝采信');
  if (reportWinInvalid) parts.push('report.windowValid 异形值拒绝采信');
  if (verifiedWindowValid && reportWin !== true) parts.push(`report.windowValid=${safeText(reportWin)} 非 true`);
  if (!exclusiveWindow && verifiedExclusiveWindow) {
    parts.push(`独占锁证据未同时满足：report.exclusiveWindow=${safeText(reportExcl)}，outerMeta 实测 exclusiveWindow=${verifiedExclusiveWindow}${metaSelfExclFalse ? '，outerMeta.exclusiveWindow=false' : ''}${metaExclInvalid ? '，outerMeta.exclusiveWindow 异形值' : ''}`);
  }
  if (parts.length === 0) parts.push('outerMeta 实测复核 windowValid=true 且 exclusiveWindow=true，与报告自报一致');

  return {
    windowValid,
    exclusiveWindow,
    source: 'outerMeta-verified',
    verifiedWindowValid,
    verifiedExclusiveWindow,
    selfDeclaredWindowValid,
    selfDeclaredExclusiveWindow,
    failedChecks,
    conflict,
    message: parts.join('；'),
    outerMetaPresent: true,
  };
}

// ---------------------------------------------------------------------------
// Interval summary (cold-deck distributions vs locked thresholds).
// ---------------------------------------------------------------------------

function readDistribution(dist) {
  if (!isPlainObject(dist)) return null;
  const medianF = snapField(dist, 'median');
  const p95F = snapField(dist, 'p95');
  if (!medianF.present || medianF.unreadable || !p95F.present || p95F.unreadable) return null;
  const median = medianF.value;
  const p95 = p95F.value;
  if (!(typeof median === 'number' && Number.isFinite(median) && median >= 0)) return null;
  if (!(typeof p95 === 'number' && Number.isFinite(p95) && p95 >= 0)) return null;
  if (median > p95) return null;
  return { median, p95, worst: Math.max(median, p95) };
}

function classifyZone(worst, target, upper) {
  if (worst <= target) return M2_INTERVAL_ZONES.targetPass;
  if (worst <= upper) return M2_INTERVAL_ZONES.upperEdge;
  return M2_INTERVAL_ZONES.noGo;
}

function readRuling(snapshot, metric) {
  const section = ownObj(snapshot, 'intervalRuling');
  if (!section) return { present: false, entryPresent: false };
  const entry = ownObj(section, metric);
  if (!entry) return { present: true, entryPresent: false };
  const zone = ownVal(entry, 'zone');
  const flag = ownVal(entry, 'upperEdgePass');
  const approvedBy = ownVal(entry, 'approvedBy');
  const decisionRef = ownVal(entry, 'decisionRef');
  return {
    present: true,
    entryPresent: true,
    zone: typeof zone === 'string' ? zone : null,
    upperEdgePass: flag === true,
    upperEdgePassRaw: typeof flag === 'boolean' ? flag : null,
    approvedBy: isNonWhitespaceString(approvedBy) ? approvedBy : null,
    decisionRef: isNonWhitespaceString(decisionRef) ? decisionRef : null,
  };
}

function rulingApproved(ruling) {
  return ruling.present === true
    && ruling.entryPresent === true
    && ruling.zone === M2_INTERVAL_ZONES.upperEdge
    && ruling.upperEdgePass === true
    && ruling.approvedBy !== null
    && ruling.decisionRef !== null;
}

function computeIntervalSummary(snapshot, thresholds) {
  const cd = ownObj(snapshot, 'coldDeck');
  const out = {};
  for (const metric of ['frameMs', 'wallToSettled']) {
    const dist = cd ? readDistribution(ownVal(cd, metric)) : null;
    const target = thresholds[metric].target;
    const upper = thresholds[metric].upper;
    const zone = dist ? classifyZone(dist.worst, target, upper) : null;
    const ruling = readRuling(snapshot, metric);
    out[metric] = {
      median: dist ? dist.median : null,
      p95: dist ? dist.p95 : null,
      worst: dist ? dist.worst : null,
      zone,
      target,
      upper,
      declaredZone: ruling.present && ruling.entryPresent ? ruling.zone : null,
      upperEdgePass: ruling.present && ruling.entryPresent ? ruling.upperEdgePass === true : null,
      approvedBy: ruling.present && ruling.entryPresent ? ruling.approvedBy : null,
      decisionRef: ruling.present && ruling.entryPresent ? ruling.decisionRef : null,
      approvalValid: zone === M2_INTERVAL_ZONES.upperEdge && rulingApproved(ruling),
    };
  }
  out.upperEdgeUsed = out.frameMs.zone === M2_INTERVAL_ZONES.upperEdge || out.wallToSettled.zone === M2_INTERVAL_ZONES.upperEdge;
  out.noGo = out.frameMs.zone === M2_INTERVAL_ZONES.noGo || out.wallToSettled.zone === M2_INTERVAL_ZONES.noGo;
  return out;
}

// ---------------------------------------------------------------------------
// Gate evaluators.
// ---------------------------------------------------------------------------

function baseGate(gateId, label, threshold) {
  return { gateId, label, threshold, measured: null, status: 'fail', reason: 'missing', message: '' };
}

function evaluateWindowGate(windowInfo) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.windowValid,
    'M2 正式门干净独占窗（outerMeta 复核 windowValid/exclusiveWindow）',
    'outerMeta-verified windowValid=true && exclusiveWindow=true（docs/06 §4.3）',
  );
  const measured = {
    windowValid: windowInfo.windowValid === true,
    exclusiveWindow: windowInfo.exclusiveWindow === true,
    source: windowInfo.source,
    outerMetaPresent: windowInfo.outerMetaPresent === true,
    failedChecks: Array.isArray(windowInfo.failedChecks) ? windowInfo.failedChecks.slice() : [],
  };
  const ok = windowInfo.outerMetaPresent === true
    && windowInfo.windowValid === true
    && windowInfo.exclusiveWindow === true
    && windowInfo.source === 'outerMeta-verified';
  if (ok) {
    return { ...gate, measured, status: 'pass', reason: 'ok', message: 'outerMeta 现场复核通过：windowValid=true, exclusiveWindow=true' };
  }
  return {
    ...gate,
    measured,
    status: 'fail',
    reason: windowInfo.outerMetaPresent !== true ? 'missing' : 'window-unverified',
    message: `干净独占窗未通过：${windowInfo.message}`,
  };
}

function evaluateTimingGate(gateId, label, metric, interval, threshold, windowOk) {
  const gate = baseGate(
    gateId,
    label,
    `target<=${threshold.target}ms；upper-edge (${threshold.target}, ${threshold.upper}]ms 需显式 upper-edge-pass；>${threshold.upper}ms No-Go`,
  );
  gate.targetThreshold = threshold.target;
  gate.upperThreshold = threshold.upper;
  gate.median = null;
  gate.p95 = null;
  gate.zone = null;
  if (!windowOk) {
    return { ...gate, status: 'not-measured', reason: 'unverified-window', message: `${label} 未在 outerMeta 复核有效的独占窗内测量` };
  }
  const info = interval[metric];
  if (info.worst === null || info.zone === null) {
    return {
      ...gate,
      status: 'fail',
      reason: 'missing',
      message: `missing：缺少 coldDeck.${metric} 的有效 median/p95 分布（非负有限且 median<=p95）`,
    };
  }
  const base = { ...gate, measured: info.worst, median: info.median, p95: info.p95, zone: info.zone };
  if (info.zone === M2_INTERVAL_ZONES.targetPass) {
    return { ...base, status: 'pass', reason: 'ok', message: `${label} 最差统计量 ${info.worst} <= 目标 ${threshold.target}（target-pass）` };
  }
  if (info.zone === M2_INTERVAL_ZONES.upperEdge) {
    if (info.approvalValid) {
      return {
        ...base,
        status: 'pass',
        reason: 'upper-edge-pass',
        message: `${label} 最差统计量 ${info.worst} 落在上沿 (${threshold.target}, ${threshold.upper}]，已具备显式 upper-edge-pass（approvedBy=${info.approvedBy}, decisionRef=${info.decisionRef}）`,
      };
    }
    return {
      ...base,
      status: 'fail',
      reason: 'upper-edge-not-approved',
      message: `${label} 最差统计量 ${info.worst} 落在上沿 (${threshold.target}, ${threshold.upper}]，缺显式 upperEdgePass=true 旗标或 approvedBy/decisionRef 记录`,
    };
  }
  return {
    ...base,
    status: 'fail',
    reason: 'threshold-exceeded',
    message: `${label} 最差统计量 ${info.worst} > 上沿 ${threshold.upper}（No-Go）`,
  };
}

function evaluateColdDeckDisclosureGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.coldDeckDisclosure,
    '冷卡组双口径强制披露（syncMs、rowT、nativeDist 原生参考分布）',
    'coldDeck.syncMs / coldDeck.rowT / coldDeck.nativeDist.frameMs+wallToSettled 均存在且有效',
  );
  const cd = ownObj(snapshot, 'coldDeck');
  if (!cd) {
    return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 coldDeck 节' };
  }
  const problems = [];
  const syncMs = ownVal(cd, 'syncMs');
  const rowT = ownVal(cd, 'rowT');
  if (!(typeof syncMs === 'number' && Number.isFinite(syncMs) && syncMs >= 0)) problems.push('coldDeck.syncMs');
  if (!(typeof rowT === 'number' && Number.isFinite(rowT) && rowT >= 0)) problems.push('coldDeck.rowT');
  const nd = ownObj(cd, 'nativeDist');
  let nativeFrame = null;
  let nativeWall = null;
  if (!nd) {
    problems.push('coldDeck.nativeDist');
  } else {
    nativeFrame = readDistribution(ownVal(nd, 'frameMs'));
    nativeWall = readDistribution(ownVal(nd, 'wallToSettled'));
    if (!nativeFrame) problems.push('coldDeck.nativeDist.frameMs');
    if (!nativeWall) problems.push('coldDeck.nativeDist.wallToSettled');
  }
  const measured = {
    syncMs: typeof syncMs === 'number' ? syncMs : null,
    rowT: typeof rowT === 'number' ? rowT : null,
    nativeFrameMs: nativeFrame ? { median: nativeFrame.median, p95: nativeFrame.p95 } : null,
    nativeWallToSettled: nativeWall ? { median: nativeWall.median, p95: nativeWall.p95 } : null,
  };
  if (problems.length > 0) {
    return { ...gate, measured, status: 'fail', reason: 'missing', message: `冷卡组强制披露缺失/无效：${problems.join(', ')}` };
  }
  return { ...gate, measured, status: 'pass', reason: 'ok', message: 'syncMs/rowT/nativeDist 双口径披露完整' };
}

function evaluateIntervalRulingGate(snapshot, interval) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.intervalRuling,
    '上沿区间裁决（(20,25]/(40,50] 需显式 upper-edge-pass；>25/>50 一律 No-Go）',
    'declared zone === measured zone；upper-edge 需 upperEdgePass=true + approvedBy + decisionRef；no-go 不可豁免',
  );
  const sectionF = snapField(snapshot, 'intervalRuling');
  if (!sectionF.present) {
    return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 intervalRuling 节（上沿区间需显式裁决）' };
  }
  if (sectionF.unreadable || !isPlainObject(sectionF.value)) {
    return { ...gate, status: 'fail', reason: 'invalid', message: 'intervalRuling 必须为对象（frameMs/wallToSettled）' };
  }
  const section = sectionF.value;
  const problems = [];
  const codes = new Set();
  const add = (code, message) => {
    codes.add(code);
    problems.push(message);
  };
  const declared = { frameMs: null, wallToSettled: null };
  for (const metric of ['frameMs', 'wallToSettled']) {
    const info = interval[metric];
    const entryF = snapField(section, metric);
    if (!entryF.present) {
      add('missing', `${metric}: 缺少 intervalRuling.${metric}`);
      declared[metric] = { declaredZone: null, upperEdgePass: null, approvedBy: null, decisionRef: null };
      continue;
    }
    if (entryF.unreadable || !isPlainObject(entryF.value)) {
      add('invalid', `${metric}: intervalRuling.${metric} 非对象`);
      declared[metric] = { declaredZone: null, upperEdgePass: null, approvedBy: null, decisionRef: null };
      continue;
    }
    const zone = ownVal(entryF.value, 'zone');
    const flag = ownVal(entryF.value, 'upperEdgePass');
    const approvedBy = ownVal(entryF.value, 'approvedBy');
    const decisionRef = ownVal(entryF.value, 'decisionRef');
    declared[metric] = {
      declaredZone: typeof zone === 'string' ? zone : null,
      upperEdgePass: typeof flag === 'boolean' ? flag : null,
      approvedBy: isNonWhitespaceString(approvedBy) ? approvedBy : null,
      decisionRef: isNonWhitespaceString(decisionRef) ? decisionRef : null,
    };
    if (info.zone === null) {
      add('invalid', `${metric}: 实测分布无效，无法裁决区间`);
      continue;
    }
    if (declared[metric].declaredZone !== info.zone) {
      add('zone-mismatch', `${metric}: zone 不一致（declared=${safeText(declared[metric].declaredZone)}, measured=${info.zone}）`);
    }
    if (info.zone === M2_INTERVAL_ZONES.noGo) {
      add('no-go', `${metric}: worst=${info.worst} > upper ${info.upper}，一律 No-Go（upperEdgePass 不可豁免）`);
    } else if (info.zone === M2_INTERVAL_ZONES.upperEdge) {
      if (declared[metric].upperEdgePass !== true) add('upper-edge-unapproved', `${metric}: 落在上沿区间，缺 upperEdgePass=true 显式旗标`);
      if (declared[metric].approvedBy === null || declared[metric].decisionRef === null) {
        add('upper-edge-unapproved', `${metric}: 上沿通过缺 approvedBy/decisionRef 记录`);
      }
    } else if (declared[metric].upperEdgePass === true) {
      add('zone-mismatch', `${metric}: target-pass 不应声明 upperEdgePass=true`);
    }
  }
  const measured = { frameMs: declared.frameMs, wallToSettled: declared.wallToSettled };
  if (problems.length === 0) {
    return { ...gate, measured, status: 'pass', reason: 'ok', message: 'intervalRuling 与实测区间一致，所需上沿旗标齐备' };
  }
  const reason = codes.has('no-go') ? 'no-go'
    : codes.has('zone-mismatch') ? 'mismatch'
    : codes.has('missing') ? 'missing'
    : codes.has('upper-edge-unapproved') ? 'upper-edge-not-approved'
    : 'invalid';
  return { ...gate, measured, status: 'fail', reason, message: `intervalRuling 未通过：${problems.join('；')}` };
}

function evaluateP0Gate(snapshot, kind) {
  const isSnapshot = kind === 'snapshot';
  const gate = baseGate(
    isSnapshot ? M2_FORMAL_GATE_IDS.p0Snapshot : M2_FORMAL_GATE_IDS.p0Events,
    isSnapshot ? 'P0 行为双跑快照对拍 100%（含 onlyReference/onlyAdapted/compared/truncated 披露）' : 'P0 行为双跑事件轨迹对拍 100%',
    isSnapshot
      ? 'passed===compared && compared>0 && onlyReference=0 && onlyAdapted=0 && truncated=0 && ignoreRects=false'
      : 'passed===compared && compared>0 && truncated=0',
  );
  const p0 = ownObj(snapshot, 'p0');
  if (!p0) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 p0 节' };
  const section = ownObj(p0, kind);
  if (!section) return { ...gate, status: 'fail', reason: 'missing', message: `missing：缺少 p0.${kind}` };

  const problems = [];
  const flags = new Set();
  const add = (flag, message) => { flags.add(flag); problems.push(message); };
  const compared = ownVal(section, 'compared');
  const passed = ownVal(section, 'passed');
  const truncated = ownVal(section, 'truncated');
  const comparedOk = isNonNegativeInteger(compared) && compared > 0;
  const passedOk = isNonNegativeInteger(passed);
  const truncatedOk = isNonNegativeInteger(truncated);
  if (!comparedOk) add('missing', `p0.${kind}.compared=${safeText(compared)} 非正整数（0 对比不得判绿）`);
  if (!passedOk) add('missing', `p0.${kind}.passed=${safeText(passed)} 非非负整数`);
  if (!truncatedOk) add('missing', `p0.${kind}.truncated=${safeText(truncated)} 非非负整数`);
  if (comparedOk && passedOk && passed !== compared) add('mismatch', `p0.${kind}.passed=${passed} !== compared=${compared}`);
  if (truncatedOk && truncated !== 0) add('truncated', `p0.${kind}.truncated=${truncated} > 0（截断不得判 100%）`);

  let onlyReference = null;
  let onlyAdapted = null;
  let ignoreRects = null;
  if (isSnapshot) {
    onlyReference = ownVal(section, 'onlyReference');
    onlyAdapted = ownVal(section, 'onlyAdapted');
    ignoreRects = ownVal(section, 'ignoreRects');
    if (!isNonNegativeInteger(onlyReference)) add('missing', `p0.snapshot.onlyReference=${safeText(onlyReference)} 非非负整数`);
    else if (onlyReference !== 0) add('only-reference', `p0.snapshot.onlyReference=${onlyReference} > 0`);
    if (!isNonNegativeInteger(onlyAdapted)) add('missing', `p0.snapshot.onlyAdapted=${safeText(onlyAdapted)} 非非负整数`);
    else if (onlyAdapted !== 0) add('only-adapted', `p0.snapshot.onlyAdapted=${onlyAdapted} > 0`);
    if (ignoreRects !== false) add('ignore-rects', `p0.snapshot.ignoreRects=${safeText(ignoreRects)}（正式 M2 P0 必须 false，零几何容差）`);
  }

  const games = ownArr(p0, 'games');
  if (games === null) {
    add('missing-games', 'p0.games 缺失或非数组');
  } else {
    for (const req of M2_FORMAL_PREFERRED_GAMES) {
      if (!games.includes(req)) add('missing-games', `p0.games 缺 M2 首选游戏 ${req}`);
    }
  }

  const measured = isSnapshot
    ? { compared: comparedOk ? compared : null, passed: passedOk ? passed : null, truncated: truncatedOk ? truncated : null, onlyReference: isNonNegativeInteger(onlyReference) ? onlyReference : null, onlyAdapted: isNonNegativeInteger(onlyAdapted) ? onlyAdapted : null, ignoreRects: typeof ignoreRects === 'boolean' ? ignoreRects : null }
    : { compared: comparedOk ? compared : null, passed: passedOk ? passed : null, truncated: truncatedOk ? truncated : null };
  if (problems.length === 0) {
    return { ...gate, measured, status: 'pass', reason: 'ok', message: `p0.${kind} 全量对拍通过（passed=compared=${compared}，无 only/truncated 泄漏）` };
  }
  const reason = flags.has('missing') ? 'missing'
    : flags.has('mismatch') ? 'mismatch'
    : flags.has('only-reference') ? 'only-reference'
    : flags.has('only-adapted') ? 'only-adapted'
    : flags.has('truncated') ? 'truncated'
    : flags.has('ignore-rects') ? 'ignore-rects'
    : 'missing-games';
  return { ...gate, measured, status: 'fail', reason, message: `p0.${kind} 未通过：${problems.join('；')}` };
}

function evaluatePageErrorsGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.pageErrorsSweep,
    '9 款游戏安全巡检（pageerror=0 + 非 favicon 404=0 + unhandled rejection=0 + 无白屏/crash；missing=unknown）',
    '9/9 measured && pageErrorsTotal=0 && nonFavicon404Total=0 && unhandledRejectionsTotal=0 && whiteScreenCount=0 && crashCount=0',
  );
  const peF = snapField(snapshot, 'pageErrors');
  if (!peF.present) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 pageErrors 节' };
  if (peF.unreadable || !isPlainObject(peF.value)) return { ...gate, status: 'fail', reason: 'invalid', message: 'pageErrors 必须为对象' };
  const pe = peF.value;
  const perGameF = snapField(pe, 'perGame');
  if (!perGameF.present) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 pageErrors.perGame 九款游戏巡检条目' };
  if (perGameF.unreadable || !Array.isArray(perGameF.value)) return { ...gate, status: 'fail', reason: 'invalid', message: 'pageErrors.perGame 必须为数组' };
  const entries = perGameF.value;

  const problems = [];
  const codes = new Set();
  const add = (code, message) => { codes.add(code); problems.push(message); };
  const byGame = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainObject(entry)) {
      add('invalid', `pageErrors.perGame[${i}] 非对象`);
      continue;
    }
    const gameId = ownVal(entry, 'gameId');
    if (!isNonEmptyString(gameId) || !M2_FORMAL_GAME_SET.has(gameId)) {
      add('invalid', `pageErrors.perGame[${i}].gameId 无效（${safeText(gameId)}）`);
      continue;
    }
    if (byGame.has(gameId)) {
      add('inconsistent', `pageErrors.perGame 重复登记 ${gameId}`);
      continue;
    }
    byGame.set(gameId, entry);
  }
  const missingEntries = M2_FORMAL_GAMES.filter((g) => !byGame.has(g));
  if (missingEntries.length > 0) add('missing', `pageErrors.perGame 缺少游戏巡检记录：${missingEntries.join(', ')}（missing 视为 unknown，不判绿）`);

  const sums = {};
  for (const [totalKey] of PAGE_ERROR_TOTAL_FIELDS) sums[totalKey] = 0;
  const unknownGames = [];
  for (const gameId of M2_FORMAL_GAMES) {
    const entry = byGame.get(gameId);
    if (!entry) continue;
    const measured = ownVal(entry, 'measured');
    if (measured === false) {
      unknownGames.push(gameId);
      add('unknown', `游戏 ${gameId} measured=false（unknown 状态不判绿）`);
    } else if (measured !== true) {
      add('invalid', `游戏 ${gameId} measured=${safeText(measured)} 非布尔值`);
    }
    for (const [totalKey, perKey] of PAGE_ERROR_TOTAL_FIELDS) {
      const v = ownVal(entry, perKey);
      if (!isNonNegativeInteger(v)) add('invalid', `${gameId}.${perKey}=${safeText(v)} 非非负整数`);
      else sums[totalKey] += v;
    }
  }

  const declaredMissingRaw = ownVal(pe, 'missingGames');
  if (!Array.isArray(declaredMissingRaw)) {
    add('invalid', 'pageErrors.missingGames 必须为字符串数组（无缺失时为 []）');
  } else {
    const declaredSet = new Set();
    for (const g of declaredMissingRaw) {
      if (!isNonEmptyString(g) || !M2_FORMAL_GAME_SET.has(g)) add('invalid', `pageErrors.missingGames 含无效游戏 ${safeText(g)}`);
      else if (declaredSet.has(g)) add('inconsistent', `pageErrors.missingGames 重复登记 ${g}`);
      else declaredSet.add(g);
    }
    for (const g of unknownGames) {
      if (!declaredSet.has(g)) add('inconsistent', `游戏 ${g} measured=false 未登记在 missingGames`);
    }
    for (const g of declaredSet) {
      if (!unknownGames.includes(g)) add('inconsistent', `missingGames 宣称 ${g} 缺失但 perGame.measured 非 false`);
    }
  }

  const totals = {};
  for (const [totalKey] of PAGE_ERROR_TOTAL_FIELDS) {
    const declared = ownVal(pe, totalKey);
    totals[totalKey] = isNonNegativeInteger(declared) ? declared : null;
    if (!isNonNegativeInteger(declared)) {
      add('invalid', `pageErrors.${totalKey}=${safeText(declared)} 非非负整数`);
      continue;
    }
    if (declared !== sums[totalKey]) add('inconsistent', `pageErrors.${totalKey}=${declared} 与 perGame 逐项合计 ${sums[totalKey]} 不一致`);
    if (declared !== 0) add('nonzero', `pageErrors.${totalKey}=${declared} > 0`);
  }

  const measured = {
    totals,
    sums,
    missingGames: Array.isArray(declaredMissingRaw) ? declaredMissingRaw.slice() : null,
    unknownGames: unknownGames.slice(),
  };
  if (problems.length === 0) {
    return { ...gate, measured, status: 'pass', reason: 'ok', message: '9 款游戏全部 measured=true 且 pageerror/非 favicon 404/rejection/白屏/crash 全为 0' };
  }
  const reason = codes.has('missing') ? 'missing'
    : codes.has('invalid') ? 'invalid'
    : codes.has('inconsistent') ? 'inconsistent'
    : codes.has('nonzero') ? 'nonzero'
    : 'unknown';
  return { ...gate, measured, status: 'fail', reason, message: `pageErrors 未通过：${problems.join('；')}` };
}

function readCircuit(snapshot) {
  const cdF = snapField(snapshot, 'circuitDrill');
  if (!cdF.present) return { missing: true };
  if (cdF.unreadable || !isPlainObject(cdF.value)) return { invalid: true };
  return { value: cdF.value };
}

function evaluateCircuitPinGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.circuitL3Pin,
    '回退熔断：同组件 1 秒内 L3 回退 >5 次钉在 L3 至离屏',
    `windowMs=${M2_FORMAL_CIRCUIT_RULES.windowMs} && pinThreshold=${M2_FORMAL_CIRCUIT_RULES.pinThreshold} && l3FallbackCount>=${M2_FORMAL_CIRCUIT_RULES.minL3Fallbacks} && pinnedToL3=true && pinnedAtFallback=${M2_FORMAL_CIRCUIT_RULES.pinAtFallbackOrdinal}`,
  );
  const drill = readCircuit(snapshot);
  if (drill.missing) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 circuitDrill 节' };
  if (drill.invalid) return { ...gate, status: 'fail', reason: 'invalid', message: 'circuitDrill 必须为对象' };
  const cd = drill.value;
  const windowMs = ownVal(cd, 'windowMs');
  const pinThreshold = ownVal(cd, 'pinThreshold');
  const l3FallbackCount = ownVal(cd, 'l3FallbackCount');
  const pinnedToL3 = ownVal(cd, 'pinnedToL3');
  const pinnedAtFallback = ownVal(cd, 'pinnedAtFallback');
  const measured = {
    windowMs: isNonNegativeInteger(windowMs) ? windowMs : null,
    pinThreshold: isNonNegativeInteger(pinThreshold) ? pinThreshold : null,
    l3FallbackCount: isNonNegativeInteger(l3FallbackCount) ? l3FallbackCount : null,
    pinnedToL3: typeof pinnedToL3 === 'boolean' ? pinnedToL3 : null,
    pinnedAtFallback: isNonNegativeInteger(pinnedAtFallback) ? pinnedAtFallback : null,
  };
  const rules = M2_FORMAL_CIRCUIT_RULES;
  const problems = [];
  let reason = 'pin-not-triggered';
  if (windowMs !== rules.windowMs || pinThreshold !== rules.pinThreshold) {
    problems.push(`熔断参数必须为 windowMs=${rules.windowMs}/pinThreshold=${rules.pinThreshold}（收到 ${safeText(windowMs)}/${safeText(pinThreshold)}）`);
    reason = 'invalid-params';
  } else if (!isNonNegativeInteger(l3FallbackCount) || l3FallbackCount < rules.minL3Fallbacks) {
    problems.push(`l3FallbackCount=${safeText(l3FallbackCount)} 未构造 >${rules.pinThreshold} 次（至少 ${rules.minL3Fallbacks} 次）1 秒内 L3 负例`);
  } else if (pinnedToL3 !== true) {
    problems.push('pinnedToL3 必须为 true（第 6 次起须钉住）');
    reason = 'not-pinned';
  } else if (pinnedAtFallback !== rules.pinAtFallbackOrdinal) {
    problems.push(`pinnedAtFallback=${safeText(pinnedAtFallback)} 必须等于 ${rules.pinAtFallbackOrdinal}（1s 内第 6 次 L3 起钉住）`);
    reason = 'pin-ordinal';
  }
  if (problems.length === 0) return { ...gate, measured, status: 'pass', reason: 'ok', message: '1 秒内 >5 次 L3 回退在第 6 次正确钉住 L3' };
  return { ...gate, measured, status: 'fail', reason, message: `熔断钉住未通过：${problems.join('；')}` };
}

function evaluateCircuitIrRetryGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.circuitIrRetryZero,
    '熔断后 IR 重试次数 = 0（不再尝试 IR 快路径）',
    'irAttemptsWhilePinned === 0',
  );
  const drill = readCircuit(snapshot);
  if (drill.missing) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 circuitDrill 节' };
  if (drill.invalid) return { ...gate, status: 'fail', reason: 'invalid', message: 'circuitDrill 必须为对象' };
  const v = ownVal(drill.value, 'irAttemptsWhilePinned');
  const measured = isNonNegativeInteger(v) ? v : null;
  if (measured === null) return { ...gate, measured, status: 'fail', reason: 'missing', message: `missing：irAttemptsWhilePinned=${safeText(v)} 非非负整数` };
  if (measured !== 0) return { ...gate, measured, status: 'fail', reason: 'nonzero', message: `熔断后 IR 重试 ${measured} 次，要求严格为 0` };
  return { ...gate, measured, status: 'pass', reason: 'ok', message: '熔断后 IR 重试次数为 0' };
}

function evaluateCircuitOffscreenUnpinGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.circuitOffscreenUnpin,
    '离屏/卸载后解除 L3 钉住（下次重新挂载才允许重试 IR）',
    'offscreenUnpinVerified === true && pinnedAfterOffscreen === false',
  );
  const drill = readCircuit(snapshot);
  if (drill.missing) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 circuitDrill 节' };
  if (drill.invalid) return { ...gate, status: 'fail', reason: 'invalid', message: 'circuitDrill 必须为对象' };
  const verified = ownVal(drill.value, 'offscreenUnpinVerified');
  const after = ownVal(drill.value, 'pinnedAfterOffscreen');
  const measured = {
    offscreenUnpinVerified: typeof verified === 'boolean' ? verified : null,
    pinnedAfterOffscreen: typeof after === 'boolean' ? after : null,
  };
  const problems = [];
  if (verified !== true) problems.push(`offscreenUnpinVerified=${safeText(verified)} 必须为 true`);
  if (after !== false) problems.push(`pinnedAfterOffscreen=${safeText(after)} 必须为 false`);
  if (problems.length === 0) return { ...gate, measured, status: 'pass', reason: 'ok', message: '离屏后 L3 钉住已解除并核验' };
  return { ...gate, measured, status: 'fail', reason: 'unpin-not-verified', message: `离屏解钉未通过：${problems.join('；')}` };
}

function evaluateCircuitProbeGate(snapshot) {
  const rules = M2_FORMAL_CIRCUIT_RULES;
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.circuitProbeComplexity,
    '回退探测复杂度 O(变更槽数) 且禁止每帧全树签名',
    `complexity="${rules.complexityLabel}" && wholeTreeSignaturePerFrame=false && changedSlots=0 时 probeIterations=0 && probeIterations[i]===changedSlotsCounts[i]`,
  );
  const drill = readCircuit(snapshot);
  if (drill.missing) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 circuitDrill 节' };
  if (drill.invalid) return { ...gate, status: 'fail', reason: 'invalid', message: 'circuitDrill 必须为对象' };
  const probe = ownObj(drill.value, 'probeComplexity');
  if (!probe) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 circuitDrill.probeComplexity' };
  const complexity = ownVal(probe, 'complexity');
  const wholeTree = ownVal(probe, 'wholeTreeSignaturePerFrame');
  const counts = ownArr(probe, 'changedSlotsCounts');
  const iterations = ownArr(probe, 'probeIterations');
  const measured = {
    complexity: typeof complexity === 'string' ? complexity : null,
    wholeTreeSignaturePerFrame: typeof wholeTree === 'boolean' ? wholeTree : null,
    changedSlotsCounts: counts ? counts.slice() : null,
    probeIterations: iterations ? iterations.slice() : null,
  };
  const problems = [];
  const codes = new Set();
  const add = (code, message) => { codes.add(code); problems.push(message); };
  if (complexity !== rules.complexityLabel) add('complexity-label', `complexity=${safeText(complexity)} 必须等于 ${JSON.stringify(rules.complexityLabel)}`);
  if (wholeTree !== false) add('whole-tree-signature', `wholeTreeSignaturePerFrame=${safeText(wholeTree)} 必须为 false（严禁每帧拼全树签名）`);
  if (!counts) {
    add('invalid', 'changedSlotsCounts 缺失或非数组');
  } else if (counts.length < rules.minProbePoints) {
    add('invalid', `changedSlotsCounts 至少 ${rules.minProbePoints} 个测点（收到 ${counts.length}）`);
  } else {
    for (let i = 0; i < counts.length; i += 1) {
      if (!isNonNegativeInteger(counts[i])) add('invalid', `changedSlotsCounts[${i}]=${safeText(counts[i])} 非非负整数`);
      else if (i === 0 && counts[i] !== 0) add('static-not-zero', `changedSlotsCounts[0]=${counts[i]} 必须为 0（静止组件增量=0）`);
      else if (i > 0 && isNonNegativeInteger(counts[i - 1]) && counts[i] <= counts[i - 1]) add('invalid-order', `changedSlotsCounts 乱序/重复：${counts[i - 1]} -> ${counts[i]}`);
    }
  }
  if (!iterations) {
    add('invalid', 'probeIterations 缺失或非数组');
  } else if (counts && iterations.length !== counts.length) {
    add('invalid', `probeIterations 长度 ${iterations.length} 必须等于 changedSlotsCounts 长度 ${counts.length}`);
  } else {
    for (let i = 0; i < iterations.length; i += 1) {
      if (!isNonNegativeInteger(iterations[i])) add('invalid', `probeIterations[${i}]=${safeText(iterations[i])} 非非负整数`);
    }
    if (counts && iterations.length === counts.length) {
      for (let i = 0; i < counts.length; i += 1) {
        if (!isNonNegativeInteger(counts[i]) || !isNonNegativeInteger(iterations[i])) continue;
        if (counts[i] === 0 && iterations[i] !== 0) add('static-not-zero', `changedSlots=0 时 probeIterations=${iterations[i]} 必须为 0`);
        else if (counts[i] > 0 && iterations[i] !== counts[i]) add('not-linear', `changedSlots=${counts[i]} 时 probeIterations=${iterations[i]} 不等于变更槽数（非 O(变更槽数)）`);
      }
    }
  }
  if (problems.length === 0) return { ...gate, measured, status: 'pass', reason: 'ok', message: '探测循环体执行次数严格等于变更槽数，静止增量为 0，无全树签名' };
  const reason = codes.has('whole-tree-signature') ? 'whole-tree-signature'
    : codes.has('complexity-label') ? 'complexity-label'
    : codes.has('invalid-order') ? 'invalid-order'
    : codes.has('static-not-zero') ? 'static-not-zero'
    : codes.has('not-linear') ? 'not-linear'
    : 'invalid';
  return { ...gate, measured, status: 'fail', reason, message: `复杂度探测未通过：${problems.join('；')}` };
}

function evaluateEnvGate(snapshot) {
  const rules = M2_FORMAL_ENV_RULES;
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.envManifest,
    '正式环境 manifest（Windows Chrome 159 + AMD D3D11 + bundle/wasm sha256 + git SHA）',
    `os.platform=${rules.osPlatform} && chrome major=${rules.chromeMajor} 完整四段版本 && GPU 含 AMD+D3D11 且无参考环境标记 && git SHA 40hex && runtime/compat/wasm sha256 64hex`,
  );
  const envF = snapField(snapshot, 'env');
  if (!envF.present) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 env 环境 manifest' };
  if (envF.unreadable || !isPlainObject(envF.value)) return { ...gate, status: 'fail', reason: 'invalid', message: 'env 必须为对象' };
  const env = envF.value;
  const problems = [];
  const codes = new Set();
  const add = (code, message) => { codes.add(code); problems.push(message); };

  const os = ownObj(env, 'os');
  const osPlatform = os ? ownVal(os, 'platform') : undefined;
  if (osPlatform !== rules.osPlatform) {
    add('os-mismatch', `env.os.platform=${safeText(osPlatform)} 必须为 ${JSON.stringify(rules.osPlatform)}（远程 Linux 仅参考，不用于正式门）`);
  }

  const chrome = ownObj(env, 'chrome');
  const chromeVersion = chrome ? ownVal(chrome, 'version') : undefined;
  const chromeFull = typeof chromeVersion === 'string' && rules.chromeVersionPattern.test(chromeVersion);
  const chromeMajor = chromeFull ? Number(chromeVersion.split('.')[0]) : null;
  if (!chromeFull) {
    add('invalid-field', `env.chrome.version=${safeText(chromeVersion)} 必须为完整四段版本号（major.minor.build.patch）`);
  } else if (chromeMajor !== rules.chromeMajor) {
    add('chrome-mismatch', `env.chrome.version 主版本=${chromeMajor} 必须为 ${rules.chromeMajor}（§2.4.2 正式环境固定，收到 ${JSON.stringify(chromeVersion)}）`);
  }

  const gpu = ownObj(env, 'gpu');
  let gpuText = '';
  if (gpu) {
    for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
      const v = ownVal(gpu, key);
      if (isNonEmptyString(v)) gpuText += `${gpuText ? ' ' : ''}${v}`;
    }
  }
  if (!gpuText) {
    add('gpu-mismatch', 'env.gpu 缺少非空 renderer/unmaskedRenderer 指纹');
  } else {
    for (const needle of rules.gpuRequiredSubstrings) {
      if (!gpuText.includes(needle)) add('gpu-mismatch', `env.gpu 指纹须包含 ${JSON.stringify(needle)}（收到 ${JSON.stringify(gpuText)}）`);
    }
    const gpuTextLower = gpuText.toLowerCase();
    for (const needle of rules.gpuForbiddenSubstrings) {
      if (gpuTextLower.includes(needle.toLowerCase())) add('gpu-mismatch', `env.gpu 指纹含参考环境标记 ${JSON.stringify(needle)}（SwiftShader/Linux 仅参考）`);
    }
  }

  const git = ownObj(env, 'git');
  const gitSha = git ? ownVal(git, 'sha') : undefined;
  if (typeof gitSha !== 'string' || !rules.gitShaPattern.test(gitSha)) {
    add('invalid-field', `env.git.sha=${safeText(gitSha)} 必须为 40 位十六进制 git SHA`);
  }
  const bundles = ownObj(env, 'bundles');
  const runtimeSha256 = bundles ? ownVal(bundles, 'runtimeSha256') : undefined;
  const compatSha256 = bundles ? ownVal(bundles, 'compatSha256') : undefined;
  if (typeof runtimeSha256 !== 'string' || !rules.sha256Pattern.test(runtimeSha256)) add('invalid-field', 'env.bundles.runtimeSha256 必须为 64 位十六进制 sha256');
  if (typeof compatSha256 !== 'string' || !rules.sha256Pattern.test(compatSha256)) add('invalid-field', 'env.bundles.compatSha256 必须为 64 位十六进制 sha256');
  const wasm = ownObj(env, 'wasm');
  const layoutKernelSha256 = wasm ? ownVal(wasm, 'layoutKernelSha256') : undefined;
  const fontSha256 = wasm ? ownVal(wasm, 'fontSha256') : undefined;
  if (typeof layoutKernelSha256 !== 'string' || !rules.sha256Pattern.test(layoutKernelSha256)) add('invalid-field', 'env.wasm.layoutKernelSha256 必须为 64 位十六进制 sha256');
  if (typeof fontSha256 !== 'string' || !rules.sha256Pattern.test(fontSha256)) add('invalid-field', 'env.wasm.fontSha256 必须为 64 位十六进制 sha256');

  const measured = {
    osPlatform: typeof osPlatform === 'string' ? osPlatform : null,
    chromeVersion: typeof chromeVersion === 'string' ? chromeVersion : null,
    gpuText: gpuText || null,
    gitSha: typeof gitSha === 'string' ? gitSha : null,
    runtimeSha256: typeof runtimeSha256 === 'string' ? runtimeSha256 : null,
    compatSha256: typeof compatSha256 === 'string' ? compatSha256 : null,
    layoutKernelSha256: typeof layoutKernelSha256 === 'string' ? layoutKernelSha256 : null,
    fontSha256: typeof fontSha256 === 'string' ? fontSha256 : null,
  };
  if (problems.length === 0) return { ...gate, measured, status: 'pass', reason: 'ok', message: 'env manifest 完整且匹配正式环境（win32 + Chrome 159 + AMD D3D11 + sha256/git SHA）' };
  const reason = codes.has('invalid-field') ? 'invalid-field'
    : codes.has('chrome-mismatch') ? 'chrome-mismatch'
    : codes.has('gpu-mismatch') ? 'gpu-mismatch'
    : 'os-mismatch';
  return { ...gate, measured, status: 'fail', reason, message: `env manifest 未通过：${problems.join('；')}` };
}

function evaluateEvidenceLayersGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.evidenceLayers,
    '证据分层（measured / estimatedOrInference / unverified）',
    '三键均为非空字符串数组，measured 非空',
  );
  const elF = snapField(snapshot, 'evidenceLayers');
  if (!elF.present) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 evidenceLayers 节' };
  if (elF.unreadable || !isPlainObject(elF.value)) return { ...gate, status: 'fail', reason: 'invalid', message: 'evidenceLayers 必须为对象' };
  const el = elF.value;
  const problems = [];
  const measured = {};
  for (const key of M2_FORMAL_EVIDENCE_LAYER_KEYS) {
    const arr = ownArr(el, key);
    if (arr === null) {
      problems.push(`evidenceLayers.${key} 缺失或非数组`);
      measured[key] = null;
      continue;
    }
    if (key === 'measured' && arr.length === 0) problems.push('evidenceLayers.measured 不能为空数组');
    let allStrings = true;
    for (let i = 0; i < arr.length; i += 1) {
      if (!isNonEmptyString(arr[i])) {
        allStrings = false;
        problems.push(`evidenceLayers.${key}[${i}] 必须为非空字符串`);
        break;
      }
    }
    measured[key] = allStrings ? arr.slice() : null;
  }
  if (problems.length === 0) return { ...gate, measured, status: 'pass', reason: 'ok', message: '证据分层 measured/estimatedOrInference/unverified 完整' };
  return { ...gate, measured, status: 'fail', reason: 'invalid', message: `evidenceLayers 未通过：${problems.join('；')}` };
}

function evaluateDisclosureGate(snapshot) {
  const gate = baseGate(
    M2_FORMAL_GATE_IDS.disclosureDeclared,
    '忽略区域与 live 字段显式披露（#floaters child-subtree + battleState.timerText / hudState.timeText）',
    `ignoreRects=false && regions=[{gameId:"${M2_FORMAL_REQUIRED_REGION.gameId}",selector:"${M2_FORMAL_REQUIRED_REGION.selector}",scope:"${M2_FORMAL_REQUIRED_REGION.scope}"}] && liveFields=[battleState.timerText, hudState.timeText]（不得多报/少报）`,
  );
  const dF = snapField(snapshot, 'disclosure');
  if (!dF.present) return { ...gate, status: 'fail', reason: 'missing', message: 'missing：缺少 disclosure 节' };
  if (dF.unreadable || !isPlainObject(dF.value)) return { ...gate, status: 'fail', reason: 'invalid', message: 'disclosure 必须为对象' };
  const d = dF.value;
  const problems = [];
  const codes = new Set();
  const add = (code, message) => { codes.add(code); problems.push(message); };

  const ignoreRects = ownVal(d, 'ignoreRects');
  if (ignoreRects !== false) add('ignore-rects', `disclosure.ignoreRects=${safeText(ignoreRects)} 必须为 false（正式 M2 P0 零几何容差）`);

  const requiredRegionKey = `${M2_FORMAL_REQUIRED_REGION.gameId}::${M2_FORMAL_REQUIRED_REGION.selector}`;
  const regionsArr = ownArr(d, 'regions');
  let hasRequiredRegion = false;
  if (regionsArr === null) {
    add('missing-region', 'disclosure.regions 必须为数组并显式声明 random-dice #floaters child-subtree');
  } else {
    const seenR = new Set();
    for (let i = 0; i < regionsArr.length; i += 1) {
      const r = regionsArr[i];
      if (!isPlainObject(r)) {
        add('invalid', `disclosure.regions[${i}] 非对象`);
        continue;
      }
      const gameId = ownVal(r, 'gameId');
      const selector = ownVal(r, 'selector');
      const scope = ownVal(r, 'scope');
      if (!isNonEmptyString(gameId) || !isNonEmptyString(selector)) {
        add('invalid', `disclosure.regions[${i}] 缺 gameId/selector`);
        continue;
      }
      const key = `${gameId}::${selector}`;
      if (seenR.has(key)) add('duplicate', `disclosure.regions 重复声明 ${key}`);
      seenR.add(key);
      if (scope !== M2_FORMAL_REQUIRED_REGION.scope) {
        add('region-scope', `disclosure.regions[${i}] scope=${safeText(scope)} 必须为 ${JSON.stringify(M2_FORMAL_REQUIRED_REGION.scope)}（只忽略子子树）`);
      }
      if (key === requiredRegionKey) hasRequiredRegion = true;
      else add('extra-region', `disclosure.regions 含未裁决的额外忽略区域 ${key}（仅允许 ${requiredRegionKey}）`);
    }
    if (!hasRequiredRegion) add('missing-region', `disclosure.regions 必须显式声明 ${requiredRegionKey} child-subtree`);
  }

  const requiredLiveKeys = M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => `${f.probe}.${f.field}`);
  const liveArr = ownArr(d, 'liveFields');
  if (liveArr === null) {
    add('missing-live-field', `disclosure.liveFields 必须为数组并显式声明 ${requiredLiveKeys.join(' / ')}`);
  } else {
    const seenL = new Set();
    for (let i = 0; i < liveArr.length; i += 1) {
      const f = liveArr[i];
      if (!isPlainObject(f)) {
        add('invalid', `disclosure.liveFields[${i}] 非对象`);
        continue;
      }
      const probe = ownVal(f, 'probe');
      const fieldName = ownVal(f, 'field');
      if (!isNonEmptyString(probe) || !isNonEmptyString(fieldName)) {
        add('invalid', `disclosure.liveFields[${i}] 缺 probe/field`);
        continue;
      }
      const key = `${probe}.${fieldName}`;
      if (seenL.has(key)) add('duplicate', `disclosure.liveFields 重复声明 ${key}`);
      seenL.add(key);
      if (!requiredLiveKeys.includes(key)) add('extra-live-field', `disclosure.liveFields 含未裁决的额外忽略字段 ${key}`);
    }
    for (const key of requiredLiveKeys) {
      if (!seenL.has(key)) add('missing-live-field', `disclosure.liveFields 缺必需声明 ${key}`);
    }
  }

  const measured = {
    ignoreRects: typeof ignoreRects === 'boolean' ? ignoreRects : null,
    regionCount: regionsArr ? regionsArr.length : null,
    liveFieldCount: liveArr ? liveArr.length : null,
  };
  if (problems.length === 0) {
    return { ...gate, measured, status: 'pass', reason: 'ok', message: 'disclosure 与正式口径完全一致：#floaters child-subtree + battleState.timerText/hudState.timeText，ignoreRects=false' };
  }
  const reason = codes.has('ignore-rects') ? 'ignore-rects'
    : codes.has('missing-region') ? 'missing-region'
    : codes.has('region-scope') ? 'region-scope'
    : codes.has('extra-region') ? 'extra-region'
    : codes.has('missing-live-field') ? 'missing-live-field'
    : codes.has('extra-live-field') ? 'extra-live-field'
    : codes.has('duplicate') ? 'duplicate'
    : 'invalid';
  return { ...gate, measured, status: 'fail', reason, message: `disclosure 未通过：${problems.join('；')}` };
}

// ---------------------------------------------------------------------------
// Verdict assembly.
// ---------------------------------------------------------------------------

function copyDistribution(dist) {
  if (!isPlainObject(dist)) return null;
  const median = ownVal(dist, 'median');
  const p95 = ownVal(dist, 'p95');
  return {
    median: typeof median === 'number' ? median : null,
    p95: typeof p95 === 'number' ? p95 : null,
  };
}

function copyDisclosure(snapshot, interval) {
  const cd = ownObj(snapshot, 'coldDeck');
  const p0 = ownObj(snapshot, 'p0');
  const pe = ownObj(snapshot, 'pageErrors');
  const drill = ownObj(snapshot, 'circuitDrill');
  const env = ownObj(snapshot, 'env');
  const d = ownObj(snapshot, 'disclosure');
  const el = ownObj(snapshot, 'evidenceLayers');

  const bareDist = (obj) => {
    if (!obj) return null;
    return { median: ownVal(obj, 'median') ?? null, p95: ownVal(obj, 'p95') ?? null };
  };
  const copyLayers = (key) => {
    const arr = el ? ownArr(el, key) : null;
    return arr ? arr.map((v) => (typeof v === 'string' ? v : null)) : null;
  };
  const copyStrings = (arr) => (arr ? arr.map((v) => (typeof v === 'string' ? v : null)) : null);
  const copyIntegers = (arr) => (arr ? arr.map((v) => (isNonNegativeInteger(v) ? v : null)) : null);
  const regions = d && ownArr(d, 'regions')
    ? ownArr(d, 'regions').map((r) => (isPlainObject(r) ? {
      gameId: ownVal(r, 'gameId') ?? null,
      selector: ownVal(r, 'selector') ?? null,
      scope: ownVal(r, 'scope') ?? null,
    } : null))
    : null;
  const liveFields = d && ownArr(d, 'liveFields')
    ? ownArr(d, 'liveFields').map((f) => (isPlainObject(f) ? {
      probe: ownVal(f, 'probe') ?? null,
      field: ownVal(f, 'field') ?? null,
    } : null))
    : null;
  const probe = drill ? ownObj(drill, 'probeComplexity') : null;
  const counts = probe ? ownArr(probe, 'changedSlotsCounts') : null;
  const iterations = probe ? ownArr(probe, 'probeIterations') : null;
  const p0Snapshot = p0 ? ownObj(p0, 'snapshot') : null;
  const p0Events = p0 ? ownObj(p0, 'events') : null;
  const p0Games = p0 ? ownArr(p0, 'games') : null;
  return {
    frameMs: {
      median: interval.frameMs.median,
      p95: interval.frameMs.p95,
      zone: interval.frameMs.zone,
      target: interval.frameMs.target,
      upper: interval.frameMs.upper,
      upperEdgePass: interval.frameMs.upperEdgePass,
      approvalValid: interval.frameMs.approvalValid,
    },
    wallToSettled: {
      median: interval.wallToSettled.median,
      p95: interval.wallToSettled.p95,
      zone: interval.wallToSettled.zone,
      target: interval.wallToSettled.target,
      upper: interval.wallToSettled.upper,
      upperEdgePass: interval.wallToSettled.upperEdgePass,
      approvalValid: interval.wallToSettled.approvalValid,
    },
    upperEdgeUsed: interval.upperEdgeUsed === true,
    noGo: interval.noGo === true,
    syncMs: cd ? ownVal(cd, 'syncMs') ?? null : null,
    rowT: cd ? ownVal(cd, 'rowT') ?? null : null,
    nativeDist: cd && ownObj(cd, 'nativeDist')
      ? {
        frameMs: bareDist(ownObj(ownObj(cd, 'nativeDist'), 'frameMs')),
        wallToSettled: bareDist(ownObj(ownObj(cd, 'nativeDist'), 'wallToSettled')),
      }
      : null,
    p0: {
      games: copyStrings(p0Games),
      snapshot: p0Snapshot ? {
        ignoreRects: ownVal(p0Snapshot, 'ignoreRects') ?? null,
        compared: ownVal(p0Snapshot, 'compared') ?? null,
        passed: ownVal(p0Snapshot, 'passed') ?? null,
        onlyReference: ownVal(p0Snapshot, 'onlyReference') ?? null,
        onlyAdapted: ownVal(p0Snapshot, 'onlyAdapted') ?? null,
        truncated: ownVal(p0Snapshot, 'truncated') ?? null,
      } : null,
      events: p0Events ? {
        compared: ownVal(p0Events, 'compared') ?? null,
        passed: ownVal(p0Events, 'passed') ?? null,
        truncated: ownVal(p0Events, 'truncated') ?? null,
      } : null,
    },
    pageErrors: pe ? {
      perGameCount: ownArr(pe, 'perGame') ? ownArr(pe, 'perGame').length : null,
      pageErrorsTotal: ownVal(pe, 'pageErrorsTotal') ?? null,
      nonFavicon404Total: ownVal(pe, 'nonFavicon404Total') ?? null,
      unhandledRejectionsTotal: ownVal(pe, 'unhandledRejectionsTotal') ?? null,
      whiteScreenCount: ownVal(pe, 'whiteScreenCount') ?? null,
      crashCount: ownVal(pe, 'crashCount') ?? null,
      missingGames: copyStrings(ownArr(pe, 'missingGames')),
    } : null,
    circuitDrill: drill ? {
      windowMs: ownVal(drill, 'windowMs') ?? null,
      pinThreshold: ownVal(drill, 'pinThreshold') ?? null,
      l3FallbackCount: ownVal(drill, 'l3FallbackCount') ?? null,
      pinnedToL3: ownVal(drill, 'pinnedToL3') ?? null,
      pinnedAtFallback: ownVal(drill, 'pinnedAtFallback') ?? null,
      irAttemptsWhilePinned: ownVal(drill, 'irAttemptsWhilePinned') ?? null,
      offscreenUnpinVerified: ownVal(drill, 'offscreenUnpinVerified') ?? null,
      pinnedAfterOffscreen: ownVal(drill, 'pinnedAfterOffscreen') ?? null,
      probeComplexity: probe ? {
        complexity: ownVal(probe, 'complexity') ?? null,
        wholeTreeSignaturePerFrame: ownVal(probe, 'wholeTreeSignaturePerFrame') ?? null,
        changedSlotsCounts: copyIntegers(counts),
        probeIterations: copyIntegers(iterations),
      } : null,
    } : null,
    env: env ? {
      osPlatform: ownObj(env, 'os') ? ownVal(ownObj(env, 'os'), 'platform') ?? null : null,
      chromeVersion: ownObj(env, 'chrome') ? ownVal(ownObj(env, 'chrome'), 'version') ?? null : null,
      gpuRenderer: ownObj(env, 'gpu') ? (ownVal(ownObj(env, 'gpu'), 'unmaskedRenderer') ?? ownVal(ownObj(env, 'gpu'), 'renderer') ?? null) : null,
      gitSha: ownObj(env, 'git') ? ownVal(ownObj(env, 'git'), 'sha') ?? null : null,
      runtimeSha256: ownObj(env, 'bundles') ? ownVal(ownObj(env, 'bundles'), 'runtimeSha256') ?? null : null,
      compatSha256: ownObj(env, 'bundles') ? ownVal(ownObj(env, 'bundles'), 'compatSha256') ?? null : null,
      layoutKernelSha256: ownObj(env, 'wasm') ? ownVal(ownObj(env, 'wasm'), 'layoutKernelSha256') ?? null : null,
      fontSha256: ownObj(env, 'wasm') ? ownVal(ownObj(env, 'wasm'), 'fontSha256') ?? null : null,
    } : null,
    regions,
    liveFields,
    ignoreRects: d ? ownVal(d, 'ignoreRects') ?? null : null,
    evidenceLayers: el ? {
      measured: copyLayers('measured'),
      estimatedOrInference: copyLayers('estimatedOrInference'),
      unverified: copyLayers('unverified'),
    } : null,
  };
}

export function renderM2FormalVerdictMarkdown(verdict) {
  const v = isPlainObject(verdict) ? verdict : {};
  const pass = v.formalPass === true;
  const schema = isPlainObject(v.schema) ? v.schema : {};
  const windowInfo = isPlainObject(v.window) ? v.window : {};
  const summary = isPlainObject(v.summary) ? v.summary : {};
  const gates = Array.isArray(v.gates) ? v.gates : [];
  const reasons = Array.isArray(v.rejectedReasons) ? v.rejectedReasons : [];
  const interval = isPlainObject(v.interval) ? v.interval : {};

  const lines = [];
  lines.push('# M2 正式门报告 dry 裁决');
  lines.push('');
  lines.push(`- 结论：**${pass ? 'PASS（正式门通过）' : 'REJECT（拒绝）'}**`);
  lines.push(`- 裁决 schema：\`${M2_FORMAL_VERDICT_SCHEMA_VERSION}\``);
  lines.push(`- 报告 schema：\`${safeText(v.reportSchemaVersion ?? '—')}\`（校验 ${schema.ok === true ? '通过' : `失败 ${safeText(schema.errorCount ?? 0)} 项`}）`);
  lines.push(`- 窗口：windowValid=${safeText(windowInfo.windowValid)}，exclusiveWindow=${safeText(windowInfo.exclusiveWindow)}，source=${safeText(windowInfo.source)}，outerMetaPresent=${safeText(windowInfo.outerMetaPresent)}`);
  lines.push(`- 区间：frameMs=${safeText(interval.frameMs?.zone ?? '—')}（target ${safeText(interval.frameMs?.target ?? '—')} / upper ${safeText(interval.frameMs?.upper ?? '—')}），wallToSettled=${safeText(interval.wallToSettled?.zone ?? '—')}（target ${safeText(interval.wallToSettled?.target ?? '—')} / upper ${safeText(interval.wallToSettled?.upper ?? '—')}）`);
  lines.push(`- 门统计：共 ${safeText(summary.totalCount ?? 0)} 项，pass=${safeText(summary.passedCount ?? 0)}，fail=${safeText(summary.failedCount ?? 0)}，not-measured=${safeText(summary.notMeasuredCount ?? 0)}，missing=${safeText(summary.missingCount ?? 0)}，partial=${safeText(summary.partial)}`);
  if (reasons.length === 0) {
    lines.push('- 拒绝原因：无');
  } else {
    const reasonText = reasons
      .map((reason) => {
        const code = safeText(ownVal(reason, 'code'));
        const message = safeText(ownVal(reason, 'message'));
        return message ? `${code}（${message}）` : code;
      })
      .join('；');
    lines.push(`- 拒绝原因：${reasonText}`);
  }
  lines.push('');
  lines.push('## 门明细');
  lines.push('');
  lines.push('| 门 ID | 检查项 | 阈值 | 实测值 | 状态 | 原因说明 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const gate of gates) {
    const g = isPlainObject(gate) ? gate : {};
    const measured = ownVal(g, 'measured');
    const measuredText = measured === null || measured === undefined ? '—' : mdCell(typeof measured === 'object' ? JSON.stringify(measured) : measured);
    lines.push(`| \`${mdCell(ownVal(g, 'gateId'))}\` | ${mdCell(ownVal(g, 'label'))} | ${mdCell(ownVal(g, 'threshold'))} | ${measuredText} | ${mdCell(ownVal(g, 'status'))} | ${mdCell(ownVal(g, 'message'))} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Evaluate an M2 formal gate report (pure, read-only, fail-closed).
 *
 * @param {unknown} report 报告纯数据（必须含规范 schema 与 outerMeta 原始元数据）
 * @param {{ thresholds?: object, requireExclusiveWindow?: boolean, outerMeta?: object }} [options]
 *   options.thresholds 仅允许收紧（更宽松/非法值被忽略并记 warning）；options 不可提供窗口证据或放宽独占窗要求。
 * @returns {object} 裁决结果（formalPass=true 仅在 schema、outerMeta 复核与全部 M2 门通过时成立）
 */
export function evaluateM2FormalGateReport(report, options = {}) {
  const warnings = [];
  const userThresholds = inspectOptions(options, warnings);
  const { thresholds: appliedThresholds, warnings: thresholdWarnings } = resolveStrictThresholds(userThresholds);
  for (const w of thresholdWarnings) warnings.push(w);

  // Single fail-closed snapshot: every own field read exactly once before any
  // validation/gate work (no schema-vs-gate TOCTOU via stateful getters).
  const { value: snapshot, snapshotErrors } = snapshotM2Report(report);
  const schema = validateM2ReportSnapshot(snapshot, snapshotErrors);

  const windowInfo = evaluateWindowContext(snapshot);
  const windowOk = windowInfo.windowValid === true
    && windowInfo.exclusiveWindow === true
    && windowInfo.source === 'outerMeta-verified'
    && windowInfo.outerMetaPresent === true;

  const interval = computeIntervalSummary(snapshot, appliedThresholds);

  const gates = [
    evaluateWindowGate(windowInfo),
    evaluateTimingGate(M2_FORMAL_GATE_IDS.coldDeckFrameMs, '冷卡组峰值 frameMs 分布（median/p95，ms）', 'frameMs', interval, appliedThresholds.frameMs, windowOk),
    evaluateTimingGate(M2_FORMAL_GATE_IDS.coldDeckWallToSettled, '冷卡组点击→完整上屏 wallToSettled 分布（median/p95，ms）', 'wallToSettled', interval, appliedThresholds.wallToSettled, windowOk),
    evaluateColdDeckDisclosureGate(snapshot),
    evaluateIntervalRulingGate(snapshot, interval),
    evaluateP0Gate(snapshot, 'snapshot'),
    evaluateP0Gate(snapshot, 'events'),
    evaluatePageErrorsGate(snapshot),
    evaluateCircuitPinGate(snapshot),
    evaluateCircuitIrRetryGate(snapshot),
    evaluateCircuitOffscreenUnpinGate(snapshot),
    evaluateCircuitProbeGate(snapshot),
    evaluateEnvGate(snapshot),
    evaluateEvidenceLayersGate(snapshot),
    evaluateDisclosureGate(snapshot),
  ];

  const gateById = new Map(gates.map((g) => [g.gateId, g]));
  const failedGates = gates.filter((g) => g.status === 'fail');
  const notMeasuredGates = gates.filter((g) => g.status === 'not-measured');
  const failedGateIds = failedGates.map((g) => g.gateId);
  const notMeasuredGateIds = notMeasuredGates.map((g) => g.gateId);

  const rejectedReasons = [];
  const reject = (code, message, extra = {}) => rejectedReasons.push({ code, message, ...extra });

  if (!schema.ok) {
    reject('schema-invalid', `M2 正式门报告 schema 校验失败（${schema.errorCount} 项）`, {
      paths: schema.errors.map((e) => e.path),
    });
  }
  if (!windowInfo.outerMetaPresent) {
    reject('outer-meta-missing', '报告缺少可复核的 outerMeta 原始干净窗元数据（禁止仅凭自报 windowValid=true 采信）');
  }
  if (!windowInfo.outerMetaPresent || windowInfo.source !== 'outerMeta-verified') {
    reject('window-not-outer-meta-verified', `窗口证据来源为 ${windowInfo.source}，正式裁决要求 outerMeta-verified`);
  }
  if (windowInfo.conflict) {
    reject('self-reported-window-conflict', '报告/outerMeta 自报 windowValid=true 与 outerMeta 现场复核结果冲突', {
      failedChecks: windowInfo.failedChecks.slice(),
    });
  }
  if (!windowInfo.windowValid) {
    reject('window-invalid', `干净窗复核未通过：${windowInfo.failedChecks.join(', ') || windowInfo.message}`, {
      failedChecks: windowInfo.failedChecks.slice(),
    });
  }
  if (!windowInfo.exclusiveWindow) {
    reject('exclusive-window-unverified', '独占计时窗锁证据未满足（exclusiveWindow=false）');
  }

  for (const metric of ['frameMs', 'wallToSettled']) {
    const info = interval[metric];
    if (info.zone === M2_INTERVAL_ZONES.noGo) {
      reject('interval-no-go', `${metric} worst=${info.worst} > 上沿 ${info.upper}，一律 No-Go`, {
        metric,
        worst: info.worst,
        upper: info.upper,
      });
    } else if (info.zone === M2_INTERVAL_ZONES.upperEdge && !info.approvalValid) {
      reject('upper-edge-not-approved', `${metric} worst=${info.worst} 落在上沿 (${info.target}, ${info.upper}]，缺显式 upper-edge-pass 旗标或 approvedBy/decisionRef 记录`, {
        metric,
        worst: info.worst,
        target: info.target,
        upper: info.upper,
      });
    }
  }
  const intervalGate = gateById.get(M2_FORMAL_GATE_IDS.intervalRuling);
  if (intervalGate && intervalGate.status === 'fail') {
    if (intervalGate.reason === 'missing') {
      reject('interval-ruling-missing', 'intervalRuling 节缺失（上沿区间需显式裁决）');
    } else if (intervalGate.reason === 'mismatch' || intervalGate.reason === 'invalid') {
      reject('interval-ruling-invalid', `intervalRuling 与实测不一致：${intervalGate.message}`);
    }
  }

  const p0Failed = [M2_FORMAL_GATE_IDS.p0Snapshot, M2_FORMAL_GATE_IDS.p0Events]
    .filter((id) => gateById.get(id) && gateById.get(id).status === 'fail');
  if (p0Failed.length > 0) {
    reject('p0-not-full-pass', `P0 行为对拍未达 100%：${p0Failed.join(', ')}`, { failedGateIds: p0Failed });
  }
  const pageErrorsGate = gateById.get(M2_FORMAL_GATE_IDS.pageErrorsSweep);
  if (pageErrorsGate && pageErrorsGate.status === 'fail') {
    reject('page-errors-not-green', `9 款安全巡检未达 pageerror=0（reason=${pageErrorsGate.reason}）：${pageErrorsGate.message}`, {
      reason: pageErrorsGate.reason,
    });
  }
  const circuitFailed = failedGateIds.filter((id) => id.startsWith('circuit-'));
  if (circuitFailed.length > 0) {
    reject('circuit-drill-failed', `回退熔断/复杂度演练未通过：${circuitFailed.join(', ')}`, { failedGateIds: circuitFailed });
  }
  const envGate = gateById.get(M2_FORMAL_GATE_IDS.envManifest);
  if (envGate && envGate.status === 'fail') {
    reject('env-manifest-invalid', `环境 manifest 未通过（reason=${envGate.reason}）：${envGate.message}`);
  }
  const evidenceGate = gateById.get(M2_FORMAL_GATE_IDS.evidenceLayers);
  if (evidenceGate && evidenceGate.status === 'fail') {
    reject('evidence-layers-invalid', `证据分层未通过：${evidenceGate.message}`);
  }
  const disclosureGate = gateById.get(M2_FORMAL_GATE_IDS.disclosureDeclared);
  if (disclosureGate && disclosureGate.status === 'fail') {
    reject('disclosure-invalid', `忽略区域/live 字段披露未通过（reason=${disclosureGate.reason}）：${disclosureGate.message}`);
  }
  if (failedGates.length > 0) {
    reject('gate-failed', `M2 门未通过：${failedGateIds.join(', ')}`, { failedGateIds: failedGateIds.slice() });
  }
  if (notMeasuredGates.length > 0) {
    reject('gate-not-measured', `门未在有效窗口内测量：${notMeasuredGateIds.join(', ')}`, { notMeasuredGateIds: notMeasuredGateIds.slice() });
  }

  let passedCount = 0;
  let missingCount = 0;
  for (const g of gates) {
    if (g.status === 'pass') passedCount += 1;
    else if (g.status === 'fail' && g.reason === 'missing') missingCount += 1;
  }
  const allGatesPass = gates.length === M2_FORMAL_REQUIRED_GATE_COUNT && passedCount === M2_FORMAL_REQUIRED_GATE_COUNT && failedGates.length === 0 && notMeasuredGates.length === 0;
  const summary = {
    overallPass: allGatesPass,
    gateSubsetPass: allGatesPass,
    partial: false,
    scope: 'full',
    totalCount: gates.length,
    passedCount,
    failedCount: failedGates.length,
    missingCount,
    notMeasuredCount: notMeasuredGates.length,
    windowValid: windowInfo.windowValid === true,
    exclusiveWindow: windowInfo.exclusiveWindow === true,
    windowEvidenceSource: windowInfo.source,
    upperEdgeUsed: interval.upperEdgeUsed === true,
    noGo: interval.noGo === true,
  };

  const formalPass = schema.ok === true
    && windowInfo.outerMetaPresent === true
    && windowInfo.windowValid === true
    && windowInfo.exclusiveWindow === true
    && windowInfo.source === 'outerMeta-verified'
    && windowInfo.conflict !== true
    && gates.length === M2_FORMAL_REQUIRED_GATE_COUNT
    && allGatesPass
    && summary.failedCount === 0
    && summary.notMeasuredCount === 0
    && rejectedReasons.length === 0;

  if (formalPass && interval.upperEdgeUsed) {
    warnings.push('本次正式裁决使用了 upper-edge-pass（上沿达标/目标区间未满分），须在 DECISIONS 记录中保留 Chief/用户准入裁决');
  }

  const disclosure = copyDisclosure(snapshot, interval);
  const schemaRawVersion = ownVal(snapshot, 'schemaVersion');
  const reportSchemaVersion = typeof schemaRawVersion === 'string' || typeof schemaRawVersion === 'number'
    ? schemaRawVersion
    : null;

  const verdict = {
    verdictSchemaVersion: M2_FORMAL_VERDICT_SCHEMA_VERSION,
    reportSchemaVersion,
    formalPass,
    accepted: formalPass,
    schema,
    window: {
      windowValid: windowInfo.windowValid === true,
      exclusiveWindow: windowInfo.exclusiveWindow === true,
      source: windowInfo.source,
      verifiedWindowValid: windowInfo.verifiedWindowValid,
      verifiedExclusiveWindow: windowInfo.verifiedExclusiveWindow,
      selfDeclaredWindowValid: windowInfo.selfDeclaredWindowValid,
      selfDeclaredExclusiveWindow: windowInfo.selfDeclaredExclusiveWindow,
      failedChecks: windowInfo.failedChecks.slice(),
      conflict: windowInfo.conflict === true,
      message: windowInfo.message,
      outerMetaPresent: windowInfo.outerMetaPresent === true,
    },
    interval: {
      frameMs: { ...interval.frameMs },
      wallToSettled: { ...interval.wallToSettled },
      upperEdgeUsed: interval.upperEdgeUsed === true,
      noGo: interval.noGo === true,
    },
    gates: gates.map((g) => ({ ...g })),
    summary,
    rejectedReasons,
    thresholds: appliedThresholds,
    disclosure,
    verifiedFields: M2_FORMAL_VERIFIED_FIELDS.slice(),
    warnings,
  };
  verdict.summaryMarkdown = renderM2FormalVerdictMarkdown(verdict);
  return verdict;
}
