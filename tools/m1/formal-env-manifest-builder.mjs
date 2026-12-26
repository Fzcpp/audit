// M421: production builder for the M1 formal environment manifest
// (audit-m1-formal-env-manifest/1).
//
// M253 pinned the formal M1 environment to Windows Chrome 159 + AMD D3D11
// (formal-env-manifest.mjs owns the validation rules). What was missing was a
// production builder that turns collected, raw environment facts (os/chrome/
// gpu/viewport/dprs/fonts) into a canonical manifest and refuses any
// non-compliant environment BEFORE a lock is acquired:
//   - os.platform === 'win32' (remote Linux is reference-only)
//   - chrome major === 159 (full version string kept verbatim)
//   - gpu fingerprint contains AMD + D3D11 and none of SwiftShader / linux /
//     LLVMPipe / Vulkan (and no other renderer markers smuggled in the GPU text)
//   - viewport pinned to 390x844 (M1 formal viewport)
//   - dprs pinned to the exact dual-DPR set {1, 2}
//   - fonts[] or fontFingerprint present (version/GPU/fonts all required)
//   - no threshold / window-policy / window-claim overrides are accepted
//
// What this module is / is not
// ----------------------------
//   - Pure JS: no node:* imports, no DOM access, no file writes, no browser,
//     no lock/slot handling. It never invents environment facts: missing or
//     malformed sections fail closed with structured errors and manifest=null.
//   - Core compliance rules delegate to validateM1FormalEnvManifest (single
//     source of truth); this builder adds strict shape validation, the pinned
//     viewport/DPR checks and fail-closed input handling (getters that throw,
//     non-plain objects, cycles, non-finite numbers, unknown keys).
//   - Returns a deeply frozen structured result:
//       { schemaVersion, kind, tool, ok, manifest, errors, warnings, derived }
//     Inputs are never mutated; manifest is a fresh independent copy.
//
// Entry point:
//   buildM1FormalEnvManifest(rawFacts, options?) -> structured result

import {
  M1_FORMAL_CHROME_MAJOR,
  M1_FORMAL_OS_PLATFORM,
  M1_FORMAL_GPU_MARKERS,
  M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION,
  validateM1FormalEnvManifest,
} from './formal-env-manifest.mjs';

export const M1_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION = 'audit-m1-formal-env-manifest-builder/1';
export const M1_FORMAL_ENV_MANIFEST_BUILDER_KIND = 'audit-m1-formal-env-manifest-builder';
export const M1_FORMAL_ENV_MANIFEST_BUILDER_TOOL = 'audit-m1-formal-env-manifest-builder';

export const M1_FORMAL_VIEWPORT = Object.freeze({ width: 390, height: 844 });
export const M1_FORMAL_DPRS = Object.freeze([1, 2]);

export const M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS = Object.freeze([
  'os', 'chrome', 'gpu', 'viewport', 'dprs',
  'fonts', 'fontFingerprint',
  'dprReadbacks', 'webgl2', 'userAgent', 'platform',
]);

export const M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'windowValid', 'exclusiveWindow', 'outerMeta', 'outerMetaPath', 'probeBaseline',
  'windowId', 'samples', 'sampleCounts', 'report', 'verdict',
]);

const OS_ALLOWED_KEYS = Object.freeze(['platform', 'arch']);
const CHROME_ALLOWED_KEYS = Object.freeze(['version', 'headless']);
const GPU_ALLOWED_KEYS = Object.freeze(['vendor', 'unmaskedVendor', 'renderer', 'unmaskedRenderer']);
const VIEWPORT_ALLOWED_KEYS = Object.freeze(['width', 'height']);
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

// Strict JSON clone for arbitrary sub-values (fonts entries, fontFingerprint,
// dprReadbacks). Rejects non-finite numbers, functions/symbols/undefined,
// cycles, dangerous keys, non-plain objects and sparse arrays.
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

function sanitizeJsonField(value, path, errors) {
  const nested = [];
  const cloned = cloneStrictJson(value, path, nested, new Set(), 0);
  for (const e of nested) errors.push(e);
  return cloned;
}

// ---------------------------------------------------------------------------
// Section readers
// ---------------------------------------------------------------------------

function readSectionObject(raw, key, path, errors, allowedKeys) {
  const field = readOwn(raw, key);
  if (!field.present) {
    errors.push({ path, code: 'missing-field', message: `缺少必需字段 ${path}` });
    return null;
  }
  if (field.unreadable) {
    errors.push({ path, code: 'unreadable-field', message: `${path} 无法读取：${field.error}` });
    return null;
  }
  if (!isPlainObject(field.value)) {
    errors.push({ path, code: 'invalid-type', message: `${path} 必须为普通对象（收到 ${describe(field.value)}）` });
    return null;
  }
  let keys = [];
  try {
    keys = Object.keys(field.value);
  } catch (error) {
    errors.push({ path, code: 'unreadable-field', message: `${path} 键无法枚举：${safeErrorMessage(error)}` });
    return null;
  }
  let bad = false;
  for (const child of keys) {
    if (!allowedKeys.includes(child)) {
      errors.push({ path: `${path}.${child}`, code: 'unexpected-field', message: `${path} 不接受字段 ${child}（只接受 ${allowedKeys.join(', ')}）` });
      bad = true;
    }
  }
  if (bad) return null;
  return field.value;
}

function readOptionalString(section, key, path, errors, { allowNull = false } = {}) {
  const field = readOwn(section, key);
  if (!field.present) return undefined;
  if (field.unreadable) {
    errors.push({ path, code: 'unreadable-field', message: `${path} 无法读取：${field.error}` });
    return undefined;
  }
  if (allowNull && field.value === null) return null;
  if (typeof field.value !== 'string' || field.value.length === 0) {
    errors.push({ path, code: 'invalid-type', message: `${path} 必须为非空字符串（收到 ${describe(field.value)}）` });
    return undefined;
  }
  return field.value;
}

function buildOs(raw, errors) {
  const section = readSectionObject(raw, 'os', 'os', errors, OS_ALLOWED_KEYS);
  if (section === null) return null;
  const platform = readOptionalString(section, 'platform', 'os.platform', errors);
  if (platform === undefined && !hasOwn(section, 'platform')) {
    errors.push({ path: 'os.platform', code: 'missing-field', message: '缺少必需字段 os.platform' });
  }
  const arch = readOptionalString(section, 'arch', 'os.arch', errors);
  const out = {};
  if (platform !== undefined) out.platform = platform;
  if (arch !== undefined) out.arch = arch;
  return out;
}

function buildChrome(raw, errors) {
  const section = readSectionObject(raw, 'chrome', 'chrome', errors, CHROME_ALLOWED_KEYS);
  if (section === null) return null;
  const version = readOptionalString(section, 'version', 'chrome.version', errors);
  if (version === undefined && !hasOwn(section, 'version')) {
    errors.push({ path: 'chrome.version', code: 'missing-field', message: '缺少必需字段 chrome.version' });
  }
  const out = {};
  if (version !== undefined) out.version = version;
  const headlessField = readOwn(section, 'headless');
  if (headlessField.present) {
    if (headlessField.unreadable) {
      errors.push({ path: 'chrome.headless', code: 'unreadable-field', message: `chrome.headless 无法读取：${headlessField.error}` });
    } else if (typeof headlessField.value !== 'boolean') {
      errors.push({ path: 'chrome.headless', code: 'invalid-type', message: `chrome.headless 必须为布尔值（收到 ${describe(headlessField.value)}）` });
    } else {
      out.headless = headlessField.value;
    }
  }
  return out;
}

function buildGpu(raw, errors) {
  const section = readSectionObject(raw, 'gpu', 'gpu', errors, GPU_ALLOWED_KEYS);
  if (section === null) return null;
  const out = {};
  for (const key of GPU_ALLOWED_KEYS) {
    const value = readOptionalString(section, key, `gpu.${key}`, errors);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function buildViewport(raw, errors) {
  const section = readSectionObject(raw, 'viewport', 'viewport', errors, VIEWPORT_ALLOWED_KEYS);
  if (section === null) return null;
  const out = {};
  for (const key of ['width', 'height']) {
    const field = readOwn(section, key);
    if (!field.present) {
      errors.push({ path: `viewport.${key}`, code: 'missing-field', message: `缺少必需字段 viewport.${key}` });
      continue;
    }
    if (field.unreadable) {
      errors.push({ path: `viewport.${key}`, code: 'unreadable-field', message: `viewport.${key} 无法读取：${field.error}` });
      continue;
    }
    if (typeof field.value !== 'number' || !Number.isFinite(field.value) || field.value <= 0) {
      errors.push({ path: `viewport.${key}`, code: 'invalid-type', message: `viewport.${key} 必须为正有限数值（收到 ${describe(field.value)}）` });
      continue;
    }
    out[key] = field.value;
  }
  if (out.width === M1_FORMAL_VIEWPORT.width && out.height === M1_FORMAL_VIEWPORT.height) {
    return { width: M1_FORMAL_VIEWPORT.width, height: M1_FORMAL_VIEWPORT.height };
  }
  if (typeof out.width === 'number' && typeof out.height === 'number') {
    errors.push({
      path: 'viewport',
      code: 'viewport-mismatch',
      message: `M1 正式 viewport 固定为 ${M1_FORMAL_VIEWPORT.width}x${M1_FORMAL_VIEWPORT.height}（收到 ${out.width}x${out.height}）`,
    });
  }
  return null;
}

function buildDprs(raw, errors) {
  const field = readOwn(raw, 'dprs');
  if (!field.present) {
    errors.push({ path: 'dprs', code: 'missing-field', message: '缺少必需字段 dprs' });
    return null;
  }
  if (field.unreadable) {
    errors.push({ path: 'dprs', code: 'unreadable-field', message: `dprs 无法读取：${field.error}` });
    return null;
  }
  let value;
  try {
    value = field.value;
  } catch (error) {
    errors.push({ path: 'dprs', code: 'unreadable-field', message: `dprs 无法读取：${safeErrorMessage(error)}` });
    return null;
  }
  if (!Array.isArray(value)) {
    errors.push({ path: 'dprs', code: 'invalid-type', message: `dprs 必须为数值数组（收到 ${describe(value)}）` });
    return null;
  }
  let entries;
  try {
    entries = Array.from(value);
  } catch (error) {
    errors.push({ path: 'dprs', code: 'unreadable-field', message: `dprs 无法枚举：${safeErrorMessage(error)}` });
    return null;
  }
  const exact = entries.length === 2
    && entries.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
    && entries.includes(1) && entries.includes(2);
  if (!exact) {
    errors.push({
      path: 'dprs',
      code: 'dpr-mismatch',
      message: `M1 正式 dprs 固定为双测 [1, 2]（收到 ${describe(value)}）`,
    });
    return null;
  }
  return [1, 2];
}

function buildFonts(raw, errors) {
  const out = {};
  const fontsField = readOwn(raw, 'fonts');
  if (fontsField.present) {
    if (fontsField.unreadable) {
      errors.push({ path: 'fonts', code: 'unreadable-field', message: `fonts 无法读取：${fontsField.error}` });
    } else if (!Array.isArray(fontsField.value)) {
      errors.push({ path: 'fonts', code: 'invalid-type', message: `fonts 必须为数组（收到 ${describe(fontsField.value)}）` });
    } else if (fontsField.value.length === 0) {
      errors.push({ path: 'fonts', code: 'missing-field', message: 'fonts 不能为空数组（正式环境必须记录字体指纹）' });
    } else {
      const cloned = sanitizeJsonField(fontsField.value, 'fonts', errors);
      if (Array.isArray(cloned)) {
        let wellFormed = true;
        cloned.forEach((entry, index) => {
          const ok = isNonEmptyString(entry)
            || (isPlainObject(entry) && (
              isNonEmptyString(readOwn(entry, 'family').value)
              || isNonEmptyString(readOwn(entry, 'fontKey').value)
              || isNonEmptyString(readOwn(entry, 'name').value)
            ));
          if (!ok) {
            wellFormed = false;
            errors.push({
              path: `fonts[${index}]`,
              code: 'invalid-type',
              message: `fonts[${index}] 必须为非空字符串或含 family/fontKey/name 的对象`,
            });
          }
        });
        if (wellFormed) out.fonts = cloned;
      }
    }
  }
  const fpField = readOwn(raw, 'fontFingerprint');
  if (fpField.present) {
    if (fpField.unreadable) {
      errors.push({ path: 'fontFingerprint', code: 'unreadable-field', message: `fontFingerprint 无法读取：${fpField.error}` });
    } else if (typeof fpField.value === 'string') {
      if (fpField.value.length === 0) {
        errors.push({ path: 'fontFingerprint', code: 'invalid-type', message: 'fontFingerprint 不能为空字符串' });
      } else {
        out.fontFingerprint = fpField.value;
      }
    } else if (isPlainObject(fpField.value)) {
      const cloned = sanitizeJsonField(fpField.value, 'fontFingerprint', errors);
      if (isPlainObject(cloned) && Object.keys(cloned).length > 0) out.fontFingerprint = cloned;
      else if (isPlainObject(cloned)) {
        errors.push({ path: 'fontFingerprint', code: 'missing-field', message: 'fontFingerprint 对象不能为空' });
      }
    } else {
      errors.push({ path: 'fontFingerprint', code: 'invalid-type', message: `fontFingerprint 必须为非空字符串或对象（收到 ${describe(fpField.value)}）` });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

function normalizeOptions(options) {
  const errors = [];
  const opts = { requireFontFingerprint: true };
  if (options === undefined) return { opts, errors };
  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return { opts, errors };
  }
  for (const key of Object.keys(options)) {
    if (key !== 'requireFontFingerprint') {
      errors.push({ path: `options.${key}`, code: 'unexpected-option', message: `未知 options 字段 ${key}（只接受 requireFontFingerprint）` });
      continue;
    }
    const field = readOwn(options, key);
    if (field.unreadable || typeof field.value !== 'boolean') {
      errors.push({ path: `options.${key}`, code: 'invalid-option', message: 'requireFontFingerprint 必须为布尔值' });
      continue;
    }
    opts.requireFontFingerprint = field.value;
  }
  return { opts, errors };
}

/**
 * Build and strictly validate an audit-m1-formal-env-manifest/1 environment
 * manifest from raw collected facts. Never throws; non-compliant environments
 * fail closed with manifest=null and structured errors.
 *
 * @param {object} rawFacts { os, chrome, gpu, viewport, dprs, fonts?, fontFingerprint?, ... }
 * @param {{ requireFontFingerprint?: boolean }} [options]
 * @returns {object} deeply frozen { schemaVersion, kind, tool, ok, manifest, errors, warnings, derived }
 */
export function buildM1FormalEnvManifest(rawFacts, options = {}) {
  const errors = [];
  const warnings = [];
  const { opts, errors: optionErrors } = normalizeOptions(options);
  errors.push(...optionErrors);

  const emptyDerived = {
    chromeMajor: null,
    osPlatform: null,
    gpuText: '',
    viewport: null,
    dprs: null,
  };

  const finish = (manifest, derived) => deepFreeze({
    schemaVersion: M1_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION,
    kind: M1_FORMAL_ENV_MANIFEST_BUILDER_KIND,
    tool: M1_FORMAL_ENV_MANIFEST_BUILDER_TOOL,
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
  for (const key of rawKeys) {
    if (M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS.includes(key)) {
      errors.push({ path: key, code: 'forbidden-key', message: `${key} 被拒绝：M1 正式环境 builder 不接受阈值/窗口策略/窗口声明/outerMeta 字段` });
    } else if (!M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS.includes(key)) {
      errors.push({ path: key, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS.join(', ')}）` });
    }
  }

  const os = buildOs(rawFacts, errors);
  const chrome = buildChrome(rawFacts, errors);
  const gpu = buildGpu(rawFacts, errors);
  const viewport = buildViewport(rawFacts, errors);
  const dprs = buildDprs(rawFacts, errors);
  const fontParts = buildFonts(rawFacts, errors);

  const manifest = {};
  if (os !== null) manifest.os = os;
  if (chrome !== null) manifest.chrome = chrome;
  if (gpu !== null) manifest.gpu = gpu;
  if (viewport !== null) manifest.viewport = viewport;
  if (dprs !== null) manifest.dprs = dprs;
  if (fontParts.fonts !== undefined) manifest.fonts = fontParts.fonts;
  if (fontParts.fontFingerprint !== undefined) manifest.fontFingerprint = fontParts.fontFingerprint;

  const optionalParts = {};
  if (hasOwn(rawFacts, 'dprReadbacks')) {
    const field = readOwn(rawFacts, 'dprReadbacks');
    if (field.unreadable || !isPlainObject(field.value)) {
      errors.push({ path: 'dprReadbacks', code: 'invalid-type', message: 'dprReadbacks 必须为普通对象' });
    } else {
      const cloned = sanitizeJsonField(field.value, 'dprReadbacks', errors);
      if (isPlainObject(cloned)) optionalParts.dprReadbacks = cloned;
    }
  }
  if (hasOwn(rawFacts, 'webgl2')) {
    const field = readOwn(rawFacts, 'webgl2');
    if (field.unreadable || typeof field.value !== 'boolean') {
      errors.push({ path: 'webgl2', code: 'invalid-type', message: 'webgl2 必须为布尔值' });
    } else {
      optionalParts.webgl2 = field.value;
    }
  }
  for (const key of ['userAgent', 'platform']) {
    if (hasOwn(rawFacts, key)) {
      const field = readOwn(rawFacts, key);
      if (field.unreadable) {
        errors.push({ path: key, code: 'unreadable-field', message: `${key} 无法读取` });
      } else if (field.value === null) {
        optionalParts[key] = null;
      } else if (typeof field.value === 'string') {
        optionalParts[key] = field.value;
      } else {
        errors.push({ path: key, code: 'invalid-type', message: `${key} 必须为字符串或 null` });
      }
    }
  }

  // Core compliance rules (win32 / Chrome 159 / AMD D3D11 / non-SwiftShader /
  // fonts / dprs) stay owned by validateM1FormalEnvManifest.
  let validatorResult = null;
  try {
    validatorResult = validateM1FormalEnvManifest(manifest, { requireFontFingerprint: opts.requireFontFingerprint });
  } catch (error) {
    errors.push({ path: '$', code: 'validator-threw', message: `validateM1FormalEnvManifest 抛错：${safeErrorMessage(error)}` });
  }
  if (validatorResult !== null) {
    const seen = new Set(errors.map((e) => `${e.path}|${e.code}`));
    for (const e of validatorResult.errors) {
      const key = `${e.path}|${e.code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errors.push({ path: e.path, code: e.code, message: e.message });
    }
    for (const warning of validatorResult.warnings) warnings.push(warning);
    if (validatorResult.ok !== true) {
      // The validator already reported the reasons; avoid emitting a partial manifest.
    }
  }

  const derived = validatorResult !== null
    ? {
      chromeMajor: validatorResult.derived.chromeMajor,
      osPlatform: validatorResult.derived.osPlatform,
      gpuText: validatorResult.derived.gpuText,
      viewport: viewport === null ? null : { width: viewport.width, height: viewport.height },
      dprs: dprs === null ? null : dprs.slice(),
    }
    : emptyDerived;

  if (errors.length > 0) {
    return finish(null, derived);
  }

  const finalManifest = {
    ...manifest,
    ...optionalParts,
  };
  return finish(finalManifest, derived);
}

export const M1_FORMAL_ENV_MANIFEST_BUILDER = Object.freeze({
  schemaVersion: M1_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION,
  kind: M1_FORMAL_ENV_MANIFEST_BUILDER_KIND,
  tool: M1_FORMAL_ENV_MANIFEST_BUILDER_TOOL,
  targetManifestSchemaVersion: M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION,
  chromeMajor: M1_FORMAL_CHROME_MAJOR,
  osPlatform: M1_FORMAL_OS_PLATFORM,
  gpuMarkers: M1_FORMAL_GPU_MARKERS,
  viewport: M1_FORMAL_VIEWPORT,
  dprs: M1_FORMAL_DPRS,
  allowedKeys: M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS,
  forbiddenKeys: M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS,
});
