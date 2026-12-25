// Fixed-pool dirty byte tracker and upload batch planner for audit VecInstance/TexInstance slots.
// Pure JS, browser-safe (no node:* imports, no DOM/window globals, no WebGL calls).
// Coordinate convention: fieldByteOffset / byteOffset are relative to the start of ONE instance
// slot block (docs/02 §5.1/§7.2). slotStart/slotCount identify contiguous pool slots sharing
// the same instance-relative [byteOffset, byteOffset + byteLength) upload span.

export const DEFAULT_STRIDE_BYTES = 208;
export const DEFAULT_MAX_MERGE_GAP_BYTES = 64;
export const VEC_MAT_T_BYTE_OFFSET = 32;
export const VEC_ORIGIN_BYTE_LENGTH = 8;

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

function isTypedArray(value) {
  return value != null && ArrayBuffer.isView(value) && typeof value.length === 'number';
}

function isRangeObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !isTypedArray(value)
    && (value.start !== undefined || value.end !== undefined || value.byteOffset !== undefined
      || value.offset !== undefined || value.startByte !== undefined);
}

function readRangeBounds(raw, label) {
  let start;
  let end;
  if (Array.isArray(raw) || isTypedArray(raw)) {
    if (raw.length < 2) throw new RangeError(`${label}: range tuple requires [start, end]`);
    start = raw[0];
    end = raw[1];
  } else if (raw && typeof raw === 'object') {
    if (raw.start !== undefined || raw.end !== undefined) {
      start = raw.start;
      end = raw.end;
    } else if (raw.byteOffset !== undefined || raw.byteLength !== undefined) {
      start = raw.byteOffset;
      end = raw.byteOffset + raw.byteLength;
    } else if (raw.offset !== undefined || raw.length !== undefined) {
      start = raw.offset;
      end = raw.offset + raw.length;
    } else if (raw.startByte !== undefined || raw.endByte !== undefined) {
      start = raw.startByte;
      end = raw.endByte;
    }
  }
  requireNonNegativeInt(start, `${label}.start`);
  requireNonNegativeInt(end, `${label}.end`);
  if (end < start) throw new RangeError(`${label}: end ${end} < start ${start}`);
  return [start, end];
}

// Merge [start, end) intervals. Intervals merge when they overlap, touch (gap <= 0),
// or are separated by at most maxGapBytes (gap <= maxGapBytes, default 0 for strict adjacency).
export function mergeByteRanges(ranges, maxGapBytes = 0) {
  requireNonNegativeInt(maxGapBytes, 'maxGapBytes');
  if (ranges == null) return [];
  if (typeof ranges[Symbol.iterator] !== 'function') {
    throw new TypeError('mergeByteRanges: ranges must be iterable');
  }
  const intervals = [];
  for (const item of ranges) {
    if (item == null) throw new TypeError('mergeByteRanges: range entry must not be null');
    const [start, end] = readRangeBounds(item, 'range');
    if (end > start) intervals.push([start, end]);
  }
  intervals.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval[0] - last[1] <= maxGapBytes) {
      if (interval[1] > last[1]) last[1] = interval[1];
    } else {
      merged.push([interval[0], interval[1]]);
    }
  }
  return merged;
}

function normalizeRangesInput(input, label) {
  if (input === undefined || input === null) return [];
  if (isRangeObject(input)) return [input];
  if (Array.isArray(input) || isTypedArray(input)) {
    if (input.length === 2 && typeof input[0] === 'number' && typeof input[1] === 'number') {
      return [input];
    }
    return Array.from(input);
  }
  if (typeof input[Symbol.iterator] === 'function') return Array.from(input);
  throw new TypeError(`${label}: expected a range or iterable of ranges`);
}

// Normalize dirtyRangesBySlot from Map, plain object, array of {slotId, ranges} or
// [slotId, ranges] / [slotId, start, end] tuples, or a single {slotId, ...} descriptor.
export function normalizeDirtyRangesBySlot(dirtyRangesBySlot) {
  const bySlot = new Map();
  if (dirtyRangesBySlot === undefined || dirtyRangesBySlot === null) return bySlot;

  const put = (rawSlot, rangesInput) => {
    const slot = requireNonNegativeInt(rawSlot, 'instanceSlot');
    const list = normalizeRangesInput(rangesInput, `dirtyRangesBySlot[${slot}]`);
    if (list.length === 0) return;
    let bucket = bySlot.get(slot);
    if (!bucket) {
      bucket = [];
      bySlot.set(slot, bucket);
    }
    for (const item of list) {
      const [start, end] = readRangeBounds(item, `dirtyRangesBySlot[${slot}]`);
      if (end > start) bucket.push([start, end]);
    }
  };

  if (dirtyRangesBySlot instanceof Map) {
    for (const [slot, ranges] of dirtyRangesBySlot) put(slot, ranges);
    return bySlot;
  }
  if (Array.isArray(dirtyRangesBySlot)
    || (typeof dirtyRangesBySlot === 'object' && typeof dirtyRangesBySlot[Symbol.iterator] === 'function')) {
    for (const item of dirtyRangesBySlot) {
      if (Array.isArray(item)) {
        if (item.length >= 3 && typeof item[0] === 'number' && typeof item[1] === 'number' && typeof item[2] === 'number') {
          put(item[0], [[item[1], item[2]]]);
        } else if (item.length >= 2) {
          put(item[0], item[1]);
        } else {
          throw new TypeError('dirtyRangesBySlot: tuple entries must be [slot, ranges] or [slot, start, end]');
        }
      } else if (item && typeof item === 'object') {
        const slot = item.slotId !== undefined ? item.slotId
          : (item.instanceSlot !== undefined ? item.instanceSlot : item.slot);
        if (slot === undefined) throw new TypeError('dirtyRangesBySlot: entry requires slotId/instanceSlot');
        let rangesInput;
        if (item.ranges !== undefined) rangesInput = item.ranges;
        else if (item.dirtyRanges !== undefined) rangesInput = item.dirtyRanges;
        else if (item.fields !== undefined) rangesInput = item.fields;
        else if (isRangeObject(item)) rangesInput = [item];
        else rangesInput = [];
        put(slot, rangesInput);
      } else {
        throw new TypeError('dirtyRangesBySlot: unsupported iterable entry');
      }
    }
    return bySlot;
  }
  if (typeof dirtyRangesBySlot === 'object') {
    const singleSlot = dirtyRangesBySlot.slotId !== undefined ? dirtyRangesBySlot.slotId
      : (dirtyRangesBySlot.instanceSlot !== undefined ? dirtyRangesBySlot.instanceSlot : dirtyRangesBySlot.slot);
    if (singleSlot !== undefined && typeof singleSlot === 'number') {
      let rangesInput;
      if (dirtyRangesBySlot.ranges !== undefined) rangesInput = dirtyRangesBySlot.ranges;
      else if (dirtyRangesBySlot.dirtyRanges !== undefined) rangesInput = dirtyRangesBySlot.dirtyRanges;
      else if (isRangeObject(dirtyRangesBySlot)) rangesInput = [dirtyRangesBySlot];
      else rangesInput = [];
      put(singleSlot, rangesInput);
      return bySlot;
    }
    for (const key of Object.keys(dirtyRangesBySlot)) {
      const slot = Number(key);
      if (!Number.isInteger(slot)) throw new TypeError(`dirtyRangesBySlot: expected integer slot key, got ${key}`);
      put(slot, dirtyRangesBySlot[key]);
    }
    return bySlot;
  }
  throw new TypeError('dirtyRangesBySlot: expected Map, object, or iterable');
}

function sumLengths(ranges) {
  let total = 0;
  for (const [s, e] of ranges) total += e - s;
  return total;
}

function attachHidden(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    configurable: true,
    writable: false,
  });
}

function makeUploadBatch(slotStart, slotCount, byteOffset, byteLength, slotSpan, poolBase) {
  const batch = { slotStart, slotCount, byteOffset, byteLength };
  attachHidden(batch, 'end', byteOffset + byteLength);
  attachHidden(batch, 'byteEnd', byteOffset + byteLength);
  attachHidden(batch, 'slotEnd', slotStart + slotCount);
  attachHidden(batch, 'poolByteOffset', poolBase + slotStart * slotSpan + byteOffset);
  attachHidden(batch, 'slotSpan', slotSpan);
  return batch;
}

// Build { slotStart, slotCount, byteOffset, byteLength } continuous upload batches.
// - Within each slot, dirty intervals separated by <= maxMergeGapBytes merge into one span.
// - Across consecutive slots sharing the same [byteOffset, byteEnd) span, slotCount is grouped
//   so backends can emit contiguous slot runs instead of one upload call per field.
export function buildUploadBatches(dirtyRangesBySlot, options = {}) {
  if (typeof options === 'number') options = { maxMergeGapBytes: options };
  if (options === null || typeof options !== 'object') {
    throw new TypeError('buildUploadBatches: options must be an object or maxMergeGapBytes number');
  }
  const maxMergeGapBytes = options.maxMergeGapBytes !== undefined
    ? requireNonNegativeInt(options.maxMergeGapBytes, 'maxMergeGapBytes')
    : DEFAULT_MAX_MERGE_GAP_BYTES;
  const strideBytes = options.strideBytes !== undefined
    ? requirePositiveInt(options.strideBytes, 'strideBytes')
    : DEFAULT_STRIDE_BYTES;
  const slotSpan = options.slotSpan !== undefined
    ? requirePositiveInt(options.slotSpan, 'slotSpan')
    : strideBytes;
  if (slotSpan < strideBytes) throw new RangeError('buildUploadBatches: slotSpan must be >= strideBytes');
  const poolBase = options.poolBaseByteOffset !== undefined
    ? requireNonNegativeInt(options.poolBaseByteOffset, 'poolBaseByteOffset')
    : (options.baseByteOffset !== undefined
      ? requireNonNegativeInt(options.baseByteOffset, 'baseByteOffset') : 0);

  const normalized = normalizeDirtyRangesBySlot(dirtyRangesBySlot);
  const perSlot = new Map();
  let unmergedRangeCount = 0;
  let unmergedSpanBytes = 0;
  let dirtyBytesUnion = 0;
  for (const [slot, rawRanges] of normalized) {
    unmergedRangeCount += rawRanges.length;
    unmergedSpanBytes += sumLengths(rawRanges);
    dirtyBytesUnion += sumLengths(mergeByteRanges(rawRanges, 0));
    const merged = mergeByteRanges(rawRanges, maxMergeGapBytes);
    if (merged.length > 0) perSlot.set(slot, merged);
  }

  // Group identical relative spans over consecutive slots.
  const spanRecords = [];
  for (const [slot, ranges] of perSlot) {
    for (const [start, end] of ranges) {
      spanRecords.push({ slot, start, end });
    }
  }
  spanRecords.sort((a, b) => (a.start - b.start) || (a.end - b.end) || (a.slot - b.slot));

  const batches = [];
  let cursor = 0;
  while (cursor < spanRecords.length) {
    const first = spanRecords[cursor];
    let count = 1;
    let nextSlot = first.slot + 1;
    cursor += 1;
    while (cursor < spanRecords.length) {
      const next = spanRecords[cursor];
      if (next.start !== first.start || next.end !== first.end || next.slot !== nextSlot) break;
      count += 1;
      nextSlot += 1;
      cursor += 1;
    }
    batches.push(makeUploadBatch(first.slot, count, first.start, first.end - first.start, slotSpan, poolBase));
  }
  batches.sort((a, b) => (a.slotStart - b.slotStart) || (a.byteOffset - b.byteOffset));

  let slotUploadCount = 0;
  let uploadSpanBytes = 0;
  for (const batch of batches) {
    slotUploadCount += batch.slotCount;
    uploadSpanBytes += batch.slotCount * batch.byteLength;
  }
  const mergeGapExtraBytes = Math.max(0, uploadSpanBytes - dirtyBytesUnion);
  const touchedSlotCount = perSlot.size;
  const touchedSlotsBytes = touchedSlotCount * strideBytes;
  const maxSlot = batches.reduce((m, b) => Math.max(m, b.slotStart + b.slotCount), 0);
  const fullPoolBytes = options.poolByteLength !== undefined
    ? options.poolByteLength
    : Math.max(touchedSlotsBytes, maxSlot * slotSpan);
  const savedVsSlotsBytes = Math.max(0, touchedSlotsBytes - uploadSpanBytes);
  const savedVsPoolBytes = Math.max(0, fullPoolBytes - uploadSpanBytes);

  const stats = {
    batchCount: batches.length,
    uploadCalls: batches.length,
    slotUploadCount,
    touchedSlotCount,
    unmergedRangeCount,
    dirtyRangeCount: spanRecords.length,
    uploadBytes: uploadSpanBytes,
    dirtyBytes: dirtyBytesUnion,
    mergeGapExtraBytes,
    unmergedSpanBytes,
    touchedSlotsBytes,
    savedBytes: savedVsSlotsBytes,
    bytesSaved: savedVsSlotsBytes,
    savedVsSlotsBytes,
    savedVsPoolBytes,
    savedCalls: Math.max(0, slotUploadCount - batches.length),
    unmergedFieldSaves: Math.max(0, unmergedRangeCount - spanRecords.length),
    fullPoolBytes,
    poolByteLength: fullPoolBytes,
    poolReductionRatio: fullPoolBytes > 0 ? 1 - uploadSpanBytes / fullPoolBytes : 0,
    maxMergeGapBytes,
    strideBytes,
    slotSpan,
  };

  attachHidden(batches, 'stats', Object.freeze(stats));
  attachHidden(batches, 'uploadBatches', batches);
  attachHidden(batches, 'batches', batches);
  attachHidden(batches, 'dirtyBytes', dirtyBytesUnion);
  attachHidden(batches, 'uploadBytes', uploadSpanBytes);
  attachHidden(batches, 'savedBytes', savedVsSlotsBytes);
  attachHidden(batches, 'bytesSaved', savedVsSlotsBytes);
  attachHidden(batches, 'savedVsPoolBytes', savedVsPoolBytes);
  return batches;
}

export class UploadTracker {
  constructor(strideBytes = DEFAULT_STRIDE_BYTES, options = {}) {
    if (strideBytes !== null && typeof strideBytes === 'object') {
      options = strideBytes;
      strideBytes = options.strideBytes !== undefined ? options.strideBytes : DEFAULT_STRIDE_BYTES;
    }
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createUploadTracker: options must be an object');
    }
    this.strideBytes = requirePositiveInt(strideBytes, 'strideBytes');
    this.maxMergeGapBytes = options.maxMergeGapBytes !== undefined
      ? requireNonNegativeInt(options.maxMergeGapBytes, 'maxMergeGapBytes')
      : DEFAULT_MAX_MERGE_GAP_BYTES;
    this.slotSpan = options.slotSpan !== undefined
      ? requirePositiveInt(options.slotSpan, 'slotSpan')
      : this.strideBytes;
    if (this.slotSpan < this.strideBytes) {
      throw new RangeError('createUploadTracker: slotSpan must be >= strideBytes');
    }
    this.poolBaseByteOffset = options.poolBaseByteOffset !== undefined
      ? requireNonNegativeInt(options.poolBaseByteOffset, 'poolBaseByteOffset') : 0;
    this.originByteOffset = options.originByteOffset !== undefined
      ? requireNonNegativeInt(options.originByteOffset, 'originByteOffset')
      : (options.originOffset !== undefined
        ? requireNonNegativeInt(options.originOffset, 'originOffset') : VEC_MAT_T_BYTE_OFFSET);
    this.originByteLength = options.originByteLength !== undefined
      ? requirePositiveInt(options.originByteLength, 'originByteLength')
      : (options.originLength !== undefined
        ? requirePositiveInt(options.originLength, 'originLength') : VEC_ORIGIN_BYTE_LENGTH);
    if (this.originByteOffset + this.originByteLength > this.strideBytes) {
      throw new RangeError('createUploadTracker: origin byte range exceeds strideBytes');
    }
    this._dirty = new Map();
    this._markCount = 0;
    this._markedBytesTotal = 0;
    this._revision = 0;
  }

  get dirtySlotCount() {
    return this._dirty.size;
  }

  get hasDirty() {
    return this._dirty.size > 0;
  }

  get isDirty() {
    return this._dirty.size > 0;
  }

  get revision() {
    return this._revision;
  }

  markInstanceFieldDirty(instanceSlot, fieldByteOffset, byteLength) {
    requireNonNegativeInt(instanceSlot, 'instanceSlot');
    requireNonNegativeInt(fieldByteOffset, 'fieldByteOffset');
    requireNonNegativeInt(byteLength, 'byteLength');
    if (fieldByteOffset + byteLength > this.strideBytes) {
      throw new RangeError(
        `markInstanceFieldDirty: range [${fieldByteOffset}, ${fieldByteOffset + byteLength}) exceeds strideBytes ${this.strideBytes}`,
      );
    }
    if (byteLength === 0) return this.getDirtyRanges(instanceSlot);

    let ranges = this._dirty.get(instanceSlot);
    if (!ranges) {
      ranges = [];
      this._dirty.set(instanceSlot, ranges);
    }
    ranges.push([fieldByteOffset, fieldByteOffset + byteLength]);
    const merged = mergeByteRanges(ranges, 0);
    this._dirty.set(instanceSlot, merged);
    this._markCount += 1;
    this._markedBytesTotal += byteLength;
    this._revision += 1;
    return merged.map(([s, e]) => [s, e]);
  }

  markFieldDirty(instanceSlot, fieldByteOffset, byteLength) {
    return this.markInstanceFieldDirty(instanceSlot, fieldByteOffset, byteLength);
  }

  markOriginDirty(instanceSlotOrSlots, byteOffsetOrOptions, byteLength) {
    if (Array.isArray(instanceSlotOrSlots) || isTypedArray(instanceSlotOrSlots)) {
      const slots = Array.from(instanceSlotOrSlots);
      for (const slot of slots) requireNonNegativeInt(slot, 'instanceSlot');
      if (typeof byteOffsetOrOptions === 'number') {
        requireNonNegativeInt(byteOffsetOrOptions, 'originByteOffset');
        requireNonNegativeInt(byteLength !== undefined ? byteLength : this.originByteLength, 'originByteLength');
      } else if (byteOffsetOrOptions && typeof byteOffsetOrOptions === 'object') {
        if (byteOffsetOrOptions.byteOffset !== undefined) requireNonNegativeInt(byteOffsetOrOptions.byteOffset, 'originByteOffset');
        else if (byteOffsetOrOptions.offset !== undefined) requireNonNegativeInt(byteOffsetOrOptions.offset, 'originByteOffset');
        if (byteOffsetOrOptions.byteLength !== undefined) requireNonNegativeInt(byteOffsetOrOptions.byteLength, 'originByteLength');
        else if (byteOffsetOrOptions.length !== undefined) requireNonNegativeInt(byteOffsetOrOptions.length, 'originByteLength');
      }
      for (const slot of slots) this.markOriginDirty(slot, byteOffsetOrOptions, byteLength);
      return slots.map((slot) => this.getDirtyRanges(slot));
    }
    let offset = this.originByteOffset;
    let length = this.originByteLength;
    if (typeof byteOffsetOrOptions === 'number') {
      offset = requireNonNegativeInt(byteOffsetOrOptions, 'originByteOffset');
      length = byteLength !== undefined
        ? requireNonNegativeInt(byteLength, 'originByteLength')
        : this.originByteLength;
    } else if (byteOffsetOrOptions && typeof byteOffsetOrOptions === 'object') {
      if (byteOffsetOrOptions.byteOffset !== undefined) offset = requireNonNegativeInt(byteOffsetOrOptions.byteOffset, 'originByteOffset');
      else if (byteOffsetOrOptions.offset !== undefined) offset = requireNonNegativeInt(byteOffsetOrOptions.offset, 'originByteOffset');
      if (byteOffsetOrOptions.byteLength !== undefined) length = requireNonNegativeInt(byteOffsetOrOptions.byteLength, 'originByteLength');
      else if (byteOffsetOrOptions.length !== undefined) length = requireNonNegativeInt(byteOffsetOrOptions.length, 'originByteLength');
    }
    return this.markInstanceFieldDirty(instanceSlotOrSlots, offset, length);
  }

  markSlotDirty(instanceSlot) {
    return this.markInstanceFieldDirty(instanceSlot, 0, this.strideBytes);
  }

  clearSlotDirty(instanceSlot) {
    requireNonNegativeInt(instanceSlot, 'instanceSlot');
    if (this._dirty.delete(instanceSlot)) this._revision += 1;
    return this;
  }

  getDirtyRanges(instanceSlot) {
    requireNonNegativeInt(instanceSlot, 'instanceSlot');
    const ranges = this._dirty.get(instanceSlot);
    return ranges ? ranges.map(([s, e]) => [s, e]) : [];
  }

  getDirtyRangesBySlot() {
    const out = new Map();
    const keys = Array.from(this._dirty.keys()).sort((a, b) => a - b);
    for (const slot of keys) {
      out.set(slot, this._dirty.get(slot).map(([s, e]) => [s, e]));
    }
    return out;
  }

  dirtyRangesBySlot() {
    return this.getDirtyRangesBySlot();
  }

  snapshotDirtyRanges() {
    return this.getDirtyRangesBySlot();
  }

  buildUploadBatches(dirtyRangesBySlot, options = {}) {
    const source = dirtyRangesBySlot === undefined ? this.getDirtyRangesBySlot() : dirtyRangesBySlot;
    return buildUploadBatches(source, {
      strideBytes: this.strideBytes,
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolBaseByteOffset,
      maxMergeGapBytes: this.maxMergeGapBytes,
      ...options,
    });
  }

  peekUploads(options = {}) {
    return this.buildUploadBatches(undefined, options);
  }

  buildCurrentUploads(options = {}) {
    return this.peekUploads(options);
  }

  lastBuildStats() {
    return this.peekUploads().stats;
  }

  consumeUploads(options = {}) {
    if (typeof options === 'number') options = { maxMergeGapBytes: options };
    const dirty = this.getDirtyRangesBySlot();
    const hadMarks = this._markCount;
    const markedBytes = this._markedBytesTotal;
    const batches = buildUploadBatches(dirty, {
      strideBytes: this.strideBytes,
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolBaseByteOffset,
      maxMergeGapBytes: options.maxMergeGapBytes !== undefined ? options.maxMergeGapBytes : this.maxMergeGapBytes,
      ...options,
    });
    const uploadBytes = batches.uploadBytes;
    const savedByDedupe = Math.max(0, markedBytes - uploadBytes);
    const consumedStats = {
      ...batches.stats,
      markCallsBeforeConsume: hadMarks,
      markedBytesBeforeDedupe: markedBytes,
      savedByDedupeBytes: savedByDedupe,
      totalSavedBytes: batches.stats.savedVsPoolBytes + savedByDedupe,
      savedCalls: Math.max(0, hadMarks - batches.length),
    };
    attachHidden(batches, 'stats', Object.freeze(consumedStats));
    this._dirty.clear();
    this._markCount = 0;
    this._markedBytesTotal = 0;
    if (dirty.size > 0 || hadMarks > 0) this._revision += 1;
    return batches;
  }

  clear() {
    this._dirty.clear();
    this._markCount = 0;
    this._markedBytesTotal = 0;
    this._revision += 1;
    return this;
  }
}

export function createUploadTracker(strideBytes = DEFAULT_STRIDE_BYTES, options = {}) {
  return new UploadTracker(strideBytes, options);
}
