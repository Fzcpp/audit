/**
 * M791 — equivalence and allocation regression for the shader module's pure-JS
 * CPU mirrors in `src/air-render/shaders.mjs`.
 *
 * Pins that the hot-path allocation trim in `sampleGradient` (no `slice` copy
 * of the stop list, no per-stop `{ premul: [...] }` closures, no `.map`
 * result array) and the memoized string lookup in `normalizeBorderPattern`
 * keep behavior identical to the documented reference walk, and that all
 * exported GLSL sources stay byte-identical (length + FNV-1a 32-bit).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sampleGradient,
  sampleGradientStopsCpu,
  normalizeBorderPattern,
  borderDashPattern,
  borderDashCoverage,
  BORDER_PATTERN,
  GRADIENT_TABLE_LAYOUT,
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  STENCIL_CLIP_VERTEX_SHADER,
  STENCIL_CLIP_FRAGMENT_SHADER,
  FULLSCREEN_VERTEX_SHADER,
  FULLSCREEN_FRAGMENT_SHADER,
} from '../../src/air-render/shaders.mjs';

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Reference implementation mirroring the pre-optimization sampleGradient
// semantics (slice to MAX_STOPS, per-stop premul object, `.map` lerp).
function referenceSampleGradient(startStops, t) {
  const finite = (v, fb) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const stops = Array.isArray(startStops) ? startStops.slice(0, GRADIENT_TABLE_LAYOUT.MAX_STOPS) : [];
  if (!stops.length) return [0, 0, 0, 0];
  const tt = finite(t, 0);
  const read = (stop) => {
    const color = stop && stop.color && typeof stop.color.length === 'number' ? stop.color : [0, 0, 0, 0];
    const posRaw = stop ? (stop.pos !== undefined ? stop.pos : stop.offset) : undefined;
    return {
      premul: [
        finite(color[0], 0) * finite(color[3], 0),
        finite(color[1], 0) * finite(color[3], 0),
        finite(color[2], 0) * finite(color[3], 0),
        finite(color[3], 0),
      ],
      pos: finite(posRaw, 0),
    };
  };
  const first = read(stops[0]);
  if (stops.length <= 1 || tt <= first.pos) return first.premul;
  let prev = first;
  for (let i = 1; i < stops.length; i += 1) {
    const cur = read(stops[i]);
    if (tt <= cur.pos) {
      const span = cur.pos - prev.pos;
      const f = span > 0 ? Math.min(1, Math.max(0, (tt - prev.pos) / Math.max(span, 1e-6))) : 0;
      return prev.premul.map((v, k) => v + (cur.premul[k] - v) * f);
    }
    prev = cur;
  }
  return prev.premul;
}

function makeStops(count, seed = 1) {
  const out = [];
  let s = seed >>> 0;
  for (let i = 0; i < count; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const offset = i / Math.max(count - 1, 1);
    const stop = {
      color: [
        (s & 255) / 255,
        ((s >>> 8) & 255) / 255,
        ((s >>> 16) & 255) / 255,
        ((s >>> 24) & 255) / 255,
      ],
    };
    if (i % 2 === 0) stop.pos = offset;
    else stop.offset = offset;
    out.push(stop);
  }
  return out;
}

test('sampleGradient matches reference walk across stop counts and t samples', () => {
  let compared = 0;
  for (const count of [1, 2, 3, 5, 9, 17, 64]) {
    const stops = makeStops(count, count * 7919 + 3);
    for (let k = -5; k <= 60; k += 1) {
      const t = k / 50;
      const actual = sampleGradient(stops, t);
      const expected = referenceSampleGradient(stops, t);
      assert.equal(actual.length, 4);
      assert.deepEqual(actual, expected);
      compared += 1;
    }
  }
  assert.ok(compared > 400);
  assert.equal(sampleGradientStopsCpu, sampleGradient, 'alias keeps identity');
});

test('sampleGradient edge cases: empty, null, non-finite t/pos/color, >MAX_STOPS, offset+pos fallback', () => {
  assert.deepEqual(sampleGradient([], 0.5), [0, 0, 0, 0]);
  assert.deepEqual(sampleGradient(null, 0.5), [0, 0, 0, 0]);
  assert.deepEqual(sampleGradient(undefined, 0.5), [0, 0, 0, 0]);

  const one = [{ pos: 0.25, color: [1, 0.5, 0.25, 0.5] }];
  assert.deepEqual(sampleGradient(one, 0.9), [0.5, 0.25, 0.125, 0.5]);
  assert.deepEqual(sampleGradient(one, -1), [0.5, 0.25, 0.125, 0.5]);

  const two = [{ pos: 0, color: [1, 0, 0, 1] }, { pos: 1, color: [0, 0, 1, 0.5] }];
  assert.deepEqual(sampleGradient(two, 0.5), [0.5, 0, 0.25, 0.75]);
  assert.deepEqual(sampleGradient(two, Number.NaN), [1, 0, 0, 1]);
  assert.deepEqual(sampleGradient(two, Number.POSITIVE_INFINITY), [1, 0, 0, 1]);
  assert.deepEqual(sampleGradient(two, 2), [0, 0, 0.5, 0.5]);

  // Duplicate offsets (zero-width segment) resolve to the earlier stop, no NaN.
  const dup = [{ pos: 0.5, color: [1, 1, 1, 1] }, { pos: 0.5, color: [0, 0, 0, 1] }, { pos: 1, color: [0, 0, 0, 1] }];
  assert.deepEqual(sampleGradient(dup, 0.5), [1, 1, 1, 1]);
  assert.deepEqual(sampleGradient(dup, 0.75), [0, 0, 0, 1]);

  // NaN / Inf components sanitize to 0, missing color degrades to transparent.
  const bad = [{ pos: Number.NaN, color: [Number.NaN, Number.POSITIVE_INFINITY, 0.5, 1] }, { pos: 1, color: [1, 1, 1, 1] }];
  const bad0 = sampleGradient(bad, 0.5);
  assert.deepEqual(bad0, referenceSampleGradient(bad, 0.5));
  assert.ok(bad0.every(Number.isFinite));
  const noColor = [{ pos: 0 }, { pos: 1, color: [0, 0, 0, 0] }];
  assert.deepEqual(sampleGradient(noColor, 0.5), [0, 0, 0, 0]);

  // Stops beyond MAX_STOPS are ignored exactly like the reference slice.
  const many = makeStops(GRADIENT_TABLE_LAYOUT.MAX_STOPS + 10, 42);
  const lastKept = many[GRADIENT_TABLE_LAYOUT.MAX_STOPS - 1];
  const lastIgnored = many[GRADIENT_TABLE_LAYOUT.MAX_STOPS];
  assert.equal(typeof lastKept.color.length, 'number');
  assert.ok(lastIgnored.pos <= 1);
  for (const t of [0, 0.25, 0.5, 0.75, 1, 1.5]) {
    assert.deepEqual(sampleGradient(many, t), referenceSampleGradient(many, t));
  }
  // A stop past the cap must not influence the result: mutate it and re-check.
  const before = sampleGradient(many, 1);
  lastIgnored.color[0] = -999;
  assert.deepEqual(sampleGradient(many, 1), before);
});

test('sampleGradient returns fresh arrays and never mutates its input stops', () => {
  const stops = makeStops(4, 7);
  const snapshot = JSON.stringify(stops);
  const a = sampleGradient(stops, 0.4);
  const b = sampleGradient(stops, 0.4);
  assert.notEqual(a, b, 'each call returns its own result array');
  assert.deepEqual(a, b);
  a[0] = 123;
  assert.deepEqual(sampleGradient(stops, 0.4), b, 'caller mutation cannot corrupt later results');
  assert.equal(JSON.stringify(stops), snapshot, 'input stops are read-only');
});

test('normalizeBorderPattern string memoization preserves numeric/string/invalid equivalence', () => {
  const cases = [
    ['dashed', BORDER_PATTERN.DASHED],
    ['dotted', BORDER_PATTERN.DOTTED],
    ['solid', BORDER_PATTERN.SOLID],
    ['solid', BORDER_PATTERN.SOLID],
    ['  DASHED  ', BORDER_PATTERN.DASHED],
    ['\tDotted\n', BORDER_PATTERN.DOTTED],
    ['none', BORDER_PATTERN.NONE],
    ['', BORDER_PATTERN.NONE],
    ['dashed ', BORDER_PATTERN.DASHED],
    ['dash', BORDER_PATTERN.NONE],
    ['toString', BORDER_PATTERN.NONE],
    ['__proto__', BORDER_PATTERN.NONE],
    ['constructor', BORDER_PATTERN.NONE],
    [BORDER_PATTERN.DASHED, BORDER_PATTERN.DASHED],
    [BORDER_PATTERN.DOTTED, BORDER_PATTERN.DOTTED],
    [BORDER_PATTERN.SOLID, BORDER_PATTERN.SOLID],
    [BORDER_PATTERN.NONE, BORDER_PATTERN.NONE],
    [999, BORDER_PATTERN.NONE],
    [2.2, BORDER_PATTERN.DASHED],
    [2.7, BORDER_PATTERN.DOTTED],
    [Number.NaN, BORDER_PATTERN.NONE],
    [null, BORDER_PATTERN.NONE],
    [undefined, BORDER_PATTERN.NONE],
    [{}, BORDER_PATTERN.NONE],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeBorderPattern(input), expected, `input ${String(input)}`);
    assert.equal(normalizeBorderPattern(input), expected, `repeated input ${String(input)}`);
  }
  // Cache stays bounded: many distinct unknown strings still resolve identically.
  for (let i = 0; i < 600; i += 1) {
    assert.equal(normalizeBorderPattern(`unknown-${i}`), BORDER_PATTERN.NONE);
    assert.equal(normalizeBorderPattern(` dashed-${i}`), BORDER_PATTERN.NONE);
  }
  assert.equal(normalizeBorderPattern(' Dashed '), BORDER_PATTERN.DASHED);
  assert.deepEqual(borderDashPattern(2, '  dashed '), { pattern: BORDER_PATTERN.DASHED, dashPx: 4, gapPx: 4, periodPx: 8 });
  assert.equal(borderDashCoverage(1, 2, 'DOTTED'), 1);
  assert.equal(borderDashCoverage(2, 2, 'DOTTED'), 0.5);
  assert.equal(borderDashCoverage(3, 2, 'DOTTED'), 0);
  assert.equal(borderDashCoverage(1, 2, 'solid'), 1);
  assert.equal(borderDashPattern(0, 'dotted').periodPx, 0);
});

test('exported GLSL shader sources stay byte-identical (length + FNV-1a)', () => {
  const pins = [
    [MAIN_VERTEX_SHADER, 2192, 0xb5a9e5de],
    [MAIN_FRAGMENT_SHADER, 39881, 0x51e99144],
    [STENCIL_CLIP_VERTEX_SHADER, 304, 0x78bdbfe2],
    [STENCIL_CLIP_FRAGMENT_SHADER, 99, 0x7333d65b],
    [FULLSCREEN_VERTEX_SHADER, 198, 0x7ef7477d],
    [FULLSCREEN_FRAGMENT_SHADER, 157, 0xda02f792],
  ];
  for (const [source, length, hash] of pins) {
    assert.equal(typeof source, 'string');
    assert.equal(source.length, length);
    assert.equal(fnv1a32(source), hash);
    assert.ok(source.startsWith('#version 300 es'));
  }
});
