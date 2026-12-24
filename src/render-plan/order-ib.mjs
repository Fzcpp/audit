// Order index buffer, fixed-slot pool layout, packed GPU instance layout, and dirty submissions.
// Pure JS; imports only the pure slots.mjs range merger. No Node built-ins.
//
// Two coordinate spaces are kept strictly separate:
//  - Fixed slot pool: one uniform slot span per slot index (default 256 bytes >= vec 208 / tex 128),
//    addressed as slotByteOffsetInPool = poolBase + slotIndex * slotSpan; slot ids never shift
//    when other slots are culled and different strides cannot overlap or inflate the pool.
//  - Packed GPU instance buffer (WebGL2 has no baseInstance): instances packed in
//    draw order, each run addressed as byteStart + (packIndex - firstInstance) * runStride.

import { mergeDirtyRanges } from '../ir/slots.mjs';
import { normalizeProgramKind } from './batch-key.mjs';

export const VEC_STRIDE = 208;
export const TEX_STRIDE = 128;
export const STRIDE_ALIGNMENT = 4;
export const MAX_INSTANCE_STRIDE = 4096;
export const MAX_INSTANCE_BUFFER_BYTES = 256 * 1024 * 1024;

// Uniform per-slot span (256B >= VecInstance 208B and TexInstance 128B). A slot block is
// [slotIndex * slotSpan, slotIndex * slotSpan + slotSpan), so any stride <= slotSpan fits
// without cross-stride collisions and culling slots never moves other slots' bytes.
export const DEFAULT_SLOT_SPAN = 256;

export function resolveSlotSpan(maxStride, opts = {}) {
  const span = opts.slotSpan !== undefined ? opts.slotSpan : Math.max(DEFAULT_SLOT_SPAN, maxStride);
  if (!Number.isInteger(span) || span < STRIDE_ALIGNMENT || span % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`slotSpan: expected integer >= ${STRIDE_ALIGNMENT} and ${STRIDE_ALIGNMENT}-byte aligned, got ${String(span)}`);
  }
  if (span < maxStride) throw new RangeError(`slotSpan: ${span} is smaller than stride ${maxStride}`);
  return span;
}

const DRAW_KINDS = new Set(['instanced', 'single', 'canvas', 'live']);

function requireU32(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${String(value)}`);
  }
  return value;
}

function isArrayLikeSequence(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.length === 'number'
    && (Array.isArray(value) || ArrayBuffer.isView(value));
}

export function validateStride(stride, opts = {}) {
  const maxStride = opts.maxStride !== undefined ? opts.maxStride : MAX_INSTANCE_STRIDE;
  if (typeof stride !== 'number' || !Number.isInteger(stride) || stride < STRIDE_ALIGNMENT) {
    throw new RangeError(`stride: expected integer >= ${STRIDE_ALIGNMENT}, got ${String(stride)}`);
  }
  if (stride % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`stride: ${stride} is not ${STRIDE_ALIGNMENT}-byte aligned`);
  }
  if (!Number.isInteger(maxStride) || maxStride < STRIDE_ALIGNMENT) {
    throw new RangeError(`stride: invalid maxStride ${String(maxStride)}`);
  }
  if (stride > maxStride) throw new RangeError(`stride: ${stride} exceeds limit ${maxStride}`);
  return stride;
}

export function resolveInstanceStride(programFamily, opts = {}) {
  const kind = normalizeProgramKind(programFamily);
  let stride;
  if (kind === 0 || kind === 3) stride = opts.vecStride !== undefined ? opts.vecStride : VEC_STRIDE;
  else if (kind === 1 || kind === 2) stride = opts.texStride !== undefined ? opts.texStride : TEX_STRIDE;
  else if (opts.reservedStride !== undefined) stride = opts.reservedStride;
  else throw new RangeError(`resolveInstanceStride: no stride configured for programKind ${kind}`);
  return validateStride(stride, opts);
}

function maxBufferBytesOf(opts) {
  const maxBytes = opts.maxBufferBytes !== undefined ? opts.maxBufferBytes : MAX_INSTANCE_BUFFER_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < STRIDE_ALIGNMENT) {
    throw new RangeError(`buffer limit: invalid maxBufferBytes ${String(maxBytes)}`);
  }
  return maxBytes;
}

function validateBufferRange(byteOffset, byteLength, opts, label) {
  const maxBytes = maxBufferBytesOf(opts);
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`${label}: byte offset must be ${STRIDE_ALIGNMENT}-byte aligned non-negative integer, got ${String(byteOffset)}`);
  }
  if (!Number.isInteger(byteLength) || byteLength < 0) {
    throw new RangeError(`${label}: byte length must be non-negative integer, got ${String(byteLength)}`);
  }
  if (!Number.isSafeInteger(byteOffset + byteLength)) {
    throw new RangeError(`${label}: byte range overflows safe integer range`);
  }
  if (byteOffset + byteLength > maxBytes) {
    throw new RangeError(`${label}: range [${byteOffset}, ${byteOffset + byteLength}) exceeds buffer limit ${maxBytes}`);
  }
  return byteOffset;
}

// Pool-region-relative helper: poolRegionByteBase + slotIndexInRegion * stride.
export function computePoolSlotByteOffset(poolRegionByteBase, slotIndexInRegion, stride, opts = {}) {
  const base = requireU32(poolRegionByteBase, 'poolRegionByteBase');
  if (base % STRIDE_ALIGNMENT !== 0) throw new RangeError(`poolRegionByteBase: ${base} is not ${STRIDE_ALIGNMENT}-byte aligned`);
  const index = requireU32(slotIndexInRegion, 'slotIndexInRegion');
  const strideBytes = validateStride(stride, opts);
  const byteOffset = base + index * strideBytes;
  validateBufferRange(byteOffset, strideBytes, opts, `pool slot ${index}`);
  return byteOffset;
}

// Legacy name: slotIndexInRegion is indexed inside the given pool region (base defaults 0).
export function computeFixedSlotByteOffset(slotIndexInRegion, stride, opts = {}) {
  const base = opts.poolRegionByteBase !== undefined ? opts.poolRegionByteBase
    : (opts.regionBase !== undefined ? opts.regionBase
      : (opts.baseByteOffset !== undefined ? opts.baseByteOffset : 0));
  return computePoolSlotByteOffset(base, slotIndexInRegion, stride, opts);
}

export function computePackedByteOffset(instanceOffset, stride, opts = {}) {
  const index = requireU32(instanceOffset, 'instanceOffset');
  const strideBytes = validateStride(stride, opts);
  const base = opts.byteStart !== undefined ? opts.byteStart
    : (opts.packedBaseByteOffset !== undefined ? opts.packedBaseByteOffset
      : (opts.baseByteOffset !== undefined ? opts.baseByteOffset : 0));
  if (!Number.isInteger(base) || base < 0 || base % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`computePackedByteOffset: byteStart must be a ${STRIDE_ALIGNMENT}-byte aligned non-negative integer`);
  }
  const byteOffset = base + index * strideBytes;
  validateBufferRange(byteOffset, strideBytes, opts, `packed instance ${index}`);
  return byteOffset;
}

function resolveCommandStride(cmd, ci, opts) {
  if (typeof opts.strideResolver === 'function') {
    return validateStride(opts.strideResolver(cmd, ci), opts);
  }
  if (opts.stride !== undefined) return validateStride(opts.stride, opts);
  const family = cmd.programFamily !== undefined
    ? cmd.programFamily
    : (cmd.batchKey && cmd.batchKey.programFamily !== undefined
      ? cmd.batchKey.programFamily
      : (cmd.batchKey && cmd.batchKey.programKind));
  if (family === undefined) throw new TypeError(`buildOrderIb: command[${ci}] missing programFamily`);
  return resolveInstanceStride(family, opts);
}

export function buildOrderIb(plan, opts = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.commands)) {
    throw new TypeError('buildOrderIb: plan must have a commands array');
  }
  if (opts === null || typeof opts !== 'object') throw new TypeError('buildOrderIb: opts must be an object');

  const records = [];
  const seenSlots = new Map();
  let totalInstances = 0;

  for (let ci = 0; ci < plan.commands.length; ci += 1) {
    const cmd = plan.commands[ci];
    if (!cmd || typeof cmd !== 'object') throw new TypeError(`buildOrderIb: command[${ci}] must be an object`);
    if (cmd.kind === 'barrier') continue;
    if (!DRAW_KINDS.has(cmd.kind)) throw new RangeError(`buildOrderIb: unsupported command kind ${String(cmd.kind)}`);
    const indices = cmd.instanceIndices;
    if (!isArrayLikeSequence(indices)) {
      throw new TypeError(`buildOrderIb: command[${ci}].instanceIndices must be an array or Uint32Array`);
    }
    if (cmd.count !== undefined && cmd.count !== indices.length) {
      throw new RangeError(`buildOrderIb: command[${ci}] count ${cmd.count} != instanceIndices.length ${indices.length}`);
    }
    if (indices.length === 0) throw new RangeError(`buildOrderIb: command[${ci}] has no instances`);
    const stride = resolveCommandStride(cmd, ci, opts);
    const slots = new Array(indices.length);
    for (let j = 0; j < indices.length; j += 1) {
      const slotId = requireU32(indices[j], `command[${ci}].instanceIndices[${j}]`);
      if (seenSlots.has(slotId)) {
        throw new RangeError(`buildOrderIb: duplicate slotId ${slotId} in command[${seenSlots.get(slotId)}] and command[${ci}]`);
      }
      seenSlots.set(slotId, ci);
      slots[j] = slotId;
    }
    records.push({
      commandIndex: ci,
      kind: cmd.kind,
      slots,
      stride,
      programFamily: cmd.programFamily !== undefined ? cmd.programFamily : (cmd.batchKey ? cmd.batchKey.programFamily : null),
      batchKeyWords: Array.isArray(cmd.batchKeyWords) ? cmd.batchKeyWords.slice(0, 3) : null,
    });
    totalInstances += slots.length;
  }

  // Fixed slot pool: uniform fixed slot span per stable slot index (or poolSlotIndexResolver).
  // Blocks never overlap across strides and culling a slot never shifts other slots.
  const slotStrideById = new Map();
  for (const record of records) {
    for (const slot of record.slots) slotStrideById.set(slot, record.stride);
  }
  const strides = Array.from(new Set(records.map((record) => record.stride))).sort((a, b) => b - a);
  const maxStride = strides.length > 0 ? strides[0] : 0;
  const slotSpan = resolveSlotSpan(maxStride, opts);
  const poolBase = opts.baseByteOffset !== undefined ? opts.baseByteOffset : 0;
  if (!Number.isInteger(poolBase) || poolBase < 0 || poolBase % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`buildOrderIb: baseByteOffset must be a ${STRIDE_ALIGNMENT}-byte aligned non-negative integer`);
  }
  const indexResolver = opts.poolSlotIndexResolver;
  const poolIndexFor = (slotId) => {
    if (typeof indexResolver === 'function') {
      return requireU32(indexResolver(slotId), `poolSlotIndexResolver(${slotId})`);
    }
    if (indexResolver && typeof indexResolver === 'object') {
      const mapped = indexResolver instanceof Map
        ? (indexResolver.has(slotId) ? indexResolver.get(slotId) : slotId)
        : (indexResolver[slotId] !== undefined ? indexResolver[slotId] : slotId);
      return requireU32(mapped, `poolSlotIndexResolver[${slotId}]`);
    }
    return slotId;
  };
  const uniqueSlots = Array.from(slotStrideById.keys()).sort((a, b) => a - b);
  const poolSlot = new Map();
  let poolEnd = poolBase;
  for (const slot of uniqueSlots) {
    const poolIndex = poolIndexFor(slot);
    const byteOffset = poolBase + poolIndex * slotSpan;
    validateBufferRange(byteOffset, slotSpan, opts, `pool slot ${slot}`);
    poolSlot.set(slot, {
      slotByteOffsetInPool: byteOffset,
      slotIndexInPool: poolIndex,
      stride: slotStrideById.get(slot),
    });
    if (byteOffset + slotSpan > poolEnd) poolEnd = byteOffset + slotSpan;
  }
  const poolIntervals = [];
  for (const [slotId, info] of poolSlot) {
    poolIntervals.push({ start: info.slotByteOffsetInPool, end: info.slotByteOffsetInPool + slotSpan, slotId });
  }
  poolIntervals.sort((a, b) => (a.start - b.start) || (a.slotId - b.slotId));
  for (let i = 1; i < poolIntervals.length; i += 1) {
    if (poolIntervals[i].start < poolIntervals[i - 1].end) {
      throw new RangeError(`buildOrderIb: fixed pool slot blocks overlap for slots ${poolIntervals[i - 1].slotId} and ${poolIntervals[i].slotId}`);
    }
  }
  const poolRegions = [{
    key: 'slot-span',
    slotSpan,
    poolRegionByteBase: poolBase,
    byteStart: poolBase,
    byteEnd: poolEnd,
    slotCount: uniqueSlots.length,
    byteLength: poolEnd - poolBase,
    strides: strides.slice(),
  }];

  // Packed GPU buffer: runs laid out sequentially in plan order with non-overlapping byteStart.
  const packedBase = opts.packedBaseByteOffset !== undefined ? opts.packedBaseByteOffset : 0;
  if (!Number.isInteger(packedBase) || packedBase < 0 || packedBase % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`buildOrderIb: packedBaseByteOffset must be a ${STRIDE_ALIGNMENT}-byte aligned non-negative integer`);
  }
  const runs = [];
  const orderSlots = new Array(totalInstances);
  const packToSlot = new Uint32Array(totalInstances);
  const slotToPack = new Map();
  let packIndex = 0;
  let packedCursor = packedBase;
  for (const record of records) {
    const byteLength = record.slots.length * record.stride;
    validateBufferRange(packedCursor, byteLength, opts, `packed run for command ${record.commandIndex}`);
    const run = {
      commandIndex: record.commandIndex,
      kind: record.kind,
      firstInstance: packIndex,
      count: record.slots.length,
      stride: record.stride,
      runStride: record.stride,
      byteStart: packedCursor,
      byteLength,
      programFamily: record.programFamily,
      batchKeyWords: record.batchKeyWords,
    };
    runs.push(run);
    for (let j = 0; j < record.slots.length; j += 1) {
      const slotId = record.slots[j];
      orderSlots[packIndex] = slotId;
      packToSlot[packIndex] = slotId;
      slotToPack.set(slotId, packIndex);
      packIndex += 1;
    }
    packedCursor += byteLength;
  }

  const slotRange = new Map();
  for (const [slotId, info] of poolSlot) {
    const tuple = [slotToPack.get(slotId), info.slotByteOffsetInPool, info.stride];
    slotRange.set(slotId, Object.freeze(tuple));
  }

  const orderIndex = new Uint32Array(orderSlots);
  return {
    orderIndex,
    count: orderIndex.length,
    slotRange,
    slotToPack,
    packToSlot,
    runs,
    poolRegions,
    slotSpan,
    poolByteLength: poolEnd,
    packedByteLength: packedCursor,
    poolBaseByteOffset: poolBase,
    packedBaseByteOffset: packedBase,
  };
}

function normalizeSequenceForDiff(value, label) {
  if (value === undefined || value === null) return [];
  if (!isArrayLikeSequence(value)) throw new TypeError(`${label}: expected array or typed array`);
  return value;
}

export function diffOrderIndex(prev, next, opts = {}) {
  const a = normalizeSequenceForDiff(prev, 'diffOrderIndex(prev)');
  const b = normalizeSequenceForDiff(next, 'diffOrderIndex(next)');
  const lenA = a.length;
  const lenB = b.length;
  const maxLen = Math.max(lenA, lenB);
  const ranges = [];
  let openStart = -1;
  for (let i = 0; i < maxLen; i += 1) {
    const hasA = i < lenA;
    const hasB = i < lenB;
    if (hasA) {
      const va = a[i];
      if (typeof va !== 'number' || !Number.isInteger(va) || va < 0 || va > 0xffffffff) {
        throw new RangeError(`diffOrderIndex(prev)[${i}]: expected u32 integer, got ${String(va)}`);
      }
    }
    if (hasB) {
      const vb = b[i];
      if (typeof vb !== 'number' || !Number.isInteger(vb) || vb < 0 || vb > 0xffffffff) {
        throw new RangeError(`diffOrderIndex(next)[${i}]: expected u32 integer, got ${String(vb)}`);
      }
    }
    const changed = !hasA || !hasB || a[i] !== b[i];
    if (changed) {
      if (openStart === -1) openStart = i;
    } else if (openStart !== -1) {
      ranges.push({
        start: openStart,
        end: i,
        byteStart: openStart * 4,
        byteEnd: i * 4,
      });
      openStart = -1;
    }
  }
  if (openStart !== -1) {
    ranges.push({
      start: openStart,
      end: maxLen,
      byteStart: openStart * 4,
      byteEnd: maxLen * 4,
    });
  }
  if (opts && opts.bytesOnly === true) {
    return ranges.map((range) => ({ start: range.byteStart, end: range.byteEnd }));
  }
  return ranges;
}

function isIbLike(value) {
  return Boolean(value) && typeof value === 'object'
    && value.slotRange instanceof Map
    && value.slotToPack instanceof Map
    && Array.isArray(value.runs);
}

function isRangeTupleLike(value) {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return false;
  return value.length === 2 && typeof value[0] === 'number' && typeof value[1] === 'number';
}

function isRangeObjectLike(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value)
    && (value.start !== undefined || value.end !== undefined || value.startByte !== undefined
      || value.byteOffset !== undefined || value.offset !== undefined);
}

function isRangeLike(value) {
  return isRangeTupleLike(value) || isRangeObjectLike(value);
}

function parseRange(raw, label) {
  let start;
  let end;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 2) throw new RangeError(`${label}: range tuple must be [start, end]`);
    start = raw[0];
    end = raw[1];
  } else if (raw && typeof raw === 'object') {
    if (raw.start !== undefined || raw.end !== undefined) {
      start = raw.start;
      end = raw.end;
    } else if (raw.startByte !== undefined || raw.endByte !== undefined) {
      start = raw.startByte;
      end = raw.endByte;
    } else if (raw.byteOffset !== undefined || raw.byteLength !== undefined) {
      start = raw.byteOffset;
      end = raw.byteOffset + raw.byteLength;
    } else if (raw.offset !== undefined || raw.length !== undefined) {
      start = raw.offset;
      end = raw.offset + raw.length;
    }
  }
  if (typeof start !== 'number' || typeof end !== 'number') {
    throw new TypeError(`${label}: expected numeric [start, end] byte range`);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    throw new RangeError(`${label}: byte range bounds must be integers, got [${start}, ${end}]`);
  }
  if (start < 0 || end < start) throw new RangeError(`${label}: invalid range [${start}, ${end})`);
  return [start, end];
}

function normalizeRangesList(input, label) {
  if (input === undefined || input === null) return [];
  if (isRangeLike(input)) return [input];
  if (Array.isArray(input) || (typeof input === 'object' && typeof input[Symbol.iterator] === 'function')) {
    return Array.from(input);
  }
  if (typeof input === 'object') return [input];
  throw new TypeError(`${label}: expected range or iterable of ranges`);
}

function parseDirtyEntries(dirtyRanges, opts) {
  if (dirtyRanges === undefined || dirtyRanges === null) return [];
  const entries = [];
  const pushEntry = (slotIdRaw, rangesInput, entryPoolBase) => {
    const slotId = requireU32(slotIdRaw, 'dirtyRanges.slotId');
    entries.push({
      slotId,
      ranges: normalizeRangesList(rangesInput, `dirtyRanges[slot ${slotId}]`),
      poolByteOffset: entryPoolBase,
    });
  };

  const forcedSlot = opts.slotId !== undefined ? opts.slotId : opts.slot;
  if (forcedSlot !== undefined) {
    pushEntry(forcedSlot, dirtyRanges, opts.entryPoolByteOffset);
    return entries;
  }
  if (dirtyRanges instanceof Map) {
    for (const [slotId, ranges] of dirtyRanges) pushEntry(slotId, ranges);
    return entries;
  }
  if (dirtyRanges && typeof dirtyRanges === 'object' && !Array.isArray(dirtyRanges)
    && !ArrayBuffer.isView(dirtyRanges) && typeof dirtyRanges[Symbol.iterator] !== 'function') {
    const singleSlot = dirtyRanges.slotId !== undefined ? dirtyRanges.slotId : dirtyRanges.slot;
    if (singleSlot !== undefined) {
      let rangesInput;
      if (dirtyRanges.ranges !== undefined) rangesInput = dirtyRanges.ranges;
      else if (dirtyRanges.dirtyRanges !== undefined) rangesInput = dirtyRanges.dirtyRanges;
      else if (dirtyRanges.range !== undefined) rangesInput = dirtyRanges.range;
      else if (dirtyRanges.dirtyRange !== undefined) rangesInput = dirtyRanges.dirtyRange;
      else if (isRangeLike(dirtyRanges)) rangesInput = [dirtyRanges];
      else rangesInput = [];
      pushEntry(singleSlot, rangesInput, dirtyRanges.poolByteOffset);
      return entries;
    }
    for (const key of Object.keys(dirtyRanges)) {
      const slotId = Number(key);
      if (!Number.isInteger(slotId)) throw new TypeError(`dirtyRanges: expected slotId key, got ${key}`);
      pushEntry(slotId, dirtyRanges[key]);
    }
    return entries;
  }
  if (Array.isArray(dirtyRanges) || (dirtyRanges && typeof dirtyRanges[Symbol.iterator] === 'function')) {
    for (const item of dirtyRanges) {
      if (Array.isArray(item)) {
        if (item.length === 3 && typeof item[0] === 'number' && typeof item[1] === 'number' && typeof item[2] === 'number') {
          pushEntry(item[0], [[item[1], item[2]]]);
        } else if (item.length === 2 && typeof item[0] === 'number' && !isRangeTupleLike(item)) {
          pushEntry(item[0], item[1]);
        } else {
          throw new TypeError('dirtyRanges: array entries must be [slotId, start, end], [slotId, ranges] or {slotId, ...}');
        }
      } else if (item && typeof item === 'object') {
        const slotId = item.slotId !== undefined ? item.slotId : item.slot;
        if (slotId === undefined) throw new TypeError('dirtyRanges: entry requires slotId');
        let rangesInput;
        if (item.ranges !== undefined) rangesInput = item.ranges;
        else if (item.dirtyRanges !== undefined) rangesInput = item.dirtyRanges;
        else if (item.range !== undefined) rangesInput = item.range;
        else if (item.dirtyRange !== undefined) rangesInput = item.dirtyRange;
        else if (isRangeLike(item)) rangesInput = [item];
        else rangesInput = [];
        pushEntry(slotId, rangesInput, item.poolByteOffset);
      } else {
        throw new TypeError('dirtyRanges: unsupported entry');
      }
    }
    return entries;
  }
  throw new TypeError('buildPackedSubmissions: dirtyRanges must be iterable, Map, or entry objects');
}

function findRunForPackIndex(ib, packIndex, slotId) {
  for (const run of ib.runs) {
    if (!run || typeof run !== 'object') continue;
    const count = run.count;
    if (typeof count !== 'number' || typeof run.firstInstance !== 'number') continue;
    if (packIndex >= run.firstInstance && packIndex < run.firstInstance + count) {
      const runStride = run.runStride !== undefined ? run.runStride : run.stride;
      if (typeof run.byteStart !== 'number' || typeof runStride !== 'number') {
        throw new TypeError(`buildPackedSubmissions: run for slot ${slotId} missing byteStart/runStride`);
      }
      return { run, runStride };
    }
  }
  throw new RangeError(`buildPackedSubmissions: no packed run covers pack index ${packIndex} (slot ${slotId})`);
}

function resolveRelativeRange(start, end, meta, opts, entry) {
  const { stride, slotByteOffsetInPool } = meta;
  const coordinateSpace = opts.coordinateSpace !== undefined ? opts.coordinateSpace : 'auto';
  if (coordinateSpace !== 'auto' && coordinateSpace !== 'instance' && coordinateSpace !== 'pool') {
    throw new RangeError(`buildPackedSubmissions: invalid coordinateSpace ${String(opts.coordinateSpace)}`);
  }
  const explicitBase = entry.poolByteOffset !== undefined ? entry.poolByteOffset
    : (opts.poolByteOffset !== undefined ? opts.poolByteOffset : undefined);
  const tryBase = (base) => {
    if (!Number.isInteger(base) || base < 0) return null;
    const rs = start - base;
    const re = end - base;
    if (rs < 0 || re < rs || re > stride) return null;
    return [rs, re];
  };
  let relStart;
  let relEnd;
  if (coordinateSpace === 'instance') {
    relStart = start;
    relEnd = end;
  } else if (coordinateSpace === 'pool') {
    const bases = [];
    if (entry.poolByteOffset !== undefined) bases.push(entry.poolByteOffset);
    if (opts.poolByteOffset !== undefined && !bases.includes(opts.poolByteOffset)) bases.push(opts.poolByteOffset);
    if (!bases.includes(slotByteOffsetInPool)) bases.push(slotByteOffsetInPool);
    let chosen = null;
    for (const base of bases) {
      chosen = tryBase(base);
      if (chosen) break;
    }
    if (chosen) {
      relStart = chosen[0];
      relEnd = chosen[1];
    } else {
      relStart = start - bases[0];
      relEnd = end - bases[0];
    }
  } else if (explicitBase !== undefined) {
    const chosen = tryBase(explicitBase);
    if (chosen) {
      relStart = chosen[0];
      relEnd = chosen[1];
    } else {
      const fallback = tryBase(slotByteOffsetInPool);
      if (fallback) {
        relStart = fallback[0];
        relEnd = fallback[1];
      } else {
        relStart = start - explicitBase;
        relEnd = end - explicitBase;
      }
    }
  } else {
    // Without an explicit poolByteOffset, ranges in [0, stride) are instance-relative.
    // Only out-of-instance ranges fall back to absolute fixed-pool coordinates.
    if (start >= 0 && end <= stride) {
      relStart = start;
      relEnd = end;
    } else {
      const poolChosen = tryBase(slotByteOffsetInPool);
      if (poolChosen) {
        relStart = poolChosen[0];
        relEnd = poolChosen[1];
      } else {
        relStart = start;
        relEnd = end;
      }
    }
  }
  if (!Number.isInteger(relStart) || !Number.isInteger(relEnd) || relStart < 0 || relEnd < relStart || relEnd > stride) {
    throw new RangeError(`buildPackedSubmissions: invalid relative field range [${relStart}, ${relEnd}) for stride ${stride}`);
  }
  return [relStart, relEnd];
}

export function buildPackedSubmissions(ib, dirtyRanges, opts = {}) {
  if (!isIbLike(ib)) throw new TypeError('buildPackedSubmissions: expected an order IB from buildOrderIb');
  if (opts === null || typeof opts !== 'object') throw new TypeError('buildPackedSubmissions: opts must be an object');
  const entries = parseDirtyEntries(dirtyRanges, opts);
  if (entries.length === 0) return [];

  const mapped = [];
  for (const entry of entries) {
    const tuple = ib.slotRange.get(entry.slotId);
    if (!tuple) throw new RangeError(`buildPackedSubmissions: unknown slotId ${entry.slotId}`);
    const packIndex = requireU32(tuple[0], 'slotRange.packIndex');
    const slotByteOffsetInPool = requireU32(tuple[1], 'slotRange.slotByteOffsetInPool');
    const stride = validateStride(tuple[2], opts);
    const toPack = ib.slotToPack.get(entry.slotId);
    if (toPack !== undefined && toPack !== packIndex) {
      throw new RangeError(`buildPackedSubmissions: slotToPack mismatch for slot ${entry.slotId}`);
    }
    const { run, runStride } = findRunForPackIndex(ib, packIndex, entry.slotId);
    if (runStride !== stride) {
      throw new RangeError(`buildPackedSubmissions: run stride ${runStride} != slot stride ${stride} for slot ${entry.slotId}`);
    }
    const packedSlotBase = run.byteStart + (packIndex - run.firstInstance) * runStride;
    const meta = { stride, slotByteOffsetInPool };
    for (let i = 0; i < entry.ranges.length; i += 1) {
      const [rawStart, rawEnd] = parseRange(entry.ranges[i], `dirtyRanges[slot ${entry.slotId}][${i}]`);
      if (rawEnd === rawStart) continue;
      const [relStart, relEnd] = resolveRelativeRange(rawStart, rawEnd, meta, opts, entry);
      const start = packedSlotBase + relStart;
      const end = packedSlotBase + relEnd;
      if (end > maxBufferBytesOf(opts) || (typeof ib.packedByteLength === 'number' && end > ib.packedByteLength)) {
        throw new RangeError(`buildPackedSubmissions: mapped range [${start}, ${end}) exceeds packed buffer length`);
      }
      mapped.push([start, end]);
    }
  }
  if (mapped.length === 0) return [];
  const merged = mergeDirtyRanges(mapped);
  return merged.map(([start, end]) => ({
    byteOffset: start,
    byteLength: end - start,
    start,
    end,
  }));
}

// Alias kept for compatibility; with an order IB from buildOrderIb it produces
// packed GPU byte submissions. Legacy single-slot descriptors are still mapped
// with packed (not fixed-pool) byte addresses.
export function buildFieldSubmissions(first, dirtyRanges, opts = {}) {
  if (isIbLike(first)) return buildPackedSubmissions(first, dirtyRanges, opts);
  if (opts === null || typeof opts !== 'object') throw new TypeError('buildFieldSubmissions: opts must be an object');

  let slotId = opts.slotId !== undefined ? requireU32(opts.slotId, 'opts.slotId') : null;
  let packedIndex;
  let poolOffset;
  let stride;
  let packedBase;
  let firstInstance;
  if (typeof first === 'number') {
    const legacySlot = requireU32(first, 'instanceSlot');
    if (slotId === null) slotId = legacySlot;
    stride = validateStride(opts.stride, opts);
    packedIndex = legacySlot;
    firstInstance = 0;
    poolOffset = computeFixedSlotByteOffset(legacySlot, stride, opts);
    packedBase = opts.packedBaseByteOffset !== undefined ? opts.packedBaseByteOffset : 0;
  } else if (Array.isArray(first) || ArrayBuffer.isView(first)) {
    if (first.length < 3) throw new RangeError('buildFieldSubmissions: instanceSlot tuple must be [instanceOffset, slotByteOffsetInPool, stride]');
    packedIndex = requireU32(first[0], 'instanceSlot[0]');
    poolOffset = requireU32(first[1], 'instanceSlot[1]');
    stride = validateStride(first[2], opts);
    firstInstance = 0;
    packedBase = opts.packedBaseByteOffset !== undefined ? opts.packedBaseByteOffset : 0;
    if (slotId === null) slotId = 0;
  } else if (first && typeof first === 'object') {
    packedIndex = requireU32(first.packIndex !== undefined ? first.packIndex
      : (first.instanceOffset !== undefined ? first.instanceOffset : 0), 'instanceSlot.instanceOffset');
    poolOffset = requireU32(first.slotByteOffsetInPool !== undefined ? first.slotByteOffsetInPool
      : (first.floatByteOffset !== undefined ? first.floatByteOffset : 0), 'instanceSlot.slotByteOffsetInPool');
    stride = validateStride(first.stride, opts);
    firstInstance = first.firstInstance !== undefined ? requireU32(first.firstInstance, 'instanceSlot.firstInstance') : 0;
    if (packedIndex < firstInstance) throw new RangeError('buildFieldSubmissions: instanceOffset < firstInstance');
    packedBase = first.byteStart !== undefined ? requireU32(first.byteStart, 'instanceSlot.byteStart')
      : (opts.packedBaseByteOffset !== undefined ? opts.packedBaseByteOffset : 0);
    if (slotId === null) slotId = first.slotId !== undefined ? requireU32(first.slotId, 'instanceSlot.slotId') : 0;
  } else {
    throw new TypeError('buildFieldSubmissions: instanceSlot must be an order IB, tuple, descriptor object or numeric slot');
  }

  const syntheticSlot = slotId;
  const count = (packedIndex - firstInstance) + 1;
  const run = {
    commandIndex: 0,
    kind: 'single',
    firstInstance,
    count,
    stride,
    runStride: stride,
    byteStart: packedBase,
    byteLength: count * stride,
  };
  const ib = {
    orderIndex: new Uint32Array(count).fill(syntheticSlot),
    count,
    slotRange: new Map([[syntheticSlot, Object.freeze([packedIndex, poolOffset, stride])]]),
    slotToPack: new Map([[syntheticSlot, packedIndex]]),
    packToSlot: new Uint32Array(count).fill(syntheticSlot),
    runs: [run],
    packedByteLength: packedBase + count * stride,
  };
  const innerOpts = { ...opts };
  if (innerOpts.slotId === undefined) innerOpts.slotId = syntheticSlot;
  const merged = buildPackedSubmissions(ib, dirtyRanges, innerOpts);
  return merged.map((submission) => ({
    ...submission,
    instanceOffset: packedIndex,
    slotId: slotId,
    stride,
  }));
}
