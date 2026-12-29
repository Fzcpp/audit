// Draw-plan / instance projection for M35 mountIR prototype (pure ESM, Node + browser).
// Pure geometry helpers for mountIR presets (Phase F F-6c: the MountDrawPlan
// runtime-update class was removed with src/runtime; only the pure
// geometry/projection helpers remain for tools/m1 visual-evidence capture).
//

import {
  V_STRIDE,
  V_FLOATS,
  V_OFFSETS,
  PRIM_MODE,
  packFillInstance,
  packRingInstance,
  packGradientInstance,
  makeBatchKey,
  snapFillRect,
  normalizeRadii,
  normalizeColor,
  computeRingGeometry,
  frameRect,
  primParam,
  IDENTITY_LINEAR,
} from './batch/instance-layout.mjs';
import { InstancePool } from './batch/instance-pool.mjs';
import { PRIM_MODE_GLYPH } from './shaders.mjs';
import {
  glyphSlotIndex,
  encodeAtlasGlyphIndex,
  decodeAtlasGlyphIndex,
  ensureNativeGlyphPages,
  nativeGlyphPageForFontSize,
  ATLAS_PAGE_SLOTS,
} from './text-atlas.mjs';

export const PROGRAM_KIND = Object.freeze({ VECTOR: 0, TEXT: 1 });
export const DEFAULT_UPLOAD_MERGE_GAP_BYTES = 32;

export function coalesceUploadRanges(ranges, maxGapBytes = DEFAULT_UPLOAD_MERGE_GAP_BYTES) {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const sorted = ranges
    .map((r) => ({ byteOffset: r.byteOffset, byteLength: r.byteLength }))
    .sort((a, b) => a.byteOffset - b.byteOffset);
  const out = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = out[out.length - 1];
    const next = sorted[i];
    const prevEnd = prev.byteOffset + prev.byteLength;
    if (next.byteOffset - prevEnd <= maxGapBytes) {
      const newEnd = Math.max(prevEnd, next.byteOffset + next.byteLength);
      prev.byteLength = newEnd - prev.byteOffset;
    } else {
      out.push({ ...next });
    }
  }
  return out;
}

const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;
const COLOR_FLOAT = V_OFFSETS.COLOR / 4;
const TRANS_FLOAT = V_OFFSETS.MAT_T_OPACITY_PRIM / 4;
const PRIM_FLOAT = TRANS_FLOAT + 3;
const OPACITY_FLOAT = TRANS_FLOAT + 2;
const PARAM_W_FLOAT = V_OFFSETS.HOLE_COV_PARAM / 4 + 3;

function assertPoolByteRange(byteOffset, byteLength) {
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % 4 !== 0) {
    throw new RangeError(`byteOffset must be non-negative multiple of 4: ${byteOffset}`);
  }
  if (!Number.isInteger(byteLength) || byteLength <= 0 || byteLength % 4 !== 0) {
    throw new RangeError(`byteLength must be positive multiple of 4: ${byteLength}`);
  }
}

const R01_FLOAT = V_OFFSETS.R01 / 4;
const R23_FLOAT = V_OFFSETS.R23 / 4;
const INSETS_FLOAT = V_OFFSETS.INSETS / 4;
const HR01_FLOAT = V_OFFSETS.HR01 / 4;
const HR23_FLOAT = V_OFFSETS.HR23 / 4;
const HOLE_FLOAT = V_OFFSETS.HOLE_COV_PARAM / 4;

function writeGlyphInstanceAt(out, base, quadRect, color, opacity, glyphIndex) {
  out.fill(0, base, base + V_FLOATS);
  out[base] = quadRect[0];
  out[base + 1] = quadRect[1];
  out[base + 2] = quadRect[2];
  out[base + 3] = quadRect[3];
  out[base + 4] = 1;
  out[base + 7] = 1;
  out[base + OPACITY_FLOAT] = opacity;
  out[base + PRIM_FLOAT] = PRIM_MODE_GLYPH;
  out[base + COLOR_FLOAT] = color[0];
  out[base + COLOR_FLOAT + 1] = color[1];
  out[base + COLOR_FLOAT + 2] = color[2];
  out[base + COLOR_FLOAT + 3] = color[3];
  out[base + HOLE_FLOAT] = 0;
  out[base + HOLE_FLOAT + 1] = 0;
  out[base + HOLE_FLOAT + 2] = 1;
  out[base + HOLE_FLOAT + 3] = 0;
  out[base + AUX0_FLOAT] = glyphIndex;
}

function buildGlyphInstance({ quadRect, color, opacity, glyphIndex }) {
  const inst = new Float32Array(V_FLOATS);
  writeGlyphInstanceAt(inst, 0, quadRect, color, opacity, glyphIndex);
  return inst;
}

function writeInstanceHeaderAt(out, base, box, opacity, primMode) {
  out[base] = box[0];
  out[base + 1] = box[1];
  out[base + 2] = box[2];
  out[base + 3] = box[3];
  out[base + 4] = IDENTITY_LINEAR[0];
  out[base + 5] = IDENTITY_LINEAR[1];
  out[base + 6] = IDENTITY_LINEAR[2];
  out[base + 7] = IDENTITY_LINEAR[3];
  out[base + OPACITY_FLOAT] = opacity;
  out[base + PRIM_FLOAT] = primParam(primMode, 0);
}

function writeRadiiAt(out, base, floatOffset, first, second) {
  const at = base + floatOffset;
  out[at] = first[0];
  out[at + 1] = first[1];
  out[at + 2] = second[0];
  out[at + 3] = second[1];
}

function writeColorAt(out, base, rgba) {
  out[base + COLOR_FLOAT] = rgba[0];
  out[base + COLOR_FLOAT + 1] = rgba[1];
  out[base + COLOR_FLOAT + 2] = rgba[2];
  out[base + COLOR_FLOAT + 3] = rgba[3];
}

function resolveRgba(color, label) {
  if (Array.isArray(color) && color.length === 4) {
    const c0 = color[0];
    const c1 = color[1];
    const c2 = color[2];
    const c3 = color[3];
    if (typeof c0 === 'number' && Number.isFinite(c0)
      && typeof c1 === 'number' && Number.isFinite(c1)
      && typeof c2 === 'number' && Number.isFinite(c2)
      && typeof c3 === 'number' && Number.isFinite(c3)) {
      return color;
    }
  }
  return normalizeColor(color, label);
}

function writeResolvedRadiiAt(out, base, radii) {
  if (typeof radii === 'number') {
    if (Number.isFinite(radii)) {
      const r = radii > 0 ? radii : 0;
      const at = base + R01_FLOAT;
      out[at] = r;
      out[at + 1] = r;
      out[at + 2] = r;
      out[at + 3] = r;
      out[at + 4] = r;
      out[at + 5] = r;
      out[at + 6] = r;
      out[at + 7] = r;
      return;
    }
    normalizeRadii(radii);
    return;
  }
  if (Array.isArray(radii) && radii.length === 8) {
    let numeric = true;
    for (let i = 0; i < 8; i += 1) {
      if (typeof radii[i] !== 'number') { numeric = false; break; }
    }
    if (numeric) {
      const at = base + R01_FLOAT;
      for (let i = 0; i < 8; i += 1) out[at + i] = radii[i];
      return;
    }
  }
  if (Array.isArray(radii) && radii.length === 4) {
    let flat = null;
    let ok = true;
    for (let i = 0; i < 4; i += 1) {
      const entry = radii[i];
      if (typeof entry === 'number') {
        if (!Number.isFinite(entry)) { ok = false; break; }
        if (!flat) flat = new Array(8);
        flat[i * 2] = entry;
        flat[i * 2 + 1] = entry;
      } else if (Array.isArray(entry) && entry.length === 2) {
        if (typeof entry[0] !== 'number' || !Number.isFinite(entry[0]) || typeof entry[1] !== 'number' || !Number.isFinite(entry[1])) { ok = false; break; }
        if (!flat) flat = new Array(8);
        flat[i * 2] = entry[0];
        flat[i * 2 + 1] = entry[1];
      } else {
        ok = false;
        break;
      }
    }
    if (ok && flat) {
      const at = base + R01_FLOAT;
      for (let i = 0; i < 8; i += 1) out[at + i] = flat[i];
      return;
    }
  }
  const pairs = normalizeRadii(radii);
  writeRadiiAt(out, base, R01_FLOAT, pairs[0], pairs[1]);
  writeRadiiAt(out, base, R23_FLOAT, pairs[2], pairs[3]);
}

function writeFillInstanceAt(out, base, { rect, radii = 0, color, opacity = 1, covPow = 1, axisAligned = true }) {
  let box = null;
  if (axisAligned === false && rect && rect.length === 4) {
    const x = rect[0];
    const y = rect[1];
    const w = rect[2];
    const h = rect[3];
    if (typeof x === 'number' && Number.isFinite(x)
      && typeof y === 'number' && Number.isFinite(y)
      && typeof w === 'number' && Number.isFinite(w)
      && typeof h === 'number' && Number.isFinite(h)) {
      box = [x, y, x + w, y + h];
    }
  }
  if (!box) box = snapFillRect(rect, radii, axisAligned).box;
  out.fill(0, base, base + V_FLOATS);
  writeInstanceHeaderAt(out, base, box, opacity, PRIM_MODE.FILL);
  writeResolvedRadiiAt(out, base, radii);
  writeColorAt(out, base, resolveRgba(color));
  out[base + HOLE_FLOAT] = 0;
  out[base + HOLE_FLOAT + 1] = 0;
  out[base + HOLE_FLOAT + 2] = covPow;
  out[base + HOLE_FLOAT + 3] = 0;
}

function writeRingInstanceAt(out, base, { rect, radii = 0, color, insets = 0, opacity = 1 }) {
  const pairs = normalizeRadii(radii);
  const rgba = normalizeColor(color);
  const ring = computeRingGeometry(rect, pairs, insets);
  const box = frameRect(rect);
  out.fill(0, base, base + V_FLOATS);
  writeInstanceHeaderAt(out, base, box, opacity, PRIM_MODE.RING);
  writeColorAt(out, base, rgba);
  writeRadiiAt(out, base, R01_FLOAT, pairs[0], pairs[1]);
  writeRadiiAt(out, base, R23_FLOAT, pairs[2], pairs[3]);
  for (let i = 0; i < 4; i += 1) out[base + INSETS_FLOAT + i] = ring.insets[i];
  writeRadiiAt(out, base, HR01_FLOAT, ring.holeRadii[0], ring.holeRadii[1]);
  writeRadiiAt(out, base, HR23_FLOAT, ring.holeRadii[2], ring.holeRadii[3]);
  out[base + HOLE_FLOAT] = ring.holeOffset[0];
  out[base + HOLE_FLOAT + 1] = ring.holeOffset[1];
  out[base + HOLE_FLOAT + 2] = 1;
  out[base + HOLE_FLOAT + 3] = 0;
}

function writeGradientInstanceAt(out, base, { rect, radii = 0, paramRow, opacity = 1, color }) {
  if (!Number.isInteger(paramRow) || paramRow < 0) throw new RangeError(`paramRow must be a non-negative integer, got ${paramRow}`);
  const pairs = normalizeRadii(radii);
  const rgba = normalizeColor(color, 'gradient color');
  const box = frameRect(rect);
  out.fill(0, base, base + V_FLOATS);
  writeInstanceHeaderAt(out, base, box, opacity, PRIM_MODE.GRADIENT);
  writeColorAt(out, base, rgba);
  writeRadiiAt(out, base, R01_FLOAT, pairs[0], pairs[1]);
  writeRadiiAt(out, base, R23_FLOAT, pairs[2], pairs[3]);
  out[base + HOLE_FLOAT] = 0;
  out[base + HOLE_FLOAT + 1] = 0;
  out[base + HOLE_FLOAT + 2] = 1;
  out[base + HOLE_FLOAT + 3] = paramRow;
}

// M315: Chrome paints DOM text with its alphabetic baseline on integer CSS pixels
// (measured on Chrome 159 at DPR1 and DPR2: baseline shifts occur in whole CSS-px
// steps at half-CSS thresholds; canvas 2D bakes glyphs the same way, so the atlas
// baseline sits at Math.round(cellH/2 + fontSize*0.35) = 53). The glyph shader maps
// atlas texel centers [0.5, cellH-0.5] across the quad height, so a quad of height
// quadH renders the atlas baseline glyphQuadBaselineOffset(quadH) below its top.
// For the same slot geometry to paint on the DOM's integer CSS baseline, the quad
// top stays an integer CSS px (designStartY plus the rounded snap shift; out-of-scope
// layout/oracle contracts keep an integer startY) and the quad height absorbs the
// fractional remainder: startY + glyphQuadBaselineOffset(quadH) === baselineY exactly.
export function computeGlyphQuadSnap({ designStartY, fontSize, designQuadH, glyphMetrics }) {
  const cellH = glyphMetrics && glyphMetrics.cellH;
  const fontPx = glyphMetrics && glyphMetrics.fontSize;
  const ok = cellH > 1 && fontPx > 0 && fontSize > 0
    && Number.isFinite(designStartY) && Number.isFinite(designQuadH);
  if (!ok) {
    return { designStartY, designBaseline: designStartY, baselineY: designStartY, designQuadH, quadH: designQuadH, startY: designStartY, snapped: false };
  }
  const scale = fontSize / fontPx;
  const nominalOffset = (cellH / 2 + fontPx * 0.35) * scale;
  const designBaseline = designStartY + nominalOffset;
  const baselineY = Math.round(designBaseline);
  const rasterBaseline = Math.round(cellH / 2 + fontPx * 0.35);
  const perQuad = (rasterBaseline - 0.5) / (cellH - 1);
  const renderedOffset = perQuad * designQuadH;
  const startY = designStartY + Math.round(baselineY - designStartY - renderedOffset);
  const quadH = perQuad > 0 ? (baselineY - startY) / perQuad : designQuadH;
  return { designStartY, designBaseline, baselineY, designQuadH, quadH, startY, renderedOffset, snapped: perQuad > 0 };
}

// M315: own-rust kernel draw items carry the legacy inline glyph quad (integer
// startY + integer designQuadH) computed in own-kernel-session.mjs (out of scope).
// Snap each glyph item to the same quad geometry computeTextSlotGeometry produces so
// both render arms stay byte-identical (irVsOld 0/0) and the glyph baseline lands on
// the integer CSS pixel grid. M318 extends the rewrite to the native 1:1 cell quad
// and page-addressed glyph index when the node's (fontSize,dpr) has a native page;
// the legacy branch below stays byte-identical for odd/unsupported DPRs.
// M428: the native and legacy rewrites live in separate helpers so a cold mount only
// compiles the branch its glyph metrics use; applyKernelDrawList pre-filters on
// kindLabel === 'glyph' before calling this validating dispatcher.
export function snapKernelGlyphItem(item, glyphMetrics) {
  if (!item || item.kindLabel !== 'glyph' || !item.node || !Array.isArray(item.localRect) || !glyphMetrics) return item;
  if (!(glyphMetrics.cellH > 0) || !(glyphMetrics.fontSize > 0)) return item;
  const r = item.localRect;
  if (r.length !== 4 || !Number.isFinite(r[0]) || !Number.isFinite(r[1]) || !Number.isFinite(r[2]) || !Number.isFinite(r[3])) return item;
  const nativeEntry = nativeGlyphEntryFor(glyphMetrics, item.node.fontSize);
  return nativeEntry ? _snapNativeGlyphItem(item, glyphMetrics, nativeEntry) : _snapLegacyGlyphItem(item, glyphMetrics);
}

function _snapNativeGlyphItem(item, glyphMetrics, nativeEntry) {
  const r = item.localRect;
  const dpr = glyphMetrics.nativePlan.dpr;
  const scale = item.node.fontSize / glyphMetrics.fontSize;
  const nominalOffset = (glyphMetrics.cellH / 2 + glyphMetrics.fontSize * 0.35) * scale;
  const rasterBaseline = Math.round(glyphMetrics.cellH / 2 + glyphMetrics.fontSize * 0.35);
  const nativeQuadW = (glyphMetrics.cellW - 1) / dpr;
  const nativeQuadH = (glyphMetrics.cellH - 1) / dpr;
  const designCenterX = (r[0] + r[2]) / 2;
  // M318-R1: an item that already carries the native quad shape (integer
  // design quads can never equal the fractional (cell-1)/dpr quad) is
  // recovered from its own snapped rect so re-snapping is idempotent in Y as
  // well as in the glyph index.
  const alreadyNative = Math.abs((r[2] - r[0]) - nativeQuadW) < 1e-6
    && Math.abs((r[3] - r[1]) - nativeQuadH) < 1e-6;
  const baselineY = alreadyNative
    ? Math.round(r[1] + (rasterBaseline - 0.5) / dpr)
    : Math.round(Math.round(r[1]) + nominalOffset);
  const x0 = designCenterX - nativeQuadW / 2;
  const y0 = baselineY - (rasterBaseline - 0.5) / dpr;
  const x1 = Math.fround(x0 + nativeQuadW);
  const y1 = Math.fround(y0 + nativeQuadH);
  // M318-R1: page-addressed glyph indexes (>= ATLAS_PAGE_SLOTS) are decoded
  // back to the logical code-point slot before re-encoding so snapping a
  // native glyph item twice is idempotent instead of double-adding slotBase.
  const rawSlot = item.glyphIndex;
  const baseSlot = rawSlot >= ATLAS_PAGE_SLOTS ? decodeAtlasGlyphIndex(rawSlot) : rawSlot;
  const glyphIndex = item.active === false || !(baseSlot >= 0)
    ? -1
    : encodeAtlasGlyphIndex(nativeEntry.slotBase || 0, baseSlot);
  if (r[0] === x0 && r[1] === y0 && r[2] === x1 && r[3] === y1 && item.glyphIndex === glyphIndex) return item;
  const localRect = [x0, y0, x1, y1];
  return { ...item, localRect, rect: localRect, glyphIndex };
}

function _snapLegacyGlyphItem(item, glyphMetrics) {
  const r = item.localRect;
  const designQuadH = Math.round(glyphMetrics.cellH * (item.node.fontSize / glyphMetrics.fontSize));
  const snap = computeGlyphQuadSnap({
    designStartY: Math.round(r[1]),
    fontSize: item.node.fontSize,
    designQuadH,
    glyphMetrics,
  });
  if (!snap.snapped) return item;
  const y0 = snap.startY;
  const y1 = Math.fround(y0 + snap.quadH);
  if (y0 === r[1] && y1 === r[3]) return item;
  const localRect = [r[0], y0, r[2], y1];
  return { ...item, localRect, rect: localRect };
}

// M318: pick the native 1:1 cell page for a text node, or null to keep the M315
// supersampled geometry. Even integer DPR + even cell dims are required so the
// (cell-1)-sized quad origin lands on a half-integer device pixel (exact texel
// centers, no resampling).
export function nativeGlyphEntryFor(glyphMetrics, fontSize) {
  const plan = glyphMetrics && glyphMetrics.nativePlan;
  if (!plan || !plan.ok) return null;
  const dpr = plan.dpr;
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < 2 || dpr % 2 !== 0) return null;
  const cellW = glyphMetrics.cellW;
  const cellH = glyphMetrics.cellH;
  if (!(cellW > 2 && cellH > 2) || cellW % 2 !== 0 || cellH % 2 !== 0) return null;
  return nativeGlyphPageForFontSize(plan, fontSize);
}

function glyphIndexForGeometry(geometry, slotIndex) {
  if (!(slotIndex >= 0)) return -1;
  const base = geometry && geometry.native ? (geometry.atlasSlotBase || 0) : 0;
  return encodeAtlasGlyphIndex(base, slotIndex);
}

export function computeTextSlotGeometry(node, glyphMetrics, boxOverride) {
  const box = boxOverride || node.box;
  const maxChars = node.maxChars || 1;
  const scale = node.fontSize / glyphMetrics.fontSize;
  const quadW = Math.round(glyphMetrics.cellW * scale);
  const designQuadH = Math.round(glyphMetrics.cellH * scale);
  const requestedStepX = Math.round(node.charAdvance !== undefined
    ? node.charAdvance
    : (node.advanceEm || 0.6) * node.fontSize);
  // Prevent quad overlap between adjacent character slots (cell width is ATLAS_CELL_W*scale).
  const stepX = Math.max(requestedStepX, quadW);
  const fixedQuadW = maxChars > 0 ? stepX * (maxChars - 1) + quadW : 0;
  let startX;
  if (node.align === 'right') startX = box[0] + box[2] - fixedQuadW;
  else if (node.align === 'center') startX = box[0] + (box[2] - fixedQuadW) / 2;
  else startX = box[0];
  const designStartY = Math.round(box[1] + (box[3] - designQuadH) / 2);
  const snap = computeGlyphQuadSnap({ designStartY, fontSize: node.fontSize, designQuadH, glyphMetrics });
  const baseX = Math.round(startX);
  const xs = new Int32Array(maxChars);
  const fixedPositions = node.align === 'left';
  for (let i = 0; i < maxChars; i += 1) {
    xs[i] = baseX + i * stepX;
  }
  const design = {
    maxChars,
    quadW,
    quadH: snap.quadH,
    stepX,
    fixedPositions,
    baseX,
    startY: snap.startY,
    designStartY,
    designQuadW: quadW,
    designQuadH,
    baselineY: snap.baselineY,
    designBaseline: snap.designBaseline,
    xs,
  };
  const nativeEntry = nativeGlyphEntryFor(glyphMetrics, node.fontSize);
  if (!nativeEntry) return design;
  const dpr = glyphMetrics.nativePlan.dpr;
  const fontPx = glyphMetrics.fontSize;
  const rasterBaseline = Math.round(glyphMetrics.cellH / 2 + fontPx * 0.35);
  const nativeQuadW = (glyphMetrics.cellW - 1) / dpr;
  const nativeQuadH = (glyphMetrics.cellH - 1) / dpr;
  // Glyph center and baseline stay on the M315 design positions: the wider native
  // quad grows symmetrically around the design center, and its top moves up so the
  // cell's raster baseline row lands on baselineY (integer CSS px -> even device).
  const nativeBaseX = baseX + (quadW - nativeQuadW) / 2;
  const nativeStartY = snap.baselineY - (rasterBaseline - 0.5) / dpr;
  const nativeXs = new Float64Array(maxChars);
  for (let i = 0; i < maxChars; i += 1) {
    nativeXs[i] = nativeBaseX + i * stepX;
  }
  return {
    ...design,
    quadW: nativeQuadW,
    quadH: nativeQuadH,
    baseX: nativeBaseX,
    startY: nativeStartY,
    xs: nativeXs,
    native: true,
    nativeDpr: dpr,
    nativeFontPx: nativeEntry.P,
    atlasSlotBase: nativeEntry.slotBase || 0,
  };
}

// M438: freeze a cached text geometry so same-template bindings sharing it
// cannot leak mutations into each other. Typed arrays with elements cannot be
// frozen on V8, so xs becomes a frozen plain array with the same indexed values.
function freezeSharedTextGeometry(geometry) {
  if (geometry && geometry.xs && !Array.isArray(geometry.xs)) {
    Object.defineProperty(geometry, 'xs', {
      value: Object.freeze(Array.from(geometry.xs)),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(geometry);
}

export function computeProgressBox(node, value, boxOverride) {
  const box = boxOverride || node.box;
  const rounded = Math.fround(value);
  const fw = box[2] * rounded;
  const x0 = box[0];
  const y0 = box[1];
  const x1 = x0 + fw;
  const y1 = y0 + box[3];
  return [x0, y0, x1, y1];
}

// M291 cold-path scalar writers for writeKernelInstanceF32. The preset scenes
// use scalar radii/insets and 4-number colors; the object-form writers above
// allocate a params object plus normalizeRadii/normalizeColor pair arrays (and
// snap/frame rect arrays) per item. These writers validate the same finite
// inputs up front and write the same 52 floats as the object-form writers:
// the caller passes box right/bottom edges recomputed as x0+(x1-x0) /
// y0+(y1-y0) (the object writers rebuild them from the rect the same way, and
// the recomputation matters at extreme coordinate magnitudes), while glyphs
// keep writing r[2]/r[3] directly like writeGlyphInstanceAt. On any shape
// mismatch they return false before touching `out`, and the caller falls back
// to the original writers so validation/error semantics stay byte-identical.
// Finite corners whose width/height overflow float64 to +/-Infinity also miss
// the fast path (the caller checks Number.isFinite(x1-x0) / (y1-y0)), so the
// original writers' RangeError from snap/frame rect normalization is kept
// instead of silently writing +/-Infinity into the pool.
function kernelColor4(color) {
  if (!Array.isArray(color) || color.length !== 4) return null;
  const c0 = color[0];
  const c1 = color[1];
  const c2 = color[2];
  const c3 = color[3];
  if (typeof c0 !== 'number' || !Number.isFinite(c0)
    || typeof c1 !== 'number' || !Number.isFinite(c1)
    || typeof c2 !== 'number' || !Number.isFinite(c2)
    || typeof c3 !== 'number' || !Number.isFinite(c3)) return null;
  return color;
}

function writeKernelFillScalar(out, base, x0, y0, x1, y1, radii, color, opacity) {
  if (typeof radii !== 'number' || !Number.isFinite(radii)) return false;
  const rgba = kernelColor4(color);
  if (!rgba) return false;
  const rr = radii > 0 ? radii : 0;
  out.fill(0, base, base + V_FLOATS);
  out[base] = x0;
  out[base + 1] = y0;
  out[base + 2] = x1;
  out[base + 3] = y1;
  out[base + 4] = 1;
  out[base + 7] = 1;
  out[base + OPACITY_FLOAT] = opacity;
  out[base + PRIM_FLOAT] = PRIM_MODE.FILL;
  const at = base + R01_FLOAT;
  for (let i = 0; i < 8; i += 1) out[at + i] = rr;
  out[base + COLOR_FLOAT] = rgba[0];
  out[base + COLOR_FLOAT + 1] = rgba[1];
  out[base + COLOR_FLOAT + 2] = rgba[2];
  out[base + COLOR_FLOAT + 3] = rgba[3];
  out[base + HOLE_FLOAT + 2] = 1;
  return true;
}

function writeKernelRingScalar(out, base, x0, y0, x1, y1, radii, insets, color, opacity) {
  if (typeof radii !== 'number' || !Number.isFinite(radii)) return false;
  if (typeof insets !== 'number' || !Number.isFinite(insets)) return false;
  const rgba = kernelColor4(color);
  if (!rgba) return false;
  const rr = radii > 0 ? radii : 0;
  const hr = Math.max(0, rr - insets);
  out.fill(0, base, base + V_FLOATS);
  out[base] = x0;
  out[base + 1] = y0;
  out[base + 2] = x1;
  out[base + 3] = y1;
  out[base + 4] = 1;
  out[base + 7] = 1;
  out[base + OPACITY_FLOAT] = opacity;
  out[base + PRIM_FLOAT] = PRIM_MODE.RING;
  out[base + COLOR_FLOAT] = rgba[0];
  out[base + COLOR_FLOAT + 1] = rgba[1];
  out[base + COLOR_FLOAT + 2] = rgba[2];
  out[base + COLOR_FLOAT + 3] = rgba[3];
  const at = base + R01_FLOAT;
  for (let i = 0; i < 8; i += 1) out[at + i] = rr;
  const ins = base + INSETS_FLOAT;
  out[ins] = insets;
  out[ins + 1] = insets;
  out[ins + 2] = insets;
  out[ins + 3] = insets;
  const hat = base + HR01_FLOAT;
  for (let i = 0; i < 8; i += 1) out[hat + i] = hr;
  out[base + HOLE_FLOAT + 2] = 1;
  return true;
}

function writeKernelGradientScalar(out, base, x0, y0, x1, y1, radii, paramRow, color, opacity) {
  if (typeof radii !== 'number' || !Number.isFinite(radii)) return false;
  if (!Number.isInteger(paramRow) || paramRow < 0) return false;
  const rgba = kernelColor4(color);
  if (!rgba) return false;
  const rr = radii > 0 ? radii : 0;
  out.fill(0, base, base + V_FLOATS);
  out[base] = x0;
  out[base + 1] = y0;
  out[base + 2] = x1;
  out[base + 3] = y1;
  out[base + 4] = 1;
  out[base + 7] = 1;
  out[base + OPACITY_FLOAT] = opacity;
  out[base + PRIM_FLOAT] = PRIM_MODE.GRADIENT;
  out[base + COLOR_FLOAT] = rgba[0];
  out[base + COLOR_FLOAT + 1] = rgba[1];
  out[base + COLOR_FLOAT + 2] = rgba[2];
  out[base + COLOR_FLOAT + 3] = rgba[3];
  const at = base + R01_FLOAT;
  for (let i = 0; i < 8; i += 1) out[at + i] = rr;
  out[base + HOLE_FLOAT + 2] = 1;
  out[base + HOLE_FLOAT + 3] = paramRow;
  return true;
}

function writeKernelGlyphScalar(out, base, r, color, opacity, glyphIndex) {
  if (!Array.isArray(r) || r.length !== 4) return false;
  const x0 = r[0];
  const y0 = r[1];
  const x1 = r[2];
  const y1 = r[3];
  if (typeof x0 !== 'number' || !Number.isFinite(x0)
    || typeof y0 !== 'number' || !Number.isFinite(y0)
    || typeof x1 !== 'number' || !Number.isFinite(x1)
    || typeof y1 !== 'number' || !Number.isFinite(y1)) return false;
  const rgba = kernelColor4(color);
  if (!rgba) return false;
  out.fill(0, base, base + V_FLOATS);
  out[base] = x0;
  out[base + 1] = y0;
  out[base + 2] = x1;
  out[base + 3] = y1;
  out[base + 4] = 1;
  out[base + 7] = 1;
  out[base + OPACITY_FLOAT] = opacity;
  out[base + PRIM_FLOAT] = PRIM_MODE_GLYPH;
  out[base + COLOR_FLOAT] = rgba[0];
  out[base + COLOR_FLOAT + 1] = rgba[1];
  out[base + COLOR_FLOAT + 2] = rgba[2];
  out[base + COLOR_FLOAT + 3] = rgba[3];
  out[base + HOLE_FLOAT + 2] = 1;
  out[base + AUX0_FLOAT] = glyphIndex;
  return true;
}

function writeKernelInstanceF32(out, base, item) {
  const node = item.node;
  const r = item.localRect;
  const kindLabel = item.kindLabel;
  const opacity = item.opacity;
  if (kindLabel === 'glyph') {
    if (!writeKernelGlyphScalar(out, base, r, node.textColor, opacity, item.glyphIndex)) {
      writeGlyphInstanceAt(out, base, r, node.textColor, opacity, item.glyphIndex);
    }
    return;
  }
  const x0 = r[0];
  const y0 = r[1];
  const x1 = r[2];
  const y1 = r[3];
  const finiteRect = typeof x0 === 'number' && Number.isFinite(x0)
    && typeof y0 === 'number' && Number.isFinite(y0)
    && typeof x1 === 'number' && Number.isFinite(x1)
    && typeof y1 === 'number' && Number.isFinite(y1)
    && Number.isFinite(x1 - x0) && Number.isFinite(y1 - y0);
  if (finiteRect) {
    // The object writers rebuild the box from rect=[x0,y0,x1-x0,y1-y0] as
    // [x, y, x+w, y+h]; pass those recomputed edges so the scalar writers stay
    // byte-identical even where x0+(x1-x0) differs from x1 in float32.
    const bx1 = x0 + (x1 - x0);
    const by1 = y0 + (y1 - y0);
    if (kindLabel === 'fill') {
      if (writeKernelFillScalar(out, base, x0, y0, bx1, by1, node.radii, node.fillColor, opacity)) return;
    } else if (kindLabel === 'track') {
      if (writeKernelFillScalar(out, base, x0, y0, bx1, by1, node.radii, node.trackColor, opacity)) return;
    } else if (kindLabel === 'prototypeTextBlock') {
      if (writeKernelFillScalar(out, base, x0, y0, bx1, by1, node.radii, node.textColor, opacity)) return;
    } else if (kindLabel === 'ring') {
      if (writeKernelRingScalar(out, base, x0, y0, bx1, by1, node.radii, node.insets, node.color, opacity)) return;
    } else if (kindLabel === 'gradient') {
      if (writeKernelGradientScalar(out, base, x0, y0, bx1, by1, node.radii, node.gradientRow, node.color, opacity)) return;
    } else if (writeKernelFillScalar(out, base, x0, y0, bx1, by1, node.radii, node.color, opacity)) {
      return;
    }
  }
  const rect = [x0, y0, x1 - x0, y1 - y0];
  if (kindLabel === 'prototypeTextBlock') {
    writeFillInstanceAt(out, base, { rect, radii: node.radii, color: node.textColor, opacity, axisAligned: false });
    return;
  }
  if (kindLabel === 'ring') {
    writeRingInstanceAt(out, base, { rect, radii: node.radii, color: node.color, insets: node.insets, opacity });
    return;
  }
  if (kindLabel === 'gradient') {
    writeGradientInstanceAt(out, base, { rect, radii: node.radii, paramRow: node.gradientRow, opacity, color: node.color });
    return;
  }
  if (kindLabel === 'track') {
    writeFillInstanceAt(out, base, { rect, radii: node.radii, color: node.trackColor, opacity, axisAligned: false });
    return;
  }
  if (kindLabel === 'fill') {
    writeFillInstanceAt(out, base, { rect, radii: node.radii, color: node.fillColor, opacity, axisAligned: false });
    return;
  }
  writeFillInstanceAt(out, base, { rect, radii: node.radii, color: node.color, opacity, axisAligned: false });
}

export function computeTextQuadsLocal(text, geometry) {
  const str = String(text);
  const out = [];
  const codes = [];
  for (let i = 0; i < str.length && codes.length < geometry.maxChars; i += 1) {
    const gi = glyphSlotIndex(str.charCodeAt(i));
    if (gi >= 0) codes.push(gi);
  }
  const count = codes.length;
  for (let i = 0; i < geometry.maxChars; i += 1) {
    const gx = geometry.baseX + i * geometry.stepX;
    const active = i < count;
    out.push({
      active,
      glyphIndex: active ? glyphIndexForGeometry(geometry, codes[i]) : -1,
      rect: [gx, geometry.startY, gx + geometry.quadW, geometry.startY + geometry.quadH],
    });
  }
  return { quads: out, drawnCount: count };
}

export function buildExpectedBoxesForComponent(compiled, placement, slotValues, glyphMetrics) {
  const originX = placement.x || 0;
  const originY = placement.y || 0;
  const dx = placement.offsetX || 0;
  const dy = placement.offsetY || 0;
  const tx = originX + dx;
  const ty = originY + dy;
  const progressOverrides = placement.progressOverrides || {};
  const textOverrides = placement.textOverrides || {};
  const stateOverrides = placement.stateOverrides || {};
  const visibilityOverrides = placement.visibilityOverrides || {};
  const out = [];

  for (const node of compiled.nodes) {
    const nodeVisible = visibilityOverrides[node.id] !== undefined ? Boolean(visibilityOverrides[node.id]) : node.visible;
    const effectiveOpacity = nodeVisible ? node.opacity : 0;
    if (node.kind === 'progress') {
      const s = node.slots.find((sl) => sl.type === 'progress');
      const p = s && progressOverrides[s.name] !== undefined
        ? progressOverrides[s.name]
        : node.initialProgress;
      const trackRect = [node.box[0] + tx, node.box[1] + ty, node.box[0] + node.box[2] + tx, node.box[1] + node.box[3] + ty];
      out.push({
        partLabel: `${node.id}:track`,
        nodeId: node.id,
        kind: 'vector',
        rect: trackRect,
      });
      const localFill = computeProgressBox(node, p);
      const fillRect = [localFill[0] + tx, localFill[1] + ty, localFill[2] + tx, localFill[3] + ty];
      out.push({
        partLabel: `${node.id}:fill`,
        nodeId: node.id,
        kind: 'vector',
        rect: fillRect,
      });
    } else if (node.kind === 'text') {
      const s = node.slots.find((sl) => sl.type === 'text');
      let text = s ? s.initialValue : node.text;
      if (s && textOverrides[s.name] !== undefined) text = textOverrides[s.name];
      if (node.prototypeTextBlock) {
        out.push({
          partLabel: `${node.id}:prototypeTextBlock`,
          nodeId: node.id,
          kind: 'prototypeTextBlock',
          rect: [node.box[0] + tx, node.box[1] + ty, node.box[0] + node.box[2] + tx, node.box[1] + node.box[3] + ty],
        });
      } else {
        const geometry = computeTextSlotGeometry(node, glyphMetrics);
        const { quads } = computeTextQuadsLocal(text, geometry);
        for (let i = 0; i < quads.length; i += 1) {
          const r = quads[i].rect;
          out.push({
            partLabel: `${node.id}:glyph${i}`,
            nodeId: node.id,
            kind: 'glyph',
            active: quads[i].active,
            glyphIndex: quads[i].glyphIndex,
            rect: [r[0] + tx, r[1] + ty, r[2] + tx, r[3] + ty],
          });
        }
      }
    } else {
      out.push({
        partLabel: `${node.id}:node`,
        nodeId: node.id,
        kind: 'vector',
        rect: [node.box[0] + tx, node.box[1] + ty, node.box[0] + node.box[2] + tx, node.box[1] + node.box[3] + ty],
      });
    }
  }
  void stateOverrides;
  return out;
}

export { PRIM_MODE };
