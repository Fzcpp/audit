// Pure text-slot layout + TexInstance (128 B) packer for the M58 glyph-atlas/text-batch prototype.
// Browser-safe pure JS ESM: no node:* imports, no DOM, no canvas calls, no allocation in the hot
// packSlotInto path. Layout and rendering consume the same per-glyph pen array (04 §6.2.3).

export const T_STRIDE = 128;
export const T_FLOATS = T_STRIDE / 4; // 32 floats = 8 vec4

export const T_OFFSETS = Object.freeze({
  RECT: 0,
  UV_RECT: 16,
  CLAMP: 32,
  TINT: 48,
  MAT_LINEAR: 64,
  MAT_T_OP: 80,
  PARAM: 96,
  AUX_UV: 112,
});

export const TEX_MODE = Object.freeze({
  BITMAP: 0,
  ALPHA_MASK_TINT: 1,
  COLORED_GLYPH: 2,
  ATLAS_PAGE: 3,
});

export const DEFAULT_BATCH_WORDS = Object.freeze({
  programKind: 1,
  samplerMode: 0,
  targetId: 0,
  blendState: 2,
  clipSetId: 0,
  texBinding: 0,
});

export const PREBAKED_CHARS = Object.freeze([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  '.', ':', '%', '+', '-',
]);

export const DEFAULT_FONT_FAMILY = '"Noto Sans CJK SC", "Noto Sans", "DejaVu Sans", sans-serif';
export const DEFAULT_LINE_HEIGHT_RATIO = 1.2;

function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${value}`);
  }
  return value;
}

function nonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${value}`);
  }
  return value;
}

function intInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}

export function parseCssColor(text) {
  const raw = String(text || '').trim().toLowerCase();
  const named = {
    white: '#ffffff',
    black: '#000000',
    transparent: 'rgba(0,0,0,0)',
    red: '#ff0000',
    gold: '#ffd34d',
    cyan: '#5ce1e6',
  };
  const hex = named[raw] || raw;
  if (hex.startsWith('#')) {
    const body = hex.slice(1);
    if (body.length === 3 || body.length === 4) {
      const r = Number.parseInt(body[0] + body[0], 16) / 255;
      const g = Number.parseInt(body[1] + body[1], 16) / 255;
      const b = Number.parseInt(body[2] + body[2], 16) / 255;
      const a = body.length === 4 ? Number.parseInt(body[3] + body[3], 16) / 255 : 1;
      if (!Number.isFinite(r + g + b + a)) throw new TypeError(`invalid hex color: ${text}`);
      return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
    }
    if (body.length === 6 || body.length === 8) {
      const r = Number.parseInt(body.slice(0, 2), 16) / 255;
      const g = Number.parseInt(body.slice(2, 4), 16) / 255;
      const b = Number.parseInt(body.slice(4, 6), 16) / 255;
      const a = body.length === 8 ? Number.parseInt(body.slice(6, 8), 16) / 255 : 1;
      if (!Number.isFinite(r + g + b + a)) throw new TypeError(`invalid hex color: ${text}`);
      return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
    }
    throw new TypeError(`invalid hex color: ${text}`);
  }
  const match = /^rgba?\(([^)]+)\)$/.exec(hex);
  if (match) {
    const parts = match[1].split(',').map((part) => part.trim());
    if (parts.length < 3 || parts.length > 4) throw new TypeError(`invalid rgb/rgba color: ${text}`);
    const channel = (token) => (token.endsWith('%')
      ? clamp01(Number.parseFloat(token) / 100)
      : clamp01(Number.parseFloat(token) / 255));
    const alpha = parts.length === 4
      ? (parts[3].endsWith('%') ? clamp01(Number.parseFloat(parts[3]) / 100) : clamp01(Number.parseFloat(parts[3])))
      : 1;
    const rgb = parts.slice(0, 3).map(channel);
    if (!Number.isFinite(rgb[0] + rgb[1] + rgb[2] + alpha)) throw new TypeError(`invalid rgb/rgba color: ${text}`);
    return [rgb[0], rgb[1], rgb[2], alpha];
  }
  throw new TypeError(`unsupported CSS color: ${text}`);
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function normalizeColor(color) {
  if (color == null) return [1, 1, 1, 1];
  if (typeof color === 'string') return parseCssColor(color);
  if (typeof color.length !== 'number' || color.length < 3 || color.length > 4) {
    throw new TypeError('color must be [r, g, b] or [r, g, b, a] in [0, 1], or a CSS color string');
  }
  const r = finite(color[0], 'color[0]');
  const g = finite(color[1], 'color[1]');
  const b = finite(color[2], 'color[2]');
  const a = color.length === 4 ? finite(color[3], 'color[3]') : 1;
  return [r, g, b, a];
}

export function makeBatchKeyWords(options = {}) {
  const programKind = intInRange(options.programKind ?? DEFAULT_BATCH_WORDS.programKind, 0, 7, 'programKind');
  const samplerMode = intInRange(options.samplerMode ?? DEFAULT_BATCH_WORDS.samplerMode, 0, 7, 'samplerMode');
  const targetId = intInRange(options.targetId ?? DEFAULT_BATCH_WORDS.targetId, 0, 63, 'targetId');
  const blendState = intInRange(options.blendState ?? DEFAULT_BATCH_WORDS.blendState, 0, 3, 'blendState');
  const scissorId = intInRange(options.scissorId ?? 0, 0, 255, 'scissorId');
  const fragVariant = intInRange(options.fragVariant ?? 0, 0, 15, 'fragVariant');
  const clipSetId = intInRange(options.clipSetId ?? 0, 0, 0xffffffff, 'clipSetId');
  const texBinding = intInRange(options.texBinding ?? 0, 0, 0xffff, 'texBinding');
  const auxTexId = intInRange(options.auxTexId ?? 0, 0, 0xff, 'auxTexId');
  const w0 = (
    (programKind & 0x7)
    | ((samplerMode & 0x7) << 3)
    | ((targetId & 0x3f) << 6)
    | ((blendState & 0x3) << 12)
    | ((scissorId & 0xff) << 14)
    | ((fragVariant & 0xf) << 22)
  ) >>> 0;
  const w1 = clipSetId >>> 0;
  const w2 = ((texBinding & 0xffff) | ((auxTexId & 0xff) << 16)) >>> 0;
  return Object.freeze({ w0, w1, w2 });
}

export function batchKeyWordsEqual(a, b) {
  return Boolean(a) && Boolean(b)
    && a.w0 === b.w0 && a.w1 === b.w1 && a.w2 === b.w2;
}

export function texInstanceBatchKey(glyphOrInstance, overrides = {}) {
  const atlasPage = overrides.atlasPage !== undefined
    ? overrides.atlasPage
    : (glyphOrInstance.atlasPage ?? glyphOrInstance.texBinding ?? 0);
  return makeBatchKeyWords({
    ...DEFAULT_BATCH_WORDS,
    ...overrides,
    texBinding: atlasPage,
  });
}

export function computeUvAndClamp(glyph, atlasWidth, atlasHeight, outUv, outClamp) {
  const aw = finite(atlasWidth, 'atlasWidth');
  const ah = finite(atlasHeight, 'atlasHeight');
  if (aw <= 0 || ah <= 0) throw new RangeError('atlas dimensions must be positive');
  const u0 = glyph.u0;
  const v0 = glyph.v0;
  const spanU = glyph.u1 !== undefined ? glyph.u1 - glyph.u0 : glyph.spanU;
  const spanV = glyph.v1 !== undefined ? glyph.v1 - glyph.v0 : glyph.spanV;
  finite(u0, 'glyph.u0');
  finite(v0, 'glyph.v0');
  finite(spanU, 'glyph.spanU');
  finite(spanV, 'glyph.spanV');
  if (outUv) {
    outUv[0] = u0;
    outUv[1] = v0;
    outUv[2] = spanU;
    outUv[3] = spanV;
  }
  if (outClamp) {
    const cx0 = u0 * aw;
    const cy0 = v0 * ah;
    const cx1 = (u0 + spanU) * aw;
    const cy1 = (v0 + spanV) * ah;
    outClamp[0] = Math.min(cx0 + 0.5, cx1 - 0.5);
    outClamp[1] = Math.min(cy0 + 0.5, cy1 - 0.5);
    outClamp[2] = Math.max(cx1 - 0.5, cx0 + 0.5);
    outClamp[3] = Math.max(cy1 - 0.5, cy0 + 0.5);
  }
}

export function normalizeFontSpec(spec = {}) {
  const fontPx = finite(spec.fontPx ?? spec.fontSize ?? 16, 'fontPx');
  if (fontPx <= 0) throw new RangeError('fontPx must be > 0');
  const rawWeight = spec.fontWeight ?? spec.weight ?? 400;
  const fontWeight = typeof rawWeight === 'string' && !/^\d+$/.test(rawWeight.trim())
    ? rawWeight.trim()
    : nonNegInt(Number(rawWeight), 'fontWeight');
  const fontFamily = spec.fontFamily || DEFAULT_FONT_FAMILY;
  const fontStyle = spec.fontStyle || 'normal';
  const fontString = spec.fontString || `${fontStyle} ${fontWeight} ${fontPx}px ${fontFamily}`;
  const lineHeightRaw = spec.lineHeight ?? (fontPx * DEFAULT_LINE_HEIGHT_RATIO);
  const lineHeight = typeof lineHeightRaw === 'string'
    ? (lineHeightRaw.trim() === 'normal' ? fontPx * DEFAULT_LINE_HEIGHT_RATIO : Number.parseFloat(lineHeightRaw))
    : lineHeightRaw;
  finite(lineHeight, 'lineHeight');
  const letterSpacingRaw = spec.letterSpacing ?? 0;
  const letterSpacing = typeof letterSpacingRaw === 'string'
    ? (letterSpacingRaw === 'normal' ? 0 : Number.parseFloat(letterSpacingRaw))
    : letterSpacingRaw;
  finite(letterSpacing, 'letterSpacing');
  return {
    fontPx,
    fontWeight,
    fontFamily,
    fontStyle,
    fontString,
    lineHeight,
    letterSpacing,
  };
}

export function breakTextLines(text, style, measureAdvance) {
  const s = text == null ? '' : String(text);
  const whiteSpace = style.whiteSpace || 'nowrap';
  const availWidth = style.availWidth !== undefined && style.availWidth !== null
    ? finite(style.availWidth, 'availWidth')
    : null;
  const letterSpacing = style.letterSpacing || 0;
  const wrapEnabled = (whiteSpace === 'normal' || whiteSpace === 'pre-wrap')
    && availWidth !== null && availWidth > 0;
  const preserveSpaces = whiteSpace === 'pre' || whiteSpace === 'pre-wrap';

  const lines = [];
  let currentChars = [];
  let currentPen = [0];
  let currentWidth = 0;
  let lineIndex = 0;
  let lastBreakCharIndex = -1;

  const emitLine = (chars, charCount, width, hardBreak) => {
    lines.push({ lineIndex: lineIndex++, text: chars.join(''), charCount, width, hardBreak });
  };

  const pushLine = (hardBreak) => {
    let trimmedCount = currentChars.length;
    while (trimmedCount > 0 && currentChars[trimmedCount - 1] === ' ' && !preserveSpaces) trimmedCount -= 1;
    const keptChars = trimmedCount === currentChars.length ? currentChars : currentChars.slice(0, trimmedCount);
    emitLine(keptChars, keptChars.length, currentPen[trimmedCount] ?? 0, hardBreak === true);
    currentChars = [];
    currentPen = [0];
    currentWidth = 0;
  };

  const updateBreakCandidate = (ch) => {
    if (whiteSpace === 'nowrap' || whiteSpace === 'pre') return;
    if (ch === ' ' || ch === '-') {
      lastBreakCharIndex = currentChars.length;
      return;
    }
    const code = ch.codePointAt(0);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      lastBreakCharIndex = currentChars.length;
    }
  };

  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    const ch = String.fromCodePoint(cp);
    if (ch === '\n') {
      pushLine(true);
      lastBreakCharIndex = -1;
      continue;
    }
    if (!preserveSpaces && (ch === '\t' || ch === '\r' || ch === '\f')) continue;
    if (!preserveSpaces && ch === ' ' && currentChars.length > 0 && currentChars[currentChars.length - 1] === ' ') continue;

    const adv = finite(measureAdvance(ch), `advance(${ch})`);
    const advanceWithSpacing = adv + letterSpacing;
    if (wrapEnabled && currentChars.length > 0 && currentWidth + advanceWithSpacing > availWidth) {
      let carryChars = null;
      if (lastBreakCharIndex > 0 && lastBreakCharIndex <= currentChars.length) {
        carryChars = currentChars.slice(lastBreakCharIndex).filter((c) => c !== ' ' || preserveSpaces);
        let keptEnd = lastBreakCharIndex;
        while (keptEnd > 0 && currentChars[keptEnd - 1] === ' ' && !preserveSpaces) keptEnd -= 1;
        const keptChars = currentChars.slice(0, keptEnd);
        emitLine(keptChars, keptChars.length, currentPen[keptEnd], false);
      } else {
        pushLine(false);
      }
      currentChars = [];
      currentPen = [0];
      currentWidth = 0;
      lastBreakCharIndex = -1;
      if (carryChars) {
        for (const carry of carryChars) {
          if (!preserveSpaces && carry === ' ' && currentChars.length === 0) continue;
          const step = measureAdvance(carry) + letterSpacing;
          currentChars.push(carry);
          currentWidth += step;
          currentPen.push(currentWidth);
          updateBreakCandidate(carry);
        }
      }
    }

    if (currentChars.length === 0 && ch === ' ' && !preserveSpaces) continue;
    currentChars.push(ch);
    currentWidth += advanceWithSpacing;
    currentPen.push(currentWidth);
    updateBreakCandidate(ch);
  }
  pushLine(false);
  return lines;
}

export function layoutTextSlot(slot, glyphLookup, options = {}) {
  if (!slot || typeof slot !== 'object') throw new TypeError('layoutTextSlot: slot is required');
  const style = normalizeFontSpec(slot.style || slot);
  const x = finite(slot.x ?? 0, 'slot.x');
  const y = finite(slot.y ?? 0, 'slot.y');
  const width = finite(slot.width ?? slot.availWidth ?? 0, 'slot.width');
  const height = finite(slot.height ?? style.lineHeight, 'slot.height');
  const textAlign = slot.textAlign || slot.align || 'left';
  if (!['left', 'start', 'center', 'right', 'end'].includes(textAlign)) {
    throw new TypeError(`unsupported textAlign: ${textAlign}`);
  }
  const whiteSpace = slot.whiteSpace || 'nowrap';
  const letterSpacing = style.letterSpacing;
  const normalizedSlotStyle = {
    ...style,
    whiteSpace,
    availWidth: slot.availWidth !== undefined && slot.availWidth !== null ? slot.availWidth : width,
  };

  const getGlyph = (ch) => {
    const g = typeof glyphLookup === 'function'
      ? glyphLookup(ch, style)
      : glyphLookup.get(`${ch}\u0000${style.fontPx}\u0000${style.fontWeight}`);
    if (!g) {
      throw new Error(`layoutTextSlot: missing glyph for ${JSON.stringify(ch)} at ${style.fontPx}px/${style.fontWeight}; call ensureGlyphs first`);
    }
    return g;
  };
  const measureAdvance = (ch) => getGlyph(ch).advance;

  const fontMetrics = options.fontMetrics || slot.fontMetrics || null;
  const ascent = fontMetrics && Number.isFinite(fontMetrics.ascent) ? fontMetrics.ascent : style.fontPx * 0.88;
  const descent = fontMetrics && Number.isFinite(fontMetrics.descent) ? fontMetrics.descent : style.fontPx * 0.12;
  const lineHeight = style.lineHeight;
  const halfLeading = (lineHeight - (ascent + descent)) * 0.5;

  const lines = breakTextLines(slot.text ?? '', normalizedSlotStyle, measureAdvance);
  const visibleLimit = slot.maxLines !== undefined && slot.maxLines !== null ? slot.maxLines : lines.length;
  const usedLines = Math.min(lines.length, visibleLimit);
  const items = [];
  const lineInfos = [];

  for (let li = 0; li < usedLines; li += 1) {
    const line = lines[li];
    const alignOffset = textAlign === 'center'
      ? (width - line.width) * 0.5
      : (textAlign === 'right' || textAlign === 'end' ? width - line.width : 0);
    const baseline = slot.baselineOffset !== undefined && slot.baselineOffset !== null
      ? y + slot.baselineOffset + li * lineHeight
      : y + halfLeading + ascent + li * lineHeight;
    lineInfos.push({ lineIndex: li, x: x + alignOffset, baseline, width: line.width, text: line.text });
    let penX = x + alignOffset;
    for (let ci = 0; ci < line.text.length;) {
      const cp = line.text.codePointAt(ci);
      const ch = String.fromCodePoint(cp);
      ci += cp > 0xffff ? 2 : 1;
      const glyph = getGlyph(ch);
      if (glyph.hasInk !== false) {
        items.push({
          glyph,
          char: ch,
          penX,
          baseline,
          drawX: penX + (glyph.bearingX || 0),
          drawY: baseline - (glyph.bearingY !== undefined ? glyph.bearingY : glyph.h),
          advance: glyph.advance,
          atlasPage: glyph.atlasPage || 0,
          z: slot.z ?? 0,
          segment: slot.segment ?? slot.z ?? 0,
        });
      }
      penX += glyph.advance + letterSpacing;
    }
  }

  return {
    slotId: slot.id ?? slot.slotId ?? null,
    x,
    y,
    width,
    height,
    text: String(slot.text ?? ''),
    style,
    fontMetrics: { ascent, descent, halfLeading, lineHeight },
    textAlign,
    lineCount: lines.length,
    visibleLineCount: usedLines,
    lines: lineInfos,
    items,
    overflowChars: lines.slice(usedLines).reduce((acc, l) => acc + l.charCount, 0),
  };
}

export function packTexInstance(target, targetIndex, params) {
  nonNegInt(targetIndex, 'targetIndex');
  const base = targetIndex * T_FLOATS;
  if (!target || base + T_FLOATS > target.length) {
    throw new RangeError(`packTexInstance: target too small for index ${targetIndex}`);
  }
  const {
    rect,
    glyph,
    color = [1, 1, 1, 1],
    opacity = 1,
    atlasWidth,
    atlasHeight,
    texMode = TEX_MODE.ALPHA_MASK_TINT,
    visible = true,
    slotStart = 0,
    slotStride = 1,
    lineIndex = 0,
  } = params;
  if (!glyph) throw new TypeError('packTexInstance: glyph is required');
  const x0 = finite(rect[0], 'rect[0]');
  const y0 = finite(rect[1], 'rect[1]');
  const x1 = finite(rect[2], 'rect[2]');
  const y1 = finite(rect[3], 'rect[3]');
  const u0 = glyph.u0;
  const v0 = glyph.v0;
  const spanU = glyph.u1 !== undefined ? glyph.u1 - glyph.u0 : glyph.spanU;
  const spanV = glyph.v1 !== undefined ? glyph.v1 - glyph.v0 : glyph.spanV;
  finite(spanU, 'spanU');
  finite(spanV, 'spanV');
  if (!Number.isFinite(atlasWidth) || !Number.isFinite(atlasHeight) || atlasWidth <= 0 || atlasHeight <= 0) {
    throw new RangeError('packTexInstance: positive atlasWidth/atlasHeight required');
  }
  const cx0 = u0 * atlasWidth;
  const cy0 = v0 * atlasHeight;
  const cx1 = (u0 + spanU) * atlasWidth;
  const cy1 = (v0 + spanV) * atlasHeight;

  target[base + 0] = x0;
  target[base + 1] = y0;
  target[base + 2] = visible ? x1 : x0;
  target[base + 3] = visible ? y1 : y0;

  target[base + 4] = u0;
  target[base + 5] = v0;
  target[base + 6] = visible ? spanU : 0;
  target[base + 7] = visible ? spanV : 0;

  target[base + 8] = Math.min(cx0 + 0.5, cx1 - 0.5);
  target[base + 9] = Math.min(cy0 + 0.5, cy1 - 0.5);
  target[base + 10] = Math.max(cx1 - 0.5, cx0 + 0.5);
  target[base + 11] = Math.max(cy1 - 0.5, cy0 + 0.5);

  target[base + 12] = color[0];
  target[base + 13] = color[1];
  target[base + 14] = color[2];
  target[base + 15] = color[3];

  target[base + 16] = 1;
  target[base + 17] = 0;
  target[base + 18] = 0;
  target[base + 19] = 1;

  target[base + 20] = 0;
  target[base + 21] = 0;
  target[base + 22] = visible ? opacity : 0;
  target[base + 23] = texMode;

  target[base + 24] = glyph.atlasPage || 0;
  target[base + 25] = -1;
  target[base + 26] = slotStart;
  target[base + 27] = slotStride;

  target[base + 28] = visible ? 1 : 0;
  target[base + 29] = lineIndex;
  target[base + 30] = x0;
  target[base + 31] = y1;
}

export function writeInstanceDiff(slotF32, slotIndex, sourceF32, dirtyBlockFlags) {
  const base = slotIndex * T_FLOATS;
  let changed = 0;
  for (let block = 0; block < 8; block += 1) {
    const off = block * 4;
    if (
      !Object.is(slotF32[base + off], sourceF32[off])
      || !Object.is(slotF32[base + off + 1], sourceF32[off + 1])
      || !Object.is(slotF32[base + off + 2], sourceF32[off + 2])
      || !Object.is(slotF32[base + off + 3], sourceF32[off + 3])
    ) {
      slotF32[base + off] = sourceF32[off];
      slotF32[base + off + 1] = sourceF32[off + 1];
      slotF32[base + off + 2] = sourceF32[off + 2];
      slotF32[base + off + 3] = sourceF32[off + 3];
      if (dirtyBlockFlags) dirtyBlockFlags.push(block);
      changed += 1;
    }
  }
  return changed;
}

export function mergeByteRanges(ranges) {
  if (!ranges || ranges.length === 0) return [];
  const sorted = ranges.map(([s, e]) => [s, e]).sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function buildTextDrawRuns(order, atlasPageU16, segmentU16, options = {}) {
  const clipSetId = options.clipSetId ?? 0;
  const blendState = options.blendState ?? 2;
  const runs = [];
  let current = null;
  for (let i = 0; i < order.length; i += 1) {
    const instanceIndex = order[i];
    const atlasPage = atlasPageU16[instanceIndex] || 0;
    const segment = segmentU16 ? (segmentU16[instanceIndex] || 0) : 0;
    const key = makeBatchKeyWords({ ...DEFAULT_BATCH_WORDS, blendState, clipSetId, texBinding: atlasPage });
    if (current && current.segment === segment && batchKeyWordsEqual(current.key, key)) {
      current.count += 1;
      current.instanceIndices.push(instanceIndex);
    } else {
      current = {
        atlasPage,
        segment,
        key,
        firstInstance: i,
        count: 1,
        instanceIndices: [instanceIndex],
      };
      runs.push(current);
    }
  }
  return runs;
}

export class TextInstancePool {
  constructor(options = {}) {
    this.capacity = options.capacity || 8192;
    this.slotF32 = new Float32Array(this.capacity * T_FLOATS);
    this.visibleU8 = new Uint8Array(this.capacity);
    this.dirtyInstanceU8 = new Uint8Array(this.capacity);
    this.atlasPageU16 = new Uint16Array(this.capacity);
    this.segmentU16 = new Uint16Array(this.capacity);
    this.slotRecords = new Map();
    this.freeSlots = [];
    this._nextSlotHandle = 1;
    this._bumpCursor = 0;
    this._dirtyBlocks = [];
    this.scratchF32 = new Float32Array(T_FLOATS);
    this.dirtyByteRanges = [];
    this.stats = {
      slotWrites: 0,
      changedInstances: 0,
      hiddenTailInstances: 0,
      dirtyUploadRanges: 0,
      dirtyUploadBytes: 0,
    };
  }

  allocateSlotRange(capacity) {
    nonNegInt(capacity, 'slot capacity');
    if (capacity === 0) throw new RangeError('slot capacity must be >= 1');
    let start;
    const freeIdx = this.freeSlots.findIndex((f) => f.capacity === capacity);
    if (freeIdx >= 0) {
      start = this.freeSlots[freeIdx].start;
      this.freeSlots.splice(freeIdx, 1);
    } else {
      if (this._bumpCursor + capacity > this.capacity) {
        throw new RangeError(`TextInstancePool capacity ${this.capacity} exceeded`);
      }
      start = this._bumpCursor;
      this._bumpCursor += capacity;
    }
    const record = {
      handle: this._nextSlotHandle++,
      start,
      capacity,
      count: 0,
      segment: 0,
      mainAtlasPage: 0,
      lastText: null,
      lastLayout: null,
      fontMetrics: null,
      fontMetricsKey: null,
      dirty: true,
      released: false,
    };
    this.slotRecords.set(record.handle, record);
    return record.handle;
  }

  releaseSlotRange(handle) {
    const record = this.slotRecords.get(handle);
    if (!record) return false;
    this.slotF32.fill(0, record.start * T_FLOATS, (record.start + record.capacity) * T_FLOATS);
    for (let i = 0; i < record.capacity; i += 1) {
      const idx = record.start + i;
      this.visibleU8[idx] = 0;
      this.atlasPageU16[idx] = 0;
      this.segmentU16[idx] = record.segment || 0;
      this.dirtyInstanceU8[idx] = 1;
    }
    record.count = 0;
    record.dirty = true;
    record.released = true;
    this.freeSlots.push({ start: record.start, capacity: record.capacity });
    this.slotRecords.delete(handle);
    return true;
  }

  getSlotRecord(handle) {
    const record = this.slotRecords.get(handle);
    if (!record) throw new RangeError(`unknown slot handle ${handle}`);
    return record;
  }

  _markDirtyInstance(instanceIndex, byteOffset = 0, byteLength = T_STRIDE) {
    const start = instanceIndex * T_STRIDE + byteOffset;
    this.dirtyByteRanges.push([start, start + byteLength]);
  }

  packSlot(handle, slotDesc, glyphLookup, options = {}) {
    const record = this.getSlotRecord(handle);
    const text = String(slotDesc.text ?? '');
    const segment = Math.round(slotDesc.segment ?? ((slotDesc.z ?? 0) * 16));
    record.segment = segment;

    const style = normalizeFontSpec(slotDesc.style || slotDesc);
    const whiteSpace = slotDesc.whiteSpace || 'nowrap';
    const singleLineFast = whiteSpace === 'nowrap' && text.indexOf('\n') === -1 && slotDesc.maxLines == null;

    const sStart = record.start;
    const capacity = record.capacity;
    const color = normalizeColor(slotDesc.color || (slotDesc.style && slotDesc.style.color) || '#ffffff');
    const opacity = slotDesc.opacity !== undefined ? finite(slotDesc.opacity, 'slot.opacity') : 1;
    const texMode = slotDesc.texMode !== undefined ? slotDesc.texMode : TEX_MODE.ALPHA_MASK_TINT;
    const atlasWidth = options.atlasWidth || 1024;
    const atlasHeight = options.atlasHeight || 1024;
    const slotF32 = this.slotF32;
    const dirtyFlags = this._dirtyBlocks;
    const localDirtyRanges = [];

    let writtenCount = 0;
    let clearedTail = 0;
    let changedInstances = 0;
    let firstPage = -1;
    let mainAtlasPage = record.mainAtlasPage || 0;

    const getGlyph = typeof glyphLookup === 'function'
      ? glyphLookup
      : (ch) => glyphLookup.get(`${ch}\u0000${style.fontPx}\u0000${style.fontWeight}`);

    if (singleLineFast) {
      const fm = options.fontMetrics || slotDesc.fontMetrics || { ascent: style.fontPx * 0.88, descent: style.fontPx * 0.12 };
      const lineHeight = style.lineHeight;
      const baseline = (slotDesc.baselineOffset !== undefined && slotDesc.baselineOffset !== null)
        ? (slotDesc.y ?? 0) + slotDesc.baselineOffset
        : (slotDesc.y ?? 0) + (lineHeight - (fm.ascent + fm.descent)) * 0.5 + fm.ascent;
      const letterSpacing = style.letterSpacing;
      const x0 = slotDesc.x ?? 0;
      const width = slotDesc.width ?? slotDesc.availWidth ?? 0;
      const textAlign = slotDesc.textAlign || 'left';

      let penX = x0;
      let totalAdvance = 0;
      if (textAlign === 'center' || textAlign === 'right' || textAlign === 'end') {
        for (let i = 0; i < text.length;) {
          const cp = text.codePointAt(i);
          i += cp > 0xffff ? 2 : 1;
          const g = getGlyph(String.fromCodePoint(cp), style);
          totalAdvance += g.advance + letterSpacing;
        }
        penX = textAlign === 'center' ? x0 + (width - totalAdvance) * 0.5 : x0 + width - totalAdvance;
      }

      for (let i = 0; i < text.length;) {
        const cp = text.codePointAt(i);
        i += cp > 0xffff ? 2 : 1;
        const ch = String.fromCodePoint(cp);
        const glyph = getGlyph(ch, style);
        if (!glyph) throw new Error(`packSlot: missing glyph ${JSON.stringify(ch)}; call ensureGlyphs first`);
        if (writtenCount >= capacity) {
          throw new RangeError(`TextInstancePool: slot ${handle} needs more than ${capacity} glyph instances`);
        }
        const advance = glyph.advance;
        if (glyph.hasInk !== false) {
          const idx = sStart + writtenCount;
          const base = idx * T_FLOATS;
          const drawX = penX + glyph.bearingX;
          const drawY = baseline - glyph.bearingY;
          const drawW = glyph.w;
          const drawH = glyph.h;
          const u0 = glyph.u0;
          const v0 = glyph.v0;
          const spanU = glyph.u1 !== undefined ? glyph.u1 - glyph.u0 : glyph.spanU;
          const spanV = glyph.v1 !== undefined ? glyph.v1 - glyph.v0 : glyph.spanV;
          const pageIndex = glyph.atlasPage || 0;
          if (firstPage < 0) firstPage = pageIndex;
          mainAtlasPage = pageIndex;

          let changed = false;
          const writeFloat = (offset, value) => {
            if (!Object.is(slotF32[base + offset], value)) { slotF32[base + offset] = value; changed = true; }
          };
          writeFloat(0, drawX);
          writeFloat(1, drawY);
          writeFloat(2, drawX + drawW);
          writeFloat(3, drawY + drawH);

          writeFloat(4, u0);
          writeFloat(5, v0);
          writeFloat(6, spanU);
          writeFloat(7, spanV);

          const cx0 = u0 * atlasWidth;
          const cy0 = v0 * atlasHeight;
          const cx1 = (u0 + spanU) * atlasWidth;
          const cy1 = (v0 + spanV) * atlasHeight;
          writeFloat(8, Math.min(cx0 + 0.5, cx1 - 0.5));
          writeFloat(9, Math.min(cy0 + 0.5, cy1 - 0.5));
          writeFloat(10, Math.max(cx1 - 0.5, cx0 + 0.5));
          writeFloat(11, Math.max(cy1 - 0.5, cy0 + 0.5));

          writeFloat(12, color[0]);
          writeFloat(13, color[1]);
          writeFloat(14, color[2]);
          writeFloat(15, color[3]);

          writeFloat(16, 1);
          writeFloat(17, 0);
          writeFloat(18, 0);
          writeFloat(19, 1);

          writeFloat(20, 0);
          writeFloat(21, 0);
          writeFloat(22, opacity);
          writeFloat(23, texMode);

          writeFloat(24, pageIndex);
          writeFloat(25, -1);
          writeFloat(26, sStart);
          writeFloat(27, capacity);

          writeFloat(28, 1);
          writeFloat(29, 0);
          writeFloat(30, drawX);
          writeFloat(31, drawY + drawH);

          this.visibleU8[idx] = 1;
          this.atlasPageU16[idx] = pageIndex;
          this.segmentU16[idx] = segment;
          if (changed) {
            changedInstances += 1;
            this.dirtyInstanceU8[idx] = 1;
            localDirtyRanges.push([idx * T_STRIDE, (idx + 1) * T_STRIDE]);
          }
          writtenCount += 1;
        }
        penX += advance + letterSpacing;
      }
      record.lastLayout = {
        x: slotDesc.x ?? 0,
        y: slotDesc.y ?? 0,
        baseline,
        width: totalAdvance || Math.max(0, penX - (slotDesc.x ?? 0) - (text.length ? letterSpacing : 0)),
        lineHeight,
        fontMetrics: fm,
      };
    } else {
      const layout = layoutTextSlot(slotDesc, glyphLookup, options);
      const items = layout.items;
      if (items.length > capacity) {
        throw new RangeError(`TextInstancePool: slot ${handle} needs ${items.length} glyph instances, capacity is ${capacity}`);
      }
      const source = this.scratchF32;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const idx = sStart + i;
        dirtyFlags.length = 0;
        packTexInstance(source, 0, {
          rect: [item.drawX, item.drawY, item.drawX + item.glyph.w, item.drawY + item.glyph.h],
          glyph: item.glyph,
          color,
          opacity,
          atlasWidth,
          atlasHeight,
          texMode,
          visible: true,
          slotStart: sStart,
          slotStride: capacity,
          lineIndex: Math.round((item.baseline - layout.y) / layout.fontMetrics.lineHeight),
        });
        const changedBlocks = writeInstanceDiff(slotF32, idx, source, dirtyFlags);
        this.visibleU8[idx] = 1;
        this.atlasPageU16[idx] = item.atlasPage;
        this.segmentU16[idx] = segment;
        if (firstPage < 0) firstPage = item.atlasPage || 0;
        if (changedBlocks > 0) {
          changedInstances += 1;
          this.dirtyInstanceU8[idx] = 1;
          for (let b = 0; b < dirtyFlags.length; b += 1) {
            const off = idx * T_STRIDE + dirtyFlags[b] * 16;
            localDirtyRanges.push([off, off + 16]);
          }
        }
      }
      writtenCount = items.length;
      mainAtlasPage = firstPage >= 0 ? firstPage : mainAtlasPage;
      record.lastLayout = layout;
    }

    if (firstPage >= 0) mainAtlasPage = firstPage;
    record.mainAtlasPage = mainAtlasPage;

    for (let i = writtenCount; i < capacity; i += 1) {
      const idx = sStart + i;
      if (this.visibleU8[idx] === 0 && record.dirty === false) continue;
      const base = idx * T_FLOATS;
      let nonZero = false;
      for (let f = 0; f < T_FLOATS; f += 1) {
        if (slotF32[base + f] !== 0) { nonZero = true; break; }
      }
      if (nonZero) slotF32.fill(0, base, base + T_FLOATS);
      this.visibleU8[idx] = 0;
      this.atlasPageU16[idx] = mainAtlasPage;
      this.segmentU16[idx] = segment;
      if (nonZero || record.dirty) {
        if (nonZero) clearedTail += 1;
        changedInstances += 1;
        this.dirtyInstanceU8[idx] = 1;
        localDirtyRanges.push([idx * T_STRIDE, (idx + 1) * T_STRIDE]);
      }
    }

    record.count = writtenCount;
    record.lastText = text;
    record.dirty = false;
    this.stats.slotWrites += 1;
    this.stats.changedInstances += changedInstances;
    this.stats.hiddenTailInstances += clearedTail;

    const merged = mergeByteRanges(localDirtyRanges);
    this.stats.dirtyUploadRanges += merged.length;
    for (let i = 0; i < merged.length; i += 1) {
      this.stats.dirtyUploadBytes += merged[i][1] - merged[i][0];
    }

    return {
      handle,
      count: writtenCount,
      visibleCount: writtenCount,
      clearedTail,
      changedInstances,
      mainAtlasPage,
      dirtyByteRanges: merged.map(([start, end]) => ({ byteOffset: start, byteLength: end - start })),
    };
  }

  // Fixed-slot GPU runs: instances keep their pool slot identity (slotToPack === index).
  // Adjacent pool instances with equal (segment, atlasPage) form one draw range; different
  // atlasPage values never share a run. Invisible tail instances are zero-area degenerate quads.
  buildFixedRuns(options = {}) {
    const clipSetId = options.clipSetId ?? 0;
    const blendState = options.blendState ?? 2;
    const runs = [];
    let current = null;
    for (let idx = 0; idx < this._bumpCursor; idx += 1) {
      if (this.visibleU8[idx] !== 1) {
        // Invisible slots are zero-area degenerate quads with opacity=0: they may extend the current
        // contiguous GPU index span, but never extend past an atlasPage/segment boundary.
        if (current) current.lastInstance = idx;
        continue;
      }
      const atlasPage = this.atlasPageU16[idx] || 0;
      const segment = this.segmentU16[idx] || 0;
      if (current && current.atlasPage === atlasPage && current.segment === segment) {
        current.lastInstance = idx;
      } else {
        const key = makeBatchKeyWords({ ...DEFAULT_BATCH_WORDS, blendState, clipSetId, texBinding: atlasPage });
        current = {
          atlasPage,
          segment,
          key,
          firstInstance: idx,
          lastInstance: idx,
          count: 1,
        };
        runs.push(current);
      }
    }
    for (const run of runs) {
      run.count = run.lastInstance - run.firstInstance + 1;
      delete run.lastInstance;
    }
    return runs;
  }

  markAllDirty() {
    for (const record of this.slotRecords.values()) record.dirty = true;
    this.dirtyInstanceU8.fill(1, 0, this._bumpCursor);
    this.dirtyByteRanges.length = 0;
  }

  consumeDirtyRanges() {
    const out = [];
    let rangeStart = -1;
    for (let i = 0; i < this._bumpCursor; i += 1) {
      const dirty = this.dirtyInstanceU8[i] === 1;
      if (dirty && rangeStart < 0) rangeStart = i;
      if (!dirty && rangeStart >= 0) {
        out.push([rangeStart * T_STRIDE, i * T_STRIDE]);
        rangeStart = -1;
      }
      this.dirtyInstanceU8[i] = 0;
    }
    if (rangeStart >= 0) out.push([rangeStart * T_STRIDE, this._bumpCursor * T_STRIDE]);
    this.dirtyByteRanges.length = 0;
    return out;
  }

  buildDrawRuns(options = {}) {
    const clipSetId = options.clipSetId ?? 0;
    const blendState = options.blendState ?? 2;
    const activeRecords = Array.from(this.slotRecords.values()).sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return a.handle - b.handle;
    });
    const order = [];
    for (const record of activeRecords) {
      for (let i = 0; i < record.count; i += 1) {
        const idx = record.start + i;
        if (this.visibleU8[idx] !== 1) continue;
        order.push(idx);
      }
    }
    return { order, runs: buildTextDrawRuns(order, this.atlasPageU16, this.segmentU16, { clipSetId, blendState }) };
  }

  packOrdered(orderIndices) {
    const packedF32 = new Float32Array(orderIndices.length * T_FLOATS);
    for (let i = 0; i < orderIndices.length; i += 1) {
      const src = orderIndices[i] * T_FLOATS;
      packedF32.set(this.slotF32.subarray(src, src + T_FLOATS), i * T_FLOATS);
    }
    return packedF32;
  }
}
