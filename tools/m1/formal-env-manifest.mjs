// M1 formal environment manifest validator (M253 decision: Windows Chrome 159
// + AMD D3D11 fixed; remote Linux is reference-only; golden must come from the
// same environment / same Chrome version).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// This module pins down the *shape* of a formal M1 environment manifest and
// the rules that keep cross-environment evidence from being mixed into a
// formal report. It deliberately does NOT relax the report schema: the
// existing schema validator (formal-gate-schema.mjs) still owns structural
// checks (chrome.version non-empty, gpu fingerprint present, DPR 1+2双测)。
// Here we additionally require:
//   - os.platform === 'win32'
//   - chrome.version major === 159 (exact major line; full version string kept)
//   - gpu is AMD D3D11 (unmaskedRenderer / renderer contains AMD + D3D11, and
//     does not contain SwiftShader / Linux reference markers)
//   - font fingerprint present (env.fonts[] or env.fontFingerprint) when the
//     caller asks for formal-only validation
// Thresholds are never defined here; M1_THRESHOLDS in
// src/perf-gate/evaluator.mjs remains the single source of truth.

export const M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION = 'audit-m1-formal-env-manifest/1';
export const M1_FORMAL_ENV_MANIFEST_KIND = 'audit-m1-formal-env-manifest';

export const M1_FORMAL_CHROME_MAJOR = 159;
export const M1_FORMAL_OS_PLATFORM = 'win32';
export const M1_FORMAL_GPU_MARKERS = Object.freeze({
  requiredSubstrings: Object.freeze(['AMD', 'D3D11']),
  forbiddenSubstrings: Object.freeze(['SwiftShader', 'linux', 'LLVMPipe', 'Vulkan']),
});

const UNREADABLE = Symbol('m1-env-manifest-unreadable');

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

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function safeArrayIncludes(value, needle) {
  try {
    return Array.isArray(value) && value.includes(needle);
  } catch {
    return false;
  }
}

function safeReadNested(obj, parentKey, key) {
  const parent = safeGet(obj, parentKey);
  if (parent === UNREADABLE || !isPlainObject(parent)) return UNREADABLE;
  const value = safeGet(parent, key);
  return value === UNREADABLE ? UNREADABLE : value;
}

export function parseChromeMajor(version) {
  if (typeof version !== 'string') return null;
  const m = /^(\d+)/.exec(version.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function gpuFingerprintText(gpu) {
  const parts = [];
  for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
    const v = safeGet(gpu, key);
    if (typeof v === 'string' && v.length > 0) parts.push(v);
  }
  return parts.join(' ');
}

/**
 * Validate an M1 formal environment manifest (fail-closed).
 *
 * @param {object} manifest  environment object (report.environment shape or
 *   a standalone manifest carrying the same fields plus os/fonts).
 * @param {{ requireFontFingerprint?: boolean }} [options]
 *   requireFontFingerprint defaults to true for formal use; pass false only
 *   for reference-layer checks (output then carries warnings, never errors
 *   for the missing fingerprint alone).
 * @returns {{ ok: boolean, schemaVersion: string, errors: Array<object>, warnings: Array<string>,
 *   derived: { chromeMajor: number|null, osPlatform: string|null, gpuText: string } }}
 */
export function validateM1FormalEnvManifest(manifest, options = {}) {
  const errors = [];
  const warnings = [];
  const err = (path, code, message) => errors.push({ path, code, message });
  const opts = isPlainObject(options) ? options : {};
  const requireFont = opts.requireFontFingerprint !== false;

  const finish = (derived) => ({
    ok: errors.length === 0,
    schemaVersion: M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION,
    errors,
    warnings,
    derived,
  });

  if (!isPlainObject(manifest)) {
    err('$', 'invalid-manifest', `M1 正式环境 manifest 必须为纯对象（收到 ${describe(manifest)}）`);
    return finish({ chromeMajor: null, osPlatform: null, gpuText: '' });
  }

  // --- OS platform (M253: Windows only for formal) ---
  let osPlatform = null;
  const osField = requireField(manifest, 'os', 'os', err);
  if (osField) {
    if (!isPlainObject(osField.value)) {
      err('os', 'invalid-type', 'os 必须为对象');
    } else {
      const platformField = requireField(osField.value, 'platform', 'os.platform', err);
      if (platformField) {
        if (typeof platformField.value !== 'string') {
          err('os.platform', 'invalid-type', `os.platform 必须为字符串（收到 ${describe(platformField.value)}）`);
        } else {
          osPlatform = platformField.value;
          if (platformField.value !== M1_FORMAL_OS_PLATFORM) {
            err('os.platform', 'env-mismatch', `正式环境必须为 Windows（os.platform=${JSON.stringify(M1_FORMAL_OS_PLATFORM)}，收到 ${JSON.stringify(platformField.value)}；远程 Linux 仅参考，不得混入正式证据）`);
          }
        }
      }
    }
  }

  // --- Chrome version (major pinned to 159) ---
  let chromeMajor = null;
  const chromeField = requireField(manifest, 'chrome', 'chrome', err);
  if (chromeField) {
    if (!isPlainObject(chromeField.value)) {
      err('chrome', 'invalid-type', 'chrome 必须为对象');
    } else {
      const versionField = requireField(chromeField.value, 'version', 'chrome.version', err);
      if (versionField) {
        if (!isNonEmptyString(versionField.value)) {
          err('chrome.version', 'invalid-type', `chrome.version 必须为非空字符串（收到 ${describe(versionField.value)}）`);
        } else {
          chromeMajor = parseChromeMajor(versionField.value);
          if (chromeMajor === null) {
            err('chrome.version', 'invalid-value', `chrome.version 无法解析主版本号（收到 ${JSON.stringify(versionField.value)}）`);
          } else if (chromeMajor !== M1_FORMAL_CHROME_MAJOR) {
            err('chrome.version', 'env-mismatch', `正式环境固定 Chrome ${M1_FORMAL_CHROME_MAJOR}（收到主版本 ${chromeMajor}，完整版本 ${JSON.stringify(versionField.value)}；golden 必须与正式采集同版本）`);
          }
        }
      }
    }
  }

  // --- GPU (AMD D3D11) ---
  let gpuText = '';
  const gpuField = requireField(manifest, 'gpu', 'gpu', err);
  if (gpuField) {
    if (!isPlainObject(gpuField.value)) {
      err('gpu', 'invalid-type', 'gpu 必须为对象');
    } else {
      gpuText = gpuFingerprintText(gpuField.value);
      if (!gpuText) {
        err('gpu', 'missing-field', 'gpu 至少需要非空 unmaskedRenderer 或 renderer 指纹');
      } else {
        for (const needle of M1_FORMAL_GPU_MARKERS.requiredSubstrings) {
          if (!gpuText.includes(needle)) {
            err('gpu', 'env-mismatch', `正式环境 GPU 必须为 AMD D3D11（指纹须包含 ${JSON.stringify(needle)}，收到 ${JSON.stringify(gpuText)}）`);
          }
        }
        for (const needle of M1_FORMAL_GPU_MARKERS.forbiddenSubstrings) {
          if (gpuText.includes(needle)) {
            err('gpu', 'env-mismatch', `正式环境 GPU 指纹含有参考环境标记 ${JSON.stringify(needle)}（收到 ${JSON.stringify(gpuText)}；SwiftShader/远程 Linux 证据不得混入正式报告）`);
          }
        }
      }
    }
  }

  // --- Font fingerprint (version/GPU/字体指纹字段 per mission) ---
  const fontsField = hasOwn(manifest, 'fonts') ? safeGet(manifest, 'fonts') : undefined;
  const fontFpField = hasOwn(manifest, 'fontFingerprint') ? safeGet(manifest, 'fontFingerprint') : undefined;
  const hasFontSignal = (Array.isArray(fontsField) && fontsField.length > 0)
    || isNonEmptyString(fontFpField)
    || (isPlainObject(fontFpField) && Object.keys(fontFpField).length > 0);
  // A fonts array with empty/non-string entries does not count as a fingerprint.
  let fontsWellFormed = false;
  if (Array.isArray(fontsField) && fontsField.length > 0) {
    fontsWellFormed = fontsField.every((f) => isNonEmptyString(f)
      || (isPlainObject(f) && (isNonEmptyString(safeGet(f, 'family'))
        || isNonEmptyString(safeGet(f, 'fontKey'))
        || isNonEmptyString(safeGet(f, 'name')))));
    if (!fontsWellFormed) {
      err('fonts', 'invalid-type', 'fonts 条目必须为非空字符串或含 family/fontKey/name 的对象');
    }
  }
  if (!hasFontSignal || (Array.isArray(fontsField) && fontsField.length > 0 && !fontsWellFormed)) {
    const msg = '缺少字体指纹（fonts[] 或 fontFingerprint）；正式环境必须记录字体指纹（版本/GPU/字体三项缺一不可）';
    if (requireFont) err('fonts', 'missing-field', msg);
    else warnings.push(msg);
  }

  // --- Viewport / DPRs mirror the schema's dual-DPR requirement ---
  const viewportField = readField(manifest, 'viewport', 'viewport', err);
  if (viewportField.present && !viewportField.unreadable) {
    if (!isPlainObject(viewportField.value)) {
      err('viewport', 'invalid-type', 'viewport 必须为对象');
    } else {
      for (const key of ['width', 'height']) {
        const f = readField(viewportField.value, key, `viewport.${key}`, err);
        if (f.present && !f.unreadable) {
          const v = f.value;
          if (!(typeof v === 'number' && Number.isFinite(v) && v > 0)) {
            err(`viewport.${key}`, 'invalid-type', `viewport.${key} 必须为正有限数值（收到 ${describe(v)}）`);
          }
        }
      }
    }
  }
  const dprsField = readField(manifest, 'dprs', 'dprs', err);
  if (dprsField.present && !dprsField.unreadable) {
    const v = dprsField.value;
    if (!Array.isArray(v)) {
      err('dprs', 'invalid-type', 'dprs 必须为数值数组');
    } else if (!safeArrayIncludes(v, 1) || !safeArrayIncludes(v, 2)) {
      err('dprs', 'invalid-value', 'dprs 必须同时包含 DPR=1 与 DPR=2（双测硬要求）');
    }
  }

  return finish({ chromeMajor, osPlatform, gpuText });
}

/**
 * Cross-environment guard: every evidence arm must declare the SAME formal
 * environment identity (os.platform + full chrome version + gpu fingerprint text).
 * Any arm pinned to a different environment (e.g. remote Linux Chromium 140
 * SwiftShader) is rejected so reference evidence cannot be laundered into a
 * formal bundle. `arms` entries look like `{ name, env }` where env is a
 * manifest-shaped object. Returns fail-closed errors; never throws.
 */
export function assertSameFormalEnv(arms) {
  const errors = [];
  const err = (path, code, message) => errors.push({ path, code, message });

  if (!Array.isArray(arms) || arms.length === 0) {
    err('arms', 'missing-field', '至少需要一个证据臂（arm）并声明其环境');
    return { ok: false, errors };
  }

  const identities = [];
  arms.forEach((arm, index) => {
    const rawName = isPlainObject(arm) ? safeGet(arm, 'name') : UNREADABLE;
    const name = typeof rawName === 'string' && rawName ? rawName : `arms[${index}]`;
    const env = isPlainObject(arm) ? safeGet(arm, 'env') : UNREADABLE;
    if (env === UNREADABLE || !isPlainObject(env)) {
      err(`arms.${name}.env`, 'missing-field', '每个证据臂必须声明 env 环境清单');
      identities.push({ name, identity: null });
      return;
    }
    const check = validateM1FormalEnvManifest(env);
    for (const e of check.errors) {
      errors.push({ ...e, path: `arms.${name}.env.${e.path === '$' ? '' : e.path}`, message: `[${name}] ${e.message}` });
    }
    const osP = safeReadNested(env, 'os', 'platform');
    const chromeV = safeReadNested(env, 'chrome', 'version');
    const gpu = safeGet(env, 'gpu');
    const gpuT = gpu !== UNREADABLE && isPlainObject(gpu) ? gpuFingerprintText(gpu) : '';
    identities.push({
      name,
      identity: {
        osPlatform: typeof osP === 'string' ? osP : null,
        chromeMajor: parseChromeMajor(chromeV),
        chromeVersion: typeof chromeV === 'string' ? chromeV : null,
        gpuText: gpuT,
      },
    });
  });

  const comparable = identities.filter((i) => i.identity !== null);
  if (comparable.length >= 2) {
    const base = comparable[0].identity;
    for (const other of comparable.slice(1)) {
      const a = base;
      const b = other.identity;
      const differs = a.osPlatform !== b.osPlatform
        || a.chromeMajor !== b.chromeMajor
        || a.chromeVersion !== b.chromeVersion
        || a.gpuText !== b.gpuText;
      if (differs) {
        err(`arms.${other.name}.env`, 'env-mismatch',
          `跨环境混用：证据臂 ${JSON.stringify(other.name)} 环境（os=${JSON.stringify(b.osPlatform)}, chromeMajor=${b.chromeMajor}, chromeVersion=${JSON.stringify(b.chromeVersion)}, gpu=${JSON.stringify(b.gpuText)}）与基线臂 ${JSON.stringify(comparable[0].name)}（os=${JSON.stringify(a.osPlatform)}, chromeMajor=${a.chromeMajor}, chromeVersion=${JSON.stringify(a.chromeVersion)}, gpu=${JSON.stringify(a.gpuText)}）不一致，拒绝合并`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export const M1_FORMAL_ENV_MANIFEST = Object.freeze({
  schemaVersion: M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION,
  kind: M1_FORMAL_ENV_MANIFEST_KIND,
  chromeMajor: M1_FORMAL_CHROME_MAJOR,
  osPlatform: M1_FORMAL_OS_PLATFORM,
  gpuMarkers: M1_FORMAL_GPU_MARKERS,
});
