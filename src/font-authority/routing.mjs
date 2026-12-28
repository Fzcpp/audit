export const L1_ROUTE = 'l1-direct';
export const L2_FALLBACK_ROUTE = 'l2-layout-fallback';
export const BROWSER_CANVAS_FALLBACK_ROUTE = 'browser-canvas-fallback';

export const SHAPE_ROUTE_REASONS = Object.freeze({
  OK: 'l1-simple-codepoint-run',
  LIGATURE_SEQUENCE: 'gsub-ligature-sequence',
  LIGATURE_CAPABILITY_UNKNOWN: 'ligature-capability-unknown',
  COMBINING_MARK: 'combining-mark',
  ZWJ_SEQUENCE: 'emoji-zwj-sequence',
  VARIATION_SELECTOR: 'variation-selector',
  NON_BMP_OR_EMOJI: 'non-bmp-or-emoji-codepoint',
  COMPLEX_SCRIPT: 'complex-script-contextual-shaping',
  RTL_SCRIPT: 'rtl-codepoint',
  DIRECTION_RTL: 'direction-rtl',
  LETTER_SPACING: 'non-zero-letter-spacing',
  LETTER_SPACING_KERN: 'letter-spacing-with-kern-pair',
  KERN_DISABLE_UNSUPPORTED: 'font-kerning-disable-unsupported',
  CONTROL_OR_NEWLINE: 'control-or-newline-char',
  CONSECUTIVE_SPACE: 'consecutive-space-collapse',
  EDGE_SPACE: 'edge-space-collapse',
  UNSUPPORTED_WHITE_SPACE: 'unsupported-white-space',
  PRE_WRAP: 'pre-wrap-complex-wrap',
});

function isValidCodePointInt(cp) {
  return typeof cp === 'number' && Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff;
}

export function isCombiningMarkCodePoint(cp) {
  if (!isValidCodePointInt(cp)) return false;
  return (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x0483 && cp <= 0x0489)
    || (cp >= 0x0591 && cp <= 0x05bd)
    || (cp >= 0x0610 && cp <= 0x061a)
    || (cp >= 0x064b && cp <= 0x065f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0x3099 && cp <= 0x309a)
    || (cp >= 0x302a && cp <= 0x302f);
}

export function isVariationSelectorCodePoint(cp) {
  if (!isValidCodePointInt(cp)) return false;
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

export function isComplexScriptCodePoint(cp) {
  if (!isValidCodePointInt(cp)) return false;
  if (cp === 0xfeff) return false;
  return (cp >= 0x0600 && cp <= 0x08ff)
    || (cp >= 0x0900 && cp <= 0x0dff)
    || (cp >= 0xfb50 && cp <= 0xfdff)
    || (cp >= 0xfe70 && cp <= 0xfeff);
}

export function isRtlCodePoint(cp) {
  if (!isValidCodePointInt(cp)) return false;
  return (cp >= 0x0590 && cp <= 0x05ff)
    || (cp >= 0x200e && cp <= 0x200f)
    || (cp >= 0x202a && cp <= 0x202e)
    || (cp >= 0x2066 && cp <= 0x2069);
}

export function isSimpleCjkSingleUnit(cp) {
  if (!isValidCodePointInt(cp)) return false;
  if (cp > 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
  if ((cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)) return true;
  if (cp >= 0x3000 && cp <= 0x303f) return cp !== 0x3030 && !isCombiningMarkCodePoint(cp);
  if (cp >= 0xff01 && cp <= 0xff60) return true;
  if (cp >= 0xffe0 && cp <= 0xffe6) return true;
  if (cp >= 0x3041 && cp <= 0x3096) return true;
  if (cp >= 0x30a1 && cp <= 0x30fb) return true;
  if (cp >= 0x30fd && cp <= 0x30fe) return true;
  return false;
}

function isKnownLigaturePair(cpA, cpB, ligaPresent) {
  if (cpA === 0x66) {
    if (cpB === 0x66 || cpB === 0x69 || cpB === 0x6c) return true;
  }
  if (ligaPresent) {
    if (cpA === 0x69 && cpB === 0x6a) return true;
    if (cpA === 0x54 && cpB === 0x68) return true;
  }
  return false;
}

function parseLetterSpacing(input, fontSizePx) {
  if (input === undefined || input === null || input === '' || input === 'normal') return 0;
  if (typeof input === 'number') return Number.isFinite(input) ? input : NaN;
  if (typeof input !== 'string') return NaN;
  const s = input.trim().toLowerCase();
  if (!s || s === 'normal') return 0;
  if (s.endsWith('px')) {
    const numPart = s.slice(0, -2).trim();
    if (!numPart) return NaN;
    const n = Number(numPart);
    return Number.isFinite(n) ? n : NaN;
  }
  if (s.endsWith('rem')) {
    const numPart = s.slice(0, -3).trim();
    if (!numPart) return NaN;
    const n = Number(numPart);
    return Number.isFinite(n) ? n * fontSizePx : NaN;
  }
  if (s.endsWith('em')) {
    const numPart = s.slice(0, -2).trim();
    if (!numPart) return NaN;
    const n = Number(numPart);
    return Number.isFinite(n) ? n * fontSizePx : NaN;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function normalizeKernelKeyword(value) {
  if (value === false) return 'none';
  if (typeof value !== 'string') return value;
  const s = value.trim().toLowerCase();
  if (s === 'none' || s === 'off') return 'none';
  return s;
}

function decide(route, reasonCode, needsAdvancedShaping, extra = {}) {
  return {
    route,
    reasonCode,
    reason: reasonCode,
    needsAdvancedShaping: Boolean(needsAdvancedShaping),
    tier: route === L1_ROUTE ? 1 : 2,
    ...extra,
  };
}

export function resolveShapingRoute(text, fontSpec = {}, options = {}) {
  const value = text == null ? '' : String(text);
  const spec = fontSpec && typeof fontSpec === 'object' ? fontSpec : {};
  const opts = options && typeof options === 'object' ? options : {};

  const fontSizePx = Number(spec.fontSizePx !== undefined ? spec.fontSizePx : (spec.fontSize !== undefined ? spec.fontSize : (opts.fontSizePx !== undefined ? opts.fontSizePx : 16))) || 16;
  const letterSpacingRaw = spec.letterSpacingPx !== undefined
    ? spec.letterSpacingPx
    : (spec.letterSpacing !== undefined ? spec.letterSpacing : (opts.letterSpacingPx !== undefined ? opts.letterSpacingPx : opts.letterSpacing));
  const letterSpacingPx = parseLetterSpacing(letterSpacingRaw, fontSizePx);

  const fontKerningRaw = spec.fontKerning !== undefined ? spec.fontKerning : (spec.fontKerningPx !== undefined ? spec.fontKerningPx : opts.fontKerning);
  const normalizedKerning = normalizeKernelKeyword(fontKerningRaw);
  const includeKerning = spec.includeKerning !== undefined
    ? Boolean(spec.includeKerning)
    : (normalizedKerning !== 'none' && spec.kerning !== false);

  const hasLigaOpt = opts.hasLiga !== undefined ? opts.hasLiga : spec.hasLiga;
  const ligaPresent = hasLigaOpt === true
    || spec.hasGSUBLiga === true
    || (spec.fontFeatures && typeof spec.fontFeatures === 'object' && spec.fontFeatures.liga === true)
    || spec.hasLigaTable === true;
  const ligaExplicitlyAbsent = !ligaPresent && (
    hasLigaOpt === false
    || opts.hasLigaKnown === true
    || spec.hasLigaKnown === true
  );
  const ligaState = ligaPresent ? 'present' : (ligaExplicitlyAbsent ? 'absent' : 'unknown');

  // CSS font-kerning controls pair adjustment (kern), NOT GSUB ligature substitution (liga).
  // Only font-variant-ligatures:none, explicit liga:false / liga:0 feature settings, or an
  // explicit disableLigatures flag disable ligatures.
  const ligaDisabled = spec.fontVariantLigatures === 'none'
    || spec.ligaDisabled === true
    || spec.disableLigatures === true
    || spec.liga === false
    || (spec.fontFeatures && typeof spec.fontFeatures === 'object' && spec.fontFeatures.liga === false)
    || (typeof spec.fontFeatureSettings === 'string' && /["']?liga["']?\s+(?:0|off)\b/i.test(spec.fontFeatureSettings));

  const direction = String(spec.direction || opts.direction || '').trim().toLowerCase();
  if (direction === 'rtl') {
    return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.DIRECTION_RTL, true, { fontSizePx, letterSpacingPx });
  }

  const whiteSpace = String(spec.whiteSpace || opts.whiteSpace || 'normal').trim().toLowerCase();
  if (whiteSpace !== 'normal' && whiteSpace !== 'nowrap' && whiteSpace !== 'pre') {
    return decide(L2_FALLBACK_ROUTE, whiteSpace === 'pre-wrap' ? SHAPE_ROUTE_REASONS.PRE_WRAP : SHAPE_ROUTE_REASONS.UNSUPPORTED_WHITE_SPACE, true, { fontSizePx, letterSpacingPx });
  }

  const cps = [];
  for (const ch of value) cps.push(ch.codePointAt(0));

  let hasKernPairInRun = false;
  const hasKnownKernPair = typeof opts.knowsKernPair === 'function';

  for (let i = 0; i < cps.length; i += 1) {
    const cp = cps[i];
    if (cp < 0x20 || cp === 0x7f) {
      return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.CONTROL_OR_NEWLINE, true, { codePoint: cp, index: i });
    }
    if (isCombiningMarkCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.COMBINING_MARK, true, { codePoint: cp, index: i });
    }
    if (isVariationSelectorCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.VARIATION_SELECTOR, true, { codePoint: cp, index: i });
    }
    if (cp === 0x200d || (i > 0 && cps[i - 1] === 0x200d) || (i + 1 < cps.length && cps[i + 1] === 0x200d)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.ZWJ_SEQUENCE, true, { codePoint: cp, index: i });
    }
    if (cp > 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.NON_BMP_OR_EMOJI, true, { codePoint: cp, index: i });
    }
    if (isComplexScriptCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.COMPLEX_SCRIPT, true, { codePoint: cp, index: i });
    }
    if (isRtlCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.RTL_SCRIPT, true, { codePoint: cp, index: i });
    }

    if (!ligaDisabled) {
      if (cp >= 0xfb00 && cp <= 0xfb06 && ligaState !== 'absent') {
        return decide(
          BROWSER_CANVAS_FALLBACK_ROUTE,
          ligaState === 'present' ? SHAPE_ROUTE_REASONS.LIGATURE_SEQUENCE : SHAPE_ROUTE_REASONS.LIGATURE_CAPABILITY_UNKNOWN,
          true,
          { codePoint: cp, index: i, ligaState },
        );
      }
      if (i + 1 < cps.length) {
        const next = cps[i + 1];
        if (isKnownLigaturePair(cp, next, ligaState === 'present')) {
          if (ligaState === 'present') {
            return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LIGATURE_SEQUENCE, true, { codePoint: cp, index: i, ligaState });
          }
          if (ligaState === 'unknown' && (next === 0x66 || next === 0x69 || next === 0x6c)) {
            return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LIGATURE_CAPABILITY_UNKNOWN, true, { codePoint: cp, index: i, ligaState });
          }
        }
      }
    }

    if (cp >= 0x20 && cp <= 0x7e) {
      // Printable ASCII without an active ligature pair.
    } else if (cp === 0x200b || cp === 0xfeff) {
      return decide(L2_FALLBACK_ROUTE, 'zero-width-space-or-bom', true, { codePoint: cp, index: i });
    } else if (cp === 0x00a0 || cp === 0x2000 || cp === 0x2001 || cp === 0x2002 || cp === 0x2003 || cp === 0x202f || cp === 0x205f) {
      return decide(L2_FALLBACK_ROUTE, 'special-space-folding', true, { codePoint: cp, index: i });
    } else if (!isSimpleCjkSingleUnit(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.NON_BMP_OR_EMOJI, true, { codePoint: cp, index: i });
    }
  }

  for (let i = 0; i < cps.length; i += 1) {
    if (cps[i] === 0x20 && whiteSpace !== 'pre') {
      if (i > 0 && cps[i - 1] === 0x20) return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.CONSECUTIVE_SPACE, true, { index: i });
      if (i === 0 || i === cps.length - 1) return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.EDGE_SPACE, true, { index: i });
    }
    if (hasKnownKernPair && includeKerning) {
      try {
        if (i + 1 < cps.length && opts.knowsKernPair(cps[i], cps[i + 1])) {
          hasKernPairInRun = true;
        }
      } catch {
        return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.KERN_DISABLE_UNSUPPORTED, true, { letterSpacingPx: Number.isFinite(letterSpacingPx) ? letterSpacingPx : 0 });
      }
    }
  }

  if (!includeKerning && opts.supportsKernDisable === false) {
    return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.KERN_DISABLE_UNSUPPORTED, true, { letterSpacingPx });
  }

  if (Number.isFinite(letterSpacingPx) && letterSpacingPx !== 0) {
    if (hasKernPairInRun) {
      return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LETTER_SPACING_KERN, true, { letterSpacingPx, hasKernPairInRun: true });
    }
    return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LETTER_SPACING, true, { letterSpacingPx, hasKernPairInRun: false });
  }

  if (!Number.isFinite(letterSpacingPx)) {
    return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LETTER_SPACING, true, { letterSpacingPx: 0, hasKernPairInRun: false });
  }

  return decide(L1_ROUTE, SHAPE_ROUTE_REASONS.OK, false, { fontSizePx, letterSpacingPx });
}
