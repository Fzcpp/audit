// Cross-module geometry, coordinate-space and half-open byte-range contracts.
//
// Coordinate spaces match `src/layout-scheduler/scheduler.mjs`:
//   'component-relative' : box coordinates relative to component origin (x, y)
//   'screen-absolute'    : box coordinates in screen space (component origin + offset)
//
// Precision contract matches `src/runtime/geometry.mjs` and
// `LayoutScheduler._writeAbsoluteInto`: coordinate arithmetic is rounded with
// Math.fround at each step by default ({ fround: false } opts out into f64).

export const COORD_COMPONENT_RELATIVE = 'component-relative';
export const COORD_SCREEN_ABSOLUTE = 'screen-absolute';
export const COORD_SPACES = Object.freeze([COORD_COMPONENT_RELATIVE, COORD_SCREEN_ABSOLUTE]);

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

export function assertF32Offset(value, label = 'offset') {
  assertFiniteNumber(value, label);
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`${label}: value ${value} is not representable as a finite f32`);
  }
  return value;
}

function isNonNegativeSizeAllowed(options) {
  return options && (options.allowNegativeSize === true || options.allowNegative === true);
}

function extractRectFields(input, label) {
  if (!isObject(input)) {
    throw new TypeError(`${label}: expected a rect object { x, y, width, height }`);
  }
  const x = input.x !== undefined ? input.x : (input.x0 !== undefined ? input.x0 : input.left);
  const y = input.y !== undefined ? input.y : (input.y0 !== undefined ? input.y0 : input.top);
  let width = input.width;
  let height = input.height;
  if (width === undefined && input.w !== undefined) width = input.w;
  if (height === undefined && input.h !== undefined) height = input.h;
  if (width === undefined && input.x1 !== undefined && x !== undefined) width = input.x1 - x;
  if (height === undefined && input.y1 !== undefined && y !== undefined) height = input.y1 - y;
  return { x, y, width, height };
}

export function normalizeRect(input, options = {}) {
  const { x, y, width, height } = extractRectFields(input, 'normalizeRect');
  assertFiniteNumber(x, 'rect.x');
  assertFiniteNumber(y, 'rect.y');
  assertFiniteNumber(width, 'rect.width');
  assertFiniteNumber(height, 'rect.height');
  const allowNegative = isNonNegativeSizeAllowed(options);
  const allowNegW = allowNegative || options.allowNegativeWidth === true;
  const allowNegH = allowNegative || options.allowNegativeHeight === true;
  if (!allowNegW && width < 0) {
    throw new RangeError(`normalizeRect: rect.width must be non-negative (pass { allowNegativeSize: true } to allow), got ${width}`);
  }
  if (!allowNegH && height < 0) {
    throw new RangeError(`normalizeRect: rect.height must be non-negative (pass { allowNegativeSize: true } to allow), got ${height}`);
  }
  return Object.freeze({ x, y, width, height });
}

export function validateRect(input, options = {}) {
  normalizeRect(input, options);
  return true;
}

export function isRect(input, options = {}) {
  try {
    return normalizeRect(input, options) !== null;
  } catch {
    return false;
  }
}

export function normalizeRectTuple(tuple, options = {}) {
  if (!Array.isArray(tuple) && !ArrayBuffer.isView(tuple)) {
    throw new TypeError('normalizeRectTuple: expected [x, y, width, height] array or TypedArray');
  }
  if (tuple.length !== 4) {
    throw new RangeError(`normalizeRectTuple: expected exactly 4 elements [x, y, width, height], got length ${tuple.length}`);
  }
  return normalizeRect({ x: tuple[0], y: tuple[1], width: tuple[2], height: tuple[3] }, options);
}

export function rectToTuple(rect, options = {}) {
  const r = normalizeRect(rect, options);
  return [r.x, r.y, r.width, r.height];
}

export function boundsToRect(bounds, options = {}) {
  return normalizeRect(bounds, options);
}

export function rectToBounds(rect, options = {}) {
  const r = normalizeRect(rect, options);
  const x1 = Math.fround(r.x + r.width);
  const y1 = Math.fround(r.y + r.height);
  return Object.freeze({ x0: r.x, y0: r.y, x1, y1, width: r.width, height: r.height });
}

function resolveCoordOptions(options) {
  const opts = options || {};
  if (opts.fround !== undefined && typeof opts.fround !== 'boolean') {
    throw new TypeError(`fround option must be a boolean, got ${String(opts.fround)}`);
  }
  return {
    fround: opts.fround !== false,
    allowNegativeSize: isNonNegativeSizeAllowed(opts),
    allowNegativeWidth: opts.allowNegativeWidth === true,
    allowNegativeHeight: opts.allowNegativeHeight === true,
  };
}

export function localToScreen(rect, originX, originY, options = {}) {
  assertF32Offset(originX, 'originX');
  assertF32Offset(originY, 'originY');
  const r = normalizeRect(rect, options);
  const opts = resolveCoordOptions(options);
  const round = opts.fround ? Math.fround : (v) => v;
  const ox = opts.fround ? Math.fround(originX) : originX;
  const oy = opts.fround ? Math.fround(originY) : originY;
  const x = round(round(r.x) + ox);
  const y = round(round(r.y) + oy);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError(`localToScreen: computed screen position (${String(x)}, ${String(y)}) is not finite`);
  }
  return Object.freeze({ x, y, width: r.width, height: r.height });
}

export function screenToLocal(rect, originX, originY, options = {}) {
  assertF32Offset(originX, 'originX');
  assertF32Offset(originY, 'originY');
  const r = normalizeRect(rect, options);
  const opts = resolveCoordOptions(options);
  const round = opts.fround ? Math.fround : (v) => v;
  const ox = opts.fround ? Math.fround(originX) : originX;
  const oy = opts.fround ? Math.fround(originY) : originY;
  const x = round(round(r.x) - ox);
  const y = round(round(r.y) - oy);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError(`screenToLocal: computed local position (${String(x)}, ${String(y)}) is not finite`);
  }
  return Object.freeze({ x, y, width: r.width, height: r.height });
}

export function convertRectSpace(rect, fromSpace, toSpace, originX = 0, originY = 0, options = {}) {
  if (!COORD_SPACES.includes(fromSpace) || !COORD_SPACES.includes(toSpace)) {
    throw new RangeError(`convertRectSpace: spaces must be one of ${COORD_SPACES.join(', ')}; got '${String(fromSpace)}' -> '${String(toSpace)}'`);
  }
  if (fromSpace === toSpace) return normalizeRect(rect, options);
  if (fromSpace === COORD_COMPONENT_RELATIVE) return localToScreen(rect, originX, originY, options);
  return screenToLocal(rect, originX, originY, options);
}

export function rectsIntersect(a, b, options = {}) {
  const ra = normalizeRect(a, options);
  const rb = normalizeRect(b, options);
  return ra.x < rb.x + rb.width && rb.x < ra.x + ra.width
    && ra.y < rb.y + rb.height && rb.y < ra.y + ra.height;
}

export function intersectRects(a, b, options = {}) {
  const ra = normalizeRect(a, options);
  const rb = normalizeRect(b, options);
  const x = Math.max(ra.x, rb.x);
  const y = Math.max(ra.y, rb.y);
  const right = Math.min(ra.x + ra.width, rb.x + rb.width);
  const bottom = Math.min(ra.y + ra.height, rb.y + rb.height);
  if (right < x || bottom < y) return null;
  if (right === x || bottom === y) {
    return options && options.includeEmpty === true
      ? Object.freeze({ x, y, width: 0, height: 0 })
      : null;
  }
  return Object.freeze({ x, y, width: right - x, height: bottom - y });
}

export function unionRects(a, b, options = {}) {
  const ra = normalizeRect(a, options);
  const rb = normalizeRect(b, options);
  const x = Math.min(ra.x, rb.x);
  const y = Math.min(ra.y, rb.y);
  const right = Math.max(ra.x + ra.width, rb.x + rb.width);
  const bottom = Math.max(ra.y + ra.height, rb.y + rb.height);
  return Object.freeze({ x, y, width: right - x, height: bottom - y });
}

// Subtract `cut` from `rect`; returns array of 0..4 non-overlapping {x,y,width,height} rects.
export function subtractRect(rect, cut, options = {}) {
  const r = normalizeRect(rect, options);
  const c = normalizeRect(cut, options);
  const inter = intersectRects(r, c, { includeEmpty: false });
  if (!inter) return [r];
  const rRight = r.x + r.width;
  const rBottom = r.y + r.height;
  const iRight = inter.x + inter.width;
  const iBottom = inter.y + inter.height;
  const out = [];
  if (inter.y > r.y) out.push(Object.freeze({ x: r.x, y: r.y, width: r.width, height: inter.y - r.y }));
  if (iBottom < rBottom) out.push(Object.freeze({ x: r.x, y: iBottom, width: r.width, height: rBottom - iBottom }));
  if (inter.x > r.x) out.push(Object.freeze({ x: r.x, y: inter.y, width: inter.x - r.x, height: inter.height }));
  if (iRight < rRight) out.push(Object.freeze({ x: iRight, y: inter.y, width: rRight - iRight, height: inter.height }));
  return out;
}

export function subtractRects(rect, cuts, options = {}) {
  if (cuts == null || typeof cuts[Symbol.iterator] !== 'function') {
    throw new TypeError('subtractRects: cuts must be an iterable of rects');
  }
  let fragments = [normalizeRect(rect, options)];
  for (const cut of cuts) {
    const next = [];
    for (const frag of fragments) next.push(...subtractRect(frag, cut, options));
    fragments = next;
  }
  return fragments;
}

// Merge half-open byte intervals [startByte, endByte).
// Input items may be [start, end] tuples (the exact tuple shape emitted by
// `src/ir/slots.mjs` applySlotOps when dirty[dirty.length-1] is an Array, and
// accepted by mergeDirtyRanges) or { start, end } / { startByte, endByte } /
// { byteOffset, byteLength } objects (applySlotOps pushes { start, end } into a
// fresh `[]` dirtyRanges array).
// Output format defaults to matching the first entry's shape (tuple -> tuple,
// object -> { start, end }), matching `src/ir/slots.mjs` mergeDirtyRanges, and
// can be forced via options.format ('tuple' | 'object').
// Merging rule: sorted by start, merged when `next.start - prev.end <= maxGap`
// (so maxGap=0 merges overlapping AND touching intervals, identical to
// `mergeDirtyRanges`). Empty intervals (start === end) are ignored by default
// (same as mergeDirtyRanges). Input array is never mutated.
export function mergeByteRanges(ranges, maxGap = 0, options = {}) {
  let opts = options;
  let gap = maxGap;
  if (maxGap !== null && typeof maxGap === 'object') {
    opts = maxGap;
    gap = opts.maxGap !== undefined ? opts.maxGap : 0;
  }
  if (!Number.isInteger(gap) || gap < 0) {
    throw new RangeError(`mergeByteRanges: maxGap must be a non-negative integer, got ${String(gap)}`);
  }
  if (ranges == null) return [];
  if (typeof ranges === 'string' || typeof ranges[Symbol.iterator] !== 'function') {
    throw new TypeError('mergeByteRanges: expected an iterable of [start, end) byte ranges');
  }

  const input = Array.from(ranges);
  let format = opts && opts.format !== undefined ? opts.format : null;
  if (format !== null && format !== 'tuple' && format !== 'object') {
    throw new RangeError(`mergeByteRanges: options.format must be 'tuple' or 'object', got '${String(format)}'`);
  }
  const maxByteLength = opts && opts.maxByteLength !== undefined ? opts.maxByteLength : undefined;
  if (maxByteLength !== undefined && (!Number.isSafeInteger(maxByteLength) || maxByteLength < 0)) {
    throw new RangeError(`mergeByteRanges: options.maxByteLength must be a non-negative safe integer, got ${String(maxByteLength)}`);
  }

  const intervals = [];
  let formatDecided = format !== null;
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (item === null || item === undefined) {
      throw new TypeError(`mergeByteRanges: range at index ${i} must not be null/undefined`);
    }
    let start;
    let end;
    if (Array.isArray(item) || ArrayBuffer.isView(item)) {
      if (!formatDecided) {
        format = 'tuple';
        formatDecided = true;
      }
      if (item.length < 2) {
        throw new RangeError(`mergeByteRanges: tuple range at index ${i} must have [start, end]`);
      }
      start = item[0];
      end = item[1];
    } else if (typeof item === 'object') {
      if (!formatDecided) {
        format = 'object';
        formatDecided = true;
      }
      if (item.start !== undefined || item.end !== undefined) {
        start = item.start;
        end = item.end;
      } else if (item.startByte !== undefined || item.endByte !== undefined) {
        start = item.startByte;
        end = item.endByte;
      } else if (item.byteOffset !== undefined && item.byteLength !== undefined) {
        start = item.byteOffset;
        end = item.byteOffset + item.byteLength;
      } else {
        throw new TypeError(`mergeByteRanges: object range at index ${i} lacks start/end (or byteOffset/byteLength)`);
      }
    } else {
      throw new TypeError(`mergeByteRanges: unsupported range entry at index ${i}: ${String(item)}`);
    }

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new RangeError(`mergeByteRanges: invalid byte range [${String(start)}, ${String(end)}) at index ${i} (expected safe integers with 0 <= start <= end)`);
    }
    if (maxByteLength !== undefined && end > maxByteLength) {
      throw new RangeError(`mergeByteRanges: byte range [${start}, ${end}) exceeds maxByteLength ${maxByteLength} at index ${i}`);
    }
    if (end > start || (opts && opts.keepEmpty === true)) {
      intervals.push([start, end]);
    }
  }

  intervals.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval[0] - last[1] <= gap) {
      if (interval[1] > last[1]) last[1] = interval[1];
    } else {
      merged.push([interval[0], interval[1]]);
    }
  }

  if (format === 'tuple') return merged.map(([start, end]) => [start, end]);
  return merged.map(([start, end]) => ({ start, end }));
}
