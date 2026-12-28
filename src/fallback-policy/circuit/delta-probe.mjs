import { SET_F32, SET_U32, SET_I32, SET_VISIBLE, APPLY_STATE_PATCH } from '../../ir/slots.mjs';

export const PROBE_STRIDE_BYTES = 4;
export const DEFAULT_RING_SIZE = 6;
export const DEFAULT_PROBE_WINDOW_MS = 1000;
export const DEFAULT_PROBE_MAX_L3 = 5;

export const EMPTY_PROBE_RESULT = Object.freeze([]);

const TYPE_SIZES = Object.freeze({
  f32: 4,
  u32: 4,
  i32: 4,
  u16: 2,
  u8: 1,
});

const OPCODE_REGION = Object.freeze({
  [SET_F32]: 'f32',
  [SET_U32]: 'u32',
  [SET_I32]: 'i32',
  [SET_VISIBLE]: 'u16',
});

const REGION_NAMES = Object.freeze(['f32', 'u32', 'i32', 'u16', 'u8']);

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

function describeValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'undefined' || type === 'boolean' || type === 'number' || type === 'bigint') return String(value);
  if (type === 'string') return value.length > 48 ? `'${value.slice(0, 48)}...'` : `'${value}'`;
  if (type === 'symbol') return 'symbol';
  if (type === 'function') return 'function';
  try {
    return Array.isArray(value) ? 'array' : 'object';
  } catch {
    return 'object';
  }
}

function errorMessageOf(err) {
  try {
    if (err && typeof err.message === 'string') return err.message.slice(0, 120);
  } catch {
    // fall through to the generic label below
  }
  return 'unknown error';
}

const OWN_ERROR_MARK = Symbol('deltaProbeOwnError');

function markOwnProbeError(err) {
  try {
    Object.defineProperty(err, OWN_ERROR_MARK, { value: true, configurable: true });
  } catch {
    // A frozen or non-extensible error keeps working; only the marker is lost.
  }
  return err;
}

function ownProbeError(type, message) {
  return markOwnProbeError(new type(message));
}

function isOwnProbeError(err) {
  if (err instanceof TypeError || err instanceof RangeError) {
    try {
      if (err[OWN_ERROR_MARK] === true) return true;
    } catch {
      // A hostile error object whose marker read throws is not treated as own.
    }
  }
  return false;
}

function rethrowAsReadError(err, label, noun) {
  if (isOwnProbeError(err)) throw err;
  const message = `${label}: ${noun} could not be read (${errorMessageOf(err)})`;
  if (err instanceof RangeError) throw ownProbeError(RangeError, message);
  throw ownProbeError(TypeError, message);
}

function assertNonNegInt(value, label) {
  if (!isNonNegInt(value)) {
    throw ownProbeError(RangeError, `${label}: expected non-negative integer, got ${describeValue(value)}`);
  }
}

function normalizeRegion(region) {
  if (region === 'float32' || region === 'f32' || region === 1) return 'f32';
  if (region === 'uint32' || region === 'u32' || region === 2) return 'u32';
  if (region === 'int32' || region === 'i32' || region === 3) return 'i32';
  if (region === 'uint16' || region === 'u16' || region === 4) return 'u16';
  if (region === 'uint8' || region === 'u8' || region === 'byte' || region === 5) return 'u8';
  return null;
}

function normalizeCoordinateSpace(value, fallback = 'instance-block') {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw ownProbeError(RangeError, `coordinateSpace must be 'instance-block' or 'region', got ${describeValue(value)}`);
  }
  const v = value.toLowerCase();
  if (v === 'region' || v === 'region-relative' || v === 'region_relative') return 'region';
  if (v === 'instance-block' || v === 'block' || v === 'block-offset' || v === 'instance_block') return 'instance-block';
  throw ownProbeError(RangeError, `coordinateSpace must be 'instance-block' or 'region', got ${describeValue(value)}`);
}

function normalizeSlotDescriptor(rawInput, index, regions, label) {
  try {
    return parseSlotDescriptor(rawInput, index, regions, label, new Set());
  } catch (err) {
    if (isOwnProbeError(err)) throw err;
    throw ownProbeError(TypeError, `${label}[${index}]: slot descriptor could not be read (${errorMessageOf(err)})`);
  }
}

function parseSlotDescriptor(raw, index, regions, label, seenSpans) {
  if (typeof raw === 'number') {
    assertNonNegInt(raw, `${label}[${index}] byteOffset`);
    if (!isNonNegInt(raw + PROBE_STRIDE_BYTES)) {
      throw ownProbeError(RangeError, `${label}[${index}] span end: expected non-negative integer, got ${describeValue(raw + PROBE_STRIDE_BYTES)}`);
    }
    return { slotId: index, spans: [[raw, raw + PROBE_STRIDE_BYTES, null]] };
  }
  if (typeof raw === 'string') {
    return { slotId: raw, spans: [] };
  }
  if (!raw || typeof raw !== 'object') {
    throw ownProbeError(TypeError, `${label}[${index}]: slot descriptor must be an object, string or byte offset`);
  }

  let slotId;
  try {
    slotId = raw.slotId !== undefined ? raw.slotId : (raw.id !== undefined ? raw.id : index);
  } catch (err) {
    rethrowAsReadError(err, `${label}[${index}]`, 'slot descriptor');
  }
  {
    const knownKeys = ['slotId', 'id', 'name', 'index', 'spans', 'blockOffset', 'contentBlockOffset', 'byteOffset', 'byteLength', 'offset', 'offsetSpace', 'start', 'end', 'size', 'region', 'fieldType', 'type', 'fieldName', 'fieldOffset', 'fieldIndex', 'statePatch', 'contentFieldName', 'contentBlockOffset'];
    let keys;
    try {
      keys = Object.keys(raw);
    } catch (err) {
      rethrowAsReadError(err, label + '[' + index + ']', 'slot descriptor');
    }
    let recognized = false;
    for (const key of keys) {
      if (knownKeys.includes(key)) { recognized = true; break; }
    }
    if (!recognized) {
      throw ownProbeError(TypeError, label + '[' + index + ']: slot descriptor must be an object, string or byte offset, got unrecognized object');
    }
  }
  const spans = [];
  const pushSpan = (start, end, region) => {
    assertNonNegInt(start, `${label}[${index}] span start`);
    assertNonNegInt(end, `${label}[${index}] span end`);
    if (end > start) spans.push([start, end, normalizeRegion(region)]);
  };

  let declaredSpans;
  try {
    declaredSpans = Array.isArray(raw.spans) ? raw.spans : null;
  } catch (err) {
    rethrowAsReadError(err, `${label}[${index}]`, 'slot descriptor spans');
  }
  if (declaredSpans && !seenSpans.has(declaredSpans)) {
    seenSpans.add(declaredSpans);
    let declaredSpansLength;
    try {
      declaredSpansLength = declaredSpans.length;
    } catch (err) {
      rethrowAsReadError(err, `${label}[${index}] spans`, 'span entry');
    }
    for (let si = 0; si < declaredSpansLength; si += 1) {
      let sp;
      try {
        sp = declaredSpans[si];
      } catch (err) {
        rethrowAsReadError(err, `${label}[${index}] spans`, 'span entry');
      }
      if (sp == null) continue;
      if (Array.isArray(sp)) {
        let s;
        let e;
        let reg;
        try {
          s = sp[0];
          e = sp[1];
          reg = sp[2];
        } catch (err) {
          rethrowAsReadError(err, `${label}[${index}] spans[${si}]`, 'span entry');
        }
        pushSpan(s, e, reg);
      } else if (typeof sp === 'object') {
        let s;
        let e;
        let reg;
        try {
          s = sp.start;
          e = sp.end;
          reg = sp.region || sp.type;
        } catch (err) {
          rethrowAsReadError(err, `${label}[${index}] spans[${si}]`, 'span entry');
        }
        pushSpan(s, e, reg);
      } else {
        throw ownProbeError(TypeError, `${label}[${index}] spans[${si}]: span entry must be an array or object, got ${describeValue(sp)}`);
      }
    }
  }

  try {
    if (isNonNegInt(raw.blockOffset)) {
      const region = normalizeRegion(raw.fieldType || raw.type || raw.region);
      const size = raw.size !== undefined ? raw.size : (TYPE_SIZES[region] || PROBE_STRIDE_BYTES);
      pushSpan(raw.blockOffset, raw.blockOffset + size, region);
      if (isNonNegInt(raw.contentBlockOffset)) {
        pushSpan(raw.contentBlockOffset, raw.contentBlockOffset + 4, 'u32');
      }
    } else if (isNonNegInt(raw.start) && isNonNegInt(raw.end)) {
      pushSpan(raw.start, raw.end, raw.region || raw.type);
    } else if (isNonNegInt(raw.byteOffset)) {
      const region = normalizeRegion(raw.region || raw.fieldType || raw.type);
      const size = raw.byteLength !== undefined
        ? raw.byteLength
        : (raw.size !== undefined ? raw.size : (TYPE_SIZES[region] || PROBE_STRIDE_BYTES));
      pushSpan(raw.byteOffset, raw.byteOffset + size, region);
    } else if (isNonNegInt(raw.offset)) {
      const region = normalizeRegion(raw.region || raw.fieldType || raw.type) || 'f32';
      const size = raw.byteLength !== undefined ? raw.byteLength : (raw.size !== undefined ? raw.size : (TYPE_SIZES[region] || PROBE_STRIDE_BYTES));
      let regionBase = 0;
      if (raw.offsetSpace !== 'region' && regions) {
        let regionInfo;
        try {
          regionInfo = regions[region];
        } catch (err) {
          rethrowAsReadError(err, label + '[' + index + ']', 'slot descriptor region');
        }
        if (regionInfo) {
          let infoBase;
          try {
            infoBase = regionInfo.base;
          } catch (err) {
            rethrowAsReadError(err, label + '[' + index + ']', 'slot descriptor region');
          }
          regionBase = infoBase || 0;
        }
      }
      const base = regionBase;
      pushSpan(base + raw.offset, base + raw.offset + size, region);
    } else if (isNonNegInt(raw.index)) {
      pushSpan(raw.index * PROBE_STRIDE_BYTES, (raw.index + 1) * PROBE_STRIDE_BYTES, 'f32');
    }
  } catch (err) {
    rethrowAsReadError(err, `${label}[${index}]`, 'slot descriptor');
  }

  return { slotId, spans };
}

function buildAtomicTable(entries, offsetBias = 0) {
  const emptyTable = () => ({
    count: 0,
    start: new Int32Array(0),
    end: new Int32Array(0),
    offsets: new Int32Array([0]),
    slots: new Int32Array(0),
    minByte: 0,
    maxByte: 0,
    directIndex: null,
  });
  if (entries.length === 0) return emptyTable();

  const sortedEntries = entries
    .map((e) => [e[0] - offsetBias, e[1] - offsetBias, e[2]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const pointSet = new Set();
  for (const e of sortedEntries) {
    pointSet.add(e[0]);
    pointSet.add(e[1]);
  }
  const pts = Array.from(pointSet).sort((a, b) => a - b);
  const m = pts.length - 1;
  if (m <= 0) return emptyTable();

  const start = new Int32Array(m);
  const end = new Int32Array(m);
  for (let k = 0; k < m; k += 1) {
    start[k] = pts[k];
    end[k] = pts[k + 1];
  }

  const maxSlot = sortedEntries.reduce((mx, e) => (e[2] > mx ? e[2] : mx), 0);
  const seenStamp = new Uint32Array(maxSlot + 1);
  let stamp = 0;
  const active = [];
  let entryIdx = 0;

  const offsets = new Int32Array(m + 1);
  for (let k = 0; k < m; k += 1) {
    const p = pts[k];
    while (entryIdx < sortedEntries.length && sortedEntries[entryIdx][0] <= p) {
      active.push(sortedEntries[entryIdx]);
      entryIdx += 1;
    }
    let write = 0;
    let cnt = 0;
    stamp += 1;
    for (let j = 0; j < active.length; j += 1) {
      const e = active[j];
      if (e[1] > p) {
        active[write] = e;
        write += 1;
        const slotIdx = e[2];
        if (seenStamp[slotIdx] !== stamp) {
          seenStamp[slotIdx] = stamp;
          cnt += 1;
        }
      }
    }
    active.length = write;
    offsets[k + 1] = offsets[k] + cnt;
  }

  const slots = new Int32Array(offsets[m]);
  entryIdx = 0;
  active.length = 0;
  for (let k = 0; k < m; k += 1) {
    const p = pts[k];
    while (entryIdx < sortedEntries.length && sortedEntries[entryIdx][0] <= p) {
      active.push(sortedEntries[entryIdx]);
      entryIdx += 1;
    }
    let write = 0;
    stamp += 1;
    let cursor = offsets[k];
    for (let j = 0; j < active.length; j += 1) {
      const e = active[j];
      if (e[1] > p) {
        active[write] = e;
        write += 1;
        const slotIdx = e[2];
        if (seenStamp[slotIdx] !== stamp) {
          seenStamp[slotIdx] = stamp;
          slots[cursor] = slotIdx;
          cursor += 1;
        }
      }
    }
    active.length = write;
  }

  const minByte = start[0];
  const maxByte = end[m - 1];
  const byteSpan = maxByte - minByte;
  let directIndex = null;
  if (byteSpan > 0 && byteSpan <= 1048576) {
    directIndex = new Int32Array(byteSpan).fill(-1);
    for (let k = 0; k < m; k += 1) {
      const from = start[k] - minByte;
      const to = end[k] - minByte;
      directIndex.fill(k, from, to);
    }
  }
  return { count: m, start, end, offsets, slots, minByte, maxByte, directIndex };
}

function validateRegionsMap(regions, label) {
  if (regions == null) return null;
  if (typeof regions !== 'object') {
    throw ownProbeError(TypeError, `DirtyProbeLayout: ${label} regions must be an object or null, got ${describeValue(regions)}`);
  }
  let regionKeys;
  try {
    regionKeys = Object.keys(regions);
  } catch (err) {
    rethrowAsReadError(err, 'DirtyProbeLayout', 'regions map');
  }
  for (const key of regionKeys) {
    let info;
    try {
      info = regions[key];
    } catch (err) {
      rethrowAsReadError(err, `DirtyProbeLayout regions.${key}`, 'region info');
    }
    if (info == null) continue;
    if (typeof info !== 'object') {
      throw ownProbeError(TypeError, `DirtyProbeLayout: regions.${key} must be an object or null, got ${describeValue(info)}`);
    }
    let base;
    let bytes;
    let count;
    let size;
    try {
      base = info.base;
      bytes = info.bytes;
      count = info.count;
      size = info.size;
    } catch (err) {
      rethrowAsReadError(err, `DirtyProbeLayout regions.${key}`, 'region info');
    }
    if (base !== undefined && !isNonNegInt(base)) {
      throw ownProbeError(RangeError, `DirtyProbeLayout: regions.${key}.base must be a non-negative integer, got ${describeValue(base)}`);
    }
    if (bytes !== undefined && !isNonNegInt(bytes)) {
      throw ownProbeError(RangeError, `DirtyProbeLayout: regions.${key}.bytes must be a non-negative integer, got ${describeValue(bytes)}`);
    }
    if (count !== undefined && !isNonNegInt(count)) {
      throw ownProbeError(RangeError, `DirtyProbeLayout: regions.${key}.count must be a non-negative integer, got ${describeValue(count)}`);
    }
    if (size !== undefined && !isNonNegInt(size)) {
      throw ownProbeError(RangeError, `DirtyProbeLayout: regions.${key}.size must be a non-negative integer, got ${describeValue(size)}`);
    }
  }
  return regions;
}

function safeIsArray(value, label) {
  try {
    return Array.isArray(value) === true;
  } catch (err) {
    return rethrowAsReadError(err, label, 'value');
  }
}

function safeIsView(value, label) {
  try {
    return ArrayBuffer.isView(value) === true;
  } catch (err) {
    return rethrowAsReadError(err, label, 'value');
  }
}

function safeIsDataView(value) {
  try {
    return value instanceof DataView;
  } catch {
    return false;
  }
}

function safeLengthOf(value, label) {
  try {
    const len = value.length;
    if (!isNonNegInt(len)) {
      throw ownProbeError(RangeError, `${label}: length must be a non-negative integer, got ${describeValue(len)}`);
    }
    return len;
  } catch (err) {
    return rethrowAsReadError(err, label, 'length');
  }
}

function isIntegerKindView(view, label) {
  if (view instanceof Int8Array || view instanceof Uint8Array || view instanceof Uint8ClampedArray
    || view instanceof Int16Array || view instanceof Uint16Array
    || view instanceof Int32Array || view instanceof Uint32Array
    || view instanceof BigInt64Array || view instanceof BigUint64Array) {
    return true;
  }
  const Float16ArrayCtor = typeof Float16Array !== 'undefined' ? Float16Array : null;
  if ((Float16ArrayCtor !== null && view instanceof Float16ArrayCtor) || view instanceof Float32Array || view instanceof Float64Array) {
    return false;
  }
  let byteLength;
  try {
    byteLength = view.byteLength;
  } catch (err) {
    return rethrowAsReadError(err, label, 'typed view');
  }
  let length;
  try {
    length = view.length;
  } catch (err) {
    return rethrowAsReadError(err, label, 'typed view');
  }
  if (!isNonNegInt(byteLength) || byteLength === 0 || !isNonNegInt(length) || length === 0) return false;
  const bytesPerElement = byteLength / length;
  return bytesPerElement === 1 || bytesPerElement === 2 || bytesPerElement === 4 || bytesPerElement === 8;
}

function iteratorMethodOf(value, label) {
  try {
    return value[Symbol.iterator];
  } catch (err) {
    return rethrowAsReadError(err, label, 'iterable');
  }
}

function resolveOut(out, fallbackOut, allowOptionsShorthand) {
  if (out === undefined) return fallbackOut;
  if (out === null) {
    if (allowOptionsShorthand === 'nullable') return out;
    return fallbackOut;
  }
  let isArray;
  try {
    isArray = Array.isArray(out);
  } catch (err) {
    return rethrowAsReadError(err, 'out', 'output buffer');
  }
  if (isArray) return out;
  if (allowOptionsShorthand === true && out && typeof out === 'object' && !safeIsView(out, 'out')) return fallbackOut;
  return out;
}

function assertOutArray(out, label) {
  let isArray;
  try {
    isArray = Array.isArray(out);
  } catch (err) {
    return rethrowAsReadError(err, label, 'out');
  }
  if (!isArray) {
    throw ownProbeError(TypeError, `${label}: out must be an array, got ${describeValue(out)}`);
  }
  safeOutLengthRead(out, label);
  return out;
}

function safeTruncateOut(out, label) {
  try {
    out.length = 0;
  } catch (err) {
    return rethrowAsReadError(err, label, 'out');
  }
}

function safeOutPush(out, value, label) {
  try {
    out.push(value);
  } catch (err) {
    return rethrowAsReadError(err, label, 'out');
  }
}

function safeOutLengthRead(out, label) {
  try {
    return out.length;
  } catch (err) {
    return rethrowAsReadError(err, label, 'out');
  }
}

function safeOutWriteAt(out, index, value, label) {
  try {
    out[index] = value;
  } catch (err) {
    return rethrowAsReadError(err, label, 'out');
  }
}

function resolvePoolBase(options, label) {
  if (options == null) return 0;
  if (typeof options !== 'object') {
    throw ownProbeError(TypeError, `${label}: options must be an object, got ${describeValue(options)}`);
  }
  let raw;
  let hasPool = false;
  let hasBase = false;
  try {
    raw = options.poolByteOffset;
    hasPool = raw !== undefined;
    if (!hasPool) {
      raw = options.baseByteOffset;
      hasBase = raw !== undefined;
    }
  } catch (err) {
    return rethrowAsReadError(err, label, 'options');
  }
  if (!hasPool && !hasBase) return 0;
  if (!isNonNegInt(raw)) {
    throw ownProbeError(RangeError, `${label}: poolByteOffset must be a non-negative integer, got ${describeValue(raw)}`);
  }
  return raw;
}

function resolveOpsPoolBase(options, label) {
  if (options == null) return 0;
  if (typeof options !== 'object') {
    throw ownProbeError(TypeError, `${label}: options must be an object, got ${describeValue(options)}`);
  }
  let raw;
  try {
    if (options.poolByteOffset !== undefined) raw = options.poolByteOffset;
    else if (options.baseByteOffset !== undefined) raw = options.baseByteOffset;
    else if (options.instanceByteOffset !== undefined) raw = options.instanceByteOffset;
    else return 0;
  } catch (err) {
    return rethrowAsReadError(err, label, 'options');
  }
  if (!isNonNegInt(raw)) {
    throw ownProbeError(RangeError, `${label}: poolByteOffset must be a non-negative integer, got ${describeValue(raw)}`);
  }
  return raw;
}

function readRangeItem(item, label) {
  if (item == null) {
    throw ownProbeError(RangeError, label + ': invalid range');
  }
  if (Array.isArray(item)) {
    let st;
    let en;
    try {
      st = item[0];
      en = item[1];
    } catch (err) {
      rethrowAsReadError(err, label, 'range item');
    }
    return [st, en];
  }
  if (typeof item === 'object') {
    let start;
    let startByte;
    let from;
    let end;
    let endByte;
    let to;
    try {
      start = item.start;
      startByte = item.startByte;
      from = item.from;
      end = item.end;
      endByte = item.endByte;
      to = item.to;
    } catch (err) {
      rethrowAsReadError(err, label, 'range item');
    }
    const st = start !== undefined ? start : (startByte !== undefined ? startByte : from);
    const en = end !== undefined ? end : (endByte !== undefined ? endByte : to);
    return [st, en];
  }
  throw ownProbeError(TypeError, label + ': invalid range item');
}

function readMergeInput(ranges, label, poolByteOffset) {
  if (ranges == null) return [];
  const isView = safeIsView(ranges, label);
  if (isView && !safeIsDataView(ranges)) {
    if (!isIntegerKindView(ranges, label)) {
      throw ownProbeError(TypeError, label + ': float typed arrays are not valid ranges; pass integer byte offsets');
    }
    const len = safeLengthOf(ranges, label);
    if ((len & 1) !== 0) throw ownProbeError(RangeError, label + ': flat typed range array length must be even');
    const pairs = [];
    for (let i = 0; i < len; i += 2) {
      let rawS;
      let rawE;
      try {
        rawS = ranges[i];
        rawE = ranges[i + 1];
      } catch (err) {
        rethrowAsReadError(err, label, 'range element');
      }
      if (!isNonNegInt(rawS) || !isNonNegInt(rawE) || rawE < rawS) {
        throw ownProbeError(RangeError, label + ': invalid half-open range [' + describeValue(rawS) + ', ' + describeValue(rawE) + ')');
      }
      const a = Math.max(0, rawS - poolByteOffset);
      const b = rawE - poolByteOffset;
      if (b > a) pairs.push([a, b]);
    }
    return pairs;
  }
  let isArr;
  try {
    isArr = Array.isArray(ranges);
  } catch (err) {
    return rethrowAsReadError(err, label, 'ranges');
  }
  const pairs = [];
  if (isArr) {
    let len;
    try {
      len = ranges.length;
    } catch (err) {
      return rethrowAsReadError(err, label, 'ranges length');
    }
    if (!isNonNegInt(len)) {
      throw ownProbeError(RangeError, label + ': invalid range');
    }
    let flatNumeric = len > 0;
    if (flatNumeric) {
      for (let i = 0; i < len; i += 1) {
        let value;
        try {
          value = ranges[i];
        } catch (err) {
          rethrowAsReadError(err, label, 'range item');
        }
        if (typeof value !== 'number') { flatNumeric = false; break; }
      }
    }
    if (flatNumeric) {
      if ((len & 1) !== 0) throw ownProbeError(RangeError, label + ': invalid range');
      for (let i = 0; i < len; i += 2) {
        let rawS;
        let rawE;
        try {
          rawS = ranges[i];
          rawE = ranges[i + 1];
        } catch (err) {
          rethrowAsReadError(err, label, 'range item');
        }
        if (!isNonNegInt(rawS) || !isNonNegInt(rawE) || rawE < rawS) {
          throw ownProbeError(RangeError, label + ': invalid half-open range [' + describeValue(rawS) + ', ' + describeValue(rawE) + ')');
        }
        const a = Math.max(0, rawS - poolByteOffset);
        const b = rawE - poolByteOffset;
        if (b > a) pairs.push([a, b]);
      }
      return pairs;
    }
    for (let i = 0; i < len; i += 1) {
      let item;
      try {
        item = ranges[i];
      } catch (err) {
        rethrowAsReadError(err, label, 'range item');
      }
      const se = readRangeItem(item, label);
      const st = se[0];
      const en = se[1];
      if (!isNonNegInt(st) || !isNonNegInt(en) || en < st) throw ownProbeError(RangeError, label + ': invalid range');
      const a = Math.max(0, st - poolByteOffset);
      const b = en - poolByteOffset;
      if (b > a) pairs.push([a, b]);
    }
    return pairs;
  }
  let iterable;
  try {
    iterable = ranges[Symbol.iterator];
  } catch (err) {
    return rethrowAsReadError(err, label, 'ranges');
  }
  if (typeof iterable !== 'function') {
    throw ownProbeError(TypeError, label + ': ranges must be an array, typed array or iterable of ranges');
  }
  try {
    for (const item of ranges) {
      const se = readRangeItem(item, label);
      const st = se[0];
      const en = se[1];
      if (!isNonNegInt(st) || !isNonNegInt(en) || en < st) throw ownProbeError(RangeError, label + ': invalid range');
      const a = Math.max(0, st - poolByteOffset);
      const b = en - poolByteOffset;
      if (b > a) pairs.push([a, b]);
    }
  } catch (err) {
    if (isOwnProbeError(err)) throw err;
    rethrowAsReadError(err, label, 'ranges');
  }
  return pairs;
}


export class DirtyProbeLayout {
  constructor(descriptor = {}) {
    if (!descriptor || typeof descriptor !== 'object') {
      throw ownProbeError(TypeError, 'DirtyProbeLayout: descriptor must be an object');
    }
    let template;
    let templateId;
    let regionsRaw;
    let rawSlots;
    let coordRaw;
    let slotKeyRaw;
    let slotIdsArr = null;
    let slotIdsLength = 0;
    try {
      template = descriptor.template || null;
      templateId = descriptor.templateId || (template && template.templateId) || null;
      regionsRaw = descriptor.regions || (template && template.regions) || null;
      rawSlots = descriptor.slots || descriptor.slotTable || descriptor.descriptors;
      if (!rawSlots && template) rawSlots = template.slots;
      coordRaw = descriptor.coordinateSpace || descriptor.offsetSpace;
      slotKeyRaw = descriptor.slotKey;
      if (safeIsArray(descriptor.slotIds, 'DirtyProbeLayout descriptor.slotIds')) {
        slotIdsArr = descriptor.slotIds;
        slotIdsLength = slotIdsArr.length;
      }
      if (!rawSlots) {
        let fieldsIsArray = false;
        try {
          fieldsIsArray = Array.isArray(descriptor.fields) === true;
        } catch (err) {
          rethrowAsReadError(err, 'DirtyProbeLayout descriptor.fields', 'value');
        }
        if (fieldsIsArray) rawSlots = descriptor.fields;
      }
    } catch (err) {
      rethrowAsReadError(err, 'DirtyProbeLayout', 'descriptor');
    }
    this.templateId = templateId;
    this.regions = validateRegionsMap(regionsRaw, 'descriptor');
    if (!Array.isArray(rawSlots)) {
      throw ownProbeError(TypeError, 'DirtyProbeLayout: slots, fields or template.slots array is required');
    }

    this.coordinateSpace = normalizeCoordinateSpace(coordRaw, 'instance-block');
    this.slotKey = slotKeyRaw || 'index';
    let slotCountRaw;
    try {
      slotCountRaw = rawSlots.length;
    } catch (err) {
      rethrowAsReadError(err, 'DirtyProbeLayout slots', 'slot count');
    }
    if (!isNonNegInt(slotCountRaw)) {
      throw ownProbeError(RangeError, `DirtyProbeLayout: slot count must be a non-negative integer, got ${describeValue(slotCountRaw)}`);
    }
    this.slotCount = slotCountRaw;
    this.slots = new Array(this.slotCount);
    for (let i = 0; i < this.slotCount; i += 1) {
      let s;
      try {
        s = rawSlots[i];
      } catch (err) {
        rethrowAsReadError(err, `DirtyProbeLayout slots[${i}]`, 'slot descriptor');
      }
      if (s == null) {
        throw ownProbeError(TypeError, `DirtyProbeLayout[${i}]: slot descriptor must be an object, string or byte offset, got ${describeValue(s)}`);
      }
      const norm = normalizeSlotDescriptor(s, i, this.regions, 'DirtyProbeLayout');
      let slotName;
      let nameReadOk = false;
      if (s && typeof s === 'object') {
        try {
          nameReadOk = true;
          slotName = s.name;
        } catch (err) {
          rethrowAsReadError(err, `DirtyProbeLayout slots[${i}]`, 'slot name');
        }
      }
      if (!slotIdsArr && this.slotKey === 'name' && nameReadOk && typeof slotName === 'string') {
        norm.slotId = slotName;
      }
      if (slotIdsArr && i < slotIdsLength) {
        let overrideId;
        try {
          overrideId = slotIdsArr[i];
        } catch (err) {
          rethrowAsReadError(err, `DirtyProbeLayout slotIds[${i}]`, 'slot id');
        }
        norm.slotId = overrideId;
      }
      if (this.regions) {
        for (let si = 0; si < norm.spans.length; si += 1) {
          const sp = norm.spans[si];
          if (sp[2]) continue;
          for (const rName of REGION_NAMES) {
            const rInfo = this.regions[rName];
            if (!rInfo) continue;
            const rb = rInfo.base || 0;
            const rBytes = isNonNegInt(rInfo.bytes) ? rInfo.bytes : (isNonNegInt(rInfo.count) ? rInfo.count * (isNonNegInt(rInfo.size) ? rInfo.size : 4) : 0);
            if (rBytes > 0 && sp[0] >= rb && sp[1] <= rb + rBytes) {
              sp[2] = rName;
              break;
            }
          }
        }
      }
      this.slots[i] = norm;
    }

    const allEntries = [];
    for (let s = 0; s < this.slots.length; s += 1) {
      for (const [start, end] of this.slots[s].spans) {
        allEntries.push([start, end, s]);
      }
    }
    this._allTable = buildAtomicTable(allEntries);

    this._byRegion = {};
    for (const region of REGION_NAMES) {
      const regionEntries = [];
      for (let s = 0; s < this.slots.length; s += 1) {
        for (const [start, end, reg] of this.slots[s].spans) {
          if (reg === region) regionEntries.push([start, end, s]);
        }
      }
      const rb = this.regions && this.regions[region] ? (this.regions[region].base || 0) : 0;
      this._byRegion[region] = buildAtomicTable(regionEntries, rb);
    }

    this._seen = new Uint32Array(this.slotCount);
    this._stamp = 0;
    this._rangeCap = 128;
    this._rangeS = new Int32Array(this._rangeCap);
    this._rangeE = new Int32Array(this._rangeCap);
    this._defaultOut = [];
    this._outScratch = new Array(this.slotCount);
    this._slotIds = this.slots.map((x) => x.slotId);
    this._slotIdToIndex = new Map();
    for (let i = 0; i < this.slots.length; i += 1) {
      this._slotIdToIndex.set(this.slots[i].slotId, i);
    }

    this.stats = {
      probes: 0,
      binarySearchSteps: 0,
      strideVisits: 0,
      emittedSlots: 0,
    };
  }

  resetStats() {
    this.stats.probes = 0;
    this.stats.binarySearchSteps = 0;
    this.stats.strideVisits = 0;
    this.stats.emittedSlots = 0;
    return this.stats;
  }

  _nextStamp() {
    this._stamp = (this._stamp + 1) >>> 0;
    if (this._stamp === 0) {
      this._seen.fill(0);
      this._stamp = 1;
    }
    return this._stamp;
  }

  _emitSlot(slotIdx, out) {
    if (this._seen[slotIdx] === this._stamp) return;
    this._seen[slotIdx] = this._stamp;
    safeOutPush(out, this.slots[slotIdx].slotId, 'collect out');
    this.stats.emittedSlots += 1;
  }

  _queryAtomic(table, qStart, qEnd, out) {
    if (qEnd <= qStart || table.count === 0) return;
    const end = table.end;
    const n = table.count;
    let lo = 0;
    let steps = 0;
    const direct = table.directIndex;
    if (direct !== null && qStart >= table.minByte && qStart < table.maxByte) {
      lo = direct[qStart - table.minByte];
      steps = 1;
    } else {
      let hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        steps += 1;
        if (end[mid] <= qStart) lo = mid + 1;
        else hi = mid;
      }
    }
    this.stats.binarySearchSteps += steps;
    const start = table.start;
    const offsets = table.offsets;
    const slots = table.slots;
    const seen = this._seen;
    const stamp = this._stamp;
    let visits = 0;
    let emitted = 0;
    for (let i = lo; i < n && start[i] < qEnd; i += 1) {
      visits += 1;
      for (let j = offsets[i], je = offsets[i + 1]; j < je; j += 1) {
        const slotIdx = slots[j];
        if (seen[slotIdx] !== stamp) {
          seen[slotIdx] = stamp;
          safeOutPush(out, this.slots[slotIdx].slotId, 'collectFromSlotOps');
          emitted += 1;
        }
      }
    }
    this.stats.strideVisits += visits;
    this.stats.emittedSlots += emitted;
  }


  _ensureRangeCapacity(needed) {
    if (needed <= this._rangeCap) return;
    let cap = this._rangeCap;
    while (cap < needed) cap *= 2;
    this._rangeS = new Int32Array(cap);
    this._rangeE = new Int32Array(cap);
    this._rangeCap = cap;
  }

  _readAndMergeRanges(ranges, label, poolByteOffset = 0) {
    if (ranges == null) return 0;
    if (typeof ranges === 'string') {
      throw ownProbeError(TypeError, label + ': HTML/tree string signatures are forbidden; pass dirtyRanges');
    }
    const pairs = readMergeInput(ranges, label, poolByteOffset);
    return this._mergePairsToScratch(pairs);
  }

  _sortAndMergeSimple(m) {
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    if (m > 1) {
      for (let i = 1; i < m; i += 1) {
        const s = sArr[i], e = eArr[i];
        let j = i - 1;
        while (j >= 0 && (sArr[j] > s || (sArr[j] === s && eArr[j] > e))) {
          sArr[j + 1] = sArr[j];
          eArr[j + 1] = eArr[j];
          j -= 1;
        }
        sArr[j + 1] = s;
        eArr[j + 1] = e;
      }
    }
    let w = 0, cs = 0, ce = 0;
    for (let i = 0; i < m; i += 1) {
      const a = sArr[i], b = eArr[i];
      if (b <= a) continue;
      if (w === 0) { cs = a; ce = b; w = 1; }
      else if (a <= ce) { if (b > ce) ce = b; }
      else { sArr[w - 1] = cs; eArr[w - 1] = ce; cs = a; ce = b; w += 1; }
    }
    if (w > 0) { sArr[w - 1] = cs; eArr[w - 1] = ce; }
    return w;
  }

  _mergePairsToScratch(pairs) {
    pairs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    this._ensureRangeCapacity(pairs.length);
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    let w = 0, cs = 0, ce = 0;
    for (let i = 0; i < pairs.length; i += 1) {
      const a = pairs[i][0], b = pairs[i][1];
      if (w === 0) { cs = a; ce = b; w = 1; }
      else if (a <= ce) { if (b > ce) ce = b; }
      else { sArr[w - 1] = cs; eArr[w - 1] = ce; cs = a; ce = b; w += 1; }
    }
    if (w > 0) { sArr[w - 1] = cs; eArr[w - 1] = ce; }
    return w;
  }

  _appendRanges(ranges, table, out, reuseStamp = false, poolByteOffset = 0) {
    assertOutArray(out, 'collectFromDirtyRanges');
    const m = this._readAndMergeRanges(ranges, 'collectFromDirtyRanges', poolByteOffset);
    if (m === 0) { safeTruncateOut(out, 'collectFromDirtyRanges'); return out; }
    if (!reuseStamp) this._nextStamp();
    return this._appendMergedRanges(table, out, m, reuseStamp);
  }

  _appendMergedRanges(table, out, m, reuseStamp = false) {
    if (m === 0) return out;
    if (!reuseStamp) this._nextStamp();
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    const n = table.count;
    const start = table.start;
    const end = table.end;
    const offsets = table.offsets;
    const slots = table.slots;
    const direct = table.directIndex;
    const minByte = table.minByte;
    const maxByte = table.maxByte;
    const seen = this._seen;
    const stamp = this._stamp;
    const slotIds = this._slotIds;
    const scratch = this._outScratch;
    let steps = 0;
    let visits = 0;
    let emitted = 0;
    let w = 0;

    for (let r = 0; r < m; r += 1) {
      const qStart = sArr[r];
      const qEnd = eArr[r];
      if (qEnd <= qStart) continue;
      let i = 0;
      if (direct !== null && qStart >= minByte && qStart < maxByte) {
        i = direct[qStart - minByte];
        steps += 1;
      } else {
        let lo = 0;
        let hi = n;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          steps += 1;
          if (end[mid] <= qStart) lo = mid + 1;
          else hi = mid;
        }
        i = lo;
      }
      for (; i < n; i += 1) {
        if (start[i] >= qEnd) break;
        visits += 1;
        const jEnd = offsets[i + 1];
        for (let j = offsets[i]; j < jEnd; j += 1) {
          const slotIdx = slots[j];
          if (seen[slotIdx] !== stamp) {
            seen[slotIdx] = stamp;
            scratch[w] = slotIds[slotIdx];
            w += 1;
            emitted += 1;
          }
        }
      }
    }
    let baseLen = 0;
    if (reuseStamp) {
      baseLen = safeOutLengthRead(out, 'collect out');
    }
    for (let k = 0; k < w; k += 1) safeOutWriteAt(out, baseLen + k, scratch[k], 'collect out');
    try {
      out.length = baseLen + w;
    } catch (err) {
      rethrowAsReadError(err, 'collect out', 'out');
    }
    this.stats.binarySearchSteps += steps;
    this.stats.strideVisits += visits;
    this.stats.emittedSlots += emitted;
    return out;
  }

  collectFromDirtyRanges(dirtyRanges, out = this._defaultOut, options = undefined) {
    let resolvedOut = out;
    let resolvedOptions = options;
    if (resolvedOut !== undefined && resolvedOut !== null && !Array.isArray(resolvedOut)
      && typeof resolvedOut === 'object' && !safeIsView(resolvedOut, 'collectFromDirtyRanges out')
      && resolvedOptions === undefined) {
      resolvedOptions = resolvedOut;
      resolvedOut = this._defaultOut;
    } else {
      resolvedOut = resolveOut(resolvedOut, this._defaultOut, 'nullable');
    }
    assertOutArray(resolvedOut, 'collectFromDirtyRanges');
    this.stats.probes += 1;
    safeTruncateOut(resolvedOut, 'collectFromDirtyRanges');
    if (dirtyRanges == null) return resolvedOut;
    let dirtyIsArray;
    try {
      dirtyIsArray = Array.isArray(dirtyRanges);
    } catch (err) {
      rethrowAsReadError(err, 'collectFromDirtyRanges ranges', 'ranges');
    }
    if (dirtyIsArray) {
      let len;
      try {
        len = dirtyRanges.length;
      } catch (err) {
        rethrowAsReadError(err, 'collectFromDirtyRanges ranges', 'ranges length');
      }
      if (len === 0) return resolvedOut;
      if (!isNonNegInt(len)) throw ownProbeError(RangeError, 'collectFromDirtyRanges: invalid range');
    } else if (safeIsView(dirtyRanges, 'collectFromDirtyRanges ranges')) {
      if (safeLengthOf(dirtyRanges, 'collectFromDirtyRanges ranges') === 0) return resolvedOut;
    }
    const base = resolvePoolBase(resolvedOptions, 'collectFromDirtyRanges');
    return this._appendRanges(dirtyRanges, this._allTable, resolvedOut, false, base);
  }
  collectFromRegionRanges(region, ranges, out = this._defaultOut) {
    const target = resolveOut(out, this._defaultOut, 'nullable');
    assertOutArray(target, 'collectFromRegionRanges');
    this.stats.probes += 1;
    safeTruncateOut(target, 'collectFromRegionRanges');
    const norm = normalizeRegion(region);
    if (!norm || ranges == null) return target;
    return this._appendRanges(ranges, this._byRegion[norm], target, false, 0);
  }
  collectFromRegionRangesMap(map, out = this._defaultOut) {
    const target = resolveOut(out, this._defaultOut, 'nullable');
    assertOutArray(target, 'collectFromRegionRangesMap');
    this.stats.probes += 1;
    safeTruncateOut(target, 'collectFromRegionRangesMap');
    if (!map || typeof map !== 'object') return target;
    let keys;
    try {
      keys = Object.keys(map);
    } catch (err) {
      rethrowAsReadError(err, 'collectFromRegionRangesMap map', 'region ranges map');
    }
    this._nextStamp();
    for (const region of keys) {
      const norm = normalizeRegion(region);
      if (!norm) continue;
      let ranges;
      try {
        ranges = map[region];
      } catch (err) {
        rethrowAsReadError(err, 'collectFromRegionRangesMap map.' + region, 'region ranges');
      }
      if (ranges == null) continue;
      let rangesIsArray;
      try {
        rangesIsArray = Array.isArray(ranges);
      } catch (err) {
        rethrowAsReadError(err, 'collectFromRegionRangesMap map.' + region, 'region ranges');
      }
      if (rangesIsArray) {
        let len;
        try {
          len = ranges.length;
        } catch (err) {
          rethrowAsReadError(err, 'collectFromRegionRangesMap map.' + region, 'region ranges');
        }
        if (len === 0) continue;
      } else if (safeIsView(ranges, 'collectFromRegionRangesMap map.' + region)) {
        if (safeLengthOf(ranges, 'collectFromRegionRangesMap map.' + region) === 0) continue;
      }
      const m = this._readAndMergeRanges(ranges, 'collectFromRegionRanges', 0);
      this._appendMergedRanges(this._byRegion[norm], target, m, true);
    }
    return target;
  }
  collectFromSlotIndices(slotIndices, out = this._defaultOut) {
    const target = resolveOut(out, this._defaultOut, 'nullable');
    assertOutArray(target, 'collectFromSlotIndices');
    this.stats.probes += 1;
    safeTruncateOut(target, 'collectFromSlotIndices');
    if (slotIndices == null) return target;
    if (typeof slotIndices === 'string') {
      throw ownProbeError(TypeError, 'collectFromSlotIndices: expected an iterable of slot indices');
    }
    const iterator = iteratorMethodOf(slotIndices, 'collectFromSlotIndices input');
    if (typeof iterator !== 'function') {
      throw ownProbeError(TypeError, 'collectFromSlotIndices: expected an iterable of slot indices');
    }
    return this._appendSlotIndicesOnly(slotIndices, target);
  }
  collectFromSlotOps(ops, out = this._defaultOut, options = undefined) {
    let resolvedOut = out;
    let resolvedOptions = options;
    if (resolvedOut !== undefined && resolvedOut !== null && !Array.isArray(resolvedOut)
      && typeof resolvedOut === 'object' && !safeIsView(resolvedOut, 'collectFromSlotOps out')) {
      resolvedOptions = resolvedOut;
      resolvedOut = this._defaultOut;
    } else {
      resolvedOut = resolveOut(resolvedOut, this._defaultOut, 'nullable');
    }
    assertOutArray(resolvedOut, 'collectFromSlotOps');
    const opts = resolvedOptions || {};
    if (typeof opts !== 'object') {
      throw ownProbeError(TypeError, 'collectFromSlotOps: options must be an object, got ' + describeValue(opts));
    }
    let optSpaceRaw;
    try {
      optSpaceRaw = opts.coordinateSpace;
    } catch (err) {
      rethrowAsReadError(err, 'collectFromSlotOps options', 'options');
    }
    const space = optSpaceRaw !== undefined
      ? normalizeCoordinateSpace(optSpaceRaw)
      : (this.coordinateSpace === 'region' ? 'region' : 'region');
    const poolByteOffset = resolveOpsPoolBase(opts, 'collectFromSlotOps');

    this.stats.probes += 1;
    safeTruncateOut(resolvedOut, 'collectFromSlotOps');
    if (ops == null) return resolvedOut;
    if (typeof ops === 'string') {
      throw ownProbeError(TypeError, 'collectFromSlotOps: expected an iterable of slot ops');
    }
    let opsIsArray;
    try {
      opsIsArray = Array.isArray(ops);
    } catch (err) {
      rethrowAsReadError(err, 'collectFromSlotOps ops', 'ops');
    }
    let opsIsView = false;
    if (!opsIsArray) {
      opsIsView = safeIsView(ops, 'collectFromSlotOps ops');
    }
    if (!opsIsArray && typeof ops === 'object' && !opsIsView) {
      let batchesVal;
      let batchesFound = false;
      let innerOpsVal;
      let innerOpsFound = false;
      let envelopeSpace;
      let envelopePool;
      let envelopeHasPool = false;
      try {
        batchesVal = ops.batches;
        innerOpsVal = ops.ops;
        envelopeSpace = ops.coordinateSpace;
        envelopePool = ops.poolByteOffset;
        envelopeHasPool = envelopePool !== undefined;
      } catch (err) {
        rethrowAsReadError(err, 'collectFromSlotOps ops envelope', 'ops envelope');
      }
      let batchesIsArray = false;
      let innerIsArray = false;
      try {
        batchesIsArray = Array.isArray(batchesVal);
        innerIsArray = Array.isArray(innerOpsVal);
      } catch (err) {
        rethrowAsReadError(err, 'collectFromSlotOps ops envelope', 'ops envelope');
      }
      batchesFound = batchesIsArray;
      innerOpsFound = innerIsArray;
      if (batchesFound) {
        const perBatch = [];
        for (const batch of batchesVal) {
          this.collectFromSlotOps(batch, perBatch, opts);
          for (let j = 0; j < perBatch.length; j += 1) safeOutPush(resolvedOut, perBatch[j], 'collectFromSlotOps');
          perBatch.length = 0;
        }
        const unique = [];
        const seenIds = new Set();
        const collectedLen = safeOutLengthRead(resolvedOut, 'collectFromSlotOps');
        for (let i = 0; i < collectedLen; i += 1) {
          let item;
          try {
            item = resolvedOut[i];
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotOps', 'out');
          }
          if (!seenIds.has(item)) { seenIds.add(item); unique.push(item); }
        }
        safeTruncateOut(resolvedOut, 'collectFromSlotOps');
        for (let i = 0; i < unique.length; i += 1) safeOutPush(resolvedOut, unique[i], 'collectFromSlotOps');
        return resolvedOut;
      }
      if (innerOpsFound) {
        const batchBase = opts.poolByteOffset !== undefined ? opts.poolByteOffset : 0;
        const innerSpace = envelopeSpace || space;
        const resolvedPoolBase = envelopeHasPool ? envelopePool : batchBase;
        if (!isNonNegInt(resolvedPoolBase)) {
          throw ownProbeError(RangeError, 'collectFromSlotOps: poolByteOffset must be a non-negative integer, got ' + describeValue(resolvedPoolBase));
        }
        return this.collectFromSlotOps(innerOpsVal, resolvedOut, Object.assign({}, opts, {
          poolByteOffset: resolvedPoolBase,
          coordinateSpace: innerSpace,
          batchEnvelope: true,
        }));
      }
    }
    const iterator = iteratorMethodOf(ops, 'collectFromSlotOps ops');
    if (typeof iterator !== 'function') {
      throw ownProbeError(TypeError, 'collectFromSlotOps: expected an iterable of slot ops');
    }
    if (opsIsArray) {
      let opsLength;
      try {
        opsLength = ops.length;
      } catch (err) {
        rethrowAsReadError(err, 'collectFromSlotOps ops', 'ops');
      }
      if (isNonNegInt(opsLength) && opsLength > 0) {
        let first;
        try {
          first = ops[0];
        } catch (err) {
          rethrowAsReadError(err, 'collectFromSlotOps ops[0]', 'batch envelope');
        }
        if (first && typeof first === 'object' && !Array.isArray(first)) {
          let firstOps;
          let firstRegion;
          let firstOpsIsArray = false;
          try {
            firstOps = first.ops;
            firstRegion = first.region;
            firstOpsIsArray = Array.isArray(firstOps);
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotOps ops[0]', 'batch envelope');
          }
          if (firstOpsIsArray && firstRegion !== undefined) {
            this.stats.probes -= 1;
            const unique = [];
            const seenIds = new Set();
            const tmp = [];
            for (let i = 0; i < opsLength; i += 1) {
              let element;
              try {
                element = ops[i];
              } catch (err) {
                rethrowAsReadError(err, 'collectFromSlotOps ops[' + i + ']', 'batch envelope');
              }
              this.collectFromSlotOps(element, tmp, opts);
              for (let j = 0; j < tmp.length; j += 1) {
                if (!seenIds.has(tmp[j])) { seenIds.add(tmp[j]); unique.push(tmp[j]); }
              }
              tmp.length = 0;
            }
            for (let i = 0; i < unique.length; i += 1) safeOutPush(resolvedOut, unique[i], 'collectFromSlotOps');
            this.stats.probes += 1;
            return resolvedOut;
          }
        }
      }
    }
    this._nextStamp();

    let regionBases = null;
    try {
      regionBases = opts.regionBases || this.regions || null;
    } catch (err) {
      rethrowAsReadError(err, 'collectFromSlotOps options.regionBases', 'options');
    }
    void regionBases;

    for (const op of ops) {
      if (!op) continue;
      let code;
      if (Array.isArray(op)) {
        try {
          code = op[0];
        } catch (err) {
          rethrowAsReadError(err, 'collectFromSlotOps op', 'slot op');
        }
      } else if (typeof op === 'object') {
        let opCode;
        let opOpcode;
        let opType;
        try {
          opCode = op.op;
          opOpcode = op.opcode;
          opType = op.type;
        } catch (err) {
          rethrowAsReadError(err, 'collectFromSlotOps op', 'slot op');
        }
        code = opCode !== undefined ? opCode : (opOpcode !== undefined ? opOpcode : opType);
      } else {
        continue;
      }
      if (code === APPLY_STATE_PATCH) {
        let table;
        let base = opts.batchEnvelope ? 0 : poolByteOffset;
        if (Array.isArray(op)) {
          let second;
          let third;
          try {
            second = op[1];
            third = op[2];
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotOps patch op', 'patch op');
          }
          if (second != null && typeof second !== 'number' && typeof second[Symbol.iterator] === 'function') {
            table = second;
          } else {
            if (second !== undefined && second !== null && !isNonNegInt(second)) {
              throw ownProbeError(RangeError, 'collectFromSlotOps: patch base must be a non-negative integer, got ' + describeValue(second));
            }
            base = (second || 0) + base;
            table = third;
          }
        } else {
          let patchTable;
          let patchTableAlt;
          let tableAlt;
          let patchSingle;
          let opBaseRaw;
          try {
            patchTable = op.patches;
            patchTableAlt = op.patchTable;
            tableAlt = op.table;
            patchSingle = op.patch;
            if (op.baseByteOffset !== undefined) opBaseRaw = op.baseByteOffset;
            else if (op.instanceByteOffset !== undefined) opBaseRaw = op.instanceByteOffset;
            else opBaseRaw = op.byteOffsetInPool || 0;
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotOps patch op', 'patch op');
          }
          table = patchTable || patchTableAlt || tableAlt || patchSingle || [];
          if (opBaseRaw !== undefined && opBaseRaw !== null && !isNonNegInt(opBaseRaw)) {
            throw ownProbeError(RangeError, 'collectFromSlotOps: patch base must be a non-negative integer, got ' + describeValue(opBaseRaw));
          }
          base = (opBaseRaw || 0) + base;
        }
        if (!table || typeof table[Symbol.iterator] !== 'function') continue;
        for (const entry of table) {
          if (entry == null) continue;
          let off;
          let vtRaw;
          if (Array.isArray(entry)) {
            try {
              off = entry[0];
              vtRaw = entry[1];
            } catch (err) {
              rethrowAsReadError(err, 'collectFromSlotOps patch entry', 'patch entry');
            }
          } else if (typeof entry === 'object') {
            let eSlot;
            let eBytePool;
            let eBlock;
            let eByte;
            let eOff;
            let eValueType;
            let eType;
            try {
              eSlot = entry.slotByteOffsetInPool;
              eBytePool = entry.byteOffsetInPool;
              eBlock = entry.blockOffset;
              eByte = entry.byteOffset;
              eOff = entry.offset;
              eValueType = entry.valueType;
              eType = entry.type;
            } catch (err) {
              rethrowAsReadError(err, 'collectFromSlotOps patch entry', 'patch entry');
            }
            off = eSlot !== undefined ? eSlot : (eBytePool !== undefined ? eBytePool : (eBlock !== undefined ? eBlock : (eByte !== undefined ? eByte : eOff)));
            vtRaw = eValueType !== undefined ? eValueType : eType;
          } else {
            continue;
          }
          if (!isNonNegInt(off)) continue;
          const vt = normalizeRegion(vtRaw);
          const sz = TYPE_SIZES[vt] || PROBE_STRIDE_BYTES;
          if (!isNonNegInt(base + off) || !isNonNegInt(base + off + sz)) continue;
          if (space === 'region' && opts.patchOffsetsAreRegionRelative === true) {
            this._queryAtomic(this._byRegion[vt || 'u32'], off, off + sz, resolvedOut);
          } else {
            this._queryAtomic(this._allTable, base + off, base + off + sz, resolvedOut);
          }
        }
      } else {
        const region = OPCODE_REGION[code];
        if (!region) continue;
        let byteOffset;
        if (Array.isArray(op)) {
          try {
            byteOffset = op[1];
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotOps op', 'slot op');
          }
        } else if (typeof op === 'object') {
          let opByteOffset;
          let opOffset;
          let opIndex;
          try {
            opByteOffset = op.byteOffset;
            opOffset = op.offset;
            opIndex = op.index;
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotOps op', 'slot op');
          }
          if (opByteOffset !== undefined) byteOffset = opByteOffset;
          else if (opOffset !== undefined) byteOffset = opOffset;
          else if (opIndex !== undefined) {
            if (!isNonNegInt(opIndex)) continue;
            byteOffset = opIndex * (TYPE_SIZES[region] || 4);
          }
        }
        if (!isNonNegInt(byteOffset)) continue;
        const sz = TYPE_SIZES[region] || PROBE_STRIDE_BYTES;
        if (opts.batchEnvelope) {
          if (!isNonNegInt(poolByteOffset + byteOffset)) continue;
          this._queryAtomic(this._allTable, poolByteOffset + byteOffset, poolByteOffset + byteOffset + sz, resolvedOut);
        } else if (space === 'instance-block') {
          this._queryAtomic(this._allTable, byteOffset, byteOffset + sz, resolvedOut);
        } else {
          this._queryAtomic(this._byRegion[region], byteOffset, byteOffset + sz, resolvedOut);
        }
      }
    }
    return resolvedOut;
  }
  collectChangedSlots(input, out = this._defaultOut) {
    const target = resolveOut(out, this._defaultOut, 'nullable');
    assertOutArray(target, 'collectChangedSlots');
    if (input == null) { safeTruncateOut(target, 'collectChangedSlots'); return target; }
    if (typeof input === 'string') {
      throw ownProbeError(TypeError, 'collectChangedSlots: HTML/tree string signatures are forbidden; pass dirtyRanges');
    }
    let inputIsArray = false;
    try {
      inputIsArray = Array.isArray(input);
    } catch (err) {
      rethrowAsReadError(err, 'collectChangedSlots input', 'input');
    }
    if (inputIsArray) {
      safeTruncateOut(target, 'collectChangedSlots');
      let len;
      try {
        len = input.length;
      } catch (err) {
        rethrowAsReadError(err, 'collectChangedSlots input', 'input length');
      }
      if (len === 0) return target;
      if (!isNonNegInt(len)) throw ownProbeError(RangeError, 'collectChangedSlots: invalid range');
      let first;
      try {
        first = input[0];
      } catch (err) {
        rethrowAsReadError(err, 'collectChangedSlots input[0]', 'input');
      }
      let allIndices = false;
      if (typeof first === 'number' && Number.isFinite(first) && first >= 0) {
        allIndices = true;
        for (let i = 0; i < len; i += 1) {
          let value;
          try {
            value = input[i];
          } catch (err) {
            rethrowAsReadError(err, 'collectChangedSlots input[' + i + ']', 'input');
          }
          if (!isNonNegInt(value) || value >= this.slotCount) { allIndices = false; break; }
        }
      }
      this.stats.probes += 1;
      if (allIndices) {
        return this._appendSlotIndicesOnly(input, target);
      }
      return this._appendRanges(input, this._allTable, target, false, 0);
    }
    if (safeIsView(input, 'collectChangedSlots input')) {
      safeTruncateOut(target, 'collectChangedSlots');
      if (safeLengthOf(input, 'collectChangedSlots input') === 0) return target;
      this.stats.probes += 1;
      return this._appendRanges(input, this._allTable, target, false, 0);
    }
    let inputIterator;
    let inputIteratorOk = true;
    try {
      inputIterator = input[Symbol.iterator];
    } catch (err) {
      inputIteratorOk = false;
      rethrowAsReadError(err, 'collectChangedSlots input', 'input');
    }
    if (inputIteratorOk && typeof inputIterator === 'function') {
      safeTruncateOut(target, 'collectChangedSlots');
      this.stats.probes += 1;
      return this._appendSlotIndicesOnly(input, target);
    }
    if (typeof input === 'object') {
      let dirtyRangesVal;
      let fieldRangesVal;
      let byteRangesVal;
      let byRegionVal;
      let changedIndicesVal;
      let changedSlotsVal;
      let slotIndicesVal;
      let opsVal;
      let optionsVal;
      try {
        dirtyRangesVal = input.dirtyRanges;
        fieldRangesVal = input.fieldRanges;
        byteRangesVal = input.byteRanges;
        byRegionVal = input.byteRangesByRegion;
        changedIndicesVal = input.changedSlotIndices;
        changedSlotsVal = input.changedSlots;
        slotIndicesVal = input.slotIndices;
        opsVal = input.ops;
        optionsVal = input.options;
      } catch (err) {
        rethrowAsReadError(err, 'collectChangedSlots input', 'input');
      }
      if (dirtyRangesVal !== undefined) return this.collectFromDirtyRanges(dirtyRangesVal, target);
      if (fieldRangesVal !== undefined) return this.collectFromDirtyRanges(fieldRangesVal, target);
      if (byteRangesVal !== undefined) return this.collectFromDirtyRanges(byteRangesVal, target);
      if (byRegionVal !== undefined) return this.collectFromRegionRangesMap(byRegionVal, target);
      const keys = changedIndicesVal !== undefined
        ? changedIndicesVal
        : (changedSlotsVal !== undefined ? changedSlotsVal : slotIndicesVal);
      if (keys !== undefined) return this.collectFromSlotIndices(keys, target);
      if (opsVal !== undefined) return this.collectFromSlotOps(opsVal, target, optionsVal);
    }
    throw ownProbeError(TypeError, 'collectChangedSlots: unsupported input shape');
  }
  _appendSlotIndicesOnly(iterable, out) {
    assertOutArray(out, 'collectFromSlotIndices');
    this._nextStamp();
    const seen = this._seen;
    const stamp = this._stamp;
    const slotIds = this._slotIds;
    const scratch = this._outScratch;
    const maxIdx = this.slotCount;
    let w = 0;

    const emitIndex = (idx) => {
      if (seen[idx] !== stamp) { seen[idx] = stamp; scratch[w] = slotIds[idx]; w += 1; }
    };

    let iterableIsArray = false;
    let iterableIsView = false;
    try {
      iterableIsArray = Array.isArray(iterable);
    } catch (err) {
      rethrowAsReadError(err, 'collectFromSlotIndices input', 'slot indices');
    }
    if (!iterableIsArray) {
      iterableIsView = safeIsView(iterable, 'collectFromSlotIndices input') && !safeIsDataView(iterable);
    }
    if (iterableIsArray || iterableIsView) {
      let len;
      try {
        len = iterable.length;
      } catch (err) {
        rethrowAsReadError(err, 'collectFromSlotIndices input', 'slot indices length');
      }
      if (!isNonNegInt(len)) {
        throw ownProbeError(RangeError, 'collectFromSlotIndices: invalid slot index');
      }
      if (iterableIsView && !isIntegerKindView(iterable, 'collectFromSlotIndices input')) {
        throw ownProbeError(TypeError, 'collectFromSlotIndices: float typed arrays are not valid slot indices; pass integer indices');
      }
      if (iterableIsArray) {
        const map = this._slotIdToIndex;
        for (let i = 0; i < len; i += 1) {
          let item;
          try {
            item = iterable[i];
          } catch (err) {
            rethrowAsReadError(err, 'collectFromSlotIndices input[' + i + ']', 'slot index');
          }
          if (Number.isInteger(item) && item >= 0 && item < maxIdx) {
            emitIndex(item);
          } else if (typeof item === 'string' && map.has(item)) {
            emitIndex(map.get(item));
          } else if (map.has(item)) {
            emitIndex(map.get(item));
          } else {
            throw ownProbeError(RangeError, 'Slot index out of range [0, ' + maxIdx + '): ' + describeValue(item));
          }
        }
      } else {
      for (let i = 0; i < len; i += 1) {
        let item;
        try {
          item = iterable[i];
        } catch (err) {
          rethrowAsReadError(err, 'collectFromSlotIndices input[' + i + ']', 'slot index');
        }
        if (Number.isInteger(item) && item >= 0 && item < maxIdx) {
          emitIndex(item);
        } else {
          throw ownProbeError(RangeError, 'Slot index out of range [0, ' + maxIdx + '): ' + describeValue(item));
        }
      }
      }
    } else {
      const map = this._slotIdToIndex;
      let iterator;
      try {
        iterator = iterable[Symbol.iterator];
      } catch (err) {
        rethrowAsReadError(err, 'collectFromSlotIndices input', 'slot indices');
      }
      if (typeof iterator !== 'function') {
        throw ownProbeError(TypeError, 'collectFromSlotIndices: expected an iterable of slot indices');
      }
      try {
        for (const item of iterable) {
          if (Number.isInteger(item) && item >= 0 && item < maxIdx) {
            emitIndex(item);
          } else if (typeof item === 'string' && map.has(item)) {
            emitIndex(map.get(item));
          } else if (map.has(item)) {
            emitIndex(map.get(item));
          } else {
            throw ownProbeError(RangeError, 'Slot index out of range [0, ' + maxIdx + '): ' + describeValue(item));
          }
        }
      } catch (err) {
        if (isOwnProbeError(err)) throw err;
        rethrowAsReadError(err, 'collectFromSlotIndices input', 'slot indices');
      }
    }

    try {
      out.length = w;
      for (let i = 0; i < w; i += 1) out[i] = scratch[i];
    } catch (err) {
      rethrowAsReadError(err, 'collectFromSlotIndices out', 'out');
    }
    this.stats.emittedSlots += w;
    this.stats.strideVisits += w;
    return out;
  }
  getSlotId(slotIndex) {
    assertNonNegInt(slotIndex, 'getSlotId');
    if (slotIndex >= this.slotCount) throw ownProbeError(RangeError, 'getSlotId: slotIndex ' + slotIndex + ' out of range');
    return this.slots[slotIndex].slotId;
  }
}

export function createDirtyProbeLayout(descriptor) {
  return new DirtyProbeLayout(descriptor);
}

export class ComponentProbeTracker {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') {
      throw ownProbeError(TypeError, 'ComponentProbeTracker: options must be an object');
    }
    let layout = null;
    let layoutInput;
    let templateInput;
    let descriptorInput;
    let slotsInput;
    let fieldsInput;
    let regionsInput;
    let coordinateSpaceInput;
    let ringSizeInput;
    let windowMsInput;
    let maxL3Input;
    try {
      layoutInput = options.layout;
      templateInput = options.template;
      descriptorInput = options.descriptor;
      slotsInput = options.slots;
      fieldsInput = options.fields;
      regionsInput = options.regions;
      coordinateSpaceInput = options.coordinateSpace;
      ringSizeInput = options.ringSize;
      windowMsInput = options.windowMs;
      maxL3Input = options.maxL3PerWindow;
    } catch (err) {
      rethrowAsReadError(err, 'ComponentProbeTracker', 'options');
    }
    layout = layoutInput || null;
    if (layout !== null && layout !== undefined) {
      let collectChangedSlotsFn = null;
      try {
        collectChangedSlotsFn = typeof layout === 'object' ? layout.collectChangedSlots : null;
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker', 'layout');
      }
      if (typeof layout !== 'object' || typeof collectChangedSlotsFn !== 'function') {
        throw ownProbeError(TypeError, 'ComponentProbeTracker: layout must be a DirtyProbeLayout or layout-like object with collectChangedSlots');
      }
    }
    try {
      if (!layout && templateInput) layout = new DirtyProbeLayout({ template: templateInput });
      if (!layout && descriptorInput) layout = new DirtyProbeLayout(descriptorInput);
      if (!layout) {
        let slotsIsArray = false;
        let fieldsIsArray = false;
        try {
          slotsIsArray = Array.isArray(slotsInput);
          fieldsIsArray = Array.isArray(fieldsInput);
        } catch (err) {
          rethrowAsReadError(err, 'ComponentProbeTracker options', 'options');
        }
        if (slotsIsArray || fieldsIsArray) {
          layout = new DirtyProbeLayout({
            slots: slotsInput,
            fields: fieldsInput,
            regions: regionsInput,
            coordinateSpace: coordinateSpaceInput,
          });
        }
      }
    } catch (err) {
      if (isOwnProbeError(err)) throw err;
      rethrowAsReadError(err, 'ComponentProbeTracker', 'layout');
    }
    this.layout = layout;

    const ringSize = ringSizeInput === undefined ? DEFAULT_RING_SIZE : ringSizeInput;
    if (!Number.isInteger(ringSize) || ringSize < 6) {
      throw ownProbeError(RangeError, `ComponentProbeTracker: ringSize must be an integer >= 6, got ${describeValue(ringSize)}`);
    }
    this.ringSize = ringSize;

    const windowMs = windowMsInput === undefined ? DEFAULT_PROBE_WINDOW_MS : windowMsInput;
    const maxL3PerWindow = maxL3Input === undefined ? DEFAULT_PROBE_MAX_L3 : maxL3Input;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw ownProbeError(RangeError, `ComponentProbeTracker: windowMs must be a positive finite number, got ${describeValue(windowMs)}`);
    }
    if (!Number.isInteger(maxL3PerWindow) || maxL3PerWindow < 0 || maxL3PerWindow >= ringSize) {
      throw ownProbeError(RangeError, `ComponentProbeTracker: maxL3PerWindow must be an integer in [0, ${ringSize - 1}]`);
    }
    this.windowMs = windowMs;
    this.maxL3PerWindow = maxL3PerWindow;

    this.pinnedToL3 = false;
    this.visible = true;
    this.timestamps = new Float64Array(ringSize).fill(NaN);
    this.ringPtr = 0;
    this.l3FallbackCount = 0;
    this.probeCalls = 0;
    this.changedSlotVisitCount = 0;
    this._probeBuffer = [];
  }

  recordL3Fallback(nowMs) {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      throw ownProbeError(TypeError, `ComponentProbeTracker.recordL3Fallback: nowMs must be a finite number, got ${describeValue(nowMs)}`);
    }
    this.l3FallbackCount += 1;
    if (!this.pinnedToL3) {
      this.timestamps[this.ringPtr] = nowMs;
      this.ringPtr = (this.ringPtr + 1) % this.ringSize;
    }
    const count = this.countInWindow(nowMs);
    const circuitOpened = !this.pinnedToL3 && count > this.maxL3PerWindow;
    if (circuitOpened) this.pinnedToL3 = true;
    return {
      pinnedToL3: this.pinnedToL3,
      pinned: this.pinnedToL3,
      circuitOpened,
      l3EventsInWindow: count,
      l3FallbackCount: this.l3FallbackCount,
    };
  }

  countInWindow(nowMs) {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      throw ownProbeError(TypeError, `ComponentProbeTracker.countInWindow: nowMs must be a finite number, got ${describeValue(nowMs)}`);
    }
    let count = 0;
    const ts = this.timestamps;
    for (let i = 0; i < ts.length; i += 1) {
      const t = ts[i];
      if (Number.isNaN(t)) continue;
      const delta = nowMs - t;
      if (delta >= 0 && delta < this.windowMs) count += 1;
    }
    return count;
  }

  isPinned() {
    return this.pinnedToL3;
  }

  setVisible(visible) {
    const next = Boolean(visible);
    const wasPinned = this.pinnedToL3;
    this.visible = next;
    if (!next) this.clearPin();
    return { visible: next, pinnedToL3: this.pinnedToL3, unpinned: !next && wasPinned };
  }

  unmount() {
    const wasPinned = this.pinnedToL3;
    this.visible = false;
    this.clearPin();
    return { visible: false, pinnedToL3: false, unpinned: wasPinned };
  }

  clearPin() {
    const wasPinned = this.pinnedToL3;
    this.pinnedToL3 = false;
    this.timestamps.fill(NaN);
    this.ringPtr = 0;
    this.l3FallbackCount = 0;
    return wasPinned;
  }

  getState(nowMs) {
    let eventsInWindow;
    if (nowMs === undefined) {
      eventsInWindow = this.l3FallbackCount;
    } else if (typeof nowMs === 'number' && Number.isFinite(nowMs)) {
      eventsInWindow = this.countInWindow(nowMs);
    } else if (typeof nowMs === 'number') {
      eventsInWindow = this.countInWindow(nowMs);
    } else {
      eventsInWindow = this.l3FallbackCount;
    }
    return {
      pinnedToL3: this.pinnedToL3,
      pinned: this.pinnedToL3,
      visible: this.visible,
      l3EventsInWindow: eventsInWindow,
      l3FallbackCount: this.l3FallbackCount,
      probeCalls: this.probeCalls,
      changedSlotVisitCount: this.changedSlotVisitCount,
    };
  }
  probe(input, out) {
    this.probeCalls += 1;
    let target;
    let hasOut = out !== undefined && out !== null;
    if (hasOut) {
      let outIsArray;
      try {
        outIsArray = Array.isArray(out);
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker.probe out', 'out');
      }
      if (!outIsArray) {
        throw ownProbeError(TypeError, 'ComponentProbeTracker.probe: out must be an array, got ' + describeValue(out));
      }
      target = out;
    }
    if (input == null) {
      if (!hasOut) return EMPTY_PROBE_RESULT;
      safeTruncateOut(target, 'ComponentProbeTracker.probe');
      return target;
    }
    if (typeof input === 'string') {
      throw ownProbeError(TypeError, 'ComponentProbeTracker.probe: string/HTML signatures are forbidden');
    }
    let inputIsArray = false;
    try {
      inputIsArray = Array.isArray(input);
    } catch (err) {
      rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
    }
    if (inputIsArray) {
      let len;
      try {
        len = input.length;
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input length');
      }
      if (len === 0) {
        if (!hasOut) return EMPTY_PROBE_RESULT;
        safeTruncateOut(target, 'ComponentProbeTracker.probe');
        return target;
      }
    } else if (typeof input === 'object') {
      let probeIsView = false;
      try {
        probeIsView = ArrayBuffer.isView(input) === true;
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
      }
      if (!probeIsView) {
        let dirtyVal;
        let changedIdxVal;
        let changedVal;
        let slotIdxVal;
        try {
          dirtyVal = input.dirtyRanges;
          changedIdxVal = input.changedSlotIndices;
          changedVal = input.changedSlots;
          slotIdxVal = input.slotIndices;
        } catch (err) {
          rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
        }
        if (dirtyVal !== undefined) {
          let dirtyLen = -1;
          let dirtyIsArray = false;
          let dirtyIsView = false;
          try {
            dirtyIsArray = Array.isArray(dirtyVal);
          } catch (err) {
            rethrowAsReadError(err, 'ComponentProbeTracker.probe input.dirtyRanges', 'input');
          }
          if (dirtyIsArray) {
            try {
              dirtyLen = dirtyVal.length;
            } catch (err) {
              rethrowAsReadError(err, 'ComponentProbeTracker.probe input.dirtyRanges', 'input');
            }
          } else {
            try {
              dirtyIsView = ArrayBuffer.isView(dirtyVal) === true;
            } catch (err) {
              rethrowAsReadError(err, 'ComponentProbeTracker.probe input.dirtyRanges', 'input');
            }
            if (dirtyIsView) dirtyLen = safeLengthOf(dirtyVal, 'ComponentProbeTracker.probe input.dirtyRanges');
          }
          if (dirtyLen === 0 && changedIdxVal === undefined && changedVal === undefined && slotIdxVal === undefined) {
            if (!hasOut) return EMPTY_PROBE_RESULT;
            safeTruncateOut(target, 'ComponentProbeTracker.probe');
            return target;
          }
        }
      }
    }

    if (this.layout) {
      const listTarget = hasOut ? target : this._probeBuffer;
      let list;
      try {
        list = this.layout.collectChangedSlots(input, listTarget);
      } catch (err) {
        if (isOwnProbeError(err)) throw err;
        rethrowAsReadError(err, 'ComponentProbeTracker.probe', 'layout probe');
      }
      let listIsArray = false;
      try {
        listIsArray = Array.isArray(list);
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker.probe', 'layout probe');
      }
      if (!listIsArray) {
        throw ownProbeError(TypeError, 'ComponentProbeTracker.probe: layout.collectChangedSlots must return an array');
      }
      this.changedSlotVisitCount += safeOutLengthRead(list, 'ComponentProbeTracker.probe');
      return list;
    }

    const listTarget = hasOut ? target : this._probeBuffer;
    safeTruncateOut(listTarget, 'ComponentProbeTracker.probe');
    let inputIsView = false;
    if (typeof input === 'object') {
      try {
        inputIsView = ArrayBuffer.isView(input) === true;
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
      }
    }
    let src = input;
    if (typeof input === 'object' && !inputIsArray && !inputIsView) {
      let inputIterator;
      let iteratorOk = true;
      try {
        inputIterator = input[Symbol.iterator];
      } catch (err) {
        iteratorOk = false;
        rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
      }
      if (iteratorOk && typeof inputIterator !== 'function') {
        let changedIdxVal;
        let changedVal;
        let slotIdxVal;
        try {
          changedIdxVal = input.changedSlotIndices;
          changedVal = input.changedSlots;
          slotIdxVal = input.slotIndices;
        } catch (err) {
          rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
        }
        src = changedIdxVal || changedVal || slotIdxVal || [];
      }
    }
    if (src == null) {
      this.changedSlotVisitCount += safeOutLengthRead(listTarget, 'ComponentProbeTracker.probe');
      return listTarget;
    }
    let srcIterator = null;
    if (typeof src === 'object' || typeof src === 'function') {
      try {
        srcIterator = src[Symbol.iterator];
      } catch (err) {
        rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
      }
    }
    if (typeof srcIterator !== 'function') {
      throw ownProbeError(TypeError, 'ComponentProbeTracker.probe: expected an iterable of changed slots');
    }
    try {
      for (const item of src) safeOutPush(listTarget, item, 'ComponentProbeTracker.probe');
    } catch (err) {
      if (isOwnProbeError(err)) throw err;
      rethrowAsReadError(err, 'ComponentProbeTracker.probe input', 'input');
    }
    this.changedSlotVisitCount += safeOutLengthRead(listTarget, 'ComponentProbeTracker.probe');
    return listTarget;
  }
}

export function createComponentProbeTracker(options = {}) {
  return new ComponentProbeTracker(options);
}
