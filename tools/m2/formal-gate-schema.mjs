// M2 formal gate report schema (docs/06 §2.3/§4/§8 M2, docs/01 INV-20).
// Pure JS / browser-free: no node:* imports, no DOM access, no file writes.
//
// The schema is the strict, canonical report shape for an M2 formal window
// report (`audit-m2-formal-gate-report/1`). It binds:
//   - outerMeta windowValid (§4.3 clean-window protocol, recomputed by the
//     evaluator via evaluateCleanWindow; self-reported windowValid is never
//     trusted on its own);
//   - coldDeck dual-caliber distributions (frameMs / wallToSettled median+p95,
//     syncMs, rowT, native Chrome reference distribution);
//   - P0 snapshot/events verdicts with onlyReference/onlyAdapted/compared/
//     truncated disclosure (docs/06 §2.1);
//   - pageErrors safety sweep (pageerror=0, non-favicon 404=0, unhandled
//     rejection=0, no white screen/crash; missing = unknown, never green);
//   - circuitDrill (1s > 5 L3 pin, zero IR retries while pinned, offscreen
//     unpin, O(changed-slots) probe; docs/06 §8.2);
//   - env manifest (Chrome full version, GPU renderer, bundle sha256, git SHA,
//     wasm sha; docs/06 §2.4.2/§4.1.4);
//   - evidenceLayers (measured / estimatedOrInference / unverified);
//   - intervalRuling ((20, 25] / (40, 50] upper-edge requires an explicit
//     upper-edge-pass flag + approver + DECISIONS reference; > 25 / > 50 is
//     always No-Go; docs/06 §2.3);
//   - disclosure of the known-random DOM region (#floaters child-subtree) and
//     the wall-clock live fields (battleState.timerText / hudState.timeText).
//
// Thresholds are locked in this module (M2_THRESHOLDS) and never relaxed.
// `src/perf-gate/evaluator.mjs` only owns M1_THRESHOLDS; M2 keeps its own
// frozen thresholds here so the schema and evaluator reference one source.
//
// Numeric interval boundary rule (docs/06 §2.3, "下沿为承诺目标、上沿为可接受
// 门槛"):
//   - worst = max(median, p95) of the reported distribution;
//   - worst <= target (20 / 40)              -> 'target-pass' (inclusive);
//   - target < worst <= upper (25 / 50)      -> 'upper-edge' (open at target,
//                                               closed at upper), only accepted
//                                               with explicit upper-edge-pass;
//   - worst > upper                          -> 'no-go' (never accepted).

import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../m1/formal-gate-schema.mjs';
import { M2_GAMES } from './trajectories.mjs';

export const M2_FORMAL_SCHEMA_VERSION = 'audit-m2-formal-gate-report/1';
export const M2_FORMAL_REPORT_KIND = 'audit-m2-formal-gate-report';
export const M2_FORMAL_MILESTONE = 'M2';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export const M2_THRESHOLDS = deepFreeze({
  frameMs: { target: 20, upper: 25 },
  wallToSettled: { target: 40, upper: 50 },
});

export const M2_INTERVAL_ZONES = Object.freeze({
  targetPass: 'target-pass',
  upperEdge: 'upper-edge',
  noGo: 'no-go',
});

export const M2_FORMAL_GATE_IDS = deepFreeze({
  windowValid: 'm2-window-valid',
  coldDeckFrameMs: 'cold-deck-frame-ms',
  coldDeckWallToSettled: 'cold-deck-wall-to-settled',
  coldDeckDisclosure: 'cold-deck-disclosure',
  intervalRuling: 'interval-ruling',
  p0Snapshot: 'p0-snapshot',
  p0Events: 'p0-events',
  pageErrorsSweep: 'page-errors-sweep',
  circuitL3Pin: 'circuit-l3-pin',
  circuitIrRetryZero: 'circuit-ir-retry-zero',
  circuitOffscreenUnpin: 'circuit-offscreen-unpin',
  circuitProbeComplexity: 'circuit-probe-complexity',
  envManifest: 'env-manifest',
  evidenceLayers: 'evidence-layers',
  disclosureDeclared: 'disclosure-declared',
});

export const M2_GATE_IDS = M2_FORMAL_GATE_IDS;

export const M2_FORMAL_REQUIRED_OUTER_META_FIELDS = Object.freeze([
  ...M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
]);

export const M2_FORMAL_EVIDENCE_LAYER_KEYS = Object.freeze([
  'measured',
  'estimatedOrInference',
  'unverified',
]);

export const M2_FORMAL_GAMES = Object.freeze([...M2_GAMES]);
const M2_FORMAL_GAME_SET = new Set(M2_FORMAL_GAMES);
export const M2_FORMAL_PREFERRED_GAMES = Object.freeze(['clash-royale', 'boxhead']);

// The only ignored DOM region admitted by the formal P0 caliber (M310 caliber:
// random-dice AI demo floater pool, child subtree only; node itself compared,
// raw trace preserved, geometry tolerance stays zero).
export const M2_FORMAL_REQUIRED_REGION = Object.freeze({
  gameId: 'random-dice',
  selector: '#floaters',
  scope: 'child-subtree',
});

// The only wall-clock live fields admitted by the formal P0 caliber
// (M281: clash battleState.timerText, boxhead hudState.timeText; zombiesText
// and every other field stay compared).
export const M2_FORMAL_REQUIRED_LIVE_FIELDS = Object.freeze([
  Object.freeze({ probe: 'battleState', field: 'timerText' }),
  Object.freeze({ probe: 'hudState', field: 'timeText' }),
]);

export const M2_FORMAL_ENV_RULES = deepFreeze({
  osPlatform: 'win32',
  chromeMajor: 159,
  chromeVersionPattern: /^\d+\.\d+\.\d+\.\d+$/,
  gpuRequiredSubstrings: ['AMD', 'D3D11'],
  // Matched case-insensitively by the evaluator (e.g. 'Linux' from a remote
  // reference box must be caught as well as the lowercase list entry).
  gpuForbiddenSubstrings: ['SwiftShader', 'linux', 'LLVMPipe', 'Vulkan'],
  gitShaPattern: /^[0-9a-fA-F]{40}$/,
  sha256Pattern: /^[0-9a-fA-F]{64}$/,
});

export const M2_FORMAL_CIRCUIT_RULES = Object.freeze({
  windowMs: 1000,
  pinThreshold: 5,
  pinAtFallbackOrdinal: 6,
  minL3Fallbacks: 6,
  complexityLabel: 'O(changed-slots)',
  minProbePoints: 3,
});

const VERIFIED_FIELDS = [
  'schemaVersion',
  'kind',
  'milestone',
  'generatedAt',
  'windowValid',
  'exclusiveWindow',
  'outerMeta',
  ...M2_FORMAL_REQUIRED_OUTER_META_FIELDS.map((key) => `outerMeta.${key}`),
  'outerMeta.lockHeldThroughoutOuterRun',
  'outerMeta.probes.preWindow',
  'outerMeta.probes.preWindow.pass',
  'outerMeta.probes.preWindow.ratioValues',
  'outerMeta.probes.postWindow',
  'outerMeta.probes.postWindow.pass',
  'outerMeta.probes.postWindow.ratioValues',
  'outerMeta.probes.preLock',
  'outerMeta.probes.preLock.pass',
  'outerMeta.probes.preLock.maxDeviationPct',
  'outerMeta.probes.preLock.ratioValues',
  'outerMeta.postDriftRatio',
  'outerMeta.inLockPostDriftRatio',
  'outerMeta.outerPostDriftRatio',
  'outerMeta.sampleCounts.cold-deck',
  'outerMeta.sampleCounts.cold-battle',
  'outerMeta.sampleCounts.steady-deck',
  'outerMeta.sampleCounts.steady-battle',
  'coldDeck',
  'coldDeck.frameMs',
  'coldDeck.frameMs.median',
  'coldDeck.frameMs.p95',
  'coldDeck.wallToSettled',
  'coldDeck.wallToSettled.median',
  'coldDeck.wallToSettled.p95',
  'coldDeck.syncMs',
  'coldDeck.rowT',
  'coldDeck.nativeDist',
  'coldDeck.nativeDist.frameMs',
  'coldDeck.nativeDist.frameMs.median',
  'coldDeck.nativeDist.frameMs.p95',
  'coldDeck.nativeDist.wallToSettled',
  'coldDeck.nativeDist.wallToSettled.median',
  'coldDeck.nativeDist.wallToSettled.p95',
  'p0',
  'p0.games',
  'p0.snapshot',
  'p0.snapshot.ignoreRects',
  'p0.snapshot.compared',
  'p0.snapshot.passed',
  'p0.snapshot.onlyReference',
  'p0.snapshot.onlyAdapted',
  'p0.snapshot.truncated',
  'p0.events',
  'p0.events.compared',
  'p0.events.passed',
  'p0.events.truncated',
  'pageErrors',
  'pageErrors.perGame',
  'pageErrors.perGame.gameId',
  'pageErrors.perGame.measured',
  'pageErrors.perGame.pageErrors',
  'pageErrors.perGame.nonFavicon404',
  'pageErrors.perGame.unhandledRejections',
  'pageErrors.perGame.whiteScreens',
  'pageErrors.perGame.crashes',
  'pageErrors.pageErrorsTotal',
  'pageErrors.nonFavicon404Total',
  'pageErrors.unhandledRejectionsTotal',
  'pageErrors.whiteScreenCount',
  'pageErrors.crashCount',
  'pageErrors.missingGames',
  'circuitDrill',
  'circuitDrill.windowMs',
  'circuitDrill.pinThreshold',
  'circuitDrill.l3FallbackCount',
  'circuitDrill.pinnedToL3',
  'circuitDrill.pinnedAtFallback',
  'circuitDrill.irAttemptsWhilePinned',
  'circuitDrill.offscreenUnpinVerified',
  'circuitDrill.pinnedAfterOffscreen',
  'circuitDrill.probeComplexity',
  'circuitDrill.probeComplexity.complexity',
  'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame',
  'circuitDrill.probeComplexity.changedSlotsCounts',
  'circuitDrill.probeComplexity.probeIterations',
  'env',
  'env.os',
  'env.os.platform',
  'env.chrome',
  'env.chrome.version',
  'env.gpu',
  'env.gpu.renderer',
  'env.git',
  'env.git.sha',
  'env.bundles',
  'env.bundles.runtimeSha256',
  'env.bundles.compatSha256',
  'env.wasm',
  'env.wasm.layoutKernelSha256',
  'env.wasm.fontSha256',
  'evidenceLayers',
  'evidenceLayers.measured',
  'evidenceLayers.estimatedOrInference',
  'evidenceLayers.unverified',
  'intervalRuling',
  'intervalRuling.frameMs',
  'intervalRuling.frameMs.zone',
  'intervalRuling.frameMs.upperEdgePass',
  'intervalRuling.frameMs.approvedBy',
  'intervalRuling.frameMs.decisionRef',
  'intervalRuling.wallToSettled',
  'intervalRuling.wallToSettled.zone',
  'intervalRuling.wallToSettled.upperEdgePass',
  'intervalRuling.wallToSettled.approvedBy',
  'intervalRuling.wallToSettled.decisionRef',
  'disclosure',
  'disclosure.ignoreRects',
  'disclosure.regions',
  'disclosure.regions.gameId',
  'disclosure.regions.selector',
  'disclosure.regions.scope',
  'disclosure.liveFields',
  'disclosure.liveFields.probe',
  'disclosure.liveFields.field',
];

export const M2_FORMAL_VERIFIED_FIELDS = Object.freeze(VERIFIED_FIELDS);

const UNREADABLE = Symbol('m2-formal-schema-unreadable');
const MAX_SNAPSHOT_DEPTH = 64;
const SAMPLE_COUNT_BLOCKS = Object.freeze(['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);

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

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeNumber(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isNonWhitespaceString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function readArray(value) {
  try {
    if (!Array.isArray(value)) return { ok: false, reason: 'not-array' };
    const len = value.length;
    if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) return { ok: false, reason: 'bad-length' };
    const items = [];
    for (let i = 0; i < len; i += 1) {
      const item = safeGet(value, i);
      if (item === UNREADABLE) return { ok: false, reason: 'unreadable' };
      items.push(item);
    }
    return { ok: true, len, items };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function describe(value) {
  if (value === UNREADABLE) return '[unreadable]';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'symbol') return 'symbol';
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

function requireExactString(obj, key, expected, err) {
  const field = requireField(obj, key, key, err);
  if (!field) return;
  if (typeof field.value !== 'string') {
    err(key, 'invalid-type', `${key} 必须为字符串（收到 ${describe(field.value)}）`);
    return;
  }
  if (field.value !== expected) {
    err(key, 'invalid-value', `${key} 必须等于 ${JSON.stringify(expected)}（收到 ${JSON.stringify(field.value)}）`);
  }
}

function requireStrictTrue(obj, key, err) {
  const field = requireField(obj, key, key, err);
  if (!field) return;
  if (field.value !== true) {
    err(key, typeof field.value === 'boolean' ? 'invalid-value' : 'invalid-type', `${key} 必须为布尔 true（正式窗强制）`);
  }
}

function requireBoolean(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return false;
  if (typeof field.value !== 'boolean') {
    err(path, 'invalid-type', `${path} 必须为布尔值（收到 ${describe(field.value)}）`);
    return false;
  }
  return true;
}

function requireStrictBooleanValue(obj, key, path, expected, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  if (typeof field.value !== 'boolean') {
    err(path, 'invalid-type', `${path} 必须为布尔值（收到 ${describe(field.value)}）`);
    return;
  }
  if (field.value !== expected) {
    err(path, 'invalid-value', `${path} 必须为布尔 ${expected}（正式窗强制，收到 ${field.value}）`);
  }
}

function requireNumber(obj, key, path, predicate, typeDesc, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return false;
  if (!predicate(field.value)) {
    err(path, 'invalid-type', `${path} 必须为${typeDesc}（收到 ${describe(field.value)}）`);
    return false;
  }
  return true;
}

function requireString(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return false;
  if (!isNonEmptyString(field.value)) {
    err(path, 'invalid-type', `${path} 必须为非空字符串（收到 ${describe(field.value)}）`);
    return false;
  }
  return true;
}

function requireZero(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  if (!isNonNegativeInteger(field.value)) {
    err(path, 'invalid-type', `${path} 必须为非负整数（收到 ${describe(field.value)}）`);
    return;
  }
  if (field.value !== 0) {
    err(path, 'invalid-value', `${path} 必须等于 0（正式窗强制，收到 ${describe(field.value)}）`);
  }
}

function requireMatchedPattern(obj, key, path, pattern, label, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return;
  if (typeof field.value !== 'string') {
    err(path, 'invalid-type', `${path} 必须为字符串（收到 ${describe(field.value)}）`);
    return;
  }
  if (!pattern.test(field.value)) {
    err(path, 'invalid-value', `${path} 必须为${label}（收到 ${JSON.stringify(field.value)}）`);
  }
}

// ---------------------------------------------------------------------------
// Fail-closed single-read snapshot.
//
// Every own field of the input report is read exactly once (getters included)
// into a fresh null-prototype tree before any validation or gate evaluation.
// This prevents a stateful getter from returning a schema-valid value on the
// first read and a gate-passing value on the next (or vice versa), prevents
// prototype-inherited fields from masquerading as report data, and guarantees
// the evaluator never mutates the caller's object.
// ---------------------------------------------------------------------------

function snapshotValue(input) {
  const snapshotErrors = [];
  const pushError = (path, code, message) => snapshotErrors.push({ path: path || '$', code, message });
  const stack = new WeakSet();

  const walk = (value, path, depth) => {
    if (value === UNREADABLE) return UNREADABLE;
    if (value === null) return null;
    const type = typeof value;
    if (type !== 'object') return value;
    if (depth > MAX_SNAPSHOT_DEPTH) {
      pushError(path, 'too-deep', `${path || '$'} 嵌套超过 ${MAX_SNAPSHOT_DEPTH} 层，拒绝采信`);
      return UNREADABLE;
    }
    if (stack.has(value)) {
      pushError(path, 'circular-reference', `${path || '$'} 存在循环引用，拒绝采信`);
      return UNREADABLE;
    }
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      pushError(path, 'unreadable-field', `${path || '$'} 无法判定数组形态`);
      return UNREADABLE;
    }
    stack.add(value);
    try {
      if (isArr) {
        let len;
        try {
          len = value.length;
        } catch {
          pushError(path, 'unreadable-field', `${path || '$'} length 无法读取`);
          return UNREADABLE;
        }
        if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
          pushError(path, 'invalid-type', `${path || '$'} 数组长度非法`);
          return UNREADABLE;
        }
        const out = [];
        for (let i = 0; i < len; i += 1) {
          const itemPath = `${path}[${i}]`;
          const raw = safeGet(value, i);
          if (raw === UNREADABLE) {
            pushError(itemPath, 'unreadable-field', `${itemPath} 无法读取（getter 抛错）`);
            out.push(UNREADABLE);
          } else {
            out.push(walk(raw, itemPath, depth + 1));
          }
        }
        return out;
      }
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        pushError(path, 'unreadable-field', `${path || '$'} 属性枚举失败（getter/Proxy 抛错）`);
        return UNREADABLE;
      }
      const out = Object.create(null);
      for (const key of keys) {
        const childPath = path ? `${path}.${key}` : String(key);
        const raw = safeGet(value, key);
        if (raw === UNREADABLE) {
          pushError(childPath, 'unreadable-field', `${childPath} 无法读取（getter 抛错）`);
          out[key] = UNREADABLE;
        } else {
          out[key] = walk(raw, childPath, depth + 1);
        }
      }
      return out;
    } finally {
      stack.delete(value);
    }
  };

  const value = walk(input, '', 0);
  return { value, snapshotErrors };
}

/**
 * Snapshot a raw report value once (fail-closed, non-mutating).
 * @param {unknown} report
 * @returns {{ value: unknown, snapshotErrors: Array<{path: string, code: string, message: string}> }}
 */
export function snapshotM2Report(report) {
  return snapshotValue(report);
}

// Lets the evaluator recognize cells the snapshot marked unreadable (throwing
// getter / circular reference / too deep) without ever re-reading the input.
export function isM2SnapshotUnreadable(value) {
  return value === UNREADABLE;
}

// ---------------------------------------------------------------------------
// outerMeta validation (same §4.3 clean-window protocol as M1; the evaluator
// recomputes windowValid independently with evaluateCleanWindow).
// ---------------------------------------------------------------------------

function validateProbe(probes, key, path, err, { requirePass, requireMaxDeviationPct = false }) {
  const field = requireField(probes, key, path, err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err(path, 'invalid-type', `${path} 必须为对象`);
    return;
  }
  const probe = field.value;
  if (requirePass) requireBoolean(probe, 'pass', `${path}.pass`, err);
  else if (hasOwn(probe, 'pass')) requireBoolean(probe, 'pass', `${path}.pass`, err);
  if (requireMaxDeviationPct) {
    requireNumber(probe, 'maxDeviationPct', `${path}.maxDeviationPct`, isFiniteNumber, '有限数值', err);
  }
  const ratioField = requireField(probe, 'ratioValues', `${path}.ratioValues`, err);
  if (!ratioField) return;
  const ratioArray = readArray(ratioField.value);
  if (!ratioArray.ok) {
    err(`${path}.ratioValues`, 'invalid-type', `${path}.ratioValues 必须为数值数组`);
    return;
  }
  if (ratioArray.len === 0) {
    err(`${path}.ratioValues`, 'invalid-value', `${path}.ratioValues 不能为空数组`);
    return;
  }
  for (let i = 0; i < ratioArray.items.length; i += 1) {
    const item = ratioArray.items[i];
    if (!isFiniteNumber(item)) {
      err(`${path}.ratioValues[${i}]`, 'invalid-type', `${path}.ratioValues[${i}] 必须为有限数值（收到 ${describe(item)}）`);
      return;
    }
  }
}

function validateOuterMeta(report, err) {
  const metaField = requireField(report, 'outerMeta', 'outerMeta', err);
  if (!metaField) return;
  const meta = metaField.value;
  if (!isPlainObject(meta)) {
    err('outerMeta', 'invalid-type', 'outerMeta 必须为原始干净窗元数据对象');
    return;
  }

  const boolFields = [
    'drainTimedOut',
    'lockCreatedByWrapper',
    'lockReleased',
    'lockExistsAfterRelease',
    'contextTrackingValid',
    'functionalPass',
    'probesPass',
    'allLoadsOk',
  ];
  for (const key of boolFields) {
    requireBoolean(meta, key, `outerMeta.${key}`, err);
  }

  const countFields = [
    'slotsBeforeLock',
    'preSlotsBeforeLock',
    'preChromeCount',
    'postChromeCount',
    'lockMissingDuringRunCount',
    'foreignChromeMax',
    'scriptExitCode',
    'pageErrorsTotal',
    'contextsOpenAtEnd',
    'openContextsAfterClose',
    'contextLeakMax',
  ];
  for (const key of countFields) {
    requireNumber(meta, key, `outerMeta.${key}`, isNonNegativeInteger, '非负整数', err);
  }
  requireZero(meta, 'postSlotsBeforeRelease', 'outerMeta.postSlotsBeforeRelease', err);
  requireZero(meta, 'outerLockMissingCount', 'outerMeta.outerLockMissingCount', err);
  requireStrictBooleanValue(meta, 'foreignAccountingConsistent', 'outerMeta.foreignAccountingConsistent', true, err);
  requireStrictBooleanValue(meta, 'preLockProbeRequired', 'outerMeta.preLockProbeRequired', true, err);
  requireNumber(meta, 'maxLoadPctObserved', 'outerMeta.maxLoadPctObserved', isNonNegativeNumber, '非负有限数值', err);

  // lockHeldThroughout allows lockHeldThroughoutOuterRun alias; at least one must be boolean.
  const held = readField(meta, 'lockHeldThroughout', 'outerMeta.lockHeldThroughout', err);
  const heldOuter = readField(meta, 'lockHeldThroughoutOuterRun', 'outerMeta.lockHeldThroughoutOuterRun', err);
  let heldValid = false;
  if (held.present && !held.unreadable) {
    if (typeof held.value !== 'boolean') err('outerMeta.lockHeldThroughout', 'invalid-type', 'outerMeta.lockHeldThroughout 必须为布尔值');
    else heldValid = true;
  }
  if (heldOuter.present && !heldOuter.unreadable) {
    if (typeof heldOuter.value !== 'boolean') err('outerMeta.lockHeldThroughoutOuterRun', 'invalid-type', 'outerMeta.lockHeldThroughoutOuterRun 必须为布尔值');
    else heldValid = true;
  }
  if (!heldValid && !held.present && !heldOuter.present) {
    err('outerMeta.lockHeldThroughout', 'missing-field', '缺少 outerMeta.lockHeldThroughout（或 lockHeldThroughoutOuterRun）');
  }

  // post-drift: postDriftRatio single field, or inLockPostDriftRatio + outerPostDriftRatio.
  const postDrift = readField(meta, 'postDriftRatio', 'outerMeta.postDriftRatio', err);
  let postDriftValid = false;
  if (postDrift.present && !postDrift.unreadable) {
    if (isFiniteNumber(postDrift.value) && postDrift.value > 0) postDriftValid = true;
    else err('outerMeta.postDriftRatio', 'invalid-type', 'outerMeta.postDriftRatio 必须为正有限数值');
  }
  const inLockDrift = readField(meta, 'inLockPostDriftRatio', 'outerMeta.inLockPostDriftRatio', err);
  const outerDrift = readField(meta, 'outerPostDriftRatio', 'outerMeta.outerPostDriftRatio', err);
  const checkDriftValue = (field, path) => {
    if (!field.present || field.unreadable) return false;
    if (!(isFiniteNumber(field.value) && field.value > 0)) {
      err(path, 'invalid-type', `${path} 必须为正有限数值（收到 ${describe(field.value)}）`);
      return false;
    }
    return true;
  };
  const inLockValid = checkDriftValue(inLockDrift, 'outerMeta.inLockPostDriftRatio');
  const outerValid = checkDriftValue(outerDrift, 'outerMeta.outerPostDriftRatio');
  if (!postDriftValid) {
    if (!inLockDrift.present && !inLockDrift.unreadable && !inLockValid) {
      err('outerMeta.inLockPostDriftRatio', 'missing-field', '缺少 outerMeta.inLockPostDriftRatio（或 postDriftRatio）');
    }
    if (!outerDrift.present && !outerDrift.unreadable && !outerValid) {
      err('outerMeta.outerPostDriftRatio', 'missing-field', '缺少 outerMeta.outerPostDriftRatio（或 postDriftRatio）');
    }
  }

  const sampleField = requireField(meta, 'sampleCounts', 'outerMeta.sampleCounts', err);
  if (sampleField) {
    if (!isPlainObject(sampleField.value)) {
      err('outerMeta.sampleCounts', 'invalid-type', 'outerMeta.sampleCounts 必须为对象');
    } else {
      for (const block of SAMPLE_COUNT_BLOCKS) {
        requireNumber(
          sampleField.value,
          block,
          `outerMeta.sampleCounts.${block}`,
          isNonNegativeInteger,
          '非负整数',
          err,
        );
      }
    }
  }

  const probesField = requireField(meta, 'probes', 'outerMeta.probes', err);
  if (probesField && !isPlainObject(probesField.value)) {
    err('outerMeta.probes', 'invalid-type', 'outerMeta.probes 必须为对象');
  } else if (probesField) {
    const probes = probesField.value;
    validateProbe(probes, 'preWindow', 'outerMeta.probes.preWindow', err, { requirePass: true });
    validateProbe(probes, 'postWindow', 'outerMeta.probes.postWindow', err, { requirePass: true });
    validateProbe(probes, 'preLock', 'outerMeta.probes.preLock', err, {
      requirePass: false,
      requireMaxDeviationPct: true,
    });
  }
}

// ---------------------------------------------------------------------------
// Section validators.
// ---------------------------------------------------------------------------

function validateDistribution(obj, key, path, err) {
  const field = requireField(obj, key, path, err);
  if (!field) return null;
  const dist = field.value;
  if (!isPlainObject(dist)) {
    err(path, 'invalid-type', `${path} 必须为分布对象（median/p95）`);
    return null;
  }
  const medianF = requireField(dist, 'median', `${path}.median`, err);
  const p95F = requireField(dist, 'p95', `${path}.p95`, err);
  let medianOk = false;
  let p95Ok = false;
  if (medianF) {
    if (!isNonNegativeNumber(medianF.value)) {
      err(`${path}.median`, 'invalid-type', `${path}.median 必须为非负有限数值（收到 ${describe(medianF.value)}）`);
    } else {
      medianOk = true;
    }
  }
  if (p95F) {
    if (!isNonNegativeNumber(p95F.value)) {
      err(`${path}.p95`, 'invalid-type', `${path}.p95 必须为非负有限数值（收到 ${describe(p95F.value)}）`);
    } else {
      p95Ok = true;
    }
  }
  if (medianOk && p95Ok && medianF.value > p95F.value) {
    err(path, 'invalid-order', `${path} 分布乱序：median=${medianF.value} 不能大于 p95=${p95F.value}`);
  }
  if (hasOwn(dist, 'samples')) {
    const samplesF = readField(dist, 'samples', `${path}.samples`, err);
    if (samplesF && samplesF.present && !samplesF.unreadable) {
      const arr = readArray(samplesF.value);
      if (!arr.ok) {
        err(`${path}.samples`, 'invalid-type', `${path}.samples 必须为非负有限数值数组`);
      } else if (arr.len === 0) {
        err(`${path}.samples`, 'invalid-value', `${path}.samples 不能为空数组`);
      } else {
        for (let i = 0; i < arr.items.length; i += 1) {
          if (!isNonNegativeNumber(arr.items[i])) {
            err(`${path}.samples[${i}]`, 'invalid-type', `${path}.samples[${i}] 必须为非负有限数值（收到 ${describe(arr.items[i])}）`);
            break;
          }
        }
      }
    }
  }
  return dist;
}

function validateColdDeck(report, err) {
  const field = requireField(report, 'coldDeck', 'coldDeck', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('coldDeck', 'invalid-type', 'coldDeck 必须为对象');
    return;
  }
  const cd = field.value;
  validateDistribution(cd, 'frameMs', 'coldDeck.frameMs', err);
  validateDistribution(cd, 'wallToSettled', 'coldDeck.wallToSettled', err);
  requireNumber(cd, 'syncMs', 'coldDeck.syncMs', isNonNegativeNumber, '非负有限数值', err);
  requireNumber(cd, 'rowT', 'coldDeck.rowT', isNonNegativeNumber, '非负有限数值', err);

  const nativeField = requireField(cd, 'nativeDist', 'coldDeck.nativeDist', err);
  if (nativeField) {
    if (!isPlainObject(nativeField.value)) {
      err('coldDeck.nativeDist', 'invalid-type', 'coldDeck.nativeDist 必须为原生 Chrome 参考分布对象');
    } else {
      const nd = nativeField.value;
      validateDistribution(nd, 'frameMs', 'coldDeck.nativeDist.frameMs', err);
      validateDistribution(nd, 'wallToSettled', 'coldDeck.nativeDist.wallToSettled', err);
      for (const optKey of ['syncMs', 'rowT']) {
        if (!hasOwn(nd, optKey)) continue;
        const f = readField(nd, optKey, `coldDeck.nativeDist.${optKey}`, err);
        if (f && f.present && !f.unreadable && !isNonNegativeNumber(f.value)) {
          err(`coldDeck.nativeDist.${optKey}`, 'invalid-type', `coldDeck.nativeDist.${optKey} 必须为非负有限数值（收到 ${describe(f.value)}）`);
        }
      }
    }
  }
}

function validateP0Pair(section, path, err, kind) {
  const comparedF = requireField(section, 'compared', `${path}.compared`, err);
  if (comparedF) {
    if (!isNonNegativeInteger(comparedF.value)) {
      err(`${path}.compared`, 'invalid-type', `${path}.compared 必须为非负整数（收到 ${describe(comparedF.value)}）`);
    } else if (comparedF.value === 0) {
      err(`${path}.compared`, 'invalid-value', `${path}.compared 必须 > 0（0 对比不得判绿）`);
    }
  }
  const passedF = requireField(section, 'passed', `${path}.passed`, err);
  let passedOk = false;
  if (passedF) {
    if (!isNonNegativeInteger(passedF.value)) {
      err(`${path}.passed`, 'invalid-type', `${path}.passed 必须为非负整数（收到 ${describe(passedF.value)}）`);
    } else {
      passedOk = true;
    }
  }
  if (comparedF && passedF && isNonNegativeInteger(comparedF.value) && passedOk && passedF.value > comparedF.value) {
    err(`${path}.passed`, 'invalid-value', `${path}.passed=${passedF.value} 不能大于 compared=${comparedF.value}`);
  }
  const truncatedF = requireField(section, 'truncated', `${path}.truncated`, err);
  if (truncatedF && !isNonNegativeInteger(truncatedF.value)) {
    err(`${path}.truncated`, 'invalid-type', `${path}.truncated 必须为非负整数（收到 ${describe(truncatedF.value)}）`);
  }
  if (kind === 'snapshot') {
    requireStrictBooleanValue(section, 'ignoreRects', `${path}.ignoreRects`, false, err);
    for (const key of ['onlyReference', 'onlyAdapted']) {
      requireNumber(section, key, `${path}.${key}`, isNonNegativeInteger, '非负整数', err);
    }
  }
}

function validateP0(report, err) {
  const field = requireField(report, 'p0', 'p0', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('p0', 'invalid-type', 'p0 必须为对象');
    return;
  }
  const p0 = field.value;

  const gamesField = requireField(p0, 'games', 'p0.games', err);
  if (gamesField) {
    const arr = readArray(gamesField.value);
    if (!arr.ok) {
      err('p0.games', 'invalid-type', 'p0.games 必须为游戏 ID 字符串数组');
    } else if (arr.len === 0) {
      err('p0.games', 'invalid-value', 'p0.games 不能为空数组');
    } else {
      const seen = new Set();
      for (let i = 0; i < arr.items.length; i += 1) {
        const g = arr.items[i];
        if (!isNonEmptyString(g)) {
          err(`p0.games[${i}]`, 'invalid-type', `p0.games[${i}] 必须为非空字符串（收到 ${describe(g)}）`);
          continue;
        }
        if (!M2_FORMAL_GAME_SET.has(g)) {
          err(`p0.games[${i}]`, 'invalid-value', `p0.games[${i}] 必须是 M2 九款受检游戏之一（收到 ${JSON.stringify(g)}）`);
        }
        if (seen.has(g)) {
          err(`p0.games[${i}]`, 'duplicate-value', `p0.games 重复登记游戏 ${JSON.stringify(g)}`);
        }
        seen.add(g);
      }
      for (const req of M2_FORMAL_PREFERRED_GAMES) {
        if (!seen.has(req)) {
          err('p0.games', 'missing-field', `p0.games 必须包含 M2 首选游戏 ${JSON.stringify(req)}（docs/06 §8 M2 Go 硬门）`);
        }
      }
    }
  }

  const snapField = requireField(p0, 'snapshot', 'p0.snapshot', err);
  if (snapField) {
    if (!isPlainObject(snapField.value)) err('p0.snapshot', 'invalid-type', 'p0.snapshot 必须为对象');
    else validateP0Pair(snapField.value, 'p0.snapshot', err, 'snapshot');
  }
  const eventsField = requireField(p0, 'events', 'p0.events', err);
  if (eventsField) {
    if (!isPlainObject(eventsField.value)) err('p0.events', 'invalid-type', 'p0.events 必须为对象');
    else validateP0Pair(eventsField.value, 'p0.events', err, 'events');
  }
}

const PAGE_ERROR_PER_GAME_FIELDS = Object.freeze([
  'pageErrors',
  'nonFavicon404',
  'unhandledRejections',
  'whiteScreens',
  'crashes',
]);

const PAGE_ERROR_TOTAL_FIELDS = Object.freeze([
  ['pageErrorsTotal', 'pageErrors'],
  ['nonFavicon404Total', 'nonFavicon404'],
  ['unhandledRejectionsTotal', 'unhandledRejections'],
  ['whiteScreenCount', 'whiteScreens'],
  ['crashCount', 'crashes'],
]);

function validatePageErrors(report, err) {
  const field = requireField(report, 'pageErrors', 'pageErrors', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('pageErrors', 'invalid-type', 'pageErrors 必须为对象');
    return;
  }
  const pe = field.value;

  const perGameF = requireField(pe, 'perGame', 'pageErrors.perGame', err);
  if (perGameF) {
    const arr = readArray(perGameF.value);
    if (!arr.ok) {
      err('pageErrors.perGame', 'invalid-type', 'pageErrors.perGame 必须为九款游戏巡检条目数组');
    } else {
      const seen = new Set();
      for (let i = 0; i < arr.items.length; i += 1) {
        const entry = arr.items[i];
        const entryPath = `pageErrors.perGame[${i}]`;
        if (!isPlainObject(entry)) {
          err(entryPath, 'invalid-type', `${entryPath} 必须为对象`);
          continue;
        }
        const gameField = requireField(entry, 'gameId', `${entryPath}.gameId`, err);
        if (gameField) {
          if (!isNonEmptyString(gameField.value)) {
            err(`${entryPath}.gameId`, 'invalid-type', `${entryPath}.gameId 必须为非空字符串（收到 ${describe(gameField.value)}）`);
          } else {
            if (!M2_FORMAL_GAME_SET.has(gameField.value)) {
              err(`${entryPath}.gameId`, 'invalid-value', `${entryPath}.gameId 必须是 M2 九款受检游戏之一（收到 ${JSON.stringify(gameField.value)}）`);
            }
            if (seen.has(gameField.value)) {
              err(`${entryPath}.gameId`, 'duplicate-value', `pageErrors.perGame 重复登记游戏 ${JSON.stringify(gameField.value)}`);
            }
            seen.add(gameField.value);
          }
        }
        requireBoolean(entry, 'measured', `${entryPath}.measured`, err);
        for (const key of PAGE_ERROR_PER_GAME_FIELDS) {
          requireNumber(entry, key, `${entryPath}.${key}`, isNonNegativeInteger, '非负整数', err);
        }
      }
      for (const gameId of M2_FORMAL_GAMES) {
        if (!seen.has(gameId)) {
          err('pageErrors.perGame', 'missing-game', `pageErrors.perGame 缺少游戏 ${JSON.stringify(gameId)} 的巡检记录（missing 视为 unknown，不判绿）`);
        }
      }
    }
  }

  for (const [totalKey] of PAGE_ERROR_TOTAL_FIELDS) {
    requireNumber(pe, totalKey, `pageErrors.${totalKey}`, isNonNegativeInteger, '非负整数', err);
  }

  const missingF = requireField(pe, 'missingGames', 'pageErrors.missingGames', err);
  if (missingF) {
    const arr = readArray(missingF.value);
    if (!arr.ok) {
      err('pageErrors.missingGames', 'invalid-type', 'pageErrors.missingGames 必须为游戏 ID 字符串数组（无缺失时为 []）');
    } else {
      const seenMissing = new Set();
      for (let i = 0; i < arr.items.length; i += 1) {
        const g = arr.items[i];
        if (!isNonEmptyString(g)) {
          err(`pageErrors.missingGames[${i}]`, 'invalid-type', `pageErrors.missingGames[${i}] 必须为非空字符串（收到 ${describe(g)}）`);
          continue;
        }
        if (!M2_FORMAL_GAME_SET.has(g)) {
          err(`pageErrors.missingGames[${i}]`, 'invalid-value', `pageErrors.missingGames[${i}] 必须是 M2 九款受检游戏之一（收到 ${JSON.stringify(g)}）`);
        }
        if (seenMissing.has(g)) {
          err(`pageErrors.missingGames[${i}]`, 'duplicate-value', `pageErrors.missingGames 重复登记 ${JSON.stringify(g)}`);
        }
        seenMissing.add(g);
      }
    }
  }
}

function validateCircuitDrill(report, err) {
  const field = requireField(report, 'circuitDrill', 'circuitDrill', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('circuitDrill', 'invalid-type', 'circuitDrill 必须为对象');
    return;
  }
  const cd = field.value;
  const rules = M2_FORMAL_CIRCUIT_RULES;

  if (requireNumber(cd, 'windowMs', 'circuitDrill.windowMs', isNonNegativeInteger, '非负整数', err)) {
    const v = safeGet(cd, 'windowMs');
    if (v !== rules.windowMs) err('circuitDrill.windowMs', 'invalid-value', `circuitDrill.windowMs 必须等于 ${rules.windowMs}（1 秒熔断窗，收到 ${describe(v)}）`);
  }
  if (requireNumber(cd, 'pinThreshold', 'circuitDrill.pinThreshold', isNonNegativeInteger, '非负整数', err)) {
    const v = safeGet(cd, 'pinThreshold');
    if (v !== rules.pinThreshold) err('circuitDrill.pinThreshold', 'invalid-value', `circuitDrill.pinThreshold 必须等于 ${rules.pinThreshold}（>5 次熔断，收到 ${describe(v)}）`);
  }
  requireNumber(cd, 'l3FallbackCount', 'circuitDrill.l3FallbackCount', isNonNegativeInteger, '非负整数', err);
  requireBoolean(cd, 'pinnedToL3', 'circuitDrill.pinnedToL3', err);
  requireNumber(cd, 'pinnedAtFallback', 'circuitDrill.pinnedAtFallback', isNonNegativeInteger, '非负整数', err);
  requireNumber(cd, 'irAttemptsWhilePinned', 'circuitDrill.irAttemptsWhilePinned', isNonNegativeInteger, '非负整数', err);
  requireBoolean(cd, 'offscreenUnpinVerified', 'circuitDrill.offscreenUnpinVerified', err);
  requireBoolean(cd, 'pinnedAfterOffscreen', 'circuitDrill.pinnedAfterOffscreen', err);

  const probeF = requireField(cd, 'probeComplexity', 'circuitDrill.probeComplexity', err);
  if (!probeF) return;
  if (!isPlainObject(probeF.value)) {
    err('circuitDrill.probeComplexity', 'invalid-type', 'circuitDrill.probeComplexity 必须为对象');
    return;
  }
  const probe = probeF.value;
  const complexityF = requireField(probe, 'complexity', 'circuitDrill.probeComplexity.complexity', err);
  if (complexityF) {
    if (typeof complexityF.value !== 'string') {
      err('circuitDrill.probeComplexity.complexity', 'invalid-type', `circuitDrill.probeComplexity.complexity 必须为字符串（收到 ${describe(complexityF.value)}）`);
    } else if (complexityF.value !== rules.complexityLabel) {
      err('circuitDrill.probeComplexity.complexity', 'invalid-value', `circuitDrill.probeComplexity.complexity 必须等于 ${JSON.stringify(rules.complexityLabel)}（收到 ${JSON.stringify(complexityF.value)}）`);
    }
  }
  requireStrictBooleanValue(probe, 'wholeTreeSignaturePerFrame', 'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame', false, err);

  const countsF = requireField(probe, 'changedSlotsCounts', 'circuitDrill.probeComplexity.changedSlotsCounts', err);
  let countsValid = false;
  let countsLen = -1;
  if (countsF) {
    const arr = readArray(countsF.value);
    if (!arr.ok) {
      err('circuitDrill.probeComplexity.changedSlotsCounts', 'invalid-type', 'circuitDrill.probeComplexity.changedSlotsCounts 必须为非负整数数组');
    } else if (arr.len < rules.minProbePoints) {
      err('circuitDrill.probeComplexity.changedSlotsCounts', 'invalid-value', `circuitDrill.probeComplexity.changedSlotsCounts 至少需要 ${rules.minProbePoints} 个测点（含 0 静态测点），收到 ${arr.len}`);
    } else {
      countsValid = true;
      countsLen = arr.len;
      let prev = null;
      for (let i = 0; i < arr.items.length; i += 1) {
        const v = arr.items[i];
        if (!isNonNegativeInteger(v)) {
          err(`circuitDrill.probeComplexity.changedSlotsCounts[${i}]`, 'invalid-type', `circuitDrill.probeComplexity.changedSlotsCounts[${i}] 必须为非负整数（收到 ${describe(v)}）`);
          countsValid = false;
          break;
        }
        if (i === 0 && v !== 0) {
          err('circuitDrill.probeComplexity.changedSlotsCounts[0]', 'invalid-value', `changedSlotsCounts 首个测点必须为 0（静止组件增量=0），收到 ${v}`);
        }
        if (prev !== null && v <= prev) {
          err(`circuitDrill.probeComplexity.changedSlotsCounts[${i}]`, 'invalid-order', `changedSlotsCounts 必须严格递增（乱序/重复：${prev} -> ${v}）`);
        }
        prev = v;
      }
    }
  }

  const iterF = requireField(probe, 'probeIterations', 'circuitDrill.probeComplexity.probeIterations', err);
  if (iterF) {
    const arr = readArray(iterF.value);
    if (!arr.ok) {
      err('circuitDrill.probeComplexity.probeIterations', 'invalid-type', 'circuitDrill.probeComplexity.probeIterations 必须为非负整数数组');
    } else {
      if (countsValid && countsLen >= 0 && arr.len !== countsLen) {
        err('circuitDrill.probeComplexity.probeIterations', 'invalid-value', `probeIterations 长度 ${arr.len} 必须与 changedSlotsCounts 长度 ${countsLen} 一致`);
      }
      for (let i = 0; i < arr.items.length; i += 1) {
        if (!isNonNegativeInteger(arr.items[i])) {
          err(`circuitDrill.probeComplexity.probeIterations[${i}]`, 'invalid-type', `circuitDrill.probeComplexity.probeIterations[${i}] 必须为非负整数（收到 ${describe(arr.items[i])}）`);
          break;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// M340 `circuit-drill/1` → M339 flat `circuitDrill` adapter.
//
// `buildCircuitDrillSection()` in tools/m2/circuit-drill.mjs emits a nested
// section (`{schemaVersion:'circuit-drill/1', summary, config, drill, probe,
// windowDrill, browser, checks, fieldNotes}`) whose field names differ from
// this schema's canonical flat `circuitDrill` node. This pure, read-only,
// fail-closed adapter maps a fully green node + window drill section into the
// flat node:
//   windowMs          <- config.windowMs
//   pinThreshold      <- config.pinThreshold
//   l3FallbackCount   <- drill.forcedL3Events.length
//   pinnedToL3        <- drill.firstPinnedIndex !== null
//   pinnedAtFallback  <- drill.firstPinnedIndex
//   irAttemptsWhilePinned <- drill.pinnedPhase.irAttemptsDelta
//   offscreenUnpinVerified <- drill.offscreen.detachResult &&
//                             drill.offscreen.stateAfterDetachNull &&
//                             remount re-armed (tier 1 && changed) &&
//                             node checks offscreen-detach-unpins /
//                             offscreen-metrics-reset / remount-recovers-l1 /
//                             remount-window-clean all ok
//   pinnedAfterOffscreen   <- false (only once the unpin above is verified)
//   probeComplexity.complexity <- 'O(changed-slots)' (only when the node
//                             checks probe-static-zero-visits /
//                             probe-emitted-equals-changed / probe-linear-visits
//                             are all ok and probe.staticChangedSlotsZeroVisits)
//   probeComplexity.wholeTreeSignaturePerFrame <- false (only under the same
//                             probe-static-zero-visits assertion: 0 changed
//                             slots => 0 visits, so no per-frame whole-tree scan)
//   probeComplexity.changedSlotsCounts <- probe.rows[].changedSlots
//   probeComplexity.probeIterations    <- probe.rows[].strideVisitsPerCall
//
// Returns null (never a fabricated zero/pass) when the section is missing,
// malformed, not `circuit-drill/1`, not fully green (fail-closed drill red,
// skipped probe, degraded window drill), or internally contradictory. The
// browser arm is never promoted to a pass: only `not-run` (ok=false) or a
// genuinely `driven` all-green arm is accepted, and neither is represented in
// the flat node (the four M339 circuit gates verify the node/fake-clock drill).
// ---------------------------------------------------------------------------

export const M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION = 'circuit-drill/1';

const M340_REQUIRED_NODE_CHECKS = Object.freeze([
  'pin-at-sixth',
  'threshold-boundary-five-not-pinned',
  'circuit-opened-once',
  'window-count-at-pin',
  'pinned-zero-ir-attempts',
  'pinned-updates-blocked',
  'pinned-no-l1-mutation',
  'pinned-sticky',
  'pinned-components-count',
  'circuit-opened-metric-once',
  'offscreen-detach-unpins',
  'offscreen-metrics-reset',
  'remount-recovers-l1',
  'remount-window-clean',
  'probe-static-zero-visits',
  'probe-emitted-equals-changed',
  'probe-linear-visits',
  'fallback-events-by-reason',
]);

const M340_REQUIRED_WINDOW_CHECKS = Object.freeze([
  'window-five-no-pin',
  'window-exact-1000-expires',
  'window-sixth-inside-pins',
  'window-spaced-never-pins',
]);

function readCheckOkMap(list) {
  if (!Array.isArray(list)) return null;
  const map = new Map();
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    const id = safeGet(item, 'id');
    const ok = safeGet(item, 'ok');
    if (typeof id !== 'string' || id.length === 0 || typeof ok !== 'boolean') return null;
    if (map.has(id)) return null;
    map.set(id, ok);
  }
  return map;
}

/**
 * Map an M340 `circuit-drill/1` section to the M339 flat `circuitDrill` node.
 * Pure, read-only, fail-closed; returns null when the section cannot be
 * faithfully mapped to a passing node-level drill.
 * @param {unknown} section
 * @returns {object|null}
 */
export function toM2FormalCircuitSection(section) {
  const { value: snap, snapshotErrors } = snapshotM2Report(section);
  if (snapshotErrors.length > 0) return null;
  if (!isPlainObject(snap)) return null;
  if (safeGet(snap, 'schemaVersion') !== M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION) return null;

  const summary = safeGet(snap, 'summary');
  const config = safeGet(snap, 'config');
  const drill = safeGet(snap, 'drill');
  const probe = safeGet(snap, 'probe');
  const windowDrill = safeGet(snap, 'windowDrill');
  const browser = safeGet(snap, 'browser');
  const checks = safeGet(snap, 'checks');
  if (!isPlainObject(summary) || !isPlainObject(config) || !isPlainObject(drill)) return null;
  if (!isPlainObject(probe) || !isPlainObject(windowDrill) || !isPlainObject(browser)) return null;
  if (!Array.isArray(checks)) return null;

  // Fail-closed: node + window drill must be fully green. summary.ok is
  // nodeOk && windowOk in buildCircuitDrillSection; a failed or skipped
  // drill must never map to a passing flat node.
  if (safeGet(summary, 'ok') !== true
    || safeGet(summary, 'nodeOk') !== true
    || safeGet(summary, 'windowOk') !== true) return null;
  if (safeGet(summary, 'probeSkipped') === true) return null;
  if (safeGet(windowDrill, 'ok') !== true) return null;
  const failedChecks = safeGet(summary, 'failedChecks');
  if (!Array.isArray(failedChecks) || failedChecks.length > 0) return null;
  if (safeGet(probe, 'skipped') === true || safeGet(probe, 'status') === 'skipped') return null;
  if (safeGet(config, 'skipProbe') === true) return null;

  // Browser arm is never read as a pass: 'not-run' must carry ok=false; only
  // a genuinely 'driven' arm with ok=true and all-green checks is accepted.
  const browserStatus = safeGet(browser, 'status');
  const browserOk = safeGet(browser, 'ok');
  if (browserStatus === 'not-run') {
    if (browserOk !== false) return null;
  } else if (browserStatus === 'driven') {
    if (browserOk !== true) return null;
    const browserChecks = safeGet(browser, 'checks');
    if (!Array.isArray(browserChecks) || browserChecks.length === 0) return null;
    for (const c of browserChecks) {
      if (!isPlainObject(c) || safeGet(c, 'ok') !== true) return null;
    }
  } else {
    return null;
  }

  const sectionChecks = readCheckOkMap(checks);
  if (!sectionChecks) return null;
  for (const ok of sectionChecks.values()) {
    if (ok !== true) return null;
  }
  const windowChecks = readCheckOkMap(safeGet(windowDrill, 'checks'));
  if (!windowChecks) return null;
  for (const ok of windowChecks.values()) {
    if (ok !== true) return null;
  }
  for (const id of M340_REQUIRED_NODE_CHECKS) {
    if (sectionChecks.get(id) !== true) return null;
  }
  for (const id of M340_REQUIRED_WINDOW_CHECKS) {
    if (windowChecks.get(id) !== true || sectionChecks.get(id) !== true) return null;
  }

  const windowMs = safeGet(config, 'windowMs');
  const pinThreshold = safeGet(config, 'pinThreshold');
  if (!isNonNegativeInteger(windowMs) || !isNonNegativeInteger(pinThreshold)) return null;

  const forcedEvents = safeGet(drill, 'forcedL3Events');
  if (!Array.isArray(forcedEvents)) return null;
  const firstPinnedIndex = safeGet(drill, 'firstPinnedIndex');
  if (firstPinnedIndex !== null && !isNonNegativeInteger(firstPinnedIndex)) return null;
  const pinnedPhase = safeGet(drill, 'pinnedPhase');
  if (!isPlainObject(pinnedPhase)) return null;
  const irAttemptsWhilePinned = safeGet(pinnedPhase, 'irAttemptsDelta');
  if (!isNonNegativeInteger(irAttemptsWhilePinned)) return null;

  const offscreen = safeGet(drill, 'offscreen');
  const remount = safeGet(drill, 'remount');
  if (!isPlainObject(offscreen) || !isPlainObject(remount)) return null;
  const detachResult = safeGet(offscreen, 'detachResult');
  const stateAfterDetachNull = safeGet(offscreen, 'stateAfterDetachNull');
  const remountTier = safeGet(remount, 'tier');
  const remountChanged = safeGet(remount, 'changed');
  if (typeof detachResult !== 'boolean' || typeof stateAfterDetachNull !== 'boolean') return null;
  if (!isNonNegativeInteger(remountTier) || typeof remountChanged !== 'boolean') return null;
  const offscreenUnpinVerified = detachResult === true
    && stateAfterDetachNull === true
    && remountTier === 1
    && remountChanged === true
    && sectionChecks.get('offscreen-detach-unpins') === true
    && sectionChecks.get('offscreen-metrics-reset') === true
    && sectionChecks.get('remount-recovers-l1') === true
    && sectionChecks.get('remount-window-clean') === true;
  if (offscreenUnpinVerified !== true) return null;

  const rows = safeGet(probe, 'rows');
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (safeGet(probe, 'staticChangedSlotsZeroVisits') !== true) return null;
  if (sectionChecks.get('probe-static-zero-visits') !== true
    || sectionChecks.get('probe-emitted-equals-changed') !== true
    || sectionChecks.get('probe-linear-visits') !== true) return null;
  const changedSlotsCounts = [];
  const probeIterations = [];
  for (const row of rows) {
    if (!isPlainObject(row)) return null;
    const changedSlots = safeGet(row, 'changedSlots');
    const strideVisits = safeGet(row, 'strideVisitsPerCall');
    if (!isNonNegativeInteger(changedSlots) || !isNonNegativeInteger(strideVisits)) return null;
    changedSlotsCounts.push(changedSlots);
    probeIterations.push(strideVisits);
  }

  return {
    windowMs,
    pinThreshold,
    l3FallbackCount: forcedEvents.length,
    pinnedToL3: firstPinnedIndex !== null,
    pinnedAtFallback: firstPinnedIndex,
    irAttemptsWhilePinned,
    offscreenUnpinVerified: true,
    pinnedAfterOffscreen: false,
    probeComplexity: {
      complexity: M2_FORMAL_CIRCUIT_RULES.complexityLabel,
      wholeTreeSignaturePerFrame: false,
      changedSlotsCounts,
      probeIterations,
    },
  };
}

function validateEnv(report, err) {
  const field = requireField(report, 'env', 'env', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('env', 'invalid-type', 'env 必须为环境 manifest 对象');
    return;
  }
  const env = field.value;
  const rules = M2_FORMAL_ENV_RULES;

  const osF = requireField(env, 'os', 'env.os', err);
  if (osF) {
    if (!isPlainObject(osF.value)) err('env.os', 'invalid-type', 'env.os 必须为对象');
    else {
      requireString(osF.value, 'platform', 'env.os.platform', err);
      if (hasOwn(osF.value, 'arch')) requireString(osF.value, 'arch', 'env.os.arch', err);
    }
  }

  const chromeF = requireField(env, 'chrome', 'env.chrome', err);
  if (chromeF) {
    if (!isPlainObject(chromeF.value)) err('env.chrome', 'invalid-type', 'env.chrome 必须为对象');
    else requireMatchedPattern(chromeF.value, 'version', 'env.chrome.version', rules.chromeVersionPattern, '完整四段版本号（major.minor.build.patch）', err);
  }

  const gpuF = requireField(env, 'gpu', 'env.gpu', err);
  if (gpuF) {
    if (!isPlainObject(gpuF.value)) err('env.gpu', 'invalid-type', 'env.gpu 必须为对象');
    else {
      const gpu = gpuF.value;
      const rendererOk = isNonEmptyString(safeGet(gpu, 'renderer'));
      const unmaskedOk = isNonEmptyString(safeGet(gpu, 'unmaskedRenderer'));
      if (!rendererOk && !unmaskedOk) {
        err('env.gpu', 'missing-field', 'env.gpu 至少需要非空 renderer 或 unmaskedRenderer 指纹');
      }
      for (const optKey of ['vendor', 'unmaskedVendor']) {
        if (!hasOwn(gpu, optKey)) continue;
        const f = readField(gpu, optKey, `env.gpu.${optKey}`, err);
        if (f && f.present && !f.unreadable && !isNonEmptyString(f.value)) {
          err(`env.gpu.${optKey}`, 'invalid-type', `env.gpu.${optKey} 必须为非空字符串（收到 ${describe(f.value)}）`);
        }
      }
    }
  }

  const gitF = requireField(env, 'git', 'env.git', err);
  if (gitF) {
    if (!isPlainObject(gitF.value)) err('env.git', 'invalid-type', 'env.git 必须为对象');
    else {
      requireMatchedPattern(gitF.value, 'sha', 'env.git.sha', rules.gitShaPattern, '40 位十六进制 git SHA', err);
      for (const optKey of ['typoraBaselineSha', 'gameSha']) {
        if (!hasOwn(gitF.value, optKey)) continue;
        requireMatchedPattern(gitF.value, optKey, `env.git.${optKey}`, rules.gitShaPattern, '40 位十六进制 git SHA', err);
      }
    }
  }

  const bundlesF = requireField(env, 'bundles', 'env.bundles', err);
  if (bundlesF) {
    if (!isPlainObject(bundlesF.value)) err('env.bundles', 'invalid-type', 'env.bundles 必须为对象');
    else {
      requireMatchedPattern(bundlesF.value, 'runtimeSha256', 'env.bundles.runtimeSha256', rules.sha256Pattern, '64 位十六进制 sha256', err);
      requireMatchedPattern(bundlesF.value, 'compatSha256', 'env.bundles.compatSha256', rules.sha256Pattern, '64 位十六进制 sha256', err);
    }
  }

  const wasmF = requireField(env, 'wasm', 'env.wasm', err);
  if (wasmF) {
    if (!isPlainObject(wasmF.value)) err('env.wasm', 'invalid-type', 'env.wasm 必须为对象');
    else {
      requireMatchedPattern(wasmF.value, 'layoutKernelSha256', 'env.wasm.layoutKernelSha256', rules.sha256Pattern, '64 位十六进制 sha256', err);
      requireMatchedPattern(wasmF.value, 'fontSha256', 'env.wasm.fontSha256', rules.sha256Pattern, '64 位十六进制 sha256', err);
    }
  }
}

function validateEvidenceLayers(report, err) {
  const layersField = requireField(report, 'evidenceLayers', 'evidenceLayers', err);
  if (!layersField) return;
  const layers = layersField.value;
  if (!isPlainObject(layers)) {
    err('evidenceLayers', 'invalid-type', 'evidenceLayers 必须为对象');
    return;
  }
  for (const key of M2_FORMAL_EVIDENCE_LAYER_KEYS) {
    const path = `evidenceLayers.${key}`;
    const field = requireField(layers, key, path, err);
    if (!field) continue;
    const arr = readArray(field.value);
    if (!arr.ok) {
      err(path, 'invalid-type', `${path} 必须为字符串数组`);
      continue;
    }
    if (key === 'measured' && arr.len === 0) {
      err(path, 'invalid-value', `${path} 不能为空数组（正式报告至少需一条实测/代码实证说明）`);
      continue;
    }
    for (let i = 0; i < arr.items.length; i += 1) {
      if (!isNonEmptyString(arr.items[i])) {
        err(path, 'invalid-type', `${path}[${i}] 必须为非空字符串（收到 ${describe(arr.items[i])}）`);
        break;
      }
    }
  }
}

function validateIntervalRulingEntry(section, metric, err) {
  const path = `intervalRuling.${metric}`;
  const field = requireField(section, metric, path, err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err(path, 'invalid-type', `${path} 必须为对象（zone/upperEdgePass）`);
    return;
  }
  const entry = field.value;
  const zoneF = requireField(entry, 'zone', `${path}.zone`, err);
  let zone = null;
  if (zoneF) {
    if (typeof zoneF.value !== 'string') {
      err(`${path}.zone`, 'invalid-type', `${path}.zone 必须为字符串（收到 ${describe(zoneF.value)}）`);
    } else if (!Object.values(M2_INTERVAL_ZONES).includes(zoneF.value)) {
      err(`${path}.zone`, 'invalid-value', `${path}.zone 必须为 ${Object.values(M2_INTERVAL_ZONES).map((z) => JSON.stringify(z)).join('/')} 之一（收到 ${JSON.stringify(zoneF.value)}）`);
    } else {
      zone = zoneF.value;
    }
  }
  const flagF = requireField(entry, 'upperEdgePass', `${path}.upperEdgePass`, err);
  let flag = null;
  if (flagF) {
    if (typeof flagF.value !== 'boolean') {
      err(`${path}.upperEdgePass`, 'invalid-type', `${path}.upperEdgePass 必须为布尔值（收到 ${describe(flagF.value)}）`);
    } else {
      flag = flagF.value;
    }
  }
  let approvedByOk = false;
  if (hasOwn(entry, 'approvedBy')) {
    const f = readField(entry, 'approvedBy', `${path}.approvedBy`, err);
    if (f && f.present && !f.unreadable) {
      if (!isNonWhitespaceString(f.value)) err(`${path}.approvedBy`, 'invalid-type', `${path}.approvedBy 必须为非空字符串（收到 ${describe(f.value)}）`);
      else approvedByOk = true;
    }
  }
  let decisionRefOk = false;
  if (hasOwn(entry, 'decisionRef')) {
    const f = readField(entry, 'decisionRef', `${path}.decisionRef`, err);
    if (f && f.present && !f.unreadable) {
      if (!isNonWhitespaceString(f.value)) err(`${path}.decisionRef`, 'invalid-type', `${path}.decisionRef 必须为非空字符串（收到 ${describe(f.value)}）`);
      else decisionRefOk = true;
    }
  }
  if (flag === true) {
    if (zone !== null && zone !== M2_INTERVAL_ZONES.upperEdge) {
      err(`${path}.upperEdgePass`, 'invalid-value', `${path}.upperEdgePass=true 仅允许 zone=${JSON.stringify(M2_INTERVAL_ZONES.upperEdge)}（收到 zone=${JSON.stringify(zone)}）`);
    }
    if (!approvedByOk) {
      err(`${path}.approvedBy`, 'missing-field', `upperEdgePass=true 时必须显式记录 approvedBy（Chief/用户 DECISIONS 记录）`);
    }
    if (!decisionRefOk) {
      err(`${path}.decisionRef`, 'missing-field', `upperEdgePass=true 时必须显式记录 decisionRef（DECISIONS.md 条目）`);
    }
  }
}

function validateIntervalRuling(report, err) {
  const field = requireField(report, 'intervalRuling', 'intervalRuling', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('intervalRuling', 'invalid-type', 'intervalRuling 必须为对象（frameMs/wallToSettled 上沿裁决）');
    return;
  }
  validateIntervalRulingEntry(field.value, 'frameMs', err);
  validateIntervalRulingEntry(field.value, 'wallToSettled', err);
}

function validateDisclosure(report, err) {
  const field = requireField(report, 'disclosure', 'disclosure', err);
  if (!field) return;
  if (!isPlainObject(field.value)) {
    err('disclosure', 'invalid-type', 'disclosure 必须为对象（regions/liveFields/ignoreRects）');
    return;
  }
  const d = field.value;
  requireStrictBooleanValue(d, 'ignoreRects', 'disclosure.ignoreRects', false, err);

  const regionsF = requireField(d, 'regions', 'disclosure.regions', err);
  if (regionsF) {
    const arr = readArray(regionsF.value);
    if (!arr.ok) {
      err('disclosure.regions', 'invalid-type', 'disclosure.regions 必须为忽略区域声明数组');
    } else {
      const seen = new Set();
      for (let i = 0; i < arr.items.length; i += 1) {
        const item = arr.items[i];
        const p = `disclosure.regions[${i}]`;
        if (!isPlainObject(item)) {
          err(p, 'invalid-type', `${p} 必须为对象`);
          continue;
        }
        const gameIdF = requireField(item, 'gameId', `${p}.gameId`, err);
        const selectorF = requireField(item, 'selector', `${p}.selector`, err);
        const scopeF = requireField(item, 'scope', `${p}.scope`, err);
        let gameId = null;
        let selector = null;
        if (gameIdF) {
          if (!isNonEmptyString(gameIdF.value)) err(`${p}.gameId`, 'invalid-type', `${p}.gameId 必须为非空字符串（收到 ${describe(gameIdF.value)}）`);
          else gameId = gameIdF.value;
        }
        if (selectorF) {
          if (!isNonEmptyString(selectorF.value)) err(`${p}.selector`, 'invalid-type', `${p}.selector 必须为非空字符串（收到 ${describe(selectorF.value)}）`);
          else selector = selectorF.value;
        }
        if (scopeF) {
          if (!isNonEmptyString(scopeF.value)) {
            err(`${p}.scope`, 'invalid-type', `${p}.scope 必须为非空字符串（收到 ${describe(scopeF.value)}）`);
          } else if (scopeF.value !== M2_FORMAL_REQUIRED_REGION.scope) {
            err(`${p}.scope`, 'invalid-value', `${p}.scope 必须等于 ${JSON.stringify(M2_FORMAL_REQUIRED_REGION.scope)}（收到 ${JSON.stringify(scopeF.value)}）`);
          }
        }
        for (const optKey of ['label', 'reason']) {
          if (!hasOwn(item, optKey)) continue;
          const f = readField(item, optKey, `${p}.${optKey}`, err);
          if (f && f.present && !f.unreadable && !isNonEmptyString(f.value)) {
            err(`${p}.${optKey}`, 'invalid-type', `${p}.${optKey} 必须为非空字符串（收到 ${describe(f.value)}）`);
          }
        }
        if (gameId !== null && selector !== null) {
          const key = `${gameId}::${selector}`;
          if (seen.has(key)) err(p, 'duplicate-value', `disclosure.regions 重复声明 ${key}`);
          seen.add(key);
        }
      }
    }
  }

  const liveF = requireField(d, 'liveFields', 'disclosure.liveFields', err);
  if (liveF) {
    const arr = readArray(liveF.value);
    if (!arr.ok) {
      err('disclosure.liveFields', 'invalid-type', 'disclosure.liveFields 必须为 live 字段声明数组');
    } else {
      const seen = new Set();
      for (let i = 0; i < arr.items.length; i += 1) {
        const item = arr.items[i];
        const p = `disclosure.liveFields[${i}]`;
        if (!isPlainObject(item)) {
          err(p, 'invalid-type', `${p} 必须为对象`);
          continue;
        }
        const probeF = requireField(item, 'probe', `${p}.probe`, err);
        const fieldF = requireField(item, 'field', `${p}.field`, err);
        let probe = null;
        let fieldName = null;
        if (probeF) {
          if (!isNonEmptyString(probeF.value)) err(`${p}.probe`, 'invalid-type', `${p}.probe 必须为非空字符串（收到 ${describe(probeF.value)}）`);
          else probe = probeF.value;
        }
        if (fieldF) {
          if (!isNonEmptyString(fieldF.value)) err(`${p}.field`, 'invalid-type', `${p}.field 必须为非空字符串（收到 ${describe(fieldF.value)}）`);
          else fieldName = fieldF.value;
        }
        if (probe !== null && fieldName !== null) {
          const key = `${probe}.${fieldName}`;
          if (seen.has(key)) err(p, 'duplicate-value', `disclosure.liveFields 重复声明 ${key}`);
          seen.add(key);
        }
      }
    }
  }
}

/**
 * Validate an already-snapshotted M2 formal report (fail-closed).
 * @param {unknown} snapshot  value returned by snapshotM2Report().value
 * @param {Array<{path: string, code: string, message: string}>} [snapshotErrors]
 * @returns {{ ok: boolean, schemaVersion: string, errorCount: number, errors: Array<{path: string, code: string, message: string}> }}
 */
export function validateM2ReportSnapshot(snapshot, snapshotErrors = []) {
  const errors = [];
  const seen = new Set();
  const err = (path, code, message) => {
    const key = `${path}\u0000${code}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ path, code, message });
  };
  if (Array.isArray(snapshotErrors)) {
    for (const e of snapshotErrors) {
      if (!isPlainObject(e)) continue;
      const path = isNonEmptyString(e.path) ? e.path : '$';
      const code = isNonEmptyString(e.code) ? e.code : 'unreadable-field';
      const message = isNonEmptyString(e.message) ? e.message : `${path} 无法读取`;
      err(path, code, message);
    }
  }
  const result = () => ({
    ok: errors.length === 0,
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    errorCount: errors.length,
    errors,
  });

  if (!isPlainObject(snapshot)) {
    err('$', 'invalid-report', `M2 正式门报告必须为纯对象（收到 ${describe(snapshot)}）`);
    return result();
  }

  requireExactString(snapshot, 'schemaVersion', M2_FORMAL_SCHEMA_VERSION, err);
  requireExactString(snapshot, 'kind', M2_FORMAL_REPORT_KIND, err);
  requireExactString(snapshot, 'milestone', M2_FORMAL_MILESTONE, err);

  const generatedAtField = requireField(snapshot, 'generatedAt', 'generatedAt', err);
  if (generatedAtField) {
    if (typeof generatedAtField.value !== 'string' || generatedAtField.value.trim().length === 0) {
      err('generatedAt', 'invalid-type', 'generatedAt 必须为非空时间字符串');
    } else if (Number.isNaN(Date.parse(generatedAtField.value))) {
      err('generatedAt', 'invalid-value', 'generatedAt 必须为可解析的时间字符串');
    }
  }

  requireStrictTrue(snapshot, 'windowValid', err);
  requireStrictTrue(snapshot, 'exclusiveWindow', err);

  validateOuterMeta(snapshot, err);
  validateColdDeck(snapshot, err);
  validateP0(snapshot, err);
  validatePageErrors(snapshot, err);
  validateCircuitDrill(snapshot, err);
  validateEnv(snapshot, err);
  validateEvidenceLayers(snapshot, err);
  validateIntervalRuling(snapshot, err);
  validateDisclosure(snapshot, err);

  return result();
}

/**
 * Validate an M2 formal gate report (pure, read-only, fail-closed).
 * Reads each own field once into a fresh snapshot before validation.
 * @param {unknown} report
 * @returns {{ ok: boolean, schemaVersion: string, errorCount: number, errors: Array<{path: string, code: string, message: string}> }}
 */
export function validateM2ReportSchema(report) {
  const { value, snapshotErrors } = snapshotM2Report(report);
  return validateM2ReportSnapshot(value, snapshotErrors);
}

export const M2_FORMAL_SCHEMA = deepFreeze({
  schemaVersion: M2_FORMAL_SCHEMA_VERSION,
  kind: M2_FORMAL_REPORT_KIND,
  milestone: M2_FORMAL_MILESTONE,
  thresholds: {
    frameMs: { target: M2_THRESHOLDS.frameMs.target, upper: M2_THRESHOLDS.frameMs.upper },
    wallToSettled: { target: M2_THRESHOLDS.wallToSettled.target, upper: M2_THRESHOLDS.wallToSettled.upper },
  },
  intervalZones: {
    targetPass: M2_INTERVAL_ZONES.targetPass,
    upperEdge: M2_INTERVAL_ZONES.upperEdge,
    noGo: M2_INTERVAL_ZONES.noGo,
  },
  gateIds: { ...M2_FORMAL_GATE_IDS },
  evidenceLayers: [...M2_FORMAL_EVIDENCE_LAYER_KEYS],
  requiredOuterMetaFields: [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS],
  games: [...M2_FORMAL_GAMES],
  preferredGames: [...M2_FORMAL_PREFERRED_GAMES],
  requiredRegion: { ...M2_FORMAL_REQUIRED_REGION },
  requiredLiveFields: M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => ({ ...f })),
  envRules: {
    osPlatform: M2_FORMAL_ENV_RULES.osPlatform,
    chromeMajor: M2_FORMAL_ENV_RULES.chromeMajor,
    gpuRequiredSubstrings: [...M2_FORMAL_ENV_RULES.gpuRequiredSubstrings],
    gpuForbiddenSubstrings: [...M2_FORMAL_ENV_RULES.gpuForbiddenSubstrings],
  },
  circuitRules: { ...M2_FORMAL_CIRCUIT_RULES },
  verifiedFields: [...M2_FORMAL_VERIFIED_FIELDS],
});
