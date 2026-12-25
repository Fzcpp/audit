// M1 visual evidence adapter (M236 gap G3 + M253 environment decision).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// Consumes three browser-collected evidence arms and emits the measurement
// sections the M219 formal-gate producer (formal-gate-producer.mjs) expects
// in an audit-m1-measurement-bundle/1:
//   - box:      Chrome DOM getBoundingClientRect boxes vs the frozen mountIR
//               set (per-DPR maxBoxDelta / rectDiffCount / onlyReference /
//               onlyAdapted). Formula self-consistency boxes are rejected.
//   - vsChrome: candidate vs official-Chrome golden captures (paint / blob /
//               ink / inkMass). goldenProvenance MUST be 'official-chrome',
//               goldenKind MUST be 'official-golden' (docs/06 §2.1/§2.4
//               official golden corpus; runner-authored 'dom-mirror' reference
//               evidence is rejected), and the golden environment MUST equal
//               the formal manifest environment (same OS/GPU/Chrome major;
//               M253: Windows Chrome 159 + AMD D3D11, remote Linux is
//               reference-only).
//   - irVsOld:  IR arm vs the real old-pipeline arm, settled frame
//               (deltaGt4 / maxDelta). L1 self-consistency arms are rejected.
//
// Fail-closed: missing arms, missing DPR=1 or DPR=2, missing ink four-piece,
// fake provenance, cross-environment mixing, unsettled irVsOld, box text
// mismatches, or malformed numbers reject the whole adaptation without
// emitting any measurements (no fabricated zeros). Measurements that merely
// exceed a hard gate are emitted verbatim with verdicts.pass=false — the
// adapter never clamps, rounds, or washes a failing value into a pass.
//
// Thresholds are read from src/perf-gate/evaluator.mjs (M1_THRESHOLDS) and
// are never relaxed here: a caller-supplied threshold looser than the
// official hard gate rejects the input; a stricter one is honored.

import { M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import { validateM1FormalEnvManifest } from './formal-env-manifest.mjs';
import { computeM1ExpectedRenderScale, M1_FORMAL_GOLDEN_KIND } from './formal-gate-schema.mjs';

export {
  M1_FORMAL_ENV_MANIFEST_SCHEMA_VERSION,
  assertSameFormalEnv,
} from './formal-env-manifest.mjs';

export const M1_VISUAL_EVIDENCE_SCHEMA_VERSION = 'audit-m1-visual-evidence/1';
export const M1_VISUAL_EVIDENCE_KIND = 'audit-m1-visual-evidence';

export const M1_VISUAL_EVIDENCE_ARMS = Object.freeze(['box', 'vsChrome', 'irVsOld']);
export const M1_REQUIRED_DPRS = Object.freeze([1, 2]);
export const M1_GOLDEN_PROVENANCE = 'official-chrome';
// 正式 vsChrome 门只接受官方黄金语料（原版 Chrome 渲染同一游戏源码；M335
// official-golden-capture.mjs 的 OFFICIAL_GOLDEN_KIND 同值）。capture runner
// 自产的 dom-mirror 合成参考证据不得冒充正式 golden。
export const M1_GOLDEN_KIND = M1_FORMAL_GOLDEN_KIND;
export const M1_BOX_SOURCE = 'chrome-dom-boxes';
export const M1_IRVSOLD_ARM = 'old-pipeline';

const UNREADABLE = Symbol('m1-visual-adapter-unreadable');
const UNSAFE_KEYS = Object.freeze(['__proto__']);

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

function safeOptionThresholds(options) {
  let raw;
  try {
    raw = isPlainObject(options) ? options.thresholds : undefined;
  } catch {
    return UNREADABLE;
  }
  return isPlainObject(raw) ? raw : {};
}

function safeManifestViewport(manifest) {
  try {
    const viewport = safeGet(manifest, 'viewport');
    if (!isPlainObject(viewport)) return null;
    const width = safeGet(viewport, 'width');
    const height = safeGet(viewport, 'height');
    if (
      typeof width !== 'number' || !Number.isFinite(width) || width <= 0
      || typeof height !== 'number' || !Number.isFinite(height) || height <= 0
    ) return null;
    return { width, height };
  } catch {
    return null;
  }
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonNegativeNumber(v) {
  return isFiniteNumber(v) && v >= 0;
}

function isNonNegativeInteger(v) {
  return isFiniteNumber(v) && Number.isInteger(v) && v >= 0;
}

// Clone plain JSON values defensively (mirrors the producer's posture):
// cyclic / non-JSON / __proto__ inputs are rejected, never thrown through.
function clonePlain(value, path, errors, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'number') return value;
  if (type !== 'object') {
    errors.push({ code: 'invalid-type', path, message: `${path} 必须为 JSON 值（收到 ${type}）` });
    return undefined;
  }
  if (seen.has(value)) {
    errors.push({ code: 'cyclic-input', path, message: `${path} 存在循环引用（拒绝非 JSON 输入）` });
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        let item;
        try {
          item = value[i];
        } catch {
          errors.push({ code: 'unreadable-field', path: `${path}[${i}]`, message: `${path}[${i}] 无法读取（getter 抛错）` });
          out.push(null);
          continue;
        }
        const cloned = clonePlain(item, `${path}[${i}]`, errors, seen);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) {
      errors.push({ code: 'invalid-type', path, message: `${path} 必须为纯 JSON 对象或数组（收到 ${describe(value)}）` });
      return undefined;
    }
    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      errors.push({ code: 'unreadable-field', path, message: `${path} 无法枚举键（getter/proxy 抛错）` });
      return undefined;
    }
    for (const key of keys) {
      if (UNSAFE_KEYS.includes(key)) {
        errors.push({ code: 'forbidden-key', path: `${path}.${key}`, message: `${path}.${key} 为不安全键名，拒绝输入` });
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch {
        errors.push({ code: 'unreadable-field', path: `${path}.${key}`, message: `${path}.${key} 无法读取（getter 抛错）` });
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

// Resolve effective thresholds: official M1_THRESHOLDS is the ceiling.
// A looser caller override is an error; a stricter one is honored.
function resolveEffectiveThresholds(options, errors) {
  const official = {
    box: M1_THRESHOLDS.box,
    paint: M1_THRESHOLDS.vsChrome.paint,
    blob: M1_THRESHOLDS.vsChrome.blob,
    ink: M1_THRESHOLDS.vsChrome.ink,
    inkMass: M1_THRESHOLDS.vsChrome.inkMass,
    deltaGt4: M1_THRESHOLDS.irVsOld.deltaGt4,
    maxDelta: M1_THRESHOLDS.irVsOld.maxDelta,
  };
  const effective = { ...official };
  const rawOverrides = safeOptionThresholds(options);
  if (rawOverrides === UNREADABLE) {
    errors.push({ code: 'unreadable-field', path: 'options.thresholds', message: 'options.thresholds 无法读取（getter 抛错）' });
    return effective;
  }
  const aliases = {
    box: ['box', 'maxBoxDelta', 'boxTolerancePx'],
    paint: ['paint', 'paintMax'],
    blob: ['blob', 'blobMax'],
    ink: ['ink', 'inkMax'],
    inkMass: ['inkMass', 'inkMassMax'],
    deltaGt4: ['deltaGt4'],
    maxDelta: ['maxDelta'],
  };
  for (const key of Object.keys(official)) {
    let raw;
    for (const alias of aliases[key]) {
      if (hasOwn(rawOverrides, alias)) {
        raw = safeGet(rawOverrides, alias);
        break;
      }
    }
    if (raw === undefined) continue;
    if (raw === UNREADABLE || !isNonNegativeNumber(raw) || (key === 'blob' && !Number.isInteger(raw))) {
      errors.push({ code: 'invalid-metric', path: `options.thresholds.${key}`, message: `阈值覆盖 ${key} 必须为非负有限数值（收到 ${describe(raw)}）` });
      continue;
    }
    if (raw > official[key]) {
      errors.push({ code: 'threshold-loosened', path: `options.thresholds.${key}`, message: `阈值覆盖 ${key}=${raw} 比官方硬门 ${official[key]} 更宽松（禁止放宽），拒绝适配` });
      continue;
    }
    effective[key] = raw;
  }
  return effective;
}

function readOwn(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false };
  const value = safeGet(obj, key);
  if (value === UNREADABLE) return { present: true, unreadable: true };
  if (value === undefined) return { present: false };
  return { present: true, value };
}

function requireArm(input, name, errors) {
  const field = readOwn(input, name);
  if (field.unreadable) {
    errors.push({ code: 'unreadable-field', path: name, message: `${name} 无法读取（getter 抛错）` });
    return null;
  }
  if (!field.present) {
    errors.push({ code: 'missing-evidence', path: name, message: `缺少必需证据臂 ${name}（box/vsChrome/irVsOld 三臂缺一不可，拒绝用缺省值造数）` });
    return null;
  }
  if (!isPlainObject(field.value)) {
    errors.push({ code: 'invalid-type', path: name, message: `${name} 必须为对象（收到 ${describe(field.value)}）` });
    return null;
  }
  return field.value;
}

function requirePerDpr(arm, armName, errors) {
  const field = readOwn(arm, 'perDpr');
  if (field.unreadable || !field.present || !isPlainObject(field.value)) {
    errors.push({ code: 'missing-evidence', path: `${armName}.perDpr`, message: `${armName}.perDpr 必须为按 DPR 分键的对象（键 "1"/"2"）` });
    return null;
  }
  const out = {};
  let ok = true;
  for (const dpr of M1_REQUIRED_DPRS) {
    const entryField = readOwn(field.value, String(dpr));
    if (entryField.unreadable) {
      errors.push({ code: 'unreadable-field', path: `${armName}.perDpr.${dpr}`, message: `${armName}.perDpr.${dpr} 无法读取（getter 抛错）` });
      ok = false;
      continue;
    }
    if (!entryField.present) {
      errors.push({ code: 'missing-dpr', path: `${armName}.perDpr.${dpr}`, message: `${armName} 缺少 DPR=${dpr} 实测（双测硬要求，拒绝单 DPR 冒充）` });
      ok = false;
      continue;
    }
    if (!isPlainObject(entryField.value)) {
      errors.push({ code: 'invalid-type', path: `${armName}.perDpr.${dpr}`, message: `${armName}.perDpr.${dpr} 必须为对象（收到 ${describe(entryField.value)}）` });
      ok = false;
      continue;
    }
    out[dpr] = entryField.value;
  }
  return ok ? out : null;
}

function readMetric(entry, key, path, predicate, typeDesc, errors) {
  const field = readOwn(entry, key);
  if (field.unreadable) {
    errors.push({ code: 'unreadable-field', path, message: `${path} 无法读取（getter 抛错）` });
    return null;
  }
  if (!field.present) {
    errors.push({ code: 'missing-metric', path, message: `缺少必需指标 ${path}（拒绝以 0/缺省值造数）` });
    return null;
  }
  if (!predicate(field.value)) {
    errors.push({ code: 'invalid-metric', path, message: `${path} 必须为${typeDesc}（收到 ${describe(field.value)}）` });
    return null;
  }
  return field.value;
}

function readOptionalCount(entry, key, path, errors) {
  const field = readOwn(entry, key);
  if (field.unreadable) {
    errors.push({ code: 'unreadable-field', path, message: `${path} 无法读取（getter 抛错）` });
    return null;
  }
  if (!field.present) return undefined;
  if (!isNonNegativeInteger(field.value)) {
    errors.push({ code: 'invalid-metric', path, message: `${path} 必须为非负整数（收到 ${describe(field.value)}）` });
    return null;
  }
  return field.value;
}

function checkEnvArm(envValue, declared, manifestIdentity, armLabel, errors) {
  // Every arm must carry an environment declaration identical to the formal
  // manifest (same os.platform / Chrome major / GPU fingerprint). A missing
  // declaration on an arm is a missing-evidence failure; an inconsistent one
  // is a cross-environment mixing failure.
  if (declared === undefined) {
    errors.push({ code: 'missing-evidence', path: `${armLabel}.environment`, message: `${armLabel} 缺少 environment 声明，必须与正式 manifest 同环境（拒绝未声明环境的证据臂）` });
    return;
  }
  if (!isPlainObject(declared)) {
    errors.push({ code: 'invalid-type', path: `${armLabel}.environment`, message: `${armLabel}.environment 必须为环境清单对象（收到 ${describe(declared)}）` });
    return;
  }
  const check = validateM1FormalEnvManifest(declared);
  for (const e of check.errors) {
    errors.push({
      code: e.code === 'missing-field' && e.path === 'fonts' ? 'missing-font-fingerprint' : e.code,
      path: `${armLabel}.environment.${e.path === '$' ? '' : e.path}`,
      message: `[${armLabel}] ${e.message}`,
    });
  }
  // Identity equality against the binding manifest (os + Chrome major + GPU).
  const osP = isPlainObject(declared.os) ? safeGet(declared.os, 'platform') : undefined;
  const chromeMajor = check.derived.chromeMajor;
  const chromeVer = isPlainObject(declared.chrome) ? safeGet(declared.chrome, 'version') : undefined;
  if (manifestIdentity) {
    if (osP !== manifestIdentity.osPlatform || chromeMajor !== manifestIdentity.chromeMajor
      || (typeof chromeVer === 'string' && typeof manifestIdentity.chromeVersion === 'string' && chromeVer !== manifestIdentity.chromeVersion)
      || check.derived.gpuText !== manifestIdentity.gpuText) {
      errors.push({
        code: 'env-mismatch',
        path: `${armLabel}.environment`,
        message: `${armLabel} 环境与正式 manifest 不一致（os=${JSON.stringify(typeof osP === 'string' ? osP : null)}, chrome=${JSON.stringify(typeof chromeVer === 'string' ? chromeVer : null)}, gpu=${JSON.stringify(check.derived.gpuText)}；基线 os=${JSON.stringify(manifestIdentity.osPlatform)}, chrome=${JSON.stringify(manifestIdentity.chromeVersion)}, gpu=${JSON.stringify(manifestIdentity.gpuText)}），拒绝跨环境混用`,
      });
    }
  }
}

/**
 * Normalize M1 visual evidence (pure, cloned, fail-closed).
 *
 * @param {object} input `{ manifest, box, vsChrome, irVsOld }` (see module header)
 * @param {object} [options] `{ thresholds? }` — stricter-only overrides
 * @returns {{ ok, schemaVersion, kind, measurements, verdicts, errors, warnings }}
 */
export function normalizeVisualEvidence(input, options = {}) {
  const errors = [];
  const warnings = [];
  const fail = (measurements = null) => ({
    ok: false,
    schemaVersion: M1_VISUAL_EVIDENCE_SCHEMA_VERSION,
    kind: M1_VISUAL_EVIDENCE_KIND,
    measurements,
    verdicts: null,
    errors,
    warnings,
  });

  if (input === undefined) {
    errors.push({ code: 'missing-input', path: 'input', message: '缺少必需输入（M1 视觉证据对象）' });
    return fail();
  }
  const cloneErrors = [];
  const cloned = clonePlain(input, 'input', cloneErrors);
  errors.push(...cloneErrors);
  if (cloneErrors.length > 0 || !isPlainObject(cloned)) {
    if (!isPlainObject(cloned) && cloneErrors.length === 0) {
      errors.push({ code: 'invalid-type', path: 'input', message: `输入必须为 JSON 对象（收到 ${describe(cloned)}）` });
    }
    return fail();
  }

  const thresholds = resolveEffectiveThresholds(options, errors);

  // --- Binding formal environment manifest ---
  const manifestField = readOwn(cloned, 'manifest');
  if (manifestField.unreadable) {
    errors.push({ code: 'unreadable-field', path: 'manifest', message: 'manifest 无法读取（getter 抛错）' });
    return fail();
  }
  if (!manifestField.present) {
    errors.push({ code: 'missing-input', path: 'manifest', message: '缺少必需输入 manifest（正式环境清单：Windows Chrome 159 + AMD D3D11 + 字体指纹）' });
    return fail();
  }
  const manifestCheck = validateM1FormalEnvManifest(manifestField.value);
  for (const e of manifestCheck.errors) {
    errors.push({ code: e.code, path: `manifest.${e.path === '$' ? '' : e.path}`, message: e.message });
  }
  const manifestValue = manifestField.value;
  const manifestChrome = isPlainObject(manifestValue) ? safeGet(manifestValue, 'chrome') : UNREADABLE;
  const manifestIdentity = {
    osPlatform: manifestCheck.derived.osPlatform,
    chromeMajor: manifestCheck.derived.chromeMajor,
    chromeVersion: isPlainObject(manifestChrome) ? safeGet(manifestChrome, 'version') : undefined,
    gpuText: manifestCheck.derived.gpuText,
  };
  const manifestViewport = isPlainObject(manifestValue) ? safeManifestViewport(manifestValue) : null;
  if (!manifestCheck.ok && manifestCheck.errors.length === 0) {
    errors.push({ code: 'invalid-manifest', path: 'manifest', message: '正式环境 manifest 校验失败（拒绝产出测量段）' });
  }

  // --- Arms ---
  const boxArm = requireArm(cloned, 'box', errors);
  const vsArm = requireArm(cloned, 'vsChrome', errors);
  const irArm = requireArm(cloned, 'irVsOld', errors);

  const perDpr = {};
  if (boxArm) perDpr.box = requirePerDpr(boxArm, 'box', errors);
  if (vsArm) perDpr.vsChrome = requirePerDpr(vsArm, 'vsChrome', errors);
  if (irArm) perDpr.irVsOld = requirePerDpr(irArm, 'irVsOld', errors);

  // --- box arm semantics ---
  if (boxArm) {
    const source = readOwn(boxArm, 'source');
    if (source.unreadable || !source.present || source.value !== M1_BOX_SOURCE) {
      errors.push({ code: 'box-source-invalid', path: 'box.source', message: `box 必须来自真实 Chrome DOM 盒测量（source=${JSON.stringify(M1_BOX_SOURCE)}，收到 ${describe(source.present ? source.value : undefined)}；公式自洽盒不得冒充 Chrome DOM 对拍）` });
    }
    checkEnvArm(boxArm.environment, readOwn(boxArm, 'environment').value, manifestIdentity, 'box', errors);
  }

  // --- vsChrome arm semantics ---
  let goldenProvenance = null;
  let goldenKind = null;
  if (vsArm) {
    const prov = readOwn(vsArm, 'goldenProvenance');
    if (prov.unreadable || !prov.present || prov.value !== M1_GOLDEN_PROVENANCE) {
      errors.push({ code: 'golden-provenance-invalid', path: 'vsChrome.goldenProvenance', message: `golden 只能溯源原版 Chrome：goldenProvenance 必须等于 ${JSON.stringify(M1_GOLDEN_PROVENANCE)}（收到 ${describe(prov.present ? prov.value : undefined)}）` });
    } else {
      goldenProvenance = prov.value;
    }
    const kind = readOwn(vsArm, 'goldenKind');
    if (kind.unreadable || !kind.present || kind.value !== M1_GOLDEN_KIND) {
      errors.push({ code: 'golden-kind-invalid', path: 'vsChrome.goldenKind', message: `golden 必须是官方黄金语料：goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND)}（dom-mirror 等合成参考证据不得冒充正式 golden，收到 ${describe(kind.present ? kind.value : undefined)}）` });
    } else {
      goldenKind = kind.value;
    }
    checkEnvArm(vsArm.goldenEnvironment, readOwn(vsArm, 'goldenEnvironment').value, manifestIdentity, 'vsChrome.goldenEnvironment', errors);
  }

  // --- irVsOld arm semantics ---
  if (irArm) {
    const armKind = readOwn(irArm, 'arm');
    if (armKind.unreadable || !armKind.present || armKind.value !== M1_IRVSOLD_ARM) {
      errors.push({ code: 'irvsold-arm-invalid', path: 'irVsOld.arm', message: `irVsOld 必须来自旧管线同引擎对拍臂（arm=${JSON.stringify(M1_IRVSOLD_ARM)}，收到 ${describe(armKind.present ? armKind.value : undefined)}；L1 自洽对照不得冒充 irVsOld）` });
    }
    const settled = readOwn(irArm, 'settled');
    if (settled.unreadable || !settled.present || settled.value !== true) {
      errors.push({ code: 'irvsold-not-settled', path: 'irVsOld.settled', message: 'irVsOld 必须为停稳帧测量（settled=true），未停稳帧不得充当内部两臂回归门证据' });
    }
    checkEnvArm(irArm.environment, readOwn(irArm, 'environment').value, manifestIdentity, 'irVsOld', errors);
  }

  // --- Per-DPR metric extraction (fail-closed; absent metrics never become 0) ---
  const boxByDpr = {};
  const vsByDpr = {};
  const irByDpr = {};
  for (const dpr of M1_REQUIRED_DPRS) {
    if (perDpr.box) {
      const entry = perDpr.box[dpr];
      const maxBoxDelta = readMetric(entry, 'maxBoxDelta', `box.perDpr.${dpr}.maxBoxDelta`, isNonNegativeNumber, '非负有限数值', errors);
      const rectDiffCount = readMetric(entry, 'rectDiffCount', `box.perDpr.${dpr}.rectDiffCount`, isNonNegativeInteger, '非负整数', errors);
      const onlyReference = readMetric(entry, 'onlyReference', `box.perDpr.${dpr}.onlyReference`, isNonNegativeInteger, '非负整数', errors);
      const onlyAdapted = readMetric(entry, 'onlyAdapted', `box.perDpr.${dpr}.onlyAdapted`, isNonNegativeInteger, '非负整数', errors);
      const textMismatches = readOptionalCount(entry, 'textMismatches', `box.perDpr.${dpr}.textMismatches`, errors);
      if (textMismatches !== undefined && textMismatches !== null && textMismatches > 0) {
        errors.push({ code: 'text-mismatch', path: `box.perDpr.${dpr}.textMismatches`, message: `box.perDpr.${dpr}.textMismatches=${textMismatches} > 0（断行文本不一致，拒绝产出测量段）` });
      }
      boxByDpr[dpr] = { maxBoxDelta, rectDiffCount, onlyReference, onlyAdapted };
    }
    if (perDpr.vsChrome) {
      const entry = perDpr.vsChrome[dpr];
      const paint = readMetric(entry, 'paint', `vsChrome.perDpr.${dpr}.paint`, isNonNegativeNumber, '非负有限数值', errors);
      const blob = readMetric(entry, 'blob', `vsChrome.perDpr.${dpr}.blob`, isNonNegativeInteger, '非负整数', errors);
      const ink = readMetric(entry, 'ink', `vsChrome.perDpr.${dpr}.ink`, isNonNegativeNumber, '非负有限数值', errors);
      const inkMass = readMetric(entry, 'inkMass', `vsChrome.perDpr.${dpr}.inkMass`, isNonNegativeNumber, '非负有限数值', errors);
      // Ink must have been truly measured: a non-empty golden textRect table
      // and at least one evaluated inkMass band, otherwise ink/inkMass are
      // identically-0 artifacts (the M57 empty-textRects trap).
      const textRectsCount = readOptionalCount(entry, 'textRectsCount', `vsChrome.perDpr.${dpr}.textRectsCount`, errors);
      if (textRectsCount === undefined) {
        errors.push({ code: 'ink-unmeasured', path: `vsChrome.perDpr.${dpr}.textRectsCount`, message: `vsChrome.perDpr.${dpr} 缺少 textRectsCount 实测，无法证明 ink 已实测（拒绝空表恒 0 冒充）` });
      } else if (textRectsCount !== null && textRectsCount === 0) {
        errors.push({ code: 'ink-unmeasured', path: `vsChrome.perDpr.${dpr}.textRectsCount`, message: `vsChrome.perDpr.${dpr}.textRectsCount=0，ink 位移剖面无实测面（正式 M1 禁止豁免 ink/inkMass）` });
      }
      const bands = readOptionalCount(entry, 'evaluatedInkMassBands', `vsChrome.perDpr.${dpr}.evaluatedInkMassBands`, errors);
      if (bands === undefined) {
        errors.push({ code: 'ink-unmeasured', path: `vsChrome.perDpr.${dpr}.evaluatedInkMassBands`, message: `vsChrome.perDpr.${dpr} 缺少 evaluatedInkMassBands 实测，inkMass 不可采信` });
      } else if (bands !== null && bands === 0) {
        errors.push({ code: 'ink-unmeasured', path: `vsChrome.perDpr.${dpr}.evaluatedInkMassBands`, message: `vsChrome.perDpr.${dpr}.evaluatedInkMassBands=0，inkMass 无实测行带（正式 M1 禁止豁免）` });
      }
      const vsTextMismatches = readOptionalCount(entry, 'textMismatches', `vsChrome.perDpr.${dpr}.textMismatches`, errors);
      if (vsTextMismatches !== undefined && vsTextMismatches !== null && vsTextMismatches > 0) {
        errors.push({ code: 'text-mismatch', path: `vsChrome.perDpr.${dpr}.textMismatches`, message: `vsChrome.perDpr.${dpr}.textMismatches=${vsTextMismatches} > 0（文字内容不一致，拒绝产出测量段）` });
      }
      vsByDpr[dpr] = { paint, blob, ink, inkMass };
    }
    if (perDpr.irVsOld) {
      const entry = perDpr.irVsOld[dpr];
      const deltaGt4 = readMetric(entry, 'deltaGt4', `irVsOld.perDpr.${dpr}.deltaGt4`, isNonNegativeInteger, '非负整数', errors);
      const maxDelta = readMetric(entry, 'maxDelta', `irVsOld.perDpr.${dpr}.maxDelta`, isNonNegativeNumber, '非负有限数值', errors);
      irByDpr[dpr] = { deltaGt4, maxDelta };
    }
  }

  if (errors.length > 0) return fail();
  if (!manifestViewport) {
    errors.push({
      code: 'missing-field',
      path: 'manifest.viewport',
      message: '缺少有效 manifest.viewport（width/height 必须为正有限数值），无法按 schema 公式计算 dprReadback，拒绝产出测量段',
    });
    return fail();
  }

  // --- Aggregate across DPRs (worst value wins; never clamped) ---
  const measurements = {
    box: {
      maxBoxDelta: Math.max(boxByDpr[1].maxBoxDelta, boxByDpr[2].maxBoxDelta),
      rectDiffCount: boxByDpr[1].rectDiffCount + boxByDpr[2].rectDiffCount,
      onlyReference: boxByDpr[1].onlyReference + boxByDpr[2].onlyReference,
      onlyAdapted: boxByDpr[1].onlyAdapted + boxByDpr[2].onlyAdapted,
    },
    vsChrome: {
      paint: Math.max(vsByDpr[1].paint, vsByDpr[2].paint),
      blob: Math.max(vsByDpr[1].blob, vsByDpr[2].blob),
      inkMass: Math.max(vsByDpr[1].inkMass, vsByDpr[2].inkMass),
      ink: Math.max(vsByDpr[1].ink, vsByDpr[2].ink),
    },
    irVsOld: {
      deltaGt4: irByDpr[1].deltaGt4 + irByDpr[2].deltaGt4,
      maxDelta: Math.max(irByDpr[1].maxDelta, irByDpr[2].maxDelta),
    },
    disclosure: {
      golden: { provenance: goldenProvenance, goldenKind },
      dprReadback: {
        1: {
          devicePixelRatio: 1,
          renderScale: computeM1ExpectedRenderScale({ dpr: 1, width: manifestViewport.width, height: manifestViewport.height }),
        },
        2: {
          devicePixelRatio: 2,
          renderScale: computeM1ExpectedRenderScale({ dpr: 2, width: manifestViewport.width, height: manifestViewport.height }),
        },
      },
    },
  };

  const boxFailing = [];
  if (!(measurements.box.maxBoxDelta <= thresholds.box)) boxFailing.push('maxBoxDelta');
  if (measurements.box.rectDiffCount !== 0) boxFailing.push('rectDiffCount');
  if (measurements.box.onlyReference !== 0) boxFailing.push('onlyReference');
  if (measurements.box.onlyAdapted !== 0) boxFailing.push('onlyAdapted');

  const vsFailing = [];
  if (!(measurements.vsChrome.paint <= thresholds.paint)) vsFailing.push('paint');
  if (!(measurements.vsChrome.blob <= thresholds.blob)) vsFailing.push('blob');
  if (!(measurements.vsChrome.ink <= thresholds.ink)) vsFailing.push('ink');
  if (!(measurements.vsChrome.inkMass <= thresholds.inkMass)) vsFailing.push('inkMass');

  const irFailing = [];
  if (!(measurements.irVsOld.deltaGt4 === thresholds.deltaGt4)) irFailing.push('deltaGt4');
  if (!(measurements.irVsOld.maxDelta <= thresholds.maxDelta)) irFailing.push('maxDelta');

  return {
    ok: true,
    schemaVersion: M1_VISUAL_EVIDENCE_SCHEMA_VERSION,
    kind: M1_VISUAL_EVIDENCE_KIND,
    measurements,
    verdicts: {
      box: { pass: boxFailing.length === 0, failingMetrics: boxFailing, thresholds: { box: thresholds.box } },
      vsChrome: {
        pass: vsFailing.length === 0,
        failingMetrics: vsFailing,
        thresholds: { paint: thresholds.paint, blob: thresholds.blob, ink: thresholds.ink, inkMass: thresholds.inkMass },
      },
      irVsOld: {
        pass: irFailing.length === 0,
        failingMetrics: irFailing,
        thresholds: { deltaGt4: thresholds.deltaGt4, maxDelta: thresholds.maxDelta },
      },
    },
    errors,
    warnings,
  };
}

/**
 * Convenience wrapper: adapt visual evidence straight into the measurement
 * sections a bundle producer consumes. Same fail-closed contract as
 * normalizeVisualEvidence (measurements === null on any rejection).
 */
export function adaptVisualEvidenceToBundleSection(input, options = {}) {
  return normalizeVisualEvidence(input, options);
}

export const M1_VISUAL_EVIDENCE_ADAPTER = Object.freeze({
  schemaVersion: M1_VISUAL_EVIDENCE_SCHEMA_VERSION,
  kind: M1_VISUAL_EVIDENCE_KIND,
  arms: M1_VISUAL_EVIDENCE_ARMS,
  requiredDprs: M1_REQUIRED_DPRS,
  goldenProvenance: M1_GOLDEN_PROVENANCE,
  goldenKind: M1_GOLDEN_KIND,
  boxSource: M1_BOX_SOURCE,
  irVsOldArm: M1_IRVSOLD_ARM,
  officialThresholds: Object.freeze({
    box: M1_THRESHOLDS.box,
    paint: M1_THRESHOLDS.vsChrome.paint,
    blob: M1_THRESHOLDS.vsChrome.blob,
    ink: M1_THRESHOLDS.vsChrome.ink,
    inkMass: M1_THRESHOLDS.vsChrome.inkMass,
    deltaGt4: M1_THRESHOLDS.irVsOld.deltaGt4,
    maxDelta: M1_THRESHOLDS.irVsOld.maxDelta,
  }),
});
