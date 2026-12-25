// M119 等价性 oracle: src/text-l1/pen-run.mjs 改造前副本(逐字保留),仅改 import 指向同目录 legacy 副本。
// 供 hotpath-equivalence.test.mjs 与旧/新实现逐字段对照;勿在运行时代码中引用。
import { readGlyphAdvanceFromSource, createKerningLookup } from './advance-cache-legacy.mjs';

const DEFAULT_WHITE_SPACE = 'normal';

export function iterateCodePoints(text, callback) {
  const s = text == null ? '' : String(text);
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
  const s = text == null ? '' : String(text);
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
  const s = text == null ? '' : String(text);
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

function normalizeTextAlign(align) {
  const a = String(align == null ? 'left' : align).toLowerCase();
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

function makeKernLookup(spec) {
  const hasExplicitKern = spec.kerningTable != null || spec.kerning != null || spec.compactKerning != null || spec.kernTable != null || typeof spec.kerningResolver === 'function';
  if (hasExplicitKern) {
    return createKerningLookup({
      kerningResolver: spec.kerningResolver,
      kerningTable: spec.kerningTable ?? spec.kerning ?? spec.compactKerning ?? spec.kernTable,
      fontKeyId: spec.fontKeyId,
    });
  }
  const ref = spec.advancesRef;
  if (ref != null && typeof ref === 'object' && ref.hasKerning && typeof ref.getKerning === 'function') {
    return (left, right, fk) => ref.getKerning(fk !== undefined ? fk : spec.fontKeyId, left, right);
  }
  return null;
}

function baseAdvanceOf(spec, fontKeyId, cp) {
  const ref = spec.advancesRef ?? spec.advanceProvider ?? spec.cache ?? spec.advanceTable ?? spec.glyphAdvances ?? null;
  if (ref == null) return undefined;
  if (typeof ref !== 'function' && typeof ref.resolveBaseAdvance === 'function') {
    return ref.resolveBaseAdvance(fontKeyId, cp);
  }
  const argKind = spec.advanceResolverArg ?? spec.advanceProviderArg ?? spec.resolverArg;
  return readGlyphAdvanceFromSource(ref, fontKeyId, cp, -1, argKind);
}

function resolvePenOut(spec, count) {
  const out = spec.out || spec.penOut || spec.buffer || null;
  if (!out) {
    return {
      codePoints: new Uint32Array(count),
      x: new Float32Array(count),
      widths: new Float32Array(count),
      reuse: false,
    };
  }
  if (out.codePoints && out.x && out.widths && out.codePoints.length >= count && out.x.length >= count && out.widths.length >= count) {
    return {
      codePoints: out.codePoints.subarray(0, count),
      x: out.x.subarray(0, count),
      widths: out.widths.subarray(0, count),
      reuse: true,
    };
  }
  return {
    codePoints: new Uint32Array(count),
    x: new Float32Array(count),
    widths: new Float32Array(count),
    reuse: false,
  };
}

export function penRun(spec = {}) {
  if (spec == null || typeof spec !== 'object') spec = {};
  const text = spec.text == null ? '' : String(spec.text);
  const fontKeyId = spec.fontKeyId !== undefined ? spec.fontKeyId : 0;
  const letterSpacing = toFiniteNumber(spec.letterSpacing, 0);
  const includeLetterSpacingInRef = spec.advancesIncludeLetterSpacing === true || spec.letterSpacingIncluded === true;
  const letterSpacingToAdd = includeLetterSpacingInRef ? 0 : letterSpacing;
  const whiteSpace = String(spec.whiteSpace == null ? DEFAULT_WHITE_SPACE : spec.whiteSpace).toLowerCase();
  const textAlign = normalizeTextAlign(spec.textAlign);
  const lineHeight = toFiniteNumber(spec.lineHeight, 0);
  const intrinsicWidthIsolation = spec.intrinsicWidthIsolation;
  const fixedWidth = spec.fixedWidth;

  const fixedWidthNum = typeof fixedWidth === 'number' && Number.isFinite(fixedWidth)
    ? Math.fround(fixedWidth)
    : undefined;
  const hasExplicitFixedWidth = fixedWidth === true || fixedWidthNum !== undefined;
  const availWidthRaw = spec.availWidth !== undefined && spec.availWidth !== null
    ? toFiniteNumber(spec.availWidth, NaN)
    : undefined;
  const availWidth = Number.isFinite(availWidthRaw) ? Math.fround(availWidthRaw) : undefined;

  const cps = codePointsOf(text);
  const n = cps.length;
  const outBuf = resolvePenOut(spec, n);
  const codePoints = outBuf.codePoints;
  const xs = outBuf.x;
  const widths = outBuf.widths;
  codePoints.set(cps, 0);

  const adv0 = new Float32Array(n);
  const kernPrev = new Float32Array(n);
  const kernNext = new Float32Array(n);
  const kernLookup = makeKernLookup(spec);

  let missingAdvance = false;
  for (let i = 0; i < n; i += 1) {
    const base = baseAdvanceOf(spec, fontKeyId, codePoints[i]);
    if (typeof base === 'number' && Number.isFinite(base)) {
      adv0[i] = Math.fround(base);
    } else {
      adv0[i] = 0;
      missingAdvance = true;
    }
  }
  if (kernLookup) {
    for (let i = 1; i < n; i += 1) {
      const k = kernLookup(codePoints[i - 1], codePoints[i], fontKeyId);
      kernPrev[i] = Number.isFinite(k) ? Math.fround(k) : 0;
    }
    for (let i = 0; i + 1 < n; i += 1) {
      const k = kernLookup(codePoints[i], codePoints[i + 1], fontKeyId);
      kernNext[i] = Number.isFinite(k) ? Math.fround(k) : 0;
    }
  }

  const ls = Math.fround(letterSpacingToAdd);
  const glyphAdv = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    glyphAdv[i] = Math.fround(adv0[i] + ls);
  }
  let naturalPen = 0;
  for (let i = 0; i < n; i += 1) {
    naturalPen = Math.fround(naturalPen + glyphAdv[i] + (i > 0 ? kernPrev[i] : 0));
  }
  const naturalWidth = Math.max(0, naturalPen);

  let fastPathFailReason = null;
  if (String(spec.direction || '').toLowerCase() === 'rtl') {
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

  const lineEnds = [];
  const lineWidths = [];
  const lineRanges = [];

  if (n === 0) {
  } else if (!shouldWrap) {
    lineRanges.push([0, n]);
    lineEnds.push(n);
  } else {
    let lineStart = 0;
    while (lineStart < n) {
      let curW = 0;
      let prev = -1;
      let lastBreak = -1;
      let nextStart = n;
      for (let j = lineStart; j < n; j += 1) {
        const cp = codePoints[j];
        if (j > lineStart && isBreakBetween(codePoints[j - 1], cp)) {
          lastBreak = j;
        }
        const advJ = j === lineStart ? glyphAdv[j] : Math.fround(glyphAdv[j] + kernPrev[j]);
        const candidateW = Math.fround(curW + advJ);
        if (candidateW > wrapLimit && j > lineStart) {
          nextStart = lastBreak > lineStart ? lastBreak : j;
          break;
        }
        curW = candidateW;
        prev = cp;
      }
      lineRanges.push([lineStart, nextStart]);
      lineEnds.push(nextStart);
      lineStart = nextStart;
    }
  }

  const lineCount = lineRanges.length;
  const lineBaselines = new Float32Array(lineCount);
  const baselineYInput = toFiniteNumber(spec.baselineY, NaN);
  const ascentInput = toFiniteNumber(spec.ascent, NaN);
  let firstBaseline = 0;
  if (Number.isFinite(baselineYInput)) firstBaseline = Math.fround(baselineYInput);
  else if (Number.isFinite(ascentInput)) firstBaseline = Math.fround(ascentInput);
  else firstBaseline = Math.fround(lineHeight * 0.8);

  const boxLeft = toFiniteNumber(spec.x !== undefined ? spec.x : (spec.boxX !== undefined ? spec.boxX : spec.left), 0);
  const boxLeftF32 = Math.fround(boxLeft);
  const alignBoxWidth = fixedWidthNum !== undefined
    ? fixedWidthNum
    : (availWidth !== undefined ? availWidth : naturalWidth);

  const stepOrigins = new Float32Array(n);
  let by = firstBaseline;
  let firstLineOriginX = boxLeftF32;
  for (let li = 0; li < lineCount; li += 1) {
    lineBaselines[li] = by;
    by = Math.fround(by + lineHeight);

    const s = lineRanges[li][0];
    const e = lineRanges[li][1];
    let contentEnd = e;
    if (whiteSpace === 'normal' && lineCount > 1) {
      while (contentEnd > s && codePoints[contentEnd - 1] === 0x20) contentEnd -= 1;
    }

    for (let i = s; i < e; i += 1) {
      const kFromPrev = i > s ? kernPrev[i] : 0;
      const kToNext = i + 1 < e ? kernNext[i] : 0;
      widths[i] = Math.fround(glyphAdv[i] + kFromPrev);
      stepOrigins[i] = Math.fround(glyphAdv[i] + kToNext);
    }
    let prefixAdvWidth = 0;
    for (let i = s; i < e; i += 1) {
      prefixAdvWidth = Math.fround(prefixAdvWidth + widths[i]);
    }
    const lineW = Math.max(0, prefixAdvWidth);
    lineWidths.push(lineW);
    const offset = alignOffsetFor(textAlign, alignBoxWidth, lineW);
    const originX = Math.fround(boxLeftF32 + offset);
    let penPos = 0;
    for (let i = s; i < e; i += 1) {
      xs[i] = Math.fround(originX + penPos);
      penPos = Math.fround(penPos + stepOrigins[i]);
    }
    if (li === 0) firstLineOriginX = originX;
  }

  const firstLineWidth = lineCount > 0 ? lineWidths[0] : 0;
  let maxLineWidth = 0;
  for (let li = 0; li < lineCount; li += 1) {
    if (lineWidths[li] > maxLineWidth) maxLineWidth = lineWidths[li];
  }
  const totalHeight = Math.fround(lineCount * lineHeight);

  let needsLayout = false;
  let layoutReason = null;
  const fixedLineCount = toFiniteNumber(spec.fixedLineCount !== undefined ? spec.fixedLineCount : spec.lineClamp, NaN);
  if (intrinsicWidthIsolation === false) {
    needsLayout = true;
    layoutReason = 'intrinsic-width-not-isolated';
  } else if (spec.hasFirstLine || spec.hasFirstLineRule || spec.hasEmptySelector || spec.hasHasSelector) {
    needsLayout = true;
    layoutReason = 'pseudo-state-dependency';
  } else if (spec.fontGenerationMismatch || spec.metricsRevMismatch || spec.fontProfileMismatch || spec.prebakedFontUnverified || spec.prebakedVerified === false) {
    needsLayout = true;
    layoutReason = spec.fontGenerationMismatch
      ? 'font-generation-mismatch'
      : (spec.metricsRevMismatch
        ? 'metrics-rev-mismatch'
        : (spec.fontProfileMismatch
          ? 'font-profile-mismatch'
          : (spec.prebakedFontUnverified ? 'font-profile-unverified' : 'font-not-verified')));
  } else if (String(spec.direction || '').toLowerCase() === 'rtl') {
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
  const tier = fastPath && !needsLayout ? 1 : 2;
  let reason = 'ok';
  if (!fastPath) reason = fastPathFailReason || 'fast-path-rejected';
  else if (needsLayout) reason = layoutReason || 'needs-layout';

  const advances = widths;

  return {
    fastPath,
    needsLayout,
    tier,
    reason,
    layoutReason,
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
    lineWidths: Float32Array.from(lineWidths),
    firstLineWidth: Math.fround(firstLineWidth),
    totalHeight: Math.fround(totalHeight),
    lineHeight: Math.fround(lineHeight),
    baseline: Math.fround(firstBaseline),
    lineBaselines,
    originX: firstLineOriginX,
    letterSpacing: Math.fround(letterSpacing),
    textAlign,
    whiteSpace,
    text,
    fontKeyId,
    metricsRev: spec.metricsRev,
    epoch: spec.epoch !== undefined ? spec.epoch : spec.fontGeneration,
    fontGeneration: spec.epoch !== undefined ? spec.epoch : spec.fontGeneration,
  };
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

function generationTag(pen) {
  return pen.epoch !== undefined ? pen.epoch : (pen.fontGeneration !== undefined ? pen.fontGeneration : undefined);
}

function isGenerationChanged(prev, next) {
  const ePrev = generationTag(prev);
  const eNext = generationTag(next);
  if (ePrev !== undefined && eNext !== undefined && ePrev !== eNext) return true;
  if (prev.metricsRev !== undefined && next.metricsRev !== undefined && prev.metricsRev !== next.metricsRev) return true;
  if (prev.fontProfileHash != null && next.fontProfileHash != null && prev.fontProfileHash !== next.fontProfileHash) return true;
  return false;
}

export function diffPenPositions(prevPenOrResult, nextPenOrResult, options = {}) {
  const prev = unwrapPen(prevPenOrResult);
  const next = unwrapPen(nextPenOrResult);
  if (prev && next && isGenerationChanged(prev, next)) {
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
      end: prev.count !== undefined ? prev.count : (prev.codePoints ? prev.codePoints.length : 0),
      glyphStart: 0,
      glyphEnd: prev.count !== undefined ? prev.count : (prev.codePoints ? prev.codePoints.length : 0),
      glyphCount: prev.count !== undefined ? prev.count : (prev.codePoints ? prev.codePoints.length : 0),
      ranges: [],
      byteRanges: [],
      xDelta: null,
    };
  }
  if (!prev || !next || !prev.codePoints || !next.codePoints || !prev.x || !next.x) {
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

  const prevCount = prev.count !== undefined ? prev.count : prev.codePoints.length;
  const nextCount = next.count !== undefined ? next.count : next.codePoints.length;
  const ignoreCodePoints = options.ignoreCodePoints === true;
  const ignoreWidths = options.ignoreWidths === true;
  const tolerance = toFiniteNumber(options.tolerance, 0);

  const sameGlyphCount = prevCount === nextCount;
  let sameCodePoints = sameGlyphCount;
  let sameWidths = sameGlyphCount && Boolean(prev.widths && next.widths);
  if (sameGlyphCount) {
    for (let i = 0; i < nextCount; i += 1) {
      if (prev.codePoints[i] !== next.codePoints[i]) sameCodePoints = false;
      if (prev.widths && next.widths && prev.widths[i] !== next.widths[i]) sameWidths = false;
    }
  }

  const sameTopology = sameGlyphCount;
  const positionsOnly = canPositionsOnly(sameCodePoints, sameWidths, ignoreCodePoints, ignoreWidths);
  const baselineSame = prev.baseline === undefined || next.baseline === undefined || prev.baseline === next.baseline;
  const nonL1 = (prev.needsLayout === true || next.needsLayout === true || prev.fastPath === false || next.fastPath === false) && !options.allowNonL1;
  const canPatch = sameTopology && !nonL1;
  const xDelta = new Float32Array(nextCount);
  for (let i = 0; i < nextCount; i += 1) {
    xDelta[i] = Math.fround(next.x[i] - prev.x[i]);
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

  const floatsPerGlyph = toFiniteNumber(options.floatsPerGlyph !== undefined ? options.floatsPerGlyph : options.strideFloats, 0);
  const byteOffsetBase = toFiniteNumber(options.byteOffset !== undefined ? options.byteOffset : options.baseByteOffset, 0);
  const byteStride = toFiniteNumber(options.byteStride !== undefined ? options.byteStride : (floatsPerGlyph > 0 ? floatsPerGlyph * 4 : 0), 0);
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

function epochOfSource(source) {
  if (source == null || typeof source !== 'object') return undefined;
  if (source.boundEpoch !== undefined) return source.boundEpoch;
  if (source.prebakedEpoch !== undefined) return source.prebakedEpoch;
  if (source.fontGeneration !== undefined) return source.fontGeneration;
  if (source.epoch !== undefined) return source.epoch;
  if (source.generation !== undefined && typeof source.generation === 'number') return source.generation;
  return undefined;
}

export function measureSlotText(slotSpec, text, deps = {}) {
  const slot = slotSpec && typeof slotSpec === 'object' ? slotSpec : {};
  const d = deps && typeof deps === 'object' ? deps : {};
  const controller = d.generation ?? d.controller ?? d.generationController ?? null;
  const hasCtrl = Boolean(controller && typeof controller === 'object');
  const epochNow = hasCtrl && controller.epoch !== undefined ? controller.epoch : (d.epoch !== undefined ? d.epoch : undefined);
  const metricsRevNow = hasCtrl && controller.metricsRev !== undefined
    ? controller.metricsRev
    : (d.metricsRev !== undefined ? d.metricsRev : undefined);
  const profileHashNow = hasCtrl
    ? controller.fontProfileHash
    : (d.fontProfileHash !== undefined ? d.fontProfileHash : undefined);

  const providerKind = slot.providerKind ?? slot.advanceProviderKind ?? d.providerKind ?? d.advanceProviderKind;
  const rawProvider = slot.advanceProvider ?? d.advanceProvider ?? null;
  const explicitAdvances = slot.advancesRef ?? d.advancesRef ?? slot.advanceTable ?? d.advanceTable ?? slot.cache ?? d.cache ?? null;
  const wholeTextProviderOnly = rawProvider != null && explicitAdvances == null && providerKind === 'text';

  const advancesRef = explicitAdvances
    ?? (providerKind === 'text' ? null : rawProvider);

  const refEpochBefore = epochOfSource(advancesRef);
  const slotEpoch = slot.fontGeneration ?? slot.epoch ?? slot.prebakedEpoch;
  const declaredEpoch = slotEpoch !== undefined ? slotEpoch : refEpochBefore;
  const fontGenerationMismatch = Boolean(
    epochNow !== undefined
    && (
      (slotEpoch !== undefined && slotEpoch !== epochNow)
      || (declaredEpoch !== undefined && declaredEpoch !== epochNow)
    ),
  );

  const slotMetricsRev = slot.fontMetricsRev !== undefined ? slot.fontMetricsRev : slot.metricsRev;
  const metricsRevMismatch = slotMetricsRev !== undefined && metricsRevNow !== undefined && slotMetricsRev !== metricsRevNow;
  const slotProfileHash = slot.fontProfileHash !== undefined ? slot.fontProfileHash : slot.profileHash;
  const fontProfileMismatch = slotProfileHash != null && profileHashNow != null && slotProfileHash !== profileHashNow;

  const staticPrebaked = slot.usesStaticPrebaked !== undefined ? Boolean(slot.usesStaticPrebaked) : isStaticAdvanceTable(advancesRef);
  const allowUnverified = (slot.allowUnverifiedAdvances === true || d.allowUnverifiedAdvances === true) && !staticPrebaked;
  const hasUnverifiedFlag = hasCtrl && controller.prebakedVerified !== undefined;
  const requireVerified = slot.requireVerifiedFont !== false && d.requireVerifiedFont !== false;
  const prebakedFontUnverified = Boolean(
    (hasUnverifiedFlag && controller.prebakedVerified === false && staticPrebaked && !allowUnverified && requireVerified)
    || (slot.prebakedVerified === false)
    || ((d.requireVerifiedFont === true || slot.requireVerifiedFont === true) && (hasCtrl ? controller.prebakedVerified !== true : true)),
  );

  const fixedWidth = slot.fixedWidth !== undefined ? slot.fixedWidth : d.fixedWidth;
  const availWidth = slot.availWidth !== undefined
    ? slot.availWidth
    : (d.availWidth !== undefined ? d.availWidth : (typeof fixedWidth === 'number' ? fixedWidth : (typeof slot.width === 'number' ? slot.width : undefined)));

  const penSpec = {
    text: text == null ? '' : String(text),
    fontKeyId: slot.fontKeyId !== undefined ? slot.fontKeyId : (d.fontKeyId !== undefined ? d.fontKeyId : 0),
    advancesRef: wholeTextProviderOnly ? null : advancesRef,
    advanceResolverArg: slot.advanceResolverArg ?? slot.advanceProviderArg ?? d.advanceResolverArg ?? d.advanceProviderArg,
    letterSpacing: slot.letterSpacing !== undefined ? slot.letterSpacing : (d.letterSpacing !== undefined ? d.letterSpacing : 0),
    advancesIncludeLetterSpacing: slot.advancesIncludeLetterSpacing === true || d.advancesIncludeLetterSpacing === true,
    availWidth,
    whiteSpace: slot.whiteSpace !== undefined ? slot.whiteSpace : (slot['white-space'] !== undefined ? slot['white-space'] : (d.whiteSpace !== undefined ? d.whiteSpace : DEFAULT_WHITE_SPACE)),
    fixedWidth,
    intrinsicWidthIsolation: slot.intrinsicWidthIsolation !== undefined ? slot.intrinsicWidthIsolation : d.intrinsicWidthIsolation,
    textAlign: slot.textAlign !== undefined ? slot.textAlign : (d.textAlign !== undefined ? d.textAlign : 'left'),
    lineHeight: slot.lineHeight !== undefined ? slot.lineHeight : d.lineHeight,
    baselineY: slot.baselineY !== undefined ? slot.baselineY : d.baselineY,
    ascent: slot.ascent !== undefined ? slot.ascent : (d.ascent !== undefined ? d.ascent : (slot.fontMetrics && slot.fontMetrics.ascent)),
    x: slot.x !== undefined ? slot.x : (slot.boxX !== undefined ? slot.boxX : d.x),
    direction: slot.direction !== undefined ? slot.direction : d.direction,
    kerningResolver: slot.kerningResolver ?? d.kerningResolver,
    kerningTable: slot.kerningTable ?? slot.kerning ?? d.kerningTable ?? d.kerning,
    out: slot.out ?? d.out,
    fixedLineCount: slot.fixedLineCount ?? slot.lineClamp ?? d.fixedLineCount,
    hasFirstLine: Boolean(slot.hasFirstLine ?? slot.hasFirstLineRule ?? d.hasFirstLine ?? false),
    hasFirstLineRule: Boolean(slot.hasFirstLineRule ?? false),
    hasEmptySelector: Boolean(slot.hasEmptySelector ?? d.hasEmptySelector ?? false),
    hasHasSelector: Boolean(slot.hasHasSelector ?? d.hasHasSelector ?? false),
    metricsRev: metricsRevNow !== undefined ? metricsRevNow : slotMetricsRev,
    epoch: epochNow !== undefined ? epochNow : slotEpoch,
    fontGeneration: epochNow !== undefined ? epochNow : slotEpoch,
    fontProfileHash: profileHashNow,
    fontGenerationMismatch,
    metricsRevMismatch,
    fontProfileMismatch,
    prebakedFontUnverified,
  };

  const pen = penRun(penSpec);
  const previousPen = slot.previousPen ?? slot.prevPen ?? d.previousPen ?? d.prevPen;
  const previousPenMismatch = Boolean(previousPen && epochNow !== undefined && (
    (generationTag(previousPen) !== undefined && generationTag(previousPen) !== epochNow)
    || (previousPen.metricsRev !== undefined && metricsRevNow !== undefined && previousPen.metricsRev !== metricsRevNow)
  ));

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
  const delta = previousPen ? diffPenPositions(previousPen, pen, d.diffOptions || slot.diffOptions || {}) : null;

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

export function createTextAdvanceProvider(slotSpecOrResolver, deps = {}) {
  return (text, context) => {
    const slotSpec = typeof slotSpecOrResolver === 'function' ? slotSpecOrResolver(text, context) : slotSpecOrResolver;
    const result = measureSlotText(slotSpec, text, deps);
    return result.tier === 1 ? result.width : NaN;
  };
}

export class PenRunPlanner {
  constructor(defaults = {}, deps = {}) {
    this.defaults = defaults || {};
    this.deps = deps || {};
    this.lastPen = null;
    this.lastResult = null;
  }

  plan(slotSpec, text, overrides = {}) {
    const mergedSpec = { ...this.defaults, ...(slotSpec || {}) };
    const mergedDeps = { ...this.deps, ...overrides };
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
