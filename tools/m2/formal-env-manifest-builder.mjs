// M427: production builder/validator for the M2 formal environment manifest
// (audit-m2-formal-env-manifest-builder/1).
//
// M2 already owns the formal environment rules in M2_FORMAL_ENV_RULES
// (tools/m2/formal-gate-schema.mjs), enforced by M354
// formal-bundle-assembly.mjs validateEnvironment(), M346/M339 schema/evaluator
// env gate, and M364 formal-window-drivers.mjs prepareWindowDriver. What was
// missing was a production builder that turns collected, raw host facts into a
// canonical manifest and refuses any non-compliant environment BEFORE a lock
// is acquired:
//   - os.platform === M2_FORMAL_ENV_RULES.osPlatform (win32; remote Linux is
//     reference-only), os.arch optional non-empty string
//   - chrome.version full four-part version whose major equals
//     M2_FORMAL_ENV_RULES.chromeMajor (159); full version string kept verbatim
//   - gpu fingerprint (unmaskedRenderer/renderer/unmaskedVendor/vendor) needs
//     at least one renderer string, contains every
//     M2_FORMAL_ENV_RULES.gpuRequiredSubstrings (AMD + D3D11) and none of
//     gpuForbiddenSubstrings (SwiftShader/linux/LLVMPipe/Vulkan, matched
//     case-insensitively)
//   - git.sha matches gitShaPattern (40 hex), optional typoraBaselineSha /
//     gameSha match the same pattern
//   - wasm.layoutKernelSha256 / wasm.fontSha256 match sha256Pattern (64 hex)
//   - bundles.runtimeSha256 / compatSha256 (bound by M359 in the prepare
//     driver) are optional by default; when present they are validated against
//     sha256Pattern; options.requireBundles=true demands them
//   - forbidden self-attestation / exemption / threshold / window-claim keys
//     and snake_case keys are rejected (same discipline as M354/M364)
//
// What this module is / is not
// ----------------------------
//   - Pure JS: no node:* imports, no DOM access, no file writes, no browser,
//     no lock/slot handling. It never invents environment facts: missing or
//     malformed sections fail closed with structured errors and manifest=null.
//   - All rule values come from M2_FORMAL_ENV_RULES (no threshold or marker
//     literals duplicated here); manifest output passes M364 prepareWindowDriver
//     and M354 validateEnvironment rules.
//   - Returns a deeply frozen structured result:
//       { schemaVersion, kind, tool, ok, manifest, errors, warnings, derived }
//     Inputs are never mutated; manifest is a fresh independent copy.
//
// Entry point:
//   buildM2FormalEnvManifest(rawFacts, options?) -> structured result

import { M2_FORMAL_ENV_RULES } from './formal-gate-schema.mjs';

export const M2_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION = 'audit-m2-formal-env-manifest-builder/1';
export const M2_FORMAL_ENV_MANIFEST_BUILDER_KIND = 'audit-m2-formal-env-manifest-builder';
export const M2_FORMAL_ENV_MANIFEST_BUILDER_TOOL = 'audit-m2-formal-env-manifest-builder';

export const M2_FORMAL_ENV_REQUIRED_SECTIONS = Object.freeze(['os', 'chrome', 'gpu', 'git', 'wasm']);
export const M2_FORMAL_ENV_OPTIONAL_SECTIONS = Object.freeze(['bundles']);

export const M2_FORMAL_ENV_MANIFEST_ALLOWED_KEYS = Object.freeze([
  'os', 'chrome', 'gpu', 'git', 'wasm', 'bundles',
  'userAgent', 'platform', 'fixture', 'generatedAt', 'collectedAt', 'notes',
]);

// Same self-attestation / exemption keys M354 rejects at the top level, plus
// M364 prepare forbidden keys and the locked M2 threshold / window claims.
export const M2_FORMAL_ENV_FORBIDDEN_SELF_ATTESTATION_KEYS = Object.freeze([
  'formalPass', 'accepted', 'verdict', 'gatePass', 'milestonePass', 'milestoneGo',
  'formalGatePass', 'allGatesPass', 'pass', 'overallPass',
]);
export const M2_FORMAL_ENV_FORBIDDEN_EXEMPTION_KEYS = Object.freeze([
  'capabilities', 'textMode', 'notApplicable', 'sceneKind', 'sceneType',
  'pureVector', 'vectorOnly', 'hasText', 'inkApplicable', 'inkMassApplicable',
]);
export const M2_FORMAL_ENV_FORBIDDEN_THRESHOLD_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'windowValid', 'exclusiveWindow',
  'windowValidChecks', 'windowValidFailedChecks', 'approvals', 'report', 'bundle',
]);
export const M2_FORMAL_ENV_FORBIDDEN_CLAIM_KEYS = Object.freeze([
  'outerMeta', 'outerMetaPath', 'windowId', 'coldDeck', 'p0', 'pageErrors',
  'circuitDrill', 'intervalRuling',
]);
export const M2_FORMAL_ENV_MANIFEST_FORBIDDEN_KEYS = Object.freeze([
  ...M2_FORMAL_ENV_FORBIDDEN_SELF_ATTESTATION_KEYS,
  ...M2_FORMAL_ENV_FORBIDDEN_EXEMPTION_KEYS,
  ...M2_FORMAL_ENV_FORBIDDEN_THRESHOLD_KEYS,
  ...M2_FORMAL_ENV_FORBIDDEN_CLAIM_KEYS,
]);

const SECTION_KEYS = Object.freeze({
  os: Object.freeze(['platform', 'arch']),
  chrome: Object.freeze(['version', 'headless']),
  gpu: Object.freeze(['vendor', 'unmaskedVendor', 'renderer', 'unmaskedRenderer']),
  git: Object.freeze(['sha', 'typoraBaselineSha', 'gameSha']),
  wasm: Object.freeze(['layoutKernelSha256', 'fontSha256']),
  bundles: Object.freeze(['runtimeSha256', 'compatSha256']),
});
const GPU_TEXT_KEYS = Object.freeze(['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 32;

// ---------------------------------------------------------------------------
// Safe helpers (hostile input never throws)
// ---------------------------------------------------------------------------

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
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 117)}...` : value);
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'symbol' || typeof value === 'bigint' || typeof value === 'function') return typeof value;
  try {
    if (Array.isArray(value)) return 'array';
  } catch {
    return '[unreadable]';
  }
  return typeof value;
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string' && error.message.length > 0) return error.message.slice(0, 500);
  } catch {
    // fall through
  }
  try {
    return String(error).slice(0, 500);
  } catch {
    return '[unprintable error]';
  }
}

function readOwn(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  try {
    return { present: true, value: obj[key] };
  } catch (error) {
    return { present: true, value: undefined, unreadable: true, error: safeErrorMessage(error) };
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

// Strict JSON clone for optional metadata values (userAgent/platform/fixture/
// notes). Rejects non-finite numbers, functions/symbols/undefined, cycles,
// dangerous keys, non-plain objects and sparse arrays.
function cloneStrictJson(value, path, errors, seen, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      errors.push({ path, code: 'invalid-number', message: `${path} 必须为有限数值（收到 ${describe(value)}）` });
      return undefined;
    }
    return value;
  }
  if (type !== 'object') {
    errors.push({ path, code: 'invalid-type', message: `${path} 必须为 JSON 值（收到 ${type}）` });
    return undefined;
  }
  if (depth > MAX_DEPTH) {
    errors.push({ path, code: 'too-deep', message: `${path} 超过最大嵌套深度 ${MAX_DEPTH}` });
    return undefined;
  }
  if (seen.has(value)) {
    errors.push({ path, code: 'cyclic-input', message: `${path} 存在循环引用（拒绝非 JSON 输入）` });
    return undefined;
  }
  seen.add(value);
  try {
    let isArr = false;
    try {
      isArr = Array.isArray(value);
    } catch {
      errors.push({ path, code: 'unreadable-field', message: `${path} 无法判定数组形态` });
      return undefined;
    }
    if (isArr) {
      let len;
      try {
        len = value.length;
      } catch (error) {
        errors.push({ path, code: 'unreadable-field', message: `${path} length 无法读取：${safeErrorMessage(error)}` });
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > 1_000_000) {
        errors.push({ path, code: 'invalid-type', message: `${path} 数组长度非法` });
        return undefined;
      }
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const itemPath = `${path}[${i}]`;
        if (!hasOwn(value, i)) {
          errors.push({ path: itemPath, code: 'invalid-type', message: `${itemPath} 不能为稀疏数组空洞` });
          out.push(null);
          continue;
        }
        let item;
        try {
          item = value[i];
        } catch (error) {
          errors.push({ path: itemPath, code: 'unreadable-field', message: `${itemPath} 无法读取：${safeErrorMessage(error)}` });
          out.push(null);
          continue;
        }
        const cloned = cloneStrictJson(item, itemPath, errors, seen, depth + 1);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) {
      errors.push({ path, code: 'non-plain-object', message: `${path} 必须为普通对象（拒绝原型继承/Object.create(null)/类实例）` });
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch (error) {
      errors.push({ path, code: 'unreadable-field', message: `${path} 无法枚举键：${safeErrorMessage(error)}` });
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (DANGEROUS_KEYS.has(key)) {
        errors.push({ path: childPath, code: 'forbidden-key', message: `${childPath} 为不安全键名，拒绝输入` });
        continue;
      }
      if (key.includes('_')) {
        errors.push({ path: childPath, code: 'snake-case-alias', message: `${childPath} 为 snake_case/下划线键名；只接受 canonical camelCase 字段` });
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch (error) {
        errors.push({ path: childPath, code: 'unreadable-field', message: `${childPath} 无法读取：${safeErrorMessage(error)}` });
        continue;
      }
      if (child === undefined) {
        errors.push({ path: childPath, code: 'invalid-type', message: `${childPath} 不能为 undefined（非 JSON 值）` });
        continue;
      }
      const cloned = cloneStrictJson(child, childPath, errors, seen, depth + 1);
      if (cloned !== undefined) {
        Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function checkTopLevelKey(key, errors) {
  if (key.includes('_')) {
    errors.push({ path: key, code: 'snake-case-alias', message: `${key} 为 snake_case/下划线键名；只接受 canonical camelCase 字段` });
    return;
  }
  if (M2_FORMAL_ENV_FORBIDDEN_SELF_ATTESTATION_KEYS.includes(key)) {
    errors.push({ path: key, code: 'forbidden-self-attestation-field', message: `${key} 被拒绝：环境 manifest 不接受裁决自报字段（结论只能由 M339 evaluator 现场裁决）` });
    return;
  }
  if (M2_FORMAL_ENV_FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
    errors.push({ path: key, code: 'forbidden-exemption-field', message: `${key} 被拒绝：环境 manifest 不接受豁免声明字段` });
    return;
  }
  if (M2_FORMAL_ENV_FORBIDDEN_THRESHOLD_KEYS.includes(key)) {
    errors.push({ path: key, code: 'threshold-override-rejected', message: `${key} 被拒绝：M2 硬门阈值/窗口策略/窗口声明锁定，不接受任何覆盖` });
    return;
  }
  if (M2_FORMAL_ENV_FORBIDDEN_CLAIM_KEYS.includes(key)) {
    errors.push({ path: key, code: 'forbidden-key', message: `${key} 被拒绝：环境 manifest 不得携带窗口/臂/裁决数据` });
    return;
  }
  if (!M2_FORMAL_ENV_MANIFEST_ALLOWED_KEYS.includes(key)) {
    errors.push({ path: key, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${M2_FORMAL_ENV_MANIFEST_ALLOWED_KEYS.join(', ')}）` });
  }
}

// ---------------------------------------------------------------------------
// Section builders
// ---------------------------------------------------------------------------

function readSection(rawFacts, name, errors) {
  const field = readOwn(rawFacts, name);
  if (!field.present) {
    if (M2_FORMAL_ENV_REQUIRED_SECTIONS.includes(name)) {
      errors.push({ path: name, code: 'missing-field', message: `缺少必需字段 ${name}` });
    }
    return null;
  }
  if (field.unreadable) {
    errors.push({ path: name, code: 'unreadable-field', message: `${name} 无法读取：${field.error}` });
    return null;
  }
  if (!isPlainObject(field.value)) {
    errors.push({ path: name, code: 'invalid-type', message: `${name} 必须为普通对象（收到 ${describe(field.value)}）` });
    return null;
  }
  let keys = [];
  try {
    keys = Object.keys(field.value);
  } catch (error) {
    errors.push({ path: name, code: 'unreadable-field', message: `${name} 键无法枚举：${safeErrorMessage(error)}` });
    return null;
  }
  const allowed = SECTION_KEYS[name];
  let bad = false;
  for (const child of keys) {
    if (child.includes('_')) {
      errors.push({ path: `${name}.${child}`, code: 'snake-case-alias', message: `${name}.${child} 为 snake_case/下划线键名；只接受 canonical camelCase 字段` });
      bad = true;
    } else if (!allowed.includes(child)) {
      errors.push({ path: `${name}.${child}`, code: 'unexpected-field', message: `${name} 不接受字段 ${child}（只接受 ${allowed.join(', ')}）` });
      bad = true;
    }
  }
  if (bad) return null;
  return field.value;
}

function readSectionString(section, name, key, errors, { required = false } = {}) {
  const field = readOwn(section, key);
  if (field.unreadable) {
    errors.push({ path: `${name}.${key}`, code: 'unreadable-field', message: `${name}.${key} 无法读取：${field.error}` });
    return undefined;
  }
  if (!field.present || field.value === undefined) {
    if (required) errors.push({ path: `${name}.${key}`, code: 'missing-field', message: `缺少必需字段 ${name}.${key}` });
    return undefined;
  }
  if (!isNonEmptyString(field.value)) {
    errors.push({ path: `${name}.${key}`, code: 'invalid-type', message: `${name}.${key} 必须为非空字符串（收到 ${describe(field.value)}）` });
    return undefined;
  }
  return field.value;
}

function readPatterned(section, name, key, pattern, label, errors, { required = false } = {}) {
  const value = readSectionString(section, name, key, errors, { required });
  if (value === undefined) return undefined;
  if (typeof pattern.test !== 'function' || !pattern.test(value)) {
    errors.push({ path: `${name}.${key}`, code: 'invalid-value', message: `${name}.${key} 必须为${label}（收到 ${JSON.stringify(value)}）` });
    return undefined;
  }
  return value;
}

function buildOs(rawFacts, errors, rules) {
  const section = readSection(rawFacts, 'os', errors);
  if (section === null) return null;
  const platform = readSectionString(section, 'os', 'platform', errors, { required: true });
  if (platform !== undefined && platform !== rules.osPlatform) {
    errors.push({
      path: 'os.platform',
      code: 'env-rule-mismatch',
      message: `os.platform=${JSON.stringify(platform)} 必须为 ${JSON.stringify(rules.osPlatform)}（远程 Linux 参考环境不用于正式门）`,
    });
  }
  const arch = readSectionString(section, 'os', 'arch', errors);
  const out = {};
  if (platform !== undefined) out.platform = platform;
  if (arch !== undefined) out.arch = arch;
  return out;
}

function buildChrome(rawFacts, errors, rules) {
  const section = readSection(rawFacts, 'chrome', errors);
  if (section === null) return null;
  const version = readSectionString(section, 'chrome', 'version', errors, { required: true });
  let chromeMajor = null;
  if (version !== undefined) {
    const full = rules.chromeVersionPattern.test(version);
    if (!full) {
      errors.push({
        path: 'chrome.version',
        code: 'invalid-value',
        message: `chrome.version 必须为完整四段版本号（收到 ${JSON.stringify(version)}）`,
      });
    } else {
      chromeMajor = Number(version.split('.')[0]);
      if (chromeMajor !== rules.chromeMajor) {
        errors.push({
          path: 'chrome.version',
          code: 'env-rule-mismatch',
          message: `chrome.version 主版本=${chromeMajor} 必须为 ${rules.chromeMajor}（正式环境固定，收到 ${JSON.stringify(version)}）`,
        });
      }
    }
  }
  const out = {};
  if (version !== undefined) out.version = version;
  const headlessField = readOwn(section, 'headless');
  if (headlessField.present && headlessField.value !== undefined) {
    if (headlessField.unreadable) {
      errors.push({ path: 'chrome.headless', code: 'unreadable-field', message: `chrome.headless 无法读取：${headlessField.error}` });
    } else if (typeof headlessField.value !== 'boolean') {
      errors.push({ path: 'chrome.headless', code: 'invalid-type', message: `chrome.headless 必须为布尔值（收到 ${describe(headlessField.value)}）` });
    } else {
      out.headless = headlessField.value;
    }
  }
  return { data: out, chromeMajor };
}

function buildGpu(rawFacts, errors, rules) {
  const section = readSection(rawFacts, 'gpu', errors);
  if (section === null) return null;
  const out = {};
  for (const key of GPU_TEXT_KEYS) {
    const value = readSectionString(section, 'gpu', key, errors);
    if (value !== undefined) out[key] = value;
  }
  const hasRenderer = isNonEmptyString(out.unmaskedRenderer) || isNonEmptyString(out.renderer);
  if (!hasRenderer) {
    errors.push({ path: 'gpu', code: 'missing-field', message: 'gpu 至少需要非空 renderer 或 unmaskedRenderer 指纹' });
  }
  let gpuText = '';
  for (const key of GPU_TEXT_KEYS) {
    if (isNonEmptyString(out[key])) gpuText += `${gpuText ? ' ' : ''}${out[key]}`;
  }
  if (gpuText.length > 0) {
    for (const needle of rules.gpuRequiredSubstrings) {
      if (!gpuText.includes(needle)) {
        errors.push({ path: 'gpu', code: 'env-rule-mismatch', message: `gpu 指纹须包含 ${JSON.stringify(needle)}（收到 ${JSON.stringify(gpuText)}）` });
      }
    }
    const gpuTextLower = gpuText.toLowerCase();
    for (const needle of rules.gpuForbiddenSubstrings) {
      if (gpuTextLower.includes(needle.toLowerCase())) {
        errors.push({ path: 'gpu', code: 'env-rule-mismatch', message: `gpu 指纹含参考环境标记 ${JSON.stringify(needle)}（SwiftShader/Linux 仅参考）` });
      }
    }
  }
  return { data: out, gpuText };
}

function buildGit(rawFacts, errors, rules) {
  const section = readSection(rawFacts, 'git', errors);
  if (section === null) return null;
  const sha = readPatterned(section, 'git', 'sha', rules.gitShaPattern, '40 位十六进制 git SHA', errors, { required: true });
  const typoraBaselineSha = readPatterned(section, 'git', 'typoraBaselineSha', rules.gitShaPattern, '40 位十六进制 git SHA', errors);
  const gameSha = readPatterned(section, 'git', 'gameSha', rules.gitShaPattern, '40 位十六进制 git SHA', errors);
  const out = {};
  if (sha !== undefined) out.sha = sha;
  if (typoraBaselineSha !== undefined) out.typoraBaselineSha = typoraBaselineSha;
  if (gameSha !== undefined) out.gameSha = gameSha;
  return out;
}

function buildWasm(rawFacts, errors, rules) {
  const section = readSection(rawFacts, 'wasm', errors);
  if (section === null) return null;
  const layoutKernelSha256 = readPatterned(section, 'wasm', 'layoutKernelSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors, { required: true });
  const fontSha256 = readPatterned(section, 'wasm', 'fontSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors, { required: true });
  const out = {};
  if (layoutKernelSha256 !== undefined) out.layoutKernelSha256 = layoutKernelSha256;
  if (fontSha256 !== undefined) out.fontSha256 = fontSha256;
  return out;
}

function buildBundles(rawFacts, errors, rules, requireBundles) {
  const field = readOwn(rawFacts, 'bundles');
  if (!field.present || field.value === undefined) {
    if (requireBundles) {
      errors.push({ path: 'bundles', code: 'missing-field', message: '缺少必需字段 bundles（requireBundles=true）' });
    }
    return { present: false, data: null };
  }
  const section = readSection(rawFacts, 'bundles', errors);
  if (section === null) return { present: true, data: null };
  const runtimeSha256 = readPatterned(section, 'bundles', 'runtimeSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors, { required: true });
  const compatSha256 = readPatterned(section, 'bundles', 'compatSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors, { required: true });
  const out = {};
  if (runtimeSha256 !== undefined) out.runtimeSha256 = runtimeSha256;
  if (compatSha256 !== undefined) out.compatSha256 = compatSha256;
  return { present: true, data: out };
}

// ---------------------------------------------------------------------------
// Options / builder
// ---------------------------------------------------------------------------

function normalizeOptions(options) {
  const errors = [];
  const opts = { requireBundles: false };
  if (options === undefined) return { opts, errors };
  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return { opts, errors };
  }
  let keys = [];
  try {
    keys = Object.keys(options);
  } catch (error) {
    errors.push({ path: 'options', code: 'unreadable-field', message: `options 键无法枚举：${safeErrorMessage(error)}` });
    return { opts, errors };
  }
  for (const key of keys) {
    if (key !== 'requireBundles') {
      errors.push({ path: `options.${key}`, code: 'unexpected-option', message: `未知 options 字段 ${key}（只接受 requireBundles）` });
      continue;
    }
    const field = readOwn(options, key);
    if (field.unreadable || typeof field.value !== 'boolean') {
      errors.push({ path: 'options.requireBundles', code: 'invalid-option', message: 'requireBundles 必须为布尔值' });
      continue;
    }
    opts.requireBundles = field.value;
  }
  return { opts, errors };
}

/**
 * Build and strictly validate the M2 formal environment manifest from raw
 * collected facts. Never throws; non-compliant environments fail closed with
 * manifest=null and structured errors.
 *
 * @param {object} rawFacts { os, chrome, gpu, git, wasm, bundles?, ...metadata }
 * @param {{ requireBundles?: boolean }} [options]
 * @returns {object} deeply frozen { schemaVersion, kind, tool, ok, manifest, errors, warnings, derived }
 */
export function buildM2FormalEnvManifest(rawFacts, options = {}) {
  const errors = [];
  const warnings = [];
  const rules = M2_FORMAL_ENV_RULES;
  const { opts, errors: optionErrors } = normalizeOptions(options);
  errors.push(...optionErrors);

  const emptyDerived = {
    osPlatform: null,
    chromeVersion: null,
    chromeMajor: null,
    gpuText: '',
    bundlesBound: false,
  };
  const finish = (manifest, derived) => deepFreeze({
    schemaVersion: M2_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION,
    kind: M2_FORMAL_ENV_MANIFEST_BUILDER_KIND,
    tool: M2_FORMAL_ENV_MANIFEST_BUILDER_TOOL,
    ok: errors.length === 0 && manifest !== null,
    manifest: errors.length === 0 ? manifest : null,
    errors,
    warnings,
    derived: derived || emptyDerived,
  });

  if (!isPlainObject(rawFacts)) {
    errors.push({ path: '$', code: 'invalid-manifest', message: `环境 manifest 输入必须为普通对象（收到 ${describe(rawFacts)}）` });
    return finish(null, emptyDerived);
  }

  let rawKeys = [];
  try {
    rawKeys = Object.keys(rawFacts);
  } catch (error) {
    errors.push({ path: '$', code: 'unreadable-field', message: `输入键无法枚举：${safeErrorMessage(error)}` });
    return finish(null, emptyDerived);
  }
  for (const key of rawKeys) checkTopLevelKey(key, errors);

  const os = buildOs(rawFacts, errors, rules);
  const chrome = buildChrome(rawFacts, errors, rules);
  const gpu = buildGpu(rawFacts, errors, rules);
  const git = buildGit(rawFacts, errors, rules);
  const wasm = buildWasm(rawFacts, errors, rules);
  const bundles = buildBundles(rawFacts, errors, rules, opts.requireBundles);

  const manifest = {};
  if (os !== null) manifest.os = os;
  if (chrome !== null && chrome.data !== null) manifest.chrome = chrome.data;
  if (gpu !== null && gpu.data !== null) manifest.gpu = gpu.data;
  if (git !== null) manifest.git = git;
  if (wasm !== null) manifest.wasm = wasm;
  if (bundles.present && bundles.data !== null) manifest.bundles = bundles.data;

  for (const key of ['userAgent', 'platform', 'fixture', 'generatedAt', 'collectedAt', 'notes']) {
    if (!hasOwn(rawFacts, key)) continue;
    const field = readOwn(rawFacts, key);
    if (field.unreadable) {
      errors.push({ path: key, code: 'unreadable-field', message: `${key} 无法读取：${field.error}` });
      continue;
    }
    if (field.value === undefined) continue;
    if (key === 'userAgent' || key === 'fixture' || key === 'generatedAt' || key === 'collectedAt') {
      if (typeof field.value !== 'string') {
        errors.push({ path: key, code: 'invalid-type', message: `${key} 必须为字符串（收到 ${describe(field.value)}）` });
        continue;
      }
      manifest[key] = field.value;
    } else if (key === 'platform') {
      if (typeof field.value !== 'string' && field.value !== null) {
        errors.push({ path: key, code: 'invalid-type', message: `${key} 必须为字符串或 null（收到 ${describe(field.value)}）` });
        continue;
      }
      manifest[key] = field.value;
    } else {
      const cloned = cloneStrictJson(field.value, key, errors, new Set(), 0);
      if (cloned !== undefined) manifest[key] = cloned;
    }
  }

  const derived = {
    osPlatform: os !== null && typeof os.platform === 'string' ? os.platform : null,
    chromeVersion: chrome !== null && chrome.data && typeof chrome.data.version === 'string' ? chrome.data.version : null,
    chromeMajor: chrome !== null ? chrome.chromeMajor : null,
    gpuText: gpu !== null ? gpu.gpuText : '',
    bundlesBound: bundles.present && bundles.data !== null,
  };

  if (errors.length > 0) return finish(null, derived);
  return finish(manifest, derived);
}

export const M2_FORMAL_ENV_MANIFEST_BUILDER = Object.freeze({
  schemaVersion: M2_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION,
  kind: M2_FORMAL_ENV_MANIFEST_BUILDER_KIND,
  tool: M2_FORMAL_ENV_MANIFEST_BUILDER_TOOL,
  rules: M2_FORMAL_ENV_RULES,
  requiredSections: M2_FORMAL_ENV_REQUIRED_SECTIONS,
  optionalSections: M2_FORMAL_ENV_OPTIONAL_SECTIONS,
  allowedKeys: M2_FORMAL_ENV_MANIFEST_ALLOWED_KEYS,
  forbiddenKeys: M2_FORMAL_ENV_MANIFEST_FORBIDDEN_KEYS,
  osPlatform: M2_FORMAL_ENV_RULES.osPlatform,
  chromeMajor: M2_FORMAL_ENV_RULES.chromeMajor,
  gpuRequiredSubstrings: M2_FORMAL_ENV_RULES.gpuRequiredSubstrings,
  gpuForbiddenSubstrings: M2_FORMAL_ENV_RULES.gpuForbiddenSubstrings,
});
