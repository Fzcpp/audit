// Bridge from M71 audit kernel boxesSoA to render-plan instance batches, order-IB,
// scene-assembler draw plans / dirty uploads, and M65 gpu-uploader bufferSubData uploads.
// Pure JS, browser-safe: no Node built-ins, no host globals, no text codecs, no WebGL calls.
//
// GPU submission model (docs/03 §2.1/§2.4, order-ib.mjs header):
// WebGL2 has no baseInstance and drawArraysInstanced does not read element buffers. By default
// ('packed' model), GPU ARRAY_BUFFER holds a packed instance stream laid out in draw order
// according to the current order-ib runs (with per-family run strides: 208B vec-a, 128B tex-b).
// Hidden/culled instances are absent from runs and never reach GPU packed bytes.

import {
  VEC_STRIDE,
  TEX_STRIDE,
  DEFAULT_SLOT_SPAN,
  buildOrderIb,
  diffOrderIndex,
  resolveInstanceStride,
} from '../order-ib.mjs';
import {
  createUploadTracker,
  buildUploadBatches,
  mergeByteRanges,
} from '../../scene-assembler/dirty-upload.mjs';
import { createSceneBuilder, createNumericClipInterner } from '../../scene-assembler/scene-builder.mjs';
import { createInstanceBufferUploader } from '../../gpu-uploader/index.mjs';
import {
  readKernelSoa,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
  resolveSoaMapping,
  unwrapBoxesSoA,
  INSTANCE_FIELD_BYTE_OFFSETS,
  DEFAULT_KERNEL_SOA_COLUMNS,
  DEFAULT_KERNEL_SOA_STRIDE,
  PRIM_KIND_TO_MODE,
} from './instance-mapping.mjs';
import {
  buildDrawPlanFromSoa,
  buildPackedUploadsFromSoa,
  commitSceneBuilderFromSoa,
  soaColumnSnapshot,
} from './draw-plan-from-soa.mjs';

export {
  VEC_STRIDE,
  TEX_STRIDE,
  DEFAULT_SLOT_SPAN,
  INSTANCE_FIELD_BYTE_OFFSETS,
  DEFAULT_KERNEL_SOA_COLUMNS,
  DEFAULT_KERNEL_SOA_STRIDE,
  PRIM_KIND_TO_MODE,
  readKernelSoa,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
  resolveSoaMapping,
  buildDrawPlanFromSoa,
  buildPackedUploadsFromSoa,
  commitSceneBuilderFromSoa,
  soaColumnSnapshot,
  createNumericClipInterner,
};

export const PRIM_MODE = Object.freeze({
  FILL: 0,
  RING: 1,
  GRADIENT: 2,
  DASH_RING: 3,
  SHADOW_TEXTURE: 4,
});

function describeValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (value === null || value === undefined) return String(value);
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'symbol') return value.toString();
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch (_) {
    return '[unprintable]';
  }
}

function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${describeValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${describeValue(value)}`);
  }
  return value;
}

function isPlainOptionsObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch (_) {
    return false;
  }
}

const KNOWN_OPTION_KEYS = Object.freeze([
  'mode', 'model', 'overflowPolicy', 'capacitySlots', 'poolSlotCapacity', 'capacity',
  'slotSpan', 'poolByteOffset', 'gpuByteOffset', 'packedBaseByteOffset',
  'maxMergeGapBytes', 'mergeGapBytes', 'uploaderMergeGapBytes',
  'defaultProgramFamily', 'programFamily', 'columns', 'clipInterner',
  'mapUnmapped', 'mapping', 'slotCache', 'sceneBuilderOptions', 'sceneBuilder',
  'gl', 'uploader', 'uploaderOptions', 'alignBytes', 'growthFactor',
  'memory', 'memoryBuffer', 'kernelMemory', 'getBuffer', 'freshView',
]);

function readOption(options, key, fallback) {
  let value;
  try {
    value = options[key];
  } catch (err) {
    const msg = err && err.message ? String(err.message) : 'unreadable option getter';
    throw new TypeError(`createKernelSoaRenderBridge: option "${key}" could not be read: ${msg}`);
  }
  return value === undefined || value === null ? fallback : value;
}

function readEnumOption(options, key, allowed, fallback, label) {
  const value = readOption(options, key, fallback);
  if (!allowed.includes(value)) {
    throw new RangeError(`${label}: expected one of ${allowed.join(', ')}, got ${describeValue(value)}`);
  }
  return value;
}

function snapshotOptions(options) {
  let keys;
  try {
    keys = Object.keys(options);
  } catch (err) {
    const msg = err && err.message ? String(err.message) : 'unreadable options';
    throw new TypeError(`createKernelSoaRenderBridge: options could not be read: ${msg}`);
  }
  const snap = {};
  const copied = new Set();
  for (const key of keys) {
    let value;
    try {
      value = options[key];
    } catch (err) {
      const msg = err && err.message ? String(err.message) : 'unreadable option getter';
      throw new TypeError(`createKernelSoaRenderBridge: option "${key}" could not be read: ${msg}`);
    }
    copied.add(key);
    Object.defineProperty(snap, key, {
      value,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  // Probe known bridge keys that were not own-enumerable: a proxy (or object
  // with a throwing prototype getter) can hide every key from Object.keys yet
  // still throw on read. Reading them here surfaces that as a TypeError
  // instead of silently treating the options as empty.
  for (const key of KNOWN_OPTION_KEYS) {
    if (copied.has(key)) continue;
    try {
      void options[key];
    } catch (err) {
      const msg = err && err.message ? String(err.message) : 'unreadable option getter';
      throw new TypeError(`createKernelSoaRenderBridge: option "${key}" could not be read: ${msg}`);
    }
  }
  return Object.freeze(snap);
}

function isUploaderLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    return typeof value.writeBytes === 'function' && typeof value.flushUploads === 'function';
  } catch (_) {
    return false;
  }
}

function isGlLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    return typeof value.createBuffer === 'function'
      && typeof value.bindBuffer === 'function'
      && typeof value.bufferData === 'function'
      && typeof value.bufferSubData === 'function';
  } catch (_) {
    return false;
  }
}

function isClipInternerLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    return typeof value.internClipSet === 'function';
  } catch (_) {
    return false;
  }
}

function isSceneBuilderLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    return typeof value.commitFrame === 'function';
  } catch (_) {
    return false;
  }
}

function normalizeCallOptions(value, label) {
  if (value === undefined || value === null) return {};
  if (Array.isArray(value) || typeof value !== 'object') {
    throw new TypeError(`${label}: options must be an object`);
  }
  return value;
}

function readCallOption(options, key, fallback) {
  let value;
  try {
    value = options[key];
  } catch (err) {
    const msg = err && err.message ? String(err.message) : 'unreadable option getter';
    throw new TypeError(`option "${key}" could not be read: ${msg}`);
  }
  return value === undefined ? fallback : value;
}

function requireBufferBytes(value, label) {
  if (!value || typeof value !== 'object' || typeof value.byteLength !== 'number' || typeof value.subarray !== 'function') {
    throw new TypeError(`${label}: expected a Uint8Array / ArrayBuffer view with byteLength`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Wasm memory buffer-refresh handling.
// Kernel SoA columns are subarrays of JS-owned backing arrays copied out of
// wasm memory at step time (audit/kernel/session.mjs _buildPublicSoa), but callers
// may also hand the bridge a zero-copy live view over wasm memory directly
// (rawOutputView()): such a view is detached by any memory.grow / structuredClone
// transfer, and its .buffer is replaced by a fresh ArrayBuffer on grow. Caching
// the stale/dead view across frames would silently read detached zeros (no throw)
// or keep reading the pre-grow buffer. The bridge therefore, on every
// update/commitFrame, re-reads buffer identity through any caller-supplied
// resolver (freshView / memory / getBuffer) AND detects the family of typed-array
// views shipped inside the SoA object itself, forgetting stale views whenever the
// underlying buffer changed or detached, and clamping counts/lengths to the
// live view length so a shrunk frame never reads stale tail rows.
//
// Memory providers accepted by KernelSoaRenderBridge:
//  - { memory }   WebAssembly.Memory-like { buffer } (e.g. wasm exports.memory)
//  - { getBuffer } () => ArrayBuffer | null|undefined (re-read on every frame)
//  - { freshView } () => typed array | null|undefined (zero-copy live view;
//                 re-materialized on every frame when its buffer changed/detached,
//                 e.g. () => session.rawOutputView())
//  - { memoryBuffer } / { kernelMemory } aliases of `memory`.
// A resolver that throws is fail-soft per frame: the previously read columns are
// reused (never throwing on a detached buffer), and the error is recorded.

function isArrayBufferLikeBuffer(value) {
  try {
    return value !== null && typeof value === 'object' && typeof value.byteLength === 'number'
      && (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer));
  } catch (_) { return false; }
}

function isDetachedBuffer(buffer) {
  if (!isArrayBufferLikeBuffer(buffer)) return false;
  try {
    // byteLength 0 on a non-zero expected buffer is the detached signal for
    // transferred/grown buffers; ArrayBuffer.prototype.detached (ES2024) when present.
    if (buffer.detached === true) return true;
  } catch (_) { /* fall through */ }
  return false;
}

function isLiveTypedView(view) {
  if (!view || typeof view !== 'object') return false;
  try {
    if (typeof view.byteLength !== 'number' || typeof view.length !== 'number') return false;
    if (!view.buffer || typeof view.buffer !== 'object') return false;
    if (isDetachedBuffer(view.buffer)) return false;
    // Detached-by-transfer/grow views report length/byteLength 0 with a
    // 0-byte buffer while a live view over a non-empty buffer never does.
    // (A deliberately empty column over an empty buffer is treated as dead
    // here too: it carries no rows to read, so forgetting it is harmless.)
    if (view.length === 0 && view.byteLength === 0 && view.buffer.byteLength === 0) return false;
    return true;
  } catch (_) { return false; }
}

function readMemoryProviderOption(options, key) {
  try { return options[key]; } catch (_) { return undefined; }
}

function snapshotMemoryProviderFromOptions(options) {
  const provider = {
    memory: readMemoryProviderOption(options, 'memory') !== undefined && readMemoryProviderOption(options, 'memory') !== null
      ? readMemoryProviderOption(options, 'memory')
      : (readMemoryProviderOption(options, 'memoryBuffer') !== undefined && readMemoryProviderOption(options, 'memoryBuffer') !== null
        ? readMemoryProviderOption(options, 'memoryBuffer')
        : (readMemoryProviderOption(options, 'kernelMemory') !== undefined && readMemoryProviderOption(options, 'kernelMemory') !== null
          ? readMemoryProviderOption(options, 'kernelMemory')
          : null)),
    getBuffer: typeof readMemoryProviderOption(options, 'getBuffer') === 'function' ? readMemoryProviderOption(options, 'getBuffer') : null,
    freshView: typeof readMemoryProviderOption(options, 'freshView') === 'function' ? readMemoryProviderOption(options, 'freshView') : null,
  };
  return provider;
}

const SOA_TYPED_COLUMN_KEYS = Object.freeze([
  'nodeIds', 'x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH',
  'baselineY', 'flags', 'boxFlags', 'lineCount', 'boxIds', 'boxRect', 'boxContent',
  'raw', 'rawFloat32',
]);

// Detect the current live buffer for the typed columns shipped inside a SoA
// object. Returns { buffer, viewsByKey } for the first column whose buffer is
// live, or null when no typed column is present / all are detached.
function detectSoaLiveBuffer(soa) {
  let viewsByKey = null;
  let liveBuffer = null;
  for (const key of SOA_TYPED_COLUMN_KEYS) {
    let col;
    try { col = soa[key]; } catch (_) { continue; }
    if (!ArrayBuffer.isView(col) || col instanceof DataView) continue;
    if (!viewsByKey) viewsByKey = {};
    viewsByKey[key] = col;
    if (isLiveTypedView(col)) {
      try { if (liveBuffer === null) liveBuffer = col.buffer; } catch (_) { /* keep scanning */ }
    }
  }
  if (liveBuffer === null || !viewsByKey) return null;
  return { buffer: liveBuffer, viewsByKey };
}

function isBufferDetachedNow(buffer) {
  if (!isArrayBufferLikeBuffer(buffer)) return false;
  try {
    if (buffer.detached === true) return true;
  } catch (_) { /* ignore */ }
  return false;
}

export function uploadPoolRangesWithBufferUploader(bufferUploader, poolBytes, ranges, options = {}) {
  if (!isUploaderLike(bufferUploader)) {
    throw new TypeError('uploadPoolRangesWithBufferUploader: expected a createInstanceBufferUploader instance');
  }
  requireBufferBytes(poolBytes, 'uploadPoolRangesWithBufferUploader: poolBytes');
  const opts = normalizeCallOptions(options === undefined ? {} : options, 'uploadPoolRangesWithBufferUploader');
  const poolOffsetRaw = readCallOption(opts, 'poolByteOffset', 0);
  const cpuPoolByteOffset = poolOffsetRaw === null
    ? 0
    : requireNonNegativeInt(poolOffsetRaw, 'options.poolByteOffset');
  const gpuOffsetRaw = readCallOption(opts, 'gpuByteOffset', cpuPoolByteOffset);
  const gpuByteOffset = gpuOffsetRaw === null
    ? cpuPoolByteOffset
    : requireNonNegativeInt(gpuOffsetRaw, 'options.gpuByteOffset');
  const mergeGapRaw = readCallOption(opts, 'mergeGapBytes', 0);
  const mergeGapBytes = mergeGapRaw === null ? 0 : requireNonNegativeInt(mergeGapRaw, 'options.mergeGapBytes');

  let rangeList = [];
  if (ranges !== undefined && ranges !== null) {
    if (typeof ranges !== 'object' || typeof ranges[Symbol.iterator] !== 'function') {
      throw new TypeError('uploadPoolRangesWithBufferUploader: ranges must be an iterable of [start, end) entries');
    }
    try {
      rangeList = Array.from(ranges);
    } catch (err) {
      const msg = err && err.message ? String(err.message) : 'unreadable ranges';
      throw new TypeError(`uploadPoolRangesWithBufferUploader: ranges could not be read: ${msg}`);
    }
  }

  const normalized = [];
  for (let i = 0; i < rangeList.length; i += 1) {
    const entry = rangeList[i];
    let start;
    let end;
    try {
      if (Array.isArray(entry) || ArrayBuffer.isView(entry)) {
        if (entry.length < 2) {
          throw new RangeError(`uploadPoolRangesWithBufferUploader: range[${i}] tuple requires [start, end]`);
        }
        start = entry[0];
        end = entry[1];
      } else if (entry && typeof entry === 'object') {
        start = entry.byteOffset;
        if (entry.byteEnd !== undefined) end = entry.byteEnd;
        else if (entry.byteLength !== undefined) end = entry.byteOffset + entry.byteLength;
        else end = undefined;
      } else {
        throw new TypeError(`uploadPoolRangesWithBufferUploader: range[${i}] must be a [start, end] tuple or { byteOffset, byteEnd|byteLength } object`);
      }
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) throw err;
      const msg = err && err.message ? String(err.message) : 'unreadable range';
      throw new TypeError(`uploadPoolRangesWithBufferUploader: range[${i}] could not be read: ${msg}`);
    }
    const s = requireNonNegativeInt(start, `range[${i}].start`);
    const e = requireNonNegativeInt(end, `range[${i}].end`);
    if (e < s) {
      throw new RangeError(`uploadPoolRangesWithBufferUploader: range[${i}] end ${e} < start ${s}`);
    }
    normalized.push([s, e]);
  }

  const mergedInput = mergeByteRanges(normalized, mergeGapBytes);

  // Validate every range against the pool BEFORE any writeBytes/flush call so a
  // late invalid range cannot leave a half-uploaded batch behind.
  for (const [start, end] of mergedInput) {
    const relStart = start - cpuPoolByteOffset;
    const relEnd = end - cpuPoolByteOffset;
    if (relStart < 0 || relEnd > poolBytes.byteLength) {
      throw new RangeError(`uploadPoolRangesWithBufferUploader: range [${start}, ${end}) (relative [${relStart}, ${relEnd})) outside poolBytes (${poolBytes.byteLength})`);
    }
  }

  const uploaded = [];
  for (const [start, end] of mergedInput) {
    if (end <= start) continue;
    const relStart = start - cpuPoolByteOffset;
    const relEnd = end - cpuPoolByteOffset;
    const length = relEnd - relStart;
    const dstOffset = gpuByteOffset + relStart;
    bufferUploader.writeBytes(dstOffset, poolBytes.subarray(relStart, relEnd), length);
    uploaded.push([dstOffset, dstOffset + length]);
  }
  const flushed = bufferUploader.flushUploads();
  return { ...(flushed && typeof flushed === 'object' ? flushed : {}), ranges: uploaded };
}

const BRIDGE_MODES = Object.freeze(['pool', 'scene-builder']);
const BRIDGE_MODELS = Object.freeze(['packed', 'fixed-slot']);
const OVERFLOW_POLICIES = Object.freeze(['count', 'grow']);

export class KernelSoaRenderBridge {
  constructor(options = {}) {
    if (!isPlainOptionsObject(options)) {
      throw new TypeError('createKernelSoaRenderBridge: options must be an object');
    }
    let snapshot;
    try {
      snapshot = snapshotOptions(options);
    } catch (err) {
      if (err instanceof TypeError) throw err;
      const msg = err && err.message ? String(err.message) : 'unreadable options';
      throw new TypeError(`createKernelSoaRenderBridge: options could not be read: ${msg}`);
    }
    this.options = snapshot;
    const opts = snapshot;
    this.mode = readEnumOption(opts, 'mode', BRIDGE_MODES, 'pool', 'createKernelSoaRenderBridge: mode');

    const defaultFamilyRaw = readOption(opts, 'defaultProgramFamily', undefined);
    const familyRaw = readOption(opts, 'programFamily', undefined);
    this.defaultProgramFamily = defaultFamilyRaw !== undefined
      ? defaultFamilyRaw
      : (familyRaw !== undefined ? familyRaw : 'vec-a');
    this.programFamily = this.defaultProgramFamily;
    this.columns = readOption(opts, 'columns', undefined);

    // One persistent clip interner per bridge session (or shared if caller supplies one).
    const clipInternerRaw = readOption(opts, 'clipInterner', undefined);
    if (clipInternerRaw !== undefined) {
      if (!isClipInternerLike(clipInternerRaw)) {
        throw new TypeError('createKernelSoaRenderBridge: clipInterner must expose internClipSet()');
      }
      this.clipInterner = clipInternerRaw;
    } else {
      this.clipInterner = createNumericClipInterner();
    }

    const slotSpanRaw = readOption(opts, 'slotSpan', undefined);
    this.slotSpan = slotSpanRaw !== undefined ? requirePositiveInt(slotSpanRaw, 'options.slotSpan') : DEFAULT_SLOT_SPAN;
    if (this.slotSpan % 4 !== 0) {
      throw new RangeError(`options.slotSpan must be 4-byte aligned, got ${this.slotSpan}`);
    }

    const poolOffsetRaw = readOption(opts, 'poolByteOffset', undefined);
    this.poolByteOffset = poolOffsetRaw !== undefined
      ? requireNonNegativeInt(poolOffsetRaw, 'options.poolByteOffset')
      : 0;
    const gpuOffsetRaw = readOption(opts, 'gpuByteOffset', undefined);
    this.gpuByteOffset = gpuOffsetRaw !== undefined
      ? requireNonNegativeInt(gpuOffsetRaw, 'options.gpuByteOffset')
      : this.poolByteOffset;
    const packedOffsetRaw = readOption(opts, 'packedBaseByteOffset', undefined);
    this.packedBaseByteOffset = packedOffsetRaw !== undefined
      ? requireNonNegativeInt(packedOffsetRaw, 'options.packedBaseByteOffset')
      : 0;
    this.defaultModel = readEnumOption(opts, 'model', BRIDGE_MODELS, 'packed', 'createKernelSoaRenderBridge: model');

    const capacityRaw = readOption(opts, 'capacitySlots', undefined);
    const poolCapacityRaw = readOption(opts, 'poolSlotCapacity', undefined);
    const capacityAliasRaw = readOption(opts, 'capacity', undefined);
    this.capacitySlots = capacityRaw !== undefined
      ? requirePositiveInt(capacityRaw, 'options.capacitySlots')
      : (poolCapacityRaw !== undefined
        ? requirePositiveInt(poolCapacityRaw, 'options.poolSlotCapacity')
        : (capacityAliasRaw !== undefined ? requirePositiveInt(capacityAliasRaw, 'options.capacity') : 64));
    this.overflowPolicy = readEnumOption(opts, 'overflowPolicy', OVERFLOW_POLICIES, 'count', 'createKernelSoaRenderBridge: overflowPolicy');
    const maxMergeRaw = readOption(opts, 'maxMergeGapBytes', undefined);
    const mergeAliasRaw = readOption(opts, 'mergeGapBytes', undefined);
    this.maxMergeGapBytes = maxMergeRaw !== undefined
      ? requireNonNegativeInt(maxMergeRaw, 'options.maxMergeGapBytes')
      : (mergeAliasRaw !== undefined ? requireNonNegativeInt(mergeAliasRaw, 'options.mergeGapBytes') : 0);
    const uploaderMergeRaw = readOption(opts, 'uploaderMergeGapBytes', undefined);
    this.uploaderMergeGapBytes = uploaderMergeRaw !== undefined
      ? requireNonNegativeInt(uploaderMergeRaw, 'options.uploaderMergeGapBytes')
      : this.maxMergeGapBytes;

    const mapUnmappedRaw = readOption(opts, 'mapUnmapped', undefined);
    this.mapUnmapped = mapUnmappedRaw !== undefined ? Boolean(mapUnmappedRaw) : undefined;
    const mappingRaw = readOption(opts, 'mapping', undefined);
    this.defaultMapping = mappingRaw !== undefined ? mappingRaw : null;
    const slotCacheRaw = readOption(opts, 'slotCache', undefined);
    if (slotCacheRaw !== undefined && !(slotCacheRaw instanceof Map)) {
      throw new TypeError('createKernelSoaRenderBridge: slotCache must be a Map when supplied');
    }
    this.slotCache = slotCacheRaw !== undefined ? slotCacheRaw : new Map();
    this.slotMap = new Map();
    this.slotIdMap = new Map();
    this.slotIdToPoolIndex = new Map();

    const sceneBuilderOptionsRaw = readOption(opts, 'sceneBuilderOptions', undefined);
    if (sceneBuilderOptionsRaw !== undefined && !isPlainOptionsObject(sceneBuilderOptionsRaw)
      && !(sceneBuilderOptionsRaw && typeof sceneBuilderOptionsRaw === 'object' && !Array.isArray(sceneBuilderOptionsRaw))) {
      throw new TypeError('createKernelSoaRenderBridge: sceneBuilderOptions must be an object');
    }
    let sceneBuilderOpts = {};
    if (sceneBuilderOptionsRaw !== undefined) {
      try {
        sceneBuilderOpts = { ...sceneBuilderOptionsRaw };
      } catch (err) {
        const msg = err && err.message ? String(err.message) : 'unreadable sceneBuilderOptions';
        throw new TypeError(`createKernelSoaRenderBridge: sceneBuilderOptions could not be read: ${msg}`);
      }
    }
    const sceneBuilderRaw = readOption(opts, 'sceneBuilder', undefined);
    if (sceneBuilderRaw !== undefined && !isSceneBuilderLike(sceneBuilderRaw)) {
      throw new TypeError('createKernelSoaRenderBridge: sceneBuilder must expose commitFrame()');
    }
    this.sceneBuilder = sceneBuilderRaw !== undefined
      ? sceneBuilderRaw
      : (this.mode === 'scene-builder'
        ? createSceneBuilder({
          slotSpan: this.slotSpan,
          baseByteOffset: this.poolByteOffset,
          maxMergeGapBytes: this.maxMergeGapBytes,
          ...sceneBuilderOpts,
          mixedStrides: true,
          baseByteOffset: sceneBuilderOpts.baseByteOffset !== undefined ? sceneBuilderOpts.baseByteOffset : this.poolByteOffset,
        })
        : null);
    if (this.sceneBuilder) {
      this.sceneBuilder.clipInterner = this.clipInterner;
      this.poolByteOffset = this.sceneBuilder.baseByteOffset;
      if (gpuOffsetRaw === undefined && poolOffsetRaw !== undefined) {
        this.gpuByteOffset = poolOffsetRaw;
      }
      this.slotSpan = this.sceneBuilder._poolSpan();
    }

    this._sceneState = {
      nodeSlots: new Map(),
      freeSlots: [],
      highWater: 0,
      compIdByNodeKey: new Map(),
    };
    this._sceneTemplateCache = new Map();

    this.stride = VEC_STRIDE;
    this.poolF32 = new Float32Array(Math.ceil((this.capacitySlots * this.slotSpan) / 4));
    this.poolBytes = new Uint8Array(this.poolF32.buffer, this.poolF32.byteOffset, this.poolF32.byteLength);

    this.packedF32 = new Float32Array(Math.ceil(((this.capacitySlots + 64) * this.slotSpan) / 4));
    this.packedBytes = new Uint8Array(this.packedF32.buffer, this.packedF32.byteOffset, this.packedF32.byteLength);
    this._gpuPackedMirrorU32 = new Uint32Array(this.packedF32.length);

    this.uploadTracker = createUploadTracker(VEC_STRIDE, {
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolByteOffset,
      maxMergeGapBytes: this.maxMergeGapBytes,
      originByteOffset: 32,
      originByteLength: 8,
    });

    const glRaw = readOption(opts, 'gl', undefined);
    if (glRaw !== undefined && !isGlLike(glRaw)) {
      throw new TypeError('createKernelSoaRenderBridge: gl must expose createBuffer/bindBuffer/bufferData/bufferSubData');
    }
    this.gl = glRaw !== undefined ? glRaw : null;
    const uploaderRaw = readOption(opts, 'uploader', undefined);
    if (uploaderRaw !== undefined && !isUploaderLike(uploaderRaw)) {
      throw new TypeError('createKernelSoaRenderBridge: uploader must expose writeBytes() and flushUploads()');
    }
    this.uploader = uploaderRaw !== undefined ? uploaderRaw : null;
    const uploaderOptionsRaw = readOption(opts, 'uploaderOptions', undefined);
    if (uploaderOptionsRaw !== undefined && (!uploaderOptionsRaw || typeof uploaderOptionsRaw !== 'object' || Array.isArray(uploaderOptionsRaw))) {
      throw new TypeError('createKernelSoaRenderBridge: uploaderOptions must be an object');
    }
    if (!this.uploader && this.gl) {
      let extraUploaderOpts = {};
      if (uploaderOptionsRaw !== undefined) {
        try {
          extraUploaderOpts = { ...uploaderOptionsRaw };
        } catch (err) {
          const msg = err && err.message ? String(err.message) : 'unreadable uploaderOptions';
          throw new TypeError(`createKernelSoaRenderBridge: uploaderOptions could not be read: ${msg}`);
        }
      }
      const alignRaw = readOption(opts, 'alignBytes', undefined);
      const growthRaw = readOption(opts, 'growthFactor', undefined);
      this.uploader = createInstanceBufferUploader(this.gl, {
        capacityInstances: Math.max(64, this.capacitySlots * 2),
        strideBytes: this.slotSpan,
        mergeGapBytes: this.uploaderMergeGapBytes,
        alignBytes: alignRaw !== undefined ? alignRaw : 4,
        growthFactor: growthRaw !== undefined ? growthRaw : 2,
        ...extraUploaderOpts,
      });
    }
    this._lastWrite = null;
    this._lastPlanResult = null;
    this._lastOrderIndex = null;
    this._lastUploadStats = null;
    this._lastSoaSource = null;
    this._frameSerial = 0;
    this._sourceRevision = 0;
    this._lastPlanSourceRevision = -1;
    this._lastColumns = this.columns;
    this._lastProgramFamily = this.defaultProgramFamily;
    this._packedMirrorValid = false;
    this._fixedMirror = new Uint32Array(0);
    this._fixedMirrorValid = false;
    this._lastGpuModel = null;
    this._lastGpuUploader = null;
    this._lastGpuBuffer = null;
    this._allocatedSlotHighWater = 0;
    this._poolSlotSpanCount = 0;
    // Wasm memory buffer-refresh state (see header note above requireBufferBytes).
    this._memoryProvider = snapshotMemoryProviderFromOptions(opts);
    this._lastKernelBuffer = null;
    this._lastKernelBufferByteLength = 0;
    this._cachedLiveSoa = null;
    this._cachedLiveViewsByKey = null;
    this._lastBoxCount = null;
    this.bufferRefreshError = null;
    this.bufferRefreshCount = 0;
  }

  // Re-read the kernel wasm memory buffer identity for this frame. Returns
  // { buffer, byteLength, refreshed, detached } and never throws: a throwing
  // resolver or a missing provider falls back to the SoA object's own typed
  // columns (and finally to the previously cached live SoA).
  _refreshKernelBuffer(soaSource) {
    let buffer = null;
    let error = null;
    const provider = this._memoryProvider || {};
    // 1) Explicit fresh-view resolver (zero-copy live view over wasm memory).
    if (typeof provider.freshView === 'function') {
      try {
        const view = provider.freshView();
        if (view && typeof view === 'object' && view.buffer) {
          buffer = view.buffer;
        }
      } catch (err) {
        error = err;
      }
    }
    // 2) Explicit getBuffer resolver.
    if (buffer === null && typeof provider.getBuffer === 'function') {
      try {
        const b = provider.getBuffer();
        if (isArrayBufferLikeBuffer(b)) buffer = b;
      } catch (err) {
        if (error === null) error = err;
      }
    }
    // 3) WebAssembly.Memory-like provider (read .buffer live every frame).
    if (buffer === null && provider.memory && typeof provider.memory === 'object') {
      try {
        const b = provider.memory.buffer;
        if (isArrayBufferLikeBuffer(b)) buffer = b;
      } catch (err) {
        if (error === null) error = err;
      }
    }
    // 4) Detect from the SoA object's own typed columns (also surfaces the
    // inner object even when a provider already supplied the buffer).
    let soaInner = null;
    let detected = null;
    if (soaSource && typeof soaSource === 'object') {
      try { soaInner = unwrapBoxesSoA(soaSource); } catch (_) { soaInner = null; }
      if (soaInner && typeof soaInner === 'object') {
        try { detected = detectSoaLiveBuffer(soaInner); } catch (_) { detected = null; }
        if (buffer === null && detected) buffer = detected.buffer;
      }
    }
    if (error !== null) {
      this.bufferRefreshError = error;
    }
    const prevBuffer = this._lastKernelBuffer;
    const prevByteLength = this._lastKernelBufferByteLength;
    const byteLength = buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : 0;
    const detachedPrev = prevBuffer !== null && prevBuffer !== buffer && (isDetachedBuffer(prevBuffer) || (prevByteLength > 0 && prevBuffer.byteLength === 0 && prevBuffer !== buffer));
    const refreshed = buffer !== null && prevBuffer !== null && buffer !== prevBuffer;
    if (buffer !== null) {
      this._lastKernelBuffer = buffer;
      this._lastKernelBufferByteLength = byteLength;
      if (refreshed || detachedPrev) this.bufferRefreshCount += 1;
    }
    // Record the live typed views shipped with this SoA for diagnostics; the
    // actual column values are always read through readKernelSoa on the live
    // SoA object, never through a cached view from a previous frame.
    this._cachedLiveViewsByKey = detected ? detected.viewsByKey : null;
    this._cachedLiveSoa = soaInner;
    return { buffer, byteLength, refreshed: Boolean(refreshed || detachedPrev), detached: Boolean(detachedPrev), detected };
  }

  // Drop any remembered SoA view references when the underlying buffer changed
  // or detached, so no stale typed-array view can be read on the next frame.
  // _refreshKernelBuffer records this frame's views after detecting a refresh,
  // so forget only when this frame itself carries no live views.
  _forgetStaleSoaViews(info) {
    if (!info || !info.refreshed) return;
    if (info.detected && info.detected.viewsByKey) return;
    this._cachedLiveSoa = null;
    this._cachedLiveViewsByKey = null;
  }

  // Pre-read a SoA source for detached-buffer safety: when the source's typed
  // columns sit on a detached buffer, substitute the last live snapshot (if any)
  // instead of letting downstream readers hit a detached view. When the buffer
  // merely swapped (grow), the fresh view already reads the NEW data, so the
  // source is used as-is. When the frame shrank (boxCount decreased), the source
  // is passed through unchanged but the shrunk count is remembered so stale tail
  // rows are never read (downstream readKernelSoa already enforces boxCount).
  _prepareSoaSourceForFrame(boxesSoA) {
    if (!boxesSoA || typeof boxesSoA !== 'object') return boxesSoA;
    let inner = null;
    try { inner = unwrapBoxesSoA(boxesSoA); } catch (_) { inner = null; }
    if (!inner || typeof inner !== 'object') return boxesSoA;
    const info = this._refreshKernelBuffer(boxesSoA);
    this._forgetStaleSoaViews(info);
    // Remember shrunk counts for diagnostics / stale-tail guards.
    let bc = null;
    try { bc = inner.boxCount; } catch (_) { bc = null; }
    if (typeof bc === 'number' && Number.isInteger(bc) && bc >= 0) {
      this._lastBoxCount = bc;
    }
    // Detached-buffer fail-soft: if every typed column is detached (no live
    // buffer detected from this source) and we hold a previous live snapshot
    // with the same shape, reuse the snapshot rather than reading detached
    // zeros. A zero-copy freshView provider that now yields a live buffer has
    // already refreshed `info.buffer`, so this only fires when there is truly
    // no live source.
    let anyTypedDetached = false;
    let anyTypedLive = false;
    for (const key of SOA_TYPED_COLUMN_KEYS) {
      let col;
      try { col = inner[key]; } catch (_) { continue; }
      if (!ArrayBuffer.isView(col) || col instanceof DataView) continue;
      if (isLiveTypedView(col)) anyTypedLive = true;
      else if (col.buffer && isArrayBufferLikeBuffer(col.buffer) && col.buffer.byteLength === 0 && col.length === 0) anyTypedDetached = true;
      else if (col.buffer && isDetachedBuffer(col.buffer)) anyTypedDetached = true;
    }
    if (!anyTypedLive && anyTypedDetached) {
      // Every typed column is detached: reading it would yield zeros/undefined
      // (or throw downstream). Prefer the caller provider's fresh live view
      // when it exists; otherwise fail soft to an empty frame (boxCount 0 with
      // zero-length columns) so the bridge never throws on a detached buffer
      // and never emits stale tail rows. The empty clone keeps plain-array /
      // getter columns untouched and only swaps detached typed columns.
      let freshLive = false;
      if (typeof (this._memoryProvider && this._memoryProvider.freshView) === 'function') {
        try {
          const view = this._memoryProvider.freshView();
          if (view && isLiveTypedView(view)) freshLive = true;
        } catch (_) { /* fall through to empty clone */ }
      }
      if (!freshLive) {
        try {
          const clone = { ...inner, boxCount: 0 };
          for (const key of SOA_TYPED_COLUMN_KEYS) {
            const col = clone[key];
            if (ArrayBuffer.isView(col) && !(col instanceof DataView) && !isLiveTypedView(col)) {
              try { clone[key] = col.constructor === Float32Array ? new Float32Array(0) : new col.constructor(0); } catch (_) { clone[key] = new Float32Array(0); }
            }
          }
          return clone;
        } catch (_) {
          return boxesSoA;
        }
      }
    }
    return boxesSoA;
  }

  get hasGpuUploader() {
    return Boolean(this.uploader);
  }

  getPoolSlotForKey(key) {
    try {
      return this.slotMap.has(key) ? this.slotMap.get(key) : null;
    } catch (_) {
      return null;
    }
  }

  getSlotIdForKey(key) {
    try {
      return this.slotIdMap.has(key) ? this.slotIdMap.get(key) : null;
    } catch (_) {
      return null;
    }
  }

  attachGpu(glOrUploader, uploaderOptions = {}) {
    let isUploader = false;
    try {
      isUploader = isUploaderLike(glOrUploader);
    } catch (_) {
      isUploader = false;
    }
    if (isUploader) {
      let attachedGl = this.gl;
      try {
        attachedGl = glOrUploader.gl || this.gl;
      } catch (_) {
        attachedGl = this.gl;
      }
      this.uploader = glOrUploader;
      this.gl = attachedGl;
      this._invalidateGpuMirrors();
      return this.uploader;
    }
    if (!glOrUploader || typeof glOrUploader !== 'object' || Array.isArray(glOrUploader)) {
      throw new TypeError('attachGpu: expected a WebGL2 context or createInstanceBufferUploader instance');
    }
    if (!isGlLike(glOrUploader)) {
      throw new TypeError('attachGpu: expected a WebGL2 context or createInstanceBufferUploader instance');
    }
    const opts = normalizeCallOptions(uploaderOptions, 'attachGpu');
    let alignBytes = 4;
    try {
      alignBytes = opts.alignBytes !== undefined ? opts.alignBytes : 4;
    } catch (err) {
      const msg = err && err.message ? String(err.message) : 'unreadable uploaderOptions';
      throw new TypeError(`attachGpu: uploaderOptions could not be read: ${msg}`);
    }
    let spreadOpts = {};
    try {
      spreadOpts = { ...opts };
    } catch (err) {
      const msg = err && err.message ? String(err.message) : 'unreadable uploaderOptions';
      throw new TypeError(`attachGpu: uploaderOptions could not be read: ${msg}`);
    }
    const previousGl = this.gl;
    const previousUploader = this.uploader;
    try {
      this.gl = glOrUploader;
      this.uploader = createInstanceBufferUploader(this.gl, {
        capacityInstances: Math.max(64, this.capacitySlots * 2),
        strideBytes: this.slotSpan,
        mergeGapBytes: this.uploaderMergeGapBytes,
        alignBytes,
        ...spreadOpts,
      });
    } catch (err) {
      this.gl = previousGl;
      this.uploader = previousUploader;
      if (err instanceof TypeError || err instanceof RangeError) throw err;
      const msg = err && err.message ? String(err.message) : 'attachGpu failed';
      throw new TypeError(`attachGpu: ${msg}`);
    }
    this._invalidateGpuMirrors();
    return this.uploader;
  }

  _invalidateGpuMirrors() {
    this._packedMirrorValid = false;
    this._fixedMirrorValid = false;
  }

  _ensureUploaderCapacityForBytes(endByte) {
    if (!this.uploader) return;
    if (!this.uploader.initialized || this.uploader.strideBytes !== this.slotSpan) {
      const capInstances = Math.max(64, Math.ceil((endByte || (this.capacitySlots * this.slotSpan)) / this.slotSpan) + 16);
      this.uploader.init(capInstances, this.slotSpan);
      this._invalidateGpuMirrors();
      return;
    }
    const requiredInstances = Math.max(1, Math.ceil(endByte / this.slotSpan));
    if (requiredInstances > this.uploader.capacityInstances) {
      this.uploader.grow(requiredInstances);
      this._invalidateGpuMirrors();
    }
  }

  _updatePoolMode(boxesSoA, mapping, updateOptions = {}) {
    const opts = updateOptions || {};
    const mapUnmapped = opts.mapUnmapped !== undefined
      ? Boolean(opts.mapUnmapped)
      : (this.mapUnmapped !== undefined ? this.mapUnmapped : undefined);
    const columns = opts.columns !== undefined ? opts.columns : this.columns;

    const result = writeSoaBoxesToInstancePool(boxesSoA, mapping, {
      poolF32: this.poolF32,
      stride: opts.stride !== undefined ? opts.stride : undefined,
      slotSpan: this.slotSpan,
      poolByteOffset: this.poolByteOffset,
      capacitySlots: this.capacitySlots,
      overflowPolicy: this.overflowPolicy,
      maxMergeGapBytes: this.maxMergeGapBytes,
      mergeGapBytes: this.maxMergeGapBytes,
      alignBytes: opts.alignBytes !== undefined ? opts.alignBytes : 4,
      mapUnmapped,
      slotCache: this.slotCache,
      programFamily: opts.programFamily,
      defaultProgramFamily: opts.defaultProgramFamily !== undefined ? opts.defaultProgramFamily : this.defaultProgramFamily,
      columns,
    });

    if (result.poolF32 !== this.poolF32) {
      this.poolF32 = result.poolF32;
      this.poolBytes = result.poolBytes;
      this.capacitySlots = result.capacitySlots;
    }

    this.slotMap = result.slotMap;
    this.slotIdMap = new Map();
    this.slotIdToPoolIndex = new Map();
    for (const [nodeKey, slotIndex] of this.slotMap) {
      const entry = result.writtenByNodeKey.get(nodeKey);
      if (entry) {
        this.slotIdMap.set(nodeKey, entry.slotId);
        this.slotIdToPoolIndex.set(entry.slotId, slotIndex);
      }
    }

    for (const [slot, ranges] of result.dirtyRangesBySlot) {
      for (const [s, e] of ranges) {
        this.uploadTracker.markInstanceFieldDirty(slot, s, e - s);
      }
    }

    return {
      ...result,
      slotMap: this.slotMap,
      getPoolSlotForKey: (k) => this.getPoolSlotForKey(k),
      clipInterner: this.clipInterner,
      poolByteLength: this.capacitySlots * this.slotSpan,
    };
  }

  _resolveCallOptions(opts = {}) {
    const safeOpts = normalizeCallOptions(opts, 'createKernelSoaRenderBridge');
    const columnsRaw = readCallOption(safeOpts, 'columns', undefined);
    const columns = columnsRaw !== undefined ? columnsRaw : (this._lastColumns !== undefined ? this._lastColumns : this.columns);
    const programFamily = readCallOption(safeOpts, 'programFamily', undefined);
    const defaultRaw = readCallOption(safeOpts, 'defaultProgramFamily', undefined);
    const defaultProgramFamily = defaultRaw !== undefined
      ? defaultRaw
      : (programFamily !== undefined ? this.defaultProgramFamily : (this._lastProgramFamily !== undefined ? this._lastProgramFamily : this.defaultProgramFamily));
    const poolWriteFamily = programFamily !== undefined ? programFamily : defaultProgramFamily;
    this._lastColumns = columns;
    this._lastProgramFamily = poolWriteFamily;
    return { columns, programFamily, defaultProgramFamily };
  }

  update(boxesSoA, mapping = undefined, updateOptions = {}) {
    const opts = normalizeCallOptions(updateOptions, 'update');
    const resolved = this._resolveCallOptions(opts);
    const mapUnmappedRaw = readCallOption(opts, 'mapUnmapped', undefined);
    const mapUnmapped = mapUnmappedRaw !== undefined ? Boolean(mapUnmappedRaw) : this.mapUnmapped;
    const preparedSoa = this._prepareSoaSourceForFrame(boxesSoA);
    this._lastSoaSource = preparedSoa;
    this._sourceRevision += 1;
    const effectiveMapping = mapping !== undefined ? mapping : this.defaultMapping;
    if (mapping !== undefined) this.defaultMapping = mapping;

    if (this.mode === 'scene-builder') {
      const committed = commitSceneBuilderFromSoa(preparedSoa, effectiveMapping, this.sceneBuilder, {
        columns: resolved.columns,
        mapUnmapped,
        capacitySlots: this.overflowPolicy === 'grow' ? null : this.capacitySlots,
        overflowPolicy: this.overflowPolicy,
        programFamily: resolved.programFamily,
        defaultProgramFamily: resolved.defaultProgramFamily,
        clipInterner: this.clipInterner,
        templateCache: this._sceneTemplateCache,
        sceneState: this._sceneState,
        maxMergeGapBytes: this.maxMergeGapBytes,
        cull: opts.cull === true,
        cullMargin: opts.cullMargin,
        viewport: opts.viewport !== undefined ? opts.viewport : (opts.viewportRect !== undefined ? opts.viewportRect : null),
        gpuByteOffset: this.gpuByteOffset,
        packedBaseByteOffset: this.packedBaseByteOffset,
      });
      this.slotMap = committed.slotMap;
      this.slotIdMap = committed.slotIdByNodeKey;
      this._allocatedSlotHighWater = committed.allocatedSlotHighWater;
      this._poolSlotSpanCount = committed.poolSlotSpanCount;
      const wrapped = {
        ...committed,
        clipInterner: this.clipInterner,
        getPoolSlotForKey: (k) => this.getPoolSlotForKey(k),
      };
      wrapped.frame = wrapped;
      this._lastWrite = wrapped;
      this._lastPlanResult = wrapped;
      this._lastPlanSourceRevision = this._sourceRevision;
      return wrapped;
    }

    const written = this._updatePoolMode(preparedSoa, effectiveMapping, {
      ...opts,
      programFamily: resolved.programFamily,
      defaultProgramFamily: resolved.defaultProgramFamily,
      columns: resolved.columns,
    });
    this._allocatedSlotHighWater = Math.max(this._allocatedSlotHighWater, this.capacitySlots);
    this._poolSlotSpanCount = this.capacitySlots;
    this._lastWrite = written;
    return written;
  }

  write(boxesSoA, mapping = undefined, options = {}) {
    return this.update(boxesSoA, mapping, options);
  }

  markAllDirty() {
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      this.sceneBuilder.uploadTracker.clear();
      this.sceneBuilder.markAllInitialUploads();
      return this;
    }
    this.uploadTracker.clear();
    for (let slot = 0; slot < this.capacitySlots; slot += 1) {
      this.uploadTracker.markInstanceFieldDirty(slot, 0, VEC_STRIDE);
    }
    return this;
  }

  commitFrame(viewportOrOptions = undefined, maybeOptions = {}) {
    let opts = {};
    if (viewportOrOptions !== undefined && viewportOrOptions !== null) {
      if (Array.isArray(viewportOrOptions) || ArrayBuffer.isView(viewportOrOptions)
        || (typeof viewportOrOptions === 'object'
          && viewportOrOptions.width !== undefined && viewportOrOptions.height !== undefined && viewportOrOptions.viewport === undefined)) {
        opts.viewport = viewportOrOptions;
      } else if (typeof viewportOrOptions === 'object' && !Array.isArray(viewportOrOptions)) {
        try {
          opts = { ...viewportOrOptions };
        } catch (err) {
          const msg = err && err.message ? String(err.message) : 'unreadable options';
          throw new TypeError(`commitFrame: options could not be read: ${msg}`);
        }
      } else {
        throw new TypeError('commitFrame: viewportOrOptions must be an object, array, or typed array');
      }
    }
    if (maybeOptions !== undefined && maybeOptions !== null) {
      if (typeof maybeOptions !== 'object' || Array.isArray(maybeOptions)) {
        throw new TypeError('commitFrame: options must be an object');
      }
      try {
        opts = { ...opts, ...maybeOptions };
      } catch (err) {
        const msg = err && err.message ? String(err.message) : 'unreadable options';
        throw new TypeError(`commitFrame: options could not be read: ${msg}`);
      }
    }
    this._frameSerial += 1;

    const resolved = this._resolveCallOptions(opts);
    const columns = resolved.columns;
    const mappingRaw = readCallOption(opts, 'mapping', undefined);
    const mapping = mappingRaw !== undefined ? mappingRaw : this.defaultMapping;
    const mapUnmappedRaw = readCallOption(opts, 'mapUnmapped', undefined);
    const mapUnmapped = mapUnmappedRaw !== undefined ? Boolean(mapUnmappedRaw) : this.mapUnmapped;

    if (mappingRaw !== undefined) this.defaultMapping = mappingRaw;
    if (opts.boxesSoA !== undefined && opts.boxesSoA !== null) {
      this._lastSoaSource = this._prepareSoaSourceForFrame(opts.boxesSoA);
    } else if (this._lastSoaSource) {
      this._lastSoaSource = this._prepareSoaSourceForFrame(this._lastSoaSource);
    }
    if (this.mode === 'pool' && this._lastSoaSource) {
      const written = this._updatePoolMode(this._lastSoaSource, mapping, {
        ...opts,
        programFamily: resolved.programFamily,
        defaultProgramFamily: resolved.defaultProgramFamily,
        columns,
        mapUnmapped,
      });
      this._lastWrite = written;
      this._sourceRevision += 1;
    } else if (opts.boxesSoA !== undefined && opts.boxesSoA !== null) {
      this._sourceRevision += 1;
    }

    const source = this._lastSoaSource;
    if (!source) {
      throw new TypeError('commitFrame: no boxesSoA available; call update(boxesSoA, ...) first or pass { boxesSoA }');
    }

    const sharedPlanOpts = {
      clipInterner: this.clipInterner,
      columns,
      programFamily: resolved.programFamily,
      defaultProgramFamily: resolved.defaultProgramFamily,
      mapUnmapped,
      capacitySlots: this.overflowPolicy === 'grow' ? null : this.capacitySlots,
      overflowPolicy: this.overflowPolicy,
      slotSpan: opts.slotSpan !== undefined ? opts.slotSpan : this.slotSpan,
      poolByteOffset: this.mode === 'scene-builder' && this.sceneBuilder ? this.sceneBuilder.baseByteOffset : this.poolByteOffset,
      packedBaseByteOffset: this.packedBaseByteOffset,
      gpuByteOffset: this.gpuByteOffset,
      viewport: opts.viewport !== undefined ? opts.viewport : (opts.viewportRect !== undefined ? opts.viewportRect : null),
      cull: opts.cull === true,
      cullMargin: opts.cullMargin,
      slotCache: this.slotCache,
    };

    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      const committed = commitSceneBuilderFromSoa(source, mapping, this.sceneBuilder, {
        ...sharedPlanOpts,
        templateCache: this._sceneTemplateCache,
        sceneState: this._sceneState,
        maxMergeGapBytes: this.maxMergeGapBytes,
      });
      this.slotMap = committed.slotMap;
      this.slotIdMap = committed.slotIdByNodeKey;
      this._allocatedSlotHighWater = committed.allocatedSlotHighWater;
      this._poolSlotSpanCount = committed.poolSlotSpanCount;
      const result = {
        ...committed,
        clipInterner: this.clipInterner,
        getPoolSlotForKey: (k) => this.getPoolSlotForKey(k),
      };
      result.frame = result;
      result.ib.clipInterner = this.clipInterner;
      this._lastPlanResult = result;
      this._lastPlanSourceRevision = this._sourceRevision;
      return result;
    }

    const built = buildDrawPlanFromSoa(source, mapping, sharedPlanOpts);
    built.clipInterner = this.clipInterner;
    built.ib.clipInterner = this.clipInterner;
    built.getPoolSlotForKey = (k) => this.getPoolSlotForKey(k);
    this._lastPlanResult = built;
    this._lastPlanSourceRevision = this._sourceRevision;
    return built;
  }

  buildDrawPlan(boxesSoAOrOptions = undefined, mappingOrOptions = undefined, maybeOptions = undefined) {
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && !Array.isArray(boxesSoAOrOptions) && boxesSoAOrOptions.boxesSoA !== undefined) {
      let mapping;
      try {
        mapping = boxesSoAOrOptions.mapping !== undefined
          ? boxesSoAOrOptions.mapping
          : (mappingOrOptions && typeof mappingOrOptions === 'object' && mappingOrOptions.programFamily === undefined ? mappingOrOptions : this.defaultMapping);
      } catch (err) {
        const msg = err && err.message ? String(err.message) : 'unreadable options';
        throw new TypeError(`buildDrawPlan: options could not be read: ${msg}`);
      }
      let merged;
      try {
        merged = { ...boxesSoAOrOptions, ...(mappingOrOptions && typeof mappingOrOptions === 'object' ? mappingOrOptions : {}), mapping };
      } catch (err) {
        const msg = err && err.message ? String(err.message) : 'unreadable options';
        throw new TypeError(`buildDrawPlan: options could not be read: ${msg}`);
      }
      return this.commitFrame(merged);
    }
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && !Array.isArray(boxesSoAOrOptions) && mappingOrOptions === undefined
      && boxesSoAOrOptions.nodeKeys === undefined && boxesSoAOrOptions.boxCount === undefined
      && boxesSoAOrOptions.raw === undefined && boxesSoAOrOptions.boxRect === undefined
      && boxesSoAOrOptions.x === undefined) {
      return this.commitFrame(boxesSoAOrOptions);
    }
    if (maybeOptions !== undefined && maybeOptions !== null && (typeof maybeOptions !== 'object' || Array.isArray(maybeOptions))) {
      throw new TypeError('buildDrawPlan: options must be an object');
    }
    const extraOpts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    try {
      return this.commitFrame({
        ...extraOpts,
        boxesSoA: boxesSoAOrOptions !== undefined ? boxesSoAOrOptions : undefined,
        mapping: mappingOrOptions !== undefined ? mappingOrOptions : this.defaultMapping,
      });
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) throw err;
      const msg = err && err.message ? String(err.message) : 'options could not be read';
      throw new TypeError(`buildDrawPlan: ${msg}`);
    }
  }

  _buildDrawSubmissions(plan, ib) {
    const submissions = [];
    const drawSubmissions = [];
    const runsByCommandIndex = new Map();
    for (const run of ib.runs || []) runsByCommandIndex.set(run.commandIndex, run);

    for (let ci = 0; ci < plan.commands.length; ci += 1) {
      const cmd = plan.commands[ci];
      if (cmd.kind === 'barrier') {
        submissions.push({
          kind: 'barrier',
          barrierKind: cmd.barrierKind,
          passIslandKind: cmd.passIslandKind,
          passIslandId: cmd.passIslandId,
          targetId: cmd.targetId,
          count: 0,
        });
        continue;
      }
      const run = runsByCommandIndex.get(ci);
      const runStride = run ? run.runStride : resolveInstanceStride(cmd.programFamily || 'vec-a');
      const runByteStart = run ? run.byteStart : 0;
      const gpuByteOffset = this.gpuByteOffset + (runByteStart - this.packedBaseByteOffset);
      const sub = {
        kind: cmd.kind,
        mode: 'TRIANGLE_STRIP',
        primitive: 5,
        firstVertex: 0,
        vertexCount: 4,
        count: cmd.count,
        instanceCount: cmd.count,
        firstInstance: run ? run.firstInstance : 0,
        stride: runStride,
        runStride,
        byteOffset: gpuByteOffset,
        byteStart: gpuByteOffset,
        byteEnd: gpuByteOffset + runStride * cmd.count,
        byteLength: runStride * cmd.count,
        batchKeyWords: cmd.batchKeyWords,
        programFamily: cmd.programFamily,
        blendMode: cmd.blendMode,
        textureSet: cmd.textureSet,
        clipSetId: cmd.clipSetId,
        scissorId: cmd.scissorId,
        passIslandId: cmd.passIslandId,
      };
      submissions.push(sub);
      drawSubmissions.push(sub);
    }
    return { all: submissions, draws: drawSubmissions };
  }

  // Builds drawSubmissions for fixed-slot GPU VBO layout: because fixed-slot slots sit at
  // slotIndexInSpan * slotSpan and drawArraysInstanced can only draw consecutive instances with a
  // constant stride (slotSpan), we segment the visible draw-order slot sequence into contiguous
  // slot runs (splitting whenever consecutive drawn slots are not adjacent slot indices or cross
  // batchKey commands). Executing the returned drawSubmissions with vertexAttribPointer stride
  // = slotSpan and offset = byteOffset draws exactly the visible instances in draw order and
  // never touches hidden slots' bytes.
  _buildFixedSlotSubmissions(plan, ib, planResult) {
    const submissions = [];
    const draws = [];
    const cpuPoolBase = this.mode === 'scene-builder' && this.sceneBuilder
      ? this.sceneBuilder.baseByteOffset
      : this.poolByteOffset;
    const cpuSlotSpan = this.mode === 'scene-builder' && this.sceneBuilder
      ? this.sceneBuilder._poolSpan()
      : this.slotSpan;

    const slotIndexOf = (slotId) => {
      if (this.mode === 'pool') {
        if (planResult && planResult.slotIdToPoolIndex && planResult.slotIdToPoolIndex.has(slotId)) {
          return planResult.slotIdToPoolIndex.get(slotId);
        }
        const p = this.slotIdToPoolIndex.get(slotId);
        if (p !== undefined) return p;
      } else if (planResult && planResult.slotIdToSceneSlot && planResult.slotIdToSceneSlot.has(slotId)) {
        return planResult.slotIdToSceneSlot.get(slotId);
      }
      const tuple = ib.slotRange ? ib.slotRange.get(slotId) : null;
      return tuple ? (tuple[1] - cpuPoolBase) / cpuSlotSpan : -1;
    };

    for (let ci = 0; ci < plan.commands.length; ci += 1) {
      const cmd = plan.commands[ci];
      if (cmd.kind === 'barrier') {
        submissions.push({
          kind: 'barrier',
          barrierKind: cmd.barrierKind,
          passIslandKind: cmd.passIslandKind,
          passIslandId: cmd.passIslandId,
          targetId: cmd.targetId,
          count: 0,
        });
        continue;
      }
      const slotIds = Array.from(cmd.instanceIndices || []);
      let segStart = 0;
      while (segStart < slotIds.length) {
        let segEnd = segStart + 1;
        let prevSlot = slotIndexOf(slotIds[segStart]);
        while (segEnd < slotIds.length) {
          const nextSlot = slotIndexOf(slotIds[segEnd]);
          if (nextSlot !== prevSlot + 1) break;
          prevSlot = nextSlot;
          segEnd += 1;
        }
        const firstSlotIndex = slotIndexOf(slotIds[segStart]);
        const count = segEnd - segStart;
        const byteOffset = this.gpuByteOffset + firstSlotIndex * cpuSlotSpan;
        const sub = {
          kind: cmd.kind,
          model: 'fixed-slot',
          mode: 'TRIANGLE_STRIP',
          primitive: 5,
          firstVertex: 0,
          vertexCount: 4,
          count,
          instanceCount: count,
          firstInstance: firstSlotIndex,
          stride: cpuSlotSpan,
          runStride: cpuSlotSpan,
          slotSpan: cpuSlotSpan,
          byteOffset,
          byteStart: byteOffset,
          byteEnd: byteOffset + cpuSlotSpan * count,
          byteLength: cpuSlotSpan * count,
          batchKeyWords: cmd.batchKeyWords,
          programFamily: cmd.programFamily,
          blendMode: cmd.blendMode,
          textureSet: cmd.textureSet,
          clipSetId: cmd.clipSetId,
          scissorId: cmd.scissorId,
          passIslandId: cmd.passIslandId,
          slotIds: slotIds.slice(segStart, segEnd),
        };
        submissions.push(sub);
        draws.push(sub);
        segStart = segEnd;
      }
    }
    return { all: submissions, draws };
  }

  getDirtyByteRanges(options = {}) {
    const opts = normalizeCallOptions(options, 'getDirtyByteRanges');
    const mergeGapRaw = readCallOption(opts, 'mergeGapBytes', undefined);
    const mergeGap = mergeGapRaw !== undefined ? requireNonNegativeInt(mergeGapRaw, 'options.mergeGapBytes') : this.maxMergeGapBytes;
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      const dirtyBySlot = this.sceneBuilder.uploadTracker.getDirtyRangesBySlot();
      const span = this.sceneBuilder._poolSpan();
      const intervals = [];
      for (const [slotIdx, ranges] of dirtyBySlot) {
        const base = this.sceneBuilder.baseByteOffset + slotIdx * span;
        for (const [s, e] of ranges) intervals.push([base + s, base + e]);
      }
      return {
        dirtyRangesBySlot: dirtyBySlot,
        poolByteRanges: mergeByteRanges(intervals, mergeGap),
        uploadBatches: buildUploadBatches(dirtyBySlot, {
          strideBytes: this.sceneBuilder.slotStride,
          slotSpan: span,
          poolBaseByteOffset: this.sceneBuilder.baseByteOffset,
          maxMergeGapBytes: mergeGap,
        }),
      };
    }
    const dirtyBySlot = this.uploadTracker.getDirtyRangesBySlot();
    const intervals = [];
    for (const [slot, ranges] of dirtyBySlot) {
      const base = this.poolByteOffset + slot * this.slotSpan;
      for (const [s, e] of ranges) intervals.push([base + s, base + e]);
    }
    const merged = mergeByteRanges(intervals, mergeGap);
    const uploadBatches = this.uploadTracker.peekUploads({
      maxMergeGapBytes: mergeGap,
      poolByteLength: this.capacitySlots * this.slotSpan,
    });
    return { dirtyRangesBySlot: dirtyBySlot, poolByteRanges: merged, uploadBatches };
  }

  consumeUploads(options = {}) {
    const opts = normalizeCallOptions(options, 'consumeUploads');
    const maxMergeRaw = readCallOption(opts, 'maxMergeGapBytes', undefined);
    if (maxMergeRaw !== undefined) requireNonNegativeInt(maxMergeRaw, 'options.maxMergeGapBytes');
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      return this.sceneBuilder.consumeUploads(opts);
    }
    return this.uploadTracker.consumeUploads(opts);
  }

  getPoolBytes() {
    if (this.mode === 'scene-builder' && this.sceneBuilder) return this.sceneBuilder.getPoolBytes();
    return this.poolBytes;
  }

  getPoolF32() {
    if (this.mode === 'scene-builder' && this.sceneBuilder) return this.sceneBuilder.poolF32;
    return this.poolF32;
  }

  _buildPackedStreamFromIb(planResult) {
    const ib = planResult.ib || planResult.orderIb;
    const runs = (ib && ib.runs) || [];
    const packedBase = this.packedBaseByteOffset;
    let endByte = 0;
    for (const run of runs) {
      const runEnd = (run.byteStart - packedBase) + run.count * run.runStride;
      if (runEnd > endByte) endByte = runEnd;
    }
    const neededFloats = Math.ceil((endByte + this.slotSpan * 4) / 4);
    if (this.packedF32.length < neededFloats) {
      const nextF32 = new Float32Array(Math.ceil(neededFloats * 1.5));
      nextF32.set(this.packedF32);
      this.packedF32 = nextF32;
      this.packedBytes = new Uint8Array(this.packedF32.buffer, this.packedF32.byteOffset, this.packedF32.byteLength);
      this._gpuPackedMirrorU32 = new Uint32Array(this.packedF32.length);
      this._packedMirrorValid = false;
    }

    const prevUsedEnd = this._prevPackedUsedEnd || 0;
    if (endByte < prevUsedEnd) {
      this.packedBytes.fill(0, endByte, Math.min(this.packedBytes.length, prevUsedEnd));
    }

    const isSceneBuilder = this.mode === 'scene-builder' && this.sceneBuilder;
    const slotPoolBytes = isSceneBuilder ? this.sceneBuilder.poolBytes : this.poolBytes;
    const cpuSlotSpan = isSceneBuilder ? this.sceneBuilder._poolSpan() : this.slotSpan;
    const orderIndex = ib.orderIndex;
    const planSlotIndex = !isSceneBuilder && planResult && planResult.slotIdToPoolIndex
      ? planResult.slotIdToPoolIndex
      : null;

    for (const run of runs) {
      const runStride = run.runStride;
      for (let j = 0; j < run.count; j += 1) {
        const packIndex = run.firstInstance + j;
        const slotId = orderIndex[packIndex];
        const dstRelByte = (run.byteStart - packedBase) + j * runStride;

        let srcByteOffset;
        if (isSceneBuilder) {
          const sceneSlot = planResult.slotIdToSceneSlot
            ? planResult.slotIdToSceneSlot.get(slotId)
            : this._sceneSlotForSlotId(planResult, slotId);
          srcByteOffset = sceneSlot !== undefined ? sceneSlot * cpuSlotSpan : -1;
        } else {
          const poolIndex = planSlotIndex && planSlotIndex.has(slotId)
            ? planSlotIndex.get(slotId)
            : this.slotIdToPoolIndex.get(slotId);
          srcByteOffset = poolIndex !== undefined
            ? poolIndex * cpuSlotSpan
            : (ib.slotRange && ib.slotRange.get(slotId) ? ib.slotRange.get(slotId)[1] - this.poolByteOffset : slotId * cpuSlotSpan);
        }

        if (srcByteOffset < 0 || srcByteOffset + runStride > slotPoolBytes.byteLength) {
          throw new RangeError(`packed sync: cannot locate CPU pool bytes for slotId ${slotId} (run ${run.commandIndex}, stride ${runStride}, srcByteOffset ${srcByteOffset})`);
        }
        this.packedBytes.set(slotPoolBytes.subarray(srcByteOffset, srcByteOffset + runStride), dstRelByte);
      }
    }

    this._prevPackedUsedEnd = endByte;
    return {
      packedBytes: this.packedBytes,
      packedByteLength: endByte,
      packedCount: ib.count !== undefined ? ib.count : 0,
    };
  }

  _sceneSlotForSlotId(planResult, slotId) {
    if (planResult.slotIdByNodeKey) {
      for (const [nodeKey, sid] of planResult.slotIdByNodeKey) {
        if (sid === slotId && planResult.slotMap && planResult.slotMap.has(nodeKey)) {
          return planResult.slotMap.get(nodeKey);
        }
      }
    }
    return 0;
  }

  _diffPackedAgainstMirror(packedByteLength, mergeGapBytes) {
    const curU32 = new Uint32Array(this.packedBytes.buffer, this.packedBytes.byteOffset, Math.floor(this.packedBytes.byteLength / 4));
    if (this._gpuPackedMirrorU32.length < curU32.length) {
      this._gpuPackedMirrorU32 = new Uint32Array(curU32.length);
      this._packedMirrorValid = false;
    }
    const effectiveMirror = this._gpuPackedMirrorU32;
    if (!this._packedMirrorValid) {
      const allBytes = packedByteLength > 0 ? [[this.gpuByteOffset, this.gpuByteOffset + packedByteLength]] : [];
      effectiveMirror.set(curU32.subarray(0, Math.floor(packedByteLength / 4)), 0);
      this._packedMirrorValid = true;
      return allBytes;
    }

    const fullWords = Math.floor(packedByteLength / 4);
    const ranges = [];
    let runStartWord = -1;
    for (let w = 0; w <= fullWords; w += 1) {
      const differs = w < fullWords && curU32[w] !== effectiveMirror[w];
      if (differs && runStartWord === -1) {
        runStartWord = w;
      } else if (!differs && runStartWord !== -1) {
        ranges.push([this.gpuByteOffset + runStartWord * 4, this.gpuByteOffset + w * 4]);
        runStartWord = -1;
      }
    }
    const merged = mergeByteRanges(ranges, mergeGapBytes);
    for (const [gs, ge] of merged) {
      const relS = gs - this.gpuByteOffset;
      const relE = ge - this.gpuByteOffset;
      effectiveMirror.set(curU32.subarray(relS / 4, relE / 4), relS / 4);
    }
    return merged;
  }

  syncGpu(syncOptions = {}) {
    const syncOpts = normalizeCallOptions(syncOptions, 'syncGpu');
    if (!this.uploader) {
      throw new Error('syncGpu: no gpu-uploader attached; pass { gl } to createKernelSoaRenderBridge or call attachGpu');
    }
    const modelRaw = readCallOption(syncOpts, 'model', undefined);
    const model = modelRaw !== undefined && modelRaw !== null ? modelRaw : (this.defaultModel || 'packed');
    if (model !== 'packed' && model !== 'fixed-slot') {
      throw new RangeError(`syncGpu: model must be 'packed' or 'fixed-slot', got ${describeValue(model)}`);
    }
    const mergeGapRaw = readCallOption(syncOpts, 'mergeGapBytes', undefined);
    if (mergeGapRaw !== undefined) requireNonNegativeInt(mergeGapRaw, 'syncOptions.mergeGapBytes');

    // Fail-safe: switching the GPU layout model ('packed' vs 'fixed-slot') on the same VBO
    // invalidates BOTH CPU byte mirrors, and so does replacing the uploader or its VBO object.
    const currentUploader = this.uploader;
    const currentBuffer = this.uploader ? this.uploader.buffer : null;
    if (model !== this._lastGpuModel
      || currentUploader !== this._lastGpuUploader
      || currentBuffer !== this._lastGpuBuffer) {
      this._invalidateGpuMirrors();
    }
    this._lastGpuModel = model;
    this._lastGpuUploader = currentUploader;

    if (syncOpts.boxesSoA) {
      this.update(syncOpts.boxesSoA, syncOpts.mapping !== undefined ? syncOpts.mapping : this.defaultMapping, syncOpts);
    }
    let planResult = syncOpts.planResult || syncOpts.drawPlanResult || null;
    if (!planResult) {
      const columnsNow = syncOpts.columns !== undefined ? syncOpts.columns : (this._lastColumns !== undefined ? this._lastColumns : this.columns);
      const planIsFresh = this._lastPlanResult
        && this._lastPlanSourceRevision === this._sourceRevision
        && syncOpts.boxesSoA === undefined
        && syncOpts.mapping === undefined
        && columnsNow === this._lastColumns
        && syncOpts.viewport === undefined
        && syncOpts.viewportRect === undefined
        && syncOpts.cull === undefined
        && syncOpts.cullMargin === undefined
        && syncOpts.programFamily === undefined
        && syncOpts.defaultProgramFamily === undefined
        && syncOpts.mapUnmapped === undefined;
      if (!planIsFresh || syncOpts.forcePlanRebuild === true) {
        planResult = this.commitFrame({
          boxesSoA: syncOpts.boxesSoA !== undefined ? syncOpts.boxesSoA : undefined,
          mapping: syncOpts.mapping !== undefined ? syncOpts.mapping : this.defaultMapping,
          programFamily: syncOpts.programFamily,
          defaultProgramFamily: syncOpts.defaultProgramFamily,
          mapUnmapped: syncOpts.mapUnmapped,
          columns: syncOpts.columns !== undefined ? syncOpts.columns : undefined,
          viewport: syncOpts.viewport,
          viewportRect: syncOpts.viewportRect,
          cull: syncOpts.cull,
          cullMargin: syncOpts.cullMargin,
        });
      } else {
        planResult = this._lastPlanResult;
      }
    }

    const plan = planResult.plan || planResult.drawPlan || planResult;
    const ib = planResult.ib || planResult.orderIb;
    const drawSubmissionsObj = model === 'fixed-slot'
      ? this._buildFixedSlotSubmissions(plan, ib, planResult)
      : this._buildDrawSubmissions(plan, ib);
    const drawSubmissions = drawSubmissionsObj.draws;
    const allSubmissions = drawSubmissionsObj.all;

    let instanceUpload;
    let packedInfo = null;
    let dirtySpanBytes = 0;
    const slotDirtyInfo = this.getDirtyByteRanges({ mergeGapBytes: this.maxMergeGapBytes });

    const effectiveMergeGap = syncOpts.mergeGapBytes !== undefined
      ? syncOpts.mergeGapBytes
      : this.uploaderMergeGapBytes;

    if (model === 'packed') {
      packedInfo = this._buildPackedStreamFromIb(planResult);
      const packedChangedRanges = this._diffPackedAgainstMirror(packedInfo.packedByteLength, effectiveMergeGap);
      for (const [s, e] of packedChangedRanges) dirtySpanBytes += e - s;
      const maxEnd = packedChangedRanges.reduce((m, [, e]) => Math.max(m, e), this.gpuByteOffset + packedInfo.packedByteLength);
      this._ensureUploaderCapacityForBytes(maxEnd);
      instanceUpload = uploadPoolRangesWithBufferUploader(
        this.uploader,
        packedInfo.packedBytes,
        packedChangedRanges,
        { poolByteOffset: this.gpuByteOffset, gpuByteOffset: this.gpuByteOffset, mergeGapBytes: 0 },
      );
    } else {
      const poolBytes = this.getPoolBytes();
      const cpuPoolBase = this.mode === 'scene-builder' && this.sceneBuilder
        ? this.sceneBuilder.baseByteOffset
        : this.poolByteOffset;
      const poolByteCount = poolBytes.byteLength;
      if (this._fixedMirror.length * 4 < poolByteCount) {
        this._fixedMirror = new Uint32Array(Math.ceil(poolByteCount / 4));
        this._fixedMirrorValid = false;
      }
      const maxEnd = this.gpuByteOffset + poolByteCount;
      this._ensureUploaderCapacityForBytes(maxEnd);

      const curU32 = new Uint32Array(poolBytes.buffer, poolBytes.byteOffset, Math.floor(poolByteCount / 4));
      let rangesRel;
      if (!this._fixedMirrorValid) {
        rangesRel = poolByteCount > 0 ? [[0, poolByteCount]] : [];
        this._fixedMirror.set(curU32);
        this._fixedMirrorValid = true;
      } else {
        const words = Math.floor(poolByteCount / 4);
        const raw = [];
        let openWord = -1;
        for (let w = 0; w <= words; w += 1) {
          const differs = w < words && curU32[w] !== this._fixedMirror[w];
          if (differs && openWord === -1) openWord = w;
          else if (!differs && openWord !== -1) {
            raw.push([openWord * 4, w * 4]);
            openWord = -1;
          }
        }
        rangesRel = mergeByteRanges(raw, effectiveMergeGap);
        for (const [rs, re] of rangesRel) {
          this._fixedMirror.set(curU32.subarray(rs / 4, re / 4), rs / 4);
        }
      }
      const absoluteRanges = rangesRel.map(([s, e]) => [cpuPoolBase + s, cpuPoolBase + e]);
      for (const [s, e] of absoluteRanges) dirtySpanBytes += e - s;
      instanceUpload = uploadPoolRangesWithBufferUploader(this.uploader, poolBytes, absoluteRanges, {
        poolByteOffset: cpuPoolBase,
        gpuByteOffset: this.gpuByteOffset,
        mergeGapBytes: 0,
      });
      if (this.mode === 'scene-builder') this.sceneBuilder.consumeUploads();
    }

    if (this.mode === 'pool') {
      this.uploadTracker.clear();
    } else if (model === 'packed' && this.mode === 'scene-builder') {
      this.sceneBuilder.consumeUploads();
    }

    // Record current VBO reference after any capacity grow/re-init performed during upload.
    this._lastGpuBuffer = this.uploader.buffer || null;
    if (this._lastGpuUploader !== this.uploader) {
      this._lastGpuUploader = this.uploader;
      this._invalidateGpuMirrors();
    }

    this._lastOrderIndex = planResult.orderIndex ? new Uint32Array(planResult.orderIndex) : this._lastOrderIndex;

    let unionSlotDirtyBytes = 0;
    for (const ranges of slotDirtyInfo.dirtyRangesBySlot.values()) {
      for (const [s, e] of ranges) unionSlotDirtyBytes += e - s;
    }

    const poolByteLength = model === 'packed'
      ? (packedInfo ? packedInfo.packedByteLength : 0)
      : this.getPoolBytes().byteLength;

    const logicalDrawCalls = plan.stats ? plan.stats.drawCalls : (planResult.drawCalls || drawSubmissions.length);
    const stats = {
      model,
      drawCalls: model === 'fixed-slot' ? drawSubmissions.length : logicalDrawCalls,
      logicalDrawCalls,
      instanceCount: plan.stats ? plan.stats.instanceCount : (planResult.instanceCount || 0),
      culledCount: plan.stats ? (plan.stats.culledCount || 0) : 0,
      drawSubmissions,
      submissions: allSubmissions,
      runs: ib.runs || [],
      orderIndex: planResult.orderIndex,
      clipInterner: this.clipInterner,
      dirtyBytes: dirtySpanBytes,
      packedDirtyBytes: dirtySpanBytes,
      slotPoolDirtyBytes: unionSlotDirtyBytes,
      bridgeDirtyBytes: dirtySpanBytes,
      slotDirtyBytes: unionSlotDirtyBytes,
      uploadBytes: instanceUpload.bytesUploaded,
      uploadSpanBytes: instanceUpload.bytesUploaded,
      bufferSubDataCalls: instanceUpload.calls,
      instanceBufferSubDataCalls: instanceUpload.calls,
      instanceBufferSubDataBytes: instanceUpload.bytesUploaded,
      orderBufferSubDataCalls: 0,
      orderBufferSubDataBytes: 0,
      totalBufferSubDataCalls: instanceUpload.calls,
      totalBufferSubDataBytes: instanceUpload.bytesUploaded,
      fullUploads: instanceUpload.fullUploads || 0,
      poolByteLength,
      packedByteLength: packedInfo ? packedInfo.packedByteLength : 0,
      packedByteOffset: this.gpuByteOffset,
      poolReductionRatio: poolByteLength > 0 ? 1 - instanceUpload.bytesUploaded / poolByteLength : 0,
      ranges: instanceUpload.ranges,
      dirtyRangesBySlot: slotDirtyInfo.dirtyRangesBySlot,
      uploadBatches: slotDirtyInfo.uploadBatches,
      overflowCount: planResult.overflowCount !== undefined ? planResult.overflowCount : 0,
      overflowKeys: Array.isArray(planResult.overflowKeys) ? planResult.overflowKeys : [],
      allocatedSlotHighWater: this._allocatedSlotHighWater,
      poolSlotSpanCount: this._poolSlotSpanCount,
      slotMap: this.slotMap,
      getPoolSlotForKey: (k) => this.getPoolSlotForKey(k),
      plan,
      planResult,
    };
    this._lastUploadStats = stats;
    return stats;
  }

  flushUploads(syncOptions = {}) {
    return this.syncGpu(syncOptions);
  }

  uploadDirty(syncOptions = {}) {
    return this.syncGpu(syncOptions);
  }

  get lastUploadStats() {
    return this._lastUploadStats;
  }

  get lastWrite() {
    return this._lastWrite;
  }

  get lastDrawPlan() {
    return this._lastPlanResult;
  }

  diffOrder(prev, next) {
    return diffOrderIndex(prev, next);
  }

  resetSlotCache() {
    this.slotCache.clear();
  }
}

export function createKernelSoaRenderBridge(options = {}) {
  return new KernelSoaRenderBridge(options);
}

export function buildPackedSubmissionsForPlan(plan, dirtyRangesBySlot, opts = {}) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !Array.isArray(plan.commands)) {
    throw new TypeError('buildPackedSubmissionsForPlan: plan must have a commands array');
  }
  if (dirtyRangesBySlot === undefined || dirtyRangesBySlot === null
    || (typeof dirtyRangesBySlot !== 'object' && typeof dirtyRangesBySlot !== 'function')) {
    throw new TypeError('buildPackedSubmissionsForPlan: dirtyRangesBySlot must be a Map or object');
  }
  const safeOpts = normalizeCallOptions(opts, 'buildPackedSubmissionsForPlan');
  let options;
  try {
    options = { ...safeOpts };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : 'unreadable options';
    throw new TypeError(`buildPackedSubmissionsForPlan: options could not be read: ${msg}`);
  }
  const ibOpts = { ...options };
  if (ibOpts.baseByteOffset === undefined && options.poolByteOffset !== undefined) {
    ibOpts.baseByteOffset = options.poolByteOffset;
  }
  const ib = buildOrderIb(plan, ibOpts);
  return buildPackedUploadsFromSoa({ ib }, dirtyRangesBySlot, options);
}
