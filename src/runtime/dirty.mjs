import { mergeDirtyRanges, normalizeDirtyRange } from '../ir/slots.mjs';

export const DIRTY_LAYOUT = 1;
export const DIRTY_GEOM = 2;
export const DIRTY_FIELD = 4;
export const DIRTY_ALL = DIRTY_LAYOUT | DIRTY_GEOM | DIRTY_FIELD;

export const DIRTY_CHANNELS = Object.freeze({
  LAYOUT: DIRTY_LAYOUT,
  GEOM: DIRTY_GEOM,
  FIELD: DIRTY_FIELD,
});

function assertChannel(channel) {
  if (!Number.isInteger(channel) || channel <= 0 || channel > DIRTY_ALL) {
    throw new RangeError(`DirtyTracker: unsupported channel mask ${channel}`);
  }
}

function compareIntervals(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]);
}

function formatTuples(tuples, asTuples) {
  if (asTuples) return tuples.map(([s, e]) => [s, e]);
  return tuples.map(([s, e]) => ({ start: s, end: e }));
}

function findInsertionIndex(sorted, start) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid][0] < start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function insertDisjointMany(cache, freshMerged) {
  if (freshMerged.length === 1) {
    const iv = freshMerged[0];
    const idx = findInsertionIndex(cache, iv[0]);
    if (idx > 0 && cache[idx - 1][1] >= iv[0]) return null;
    if (idx < cache.length && iv[1] >= cache[idx][0]) return null;
    cache.splice(idx, 0, [iv[0], iv[1]]);
    return cache;
  }
  let out = [];
  let fi = 0;
  let ci = 0;
  while (fi < freshMerged.length && ci < cache.length) {
    const f = freshMerged[fi];
    const c = cache[ci];
    if (f[1] < c[0]) {
      out.push([f[0], f[1]]);
      fi += 1;
    } else if (c[1] < f[0]) {
      out.push([c[0], c[1]]);
      ci += 1;
    } else {
      return null;
    }
  }
  while (fi < freshMerged.length) {
    out.push([freshMerged[fi][0], freshMerged[fi][1]]);
    fi += 1;
  }
  while (ci < cache.length) {
    out.push([cache[ci][0], cache[ci][1]]);
    ci += 1;
  }
  return out;
}

function mergeTwoSortedDisjoint(left, right) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i];
    const b = right[j];
    if (a[1] < b[0]) {
      out.push([a[0], a[1]]);
      i += 1;
    } else if (b[1] < a[0]) {
      out.push([b[0], b[1]]);
      j += 1;
    } else {
      const start = a[0] < b[0] ? a[0] : b[0];
      const endA = a[1];
      const endB = b[1];
      let end = endA > endB ? endA : endB;
      i += 1;
      j += 1;
      while (i < left.length || j < right.length) {
        if (i < left.length) {
          const nextA = left[i];
          if (nextA[0] <= end) {
            if (nextA[1] > end) end = nextA[1];
            i += 1;
            continue;
          }
        }
        if (j < right.length) {
          const nextB = right[j];
          if (nextB[0] <= end) {
            if (nextB[1] > end) end = nextB[1];
            j += 1;
            continue;
          }
        }
        break;
      }
      out.push([start, end]);
    }
  }
  while (i < left.length) {
    out.push([left[i][0], left[i][1]]);
    i += 1;
  }
  while (j < right.length) {
    out.push([right[j][0], right[j][1]]);
    j += 1;
  }
  return out;
}

export class DirtyTracker {
  constructor(parent = null) {
    this.flags = 0;
    this.fieldRanges = [];
    this.counts = { layout: 0, geom: 0, field: 0 };
    this.parent = null;
    this._mergedCache = [];
    this._cachedRawCount = 0;
    this._cachedRawArray = this.fieldRanges;
    this._mergeWorkCount = 0;
    this._mergeBatchCount = 0;
    if (parent !== null && parent !== undefined) this.setParent(parent);
  }

  get mergeWorkTotal() {
    return this._mergeWorkCount;
  }

  get mergeBatchTotal() {
    return this._mergeBatchCount;
  }

  // Upward propagation carries dirty channel flags and field-mark counts
  // only: field byte ranges stay local to the mutating tracker because their
  // offsets are relative to that tracker's instance block.
  setParent(parent) {
    if (parent === null || parent === undefined) {
      this.parent = null;
      return this;
    }
    if (!(parent instanceof DirtyTracker)) {
      throw new TypeError('DirtyTracker.setParent: parent must be a DirtyTracker or null');
    }
    if (parent === this) {
      throw new RangeError('DirtyTracker.setParent: parent cycle detected');
    }
    let cursor = parent;
    while (cursor) {
      if (cursor === this) {
        throw new RangeError('DirtyTracker.setParent: parent cycle detected');
      }
      cursor = cursor.parent;
    }
    this.parent = parent;
    if (this.flags !== 0) {
      cursor = parent;
      while (cursor) {
        cursor._absorbDirtyFlags(this.flags);
        cursor = cursor.parent;
      }
    }
    return this;
  }

  _absorbDirtyFlags(channel) {
    this.flags |= channel;
    if ((channel & DIRTY_LAYOUT) !== 0) this.counts.layout += 1;
    if ((channel & DIRTY_GEOM) !== 0) this.counts.geom += 1;
    if ((channel & DIRTY_FIELD) !== 0) this.counts.field += 1;
  }

  _absorbFieldDirty(hasRange) {
    this.flags |= DIRTY_FIELD;
    if (hasRange) this.counts.field += 1;
  }

  _propagateMark(channel) {
    let ancestor = this.parent;
    while (ancestor) {
      ancestor._absorbDirtyFlags(channel);
      ancestor = ancestor.parent;
    }
  }

  _propagateFieldDirty(hasRange) {
    let ancestor = this.parent;
    while (ancestor) {
      ancestor._absorbFieldDirty(hasRange);
      ancestor = ancestor.parent;
    }
  }

  mark(channel) {
    assertChannel(channel);
    this._absorbDirtyFlags(channel);
    if (this.parent !== null) this._propagateMark(channel);
    return this.flags;
  }

  markLayout() {
    return this.mark(DIRTY_LAYOUT);
  }

  markGeom() {
    return this.mark(DIRTY_GEOM);
  }

  markField() {
    return this.mark(DIRTY_FIELD);
  }

  addFieldRange(start, end) {
    if (!Number.isInteger(start) || start < 0) {
      throw new RangeError(`DirtyTracker.addFieldRange: start must be a non-negative integer, got ${start}`);
    }
    if (!Number.isInteger(end) || end < start) {
      throw new RangeError(`DirtyTracker.addFieldRange: invalid range [${start}, ${end})`);
    }
    const hasRange = end > start;
    this._absorbFieldDirty(hasRange);
    if (hasRange) {
      this.fieldRanges.push([start, end]);
    }
    if (this.parent !== null) this._propagateFieldDirty(hasRange);
    return this;
  }

  addFieldRanges(ranges) {
    if (ranges == null) return this;
    if (typeof ranges[Symbol.iterator] !== 'function') {
      throw new TypeError('DirtyTracker.addFieldRanges: expected an iterable of ranges');
    }
    for (const item of ranges) {
      let start;
      let end;
      if (Array.isArray(item)) {
        start = item[0];
        end = item[1];
      } else if (item && typeof item === 'object') {
        start = item.start !== undefined ? item.start : item.startByte;
        end = item.end !== undefined ? item.end : item.endByte;
      }
      this.addFieldRange(start, end);
    }
    return this;
  }

  has(channel) {
    assertChannel(channel);
    return (this.flags & channel) !== 0;
  }

  get isEmpty() {
    return this.flags === 0 && this.fieldRanges.length === 0;
  }

  _syncMergedCache() {
    const raw = this.fieldRanges;
    const rawLength = raw.length;
    const cachedCount = this._cachedRawCount;
    let asTuples = true;
    for (let i = 0; i < rawLength; i += 1) {
      const item = raw[i];
      if (item != null) {
        asTuples = Array.isArray(item);
        break;
      }
    }

    if (rawLength === 0) {
      this._mergedCache = [];
      this._cachedRawCount = 0;
      this._cachedRawArray = raw;
      return [];
    }

    if (raw !== this._cachedRawArray || rawLength < cachedCount) {
      const merged = mergeDirtyRanges(raw);
      const tuples = merged.map((item) => (Array.isArray(item) ? [item[0], item[1]] : [item.start, item.end]));
      this._mergedCache = tuples;
      this._cachedRawCount = rawLength;
      this._cachedRawArray = raw;
      this._mergeBatchCount += 1;
      this._mergeWorkCount += rawLength + tuples.length;
      return formatTuples(tuples, asTuples);
    }

    if (cachedCount === rawLength) {
      return formatTuples(this._mergedCache, asTuples);
    }

    const fresh = [];
    let freshSorted = true;
    for (let i = cachedCount; i < rawLength; i += 1) {
      const interval = normalizeDirtyRange(raw[i]);
      if (interval[1] > interval[0]) {
        if (freshSorted && fresh.length > 0 && compareIntervals(fresh[fresh.length - 1], interval) > 0) {
          freshSorted = false;
        }
        fresh.push(interval);
      }
    }

    const previous = this._mergedCache;
    if (fresh.length === 0) {
      this._cachedRawCount = rawLength;
      return formatTuples(previous, asTuples);
    }

    if (!freshSorted && fresh.length > 1) fresh.sort(compareIntervals);
    const freshMerged = [];
    for (let i = 0; i < fresh.length; i += 1) {
      const iv = fresh[i];
      const last = freshMerged[freshMerged.length - 1];
      if (last && iv[0] <= last[1]) {
        if (iv[1] > last[1]) last[1] = iv[1];
      } else {
        freshMerged.push([iv[0], iv[1]]);
      }
    }

    let nextMerged = null;
    if (previous.length === 0) {
      nextMerged = freshMerged.map(([s, e]) => [s, e]);
    } else {
      nextMerged = insertDisjointMany(previous, freshMerged);
      if (nextMerged === null) nextMerged = mergeTwoSortedDisjoint(previous, freshMerged);
    }
    this._mergedCache = nextMerged;
    this._cachedRawCount = rawLength;
    this._cachedRawArray = raw;
    this._mergeBatchCount += 1;
    this._mergeWorkCount += (rawLength - cachedCount) + previous.length + nextMerged.length;
    return formatTuples(nextMerged, asTuples);
  }

  snapshot() {
    const merged = this._syncMergedCache();
    return {
      flags: this.flags,
      layout: (this.flags & DIRTY_LAYOUT) !== 0,
      geom: (this.flags & DIRTY_GEOM) !== 0,
      field: (this.flags & DIRTY_FIELD) !== 0,
      dirtyRanges: merged,
      rawRangeCount: this.fieldRanges.length,
      counts: {
        layout: this.counts.layout,
        geom: this.counts.geom,
        field: this.counts.field,
      },
    };
  }

  take() {
    const result = this.snapshot();
    this.flags = 0;
    this.fieldRanges.length = 0;
    this.counts.layout = 0;
    this.counts.geom = 0;
    this.counts.field = 0;
    this._mergedCache = [];
    this._cachedRawCount = 0;
    this._cachedRawArray = this.fieldRanges;
    return result;
  }

  clear() {
    this.flags = 0;
    this.fieldRanges.length = 0;
    this.counts.layout = 0;
    this.counts.geom = 0;
    this.counts.field = 0;
    this._mergedCache = [];
    this._cachedRawCount = 0;
    this._cachedRawArray = this.fieldRanges;
    return this;
  }
}

export function createDirtyTracker(parent = null) {
  return new DirtyTracker(parent);
}
