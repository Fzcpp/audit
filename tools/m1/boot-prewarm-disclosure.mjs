// M470: formal M1 bundle/report bootPrewarm disclosure validation
// (docs/06 §2.4.3 / ADR-025, M443 audit-m1-boot-prewarm-disclosure/1).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// M443 already validates provider output and writes disclosure.bootPrewarm into
// the formal runner report. The M1 assembly chain (M347 bundle assembly -> M1
// producer -> schema -> evaluator) must keep that itemized disclosure and
// fail-closed when it is malformed/tampered:
//   - the schema extension is OPTIONAL (legacy 4-key disclosures without
//     bootPrewarm remain valid); when disclosure.bootPrewarm is present it must
//     be a verified measured disclosure with all five M430-aligned timing
//     items, bootPrewarmMs, negative verification zeros and gate-boundary flags.
//   - missing items / null / canonical 'unmeasured' / wrong types / tampered
//     templateLevelWarmupPoints!=0 / wasmInstantiateCallsDuringMountIR!=0 /
//     includedIn20msGate=true all reject fail-closed (never fabricated as 0).
//   - valid canonical M443 disclosures pass through value-for-value (deep clone
//     unchanged); flat/M430-shaped measured inputs normalize to the same
//     canonical audit-m1-boot-prewarm-disclosure/1 shape M443 builds.

import {
  ENGINE_BOOT_PREWARM_ALLOWED_IDS,
  ENGINE_BOOT_PREWARM_FORBIDDEN_IDS,
} from '../mountir/boot-prewarm-manifest.mjs';

export const M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH = 'disclosure.bootPrewarm';
export const M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION = 'audit-m1-boot-prewarm-disclosure/1';
export const M1_FORMAL_BOOT_PREWARM_KIND = 'audit-m1-boot-prewarm-disclosure';
export const M1_FORMAL_BOOT_PREWARM_TOOL = 'audit-m1-boot-prewarm';
// Legacy/prototype mountir boot prewarm disclosure shape (M252
// tools/mountir/boot-prewarm-manifest.mjs). Existing reports/tests carry this
// shape under disclosure.bootPrewarm; it stays accepted with gate-boundary
// checks preserved (none of its missing M443 timing/negative fields are
// fabricated as 0). The legacy branch is bound to the fixed M252 engine
// allow/forbid ID sets: allowed/forbidden manifests are required and complete,
// performed/perDpr.*.performed must be a subset of the canonical allowed IDs
// and disjoint from the canonical forbidden IDs (self-declared allowed lists
// never widen it), and measured=false must not claim performed items.
export const M1_LEGACY_MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA = 'mountir-boot-prewarm-disclosure/1';
export const M1_LEGACY_MOUNTIR_BOOT_PREWARM_STAGE = 'engine-level-boot-prewarm';
export const M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS = ENGINE_BOOT_PREWARM_ALLOWED_IDS;
export const M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS = ENGINE_BOOT_PREWARM_FORBIDDEN_IDS;

export const M1_FORMAL_BOOT_PREWARM_ITEMS = Object.freeze([
  Object.freeze({
    id: 'module-load',
    msKey: 'moduleLoadMs',
    category: 'module',
    label: 'ES module graph load/parse/evaluate + engine asset byte fetch (M430 moduleLoadMs)',
  }),
  Object.freeze({
    id: 'wasm-layout',
    msKey: 'wasmLayoutMs',
    category: 'wasm',
    label: 'unified core audit_core.wasm compile/instantiate (M430 wasmLayoutMs)',
  }),
  Object.freeze({
    id: 'wasm-font',
    msKey: 'wasmFontMs',
    category: 'font',
    label: 'audit_core.wasm fs_* font-shaper namespace compile/instantiate + FontShaper/fonts open/parse (M430 wasmFontMs)',
  }),
  Object.freeze({
    id: 'kernel-compile-warmup',
    msKey: 'kernelEmptyStepMs',
    category: 'kernel',
    label: 'engine-level zero-template kernel Liftoff compile warmup: empty descriptor mountTree("__boot_prewarm__", { viewport }) (M430 kernelEmptyStepMs)',
  }),
  Object.freeze({
    id: 'webgl-shader',
    msKey: 'webglShaderMs',
    category: 'webgl',
    label: 'WebGL2 context creation + vertex/fragment shader compile + program link',
  }),
]);

export const M1_FORMAL_BOOT_PREWARM_TIMING_KEYS = Object.freeze(
  M1_FORMAL_BOOT_PREWARM_ITEMS.map((item) => item.msKey),
);

export const M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS = Object.freeze([
  'templateLevelWarmupPoints',
  'wasmInstantiateCallsDuringMountIR',
  'templateDataTouched',
  'templatesCompiled',
  'glyphAtlasBuilt',
]);

export const M1_FORMAL_BOOT_PREWARM_BOUNDARY = Object.freeze({
  scope: 'engine-level-zero-template-boot-prewarm',
  templateDataTouched: false,
  templatesCompiled: 0,
  templateLayoutPerformed: false,
  templateDrawPerformed: false,
  glyphAtlasBuilt: false,
  includedIn20msGate: false,
  countedInColdMountSyncMs: false,
  completedBeforeFirstMount: true,
});

export const M1_FORMAL_BOOT_PREWARM_ERROR_CODES = Object.freeze({
  MISSING: 'boot-prewarm-missing',
  INVALID_INPUT: 'boot-prewarm-invalid',
  INVALID_CANONICAL: 'boot-prewarm-invalid-canonical',
  INVALID_STATUS: 'boot-prewarm-invalid-status',
  UNMEASURED: 'boot-prewarm-unmeasured',
  MISSING_ITEM: 'boot-prewarm-missing-item',
  INVALID_ITEM: 'boot-prewarm-invalid-item',
  INCONSISTENT: 'boot-prewarm-inconsistent',
  TEMPLATE_LEVEL_WARMUP_FORBIDDEN: 'boot-prewarm-template-level-warmup-forbidden',
  TEMPLATE_DATA_TOUCHED: 'boot-prewarm-template-data-touched',
  WASM_INSTANTIATE_DURING_MOUNT_IR: 'boot-prewarm-wasm-instantiate-during-mount-ir',
  GATE_INCLUSION_FORBIDDEN: 'boot-prewarm-gate-inclusion-forbidden',
});

const CANONICAL_PRESERVE_KEYS = Object.freeze([
  'schemaVersion', 'kind', 'tool', 'ok', 'status', 'measured', 'verified', 'source',
  'providerPending', 'includedIn20msGate', 'excludedFrom20msGate', 'countedInColdMountSyncMs',
  'bootPrewarmMs', 'timingsMs', 'items', 'negativeVerification', 'boundary', 'clock',
  'missing', 'errors', 'warnings',
]);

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
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 117)}...` : value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function ownOn(obj, key) {
  if (obj === null || typeof obj !== 'object') return { present: false, value: undefined };
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return { present: false, value: undefined };
    return { present: true, value: obj[key] };
  } catch {
    return { present: true, unreadable: true, value: undefined };
  }
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function roundMs(value) {
  return Math.round(value * 1e6) / 1e6;
}

function cloneStrictValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneStrictValue(item));
  const out = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, {
      value: cloneStrictValue(value[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function hasAllCanonicalFields(input) {
  for (const key of CANONICAL_PRESERVE_KEYS) {
    if (!hasOwn(input, key)) return false;
  }
  return true;
}

function isLegacyMountirBootPrewarmShape(input) {
  if (!isPlainObject(input)) return false;
  const schemaField = ownOn(input, 'schema');
  if (schemaField.present && !schemaField.unreadable && schemaField.value === M1_LEGACY_MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA) return true;
  const stageField = ownOn(input, 'stage');
  if (stageField.present && !stageField.unreadable && stageField.value === M1_LEGACY_MOUNTIR_BOOT_PREWARM_STAGE) return true;
  return hasOwn(input, 'bootPrewarmMsPerDpr') || hasOwn(input, 'perDpr');
}

function readStringArrayField(obj, key, push, prefix = '') {
  const field = ownOn(obj, key);
  if (!field.present) return null;
  const path = prefix ? `${prefix}.${key}` : key;
  if (field.unreadable || !Array.isArray(field.value)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, path, `${path} 必须为字符串数组（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
    return null;
  }
  for (let i = 0; i < field.value.length; i += 1) {
    if (typeof field.value[i] !== 'string' || field.value[i].length === 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `${path}[${i}]`, `${path}[${i}] 必须为非空字符串（收到 ${describe(field.value[i])}）`);
      return null;
    }
  }
  return field.value;
}

function readLegacyManifestList(input, key, canonicalIds, label, push) {
  const field = ownOn(input, key);
  if (!field.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, key, `旧 mountir bootPrewarm 披露缺少 ${key} 清单（必须完整携带 M252 固定${label}清单）`);
    return null;
  }
  const list = readStringArrayField(input, key, push);
  if (list === null) return null;
  const missing = canonicalIds.filter((id) => !list.includes(id));
  if (missing.length > 0) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, key, `${key} 清单必须覆盖 M252 固定${label}清单，缺少 ${missing.join(', ')}`);
  }
  return list;
}

function checkLegacyPerformedIds(list, path, push) {
  for (const id of list) {
    if (ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, path, `${path} 含禁止的模板/组件级预热项 ${id}（模板/组件级预热一律禁止，忽略自声明 allowed 清单）`);
    } else if (!ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes(id)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, path, `${path} 含非引擎级预热项 ${id}（不在 M252 ENGINE_BOOT_PREWARM_ALLOWED_IDS 固定清单内）`);
    }
  }
}

function validateLegacyMountirBootPrewarmDisclosure(input, push, errors) {
  const schemaField = ownOn(input, 'schema');
  if (!schemaField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'schema', '旧 mountir bootPrewarm 披露缺少 schema（mountir-boot-prewarm-disclosure/1）');
  } else if (schemaField.unreadable || typeof schemaField.value !== 'string') {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'schema', `schema 必须为字符串（收到 ${describe(schemaField.unreadable ? '[unreadable]' : schemaField.value)}）`);
  } else if (schemaField.value !== M1_LEGACY_MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'schema', `schema 必须等于 ${JSON.stringify(M1_LEGACY_MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA)}（收到 ${describe(schemaField.value)}）`);
  }
  const stageField = ownOn(input, 'stage');
  if (stageField.present && (stageField.unreadable || stageField.value !== M1_LEGACY_MOUNTIR_BOOT_PREWARM_STAGE)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL, 'stage', `stage 必须等于 ${JSON.stringify(M1_LEGACY_MOUNTIR_BOOT_PREWARM_STAGE)}（收到 ${describe(stageField.unreadable ? '[unreadable]' : stageField.value)}）`);
  }

  for (const [key, expected, required] of [
    ['includedIn20msGate', false, true],
    ['excludedFrom20msGate', true, true],
    ['countedInColdMountSyncMs', false, true],
    ['countedInColdMountFrameMs', false, false],
    ['coldMountFrameMsStillConservativeMax', true, false],
  ]) {
    const field = ownOn(input, key);
    if (!field.present) {
      if (required) push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, key, `旧 mountir bootPrewarm 披露缺少边界字段 ${key}`);
      continue;
    }
    if (field.unreadable || typeof field.value !== 'boolean') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, key, `${key} 必须为布尔值（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
    } else if (field.value !== expected) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, key, `旧 mountir bootPrewarm 边界非法：${key} 必须为 ${expected}（收到 ${field.value}）`);
    }
  }

  const measuredField = ownOn(input, 'measured');
  let measured = false;
  if (!measuredField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'measured', '旧 mountir bootPrewarm 披露缺少 measured 布尔');
  } else if (measuredField.unreadable || typeof measuredField.value !== 'boolean') {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'measured', `measured 必须为布尔值（收到 ${describe(measuredField.unreadable ? '[unreadable]' : measuredField.value)}）`);
  } else {
    measured = measuredField.value;
  }

  const bootField = ownOn(input, 'bootPrewarmMs');
  let bootPrewarmMs = null;
  if (!bootField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'bootPrewarmMs', '旧 mountir bootPrewarm 披露缺少 bootPrewarmMs');
  } else if (measured) {
    if (bootField.unreadable || !isFiniteNonNegative(bootField.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'bootPrewarmMs', `measured=true 时 bootPrewarmMs 必须为有限非负数值（收到 ${describe(bootField.unreadable ? '[unreadable]' : bootField.value)}）`);
    } else {
      bootPrewarmMs = roundMs(bootField.value);
    }
  } else if (bootField.unreadable || bootField.value !== null) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'bootPrewarmMs', `measured=false 时 bootPrewarmMs 必须为 null（不得伪造数值，收到 ${describe(bootField.unreadable ? '[unreadable]' : bootField.value)}）`);
  }

  readLegacyManifestList(input, 'allowed', ENGINE_BOOT_PREWARM_ALLOWED_IDS, '允许', push);
  readLegacyManifestList(input, 'forbidden', ENGINE_BOOT_PREWARM_FORBIDDEN_IDS, '禁止', push);
  let performedList = null;
  if (!ownOn(input, 'performed').present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'performed', '旧 mountir bootPrewarm 披露缺少 performed 清单');
  } else {
    performedList = readStringArrayField(input, 'performed', push);
  }
  if (performedList !== null) {
    checkLegacyPerformedIds(performedList, 'performed', push);
    if (!measured && performedList.length > 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'performed', 'measured=false 但 performed 非空（拒绝矛盾披露：未测不得声称执行预热项）');
    }
  }
  const forbiddenPerformedList = readStringArrayField(input, 'forbiddenPerformed', push);
  if (forbiddenPerformedList !== null && forbiddenPerformedList.length > 0) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'forbiddenPerformed', `forbiddenPerformed 必须为空（检测到禁止的模板/组件级预热：${forbiddenPerformedList.join(', ')}）`);
  }

  const perDprField = ownOn(input, 'perDpr');
  let perDpr = null;
  if (!perDprField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'perDpr', '旧 mountir bootPrewarm 披露缺少 perDpr（DPR 1/2）');
  } else if (perDprField.unreadable || !isPlainObject(perDprField.value)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'perDpr', `perDpr 必须为对象（收到 ${describe(perDprField.unreadable ? '[unreadable]' : perDprField.value)}）`);
  } else {
    perDpr = perDprField.value;
  }
  const measuredPerDpr = [];
  if (perDpr !== null) {
    for (const dpr of ['1', '2']) {
      const entry = ownOn(perDpr, dpr);
      if (!entry.present) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, `perDpr.${dpr}`, `旧 mountir bootPrewarm 披露缺少 perDpr.${dpr}`);
        continue;
      }
      if (entry.value === null) continue;
      if (entry.unreadable || !isPlainObject(entry.value)) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `perDpr.${dpr}`, `perDpr.${dpr} 必须为对象或 null（收到 ${describe(entry.unreadable ? '[unreadable]' : entry.value)}）`);
        continue;
      }
      const record = entry.value;
      const msField = ownOn(record, 'bootPrewarmMs');
      if (measured) {
        if (!msField.present || msField.unreadable || !isFiniteNonNegative(msField.value)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `perDpr.${dpr}.bootPrewarmMs`, `measured=true 时 perDpr.${dpr}.bootPrewarmMs 必须为有限非负数值（收到 ${describe(msField.unreadable ? '[unreadable]' : msField.value)}）`);
        } else {
          measuredPerDpr.push(roundMs(msField.value));
        }
      } else if (msField.present && (msField.unreadable || msField.value !== null)) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `perDpr.${dpr}.bootPrewarmMs`, `measured=false 时 perDpr.${dpr}.bootPrewarmMs 必须为 null（收到 ${describe(msField.unreadable ? '[unreadable]' : msField.value)}）`);
      }
      const violationsField = ownOn(record, 'boundaryViolations');
      if (violationsField.present) {
        if (violationsField.unreadable || !Array.isArray(violationsField.value)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `perDpr.${dpr}.boundaryViolations`, `perDpr.${dpr}.boundaryViolations 必须为数组（收到 ${describe(violationsField.unreadable ? '[unreadable]' : violationsField.value)}）`);
        } else if (violationsField.value.length > 0) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, `perDpr.${dpr}.boundaryViolations`, `perDpr.${dpr}.boundaryViolations 必须为空（记录到 boot 预热边界违规）`);
        }
      }
      let recPerformed = null;
      if (!ownOn(record, 'performed').present) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, `perDpr.${dpr}.performed`, `旧 mountir bootPrewarm 披露缺少 perDpr.${dpr}.performed`);
      } else {
        recPerformed = readStringArrayField(record, 'performed', push, `perDpr.${dpr}`);
      }
      if (recPerformed !== null) {
        checkLegacyPerformedIds(recPerformed, `perDpr.${dpr}.performed`, push);
        if (!measured && recPerformed.length > 0) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, `perDpr.${dpr}.performed`, `measured=false 但 perDpr.${dpr}.performed 非空（拒绝矛盾披露：未测不得声称执行预热项）`);
        }
      }
      const evCompleteField = ownOn(record, 'evidenceComplete');
      if (evCompleteField.present && (evCompleteField.unreadable || typeof evCompleteField.value !== 'boolean')) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `perDpr.${dpr}.evidenceComplete`, `perDpr.${dpr}.evidenceComplete 必须为布尔值（收到 ${describe(evCompleteField.unreadable ? '[unreadable]' : evCompleteField.value)}）`);
      }
    }
  }
  if (measured && perDpr !== null && measuredPerDpr.length === 0) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'perDpr', 'measured=true 但 perDpr 没有实测 bootPrewarmMs 记录（不得伪造成已测）');
  }
  if (!measured && measuredPerDpr.length > 0) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'perDpr', 'measured=false 但 perDpr 含实测 bootPrewarmMs 记录（拒绝矛盾披露）');
  }

  const perDprMsField = ownOn(input, 'bootPrewarmMsPerDpr');
  if (!perDprMsField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'bootPrewarmMsPerDpr', '旧 mountir bootPrewarm 披露缺少 bootPrewarmMsPerDpr');
  } else if (perDprMsField.unreadable || !isPlainObject(perDprMsField.value)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'bootPrewarmMsPerDpr', `bootPrewarmMsPerDpr 必须为对象（收到 ${describe(perDprMsField.unreadable ? '[unreadable]' : perDprMsField.value)}）`);
  } else {
    const perDprMs = [];
    for (const dpr of ['1', '2']) {
      const field = ownOn(perDprMsField.value, dpr);
      if (!field.present) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, `bootPrewarmMsPerDpr.${dpr}`, `旧 mountir bootPrewarm 披露缺少 bootPrewarmMsPerDpr.${dpr}`);
        continue;
      }
      if (measured) {
        if (field.unreadable || !(field.value === null || isFiniteNonNegative(field.value))) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `bootPrewarmMsPerDpr.${dpr}`, `measured=true 时 bootPrewarmMsPerDpr.${dpr} 必须为有限非负数值或 null（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
        } else if (field.value === null) {
          const corresponding = perDpr !== null ? ownOn(perDpr, dpr) : { present: false };
          if (!corresponding.present || corresponding.value !== null) {
            push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `bootPrewarmMsPerDpr.${dpr}`, `bootPrewarmMsPerDpr.${dpr}=null 与 perDpr.${dpr} 实测记录矛盾（拒绝伪造缺失 DPR）`);
          }
        } else {
          perDprMs.push(roundMs(field.value));
        }
      } else if (field.unreadable || field.value !== null) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `bootPrewarmMsPerDpr.${dpr}`, `measured=false 时 bootPrewarmMsPerDpr.${dpr} 必须为 null（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
      }
    }
    if (measured && bootPrewarmMs !== null && perDprMs.length > 0) {
      const maxMs = roundMs(Math.max(...perDprMs));
      if (Math.abs(maxMs - bootPrewarmMs) > 1e-6) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'bootPrewarmMs', `bootPrewarmMs=${bootPrewarmMs} 与 bootPrewarmMsPerDpr 最大值 ${maxMs} 不一致（拒绝矛盾披露）`);
      }
    }
  }

  const evidenceAllField = ownOn(input, 'evidenceCompleteAll');
  if (evidenceAllField.present && (evidenceAllField.unreadable || typeof evidenceAllField.value !== 'boolean')) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'evidenceCompleteAll', `evidenceCompleteAll 必须为布尔值（收到 ${describe(evidenceAllField.unreadable ? '[unreadable]' : evidenceAllField.value)}）`);
  }
  const boundaryField = ownOn(input, 'boundary');
  if (boundaryField.present && (boundaryField.unreadable || typeof boundaryField.value !== 'string' || boundaryField.value.length === 0)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'boundary', `旧 mountir bootPrewarm boundary 必须为非空字符串（收到 ${describe(boundaryField.unreadable ? '[unreadable]' : boundaryField.value)}）`);
  }
  const gateField = ownOn(input, 'gate');
  if (gateField.present && !gateField.unreadable && isPlainObject(gateField.value)) {
    for (const [key, expected] of [['includedIn20msGate', false], ['countedInColdMountSyncMs', false]]) {
      const field = ownOn(gateField.value, key);
      if (field.present && (field.unreadable || field.value !== expected)) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, `gate.${key}`, `旧 mountir bootPrewarm gate.${key} 必须为 ${expected}（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
      }
    }
  } else if (gateField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'gate', `gate 必须为对象（收到 ${describe(gateField.unreadable ? '[unreadable]' : gateField.value)}）`);
  }

  if (errors.length > 0) return { ok: false, present: true, value: null, errors };
  return { ok: true, present: true, value: cloneStrictValue(input), errors: [] };
}

/**
 * Validate (and, for flat/M430 raw input, normalize into) a formal bootPrewarm
 * disclosure. Never mutates the input; returns `{ ok, present, value, errors }`.
 *
 * @param {unknown} input disclosure.bootPrewarm candidate
 * @param {{ basePath?: string, source?: string }} [options]
 * @returns {{ ok: boolean, present: boolean, value: object | null,
 *   errors: Array<{ code: string, path: string, message: string }> }}
 */
export function validateM1BootPrewarmDisclosure(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const basePath = typeof opts.basePath === 'string' && opts.basePath.length > 0
    ? opts.basePath
    : M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH;
  const sourceFallback = typeof opts.source === 'string' && opts.source.length > 0 ? opts.source : 'disclosure';
  const errors = [];
  const push = (code, suffix, message) => {
    errors.push({
      code,
      path: suffix ? `${basePath}.${suffix}` : basePath,
      message,
    });
  };
  const fail = () => ({ ok: false, present: true, value: null, errors });

  if (input === undefined || input === null) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING, '', `缺少 ${basePath}（bootPrewarmMs 分项披露缺失；fail-closed，不得伪造成 0）`);
    return fail();
  }
  if (!isPlainObject(input)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, '', `${basePath} 必须为对象（audit-m1-boot-prewarm-disclosure/1，收到 ${describe(input)}）`);
    return fail();
  }
  if (isLegacyMountirBootPrewarmShape(input)) {
    return validateLegacyMountirBootPrewarmDisclosure(input, push, errors);
  }

  const isCanonicalShape = ['schemaVersion', 'kind', 'tool', 'status', 'items'].some((key) => hasOwn(input, key));

  const checkExact = (key, expected, code) => {
    const field = ownOn(input, key);
    if (!field.present) return;
    if (field.unreadable || typeof field.value !== 'string') {
      push(code, key, `${basePath}.${key} 必须为字符串（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
      return;
    }
    if (field.value !== expected) {
      push(code, key, `${basePath}.${key} 必须等于 ${JSON.stringify(expected)}（收到 ${describe(field.value)}）`);
    }
  };
  checkExact('schemaVersion', M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL);
  checkExact('kind', M1_FORMAL_BOOT_PREWARM_KIND, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL);
  checkExact('tool', M1_FORMAL_BOOT_PREWARM_TOOL, M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_CANONICAL);

  const okField = ownOn(input, 'ok');
  if (okField.present && (okField.unreadable || okField.value !== true)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'ok', `${basePath}.ok 必须为 true（收到 ${describe(okField.unreadable ? '[unreadable]' : okField.value)}）`);
  }
  const statusField = ownOn(input, 'status');
  if (statusField.present) {
    if (statusField.unreadable || typeof statusField.value !== 'string') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'status', `${basePath}.status 必须为字符串（收到 ${describe(statusField.unreadable ? '[unreadable]' : statusField.value)}）`);
    } else if (statusField.value === 'unmeasured') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 'status', `${basePath}.status=unmeasured：正式 M1 bundle/report 必须披露已实测 bootPrewarmMs 分项（不得以未测对象充当正式披露）`);
    } else if (statusField.value !== 'verified') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'status', `${basePath}.status 必须为 "verified"（收到 ${describe(statusField.value)}）`);
    }
  }
  const measuredField = ownOn(input, 'measured');
  if (measuredField.present) {
    if (measuredField.unreadable || measuredField.value !== true) {
      const code = measuredField.value === false
        ? M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED
        : M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS;
      push(code, 'measured', `${basePath}.measured 必须为 true（收到 ${describe(measuredField.unreadable ? '[unreadable]' : measuredField.value)}）`);
    }
  }
  const verifiedField = ownOn(input, 'verified');
  if (verifiedField.present) {
    if (verifiedField.unreadable || verifiedField.value !== true) {
      const code = verifiedField.value === false
        ? M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED
        : M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS;
      push(code, 'verified', `${basePath}.verified 必须为 true（收到 ${describe(verifiedField.unreadable ? '[unreadable]' : verifiedField.value)}）`);
    }
  }
  const pendingField = ownOn(input, 'providerPending');
  if (pendingField.present) {
    if (pendingField.unreadable || pendingField.value !== false) {
      const code = pendingField.value === true
        ? M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED
        : M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS;
      push(code, 'providerPending', `${basePath}.providerPending 必须为 false（收到 ${describe(pendingField.unreadable ? '[unreadable]' : pendingField.value)}）`);
    }
  }
  const sourceField = ownOn(input, 'source');
  if (sourceField.present) {
    if (sourceField.unreadable || typeof sourceField.value !== 'string' || sourceField.value.length === 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'source', `${basePath}.source 必须为非空字符串（收到 ${describe(sourceField.unreadable ? '[unreadable]' : sourceField.value)}）`);
    }
  }
  const clockField = ownOn(input, 'clock');
  if (clockField.present && clockField.value !== null
    && (clockField.unreadable || typeof clockField.value !== 'string')) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'clock', `${basePath}.clock 若提供必须为字符串或 null（收到 ${describe(clockField.unreadable ? '[unreadable]' : clockField.value)}）`);
  }

  const timingsField = ownOn(input, 'timingsMs');
  let timingsObj = null;
  if (timingsField.present) {
    if (timingsField.unreadable || !isPlainObject(timingsField.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'timingsMs', `${basePath}.timingsMs 必须为对象（收到 ${describe(timingsField.unreadable ? '[unreadable]' : timingsField.value)}）`);
    } else {
      timingsObj = timingsField.value;
    }
  }
  const timingsMs = {};
  for (const item of M1_FORMAL_BOOT_PREWARM_ITEMS) {
    const key = item.msKey;
    let field = ownOn(input, key);
    if (!field.present && timingsObj !== null) field = ownOn(timingsObj, key);
    if (!field.present) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, `timingsMs.${key}`, `缺少 boot 预热门项 ${key}（缺项 fail-closed，不得伪造成 0）`);
      timingsMs[key] = null;
    } else if (field.unreadable || !isFiniteNonNegative(field.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `timingsMs.${key}`, `${key} 必须为有限非负数值（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
      timingsMs[key] = null;
    } else {
      timingsMs[key] = roundMs(field.value);
    }
    if (timingsObj !== null) {
      const flat = ownOn(input, key);
      const nested = ownOn(timingsObj, key);
      if (flat.present && nested.present && !flat.unreadable && !nested.unreadable && flat.value !== nested.value) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, `timingsMs.${key}`, `${basePath}.${key} 与 ${basePath}.timingsMs.${key} 不一致（拒绝矛盾 boot 预热门项）`);
      }
    }
  }

  const bootField = ownOn(input, 'bootPrewarmMs');
  let bootPrewarmMs = null;
  if (!bootField.present) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'bootPrewarmMs', '缺少 bootPrewarmMs（缺项 fail-closed，不得伪造成 0）');
  } else if (bootField.unreadable || !isFiniteNonNegative(bootField.value)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'bootPrewarmMs', `bootPrewarmMs 必须为有限非负数值（收到 ${describe(bootField.unreadable ? '[unreadable]' : bootField.value)}）`);
  } else {
    bootPrewarmMs = roundMs(bootField.value);
  }

  const negField = ownOn(input, 'negativeVerification');
  let negObj = null;
  if (negField.present) {
    if (negField.unreadable || !isPlainObject(negField.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'negativeVerification', `${basePath}.negativeVerification 必须为对象（收到 ${describe(negField.unreadable ? '[unreadable]' : negField.value)}）`);
    } else {
      negObj = negField.value;
    }
  }
  const boundaryField = ownOn(input, 'boundary');
  let boundaryObj = null;
  if (boundaryField.present) {
    if (boundaryField.unreadable || !isPlainObject(boundaryField.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'boundary', `${basePath}.boundary 必须为对象（收到 ${describe(boundaryField.unreadable ? '[unreadable]' : boundaryField.value)}）`);
    } else {
      boundaryObj = boundaryField.value;
    }
  }
  if (boundaryObj !== null) {
    const scopeField = ownOn(boundaryObj, 'scope');
    if (scopeField.present && (scopeField.unreadable || scopeField.value !== M1_FORMAL_BOOT_PREWARM_BOUNDARY.scope)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'boundary.scope', `${basePath}.boundary.scope 必须等于 ${JSON.stringify(M1_FORMAL_BOOT_PREWARM_BOUNDARY.scope)}（收到 ${describe(scopeField.unreadable ? '[unreadable]' : scopeField.value)}）`);
    }
  }

  const collect = (key) => {
    const entries = [];
    for (const [where, container] of [['negativeVerification', negObj], ['boundary', boundaryObj], ['', input]]) {
      if (container === null) continue;
      const field = ownOn(container, key);
      if (!field.present) continue;
      entries.push({ where, unreadable: field.unreadable === true, value: field.value });
    }
    return entries;
  };
  const readConsistent = (key, canonicalSuffix) => {
    const entries = collect(key);
    if (entries.length === 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, canonicalSuffix, `缺少 boot 负向核验/边界字段 ${key}（缺项 fail-closed）`);
      return { ok: false, value: null };
    }
    let first;
    let sawFirst = false;
    for (const entry of entries) {
      if (entry.unreadable) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, canonicalSuffix, `${key} 无法读取（getter 抛错）`);
        return { ok: false, value: null };
      }
      if (!sawFirst) {
        first = entry.value;
        sawFirst = true;
      } else if (first !== entry.value) {
        push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, canonicalSuffix, `${key} 在不同披露容器中取值不一致（拒绝矛盾/篡改披露：${describe(first)} vs ${describe(entry.value)}）`);
        return { ok: false, value: null };
      }
    }
    return { ok: true, value: first };
  };

  const neg = {};
  const templatePoints = readConsistent('templateLevelWarmupPoints', 'negativeVerification.templateLevelWarmupPoints');
  if (templatePoints.ok) {
    if (!isNonNegativeInteger(templatePoints.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'negativeVerification.templateLevelWarmupPoints', `templateLevelWarmupPoints 必须为非负整数（收到 ${describe(templatePoints.value)}）`);
    } else if (templatePoints.value !== 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'negativeVerification.templateLevelWarmupPoints', `templateLevelWarmupPoints 必须为 0（模板/组件级预热一律禁止，收到 ${templatePoints.value}）`);
    } else {
      neg.templateLevelWarmupPoints = 0;
    }
  }
  const wasmCalls = readConsistent('wasmInstantiateCallsDuringMountIR', 'negativeVerification.wasmInstantiateCallsDuringMountIR');
  if (wasmCalls.ok) {
    if (!isNonNegativeInteger(wasmCalls.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'negativeVerification.wasmInstantiateCallsDuringMountIR', `wasmInstantiateCallsDuringMountIR 必须为非负整数（收到 ${describe(wasmCalls.value)}）`);
    } else if (wasmCalls.value !== 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'negativeVerification.wasmInstantiateCallsDuringMountIR', `wasmInstantiateCallsDuringMountIR 必须为 0（mountIR 计时内不得实例化 wasm，收到 ${wasmCalls.value}）`);
    } else {
      neg.wasmInstantiateCallsDuringMountIR = 0;
    }
  }
  const touched = readConsistent('templateDataTouched', 'negativeVerification.templateDataTouched');
  if (touched.ok) {
    if (typeof touched.value !== 'boolean') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'negativeVerification.templateDataTouched', `templateDataTouched 必须为布尔值（收到 ${describe(touched.value)}）`);
    } else if (touched.value !== false) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'negativeVerification.templateDataTouched', 'boot 预热不得触碰任何模板/IR/被测数据（templateDataTouched 必须为 false）');
    } else {
      neg.templateDataTouched = false;
    }
  }
  const templatesCompiled = readConsistent('templatesCompiled', 'negativeVerification.templatesCompiled');
  if (templatesCompiled.ok) {
    if (!isNonNegativeInteger(templatesCompiled.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'negativeVerification.templatesCompiled', `templatesCompiled 必须为非负整数（收到 ${describe(templatesCompiled.value)}）`);
    } else if (templatesCompiled.value !== 0) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'negativeVerification.templatesCompiled', `boot 预热不得编译任何模板（templatesCompiled 必须为 0，收到 ${templatesCompiled.value}）`);
    } else {
      neg.templatesCompiled = 0;
    }
  }
  const glyphAtlas = readConsistent('glyphAtlasBuilt', 'negativeVerification.glyphAtlasBuilt');
  if (glyphAtlas.ok) {
    if (typeof glyphAtlas.value !== 'boolean') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'negativeVerification.glyphAtlasBuilt', `glyphAtlasBuilt 必须为布尔值（收到 ${describe(glyphAtlas.value)}）`);
    } else if (glyphAtlas.value !== false) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'negativeVerification.glyphAtlasBuilt', 'glyph atlas 必须在首次计时 mountIR 内构建，boot 不得构建（glyphAtlasBuilt 必须为 false）');
    } else {
      neg.glyphAtlasBuilt = false;
    }
  }
  for (const optionalKey of ['templateLayoutPerformed', 'templateDrawPerformed']) {
    const entries = collect(optionalKey);
    if (entries.length === 0) {
      neg[optionalKey] = false;
      continue;
    }
    const consistent = readConsistent(optionalKey, `negativeVerification.${optionalKey}`);
    if (!consistent.ok) continue;
    if (typeof consistent.value !== 'boolean') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `negativeVerification.${optionalKey}`, `${optionalKey} 必须为布尔值（收到 ${describe(consistent.value)}）`);
    } else if (consistent.value !== false) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, `negativeVerification.${optionalKey}`, `boot 不得执行模板布局/绘制（${optionalKey} 必须为 false）`);
    } else {
      neg[optionalKey] = false;
    }
  }
  if (negObj !== null) {
    const negVerified = ownOn(negObj, 'verified');
    if (negVerified.present && (negVerified.unreadable || negVerified.value !== true)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 'negativeVerification.verified', `negativeVerification.verified 必须为 true（收到 ${describe(negVerified.unreadable ? '[unreadable]' : negVerified.value)}）`);
    }
  }

  for (const [key, expected] of [
    ['includedIn20msGate', false],
    ['countedInColdMountSyncMs', false],
    ['completedBeforeFirstMount', true],
  ]) {
    const result = readConsistent(key, `boundary.${key}`);
    if (!result.ok) continue;
    if (typeof result.value !== 'boolean') {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `boundary.${key}`, `${key} 必须为布尔值（收到 ${describe(result.value)}）`);
    } else if (result.value !== expected) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, `boundary.${key}`, `bootPrewarmMs 分项边界非法：${key} 必须为 ${expected}（收到 ${result.value}；boot 预热不计入 ≤20ms 冷挂载门，且必须早于首次挂载完成）`);
    }
  }
  const excludedField = ownOn(input, 'excludedFrom20msGate');
  if (excludedField.present && (excludedField.unreadable || excludedField.value !== true)) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, 'excludedFrom20msGate', `bootPrewarmMs 分项边界非法：excludedFrom20msGate 必须为 true（收到 ${describe(excludedField.unreadable ? '[unreadable]' : excludedField.value)}）`);
  }

  for (const [key, code, expected] of [
    ['missing', M1_FORMAL_BOOT_PREWARM_ERROR_CODES.UNMEASURED, 0],
    ['errors', M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_STATUS, 0],
  ]) {
    const field = ownOn(input, key);
    if (!field.present) continue;
    if (field.unreadable || !Array.isArray(field.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, key, `${basePath}.${key} 必须为数组（收到 ${describe(field.unreadable ? '[unreadable]' : field.value)}）`);
    } else if (field.value.length !== expected) {
      push(code, key, `${basePath}.${key} 必须为空数组（收到长度 ${field.value.length}）`);
    }
  }
  const warningsField = ownOn(input, 'warnings');
  if (warningsField.present && (warningsField.unreadable || !Array.isArray(warningsField.value))) {
    push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'warnings', `${basePath}.warnings 必须为数组（收到 ${describe(warningsField.unreadable ? '[unreadable]' : warningsField.value)}）`);
  }
  const itemsField = ownOn(input, 'items');
  if (itemsField.present) {
    if (itemsField.unreadable || !Array.isArray(itemsField.value)) {
      push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'items', `${basePath}.items 必须为数组（收到 ${describe(itemsField.unreadable ? '[unreadable]' : itemsField.value)}）`);
    } else {
      const seenKeys = new Set();
      for (let i = 0; i < itemsField.value.length; i += 1) {
        const item = itemsField.value[i];
        if (!isPlainObject(item)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `items[${i}]`, `${basePath}.items[${i}] 必须为对象`);
          continue;
        }
        const msKeyField = ownOn(item, 'msKey');
        if (!msKeyField.present || msKeyField.unreadable || typeof msKeyField.value !== 'string'
          || !M1_FORMAL_BOOT_PREWARM_TIMING_KEYS.includes(msKeyField.value)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `items[${i}].msKey`, `${basePath}.items[${i}].msKey 必须为 ${M1_FORMAL_BOOT_PREWARM_TIMING_KEYS.join('/')} 之一`);
          continue;
        }
        const msKey = msKeyField.value;
        if (seenKeys.has(msKey)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, 'items', `${basePath}.items 含重复分项 ${msKey}`);
          continue;
        }
        seenKeys.add(msKey);
        const msField = ownOn(item, 'ms');
        if (!msField.present || msField.unreadable || !isFiniteNonNegative(msField.value)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `items[${i}].ms`, `${basePath}.items[${i}].ms 必须为有限非负数值（收到 ${describe(msField.unreadable ? '[unreadable]' : msField.value)}）`);
          continue;
        }
        if (timingsMs[msKey] !== null && Math.abs(msField.value - timingsMs[msKey]) > 1e-9) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.INCONSISTENT, `items[${i}].ms`, `${basePath}.items[${i}].ms=${msField.value} 与 timingsMs.${msKey}=${timingsMs[msKey]} 不一致（拒绝矛盾分项清单）`);
        }
      }
      for (const key of M1_FORMAL_BOOT_PREWARM_TIMING_KEYS) {
        if (!seenKeys.has(key)) {
          push(M1_FORMAL_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'items', `${basePath}.items 缺少分项 ${key}`);
        }
      }
    }
  }

  if (errors.length > 0) return fail();

  const sourceValue = sourceField.present && typeof sourceField.value === 'string' && sourceField.value.length > 0
    ? sourceField.value
    : sourceFallback;
  const clockValue = clockField.present && typeof clockField.value === 'string' && clockField.value.length > 0
    ? clockField.value
    : null;

  let value;
  if (isCanonicalShape && hasAllCanonicalFields(input)) {
    value = cloneStrictValue(input);
  } else {
    value = {
      schemaVersion: M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION,
      kind: M1_FORMAL_BOOT_PREWARM_KIND,
      tool: M1_FORMAL_BOOT_PREWARM_TOOL,
      ok: true,
      status: 'verified',
      measured: true,
      verified: true,
      source: sourceValue,
      providerPending: false,
      includedIn20msGate: false,
      excludedFrom20msGate: true,
      countedInColdMountSyncMs: false,
      bootPrewarmMs,
      timingsMs: { ...timingsMs },
      items: M1_FORMAL_BOOT_PREWARM_ITEMS.map((item) => ({ ...item, ms: timingsMs[item.msKey] })),
      negativeVerification: { ...neg, verified: true },
      boundary: { ...M1_FORMAL_BOOT_PREWARM_BOUNDARY },
      clock: clockValue,
      missing: [],
      errors: [],
      warnings: [],
    };
  }
  return { ok: true, present: true, value, errors: [] };
}

/**
 * Compact summary for verdict/summary display; values are read verbatim from a
 * validated disclosure (never fabricated: missing fields stay null).
 * @param {unknown} bootPrewarm
 * @returns {object | null}
 */
export function summarizeM1BootPrewarmDisclosure(bootPrewarm) {
  if (!isPlainObject(bootPrewarm)) return null;
  const timings = isPlainObject(bootPrewarm.timingsMs) ? bootPrewarm.timingsMs : {};
  const neg = isPlainObject(bootPrewarm.negativeVerification) ? bootPrewarm.negativeVerification : {};
  const boundary = isPlainObject(bootPrewarm.boundary) ? bootPrewarm.boundary : {};
  const timingsMs = {};
  for (const key of M1_FORMAL_BOOT_PREWARM_TIMING_KEYS) {
    timingsMs[key] = typeof timings[key] === 'number' && Number.isFinite(timings[key]) ? timings[key] : null;
  }
  const numberOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const zeroOrNull = (value) => (value === 0 ? 0 : null);
  const falseOrNull = (value) => (value === false ? false : null);
  const trueOrNull = (value) => (value === true ? true : null);
  const includedIn20msGate = bootPrewarm.includedIn20msGate === false
    ? false
    : falseOrNull(boundary.includedIn20msGate);
  const legacyShape = bootPrewarm.schema === M1_LEGACY_MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA
    || bootPrewarm.stage === M1_LEGACY_MOUNTIR_BOOT_PREWARM_STAGE;
  return {
    measured: legacyShape
      ? bootPrewarm.measured === true
      : bootPrewarm.measured === true && bootPrewarm.verified === true,
    source: typeof bootPrewarm.source === 'string' && bootPrewarm.source.length > 0 ? bootPrewarm.source : null,
    bootPrewarmMs: numberOrNull(bootPrewarm.bootPrewarmMs),
    timingsMs,
    templateLevelWarmupPoints: zeroOrNull(neg.templateLevelWarmupPoints),
    wasmInstantiateCallsDuringMountIR: zeroOrNull(neg.wasmInstantiateCallsDuringMountIR),
    templateDataTouched: falseOrNull(neg.templateDataTouched),
    templatesCompiled: zeroOrNull(neg.templatesCompiled),
    glyphAtlasBuilt: falseOrNull(neg.glyphAtlasBuilt),
    includedIn20msGate,
    countedInColdMountSyncMs: bootPrewarm.countedInColdMountSyncMs === false
      ? false
      : falseOrNull(boundary.countedInColdMountSyncMs),
    completedBeforeFirstMount: boundary.completedBeforeFirstMount === true
      ? true
      : trueOrNull(bootPrewarm.completedBeforeFirstMount),
  };
}

export const M1_FORMAL_BOOT_PREWARM = Object.freeze({
  extensionPath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  schemaVersion: M1_FORMAL_BOOT_PREWARM_SCHEMA_VERSION,
  kind: M1_FORMAL_BOOT_PREWARM_KIND,
  tool: M1_FORMAL_BOOT_PREWARM_TOOL,
  timingKeys: M1_FORMAL_BOOT_PREWARM_TIMING_KEYS,
  negativeKeys: M1_FORMAL_BOOT_PREWARM_NEGATIVE_KEYS,
  boundary: M1_FORMAL_BOOT_PREWARM_BOUNDARY,
  legacyMountirSchema: M1_LEGACY_MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA,
  legacyAllowedIds: M1_LEGACY_MOUNTIR_BOOT_PREWARM_ALLOWED_IDS,
  legacyForbiddenIds: M1_LEGACY_MOUNTIR_BOOT_PREWARM_FORBIDDEN_IDS,
  errorCodes: M1_FORMAL_BOOT_PREWARM_ERROR_CODES,
});
