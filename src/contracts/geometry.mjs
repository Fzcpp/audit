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

// Describe a rejected value without ever throwing: String() itself throws on
// null-prototype objects, and a hostile toString can throw anything.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${describeValue(value)}`);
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
  // Read every field exactly once into locals: a getter that changes value between
  // reads must not smuggle an unvalidated value past the finite-number checks.
  const xPrimary = input.x;
  const x0 = xPrimary === undefined ? input.x0 : undefined;
  const x = xPrimary !== undefined ? xPrimary : (x0 !== undefined ? x0 : input.left);
  const yPrimary = input.y;
  const y0 = yPrimary === undefined ? input.y0 : undefined;
  const y = yPrimary !== undefined ? yPrimary : (y0 !== undefined ? y0 : input.top);
  let width = input.width;
  let height = input.height;
  if (width === undefined) {
    const wAlias = input.w;
    if (wAlias !== undefined) width = wAlias;
  }
  if (height === undefined) {
    const hAlias = input.h;
    if (hAlias !== undefined) height = hAlias;
  }
  if (width === undefined) {
    const x1 = input.x1;
    if (x1 !== undefined && x !== undefined) width = x1 - x;
  }
  if (height === undefined) {
    const y1 = input.y1;
    if (y1 !== undefined && y !== undefined) height = y1 - y;
  }
  return { x, y, width, height };
}

export function normalizeRect(input, options = {}) {
  const { x, y, width, height } = extractRectFields(input, 'normalizeRect');
  assertFiniteNumber(x, 'rect.x');
  assertFiniteNumber(y, 'rect.y');
  assertFiniteNumber(width, 'rect.width');
  assertFiniteNumber(height, 'rect.height');
  // null/undefined options mean "absent options"; never read properties off them.
  const opts = options == null ? {} : options;
  const allowNegative = isNonNegativeSizeAllowed(opts);
  const allowNegW = allowNegative || opts.allowNegativeWidth === true;
  const allowNegH = allowNegative || opts.allowNegativeHeight === true;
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
  if (!Number.isFinite(x1) || !Number.isFinite(y1)) {
    throw new RangeError(`rectToBounds: computed bounds (${String(x1)}, ${String(y1)}) overflow finite f32`);
  }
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
    throw new RangeError(`convertRectSpace: spaces must be one of ${COORD_SPACES.join(', ')}; got '${describeValue(fromSpace)}' -> '${describeValue(toSpace)}'`);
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
  if (!Number.isFinite(right) || !Number.isFinite(bottom)) {
    throw new RangeError('intersectRects: computed right/bottom edge overflowed to Infinity');
  }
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
  const width = right - x;
  const height = bottom - y;
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    throw new RangeError('unionRects: computed union size overflowed to Infinity');
  }
  return Object.freeze({ x, y, width, height });
}

// Subtract `cut` from `rect`; returns array of 0..4 non-overlapping {x,y,width,height} rects.
export function subtractRect(rect, cut, options = {}) {
  const r = normalizeRect(rect, options);
  const c = normalizeRect(cut, options);
  const inter = intersectRects(r, c, { ...(options || {}), includeEmpty: false });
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
  // Canonicalize -0 to +0 so gap arithmetic and downstream comparisons never see -0.
  if (gap === 0) gap = 0;
  if (maxGap !== null && typeof maxGap === 'object') {
    const secondOpts = maxGap;
    // When a third options argument is also declared, the two options objects must
    // agree on every shared key; differing declarations are ambiguous and must
    // never silently drop one (same rule as positional-vs-options maxGap below).
    const thirdDeclared = arguments.length >= 3 && arguments[2] !== undefined
      && arguments[2] !== null && typeof arguments[2] === 'object';
    if (thirdDeclared) {
      const thirdOpts = arguments[2];
      for (const key of ['maxGap', 'format', 'maxByteLength', 'keepEmpty']) {
        if (secondOpts[key] !== undefined && thirdOpts[key] !== undefined && secondOpts[key] !== thirdOpts[key]) {
          throw new RangeError(`mergeByteRanges: conflicting ${key} declarations (${describeValue(secondOpts[key])} vs ${describeValue(thirdOpts[key])})`);
        }
      }
      opts = { ...thirdOpts, ...secondOpts };
    } else {
      opts = secondOpts;
    }
    gap = opts.maxGap !== undefined ? opts.maxGap : 0;
    if (gap === 0) gap = 0;
  } else if (opts && typeof opts === 'object' && opts.maxGap !== undefined) {
    // A caller that declares maxGap twice must agree with itself: differing values are
    // ambiguous and must never silently drop one declaration. Callers who pass only
    // options.maxGap (positional omitted, defaulting to 0) are unaffected.
    const optGap = opts.maxGap;
    // Raw arguments[1]: the defaulted parameter cannot distinguish omitted/undefined from explicit 0.
    const positionalDeclared = arguments.length >= 2 && arguments[1] !== undefined;
    if (positionalDeclared && optGap !== maxGap) {
      throw new RangeError(`mergeByteRanges: conflicting maxGap declarations (positional ${describeValue(maxGap)} vs options.maxGap ${describeValue(optGap)})`);
    }
    if (!positionalDeclared) gap = optGap;
  }
  if (!Number.isInteger(gap) || gap < 0) {
    throw new RangeError(`mergeByteRanges: maxGap must be a non-negative integer, got ${describeValue(gap)}`);
  }
  if (ranges == null) return [];
  if (typeof ranges === 'string' || typeof ranges[Symbol.iterator] !== 'function') {
    throw new TypeError('mergeByteRanges: expected an iterable of [start, end) byte ranges');
  }

  const input = Array.from(ranges);
  let format = opts && opts.format !== undefined ? opts.format : null;
  if (format !== null && format !== 'tuple' && format !== 'object') {
    throw new RangeError(`mergeByteRanges: options.format must be 'tuple' or 'object', got '${describeValue(format)}'`);
  }
  const maxByteLength = opts && opts.maxByteLength !== undefined ? opts.maxByteLength : undefined;
  if (maxByteLength !== undefined && (!Number.isSafeInteger(maxByteLength) || maxByteLength < 0)) {
    throw new RangeError(`mergeByteRanges: options.maxByteLength must be a non-negative safe integer, got ${describeValue(maxByteLength)}`);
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
      // Read each candidate field exactly once: a getter that flips between the
      // presence probe and the value read must not smuggle an unvalidated value.
      const itemStart = item.start;
      const itemEnd = item.end;
      if (itemStart !== undefined || itemEnd !== undefined) {
        start = itemStart;
        end = itemEnd;
      } else {
        const itemStartByte = item.startByte;
        const itemEndByte = item.endByte;
        if (itemStartByte !== undefined || itemEndByte !== undefined) {
          start = itemStartByte;
          end = itemEndByte;
        } else {
          const itemByteOffset = item.byteOffset;
          const itemByteLength = item.byteLength;
          if (itemByteOffset !== undefined && itemByteLength !== undefined) {
            start = itemByteOffset;
            end = itemByteOffset + itemByteLength;
          } else {
            throw new TypeError(`mergeByteRanges: object range at index ${i} lacks start/end (or byteOffset/byteLength)`);
          }
        }
      }
    } else {
      throw new TypeError(`mergeByteRanges: unsupported range entry at index ${i}: ${describeValue(item)}`);
    }

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new RangeError(`mergeByteRanges: invalid byte range [${describeValue(start)}, ${describeValue(end)}) at index ${i} (expected safe integers with 0 <= start <= end)`);
    }
    // Canonicalize -0 boundaries to +0 (Number.isSafeInteger(-0) is true and start < 0 is false).
    if (start === 0) start = 0;
    if (end === 0) end = 0;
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
