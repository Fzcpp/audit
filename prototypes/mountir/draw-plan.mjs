// Draw-plan / instance projection for M35 mountIR prototype (pure ESM, Node + browser).
// Connects audit/src/runtime (InstanceStore + L1 slots + G0 geometry) to VecInstance
// slots (208 B / 13 vec4 layout from M21 instance-layout.mjs).
//
// Hot-path contract of updateSlot (default precompiled direct-write path):
// - Preserves src/runtime invariants: checks tierController.isPinned, validates fixed-width
//   admission via runtime.advanceProvider, handles missing statePatch via L2 fallback, records
//   tier through tierController.recordTier and metrics.recordSlotWrite, and records exact
//   block-offset dirty ranges into record.dirty.addFieldRange (matching InstanceStore.absorbScratchDirty).
// - Projects only the changed fields into pool.slotF32 at precomputed offsets and queues byte
//   intervals into preallocated Int32Array queues (this.dirtyOffsets / this.dirtyLengths) via
//   _markDirtyByteRange; flushUploads() merges and uploads them via WebGL2 bufferSubData.
//   Text glyph positions use fixed template slots (left/center/right aligned startX precomputed)
//   so content updates never run measureText or layout kernels.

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
import { mergeDirtyRanges } from '../../src/ir/slots.mjs';
import {
  updateProgressSlot,
  updateStateSlot,
  updateTextSlot,
  updateVisibilitySlot,
  updateGeometryOffset,
} from '../../src/runtime/slots-update.mjs';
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

export class MountDrawPlan {
  constructor({ bundle, runtime, glyphMetrics, capacity = 16384, kernelController = null, advanceProvider = null }) {
    if (!bundle || !bundle.templates) throw new TypeError('MountDrawPlan: bundle is required');
    if (!runtime || typeof runtime.mountInstance !== 'function') throw new TypeError('MountDrawPlan: runtime is required');
    this.bundle = bundle;
    this.runtime = runtime;
    this.kernelController = kernelController || null;
    if (typeof advanceProvider === 'function') {
      runtime.advanceProvider = advanceProvider;
    } else if (typeof runtime.advanceProvider !== 'function') {
      runtime.advanceProvider = (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex];
    }
    this.glyphMetrics = glyphMetrics;
    for (const name of bundle.order) {
      const compiled = bundle.templates[name];
      if (!runtime.registry.has(compiled.templateId)) {
        runtime.registry.register(compiled.descriptor);
      }
      compiled.runtimeTemplate = runtime.registry.get(compiled.templateId);
    }
    // M311: start from a small live pool and grow slotF32/packedF32 on demand
    // in _addPoolSlot. pool.capacity stays the logical cap (read by
    // ensureInstanceBuffer), and the slot-index maps keep full-capacity size
    // (they are small Int32Arrays), so every capacity guard and index write
    // behaves exactly as with the old capacity-sized allocation. The defer
    // (own-rust) cold mount never touches pool storage before the kernel
    // repack replaces slotF32 with a live-count buffer (M250), so the old
    // 16384-slot zero-fill (2 x 3.25 MiB) was pure cold cost there.
    const poolInitial = Math.min(capacity, 512);
    this.pool = new InstancePool(poolInitial);
    if (poolInitial < capacity) {
      this.pool.capacity = capacity;
      this.pool.slotToPack = new Int32Array(capacity).fill(-1);
      this.pool.packToSlot = new Int32Array(capacity).fill(-1);
    }
    this._kernelSpareSlotF32 = null;
    // M438: compiled template -> node -> shared immutable text geometry entries.
    this._textGeometryCache = new WeakMap();
    // M311: start dirty queues small and grow on demand (see _growDirtyQueues);
    // the old capacity*32 (524288 entries at 16384) zero-fill was pure cold cost.
    const dirtyCap = 8192;
    this.dirtyOffsets = new Int32Array(dirtyCap);
    this.dirtyLengths = new Int32Array(dirtyCap);
    this.dirtyCount = 0;
    this.dirtyOverflow = false;
    this.touchedComponents = new Set();
    this.components = [];
    this.handlesByKey = new Map();
    this.handlesBySlotId = new Map();
    this._order = [];
    this.orderDirty = true;
    this.drawSegments = [];
    this.batchKeys = new Map();
    this.stats = {
      mounts: 0,
      slotUpdates: 0,
      slotUpdatesChanged: 0,
      slotUpdatesByType: { text: 0, progress: 0, state: 0, visibility: 0 },
      geometryUpdates: 0,
      geometryTierFallbacks: 0,
      prototypeTextBlockUpdates: 0,
      dirtyPushes: 0,
      flushes: 0,
      uploadedBytes: 0,
      uploadedRanges: 0,
      fullRepacks: 0,
      kernelSteps: 0,
      measureTextCalls: 0,
    };
  }

  _addPoolSlot(initialF32) {
    const neededFloats = (this.pool.slotCount + 1) * V_FLOATS;
    if (neededFloats > this.pool.slotF32.length) {
      const grown = new Float32Array(Math.max(neededFloats, this.pool.slotF32.length * 2));
      grown.set(this.pool.slotF32);
      this.pool.slotF32 = grown;
      // M311: keep packedF32 covered too so pool.flush()/setOrder() consumers
      // never see a short buffer on the lazily-grown pool.
      if (neededFloats > this.pool.packedF32.length) {
        const grownPacked = new Float32Array(Math.max(neededFloats, this.pool.packedF32.length * 2));
        grownPacked.set(this.pool.packedF32);
        this.pool.packedF32 = grownPacked;
      }
    }
    const slot = this.pool.addSlot(initialF32);
    if (this.pool.slotCount > this.pool.capacity) throw new Error('pool capacity exceeded');
    return slot;
  }

  // M278: claim the next pool slot without a temporary 52-float instance.
  // Delegates to _addPoolSlot(null) so grow, capacity and slotAdds accounting
  // (and any _addPoolSlot instrumentation) keep identical semantics; the
  // *-At writers below then fill the slot in place. The legacy mount path no
  // longer allocates one Float32Array per part plus a copy into the pool.
  _claimPoolSlot() {
    return this._addPoolSlot(null);
  }

  reset() {
    for (const h of this.runtime.mounted.slice()) this.runtime.unmountInstance(h);
    this.runtime.metrics.reset();
    this.pool.slotCount = 0;
    this.pool.order = [];
    this.pool.pending.length = 0;
    this.pool.fullRepack = false;
    this.components.length = 0;
    this.handlesByKey.clear();
    this.handlesBySlotId.clear();
    this.drawSegments.length = 0;
    this._order.length = 0;
    this.orderDirty = true;
    this.dirtyCount = 0;
    this.dirtyOverflow = false;
    this.touchedComponents.clear();
  }

  // M311: dirty queues grow on demand once the (now small) initial allocation
  // fills, instead of pre-allocating capacity*32 entries in the constructor.
  // Explicit-capacity plans keep the same growth trigger, so overflow only
  // happens if growth itself is impossible; _collectMergedUploadRanges still
  // handles dirtyOverflow exactly as before.
  _growDirtyQueues() {
    const cap = this.dirtyOffsets.length;
    const next = Math.max(cap * 2, cap + 1024);
    const offsets = new Int32Array(next);
    const lengths = new Int32Array(next);
    offsets.set(this.dirtyOffsets);
    lengths.set(this.dirtyLengths);
    this.dirtyOffsets = offsets;
    this.dirtyLengths = lengths;
  }

  _markDirtyByteRange(absByteOffset, byteLength) {
    if (!Number.isInteger(absByteOffset) || absByteOffset < 0 || !Number.isInteger(byteLength) || byteLength <= 0) {
      throw new RangeError(`_markDirtyByteRange: invalid dirty byte interval [${absByteOffset}, +${byteLength})`);
    }
    if (this.dirtyCount >= this.dirtyOffsets.length) this._growDirtyQueues();
    if (this.dirtyCount < this.dirtyOffsets.length) {
      this.dirtyOffsets[this.dirtyCount] = absByteOffset;
      this.dirtyLengths[this.dirtyCount] = byteLength;
      this.dirtyCount += 1;
    } else {
      this.dirtyOverflow = true;
    }
  }

  // M438: share one frozen computeTextSlotGeometry result across same-template
  // instances that resolve the same node, effective box and glyph metrics.
  // Keying by the compiled template object keeps distinct templates isolated
  // even when their node definitions are identical. The node field and metric
  // fingerprint lets changed nodes/metrics recompute instead of reusing stale
  // geometry.
  _sharedTextGeometry(compiled, node, glyphMetrics, boxOverride) {
    if (!compiled || !node || !glyphMetrics) return computeTextSlotGeometry(node, glyphMetrics, boxOverride);
    let byNode = this._textGeometryCache.get(compiled);
    if (!byNode) {
      byNode = new WeakMap();
      this._textGeometryCache.set(compiled, byNode);
    }
    let entries = byNode.get(node);
    const box = boxOverride || node.box;
    const boxX = box[0];
    const boxY = box[1];
    const boxW = box[2];
    const boxH = box[3];
    const nodeFontSize = node.fontSize;
    const maxChars = node.maxChars || 1;
    const charAdvance = node.charAdvance;
    const advanceEm = node.advanceEm;
    const align = node.align;
    const metricsFontSize = glyphMetrics.fontSize;
    const cellW = glyphMetrics.cellW;
    const cellH = glyphMetrics.cellH;
    const nativeDpr = glyphMetrics.nativeDpr;
    const nativePlan = glyphMetrics.nativePlan;
    const planOk = nativePlan ? nativePlan.ok : undefined;
    const planDpr = nativePlan ? nativePlan.dpr : undefined;
    const planMaxPageIndex = nativePlan ? nativePlan.maxPageIndex : undefined;
    const planPageCount = nativePlan && nativePlan.pageByPx ? nativePlan.pageByPx.size : 0;
    const planNativePxCount = nativePlan && nativePlan.nativePxSet ? nativePlan.nativePxSet.size : 0;
    if (entries) {
      for (let i = 0; i < entries.length; i += 1) {
        const e = entries[i];
        if (e.glyphMetrics === glyphMetrics
          && Object.is(e.boxX, boxX) && Object.is(e.boxY, boxY)
          && Object.is(e.boxW, boxW) && Object.is(e.boxH, boxH)
          && e.nodeFontSize === nodeFontSize && e.maxChars === maxChars
          && e.charAdvance === charAdvance && e.advanceEm === advanceEm && e.align === align
          && e.metricsFontSize === metricsFontSize && e.cellW === cellW && e.cellH === cellH
          && e.nativeDpr === nativeDpr && e.nativePlan === nativePlan
          && e.planOk === planOk && e.planDpr === planDpr
          && e.planMaxPageIndex === planMaxPageIndex
          && e.planPageCount === planPageCount && e.planNativePxCount === planNativePxCount) {
          return e.geometry;
        }
      }
    } else {
      entries = [];
      byNode.set(node, entries);
    }
    const geometry = freezeSharedTextGeometry(computeTextSlotGeometry(node, glyphMetrics, boxOverride));
    entries.push({
      glyphMetrics,
      boxX,
      boxY,
      boxW,
      boxH,
      nodeFontSize,
      maxChars,
      charAdvance,
      advanceEm,
      align,
      metricsFontSize,
      cellW,
      cellH,
      nativeDpr,
      nativePlan,
      planOk,
      planDpr,
      planMaxPageIndex,
      planPageCount,
      planNativePxCount,
      geometry,
    });
    return geometry;
  }

  mount(instancesData, options = {}) {
    if (!Array.isArray(instancesData)) throw new TypeError('MountDrawPlan.mount: instancesData must be an array');
    const deferPoolPacking = options && options.deferPoolPacking === true;
    // M318: register/bake native-size atlas pages for this bundle's font sizes before
    // any geometry is computed or any glyph is written (both render arms go through
    // mount(); the atlas canvas is uploaded after mount returns).
    if (this.glyphMetrics) ensureNativeGlyphPages(this.glyphMetrics, { bundle: this.bundle, instancesData });
    const mounted = [];
    for (let i = 0; i < instancesData.length; i += 1) {
      const item = instancesData[i];
      const templateName = item.template || item.templateName || item.name;
      const compiled = this.bundle.templates[templateName];
      if (!compiled) throw new Error(`mount: unknown template '${templateName}' in bundle '${this.bundle.bundleId}'`);
      const placement = {
        x: item.x !== undefined ? item.x : 0,
        y: item.y !== undefined ? item.y : 0,
        offsetX: item.offsetX || 0,
        offsetY: item.offsetY || 0,
        key: item.key !== undefined ? String(item.key) : `${templateName}#${i}`,
        group: item.group || compiled.group,
      };
      const initialFields = {
        'rect.x0': placement.x,
        'rect.y0': placement.y,
        'rect.x1': placement.x,
        'rect.y1': placement.y,
      };
      const handle = this.runtime.mountInstance(compiled.templateId, initialFields);
      if (placement.offsetX || placement.offsetY) {
        this.runtime.store.getG0State(handle).offsetX = Math.fround(placement.offsetX);
        this.runtime.store.getG0State(handle).offsetY = Math.fround(placement.offsetY);
      }
      if (compiled.groups.includes(placement.group)) placement.group = placement.group;

      const component = {
        index: this.components.length,
        key: placement.key,
        templateName,
        templateId: compiled.templateId,
        compiled,
        handle,
        placement,
        poolSlots: [],
        localRects: [],
        baseOpacities: [],
        nodeParts: new Map(),
        bindings: new Map(),
        textValues: new Map(),
        progressValues: new Map(),
        translateDirty: false,
      };

      if (!deferPoolPacking) {
        // M278: per-component cache so a text node resolved both here and in
        // the slot-binding loop reuses one computeTextSlotGeometry result
        // instead of computing it twice per component.
        const textGeometryByNode = new Map();
        for (const node of compiled.nodes) {
          const parts = [];
          if (node.kind === 'progress') {
            const fillRect = computeProgressBox(node, node.initialProgress);
            const trackSlot = this._claimPoolSlot();
            writeFillInstanceAt(this.pool.slotF32, trackSlot * V_FLOATS, { rect: node.box, radii: node.radii, color: node.trackColor, opacity: node.opacity, axisAligned: false });
            const fillSlot = this._claimPoolSlot();
            writeFillInstanceAt(this.pool.slotF32, fillSlot * V_FLOATS, { rect: [fillRect[0], fillRect[1], fillRect[2] - fillRect[0], fillRect[3] - fillRect[1]], radii: node.radii, color: node.fillColor, opacity: node.opacity, axisAligned: false });
            const trackRect = [node.box[0], node.box[1], node.box[0] + node.box[2], node.box[1] + node.box[3]];
            component.poolSlots.push(trackSlot, fillSlot);
            component.localRects.push(trackRect, fillRect);
            component.baseOpacities.push(node.opacity, node.opacity);
            parts.push({ kindLabel: 'track', poolSlot: trackSlot, node, localRect: trackRect });
            parts.push({ kindLabel: 'fill', poolSlot: fillSlot, node, localRect: fillRect });
          } else if (node.kind === 'text') {
            if (node.prototypeTextBlock) {
              const sIdx = this._claimPoolSlot();
              writeFillInstanceAt(this.pool.slotF32, sIdx * V_FLOATS, { rect: node.box, radii: node.radii, color: node.textColor, opacity: node.opacity * 0.55 });
              component.poolSlots.push(sIdx);
              component.localRects.push(node.box.slice());
              component.baseOpacities.push(node.opacity * 0.55);
              parts.push({ kindLabel: 'prototypeTextBlock', poolSlot: sIdx, node, localRect: node.box.slice() });
            } else {
              const geometry = this._sharedTextGeometry(compiled, node, this.glyphMetrics, undefined);
              textGeometryByNode.set(node.id, geometry);
              const { quads } = computeTextQuadsLocal(node.text, geometry);
              for (let q = 0; q < quads.length; q += 1) {
                const sIdx = this._claimPoolSlot();
                writeGlyphInstanceAt(this.pool.slotF32, sIdx * V_FLOATS, quads[q].rect, node.textColor, node.opacity, quads[q].glyphIndex);
                component.poolSlots.push(sIdx);
                component.localRects.push(quads[q].rect.slice());
                component.baseOpacities.push(node.opacity);
                parts.push({ kindLabel: 'glyph', poolSlot: sIdx, node, localRect: quads[q].rect.slice(), quadIndex: q });
              }
            }
          } else {
            const sIdx = this._claimPoolSlot();
            const base = sIdx * V_FLOATS;
            if (node.kind === 'ring') {
              writeRingInstanceAt(this.pool.slotF32, base, { rect: node.box, radii: node.radii, color: node.color, insets: node.insets, opacity: node.opacity });
            } else if (node.kind === 'gradient') {
              writeGradientInstanceAt(this.pool.slotF32, base, { rect: node.box, radii: node.radii, paramRow: node.gradientRow, opacity: node.opacity, color: node.color });
            } else {
              writeFillInstanceAt(this.pool.slotF32, base, { rect: node.box, radii: node.radii, color: node.color, opacity: node.opacity });
            }
            const localRect = [node.box[0], node.box[1], node.box[0] + node.box[2], node.box[1] + node.box[3]];
            component.poolSlots.push(sIdx);
            component.localRects.push(localRect);
            component.baseOpacities.push(node.opacity);
            parts.push({ kindLabel: node.kind, poolSlot: sIdx, node, localRect });
          }
          component.nodeParts.set(node.id, parts);
        }
        component._textGeometryByNode = textGeometryByNode;
      }

      for (const slotDef of compiled.slots) {
        const binding = { def: slotDef, name: slotDef.name, type: slotDef.type };
        if (slotDef.type === 'text') {
          const node = compiled.nodes[slotDef.nodeIndex];
          binding.node = node;
          binding.prototypeTextBlock = node.prototypeTextBlock;
          if (deferPoolPacking) {
            binding.quadPoolSlots = [];
            binding.glyphFloatOffsets = new Int32Array(0);
            // M311/M428: deferPoolPacking never calls _writeTextBinding before the
            // kernel repack; the kernel draw items already write the glyph indexes
            // and the repack only rebinds quadPoolSlots/geometry, so allocating
            // scratchGlyphs here per text slot was pure cold cost. _writeTextBinding
            // lazily allocates it on first use, so every later writer is identical.
            binding.scratchGlyphs = null;
            binding.blockSlot = -1;
            if (node.prototypeTextBlock) binding.geometry = this._sharedTextGeometry(compiled, node, this.glyphMetrics, undefined);
          } else {
            const parts = component.nodeParts.get(slotDef.nodeId) || [];
            binding.quadPoolSlots = parts.map((p) => p.poolSlot);
            const cachedGeometry = component._textGeometryByNode ? component._textGeometryByNode.get(slotDef.nodeId) : undefined;
            binding.geometry = cachedGeometry || this._sharedTextGeometry(compiled, node, this.glyphMetrics, undefined);
            binding.glyphFloatOffsets = new Int32Array(binding.quadPoolSlots.map((slotNum) => slotNum * V_FLOATS + AUX0_FLOAT));
            binding.scratchGlyphs = new Float32Array(node.maxChars || 1);
            binding.blockSlot = parts.length > 0 ? parts[0].poolSlot : -1;
          }
        } else if (slotDef.type === 'progress') {
          binding.node = compiled.nodes[slotDef.nodeIndex];
          if (deferPoolPacking) {
            binding.fillPoolSlot = -1;
          } else {
            const parts = component.nodeParts.get(slotDef.nodeId) || [];
            const fillPart = parts.find((p) => p.kindLabel === 'fill');
            binding.fillPoolSlot = fillPart ? fillPart.poolSlot : -1;
          }
        } else if (slotDef.type === 'state') {
          const rtTemplate = compiled.runtimeTemplate;
          const rtSlot = rtTemplate.slotMap.get(slotDef.name);
          binding.stateFieldIndex = rtSlot ? rtSlot.fieldIndex : null;
          binding.targets = deferPoolPacking ? [] : (slotDef.targets || []).map((t, ti) => {
            const targetParts = component.nodeParts.get(t.nodeId) || [];
            const rtFieldNames = t.fields.map((fn) => rtTemplate.fieldMap.get(fn).index);
            void ti;
            return {
              kind: t.kind,
              poolSlots: targetParts.map((p) => p.poolSlot),
              viewIndices: rtFieldNames,
            };
          });
        } else if (slotDef.type === 'visibility') {
          if (deferPoolPacking) {
            binding.poolSlots = [];
            binding.visibleOpacities = [];
          } else {
            const parts = component.nodeParts.get(slotDef.nodeId) || [];
            const chosen = slotDef.nodeId ? parts : [];
            const poolSlots = chosen.length ? chosen.map((p) => p.poolSlot) : component.poolSlots.slice();
            binding.poolSlots = poolSlots;
            // baseOpacities is index-aligned with poolSlots (both pushed in
            // part order), so the visible opacity for a slot comes from its
            // own part/node rather than an indexOf + full nodeParts scan.
            const visibleOpacities = new Array(poolSlots.length);
            if (chosen.length) {
              for (let i = 0; i < parts.length; i += 1) {
                const baseOp = component.baseOpacities[component.poolSlots.indexOf(parts[i].poolSlot)];
                visibleOpacities[i] = baseOp > 0 ? baseOp : parts[i].node.visibleOpacity;
              }
            } else {
              for (let i = 0; i < poolSlots.length; i += 1) {
                const baseOp = component.baseOpacities[i];
                if (baseOp > 0) {
                  visibleOpacities[i] = baseOp;
                } else {
                  // Find the owning node for this slot once (component-scope fallback).
                  let node = null;
                  for (const candParts of component.nodeParts.values()) {
                    for (const pt of candParts) {
                      if (pt.poolSlot === poolSlots[i]) { node = pt.node; break; }
                    }
                    if (node) break;
                  }
                  visibleOpacities[i] = node ? node.visibleOpacity : 1;
                }
              }
            }
            binding.visibleOpacities = visibleOpacities;
          }
        }
        component.bindings.set(slotDef.name, binding);
      }

      if (!deferPoolPacking) this._applyComponentTranslation(component, placement.offsetX, placement.offsetY, false);

      const initialOverrides = item.slots && typeof item.slots === 'object' ? item.slots : null;
      this._mountInitialSlots(component, compiled, item, initialOverrides, deferPoolPacking);

      // M278: maintain this._order incrementally, but only append after every
      // fallible step above (bindings, translation, initial overrides) has
      // succeeded, so a thrown mount() leaves _order/pool.order/drawSegments
      // at their pre-mount snapshot instead of leaking orphan slots.
      if (!deferPoolPacking) {
        for (let i = 0; i < component.poolSlots.length; i += 1) this._order.push(component.poolSlots[i]);
      }
      // The text-geometry cache is mount-local: every binding now holds its
      // own geometry (and kernel repack recomputes it), so drop the reference
      // on the published component.
      delete component._textGeometryByNode;
      this.components.push(component);
      this.handlesByKey.set(placement.key, component);
      this.handlesBySlotId.set(handle.slotId, component);
      this._needsInitialFullUpload = true;
      this.stats.mounts += 1;
      mounted.push({ handle, component });
    }
    // M278: in legacy mode this._order was already appended incrementally
    // per component above. In defer mode no slots were claimed and _order
    // stays empty or the kernel [0..N) identity until the next repack.
    // _syncOrderAndSegments derives the packed order from components either
    // way, so no full re-concatenation is needed here.
    this.orderDirty = true;
    this._syncOrderAndSegments();
    return mounted;
  }

  // M325: cold-mount initial-slot batch write. Mirrors the generic
  // updateTextSlot/updateProgressSlot/updateVisibilitySlot/updateStateSlot
  // mount semantics (provider measure, tier/metrics record, slotText,
  // content intern, per-slot FIELD_TYPES-order dirty ranges, pool projection) with one
  // pre-scan pass over the compiled slots and direct view writes, skipping
  // per-slot resolve/frame-plan/writeSlotOps/snapshot round-trips.
  //
  // M325-R2: the pre-scan walks slots in order and caches each override value
  // and advanceProvider outcome (result or throw). Getters and providers are
  // invoked exactly once per slot, interleaved in the same order as the base
  // per-slot loop. Any condition the batch cannot prove (frame plan, pinned,
  // bad override, provider miss/error/width change, exhausted or invalid
  // content intern state, unknown slot) aborts the batch before any write and
  // replays the original per-slot loop from those caches, so call counts,
  // error text and partial-slot state stay identical to base.
  _mountInitialSlots(component, compiled, item, initialOverrides, deferPoolPacking) {
    void item;
    const handle = component.handle;
    const runtime = this.runtime;
    const record = runtime.store._requireRecord(handle);
    const views = record.views;
    const rtTpl = compiled.runtimeTemplate;
    const hasFrameConfig = (runtime.textSlotFrame && Object.keys(runtime.textSlotFrame).length > 0)
      || (runtime.textSlotFrameBySlot && typeof runtime.textSlotFrameBySlot.has === 'function'
        && compiled.slots.some((s) => s.type === 'text' && runtime.textSlotFrameBySlot.has(rtTpl.slotMap.get(s.name))));
    const tierController = runtime.tierController;

    const slotCache = new Array(compiled.slots.length);
    const providerCache = new Map();
    const collected = [];
    const pendingIntern = new Map();
    let pendingNextContentId = runtime.nextContentId;
    let canBatch = !hasFrameConfig && !tierController.isPinned(handle);
    if (canBatch) {
      for (let si = 0; si < compiled.slots.length; si += 1) {
        const slotDef = compiled.slots[si];
        const binding = component.bindings.get(slotDef.name);
        let initVal;
        try {
          const hasOverride = Boolean(initialOverrides && Object.prototype.hasOwnProperty.call(initialOverrides, slotDef.name));
          initVal = hasOverride ? initialOverrides[slotDef.name] : slotDef.initialValue;
        } catch (err) {
          slotCache[si] = { threw: true, error: err };
          canBatch = false;
          break;
        }
        slotCache[si] = { value: initVal };
        if (initVal === undefined) continue;
        const rtSlot = rtTpl.slotMap.get(slotDef.name);
        if (!rtSlot) { canBatch = false; break; }
        if (slotDef.type === 'text') {
          if (typeof initVal !== 'string' || rtSlot.intrinsicWidthIsolation !== true) { canBatch = false; break; }
          if (typeof runtime.advanceProvider !== 'function') { canBatch = false; break; }
          let measured;
          try {
            measured = runtime.advanceProvider(initVal, {
              handle,
              templateId: rtTpl.templateId,
              slotName: rtSlot.name,
              slot: rtSlot,
              view: views,
              metricsRev: record.g0.metricsRev,
              rootPx: record.g0.rootPx,
            });
          } catch (err) {
            providerCache.set(slotDef.name, { threw: true, error: err });
            canBatch = false;
            break;
          }
          // Parse the provider result with the same read order as
          // updateTextSlot and cache a plain repro so the fallback replay
          // never touches the original result object again.
          let rawWidth;
          let measuredRepro;
          if (typeof measured === 'number') {
            rawWidth = measured;
            measuredRepro = measured;
          } else if (measured && typeof measured === 'object' && typeof measured.width === 'number') {
            rawWidth = measured.width;
            measuredRepro = { width: rawWidth };
          } else {
            rawWidth = NaN;
            measuredRepro = null;
          }
          providerCache.set(slotDef.name, { threw: false, measured: measuredRepro });
          const width = Math.fround(rawWidth);
          if (typeof rawWidth !== 'number' || !Number.isFinite(rawWidth) || !Number.isFinite(width) || width < 0) { canBatch = false; break; }
          if (width !== views.f32[rtSlot.fieldIndex]) { canBatch = false; break; }
          const entry = { slotDef, binding, rtSlot, kind: 'text', value: initVal, width };
          if (record.slotText[rtSlot.index] !== initVal) {
            // Mirror internContentId's RangeError guards without mutating
            // runtime state; an invalid/exhausted intern table aborts the
            // batch and the fallback loop throws the exact base error.
            let contentId = runtime.contentIntern.get(initVal);
            if (contentId === undefined) contentId = pendingIntern.get(initVal);
            if (contentId === undefined) {
              const next = pendingNextContentId;
              if (!Number.isInteger(next) || next < 1 || next > 0xffffffff) { canBatch = false; break; }
              contentId = next;
              pendingNextContentId = next + 1;
              pendingIntern.set(initVal, contentId);
              entry.internNew = true;
            }
            if (!Number.isInteger(contentId) || contentId < 0 || contentId > 0xffffffff) { canBatch = false; break; }
            entry.contentId = contentId;
          }
          collected.push(entry);
        } else if (slotDef.type === 'progress') {
          if (typeof initVal !== 'number' || !Number.isFinite(initVal) || initVal < 0 || initVal > 1) { canBatch = false; break; }
          collected.push({ slotDef, binding, rtSlot, kind: 'progress', value: initVal });
        } else if (slotDef.type === 'visibility') {
          let v;
          if (typeof initVal === 'boolean') v = initVal ? 1 : 0;
          else if (initVal === 0 || initVal === 1) v = initVal;
          else { canBatch = false; break; }
          collected.push({ slotDef, binding, rtSlot, kind: 'visibility', value: v });
        } else if (slotDef.type === 'state') {
          if (!Number.isInteger(initVal) || initVal < 0 || initVal > 0xffffffff) { canBatch = false; break; }
          const statePatch = rtSlot.statePatch;
          if (statePatch && initVal >= statePatch.stateCount) { canBatch = false; break; }
          if (!statePatch && views.u32[rtSlot.fieldIndex] !== initVal) { canBatch = false; break; }
          collected.push({ slotDef, binding, rtSlot, kind: 'state', value: initVal });
        } else {
          canBatch = false; break;
        }
      }
    }

    if (!canBatch) {
      this._mountInitialSlotsFallback(component, compiled, initialOverrides, slotCache, providerCache, deferPoolPacking);
      return;
    }

    // Apply phase. Direct text/progress/visibility writes land in the views
    // first; changed state slots then go through applyCompiledBatches in
    // slotDef order (each records its own dirty ranges). A mount mixing a
    // changed state slot with other slots therefore appends state ranges
    // before the direct FIELD_TYPES ranges: raw fieldRanges order differs from
    // the generic slotDef-interleaved order, while merged dirty ranges, counts
    // and flags are identical (M325 non-blocking residual, pinned by tests).
    let slotWrites = 0;
    for (const entry of collected) {
      const { rtSlot } = entry;
      entry.changed = false;
      if (entry.kind === 'text') {
        if (record.slotText[rtSlot.index] !== entry.value) {
          if (entry.internNew) {
            runtime.nextContentId = entry.contentId + 1;
            runtime.contentIntern.set(entry.value, entry.contentId);
          }
          entry.changed = true;
          slotWrites += 2;
        }
      } else if (entry.kind === 'progress') {
        entry.rounded = Math.fround(entry.value);
        if (entry.rounded !== views.f32[rtSlot.fieldIndex]) {
          entry.changed = true;
          slotWrites += 1;
        }
      } else if (entry.kind === 'visibility') {
        if (views.u16[rtSlot.fieldIndex] !== entry.value) {
          entry.changed = true;
          slotWrites += 1;
        }
      } else if (entry.kind === 'state') {
        if (views.u32[rtSlot.fieldIndex] !== entry.value) entry.changed = true;
      }
    }
    // Direct writes (state entries untouched here).
    for (const entry of collected) {
      if (!entry.changed) continue;
      const { rtSlot } = entry;
      if (entry.kind === 'text') {
        views.f32[rtSlot.fieldIndex] = entry.width;
        views.u32[rtSlot.contentFieldIndex] = entry.contentId;
      } else if (entry.kind === 'progress') {
        views.f32[rtSlot.fieldIndex] = entry.rounded;
      } else if (entry.kind === 'visibility') {
        views.u16[rtSlot.fieldIndex] = entry.value;
      }
    }
    // State applies in slotDef order (records its own dirty ranges).
    for (const entry of collected) {
      if (entry.kind === 'state' && entry.changed) {
        const result = runtime.store.applyCompiledBatches(handle, entry.rtSlot.statePatch.compiledBatchesPerState[entry.value]);
        slotWrites += result.writes;
        entry.stateWrites = result.writes;
      }
    }
    // Dirty ranges for direct writes in per-entry slot order (text: f32 then
    // u32; progress: f32; visibility: u16), matching the generic
    // writeSlotOps group order per slot. State batch ranges were appended
    // above; see the apply-phase note on raw-order residual for mixes.
    for (const entry of collected) {
      const { rtSlot } = entry;
      if (entry.kind === 'text' && entry.changed) {
        record.dirty.addFieldRange(rtTpl.regions.f32.base + rtSlot.fieldOffset, rtTpl.regions.f32.base + rtSlot.fieldOffset + 4);
        record.dirty.addFieldRange(rtTpl.regions.u32.base + rtSlot.contentFieldOffset, rtTpl.regions.u32.base + rtSlot.contentFieldOffset + 4);
      } else if (entry.kind === 'progress' && entry.changed) {
        record.dirty.addFieldRange(rtTpl.regions.f32.base + rtSlot.fieldOffset, rtTpl.regions.f32.base + rtSlot.fieldOffset + 4);
      } else if (entry.kind === 'visibility' && entry.changed) {
        record.dirty.addFieldRange(rtTpl.regions.u16.base + rtSlot.fieldOffset, rtTpl.regions.u16.base + rtSlot.fieldOffset + 2);
      }
    }
    for (const entry of collected) {
      const { slotDef, binding, rtSlot } = entry;
      if (entry.kind === 'text') {
        record.slotText[rtSlot.index] = entry.value;
        component.textValues.set(slotDef.name, entry.value);
        if (!deferPoolPacking) this._writeTextBinding(handle, component, binding, entry.value, false);
      } else if (entry.kind === 'progress') {
        component.progressValues.set(slotDef.name, entry.value);
        if (!deferPoolPacking) this._writeProgressBinding(component, binding, entry.value, false);
      } else if (entry.kind === 'visibility') {
        if (!deferPoolPacking) this._writeVisibilityBinding(component, binding, entry.value === 1, false);
      } else if (entry.kind === 'state') {
        if (!deferPoolPacking) this._projectStateBinding(component, binding);
      }
      tierController.recordTier(handle, 1, 0);
    }
    if (slotWrites > 0) runtime.metrics.recordSlotWrite(slotWrites);
  }

  // M325-R2: original per-slot mount loop (base semantics), replaying override
  // values and advanceProvider outcomes recorded by the _mountInitialSlots
  // pre-scan. Slots beyond the pre-scan abort point (or every slot when the
  // frame-plan/pinned gate aborted up front) are read/called live in base
  // order, so a rejected batch reproduces base getter/provider call counts,
  // call order, throws and partial-slot state.
  _mountInitialSlotsFallback(component, compiled, initialOverrides, slotCache, providerCache, deferPoolPacking) {
    const handle = component.handle;
    const runtime = this.runtime;
    const cachedProvider = providerCache.size > 0
      ? (text, ctx) => {
        const cached = providerCache.get(ctx.slotName);
        if (!cached) return runtime.advanceProvider(text, ctx);
        if (cached.threw) throw cached.error;
        return cached.measured;
      }
      : null;
    for (let si = 0; si < compiled.slots.length; si += 1) {
      const slotDef = compiled.slots[si];
      const binding = component.bindings.get(slotDef.name);
      const cachedSlot = slotCache[si];
      let initVal;
      if (cachedSlot !== undefined) {
        if (cachedSlot.threw) throw cachedSlot.error;
        initVal = cachedSlot.value;
      } else {
        const hasOverride = Boolean(initialOverrides && Object.prototype.hasOwnProperty.call(initialOverrides, slotDef.name));
        initVal = hasOverride ? initialOverrides[slotDef.name] : slotDef.initialValue;
      }
      if (initVal === undefined) continue;
      if (slotDef.type === 'text') {
        if (typeof initVal !== 'string') throw new TypeError(`initial slot '${slotDef.name}' must be string`);
        const sRes = cachedProvider
          ? updateTextSlot(this.runtime, handle, slotDef.name, initVal, { advanceProvider: cachedProvider })
          : updateTextSlot(this.runtime, handle, slotDef.name, initVal);
        if (sRes.tier !== 1) throw new Error(`initial text slot '${slotDef.name}' rejected at tier ${sRes.tier} (${sRes.reason})`);
        component.textValues.set(slotDef.name, initVal);
        if (!deferPoolPacking) this._writeTextBinding(handle, component, binding, initVal, false);
      } else if (slotDef.type === 'progress') {
        updateProgressSlot(this.runtime, handle, slotDef.name, initVal);
        component.progressValues.set(slotDef.name, initVal);
        if (!deferPoolPacking) this._writeProgressBinding(component, binding, initVal, false);
      } else if (slotDef.type === 'visibility') {
        updateVisibilitySlot(this.runtime, handle, slotDef.name, initVal);
        if (!deferPoolPacking) this._writeVisibilityBinding(component, binding, initVal, false);
      } else if (slotDef.type === 'state') {
        updateStateSlot(this.runtime, handle, slotDef.name, initVal);
        if (!deferPoolPacking) this._projectStateBinding(component, binding);
      }
    }
  }

  _syncOrderAndSegments() {
    if (!this.orderDirty) return;
    // Derive the packed order from the mounted components, never from the
    // incremental _order cache: a caught mount() error must not be able to
    // desynchronize pool.order/pack maps from drawSegments. Kernel repack
    // stores poolSlots as [0..N) identity, so this covers kernel mode too.
    const identity = new Array(this.components.reduce((n, c) => n + c.poolSlots.length, 0));
    let at = 0;
    for (const comp of this.components) {
      for (let i = 0; i < comp.poolSlots.length; i += 1) identity[at++] = comp.poolSlots[i];
    }
    this._order = identity;
    this.pool.order = identity.slice();
    for (let i = 0; i < identity.length; i += 1) {
      this.pool.slotToPack[identity[i]] = i;
      this.pool.packToSlot[i] = identity[i];
    }
    this.pool.pending.length = 0;

    // M278: walk components in order instead of building per-slot Maps.
    // Components contribute slots in mount order, so segments form one flat
    // scan with a single scissorId lookup per component. scissorRect is
    // last-wins per scissorId (the Map overwrite semantics of the previous
    // implementation); templates share one rect per id in practice.
    const scissorRectById = new Map();
    const segments = [];
    let current = null;
    let packIndex = 0;
    for (let ci = 0; ci < this.components.length; ci += 1) {
      const comp = this.components[ci];
      const sid = comp.compiled.scissorId || 0;
      if (sid && comp.compiled.scissorRect) scissorRectById.set(sid, comp.compiled.scissorRect.slice());
      const slots = comp.poolSlots;
      for (let k = 0; k < slots.length; k += 1) {
        const poolSlot = slots[k];
        if (current && current.scissorId === sid) {
          current.count += 1;
          current.poolSlots.push(poolSlot);
        } else {
          if (current) segments.push(current);
          const cacheKey = `scissor:${sid}`;
          let batchKey = this.batchKeys.get(cacheKey);
          if (!batchKey) {
            batchKey = makeBatchKey({ programKind: 0, scissorId: sid });
            this.batchKeys.set(cacheKey, batchKey);
          }
          current = { programKind: 0, scissorId: sid, scissorRect: null, firstInstance: packIndex, count: 1, poolSlots: [poolSlot], batchKey: [batchKey.w0, batchKey.w1, batchKey.w2] };
        }
        packIndex += 1;
      }
    }
    if (current) segments.push(current);
    // Second pass assigns scissorRect so the last component's rect for an id
    // wins, identical to the previous rectByScissor overwrite semantics.
    for (let i = 0; i < segments.length; i += 1) {
      const sid = segments[i].scissorId;
      segments[i].scissorRect = sid ? (scissorRectById.get(sid) || null) : null;
    }
    this.drawSegments = segments;
    this.orderDirty = false;
  }

  _poolSlotProgramKind(comp, poolSlot) {
    for (const parts of comp.nodeParts.values()) {
      for (const p of parts) {
        if (p.poolSlot === poolSlot) {
          return p.kindLabel === 'glyph' ? PROGRAM_KIND.TEXT : PROGRAM_KIND.VECTOR;
        }
      }
    }
    void poolSlot;
    return PROGRAM_KIND.VECTOR;
  }

  _applyComponentTranslation(component, offsetX, offsetY, recordDirty = true) {
    const record = this.runtime.store._requireRecord(component.handle);
    const baseX = Math.fround(record.views.f32[record.template.fieldMap.get('rect.x0').index]);
    const baseY = Math.fround(record.views.f32[record.template.fieldMap.get('rect.y0').index]);
    const tx = Math.fround(baseX + offsetX);
    const ty = Math.fround(baseY + offsetY);
    for (const s of component.poolSlots) {
      const baseF = s * V_FLOATS + TRANS_FLOAT;
      if (!Object.is(this.pool.slotF32[baseF], tx) || !Object.is(this.pool.slotF32[baseF + 1], ty)) {
        this.pool.slotF32[baseF] = tx;
        this.pool.slotF32[baseF + 1] = ty;
        if (recordDirty) {
          this._markDirtyByteRange(s * V_STRIDE + V_OFFSETS.MAT_T_OPACITY_PRIM, 8);
          this.stats.dirtyPushes += 1;
        }
      }
    }
    if (recordDirty) this.touchedComponents.add(component);
  }

  // Sets ABSOLUTE G0 translation offset (dx, dy) via src/runtime updateGeometryOffset -> setOffset.
  translateComponent(handleOrKey, absoluteOffsetX, absoluteOffsetY, guard) {
    const comp = this._resolveComponent(handleOrKey);
    const g = guard || {
      metricsRev: this.runtime.g0Defaults.metricsRev,
      rootPx: this.runtime.g0Defaults.rootPx,
      widthChanged: false,
      advancesChanged: false,
    };
    const res = updateGeometryOffset(this.runtime, comp.handle, absoluteOffsetX, absoluteOffsetY, g);
    if (res.tier === 1) {
      const g0 = this.runtime.store.getG0State(comp.handle);
      this._applyComponentTranslation(comp, g0.offsetX, g0.offsetY, true);
      this.stats.geometryUpdates += 1;
    } else {
      this.stats.geometryTierFallbacks += 1;
    }
    return res;
  }

  setComponentOrigin(handleOrKey, originX, originY) {
    const comp = this._resolveComponent(handleOrKey);
    if (typeof originX !== 'number' || typeof originY !== 'number') {
      throw new TypeError('setComponentOrigin: originX/originY must be numbers');
    }
    this.runtime.store.writeField(comp.handle, 'rect.x0', originX);
    this.runtime.store.writeField(comp.handle, 'rect.y0', originY);
    const g0 = this.runtime.store.getG0State(comp.handle);
    this._applyComponentTranslation(comp, g0.offsetX, g0.offsetY, true);
    this.stats.geometryUpdates += 1;
  }

  _resolveComponent(handleOrKey) {
    if (typeof handleOrKey === 'string') {
      const byKey = this.handlesByKey.get(handleOrKey);
      if (byKey) return byKey;
      throw new Error(`unknown component key '${handleOrKey}'`);
    }
    if (handleOrKey && typeof handleOrKey === 'object' && Number.isInteger(handleOrKey.slotId)) {
      const bySlot = this.handlesBySlotId.get(handleOrKey.slotId);
      if (bySlot && bySlot.handle === handleOrKey) return bySlot;
    }
    throw new TypeError('updateSlot: handle must be a mounted handle or component key');
  }

  _writeTextBinding(handle, comp, binding, text, recordDirty = true) {
    if (binding.prototypeTextBlock) {
      if (recordDirty) this.stats.prototypeTextBlockUpdates += 1;
      return false;
    }
    const geo = binding.geometry;
    const maxChars = geo.maxChars;
    // M311: lazily allocate scratch on first write (defer-mounted bindings start null).
    let tempVals = binding.scratchGlyphs;
    if (!tempVals || tempVals.length < maxChars) {
      tempVals = new Float32Array(maxChars);
      binding.scratchGlyphs = tempVals;
    }
    let cursor = 0;
    let found = 0;
    while (found < maxChars) {
      if (cursor >= text.length) {
        tempVals[found] = -1;
        found += 1;
        continue;
      }
      const gi = glyphSlotIndex(text.charCodeAt(cursor));
      cursor += 1;
      if (gi >= 0) {
        tempVals[found] = glyphIndexForGeometry(geo, gi);
        found += 1;
      }
    }

    let changed = false;
    const quads = binding.quadPoolSlots;
    const baseOfs = binding.glyphFloatOffsets;
    const slotF32 = this.pool.slotF32;
    for (let i = 0; i < maxChars; i += 1) {
      const sIdx = quads[i];
      const baseF = baseOfs[i];
      const v = tempVals[i];
      if (!Object.is(slotF32[baseF], v)) {
        slotF32[baseF] = v;
        changed = true;
        if (recordDirty) this._markDirtyByteRange(sIdx * V_STRIDE + V_OFFSETS.AUX0, 4);
      }
    }
    if (changed && recordDirty) {
      this.stats.dirtyPushes += 1;
      if (comp) this.touchedComponents.add(comp);
    }
    return changed;
  }

  _writeProgressBinding(comp, binding, value, recordDirty = true) {
    const rounded = Math.fround(value);
    const box = computeProgressBox(binding.node, rounded, binding.kernelBox || undefined);
    const s = binding.fillPoolSlot;
    if (!Number.isInteger(s) || s < 0) throw new Error(`progress slot ${binding.def && binding.def.name} has invalid fillPoolSlot ${s}`);
    const baseF = s * V_FLOATS;
    const slotF32 = this.pool.slotF32;
    let changed = false;
    for (let i = 0; i < 4; i += 1) {
      if (!Object.is(slotF32[baseF + i], box[i])) {
        slotF32[baseF + i] = box[i];
        changed = true;
      }
    }
    if (changed && recordDirty) {
      this._markDirtyByteRange(s * V_STRIDE + V_OFFSETS.RECT, 16);
      this.stats.dirtyPushes += 1;
      this.touchedComponents.add(comp);
    }
    comp.localRects[comp.poolSlots.indexOf(s)] = box;
    return changed;
  }

  _writeVisibilityBinding(comp, binding, visible, recordDirty = true) {
    const v = Boolean(visible);
    let changedSlots = 0;
    for (let i = 0; i < binding.poolSlots.length; i += 1) {
      const s = binding.poolSlots[i];
      const op = Math.fround(v ? binding.visibleOpacities[i] : 0);
      const idx = s * V_FLOATS + OPACITY_FLOAT;
      if (!Object.is(this.pool.slotF32[idx], op)) {
        this.pool.slotF32[idx] = op;
        changedSlots += 1;
        if (recordDirty) this._markDirtyByteRange(s * V_STRIDE + V_OFFSETS.MAT_T_OPACITY_PRIM + 8, 4);
      }
    }
    if (changedSlots > 0 && recordDirty) {
      this.stats.dirtyPushes += changedSlots;
      this.touchedComponents.add(comp);
    }
    return changedSlots > 0;
  }

  _projectStateBinding(comp, binding) {
    const record = this.runtime.store._requireRecord(comp.handle);
    const views = record.views;
    let changed = false;
    for (const target of binding.targets) {
      for (const sIdx of target.poolSlots) {
        if (target.kind === 'color') {
          const idx = sIdx * V_FLOATS + COLOR_FLOAT;
          let blockChanged = false;
          for (let c = 0; c < 4; c += 1) {
            const v = Math.fround(views.f32[target.viewIndices[c]]);
            if (!Object.is(this.pool.slotF32[idx + c], v)) {
              this.pool.slotF32[idx + c] = v;
              blockChanged = true;
            }
          }
          if (blockChanged) {
            this._markDirtyByteRange(sIdx * V_STRIDE + V_OFFSETS.COLOR, 16);
            changed = true;
          }
        } else if (target.kind === 'opacity') {
          const v = Math.fround(views.f32[target.viewIndices[0]]);
          const idx = sIdx * V_FLOATS + OPACITY_FLOAT;
          if (!Object.is(this.pool.slotF32[idx], v)) {
            this.pool.slotF32[idx] = v;
            this._markDirtyByteRange(sIdx * V_STRIDE + V_OFFSETS.MAT_T_OPACITY_PRIM + 8, 4);
            changed = true;
          }
        } else if (target.kind === 'paramRow') {
          const v = Math.fround(views.f32[target.viewIndices[0]]);
          const idx = sIdx * V_FLOATS + PARAM_W_FLOAT;
          if (!Object.is(this.pool.slotF32[idx], v)) {
            this.pool.slotF32[idx] = v;
            this._markDirtyByteRange(sIdx * V_STRIDE + V_OFFSETS.HOLE_COV_PARAM + 12, 4);
            changed = true;
          }
        }
      }
    }
    if (changed) {
      this.stats.dirtyPushes += 1;
      this.touchedComponents.add(comp);
    }
    return changed;
  }

  updateSlot(handleOrKey, slotName, value, options = {}) {
    if (this.kernelController && !(options && options.__directSlotWrite)) {
      return this.kernelController.updateSlot(handleOrKey, slotName, value, options);
    }
    let comp;
    if (handleOrKey && typeof handleOrKey === 'object' && handleOrKey.__isFastComponentToken) {
      comp = handleOrKey.comp;
    } else {
      comp = this._resolveComponent(handleOrKey);
    }
    const binding = comp.bindings.get(slotName);
    if (!binding) {
      throw new Error(`updateSlot: unknown slot '${slotName}' on component '${comp.key}' (template '${comp.templateId}')`);
    }
    this.stats.slotUpdates += 1;
    this.stats.slotUpdatesByType[binding.type] += 1;

    if (options.genericRuntimePath) return this._updateSlotGenericRuntime(comp, binding, slotName, value);

    const handle = comp.handle;
    const record = this.runtime.store._requireRecord(handle);
    const views = record.views;
    const rtTpl = this.runtime.registry.get(comp.templateId);
    const rtSlot = rtTpl.slotMap.get(slotName);
    if (!rtSlot) throw new Error(`runtime: unknown slot '${slotName}' in template '${rtTpl.templateId}'`);

    let snapshotBefore = null;
    let snapshotBasePoolSlot = 0;
    if (options.trackChangedBytes) {
      snapshotBasePoolSlot = comp.poolSlots[0];
      snapshotBefore = Float32Array.from(this.pool.slotF32.subarray(
        comp.poolSlots[0] * V_FLOATS,
        (comp.poolSlots[comp.poolSlots.length - 1] + 1) * V_FLOATS,
      ));
    }
    const finish = (res) => {
      res.kernelSteps = 0;
      res.measureTextCalls = 0;
      res.pinnedL3 = this.runtime.tierController.isPinned(handle);
      if (options.includeDirtyRanges && res.dirtyRanges === undefined) res.dirtyRanges = record.dirty.snapshot().dirtyRanges;
      if (snapshotBefore) {
        const after = this.pool.slotF32.subarray(
          snapshotBasePoolSlot * V_FLOATS,
          (comp.poolSlots[comp.poolSlots.length - 1] + 1) * V_FLOATS,
        );
        const bytes = [];
        for (let i = 0; i < after.length; i += 1) {
          if (!Object.is(snapshotBefore[i], after[i])) {
            const b = snapshotBasePoolSlot * V_STRIDE + i * 4;
            bytes.push([b, b + 4]);
          }
        }
        res.changedByteIntervals = mergeDirtyRanges(bytes);
      }
      return res;
    };

    if (binding.type === 'text') {
      if (typeof value !== 'string') throw new TypeError(`updateTextSlot: text must be a string, got ${typeof value}`);
      if (this.runtime.tierController.isPinned(handle)) {
        this.runtime.tierController.recordBlocked(handle);
        return finish({ tier: 3, reason: 'circuit-open', reasonCode: 10, changed: false, blocked: true });
      }
      if (rtSlot.intrinsicWidthIsolation !== true) {
        this.runtime.tierController.recordTier(handle, 2, 1);
        return finish({ tier: 2, reason: 'text-slot-not-isolated', reasonCode: 1, changed: false });
      }
      const provider = this.runtime.advanceProvider;
      if (typeof provider !== 'function') {
        this.runtime.tierController.recordTier(handle, 2, 4);
        return finish({ tier: 2, reason: 'advance-provider-missing', reasonCode: 4, changed: false });
      }
      let measured;
      try {
        measured = provider(value, {
          handle,
          templateId: rtTpl.templateId,
          slotName: rtSlot.name,
          slot: rtSlot,
          view: record.views,
          metricsRev: record.g0.metricsRev,
          rootPx: record.g0.rootPx,
        });
      } catch (err) {
        this.runtime.tierController.recordTier(handle, 2, 4);
        return finish({ tier: 2, reason: 'advance-provider-error', reasonCode: 4, changed: false, error: err && err.message ? err.message : String(err) });
      }
      let rawWidth;
      if (typeof measured === 'number') rawWidth = measured;
      else if (measured && typeof measured === 'object' && typeof measured.width === 'number') rawWidth = measured.width;
      else rawWidth = NaN;
      const width = Math.fround(rawWidth);
      if (typeof rawWidth !== 'number' || !Number.isFinite(rawWidth) || !Number.isFinite(width) || width < 0) {
        this.runtime.tierController.recordTier(handle, 2, 4);
        return finish({ tier: 2, reason: 'advance-provider-missing', reasonCode: 4, changed: false });
      }
      const currentWidth = views.f32[rtSlot.fieldIndex];
      if (width !== currentWidth) {
        this.runtime.tierController.recordTier(handle, 2, 1);
        return finish({ tier: 2, reason: 'width-changed', reasonCode: 1, changed: false, currentWidth, nextWidth: width });
      }
      if (record.slotText[rtSlot.index] === value) {
        this.runtime.tierController.recordTier(handle, 1, 0);
        return finish({ tier: 1, reason: 'same-value', reasonCode: 0, changed: false, runtimeChanged: false, width: currentWidth, contentId: views.u32[rtSlot.contentFieldIndex], writes: 0 });
      }
      let contentId = this.runtime.contentIntern.get(value);
      if (contentId === undefined) {
        contentId = this.runtime.nextContentId;
        this.runtime.nextContentId += 1;
        this.runtime.contentIntern.set(value, contentId);
      }
      views.f32[rtSlot.fieldIndex] = width;
      views.u32[rtSlot.contentFieldIndex] = contentId;
      // Exact same block dirty ranges as writeSlotOps([SET_F32 width], [SET_U32 content]) in f32 then u32 order.
      const f32Base = rtTpl.regions.f32.base + rtSlot.fieldOffset;
      const u32Base = rtTpl.regions.u32.base + rtSlot.contentFieldOffset;
      record.dirty.addFieldRange(f32Base, f32Base + 4);
      record.dirty.addFieldRange(u32Base, u32Base + 4);
      record.slotText[rtSlot.index] = value;
      comp.textValues.set(slotName, value);
      const projected = this._writeTextBinding(handle, comp, binding, value, true);
      this.runtime.metrics.recordSlotWrite(2);
      this.runtime.tierController.recordTier(handle, 1, 0);
      this.stats.slotUpdatesChanged += projected ? 1 : 0;
      return finish({ tier: 1, reason: 'ok', reasonCode: 0, changed: true, runtimeChanged: true, width, contentId, writes: 2 });
    }

    if (binding.type === 'progress') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`updateProgressSlot: value must be a finite number, got ${String(value)}`);
      if (value < 0 || value > 1) throw new RangeError(`updateProgressSlot: value must be within [0, 1], got ${value}`);
      if (this.runtime.tierController.isPinned(handle)) {
        this.runtime.tierController.recordBlocked(handle);
        return finish({ tier: 3, reason: 'circuit-open', reasonCode: 10, changed: false, blocked: true });
      }
      const rounded = Math.fround(value);
      const current = views.f32[rtSlot.fieldIndex];
      if (rounded === current) {
        this.runtime.tierController.recordTier(handle, 1, 0);
        return finish({ tier: 1, reason: 'same-value', reasonCode: 0, changed: false, runtimeChanged: false, value: current, writes: 0 });
      }
      views.f32[rtSlot.fieldIndex] = rounded;
      comp.progressValues.set(slotName, rounded);
      const f32Base = rtTpl.regions.f32.base + rtSlot.fieldOffset;
      record.dirty.addFieldRange(f32Base, f32Base + 4);
      const projected = this._writeProgressBinding(comp, binding, rounded, true);
      this.runtime.metrics.recordSlotWrite(1);
      this.runtime.tierController.recordTier(handle, 1, 0);
      this.stats.slotUpdatesChanged += projected ? 1 : 0;
      return finish({ tier: 1, reason: 'ok', reasonCode: 0, changed: true, runtimeChanged: true, value: rounded, writes: 1 });
    }

    if (binding.type === 'visibility') {
      let val;
      if (typeof value === 'boolean') val = value ? 1 : 0;
      else if (value === 0 || value === 1) val = value;
      else throw new TypeError(`updateVisibilitySlot: visible must be boolean or 0/1, got ${String(value)}`);
      if (this.runtime.tierController.isPinned(handle)) {
        this.runtime.tierController.recordBlocked(handle);
        return finish({ tier: 3, reason: 'circuit-open', reasonCode: 10, changed: false, blocked: true });
      }
      const current = views.u16[rtSlot.fieldIndex];
      if (current === val) {
        this.runtime.tierController.recordTier(handle, 1, 0);
        return finish({ tier: 1, reason: 'same-value', reasonCode: 0, changed: false, runtimeChanged: false, visible: val === 1, value: val, writes: 0 });
      }
      views.u16[rtSlot.fieldIndex] = val;
      const u16Base = rtTpl.regions.u16.base + rtSlot.fieldOffset;
      record.dirty.addFieldRange(u16Base, u16Base + 2);
      const projected = this._writeVisibilityBinding(comp, binding, val === 1, true);
      this.runtime.metrics.recordSlotWrite(1);
      this.runtime.tierController.recordTier(handle, 1, 0);
      this.stats.slotUpdatesChanged += projected ? 1 : 0;
      return finish({ tier: 1, reason: 'ok', reasonCode: 0, changed: true, runtimeChanged: true, visible: val === 1, value: val, writes: 1 });
    }

    // state slot — mirror updateStateSlot in src/runtime/slots-update.mjs
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`updateStateSlot: stateId must be a u32 integer, got ${String(value)}`);
    }
    const statePatch = rtSlot.statePatch;
    if (statePatch && value >= statePatch.stateCount) {
      throw new RangeError(`updateStateSlot: unknown state ${value} for slot '${slotName}' (stateCount=${statePatch.stateCount}) in template '${rtTpl.templateId}'`);
    }
    if (this.runtime.tierController.isPinned(handle)) {
      this.runtime.tierController.recordBlocked(handle);
      return finish({ tier: 3, reason: 'circuit-open', reasonCode: 10, changed: false, blocked: true });
    }
    const current = views.u32[rtSlot.fieldIndex];
    if (current === value) {
      this.runtime.tierController.recordTier(handle, 1, 0);
      return finish({ tier: 1, reason: 'same-value', reasonCode: 0, changed: false, runtimeChanged: false, stateId: value, writes: 0 });
    }
    if (!statePatch) {
      this.runtime.tierController.recordTier(handle, 2, 1);
      return finish({ tier: 2, reason: 'state-patch-missing', reasonCode: 1, changed: false });
    }

    // Apply precompiled batches through InstanceStore.applyCompiledBatches so dirty tracking,
    // applySlotOps semantics and write counts are 100% identical to generic updateStateSlot.
    const result = this.runtime.store.applyCompiledBatches(handle, statePatch.compiledBatchesPerState[value]);
    const projected = this._projectStateBinding(comp, binding);
    this.runtime.metrics.recordSlotWrite(result.writes);
    this.runtime.tierController.recordTier(handle, 1, 0);
    this.stats.slotUpdatesChanged += projected ? 1 : 0;
    return finish({ tier: 1, reason: 'ok', reasonCode: 0, changed: true, runtimeChanged: true, stateId: value, writes: result.writes });
  }

  _updateSlotGenericRuntime(comp, binding, slotName, value) {
    let runtimeResult;
    let projected = false;
    if (binding.type === 'text') {
      runtimeResult = updateTextSlot(this.runtime, comp.handle, slotName, value);
      if (runtimeResult.tier === 1 && runtimeResult.changed) {
        comp.textValues.set(slotName, value);
        projected = this._writeTextBinding(comp.handle, comp, binding, value, true);
      }
    } else if (binding.type === 'progress') {
      runtimeResult = updateProgressSlot(this.runtime, comp.handle, slotName, value);
      if (runtimeResult.tier === 1 && runtimeResult.changed) projected = this._writeProgressBinding(comp, binding, runtimeResult.value, true);
    } else if (binding.type === 'state') {
      runtimeResult = updateStateSlot(this.runtime, comp.handle, slotName, value);
      if (runtimeResult.tier === 1 && runtimeResult.changed) projected = this._projectStateBinding(comp, binding);
    } else if (binding.type === 'visibility') {
      runtimeResult = updateVisibilitySlot(this.runtime, comp.handle, slotName, value);
      if (runtimeResult.tier === 1 && runtimeResult.changed) projected = this._writeVisibilityBinding(comp, binding, runtimeResult.visible, true);
    }
    return {
      tier: runtimeResult ? runtimeResult.tier : -1,
      reason: runtimeResult ? runtimeResult.reason : 'unknown',
      changed: Boolean(runtimeResult && runtimeResult.changed),
      runtimeChanged: Boolean(runtimeResult && runtimeResult.changed),
      kernelSteps: 0,
      measureTextCalls: 0,
      dirtyRanges: this.runtime.store.getDirty(comp.handle).dirtyRanges,
      pinnedL3: this.runtime.tierController.isPinned(comp.handle),
    };
  }

  getFastHandleToken(handleOrKey) {
    const comp = this._resolveComponent(handleOrKey);
    if (!comp.fastToken) comp.fastToken = { __isFastComponentToken: true, comp };
    return comp.fastToken;
  }

  _collectMergedUploadRanges(maxGapBytes) {
    if (this.dirtyOverflow) {
      this.dirtyOverflow = false;
      this.dirtyCount = 0;
      this.touchedComponents.clear();
      const total = this.pool.slotCount * V_STRIDE;
      return total > 0 ? [{ byteOffset: 0, byteLength: total }] : [];
    }
    if (this.dirtyCount === 0) return [];
    const intervals = new Array(this.dirtyCount);
    for (let i = 0; i < this.dirtyCount; i += 1) {
      intervals[i] = [this.dirtyOffsets[i], this.dirtyOffsets[i] + this.dirtyLengths[i]];
    }
    this.dirtyCount = 0;
    this.touchedComponents.clear();
    const merged = mergeDirtyRanges(intervals).map((m) => (Array.isArray(m) ? { start: m[0], end: m[1] } : m));
    if (maxGapBytes <= 0 || merged.length <= 1) {
      return merged.map((m) => ({ byteOffset: m.start, byteLength: m.end - m.start }));
    }
    const out = [{ byteOffset: merged[0].start, byteLength: merged[0].end - merged[0].start }];
    for (let i = 1; i < merged.length; i += 1) {
      const prev = out[out.length - 1];
      const prevEnd = prev.byteOffset + prev.byteLength;
      if (merged[i].start - prevEnd <= maxGapBytes) {
        const newEnd = Math.max(prevEnd, merged[i].end);
        prev.byteLength = newEnd - prev.byteOffset;
      } else {
        out.push({ byteOffset: merged[i].start, byteLength: merged[i].end - merged[i].start });
      }
    }
    return out;
  }

  flushUploads(maxGapBytes = DEFAULT_UPLOAD_MERGE_GAP_BYTES) {
    this._syncOrderAndSegments();
    let ranges = this._collectMergedUploadRanges(maxGapBytes);
    if (this.pool.fullRepack || this._needsInitialFullUpload) {
      this.pool.fullRepack = false;
      this._needsInitialFullUpload = false;
      this.dirtyCount = 0;
      this.dirtyOverflow = false;
      this.touchedComponents.clear();
      const totalBytes = this.pool.slotCount * V_STRIDE;
      ranges = totalBytes > 0 ? [{ byteOffset: 0, byteLength: totalBytes }] : [];
    }
    this.pool.pending.length = 0;
    this.stats.flushes += 1;
    let bytes = 0;
    for (let i = 0; i < ranges.length; i += 1) bytes += ranges[i].byteLength;
    this.stats.uploadedBytes += bytes;
    this.stats.uploadedRanges += ranges.length;
    this.stats.lastRawRangeCount = ranges.length;
    this.stats.lastRawRangeBytes = bytes;
    this.stats.fullRepacks = this.pool.stats.fullRepacks;
    return ranges;
  }

  clearRuntimeDirtyForAll() {
    for (let i = 0; i < this.components.length; i += 1) {
      this.runtime.store.clearDirty(this.components[i].handle);
    }
  }

  getDrawSegments() {
    this._syncOrderAndSegments();
    return this.drawSegments.map((s) => ({ ...s, poolSlots: s.poolSlots.slice() }));
  }

  // M433: fallback grouping for applyKernelDrawList. Kept out of line so the
  // explicit groupedCounts path (own-kernel-session _syncPoolFromKernel) does
  // not compile the Map/scatter pass; rotated/interleaved and 2-arg callers
  // keep the M291 behavior byte-identical.
  _groupKernelDrawItemsFallback(drawItems) {
    // M291: one flat pass builds per-component cursor ranges into a scratch
    // Int32Array instead of a Map of per-component arrays. The grouping does
    // not assume drawItems arrive component-grouped: items are scattered
    // into a flatOrder Int32Array in component-major order (each component's
    // relative order preserved), which the pack loop below consumes.
    // Components with no items keep empty slots exactly as before.
    const compIndexByKey = new Map();
    for (let ci = 0; ci < this.components.length; ci += 1) compIndexByKey.set(this.components[ci].key, ci);
    const counts = new Int32Array(this.components.length);
    let newSlotCount = 0;
    for (let i = 0; i < drawItems.length; i += 1) {
      const ci = compIndexByKey.get(drawItems[i].compKey);
      if (ci !== undefined) {
        counts[ci] += 1;
        newSlotCount += 1;
      }
    }
    // Flat item order per component: positions into drawItems, component-major.
    // fillAt starts as the per-component prefix sum and advances as a fill
    // cursor; the same running offsets are reused as run starts below.
    const flatOrder = new Int32Array(newSlotCount);
    const runStarts = new Int32Array(this.components.length);
    let acc = 0;
    for (let ci = 0; ci < this.components.length; ci += 1) {
      runStarts[ci] = acc;
      acc += counts[ci];
    }
    const fillAt = runStarts.slice();
    for (let i = 0; i < drawItems.length; i += 1) {
      const ci = compIndexByKey.get(drawItems[i].compKey);
      if (ci !== undefined) flatOrder[fillAt[ci]++] = i;
    }
    return { counts, runStarts, flatOrder, newSlotCount };
  }

  /**
   * Opt-in kernel-geometry projection entry (used only when kernelMode / kernelController is active).
   * Repacks pool.slotF32 densely [0..N) from drawItems (which carry local rects already solved by the
   * kernel), rebinds component parts/bindings to the repacked pool slots, and queues exact dirty byte
   * intervals for renderer flushUploads(). Never called on the default (kernelController=null) path.
   * M433: optional groupedCounts is the per-component drawItem count for drawItems emitted
   * component-major in this.components order; invalid shapes/values fall back to the M291 grouping.
   */
  applyKernelDrawList(drawItems, options = {}, groupedCounts = null) {
    if (!Array.isArray(drawItems)) throw new TypeError('applyKernelDrawList: drawItems must be an array');
    const prevSlotF32 = this.pool.slotF32;
    const oldSlotCount = this.pool.slotCount;

    // M433: trust the explicit counts only when they are an array or typed
    // array with one non-negative integer count per component summing to
    // drawItems.length; otherwise use the M291 Map/flatOrder grouping so
    // 2-arg, rotated and interleaved inputs stay byte-identical.
    const componentCount = this.components.length;
    let explicitGrouped = groupedCounts !== null && groupedCounts !== undefined
      && (Array.isArray(groupedCounts) || ArrayBuffer.isView(groupedCounts))
      && groupedCounts.length === componentCount;
    if (explicitGrouped) {
      let sum = 0;
      for (let ci = 0; ci < componentCount; ci += 1) {
        const c = groupedCounts[ci];
        if (typeof c !== 'number' || !Number.isInteger(c) || c < 0) { explicitGrouped = false; break; }
        sum += c;
      }
      if (explicitGrouped && sum !== drawItems.length) explicitGrouped = false;
    }
    let counts;
    let runStarts;
    let flatOrder = null;
    let newSlotCount;
    if (explicitGrouped) {
      counts = groupedCounts;
      newSlotCount = drawItems.length;
      runStarts = new Int32Array(componentCount);
      let acc = 0;
      for (let ci = 0; ci < componentCount; ci += 1) {
        runStarts[ci] = acc;
        acc += counts[ci];
      }
    } else {
      const grouping = this._groupKernelDrawItemsFallback(drawItems);
      counts = grouping.counts;
      runStarts = grouping.runStarts;
      flatOrder = grouping.flatOrder;
      newSlotCount = grouping.newSlotCount;
    }
    const neededFloats = Math.max(newSlotCount, 16) * V_FLOATS;
    let nextSlotF32 = this._kernelSpareSlotF32;
    this._kernelSpareSlotF32 = null;
    if (!nextSlotF32 || nextSlotF32.length !== neededFloats) nextSlotF32 = new Float32Array(neededFloats);

    let cursor = 0;
    for (let ci = 0; ci < this.components.length; ci += 1) {
      const comp = this.components[ci];
      const itemCount = counts[ci];
      const slots = new Array(itemCount);
      const partsByNode = new Map();
      const localRects = new Array(itemCount);
      const baseOps = new Array(itemCount);
      const runStart = runStarts[ci];
      for (let k = 0; k < itemCount; k += 1) {
        const rawItem = explicitGrouped
          ? drawItems[runStart + k]
          : drawItems[flatOrder[runStart + k]];
        // M428 (A2): only glyph items are rewritten by snapKernelGlyphItem; every
        // other kind passes through unchanged, so skip the call for them.
        const item = this.glyphMetrics && rawItem && rawItem.kindLabel === 'glyph'
          ? snapKernelGlyphItem(rawItem, this.glyphMetrics)
          : rawItem;
        const poolSlot = cursor;
        cursor += 1;
        writeKernelInstanceF32(nextSlotF32, poolSlot * V_FLOATS, item);
        slots[k] = poolSlot;
        const localRect = item.localRect.slice();
        localRects[k] = localRect;
        baseOps[k] = item.baseOpacity !== undefined ? item.baseOpacity : item.opacity;
        let parts = partsByNode.get(item.nodeId);
        if (!parts) { parts = []; partsByNode.set(item.nodeId, parts); }
        parts.push({ kindLabel: item.kindLabel, poolSlot, node: item.node, localRect, quadIndex: item.quadIndex });
      }
      comp.poolSlots = slots;
      comp.localRects = localRects;
      comp.baseOpacities = baseOps;
      comp.nodeParts = partsByNode;
    }

    this.pool.slotF32 = nextSlotF32;
    // M311-R2: the kernel repack replaces slotF32 with a live-count buffer;
    // grow packedF32 to cover it too so pool.setOrder()/flush() consumers
    // never see a short packed buffer (the _addPoolSlot growth path already
    // keeps both buffers covered — this was missing on the rebind path).
    if (nextSlotF32.length > this.pool.packedF32.length) {
      const grownPacked = new Float32Array(Math.max(nextSlotF32.length, this.pool.packedF32.length * 2));
      grownPacked.set(this.pool.packedF32);
      this.pool.packedF32 = grownPacked;
    }
    try {
      for (const comp of this.components) {
        const rtTemplate = this.runtime.registry.get(comp.templateId);
        for (const slotDef of comp.compiled.slots) {
          const binding = comp.bindings.get(slotDef.name);
          if (!binding) continue;
          if (slotDef.type === 'text') {
            const parts = comp.nodeParts.get(slotDef.nodeId) || [];
            const quadSlots = new Array(parts.length);
            const floatOffsets = new Int32Array(parts.length);
            for (let pi = 0; pi < parts.length; pi += 1) {
              const s = parts[pi].poolSlot;
              quadSlots[pi] = s;
              floatOffsets[pi] = s * V_FLOATS + AUX0_FLOAT;
            }
            binding.quadPoolSlots = quadSlots;
            binding.glyphFloatOffsets = floatOffsets;
            binding.blockSlot = quadSlots.length > 0 ? quadSlots[0] : -1;
            if (!binding.prototypeTextBlock) {
              const box = binding.kernelBox || binding.node.box;
              binding.geometry = this._sharedTextGeometry(comp.compiled, binding.node, this.glyphMetrics, box);
              // M428 (A3): the kernel draw items already carry the glyph indexes
              // (snapKernelGlyphItem page-encodes native slots) that
              // writeKernelInstanceF32 stored into AUX0, so the rebind no longer
              // rewrites pool AUX0 through _writeTextBinding; scratchGlyphs stays
              // lazily allocated until the first slot update.
            }
          } else if (slotDef.type === 'progress') {
            const parts = comp.nodeParts.get(slotDef.nodeId) || [];
            let fillPart = null;
            let trackPart = null;
            for (let pi = 0; pi < parts.length; pi += 1) {
              if (!fillPart && parts[pi].kindLabel === 'fill') fillPart = parts[pi];
              else if (!trackPart && parts[pi].kindLabel === 'track') trackPart = parts[pi];
              if (fillPart && trackPart) break;
            }
            binding.fillPoolSlot = fillPart ? fillPart.poolSlot : -1;
            const kernelBox = trackPart
              ? [trackPart.localRect[0], trackPart.localRect[1], trackPart.localRect[2] - trackPart.localRect[0], trackPart.localRect[3] - trackPart.localRect[1]]
              : (binding.kernelBox || binding.node.box);
            binding.kernelBox = kernelBox;
            const curP = comp.progressValues && comp.progressValues.has(slotDef.name)
              ? comp.progressValues.get(slotDef.name)
              : binding.node.initialProgress;
            if (binding.fillPoolSlot >= 0) {
              const box = computeProgressBox(binding.node, curP, kernelBox);
              const s = binding.fillPoolSlot;
              const baseF = s * V_FLOATS;
              nextSlotF32[baseF] = box[0];
              nextSlotF32[baseF + 1] = box[1];
              nextSlotF32[baseF + 2] = box[2];
              nextSlotF32[baseF + 3] = box[3];
            }
          } else if (slotDef.type === 'visibility') {
            const parts = comp.nodeParts.get(slotDef.nodeId) || [];
            const visSlots = new Array(parts.length);
            const visOps = new Array(parts.length);
            for (let pi = 0; pi < parts.length; pi += 1) {
              visSlots[pi] = parts[pi].poolSlot;
              visOps[pi] = parts[pi].node.visibleOpacity !== undefined ? parts[pi].node.visibleOpacity : parts[pi].node.opacity;
            }
            binding.poolSlots = visSlots;
            binding.visibleOpacities = visOps;
            const curVis = this.runtime.store._requireRecord(comp.handle).views.u16[rtTemplate.visibleFlagField.index] === 1;
            for (let si = 0; si < visSlots.length; si += 1) {
              nextSlotF32[visSlots[si] * V_FLOATS + OPACITY_FLOAT] = curVis ? visOps[si] : 0;
            }
          } else if (slotDef.type === 'state') {
            const defTargets = binding.def.targets || [];
            const targets = new Array(defTargets.length);
            for (let ti = 0; ti < defTargets.length; ti += 1) {
              const t = defTargets[ti];
              const tParts = comp.nodeParts.get(t.nodeId) || [];
              const tSlots = new Array(tParts.length);
              for (let pi = 0; pi < tParts.length; pi += 1) tSlots[pi] = tParts[pi].poolSlot;
              const tIndices = new Array(t.fields.length);
              for (let fi = 0; fi < t.fields.length; fi += 1) tIndices[fi] = rtTemplate.fieldMap.get(t.fields[fi]).index;
              targets[ti] = { kind: t.kind, poolSlots: tSlots, viewIndices: tIndices };
            }
            binding.targets = targets;
            this._projectStateBinding(comp, binding);
          }
        }
        this._applyComponentTranslation(comp, comp.placement.offsetX || 0, comp.placement.offsetY || 0, false);
      }
    } catch (err) {
      this.pool.slotF32 = prevSlotF32;
      throw err;
    }

    this.pool.slotCount = newSlotCount;
    this.pool.fullRepack = false;
    this.dirtyCount = 0;
    this.dirtyOverflow = false;
    const identityOrder = new Array(newSlotCount);
    for (let oi = 0; oi < newSlotCount; oi += 1) identityOrder[oi] = oi;
    this._order = identityOrder;
    this.orderDirty = true;

    if (options.fullUpload || this._needsInitialFullUpload) {
      this._needsInitialFullUpload = false;
      this.pool.fullRepack = true;
    } else {
      // M291: same differing-run scan, but intervals go straight into the
      // preallocated dirty queues. The scan emits ascending byte order, so
      // the mergeDirtyRanges sort pass is unnecessary; adjacent/overlapping
      // vec4 blocks are still coalesced inline against the last queued
      // entry, keeping dirtyCount / lastPoolDirtyByteRanges byte-identical
      // to the old mergeDirtyRanges output. Runs are expanded to 16-byte
      // vec4 blocks exactly as before: floor(start/4)*16 .. ceil(end/4)*16,
      // with the trailing tail (new beyond old, or shrunk slots) forced dirty.
      const oldFloats = oldSlotCount * V_FLOATS;
      const newFloats = newSlotCount * V_FLOATS;
      const scanLimit = Math.max(oldSlotCount, newSlotCount) * V_FLOATS;
      for (let i = 0; i < scanLimit; i += 1) {
        let differs;
        if (i >= newFloats) {
          differs = true;
        } else if (i < oldFloats) {
          differs = !Object.is(prevSlotF32[i], nextSlotF32[i]);
        } else {
          differs = !Object.is(0, nextSlotF32[i]);
        }
        if (!differs) continue;
        const runStart = i;
        i += 1;
        while (i < scanLimit) {
          // Past the new float count every float differs (shrunk tail), exactly
          // like the old fused `i >= newFloats ||` scan, so a shrinking repack
          // queues one merged tail interval instead of per-vec4 fragments.
          if (i < newFloats) {
            const d = i < oldFloats ? !Object.is(prevSlotF32[i], nextSlotF32[i]) : !Object.is(0, nextSlotF32[i]);
            if (!d) break;
          }
          i += 1;
        }
        i -= 1;
        const byteStart = Math.floor(runStart / 4) * 16;
        const byteEnd = Math.ceil((i + 1) / 4) * 16;
        if (byteEnd > byteStart) {
          if (this.dirtyCount >= this.dirtyOffsets.length) this._growDirtyQueues();
          if (this.dirtyCount < this.dirtyOffsets.length) {
            // Inline coalesce against the last queued entry, matching
            // mergeDirtyRanges (interval[0] <= lastEnd merges): runs arrive
            // in ascending byte order, so only the tail entry can touch.
            const last = this.dirtyCount - 1;
            if (last >= 0 && byteStart <= this.dirtyOffsets[last] + this.dirtyLengths[last]) {
              const mergedEnd = Math.max(this.dirtyOffsets[last] + this.dirtyLengths[last], byteEnd);
              this.dirtyLengths[last] = mergedEnd - this.dirtyOffsets[last];
            } else {
              this.dirtyOffsets[this.dirtyCount] = byteStart;
              this.dirtyLengths[this.dirtyCount] = byteEnd - byteStart;
              this.dirtyCount += 1;
            }
          } else {
            this.dirtyOverflow = true;
          }
        }
      }
    }
    this.stats.geometryUpdates += 1;
    this._syncOrderAndSegments();
    this._kernelSpareSlotF32 = prevSlotF32 !== nextSlotF32 && prevSlotF32.length === neededFloats ? prevSlotF32 : null;
    return { slotCount: newSlotCount, previousSlotCount: oldSlotCount, dirtyRangeCount: this.dirtyCount };
  }

  getLogicalBoxes(handleOrKey) {
    const out = [];
    const list = handleOrKey !== undefined ? [this._resolveComponent(handleOrKey)] : this.components;
    for (const comp of list) {
      for (let i = 0; i < comp.poolSlots.length; i += 1) {
        const s = comp.poolSlots[i];
        const base = s * V_FLOATS;
        const rx0 = this.pool.slotF32[base];
        const ry0 = this.pool.slotF32[base + 1];
        const rx1 = this.pool.slotF32[base + 2];
        const ry1 = this.pool.slotF32[base + 3];
        const tx = this.pool.slotF32[base + TRANS_FLOAT];
        const ty = this.pool.slotF32[base + TRANS_FLOAT + 1];
        const opacity = this.pool.slotF32[base + OPACITY_FLOAT];
        const primRaw = this.pool.slotF32[base + PRIM_FLOAT];
        const primMode = primRaw % 256;
        const rawGlyphIndex = primMode === PRIM_MODE_GLYPH ? this.pool.slotF32[base + AUX0_FLOAT] : null;
        // M318: pool AUX0 carries the atlas-page-addressed glyph index (page*96+slot)
        // for native-size pages; the logical box view reports the code-point slot and
        // discloses the raw atlas index when the two differ.
        const glyphIndex = rawGlyphIndex === null ? null : decodeAtlasGlyphIndex(rawGlyphIndex);
        const box = {
          componentIndex: comp.index,
          componentKey: comp.key,
          templateName: comp.templateName,
          poolSlot: s,
          primMode,
          kind: primMode === PRIM_MODE_GLYPH ? 'glyph' : (primMode === PRIM_MODE.RING ? 'ring' : (primMode === PRIM_MODE.GRADIENT ? 'gradient' : 'vector')),
          opacity,
          glyphIndex,
          rect: [rx0 + tx, ry0 + ty, rx1 + tx, ry1 + ty],
        };
        if (rawGlyphIndex !== null && rawGlyphIndex !== glyphIndex) box.atlasGlyphIndex = rawGlyphIndex;
        out.push(box);
      }
    }
    return out;
  }

  getComponentPlacement(handleOrKey) {
    const comp = this._resolveComponent(handleOrKey);
    const g0 = this.runtime.store.getG0State(comp.handle);
    return {
      key: comp.key,
      x: this.runtime.readField(comp.handle, 'rect.x0'),
      y: this.runtime.readField(comp.handle, 'rect.y0'),
      offsetX: g0.offsetX,
      offsetY: g0.offsetY,
    };
  }

  getLogicalSlotValues(handleOrKey) {
    const comp = this._resolveComponent(handleOrKey);
    const record = this.runtime.store._requireRecord(comp.handle);
    const out = {};
    for (const slotDef of comp.compiled.slots) {
      if (slotDef.type === 'progress') {
        out[slotDef.name] = record.views.f32[slotDef.index !== undefined ? 0 : 0];
        const fld = this.runtime.registry.get(comp.templateId).fieldMap.get(slotDef.progressFieldName);
        out[slotDef.name] = record.views.f32[fld.index];
      } else if (slotDef.type === 'visibility') {
        const fld = this.runtime.registry.get(comp.templateId).visibleFlagField;
        out[slotDef.name] = record.views.u16[fld.index] === 1;
      } else if (slotDef.type === 'state') {
        const fld = this.runtime.registry.get(comp.templateId).fieldMap.get(slotDef.stateFieldName);
        out[slotDef.name] = record.views.u32[fld.index];
      }
    }
    for (const [name, val] of comp.textValues.entries()) out[name] = val;
    return out;
  }

  snapshotComponentValues(handleOrKey) {
    const comp = this._resolveComponent(handleOrKey);
    const views = this.runtime.getInstanceView(comp.handle);
    const tpl = this.runtime.registry.get(comp.templateId);
    const values = {};
    for (const field of tpl.fields) {
      values[field.name] = views[field.type][field.index];
    }
    return values;
  }
}

export { PRIM_MODE };
