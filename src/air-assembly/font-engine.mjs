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
 * Multi-face mode (`options.fontFaces` / `options.fontFamilies`, see font-faces.mjs):
 *   - every face descriptor is opened in the shaper (`openFace(bytes, { family, weight, style,
 *     faceIndex })`) and listed in `loadTargets` for host `platform.loadFont(family, bytes)`
 *     registration (the assembly awaits each family before releasing frames);
 *   - face selection follows `matchFontFace` / `resolveChain` from air-font-stack; the configured
 *     fallback chain is appended after the requested CSS family list;
 *   - `metricsProvider.getAdvance/getKern` pick the first chain face covering the code point
 *     (built-in cmap coverage; unknown coverage falls back to the chain head), and `getMetrics`
 *     reports the primary chain face; `resolveRasterFont(font, codePoint)` routes glyph
 *     rasterization to the covering face's family so CJK text can fall back to a separate face;
 *   - layout/metrics descriptors preserve the complete CSS family list (`layoutFontSpec` accepts
 *     `fontFamilyList` / `familyList` / `fontFamilyCss`, the `fontFamilyStrId` hook, or a comma /
 *     array family list, and emits `family` = canonical list string with `familyList` names;
 *     `firstFontFamilyName` / `normalizeFontFamily` remain single-name helpers) so layoutText,
 *     measureText and rasterization all see the complete requested chain;
 *   - limits: no complex shaping (GSUB), no lazy byte loading, and host `platform.loadFont` has
 *     no weight/style parameters (see font-faces.mjs header).
 *
 * All host access (font bytes, rasterizer, wasm) is injected; no ambient globals are read.
 */

import { createFontShaper } from '../air-font/font-shaper.mjs';
import { createGlyphAtlas, emitGlyphQuads as emitGlyphQuadsImpl } from '../air-font/glyph-atlas.mjs';
import { layoutText as layoutTextImpl } from '../air-font/text-layout.mjs';
import { parseFontFamilyList } from '../air-font-stack/index.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { trackAtlasMutations } from './atlas-tracker.mjs';
import { createMultiFaceResolver, normalizeFontFaceOptions } from './font-faces.mjs';

export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function parseCssFirstFamilyName(trimmed) {
  try {
    const parsed = parseFontFamilyList(trimmed);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed[0];
  } catch (_parseError) {
    // Caller falls back to its own lenient handling.
  }
  return null;
}

// Array entries are literal family names (a comma inside an entry is part of the name, e.g. a quoted
// CSS family produced by render-plan); strip one matching quote pair through the CSS parser when present.
function literalFamilyName(entry) {
  if (typeof entry !== 'string') return '';
  const trimmed = entry.trim();
  if (trimmed.length === 0) return '';
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length >= 2 && trimmed[trimmed.length - 1] === quote) {
    const parsed = parseCssFirstFamilyName(trimmed);
    if (parsed !== null) return parsed;
  }
  return trimmed;
}

export function firstFontFamilyName(value) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const name = literalFamilyName(entry);
      if (name) return name;
    }
    return '';
  }
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = parseCssFirstFamilyName(trimmed);
  if (parsed !== null) return parsed;
  const first = trimmed.split(',')[0].trim();
  return first.replace(/^['"]|['"]$/g, '').trim();
}

export function normalizeFontFamily(value, fallback = 'font') {
  const first = firstFontFamilyName(value);
  return first || fallback;
}

function quoteFamilyForCss(name) {
  const value = String(name).trim();
  if (/^[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*(?: [A-Za-z0-9_\u00A0-\uFFFF-]+)*$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Normalize a CSS font-family string / name array into `{ names, css }` (ordered names plus the
// canonical complete CSS list string), or null when no family name is present.
export function parseFamilyListInput(value) {
  if (Array.isArray(value)) {
    const names = [];
    for (const item of value) {
      const name = literalFamilyName(item);
      if (name) names.push(name);
    }
    if (names.length === 0) return null;
    return { names, css: names.map(quoteFamilyForCss).join(', ') };
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = parseFontFamilyList(trimmed);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const names = parsed.slice();
      return { names, css: names.map(quoteFamilyForCss).join(', ') };
    }
  } catch (_parseError) {
    // Fall through to the lenient first-name helper.
  }
  const first = firstFontFamilyName(trimmed);
  if (!first) return null;
  return { names: [first], css: quoteFamilyForCss(first) };
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Build a canonical font descriptor from a style-like object with defaults filled. `family` stays the
 * single primary family (compat), while `familyList` / `familyCss` carry the complete CSS list when
 * the source declares one (full-list fields `fontFamilyList` / `familyList` / `fontFamilyCss` win over
 * `family` / `fontFamily`).
 */
export function fontDescriptorFromStyle(style, defaultFamily = 'font', defaultSizePx = 16) {
  const s = style && typeof style === 'object' ? style : {};
  let rawFamily;
  if (Array.isArray(s.fontFamilyList) && s.fontFamilyList.length > 0) rawFamily = s.fontFamilyList;
  else if (Array.isArray(s.familyList) && s.familyList.length > 0) rawFamily = s.familyList;
  else if (typeof s.fontFamilyCss === 'string' && s.fontFamilyCss.trim() !== '') rawFamily = s.fontFamilyCss;
  else if (typeof s.familyCss === 'string' && s.familyCss.trim() !== '') rawFamily = s.familyCss;
  else rawFamily = s.family !== undefined ? s.family : (s.fontFamily !== undefined ? s.fontFamily : s.fontFamilyName);
  const parsedFamily = parseFamilyListInput(rawFamily);
  const family = parsedFamily ? parsedFamily.names[0] : defaultFamily;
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
  return {
    family,
    familyList: parsedFamily ? parsedFamily.names.slice() : null,
    familyCss: parsedFamily ? parsedFamily.css : null,
    weight,
    style: rawStyle,
    sizePx,
  };
}

/**
 * Create the assembly font engine.
 * @param {object} options
 * @param {Uint8Array|ArrayBuffer} [options.shaperWasmBytes]
 * @param {object} [options.shaper] prebuilt AirFontShaper-compatible instance
 * @param {Uint8Array|ArrayBuffer} [options.fontBytes] optional face bytes opened in the shaper
 * @param {Array<object>} [options.fontFaces] multi-face descriptors `{ family, bytes, weight?, style?, faceIndex? }`
 * @param {Array<string|string[]|object>} [options.fontFamilies] fallback chain descriptors
 * @param {string} [options.fontFamily]
 * @param {number} [options.defaultFontSizePx]
 * @param {object} [options.metricsProvider] explicit override { getAdvance, getMetrics, getKern? }
 * @param {function} [options.resolveFontFamilyList] StyleResolver font-family intern lookup
 *   `(ref) => raw CSS font-family string | null`; lets style records carrying `fontFamilyStrId`
 *   resolve their complete family list
 * @param {object} [options.atlas] prebuilt glyph atlas
 * @param {object} [options.atlasOptions]
 * @param {function} [options.fontGate] fail-closed guard evaluated before any text layout/emit work
 *   (the assembly uses it to block frames while host font registration is pending or failed)
 */
export function createAssemblyFontEngine(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyFontEngine: options object is required');
  }
  const defaultSizePx = positiveNumber(
    options.defaultFontSizePx !== undefined ? options.defaultFontSizePx : options.fontSizePx,
    16,
  );
  const defaultWeight = positiveNumber(options.defaultFontWeight, 400);
  const defaultStyle = typeof options.defaultFontStyle === 'string' && options.defaultFontStyle
    ? options.defaultFontStyle
    : 'normal';
  const fontGate = typeof options.fontGate === 'function' ? options.fontGate : null;
  const resolveFontFamilyList = typeof options.resolveFontFamilyList === 'function'
    ? options.resolveFontFamilyList
    : null;
  // Families opened through this adapter (authoritative when an injected shaper has no hasFamily()).
  const openedFamilies = new Set();
  const passThroughUnknownFamily = options.passThroughUnknownFamily === true;

  // Multi-face mode is opt-in: no fontFaces/fontFamilies option keeps the legacy single-face path
  // byte-compatible (same openFace call, same metrics fallback, same resolveRasterFont rules).
  const multiFace = normalizeFontFaceOptions({
    fontFaces: options.fontFaces,
    fontFamilies: options.fontFamilies,
    fontBytes: options.fontBytes,
    fontFamily: options.fontFamily,
    defaultFontSizePx: defaultSizePx,
    defaultFontWeight: defaultWeight,
    defaultFontStyle: defaultStyle,
    faceIndex: options.faceIndex,
  });
  const defaultFamily = multiFace ? multiFace.defaultFamily : normalizeFontFamily(options.fontFamily, 'font');
  const loadTargets = [];
  let multiResolver = null;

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
  if (multiFace) {
    if (typeof shaper.openFace !== 'function') {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
        'createAssemblyFontEngine: supplied shaper has no openFace(fontBytes, options) method',
      );
    }
    for (let i = 0; i < multiFace.faces.length; i += 1) {
      const face = multiFace.faces[i];
      try {
        shaper.openFace(face.bytes, {
          family: face.family,
          fontSizePx: face.sizePx,
          weight: face.weight,
          style: face.style,
          faceIndex: face.faceIndex,
        });
      } catch (err) {
        if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
          `createAssemblyFontEngine: openFace failed for family "${face.family}" (weight ${face.weight}, style ${face.style}): ${errorMessage(err)}`,
          { cause: err },
        );
      }
      openedFamilies.add(face.family);
      faceOpened = true;
      loadTargets.push({
        family: face.family,
        weight: face.weight,
        style: face.style,
        faceIndex: face.faceIndex,
        bytes: face.bytes,
      });
    }
    multiResolver = createMultiFaceResolver(multiFace);
  } else if (options.fontBytes !== undefined && options.fontBytes !== null) {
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
      loadTargets.push({
        family: defaultFamily,
        weight: defaultWeight,
        style: defaultStyle,
        faceIndex: nonNegInt(options.faceIndex, 0),
        bytes: fontBytes,
      });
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

  function rawFaceFamily(face) {
    if (!face || typeof face !== 'object') return undefined;
    if (face.family !== undefined && face.family !== null) return face.family;
    if (face.fontFamily !== undefined && face.fontFamily !== null) return face.fontFamily;
    return undefined;
  }

  // Style records produced by air-style carry `fontFamilyStrId` referring to the resolver's
  // interned CSS font-family declaration (which may list several families). Prefer the complete
  // list from explicit normalized fields / the interned declaration over a single family name.
  function familyListInputOf(fontLike) {
    if (!fontLike || typeof fontLike !== 'object') return undefined;
    if (Array.isArray(fontLike.fontFamilyList) && fontLike.fontFamilyList.length > 0) return fontLike.fontFamilyList;
    if (Array.isArray(fontLike.familyList) && fontLike.familyList.length > 0) return fontLike.familyList;
    if (typeof fontLike.fontFamilyCss === 'string' && fontLike.fontFamilyCss.trim() !== '') return fontLike.fontFamilyCss.trim();
    if (typeof fontLike.familyCss === 'string' && fontLike.familyCss.trim() !== '') return fontLike.familyCss.trim();
    if (resolveFontFamilyList) {
      const ref = fontLike.fontFamilyStrId;
      if (ref !== undefined && ref !== null && ref !== 0xffffffff) {
        try {
          const raw = resolveFontFamilyList(ref);
          if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
        } catch (_familyListError) {
          // Fall through to the descriptor's own family field.
        }
      }
    }
    return rawFaceFamily(fontLike);
  }

  function normalizeFaceCodePoint(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x10ffff) return value;
    if (typeof value === 'string' && value.length > 0) {
      const cp = value.codePointAt(0);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return cp;
    }
    return null;
  }

  function fontIdOfFace(face) {
    if (!face || typeof face !== 'object') return null;
    const family = face.family !== undefined && face.family !== null ? String(face.family)
      : (face.fontFamily !== undefined && face.fontFamily !== null ? String(face.fontFamily) : '');
    const weight = face.weight !== undefined && face.weight !== null ? face.weight : 400;
    const style = face.style !== undefined && face.style !== null ? String(face.style) : 'normal';
    const faceIndex = face.faceIndex !== undefined && face.faceIndex !== null ? face.faceIndex : 0;
    return `${family}|${weight}|${style}|${faceIndex}`;
  }

  function chosenFaceFor(face, codePoint, chain) {
    const cp = normalizeFaceCodePoint(codePoint);
    if (cp === null) return null;
    const picked = multiResolver.pickCovering(chain, cp);
    if (picked !== null && picked !== undefined) {
      return { face: picked, covered: multiResolver.coverageOf(picked, cp) !== false };
    }
    return { face: chain[0] ?? null, covered: false };
  }

  // Resolves the chain of registered faces for a font descriptor (requested family list first,
  // configured fallback chain appended). Multi-face mode only.
  function multiChainFor(font) {
    const spec = fontDescriptorFromStyle(font, defaultFamily, defaultSizePx);
    const rawFamily = familyListInputOf(font);
    const chain = multiResolver.chainFor(
      rawFamily !== undefined ? rawFamily : spec.family,
      spec.weight,
      spec.style,
    );
    return { spec, chain };
  }

  // Maps a requested descriptor to an open face family when possible; CSS families that were
  // never loaded fall back to the assembly's registered face so metrics stay deterministic.
  function resolveFaceSpec(face) {
    const spec = fontDescriptorFromStyle(face, defaultFamily, defaultSizePx);
    const rawFamily = familyListInputOf(face);
    const requested = firstFontFamilyName(rawFamily !== undefined ? rawFamily : '');
    if (multiResolver) {
      const chain = multiResolver.chainFor(
        rawFamily !== undefined ? rawFamily : spec.family,
        spec.weight,
        spec.style,
      );
      if (chain.length > 0) return multiResolver.descriptorOf(chain[0], spec.sizePx);
      if (requested && passThroughUnknownFamily) {
        return { family: requested, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
      }
      return { family: defaultFamily, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
    }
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
  // In multi-face mode the code point selects the first chain face covering it (CJK fallback).
  // Without an opened face (size-based fallback metrics) the host rasterizer still receives a single
  // first family name rather than a quoted full CSS list, which canvas font strings would treat as one
  // non-existent family name.
  function resolveRasterFont(font, codePoint) {
    const input = font && typeof font === 'object' ? font : {};
    const spec = fontDescriptorFromStyle(input, defaultFamily, defaultSizePx);
    const rawFamily = familyListInputOf(input);
    const requested = firstFontFamilyName(rawFamily !== undefined ? rawFamily : '');
    if (!faceOpened) {
      if (!requested || input.family === requested) return input;
      return { ...input, family: requested };
    }
    if (multiResolver) {
      const chain = multiResolver.chainFor(rawFamily !== undefined ? rawFamily : spec.family, spec.weight, spec.style);
      if (chain.length === 0) {
        if (requested && passThroughUnknownFamily) {
          if (input.family === requested) return input;
          return { ...input, family: requested, sizePx: input.sizePx !== undefined ? input.sizePx : spec.sizePx };
        }
        if (input.family === defaultFamily) return input;
        return { ...input, family: defaultFamily, sizePx: input.sizePx !== undefined ? input.sizePx : spec.sizePx };
      }
      const chosen = codePoint !== undefined && codePoint !== null
        ? (multiResolver.pickCovering(chain, codePoint) || chain[0])
        : chain[0];
      const inputWeight = input.weight !== undefined && input.weight !== null ? Number(input.weight) : 400;
      const inputStyle = typeof input.style === 'string' && input.style ? input.style.toLowerCase() : 'normal';
      if (input.family === chosen.family && inputWeight === chosen.weight && inputStyle === chosen.style) {
        return input;
      }
      return {
        ...input,
        family: chosen.family,
        weight: chosen.weight,
        style: chosen.style,
        sizePx: input.sizePx !== undefined ? input.sizePx : spec.sizePx,
      };
    }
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
  } else if (multiResolver) {
    metricsProvider = {
      hasKerning: true,
      getAdvance(face, codePoint) {
        const { spec, chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        const chosen = (cp !== null ? multiResolver.pickCovering(chain, cp) : null) || chain[0] || null;
        if (!chosen) return shaper.getAdvance(resolveFaceSpec(face), codePoint);
        return shaper.getAdvance(multiResolver.descriptorOf(chosen, spec.sizePx), codePoint);
      },
      getAdvanceForCodePoint(face, codePoint) {
        const { spec, chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp === null || chain.length === 0) {
          const advance = shaper.getAdvance(resolveFaceSpec(face), codePoint);
          const descriptor = resolveFaceSpec(face);
          return { codePoint, advance, face: descriptor.family, fontId: fontIdOfFace(descriptor), covered: false };
        }
        const choice = chosenFaceFor(face, cp, chain);
        const chosen = choice ? choice.face : null;
        const covered = choice ? choice.covered : false;
        const advance = chosen
          ? shaper.getAdvance(multiResolver.descriptorOf(chosen, spec.sizePx), cp)
          : shaper.getAdvance(resolveFaceSpec(face), codePoint);
        const handle = chosen ?? resolveFaceSpec(face);
        return {
          codePoint: cp,
          advance,
          face: chosen ? chosen.family : handle.family,
          fontId: fontIdOfFace(chosen ?? handle),
          covered,
        };
      },
      resolveForCodePoint(face, codePoint) {
        const { chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp === null || chain.length === 0) {
          const descriptor = resolveFaceSpec(face);
          return { codePoint, face: descriptor.family, fontId: fontIdOfFace(descriptor), covered: false };
        }
        const choice = chosenFaceFor(face, cp, chain);
        const chosen = choice ? choice.face : null;
        const handle = chosen ?? resolveFaceSpec(face);
        return {
          codePoint: cp,
          face: chosen ? chosen.family : handle.family,
          fontId: fontIdOfFace(chosen ?? handle),
          covered: choice ? choice.covered : false,
        };
      },
      getFontId(face, codePoint) {
        const { chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp === null || chain.length === 0) return fontIdOfFace(resolveFaceSpec(face));
        const choice = chosenFaceFor(face, cp, chain);
        return fontIdOfFace(choice ? choice.face : resolveFaceSpec(face));
      },
      getKern(face, leftCodePoint, rightCodePoint) {
        if (typeof shaper.getKern !== 'function') return 0;
        const { spec, chain } = multiChainFor(face);
        if (chain.length === 0) {
          const k = shaper.getKern(resolveFaceSpec(face), leftCodePoint, rightCodePoint);
          return Number.isFinite(k) ? k : 0;
        }
        const leftCp = normalizeFaceCodePoint(leftCodePoint);
        const rightCp = normalizeFaceCodePoint(rightCodePoint);
        const leftFace = (leftCp !== null ? multiResolver.pickCovering(chain, leftCp) : null) || chain[0];
        if (rightCp !== null) {
          const rightFace = multiResolver.pickCovering([leftFace], rightCp);
          if (rightFace !== leftFace) return 0;
        }
        const k = shaper.getKern(multiResolver.descriptorOf(leftFace, spec.sizePx), leftCodePoint, rightCodePoint);
        return Number.isFinite(k) ? k : 0;
      },
      getMetrics(face) {
        const { spec, chain } = multiChainFor(face);
        const m = chain.length > 0
          ? shaper.getMetrics(multiResolver.descriptorOf(chain[0], spec.sizePx))
          : shaper.getMetrics(resolveFaceSpec(face));
        return m && typeof m === 'object' ? { ...m } : { unitsPerEm: 1000, ascent: defaultSizePx * 0.8, descent: defaultSizePx * 0.2, lineGap: 0 };
      },
    };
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

  // Preserve the complete CSS family list on every descriptor handed to air-font's layout/metric
  // reader so multi-family chains reach metrics providers and per-code-point fallback from direct
  // list calls too. `family` carries the canonical list string (single names unchanged); `familyName`
  // keeps the first family for single-name helpers/fallbacks and `familyList` the ordered names.
  function layoutFontSpec(fontInput) {
    const spec = fontDescriptorFromStyle(fontInput, defaultFamily, defaultSizePx);
    const raw = familyListInputOf(fontInput);
    const parsed = parseFamilyListInput(raw);
    if (parsed && parsed.names.length > 0) {
      return {
        ...spec,
        family: parsed.css,
        familyName: parsed.names[0],
        familyList: parsed.names.slice(),
        familyCss: parsed.css,
      };
    }
    return spec;
  }

  function publicFaceInfo(face) {
    return {
      family: face.family,
      weight: face.weight,
      style: face.style,
      faceIndex: face.faceIndex,
      byteLength: face.bytes.byteLength,
    };
  }

  const fontEngine = {
    family: defaultFamily,
    fontFamily: defaultFamily,
    font: baseFont,
    shaper,
    atlas,
    metricsProvider,
    loadTargets: loadTargets.map((target) => ({ ...target })),
    faces: multiFace ? multiFace.faces.map(publicFaceInfo) : [],
    fallbackFamilies: multiFace ? multiFace.fallbackFamilies.slice() : [],
    get faceOpened() {
      return faceOpened;
    },
    get multiFace() {
      return Boolean(multiResolver);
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
      const font = layoutFontSpec(opts.font);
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
      const font = layoutFontSpec(s);
      const fontSizePx = fontDescriptorFromStyle(s, defaultFamily, defaultSizePx).sizePx;
      const rawLineHeight = Number(s.lineHeight);
      const lineHeightPx = Number.isFinite(rawLineHeight) && rawLineHeight > 0
        ? rawLineHeight
        : fontSizePx * 1.2;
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
        faces: multiFace ? multiFace.faces.map(publicFaceInfo) : [],
        fallbackFamilies: multiFace ? multiFace.fallbackFamilies.slice() : [],
        fontStack: multiResolver
          ? { faceCount: multiResolver.size, defaultChain: multiResolver.defaultChainNames.slice(), perCodePointFallback: true }
          : null,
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
