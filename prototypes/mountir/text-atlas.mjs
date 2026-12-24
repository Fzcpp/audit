// ASCII bitmap glyph atlas layout + precomputed advance table.
// measureText is used ONLY once per charset char inside buildGlyphAtlas() (init time) to bake
// advances; layoutTextQuads() and every updateSlot('...', text) path use pure table lookups and
// integer arithmetic with zero measureText / layout-kernel calls.

export const ATLAS_FIRST_CODE = 0x20;
export const ATLAS_LAST_CODE = 0x7e;
export const ATLAS_CHARSET = Array.from(
  { length: ATLAS_LAST_CODE - ATLAS_FIRST_CODE + 1 },
  (_, i) => String.fromCharCode(ATLAS_FIRST_CODE + i),
);
export const ATLAS_GLYPH_COUNT = ATLAS_CHARSET.length;
export const ATLAS_FONT_SIZE = 24;
export const ATLAS_CELL_W = 16;
export const ATLAS_CELL_H = 36;
export const ATLAS_COLS = 16;
export const ATLAS_ROWS = Math.ceil(ATLAS_GLYPH_COUNT / ATLAS_COLS);
export const ATLAS_WIDTH = ATLAS_COLS * ATLAS_CELL_W;
export const ATLAS_HEIGHT = ATLAS_ROWS * ATLAS_CELL_H;
export const ATLAS_FONT = `bold ${ATLAS_FONT_SIZE}px Consolas, "Courier New", monospace`;
export const FALLBACK_ADVANCE_EM = 0.6;

export function glyphSlotIndex(codePoint) {
  if (!Number.isInteger(codePoint) || codePoint < ATLAS_FIRST_CODE || codePoint > ATLAS_LAST_CODE) {
    return -1;
  }
  return codePoint - ATLAS_FIRST_CODE;
}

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
  const startY = box[1] + (box[3] - quadH) / 2;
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

export function buildGlyphAtlas() {
  if (typeof document === 'undefined') throw new Error('buildGlyphAtlas requires a browser document');
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_WIDTH;
  canvas.height = ATLAS_HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  if (!ctx) throw new Error('2D context unavailable for glyph atlas');
  ctx.clearRect(0, 0, ATLAS_WIDTH, ATLAS_HEIGHT);
  ctx.font = ATLAS_FONT;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';

  const advances = new Float64Array(ATLAS_GLYPH_COUNT);
  let measureTextCalls = 0;
  for (let i = 0; i < ATLAS_CHARSET.length; i += 1) {
    const ch = ATLAS_CHARSET[i];
    measureTextCalls += 1;
    const metrics = ctx.measureText(ch);
    advances[i] = metrics.width;
    const col = i % ATLAS_COLS;
    const row = Math.floor(i / ATLAS_COLS);
    const cx = col * ATLAS_CELL_W + ATLAS_CELL_W / 2;
    const baselineY = row * ATLAS_CELL_H + ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35;
    ctx.fillText(ch, cx, baselineY);
  }
  return {
    canvas,
    metrics: {
      advances,
      fontSize: ATLAS_FONT_SIZE,
      cellW: ATLAS_CELL_W,
      cellH: ATLAS_CELL_H,
      measureTextCallsAtBuild: measureTextCalls,
      source: `canvas-2d-rasterized-ascii (${ATLAS_FONT})`,
    },
  };
}
