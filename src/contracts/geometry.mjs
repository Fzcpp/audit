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
// null-prototype objects and on Symbols in numeric contexts, and a hostile
// toString / Symbol.toPrimitive can throw anything. typeof + constructor
// name never trigger user code.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function describeRejected(value) {
  if (typeof value === 'symbol') return '<symbol>';
  if (value !== null && typeof value === 'object') {
    try {
      const ctor = value.constructor;
      const name = ctor && typeof ctor.name === 'string' && ctor.name !== '' ? ctor.name : 'Object';
      return `<${name}>`;
    } catch {
      return '<object>';
    }
  }
  return describeValue(value);
}

// Labels are contract-owned strings in normal use, but a hostile caller can
// pass a Symbol or a throwing toPrimitive object; never interpolate raw.
function describeLabel(label) {
  if (typeof label === 'string') return label;
  return describeRejected(label);
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${describeLabel(label)}: expected finite number, got ${describeRejected(value)}`);
  }
  return value;
}

// Canonicalize -0 to +0: a -0 coordinate serializes as "-0", fails
// SameValue round-trips, and leaks a sign bit the f64 pipeline never means.
function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

export function assertF32Offset(value, label = 'offset') {
  assertFiniteNumber(value, label);
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`${describeLabel(label)}: value ${describeValue(value)} is not representable as a finite f32`);
  }
  return normalizeZero(value);
}

// Option keys are read exactly once into a snapshot. A throwing getter (or a
// revoked proxy) becomes a contract TypeError, never the getter's own error.
function readOptions(options, label) {
  const opts = options == null ? {} : options;
  if (typeof opts !== 'object' && typeof opts !== 'function') {
    throw new TypeError(`${label}: options must be an object`);
  }
  const read = (key) => {
    try {
      return opts[key];
    } catch {
      throw new TypeError(`${label}: options.${key} could not be read`);
    }
  };
  return {
    allowNegativeSize: read('allowNegativeSize') === true,
    allowNegative: read('allowNegative') === true,
    allowNegativeWidth: read('allowNegativeWidth') === true,
    allowNegativeHeight: read('allowNegativeHeight') === true,
    fround: read('fround'),
    includeEmpty: read('includeEmpty') === true,
  };
}

function isNonNegativeSizeAllowed(snap) {
  return snap.allowNegativeSize || snap.allowNegative;
}

// Read one rect field. Every field is read exactly once so a getter that
// flips between the presence probe and the value read cannot smuggle an
// unvalidated value past the finite-number checks. A throwing getter or a
// revoked proxy converts to a contract TypeError; `isRect` catches it.
function readRectField(input, key, label) {
  try {
    return input[key];
  } catch {
    throw new TypeError(`${label}: field "${key}" could not be read`);
  }
}

function extractRectFields(input, label) {
  if (!isObject(input)) {
    throw new TypeError(`${label}: expected a rect object { x, y, width, height }`);
  }
  const read = (key) => readRectField(input, key, label);
  const xPrimary = read('x');
  const x0 = xPrimary === undefined ? read('x0') : undefined;
  const x = xPrimary !== undefined ? xPrimary : (x0 !== undefined ? x0 : read('left'));
  const yPrimary = read('y');
  const y0 = yPrimary === undefined ? read('y0') : undefined;
  const y = yPrimary !== undefined ? yPrimary : (y0 !== undefined ? y0 : read('top'));
  let width = read('width');
  let height = read('height');
  if (width === undefined) {
    const wAlias = read('w');
    if (wAlias !== undefined) width = wAlias;
  }
  if (height === undefined) {
    const hAlias = read('h');
    if (hAlias !== undefined) height = hAlias;
  }
  // x1/y1-derived sizes subtract finite numbers only; anything else (BigInt,
  // Number object, string) leaves width/height undefined so the finite-number
  // check below rejects with a contract TypeError instead of a raw coercion
  // error (BigInt mixing) or a silently coerced value (valueOf).
  if (width === undefined) {
    const x1 = read('x1');
    if (x1 !== undefined && Number.isFinite(x) && Number.isFinite(x1)) {
      width = normalizeZero(x1 - x);
    } else if (x1 !== undefined) {
      // Carry the offending x1 through so the finite-number check names
      // rect.width (not a generic undefined) as the rejected field.
      width = x1;
    }
  }
  if (height === undefined) {
    const y1 = read('y1');
    if (y1 !== undefined && Number.isFinite(y) && Number.isFinite(y1)) {
      height = normalizeZero(y1 - y);
    } else if (y1 !== undefined) {
      height = y1;
    }
  }
  const finiteOr = (v) => (typeof v === 'number' && Number.isFinite(v) ? normalizeZero(v) : v);
  return { x: finiteOr(x), y: finiteOr(y), width: finiteOr(width), height: finiteOr(height) };
}

export function normalizeRect(input, options = {}) {
  const { x, y, width, height } = extractRectFields(input, 'normalizeRect');
  assertFiniteNumber(x, 'rect.x');
  assertFiniteNumber(y, 'rect.y');
  assertFiniteNumber(width, 'rect.width');
  assertFiniteNumber(height, 'rect.height');
  // null/undefined options mean "absent options"; never read properties off them.
  const snap = readOptions(options, 'normalizeRect');
  const allowNegative = isNonNegativeSizeAllowed(snap);
  const allowNegW = allowNegative || snap.allowNegativeWidth;
  const allowNegH = allowNegative || snap.allowNegativeHeight;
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
  // Array.isArray throws on revoked proxies; ArrayBuffer.isView does not.
  let isSeq = false;
  try {
    isSeq = Array.isArray(tuple) || ArrayBuffer.isView(tuple);
  } catch {
    isSeq = false;
  }
  if (!isSeq) {
    throw new TypeError('normalizeRectTuple: expected [x, y, width, height] array or TypedArray');
  }
  let len;
  try {
    len = tuple.length;
  } catch {
    throw new TypeError('normalizeRectTuple: tuple length could not be read');
  }
  if (len !== 4) {
    throw new RangeError(`normalizeRectTuple: expected exactly 4 elements [x, y, width, height], got length ${len}`);
  }
  let x; let y; let width; let height;
  try {
    x = tuple[0]; y = tuple[1]; width = tuple[2]; height = tuple[3];
  } catch {
    throw new TypeError('normalizeRectTuple: tuple elements could not be read');
  }
  return normalizeRect({ x, y, width, height }, options);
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
  const x1 = normalizeZero(Math.fround(r.x + r.width));
  const y1 = normalizeZero(Math.fround(r.y + r.height));
  if (!Number.isFinite(x1) || !Number.isFinite(y1)) {
    throw new RangeError(`rectToBounds: computed bounds (${String(x1)}, ${String(y1)}) overflow finite f32`);
  }
  return Object.freeze({ x0: r.x, y0: r.y, x1, y1, width: r.width, height: r.height });
}

function resolveCoordOptions(options) {
  const snap = readOptions(options, 'geometry options');
  if (snap.fround !== undefined && typeof snap.fround !== 'boolean') {
    throw new TypeError(`fround option must be a boolean, got ${describeRejected(snap.fround)}`);
  }
  return {
    fround: snap.fround !== false,
    allowNegativeSize: isNonNegativeSizeAllowed(snap),
    allowNegativeWidth: snap.allowNegativeWidth,
    allowNegativeHeight: snap.allowNegativeHeight,
  };
}

export function localToScreen(rect, originX, originY, options = {}) {
  const opts = resolveCoordOptions(options);
  assertF32Offset(originX, 'originX');
  assertF32Offset(originY, 'originY');
  const r = normalizeRect(rect, opts);
  const round = opts.fround ? Math.fround : (v) => v;
  const ox = normalizeZero(opts.fround ? Math.fround(originX) : originX);
  const oy = normalizeZero(opts.fround ? Math.fround(originY) : originY);
  const x = normalizeZero(round(round(r.x) + ox));
  const y = normalizeZero(round(round(r.y) + oy));
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError(`localToScreen: computed screen position (${String(x)}, ${String(y)}) is not finite`);
  }
  return Object.freeze({ x, y, width: r.width, height: r.height });
}

export function screenToLocal(rect, originX, originY, options = {}) {
  const opts = resolveCoordOptions(options);
  assertF32Offset(originX, 'originX');
  assertF32Offset(originY, 'originY');
  const r = normalizeRect(rect, opts);
  const round = opts.fround ? Math.fround : (v) => v;
  const ox = normalizeZero(opts.fround ? Math.fround(originX) : originX);
  const oy = normalizeZero(opts.fround ? Math.fround(originY) : originY);
  const x = normalizeZero(round(round(r.x) - ox));
  const y = normalizeZero(round(round(r.y) - oy));
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError(`screenToLocal: computed local position (${String(x)}, ${String(y)}) is not finite`);
  }
  return Object.freeze({ x, y, width: r.width, height: r.height });
}

export function convertRectSpace(rect, fromSpace, toSpace, originX = 0, originY = 0, options = {}) {
  if (!COORD_SPACES.includes(fromSpace) || !COORD_SPACES.includes(toSpace)) {
    throw new RangeError(`convertRectSpace: spaces must be one of ${COORD_SPACES.join(', ')}; got '${describeRejected(fromSpace)}' -> '${describeRejected(toSpace)}'`);
  }
  // Same-space conversion is the identity, but the declared origins and
  // options are still validated: silently accepting NaN origins or a
  // non-boolean fround here would let callers believe a transform ran.
  const opts = resolveCoordOptions(options);
  assertF32Offset(originX, 'originX');
  assertF32Offset(originY, 'originY');
  if (fromSpace === toSpace) return normalizeRect(rect, opts);
  if (fromSpace === COORD_COMPONENT_RELATIVE) return localToScreen(rect, originX, originY, opts);
  return screenToLocal(rect, originX, originY, opts);
}

export function rectsIntersect(a, b, options = {}) {
  const ra = normalizeRect(a, options);
  const rb = normalizeRect(b, options);
  // Edge sums can overflow to Infinity for finite inputs near f64 max;
  // comparisons against Infinity stay monotone, so no spurious throw here.
  return ra.x < rb.x + rb.width && rb.x < ra.x + ra.width
    && ra.y < rb.y + rb.height && rb.y < ra.y + ra.height;
}

export function intersectRects(a, b, options = {}) {
  const ra = normalizeRect(a, options);
  const rb = normalizeRect(b, options);
  const x = normalizeZero(Math.max(ra.x, rb.x));
  const y = normalizeZero(Math.max(ra.y, rb.y));
  const right = Math.min(ra.x + ra.width, rb.x + rb.width);
  const bottom = Math.min(ra.y + ra.height, rb.y + rb.height);
  if (!Number.isFinite(right) || !Number.isFinite(bottom)) {
    throw new RangeError('intersectRects: computed right/bottom edge overflowed to Infinity');
  }
  if (right < x || bottom < y) return null;
  if (right === x || bottom === y) {
    const snap = readOptions(options, 'intersectRects');
    return snap.includeEmpty
      ? Object.freeze({ x, y, width: 0, height: 0 })
      : null;
  }
  const width = normalizeZero(right - x);
  const height = normalizeZero(bottom - y);
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    throw new RangeError('intersectRects: computed intersection size overflowed to Infinity');
  }
  return Object.freeze({ x, y, width, height });
}

export function unionRects(a, b, options = {}) {
  const ra = normalizeRect(a, options);
  const rb = normalizeRect(b, options);
  const x = normalizeZero(Math.min(ra.x, rb.x));
  const y = normalizeZero(Math.min(ra.y, rb.y));
  const right = Math.max(ra.x + ra.width, rb.x + rb.width);
  const bottom = Math.max(ra.y + ra.height, rb.y + rb.height);
  const width = normalizeZero(right - x);
  const height = normalizeZero(bottom - y);
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    throw new RangeError('unionRects: computed union size overflowed to Infinity');
  }
  return Object.freeze({ x, y, width, height });
}

// Subtract `cut` from `rect`; returns array of 0..4 non-overlapping {x,y,width,height} rects.
export function subtractRect(rect, cut, options = {}) {
  const r = normalizeRect(rect, options);
  const c = normalizeRect(cut, options);
  const carried = options == null ? {} : options;
  const inter = intersectRects(r, c, { ...carried, includeEmpty: false });
  if (!inter) return [r];
  const rRight = r.x + r.width;
  const rBottom = r.y + r.height;
  if (!Number.isFinite(rRight) || !Number.isFinite(rBottom)) {
    throw new RangeError('subtractRect: computed right/bottom edge overflowed to Infinity');
  }
  const iRight = inter.x + inter.width;
  const iBottom = inter.y + inter.height;
  const out = [];
  const push = (rect2) => {
    if (!Number.isFinite(rect2.width) || !Number.isFinite(rect2.height)) {
      throw new RangeError('subtractRect: computed fragment size overflowed to Infinity');
    }
    out.push(Object.freeze({
      x: normalizeZero(rect2.x), y: normalizeZero(rect2.y),
      width: normalizeZero(rect2.width), height: normalizeZero(rect2.height),
    }));
  };
  if (inter.y > r.y) push({ x: r.x, y: r.y, width: r.width, height: inter.y - r.y });
  if (iBottom < rBottom) push({ x: r.x, y: iBottom, width: r.width, height: rBottom - iBottom });
  if (inter.x > r.x) push({ x: r.x, y: inter.y, width: inter.x - r.x, height: inter.height });
  if (iRight < rRight) push({ x: iRight, y: inter.y, width: rRight - iRight, height: inter.height });
  return out;
}

export function subtractRects(rect, cuts, options = {}) {
  let iteratorFn;
  try {
    iteratorFn = cuts == null ? undefined : cuts[Symbol.iterator];
  } catch {
    throw new TypeError('subtractRects: cuts must be an iterable of rects');
  }
  if (typeof cuts === 'string' || typeof iteratorFn !== 'function') {
    throw new TypeError('subtractRects: cuts must be an iterable of rects');
  }
  let fragments = [normalizeRect(rect, options)];
  let cutList;
  try {
    cutList = Array.from(cuts);
  } catch {
    throw new TypeError('subtractRects: cuts iterator threw during collection');
  }
  for (const cut of cutList) {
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
// Snapshot the four merge options from one options object. Every key is read
// exactly once here, so conflicting-declaration checks and the merge itself
// observe the same values (a flipping getter cannot pass the conflict check
// with one value and take effect with another). A throwing getter or a
// revoked proxy converts to a contract TypeError.
function snapshotMergeOptions(src, label) {
  const snap = {};
  for (const key of ['maxGap', 'format', 'maxByteLength', 'keepEmpty']) {
    try {
      snap[key] = src[key];
    } catch {
      throw new TypeError(`${label}: options.${key} could not be read`);
    }
  }
  return snap;
}

export function mergeByteRanges(ranges, maxGap = 0, options = {}) {
  let snap;
  let gap = maxGap;
  // Canonicalize -0 to +0 so gap arithmetic and downstream comparisons never see -0.
  if (gap === 0) gap = 0;
  if (maxGap !== null && typeof maxGap === 'object') {
    const secondSnap = snapshotMergeOptions(maxGap, 'mergeByteRanges');
    // When a third options argument is also declared, the two options objects must
    // agree on every shared key; differing declarations are ambiguous and must
    // never silently drop one (same rule as positional-vs-options maxGap below).
    const thirdDeclared = arguments.length >= 3 && arguments[2] !== undefined
      && arguments[2] !== null && typeof arguments[2] === 'object';
    if (thirdDeclared) {
      const thirdSnap = snapshotMergeOptions(arguments[2], 'mergeByteRanges');
      for (const key of ['maxGap', 'format', 'maxByteLength', 'keepEmpty']) {
        if (secondSnap[key] !== undefined && thirdSnap[key] !== undefined && secondSnap[key] !== thirdSnap[key]) {
          throw new RangeError(`mergeByteRanges: conflicting ${key} declarations (${describeRejected(secondSnap[key])} vs ${describeRejected(thirdSnap[key])})`);
        }
      }
      snap = { ...thirdSnap, ...secondSnap };
    } else {
      snap = secondSnap;
    }
    gap = snap.maxGap !== undefined ? snap.maxGap : 0;
    if (gap === 0) gap = 0;
  } else {
    snap = (options && typeof options === 'object' || typeof options === 'function')
      ? snapshotMergeOptions(options, 'mergeByteRanges')
      : { maxGap: undefined, format: undefined, maxByteLength: undefined, keepEmpty: undefined };
    if (snap.maxGap !== undefined) {
      // A caller that declares maxGap twice must agree with itself: differing values are
      // ambiguous and must never silently drop one declaration. Callers who pass only
      // options.maxGap (positional omitted, defaulting to 0) are unaffected.
      const optGap = snap.maxGap;
      // Raw arguments[1]: the defaulted parameter cannot distinguish omitted/undefined from explicit 0.
      const positionalDeclared = arguments.length >= 2 && arguments[1] !== undefined;
      if (positionalDeclared && optGap !== maxGap) {
        throw new RangeError(`mergeByteRanges: conflicting maxGap declarations (positional ${describeRejected(maxGap)} vs options.maxGap ${describeRejected(optGap)})`);
      }
      if (!positionalDeclared) gap = optGap;
    }
  }
  if (!Number.isInteger(gap) || gap < 0) {
    throw new RangeError(`mergeByteRanges: maxGap must be a non-negative integer, got ${describeRejected(gap)}`);
  }
  // Options are validated even for empty/null input: silently returning []
  // for a bad format would hide a caller bug.
  let format = snap.format !== undefined ? snap.format : null;
  if (format !== null && format !== 'tuple' && format !== 'object') {
    throw new RangeError(`mergeByteRanges: options.format must be 'tuple' or 'object', got '${describeRejected(format)}'`);
  }
  const maxByteLength = snap.maxByteLength !== undefined ? snap.maxByteLength : undefined;
  if (maxByteLength !== undefined && (!Number.isSafeInteger(maxByteLength) || maxByteLength < 0)) {
    throw new RangeError(`mergeByteRanges: options.maxByteLength must be a non-negative safe integer, got ${describeRejected(maxByteLength)}`);
  }
  const keepEmpty = snap.keepEmpty === true;
  if (ranges == null) return [];
  let rangesIterator;
  try {
    rangesIterator = typeof ranges === 'string' ? undefined : ranges[Symbol.iterator];
  } catch {
    throw new TypeError('mergeByteRanges: expected an iterable of [start, end) byte ranges');
  }
  if (typeof rangesIterator !== 'function') {
    throw new TypeError('mergeByteRanges: expected an iterable of [start, end) byte ranges');
  }

  let input;
  try {
    input = Array.from(ranges);
  } catch {
    throw new TypeError('mergeByteRanges: ranges iterator threw during collection');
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
    // Array.isArray throws on revoked proxies; treat those as unreadable
    // entries with a contract TypeError instead of the proxy engine error.
    let isSeqItem = false;
    try {
      isSeqItem = Array.isArray(item) || ArrayBuffer.isView(item);
    } catch {
      throw new TypeError(`mergeByteRanges: range at index ${i} could not be read`);
    }
    if (isSeqItem) {
      if (!formatDecided) {
        format = 'tuple';
        formatDecided = true;
      }
      let tlen;
      try {
        tlen = item.length;
      } catch {
        throw new TypeError(`mergeByteRanges: range at index ${i} could not be read`);
      }
      if (tlen < 2) {
        throw new RangeError(`mergeByteRanges: tuple range at index ${i} must have [start, end]`);
      }
      try {
        start = item[0];
        end = item[1];
      } catch {
        throw new TypeError(`mergeByteRanges: range at index ${i} could not be read`);
      }
    } else if (typeof item === 'object') {
      if (!formatDecided) {
        format = 'object';
        formatDecided = true;
      }
      // Read each candidate field exactly once: a getter that flips between the
      // presence probe and the value read must not smuggle an unvalidated value.
      // A throwing getter converts to a contract TypeError.
      const readItem = (key) => {
        try {
          return item[key];
        } catch {
          throw new TypeError(`mergeByteRanges: range at index ${i} field "${key}" could not be read`);
        }
      };
      const itemStart = readItem('start');
      const itemEnd = readItem('end');
      if (itemStart !== undefined || itemEnd !== undefined) {
        start = itemStart;
        end = itemEnd;
      } else {
        const itemStartByte = readItem('startByte');
        const itemEndByte = readItem('endByte');
        if (itemStartByte !== undefined || itemEndByte !== undefined) {
          start = itemStartByte;
          end = itemEndByte;
        } else {
          const itemByteOffset = readItem('byteOffset');
          const itemByteLength = readItem('byteLength');
          if (itemByteOffset !== undefined && itemByteLength !== undefined) {
            // Sum only finite numbers; BigInt mixing errors, string concat and
            // valueOf coercion must surface as RangeError via the safe-integer
            // check below, not as a raw engine error or a coerced value.
            if (typeof itemByteOffset === 'number' && typeof itemByteLength === 'number'
              && Number.isFinite(itemByteOffset) && Number.isFinite(itemByteLength)) {
              start = itemByteOffset;
              end = itemByteOffset + itemByteLength;
            } else {
              start = itemByteOffset;
              end = NaN;
            }
          } else {
            throw new TypeError(`mergeByteRanges: object range at index ${i} lacks start/end (or byteOffset/byteLength)`);
          }
        }
      }
    } else {
      throw new TypeError(`mergeByteRanges: unsupported range entry at index ${i}: ${describeRejected(item)}`);
    }

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new RangeError(`mergeByteRanges: invalid byte range [${describeRejected(start)}, ${describeRejected(end)}) at index ${i} (expected safe integers with 0 <= start <= end)`);
    }
    // Canonicalize -0 boundaries to +0 (Number.isSafeInteger(-0) is true and start < 0 is false).
    if (start === 0) start = 0;
    if (end === 0) end = 0;
    if (maxByteLength !== undefined && end > maxByteLength) {
      throw new RangeError(`mergeByteRanges: byte range [${start}, ${end}) exceeds maxByteLength ${maxByteLength} at index ${i}`);
    }
    if (end > start || keepEmpty) {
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
