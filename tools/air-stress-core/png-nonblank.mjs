/**
 * Screenshot non-blank ratio from decoded PNG pixels vs body background RGB.
 * Pure function (uses decodePng from tools/air-gate/png-diff.mjs).
 */

import { decodePng } from '../air-gate/png-diff.mjs';

export function parseCssRgb(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }
  const rgb = /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)(?:\s*,\s*[0-9.]+)?\s*\)$/.exec(s);
  if (rgb) {
    return { r: Math.round(Number(rgb[1])), g: Math.round(Number(rgb[2])), b: Math.round(Number(rgb[3])) };
  }
  return null;
}

export function computeNonBlankRatio(pngBytes, bgRgbInput = { r: 13, g: 18, b: 28 }, options = {}) {
  const img = decodePng(pngBytes);
  const { width, height, data } = img;
  if (!width || !height || !data || data.length < width * height * 4) {
    throw new Error('decodePng returned invalid image dimensions or pixel buffer');
  }
  const bg = (bgRgbInput && Number.isFinite(bgRgbInput.r) && Number.isFinite(bgRgbInput.g) && Number.isFinite(bgRgbInput.b))
    ? bgRgbInput
    : { r: 13, g: 18, b: 28 };
  const threshold = Number.isFinite(options.diffThreshold) ? options.diffThreshold : 12;
  const step = Number.isInteger(options.sampleStep) && options.sampleStep >= 1 ? options.sampleStep : 4;
  const maxDiff = threshold * 3;
  let sampled = 0;
  let nonBg = 0;
  for (let y = 0; y < height; y += step) {
    const row = y * width;
    for (let x = 0; x < width; x += step) {
      const idx = (row + x) * 4;
      const dr = Math.abs(data[idx] - bg.r);
      const dg = Math.abs(data[idx + 1] - bg.g);
      const db = Math.abs(data[idx + 2] - bg.b);
      sampled += 1;
      if ((dr + dg + db) > maxDiff) nonBg += 1;
    }
  }
  return {
    nonBlankRatio: sampled > 0 ? nonBg / sampled : null,
    sampledPixels: sampled,
    nonBackgroundPixels: nonBg,
    width,
    height,
    backgroundRgb: [bg.r, bg.g, bg.b],
    channelSumDiffThreshold: maxDiff,
    perChannelThreshold: threshold,
  };
}
