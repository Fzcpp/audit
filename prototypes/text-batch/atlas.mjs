// GlyphAtlas for the M58 text-batch prototype.
// Browser-safe JS ESM (no node:* imports). Rasterizes white glyph masks into fixed 64x64 cells
// with 2px padding on offscreen 2D canvases; text color is applied per-instance via a_tint.
// Caches glyphs by (char, fontPx, fontWeight). Prebakes 0-9 . : % + - onto page 0 at init.

import {
  DEFAULT_FONT_FAMILY,
  PREBAKED_CHARS,
  normalizeFontSpec,
} from './text-packer.mjs';

export const DEFAULT_CELL_SIZE = 64;
export const DEFAULT_PADDING = 2;

export function glyphCacheKey(char, fontPx, fontWeight) {
  return `${char}\u0000${fontPx}\u0000${fontWeight}`;
}

function mergeRects(rects) {
  if (!rects.length) return [];
  const sorted = rects.map((r) => r.slice()).sort((a, b) => (a[1] - b[1]) || (a[0] - b[0]));
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    let mergedIntoLast = false;
    for (let j = out.length - 1; j >= 0; j -= 1) {
      const last = out[j];
      if (cur[1] > last[3] + 1) break;
      const overlapX = cur[0] < last[2] && cur[2] > last[0];
      if (overlapX) {
        last[0] = Math.min(last[0], cur[0]);
        last[1] = Math.min(last[1], cur[1]);
        last[2] = Math.max(last[2], cur[2]);
        last[3] = Math.max(last[3], cur[3]);
        mergedIntoLast = true;
        break;
      }
    }
    if (!mergedIntoLast) out.push(cur);
  }
  return out;
}

export class GlyphAtlas {
  constructor(options = {}) {
    this.cellSize = options.cellSize || DEFAULT_CELL_SIZE;
    this.padding = options.padding !== undefined ? options.padding : DEFAULT_PADDING;
    this.pageSize = options.pageSize || 2048;
    this.maxPages = options.maxPages || 8;
    this.fontFamily = options.fontFamily || DEFAULT_FONT_FAMILY;
    this.rasterScaleBase = Math.min(2, Math.max(1, options.rasterScale || 1));
    this.defaultFontPx = options.fontPx || 16;
    this.defaultFontWeight = options.fontWeight || 700;
    this.cols = Math.max(1, Math.floor(this.pageSize / this.cellSize));
    this.perPageCapacity = this.cols * this.cols;

    this.cache = new Map();
    this.pages = [];
    this.version = 0;
    this.fontMetricsCache = new Map();

    this.stats = {
      measureTextCalls: 0,
      fillTextCalls: 0,
      prebakeMeasureTextCalls: 0,
      prebakeFillTextCalls: 0,
      ensureGlyphsCalls: 0,
      cacheHits: 0,
      cacheMisses: 0,
      pagesCreated: 0,
      overflowGlyphs: 0,
      maxPagesExceeded: 0,
      prebakedChars: 0,
    };

    this._inPrebake = false;
    this._canvasFactory = options.canvasFactory || ((w, h) => this._defaultCreateCanvas(w, h));

    this._createPage();

    const prebakeSpecs = options.prebake && options.prebake.length
      ? options.prebake
      : [{ fontPx: this.defaultFontPx, fontWeight: this.defaultFontWeight, fontFamily: this.fontFamily }];
    for (const spec of prebakeSpecs) {
      this._prebakeSpec(spec);
    }
  }

  _defaultCreateCanvas(w, h) {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      try {
        const anchor = document.documentElement || document.body;
        if (anchor && typeof anchor.appendChild === 'function') {
          canvas.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;visibility:hidden';
          anchor.appendChild(canvas);
        }
      } catch { /* detached canvas still works */ }
      return canvas;
    }
    if (typeof OffscreenCanvas !== 'undefined') {
      return new OffscreenCanvas(w, h);
    }
    throw new Error('GlyphAtlas: no canvas implementation available; pass options.canvasFactory');
  }

  _wrapContextCounters(ctx) {
    this.stats.ctxWrapCount = (this.stats.ctxWrapCount || 0) + 1;
    const rawMeasure = ctx.measureText.bind(ctx);
    const rawFill = ctx.fillText.bind(ctx);
    let self = this;
    Object.defineProperty(ctx, 'measureText', {
      configurable: true,
      writable: true,
      value: function wrappedMeasureText(...args) {
        self.stats.measureTextCalls += 1;
        if (self._inPrebake) self.stats.prebakeMeasureTextCalls += 1;
        return rawMeasure(...args);
      },
    });
    Object.defineProperty(ctx, 'fillText', {
      configurable: true,
      writable: true,
      value: function wrappedFillText(...args) {
        self.stats.fillTextCalls += 1;
        if (self._inPrebake) self.stats.prebakeFillTextCalls += 1;
        return rawFill(...args);
      },
    });
  }

  _createPage() {
    if (this.pages.length >= this.maxPages) return null;
    const canvas = this._canvasFactory(this.pageSize, this.pageSize);
    const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: false });
    if (!ctx) throw new Error('GlyphAtlas: 2D context unavailable');
    this._wrapContextCounters(ctx);
    const pageRecord = {
      index: this.pages.length,
      canvas,
      ctx,
      cellCount: 0,
      penIndex: 0,
      version: 1,
      uploadedVersion: 0,
      fullUploadPending: true,
      dirtyRects: [],
      rasterCells: 0,
    };
    this.pages.push(pageRecord);
    this.stats.pagesCreated = this.pages.length;
    return pageRecord;
  }

  _fontSpecFor(fontOrSpec, fontWeight, fontFamily) {
    if (fontOrSpec && typeof fontOrSpec === 'object') {
      return normalizeFontSpec({
        fontFamily: this.fontFamily,
        ...fontOrSpec,
        fontPx: fontOrSpec.fontPx ?? fontOrSpec.fontSize ?? this.defaultFontPx,
        fontWeight: fontOrSpec.fontWeight ?? fontOrSpec.weight ?? this.defaultFontWeight,
      });
    }
    return normalizeFontSpec({
      fontFamily: fontFamily || this.fontFamily,
      fontPx: fontOrSpec || this.defaultFontPx,
      fontWeight: fontWeight ?? this.defaultFontWeight,
    });
  }

  fontStringOf(fontPx, fontWeight, fontFamily, fontStyle = 'normal') {
    return `${fontStyle} ${fontWeight} ${fontPx}px ${fontFamily || this.fontFamily}`;
  }

  // Font-level ascent/descent (cached per font signature, measured once outside L1).
  getFontMetrics(fontOrSpec, fontWeight) {
    const spec = this._fontSpecFor(fontOrSpec, fontWeight);
    const key = `${spec.fontString}|${spec.fontFamily}`;
    const cached = this.fontMetricsCache.get(key);
    if (cached) return cached;
    const page = this.pages[0];
    const ctx = page.ctx;
    const prevFont = ctx.font;
    ctx.font = spec.fontString;
    ctx.textBaseline = 'alphabetic';
    const m = ctx.measureText('Hg中');
    ctx.font = prevFont;
    const fontAscent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : spec.fontPx * 0.88;
    const fontDescent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : spec.fontPx * 0.12;
    const value = {
      ascent: Math.max(fontAscent, m.actualBoundingBoxAscent || 0),
      descent: Math.max(fontDescent, m.actualBoundingBoxDescent || 0),
      fontAscent,
      fontDescent,
      lineHeight: spec.lineHeight,
    };
    this.fontMetricsCache.set(key, value);
    return value;
  }

  _prebakeSpec(rawSpec) {
    this._inPrebake = true;
    try {
      const spec = this._fontSpecFor(rawSpec);
      const fm = this.getFontMetrics(spec);
      for (const ch of PREBAKED_CHARS) {
        const before = this.cache.size;
        this._rasterizeMiss(ch, spec, fm);
        if (this.cache.size > before) this.stats.prebakedChars += 1;
      }
    } finally {
      this._inPrebake = false;
    }
  }

  getGlyph(char, fontPx = this.defaultFontPx, fontWeight = this.defaultFontWeight) {
    return this.cache.get(glyphCacheKey(char, fontPx, fontWeight)) || null;
  }

  // Lookup callable compatible with layoutTextSlot/packSlot (0 measureText, 0 fillText).
  glyphLookup = (ch, style) => this.getGlyph(ch, style.fontPx, style.fontWeight);

  // Rasterize only cache-missing code points of str. Returns summary with exact deltas.
  ensureGlyphs(str, fontOrSpec, fontWeight) {
    this.ensureCallStart_ = {
      measureText: this.stats.measureTextCalls,
      fillText: this.stats.fillTextCalls,
    };
    const beforeMeasure = this.stats.measureTextCalls;
    const beforeFill = this.stats.fillTextCalls;
    const spec = this._fontSpecFor(fontOrSpec, fontWeight);
    this.stats.ensureGlyphsCalls += 1;
    const s = str == null ? '' : String(str);
    let misses = 0;
    let hits = 0;
    let needsFontMetrics = false;
    for (let i = 0; i < s.length;) {
      const cp = s.codePointAt(i);
      i += cp > 0xffff ? 2 : 1;
      const ch = String.fromCodePoint(cp);
      if (ch === '\n' || ch === '\r') continue;
      const key = glyphCacheKey(ch, spec.fontPx, spec.fontWeight);
      if (this.cache.has(key)) {
        this.cache.get(key).lastUsedPage = this.pages.length;
        hits += 1;
        this.stats.cacheHits += 1;
      } else {
        needsFontMetrics = true;
        break;
      }
    }
    const fm = needsFontMetrics ? this.getFontMetrics(spec) : null;
    if (fm) {
      const mBefore = this.stats.measureTextCalls;
      for (let i = 0; i < s.length;) {
        const cp = s.codePointAt(i);
        i += cp > 0xffff ? 2 : 1;
        const ch = String.fromCodePoint(cp);
        if (ch === '\n' || ch === '\r') continue;
        const key = glyphCacheKey(ch, spec.fontPx, spec.fontWeight);
        if (this.cache.has(key)) continue;
        this._rasterizeMiss(ch, spec, fm);
        misses += 1;
      }
      void mBefore;
    }
    return {
      misses,
      hits,
      measureTextDelta: this.stats.measureTextCalls - beforeMeasure,
      fillTextDelta: this.stats.fillTextCalls - beforeFill,
      pageCount: this.pages.length,
    };
  }

  _rasterizeMiss(ch, spec, fm) {
    const key = glyphCacheKey(ch, spec.fontPx, spec.fontWeight);
    const existing = this.cache.get(key);
    if (existing) return existing;

    let page = this.pages[this.pages.length - 1];
    if (page.penIndex >= this.perPageCapacity) {
      page = this._createPage();
      if (!page) {
        this.stats.maxPagesExceeded += 1;
        throw new Error(`GlyphAtlas: maxPages (${this.maxPages}) exceeded rasterizing ${JSON.stringify(ch)}`);
      }
    }

    const cellIndex = page.penIndex++;
    const cellCol = cellIndex % this.cols;
    const cellRow = Math.floor(cellIndex / this.cols);
    const cellX = cellCol * this.cellSize;
    const cellY = cellRow * this.cellSize;

    const ctx = page.ctx;
    ctx.save();
    ctx.font = spec.fontString;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${spec.letterSpacing}px`;
    ctx.fillStyle = '#ffffff';
    ctx.clearRect(cellX, cellY, this.cellSize, this.cellSize);

    const m = ctx.measureText(ch);
    const advance = Number.isFinite(m.width) ? m.width : spec.fontPx * 0.5;
    // Raw metrics are in unscaled font px because ctx.setTransform is identity at measureText time.
    const maxInner = this.cellSize - this.padding * 2;
    const rawLeft = Number.isFinite(m.actualBoundingBoxLeft) ? m.actualBoundingBoxLeft : 0;
    const rawRight = Number.isFinite(m.actualBoundingBoxRight) ? m.actualBoundingBoxRight : advance;
    const rawAscent = m.actualBoundingBoxAscent || fm.ascent || spec.fontPx * 0.88;
    const rawDescent = m.actualBoundingBoxDescent || fm.descent || spec.fontPx * 0.12;
    const inkW = Math.max(1, rawLeft + rawRight);
    const inkH = Math.max(1, rawAscent + rawDescent);
    const desiredScale = this.rasterScaleBase;
    const fitScale = Math.min(desiredScale, (maxInner - 2) / (inkW + 2), (maxInner - 2) / (inkH + 2));
    const rasterScale = Math.max(0.25, fitScale);

    const penLocalX = this.padding + Math.max(1, rawLeft * rasterScale) + 1;
    const baseLocalY = this.padding + Math.max(1, rawAscent * rasterScale) + 1;

    ctx.translate(cellX, cellY);
    ctx.scale(rasterScale, rasterScale);
    ctx.fillText(ch, penLocalX / rasterScale, baseLocalY / rasterScale);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.restore();

    const abl = Number.isFinite(m.actualBoundingBoxLeft) ? m.actualBoundingBoxLeft : 0;
    const abr = Number.isFinite(m.actualBoundingBoxRight) ? m.actualBoundingBoxRight : advance;
    const abAscent = m.actualBoundingBoxAscent || 0;
    const abDescent = m.actualBoundingBoxDescent || 0;
    const hasInk = ch.trim().length > 0 && abAscent + abDescent > 0.05 && abl + abr > 0.05;

    let u0;
    let v0;
    let u1;
    let v1;
    let w = 0;
    let h = 0;
    let bearingX = 0;
    let bearingY = 0;

    if (hasInk) {
      const cropX0 = Math.max(this.padding, Math.floor(penLocalX - abl * rasterScale) - 1);
      const cropY0 = Math.max(this.padding, Math.floor(baseLocalY - abAscent * rasterScale) - 1);
      const cropX1 = Math.min(this.cellSize - this.padding, Math.ceil(penLocalX + abr * rasterScale) + 1);
      const cropY1 = Math.min(this.cellSize - this.padding, Math.ceil(baseLocalY + abDescent * rasterScale) + 1);
      const cw = Math.max(1, cropX1 - cropX0);
      const chPx = Math.max(1, cropY1 - cropY0);
      const pw = this.pageSize;
      const ph = this.pageSize;
      u0 = (cellX + cropX0) / pw;
      v0 = (cellY + cropY0) / ph;
      u1 = (cellX + cropX0 + cw) / pw;
      v1 = (cellY + cropY0 + chPx) / ph;
      w = cw / rasterScale;
      h = chPx / rasterScale;
      bearingX = (cropX0 - penLocalX) / rasterScale;
      bearingY = (baseLocalY - cropY0) / rasterScale;
    } else {
      const blankU = (cellX + this.padding + 0.5) / this.pageSize;
      const blankV = (cellY + this.padding + 0.5) / this.pageSize;
      u0 = blankU;
      v0 = blankV;
      u1 = blankU;
      v1 = blankV;
    }

    const glyph = {
      char: ch,
      fontPx: spec.fontPx,
      fontWeight: spec.fontWeight,
      fontFamily: spec.fontFamily,
      u0,
      v0,
      u1,
      v1,
      w,
      h,
      advance,
      bearingX,
      bearingY,
      atlasPage: page.index,
      cellX,
      cellY,
      cellSize: this.cellSize,
      rasterScale,
      hasInk,
      version: ++this.version,
    };
    page.version += 1;
    page.rasterCells += 1;
    page.cellCount += 1;
    page.dirtyRects.push([cellX, cellY, cellX + this.cellSize, cellY + this.cellSize]);
    this.cache.set(key, glyph);
    this.stats.cacheMisses += 1;
    if (this._inPrebake) this.stats.prebakedLastKey = key;
    return glyph;
  }

  // Peek merged dirty rectangles for a page without clearing them.
  getPageDirtyRects(pageIndex) {
    const page = this.pages[pageIndex];
    if (!page || page.dirtyRects.length === 0) return [];
    return mergeRects(page.dirtyRects);
  }

  clearPageDirtyRects(pageIndex) {
    const page = this.pages[pageIndex];
    if (!page) return;
    page.dirtyRects.length = 0;
    page.fullUploadPending = false;
    page.uploadedVersion = page.version;
  }

  drainDirtyPages() {
    const dirty = [];
    for (const page of this.pages) {
      if (page.fullUploadPending || page.dirtyRects.length > 0) {
        dirty.push({
          page: page.index,
          full: page.fullUploadPending || page.uploadedVersion === 0,
          rects: page.fullUploadPending ? [] : mergeRects(page.dirtyRects),
        });
        this.clearPageDirtyRects(page.index);
      }
    }
    return dirty;
  }

  snapshot() {
    return {
      cellSize: this.cellSize,
      padding: this.padding,
      pageSize: this.pageSize,
      cols: this.cols,
      perPageCapacity: this.perPageCapacity,
      pageCount: this.pages.length,
      cachedGlyphs: this.cache.size,
      version: this.version,
      stats: { ...this.stats },
      pages: this.pages.map((p) => ({
        index: p.index,
        cellCount: p.cellCount,
        rasterCells: p.rasterCells,
        version: p.version,
        uploadedVersion: p.uploadedVersion,
      })),
    };
  }
}
