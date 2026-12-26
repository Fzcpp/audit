// ASCII bitmap glyph atlas layout + precomputed advance table.
// measureText is used ONLY when a glyph is baked into the atlas (once per baked glyph);
// layoutTextQuads() and every updateSlot('...', text) path use pure table lookups and
// integer arithmetic with zero measureText / layout-kernel calls for already-baked glyphs.
// M262: the first mount bakes only the glyph subset actually used by that mount
// (collectUsedGlyphCodePoints); glyphs that appear later are baked lazily, one measureText
// each, via bakeGlyphsIntoAtlas(). Slot index, grid layout and UVs are a pure function of
// the code point, so a subset/lazily baked glyph lands in exactly the same cell with
// exactly the same pixels as a full-charset bake.
// M318: on even integer DPRs the atlas also stacks native-size pages
// (pages 1..ATLAS_NATIVE_PAGE_MAX, one per device fontPx = fontSize*dpr) baked
// with `bold Ppx Consolas`; the page's cell is sampled 1:1 by a
// (cellW-1)/dpr x (cellH-1)/dpr quad (draw-plan native geometry), so the
// candidate glyph raster matches Chrome's same-size DOM raster instead of the
// 48px supersampled shape. Page addressing reuses glyphIndex (page*96+slot),
// advance measuring stays on the 48px base page, and odd DPRs keep the legacy bake.
// M318-R1: the atlas canvas height is sized by the resolved native page plan
// (atlasRowsForNativePages) instead of always reserving all 30 rows: a plan with
// no native page (DPR1/odd DPR/fallback) allocates only the base 512x432 page,
// so DPR1 pays no extra canvas/clear/upload bytes. resolveNativeGlyphPlan clamps
// the native page count to the renderer's MAX_TEXTURE_SIZE (see below) and falls
// back to the base-only plan when even the base page cannot fit (Renderer guards
// + discloses this).
// M333: pages are packed in ATLAS_PAGE_COLS side-by-side columns instead of a
// single 2160px stack: page p sits at column band p % 2, row band floor(p / 2).
// The base page keeps its 16x6 (512x432) cell layout, so a base-only plan still
// allocates the exact M318-R1 512x432 atlas; base + 4 native pages fit a
// 1024x1296 texture, inside the WebGL2 guaranteed minimum MAX_TEXTURE_SIZE 2048
// on both axes, so a 2048 device keeps all four native pages (no 22px fallback).
// The shader derives page = floor(g / 96) and slot = g - page*96 from the glyph
// index and maps them to the global 32-column grid (col band * 16 + slot % 16,
// row band * 6 + floor(slot / 16)); glyphIndex encoding stays page * 96 + slot.
// M279: bake cost profiling (fake-DOM, pure Node) showed the per-batch context setup and
// per-glyph fixed work were the only locally eliminable costs: ctx.font is now configured
// at most once per context (re-checked by state read-back per bake, never assumed), a bake
// with nothing to do returns before touching the context at all, repeated code points
// inside one batch are measured/filled once even without a bakedSlots table, and the
// sub-segment timers run only when a segments record is actually requested. Advance values,
// cell origins, fillText coordinates, baked-slot accounting and the boot boundary are
// unchanged; see test/mountir-kernel/m279-atlas-bake.test.mjs.
// M324: canvas measureText (in the bold 48px Consolas atlas face) stays the default source
// of metrics.advances: the boot FontShaper is opened on a different face (system Arial),
// and Chrome 159 probe shows 0/95 ASCII advances equal the atlas face while a FontShaper
// opened on Consolas matches 95/95 bit-for-bit (24..48px). bakeGlyphsIntoAtlas therefore
// accepts an explicit opt-in metrics.advanceSource (function / advanceFor / getAdvance /
// Map) whose finite non-negative values replace ctx.measureText for those glyphs; invalid
// or missing values fall back to canvas measureText per glyph and are counted honestly.
// See test/mountir-kernel/m324-atlas-advance-source.test.mjs.
// M463: an advance source carries a face identity contract. A source is trusted
// to replace canvas measureText only when it declares an atlasFaceIdentity that
// matches the atlas face fingerprint (bold 48px Consolas, 2048 upem, every ASCII
// glyph 26.390625px = 1126/2048 em) AND — for the verified factory — its actual
// 95 ASCII advances match that fingerprint. A missing, malformed or mismatched
// identity rejects the whole source; each glyph then falls back to ctx.measureText
// with honest measureTextCalls/advanceSourceCalls accounting. Sources with no
// identity claim at all (pre-M463 direct M324 injection) keep their exact behavior.
// See test/mountir-kernel/m463-atlas-advance-source-wiring.test.mjs.
// M432 (M419 O1): buildGlyphAtlas records the ordered used code-point list on the
// metrics table when the resolved plan has native pages; the first
// ensureNativeGlyphPages call for that table reuses it instead of rescanning the
// bundle/instances (the DPR2 second full scan). The handoff is one-shot so later
// mounts still scan their own instances; an explicit options.usedCodePoints set
// takes precedence. M419 O2 (skip the redundant clearRect on a fresh canvas) is
// opt-in via options.skipClearRect: the default call is pinned by existing
// regression tests (m318) and the browser-side gain is unproven.

export const ATLAS_FIRST_CODE = 0x20;
export const ATLAS_LAST_CODE = 0x7e;
export const ATLAS_CHARSET = Array.from(
  { length: ATLAS_LAST_CODE - ATLAS_FIRST_CODE + 1 },
  (_, i) => String.fromCharCode(ATLAS_FIRST_CODE + i),
);
export const ATLAS_GLYPH_COUNT = ATLAS_CHARSET.length;
export const ATLAS_FONT_SIZE = 48;
export const ATLAS_CELL_W = ATLAS_FONT_SIZE * 2 / 3;
export const ATLAS_CELL_H = ATLAS_FONT_SIZE * 3 / 2;
export const ATLAS_COLS = 16;
export const ATLAS_BASE_ROWS = Math.ceil(ATLAS_GLYPH_COUNT / ATLAS_COLS);
// M318: the atlas is a set of full-charset pages. Page 0 is the legacy 48px
// raster; pages 1..ATLAS_NATIVE_PAGE_MAX hold native-size rasters baked at the
// device font size (fontSize*dpr) so an even-DPR quad can sample them 1:1.
// A page-addressed glyph is slotBase + slotIndex with slotBase = pageIndex *
// ATLAS_PAGE_SLOTS. M333: pages are packed two per row band (ATLAS_PAGE_COLS)
// so base + 4 native pages need 1024x1296 instead of 512x2160; the shader
// decodes page = floor(g / 96) and maps slot to the global grid.
// M318-R1: ATLAS_ROWS / ATLAS_HEIGHT are the maximum packed capacity, not the
// allocation every mount pays; see atlasRowsForNativePages / atlasWidthForPlan /
// atlasHeightForPlan.
export const ATLAS_PAGE_COLS = 2;
export const ATLAS_PAGE_SLOTS = ATLAS_BASE_ROWS * ATLAS_COLS;
export const ATLAS_NATIVE_PAGE_MAX = 4;
export const ATLAS_PAGE_MAX = 1 + ATLAS_NATIVE_PAGE_MAX;
export const ATLAS_PAGE_ROW_BANDS = Math.ceil(ATLAS_PAGE_MAX / ATLAS_PAGE_COLS);
export const ATLAS_ROWS = ATLAS_PAGE_ROW_BANDS * ATLAS_BASE_ROWS;
// ATLAS_WIDTH is one page column (the base page width); ATLAS_MAX_WIDTH is the
// full two-column capacity width.
export const ATLAS_WIDTH = ATLAS_COLS * ATLAS_CELL_W;
export const ATLAS_MAX_WIDTH = ATLAS_PAGE_COLS * ATLAS_WIDTH;
export const ATLAS_HEIGHT = ATLAS_ROWS * ATLAS_CELL_H;
export const ATLAS_BASE_HEIGHT = ATLAS_BASE_ROWS * ATLAS_CELL_H;

function clampPageIndex(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.max(0, Math.min(ATLAS_NATIVE_PAGE_MAX, n));
}

// M333: layout of one page in the packed atlas (page p at column band p % 2,
// row band floor(p / 2)). Page 0 is at (0, 0), so base-page coordinates and the
// 512x432 base-only atlas are unchanged from M318-R1.
export function atlasPageLayout(pageIndex) {
  const page = typeof pageIndex === 'number' && Number.isFinite(pageIndex) && pageIndex > 0
    ? Math.floor(pageIndex)
    : 0;
  const colBand = page % ATLAS_PAGE_COLS;
  const rowBand = Math.floor(page / ATLAS_PAGE_COLS);
  return {
    page,
    colBand,
    rowBand,
    originX: colBand * ATLAS_WIDTH,
    originY: rowBand * ATLAS_BASE_HEIGHT,
  };
}

// M318-R1 / M333: rows, height and width for a plan with `nativePageCount`
// native pages (the plan's maxPageIndex, 0..4); the base page is always present
// at band (0, 0). One or two pages share the first row band (width 512 / 1024),
// three or four pages need two row bands (height 864), five pages three bands
// (height 1296). ATLAS_WIDTH is used until a second page column is populated.
export function atlasRowsForNativePages(nativePageCount) {
  const pages = 1 + clampPageIndex(nativePageCount);
  return Math.ceil(pages / ATLAS_PAGE_COLS) * ATLAS_BASE_ROWS;
}

export function atlasHeightForNativePages(nativePageCount) {
  return atlasRowsForNativePages(nativePageCount) * ATLAS_CELL_H;
}

export function atlasWidthForNativePages(nativePageCount) {
  const pages = 1 + clampPageIndex(nativePageCount);
  return pages > 1 ? ATLAS_MAX_WIDTH : ATLAS_WIDTH;
}

export function atlasWidthForPlan(plan) {
  if (!plan || !plan.ok || !(plan.maxPageIndex >= 0)) return ATLAS_WIDTH;
  return atlasWidthForNativePages(plan.maxPageIndex);
}

export function atlasHeightForPlan(plan) {
  if (!plan || !plan.ok || !(plan.maxPageIndex >= 0)) return ATLAS_BASE_HEIGHT;
  return atlasHeightForNativePages(plan.maxPageIndex);
}

// M318-R1: shader u_atlasRect for an actual atlas width/height. The cell's
// [0.5, cellW-0.5] x [0.5, cellH-0.5] texel-center mapping is independent of the
// texture width/height, so a 512x432 DPR1 atlas and the 1024x1296 capacity atlas
// sample every cell identically.
export function atlasRectUniform(atlasWidth = ATLAS_MAX_WIDTH, atlasHeight = ATLAS_HEIGHT) {
  const w = atlasWidth > 0 ? atlasWidth : ATLAS_MAX_WIDTH;
  const h = atlasHeight > 0 ? atlasHeight : ATLAS_HEIGHT;
  return [ATLAS_CELL_W / w, ATLAS_CELL_H / h, 0.5 / w, 0.5 / h];
}

// M318-R1: WebGL2 guarantees MAX_TEXTURE_SIZE >= 2048. Used as the fail-safe
// clamp for a live renderer whose limit could not be read (never allocate an
// unguarded capacity atlas on an unknown device).
export const WEBGL2_MIN_MAX_TEXTURE_SIZE = 2048;

// M318-R1 / M333: how many native pages fit inside a WebGL2 MAX_TEXTURE_SIZE
// limit (both width and height) with the 2-column packing. Returns -1 when even
// the base page (512x432) cannot fit; 0 when only the single-page column fits
// (512..1023); above 1024 both page columns are usable and capacity is
// ATLAS_PAGE_COLS * floor(limit / ATLAS_BASE_HEIGHT) pages. At the WebGL2
// minimum 2048 the capacity is 8 pages >= 5, so all 4 native pages fit.
export function maxNativePagesForTextureSize(maxTextureSize) {
  if (typeof maxTextureSize !== 'number' || !Number.isFinite(maxTextureSize) || maxTextureSize <= 0) {
    return ATLAS_NATIVE_PAGE_MAX;
  }
  const limit = Math.floor(maxTextureSize);
  if (limit < ATLAS_WIDTH || limit < ATLAS_BASE_HEIGHT) return -1;
  if (limit < ATLAS_MAX_WIDTH) return 0;
  const pageRowBands = Math.floor(limit / ATLAS_BASE_HEIGHT);
  const pageCapacity = pageRowBands * ATLAS_PAGE_COLS;
  return Math.max(0, Math.min(ATLAS_NATIVE_PAGE_MAX, pageCapacity - 1));
}
export const ATLAS_FONT = `bold ${ATLAS_FONT_SIZE}px Consolas, "Courier New", monospace`;
export const FALLBACK_ADVANCE_EM = 0.6;
// M463: atlas face identity/fingerprint. Chrome 159 measured every ASCII glyph in
// the atlas face at 26.390625px (1126/2048 em); a Consolas provider opened at
// 24px scales to the same 95/95 value, while the boot Arial layout face matches
// 0/95. A source may only bypass canvas measureText when its declared identity
// equals this contract.
export const ATLAS_FACE_UNITS_PER_EM = 2048;
export const ATLAS_FACE_ASCII_UNITS = 1126;
export const ATLAS_FACE_ASCII_ADVANCE_PX = (ATLAS_FONT_SIZE * ATLAS_FACE_ASCII_UNITS) / ATLAS_FACE_UNITS_PER_EM;
export const ATLAS_FACE_IDENTITY = Object.freeze({
  atlasFont: ATLAS_FONT,
  fontSizePx: ATLAS_FONT_SIZE,
  unitsPerEm: ATLAS_FACE_UNITS_PER_EM,
  asciiAdvancePx: ATLAS_FACE_ASCII_ADVANCE_PX,
  asciiGlyphCount: ATLAS_GLYPH_COUNT,
  asciiFirstCode: ATLAS_FIRST_CODE,
  asciiLastCode: ATLAS_LAST_CODE,
  verified: true,
});
// M318: native glyph pages are enabled when the device font size lands on a
// 1:1 texel grid. The shader maps the cell's [0.5, cellW-0.5] x [0.5, cellH-0.5]
// texel-center range across the quad; with a quad of (cellW-1, cellH-1) device
// pixels, every output pixel samples an exact texel center only when the quad
// origin is a half-integer device pixel. That parity holds for even integer DPRs
// (center*dpr and baseline*dpr are integers, (cellW-1)/2 is a half), so odd DPRs
// keep the M315 supersampled path. The 48px base page already satisfies the
// native cell layout (center 16, baseline 53) and is reused for fontPx 48.
export const NATIVE_GLYPH_MIN_DPR = 2;
export const NATIVE_GLYPH_MAX_FONT_PX = 50;
// Nominal design baseline below the cell top (cellH/2 + 0.35*fontSize). At the
// 48px bake this is 36 + 16.8 = 52.8 atlas px.
export const ATLAS_BASELINE_OFFSET = ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35;
// M315: Canvas 2D snaps the alphabetic baseline to an integer device pixel; measured
// on Chrome 159 at 48px, fillText baselines 52.5/52.8/53.0 rasterize identically with
// the glyph bottom edge at row 53. Bake at the explicit integer so the atlas bitmap's
// baseline is exactly the value the engine's geometry model references on every
// rasterizer (pixels unchanged on Chrome).
export const ATLAS_RASTER_BASELINE = Math.round(ATLAS_BASELINE_OFFSET);
// M315: the glyph shader samples atlas texel centers [0.5, cellH-0.5] across the
// quad height (u_atlasRect inset 0.5px on both cell edges). This returns where the
// atlas baseline actually lands below the quad top for a quad of height quadH.
export function glyphQuadBaselineOffset(quadH, cellH = ATLAS_CELL_H, rasterBaseline = ATLAS_RASTER_BASELINE) {
  if (!(cellH > 1)) return 0;
  return ((rasterBaseline - 0.5) / (cellH - 1)) * quadH;
}

export function nativeAtlasFont(fontPx) {
  return `bold ${fontPx}px Consolas, "Courier New", monospace`;
}

export function isNativeGlyphPxEligible(fontPx, dpr) {
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < NATIVE_GLYPH_MIN_DPR || dpr % 2 !== 0) return false;
  if (typeof fontPx !== 'number' || !Number.isFinite(fontPx) || !(fontPx > 0)) return false;
  if (fontPx === ATLAS_FONT_SIZE) return true;
  return fontPx <= NATIVE_GLYPH_MAX_FONT_PX;
}

export function collectTextFontSizes(bundle) {
  const sizes = new Set();
  const raw = bundle && bundle.templates;
  const templates = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
  for (const tpl of templates) {
    const nodes = tpl && Array.isArray(tpl.nodes) ? tpl.nodes : [];
    for (const node of nodes) {
      if (!node || node.kind !== 'text' || node.prototypeTextBlock) continue;
      const fs = typeof node.fontSize === 'number' ? node.fontSize : Number(node.fontSize);
      if (Number.isFinite(fs) && fs > 0) sizes.add(fs);
    }
  }
  return sizes;
}

// Pure deterministic page plan shared by the engine (draw-plan mount) and the
// DOM mirror (capture) so both resolve the same per-fontSize geometry. At most
// ATLAS_NATIVE_PAGE_MAX distinct non-48px device font sizes get a native page
// (ascending fontPx order); any extra size keeps the M315 legacy path. fontPx 48
// always reuses the base page (pageIndex 0, slotBase 0).
// M318-R1: maxTextureSize (optional, from renderer gl.getParameter(MAX_TEXTURE_SIZE))
// clamps the page count to what fits the texture limit; sizes beyond the clamp
// (or all sizes when even the base page cannot fit) stay on the legacy path.
// maxPageIndex === 0 means only the base 48px page is needed (no extra rows).
export function resolveNativeGlyphPlan({ fontSizes, dpr, maxTextureSize } = {}) {
  const plan = {
    dpr,
    ok: false,
    nativePxSet: new Set(),
    pageByPx: new Map(),
    maxPageIndex: 0,
    pageLimit: ATLAS_NATIVE_PAGE_MAX,
    requestedNativePages: 0,
    maxTextureSize: null,
    clampedByMaxTextureSize: false,
    disabledReason: null,
  };
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < NATIVE_GLYPH_MIN_DPR || dpr % 2 !== 0) return plan;
  const hasTextureLimit = typeof maxTextureSize === 'number' && Number.isFinite(maxTextureSize) && maxTextureSize > 0;
  if (hasTextureLimit) {
    plan.maxTextureSize = maxTextureSize;
    const limit = maxNativePagesForTextureSize(maxTextureSize);
    if (limit < 0) {
      plan.disabledReason = 'max-texture-size';
      return plan;
    }
    plan.pageLimit = limit;
  }
  if (isNativeGlyphPxEligible(ATLAS_FONT_SIZE, dpr)) {
    plan.nativePxSet.add(ATLAS_FONT_SIZE);
    plan.pageByPx.set(ATLAS_FONT_SIZE, { P: ATLAS_FONT_SIZE, pageIndex: 0, slotBase: 0 });
  }
  const eligible = [];
  for (const f of fontSizes || []) {
    const P = f * dpr;
    if (isNativeGlyphPxEligible(P, dpr) && P !== ATLAS_FONT_SIZE) eligible.push(P);
  }
  const unique = [...new Set(eligible)].sort((a, b) => a - b);
  plan.requestedNativePages = unique.length;
  const cap = Math.min(ATLAS_NATIVE_PAGE_MAX, plan.pageLimit);
  let pageIndex = 1;
  for (const P of unique) {
    if (pageIndex > cap) break;
    plan.nativePxSet.add(P);
    plan.pageByPx.set(P, { P, pageIndex, slotBase: pageIndex * ATLAS_PAGE_SLOTS });
    pageIndex += 1;
  }
  plan.maxPageIndex = pageIndex - 1;
  plan.clampedByMaxTextureSize = hasTextureLimit && plan.pageLimit < ATLAS_NATIVE_PAGE_MAX && unique.length > plan.pageLimit;
  plan.ok = plan.nativePxSet.size > 0;
  return plan;
}

export function nativeGlyphPageForFontSize(plan, fontSize) {
  if (!plan || !plan.ok) return null;
  const P = fontSize * plan.dpr;
  if (!(typeof P === 'number' && Number.isFinite(P) && P > 0)) return null;
  if (!plan.nativePxSet || typeof plan.nativePxSet.has !== 'function' || !plan.nativePxSet.has(P)) return null;
  return plan.pageByPx && typeof plan.pageByPx.get === 'function' ? (plan.pageByPx.get(P) || null) : null;
}

export function encodeAtlasGlyphIndex(slotBase, slotIndex) {
  if (!(slotIndex >= 0)) return -1;
  const base = slotBase > 0 ? slotBase : 0;
  return base > 0 ? base + slotIndex : slotIndex;
}

export function decodeAtlasGlyphIndex(atlasIndex) {
  if (!(atlasIndex >= 0)) return atlasIndex;
  return atlasIndex >= ATLAS_PAGE_SLOTS ? atlasIndex % ATLAS_PAGE_SLOTS : atlasIndex;
}

export function glyphSlotIndex(codePoint) {
  if (!Number.isInteger(codePoint) || codePoint < ATLAS_FIRST_CODE || codePoint > ATLAS_LAST_CODE) {
    return -1;
  }
  return codePoint - ATLAS_FIRST_CODE;
}

export function glyphCellOrigin(slotIndex) {
  if (!(slotIndex >= ATLAS_PAGE_SLOTS)) {
    const col = slotIndex % ATLAS_COLS;
    const row = Math.floor(slotIndex / ATLAS_COLS);
    return { col, row, x: col * ATLAS_CELL_W, y: row * ATLAS_CELL_H };
  }
  // M333: page-addressed indexes decode to their packed page position
  // (column band page % 2, row band floor(page / 2)); base-page indexes
  // (< ATLAS_PAGE_SLOTS) keep the exact M318 16x6 coordinates.
  const page = Math.floor(slotIndex / ATLAS_PAGE_SLOTS);
  const slot = slotIndex - page * ATLAS_PAGE_SLOTS;
  const layout = atlasPageLayout(page);
  const col = layout.colBand * ATLAS_COLS + (slot % ATLAS_COLS);
  const row = layout.rowBand * ATLAS_BASE_ROWS + Math.floor(slot / ATLAS_COLS);
  return { col, row, x: col * ATLAS_CELL_W, y: row * ATLAS_CELL_H };
}

function collectTextCodePoints(text, into) {
  const str = String(text);
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (glyphSlotIndex(code) >= 0) into.add(code);
  }
}

export function collectUsedGlyphCodePoints(bundle, instancesData) {
  const used = new Set();
  if (bundle && typeof bundle === 'object' && bundle.templates && typeof bundle.templates === 'object') {
    for (const name of Object.keys(bundle.templates)) {
      const compiled = bundle.templates[name];
      if (!compiled || !Array.isArray(compiled.nodes)) continue;
      for (const node of compiled.nodes) {
        if (!node || node.kind !== 'text' || node.prototypeTextBlock) continue;
        if (typeof node.text === 'string' && node.text) collectTextCodePoints(node.text, used);
        const slots = Array.isArray(node.slots) ? node.slots : [];
        for (const slot of slots) {
          if (slot && slot.type === 'text' && typeof slot.initialValue === 'string' && slot.initialValue) {
            collectTextCodePoints(slot.initialValue, used);
          }
        }
      }
    }
  }
  if (Array.isArray(instancesData)) {
    for (const item of instancesData) {
      if (!item || typeof item !== 'object') continue;
      const slots = item.slots && typeof item.slots === 'object' ? item.slots : null;
      if (!slots) continue;
      const templateName = item.template || item.templateName || item.name;
      const compiled = templateName && bundle && bundle.templates ? bundle.templates[templateName] : null;
      const textSlots = new Map();
      if (compiled && Array.isArray(compiled.slots)) {
        for (const sd of compiled.slots) if (sd && sd.type === 'text') textSlots.set(sd.name, sd);
      }
      for (const name of Object.keys(slots)) {
        if (textSlots.size > 0 && !textSlots.has(name)) continue;
        const value = slots[name];
        if (typeof value === 'string' && value) collectTextCodePoints(value, used);
      }
    }
  }
  return used;
}

export function collectTextGlyphCodePoints(text) {
  const used = new Set();
  if (typeof text === 'string' && text) collectTextCodePoints(text, used);
  return used;
}

// M333: glyphUvRect addresses a slot on page 0 (base page, at atlas origin
// 0,0 in the 16x6 layout) in the full-capacity atlas (ATLAS_WIDTH x
// ATLAS_HEIGHT). Native page cells are sampled through u_atlasRect + the shader
// page mapping and sub-uploaded via glyphCellOrigin(slotBase + slot).
export function glyphUvRect(slotIndex) {
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ATLAS_GLYPH_COUNT) {
    throw new RangeError(`glyphUvRect: slotIndex out of range: ${slotIndex}`);
  }
  const col = slotIndex % ATLAS_COLS;
  const row = Math.floor(slotIndex / ATLAS_COLS);
  const inset = 0.5;
  const u0 = (col * ATLAS_CELL_W + inset) / ATLAS_WIDTH;
  const v0 = (row * ATLAS_CELL_H + inset) / ATLAS_HEIGHT;
  const u1 = ((col + 1) * ATLAS_CELL_W - inset) / ATLAS_WIDTH;
  const v1 = ((row + 1) * ATLAS_CELL_H - inset) / ATLAS_HEIGHT;
  return [u0, v0, u1, v1];
}

export function createFallbackGlyphMetrics() {
  const advances = new Float64Array(ATLAS_GLYPH_COUNT);
  for (let i = 0; i < advances.length; i += 1) advances[i] = ATLAS_FONT_SIZE * FALLBACK_ADVANCE_EM;
  return {
    advances,
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: 'synthetic-fallback-no-canvas',
  };
}

export function layoutTextQuads(text, layout, glyphMetrics) {
  const str = String(text);
  const maxChars = layout.maxChars || 16;
  const box = layout.box;
  const scale = layout.fontSize / glyphMetrics.fontSize;
  const quadW = Math.round(glyphMetrics.cellW * scale);
  const quadH = Math.round(glyphMetrics.cellH * scale);
  const stepX = Math.round(layout.charAdvance !== undefined
    ? layout.charAdvance
    : (layout.advanceEm || FALLBACK_ADVANCE_EM) * layout.fontSize);

  const glyphs = [];
  let count = 0;
  for (let i = 0; i < str.length && count < maxChars; i += 1) {
    const code = str.charCodeAt(i);
    const slotIndex = glyphSlotIndex(code);
    if (slotIndex < 0) continue;
    glyphs.push(slotIndex);
    count += 1;
  }

  const align = layout.align || 'left';
  let startX;
  if (align === 'left') startX = box[0];
  else if (align === 'right') startX = box[0] + box[2] - (maxChars > 0 ? stepX * (maxChars - 1) + quadW : 0);
  else startX = box[0] + (box[2] - (maxChars > 0 ? stepX * (maxChars - 1) + quadW : 0)) / 2;
  let startY = box[1] + (box[3] - quadH) / 2;
  startX = Math.round(startX);
  startY = Math.round(startY);

  const quads = new Array(maxChars);
  for (let i = 0; i < maxChars; i += 1) {
    if (i < count) {
      const gx = startX + i * stepX;
      const gy = startY;
      quads[i] = {
        active: true,
        slotIndex: glyphs[i],
        rect: [gx, gy, gx + quadW, gy + quadH],
      };
    } else {
      const gx = startX + i * stepX;
      const gy = startY;
      quads[i] = {
        active: false,
        slotIndex: -1,
        rect: [gx, gy, gx + quadW, gy + quadH],
      };
    }
  }
  return { quads, drawnCount: count, advance: count > 0 ? (count - 1) * stepX : 0 };
}

function round6Ms(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0;
}

function perfNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** M270: empty glyph-atlas build sub-segment record (measurement only). */
export function emptyGlyphAtlasBuildSegments() {
  return {
    totalMs: 0,
    canvasInitMs: 0,
    contextInitMs: 0,
    bakeMs: 0,
    measureTextMs: 0,
    fillTextMs: 0,
    getImageDataMs: 0,
    glyphCount: 0,
  };
}

function configureAtlasContext(ctx, font = ATLAS_FONT) {
  ctx.font = font;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
}

function atlasContextMatches(ctx, font) {
  return ctx.font === font && ctx.fillStyle === '#ffffff' && ctx.textBaseline === 'alphabetic' && ctx.textAlign === 'center';
}

// M318: bake glyph cells for one native page. Each cell is drawn at the shared
// cell layout (center ATLAS_CELL_W/2, baseline ATLAS_RASTER_BASELINE) with the
// page's device font (`bold ${P}px Consolas`) so the even-DPR quad samples the
// cell 1:1 at device pixel centers (no supersampled 48px rescale). M333: the
// page's packed origin (column band p % 2, row band floor(p / 2)) comes from
// glyphCellOrigin(page.slotBase + slot), the same mapping the shader and the
// lazy-bake sub-upload use.
function bakeNativePageIntoAtlas(ctx, page, codePoints) {
  const pending = [];
  const seen = new Set();
  for (const codePoint of codePoints) {
    const slot = glyphSlotIndex(codePoint);
    if (slot < 0 || page.baked[slot] || seen.has(slot)) continue;
    seen.add(slot);
    pending.push({ codePoint, slot });
  }
  if (pending.length === 0) return { bakedCells: [], fillTextCalls: 0 };
  const font = nativeAtlasFont(page.P);
  if (!atlasContextMatches(ctx, font)) configureAtlasContext(ctx, font);
  const bakedCells = [];
  for (const { codePoint, slot } of pending) {
    const origin = glyphCellOrigin(page.slotBase + slot);
    ctx.fillText(
      String.fromCharCode(codePoint),
      origin.x + ATLAS_CELL_W / 2,
      origin.y + ATLAS_RASTER_BASELINE,
    );
    page.baked[slot] = 1;
    bakedCells.push(page.slotBase + slot);
  }
  return { bakedCells, fillTextCalls: pending.length };
}

function explicitUsedCodePointList(value) {
  if (value === undefined || value === null || typeof value === 'string') return null;
  try {
    if (typeof value[Symbol.iterator] !== 'function') return null;
    return Array.from(value);
  } catch {
    return null;
  }
}

// M318: register native pages once per glyphMetrics (first mount) and bake every
// used glyph into them. Pages are fixed after the first call: a later mount with
// a new font size keeps the legacy geometry (its page cells would need a full GL
// atlas re-upload, which mountir only does before the first upload).
// M432: `usedCodePoints` (optional iterable) or the one-shot build-time handoff
// lets the first native-page bake reuse the mount's already-collected used set.
export function ensureNativeGlyphPages(glyphMetrics, { bundle, instancesData, usedCodePoints } = {}) {
  if (!glyphMetrics || typeof glyphMetrics !== 'object') return null;
  const dpr = glyphMetrics.nativeDpr;
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < NATIVE_GLYPH_MIN_DPR || dpr % 2 !== 0) {
    return glyphMetrics.nativePlan || null;
  }
  let state = glyphMetrics.nativePagesState;
  let stateCreated = false;
  if (!state) {
    stateCreated = true;
    // M318-R1: buildGlyphAtlas pre-resolves the plan (with the renderer's
    // MAX_TEXTURE_SIZE clamp) before allocating the canvas, so the pending bake
    // must reuse that exact plan instead of re-resolving a taller one; metrics
    // created outside buildGlyphAtlas (tests, custom tables) still resolve here.
    const precomputed = glyphMetrics.precomputedNativePlan;
    const plan = (precomputed && typeof precomputed === 'object' && precomputed.pageByPx instanceof Map)
      ? precomputed
      : resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr });
    state = { dpr, pages: new Map(), plan, nativeFillTextCalls: 0 };
    if (plan.ok && plan.maxPageIndex > 0) {
      for (const entry of plan.pageByPx.values()) {
        if (!entry || !(entry.pageIndex >= 1)) continue;
        state.pages.set(entry.P, {
          P: entry.P,
          pageIndex: entry.pageIndex,
          slotBase: entry.slotBase,
          baked: new Uint8Array(ATLAS_GLYPH_COUNT),
          fillTextCalls: 0,
        });
      }
    }
    glyphMetrics.nativePagesState = state;
  }
  const ctx = glyphMetrics.atlasCtx;
  if (ctx && typeof ctx.fillText === 'function' && state.pages.size > 0) {
    let codes = explicitUsedCodePointList(usedCodePoints);
    if (!codes && stateCreated) {
      const cached = glyphMetrics.buildUsedGlyphCodePoints;
      if (Array.isArray(cached)) {
        codes = cached;
        delete glyphMetrics.buildUsedGlyphCodePoints;
      }
    }
    if (!codes) {
      const used = collectUsedGlyphCodePoints(bundle, instancesData);
      codes = [...used];
    }
    if (codes.length > 0) {
      for (const page of state.pages.values()) {
        const res = bakeNativePageIntoAtlas(ctx, page, codes);
        page.fillTextCalls += res.fillTextCalls;
        state.nativeFillTextCalls += res.fillTextCalls;
      }
    }
  }
  glyphMetrics.nativePlan = state.plan;
  return state.plan;
}

// M463: true only when the object carries every field of the atlas face contract with
// exact values (identity, font size, upem, ASCII advance fingerprint, charset bounds and
// an explicit verified:true flag). Any getter that throws is treated as a mismatch.
export function matchesAtlasFaceIdentity(identity) {
  try {
    if (!identity || typeof identity !== 'object') return false;
    return identity.atlasFont === ATLAS_FONT
      && identity.fontSizePx === ATLAS_FONT_SIZE
      && identity.unitsPerEm === ATLAS_FACE_UNITS_PER_EM
      && identity.asciiAdvancePx === ATLAS_FACE_ASCII_ADVANCE_PX
      && identity.asciiGlyphCount === ATLAS_GLYPH_COUNT
      && identity.asciiFirstCode === ATLAS_FIRST_CODE
      && identity.asciiLastCode === ATLAS_LAST_CODE
      && identity.verified === true;
  } catch {
    return false;
  }
}

// 'absent' when the source makes no face claim (legacy M324 direct injection), 'matched'
// when its declared identity equals the atlas face contract, otherwise 'invalid'.
function readAdvanceSourceFaceClaim(source) {
  try {
    if (source === null || source === undefined) return 'absent';
    if (typeof source !== 'object' && typeof source !== 'function') return 'absent';
    if (!('atlasFaceIdentity' in source)) return 'absent';
    return matchesAtlasFaceIdentity(source.atlasFaceIdentity) ? 'matched' : 'invalid';
  } catch {
    return 'invalid';
  }
}

function readCandidateFaceInfo(source) {
  try {
    const infos = [];
    if (source.meta && typeof source.meta === 'object') infos.push(source.meta);
    if (source.face && typeof source.face === 'object') infos.push(source.face);
    for (const info of infos) {
      const unitsPerEm = info.unitsPerEm;
      if (typeof unitsPerEm !== 'number' || !Number.isInteger(unitsPerEm)) continue;
      let fontSizePx = info.fontSizePx;
      if (typeof fontSizePx !== 'number' || !Number.isFinite(fontSizePx) || !(fontSizePx > 0)) {
        const base = source.baseFontSizePx;
        fontSizePx = typeof base === 'number' && Number.isFinite(base) && base > 0 ? base : null;
      }
      const fontHash = typeof info.fontHash === 'number' && Number.isFinite(info.fontHash) ? info.fontHash : null;
      return { unitsPerEm, fontSizePx, fontHash };
    }
  } catch {
  }
  return null;
}

function readCandidateSourceKind(source) {
  try {
    if (typeof source.kind === 'string' && source.kind) return source.kind;
    if (typeof source.source === 'string' && source.source) return source.source;
    if (source.constructor && typeof source.constructor.name === 'string' && source.constructor.name) {
      return source.constructor.name;
    }
  } catch {
  }
  return 'unknown';
}

// M463: verify a candidate advance source (FontShaper provider / FontShaper / face-bearing
// wrapper) against the atlas face fingerprint without touching the DOM. The candidate must
// expose its face metadata (meta or face with unitsPerEm) and return exactly
// ATLAS_FACE_ASCII_ADVANCE_PX for all 95 ASCII glyphs at ATLAS_FONT_SIZE; an optional
// hasGlyph/glyphIndexOf is also required to cover every ASCII glyph. Any missing field,
// throwing accessor or mismatch returns { matched:false, reason, source:null } — callers
// then leave the canvas measureText path untouched.
export function inspectAtlasFaceAdvanceSource(source) {
  const reject = (reason) => ({ matched: false, reason, source: null, identity: null, face: null });
  if (source === null || source === undefined) return reject('missing-source');
  let faceInfo = null;
  let advanceAt48 = null;
  let hasGlyphFn = null;
  try {
    if (typeof source !== 'object' && typeof source !== 'function') return reject('unsupported-source');
    faceInfo = readCandidateFaceInfo(source);
    if (!faceInfo) return reject('missing-face-identity');
    if (faceInfo.unitsPerEm !== ATLAS_FACE_UNITS_PER_EM) return reject('units-per-em-mismatch');
    if (typeof source.advanceFor === 'function') {
      const fn = source.advanceFor.bind(source);
      advanceAt48 = (cp) => fn(cp, ATLAS_FONT_SIZE);
    } else if (typeof source.getAdvance === 'function') {
      if (!(faceInfo.fontSizePx > 0)) return reject('missing-face-font-size');
      const fn = source.getAdvance.bind(source);
      const scale = ATLAS_FONT_SIZE / faceInfo.fontSizePx;
      advanceAt48 = (cp) => fn(cp) * scale;
    } else {
      return reject('unsupported-source');
    }
    if (typeof source.hasGlyph === 'function') {
      const fn = source.hasGlyph.bind(source);
      hasGlyphFn = (cp) => fn(cp) === true;
    } else if (typeof source.glyphIndexOf === 'function') {
      const fn = source.glyphIndexOf.bind(source);
      hasGlyphFn = (cp) => {
        const glyph = fn(cp);
        return typeof glyph === 'number' && Number.isFinite(glyph) && glyph > 0;
      };
    }
    for (let cp = ATLAS_FIRST_CODE; cp <= ATLAS_LAST_CODE; cp += 1) {
      if (hasGlyphFn && !hasGlyphFn(cp)) return reject('ascii-coverage-mismatch');
      const value = advanceAt48(cp);
      if (typeof value !== 'number' || !Number.isFinite(value)) return reject('advance-not-finite');
      if (value !== ATLAS_FACE_ASCII_ADVANCE_PX) return reject('ascii-advance-fingerprint-mismatch');
    }
  } catch {
    return reject('inspection-failed');
  }
  const guardedAdvance = (codePoint) => {
    const cp = typeof codePoint === 'string' ? codePoint.codePointAt(0) : codePoint;
    if (!Number.isInteger(cp) || cp < ATLAS_FIRST_CODE || cp > ATLAS_LAST_CODE) return undefined;
    if (hasGlyphFn) {
      let covered = false;
      try {
        covered = hasGlyphFn(cp) === true;
      } catch {
        covered = false;
      }
      if (!covered) return undefined;
    }
    let value;
    try {
      value = advanceAt48(cp);
    } catch {
      return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
    if (value !== ATLAS_FACE_ASCII_ADVANCE_PX) return undefined;
    return value === 0 ? 0 : value;
  };
  const face = Object.freeze({
    unitsPerEm: ATLAS_FACE_UNITS_PER_EM,
    fontSizePx: ATLAS_FONT_SIZE,
    fontHash: faceInfo.fontHash,
  });
  const verified = Object.freeze({
    kind: 'atlas-face-verified-advance-source',
    sourceKind: readCandidateSourceKind(source),
    atlasFaceIdentity: ATLAS_FACE_IDENTITY,
    face,
    advanceFor(codePoint, size) {
      if (size !== ATLAS_FONT_SIZE) return undefined;
      return guardedAdvance(codePoint);
    },
    getAdvance(codePoint) {
      return guardedAdvance(codePoint);
    },
  });
  return { matched: true, reason: 'matched', source: verified, identity: ATLAS_FACE_IDENTITY, face };
}

// Convenience wrapper for mountir/tests: returns the verified source or null.
export function createVerifiedAtlasFaceAdvanceSource(source) {
  return inspectAtlasFaceAdvanceSource(source).source;
}

// M324: resolve an opt-in external advance source (an atlas-face FontShaper/provider, a
// Map<codePoint, advance> or a function) into a per-glyph reader. Any missing/ambiguous
// source resolves to null so the canvas measureText path stays the fail-safe default.
// M463: when the source declares an atlasFaceIdentity, or the bake requires a matched face
// (requireFaceMatch), the declaration must equal the atlas face contract; a missing,
// invalid or mismatched claim rejects the whole source. Matched sources are additionally
// guarded per glyph: only finite values exactly equal to ATLAS_FACE_ASCII_ADVANCE_PX pass,
// everything else falls back to ctx.measureText with honest counters.
function resolveAdvanceSourceReader(source, requireFaceMatch = false) {
  if (source === undefined || source === null) return null;
  try {
    let raw = null;
    if (typeof source === 'function') {
      raw = (codePoint, ch) => source(codePoint, ch);
    } else if (typeof source.advanceFor === 'function') {
      const fn = source.advanceFor.bind(source);
      raw = (codePoint) => fn(codePoint, ATLAS_FONT_SIZE);
    } else if (typeof source.getAdvance === 'function') {
      const fn = source.getAdvance.bind(source);
      raw = (codePoint) => fn(codePoint);
    } else if (typeof source.get === 'function') {
      const fn = source.get.bind(source);
      raw = (codePoint) => fn(codePoint);
    }
    if (!raw) return null;
    const claim = readAdvanceSourceFaceClaim(source);
    if (claim === 'absent') return requireFaceMatch ? null : raw;
    if (claim !== 'matched') return null;
    return (codePoint, ch) => {
      let value;
      try {
        value = raw(codePoint, ch);
      } catch {
        return null;
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
      if (value !== ATLAS_FACE_ASCII_ADVANCE_PX) return null;
      return value === 0 ? 0 : value;
    };
  } catch {
    return null;
  }
}

function readSourceAdvance(reader, codePoint, ch) {
  if (!reader) return null;
  try {
    const value = reader(codePoint, ch);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return value === 0 ? 0 : value;
  } catch {
    return null;
  }
}

export function bakeGlyphsIntoAtlas(ctx, metrics, codePoints, segmentsOut = null) {
  if (!ctx) throw new Error('bakeGlyphsIntoAtlas: 2D context is required');
  if (!metrics || !metrics.advances) throw new Error('bakeGlyphsIntoAtlas: glyph metrics table is required');
  const seg = segmentsOut || null;
  // M279: collect the code points that actually need baking before touching the context.
  // Out-of-range values, already-baked slots and repeats within this batch are skipped
  // exactly as before (a missing bakedSlots table previously re-measured repeats; the
  // in-batch seen set now makes the once-per-glyph accounting hold either way).
  const pending = [];
  const seen = new Set();
  for (const codePoint of codePoints) {
    const slotIndex = glyphSlotIndex(codePoint);
    if (slotIndex < 0 || (metrics.bakedSlots && metrics.bakedSlots[slotIndex]) || seen.has(slotIndex)) continue;
    seen.add(slotIndex);
    pending.push(codePoint);
  }
  if (pending.length === 0) {
    if (seg) {
      seg.bakeMs = 0;
      seg.measureTextMs = 0;
      seg.fillTextMs = 0;
      seg.glyphCount = 0;
    }
    return { bakedSlots: [], pageCells: [], measureTextCalls: 0, advanceSourceCalls: 0, bakeMs: 0, measureTextMs: 0, fillTextMs: 0 };
  }
  const tBake0 = seg ? perfNow() : 0;
  let rawAdvanceSource;
  try {
    rawAdvanceSource = metrics.advanceSource;
  } catch {
    rawAdvanceSource = undefined;
  }
  let advanceSourceFaceIdentity;
  try {
    advanceSourceFaceIdentity = metrics.advanceSourceFaceIdentity;
  } catch {
    advanceSourceFaceIdentity = undefined;
  }
  // M463: a face contract (or a source that declares a face identity) activates the
  // fail-closed path. Contracts must equal ATLAS_FACE_IDENTITY; a missing/invalid claim
  // rejects the whole source so every glyph takes canvas measureText. The legacy path
  // (no contract, no claim) is untouched.
  const requireFaceMatch = advanceSourceFaceIdentity !== undefined;
  const faceContractValid = !requireFaceMatch || matchesAtlasFaceIdentity(advanceSourceFaceIdentity);
  const advanceClaim = readAdvanceSourceFaceClaim(rawAdvanceSource);
  const hasAdvanceSource = rawAdvanceSource !== null && rawAdvanceSource !== undefined;
  const advanceReader = (hasAdvanceSource && faceContractValid)
    ? resolveAdvanceSourceReader(rawAdvanceSource, requireFaceMatch)
    : null;
  if (hasAdvanceSource && (requireFaceMatch || advanceClaim !== 'absent')) {
    const faceMatched = faceContractValid && advanceClaim === 'matched' && advanceReader !== null;
    metrics.advanceSourceFaceStatus = faceMatched ? 'matched' : 'rejected';
    metrics.advanceSourceFaceRejectReason = faceMatched
      ? null
      : (!faceContractValid ? 'face-contract-invalid'
        : (advanceClaim === 'absent' ? 'missing-face-identity'
          : (advanceClaim === 'invalid' ? 'face-identity-mismatch' : 'source-unusable')));
  }
  // M279: ctx.font (and the other bake state) is configured at most once per context.
  // The read-back check also covers contexts whose state was changed between bakes
  // (e.g. by unrelated drawing on this atlas ctx; the mountir scratch canvas keeps its
  // own 2D context and never touches this one), so pixels and advances stay identical to
  // configuring unconditionally on every batch. Caveat: a real browser's font getter may
  // serialize ATLAS_FONT differently from the literal string, in which case this guard
  // simply re-configures on every bake exactly as pre-M279 — correctness is unaffected,
  // only the font-set saving is inert (the fake recording ctx stores the literal string,
  // so it cannot prove the guard is a no-op in a real browser).
  if (ctx.font !== ATLAS_FONT || ctx.fillStyle !== '#ffffff' || ctx.textBaseline !== 'alphabetic' || ctx.textAlign !== 'center') {
    configureAtlasContext(ctx);
  }
  const baked = [];
  let measureTextCalls = 0;
  let advanceSourceCalls = 0;
  let measureMs = 0;
  let fillMs = 0;
  for (const codePoint of pending) {
    const slotIndex = glyphSlotIndex(codePoint);
    const ch = String.fromCharCode(codePoint);
    let advance = readSourceAdvance(advanceReader, codePoint, ch);
    if (advance !== null) {
      advanceSourceCalls += 1;
    } else {
      measureTextCalls += 1;
      let tm0 = 0;
      if (seg) tm0 = perfNow();
      const measured = ctx.measureText(ch);
      if (seg) measureMs += perfNow() - tm0;
      advance = measured.width;
    }
    metrics.advances[slotIndex] = advance;
    const origin = glyphCellOrigin(slotIndex);
    const cx = origin.x + ATLAS_CELL_W / 2;
    const baselineY = origin.y + ATLAS_RASTER_BASELINE;
    let tf0 = 0;
    if (seg) tf0 = perfNow();
    ctx.fillText(ch, cx, baselineY);
    if (seg) fillMs += perfNow() - tf0;
    if (metrics.bakedSlots) metrics.bakedSlots[slotIndex] = 1;
    baked.push(slotIndex);
  }
  metrics.measureTextCallsAtBuild = (metrics.measureTextCallsAtBuild || 0) + measureTextCalls;
  if (advanceSourceCalls > 0) metrics.advanceSourceCallsAtBuild = (metrics.advanceSourceCallsAtBuild || 0) + advanceSourceCalls;
  const nativeCells = [];
  const nativeState = metrics.nativePagesState;
  if (nativeState && nativeState.pages && nativeState.pages.size > 0 && typeof ctx.fillText === 'function') {
    for (const page of nativeState.pages.values()) {
      const res = bakeNativePageIntoAtlas(ctx, page, pending);
      page.fillTextCalls += res.fillTextCalls;
      nativeState.nativeFillTextCalls += res.fillTextCalls;
      for (const cell of res.bakedCells) nativeCells.push(cell);
    }
  }
  if (seg) {
    seg.bakeMs = round6Ms(perfNow() - tBake0);
    seg.measureTextMs = round6Ms(measureMs);
    seg.fillTextMs = round6Ms(fillMs);
    seg.glyphCount = baked.length;
  }
  // M318-R1: bakedSlots stays the M262 logical base-slot contract (one code-point
  // slot per lazily baked glyph); native page cells are returned separately so
  // mountir's lazyBakedGlyphCount counts glyphs, not page cells, while
  // pendingUploadSlots still receives every cell that needs a GL sub-upload.
  return {
    bakedSlots: baked,
    pageCells: nativeCells,
    measureTextCalls,
    advanceSourceCalls,
    bakeMs: seg ? seg.bakeMs : 0,
    measureTextMs: seg ? seg.measureTextMs : 0,
    fillTextMs: seg ? seg.fillTextMs : 0,
  };
}

export function buildGlyphAtlas(codePoints, options = {}) {
  if (typeof document === 'undefined') throw new Error('buildGlyphAtlas requires a browser document');
  const seg = emptyGlyphAtlasBuildSegments();
  const t0 = perfNow();
  // M318-R1 / M333: allocate only the pages the resolved native plan needs and
  // pack them two per row band. No native page (DPR1/odd DPR/fallback or a
  // 48px-only plan) => base 512x432 canvas, exactly the M315 footprint; a second
  // page column widens the canvas to ATLAS_MAX_WIDTH (1024), and every two pages
  // add ATLAS_BASE_ROWS rows (up to 1024x1296 for base + 4 native pages).
  const nativePlan = options && options.nativePlan && typeof options.nativePlan === 'object' ? options.nativePlan : null;
  const atlasWidth = atlasWidthForPlan(nativePlan);
  const atlasRows = atlasRowsForNativePages(nativePlan && nativePlan.ok ? nativePlan.maxPageIndex : 0);
  const atlasHeight = atlasRows * ATLAS_CELL_H;
  const tCanvas0 = perfNow();
  const canvas = document.createElement('canvas');
  canvas.width = atlasWidth;
  canvas.height = atlasHeight;
  seg.canvasInitMs = round6Ms(perfNow() - tCanvas0);
  const tCtx0 = perfNow();
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  seg.contextInitMs = round6Ms(perfNow() - tCtx0);
  if (!ctx) throw new Error('2D context unavailable for glyph atlas');
  // M432 (M419 O2): a freshly created canvas starts transparent black, so this clear
  // is redundant by spec; skipping it is opt-in until a browser A/B proves a net win
  // (allocation may just defer to the first fillText), default kept for m318 parity.
  if (!(options && options.skipClearRect === true)) ctx.clearRect(0, 0, atlasWidth, atlasHeight);
  const metrics = {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: `canvas-2d-rasterized-ascii (${ATLAS_FONT})`,
    atlasWidth,
    atlasRows,
    atlasHeight,
    precomputedNativePlan: nativePlan,
  };
  // M324: only an explicit options.advanceSource activates the measureText-free path;
  // default metrics keep the exact pre-M324 shape and always measure with canvas.
  // M463: an explicit face contract (options.advanceSourceFaceIdentity or
  // requireAtlasFaceSource:true) is stored on the metrics table so every bake (initial
  // and lazy) rejects face-missing/mismatched sources fail-closed.
  const advanceSource = options && options.advanceSource !== undefined ? options.advanceSource : undefined;
  if (advanceSource !== undefined) metrics.advanceSource = advanceSource;
  const advanceSourceFaceIdentity = options && options.advanceSourceFaceIdentity !== undefined
    ? options.advanceSourceFaceIdentity
    : (options && options.requireAtlasFaceSource === true ? ATLAS_FACE_IDENTITY : undefined);
  if (advanceSource !== undefined && advanceSourceFaceIdentity !== undefined) {
    metrics.advanceSourceFaceIdentity = advanceSourceFaceIdentity;
  }
  // M318: expose the atlas surface + device DPR to draw-plan/ensureNativeGlyphPages
  // so native pages can bake into this canvas before mountir uploads it.
  metrics.atlasCanvas = canvas;
  metrics.atlasCtx = ctx;
  metrics.nativeDpr = (typeof window !== 'undefined' && window && typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio))
    ? window.devicePixelRatio
    : 1;
  const requestedCodes = codePoints
    ? [...codePoints]
    : ATLAS_CHARSET.map((_, i) => ATLAS_FIRST_CODE + i);
  const subset = codePoints ? [...requestedCodes].sort((a, b) => a - b) : requestedCodes;
  if (nativePlan && nativePlan.ok && nativePlan.maxPageIndex > 0) {
    metrics.buildUsedGlyphCodePoints = requestedCodes;
  }
  // M270-R2: the bake path never reads pixels back (uploadGlyphAtlasToRenderer sends the
  // canvas straight to a texture), so getImageDataMs stays 0 by construction. The prior
  // 1x1 probe in this timed window added a real GPU->CPU readback (~8.9ms DPR1) to the
  // measured cold mount; pixel-readback cost, if ever needed, belongs in an opt-in probe
  // outside the mountIR timing window.
  seg.getImageDataMs = 0;
  const { measureTextCalls } = bakeGlyphsIntoAtlas(ctx, metrics, subset, seg);
  seg.totalMs = round6Ms(perfNow() - t0);
  return { canvas, metrics, ctx, measureTextCalls, segments: seg };
}
