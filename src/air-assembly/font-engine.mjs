/**
 * AIR1 font engine adapter for the runtime assembly.
 *
 * Bridges the merged air-font pieces into the object shape expected by `air-runtime`:
 *   - font shaper from `audit_font_shaper.wasm` (or an injected prebuilt shaper),
 *   - metrics provider (shaper-backed when a face was opened via `fontBytes`, deterministic
 *     size-based fallback otherwise so glyph rasterization can work from platform bytes alone),
 *   - glyph atlas (`createGlyphAtlas`) filled on demand by `air-runtime` through
 *     `platform.rasterizeGlyph` + `atlas.addGlyphFromPlatform`,
 *   - `layoutText(options)` (air-font text layout), `emitGlyphQuads(options)` (air-font quads),
 *     and `measureText(text, style, extra)` for the layout engine's measure callback.
 *
 * All host access (font bytes, rasterizer, wasm) is injected; no ambient globals are read.
 */

import { createFontShaper } from '../air-font/font-shaper.mjs';
import { createGlyphAtlas, emitGlyphQuads as emitGlyphQuadsImpl } from '../air-font/glyph-atlas.mjs';
import { layoutText as layoutTextImpl } from '../air-font/text-layout.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { trackAtlasMutations } from './atlas-tracker.mjs';

export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

export function firstFontFamilyName(value) {
  if (Array.isArray(value)) return value.length > 0 ? firstFontFamilyName(value[0]) : '';
  if (typeof value !== 'string') return '';
  const first = value.split(',')[0].trim();
  return first.replace(/^['"]|['"]$/g, '').trim();
}

export function normalizeFontFamily(value, fallback = 'font') {
  const first = firstFontFamilyName(value);
  return first || fallback;
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Build a canonical font descriptor from a style-like object with defaults filled. */
export function fontDescriptorFromStyle(style, defaultFamily = 'font', defaultSizePx = 16) {
  const s = style && typeof style === 'object' ? style : {};
  const family = normalizeFontFamily(
    s.family !== undefined ? s.family : (s.fontFamily !== undefined ? s.fontFamily : s.fontFamilyName),
    defaultFamily,
  );
  const sizePx = positiveNumber(
    s.sizePx !== undefined ? s.sizePx : (s.fontSizePx !== undefined ? s.fontSizePx : (s.fontSize !== undefined ? s.fontSize : defaultSizePx)),
    defaultSizePx,
  );
  const weight = positiveNumber(
    s.weight !== undefined ? s.weight : (s.fontWeight !== undefined ? s.fontWeight : 400),
    400,
  );
  const rawStyle = typeof s.style === 'string' && s.style
    ? s.style
    : (typeof s.fontStyle === 'string' && s.fontStyle ? s.fontStyle : 'normal');
  return { family, weight, style: rawStyle, sizePx };
}

/**
 * Create the assembly font engine.
 * @param {object} options
 * @param {Uint8Array|ArrayBuffer} [options.shaperWasmBytes]
 * @param {object} [options.shaper] prebuilt AirFontShaper-compatible instance
 * @param {Uint8Array|ArrayBuffer} [options.fontBytes] optional face bytes opened in the shaper
 * @param {string} [options.fontFamily]
 * @param {number} [options.defaultFontSizePx]
 * @param {object} [options.metricsProvider] explicit override { getAdvance, getMetrics, getKern? }
 * @param {object} [options.atlas] prebuilt glyph atlas
 * @param {object} [options.atlasOptions]
 * @param {function} [options.fontGate] fail-closed guard evaluated before any text layout/emit work
 *   (the assembly uses it to block frames while host font registration is pending or failed)
 */
export function createAssemblyFontEngine(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyFontEngine: options object is required');
  }
  const defaultFamily = normalizeFontFamily(options.fontFamily, 'font');
  const defaultSizePx = positiveNumber(
    options.defaultFontSizePx !== undefined ? options.defaultFontSizePx : options.fontSizePx,
    16,
  );
  const defaultWeight = positiveNumber(options.defaultFontWeight, 400);
  const defaultStyle = typeof options.defaultFontStyle === 'string' && options.defaultFontStyle
    ? options.defaultFontStyle
    : 'normal';
  const fontGate = typeof options.fontGate === 'function' ? options.fontGate : null;
  // Families opened through this adapter (authoritative when an injected shaper has no hasFamily()).
  const openedFamilies = new Set();
  const passThroughUnknownFamily = options.passThroughUnknownFamily === true;

  let shaper = options.shaper && typeof options.shaper === 'object'
    && typeof options.shaper.getAdvance === 'function'
    && typeof options.shaper.getMetrics === 'function'
    ? options.shaper
    : null;
  let ownsShaper = false;
  if (!shaper) {
    const wasmBytes = toBytes(options.shaperWasmBytes);
    if (!wasmBytes || wasmBytes.byteLength === 0) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
        'createAssemblyFontEngine: options.shaperWasmBytes (non-empty Uint8Array) or a prebuilt options.shaper is required',
      );
    }
    try {
      shaper = createFontShaper({ wasmBytes });
      ownsShaper = true;
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SHAPER_FAILED,
        `createAssemblyFontEngine: failed to instantiate font shaper wasm: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  let faceOpened = false;
  if (options.fontBytes !== undefined && options.fontBytes !== null) {
    const fontBytes = toBytes(options.fontBytes);
    if (!fontBytes || fontBytes.byteLength === 0) {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        'createAssemblyFontEngine: options.fontBytes must be non-empty binary data',
      );
    }
    if (typeof shaper.openFace !== 'function') {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
        'createAssemblyFontEngine: supplied shaper has no openFace(fontBytes, options) method',
      );
    }
    try {
      shaper.openFace(fontBytes, {
        family: defaultFamily,
        fontSizePx: defaultSizePx,
        weight: defaultWeight,
        style: defaultStyle,
        faceIndex: nonNegInt(options.faceIndex, 0),
      });
      openedFamilies.add(defaultFamily);
      faceOpened = true;
    } catch (err) {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
        `createAssemblyFontEngine: openFace failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  let atlas = options.atlas && typeof options.atlas === 'object' ? options.atlas : null;
  if (!atlas) {
    try {
      atlas = createGlyphAtlas(options.atlasOptions && typeof options.atlasOptions === 'object' ? options.atlasOptions : {});
    } catch (err) {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyFontEngine: failed to create glyph atlas: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  // Install mutation tracking as soon as the atlas exists (idempotent for injected/prebuilt
  // atlases): the texture pipeline uses per-page tokens to gate pixel hashing and re-uploads.
  const atlasTracker = trackAtlasMutations(atlas);

  function hasRegisteredFamily(family) {
    if (!family) return false;
    if (typeof shaper.hasFamily === 'function') {
      try {
        if (shaper.hasFamily(family) === true) return true;
      } catch (_familyError) {
        // Fall through to the families actually opened through this adapter.
      }
    }
    return openedFamilies.has(family);
  }

  // Maps a requested descriptor to an open face family when possible; CSS families that were
  // never loaded fall back to the assembly's registered face so metrics stay deterministic.
  function resolveFaceSpec(face) {
    const spec = fontDescriptorFromStyle(face, defaultFamily, defaultSizePx);
    const requested = firstFontFamilyName(
      face && typeof face === 'object' ? (face.family !== undefined ? face.family : face.fontFamily) : '',
    );
    if (requested && hasRegisteredFamily(requested)) {
      return { family: requested, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
    }
    if (requested && passThroughUnknownFamily) {
      return { family: requested, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
    }
    return { family: defaultFamily, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
  }

  // Aligns the descriptor handed to host glyph rasterization with the family metrics resolved to,
  // so an unknown CSS family is rasterized from the same registered face that produced its metrics
  // (rasterizing under an unloaded CSS family name would silently substitute the fallback font).
  function resolveRasterFont(font) {
    const input = font && typeof font === 'object' ? font : {};
    if (!faceOpened) return input;
    const spec = fontDescriptorFromStyle(input, defaultFamily, defaultSizePx);
    const requested = firstFontFamilyName(
      input.family !== undefined ? input.family : input.fontFamily,
    );
    let family;
    if (requested && hasRegisteredFamily(requested)) family = requested;
    else if (requested && passThroughUnknownFamily) family = requested;
    else family = defaultFamily;
    if (input.family === family) return input;
    return { ...input, family, sizePx: input.sizePx !== undefined ? input.sizePx : spec.sizePx };
  }

  let metricsProvider;
  if (options.metricsProvider && typeof options.metricsProvider === 'object'
    && typeof options.metricsProvider.getAdvance === 'function'
    && typeof options.metricsProvider.getMetrics === 'function') {
    metricsProvider = options.metricsProvider;
  } else if (faceOpened) {
    metricsProvider = {
      hasKerning: true,
      getAdvance(face, codePoint) {
        return shaper.getAdvance(resolveFaceSpec(face), codePoint);
      },
      getKern(face, leftCodePoint, rightCodePoint) {
        if (typeof shaper.getKern !== 'function') return 0;
        const k = shaper.getKern(resolveFaceSpec(face), leftCodePoint, rightCodePoint);
        return Number.isFinite(k) ? k : 0;
      },
      getMetrics(face) {
        const m = shaper.getMetrics(resolveFaceSpec(face));
        return m && typeof m === 'object' ? { ...m } : { unitsPerEm: 1000, ascent: defaultSizePx * 0.8, descent: defaultSizePx * 0.2, lineGap: 0 };
      },
    };
  } else {
    // Deterministic size-based fallback metrics when no face bytes were provided. Declared with
    // two parameters so air-font's metric reader detects the (face, codePoint) calling convention.
    metricsProvider = {
      hasKerning: false,
      getAdvance(face, _codePoint) {
        const spec = fontDescriptorFromStyle(face, defaultFamily, defaultSizePx);
        return spec.sizePx * 0.5;
      },
      getKern(_face, _leftCodePoint, _rightCodePoint) {
        return 0;
      },
      getMetrics(face) {
        const spec = fontDescriptorFromStyle(face, defaultFamily, defaultSizePx);
        const ascent = spec.sizePx * 0.8;
        const descent = spec.sizePx * 0.2;
        return {
          unitsPerEm: 1000,
          ascent,
          descent,
          lineGap: 0,
          ascentPx: ascent,
          descentPx: descent,
          lineGapPx: 0,
          lineHeightPx: spec.sizePx,
          sizePx: spec.sizePx,
        };
      },
    };
  }

  const baseFont = Object.freeze({ family: defaultFamily, weight: defaultWeight, style: defaultStyle, sizePx: defaultSizePx });
  let disposed = false;

  function assertAlive() {
    if (disposed) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'assembly font engine has been disposed');
    }
  }

  function assertFontReady() {
    if (fontGate) fontGate();
  }

  const fontEngine = {
    family: defaultFamily,
    fontFamily: defaultFamily,
    font: baseFont,
    shaper,
    atlas,
    metricsProvider,
    get faceOpened() {
      return faceOpened;
    },
    hasRegisteredFamily,
    resolveFaceSpec,
    resolveRasterFont,
    /**
     * Runtime-facing layoutText(options) (M514 options shape). Returns `{ lines, rect, ... }`.
     */
    layoutText(options = {}) {
      assertAlive();
      assertFontReady();
      const opts = options && typeof options === 'object' ? options : {};
      const font = fontDescriptorFromStyle(opts.font, defaultFamily, defaultSizePx);
      const metrics = opts.metricsProvider && typeof opts.metricsProvider === 'object'
        ? opts.metricsProvider
        : metricsProvider;
      return layoutTextImpl({ ...opts, font, metricsProvider: metrics });
    },
    /**
     * Layout-engine measure callback: returns `{ width, height, lines:[{x,y,w,h}] }`.
     */
    measureText(text, style, extra) {
      assertAlive();
      assertFontReady();
      const raw = text === null || text === undefined ? '' : String(text);
      const s = style && typeof style === 'object' ? style : {};
      const font = fontDescriptorFromStyle(s, defaultFamily, defaultSizePx);
      const rawLineHeight = Number(s.lineHeight);
      const lineHeightPx = Number.isFinite(rawLineHeight) && rawLineHeight > 0
        ? rawLineHeight
        : font.sizePx * 1.2;
      const letterSpacing = Number(s.letterSpacing);
      const opts = {
        text: raw,
        font,
        metricsProvider,
        letterSpacing: Number.isFinite(letterSpacing) ? letterSpacing : 0,
        lineHeightPx,
        whiteSpace: s.whiteSpace === undefined || s.whiteSpace === null ? 'normal' : s.whiteSpace,
        textAlign: s.textAlign === undefined || s.textAlign === null ? 'left' : s.textAlign,
        textTransform: s.textTransform === undefined || s.textTransform === null ? 'none' : s.textTransform,
      };
      const extraObj = extra && typeof extra === 'object' ? extra : null;
      if (extraObj) {
        const maxWidth = Number(extraObj.maxWidth !== undefined ? extraObj.maxWidth : extraObj.width);
        if (Number.isFinite(maxWidth) && maxWidth > 0) opts.maxWidth = maxWidth;
      }
      const result = layoutTextImpl(opts);
      const width = Number.isFinite(result.width) ? Math.max(0, result.width) : 0;
      const height = Number.isFinite(result.height) ? Math.max(0, result.height) : 0;
      const lines = (Array.isArray(result.lines) ? result.lines : []).map((line) => ({
        x: Number.isFinite(line.x) ? line.x : 0,
        y: Number.isFinite(line.y) ? line.y : 0,
        w: Math.max(0, Number.isFinite(line.width) ? line.width : 0),
        h: Math.max(0, Number.isFinite(line.height) ? line.height : lineHeightPx),
      }));
      return { width, height, lines };
    },
    /**
     * Runtime-facing emitGlyphQuads(options) delegating to air-font with the shared atlas.
     */
    emitGlyphQuads(options = {}) {
      assertAlive();
      assertFontReady();
      const opts = options && typeof options === 'object' ? { ...options } : {};
      if (!opts.atlas) opts.atlas = atlas;
      if (!opts.font) opts.font = fontDescriptorFromStyle(null, defaultFamily, defaultSizePx);
      return emitGlyphQuadsImpl(opts);
    },
    getStats() {
      const atlasStats = atlas && typeof atlas.getStats === 'function' ? atlas.getStats() : null;
      return {
        family: defaultFamily,
        faceOpened,
        openedFamilies: [...openedFamilies],
        disposed,
        glyphCount: atlasStats ? atlasStats.glyphCount : 0,
        atlas: atlasStats,
        atlasGeneration: atlasTracker ? atlasTracker.generation : 0,
      };
    },
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      if (atlas && typeof atlas.clear === 'function') {
        try {
          atlas.clear();
        } catch (_clearError) {
          // Best-effort cleanup.
        }
      }
      if (ownsShaper && typeof shaper.dispose === 'function') {
        try {
          shaper.dispose();
        } catch (_shaperError) {
          // Best-effort cleanup.
        }
      }
      return { disposed: true, alreadyDisposed: false };
    },
  };
  return fontEngine;
}

export default createAssemblyFontEngine;
