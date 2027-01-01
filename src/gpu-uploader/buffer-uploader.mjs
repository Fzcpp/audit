// WebGL2 instance / order-index VBO dirty-range uploader.
// Pure JS, browser-safe: inject a real WebGL2 context or a mock gl object.
// Initial allocation and low-frequency capacity growth reuse the same WebGLBuffer
// handle and upload the full CPU mirror once (preserving every previously valid byte).
// Steady-state uploads only merge dirty byte ranges and issue bufferSubData.

import { createGLStateCache, stateCacheBindEpoch } from './state-cache.mjs';

export const DEFAULT_MERGE_GAP_BYTES = 64;
export const MERGE_GAP_BYTES = DEFAULT_MERGE_GAP_BYTES;
export const DEFAULT_GROWTH_FACTOR = 2;
export const MIN_ORDER_CAPACITY_INDICES = 16;

const BOUNDS_SCRATCH = [0, 0];
// Uploaders on the same gl share a default state cache (and, when the caller
// supplies options.stateCache, that cache is the shared state). The binding
// epoch is therefore tracked per state cache, not per uploader: when another
// uploader sharing the cache rebinds the raw GL target (e.g. a nested upload),
// the outer loop sees the epoch change and re-asserts its own buffer.
const DEFAULT_STATE_CACHES = new WeakMap();
const SHARED_BINDING_EPOCHS = new WeakMap();

function defaultStateCacheFor(gl) {
  let cache = DEFAULT_STATE_CACHES.get(gl);
  if (!cache) {
    cache = createGLStateCache(gl);
    DEFAULT_STATE_CACHES.set(gl, cache);
  }
  return cache;
}

function bindingEpochOf(cache) {
  return (SHARED_BINDING_EPOCHS.get(cache) || 0) + stateCacheBindEpoch(cache);
}

function bumpBindingEpoch(cache) {
  const next = (SHARED_BINDING_EPOCHS.get(cache) || 0) + 1;
  SHARED_BINDING_EPOCHS.set(cache, next);
  return next;
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

// Safe one-shot description for error messages. String() on a hostile value
// (throwing toString/valueOf, a Proxy whose traps throw) must never replace
// the intended RangeError/TypeError with the attacker's own error.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

// Canonicalize -0 to +0 so offsets/lengths never surface signed zero
// (Object.is distinguishes them) in results, snapshots, or staging keys.
function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${describeValue(value)}`);
  }
  return normalizeZero(value);
}

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${describeValue(value)}`);
  }
  return value;
}

const MAX_INT32_BYTE_LENGTH = 0x7fffffff;

function requireByteLengthWithinInt32(byteLength, label) {
  if (!(byteLength <= MAX_INT32_BYTE_LENGTH)) {
    throw new RangeError(`${label}: byteLength ${describeValue(byteLength)} exceeds the Int32 dirty-range limit ${MAX_INT32_BYTE_LENGTH}`);
  }
  return byteLength;
}

// Read one property with a safe fallback for hostile inputs. Throwing
// getters and throwing Proxy traps must not leak the caller's error (or,
// worse, abort halfway with ranges half-committed) through tolerant APIs.
function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : NaN;
}

function safePositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

// Own-property-only length read (prototype lengths are ignored) that rejects
// anything but a true in-range array-index-style count. Returns -1 when the
// value cannot be trusted as a length (Symbol, NaN, fraction, negative,
// overflow, throwing getter, inherited/non-own "length").
function safeOwnLength(value) {
  let raw;
  try {
    const desc = Object.getOwnPropertyDescriptor(value, 'length');
    if (desc && 'value' in desc) {
      raw = desc.value;
    } else if (ArrayBuffer.isView(value)) {
      // Typed-array length lives on the prototype, not as an own data
      // property; it is engine-controlled, so a validated read is trusted.
      raw = safeGet(value, 'length');
    } else {
      return -1;
    }
  } catch {
    return -1;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0xfffffffe) return -1;
  return normalizeZero(raw);
}

function byteViewOf(source, label) {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer) {
    return new Uint8Array(source);
  }
  if (Array.isArray(source)) {
    const len = safeOwnLength(source);
    if (len < 0) {
      throw new TypeError(`${label}: expected Float32Array, Uint8Array, typed array view, or ArrayBuffer`);
    }
    const view = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      const el = safeGet(source, i);
      if (typeof el !== 'number' || !Number.isFinite(el)) {
        throw new TypeError(`${label}: plain-array byte source at [${i}] must be a finite number, got ${describeValue(el)}`);
      }
      view[i] = el & 0xff;
    }
    return view;
  }
  throw new TypeError(`${label}: expected Float32Array, Uint8Array, typed array view, or ArrayBuffer`);
}

function normalizeBoundsInto(raw, label, out) {
  let start;
  let end;
  if (Array.isArray(raw) || (ArrayBuffer.isView(raw) && typeof raw.BYTES_PER_ELEMENT === 'number')) {
    if (safeOwnLength(raw) < 2) throw new RangeError(`${label}: tuple range requires [start, end]`);
    start = safeGet(raw, 0);
    end = safeGet(raw, 1);
  } else if (raw && typeof raw === 'object') {
    // Branch selection keeps the original lazy read shape (condition read,
    // then assignment re-read): a throwing getter still aborts the whole
    // call before anything is committed, and fields of unselected branches
    // are never touched. Arithmetic branches pass values through
    // safeNumber first, so Symbol/BigInt/hostile values can never reach
    // arithmetic that coerce-throws with the wrong error class.
    if (raw.byteStart !== undefined || raw.byteEnd !== undefined) {
      start = raw.byteStart;
      end = raw.byteEnd;
    } else if (raw.indexStart !== undefined || raw.indexEnd !== undefined) {
      const s = safeNumber(raw.indexStart);
      const e = safeNumber(raw.indexEnd);
      start = Number.isNaN(s) ? undefined : s * 4;
      end = Number.isNaN(e) ? undefined : e * 4;
    } else if (raw.byteOffset !== undefined && raw.byteLength !== undefined) {
      const s = safeNumber(raw.byteOffset);
      const l = safeNumber(raw.byteLength);
      start = Number.isNaN(s) || Number.isNaN(l) ? undefined : s;
      end = Number.isNaN(s) || Number.isNaN(l) ? undefined : s + l;
    } else if (raw.start !== undefined || raw.end !== undefined) {
      start = raw.start;
      end = raw.end;
    } else if (raw.offset !== undefined && raw.length !== undefined) {
      const s = safeNumber(raw.offset);
      const l = safeNumber(raw.length);
      start = Number.isNaN(s) || Number.isNaN(l) ? undefined : s;
      end = Number.isNaN(s) || Number.isNaN(l) ? undefined : s + l;
    }
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    throw new RangeError(`${label}: invalid byte range [${describeValue(start)}, ${describeValue(end)})`);
  }
  out[0] = normalizeZero(start);
  out[1] = normalizeZero(end);
}

function normalizeMergeBoundsInto(raw, out) {
  let start;
  let end;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    start = safeGet(raw, 0);
    end = safeGet(raw, 1);
  } else if (raw && typeof raw === 'object') {
    const startField = safeGet(raw, 'start');
    const endField = safeGet(raw, 'end');
    if (startField !== undefined || endField !== undefined) {
      start = startField;
      end = endField;
    } else {
      const byteOffset = safeGet(raw, 'byteOffset');
      const byteLength = safeGet(raw, 'byteLength');
      if (byteOffset !== undefined && byteLength !== undefined) {
        const s = safeNumber(byteOffset);
        const l = safeNumber(byteLength);
        start = s;
        end = Number.isNaN(s) || Number.isNaN(l) ? NaN : s + l;
      } else {
        start = safeGet(raw, 'byteStart');
        end = safeGet(raw, 'byteEnd');
      }
    }
  }
  out[0] = typeof start === 'number' ? normalizeZero(start) : start;
  out[1] = typeof end === 'number' ? normalizeZero(end) : end;
}

function siftDownFlatPairs(arr, root, size) {
  for (;;) {
    let child = root * 2 + 1;
    if (child >= size) return;
    const leftStart = arr[child * 2];
    const rightStart = child + 1 < size ? arr[(child + 1) * 2] : -1;
    if (child + 1 < size
      && (rightStart > leftStart
        || (rightStart === leftStart && arr[(child + 1) * 2 + 1] > arr[child * 2 + 1]))) {
      child += 1;
    }
    const rootStart = arr[root * 2];
    const rootEnd = arr[root * 2 + 1];
    const childStart = arr[child * 2];
    const childEnd = arr[child * 2 + 1];
    if (rootStart > childStart || (rootStart === childStart && rootEnd >= childEnd)) return;
    arr[root * 2] = childStart;
    arr[root * 2 + 1] = childEnd;
    arr[child * 2] = rootStart;
    arr[child * 2 + 1] = rootEnd;
    root = child;
  }
}

function sortFlatPairs(arr, pairCount) {
  if (pairCount < 2) return;
  // Append-arrival fast path: dirty ranges usually arrive already sorted
  // (per-instance field writes, sequential instances). A single O(n)
  // orderedness probe (with a tie-break on end, matching the sort order
  // below) skips the O(n log n) heap sort entirely. The probe only reads;
  // a pair out of order falls through to the existing sort unchanged.
  let alreadySorted = true;
  for (let i = 1; i < pairCount; i += 1) {
    const ps = arr[(i - 1) * 2];
    const pe = arr[(i - 1) * 2 + 1];
    const s = arr[i * 2];
    const e = arr[i * 2 + 1];
    if (ps > s || (ps === s && pe > e)) { alreadySorted = false; break; }
  }
  if (alreadySorted) return;
  if (pairCount <= 32) {
    for (let i = 1; i < pairCount; i += 1) {
      const s = arr[i * 2];
      const e = arr[i * 2 + 1];
      let j = i - 1;
      while (j >= 0) {
        const js = arr[j * 2];
        const je = arr[j * 2 + 1];
        if (js < s || (js === s && je <= e)) break;
        arr[(j + 1) * 2] = js;
        arr[(j + 1) * 2 + 1] = je;
        j -= 1;
      }
      arr[(j + 1) * 2] = s;
      arr[(j + 1) * 2 + 1] = e;
    }
    return;
  }
  for (let start = (pairCount >> 1) - 1; start >= 0; start -= 1) {
    siftDownFlatPairs(arr, start, pairCount);
  }
  for (let end = pairCount - 1; end > 0; end -= 1) {
    const ts = arr[0];
    const te = arr[1];
    arr[0] = arr[end * 2];
    arr[1] = arr[end * 2 + 1];
    arr[end * 2] = ts;
    arr[end * 2 + 1] = te;
    siftDownFlatPairs(arr, 0, end);
  }
}

function normalizeGap(gapBytes) {
  return typeof gapBytes === 'number' && Number.isFinite(gapBytes) && gapBytes > 0 ? gapBytes : 0;
}

// Tolerant numeric option sanitizers for mergeByteRanges/order merges: bad
// types (Symbol, BigInt, strings) can never throw or corrupt ranges; they
// degrade to the documented defaults instead.
function sanitizeAlignBytes(value) {
  const align = safePositiveInt(value);
  return align === undefined ? 1 : align;
}

function sanitizeMaxByteLength(value) {
  // Negative finite maxima are kept: every range clamps to an empty end and
  // is dropped, matching the pre-hardening behavior.
  return typeof value === 'number' && !Number.isNaN(value) ? normalizeZero(value) : Infinity;
}

function mergeFlatPairsInPlace(flat, pairCount, gapBytes) {
  if (pairCount === 0) return 0;
  sortFlatPairs(flat, pairCount);
  const gap = normalizeGap(gapBytes);
  let outCount = 1;
  for (let i = 1; i < pairCount; i += 1) {
    const s = flat[i * 2];
    const e = flat[i * 2 + 1];
    const lastEnd = flat[outCount * 2 - 1];
    if (s - lastEnd <= gap) {
      if (e > lastEnd) flat[outCount * 2 - 1] = e;
    } else {
      flat[outCount * 2] = s;
      flat[outCount * 2 + 1] = e;
      outCount += 1;
    }
  }
  return outCount;
}

function mergeNormalizedFlatInto(srcFlat, srcCount, gapBytes, alignBytes, maxByteLength, outFlat) {
  let n = 0;
  for (let i = 0; i < srcCount; i += 1) {
    let start = srcFlat[i * 2];
    let end = srcFlat[i * 2 + 1];
    if (start < 0) start = 0;
    if (end > maxByteLength) end = maxByteLength;
    if (alignBytes > 1) {
      start = Math.floor(start / alignBytes) * alignBytes;
      end = Math.min(maxByteLength, Math.ceil(end / alignBytes) * alignBytes);
    }
    if (end > start) {
      outFlat[n * 2] = start;
      outFlat[n * 2 + 1] = end;
      n += 1;
    }
  }
  return mergeFlatPairsInPlace(outFlat, n, gapBytes);
}

function isPairTuple(value) {
  // Safe reads: a Proxy/getter that throws must classify as "not a pair",
  // never leak its own error. -0 elements are normalized by the bound
  // normalizers, so pair detection does not need to special-case them.
  return Array.isArray(value) && safeOwnLength(value) === 2
    && typeof safeGet(value, 0) === 'number' && typeof safeGet(value, 1) === 'number';
}

function mergeByteRanges(ranges, options = {}) {
  // Tolerant utility contract (see the hostile-input tests): bad option
  // types, throwing getters/Proxies and throwing iterators degrade to
  // defaults / dropped entries instead of throwing. Every option and entry
  // field is read once through safeGet into a local.
  let gapBytes = 0;
  let alignBytes = 1;
  let maxByteLength = Infinity;
  if (typeof options === 'number') {
    gapBytes = options;
  } else if (options && typeof options === 'object') {
    const gapOption = safeGet(options, 'gapBytes');
    if (gapOption !== undefined) gapBytes = gapOption;
    else {
      const maxGapBytesOption = safeGet(options, 'maxGapBytes');
      if (maxGapBytesOption !== undefined) gapBytes = maxGapBytesOption;
      else {
        const maxGapOption = safeGet(options, 'maxGap');
        if (maxGapOption !== undefined) gapBytes = maxGapOption;
      }
    }
    const alignOption = safeGet(options, 'alignBytes');
    if (alignOption !== undefined) alignBytes = sanitizeAlignBytes(alignOption);
    const maxOption = safeGet(options, 'maxByteLength');
    if (maxOption !== undefined) maxByteLength = sanitizeMaxByteLength(maxOption);
  }
  if (ranges === undefined || ranges === null) return [];

  let entries = ranges;
  let entryCount = 0;
  let singleEntry = false;
  if (isPairTuple(ranges)) {
    singleEntry = true;
    entryCount = 1;
  } else if (Array.isArray(ranges)) {
    const len = safeOwnLength(ranges);
    if (len < 0) return [];
    entryCount = len;
  } else {
    const iteratorFn = typeof ranges === 'string' ? undefined : safeGet(ranges, Symbol.iterator);
    if (typeof iteratorFn === 'function') {
      const collected = [];
      try {
        const iterator = iteratorFn.call(ranges);
        if (iterator && (typeof iterator === 'object' || typeof iterator === 'function')) {
          for (;;) {
            let step;
            try {
              step = iterator.next();
            } catch {
              break;
            }
            if (!step || (typeof step !== 'object' && typeof step !== 'function')) break;
            let done;
            try {
              done = step.done;
            } catch {
              break;
            }
            if (done) break;
            let value;
            try {
              value = step.value;
            } catch {
              break;
            }
            collected.push(value);
          }
        }
      } catch {
        // Keep whatever was collected before the iterator misbehaved.
      }
      entries = collected;
      entryCount = collected.length;
    } else {
      singleEntry = true;
      entryCount = 1;
    }
  }

  const flat = [];
  let pairCount = 0;
  for (let i = 0; i < entryCount; i += 1) {
    const raw = singleEntry ? entries : safeGet(entries, i);
    normalizeMergeBoundsInto(raw, BOUNDS_SCRATCH);
    let start = BOUNDS_SCRATCH[0];
    let end = BOUNDS_SCRATCH[1];
    if (typeof start !== 'number' || typeof end !== 'number' || Number.isNaN(start) || Number.isNaN(end)) continue;
    if (start < 0) start = 0;
    if (end > maxByteLength) end = maxByteLength;
    if (alignBytes > 1) {
      start = Math.floor(start / alignBytes) * alignBytes;
      end = Math.min(maxByteLength, Math.ceil(end / alignBytes) * alignBytes);
    }
    // Non-finite bounds are not byte ranges: an Infinity end that no finite
    // maxByteLength clamped (e.g. [[0, Infinity]] with defaults) is dropped
    // rather than emitted as a bogus tuple.
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end > start) {
      flat.push(normalizeZero(start), normalizeZero(end));
      pairCount += 1;
    }
  }
  const mergedCount = mergeFlatPairsInPlace(flat, pairCount, gapBytes);
  const result = new Array(mergedCount);
  for (let i = 0; i < mergedCount; i += 1) {
    result[i] = [normalizeZero(flat[i * 2]), normalizeZero(flat[i * 2 + 1])];
  }
  return result;
}

function nextPowerOfTwo(value) {
  let result = 1;
  while (result < value) result *= 2;
  return result;
}

export function createInstanceBufferUploader(gl, options = {}) {
  if (!isObjectLike(gl)) throw new TypeError('createInstanceBufferUploader: gl must be a WebGL2 context or mock object');
  // null options mean "defaults" (like a missing argument); any other
  // non-object-like value is a programmer error.
  if (options === null) options = {};
  if (!isObjectLike(options)) throw new TypeError('createInstanceBufferUploader: options must be an object');

  // Snapshot every option exactly once into a local. A hostile getter that
  // changes its answer between reads (or that reenters the constructor)
  // must not be able to validate one value and then install another.
  const optTarget = options.target;
  const optUsage = options.usage;
  const optMergeGapBytes = options.mergeGapBytes;
  const optAlignBytes = options.alignBytes;
  const optGrowthFactor = options.growthFactor;
  const optOrderMergeGapBytes = options.orderMergeGapBytes;
  const optOrderTarget = options.orderTarget;
  const optOrderUsage = options.orderUsage;
  const suppliedStateCache = options.stateCache;
  const optBuffer = options.buffer;
  const optOrderBuffer = options.orderBuffer;
  const optStrideBytes = options.strideBytes;
  const optCapacityInstances = options.capacityInstances;

  const target = optTarget !== undefined ? optTarget
    : (gl.ARRAY_BUFFER !== undefined ? gl.ARRAY_BUFFER : 0x8892);
  const usage = optUsage !== undefined ? optUsage
    : (gl.DYNAMIC_DRAW !== undefined ? gl.DYNAMIC_DRAW : 0x88E8);
  const mergeGapBytes = optMergeGapBytes !== undefined ? optMergeGapBytes : DEFAULT_MERGE_GAP_BYTES;
  const alignBytes = optAlignBytes !== undefined ? optAlignBytes : 4;
  const growthFactor = optGrowthFactor !== undefined ? optGrowthFactor : DEFAULT_GROWTH_FACTOR;
  if (typeof mergeGapBytes !== 'number' || !Number.isFinite(mergeGapBytes) || mergeGapBytes < 0) {
    throw new RangeError(`createInstanceBufferUploader: invalid mergeGapBytes ${describeValue(mergeGapBytes)}`);
  }
  if (!Number.isInteger(alignBytes) || alignBytes < 1) {
    throw new RangeError(`createInstanceBufferUploader: invalid alignBytes ${describeValue(alignBytes)}`);
  }
  if (typeof growthFactor !== 'number' || !Number.isFinite(growthFactor) || growthFactor < 1) {
    throw new RangeError(`createInstanceBufferUploader: invalid growthFactor ${describeValue(growthFactor)}`);
  }
  const orderMergeGapOption = optOrderMergeGapBytes !== undefined ? optOrderMergeGapBytes : 0;
  if (typeof orderMergeGapOption !== 'number' || !Number.isFinite(orderMergeGapOption) || orderMergeGapOption < 0) {
    throw new RangeError(`createInstanceBufferUploader: invalid orderMergeGapBytes ${describeValue(orderMergeGapOption)}`);
  }

  const orderTarget = optOrderTarget !== undefined ? optOrderTarget
    : (gl.ELEMENT_ARRAY_BUFFER !== undefined ? gl.ELEMENT_ARRAY_BUFFER : target);
  const orderUsage = optOrderUsage !== undefined ? optOrderUsage : usage;
  const ownsStateCache = !suppliedStateCache;
  // Uploaders on one gl must share one state cache to coordinate raw buffer
  // bindings: omitted stateCache defaults to the per-gl shared cache; callers
  // supplying options.stateCache are responsible for sharing that cache.
  // A supplied cache must actually implement bindBuffer + invalidateAll;
  // anything else is rejected now instead of failing mid-upload later.
  if (suppliedStateCache) {
    const bindOk = isObjectLike(suppliedStateCache) && typeof safeGet(suppliedStateCache, 'bindBuffer') === 'function';
    const invalidateOk = isObjectLike(suppliedStateCache) && typeof safeGet(suppliedStateCache, 'invalidateAll') === 'function';
    if (!bindOk || !invalidateOk) {
      throw new TypeError('createInstanceBufferUploader: options.stateCache must implement bindBuffer and invalidateAll');
    }
  }
  let stateCache = suppliedStateCache || defaultStateCacheFor(gl);

  let buffer = optBuffer !== undefined ? optBuffer : null;
  let orderBuffer = optOrderBuffer !== undefined ? optOrderBuffer : null;
  let initialized = false;
  let capacityInstances = 0;
  let strideBytes = optStrideBytes !== undefined ? optStrideBytes : 0;
  let staging = null;
  let stagingF32 = null;

  let orderInitialized = false;
  let orderCapacityIndices = 0;
  let prevOrderLength = 0;
  const orderMergeGapBytes = orderMergeGapOption;
  let orderMirror = new Uint32Array(0);
  let orderBytes = new Uint8Array(0);

  let dirtyFlat = new Int32Array(512);
  let dirtyCount = 0;
  // Append fast-path tail for pushDirtyPair: the tail pair [tailStart,
  // tailEnd) is already queued at dirty index tailIndex (or is absent when
  // tailIndex < 0) and a new pair that overlaps/touches it within the merge
  // gap extends that pair in place instead of appending a doomed duplicate.
  // The tail is only ever the last pair appended through pushDirtyPair:
  // flushes, re-queues, clears and growth clears invalidate it, and the merge
  // step re-sorts + coalesces everything anyway, so merged output and uploaded
  // bytes are unchanged - only the pending pair count shrinks.
  let dirtyTailIndex = -1;
  let dirtyTailStart = 0;
  let dirtyTailEnd = 0;
  // Reusable failure re-queue storage (grown only when a larger tail is
  // re-queued) so the flush-failure retry path copies no fresh Int32Array.
  let requeueFlat = null;
  let mergeScratch = new Int32Array(512);
  const mergeScratchSpares = [];
  let lastFlushFlat = new Int32Array(512);
  let lastFlushCount = 0;
  let orderRangesFlat = new Int32Array(1024);
  let orderMergedFlat = new Int32Array(1024);
  // Reentrancy guards: a bufferSubData callback may re-enter flushUploads on
  // the same uploader; setOrderIndex is rejected while an order upload is
  // active (concurrent range normalization/upload would race the outer order
  // snapshot and mirror). Depth counters are saved/restored per call (never
  // cleared by a nested return), so the outermost upload stays outermost
  // across all its ranges. The outermost upload owns the shared report fields
  // (lastUploads / lastOrderUpload); every active nesting level gets its own
  // scratch array so an outer loop keeps reading its own merged ranges. A
  // nested upload may also rebind the raw GL target when orderTarget ===
  // target; the shared per-stateCache binding epoch lets each loop re-assert
  // its own buffer.
  let flushDepth = 0;
  let orderDepth = 0;
  let orderBuilding = false;
  let markSnapshotFlat = null;
  const boundsScratch = [0, 0];

  let viewMemoBuffer = null;
  let viewMemoOffset = -1;
  let viewMemoLength = -1;
  let viewMemoBytes = null;

  let fullInitBytes = 0;
  let growthEvents = 0;
  let instanceBufferDataCalls = 0;
  let orderBufferDataCalls = 0;
  let totalBufferSubDataCalls = 0;
  let totalBufferSubDataBytes = 0;
  let lastOrderCalls = 0;
  let lastOrderBytes = 0;

  function byteViewCached(source, label) {
    if (source instanceof Uint8Array) return source;
    if (ArrayBuffer.isView(source)) {
      const buf = source.buffer;
      const off = source.byteOffset;
      const len = source.byteLength;
      if (buf === viewMemoBuffer && off === viewMemoOffset && len === viewMemoLength) {
        return viewMemoBytes;
      }
      const view = new Uint8Array(buf, off, len);
      viewMemoBuffer = buf;
      viewMemoOffset = off;
      viewMemoLength = len;
      viewMemoBytes = view;
      return view;
    }
    return byteViewOf(source, label);
  }

  function copySourcePrefix(dst, dstOffset, src, length) {
    if (length === src.byteLength) dst.set(src, dstOffset);
    else dst.set(src.subarray(0, length), dstOffset);
  }

  // Per-range byte views handed to gl.bufferSubData from flushUploads.
  // Steady-state frames re-dirty the same merged ranges every frame, so a
  // view over the uploader-owned staging buffer is cached per (buffer,
  // byteOffset, length) triple and reused instead of allocating a fresh
  // Uint8Array per range per frame. Views alias staging, so payload bytes are
  // unchanged; only the object identity is reused. Cleared whenever staging
  // is reallocated so old staging buffers are never retained.
  const RANGE_VIEW_SLOTS = 16;
  const rangeViewBuffers = new Array(RANGE_VIEW_SLOTS).fill(null);
  const rangeViewOffsets = new Float64Array(RANGE_VIEW_SLOTS);
  const rangeViewLengths = new Float64Array(RANGE_VIEW_SLOTS);
  const rangeViewBytes = new Array(RANGE_VIEW_SLOTS).fill(null);
  let rangeViewNext = 0;

  function clearRangeViewCache() {
    rangeViewBuffers.fill(null);
    rangeViewBytes.fill(null);
  }

  function rangeViewOf(buffer, byteOffset, length) {
    for (let i = 0; i < RANGE_VIEW_SLOTS; i += 1) {
      const view = rangeViewBytes[i];
      if (view !== null && rangeViewBuffers[i] === buffer
        && rangeViewOffsets[i] === byteOffset && rangeViewLengths[i] === length
        && view.byteLength === length) {
        return view;
      }
    }
    const view = new Uint8Array(buffer, byteOffset, length);
    const slot = rangeViewNext;
    rangeViewNext = slot + 1 === RANGE_VIEW_SLOTS ? 0 : slot + 1;
    rangeViewBuffers[slot] = buffer;
    rangeViewOffsets[slot] = byteOffset;
    rangeViewLengths[slot] = length;
    rangeViewBytes[slot] = view;
    return view;
  }

  function invalidateDirtyTail() {
    dirtyTailIndex = -1;
  }

  function pushDirtyPair(start, end) {
    if (end <= start) return;
    // Coalesce against the append tail: a pair that overlaps or touches the
    // previous queued pair within the merge gap extends that pair in place.
    // Order-independent merges at flush time make this byte-identical to
    // appending a separate pair, but it stops per-field writes to one instance
    // from queueing one pending pair per field. The gap test uses the same
    // condition as mergeFlatPairsInPlace (s - lastEnd <= gap), so a pair that
    // would NOT merge at flush time (gap > mergeGapBytes) is never folded.
    if (dirtyTailIndex >= 0 && dirtyTailIndex < dirtyCount
      && start - dirtyTailEnd <= mergeGapBytes && dirtyTailStart - end <= mergeGapBytes) {
      if (start < dirtyTailStart) {
        dirtyTailStart = start;
        dirtyFlat[dirtyTailIndex * 2] = start;
      }
      if (end > dirtyTailEnd) {
        dirtyTailEnd = end;
        dirtyFlat[dirtyTailIndex * 2 + 1] = end;
      }
      return;
    }
    const neededInts = (dirtyCount + 1) * 2;
    if (neededInts > dirtyFlat.length) {
      const grown = new Int32Array(Math.max(neededInts, dirtyFlat.length * 2));
      grown.set(dirtyFlat);
      dirtyFlat = grown;
    }
    dirtyFlat[dirtyCount * 2] = start;
    dirtyFlat[dirtyCount * 2 + 1] = end;
    dirtyTailIndex = dirtyCount;
    dirtyTailStart = start;
    dirtyTailEnd = end;
    dirtyCount += 1;
  }

  function appendDirtyPairRaw(start, end) {
    const neededInts = (dirtyCount + 1) * 2;
    if (neededInts > dirtyFlat.length) {
      const grown = new Int32Array(Math.max(neededInts, dirtyFlat.length * 2));
      grown.set(dirtyFlat);
      dirtyFlat = grown;
    }
    dirtyFlat[dirtyCount * 2] = start;
    dirtyFlat[dirtyCount * 2 + 1] = end;
    dirtyCount += 1;
  }

  function ensureMergeScratch(level, pairCapacity) {
    const neededInts = pairCapacity * 2;
    if (neededInts > mergeScratch.length) {
      mergeScratch = new Int32Array(Math.max(neededInts, mergeScratch.length * 2));
    }
    if (neededInts > lastFlushFlat.length) {
      const grown = new Int32Array(Math.max(neededInts, lastFlushFlat.length * 2, lastFlushCount * 2));
      grown.set(lastFlushFlat);
      lastFlushFlat = grown;
    }
    if (level === 0) return mergeScratch;
    let scratch = mergeScratchSpares[level - 1];
    if (!scratch || scratch.length < mergeScratch.length) {
      scratch = new Int32Array(Math.max(mergeScratch.length, neededInts));
      mergeScratchSpares[level - 1] = scratch;
    }
    return scratch;
  }

  function ensureOrderRangesScratch(pairCapacity) {
    if (pairCapacity * 2 > orderRangesFlat.length) {
      orderRangesFlat = new Int32Array(Math.max(pairCapacity * 2, orderRangesFlat.length * 2));
    }
  }

  function ensureOrderMergedScratch(pairCapacity) {
    if (pairCapacity * 2 > orderMergedFlat.length) {
      orderMergedFlat = new Int32Array(Math.max(pairCapacity * 2, orderMergedFlat.length * 2));
    }
  }

  function bindOwnerForUpload(ownerTarget, ownerBuffer) {
    stateCache.bindBuffer(ownerTarget, ownerBuffer);
    bumpBindingEpoch(stateCache);
    return bindingEpochOf(stateCache);
  }

  function appendOrderClampedPair(s, e, limit, count) {
    const cs = s < 0 ? 0 : (s > limit ? limit : s);
    const ce = e < 0 ? 0 : (e > limit ? limit : e);
    if (ce <= cs) return count;
    if ((count + 1) * 2 > orderRangesFlat.length) {
      const grown = new Int32Array(Math.max((count + 1) * 2, orderRangesFlat.length * 2));
      grown.set(orderRangesFlat);
      orderRangesFlat = grown;
    }
    orderRangesFlat[count * 2] = cs;
    orderRangesFlat[count * 2 + 1] = ce;
    return count + 1;
  }

  function appendOrderExplicitRanges(rangesInput, limit, startPairCount) {
    let count = startPairCount;
    if (isPairTuple(rangesInput)) {
      normalizeBoundsInto(rangesInput, 'setOrderIndex.dirtyRanges[0]', boundsScratch);
      return appendOrderClampedPair(boundsScratch[0], boundsScratch[1], limit, count);
    }
    let entries = rangesInput;
    let entryCount = 0;
    let singleEntry = false;
    if (Array.isArray(rangesInput)) {
      const len = safeOwnLength(rangesInput);
      if (len < 0) {
        throw new RangeError('setOrderIndex.dirtyRanges: expected an array with a non-negative integer length');
      }
      entryCount = len;
    } else {
      const iteratorFn = typeof rangesInput === 'string' ? undefined : safeGet(rangesInput, Symbol.iterator);
      if (typeof iteratorFn === 'function') {
        entries = Array.from(rangesInput);
        entryCount = entries.length;
      } else {
        singleEntry = true;
        entryCount = 1;
      }
    }
    for (let i = 0; i < entryCount; i += 1) {
      const raw = singleEntry ? entries : safeGet(entries, i);
      normalizeBoundsInto(raw, `setOrderIndex.dirtyRanges[${i}]`, boundsScratch);
      count = appendOrderClampedPair(boundsScratch[0], boundsScratch[1], limit, count);
    }
    return count;
  }

  function ensureInstanceBufferObject() {
    if (buffer === null && typeof gl.createBuffer === 'function') {
      buffer = gl.createBuffer();
    }
  }

  function ensureOrderBufferObject() {
    if (orderBuffer === null && typeof gl.createBuffer === 'function') {
      orderBuffer = gl.createBuffer();
    }
  }

  function allocateInstanceBuffer(cap, stride, isGrowth) {
    if (flushDepth > 0 || orderDepth > 0) {
      throw new Error('allocateInstanceBuffer: reentrant capacity growth during bufferSubData upload');
    }
    const byteLength = requireByteLengthWithinInt32(cap * stride, 'allocateInstanceBuffer');
    const nextStaging = new Uint8Array(byteLength);
    if (staging && staging.byteLength > 0 && nextStaging.byteLength > 0) {
      if (stride === strideBytes) {
        nextStaging.set(staging.subarray(0, Math.min(staging.byteLength, nextStaging.byteLength)));
      } else {
        const copyStride = Math.min(stride, strideBytes);
        const copyCount = Math.min(cap, capacityInstances);
        for (let i = 0; i < copyCount; i += 1) {
          nextStaging.set(staging.subarray(i * strideBytes, i * strideBytes + copyStride), i * stride);
        }
      }
    }
    // Commit CPU-side capacity only after the GPU upload succeeds: a throwing
    // bufferData (context loss) must leave staging/capacity/stride pointing at
    // the buffer the GPU actually holds, so a retry re-attempts the same grow.
    ensureInstanceBufferObject();
    stateCache.bindBuffer(target, buffer);
    bumpBindingEpoch(stateCache);
    gl.bufferData(target, nextStaging, usage);
    instanceBufferDataCalls += 1;
    staging = nextStaging;
    clearRangeViewCache();
    stagingF32 = new Float32Array(staging.buffer, staging.byteOffset, Math.floor(staging.byteLength / 4));
    capacityInstances = cap;
    strideBytes = stride;
    initialized = true;
    dirtyCount = 0;
    invalidateDirtyTail();
    lastFlushCount = 0;
    if (isGrowth) {
      growthEvents += 1;
    } else if (fullInitBytes === 0 || byteLength > fullInitBytes) {
      fullInitBytes = byteLength;
    }
  }

  function ensureOrderCapacity(minIndices, preserveUsedIndices) {
    if ((flushDepth > 0 || orderDepth > 0) && (!orderInitialized || minIndices > orderCapacityIndices)) {
      throw new Error('ensureOrderCapacity: reentrant capacity growth during bufferSubData upload');
    }
    requireByteLengthWithinInt32(minIndices * 4, 'ensureOrderCapacity');
    if (!orderInitialized || minIndices > orderCapacityIndices) {
      const required = Math.max(minIndices, 1);
      const nextCap = !orderInitialized
        ? nextPowerOfTwo(Math.max(MIN_ORDER_CAPACITY_INDICES, required))
        : Math.max(nextPowerOfTwo(required), orderCapacityIndices * 2);
      // The power-of-two rounding can push the byte length past the Int32
      // dirty-range limit even when minIndices * 4 fits (e.g. minIndices =
      // 2^29 - 1 rounds to 2^29 indices = 2^31 bytes). Reject before allocating.
      requireByteLengthWithinInt32(nextCap * 4, 'ensureOrderCapacity');
      const isGrowth = orderInitialized;
      const nextMirror = new Uint32Array(nextCap);
      const nextBytes = new Uint8Array(nextMirror.buffer);
      if (orderMirror.length > 0 && preserveUsedIndices > 0) {
        const keep = Math.min(orderMirror.length, preserveUsedIndices);
        nextMirror.set(orderMirror.subarray(0, keep));
      }
      // Same transactional rule as allocateInstanceBuffer: only commit the new
      // mirror/capacity after bufferData succeeds with the preserved prefix.
      ensureOrderBufferObject();
      stateCache.bindBuffer(orderTarget, orderBuffer);
      bumpBindingEpoch(stateCache);
      gl.bufferData(orderTarget, nextBytes, orderUsage);
      orderBufferDataCalls += 1;
      orderMirror = nextMirror;
      orderBytes = nextBytes;
      orderCapacityIndices = nextCap;
      orderInitialized = true;
      if (isGrowth) growthEvents += 1;
      return true;
    }
    return false;
  }

  const uploader = {
    get gl() {
      return gl;
    },
    get stateCache() {
      return stateCache;
    },
    get target() {
      return target;
    },
    get orderTarget() {
      return orderTarget;
    },
    get buffer() {
      return buffer;
    },
    get orderBuffer() {
      return orderBuffer;
    },
    get initialized() {
      return initialized;
    },
    get capacityInstances() {
      return capacityInstances;
    },
    get strideBytes() {
      return strideBytes;
    },
    get byteLength() {
      return staging ? staging.byteLength : 0;
    },
    get staging() {
      return staging;
    },
    get bytes() {
      return staging;
    },
    get f32() {
      return stagingF32;
    },
    get f32View() {
      return stagingF32;
    },
    get fullInitBytes() {
      return fullInitBytes;
    },
    get growthEvents() {
      return growthEvents;
    },
    get bufferDataCalls() {
      return instanceBufferDataCalls;
    },
    get instanceBufferDataCalls() {
      return instanceBufferDataCalls;
    },
    get orderBufferDataCalls() {
      return orderBufferDataCalls;
    },
    get orderCapacityIndices() {
      return orderCapacityIndices;
    },
    get orderIndices() {
      return orderMirror;
    },
    get pendingDirtyCount() {
      return dirtyCount;
    },
    get lastUploads() {
      const result = new Array(lastFlushCount);
      for (let i = 0; i < lastFlushCount; i += 1) {
        const start = lastFlushFlat[i * 2];
        const end = lastFlushFlat[i * 2 + 1];
        result[i] = { byteOffset: start, byteLength: end - start };
      }
      return result;
    },
    get lastOrderUpload() {
      return { calls: lastOrderCalls, bytesUploaded: lastOrderBytes };
    },

    init(cap, stride, initOptions = {}) {
      cap = requireNonNegInt(cap, 'init.capacityInstances');
      stride = requirePositiveInt(stride, 'init.strideBytes');
      const opts = initOptions && typeof initOptions === 'object' ? initOptions : {};
      const force = opts.force === true;
      if (flushDepth > 0 || orderDepth > 0) {
        throw new Error('init: reentrant call during bufferSubData upload');
      }
      if (initialized && !force) {
        // Changing stride without force is rejected at every capacity: silently
        // reallocating the layout would strand consumers holding the old stride,
        // and silently keeping it would lie about the requested geometry. The
        // only stride-change path is the explicit force=true re-init below.
        if (stride !== strideBytes) {
          throw new RangeError(`init: changing stride from ${strideBytes} to ${stride} requires force=true`);
        }
        if (cap > capacityInstances) {
          const targetCap = Math.max(cap, Math.ceil(capacityInstances * growthFactor));
          allocateInstanceBuffer(targetCap, stride, true);
        }
        return uploader.snapshot();
      }
      allocateInstanceBuffer(cap, stride, false);
      dirtyCount = 0;
      invalidateDirtyTail();
      return uploader.snapshot();
    },

    markDirtyRanges(ranges, sourceBytes) {
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, 1), strideBytes);
        else throw new Error('markDirtyRanges: uploader is not initialized');
      }
      if (ranges === undefined || ranges === null) return 0;
      // Strict entry-count snapshot: a trusted length must be an own
      // non-negative integer. Anything else (Symbol, NaN, fraction, negative,
      // overflow, inherited, accessor) is rejected before any range is read,
      // copied, or committed. Iterables are fully collected first (their
      // errors propagate) so the snapshot loop below only sees plain data.
      let entries = ranges;
      let entryCount = 0;
      let singleEntry = false;
      if (isPairTuple(ranges)) {
        singleEntry = true;
        entryCount = 1;
      } else if (Array.isArray(ranges)) {
        const len = safeOwnLength(ranges);
        if (len < 0) {
          throw new RangeError('markDirtyRanges.ranges: expected an array with a non-negative integer length');
        }
        entryCount = len;
      } else {
        const iteratorFn = typeof ranges === 'string' ? undefined : safeGet(ranges, Symbol.iterator);
        if (typeof iteratorFn === 'function') {
          entries = Array.from(ranges);
          entryCount = entries.length;
        } else {
          singleEntry = true;
          entryCount = 1;
        }
      }
      if (entryCount === 0) return 0;
      const hasExternalSrc = sourceBytes !== undefined && sourceBytes !== null;
      const src = hasExternalSrc ? byteViewCached(sourceBytes, 'markDirtyRanges.sourceBytes') : staging;
      // Snapshot every range exactly once into plain scalars before any copy or
      // grow: a hostile getter that changes its answer on a second read must not
      // be able to pass validation with one range and then copy/dirty a longer
      // one, nor leave earlier ranges half-committed when a later read throws.
      let maxEnd = 0;
      // Reused across calls (grown only when a larger batch arrives) so the
      // steady-state markDirtyRanges path allocates nothing for the snapshot.
      // The storage is claimed for the duration of this call so a reentrant
      // markDirtyRanges (e.g. from a hostile range getter) cannot overwrite the
      // ranges this call already snapshotted.
      let snapshotFlat = markSnapshotFlat;
      if (!snapshotFlat || snapshotFlat.length < entryCount * 2) {
        snapshotFlat = new Int32Array(Math.max(entryCount * 2, 64));
      }
      markSnapshotFlat = null;
      try {
        for (let i = 0; i < entryCount; i += 1) {
          const raw = singleEntry ? entries : safeGet(entries, i);
          normalizeBoundsInto(raw, `markDirtyRanges.ranges[${i}]`, boundsScratch);
          const start = boundsScratch[0];
          const end = boundsScratch[1];
          if (hasExternalSrc && end - start > src.byteLength) {
            throw new RangeError(`markDirtyRanges: range [${start}, ${end}) byteLength ${end - start} exceeds sourceBytes (${src.byteLength})`);
          }
          snapshotFlat[i * 2] = start;
          snapshotFlat[i * 2 + 1] = end;
          if (end > maxEnd) maxEnd = end;
        }
        if (maxEnd > capacityInstances * strideBytes) uploader.grow(Math.ceil(maxEnd / strideBytes));
        for (let i = 0; i < entryCount; i += 1) {
          const start = snapshotFlat[i * 2];
          const end = snapshotFlat[i * 2 + 1];
          if (end <= start) continue;
          if (hasExternalSrc) copySourcePrefix(staging, start, src, end - start);
          pushDirtyPair(start, end);
        }
      } finally {
        if (!markSnapshotFlat || markSnapshotFlat.length < snapshotFlat.length) {
          markSnapshotFlat = snapshotFlat;
        }
      }
      return entryCount;
    },

    writeInstance(instanceIndex, f32ViewOrBytes, byteOffsetWithinInstance = 0, byteLength) {
      instanceIndex = requireNonNegInt(instanceIndex, 'writeInstance.instanceIndex');
      byteOffsetWithinInstance = requireNonNegInt(byteOffsetWithinInstance, 'writeInstance.byteOffsetWithinInstance');
      if (byteLength !== undefined && byteLength !== null) byteLength = requireNonNegInt(byteLength, 'writeInstance.byteLength');
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, instanceIndex + 1), strideBytes);
        else throw new Error('writeInstance: uploader is not initialized; call init(capacityInstances, strideBytes) first');
      }
      if (byteOffsetWithinInstance > strideBytes) {
        throw new RangeError(`writeInstance: byteOffsetWithinInstance ${byteOffsetWithinInstance} exceeds stride ${strideBytes}`);
      }
      const src = byteViewCached(f32ViewOrBytes, 'writeInstance.f32ViewOrBytes');
      const length = byteLength === undefined || byteLength === null ? src.byteLength : byteLength;
      requireNonNegInt(length, 'writeInstance.byteLength');
      if (byteOffsetWithinInstance + length > strideBytes) {
        throw new RangeError(
          `writeInstance: field range [${byteOffsetWithinInstance}, ${byteOffsetWithinInstance + length}) exceeds instance stride ${strideBytes}`,
        );
      }
      if (length > src.byteLength) {
        throw new RangeError(`writeInstance: byteLength ${length} exceeds source byteLength ${src.byteLength}`);
      }
      if (length === 0) return { byteOffset: instanceIndex * strideBytes + byteOffsetWithinInstance, byteLength: 0 };

      const requiredInstances = instanceIndex + 1;
      if (requiredInstances > capacityInstances) uploader.grow(requiredInstances);

      const dstByteOffset = instanceIndex * strideBytes + byteOffsetWithinInstance;
      copySourcePrefix(staging, dstByteOffset, src, length);
      pushDirtyPair(dstByteOffset, dstByteOffset + length);
      return { byteOffset: dstByteOffset, byteLength: length };
    },

    writeBytes(bufferByteOffset, source, byteLength) {
      bufferByteOffset = requireNonNegInt(bufferByteOffset, 'writeBytes.bufferByteOffset');
      if (byteLength !== undefined && byteLength !== null) byteLength = requireNonNegInt(byteLength, 'writeBytes.byteLength');
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, 1), strideBytes);
        else throw new Error('writeBytes: uploader is not initialized');
      }
      const src = byteViewCached(source, 'writeBytes.source');
      const length = byteLength === undefined || byteLength === null ? src.byteLength : byteLength;
      requireNonNegInt(length, 'writeBytes.byteLength');
      if (length > src.byteLength) throw new RangeError('writeBytes: byteLength exceeds source byteLength');
      if (length === 0) return { byteOffset: bufferByteOffset, byteLength: 0 };
      const endByte = bufferByteOffset + length;
      if (endByte > capacityInstances * strideBytes) {
        const requiredInstances = Math.ceil(endByte / strideBytes);
        uploader.grow(requiredInstances);
      }
      copySourcePrefix(staging, bufferByteOffset, src, length);
      pushDirtyPair(bufferByteOffset, endByte);
      return { byteOffset: bufferByteOffset, byteLength: length };
    },

    grow(minCapacityInstances) {
      minCapacityInstances = requirePositiveInt(minCapacityInstances, 'grow.minCapacityInstances');
      if (!initialized) {
        if (strideBytes <= 0) throw new Error('grow: strideBytes is unknown before init');
        allocateInstanceBuffer(Math.max(minCapacityInstances, 1), strideBytes, false);
        return capacityInstances;
      }
      // Already at or above the requested capacity: growing again would only
      // churn a full bufferData upload. Capacity only ever moves upward here;
      // a bufferData failure leaves the previous capacity untouched (see
      // allocateInstanceBuffer) so the same grow can be retried.
      if (minCapacityInstances <= capacityInstances) return capacityInstances;
      const doubled = Math.max(capacityInstances + 1, Math.ceil(capacityInstances * growthFactor));
      const nextCap = Math.max(doubled, minCapacityInstances);
      allocateInstanceBuffer(nextCap, strideBytes, true);
      return capacityInstances;
    },

    flushUploads() {
      const level = flushDepth;
      const outermost = level === 0;
      if (!initialized || dirtyCount === 0) {
        if (outermost) lastFlushCount = 0;
        return { calls: 0, bytesUploaded: 0, fullUploads: 0 };
      }
      // A nested flush (reentered from a bufferSubData callback) must not reuse
      // any active upload's merge scratch: each nesting level owns one spare so
      // every outer loop keeps reading its own merged ranges.
      const scratch = ensureMergeScratch(level, dirtyCount);
      const mergedCount = mergeNormalizedFlatInto(
        dirtyFlat,
        dirtyCount,
        mergeGapBytes,
        alignBytes,
        staging.byteLength,
        scratch,
      );
      dirtyCount = 0;
      invalidateDirtyTail();
      if (mergedCount === 0) {
        if (outermost) lastFlushCount = 0;
        return { calls: 0, bytesUploaded: 0, fullUploads: 0 };
      }
      if (outermost) lastFlushCount = mergedCount;

      let calls = 0;
      let bytesUploaded = 0;
      flushDepth = level + 1;
      try {
        let bindingMark = bindOwnerForUpload(target, buffer);
        for (let i = 0; i < mergedCount; i += 1) {
          const start = scratch[i * 2];
          const end = scratch[i * 2 + 1];
          if (outermost) {
            lastFlushFlat[i * 2] = start;
            lastFlushFlat[i * 2 + 1] = end;
          }
          // A nested upload (this uploader or another sharing the state
          // cache) may have rebound the raw GL target; re-assert the owner buffer.
          if (bindingMark !== bindingEpochOf(stateCache)) bindingMark = bindOwnerForUpload(target, buffer);
          // Cached view over the staging ArrayBuffer (staging is always
          // allocated at byteOffset 0): steady-state frames re-dirty the same
          // merged ranges, so rangeViewOf reuses the per-range view instead of
          // allocating a fresh Uint8Array per range per frame (no
          // species/subarray dispatch either).
          gl.bufferSubData(target, start, rangeViewOf(staging.buffer, staging.byteOffset + start, end - start));
          calls += 1;
          bytesUploaded += end - start;
        }
      } catch (error) {
        if (outermost) lastFlushCount = calls;
        // Flush may have added dirty pairs via reentrancy; only re-queue uploaded-but-unwritten ranges.
        const notYetUploaded = mergedCount - calls;
        if (notYetUploaded > 0) {
          // Re-queue through reusable storage instead of allocating a fresh
          // Int32Array on every failed flush. The re-queued ranges are
          // appended raw (never tail-coalesced): they are already merged
          // ranges and must stay distinct pending pairs for the retry.
          if (!requeueFlat || requeueFlat.length < notYetUploaded * 2) {
            requeueFlat = new Int32Array(Math.max(notYetUploaded * 2, 512));
          }
          for (let i = 0; i < notYetUploaded; i += 1) {
            requeueFlat[i * 2] = scratch[(calls + i) * 2];
            requeueFlat[i * 2 + 1] = scratch[(calls + i) * 2 + 1];
          }
          const neededInts = (notYetUploaded + dirtyCount) * 2;
          if (neededInts > dirtyFlat.length) {
            const grown = new Int32Array(Math.max(neededInts, dirtyFlat.length * 2));
            grown.set(dirtyFlat);
            dirtyFlat = grown;
          }
          for (let i = 0; i < notYetUploaded; i += 1) {
            appendDirtyPairRaw(requeueFlat[i * 2], requeueFlat[i * 2 + 1]);
          }
          invalidateDirtyTail();
        }
        totalBufferSubDataCalls += calls;
        totalBufferSubDataBytes += bytesUploaded;
        throw error;
      } finally {
        flushDepth = level;
      }
      totalBufferSubDataCalls += calls;
      totalBufferSubDataBytes += bytesUploaded;
      return { calls, bytesUploaded, fullUploads: 0 };
    },

    upload() {
      return uploader.flushUploads();
    },

    clearDirty() {
      dirtyCount = 0;
      invalidateDirtyTail();
    },

    getDirtyRanges() {
      if (!staging || dirtyCount === 0) return [];
      // Reentered during a flush, this preview must not merge into the scratch
      // array any active upload level is iterating: take the level above them.
      const scratch = ensureMergeScratch(flushDepth, dirtyCount);
      const mergedCount = mergeNormalizedFlatInto(
        dirtyFlat,
        dirtyCount,
        mergeGapBytes,
        alignBytes,
        staging.byteLength,
        scratch,
      );
      const result = new Array(mergedCount);
      for (let i = 0; i < mergedCount; i += 1) {
        const start = scratch[i * 2];
        const end = scratch[i * 2 + 1];
        result[i] = { byteOffset: start, byteLength: end - start };
      }
      return result;
    },

    setOrderIndex(indices, dirtyRangesInput, orderOptions = {}) {
      const orderLevel = orderDepth;
      const outermostOrder = orderLevel === 0;
      // Order updates are not reentrant: a nested call during an active order
      // upload would race the outer range list, nextU32 snapshot and mirror
      // commit (and a hostile option/range getter during normalization would
      // overwrite orderRangesFlat). Reject both honestly.
      if (orderDepth > 0) {
        throw new Error('setOrderIndex: reentrant call during active order upload');
      }
      if (orderBuilding) {
        throw new Error('setOrderIndex: reentrant call during order range normalization');
      }
      if (!indices) {
        throw new TypeError('setOrderIndex: indices must be a Uint32Array or array of u32 integers');
      }
      const orderOpts = orderOptions && typeof orderOptions === 'object' ? orderOptions : {};
      let nextU32;
      if (indices instanceof Uint32Array) {
        nextU32 = indices;
      } else if (ArrayBuffer.isView(indices)) {
        const len = safeOwnLength(indices);
        if (len < 0) {
          throw new TypeError('setOrderIndex: indices must be a Uint32Array or array of u32 integers');
        }
        nextU32 = new Uint32Array(len);
        for (let i = 0; i < len; i += 1) {
          const v = safeGet(indices, i);
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
            throw new RangeError(`setOrderIndex: invalid u32 index at [${i}]: ${describeValue(v)}`);
          }
          nextU32[i] = v >>> 0;
        }
      } else if (Array.isArray(indices)) {
        const len = safeOwnLength(indices);
        if (len < 0) {
          throw new TypeError('setOrderIndex: indices must be a Uint32Array or array of u32 integers');
        }
        nextU32 = new Uint32Array(len);
        for (let i = 0; i < len; i += 1) {
          const v = safeGet(indices, i);
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
            throw new RangeError(`setOrderIndex: invalid u32 index at [${i}]: ${describeValue(v)}`);
          }
          nextU32[i] = v >>> 0;
        }
      } else {
        throw new TypeError('setOrderIndex: indices must be a Uint32Array or array');
      }

      // Range normalization reads caller-supplied dirtyRanges and options
      // (hostile getters, iterables) into the shared orderRangesFlat scratch.
      // The guard is held until normalization and the option snapshot finish.
      orderBuilding = true;
      const hadOrderData = orderInitialized && prevOrderLength > 0;
      const prevOrderLengthSnapshot = prevOrderLength;
      const prevByteLength = prevOrderLengthSnapshot * 4;
      const nextByteLength = nextU32.byteLength;
      let rangeCount = 0;
      let mergeGapForCall = orderMergeGapBytes;
      try {
        // Snapshot mergeGapBytes (single read) while the guard is still held:
        // a hostile getter reentering setOrderIndex is rejected above instead
        // of overwriting orderRangesFlat before the outer merge. A supplied
        // gap must be a finite non-negative number; anything else (Symbol,
        // BigInt, NaN, Infinity, negative) is rejected instead of being
        // silently degraded by the merge helper.
        const optionMergeGap = orderOpts.mergeGapBytes;
        if (optionMergeGap !== undefined) {
          if (typeof optionMergeGap !== 'number' || !Number.isFinite(optionMergeGap) || optionMergeGap < 0) {
            throw new RangeError(`setOrderIndex: invalid mergeGapBytes ${describeValue(optionMergeGap)}`);
          }
          mergeGapForCall = normalizeZero(optionMergeGap);
        }
        ensureOrderCapacity(nextU32.length, prevOrderLengthSnapshot);
        ensureOrderRangesScratch(Math.max(nextU32.length, 16) + 64);

        if (dirtyRangesInput === undefined || dirtyRangesInput === null) {
          if (!hadOrderData) {
            if (nextByteLength > 0) {
              orderRangesFlat[0] = 0;
              orderRangesFlat[1] = nextByteLength;
              rangeCount = 1;
            }
          } else {
            const maxLen = Math.max(prevOrderLengthSnapshot, nextU32.length);
            let openStart = -1;
            for (let i = 0; i <= maxLen; i += 1) {
              const changed = i < maxLen
                && (i >= prevOrderLengthSnapshot || i >= nextU32.length || orderMirror[i] !== nextU32[i]);
              if (changed) {
                if (openStart === -1) openStart = i;
              } else if (openStart !== -1) {
                const byteStart = openStart * 4;
                const byteEnd = Math.min(i * 4, nextByteLength);
                if (byteEnd > byteStart) {
                  if ((rangeCount + 1) * 2 > orderRangesFlat.length) {
                    const grown = new Int32Array(orderRangesFlat.length * 2);
                    grown.set(orderRangesFlat);
                    orderRangesFlat = grown;
                  }
                  orderRangesFlat[rangeCount * 2] = byteStart;
                  orderRangesFlat[rangeCount * 2 + 1] = byteEnd;
                  rangeCount += 1;
                }
                openStart = -1;
              }
            }
          }
        } else if (!hadOrderData) {
          if (nextByteLength > 0) {
            orderRangesFlat[0] = 0;
            orderRangesFlat[1] = nextByteLength;
            rangeCount = 1;
          }
        } else {
          rangeCount = appendOrderExplicitRanges(dirtyRangesInput, nextByteLength, 0);
          if (nextByteLength > prevByteLength) {
            if ((rangeCount + 1) * 2 > orderRangesFlat.length) {
              const grown = new Int32Array(orderRangesFlat.length * 2);
              grown.set(orderRangesFlat);
              orderRangesFlat = grown;
            }
            orderRangesFlat[rangeCount * 2] = prevByteLength;
            orderRangesFlat[rangeCount * 2 + 1] = nextByteLength;
            rangeCount += 1;
          }
        }

        prevOrderLength = nextU32.length;
      } finally {
        orderBuilding = false;
      }
      if (rangeCount === 0) {
        if (outermostOrder) {
          lastOrderCalls = 0;
          lastOrderBytes = 0;
        }
        return { calls: 0, bytesUploaded: 0 };
      }

      // Explicit dirtyRanges can outnumber the diff-derived estimate; the merge
      // destination must hold every input pair or merged ranges would silently
      // drop past the old length.
      ensureOrderMergedScratch(rangeCount);
      const orderScratch = orderMergedFlat;
      const mergedCount = mergeNormalizedFlatInto(
        orderRangesFlat,
        rangeCount,
        mergeGapForCall,
        4,
        orderBytes.byteLength,
        orderScratch,
      );
      if (mergedCount === 0) {
        if (outermostOrder) {
          lastOrderCalls = 0;
          lastOrderBytes = 0;
        }
        return { calls: 0, bytesUploaded: 0 };
      }

      let calls = 0;
      let bytesUploaded = 0;
      orderDepth = orderLevel + 1;
      try {
        let bindingMark = bindOwnerForUpload(orderTarget, orderBuffer);
        for (let i = 0; i < mergedCount; i += 1) {
          const start = orderScratch[i * 2];
          const end = orderScratch[i * 2 + 1];
          // A nested upload (e.g. a flush of instance bytes sharing the state
          // cache) may have rebound the raw GL target; re-assert the owner buffer.
          if (bindingMark !== bindingEpochOf(stateCache)) bindingMark = bindOwnerForUpload(orderTarget, orderBuffer);
          // Upload from nextU32 bytes: the mirror is written only after a
          // successful upload, so on failure it already matches the GPU for
          // completed ranges and keeps the pre-call words for the failed
          // tail; the retry re-uploads exactly that tail. No full-mirror
          // snapshot is allocated on the success path.
          gl.bufferSubData(orderTarget, start, new Uint8Array(nextU32.buffer, nextU32.byteOffset + start, end - start));
          const wordStart = start >>> 2;
          const wordEnd = end >>> 2;
          for (let w = wordStart; w < wordEnd; w += 1) orderMirror[w] = nextU32[w];
          calls += 1;
          bytesUploaded += end - start;
        }
      } catch (error) {
        prevOrderLength = prevOrderLengthSnapshot;
        totalBufferSubDataCalls += calls;
        totalBufferSubDataBytes += bytesUploaded;
        if (outermostOrder) {
          lastOrderCalls = calls;
          lastOrderBytes = bytesUploaded;
        }
        throw error;
      } finally {
        orderDepth = orderLevel;
      }
      totalBufferSubDataCalls += calls;
      totalBufferSubDataBytes += bytesUploaded;
      if (outermostOrder) {
        lastOrderCalls = calls;
        lastOrderBytes = bytesUploaded;
      }
      return { calls, bytesUploaded };
    },

    initOrder(capacityIndices) {
      requireNonNegInt(capacityIndices, 'initOrder.capacityIndices');
      if (!orderInitialized || capacityIndices > orderCapacityIndices) {
        ensureOrderCapacity(capacityIndices, orderInitialized ? prevOrderLength : 0);
        prevOrderLength = Math.min(prevOrderLength, capacityIndices);
      }
      return orderCapacityIndices;
    },

    restoreContext(nextGl) {
      if (flushDepth > 0 || orderDepth > 0) {
        throw new Error('restoreContext: reentrant call during bufferSubData upload');
      }
      if (nextGl !== undefined && nextGl !== null) {
        if (!isObjectLike(nextGl)) throw new TypeError('restoreContext: nextGl must be a WebGL2 context or mock object');
        if (nextGl !== gl) {
          gl = nextGl;
          if (ownsStateCache) stateCache = defaultStateCacheFor(gl);
          else if (typeof stateCache.setContext === 'function') stateCache.setContext(gl);
          else stateCache.invalidateAll();
        } else {
          stateCache.invalidateAll();
        }
      } else {
        stateCache.invalidateAll();
      }
      // The restore replaced or invalidated bindings; any upload loop sharing
      // this cache must re-assert its own buffer on its next range.
      bumpBindingEpoch(stateCache);

      buffer = null;
      orderBuffer = null;
      if (initialized && staging && strideBytes > 0) {
        ensureInstanceBufferObject();
        stateCache.bindBuffer(target, buffer);
        bumpBindingEpoch(stateCache);
        gl.bufferData(target, staging, usage);
        instanceBufferDataCalls += 1;
      }
      dirtyCount = 0;
      invalidateDirtyTail();
      lastFlushCount = 0;

      if (orderInitialized && orderBytes.byteLength > 0) {
        ensureOrderBufferObject();
        stateCache.bindBuffer(orderTarget, orderBuffer);
        bumpBindingEpoch(stateCache);
        gl.bufferData(orderTarget, orderBytes, orderUsage);
        orderBufferDataCalls += 1;
      }
      lastOrderCalls = 0;
      lastOrderBytes = 0;
      return uploader.snapshot();
    },

    snapshot() {
      return {
        initialized,
        capacityInstances,
        strideBytes,
        byteLength: staging ? staging.byteLength : 0,
        target,
        fullInitBytes,
        growthEvents,
        bufferDataCalls: instanceBufferDataCalls,
        instanceBufferDataCalls,
        orderBufferDataCalls,
        orderCapacityIndices: orderInitialized ? orderCapacityIndices : 0,
        bufferSubDataCalls: totalBufferSubDataCalls,
        bufferSubDataBytes: totalBufferSubDataBytes,
        pendingDirtyRanges: dirtyCount,
        fullUploads: 0,
      };
    },

    getStats() {
      return uploader.snapshot();
    },
  };

  const hasInitCap = optCapacityInstances !== undefined && optCapacityInstances !== null;
  const hasStride = optStrideBytes !== undefined && optStrideBytes !== null;
  if (hasInitCap || hasStride) {
    if (!hasInitCap || !hasStride) {
      throw new TypeError('createInstanceBufferUploader: capacityInstances and strideBytes must be provided together');
    }
    uploader.init(optCapacityInstances, optStrideBytes);
  }

  return uploader;
}

export { mergeByteRanges };
