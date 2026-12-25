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
  return Number.isInteger(value) && value >= 0;
}

function assertNonNegInt(value, label) {
  if (!isNonNegInt(value)) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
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
  const v = String(value).toLowerCase();
  if (v === 'region' || v === 'region-relative' || v === 'region_relative') return 'region';
  if (v === 'instance-block' || v === 'block' || v === 'block-offset' || v === 'instance_block') return 'instance-block';
  throw new RangeError(`coordinateSpace must be 'instance-block' or 'region', got ${String(value)}`);
}

function normalizeSlotDescriptor(raw, index, regions, label) {
  if (typeof raw === 'number') {
    assertNonNegInt(raw, `${label}[${index}] byteOffset`);
    return { slotId: index, spans: [[raw, raw + PROBE_STRIDE_BYTES, null]] };
  }
  if (typeof raw === 'string') {
    return { slotId: raw, spans: [] };
  }
  if (!raw || typeof raw !== 'object') {
    throw new TypeError(`${label}[${index}]: slot descriptor must be an object, string or byte offset`);
  }

  const slotId = raw.slotId !== undefined ? raw.slotId : (raw.id !== undefined ? raw.id : index);
  const spans = [];
  const pushSpan = (start, end, region) => {
    assertNonNegInt(start, `${label}[${index}] span start`);
    assertNonNegInt(end, `${label}[${index}] span end`);
    if (end > start) spans.push([start, end, normalizeRegion(region)]);
  };

  if (raw.spans === undefined && raw.blockOffset == null && raw.byteOffset === undefined && raw.offset === undefined && raw.start === undefined) {
    return { slotId, spans };
  }

  if (Array.isArray(raw.spans)) {
    for (const sp of raw.spans) {
      if (Array.isArray(sp)) pushSpan(sp[0], sp[1], sp[2]);
      else if (sp && typeof sp === 'object') pushSpan(sp.start, sp.end, sp.region || sp.type);
    }
  }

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
    const base = raw.offsetSpace === 'region' ? 0 : (regions && regions[region] ? regions[region].base : 0);
    pushSpan(base + raw.offset, base + raw.offset + size, region);
  } else if (isNonNegInt(raw.index)) {
    pushSpan(raw.index * PROBE_STRIDE_BYTES, (raw.index + 1) * PROBE_STRIDE_BYTES, 'f32');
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

export class DirtyProbeLayout {
  constructor(descriptor = {}) {
    if (!descriptor || typeof descriptor !== 'object') {
      throw new TypeError('DirtyProbeLayout: descriptor must be an object');
    }
    const template = descriptor.template || null;
    this.templateId = descriptor.templateId || (template && template.templateId) || null;
    this.regions = descriptor.regions || (template && template.regions) || null;

    let rawSlots = descriptor.slots || descriptor.slotTable || descriptor.descriptors;
    if (!rawSlots && template) rawSlots = template.slots;
    if (!rawSlots && Array.isArray(descriptor.fields)) rawSlots = descriptor.fields;
    if (!Array.isArray(rawSlots)) {
      throw new TypeError('DirtyProbeLayout: slots, fields or template.slots array is required');
    }

    this.coordinateSpace = normalizeCoordinateSpace(
      descriptor.coordinateSpace || descriptor.offsetSpace,
      'instance-block',
    );
    this.slotKey = descriptor.slotKey || 'index';
    this.slotCount = rawSlots.length;
    this.slots = rawSlots.map((s, i) => {
      const norm = normalizeSlotDescriptor(s, i, this.regions, 'DirtyProbeLayout');
      if (!Array.isArray(descriptor.slotIds) && this.slotKey === 'name' && s && typeof s === 'object' && typeof s.name === 'string') {
        norm.slotId = s.name;
      }
      if (Array.isArray(descriptor.slotIds) && i < descriptor.slotIds.length) {
        norm.slotId = descriptor.slotIds[i];
      }
      if (this.regions) {
        for (let si = 0; si < norm.spans.length; si += 1) {
          const sp = norm.spans[si];
          if (sp[2]) continue;
          for (const rName of REGION_NAMES) {
            const rInfo = this.regions[rName];
            if (!rInfo) continue;
            const rb = rInfo.base || 0;
            const rBytes = rInfo.bytes !== undefined ? rInfo.bytes : (rInfo.count !== undefined ? rInfo.count * (rInfo.size || 4) : 0);
            if (rBytes > 0 && sp[0] >= rb && sp[1] <= rb + rBytes) {
              sp[2] = rName;
              break;
            }
          }
        }
      }
      return norm;
    });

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
    out.push(this.slots[slotIdx].slotId);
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
          out.push(this.slots[slotIdx].slotId);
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
      throw new TypeError(`${label}: HTML/tree string signatures are forbidden; pass dirtyRanges`);
    }

    if (ranges instanceof Int32Array || ranges instanceof Uint32Array) {
      const len = ranges.length;
      if ((len & 1) !== 0) throw new RangeError(`${label}: flat typed range array length must be even`);
      this._ensureRangeCapacity(len >> 1);
      const sArr = this._rangeS;
      const eArr = this._rangeE;
      let w = 0;
      let curS = 0;
      let curE = 0;
      for (let i = 0; i < len; i += 2) {
        const rawS = ranges[i];
        const rawE = ranges[i + 1];
        if (!isNonNegInt(rawS) || !isNonNegInt(rawE) || rawE < rawS) {
          throw new RangeError(`${label}: invalid half-open range [${String(rawS)}, ${String(rawE)})`);
        }
        const st = rawS - poolByteOffset;
        const en = rawE - poolByteOffset;
        const a = st < 0 ? 0 : st;
        if (en <= a) continue;
        if (w === 0) { curS = a; curE = en; w = 1; }
        else if (a >= curS) {
          if (a <= curE) { if (en > curE) curE = en; }
          else { sArr[w - 1] = curS; eArr[w - 1] = curE; curS = a; curE = en; w += 1; }
        } else {
          return this._slowMergeFlat(ranges, poolByteOffset, label);
        }
      }
      if (w > 0) { sArr[w - 1] = curS; eArr[w - 1] = curE; }
      return w;
    }
    if (ArrayBuffer.isView(ranges) && !(ranges instanceof DataView)) {
      const len = ranges.length;
      if (len % 2 !== 0) throw new RangeError(`${label}: flat typed range array length must be even`);
      this._ensureRangeCapacity(len >> 1);
      for (let i = 0; i < len; i += 2) {
        const a = Math.max(0, ranges[i] - poolByteOffset);
        const b = ranges[i + 1] - poolByteOffset;
        this._rangeS[i >> 1] = a;
        this._rangeE[i >> 1] = b;
      }
      return this._sortAndMergeSimple(len >> 1);
    }

    if (!Array.isArray(ranges)) {
      const pairs = [];
      for (const item of ranges) {
        let st, en;
        if (Array.isArray(item)) { st = item[0]; en = item[1]; }
        else if (item && typeof item === 'object') { st = item.start !== undefined ? item.start : item.from; en = item.end !== undefined ? item.end : item.to; }
        else throw new TypeError(label + ': invalid range item');
        if (!isNonNegInt(st) || !isNonNegInt(en) || en < st) throw new RangeError(label + ': invalid range');
        const a = Math.max(0, st - poolByteOffset);
        const b = en - poolByteOffset;
        if (b > a) pairs.push([a, b]);
      }
      return this._mergePairsToScratch(pairs);
    }

    const len = ranges.length;
    this._ensureRangeCapacity(len);
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    let w = 0;
    let curS = 0;
    let curE = 0;
    for (let i = 0; i < len; i += 1) {
      const item = ranges[i];
      let st, en;
      if (Array.isArray(item)) { st = item[0]; en = item[1]; }
      else if (item && typeof item === 'object') { st = item.start !== undefined ? item.start : (item.startByte !== undefined ? item.startByte : item.from); en = item.end !== undefined ? item.end : (item.endByte !== undefined ? item.endByte : item.to); }
      else throw new TypeError(label + ': invalid range item');
      if (!isNonNegInt(st) || !isNonNegInt(en) || en < st) throw new RangeError(label + ': invalid range');
      const a = Math.max(0, st - poolByteOffset);
      const b = en - poolByteOffset;
      if (b <= a) continue;
      if (w === 0) { curS = a; curE = b; w = 1; }
      else if (a >= curS) {
        if (a <= curE) { if (b > curE) curE = b; }
        else { sArr[w - 1] = curS; eArr[w - 1] = curE; curS = a; curE = b; w += 1; }
      } else {
        const pairs = [];
        for (let j = 0; j < i + 1; j += 1) {
          const it = ranges[j];
          let ps, pe;
          if (Array.isArray(it)) { ps = it[0]; pe = it[1]; }
          else { ps = it.start !== undefined ? it.start : it.from; pe = it.end !== undefined ? it.end : it.to; }
          ps = Math.max(0, ps - poolByteOffset);
          pe = pe - poolByteOffset;
          if (pe > ps) pairs.push([ps, pe]);
        }
        for (let j = i + 1; j < len; j += 1) {
          const it = ranges[j];
          let ps, pe;
          if (Array.isArray(it)) { ps = it[0]; pe = it[1]; }
          else { ps = it.start !== undefined ? it.start : it.from; pe = it.end !== undefined ? it.end : it.to; }
          if (!isNonNegInt(ps) || !isNonNegInt(pe) || pe < ps) throw new RangeError(label + ': invalid range');
          ps = Math.max(0, ps - poolByteOffset);
          pe = pe - poolByteOffset;
          if (pe > ps) pairs.push([ps, pe]);
        }
        return this._mergePairsToScratch(pairs);
      }
    }
    if (w > 0) { sArr[w - 1] = curS; eArr[w - 1] = curE; }
    return w;
  }

  _slowMergeFlat(ranges, poolByteOffset, label) {
    const n = ranges.length >> 1;
    this._ensureRangeCapacity(n);
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    for (let i = 0; i < n; i += 1) {
      const rawS = ranges[2 * i];
      const rawE = ranges[2 * i + 1];
      if (!isNonNegInt(rawS) || !isNonNegInt(rawE) || rawE < rawS) throw new RangeError(label + ': invalid range');
      sArr[i] = Math.max(0, rawS - poolByteOffset);
      eArr[i] = rawE - poolByteOffset;
    }
    return this._sortAndMergeSimple(n);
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
    const m = this._readAndMergeRanges(ranges, 'collectFromDirtyRanges', poolByteOffset);
    if (m === 0) { out.length = 0; return out; }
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
    const baseLen = reuseStamp ? out.length : 0;
    for (let k = 0; k < w; k += 1) out[baseLen + k] = scratch[k];
    out.length = baseLen + w;
    this.stats.binarySearchSteps += steps;
    this.stats.strideVisits += visits;
    this.stats.emittedSlots += emitted;
    return out;
  }

  collectFromDirtyRanges(dirtyRanges, out = this._defaultOut, options = undefined) {
    if (out && !Array.isArray(out) && typeof out === 'object' && options === undefined) {
      options = out;
      out = this._defaultOut;
    }
    this.stats.probes += 1;
    out.length = 0;
    if (dirtyRanges == null || (Array.isArray(dirtyRanges) && dirtyRanges.length === 0) || (ArrayBuffer.isView(dirtyRanges) && dirtyRanges.length === 0)) {
      return out;
    }
    const base = options && options.poolByteOffset !== undefined ? options.poolByteOffset : (options && options.baseByteOffset !== undefined ? options.baseByteOffset : 0);
    return this._appendRanges(dirtyRanges, this._allTable, out, false, base);
  }

  collectFromRegionRanges(region, ranges, out = this._defaultOut) {
    this.stats.probes += 1;
    out.length = 0;
    const norm = normalizeRegion(region);
    if (!norm || ranges == null) return out;
    return this._appendRanges(ranges, this._byRegion[norm], out, false, 0);
  }

  collectFromRegionRangesMap(map, out = this._defaultOut) {
    this.stats.probes += 1;
    out.length = 0;
    if (!map || typeof map !== 'object') return out;
    this._nextStamp();
    for (const region of Object.keys(map)) {
      const norm = normalizeRegion(region);
      if (!norm) continue;
      const ranges = map[region];
      if (ranges == null || (Array.isArray(ranges) && ranges.length === 0) || (ArrayBuffer.isView(ranges) && ranges.length === 0)) continue;
      const m = this._readAndMergeRanges(ranges, 'collectFromRegionRanges', 0);
      this._appendMergedRanges(this._byRegion[norm], out, m, true);
    }
    return out;
  }

  collectFromSlotIndices(slotIndices, out = this._defaultOut) {
    this.stats.probes += 1;
    out.length = 0;
    if (slotIndices == null) return out;
    if (typeof slotIndices === 'string' || typeof slotIndices[Symbol.iterator] !== 'function') {
      throw new TypeError('collectFromSlotIndices: expected an iterable of slot indices');
    }
    return this._appendSlotIndicesOnly(slotIndices, out);
  }

  collectFromSlotOps(ops, out = this._defaultOut, options = undefined) {
    if (out && !Array.isArray(out) && typeof out === 'object') {
      options = out;
      out = this._defaultOut;
    }
    const opts = options || {};
    const space = opts.coordinateSpace !== undefined ? normalizeCoordinateSpace(opts.coordinateSpace) : (this.coordinateSpace === 'region' ? 'region' : 'region');
    const poolByteOffset = opts.poolByteOffset !== undefined
      ? opts.poolByteOffset
      : (opts.baseByteOffset !== undefined ? opts.baseByteOffset : (opts.instanceByteOffset !== undefined ? opts.instanceByteOffset : 0));

    this.stats.probes += 1;
    out.length = 0;
    if (ops == null) return out;
    if (typeof ops === 'string') {
      throw new TypeError('collectFromSlotOps: expected an iterable of slot ops');
    }
    if (!Array.isArray(ops) && typeof ops === 'object' && !ArrayBuffer.isView(ops)) {
      if (Array.isArray(ops.batches)) {
        const perBatch = [];
        for (const batch of ops.batches) {
          this.collectFromSlotOps(batch, perBatch, opts);
          for (let j = 0; j < perBatch.length; j += 1) out.push(perBatch[j]);
          perBatch.length = 0;
        }
        const unique = [];
        const seenIds = new Set();
        for (let i = 0; i < out.length; i += 1) {
          if (!seenIds.has(out[i])) { seenIds.add(out[i]); unique.push(out[i]); }
        }
        out.length = 0;
        for (let i = 0; i < unique.length; i += 1) out.push(unique[i]);
        return out;
      }
      if (Array.isArray(ops.ops)) {
        // M20 compiled statePatch batch: scalar SET_* ops are region-relative (offset from regions[region].base),
        // while APPLY_STATE_PATCH table entries carry absolute instance-block blockOffset (compileStatePatch).
        const batchBase = opts.poolByteOffset !== undefined ? opts.poolByteOffset : 0;
        const innerSpace = ops.coordinateSpace || space;
        const resolvedPoolBase = ops.poolByteOffset !== undefined ? ops.poolByteOffset : batchBase;
        return this.collectFromSlotOps(ops.ops, out, Object.assign({}, opts, {
          poolByteOffset: resolvedPoolBase,
          coordinateSpace: innerSpace,
          batchEnvelope: true,
        }));
      }
    }
    if (typeof ops[Symbol.iterator] !== 'function') {
      throw new TypeError('collectFromSlotOps: expected an iterable of slot ops');
    }
    // Detect an array of compiled batch envelopes [{ region, poolByteOffset, ops }, ...] vs an array of slot ops:
    if (Array.isArray(ops) && ops.length > 0 && ops[0] && typeof ops[0] === 'object' && !Array.isArray(ops[0]) && Array.isArray(ops[0].ops) && ops[0].region !== undefined) {
      this.stats.probes -= 1;
      const unique = [];
      const seenIds = new Set();
      const tmp = [];
      for (let i = 0; i < ops.length; i += 1) {
        this.collectFromSlotOps(ops[i], tmp, opts);
        for (let j = 0; j < tmp.length; j += 1) {
          if (!seenIds.has(tmp[j])) { seenIds.add(tmp[j]); unique.push(tmp[j]); }
        }
        tmp.length = 0;
      }
      for (let i = 0; i < unique.length; i += 1) out.push(unique[i]);
      this.stats.probes += 1;
      return out;
    }
    this._nextStamp();

    const regionBases = opts.regionBases || this.regions || null;

    for (const op of ops) {
      if (!op) continue;
      const code = Array.isArray(op) ? op[0] : (op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : op.type));
      if (code === APPLY_STATE_PATCH) {
        // APPLY_STATE_PATCH entries carry pool/instance-block byte offsets relative to basePoolOffset
        // (see templates.mjs parsePatchEntry: blockOffset = basePoolOffset + entryOffset).
        // They are NOT region-relative like scalar SET_F32/SET_U32 field.offset operands.
        let table;
        let base = opts.batchEnvelope ? 0 : poolByteOffset;
        if (Array.isArray(op)) {
          if (op[1] != null && typeof op[1] !== 'number' && typeof op[1][Symbol.iterator] === 'function') {
            table = op[1];
          } else {
            base = (op[1] || 0) + base;
            table = op[2];
          }
        } else {
          table = op.patches || op.patchTable || op.table || op.patch || [];
          const opBase = op.baseByteOffset !== undefined
            ? op.baseByteOffset
            : (op.instanceByteOffset !== undefined ? op.instanceByteOffset : (op.byteOffsetInPool || 0));
          base = opBase + base;
        }
        if (!table || typeof table[Symbol.iterator] !== 'function') continue;
        for (const entry of table) {
          const off = Array.isArray(entry)
            ? entry[0]
            : (entry.slotByteOffsetInPool !== undefined ? entry.slotByteOffsetInPool : (entry.byteOffsetInPool !== undefined ? entry.byteOffsetInPool : (entry.blockOffset !== undefined ? entry.blockOffset : (entry.byteOffset !== undefined ? entry.byteOffset : entry.offset))));
          if (!isNonNegInt(off)) continue;
          const vt = normalizeRegion(Array.isArray(entry) ? entry[1] : (entry.valueType !== undefined ? entry.valueType : entry.type));
          const sz = TYPE_SIZES[vt] || PROBE_STRIDE_BYTES;
          if (space === 'region' && opts.patchOffsetsAreRegionRelative === true) {
            this._queryAtomic(this._byRegion[vt || 'u32'], off, off + sz, out);
          } else {
            this._queryAtomic(this._allTable, base + off, base + off + sz, out);
          }
        }
      } else {
        const region = OPCODE_REGION[code];
        if (!region) continue;
        let byteOffset;
        if (Array.isArray(op)) byteOffset = op[1];
        else if (op.byteOffset !== undefined) byteOffset = op.byteOffset;
        else if (op.offset !== undefined) byteOffset = op.offset;
        else if (op.index !== undefined) byteOffset = op.index * (TYPE_SIZES[region] || 4);
        if (!isNonNegInt(byteOffset)) continue;
        const sz = TYPE_SIZES[region] || PROBE_STRIDE_BYTES;
        if (opts.batchEnvelope) {
          // Compiled M20 statePatch batch: scalar ops are relative to batch.poolByteOffset (region base), APPLY_STATE_PATCH entries are block offsets.
          this._queryAtomic(this._allTable, poolByteOffset + byteOffset, poolByteOffset + byteOffset + sz, out);
        } else if (space === 'instance-block') {
          // Scalar byteOffset is already an instance-block byte offset.
          this._queryAtomic(this._allTable, byteOffset, byteOffset + sz, out);
        } else {
          // Region-relative mode: match by field region (f32/u32/i32/u16/u8) and region-relative offset directly on per-region table.
          this._queryAtomic(this._byRegion[region], byteOffset, byteOffset + sz, out);
        }
      }
    }
    return out;
  }

  collectChangedSlots(input, out = this._defaultOut) {
    if (input == null) { out.length = 0; return out; }
    if (typeof input === 'string') {
      throw new TypeError('collectChangedSlots: HTML/tree string signatures are forbidden; pass dirtyRanges');
    }
    if (Array.isArray(input)) {
      out.length = 0;
      if (input.length === 0) return out;
      const first = input[0];
      if (isNonNegInt(first) && input.every((v) => isNonNegInt(v) && v < this.slotCount)) {
        this.stats.probes += 1;
        return this._appendSlotIndicesOnly(input, out);
      }
      this.stats.probes += 1;
      return this._appendRanges(input, this._allTable, out, false, 0);
    }
    if (ArrayBuffer.isView(input)) {
      out.length = 0;
      if (input.length === 0) return out;
      this.stats.probes += 1;
      return this._appendRanges(input, this._allTable, out, false, 0);
    }
    if (typeof input[Symbol.iterator] === 'function') {
      out.length = 0;
      this.stats.probes += 1;
      return this._appendSlotIndicesOnly(input, out);
    }
    if (typeof input === 'object') {
      if (input.dirtyRanges !== undefined) return this.collectFromDirtyRanges(input.dirtyRanges, out);
      if (input.fieldRanges !== undefined) return this.collectFromDirtyRanges(input.fieldRanges, out);
      if (input.byteRanges !== undefined) return this.collectFromDirtyRanges(input.byteRanges, out);
      if (input.byteRangesByRegion !== undefined) return this.collectFromRegionRangesMap(input.byteRangesByRegion, out);
      const keys = input.changedSlotIndices !== undefined
        ? input.changedSlotIndices
        : (input.changedSlots !== undefined ? input.changedSlots : input.slotIndices);
      if (keys !== undefined) return this.collectFromSlotIndices(keys, out);
      if (input.ops !== undefined) return this.collectFromSlotOps(input.ops, out, input.options);
    }
    throw new TypeError('collectChangedSlots: unsupported input shape');
  }

  _appendSlotIndicesOnly(iterable, out) {
    this._nextStamp();
    const seen = this._seen;
    const stamp = this._stamp;
    const slotIds = this._slotIds;
    const map = this._slotIdToIndex;
    const scratch = this._outScratch;
    const maxIdx = this.slotCount;
    let w = 0;

    if (Array.isArray(iterable) || (ArrayBuffer.isView(iterable) && !(iterable instanceof DataView))) {
      const len = iterable.length;
      for (let i = 0; i < len; i += 1) {
        const item = iterable[i];
        if (Number.isInteger(item) && item >= 0 && item < maxIdx) {
          if (seen[item] !== stamp) { seen[item] = stamp; scratch[w] = slotIds[item]; w += 1; }
        } else {
          throw new RangeError(`Slot index out of range [0, ${maxIdx}): ${String(item)}`);
        }
      }
    } else {
      for (const item of iterable) {
        if (Number.isInteger(item) && item >= 0 && item < maxIdx) {
          if (seen[item] !== stamp) { seen[item] = stamp; scratch[w] = slotIds[item]; w += 1; }
        } else if (typeof item === 'string' && map.has(item)) {
          const idx = map.get(item);
          if (seen[idx] !== stamp) { seen[idx] = stamp; scratch[w] = slotIds[idx]; w += 1; }
        } else {
          throw new RangeError(`Slot index out of range [0, ${maxIdx}): ${String(item)}`);
        }
      }
    }

    out.length = w;
    for (let i = 0; i < w; i += 1) out[i] = scratch[i];
    this.stats.emittedSlots += w;
    this.stats.strideVisits += w;
    return out;
  }

  getSlotId(slotIndex) {
    assertNonNegInt(slotIndex, 'getSlotId');
    if (slotIndex >= this.slotCount) throw new RangeError(`getSlotId: slotIndex ${slotIndex} out of range`);
    return this.slots[slotIndex].slotId;
  }
}

export function createDirtyProbeLayout(descriptor) {
  return new DirtyProbeLayout(descriptor);
}

export class ComponentProbeTracker {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('ComponentProbeTracker: options must be an object');
    }
    let layout = options.layout || null;
    if (!layout && options.template) layout = new DirtyProbeLayout({ template: options.template });
    if (!layout && options.descriptor) layout = new DirtyProbeLayout(options.descriptor);
    if (!layout && (Array.isArray(options.slots) || Array.isArray(options.fields))) {
      layout = new DirtyProbeLayout({
        slots: options.slots,
        fields: options.fields,
        regions: options.regions,
        coordinateSpace: options.coordinateSpace,
      });
    }
    this.layout = layout;

    const ringSize = options.ringSize === undefined ? DEFAULT_RING_SIZE : options.ringSize;
    if (!Number.isInteger(ringSize) || ringSize < 6) {
      throw new RangeError(`ComponentProbeTracker: ringSize must be an integer >= 6, got ${String(ringSize)}`);
    }
    this.ringSize = ringSize;

    const windowMs = options.windowMs === undefined ? DEFAULT_PROBE_WINDOW_MS : options.windowMs;
    const maxL3PerWindow = options.maxL3PerWindow === undefined ? DEFAULT_PROBE_MAX_L3 : options.maxL3PerWindow;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`ComponentProbeTracker: windowMs must be a positive finite number, got ${String(windowMs)}`);
    }
    if (!Number.isInteger(maxL3PerWindow) || maxL3PerWindow < 0 || maxL3PerWindow >= ringSize) {
      throw new RangeError(`ComponentProbeTracker: maxL3PerWindow must be an integer in [0, ${ringSize - 1}]`);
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
      throw new TypeError(`ComponentProbeTracker.recordL3Fallback: nowMs must be a finite number, got ${String(nowMs)}`);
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
      throw new TypeError(`ComponentProbeTracker.countInWindow: nowMs must be a finite number, got ${String(nowMs)}`);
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
    return {
      pinnedToL3: this.pinnedToL3,
      pinned: this.pinnedToL3,
      visible: this.visible,
      l3EventsInWindow: typeof nowMs === 'number' ? this.countInWindow(nowMs) : this.l3FallbackCount,
      l3FallbackCount: this.l3FallbackCount,
      probeCalls: this.probeCalls,
      changedSlotVisitCount: this.changedSlotVisitCount,
    };
  }

  probe(input, out) {
    this.probeCalls += 1;
    if (input == null || (Array.isArray(input) && input.length === 0) || (input && typeof input === 'object' && !Array.isArray(input) && input.dirtyRanges !== undefined && input.dirtyRanges.length === 0 && input.changedSlotIndices === undefined && input.changedSlots === undefined && input.slotIndices === undefined)) {
      if (!out) return EMPTY_PROBE_RESULT;
      out.length = 0;
      return out;
    }
    if (typeof input === 'string') {
      throw new TypeError('ComponentProbeTracker.probe: string/HTML signatures are forbidden');
    }

    if (this.layout) {
      const target = out || this._probeBuffer;
      const list = this.layout.collectChangedSlots(input, target);
      this.changedSlotVisitCount += list.length;
      return list;
    }

    const target = out || this._probeBuffer;
    target.length = 0;
    const src = input && typeof input === 'object' && !Array.isArray(input) && !ArrayBuffer.isView(input) && typeof input[Symbol.iterator] !== 'function'
      ? (input.changedSlotIndices || input.changedSlots || input.slotIndices || [])
      : input;
    for (const item of src) target.push(item);
    this.changedSlotVisitCount += target.length;
    return target;
  }
}

export function createComponentProbeTracker(options = {}) {
  return new ComponentProbeTracker(options);
}
