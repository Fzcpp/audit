/**
 * M345 S2h-3: host-side animation/transition sampler for the render-plan
 * kernel path.
 *
 * The render kernel (`air_render_*`) has no animation semantics: word 116
 * (animations / transitions side row) is host-owned and stripped during
 * staging. The JS plan walker samples animations and transitions through the
 * anim kernel (`air_anim_*`) per visit and applies the overrides to the JS
 * normalized style. This module owns the kernel-mode counterpart: ONE
 * persistent anim kernel session (across frames) that samples every element
 * and pseudo visit of a frame in a single `air_anim_sample` call (flags
 * `ANIMATIONS | TRANSITIONS | CONTEXT | METADATA` = `3 | 4 | 8`) and returns
 * the `hostSampledAnimation` contract consumed by `render-plan-core.mjs`:
 *
 *   {
 *     active: boolean,
 *     rowOf(node, pseudo) -> { row: Uint32Array(128) } | null,
 *     sideTables: Uint32Array | null,          // output UST1 words when dirty
 *     animationMeta: { count, runningCount, timeMs } | null,
 *     transitionMeta: { count, runningCount, trackCount, startedCount,
 *                       retargetedCount, settledCount, timeMs, originMs } | null,
 *     stats: { sampledRows, overridesApplied, metadataAvailable, ... }
 *   }
 *
 * Per frame the caller supplies `visits` (element nodes in the JS plan walk
 * order, plus pseudo visits) with each visit's StyleRecord v2 row + side
 * tables (and optional plain normalized `style` for shorthand/play-state
 * resolution), the keyframes lookup, the animation / transition clocks,
 * viewport, rootFontSize, optional providers (`animationStyleOf` /
 * `getAnimationStyle`, `transitionStyleOf` / `getTransitionStyle`) and
 * optional per-visit pause elapsed (`animationPauseEntryOf`).
 *
 * Contract decisions (fail-closed per ADR-037: provider, keyframes lookup,
 * pause callback, side-table interner and override decode failures throw
 * typed `HostAnimationSamplerError` with `cause`; never swallowed):
 *   - record precedence mirrors the JS walker oracle (`sampledStyleFor` in
 *     `test/air-render-plan-kernel/helpers.mjs`):
 *       animations: row word 116 animationStyle > `animationStyleOf`
 *         provider > structured `style.animations` / `style.animation`
 *         shorthand; an explicit `style.animationPlayState` /
 *         `animation-play-state` overrides per-record playState;
 *       transitions: row word 116 transition entries > `transitionStyleOf`
 *         provider > `style.transitions` / `style.transitionStyle` /
 *         `style.transition` shorthand;
 *   - when the resolver row lacks the records the kernel would sample
 *     (plain-style fixtures without word 116 rows, or provider / shorthand
 *     records not emitted into the row), the sampler synthesizes one UST1
 *     `animations` side-table row from the resolved records (kind-1
 *     animations first, then kind-2 transitions) and points a copy of the
 *     visit row's word 116 at it; existing side-table rows and string ids
 *     stay valid because rows and strings are only appended;
 *   - one shared clock: the ANC1 context carries ONE `startMs` used by both
 *     the animation clock and the transition registry clock. When animation
 *     and transition sampling are both active with different `animationTimeMs` /
 *     `transitionTimeMs` or `animationStartMs` / `transitionStartMs`, `sample()`
 *     fails closed with the typed `HOST_SAMPLER_ERROR.CLOCK_MISMATCH`;
 *   - runtime `recordElapsedMs` (`animationPauseEntryOf` returning
 *     `{ recordElapsedMs }`) maps to ANC1 pause entries keyed by the visit's
 *     row index and the resolved animation record index, closing the
 *     paused / delay / fill and M747 per-element creation-origin gap for the
 *     kernel path; paused records without an entry sample at elapsed 0;
 *   - sampled rows are returned with word 116 zeroed (the render kernel must
 *     never see an animations ref on a staged row); every other word is the
 *     kernel output row verbatim;
 *   - animation meta mirrors the JS walker: `count` = visits where the JS
 *     walker enters its animation block (`hasShorthand || structured`, i.e.
 *     row/provider/shorthand animation input exists) while animation sampling
 *     is active; `runningCount` = visits where `hasRunningAnimationRecord`
 *     (exported from `render-plan-anim-records.mjs`) is true;
 *   - transition meta mirrors the JS walker: `count` = visits sampled while
 *     transition sampling is active; `runningCount` / `trackCount` /
 *     `startedCount` / `retargetedCount` / `settledCount` sum the kernel's
 *     ANM1 per-node transition counters;
 *   - `active: false` (neither animation nor transition sampling active)
 *     returns a contract that stages the static resolver rows (word 116
 *     stripped by `render-plan-core.mjs`) and leaves the session untouched.
 *
 * Pure JS + WebAssembly only: no host module imports, no host globals, no
 * dynamic code generation, LF endings. Safe for Node, browser and WeChat
 * mini-game bundles.
 */

import {
  createAnimKernelAdapter,
  buildAnimationsRowEntries,
  decodeOutputSideTables,
  decodeRowOverrides,
  keyframesFromLookup,
  encodeKey1Keyframes,
  packUst1SideTables,
  ANIM_KERNEL_SAMPLE_FLAGS,
  AnimKernelAdapterError,
} from './anim-kernel-adapter.mjs';
import { decodeUst1 } from '../air-contracts/ust1-codec.mjs';
import {
  animationRecordIsRunning,
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
} from './render-plan-anim-records.mjs';
import {
  styleV2MetaOf,
  V2_EASING_KEYWORD_TOKEN,
  V2_STEPS_POSITION_TOKEN,
  V2_ANIMATION_DIRECTION_NAME,
  V2_FILL_MODE_NAME,
  V2_PLAY_STATE_NAME,
} from './style-record-v2-normalize.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  getStyleRecordV2Interner,
} from '../air-contracts/style-side-tables-core.mjs';

export const HOST_ANIMATION_SAMPLER_SCHEMA = 'host-animation-sampler/1';

export const HOST_SAMPLER_ERROR = Object.freeze({
  INVALID_INPUT: 'HOST_SAMPLER_INVALID_INPUT',
  INVALID_VISIT: 'HOST_SAMPLER_INVALID_VISIT',
  INVALID_ROW: 'HOST_SAMPLER_INVALID_ROW',
  INVALID_KEYFRAMES: 'HOST_SAMPLER_INVALID_KEYFRAMES',
  CLOCK_MISMATCH: 'HOST_SAMPLER_CLOCK_MISMATCH',
  ANIM_V2_UNAVAILABLE: 'HOST_SAMPLER_ANIM_V2_UNAVAILABLE',
  DISPOSED: 'HOST_SAMPLER_DISPOSED',
  KERNEL: 'HOST_SAMPLER_KERNEL',
});

export class HostAnimationSamplerError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'HostAnimationSamplerError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

export function isHostAnimationSamplerError(error) {
  return error instanceof HostAnimationSamplerError
    || Boolean(error && error.name === 'HostAnimationSamplerError' && typeof error.code === 'string');
}

const STYLE_STRIDE_WORDS = 128;
const WORD_ANIMATIONS_REF = 116;
const HOST_IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function invalidInput(message, details = {}) {
  return new HostAnimationSamplerError(message, HOST_SAMPLER_ERROR.INVALID_INPUT, details);
}

function invalidVisit(message, details = {}) {
  return new HostAnimationSamplerError(message, HOST_SAMPLER_ERROR.INVALID_VISIT, details);
}

function invalidRow(message, details = {}) {
  return new HostAnimationSamplerError(message, HOST_SAMPLER_ERROR.INVALID_ROW, details);
}

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function coerceRowWords(row, visitIndex, label) {
  let out = null;
  if (row instanceof Uint32Array) {
    if (row.length !== STYLE_STRIDE_WORDS) {
      throw invalidRow(`${label} must be a 128-word StyleRecord v2 row, got ${row.length} words`, { visitIndex, label });
    }
    // The input row is read-only for the whole synchronous sample(): the kernel
    // stages its own copy and the sampler only copies a row before rewriting
    // word 116 for synthesis, so the caller's Uint32Array is referenced directly.
    return row;
  } else if (Array.isArray(row) || ArrayBuffer.isView(row)) {
    if (row.length !== STYLE_STRIDE_WORDS) {
      throw invalidRow(`${label} must be a 128-word StyleRecord v2 row, got ${row.length} words`, { visitIndex, label });
    }
    out = new Uint32Array(STYLE_STRIDE_WORDS);
    for (let i = 0; i < STYLE_STRIDE_WORDS; i += 1) {
      const n = Number(row[i]);
      if (!Number.isFinite(n)) {
        throw invalidRow(`${label} word ${i} must be a finite number`, { visitIndex, label, index: i });
      }
      out[i] = n >>> 0;
    }
  } else {
    throw invalidRow(`${label} must be a 128-word StyleRecord v2 row`, { visitIndex, label });
  }
  return out;
}

function normalizePseudo(pseudo) {
  if (pseudo === undefined || pseudo === null || pseudo === '') return null;
  if (typeof pseudo !== 'string') {
    throw invalidVisit(`visit pseudo must be a string or null, got ${typeof pseudo}`);
  }
  return pseudo;
}

function v2SideTableInternedValue(tables, bucket, id) {
  if (!tables || typeof tables !== 'object' || !Number.isInteger(id) || id <= 0) return null;
  const pool = tables[bucket];
  if (Array.isArray(pool)) {
    const value = pool[id - 1];
    return typeof value === 'string' ? value : null;
  }
  const interner = getStyleRecordV2Interner(tables);
  const map = interner && interner[bucket];
  if (!(map instanceof Map)) return null;
  for (const [value, internedId] of map) {
    if (internedId === id) return value;
  }
  return null;
}

// Same output as `v2AnimationStyleFromRow(v2RowState({ words: row, tables }, 'animations').row, tables)`
// without allocating the intermediate `{ words, tables }`, `{ available, row }` and
// `{ animations, transitions }` wrapper objects; entry records are reused directly
// (downstream `resolveAnimationRecordsWith` / `resolveTransitionRecordsForStyle`
// always copy record own properties before returning them to callers).
const EMPTY_RECORDS = Object.freeze([]);
const ROW_ANIM_ANIMATIONS = [];
const ROW_ANIM_TRANSITIONS = [];
const ROW_ANIM_STYLE_SCRATCH = { animations: EMPTY_RECORDS, transitions: EMPTY_RECORDS };

function decodeVisitAnimationStyle(row, tables) {
  if ((row[WORD_ANIMATIONS_REF] >>> 0) === 0) return null;
  const id = row[SIDE_TABLE_REF_WORD.animations] >>> 0;
  if (id === 0 || !tables || typeof tables !== 'object') return null;
  const table = tables.animations;
  if (!Array.isArray(table) || id > table.length) return null;
  const decodedRow = table[id - 1];
  if (!decodedRow || typeof decodedRow !== 'object' || !Array.isArray(decodedRow.entries)) return null;

  const entries = decodedRow.entries;
  const animations = ROW_ANIM_ANIMATIONS;
  const transitions = ROW_ANIM_TRANSITIONS;
  animations.length = 0;
  transitions.length = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') return null;
    const easingKind = entry.easingKind >>> 0;
    let timingFunction = null;
    if (easingKind === 1) {
      const token = V2_EASING_KEYWORD_TOKEN.get(entry.easingKeyword >>> 0);
      timingFunction = token !== undefined ? token : null;
    } else if (easingKind === 2) {
      const x1 = Number(entry.bezierX1);
      const y1 = Number(entry.bezierY1);
      const x2 = Number(entry.bezierX2);
      const y2 = Number(entry.bezierY2);
      if (!(Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2))) return null;
      timingFunction = `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`;
    } else if (easingKind === 3) {
      const count = Number(entry.stepsCount);
      const position = V2_STEPS_POSITION_TOKEN.get(entry.stepsPosition >>> 0);
      if (!Number.isInteger(count) || count < 1 || position === undefined) return null;
      timingFunction = `steps(${count}, ${position})`;
    }
    if (timingFunction === null) return null;
    const duration = Number(entry.duration);
    const delay = Number(entry.delay);
    if (!Number.isFinite(duration) || !Number.isFinite(delay)) return null;
    const entryKind = entry.entryKind >>> 0;
    if (entryKind === 1) {
      let name = null;
      const keyframesId = entry.keyframesRef >>> 0;
      if (keyframesId !== 0) {
        name = v2SideTableInternedValue(tables, 'keyframes', keyframesId);
        if (typeof name !== 'string') return null;
      }
      const direction = V2_ANIMATION_DIRECTION_NAME.get(entry.direction >>> 0);
      const fillMode = V2_FILL_MODE_NAME.get(entry.fillMode >>> 0);
      const playState = V2_PLAY_STATE_NAME.get(entry.playState >>> 0);
      if (!direction || !fillMode || !playState) return null;
      const iterationKind = entry.iterationKind >>> 0;
      let iterationCount;
      if (iterationKind === 2) iterationCount = 'infinite';
      else if (iterationKind === 1) {
        iterationCount = Number(entry.iterationCount);
        if (!Number.isFinite(iterationCount) || !(iterationCount > 0)) return null;
      } else return null;
      animations.push({ name, duration, delay, timingFunction, iterationCount, direction, fillMode, playState });
    } else if (entryKind === 2) {
      let property = 'all';
      const propertyId = entry.propertyId >>> 0;
      if (propertyId !== 0) {
        property = v2SideTableInternedValue(tables, 'properties', propertyId);
        if (typeof property !== 'string') return null;
      }
      transitions.push({ property, duration, delay, timingFunction });
    } else {
      return null;
    }
  }
  if (animations.length === 0 && transitions.length === 0) return null;
  ROW_ANIM_STYLE_SCRATCH.animations = animations.length > 0 ? animations : EMPTY_RECORDS;
  ROW_ANIM_STYLE_SCRATCH.transitions = transitions.length > 0 ? transitions : EMPTY_RECORDS;
  return ROW_ANIM_STYLE_SCRATCH;
}

// Kernel-decoded style side tables (style kernel `air_style_side_bytes_*`
// decoded through `decodeSideTables`) carry the 12 typed table arrays PLUS the
// decoded string pools (`resources` / `fontFamilies` / `keyframes` /
// `properties` / optional `gridLineNames`). `packUst1SideTables` validates a
// bare ASV2 container and rejects those extra pool fields, so wrap the decoded
// shape as `{ tables, stringPools }` (the accepted decoded-container form)
// before packing, mirroring render-plan-core.mjs `sideTablesUst1Input`. JS
// resolver side tables (12 arrays, no pools) and existing UST1 words/docs pass
// through unchanged.
const SIDE_TABLE_STRING_POOL_KEYS = Object.freeze([
  'resources',
  'fontFamilies',
  'keyframes',
  'properties',
  'gridLineNames',
]);

function sideTablesUst1Input(input) {
  if (!isObjectLike(input) || Array.isArray(input) || ArrayBuffer.isView(input)) return input;
  if (input instanceof Uint32Array) return input;
  if (isObjectLike(input.tables)) return input;
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) {
    const value = input[kind];
    if (!Array.isArray(value)) return input;
    tables[kind] = value;
  }
  const stringPools = {};
  let hasPool = false;
  for (const key of SIDE_TABLE_STRING_POOL_KEYS) {
    const pool = input[key];
    if (Array.isArray(pool)) {
      // Kernel-decoded pools are 0-based (`pool[id - 1]`); asv2ToUst1's
      // `stringPools` are 1-based (`pool[id]`, index 0 ignored).
      stringPools[key] = [undefined, ...pool];
      hasPool = true;
    }
  }
  return hasPool ? { tables, stringPools } : input;
}

function readProvider(frameInput, primary, alias) {
  if (typeof frameInput[primary] === 'function') return frameInput[primary];
  if (typeof frameInput[alias] === 'function') return frameInput[alias];
  return null;
}

const SHORTHAND_CACHE_LIMIT = 128;
const KEYFRAMES_CACHE_LIMIT = 256;
const SYNTHESIS_ENTRY_LIMIT = 256;

const UST1_LOCAL_CACHE_LIMIT = 32;

const KF_GATHERED_POOL = [];

// Positive-only memo of proven deeply frozen roots. Only a traversal that
// completed every reachable own enumerable child (never short-circuited on
// `!Object.isFrozen` and never hit an excluded mutable-capable type such as an
// ArrayBuffer view, ArrayBuffer, Map or Set) enters this WeakSet. Freezing is
// irreversible and frozen own data properties cannot change value, so a cached
// root stays deeply frozen for life. `false` is NEVER cached: a shallow-frozen
// graph with an unfrozen descendant can become deeply frozen later, and the next
// call must re-traverse and observe that. Excluded types are rejected before
// WeakSet.add, so an object rejected for containing a Map/Set/view never enters
// the memo.
const provenFrozenValueRoots = new WeakSet();

function isDeeplyFrozenValue(value, seen) {
  if (value === null || typeof value !== 'object') return true;
  if (provenFrozenValueRoots.has(value)) return true;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Map || value instanceof Set) {
    return false;
  }
  if (seen !== undefined && seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  const keys = Object.keys(value);
  // Lazy cycle-guard Set: roots rejected by isFrozen, already-proven roots and
  // childless frozen objects never allocate one.
  let nextSeen = seen;
  if (keys.length > 0 && nextSeen === undefined) nextSeen = new Set();
  if (nextSeen !== undefined) nextSeen.add(value);
  for (let i = 0; i < keys.length; i += 1) {
    if (!isDeeplyFrozenValue(value[keys[i]], nextSeen)) return false;
  }
  provenFrozenValueRoots.add(value);
  return true;
}

function isDeepFrozenImmutable(value) {
  if (value === null || typeof value !== 'object') return true;
  if (provenFrozenValueRoots.has(value)) return true;
  return isDeeplyFrozenValue(value, undefined);
}



// Exact per-keyframe comparison stream written into a reusable scratch array
// (no string concatenation). Frozen frame arrays memoize their exact slice in
// FROZEN_FRAMES_SNAPSHOT so repeat frames copy from a frozen array; mutable
// arrays are re-serialized field-by-field every frame so in-place edits always
// change the comparison stream (100% collision-free, never hash-only).
const FROZEN_FRAMES_EXACT = new WeakMap();
const KF_EXACT_SCRATCH = [];

function writeFramesExact(frames) {
  if (!Array.isArray(frames)) {
    KF_EXACT_SCRATCH.push('not-array', frames === undefined ? 'u' : String(frames));
    return;
  }
  if (isDeepFrozenImmutable(frames)) {
    const hit = FROZEN_FRAMES_EXACT.get(frames);
    if (hit !== undefined) {
      for (let i = 0; i < hit.length; i += 1) KF_EXACT_SCRATCH.push(hit[i]);
      return;
    }
    const start = KF_EXACT_SCRATCH.length;
    writeFramesExactUncached(frames);
    FROZEN_FRAMES_EXACT.set(frames, KF_EXACT_SCRATCH.slice(start));
    return;
  }
  writeFramesExactUncached(frames);
}

function writeFramesExactUncached(frames) {
  KF_EXACT_SCRATCH.push('len', frames.length);
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    if (!f || typeof f !== 'object') {
      KF_EXACT_SCRATCH.push('nf', f === undefined ? 'u' : String(f));
      continue;
    }
    const off = Number(f.offset);
    KF_EXACT_SCRATCH.push('off', Number.isNaN(off) ? 'NaN' : off);
    const decl = f.declarations;
    if (decl === undefined || decl === null) {
      KF_EXACT_SCRATCH.push('d0');
    } else if (typeof decl === 'string') {
      KF_EXACT_SCRATCH.push('ds', decl);
    } else if (typeof decl === 'object' && !Array.isArray(decl)) {
      const keys = Object.keys(decl);
      KF_EXACT_SCRATCH.push('do', keys.length);
      for (let k = 0; k < keys.length; k += 1) {
        const v = decl[keys[k]];
        if (v === undefined || v === null) continue;
        KF_EXACT_SCRATCH.push(keys[k], String(v));
      }
    } else {
      KF_EXACT_SCRATCH.push('dx', String(decl));
    }
    const timing = f.timingFunction;
    const tText = timing === undefined || timing === null || String(timing).trim() === '' ? null : String(timing);
    KF_EXACT_SCRATCH.push('tf', tText === null ? '' : tText);
  }
}

// Fills KF_EXACT_SCRATCH and KF_GATHERED_POOL in a single pass over `names` so
// `lookup` is called exactly once per name per frame. Pooled `{ name, frames }`
// blocks are only read synchronously by `encodeKey1Keyframes` on cache misses.
let KF_GATHERED_COUNT = 0;

function writeKeyframesExactAndGather(names, lookup) {
  KF_EXACT_SCRATCH.length = 0;
  KF_GATHERED_COUNT = 0;
  for (let i = 0; i < names.length; i += 1) {
    const rawName = names[i];
    const name = rawName.trim();
    let frames;
    try {
      frames = lookup(rawName);
    } catch (error) {
      throw new HostAnimationSamplerError(
        `host animation sampler keyframes lookup failed for "${name}": ${error && error.message ? error.message : String(error)}`,
        HOST_SAMPLER_ERROR.INVALID_KEYFRAMES,
        { cause: error, keyframeName: name },
      );
    }
    if (Array.isArray(frames) && frames.length > 0 && name !== '') {
      let block = KF_GATHERED_POOL[KF_GATHERED_COUNT];
      if (block === undefined) {
        block = { name, frames };
        KF_GATHERED_POOL[KF_GATHERED_COUNT] = block;
      } else {
        block.name = name;
        block.frames = frames;
      }
      KF_GATHERED_COUNT += 1;
      KF_EXACT_SCRATCH.push('blk', name);
      writeFramesExact(frames);
    } else {
      KF_EXACT_SCRATCH.push('nil', name);
    }
  }
}

function exactScratchMatches(cachedExact) {
  if (cachedExact.length !== KF_EXACT_SCRATCH.length) return false;
  for (let i = 0; i < cachedExact.length; i += 1) {
    if (cachedExact[i] !== KF_EXACT_SCRATCH[i]) return false;
  }
  return true;
}

// Shorthand parsing results are shared across visits and frames, so the memo
// hands out a frozen copy of the parsed record list. Anything that needs a
// playState override goes through the uncached resolve path instead.
function immutableRecords(records) {
  if (!Array.isArray(records)) return records;
  const out = new Array(records.length);
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    out[i] = record && typeof record === 'object' && !Array.isArray(record)
      ? Object.freeze({ ...record })
      : record;
  }
  return Object.freeze(out);
}

function wordListsEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function validStructuredAnimationRecords(records) {
  if (records === undefined || records === null) return false;
  if (!Array.isArray(records)) return typeof records === 'object';
  const len = records.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i += 1) {
    const record = records[i];
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  }
  return true;
}

function validStructuredTransitionRecords(records) {
  if (!Array.isArray(records) || records.length === 0) return false;
  return records.every((record) => record && typeof record === 'object' && !Array.isArray(record));
}

function isTrimWhitespaceCode(code) {
  if (code > 32) {
    return code === 160 || code === 0x1680
      || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
      || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
  }
  return (code >= 9 && code <= 13) || code === 32;
}

function hasNonTrimWhitespace(value) {
  const len = value.length;
  for (let i = 0; i < len; i += 1) {
    if (!isTrimWhitespaceCode(value.charCodeAt(i))) return true;
  }
  return false;
}

function hasStructuredAnimationSource(style, styleMeta) {
  if (style === null || typeof style !== 'object') return false;
  let raw = style.animations;
  if (raw === undefined && style.animationStyle && typeof style.animationStyle === 'object') {
    raw = style.animationStyle.animations;
  }
  if (raw === undefined || raw === null) {
    const metaAnim = styleMeta && styleMeta.animationStyle;
    if (metaAnim && Array.isArray(metaAnim.animations) && metaAnim.animations.length > 0) {
      raw = metaAnim.animations;
    }
  }
  return validStructuredAnimationRecords(raw);
}

function hasStructuredTransitionSource(style, styleMeta) {
  if (style === null || typeof style !== 'object') return false;
  if (style.transitions !== undefined && style.transitions !== null) return true;
  if (style.transitionStyle && typeof style.transitionStyle === 'object'
    && style.transitionStyle.transitions !== undefined && style.transitionStyle.transitions !== null) {
    return true;
  }
  const metaAnim = styleMeta && styleMeta.animationStyle;
  return Boolean(metaAnim && Array.isArray(metaAnim.transitions) && metaAnim.transitions.length > 0);
}

// Stable identity of the pure record list a synthesized animations row is
// built from: two visits with equal record values (e.g. the same shorthand
// resolved on every element of a frame) share one synthesized UST1 row.
// Record signature strings are memoized per (frozen) record array so repeated
// frames with the same shorthand or keyframe records do not re-serialize.
const recordSignatureCache = new WeakMap();

function listSignature(list) {
  // Cached shorthand lists are frozen by `immutableRecords`; only those may
  // skip re-serialization. Mutable record lists recompute JSON every time so
  // in-place record edits never reuse a stale synthesis row key.
  if (Object.isFrozen(list)) {
    const cached = recordSignatureCache.get(list);
    if (cached !== undefined) return cached;
  }
  const items = new Array(list.length);
  for (let i = 0; i < list.length; i += 1) {
    const record = list[i];
    items[i] = record && typeof record === 'object' ? record : String(record);
  }
  const signature = JSON.stringify(items);
  if (Object.isFrozen(list)) recordSignatureCache.set(list, signature);
  return signature;
}

function recordsRowSignature(animations, transitions) {
  const a = listSignature(animations);
  if (a === null) return null;
  const t = listSignature(transitions);
  if (t === null) return null;
  return `${a}\u0000${t}`;
}

function animationRowKey(row) {
  if (!row || !Array.isArray(row.entries)) return null;
  const entries = row.entries;
  const len = entries.length;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const entry = entries[i];
    out[i] = [
      Number(entry.entryKind), Number(entry.keyframesRef), Number(entry.propertyId),
      Number(entry.duration), Number(entry.delay),
      Number(entry.easingKind), Number(entry.easingKeyword),
      Number(entry.bezierX1), Number(entry.bezierY1), Number(entry.bezierX2), Number(entry.bezierY2),
      Number(entry.stepsCount), Number(entry.stepsPosition),
      Number(entry.iterationKind), Number(entry.iterationCount),
      Number(entry.direction), Number(entry.fillMode), Number(entry.playState),
      Array.isArray(entry.easingStops) ? entry.easingStops.map(Number) : [],
    ];
  }
  return JSON.stringify(out);
}

function createHostAnimationSamplerInternal(adapter, options = {}) {
  const animV2Supported = adapter.animV2Supported === true;
  const session = adapter.createSession();
  const keyframesCache = new Map();
  const frozenUst1InputCache = new WeakMap();
  const mutableUst1Cache = new Map();
  let lastRawUst1Words = null;
  let lastKeyframesLookup = null;
  let sessionTables = null;
  let sessionKeyframes = null;
  let sessionKeyframesSignature = null;
  let disposed = false;
  let frameCount = 0;
  const lifetimeStats = {
    frames: 0,
    sampledRows: 0,
    overridesApplied: 0,
    metadataAvailable: 0,
    synthesizedRows: 0,
    fallbackBaseFlags: 0,
    scratchAllocations: 0,
    scratchReuses: 0,
  };
  // Per-frame scratch reused across sample() calls. None of it escapes the
  // call: the returned contract closure captures only the per-frame
  // `rowByNode` / `rowByNodeId` maps and the kernel output rows, and every
  // scratch array is truncated at the start of a sample so a failed frame
  // leaves no stale entries behind.
  const viewportScratch = { width: 0, height: 0 };
  const resolveResultScratch = { effectiveStyle: null, records: null, hasAny: false };
  const overlayResolveScratch = {
    animations: undefined,
    animationStyle: undefined,
    animation: undefined,
    animationPlayState: undefined,
    'animation-play-state': undefined,
  };
  const pauseEntryPool = [];
  let emptyUst1Words = null;
  const rowsScratch = [];
  const kernelRowsScratch = [];
  const nodeRowsScratch = [];
  const nodeRowPool = [];
  const visitStatesScratch = [];
  const visitStatePool = [];
  const pauseElapsedScratch = [];
  const keyframeNamesSet = new Set();
  const keyframeNamesList = [];
  const keyframeLowerList = [];
  const transitionStructuredScratch = { transitions: null };
  // Bounded memos for pure string/object-keyed parse results: shorthand
  // animation/transition strings (easing + timing parsing through the value
  // core) and KEY1 keyframe blobs keyed by the referenced name set.
  const animationShorthandCache = new Map();
  const transitionShorthandCache = new Map();
  let synthesisDoc = null;
  let synthesisDocBase = null;

  function ensureOpen() {
    if (disposed) {
      throw new HostAnimationSamplerError('host animation sampler has been disposed', HOST_SAMPLER_ERROR.DISPOSED);
    }
  }

  function rememberMutableUst1(tables, words) {
    if (mutableUst1Cache.size >= UST1_LOCAL_CACHE_LIMIT) {
      const oldest = mutableUst1Cache.keys().next().value;
      mutableUst1Cache.delete(oldest);
    }
    mutableUst1Cache.set(tables, words);
    return words;
  }

  function ust1WordsFor(tables) {
    if (tables === null || tables === undefined) {
      if (emptyUst1Words === null) emptyUst1Words = packUst1SideTables(null);
      return emptyUst1Words;
    }
    if (isObjectLike(tables)) {
      // Deeply frozen plain data (kernel-resolver freezeSideTablesDeep output or
      // decodeUst1FrozenShared docs) cannot change: cache by identity.
      if (isDeepFrozenImmutable(tables)) {
        const hit = frozenUst1InputCache.get(tables);
        if (hit !== undefined) return hit;
        const words = packUst1SideTables(sideTablesUst1Input(tables));
        frozenUst1InputCache.set(tables, words);
        return words;
      }
      // Mutable input: packUst1SideTables verifies by full lossless value key
      // (never reference-only). Then return a reference-stable words array when
      // the packed words are unchanged so session.setSideTables identity guards
      // and synthesisDocBase checks keep hitting across frames.
      const words = packUst1SideTables(sideTablesUst1Input(tables));
      const prev = mutableUst1Cache.get(tables);
      if (prev !== undefined && wordListsEqual(prev, words)) return prev;
      return rememberMutableUst1(tables, words);
    }
    const words = packUst1SideTables(tables);
    if (lastRawUst1Words !== null && wordListsEqual(lastRawUst1Words, words)) return lastRawUst1Words;
    lastRawUst1Words = words;
    return words;
  }

  function resetKeyframesCacheIfLookupChanged(lookup) {
    if (lookup !== lastKeyframesLookup) {
      keyframesCache.clear();
      lastKeyframesLookup = lookup;
    }
  }

  function keyframesWordsFor(lookup, names, cacheKey) {
    // Exact value verification of every referenced keyframe (offset, every
    // declaration key/value, timing string) on every frame. Frozen frame arrays
    // are verified once and memoized by identity; mutable arrays are walked
    // field-by-field without string concatenation. Cache hits allocate no arrays
    // and never touch encodeKey1Keyframes.
    writeKeyframesExactAndGather(names, lookup);
    const cached = keyframesCache.get(cacheKey);
    if (cached !== undefined && cached.lookup === lookup && exactScratchMatches(cached.exact)) {
      keyframesCache.delete(cacheKey);
      keyframesCache.set(cacheKey, cached);
      return cached.value;
    }
    const gathered = KF_GATHERED_POOL.slice(0, KF_GATHERED_COUNT);
    const value = gathered.length === 0 ? null : encodeKey1Keyframes({ keyframes: gathered });
    if (keyframesCache.size >= KEYFRAMES_CACHE_LIMIT) {
      const oldest = keyframesCache.keys().next().value;
      keyframesCache.delete(oldest);
    }
    keyframesCache.set(cacheKey, { lookup, value, exact: KF_EXACT_SCRATCH.slice() });
    return value;
  }

  function resolveVisitAnimationRecords(style, styleMeta, structured, pauseEntryOf) {
    if (!structured && !hasStructuredAnimationSource(style, styleMeta)) {
      const shorthand = style !== null ? style.animation : undefined;
      if (typeof shorthand === 'string' && hasNonTrimWhitespace(shorthand)) {
        const psRaw = style.animationPlayState !== undefined
          ? style.animationPlayState
          : style['animation-play-state'];
        const psKey = psRaw === undefined || psRaw === null
          ? ''
          : (Array.isArray(psRaw) ? psRaw.map((s) => String(s)).join('\u0001') : String(psRaw));
        const key = `${shorthand}\u0000${psKey}`;
        let cached = animationShorthandCache.get(key);
        if (cached === undefined) {
          const resolved = resolveAnimationRecordsForStyle(style);
          cached = Array.isArray(resolved) ? immutableRecords(resolved) : null;
          if (animationShorthandCache.size >= SHORTHAND_CACHE_LIMIT) {
            const oldest = animationShorthandCache.keys().next().value;
            animationShorthandCache.delete(oldest);
          }
          animationShorthandCache.set(key, cached);
        }
        resolveResultScratch.effectiveStyle = style;
        resolveResultScratch.records = cached === null ? EMPTY_RECORDS : cached;
        resolveResultScratch.hasAny = cached !== null && cached.length > 0;
        return resolveResultScratch;
      }
      resolveResultScratch.effectiveStyle = style;
      resolveResultScratch.records = EMPTY_RECORDS;
      resolveResultScratch.hasAny = false;
      return resolveResultScratch;
    }
    if (structured) {
      const records = structured.animations !== undefined ? structured.animations : structured;
      if (records && (Array.isArray(records) || typeof records === 'object')) {
        // `resolveAnimationRecordsForStyle` consumes synchronously and reads only
        // animations / animationStyle / animation / play-state fields (plus style
        // metadata only when `animations` is nullish, which overlay records never
        // are). Resolve on a fixed-shape scratch so property reads stay on own
        // properties; release references immediately afterwards.
        const scratch = overlayResolveScratch;
        scratch.animations = records;
        scratch.animation = !validStructuredAnimationRecords(records) && style !== null
          ? style.animation
          : undefined;
        const animationPlayState = style !== null ? style.animationPlayState : undefined;
        scratch.animationPlayState = animationPlayState;
        scratch['animation-play-state'] = animationPlayState === undefined && style !== null
          ? style['animation-play-state']
          : undefined;
        let resolved;
        try {
          resolved = resolveAnimationRecordsForStyle(scratch);
        } finally {
          scratch.animations = undefined;
          scratch.animation = undefined;
          scratch.animationPlayState = undefined;
          scratch['animation-play-state'] = undefined;
        }
        const resolvedRecords = Array.isArray(resolved) ? resolved : EMPTY_RECORDS;
        // `effectiveStyle` is only forwarded to the external pause callback (never
        // returned by `sample()`). Use a fixed-shape own-property literal covering
        // every field the runtime pause/origin logic reads instead of a prototype
        // overlay object per visit.
        const effectiveStyle = pauseEntryOf === null ? style : {
          animations: records,
          animation: style !== null ? style.animation : undefined,
          animationPlayState: style !== null ? style.animationPlayState : undefined,
          'animation-play-state': style !== null ? style['animation-play-state'] : undefined,
          animationCreatedAtMs: style !== null ? style.animationCreatedAtMs : undefined,
          createdAtMs: style !== null ? style.createdAtMs : undefined,
          animationStartAtMs: style !== null ? style.animationStartAtMs : undefined,
        };
        resolveResultScratch.effectiveStyle = effectiveStyle;
        resolveResultScratch.records = resolvedRecords;
        resolveResultScratch.hasAny = resolvedRecords.length > 0;
        return resolveResultScratch;
      }
    }
    const resolved = resolveAnimationRecordsForStyle(style);
    const resolvedRecords = Array.isArray(resolved) ? resolved : EMPTY_RECORDS;
    resolveResultScratch.effectiveStyle = style;
    resolveResultScratch.records = resolvedRecords;
    resolveResultScratch.hasAny = resolvedRecords.length > 0;
    return resolveResultScratch;
  }
  function resolveTransitionRecordsCached(style, styleMeta, transitionStructured) {
    if (transitionStructured === null && !hasStructuredTransitionSource(style, styleMeta)
      && style !== null && typeof style.transition === 'string' && hasNonTrimWhitespace(style.transition)) {
      const key = style.transition;
      let cached = transitionShorthandCache.get(key);
      if (cached === undefined) {
        const resolved = resolveTransitionRecordsForStyle(style, null);
        cached = Array.isArray(resolved) ? immutableRecords(resolved) : null;
        if (transitionShorthandCache.size >= SHORTHAND_CACHE_LIMIT) {
          const oldest = transitionShorthandCache.keys().next().value;
          transitionShorthandCache.delete(oldest);
        }
        transitionShorthandCache.set(key, cached);
      }
      return cached;
    }
    return resolveTransitionRecordsForStyle(style, transitionStructured);
  }

  function sample(frameInput) {
    ensureOpen();
    if (!isPlainRecord(frameInput)) {
      throw invalidInput('host animation sampler sample() requires a frame input object');
    }
    const visitsRaw = frameInput.visits;
    if (!Array.isArray(visitsRaw)) {
      throw invalidInput('host animation sampler sample() requires visits[]');
    }
    const tables = frameInput.tables !== undefined && frameInput.tables !== null
      ? frameInput.tables
      : null;
    const keyframesLookup = readProvider(frameInput, 'keyframesOf', 'getKeyframes');
    const animationStyleOf = readProvider(frameInput, 'animationStyleOf', 'getAnimationStyle');
    const transitionStyleOf = readProvider(frameInput, 'transitionStyleOf', 'getTransitionStyle');
    const animationTimeMs = finiteNumber(frameInput.animationTimeMs !== undefined ? frameInput.animationTimeMs : frameInput.timeMs);
    const transitionTimeMs = finiteNumber(frameInput.transitionTimeMs !== undefined ? frameInput.transitionTimeMs : frameInput.timeMs);
    const animationStartMs = finiteNumber(frameInput.animationStartMs) ?? 0;
    const transitionStartMs = finiteNumber(frameInput.transitionStartMs) ?? 0;
    const animationSamplingActive = keyframesLookup !== null && animationTimeMs !== null;
    const transitionSamplingActive = frameInput.transitions === false
      ? false
      : transitionTimeMs !== null;
    const pauseEntryOf = typeof frameInput.animationPauseEntryOf === 'function'
      ? frameInput.animationPauseEntryOf
      : null;
    const viewportRaw = frameInput.viewport;
    const viewport = viewportScratch;
    if (isPlainRecord(viewportRaw)) {
      viewport.width = finiteNumber(viewportRaw.width) ?? 0;
      viewport.height = finiteNumber(viewportRaw.height) ?? 0;
    } else {
      viewport.width = 0;
      viewport.height = 0;
    }
    const rootFontSize = finiteNumber(frameInput.rootFontSize) ?? 16;

    if (!animationSamplingActive && !transitionSamplingActive) {
      return makeInactiveContract(visitsRaw.length);
    }
    if (animationSamplingActive && transitionSamplingActive
      && (animationTimeMs !== transitionTimeMs || animationStartMs !== transitionStartMs)) {
      throw new HostAnimationSamplerError(
        `host animation sampler requires one shared clock for animations and transitions (animation ${animationTimeMs}ms@${animationStartMs} vs transition ${transitionTimeMs}ms@${transitionStartMs}); split the clocks or disable one channel`,
        HOST_SAMPLER_ERROR.CLOCK_MISMATCH,
        {
          animationTimeMs,
          transitionTimeMs,
          animationStartMs,
          transitionStartMs,
        },
      );
    }
    if (animationSamplingActive && !animV2Supported) {
      throw new HostAnimationSamplerError(
        'host animation sampler requires an anim-v2 core (ANC1 context / ANM1 metadata); the bound core rejects flags bits 2/3',
        HOST_SAMPLER_ERROR.ANIM_V2_UNAVAILABLE,
        { animV2Supported: false },
      );
    }

    const clockTimeMs = animationSamplingActive ? animationTimeMs : transitionTimeMs;
    const clockStartMs = animationSamplingActive ? animationStartMs : transitionStartMs;
    const effectiveTables = tables;
    if (animationSamplingActive && keyframesLookup !== null) resetKeyframesCacheIfLookupChanged(keyframesLookup);

    let ust1Words = ust1WordsFor(effectiveTables);
    if (synthesisDoc !== null && synthesisDocBase !== ust1Words) {
      synthesisDoc = null;
      synthesisDocBase = null;
    }
    let synthesizedRows = 0;
    let synthesisTouched = false;
    function ensureSynthesisDoc() {
      if (synthesisDoc !== null) return synthesisDoc;
      const decoded = decodeOutputSideTables(ust1Words);
      if (decoded === null || !decoded.tables || !Array.isArray(decoded.strings)) {
        throw invalidRow('host animation sampler could not decode side tables for provider synthesis');
      }
      const clonedTables = {};
      for (const kind of SIDE_TABLE_KIND) {
        clonedTables[kind] = Array.isArray(decoded.tables[kind]) ? decoded.tables[kind].slice() : [];
      }
      const strings = decoded.strings.slice();
      const stringIds = new Map();
      for (let i = 0; i < strings.length; i += 1) {
        if (typeof strings[i] === 'string' && !stringIds.has(strings[i])) stringIds.set(strings[i], i + 1);
      }
      const animationRowIds = new Map();
      for (let i = 0; i < clonedTables.animations.length; i += 1) {
        const key = animationRowKey(clonedTables.animations[i]);
        if (key !== null && !animationRowIds.has(key)) animationRowIds.set(key, i + 1);
      }
      synthesisDoc = {
        tables: clonedTables,
        strings,
        styleCount: Number.isFinite(Number(decoded.styleCount)) ? Number(decoded.styleCount) : 0,
        dirty: false,
        animationRowIds,
        packedWords: null,
        entryCache: new Map(),
        intern(text) {
          const key = String(text);
          if (stringIds.has(key)) return stringIds.get(key);
          strings.push(key);
          stringIds.set(key, strings.length);
          return strings.length;
        },
      };
      synthesisDocBase = ust1Words;
      return synthesisDoc;
    }

    // Normalize visits: resolve animation/transition records with the JS
    // walker's precedence, map runtime pause elapsed into ANC1 entries and
    // synthesize an animations row when the resolver row lacks the records.
    const rows = rowsScratch;
    const kernelRows = kernelRowsScratch;
    const nodeRows = nodeRowsScratch;
    const visitStates = visitStatesScratch;
    const pauseElapsed = pauseElapsedScratch;
    const keyframeNames = keyframeNamesSet;
    rows.length = 0;
    kernelRows.length = 0;
    nodeRows.length = 0;
    visitStates.length = 0;
    pauseElapsed.length = 0;
    keyframeNames.clear();
    let pauseEntryCount = 0;
    for (let i = 0; i < visitsRaw.length; i += 1) {
      const visit = visitsRaw[i];
      if (!isPlainRecord(visit)) {
        throw invalidVisit(`visit ${i} must be an object { node, pseudo?, styleRecordV2, tables? }`, { visitIndex: i });
      }
      const pseudo = normalizePseudo(visit.pseudo);
      const rawRow = visit.styleRecordV2 !== undefined ? visit.styleRecordV2 : visit.row;
      if (rawRow === undefined || rawRow === null) {
        throw invalidVisit(`visit ${i} requires styleRecordV2 (128-word row)`, { visitIndex: i });
      }
      const row = coerceRowWords(rawRow, i, `visit[${i}].styleRecordV2`);
      const visitTables = visit.tables !== undefined && visit.tables !== null ? visit.tables : effectiveTables;
      const style = isObjectLike(visit.style) && !Array.isArray(visit.style) ? visit.style : null;
      const styleMeta = style !== null ? styleV2MetaOf(style) : null;
      const metaAnimationStyle = styleMeta && styleMeta.animationStyle ? styleMeta.animationStyle : null;
      const rowAnimStyle = decodeVisitAnimationStyle(row, visitTables) || metaAnimationStyle;
      const rowAnimations = rowAnimStyle && Array.isArray(rowAnimStyle.animations) ? rowAnimStyle.animations : EMPTY_RECORDS;
      const rowTransitions = rowAnimStyle && Array.isArray(rowAnimStyle.transitions) ? rowAnimStyle.transitions : EMPTY_RECORDS;

      // Animations: row word 116 > animationStyleOf provider > style shorthand
      // (structured records win over the shorthand inside resolveAnimationRecordsForStyle).
      let structured = rowAnimStyle || null;
      if (!structured && animationStyleOf !== null) {
        try {
          structured = animationStyleOf(visit.node, pseudo);
        } catch (error) {
          throw new HostAnimationSamplerError(
            `host animation sampler animationStyleOf provider failed for visit ${i}: ${error && error.message ? error.message : String(error)}`,
            HOST_SAMPLER_ERROR.INVALID_INPUT,
            { cause: error, visitIndex: i },
          );
        }
        if (!isObjectLike(structured)) structured = null;
      }
      const styleAnimationShorthand = style !== null
        && typeof style.animation === 'string'
        && hasNonTrimWhitespace(style.animation);
      const hasShorthand = styleAnimationShorthand || rowAnimations.length > 0;
      const hasAnimationInput = hasShorthand || Boolean(structured);
      let effectiveStyle = style;
      let animationRecords = EMPTY_RECORDS;
      if (hasAnimationInput) {
        const resolved = resolveVisitAnimationRecords(style, styleMeta, structured, pauseEntryOf);
        effectiveStyle = resolved.effectiveStyle;
        if (resolved.hasAny) animationRecords = resolved.records;
      }

      // Transitions: row transition entries > transitionStyleOf provider >
      // style.transitions / style.transitionStyle / transition shorthand.
      let transitionRecords = null;
      if (transitionSamplingActive) {
        let transitionStructured = null;
        if (rowTransitions.length > 0) {
          transitionStructuredScratch.transitions = rowTransitions;
          transitionStructured = transitionStructuredScratch;
        }
        if (!transitionStructured && transitionStyleOf !== null) {
          try {
            transitionStructured = transitionStyleOf(visit.node, pseudo);
          } catch (error) {
            throw new HostAnimationSamplerError(
              `host animation sampler transitionStyleOf provider failed for visit ${i}: ${error && error.message ? error.message : String(error)}`,
              HOST_SAMPLER_ERROR.INVALID_INPUT,
              { cause: error, visitIndex: i },
            );
          }
        }
        transitionRecords = resolveTransitionRecordsCached(style, styleMeta, transitionStructured);
      }

      if (animationSamplingActive && animationRecords.length > 0) {
        for (let r = 0; r < animationRecords.length; r += 1) {
          const record = animationRecords[r];
          const name = record && typeof record.name === 'string' ? record.name.trim() : '';
          if (name) keyframeNames.add(name);
        }
      }

      // Runtime pause bookkeeping (M747 creation origin + paused freeze):
      // mirror sampledStyleFor's call shape — effectiveStyle carries the
      // resolved structured records so the runtime can resolve record count,
      // and a visit with no animation input still gets the removal call.
      let pauseEntry = null;
      if (animationSamplingActive && pauseEntryOf !== null) {
        if (!hasAnimationInput) {
          if (style !== null) {
            try {
              pauseEntryOf(visit.node, pseudo, style);
            } catch (error) {
              throw new HostAnimationSamplerError(
                `host animation sampler animationPauseEntryOf removal failed for visit ${i}: ${error && error.message ? error.message : String(error)}`,
                HOST_SAMPLER_ERROR.INVALID_INPUT,
                { cause: error, visitIndex: i },
              );
            }
          }
        } else {
          try {
            pauseEntry = pauseEntryOf(visit.node, pseudo, effectiveStyle);
          } catch (error) {
            throw new HostAnimationSamplerError(
              `host animation sampler animationPauseEntryOf failed for visit ${i}: ${error && error.message ? error.message : String(error)}`,
              HOST_SAMPLER_ERROR.INVALID_INPUT,
              { cause: error, visitIndex: i },
            );
          }
        }
      }
      const recordElapsed = pauseEntry && Array.isArray(pauseEntry.recordElapsedMs)
        ? pauseEntry.recordElapsedMs
        : null;
      if (recordElapsed !== null && animationRecords.length > 0) {
        // ANC1 pause entries index the visit's row and the kernel's kind-1
        // animation record order (the resolved animation record list).
        const limit = Math.min(recordElapsed.length, animationRecords.length);
        for (let r = 0; r < limit; r += 1) {
          if (Number.isFinite(recordElapsed[r])) {
            let entry = pauseEntryPool[pauseEntryCount];
            if (entry === undefined) {
              entry = { nodeRow: 0, recordIndex: 0, elapsedMs: 0 };
              pauseEntryPool[pauseEntryCount] = entry;
            }
            entry.nodeRow = i;
            entry.recordIndex = r;
            entry.elapsedMs = recordElapsed[r];
            pauseEntryCount += 1;
            pauseElapsed.push(entry);
          }
        }
      }

      // Synthesize a UST1 animations row when the resolver row lacks the
      // records the kernel must sample (provider / shorthand records, or
      // transition records absent from a row that only carries animations).
      const kernelAnimationRecords = animationSamplingActive ? animationRecords : EMPTY_RECORDS;
      const kernelTransitionRecords = transitionSamplingActive && Array.isArray(transitionRecords)
        ? transitionRecords
        : EMPTY_RECORDS;
      const animationsFromRow = kernelAnimationRecords.length > 0 && rowAnimations.length > 0;
      const transitionsFromRow = kernelTransitionRecords.length === 0 || rowTransitions.length > 0;
      let kernelRow = row;
      if ((kernelAnimationRecords.length > 0 && !animationsFromRow)
        || (kernelTransitionRecords.length > 0 && !transitionsFromRow)) {
        const doc = ensureSynthesisDoc();
        synthesisTouched = true;
        const recordKey = recordsRowSignature(kernelAnimationRecords, kernelTransitionRecords);
        let cachedEntry = recordKey !== null ? doc.entryCache.get(recordKey) : undefined;
        if (cachedEntry === undefined) {
          const built = buildAnimationsRowEntries(
            { animations: kernelAnimationRecords, transitions: kernelTransitionRecords },
            doc.intern,
          );
          cachedEntry = { synthesized: built, rowKey: built !== null ? animationRowKey(built) : null };
          if (recordKey !== null) {
            if (doc.entryCache.size >= SYNTHESIS_ENTRY_LIMIT) doc.entryCache.clear();
            doc.entryCache.set(recordKey, cachedEntry);
          }
        }
        const synthesized = cachedEntry.synthesized;
        const rowKey = cachedEntry.rowKey;
        if (synthesized !== null) {
          let rowId = rowKey !== null ? doc.animationRowIds.get(rowKey) : undefined;
          if (rowId === undefined) {
            doc.tables.animations = doc.tables.animations.concat([synthesized]);
            rowId = doc.tables.animations.length;
            if (rowKey !== null) doc.animationRowIds.set(rowKey, rowId);
            doc.dirty = true;
          }
          kernelRow = row.slice();
          kernelRow[WORD_ANIMATIONS_REF] = rowId >>> 0;
          synthesizedRows += 1;
        }
      }

      rows.push(row);
      kernelRows.push(kernelRow);
      let nodeRow = nodeRowPool[i];
      if (nodeRow === undefined) {
        nodeRow = { nodeId: 0, styleRow: 0, pseudo: null };
        nodeRowPool[i] = nodeRow;
        lifetimeStats.scratchAllocations += 1;
      } else {
        lifetimeStats.scratchReuses += 1;
      }
      nodeRow.nodeId = visit.nodeId !== undefined && Number.isInteger(visit.nodeId)
        ? visit.nodeId
        : (visit.node && Number.isInteger(visit.node.nodeId) ? visit.node.nodeId : i + 1);
      nodeRow.styleRow = i;
      nodeRow.pseudo = pseudo;
      nodeRows.push(nodeRow);
      let state = visitStatePool[i];
      if (state === undefined) {
        state = {
          node: null,
          pseudo: null,
          style: null,
          animationRecords: null,
          transitionRecords: null,
          hasAnimationInput: false,
          recordElapsed: null,
        };
        visitStatePool[i] = state;
        lifetimeStats.scratchAllocations += 1;
      } else {
        lifetimeStats.scratchReuses += 1;
      }
      state.node = visit.node;
      state.pseudo = pseudo;
      state.style = style;
      state.animationRecords = animationRecords;
      state.transitionRecords = transitionRecords;
      state.hasAnimationInput = hasAnimationInput;
      state.recordElapsed = recordElapsed;
      visitStates.push(state);
    }

    if (synthesisDoc !== null && synthesisTouched) {
      if (synthesisDoc.dirty || synthesisDoc.packedWords === null) {
        synthesisDoc.packedWords = packUst1SideTables({
          tables: synthesisDoc.tables,
          strings: synthesisDoc.strings,
          styleCount: synthesisDoc.styleCount,
        });
        synthesisDoc.dirty = false;
      }
      ust1Words = synthesisDoc.packedWords;
    }

    // Keyframes: set only when the referenced name set changes (mirrors the JS
    // per-plan KEY1 cache, but persistent across frames while the lookup
    // function identity is unchanged).
    let keyframesWords = null;
    if (animationSamplingActive) {
      let signature = '';
      if (keyframeNames.size > 0) {
        const names = keyframeNamesList;
        names.length = 0;
        for (const name of keyframeNames) names.push(name);
        keyframeLowerList.length = 0;
        for (let i = 0; i < names.length; i += 1) keyframeLowerList.push(names[i].toLowerCase());
        keyframeLowerList.sort();
        signature = keyframeLowerList.join('\u0000');
        keyframesWords = keyframesWordsFor(keyframesLookup, names, signature);
      }
      if (keyframesWords !== sessionKeyframes || signature !== sessionKeyframesSignature) {
        if (keyframesWords !== null) session.setKeyframes(keyframesWords);
        sessionKeyframes = keyframesWords;
        sessionKeyframesSignature = signature;
      }
    }

    // Side tables: UST1 words for the row's animations refs (cached by table
    // identity when callers reuse the same ASV2 tables object; synthesized
    // rows produce a fresh stream).
    if (sessionTables !== ust1Words) {
      session.setSideTables(ust1Words);
      sessionTables = ust1Words;
    }

    let flags = 0;
    if (animationSamplingActive) flags |= ANIM_KERNEL_SAMPLE_FLAGS.ANIMATIONS;
    if (transitionSamplingActive) flags |= ANIM_KERNEL_SAMPLE_FLAGS.TRANSITIONS;
    if (animV2Supported) flags |= ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT | ANIM_KERNEL_SAMPLE_FLAGS.METADATA;
    const sampleInput = {
      timeMs: clockTimeMs,
      styleRows: kernelRows,
      nodeRows,
      flags,
    };
    if (animV2Supported) {
      sampleInput.context = {
        viewport,
        rootFontSize,
        startMs: clockStartMs,
        pauseElapsed: pauseElapsed.length > 0 ? pauseElapsed : undefined,
      };
      sampleInput.metadata = true;
    }
    sampleInput.skipSideTablesDecode = true;
    let result;
    try {
      result = session.sample(sampleInput);
    } catch (error) {
      if (error instanceof AnimKernelAdapterError) {
        throw new HostAnimationSamplerError(
          `host animation sampler kernel sample failed: ${error.message}`,
          HOST_SAMPLER_ERROR.KERNEL,
          { cause: error, adapterCode: error.code },
        );
      }
      throw error;
    }
    if (result.metadata === null && animV2Supported) {
      throw new HostAnimationSamplerError(
        'host animation sampler kernel returned no ANM1 metadata block',
        HOST_SAMPLER_ERROR.KERNEL,
      );
    }

    const sampledRows = result.rows;
    if (!Array.isArray(sampledRows) || sampledRows.length !== rows.length) {
      throw new HostAnimationSamplerError(
        `host animation sampler kernel returned ${Array.isArray(sampledRows) ? sampledRows.length : 'no'} rows for ${rows.length} visits`,
        HOST_SAMPLER_ERROR.KERNEL,
      );
    }

    // Output side tables: non-empty UST1 words only when the kernel appended
    // transform/shadow rows (dirty); otherwise null so render-plan-core stages
    // the resolver tables unchanged.
    const outputSideTables = result.sideTablesWords && result.sideTablesWords.length > 0
      ? result.sideTablesWords
      : null;
    let lazyDecodedTables = null;

    // Rows handed to render-plan-core: kernel output row with word 116 zeroed
    // (the render kernel strips host-owned words, but the contract requires
    // sampled rows to arrive already free of the animations ref).
    const rowByNode = new Map();
    const rowByNodeId = new Map();
    // Pseudo-element visits are rare on an average frame; both nested maps are
    // created only when the first pseudo entry arrives.
    let pseudoRowByNode = null;
    let pseudoRowByNodeId = null;
    const metadataNodes = result.metadata && result.metadata.nodes ? result.metadata.nodes : null;
    const rowCount = sampledRows.length;
    let overridesApplied = 0;
    for (let i = 0; i < rowCount; i += 1) {
      const sampledRow = sampledRows[i];
      let outRow = sampledRow instanceof Uint32Array
        ? sampledRow
        : Uint32Array.from(sampledRow);
      if (outRow.length !== STYLE_STRIDE_WORDS) {
        throw new HostAnimationSamplerError(
          `host animation sampler kernel returned a ${outRow.length}-word row for visit ${i}`,
          HOST_SAMPLER_ERROR.KERNEL,
        );
      }
      const metadataNode = metadataNodes !== null ? metadataNodes[i] : null;
      const overrideMask = metadataNode ? metadataNode.overrideMask : 0;
      if (overrideMask !== 0) {
        let overrides = null;
        const tRefRaw = outRow[110] >>> 0;
        const sRefRaw = outRow[109] >>> 0;
        const tRef = tRefRaw === 0xffffffff ? 0 : tRefRaw;
        const sRef = sRefRaw === 0xffffffff ? 0 : sRefRaw;
        const tOk = tRef === 0 || (effectiveTables && Array.isArray(effectiveTables.transforms) && tRef <= effectiveTables.transforms.length);
        const sOk = sRef === 0 || (effectiveTables && Array.isArray(effectiveTables.shadows) && sRef <= effectiveTables.shadows.length);
        try {
          if (tOk && sOk) {
            overrides = decodeRowOverrides(rows[i], outRow, effectiveTables, overrideMask);
          } else if (result.sideTablesWords && result.sideTablesWords.length > 0) {
            if (lazyDecodedTables === null) {
              const sideWords = result.sideTablesWords;
              if (HOST_IS_LE) {
                lazyDecodedTables = decodeUst1(
                  new Uint8Array(sideWords.buffer, sideWords.byteOffset, sideWords.byteLength),
                  { uncached: true },
                );
              } else {
                const sideBytes = new Uint8Array(sideWords.length * 4);
                for (let w = 0; w < sideWords.length; w += 1) {
                  const word = sideWords[w] >>> 0;
                  sideBytes[w * 4] = word & 0xff;
                  sideBytes[w * 4 + 1] = (word >>> 8) & 0xff;
                  sideBytes[w * 4 + 2] = (word >>> 16) & 0xff;
                  sideBytes[w * 4 + 3] = word >>> 24;
                }
                lazyDecodedTables = decodeUst1(sideBytes, { uncached: true });
              }
            }
            overrides = decodeRowOverrides(rows[i], outRow, lazyDecodedTables, overrideMask);
          } else {
            overrides = decodeRowOverrides(rows[i], outRow, effectiveTables, overrideMask);
          }
        } catch (error) {
          throw new HostAnimationSamplerError(
            `host animation sampler override decode failed for visit ${i}: ${error && error.message ? error.message : String(error)}`,
            HOST_SAMPLER_ERROR.KERNEL,
            { cause: error, visitIndex: i },
          );
        }
        if (overrides !== null) overridesApplied += 1;
      }
      if (outRow[WORD_ANIMATIONS_REF] !== 0) {
        // Kernel output rows are fresh per-frame copies (the adapter slices the
        // kernel buffer for every sampled row), so word 116 is zeroed in place.
        outRow[WORD_ANIMATIONS_REF] = 0;
      }
      const state = visitStates[i];
      const pseudoKey = state.pseudo === null ? '' : state.pseudo;
      const node = state.node;
      if (node !== undefined && node !== null) {
        if (pseudoKey === '') {
          rowByNode.set(node, outRow);
        } else {
          if (pseudoRowByNode === null) pseudoRowByNode = new Map();
          let byPseudo = pseudoRowByNode.get(node);
          if (!byPseudo) {
            byPseudo = new Map();
            pseudoRowByNode.set(node, byPseudo);
          }
          byPseudo.set(pseudoKey, outRow);
        }
      }
      const nodeId = nodeRows[i].nodeId;
      if (pseudoKey === '') {
        rowByNodeId.set(nodeId, outRow);
      } else {
        if (pseudoRowByNodeId === null) pseudoRowByNodeId = new Map();
        let byPseudoId = pseudoRowByNodeId.get(nodeId);
        if (!byPseudoId) {
          byPseudoId = new Map();
          pseudoRowByNodeId.set(nodeId, byPseudoId);
        }
        byPseudoId.set(pseudoKey, outRow);
      }
    }

    // Animation meta parity with the JS walker (`sampledStyleFor`).
    let animationMeta = null;
    if (animationSamplingActive) {
      let count = 0;
      let runningCount = 0;
      const elapsedMs = animationTimeMs - animationStartMs;
      for (let i = 0; i < visitStates.length; i += 1) {
        const state = visitStates[i];
        if (!state.hasAnimationInput) continue;
        count += 1;
        const records = state.animationRecords;
        for (let r = 0; r < records.length; r += 1) {
          if (animationRecordIsRunning(records[r], keyframesLookup, elapsedMs, state.recordElapsed, r)) {
            runningCount += 1;
            break;
          }
        }
      }
      if (count > 0) {
        animationMeta = Object.freeze({
          count,
          runningCount,
          timeMs: animationTimeMs,
        });
      }
    }

    // Transition meta parity with the JS walker: counts sum the kernel ANM1
    // per-node transition counters; `count` is the number of visits sampled
    // while the transition channel is active.
    let transitionMeta = null;
    if (transitionSamplingActive) {
      const nodes = result.metadata && Array.isArray(result.metadata.nodes) ? result.metadata.nodes : EMPTY_RECORDS;
      let runningCount = 0;
      let trackCount = 0;
      let startedCount = 0;
      let retargetedCount = 0;
      let settledCount = 0;
      for (let n = 0; n < nodes.length; n += 1) {
        const node = nodes[n];
        if (node.runningCount > 0) runningCount += 1;
        trackCount += node.trackCount;
        startedCount += node.startedCount;
        retargetedCount += node.retargetedCount;
        settledCount += node.settledCount;
      }
      transitionMeta = Object.freeze({
        count: visitStates.length,
        runningCount,
        trackCount,
        startedCount,
        retargetedCount,
        settledCount,
        timeMs: transitionTimeMs,
        originMs: transitionStartMs,
      });
    }

    // Release pooled per-visit references and per-frame scratch before the
    // contract is handed out: the returned closure only reads `rowByNode` /
    // `rowByNodeId` and the fresh output rows, so an idle sampler must not pin
    // the last frame's nodes, styles or records.
    for (let i = 0; i < visitStates.length; i += 1) {
      const state = visitStates[i];
      state.node = null;
      state.style = null;
      state.animationRecords = null;
      state.transitionRecords = null;
      state.recordElapsed = null;
    }
    transitionStructuredScratch.transitions = null;
    resolveResultScratch.effectiveStyle = null;
    resolveResultScratch.records = null;

    frameCount += 1;
    lifetimeStats.frames += 1;
    lifetimeStats.sampledRows += rows.length;
    lifetimeStats.overridesApplied += overridesApplied;
    lifetimeStats.synthesizedRows += synthesizedRows;
    if (result.metadata !== null) lifetimeStats.metadataAvailable += 1;

    const frameStats = Object.freeze({
      sampledRows: rows.length,
      overridesApplied,
      metadataAvailable: result.metadata !== null ? 1 : 0,
      animationMetaPresent: animationMeta !== null ? 1 : 0,
      transitionMetaPresent: transitionMeta !== null ? 1 : 0,
      synthesizedRows,
      flags,
      timeMs: clockTimeMs,
      startMs: clockStartMs,
    });
    rows.length = 0;
    kernelRows.length = 0;
    nodeRows.length = 0;
    visitStates.length = 0;
    pauseElapsed.length = 0;
    keyframeNames.clear();

    function rowOf(node, pseudo) {
      const pseudoKey = pseudo === undefined || pseudo === null || pseudo === '' ? '' : pseudo;
      if (node === undefined || node === null) return null;
      let row = null;
      if (pseudoKey === '') {
        row = rowByNode.get(node) || null;
        if (row === null) {
          const nid = node.nodeId;
          if (typeof nid === 'number' && Number.isInteger(nid)) row = rowByNodeId.get(nid) || null;
        }
      } else {
        if (pseudoRowByNode !== null) {
          const byPseudo = pseudoRowByNode.get(node);
          if (byPseudo) row = byPseudo.get(pseudoKey) || null;
        }
        if (row === null && pseudoRowByNodeId !== null) {
          const nid = node.nodeId;
          if (typeof nid === 'number' && Number.isInteger(nid)) {
            const byPseudoId = pseudoRowByNodeId.get(nid);
            if (byPseudoId) row = byPseudoId.get(pseudoKey) || null;
          }
        }
      }
      if (row === null) return null;
      return { row };
    }

    return {
      active: true,
      rowOf,
      sideTables: outputSideTables,
      animationMeta,
      transitionMeta,
      stats: frameStats,
    };
  }

  function makeInactiveContract(visitCount) {
    frameCount += 1;
    lifetimeStats.frames += 1;
    return {
      active: false,
      rowOf: () => null,
      sideTables: null,
      animationMeta: null,
      transitionMeta: null,
      stats: Object.freeze({
        sampledRows: 0,
        overridesApplied: 0,
        metadataAvailable: 0,
        animationMetaPresent: 0,
        transitionMetaPresent: 0,
        synthesizedRows: 0,
        flags: 0,
        visits: visitCount,
        inactive: 1,
      }),
    };
  }

  function dispose() {
    if (disposed) return false;
    disposed = true;
    return session.dispose();
  }

  function report() {
    return Object.freeze({
      schema: HOST_ANIMATION_SAMPLER_SCHEMA,
      animV2Supported,
      disposed,
      frames: frameCount,
      stats: Object.freeze({ ...lifetimeStats }),
      adapter: typeof adapter.report === 'function' ? adapter.report() : null,
    });
  }

  return {
    schema: HOST_ANIMATION_SAMPLER_SCHEMA,
    animV2Supported,
    get disposed() {
      return disposed;
    },
    get frames() {
      return frameCount;
    },
    sample,
    dispose,
    report,
  };
}

/**
 * Create a host animation sampler owning one persistent anim kernel session.
 * `options` accepts any `createAnimKernelAdapter` core source (`core`,
 * `unifiedCore`, `animKernel`, `animKernelAdapter`, `exports`+`memory`,
 * `wasmBytes`, or an existing adapter).
 */
export function createHostAnimationSampler(options = {}) {
  if (!isObjectLike(options)) {
    throw invalidInput('createHostAnimationSampler requires an options object with a unified-core source');
  }
  const adapter = createAnimKernelAdapter(options);
  return createHostAnimationSamplerInternal(adapter, options);
}

export default createHostAnimationSampler;
