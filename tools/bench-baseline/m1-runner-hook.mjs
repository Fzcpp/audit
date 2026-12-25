// M238: generic M1 clean-window runner hook helpers for tools/bench-baseline/wrapper.mjs.
// Pure JS (no Node built-in module imports): normalizes a custom M1 runner's JSON result and maps
// M1 scenario sample counts onto the frozen M219 outerMeta schema, without touching
// the default clash-royale four-block semantics or any frozen threshold/probe.
//
// Custom runner contract (wrapper --runner-script <path> [--runner-args <raw>]... [--runner-args-json <json-array>]):
// - argv: node <runner-script> <runnerArgs...>; the wrapper only swaps the inner command, while
//   drain/chrome.lock/probes/outer release stay inside the wrapper.
// - env: M1_WRAPPER_RUNNER_JSON_OUT (where to write the result JSON), M1_WRAPPER_WORK_DIR,
//   M1_WRAPPER_RUN_TAG, M1_WRAPPER_TOKEN, M1_WRAPPER_LOCK_PID, M1_WRAPPER_CHROME_LOCK_PATH,
//   M1_WRAPPER_TYPORA_ROOT, M1_WRAPPER_GAMES_ROOT, M1_WRAPPER_RUNNER_SCRIPT,
//   optional M1_WRAPPER_CHROME_PATH / M1_WRAPPER_SAMPLE_COUNTS_JSON.
// - result JSON: same normalized shape as runner.mjs output (bare.* / loadMetrics / foreignSummary /
//   foreignChromeMax / environment / gameCommit), or the same field names flattened at top level.
//   bare.* = pageErrorsTotal, lockMissingDuringRunCount, contextsOpenAtEnd, openContextsAfterClose,
//   contextLeakMax, contextTrackingValid, functionalPass, optional sampleCounts.
// - sampleCounts: canonical four blocks (cold-deck/cold-battle/steady-deck/steady-battle) or the M1
//   scenario aliases below; --sample-counts-json overrides runner-reported counts. Missing/invalid
//   values are recorded as 0 (never invented) so sampleCountsMeetMinimum fails honestly.

import {
  validateM1ReportSchema,
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
  M1_FORMAL_MILESTONE,
} from '../m1/formal-gate-schema.mjs';

export const M1_SAMPLE_COUNT_BLOCKS = Object.freeze(['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);

// 冻结映射：M1 场景样本计数 → M219 schema / evaluateWindowValid 要求的四块键。
// 语义沿用四块基线：cold-* 为冷启动样本，steady-* 为稳态样本；deck 为较轻负载，battle 为较重负载。
// 默认 clash-royale 四块基线路径不使用本映射（直接沿用 runner 上报的 canonical 四块键）。
export const M1_SAMPLE_COUNT_ALIASES = Object.freeze({
  'cold-deck': Object.freeze(['m1-cold-mount']),
  'cold-battle': Object.freeze(['m1-hud-l1-burst']),
  'steady-deck': Object.freeze(['m1-scroll-prebaked-backdrop']),
  'steady-battle': Object.freeze(['m1-scroll-live-backdrop']),
});

export const M1_SAMPLE_COUNT_SCENARIO_MAP = Object.freeze(
  Object.fromEntries(
    M1_SAMPLE_COUNT_BLOCKS.flatMap((block) => M1_SAMPLE_COUNT_ALIASES[block].map((alias) => [alias, block])),
  ),
);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function isValidCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function readNonNegInt(obj, key) {
  if (!hasOwn(obj, key)) return null;
  const v = obj[key];
  return isValidCount(v) ? v : null;
}

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function pickBlockCount(block, { runnerSampleCounts, sidecarSampleCounts }) {
  const keys = [block, ...M1_SAMPLE_COUNT_ALIASES[block]];
  for (const [sourceName, sourceObj] of [['sample-counts-json', sidecarSampleCounts], ['runner-result', runnerSampleCounts]]) {
    if (!isPlainObject(sourceObj)) continue;
    const presentKey = keys.find((key) => hasOwn(sourceObj, key));
    if (!presentKey) continue;
    const raw = sourceObj[presentKey];
    if (isValidCount(raw)) {
      return { value: raw, provenance: { source: sourceName, key: presentKey } };
    }
    return {
      value: 0,
      provenance: { source: sourceName, key: presentKey, rejectedValue: describeValue(raw) },
      invalid: { source: sourceName, key: presentKey, value: describeValue(raw) },
    };
  }
  return { value: 0, provenance: { source: null, key: null }, missing: true };
}

/**
 * 把 runner 结果 / --sample-counts-json 侧车的 M1 场景计数解析为 M219 要求的四块 canonical 键。
 * 优先级：sample-counts-json > runner-result；同一来源内 canonical 键 > M1 场景别名。
 * 缺失或非法值一律按 0 计入并如实记录，不补默认数（sampleCountsMeetMinimum 会因此失败）。
 * @param {{ runnerSampleCounts?: object|null, sidecarSampleCounts?: object|null }} [input]
 */
export function resolveM1SampleCounts({ runnerSampleCounts = null, sidecarSampleCounts = null } = {}) {
  const problems = [];
  const sampleCounts = {};
  const provenance = {};
  const missingBlocks = [];
  const invalidEntries = [];

  for (const [label, src] of [['runner-result', runnerSampleCounts], ['sample-counts-json', sidecarSampleCounts]]) {
    if (src !== null && src !== undefined && !isPlainObject(src)) {
      problems.push(`${label} sampleCounts 必须为对象（收到 ${describeValue(src)}）`);
    }
  }

  for (const block of M1_SAMPLE_COUNT_BLOCKS) {
    const picked = pickBlockCount(block, { runnerSampleCounts, sidecarSampleCounts });
    sampleCounts[block] = picked.value;
    provenance[block] = picked.provenance;
    if (picked.missing) {
      missingBlocks.push(block);
      problems.push(`sampleCounts.${block} 缺失（M1 场景键 ${[block, ...M1_SAMPLE_COUNT_ALIASES[block]].join('/')} 均未提供；按 0 计入，sampleCountsMeetMinimum 将失败）`);
    }
    if (picked.invalid) {
      invalidEntries.push({ block, ...picked.invalid });
      problems.push(`sampleCounts.${block} 非法值 ${picked.invalid.source}.${picked.invalid.key}=${picked.invalid.value}（必须为非负整数；按 0 计入）`);
    }
  }

  return { sampleCounts, provenance, missingBlocks, invalidEntries, problems };
}

/**
 * 从自定义 runner 写出的 JSON 中抽取 outerMeta 所需的窗口字段（失败关闭）。
 * 兼容基线 runner 的嵌套形状（bare/loadMetrics/foreignSummary）与同名字段顶层平铺。
 * 缺失/非法字段不造数：计数字段回落 -1、布尔字段回落 false、maxLoadPctObserved 回落 null，并记录 problems。
 * @param {object} runnerResult
 * @param {{ sampleCountsSidecar?: object|null }} [options]
 */
export function extractCustomRunnerWindowFields(runnerResult, { sampleCountsSidecar = null } = {}) {
  const problems = [];
  const raw = isPlainObject(runnerResult) ? runnerResult : null;
  if (!raw) problems.push('runner 结果 JSON 不是对象');
  const r = raw || {};
  const bare = isPlainObject(r.bare) ? r.bare : r;

  const readCount = (key, label) => {
    const value = readNonNegInt(bare, key);
    if (value === null) {
      problems.push(`${label} 缺失或不是非负整数`);
      return -1;
    }
    return value;
  };
  const readBool = (key, label) => {
    if (typeof bare[key] !== 'boolean') {
      problems.push(`${label} 缺失或不是布尔值`);
      return false;
    }
    return bare[key] === true;
  };

  const pageErrorsTotal = readCount('pageErrorsTotal', 'bare.pageErrorsTotal');
  const lockMissingDuringRunCount = readCount('lockMissingDuringRunCount', 'bare.lockMissingDuringRunCount');
  const contextsOpenAtEnd = readCount('contextsOpenAtEnd', 'bare.contextsOpenAtEnd');
  const openContextsAfterClose = readCount('openContextsAfterClose', 'bare.openContextsAfterClose');
  const contextLeakMax = readCount('contextLeakMax', 'bare.contextLeakMax');
  const contextTrackingValid = readBool('contextTrackingValid', 'bare.contextTrackingValid');
  const functionalPass = readBool('functionalPass', 'bare.functionalPass');

  const loadMetrics = isPlainObject(r.loadMetrics) ? r.loadMetrics
    : (isPlainObject(bare.loadMetrics) ? bare.loadMetrics : null);
  let allLoadsOk = false;
  let maxLoadPctObserved = null;
  if (!loadMetrics) {
    problems.push('loadMetrics 缺失（allLoadsOk/maxLoadPctObserved 无法核实）');
  } else {
    if (typeof loadMetrics.allLoadsOk !== 'boolean') {
      problems.push('loadMetrics.allLoadsOk 缺失或不是布尔值');
    } else {
      allLoadsOk = loadMetrics.allLoadsOk === true;
    }
    const maxLoad = loadMetrics.maxLoadPctObserved;
    if (typeof maxLoad === 'number' && Number.isFinite(maxLoad) && maxLoad >= 0) {
      maxLoadPctObserved = maxLoad;
    } else {
      problems.push('loadMetrics.maxLoadPctObserved 缺失或不是非负有限数值');
    }
  }

  const foreignSummary = isPlainObject(r.foreignSummary) ? r.foreignSummary : null;
  let foreignChromeMax = readNonNegInt(r, 'foreignChromeMax');
  if (foreignChromeMax === null && foreignSummary) foreignChromeMax = readNonNegInt(foreignSummary, 'foreignChromeMax');
  if (foreignChromeMax === null) foreignChromeMax = readNonNegInt(bare, 'foreignChromeMax');
  if (foreignChromeMax === null) {
    problems.push('foreignChromeMax 缺失或不是非负整数');
    foreignChromeMax = -1;
  }
  let foreignAccountingConsistent = false;
  if (foreignSummary && typeof foreignSummary.foreignAccountingConsistent === 'boolean') {
    foreignAccountingConsistent = foreignSummary.foreignAccountingConsistent === true;
  } else if (typeof r.foreignAccountingConsistent === 'boolean') {
    foreignAccountingConsistent = r.foreignAccountingConsistent === true;
  } else {
    problems.push('foreignSummary.foreignAccountingConsistent 缺失（无法证明外来 Chrome 计数一致）');
  }
  const foreignCheckCount = readNonNegInt(foreignSummary, 'foreignCheckCount');
  const foreignProcessListFailureCount = readNonNegInt(foreignSummary, 'foreignProcessListFailureCount');

  const runnerSampleCounts = hasOwn(bare, 'sampleCounts') ? bare.sampleCounts
    : (hasOwn(r, 'sampleCounts') ? r.sampleCounts : null);
  const resolvedCounts = resolveM1SampleCounts({ runnerSampleCounts, sidecarSampleCounts: sampleCountsSidecar });
  problems.push(...resolvedCounts.problems);

  const environment = isPlainObject(r.environment) ? r.environment : null;
  const gameCommit = typeof r.gameCommit === 'string' ? r.gameCommit : null;
  const baselineIntegrityAfter = bare.baselineIntegrityAfter ?? r.baselineIntegrityAfter ?? null;

  return {
    pageErrorsTotal,
    lockMissingDuringRunCount,
    contextsOpenAtEnd,
    openContextsAfterClose,
    contextLeakMax,
    contextTrackingValid,
    functionalPass,
    sampleCounts: resolvedCounts.sampleCounts,
    sampleCountsProvenance: resolvedCounts.provenance,
    sampleCountsMissingBlocks: resolvedCounts.missingBlocks,
    sampleCountsInvalidEntries: resolvedCounts.invalidEntries,
    allLoadsOk,
    maxLoadPctObserved,
    foreignChromeMax,
    foreignCheckCount,
    foreignProcessListFailureCount,
    foreignAccountingConsistent,
    environment,
    gameCommit,
    baselineIntegrityAfter,
    problems,
  };
}

/**
 * 只校验 outerMeta 是否满足 M219 validateM1ReportSchema 的 outerMeta 全部约束。
 * 用最小骨架报告调用校验器并过滤出 outerMeta.* 错误，不校验顶层的测量字段（由 M1 报告生产者负责）。
 * @param {object} outerMeta
 */
export function validateOuterMetaAgainstM1Schema(outerMeta) {
  const probeReport = {
    schemaVersion: M1_FORMAL_SCHEMA_VERSION,
    kind: M1_FORMAL_REPORT_KIND,
    milestone: M1_FORMAL_MILESTONE,
    generatedAt: new Date().toISOString(),
    windowValid: true,
    exclusiveWindow: true,
    outerMeta,
  };
  const res = validateM1ReportSchema(probeReport);
  const errors = res.errors.filter((e) => e.path === 'outerMeta' || String(e.path).startsWith('outerMeta.'));
  return {
    ok: errors.length === 0,
    errorCount: errors.length,
    errors,
    nonOuterMetaErrorCount: res.errors.length - errors.length,
    checkedSchemaVersion: M1_FORMAL_SCHEMA_VERSION,
  };
}
