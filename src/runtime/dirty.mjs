import { mergeDirtyRanges } from '../ir/slots.mjs';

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
  if (!Number.isInteger(channel) || channel <= 0 || (channel & ~DIRTY_ALL) !== 0) {
    throw new RangeError(`DirtyTracker: unsupported channel mask ${channel}`);
  }
}

export class DirtyTracker {
  constructor() {
    this.flags = 0;
    this.fieldRanges = [];
    this.counts = { layout: 0, geom: 0, field: 0 };
  }

  mark(channel) {
    assertChannel(channel);
    this.flags |= channel;
    if ((channel & DIRTY_LAYOUT) !== 0) this.counts.layout += 1;
    if ((channel & DIRTY_GEOM) !== 0) this.counts.geom += 1;
    if ((channel & DIRTY_FIELD) !== 0) this.counts.field += 1;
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
    this.flags |= DIRTY_FIELD;
    if (end > start) {
      this.fieldRanges.push([start, end]);
      this.counts.field += 1;
    }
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

  snapshot() {
    const merged = this.fieldRanges.length === 0 ? [] : mergeDirtyRanges(this.fieldRanges);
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
    return result;
  }

  clear() {
    this.flags = 0;
    this.fieldRanges.length = 0;
    this.counts.layout = 0;
    this.counts.geom = 0;
    this.counts.field = 0;
    return this;
  }
}

export function createDirtyTracker() {
  return new DirtyTracker();
}
