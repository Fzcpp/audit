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

function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
  }
  return value;
}

function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${String(value)}`);
  }
  return value;
}

export function uploadPoolRangesWithBufferUploader(bufferUploader, poolBytes, ranges, options = {}) {
  if (!bufferUploader || typeof bufferUploader.writeBytes !== 'function' || typeof bufferUploader.flushUploads !== 'function') {
    throw new TypeError('uploadPoolRangesWithBufferUploader: expected a createInstanceBufferUploader instance');
  }
  const cpuPoolByteOffset = options.poolByteOffset !== undefined
    ? requireNonNegativeInt(options.poolByteOffset, 'options.poolByteOffset')
    : 0;
  const gpuByteOffset = options.gpuByteOffset !== undefined
    ? requireNonNegativeInt(options.gpuByteOffset, 'options.gpuByteOffset')
    : cpuPoolByteOffset;

  const mergedInput = mergeByteRanges(
    (ranges || []).map((entry) => {
      const start = Array.isArray(entry) ? entry[0] : entry.byteOffset;
      const end = Array.isArray(entry) ? entry[1] : (entry.byteEnd !== undefined ? entry.byteEnd : entry.byteOffset + entry.byteLength);
      return [start, end];
    }),
    options.mergeGapBytes || 0,
  );

  const uploaded = [];
  for (const [start, end] of mergedInput) {
    if (end <= start) continue;
    const relStart = start - cpuPoolByteOffset;
    const relEnd = end - cpuPoolByteOffset;
    if (relStart < 0 || relEnd > poolBytes.byteLength) {
      throw new RangeError(`uploadPoolRangesWithBufferUploader: range [${start}, ${end}) (relative [${relStart}, ${relEnd})) outside poolBytes (${poolBytes.byteLength})`);
    }
    const length = relEnd - relStart;
    const dstOffset = gpuByteOffset + relStart;
    bufferUploader.writeBytes(dstOffset, poolBytes.subarray(relStart, relEnd), length);
    uploaded.push([dstOffset, dstOffset + length]);
  }
  const flushed = bufferUploader.flushUploads();
  return { ...flushed, ranges: uploaded };
}

export class KernelSoaRenderBridge {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createKernelSoaRenderBridge: options must be an object');
    }
    this.options = options;
    this.mode = options.mode || 'pool';
    if (this.mode !== 'pool' && this.mode !== 'scene-builder') {
      throw new RangeError(`createKernelSoaRenderBridge: mode must be 'pool' or 'scene-builder', got ${String(this.mode)}`);
    }

    this.defaultProgramFamily = options.defaultProgramFamily !== undefined
      ? options.defaultProgramFamily
      : (options.programFamily !== undefined ? options.programFamily : 'vec-a');
    this.programFamily = this.defaultProgramFamily;
    this.columns = options.columns;

    // One persistent clip interner per bridge session (or shared if caller supplies one).
    this.clipInterner = options.clipInterner || createNumericClipInterner();

    this.slotSpan = options.slotSpan !== undefined ? requirePositiveInt(options.slotSpan, 'options.slotSpan') : DEFAULT_SLOT_SPAN;
    if (this.slotSpan % 4 !== 0) {
      throw new RangeError(`options.slotSpan must be 4-byte aligned, got ${this.slotSpan}`);
    }

    this.poolByteOffset = options.poolByteOffset !== undefined
      ? requireNonNegativeInt(options.poolByteOffset, 'options.poolByteOffset')
      : 0;
    this.gpuByteOffset = options.gpuByteOffset !== undefined
      ? requireNonNegativeInt(options.gpuByteOffset, 'options.gpuByteOffset')
      : this.poolByteOffset;
    this.packedBaseByteOffset = options.packedBaseByteOffset !== undefined
      ? requireNonNegativeInt(options.packedBaseByteOffset, 'options.packedBaseByteOffset')
      : 0;
    this.defaultModel = options.model || 'packed';

    this.capacitySlots = options.capacitySlots !== undefined
      ? requirePositiveInt(options.capacitySlots, 'options.capacitySlots')
      : (options.poolSlotCapacity !== undefined
        ? requirePositiveInt(options.poolSlotCapacity, 'options.poolSlotCapacity')
        : (options.capacity !== undefined ? requirePositiveInt(options.capacity, 'options.capacity') : 64));
    this.overflowPolicy = options.overflowPolicy || 'count';
    if (this.overflowPolicy !== 'count' && this.overflowPolicy !== 'grow') {
      throw new RangeError(`overflowPolicy must be 'count' or 'grow', got ${String(this.overflowPolicy)}`);
    }
    this.maxMergeGapBytes = options.maxMergeGapBytes !== undefined
      ? requireNonNegativeInt(options.maxMergeGapBytes, 'options.maxMergeGapBytes')
      : (options.mergeGapBytes !== undefined ? requireNonNegativeInt(options.mergeGapBytes, 'options.mergeGapBytes') : 0);
    this.uploaderMergeGapBytes = options.uploaderMergeGapBytes !== undefined
      ? requireNonNegativeInt(options.uploaderMergeGapBytes, 'options.uploaderMergeGapBytes')
      : this.maxMergeGapBytes;

    this.mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : undefined;
    this.defaultMapping = options.mapping || null;
    this.slotCache = options.slotCache instanceof Map ? options.slotCache : new Map();
    this.slotMap = new Map();
    this.slotIdMap = new Map();
    this.slotIdToPoolIndex = new Map();

    const sceneBuilderOpts = options.sceneBuilderOptions && typeof options.sceneBuilderOptions === 'object'
      ? options.sceneBuilderOptions
      : {};
    this.sceneBuilder = options.sceneBuilder && typeof options.sceneBuilder.commitFrame === 'function'
      ? options.sceneBuilder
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
      if (options.gpuByteOffset === undefined && options.poolByteOffset !== undefined) {
        this.gpuByteOffset = options.poolByteOffset;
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

    this.gl = options.gl || null;
    this.uploader = options.uploader || null;
    if (!this.uploader && this.gl) {
      this.uploader = createInstanceBufferUploader(this.gl, {
        capacityInstances: Math.max(64, this.capacitySlots * 2),
        strideBytes: this.slotSpan,
        mergeGapBytes: this.uploaderMergeGapBytes,
        alignBytes: options.alignBytes !== undefined ? options.alignBytes : 4,
        growthFactor: options.growthFactor !== undefined ? options.growthFactor : 2,
        ...(options.uploaderOptions || {}),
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
  }

  get hasGpuUploader() {
    return Boolean(this.uploader);
  }

  getPoolSlotForKey(key) {
    return this.slotMap.has(key) ? this.slotMap.get(key) : null;
  }

  getSlotIdForKey(key) {
    return this.slotIdMap.has(key) ? this.slotIdMap.get(key) : null;
  }

  attachGpu(glOrUploader, uploaderOptions = {}) {
    if (glOrUploader && typeof glOrUploader.flushUploads === 'function' && typeof glOrUploader.writeBytes === 'function') {
      this.uploader = glOrUploader;
      this.gl = glOrUploader.gl || this.gl;
      this._invalidateGpuMirrors();
      return this.uploader;
    }
    if (!glOrUploader || typeof glOrUploader !== 'object') {
      throw new TypeError('attachGpu: expected a WebGL2 context or createInstanceBufferUploader instance');
    }
    this.gl = glOrUploader;
    this.uploader = createInstanceBufferUploader(this.gl, {
      capacityInstances: Math.max(64, this.capacitySlots * 2),
      strideBytes: this.slotSpan,
      mergeGapBytes: this.uploaderMergeGapBytes,
      alignBytes: uploaderOptions.alignBytes !== undefined ? uploaderOptions.alignBytes : 4,
      ...(uploaderOptions || {}),
    });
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
    const columns = opts.columns !== undefined ? opts.columns : (this._lastColumns !== undefined ? this._lastColumns : this.columns);
    const programFamily = opts.programFamily !== undefined ? opts.programFamily : undefined;
    const defaultProgramFamily = opts.defaultProgramFamily !== undefined
      ? opts.defaultProgramFamily
      : (opts.programFamily !== undefined ? this.defaultProgramFamily : (this._lastProgramFamily !== undefined ? this._lastProgramFamily : this.defaultProgramFamily));
    const poolWriteFamily = programFamily !== undefined ? programFamily : defaultProgramFamily;
    this._lastColumns = columns;
    this._lastProgramFamily = poolWriteFamily;
    return { columns, programFamily, defaultProgramFamily };
  }

  update(boxesSoA, mapping = undefined, updateOptions = {}) {
    this._lastSoaSource = boxesSoA;
    this._sourceRevision += 1;
    const effectiveMapping = mapping !== undefined ? mapping : this.defaultMapping;
    if (mapping !== undefined) this.defaultMapping = mapping;
    const opts = updateOptions || {};
    const resolved = this._resolveCallOptions(opts);
    const mapUnmapped = opts.mapUnmapped !== undefined ? Boolean(opts.mapUnmapped) : this.mapUnmapped;

    if (this.mode === 'scene-builder') {
      const committed = commitSceneBuilderFromSoa(boxesSoA, effectiveMapping, this.sceneBuilder, {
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

    const written = this._updatePoolMode(boxesSoA, effectiveMapping, {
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
        || (viewportOrOptions.width !== undefined && viewportOrOptions.height !== undefined && viewportOrOptions.viewport === undefined)) {
        opts.viewport = viewportOrOptions;
      } else {
        opts = { ...viewportOrOptions };
      }
    }
    if (maybeOptions && typeof maybeOptions === 'object') opts = { ...opts, ...maybeOptions };
    this._frameSerial += 1;

    const resolved = this._resolveCallOptions(opts);
    const columns = resolved.columns;
    const mapping = opts.mapping !== undefined ? opts.mapping : this.defaultMapping;
    const mapUnmapped = opts.mapUnmapped !== undefined ? Boolean(opts.mapUnmapped) : this.mapUnmapped;

    if (opts.mapping !== undefined) this.defaultMapping = opts.mapping;
    if (opts.boxesSoA !== undefined && opts.boxesSoA !== null) this._lastSoaSource = opts.boxesSoA;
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
      throw new Error('commitFrame: no boxesSoA available; call update(boxesSoA, ...) first or pass { boxesSoA }');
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
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && boxesSoAOrOptions.boxesSoA !== undefined) {
      const mapping = boxesSoAOrOptions.mapping !== undefined
        ? boxesSoAOrOptions.mapping
        : (mappingOrOptions && typeof mappingOrOptions === 'object' && mappingOrOptions.programFamily === undefined ? mappingOrOptions : this.defaultMapping);
      return this.commitFrame({ ...boxesSoAOrOptions, ...(mappingOrOptions && typeof mappingOrOptions === 'object' ? mappingOrOptions : {}), mapping });
    }
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && mappingOrOptions === undefined
      && boxesSoAOrOptions.nodeKeys === undefined && boxesSoAOrOptions.boxCount === undefined
      && boxesSoAOrOptions.raw === undefined && boxesSoAOrOptions.boxRect === undefined
      && boxesSoAOrOptions.x === undefined) {
      return this.commitFrame(boxesSoAOrOptions);
    }
    const extraOpts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    return this.commitFrame({
      ...extraOpts,
      boxesSoA: boxesSoAOrOptions !== undefined ? boxesSoAOrOptions : undefined,
      mapping: mappingOrOptions !== undefined ? mappingOrOptions : this.defaultMapping,
    });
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
    const mergeGap = options.mergeGapBytes !== undefined ? options.mergeGapBytes : this.maxMergeGapBytes;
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
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      return this.sceneBuilder.consumeUploads(options);
    }
    return this.uploadTracker.consumeUploads(options);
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
    if (!this.uploader) {
      throw new Error('syncGpu: no gpu-uploader attached; pass { gl } to createKernelSoaRenderBridge or call attachGpu');
    }
    const model = syncOptions.model || this.defaultModel || 'packed';
    if (model !== 'packed' && model !== 'fixed-slot') {
      throw new RangeError(`syncGpu: model must be 'packed' or 'fixed-slot', got ${String(model)}`);
    }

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

    if (syncOptions.boxesSoA) {
      this.update(syncOptions.boxesSoA, syncOptions.mapping !== undefined ? syncOptions.mapping : this.defaultMapping, syncOptions);
    }
    let planResult = syncOptions.planResult || syncOptions.drawPlanResult || null;
    if (!planResult) {
      const columnsNow = syncOptions.columns !== undefined ? syncOptions.columns : (this._lastColumns !== undefined ? this._lastColumns : this.columns);
      const planIsFresh = this._lastPlanResult
        && this._lastPlanSourceRevision === this._sourceRevision
        && syncOptions.boxesSoA === undefined
        && syncOptions.mapping === undefined
        && columnsNow === this._lastColumns
        && syncOptions.viewport === undefined
        && syncOptions.viewportRect === undefined
        && syncOptions.cull === undefined
        && syncOptions.cullMargin === undefined
        && syncOptions.programFamily === undefined
        && syncOptions.defaultProgramFamily === undefined
        && syncOptions.mapUnmapped === undefined;
      if (!planIsFresh || syncOptions.forcePlanRebuild === true) {
        planResult = this.commitFrame({
          boxesSoA: syncOptions.boxesSoA !== undefined ? syncOptions.boxesSoA : undefined,
          mapping: syncOptions.mapping !== undefined ? syncOptions.mapping : this.defaultMapping,
          programFamily: syncOptions.programFamily,
          defaultProgramFamily: syncOptions.defaultProgramFamily,
          mapUnmapped: syncOptions.mapUnmapped,
          columns: syncOptions.columns !== undefined ? syncOptions.columns : undefined,
          viewport: syncOptions.viewport,
          viewportRect: syncOptions.viewportRect,
          cull: syncOptions.cull,
          cullMargin: syncOptions.cullMargin,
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

    const effectiveMergeGap = syncOptions.mergeGapBytes !== undefined
      ? syncOptions.mergeGapBytes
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
  const options = { ...(opts || {}) };
  const ibOpts = { ...options };
  if (ibOpts.baseByteOffset === undefined && options.poolByteOffset !== undefined) {
    ibOpts.baseByteOffset = options.poolByteOffset;
  }
  const ib = buildOrderIb(plan, ibOpts);
  return buildPackedUploadsFromSoa({ ib }, dirtyRangesBySlot, options);
}
