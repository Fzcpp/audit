// Cross-module slot change event envelopes and unified contract error codes.

// Describe a rejected value without ever throwing: String() itself throws on
// null-prototype objects, and a hostile toString can throw anything.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

// Read an optional property without letting a throwing getter escape: a
// hostile rejection reason must still normalize into a ContractError.
function safeRead(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

// safeRead variant that also returns the thrown value, so a hostile getter's
// error can ride along as the ContractError cause instead of being lost. The
// explicit `threw` flag distinguishes a getter that threw `undefined` from a
// successful read (the thrown value itself would be indistinguishable).
function safeReadWithError(obj, key) {
  try {
    return { value: obj != null ? obj[key] : undefined, error: undefined, threw: false };
  } catch (error) {
    return { value: undefined, error, threw: true };
  }
}

function isContractErrorInstance(value) {
  try {
    return value instanceof ContractError;
  } catch {
    return false;
  }
}

function isErrorInstance(value) {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

// Enumerable-own check for one key without invoking any getter; a revoked
// or hostile source simply reports false.
function hasEnumerableOwn(obj, key) {
  try {
    return Object.prototype.propertyIsEnumerable.call(obj, key);
  } catch {
    return false;
  }
}

function isArrayValue(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

// Options for snapshotDetails' frozen output. The skip set drops named
// keys without a second read (the ContractError constructor has already
// resolved details.cause once); `reinject` maps such a skipped key to the
// already-resolved value so the historical entry survives in the frozen
// copy without re-reading the caller's getter.
const CAUSE_KEY_SKIP = new Set(['cause']);

// Shallow-copy `value` into a fresh frozen object, reading every own
// enumerable key (strings and symbols alike) exactly once: `__proto__`
// must be installed via defineProperty (plain assignment would retarget
// the copy's prototype instead of creating the own data property the
// M183-G fixture pins), throwing getters are omitted, and a revoked or
// hostile source degrades to an empty object instead of throwing.
function snapshotDetails(value, { skipKeys, reinject } = {}) {
  if (!value || typeof value !== 'object') return Object.freeze({});
  let keys;
  try {
    keys = Reflect.ownKeys(value).filter((key) => Object.prototype.propertyIsEnumerable.call(value, key));
  } catch {
    return Object.freeze({});
  }
  const out = {};
  for (const key of keys) {
    if (skipKeys && skipKeys.has(key)) continue;
    let entry;
    try {
      entry = value[key];
    } catch {
      continue;
    }
    if (key === '__proto__') {
      Object.defineProperty(out, key, { value: entry, writable: true, enumerable: true, configurable: true });
    } else {
      out[key] = entry;
    }
  }
  if (reinject) {
    for (const [key, entry] of Object.entries(reinject)) {
      Object.defineProperty(out, key, { value: entry, writable: true, enumerable: true, configurable: true });
    }
  }
  return Object.freeze(out);
}

// Canonicalize a -0 integer channel value (u32 state id, visibility 0/1)
// to +0: both read as 0 under `===` but Object.is distinguishes them, and
// the frozen envelope must never leak a negative zero on those channels.
// progress/offset keep the signed zero: the Object.is flip is documented
// change semantics there.
function canonicalZero(value) {
  return value === 0 ? 0 : value;
}

// Throw a ContractError that preserves a hostile read failure as its cause
// (when the thrown value is an Error) instead of leaking it bare.
function throwContractError(code, message, details, cause) {
  if (isErrorInstance(cause)) {
    throw new ContractError({ code, message, details, cause });
  }
  throw new ContractError(code, message, details);
}

export const CONTRACT_ERRORS = Object.freeze({
  ERR_DIRTY_AMBIGUOUS: 'ERR_DIRTY_AMBIGUOUS',
  ERR_NAN_VALUE: 'ERR_NAN_VALUE',
  ERR_SLOT_NOT_FOUND: 'ERR_SLOT_NOT_FOUND',
  ERR_STATE_PATCH_MISSING: 'ERR_STATE_PATCH_MISSING',
  ERR_POOL_OUT_OF_BOUNDS: 'ERR_POOL_OUT_OF_BOUNDS',
  ERR_TREE_KEY_COLLISION: 'ERR_TREE_KEY_COLLISION',
  ERR_INVALID_DIRTY_MASK: 'ERR_INVALID_DIRTY_MASK',
  ERR_INVALID_DIRTY_LEVEL: 'ERR_INVALID_DIRTY_LEVEL',
  ERR_INVALID_RECT: 'ERR_INVALID_RECT',
  ERR_INVALID_COORDINATE_SPACE: 'ERR_INVALID_COORDINATE_SPACE',
  ERR_INVALID_BYTE_RANGE: 'ERR_INVALID_BYTE_RANGE',
  ERR_INVALID_SLOT_KIND: 'ERR_INVALID_SLOT_KIND',
  ERR_INVALID_SLOT_VALUE: 'ERR_INVALID_SLOT_VALUE',
  ERR_INVALID_INSTANCE_ID: 'ERR_INVALID_INSTANCE_ID',
});

export class ContractError extends Error {
  constructor(codeOrInit, message, details) {
    let code;
    let msg;
    let info;
    let cause;
    // Every init/details read goes through safeReadWithError: a hostile
    // getter or revoked proxy must degrade to the documented TypeError for
    // a missing code (or empty details), never leak the getter's own throw.
    // A getter that threw while resolving `cause` still supplies it below,
    // so callers can inspect the original failure via error.cause.
    const objectForm = Boolean(codeOrInit)
      && typeof codeOrInit === 'object'
      && !isErrorInstance(codeOrInit)
      && !isContractErrorInstance(codeOrInit);
    let detailsCause;
    let hadDetailsCause = false;
    if (objectForm) {
      code = safeRead(codeOrInit, 'code');
      msg = safeRead(codeOrInit, 'message');
      info = safeRead(codeOrInit, 'details');
      const causeRead = safeReadWithError(codeOrInit, 'cause');
      cause = causeRead.threw ? causeRead.error : causeRead.value;
    } else {
      code = codeOrInit;
      msg = message;
      info = details;
      if (info && typeof info === 'object') {
        // Read details.cause exactly once. The snapshot below drops the
        // cause key by name when enumerating (so its getter is never read
        // a second time), then the already-resolved value is re-inserted
        // into the frozen copy — preserving the historical shape where an
        // enumerable own `details.cause` entry survives next to `.cause`.
        const causeRead = safeReadWithError(info, 'cause');
        if (causeRead.threw) {
          cause = causeRead.error;
        } else if (isErrorInstance(causeRead.value)) {
          cause = causeRead.value;
        }
        detailsCause = causeRead.value;
        hadDetailsCause = !causeRead.threw && hasEnumerableOwn(info, 'cause');
      }
    }
    if (typeof code !== 'string' || code.length === 0) {
      throw new TypeError('ContractError: code must be a non-empty string');
    }
    super(typeof msg === 'string' && msg.length > 0 ? msg : code, cause !== undefined ? { cause } : undefined);
    this.name = 'ContractError';
    this.code = code;
    // Positional form: the snapshot skips the cause entry so its getter is
    // read exactly once per construction; the already-resolved value is
    // then re-inserted before freezing, keeping the historical shape where
    // an enumerable own `details.cause` entry survives next to `.cause`.
    // The object form keeps the historical behavior (cause also lands in
    // details when enumerable).
    this.details = objectForm
      ? snapshotDetails(info)
      : snapshotDetails(info, {
        skipKeys: CAUSE_KEY_SKIP,
        reinject: hadDetailsCause ? { cause: detailsCause } : undefined,
      });
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

export const SLOT_CHANGE_KINDS = Object.freeze([
  'text',
  'progress',
  'state',
  'visibility',
  'offset',
]);

const SLOT_CHANGE_KIND_SET = new Set(SLOT_CHANGE_KINDS);

// Same-value short-circuit rule: exact SameValue (`Object.is`) semantics.
//   - NaN === NaN is false in JS, but Object.is(NaN, NaN) is true: NaN never triggers
//     a redundant write (contract boundaries reject NaN inputs separately).
//   - +0 and -0 are DISTINCT: Object.is(0, -0) === false. Flipping -0 <-> +0 is
//     treated as a change (CSS transforms / string formatting distinguish "-0").
// Callers that prefer runtime `===` equality (e.g. slots-update.mjs progress
// `rounded === current` treats -0/+0 as same) can pre-normalize `value + 0` or
// pass values already rounded to f32.
export function isSameSlotValue(a, b) {
  return Object.is(a, b);
}

function isValidInstanceId(value) {
  if (typeof value === 'string') return value.length > 0;
  return Number.isSafeInteger(value) && value >= 0;
}

function assertSlotValueForKind(kind, value, label, { allowAbsent = false } = {}) {
  if (allowAbsent && (value === undefined || value === null)) return value;
  if (typeof value === 'number' && Number.isNaN(value)) {
    throw new ContractError(CONTRACT_ERRORS.ERR_NAN_VALUE, `${label}: slot value must not be NaN (kind='${kind}')`, { kind, value: describeValue(value) });
  }
  switch (kind) {
    case 'text':
      if (typeof value !== 'string') {
        throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: kind 'text' expects string value, got ${typeof value}`, { kind });
      }
      break;
    case 'progress':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: kind 'progress' expects finite number value, got ${describeValue(value)}`, { kind });
      }
      break;
    case 'state':
      if (!(Number.isInteger(value) && value >= 0 && value <= 0xffffffff) && !(typeof value === 'string' && value.length > 0)) {
        throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: kind 'state' expects u32 stateId or non-empty state name, got ${describeValue(value)}`, { kind });
      }
      return typeof value === 'number' ? canonicalZero(value) : value;
    case 'visibility':
      if (typeof value !== 'boolean' && value !== 0 && value !== 1) {
        throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: kind 'visibility' expects boolean or 0/1, got ${describeValue(value)}`, { kind });
      }
      return typeof value === 'number' ? canonicalZero(value) : value;
    case 'offset': {
      if (value !== null && typeof value === 'object') {
        // Snapshot each component exactly once and RETURN the frozen snapshot:
        // createSlotChangeEvent stores the validated values verbatim and never
        // re-reads the caller's object (a getter could flip to NaN/shape-shift).
        // A throwing component getter (or revoked proxy) is a contract-level
        // rejection with the getter error preserved as cause, never leaked.
        const asArray = isArrayValue(value);
        const xRead = safeReadWithError(value, asArray ? '0' : 'x');
        const yRead = safeReadWithError(value, asArray ? '1' : 'y');
        if (xRead.threw) {
          throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: offset must have finite x/y`, { kind }, xRead.error);
        }
        if (yRead.threw) {
          throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: offset must have finite x/y`, { kind }, yRead.error);
        }
        const ox = xRead.value;
        const oy = yRead.value;
        if (typeof ox === 'number' && Number.isNaN(ox) || typeof oy === 'number' && Number.isNaN(oy)) {
          throw new ContractError(CONTRACT_ERRORS.ERR_NAN_VALUE, `${label}: offset must not contain NaN`, { kind });
        }
        if (typeof ox !== 'number' || !Number.isFinite(ox) || typeof oy !== 'number' || !Number.isFinite(oy)) {
          throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: offset must have finite x/y`, { kind });
        }
        return Object.freeze({ x: ox, y: oy });
      }
      throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: kind 'offset' expects { x, y } or [x, y], got ${describeValue(value)}`, { kind });
    }
    default:
      break;
  }
  return value;
}

// Build a normalized, frozen slot change envelope.
// `timestamp` defaults to `Date.now()` when omitted (must be a finite number >= 0 when given).
// `changed` is computed with `!isSameSlotValue(normalizedOld, normalizedNew)`; emitters
// that want to suppress same-value writes should check `isSameSlotValue` before calling
// or check `event.changed === false` on receipt.
export function createSlotChangeEvent(init) {
  if (!init || typeof init !== 'object' || isArrayValue(init)) {
    throw new TypeError('createSlotChangeEvent: expected an options object');
  }
  // Read every init field exactly once through safeReadWithError: a
  // flip-flopping getter can no longer smuggle a second, unvalidated value
  // into the frozen envelope, and a throwing getter fails with the field's
  // ContractError code (getter error preserved as cause) instead of leaking.
  const instanceIdRead = safeReadWithError(init, 'instanceId');
  const slotNameRead = safeReadWithError(init, 'slotName');
  const kindRead = safeReadWithError(init, 'kind');
  const oldValueRead = safeReadWithError(init, 'oldValue');
  const newValueRead = safeReadWithError(init, 'newValue');
  const timestampRead = safeReadWithError(init, 'timestamp');
  const instanceId = instanceIdRead.value;
  const slotName = slotNameRead.value;
  const kind = kindRead.value;
  const oldValue = oldValueRead.value;
  const newValue = newValueRead.value;
  const timestamp = timestampRead.value;
  if (instanceIdRead.threw) {
    throwContractError(CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID, `createSlotChangeEvent: invalid instanceId ${describeValue(instanceId)}`, { instanceId }, instanceIdRead.error);
  }
  if (!isValidInstanceId(instanceId)) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID, `createSlotChangeEvent: invalid instanceId ${describeValue(instanceId)}`, { instanceId });
  }
  if (slotNameRead.threw) {
    throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, 'createSlotChangeEvent: slotName must be a non-empty string', { slotName }, slotNameRead.error);
  }
  if (typeof slotName !== 'string' || slotName.length === 0) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, 'createSlotChangeEvent: slotName must be a non-empty string', { slotName });
  }
  if (kindRead.threw) {
    throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_KIND, `createSlotChangeEvent: unsupported kind '${describeValue(kind)}' (expected ${SLOT_CHANGE_KINDS.join(' | ')})`, { kind }, kindRead.error);
  }
  if (!SLOT_CHANGE_KIND_SET.has(kind)) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_KIND, `createSlotChangeEvent: unsupported kind '${describeValue(kind)}' (expected ${SLOT_CHANGE_KINDS.join(' | ')})`, { kind });
  }
  if (timestampRead.threw) {
    // A throwing timestamp getter is a given-but-invalid timestamp, never
    // the omitted case: it must not silently fall back to Date.now().
    throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `createSlotChangeEvent: timestamp must be a finite non-negative number, got ${describeValue(timestamp)}`, { timestamp }, timestampRead.error);
  }
  const ts = timestamp === undefined ? Date.now() : timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `createSlotChangeEvent: timestamp must be a finite non-negative number, got ${describeValue(ts)}`, { timestamp: ts });
  }
  // Canonicalize -0 to +0 so the frozen envelope never leaks a negative zero id/timestamp.
  const outInstanceId = instanceId === 0 ? 0 : instanceId;
  const outTimestamp = ts === 0 ? 0 : ts;

  // oldValue/newValue getter failures surface as that field's value error.
  if (oldValueRead.threw) {
    throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `createSlotChangeEvent.oldValue: kind '${kind}' value could not be read`, { kind }, oldValueRead.error);
  }
  if (newValueRead.threw) {
    throwContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `createSlotChangeEvent.newValue: kind '${kind}' value could not be read`, { kind }, newValueRead.error);
  }
  const oldAbsent = oldValue === undefined || oldValue === null;
  const validatedOld = assertSlotValueForKind(kind, oldValue, 'createSlotChangeEvent.oldValue', { allowAbsent: true });
  const validatedNew = assertSlotValueForKind(kind, newValue, 'createSlotChangeEvent.newValue');
  const outOld = oldAbsent ? oldValue : validatedOld;
  const outNew = validatedNew;

  let changed;
  if (kind === 'offset') {
    changed = oldAbsent
      ? true
      : !(Object.is(outOld.x, outNew.x) && Object.is(outOld.y, outNew.y));
  } else {
    const cmpOld = kind === 'visibility' && !oldAbsent
      ? (typeof outOld === 'boolean' ? (outOld ? 1 : 0) : outOld)
      : outOld;
    const cmpNew = kind === 'visibility' ? (typeof outNew === 'boolean' ? (outNew ? 1 : 0) : outNew) : outNew;
    changed = !isSameSlotValue(cmpOld, cmpNew);
  }

  return Object.freeze({
    type: 'slot-change',
    instanceId: outInstanceId,
    slotName,
    kind,
    oldValue: outOld,
    newValue: outNew,
    timestamp: outTimestamp,
    changed,
  });
}

const CANONICAL_ERROR_CODES = new Set(Object.values(CONTRACT_ERRORS));

// Map known upstream error/reason codes from runtime, slots, LK2 and scheduler
// modules onto canonical CONTRACT_ERRORS codes. Canonical codes pass through
// unchanged so normalizeContractError never re-derives (and can mis-derive) them
// from message patterns; unknown codes map to null (never silently remapped).
export function mapUpstreamErrorCode(code) {
  if (typeof code !== 'string') return null;
  if (CANONICAL_ERROR_CODES.has(code)) return code;
  switch (code) {
    case 'state-patch-missing':
      return CONTRACT_ERRORS.ERR_STATE_PATCH_MISSING;
    case 'TREE_KEY_IN_USE':
      return CONTRACT_ERRORS.ERR_TREE_KEY_COLLISION;
    case 'POOL_EXHAUSTED':
    case 'TREE_KEY_NOT_IN_POOL':
      return CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS;
    default:
      return null;
  }
}

// Normalize an arbitrary upstream Error or rejection reason into a ContractError.
export function normalizeContractError(err, fallbackCode = CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, fallbackDetails = {}) {
  if (isContractErrorInstance(err)) return err;
  // Every property read goes through safeRead: a hostile rejection reason
  // (throwing getter, revoked proxy, null-prototype object) must still
  // normalize into a ContractError instead of re-throwing the getter's own
  // error. `instanceof` itself can throw on a revoked proxy, hence the
  // guarded helpers above.
  const rawMessage = safeRead(err, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage : describeValue(err);
  const rawCode = safeRead(err, 'code');
  let code = typeof rawCode === 'string' ? mapUpstreamErrorCode(rawCode) : null;
  const rawReason = safeRead(err, 'reason');
  if (!code && typeof rawReason === 'string') code = mapUpstreamErrorCode(rawReason);
  if (!code && /unknown slot/i.test(message)) code = CONTRACT_ERRORS.ERR_SLOT_NOT_FOUND;
  if (!code && /state-patch-missing|statePatch is missing/i.test(message)) code = CONTRACT_ERRORS.ERR_STATE_PATCH_MISSING;
  if (!code && /out of bounds/i.test(message)) code = CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS;
  if (!code && /NaN/.test(message)) code = CONTRACT_ERRORS.ERR_NAN_VALUE;
  // An empty/non-string fallback code must not make normalization itself
  // throw: fall back to the default contract code so the result is always
  // a usable ContractError.
  if (!code) code = typeof fallbackCode === 'string' && fallbackCode.length > 0
    ? fallbackCode
    : CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE;
  // Carry only a JSON-safe string form of the upstream code: a hostile
  // (revoked/object) code value would otherwise poison details and make
  // toJSON()/JSON.stringify throw TypeError on a later read.
  const upstreamCode = rawCode === undefined ? undefined : describeValue(rawCode);
  return new ContractError(code, message, {
    ...snapshotDetails(fallbackDetails),
    upstreamCode,
    cause: isErrorInstance(err) ? err : undefined,
  });
}
