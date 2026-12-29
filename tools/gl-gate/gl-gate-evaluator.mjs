// M101 GL hard-gate evaluator (docs/06 §2.3, §5.3–§5.4, R1 fail-closed hardening).
// Pure JS, zero node:* imports, zero DOM access: safe to import from Node or execute inside a browser page.

export const GL_GATE_THRESHOLDS = Object.freeze({
  battleNoBackdrop: 40,
  battleTwoLiveBackdrop: 120,
  deckScrollPrebaked: 45,
  deckScrollLive: 100,
});

// Deep-frozen: freezing only the outer object would leave each alias array
// mutable, letting in-process code invent a new scenario alias at runtime
// (e.g. pushing 'evil-alias' and having the evaluator accept it as valid).
function freezeAliasTable(table) {
  const frozen = {};
  for (const [canonical, aliases] of Object.entries(table)) {
    frozen[canonical] = Object.freeze(aliases.slice());
  }
  return Object.freeze(frozen);
}

export const GL_GATE_SCENARIO_ALIASES = freezeAliasTable({
  battleNoBackdrop: ['battleNoBackdrop', 'battle-no-backdrop', 'glDrawBattleNoBackdrop', 'battle', 'noBackdropBattle'],
  battleTwoLiveBackdrop: [
    'battleTwoLiveBackdrop',
    'battleTwoBackdrops',
    'battle-two-live-backdrop',
    'battle-two-backdrops',
    'battle-2-backdrops',
    'twoBackdrops',
  ],
  deckScrollPrebaked: [
    'deckScrollPrebaked',
    'scrollPrebakedBackdrop',
    'deckScrollPrebakedBackdrop',
    'deck-scroll-prebaked',
    'scroll-prebaked-backdrop',
  ],
  deckScrollLive: [
    'deckScrollLive',
    'scrollLiveBackdrop',
    'deckScrollLiveBackdrop',
    'deck-scroll-live',
    'scroll-live-backdrop',
  ],
});

// Every field below must be present as a non-negative integer on every frame record (uiPassDepth must === 0).
export const REQUIRED_COUNTER_FIELDS = Object.freeze([
  'glDrawCallsUi',
  'glDrawCallsDirect',
  'glDrawCallsBuildRun',
  'otherUiBucket',
  'irGlDrawCallsBatch',
  'irGlDrawCallsSlot',
  'irGlDrawCallsBackdrop',
  'irGlDrawCallsText',
  'otherIrPass',
  'irGlDrawCallsUi',
  'otherDrawCalls',
  'allGlDrawCalls',
  'fboBindCalls',
  'fboSwitches',
  'redundantFboBinds',
  'programSwitches',
  'useProgramCalls',
  'uniformCalls',
  'instancesDrawnTotal',
  'instanceDrawCalls',
  'nonInstancedDrawCallsUi',
  'uiPassDepth',
]);

const OPTIONAL_NONNEG_INT_FIELDS = Object.freeze([
  'invalidTargetFboBinds',
  'validFboBindCalls',
  'fboBindCallsFramebuffer',
  'fboBindCallsDrawFramebuffer',
  'fboBindCallsReadFramebuffer',
  'fboSwitchesFramebuffer',
  'fboSwitchesDrawFramebuffer',
  'fboSwitchesReadFramebuffer',
  'uiInstancesDrawnTotal',
  'zeroInstanceDrawCallsUi',
  'instancedDrawCallsTotal',
  'instanceBufferUploads',
  'texUploadCalls',
  'texUploadPixels',
  'resolveBlitCalls',
  'readPixelsCalls',
  'passUnderflowCount',
  'fboStateQueryCalls',
  'programStateQueryCalls',
  'vaoStateQueryCalls',
  'glErrorCalls',
  'resourceCreates',
  'resourceDeletes',
  'resourceLive',
]);

// Final-form invariant counter fields (M72): all eight must be present as non-negative integers
// on every invariant frame (glErrorLastCode is the only signed field; see glErrorLastCode check).
export const FINAL_FORM_INVARIANT_COUNTER_FIELDS = Object.freeze([
  'fboStateQueryCalls',
  'programStateQueryCalls',
  'vaoStateQueryCalls',
  'glErrorCalls',
  'glErrorLastCode',
  'resourceCreates',
  'resourceDeletes',
  'resourceLive',
]);

export const FINAL_FORM_INVARIANT_CHECK_IDS = Object.freeze([
  'state-draw-identities',
  'steady-state-no-queries',
  'steady-state-no-resource-churn',
  'gl-errors-clean',
  'resource-lifetime-balanced',
  'wrapper-self-check',
]);

export const FINAL_FORM_INVARIANT_SCHEMA = 'gl-gate-final-form-invariants/2';

const ALL_SCENARIO_KEY_OR_ALIAS_SET = (() => {
  const s = new Set();
  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    s.add(canonical);
    for (const a of aliases) s.add(a);
  }
  return s;
})();

function hasAnyScenarioKeyOrAlias(obj) {
  if (!isPlainObject(obj)) return false;
  for (const k of Object.keys(obj)) {
    if (ALL_SCENARIO_KEY_OR_ALIAS_SET.has(k)) return true;
  }
  return false;
}

const WINDOW_FLAG_KEYS = Object.freeze(['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced', 'wrapperLosslessPass']);
const FIXED_STAT_RULE = 'mean-and-median';
const DEFAULT_MIN_UI_FRAMES = 1;

export const SCENARIO_LABELS = Object.freeze({
  battleNoBackdrop: '对战无实时 backdrop（M1 GL draw ≤40）',
  battleTwoLiveBackdrop: '对战保留 2 个实时 backdrop（M1 GL draw ≤120）',
  deckScrollPrebaked: '卡组滚动预烘 backdrop（M1 GL draw ≤45）',
  deckScrollLive: '卡组滚动实时 backdrop（M1 GL draw ≤100）',
});

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function dedupe(arr) {
  return Array.from(new Set(arr.filter((x) => typeof x === 'string' && x.length > 0)));
}

function median(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return null;
  const mid = n >> 1;
  return (n & 1) === 1 ? sortedValues[mid] : (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

function summarizeNumbers(values) {
  if (!values.length) return { count: 0, mean: null, median: null, max: null, sum: 0 };
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    count: values.length,
    mean: sum / values.length,
    median: median(sorted),
    max: sorted[sorted.length - 1],
    sum,
  };
}

function resolveScenarioKey(raw) {
  if (typeof raw !== 'string') return null;
  if (hasOwn(GL_GATE_THRESHOLDS, raw)) return raw;
  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    if (aliases.includes(raw)) return canonical;
  }
  return null;
}

function isKnownScenarioAlias(key) {
  return resolveScenarioKey(key) !== null;
}

function tryParseJson(value, errorCollector, label) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    errorCollector.push('json-parse-failed:' + label);
    return undefined;
  }
}

// Validate pageErrors fields from any container. Returns list of reason strings (empty = OK).
function checkPageErrorsFields(container, sourceLabel) {
  if (!isPlainObject(container)) return [];
  const out = [];
  if (hasOwn(container, 'pageErrorsTotal') && container.pageErrorsTotal !== undefined) {
    const v = container.pageErrorsTotal;
    if (typeof v !== 'number' || !Number.isFinite(v) || v > 0) {
      out.push('page-errors-nonzero:' + sourceLabel);
    } else if (v < 0) {
      out.push('page-errors-invalid:' + sourceLabel);
    }
  }
  if (hasOwn(container, 'pageerrorCount') && container.pageerrorCount !== undefined) {
    const v = container.pageerrorCount;
    if (typeof v !== 'number' || !Number.isFinite(v) || v > 0) {
      out.push('page-errors-nonzero:' + sourceLabel);
    } else if (v < 0) {
      out.push('page-errors-invalid:' + sourceLabel);
    }
  }
  if (hasOwn(container, 'pageErrors') && container.pageErrors !== undefined && container.pageErrors !== null) {
    const v = container.pageErrors;
    if (Array.isArray(v)) {
      if (v.length > 0) out.push('page-errors-nonzero:' + sourceLabel);
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v) || v !== 0) out.push('page-errors-nonzero:' + sourceLabel);
    } else {
      // Any unexpected non-empty non-array shape (strings/objects) for pageErrors is not an explicit 0.
      out.push('page-errors-invalid:' + sourceLabel);
    }
  }
  return out;
}

function createMetadataContext() {
  const flagValues = {};
  for (const k of WINDOW_FLAG_KEYS) flagValues[k] = [];
  return {
    flagValues,
    reasonCodes: [],
    visited: new WeakSet(),
    maxDepth: 10,
  };
}

// Single unified recursive metadata scanner used for EVERY metadata-bearing position in the input:
// - options and its nested window/windowInfo
// - top-level envelope and envelope.records (parsed object or JSON string)
// - scenario map containers themselves (window/windowInfo/pageErrors fields on a scenario map)
// - scenario-level { records, ... } envelopes (and their .records plain-object metadata if any)
// - every raw frame record (outer object, nested window/windowInfo, nested gl object)
//
// Guarantees:
// 1. Window flags: explicit `false` or non-boolean (e.g. 'yes', 0, 1) recorded in flagValues & reasonCodes;
//    explicit `true` recorded only as a true source (normal positive sources never conflict with each other).
//    Cross-source conflicts are detected during finalizeMetadataContext from the union of all sources, so an
//    outer `true` can NEVER overwrite an inner `false` (including inside `gl` or `window`/`windowInfo`).
// 2. pageErrors/pageErrorsTotal/pageerrorCount: non-empty arrays, non-zero numbers, or invalid shapes produce
//    reasons on that exact container and are NEVER overwritten by another container's `pageErrors: 0`.
//    Explicit `pageErrors: 0` and `pageErrors: []` are accepted as clean.
// 3. `window`/`windowInfo` explicitly present (non-null/undefined) but NOT a plain object => window-container-invalid.
// 4. Any object carrying BOTH `records` and any scenario key/alias => `ambiguous-input-shape` (and with label).
// 5. Cyclic objects / excessive nesting guarded by WeakSet and depth bound.
function collectMetadataFromContainer(container, label, ctx, depth = 0) {
  if (container === null || container === undefined) return;

  if (typeof container === 'string') {
    // Only recurse into JSON strings that represent objects (records fields or envelopes);
    // broken JSON frames are reported by frame/scenario validators, not duplicated here as metadata errors.
    try {
      const parsed = JSON.parse(container);
      if (isPlainObject(parsed)) {
        collectMetadataFromContainer(parsed, label, ctx, depth);
      }
    } catch { /* non-JSON or primitive string; handled by structural validators */ }
    return;
  }

  if (!isPlainObject(container)) return;
  if (ctx.visited.has(container)) return;
  ctx.visited.add(container);

  if (depth > ctx.maxDepth) {
    ctx.reasonCodes.push('metadata-depth-exceeded:' + label);
    return;
  }

  // a) Direct window flags and pageErrors on this plain object.
  for (const k of WINDOW_FLAG_KEYS) {
    if (hasOwn(container, k) && container[k] !== undefined) {
      ctx.flagValues[k].push({ value: container[k], label });
    }
  }

  const peReasons = checkPageErrorsFields(container, label);
  for (const r of peReasons) {
    ctx.reasonCodes.push(r);
    if (r.startsWith('page-errors-nonzero')) ctx.reasonCodes.push('page-errors-nonzero');
    if (r.startsWith('page-errors-invalid')) ctx.reasonCodes.push('page-errors-nonzero');
  }

  // b) Nested window / windowInfo containers.
  for (const subKey of ['window', 'windowInfo']) {
    if (hasOwn(container, subKey) && container[subKey] !== undefined && container[subKey] !== null) {
      const subVal = container[subKey];
      if (!isPlainObject(subVal)) {
        ctx.reasonCodes.push('window-container-invalid:' + label + '.' + subKey);
      } else {
        collectMetadataFromContainer(subVal, label + '.' + subKey, ctx, depth + 1);
      }
    }
  }

  // c) Embedded `records` metadata + ambiguous-input-shape (records + scenario keys on the same object).
  if (hasOwn(container, 'records') && container.records !== undefined && container.records !== null) {
    if (hasAnyScenarioKeyOrAlias(container)) {
      ctx.reasonCodes.push('ambiguous-input-shape');
      ctx.reasonCodes.push('ambiguous-input-shape:' + label);
    }
    const recVal = container.records;
    if (isPlainObject(recVal)) {
      // Inner records container is itself a map / envelope object: recurse to inspect its window/pageErrors metadata.
      collectMetadataFromContainer(recVal, label + '.records', ctx, depth + 1);
    } else if (typeof recVal === 'string') {
      collectMetadataFromContainer(recVal, label + '.records', ctx, depth + 1);
    }
  }

  // d) Frame nested `gl` object metadata: scanned independently of outer fields so outer `true` / `pageErrors: 0`
  //    never washes out inner `gl.windowValid: false` or `gl.pageErrors: ['boom']`.
  if (hasOwn(container, 'gl') && isPlainObject(container.gl)) {
    collectMetadataFromContainer(container.gl, label + '.gl', ctx, depth + 1);
  }
}

function finalizeMetadataContext(ctx) {
  const reasonCodes = dedupe(ctx.reasonCodes.slice());
  const normalizedFlags = {};
  for (const k of WINDOW_FLAG_KEYS) {
    const list = ctx.flagValues[k];
    const hasFalse = list.some((entry) => entry.value === false);
    const hasNonTrue = list.some((entry) => entry.value !== true);
    const hasTrue = list.some((entry) => entry.value === true);
    const conflict = hasTrue && hasFalse;
    const conflictNonBoolean = list.some((entry) => typeof entry.value !== 'boolean');

    normalizedFlags[k] = !(list.length === 0 || !hasTrue || hasFalse || hasNonTrue || conflictNonBoolean);

    if (conflict) reasonCodes.push('window-flag-conflict:' + k);
    if (conflictNonBoolean) {
      reasonCodes.push('window-flag-nonboolean:' + k);
      reasonCodes.push('window-flag-non-boolean:' + k);
    }
    if (hasFalse) {
      reasonCodes.push('window-flag-false:' + k);
    } else if (list.length === 0 || !hasTrue) {
      if (k === 'windowValid') reasonCodes.push('window-valid-not-true');
      else if (k === 'chromeLockHeld') reasonCodes.push('chrome-lock-not-held');
      else if (k === 'uiPassDepthBalanced') reasonCodes.push('window-ui-pass-depth-unbalanced');
      else if (k === 'wrapperLosslessPass') reasonCodes.push('wrapper-lossless-not-pass');
      reasonCodes.push('window-flag-missing:' + k);
    }
    if (k === 'uiPassDepthBalanced' && !normalizedFlags.uiPassDepthBalanced) {
      if (!reasonCodes.includes('ui-pass-depth-not-zero')) reasonCodes.push('ui-pass-depth-not-zero');
    }
  }
  return { flags: normalizedFlags, reasonCodes: dedupe(reasonCodes) };
}

function resolveThresholds(options, reasonCodes, invalidReasonCodes) {
  const opts = isPlainObject(options) ? options : {};
  const custom = isPlainObject(opts.thresholds) ? opts.thresholds : {};
  const effective = {};
  for (const key of Object.keys(GL_GATE_THRESHOLDS)) {
    const def = GL_GATE_THRESHOLDS[key];
    if (!hasOwn(custom, key)) {
      effective[key] = def;
      continue;
    }
    const raw = custom[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      reasonCodes.push('invalid-threshold-override:' + key);
      invalidReasonCodes.push('invalid-threshold-override:' + key);
      effective[key] = def;
    } else if (raw > def) {
      reasonCodes.push('threshold-loosening-attempt:' + key);
      invalidReasonCodes.push('threshold-loosening-attempt:' + key);
      effective[key] = def;
    } else {
      effective[key] = raw;
    }
  }
  return effective;
}

// Normalize a scenario value into { valid, records, reasons }.
// Allowed shapes: non-empty Array of frame objects/JSON strings, or { records: non-empty Array }.
// Invalid values (null, "n/a", {}, broken JSON, empty array, array with broken JSON element) => valid:false.
function normalizeScenarioValue(rawValue, scenarioKey) {
  const label = 'scenario.' + scenarioKey;
  const reasons = [];
  const parsed = tryParseJson(rawValue, reasons, label);
  let arr = null;
  let scenarioEnvelope = null;
  if (parsed === undefined && reasons.length > 0) {
    return { valid: false, records: null, reasons, scenarioEnvelope: null };
  }
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (isPlainObject(parsed) && hasOwn(parsed, 'records')) {
    // Preserve scenario-level envelope object so its window flags / pageErrors / window / windowInfo
    // are inspected by evaluateWindowFlags (never stripped silently).
    scenarioEnvelope = parsed;
    const innerReasons = [];
    const inner = tryParseJson(parsed.records, innerReasons, label + '.records');
    if (innerReasons.length > 0) {
      return { valid: false, records: null, reasons: innerReasons, scenarioEnvelope };
    }
    if (Array.isArray(inner)) arr = inner;
    else reasons.push('scenario-records-not-array:' + scenarioKey);
  } else {
    reasons.push('scenario-value-invalid:' + scenarioKey);
  }

  if (!arr) {
    if (!reasons.length) reasons.push('scenario-value-invalid:' + scenarioKey);
    return { valid: false, records: null, reasons, scenarioEnvelope };
  }
  if (arr.length === 0) {
    reasons.push('empty-records');
    return { valid: false, records: null, reasons, scenarioEnvelope };
  }

  // Each element must be a plain object or a JSON string that parses to a plain object.
  for (let i = 0; i < arr.length; i += 1) {
    const el = arr[i];
    if (isPlainObject(el)) continue;
    if (typeof el === 'string') {
      const subReasons = [];
      const sub = tryParseJson(el, subReasons, label + '[' + i + ']');
      if (subReasons.length > 0) {
        reasons.push('json-parse-failed:scenario-frame@' + i);
        continue;
      }
      if (!isPlainObject(sub)) {
        reasons.push('scenario-frame-not-object@' + i);
      }
      continue;
    }
    reasons.push('scenario-frame-not-object@' + i);
  }

  if (reasons.length > 0) {
    return { valid: false, records: null, reasons: dedupe(reasons), scenarioEnvelope };
  }
  return { valid: true, records: arr, reasons: [], scenarioEnvelope };
}

function extractScenarioMap(obj) {
  const scenarios = {};
  const scenarioErrors = {};
  const presentKeys = new Set();
  const scenarioEnvelopeSources = [];
  let foundAnyScenarioKey = false;

  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    const matchedAliases = aliases.filter((a) => hasOwn(obj, a) && a !== canonical ? hasOwn(obj, a) : hasOwn(obj, a));
    // Deduplicate alias list matching (canonical is in aliases in our table, so filter unique).
    const uniqueAliases = Array.from(new Set(matchedAliases.filter((a) => hasOwn(obj, a))));
    if (uniqueAliases.length === 0) continue;
    foundAnyScenarioKey = true;
    for (const a of uniqueAliases) presentKeys.add(a);

    if (uniqueAliases.length > 1) {
      // Rule: same canonical scenario MUST appear at most once across all aliases.
      const conflictReason = 'duplicate-scenario-alias-conflict:' + canonical;
      scenarios[canonical] = { valid: false, records: null, reasons: [conflictReason] };
      scenarioErrors[canonical] = [conflictReason];
      continue;
    }

    const onlyAlias = uniqueAliases[0];
    const norm = normalizeScenarioValue(obj[onlyAlias], canonical);
    scenarios[canonical] = norm;
    if (norm.scenarioEnvelope) {
      scenarioEnvelopeSources.push({ container: norm.scenarioEnvelope, label: 'scenario-envelope.' + canonical, scenarioKey: canonical });
    }
    if (!norm.valid) scenarioErrors[canonical] = norm.reasons.slice();
  }

  // Also flag any own key that looks like a scenario-ish unknown string? No, only declared scenario keys/aliases
  // are mapped to scenarios. However if NO scenario key matched and obj is not a frame, flag unknown-scenario-key
  // when non-empty object has non-metadata keys to avoid silent `{}` pass.
  const metadataKeys = new Set(['records', ...WINDOW_FLAG_KEYS, 'windowInfo', 'window', 'pageErrors', 'pageErrorsTotal', 'pageerrorCount', 'scenario', 'thresholds', 'statRule', 'requireAllScenarios']);
  const unknownNonMetaKeys = Object.keys(obj).filter((k) => !metadataKeys.has(k) && !presentKeys.has(k) && !isKnownScenarioAlias(k) && k !== 'gl');

  return { scenarios, scenarioErrors, scenarioEnvelopeSources, presentKeys, foundAnyScenarioKey, unknownNonMetaKeys };
}

function snapshotFrameObject(obj) {
  // Materialize every own enumerable value exactly once, so every later
  // consumer (field validation, identities, statistics) sees the SAME values.
  // Without this materialization, a hostile accessor property (getter) on a
  // flat frame could return consistent over-limit counters during validation
  // and under-limit values during statistics, crossing the gate with forged data.
  const out = {};
  for (const k of Object.keys(obj)) {
    out[k] = obj[k];
  }
  return out;
}

// Normalize a single frame (supporting flat record or { gl: { ...counters }, ...top } without default overrides).
function normalizeFrameRecord(raw) {
  const reasons = [];
  const parsed = tryParseJson(raw, reasons, 'frame');
  if (!isPlainObject(parsed)) {
    if (reasons.length === 0) reasons.push('record-not-object');
    return { ok: false, record: null, reasons: dedupe(reasons) };
  }

  let rec = snapshotFrameObject(parsed);
  if (hasOwn(rec, 'gl')) {
    if (!isPlainObject(rec.gl)) {
      reasons.push('frame-gl-field-not-object');
      return { ok: false, record: null, reasons: dedupe(reasons) };
    }
    const outer = rec;
    const inner = snapshotFrameObject(outer.gl);
    rec = { ...inner };
    for (const k of Object.keys(outer)) {
      if (k === 'gl') continue;
      // Only explicit non-undefined outer fields override inner gl fields (never default 0 for uiPassDepth).
      if (outer[k] !== undefined) rec[k] = outer[k];
    }
  }
  return { ok: true, record: rec, reasons: reasons.length ? dedupe(reasons) : [] };
}

function validateAndCheckFrame(rawRec) {
  // Single materialization point: validation, identities and the returned
  // record all observe identical values even for hostile accessor frames.
  const rec = snapshotFrameObject(rawRec);
  const reasons = [];
  let structuralInvalid = false;
  let windowFlagInvalid = false;

  // 1. Required non-negative integer fields (including uiPassDepth, instanceDrawCalls, nonInstancedDrawCallsUi).
  for (const field of REQUIRED_COUNTER_FIELDS) {
    if (!hasOwn(rec, field) || rec[field] === undefined || rec[field] === null) {
      reasons.push('missing-field:' + field);
      structuralInvalid = true;
    } else if (!isNonNegativeInt(rec[field])) {
      reasons.push('non-integer-or-negative-field:' + field);
      structuralInvalid = true;
    }
  }
  for (const field of OPTIONAL_NONNEG_INT_FIELDS) {
    if (hasOwn(rec, field) && rec[field] !== undefined && rec[field] !== null && !isNonNegativeInt(rec[field])) {
      reasons.push('non-integer-or-negative-field:' + field);
      structuralInvalid = true;
    }
  }
  // Final-form invariant counters: when present they must be integers; glErrorLastCode may be
  // any integer (0 = clean drain) while the other seven must be non-negative.
  for (const field of FINAL_FORM_INVARIANT_COUNTER_FIELDS) {
    if (hasOwn(rec, field) && rec[field] !== undefined && rec[field] !== null) {
      const value = rec[field];
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        if (!reasons.includes('non-integer-or-negative-field:' + field)) {
          reasons.push('non-integer-or-negative-field:' + field);
        }
        structuralInvalid = true;
      } else if (value < 0 && field !== 'glErrorLastCode') {
        if (!reasons.includes('non-integer-or-negative-field:' + field)) {
          reasons.push('non-integer-or-negative-field:' + field);
        }
        structuralInvalid = true;
      }
    }
  }
  if (hasOwn(rec, 'resourceCreates') && isNonNegativeInt(rec.resourceCreates)
    && hasOwn(rec, 'resourceDeletes') && isNonNegativeInt(rec.resourceDeletes)
    && hasOwn(rec, 'resourceLive') && isNonNegativeInt(rec.resourceLive)
    && rec.resourceLive !== rec.resourceCreates - rec.resourceDeletes) {
    reasons.push('resource-lifetime-partition-mismatch');
  }

  // 2. Frame-level window flags: if explicitly present, must be strictly true.
  for (const k of WINDOW_FLAG_KEYS) {
    if (hasOwn(rec, k) && rec[k] !== undefined && rec[k] !== true) {
      reasons.push('window-flag-false:' + k);
      reasons.push('window-flag-conflict:' + k);
      windowFlagInvalid = true;
    }
  }
  // Frame uiPassDepthBalanced (if present as boolean false) also invalid.
  if (hasOwn(rec, 'uiPassDepthBalanced') && rec.uiPassDepthBalanced === false) {
    reasons.push('ui-pass-depth-not-zero');
    windowFlagInvalid = true;
  }

  // 3. Frame-level pageErrors
  const peReasons = checkPageErrorsFields(rec, 'frame');
  if (peReasons.length > 0) {
    reasons.push(...peReasons.map((r) => r.replace(':frame', '')));
    windowFlagInvalid = true;
  }

  if (structuralInvalid) {
    return { valid: false, structuralInvalid: true, reasons: dedupe(reasons), record: rec };
  }

  // 4. uiPassDepth must be exactly 0.
  if (rec.uiPassDepth !== 0) {
    reasons.push('ui-pass-depth-not-zero');
    windowFlagInvalid = true;
  }
  if (hasOwn(rec, 'passUnderflowCount') && rec.passUnderflowCount !== undefined && rec.passUnderflowCount > 0) {
    reasons.push('pass-underflow-nonzero');
    windowFlagInvalid = true;
  }

  // 5. Draw accounting identities (docs/06 §5.3).
  if (rec.allGlDrawCalls !== rec.glDrawCallsUi + rec.otherDrawCalls) {
    reasons.push('identity-total-draw-mismatch');
  }
  if (rec.glDrawCallsUi !== rec.glDrawCallsDirect + rec.glDrawCallsBuildRun + rec.otherUiBucket) {
    reasons.push('identity-ui-subbuckets-mismatch');
  }
  if (rec.irGlDrawCallsUi !== rec.irGlDrawCallsBatch + rec.irGlDrawCallsSlot
    + rec.irGlDrawCallsBackdrop + rec.irGlDrawCallsText + rec.otherIrPass) {
    reasons.push('identity-ir-subbuckets-mismatch');
  }
  if (rec.irGlDrawCallsUi > rec.glDrawCallsUi) {
    reasons.push('identity-ir-ui-exceeds-total-ui');
  }

  // FBO accounting identities (matched 100% to wrapper output semantics):
  // - wrapper counts every bindFramebuffer call in fboBindCalls; valid targets increment fboSwitches or
  //   redundantFboBinds (mutually exclusive per call); invalid targets increment invalidTargetFboBinds only.
  // - Therefore: fboBindCalls = fboSwitches + redundantFboBinds + invalidTargetFboBinds (equivalently
  //   fboBindCalls - invalidTargetFboBinds = fboSwitches + redundantFboBinds).
  // - When validFboBindCalls is supplied, it must equal fboSwitches + redundantFboBinds and
  //   fboBindCalls - invalidTargetFboBinds.
  // - When target-split fields are supplied, their sum must match the aggregate they decompose:
  //   fboSwitchesFramebuffer + fboSwitchesDrawFramebuffer + fboSwitchesReadFramebuffer === fboSwitches
  //   fboBindCallsFramebuffer + fboBindCallsDrawFramebuffer + fboBindCallsReadFramebuffer === fboBindCalls - invalidTargetFboBinds
  //   (because wrapper increments the three bind-call target fields ONLY on valid targets).
  const hasInvalidTarget = hasOwn(rec, 'invalidTargetFboBinds') && rec.invalidTargetFboBinds !== undefined && rec.invalidTargetFboBinds !== null;
  const invalidTargetBinds = hasInvalidTarget ? rec.invalidTargetFboBinds : 0;
  const validFboCalls = rec.fboBindCalls - invalidTargetBinds;
  if (rec.fboBindCalls !== rec.fboSwitches + rec.redundantFboBinds + invalidTargetBinds
    || validFboCalls !== rec.fboSwitches + rec.redundantFboBinds) {
    reasons.push('fbo-bind-partition-mismatch');
  }
  if (hasOwn(rec, 'validFboBindCalls') && rec.validFboBindCalls !== undefined && rec.validFboBindCalls !== null) {
    if (rec.validFboBindCalls !== rec.fboSwitches + rec.redundantFboBinds || rec.validFboBindCalls !== validFboCalls) {
      reasons.push('fbo-valid-bind-calls-mismatch');
    }
  }
  const fboSwitchSplitKeys = ['fboSwitchesFramebuffer', 'fboSwitchesDrawFramebuffer', 'fboSwitchesReadFramebuffer'];
  if (fboSwitchSplitKeys.some((k) => hasOwn(rec, k) && rec[k] !== undefined && rec[k] !== null)) {
    if (fboSwitchSplitKeys.every((k) => isNonNegativeInt(rec[k]))) {
      const splitSum = rec.fboSwitchesFramebuffer + rec.fboSwitchesDrawFramebuffer + rec.fboSwitchesReadFramebuffer;
      if (splitSum !== rec.fboSwitches) reasons.push('fbo-switch-target-split-mismatch');
    }
  }
  const fboCallSplitKeys = ['fboBindCallsFramebuffer', 'fboBindCallsDrawFramebuffer', 'fboBindCallsReadFramebuffer'];
  if (fboCallSplitKeys.some((k) => hasOwn(rec, k) && rec[k] !== undefined && rec[k] !== null)) {
    if (fboCallSplitKeys.every((k) => isNonNegativeInt(rec[k]))) {
      const callSplitSum = rec.fboBindCallsFramebuffer + rec.fboBindCallsDrawFramebuffer + rec.fboBindCallsReadFramebuffer;
      if (callSplitSum !== validFboCalls) reasons.push('fbo-call-target-split-mismatch');
    }
  }

  // Program switch subset.
  if (rec.programSwitches > rec.useProgramCalls) {
    reasons.push('program-switches-exceed-calls');
  }

  // 6. Instance / draw consistency (supports 0-instance instanced draws via zeroInstanceDrawCallsUi).
  const zeroInstUi = rec.zeroInstanceDrawCallsUi !== undefined ? rec.zeroInstanceDrawCallsUi : null;
  if (zeroInstUi !== null) {
    if (rec.instanceDrawCalls + rec.nonInstancedDrawCallsUi + zeroInstUi !== rec.glDrawCallsUi) {
      reasons.push('ui-draw-kind-partition-mismatch');
    }
  } else if (rec.instanceDrawCalls + rec.nonInstancedDrawCallsUi > rec.glDrawCallsUi) {
    reasons.push('ui-instanced-and-noninstanced-draws-exceed-ui-draws');
  }

  // UI-scope instances metric: use uiInstancesDrawnTotal when supplied by wrapper; else instancesDrawnTotal
  // for hand-crafted records (hand-crafted records must not attribute instances to UI when 0 UI instance draws).
  const uiInst = rec.uiInstancesDrawnTotal !== undefined ? rec.uiInstancesDrawnTotal : rec.instancesDrawnTotal;
  if (rec.uiInstancesDrawnTotal !== undefined && rec.uiInstancesDrawnTotal > rec.instancesDrawnTotal) {
    reasons.push('ui-instances-exceed-total-instances');
  }
  // Cross-check both total and UI instance metrics when present:
  // - instanceDrawCalls > 0 => instancesDrawnTotal must be >= instanceDrawCalls (not 0)
  // - instanceDrawCalls === 0 => instancesDrawnTotal === 0 unless non-instanced UI draws account for all UI draws
  //   while external Three instanced draws exist (only when uiInstancesDrawnTotal is explicitly provided as 0).
  if (rec.instanceDrawCalls > 0 && rec.instancesDrawnTotal < rec.instanceDrawCalls) {
    reasons.push('instances-drawn-less-than-instance-draw-calls');
  }
  if (rec.instanceDrawCalls === 0 && rec.instancesDrawnTotal > 0) {
    const externalInstancedOnly = rec.uiInstancesDrawnTotal !== undefined && rec.uiInstancesDrawnTotal === 0;
    if (!externalInstancedOnly) reasons.push('instances-without-instance-draw-calls');
  }
  if (rec.instanceDrawCalls === 0 && uiInst > 0) {
    reasons.push('instances-without-instance-draw-calls');
  }
  if (rec.instanceDrawCalls > rec.glDrawCallsUi) {
    reasons.push('instance-draw-calls-exceed-ui-draw-calls');
  }

  const anyIdentityBreak = reasons.some((r) => r.startsWith('identity-'));
  return {
    valid: reasons.length === 0,
    structuralInvalid: structuralInvalid || windowFlagInvalid || anyIdentityBreak || reasons.length > 0,
    reasons: dedupe(reasons),
    record: rec,
  };
}

/**
 * Validate one counter frame with the exact rules evaluateGlGates uses (required/optional field
 * types, frame-level window flags/pageErrors, uiPassDepth, draw/FBO/instance accounting identities).
 * Accepts the same frame shapes as the evaluator (flat object, JSON string, `{ gl: {...} }` envelope).
 * Never throws: hostile accessors surface as `accessor-threw:*` invalid results.
 * Returns { valid, structuralInvalid, reasons, record }.
 */
export function validateCounterFrame(raw) {
  try {
    const norm = normalizeFrameRecord(raw);
    if (!norm.ok) {
      return { valid: false, structuralInvalid: true, reasons: dedupe(norm.reasons || []), record: null };
    }
    const checked = validateAndCheckFrame(norm.record);
    const reasons = dedupe([...(norm.reasons || []), ...(checked.reasons || [])]);
    return {
      valid: reasons.length === 0,
      structuralInvalid: checked.structuralInvalid === true || reasons.length > 0,
      reasons,
      record: checked.record,
    };
  } catch (err) {
    let label = 'unreadable-error';
    try {
      const rawErr = err && err.message ? err.message : err;
      const text = typeof rawErr === 'string' ? rawErr : String(rawErr);
      if (text) label = text;
    } catch {
      label = 'unreadable-error';
    }
    return { valid: false, structuralInvalid: true, reasons: ['accessor-threw:' + label], record: null };
  }
}

const FINAL_FORM_OPTION_KEYS = Object.freeze(['wrapperSelfCheck', 'requireCleanTeardown']);
const FINAL_FORM_SELF_CHECK_KEYS = Object.freeze([
  'contextWrapperInstalled',
  'wrapperInstallOk',
  'noProxyUsed',
  'instanceofWebGL2',
  'constructorIntact',
  'prototypeChainIntact',
  'drawMethodIsWrapped',
  'allCounterIdentitiesHold',
  'scopeExceptionSafe',
  'selfCheckLeftCountersUnchanged',
  'uiPassDepthBalanced',
  'uiPassDepthZero',
]);
const STEADY_ZERO_DELTA_FIELDS = Object.freeze([
  'fboStateQueryCalls',
  'programStateQueryCalls',
  'vaoStateQueryCalls',
  'readPixelsCalls',
  'resourceCreates',
  'resourceDeletes',
]);
// readPixelsCalls is an already-declared optional counter included in the steady-state
// zero-delta invariant alongside the query/resource counters.
const STEADY_COUNTER_FIELDS = STEADY_ZERO_DELTA_FIELDS;

function invariantErrorLabel(err) {
  try {
    const raw = err && err.message ? err.message : err;
    const text = typeof raw === 'string' ? raw : String(raw);
    return text ? text.slice(0, 200) : 'unreadable-error';
  } catch {
    return 'unreadable-error';
  }
}

function materializeInvariantFrame(raw) {
  const norm = normalizeFrameRecord(raw);
  if (!norm.ok) return { record: null, reasons: dedupe(norm.reasons || []) };
  return { record: snapshotFrameObject(norm.record), reasons: [] };
}

// Sound phase cross-check for JSON-string frames (M72 r2). normalizeFrameRecord merges
// `{gl}` envelopes (inner spread first, outer fields override) and JSON.parse collapses
// duplicate keys (last wins), so neither the merged record nor a single regex match can
// detect a conflicting `"phase"` tag elsewhere in the raw text. Require ALL of:
// 1. the parsed top-level object's OWN phase equals the merged phase (phase must be
//    carried inline at the top level, not only inside an inner `gl` envelope), and
// 2. every `"phase"` tag in the raw text equals the merged phase (no shadowed earlier
//    tag, no conflicting nested tag, at least one tag present).
function jsonStringPhaseMatches(rawText, mergedPhase) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  if (!hasOwn(parsed, 'phase') || parsed.phase !== mergedPhase) return false;
  let seen = 0;
  const re = /"phase"\s*:\s*"([^"]*)"/g;
  let m = re.exec(rawText);
  while (m !== null) {
    seen += 1;
    if (m[1] !== mergedPhase) return false;
    m = re.exec(rawText);
  }
  return seen > 0;
}

function validateFinalFormSelfCheck(selfCheck, invalidReasons) {
  if (!isPlainObject(selfCheck)) {
    invalidReasons.push('wrapper-self-check-missing');
    return false;
  }
  if (selfCheck.pass !== true) invalidReasons.push('wrapper-self-check-pass-not-true');
  if (selfCheck.readOnly !== true) invalidReasons.push('wrapper-self-check-readonly-not-true');
  if (selfCheck.glStateTouched !== false) invalidReasons.push('wrapper-self-check-gl-state-touched');
  if (selfCheck.uiPassDepth !== 0) invalidReasons.push('wrapper-self-check-ui-pass-depth-not-zero');
  if (!Array.isArray(selfCheck.errors) || selfCheck.errors.length !== 0) {
    invalidReasons.push('wrapper-self-check-errors-nonempty');
  }
  if (!isPlainObject(selfCheck.checks)) {
    invalidReasons.push('wrapper-self-check-checks-missing');
  } else {
    for (const key of FINAL_FORM_SELF_CHECK_KEYS) {
      if (selfCheck.checks[key] !== true) invalidReasons.push('wrapper-self-check-check-not-true:' + key);
    }
    for (const key of Object.keys(selfCheck.checks)) {
      if (selfCheck.checks[key] !== true) invalidReasons.push('wrapper-self-check-check-not-true:' + key);
    }
  }
  if (!isPlainObject(selfCheck.info)) {
    invalidReasons.push('wrapper-self-check-info-missing');
  } else {
    const info = selfCheck.info;
    if (!isNonNegativeInt(info.passEnters) || !isNonNegativeInt(info.passExits) || info.passEnters !== info.passExits) {
      invalidReasons.push('wrapper-self-check-pass-counters-unbalanced');
    }
    if (info.passUnderflowCount !== 0) invalidReasons.push('wrapper-self-check-pass-underflow-nonzero');
    if (!isPlainObject(info.counterIdentities) || Object.keys(info.counterIdentities).length === 0) {
      invalidReasons.push('wrapper-self-check-counter-identities-missing');
    } else {
      for (const key of Object.keys(info.counterIdentities)) {
        if (info.counterIdentities[key] !== true) {
          invalidReasons.push('wrapper-self-check-counter-identity-not-true:' + key);
        }
      }
    }
  }
  return invalidReasons.length === 0;
}

/**
 * Final-form WebGL2 invariant gate (M72). Pure, synchronous, never throws, zero browser launch.
 *
 * Input frames are wrapper snapshotCounters() records (flat object, JSON string, or `{gl}` envelope)
 * each tagged with `phase: 'warmup' | 'steady' | 'teardown'` by the collector (JSON-string frames
 * must carry the phase inside the parsed object; a missing/invalid phase is invalid, never guessed).
 * The teardown boundary is never a steady interval; resourceLive === 0 is enforced on the final
 * frame of ANY phase. Checks:
 * - state-draw-identities: every frame passes validateCounterFrame exactly (required fields,
 *   uiPassDepth === 0, draw/FBO/instance identities, lifetime partition when supplied).
 * - steady-state-no-queries: between consecutive steady frames the synchronous state-query counters
 *   (fbo/program/vao) and readPixelsCalls deltas are exactly 0.
 * - steady-state-no-resource-churn: resourceCreates/resourceDeletes deltas are exactly 0.
 * - gl-errors-clean: glErrorLastCode === 0 on every frame (snapshot-boundary drain of the ORIGINAL
 *   getError; user getError calls are counted separately and are not state queries).
 * - resource-lifetime-balanced: resourceLive === resourceCreates - resourceDeletes on every frame
 *   and, with the default requireCleanTeardown, resourceLive === 0 on the final frame.
 * - wrapper-self-check: options.wrapperSelfCheck is a passing wrapSelfCheck() result.
 * Thresholds are never relaxed: unknown options and requireCleanTeardown !== true fail closed.
 * Missing/malformed evidence is 'invalid'; a well-formed measured violation is 'fail'.
 */
export function evaluateFinalFormInvariants(frames, options = {}) {
  const invalidReasons = [];
  const failures = [];
  try {
    const opts = isPlainObject(options) ? options : null;
    if (!opts) invalidReasons.push('invariant-options-not-object');
    const optionsObj = opts || {};
    for (const key of Object.keys(optionsObj)) {
      if (!FINAL_FORM_OPTION_KEYS.includes(key)) invalidReasons.push('unknown-invariant-option:' + key);
    }
    if (hasOwn(optionsObj, 'requireCleanTeardown')
      && optionsObj.requireCleanTeardown !== undefined
      && optionsObj.requireCleanTeardown !== true) {
      invalidReasons.push('invariant-option-relaxation:requireCleanTeardown');
    }
    const selfCheckOk = validateFinalFormSelfCheck(
      hasOwn(optionsObj, 'wrapperSelfCheck') ? optionsObj.wrapperSelfCheck : undefined,
      invalidReasons,
    );

    if (!Array.isArray(frames) || frames.length === 0) {
      invalidReasons.push('invariant-frames-missing');
    }

    const records = [];
    let warmupFrameCount = 0;
    let steadyFrameCount = 0;
    let teardownFrameCount = 0;
    let invalidFrameCount = 0;
    const frameReasons = [];

    if (Array.isArray(frames)) {
      for (let i = 0; i < frames.length; i += 1) {
        const materialized = materializeInvariantFrame(frames[i]);
        if (!materialized.record) {
          invalidFrameCount += 1;
          for (const r of materialized.reasons) frameReasons.push(r + '@' + i);
          records.push(null);
          continue;
        }
        const rec = materialized.record;
        if (rec.phase !== 'warmup' && rec.phase !== 'steady' && rec.phase !== 'teardown') {
          invalidFrameCount += 1;
          frameReasons.push('invariant-frame-phase-invalid@' + i);
          records.push(null);
          continue;
        }
        if (typeof frames[i] === 'string') {
          let tagOk = false;
          try {
            tagOk = jsonStringPhaseMatches(frames[i], rec.phase);
          } catch {
            tagOk = false;
          }
          if (!tagOk) {
            invalidReasons.push('invariant-frame-phase-mismatch@' + i);
          }
        }
        if (rec.phase === 'warmup') warmupFrameCount += 1;
        else if (rec.phase === 'steady') steadyFrameCount += 1;
        else teardownFrameCount += 1;
        for (const field of FINAL_FORM_INVARIANT_COUNTER_FIELDS) {
          if (!hasOwn(rec, field) || rec[field] === undefined || rec[field] === null) {
            frameReasons.push('missing-invariant-field:' + field + '@' + i);
          }
        }
        if (!hasOwn(rec, 'readPixelsCalls') || rec.readPixelsCalls === undefined || rec.readPixelsCalls === null) {
          frameReasons.push('missing-invariant-field:readPixelsCalls@' + i);
        }
        const checked = validateCounterFrame(rec);
        if (!checked.valid) {
          invalidFrameCount += 1;
          for (const r of checked.reasons) frameReasons.push('invalid-frame:' + r + '@' + i);
        }
        records.push(rec);
      }
    }

    for (const r of frameReasons) {
      if (r.startsWith('missing-invariant-field:') || r.startsWith('invariant-frame-phase-invalid')) invalidReasons.push(r);
      else invalidReasons.push(r);
    }
    if (steadyFrameCount < 2) invalidReasons.push('steady-state-insufficient-frames');

    const steadyDeltas = {};
    for (const field of STEADY_ZERO_DELTA_FIELDS) steadyDeltas[field] = 0;
    let intervalsChecked = 0;
    let glErrorNonzeroCount = 0;
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (!rec) continue;
      if (isNonNegativeInt(rec.glErrorLastCode) === false
        && !(typeof rec.glErrorLastCode === 'number' && Number.isInteger(rec.glErrorLastCode))) {
        invalidReasons.push('gl-error-code-invalid@' + i);
      } else if (rec.glErrorLastCode !== 0) {
        glErrorNonzeroCount += 1;
        failures.push('gl-error-nonzero:' + rec.glErrorLastCode + '@' + i);
      }
      if (rec.phase !== 'steady') continue;
      const prev = records[i - 1];
      if (!prev || prev.phase !== 'steady') continue;
      intervalsChecked += 1;
      for (const field of STEADY_ZERO_DELTA_FIELDS) {
        if (!isNonNegativeInt(rec[field]) || !isNonNegativeInt(prev[field])) {
          invalidReasons.push('steady-counter-invalid:' + field + '@' + i);
          continue;
        }
        const delta = rec[field] - prev[field];
        if (delta < 0) invalidReasons.push('steady-counter-nonmonotonic:' + field + '@' + i);
        else {
          steadyDeltas[field] += delta;
          if (delta > 0) failures.push('steady-state-delta-nonzero:' + field + '=' + delta + '@' + i);
        }
      }
      if (isNonNegativeInt(rec.resourceLive) && isNonNegativeInt(prev.resourceLive)
        && rec.resourceLive !== prev.resourceLive) {
        failures.push('steady-state-resource-live-drift@' + i);
      }
    }
    if (steadyFrameCount >= 2 && intervalsChecked === 0) {
      invalidReasons.push('steady-state-no-consecutive-intervals');
    }

    let finalFrameLive = null;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i]) {
        finalFrameLive = isNonNegativeInt(records[i].resourceLive) ? records[i].resourceLive : null;
        break;
      }
    }
    const cleanTeardownOk = finalFrameLive === 0;
    if (finalFrameLive !== null && finalFrameLive !== 0) {
      failures.push('resource-live-not-clean-at-teardown:' + finalFrameLive);
    }

    const uniqueInvalid = dedupe(invalidReasons);
    const uniqueFailures = dedupe(failures);
    const checks = {
      'state-draw-identities': {
        pass: invalidFrameCount === 0 && frameReasons.length === 0,
        measured: { frameCount: Array.isArray(frames) ? frames.length : 0, invalidFrameCount, reasons: dedupe(frameReasons) },
      },
      'steady-state-no-queries': {
        pass: intervalsChecked > 0 && steadyDeltas.fboStateQueryCalls === 0
          && steadyDeltas.programStateQueryCalls === 0 && steadyDeltas.vaoStateQueryCalls === 0
          && steadyDeltas.readPixelsCalls === 0 && !uniqueInvalid.some((r) => r.startsWith('steady-counter')),
        measured: {
          steadyFrameCount,
          intervalsChecked,
          fboStateQueryCalls: steadyDeltas.fboStateQueryCalls,
          programStateQueryCalls: steadyDeltas.programStateQueryCalls,
          vaoStateQueryCalls: steadyDeltas.vaoStateQueryCalls,
          readPixelsCalls: steadyDeltas.readPixelsCalls,
        },
      },
      'steady-state-no-resource-churn': {
        pass: intervalsChecked > 0 && steadyDeltas.resourceCreates === 0 && steadyDeltas.resourceDeletes === 0
          && !uniqueFailures.some((r) => r.startsWith('steady-state-resource-live-drift')),
        measured: {
          steadyFrameCount,
          intervalsChecked,
          resourceCreates: steadyDeltas.resourceCreates,
          resourceDeletes: steadyDeltas.resourceDeletes,
          finalResourceLive: finalFrameLive,
        },
      },
      'gl-errors-clean': {
        pass: glErrorNonzeroCount === 0 && !uniqueInvalid.some((r) => r.startsWith('gl-error-code-invalid')),
        measured: { nonzeroFrameCount: glErrorNonzeroCount },
      },
      'resource-lifetime-balanced': {
        pass: cleanTeardownOk && !uniqueInvalid.some((r) => r.includes('resource-lifetime-partition-mismatch')),
        measured: { finalResourceLive: finalFrameLive, requireCleanTeardown: true },
      },
      'wrapper-self-check': {
        pass: selfCheckOk,
        measured: { provided: hasOwn(optionsObj, 'wrapperSelfCheck') && optionsObj.wrapperSelfCheck !== undefined },
      },
    };

    const gateStatus = uniqueInvalid.length > 0 ? 'invalid' : (uniqueFailures.length > 0 ? 'fail' : 'pass');
    const pass = gateStatus === 'pass';
    return {
      schema: FINAL_FORM_INVARIANT_SCHEMA,
      gate: 'gl-gate-final-form-invariants',
      gateStatus,
      status: gateStatus,
      pass,
      formalWindow: false,
      formalM1GlGateRunOnRealGames: false,
      thresholds: { ...GL_GATE_THRESHOLDS },
      officialThresholds: { ...GL_GATE_THRESHOLDS },
      checkIds: FINAL_FORM_INVARIANT_CHECK_IDS.slice(),
      checks,
      frameCount: Array.isArray(frames) ? frames.length : 0,
      steadyFrameCount,
      warmupFrameCount,
      teardownFrameCount,
      invalidFrameCount,
      intervalsChecked,
      failures: uniqueFailures,
      invalidReasons: uniqueInvalid,
      reasonCodes: pass ? ['ok'] : dedupe([...uniqueInvalid, ...uniqueFailures]),
    };
  } catch (err) {
    const reason = 'accessor-threw:' + invariantErrorLabel(err);
    return {
      schema: FINAL_FORM_INVARIANT_SCHEMA,
      gate: 'gl-gate-final-form-invariants',
      gateStatus: 'invalid',
      status: 'invalid',
      pass: false,
      formalWindow: false,
      formalM1GlGateRunOnRealGames: false,
      thresholds: { ...GL_GATE_THRESHOLDS },
      officialThresholds: { ...GL_GATE_THRESHOLDS },
      checkIds: FINAL_FORM_INVARIANT_CHECK_IDS.slice(),
      checks: {},
      frameCount: 0,
      steadyFrameCount: 0,
      warmupFrameCount: 0,
      teardownFrameCount: 0,
      invalidFrameCount: 0,
      intervalsChecked: 0,
      failures: [],
      invalidReasons: [reason],
      reasonCodes: [reason],
    };
  }
}

function isHardInvalidReason(r) {
  return (
    r.startsWith('accessor-threw')
    || r === 'window-valid-not-true'
    || r === 'chrome-lock-not-held'
    || r === 'window-ui-pass-depth-unbalanced'
    || r === 'wrapper-lossless-not-pass'
    || r === 'ui-pass-depth-not-zero'
    || r.startsWith('window-flag-')
    || r.startsWith('window-container-invalid:')
    || r === 'ambiguous-input-shape' || r.startsWith('ambiguous-input-shape:')
    || r.startsWith('metadata-depth-exceeded:')
    || r.startsWith('page-errors-')
    || r.startsWith('invalid-frame:')
    || r.startsWith('missing-field:')
    || r.startsWith('non-integer-or-negative-field:')
    || r.startsWith('identity-')
    || r.startsWith('scenario-')
    || r.startsWith('duplicate-scenario-alias-conflict:')
    || r.startsWith('json-parse-failed')
    || r.startsWith('invalid-threshold-override:')
    || r === 'threshold-loosening-attempt' || r.startsWith('threshold-loosening-attempt:')
    || r === 'stat-rule-not-allowed'
    || r === 'empty-records'
    || r === 'scenario-missing'
    || r === 'scenario-required-for-flat-records'
    || r === 'unknown-scenario'
    || r.startsWith('unknown-scenario:')
    || r === 'records-invalid-shape'
    || r === 'records-missing'
    || r === 'no-valid-scenario-records-provided'
    || r.startsWith('missing-scenario:')
    || r === 'insufficient-ui-draw-frames'
    || r === 'invalid-records-shape'
  );
}

function evaluateOneScenario(scenarioKey, scenarioEntry, winFlags, thresholds, globalReasons, options) {
  const opts = isPlainObject(options) ? options : {};
  const limit = thresholds[scenarioKey];
  const scenarioReasons = [];
  const invalidReasonCodes = [];

  // Collect global invalid reasons (window flags, pageErrors, bad thresholds, stat rule, map structural errors).
  for (const r of globalReasons) {
    if (isHardInvalidReason(r) || r.startsWith('invalid-frame')) scenarioReasons.push(r);
  }

  // Global statRule validation: only 'mean-and-median' allowed; undefined defaults to 'mean-and-median'.
  const rawStatRule = opts.statRule;
  const statRuleAllowed = rawStatRule === undefined || rawStatRule === FIXED_STAT_RULE;
  if (!statRuleAllowed) {
    scenarioReasons.push('stat-rule-not-allowed');
    invalidReasonCodes.push('stat-rule-not-allowed');
  }

  // Check entry validity
  let records = null;
  if (!scenarioEntry) {
    scenarioReasons.push('scenario-missing');
    invalidReasonCodes.push('scenario-missing:' + scenarioKey);
  } else if (scenarioEntry.valid === false) {
    const entryReasons = Array.isArray(scenarioEntry.reasons) && scenarioEntry.reasons.length ? scenarioEntry.reasons : ['scenario-value-invalid:' + scenarioKey];
    scenarioReasons.push(...entryReasons);
    for (const r of entryReasons) invalidReasonCodes.push(r);
  } else if (Array.isArray(scenarioEntry.records)) {
    records = scenarioEntry.records;
  } else if (Array.isArray(scenarioEntry)) {
    // Direct array entry from internal callers
    records = scenarioEntry;
  } else {
    scenarioReasons.push('scenario-value-invalid:' + scenarioKey);
    invalidReasonCodes.push('scenario-value-invalid:' + scenarioKey);
  }

  const uiValues = [];
  const uiInstanceValues = [];
  const totalUiValues = [];
  const otherDrawValues = [];
  const sumDirect = { v: 0 };
  const sumBuildRun = { v: 0 };
  const sumIrUi = { v: 0 };
  const sumOther = { v: 0 };
  const sumAll = { v: 0 };
  let validFrameCount = 0;
  let nonUiFrames = 0;
  let invalidFrameCount = 0;
  const frameReasonSet = new Set();
  const perFrameInvalidDetails = [];
  let framesStructuralInvalid = false;

  if (Array.isArray(records)) {
    for (let i = 0; i < records.length; i += 1) {
      const norm = normalizeFrameRecord(records[i]);
      if (!norm.ok) {
        invalidFrameCount += 1;
        framesStructuralInvalid = true;
        for (const r of norm.reasons) {
          frameReasonSet.add('invalid-frame:' + r);
          perFrameInvalidDetails.push(r + '@' + i);
        }
        continue;
      }
      const v = validateAndCheckFrame(norm.record);
      if (!v.valid) {
        invalidFrameCount += 1;
        if (v.structuralInvalid) framesStructuralInvalid = true;
        for (const r of v.reasons) {
          frameReasonSet.add('invalid-frame:' + r);
          // Direct top-level codes too for key invariants (ui-pass-depth-not-zero, window-flag-false, page-errors-nonzero):
          if (r === 'ui-pass-depth-not-zero') frameReasonSet.add('ui-pass-depth-not-zero');
          if (r === 'page-errors-nonzero') frameReasonSet.add('page-errors-nonzero');
          if (r.startsWith('window-flag-')) frameReasonSet.add(r);
          perFrameInvalidDetails.push(r + '@' + i);
        }
        continue;
      }
      const rec = v.record;
      validFrameCount += 1;
      totalUiValues.push(rec.glDrawCallsUi);
      if (rec.glDrawCallsUi > 0) {
        uiValues.push(rec.glDrawCallsUi);
        const uiInst = rec.uiInstancesDrawnTotal !== undefined ? rec.uiInstancesDrawnTotal : rec.instancesDrawnTotal;
        uiInstanceValues.push(uiInst);
      } else {
        nonUiFrames += 1;
      }
      otherDrawValues.push(rec.otherDrawCalls);
      sumDirect.v += rec.glDrawCallsDirect;
      sumBuildRun.v += rec.glDrawCallsBuildRun;
      sumIrUi.v += rec.irGlDrawCallsUi;
      sumOther.v += rec.otherDrawCalls;
      sumAll.v += rec.allGlDrawCalls;
    }
  }

  for (const r of frameReasonSet) scenarioReasons.push(r);
  for (const d of perFrameInvalidDetails) invalidReasonCodes.push(d);

  const minUiFrames = isNonNegativeInt(opts.minUiFrames) && opts.minUiFrames >= 1 ? opts.minUiFrames : DEFAULT_MIN_UI_FRAMES;
  const stats = summarizeNumbers(uiValues);
  if (stats.count < minUiFrames) {
    scenarioReasons.push('insufficient-ui-draw-frames');
    invalidReasonCodes.push('insufficient-ui-draw-frames:' + scenarioKey);
  }

  const hasWindowFlagProblem = winFlags.windowValid !== true
    || winFlags.chromeLockHeld !== true
    || winFlags.uiPassDepthBalanced !== true
    || winFlags.wrapperLosslessPass !== true;

  const uniqueReasons = dedupe(scenarioReasons);
  const invalidGate = hasWindowFlagProblem
    || !statRuleAllowed
    || framesStructuralInvalid
    || invalidFrameCount > 0
    || scenarioEntry === null || scenarioEntry === undefined || scenarioEntry.valid === false
    || stats.count < minUiFrames
    || uniqueReasons.some((r) => isHardInvalidReason(r) || r.startsWith('invalid-frame:'));

  let gateStatus;
  let pass;
  let reasonCodes;

  if (invalidGate) {
    gateStatus = 'invalid';
    pass = false;
    reasonCodes = uniqueReasons.length > 0 ? uniqueReasons : ['invalid-input:' + scenarioKey];
    if (invalidReasonCodes.length === 0) {
      for (const r of reasonCodes) invalidReasonCodes.push(r);
    }
  } else {
    const failed = [];
    if (!(typeof stats.mean === 'number' && stats.mean <= limit)) failed.push('mean');
    if (!(typeof stats.median === 'number' && stats.median <= limit)) failed.push('median');
    if (failed.length > 0) {
      gateStatus = 'fail';
      pass = false;
      reasonCodes = failed.map((m) => 'threshold-exceeded:' + m + '>' + limit);
      for (const r of reasonCodes) invalidReasonCodes.push(r);
    } else {
      gateStatus = 'pass';
      pass = true;
      reasonCodes = ['ok'];
    }
  }

  return {
    scenario: scenarioKey,
    label: SCENARIO_LABELS[scenarioKey],
    gateStatus,
    status: gateStatus,
    pass,
    threshold: limit,
    officialThreshold: GL_GATE_THRESHOLDS[scenarioKey],
    thresholdSource: limit === GL_GATE_THRESHOLDS[scenarioKey] ? 'official' : 'stricter-override',
    statRule: FIXED_STAT_RULE,
    passCriterion: 'mean-and-median <= ' + limit + ' on UI-drawing frames (glDrawCallsUi > 0)',
    window: { ...winFlags },
    samplingWindow: {
      totalFramesInWindow: Array.isArray(records) ? records.length : 0,
      validFrameCount,
      uiDrawingFrameCount: stats.count,
      nonUiDrawingFrameCount: nonUiFrames,
      minUiFrames,
    },
    glDrawCallsUi: stats,
    stats,
    uiInstancesDrawnTotal: summarizeNumbers(uiInstanceValues),
    allWindowFramesGlDrawCallsUi: summarizeNumbers(totalUiValues),
    otherDrawCallsDisclosure: summarizeNumbers(otherDrawValues),
    auxiliarySums: {
      glDrawCallsDirect: sumDirect.v,
      glDrawCallsBuildRun: sumBuildRun.v,
      irGlDrawCallsUi: sumIrUi.v,
      otherDrawCalls: sumOther.v,
      allGlDrawCalls: sumAll.v,
    },
    invalidFrameCount,
    invalidReasonCodes: dedupe(invalidReasonCodes),
    reasonCodes,
  };
}

/**
 * Evaluate M1 GL hard gates for one or more scenarios.
 *
 * Semantics (fail-closed):
 * - Default mode evaluates all four M1 scenarios (or the scenarios present in a scenario map and rejects
 *   missing ones via missingScenarios + invalid gateStatus when `requireAllScenarios` is not false).
 *   - `requireAllScenarios` defaults to true: all 4 canonical scenarios must be present and valid to pass.
 *   - Explicit `scenario` (canonical or alias, normalized via resolveScenarioKey) evaluates a single scenario;
 *     top-level `pass` reflects only that scenario and `fullM1FourScenarioCertificate` is ALWAYS false.
 *   - Explicit `requireAllScenarios: false` allows evaluating a subset of scenarios, but `fullM1FourScenarioCertificate`
 *     is NEVER issued in that mode.
 * - Window flags and pageErrors are collected by ONE unified recursive scanner `collectMetadataFromContainer`
 *   over ALL sources: `options` (and its nested window/windowInfo), top-level envelope and inner `envelope.records`
 *   (including JSON-stringified records), scenario map containers, every scenario-level `{ records, ... }` envelope,
 *   and every raw frame record (outer object, nested `window`/`windowInfo`, and inner `gl` object). Explicit `false`,
 *   non-boolean flag values, cross-source conflicts, non-zero pageErrors, or non-plain-object `window`/`windowInfo`
 *   containers anywhere invalidate the whole run (outer `true` / `pageErrors: 0` never overwrite inner `false` /
 *   non-zero pageErrors). Explicit `true` flags and `pageErrors: 0` / `[]` are accepted cleanly. Any object at any
 *   envelope level carrying BOTH `records` and any scenario key/alias is rejected as `ambiguous-input-shape`.
 * - `pageErrors` non-empty array / >0 number, `pageErrorsTotal > 0` or `pageerrorCount > 0` anywhere => invalid.
 * - Stat rule is fixed to `'mean-and-median'`; passing `statRule: 'median'` or `'mean'` => `stat-rule-not-allowed` (invalid).
 * - Every record must explicitly include integer `uiPassDepth === 0`, `instanceDrawCalls`, `nonInstancedDrawCallsUi`.
 */
export function evaluateGlGates(records, options = {}) {
  try {
    return evaluateGlGatesUnchecked(records, options);
  } catch (err) {
    // Fail-closed honesty: a hostile accessor (throwing getter) anywhere in
    // the input must surface as an explicit invalid result, never as a bare
    // exception that callers may mishandle or that could be mistaken for a
    // counting failure mode outside the gate contract.
    let label = 'unreadable-error';
    try {
      const raw = err && err.message ? err.message : err;
      const text = typeof raw === 'string' ? raw : String(raw);
      if (text) label = text;
    } catch {
      label = 'unreadable-error';
    }
    const reason = 'accessor-threw:' + label;
    const flags = {
      windowValid: false,
      chromeLockHeld: false,
      uiPassDepthBalanced: false,
      wrapperLosslessPass: false,
    };
    return buildTopLevelResult('invalid', [reason], {}, [], flags, { ...GL_GATE_THRESHOLDS }, [reason], true, []);
  }
}

function evaluateGlGatesUnchecked(records, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const earlyReasons = [];
  // A non-string `scenario` option means the caller intended single-scenario
  // mode but supplied garbage: fail closed instead of silently widening to
  // full four-scenario evaluation (which could mint a certificate).
  const scenarioOptionPresent = hasOwn(opts, 'scenario') && opts.scenario !== undefined;
  const scenarioOption = scenarioOptionPresent ? opts.scenario : undefined;

  // Single unified metadata context: every envelope, inner records object, scenario map, scenario envelope,
  // and raw frame record feeds into collectMetadataFromContainer (never merged field-by-field into one object).
  const metaCtx = createMetadataContext();

  let rootInput = records;
  let envelopeObj = null;
  if (typeof rootInput === 'string') {
    const parsedStr = tryParseJson(rootInput, earlyReasons, 'records');
    rootInput = parsedStr;
  }

  // ① options ② top-level rootInput (envelope or map) — scanned via unified scanner.
  collectMetadataFromContainer(opts, 'options', metaCtx, 0);

  if (isPlainObject(rootInput)) {
    const isSingleFrame = hasOwn(rootInput, 'glDrawCallsUi') || hasOwn(rootInput, 'allGlDrawCalls')
      || (hasOwn(rootInput, 'gl') && isPlainObject(rootInput.gl));
    if (!isSingleFrame) {
      envelopeObj = rootInput;
      collectMetadataFromContainer(envelopeObj, 'envelope', metaCtx, 0);
      if (hasOwn(envelopeObj, 'records')) {
        rootInput = envelopeObj.records;
        // Parse inner records if JSON string (enables both structural evaluation and metadata scan).
        if (typeof rootInput === 'string') {
          rootInput = tryParseJson(rootInput, earlyReasons, 'records.records');
        }
        // Scan inner records object explicitly as its own label too (WeakSet prevents duplicate scans).
        collectMetadataFromContainer(rootInput, 'envelope.records', metaCtx, 1);
      }
    }
  }

  // Global reasons from thresholds, statRule and parse failures.
  const globalReasons = dedupe(earlyReasons);
  if (opts.statRule !== undefined && opts.statRule !== FIXED_STAT_RULE) {
    globalReasons.push('stat-rule-not-allowed');
  }

  const invalidReasonCodesGlobal = [];
  const thresholds = resolveThresholds(opts, globalReasons, invalidReasonCodesGlobal);

  if (typeof records === 'string' && (rootInput === null || typeof rootInput !== 'object')) {
    if (rootInput === null && globalReasons.length === 0) globalReasons.push('records-invalid-shape');
  }

  // Classify rootInput into flat array or scenario map
  let kind = 'invalid';
  let flatRecords = null;
  let mapInfo = null;

  if (Array.isArray(rootInput)) {
    kind = 'flat';
    flatRecords = rootInput;
  } else if (isPlainObject(rootInput)) {
    if (hasOwn(rootInput, 'glDrawCallsUi') || hasOwn(rootInput, 'allGlDrawCalls') || (hasOwn(rootInput, 'gl') && isPlainObject(rootInput.gl))) {
      kind = 'flat';
      flatRecords = [rootInput];
    } else {
      kind = 'map';
      mapInfo = extractScenarioMap(rootInput);
      if (!mapInfo.foundAnyScenarioKey) {
        globalReasons.push('no-valid-scenario-records-provided');
        globalReasons.push('records-invalid-shape');
        if (mapInfo.unknownNonMetaKeys.length > 0) {
          globalReasons.push('unknown-scenario-keys:' + mapInfo.unknownNonMetaKeys.slice(0, 8).join(','));
        }
      }
      for (const [scenKey, reasonsList] of Object.entries(mapInfo.scenarioErrors)) {
        for (const r of reasonsList) {
          if (r.startsWith('duplicate-scenario-alias-conflict:') || r.startsWith('json-parse-failed:')) {
            globalReasons.push(r);
          } else if (r.endsWith(':' + scenKey)) {
            globalReasons.push(r);
          } else {
            globalReasons.push(r + ':' + scenKey);
          }
        }
      }
    }
  } else {
    kind = 'invalid';
    globalReasons.push('records-invalid-shape');
  }

  // ③ Scan scenario map container itself ④ scan every scenario-level envelope & all raw frames across all
  // present scenarios via the SAME unified collectMetadataFromContainer.
  if (kind === 'map' && mapInfo) {
    collectMetadataFromContainer(rootInput, 'scenario-map', metaCtx, 1);
    if (Array.isArray(mapInfo.scenarioEnvelopeSources)) {
      for (const s of mapInfo.scenarioEnvelopeSources) {
        collectMetadataFromContainer(s.container, s.label || 'scenario-envelope', metaCtx, 1);
      }
    }
    for (const [scenKey, entry] of Object.entries(mapInfo.scenarios)) {
      if (entry && Array.isArray(entry.records)) {
        for (let i = 0; i < entry.records.length; i += 1) {
          collectMetadataFromContainer(entry.records[i], 'scenario.' + scenKey + '.frame[' + i + ']', metaCtx, 1);
        }
      }
    }
  } else if (kind === 'flat' && Array.isArray(flatRecords)) {
    for (let i = 0; i < flatRecords.length; i += 1) {
      collectMetadataFromContainer(flatRecords[i], 'frame[' + i + ']', metaCtx, 1);
    }
  }

  const winEval = finalizeMetadataContext(metaCtx);
  globalReasons.push(...winEval.reasonCodes);

  const dedupGlobal = dedupe(globalReasons);
  const winFlags = winEval.flags;

  const allReasonsSet = new Set(dedupGlobal);
  const scenarios = {};
  const list = [];

  if (scenarioOptionPresent && typeof scenarioOption !== 'string') {
    const badReason = 'unknown-scenario:' + String(scenarioOption);
    const fullReasons = dedupe([...allReasonsSet, badReason]);
    return buildTopLevelResult('invalid', fullReasons, scenarios, list, winFlags, thresholds, [badReason], true);
  }

  if (typeof scenarioOption === 'string') {
    const canonicalScenario = resolveScenarioKey(scenarioOption);
    if (!canonicalScenario) {
      const badReason = 'unknown-scenario:' + scenarioOption;
      const fullReasons = dedupe([...allReasonsSet, badReason]);
      return buildTopLevelResult('invalid', fullReasons, scenarios, list, winFlags, thresholds, ['unknown-scenario:' + scenarioOption], true);
    }

    let entry = null;
    if (kind === 'flat') {
      entry = { valid: flatRecords.length > 0, records: flatRecords, reasons: flatRecords.length > 0 ? [] : ['empty-records'] };
    } else if (kind === 'map' && mapInfo) {
      entry = mapInfo.scenarios[canonicalScenario] || null;
    } else {
      entry = null;
    }
    const relevantGlobalReasons = dedupe(Array.from(allReasonsSet).filter((r) =>
      !r.startsWith('scenario.') && !r.startsWith('duplicate-scenario-alias-conflict:') && r !== 'no-valid-scenario-records-provided'));
    const combinedGlobal = dedupe(relevantGlobalReasons);

    const single = evaluateOneScenario(canonicalScenario, entry, winFlags, thresholds, combinedGlobal, opts);
    scenarios[canonicalScenario] = single;
    list.push(single);

    // Single-scenario explicit mode: certificate is ALWAYS false.
    return buildTopLevelResult(single.gateStatus, single.reasonCodes, scenarios, list, winFlags, thresholds, single.invalidReasonCodes, false, [canonicalScenario]);
  }

  // No explicit scenario option:
  if (kind === 'flat') {
    // Ambiguous: flat records cannot be evaluated against 4 different scenario limits without a scenario.
    const badReason = 'scenario-required-for-flat-records';
    const fullReasons = dedupe([...allReasonsSet, badReason]);
    return buildTopLevelResult('invalid', fullReasons, scenarios, list, winFlags, thresholds, [badReason], false, []);
  }

  if (kind !== 'map' || !mapInfo || !mapInfo.foundAnyScenarioKey) {
    const missingKeys = Object.keys(GL_GATE_THRESHOLDS).map((k) => 'missing-scenario:' + k);
    const fullReasons = dedupe([...allReasonsSet, 'no-valid-scenario-records-provided', ...missingKeys]);
    return buildTopLevelResult('invalid', fullReasons.length ? fullReasons : missingKeys, scenarios, list, winFlags, thresholds, [...missingKeys, 'no-valid-scenario-records-provided'], true, []);
  }

  // Scenario map mode: evaluate every canonical scenario present in the map (including invalid-valued ones!).
  const presentCanonical = Object.keys(GL_GATE_THRESHOLDS).filter((k) => hasOwn(mapInfo.scenarios, k));
  const missingCanonical = Object.keys(GL_GATE_THRESHOLDS).filter((k) => !hasOwn(mapInfo.scenarios, k));
  const requireAll = opts.requireAllScenarios !== false; // default true

  for (const key of presentCanonical) {
    const scenarioGlobal = allReasonsSet.size ? Array.from(allReasonsSet) : [];
    // Avoid polluting scenario A with duplicate-alias errors belonging to scenario B? Actually cross-scenario
    // errors make the whole report invalid anyway; for per-scenario reasonCodes keep only non-scenario-specific globals
    // plus this scenario's own errors so each scenario's reasonCodes is precise and non-empty.
    const filteredGlobal = scenarioGlobal.filter((r) => {
      if (r.startsWith('json-parse-failed:scenario.')) return r.endsWith('.' + key) || r.includes('scenario-frame@');
      if (r.includes(':' + key) || r.startsWith('duplicate-scenario-alias-conflict:')) {
        return r.endsWith(':' + key) || r.endsWith(':' + key + ')') || r === 'duplicate-scenario-alias-conflict:' + key;
      }
      if (r.startsWith('scenario-value-invalid:') || r.startsWith('scenario-records-not-array:')) return r.endsWith(':' + key);
      if (r === 'empty-records' || r.startsWith('json-parse-failed:scenario-frame')) return true;
      if (r.startsWith('unknown-scenario-keys')) return true;
      return true;
    });

    const res = evaluateOneScenario(key, mapInfo.scenarios[key], winFlags, thresholds, filteredGlobal, opts);
    scenarios[key] = res;
    list.push(res);
  }

  // Map-level error reasons that belong to specific invalid scenarios (e.g. empty-records or json-parse-failed on a map key)
  // are already captured in mapInfo.scenarios[key] via normalizeScenarioValue.

  let overallStatus = 'pass';
  for (const s of list) {
    if (s.gateStatus === 'invalid') overallStatus = 'invalid';
  }
  if (overallStatus !== 'invalid') {
    if (list.some((s) => s.gateStatus !== 'pass')) overallStatus = 'fail';
  }
  if (requireAll && missingCanonical.length > 0) {
    overallStatus = 'invalid';
  }
  if (list.length === 0) {
    overallStatus = 'invalid';
  }

  // Top-level reasonCodes:
  const topReasons = [];
  const topInvalidReasons = [...invalidReasonCodesGlobal];
  for (const s of list) {
    for (const r of s.reasonCodes) if (!topReasons.includes(r) || r === 'ok') {
      if (s.gateStatus === 'pass' && r === 'ok') continue;
      if (!topReasons.includes(r)) topReasons.push(r);
    }
    for (const r of s.invalidReasonCodes) if (!topInvalidReasons.includes(r)) topInvalidReasons.push(r);
  }
  for (const r of allReasonsSet) {
    if (isHardInvalidReason(r) && !topReasons.includes(r)) topReasons.push(r);
  }
  if (requireAll && missingCanonical.length > 0) {
    for (const m of missingCanonical) {
      const mr = 'missing-scenario:' + m;
      if (!topReasons.includes(mr)) topReasons.push(mr);
      if (!topInvalidReasons.includes(mr)) topInvalidReasons.push(mr);
    }
  }
  if (overallStatus === 'invalid' && topReasons.length === 0) {
    topReasons.push('no-valid-scenario-records-provided');
  }
  if (overallStatus === 'fail' && topReasons.length === 0) {
    topReasons.push('threshold-exceeded');
  }

  const result = buildTopLevelResult(
    overallStatus,
    overallStatus === 'pass' && missingCanonical.length === 0 ? [] : topReasons,
    scenarios,
    list,
    winFlags,
    thresholds,
    topInvalidReasons,
    opts.requireAllScenarios !== false,
    missingCanonical,
  );
  // When overallStatus is pass, reasonCodes should be clean (['ok'] or empty with explicit ok summary):
  if (result.gateStatus === 'pass') {
    result.reasonCodes = ['ok'];
  }
  return result;
}

function buildTopLevelResult(gateStatus, reasonCodes, scenarios, list, winFlags, thresholds, invalidReasonCodes, certificateEligible, missingScenariosArg) {
  const missingScenarios = Array.isArray(missingScenariosArg)
    ? missingScenariosArg.slice()
    : Object.keys(GL_GATE_THRESHOLDS).filter((k) => !Object.prototype.hasOwnProperty.call(scenarios, k));
  const allFourEvaluated = missingScenarios.length === 0 && Object.keys(GL_GATE_THRESHOLDS).every((k) => Boolean(scenarios[k]));
  const cleanReasons = dedupe(reasonCodes);
  const cleanInvalid = dedupe(invalidReasonCodes);
  const finalReasonCodes = gateStatus === 'invalid' && cleanReasons.length === 0
    ? ['no-valid-scenario-records-provided']
    : cleanReasons;
  const finalInvalidCodes = gateStatus === 'invalid' && cleanInvalid.length === 0
    ? finalReasonCodes.slice()
    : cleanInvalid;

  const certificate = Boolean(
    certificateEligible === true
    && gateStatus === 'pass'
    && allFourEvaluated
    && list.length === 4
    && list.every((s) => s.pass === true && s.gateStatus === 'pass' && s.statRule === FIXED_STAT_RULE)
    && winFlags.windowValid === true
    && winFlags.chromeLockHeld === true
    && winFlags.uiPassDepthBalanced === true
    && winFlags.wrapperLosslessPass === true,
  );

  return {
    gateStatus,
    pass: gateStatus === 'pass',
    status: gateStatus,
    window: { ...winFlags },
    windowValid: winFlags.windowValid === true,
    thresholds: { ...thresholds },
    officialThresholds: { ...GL_GATE_THRESHOLDS },
    reasonCodes: finalReasonCodes,
    invalidReasonCodes: finalInvalidCodes,
    scenarios,
    byScenario: scenarios,
    scenariosEvaluated: list,
    evaluatedScenarioKeys: list.map((s) => s.scenario),
    missingScenarios,
    allFourScenariosEvaluated: allFourEvaluated,
    fullM1FourScenarioCertificate: certificate,
  };
}

export default evaluateGlGates;
