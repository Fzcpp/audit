// WebGL2 instance / order-index VBO dirty-range uploader.
// Pure JS, browser-safe: inject a real WebGL2 context or a mock gl object.
// Initial allocation uses one bufferData; steady-state uploads use only bufferSubData
// over merged dirty byte ranges (with bindBuffer deduplicated via GLStateCache).

import { diffOrderIndex } from '../render-plan/order-ib.mjs';
import { createGLStateCache } from './state-cache.mjs';

export const DEFAULT_MERGE_GAP_BYTES = 64;
export const MERGE_GAP_BYTES = DEFAULT_MERGE_GAP_BYTES;
export const DEFAULT_GROWTH_FACTOR = 2;
export const MIN_ORDER_CAPACITY_INDICES = 16;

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

function byteViewOf(source, label) {
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer) {
    return new Uint8Array(source);
  }
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  if (Array.isArray(source)) {
    return Uint8Array.from(source);
  }
  throw new TypeError(`${label}: expected Float32Array, Uint8Array, typed array view, or ArrayBuffer`);
}

function normalizeDirtyRangeBounds(raw, label) {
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
  return [start, end];
}

function collectExplicitByteRanges(dirtyRanges, label) {
  if (dirtyRanges === undefined || dirtyRanges === null) return [];
  const list = [];
  if (Array.isArray(dirtyRanges) && dirtyRanges.length === 2
    && typeof dirtyRanges[0] === 'number' && typeof dirtyRanges[1] === 'number') {
    list.push(dirtyRanges);
  } else if (typeof dirtyRanges[Symbol.iterator] === 'function' && typeof dirtyRanges !== 'string') {
    for (const entry of dirtyRanges) list.push(entry);
  } else {
    list.push(dirtyRanges);
  }
  return list.map((entry, i) => normalizeDirtyRangeBounds(entry, `${label}[${i}]`));
}

function mergeByteRanges(ranges, { gapBytes = 0, alignBytes = 1, maxByteLength = Infinity } = {}) {
  const cleaned = [];
  for (const [rawStart, rawEnd] of ranges) {
    let start = Math.max(0, rawStart);
    let end = Math.min(maxByteLength, rawEnd);
    if (alignBytes > 1) {
      start = Math.floor(start / alignBytes) * alignBytes;
      end = Math.min(maxByteLength, Math.ceil(end / alignBytes) * alignBytes);
    }
    if (end > start) cleaned.push([start, end]);
  }
  if (cleaned.length === 0) return [];
  cleaned.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [cleaned[0]];
  for (let i = 1; i < cleaned.length; i += 1) {
    const current = cleaned[i];
    const last = merged[merged.length - 1];
    const adjacentOrOverlapping = current[0] <= last[1];
    const withinGap = gapBytes > 0 && current[0] - last[1] < gapBytes;
    if (adjacentOrOverlapping || withinGap) {
      if (current[1] > last[1]) last[1] = current[1];
    } else {
      merged.push(current);
    }
  }
  return merged;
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

  const orderTarget = options.orderTarget !== undefined ? options.orderTarget
    : (gl.ELEMENT_ARRAY_BUFFER !== undefined ? gl.ELEMENT_ARRAY_BUFFER : target);
  const orderUsage = options.orderUsage !== undefined ? options.orderUsage : usage;
  const stateCache = options.stateCache || createGLStateCache(gl);

  let buffer = options.buffer !== undefined ? options.buffer : null;
  let orderBuffer = options.orderBuffer !== undefined ? options.orderBuffer : null;
  let initialized = false;
  let capacityInstances = 0;
  let strideBytes = options.strideBytes !== undefined ? options.strideBytes : 0;
  let staging = null;
  let stagingF32 = null;

  let orderInitialized = false;
  let orderCapacityIndices = 0;
  let orderMirror = new Uint32Array(0);
  let orderBytes = new Uint8Array(0);

  let dirtyRanges = [];
  let fullInitBytes = 0;
  let growthEvents = 0;
  let instanceBufferDataCalls = 0;
  let orderBufferDataCalls = 0;
  let totalBufferSubDataCalls = 0;
  let totalBufferSubDataBytes = 0;
  let lastFlushRanges = [];
  let lastOrderUpload = { calls: 0, bytesUploaded: 0 };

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
    const byteLength = cap * stride;
    const nextStaging = new Uint8Array(byteLength);
    if (staging && staging.byteLength > 0) {
      nextStaging.set(staging.subarray(0, Math.min(staging.byteLength, nextStaging.byteLength)));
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
    if (isGrowth) {
      growthEvents += 1;
      dirtyRanges.length = 0;
    } else if (fullInitBytes === 0 || byteLength > fullInitBytes) {
      fullInitBytes = byteLength;
    }
  }

  function ensureOrderCapacity(minIndices, uploadFull, preserveUsedIndices) {
    if (!orderInitialized || minIndices > orderCapacityIndices) {
      const required = Math.max(minIndices, 1);
      const nextCap = !orderInitialized
        ? nextPowerOfTwo(Math.max(MIN_ORDER_CAPACITY_INDICES, required))
        : Math.max(nextPowerOfTwo(required), orderCapacityIndices * 2);
      const isGrowth = orderInitialized;
      const nextMirror = new Uint32Array(nextCap);
      const nextBytes = new Uint8Array(nextMirror.buffer);
      if (orderMirror.length > 0) {
        nextMirror.set(orderMirror.subarray(0, Math.min(orderMirror.length, preserveUsedIndices)));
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
    void uploadFull;
    return false;
  }

  function uploadByteRangesToOrder(ranges) {
    let calls = 0;
    let bytesUploaded = 0;
    if (ranges.length === 0) {
      lastOrderUpload = { calls, bytesUploaded };
      return lastOrderUpload;
    }
    stateCache.bindBuffer(orderTarget, orderBuffer);
    for (let i = 0; i < ranges.length; i += 1) {
      const [start, end] = ranges[i];
      const view = orderBytes.subarray(start, end);
      gl.bufferSubData(orderTarget, start, view);
      calls += 1;
      bytesUploaded += end - start;
    }
    totalBufferSubDataCalls += calls;
    totalBufferSubDataBytes += bytesUploaded;
    lastOrderUpload = { calls, bytesUploaded };
    return lastOrderUpload;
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
      return dirtyRanges.length;
    },
    get lastUploads() {
      return lastFlushRanges.map(([start, end]) => ({ byteOffset: start, byteLength: end - start }));
    },
    get lastOrderUpload() {
      return { ...lastOrderUpload };
    },

    init(cap, stride, initOptions = {}) {
      requireNonNegInt(cap, 'init.capacityInstances');
      requirePositiveInt(stride, 'init.strideBytes');
      if (initialized && initOptions.force !== true) {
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
      dirtyRanges.length = 0;
      return uploader.snapshot();
    },

    markDirtyRanges(ranges, sourceBytes) {
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, 1), strideBytes);
        else throw new Error('markDirtyRanges: uploader is not initialized');
      }
      const explicit = collectExplicitByteRanges(ranges, 'markDirtyRanges.ranges');
      if (explicit.length === 0) return 0;
      const hasExternalSrc = sourceBytes !== undefined && sourceBytes !== null;
      const src = hasExternalSrc
        ? byteViewOf(sourceBytes, 'markDirtyRanges.sourceBytes')
        : staging;
      let maxEnd = 0;
      for (let i = 0; i < explicit.length; i += 1) {
        const [start, end] = explicit[i];
        if (end > maxEnd) maxEnd = end;
        if (hasExternalSrc && end - start > src.byteLength) {
          throw new RangeError(`markDirtyRanges: range [${start}, ${end}) byteLength ${end - start} exceeds sourceBytes (${src.byteLength})`);
        }
      }
      if (maxEnd > capacityInstances * strideBytes) uploader.grow(Math.ceil(maxEnd / strideBytes));
      for (let i = 0; i < explicit.length; i += 1) {
        const [start, end] = explicit[i];
        if (end <= start) continue;
        if (hasExternalSrc) staging.set(src.subarray(0, end - start), start);
        dirtyRanges.push([start, end]);
      }
      return explicit.length;
    },

    writeInstance(instanceIndex, f32ViewOrBytes, byteOffsetWithinInstance = 0, byteLength) {
      requireNonNegInt(instanceIndex, 'writeInstance.instanceIndex');
      requireNonNegInt(byteOffsetWithinInstance, 'writeInstance.byteOffsetWithinInstance');
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, instanceIndex + 1), strideBytes);
        else throw new Error('writeInstance: uploader is not initialized; call init(capacityInstances, strideBytes) first');
      }
      if (byteOffsetWithinInstance > strideBytes) {
        throw new RangeError(`writeInstance: byteOffsetWithinInstance ${byteOffsetWithinInstance} exceeds stride ${strideBytes}`);
      }
      const src = byteViewOf(f32ViewOrBytes, 'writeInstance.f32ViewOrBytes');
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
      staging.set(src.subarray(0, length), dstByteOffset);
      dirtyRanges.push([dstByteOffset, dstByteOffset + length]);
      return { byteOffset: dstByteOffset, byteLength: length };
    },

    writeBytes(bufferByteOffset, source, byteLength) {
      requireNonNegInt(bufferByteOffset, 'writeBytes.bufferByteOffset');
      if (!initialized) {
        if (strideBytes > 0) init(Math.max(capacityInstances, 1), strideBytes);
        else throw new Error('writeBytes: uploader is not initialized');
      }
      const src = byteViewOf(source, 'writeBytes.source');
      const length = byteLength === undefined || byteLength === null ? src.byteLength : byteLength;
      requireNonNegInt(length, 'writeBytes.byteLength');
      if (length > src.byteLength) throw new RangeError('writeBytes: byteLength exceeds source byteLength');
      if (length === 0) return { byteOffset: bufferByteOffset, byteLength: 0 };
      const endByte = bufferByteOffset + length;
      if (endByte > capacityInstances * strideBytes) {
        const requiredInstances = Math.ceil(endByte / strideBytes);
        uploader.grow(requiredInstances);
      }
      staging.set(src.subarray(0, length), bufferByteOffset);
      dirtyRanges.push([bufferByteOffset, endByte]);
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
      if (!initialized || dirtyRanges.length === 0) {
        lastFlushRanges = [];
        return { calls: 0, bytesUploaded: 0, fullUploads: 0 };
      }
      const merged = mergeByteRanges(dirtyRanges, {
        gapBytes: mergeGapBytes,
        alignBytes,
        maxByteLength: staging.byteLength,
      });
      dirtyRanges = [];
      lastFlushRanges = merged;
      if (merged.length === 0) return { calls: 0, bytesUploaded: 0, fullUploads: 0 };

      stateCache.bindBuffer(target, buffer);
      let calls = 0;
      let bytesUploaded = 0;
      for (let i = 0; i < merged.length; i += 1) {
        const [start, end] = merged[i];
        gl.bufferSubData(target, start, staging.subarray(start, end));
        calls += 1;
        bytesUploaded += end - start;
      }
      totalBufferSubDataCalls += calls;
      totalBufferSubDataBytes += bytesUploaded;
      return { calls, bytesUploaded, fullUploads: 0 };
    },

    upload() {
      return uploader.flushUploads();
    },

    clearDirty() {
      dirtyRanges.length = 0;
    },

    getDirtyRanges() {
      return mergeByteRanges(dirtyRanges, {
        gapBytes: mergeGapBytes,
        alignBytes,
        maxByteLength: staging ? staging.byteLength : 0,
      }).map(([start, end]) => ({ byteOffset: start, byteLength: end - start }));
    },

    setOrderIndex(indices, dirtyRangesInput, orderOptions = {}) {
      if (!indices || (typeof indices.length !== 'number')) {
        throw new TypeError('setOrderIndex: indices must be a Uint32Array or array of u32 integers');
      }
      let nextU32;
      if (indices instanceof Uint32Array) {
        nextU32 = indices;
      } else if (ArrayBuffer.isView(indices)) {
        nextU32 = new Uint32Array(indices.length);
        for (let i = 0; i < indices.length; i += 1) nextU32[i] = indices[i] >>> 0;
      } else if (Array.isArray(indices)) {
        nextU32 = Uint32Array.from(indices);
      } else {
        throw new TypeError('setOrderIndex: indices must be a Uint32Array or array');
      }
      for (let i = 0; i < nextU32.length; i += 1) {
        const v = nextU32[i];
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
          throw new RangeError(`setOrderIndex: invalid u32 index at [${i}]: ${String(v)}`);
        }
      }

      const hadOrderData = orderInitialized && prevOrderLength > 0;
      const prevSnapshot = hadOrderData ? orderMirror.slice(0, prevOrderLength) : new Uint32Array(0);
      const prevByteLength = prevSnapshot.byteLength;
      const prevCapacityIndices = orderCapacityIndices;
      ensureOrderCapacity(nextU32.length, false, prevOrderLength);
      const grewOrder = orderInitialized && orderCapacityIndices > prevCapacityIndices;

      orderMirror.set(nextU32, 0);
      const nextByteLength = nextU32.byteLength;

      let byteRanges;
      if (dirtyRangesInput === undefined || dirtyRangesInput === null) {
        if (!hadOrderData) {
          byteRanges = nextByteLength > 0 ? [[0, nextByteLength]] : [];
        } else {
          const diff = diffOrderIndex(prevSnapshot, nextU32);
          byteRanges = diff
            .map((r) => [r.byteStart, Math.min(r.byteEnd, nextByteLength)])
            .filter(([start, end]) => end > start);
          if (grewOrder && nextByteLength > prevByteLength) {
            byteRanges.push([prevByteLength, nextByteLength]);
          }
        }
      } else if (!hadOrderData) {
        byteRanges = nextByteLength > 0 ? [[0, nextByteLength]] : [];
      } else {
        const explicit = collectExplicitByteRanges(dirtyRangesInput, 'setOrderIndex.dirtyRanges');
        byteRanges = explicit
          .map(([start, end]) => [Math.max(0, start), Math.min(nextByteLength, end)])
          .filter(([start, end]) => end > start);
      }

      prevOrderLength = nextU32.length;
      const merged = mergeByteRanges(byteRanges, {
        gapBytes: orderOptions.mergeGapBytes !== undefined ? orderOptions.mergeGapBytes : orderMergeGapBytes,
        alignBytes: 4,
        maxByteLength: orderBytes.byteLength,
      });
      return uploadByteRangesToOrder(merged);
    },

    initOrder(capacityIndices) {
      requireNonNegInt(capacityIndices, 'initOrder.capacityIndices');
      if (!orderInitialized || capacityIndices > orderCapacityIndices) {
        ensureOrderCapacity(capacityIndices, true, orderInitialized ? prevOrderLength : 0);
        prevOrderLength = Math.min(prevOrderLength, capacityIndices);
      }
      return orderCapacityIndices;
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
        pendingDirtyRanges: dirtyRanges.length,
        fullUploads: 0,
      };
    },

    getStats() {
      return uploader.snapshot();
    },
  };

  let prevOrderLength = 0;
  const orderMergeGapBytes = options.orderMergeGapBytes !== undefined ? options.orderMergeGapBytes : 0;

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
