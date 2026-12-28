// Canonical cross-module dirty constants and explicit conversions.
//
// THREE DIFFERENT REPRESENTATIONS EXIST IN THIS CODEBASE — NEVER MIX THEM:
// 1. DIRTY_MASK (bitmask): { NONE:0, LAYOUT:1, GEOM:2, FIELD:4, ALL:7 }.
//    Used by patch metadata `dirtyClassMask` (bit0=LAYOUT, bit1=GEOM, bit2=FIELD)
//    and by `src/runtime/dirty.mjs` DirtyTracker flags / channels, as well as
//    `tools/compiler/compile-templates.mjs` and `src/ir-loader/format.mjs`.
// 2. DIRTY_LEVEL (ordinal level enum): { CLEAN:0, FIELD:1, GEOM:2, LAYOUT:3 }.
//    Used by `LayoutScheduler` for `record.dirtyLevel`, comparisons like
//    `dirtyLevel >= DIRTY_LAYOUT`, and the `level` argument of
//    `scheduler.markDirty(instanceId, level, ops)`.
// 3. Scheduler-internal `record.dirtyMask` bit positions (NOT exported, private to
//    `src/layout-scheduler/scheduler.mjs`): MASK_FIELD=1, MASK_GEOM=2, MASK_LAYOUT=4.
//    Notice FIELD and LAYOUT are swapped relative to DIRTY_MASK! Never write a
//    DIRTY_MASK value into `record.dirtyMask` from outside the scheduler.
//
// CRITICAL AMBIGUITY WARNING:
// The integer `1` is BOTH `DIRTY_MASK.LAYOUT` (bitmask: needs layout) AND
// `DIRTY_LEVEL.FIELD` (level: field-only dirty, skip kernel layout)!
// The integer `4` is `DIRTY_MASK.FIELD` (bitmask: field-only) but is NOT a valid
// DIRTY_LEVEL — passing raw `4` to `scheduler.markDirty(id, 4)` falls into its
// `else` branch and triggers a LAYOUT flush (and `sendFull` when ops are empty).
// Therefore never guess input semantics from numeric magnitude; always declare
// `inputKind: 'mask' | 'level'` via `normalizeDirtyToMask`.

export const DIRTY_MASK = Object.freeze({
  NONE: 0,
  LAYOUT: 1,
  GEOM: 2,
  FIELD: 4,
  ALL: 7,
});

export const DIRTY_LEVEL = Object.freeze({
  CLEAN: 0,
  FIELD: 1,
  GEOM: 2,
  LAYOUT: 3,
});

// Explicit conversion from a level to its single-channel canonical DIRTY_MASK bit.
// Mirrors scheduler.mjs's private `maskFromLevel` single-bit structure (not a
// cumulative union of lower levels), expressed in canonical DIRTY_MASK bit positions:
//   CLEAN(0) -> NONE(0), FIELD(1) -> FIELD(4), GEOM(2) -> GEOM(2), LAYOUT(3) -> LAYOUT(1).
// Because levelToMask returns a single channel bit, maskToLevel(levelToMask(l)) === l
// round-trips exactly for every valid level. Note LAYOUT is bit 1, NOT bit 4 or LAYOUT|GEOM.
const LEVEL_TO_CANONICAL_MASK = Object.freeze([
  DIRTY_MASK.NONE,
  DIRTY_MASK.FIELD,
  DIRTY_MASK.GEOM,
  DIRTY_MASK.LAYOUT,
]);

// Explicit conversion to scheduler-internal `record.dirtyMask` bits
// (MASK_FIELD=1, MASK_GEOM=2, MASK_LAYOUT=4). Exported ONLY for callers that must
// read/compare scheduler-private record.dirtyMask; never pass its result as a
// dirtyClassMask or DirtyTracker flag.
const LEVEL_TO_SCHEDULER_INTERNAL_MASK = Object.freeze([0, 1, 2, 4]);

export function isMask(value) {
  return Number.isInteger(value) && value >= 0 && value <= DIRTY_MASK.ALL;
}

export function isLevel(value) {
  return Number.isInteger(value) && value >= DIRTY_LEVEL.CLEAN && value <= DIRTY_LEVEL.LAYOUT;
}

// Describe a rejected value without ever throwing: String() itself throws on
// null-prototype objects, and a hostile toString can throw anything.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

// Read `options.inputKind` exactly once, through its OWN descriptor instead of a
// `[[Get]]` walk, and never let host accessors leak their own error type:
//  - A throwing getter, a Proxy whose get/getOwnPropertyDescriptor traps throw,
//    or a revoked Proxy must surface as the contract TypeError below, not the
//    host's raw error (whose type/message are arbitrary).
//  - Only an *own* `inputKind` counts: an inherited or polluted-prototype value
//    (e.g. `Object.create({ inputKind: 'mask' })`, or a stray
//    `Object.prototype.inputKind`) must not silently choose the semantics of
//    `1` (LAYOUT as mask vs FIELD as level). Declaring `inputKind: 'mask'`
//    means *this options object* says so.
//  - Non-object options (including functions, whose typeof is 'function') carry
//    no declaration. The null-prototype *value* graph is irrelevant here; a
//    null-prototype *options* object with an own `inputKind` still works.
// The descriptor `get`/`value` is evaluated exactly once into `inputKind`, so a
// flip-flop getter cannot remap the value between the check and the conversion.
function readInputKind(options, fnName) {
  let inputKind;
  try {
    if (options !== null && typeof options === 'object') {
      const descriptor = Object.getOwnPropertyDescriptor(options, 'inputKind');
      if (descriptor !== undefined) {
        inputKind = 'get' in descriptor ? descriptor.get.call(options) : descriptor.value;
      }
    }
  } catch {
    throw new TypeError(`${fnName}: options.inputKind must be explicitly "mask" or "level" (never inferred from value)`);
  }
  if (inputKind !== 'mask' && inputKind !== 'level') {
    throw new TypeError(`${fnName}: options.inputKind must be explicitly "mask" or "level" (never inferred from value)`);
  }
  return inputKind;
}

function assertMask(mask, label = 'mask') {
  // Use arithmetic range check via isMask, never `mask & ~7`, because JS bitwise
  // operators coerce to int32 and silently truncate multiples of 2**32 (e.g. 2**32 -> 0).
  if (!isMask(mask)) {
    throw new RangeError(`${label}: expected a DIRTY_MASK bitmask integer in [0, 7], got ${describeValue(mask)}`);
  }
  // Canonicalize -0 to +0 so downstream SameValue/serialization never sees a negative zero mask.
  return mask === 0 ? 0 : mask;
}

function assertLevel(level, label = 'level') {
  if (!isLevel(level)) {
    throw new RangeError(`${label}: expected a DIRTY_LEVEL integer in [0, 3], got ${describeValue(level)}`);
  }
  return level === 0 ? 0 : level;
}

export function maskToLevel(mask) {
  assertMask(mask, 'maskToLevel');
  if ((mask & DIRTY_MASK.LAYOUT) !== 0) return DIRTY_LEVEL.LAYOUT;
  if ((mask & DIRTY_MASK.GEOM) !== 0) return DIRTY_LEVEL.GEOM;
  if ((mask & DIRTY_MASK.FIELD) !== 0) return DIRTY_LEVEL.FIELD;
  return DIRTY_LEVEL.CLEAN;
}

export function levelToMask(level) {
  assertLevel(level, 'levelToMask');
  return LEVEL_TO_CANONICAL_MASK[level];
}

export function levelToSchedulerMask(level) {
  assertLevel(level, 'levelToSchedulerMask');
  return LEVEL_TO_SCHEDULER_INTERNAL_MASK[level];
}

export function schedulerMaskToLevel(mask) {
  if (!isMask(mask)) {
    throw new RangeError(`schedulerMaskToLevel: expected scheduler-internal bitmask in [0, 7], got ${describeValue(mask)}`);
  }
  if ((mask & 4) !== 0) return DIRTY_LEVEL.LAYOUT;
  if ((mask & 2) !== 0) return DIRTY_LEVEL.GEOM;
  if ((mask & 1) !== 0) return DIRTY_LEVEL.FIELD;
  return DIRTY_LEVEL.CLEAN;
}

// Force the caller to declare inputKind ('mask' or 'level'); returns canonical DIRTY_MASK.
export function normalizeDirtyToMask(input, options) {
  // Read the own inputKind exactly once (see readInputKind): a getter that flips
  // between calls must not silently remap the value (1 is LAYOUT as mask but
  // FIELD as level), and a hostile options object must not leak host errors.
  const inputKind = readInputKind(options, 'normalizeDirtyToMask');
  if (inputKind === 'mask') {
    return assertMask(input, 'normalizeDirtyToMask(inputKind="mask")');
  }
  return levelToMask(input);
}

// Convenience counterpart: normalize a declared input to a DIRTY_LEVEL for LayoutScheduler.
export function normalizeDirtyToLevel(input, options) {
  const inputKind = readInputKind(options, 'normalizeDirtyToLevel');
  if (inputKind === 'level') {
    return assertLevel(input, 'normalizeDirtyToLevel(inputKind="level")');
  }
  return maskToLevel(input);
}
