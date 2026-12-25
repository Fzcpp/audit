// M2 formal gate report producer / measurement bundle normalizer
// (docs/06 §2.1/§2.3/§4.3/§4.4/§8 M2, docs/01 INV-20).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// Inputs:
//   - outerMeta: raw clean-window metadata from the outer wrapper (never self-declared)
//   - bundle: audit-m2-measurement-bundle/1 JSON carrying the 4 measurement
//     sections (coldDeck / p0 / pageErrors / circuitDrill) plus the 3 companions
//     (env / evidenceLayers / disclosure), either at bundle top level or under
//     bundle.measurements. circuitDrill may be the flat M339 node or a real M340
//     `circuit-drill/1` section (adapted via toM2FormalCircuitSection; a red /
//     skipped / degraded drill is rejected, never promoted to a pass).
//   - optional companions: env / evidenceLayers / disclosure (separate inputs or
//     bundle fields; both may be given only when canonical-equal)
//   - optional bundle.tierCounts (structure disclosure; merged into
//     disclosure.tierCounts when not already present there)
//   - optional bundle.intervalRuling (derived zone is recomputed from coldDeck
//     and locked M2_THRESHOLDS; a declared zone contradicting the measured zone
//     is rejected; when omitted the producer derives { zone, upperEdgePass:false }
//     and never fabricates an upper-edge approval)
//   - generatedAt: ISO timestamp (optional; defaults to now)
//
// Output: { ok, report, schema, verdict, errors, warnings }. The producer is
// fail-closed: missing fields, unsupported bundle identity, window claims that
// contradict the outerMeta re-verification (evaluateCleanWindow is re-run live),
// self-attestation / exemption smuggling, malformed or non-JSON input, and
// contradictory duplicate inputs all reject the input without emitting a report.
// When the report is schema-valid it is evaluated with the M339 evaluator
// (formalPass=false is a legitimate REJECT verdict on an honest report, not a
// producer failure). Thresholds and window policy are never relaxed here; the
// emitted report/schema/verdict are deep-frozen and the caller's inputs are
// never mutated.

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION,
  M2_THRESHOLDS,
  M2_INTERVAL_ZONES,
  validateM2ReportSchema,
  toM2FormalCircuitSection,
} from './formal-gate-schema.mjs';
import { evaluateM2FormalGateReport } from './formal-gate-evaluator.mjs';

export const M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION = 'audit-m2-measurement-bundle/1';
export const M2_MEASUREMENT_BUNDLE_KIND = 'audit-m2-measurement-bundle';

export const M2_MEASUREMENT_SECTION_NAMES = Object.freeze([
  'coldDeck',
  'p0',
  'pageErrors',
  'circuitDrill',
]);

export const M2_COMPANION_INPUT_NAMES = Object.freeze([
  'env',
  'evidenceLayers',
  'disclosure',
]);

export const M2_BUNDLE_SECTION_NAMES = Object.freeze([
  ...M2_MEASUREMENT_SECTION_NAMES,
  ...M2_COMPANION_INPUT_NAMES,
]);

export const M2_TIER_COUNT_KEYS = Object.freeze([
  'slotPatch',
  'componentLocal',
  'domFallback',
  'pinnedL3',
]);

const UNSAFE_KEYS = Object.freeze(['__proto__']);
const MAX_CLONE_DEPTH = 128;

const WINDOW_CLAIM_KEYS = Object.freeze([
  'windowValid',
  'exclusiveWindow',
  'exclusiveWindowValid',
  'chromeLockHeld',
  'formalWindow',
  'formalWindowValid',
]);

// Report-level verdict claims that a measurement bundle must not smuggle in;
// the producer refuses instead of silently dropping them.
const FORBIDDEN_SELF_ATTESTATION_KEYS = Object.freeze([
  'formalPass',
  'accepted',
  'verdict',
  'gatePass',
  'milestonePass',
  'milestoneGo',
  'formalGatePass',
  'allGatesPass',
  'pass',
]);

const VALID_ZONES = Object.freeze([
  M2_INTERVAL_ZONES.targetPass,
  M2_INTERVAL_ZONES.upperEdge,
  M2_INTERVAL_ZONES.noGo,
]);

const NON_EXCLUSIVE_DECLARATION = /非独占|non-exclusive|非正式|not formal|参考窗|reference-only/i;

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function describe(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function ownField(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined, unreadable: false };
  let value;
  try {
    value = obj[key];
  } catch {
    return { present: true, unreadable: true, value: undefined };
  }
  if (value === undefined) return { present: false, value: undefined, unreadable: false };
  return { present: true, unreadable: false, value };
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    return json === undefined ? 'null' : json;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
  }
  return `{${parts.join(',')}}`;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

// Strict JSON clone / single-read snapshot. Every own field (getters included)
// is read exactly once into a fresh plain tree; non-JSON values, cycles,
// non-plain prototypes (class instances, inherited-section objects), unsafe
// own keys (__proto__) and throwing getters all produce fail-closed errors.
function clonePlain(value, path, errors, seen = new Set(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'number') return value;
  if (type !== 'object') {
    errors.push({
      source: 'producer',
      code: 'invalid-type',
      path: path || '$',
      message: `${path || '$'} 必须为 JSON 值（收到 ${type}）`,
    });
    return undefined;
  }
  if (depth > MAX_CLONE_DEPTH) {
    errors.push({
      source: 'producer',
      code: 'too-deep',
      path: path || '$',
      message: `${path || '$'} 嵌套超过 ${MAX_CLONE_DEPTH} 层，拒绝输入`,
    });
    return undefined;
  }
  if (seen.has(value)) {
    errors.push({
      source: 'producer',
      code: 'cyclic-input',
      path: path || '$',
      message: `${path || '$'} 存在循环引用（拒绝非 JSON 输入）`,
    });
    return undefined;
  }
  seen.add(value);
  try {
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      errors.push({
        source: 'producer',
        code: 'unreadable-field',
        path: path || '$',
        message: `${path || '$'} 无法判定数组形态`,
      });
      return undefined;
    }
    if (isArr) {
      const out = [];
      let len;
      try {
        len = value.length;
      } catch {
        errors.push({
          source: 'producer',
          code: 'unreadable-field',
          path: path || '$',
          message: `${path || '$'} length 无法读取（getter/proxy 抛错）`,
        });
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
        errors.push({
          source: 'producer',
          code: 'invalid-type',
          path: path || '$',
          message: `${path || '$'} 数组长度非法`,
        });
        return undefined;
      }
      for (let i = 0; i < len; i += 1) {
        let item;
        try {
          item = value[i];
        } catch {
          errors.push({
            source: 'producer',
            code: 'unreadable-field',
            path: `${path}[${i}]`,
            message: `${path}[${i}] 无法读取（getter 抛错）`,
          });
          out.push(null);
          continue;
        }
        const cloned = clonePlain(item, `${path}[${i}]`, errors, seen, depth + 1);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) {
      errors.push({
        source: 'producer',
        code: 'invalid-type',
        path: path || '$',
        message: `${path || '$'} 必须为纯 JSON 对象或数组（收到 ${describe(value)}）`,
      });
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      errors.push({
        source: 'producer',
        code: 'unreadable-field',
        path: path || '$',
        message: `${path || '$'} 无法枚举键（getter/proxy 抛错）`,
      });
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      if (UNSAFE_KEYS.includes(key)) {
        errors.push({
          source: 'producer',
          code: 'forbidden-key',
          path: `${path}.${key}`,
          message: `${path}.${key} 为不安全键名，拒绝输入`,
        });
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch {
        errors.push({
          source: 'producer',
          code: 'unreadable-field',
          path: `${path}.${key}`,
          message: `${path}.${key} 无法读取（getter 抛错）`,
        });
        continue;
      }
      if (child === undefined) continue;
      const cloned = clonePlain(child, `${path}.${key}`, errors, seen, depth + 1);
      if (cloned !== undefined) out[key] = cloned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function checkWindowClaimObject(obj, path, errors) {
  if (!isPlainObject(obj)) return;
  for (const key of WINDOW_CLAIM_KEYS) {
    if (!hasOwn(obj, key)) continue;
    if (obj[key] !== true) {
      errors.push({
        source: 'producer',
        code: 'bundle-window-conflict',
        path: `${path}.${key}`,
        message: `${path}.${key}=${describe(obj[key])} 与正式窗要求（outerMeta 复核 windowValid=true / exclusiveWindow=true）冲突`,
      });
    }
  }
}

function validateTierCounts(value, path, errors) {
  const push = (code, fieldPath, message) => errors.push({
    source: 'producer',
    code,
    path: fieldPath,
    message,
  });
  if (!isPlainObject(value)) {
    push('invalid-tier-counts', path, `${path} 必须为对象（slotPatch/componentLocal/domFallback/pinnedL3 非负整数）`);
    return;
  }
  for (const key of M2_TIER_COUNT_KEYS) {
    const field = ownField(value, key);
    if (!field.present) {
      push('invalid-tier-counts', `${path}.${key}`, `缺少 ${path}.${key}（结构指标必须为非负整数）`);
      continue;
    }
    if (!isNonNegativeInteger(field.value)) {
      push('invalid-tier-counts', `${path}.${key}`, `${path}.${key} 必须为非负整数（收到 ${describe(field.value)}）`);
    }
  }
}

/**
 * 归一化并校验 audit-m2-measurement-bundle/1 测量 bundle（纯只读、克隆输入、失败关闭）。
 * 只接受声明了规范 schemaVersion 的 bundle；其它 schema 或旧行内报告以
 * bundle-schema-unsupported 被拒绝。circuitDrill 支持 M339 扁平节点或 M340
 * `circuit-drill/1` 段（经 toM2FormalCircuitSection 映射；未全绿/探针跳过/内部
 * 矛盾一律拒绝）。
 * @param {object} bundleInput
 * @returns {{ ok: boolean, schemaVersion: string, bundleSchemaVersion: unknown, identityOk: boolean,
 *   measurements: Record<string, unknown> | null, env: unknown, evidenceLayers: unknown,
 *   disclosure: unknown, tierCounts: unknown, intervalRuling: unknown, outerMeta: unknown,
 *   errors: Array<object>, warnings: Array<string> }}
 */
export function normalizeM2MeasurementBundle(bundleInput) {
  const errors = [];
  const warnings = [];
  const failResult = (identityOk, extra = {}) => ({
    ok: false,
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundleSchemaVersion: extra.bundleSchemaVersion,
    identityOk,
    measurements: null,
    env: undefined,
    evidenceLayers: undefined,
    disclosure: undefined,
    tierCounts: undefined,
    intervalRuling: undefined,
    outerMeta: undefined,
    errors,
    warnings,
  });

  if (bundleInput === undefined) {
    errors.push({
      source: 'producer',
      code: 'missing-input',
      path: 'bundle',
      message: '缺少必需输入 bundle（audit-m2-measurement-bundle/1 测量 bundle）',
    });
    return failResult(false);
  }

  const cloneErrors = [];
  const bundle = clonePlain(bundleInput, 'bundle', cloneErrors);
  errors.push(...cloneErrors);
  if (cloneErrors.length > 0) return failResult(false);
  if (!isPlainObject(bundle)) {
    errors.push({
      source: 'producer',
      code: 'invalid-type',
      path: 'bundle',
      message: `bundle 必须为 JSON 对象（收到 ${describe(bundle)}）`,
    });
    return failResult(false);
  }

  const observedVersion = hasOwn(bundle, 'schemaVersion') ? bundle.schemaVersion : undefined;
  if (observedVersion !== M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION) {
    errors.push({
      source: 'producer',
      code: 'bundle-schema-unsupported',
      path: 'bundle.schemaVersion',
      message: `测量 bundle 必须声明 schemaVersion=${JSON.stringify(M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION)}（收到 ${describe(observedVersion)}）；其他 schema 或行内报告不能直接充当 M2 正式测量 bundle`,
    });
    return failResult(false, { bundleSchemaVersion: observedVersion });
  }
  if (hasOwn(bundle, 'kind') && bundle.kind !== M2_MEASUREMENT_BUNDLE_KIND) {
    errors.push({
      source: 'producer',
      code: 'bundle-kind-mismatch',
      path: 'bundle.kind',
      message: `bundle.kind 若提供必须等于 ${JSON.stringify(M2_MEASUREMENT_BUNDLE_KIND)}（收到 ${describe(bundle.kind)}）`,
    });
  }

  // Window declaration claims inside the bundle must agree with the formal
  // clean-window protocol; conflicts are refused (never trusted as evidence).
  for (const key of WINDOW_CLAIM_KEYS) {
    if (!hasOwn(bundle, key)) continue;
    if (bundle[key] !== true) {
      errors.push({
        source: 'producer',
        code: 'bundle-window-conflict',
        path: `bundle.${key}`,
        message: `bundle.${key}=${describe(bundle[key])} 与正式窗要求（outerMeta 复核 windowValid=true / exclusiveWindow=true）冲突`,
      });
    }
  }
  if (hasOwn(bundle, 'windowValidFailedChecks')) {
    const failed = bundle.windowValidFailedChecks;
    if (!Array.isArray(failed) || failed.length > 0) {
      errors.push({
        source: 'producer',
        code: 'bundle-window-conflict',
        path: 'bundle.windowValidFailedChecks',
        message: `bundle.windowValidFailedChecks 必须为空数组或不提供（收到 ${describe(failed)}）`,
      });
    }
  }
  if (hasOwn(bundle, 'windowDeclaration') && typeof bundle.windowDeclaration === 'string') {
    if (NON_EXCLUSIVE_DECLARATION.test(bundle.windowDeclaration)) {
      errors.push({
        source: 'producer',
        code: 'bundle-window-conflict',
        path: 'bundle.windowDeclaration',
        message: `bundle.windowDeclaration 声明为非独占/非正式窗，不能产出正式 M2 报告：${bundle.windowDeclaration}`,
      });
    }
  }
  if (hasOwn(bundle, 'exclusivity')) {
    if (!isPlainObject(bundle.exclusivity)) {
      errors.push({
        source: 'producer',
        code: 'invalid-type',
        path: 'bundle.exclusivity',
        message: 'bundle.exclusivity 若提供必须为对象',
      });
    } else {
      checkWindowClaimObject(bundle.exclusivity, 'bundle.exclusivity', errors);
    }
  }

  for (const key of FORBIDDEN_SELF_ATTESTATION_KEYS) {
    if (!hasOwn(bundle, key)) continue;
    errors.push({
      source: 'producer',
      code: 'forbidden-self-attestation-field',
      path: `bundle.${key}`,
      message: `正式 M2 测量 bundle 禁止携带裁决自报字段 bundle.${key}（结论只能由 M339 evaluator 现场裁决）`,
    });
  }

  let nested = null;
  if (hasOwn(bundle, 'measurements')) {
    if (!isPlainObject(bundle.measurements)) {
      errors.push({
        source: 'producer',
        code: 'invalid-type',
        path: 'bundle.measurements',
        message: 'bundle.measurements 若提供必须为对象（容器内放测量段与伴随段）',
      });
    } else {
      nested = bundle.measurements;
    }
  }

  const selected = {};
  for (const name of M2_BUNDLE_SECTION_NAMES) {
    const hasTop = hasOwn(bundle, name);
    const hasNested = nested !== null && hasOwn(nested, name);
    if (!hasTop && !hasNested) {
      if (M2_MEASUREMENT_SECTION_NAMES.includes(name)) {
        errors.push({
          source: 'producer',
          code: 'missing-measurement',
          path: name,
          message: `测量 bundle 缺少必需测量段 ${name}`,
        });
      }
      continue;
    }
    if (hasTop && hasNested && canonicalStringify(bundle[name]) !== canonicalStringify(nested[name])) {
      errors.push({
        source: 'producer',
        code: 'bundle-duplicate-conflict',
        path: name,
        message: `测量段 ${name} 同时出现在 bundle 顶层与 bundle.measurements 且内容不一致`,
      });
      continue;
    }
    selected[name] = hasNested ? nested[name] : bundle[name];
  }

  // circuitDrill: accept the M339 flat node or a real M340 `circuit-drill/1`
  // section. A section that is not fully green (or contradictory) must never be
  // promoted to a passing flat node.
  if (hasOwn(selected, 'circuitDrill')) {
    const cd = selected.circuitDrill;
    if (isPlainObject(cd) && hasOwn(cd, 'schemaVersion')) {
      const cdVersion = cd.schemaVersion;
      if (cdVersion === M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION) {
        const adapted = toM2FormalCircuitSection(cd);
        if (adapted === null) {
          errors.push({
            source: 'producer',
            code: 'circuit-drill-not-green',
            path: 'circuitDrill',
            message: 'circuit-drill/1 段未全绿、探针被跳过、浏览器臂状态非法或内部自相矛盾，拒绝映射为 M2 正式门 circuitDrill（缺失/未通过绝不造 0 或判绿）',
          });
          delete selected.circuitDrill;
        } else {
          selected.circuitDrill = adapted;
        }
      } else {
        errors.push({
          source: 'producer',
          code: 'circuit-drill-schema-unsupported',
          path: 'circuitDrill.schemaVersion',
          message: `circuitDrill.schemaVersion 若提供必须为 ${JSON.stringify(M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION)}（收到 ${describe(cdVersion)}）；M339 扁平节点不得携带 schemaVersion`,
        });
        delete selected.circuitDrill;
      }
    }
  }

  // Optional tierCounts / intervalRuling duplicates (top-level vs measurements).
  let tierCounts;
  const hasTierTop = hasOwn(bundle, 'tierCounts');
  const hasTierNested = nested !== null && hasOwn(nested, 'tierCounts');
  if (hasTierTop && hasTierNested && canonicalStringify(bundle.tierCounts) !== canonicalStringify(nested.tierCounts)) {
    errors.push({
      source: 'producer',
      code: 'bundle-duplicate-conflict',
      path: 'tierCounts',
      message: 'tierCounts 同时出现在 bundle 顶层与 bundle.measurements 且内容不一致',
    });
  } else if (hasTierTop) {
    tierCounts = bundle.tierCounts;
  } else if (hasTierNested) {
    tierCounts = nested.tierCounts;
  }

  let intervalRuling;
  const hasIrrTop = hasOwn(bundle, 'intervalRuling');
  const hasIrrNested = nested !== null && hasOwn(nested, 'intervalRuling');
  if (hasIrrTop && hasIrrNested && canonicalStringify(bundle.intervalRuling) !== canonicalStringify(nested.intervalRuling)) {
    errors.push({
      source: 'producer',
      code: 'bundle-duplicate-conflict',
      path: 'intervalRuling',
      message: 'intervalRuling 同时出现在 bundle 顶层与 bundle.measurements 且内容不一致',
    });
  } else if (hasIrrTop) {
    intervalRuling = bundle.intervalRuling;
  } else if (hasIrrNested) {
    intervalRuling = nested.intervalRuling;
  }

  const ok = errors.length === 0;
  return {
    ok,
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundleSchemaVersion: observedVersion,
    identityOk: true,
    measurements: ok ? {
      coldDeck: selected.coldDeck,
      p0: selected.p0,
      pageErrors: selected.pageErrors,
      circuitDrill: selected.circuitDrill,
    } : null,
    env: selected.env,
    evidenceLayers: selected.evidenceLayers,
    disclosure: selected.disclosure,
    tierCounts,
    intervalRuling,
    outerMeta: hasOwn(bundle, 'outerMeta') ? bundle.outerMeta : undefined,
    errors,
    warnings,
  };
}

function verifyOuterMeta(outerMeta, errors) {
  const clean = { windowValid: false, exclusiveWindow: false, failedChecks: [] };
  if (!isPlainObject(outerMeta)) {
    errors.push({
      source: 'producer',
      code: 'invalid-type',
      path: 'outerMeta',
      message: 'outerMeta 必须为干净窗原始元数据对象',
    });
    return clean;
  }

  let result;
  try {
    result = evaluateCleanWindow({ outerMeta });
  } catch (error) {
    errors.push({
      source: 'producer',
      code: 'outer-meta-verification-error',
      path: 'outerMeta',
      message: `outerMeta 干净窗复核异常：${describe(error && error.message ? error.message : String(error))}`,
    });
    return clean;
  }
  clean.windowValid = result.windowValid === true;
  clean.exclusiveWindow = result.exclusiveWindow === true;
  clean.failedChecks = Array.isArray(result.failedChecks) ? result.failedChecks.slice() : [];
  if (!clean.windowValid) {
    errors.push({
      source: 'producer',
      code: 'outer-meta-window-invalid',
      path: 'outerMeta',
      message: `outerMeta 干净窗复核未通过（failedChecks=${clean.failedChecks.join(', ') || 'unknown'}）`,
      failedChecks: clean.failedChecks.slice(),
    });
  }
  if (!clean.exclusiveWindow) {
    errors.push({
      source: 'producer',
      code: 'outer-meta-exclusive-window-invalid',
      path: 'outerMeta',
      message: 'outerMeta 独占锁证据未满足（exclusiveWindow=false）',
    });
  }

  if (hasOwn(outerMeta, 'windowValid') && outerMeta.windowValid !== true) {
    errors.push({
      source: 'producer',
      code: 'outer-meta-window-declaration-conflict',
      path: 'outerMeta.windowValid',
      message: `outerMeta.windowValid=${describe(outerMeta.windowValid)}，正式报告要求干净窗复核与自报均为 true`,
    });
  }
  if (hasOwn(outerMeta, 'exclusiveWindow') && outerMeta.exclusiveWindow !== true) {
    errors.push({
      source: 'producer',
      code: 'outer-meta-window-declaration-conflict',
      path: 'outerMeta.exclusiveWindow',
      message: `outerMeta.exclusiveWindow=${describe(outerMeta.exclusiveWindow)}，正式报告要求独占窗为 true`,
    });
  }
  if (hasOwn(outerMeta, 'windowValidFailedChecks')) {
    const failed = outerMeta.windowValidFailedChecks;
    if (!Array.isArray(failed) || failed.length > 0) {
      errors.push({
        source: 'producer',
        code: 'outer-meta-failed-checks-conflict',
        path: 'outerMeta.windowValidFailedChecks',
        message: `outerMeta.windowValidFailedChecks 非空或格式错误（${describe(failed)}），与干净窗复核结论矛盾`,
      });
    }
  }
  if (hasOwn(outerMeta, 'windowValidChecks')) {
    const checks = outerMeta.windowValidChecks;
    if (!isPlainObject(checks)) {
      errors.push({
        source: 'producer',
        code: 'outer-meta-failed-checks-conflict',
        path: 'outerMeta.windowValidChecks',
        message: 'outerMeta.windowValidChecks 必须为检查结果对象',
      });
    } else {
      for (const key of Object.keys(checks)) {
        if (checks[key] === false) {
          errors.push({
            source: 'producer',
            code: 'outer-meta-failed-checks-conflict',
            path: `outerMeta.windowValidChecks.${key}`,
            message: `outerMeta.windowValidChecks.${key}=false，与干净窗复核通过结论矛盾`,
          });
        }
      }
    }
  }
  if (hasOwn(outerMeta, 'fatalError')) {
    const fatal = outerMeta.fatalError;
    if (fatal !== null && fatal !== undefined && fatal !== false && fatal !== '') {
      errors.push({
        source: 'producer',
        code: 'outer-meta-fatal-error',
        path: 'outerMeta.fatalError',
        message: `outerMeta 记录了 fatalError=${describe(fatal)}，拒绝产出正式报告`,
      });
    }
  }
  return clean;
}

// Derive the measured interval zone from coldDeck + locked M2_THRESHOLDS.
// When `errors` is an array, invalid distributions push schema-shaped errors;
// when `errors` is null (cross-check mode) it stays silent.
function deriveColdDeckZone(coldDeck, metric, errors) {
  const err = (path, code, message) => {
    if (Array.isArray(errors)) errors.push({ source: 'producer', code, path, message });
  };
  if (!isPlainObject(coldDeck)) {
    err('coldDeck', 'invalid-type', 'coldDeck 必须为对象且含 frameMs/wallToSettled 有效 median/p95 分布，才能推导 intervalRuling');
    return null;
  }
  const distField = ownField(coldDeck, metric);
  if (!distField.present) {
    err(`coldDeck.${metric}`, 'missing-field', `缺少 coldDeck.${metric} 分布，无法推导 intervalRuling.${metric}`);
    return null;
  }
  const dist = distField.value;
  if (!isPlainObject(dist)) {
    err(`coldDeck.${metric}`, 'invalid-type', `coldDeck.${metric} 必须为分布对象（median/p95）`);
    return null;
  }
  const medianField = ownField(dist, 'median');
  if (!medianField.present) {
    err(`coldDeck.${metric}.median`, 'missing-field', `缺少 coldDeck.${metric}.median`);
    return null;
  }
  if (!isNonNegativeFinite(medianField.value)) {
    err(`coldDeck.${metric}.median`, 'invalid-type', `coldDeck.${metric}.median 必须为非负有限数值（收到 ${describe(medianField.value)}）`);
    return null;
  }
  const p95Field = ownField(dist, 'p95');
  if (!p95Field.present) {
    err(`coldDeck.${metric}.p95`, 'missing-field', `缺少 coldDeck.${metric}.p95`);
    return null;
  }
  if (!isNonNegativeFinite(p95Field.value)) {
    err(`coldDeck.${metric}.p95`, 'invalid-type', `coldDeck.${metric}.p95 必须为非负有限数值（收到 ${describe(p95Field.value)}）`);
    return null;
  }
  if (medianField.value > p95Field.value) {
    err(`coldDeck.${metric}`, 'invalid-order', `coldDeck.${metric} 分布乱序：median=${medianField.value} 不能大于 p95=${p95Field.value}`);
    return null;
  }
  const worst = Math.max(medianField.value, p95Field.value);
  const thresholds = M2_THRESHOLDS[metric];
  if (worst <= thresholds.target) return M2_INTERVAL_ZONES.targetPass;
  if (worst <= thresholds.upper) return M2_INTERVAL_ZONES.upperEdge;
  return M2_INTERVAL_ZONES.noGo;
}

function buildIntervalRuling(bundleNorm, errors) {
  const declaredRaw = bundleNorm.intervalRuling;
  const coldDeck = bundleNorm.measurements ? bundleNorm.measurements.coldDeck : undefined;

  if (declaredRaw === undefined) {
    const derived = {};
    let allDerivable = true;
    for (const metric of ['frameMs', 'wallToSettled']) {
      const zone = deriveColdDeckZone(coldDeck, metric, errors);
      derived[metric] = zone;
      if (zone === null) allDerivable = false;
    }
    if (!allDerivable) return null;
    return {
      frameMs: { zone: derived.frameMs, upperEdgePass: false },
      wallToSettled: { zone: derived.wallToSettled, upperEdgePass: false },
    };
  }

  // Caller supplied intervalRuling: never trust a declared zone that
  // contradicts the measured coldDeck distribution.
  if (isPlainObject(declaredRaw)) {
    for (const metric of ['frameMs', 'wallToSettled']) {
      const derivedZone = deriveColdDeckZone(coldDeck, metric, null);
      if (derivedZone === null) continue;
      const entry = ownField(declaredRaw, metric);
      if (!entry.present || !isPlainObject(entry.value)) continue;
      const zoneField = ownField(entry.value, 'zone');
      if (!zoneField.present || typeof zoneField.value !== 'string') continue;
      if (!VALID_ZONES.includes(zoneField.value)) continue;
      if (zoneField.value !== derivedZone) {
        errors.push({
          source: 'producer',
          code: 'interval-ruling-zone-mismatch',
          path: `intervalRuling.${metric}.zone`,
          message: `intervalRuling.${metric}.zone=${JSON.stringify(zoneField.value)} 与 coldDeck 实测分布推导区间 ${JSON.stringify(derivedZone)} 不一致（禁止自报与测量矛盾）`,
        });
      }
    }
  }
  return declaredRaw;
}

function mergeTierCounts(disclosureIn, bundleTier, errors) {
  const discTier = isPlainObject(disclosureIn) && hasOwn(disclosureIn, 'tierCounts')
    ? disclosureIn.tierCounts
    : undefined;
  if (discTier !== undefined) validateTierCounts(discTier, 'disclosure.tierCounts', errors);
  if (bundleTier !== undefined) validateTierCounts(bundleTier, 'tierCounts', errors);
  if (discTier !== undefined && bundleTier !== undefined
    && canonicalStringify(discTier) !== canonicalStringify(bundleTier)) {
    errors.push({
      source: 'producer',
      code: 'conflict',
      path: 'disclosure.tierCounts',
      message: 'tierCounts 同时由 bundle.tierCounts 与 disclosure.tierCounts 提供且内容不一致（拒绝矛盾输入）',
    });
  }
  if (!isPlainObject(disclosureIn)) return disclosureIn;
  const copy = {};
  for (const key of Object.keys(disclosureIn)) copy[key] = disclosureIn[key];
  if (discTier === undefined && bundleTier !== undefined) copy.tierCounts = bundleTier;
  return copy;
}

/**
 * 由干净窗 outerMeta + 测量 bundle（+ 可选伴随 env/evidenceLayers/disclosure）
 * 生成 audit-m2-formal-gate-report/1 并调用 M339 evaluator 裁决（纯只读、克隆输入、输出深冻结）。
 *
 * @param {object} input
 * @param {object} input.outerMeta 干净窗原始元数据（必需，单独传入；bundle 内嵌副本必须一致）
 * @param {object} input.bundle audit-m2-measurement-bundle/1 测量 bundle（必需）
 * @param {object} [input.env] 伴随输入（与 bundle.env 同时提供时必须一致）
 * @param {object} [input.evidenceLayers] 伴随输入（与 bundle.evidenceLayers 同时提供时必须一致）
 * @param {object} [input.disclosure] 伴随输入（与 bundle.disclosure 同时提供时必须一致）
 * @param {string} [input.generatedAt] 报告生成时间 ISO 字符串（默认当前时间）
 * @param {{ generatedAt?: string }} [options]
 * @returns {{ ok: boolean, report: object | null, schema: object | null, verdict: object | null,
 *   errors: Array<object>, warnings: Array<string> }}
 */
export function produceM2FormalGateReport(input = {}, options = {}) {
  const errors = [];
  const warnings = [];
  const opts = isPlainObject(options) ? options : {};
  const finalize = (result) => ({
    ok: errors.length === 0,
    report: null,
    schema: null,
    verdict: null,
    errors,
    warnings,
    ...result,
  });

  if (!isPlainObject(input)) {
    errors.push({
      source: 'producer',
      code: 'invalid-type',
      path: '$',
      message: `producer 输入必须为对象（收到 ${describe(input)}）`,
    });
    return finalize({});
  }

  for (const key of ['thresholds', 'requireExclusiveWindow', 'outerMeta']) {
    if (hasOwn(opts, key)) {
      warnings.push(`options.${key} 已忽略：M2 producer 不向 evaluator 传递任何阈值/窗口覆盖（硬门零放宽）`);
    }
  }

  // outerMeta
  let outerMeta = null;
  const outerMetaField = ownField(input, 'outerMeta');
  if (outerMetaField.unreadable) {
    errors.push({
      source: 'producer',
      code: 'unreadable-field',
      path: 'outerMeta',
      message: 'outerMeta 无法读取（getter 抛错）',
    });
  } else if (!outerMetaField.present) {
    errors.push({
      source: 'producer',
      code: 'missing-input',
      path: 'outerMeta',
      message: '缺少必需输入 outerMeta（干净窗原始元数据须单独提供，禁止仅凭自报 windowValid=true）',
    });
  } else {
    outerMeta = clonePlain(outerMetaField.value, 'outerMeta', errors);
  }

  // bundle
  let bundleNorm = null;
  const bundleField = ownField(input, 'bundle');
  if (bundleField.unreadable) {
    errors.push({
      source: 'producer',
      code: 'unreadable-field',
      path: 'bundle',
      message: 'bundle 无法读取（getter 抛错）',
    });
  } else if (!bundleField.present) {
    errors.push({
      source: 'producer',
      code: 'missing-input',
      path: 'bundle',
      message: '缺少必需输入 bundle（audit-m2-measurement-bundle/1 测量 bundle）',
    });
  } else {
    bundleNorm = normalizeM2MeasurementBundle(bundleField.value);
    errors.push(...bundleNorm.errors);
  }

  // outerMeta re-verification (never trust self-declared windowValid)
  let verifiedWindow = { windowValid: false, exclusiveWindow: false, failedChecks: [] };
  if (outerMeta !== null && outerMeta !== undefined) {
    verifiedWindow = verifyOuterMeta(outerMeta, errors);
  }

  // embedded outerMeta copy inside bundle must match the separately supplied outerMeta
  if (bundleNorm && bundleNorm.identityOk && bundleNorm.outerMeta !== undefined) {
    if (outerMeta === null || outerMeta === undefined) {
      errors.push({
        source: 'producer',
        code: 'outer-meta-conflict',
        path: 'bundle.outerMeta',
        message: 'bundle 内嵌 outerMeta 但未单独提供 outerMeta 输入；请显式传入 --outer-meta 并保持一致',
      });
    } else if (canonicalStringify(outerMeta) !== canonicalStringify(bundleNorm.outerMeta)) {
      errors.push({
        source: 'producer',
        code: 'outer-meta-conflict',
        path: 'bundle.outerMeta',
        message: 'bundle 内嵌 outerMeta 与单独提供的 outerMeta 内容不一致（拒绝矛盾窗口证据）',
      });
    }
  }

  // companions: env / evidenceLayers / disclosure
  const companions = {};
  if (bundleNorm && bundleNorm.identityOk) {
    for (const name of M2_COMPANION_INPUT_NAMES) {
      const field = ownField(input, name);
      let fromInput;
      if (field.unreadable) {
        errors.push({
          source: 'producer',
          code: 'unreadable-field',
          path: name,
          message: `${name} 无法读取（getter 抛错）`,
        });
      } else if (field.present) {
        fromInput = clonePlain(field.value, name, errors);
      }
      const fromBundle = bundleNorm[name];
      if (fromInput !== undefined && fromBundle !== undefined) {
        if (canonicalStringify(fromInput) !== canonicalStringify(fromBundle)) {
          errors.push({
            source: 'producer',
            code: 'conflict',
            path: name,
            message: `${name} 同时由伴随输入与 bundle.${name} 提供且内容不一致（拒绝矛盾输入）`,
          });
        }
        companions[name] = fromInput;
      } else if (fromInput !== undefined) {
        companions[name] = fromInput;
      } else if (fromBundle !== undefined) {
        companions[name] = fromBundle;
      } else {
        errors.push({
          source: 'producer',
          code: 'missing-input',
          path: name,
          message: `缺少必需输入 ${name}（由伴随输入或 bundle.${name} 提供）`,
        });
      }
    }
  }

  // intervalRuling: derive/verify against measured coldDeck + locked thresholds.
  let intervalRuling = null;
  if (bundleNorm && bundleNorm.ok) {
    intervalRuling = buildIntervalRuling(bundleNorm, errors);
  }

  // tierCounts (structure disclosure) merge into disclosure without mutating input.
  let disclosureOut = companions.disclosure;
  if (bundleNorm && bundleNorm.ok) {
    disclosureOut = mergeTierCounts(companions.disclosure, bundleNorm.tierCounts, errors);
  }

  // generatedAt
  const inputGeneratedAt = ownField(input, 'generatedAt');
  const optionGeneratedAt = ownField(opts, 'generatedAt');
  let generatedAt;
  if (inputGeneratedAt.present) generatedAt = inputGeneratedAt.value;
  else if (optionGeneratedAt.present) generatedAt = optionGeneratedAt.value;
  else generatedAt = new Date().toISOString();
  if (typeof generatedAt !== 'string' || generatedAt.trim().length === 0 || Number.isNaN(Date.parse(generatedAt))) {
    errors.push({
      source: 'producer',
      code: 'invalid-generated-at',
      path: 'generatedAt',
      message: `generatedAt 必须为可解析时间字符串（收到 ${describe(generatedAt)}）`,
    });
  }

  if (errors.length > 0) return finalize({});

  const report = {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt,
    windowValid: verifiedWindow.windowValid === true,
    exclusiveWindow: verifiedWindow.exclusiveWindow === true,
    outerMeta,
    coldDeck: bundleNorm.measurements.coldDeck,
    p0: bundleNorm.measurements.p0,
    pageErrors: bundleNorm.measurements.pageErrors,
    circuitDrill: bundleNorm.measurements.circuitDrill,
    env: companions.env,
    evidenceLayers: companions.evidenceLayers,
    intervalRuling,
    disclosure: disclosureOut,
  };

  const schema = validateM2ReportSchema(report);
  if (!schema.ok) {
    const schemaErrors = schema.errors.map((e) => ({
      source: 'schema',
      code: e.code,
      path: e.path,
      message: e.message,
    }));
    errors.push(...schemaErrors);
    return finalize({ schema: deepFreeze(schema) });
  }

  // Evaluate with no options: thresholds and window policy stay locked.
  const verdict = evaluateM2FormalGateReport(report);
  return finalize({
    report: deepFreeze(report),
    schema: deepFreeze(schema),
    verdict: deepFreeze(verdict),
  });
}

export const M2_FORMAL_PRODUCER = Object.freeze({
  bundleSchemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  bundleKind: M2_MEASUREMENT_BUNDLE_KIND,
  sectionNames: M2_MEASUREMENT_SECTION_NAMES,
  companionInputNames: M2_COMPANION_INPUT_NAMES,
  circuitDrillSourceSchemaVersion: M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION,
  tierCountKeys: M2_TIER_COUNT_KEYS,
});
