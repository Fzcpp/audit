// M427: windowOutcome aggregator for the M2 formal single-window runner.
//
// M387's runner (tools/m2/formal-window-run.mjs) derives the in-window
// outcome fields itself (exitCode / functionalPass / pageErrorsTotal from the
// drivers) and accepts two caller-supplied pieces that end up in M378's
// 27-field outerMeta:
//   windowTelemetry -> { contextsOpenAtEnd, openContextsAfterClose,
//                        contextLeakMax, contextTrackingValid, loadSamples }
//   sampleCounts    -> { 'cold-deck', 'cold-battle', 'steady-deck',
//                        'steady-battle' } (sidecar; cold-deck is forced from
//                        the measured cold-deck sample count and a conflicting
//                        sidecar value fails closed)
// Missing fields stay null/false in M378 and fail the window closed. This
// module is the production aggregator that turns raw in-window facts into the
// canonical M2 windowOutcome plain object:
//   - only validated, present fields are emitted; missing or malformed fields
//     are OMITTED (never fabricated as 0 / false / true), so the runner keeps
//     them null and the window fails closed;
//   - numeric counts must be non-negative integers; booleans must be boolean;
//   - sampleCounts only accepts the four canonical M2 blocks; a block count can
//     also be derived from an explicit sampleBlocks array length (never
//     guessed from arm internals); missing blocks stay absent;
//   - load samples must be finite numbers in [0, 100]; any invalid sample drops
//     the whole loadSamples field and records an error;
//   - exit code is never derived from ok/formalPass/overallPass booleans
//     (without an explicit non-negative exit code the field stays absent);
//   - conflicting duplicate aliases (exitCode vs scriptExitCode, etc.) record
//     an error and omit the field;
//   - window/threshold/verdict claim keys (windowValid, formalPass, outerMeta,
//     thresholds, approvals, ...) are rejected as forbidden input.
//
// `toM2FormalRunnerOutcomeOptions()` splits a validated windowOutcome into the
// exact option subset M387 accepts (windowTelemetry / sampleCounts); the other
// validated fields (exitCode / pageErrorsTotal / functionalPass /
// browserRootPid / fatalError) are dropped by that splitter, are NOT injected
// into the runner (M387 computes them in-window), and their values are never
// surfaced in the launcher envelope — only their names appear in
// summary.windowOutcome.fields; the values themselves are returned only by
// aggregateM2FormalWindowOutcome()/buildM2FormalWindowOutcome().
//
// Pure JS: no node:* imports, no file writes, no browser, no lock handling.
//
// Entry points:
//   aggregateM2FormalWindowOutcome(input) -> deeply frozen structured envelope
//     { schemaVersion, kind, tool, ok, complete, windowOutcome, present, missing,
//       invalid, errors, warnings }
//   buildM2FormalWindowOutcome(input)     -> just the plain windowOutcome object
//   toM2FormalRunnerOutcomeOptions(outcome) -> { windowTelemetry?, sampleCounts? }

export const M2_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION = 'audit-m2-formal-window-outcome/1';
export const M2_FORMAL_WINDOW_OUTCOME_KIND = 'audit-m2-formal-window-outcome';
export const M2_FORMAL_WINDOW_OUTCOME_TOOL = 'audit-m2-formal-window-outcome';

export const M2_FORMAL_SAMPLE_COUNT_BLOCKS = Object.freeze([
  'cold-deck',
  'cold-battle',
  'steady-deck',
  'steady-battle',
]);

export const M2_FORMAL_WINDOW_OUTCOME_TELEMETRY_KEYS = Object.freeze([
  'contextsOpenAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
  'contextTrackingValid',
  'loadSamples',
]);

// Fields that make a caller-supplied M2 in-window outcome complete for the
// M378 outerMeta telemetry + sampleCounts binding. loadSamples is optional
// here because the lock callback runHostLoad hook also supplies load evidence;
// exitCode / pageErrorsTotal / functionalPass are produced by M387 in-window.
export const M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS = Object.freeze([
  'contextsOpenAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
  'contextTrackingValid',
  'sampleCounts.cold-deck',
  'sampleCounts.cold-battle',
  'sampleCounts.steady-deck',
  'sampleCounts.steady-battle',
]);

const ALLOWED_INPUT_KEYS = Object.freeze([
  'exitCode', 'scriptExitCode',
  'pageErrorsTotal', 'pageErrors',
  'contextsOpenAtEnd', 'openContextsAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
  'contextTrackingValid',
  'functionalPass', 'functionalOk',
  'sampleCounts', 'sampleBlocks',
  'loadSamples', 'hostLoadSamples', 'loadSample',
  'browserRootPid', 'rootPid',
  'fatalError',
]);

const FORBIDDEN_INPUT_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'windowValid', 'exclusiveWindow', 'outerMeta', 'outerMetaPath', 'report', 'verdict',
  'formalPass', 'overallPass', 'accepted', 'approvals', 'windowId',
]);

// ---------------------------------------------------------------------------
// Safe helpers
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
  return 'object';
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string' && error.message.length > 0) return error.message.slice(0, 300);
  } catch {
    // fall through
  }
  try {
    return String(error).slice(0, 300);
  } catch {
    return '[unprintable error]';
  }
}

function readOwn(obj, key) {
  try {
    if (!hasOwn(obj, key)) return { present: false, value: undefined };
    return { present: true, value: obj[key] };
  } catch (error) {
    return { present: true, unreadable: true, error: safeErrorMessage(error) };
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

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function readIntAliases(input, keys) {
  const present = [];
  for (const key of keys) {
    const field = readOwn(input, key);
    if (!field.present) continue;
    if (field.unreadable) {
      return { present: true, invalid: true, code: 'unreadable-field', message: `${key} 无法读取：${field.error}`, key };
    }
    present.push({ key, value: field.value });
  }
  if (present.length === 0) return { present: false };
  for (const entry of present) {
    if (!isNonNegInt(entry.value)) {
      return {
        present: true,
        invalid: true,
        code: 'invalid-type',
        message: `${entry.key} 必须为非负整数（收到 ${describe(entry.value)}）`,
        key: entry.key,
      };
    }
  }
  const first = present[0].value;
  for (const entry of present.slice(1)) {
    if (entry.value !== first) {
      return {
        present: true,
        invalid: true,
        code: 'conflicting-aliases',
        message: `${present.map((p) => p.key).join(' 与 ')} 不一致（${present.map((p) => `${p.key}=${p.value}`).join(', ')}）`,
        key: present[0].key,
      };
    }
  }
  return { present: true, value: first, keys: present.map((p) => p.key) };
}

function readBoolAliases(input, keys) {
  const present = [];
  for (const key of keys) {
    const field = readOwn(input, key);
    if (!field.present) continue;
    if (field.unreadable) {
      return { present: true, invalid: true, code: 'unreadable-field', message: `${key} 无法读取：${field.error}`, key };
    }
    if (typeof field.value !== 'boolean') {
      return { present: true, invalid: true, code: 'invalid-type', message: `${key} 必须为布尔值（收到 ${describe(field.value)}）`, key };
    }
    present.push({ key, value: field.value });
  }
  if (present.length === 0) return { present: false };
  const first = present[0].value;
  for (const entry of present.slice(1)) {
    if (entry.value !== first) {
      return {
        present: true,
        invalid: true,
        code: 'conflicting-aliases',
        message: `${present.map((p) => p.key).join(' 与 ')} 不一致（${present.map((p) => `${p.key}=${p.value}`).join(', ')}）`,
        key: present[0].key,
      };
    }
  }
  return { present: true, value: first, keys: present.map((p) => p.key) };
}

function flattenLoadValues(raw, out, depth = 0) {
  if (depth > 8) return false;
  if (raw === undefined) return true;
  if (typeof raw === 'number') {
    out.push(raw);
    return true;
  }
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      if (!hasOwn(raw, i)) return false;
      let item;
      try {
        item = raw[i];
      } catch {
        return false;
      }
      if (!flattenLoadValues(item, out, depth + 1)) return false;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Aggregator
// ---------------------------------------------------------------------------

function emptyEnvelope(errors, warnings) {
  return deepFreeze({
    schemaVersion: M2_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION,
    kind: M2_FORMAL_WINDOW_OUTCOME_KIND,
    tool: M2_FORMAL_WINDOW_OUTCOME_TOOL,
    ok: errors.length === 0,
    complete: false,
    windowOutcome: {},
    present: [],
    missing: [...M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS],
    invalid: [],
    errors,
    warnings,
  });
}

/**
 * Aggregate raw in-window facts into the M2 windowOutcome contract.
 * Missing/malformed fields are omitted (never fabricated). Never throws.
 *
 * @param {object} input raw facts
 * @returns {object} deeply frozen envelope
 */
export function aggregateM2FormalWindowOutcome(input = {}) {
  const errors = [];
  const warnings = [];
  const invalid = [];
  const present = [];
  const outcome = {};
  const err = (path, code, message) => {
    errors.push({ path, code, message });
    invalid.push({ field: path, code, message });
  };

  if (!isPlainObject(input)) {
    errors.push({ path: '$', code: 'invalid-input', message: `windowOutcome 输入必须为普通对象（收到 ${describe(input)}）` });
    return emptyEnvelope(errors, warnings);
  }

  let inputKeys = [];
  try {
    inputKeys = Object.keys(input);
  } catch (error) {
    errors.push({ path: '$', code: 'unreadable-field', message: `输入键无法枚举：${safeErrorMessage(error)}` });
    return emptyEnvelope(errors, warnings);
  }
  for (const key of inputKeys) {
    if (FORBIDDEN_INPUT_KEYS.includes(key)) {
      err(key, 'forbidden-key', `${key} 被拒绝：windowOutcome 聚合器不接受阈值/窗口声明/裁决字段`);
    } else if (!ALLOWED_INPUT_KEYS.includes(key)) {
      err(key, 'unexpected-field', `未知字段 ${key}（只接受 ${ALLOWED_INPUT_KEYS.join(', ')}）`);
    }
  }

  // --- exit code (never derived from ok/formalPass booleans) ---
  const exit = readIntAliases(input, ['exitCode', 'scriptExitCode']);
  if (exit.present) {
    if (exit.invalid) err(exit.key, exit.code, exit.message);
    else {
      outcome.exitCode = exit.value;
      present.push('scriptExitCode');
    }
  }

  // --- page errors (explicit count or array length; aliases must agree) ---
  let pageErrorsTotal = null;
  let pageErrorsBad = false;
  const pageTotalField = readOwn(input, 'pageErrorsTotal');
  const pageArrayField = readOwn(input, 'pageErrors');
  if (pageTotalField.present) {
    if (pageTotalField.unreadable) {
      err('pageErrorsTotal', 'unreadable-field', `pageErrorsTotal 无法读取：${pageTotalField.error}`);
      pageErrorsBad = true;
    } else if (!isNonNegInt(pageTotalField.value)) {
      err('pageErrorsTotal', 'invalid-type', `pageErrorsTotal 必须为非负整数（收到 ${describe(pageTotalField.value)}）`);
      pageErrorsBad = true;
    } else {
      pageErrorsTotal = pageTotalField.value;
    }
  }
  if (pageArrayField.present) {
    let arrayCount = null;
    if (pageArrayField.unreadable) {
      err('pageErrors', 'unreadable-field', `pageErrors 无法读取：${pageArrayField.error}`);
      pageErrorsBad = true;
    } else if (Array.isArray(pageArrayField.value)) {
      arrayCount = pageArrayField.value.length;
    } else if (isNonNegInt(pageArrayField.value)) {
      arrayCount = pageArrayField.value;
    } else {
      err('pageErrors', 'invalid-type', `pageErrors 必须为非负整数或数组（收到 ${describe(pageArrayField.value)}）`);
      pageErrorsBad = true;
    }
    if (arrayCount !== null) {
      if (pageErrorsTotal !== null && pageErrorsTotal !== arrayCount) {
        err('pageErrorsTotal', 'conflicting-aliases', `pageErrorsTotal=${pageErrorsTotal} 与 pageErrors 计数 ${arrayCount} 不一致`);
        pageErrorsBad = true;
      } else if (pageErrorsTotal === null) {
        pageErrorsTotal = arrayCount;
      }
    }
  }
  if (!pageErrorsBad && pageErrorsTotal !== null) {
    outcome.pageErrorsTotal = pageErrorsTotal;
    present.push('pageErrorsTotal');
  }

  // --- context tracking ---
  const ctxEnd = readIntAliases(input, ['contextsOpenAtEnd', 'openContextsAtEnd']);
  if (ctxEnd.present) {
    if (ctxEnd.invalid) err(ctxEnd.key, ctxEnd.code, ctxEnd.message);
    else {
      outcome.contextsOpenAtEnd = ctxEnd.value;
      present.push('contextsOpenAtEnd');
    }
  }
  const ctxAfter = readIntAliases(input, ['openContextsAfterClose']);
  if (ctxAfter.present) {
    if (ctxAfter.invalid) err(ctxAfter.key, ctxAfter.code, ctxAfter.message);
    else {
      outcome.openContextsAfterClose = ctxAfter.value;
      present.push('openContextsAfterClose');
    }
  }
  const leak = readIntAliases(input, ['contextLeakMax']);
  if (leak.present) {
    if (leak.invalid) err(leak.key, leak.code, leak.message);
    else {
      outcome.contextLeakMax = leak.value;
      present.push('contextLeakMax');
    }
  } else if (hasOwn(outcome, 'contextsOpenAtEnd') && hasOwn(outcome, 'openContextsAfterClose')) {
    // Mirrors M378's own derivation when both end counts are reported.
    outcome.contextLeakMax = Math.max(outcome.contextsOpenAtEnd, outcome.openContextsAfterClose);
    present.push('contextLeakMax');
  }
  const ctxValid = readBoolAliases(input, ['contextTrackingValid']);
  if (ctxValid.present) {
    if (ctxValid.invalid) err(ctxValid.key, ctxValid.code, ctxValid.message);
    else {
      outcome.contextTrackingValid = ctxValid.value;
      present.push('contextTrackingValid');
    }
  }

  // --- functional pass ---
  const functional = readBoolAliases(input, ['functionalPass', 'functionalOk']);
  if (functional.present) {
    if (functional.invalid) err(functional.key, functional.code, functional.message);
    else {
      outcome.functionalPass = functional.value;
      present.push('functionalPass');
    }
  }

  // --- sampleCounts (four canonical blocks only) ---
  const blockCounts = {};
  const explicitCountsField = readOwn(input, 'sampleCounts');
  if (explicitCountsField.present) {
    if (explicitCountsField.unreadable || !isPlainObject(explicitCountsField.value)) {
      err('sampleCounts', 'invalid-type', `sampleCounts 必须为普通对象（收到 ${describe(explicitCountsField.value)}）`);
    } else {
      let rawKeys = [];
      try {
        rawKeys = Object.keys(explicitCountsField.value);
      } catch (error) {
        err('sampleCounts', 'unreadable-field', `sampleCounts 键无法枚举：${safeErrorMessage(error)}`);
      }
      for (const key of rawKeys) {
        if (!M2_FORMAL_SAMPLE_COUNT_BLOCKS.includes(key)) {
          err(`sampleCounts.${key}`, 'unexpected-field', `sampleCounts 只接受四块 ${M2_FORMAL_SAMPLE_COUNT_BLOCKS.join(', ')}（收到 ${key}）`);
          continue;
        }
        const field = readOwn(explicitCountsField.value, key);
        if (field.unreadable) {
          err(`sampleCounts.${key}`, 'unreadable-field', `sampleCounts.${key} 无法读取：${field.error}`);
        } else if (!isNonNegInt(field.value)) {
          err(`sampleCounts.${key}`, 'invalid-type', `sampleCounts.${key} 必须为非负整数（收到 ${describe(field.value)}）`);
        } else {
          blockCounts[key] = { value: field.value, source: 'sampleCounts' };
        }
      }
    }
  }
  const sampleBlocksField = readOwn(input, 'sampleBlocks');
  if (sampleBlocksField.present) {
    if (sampleBlocksField.unreadable || !isPlainObject(sampleBlocksField.value)) {
      err('sampleBlocks', 'invalid-type', `sampleBlocks 必须为普通对象（收到 ${describe(sampleBlocksField.value)}）`);
    } else {
      let rawKeys = [];
      try {
        rawKeys = Object.keys(sampleBlocksField.value);
      } catch (error) {
        err('sampleBlocks', 'unreadable-field', `sampleBlocks 键无法枚举：${safeErrorMessage(error)}`);
      }
      for (const key of rawKeys) {
        if (!M2_FORMAL_SAMPLE_COUNT_BLOCKS.includes(key)) {
          err(`sampleBlocks.${key}`, 'unexpected-field', `sampleBlocks 只接受四块 ${M2_FORMAL_SAMPLE_COUNT_BLOCKS.join(', ')}（收到 ${key}）`);
          continue;
        }
        const field = readOwn(sampleBlocksField.value, key);
        if (field.unreadable) {
          err(`sampleBlocks.${key}`, 'unreadable-field', `sampleBlocks.${key} 无法读取：${field.error}`);
          continue;
        }
        if (!Array.isArray(field.value)) {
          err(`sampleBlocks.${key}`, 'invalid-type', `sampleBlocks.${key} 必须为样本数组（收到 ${describe(field.value)}）`);
          continue;
        }
        const length = field.value.length;
        if (!isNonNegInt(length)) {
          err(`sampleBlocks.${key}`, 'invalid-type', `sampleBlocks.${key} 数组长度非法`);
          continue;
        }
        const existing = blockCounts[key];
        if (existing && existing.value !== length) {
          err(`sampleCounts.${key}`, 'conflicting-aliases', `sampleCounts.${key}=${existing.value} 与 sampleBlocks.${key}.length=${length} 不一致`);
          delete blockCounts[key];
          continue;
        }
        if (!existing) blockCounts[key] = { value: length, source: 'sampleBlocks' };
      }
    }
  }
  const sampleCounts = {};
  for (const block of M2_FORMAL_SAMPLE_COUNT_BLOCKS) {
    if (hasOwn(blockCounts, block)) {
      sampleCounts[block] = blockCounts[block].value;
      present.push(`sampleCounts.${block}`);
    }
  }
  if (Object.keys(sampleCounts).length > 0) {
    outcome.sampleCounts = sampleCounts;
  }

  // --- load samples ---
  const loadKeys = ['loadSamples', 'hostLoadSamples', 'loadSample'];
  const loadPresentKeys = [];
  for (const key of loadKeys) {
    const field = readOwn(input, key);
    if (!field.present) continue;
    loadPresentKeys.push(key);
    if (field.unreadable) err(key, 'unreadable-field', `${key} 无法读取：${field.error}`);
  }
  if (loadPresentKeys.length > 0) {
    const collected = [];
    let loadOk = !invalid.some((entry) => loadKeys.includes(entry.field));
    for (const key of loadPresentKeys) {
      const field = readOwn(input, key);
      const before = collected.length;
      const raw = field.value;
      const ok = flattenLoadValues(raw, collected);
      if (!ok) {
        err(key, 'invalid-type', `${key} 必须为数值或数值数组（收到 ${describe(raw)}）`);
        loadOk = false;
        continue;
      }
      const added = collected.slice(before);
      for (const sample of added) {
        if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0 || sample > 100) {
          err(key, 'invalid-value', `${key} 含非法负载样本 ${describe(sample)}（必须为 0-100 的有限数值）`);
          loadOk = false;
          break;
        }
      }
    }
    if (loadOk) {
      outcome.loadSamples = collected.slice();
      present.push('loadSamples');
    }
  }

  // --- browser root pid ---
  let rootPid = null;
  let rootPidBad = false;
  for (const key of ['browserRootPid', 'rootPid']) {
    const field = readOwn(input, key);
    if (!field.present) continue;
    if (field.unreadable) {
      err(key, 'unreadable-field', `${key} 无法读取：${field.error}`);
      rootPidBad = true;
      continue;
    }
    if (typeof field.value !== 'number' || !Number.isFinite(field.value) || !Number.isInteger(field.value) || field.value <= 0) {
      err(key, 'invalid-type', `${key} 必须为正整数（收到 ${describe(field.value)}）`);
      rootPidBad = true;
      continue;
    }
    if (rootPid !== null && rootPid !== field.value) {
      err(key, 'conflicting-aliases', `browserRootPid 与 rootPid 不一致（${rootPid} vs ${field.value}）`);
      rootPidBad = true;
      continue;
    }
    rootPid = field.value;
  }
  if (!rootPidBad && rootPid !== null) {
    outcome.browserRootPid = rootPid;
    present.push('browserRootPid');
  }

  // --- fatalError (passthrough for fail-closed diagnostics) ---
  if (hasOwn(input, 'fatalError')) {
    const field = readOwn(input, 'fatalError');
    if (field.unreadable || typeof field.value !== 'string' || field.value.length === 0) {
      err('fatalError', 'invalid-type', 'fatalError 必须为非空字符串');
    } else {
      outcome.fatalError = field.value;
      present.push('fatalError');
    }
  }

  const missing = M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS.filter((field) => !present.includes(field));

  return deepFreeze({
    schemaVersion: M2_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION,
    kind: M2_FORMAL_WINDOW_OUTCOME_KIND,
    tool: M2_FORMAL_WINDOW_OUTCOME_TOOL,
    ok: errors.length === 0,
    complete: missing.length === 0 && errors.length === 0,
    windowOutcome: outcome,
    present,
    missing,
    invalid,
    errors,
    warnings,
  });
}

/**
 * Convenience wrapper returning only the validated windowOutcome plain object.
 * Missing fields stay absent so M387/M378 keep them null/false and fail closed.
 */
export function buildM2FormalWindowOutcome(input = {}) {
  return aggregateM2FormalWindowOutcome(input).windowOutcome;
}

/**
 * Split a validated windowOutcome into the exact caller-supplied option subset
 * M387 accepts (windowTelemetry / sampleCounts). Only present fields are
 * emitted; a missing telemetry/sampleCounts block stays absent (fail-closed).
 * Never throws on hostile input: unreadable fields are simply omitted.
 *
 * @param {object} windowOutcome canonical or raw windowOutcome object
 * @returns {{ windowTelemetry?: object, sampleCounts?: object }}
 */
export function toM2FormalRunnerOutcomeOptions(windowOutcome) {
  const out = {};
  if (!isPlainObject(windowOutcome)) return out;

  const telemetry = {};
  for (const key of M2_FORMAL_WINDOW_OUTCOME_TELEMETRY_KEYS) {
    const field = readOwn(windowOutcome, key);
    if (!field.present || field.unreadable || field.value === undefined) continue;
    if (key === 'loadSamples') {
      const collected = [];
      if (!flattenLoadValues(field.value, collected)) continue;
      if (collected.some((sample) => typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0 || sample > 100)) continue;
      telemetry.loadSamples = collected.slice();
    } else if (key === 'contextTrackingValid') {
      if (typeof field.value !== 'boolean') continue;
      telemetry.contextTrackingValid = field.value;
    } else if (isNonNegInt(field.value)) {
      telemetry[key] = field.value;
    }
  }
  if (Object.keys(telemetry).length > 0) out.windowTelemetry = telemetry;

  const countsField = readOwn(windowOutcome, 'sampleCounts');
  if (countsField.present && !countsField.unreadable && isPlainObject(countsField.value)) {
    const counts = {};
    for (const block of M2_FORMAL_SAMPLE_COUNT_BLOCKS) {
      const field = readOwn(countsField.value, block);
      if (field.present && !field.unreadable && isNonNegInt(field.value)) counts[block] = field.value;
    }
    if (Object.keys(counts).length > 0) out.sampleCounts = counts;
  }
  return out;
}

export const M2_FORMAL_WINDOW_OUTCOME = Object.freeze({
  schemaVersion: M2_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION,
  kind: M2_FORMAL_WINDOW_OUTCOME_KIND,
  tool: M2_FORMAL_WINDOW_OUTCOME_TOOL,
  sampleCountBlocks: M2_FORMAL_SAMPLE_COUNT_BLOCKS,
  telemetryKeys: M2_FORMAL_WINDOW_OUTCOME_TELEMETRY_KEYS,
  requiredFields: M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS,
  allowedInputKeys: ALLOWED_INPUT_KEYS,
  forbiddenInputKeys: FORBIDDEN_INPUT_KEYS,
});
