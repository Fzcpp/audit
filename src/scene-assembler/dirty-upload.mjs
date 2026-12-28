// Fixed-pool dirty byte tracker and upload batch planner for audit VecInstance/TexInstance slots.
// Pure JS, browser-safe (no node:* imports, no DOM/window globals, no WebGL calls).
// Coordinate convention: fieldByteOffset / byteOffset are relative to the start of ONE instance
// slot block (docs/02 §5.1/§7.2). slotStart/slotCount identify contiguous pool slots sharing
// the same instance-relative [byteOffset, byteOffset + byteLength) upload span.

export const DEFAULT_STRIDE_BYTES = 208;
export const DEFAULT_MAX_MERGE_GAP_BYTES = 64;
export const VEC_MAT_T_BYTE_OFFSET = 32;
export const VEC_ORIGIN_BYTE_LENGTH = 8;

function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${describeValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${describeValue(value)}`);
  }
  return value;
}

function readProp(obj, key, label) {
  try {
    return obj[key];
  } catch {
    throw new TypeError(`${label}: unreadable property ${describeValue(key)}`);
  }
}

function getIteratorFn(obj) {
  try {
    return obj[Symbol.iterator];
  } catch {
    return undefined;
  }
}

const BUILD_OPTION_KEYS = [
  'maxMergeGapBytes', 'strideBytes', 'slotSpan',
  'poolBaseByteOffset', 'baseByteOffset', 'poolByteLength',
];
const TRACKER_OPTION_KEYS = [
  'strideBytes', 'maxMergeGapBytes', 'slotSpan', 'poolBaseByteOffset',
  'originByteOffset', 'originOffset', 'originByteLength', 'originLength',
];

function snapshotOptions(options, keys, label, allowNumberShorthand) {
  if (allowNumberShorthand && typeof options === 'number') {
    return { maxMergeGapBytes: options };
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${label}: options must be an object`);
  }
  const out = {};
  for (const key of keys) {
    const value = readProp(options, key, label);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function isTypedArray(value) {
  return value != null && ArrayBuffer.isView(value) && typeof value.length === 'number';
}

function readOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    throw new TypeError(`range: unreadable property ${describeValue(key)}`);
  }
}

function isRangeObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isTypedArray(value)) return false;
  return readOwn(value, 'start') !== undefined || readOwn(value, 'end') !== undefined
    || readOwn(value, 'byteOffset') !== undefined || readOwn(value, 'byteLength') !== undefined
    || readOwn(value, 'offset') !== undefined || readOwn(value, 'length') !== undefined
    || readOwn(value, 'startByte') !== undefined || readOwn(value, 'endByte') !== undefined;
}

function readRangeBounds(raw, label) {
  let start;
  let end;
  if (Array.isArray(raw)) {
    let len;
    try { len = raw.length; } catch { throw new TypeError(`${label}: unreadable range length`); }
    if (typeof len !== 'number' || len < 2) throw new RangeError(`${label}: range tuple requires [start, end]`);
    try {
      start = raw[0];
      end = raw[1];
    } catch {
      throw new TypeError(`${label}: unreadable range tuple element`);
    }
  } else if (isTypedArray(raw)) {
    let len;
    try { len = raw.length; } catch { throw new TypeError(`${label}: unreadable range length`); }
    if (typeof len !== 'number' || len < 2) throw new RangeError(`${label}: range tuple requires [start, end]`);
    start = raw[0];
    end = raw[1];
  } else if (raw && typeof raw === 'object') {
    const vStart = readOwn(raw, 'start');
    const vEnd = readOwn(raw, 'end');
    const vByteOffset = readOwn(raw, 'byteOffset');
    const vByteLength = readOwn(raw, 'byteLength');
    const vOffset = readOwn(raw, 'offset');
    const vLength = readOwn(raw, 'length');
    const vStartByte = readOwn(raw, 'startByte');
    const vEndByte = readOwn(raw, 'endByte');
    if (vStart !== undefined || vEnd !== undefined) {
      start = vStart;
      end = vEnd;
    } else if (vByteOffset !== undefined || vByteLength !== undefined) {
      start = requireNonNegativeInt(vByteOffset, `${label}.start`);
      const bl = requireNonNegativeInt(vByteLength, `${label}.byteLength`);
      end = start + bl;
      if (!Number.isSafeInteger(end)) throw new RangeError(`${label}.end: expected non-negative integer, got ${describeValue(end)}`);
    } else if (vOffset !== undefined || vLength !== undefined) {
      start = requireNonNegativeInt(vOffset, `${label}.start`);
      const ln = requireNonNegativeInt(vLength, `${label}.length`);
      end = start + ln;
      if (!Number.isSafeInteger(end)) throw new RangeError(`${label}.end: expected non-negative integer, got ${describeValue(end)}`);
    } else if (vStartByte !== undefined || vEndByte !== undefined) {
      start = vStartByte;
      end = vEndByte;
    }
  }
  start = requireNonNegativeInt(start, `${label}.start`);
  end = requireNonNegativeInt(end, `${label}.end`);
  if (end < start) throw new RangeError(`${label}: end ${end} < start ${start}`);
  return [start, end];
}

// Merge [start, end) intervals. Intervals merge when they overlap, touch (gap <= 0),
// or are separated by at most maxGapBytes (gap <= maxGapBytes, default 0 for strict adjacency).
export function mergeByteRanges(ranges, maxGapBytes = 0) {
  requireNonNegativeInt(maxGapBytes, 'maxGapBytes');
  if (ranges == null) return [];
  if (typeof ranges === 'string' || typeof getIteratorFn(ranges) !== 'function') {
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
  if (Array.isArray(input)) {
    let len;
    try { len = input.length; } catch { throw new TypeError(`${label}: unreadable ranges length`); }
    if (len === 2) {
      let first;
      let second;
      try {
        first = input[0];
        second = input[1];
      } catch {
        throw new TypeError(`${label}: unreadable range tuple element`);
      }
      if (typeof first === 'number' && typeof second === 'number') {
        return [[requireNonNegativeInt(first, `${label}.start`), requireNonNegativeInt(second, `${label}.end`)]];
      }
    }
    try {
      return Array.from(input);
    } catch {
      throw new TypeError(`${label}: unreadable ranges`);
    }
  }
  if (isTypedArray(input)) {
    let len;
    try { len = input.length; } catch { throw new TypeError(`${label}: unreadable ranges length`); }
    if (len === 2) {
      return [[requireNonNegativeInt(input[0], `${label}.start`), requireNonNegativeInt(input[1], `${label}.end`)]];
    }
    const out = [];
    for (let i = 0; i < len; i += 1) out.push(input[i]);
    return out;
  }
  if (typeof getIteratorFn(input) === 'function') return Array.from(input);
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
    || (typeof dirtyRangesBySlot === 'object' && typeof getIteratorFn(dirtyRangesBySlot) === 'function')) {
    for (const item of dirtyRangesBySlot) {
      if (Array.isArray(item)) {
        let len;
        try { len = item.length; } catch { throw new TypeError('dirtyRangesBySlot: unreadable entry length'); }
        let e0;
        let e1;
        let e2;
        try {
          e0 = len > 0 ? item[0] : undefined;
          e1 = len > 1 ? item[1] : undefined;
          e2 = len > 2 ? item[2] : undefined;
        } catch {
          throw new TypeError('dirtyRangesBySlot: unreadable tuple entry');
        }
        if (len >= 3 && typeof e0 === 'number' && typeof e1 === 'number' && typeof e2 === 'number') {
          put(e0, [[e1, e2]]);
        } else if (len >= 2) {
          put(e0, e1);
        } else {
          throw new TypeError('dirtyRangesBySlot: tuple entries must be [slot, ranges] or [slot, start, end]');
        }
      } else if (item && typeof item === 'object') {
        const vSlotId = readOwn(item, 'slotId');
        const vInstanceSlot = readOwn(item, 'instanceSlot');
        const vSlot = readOwn(item, 'slot');
        const slot = vSlotId !== undefined ? vSlotId
          : (vInstanceSlot !== undefined ? vInstanceSlot : vSlot);
        if (slot === undefined) throw new TypeError('dirtyRangesBySlot: entry requires slotId/instanceSlot');
        const vRanges = readOwn(item, 'ranges');
        const vDirtyRanges = readOwn(item, 'dirtyRanges');
        const vFields = readOwn(item, 'fields');
        let rangesInput;
        if (vRanges !== undefined) rangesInput = vRanges;
        else if (vDirtyRanges !== undefined) rangesInput = vDirtyRanges;
        else if (vFields !== undefined) rangesInput = vFields;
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
    const vSlotId = readOwn(dirtyRangesBySlot, 'slotId');
    const vInstanceSlot = readOwn(dirtyRangesBySlot, 'instanceSlot');
    const vSlot = readOwn(dirtyRangesBySlot, 'slot');
    const singleSlot = vSlotId !== undefined ? vSlotId
      : (vInstanceSlot !== undefined ? vInstanceSlot : vSlot);
    if (singleSlot !== undefined && typeof singleSlot === 'number') {
      const vRanges = readOwn(dirtyRangesBySlot, 'ranges');
      const vDirtyRanges = readOwn(dirtyRangesBySlot, 'dirtyRanges');
      let rangesInput;
      if (vRanges !== undefined) rangesInput = vRanges;
      else if (vDirtyRanges !== undefined) rangesInput = vDirtyRanges;
      else if (isRangeObject(dirtyRangesBySlot)) rangesInput = [dirtyRangesBySlot];
      else rangesInput = [];
      put(requireNonNegativeInt(singleSlot, 'instanceSlot'), rangesInput);
      return bySlot;
    }
    for (const key of Object.keys(dirtyRangesBySlot)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) {
        throw new TypeError(`dirtyRangesBySlot: expected integer slot key, got ${key}`);
      }
      const slot = Number(key);
      let rangesValue;
      try { rangesValue = dirtyRangesBySlot[key]; } catch { throw new TypeError(`dirtyRangesBySlot: unreadable slot ${key}`); }
      put(slot, rangesValue);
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
  const opts = snapshotOptions(options, BUILD_OPTION_KEYS, 'buildUploadBatches', true);
  const maxMergeGapBytes = opts.maxMergeGapBytes !== undefined
    ? requireNonNegativeInt(opts.maxMergeGapBytes, 'maxMergeGapBytes')
    : DEFAULT_MAX_MERGE_GAP_BYTES;
  const strideBytes = opts.strideBytes !== undefined
    ? requirePositiveInt(opts.strideBytes, 'strideBytes')
    : DEFAULT_STRIDE_BYTES;
  const slotSpan = opts.slotSpan !== undefined
    ? requirePositiveInt(opts.slotSpan, 'slotSpan')
    : strideBytes;
  if (slotSpan < strideBytes) throw new RangeError('buildUploadBatches: slotSpan must be >= strideBytes');
  const poolBase = opts.poolBaseByteOffset !== undefined
    ? requireNonNegativeInt(opts.poolBaseByteOffset, 'poolBaseByteOffset')
    : (opts.baseByteOffset !== undefined
      ? requireNonNegativeInt(opts.baseByteOffset, 'baseByteOffset') : 0);
  const poolByteLengthOpt = opts.poolByteLength !== undefined
    ? requireNonNegativeInt(opts.poolByteLength, 'poolByteLength')
    : undefined;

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
  const fullPoolBytes = poolByteLengthOpt !== undefined
    ? poolByteLengthOpt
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
    let opts;
    if (strideBytes !== null && typeof strideBytes === 'object' && !Array.isArray(strideBytes)) {
      opts = snapshotOptions(strideBytes, TRACKER_OPTION_KEYS, 'createUploadTracker', false);
      strideBytes = opts.strideBytes !== undefined ? opts.strideBytes : DEFAULT_STRIDE_BYTES;
    } else {
      opts = snapshotOptions(options, TRACKER_OPTION_KEYS, 'createUploadTracker', false);
    }
    this.strideBytes = requirePositiveInt(strideBytes, 'strideBytes');
    this.maxMergeGapBytes = opts.maxMergeGapBytes !== undefined
      ? requireNonNegativeInt(opts.maxMergeGapBytes, 'maxMergeGapBytes')
      : DEFAULT_MAX_MERGE_GAP_BYTES;
    this.slotSpan = opts.slotSpan !== undefined
      ? requirePositiveInt(opts.slotSpan, 'slotSpan')
      : this.strideBytes;
    if (this.slotSpan < this.strideBytes) {
      throw new RangeError('createUploadTracker: slotSpan must be >= strideBytes');
    }
    this.poolBaseByteOffset = opts.poolBaseByteOffset !== undefined
      ? requireNonNegativeInt(opts.poolBaseByteOffset, 'poolBaseByteOffset') : 0;
    this.originByteOffset = opts.originByteOffset !== undefined
      ? requireNonNegativeInt(opts.originByteOffset, 'originByteOffset')
      : (opts.originOffset !== undefined
        ? requireNonNegativeInt(opts.originOffset, 'originOffset') : VEC_MAT_T_BYTE_OFFSET);
    this.originByteLength = opts.originByteLength !== undefined
      ? requirePositiveInt(opts.originByteLength, 'originByteLength')
      : (opts.originLength !== undefined
        ? requirePositiveInt(opts.originLength, 'originLength') : VEC_ORIGIN_BYTE_LENGTH);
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
    const resolveOrigin = () => {
      let offset = this.originByteOffset;
      let length = this.originByteLength;
      if (typeof byteOffsetOrOptions === 'number') {
        offset = requireNonNegativeInt(byteOffsetOrOptions, 'originByteOffset');
        length = byteLength !== undefined
          ? requireNonNegativeInt(byteLength, 'originByteLength')
          : this.originByteLength;
      } else if (byteOffsetOrOptions === undefined || byteOffsetOrOptions === null) {
        // defaults
      } else if (typeof byteOffsetOrOptions === 'object' && !Array.isArray(byteOffsetOrOptions)) {
        const vByteOffset = readProp(byteOffsetOrOptions, 'byteOffset', 'markOriginDirty');
        const vOffset = readProp(byteOffsetOrOptions, 'offset', 'markOriginDirty');
        const vByteLength = readProp(byteOffsetOrOptions, 'byteLength', 'markOriginDirty');
        const vLength = readProp(byteOffsetOrOptions, 'length', 'markOriginDirty');
        if (vByteOffset !== undefined) offset = requireNonNegativeInt(vByteOffset, 'originByteOffset');
        else if (vOffset !== undefined) offset = requireNonNegativeInt(vOffset, 'originByteOffset');
        if (vByteLength !== undefined) length = requireNonNegativeInt(vByteLength, 'originByteLength');
        else if (vLength !== undefined) length = requireNonNegativeInt(vLength, 'originByteLength');
      } else {
        throw new TypeError('markOriginDirty: byteOffsetOrOptions must be a number, options object, null, or undefined');
      }
      if (offset + length > this.strideBytes) {
        throw new RangeError(
          `markOriginDirty: range [${offset}, ${offset + length}) exceeds strideBytes ${this.strideBytes}`,
        );
      }
      return [offset, length];
    };
    if (Array.isArray(instanceSlotOrSlots) || isTypedArray(instanceSlotOrSlots)) {
      const slots = [];
      if (Array.isArray(instanceSlotOrSlots)) {
        let len;
        try { len = instanceSlotOrSlots.length; } catch { throw new TypeError('markOriginDirty: unreadable slots length'); }
        for (let i = 0; i < len; i += 1) {
          let slot;
          try { slot = instanceSlotOrSlots[i]; } catch { throw new TypeError('markOriginDirty: unreadable slot entry'); }
          slots.push(requireNonNegativeInt(slot, 'instanceSlot'));
        }
      } else {
        let len;
        try { len = instanceSlotOrSlots.length; } catch { throw new TypeError('markOriginDirty: unreadable slots length'); }
        for (let i = 0; i < len; i += 1) slots.push(requireNonNegativeInt(instanceSlotOrSlots[i], 'instanceSlot'));
      }
      const [offset, length] = resolveOrigin();
      for (const slot of slots) {
        if (length > 0) this.markInstanceFieldDirty(slot, offset, length);
        else requireNonNegativeInt(slot, 'instanceSlot');
      }
      return slots.map((slot) => this.getDirtyRanges(slot));
    }
    const [offset, length] = resolveOrigin();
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
    const opts = snapshotOptions(options, BUILD_OPTION_KEYS, 'buildUploadBatches', true);
    return buildUploadBatches(source, {
      strideBytes: this.strideBytes,
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolBaseByteOffset,
      maxMergeGapBytes: this.maxMergeGapBytes,
      ...opts,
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
    const opts = snapshotOptions(options, BUILD_OPTION_KEYS, 'consumeUploads', true);
    const dirty = this.getDirtyRangesBySlot();
    const hadMarks = this._markCount;
    const markedBytes = this._markedBytesTotal;
    const batches = buildUploadBatches(dirty, {
      strideBytes: this.strideBytes,
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolBaseByteOffset,
      maxMergeGapBytes: opts.maxMergeGapBytes !== undefined ? opts.maxMergeGapBytes : this.maxMergeGapBytes,
      ...opts,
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
