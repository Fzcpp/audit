/**
 * Pixel metrics for real-game stress runs: non-blank ratio and motion ratio,
 * built on the repository's pure-Node PNG decoder/encoder (tools/air-gate/png-diff.mjs).
 *
 * - nonBlankRatio: fraction of sampled pixels that differ from the image's
 *   corner background colour (channel max-abs diff > NON_BLANK_TOLERANCE).
 * - motionRatio: fraction of sampled pixels where the same coordinate in two
 *   frames differs by max-abs channel diff > MOTION_TOLERANCE (dead-frame guard:
 *   identical frames => 0).
 *
 * Sampling uses a fixed stride (`step`, default 2) for speed; the same stride
 * is applied to every image in a run. Unsupported PNG inputs fail closed via
 * PngFormatError from decodePng.
 */

import { decodePng } from '../air-gate/png-diff.mjs';

export const NON_BLANK_TOLERANCE = 8;
export const MOTION_TOLERANCE = 20;

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('image bytes must be a Uint8Array/ArrayBuffer/view');
}

function sampleImage(input, step) {
  const img = decodePng(asBytes(input));
  return img;
}

function colorDist(data, i, r, g, b) {
  const dr = Math.abs(data[i] - r);
  const dg = Math.abs(data[i + 1] - g);
  const db = Math.abs(data[i + 2] - b);
  return Math.max(dr, dg, db);
}

/**
 * Corner-background non-blank ratio.
 * Background colour is sampled at the four corners (their average) so HUD or
 * overlay content in the middle cannot be mistaken for background.
 */
export function computeNonBlankRatio(input, options = {}) {
  const step = Number.isInteger(options.step) && options.step > 0 ? options.step : 2;
  const tolerance = typeof options.tolerance === 'number' && Number.isFinite(options.tolerance)
    ? options.tolerance
    : NON_BLANK_TOLERANCE;
  const img = sampleImage(input, step);
  const { width, height, data } = img;
  const cornerIdx = [
    0,
    (width - 1) * 4,
    (height - 1) * width * 4,
    ((height - 1) * width + (width - 1)) * 4,
  ];
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  for (const idx of cornerIdx) {
    bgR += data[idx];
    bgG += data[idx + 1];
    bgB += data[idx + 2];
  }
  bgR = Math.round(bgR / 4);
  bgG = Math.round(bgG / 4);
  bgB = Math.round(bgB / 4);

  let sampled = 0;
  let nonBlank = 0;
  for (let y = 0; y < height; y += step) {
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const i = rowStart + x * 4;
      sampled += 1;
      if (colorDist(data, i, bgR, bgG, bgB) > tolerance) nonBlank += 1;
    }
  }
  return {
    nonBlankRatio: sampled > 0 ? nonBlank / sampled : null,
    sampledPixels: sampled,
    background: [bgR, bgG, bgB],
    step,
    tolerance,
    width,
    height,
  };
}

/**
 * Motion ratio between two PNG frames (same dimensions required).
 */
export function computeMotionRatio(firstInput, secondInput, options = {}) {
  const step = Number.isInteger(options.step) && options.step > 0 ? options.step : 2;
  const tolerance = typeof options.tolerance === 'number' && Number.isFinite(options.tolerance)
    ? options.tolerance
    : MOTION_TOLERANCE;
  const a = sampleImage(firstInput, step);
  const b = sampleImage(secondInput, step);
  if (a.width !== b.width || a.height !== b.height) {
    throw new RangeError(`computeMotionRatio: frame size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
  const { width, height } = a;
  const da = a.data;
  const db = b.data;
  let sampled = 0;
  let changed = 0;
  for (let y = 0; y < height; y += step) {
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const i = rowStart + x * 4;
      sampled += 1;
      const dr = Math.abs(da[i] - db[i]);
      const dg = Math.abs(da[i + 1] - db[i + 1]);
      const dbl = Math.abs(da[i + 2] - db[i + 2]);
      if (Math.max(dr, dg, dbl) > tolerance) changed += 1;
    }
  }
  return {
    motionRatio: sampled > 0 ? changed / sampled : null,
    changedPixels: changed,
    sampledPixels: sampled,
    step,
    tolerance,
    width,
    height,
  };
}
