/**
 * Pure-Node text shaping probe backed by the repo's unified core font shaper
 * (src/air-font/font-shaper.mjs + crates/audit-core/dist/audit_core.wasm).
 *
 * Used by pure-Node tests (test/air-stress-visual) to advance cursor positions with real
 * glyph advances so synthetic "text" pixels land exactly inside ground-truth textRects across
 * many font sizes, without needing a browser or canvas. Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..');
export const DEFAULT_CORE_WASM = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

export const FONT_CANDIDATES = Object.freeze([
  Object.freeze({ path: 'C:/Windows/Fonts/Deng.ttf', family: 'DengXian' }),
  Object.freeze({ path: 'C:/Windows/Fonts/simhei.ttf', family: 'SimHei' }),
  Object.freeze({ path: 'C:/Windows/Fonts/NotoSansSC-VF.ttf', family: 'Noto Sans SC' }),
  Object.freeze({ path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', family: 'DejaVu Sans' }),
  Object.freeze({ path: '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', family: 'Liberation Sans' }),
]);

export function pickFont(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) throw new Error(`font not found: ${explicitPath}`);
    return { path: explicitPath, family: path.basename(explicitPath) };
  }
  for (const c of FONT_CANDIDATES) {
    if (fs.existsSync(c.path)) return c;
  }
  throw new Error('no usable system TTF font found (checked Deng/simhei/NotoSansSC-VF/DejaVu/Liberation)');
}

let cachedShaper = null;
export function getShaper(wasmPath = DEFAULT_CORE_WASM) {
  if (cachedShaper) return cachedShaper;
  const wasmBytes = new Uint8Array(fs.readFileSync(wasmPath));
  cachedShaper = createFontShaper({ wasmBytes });
  return cachedShaper;
}

/**
 * Open a face and measure glyphs. Returns:
 *   { fontPath, family, fontSizePx, face, advanceOf(cp) -> px, kernOf(a,b) -> px, hasGlyph(cp) -> bool, metrics }
 * All advances are real shaper px advances (font-unit metrics scaled to fontSizePx).
 */
export function measureFont({ fontPath, fontSizePx = 16, wasmPath } = {}) {
  const chosen = pickFont(fontPath);
  const shaper = getShaper(wasmPath);
  const bytes = new Uint8Array(fs.readFileSync(chosen.path));
  const face = shaper.openFace(bytes, { faceIndex: 0, fontSizePx });
  const metrics = shaper.getMetrics(face);
  return {
    fontPath: chosen.path,
    family: chosen.family,
    fontSizePx,
    face,
    metrics,
    advanceOf: (cp) => {
      const v = Number(shaper.getAdvance(face, cp));
      return Number.isFinite(v) ? v : 0;
    },
    kernOf: (a, b) => {
      const v = Number(shaper.getKern(face, a, b));
      return Number.isFinite(v) ? v : 0;
    },
    hasGlyph: (cp) => {
      try {
        return (shaper.exports.fs_glyph_bbox(cp >>> 0) | 0) !== 2;
      } catch { return false; }
    },
  };
}
