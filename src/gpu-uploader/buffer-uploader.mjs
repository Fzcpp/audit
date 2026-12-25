// WebGL2 instance / order-index VBO dirty-range uploader.
// Pure JS, browser-safe: inject a real WebGL2 context or a mock gl object.
// Initial allocation and low-frequency capacity growth reuse the same WebGLBuffer
// handle and upload the full CPU mirror once (preserving every previously valid byte).
// Steady-state uploads only merge dirty byte ranges and issue bufferSubData.

import { createGLStateCache } from './state-cache.mjs';

export const DEFAULT_MERGE_GAP_BYTES = 64;
export const MERGE_GAP_BYTES = DEFAULT_MERGE_GAP_BYTES;
export const DEFAULT_GROWTH_FACTOR = 2;
export const MIN_ORDER_CAPACITY_INDICES = 16;

const BOUNDS_SCRATCH = [0, 0];

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
  }
  return value;
}

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${String(value)}`);
  }
  return value;
}

const MAX_INT32_BYTE_LENGTH = 0x7fffffff;

function requireByteLengthWithinInt32(byteLength, label) {
  if (!(byteLength <= MAX_INT32_BYTE_LENGTH)) {
    throw new RangeError(`${label}: byteLength ${String(byteLength)} exceeds the Int32 dirty-range limit ${MAX_INT32_BYTE_LENGTH}`);
  }
  return byteLength;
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
    return Uint8Array.from(source);
  }
  throw new TypeError(`${label}: expected Float32Array, Uint8Array, typed array view, or ArrayBuffer`);
}

function normalizeBoundsInto(raw, label, out) {
  let start;
  let end;
  if (Array.isArray(raw) || (ArrayBuffer.isView(raw) && typeof raw.BYTES_PER_ELEMENT === 'number')) {
    if (raw.length < 2) throw new RangeError(`${label}: tuple range requires [start, end]`);
    start = raw[0];
    end = raw[1];
  } else if (raw && typeof raw === 'object') {
    if (raw.byteStart !== undefined || raw.byteEnd !== undefined) {
      start = raw.byteStart;
      end = raw.byteEnd;
    } else if (raw.indexStart !== undefined || raw.indexEnd !== undefined) {
      start = raw.indexStart * 4;
      end = raw.indexEnd * 4;
    } else if (raw.byteOffset !== undefined && raw.byteLength !== undefined) {
      start = raw.byteOffset;
      end = raw.byteOffset + raw.byteLength;
    } else if (raw.start !== undefined || raw.end !== undefined) {
      start = raw.start;
      end = raw.end;
    } else if (raw.offset !== undefined && raw.length !== undefined) {
      start = raw.offset;
      end = raw.offset + raw.length;
    }
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    throw new RangeError(`${label}: invalid byte range [${String(start)}, ${String(end)})`);
  }
  out[0] = start;
  out[1] = end;
}

function normalizeMergeBoundsInto(raw, out) {
  let start;
  let end;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    start = raw[0];
    end = raw[1];
  } else if (raw && typeof raw === 'object') {
    if (raw.start !== undefined || raw.end !== undefined) {
      start = raw.start;
      end = raw.end;
    } else if (raw.byteOffset !== undefined && raw.byteLength !== undefined) {
      start = raw.byteOffset;
      end = raw.byteOffset + raw.byteLength;
    } else {
      start = raw.byteStart;
      end = raw.byteEnd;
    }
  }
  out[0] = start;
  out[1] = end;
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
  return Array.isArray(value) && value.length === 2
    && typeof value[0] === 'number' && typeof value[1] === 'number';
}

function mergeByteRanges(ranges, options = {}) {
  let gapBytes = 0;
  let alignBytes = 1;
  let maxByteLength = Infinity;
  if (typeof options === 'number') {
    gapBytes = options;
  } else if (options && typeof options === 'object') {
    if (options.gapBytes !== undefined) gapBytes = options.gapBytes;
    else if (options.maxGapBytes !== undefined) gapBytes = options.maxGapBytes;
    else if (options.maxGap !== undefined) gapBytes = options.maxGap;
    if (options.alignBytes !== undefined) alignBytes = options.alignBytes;
    if (options.maxByteLength !== undefined) maxByteLength = options.maxByteLength;
  }
  if (ranges === undefined || ranges === null) return [];

  let entries = ranges;
  let entryCount = 0;
  let singleEntry = false;
  if (isPairTuple(ranges)) {
    singleEntry = true;
    entryCount = 1;
  } else if (Array.isArray(ranges)) {
    entryCount = ranges.length;
  } else if (typeof ranges !== 'string' && typeof ranges[Symbol.iterator] === 'function') {
    entries = Array.from(ranges);
    entryCount = entries.length;
  } else {
    singleEntry = true;
    entryCount = 1;
  }

  const flat = [];
  let pairCount = 0;
  for (let i = 0; i < entryCount; i += 1) {
    const raw = singleEntry ? entries : entries[i];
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
    if (end > start) {
      flat.push(start, end);
      pairCount += 1;
    }
  }
  const mergedCount = mergeFlatPairsInPlace(flat, pairCount, gapBytes);
  const result = new Array(mergedCount);
  for (let i = 0; i < mergedCount; i += 1) {
    result[i] = [flat[i * 2], flat[i * 2 + 1]];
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
  if (!isObjectLike(options)) throw new TypeError('createInstanceBufferUploader: options must be an object');

  const target = options.target !== undefined ? options.target
    : (gl.ARRAY_BUFFER !== undefined ? gl.ARRAY_BUFFER : 0x8892);
  const usage = options.usage !== undefined ? options.usage
    : (gl.DYNAMIC_DRAW !== undefined ? gl.DYNAMIC_DRAW : 0x88E8);
  const mergeGapBytes = options.mergeGapBytes !== undefined ? options.mergeGapBytes : DEFAULT_MERGE_GAP_BYTES;
  const alignBytes = options.alignBytes !== undefined ? options.alignBytes : 4;
  const growthFactor = options.growthFactor !== undefined ? options.growthFactor : DEFAULT_GROWTH_FACTOR;
  if (typeof mergeGapBytes !== 'number' || !Number.isFinite(mergeGapBytes) || mergeGapBytes < 0) {
    throw new RangeError(`createInstanceBufferUploader: invalid mergeGapBytes ${String(mergeGapBytes)}`);
  }
  if (!Number.isInteger(alignBytes) || alignBytes < 1) {
    throw new RangeError(`createInstanceBufferUploader: invalid alignBytes ${String(alignBytes)}`);
  }
  if (typeof growthFactor !== 'number' || !Number.isFinite(growthFactor) || growthFactor < 1) {
    throw new RangeError(`createInstanceBufferUploader: invalid growthFactor ${String(growthFactor)}`);
  }
  const orderMergeGapOption = options.orderMergeGapBytes !== undefined ? options.orderMergeGapBytes : 0;
  if (typeof orderMergeGapOption !== 'number' || !Number.isFinite(orderMergeGapOption) || orderMergeGapOption < 0) {
    throw new RangeError(`createInstanceBufferUploader: invalid orderMergeGapBytes ${String(orderMergeGapOption)}`);
  }

  const orderTarget = options.orderTarget !== undefined ? options.orderTarget
    : (gl.ELEMENT_ARRAY_BUFFER !== undefined ? gl.ELEMENT_ARRAY_BUFFER : target);
  const orderUsage = options.orderUsage !== undefined ? options.orderUsage : usage;
  const ownsStateCache = !options.stateCache;
  let stateCache = options.stateCache || createGLStateCache(gl);

  let buffer = options.buffer !== undefined ? options.buffer : null;
  let orderBuffer = options.orderBuffer !== undefined ? options.orderBuffer : null;
  let initialized = false;
  let capacityInstances = 0;
  let strideBytes = options.strideBytes !== undefined ? options.strideBytes : 0;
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
  let mergeScratch = new Int32Array(512);
  let lastFlushFlat = new Int32Array(512);
  let lastFlushCount = 0;
  let orderRangesFlat = new Int32Array(1024);
  let orderMergedFlat = new Int32Array(1024);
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

  function pushDirtyPair(start, end) {
    if (end <= start) return;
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

  function ensureMergeScratch(pairCapacity) {
    const neededInts = pairCapacity * 2;
    if (neededInts > mergeScratch.length) {
      mergeScratch = new Int32Array(Math.max(neededInts, mergeScratch.length * 2));
    }
    if (neededInts > lastFlushFlat.length) {
      const grown = new Int32Array(Math.max(neededInts, lastFlushFlat.length * 2, lastFlushCount * 2));
      grown.set(lastFlushFlat);
      lastFlushFlat = grown;
    }
  }

  function ensureOrderScratch(pairCapacity) {
    if (pairCapacity * 2 > orderRangesFlat.length) {
      orderRangesFlat = new Int32Array(Math.max(pairCapacity * 2, orderRangesFlat.length * 2));
    }
    if (pairCapacity * 2 > orderMergedFlat.length) {
      orderMergedFlat = new Int32Array(Math.max(pairCapacity * 2, orderMergedFlat.length * 2));
    }
  }

  function appendOrderClampedPair(s, e, limit, count) {
    const cs = s < 0 ? 0 : (s > limit ? limit : s);
    const ce = e < 0 ? 0 : (e > limit ? limit : e);
    if (ce <= cs) return count;
    if ((count + 1) * 2 > orderRangesFlat.length) {
      orderRangesFlat = new Int32Array(Math.max((count + 1) * 2, orderRangesFlat.length * 2));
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
      entryCount = rangesInput.length;
    } else if (rangesInput && typeof rangesInput !== 'string' && typeof rangesInput[Symbol.iterator] === 'function') {
      entries = Array.from(rangesInput);
      entryCount = entries.length;
    } else {
      singleEntry = true;
      entryCount = 1;
    }
    for (let i = 0; i < entryCount; i += 1) {
      const raw = singleEntry ? entries : entries[i];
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
    staging = nextStaging;
    stagingF32 = new Float32Array(staging.buffer, staging.byteOffset, Math.floor(staging.byteLength / 4));
    capacityInstances = cap;
    strideBytes = stride;
    ensureInstanceBufferObject();
    stateCache.bindBuffer(target, buffer);
    gl.bufferData(target, staging, usage);
    instanceBufferDataCalls += 1;
    initialized = true;
    dirtyCount = 0;
    lastFlushCount = 0;
    if (isGrowth) {
      growthEvents += 1;
    } else if (fullInitBytes === 0 || byteLength > fullInitBytes) {
      fullInitBytes = byteLength;
    }
  }

  function ensureOrderCapacity(minIndices, preserveUsedIndices) {
    requireByteLengthWithinInt32(minIndices * 4, 'ensureOrderCapacity');
    if (!orderInitialized || minIndices > orderCapacityIndices) {
      const required = Math.max(minIndices, 1);
      const nextCap = !orderInitialized
        ? nextPowerOfTwo(Math.max(MIN_ORDER_CAPACITY_INDICES, required))
        : Math.max(nextPowerOfTwo(required), orderCapacityIndices * 2);
      const isGrowth = orderInitialized;
      const nextMirror = new Uint32Array(nextCap);
      const nextBytes = new Uint8Array(nextMirror.buffer);
      if (orderMirror.length > 0 && preserveUsedIndices > 0) {
        const keep = Math.min(orderMirror.length, preserveUsedIndices);
        nextMirror.set(orderMirror.subarray(0, keep));
      }
      orderMirror = nextMirror;
      orderBytes = nextBytes;
      orderCapacityIndices = nextCap;
      ensureOrderBufferObject();
      stateCache.bindBuffer(orderTarget, orderBuffer);
      gl.bufferData(orderTarget, orderBytes, orderUsage);
      orderBufferDataCalls += 1;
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
      requireNonNegInt(cap, 'init.capacityInstances');
      requirePositiveInt(stride, 'init.strideBytes');
      const opts = initOptions && typeof initOptions === 'object' ? initOptions : {};
      if (initialized && opts.force !== true) {
        if (cap > capacityInstances || stride !== strideBytes) {
          if (stride !== strideBytes && cap < capacityInstances) {
            throw new RangeError(`init: changing stride from ${strideBytes} to ${stride} requires force=true`);
          }
          const targetCap = cap > capacityInstances
            ? Math.max(cap, Math.ceil(capacityInstances * growthFactor))
            : capacityInstances;
          allocateInstanceBuffer(targetCap, stride, cap > capacityInstances);
        }
        return uploader.snapshot();
      }
      allocateInstanceBuffer(cap, stride, false);
      dirtyCount = 0;
      return uploader.snapshot();
    },

    markDirtyRanges(ranges, sourceBytes) {
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, 1), strideBytes);
        else throw new Error('markDirtyRanges: uploader is not initialized');
      }
      if (ranges === undefined || ranges === null) return 0;
      let entries = ranges;
      let entryCount = 0;
      let singleEntry = false;
      if (isPairTuple(ranges)) {
        singleEntry = true;
        entryCount = 1;
      } else if (Array.isArray(ranges)) {
        entryCount = ranges.length;
      } else if (typeof ranges !== 'string' && typeof ranges[Symbol.iterator] === 'function') {
        entries = Array.from(ranges);
        entryCount = entries.length;
      } else {
        singleEntry = true;
        entryCount = 1;
      }
      if (entryCount === 0) return 0;
      const hasExternalSrc = sourceBytes !== undefined && sourceBytes !== null;
      const src = hasExternalSrc ? byteViewCached(sourceBytes, 'markDirtyRanges.sourceBytes') : staging;
      let maxEnd = 0;
      for (let i = 0; i < entryCount; i += 1) {
        const raw = singleEntry ? entries : entries[i];
        normalizeBoundsInto(raw, `markDirtyRanges.ranges[${i}]`, boundsScratch);
        const start = boundsScratch[0];
        const end = boundsScratch[1];
        if (end > maxEnd) maxEnd = end;
        if (hasExternalSrc && end - start > src.byteLength) {
          throw new RangeError(`markDirtyRanges: range [${start}, ${end}) byteLength ${end - start} exceeds sourceBytes (${src.byteLength})`);
        }
      }
      if (maxEnd > capacityInstances * strideBytes) uploader.grow(Math.ceil(maxEnd / strideBytes));
      for (let i = 0; i < entryCount; i += 1) {
        const raw = singleEntry ? entries : entries[i];
        normalizeBoundsInto(raw, `markDirtyRanges.ranges[${i}]`, boundsScratch);
        const start = boundsScratch[0];
        const end = boundsScratch[1];
        if (end <= start) continue;
        if (hasExternalSrc) copySourcePrefix(staging, start, src, end - start);
        pushDirtyPair(start, end);
      }
      return entryCount;
    },

    writeInstance(instanceIndex, f32ViewOrBytes, byteOffsetWithinInstance = 0, byteLength) {
      requireNonNegInt(instanceIndex, 'writeInstance.instanceIndex');
      requireNonNegInt(byteOffsetWithinInstance, 'writeInstance.byteOffsetWithinInstance');
      if (byteLength !== undefined && byteLength !== null) requireNonNegInt(byteLength, 'writeInstance.byteLength');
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
      requireNonNegInt(bufferByteOffset, 'writeBytes.bufferByteOffset');
      if (byteLength !== undefined && byteLength !== null) requireNonNegInt(byteLength, 'writeBytes.byteLength');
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
      requirePositiveInt(minCapacityInstances, 'grow.minCapacityInstances');
      if (!initialized) {
        if (strideBytes <= 0) throw new Error('grow: strideBytes is unknown before init');
        allocateInstanceBuffer(Math.max(minCapacityInstances, 1), strideBytes, false);
        return capacityInstances;
      }
      const doubled = Math.max(capacityInstances + 1, Math.ceil(capacityInstances * growthFactor));
      const nextCap = Math.max(doubled, minCapacityInstances);
      allocateInstanceBuffer(nextCap, strideBytes, true);
      return capacityInstances;
    },

    flushUploads() {
      if (!initialized || dirtyCount === 0) {
        lastFlushCount = 0;
        return { calls: 0, bytesUploaded: 0, fullUploads: 0 };
      }
      ensureMergeScratch(dirtyCount);
      const mergedCount = mergeNormalizedFlatInto(
        dirtyFlat,
        dirtyCount,
        mergeGapBytes,
        alignBytes,
        staging.byteLength,
        mergeScratch,
      );
      dirtyCount = 0;
      lastFlushCount = mergedCount;
      if (mergedCount === 0) return { calls: 0, bytesUploaded: 0, fullUploads: 0 };

      stateCache.bindBuffer(target, buffer);
      let calls = 0;
      let bytesUploaded = 0;
      try {
        for (let i = 0; i < mergedCount; i += 1) {
          const start = mergeScratch[i * 2];
          const end = mergeScratch[i * 2 + 1];
          lastFlushFlat[i * 2] = start;
          lastFlushFlat[i * 2 + 1] = end;
          gl.bufferSubData(target, start, staging.subarray(start, end));
          calls += 1;
          bytesUploaded += end - start;
        }
      } catch (error) {
        lastFlushCount = calls;
        // Flush may have added dirty pairs via reentrancy; only re-queue uploaded-but-unwritten ranges.
        const notYetUploaded = mergedCount - calls;
        if (notYetUploaded > 0) {
          const requeued = new Int32Array(notYetUploaded * 2);
          for (let i = 0; i < notYetUploaded; i += 1) {
            requeued[i * 2] = mergeScratch[(calls + i) * 2];
            requeued[i * 2 + 1] = mergeScratch[(calls + i) * 2 + 1];
          }
          const neededInts = (notYetUploaded + dirtyCount) * 2;
          if (neededInts > dirtyFlat.length) {
            const grown = new Int32Array(Math.max(neededInts, dirtyFlat.length * 2));
            grown.set(dirtyFlat);
            dirtyFlat = grown;
          }
          dirtyFlat.set(requeued, dirtyCount * 2);
          dirtyCount += notYetUploaded;
        }
        totalBufferSubDataCalls += calls;
        totalBufferSubDataBytes += bytesUploaded;
        throw error;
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
    },

    getDirtyRanges() {
      if (!staging || dirtyCount === 0) return [];
      ensureMergeScratch(dirtyCount);
      const mergedCount = mergeNormalizedFlatInto(
        dirtyFlat,
        dirtyCount,
        mergeGapBytes,
        alignBytes,
        staging.byteLength,
        mergeScratch,
      );
      const result = new Array(mergedCount);
      for (let i = 0; i < mergedCount; i += 1) {
        const start = mergeScratch[i * 2];
        const end = mergeScratch[i * 2 + 1];
        result[i] = { byteOffset: start, byteLength: end - start };
      }
      return result;
    },

    setOrderIndex(indices, dirtyRangesInput, orderOptions = {}) {
      if (!indices || (typeof indices.length !== 'number')) {
        throw new TypeError('setOrderIndex: indices must be a Uint32Array or array of u32 integers');
      }
      const orderOpts = orderOptions && typeof orderOptions === 'object' ? orderOptions : {};
      let nextU32;
      if (indices instanceof Uint32Array) {
        nextU32 = indices;
      } else if (ArrayBuffer.isView(indices)) {
        nextU32 = new Uint32Array(indices.length);
        for (let i = 0; i < indices.length; i += 1) {
          const v = indices[i];
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
            throw new RangeError(`setOrderIndex: invalid u32 index at [${i}]: ${String(v)}`);
          }
          nextU32[i] = v >>> 0;
        }
      } else if (Array.isArray(indices)) {
        nextU32 = new Uint32Array(indices.length);
        for (let i = 0; i < indices.length; i += 1) {
          const v = indices[i];
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
            throw new RangeError(`setOrderIndex: invalid u32 index at [${i}]: ${String(v)}`);
          }
          nextU32[i] = v >>> 0;
        }
      } else {
        throw new TypeError('setOrderIndex: indices must be a Uint32Array or array');
      }

      const hadOrderData = orderInitialized && prevOrderLength > 0;
      const prevOrderLengthSnapshot = prevOrderLength;
      const prevByteLength = prevOrderLengthSnapshot * 4;
      ensureOrderCapacity(nextU32.length, prevOrderLengthSnapshot);

      const nextByteLength = nextU32.byteLength;
      let rangeCount = 0;
      ensureOrderScratch(Math.max(nextU32.length, 16) + 64);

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
      if (rangeCount === 0) {
        lastOrderCalls = 0;
        lastOrderBytes = 0;
        return { calls: 0, bytesUploaded: 0 };
      }

      const mergedCount = mergeNormalizedFlatInto(
        orderRangesFlat,
        rangeCount,
        orderOpts.mergeGapBytes !== undefined ? orderOpts.mergeGapBytes : orderMergeGapBytes,
        4,
        orderBytes.byteLength,
        orderMergedFlat,
      );
      if (mergedCount === 0) {
        lastOrderCalls = 0;
        lastOrderBytes = 0;
        return { calls: 0, bytesUploaded: 0 };
      }

      stateCache.bindBuffer(orderTarget, orderBuffer);
      let calls = 0;
      let bytesUploaded = 0;
      try {
        for (let i = 0; i < mergedCount; i += 1) {
          const start = orderMergedFlat[i * 2];
          const end = orderMergedFlat[i * 2 + 1];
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
        lastOrderCalls = calls;
        lastOrderBytes = bytesUploaded;
        throw error;
      }
      totalBufferSubDataCalls += calls;
      totalBufferSubDataBytes += bytesUploaded;
      lastOrderCalls = calls;
      lastOrderBytes = bytesUploaded;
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
      if (nextGl !== undefined && nextGl !== null) {
        if (!isObjectLike(nextGl)) throw new TypeError('restoreContext: nextGl must be a WebGL2 context or mock object');
        if (nextGl !== gl) {
          gl = nextGl;
          if (ownsStateCache) stateCache = createGLStateCache(gl);
          else if (typeof stateCache.setContext === 'function') stateCache.setContext(gl);
          else stateCache.invalidateAll();
        } else {
          stateCache.invalidateAll();
        }
      } else {
        stateCache.invalidateAll();
      }

      buffer = null;
      orderBuffer = null;
      if (initialized && staging && strideBytes > 0) {
        ensureInstanceBufferObject();
        stateCache.bindBuffer(target, buffer);
        gl.bufferData(target, staging, usage);
        instanceBufferDataCalls += 1;
      }
      dirtyCount = 0;
      lastFlushCount = 0;

      if (orderInitialized && orderBytes.byteLength > 0) {
        ensureOrderBufferObject();
        stateCache.bindBuffer(orderTarget, orderBuffer);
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

  const hasInitCap = options.capacityInstances !== undefined && options.capacityInstances !== null;
  const hasStride = options.strideBytes !== undefined && options.strideBytes !== null;
  if (hasInitCap || hasStride) {
    if (!hasInitCap || !hasStride) {
      throw new TypeError('createInstanceBufferUploader: capacityInstances and strideBytes must be provided together');
    }
    uploader.init(options.capacityInstances, options.strideBytes);
  }

  return uploader;
}

export { mergeByteRanges };
