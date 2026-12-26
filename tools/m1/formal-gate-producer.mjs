// M1 formal gate report producer / measurement bundle normalizer
// (docs/06 §2.3/§8 M1, docs/01 INV-20).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// Inputs:
//   - outerMeta: raw clean-window metadata from the outer wrapper (never self-declared)
//   - bundle: audit-m1-measurement-bundle/1 JSON carrying the 7 measurement sections
//   - optional companions: environment / evidenceLayers / disclosure (separate inputs
//     or bundle top-level fields; both may be given only when identical)
//   - generatedAt: ISO timestamp (optional; defaults to now)
//
// Output: { ok, report, schema, verdict, errors, warnings }. The producer is
// fail-closed: missing fields, unsupported bundle identity, window claims that
// contradict the outerMeta re-verification, forbidden exemption declarations or
// contradictory duplicate inputs all reject the input without emitting a report.
// When the report is schema-valid it is evaluated with the existing M219 evaluator
// (formalPass=false is a legitimate REJECT verdict on an honest report, not a
// producer failure). Thresholds and window policy are never relaxed here.

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
  M1_FORMAL_MILESTONE,
  M1_FORMAL_GOLDEN_KIND,
  validateM1ReportSchema,
} from './formal-gate-schema.mjs';
import { evaluateM1FormalGateReport } from './formal-gate-evaluator.mjs';
import {
  M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  validateM1BootPrewarmDisclosure,
} from './boot-prewarm-disclosure.mjs';

export const M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION = 'audit-m1-measurement-bundle/1';
export const M1_MEASUREMENT_BUNDLE_KIND = 'audit-m1-measurement-bundle';

export const M1_MEASUREMENT_SECTION_NAMES = Object.freeze([
  'coldMount',
  'hudL1',
  'box',
  'vsChrome',
  'irVsOld',
  'glDraw',
  'scroll',
]);

export const M1_COMPANION_INPUT_NAMES = Object.freeze([
  'environment',
  'evidenceLayers',
  'disclosure',
]);

// Only __proto__ is dangerous as an own key on a plain object literal; ordinary
// data keys such as `prototype` appear in existing reports and stay allowed.
const UNSAFE_KEYS = Object.freeze(['__proto__']);

// Report-level exemption declarations that are forbidden in a formal M1 report
// (schema.validateNoExemptionDeclarations rejects them). A measurement bundle must
// not smuggle them in; the producer refuses instead of silently dropping them.
const FORBIDDEN_EXEMPTION_KEYS = Object.freeze([
  'capabilities',
  'textMode',
  'notApplicable',
  'sceneKind',
  'sceneType',
  'pureVector',
  'vectorOnly',
  'hasText',
  'inkApplicable',
  'inkMassApplicable',
]);

const WINDOW_CLAIM_KEYS = Object.freeze([
  'windowValid',
  'exclusiveWindow',
  'exclusiveWindowValid',
  'chromeLockHeld',
  'formalWindow',
  'formalWindowValid',
]);

const UNREADABLE = Symbol('m1-producer-unreadable');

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

function describe(value) {
  if (value === UNREADABLE) return '[unreadable]';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function ownField(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  let value;
  try {
    value = obj[key];
  } catch {
    return { present: true, unreadable: true, value: UNREADABLE };
  }
  if (value === undefined) return { present: false, value: undefined };
  return { present: true, value };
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

function clonePlain(value, path, errors, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'number') return value;
  if (type !== 'object') {
    errors.push({
      source: 'producer',
      code: 'invalid-type',
      path,
      message: `${path} 必须为 JSON 值（收到 ${type}）`,
    });
    return undefined;
  }
  if (seen.has(value)) {
    errors.push({
      source: 'producer',
      code: 'cyclic-input',
      path,
      message: `${path} 存在循环引用（拒绝非 JSON 输入）`,
    });
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      const len = value.length;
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
        const cloned = clonePlain(item, `${path}[${i}]`, errors, seen);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) {
      errors.push({
        source: 'producer',
        code: 'invalid-type',
        path,
        message: `${path} 必须为纯 JSON 对象或数组（收到 ${describe(value)}）`,
      });
      return undefined;
    }
    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      errors.push({
        source: 'producer',
        code: 'unreadable-field',
        path,
        message: `${path} 无法枚举键（getter/proxy 抛错）`,
      });
      return undefined;
    }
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
      const cloned = clonePlain(child, `${path}.${key}`, errors, seen);
      if (cloned !== undefined) out[key] = cloned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function scanForbiddenExemptionFields(value, path, errors, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        scanForbiddenExemptionFields(value[i], `${path}[${i}]`, errors, seen);
      }
      return;
    }
    for (const key of Object.keys(value)) {
      const childPath = `${path}.${key}`;
      if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
        errors.push({
          source: 'producer',
          code: 'forbidden-exemption-field',
          path: childPath,
          message: `正式 M1 测量 bundle 禁止携带豁免声明字段 ${childPath}`,
        });
      }
      scanForbiddenExemptionFields(value[key], childPath, errors, seen);
    }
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

/**
 * 归一化并校验 audit-m1-measurement-bundle/1 测量 bundle（纯只读、克隆输入、失败关闭）。
 * 只接受声明了规范 schemaVersion 的 bundle；现有 reports/mountir、reports/gl-gate、
 * reports/text-pixel-gate 等行内报告会以 bundle-schema-unsupported 被拒绝。
 * @param {object} bundleInput
 * @returns {{ ok: boolean, schemaVersion: string, bundleSchemaVersion: unknown, identityOk: boolean,
 *   measurements: Record<string, unknown> | null, environment: unknown, evidenceLayers: unknown,
 *   disclosure: unknown, outerMeta: unknown, errors: Array<object>, warnings: Array<string> }}
 */
export function normalizeM1MeasurementBundle(bundleInput) {
  const errors = [];
  const warnings = [];
  const failResult = (identityOk, extra = {}) => ({
    ok: false,
    schemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundleSchemaVersion: extra.bundleSchemaVersion,
    identityOk,
    measurements: null,
    environment: undefined,
    evidenceLayers: undefined,
    disclosure: undefined,
    outerMeta: undefined,
    errors,
    warnings,
  });

  if (bundleInput === undefined) {
    errors.push({
      source: 'producer',
      code: 'missing-input',
      path: 'bundle',
      message: '缺少必需输入 bundle（audit-m1-measurement-bundle/1 测量 bundle）',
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
  if (observedVersion !== M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION) {
    errors.push({
      source: 'producer',
      code: 'bundle-schema-unsupported',
      path: 'bundle.schemaVersion',
      message: `测量 bundle 必须声明 schemaVersion=${JSON.stringify(M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION)}（收到 ${describe(observedVersion)}）；现有行内报告（mountir / gl-gate / text-pixel-gate / batch 原型等）不能直接充当正式测量 bundle`,
    });
    return failResult(false, { bundleSchemaVersion: observedVersion });
  }
  if (hasOwn(bundle, 'kind') && bundle.kind !== M1_MEASUREMENT_BUNDLE_KIND) {
    errors.push({
      source: 'producer',
      code: 'bundle-kind-mismatch',
      path: 'bundle.kind',
      message: `bundle.kind 若提供必须等于 ${JSON.stringify(M1_MEASUREMENT_BUNDLE_KIND)}（收到 ${describe(bundle.kind)}）`,
    });
  }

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
    if (/非独占|non-exclusive|非正式|not formal/i.test(bundle.windowDeclaration)) {
      errors.push({
        source: 'producer',
        code: 'bundle-window-conflict',
        path: 'bundle.windowDeclaration',
        message: `bundle.windowDeclaration 声明为非独占/非正式窗，不能产出正式 M1 报告：${bundle.windowDeclaration}`,
      });
    }
  }
  const exclusivity = hasOwn(bundle, 'exclusivity') ? bundle.exclusivity : undefined;
  if (exclusivity !== undefined) {
    if (!isPlainObject(exclusivity)) {
      errors.push({
        source: 'producer',
        code: 'invalid-type',
        path: 'bundle.exclusivity',
        message: 'bundle.exclusivity 若提供必须为对象',
      });
    } else {
      checkWindowClaimObject(exclusivity, 'bundle.exclusivity', errors);
    }
  }
  scanForbiddenExemptionFields(bundle, 'bundle', errors);

  let nested = null;
  if (hasOwn(bundle, 'measurements')) {
    if (!isPlainObject(bundle.measurements)) {
      errors.push({
        source: 'producer',
        code: 'invalid-type',
        path: 'bundle.measurements',
        message: 'bundle.measurements 若提供必须为对象（容器内放 7 个测量段）',
      });
    } else {
      nested = bundle.measurements;
    }
  }

  const measurements = {};
  for (const name of M1_MEASUREMENT_SECTION_NAMES) {
    const hasTop = hasOwn(bundle, name) && bundle[name] !== undefined;
    const hasNested = nested !== null && hasOwn(nested, name) && nested[name] !== undefined;
    if (!hasTop && !hasNested) {
      errors.push({
        source: 'producer',
        code: 'missing-measurement',
        path: name,
        message: `测量 bundle 缺少必需测量段 ${name}`,
      });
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
    measurements[name] = hasNested ? nested[name] : bundle[name];
  }

  const result = {
    ok: errors.length === 0,
    schemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundleSchemaVersion: observedVersion,
    identityOk: true,
    measurements: errors.length === 0 ? measurements : null,
    environment: hasOwn(bundle, 'environment') ? bundle.environment : undefined,
    evidenceLayers: hasOwn(bundle, 'evidenceLayers') ? bundle.evidenceLayers : undefined,
    disclosure: hasOwn(bundle, 'disclosure') ? bundle.disclosure : undefined,
    outerMeta: hasOwn(bundle, 'outerMeta') ? bundle.outerMeta : undefined,
    errors,
    warnings,
  };
  return result;
}

// disclosure.golden.goldenKind 透传护栏：正式 vsChrome 门只接受官方黄金语料
// （'official-golden'，M335 OFFICIAL_GOLDEN_KIND 口径）。缺失或畸形字段留给
// schema 报 missing-field/invalid-type；显式写入的非官方值（如 dom-mirror
// 合成参考证据）在此 fail-closed，不产出报告。
function checkGoldenDisclosure(disclosure, errors) {
  if (!isPlainObject(disclosure)) return;
  const golden = ownField(disclosure, 'golden');
  if (!golden.present || golden.unreadable || !isPlainObject(golden.value)) return;
  const kind = ownField(golden.value, 'goldenKind');
  if (!kind.present || kind.unreadable) return;
  if (kind.value !== M1_FORMAL_GOLDEN_KIND) {
    errors.push({
      source: 'producer',
      code: 'golden-kind-invalid',
      path: 'disclosure.golden.goldenKind',
      message: `正式 M1 报告的 disclosure.golden.goldenKind 必须等于 ${JSON.stringify(M1_FORMAL_GOLDEN_KIND)}（dom-mirror 等合成参考证据不得冒充正式 golden，收到 ${describe(kind.value)}）`,
    });
  }
}

// M470: disclosure.bootPrewarm 透传/校验护栏（可选 schema 扩展：缺省保持旧
// 4 键 disclosure 兼容；提供则必须为实测分项披露，缺项/篡改 fail-closed）。
function checkBootPrewarmDisclosure(disclosure, errors) {
  if (!isPlainObject(disclosure)) return null;
  const bootField = ownField(disclosure, 'bootPrewarm');
  if (!bootField.present) return undefined;
  if (bootField.unreadable) {
    errors.push({
      source: 'producer',
      code: 'unreadable-field',
      path: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
      message: `${M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH} 无法读取（getter 抛错）`,
    });
    return null;
  }
  const result = validateM1BootPrewarmDisclosure(bootField.value, {
    basePath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
    source: 'producer',
  });
  if (!result.ok) {
    for (const e of result.errors) {
      errors.push({
        source: 'producer',
        code: e.code,
        path: e.path,
        message: e.message,
      });
    }
    return null;
  }
  return result.value;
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

/**
 * 由干净窗 outerMeta + 测量 bundle（+ 可选伴随 environment/evidenceLayers/disclosure）
 * 生成 audit-m1-formal-gate-report/1 并调用既有 evaluator 裁决（纯只读、克隆输入）。
 *
 * @param {object} input
 * @param {object} input.outerMeta 干净窗原始元数据（必需，单独传入；bundle 内嵌副本必须一致）
 * @param {object} input.bundle audit-m1-measurement-bundle/1 测量 bundle（必需）
 * @param {object} [input.environment] 伴随输入（与 bundle.environment 同时提供时必须一致）
 * @param {object} [input.evidenceLayers] 伴随输入（与 bundle.evidenceLayers 同时提供时必须一致）
 * @param {object} [input.disclosure] 伴随输入（与 bundle.disclosure 同时提供时必须一致）
 * @param {string} [input.generatedAt] 报告生成时间 ISO 字符串（默认当前时间）
 * @param {{ generatedAt?: string }} [options]
 * @returns {{ ok: boolean, report: object | null, schema: object | null, verdict: object | null,
 *   errors: Array<object>, warnings: Array<string> }}
 */
export function produceM1FormalGateReport(input = {}, options = {}) {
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
      message: '缺少必需输入 bundle（audit-m1-measurement-bundle/1 测量 bundle）',
    });
  } else {
    bundleNorm = normalizeM1MeasurementBundle(bundleField.value);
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

  // companions: environment / evidenceLayers / disclosure
  const companions = {};
  if (bundleNorm && bundleNorm.identityOk) {
    for (const name of M1_COMPANION_INPUT_NAMES) {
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

  let bootPrewarmDisclosure;
  if (bundleNorm && bundleNorm.identityOk) {
    checkGoldenDisclosure(companions.disclosure, errors);
    bootPrewarmDisclosure = checkBootPrewarmDisclosure(companions.disclosure, errors);
  }
  if (errors.length > 0) return finalize({});

  let reportDisclosure = companions.disclosure;
  if (bootPrewarmDisclosure !== undefined && bootPrewarmDisclosure !== null
    && isPlainObject(reportDisclosure) && hasOwn(reportDisclosure, 'bootPrewarm')) {
    reportDisclosure = { ...reportDisclosure, bootPrewarm: bootPrewarmDisclosure };
  }

  const report = {
    schemaVersion: M1_FORMAL_SCHEMA_VERSION,
    kind: M1_FORMAL_REPORT_KIND,
    milestone: M1_FORMAL_MILESTONE,
    generatedAt,
    windowValid: verifiedWindow.windowValid === true,
    exclusiveWindow: verifiedWindow.exclusiveWindow === true,
    outerMeta,
    environment: companions.environment,
    evidenceLayers: companions.evidenceLayers,
    disclosure: reportDisclosure,
    coldMount: bundleNorm.measurements.coldMount,
    hudL1: bundleNorm.measurements.hudL1,
    box: bundleNorm.measurements.box,
    vsChrome: bundleNorm.measurements.vsChrome,
    irVsOld: bundleNorm.measurements.irVsOld,
    glDraw: bundleNorm.measurements.glDraw,
    scroll: bundleNorm.measurements.scroll,
  };

  const schema = validateM1ReportSchema(report);
  if (!schema.ok) {
    const schemaErrors = schema.errors.map((e) => ({
      source: 'schema',
      code: e.code,
      path: e.path,
      message: e.message,
    }));
    errors.push(...schemaErrors);
    return finalize({ schema });
  }

  const verdict = evaluateM1FormalGateReport(report);
  return finalize({ report, schema, verdict });
}

export const M1_FORMAL_PRODUCER = Object.freeze({
  bundleSchemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  bundleKind: M1_MEASUREMENT_BUNDLE_KIND,
  sectionNames: M1_MEASUREMENT_SECTION_NAMES,
  companionInputNames: M1_COMPANION_INPUT_NAMES,
});
