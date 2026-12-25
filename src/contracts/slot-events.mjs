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
    if (codeOrInit && typeof codeOrInit === 'object' && !(codeOrInit instanceof Error)) {
      code = codeOrInit.code;
      msg = codeOrInit.message;
      info = codeOrInit.details;
      cause = codeOrInit.cause;
    } else {
      code = codeOrInit;
      msg = message;
      info = details;
      if (info && typeof info === 'object' && info.cause instanceof Error) {
        cause = info.cause;
      }
    }
    if (typeof code !== 'string' || code.length === 0) {
      throw new TypeError('ContractError: code must be a non-empty string');
    }
    super(typeof msg === 'string' && msg.length > 0 ? msg : code, cause !== undefined ? { cause } : undefined);
    this.name = 'ContractError';
    this.code = code;
    this.details = info && typeof info === 'object' ? Object.freeze({ ...info }) : Object.freeze({});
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
      break;
    case 'visibility':
      if (typeof value !== 'boolean' && value !== 0 && value !== 1) {
        throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `${label}: kind 'visibility' expects boolean or 0/1, got ${describeValue(value)}`, { kind });
      }
      break;
    case 'offset': {
      if (value !== null && typeof value === 'object') {
        // Snapshot each component exactly once and RETURN the frozen snapshot:
        // createSlotChangeEvent stores the validated values verbatim and never
        // re-reads the caller's object (a getter could flip to NaN/shape-shift).
        const ox = Array.isArray(value) ? value[0] : value.x;
        const oy = Array.isArray(value) ? value[1] : value.y;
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
  if (!init || typeof init !== 'object' || Array.isArray(init)) {
    throw new TypeError('createSlotChangeEvent: expected an options object');
  }
  const { instanceId, slotName, kind, oldValue, newValue, timestamp } = init;
  if (!isValidInstanceId(instanceId)) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID, `createSlotChangeEvent: invalid instanceId ${describeValue(instanceId)}`, { instanceId });
  }
  if (typeof slotName !== 'string' || slotName.length === 0) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, 'createSlotChangeEvent: slotName must be a non-empty string', { slotName });
  }
  if (!SLOT_CHANGE_KIND_SET.has(kind)) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_KIND, `createSlotChangeEvent: unsupported kind '${describeValue(kind)}' (expected ${SLOT_CHANGE_KINDS.join(' | ')})`, { kind });
  }
  const ts = timestamp === undefined ? Date.now() : timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
    throw new ContractError(CONTRACT_ERRORS.ERR_INVALID_SLOT_VALUE, `createSlotChangeEvent: timestamp must be a finite non-negative number, got ${describeValue(ts)}`, { timestamp: ts });
  }
  // Canonicalize -0 to +0 so the frozen envelope never leaks a negative zero id/timestamp.
  const outInstanceId = instanceId === 0 ? 0 : instanceId;
  const outTimestamp = ts === 0 ? 0 : ts;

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
      ? (typeof oldValue === 'boolean' ? (oldValue ? 1 : 0) : oldValue)
      : oldValue;
    const cmpNew = kind === 'visibility' ? (typeof newValue === 'boolean' ? (newValue ? 1 : 0) : newValue) : newValue;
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
  if (err instanceof ContractError) return err;
  // Every property read goes through safeRead: a hostile rejection reason
  // (throwing getter, null-prototype object) must still normalize into a
  // ContractError instead of re-throwing the getter's own error.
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
  if (!code) code = fallbackCode;
  return new ContractError(code, message, {
    ...fallbackDetails,
    upstreamCode: rawCode !== undefined ? rawCode : undefined,
    cause: err instanceof Error ? err : undefined,
  });
}
