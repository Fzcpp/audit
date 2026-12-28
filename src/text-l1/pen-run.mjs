import { readGlyphAdvanceFromSource, createKerningLookup, numericOrUndefined } from './advance-cache.mjs';

const DEFAULT_WHITE_SPACE = 'normal';

// String() on a hostile object (throwing toString/valueOf/Symbol.toPrimitive,
// a revoked Proxy, or a Symbol() value) must degrade to the fallback instead
// of escaping the public contract. Callers pass either a string result or a
// per-call-site sentinel ('' / undefined) and decide what it means.
function safeString(value, fallback) {
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function safeToLowerString(value, fallback) {
  try {
    return String(value).toLowerCase();
  } catch {
    return fallback;
  }
}

function safeIsObject(v) {
  try {
    return v != null && typeof v === 'object';
  } catch {
    return false;
  }
}

export function iterateCodePoints(text, callback) {
  const s = text == null ? '' : safeString(text, '');
  const fn = typeof callback === 'function' ? callback : null;
  let count = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i);
    if (fn) fn(cp, count, String.fromCodePoint(cp), i);
    i += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

export function codePointsOf(text) {
  const s = text == null ? '' : safeString(text, '');
  let count = 0;
  for (let i = 0; i < s.length; ) {
    i += s.codePointAt(i) > 0xffff ? 2 : 1;
    count += 1;
  }
  const out = new Uint32Array(count);
  let idx = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i);
    out[idx] = cp;
    idx += 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return out;
}

export function countCodePoints(text) {
  const s = text == null ? '' : safeString(text, '');
  let count = 0;
  for (let i = 0; i < s.length; i += 1) {
    const unit = s.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function isCombiningMark(cp) {
  return (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x0483 && cp <= 0x0489)
    || (cp >= 0x0591 && cp <= 0x05bd)
    || (cp >= 0x0610 && cp <= 0x061a)
    || (cp >= 0x064b && cp <= 0x065f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0x3099 && cp <= 0x309a);
}

function isVariationSelector(cp) {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

function isCjkIdeograph(cp) {
  return (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xf900 && cp <= 0xfaff);
}

function isSimpleCjkSingleUnit(cp) {
  if (cp > 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
  if (isCjkIdeograph(cp)) return true;
  if (cp >= 0x3000 && cp <= 0x303f) return cp !== 0x3030;
  if (cp >= 0xff01 && cp <= 0xff60) return true;
  if (cp >= 0xffe0 && cp <= 0xffe5) return true;
  if (cp >= 0x3041 && cp <= 0x3096) return true;
  if (cp >= 0x30a1 && cp <= 0x30fa) return true;
  if (cp >= 0x30fd && cp <= 0x30fe) return true;
  return false;
}

function isRtlCodePoint(cp) {
  return (cp >= 0x0590 && cp <= 0x08ff)
    || (cp >= 0xfb1d && cp <= 0xfdff)
    || (cp >= 0xfe70 && cp <= 0xfeff)
    || cp === 0x200e
    || cp === 0x200f
    || (cp >= 0x202a && cp <= 0x202e)
    || (cp >= 0x2066 && cp <= 0x2069);
}

function classifyFastPathCodePoint(cp) {
  if (cp >= 0x20 && cp <= 0x7e) return null;
  if (cp < 0x20 || cp === 0x7f) return 'control-or-newline-char';
  if (cp > 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) return 'non-bmp-or-emoji-codepoint';
  if (isCombiningMark(cp)) return 'combining-mark';
  if (isVariationSelector(cp)) return 'variation-selector';
  if (cp === 0x200d) return 'zero-width-joiner';
  if (cp === 0x200b || cp === 0xfeff) return 'zero-width-space-or-bom';
  if (isRtlCodePoint(cp)) return 'rtl-codepoint';
  if (cp === 0x2000 || cp === 0x2001 || cp === 0x2002 || cp === 0x2003 || cp === 0x00a0 || cp === 0x202f || cp === 0x205f) {
    return 'special-space-folding';
  }
  if (isSimpleCjkSingleUnit(cp)) return null;
  return 'non-whitelist-codepoint';
}

function toFiniteNumber(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && value.trim() !== 'normal') {
    const n = Number.parseFloat(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

// Length of an array-like backing store, or 0 when it is missing or its
// length is not a non-negative safe integer (throwing length getters and
// revoked Proxies included). Bounds every count sanitization and every
// cross-pen read so hostile backing shapes collapse to a safe bound.
function safeArrayishLength(arr) {
  if (arr == null) return 0;
  try {
    const len = arr.length;
    return (typeof len === 'number' && Number.isSafeInteger(len) && len >= 0) ? len : 0;
  } catch {
    return 0;
  }
}

// Valid glyph count from a pen: a non-negative safe integer no larger than
// the backing codePoints length. Out-of-range, fractional, NaN, Infinity,
// negative, BigInt, string or otherwise non-number counts collapse to the
// backing length, so a hostile `count` can never drive its own diff loops
// out of bounds (reading undefined) or trigger an oversized Float32Array.
// Cross-pen reads are additionally bounded by each pen's backing lengths
// in diffPenPositionsInner.
function sanitizeGlyphCount(rawCount, backingLength) {
  const backing = (typeof backingLength === 'number' && Number.isSafeInteger(backingLength) && backingLength >= 0)
    ? backingLength
    : 0;
  if (typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount >= 0 && rawCount <= backing) {
    return rawCount;
  }
  return backing;
}

function normalizeTextAlign(align) {
  const a = safeToLowerString(align == null ? 'left' : align, '');
  if (a === 'center' || a === 'right' || a === 'left' || a === 'start' || a === 'end' || a === 'justify') return a;
  return 'left';
}

function alignOffsetFor(textAlign, boxWidth, lineWidth) {
  if (textAlign === 'center') return Math.fround(Math.fround(boxWidth - lineWidth) * 0.5);
  if (textAlign === 'right' || textAlign === 'end') return Math.fround(boxWidth - lineWidth);
  return 0;
}

function isBreakBetween(prevCp, nextCp) {
  if (prevCp === 0x20) return true;
  if (isCjkIdeograph(prevCp) || isCjkIdeograph(nextCp)) return true;
  if (prevCp >= 0x3000 && prevCp <= 0x303f) return true;
  return false;
}

// Positional kern lookup factory. Avoids allocating the intermediate
// { kerningResolver, kerningTable, fontKeyId } options object that
// createKerningLookup would otherwise need on every penRun call.
function safeField(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isTypedBufferView(v) {
  return ArrayBuffer.isView(v) && !(v instanceof DataView);
}

function makeKernLookupPositional(kerningResolver, kerningTableRaw, specAdvancesRef, fontKeyId) {
  const hasExplicitKern = kerningTableRaw != null || typeof kerningResolver === 'function';
  if (hasExplicitKern) {
    return createKerningLookup({
      kerningResolver,
      kerningTable: kerningTableRaw,
      fontKeyId,
    });
  }
  // Fallback only when the ref was supplied as spec.advancesRef itself
  // (legacy makeKernLookup semantics): the cache/advanceTable/glyphAdvances
  // aliases resolve advances but never enabled the getKerning fallback.
  // Guard the accessor reads too: a hostile hasKerning/getKerning getter
  // must degrade to "no kern fallback", never escape penRun.
  let kernFallbackOk = false;
  try {
    kernFallbackOk = specAdvancesRef != null && typeof specAdvancesRef === 'object'
      && Boolean(specAdvancesRef.hasKerning)
      && typeof specAdvancesRef.getKerning === 'function';
  } catch {
    kernFallbackOk = false;
  }
  if (kernFallbackOk) {
    return (left, right, fk) => {
      try {
        return specAdvancesRef.getKerning(fk !== undefined ? fk : fontKeyId, left, right);
      } catch {
        return 0;
      }
    };
  }
  return null;
}

function resolvePenOutPositional(out, count) {
  let ocp;
  let ox;
  let ow;
  try {
    ocp = out ? out.codePoints : undefined;
    ox = out ? out.x : undefined;
    ow = out ? out.widths : undefined;
  } catch {
    ocp = undefined;
    ox = undefined;
    ow = undefined;
  }
  // Detached-buffer views whose buffer was detached after construction
  // report a zero length in current engines (only a view created over an
  // already-detached buffer keeps its nominal length), so the length
  // check below rejects detached views in practice. A guarded probe
  // round-trip also rejects any view that does not retain writes.
  let usable = isTypedBufferView(ocp) && isTypedBufferView(ox) && isTypedBufferView(ow)
    && ocp.length >= count && ox.length >= count && ow.length >= count;
  if (usable && count > 0) {
    try {
      const ocpLenBefore = ocp.length;
      const oxLenBefore = ox.length;
      const owLenBefore = ow.length;
      const ocp0 = ocp[0];
      const ox0 = ox[0];
      const ow0 = ow[0];
      ocp[0] = ocp0;
      ox[0] = ox0;
      ow[0] = ow0;
      usable = ocp.length === ocpLenBefore && ox.length === oxLenBefore && ow.length === owLenBefore;
    } catch {
      usable = false;
    }
  }
  if (usable) {
    return [
      ocp.subarray(0, count),
      ox.subarray(0, count),
      ow.subarray(0, count),
      true,
    ];
  }
  return [
    new Uint32Array(count),
    new Float32Array(count),
    new Float32Array(count),
    false,
  ];
}

function cacheGenerationTag(ref) {
  try {
    if (ref != null && typeof ref === 'object' && typeof ref.generationTag === 'function') {
      return ref.generationTag();
    }
  } catch {
    return null;
  }
  return null;
}

function sameGenerationScalars(epochA, metricsRevA, readableA, epochB, metricsRevB, readableB) {
  if (!readableA || !readableB) return true;
  if (epochA === undefined && metricsRevA === undefined) return true;
  if (epochB === undefined && metricsRevB === undefined) return true;
  return epochA === epochB && metricsRevA === metricsRevB;
}

// Zero-allocation hot path. Every intermediate lives either in the
// caller-visible output buffers (codePoints / widths / x / stepOrigins)
// or in plain locals; nothing is shared across calls, so a resolver or
// getter that reenters penRun cannot corrupt an in-flight run.
// Callback order is identical to the legacy three-loop version:
//   1. base advance per glyph (left to right)
//   2. kernPrev per adjacent pair (left to right)
//   3. kernNext per adjacent pair (left to right)
// Storage mapping during the run (all values are Math.fround-quantized
// exactly as before):
//   widths[]       glyphAdv until the per-line fill overwrites it
//   stepOrigins[]  kernPrev scratch until the per-line fill overwrites it
//   xs[]           kernNext scratch until the per-line fill overwrites it
// Each per-line fill reads a scratch slot immediately before writing the
// same index with its final value, so no extra buffer is ever needed.
function penRunCore(
  text,
  fontKeyId,
  advancesRef,
  advanceResolverArg,
  kerningResolver,
  kerningTableRaw,
  kernFallbackRef,
  letterSpacingToAdd,
  letterSpacingRaw,
  whiteSpace,
  textAlign,
  lineHeight,
  baselineY,
  ascent,
  boxX,
  fixedWidthNum,
  hasExplicitFixedWidth,
  availWidth,
  intrinsicWidthIsolation,
  direction,
  dirRtl,
  fixedLineCount,
  hasFirstLine,
  hasFirstLineRule,
  hasEmptySelector,
  hasHasSelector,
  fontGenerationMismatch,
  metricsRevMismatch,
  fontProfileMismatch,
  prebakedFontUnverified,
  prebakedVerified,
  metricsRev,
  epoch,
  out,
) {
  // Decode code points directly into the output buffer (no temporary copy).
  let n = 0;
  for (let i = 0; i < text.length; ) {
    n += 1;
    i += text.codePointAt(i) > 0xffff ? 2 : 1;
  }
  const outArr = resolvePenOutPositional(out, n);
  const codePoints = outArr[0];
  const xs = outArr[1];
  const widths = outArr[2];
  {
    let idx = 0;
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i);
      codePoints[idx] = cp;
      idx += 1;
      i += cp > 0xffff ? 2 : 1;
    }
  }

  const stepOrigins = new Float32Array(n);

  // AdvanceCache reuses one tag object while the generation is stable
  // (zero allocation), so copy its scalars out now: holding the object
  // across the run would let a resolver callback rewrite the
  // before-image to the after-values and hide a mid-run bump.
  const genTagObjBefore = cacheGenerationTag(advancesRef);
  let genEpochBefore;
  let genMetricsRevBefore;
  let genReadableBefore = false;
  if (genTagObjBefore) {
    try {
      genEpochBefore = genTagObjBefore.epoch;
      genMetricsRevBefore = genTagObjBefore.metricsRev;
      genReadableBefore = true;
    } catch {
      genReadableBefore = false;
    }
  }
  const kernLookup = makeKernLookupPositional(kerningResolver, kerningTableRaw, kernFallbackRef, fontKeyId);

  const ls = Math.fround(letterSpacingToAdd);
  let missingAdvance = false;
  for (let i = 0; i < n; i += 1) {
    const cp = codePoints[i];
    let base;
    try {
      if (advancesRef != null && typeof advancesRef !== 'function' && typeof advancesRef.resolveBaseAdvance === 'function') {
        base = numericOrUndefined(advancesRef.resolveBaseAdvance(fontKeyId, cp));
      } else if (advancesRef != null) {
        base = readGlyphAdvanceFromSource(advancesRef, fontKeyId, cp, -1, advanceResolverArg);
      } else {
        base = undefined;
      }
    } catch {
      base = undefined;
    }
    if (typeof base === 'number' && Number.isFinite(base)) {
      widths[i] = Math.fround(Math.fround(base) + ls);
    } else {
      widths[i] = Math.fround(0 + ls);
      missingAdvance = true;
    }
  }
  if (kernLookup) {
    // Two passes, exactly as legacy: kernPrev pass then kernNext pass.
    // A stateful resolver therefore sees the identical call sequence
    // (and AdvanceCache records the identical hit/miss pattern).
    for (let i = 1; i < n; i += 1) {
      const k = kernLookup(codePoints[i - 1], codePoints[i], fontKeyId);
      stepOrigins[i] = Number.isFinite(k) ? Math.fround(k) : 0;
    }
    for (let i = 0; i + 1 < n; i += 1) {
      const k = kernLookup(codePoints[i], codePoints[i + 1], fontKeyId);
      xs[i] = Number.isFinite(k) ? Math.fround(k) : 0;
    }
    if (n > 0) xs[n - 1] = 0;
  } else {
    stepOrigins.fill(0);
    xs.fill(0);
  }

  let naturalPen = 0;
  for (let i = 0; i < n; i += 1) {
    naturalPen = Math.fround(naturalPen + widths[i] + (i > 0 ? stepOrigins[i] : 0));
  }
  const naturalWidth = Math.max(0, naturalPen);

  let fastPathFailReason = null;
  if (dirRtl) {
    fastPathFailReason = 'direction-rtl';
  } else {
    const wsAllowed = whiteSpace === 'normal' || whiteSpace === 'nowrap' || whiteSpace === 'pre';
    if (!wsAllowed) {
      fastPathFailReason = whiteSpace === 'pre-wrap' ? 'pre-wrap-complex-wrap' : 'unsupported-white-space';
    } else {
      for (let i = 0; i < n; i += 1) {
        const cp = codePoints[i];
        const charFail = classifyFastPathCodePoint(cp);
        if (charFail) {
          fastPathFailReason = charFail;
          break;
        }
        if (cp === 0x20 && whiteSpace !== 'pre') {
          if (i > 0 && codePoints[i - 1] === 0x20) {
            fastPathFailReason = 'consecutive-space-collapse';
            break;
          }
          if (i === 0 || i === n - 1) {
            fastPathFailReason = 'edge-space-collapse';
            break;
          }
        }
      }
    }
  }
  if (fastPathFailReason === null && missingAdvance) {
    fastPathFailReason = 'advance-missing';
  }

  const canWrapWs = whiteSpace !== 'nowrap' && whiteSpace !== 'pre';
  const wrapLimit = availWidth !== undefined
    ? availWidth
    : (fixedWidthNum !== undefined ? fixedWidthNum : undefined);
  const shouldWrap = canWrapWs && n > 0 && wrapLimit !== undefined && Number.isFinite(wrapLimit) && naturalWidth > wrapLimit;

  // Line breaking in two passes over pure arithmetic (no per-line
  // [start, end] arrays): pass 1 computes lineCount/totalWidth/maxWidth,
  // pass 2 repeats the identical walk to lay out glyphs. The break walk
  // is a pure function of codePoints/widths/stepOrigins, which the
  // resolver callbacks can no longer mutate at this point.
  const lineCount = shouldWrap ? countWrapLines(codePoints, widths, stepOrigins, n, wrapLimit) : (n === 0 ? 0 : 1);
  const lineBaselines = new Float32Array(lineCount);
  const baselineYInput = toFiniteNumber(baselineY, NaN);
  const ascentInput = toFiniteNumber(ascent, NaN);
  let firstBaseline;
  if (Number.isFinite(baselineYInput)) firstBaseline = Math.fround(baselineYInput);
  else if (Number.isFinite(ascentInput)) firstBaseline = Math.fround(ascentInput);
  else firstBaseline = Math.fround(lineHeight * 0.8);

  const boxLeftF32 = Math.fround(toFiniteNumber(boxX, 0));
  const alignBoxWidth = fixedWidthNum !== undefined
    ? fixedWidthNum
    : (availWidth !== undefined ? availWidth : naturalWidth);

  let maxLineWidth = 0;
  let firstLineWidth = 0;
  let firstLineOriginX = boxLeftF32;
  const lineWidths = new Float32Array(lineCount);
  if (n > 0) {
    let by = firstBaseline;
    let lineStart = 0;
    let li = 0;
    const totalLines = lineCount;
    while (li < totalLines) {
      lineBaselines[li] = by;
      by = Math.fround(by + lineHeight);

      let lineEnd;
      if (shouldWrap) {
        lineEnd = wrapLineEnd(codePoints, widths, stepOrigins, n, wrapLimit, lineStart);
      } else {
        lineEnd = n;
      }
      const s = lineStart;
      const e = lineEnd;

      let prefixAdvWidth = 0;
      for (let i = s; i < e; i += 1) {
        const kFromPrev = i > s ? stepOrigins[i] : 0;
        const kToNext = i + 1 < e ? xs[i] : 0;
        const glyphAdv = widths[i];
        stepOrigins[i] = Math.fround(glyphAdv + kToNext);
        widths[i] = Math.fround(glyphAdv + kFromPrev);
        prefixAdvWidth = Math.fround(prefixAdvWidth + widths[i]);
      }
      const lineW = Math.max(0, prefixAdvWidth);
      lineWidths[li] = lineW;
      if (li === 0) firstLineWidth = lineW;
      if (lineW > maxLineWidth) maxLineWidth = lineW;

      const offset = alignOffsetFor(textAlign, alignBoxWidth, lineW);
      const originX = Math.fround(boxLeftF32 + offset);
      if (li === 0) firstLineOriginX = originX;
      let penPos = 0;
      for (let i = s; i < e; i += 1) {
        xs[i] = Math.fround(originX + penPos);
        penPos = Math.fround(penPos + stepOrigins[i]);
      }
      lineStart = e;
      li += 1;
    }
  }
  const totalHeight = Math.fround(lineCount * lineHeight);

  let needsLayout = false;
  let layoutReason = null;
  if (intrinsicWidthIsolation === false) {
    needsLayout = true;
    layoutReason = 'intrinsic-width-not-isolated';
  } else if (hasFirstLine || hasFirstLineRule || hasEmptySelector || hasHasSelector) {
    needsLayout = true;
    layoutReason = 'pseudo-state-dependency';
  } else if (fontGenerationMismatch || metricsRevMismatch || fontProfileMismatch || prebakedFontUnverified || prebakedVerified === false) {
    needsLayout = true;
    layoutReason = fontGenerationMismatch
      ? 'font-generation-mismatch'
      : (metricsRevMismatch
        ? 'metrics-rev-mismatch'
        : (fontProfileMismatch
          ? 'font-profile-mismatch'
          : (prebakedFontUnverified ? 'font-profile-unverified' : 'font-not-verified')));
  } else if (dirRtl) {
    needsLayout = true;
    layoutReason = 'direction-rtl';
  } else if (lineCount > 1 && !(Number.isFinite(fixedLineCount) && fixedLineCount === lineCount)) {
    needsLayout = true;
    layoutReason = 'text-wraps-lines';
  } else if (availWidth !== undefined && naturalWidth > availWidth && intrinsicWidthIsolation !== true && !hasExplicitFixedWidth) {
    needsLayout = true;
    layoutReason = 'natural-width-exceeds-avail-width';
  }

  const fastPath = fastPathFailReason === null;
  // Generation alignment: if the advances source is generation-bound
  // (AdvanceCache with a controller), a callback that bumped the generation
  // mid-run must not leave tier-1 geometry assembled from mixed generations.
  let generationAligned = true;
  {
    const genTagObjAfter = cacheGenerationTag(advancesRef);
    let genEpochAfter;
    let genMetricsRevAfter;
    let genReadableAfter = false;
    if (genTagObjAfter) {
      try {
        genEpochAfter = genTagObjAfter.epoch;
        genMetricsRevAfter = genTagObjAfter.metricsRev;
        genReadableAfter = true;
      } catch {
        genReadableAfter = false;
      }
    }
    generationAligned = sameGenerationScalars(genEpochBefore, genMetricsRevBefore, genReadableBefore, genEpochAfter, genMetricsRevAfter, genReadableAfter);
  }

  const tier = fastPath && !needsLayout && generationAligned ? 1 : 2;
  let reason = 'ok';
  if (!generationAligned) reason = 'font-generation-mismatch';
  else if (!fastPath) reason = fastPathFailReason || 'fast-path-rejected';
  else if (needsLayout) reason = layoutReason || 'needs-layout';
  const alignedNeedsLayout = needsLayout || !generationAligned;
  const alignedLayoutReason = generationAligned ? layoutReason : 'font-generation-mismatch';

  const advances = widths;

  return {
    fastPath,
    needsLayout: alignedNeedsLayout,
    tier,
    reason,
    layoutReason: alignedLayoutReason,
    codePoints,
    x: xs,
    widths,
    advances,
    stepOrigins,
    count: n,
    glyphCount: n,
    naturalWidth,
    maxLineWidth: Math.fround(maxLineWidth),
    width: lineCount === 0 ? 0 : (lineCount === 1 ? firstLineWidth : Math.fround(maxLineWidth)),
    lineCount,
    lineWidths,
    firstLineWidth: Math.fround(firstLineWidth),
    totalHeight: Math.fround(totalHeight),
    lineHeight: Math.fround(lineHeight),
    baseline: Math.fround(firstBaseline),
    lineBaselines,
    originX: firstLineOriginX,
    letterSpacing: Math.fround(letterSpacingRaw),
    textAlign,
    whiteSpace,
    text,
    fontKeyId,
    metricsRev,
    epoch,
    fontGeneration: epoch,
  };
}

function wrapLineEnd(codePoints, widths, kernPrevArr, n, wrapLimit, lineStart) {
  let curW = 0;
  let lastBreak = -1;
  for (let j = lineStart; j < n; j += 1) {
    if (j > lineStart && isBreakBetween(codePoints[j - 1], codePoints[j])) {
      lastBreak = j;
    }
    const advJ = j === lineStart ? widths[j] : Math.fround(widths[j] + kernPrevArr[j]);
    const candidateW = Math.fround(curW + advJ);
    if (candidateW > wrapLimit && j > lineStart) {
      return lastBreak > lineStart ? lastBreak : j;
    }
    curW = candidateW;
  }
  return n;
}

function countWrapLines(codePoints, widths, kernPrevArr, n, wrapLimit) {
  let lines = 0;
  let lineStart = 0;
  while (lineStart < n) {
    lines += 1;
    lineStart = wrapLineEnd(codePoints, widths, kernPrevArr, n, wrapLimit, lineStart);
  }
  return lines;
}

export function penRun(spec = {}) {
  if (!safeIsObject(spec)) spec = {};
  const textRaw = safeField(spec, 'text');
  const text = textRaw == null ? '' : safeString(textRaw, '');
  const fontKeyIdRaw = safeField(spec, 'fontKeyId');
  const fontKeyAlias = safeField(spec, 'fontKey');
  const fontKeyId = fontKeyIdRaw !== undefined ? fontKeyIdRaw : (fontKeyAlias !== undefined ? fontKeyAlias : 0);
  const letterSpacing = toFiniteNumber(safeField(spec, 'letterSpacing'), 0);
  const includeLetterSpacingInRef = safeField(spec, 'advancesIncludeLetterSpacing') === true || safeField(spec, 'letterSpacingIncluded') === true;
  const letterSpacingToAdd = includeLetterSpacingInRef ? 0 : letterSpacing;
  const whiteSpaceRaw = safeField(spec, 'whiteSpace');
  const whiteSpace = safeToLowerString(whiteSpaceRaw == null ? DEFAULT_WHITE_SPACE : whiteSpaceRaw, '');
  const textAlign = normalizeTextAlign(safeField(spec, 'textAlign'));
  const lineHeight = toFiniteNumber(safeField(spec, 'lineHeight'), 0);
  const intrinsicWidthIsolation = safeField(spec, 'intrinsicWidthIsolation');
  const fixedWidth = safeField(spec, 'fixedWidth');

  const fixedWidthNum = typeof fixedWidth === 'number' && Number.isFinite(fixedWidth)
    ? Math.fround(fixedWidth)
    : undefined;
  const hasExplicitFixedWidth = fixedWidth === true || fixedWidthNum !== undefined;
  const availWidthField = safeField(spec, 'availWidth');
  const availWidthRaw = availWidthField !== undefined && availWidthField !== null
    ? toFiniteNumber(availWidthField, NaN)
    : undefined;
  const availWidth = Number.isFinite(availWidthRaw) ? Math.fround(availWidthRaw) : undefined;

  const advancesRef = safeField(spec, 'advancesRef') ?? safeField(spec, 'advanceProvider') ?? safeField(spec, 'cache') ?? safeField(spec, 'advanceTable') ?? safeField(spec, 'glyphAdvances') ?? null;
  const advanceResolverArg = safeField(spec, 'advanceResolverArg') ?? safeField(spec, 'advanceProviderArg') ?? safeField(spec, 'resolverArg');

  const kerningResolver = safeField(spec, 'kerningResolver');
  const kerningTableRaw = safeField(spec, 'kerningTable') ?? safeField(spec, 'kerning') ?? safeField(spec, 'compactKerning') ?? safeField(spec, 'kernTable') ?? null;

  const directionRaw = safeField(spec, 'direction');
  const dirRtl = safeToLowerString(directionRaw || '', '') === 'rtl';
  const xField = safeField(spec, 'x');
  const boxXField = safeField(spec, 'boxX');
  const boxX = xField !== undefined ? xField : (boxXField !== undefined ? boxXField : safeField(spec, 'left'));

  const out = safeField(spec, 'out') || safeField(spec, 'penOut') || safeField(spec, 'buffer') || null;

  const fixedLineCountField = safeField(spec, 'fixedLineCount');
  const fixedLineCountNum = toFiniteNumber(fixedLineCountField !== undefined ? fixedLineCountField : safeField(spec, 'lineClamp'), NaN);
  const epochField = safeField(spec, 'epoch');

  return penRunCore(
    text,
    fontKeyId,
    advancesRef,
    advanceResolverArg,
    kerningResolver,
    kerningTableRaw,
    safeField(spec, 'advancesRef') ?? null,
    letterSpacingToAdd,
    letterSpacing,
    whiteSpace,
    textAlign,
    lineHeight,
    safeField(spec, 'baselineY'),
    safeField(spec, 'ascent'),
    boxX,
    fixedWidthNum,
    hasExplicitFixedWidth,
    availWidth,
    intrinsicWidthIsolation,
    directionRaw,
    dirRtl,
    fixedLineCountNum,
    safeField(spec, 'hasFirstLine'),
    safeField(spec, 'hasFirstLineRule'),
    safeField(spec, 'hasEmptySelector'),
    safeField(spec, 'hasHasSelector'),
    safeField(spec, 'fontGenerationMismatch'),
    safeField(spec, 'metricsRevMismatch'),
    safeField(spec, 'fontProfileMismatch'),
    safeField(spec, 'prebakedFontUnverified'),
    safeField(spec, 'prebakedVerified'),
    safeField(spec, 'metricsRev'),
    epochField !== undefined ? epochField : safeField(spec, 'fontGeneration'),
    out,
  );
}

export const computePenRun = penRun;
export const planPenRun = penRun;

function canPositionsOnly(sameCodePoints, sameWidths, ignoreCodePoints, ignoreWidths) {
  const cpOk = ignoreCodePoints || sameCodePoints;
  const wOk = ignoreWidths || sameWidths;
  return cpOk && wOk;
}

function unwrapPen(penOrResult) {
  if (penOrResult && penOrResult.pen && penOrResult.pen.codePoints) return penOrResult.pen;
  return penOrResult;
}

function typedRangesOverlap(a, b) {
  if (!a || !b || !a.buffer || a.buffer !== b.buffer) return false;
  const aEnd = a.byteOffset + a.byteLength;
  const bEnd = b.byteOffset + b.byteLength;
  return a.byteOffset < bEnd && b.byteOffset < aEnd;
}

function penSharesOutBuffers(penObj, outObj) {
  if (!penObj || !outObj) return false;
  // Compare every previous-pen field against every out field: cross-field
  // sharing (e.g. previousPen.x over out.widths) corrupts the diff just as
  // same-field sharing does, because penRunCore overwrites all three out
  // buffers through shared scratch roles during the run.
  const prevFields = [penObj.codePoints, penObj.x, penObj.widths];
  const outFields = [outObj.codePoints, outObj.x, outObj.widths];
  for (let p = 0; p < prevFields.length; p += 1) {
    for (let o = 0; o < outFields.length; o += 1) {
      if (typedRangesOverlap(prevFields[p], outFields[o])) return true;
    }
  }
  return false;
}

function penSharesOutBuffersSafe(penObj, outObj) {
  try {
    return penSharesOutBuffers(penObj, outObj);
  } catch {
    // A hostile previous-pen getter must not abort measurement: treat the
    // buffers as shared so the snapshot fallback below runs (and itself
    // degrades to the live pen if snapshotting throws).
    return true;
  }
}

function trySnapshotPen(pen) {
  try {
    return snapshotPen(pen);
  } catch {
    return null;
  }
}

function snapshotPen(pen) {
  return {
    ...pen,
    codePoints: pen.codePoints ? Uint32Array.from(pen.codePoints) : pen.codePoints,
    x: pen.x ? Float32Array.from(pen.x) : pen.x,
    widths: pen.widths ? Float32Array.from(pen.widths) : pen.widths,
    advances: pen.widths ? Float32Array.from(pen.widths) : pen.advances,
  };
}

function generationTag(pen) {
  const e = safeField(pen, 'epoch');
  return e !== undefined ? e : safeField(pen, 'fontGeneration');
}

function generationFieldsUnreadable(pen) {
  // Distinguish "field absent" from "getter threw": safeField collapses
  // both to undefined. A throwing epoch/fontGeneration/metricsRev getter
  // means the generation comparison cannot be proven, so treat the pair
  // as generation-changed (never patchable) rather than same-generation.
  try {
    void pen.epoch;
    void pen.fontGeneration;
    void pen.metricsRev;
    void pen.fontProfileHash;
    return false;
  } catch {
    return true;
  }
}

function isGenerationChanged(prev, next) {
  if (generationFieldsUnreadable(prev) || generationFieldsUnreadable(next)) return true;
  const ePrev = generationTag(prev);
  const eNext = generationTag(next);
  if (ePrev !== undefined && eNext !== undefined && ePrev !== eNext) return true;
  const mPrev = safeField(prev, 'metricsRev');
  const mNext = safeField(next, 'metricsRev');
  if (mPrev !== undefined && mNext !== undefined && mPrev !== mNext) return true;
  const hPrev = safeField(prev, 'fontProfileHash');
  const hNext = safeField(next, 'fontProfileHash');
  if (hPrev != null && hNext != null && hPrev !== hNext) return true;
  return false;
}

function missingPenResult() {
  return {
    sameTopology: false,
    topologyChanged: true,
    canPatch: false,
    changed: true,
    translationOnly: false,
    reason: 'missing-pen',
    dx: 0,
    start: 0,
    end: 0,
    glyphStart: 0,
    glyphEnd: 0,
    glyphCount: 0,
    ranges: [],
    byteRanges: [],
    xDelta: null,
  };
}

export function diffPenPositions(prevPenOrResult, nextPenOrResult, optionsIn = {}) {
  try {
    return diffPenPositionsInner(prevPenOrResult, nextPenOrResult, optionsIn);
  } catch {
    return missingPenResult();
  }
}

function diffPenPositionsInner(prevPenOrResult, nextPenOrResult, optionsIn = {}) {
  const options = optionsIn && typeof optionsIn === 'object' ? optionsIn : {};
  const prev = unwrapPen(prevPenOrResult);
  const next = unwrapPen(nextPenOrResult);
  if (prev && next && isGenerationChanged(prev, next)) {
    const prevCnt = safeField(prev, 'count');
    const prevCp = safeField(prev, 'codePoints');
    const c = sanitizeGlyphCount(prevCnt, safeArrayishLength(prevCp));
    return {
      sameTopology: false,
      topologyChanged: true,
      canPatch: false,
      changed: true,
      xChanged: true,
      translationOnly: false,
      reason: 'generation-changed',
      dx: 0,
      uniformDx: 0,
      start: 0,
      end: c,
      glyphStart: 0,
      glyphEnd: c,
      glyphCount: c,
      ranges: [],
      byteRanges: [],
      xDelta: null,
    };
  }
  const prevCp0 = safeField(prev, 'codePoints');
  const nextCp0 = safeField(next, 'codePoints');
  const prevX0 = safeField(prev, 'x');
  const nextX0 = safeField(next, 'x');
  const prevW0 = safeField(prev, 'widths');
  const nextW0 = safeField(next, 'widths');
  if (!prev || !next || !prevCp0 || !nextCp0 || !prevX0 || !nextX0) {
    return missingPenResult();
  }

  const prevCpLen = safeArrayishLength(prevCp0);
  const nextCpLen = safeArrayishLength(nextCp0);
  const prevXLen = safeArrayishLength(prevX0);
  const nextXLen = safeArrayishLength(nextX0);
  const prevCountRaw = safeField(prev, 'count');
  const nextCountRaw = safeField(next, 'count');
  const prevCount = sanitizeGlyphCount(prevCountRaw, Math.min(prevCpLen, prevXLen));
  const nextCount = sanitizeGlyphCount(nextCountRaw, Math.min(nextCpLen, nextXLen));
  const ignoreCodePoints = safeField(options, 'ignoreCodePoints') === true;
  const ignoreWidths = safeField(options, 'ignoreWidths') === true;
  const toleranceRaw = toFiniteNumber(safeField(options, 'tolerance'), 0);
  const tolerance = toleranceRaw > 0 ? toleranceRaw : 0;

  const sameGlyphCount = prevCount === nextCount;
  let sameCodePoints = sameGlyphCount;
  let sameWidths = sameGlyphCount && Boolean(prevW0 && nextW0);
  if (sameGlyphCount) {
    for (let i = 0; i < nextCount; i += 1) {
      if (prevCp0[i] !== nextCp0[i]) sameCodePoints = false;
      if (prevW0 && nextW0 && prevW0[i] !== nextW0[i]) sameWidths = false;
    }
  }

  const sameTopology = sameGlyphCount;
  const positionsOnly = canPositionsOnly(sameCodePoints, sameWidths, ignoreCodePoints, ignoreWidths);
  const pBase = safeField(prev, 'baseline');
  const nBase = safeField(next, 'baseline');
  const baselineSame = pBase === undefined || nBase === undefined || pBase === nBase;
  const nonL1 = (safeField(prev, 'needsLayout') === true || safeField(next, 'needsLayout') === true || safeField(prev, 'fastPath') === false || safeField(next, 'fastPath') === false) && safeField(options, 'allowNonL1') !== true;
  const canPatch = sameTopology && !nonL1;
  const xDelta = new Float32Array(nextCount);
  // prevCount is sized by the previous pen's own backing arrays, so a
  // previous pen shorter than the next pen leaves positions beyond
  // prevCount without a counterpart: their delta stays 0 (which can
  // never read past the previous backing) and the range computation still
  // classifies the pair topology-changed via sameGlyphCount.
  for (let i = 0; i < nextCount; i += 1) {
    if (i < prevCount) {
      xDelta[i] = Math.fround(nextX0[i] - prevX0[i]);
    }
  }

  const ranges = [];
  let openStart = -1;
  for (let i = 0; i < nextCount; i += 1) {
    const changedI = Math.abs(xDelta[i]) > tolerance;
    if (changedI && openStart === -1) openStart = i;
    if (!changedI && openStart !== -1) {
      ranges.push([openStart, i]);
      openStart = -1;
    }
  }
  if (openStart !== -1) ranges.push([openStart, nextCount]);

  let firstDx = 0;
  let uniformDx = true;
  for (let i = 0; i < nextCount; i += 1) {
    if (Math.abs(xDelta[i]) > tolerance) {
      firstDx = xDelta[i];
      break;
    }
  }
  for (let i = 0; i < nextCount; i += 1) {
    if (xDelta[i] !== firstDx) {
      uniformDx = false;
      break;
    }
  }

  const hasChangedX = ranges.length > 0;
  const glyphStart = hasChangedX ? ranges[0][0] : nextCount;
  const glyphEnd = hasChangedX ? ranges[ranges.length - 1][1] : nextCount;
  const translationOnly = canPatch && positionsOnly && hasChangedX && uniformDx && baselineSame;

  const fpgRaw = safeField(options, 'floatsPerGlyph');
  const fpgRaw2 = fpgRaw !== undefined ? fpgRaw : safeField(options, 'strideFloats');
  const floatsPerGlyph = toFiniteNumber(fpgRaw2, 0);
  const boRaw = safeField(options, 'byteOffset');
  const boRaw2 = boRaw !== undefined ? boRaw : safeField(options, 'baseByteOffset');
  const byteOffsetBase = toFiniteNumber(boRaw2, 0);
  const bsRaw = safeField(options, 'byteStride');
  const byteStride = toFiniteNumber(bsRaw !== undefined ? bsRaw : (floatsPerGlyph > 0 ? floatsPerGlyph * 4 : 0), 0);
  const byteRanges = [];
  if (byteStride > 0) {
    for (const [s, e] of ranges) {
      byteRanges.push({ start: byteOffsetBase + s * byteStride, end: byteOffsetBase + (e - 1) * byteStride + 4 });
    }
  }

  let reason = 'ok';
  if (!sameTopology) reason = 'topology-changed';
  else if (nonL1) reason = 'non-l1-pen';
  else if (!hasChangedX) reason = positionsOnly ? 'position-unchanged' : 'glyph-fields-unchanged-only';
  else if (!baselineSame) reason = 'baseline-changed';
  else if (translationOnly) reason = 'translation-only';
  else if (positionsOnly) reason = 'partial-x-update';
  else reason = 'glyph-and-x-update';

  return {
    sameTopology,
    topologyChanged: !sameTopology,
    sameGlyphCount,
    sameCodePoints,
    sameWidths,
    positionsOnly,
    canPatch,
    changed: hasChangedX || !baselineSame || !positionsOnly,
    xChanged: hasChangedX,
    translationOnly,
    reason,
    dx: translationOnly ? firstDx : 0,
    uniformDx: firstDx,
    start: glyphStart,
    end: glyphEnd,
    glyphStart,
    glyphEnd,
    glyphCount: hasChangedX ? glyphEnd - glyphStart : 0,
    ranges,
    byteRanges,
    xDelta,
  };
}

export const computePenDelta = diffPenPositions;
export const diffGlyphPositions = diffPenPositions;

function isStaticAdvanceTable(ref) {
  if (ref == null || typeof ref === 'function') return false;
  if (typeof ref.getCharAdvance === 'function' || typeof ref.resolveBaseAdvance === 'function') {
    const hasRuntimeResolver = Boolean(ref._advanceResolver) || ref.isRuntimeCharCache === true;
    const hasStaticTable = Boolean(ref._advanceTable);
    if (hasStaticTable) return true;
    if (hasRuntimeResolver) return false;
    return ref.usesStaticPrebaked !== undefined ? Boolean(ref.usesStaticPrebaked) : false;
  }
  return true;
}

function pickDefined(obj, keys) {
  for (let i = 0; i < keys.length; i += 1) {
    const v = safeField(obj, keys[i]);
    if (v !== undefined) return v;
  }
  return undefined;
}

function pickNullish(obj, keys) {
  // previousPen/out aliases keep the published `??` chain semantics: an
  // explicit null means "inherit the next level", unlike pickDefined
  // where null is a defined (e.g. epoch) value.
  for (let i = 0; i < keys.length; i += 1) {
    const v = safeField(obj, keys[i]);
    if (v != null) return v;
  }
  return undefined;
}

function epochOfSource(source) {
  if (source == null || typeof source !== 'object') return undefined;
  const v = pickDefined(source, ['boundEpoch', 'prebakedEpoch', 'fontGeneration', 'epoch']);
  if (v !== undefined) return v;
  const g = safeField(source, 'generation');
  return typeof g === 'number' ? g : undefined;
}

export function measureSlotText(slotSpec, text, deps = {}) {
  const slot = safeIsObject(slotSpec) ? slotSpec : {};
  const d = safeIsObject(deps) ? deps : {};
  const controller = safeField(d, 'generation') ?? safeField(d, 'controller') ?? safeField(d, 'generationController') ?? null;
  const hasCtrl = Boolean(controller && typeof controller === 'object');
  const ctrlEpoch = hasCtrl ? safeField(controller, 'epoch') : undefined;
  const depsEpoch = safeField(d, 'epoch');
  const epochNow = ctrlEpoch !== undefined ? ctrlEpoch : (depsEpoch !== undefined ? depsEpoch : undefined);
  const ctrlMetricsRev = hasCtrl ? safeField(controller, 'metricsRev') : undefined;
  const depsMetricsRev = safeField(d, 'metricsRev');
  const metricsRevNow = ctrlMetricsRev !== undefined
    ? ctrlMetricsRev
    : (depsMetricsRev !== undefined ? depsMetricsRev : undefined);
  const profileHashNow = hasCtrl
    ? safeField(controller, 'fontProfileHash')
    : (safeField(d, 'fontProfileHash') !== undefined ? safeField(d, 'fontProfileHash') : undefined);

  const providerKind = safeField(slot, 'providerKind') ?? safeField(slot, 'advanceProviderKind') ?? safeField(d, 'providerKind') ?? safeField(d, 'advanceProviderKind');
  const rawProvider = safeField(slot, 'advanceProvider') ?? safeField(d, 'advanceProvider') ?? null;
  const explicitAdvances = safeField(slot, 'advancesRef') ?? safeField(d, 'advancesRef') ?? safeField(slot, 'advanceTable') ?? safeField(d, 'advanceTable') ?? safeField(slot, 'cache') ?? safeField(d, 'cache') ?? null;
  const wholeTextProviderOnly = rawProvider != null && explicitAdvances == null && providerKind === 'text';

  const advancesRef = explicitAdvances
    ?? (providerKind === 'text' ? null : rawProvider);

  const refEpochBefore = epochOfSource(advancesRef);
  const slotEpoch = safeField(slot, 'fontGeneration') ?? safeField(slot, 'epoch') ?? safeField(slot, 'prebakedEpoch');
  const declaredEpoch = slotEpoch !== undefined ? slotEpoch : refEpochBefore;
  const fontGenerationMismatch = Boolean(
    epochNow !== undefined
    && (
      (slotEpoch !== undefined && slotEpoch !== epochNow)
      || (declaredEpoch !== undefined && declaredEpoch !== epochNow)
    ),
  );

  const slotMetricsRevField = safeField(slot, 'fontMetricsRev');
  const slotMetricsRev = slotMetricsRevField !== undefined ? slotMetricsRevField : safeField(slot, 'metricsRev');
  const metricsRevMismatch = slotMetricsRev !== undefined && metricsRevNow !== undefined && slotMetricsRev !== metricsRevNow;
  const slotProfileHashField = safeField(slot, 'fontProfileHash');
  const slotProfileHash = slotProfileHashField !== undefined ? slotProfileHashField : safeField(slot, 'profileHash');
  const fontProfileMismatch = slotProfileHash != null && profileHashNow != null && slotProfileHash !== profileHashNow;

  const usesStaticField = safeField(slot, 'usesStaticPrebaked');
  const staticPrebaked = usesStaticField !== undefined ? Boolean(usesStaticField) : isStaticAdvanceTable(advancesRef);
  const allowUnverified = (safeField(slot, 'allowUnverifiedAdvances') === true || safeField(d, 'allowUnverifiedAdvances') === true) && !staticPrebaked;
  const ctrlPrebakedVerified = hasCtrl ? safeField(controller, 'prebakedVerified') : undefined;
  const hasUnverifiedFlag = hasCtrl && ctrlPrebakedVerified !== undefined;
  const requireVerified = safeField(slot, 'requireVerifiedFont') !== false && safeField(d, 'requireVerifiedFont') !== false;
  const prebakedFontUnverified = Boolean(
    (hasUnverifiedFlag && ctrlPrebakedVerified === false && staticPrebaked && !allowUnverified && requireVerified)
    || (safeField(slot, 'prebakedVerified') === false)
    || ((safeField(d, 'requireVerifiedFont') === true || safeField(slot, 'requireVerifiedFont') === true) && (hasCtrl ? ctrlPrebakedVerified !== true : true)),
  );

  const slotFixedWidth = safeField(slot, 'fixedWidth');
  const fixedWidth = slotFixedWidth !== undefined ? slotFixedWidth : safeField(d, 'fixedWidth');
  const slotAvailWidth = safeField(slot, 'availWidth');
  const depsAvailWidth = safeField(d, 'availWidth');
  const slotWidthField = safeField(slot, 'width');
  const availWidthRaw = slotAvailWidth !== undefined
    ? slotAvailWidth
    : (depsAvailWidth !== undefined ? depsAvailWidth : (typeof fixedWidth === 'number' && Number.isFinite(fixedWidth) ? fixedWidth : (typeof slotWidthField === 'number' && Number.isFinite(slotWidthField) ? slotWidthField : undefined)));
  const availWidth = availWidthRaw !== undefined && availWidthRaw !== null
    ? toFiniteNumber(availWidthRaw, NaN)
    : undefined;
  const availWidthF = Number.isFinite(availWidth) ? Math.fround(availWidth) : undefined;
  const fixedWidthNum = typeof fixedWidth === 'number' && Number.isFinite(fixedWidth)
    ? Math.fround(fixedWidth)
    : undefined;
  const hasExplicitFixedWidth = fixedWidth === true || fixedWidthNum !== undefined;

  const slotLetterSpacing = safeField(slot, 'letterSpacing');
  const letterSpacingRaw = slotLetterSpacing !== undefined ? slotLetterSpacing : (safeField(d, 'letterSpacing') !== undefined ? safeField(d, 'letterSpacing') : 0);
  const letterSpacingNum = toFiniteNumber(letterSpacingRaw, 0);
  const letterSpacingToAdd = (safeField(slot, 'advancesIncludeLetterSpacing') === true || safeField(d, 'advancesIncludeLetterSpacing') === true)
    ? 0
    : letterSpacingNum;
  const slotWhiteSpace = safeField(slot, 'whiteSpace');
  const slotWhiteSpaceHyphen = safeField(slot, 'white-space');
  const whiteSpaceRaw = slotWhiteSpace !== undefined ? slotWhiteSpace : (slotWhiteSpaceHyphen !== undefined ? slotWhiteSpaceHyphen : (safeField(d, 'whiteSpace') !== undefined ? safeField(d, 'whiteSpace') : DEFAULT_WHITE_SPACE));
  const whiteSpace = safeToLowerString(whiteSpaceRaw, '');
  const slotTextAlign = safeField(slot, 'textAlign');
  const textAlign = normalizeTextAlign(slotTextAlign !== undefined ? slotTextAlign : (safeField(d, 'textAlign') !== undefined ? safeField(d, 'textAlign') : 'left'));
  const slotLineHeight = safeField(slot, 'lineHeight');
  const lineHeight = toFiniteNumber(slotLineHeight !== undefined ? slotLineHeight : safeField(d, 'lineHeight'), 0);
  const textStr = text == null ? '' : safeString(text, '');
  const slotFontKeyId = safeField(slot, 'fontKeyId');
  const slotFontKeyAlias = safeField(slot, 'fontKey');
  const depsFontKeyId = safeField(d, 'fontKeyId');
  const depsFontKeyAlias = safeField(d, 'fontKey');
  const fontKeyId = slotFontKeyId !== undefined ? slotFontKeyId
    : (slotFontKeyAlias !== undefined ? slotFontKeyAlias
      : (depsFontKeyId !== undefined ? depsFontKeyId
        : (depsFontKeyAlias !== undefined ? depsFontKeyAlias : 0)));
  const slotDirection = safeField(slot, 'direction');
  const dirRtl = safeToLowerString(slotDirection !== undefined ? slotDirection : (safeField(d, 'direction') || ''), '') === 'rtl';
  const epochVal = epochNow !== undefined ? epochNow : slotEpoch;

  const slotPreviousPen = pickNullish(slot, ['previousPen', 'prevPen']);
  const previousPenEarly = slotPreviousPen !== undefined
    ? slotPreviousPen
    : pickNullish(d, ['previousPen', 'prevPen']);
  const slotOut = pickNullish(slot, ['out']);
  const outBufEarly = slotOut !== undefined ? slotOut : pickNullish(d, ['out']);
  const prevSnapshot = previousPenEarly && outBufEarly && penSharesOutBuffersSafe(previousPenEarly, outBufEarly)
    ? trySnapshotPen(previousPenEarly)
    : null;

  const advanceResolverArg = safeField(slot, 'advanceResolverArg') ?? safeField(slot, 'advanceProviderArg') ?? safeField(d, 'advanceResolverArg') ?? safeField(d, 'advanceProviderArg');
  const kerningResolver = safeField(slot, 'kerningResolver') ?? safeField(d, 'kerningResolver');
  const kerningTable = safeField(slot, 'kerningTable') ?? safeField(slot, 'kerning') ?? safeField(d, 'kerningTable') ?? safeField(d, 'kerning');
  const slotBaselineY = safeField(slot, 'baselineY');
  const baselineYArg = slotBaselineY !== undefined ? slotBaselineY : safeField(d, 'baselineY');
  const slotAscent = safeField(slot, 'ascent');
  let ascentArg;
  if (slotAscent !== undefined) {
    ascentArg = slotAscent;
  } else if (safeField(d, 'ascent') !== undefined) {
    ascentArg = safeField(d, 'ascent');
  } else {
    const fontMetrics = safeField(slot, 'fontMetrics');
    ascentArg = fontMetrics ? safeField(fontMetrics, 'ascent') : undefined;
  }
  const slotX = safeField(slot, 'x');
  const boxXArg = slotX !== undefined ? slotX : (safeField(slot, 'boxX') !== undefined ? safeField(slot, 'boxX') : safeField(d, 'x'));
  const slotIntrinsic = safeField(slot, 'intrinsicWidthIsolation');
  const intrinsicWidthIsolationArg = slotIntrinsic !== undefined ? slotIntrinsic : safeField(d, 'intrinsicWidthIsolation');
  const directionArg = slotDirection !== undefined ? slotDirection : safeField(d, 'direction');
  const pen = penRunCore(
    textStr,
    fontKeyId,
    wholeTextProviderOnly ? null : advancesRef,
    advanceResolverArg,
    kerningResolver,
    kerningTable,
    wholeTextProviderOnly ? null : advancesRef,
    letterSpacingToAdd,
    letterSpacingNum,
    whiteSpace,
    textAlign,
    lineHeight,
    baselineYArg,
    ascentArg,
    boxXArg,
    fixedWidthNum,
    hasExplicitFixedWidth,
    availWidthF,
    intrinsicWidthIsolationArg,
    directionArg,
    dirRtl,
    toFiniteNumber(safeField(slot, 'fixedLineCount') ?? safeField(slot, 'lineClamp') ?? safeField(d, 'fixedLineCount'), NaN),
    Boolean(safeField(slot, 'hasFirstLine') ?? safeField(slot, 'hasFirstLineRule') ?? safeField(d, 'hasFirstLine') ?? false),
    Boolean(safeField(slot, 'hasFirstLineRule') ?? false),
    Boolean(safeField(slot, 'hasEmptySelector') ?? safeField(d, 'hasEmptySelector') ?? false),
    Boolean(safeField(slot, 'hasHasSelector') ?? safeField(d, 'hasHasSelector') ?? false),
    fontGenerationMismatch,
    metricsRevMismatch,
    fontProfileMismatch,
    prebakedFontUnverified,
    undefined,
    metricsRevNow !== undefined ? metricsRevNow : slotMetricsRev,
    epochVal,
    outBufEarly,
  );
  const lateSlotPreviousPen = pickNullish(slot, ['previousPen', 'prevPen']);
  const previousPenLate = lateSlotPreviousPen !== undefined
    ? lateSlotPreviousPen
    : pickNullish(d, ['previousPen', 'prevPen']);
  const previousPen = prevSnapshot || previousPenLate;
  let previousPenMismatch = false;
  if (previousPen && epochNow !== undefined) {
    const prevEpoch = generationTag(previousPen);
    const prevRev = safeField(previousPen, 'metricsRev');
    // A hostile epoch getter that throws makes safeField return undefined,
    // which would be misread as "no tag". Probe the raw reads once under
    // try/catch: only a genuine throw (not a merely absent field) counts
    // as unreadable, so pens without any epoch field stay patchable.
    let prevEpochUnreadable = false;
    try {
      void previousPen.epoch;
      void previousPen.fontGeneration;
    } catch {
      prevEpochUnreadable = true;
    }
    previousPenMismatch = prevEpochUnreadable
      || (prevEpoch !== undefined && prevEpoch !== epochNow)
      || (prevRev !== undefined && metricsRevNow !== undefined && prevRev !== metricsRevNow);
  }

  let tier = pen.fastPath && !pen.needsLayout ? 1 : 2;
  let reason = tier === 1 ? 'ok' : (pen.reason || 'l1-rejected');
  if (wholeTextProviderOnly) {
    tier = 2;
    reason = 'whole-text-provider-not-char-advance';
    pen.tier = 2;
    pen.needsLayout = true;
    pen.reason = reason;
  } else if (tier === 1 && previousPenMismatch) {
    tier = 2;
    reason = 'font-generation-mismatch';
    pen.tier = 2;
    pen.needsLayout = true;
    pen.reason = 'font-generation-mismatch';
    pen.layoutReason = 'font-generation-mismatch';
  }

  const width = pen.width;
  const diffOpts = safeField(d, 'diffOptions') !== undefined ? safeField(d, 'diffOptions') : safeField(slot, 'diffOptions');
  const delta = previousPen ? diffPenPositions(previousPen, pen, diffOpts || {}) : null;

  return {
    tier,
    usedMeasureText: false,
    width,
    pen,
    reason,
    needsLayout: tier === 2,
    fastPath: pen.fastPath,
    delta,
    penDelta: delta,
    lineCount: pen.lineCount,
    firstLineWidth: pen.firstLineWidth,
    totalHeight: pen.totalHeight,
    baseline: pen.baseline,
    fontKeyId: pen.fontKeyId,
    metricsRev: pen.metricsRev,
  };
}

function safeSpread(...sources) {
  const out = {};
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i];
    let keys;
    try {
      keys = src != null && (typeof src === 'object' || typeof src === 'function') ? Object.keys(src) : [];
    } catch {
      continue;
    }
    for (let k = 0; k < keys.length; k += 1) {
      const key = keys[k];
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = safeField(src, key);
    }
  }
  return out;
}

export function createTextAdvanceProvider(slotSpecOrResolver, deps = {}) {
  return (text, context) => {
    let slotSpec;
    try {
      slotSpec = typeof slotSpecOrResolver === 'function' ? slotSpecOrResolver(text, context) : slotSpecOrResolver;
    } catch {
      return NaN;
    }
    const result = measureSlotText(slotSpec, text, deps);
    return result.tier === 1 ? result.width : NaN;
  };
}

export class PenRunPlanner {
  constructor(defaults = {}, deps = {}) {
    this.defaults = safeIsObject(defaults) ? defaults : {};
    this.deps = safeIsObject(deps) ? deps : {};
    this.lastPen = null;
    this.lastResult = null;
  }

  plan(slotSpec, text, overrides = {}) {
    const mergedSpec = safeSpread(this.defaults, slotSpec);
    const mergedDeps = safeSpread(this.deps, overrides);
    if (mergedDeps.previousPen === undefined && this.lastPen) mergedDeps.previousPen = this.lastPen;
    const result = measureSlotText(mergedSpec, text, mergedDeps);
    this.lastResult = result;
    if (result.tier === 1 && result.pen) this.lastPen = result.pen;
    return result;
  }

  reset() {
    this.lastPen = null;
    this.lastResult = null;
  }
}
